/**
 * Retainer Service 2 (Phase 2 — WS5, Option B: email PDF + one-click signed)
 *
 * Named retainerService2 to avoid colliding with Phase 1's retainerService.js.
 *
 * Flow (no e-signature tool):
 *   1. Staff set Lead Board Outcome = "Retain"  → onOutcomeRetain()
 *        → generate a filled retainer PDF (pdfkit), email the client a link
 *          to it, set Retainer Sent.
 *   2. Client signs & emails the PDF back (as today).
 *   3. Staff set the "Retainer Signed" date on the Lead Board → onRetainerSigned()
 *        → calls handoffService (WS6) to create the Phase 1 case.
 *
 * Writes only to the Lead Board. The PDF uses standard retainer wording
 * (client-approved for now) — swap in TDOT's official text in
 * buildRetainerPdf() if/when they provide it.
 */

'use strict';

const PDFDocument   = require('pdfkit');
const leadService   = require('./leadService');
const microsoftMail = require('./microsoftMailService');
const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');
const { feeToCents } = require('../utils/money');
const { OFFICE_ADDRESS } = require('../config/office');
const PAS           = require('./payAtSend');   // the first payment request WITH the agreement (switch PAYMENT_REQUEST_AT_SEND)

const RENDER_URL = process.env.RENDER_URL || 'https://tdot-automations.onrender.com';

// "Today" for this file: the day written on Retainer Sent and Retainer Signed, and the
// "Date:" line printed on the old standard-wording PDF (buildRetainerPdf — the day the PDF
// is drawn, also on a later view). The UTC day as always, or the Toronto day once the switch
// DATE_STAMPS_TORONTO is on (utils/torontoTime stampDay) — so an agreement made in the
// evening is not dated tomorrow (owner decision 2026-12-05).
function stampToday() { return require('../utils/torontoTime').stampDay(); }

// A lead that ever booked or held a consultation. Direct retainer clients
// (walk-in/referral, no consultation) have neither — the agreement send must
// not stamp them 'Consulted'.
function hadConsultation(lead) {
  return Boolean(
    (lead.bookedSlot && String(lead.bookedSlot).trim()) ||
    (lead.consultationHeld && String(lead.consultationHeld).trim()) ||
    (lead.bookingStatus || '').trim() === 'Booked'
  );
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ─── Retainer engine: v1 (generic pdfkit) | v2 (TDOT's real templates) ───────
// v2 is OFF by default and opt-in via RETAINER_ENGINE=v2. When on, the agreement
// is built from the consultant's saved plan (template + scope annex + fees +
// milestones) using retainerDocService; the send is gated on the plan being
// READY and the PDF is pre-generated + cached at send-time so the client's view
// never depends on CloudConvert being up.
function isV2() { return String(process.env.RETAINER_ENGINE || 'v1').trim().toLowerCase() === 'v2'; }

/** Does this master template print the client's address? (pa / pa-inviter / consult do; employer does not.) */
function agreementPrintsAddress(template) { return String(template || '') !== 'employer'; }

/**
 * Can the agreement go out to this lead at all? Asked BEFORE anything changes
 * ("Retain & send" used to set the Outcome and build the PDF, then find no email).
 * @returns {string} '' when fine, else the plain reason for staff
 */
function sendBlocker(lead) {
  if (!String((lead && lead.email) || '').trim()) {
    return 'There is no email address for this client — the retainer agreement is sent by email. Add the client’s email on the lead page first. Nothing was changed.';
  }
  if (isV2()) {
    let template = '';
    try {
      const pb = require('./retainerPlanBuilder');
      template = pb.buildRetainerPlan(lead, pb.overridesFromLead(lead)).template || '';
    } catch (_) { template = lead.selectedTemplate || ''; }
    if (agreementPrintsAddress(template) && !String(lead.residentialAddress || '').trim()) {
      return 'The client’s residential address is missing — it is printed on the retainer agreement. Add it on the lead page first. Nothing was changed.';
    }
  }
  return '';
}

const _pdfCache = new Map(); // leadId → PDF Buffer (fast path; lost on restart)
function cacheRetainerPdf(leadId, buf) {
  const key = String(leadId);
  _pdfCache.set(key, buf);
  if (_pdfCache.size > 50) _pdfCache.delete(_pdfCache.keys().next().value); // evict oldest
}

// Durable copy of the SENT agreement. The in-memory cache is a fast path only —
// it's capped at 50 and wiped on every restart, so without this the /retainer
// route would regenerate from the lead's CURRENT columns, which can differ from
// what the client was emailed/signed. We persist the exact sent PDF to the
// client's OneDrive folder at send-time and serve THAT. The folder is resolved
// by clientFolderRefs — the case folder once the case exists, the "LEAD-<id>"
// folder before that — and read back with readFirst, which tries both, so a
// PDF stored before the case opened is still served afterwards. Best-effort on
// both sides: a miss falls back to the in-memory cache, then a last-resort
// regenerate.
const RETAINER_PDF = { subfolder: 'Retainer', filename: 'retainer-agreement.pdf' };

/**
 * The staff note's reason for a failed agreement, in neutral words (Faran: never "credits" to the team; never the raw
 * error text, which can name the provider, carry a signed link or a billing word). '' when there is nothing useful.
 */
function pdfProblemWords(err) {
  const raw = String((err && err.message) || '');
  const status = Number(err && (err.status || err.statusCode || (err.response && err.response.status))) || 0;
  if (status === 402 || /payment required|credit|quota|billing/i.test(raw)) return '<br>(the PDF service is not available just now)';
  if (status === 429) return '<br>(the PDF service is busy — it will be tried again)';
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(raw)) return '<br>(the PDF service did not answer in time)';
  if (/annex|scope/i.test(raw)) return '<br>(the scope annex could not be read)';
  return '<br>(the PDF could not be made)';
}

async function storeRetainerPdf(lead, buf) {
  try {
    const oneDrive = require('./oneDriveService');
    // Once the case exists the folder is named "{name} - {caseRef}"; writing to
    // LEAD-<id> then RE-CREATES the old folder beside it (point 12).
    const ref = await require('../utils/clientFolderRefs').writeRef(lead);
    if (!ref.clientName) return;
    await oneDrive.ensureClientFolder(ref);
    await oneDrive.uploadFile({ ...ref, category: RETAINER_PDF.subfolder, filename: RETAINER_PDF.filename, buffer: buf, mimeType: 'application/pdf' });
    console.log(`[Retainer2] Stored durable retainer PDF for lead ${lead.id} (${ref.caseRef})`);
  } catch (err) {
    console.warn(`[Retainer2] Durable retainer PDF store failed for lead ${lead.id} (in-memory cache still warm): ${err.message}`);
  }
}

async function readStoredRetainerPdf(lead) {
  try {
    if (!(lead.fullName || lead.name)) return null;
    // Try the case folder, then the pre-rename lead folder: agreements sent
    // before the case existed are still stored under the old name.
    return await require('../utils/clientFolderRefs')
      .readFirst(require('./oneDriveService'), lead, { subfolder: RETAINER_PDF.subfolder, filename: RETAINER_PDF.filename });
  } catch (err) {
    console.warn(`[Retainer2] Durable retainer PDF read failed for lead ${lead.id}: ${err.message}`);
    return null;
  }
}

/** Build the plan from the lead's saved columns and render the combined PDF (v2). */
async function generateV2Pdf(lead) {
  const { buildRetainerPlan, overridesFromLead, milestoneAnnexFromPlan } = require('./retainerPlanBuilder');
  const plan = buildRetainerPlan(lead, overridesFromLead(lead));
  if (!plan.ready) {
    const e = new Error(plan.warnings.join(' · ') || 'The retainer plan is not complete.');
    e.notReady = true; e.warnings = plan.warnings;
    throw e;
  }
  // The address is optional on the walk-in form (2026-11-04), but the agreement prints it
  // ("located at …"): never send one with a blank there. (A preview may still show it.)
  if (agreementPrintsAddress(plan.template) && !String(lead.residentialAddress || '').trim()) {
    const msg = 'The client’s residential address is missing — it is printed on the retainer agreement. Add it on the lead page.';
    const e = new Error(msg); e.notReady = true; e.warnings = [msg];
    throw e;
  }
  return require('./retainerDocService').generate({
    template: plan.template, data: plan.mergeData, annexId: plan.annex.id,
    milestoneAnnex: milestoneAnnexFromPlan(plan),
  });
}

/**
 * The PDF the /retainer/:leadId route streams. v1 → the generic pdfkit doc;
 * v2 → the cached (or freshly generated) real-template PDF.
 */
async function getRetainerDocument(lead) {
  if (!isV2()) return buildRetainerPdf(lead);
  const key = String(lead.id);
  if (_pdfCache.has(key)) return _pdfCache.get(key);          // fast path (warm process)
  const stored = await readStoredRetainerPdf(lead);            // the exact SENT copy
  if (stored) { _pdfCache.set(key, stored); return stored; }
  // No durable copy (legacy lead, or the store failed) — regenerate as a last
  // resort and warm both caches so the next read is stable.
  const pdf = await generateV2Pdf(lead);
  cacheRetainerPdf(key, pdf);
  await storeRetainerPdf(lead, pdf);
  return pdf;
}

// ─── Step 1: Outcome → Retain (GATED on the per-client fee being set) ────────
//
// The retainer agreement STATES the professional fee, so it must never be
// emailed before the "Retainer Fee (CAD)" is set on the lead. Like the payment
// link, the agreement send is therefore guarded and driven by TWO triggers —
// the Outcome=Retain change AND the Retainer Fee change — so staff/consultants
// can set them in either order; the agreement emails the moment BOTH are true.
// Concurrent calls (fee + outcome set seconds apart) collapse to one send so
// the client never receives two agreement emails.

const _agreementInFlight = new Map(); // leadId → Promise

/** Public entry from the Outcome=Retain webhook — notifies if the fee is missing. */
async function onOutcomeRetain(leadId) {
  // A signature already on record that onRetainerSigned held back because the outcome
  // was not Retain (review 2026-10-15): Retain now opens the case with that signed date.
  // No new agreement — the client has signed (the send would refuse a signed lead anyway).
  // Only a lead the gate actually held (its marker) — never any old signed lead
  // without a case link (round-2 review: that could open a second case).
  const lead = await leadService.getLead(leadId).catch(() => null);
  if (lead && String(lead.retainerSigned || '').trim() && !String(lead.clientMasterItemId || '').trim()
      && require('./retainerCountersignService').parseRetainerCountersign(lead).signedHeld) {
    return onRetainerSigned(leadId);
  }
  // Via module.exports — the tests' seam (proves no second agreement goes to a signed client).
  return module.exports.maybeSendRetainerAgreement(leadId, { notifyIfMissing: true });
}

/**
 * Send the retainer agreement if (and only if) the lead is ready: Outcome is
 * "Retain", a per-client fee is set, and it hasn't been sent yet. Called from
 * BOTH the Outcome webhook and the Retainer Fee webhook.
 * opts.notifyIfMissing — post a staff note when the fee is missing (the Outcome
 *   path sets this; fee-column edits don't, so retyping the fee can't spam notes).
 */
async function maybeSendRetainerAgreement(leadId, opts = {}) {
  const key = String(leadId);
  if (_agreementInFlight.has(key)) return _agreementInFlight.get(key);
  const p = _doMaybeSendRetainerAgreement(leadId, opts);
  _agreementInFlight.set(key, p);
  try { return await p; } finally { _agreementInFlight.delete(key); }
}

/**
 * Void the client's UN-SIGNED retainer envelope and send a fresh agreement
 * built from the CURRENT plan — corrected signer emails, amended fee,
 * amended milestones (meeting decision 2026-08-13: the answer to a typo'd
 * email, a renegotiated fee, and "modified but cannot resend").
 *
 * Refuses on a SIGNED/RETAINED lead — a signed agreement is a legal document;
 * and if Documenso reports the old envelope COMPLETED (client signed but the
 * webhook was missed), it refuses too, so a signature can never be voided.
 * The old envelope's links stop working for BOTH signers on a pa-inviter
 * agreement (it is one shared envelope). Best-effort void: if the delete
 * fails, the reissue still proceeds with a loud note that the old links may
 * remain active.
 */
const _reissueInFlight = new Set();
async function voidAndReissueRetainer(leadId) {
  const key = String(leadId);
  if (_reissueInFlight.has(key)) return { status: 'coalesced' };
  _reissueInFlight.add(key);
  try {
    // Serialized with the Documenso webhook capture on the same lead — the one
    // interleaving that matters is "the client signs WHILE staff re-issue",
    // and both flows run in this process (see leadMutex).
    return await require('./leadMutex').withLeadLock(key, () => _doVoidAndReissue(leadId));
  } finally {
    _reissueInFlight.delete(key);
  }
}

async function _doVoidAndReissue(leadId) {
  const documenso = require('./documensoService');
  const rcSvc     = require('./retainerCountersignService');
  const lead = await leadService.getLead(leadId);
  if (!lead) return { status: 'failed', reason: 'lead not found' };
  if ((lead.retainerSigned && String(lead.retainerSigned).trim())
      || String(lead.conversionStatus || '').trim() === 'Retained') {
    return { status: 'already-signed' };
  }
  if (!lead.retainerSent) return { status: 'not-sent' };
  // The fresh send needs Retain (the gate in _doMaybeSendRetainerAgreement). Refuse BEFORE
  // voiding anything, or the client is left with no agreement at all (review 2026-10-15).
  if (String(lead.outcome || '').trim() !== 'Retain') return { status: 'not-retain', outcome: String(lead.outcome || '').trim() };

  const rc = rcSvc.parseRetainerCountersign(lead);
  const envId = String(rc.clientEnvelopeId || '').trim();
  // voided: the delete provably succeeded. oldEnvelopeActive: the old signing
  // links may still work (delete failed, e-sign disabled, or status unreadable)
  // — the note and the staff message must never claim more than what happened.
  let voided = false;
  let oldEnvelopeActive = !!envId;
  if (envId && documenso.isEnabled()) {
    // A COMPLETED envelope means the client HAS signed — recapture territory.
    // FAIL CLOSED on an unreadable status: if we cannot prove it is unsigned,
    // we do not delete it (a voided signature is unrecoverable; stale-envelope
    // completions are separately rejected by the capture's identity guard).
    let provenUnsigned = false;
    try {
      const env = await documenso.getEnvelope(envId);
      const status = String((env && (env.status || (env.document && env.document.status))) || '').toUpperCase();
      if (status.includes('COMPLET')) return { status: 'already-signed' };
      provenUnsigned = true;
    } catch (err) {
      console.warn(`[Retainer2] Could not read envelope ${envId} status for lead ${leadId}: ${err.message} — old envelope will NOT be deleted`);
    }
    if (provenUnsigned) {
      try {
        await documenso.deleteEnvelope(envId);
        voided = true;
        oldEnvelopeActive = false;
      } catch (err) {
        console.warn(`[Retainer2] Could not void old envelope ${envId} for lead ${leadId}: ${err.message}`);
        // The delete may have failed BECAUSE the client just completed it —
        // re-check once and refuse rather than reissue past a signature.
        try {
          const env2 = await documenso.getEnvelope(envId);
          const s2 = String((env2 && (env2.status || (env2.document && env2.document.status))) || '').toUpperCase();
          if (s2.includes('COMPLET')) return { status: 'already-signed' };
        } catch (_) { /* still unreadable — links stay flagged live */ }
      }
    }
  }

  // Audit trail BEFORE the state write — if the write fails, the note still
  // records that the old envelope was cancelled.
  await postLeadNote(leadId,
    `🔄 <b>Retainer agreement voided for re-issue</b> — envelope ${esc(envId || '(none recorded)')} ` +
    (voided
      ? 'cancelled; its signing links no longer work.'
      : envId
        ? 'could <b>NOT</b> be cancelled — its old signing links may still work; tell the signers to use the NEW email only.'
        : 'had no e-sign envelope recorded (legacy/email send) — any previously emailed copy is superseded.') +
    ' A fresh agreement with the current fee, milestones and signer details follows if the lead is ready.');

  // RE-READ immediately before the state write: the pre-mutex world could have
  // stamped a signature while we talked to Documenso, and the write below must
  // never resurrect a stale snapshot of the countersign state.
  const fresh = await leadService.getLead(leadId);
  if (!fresh) return { status: 'failed', reason: 'lead vanished mid-reissue' };
  if ((fresh.retainerSigned && String(fresh.retainerSigned).trim())
      || String(fresh.conversionStatus || '').trim() === 'Retained') {
    return { status: 'already-signed' };
  }
  const rcFresh = rcSvc.parseRetainerCountersign(fresh);
  // Drop everything tied to the VOIDED signing: the client envelope refs AND
  // the RCIC countersign state (a countersign of a voided agreement is
  // meaningless — leaving it would make the NEW signing's countersign resume
  // against the old document). The inviter post-hoc history is preserved.
  const { clientEnvelopeId, clientItemId, envelopeId, itemId, signUrl, sentAt, signedAt, ...rcRest } = rcFresh;
  // Best-effort: void a pending (un-signed) RCIC countersign envelope too.
  if (envelopeId && !signedAt && documenso.isEnabled()) {
    try { await documenso.deleteEnvelope(envelopeId); }
    catch (err) { console.warn(`[Retainer2] Could not void stale countersign envelope ${envelopeId}: ${err.message}`); }
  }
  await leadService.updateLead(leadId, {
    retainerSent: '',
    retainerCountersign: JSON.stringify(rcRest),
  }, { clearKeys: ['retainerSent'] });

  // A pre-void send may still be in flight — its result ("already") reflects
  // the OLD state. Let it settle, then run our own send fresh.
  while (_agreementInFlight.has(String(leadId))) {
    await _agreementInFlight.get(String(leadId)).catch(() => {});
  }

  let send;
  try {
    // Via module.exports — the tests' stub seam for the send engine.
    send = (await module.exports.maybeSendRetainerAgreement(leadId, { notifyIfMissing: true, assumeUnsent: true })) || {};
  } catch (err) {
    console.error(`[Retainer2] Reissue send failed for lead ${leadId}: ${err.message}`);
    send = { status: 'failed', reason: err.message };
  }
  if (send.status !== 'sent') {
    await postLeadNote(leadId,
      `⚠️ Re-issue: the fresh agreement was <b>not</b> sent (${esc(send.status || 'unknown')}${send.reason ? ` — ${esc(send.reason)}` : ''}). ` +
      'Fix what it names, then click “Retain & send agreement”.');
    // Pay-with-agreement: the client may still hold the payment email of the voided agreement — say so.
    if (PAS.enabled()) await PAS.noteIfVoidedRequestStillOut(leadId);
  }
  return { ...send, reissued: true, oldEnvelopeActive, voided };
}

/**
 * Who must e-sign this retainer, or why it cannot go out yet. Pure.
 *
 * The pa-inviter master template carries a SECOND client-side signature line —
 * "Signature of {inviterName}" — for the inviter/sponsor/dependent. An
 * agreement on that template sent to the PA alone comes back with a named
 * party's line permanently blank, so the inviter signs IN PARALLEL with the PA
 * (both emailed at once, user decision 2026-08-10), and a missing inviter
 * email/name HOLDS the send the same way a missing fee does.
 *
 * @param {object} lead      needs email/fullName/inviterName/inviterEmail
 * @param {string} template  the resolved plan template ('pa' | 'pa-inviter' | 'employer' | …)
 * @returns {{signers: Array<{email,name,anchorItem,position}>, hold?: string}}
 */
function retainerSigners(lead, template) {
  const escRe = (s) => String(s).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const POSITION = { positionX: 11, positionY: 27, width: 40, height: 6 };
  // Anchor priority: the signer's own "Signature of <name>" line, then the
  // first non-RCIC signature label. Static y stays only as the can't-parse
  // fallback, measured on the rendered pa execution page.
  const anchorsFor = (name) => ({
    anchors: [
      ...(String(name || '').trim() ? [new RegExp('^signature of\\s+' + escRe(name), 'i')] : []),
      /^signature of\s+(?!rcic)/i,
    ],
    gapPct: 2,
  });

  // Defense in depth for LEGACY rows written before the write-layer strip:
  // invisible Unicode in an email makes the signature request undeliverable,
  // and in a name it breaks the "Signature of <name>" anchor regex.
  const { stripInvisibles } = require('./leadService');
  const paEmail = stripInvisibles(lead.email).trim();
  const paName  = stripInvisibles(lead.fullName || lead.email).trim();
  const signers = [{ email: paEmail, name: paName, anchorItem: anchorsFor(paName), position: POSITION }];
  if (template !== 'pa-inviter') return { signers };

  const invName  = stripInvisibles(lead.inviterName || '').trim();
  const invEmail = stripInvisibles(lead.inviterEmail || '').trim();
  // Plan readiness already requires all four inviter fields non-blank, so the
  // usually-reachable case here is a present-but-invalid email. The blank
  // checks stay as defense in depth (overrides / legacy leads).
  if (!invName || !invEmail || !/@/.test(invEmail)) {
    const why = !invName && !invEmail ? 'their name and email are missing'
      : !invName ? 'their name is missing'
      : !invEmail ? 'their email address is missing'
      : `their email address ("${invEmail}") does not look valid`;
    return { signers, hold: `The selected agreement includes an Inviter/Sponsor/Dependent signature line, but ${why} in the retainer panel.` };
  }
  signers.push({
    email: invEmail, name: invName,
    // POSITION-based, not name-based: the template renders the PA's line FIRST
    // and the inviter's SECOND, always — while the two names can be identical
    // or prefix each other (family members), which would make any name regex
    // land the inviter's field on the PA's line. Occurrence 2 of the generic
    // non-RCIC anchor is exactly the inviter's line, whatever the names are.
    anchorItem: { anchors: [/^signature of\s+(?!rcic)/i], occurrence: 2, gapPct: 2 },
    position: POSITION,
  });
  return { signers };
}

async function _doMaybeSendRetainerAgreement(leadId, { notifyIfMissing = false, assumeUnsent = false } = {}) {
  const lead = await leadService.getLead(leadId);
  if (!lead) return;
  // assumeUnsent: the void-and-reissue path clears Retainer Sent immediately
  // before calling here — a stale Monday read must not bounce the reissue off
  // its own just-cleared stamp. Signed/Retained stays enforced below.
  if (lead.retainerSent) {
    if (!assumeUnsent) {
      console.log(`[Retainer2] Retainer already sent for lead ${leadId} — skipping`);
      return { status: 'already' };
    }
    // Even under assumeUnsent: the reissue just DROPPED clientEnvelopeId, so
    // its presence beside the sent stamp means a concurrent REAL send won the
    // race (every Documenso send re-records it) — never mint a second envelope.
    let rcCheck = {};
    try { rcCheck = JSON.parse(String(lead.retainerCountersign || '')) || {}; } catch (_) { /* legacy */ }
    if (String(rcCheck.clientEnvelopeId || '').trim()) {
      console.log(`[Retainer2] assumeUnsent bounce for lead ${leadId} — a concurrent send already re-recorded an envelope`);
      return { status: 'already' };
    }
  }
  // Never send a fresh agreement to a client who has already SIGNED / been
  // RETAINED, even if retainerSent was never stamped (manual signing, a failed
  // stamp, or a legacy path) — a re-set Outcome=Retain must not re-issue it.
  // NOTE: retainerPaid alone does NOT block — direct/walk-in clients often pay
  // their first milestone at the desk BEFORE the agreement goes out, and that
  // prepayment must not strand the send (live-found on lead 12640670547).
  if ((lead.retainerSigned && String(lead.retainerSigned).trim())
      || String(lead.conversionStatus || '').trim() === 'Retained') {
    console.log(`[Retainer2] Lead ${leadId} already signed/retained — not re-sending the agreement`);
    return { status: 'already' };
  }
  if (lead.outcome !== 'Retain') {
    return { status: 'not-retain' }; // fee set on a not-yet-retained lead — nothing to send
  }
  // A consultant who is not an RCIC (a direct-only consultant, step 2 — Gauri): no agreement
  // can name them, and routing would put ANOTHER RCIC's name on it. Retain typed straight on
  // the Lead board reaches here without the portal's refusal — held, with a note.
  // A direct row also holds for ANY name that is not one of the RCICs (review round 1): a name the
  // DIRECT_ONLY list no longer spells the same way, or one typed on Monday, would otherwise route.
  const routingCfg = require('../../config/consultantRouting');
  const nonRcic = routingCfg.isNonRcicConsultant(lead.assignedConsultant);
  if (nonRcic || (require('../utils/directConsult').isDirectConsult(lead) && routingCfg.isUnknownConsultant(lead.assignedConsultant))) {
    console.log(`[Retainer2] Outcome is Retain but the consultant is not an RCIC for lead ${leadId} — agreement HELD`);
    if (notifyIfMissing) {
      const who = esc(String(lead.assignedConsultant || '').trim());
      await postLeadNote(leadId,
        `⚠ Outcome is set to "Retain", but the consultant (${who}) ${nonRcic ? 'is not an RCIC' : 'is not one of our RCICs (name not recognised)'}. The retainer agreement names the RCIC, so it has NOT been emailed — change the consultant to an RCIC on the client's record in the app ("Change consultant"), then set Retain again.`);
    }
    return { status: 'non-rcic' };
  }
  if (!feeToCents(lead.retainerFee)) {
    console.log(`[Retainer2] Outcome is Retain but no Retainer Fee set for lead ${leadId} — agreement HELD`);
    if (notifyIfMissing) {
      await postLeadNote(leadId,
        '⚠ Outcome is set to "Retain", but no Retainer Fee is set. The retainer agreement states the fee, so it has NOT been emailed yet — enter the "Retainer Fee (CAD)" on this lead and the agreement is emailed to the client automatically.');
    }
    return { status: 'no-fee' };
  }
  // The deadline (team meeting 2026-11-05): no client is retained before it is known. Outcome=Retain typed on the
  // Lead board (or the 'outcome' action) reaches here without the portal's gate — held, with a note, until the
  // deadline is saved (Save deadline on the record page then releases the send). A void-and-reissue (assumeUnsent)
  // is exempt: that client was retained already; the reissue only corrects the agreement.
  {
    const DL = require('./deadlineService');
    if (!assumeUnsent && DL.required() && !DL.isSet(lead)) {
      console.log(`[Retainer2] Outcome is Retain but no deadline set for lead ${leadId} — agreement HELD`);
      if (notifyIfMissing) {
        await postLeadNote(leadId,
          '⚠ Outcome is set to "Retain", but the deadline is not set. The retainer agreement has NOT been emailed yet — open the client\'s record in the app and set the Deadline box (a real deadline with its date, or imaginary with the submission date promised to the client); the agreement is then emailed automatically.');
      }
      return { status: 'no-deadline' };
    }
  }

  // Invariant: mark retainerSent (the idempotency lock) ONLY when the agreement
  // was actually DELIVERED. A no-email lead or a failed send must NOT lock the
  // lead — otherwise the guard above blocks every retry and the client silently
  // never gets the agreement. Both non-delivery paths post a VISIBLE staff note.
  // Checked BEFORE the v2 PDF is built (2026-11-04): a client with no email used
  // to cost a PDF conversion on every try.
  if (!String(lead.email || '').trim()) {
    console.warn(`[Retainer2] No email on file for lead ${leadId} — agreement NOT sent`);
    await postLeadNote(leadId,
      `⚠ <b>Retainer agreement not sent — no client email on file.</b> Add the client's email on the lead page, ` +
      `then click “Retain &amp; send agreement” again (or re-set the Outcome to "Retain").`);
    return { status: 'no-email' };
  }

  // v2: the agreement is the real-template PDF built from the consultant's saved
  // plan. Hold the send until the plan is READY, and pre-generate + cache the PDF
  // now so the client's view is instant and CloudConvert-independent. Either gate
  // failure leaves the lead un-sent (retries) and posts a visible staff note.
  if (isV2()) {
    try {
      const pdf = await generateV2Pdf(lead);
      cacheRetainerPdf(leadId, pdf);
      await storeRetainerPdf(lead, pdf); // durable copy = the exact PDF the client is emailed
    } catch (err) {
      if (err.notReady) {
        console.log(`[Retainer2] v2 plan not ready for lead ${leadId} — agreement HELD`);
        if (notifyIfMissing) {
          await postLeadNote(leadId,
            `⚠ <b>Retainer agreement HELD — the retainer plan isn't complete.</b> Open the consultant portal → ` +
            `"Retainer plan" for this client and resolve: ${esc(err.warnings ? err.warnings.join(' · ') : err.message)}`);
        }
        return { status: 'held', warnings: err.warnings && err.warnings.length ? err.warnings : [err.message] };
      }
      console.warn(`[Retainer2] v2 generation FAILED for lead ${leadId}: ${err.message}`);
      await postLeadNote(leadId,
        `⚠ <b>Retainer agreement generation FAILED</b> — NOT sent; the lead was left un-sent so it retries. ` +
        `Check that the scope annex is available and that the PDF service is working.${pdfProblemWords(err)}`);
      return { status: 'failed', reason: err.message };
    }
  }

  // A lead added straight in Monday may have no link code (review 2026-10-16): make one;
  // if that fails, the link is as before (the Documenso path does not use it).
  const token = String(lead.leadToken || '').trim() || await require('./leadTokenService').ensureToken(leadId).catch(() => '');
  const url = `${RENDER_URL}/retainer/${leadId}?t=${encodeURIComponent(token)}`;

  // ── e-signature path (Documenso) ──
  // When enabled, send the agreement for in-browser signature instead of the
  // "download + email it back" flow. The signed copy is auto-captured (webhook)
  // → the case opens with no manual "Mark signed". On ANY failure we fall
  // through to the legacy email below so the client is never left un-served.
  const documenso = require('./documensoService');
  if (documenso.isEnabled()) {
    // Signer set is template-driven: the pa-inviter agreement is signed by the
    // PA AND the inviter/sponsor/dependent in parallel. An incomplete inviter
    // block HOLDS the send (like a missing fee) — the lead stays un-sent so a
    // re-set Outcome=Retain retries once the panel is filled in.
    // The default ('pa') keeps the PA's anchored placement on the v1 engine and
    // on a plan-build failure — a bare {email,name} signer would silently fall
    // back to the module-default field position, the exact regression class the
    // anchoring exists to prevent (Praj, 2026-07-31).
    let signerPlan = retainerSigners(lead, 'pa');
    if (isV2()) {
      try {
        const { buildRetainerPlan, overridesFromLead } = require('./retainerPlanBuilder');
        signerPlan = retainerSigners(lead, buildRetainerPlan(lead, overridesFromLead(lead)).template);
      } catch (err) {
        console.warn(`[Retainer2] Signer-plan build failed for lead ${leadId} (${err.message}) — sending to the client only`);
      }
      if (signerPlan.hold) {
        console.log(`[Retainer2] Agreement HELD for lead ${leadId} — ${signerPlan.hold}`);
        // Same note discipline as the missing-fee hold: only the Outcome=Retain
        // trigger posts (notifyIfMissing), so fee-column edits on a held lead
        // can't spam the same warning.
        if (notifyIfMissing) {
          await postLeadNote(leadId,
            `⚠ <b>Retainer agreement HELD — the co-signer is incomplete.</b> ${esc(signerPlan.hold)} ` +
            `Fill the Inviter/Sponsor/Dependent name and email in the retainer panel, then set the Outcome to "Retain" again ` +
            `— the agreement is emailed to BOTH signers at once.`);
        }
        return { status: 'held-cosigner', reason: signerPlan.hold };
      }
    }

    try {
      const pdf = await getRetainerDocument(lead);
      const env = await documenso.sendForSignature({
        pdfBuffer: pdf,
        title: `TDOT Retainer Agreement — ${lead.fullName || 'Client'}`,
        externalId: documenso.externalIdFor('retainer', leadId),
        // Each signer's field is ANCHORED to their own "Signature of …" line —
        // a static y once landed the client's field on the RCIC's line (Praj,
        // 2026-07-31): the execution block shifts with how much text precedes it.
        signers: signerPlan.signers,
        subject: 'Your TDOT Immigration retainer agreement — please sign',
        // Pay-with-agreement (payAtSend, switch PAYMENT_REQUEST_AT_SEND): the message says the payment details come too.
        message: PAS.enabled() ? PAS.documensoMessage(lead, signerPlan.signers, { reissue: assumeUnsent })
          : 'Please review and sign your retainer agreement. Once signed, we’ll email you the first payment details. Thank you — TDOT Immigration.',
      });
      await leadService.updateLead(leadId, {
        retainerSent:         stampToday(),
        // 'Consulted' only for clients who actually booked/held a consultation —
        // a DIRECT retainer client (walk-in/referral) must not be mislabeled.
        ...(hadConsultation(lead) ? { conversionStatus: 'Consulted' } : {}),
        // The client envelope ids live in the countersign state — they are the
        // download reference for the client-signed PDF when the RCIC later
        // countersigns. (Replaces the old adobeSignAgreementId write, which was
        // silently dropped: that key never had a Lead Board column mapping.)
        retainerCountersign: JSON.stringify({
          ...require('./retainerCountersignService').parseRetainerCountersign(lead),
          clientEnvelopeId: String(env.envelopeId), clientItemId: env.envelopeItemId != null ? String(env.envelopeItemId) : '',
        }),
      });
      const signerDesc = signerPlan.signers.map((s) => `${esc(s.name || '')} &lt;${esc(s.email)}&gt;`).join(' and ');
      await postLeadNote(leadId,
        `📤 <b>Retainer agreement sent for e-signature (Documenso)</b> to ${signerDesc} ` +
        `(envelope <code>${esc(String(env.envelopeId))}</code>). ` +
        (signerPlan.signers.length > 1
          ? `Both signers were emailed at once; the agreement auto-captures and opens the case when ALL of them have signed. `
          : `It auto-captures and opens the case the moment the client signs. `) +
        `If a signer can't find the signing email, check their spam folder or resend it from the Documenso dashboard.`);
      console.log(`[Retainer2] Retainer sent via Documenso for lead ${leadId} (envelope ${env.envelopeId})`);
      if (PAS.enabled()) {
        // The first payment email goes right after the agreement (a re-issue replaces the earlier one). Never throws.
        // agreedCents: the first payment the agreement was built with — a fee changed meanwhile sends no email.
        const firstPayment = await PAS.requestFirstAtSend(leadId, { replace: assumeUnsent, agreedCents: PAS.agreedFirstCents(lead) });
        return { status: 'sent', via: 'documenso', envelopeId: env.envelopeId, firstPayment };
      }
      return { status: 'sent', via: 'documenso', envelopeId: env.envelopeId };
    } catch (err) {
      console.error(`[Retainer2] Documenso send FAILED for lead ${leadId} — falling back to email: ${err.message}`);
      await postLeadNote(leadId,
        `⚠ <b>E-signature send (Documenso) failed — fell back to emailing the PDF link.</b> (error: ${esc(err.message)})`);
      // fall through to the legacy email flow
    }
  }

  const etransferEmail = require('./milestonePaymentService').ETRANSFER_EMAIL || 'admstdot@gmail.com';
  const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
      <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
        <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your retainer agreement</h1></div>
      <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
        <p>Hi ${esc((lead.fullName || 'there').split(' ')[0])},</p>
        <p>Thank you for choosing TDOT Immigration. Please review your retainer agreement, which sets out the professional fee for your matter:</p>
        <p><a href="${url}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none">View &amp; download your retainer (PDF)</a></p>
        <div style="background:#eef3fb;border:1px solid ${BRAND.border};border-radius:8px;padding:14px 16px;margin:20px 0 6px">
          <p style="margin:0 0 8px"><b>Your next steps</b></p>
          <p style="margin:6px 0"><b>1. Review &amp; sign</b> your retainer agreement (above).</p>
          <p style="margin:6px 0"><b>2. Reply to this email</b> with the signed agreement attached.</p>
          ${(PAS.enabled() && PAS.fallbackStep3(lead, etransferEmail, { reissue: assumeUnsent })) || `<p style="margin:6px 0"><b>3. Make your payment by Interac e-Transfer</b> to <b>${esc(etransferEmail)}</b>, as set out in the "Method of Payment" section of your agreement. We will email you the exact amount and reference for your first payment.</p>`}
        </div>
        ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '20px 0 0' })}
      </div></div>`;
  try {
    await microsoftMail.sendEmail({ to: lead.email, subject: 'Your TDOT Immigration retainer agreement', html, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId, kind: 'retainer' } });
  } catch (err) {
    // Do NOT mark sent — leave the lead un-locked so the next trigger retries.
    console.warn(`[Retainer2] Retainer email FAILED for lead ${leadId}: ${err.message}`);
    await postLeadNote(leadId,
      `⚠ <b>Retainer agreement email FAILED to send</b> — the client has NOT received it. The lead was left ` +
      `un-sent so it retries automatically; to resend now, switch the Outcome away from "Retain" and back. ` +
      `The agreement link is valid: <a href="${esc(url)}">${esc(url)}</a><br>(error: ${esc(err.message)})`);
    return { status: 'failed', reason: err.message };
  }

  await leadService.updateLead(leadId, {
    retainerSent: stampToday(),
    ...(hadConsultation(lead) ? { conversionStatus: 'Consulted' } : {}),
  });
  console.log(`[Retainer2] Retainer agreement sent to lead ${leadId} (${lead.email}) — fee included`);
  if (PAS.enabled()) {
    const firstPayment = await PAS.requestFirstAtSend(leadId, { replace: assumeUnsent, agreedCents: PAS.agreedFirstCents(lead) });
    return { status: 'sent', firstPayment };
  }
  return { status: 'sent' };
}

// ─── The retainer PDF (standard wording — swap in TDOT's official text when provided) ──
function buildRetainerPdf(lead) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56, size: 'LETTER' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const navy = BRAND.darkPanel, red = BRAND.primary, muted = BRAND.mutedOnLight;

    doc.fillColor(red).fontSize(20).text('TDOT Immigration', { align: 'left' });
    doc.fillColor(navy).fontSize(14).text('Retainer Agreement', { align: 'left' });
    doc.moveDown(0.5).fillColor(muted).fontSize(10)
       .text(`${OFFICE_ADDRESS} · www.tdotimm.com`, { width: 500 });
    doc.moveDown(1).strokeColor('#DDDDDD').moveTo(56, doc.y).lineTo(556, doc.y).stroke();

    doc.moveDown(1).fillColor('#111111').fontSize(11);
    doc.text(`Date: ${stampToday()}`);
    doc.moveDown(0.5);
    doc.text('This Retainer Agreement is entered into between TDOT Immigration ("the Firm") and:');
    doc.moveDown(0.5).fontSize(11).fillColor(navy)
       .text(`Client: ${lead.fullName || ''}`)
       .text(`Email: ${lead.email || ''}`)
       .text(`Matter / Case Type: ${lead.caseTypeInterest || ''}`);

    // The professional fee is stated explicitly when the per-client Retainer
    // Fee is set (the agreement is only ever emailed once it is — see
    // maybeSendRetainerAgreement). Defensive fallback keeps the generic clause
    // if the PDF is ever rendered before a fee exists.
    const feeC = feeToCents(lead.retainerFee);
    const feeClause = feeC
      ? `The professional fee for this matter is $${(feeC / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} CAD. This fee is separate from third-party disbursements (government fees, biometrics, medical exams, translations, courier, etc.) and any applicable taxes.`
      : 'The professional fee for this matter will be confirmed with the Client and is separate from third-party disbursements (government fees, biometrics, medical exams, translations, courier, etc.).';

    doc.moveDown(1).fillColor('#111111').fontSize(11);
    const STANDARD_TERMS = [
      ['1. Scope of Services', 'The Firm agrees to provide immigration consulting and representation services for the matter described above, in accordance with the rules of the College of Immigration and Citizenship Consultants (CICC).'],
      ['2. Professional Fees', feeClause],
      ['3. Client Responsibilities', 'The Client agrees to provide complete, accurate, and timely information and documents. Delays or inaccuracies may affect processing times and outcomes.'],
      ['4. No Guarantee of Outcome', 'The Firm does not and cannot guarantee any particular outcome. Immigration decisions are made solely by the relevant government authorities.'],
      ['5. Confidentiality', 'All information provided by the Client will be kept confidential and used only for the purposes of this matter.'],
      ['6. Termination', 'Either party may terminate this agreement in writing. Fees for work completed up to the date of termination remain payable.'],
    ];
    for (const [h, body] of STANDARD_TERMS) {
      doc.moveDown(0.6).fillColor(navy).fontSize(11).text(h);
      doc.fillColor('#111111').fontSize(10).text(body, { align: 'justify' });
    }

    doc.moveDown(2).fillColor('#111111').fontSize(11);
    doc.text('Signed:');
    doc.moveDown(1.5);
    doc.text('______________________________            ______________________________');
    doc.fontSize(9).fillColor(muted).text('Client signature                                          Date', { continued: false });
    doc.moveDown(1.5).fillColor('#111111').fontSize(11)
       .text('______________________________            ______________________________');
    doc.fontSize(9).fillColor(muted).text('TDOT Immigration (authorized representative)          Date');

    doc.end();
  });
}

// ─── Step 3: staff marked Retainer Signed → hand off + auto-send payment link ──
//
// 1. Hand off to Phase 1 (creates the Client Master case as "Signed (Unpaid)").
// 2. Auto-generate the Square retainer payment link for THIS client's fee
//    (the "Retainer Fee (CAD)" column on the lead — fees vary per client) and
//    email it. The client pays on Square; the payment webhook (WS7) then flips
//    Phase 1 on. If the fee isn't set yet, staff get a note on the lead, and
//    the link goes out automatically the moment they fill the fee in (the
//    Retainer Fee column webhook calls maybeSendRetainerPaymentLink too).
//
// Both steps are idempotent — handoff dedups internally, and the payment link is
// only sent if one hasn't been generated yet (no Square Retainer Order Id).
async function onRetainerSigned(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) return;
  // Its case was deleted and this consultation record kept (2026-11-05, point 8): a signed date (typed in Monday,
  // a late e-signature, Retain resuming a held signature) never opens a new case or asks for payment by itself.
  if (String(lead.caseDeleted || '').trim() && !String(lead.clientMasterItemId || '').trim()) {
    const typed = String(lead.retainerSigned || '').trim();
    await postLeadNote(leadId, `⚠ <b>Retainer Signed${typed ? ` (${esc(typed)})` : ''} is recorded, but this client’s case was deleted</b> (${esc(String(lead.caseDeleted).trim())}) — no case was opened and no payment request was sent. To open a new case, clear “Case deleted” on this lead in Monday first.`).catch(() => {});
    console.warn(`[Retainer2] Retainer Signed for lead ${leadId} ignored — its case was deleted (${String(lead.caseDeleted).trim()})`);
    return { status: 'case-deleted' };
  }
  // A date typed in Monday on a lead whose outcome is a decision NOT to retain
  // (Follow-Up / Newsletter / Not Wanted) must not open a case or send the
  // payment link (review 2026-10-15). The date is KEPT as the record of the
  // signature (clearing it would let a later Retain email a second agreement);
  // setting Retain then opens the case through onOutcomeRetain. Exempt: a real
  // e-signature (the Not Wanted note says it still opens the case), a direct-
  // retainer client (retained by definition), a case already open, Retained,
  // and a blank outcome (legacy hand-sent retainers).
  const outcome = String(lead.outcome || '').trim();
  const signedViaDocumenso = require('./retainerCountersignService').parseRetainerCountersign(lead).clientSignedVia === 'documenso';
  if (outcome && outcome !== 'Retain' && !signedViaDocumenso
      && !require('../utils/directClient').isDirectClient(lead)
      && !String(lead.clientMasterItemId || '').trim() && String(lead.conversionStatus || '').trim() !== 'Retained') {
    const typed = String(lead.retainerSigned || '').trim();
    // A durable marker: Retain resumes exactly these leads, and the payment link waits.
    // Written under the lead lock from a fresh read (other writers share this JSON).
    let fresh = false;
    await require('./leadMutex').withLeadLock(String(leadId), async () => {
      const cur = await leadService.getLead(leadId);
      const rc = require('./retainerCountersignService').parseRetainerCountersign(cur || {});
      if (rc.signedHeld && rc.signedHeld.date === typed) return;   // already held for this date — no repeat note
      fresh = true;
      await leadService.updateLead(leadId, { retainerCountersign: JSON.stringify({ ...rc, signedHeld: { date: typed, outcome, at: new Date().toISOString() } }) });
    }).catch((err) => { fresh = true; console.warn(`[Retainer2] hold marker write failed for ${leadId}: ${err.message}`); });
    if (fresh) {
      await postLeadNote(leadId, `⚠ <b>Retainer Signed${typed ? ` (${esc(typed)})` : ''} is recorded, but the outcome is “${esc(outcome)}”</b> — no case was opened and no payment link was sent. If the client really signed, set the outcome to Retain: the case then opens with this signed date, and no new agreement is sent.`);
    }
    console.warn(`[Retainer2] Retainer Signed held for lead ${leadId} — outcome is "${outcome}"`);
    return { status: 'not-retain', outcome };
  }
  if (!lead.retainerSigned) {
    await leadService.updateLead(leadId, { retainerSigned: stampToday() });
  }

  // 1. Hand off to Phase 1 (WS6). Safe no-op until handoffService exists.
  // The handoff is wrapped so a failure (e.g. a Monday error, or a lead missing
  // email/name) is logged loudly but does NOT skip step 2 — the retainer is
  // signed regardless, so the client must still get their payment link. Staff
  // can re-trigger the handoff once the lead is fixed.
  let handoff;
  try { handoff = require('./handoffService'); } catch (_) { handoff = null; }
  if (handoff && handoff.onRetainerSigned) {
    try {
      await handoff.onRetainerSigned({ leadId });
    } catch (err) {
      console.error(`[Retainer2] HANDOFF FAILED for lead ${leadId} — no Client Master case was created; continuing to the payment link. ${err.message}`);
      await postLeadNote(leadId, `⚠ <b>Handoff failed</b> — no Client Master case was created (${err.message}). Please check this lead's email/name and re-mark the retainer signed, or create the case manually.`).catch(() => {});
    }
  } else {
    console.log(`[Retainer2] Retainer signed for lead ${leadId} — handoffService (WS6) not built yet`);
  }

  // 2. Auto-send the payment link (WS7) for this client's fee.
  try {
    await maybeSendRetainerPaymentLink(leadId, { notifyIfMissing: true });
  } catch (err) {
    console.warn(`[Retainer2] Retainer payment link send failed for lead ${leadId} (handoff still done): ${err.message}`);
  }

  // 3. Signed + paid ⇒ Retained. On the normal path payment hasn't happened yet,
  // so this no-ops; but if the retainer was somehow paid BEFORE the signed date
  // landed, this upgrades the lead to "Retained" instead of leaving it stuck at
  // "Retained — Awaiting Payment". maybeMarkRetained owns the both-gated flip.
  try {
    await require('./paymentService').maybeMarkRetained(leadId);
  } catch (err) {
    console.warn(`[Retainer2] maybeMarkRetained failed for lead ${leadId}: ${err.message}`);
  }
}

const _sendInFlight = new Map(); // leadId → Promise (collapses concurrent webhook calls)

/** Best-effort Monday update on the lead item (staff-facing note). */
async function postLeadNote(leadId, body) {
  try {
    const mondayApi = require('./mondayApi');
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
      { itemId: String(leadId), body }
    );
  } catch (_) { /* note is best-effort */ }
}

/**
 * Send the retainer payment link if (and only if) the lead is ready:
 * retainer signed, no link sent yet, and a per-client Retainer Fee is set.
 * Called from onRetainerSigned AND from the Retainer Fee column webhook, so
 * staff can fill the fee in before or after marking signed — either order
 * works. Concurrent calls (fee + signed set seconds apart) collapse to one
 * send so the client never gets two payment links.
 *
 * opts.notifyIfMissing — post a staff note when the fee is missing. Only the
 *   signing path sets this (one note per signing); fee-column edits don't, so
 *   clearing/retyping the fee can't spam notes.
 * opts.warnIfSent — post a staff note when a fee EDIT lands after the link
 *   already went out (the edit does NOT change the sent link).
 */
async function maybeSendRetainerPaymentLink(leadId, opts = {}) {
  const key = String(leadId);
  if (_sendInFlight.has(key)) return _sendInFlight.get(key);
  const p = _doMaybeSendRetainerPaymentLink(leadId, opts);
  _sendInFlight.set(key, p);
  try { return await p; } finally { _sendInFlight.delete(key); }
}

async function _doMaybeSendRetainerPaymentLink(leadId, { notifyIfMissing = false, warnIfSent = false } = {}) {
  const lead = await leadService.getLead(leadId);
  if (!lead) return;
  if (!lead.retainerSigned) {
    // Pay-with-agreement (D2): a fee edit while the client holds a payment email for another amount
    // sends the client nothing — staff get a note to re-issue. The gate itself stays signed-only.
    if (warnIfSent && PAS.enabled()) await PAS.noteIfHeldAmountStale(lead);
    return; // fee set early — wait for signing
  }
  // Its case was deleted and this consultation record kept (point 8): no payment request goes out by itself.
  if (String(lead.caseDeleted || '').trim() && !String(lead.clientMasterItemId || '').trim()) {
    console.log(`[Retainer2] Payment request for lead ${leadId} not sent — its case was deleted (${String(lead.caseDeleted).trim()})`);
    return;
  }
  // Held: signed while the outcome was not Retain (onRetainerSigned's gate) — the payment
  // request waits until Retain opens the case (round-2 review: a fee edit used to send it).
  if (require('./retainerCountersignService').parseRetainerCountersign(lead).signedHeld
      && !String(lead.clientMasterItemId || '').trim() && String(lead.outcome || '').trim() !== 'Retain') {
    console.log(`[Retainer2] Payment request for lead ${leadId} waits — the signature is held until the outcome is Retain`);
    return;
  }

  // The retainer is collected by e-transfer, milestone-by-milestone. At signing we
  // email the client the FIRST milestone's e-transfer request (amount + HST, the
  // e-transfer address + a reference); milestones 2..N are requested from the panel
  // when they fall due. The payment itself is reconciled manually ("Mark paid").
  const ms = require('./milestonePaymentService');
  const first = ms.scheduleRows(lead)[0];
  if (!first || !(first.totalCents > 0)) {
    console.log(`[Retainer2] No Retainer Fee / milestones set for lead ${leadId} — e-transfer request NOT sent`);
    if (notifyIfMissing) {
      await postLeadNote(leadId,
        '⚠ Retainer signed, but no Retainer Fee is set. Enter the "Retainer Fee (CAD)" on this lead and the first-milestone e-transfer request will be emailed to the client automatically.');
    }
    return;
  }

  // Idempotent: if the first milestone was already requested/paid, the request
  // service refuses (badRequest) — a re-fire (e.g. re-typing the fee) is a no-op.
  try {
    await ms.sendMilestoneEtransferRequest(leadId, 0);
  } catch (e) {
    if (e.badRequest) {
      console.log(`[Retainer2] First-milestone e-transfer request already handled for lead ${leadId}: ${e.message}`);
      // The signing path withheld the request because the record already reads
      // paid. Say so on the lead: a paid date the sync backstamped from a case
      // set to Paid by hand is not cleared when the case is corrected, so a
      // client who has NOT paid would otherwise be skipped in silence.
      if (notifyIfMissing && PAS.enabled() && PAS.paidBeforeSigning(lead)
          && (e.code === 'ALREADY_PAID' || (ms.parsePayments(lead)[0] || {}).status === 'paid')) {
        // Pay-with-agreement: paying first is normal now — a calm note, not "the date may be wrong".
        await postLeadNote(leadId, require('./payAtSendTexts').noteCalmPaidFirst(String(lead.retainerPaid || '').trim()));
      } else if (notifyIfMissing && e.code === 'ALREADY_PAID') {
        await postLeadNote(leadId,
          `ℹ First-milestone e-transfer request NOT sent — the retainer is already recorded as paid on ${String(lead.retainerPaid || '').trim() || 'an earlier date'}. ` +
          'If that date is wrong, an admin can undo it (Payments → Undo…) and re-send the request from the panel.');
      }
      // Money is already on file (a part-payment): the client owes the balance,
      // so no request for the full amount goes out — at signing or on a fee edit.
      if (e.code === 'PART_PAID' && (notifyIfMissing || warnIfSent)) {
        await postLeadNote(leadId, `ℹ First-milestone e-transfer request NOT sent — ${e.message}`);
      } else if (warnIfSent && e.code !== 'ALREADY_PAID') {
        await postLeadNote(leadId,
          'ℹ The first-milestone e-transfer request was already emailed to this client — changing the Retainer Fee does not resend it.');
      }
    } else { throw e; }
  }
}

module.exports = { onOutcomeRetain, maybeSendRetainerAgreement, pdfProblemWords, sendBlocker, agreementPrintsAddress, voidAndReissueRetainer, buildRetainerPdf, getRetainerDocument, onRetainerSigned, maybeSendRetainerPaymentLink, feeToCents, retainerSigners };
