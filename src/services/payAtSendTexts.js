'use strict';

/**
 * EVERY new word of "the first payment request goes out WITH the retainer agreement"
 * (Gauri Q18 = A; Faran's decisions D1–D8, 2026-12-16) — in ONE place, so the owner can
 * read them all at once before the switch is turned on.
 *
 *   CLIENT texts — what a client reads (emails, the Documenso sign message, the portal).
 *     None of them reaches a client until BOTH the switch PAYMENT_REQUEST_AT_SEND is "on"
 *     AND PAY_AT_SEND_TEXT_APPROVED (services/payAtSend.js) is set to true by the owner.
 *   STAFF texts — notes on the client's Monday record, messages on the staff pages and the
 *     Needs attention lines. They show only while the feature is on (the same two gates).
 *
 * Plain words. Nothing here is used while the switch is off: the old texts stay where they
 * always were, unchanged.
 *
 * Every function here is PURE (words in, words out). Values that go into HTML are escaped
 * by the caller-provided `esc` (or here, with escHtml) — never trust a name or a label.
 */

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ─── CLIENT texts ────────────────────────────────────────────────────────────

/** C1 — the Documenso "please sign" message, ONE signer, when the payment email goes with it. Plain text (Documenso). */
const DOCUMENSO_MESSAGE_ONE_SIGNER =
  'Please review and sign your retainer agreement. You’ll also get a separate email from us with your first payment details — you can pay now or after you sign. Thank you — TDOT Immigration.';

/** C1r — the same, ONE signer, on a RE-ISSUED agreement while the client holds an earlier payment email. Plain text. */
const DOCUMENSO_MESSAGE_ONE_SIGNER_REISSUE =
  'Please review and sign your retainer agreement. It replaces the earlier one. You’ll also get a separate email from us with your updated first payment details — please pay that amount only. Thank you — TDOT Immigration.';

/** C2 — the same, TWO signers (client + sponsor): the one message goes to both, so it names the main client. Plain text. */
function documensoMessageTwoSigners(clientFirstName) {
  const who = String(clientFirstName || '').trim() || 'the client';
  return `Please review and sign your retainer agreement. ${who} will also get a separate email from us with the first payment details — the payment can be made now or after signing. Thank you — TDOT Immigration.`;
}

/** C2r — the same, TWO signers, on a RE-ISSUED agreement while the main client holds an earlier payment email. Plain text. */
function documensoMessageTwoSignersReissue(clientFirstName) {
  const who = String(clientFirstName || '').trim() || 'the client';
  return `Please review and sign your retainer agreement. It replaces the earlier one. ${who} will also get a separate email from us with the updated first payment details — please pay that amount only. Thank you — TDOT Immigration.`;
}

/** C9 — the Documenso message, ONE signer, when the client ALREADY holds the emailed first payment details (same amount): nothing new is sent. Plain text. */
const DOCUMENSO_MESSAGE_ONE_SIGNER_ALREADY =
  'Please review and sign your retainer agreement. We’ve already emailed you your first payment details. You can pay now or after you sign. Thank you — TDOT Immigration.';

/** C9b — the same, TWO signers: the one message goes to both, so it names the main client (who holds the payment email). Plain text. */
function documensoMessageTwoSignersAlready(clientFirstName) {
  const who = String(clientFirstName || '').trim() || 'the client';
  return `Please review and sign your retainer agreement. We’ve already emailed ${who} the first payment details. The payment can be made now or after signing. Thank you — TDOT Immigration.`;
}

/** C3 — the Documenso message when NO payment email goes with the agreement (the first payment is already recorded). Plain text. */
const DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL =
  'Please review and sign your retainer agreement. Thank you — TDOT Immigration.';

/** C4 — step 3 of the plain-email agreement (the fallback when e-sign is not used), when the payment email goes with it. HTML. */
function fallbackStep3Html(etransferEmail) {
  return `<p style="margin:6px 0"><b>3. Make your payment by Interac e-Transfer</b> to <b>${escHtml(etransferEmail)}</b>. ` +
    'You’ll also get a separate email from us with the exact amount and reference for your first payment — you can pay now or after you sign.</p>';
}

/** C10 — step 3 of the plain-email agreement when the client ALREADY holds the emailed first payment details (same amount). HTML. */
function fallbackStep3AlreadyHtml(etransferEmail) {
  return `<p style="margin:6px 0"><b>3. Make your payment by Interac e-Transfer</b> to <b>${escHtml(etransferEmail)}</b>. ` +
    'We’ve already emailed you your first payment details, with the exact amount and reference. You can pay now or after you sign.</p>';
}

/** C5 — the payment email sent WITH the agreement (the client has not signed yet): the heading. */
function firstPaymentHeading(label) { return `Your first payment — ${label}`; }

/** C6 — the same email: the lines under "Hi <name>," (HTML; label and dollars escaped here). */
function firstPaymentIntroHtml(label, dollars) {
  return `<p>Along with your retainer agreement, here are the details for your first payment — <b>${escHtml(label)}</b>: <strong>${escHtml(dollars)}</strong> (incl. HST).</p>
      <p>You can pay now or after you sign. Your file starts once both are done.</p>`;
}
/**
 * C8 — the same email (or a later one) when a RE-ISSUED agreement replaces an earlier payment email: one
 * paragraph under the intro. oldDollars: the earlier amount when it was different ('' = same amount). HTML.
 */
function firstPaymentReplacesHtml(oldDollars) {
  return oldDollars
    ? `<p><b>This replaces our earlier payment email for ${escHtml(oldDollars)}.</b> Please pay this amount only. If you already sent the earlier payment, reply to this email and we’ll sort out any difference.</p>`
    : '<p><b>This replaces our earlier payment email.</b> The amount and reference are the same. If you already sent that payment, you don’t need to send it again.</p>';
}
// (The email's subject stays "Your TDOT Immigration payment — <label>", as today. The line "Once we receive
//  your e-transfer we'll confirm it and send your receipt." is shown only while receipts are switched on —
//  PAYMENT_RECEIPT_EMAILS — on every payment email, decision D8.)

/** C7 — the client portal, the first payment's badge before the client has signed (instead of "Due now"). */
const PORTAL_FIRST_PAYMENT_BADGE = 'First payment — you can pay now or after you sign';

// ─── STAFF texts ─────────────────────────────────────────────────────────────

/** S17 — the staff button on the payment row (before signing, and when the email did not go out). */
const BUTTON_SEND_DETAILS = 'Send e-transfer details';

/** S1 — added to the existing "📧 E-transfer request sent" note when it went with the agreement. */
const NOTE_SENT_WITH_AGREEMENT = ' (sent with the retainer agreement)';

/** S2 — the existing note's last sentence when the payment email FAILED (today it wrongly says "Emailed to"). HTML. */
const NOTE_NOT_EMAILED_FAILED =
  `<b>NOT emailed — the email could not be sent just now.</b> Use “${BUTTON_SEND_DETAILS}” on the payment row to try again, or give the client these details yourself, then record it as paid here once it arrives.`;

/** S3 — a re-issued agreement replaced the first payment request: the sentence after the heading. HTML. */
function noteReplacedHtml(oldDollars, sameAmount) {
  return sameAmount
    ? 'It replaces the earlier payment email (same amount, same reference). '
    : `The earlier amount ${escHtml(oldDollars)} is replaced. `;
}

/** S4 — the agreement went out, but the plan gives no first payment. HTML. */
const NOTE_NO_FIRST_PAYMENT =
  `⚠ The retainer agreement was sent, but no first payment could be worked out from the retainer plan, so no payment email went out. Check the fee and milestones in the retainer panel, then use “${BUTTON_SEND_DETAILS}” on the payment row.`;

/** S4r — S4 on a RE-ISSUE while the client still holds the earlier payment email. HTML. */
function noteNoFirstPaymentStale({ dollars, reference }) {
  return `${NOTE_NO_FIRST_PAYMENT} The client still holds the earlier payment email${heldWhat(dollars, reference)} for the voided agreement — tell them not to pay it.`;
}

/** S5 — part of the first payment is already on file when the agreement went out. */
function notePartPaidAtSend(detail) { return `ℹ First-milestone payment email NOT sent with the agreement — ${escHtml(detail)}`; }

/** S6 — a fee or milestone change while the client holds a payment email for another amount (D2). HTML. */
function noteHeldAmountStale({ oldDollars, newDollars, reference }) {
  return `⚠ <b>The client holds a payment email for ${escHtml(oldDollars)}</b>${reference ? ` (reference ${escHtml(reference)})` : ''}, ` +
    `but the first payment is now ${escHtml(newDollars)}. Changing the fee or milestones sends the client nothing. ` +
    'Re-issue the agreement (“Void &amp; re-issue”) — a corrected payment email goes with it.';
}

/** S7 — the outcome left Retain while the payment email is out and unpaid (D4). HTML. */
function noteOutcomeLeftRetain({ outcome, dollars, reference }) {
  return `⚠ <b>Payment details are out</b> — the client was emailed the first payment details${dollars ? ` (${escHtml(dollars)}${reference ? `, reference ${escHtml(reference)}` : ''})` : ''} ` +
    `with the retainer agreement, and the outcome is now “${escHtml(outcome)}”. Tell the client not to pay, or set Retain again. ` +
    'No email was sent to the client.';
}

/** S8 — the Needs attention line for S7 (D4). */
const NA_OUT_NOT_RETAIN_LABEL = 'Payment details are out, but the outcome is not Retain';
function naOutNotRetainWhy(outcome) {
  return `The client was emailed the first payment details with the retainer agreement and has not paid or signed, but the outcome is now “${outcome}”.`;
}
const NA_OUT_NOT_RETAIN_TODO =
  'Payment details are out — tell the client not to pay, or set Retain again. Open the client\'s record (Retainers → the client). The app sends the client nothing by itself.';

/** S9 — the "paid, not signed" Needs attention line for a client who paid first (D5), once the 7-day sign window is over. */
function naPaidFirstWhy(paidWord, sentWord) {
  return `Paid first, still not signed — chase the signature. The client paid on ${paidWord}; the e-sign agreement sent on ${sentWord} is still waiting for their signature.`;
}
const NA_PAID_FIRST_TODO =
  'Call or email the client and ask them to sign the agreement (the signing email comes from Documenso — ask them to check spam). ' +
  'If the signing email is lost or the details are wrong, use "Void & re-issue" on the client\'s record to send a fresh one. ' +
  'If they signed a paper copy instead, open the client\'s record and press "Mark retainer signed".';

/** S10 — at signing, when the client had already paid (D8, calm). HTML. */
function noteCalmPaidFirst(paidDate) {
  return `ℹ Client paid before signing${paidDate ? ` (payment recorded ${escHtml(paidDate)})` : ''} — nothing more to send.`;
}

/** S11 — a payment recorded before the client signed (classic client, no case yet). HTML. */
const NOTE_PAID_BEFORE_SIGNING = '💵 <b>Payment recorded.</b> The case opens when the client signs.';

/** S12 — the walk-in "Retain & send" confirm, added line (P9 / D8). */
const CONFIRM_DESK_PAID = 'If they already paid at the desk, press Cancel and record the payment first — otherwise the payment email goes with the agreement.';

/** S13 — the fee message on the record page when the agreement is not sent yet (drops "(once signed)"). */
function feeSetMessage(dollars) {
  return `Retainer fee set to $${dollars}. The retainer agreement and the first payment details are emailed automatically once Outcome is Retain.`;
}

/** S14 — direct client marked signed while the first payment email had failed (P14): message and the confirm text. */
const DIRECT_SIGNED_NOT_EMAILED =
  'Retainer marked signed. The first payment email did not go out earlier, so it is being emailed to the client now. Their case starts once you record that payment.';
const DIRECT_PREVIEW_NOT_EMAILED =
  'The first payment email did not go out earlier, so it will be emailed now. The case starts once you record that payment.';

/** S15 — "Retain & send" result messages. */
const RETAIN_SENT_WITH_PAYMENT = '✓ Retainer agreement emailed to the client, with the first payment details in a separate email.';
const RETAIN_SENT_PAYMENT_NOT_EMAILED = `✓ Retainer agreement emailed to the client. The first payment email did NOT go out — see the note on the lead, then use “${BUTTON_SEND_DETAILS}” on the payment row.`;
const RETAIN_SENT_PAYMENT_EARLIER = '✓ Retainer agreement emailed to the client. The first payment details were already emailed (or are being emailed right now), so no second payment email was sent.';
const RETAIN_SENT_AMOUNT_CHANGED = '✓ Retainer agreement emailed to the client. The fee changed while it was being sent, so no payment email went out — see the note on the lead and re-issue the agreement (“Void & re-issue”).';
const RETAIN_SENT_ALREADY_PAID = '✓ Retainer agreement emailed to the client. The first payment is already recorded, so no payment email was sent.';

/** S16 — a re-issued agreement changed the first payment, but money is already recorded on it (P11). HTML. */
function noteReissuePaidDiffers({ oldDollars, newDollars }) {
  return `ℹ <b>Re-issued agreement: the first payment changed</b> from ${escHtml(oldDollars)} to ${escHtml(newDollars)}, ` +
    'but a payment is already recorded on it, so no payment email was sent. Ask the client for any difference yourself, or correct the record.';
}

/** S16b — the same, when the earlier amount is not known (a payment recorded without a request). HTML. */
function noteReissuePaidUnknown({ newDollars }) {
  return `ℹ <b>Re-issued agreement:</b> the first payment is now ${escHtml(newDollars)} and a payment is already recorded on it, so no payment email was sent. ` +
    'Check the amount received matches; ask the client for any difference yourself.';
}

/** S19 — a re-issue voided the agreement but the new one did not go out, while the client holds the earlier payment email. HTML. */
function noteVoidedRequestStillOut({ dollars, reference }) {
  return `⚠ <b>The client still holds the earlier payment email</b>${heldWhat(dollars, reference)} for the voided agreement, and the new agreement did not go out. ` +
    'Tell the client not to pay until the new agreement goes out.';
}

/** S20 — the fee changed while the agreement was being sent: the agreement and the payment would not match. HTML. */
function noteAmountChangedDuringSend({ agreedDollars, nowDollars }) {
  return `⚠ <b>The fee changed while the agreement was being sent</b> — the agreement states a first payment of ${escHtml(agreedDollars)}, ` +
    `but the first payment is now ${escHtml(nowDollars)}, so no payment email went out. ` +
    'Re-issue the agreement (“Void &amp; re-issue”) — a payment email with the right amount goes with it.';
}

/** S21 — the agreement went out, but the payment email step failed (a system error). HTML. */
const NOTE_AT_SEND_ERROR =
  `⚠ The retainer agreement was sent, but the first payment email could not be sent (a system error). Use “${BUTTON_SEND_DETAILS}” on the payment row to send it, or give the client the details yourself.`;

/** S22 — the agreement went out, but the client's case was deleted, so the at-send step sent no payment email. HTML. */
const NOTE_AT_SEND_CASE_DELETED =
  `⚠ The retainer agreement was sent, but this client’s case was deleted, so no payment email went out. If the client is going ahead, clear “Case deleted” on this lead in Monday first, then use “${BUTTON_SEND_DETAILS}” on the payment row.`;

/** S7/S8 — how a cleared (blank) outcome is named in the D4 note and Needs attention line. */
const OUTCOME_BLANK_WORD = '(blank)';

/** (shared) " ($X, reference R)" for the held payment email, or "" when nothing is known. HTML. */
function heldWhat(dollars, reference) {
  const parts = [dollars, reference ? `reference ${reference}` : ''].filter(Boolean).map(escHtml);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** S18 — the one boot log line while the switch is on but the client texts are not approved yet. */
const BOOT_NOT_APPROVED =
  '[PayAtSend] PAYMENT_REQUEST_AT_SEND is on, but the new client texts are not approved yet (PAY_AT_SEND_TEXT_APPROVED is false) — running as off.';

module.exports = {
  escHtml,
  // client
  DOCUMENSO_MESSAGE_ONE_SIGNER, DOCUMENSO_MESSAGE_ONE_SIGNER_REISSUE, documensoMessageTwoSigners, documensoMessageTwoSignersReissue,
  DOCUMENSO_MESSAGE_ONE_SIGNER_ALREADY, documensoMessageTwoSignersAlready, fallbackStep3AlreadyHtml,
  DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL, fallbackStep3Html, firstPaymentHeading, firstPaymentIntroHtml, firstPaymentReplacesHtml,
  PORTAL_FIRST_PAYMENT_BADGE,
  // staff
  NOTE_SENT_WITH_AGREEMENT, NOTE_NOT_EMAILED_FAILED, noteReplacedHtml, NOTE_NO_FIRST_PAYMENT, notePartPaidAtSend,
  noteHeldAmountStale, noteOutcomeLeftRetain, NA_OUT_NOT_RETAIN_LABEL, naOutNotRetainWhy, NA_OUT_NOT_RETAIN_TODO,
  naPaidFirstWhy, NA_PAID_FIRST_TODO, noteCalmPaidFirst, NOTE_PAID_BEFORE_SIGNING, CONFIRM_DESK_PAID, feeSetMessage,
  DIRECT_SIGNED_NOT_EMAILED, DIRECT_PREVIEW_NOT_EMAILED,
  RETAIN_SENT_WITH_PAYMENT, RETAIN_SENT_PAYMENT_NOT_EMAILED, RETAIN_SENT_ALREADY_PAID, RETAIN_SENT_PAYMENT_EARLIER, RETAIN_SENT_AMOUNT_CHANGED,
  noteReissuePaidDiffers, noteReissuePaidUnknown, noteNoFirstPaymentStale, noteVoidedRequestStillOut, noteAmountChangedDuringSend,
  NOTE_AT_SEND_ERROR, NOTE_AT_SEND_CASE_DELETED, OUTCOME_BLANK_WORD, BUTTON_SEND_DETAILS, BOOT_NOT_APPROVED,
};
