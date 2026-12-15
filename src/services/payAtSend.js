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
 *   the owner's yes. While it is false, "on" behaves exactly like "off" for everyone, and the
 *   server logs once at boot why (logBootOnce).
 *
 * What it never does: send to a client whose agreement did not go out (failed, held, refused),
 * whose case was deleted, who is not Retain, who already paid or part-paid. A fee or milestone
 * change alone never emails a client (D2) — only a re-issued agreement carries a corrected payment
 * email. The signing-time send stays as the safety net (signed-only gate in retainerService2).
 */

const T = require('./payAtSendTexts');

/** The owner's approval of the new client texts (payAtSendTexts.js, CLIENT section). Set to true only on their yes. */
const PAY_AT_SEND_TEXT_APPROVED = false;
let _approvedOverride = null;   // tests only (_setTextApprovedForTests)

function switchOn() { return String(process.env.PAYMENT_REQUEST_AT_SEND || '').trim().toLowerCase() === 'on'; }
function textApproved() { return _approvedOverride === null ? PAY_AT_SEND_TEXT_APPROVED : _approvedOverride; }
/** The feature is live: the switch is on AND the client texts are approved. Everything new reads this. */
function enabled() { return switchOn() && textApproved(); }

let _bootLogged = false;
/** One line at boot, only while the switch is on but the texts are not approved (unset switch: not a byte). */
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
 * Will the first payment email go with this agreement? (So the sign message can say so.) True when the
 * plan gives a first payment, nothing is recorded paid on it, and it is not part-paid.
 */
function willRequestFirst(lead) {
  if (!lead || s(lead.retainerPaid)) return false;
  const ms = require('./milestonePaymentService');
  const row = ms.scheduleRows(lead)[0];
  if (!row || !(row.totalCents > 0)) return false;
  const st = firstRow(lead).status;
  return st !== 'paid' && st !== 'partial';
}

/** C1/C2/C3 — the Documenso message for this send (only called while enabled()). */
function documensoMessage(lead, signers) {
  if (!willRequestFirst(lead)) return T.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL;
  if (Array.isArray(signers) && signers.length > 1) return T.documensoMessageTwoSigners(s(lead.fullName).split(/\s+/)[0]);
  return T.DOCUMENSO_MESSAGE_ONE_SIGNER;
}

/**
 * Right after a SUCCESSFUL agreement send: email the first-milestone payment request.
 * Runs inside the agreement's own one-at-a-time guard (and, on a re-issue, inside the lead lock
 * _doVoidAndReissue holds — no nested lock here). Never throws: its failure never changes the
 * agreement's result. Returns what happened, for the staff message:
 *   'sent' | 'not-emailed' | 'replaced' | 'already' | 'paid' | 'part-paid' | 'no-row' | 'skipped' | 'error' | null (off)
 * replace: the agreement was RE-ISSUED — a 'requested' row is replaced with the current amount
 *   (same reference): the email may have gone to a wrong address, or the fee changed (P12, D2).
 */
async function requestFirstAtSend(leadId, { replace = false } = {}) {
  if (!enabled()) return null;
  try {
    const lead = await require('./leadService').getLead(leadId);
    if (!lead) return 'skipped';
    if (s(lead.caseDeleted) && !s(lead.clientMasterItemId)) { console.log(`[PayAtSend] lead ${leadId}: case deleted — no payment email`); return 'skipped'; }
    if (s(lead.outcome) !== 'Retain') { console.log(`[PayAtSend] lead ${leadId}: outcome is not Retain — no payment email`); return 'skipped'; }
    if (s(lead.retainerSigned)) return 'skipped';   // signed: the signing step sends it (safety net)
    const ms = require('./milestonePaymentService');
    const row = ms.scheduleRows(lead)[0];
    if (!row || !(row.totalCents > 0)) { await postLeadNote(leadId, T.NOTE_NO_FIRST_PAYMENT); return 'no-row'; }
    const existing = firstRow(lead);
    const newCents = Math.round(row.totalCents);
    if (replace && (existing.status === 'paid' || existing.status === 'partial')) {
      // P11: money is on file — never a second request; say so when the amount changed.
      const old = Number(existing.amountCents);
      if (Number.isFinite(old) && old > 0 && Math.round(old) !== newCents) {
        await postLeadNote(leadId, T.noteReissuePaidDiffers({ oldDollars: dollarsCAD(old), newDollars: dollarsCAD(newCents) }));
      }
      return existing.status === 'paid' ? 'paid' : 'part-paid';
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
    return 'error';
  }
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
  if (!outcome || outcome === 'Retain' || !requestOutUnpaid(lead)) return false;
  if (s(lead.caseDeleted) && !s(lead.clientMasterItemId)) return false;
  const row0 = firstRow(lead);
  await postLeadNote(leadId, T.noteOutcomeLeftRetain({ outcome, dollars: Number(row0.amountCents) > 0 ? dollarsCAD(row0.amountCents) : '', reference: row0.reference || '' }));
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
  willRequestFirst, documensoMessage, requestFirstAtSend, noteIfHeldAmountStale, requestOutUnpaid, onOutcomeLeftRetain,
  paidBeforeSigning, payFactsOf, payFactsFromRaw, SIGN_WINDOW_DAYS, signWindowEnd,
  requestProvenFromRow, withdrawFirstRequest,
  _setTextApprovedForTests(v) { _approvedOverride = v === null ? null : !!v; },
  _resetBootLogForTests() { _bootLogged = false; },
};
