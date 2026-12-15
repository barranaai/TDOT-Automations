'use strict';

/**
 * The first payment request goes out WITH the retainer agreement (Gauri Q18 = A, "intelligently").
 * Plan: ~/.claude/plans/q18-pay-with-agreement-plan.md — Faran's decisions D1–D8 (2026-12-16).
 *
 * THE SWITCH  PAYMENT_REQUEST_AT_SEND = off | on   (unset, or anything else, is off). Read on every call.
 *   off — everything is exactly as it was: the payment email goes out when the client signs.
 *   on  — right after the agreement goes out SUCCESSFULLY (Retain & send, Void & re-issue, the
 *         direct-client Retain & send, the plain-email fallback), the first-milestone e-transfer
 *         email goes out too. The case still opens only once the client has BOTH signed AND paid.
 *
 * THE TEXT GATE  PAY_AT_SEND_TEXT_APPROVED (below) — the new client words (payAtSendTexts.js) need
 *   the owner's yes. They have it: approved by Faran 2026-12-16, all of them as written, so the gate
 *   is open in this version and only the switch decides. The gate itself stays for a future text:
 *   in a version where it is false, "on" behaves exactly like "off" for everyone, and the server
 *   logs once at boot why (logBootOnce) — that line cannot print in this version.
 *
 * What it never does: send to a client whose agreement did not go out (failed, held, refused),
 * whose case was deleted, who is not Retain, who already paid or part-paid. A fee or milestone
 * change alone never emails a client (D2) — only a re-issued agreement carries a corrected payment
 * email. The signing-time send stays as the safety net (signed-only gate in retainerService2).
 */

const T = require('./payAtSendTexts');

/** The owner's approval of the new client texts (payAtSendTexts.js, CLIENT section). Set to true only on their yes. */
const PAY_AT_SEND_TEXT_APPROVED = true;   // approved by Faran 2026-12-16
let _approvedOverride = null;   // tests only (_setTextApprovedForTests)

function switchOn() { return String(process.env.PAYMENT_REQUEST_AT_SEND || '').trim().toLowerCase() === 'on'; }
function textApproved() { return _approvedOverride === null ? PAY_AT_SEND_TEXT_APPROVED : _approvedOverride; }
/** The feature is live: the switch is on AND the client texts are approved. Everything new reads this. */
function enabled() { return switchOn() && textApproved(); }

let _bootLogged = false;
/** One line at boot, only while the switch is on but the texts are not approved (unset switch: not a byte).
 *  The texts are approved since 2026-12-16, so in this version it never prints; kept for a future gated text. */
function logBootOnce() {
  if (_bootLogged) return;
  _bootLogged = true;
  if (switchOn() && !textApproved()) console.log(T.BOOT_NOT_APPROVED);
}

function s(v) { return String(v == null ? '' : v).trim(); }
function dollarsCAD(cents) { return (Math.round(cents) / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' }); }

async function postLeadNote(leadId, body) {
  try {
    await require('./mondayApi').query(`mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`, { i: String(leadId), b: body });
  } catch (err) { console.warn(`[PayAtSend] note failed for lead ${leadId}: ${err.message}`); }
}

/** The first milestone's payment row as stored ({} when none / unreadable). */
function firstRow(lead) {
  return (require('./milestonePaymentService').parsePayments(lead) || {})[0] || {};
}

/**
 * The skip rules of the at-send step, in ONE place: requestFirstAtSend sends nothing for these, and the sign
 * message (firstPaymentPlan) never promises a payment email for them. '' = no skip.
 *   'no-lead' | 'case-deleted' | 'not-retain' | 'signed' (signed: the signing step sends it — the safety net)
 */
function atSendSkip(lead) {
  if (!lead) return 'no-lead';
  if (s(lead.caseDeleted) && !s(lead.clientMasterItemId)) return 'case-deleted';
  if (s(lead.outcome) !== 'Retain') return 'not-retain';
  if (s(lead.retainerSigned)) return 'signed';
  return '';
}

/**
 * What the at-send step will do with the first payment, read off the lead the agreement is sent from —
 * so the sign message only says what is true. Mirrors requestFirstAtSend / sendMilestoneEtransferRequest:
 *   'none'    — no payment email goes (a skip rule, paid, part-paid, no first payment, or the client holds an
 *               emailed request for ANOTHER amount — that is never re-sent without a re-issue)
 *   'send'    — a payment email goes
 *   'replace' — a re-issue: the payment email goes and replaces the one the client holds
 *   'held'    — the client already holds an emailed, unpaid request for this same amount: nothing new goes
 */
function firstPaymentPlan(lead, { reissue = false } = {}) {
  if (atSendSkip(lead) || s(lead.retainerPaid)) return 'none';
  const row = require('./milestonePaymentService').scheduleRows(lead)[0];
  if (!row || !(row.totalCents > 0)) return 'none';
  const ex = firstRow(lead);
  if (ex.status === 'paid' || ex.status === 'partial') return 'none';
  if (ex.status !== 'requested') return 'send';
  if (reissue) return heldRequest(lead) ? 'replace' : 'send';
  if (ex.emailed === false) return s(lead.email) ? 'send' : 'none';
  const held = Number(ex.amountCents);
  return Number.isFinite(held) && Math.round(held) === Math.round(row.totalCents) ? 'held' : 'none';
}

/** Will a first payment email go with this agreement? (send or replace — the same rules as requestFirstAtSend.) */
function willRequestFirst(lead, { reissue = false } = {}) {
  const p = firstPaymentPlan(lead, { reissue });
  return p === 'send' || p === 'replace';
}

/** The client holds a payment email for the first payment that is not paid (a 'requested' row whose email went). */
function heldRequest(lead) {
  const row = firstRow(lead);
  return row.status === 'requested' && row.emailed !== false;
}

/**
 * C1/C2/C3/C9 — the Documenso message for this send (only called while enabled()). reissue: a Void & re-issue —
 * when the client holds an earlier payment email, the message says the new one replaces it (C1r/C2r). When the
 * client already holds the payment email for this amount, it says so (C9) — no "separate email" is promised.
 */
function documensoMessage(lead, signers, { reissue = false } = {}) {
  const plan = firstPaymentPlan(lead, { reissue });
  if (plan === 'none') return T.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL;
  const two = Array.isArray(signers) && signers.length > 1;
  const first = s(lead.fullName).split(/\s+/)[0];
  if (plan === 'held') return two ? T.documensoMessageTwoSignersAlready(first) : T.DOCUMENSO_MESSAGE_ONE_SIGNER_ALREADY;
  if (two) return plan === 'replace' ? T.documensoMessageTwoSignersReissue(first) : T.documensoMessageTwoSigners(first);
  return plan === 'replace' ? T.DOCUMENSO_MESSAGE_ONE_SIGNER_REISSUE : T.DOCUMENSO_MESSAGE_ONE_SIGNER;
}

/**
 * C4/C10 — step 3 of the plain-email agreement while enabled(): the payment email goes with it (C4), or the client
 * already holds it (C10). null = today's step 3 (no payment email goes).
 */
function fallbackStep3(lead, etransferEmail, { reissue = false } = {}) {
  const plan = firstPaymentPlan(lead, { reissue });
  if (plan === 'held') return T.fallbackStep3AlreadyHtml(etransferEmail);
  if (plan === 'send' || plan === 'replace') return T.fallbackStep3Html(etransferEmail);
  return null;
}

/** The first payment (cents) the agreement is built with — from the lead the agreement is made from (0 = none). */
function agreedFirstCents(lead) {
  try {
    const row = require('./milestonePaymentService').scheduleRows(lead)[0];
    return row && row.totalCents > 0 ? Math.round(row.totalCents) : 0;
  } catch (_) { return 0; }
}

/**
 * Right after a SUCCESSFUL agreement send: email the first-milestone payment request.
 * Runs inside the agreement's own one-at-a-time guard (and, on a re-issue, inside the lead lock
 * _doVoidAndReissue holds — no nested lock here). Never throws: its failure never changes the
 * agreement's result. Returns what happened, for the staff message:
 *   'sent' | 'not-emailed' | 'replaced' | 'already' | 'paid' | 'part-paid' | 'no-row' | 'amount-changed' | 'skipped' | null (off)
 *   ('not-emailed' also when the step itself failed: staff get a note — the client was told an email comes.)
 * replace: the agreement was RE-ISSUED — a 'requested' row is replaced with the current amount
 *   (same reference): the email may have gone to a wrong address, or the fee changed (P12, D2).
 * agreedCents: the first payment the agreement was BUILT with (agreedFirstCents of the lead the PDF came
 *   from). A fee changed while the agreement was being sent → no email (it would ask for an amount the
 *   agreement does not state); staff get a note to re-issue.
 */
async function requestFirstAtSend(leadId, { replace = false, agreedCents } = {}) {
  if (!enabled()) return null;
  try {
    const lead = await require('./leadService').getLead(leadId);
    const skip = atSendSkip(lead);   // the same rules the sign message read (firstPaymentPlan)
    if (skip === 'case-deleted') {
      console.log(`[PayAtSend] lead ${leadId}: case deleted — no payment email`);
      await postLeadNote(leadId, T.NOTE_AT_SEND_CASE_DELETED);
      return 'skipped';
    }
    if (skip === 'not-retain') { console.log(`[PayAtSend] lead ${leadId}: outcome is not Retain — no payment email`); return 'skipped'; }
    if (skip) return 'skipped';   // no lead; or signed: the signing step sends it (safety net)
    const ms = require('./milestonePaymentService');
    const row = ms.scheduleRows(lead)[0];
    const existing = firstRow(lead);
    if (!row || !(row.totalCents > 0)) {
      // A re-issue whose new plan has no first payment: the earlier payment email is still in the client's hands.
      await postLeadNote(leadId, (replace && heldRequest(lead) && !s(lead.retainerPaid))
        ? T.noteNoFirstPaymentStale(heldOf(existing)) : T.NOTE_NO_FIRST_PAYMENT);
      return 'no-row';
    }
    const newCents = Math.round(row.totalCents);
    if (replace && (existing.status === 'paid' || existing.status === 'partial')) {
      // P11: money is on file — never a second request; say so when the amount changed (or is not known).
      let old = Number(existing.amountCents);
      if (!(Number.isFinite(old) && old > 0) && existing.status === 'paid') old = ms.paidCentsOf(existing, 0);
      if (Number.isFinite(old) && old > 0) {
        if (Math.round(old) !== newCents) await postLeadNote(leadId, T.noteReissuePaidDiffers({ oldDollars: dollarsCAD(old), newDollars: dollarsCAD(newCents) }));
      } else {
        await postLeadNote(leadId, T.noteReissuePaidUnknown({ newDollars: dollarsCAD(newCents) }));
      }
      return existing.status === 'paid' ? 'paid' : 'part-paid';
    }
    if (agreedCents !== undefined && agreedCents !== null && Math.round(Number(agreedCents) || 0) !== newCents
        && existing.status !== 'paid' && existing.status !== 'partial' && !s(lead.retainerPaid)) {
      // The fee changed while the agreement was being sent: the agreement states another amount — no email.
      console.log(`[PayAtSend] lead ${leadId}: the fee changed while the agreement was being sent — no payment email`);
      await postLeadNote(leadId, T.noteAmountChangedDuringSend({ agreedDollars: dollarsCAD(Number(agreedCents) || 0), nowDollars: dollarsCAD(newCents) }));
      return 'amount-changed';
    }
    const useReplace = replace && existing.status === 'requested';
    try {
      const r = await ms.sendMilestoneEtransferRequest(leadId, 0, { context: 'at-send', replace: useReplace });
      if (!r || !r.emailed) return 'not-emailed';
      return useReplace ? 'replaced' : 'sent';
    } catch (e) {
      if (!e.badRequest) throw e;
      if (e.code === 'PART_PAID') { await postLeadNote(leadId, T.notePartPaidAtSend(e.message)); return 'part-paid'; }
      if (e.code === 'ALREADY_PAID' || existing.status === 'paid') { console.log(`[PayAtSend] lead ${leadId}: first payment already recorded — no payment email`); return 'paid'; }
      console.log(`[PayAtSend] lead ${leadId}: first payment email not sent with the agreement — ${e.message}`);
      return 'already';
    }
  } catch (err) {
    console.warn(`[PayAtSend] first payment email at send failed for lead ${leadId}: ${err.message}`);
    // Did the email go anyway (only the note or a later write failed)? Otherwise staff must know.
    try {
      const after = await require('./leadService').getLead(leadId);
      const r0 = after ? firstRow(after) : {};
      if (r0.status === 'requested' && r0.emailed === true) return replace ? 'replaced' : 'sent';
    } catch (_) { /* unknown — say so */ }
    await postLeadNote(leadId, T.NOTE_AT_SEND_ERROR);
    return 'not-emailed';
  }
}

/** { dollars, reference } of a held payment row, for the notes. */
function heldOf(row) {
  const c = Number(row && row.amountCents);
  return { dollars: Number.isFinite(c) && c > 0 ? dollarsCAD(c) : '', reference: s(row && row.reference) };
}

/**
 * Void & re-issue whose new agreement did NOT go out (held, failed, …), while the client still holds the
 * earlier payment email for the voided agreement and has not paid → one staff note. Only while enabled().
 */
async function noteIfVoidedRequestStillOut(leadId) {
  if (!enabled()) return false;
  try {
    const lead = await require('./leadService').getLead(leadId);
    if (!lead || !requestOutUnpaid(lead) || !heldRequest(lead)) return false;
    await postLeadNote(leadId, T.noteVoidedRequestStillOut(heldOf(firstRow(lead))));
    return true;
  } catch (err) { console.warn(`[PayAtSend] voided-request check failed for lead ${leadId}: ${err.message}`); return false; }
}

/**
 * D2: a fee or milestone change while the client (unsigned) holds a payment email for another
 * amount. Nothing goes to the client; staff get one note. Only while enabled().
 * @returns {Promise<boolean>} whether a note was posted
 */
async function noteIfHeldAmountStale(lead) {
  if (!enabled() || !lead) return false;
  if (s(lead.retainerSigned) || !s(lead.retainerSent) || s(lead.retainerPaid)) return false;
  const row0 = firstRow(lead);
  if (row0.status !== 'requested' || row0.emailed === false) return false;
  const held = Number(row0.amountCents);
  const cur = require('./milestonePaymentService').scheduleRows(lead)[0];
  if (!Number.isFinite(held) || !cur || !(cur.totalCents > 0) || Math.round(cur.totalCents) === Math.round(held)) return false;
  await postLeadNote(lead.id, T.noteHeldAmountStale({ oldDollars: dollarsCAD(held), newDollars: dollarsCAD(cur.totalCents), reference: row0.reference || '' }));
  return true;
}

/** Is the payment email out and unpaid on an unsigned client? (D4's condition, on a lead as read.) */
function requestOutUnpaid(lead) {
  if (!lead || s(lead.retainerSigned) || s(lead.retainerPaid)) return false;
  return firstRow(lead).status === 'requested';
}

/**
 * D4: the outcome left Retain while the client is unsigned and the first payment email is out
 * and unpaid → one staff note. No email to the client. Called from the Lead Board webhook on an
 * Outcome change (the app's own outcome writes echo through it too). Only while enabled().
 */
async function onOutcomeLeftRetain(leadId) {
  if (!enabled()) return false;
  const lead = await require('./leadService').getLead(leadId);
  if (!lead) return false;
  const outcome = s(lead.outcome);
  if (!leftRetainWithRequestOut(lead)) return false;
  if (s(lead.caseDeleted) && !s(lead.clientMasterItemId)) return false;
  const row0 = firstRow(lead);
  await postLeadNote(leadId, T.noteOutcomeLeftRetain({ outcome: outcome || T.OUTCOME_BLANK_WORD, dollars: Number(row0.amountCents) > 0 ? dollarsCAD(row0.amountCents) : '', reference: row0.reference || '' }));
  return true;
}

/**
 * D4's condition on a lead as read: not Retain (a CLEARED outcome counts once the agreement went out — it was
 * Retain then), unsigned, unpaid, and the first payment email out. (m1Requested: the fact when already known.)
 */
function leftRetainWithRequestOut(lead, m1Requested) {
  if (!lead || s(lead.retainerSigned) || s(lead.retainerPaid)) return false;
  const outcome = s(lead.outcome);
  if (outcome === 'Retain') return false;
  if (!outcome && !s(lead.retainerSent)) return false;
  return m1Requested === undefined ? firstRow(lead).status === 'requested' : !!m1Requested;
}

/** The Lead Board webhook's Outcome change (phase2 /webhook/lead): D4, only while enabled(). Never throws. */
function onOutcomeWebhook(leadId, outcome) {
  if (s(outcome) === 'Retain' || !enabled()) return false;
  onOutcomeLeftRetain(String(leadId)).catch((e) => console.error('[Lead Webhook] payment details out check:', e.message));
  return true;
}

/** G3: at signing, the client paid on or before the signed day (the calm note instead of "the date may be wrong"). */
function paidBeforeSigning(lead) {
  const paid = s(lead && lead.retainerPaid).slice(0, 10), signed = s(lead && lead.retainerSigned).slice(0, 10);
  return !!paid && !!signed && /^\d{4}-\d{2}-\d{2}$/.test(paid) && /^\d{4}-\d{2}-\d{2}$/.test(signed) && paid <= signed;
}

/**
 * The payment facts Needs attention reads off a lead: from the shared lead list's server-only facts
 * (leadSnapshot PAY) when there, else from the raw columns. Only "whether", never amounts.
 *   m1Requested           the first payment row reads 'requested'
 *   clientEnvelopePending an e-sign agreement went out and the client has not signed it through Documenso
 */
function payFactsOf(lead) {
  try {
    const sym = require('./leadSnapshot').PAY;
    if (lead && sym && lead[sym]) return lead[sym];
  } catch (_) { /* raw columns below */ }
  return payFactsFromRaw(lead);
}
function payFactsFromRaw(lead) {
  let rc = {};
  try { const v = JSON.parse(s(lead && lead.retainerCountersign)); if (v && typeof v === 'object' && !Array.isArray(v)) rc = v; } catch (_) { /* none */ }
  let m1Requested = false;
  try { const p = JSON.parse(s(lead && lead.milestonePayments) || '{}'); m1Requested = !!(p && p['0'] && p['0'].status === 'requested'); } catch (_) { m1Requested = false; }
  return { m1Requested, clientEnvelopePending: !!s(rc.clientEnvelopeId) && rc.clientSignedVia !== 'documenso' };
}

/** D5: the 7-day sign window after the agreement went out (the Toronto day it was sent + 7). */
const SIGN_WINDOW_DAYS = 7;
function signWindowEnd(sentDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sentDay)) return '';
  const d = new Date(`${sentDay}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + SIGN_WINDOW_DAYS);
  return d.toISOString().slice(0, 10);
}

/**
 * Was the first payment request PROVEN emailed, from the row alone? (For the auto-cancel branch.)
 *   true  — status 'requested', a request date, and emailed === true
 *   false — not 'requested' (pending, withdrawn, paid, partial) or emailed === false
 *   null  — an older 'requested' row with no `emailed` field: unknown — read the notes instead
 */
function requestProvenFromRow(entry) {
  if (!entry || entry.status !== 'requested') return false;
  if (entry.emailed === false) return false;
  if (entry.emailed === true) return !!s(entry.requestedAt);
  return null;
}

/**
 * Withdraw the first payment request on our records (for the auto-cancel branch — not called by
 * anything live yet). Inside the payment-write queue, from a FRESH read: only a 'requested' row is
 * touched; 'paid' and 'partial' never are. The row goes back to 'pending' with
 * withdrawn:{at, requestedAt} — requestedAt and emailed move out of the row, so nothing reads it as
 * "requested" (undo-paid never revives it; requestProvenFromRow is false).
 * @returns {Promise<{ withdrawn: boolean, status: string }>}
 */
async function withdrawFirstRequest(leadId) {
  const ms = require('./milestonePaymentService');
  const leadService = require('./leadService');
  return ms.withPaymentWriteQueue(leadId, async () => {
    const lead = await leadService.getLead(leadId);
    if (!lead) return { withdrawn: false, status: 'no-lead' };
    const { pay, unreadable } = ms.readPayments(lead);
    if (unreadable) { const e = new Error(`The payment records on lead ${leadId} can't be read — nothing was withdrawn.`); e.code = 'PAYMENTS_UNREADABLE'; throw e; }
    const row = pay[0] || {};
    if (row.status !== 'requested') return { withdrawn: false, status: row.status || 'pending' };
    const { requestedAt, emailed: _e, ...rest } = row;
    pay[0] = { ...rest, status: 'pending', withdrawn: { at: new Date().toISOString().slice(0, 16) + 'Z', requestedAt: s(requestedAt) } };
    await leadService.updateLead(leadId, { milestonePayments: ms.serializePayments(leadId, pay) });
    return { withdrawn: true, status: 'pending' };
  });
}

module.exports = {
  PAY_AT_SEND_TEXT_APPROVED, switchOn, textApproved, enabled, logBootOnce,
  atSendSkip, firstPaymentPlan, willRequestFirst, documensoMessage, fallbackStep3, agreedFirstCents, requestFirstAtSend, noteIfHeldAmountStale, noteIfVoidedRequestStillOut,
  requestOutUnpaid, onOutcomeLeftRetain, leftRetainWithRequestOut, onOutcomeWebhook,
  paidBeforeSigning, payFactsOf, payFactsFromRaw, SIGN_WINDOW_DAYS, signWindowEnd,
  requestProvenFromRow, withdrawFirstRequest,
  _setTextApprovedForTests(v) { _approvedOverride = v === null ? null : !!v; },
  _resetBootLogForTests() { _bootLogged = false; },
};
