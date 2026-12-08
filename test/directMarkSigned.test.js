'use strict';

// "Mark retainer signed" on a direct-retainer client (option B, 2026-12-08, real case
// 2026-FMWP-011): a direct client with a BLANK outcome is marked signed without
// setting Retain (Retain would email a new agreement). Any other outcome on a direct
// client still refuses; a non-direct lead with a blank outcome still refuses as before.

process.env.DEADLINE_REQUIRED = '0';

const test   = require('node:test');
const assert = require('node:assert/strict');

const portal      = require('../src/services/consultantPortalService');
const leadService = require('../src/services/leadService');
const mondayApi   = require('../src/services/mondayApi');
const ms          = require('../src/services/milestonePaymentService');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

function directLead(extra = {}) {
  return {
    id: '1', email: 'c@example.com', fullName: 'Test Client', outcome: '', directClient: 'Yes',
    clientMasterItemId: '900', retainerSigned: '', retainerPaid: '', conversionStatus: '',
    ...extra,
  };
}

async function mark(lead, { rows } = {}) {
  let wrote = null; const notes = [];
  const restore = [
    stub(leadService, 'getLead', async () => lead),
    stub(leadService, 'updateLead', async (id, f) => { wrote = f; }),
    stub(mondayApi, 'query', async (q, v) => { if (v && v.b) notes.push(v.b); return {}; }),
  ];
  if (rows) restore.push(stub(ms, 'scheduleRows', () => rows));
  try {
    const r = await portal.applyAction({ leadId: '1', action: 'retainerSigned', value: '2026-12-08' });
    return { r, wrote, notes };
  } finally { restore.forEach((x) => x()); }
}

async function refused(lead) {
  let wrote = null;
  const restore = [
    stub(leadService, 'getLead', async () => lead),
    stub(leadService, 'updateLead', async (id, f) => { wrote = f; }),
    stub(mondayApi, 'query', async () => ({})),
  ];
  try {
    await assert.rejects(portal.applyAction({ leadId: '1', action: 'retainerSigned', value: '2026-12-08' }), (e) => {
      assert.equal(e.badRequest, true); refused.last = e.message; return true;
    });
    assert.equal(wrote, null, 'a refusal writes nothing');
    return refused.last;
  } finally { restore.forEach((x) => x()); }
}

test('direct client, blank outcome, already PAID: writes the date only (never the outcome) and says onboarding starts', async () => {
  const { r, wrote } = await mark(directLead({ retainerPaid: '2026-12-01' }));
  assert.equal(r.ok, true);
  assert.deepEqual(wrote, { retainerSigned: '2026-12-08' }, 'only the signed date — no Outcome, no agreement');
  assert.match(r.message, /payment is already recorded/);
  assert.match(r.message, /Document Collection/);
  assert.match(r.message, /Your case is ready/);
  assert.match(r.message, /No payment request is sent/);
  assert.doesNotMatch(r.message, /being created|payment link/);
});

test('direct client marked by the OLD marker (Source "Direct Retainer") is treated the same', async () => {
  const { r, wrote } = await mark(directLead({ directClient: '', sourceChannel: 'Direct Retainer', retainerPaid: '2026-12-01' }));
  assert.equal(r.ok, true);
  assert.equal(wrote.retainerSigned, '2026-12-08');
  assert.match(r.message, /Your case is ready/);
});

test('direct client, blank outcome, NOT paid: says the first payment request is emailed (amount) and the case starts on payment', async () => {
  const { r, wrote } = await mark(directLead(), { rows: [{ label: 'Milestone 1', totalCents: 113000 }] });
  assert.equal(r.ok, true);
  assert.equal(wrote.retainerSigned, '2026-12-08');
  assert.match(r.message, /first payment request \(\$1,130\.00 by e-transfer\) is being emailed/);
  assert.match(r.message, /case starts once you record that payment/);
});

test('direct client, NOT paid: no fee / already requested / part-paid / no email each say what really happens', async () => {
  let m = (await mark(directLead(), { rows: [] })).r.message;
  assert.match(m, /No retainer fee is set, so no payment request was sent/);
  m = (await mark(directLead({ milestonePayments: JSON.stringify({ 0: { status: 'requested' } }) }), { rows: [{ totalCents: 1000 }] })).r.message;
  assert.match(m, /already emailed to the client, so no new email goes out/);
  m = (await mark(directLead({ milestonePayments: JSON.stringify({ 0: { status: 'partial' } }) }), { rows: [{ totalCents: 1000 }] })).r.message;
  assert.match(m, /Part of the first payment is already recorded/);
  m = (await mark(directLead({ email: '' }), { rows: [{ totalCents: 1000 }] })).r.message;
  assert.match(m, /There is no client email, so the first payment request .* is NOT emailed/);
});

test('direct client, paid, but a countersign envelope exists: says the case starts once the consultant countersigns', async () => {
  const { r } = await mark(directLead({ retainerPaid: '2026-12-01', retainerCountersign: JSON.stringify({ envelopeId: 'E1' }) }));
  assert.match(r.message, /as soon as the consultant countersigns/);
});

test('direct client with any outcome set (not Retain) is refused — clear it, never "set Retain"', async () => {
  for (const outcome of ['Not Wanted', 'Follow-Up', 'Newsletter', 'Don’t Retain — Not Wanted', 'something odd']) {
    const msg = await refused(directLead({ outcome }));
    assert.match(msg, new RegExp(`outcome is “${outcome}”`));
    assert.match(msg, /clear the Outcome cell on this client’s row in Monday \(the app cannot clear it here\)/);
    assert.match(msg, /Do not set it to “Retain”/);
    if (/Not Wanted/.test(outcome)) assert.match(msg, /also on the Not Wanted list — remove them from that list too/);
    else assert.doesNotMatch(msg, /Not Wanted list/);
  }
  // "Webinar" reads as a blank outcome (parseItem) — still refused, and named.
  const msg = await refused(directLead({ outcome: '', webinar: 'Yes' }));
  assert.match(msg, /outcome is “Webinar”/);
  assert.match(msg, /clear the Webinar cell on this client’s row in Monday/);
});

test('direct client, blank outcome, with an app-sent e-sign agreement still waiting: refused, nothing written', async () => {
  const msg = await refused(directLead({
    retainerSent: '2026-12-01', retainerCountersign: JSON.stringify({ clientEnvelopeId: '55' }),
  }));
  assert.match(msg, /e-sign retainer agreement sent on 2026-12-01 is still waiting/);
  // …but once that envelope completed through Documenso, or with no envelope at all, it is not "waiting".
  const { r } = await mark(directLead({ retainerPaid: '2026-12-01', retainerSent: '2026-12-01', retainerCountersign: JSON.stringify({ clientEnvelopeId: '55', clientSignedVia: 'documenso' }) }));
  assert.equal(r.ok, true);
});

test('NON-direct lead with a blank outcome: still refused with the old message', async () => {
  const msg = await refused({ id: '1', outcome: '', retainerSigned: '', retainerPaid: '', conversionStatus: 'Consulted', email: 'c@example.com' });
  assert.equal(msg, 'Set the outcome to “Retain” before marking the retainer signed.');
});

test('outcome Retain (non-direct): unchanged — writes the date, old message', async () => {
  const { r, wrote } = await mark({ id: '1', outcome: 'Retain', retainerSigned: '', retainerPaid: '', conversionStatus: 'Consulted', email: 'c@example.com' });
  assert.equal(wrote.retainerSigned, '2026-12-08');
  assert.equal(r.message, 'Retainer marked signed — the case is being created and the payment link emailed to the client.');
});

test('direct client whose case was deleted: still refused', async () => {
  const msg = await refused(directLead({ clientMasterItemId: '', caseDeleted: '2026-12-01' }));
  assert.match(msg, /case was deleted/);
});

test('direct client already signed with the case open: "no change", nothing written', async () => {
  const { r, wrote } = await mark(directLead({ retainerSigned: '2026-12-05' }));
  assert.equal(wrote, null);
  assert.match(r.message, /already marked signed on 2026-12-05 and the case is open — no change/);
});

test('record page payload: directSignNoRetain only for a direct client with a blank outcome (not Webinar)', () => {
  assert.equal(portal.directSignBlankOutcome({ outcome: '' }), true);
  assert.equal(portal.directSignBlankOutcome({ outcome: '  ' }), true);
  assert.equal(portal.directSignBlankOutcome({ outcome: '', webinar: 'Yes' }), false);
  assert.equal(portal.directSignBlankOutcome({ outcome: 'Follow-Up' }), false);
});

test('record page confirm: directSignPreview says BEFORE the click which happens for this client (review 2026-12-08)', () => {
  const restore = stub(ms, 'scheduleRows', () => [{ label: 'Milestone 1', totalCents: 113000 }]);
  try {
    // Not paid, fee set: names the amount and the email, and says to record a desk payment first.
    let p = portal.directSignPreview(directLead());
    assert.match(p, /No payment is recorded, so the first payment request \(\$1,130\.00 by e-transfer\) will be emailed to c@example\.com/);
    assert.match(p, /If they already paid .*press Cancel and record the payment first/);
    assert.doesNotMatch(p, /marked signed/);
    // Paid: onboarding, no request.
    p = portal.directSignPreview(directLead({ retainerPaid: '2026-12-01' }));
    assert.match(p, /payment is already recorded, so onboarding starts/);
    assert.match(p, /No payment request is sent/);
    assert.doesNotMatch(p, /Cancel/);
    // Paid, countersign wait.
    p = portal.directSignPreview(directLead({ retainerPaid: '2026-12-01', retainerCountersign: JSON.stringify({ envelopeId: 'E1' }) }));
    assert.match(p, /as soon as the consultant countersigns/);
    // No email: the details go in a note.
    p = portal.directSignPreview(directLead({ email: '' }));
    assert.match(p, /no client email, so the first payment request \(\$1,130\.00 by e-transfer\) goes in a note/);
    // Already requested / part-paid: no new email.
    p = portal.directSignPreview(directLead({ milestonePayments: JSON.stringify({ 0: { status: 'requested' } }) }));
    assert.match(p, /already emailed, so no new email goes out/);
    p = portal.directSignPreview(directLead({ milestonePayments: JSON.stringify({ 0: { status: 'partial' } }) }));
    assert.match(p, /Part of the first payment is recorded/);
  } finally { restore(); }
  const r2 = stub(ms, 'scheduleRows', () => []);
  try { assert.match(portal.directSignPreview(directLead()), /no retainer fee is set, so no payment request is sent/); } finally { r2(); }
});

test('record page: the "Mark retainer signed" confirm shows the server preview for a direct client', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/adminConsultation.js'), 'utf8');
  assert.match(src, /LAST_DETAIL\.directSignPreview\|\|/);
});
