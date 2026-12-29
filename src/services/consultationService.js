/**
 * Consultation Service (Phase 2 — WS4)
 *
 * After a booking is paid (bookingService.confirmSlot → onSlotConfirmed):
 *   - create a Zoom meeting
 *   - email the client the Zoom link + pre-consult form link
 * Plus the pre-consult form itself and reminder crons. Lead Board writes only.
 */

'use strict';

const leadService        = require('./leadService');
const microsoftMail      = require('./microsoftMailService');
const mondayApi          = require('./mondayApi');
const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');
const { CURRENT_STATUS } = require('../../config/optionLists');
const { torontoDay }     = require('../utils/torontoTime');   // record dates are the Toronto day (an evening payment is not "tomorrow")

// ─── Pre-consultation form option lists (eligibility profile, per TDOT spec) ──
const PC_ENTRY_VISA   = ['Visitor visa', 'Study permit', 'Work permit', 'eTA', 'Other', 'Not applicable'];
const PC_MARITAL      = ['Single', 'Married', 'Common-law', 'Separated / Divorced'];
const PC_RELATIVE_REL = ['Parent', 'Sibling', 'Aunt / Uncle', 'Cousin', 'Child', 'Other'];
const PC_HIGHEST_EDU  = ['High school', 'Diploma / Certificate', "Bachelor's degree", 'Post-graduate diploma / certificate', "Master's degree", 'PhD', 'Trade certificate', 'Other'];
const PC_COMPLETED    = ['Yes', 'No, currently studying', 'No, not completed'];
const PC_FT_PT        = ['Full-time', 'Part-time'];
const PC_ENG_TEST     = ['IELTS General', 'CELPIP General', 'PTE Core', 'Other'];
const PC_TEST_RESULT  = ['Yes', 'No', 'Booked but not completed yet'];
const PC_YNNS         = ['Yes', 'No', 'Not sure'];
const PC_YNNA         = ['Yes', 'No', 'Not sure', 'Not applicable'];

const RENDER_URL      = process.env.RENDER_URL || 'https://tdot-automations.onrender.com';

/** A staff-facing note on the lead (best-effort; never disturbs the flow it reports on). */
async function postLeadNote(leadId, body) {
  try {
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
      { itemId: String(leadId), body }
    );
  } catch (err) { console.warn(`[Consult] staff note failed for lead ${leadId}: ${err.message}`); }
}

// ─── Automatic consultation package (Gauri 2026-09-04, point 08) ─────────────
//
// Decisions (Faran 2026-09-13): the trigger is the consultation PAYMENT landing;
// only bookings made from here on (the hook lives on the Slot Held → Booked
// transition, which hand-booked leads never cross); a blank residential
// address HOLDS the package and flags staff; the hold is RELEASED when staff
// enter the address on the lead/consultation page.
//
// Ships OFF. CONSULT_PACKAGE_AUTO_SEND=1 on Render turns it on; anything else
// keeps today's behaviour (the team's "Review & send" button).
function consultPackageAutoSendEnabled() {
  return /^(true|1)$/i.test(String(process.env.CONSULT_PACKAGE_AUTO_SEND || '').trim());
}

const _packageInFlight  = new Map();   // leadId → Promise: overlapping triggers (two Square deliveries, a reconciler sweep) collapse to one
const _packageInFlightKind = new Map(); // leadId → the trigger of the run in flight ('payment' | 'address' | 'recorded' | 'manual')
// One "Record payment" save at a time per lead (it writes the record, then the booking /
// meeting, then runs the package). Every OTHER package trigger waits for a save in
// progress, so nothing reads the lead half-way through it (review round 3).
const _recordSaves = new Map();   // leadId → Promise
async function waitRecordSave(leadId) {
  const key = String(leadId);
  while (_recordSaves.has(key)) await _recordSaves.get(key).catch(() => {});
}
async function withRecordSave(leadId, fn) {
  const key = String(leadId);
  // Wait, then claim in the SAME tick — an awaited helper in between let two waiting
  // saves both see the lock free and run together (review 2026-10-16: two Teams invites).
  // A package send already running (Review & send, a payment) goes first too: the save
  // moves the booking, and the email must not read it half-way.
  while (_recordSaves.has(key) || _packageInFlight.has(key)) await (_recordSaves.get(key) || _packageInFlight.get(key)).catch(() => {});
  const p = fn();
  _recordSaves.set(key, p);
  try { return await p; } finally { if (_recordSaves.get(key) === p) _recordSaves.delete(key); }
}
const _packageSentAt    = new Map();   // leadId → ms: a trigger arriving AFTER completion must not trust a stale Monday read
const PACKAGE_RECENT_MS = 15 * 60 * 1000;

// ─── The package after a staff-recorded payment (Gauri 2026-10-08; Faran 2026-10-16) ───
// "Everyone who pays a consultation fee, cash included, gets the agreement and
// form; waived bookings get a send / don't-send option." The staff record carries
// the choice (record.package 'send' | 'skip') and, for a client booked by hand,
// the booking itself (time, consultant, in person / video / phone).
//
// Ships OFF. CONSULT_PACKAGE_ON_RECORD=1 turns it on for every lead; a comma list
// of lead ids turns it on for those leads only (the live test). It needs the
// automatic package (CONSULT_PACKAGE_AUTO_SEND) on as well.
function packageOnRecordEnabled(leadId) {
  if (!consultPackageAutoSendEnabled()) return false;
  const v = String(process.env.CONSULT_PACKAGE_ON_RECORD || '').trim();
  if (/^(true|1)$/i.test(v)) return true;
  if (!v || leadId == null || leadId === '') return false;
  return v.split(',').map((x) => x.trim()).filter(Boolean).includes(String(leadId));
}

/**
 * Is this a client a recorded payment may email the package to at all? Not a
 * walk-in retainer client, not once the consultation has an outcome, a retainer
 * or a case — the consultation has happened. PURE.
 * @returns {{ ok: true } | { ok: false, why: 'direct'|'case'|'retainer'|'outcome' }}
 */
function packageApplicable(lead) {
  const s = (v) => String(v == null ? '' : v).trim();
  if (require('../utils/directClient').isDirectClient(lead)) return { ok: false, why: 'direct' };
  if (s(lead.conversionStatus) === 'Retained' || s(lead.clientMasterItemId)) return { ok: false, why: 'case' };
  if (s(lead.retainerSent) || s(lead.retainerSigned)) return { ok: false, why: 'retainer' };
  if (s(lead.outcome)) return { ok: false, why: 'outcome' };
  return { ok: true };
}

/** The package already went out (or its signing request did) — never a second one. PURE. */
function packageAlreadySent(lead) {
  const cs = require('./consultAgreementService').parseCountersign(lead);
  return !!(String(lead.consultAgreementSent || '').trim() || cs.packageEmailedAt || cs.clientEnvelopeId);
}

/** Does the staff record on this lead still ask for the package, right now? PURE.
 *  A later online payment does not cancel it: the client is still owed the package
 *  (the double payment is flagged to staff by confirmSlot). */
function recordedPackageWanted(lead) {
  const rec = require('./consultPaymentService').parseConsultPayment(lead);
  if (!rec || rec.package !== 'send') return { ok: false, why: 'not-chosen' };
  // A direct consultation (step 2 review round 2): only the pop-up's own tick asks for the
  // package — never a "send" inherited from a reused lead's old fee record (the sweep and
  // the address box release through here too).
  if (!require('../utils/directConsult').packageAsked(lead)) return { ok: false, why: 'not-chosen' };
  return packageApplicable(lead);
}

const RETIRE_WHY = {
  'not-chosen': 'the fee record no longer asks for it (changed to "No" or removed)',
  outcome: 'an outcome has been set', case: 'the client has a case', retainer: 'a retainer is under way',
  direct: 'it is a direct retainer client', 'no-booking': 'the consultation is no longer booked with a time',
  'not-wanted-list': 'this person is on the Not Wanted list', 'booking-failed': 'the booking (or its video meeting) could not be saved',
  'no-link': 'the video consultation has no join link (or its link was made for another time)',
};
// What to do next — never "Review & send" where that would email old or missing details.
const RETIRE_NEXT = {
  'not-wanted-list': 'Use "Review &amp; send" only if you are sure.',
  'booking-failed': 'Save the fee record again (with the booking) once the problem is fixed.',
  'no-link': 'Save the fee record again so the meeting is made for this time, or put the right link in "Meeting Link" before "Review &amp; send".',
};

/** Booked, with a time the package can name ('YYYY-MM-DD HH:MM'). PURE. */
function hasBookedTime(lead) {
  return String(lead.bookingStatus || '').trim() === 'Booked'
    && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(lead.bookedSlot || '').trim());
}

/** Retire a hold this path placed (the record no longer asks for a send). */
async function _retireRecordedHold(leadId, state) {
  const { packageHeld, packageHeldAt, packageHeldBy, packageAttempts, packageLastFailedAt, packageLastError, ...rest } = state;
  await leadService.updateLead(leadId, { consultCountersign: JSON.stringify(rest) })
    .catch((err) => console.warn(`[Consult] retiring the record's package hold failed for lead ${leadId}: ${err.message}`));
}

/**
 * Send the consultation package automatically — or hold it — exactly once.
 *
 * @param {string} leadId
 * @param {{ trigger: 'payment'|'address', overrides?: object }} opts
 *   trigger 'payment': the consultation was just paid (from onSlotConfirmed).
 *   trigger 'address': staff just entered the residential address; sends ONLY
 *     if this lead was put on hold by a 'payment' trigger — so entering an
 *     address on any pre-existing lead never sends anything.
 *   overrides: values written moments ago that a re-read may not show yet
 *     (the Teams join link, the meeting type, the address just saved, the
 *     consultation option the payment reconcile recorded).
 *   trigger 'recorded': staff just recorded the fee (or changed / removed the
 *     record) — sends only when the record says 'send' and the lead is booked
 *     with a future time; when the record no longer asks for it, a hold this
 *     path placed is retired. Quiet when it is not ready: the record's own
 *     reply says why.
 *   hold: 'slot-clash' | 'late-payment' (payment trigger only) — the booking
 *     needs a person first (another client has the same time / the client paid
 *     after the hold ran out): HELD with a note; only "Review & send" sends it.
 * @returns {Promise<{status: 'sent'|'held'|'already'|'not-held'|'disabled'|'failed'|'expired'|'not-wanted'|'not-ready'|'too-late'|'needs-person', reason?: string}>}
 */
async function autoSendConsultationPackage(leadId, opts = {}) {
  const key = String(leadId);
  const trigger = opts.trigger || 'payment';
  // One loop over BOTH locks, the gate claimed in the same tick after it: a record save in
  // progress goes first ('recorded' is called BY that save — it never waits on itself).
  while ((trigger !== 'recorded' && _recordSaves.has(key)) || _packageInFlight.has(key)) {
    if (trigger !== 'recorded' && _recordSaves.has(key)) { await _recordSaves.get(key).catch(() => {}); continue; }
    const prior = _packageInFlight.get(key);
    const priorKind = _packageInFlightKind.get(key) || 'payment';
    // A duplicate payment delivery adopts a running PAYMENT (or manual) run's
    // result (a manual run's result is normalised). Every other overlap waits and
    // re-evaluates: an address may release the hold the run just placed, a record
    // may have changed while it waited — and a payment must never adopt a
    // record's "not ready" answer and lose the client's package (review 2026-10-16).
    if (trigger === 'payment' && (priorKind === 'payment' || priorKind === 'manual')) {
      return prior.then((r) => (r && r.status ? r : { status: 'already' }), () => ({ status: 'failed', reason: 'prior run failed' }));
    }
    await prior.catch(() => {});
  }
  const p = _autoSendConsultationPackage(key, opts);
  _packageInFlight.set(key, p);
  _packageInFlightKind.set(key, trigger);
  try { return await p; } finally { if (_packageInFlight.get(key) === p) { _packageInFlight.delete(key); _packageInFlightKind.delete(key); } }
}

/**
 * Safety net (every 15 min, offset from the payment reconciler).
 *
 * It auto-drives exactly ONE thing: a hold whose address has since arrived
 * (typed straight into Monday). Nothing was ever sent to a held client, so
 * releasing is unambiguous. Attempts are capped.
 *
 * It never re-drives an interrupted send. A pending marker left behind means
 * EITHER the send was cut short OR it was delivered and only the Monday record
 * failed — indistinguishable from here — and re-driving would send the client
 * a second package and a second signing request. That case is handed to a
 * person, once (a staff note + a "stalled" marker), and the team's
 * "Review & send" is the way forward.
 *
 * Acts only on our own markers, so hand-booked, pre-existing and left-alone
 * leads are untouched.
 */
const PACKAGE_STALE_MS     = 10 * 60 * 1000;
const PACKAGE_MAX_ATTEMPTS = 3;
// Holds that only a person can clear ("Review & send"): never released by an address.
const PERSON_HOLDS = ['slot-clash', 'late-payment'];

async function sweepConsultPackages() {
  if (!consultPackageAutoSendEnabled()) return { swept: 0 };
  const consultAgreementSvc = require('./consultAgreementService');
  // Every Booked lead, page after page (the one paged reader — Booked leads only grow: 123 on 2026-11-09).
  const leads = (await leadService.findAllByColumnValue('bookingStatus', 'Booked', { allPages: true })) || [];
  let released = 0, stalled = 0;
  for (const lead of leads) {
    if (String(lead.consultAgreementSent || '').trim()) continue;
    const cs = consultAgreementSvc.parseCountersign(lead);
    if (cs.packageEmailedAt) continue;                       // delivered; only the record failed — staff know
    // Anything with a pending marker is in progress or was interrupted — decided
    // first, so an interrupted RELEASE is handed to staff, never driven again.
    if (cs.packagePending) {
      if (!cs.packageStalled && (Date.now() - Date.parse(cs.packagePending)) > PACKAGE_STALE_MS) {
        stalled++;
        const { packagePending, packageHeld, packageHeldAt, ...rest } = cs;   // terminal: no hold survives a stall
        await leadService.updateLead(lead.id, { consultCountersign: JSON.stringify({ ...rest, packageStalled: new Date().toISOString() }) })
          .catch((err) => console.warn(`[Consult] stalled marker failed for lead ${lead.id}: ${err.message}`));
        await postLeadNote(lead.id,
          '⚠ <b>Consultation package: the automatic send was interrupted</b> and it is not known whether it reached the client. ' +
          'Please check the client\'s inbox and Documenso for an existing signing request, then use "Review &amp; send" on the consultation page if needed.');
        console.log(`[Consult] Package sweep: lead ${lead.id} pending marker is stale → handed to staff`);
      }
      continue;
    }
    if (cs.packageHeld === 'blank-address' && !cs.packageExpired && String(lead.residentialAddress || '').trim() && (cs.packageAttempts || 0) < PACKAGE_MAX_ATTEMPTS) {
      released++;
      // Via module.exports — the same stub seam every other caller in this file uses.
      const r = await module.exports.autoSendConsultationPackage(lead.id, { trigger: 'address' }).catch((err) => ({ status: 'failed', reason: err.message }));
      console.log(`[Consult] Package sweep: lead ${lead.id} held, address now present → ${r.status}${r.reason ? ` (${r.reason})` : ''}`);
    }
  }
  return { swept: released + stalled, released, stalled };
}

/** True once the booked consultation time has begun — booking details and the
 *  "complete these before your consultation" steps must never arrive after it.
 *  (2026-10-14: was a day after the start; staff often add the address on the call.) */
function slotHasStarted(lead) {
  const slot = String(lead.bookedSlot || '').trim();
  if (!slot) return false;
  const ms = require('./postConsultService').torontoSlotToUTC(slot);
  return Number.isFinite(ms) && Date.now() >= ms;
}

async function _autoSendConsultationPackage(leadId, { trigger = 'payment', overrides = {}, hold = '', block = '' } = {}) {
  if (!consultPackageAutoSendEnabled()) {
    console.log(`[Consult] Automatic package is OFF (CONSULT_PACKAGE_AUTO_SEND) — lead ${leadId} awaits the team's "Review & send"`);
    return { status: 'disabled' };
  }
  const sentAt = _packageSentAt.get(leadId);
  if (sentAt && (Date.now() - sentAt) < PACKAGE_RECENT_MS) return { status: 'already' };

  const stored = await leadService.getLead(leadId);
  if (!stored) return { status: 'failed', reason: 'lead not found' };
  const lead = { ...stored, ...overrides };
  const consultAgreementSvc = require('./consultAgreementService');
  const state = consultAgreementSvc.parseCountersign(lead);

  if (String(lead.consultAgreementSent || '').trim() || state.packageEmailedAt) return { status: 'already' };
  // An address releases only a hold placed for a missing address — a hold that
  // needs a person (same time / late payment) is cleared by "Review & send".
  if (trigger === 'address' && state.packageHeld !== 'blank-address') return { status: 'not-held' };

  // A staff-recorded payment (2026-10-16). Decided here, inside the per-lead gate,
  // from a fresh read — so a record changed or removed while another run held
  // the gate is seen. Nothing here writes a marker or a note unless it sends or
  // holds: the record's reply tells staff what is missing.
  const recordedHold = state.packageHeld === 'blank-address' && state.packageHeldBy === 'recorded';
  if (trigger === 'recorded' || (trigger === 'address' && recordedHold)) {
    // A send in progress (or cut short) is decided first: never reported as "not emailed".
    if (trigger === 'recorded' && state.packagePending) return { status: 'already', reason: 'in-progress' };
    // Switched off (or this lead taken off the list): a hold already placed stays a
    // hold — the page and the address box say "Review & send" — never silently dropped.
    if (!packageOnRecordEnabled(leadId)) return { status: 'disabled' };
    let want = recordedPackageWanted(lead);
    // A Not Wanted person is never emailed automatically — checked HERE, from a fresh
    // read inside the gate, so a hold released later by the address box or the sweep
    // is covered too (review round 2). The list check never throws.
    if (want.ok) {
      const hit = await require('./blacklistService').check({ email: lead.email, phone: lead.phone }).catch(() => null);
      if (hit && hit.hit) want = { ok: false, why: 'not-wanted-list' };
    }
    // The record's own save failed to complete the booking (or its video meeting):
    // whatever was waiting must not go out with old or missing details.
    if (want.ok && block) want = { ok: false, why: block };
    // Video needs its join link — never "Your consultation is booked" without one, nor
    // with a link made for another time or consultant (moved by hand in Monday).
    if (want.ok && String(lead.meetingType || '').trim() === 'Virtual') {
      let mf = null; try { mf = (JSON.parse(String(lead.consultOption || '')) || {}).meetingFor || null; } catch (_) { mf = null; }
      const stale = mf && (mf.slot !== String(lead.bookedSlot || '').trim() || mf.consultant !== String(lead.assignedConsultant || '').trim());
      if (!String(lead.meetingLink || '').trim() || stale) want = { ok: false, why: 'no-link' };
    }
    if (!want.ok) {
      if (recordedHold) {
        await _retireRecordedHold(leadId, state);
        if (trigger === 'address' || ['not-wanted-list', 'booking-failed', 'no-link'].includes(want.why)) {
          await postLeadNote(leadId, `ℹ️ <b>Consultation package not sent</b> — it was waiting for the residential address, but ${escapeHtml(RETIRE_WHY[want.why] || want.why)}.${RETIRE_NEXT[want.why] ? ' ' + RETIRE_NEXT[want.why] : ''}`);
        }
      }
      if (['booking-failed', 'no-link'].includes(want.why)) return { status: 'not-ready', reason: want.why, ...(recordedHold ? { retired: true } : {}) };
      return { status: 'not-wanted', reason: want.why, ...(recordedHold ? { retired: true } : {}) };
    }
    if (trigger === 'recorded') {
      // Any marker that is not this path's own address hold needs a person.
      if (state.packageStalled || state.packageExpired || (state.packageHeld && !recordedHold)) {
        return { status: 'needs-person', reason: state.packageStalled ? 'stalled' : state.packageExpired ? 'expired' : state.packageHeld };
      }
      if (!hasBookedTime(lead)) return { status: 'not-ready', reason: 'no-booking' };
      if (slotHasStarted(lead)) return { status: 'too-late' };   // quiet: the record says so
      if (!String(lead.email || '').trim()) return { status: 'not-ready', reason: 'no-email' };
    } else if (!hasBookedTime(lead)) {
      await _retireRecordedHold(leadId, state);
      await postLeadNote(leadId, `ℹ️ <b>Consultation package not sent</b> — it was waiting for the residential address, but ${RETIRE_WHY['no-booking']}.`);
      return { status: 'not-wanted', reason: 'no-booking', retired: true };
    }
  }

  // Never booking details for a time already begun or gone (an address entered
  // on the call, or for the retainer months later).
  if (slotHasStarted(lead)) {
    if (!state.packageExpired) {
      const { packageHeld, packageHeldAt, packagePending, ...rest } = state;   // terminal: the hold is retired
      await leadService.updateLead(leadId, { consultCountersign: JSON.stringify({ ...rest, packageExpired: new Date().toISOString() }) }).catch(() => {});
      await postLeadNote(leadId, '⚠ <b>Consultation package not sent</b> — the booked consultation time has already passed or begun. If it is still needed, use "Review &amp; send" on the consultation page.');
    }
    return { status: 'expired' };
  }

  // Held for a person: another client is booked for the same time, or the
  // client paid after the hold ran out (the time may have gone to someone else).
  if (trigger === 'payment' && PERSON_HOLDS.includes(hold)) {
    if (!state.packageHeld) {
      const { packagePending, ...rest } = state;
      await leadService.updateLead(leadId, {
        consultCountersign: JSON.stringify({ ...rest, packageHeld: hold, packageHeldAt: new Date().toISOString() }),
      }).catch((err) => console.error(`[Consult] package-held marker failed for lead ${leadId}: ${err.message}`));
      await postLeadNote(leadId, hold === 'slot-clash'
        ? '⚠ <b>Consultation package HELD — another client is booked for the same time.</b> The package (booking details, pre-consultation form and agreement) has NOT been emailed. Sort out the time with the clients (see the note above), then use "Review &amp; send" on the consultation page.'
        : '⚠ <b>Consultation package HELD — the client paid after their slot hold had expired.</b> The package has NOT been emailed. Confirm the time with the client (it may have been given to someone else), then use "Review &amp; send" on the consultation page.');
      console.log(`[Consult] Package HELD for lead ${leadId} — ${hold}`);
    }
    return { status: 'held', reason: hold };
  }

  if (!String(lead.residentialAddress || '').trim()) {
    // HOLD — the agreement prints the address twice; "located at ." must never
    // reach a client. One note, once: a re-trigger while still blank stays quiet.
    if (!state.packageHeld) {
      const { packagePending, ...rest } = state;
      let armed = true;
      await leadService.updateLead(leadId, {
        consultCountersign: JSON.stringify({ ...rest, packageHeld: 'blank-address', packageHeldAt: new Date().toISOString(), ...(trigger === 'recorded' ? { packageHeldBy: 'recorded' } : {}) }),
      }).catch((err) => { armed = false; console.error(`[Consult] package-held marker failed for lead ${leadId}: ${err.message}`); });
      // Promise the automatic release only if it was actually armed.
      await postLeadNote(leadId, armed
        ? '⚠ <b>Consultation package HELD — no residential address on this lead.</b> The consultation agreement prints the client\'s address, so the package (booking details, pre-consultation form and agreement) has NOT been emailed. ' +
          'Enter the address in the "Residential address" box on this page and the package is emailed to the client automatically.'
        : '⚠ <b>Consultation package NOT sent — no residential address on this lead</b>, and the automatic release could not be armed. ' +
          'Enter the address, then use "Review &amp; send" on the consultation page.');
      console.log(`[Consult] Package HELD for lead ${leadId} — residential address is blank${armed ? '' : ' (release NOT armed)'}`);
      if (!armed) return { status: 'held', reason: 'blank-address', armed: false };
    }
    return { status: 'held', reason: 'blank-address' };
  }

  // A pending marker already on the lead means another run is sending right now
  // (a second app instance during a deploy) — or one was cut short, which the
  // sweep hands to staff. Either way this run must not send a second package.
  if (state.packagePending) return { status: 'already', reason: 'in-progress' };

  // Durable "in progress" BEFORE the slow work (PDF render, Documenso, mail):
  // the Square webhook was acked and Booked is already written, so a restart in
  // here would otherwise leave no trace. The sweep turns a stale marker into a
  // staff note — it never re-sends on it. Written onto `state` itself so the
  // post-send clear below sees exactly what is in the column.
  const wasHeld = state.packageHeld || '';
  const wasHeldBy = state.packageHeldBy || '';
  // A release in progress is no longer a hold: drop the held marker here so an
  // interrupted release reads as "pending" (handed to staff), never as a hold
  // the sweep would drive again. A CLEAN failure below restores it, so a
  // release that failed for a fixable reason is retried up to the cap.
  delete state.packageHeld; delete state.packageHeldAt; delete state.packageHeldBy;
  state.packagePending = new Date().toISOString();
  await leadService.updateLead(leadId, { consultCountersign: JSON.stringify(state) })
    .catch((err) => console.warn(`[Consult] package-pending marker failed for lead ${leadId}: ${err.message}`));

  const markers = (cs) => Object.fromEntries(Object.entries(cs).filter(([k]) => !k.startsWith('package')));
  try {
    // Via module.exports: the tests' stub seam, and the same function the
    // team's button uses — one package, one wording. fromAuto: the guarded
    // export must not wait on THIS run.
    const sent = await module.exports.sendConsultationPackage(leadId, { overrides, fromAuto: true });
    _packageSentAt.set(leadId, Date.now());
    // The e-sign stamp strips every marker in the same write that records the
    // envelope ids. When that write did not happen (review-link fallback,
    // already signed, envelope reused, or the stamp itself failed) clear them
    // here, from the snapshot nothing else touched.
    if (sent.stampFailed) {
      // Delivered — only the record failed. Keep every fact we have (the envelope
      // ids, that the email went) so nothing later re-sends or re-mints, and say
      // exactly that to staff.
      // The marker first, on its own — it is the durable guard against a
      // re-send, so it must not share the fate of the Sent stamp that just
      // failed. Then one more attempt at the record itself; if it lands, the
      // page simply reads "sent" and the by-hand note is moot.
      await leadService.updateLead(leadId, { consultCountersign: JSON.stringify({
        ...markers(state),
        ...(sent.envelopeId ? { clientEnvelopeId: sent.envelopeId, clientItemId: sent.envelopeItemId || '' } : {}),
        packageEmailedAt: new Date().toISOString(),
      }) }).catch((err) => console.warn(`[Consult] emailed-marker write failed for lead ${leadId}: ${err.message}`));
      await leadService.updateLead(leadId, { consultAgreementSent: torontoDay(new Date().toISOString()) }).catch(() => {});
      await postLeadNote(leadId,
        `ℹ️ <b>Consultation package emailed to the client</b>${sent.via === 'documenso' ? ' and the signing request is out' : ''}, but the record could not be saved in Monday (${escapeHtml(sent.stampFailed)}). ` +
        'Please set "Consult Agreement Sent" to today by hand. Do NOT re-send.');
    } else if (sent.via !== 'documenso' || sent.reused) {
      await leadService.updateLead(leadId, { consultCountersign: JSON.stringify(markers(state)) })
        .catch((err) => console.warn(`[Consult] package marker clear failed for lead ${leadId}: ${err.message}`));
    }
    console.log(`[Consult] Consultation package sent automatically for lead ${leadId} (trigger: ${trigger})`);
    return { status: 'sent', ...(sent.stampFailed ? { stampFailed: sent.stampFailed } : {}) };
  } catch (err) {
    // Not delivered. No automatic retry of a payment send (the pending marker
    // is removed so the sweep does not stall it later); a hold release is
    // retried by the sweep up to PACKAGE_MAX_ATTEMPTS. One note per outcome.
    const attempts = (state.packageAttempts || 0) + 1;
    console.error(`[Consult] Automatic package FAILED for lead ${leadId} (attempt ${attempts}): ${err.message}`);
    if (err.esign && err.esign.envelopeId) {
      // The signing request went out and the e-sign stamp rewrote this column
      // (ids recorded, markers stripped). Writing our pre-send snapshot over it
      // would erase the envelope — so no column write here at all. The package
      // EMAIL is what failed; the button re-sends it and reuses the envelope.
      await postLeadNote(leadId,
        `⚠ <b>Consultation package email FAILED</b> — ${escapeHtml(err.message)}. The e-signature request DID reach the client. ` +
        'Use "Review &amp; send" to re-send the package email; it reuses the same signing request.');
      return { status: 'failed', reason: err.message, attempts, envelopeOut: true };
    }
    const { packagePending, ...rest } = state;
    await leadService.updateLead(leadId, { consultCountersign: JSON.stringify({
      ...rest, ...(wasHeld ? { packageHeld: wasHeld, ...(wasHeldBy ? { packageHeldBy: wasHeldBy } : {}) } : {}),
      packageAttempts: attempts, packageLastFailedAt: new Date().toISOString(), packageLastError: String(err.message || err).slice(0, 200),
    }) }).catch((e) => console.warn(`[Consult] package failure marker failed for lead ${leadId}: ${e.message}`));
    if (attempts === 1 || attempts >= PACKAGE_MAX_ATTEMPTS) {
      await postLeadNote(leadId,
        `⚠ <b>Consultation package NOT sent automatically</b>${attempts > 1 ? ` (${attempts} attempts)` : ''} — ${escapeHtml(err.message)}. ` +
        'Open the consultation page and use "Review &amp; send" once the cause is fixed.');
    }
    return { status: 'failed', reason: err.message, attempts };
  }
}

const TZ              = 'America/Toronto';

// Meeting creation is provider-agnostic (Zoom today, Teams behind
// MEETING_PROVIDER=teams) — all platform specifics live in meetingService.
const meetingService = require('./meetingService');
const { getZoomAccessToken, createZoomMeeting } = meetingService; // re-exported for back-compat

const PROVIDER_LABEL = { zoom: 'Zoom', teams: 'Microsoft Teams' };

const { OFFICE_ADDRESS } = require('../config/office');   // one shared address for every email

// ─── Entry point: called by bookingService after payment ─────────────────────
/**
 * @param {string} leadId
 * @param {string} [meetingTypeOverride]  the POST's choice (free path)
 * @param {{ consultOption?: string, wasAbandoned?: boolean, slotClash?: string[] }} [extra]
 *   from confirmSlot: the option the payment reconcile just recorded (a re-read
 *   may not show it yet), whether the client paid after the hold ran out, and
 *   the other leads already booked for the same time (if any).
 */
async function onSlotConfirmed(leadId, meetingTypeOverride, extra = {}) {
  try {
    const lead = await leadService.getLead(leadId);
    if (!lead) return;
    // Idempotent: a virtual booking has a meeting id; either type has the
    // consultation date once processed. (confirmSlot also guards on Booked.)
    if (lead.zoomMeetingId || lead.consultationHeld) {
      console.log(`[Consult] Lead ${leadId} already processed — skipping`);
      return;
    }
    const slotStr = (lead.bookedSlot || '').trim();
    // Prefer the value threaded in from the POST (free path) so we don't depend
    // on the meetingType column having persisted; fall back to the stored value
    // (paid path, where the webhook fires later with no value in hand).
    const MEETING_TYPES = ['In-person', 'Virtual', 'Phone Call'];
    const meetingType = MEETING_TYPES.includes(meetingTypeOverride)
      ? meetingTypeOverride
      : (MEETING_TYPES.includes(lead.meetingType) ? lead.meetingType : 'Virtual');

    // The client's booking-page choice (duration ↔ fee ↔ Square variation),
    // persisted by POST /book. Absent on legacy/env-fallback leads.
    const consultOpt = parseConsultOption(extra.consultOption ? { ...lead, consultOption: extra.consultOption } : lead);
    const durationMin = (consultOpt && consultOpt.durationMin)
      || parseInt(process.env.SQUARE_CONSULT_DURATION_MIN, 10) || 30;

    let meeting = null;
    if (meetingType === 'Virtual') {
      meeting = await meetingService.createMeeting(lead, slotStr, durationMin);
      await leadService.updateLead(leadId, {
        zoomMeetingId:   meeting.meetingId,                                   // column titled "Meeting Id" (provider-agnostic)
        meetingLink:     { url: meeting.joinUrl, text: `Join (${PROVIDER_LABEL[meeting.provider] || meeting.provider})` },
        consultationHeld: slotStr.split(' ')[0], // date of the consult
      });
    } else {
      // In-person / Phone Call: no video meeting — the confirmation carries the
      // office address (in-person) or the we'll-call-you line (phone).
      await leadService.updateLead(leadId, { consultationHeld: slotStr.split(' ')[0] });
    }

    // Best-effort: write the paid appointment onto the Square calendar with the
    // client as the customer + an in-person/virtual seller note. Now that the
    // plan supports seller-level writes this genuinely fires, so a real failure
    // means the consultant won't see the appointment on their Square calendar —
    // surface it as an actionable staff note instead of only a server log. (The
    // benign "not configured"/"no phone" cases return without throwing, so this
    // catch only fires on a genuine API failure.)
    createSquareBooking(lead, slotStr, meetingType).catch(async (e) => {
      console.warn(`[Consult] Square booking write failed for lead ${leadId}: ${e.message}`);
      try {
        await mondayApi.query(
          `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
          { itemId: String(leadId), body: `⚠️ <b>Square appointment not added automatically</b> — please add this consultation to the Square calendar manually. <i>(${escapeHtml(e.message)})</i>` }
        );
      } catch (_) { /* the note is best-effort too — never disturb the booking flow */ }
    });

    console.log(`[Consult] ${meetingType} consultation confirmed for lead ${leadId}${meeting ? ` (${meeting.provider} ${meeting.meetingId})` : ''}`);

    // The ONE consolidated client email (booking details, meeting link, the
    // pre-consultation form, the agreement for e-signature) — sent here, at the
    // moment the payment lands, once. The join link and meeting type are handed
    // over directly: they were written a moment ago and a re-read may not show
    // them yet. Held (with a staff note) when the address is blank; when the
    // switch is off this logs and the team's "Review & send" remains the way.
    await module.exports.autoSendConsultationPackage(leadId, {
      trigger: 'payment',
      overrides: {
        meetingType,
        ...(meeting && meeting.joinUrl ? { meetingLink: meeting.joinUrl } : {}),
        ...(extra.consultOption ? { consultOption: extra.consultOption } : {}),
      },
      hold: (extra.slotClash && extra.slotClash.length) ? 'slot-clash' : (extra.wasAbandoned ? 'late-payment' : ''),
    });
  } catch (err) {
    console.error(`[Consult] onSlotConfirmed failed for lead ${leadId}:`, err.message);
    // Never silent: without this the client would get no meeting AND no package,
    // and nothing would tell the team.
    if (consultPackageAutoSendEnabled()) {
      await postLeadNote(leadId,
        `⚠ <b>Consultation booking step failed after payment</b> — ${escapeHtml(err.message)}. ` +
        'The client has NOT received the consultation package. Check the meeting, then use "Review &amp; send" on the consultation page.');
    }
  }
}

/**
 * Best-effort: create the Square appointment for a paid consult — puts the client
 * on the seller's real calendar (customer = the client) with an in-person/virtual
 * seller note, and stamps our lead id onto the booking. Needs Square Appointments
 * seller-level writes (plan-gated), a configured service variation, and a valid
 * client phone; any gap just logs and returns without disturbing the booking flow.
 */
/** Parse the lead's stored booking-page choice {durationMin, feeCents, variationId} (null if absent/bad). */
function parseConsultOption(lead) {
  try {
    const o = JSON.parse(lead.consultOption || '');
    if (o && typeof o === 'object' && Number.isFinite(parseInt(o.durationMin, 10))) {
      return { ...o, durationMin: parseInt(o.durationMin, 10) };
    }
  } catch (_) { /* legacy lead / no choice stored */ }
  return null;
}

async function createSquareBooking(lead, slotStr, meetingType) {
  if (lead.squareBookingId) return;                                    // already written
  // The client's chosen variation (per-consultant, per-duration) wins; the env
  // default keeps legacy leads working.
  const consultOpt = parseConsultOption(lead);
  const serviceVariationId = (consultOpt && consultOpt.variationId) || process.env.SQUARE_CONSULT_SERVICE_VARIATION_ID;
  if (!serviceVariationId) return;                                     // Appointments not configured

  const sq = require('./squareBookingsService');
  const { torontoSlotToUTC } = require('./postConsultService');
  const { resolveConsultant } = require('../../config/consultantRouting');

  const startMs = torontoSlotToUTC(slotStr);
  if (!Number.isFinite(startMs)) { console.warn(`[Consult] Square booking skipped for ${lead.id}: bad slot "${slotStr}"`); return; }
  const startAtIso = new Date(startMs).toISOString();

  const customerId = await sq.ensureCustomer({ email: lead.email, fullName: lead.fullName, phoneE164: sq.toE164(lead.phone) });
  if (!customerId) { console.warn(`[Consult] Square booking skipped for ${lead.id}: no customer`); return; }

  // CreateBooking needs the service variation VERSION — resolve it from the catalog.
  let version;
  try {
    const services = await sq.listAppointmentServices();
    const v = services.find((s) => s.variationId === serviceVariationId);
    version = v && v.variationVersion;
  } catch (e) { console.warn(`[Consult] Square service lookup failed for ${lead.id}: ${e.message}`); }
  if (!version) { console.warn(`[Consult] Square booking skipped for ${lead.id}: no service-variation version`); return; }

  // resolveConsultant, NOT routeConsultant: the staff-pinned assignedConsultant
  // must win here exactly as it does for the invite, the booking page, the
  // price, and the agreement. Using the raw auto-router put Aksh Patel's
  // Shermin consultation on Shafoli's calendar (2026-08-24) — the same
  // "booking must never race a routing recalculation" class as the pin fix.
  const teamMemberId    = resolveConsultant(lead).teamMemberId || process.env.SQUARE_CONSULT_TEAM_MEMBER_ID;
  const durationMinutes = (consultOpt && consultOpt.durationMin)
    || parseInt(process.env.SQUARE_CONSULT_DURATION_MIN, 10) || 30;
  const caseNote = lead.confirmedCaseType || lead.caseTypeInterest;
  const sellerNote = `${meetingType} consultation — ${lead.fullName || 'Client'}${caseNote ? ` (${caseNote})` : ''}`;

  const { bookingId } = await sq.createBooking({
    customerId, serviceVariationId, serviceVariationVersion: version, teamMemberId,
    startAtIso, durationMinutes, sellerNote,
    idempotencyKey: `lead-${lead.id}-${slotStr}`.replace(/[^A-Za-z0-9_-]/g, ''),
  });
  if (!bookingId) { console.warn(`[Consult] Square createBooking returned no id for ${lead.id}`); return; }

  await leadService.updateLead(lead.id, { squareBookingId: bookingId });
  sq.upsertBookingCustomAttribute(bookingId, 'lead_id', String(lead.id)).catch(() => {});
  console.log(`[Consult] Square appointment created for lead ${lead.id}: ${bookingId} (${meetingType})`);
}

async function sendBookingConfirmation(lead, meeting, slotStr, meetingType) {
  if (!lead.email) return;
  const token  = lead.leadToken || '';
  const preUrl = `${RENDER_URL}/consult/${lead.id}?t=${encodeURIComponent(token)}`;
  const isInPerson = meetingType === 'In-person';
  const isPhone    = meetingType === 'Phone Call';
  const whereBlock = isInPerson
    ? `<p><b>Where:</b> In person at our office<br>${escapeHtml(OFFICE_ADDRESS)}</p>`
    : isPhone
    ? `<p><b>How:</b> Phone consultation — we will call you at <b>${escapeHtml((lead.phone || '').trim() || 'the phone number on file')}</b> at the scheduled time.</p>`
    : (meeting
        ? `<p><b>Join the ${PROVIDER_LABEL[meeting.provider] || 'video'} call:</b><br><a href="${meeting.joinUrl}" style="color:${BRAND.primary}">${meeting.joinUrl}</a></p>`
          + (meeting.provider === 'teams' ? `<p style="font-size:13px;color:${BRAND.mutedOnLight}">A calendar invite has also been sent to your email — accept it and the meeting appears in your calendar.</p>` : '')
        : '');
  const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
    <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
      <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your consultation is booked</h1></div>
    <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
      <p>Hi ${escapeHtml((lead.fullName||'there').split(' ')[0])},</p>
      <p><b>When:</b> ${escapeHtml(slotStr)} (Toronto time)</p>
      ${lead.assignedConsultant ? `<p><b>With:</b> ${escapeHtml(lead.assignedConsultant)}, RCIC</p>` : ''}
      ${whereBlock}
      <p style="margin-top:24px">Please complete this short form before your call so we can make the most of your time:</p>
      <p><a href="${preUrl}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none">Complete pre-consultation form</a></p>
      <p style="color:${BRAND.mutedOnLight};font-size:13px;margin-top:24px">${isInPerson ? 'See you soon.' : isPhone ? 'Speak to you then.' : 'See you on the call.'}</p>
      ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' })}
    </div></div>`;
  await microsoftMail.sendEmail({ to: lead.email, subject: 'Your TDOT Immigration consultation is booked', html, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO });
}

/**
 * Re-send the client their consultation links (meeting join URL + pre-consult
 * form) — used by the consultant portal when a client lost the original email.
 * Rebuilds from the lead's stored meetingLink; no new meeting is created.
 */
async function resendConsultationLinks(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) throw new Error('Lead not found.');
  if (!lead.email) throw new Error('No client email on file.');
  const token   = String(lead.leadToken || '').trim() || await require('./leadTokenService').ensureToken(leadId);
  const preUrl  = `${RENDER_URL}/consult/${lead.id}?t=${encodeURIComponent(token)}`;
  const joinUrl = (lead.meetingLink || '').trim();
  const e = escapeHtml;
  const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
    <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
      <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your consultation details</h1></div>
    <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
      <p>Hi ${e((lead.fullName || 'there').split(' ')[0])},</p>
      <p>Here are your consultation links again for easy reference:</p>
      ${lead.bookedSlot ? `<p><b>When:</b> ${e(lead.bookedSlot)} (Toronto time)</p>` : ''}
      ${lead.meetingType === 'In-person'
        ? `<p><b>Where:</b> In person at our office<br>${e(OFFICE_ADDRESS)}</p>`
        : lead.meetingType === 'Phone Call'
        ? `<p><b>How:</b> Phone consultation — we will call you at <b>${e((lead.phone || '').trim() || 'the phone number on file')}</b> at the scheduled time.</p>`
        : (joinUrl ? `<p><b>Join the call:</b><br><a href="${e(joinUrl)}" style="color:${BRAND.primary}">${e(joinUrl)}</a></p>` : '')}
      <p style="margin-top:20px">Please complete this short form before your call so we can make the most of your time:</p>
      <p><a href="${e(preUrl)}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none">Complete pre-consultation form</a></p>
      <p style="color:${BRAND.mutedOnLight};font-size:13px;margin-top:24px">See you on the call.</p>
      ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' })}
    </div></div>`;
  await microsoftMail.sendEmail({ to: lead.email, subject: 'Your TDOT Immigration consultation links', html, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId, kind: 'consult-links' } });
  console.log(`[Consult] Re-sent consultation links to ${lead.email} for lead ${leadId}`);
}

/**
 * The consolidated "everything in one email" the team sends with ONE click after
 * reviewing the consultation agreement: booking details + meeting link/office +
 * the pre-consultation form + the consultation agreement (review-PDF link) + a
 * clear disclaimer that both must be completed ≥24h before or the consult may be
 * cancelled. Replaces the old separate booking-confirmation + agreement emails.
 * When Documenso e-sign is enabled, the agreement ALSO goes out as a real e-sign
 * envelope (the client gets Documenso's signature-request email alongside this
 * package; signing auto-captures + stamps Consult Agreement Signed) — the
 * package's agreement button then becomes a preview link. If e-sign is disabled
 * or the envelope send fails, the button stays the legacy review-PDF link.
 */
async function sendConsultationPackage(leadId, { overrides = {}, fromAuto = false, again = null } = {}) {
  // The team's button and the automatic send share one gate, in BOTH
  // directions: a click while the automatic send is mid-flight waits for it
  // (then re-reads and finds the envelope to reuse), and while the click runs
  // an automatic trigger adopts or waits on it. fromAuto = called from inside
  // an automatic run, which already holds the gate.
  if (fromAuto) return _sendConsultationPackage(leadId, { overrides });
  const key = String(leadId);
  // A record save in progress (it may be moving the booking) and any package run go first.
  while (_recordSaves.has(key) || _packageInFlight.has(key)) await (_recordSaves.get(key) || _packageInFlight.get(key)).catch(() => {});
  // again === false (the team's button, page not saying AGAIN): decided here, inside the
  // gate, from a FRESH read — a click while an automatic send ran (the record box's own
  // request may still be running after the page gave up) must not email a second package
  // (review 2026-10-16). The gate is claimed synchronously after the wait.
  const p = (async () => {
    if (again === false) await _refuseIfJustSent(leadId);
    return _sendConsultationPackage(leadId, { overrides });
  })();
  _packageInFlight.set(key, p);
  _packageInFlightKind.set(key, 'manual');
  try { return await p; } finally { if (_packageInFlight.get(key) === p) { _packageInFlight.delete(key); _packageInFlightKind.delete(key); } }
}

async function _refuseIfJustSent(leadId) {
  const bad = (msg) => { const e = new Error(msg); e.badRequest = true; return e; };
  const sentAt = _packageSentAt.get(String(leadId));
  const fresh = await leadService.getLead(leadId);
  const st = require('./consultAgreementService').parseCountersign(fresh || {});
  const sent = !!fresh && packageAlreadySent(fresh);
  if (!sent && st.packagePending && (Date.now() - Date.parse(st.packagePending)) < PACKAGE_STALE_MS) {
    throw bad('The consultation package is being sent right now — reload the page in a minute before doing anything.');
  }
  if (sent || (sentAt && (Date.now() - sentAt) < PACKAGE_RECENT_MS)) {
    throw bad('This client has already been sent the consultation package. Reload the page — the button then asks whether to send it AGAIN.');
  }
}

async function _sendConsultationPackage(leadId, { overrides = {} } = {}) {
  const stored = await leadService.getLead(leadId);
  if (!stored) throw new Error('Lead not found.');
  // overrides: values the caller just wrote (join link, meeting type, address)
  // that Monday may not read back yet — the package must not go out without them.
  const lead = { ...stored, ...overrides };
  if (!lead.email) throw new Error('No client email on file — cannot send the consultation package.');
  // A lead added straight in Monday may have no link code: the form and agreement
  // links would open "Invalid or expired link" (review 2026-10-16). Made (and saved)
  // first; if that fails, the package fails rather than carry dead links.
  if (!String(lead.leadToken || '').trim()) {
    lead.leadToken = await require('./leadTokenService').ensureToken(leadId);
    overrides = { ...overrides, leadToken: lead.leadToken };
  }

  const token = lead.leadToken || '';
  const preUrl = `${RENDER_URL}/consult/${lead.id}?t=${encodeURIComponent(token)}`;
  // Generate + cache the agreement PDF so the client's link is instant (it doubles
  // as the preview link on the e-sign path and the fallback review link otherwise).
  const consultAgreementSvc = require('./consultAgreementService');
  const { url: agreementUrl } = await consultAgreementSvc.ensureConsultAgreementReady(leadId, { overrides });
  // e-signature path (Documenso): issue the real signing envelope alongside the
  // package — the client signs in-browser and the webhook auto-stamps the signed
  // date. null = disabled / send failed → the package keeps the review-PDF link.
  const esign = await consultAgreementSvc.maybeSendConsultEsign(lead);
  const viaEsign = !!(esign && esign.envelopeId);
  const alreadySigned = !!(esign && esign.alreadySigned);

  const e = escapeHtml;
  const when = lead.bookedSlot || (lead.consultationHeld || '');
  // Less than 24 hours to go (a same-day / next-day booking): "at least 24 hours before
  // … may be cancelled" would ask the impossible and threaten a booking just made.
  let startMs = require('./postConsultService').torontoSlotToUTC(String(lead.bookedSlot || '').trim());
  // booked by hand with only a Consultation Held date: the end of that Toronto day
  const heldDay = String(lead.consultationHeld || '').trim();
  if (!Number.isFinite(startMs) && /^\d{4}-\d{2}-\d{2}$/.test(heldDay)) startMs = require('./postConsultService').torontoSlotToUTC(`${heldDay} 23:59`);
  const past = Number.isFinite(startMs) && startMs <= Date.now();
  const soon = Number.isFinite(startMs) && !past && (startMs - Date.now()) < 24 * 3600 * 1000;
  const isInPerson = lead.meetingType === 'In-person';
  const joinUrl = (lead.meetingLink || '').trim();
  const whereBlock = isInPerson
    ? `<p style="margin:6px 0"><b>Where:</b> In person at our office<br>${e(OFFICE_ADDRESS)}</p>`
    : lead.meetingType === 'Phone Call'
    ? `<p style="margin:6px 0"><b>How:</b> Phone consultation — we will call you at <b>${e((lead.phone || '').trim() || 'the phone number on file')}</b> at the scheduled time.</p>`
    : (joinUrl ? `<p style="margin:6px 0"><b>Join the video call:</b><br><a href="${e(joinUrl)}" style="color:${BRAND.primary}">${e(joinUrl)}</a></p>` : '');
  const btn = (href, label) => `<a href="${e(href)}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;margin:4px 0">${label}</a>`;

  // Consultant line — whole line bold, with the RCIC designation + licence
  // number (team feedback 2026-08-13: clients kept asking "who is this?").
  // The number comes only from an EXACT registry name match — resolveConsultant's
  // routing fallback could name a different consultant than the one displayed.
  const { CONSULTANTS } = require('../../config/consultantRouting');
  const consultantName = (lead.assignedConsultant || '').trim();
  const registryMatch  = Object.values(CONSULTANTS).find((c) => c.name === consultantName);
  const withLine = consultantName
    ? `<p style="margin:6px 0;font-size:15px"><b>With: ${e(consultantName)}, ${e(registryMatch ? registryMatch.rcicRole : 'RCIC')}${registryMatch ? ` #${e(registryMatch.rcicNumber)}` : ''}</b></p>`
    : '';

  const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
    <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
      <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your consultation is booked</h1></div>
    <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
      <p>Hi ${e((lead.fullName || 'there').split(' ')[0])},</p>
      <p>Your consultation with TDOT Immigration is confirmed. Here are the details and your next steps.</p>
      ${when ? `<p style="margin:6px 0"><b>When:</b> ${e(when)} (Toronto time)</p>` : ''}
      ${withLine}
      ${whereBlock}
      <div style="border-top:1px solid ${BRAND.border};margin:20px 0"></div>
      <p style="margin:0 0 4px"><b>${alreadySigned ? 'Before your consultation, please complete the step below:' : 'Before your consultation, please complete these two steps:'}</b></p>
      <p style="margin:14px 0 2px">1. Complete your pre-consultation form so we can prepare for your case:</p>
      <p style="margin:2px 0">${btn(preUrl, 'Complete pre-consultation form')}</p>
      ${alreadySigned
        ? `<p style="margin:16px 0 2px">2. Your initial consultation agreement is already signed — no further action needed. Your copy:</p>
      <p style="margin:2px 0">${btn(agreementUrl, 'View consultation agreement (PDF)')}</p>`
        : (viaEsign && esign.reused)
        // A re-send: the signing request went out earlier and Documenso does not
        // email it again — so this email carries the signing link itself.
        ? `<p style="margin:16px 0 2px">2. Sign your initial consultation agreement${esign.signUrl ? ':' : ' — we emailed you a signature request earlier; please look for it in your inbox (and spam folder). You can preview the agreement here:'}</p>
      <p style="margin:2px 0">${esign.signUrl ? btn(esign.signUrl, 'Sign consultation agreement') : btn(agreementUrl, 'Preview consultation agreement (PDF)')}</p>`
        : viaEsign
        ? `<p style="margin:16px 0 2px">2. Sign your initial consultation agreement — we've emailed it to you separately for e-signature (check your inbox for the signature request). You can preview it here:</p>
      <p style="margin:2px 0">${btn(agreementUrl, 'Preview consultation agreement (PDF)')}</p>`
        : `<p style="margin:16px 0 2px">2. Review and sign your initial consultation agreement:</p>
      <p style="margin:2px 0">${btn(agreementUrl, 'Review consultation agreement')}</p>`}
      <div style="background:#fff4e5;border:1px solid #f0c98a;border-radius:8px;padding:12px 14px;margin:22px 0 6px;font-size:13.5px;color:#7a4b00">
        ${past
          ? (alreadySigned
            ? `<b>Please complete the pre-consultation form as soon as possible.</b>`
            : `<b>Please complete both steps as soon as possible.</b>`)
          : soon
          ? (alreadySigned
            ? `<b>Please complete the pre-consultation form before your consultation starts.</b>`
            : `<b>Please complete both steps before your consultation starts.</b>`)
          : alreadySigned
          ? `<b>Please complete the pre-consultation form at least 24 hours before your scheduled consultation.</b> If it is not completed in time, your consultation may be cancelled.`
          : `<b>Please complete both steps at least 24 hours before your scheduled consultation.</b> If they are not completed in time, your consultation may be cancelled.`}
      </div>
      ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '20px 0 0' })}
    </div></div>`;

  try {
    await microsoftMail.sendEmail({ to: lead.email, subject: 'Your TDOT Immigration consultation — details, form & agreement', html, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId, kind: 'consult-package' } });
  } catch (err) {
    // The signing request may already be out. The caller must know, so it never
    // writes a record that forgets the envelope — that is how a client is asked
    // to sign twice.
    if (viaEsign) err.esign = esign;
    throw err;
  }
  // Delivered. From here a failure is a RECORD-KEEPING failure and must never
  // read as "not sent" — that is how a client gets the package twice.
  _packageSentAt.set(String(leadId), Date.now());
  // Sent-date stamping: the e-sign path stamps inside maybeSendConsultEsign (the
  // moment the envelope is out, so a package-email failure can't lose it), and an
  // already-signed re-send must NOT move Sent past Signed. Stamp only the
  // review-link fallback path here.
  let stampFailed = (esign && esign.stampFailed) || '';
  if (!viaEsign && !alreadySigned) {
    try { await leadService.updateLead(leadId, { consultAgreementSent: torontoDay(new Date().toISOString()) }); }
    catch (err) { stampFailed = err.message; console.warn(`[Consult] Sent-date stamp failed for lead ${leadId} (the package IS delivered): ${err.message}`); }
  }
  console.log(`[Consult] Consultation package sent to ${lead.email} for lead ${leadId} (agreement via ${viaEsign ? 'documenso e-sign' : alreadySigned ? 'already-signed copy' : 'review link'})`);
  return {
    ok: true, url: agreementUrl, via: viaEsign ? 'documenso' : 'review-link', alreadySigned, reused: !!(esign && esign.reused),
    // The envelope ids travel with the result so a caller that must record a
    // failed stamp has them (they are otherwise only in the failed write).
    ...(viaEsign ? { envelopeId: esign.envelopeId, envelopeItemId: esign.envelopeItemId || '' } : {}),
    ...(stampFailed ? { stampFailed } : {}),
  };
}

// ─── Pre-consult form ────────────────────────────────────────────────────────

// Service-specific deep-dive questions (mirrors the intake brief's F-sets).
// Prefilled from the intake archive when the client answered them already.
const PRECONSULT_FQ = {
  F1:  [['f1_crsScore', 'Your CRS score', 'number'], ['f1_itaDeadline', 'ITA deadline', 'date'], ['f1_program', 'Program or draw that invited you', 'text']],
  F2:  [['f2_deadline', 'Nomination/NOI deadline', 'date'], ['f2_province', 'Province', 'text']],
  F3:  [['f3_permitType', 'Work permit you currently hold', 'text'], ['f3_prSubmitted', 'Have you submitted PR / received AOR?', 'text']],
  F4:  [['f4_intake', 'Intake you are targeting', 'text'], ['f4_deadline', 'School deadline', 'date']],
  F5:  [['f5_purpose', 'Purpose of travel or stay extension', 'textarea']],
  F6:  [['f6_whoSponsors', 'Who is sponsoring whom', 'text'], ['f6_concerns', 'Any refusal or marriage-history concerns', 'text']],
  F7:  [['f7_prDate', 'When you became a permanent resident', 'date']],
  F8:  [['f8_role', 'Are you the employer or the employee?', 'text'], ['f8_jobTitle', 'Job title', 'text']],
  F9:  [['f9_refusalDate', 'Date of the refusal', 'date'], ['f9_deadline', 'Deadline to reapply or respond', 'date']],
  F10: [['f10_need', 'Document or update you need', 'text'], ['f10_deadline', 'Deadline', 'date']],
};

/** Best-effort load of the full intake archive from the client's OneDrive folder. */
async function loadIntakeArchive(lead) {
  try {
    // Case folder first, then the pre-rename lead folder — the archive was
    // written before the case existed and stays wherever it landed.
    const buf = await require('../utils/clientFolderRefs')
      .readFirst(require('./oneDriveService'), lead, { subfolder: 'Intake', filename: 'intake-submission.json' });
    return buf ? (JSON.parse(buf.toString()).fields || null) : null;
  } catch (err) {
    console.warn(`[Consult] Intake archive unavailable for ${lead.id} (form still works): ${err.message}`);
    return null;
  }
}

async function buildPreConsultFormHtml(lead) {
  const archive = await loadIntakeArchive(lead) || {};
  const tok = encodeURIComponent(lead.leadToken || '');
  const e = escapeHtml;

  // Prefill: intake archive first (full submission), then the lead columns.
  const A = (k, leadKey) => {
    const v = archive[k];
    if (v != null && String(v).trim()) return String(v);
    const lv = leadKey ? lead[leadKey] : lead[k];
    return lv != null ? String(lv) : '';
  };
  const childCount = A('childrenCount');
  const hasChildrenDefault = Number(childCount) > 0 ? 'Yes' : '';

  // ── field builders ──────────────────────────────────────────────────────────
  const sel = (name, opts, cur, attrs = '') => {
    const o = opts.map((v) => `<option${cur === v ? ' selected' : ''}>${e(v)}</option>`).join('');
    return `<select name="${name}" ${attrs}><option value="">Choose…</option>${o}</select>`;
  };
  const radio = (name, cur, opts = ['Yes', 'No'], attrs = '') =>
    `<div class="radios" ${attrs}>` + opts.map((v) =>
      `<label class="radio"><input type="radio" name="${name}" value="${e(v)}"${cur === v ? ' checked' : ''}> ${e(v)}</label>`).join('') + `</div>`;
  const txt = (name, cur = '', type = 'text', ph = '') =>
    `<input type="${type}" name="${name}" value="${e(cur)}" placeholder="${e(ph)}">`;

  // ── repeatable rows (rendered as index 0; JS clones for more) ────────────────
  const eduRow = `<div class="rrow">
      <label>School / college / university name</label>${txt('education[0][school]')}
      <label>Program / field name</label>${txt('education[0][program]')}
      <label>City and country of study</label>${txt('education[0][location]')}
      <div class="two"><div><label>Start (MM/YYYY)</label>${txt('education[0][start]', '', 'text', 'MM/YYYY')}</div>
        <div><label>End (MM/YYYY)</label>${txt('education[0][end]', '', 'text', 'MM/YYYY')}</div></div>
      <label>Completed?</label>${sel('education[0][completed]', PC_COMPLETED, '')}
    </div>`;
  const jobRow = `<div class="rrow">
      <label>Job title</label>${txt('employment[0][title]')}
      <label>Company name</label>${txt('employment[0][company]')}
      <label>Country of employment</label>${txt('employment[0][country]')}
      <div class="two"><div><label>Start (MM/YYYY)</label>${txt('employment[0][start]', '', 'text', 'MM/YYYY')}</div>
        <div><label>End (MM/YYYY)</label>${txt('employment[0][end]', '', 'text', 'MM/YYYY')}</div></div>
      <div class="two"><div><label>Full-time / part-time</label>${sel('employment[0][type]', PC_FT_PT, '')}</div>
        <div><label>Approx. hours / week</label>${txt('employment[0][hours]', '', 'number')}</div></div>
      <label>Briefly describe your main duties <span class="opt">(plain words — helps us find your NOC code)</span></label>
      <textarea name="employment[0][duties]" rows="2"></textarea>
    </div>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pre-Consultation — TDOT Immigration</title><style>
    body{background:${BRAND.lightBg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;color:${BRAND.textOnLight}}
    .container{max-width:680px;margin:0 auto;padding:32px 20px}
    .header{background:${BRAND.darkPanel};color:${BRAND.textOnDark};padding:26px;border-radius:12px 12px 0 0;text-align:center}
    .intro{background:${BRAND.lightCard};padding:18px 28px;border-bottom:1px solid ${BRAND.border};font-size:13.5px;color:${BRAND.mutedOnLight}}
    .card{background:${BRAND.lightCard};padding:24px 28px;border-radius:0 0 12px 12px;box-shadow:0 4px 12px rgba(0,0,0,0.08)}
    .section{border:1px solid ${BRAND.border};border-radius:10px;padding:18px 20px;margin-top:18px}
    .section h2{margin:0 0 4px;font-size:16px;color:${BRAND.darkPanel}}
    .section .hint{margin:0 0 6px;font-size:13px;color:${BRAND.mutedOnLight}}
    label{display:block;font-weight:600;margin:14px 0 6px;font-size:14px}
    label .opt{font-weight:400;color:${BRAND.mutedOnLight}}
    input,select,textarea{width:100%;padding:11px;border:1px solid ${BRAND.border};border-radius:8px;font-size:15px;box-sizing:border-box;background:#fff}
    .radios{display:flex;gap:18px;flex-wrap:wrap}
    .radio{display:inline-flex;align-items:center;font-weight:400;margin:4px 0}
    .radio input{width:auto;margin-right:7px}
    .two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .cond{display:none;margin-top:4px;padding-left:14px;border-left:3px solid ${BRAND.border}}
    .cond.show{display:block}
    .rrow{border:1px dashed ${BRAND.border};border-radius:8px;padding:12px 14px;margin-top:12px;position:relative}
    .rrow .rm{position:absolute;top:8px;right:10px;width:auto;background:none;border:none;color:${BRAND.mutedOnLight};font-size:18px;cursor:pointer;padding:0;margin:0}
    .addbtn{background:none;color:${BRAND.primary};border:1px dashed ${BRAND.primary};padding:9px;margin-top:12px;font-size:14px;font-weight:600}
    .prefill{font-size:11.5px;color:${BRAND.mutedOnLight};font-weight:400;margin-left:6px}
    button[type=submit]{background:${BRAND.primary};color:#fff;padding:15px;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer;margin-top:24px;width:100%}
    button:disabled{opacity:.75;cursor:not-allowed}
    .spin{display:inline-block;width:15px;height:15px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;vertical-align:-2px;margin-right:8px;animation:spin .8s linear infinite}
    @keyframes spin{to{transform:rotate(360deg)}}
    .disc{font-size:12px;color:${BRAND.mutedOnLight};margin-top:18px;line-height:1.6}
  </style></head><body><div class="container">
    <div class="header">${TDOT_LOGO_LIGHT_HTML}<h1 style="margin:12px 0 4px;font-size:21px">Pre-Consultation Form</h1>
    <p style="margin:0;opacity:.85;font-size:14px">A few details so we can make the most of your consultation.</p></div>
    <div class="intro">Please complete this short form before your consultation so we can understand your situation in advance. Answer only what applies to you. Some answers are pre-filled from your intake — please review and correct anything that has changed.</div>
    <form class="card" method="POST" action="/consult/${lead.id}?t=${tok}">

      <div class="section"><h2>1 · Personal Information</h2>
        <label>Full name</label>${txt('pc_fullName', A('fullName', 'fullName'))}
        <label>Age</label>${txt('pc_age', '', 'number')}
        <label>Complete address</label><textarea name="pc_address" rows="2">${e(A('residentialAddress'))}</textarea>
        <label>Are you currently in Canada?</label>${radio('pc_inCanada', String(lead.insideCanada || '').trim() || A('insideCanada', 'insideCanada'))}
        <div class="cond" id="c-incanada">
          <label>When did you enter Canada?</label>${txt('pc_entryDate', '', 'date')}
          <label>What type of visa / permit did you use to enter Canada?</label>${sel('pc_entryVisa', PC_ENTRY_VISA, '')}
        </div>
        <label>What is your current status in Canada?</label>${sel('pc_currentStatus', CURRENT_STATUS, A('currentStatus', 'currentStatus'))}
        <label>If you have a current permit / visa, when does it expire?</label>${txt('pc_permitExpiry', A('statusExpiry', 'statusExpiry'), 'date')}
        <label>Marital status</label>${sel('pc_marital', PC_MARITAL, '')}
        <label>Do you have children?</label>${radio('pc_hasChildren', hasChildrenDefault)}
        <div class="cond" id="c-children"><label>If yes, how many?</label>${txt('pc_childrenCount', childCount, 'number')}</div>
        <label>Do you have any relatives in Canada who are PR or Canadian citizens?</label>${radio('pc_relatives', '')}
        <div class="cond" id="c-relatives"><label>If yes, please mention your relationship</label>${sel('pc_relativeRel', PC_RELATIVE_REL, '')}</div>
      </div>

      <div class="section"><h2>2 · Education Information</h2>
        <label>What is your highest completed education after Grade 10?</label>${sel('pc_highestEducation', PC_HIGHEST_EDU, '')}
        <p class="hint" style="margin-top:14px">Please provide details of your education after Grade 10 and onwards:</p>
        <div id="edu-list">${eduRow}</div>
        <button type="button" class="addbtn" data-add="edu-list">+ Add another education</button>
      </div>

      <div class="section"><h2>3 · Employment Information</h2>
        <label>Do you have paid work experience in TEER 0, 1, 2, or 3 in the last 5 years?</label>${radio('pc_teer', '', PC_YNNS)}
        <div class="cond" id="c-teer">
          <p class="hint" style="margin-top:8px">Please provide details of your TEER 0–3 jobs in the last 5 years:</p>
          <div id="job-list">${jobRow}</div>
          <button type="button" class="addbtn" data-add="job-list">+ Add another job</button>
        </div>
        <label>If you are looking for PNP options — did your employer earn more than $1 million in the past year?</label>${sel('pc_employerRevenue', PC_YNNA, '')}
      </div>

      <div class="section"><h2>4 · Language Proficiency</h2>
        <label>Do you have an English language test result?</label>${sel('pc_englishTest', PC_TEST_RESULT, '', 'id="pc_englishTest"')}
        <div class="cond" id="c-english">
          <label>Which test?</label>${sel('pc_englishTestType', PC_ENG_TEST, '')}
          <label>Your English scores, if available</label>
          <div class="two"><div>${txt('pc_engListening', '', 'text', 'Listening')}</div><div>${txt('pc_engReading', '', 'text', 'Reading')}</div></div>
          <div class="two" style="margin-top:10px"><div>${txt('pc_engWriting', '', 'text', 'Writing')}</div><div>${txt('pc_engSpeaking', '', 'text', 'Speaking')}</div></div>
        </div>
        <label>Do you have a French language test result?</label>${sel('pc_frenchTest', PC_TEST_RESULT, '', 'id="pc_frenchTest"')}
        <div class="cond" id="c-french">
          <label>Your French scores, if available</label>
          <div class="two"><div>${txt('pc_frListening', '', 'text', 'Listening')}</div><div>${txt('pc_frReading', '', 'text', 'Reading')}</div></div>
          <div class="two" style="margin-top:10px"><div>${txt('pc_frWriting', '', 'text', 'Writing')}</div><div>${txt('pc_frSpeaking', '', 'text', 'Speaking')}</div></div>
        </div>
      </div>

      <div class="section"><h2>5 · Spouse / Common-law Partner / Adult Child</h2>
        <label>Do you have a spouse or common-law partner?</label>${radio('pc_hasSpouse', A('hasSpouse', 'hasSpouse'))}
        <div class="cond" id="c-spouse"><label>Should their profile also be considered during the consultation?</label>${radio('pc_spouseConsider', '', PC_YNNS)}</div>
        <label>Do you have any child over 18 years of age who should be considered?</label>${radio('pc_adultChild', '')}
        <p class="hint" style="margin-top:14px">Note: if your spouse/partner or a child over 18 needs to be assessed, they may also be asked to complete this form.</p>
      </div>

      <div class="section"><h2>6 · Final Question</h2>
        <label>Is there anything important you want the consultant to know before the consultation? <span class="opt">(optional)</span></label>
        <textarea name="pc_finalNote" rows="3"></textarea>
      </div>

      <p class="disc">This form is only for consultation preparation. Final eligibility and legal advice can only be provided after reviewing complete information and documents.</p>
      <button type="submit" id="pcBtn">Submit</button>
    </form></div>
  <script>
    (function(){
      function radioVal(name){ var r=document.querySelector('input[name="'+name+'"]:checked'); return r?r.value:''; }
      function show(id,on){ var el=document.getElementById(id); if(el) el.classList[on?'add':'remove']('show'); }
      function onChange(name,fn){ Array.prototype.forEach.call(document.querySelectorAll('[name="'+name+'"]'),function(el){ el.addEventListener('change',fn); }); fn(); }

      onChange('pc_inCanada', function(){ show('c-incanada', radioVal('pc_inCanada')==='Yes'); });
      onChange('pc_hasChildren', function(){ show('c-children', radioVal('pc_hasChildren')==='Yes'); });
      onChange('pc_relatives', function(){ show('c-relatives', radioVal('pc_relatives')==='Yes'); });
      onChange('pc_teer', function(){ show('c-teer', radioVal('pc_teer')==='Yes'); });
      onChange('pc_hasSpouse', function(){ show('c-spouse', radioVal('pc_hasSpouse')==='Yes'); });
      var et=document.getElementById('pc_englishTest'); et.addEventListener('change',function(){ show('c-english', et.value==='Yes'); }); show('c-english', et.value==='Yes');
      var ft=document.getElementById('pc_frenchTest'); ft.addEventListener('change',function(){ show('c-french', ft.value==='Yes'); }); show('c-french', ft.value==='Yes');

      // Repeatable rows: clone the first .rrow, bump the [index], clear values.
      Array.prototype.forEach.call(document.querySelectorAll('.addbtn'), function(btn){
        btn.addEventListener('click', function(){
          var list=document.getElementById(btn.getAttribute('data-add'));
          var rows=list.querySelectorAll('.rrow');
          var idx=rows.length;
          var clone=rows[0].cloneNode(true);
          Array.prototype.forEach.call(clone.querySelectorAll('input,select,textarea'), function(f){
            if(f.name) f.name=f.name.replace(/\\[\\d+\\]/, '['+idx+']');
            if(f.tagName==='SELECT') f.selectedIndex=0; else f.value='';
          });
          if(!clone.querySelector('.rm')){
            var x=document.createElement('button'); x.type='button'; x.className='rm'; x.innerHTML='&times;';
            x.onclick=function(){ clone.remove(); }; clone.appendChild(x);
          }
          list.appendChild(clone);
        });
      });

      var form=document.querySelector('form'), btn=document.getElementById('pcBtn');
      form.addEventListener('submit', function(){ btn.disabled=true; btn.innerHTML='<span class="spin"></span>Saving your answers…'; });
      window.addEventListener('pageshow', function(){ if(btn.disabled){ btn.disabled=false; btn.innerHTML='Submit'; } });
    })();
  </script></body></html>`;
}

/**
 * Save pre-consult answers:
 *   1. Complete Monday update on the lead (core op) + status = Yes.
 *   2. Raw answers archived as pre-consult-submission.json in the client's
 *      OneDrive Intake folder (next to intake-submission.json).
 *   3. A FULL-DOSSIER PDF — every intake answer (from the archive + lead
 *      columns) plus every pre-consult answer, in sections — saved to the
 *      same folder, staff link in the "Pre-Consult PDF" column.
 * OneDrive steps are best-effort; a Graph outage never loses the answers.
 */
async function savePreConsultData(leadId, formData) {
  const lead = await leadService.getLead(leadId);
  const e = escapeHtml;
  const { serviceToFBlock } = require('./intakeFormService');
  const fBlock = serviceToFBlock(lead?.serviceRequired || '');
  const qa = buildPreConsultQA(lead || {}, formData, fBlock);

  // 1. Formatted Monday update (the staff-visible record of THIS submission).
  const body = ['📝 <b>Pre-Consultation Form submitted</b><br>']
    .concat(qa.map(([q, a]) => `<b>${e(q)}:</b> ${e(a || '—')}`))
    .join('<br>');
  await mondayApi.query(
    `mutation($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
    { itemId: String(leadId), body }
  );
  await leadService.updateLead(leadId, { preConsultSubmitted: 'Yes' });
  console.log(`[Consult] Pre-consult saved for lead ${leadId}`);

  // 2+3. OneDrive: raw JSON archive + full-dossier PDF + board link (best-effort).
  try {
    const oneDrive = require('./oneDriveService');
    // Case folder once the case exists — a retained client re-opening their
    // pre-consult link must not re-create the old "LEAD-…" folder (point 12).
    // The WHOLE lead: writeRef's last resort asks the folder its own name via
    // lead.oneDriveFolderId, so a hand-built subset would disable that recovery.
    const ref = await require('../utils/clientFolderRefs').writeRef({
      ...(lead || {}), id: leadId, fullName: lead?.fullName || 'Client',
    });
    const put = (filename, buffer, mimeType) => oneDrive.uploadFile({
      ...ref, category: 'Intake', filename, buffer, mimeType,
    });
    await put('pre-consult-submission.json',
      Buffer.from(JSON.stringify({ submittedAt: new Date().toISOString(), leadId, answers: { ...formData } }, null, 2)),
      'application/json');

    const archive = await loadIntakeArchive({ ...lead, id: leadId }) || {};
    const sections = buildDossierSections(lead || { id: leadId }, archive, formData, fBlock);
    const pdf = await buildPreConsultPdf(lead || { id: leadId }, sections);
    const { url } = await oneDrive.uploadFileAndLink({
      ...ref, category: 'Intake',
      filename: 'pre-consultation-summary.pdf', buffer: pdf, mimeType: 'application/pdf',
    });
    await leadService.updateLead(leadId, { preConsultPdf: { url, text: 'Pre-Consult PDF' } });
    console.log(`[Consult] Pre-consult JSON + dossier PDF saved + linked for lead ${leadId}`);
  } catch (err) {
    console.warn(`[Consult] Pre-consult OneDrive save failed for ${leadId} (answers safe in Monday update): ${err.message}`);
  }
}

// ── Helpers for the new eligibility fields (repeatable rows + language) ───────
/** Normalise a repeatable field (qs gives an array or an index-keyed object) to non-empty rows. */
function pcRows(x) {
  if (!x) return [];
  const arr = Array.isArray(x) ? x : Object.values(x);
  return arr.filter((r) => r && typeof r === 'object' && Object.values(r).some((v) => String(v || '').trim()));
}
function pcEduLine(r) {
  const span = (r.start || r.end) ? `${r.start || '?'}–${r.end || '?'}` : '';
  return [r.program, r.school, r.location, span, r.completed].map((v) => String(v || '').trim()).filter(Boolean).join(' · ');
}
function pcJobLine(r) {
  const span = (r.start || r.end) ? `${r.start || '?'}–${r.end || '?'}` : '';
  const hrs = String(r.hours || '').trim() ? `${r.hours}h/wk` : '';
  return [r.title, r.company, r.country, span, r.type, hrs, r.duties].map((v) => String(v || '').trim()).filter(Boolean).join(' · ');
}
function pcLangLine(l, rd, w, s) {
  const parts = [l, rd, w, s].map((v) => String(v || '').trim());
  return parts.some(Boolean) ? parts.map((v) => v || '—').join(' / ') : '';
}

/** Ordered [question, answer] pairs of the PRE-CONSULT answers (Monday update). */
function buildPreConsultQA(lead, f) {
  const qa = [];
  const add = (q, a) => { if (String(a || '').trim()) qa.push([q, String(a).trim()]); };
  add('Client', lead.fullName);
  add('Email', lead.email);
  add('Consultation slot (Toronto)', lead.bookedSlot);

  add('Age', f.pc_age);
  add('Currently in Canada', f.pc_inCanada);
  add('Entered Canada on', f.pc_entryDate);
  add('Entry visa / permit', f.pc_entryVisa);
  add('Current status', f.pc_currentStatus);
  add('Permit / visa expiry', f.pc_permitExpiry);
  add('Marital status', f.pc_marital);
  add('Children', f.pc_hasChildren === 'Yes' ? (f.pc_childrenCount || 'Yes') : f.pc_hasChildren);
  add('Relatives in Canada (PR/citizen)', f.pc_relatives === 'Yes' ? (f.pc_relativeRel || 'Yes') : f.pc_relatives);

  add('Highest education', f.pc_highestEducation);
  pcRows(f.education).forEach((r, i) => add(`Education ${i + 1}`, pcEduLine(r)));

  add('Paid TEER 0–3 work (last 5y)', f.pc_teer);
  pcRows(f.employment).forEach((r, i) => add(`Job ${i + 1}`, pcJobLine(r)));
  add('Employer earned > $1M (PNP)', f.pc_employerRevenue);

  add('English test', f.pc_englishTest);
  add('English test type', f.pc_englishTestType);
  add('English scores (L/R/W/S)', pcLangLine(f.pc_engListening, f.pc_engReading, f.pc_engWriting, f.pc_engSpeaking));
  add('French test', f.pc_frenchTest);
  add('French scores (L/R/W/S)', pcLangLine(f.pc_frListening, f.pc_frReading, f.pc_frWriting, f.pc_frSpeaking));

  add('Spouse / common-law partner', f.pc_hasSpouse);
  add('Consider spouse profile', f.pc_spouseConsider);
  add('Adult child (18+) to consider', f.pc_adultChild);

  add('Anything else for the consultant', f.pc_finalNote);
  return qa;
}

/**
 * The COMPLETE dossier: every intake answer (archive-first, lead columns as
 * fallback) + every pre-consult answer, grouped into titled sections.
 * @returns {Array<{ title: string, rows: Array<[string, string]> }>}
 */
function buildDossierSections(lead, a, f, fBlock) {
  const sections = [];
  const sec = (title) => { const s = { title, rows: [] }; sections.push(s); return (q, v) => { if (String(v || '').trim()) s.rows.push([q, String(v).trim()]); }; };
  const pick = (k) => a[k] || lead[k] || '';

  let add = sec('Client & Contact');
  add('Full legal name', pick('fullName') || lead.name);
  add('Email', pick('email'));
  add('Phone', pick('phone'));
  add('Residential address', pick('residentialAddress'));
  // The lead's columns first: staff can correct where the client is on the lead page (it sets the HST).
  add('Inside Canada', String(lead.insideCanada || '').trim() || pick('insideCanada'));
  add('Country', String(lead.country || '').trim() || (pick('insideCanada') === 'Yes' ? 'Canada' : a.currentCountry));

  add = sec('Inquiry (from intake form)');
  add('Relationship with TDOT', pick('relationshipWithTdot'));
  add('Existing file type', pick('existingFileType'));
  add('Service required', pick('serviceRequired') || lead.caseTypeInterest);
  add('Inquiry / goal', pick('situationDescription'));
  add('Wants to', pick('whatDoYouWant'));
  add('How they heard of TDOT', pick('howHeard'));
  add('Referred by', pick('referredBy'));

  add = sec('Family Members (from intake form)');
  add('Spouse/common-law partner', pick('hasSpouse'));
  add('Spouse accompanying', pick('spouseAccompanying'));
  add('Dependent children', pick('childrenCount'));
  add('Children accompanying', pick('childrenAccompanying'));

  add = sec('Immigration Status (from intake form)');
  add('Current status', pick('currentStatus'));
  add('Status expiry', pick('statusExpiry'));
  add('Recent extension/status application', a.recentExtension);
  add('Extension details', a.recentExtensionDetails);

  add = sec('Urgency Screening (from intake form)');
  add('Urgent deadline', pick('urgentDeadline') === 'Yes' || lead.deadlineDate
    ? `${pick('deadlineDate')} (${pick('deadlineReason')})` : pick('urgentDeadline') || 'No');
  add('Removal/enforcement order', pick('removalOrder'));
  add('CBSA/IRCC letter', pick('enforcementLetter'));
  add('Enforcement details', a.enforcementDetails);
  add('Restoration period', pick('restorationPeriod'));
  add('Restoration deadline', pick('restorationDeadline'));
  add('Recent refusal', pick('recentRefusal') === 'Yes' ? `${pick('refusalType')} (${pick('refusalDate')})` : pick('recentRefusal'));

  if (fBlock) {
    add = sec(`Service-Specific Answers (intake, ${fBlock})`);
    const F_LABELS = {
      hasProfile: 'Has a valid Express Entry profile', crsScore: 'CRS score', hasIta: 'Has received an ITA',
      itaDeadline: 'ITA deadline', program: 'Program or draw', hasNomination: 'Has NOI/nomination',
      province: 'Province', employerSupport: 'Applying with employer support', permitType: 'Work permit held',
      prSubmitted: 'PR submitted / AOR received', employerDocs: 'Has employer documents', intake: 'Target intake',
      admission: 'Admission received', need: 'What they need', deadline: 'Deadline', purpose: 'Purpose',
      priorRefusal: 'Had a refusal before', whoSponsors: 'Who is sponsoring whom', sponsorStatus: 'Sponsor status',
      applicantLocation: 'Applicant location', concerns: 'Refusal/marriage-history concerns',
      prDate: 'Became PR on', role: 'Employer or employee', jobTitle: 'Job title',
      refusalType: 'What was refused', refusalDate: 'Refusal date',
    };
    const pretty = (k) => F_LABELS[k] || (k.charAt(0).toUpperCase() + k.slice(1).replace(/([A-Z])/g, ' $1').toLowerCase());
    for (const [key, val] of Object.entries(a)) {
      if (key.startsWith(fBlock.toLowerCase() + '_') && String(val || '').trim()) {
        add(pretty(key.replace(/^f\d+_/, '')), val);
      }
    }
  }

  add = sec('Pre-Consultation — Personal');
  add('Age', f.pc_age);
  add('Currently in Canada', f.pc_inCanada);
  add('Entered Canada on', f.pc_entryDate);
  add('Entry visa / permit', f.pc_entryVisa);
  add('Current status (confirmed)', f.pc_currentStatus);
  add('Permit / visa expiry', f.pc_permitExpiry);
  add('Marital status', f.pc_marital);
  add('Children', f.pc_hasChildren === 'Yes' ? (f.pc_childrenCount || 'Yes') : f.pc_hasChildren);
  add('Relatives in Canada (PR/citizen)', f.pc_relatives === 'Yes' ? (f.pc_relativeRel || 'Yes') : f.pc_relatives);

  add = sec('Pre-Consultation — Education');
  add('Highest education', f.pc_highestEducation);
  pcRows(f.education).forEach((r, i) => add(`Education ${i + 1}`, pcEduLine(r)));

  add = sec('Pre-Consultation — Employment');
  add('Paid TEER 0–3 work (last 5y)', f.pc_teer);
  pcRows(f.employment).forEach((r, i) => add(`Job ${i + 1}`, pcJobLine(r)));
  add('Employer earned > $1M (PNP)', f.pc_employerRevenue);

  add = sec('Pre-Consultation — Language');
  add('English test', f.pc_englishTest);
  add('English test type', f.pc_englishTestType);
  add('English scores (L/R/W/S)', pcLangLine(f.pc_engListening, f.pc_engReading, f.pc_engWriting, f.pc_engSpeaking));
  add('French test', f.pc_frenchTest);
  add('French scores (L/R/W/S)', pcLangLine(f.pc_frListening, f.pc_frReading, f.pc_frWriting, f.pc_frSpeaking));

  add = sec('Pre-Consultation — Family for assessment');
  add('Spouse / common-law partner', f.pc_hasSpouse);
  add('Consider spouse profile', f.pc_spouseConsider);
  add('Adult child (18+) to consider', f.pc_adultChild);

  add = sec('Pre-Consultation — Notes');
  add('Anything else for the consultant', f.pc_finalNote);

  add = sec('Booking & Triage');
  add('Consultation slot (Toronto)', lead.bookedSlot);
  add('Priority (rules engine)', lead.priority);
  add('Priority reasons', lead.priorityReasons);
  add('Consents given at', pick('consentsAt') || (a.consents && a.consents.at));

  return sections.filter((s) => s.rows.length);
}

/**
 * Branded full-dossier PDF styled like the FORM itself: section header bars,
 * each question as a label with the answer rendered inside a bordered field
 * box (like a filled-in input) — easy to scan, clean page breaks.
 */
function buildPreConsultPdf(lead, sections) {
  // The pdfkit document whose text can always be broken: one long answer with no
  // place to end a line froze the whole app while this PDF was built (see PdfDoc).
  const PDFDocument = require('./questionnairePdfService').PdfDoc;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'LETTER' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const navy = BRAND.darkPanel, red = BRAND.primary, muted = BRAND.mutedOnLight;
    const X = 50, W = 512;          // content box
    const PAD = 8;                  // field box padding
    const BOTTOM = 742;             // page break threshold

    const ensureRoom = (needed) => { if (doc.y + needed > BOTTOM) doc.addPage(); };

    // Document header (mirrors the form's dark header card)
    doc.roundedRect(X, 50, W, 64, 8).fill(navy);
    doc.fillColor('#FFFFFF').fontSize(17).text('TDOT Immigration', X + 18, 62);
    doc.fillColor('#E8E2D8').fontSize(11).text('Client Dossier — Intake & Pre-Consultation Form', X + 18, 84);
    doc.fillColor(muted).fontSize(8.5)
       .text(`Lead ${lead.id || ''} · generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, X, 122, { width: W, align: 'right' });
    doc.y = 138;

    let sectionNo = 0;
    for (const section of sections) {
      sectionNo++;
      ensureRoom(70); // section bar + at least one field

      // Section header bar (like the form's numbered section titles)
      doc.moveDown(0.6);
      const barY = doc.y;
      doc.roundedRect(X, barY, W, 24, 5).fill('#EFEAE2');
      doc.fillColor(red).fontSize(11.5).text(`${sectionNo} · ${section.title}`, X + 12, barY + 6, { width: W - 24 });
      doc.y = barY + 32;

      // Compact layout: short answers pack 2-3 per row; long text gets full width.
      const cls = ([q, a]) => {
        if (String(a).length <= 18 && String(q).length <= 30) return 3;  // third-width ok
        if (String(a).length <= 42 && String(q).length <= 46) return 2;  // half-width ok
        return 1;                                                        // full width
      };
      const rows = section.rows.slice();
      let i = 0;
      while (i < rows.length) {
        let group;
        if (cls(rows[i]) === 3 && i + 2 < rows.length && cls(rows[i + 1]) === 3 && cls(rows[i + 2]) === 3) {
          group = rows.slice(i, i + 3);
        } else if (cls(rows[i]) >= 2 && i + 1 < rows.length && cls(rows[i + 1]) >= 2) {
          group = rows.slice(i, i + 2);
        } else {
          group = [rows[i]];
        }
        i += group.length;

        const n = group.length, GAP = 10;
        const colW = (W - GAP * (n - 1)) / n;
        // Uniform heights across the row: tallest label + tallest answer win.
        doc.fontSize(9.5);
        const labelH = Math.max(...group.map(([q]) => doc.heightOfString(q, { width: colW })));
        doc.fontSize(10);
        const textH = Math.max(...group.map(([, a]) => doc.heightOfString(String(a), { width: colW - 2 * PAD })));
        const boxH = textH + 2 * PAD;
        ensureRoom(labelH + boxH + 13);

        const rowY = doc.y;
        group.forEach(([q, a], idx) => {
          const cx = X + idx * (colW + GAP);
          doc.fillColor(navy).fontSize(9.5).text(q, cx, rowY, { width: colW });
          const boxY = rowY + labelH + 3;
          doc.roundedRect(cx, boxY, colW, boxH, 5).fillAndStroke('#FFFFFF', '#D9D2C7');
          doc.fillColor('#1A1A1A').fontSize(10).text(String(a), cx + PAD, boxY + PAD, { width: colW - 2 * PAD });
        });
        doc.y = rowY + labelH + 3 + boxH + 10;
      }
      doc.y += 2;
    }

    doc.moveDown(1);
    ensureRoom(20);
    doc.fontSize(8.5).fillColor(muted)
       .text('Prepared automatically from the client\'s intake and pre-consultation submissions.', X, doc.y, { width: W, align: 'center' });
    doc.end();
  });
}

// ─── Reminders (crons) ───────────────────────────────────────────────────────

/** Convert "YYYY-MM-DD HH:MM" Toronto wall time → UTC ms (DST-aware). */
function torontoSlotToUTC(slotStr) {
  const [d, t] = String(slotStr).split(' ');
  if (!d || !t) return NaN;
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  const utcGuess = Date.UTC(y, mo - 1, da, h, mi);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(new Date(utcGuess));
  const m = {}; for (const p of parts) m[p.type] = p.value;
  const asUTC = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour % 24, +m.minute);
  return utcGuess - (asUTC - utcGuess);
}

/**
 * Every Booked lead, for the client reminders and the form chase — ALL pages
 * (the one paged reader, leadService.readBookedLeadItems; it read only the first
 * 200 before, 123 Booked on 2026-11-09). A direct consultation (staff added it by
 * hand, booked in Square) carries its markers here, and the reminders skip it
 * unless staff said it is NOT in Square — fail closed (utils/directConsult). The
 * marker column id may be empty (not made yet): the consultOption marker still reads.
 */
async function getBookedLeads() {
  const C = require('../data/newLeadsBoard.json').columns;
  const dc = require('../utils/directConsult');
  const items = await leadService.readBookedLeadItems({
    columnIds: [C.bookedSlot, C.preConsultSubmitted, C.consultPayment, C.consultOption, dc.columnId()],
    updates: true,
  });
  return items.map((it) => {
    const cv = {}; (it.column_values || []).forEach((c) => { cv[c.id] = c.text || ''; });
    const marks = { directConsult: dc.columnId() ? (cv[dc.columnId()] || '') : '', consultOption: cv[C.consultOption] || '' };
    return { id: it.id, name: it.name, bookedSlot: cv[C.bookedSlot], preConsult: cv[C.preConsultSubmitted],
             // staff chose NOT to send the package when recording the fee (2026-10-16) — no form chase either
             packageSkipped: (require('./consultPaymentService').parseConsultPayment({ consultPayment: cv[C.consultPayment] }) || {}).package === 'skip',
             // a direct consultation booked in Square: Square reminds the client, not the app
             clientReminders: dc.clientRemindersAllowed(marks),
             updates: (it.updates || []).map((u) => u.body || '') };
  });
}

/**
 * Was the client already told this consultation is cancelled? True when a note on the lead carries the
 * cancel-email marker or the "cancelled by the app" marker for THIS booked time (consultAutoCancelRules).
 * Covers a cancel whose email went out while the status write failed and the lead still reads Booked.
 * A cancel that only started tells the client nothing, so it does not stop a reminder. No extra read:
 * the notes come with the Booked-leads list.
 */
function toldCancelled(L) {
  const told = require('./consultAutoCancelRules').clientToldCancelled;
  return (L.updates || []).some((b) => told(b, L.bookedSlot));
}

/**
 * The 24-hour reminder and the automatic cancel (2026-12-14). A client who got the "not ready" warning is
 * cancelled 24 hours before if still not ready — so "Reminder: your consultation" must not go out minutes
 * before "your consultation was cancelled". Only while the automatic cancel is really ON (switch on, texts
 * approved, column made, Direct consultation on): off or a test run → false, and its file is not loaded.
 */
function autoCancelActing() {
  try {
    if (!require('../../config/features').consultAutoCancelOn()) return false;
    return require('./consultAutoCancelService').effectiveMode().mode === 'on';
  } catch (_) { return false; }
}
/** Does a note on the lead say the "not ready" warning WAS SENT for this booked time? (the notes come with the list) */
function warnedNotReady(L) {
  const rules = require('./consultAutoCancelRules');
  if (!rules.SLOT_RE.test(String(L.bookedSlot || '').trim())) return false;
  const mark = rules.WARN_SENT_MARK(L.bookedSlot);
  return (L.updates || []).some((b) => String(b || '').replace(/<[^>]*>/g, '').includes(mark));
}

async function sendReminderWindow(label, minH, maxH, markerTag) {
  const leads = await getBookedLeads();
  const now = Date.now();
  let sent = 0;
  // The hold-back below is for the 24-hour reminder only, and only while the automatic cancel acts.
  const holding = label === '24h' && autoCancelActing();
  for (const L of leads) {
    if (!L.clientReminders) continue;   // a direct consultation booked in Square (fail closed)
    if (toldCancelled(L)) continue;     // the client was already emailed "cancelled" for this time (the status may still say Booked)
    const ts = torontoSlotToUTC(L.bookedSlot);
    if (isNaN(ts)) continue;
    const hoursOut = (ts - now) / 3600000;
    // A warned client's reminder may have been held back at the hourly run just before the cancel was decided:
    // their window reaches one hour further down (22 hours), so the reminder still goes at the next hourly run.
    const warned = holding && warnedNotReady(L);
    if (hoursOut < (warned ? minH - 1 : minH) || hoursOut >= maxH) continue;
    if (L.updates.some((b) => b.includes(markerTag))) continue; // dedup via updates feed
    try {
      const lead = await leadService.getLead(L.id);
      if (String(lead.bookingStatus || '').trim() === 'Cancelled') continue;   // cancelled since the list was read: no reminder
      // Held back, never lost: warned, still not ready, and the cancel has not been decided yet (it is decided
      // within 20 minutes of the 24-hour mark). No marker is posted, so the next hourly run looks again.
      if (warned && require('../utils/consultReady').consultReady(lead) !== 'ready'
        && now < ts - 24 * 3600000 + require('./consultAutoCancelRules').REMINDER_HOLD_MS) continue;
      if (lead.email) {
        // In-person → the office address; phone → we'll-call-you; virtual → the
        // join URL (Zoom/Teams). Older virtual bookings without a stored
        // meetingLink just omit the line.
        const whereLine = lead.meetingType === 'In-person'
          ? `<p><b>Where:</b> In person at our office<br>${escapeHtml(OFFICE_ADDRESS)}</p>`
          : lead.meetingType === 'Phone Call'
          ? `<p><b>How:</b> Phone consultation — we will call you at <b>${escapeHtml((lead.phone || '').trim() || 'the phone number on file')}</b>.</p>`
          : (lead.meetingLink ? `<p><b>Join link:</b> <a href="${escapeHtml(lead.meetingLink)}">${escapeHtml(lead.meetingLink)}</a></p>` : '');
        await microsoftMail.sendEmail({
          to: lead.email,
          subject: `Reminder: your TDOT consultation (${L.bookedSlot} Toronto)`,
          html: `<p>Hi ${escapeHtml((lead.name || 'there').split(' ')[0])}, this is a reminder of your consultation on <b>${escapeHtml(L.bookedSlot)}</b> (Toronto time).</p>${whereLine}${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' })}`,
          replyTo: require('../utils/clientContact').CLIENT_REPLY_TO,
          tag: { leadId: lead.id, kind: 'consult-reminder' },
        });
      }
      await mondayApi.query(`mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
        { itemId: String(L.id), body: markerTag });
      sent++;
    } catch (err) { console.warn(`[Consult] ${label} reminder failed for ${L.id}: ${err.message}`); }
  }
  if (sent) console.log(`[Consult] Sent ${sent} ${label} reminder(s)`);
}

const send24hReminders      = () => sendReminderWindow('24h', 23, 25, '⏰ 24h reminder sent');
const send1hReminders       = () => sendReminderWindow('1h', 0.5, 1.5, '⏰ 1h reminder sent');
async function sendPreConsultReminders() {
  const leads = await getBookedLeads();
  const now = Date.now();
  let sent = 0;
  for (const L of leads) {
    if (L.preConsult === 'Yes' || L.packageSkipped || !L.clientReminders) continue;
    if (toldCancelled(L)) continue;     // the client was already emailed "cancelled" for this time
    const ts = torontoSlotToUTC(L.bookedSlot);
    const hoursOut = (ts - now) / 3600000;
    if (hoursOut < 1 || hoursOut >= 24) continue;
    if (L.updates.some((b) => b.includes('📋 pre-consult chase sent'))) continue;
    try {
      const lead = await leadService.getLead(L.id);
      if (String(lead.bookingStatus || '').trim() === 'Cancelled') continue;   // cancelled since the list was read: no chase
      // No link code (a lead added straight in Monday): make one, or skip — never a dead link.
      const tok = String(lead.leadToken || '').trim() || await require('./leadTokenService').ensureToken(L.id).catch(() => '');
      if (!tok) { console.warn(`[Consult] pre-consult chase skipped for ${L.id}: no link code could be made`); continue; }
      const preUrl = `${RENDER_URL}/consult/${lead.id}?t=${encodeURIComponent(tok)}`;
      if (lead.email) await microsoftMail.sendEmail({ to: lead.email, subject: 'Please complete your pre-consultation form',
        html: `<p>Hi ${escapeHtml((lead.name || 'there').split(' ')[0])}, please complete your pre-consultation form before your call:</p><p><a href="${preUrl}">${preUrl}</a></p>${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' })}`,
        replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId: lead.id, kind: 'preconsult-chase' } });
      await mondayApi.query(`mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
        { itemId: String(L.id), body: '📋 pre-consult chase sent' });
      sent++;
    } catch (err) { console.warn(`[Consult] pre-consult chase failed for ${L.id}: ${err.message}`); }
  }
  if (sent) console.log(`[Consult] Sent ${sent} pre-consult chase(s)`);
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = {
  onSlotConfirmed, createZoomMeeting, getZoomAccessToken, parseConsultOption,
  buildPreConsultFormHtml, savePreConsultData, resendConsultationLinks, sendConsultationPackage,
  autoSendConsultationPackage, consultPackageAutoSendEnabled, sweepConsultPackages,
  packageOnRecordEnabled, packageApplicable, packageAlreadySent, recordedPackageWanted, hasBookedTime,
  waitRecordSave, withRecordSave, RETIRE_WHY, PACKAGE_STALE_MS,
  _resetSentMemory: () => _packageSentAt.clear(),   // test seam
  send24hReminders, send1hReminders, sendPreConsultReminders,
  getBookedLeads,   // the reminders' Monday read (tests)
  // exported for tests
  buildPreConsultQA, buildPreConsultPdf, buildDossierSections,
};
