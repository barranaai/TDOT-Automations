/**
 * retainerCountersignService — the RCIC's countersignature on the CLIENT-SIGNED
 * retainer agreement. Mirrors the consultation countersign (consultAgreementService)
 * with the same hardening, built as its own module so the live consult flow
 * stays untouched:
 *   - a SECOND Documenso envelope (externalId retainer2-<leadId>) wrapping the
 *     client-signed PDF, sole signer = the routed RCIC
 *   - field ANCHORED to the "Signature of RCIC" label (never a fixed % — the
 *     Praj incident), static fallback only when the PDF can't be parsed
 *   - state as JSON in lead column retainerCountersign {clientEnvelopeId,
 *     clientItemId, envelopeId, itemId, signUrl, sentAt, signedAt}
 *   - on completion: fully-signed PDF replaces the canonical OneDrive copy and
 *     is emailed to the client as an attachment
 *   - idempotent completion, single-flight issue, origin-checked signUrl
 *
 * Storage nuance vs the consult flow: a signed retainer ALWAYS opens a case,
 * which renames the client folder from "{name} - LEAD-{id}" to
 * "{name} - {caseRef}" — so reads/writes resolve the REAL case ref first and
 * only fall back to the LEAD-named folder.
 */

'use strict';

const leadService = require('./leadService');
const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');

const SIGNED_FILENAME = 'retainer-agreement-SIGNED.pdf';

// The day kept in the countersign record (sent / signed, consultant and sponsor): the UTC
// day as always, or the Toronto day once the switch DATE_STAMPS_TORONTO is on
// (utils/torontoTime stampDay; 2026-12-05). The dates are shown and checked for
// "is there one" only — nothing does arithmetic on them.
function todayISO() { return require('../utils/torontoTime').stampDay(); }
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** PURE — the countersign state stored as JSON on the lead ({} when unset). */
function parseRetainerCountersign(lead) {
  try {
    const v = JSON.parse(String((lead && lead.retainerCountersign) || ''));
    return (v && typeof v === 'object') ? v : {};
  } catch (_) { return {}; }
}

/**
 * The OneDrive folder refs to try, most-likely first: the renamed case folder
 * ("{name} - {caseRef}", read live from Client Master) and the pre-rename lead
 * folder ("{name} - LEAD-{id}").
 */
// One implementation for the whole app (src/utils/clientFolderRefs) — the same
// resolution now guards the retainer, consult-agreement, pre-consult, signed-
// capture and intake-archive paths, so they cannot drift apart again.
const candidateFolderRefs = (lead) => require('../utils/clientFolderRefs').candidateFolderRefs(lead);

async function storeSignedToOneDrive(lead, pdf) {
  const oneDrive = require('./oneDriveService');
  // writeRef, not candidateFolderRefs[0]: the case reference reaches Client
  // Master a moment BEFORE the folder is renamed to carry it, and naming the
  // case folder inside that window creates it as a SECOND folder beside the
  // real one (Gauri 2026-09-04, point 12). The folder that exists wins.
  const ref = await require('../utils/clientFolderRefs').writeRef(lead);
  await oneDrive.ensureClientFolder(ref).catch(() => {});
  await oneDrive.uploadFile({ ...ref, category: 'Retainer', filename: SIGNED_FILENAME, buffer: pdf, mimeType: 'application/pdf' });
}

/**
 * The signed retainer PDF, newest signature state first. Once countersigned,
 * the retainer2 envelope is the source of truth (a replayed client-completion
 * can regress the OneDrive copy); before that, OneDrive (case folder, then
 * lead folder), then the client envelope download. null = nothing retrievable.
 */
async function getSignedRetainerPdf(lead) {
  const documenso = require('./documensoService');
  const rc = parseRetainerCountersign(lead);
  if (rc.signedAt) {
    // The item id can be blank (some envelope-create responses omit it) —
    // recover it from the envelope itself before giving up on the download.
    let itemId = rc.itemId;
    if (!itemId && rc.envelopeId) {
      try {
        const env = await documenso.getEnvelope(rc.envelopeId);
        itemId = env && env.envelopeItems && env.envelopeItems[0] && env.envelopeItems[0].id;
      } catch (_) { /* fall through to OneDrive */ }
    }
    if (itemId) {
      try {
        const pdf = await documenso.downloadSignedPdf(itemId);
        if (pdf && pdf.length) {
          try { await storeSignedToOneDrive(lead, pdf); } catch (_) { /* heal is best-effort */ }
          return pdf;
        }
      } catch (err) { console.warn(`[RetainerCountersign] countersigned download failed (item ${itemId}, lead ${lead.id}) — falling back to OneDrive: ${err.message}`); }
    }
  }
  try {
    const oneDrive = require('./oneDriveService');
    for (const ref of await candidateFolderRefs(lead)) {
      const pdf = await oneDrive.readFile({ ...ref, subfolder: 'Retainer', filename: SIGNED_FILENAME }).catch(() => null);
      if (pdf && pdf.length) return pdf;
    }
  } catch (err) { console.warn(`[RetainerCountersign] OneDrive signed-copy read failed for lead ${lead.id}: ${err.message}`); }
  for (const itemId of [rc.clientItemId].filter(Boolean)) {
    try {
      const pdf = await documenso.downloadSignedPdf(itemId);
      if (pdf && pdf.length) return pdf;
    } catch (err) { console.warn(`[RetainerCountersign] Documenso signed download failed (item ${itemId}, lead ${lead.id}): ${err.message}`); }
  }
  return null;
}

const _inFlight = new Map(); // leadId → Promise — concurrent portal clicks share ONE issue attempt

async function startRetainerCountersign(leadId) {
  const key = String(leadId);
  // A concurrent caller awaits the SAME issue and must be able to tell it
  // didn't cause one — otherwise two webhook deliveries each announce an
  // envelope that was only created once.
  if (_inFlight.has(key)) return _inFlight.get(key).then((r) => ({ ...r, coalesced: true }));
  const p = _doStartRetainerCountersign(leadId).finally(() => _inFlight.delete(key));
  _inFlight.set(key, p);
  return p;
}

/**
 * Issue (or return the already-issued) RCIC countersign envelope for a lead
 * whose CLIENT has signed the retainer. Same contract as the consult flow:
 *   { alreadySigned: true } | { envelopeId, signUrl, resumed?, persistFailed? }
 * @throws {Error} .badRequest / .notFound with staff-readable messages
 */
async function _doStartRetainerCountersign(leadId) {
  const documenso = require('./documensoService');
  const { safeSignUrl } = require('./consultAgreementService');
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Lead not found'); e.notFound = true; throw e; }
  if (!documenso.isEnabled()) { const e = new Error('E-signing (Documenso) is not enabled.'); e.badRequest = true; throw e; }
  if (!(lead.retainerSigned && String(lead.retainerSigned).trim())) {
    const e = new Error('The client has not signed the retainer agreement yet — the consultant signs after the client.');
    e.badRequest = true; throw e;
  }
  const rc = parseRetainerCountersign(lead);
  if (rc.signedAt) return { alreadySigned: true };
  if (rc.envelopeId) {
    // Envelopes issued before signing-link resolution existed stored no URL —
    // recover it now so the resumed click still opens the signing page.
    let url = safeSignUrl(rc.signUrl);
    if (!url) {
      url = safeSignUrl(await documenso.recipientSignUrl(rc.envelopeId));
      if (url) leadService.updateLead(leadId, { retainerCountersign: JSON.stringify({ ...rc, signUrl: url }) }).catch(() => {});
    }
    return { envelopeId: rc.envelopeId, signUrl: url, resumed: true };
  }

  const consultant = require('../../config/consultantRouting').resolveConsultant(lead);
  if (!consultant || !consultant.email) {
    const e = new Error('No consultant email on record — cannot issue the countersign envelope.');
    e.badRequest = true; throw e;
  }

  // The document being countersigned is the CLIENT-SIGNED copy — never a fresh
  // render, so the final PDF carries both signatures.
  const pdf = await getSignedRetainerPdf(lead);
  if (!pdf) {
    const e = new Error('The client-signed retainer PDF could not be retrieved (OneDrive + Documenso) — cannot start the countersign.');
    e.badRequest = true; throw e;
  }

  let env;
  try {
    env = await documenso.sendForSignature({
      pdfBuffer: pdf,
      title: `TDOT Retainer Agreement — ${lead.fullName || 'Client'} (RCIC countersign)`,
      externalId: documenso.externalIdFor('retainer2', lead.id),
      signer: { email: consultant.email, name: consultant.name || consultant.email },
      subject: `Countersign: retainer agreement — ${lead.fullName || 'client'}`,
      message: 'The client has signed their retainer agreement. Please add your signature as the retained RCIC.',
      // Anchored to the RCIC's own label on the execution page; the static
      // fallback (measured on the rendered pa template: RCIC line at ~42.7%)
      // applies only when the PDF can't be parsed.
      signaturePosition: { positionX: 11, positionY: 35, width: 40, height: 6 },
      signatureAnchorItem: { anchors: [/^signature of\s+rcic/i], gapPct: 2 },
    });
  } catch (err) {
    console.error(`[RetainerCountersign] envelope FAILED for lead ${leadId}: ${err.message}`);
    const e = new Error(`Could not issue the countersign envelope: ${err.message}`);
    e.badRequest = true; throw e;
  }

  const state = { ...rc, envelopeId: env.envelopeId, itemId: env.envelopeItemId || '', signUrl: safeSignUrl(env.signUrl), sentAt: todayISO() };
  let persistFailed = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try { await leadService.updateLead(leadId, { retainerCountersign: JSON.stringify(state) }); persistFailed = false; break; }
    catch (err) {
      persistFailed = true;
      console.warn(`[RetainerCountersign] state persist attempt ${attempt} failed for lead ${leadId} (envelope ${env.envelopeId} IS distributed — a retry may duplicate it): ${err.message}`);
    }
  }
  return { envelopeId: env.envelopeId, signUrl: state.signUrl, ...(persistFailed ? { persistFailed: true } : {}) };
}

/**
 * retainer2 webhook completion: stamp signedAt (idempotent — replays are
 * no-ops), store the fully-signed PDF to the case folder, and email the client
 * their copy. The email only ever attaches the retainer2 envelope's own PDF.
 */
async function recordRetainerCountersignComplete(lead, { signedPdf, stored } = {}) {
  const leadId = lead.id;
  const fresh = await leadService.getLead(leadId).catch(() => null);
  const current = parseRetainerCountersign(fresh || lead);
  if (current.signedAt) return { emailed: false, signedAt: current.signedAt, alreadyRecorded: true };
  const state = { ...current, signedAt: todayISO() };
  await leadService.updateLead(leadId, { retainerCountersign: JSON.stringify(state) });

  let emailed = false;
  let pdf = (signedPdf && signedPdf.length) ? signedPdf : null;
  if (!pdf && state.itemId) {
    try { pdf = await require('./documensoService').downloadSignedPdf(state.itemId); }
    catch (err) { console.warn(`[RetainerCountersign] countersigned PDF re-download failed for lead ${leadId}: ${err.message}`); }
  }
  if (pdf && pdf.length && !stored) {
    // The generic capture store is skipped for retainer2 — THIS write targets
    // the renamed case folder instead of resurrecting the stale LEAD folder.
    try { await storeSignedToOneDrive(lead, pdf); stored = true; } catch (err) { console.warn(`[RetainerCountersign] signed store failed for lead ${leadId}: ${err.message}`); }
  }
  if (lead.email && pdf && pdf.length) {
    const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
      <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
        <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your signed retainer agreement</h1></div>
      <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
        <p>Hi ${esc((lead.fullName || 'there').split(' ')[0])},</p>
        <p>Your retainer agreement has now been signed by both you and your consultant. Your copy of the fully signed agreement is attached to this email for your records.</p>
        ${require('../utils/clientContact').replyNoticeHtml('case', { margin: '24px 0 0' })}
      </div></div>`;
    try {
      // the case normally opened at the client's signature: "<text> — <ref> · <stage>" from the case
      // read now (the fresh lead's Client Master id); no case or a failed read → the plain subject
      const onCase = {};   // the case id + ref from the same read, for the stamp (empty if the read failed)
      const subject = await require('./clientMasterService').leadCaseSubject(fresh || lead, 'Your fully signed TDOT Immigration retainer agreement', '[RetainerCountersign]', onCase);
      await require('./microsoftMailService').sendEmail({
        to: lead.email, subject, html,
        replyTo: require('../utils/clientContact').CLIENT_REPLY_TO,
        attachments: [{ filename: 'retainer-agreement-signed.pdf', buffer: pdf, mimeType: 'application/pdf' }],
        tag: { leadId, caseRef: onCase.caseRef, caseItemId: onCase.caseItemId, kind: 'retainer-signed' },
      });
      emailed = true;
    } catch (err) { console.error(`[RetainerCountersign] fully-signed copy email FAILED for lead ${leadId}: ${err.message}`); }
  }

  try {
    await require('./mondayApi').query(
      `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
      { i: String(leadId), b: emailed
        ? `✍️ <b>Retainer agreement countersigned by the consultant</b>${stored ? ' — fully-signed copy saved to OneDrive and' : ' —'} emailed to the client.`
        : `✍️ <b>Retainer agreement countersigned by the consultant</b>${stored ? ' — fully-signed copy saved to OneDrive.' : '.'} ⚠️ The client copy email did NOT go out — please forward the signed agreement to the client manually.` }
    );
  } catch (err) { console.warn(`[RetainerCountersign] note failed for ${leadId}: ${err.message}`); }

  // ACTIVATION GATE completion trigger (meeting 2026-08-13): when the RCIC
  // countersignature is the LAST piece — client already signed and paid — the
  // deferred case advance runs here. Read the lead fresh (the state write
  // above changed it) and evaluate the same gate the payment path uses.
  try {
    // Two read attempts — this is the LAST-piece trigger; a single stale read
    // must not skip the advance (the 15-min reconciler is the final backstop,
    // but minutes matter for the client's intake email).
    let latest = null;
    for (let attempt = 1; attempt <= 2 && !latest; attempt++) {
      latest = await leadService.getLead(leadId).catch(() => null);
      if (!latest && attempt === 1) await new Promise((r) => setTimeout(r, 1500));
    }
    if (latest && latest.clientMasterItemId) {
      let gate = require('./caseGateService').signatureGateForLead(latest);
      const paid = !!(latest.retainerPaid && String(latest.retainerPaid).trim());
      if (!gate.complete && paid) {
        // The signedAt we just wrote may not be readable yet — force it.
        gate = require('./caseGateService').signatureGateForLead({
          ...latest, retainerCountersign: JSON.stringify({ ...state }),
        });
      }
      if (gate.complete && paid) {
        console.log(`[RetainerCountersign] Gate complete for lead ${leadId} — running the deferred case advance`);
        await require('./paymentService').advanceCaseToPaid(latest);
      }
    }
  } catch (err) {
    console.warn(`[RetainerCountersign] deferred case advance failed for lead ${leadId}: ${err.message}`);
  }
  return { emailed, signedAt: state.signedAt };
}

// ─── Post-hoc inviter/sponsor/dependent co-signature ─────────────────────────
// For pa-inviter agreements executed BEFORE parallel co-signing existed
// (2026-08-10): the PA and RCIC have signed, but the inviter's line is blank.
// This issues a separate envelope to the inviter over the CURRENT fully-signed
// PDF, so the final document carries all three signatures. State rides in the
// countersign JSON as inviterEnvelopeId/inviterItemId/inviterSentAt/
// inviterSignedAt; externalId type 'retainerinv' routes the completion webhook
// to recordInviterSignatureComplete.

const _invInFlight = new Map();

async function sendInviterSignatureRequest(leadId, opts = {}) {
  const key = String(leadId);
  if (_invInFlight.has(key)) return _invInFlight.get(key).then((r) => ({ ...r, coalesced: true }));
  const p = _doSendInviterSignatureRequest(leadId, opts);
  _invInFlight.set(key, p);
  try { return await p; } finally { _invInFlight.delete(key); }
}

/**
 * @param {boolean} opts.reissue  void the previously-issued (still unsigned)
 *   envelope and send a fresh one — for a mis-placed field. The old envelope is
 *   deleted in Documenso best-effort; when that fails the result carries
 *   oldEnvelopeActive so staff know to void it in the dashboard.
 */
async function _doSendInviterSignatureRequest(leadId, { reissue = false } = {}) {
  const documenso = require('./documensoService');
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error(`Lead ${leadId} not found.`); e.badRequest = true; throw e; }

  const invName  = String(lead.inviterName || '').trim();
  const invEmail = String(lead.inviterEmail || '').trim();
  if (!invName || !invEmail || !/@/.test(invEmail)) {
    const e = new Error('The lead has no complete Inviter/Sponsor/Dependent name + email — fill them in the retainer panel first.');
    e.badRequest = true; throw e;
  }
  if (!(lead.retainerSigned && String(lead.retainerSigned).trim())) {
    const e = new Error('The client has not signed this retainer yet — new sends already include the inviter automatically; this action is only for agreements that went out PA-only.');
    e.badRequest = true; throw e;
  }

  let rc = parseRetainerCountersign(lead);
  if (rc.inviterSignedAt) return { alreadySigned: true, signedAt: rc.inviterSignedAt };
  let oldEnvelopeActive = false;
  if (rc.inviterEnvelopeId) {
    if (!reissue) return { envelopeId: rc.inviterEnvelopeId, resumed: true };
    // Reissue: void the unsigned envelope so the co-signer never has two live
    // signing requests; if the delete fails, say so rather than pretending.
    try { await documenso.deleteEnvelope(rc.inviterEnvelopeId); }
    catch (err) {
      oldEnvelopeActive = true;
      console.warn(`[RetainerCountersign] old inviter envelope ${rc.inviterEnvelopeId} could not be voided (lead ${leadId}): ${err.message}`);
    }
    rc = { ...rc, inviterEnvelopeId: '', inviterItemId: '', inviterSentAt: '' };
  }

  // Sign over the CURRENT canonical copy (client + RCIC signatures when the
  // countersign is done) — never a fresh render.
  const pdf = await getSignedRetainerPdf(lead);
  if (!pdf) {
    const e = new Error('The signed retainer PDF could not be retrieved (OneDrive + Documenso) — cannot request the co-signature.');
    e.badRequest = true; throw e;
  }

  let env;
  try {
    env = await documenso.sendForSignature({
      pdfBuffer: pdf,
      title: `TDOT Retainer Agreement — ${lead.fullName || 'Client'} (co-signer)`,
      externalId: documenso.externalIdFor('retainerinv', lead.id),
      signer: {
        email: invEmail, name: invName,
        // The inviter's line is the SECOND client "Signature of …" label —
        // position-based, since family names can be identical/prefixing.
        anchorItem: { anchors: [/^signature of\s+(?!rcic)/i], occurrence: 2, gapPct: 2 },
        position: { positionX: 11, positionY: 27, width: 40, height: 6 },
      },
      subject: `Please co-sign: retainer agreement — ${lead.fullName || 'client'}`,
      message: 'You are named as the Inviter/Sponsor/Dependent on this retainer agreement. Please review and add your signature. Thank you — TDOT Immigration.',
    });
  } catch (err) {
    const e = new Error(`Could not issue the co-signature envelope: ${err.message}`);
    e.badRequest = true; throw e;
  }

  const state = { ...rc, inviterEnvelopeId: env.envelopeId, inviterItemId: env.envelopeItemId || '', inviterSentAt: todayISO() };
  let persistFailed = false;
  try { await leadService.updateLead(leadId, { retainerCountersign: JSON.stringify(state) }); }
  catch (err) {
    persistFailed = true;
    console.warn(`[RetainerCountersign] inviter state persist failed for lead ${leadId} (envelope ${env.envelopeId} IS distributed): ${err.message}`);
  }
  try {
    await require('./mondayApi').query(
      `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
      { i: String(leadId), b: `🖋️ <b>Co-signature request sent to the Inviter/Sponsor/Dependent</b> — ${esc(invName)} &lt;${esc(invEmail)}&gt; ` +
        `(envelope <code>${esc(String(env.envelopeId))}</code>). The final copy with all signatures is saved automatically once they sign.` });
  } catch (_) { /* note is best-effort */ }
  return { envelopeId: env.envelopeId, placedFields: env.placedFields,
    ...(persistFailed ? { persistFailed: true } : {}),
    ...(oldEnvelopeActive ? { oldEnvelopeActive: true } : {}) };
}

/** retainerinv webhook completion: stamp inviterSignedAt, store the final PDF. */
async function recordInviterSignatureComplete(lead, { signedPdf } = {}) {
  const leadId = lead.id;
  const fresh = await leadService.getLead(leadId).catch(() => null);
  const current = parseRetainerCountersign(fresh || lead);
  if (current.inviterSignedAt) return { signedAt: current.inviterSignedAt, alreadyRecorded: true };
  // ORDER-PROOFING: if the RCIC countersign envelope is still PENDING, it wraps
  // the client-only copy — were Shafoli to sign it after this, her completion
  // would overwrite the stored file with a version missing the co-signature.
  // Void the stale envelope and re-issue it below over the co-signed copy, so
  // the final document carries ALL signatures whatever order people sign in.
  const rcicPending = Boolean(current.envelopeId && !current.signedAt);
  const state = { ...current, inviterSignedAt: todayISO(),
    ...(rcicPending ? { envelopeId: '', itemId: '', signUrl: '', sentAt: '' } : {}) };
  await leadService.updateLead(leadId, { retainerCountersign: JSON.stringify(state) });
  if (rcicPending) {
    try { await require('./documensoService').deleteEnvelope(current.envelopeId); }
    catch (err) { console.warn(`[RetainerCountersign] stale RCIC envelope ${current.envelopeId} could not be voided (lead ${leadId}): ${err.message}`); }
  }

  let pdf = (signedPdf && signedPdf.length) ? signedPdf : null;
  if (!pdf && state.inviterItemId) {
    try { pdf = await require('./documensoService').downloadSignedPdf(state.inviterItemId); }
    catch (err) { console.warn(`[RetainerCountersign] inviter-signed PDF download failed for lead ${leadId}: ${err.message}`); }
  }
  let stored = false;
  if (pdf && pdf.length) {
    try { await storeSignedToOneDrive(lead, pdf); stored = true; }
    catch (err) { console.warn(`[RetainerCountersign] inviter-signed store failed for lead ${leadId}: ${err.message}`); }
  }
  // Re-issue the RCIC countersign over the CO-SIGNED copy just stored — the
  // consultant's fresh email replaces the voided one, and her signature lands
  // on the version carrying the co-signature. startRetainerCountersign reads
  // the cleared state (persisted above) so it issues fresh instead of resuming.
  let rcicReissued = false;
  if (rcicPending) {
    try { const r = await startRetainerCountersign(leadId); rcicReissued = Boolean(r && r.envelopeId && !r.resumed); }
    catch (err) { console.warn(`[RetainerCountersign] RCIC re-issue after co-signature failed for lead ${leadId}: ${err.message}`); }
  }
  try {
    await require('./mondayApi').query(
      `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
      { i: String(leadId), b: `✍️ <b>Inviter/Sponsor/Dependent co-signature captured</b>${stored
        ? ' — the co-signed copy replaced the stored SIGNED agreement.'
        : '. ⚠️ The co-signed copy could NOT be saved to OneDrive — download it from the Documenso dashboard and file it manually.'}${
        rcicPending ? (rcicReissued
          ? ' The consultant’s pending countersign envelope was re-issued over this co-signed version — their previous signing email is void; the new one is in their inbox.'
          : ' ⚠️ The consultant’s pending countersign could NOT be re-issued automatically — click “Sign retainer as consultant” to issue it over the co-signed copy.') : ''}` });
  } catch (_) { /* note is best-effort */ }
  return { signedAt: state.inviterSignedAt, stored, ...(rcicPending ? { rcicReissued } : {}) };
}

module.exports = {
  parseRetainerCountersign, getSignedRetainerPdf, startRetainerCountersign, recordRetainerCountersignComplete,
  sendInviterSignatureRequest, recordInviterSignatureComplete,
  candidateFolderRefs, // shared with the consult flow — same rename-aware folder resolution
};
