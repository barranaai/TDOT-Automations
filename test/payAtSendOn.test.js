'use strict';
/**
 * Pay-with-agreement (PAYMENT_REQUEST_AT_SEND=on, texts approved) — the first-milestone payment email
 * goes right after a SUCCESSFUL agreement send. Plan: q18-pay-with-agreement-plan.md, decisions D1–D8.
 * Monday, mail, Documenso and OneDrive are the in-memory world of test/helpers/payAtSendCapture.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { makeWorld, BASE_LEAD } = require('./helpers/payAtSendCapture');
const PAS = require('../src/services/payAtSend');
const PT = require('../src/services/payAtSendTexts');
const ROOT = path.join(__dirname, '..');
const R = (p) => require(path.join(ROOT, p));

const PAYS = (o) => JSON.stringify(o);
const REQ = (over = {}) => ({ status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02', ...over });
const REQUEST_NOTE_RE = /E-transfer request (?:sent|re-issued)/;   // the auto-cancel branch's match (BR rules :113)

async function on(fn, { approved = true } = {}) {
  process.env.PAYMENT_REQUEST_AT_SEND = 'on';
  PAS._setTextApprovedForTests(approved);
  const W = makeWorld(ROOT);
  try { return await fn(W); }
  finally {
    await new Promise((r) => setTimeout(r, 20));
    W.restore();
    process.env.PAYMENT_REQUEST_AT_SEND = '';
    delete process.env.RETAINER_ENGINE;
    PAS._setTextApprovedForTests(null);
  }
}
const emails = (W) => W.out.filter((o) => o.kind === 'email');
const payEmails = (W) => emails(W).filter((o) => /^Your TDOT Immigration payment —/.test(o.subject));
const notes = (W) => W.out.filter((o) => o.kind === 'monday').map((o) => String((o.v && (o.v.b || o.v.body)) || ''));
const row0 = (W) => JSON.parse(W.final().milestonePayments || '{}')[0] || {};
const rs2 = () => R('src/services/retainerService2');
const ms = () => R('src/services/milestonePaymentService');

// ─── when the payment email goes out ─────────────────────────────────────────

test('1. Retain & send (Documenso): agreement first, then the payment email; row requested + emailed:true; the note matches and says "Emailed to"', () => on(async (W) => {
  W.put();
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'sent');
  const doc = W.out.find((o) => o.kind === 'documenso');
  assert.equal(doc.message, PT.DOCUMENSO_MESSAGE_ONE_SIGNER, 'D3: one line in the sign message');
  assert.equal(doc.subject, 'Your TDOT Immigration retainer agreement — please sign', 'subject unchanged');
  const pe = payEmails(W);
  assert.equal(pe.length, 1);
  assert.ok(W.out.indexOf(doc) < W.out.indexOf(pe[0]), 'the agreement goes first');
  assert.equal(pe[0].to, 'asha@example.com');
  assert.equal(pe[0].subject, 'Your TDOT Immigration payment — M1 admin', 'the subject base the reminders point to');
  assert.match(pe[0].html, /Your first payment — M1 admin/);
  assert.match(pe[0].html, /You can pay now or after you sign\. Your file starts once both are done\./);
  assert.match(pe[0].html, /TDOT-77001-M1/);
  assert.ok(!/send your receipt/.test(pe[0].html), 'D8: no receipt promise while receipts are off');
  assert.equal(pe[0].replyTo, require('../src/utils/clientContact').CLIENT_REPLY_TO, 'reply-to info@');
  assert.equal(pe[0].tag.kind, 'payment-request', 'tracked (Emails tab, send log)');
  const r0 = row0(W);
  assert.equal(r0.status, 'requested'); assert.equal(r0.emailed, true); assert.equal(r0.amountCents, 113000); assert.equal(r0.reference, 'TDOT-77001-M1');
  const n = notes(W).find((x) => REQUEST_NOTE_RE.test(x));
  assert.ok(n && n.includes('Emailed to asha@example.com'));
  assert.ok(n.includes('(sent with the retainer agreement)'));
}));

test('1b. receipts switched on: the receipt line is back (D8 / P13)', () => on(async (W) => {
  process.env.PAYMENT_RECEIPT_EMAILS = '1';
  W.put();
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.match(payEmails(W)[0].html, /Once we receive your e-transfer we'll confirm it and send your receipt\./);
}));

test('2. plain-email fallback: step 3 says the details come separately; the payment email follows the stamp', () => on(async (W) => {
  W.docOn = false; W.put();
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'sent');
  const [agreement, pay] = emails(W);
  assert.equal(agreement.subject, 'Your TDOT Immigration retainer agreement');
  assert.ok(agreement.html.includes(PT.fallbackStep3Html('admstdot@gmail.com')));
  assert.ok(!agreement.html.includes('We will email you the exact amount'));
  assert.equal(pay.subject, 'Your TDOT Immigration payment — M1 admin');
  const stamp = W.out.findIndex((o) => o.kind === 'updateLead' && o.fields.retainerSent);
  assert.ok(stamp >= 0 && stamp < W.out.indexOf(pay), 'after the stamp');
}));

test('2b. the agreement send FAILED (fallback email down): no payment email, row untouched', () => on(async (W) => {
  W.docOn = false; W.mailFail = true; W.put();
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'failed'); assert.equal(r.firstPayment, undefined);
  assert.equal(payEmails(W).length, 0);
  assert.deepEqual(row0(W), {});
}));

test('2c. Documenso fails, the email fallback goes: exactly one payment email', () => on(async (W) => {
  W.put();
  W.mods.documenso.sendForSignature = async () => { throw new Error('documenso down'); };
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent');
  assert.equal(payEmails(W).length, 1);
}));

test('3. paid at the desk (row paid): no payment email, no payment note, the sign message has no payment line', () => on(async (W) => {
  W.put({ retainerPaid: '2026-12-01', milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-01', method: 'e-transfer' } }) });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.firstPayment, 'paid');
  assert.equal(W.out.find((o) => o.kind === 'documenso').message, PT.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL);
  assert.equal(payEmails(W).length, 0);
  assert.equal(notes(W).filter((n) => /E-transfer|payment/i.test(n) && !/Retainer agreement sent/.test(n)).length, 0, 'silent');
}));

test('3b. ALREADY_PAID (paid date, row pending): silent. PART_PAID: exactly one ℹ note', () => on(async (W) => {
  W.put({ retainerPaid: '2026-12-01' });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.firstPayment, 'paid');
  assert.equal(payEmails(W).length, 0);
  assert.equal(notes(W).filter((n) => n.startsWith('ℹ')).length, 0);
}).then(() => on(async (W) => {
  W.put({ milestonePayments: PAYS({ 0: { status: 'partial', l: [{ a: 50000, d: '2026-12-01', r: '', b: 'X', v: false, t: '2026-12-01T10:00Z' }] } }) });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.firstPayment, 'part-paid');
  assert.equal(payEmails(W).length, 0);
  const info = notes(W).filter((n) => n.startsWith('ℹ'));
  assert.equal(info.length, 1);
  assert.match(info[0], /First-milestone payment email NOT sent with the agreement — A part-payment is already on file/);
})));

test('4. no payment email when no agreement goes out: not Retain, no fee, held plan, held co-signer, already sent', () => on(async (W) => {
  for (const [over, status, setup] of [
    [{ outcome: 'Follow-Up' }, 'not-retain'],
    [{ retainerFee: '' }, 'no-fee'],
    [{}, 'held', () => { process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = false; }],
    [{ inviterName: 'Ravi', inviterEmail: '' }, 'held-cosigner', () => { process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true; }],
    [{ retainerSent: '2026-12-02' }, 'already'],
  ]) {
    W.out.length = 0; delete process.env.RETAINER_ENGINE; W.twoSigners = false;
    if (setup) setup();
    W.put(over);
    const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
    assert.equal(r.status, status, JSON.stringify(over));
    assert.equal(payEmails(W).length, 0, status);
    assert.equal(r.firstPayment, undefined);
  }
}));

test('4b. case deleted / no deadline / not Retain at send time: no payment email (the at-send step re-checks)', () => on(async (W) => {
  W.put({ caseDeleted: '2026-12-01 by X' });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'skipped');
  assert.equal(payEmails(W).length, 0);
  W.out.length = 0;
  process.env.DEADLINE_REQUIRED = 'on';
  W.put();
  const r2 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r2.status, 'no-deadline');
  assert.equal(payEmails(W).length, 0);
  process.env.DEADLINE_REQUIRED = 'off';
  // the outcome changed between the agreement send and the payment step
  W.out.length = 0;
  W.put();
  const origUpdate = W.mods.leadService.updateLead;
  W.mods.leadService.updateLead = async (id, f, o) => { await origUpdate(id, f, o); if (f.retainerSent) W.store.set('777001', { ...W.final(), outcome: 'Not Wanted' }); };
  const r3 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r3.firstPayment, 'skipped');
  assert.equal(payEmails(W).length, 0);
}));

test('no first payment can be worked out: the agreement still goes, staff get the note, no payment email', () => on(async (W) => {
  W.put({ retainerMilestones: JSON.stringify([{ label: 'M1', amountCents: 0, locked: true }]) });
  const realRows = W.mods.planBuilder.buildRetainerPlan;
  W.mods.planBuilder.buildRetainerPlan = (l, o) => ({ ...realRows(l, o), schedule: { rows: [] } });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'no-row');
  assert.ok(notes(W).includes(PT.NOTE_NO_FIRST_PAYMENT));
  assert.equal(payEmails(W).length, 0);
  assert.equal(W.out.find((o) => o.kind === 'documenso').message, PT.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL, 'the sign message promises nothing');
}));

test('5. Void & re-issue: the requested row is REPLACED (current amount, same reference) and a fresh email goes with the new agreement', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }), milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }) });
  const r = await rs2().voidAndReissueRetainer('777001');
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'replaced');
  const r0 = row0(W);
  assert.equal(r0.status, 'requested'); assert.equal(r0.amountCents, 113000); assert.equal(r0.reference, 'TDOT-77001-M1'); assert.equal(r0.replacedFromCents, 90000); assert.equal(r0.emailed, true);
  assert.equal(payEmails(W).length, 1);
  const n = notes(W).find((x) => REQUEST_NOTE_RE.test(x));
  assert.match(n, /E-transfer request re-issued/);
  assert.match(n, /The earlier amount \$900\.00 is replaced\./);
  assert.match(n, /Emailed to asha@example\.com/);
  // the lead lock is the one _doVoidAndReissue holds — no nested lock (the run did not deadlock)
}));

test('5b. Void & re-issue with the same amount (e.g. a wrong email fixed): still replaced, the note says so', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02', email: 'new@example.com', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }), milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  await rs2().voidAndReissueRetainer('777001');
  assert.equal(payEmails(W)[0].to, 'new@example.com');
  assert.match(notes(W).find((x) => REQUEST_NOTE_RE.test(x)), /same amount, same reference/);
}));

test('5c. Void & re-issue over a PAID or PART-PAID first payment: untouched, no email; P11 note when the amount changed', () => on(async (W) => {
  const paid = { status: 'paid', amountCents: 90000, reference: 'TDOT-77001-M1', paidAt: '2026-12-02' };
  W.put({ retainerSent: '2026-12-02', retainerPaid: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }), milestonePayments: PAYS({ 0: paid }) });
  const r = await rs2().voidAndReissueRetainer('777001');
  assert.equal(r.firstPayment, 'paid');
  assert.deepEqual(row0(W), paid);
  assert.equal(payEmails(W).length, 0);
  assert.ok(notes(W).includes(PT.noteReissuePaidDiffers({ oldDollars: '$900.00', newDollars: '$1,130.00' })));
  W.out.length = 0;
  const part = { status: 'partial', amountCents: 113000, reference: 'TDOT-77001-M1', l: [{ a: 50000, d: '2026-12-01', r: '', b: 'X', v: false, t: '2026-12-01T10:00Z' }] };
  W.put({ retainerSent: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }), milestonePayments: PAYS({ 0: part }) });
  const r2 = await rs2().voidAndReissueRetainer('777001');
  assert.equal(r2.firstPayment, 'part-paid');
  assert.deepEqual(row0(W), part);
  assert.equal(payEmails(W).length, 0);
  assert.equal(notes(W).filter((n) => /Re-issued agreement: the first payment changed/.test(n)).length, 0, 'same amount: no P11 note');
}));

test('6 / D2. a fee edit (Monday column or app) while unsigned with a payment email out: NO client email, one staff note naming both amounts', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02', retainerFee: '3000', milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }) });
  // the fee webhook (phase2.js) fires both at once
  await Promise.all([rs2().maybeSendRetainerAgreement('777001'), rs2().maybeSendRetainerPaymentLink('777001', { warnIfSent: true })]);
  assert.equal(emails(W).length, 0, 'nothing to the client');
  const n = notes(W);
  assert.equal(n.length, 1);
  assert.equal(n[0], PT.noteHeldAmountStale({ oldDollars: '$900.00', newDollars: '$1,130.00', reference: 'TDOT-77001-M1' }));
  assert.deepEqual(row0(W), REQ({ amountCents: 90000, emailed: true }), 'the row is untouched');
}));

test('6b. a fee edit while unsigned with the SAME first payment: no note, no email; the :850 gate stays signed-only (an unsigned pending row is never sent by a fee edit)', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  await rs2().maybeSendRetainerPaymentLink('777001', { warnIfSent: true });
  assert.equal(W.out.filter((o) => o.kind === 'monday' || o.kind === 'email').length, 0);
  W.put({ retainerSent: '2026-12-02', milestonePayments: '{}' });
  await rs2().maybeSendRetainerPaymentLink('777001', { warnIfSent: true });
  assert.equal(emails(W).length, 0, 'P3: a pending row on an unsigned client is not sent by a fee edit');
}));

test('6c / D2. a milestone amend while unsigned: noteIfHeldAmountStale posts the note; saveRetainerSelections calls it', () => on(async (W) => {
  const lead = W.put({ retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ({ amountCents: 90000 }) }) });
  assert.equal(await PAS.noteIfHeldAmountStale(lead), true);
  assert.equal(emails(W).length, 0);
  assert.equal(await PAS.noteIfHeldAmountStale({ ...lead, retainerSigned: '2026-12-03' }), false, 'signed: the old amend note covers it');
  assert.equal(await PAS.noteIfHeldAmountStale({ ...lead, milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: false }) }) }), false, 'an email that never went: nothing is held');
  // saveRetainerSelections (an amend after the agreement went out) posts it — behaviour, not source
  const reg = R('src/services/caseTypeRegistryService');
  const o1 = reg.getCaseTypes;
  reg.getCaseTypes = async () => ['Study permit'];
  try {
    W.out.length = 0;
    W.put({ retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }) });
    const value = { template: 'pa', annexCode: 'A1', feeCents: 200000, hstRate: 13,
      milestones: [{ label: 'M1 admin (Non-Refundable)', amountCents: 150000, trigger: 'Retainer Confirmed', locked: true }, { label: 'M2 filing', amountCents: 50000, trigger: 'Internal Review' }] };
    const r = await R('src/services/consultantPortalService').applyAction({ leadId: '777001', action: 'saveRetainerSelections', value, amend: true, staffName: 'G' });
    assert.equal(r.ok, true);
    assert.ok(notes(W).includes(PT.noteHeldAmountStale({ oldDollars: '$900.00', newDollars: '$1,695.00', reference: 'TDOT-77001-M1' })), JSON.stringify(notes(W)));
    assert.equal(emails(W).length, 0);
  } finally { reg.getCaseTypes = o1; }
}));

test('THE FEE WEBHOOK RACE on an unsent Retain lead: one payment email, no misleading "already emailed" note', () => on(async (W) => {
  W.put({ retainerFee: '2000' });
  await Promise.all([rs2().maybeSendRetainerAgreement('777001'), rs2().maybeSendRetainerPaymentLink('777001', { warnIfSent: true })]);
  assert.equal(payEmails(W).length, 1);
  assert.equal(notes(W).filter((n) => /already emailed|changing the Retainer Fee|holds a payment email/.test(n)).length, 0);
}));

test('7. signing after the at-send request: no second email. 7b. the at-send email had FAILED: it is sent at signing (P2)', () => on(async (W) => {
  W.put();
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(payEmails(W).length, 1);
  W.store.set('777001', { ...W.final(), retainerSigned: '2026-12-05' });
  await rs2().onRetainerSigned('777001');
  assert.equal(payEmails(W).length, 1, 'the signing net sees it already went');
}).then(() => on(async (W) => {
  W.put();
  W.mailFail = true;
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(row0(W).emailed, false);
  W.mailFail = false;
  W.store.set('777001', { ...W.final(), retainerSigned: '2026-12-05' });
  await rs2().onRetainerSigned('777001');
  const ok = payEmails(W);
  assert.equal(ok.length, 2, 'the failed try + the signing net');
  assert.equal(row0(W).emailed, true);
  assert.doesNotMatch(ok[1].html, /Your first payment/, 'signed now: the usual wording');
})));

test('8. the payment email FAILED at send: the note says NOT emailed (never "Emailed to"); emailed:false; the staff button shows and re-sends', () => on(async (W) => {
  W.docOn = true; W.put();
  W.mailFail = true;
  const sendEmail = W.mods.mail.sendEmail;
  // the agreement (Documenso) is fine; only our payment email fails
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.firstPayment, 'not-emailed');
  const n = notes(W).find((x) => REQUEST_NOTE_RE.test(x));
  assert.ok(n.includes(PT.NOTE_NOT_EMAILED_FAILED));
  assert.ok(!n.includes('Emailed to'));
  assert.equal(row0(W).emailed, false);
  const st = ms().milestoneStates(W.final(), '', [])[0];
  assert.equal(st.status, 'requested'); assert.equal(st.emailed, false); assert.equal(st.sendDetails, true);
  W.mailFail = false;
  const cps = R('src/services/consultantPortalService');
  const res = await cps.applyAction({ leadId: '777001', action: 'sendMilestoneEtransferRequest', value: '0', staffName: 'G' });
  assert.match(res.message, /emailed to the client/);
  assert.equal(row0(W).emailed, true);
  assert.equal(ms().milestoneStates(W.final(), '', [])[0].sendDetails, false);
  assert.equal(W.mods.mail.sendEmail, sendEmail);
}));

test('8b. a client with no email: no re-send loop — the request reads requested, the note says there is no client email', () => on(async (W) => {
  W.put({ email: '' });
  const r = await ms().sendMilestoneEtransferRequest('777001', 0);
  assert.equal(r.emailed, false);
  assert.match(notes(W)[0], /NOT emailed — there is no client email/);
  await assert.rejects(ms().sendMilestoneEtransferRequest('777001', 0), /already sent/);
  assert.equal(ms().milestoneStates(W.final(), '', [])[0].sendDetails, false);
}));

test('9. double click / concurrent calls: one email', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02' });
  const results = await Promise.allSettled([ms().sendMilestoneEtransferRequest('777001', 0), ms().sendMilestoneEtransferRequest('777001', 0), rs2().maybeSendRetainerAgreement('777001')]);
  assert.equal(payEmails(W).length, 1);
  assert.equal(results.filter((x) => x.status === 'fulfilled' && x.value && x.value.ok).length, 1);
}));

test('a payment recorded while the request is being claimed is never written over (fresh read inside the queue)', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02' });
  const first = ms().patchPayment('777001', 0, { status: 'paid', paidAt: '2026-12-04', method: 'e-transfer' });
  const req = ms().sendMilestoneEtransferRequest('777001', 0).catch((e) => e);
  await first;
  const e = await req;
  assert.ok(e instanceof Error && /already paid/.test(e.message));
  assert.equal(row0(W).status, 'paid');
  assert.equal(payEmails(W).length, 0);
}));

test('10 / D6. two signers: the sign message names the main client; the payment email goes to the main client only', () => on(async (W) => {
  process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true;
  W.put({ inviterName: 'Ravi Sponsor', inviterEmail: 'ravi@example.com', inviterAddress: '2 Main', inviterPhone: '555' });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent');
  const doc = W.out.find((o) => o.kind === 'documenso');
  assert.equal(doc.signers.length, 2);
  assert.equal(doc.message, PT.documensoMessageTwoSigners('Asha'));
  assert.match(doc.message, /Asha will also get a separate email from us with the first payment details/);
  assert.ok(!/emailed you/.test(doc.message), 'never "you" — the sponsor reads it too');
  assert.deepEqual(payEmails(W).map((e) => e.to), ['asha@example.com']);
}));

test('11. undo paid after an at-send request goes back to requested (keeping emailed); a WITHDRAWN row is never revived', () => {
  const u = require('../src/services/paymentUndoService');
  const back = u.restoredEntry('777001', 0, { status: 'paid', requestedAt: '2026-12-02', amountCents: 113000, emailed: true });
  assert.equal(back.status, 'requested'); assert.equal(back.emailed, true);
  const w = u.restoredEntry('777001', 0, { status: 'paid', paidAt: '2026-12-09', withdrawn: { at: '2026-12-08T10:00Z', requestedAt: '2026-12-02' } });
  assert.deepEqual(w, { status: 'pending', withdrawn: { at: '2026-12-08T10:00Z', requestedAt: '2026-12-02' } });
});

test('withdrawFirstRequest (for the cancel branch): requested → pending with withdrawn{at,requestedAt}; paid/partial untouched; requestProvenFromRow', () => on(async (W) => {
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: true }), 1: { status: 'pending' } }) });
  assert.equal(PAS.requestProvenFromRow(row0(W)), true);
  const r = await PAS.withdrawFirstRequest('777001');
  assert.deepEqual(r, { withdrawn: true, status: 'pending' });
  const r0 = row0(W);
  assert.equal(r0.status, 'pending');
  assert.equal(r0.requestedAt, undefined); assert.equal(r0.emailed, undefined);
  assert.equal(r0.withdrawn.requestedAt, '2026-12-02'); assert.match(r0.withdrawn.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
  assert.equal(r0.reference, 'TDOT-77001-M1', 'the reference stays (a late payment still reconciles)');
  assert.equal(PAS.requestProvenFromRow(r0), false);
  // undo-paid after a payment on a withdrawn row: never "requested" again
  assert.equal(require('../src/services/paymentUndoService').restoredEntry('777001', 0, { ...r0, status: 'paid' }).status, 'pending');
  // the portal: no payment ask on a withdrawn row
  const st = ms().milestoneStates(W.final(), '', [])[0];
  assert.equal(st.withdrawn, true); assert.equal(st.sendDetails, false);
  // paid / partial: never touched
  for (const row of [{ status: 'paid', paidAt: '2026-12-03' }, { status: 'partial', l: [{ a: 1, d: '2026-12-01' }] }]) {
    W.put({ milestonePayments: PAYS({ 0: row }) });
    assert.equal((await PAS.withdrawFirstRequest('777001')).withdrawn, false);
    assert.deepEqual(row0(W), row);
  }
  // a re-request after the withdraw (Retain & send after a cancel): a fresh request, the withdrawn mark goes
  W.put({ milestonePayments: PAYS({ 0: r0 }) });
  await ms().sendMilestoneEtransferRequest('777001', 0);
  assert.equal(row0(W).status, 'requested'); assert.equal(row0(W).withdrawn, undefined); assert.equal(row0(W).emailed, true);
}));

test('withdraw never overwrites a Square payment landing at the same time (one queue)', () => on(async (W) => {
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  const pay = ms().patchPayment('777001', 0, { status: 'paid', paidAt: '2026-12-04', txnId: 'sq1' });
  const wd = PAS.withdrawFirstRequest('777001');
  await Promise.all([pay, wd]);
  assert.equal(row0(W).status, 'paid');
  assert.equal(row0(W).txnId, 'sq1');
  assert.equal((await wd).withdrawn, false);
}));

test('requestProvenFromRow: legacy rows (no emailed field) are unknown — read the notes', () => {
  assert.equal(PAS.requestProvenFromRow(REQ()), null);
  assert.equal(PAS.requestProvenFromRow(REQ({ emailed: false })), false);
  assert.equal(PAS.requestProvenFromRow(REQ({ emailed: true })), true);
  assert.equal(PAS.requestProvenFromRow({ status: 'pending', emailed: true, requestedAt: 'x' }), false);
  assert.equal(PAS.requestProvenFromRow(null), false);
});

test('12. portal before signing: "First payment — you can pay now or after you sign"; after signing: "Due now"; a withdrawn row: no ask', () => {
  const cp = require('../src/services/clientPortalService');
  const snap = (payments) => ({ clientName: 'A', caseRef: '2026-SP-1', caseType: 'Study Permit', caseSubType: null, caseStage: 'Pre-Onboarding', accessToken: 't',
    qReadinessPct: 0, qCompletionStatus: '', docCounts: { total: 0, received: 0, reviewed: 0, rework: 0, missing: 0 }, reworkDocs: [], totalMembers: 1, submittedMembers: 0,
    journey: cp.clientStage('Pre-Onboarding'), timeline: [], payments });
  const rows = [{ index: 0, label: 'M1', totalCents: 113000, status: 'requested', reference: 'TDOT-1-M1', due: false }];
  const before = cp.buildPortalPage(snap({ etransferEmail: 'e@x', milestones: rows, signed: false }));
  assert.ok(before.includes('First payment — you can pay now or after you sign'));
  assert.ok(before.includes('TDOT-1-M1'), 'the instructions stay');
  const after = cp.buildPortalPage(snap({ etransferEmail: 'e@x', milestones: rows, signed: true }));
  assert.ok(!after.includes('you can pay now or after you sign') && after.includes('Due now'));
  const wd = cp.buildPortalPage(snap({ etransferEmail: 'e@x', milestones: [{ index: 0, label: 'M1', totalCents: 113000, status: 'pending', due: true, withdrawn: true }] }));
  assert.ok(!wd.includes('we will email you the e-Transfer details'));
  assert.ok(!wd.includes('Due now'));
});

test('12b. the case cockpit tells the portal whether the client signed — only while on (behaviour, not source)', async () => {
  const ls = R('src/services/leadService');
  const cps = R('src/services/consultantPortalService');
  const cc = R('src/services/caseCockpitService');
  const o1 = ls.findByColumnValue, o2 = cps.getRetainerPlan;
  let signedCol = '';
  ls.findByColumnValue = async () => ({ ...BASE_LEAD(), retainerSigned: signedCol });
  cps.getRetainerPlan = async () => ({ retainerFee: '2000', feeSet: true, saved: true, milestonePayments: [], currentCaseStage: '' });
  try {
    let r = await cc.getLeadExtras('cm1', 'REF');
    assert.ok(!('signed' in r.payments), 'off: the key is not there at all');
    process.env.PAYMENT_REQUEST_AT_SEND = 'on'; PAS._setTextApprovedForTests(true);
    r = await cc.getLeadExtras('cm1', 'REF');
    assert.equal(r.payments.signed, false);
    signedCol = '2026-12-03';
    r = await cc.getLeadExtras('cm1', 'REF');
    assert.equal(r.payments.signed, true);
    PAS._setTextApprovedForTests(false);
    r = await cc.getLeadExtras('cm1', 'REF');
    assert.ok(!('signed' in r.payments), 'on, the text gate stubbed closed (a version whose texts are not approved): as off');
  } finally { ls.findByColumnValue = o1; cps.getRetainerPlan = o2; process.env.PAYMENT_REQUEST_AT_SEND = ''; PAS._setTextApprovedForTests(null); }
});

test('15. both-gated: paid before signing never opens the case or marks Retained; staff get the note (G2)', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02' });
  const cm = await R('src/services/paymentService').recordRetainerPaid('777001', { reference: 'R1', paidAt: '2026-12-04' });
  assert.equal(cm, null);
  assert.ok(notes(W).includes(PT.NOTE_PAID_BEFORE_SIGNING));
  assert.equal(W.final().conversionStatus, undefined, 'Retained is left to the both-gated flip');
}));

test('G3 / D8. at signing, a client who paid first gets the calm note (not "the date may be wrong")', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-05', retainerPaid: '2026-12-03', milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-03', reference: 'TDOT-77001-M1' } }) });
  await rs2().onRetainerSigned('777001');
  const n = notes(W);
  assert.deepEqual(n, [PT.noteCalmPaidFirst('2026-12-03')]);
  assert.equal(payEmails(W).length, 0);
}));

test('D4. the outcome leaves Retain while the payment email is out and unpaid: one staff note, no client email', () => on(async (W) => {
  W.put({ outcome: 'Follow-Up', retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  assert.equal(await PAS.onOutcomeLeftRetain('777001'), true);
  assert.deepEqual(notes(W), [PT.noteOutcomeLeftRetain({ outcome: 'Follow-Up', dollars: '$1,130.00', reference: 'TDOT-77001-M1' })]);
  assert.equal(emails(W).length, 0);
  for (const over of [{ outcome: 'Retain' }, { retainerPaid: '2026-12-03' }, { retainerSigned: '2026-12-03' }, { milestonePayments: '{}' }]) {
    W.put({ outcome: 'Not Wanted', retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ() }), ...over });
    assert.equal(await PAS.onOutcomeLeftRetain('777001'), false, JSON.stringify(over));
  }
}));

test('D4 via the Lead Board webhook: an Outcome change posts the note only while on; Retain posts nothing; a CLEARED outcome counts once the agreement went out', async () => {
  const express = require('express');
  const http = require('http');
  const C = require('../src/data/newLeadsBoard.json').columns;
  const rs = R('src/services/retainerService2');
  const oRetain = rs.onOutcomeRetain;
  rs.onOutcomeRetain = async () => {};
  const app = express(); app.use(R('src/routes/phase2'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const post = (label) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ event: { columnId: C.outcome, pulseId: 777001, value: label == null ? null : { label: { text: label } } } });
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, path: '/webhook/lead', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject); req.end(body);
  });
  const run = async (W, outcome, label) => {
    W.put({ outcome, retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
    await post(label);
    await new Promise((r) => setTimeout(r, 60));
    return notes(W).filter((n) => /Payment details are out/.test(n));
  };
  try {
    // off: not a note
    process.env.PAYMENT_REQUEST_AT_SEND = '';
    let W = makeWorld(ROOT);
    try { assert.deepEqual(await run(W, 'Follow-Up', 'Follow-Up'), []); } finally { W.restore(); }
    await on(async (W2) => {
      assert.equal((await run(W2, 'Follow-Up', 'Follow-Up')).length, 1, 'on: one note');
    });
    await on(async (W2) => {
      assert.deepEqual(await run(W2, 'Retain', 'Retain'), [], 'Retain: nothing');
    });
    await on(async (W2) => {
      const n = await run(W2, '', null);
      assert.equal(n.length, 1, 'a cleared outcome after the agreement went out counts');
      assert.ok(n[0].includes('“(blank)”'));
    });
  } finally { rs.onOutcomeRetain = oRetain; await new Promise((r) => srv.close(r)); }
});

test('D4: a blank outcome with NO agreement sent (a direct client asked by hand) is not "left Retain"', () => on(async (W) => {
  W.put({ outcome: '', retainerSent: '', milestonePayments: PAYS({ 0: REQ() }) });
  assert.equal(await PAS.onOutcomeLeftRetain('777001'), false);
  const na = require('../src/services/needsAttentionService');
  const L = BASE_LEAD();
  const entries = na.detect({ cases: [], now: Date.parse('2026-12-15T15:00:00Z'), leads: [
    { ...L, id: '9101', fullName: 'Blank Unsent', outcome: '', milestonePayments: PAYS({ 0: REQ() }) },
    { ...L, id: '9102', fullName: 'Blank Sent', outcome: '', retainerSent: '2026-12-10', milestonePayments: PAYS({ 0: REQ() }) },
  ] });
  assert.equal(entries.filter((e) => e.client === 'Blank Unsent').length, 0);
  const e = entries.find((x) => x.client === 'Blank Sent');
  assert.equal(e.kind, 'pay-out-not-retain');
  assert.ok(e.why.includes('“(blank)”'));
}));

test('D4 + D5 on Needs attention: payment out / outcome not Retain is listed; paid first inside the 7-day window is NOT; after it, "Paid first, still not signed"', () => on(async () => {
  const na = require('../src/services/needsAttentionService');
  const L = BASE_LEAD();
  const now = Date.parse('2026-12-15T15:00:00Z');
  const leads = [
    { ...L, id: '9005', fullName: 'Grace Over', retainerSent: '2026-12-09', retainerPaid: '2026-12-09', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e5' }) },
    { ...L, id: '9002', fullName: 'Past Window', retainerSent: '2026-11-20', retainerPaid: '2026-11-21', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e2' }) },
    { ...L, id: '9003', fullName: 'Paper Paid', retainerSent: '2026-11-20', retainerPaid: '2026-11-21' },
    { ...L, id: '9006', fullName: 'Signed In Documenso', retainerSent: '2026-11-20', retainerPaid: '2026-11-21', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e6', clientSignedVia: 'documenso' }) },
    { ...L, id: '9004', fullName: 'Left Retain', outcome: 'Follow-Up', retainerSent: '2026-12-10', milestonePayments: PAYS({ 0: REQ() }) },
    { ...L, id: '9007', fullName: 'Still Retain', retainerSent: '2026-12-10', milestonePayments: PAYS({ 0: REQ() }) },
  ];
  const entries = na.detect({ cases: [], leads, now });
  const by = (n) => entries.filter((e) => e.client === n);
  assert.equal(by('Grace Over').length, 0, 'D5: inside the 7-day sign window, paying first is normal');
  const past = by('Past Window')[0];
  assert.equal(past.kind, 'paid-not-signed');
  assert.match(past.why, /^Paid first, still not signed — chase the signature\./);
  assert.equal(past.todo, PT.NA_PAID_FIRST_TODO);
  assert.match(by('Paper Paid')[0].why, /has a Retainer Paid date/, 'no e-sign envelope: the old wording');
  const out = by('Left Retain')[0];
  assert.equal(out.kind, 'pay-out-not-retain');
  assert.equal(out.todo, PT.NA_OUT_NOT_RETAIN_TODO);
  assert.match(out.todo, /^Payment details are out — tell the client not to pay, or set Retain again\./);
  assert.equal(by('Still Retain').length, 0);
  assert.equal(na.kindInfo('pay-out-not-retain').label, PT.NA_OUT_NOT_RETAIN_LABEL);
  // shown to admins / every-case viewers only (no case row), and its group appears only when it holds a line
  assert.ok(na.shapeFor(out, { isAdmin: true }));
  assert.equal(na.shapeFor(out, { isAdmin: false, scope: 'own', email: 'x@y' }), null);
}));

test('Needs attention reads the facts off the shared lead list too (leadSnapshot PAY), whether — never amounts', () => {
  const snap = require('../src/services/leadSnapshot');
  const facts = PAS.payFactsFromRaw({ milestonePayments: PAYS({ 0: REQ() }), retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e' }) });
  assert.deepEqual(facts, { m1Requested: true, clientEnvelopePending: true });
  const lead = {}; Object.defineProperty(lead, snap.PAY, { value: { m1Requested: true, clientEnvelopePending: false }, enumerable: false });
  assert.deepEqual(PAS.payFactsOf(lead), { m1Requested: true, clientEnvelopePending: false });
  assert.deepEqual(JSON.parse(JSON.stringify(lead)), {}, 'never on a page');
});

// ─── staff texts / pages ──────────────────────────────────────────────────────

test('record page: the fee message drops "(once signed)"; direct-client texts when the earlier email failed (P14)', () => on(async (W) => {
  W.put({ outcome: '', retainerFee: '' });
  const cps = R('src/services/consultantPortalService');
  const r = await cps.applyAction({ leadId: '777001', action: 'retainerFee', value: '2500', staffName: 'G' });
  assert.equal(r.message, PT.feeSetMessage('2500'));
  assert.ok(!/once signed/.test(r.message));
  const lead = { ...BASE_LEAD(), milestonePayments: PAYS({ 0: REQ({ emailed: false }) }) };
  assert.equal(cps.directSignedMessage({ ...lead, retainerSigned: '2026-12-05' }), PT.DIRECT_SIGNED_NOT_EMAILED);
  assert.match(cps.directSignPreview(lead), new RegExp('^' + PT.DIRECT_PREVIEW_NOT_EMAILED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(cps.directSignedMessage({ ...BASE_LEAD(), milestonePayments: PAYS({ 0: REQ({ emailed: true }) }), retainerSigned: '2026-12-05' }), /already emailed/);
}));

test('Retain & send: the staff message says what happened to the payment email', () => on(async (W) => {
  const reg = R('src/services/caseTypeRegistryService');
  const cps = R('src/services/consultantPortalService');
  const o1 = reg.getCaseTypes, o2 = cps.notifyOutcomeChange;
  reg.getCaseTypes = async () => ['Study permit'];
  cps.notifyOutcomeChange = async () => ({ sent: false });
  try {
    W.put({ outcome: '' });
    let r = await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' });
    assert.equal(r.message, PT.RETAIN_SENT_WITH_PAYMENT);
    W.put({ outcome: '', retainerPaid: '2026-12-01', milestonePayments: PAYS({ 0: { status: 'paid' } }) });
    r = await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' });
    assert.equal(r.message, PT.RETAIN_SENT_ALREADY_PAID);
    W.put({ outcome: '' });
    const orig = W.mods.mail.sendEmail;
    W.mods.mail.sendEmail = async (m) => { if (/payment/.test(m.subject)) throw new Error('down'); return orig(m); };
    r = await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' });
    assert.equal(r.message, PT.RETAIN_SENT_PAYMENT_NOT_EMAILED);
  } finally { reg.getCaseTypes = o1; cps.notifyOutcomeChange = o2; }
}));

test('staff pages: "Send e-transfer details" once the agreement is out / when the email did not go out; walk-in confirm line; the emitted scripts parse', () => {
  const vm = require('vm');
  const check = (html) => { for (const m of html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]); return html; };
  const build = () => ({
    consult: check(require('../src/routes/adminConsultation').buildDetailHTML('777001', {})),
    cockpit: check(require('../src/routes/adminCase').buildCockpitHTML('2026-SP-777')),
  });
  const off = build();
  assert.ok(!off.consult.includes('m.sendDetails') && !off.cockpit.includes('m.sendDetails') && !off.consult.includes('payAtSendConfirm'));
  process.env.PAYMENT_REQUEST_AT_SEND = 'on'; PAS._setTextApprovedForTests(true);
  try {
    const onp = build();
    assert.ok(onp.consult.includes("if(!reqBtn&&m.sendDetails) reqBtn='<button class=\"btn\" type=\"button\" data-msp-req=\"'+m.index+'\">'+ICONS.mail+' '+escHtml(" + JSON.stringify(PT.BUTTON_SEND_DETAILS) + ")+'</button>';"),
      'the button name comes from the one text module');
    assert.ok(onp.cockpit.includes('|| m.legacySent || m.sendDetails) && !(m.index === 0 && L.retainerPaid)'));
    assert.ok(onp.cockpit.includes("(m.legacySent ? 'Send e-Transfer details' : m.sendDetails ? escHtml(" + JSON.stringify(PT.BUTTON_SEND_DETAILS) + ") : 'Send e-Transfer request')"),
      'the case page: the same button name from the text module (the legacy label stays as it was)');
    assert.ok(onp.consult.includes("confirmMsg+((LAST_DETAIL&&LAST_DETAIL.payAtSendConfirm)?'\\n\\n'+LAST_DETAIL.payAtSendConfirm:'')"));
    // the milestone rows carry the flag: pending + agreement out, unsigned → the button
    const rows = ms().milestoneStates({ ...BASE_LEAD(), retainerSent: '2026-12-02' }, '', []);
    assert.equal(rows[0].sendDetails, true); assert.equal(rows[1].sendDetails, false);
    assert.equal(ms().milestoneStates({ ...BASE_LEAD() }, '', [])[0].sendDetails, false, 'no agreement out yet');
    assert.equal(ms().milestoneStates({ ...BASE_LEAD(), retainerSent: '2026-12-02', retainerPaid: '2026-12-01' }, '', [])[0].sendDetails, false, 'paid: never');
  } finally { process.env.PAYMENT_REQUEST_AT_SEND = ''; PAS._setTextApprovedForTests(null); }
});

test('the request email before signing is the first-payment wording; milestones 2..N and signed clients keep today\'s wording', () => on(async (W) => {
  W.put({ retainerSent: '2026-12-02' });
  await ms().sendMilestoneEtransferRequest('777001', 1);
  assert.match(payEmails(W)[0].html, /Payment due — M2 filing/);
  assert.match(payEmails(W)[0].html, /is now due/);
}));

// ─── review fixes (money / off / spec reviews of 927bdc9) ─────────────────────

const M1_150 = JSON.stringify([
  { label: 'M1 admin', amountCents: 150000, trigger: 'Retainer Confirmed', locked: true },
  { label: 'M2 filing', amountCents: 50000, trigger: 'Internal Review' },
]);
const REISSUE_LEAD = (over = {}) => ({ retainerSent: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }),
  milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }), ...over });

test('money HIGH 1. a re-issued payment email says it REPLACES the earlier one (and its amount); the sign message says so too', () => on(async (W) => {
  W.put(REISSUE_LEAD());
  await rs2().voidAndReissueRetainer('777001');
  const pe = payEmails(W);
  assert.equal(pe.length, 1);
  assert.ok(pe[0].html.includes(PT.firstPaymentReplacesHtml('$900.00')), 'names the earlier amount');
  assert.match(pe[0].html, /This replaces our earlier payment email for \$900\.00\.<\/b> Please pay this amount only\./);
  assert.equal(W.out.find((o) => o.kind === 'documenso').message, PT.DOCUMENSO_MESSAGE_ONE_SIGNER_REISSUE);
  // same amount (a wrong email fixed): the same-amount wording
  W.out.length = 0;
  W.put(REISSUE_LEAD({ milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) }));
  await rs2().voidAndReissueRetainer('777001');
  assert.ok(payEmails(W)[0].html.includes(PT.firstPaymentReplacesHtml('')));
  assert.match(payEmails(W)[0].html, /The amount and reference are the same\./);
  // two signers on a re-issue: the two-signer replace wording
  W.out.length = 0;
  process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true;
  W.put(REISSUE_LEAD({ inviterName: 'Ravi Sponsor', inviterEmail: 'ravi@example.com', inviterAddress: '2 Main', inviterPhone: '555' }));
  await rs2().voidAndReissueRetainer('777001');
  assert.equal(W.out.find((o) => o.kind === 'documenso').message, PT.documensoMessageTwoSignersReissue('Asha'));
}));

test('money HIGH 1. a first send has no "replaces" paragraph; a re-issue over a row never requested gets the plain sign message', () => on(async (W) => {
  W.put();
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.ok(!/This replaces our earlier payment email/.test(payEmails(W)[0].html));
  W.out.length = 0;
  W.put(REISSUE_LEAD({ milestonePayments: '{}' }));
  await rs2().voidAndReissueRetainer('777001');
  assert.equal(W.out.find((o) => o.kind === 'documenso').message, PT.DOCUMENSO_MESSAGE_ONE_SIGNER);
  assert.ok(!/This replaces our earlier payment email/.test(payEmails(W)[0].html));
}));

test('money MEDIUM 2. Void & re-issue whose new agreement did NOT go out: staff are told the client still holds the earlier payment email', () => on(async (W) => {
  W.put(REISSUE_LEAD({ retainerFee: '' }));   // the new send is held (no fee)
  const r = await rs2().voidAndReissueRetainer('777001');
  assert.notEqual(r.status, 'sent');
  assert.ok(notes(W).includes(PT.noteVoidedRequestStillOut({ dollars: '$900.00', reference: 'TDOT-77001-M1' })));
  assert.equal(payEmails(W).length, 0);
  // the earlier email never went (emailed:false) or it is paid: no such note
  for (const over of [{ milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: false }) }) }, { retainerPaid: '2026-12-03' }]) {
    W.out.length = 0;
    W.put(REISSUE_LEAD({ retainerFee: '', ...over }));
    await rs2().voidAndReissueRetainer('777001');
    assert.equal(notes(W).filter((n) => /still holds the earlier payment email/.test(n)).length, 0, JSON.stringify(over));
  }
}));

test('money MEDIUM 2. re-issue whose new plan has no first payment: the note says the earlier payment email is still out', () => on(async (W) => {
  W.put(REISSUE_LEAD());
  const realRows = W.mods.planBuilder.buildRetainerPlan;
  W.mods.planBuilder.buildRetainerPlan = (l, o) => ({ ...realRows(l, o), schedule: { rows: [] } });
  const r = await rs2().voidAndReissueRetainer('777001');
  assert.equal(r.firstPayment, 'no-row');
  assert.ok(notes(W).includes(PT.noteNoFirstPaymentStale({ dollars: '$900.00', reference: 'TDOT-77001-M1' })));
  assert.ok(!notes(W).includes(PT.NOTE_NO_FIRST_PAYMENT));
}));

test('money MEDIUM 3. a fee/milestone change WHILE the agreement is being sent: no payment email for an amount the agreement does not state; staff note to re-issue', () => on(async (W) => {
  W.put();
  const orig = W.mods.documenso.sendForSignature;
  W.mods.documenso.sendForSignature = async (p) => { W.store.get('777001').retainerMilestones = M1_150; return orig(p); };
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'amount-changed');
  assert.equal(payEmails(W).length, 0);
  assert.ok(notes(W).includes(PT.noteAmountChangedDuringSend({ agreedDollars: '$1,130.00', nowDollars: '$1,695.00' })));
  assert.notEqual(row0(W).status, 'requested');
  // no change during the send: sent as usual (agreedCents matches)
  W.out.length = 0; W.mods.documenso.sendForSignature = orig;
  W.put();
  assert.equal((await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true })).firstPayment, 'sent');
}));

test('money LOW 4. a payment date written meanwhile (Square) stops the request at the fresh read: no "please pay" email', () => on(async (W) => {
  W.put();
  const get = W.mods.leadService.getLead;
  let n = 0;
  W.mods.leadService.getLead = async (id) => { const l = await get(id); if (++n === 1) W.store.get('777001').retainerPaid = '2026-12-04'; return l; };
  await assert.rejects(ms().sendMilestoneEtransferRequest('777001', 0), (e) => e.code === 'ALREADY_PAID' && e.badRequest === true);
  W.mods.leadService.getLead = get;
  assert.equal(payEmails(W).length, 0);
  assert.notEqual(row0(W).status, 'requested');
}));

test('money LOW 5. a withdrawn mark under a LATER request never hides it: undo-paid restores "requested"; milestoneStates shows withdrawn only on a pending row', () => {
  const u = require('../src/services/paymentUndoService');
  const w = { at: '2026-12-08T10:00Z', requestedAt: '2026-12-02' };
  const back = u.restoredEntry('777001', 0, { status: 'paid', requestedAt: '2026-12-10', amountCents: 113000, withdrawn: w });
  assert.equal(back.status, 'requested'); assert.equal(back.requestedAt, '2026-12-10');
  assert.deepEqual(u.restoredEntry('777001', 0, { status: 'paid', withdrawn: w }), { status: 'pending', withdrawn: w }, 'no later request: stays withdrawn');
  const st = (row) => ms().milestoneStates({ ...BASE_LEAD(), milestonePayments: PAYS({ 0: row }) }, '', [])[0];
  assert.equal(st({ status: 'requested', requestedAt: '2026-12-10', withdrawn: w }).withdrawn, undefined);
  assert.equal(st({ status: 'paid', withdrawn: w }).withdrawn, undefined);
  assert.equal(st({ status: 'pending', withdrawn: w }).withdrawn, true);
});

test('money LOW 6 / spec MEDIUM 1. the at-send step FAILS: staff get a note and the Retain & send message says the payment email did not go', () => on(async (W) => {
  W.put();
  const upd = W.mods.leadService.updateLead;
  W.mods.leadService.updateLead = async (id, f, o) => { if (f && /"requested"/.test(String(f.milestonePayments || ''))) throw new Error('Monday rate limit'); return upd(id, f, o); };
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  W.mods.leadService.updateLead = upd;
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'not-emailed');
  assert.ok(notes(W).includes(PT.NOTE_AT_SEND_ERROR));
  assert.equal(payEmails(W).length, 0);
  // the email went but the request NOTE failed: counted as sent, no false alarm
  W.out.length = 0; W.put();
  const q = W.mods.mondayApi.query;
  W.mods.mondayApi.query = async (qq, v) => { if (v && /E-transfer request/.test(String(v.b || ''))) throw new Error('Monday down'); return q(qq, v); };
  const r2 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  W.mods.mondayApi.query = q;
  assert.equal(r2.firstPayment, 'sent');
  assert.equal(payEmails(W).length, 1);
  assert.ok(!notes(W).includes(PT.NOTE_AT_SEND_ERROR));
}));

test('money LOW 6. Retain & send maps every at-send outcome to a staff message (error, already, amount-changed)', () => on(async (W) => {
  const reg = R('src/services/caseTypeRegistryService');
  const cps = R('src/services/consultantPortalService');
  const o1 = reg.getCaseTypes, o2 = cps.notifyOutcomeChange, o3 = PAS.requestFirstAtSend;
  reg.getCaseTypes = async () => ['Study permit'];
  cps.notifyOutcomeChange = async () => ({ sent: false });
  try {
    const expect = { error: PT.RETAIN_SENT_PAYMENT_NOT_EMAILED, already: PT.RETAIN_SENT_PAYMENT_EARLIER, 'amount-changed': PT.RETAIN_SENT_AMOUNT_CHANGED };
    for (const [fp, msg] of Object.entries(expect)) {
      W.put({ outcome: '' });
      PAS.requestFirstAtSend = async () => fp;
      const r = await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' });
      assert.equal(r.message, msg, fp);
    }
  } finally { reg.getCaseTypes = o1; cps.notifyOutcomeChange = o2; PAS.requestFirstAtSend = o3; }
}));

test('spec MEDIUM 2. re-issue over a first payment PAID without a request (no amount on the row): the P11 note still comes', () => on(async (W) => {
  W.put(REISSUE_LEAD({ retainerPaid: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-02', method: 'e-transfer' } }) }));
  const r = await rs2().voidAndReissueRetainer('777001');
  assert.equal(r.firstPayment, 'paid');
  assert.ok(notes(W).includes(PT.noteReissuePaidUnknown({ newDollars: '$1,130.00' })));
  assert.equal(payEmails(W).length, 0);
  // a ledger-paid row (desk payment recorded with an amount): the amount is known → the "changed from" note
  W.out.length = 0;
  W.put(REISSUE_LEAD({ retainerPaid: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-02', marked: { at: '2026-12-02T10:00Z' }, l: [{ a: 90000, d: '2026-12-02', r: '', b: 'X', v: false, t: '2026-12-02T10:00Z' }] } }) }));
  await rs2().voidAndReissueRetainer('777001');
  assert.ok(notes(W).includes(PT.noteReissuePaidDiffers({ oldDollars: '$900.00', newDollars: '$1,130.00' })), JSON.stringify(notes(W)));
}));

test('spec LOW 6. the "Along with your retainer agreement" wording only once an agreement went out', () => on(async (W) => {
  W.put();   // no retainerSent
  await ms().sendMilestoneEtransferRequest('777001', 0);
  assert.match(payEmails(W)[0].html, /Payment due — M1 admin/);
  assert.ok(!/Along with your retainer agreement/.test(payEmails(W)[0].html));
  W.out.length = 0;
  W.put({ retainerSent: '2026-12-02' });
  await ms().sendMilestoneEtransferRequest('777001', 0);
  assert.match(payEmails(W)[0].html, /Along with your retainer agreement/);
}));

test('spec LOW 4. the client words never claim the payment email already went (it is sent after the agreement)', () => {
  for (const t of [PT.DOCUMENSO_MESSAGE_ONE_SIGNER, PT.DOCUMENSO_MESSAGE_ONE_SIGNER_REISSUE, PT.documensoMessageTwoSigners('Asha'), PT.documensoMessageTwoSignersReissue('Asha'), PT.fallbackStep3Html('e@x')]) {
    assert.ok(!/We’ve (also )?emailed/.test(t), t);
    assert.match(t, /will also get a separate email|You’ll also get a separate email/);
  }
});

test('every new text: plain words — never "credits"', () => {
  const all = JSON.stringify(Object.values(PT).map((v) => (typeof v === 'function' ? v('X', 'Y') + v({ oldDollars: '1', newDollars: '2', reference: 'R', outcome: 'O', dollars: '3' }) : v)));
  assert.ok(!/credit/i.test(all));
});

// ─── the sign-email line is true in every case (final verifier, gaps a + b) ───────────────────────────

const TWO_SIGNERS = { inviterName: 'Ravi Sponsor', inviterEmail: 'ravi@example.com', inviterAddress: '2 Main', inviterPhone: '555' };
const docMsg = (W) => (W.out.find((o) => o.kind === 'documenso') || {}).message;

test('gap a. case deleted: the sign message promises NO payment email (none goes), staff get one note; two signers too; the email fallback keeps today\'s step 3', () => on(async (W) => {
  W.put({ caseDeleted: '2026-12-01 by X' });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'skipped');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL);
  assert.equal(payEmails(W).length, 0);
  assert.equal(notes(W).filter((n) => n === PT.NOTE_AT_SEND_CASE_DELETED).length, 1);
  // two signers
  W.out.length = 0;
  process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true;
  W.put({ caseDeleted: '2026-12-01 by X', ...TWO_SIGNERS });
  const r2 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r2.status, 'sent'); assert.equal(r2.firstPayment, 'skipped');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL);
  assert.equal(notes(W).filter((n) => n === PT.NOTE_AT_SEND_CASE_DELETED).length, 1);
  // the plain-email fallback: no "separate email" promise
  W.out.length = 0; delete process.env.RETAINER_ENGINE; W.twoSigners = false; W.docOn = false;
  W.put({ caseDeleted: '2026-12-01 by X' });
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  const agreement = emails(W).find((e) => e.subject === 'Your TDOT Immigration retainer agreement');
  assert.ok(!agreement.html.includes(PT.fallbackStep3Html('admstdot@gmail.com')));
  assert.ok(agreement.html.includes('We will email you the exact amount'));
  assert.equal(payEmails(W).length, 0);
  // a deleted case WITH a Client Master row is not "deleted" for this rule: the email goes, no note
  W.out.length = 0; W.docOn = true;
  W.put({ caseDeleted: '2026-12-01 by X', clientMasterItemId: '999' });
  const r4 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r4.firstPayment, 'sent');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_ONE_SIGNER);
  assert.equal(notes(W).filter((n) => n === PT.NOTE_AT_SEND_CASE_DELETED).length, 0);
}));

test('gap b. the client already holds an emailed, unpaid request for the same amount: nothing new goes, the sign message says "already emailed"; two signers name the main client', () => on(async (W) => {
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.status, 'sent'); assert.equal(r.firstPayment, 'already');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_ONE_SIGNER_ALREADY);
  assert.equal(docMsg(W), 'Please review and sign your retainer agreement. We’ve already emailed you your first payment details. You can pay now or after you sign. Thank you — TDOT Immigration.');
  assert.equal(payEmails(W).length, 0);
  // a legacy row (no emailed field) is held too — the at-send step never re-sends it
  W.out.length = 0;
  W.put({ milestonePayments: PAYS({ 0: REQ() }) });
  assert.equal((await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true })).firstPayment, 'already');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_ONE_SIGNER_ALREADY);
  // two signers: names the main client, never "you"
  W.out.length = 0;
  process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true;
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: true }) }), ...TWO_SIGNERS });
  const r2 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r2.firstPayment, 'already');
  assert.equal(docMsg(W), PT.documensoMessageTwoSignersAlready('Asha'));
  assert.equal(docMsg(W), 'Please review and sign your retainer agreement. We’ve already emailed Asha the first payment details. The payment can be made now or after signing. Thank you — TDOT Immigration.');
  assert.ok(!/emailed you|separate email/.test(docMsg(W)));
  assert.equal(payEmails(W).length, 0);
  // the plain-email fallback says the same
  W.out.length = 0; delete process.env.RETAINER_ENGINE; W.twoSigners = false; W.docOn = false;
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) });
  await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  const agreement = emails(W).find((e) => e.subject === 'Your TDOT Immigration retainer agreement');
  assert.ok(agreement.html.includes(PT.fallbackStep3AlreadyHtml('admstdot@gmail.com')));
  assert.ok(!agreement.html.includes(PT.fallbackStep3Html('admstdot@gmail.com')) && !agreement.html.includes('We will email you the exact amount'));
  assert.equal(payEmails(W).length, 0);
}));

test('gap b. a held request for ANOTHER amount: nothing goes, so no payment line; an email that never went (emailed:false) goes again with the usual line', () => on(async (W) => {
  W.put({ milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }) });
  const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r.firstPayment, 'already');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_NO_PAYMENT_EMAIL);
  assert.equal(payEmails(W).length, 0);
  W.out.length = 0;
  W.put({ milestonePayments: PAYS({ 0: REQ({ emailed: false }) }) });
  const r2 = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  assert.equal(r2.firstPayment, 'sent');
  assert.equal(docMsg(W), PT.DOCUMENSO_MESSAGE_ONE_SIGNER);
  assert.equal(payEmails(W).length, 1);
}));

test('one predicate: the sign line promises a payment email exactly when the at-send step sends one', () => on(async (W) => {
  const cases = [
    {}, { caseDeleted: '2026-12-01 by X' }, { caseDeleted: '2026-12-01 by X', clientMasterItemId: '9' },
    { retainerPaid: '2026-12-01' },
    { milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-01' } }) },
    { milestonePayments: PAYS({ 0: REQ({ emailed: true }) }) }, { milestonePayments: PAYS({ 0: REQ() }) },
    { milestonePayments: PAYS({ 0: REQ({ emailed: false }) }) }, { milestonePayments: PAYS({ 0: REQ({ amountCents: 90000, emailed: true }) }) },
  ];
  for (const over of cases) {
    W.out.length = 0;
    W.put(over);
    const lead = await R('src/services/leadService').getLead('777001');
    const promised = PAS.willRequestFirst(lead);
    const r = await rs2().maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
    assert.equal(r.status, 'sent', JSON.stringify(over));
    assert.equal(promised, r.firstPayment === 'sent' || r.firstPayment === 'replaced', JSON.stringify(over));
    assert.equal(promised, payEmails(W).length === 1, JSON.stringify(over));
    assert.equal(promised, /separate email/.test(docMsg(W)), JSON.stringify(over));
  }
  // the at-send step reads its skip rules from the same predicate
  for (const [over, why] of [[{ caseDeleted: 'x' }, 'case-deleted'], [{ outcome: 'Follow-Up' }, 'not-retain'], [{ retainerSigned: '2026-12-01' }, 'signed'], [{}, '']]) {
    assert.equal(PAS.atSendSkip({ ...require('./helpers/payAtSendCapture').BASE_LEAD(), ...over }), why);
  }
  assert.equal(PAS.atSendSkip(null), 'no-lead');
}));
