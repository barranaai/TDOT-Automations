/**
 * Payment Service (Phase 2 — WS7): the retainer-payment bridge.
 *
 * This is the LAST step of the Phase 2 funnel and the second bridge into
 * Phase 1. When a client pays their retainer fee through Square:
 *
 *   onSquareRetainerPaymentReceived(event)
 *     1. Lead Board   → Retainer Paid date + Square txn id + Conversion
 *                       Status = "Retained — Paid".
 *     2. Client Master → Payment Status = "Paid" + Payment Confirmation Date.
 *        Setting Payment Status = "Paid" is the documented Phase 1 trigger:
 *        Phase 1's webhook reacts to it and kicks off onboarding (access
 *        token, questionnaire, checklist seeding, etc.).
 *
 * Routing: bookingService.handleSquarePaymentWebhook() already matches a
 * Square payment whose order id equals a lead's Square Retainer Order Id and
 * forwards the event here, so this function only runs for retainer payments.
 *
 * sendRetainerPaymentLink(leadId, {amountCents}) creates the Square checkout
 * and emails the client the link. Auto-wired: retainerService2 calls it with
 * the per-client "Retainer Fee (CAD)" from the Lead Board once the retainer
 * is signed and the fee is set. The amount is always explicit — there is no
 * default, so a missing fee can never silently charge the wrong amount.
 */

'use strict';

const mondayApi     = require('./mondayApi');
const leadService   = require('./leadService');
const microsoftMail = require('./microsoftMailService');
const { clientMasterBoardId } = require('../../config/monday');
const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');

// Client Master columns this bridge writes (live board 18401523447).
const CM = {
  paymentStatus:   'color_mm0x9fnn', // Phase 1 trigger when set to "Paid"
  paymentConfDate: 'date_mm0xgk76',
  retainedBy:      'multiple_person_mm334yp5', // "Retained by" (one of the RBAC people columns)
};

const RENDER_URL = process.env.RENDER_URL || 'https://tdot-automations.onrender.com';
// The plain UTC day, as always. Only the two last-resort fallbacks that are NOT the Retainer
// Paid stamp use it: the activation gate's placeholder, and the case's payment date when
// advanceCaseToPaid is handed no day for a record with no Retainer Paid of its own.
function todayISO() { return new Date().toISOString().split('T')[0]; }
// The day written on Retainer Paid when no paid date is handed in (the Square retainer
// webhook; "Mark paid" hands in its own Toronto day): the UTC day as always, or the Toronto
// day once the switch DATE_STAMPS_TORONTO is on (utils/torontoTime stampDay). recordRetainerPaid
// hands the same day to milestone 1's row and to the case's payment date. "Paid" on the
// case then sets off retainerService.onRetainerPaid, which writes today's day on that same
// column a moment later — by the same switch, so a day handed in here ("Mark paid" for an
// earlier day) is still replaced by today's, as it always was.
function stampToday() { return require('../utils/torontoTime').stampDay(); }
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Pull a COMPLETED payment out of a Square webhook event (else null). */
function extractCompletedPayment(event) {
  if (!event || (event.type !== 'payment.created' && event.type !== 'payment.updated')) return null;
  const payment = event.data?.object?.payment;
  if (!payment || payment.status !== 'COMPLETED') return null;
  return payment;
}

/**
 * Retainer payment received → record on the Lead Board and flip the Client
 * Master Payment Status to "Paid" (the Phase 1 onboarding trigger). Idempotent:
 * a redelivered webhook for an already-paid lead is a no-op.
 * opts.fallbackLeadId — lead to credit when the order-id lookup misses (the
 * caller recovered it from the Square payment note).
 */
/**
 * Record the retainer as PAID and start onboarding — the shared core used by both
 * the Square webhook and the manual e-transfer reconciliation (markMilestonePaid
 * on the first milestone). Sets the Lead Board fields, marks milestone 0 paid, and
 * flips the Client Master Payment Status to "Paid" (the Phase 1 trigger). Idempotent.
 * @param {string|object} leadOrId  a leadId or an already-loaded lead
 */
async function recordRetainerPaid(leadOrId, { txnId = '', reference = '', paidAt = '', keepMilestoneRow = false } = {}) {
  const lead = (leadOrId && typeof leadOrId === 'object') ? leadOrId : await leadService.getLead(leadOrId);
  if (!lead) return null;
  const when = paidAt || stampToday();

  if (lead.retainerPaid) {
    console.log(`[Payment] Lead ${lead.id} retainer already marked paid (${lead.retainerPaid}) — skipping`);
    // Self-heal. This branch is the natural retry for everything the FIRST run
    // left half-done, so it must repair the CASE too, not just the lead funnel.
    // The lead's paid date is stamped BEFORE the Client Master flip below, so a
    // transient failure of that flip used to be permanent: the webhook
    // redelivery, the 5-minute payment reconciler and a staff re-click of "Mark
    // paid" all land here and used to return without ever retrying it, leaving
    // the case unpaid on the board and silently un-onboarded.
    try { await maybeMarkRetained(lead); }
    catch (e) { console.warn(`[Payment] retained reconcile (already-paid) failed for lead ${lead.id}: ${e.message}`); }
    try { await require('./retainerStatusReconciler').reconcileLead(lead); }
    catch (e) { console.warn(`[Payment] case status reconcile (already-paid) failed for lead ${lead.id}: ${e.message}`); }
    return lead.clientMasterItemId || null;
  }

  // 1. Lead Board — record the payment. The conversion status is NOT set here:
  //    "Retained" is a BOTH-gated state (signed AND paid), so maybeMarkRetained
  //    (below) owns it — that way payment alone can never mark a client retained,
  //    and it flips the moment the second of {signed, paid} lands, either order.
  await leadService.updateLead(lead.id, {
    retainerPaid:     when,
    ...(txnId ? { squareRetainerTxnId: txnId } : {}),
  });
  console.log(`[Payment] Lead ${lead.id} retainer paid${txnId ? ` (txn ${txnId})` : reference ? ` (e-transfer ref ${reference})` : ''}`);

  // The retainer payment IS the first milestone — record it as paid on the panel.
  // Best-effort, but never silent: when this fails the client portal goes on
  // showing their first milestone as unpaid even though the payment landed, and
  // a swallowed error left nobody able to see why.
  // keepMilestoneRow: the case starts on a PART-payment (team rule 2026-10-13 —
  // the balance is collected before submission). The caller has just written the
  // 'partial' row with its ledger; marking it paid here would erase the balance.
  // Decided by the caller's flag, never by re-reading the row (a read straight
  // after a write can lag, and a stale 'requested' would let 'paid' through).
  if (!keepMilestoneRow) {
    try { await require('./milestonePaymentService').patchPayment(lead.id, 0, { status: 'paid', paidAt: when, ...(txnId ? { txnId } : {}), ...(reference ? { reference, method: 'e-transfer' } : {}) }); }
    catch (e) { console.warn(`[Payment] Milestone 0 "paid" patch failed for lead ${lead.id} (${e.message}) — the client portal will still show it unpaid`); }
  }

  // Signed + paid ⇒ Retained. Best-effort (never block the payment record / Phase-1
  // trigger below). Placed BEFORE the clientMasterItemId guard so a signed+paid lead
  // whose handoff failed still gets the Lead funnel flip (it just skips "Retained by").
  try { await maybeMarkRetained(lead.id); }
  catch (e) { console.warn(`[Payment] maybeMarkRetained failed for lead ${lead.id}: ${e.message}`); }

  // 2. Client Master → Payment Status = "Paid" (Phase 1 trigger).
  if (!lead.clientMasterItemId) {
    console.warn(`[Payment] Lead ${lead.id} paid but has no clientMasterItemId — Phase 1 NOT triggered. ` +
      `Run the handoff (mark Retainer Signed) first, then re-trigger payment.`);
    // Pay-with-agreement (switch PAYMENT_REQUEST_AT_SEND): paying before signing is normal now — tell staff
    // the case opens at signing (today they get nothing). Only for a client who has not signed yet.
    if (require('./payAtSend').enabled() && !String(lead.retainerSigned || '').trim()) {
      try {
        await mondayApi.query(`mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
          { i: String(lead.id), b: require('./payAtSendTexts').NOTE_PAID_BEFORE_SIGNING });
      } catch (e) { console.warn(`[Payment] paid-before-signing note failed for lead ${lead.id}: ${e.message}`); }
    }
    return null;
  }
  // ACTIVATION GATE (meeting 2026-08-13): onboarding (Paid → Document
  // Collection → checklist + client emails) starts only when the client
  // signature AND the RCIC countersignature (for Documenso signings) are BOTH
  // in — a payment alone must never activate a case. The deferred advance
  // re-fires from ensureSignedState (client signs) and from
  // recordRetainerCountersignComplete (RCIC signs), whichever lands last.
  {
    // Fresh read before the gate: the countersign can complete while this
    // payment is being recorded — a stale snapshot must not make BOTH
    // triggers defer (the reconciler would still rescue in ≤15 min, but the
    // intake email should not wait that long).
    const freshLead = (await leadService.getLead(lead.id).catch(() => null)) || lead;
    const gate = require('./caseGateService').signatureGateForLead({ ...freshLead, retainerPaid: when || freshLead.retainerPaid || todayISO() });
    if (!gate.complete) {
      console.warn(`[Payment] Lead ${lead.id} paid but activation gate incomplete (missing: ${gate.missing.join(', ')}) — case advance deferred`);
      try {
        await mondayApi.query(
          `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
          { i: String(lead.id), b: `💵 <b>Retainer payment recorded.</b> Onboarding is on hold until the ${gate.missing.join(' and ')} ${gate.missing.length > 1 ? 'are' : 'is'} in — it starts automatically the moment the agreement is fully executed.` });
      } catch (_) { /* note is best-effort */ }
      return null;
    }
  }
  // It has just written the payment date itself, and a read straight after a
  // write can lag — so no re-check here (see advanceCaseToPaid).
  await advanceCaseToPaid(lead, when, { recheckPaid: false });
  return lead.clientMasterItemId;
}

// Activation waits longer than a staff click (leadMutex.LEAD_LOCK_WAIT_MS):
// it runs from webhooks nobody is watching, and a skipped activation is only
// picked up by the sync's next pass.
const ADVANCE_LOCK_WAIT_MS = 60000;

/**
 * Client Master → Payment Status "Paid" (+ confirmation date) — the Phase 1
 * onboarding trigger. Called from recordRetainerPaid on the normal signed→paid
 * order, and from handoffService.ensureSignedState for the deferred paid-first
 * order (payment landed before signing). Idempotent (same-label rewrite).
 */
async function advanceCaseToPaid(leadOrId, when, { recheckPaid = true } = {}) {
  const lead = (leadOrId && typeof leadOrId === 'object') ? leadOrId : await leadService.getLead(leadOrId);
  if (!lead || !lead.clientMasterItemId) return null;
  // Under the lead lock, so this re-check-then-write can never interleave with
  // an "Undo mark paid" (which holds the same lock until its change reads back).
  // Re-entrant for callers already holding it (Mark paid, the e-sign capture).
  // If the lock can't be had within a minute, skip: the sync activates a
  // genuinely paid client on its next pass.
  const r = await require('./leadMutex').withLeadLockOrSkip(lead.id, ADVANCE_LOCK_WAIT_MS, () => _advanceCaseToPaid(lead, when, { recheckPaid }));
  if (r && r.busy) {
    console.warn(`[Payment] Client record ${lead.id} busy — case ${lead.clientMasterItemId} not activated now; the status sync retries`);
    return null;
  }
  return r;
}

async function _advanceCaseToPaid(lead, when, { recheckPaid }) {
  // IDEMPOTENT: two triggers can race here (a delayed signing webhook after
  // the countersign trigger already advanced) — a second same-label "Paid"
  // write re-fires the Monday webhook, whose deferred-resume branch would
  // re-email the client. Read-before-write: already Paid = only the group
  // move (safe no-op), never a second write.
  try {
    const cur = await mondayApi.query(
      `query($id: ID!) { items(ids: [$id]) { column_values(ids: ["${CM.paymentStatus}"]) { text } } }`,
      { id: String(lead.clientMasterItemId) }
    );
    if (((cur?.items?.[0]?.column_values?.[0]?.text || '').trim()) === 'Paid') {
      console.log(`[Payment] Client Master ${lead.clientMasterItemId} already Paid — skipping re-write (idempotent advance)`);
      await require('./caseGateService').moveCaseToActiveGroup(lead.clientMasterItemId);
      // Already "Paid" can mean staff set it by hand BEFORE the agreement was
      // fully signed: onboarding was held then, and this last signature is its
      // only cue — no webhook fires again. Start it here, once (the service
      // proves the case was held and never started). Not awaited: it takes no
      // lead lock and re-reads Paid itself, so the client record (held here by
      // the e-sign capture or a staff Mark-paid click) is not kept waiting on
      // its reads. Its own try: the catch below would otherwise go on to
      // re-write "Paid".
      try {
        require('./onboardingResumeService').resumeIfOwed({ itemId: lead.clientMasterItemId, trigger: 'last-signature' })
          .catch((err) => console.warn(`[Payment] Held-onboarding check failed for CM ${lead.clientMasterItemId}: ${err.message}`));
      } catch (err) {
        console.warn(`[Payment] Held-onboarding check failed for CM ${lead.clientMasterItemId}: ${err.message}`);
      }
      return lead.clientMasterItemId;
    }
  } catch (err) {
    console.warn(`[Payment] Pre-advance status read failed for CM ${lead.clientMasterItemId}: ${err.message} — proceeding with the write`);
  }
  // RE-CHECK the payment at the point of no return. The caller's copy of the
  // lead can be seconds old, and in that window an admin can undo a payment that
  // was recorded in error — while "Paid" on the case starts onboarding, and the
  // intake email cannot be recalled. A failed re-read SKIPS rather than proceeds:
  // the 15-minute status sync re-derives the case and activates a genuinely paid
  // client on its next pass.
  if (recheckPaid) {
    let fresh = null;
    try { fresh = await leadService.getLead(lead.id); }
    catch (err) {
      console.warn(`[Payment] Re-check before activating case ${lead.clientMasterItemId} failed (${err.message}) — not activating now; the status sync retries`);
      return null;
    }
    if (!fresh || !String(fresh.retainerPaid || '').trim()) {
      console.warn(`[Payment] Lead ${lead.id} no longer has a retainer payment recorded — case ${lead.clientMasterItemId} NOT activated`);
      return null;
    }
  }
  const date = when || (lead.retainerPaid && String(lead.retainerPaid).trim()) || todayISO();
  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols) { id }
     }`,
    { boardId: String(clientMasterBoardId), itemId: String(lead.clientMasterItemId),
      cols: JSON.stringify({ [CM.paymentStatus]: { label: 'Paid' }, [CM.paymentConfDate]: { date } }) }
  );
  console.log(`[Payment] Client Master ${lead.clientMasterItemId} → Payment Status "Paid" (Phase 1 onboarding triggered)`);
  // Gate satisfied ⇒ the case graduates from the pending group to the active
  // Cases-board group (meeting 2026-08-13). Best-effort; a no-op for rows
  // already there.
  await require('./caseGateService').moveCaseToActiveGroup(lead.clientMasterItemId);
  return lead.clientMasterItemId;
}

// Legacy Square retainer webhook path (retainer is now collected by e-transfer, so
// this no longer fires for new leads — kept for any in-flight Square retainer order).
async function onSquareRetainerPaymentReceived(event, { fallbackLeadId } = {}) {
  const payment = extractCompletedPayment(event);
  if (!payment) return;
  const orderId = payment.order_id;
  const txnId   = payment.id;
  if (!orderId) { console.warn(`[Payment] Retainer payment ${txnId} has no order_id`); return; }

  const lead = await leadService.findByColumnValue('squareRetainerOrderId', orderId)
            || (fallbackLeadId ? await leadService.getLead(fallbackLeadId) : null);
  if (!lead) { console.warn(`[Payment] Retainer order ${orderId} (txn ${txnId}) matched no lead`); return; }
  return recordRetainerPaid(lead, { txnId });
}

/**
 * Create a Square retainer checkout and email the client the link.
 * @param {string} leadId
 * @param {object} opts
 * @param {number} opts.amountCents  retainer fee in cents CAD (required —
 *        per-client, from the Lead Board's "Retainer Fee (CAD)" column).
 */
async function sendRetainerPaymentLink(leadId, { amountCents, label } = {}) {
  const bookingService = require('./bookingService');
  const amount = Number.isFinite(amountCents) ? Math.round(amountCents) : 0;
  if (amount <= 0) throw new Error('Retainer fee amount required (pass a positive amountCents)');

  const lead = await leadService.getLead(leadId);
  if (!lead) throw new Error(`Lead ${leadId} not found`);

  const { url } = await bookingService.createCheckout({
    leadId, amount, description: label || 'TDOT Immigration — Retainer Fee', type: 'retainer',
  });

  // Staff-visible backup of the link on the lead BEFORE the email attempt —
  // a spammed/failed email must never leave the link existing only in Square.
  try {
    const dollars = (amount / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
      { itemId: String(leadId),
        body: `💳 <b>Retainer payment link generated</b> (${esc(dollars)})<br>` +
              `<a href="${esc(url)}">${esc(url)}</a><br>` +
              (String(lead.email || '').trim()
                ? `Emailed to ${esc(lead.email)} automatically. If the client didn't receive it, this link can be re-shared — it stays valid until paid.`
                : `<b>NOT emailed — there is no client email.</b> Share this link with the client yourself (WhatsApp / text); it stays valid until paid.`) }
    );
  } catch (err) {
    console.warn(`[Payment] Payment-link backup note failed for ${leadId}: ${err.message}`);
  }

  if (lead.email) {
    const dollars = (amount / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
    const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
      <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
        <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">Your retainer payment</h1></div>
      <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
        <p>Hi ${esc((lead.fullName || 'there').split(' ')[0])},</p>
        <p>Thank you for signing your retainer agreement. To begin work on your file, please complete your ${label ? `first payment (<b>${esc(label)}</b>)` : 'retainer payment'} of <strong>${dollars}</strong>:</p>
        <p><a href="${esc(url)}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none">Pay your retainer securely</a></p>
        <p style="color:${BRAND.mutedOnLight};font-size:13px;margin-top:24px">Once your payment is received, we'll begin onboarding right away.</p>
        ${require('../utils/clientContact').replyNoticeHtml('case', { margin: '16px 0 0' })}
      </div></div>`;
    try {
      // retired sender (no caller) — wording + Reply-To only, no case-subject read added
      await microsoftMail.sendEmail({ to: lead.email, subject: 'Your TDOT Immigration retainer payment link', html, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO });
    } catch (err) {
      // The link is preserved (Square + the backup note above), so no lock — but
      // make the failed delivery VISIBLE so staff re-share, not just a log line.
      console.warn(`[Payment] Retainer payment email FAILED for lead ${leadId}: ${err.message}`);
      try {
        await mondayApi.query(
          `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
          { itemId: String(leadId),
            body: `⚠ <b>Payment-link email FAILED to send</b> — the client has NOT received it. Please ` +
                  `re-share the link above with the client. (error: ${esc(err.message)})` }
        );
      } catch (_) { /* note is best-effort */ }
    }
  }

  console.log(`[Payment] Retainer payment link processed for lead ${leadId} (${(amount / 100)} CAD)`);
  return url;
}

/** Best-effort Monday note on a lead item. */
async function postLeadNote(leadId, body) {
  try {
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
      { itemId: String(leadId), body }
    );
  } catch (err) { console.warn(`[Retained] note failed for ${leadId}: ${err.message}`); }
}

// Resolve a Monday user id from an email. Caches only DEFINITIVE results (a
// resolved id, or a confirmed "no such user"). A transient lookup FAILURE returns
// null WITHOUT caching, so the next retention retries instead of the process being
// permanently poisoned into skipping the "Retained by" (RBAC) write.
const _userIdByEmail = new Map();
async function resolveMondayUserIdByEmail(email) {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return null;
  if (_userIdByEmail.has(key)) return _userIdByEmail.get(key);
  let id;
  try {
    const data = await mondayApi.query(
      `query($emails: [String!]) { users(emails: $emails) { id email } }`, { emails: [key] });
    const users = (data && data.users) || [];
    const u = users.find((x) => String(x.email || '').toLowerCase() === key) || users[0];
    id = u && u.id != null ? String(u.id) : null; // definitive: resolved id or confirmed absent
  } catch (err) {
    console.warn(`[Retained] Monday user lookup failed for ${key} (not caching — will retry): ${err.message}`);
    return null; // transient — do NOT cache, so a later retention retries
  }
  _userIdByEmail.set(key, id);
  return id;
}

/**
 * Set the Client Master "Retained by" people column to the retaining consultant
 * (which also grants them RBAC visibility of the case). Best-effort and
 * non-destructive: never overwrites an existing assignment, and no-ops if the
 * consultant can't be resolved to a Monday user.
 */
async function setRetainedBy(lead) {
  if (!lead || !lead.clientMasterItemId) return { ok: false, reason: 'no-case' };
  const { resolveConsultant } = require('../../config/consultantRouting');
  const consultant = resolveConsultant(lead);
  const userId = consultant.mondayUserId || await resolveMondayUserIdByEmail(consultant.email);
  if (!userId || !Number.isFinite(Number(userId))) {
    console.warn(`[Retained] No valid Monday user id for consultant ${consultant.name} (${consultant.email}) — "Retained by" not set on CM ${lead.clientMasterItemId}`);
    return { ok: false, reason: 'no-user' };
  }

  // Don't stomp an existing "Retained by" assignment (staff may have set it).
  // FAIL CLOSED: if the current-value read fails, treat the column as possibly
  // occupied and SKIP the write — a transient read error must never overwrite a
  // human-set assignment (this column drives RBAC case visibility).
  try {
    const cur = await mondayApi.query(
      `query($id: [ID!]) { items(ids: $id) { column_values(ids: ["${CM.retainedBy}"]) { value } } }`,
      { id: [String(lead.clientMasterItemId)] });
    const raw = cur && cur.items && cur.items[0] && cur.items[0].column_values && cur.items[0].column_values[0] && cur.items[0].column_values[0].value;
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && Array.isArray(parsed.personsAndTeams) && parsed.personsAndTeams.length) {
      console.log(`[Retained] CM ${lead.clientMasterItemId} already has "Retained by" — leaving as-is`);
      return { ok: true, already: true };
    }
  } catch (err) {
    console.warn(`[Retained] Could not verify existing "Retained by" on CM ${lead.clientMasterItemId} (${err.message}) — skipping to avoid overwriting a manual assignment`);
    return { ok: false, reason: 'read-failed' };
  }

  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols) { id }
     }`,
    { boardId: String(clientMasterBoardId), itemId: String(lead.clientMasterItemId),
      cols: JSON.stringify({ [CM.retainedBy]: { personsAndTeams: [{ id: Number(userId), kind: 'person' }] } }) }
  );
  console.log(`[Retained] CM ${lead.clientMasterItemId} "Retained by" → ${consultant.name} (user ${userId})`);
  return { ok: true, userId, consultant: consultant.name };
}

/**
 * The single authority for the terminal "Retained" state: a client is retained
 * once the retainer agreement is BOTH signed and paid — whichever lands last.
 * Called from both events (recordRetainerPaid and retainerService2.onRetainerSigned),
 * so ordering doesn't matter and a late signing can't downgrade a paid client.
 * Idempotent on both writes. Concurrent calls for the same lead collapse to one
 * execution (mirrors retainerService2._sendInFlight), so two near-simultaneous
 * webhooks can't produce a duplicate "Client retained" note. Returns a summary.
 * @param {string|object} leadOrId
 */
const _retainInFlight = new Map(); // leadId → Promise (collapse concurrent flips)
async function maybeMarkRetained(leadOrId) {
  const key = String((leadOrId && typeof leadOrId === 'object') ? leadOrId.id : leadOrId);
  if (_retainInFlight.has(key)) return _retainInFlight.get(key);
  const p = _doMaybeMarkRetained(leadOrId);
  _retainInFlight.set(key, p);
  try { return await p; } finally { _retainInFlight.delete(key); }
}

async function _doMaybeMarkRetained(leadOrId) {
  const lead = (leadOrId && typeof leadOrId === 'object') ? leadOrId : await leadService.getLead(leadOrId);
  if (!lead) return { ok: false, reason: 'no-lead' };
  const signed = Boolean(String(lead.retainerSigned || '').trim());
  const paid   = Boolean(String(lead.retainerPaid || '').trim());
  if (!(signed && paid)) return { ok: false, retained: false, signed, paid };

  // 1. Lead funnel → clean terminal "Retained" (idempotent; only writes on change).
  const wasRetained = lead.conversionStatus === 'Retained';
  if (!wasRetained) {
    await leadService.updateLead(lead.id, { conversionStatus: 'Retained' });
    await postLeadNote(lead.id,
      '🎉 <b>Client retained</b> — retainer agreement signed and payment received. Conversion status set to "Retained".');
    console.log(`[Retained] Lead ${lead.id} → Retained (signed ${lead.retainerSigned}, paid ${lead.retainerPaid})`);
  }

  // 2. Client Master → "Retained by" the retaining consultant (best-effort; also
  //    grants RBAC visibility). Idempotent + non-destructive inside setRetainedBy.
  let retainedBy = null;
  if (lead.clientMasterItemId) {
    try { retainedBy = await setRetainedBy(lead); }
    catch (err) { console.warn(`[Retained] "Retained by" write failed for lead ${lead.id} → CM ${lead.clientMasterItemId}: ${err.message}`); }
  }
  return { ok: true, retained: true, statusChanged: !wasRetained, retainedBy };
}

module.exports = {
  onSquareRetainerPaymentReceived, recordRetainerPaid, advanceCaseToPaid, sendRetainerPaymentLink,
  extractCompletedPayment, maybeMarkRetained, setRetainedBy, resolveMondayUserIdByEmail,
  _resetRetainedCaches: () => _userIdByEmail.clear(), // test hook (the cache is stable in prod)
};
