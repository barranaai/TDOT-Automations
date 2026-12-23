/**
 * Client Portal Service
 *
 * Builds the unified client-facing landing page at /client/:caseRef?t=<token>.
 * One URL, one bookmarkable view that surfaces:
 *   - Case header (name, ref, current stage)
 *   - Pending actions banner (rework docs, missing Q fields)
 *   - Questionnaire card (completion %, last saved, "Continue" button)
 *   - Documents card (received/total, "Manage Documents" button)
 *   - Contact strip
 *
 * All state is queried LIVE from Monday + OneDrive on every page load — no
 * caching. The portal never writes; it's a read-only aggregator over data
 * the existing services own. That means:
 *   - Webhook automation logic is untouched
 *   - The questionnaire and document upload flows continue to work as the
 *     authoritative entry points; the portal just routes clients to them
 *
 * Token security mirrors /q/<caseRef> exactly — uses
 * htmlQuestionnaireService.validateAccess so a stale or wrong token returns
 * the same error as the Q page would.
 */

'use strict';

const mondayApi    = require('./mondayApi');
const docFormSvc   = require('./documentFormService');
const htmlQ        = require('./htmlQuestionnaireService');
const { isDocsOutsideApp } = require('../../config/caseTypes');
const { clientMasterBoardId } = require('../../config/monday');
const { LOGO_URL } = require('../branding');  // self-hosted logo on the CURRENT public domain
const uploadLimits = require('../utils/uploadLimits');

const BASE_URL = process.env.RENDER_URL || 'https://tdot-automations.onrender.com';

// Reuse the same column IDs the rest of the system uses.
const CM = {
  caseRef:           'text_mm142s49',
  caseType:          'dropdown_mm0xd1qn',
  caseStage:         'color_mm0x8faa',
  qReadiness:        'numeric_mm0x9dea',
  qCompletionStatus: 'color_mm0x9s08',   // Done = submitted (fallback when the manifest cannot be read)
  caseManager:       'multiple_person_mm0xhmgk',
  clientEmail:       'text_mm0xw6bp',
};

// ─── HTML escaping ──────────────────────────────────────────────────────────

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * "jasnoor.k@gmail.com" → "j***@gmail.com" — enough for staff to confirm the
 * destination, no more. Anything that is not ONE plain address (a display
 * name, two addresses, spaces) masks fully, so a second address can never
 * ride into the case thread in clear text.
 */
function maskEmail(email) {
  const s = String(email || '').trim();
  if (!s) return '';
  const at = s.lastIndexOf('@');
  if (at < 1 || /[\s,;<>]/.test(s) || s.indexOf('@') !== at) return '***';
  return Array.from(s)[0] + '***' + s.slice(at);
}

// Serialise a value into an inline <script> safely: JSON.stringify does NOT
// escape `</script>`, so neutralise every `<` (same convention as the admin
// pages' jsLit).
function jsLit(v) {
  return JSON.stringify(v).replace(/</g, '\\u003c');
}

// ─── Client journey stepper ─────────────────────────────────────────────────
//
// Clients shouldn't decode internal ops stages ("Internal Review", "Stuck").
// Map every Case Stage onto a warm five-step journey. Unrecognised stages are
// active ops labels, so they read as "we're working on it" (step 3) rather
// than guessing precisely and being wrong.

const JOURNEY_STEPS = [
  'Case opened',
  'Your questionnaire & documents',
  'We prepare your application',
  'Application submitted',
  'Decision',
];

const STAGE_TO_STEP = {
  'not started': 0, 'pre-onboarding': 0, 'unknown': 0, '': 0,
  // Retainer signed, collection not yet started — the questionnaire/documents
  // step is CURRENT (unmapped stages fall through to step 2, which would show
  // step 1 as already ✓done while the pending banner says it hasn't started).
  'retainer confirmed': 1,
  'document collection started': 1,
  'internal review': 2, 'submission preparation': 2, 'submission ready': 2, 'stuck': 2,
  // Application in progress / in a pool waiting for an invitation — the client's
  // part (questionnaire + documents) is done and we're actively working. Mapped
  // explicitly so these real board stages don't fall through the unrecognised
  // default and mis-render the journey.
  'profile created': 2, 'profile linked': 2, 'ads posted': 2, 'task done': 2,
  'profile reviewed': 2, 'profile updated': 2,
  'submitted': 3, 'application submitted': 3,
  // After submission (board labels, census 2026-10-12): an LMIA goes to "LMIA Submitted"; a submitted
  // case can move on to "ADR" (IRCC asked for more documents) or "Reconsideration". Before 2026-12-03
  // these fell through to step 2 and clients read "We prepare your application" (owner's choice:
  // "Application submitted" + a short note).
  'lmia submitted': 3, 'adr': 3, 'reconsideration': 3,
  'approved': 4, 'refused': 4, 'closed': 4, 'withdrawn': 4, 'cancelled': 4, 'archived': 4,
};

// Submitted-step stages with a short note after "Application submitted" (owner, 2026-12-03).
const SUBMITTED_NOTE = {
  adr: 'Application submitted · more documents requested',
  reconsideration: 'Application submitted · reconsideration requested',
};

// Decision-step outcomes get their own client-facing label + tone.
const DECISION_LABEL = {
  approved:  { label: 'Approved 🎉', tone: 'good' },
  refused:   { label: 'Decision received', tone: 'end' },
  closed:    { label: 'Case closed', tone: 'end' },
  withdrawn: { label: 'Case withdrawn', tone: 'end' },
  cancelled: { label: 'Case cancelled', tone: 'end' },
  archived:  { label: 'Case archived', tone: 'end' },
};

/**
 * PURE: internal Case Stage → the client journey position.
 * @returns {{ step: number, steps: string[], label: string, tone: 'good'|'active'|'end' }}
 */
function clientStage(caseStage, { docsOutsideApp = false } = {}) {
  const key = String(caseStage || '').trim().toLowerCase();
  const step = (key in STAGE_TO_STEP) ? STAGE_TO_STEP[key] : 2; // unrecognised = in progress with TDOT
  // H & C, Faran 2026-12-24: no questionnaire in the app — step 1 says documents only
  const steps = docsOutsideApp ? JOURNEY_STEPS.map((s, i) => (i === 1 ? 'Your documents' : s)) : JOURNEY_STEPS;
  if (step === 4) {
    const d = DECISION_LABEL[key] || { label: 'Decision', tone: 'end' };
    return { step, steps, label: d.label, tone: d.tone };
  }
  return { step, steps, label: SUBMITTED_NOTE[key] || steps[step], tone: step === 3 ? 'good' : 'active' };
}

// ─── Client timeline ────────────────────────────────────────────────────────
//
// The cockpit's buildTimeline speaks staff shorthand. Re-voice each event for
// the client ("We received your document: Passport"), and drop anything that
// isn't theirs to see — unknown titles are dropped rather than leaked.

const CLIENT_TITLE_MAP = [
  [/^Inquiry received$/,                 () => 'We received your inquiry'],
  [/^Booking invite sent$/,              () => 'Consultation invitation sent to you'],
  [/^Consultation scheduled$/,           () => 'Your consultation was booked'],
  [/^Consultation held$/,                () => 'Your consultation took place'],
  [/^Consultation agreement emailed$/,   () => 'Consultation agreement sent to you'],
  [/^Retainer agreement sent$/,          () => 'Your retainer agreement was sent'],
  [/^Retainer signed — case opened$/,    () => 'Retainer signed — your case opened'],
  [/^First retainer payment recorded$/,  () => 'Your first payment was received — thank you'],
  [/^e-Transfer requested — (.+)$/,      (m) => `Payment requested — ${m[1]}`],
  [/^Paid — (.+)$/,                      (m) => `Payment received — ${m[1]} — thank you`],
  [/^Part-payment — (.+)$/,              (m) => `Part-payment received — ${m[1]} — thank you`],
  [/^Document received — (.+)$/,         (m) => `We received your document: ${m[1]}`],
  [/^Questionnaire submitted — (.+)$/,   (m) => `Questionnaire submitted — ${m[1]}`],
];

/** Toronto calendar date (YYYY-MM-DD) — the firm's clock, not the server's. */
function torontoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
}

/**
 * PURE: staff timeline events → client-voiced events (unknown titles dropped).
 * Truthfulness rules (`today` injectable for tests):
 *  - "Consultation held" is stamped with the SLOT date at booking time, so it
 *    is SUPPRESSED until that day arrives — the portal must never say a future
 *    consultation "took place";
 *  - a future consultation slot reads as upcoming ("is scheduled"), past ones
 *    as "was booked";
 *  - the generic first-payment event is dropped whenever a milestone "Paid"
 *    or "Part-payment" event exists — they describe the same money and rendered
 *    as a duplicate (a part-payment on milestone 1 starts the case, 2026-10-13).
 */
function toClientTimeline(events, today = torontoToday()) {
  const list = events || [];
  const hasMilestonePaid = list.some((ev) => /^(Paid|Part-payment) — /.test(ev.title || ''));
  const out = [];
  for (const ev of list) {
    const staffTitle = ev.title || '';
    const isFuture = String(ev.date || '').slice(0, 10) > today;
    if (isFuture && /^Consultation held$/.test(staffTitle)) continue;
    if (hasMilestonePaid && /^First retainer payment recorded$/.test(staffTitle)) continue;
    for (const [re, fmt] of CLIENT_TITLE_MAP) {
      const m = re.exec(staffTitle);
      if (m) {
        let title = fmt(m);
        if (isFuture && /^Consultation scheduled$/.test(staffTitle)) title = 'Your consultation is scheduled';
        out.push({ date: ev.date, title, detail: ev.detail || '', kind: ev.kind });
        break;
      }
    }
  }
  return out;
}

// ─── Live data fetch ────────────────────────────────────────────────────────

/**
 * Fetch every piece of live state needed to render the portal in ONE
 * Monday round-trip + parallel OneDrive/document calls.
 */
async function getPortalSnapshot({ caseRef, validatedCase }) {
  // validatedCase already has: itemId, clientName, caseType, caseSubType, accessToken, formFiles
  const itemId = validatedCase.itemId;

  // 1+2. Everything independent runs in ONE parallel wave — the CM row, the
  //      document summary, the questionnaire manifest, and the lead-linked
  //      extras (payments/history; the SAME helper the staff cockpit uses).
  const cockpit = require('./caseCockpitService');
  // Questionnaire progress comes from the SAVED ANSWERS (Gauri 2026-09-04,
  // point 01): the Monday number used to be written only at Submit, so every
  // in-progress questionnaire read 0% / Not Started here. The member files are
  // the truth; the Monday columns are the fallback when they cannot be read.
  // loadMembers → getMemberStatuses is one chained entry of the parallel wave.
  const qReadMembers = async () => {
    const members = await htmlQ.loadMembers({ clientName: validatedCase.clientName, caseRef });
    try {
      return { members, qMembers: await htmlQ.getMemberStatuses({ clientName: validatedCase.clientName, caseRef, members, formFiles: validatedCase.formFiles }), unavailable: false };
    } catch (e) {
      console.warn(`[Portal] questionnaire status read failed for ${caseRef}: ${e.message}`);
      return { members, qMembers: members.map((m) => ({ ...m, hasData: false, completionPct: 0 })), unavailable: true };
    }
  };
  // The client's own Client ID (build step 5): the Client Master copy, read with the same row once that column is made.
  const cidCol = require('./clientIdDisplay').columns().cm;
  const [cmData, docSummary, qRead, extras] = await Promise.all([
    mondayApi.query(
      `query($itemId: ID!) {
         items(ids: [$itemId]) {
           column_values(ids: [
             "${CM.caseStage}", "${CM.qReadiness}", "${CM.qCompletionStatus}", "${CM.clientEmail}"${cidCol ? `, "${cidCol}"` : ''}
           ]) { id text value }
         }
       }`,
      { itemId: String(itemId) }
    ).catch(() => null),
    docFormSvc.getCaseSummary(caseRef).catch(() => ({ items: [] })),
    qReadMembers().catch((e) => { console.warn(`[Portal] members read failed for ${caseRef}: ${e.message}`); return { members: [], qMembers: [], unavailable: true }; }),
    cockpit.getLeadExtras(itemId, caseRef).catch(() => ({ lead: null, payments: null })),
  ]);
  const { members, qMembers, unavailable: qUnavailable } = qRead;
  const cmCols = cmData?.items?.[0]?.column_values || [];
  const colTxt = (id) => (cmCols.find(c => c.id === id)?.text || '').trim();

  const caseStage         = colTxt(CM.caseStage)         || 'Not Started';
  const qReadinessRaw     = colTxt(CM.qReadiness);
  const mondayQPct        = qReadinessRaw ? Math.max(0, Math.min(100, Math.round(Number(qReadinessRaw)))) : 0;
  const mondayQDone       = colTxt(CM.qCompletionStatus) === 'Done';

  const qProgress     = htmlQ.deriveQuestionnaireProgress({ members: qMembers, mondayPct: mondayQPct });
  const qReadinessPct = qProgress.pct;
  // Submitted when every member's manifest says so — OR the board says Done
  // and the manifest has no evidence either way (a submission whose manifest
  // write failed, a pre-manifest case, or a read failure). A manifest that
  // DOES carry stamps but not for every member (a family member added after
  // the submission) stays In Progress even though the board still reads Done.
  const manifestHasStamps = qMembers.some((m) => m && m.submittedAt);
  const qSubmitted    = qProgress.submitted || (mondayQDone && (qUnavailable || qMembers.length === 0 || !manifestHasStamps));

  // 3. Compute document counts
  const docItems = docSummary?.items || [];
  const docCounts = countDocItems(docItems);

  // 3b. Client-shaped checklist rows for the portal's Documents card — the id
  //     powers the token-gated per-document upload endpoint.
  const clientDocs = docItems.map((it) => ({
    id:             it.id,
    name:           it.name,
    status:         it.status || 'Missing',
    category:       it.category || 'General',
    applicantType:  it.applicantType || 'Principal Applicant',
    applicantLabel: it.applicantLabel || it.applicantType || 'Principal Applicant',
    reviewNotes:    it.reviewNotes || '',
    clientInstructions: it.clientInstructions || '',
    lastUpload:     it.lastUpload || '',
    optional:       it.optional === true,
  }));

  // 4. Questionnaire status — submitted member count from manifest
  const totalMembers     = members.length || 1;
  const submittedMembers = members.filter(m => m.submittedAt).length;

  // 5. Client-voiced history from the lead extras fetched in the parallel wave
  //    above. Legacy cases without a linked lead simply get an empty journey.
  const { lead, payments } = extras || { lead: null, payments: null };
  const timeline = toClientTimeline(cockpit.buildTimeline({
    lead,
    milestones: (payments && payments.milestones) || [],
    qMembers:   members || [],
    docItems,
  }));

  return {
    clientName: validatedCase.clientName,
    caseRef,
    caseType:    validatedCase.caseType,
    caseSubType: validatedCase.caseSubType,
    caseStage,
    // H & C, Faran 2026-12-24: no checklist and no questionnaire in the app — staff email the
    // OneDrive folder link + checklist by hand, so the page hides both progress cards.
    docsOutsideApp: isDocsOutsideApp(validatedCase.caseType),
    accessToken: validatedCase.accessToken,
    clientId:    cidCol ? require('./clientIdDisplay').shownId(colTxt(cidCol)) : '',   // '' = none: the line is left out
    qReadinessPct,
    qSubmitted,                          // every member submitted (or board Done) — decides "Submitted", not 100%
    qLabel:      qSubmitted ? 'Submitted' : qProgress.label,
    qUnavailable,                        // member files could not be read this load — no "click Submit" nudges
    // Staff view only: where a re-sent portal link would go (masked), and whether it can go anywhere.
    clientEmailMasked:  maskEmail(colTxt(CM.clientEmail)),
    clientEmailPresent: colTxt(CM.clientEmail) !== '',                          // something is in the cell…
    hasClientEmail:     /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(colTxt(CM.clientEmail)),   // …and it is ONE valid address
    docCounts,
    docItems: clientDocs,
    totalMembers,
    submittedMembers,
    journey: clientStage(caseStage, { docsOutsideApp: isDocsOutsideApp(validatedCase.caseType) }),
    timeline,
    payments,
  };
}

// ─── Page builder ───────────────────────────────────────────────────────────

/**
 * @param {object} snap     — output of getPortalSnapshot()
 * @param {object} [opts]
 * @param {'client'|'staff'} [opts.mode='client']  — which role the page is for
 * @param {string} [opts.staffName]                — shown in the staff badge when mode=staff
 */
/** PURE: the portal's document counts — N/A and optional-not-sent are counted so the card can leave them out. */
function countDocItems(docItems) {
  const docCounts = { total: (docItems || []).length, received: 0, reviewed: 0, rework: 0, missing: 0, na: 0, optionalOpen: 0 };
  for (const it of docItems || []) {
    const s = it.status || 'Missing';
    if (it.optional === true && s === 'Missing') docCounts.optionalOpen++;   // optional and not uploaded: not asked of the client (cut 2)
    if (s === 'Received')          docCounts.received++;
    else if (s === 'Reviewed')     docCounts.reviewed++;
    else if (s === 'Rework Required') docCounts.rework++;
    else if (s === 'Not Applicable')  docCounts.na++;   // staff confirmed it does not apply (2026-10-02)
    else                           docCounts.missing++;
  }
  return docCounts;
}

function buildPortalPage(snap, opts) {
  const mode      = (opts && opts.mode === 'staff') ? 'staff' : 'client';
  const staffName = (opts && opts.staffName) || '';
  const isStaff   = mode === 'staff';

  const tokenParam = snap.accessToken ? `?t=${encodeURIComponent(snap.accessToken)}` : '';
  const encodedRef = encodeURIComponent(snap.caseRef);

  // URL targets differ by role:
  //   client → goes to the client-facing form/upload pages
  //   staff  → goes to the staff review pages (auth-gated themselves)
  const qUrl   = isStaff
    ? `${BASE_URL}/q/${encodedRef}/review`
    : `${BASE_URL}/q/${encodedRef}${tokenParam}`;
  // Client link carries the token so the standalone page can start honouring
  // it the moment the hardening pass token-gates /documents (it ignores ?t=
  // today — harmless, forward-compatible).
  const docUrl = isStaff
    ? `${BASE_URL}/d/${encodedRef}/review`
    : `${BASE_URL}/documents/${encodedRef}${tokenParam}`;

  // Q card colour cue based on readiness. "Submitted" is decided by
  // submission (every member), never by 100% — the 80% gate is the
  // authoritative threshold. Snapshots from before the progress rework carry
  // no qSubmitted; fall back to the manifest count.
  const qPct      = snap.qReadinessPct;
  const qDone     = typeof snap.qSubmitted === 'boolean'
    ? snap.qSubmitted
    : (snap.totalMembers > 0 && snap.submittedMembers === snap.totalMembers);
  // "Started" = answers on file OR a non-zero % — one boolean drives the
  // label, the badge colour and the button copy so they never disagree.
  const qStarted  = snap.qLabel === 'In Progress' || qPct > 0;
  const qLabel    = qDone ? 'Submitted' : (qStarted ? 'In Progress' : 'Not Started');

  // Button copy is role-aware
  const qBtnText = isStaff
    ? 'Open Review Form →'
    : (qDone ? 'Review Your Answers →' : (qStarted ? 'Continue Filling →' : 'Start Questionnaire →'));

  // Doc card status
  // Documents staff marked "not applicable" are out of the count: a client who
  // sent everything that applies sees 100%, not a demand they cannot meet.
  const docNa         = snap.docCounts.na || 0;
  const docOptOpen    = snap.docCounts.optionalOpen || 0;   // optional rows count only once uploaded (cut 2)
  const docTotal      = snap.docCounts.total - docNa - docOptOpen;
  const docDone       = docTotal > 0 ? (snap.docCounts.received + snap.docCounts.reviewed) : 0;
  const docPct        = docTotal > 0 ? Math.round(docDone / docTotal * 100) : 0;
  const docNothing    = docTotal === 0 && snap.docCounts.total > 0;   // every row optional-not-sent or N/A: nothing is asked
  // (client mode links to the standalone page inline under the checklist, so
  // only the staff button needs a label)
  const docBtnText    = 'Open Document Review →';
  // H & C, Faran 2026-12-24: documents + questionnaire are handled outside the app for this
  // case type — no counts, %, upload rows or questionnaire nudges anywhere on the page.
  const docsOutside   = snap.docsOutsideApp === true;
  const DOCS_OUTSIDE_TEXT = 'Your case team will email you a OneDrive folder link and your document checklist. Please upload your documents to that folder.';

  // Pending actions list — role-aware copy
  const pending = [];
  if (!docsOutside && snap.docCounts.rework > 0) {
    pending.push(isStaff
      ? `📂 ${snap.docCounts.rework} document${snap.docCounts.rework === 1 ? '' : 's'} flagged for rework — awaiting client re-upload`
      : `📂 ${snap.docCounts.rework} document${snap.docCounts.rework === 1 ? '' : 's'} need${snap.docCounts.rework === 1 ? 's' : ''} re-upload (rework requested)`);
  }
  if (docsOutside) {
    // H & C, Faran 2026-12-24: no questionnaire lines — there is no questionnaire in the app.
  } else if (!qDone && qPct < 100) {
    pending.push(isStaff
      ? `📝 Questionnaire is ${qPct}% complete — client still has fields to finish`
      : `📝 Questionnaire is ${qPct}% complete — please finish remaining fields`);
  } else if (!qDone && !snap.qUnavailable) {
    // Only when the member files were actually read this load — a storage
    // blip must never nudge a client who already submitted to "click Submit".
    pending.push(isStaff
      ? '📝 Questionnaire is filled in but not yet submitted by the client'
      : '📝 Your questionnaire is filled in — please open it and click Submit');
  }
  if (!docsOutside && snap.totalMembers > 1 && snap.submittedMembers < snap.totalMembers) {
    const remaining = snap.totalMembers - snap.submittedMembers;
    pending.push(isStaff
      ? `👥 ${remaining} of ${snap.totalMembers} family member${snap.totalMembers === 1 ? '' : 's'} have not submitted yet`
      : `👥 ${remaining} family member${remaining === 1 ? '' : 's'} still need${remaining === 1 ? 's' : ''} their questionnaire submitted`);
  }
  if (!docsOutside && snap.docCounts.received > 0) {
    if (isStaff) pending.push(`🟡 ${snap.docCounts.received} document${snap.docCounts.received === 1 ? '' : 's'} awaiting your review`);
  }
  if (!pending.length) {
    pending.push(isStaff
      ? '✅ Nothing pending — case is on track.'
      : '✅ Nothing pending right now — your case officer will be in touch.');
  }

  const pendingHtml = pending.map(p => `<li style="margin:6px 0;">${escHtml(p)}</li>`).join('');

  // ── Journey stepper (from the pure clientStage mapping) ────────────────────
  const journey = snap.journey || clientStage(snap.caseStage, { docsOutsideApp: snap.docsOutsideApp === true });
  const stepperHtml = `<section class="journey" aria-label="Your case progress">
      <div class="j-steps">
        ${journey.steps.map((label, i) => {
          const cls = i < journey.step ? 'done' : (i === journey.step ? 'cur' : 'todo');
          const tone = (i === journey.step && journey.tone === 'good') ? ' good' : '';
          const dot = i < journey.step ? '✓' : String(i + 1);
          const lbl = i === journey.step ? journey.label : label;
          return `<div class="j-step ${cls}${tone}"><div class="j-dot">${dot}</div><div class="j-lbl">${escHtml(lbl)}</div></div>`;
        }).join('')}
      </div>
    </section>`;

  // ── Payments card (view + how-to-pay; never a processor) ──────────────────
  // Rendered only when a milestone schedule exists. Paid rows show their date
  // and reference; a requested milestone gets the e-Transfer instructions with
  // the reference code the client must include; a due-but-not-yet-requested
  // milestone is announced honestly without instructions (the request email
  // carries them). Amounts are the HST-inclusive totals from the schedule.
  const pay = snap.payments;
  const payMilestones = (pay && pay.milestones) || [];
  let paymentsHtml = '';
  if (payMilestones.length) {
    const money = (c) => '$' + ((c || 0) / 100).toFixed(2);
    // Paid so far counts part-payments too (paidCents from the server; older rows: a paid row = its total).
    const paidOf = (m) => (m.paidCents != null ? Number(m.paidCents) : (m.status === 'paid' ? (m.totalCents || 0) : 0));
    const paidCents = payMilestones.reduce((s, m) => s + paidOf(m), 0);
    const totalCents = payMilestones.reduce((s, m) => s + (m.totalCents || 0), 0);
    const rows = payMilestones.map((m) => {
      const label = m.label || `Milestone ${Number(m.index) + 1}`;
      let badge, when = '', how = '';
      if (m.status === 'paid') {
        badge = '<span class="pay-badge paid">✓ Paid</span>';
        when = `<span class="pay-when">${escHtml(m.paidAt || '')}${m.reference ? ' · ref ' + escHtml(m.reference) : ''}</span>`;
      } else if (m.status === 'partial') {
        const bal = Math.max(0, (m.totalCents || 0) - paidOf(m));
        badge = '<span class="pay-badge partial">Part-paid</span>';
        when = `<span class="pay-when">${escHtml(money(paidOf(m)))} received</span>`;
        how = bal <= 0
          // The plan was amended below what is on file: nothing more to ask the client for.
          ? (isStaff
            ? `<div class="howpay">Part-paid — the ${escHtml(money(paidOf(m)))} received covers this milestone (plan amended). Use “Mark settled” on the payment row.</div>`
            : `<div class="howpay">Thank you — the <b>${escHtml(money(paidOf(m)))}</b> we received covers this milestone. Our team will confirm it shortly.</div>`)
          : isStaff
          ? `<div class="howpay">Part-paid — ${escHtml(money(paidOf(m)))} received, <b>${escHtml(money(bal))}</b> outstanding${m.reference ? ` (ref <b>${escHtml(m.reference)}</b>)` : ''}.</div>`
          : `<div class="howpay">Thank you — we received <b>${escHtml(money(paidOf(m)))}</b> toward this milestone. Balance remaining: <b>${escHtml(money(bal))}</b>. Please e-Transfer it to <b>${escHtml(pay.etransferEmail || '')}</b>${m.reference
               ? ` and include the reference <span class="refcode">${escHtml(m.reference)}</span> in the message`
               : ` and include your case reference <span class="refcode">${escHtml(snap.caseRef)}</span> in the message`}.</div>`;
      } else if (m.status === 'requested') {
        // Pay-with-agreement: the first payment asked for before the client signed (pay.signed is sent only while
        // the switch is on) reads "you can pay now or after you sign", not "Due now".
        badge = (pay.signed === false && Number(m.index) === 0)
          ? `<span class="pay-badge duenow">${escHtml(require('./payAtSendTexts').PORTAL_FIRST_PAYMENT_BADGE)}</span>`
          : '<span class="pay-badge duenow">Due now</span>';
        how = isStaff
          ? `<div class="howpay">Requested — awaiting the client's e-Transfer${m.reference ? ` (ref <b>${escHtml(m.reference)}</b>)` : ''}.</div>`
          : `<div class="howpay">Please pay by <b>Interac e-Transfer</b> to <b>${escHtml(pay.etransferEmail || '')}</b>${m.reference
               ? ` and include the reference <span class="refcode">${escHtml(m.reference)}</span> in the message — it links your payment to this milestone`
               : ` and include your case reference <span class="refcode">${escHtml(snap.caseRef)}</span> in the message`}.
               Our team will confirm it here once it arrives.</div>`;
      } else if (m.due && !m.withdrawn) {   // a request withdrawn on our records (a cancelled agreement): no payment ask at all
        badge = '<span class="pay-badge duenow">Due now</span>';
        // No request has been sent yet, so promise nothing automatic — the
        // team sends the e-Transfer details when they trigger the request.
        how = isStaff
          ? `<div class="howpay">Due at this stage — no e-Transfer request sent yet (send it from the consultation page or the case cockpit).</div>`
          : `<div class="howpay">This milestone is now due — we will email you the e-Transfer details for it shortly.</div>`;
      } else {
        badge = '<span class="pay-badge soon">Not due yet</span>';
      }
      return `<div class="pay-row"><span class="pay-name">${escHtml(label)}</span>${badge}${when}<span class="pay-amt">${money(m.totalCents)}</span>${how}</div>`;
    }).join('');
    paymentsHtml = `<section class="card">
      <div class="card-head">
        <div>
          <h3>💳 Payments</h3>
          <div class="sub">Your retainer milestones — amounts include HST. We only ever ask for payment by Interac e-Transfer${pay.etransferEmail ? ` to <b>${escHtml(pay.etransferEmail)}</b>` : ''}.</div>
        </div>
        <span class="badge ${paidCents >= totalCents ? 'badge-ok' : 'badge-prog'}">${payMilestones.filter((m) => m.status === 'paid').length} of ${payMilestones.length} paid</span>
      </div>
      ${rows}
      <div class="pay-total"><span>Paid so far</span><span>${money(paidCents)} of ${money(totalCents)}</span></div>
    </section>`;
  }

  // ── "Your case journey" timeline (client-voiced, chronological) ───────────
  const CTL_DOT = { lead: '#0B1D32', meeting: '#0B1D32', retainer: '#C9A84C', payment: '#1F7A4D', doc: '#9AA3AF', questionnaire: '#B7791F' };
  const tlEvents = snap.timeline || [];
  const timelineHtml = tlEvents.length ? `<section class="card">
      <div class="card-head">
        <div>
          <h3>🕓 Your case journey</h3>
          <div class="sub">Everything that has happened on your file so far. Times are Toronto (Eastern) time.</div>
        </div>
      </div>
      <div class="ctl">
        ${tlEvents.map((e) => {
          const dt = String(e.date || '').replace('T', ' ').slice(0, 16); // date, plus time when the source recorded one
          return `<div class="ctl-ev"><span class="ctl-dot" style="background:${CTL_DOT[e.kind] || '#9AA3AF'}"></span>
            <div class="ctl-date">${escHtml(dt)}</div>
            <div class="ctl-title">${escHtml(e.title)}</div>
            ${e.detail ? `<div class="ctl-detail">${escHtml(e.detail)}</div>` : ''}
          </div>`;
        }).join('')}
      </div>
    </section>` : '';

  // ── Documents checklist: per-doc rows with status + inline client upload ──
  // Missing / Rework rows get an Upload control (token-gated endpoint);
  // Received / Reviewed rows show their state. Staff mode is read-only here —
  // staff act on the /d review page (or the case cockpit).
  const DOC_DOT = { Reviewed: '#1F7A4D', Received: '#0B1D32', 'Rework Required': '#B42318', Missing: '#C9CDD4' };
  const docsByCat = new Map();
  for (const it of (snap.docItems || [])) {
    if (!docsByCat.has(it.category)) docsByCat.set(it.category, []);
    docsByCat.get(it.category).push(it);
  }
  // Show the role tag whenever the CHECKLIST spans more than one party — not
  // just when the case has multiple family members: a single-applicant visitor
  // case still has Inviter documents, and without tags the repeated names
  // ("Passport…" for applicant AND inviter) read as unexplained duplicates.
  const showTag = snap.totalMembers > 1
    || new Set((snap.docItems || []).map((d) => d.applicantLabel || d.applicantType || '')).size > 1;
  const docListHtml = [...docsByCat.entries()].map(([cat, items]) => {
    const rows = items.map((it) => {
      // Uploads stay open until the team marks the item Reviewed — matching the
      // full upload page, so a client with several files (bank statements etc.)
      // can keep adding them here instead of hunting for the other page.
      const isNA = it.status === 'Not Applicable';
      const uploadable = !isStaff && it.status !== 'Reviewed' && !isNA;
      const statusLine = isNA
        ? (isStaff ? 'Not applicable — confirmed by staff' : 'Not needed for your application — confirmed by your case officer')
        : it.status === 'Missing'
        ? (it.optional ? (isStaff ? 'Optional — counts once uploaded' : 'Optional — only if it applies to you') : 'Not uploaded yet')
        : `${escHtml(it.status === 'Rework Required' ? 'Needs a new copy' : it.status)}${it.lastUpload ? ` · uploaded ${escHtml(it.lastUpload)}` : ''}`;
      const note = (it.status === 'Rework Required' && it.reviewNotes)
        ? `<div class="doc-note"><strong>From your case officer:</strong> ${escHtml(it.reviewNotes)}</div>` : '';
      // Per-document guidance ("colour scan, all pages, …") exists to prevent
      // rework — show it wherever the client can act.
      const instructions = (uploadable && it.clientInstructions)
        ? `<div class="doc-instr">${require('./instructionFormatter').formatInstructions(it.clientInstructions)}</div>` : '';
      const right = uploadable
        ? `<span class="up-wrap"><label class="up-btn${it.status === 'Rework Required' ? '' : ' re'}">${it.status === 'Rework Required' ? 'Upload new copy' : (it.status === 'Missing' ? 'Upload' : 'Add more files')}<input type="file" multiple data-item="${escHtml(it.id)}" aria-label="Upload ${escHtml(it.name)}"></label><span class="up-state" data-state="${escHtml(it.id)}"></span></span>`
        : `<span class="doc-ok">${it.status === 'Reviewed' ? '✓ Reviewed' : (it.status === 'Received' ? '✓ Received' : (isNA ? 'Not needed' : ''))}</span>`;
      return `<div class="doc-row"${isNA ? ' style="opacity:.6"' : ''}><span class="doc-dot" style="background:${DOC_DOT[it.status] || '#C9CDD4'}"></span>
        <div class="doc-main">
          <div class="doc-name">${escHtml(it.name)}${showTag ? `<span class="doc-tag">${escHtml(it.applicantLabel || it.applicantType)}</span>` : ''}${it.optional ? '<span class="doc-tag doc-tag-opt">Optional</span>' : ''}</div>
          <div class="doc-meta">${statusLine}</div>
          ${instructions}
          ${note}
        </div>${right}</div>`;
    }).join('');
    return `<div class="doc-cat">${escHtml(cat)}</div>${rows}`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${isStaff ? 'Case Review' : 'Client Portal'} — ${escHtml(snap.caseRef)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { max-width:100%; overflow-x:hidden; } /* the page must never scroll sideways on a phone */
    body { font-family: 'Segoe UI', Arial, sans-serif; background: #FAF8F4; color: #1F2937; }

    /* Dark brand header */
    .top {
      background:#0B1D32; color:#fff; padding:18px 28px;
      box-shadow:0 2px 8px rgba(0,0,0,.18);
      border-bottom:3px solid #C9A84C;        /* gold accent stripe */
      display:flex; align-items:center; justify-content:space-between; gap:20px; flex-wrap:wrap;
    }
    .top-brand { display:flex; align-items:center; gap:14px; min-width:0; }
    .top-brand img { height:38px; object-fit:contain; }
    .top h1 { font-size:18px; font-weight:700; line-height:1.25; }
    .top p  { font-size:12px; color:rgba(255,255,255,.65); margin-top:3px; }
    .stage-pill {
      display:inline-block; background:rgba(201,168,76,.18); color:#C9A84C;
      border:1px solid rgba(201,168,76,.35);
      font-size:11px; font-weight:700; padding:3px 10px; border-radius:999px;
      letter-spacing:.04em; margin-left:8px; vertical-align:middle;
    }

    .content { max-width: 1320px; margin: 24px auto; padding: 0 22px 60px; }
    /* Sequence-of-need columns: actions left, reference right; stacked (same
       priority order) below 1000px. minmax(0,…) so wide content can shrink. */
    .cols { display:grid; grid-template-columns: minmax(0,1fr); gap: 0 24px; align-items:start; }
    @media (min-width:1000px){ .cols { grid-template-columns: minmax(0,2fr) minmax(0,1fr); } }

    /* Journey stepper */
    .journey { background:#fff; border:1px solid #EAE3D5; border-radius:10px; padding:18px 16px 14px; margin-bottom:20px; }
    .j-steps { display:flex; align-items:flex-start; }
    .j-step { flex:1; display:flex; flex-direction:column; align-items:center; text-align:center; position:relative; min-width:0; }
    .j-step::before { content:""; position:absolute; top:13px; left:-50%; width:100%; height:3px; background:#EAE3D5; z-index:0; }
    .j-step:first-child::before { display:none; }
    .j-step.done::before, .j-step.cur::before { background:#C9A84C; }
    .j-dot { position:relative; z-index:1; width:26px; height:26px; border-radius:50%; display:flex; align-items:center; justify-content:center;
             font-size:12px; font-weight:800; background:#fff; border:2.5px solid #EAE3D5; color:#B9AE97; }
    .j-step.done .j-dot { background:#C9A84C; border-color:#C9A84C; color:#fff; }
    .j-step.cur  .j-dot { background:#0B1D32; border-color:#0B1D32; color:#fff; box-shadow:0 0 0 4px rgba(11,29,50,.12); }
    .j-step.cur.good .j-dot, .j-step.done.good .j-dot { background:#1F7A4D; border-color:#1F7A4D; }
    .j-lbl { font-size:10.5px; font-weight:600; color:#B9AE97; margin-top:7px; line-height:1.3; padding:0 4px; overflow-wrap:anywhere; }
    .j-step.done .j-lbl { color:#7A5F1F; }
    .j-step.cur  .j-lbl { color:#0B1D32; font-weight:800; }
    @media (max-width:520px){
      .j-lbl { font-size:9px; padding:0 2px; }
      /* On phones only the current step keeps its label — the dots tell the rest. */
      .j-step:not(.cur) .j-lbl { display:none; }
    }

    /* Documents checklist rows */
    .doc-cat { font-size:10.5px; font-weight:800; text-transform:uppercase; letter-spacing:.07em; color:#B9AE97; margin:14px 0 2px; }
    .doc-row { display:flex; align-items:flex-start; gap:10px; padding:10px 0; border-top:1px solid #F4EFE4; flex-wrap:wrap; }
    /* rows always follow a .doc-cat heading, so :first-of-type never matches —
       drop the border on the row right after each category heading instead */
    .doc-cat + .doc-row { border-top:none; }
    .doc-dot { width:9px; height:9px; border-radius:50%; flex:none; margin-top:5px; }
    .doc-main { flex:1; min-width:0; }
    .doc-name { font-size:13.5px; font-weight:700; color:#0B1D32; }
    .doc-tag { display:inline-block; font-size:10px; font-weight:700; color:#8A7B57; background:#F6F1E4; border-radius:999px; padding:1px 8px; margin-left:6px; vertical-align:middle; }
    .doc-tag-opt { color:#475569; background:#f1f5f9; border:1px solid #cbd5e1; }
    .doc-meta { font-size:11.5px; color:#9AA3AF; margin-top:1px; }
    .doc-note { font-size:12px; color:#7f1d1d; background:#fef2f2; border-left:3px solid #fca5a5; border-radius:6px; padding:7px 10px; margin-top:6px; }
    .doc-instr { font-size:12px; color:#6B7280; background:#F8F6F0; border-left:3px solid #E2D9C3; border-radius:6px; padding:7px 10px; margin-top:6px; line-height:1.55; }
    .doc-instr ul { margin:2px 0 0 16px; padding:0; }
    .doc-instr li { margin:3px 0; }
    .doc-instr a { color:#8B0000; }
    .up-wrap { flex:none; display:flex; flex-direction:column; align-items:flex-end; gap:4px; }
    .up-btn { display:inline-flex; align-items:center; gap:6px; font-size:12px; font-weight:700; color:#fff; background:#8B0000; border-radius:8px; padding:7px 14px; cursor:pointer; }
    .up-btn.re { background:#0B1D32; }
    /* keep the input focusable (keyboard/screen-reader) — hide it visually, not display:none */
    .up-btn input { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
    .up-btn:focus-within { outline:3px solid #C9A84C; outline-offset:2px; }
    .up-btn.busy { opacity:.55; pointer-events:none; }
    .up-state { font-size:10.5px; color:#9AA3AF; max-width:150px; text-align:right; }
    .doc-ok { flex:none; font-size:12px; font-weight:700; color:#1F7A4D; padding-top:3px; white-space:nowrap; }

    /* Payments */
    .pay-row { display:flex; align-items:flex-start; gap:10px; padding:11px 0; border-top:1px solid #F4EFE4; flex-wrap:wrap; }
    /* the first row follows the .card-head div, so :first-of-type never matches */
    .card-head + .pay-row { border-top:none; }
    .pay-name { font-size:13.5px; font-weight:700; color:#0B1D32; flex:1; min-width:180px; }
    .pay-amt { font-size:14px; font-weight:800; color:#0B1D32; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .pay-badge { font-size:10.5px; font-weight:800; letter-spacing:.04em; text-transform:uppercase; border-radius:999px; padding:3px 10px; white-space:nowrap; }
    .pay-badge.paid { background:#EAF6EF; color:#1F7A4D; }
    .pay-badge.duenow { background:#FDEBE7; color:#B42318; }
    .pay-badge.soon { background:#F6F1E4; color:#8A7B57; }
    .pay-badge.partial { background:#FFF1E3; color:#9A4B12; }
    .pay-when { font-size:11.5px; color:#9AA3AF; white-space:nowrap; }
    .howpay { flex-basis:100%; background:#FBF7EC; border:1px solid #EAD9A8; border-left:4px solid #C9A84C; border-radius:8px; padding:11px 14px; margin-top:6px; font-size:13px; color:#5C4716; line-height:1.55; }
    .howpay b { color:#3F3110; }
    .howpay .refcode { display:inline-block; font-family:ui-monospace, Menlo, Consolas, monospace; font-weight:700; background:#fff; border:1px dashed #C9A84C; border-radius:6px; padding:2px 9px; color:#7A5F1F; }
    .pay-total { display:flex; justify-content:space-between; font-size:13px; font-weight:700; color:#0B1D32; border-top:2px solid #EFE9DC; padding-top:10px; margin-top:6px; }

    /* Case journey timeline */
    .ctl { position:relative; padding-left:22px; margin-top:4px; }
    .ctl::before { content:""; position:absolute; left:6px; top:6px; bottom:6px; width:2px; background:#EFE9DC; border-radius:1px; }
    .ctl-ev { position:relative; padding:0 0 14px 8px; }
    .ctl-ev:last-child { padding-bottom:2px; }
    .ctl-dot { position:absolute; left:-22px; top:3px; width:11px; height:11px; border-radius:50%; border:2.5px solid #fff; box-shadow:0 0 0 1.5px #E4DCCB; }
    .ctl-date { font-size:10px; font-weight:700; color:#B9AE97; text-transform:uppercase; letter-spacing:.05em; }
    .ctl-title { font-size:13.5px; font-weight:700; color:#0B1D32; margin-top:1px; }
    .ctl-detail { font-size:12px; color:#6B7280; margin-top:1px; }

    .pending {
      background:#FFF8E6; border:1px solid #F0D98A; border-radius:10px;
      padding:14px 18px; margin-bottom:20px;
      border-left:4px solid #C9A84C;
    }
    .pending h2 { font-size:13px; font-weight:700; color:#7A5F1F; margin-bottom:6px;
                  text-transform:uppercase; letter-spacing:.06em; }
    .pending ul { list-style:none; padding-left:0; font-size:14px; color:#5C4716; line-height:1.6; }

    .card {
      background:#FFFFFF; border-radius:12px; padding:22px 26px;
      box-shadow:0 1px 8px rgba(11,29,50,.06);
      border:1px solid #E7E2D6; margin-bottom:18px;
    }
    .card-head { display:flex; justify-content:space-between; align-items:flex-start; gap:14px; }
    .card h3 { font-size:16px; color:#0B1D32; margin-bottom:4px; }
    .card .sub { font-size:12px; color:#6B7280; }
    .badge { display:inline-block; padding:3px 10px; border-radius:999px;
             font-size:11px; font-weight:700; letter-spacing:.03em; }
    .badge-ok      { background:#f0fdf4; color:#166534; border:1px solid #bbf7d0; }
    .badge-prog    { background:#FFF8E6; color:#7A5F1F; border:1px solid #F0D98A; }
    .badge-todo    { background:#F4F0E6; color:#6B7280; border:1px solid #E7E2D6; }
    .badge-warn    { background:#fef2f2; color:#991b1b; border:1px solid #fca5a5; }

    .progress-row { margin-top:14px; }
    .progress-bar { height:8px; background:#E7E2D6; border-radius:999px; overflow:hidden; }
    .progress-fill { height:100%; background:#8B0000; border-radius:999px; transition:width .3s; }
    .progress-meta { font-size:12px; color:#6B7280; margin-top:6px; display:flex; justify-content:space-between; }

    .btn {
      display:inline-block; margin-top:14px;
      background:#8B0000; color:#fff; padding:10px 20px;
      border-radius:8px; font-size:14px; font-weight:700; text-decoration:none;
      transition: background .15s;
    }
    .btn:hover { background:#6B0000; }
    .btn:disabled, .btn[disabled] { opacity:.45; cursor:not-allowed; background:#8B0000; }
    .btn-light { background:#FFFFFF; color:#8B0000; border:1px solid #8B0000; }
    .btn-light:hover { background:#FAF1F1; }

    .case-meta {
      background:#FFFFFF; border:1px solid #E7E2D6; border-radius:10px;
      padding:12px 18px; margin-bottom:18px;
      display:flex; flex-wrap:wrap; gap:18px 24px; font-size:13px; color:#6B7280;
    }
    .case-meta > div { min-width:0; overflow-wrap:anywhere; }
    @media (max-width:520px){
      .top { padding:14px 16px; }
      .top h1 { font-size:16px; }
      .stage-pill { display:inline-block; margin:6px 0 0; max-width:100%; white-space:normal; line-height:1.35; }
      .content { padding:0 12px 50px; }
    }
    .case-meta strong { color:#0B1D32; }

    .footer {
      margin-top:24px; text-align:center; font-size:12px; color:#6B7280; line-height:1.6;
      padding-top:18px; border-top:1px solid #E7E2D6;
    }
    .footer-brand { color:#8B0000; font-weight:700; letter-spacing:.04em; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-brand">
      <img style="background:#fff;padding:3px 6px;border-radius:6px;" src="${LOGO_URL}" alt="TDOT Immigration">
      <div>
        <h1>${escHtml(snap.clientName)}<span class="stage-pill">${escHtml(isStaff ? snap.caseStage : journey.label)}</span></h1>
        <p>Case ${escHtml(snap.caseRef)} · ${escHtml(snap.caseType || '')}${snap.caseSubType ? ' / ' + escHtml(snap.caseSubType) : ''}</p>
      </div>
    </div>
    ${isStaff ? `<div style="font-size:11px;font-weight:700;padding:5px 14px;border-radius:999px;background:rgba(201,168,76,.18);color:#C9A84C;border:1px solid rgba(201,168,76,.35);letter-spacing:.04em;">Reviewing as ${escHtml(staffName || 'Staff')}</div>` : ''}
  </header>

  <main class="content">

    <div class="case-meta">
      <div>📋 <strong>Case:</strong> ${escHtml(snap.caseRef)}</div>
      ${snap.clientId ? `<div class="client-number">🪪 <strong>Client number:</strong> ${escHtml(snap.clientId)}</div>` : ''}
      <div>📌 <strong>Stage:</strong> ${escHtml(isStaff ? snap.caseStage : journey.label)}</div>
      ${(!docsOutside && snap.totalMembers > 1) ? `<div>👥 <strong>Applicants:</strong> ${snap.submittedMembers} / ${snap.totalMembers} submitted</div>` : ''}
    </div>

    ${stepperHtml}

    <!-- Two columns in sequence of need: the LEFT column is what the client
         must know and DO (pending → questionnaire → documents); the RIGHT is
         reference material (payments, then the history timeline). On narrow
         screens they stack in that same priority order. -->
    <div class="cols">
    <div class="col-main">

    <section class="pending">
      <h2>📌 ${isStaff ? 'Case status' : "What's pending"}</h2>
      <ul>${pendingHtml}</ul>
    </section>

    ${docsOutside ? '' : `<!-- Questionnaire card -->
    <section class="card">
      <div class="card-head">
        <div>
          <h3>📝 Questionnaire</h3>
          <div class="sub">${isStaff
            ? 'Open the staff review form to flag fields, leave feedback, or request corrections.'
            : 'Tell us about your background, history, and details for your case.'}</div>
        </div>
        <span class="badge ${qDone ? 'badge-ok' : (qStarted ? 'badge-prog' : 'badge-todo')}">${escHtml(qLabel)}</span>
      </div>
      <div class="progress-row">
        <div class="progress-bar"><div class="progress-fill" style="width:${qPct}%;"></div></div>
        <div class="progress-meta">
          <span>${qPct}% complete</span>
          ${snap.totalMembers > 1 ? `<span>${snap.submittedMembers} of ${snap.totalMembers} family members submitted</span>` : ''}
        </div>
      </div>
      <a href="${escHtml(qUrl)}" class="btn">${escHtml(qBtnText)}</a>
    </section>`}

    ${docsOutside ? `<!-- Documents card (H & C, Faran 2026-12-24: handled outside the app) -->
    <section class="card" id="docs-outside-app">
      <div class="card-head">
        <div>
          <h3>📂 Documents</h3>
          <div class="sub">${escHtml(DOCS_OUTSIDE_TEXT)}</div>
        </div>
      </div>
    </section>` : `<!-- Documents card -->
    <section class="card">
      <div class="card-head">
        <div>
          <h3>📂 Documents</h3>
          <div class="sub">${isStaff
            ? `${docTotal} document${docTotal === 1 ? '' : 's'} on this case${docNa ? ` (${docNa} not applicable)` : ''}${docOptOpen ? ` (${docOptOpen} optional, not sent)` : ''} — open the review page to mark them as reviewed or request rework.`
            : docNothing
            ? (docOptOpen ? `No documents required right now — ${docOptOpen} optional, only if ${docOptOpen === 1 ? 'it applies' : 'they apply'} to you.` : 'Nothing to upload right now — your case officer confirmed these documents are not needed.')
            : `${docTotal} document${docTotal === 1 ? '' : 's'} requested for this case.${docNa ? ` ${docNa} marked as not needed.` : ''}${docOptOpen ? ` ${docOptOpen} optional — only if ${docOptOpen === 1 ? 'it applies' : 'they apply'} to you.` : ''}`}</div>
        </div>
        <span class="badge ${snap.docCounts.rework > 0 ? 'badge-warn' : ((docPct === 100 || docNothing) ? 'badge-ok' : (docDone > 0 ? 'badge-prog' : 'badge-todo'))}">${docNothing ? 'Nothing required' : `${docPct}% uploaded`}</span>
      </div>
      <div class="progress-row">
        <div class="progress-bar"><div class="progress-fill" style="width:${docPct}%;background:${snap.docCounts.rework > 0 ? '#8B0000' : '#0B1D32'};"></div></div>
        <div class="progress-meta">
          <span>${docNothing ? 'Nothing required' : `${docDone} of ${docTotal} ready`}</span>
          ${snap.docCounts.rework > 0 ? `<span style="color:#991b1b;font-weight:700;">${snap.docCounts.rework} need re-upload</span>` : ''}
        </div>
      </div>
      ${docListHtml || '<div class="doc-meta" style="margin-top:8px">No documents have been requested yet — your checklist appears here as soon as your case officer prepares it.</div>'}
      ${isStaff
        ? `<a href="${escHtml(docUrl)}" class="btn" style="margin-top:14px">${escHtml(docBtnText)}</a>`
        : (docListHtml ? `<div style="margin-top:12px;font-size:12px;color:#9AA3AF;">Files upload securely straight from this page. Prefer the full page with detailed instructions? <a href="${escHtml(docUrl)}" style="color:#8B0000;font-weight:700;">Open it here</a>.</div>` : '')}
    </section>`}

    ${isStaff ? `<!-- Client access (staff only) — Gauri 2026-09-04, point 03: re-send the portal link
         from the case, for ANY case, e.g. a client returning months later to upload more. -->
    <section class="card" id="client-access">
      <div class="card-head">
        <div>
          <h3>✉️ Client access</h3>
          <div class="sub">${snap.hasClientEmail
            ? `The portal link goes to <strong>${escHtml(snap.clientEmailMasked)}</strong> (the Client Email on the Client Master row). Re-sending uses the same link — earlier emails keep working.`
            : (snap.clientEmailPresent
              ? `The Client Email on the Client Master row is not a single valid address (${escHtml(snap.clientEmailMasked || '***')}) — fix it there, then re-send.`
              : 'No client email on the Client Master row — add one there first, then re-send.')}</div>
        </div>
      </div>
      <button type="button" class="btn" id="resend-access-btn" ${snap.hasClientEmail ? '' : 'disabled'} style="margin-top:12px;border:0;${snap.hasClientEmail ? 'cursor:pointer;' : ''}">Resend portal access email →</button>
      <div id="resend-access-msg" style="margin-top:10px;font-size:13px;color:#6B7280;" aria-live="polite"></div>
    </section>` : ''}

    </div>
    ${(paymentsHtml || timelineHtml) ? `<aside class="col-side">${paymentsHtml}${timelineHtml}</aside>` : ''}
    </div>

    <p class="footer">
      ${isStaff
        ? `Linked from the Client Master Board · ${escHtml(snap.caseRef)}<br>This portal mirrors the live state — every load queries Monday + OneDrive.`
        : `If you have questions, please ${require('../utils/clientContact').EMAIL_US} or contact your case officer.<br>Please include your <strong>Case Reference Number</strong> in any correspondence.`}<br>
      <span class="footer-brand">TDOT IMMIGRATION SERVICES</span>
    </p>

  </main>
  ${isStaff ? `<script>
  (function () {
    var CASE_REF = ${jsLit(snap.caseRef)};
    var TO       = ${jsLit(snap.clientEmailMasked || '')};
    var btn = document.getElementById('resend-access-btn');
    var msg = document.getElementById('resend-access-msg');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      if (!window.confirm('Re-send the portal access email to ' + TO + '?')) return;
      btn.disabled = true;
      msg.style.color = '#6B7280';
      msg.textContent = 'Sending…';
      fetch('/client/' + encodeURIComponent(CASE_REF) + '/resend-access', { method: 'POST', headers: { 'Accept': 'application/json' }, credentials: 'same-origin' })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
        .then(function (res) {
          if (res.ok && res.j && res.j.ok) {
            msg.style.color = '#166534';
            msg.textContent = '✓ Sent to ' + (res.j.to || TO) + (res.j.noted
              ? ' — a note was added to the case in Monday.'
              : ' — the Monday note could not be added; please mention it in the case thread.');
            /* 60 s cool-down after a SUCCESSFUL send (the server refuses repeats in that window too) */
            setTimeout(function () { btn.disabled = false; }, 60000);
            return;
          }
          msg.style.color = '#B42318';
          msg.textContent = (res.j && res.j.error) || 'Could not send — please try again.';
          if (res.status === 401 && res.j && res.j.loginUrl) {
            var a = document.createElement('a');
            a.href = res.j.loginUrl + '?returnTo=' + encodeURIComponent(window.location.pathname + '?staff=1');
            a.textContent = ' Sign in again →';
            a.style.color = '#8B0000'; a.style.fontWeight = '700';
            msg.appendChild(a);
          }
          btn.disabled = false;   /* an error is retryable at once */
        })
        .catch(function () { msg.style.color = '#B42318'; msg.textContent = 'Could not reach the server — please try again.'; btn.disabled = false; });
    });
  })();
  </script>` : ''}
  ${!isStaff && (snap.docItems || []).some((d) => d.status !== 'Reviewed' && d.status !== 'Not Applicable') ? `<script>
  (function () {
    var CASE_REF = ${jsLit(snap.caseRef)};
    var TOKEN    = ${jsLit(snap.accessToken || '')};
    var MAX      = ${uploadLimits.MAX_UPLOAD_BYTES};
    var MAX_MB   = ${uploadLimits.MAX_UPLOAD_MB};
    // Reload only when EVERY pick has finished — reloading while another row's
    // files are still going would abort them mid-body (silent file loss for
    // someone working down the checklist). Counted per PICK, not per request:
    // between the files of one multi-file pick nothing is in flight, so a
    // request counter read "idle" halfway through and the reload it fired
    // lost files 2..n of the pick (the 2026-09 "second upload is not there").
    var activePicks = 0, wantReload = false, holdReload = false, reloadTimer = null;
    function pickDone(ok) {
      activePicks--;
      // A message the client must read (a failure, a file saved but not yet
      // marked) stays on screen: no reload for the rest of this page's life.
      if (ok) wantReload = true; else holdReload = true;
      if (activePicks <= 0 && wantReload && !holdReload) {
        reloadTimer = setTimeout(function () { window.location.reload(); }, 600);
      }
    }
    function state(id, msg, tone) {
      var el = document.querySelector('[data-state="' + id + '"]');
      if (el) { el.textContent = msg; el.style.color = (tone === true || tone === 'err') ? '#B42318' : tone === 'warn' ? '#B54708' : '#9AA3AF'; }
    }
    function lock(input, on) {
      var label = input.closest('label');
      if (label) label.classList[on ? 'add' : 'remove']('busy');
      input.disabled = !!on;
    }
    function sendOnce(id, file) {
      var fd = new FormData();
      fd.append('file', file, file.name);
      return fetch('/client/' + encodeURIComponent(CASE_REF) + '/document/' + encodeURIComponent(id) + '/upload?t=' + encodeURIComponent(TOKEN), {
        method: 'POST', body: fd
      })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok && j.success, busy: r.status === 503 && !!j.retriable, saved: !!j.saved, j: j }; }); });
    }
    function uploadOne(id, file) {
      // The server takes large uploads in turns: when it says "busy", wait and
      // send again (up to 8 tries, two minutes) so the client has nothing to do.
      function attempt(n) {
        return sendOnce(id, file).then(function (res) {
          if (res.busy && n < 8) {
            state(id, 'The server is busy — "' + file.name + '" will be sent again in a moment…');
            return new Promise(function (resolve) { setTimeout(resolve, 15000); }).then(function () { return attempt(n + 1); });
          }
          return res;
        });
      }
      // saved: the file landed but the checklist could not be marked — the
      // server says so in its own words, and those words must reach the client.
      return attempt(1)
      .then(function (res) { return res.ok ? { ok: true } : { ok: false, saved: !!res.saved, error: (res.j && res.j.error) || 'Upload failed — please try again.' }; })
      .catch(function () { return { ok: false, error: 'Upload failed — please check your connection and try again.' }; });
    }
    Array.prototype.forEach.call(document.querySelectorAll('input[type="file"][data-item]'), function (input) {
      input.addEventListener('change', function () {
        // Multiple files per pick — uploaded ONE AT A TIME so a single failure
        // names the file that failed and the rest still land.
        var files = Array.prototype.slice.call(input.files || []);
        if (!files.length) return;
        var id = input.getAttribute('data-item');
        // A pick during the reload grace: the reload waits for this pick too
        // (an over-limit pick holds it for good — its message must stay readable).
        if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
        var over = files.filter(function (f) { return f.size > MAX; });
        if (over.length) { state(id, '"' + over[0].name + '" is ' + Math.ceil(over[0].size / 1048576) + ' MB. The limit is ' + MAX_MB + ' MB per file. Split it into smaller files or scan at a lower quality.', true); input.value = ''; holdReload = true; return; }
        activePicks++;
        lock(input, true);
        var done = 0, failedName = null, failedError = null, saved = null, savedCount = 0;
        (function next(i) {
          if (i >= files.length) {
            lock(input, false); input.value = '';   /* the same file can be picked again on purpose */
            if (failedName !== null) {
              // Counted at the end, so "did upload" is the final truth, not the count when the failure happened.
              // A file that was SAVED but not yet marked is named too, or the client re-sends it.
              state(id, '"' + failedName + '": ' + failedError + (done ? ' (' + done + ' file(s) did upload)' : '') + (savedCount ? ' (' + savedCount + ' file(s) were saved — please do not send those again)' : ''), 'err');
              pickDone(false);
            }
            else if (saved) { state(id, saved, 'warn'); pickDone(false); }   /* the row's status line is stale by the server's own admission — no reload */
            else { state(id, files.length > 1 ? ('All ' + files.length + ' files uploaded ✓') : 'Uploaded ✓'); pickDone(true); }
            return;
          }
          state(id, 'Uploading ' + files[i].name + (files.length > 1 ? (' (' + (i + 1) + ' of ' + files.length + ')') : '') + '…');
          uploadOne(id, files[i]).then(function (res) {
            if (res.ok) { done++; }
            else if (res.saved) { savedCount++; if (!saved) saved = res.error; }
            else if (failedName === null) { failedName = files[i].name; failedError = res.error; }
            next(i + 1);
          });
        })(0);
      });
    });
  })();
  </script>` : ''}
</body>
</html>`;
}

// ─── Helper used by caseRefService and backfill script ──────────────────────

/**
 * Build the URL for the unified portal page.
 *
 * @param {object}  opts
 * @param {string}  opts.caseRef
 * @param {string?} opts.accessToken Client access token (omit for staff-only links)
 * @param {boolean} [opts.staff]     If true, append ?staff=1 to indicate the
 *                                   link is intended for staff. The route
 *                                   uses this flag to redirect to Monday OAuth
 *                                   when no staff cookie is present, so a
 *                                   staff member clicking the link from
 *                                   Monday lands on the staff view rather
 *                                   than the client view. Email links should
 *                                   NOT set this flag — clients without a
 *                                   Monday account would otherwise hit a
 *                                   broken OAuth flow.
 */
function buildPortalUrl({ caseRef, accessToken, staff = false }) {
  const params = [];
  if (accessToken) params.push(`t=${encodeURIComponent(accessToken)}`);
  if (staff)       params.push('staff=1');
  const query = params.length ? `?${params.join('&')}` : '';
  return `${BASE_URL}/client/${encodeURIComponent(caseRef)}${query}`;
}

module.exports = {
  getPortalSnapshot,
  buildPortalPage,
  buildPortalUrl,
  toClientTimeline,
  maskEmail,
  // pure — exported for tests
  countDocItems,
  clientStage,
  toClientTimeline,
};
