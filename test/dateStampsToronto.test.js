'use strict';

// The Toronto day on four date stamps of the consultation record (2026-12-05):
// Retainer Sent, Retainer Signed, Retainer Paid and Consultation Agreement Signed.
// They were always the UTC day, so anything sent, signed or paid after 7 pm
// (8 pm in summer) Toronto was dated the NEXT day — and landed in the wrong
// week or month of a report.
//
// Behind the switch DATE_STAMPS_TORONTO = off | on (unset or anything else = off),
// read on every call. These tests pin both halves:
//   off — every stamp is exactly the day it was before (the UTC day);
//   on  — every stamp is the Toronto day; a typed date does not move.
// Since the owner's follow-up answers (2026-12-05) the same switch also decides: the date
// PRINTED on the retainer agreement (old standard PDF and the template plan), the case's
// Payment Confirmation Date / Stage Start Date written when a case turns Paid, and the
// four days kept in the retainer countersign record. And, by the owner's last decision,
// every other "today" written to a case's Stage Start Date (a held case started later, a
// move to Document Collection Started by hand, a late Case Type, the three stage changes
// in stageGateService). Those are pinned at the end.
// No network, whatever settings the file is run with: every outbound seam is a stub
// (the record, the Monday note, the email, the e-signature service, the countersign
// request), the settings that would switch a live service on are pinned off below, and
// one test checks that with made-up "everything on" settings nothing gets past the stubs.
// The clock is a fake.

const test   = require('node:test');
const assert = require('node:assert/strict');
const zlib   = require('zlib');

// Settings this file must not take from whoever runs it. In a full checkout config/monday
// reads .env the moment the app loads, so a test process carries the real settings.
const PINNED = {
  DEADLINE_REQUIRED: '0',     // the deadline question at Retain is pinned by its own test; here it would only hold the send
  RETAINER_ENGINE: 'v1',      // the two send helpers drive the standard-wording engine; under v2 the send is held ("plan not ready")
  DOCUMENSO_ENABLED: undefined,               // no e-signature account …
  DOCUMENSO_API_TOKEN: undefined,             // … and no key for one
  STAFF_SIGNATURE_NOTIFY_EMAILS: undefined,   // nobody to email "Retainer signed"
};
const envBefore = Object.fromEntries(Object.keys(PINNED).map((k) => [k, process.env[k]]));
function pinSettings() { for (const [k, v] of Object.entries(PINNED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
pinSettings();   // before the app loads: a value set here wins over .env

const features      = require('../config/features');
const { stampDay }  = require('../src/utils/torontoTime');
const leadService   = require('../src/services/leadService');
const mondayApi     = require('../src/services/mondayApi');
const microsoftMail = require('../src/services/microsoftMailService');
const documenso     = require('../src/services/documensoService');
const retainer2     = require('../src/services/retainerService2');
const paymentService = require('../src/services/paymentService');
const portal        = require('../src/services/consultantPortalService');
const reconciler    = require('../src/services/retainerStatusReconciler');
const retainerCountersign = require('../src/services/retainerCountersignService');
const consultAgreement    = require('../src/services/consultAgreementService');

pinSettings();   // and again now: loading the app can have read the removed ones back from .env
test.after(() => { for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

const SWITCH = 'DATE_STAMPS_TORONTO';

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

/** Run fn with the switch set (undefined = not set at all), then put it back — also when fn is async or throws. */
async function withSwitch(value, fn) {
  const saved = process.env[SWITCH];
  if (value === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = value;
  try { return await fn(); }
  finally { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; }
}

/** The stamp as the code wrote it before this change — the yardstick for "off = exactly as today". */
const oldStamp = (ms) => new Date(ms).toISOString().split('T')[0];
const torontoWeekday = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', weekday: 'long' }).format(new Date(ms));

// Evenings in Toronto that are already the next day in UTC.
const SUNDAY_EVENING   = Date.parse('2026-12-07T04:30:00Z');   // Sunday 6 Dec 2026, 11:30 pm Toronto (winter)
const MONTH_END        = Date.parse('2026-12-01T04:30:00Z');   // Monday 30 Nov 2026, 11:30 pm Toronto: the month's last day
const SUMMER_MONTH_END = Date.parse('2026-06-01T03:30:00Z');   // Sunday 31 May 2026, 11:30 pm Toronto (summer time)
const YEAR_END         = Date.parse('2027-01-01T04:30:00Z');   // Thursday 31 Dec 2026, 11:30 pm Toronto
const NOON             = Date.parse('2026-12-06T17:00:00Z');   // Sunday 6 Dec 2026, noon Toronto

/** Freeze "now" for one test (Date only — real timers keep running). Undone when the test ends. */
function clockAt(t, ms) { t.mock.timers.enable({ apis: ['Date'], now: ms }); }

/* ── the switch ── */

test('the switch: off unless it is exactly "on" (any case, spaces trimmed); read on every call', async () => {
  await withSwitch(undefined, () => assert.equal(features.dateStampsTorontoMode(), 'off', 'not set = off'));
  for (const v of ['', 'off', 'OFF', '0', '1', 'true', 'yes', 'toronto', 'on,off', 'onn', 'report', ' no ']) {
    await withSwitch(v, () => {
      assert.equal(features.dateStampsTorontoMode(), 'off', `"${v}" is not "on"`);
      assert.equal(features.dateStampsTorontoOn(), false);
      assert.equal(stampDay(SUNDAY_EVENING), '2026-12-07', `"${v}": the stamp is the UTC day, as before`);
    });
  }
  for (const v of ['on', 'ON', ' On ']) {
    await withSwitch(v, () => {
      assert.equal(features.dateStampsTorontoMode(), 'on');
      assert.equal(features.dateStampsTorontoOn(), true);
      assert.equal(stampDay(SUNDAY_EVENING), '2026-12-06');
    });
  }
  // No reload between these: a change of the setting takes effect on the next call.
  await withSwitch('off', async () => {
    assert.equal(stampDay(SUNDAY_EVENING), '2026-12-07');
    process.env[SWITCH] = 'on';
    assert.equal(stampDay(SUNDAY_EVENING), '2026-12-06');
    process.env[SWITCH] = 'off';
    assert.equal(stampDay(SUNDAY_EVENING), '2026-12-07');
  });
});

/* ── the day itself ── */

test('stampDay off: exactly the stamp the code wrote before, at every hour of two days and across both clock changes', async () => {
  const starts = [Date.parse('2026-12-06T00:00:00Z'), Date.parse('2026-05-31T00:00:00Z'), Date.parse('2026-03-07T12:00:00Z'), Date.parse('2026-10-31T12:00:00Z'), Date.parse('2026-12-31T00:00:00Z')];
  for (const v of [undefined, 'off', 'nonsense']) {
    await withSwitch(v, () => {
      for (const start of starts) {
        for (let h = 0; h < 48; h++) {
          const ms = start + h * 3600e3 + 1234;
          assert.equal(stampDay(ms), oldStamp(ms), `${new Date(ms).toISOString()} with the switch ${v === undefined ? 'not set' : `"${v}"`}`);
        }
      }
      for (const ms of [SUNDAY_EVENING, MONTH_END, SUMMER_MONTH_END, YEAR_END, NOON]) assert.equal(stampDay(ms), oldStamp(ms));
    });
  }
});

test('stampDay on: 11:30 pm Toronto on a Sunday and on a month\'s last day is THAT day; noon does not move', async () => {
  assert.equal(torontoWeekday(SUNDAY_EVENING), 'Sunday', 'the fixture really is a Sunday evening in Toronto');
  assert.equal(torontoWeekday(SUMMER_MONTH_END), 'Sunday');
  await withSwitch('on', () => {
    assert.equal(stampDay(SUNDAY_EVENING), '2026-12-06', 'Sunday evening stays in its own week (not Monday the 7th)');
    assert.equal(stampDay(MONTH_END), '2026-11-30', 'the last evening of November stays in November');
    assert.equal(stampDay(SUMMER_MONTH_END), '2026-05-31', 'summer time: a Sunday that is also the month\'s last day');
    assert.equal(stampDay(YEAR_END), '2026-12-31', 'the last evening of the year stays in its year');
    assert.equal(stampDay(NOON), '2026-12-06');
    // The edge: the UTC day turns over at 7:00 pm Toronto in winter, 8:00 pm in summer.
    assert.equal(stampDay(Date.parse('2026-12-06T23:59:59Z')), '2026-12-06', '6:59 pm — same day either way');
    assert.equal(stampDay(Date.parse('2026-12-07T00:00:00Z')), '2026-12-06', '7:00 pm — still the 6th in Toronto');
    assert.equal(stampDay(Date.parse('2026-12-07T04:59:59Z')), '2026-12-06', '11:59 pm');
    assert.equal(stampDay(Date.parse('2026-12-07T05:00:00Z')), '2026-12-07', 'Toronto midnight — now the 7th');
    assert.equal(stampDay(Date.parse('2026-06-01T03:59:59Z')), '2026-05-31', 'summer: 11:59 pm');
    assert.equal(stampDay(Date.parse('2026-06-01T04:00:00Z')), '2026-06-01', 'summer: Toronto midnight');
    // The two days the clocks change (8 Mar and 1 Nov 2026): the last second of the evening
    // before and of the day itself, and the Toronto midnight that follows each.
    assert.equal(stampDay(Date.parse('2026-03-08T04:59:59Z')), '2026-03-07', 'the evening before the clocks go forward (still winter time)');
    assert.equal(stampDay(Date.parse('2026-03-08T05:00:00Z')), '2026-03-08', 'midnight starting the day the clocks go forward');
    assert.equal(stampDay(Date.parse('2026-03-09T03:59:59Z')), '2026-03-08', '11:59 pm on the day the clocks went forward (summer time by then)');
    assert.equal(stampDay(Date.parse('2026-03-09T04:00:00Z')), '2026-03-09', 'midnight ending that day');
    assert.equal(stampDay(Date.parse('2026-11-01T03:59:59Z')), '2026-10-31', 'the evening before the clocks go back (still summer time)');
    assert.equal(stampDay(Date.parse('2026-11-01T04:00:00Z')), '2026-11-01', 'midnight starting the day the clocks go back');
    assert.equal(stampDay(Date.parse('2026-11-02T04:59:59Z')), '2026-11-01', '11:59 pm on the day the clocks went back (winter time by then)');
    assert.equal(stampDay(Date.parse('2026-11-02T05:00:00Z')), '2026-11-02', 'midnight ending that day');
    // A Date, epoch milliseconds and an ISO instant are the same instant.
    assert.equal(stampDay(new Date(SUNDAY_EVENING)), '2026-12-06');
    assert.equal(stampDay('2026-12-07T04:30:00Z'), '2026-12-06');
  });
  await withSwitch('off', () => assert.equal(stampDay(NOON), '2026-12-06', 'noon is the same day with the switch off too'));
  // In the daytime the two days agree, so switching on changes nothing then.
  for (let h = 5; h < 24; h++) {
    const ms = Date.parse('2026-12-06T00:00:00Z') + h * 3600e3;   // midnight to 6:59 pm Toronto
    const off = await withSwitch('off', () => stampDay(ms)), on = await withSwitch('on', () => stampDay(ms));
    assert.equal(on, off, `${new Date(ms).toISOString()}: same day on and off`);
  }
});

test('stampDay with nothing handed in is "now"', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  assert.equal(await withSwitch('off', () => stampDay()), '2026-12-07');
  assert.equal(await withSwitch('on', () => stampDay()), '2026-12-06');
});

test('stampDay handed a plain day keeps that day, on and off; a value that is not a time gives nothing', async () => {
  // Nothing in the app hands stampDay a value today. If something ever does: a plain
  // 'YYYY-MM-DD' is a day already (as torontoDay and torontoYear keep it) — read as an
  // instant it is UTC midnight, which is the evening BEFORE in Toronto.
  for (const v of [undefined, 'off', 'on']) {
    await withSwitch(v, () => {
      const sw = `switch ${v === undefined ? 'not set' : `"${v}"`}`;
      assert.equal(stampDay('2026-12-06'), '2026-12-06', `${sw}: a plain day is not moved back a day`);
      assert.equal(stampDay(' 2026-01-01 '), '2026-01-01', `${sw}: the first day of a year stays in its year`);
      for (const bad of ['', 'not a date', '2026-13-40', NaN, new Date('nonsense')]) {
        assert.equal(stampDay(bad), '', `${sw}: ${JSON.stringify(String(bad))} is not a time — no day, and no crash`);
      }
    });
  }
});

/* ── each place that writes one of the four stamps ── */

// What each writer stamps at a given moment, with the switch as given.
// Every one returns the day(s) it wrote — nothing leaves the process.

// Every way the e-signature capture reaches outside: the record, the Monday note, the staff
// "Retainer signed" email, and the consultant's countersign request (which fetches the signed
// PDF and sends a new envelope). The payloads below carry no envelope number and no file, so
// the capture has nothing to look up or download either.
function captureSeams(lead, writes) {
  return [
    stub(leadService, 'getLead', async (id) => ({ id, ...lead })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(mondayApi, 'query', async () => ({})),
    stub(microsoftMail, 'sendEmail', async () => {}),
    stub(retainerCountersign, 'startRetainerCountersign', async () => null),
    stub(consultAgreement, 'startConsultCountersign', async () => null),
  ];
}

async function consultAgreementSignedStamp() {
  const writes = [];
  const restore = captureSeams({ fullName: 'Test Person', retainerSigned: '' }, writes);
  try {
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'consult-4101', items: [] } });   // no items → no download
  } finally { restore.reverse().forEach((r) => r()); }
  const w = writes.filter((f) => 'consultAgreementSigned' in f);
  assert.equal(w.length, 1, 'Consultation Agreement Signed is written once');
  assert.ok(!writes.some((f) => 'retainerSigned' in f));
  return w[0].consultAgreementSigned;
}

async function eSignedRetainerStamp() {
  const writes = [];
  const restore = captureSeams({ fullName: 'Test Person', retainerSigned: '' }, writes);
  try {
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'retainer-4102', status: 'COMPLETED', items: [] } });
  } finally { restore.reverse().forEach((r) => r()); }
  const w = writes.filter((f) => 'retainerSigned' in f);
  assert.equal(w.length, 1, 'Retainer Signed is written once');
  return w[0].retainerSigned;
}

// Both signatures delivered a second time, to a record that already carries both signed dates.
async function replayedSignatureWrites() {
  const writes = [];
  const restore = captureSeams({ fullName: 'Test Person', retainerSigned: '2026-11-20', consultAgreementSigned: '2026-11-10' }, writes);
  try {
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'retainer-4110', status: 'COMPLETED', items: [] } });
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'consult-4110', items: [] } });
  } finally { restore.reverse().forEach((r) => r()); }
  return writes;
}

// The Monday webhook path: something set off "retainer signed" on a record with no date yet.
async function onRetainerSignedStamp() {
  const writes = [];
  const restore = [
    stub(leadService, 'getLead', async (id) => ({ id, fullName: 'Test Person', email: 'person@example.test', outcome: 'Retain', retainerSigned: '', retainerFee: '' })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(mondayApi, 'query', async () => ({})),
    stub(require('../src/services/handoffService'), 'onRetainerSigned', async () => {}),
    stub(require('../src/services/milestonePaymentService'), 'sendMilestoneEtransferRequest', async () => ({ sent: true })),
    stub(paymentService, 'maybeMarkRetained', async () => ({})),
  ];
  try { await retainer2.onRetainerSigned('4103'); }
  finally { restore.forEach((r) => r()); }
  const w = writes.filter((f) => 'retainerSigned' in f);
  assert.equal(w.length, 1, 'Retainer Signed is written once');
  return w[0].retainerSigned;
}

// "Mark retainer signed" in the app with no date typed.
function markSignedStamp() {
  const v = portal.validateAction('retainerSigned', '');
  assert.equal(v.ok, true);
  return v.normalized;
}

const SEND_LEAD = { id: '4104', fullName: 'Test Person', email: 'person@example.test', outcome: 'Retain', retainerFee: '2500', retainerSent: '', leadToken: 'tok-made-up' };

// Retainer agreement sent as an email with a link (e-signature not switched on).
async function emailedRetainerSentStamp() {
  const writes = [];
  const restore = [
    stub(leadService, 'getLead', async () => ({ ...SEND_LEAD })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(documenso, 'isEnabled', () => false),
    stub(microsoftMail, 'sendEmail', async () => {}),
    stub(mondayApi, 'query', async () => ({})),
  ];
  try {
    const r = await retainer2.maybeSendRetainerAgreement('4104');
    assert.equal(r.status, 'sent');
  } finally { restore.forEach((x) => x()); }
  const w = writes.filter((f) => 'retainerSent' in f);
  assert.equal(w.length, 1, 'Retainer Sent is written once');
  return w[0].retainerSent;
}

// Retainer agreement sent for e-signature.
async function eSignRetainerSentStamp() {
  const writes = [], sends = [];
  const restore = [
    stub(leadService, 'getLead', async () => ({ ...SEND_LEAD, id: '4105' })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(documenso, 'isEnabled', () => true),
    stub(documenso, 'sendForSignature', async (o) => { sends.push(o); return { envelopeId: 'env-made-up', envelopeItemId: 'item-made-up' }; }),
    stub(microsoftMail, 'sendEmail', async () => { throw new Error('the e-signature path must not also email the link'); }),
    stub(mondayApi, 'query', async () => ({})),
  ];
  try {
    const r = await retainer2.maybeSendRetainerAgreement('4105');
    assert.equal(sends.length, 1, `sent for e-signature once (answer: ${JSON.stringify(r)})`);
  } finally { restore.forEach((x) => x()); }
  const w = writes.filter((f) => 'retainerSent' in f);
  assert.equal(w.length, 1, 'Retainer Sent is written once');
  return w[0].retainerSent;
}

// A retainer payment that arrives with no paid date of its own (the Square retainer webhook).
// The same day is handed to three places: the record, milestone 1's row and the case. (On the
// live board "Paid" then sets off retainerService.onRetainerPaid, which writes its own "today"
// on the case's payment date a moment later — the same day, by the same switch: see the end.)
async function retainerPaidStamps(opts = {}) {
  const out = { lead: null, milestone: null, caseDate: null };
  const lead = { id: '4106', clientMasterItemId: '94106', retainerSigned: '2026-11-20', retainerPaid: '', conversionStatus: '' };
  const restore = [
    stub(leadService, 'getLead', async () => ({ ...lead })),
    stub(leadService, 'updateLead', async (id, f) => { if ('retainerPaid' in f) out.lead = f.retainerPaid; }),
    stub(mondayApi, 'query', async (q, v) => {
      if (/change_multiple_column_values/.test(q)) { const cols = JSON.parse(v.cols); for (const k of Object.keys(cols)) if (cols[k] && cols[k].date) out.caseDate = cols[k].date; }
      return {};
    }),
    stub(require('../src/services/milestonePaymentService'), 'patchPayment', async (id, i, p) => { if (i === 0 && p.paidAt) out.milestone = p.paidAt; }),
    stub(require('../src/services/caseGateService'), 'moveCaseToActiveGroup', async () => true),
    stub(paymentService, 'maybeMarkRetained', async () => ({})),
  ];
  try {
    const r = await paymentService.recordRetainerPaid(lead, opts);
    assert.equal(r, '94106', 'the case is marked Paid');
  } finally { restore.reverse().forEach((x) => x()); }
  return out;
}

// The status sync: the case already says Paid, the record has no paid date, and the case has no payment date to copy.
async function backstampedPaidStamp(paymentDate = '') {
  const real = { ...reconciler.io };
  const calls = [];
  for (const k of Object.keys(reconciler.io)) reconciler.io[k] = async (...a) => { calls.push([k, ...a]); };
  try {
    const r = await reconciler.applyVerdict({ id: '4107', clientMasterItemId: '94107', retainerSigned: '2026-11-20' },
      { action: 'backstamp-lead', reason: 'made up' }, { caseRef: 'TEST-4107', paymentDate });
    assert.equal(r.changed, true);
  } finally { Object.assign(reconciler.io, real); }
  const upd = calls.filter((c) => c[0] === 'updateLead');
  assert.equal(upd.length, 1);
  assert.deepEqual(Object.keys(upd[0][2]), ['retainerPaid']);
  return upd[0][2].retainerPaid;
}

/** Every writer's stamp at the frozen moment. */
async function allStamps() {
  const paid = await retainerPaidStamps();
  return {
    'Consultation Agreement Signed (e-signature)': await consultAgreementSignedStamp(),
    'Retainer Signed (e-signature)':               await eSignedRetainerStamp(),
    'Retainer Signed (signed date event)':         await onRetainerSignedStamp(),
    'Retainer Signed (Mark retainer signed)':      markSignedStamp(),
    'Retainer Sent (emailed link)':                await emailedRetainerSentStamp(),
    'Retainer Sent (e-signature)':                 await eSignRetainerSentStamp(),
    'Retainer Paid (record)':                      paid.lead,
    'Retainer Paid (milestone 1 row)':             paid.milestone,
    'Retainer Paid (the day handed to the case)':  paid.caseDate,
    'Retainer Paid (status sync)':                 await backstampedPaidStamp(),
  };
}
const allAre = (stamps, day, why) => { for (const [k, v] of Object.entries(stamps)) assert.equal(v, day, `${k} — ${why}`); };

for (const [name, at, utcDay, torontoDay] of [
  ['a Sunday at 11:30 pm Toronto', SUNDAY_EVENING, '2026-12-07', '2026-12-06'],
  ['the last day of a month at 11:30 pm Toronto', MONTH_END, '2026-12-01', '2026-11-30'],
  ['a summer Sunday month-end at 11:30 pm Toronto', SUMMER_MONTH_END, '2026-06-01', '2026-05-31'],
]) {
  test(`every writer, ${name}: switch off (not set, "off", or an unknown word) = the stamp as it is today`, async (t) => {
    clockAt(t, at);
    assert.equal(oldStamp(at), utcDay);
    for (const v of [undefined, 'off', 'yes']) {
      const stamps = await withSwitch(v, allStamps);
      assert.equal(Object.keys(stamps).length, 10);
      allAre(stamps, utcDay, `switch ${v === undefined ? 'not set' : `"${v}"`}: the UTC day, unchanged`);
    }
  });

  test(`every writer, ${name}: switch on = that Toronto day`, async (t) => {
    clockAt(t, at);
    allAre(await withSwitch('on', allStamps), torontoDay, 'the Toronto day');
  });
}

test('every writer at noon Toronto: the same day with the switch on or off', async (t) => {
  clockAt(t, NOON);
  const off = await withSwitch('off', allStamps), on = await withSwitch('on', allStamps);
  allAre(off, '2026-12-06', 'off');
  assert.deepEqual(on, off, 'nothing moves in the daytime');
});

/* ── what must NOT move ── */

test('a date somebody typed or handed in is kept as it is, on and off', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  for (const v of ['off', 'on']) {
    await withSwitch(v, async () => {
      assert.deepEqual(portal.validateAction('retainerSigned', '2026-12-01'), { ok: true, normalized: '2026-12-01' }, 'a typed signed date');
      assert.equal(portal.validateAction('retainerSigned', '2026-13-40').ok, false, 'a date that does not exist is still refused');
      const paid = await retainerPaidStamps({ paidAt: '2026-12-02', reference: 'ref-made-up' });
      assert.deepEqual(paid, { lead: '2026-12-02', milestone: '2026-12-02', caseDate: '2026-12-02' }, 'the paid date "Mark paid" hands in');
      assert.equal(await backstampedPaidStamp('2026-12-03'), '2026-12-03', 'the status sync copies the case\'s own payment date');
      assert.equal(await backstampedPaidStamp('2026-12-03 21:15'), '2026-12-03', 'a date with a time is still cut to its day, not re-read as an instant');
    });
  }
});

test('a record that already has its date is not re-stamped, on or off', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  for (const v of ['off', 'on']) {
    await withSwitch(v, async () => {
      const writes = await replayedSignatureWrites();
      assert.ok(!writes.some((f) => 'retainerSigned' in f || 'consultAgreementSigned' in f), 'a signature delivered twice does not move the signed dates');

      const paidWrites = [];
      const restore = [
        stub(leadService, 'getLead', async (id) => ({ id, clientMasterItemId: '', retainerSigned: '2026-11-20', retainerPaid: '2026-11-21' })),
        stub(leadService, 'updateLead', async (id, f) => { paidWrites.push(f); }),
        stub(mondayApi, 'query', async () => ({})),
        stub(paymentService, 'maybeMarkRetained', async () => ({})),
      ];
      try { await paymentService.recordRetainerPaid({ id: '4111', clientMasterItemId: '', retainerSigned: '2026-11-20', retainerPaid: '2026-11-21' }, {}); }
      finally { restore.forEach((r) => r()); }
      assert.ok(!paidWrites.some((f) => 'retainerPaid' in f), 'a payment told twice does not move the paid date');
    });
  }
});

test('the e-signature capture tests reach nothing outside, even where e-signature and the staff notice are set up', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  // The settings of a checkout where everything is switched on — all made up. The address
  // ends in .invalid, which never resolves, so even a missed seam could reach nobody.
  const hostile = { DOCUMENSO_ENABLED: 'true', DOCUMENSO_API_TOKEN: 'api_made_up', DOCUMENSO_BASE_URL: 'https://documenso.invalid/api/v2', STAFF_SIGNATURE_NOTIFY_EMAILS: 'staff@example.test' };
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  // Tripwires UNDER the helpers' own stubs: anything that gets this far was not stubbed by a helper.
  const reached = [];
  const restore = [
    stub(globalThis, 'fetch', async (u) => { reached.push(`fetch ${String((u && u.url) || u).split('?')[0]}`); throw new Error('refused by the test'); }),
    stub(microsoftMail, 'sendEmail', async (m) => { reached.push(`email "${m && m.subject}"`); }),
    stub(retainerCountersign, 'startRetainerCountersign', async () => { reached.push('retainer countersign request to the consultant'); return null; }),
    stub(consultAgreement, 'startConsultCountersign', async () => { reached.push('consultation countersign request to the consultant'); return null; }),
  ];
  try {
    for (const v of ['off', 'on']) {
      await withSwitch(v, async () => {
        await consultAgreementSignedStamp();
        await eSignedRetainerStamp();
        await replayedSignatureWrites();
      });
    }
  } finally {
    restore.reverse().forEach((r) => r());
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  assert.deepEqual(reached, [], 'no envelope lookup, no staff email, no countersign request');
});

test('the case payment date written when NO day is handed in is not one of the four stamps: the UTC day, on and off', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  // advanceCaseToPaid with no day, for a record whose own Retainer Paid is empty: the last
  // fallback in paymentService for the case board's Payment Confirmation Date. It was not
  // on the owner's list, so it stays as it always was (on the live board onRetainerPaid
  // writes the payment date again a moment later, and THAT one follows the switch).
  for (const v of [undefined, 'off', 'on']) {
    let caseDate = null;
    const restore = [
      stub(mondayApi, 'query', async (q, vars) => {
        if (/change_multiple_column_values/.test(q)) { const cols = JSON.parse(vars.cols); for (const k of Object.keys(cols)) if (cols[k] && cols[k].date) caseDate = cols[k].date; }
        return {};
      }),
      stub(require('../src/services/caseGateService'), 'moveCaseToActiveGroup', async () => true),
    ];
    try {
      const r = await withSwitch(v, () => paymentService.advanceCaseToPaid({ id: '4113', clientMasterItemId: '94113', retainerPaid: '' }, '', { recheckPaid: false }));
      assert.equal(r, '94113');
    } finally { restore.reverse().forEach((x) => x()); }
    assert.equal(caseDate, '2026-12-07', `switch ${v === undefined ? 'not set' : `"${v}"`}: the UTC day, as before`);
  }
});

/** The words drawn on a PDF made by pdfkit (its page streams are deflated; text is hex in TJ arrays). */
function pdfText(buf) {
  const raw = buf.toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body;
    try { body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch (_) { continue; }
    for (const tj of body.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ/g)) {
      out += Buffer.from([...tj[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]).join(''), 'hex').toString('latin1') + '\n';
    }
  }
  return out;
}

/* ── the owner's follow-up answers (2026-12-05): three more "today"s on the same switch ── */

const offLabel = (v) => `switch ${v === undefined ? 'not set' : `"${v}"`}`;
const OFF_VALUES = [undefined, 'off', 'yes'];

/** For one test: anything that reaches fetch, the email or Monday is refused and listed. Undone when the test ends. */
function tripwire(t) {
  const reached = [];
  const restore = [
    stub(globalThis, 'fetch', async (u) => { reached.push(`fetch ${String((u && u.url) || u).split('?')[0]}`); throw new Error('refused by the test'); }),
    stub(microsoftMail, 'sendEmail', async (m) => { reached.push(`email "${m && m.subject}"`); }),
    stub(mondayApi, 'query', async () => { reached.push('Monday'); throw new Error('refused by the test'); }),
  ];
  t.after(() => restore.reverse().forEach((x) => x()));
  return reached;
}

test('the "Date:" printed on the old standard retainer PDF: the UTC day while the switch is off, the Toronto day when on', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  const reached = tripwire(t);
  const lead = { id: '4112', fullName: 'Test Person', email: 'person@example.test', caseTypeInterest: 'Visitor Visa', retainerFee: '2500' };
  for (const v of OFF_VALUES) {
    const text = await withSwitch(v, async () => pdfText(await retainer2.buildRetainerPdf(lead)));
    assert.match(text, /Retainer Agreement/, 'the PDF text is readable in this test');
    assert.match(text, /Date: 2026-12-07/, `${offLabel(v)}: the printed date is as before`);
    assert.doesNotMatch(text, /Date: 2026-12-06/);
  }
  const on = await withSwitch('on', async () => pdfText(await retainer2.buildRetainerPdf(lead)));
  assert.match(on, /Date: 2026-12-06/, 'on: an agreement drawn on Sunday evening is dated Sunday');
  assert.doesNotMatch(on, /Date: 2026-12-07/);
  assert.deepEqual(reached, [], 'drawing the PDF reaches nothing outside');
});

test('the agreement date on the template plan: the UTC day off, the Toronto day on; a typed date is kept either way', async (t) => {
  const { buildRetainerPlan } = require('../src/services/retainerPlanBuilder');
  const lead = { id: '4114', fullName: 'Test Person', email: 'person@example.test', caseTypeInterest: 'Visitor Visa', retainerFee: '2500', residentialAddress: '1 Made Up Road' };
  const dateOf = (overrides) => buildRetainerPlan(lead, overrides).mergeData.agreementDate;
  clockAt(t, SUNDAY_EVENING);
  const reached = tripwire(t);
  for (const v of OFF_VALUES) await withSwitch(v, () => assert.equal(dateOf(), 'December 7, 2026', `${offLabel(v)}: as before`));
  await withSwitch('on', () => assert.equal(dateOf(), 'December 6, 2026', 'on: Sunday evening is dated Sunday'));
  for (const v of ['off', 'on']) await withSwitch(v, () => assert.equal(dateOf({ agreementDate: '2026-12-01' }), 'December 1, 2026', 'a date the consultant typed'));
  t.mock.timers.setTime(MONTH_END);
  await withSwitch('off', () => assert.equal(dateOf(), 'December 1, 2026'));
  await withSwitch('on', () => assert.equal(dateOf(), 'November 30, 2026', 'the last evening of November is dated November'));
  t.mock.timers.setTime(NOON);
  assert.equal(await withSwitch('off', () => dateOf()), await withSwitch('on', () => dateOf()), 'nothing moves in the daytime');
  assert.deepEqual(reached, [], 'building the plan reaches nothing outside');
});

// The case board when a case turns Paid (retainerService.onRetainerPaid): every date it writes.
// Monday is a stub; unless `claimants` is given no lead claims the case, so there is nobody
// to check or email. `retry` runs the second try after a case state that could not be read;
// `unreadable` makes the state read fail. The waits in the handler (1.5 s / 2 s) do not run
// for real, and a tripwire on fetch and on the email says so if anything got past the stubs.
async function casePaidDates({ applied = '', stage = '', claimants = [], retry = false, unreadable = false } = {}) {
  const retainerService = require('../src/services/retainerService');
  const writes = [], reached = [];
  const restore = [
    stub(globalThis, 'fetch', async (u) => { reached.push(`fetch ${String((u && u.url) || u).split('?')[0]}`); throw new Error('refused by the test'); }),
    stub(microsoftMail, 'sendEmail', async (m) => { reached.push(`email "${m && m.subject}"`); }),
    stub(globalThis, 'setTimeout', (fn) => { queueMicrotask(fn); return { unref() {} }; }),
    stub(mondayApi, 'query', async (q, vars) => {
      if (/change_multiple_column_values/.test(q)) { writes.push(JSON.parse(vars.colValues)); return {}; }
      if (/items\(ids/.test(q)) {
        if (unreadable) throw new Error('made-up read failure');
        return { items: [{ column_values: [{ id: 'color_mm0xs7kp', text: applied }, { id: 'color_mm0x8faa', text: stage }, { id: 'color_mm0x9fnn', text: 'Paid' }] }] };
      }
      return {};
    }),
    stub(leadService, 'findAllByColumnValue', async () => claimants.map((l) => ({ ...l }))),
    stub(require('../src/services/caseGateService'), 'moveCaseToActiveGroup', async () => true),
  ];
  // The handler logs its own warnings on the held and unreadable paths; keep the test output quiet.
  const quiet = [stub(console, 'warn', () => {}), stub(console, 'error', () => {}), stub(console, 'log', () => {})];
  try { await retainerService.onRetainerPaid({ itemId: '94115', _retryOfUnreadable: retry }); }
  finally { quiet.forEach((x) => x()); restore.reverse().forEach((x) => x()); }
  assert.deepEqual(reached, [], 'nothing got past the stubs');
  assert.equal(writes.length, 1, 'one write to the case');
  const dates = {};
  for (const [k, val] of Object.entries(writes[0])) if (val && val.date) dates[k] = val.date;
  return dates;
}
const PAYMENT_DATE_COL = 'date_mm0xgk76', STAGE_START_COL = 'date_mm0xjm1z';

test('the case\'s Payment Confirmation Date and Stage Start Date when a case turns Paid: UTC day off, Toronto day on', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  const cases = [
    ['a first payment', {}, [PAYMENT_DATE_COL, STAGE_START_COL]],
    ['a payment told again on a case already set up', { applied: 'Yes', stage: 'Internal Review' }, [PAYMENT_DATE_COL]],
    ['a first payment on a case staff moved on', { applied: '', stage: 'Internal Review' }, [PAYMENT_DATE_COL]],
    // Held for signatures: the payment date is written, the Stage Start Date is NOT (it marks "onboarding ran").
    ['a first payment held for the client signature', { claimants: [{ id: '4120', fullName: 'Test Person', retainerSigned: '', retainerPaid: '' }] }, [PAYMENT_DATE_COL]],
    ['the second try, case state still unreadable', { retry: true, unreadable: true }, [PAYMENT_DATE_COL]],
    ['the second try, case already at Document Collection', { retry: true, stage: 'Document Collection Started' }, [PAYMENT_DATE_COL]],
  ];
  for (const [what, state, cols] of cases) {
    for (const v of OFF_VALUES) {
      const d = await withSwitch(v, () => casePaidDates(state));
      assert.deepEqual(Object.keys(d).sort(), [...cols].sort(), `${what}: the same columns as before`);
      for (const c of cols) assert.equal(d[c], '2026-12-07', `${what}, ${offLabel(v)}: the UTC day, as before`);
    }
    const on = await withSwitch('on', () => casePaidDates(state));
    assert.deepEqual(Object.keys(on).sort(), [...cols].sort(), `${what}: the same columns with the switch on`);
    for (const c of cols) assert.equal(on[c], '2026-12-06', `${what}, on: the Toronto day`);
  }
  // The same day the record's Retainer Paid gets, so the case and the record agree.
  assert.equal((await withSwitch('on', () => casePaidDates()))[PAYMENT_DATE_COL], (await withSwitch('on', () => retainerPaidStamps())).lead);
  t.mock.timers.setTime(NOON);
  assert.deepEqual(await withSwitch('on', () => casePaidDates()), await withSwitch('off', () => casePaidDates()), 'nothing moves in the daytime');
});

// The four days kept in the retainer countersign record. Everything outside is a stub: the
// record, the e-signature service, the file store, the email and the Monday note — and a
// tripwire on fetch says so if anything got past them. Returns the four days as written.
async function countersignDays() {
  const oneDrive = require('../src/services/oneDriveService');
  const routing  = require('../config/consultantRouting');
  const reached = [];
  const run = async (lead, fn) => {
    const writes = [];
    const restore = [
      stub(globalThis, 'fetch', async (u) => { reached.push(`fetch ${String((u && u.url) || u).split('?')[0]}`); throw new Error('refused by the test'); }),
      stub(leadService, 'getLead', async (id) => ({ ...lead, id })),
      stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
      stub(mondayApi, 'query', async () => ({})),
      stub(microsoftMail, 'sendEmail', async (m) => { reached.push(`email "${m && m.subject}"`); }),
      stub(documenso, 'isEnabled', () => true),
      stub(documenso, 'sendForSignature', async () => ({ envelopeId: 'env-made-up', envelopeItemId: 'item-made-up', signUrl: '' })),
      stub(documenso, 'recipientSignUrl', async () => ''),
      stub(documenso, 'deleteEnvelope', async () => {}),
      stub(documenso, 'downloadSignedPdf', async () => null),
      stub(oneDrive, 'readFile', async () => Buffer.from('%PDF-1.4 made up')),
      stub(oneDrive, 'ensureClientFolder', async () => {}),
      stub(oneDrive, 'uploadFile', async () => {}),
      stub(routing, 'resolveConsultant', () => ({ key: 'made-up', name: 'Test Consultant', email: 'consultant@example.test' })),
      stub(paymentService, 'advanceCaseToPaid', async () => { reached.push('case advance'); return null; }),
    ];
    try { await fn(); } finally { restore.reverse().forEach((x) => x()); }
    const w = writes.filter((f) => 'retainerCountersign' in f);
    assert.equal(w.length, 1, 'the countersign record is written once');
    return JSON.parse(w[0].retainerCountersign);
  };
  const signed = { fullName: 'Test Person', retainerSigned: '2026-11-20', retainerCountersign: '' };
  const withSponsor = { ...signed, inviterName: 'Test Sponsor', inviterEmail: 'sponsor@example.test' };
  const out = {
    'countersign sent to the consultant': (await run(signed, () => retainerCountersign.startRetainerCountersign('4116'))).sentAt,
    'countersigned by the consultant':    (await run(signed, () => retainerCountersign.recordRetainerCountersignComplete({ id: '4117', ...signed }, {}))).signedAt,
    'co-signature sent to the sponsor':   (await run(withSponsor, () => retainerCountersign.sendInviterSignatureRequest('4118'))).inviterSentAt,
    'co-signed by the sponsor':           (await run(withSponsor, () => retainerCountersign.recordInviterSignatureComplete({ id: '4119', ...withSponsor }, {}))).inviterSignedAt,
  };
  assert.deepEqual(reached, [], 'nothing got past the stubs');
  return out;
}

test('the four days in the retainer countersign record: UTC day off, Toronto day on', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  for (const v of OFF_VALUES) {
    const days = await withSwitch(v, countersignDays);
    assert.equal(Object.keys(days).length, 4);
    allAre(days, '2026-12-07', `${offLabel(v)}: the UTC day, unchanged`);
  }
  allAre(await withSwitch('on', countersignDays), '2026-12-06', 'the Toronto day');
  t.mock.timers.setTime(SUMMER_MONTH_END);
  allAre(await withSwitch('off', countersignDays), '2026-06-01', 'summer, off');
  allAre(await withSwitch('on', countersignDays), '2026-05-31', 'summer, on');
  t.mock.timers.setTime(NOON);
  assert.deepEqual(await withSwitch('on', countersignDays), await withSwitch('off', countersignDays), 'nothing moves in the daytime');
});

test('a countersign already recorded keeps its day, on and off', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  for (const v of ['off', 'on']) {
    await withSwitch(v, async () => {
      const lead = { id: '4120', retainerSigned: '2026-11-20', retainerCountersign: JSON.stringify({ signedAt: '2026-11-22', inviterSignedAt: '2026-11-21' }) };
      const writes = [];
      const restore = [stub(leadService, 'getLead', async () => ({ ...lead })), stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }), stub(mondayApi, 'query', async () => ({}))];
      try {
        assert.equal((await retainerCountersign.recordRetainerCountersignComplete(lead, {})).signedAt, '2026-11-22');
        assert.equal((await retainerCountersign.recordInviterSignatureComplete(lead, {})).signedAt, '2026-11-21');
      } finally { restore.reverse().forEach((x) => x()); }
      assert.deepEqual(writes, [], 'nothing is written again');
    });
  }
});

/* ── every other writer of a case's Stage Start Date ── */
// Owner's decision (2026-12-05): a case gets the same day rule however it starts or moves
// on, so the six writers below follow the switch like the one at Paid. Each is run for real
// with everything outside it a stub (Monday, the intake email, the sponsor email, the
// checklist setup, the held-onboarding reads and notes); a tripwire on fetch and on the
// email says so if anything got past them. stageGateService takes its email sender at load,
// so the email stub does not replace it, and it sends through axios, which the fetch stub
// does not see: its stage emails stay off because nobody is assigned on the made-up case
// (and the users answer below is empty), so there is nobody to write to; a tripwire on
// every outgoing connection is the net under that.
// Returns the Stage Start Date each one wrote.
let stageRun = 0;   // a fresh made-up case number per run, so no once-per-case guard carries over
async function stageStartDays() {
  const run = ++stageRun;
  const resume           = require('../src/services/onboardingResumeService');
  const stageGate        = require('../src/services/stageGateService');
  const caseRefService   = require('../src/services/caseRefService');
  const emailService     = require('../src/services/emailService');
  const checklistService = require('../src/services/checklistService');
  const sponsor          = require('../src/services/sponsorOnboardingService');
  const router           = require('../src/routes/mondayWebhook');
  const CM_BOARD = String(require('../config/monday').clientMasterBoardId);
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const reached = [], out = {};
  let caseStage = '', writes = [];
  const realIo = { ...resume.io };
  const savedResume = process.env.ONBOARDING_RESUME;
  delete process.env.ONBOARDING_RESUME;   // the held-onboarding service at its default (on), whoever runs the file
  const restore = [
    stub(globalThis, 'fetch', async (u) => { reached.push(`fetch ${String((u && u.url) || u).split('?')[0]}`); throw new Error('refused by the test'); }),
    stub(microsoftMail, 'sendEmail', async (m) => { reached.push(`email "${m && m.subject}"`); }),
    // Any connection at all (axios, http, https, fetch) is refused before it leaves and listed.
    stub(require('net').Socket.prototype, 'connect', function (...a) {
      const o = Array.isArray(a[0]) ? a[0][0] : a[0];
      reached.push(`connection to ${(o && (o.host || o.path)) || 'somewhere'}`);
      process.nextTick(() => this.destroy(new Error('refused by the test')));
      return this;
    }),
    stub(mondayApi, 'query', async (q, vars) => {
      if (/change_multiple_column_values/.test(q)) { writes.push(JSON.parse(vars.c || vars.colValues)); return {}; }
      if (/create_update/.test(q)) return {};
      if (/users\(ids/.test(q)) return { users: [] };
      // One made-up case answers every read: Paid, checklist flag "No", no Stage Start Date yet, nobody assigned.
      if (/items\(ids/.test(q)) return { items: [{ name: 'Test Person', column_values: [
        { id: 'color_mm0x9fnn', text: 'Paid' }, { id: 'color_mm0x8faa', text: caseStage }, { id: 'color_mm0xs7kp', text: 'No' }, { id: 'date_mm0xjm1z', text: '' }] }] };
      return {};
    }),
    stub(leadService, 'findAllByColumnValue', async () => []),   // no lead claims the case: nobody to check or email
    stub(emailService, 'sendIntakeEmail', async () => ({ sent: false, reason: 'stubbed in the test' })),
    stub(checklistService, 'onDocumentCollectionStarted', async () => {}),
    stub(sponsor, 'ensureSponsor', async () => {}),
    stub(console, 'log', () => {}), stub(console, 'warn', () => {}), stub(console, 'error', () => {}),
  ];
  const wrote = (what) => {
    const w = writes.filter((c) => 'date_mm0xjm1z' in c);
    assert.equal(w.length, 1, `${what}: the Stage Start Date is written once`);
    for (const [k, v] of Object.entries(w[0])) if (v && v.date) assert.equal(k, 'date_mm0xjm1z', `${what}: no other date column is written beside it`);
    out[what] = w[0].date_mm0xjm1z.date;
    writes = [];
  };
  try {
    // 1. A case held for signatures, started later by the held-onboarding service.
    const item = `94200${run}`;
    const holdAt = new Date(Date.now() - 3600e3).toISOString();
    const hold = { id: '1', created_at: holdAt, body: '⛔ <b>Onboarding deferred:</b> missing RCIC countersignature. The intake email and checklist start automatically…',
      text_body: '⛔ Onboarding deferred: missing RCIC countersignature. The intake email and checklist start automatically…' };
    const notes = [hold];
    resume._resetForTests();
    Object.assign(resume.io, {
      readCase: async () => ({ paymentStatus: 'Paid', stage: 'Document Collection Started', applied: 'No', caseRef: '2026-VV-942', clientEmail: 'person@example.test' }),
      readUpdates: async () => [...notes],
      findClaimants: async () => [{ id: '4121', fullName: 'Test Person', clientMasterItemId: item, retainerSigned: '2026-12-01', retainerPaid: '2026-12-01',
        retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-made-up', clientSignedVia: 'documenso', envelopeId: 'rc-made-up', sentAt: '2026-12-01', signedAt: '2026-12-02' }) }],
      countRows: async () => 0,
      readChanges: async () => [],
      postNote: async (id, body) => { notes.push({ id: String(notes.length + 1), created_at: new Date().toISOString(), body, text_body: body.replace(/<[^>]+>/g, '') }); return 'u1'; },
      writeCols: async (id, cols) => { writes.push(cols); },
      sendIntakeEmail: async () => ({ sent: false, reason: 'stubbed in the test' }),
      ensureSponsor: async () => {},
      seedChecklist: async () => {},
    });
    try {
      assert.equal((await resume.resumeIfOwed({ itemId: item, trigger: 'last-signature' })).action, 'resumed', 'the held case is started');
      await flush();
    } finally { Object.assign(resume.io, realIo); resume._resetForTests(); }
    wrote('a held case started later (onboardingResumeService)');

    // 2. A case moved to Document Collection Started by hand (the stage webhook).
    const layer = router.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.post);
    const handle = layer.route.stack[layer.route.stack.length - 1].handle;
    const stageEvent = (pulseId, to, from) => handle({ body: { event: { type: 'update_column_value', columnId: 'color_mm0x8faa', boardId: CM_BOARD, pulseId,
      value: { label: { text: to } }, previousValue: { label: { text: from } } } } }, { json: () => {}, status: () => ({ json: () => {} }) });
    await stageEvent(94300000 + run, 'Document Collection Started', 'Pre-Onboarding');
    await flush();
    wrote('a case moved to Document Collection Started by hand (the stage webhook)');

    // 3. A case paid before its Case Type was set, started when the type arrives.
    caseRefService._setRetryMsForTests(0);
    caseStage = 'Document Collection Started';
    await caseRefService.resumeOnboardingIfStuck({ itemId: `94400${run}`, caseRef: '2026-VV-944' });
    await flush();
    wrote('a case started when its Case Type arrives late (caseRefService)');

    // 4–6. The stage changes in stageGateService.
    caseStage = 'Document Collection Started';
    await stageGate.onThresholdMet({ masterItemId: `94500${run}`, caseRef: '2026-VV-945', caseType: 'Visitor Visa' });
    wrote('the move to Internal Review (stageGateService.onThresholdMet)');
    caseStage = 'Internal Review';
    await stageGate.onFullyComplete({ masterItemId: `94600${run}`, caseRef: '2026-VV-946', caseType: 'Visitor Visa' });
    wrote('the move to Submission Preparation (stageGateService.onFullyComplete)');
    await stageGate.onStageAdvanced({ masterItemId: `94700${run}`, newStage: 'Internal Review', caseRef: '2026-VV-947' });
    wrote('a stage set by hand (stageGateService.onStageAdvanced)');
    // … and the webhook's own way into that last one: a stage set by hand in Monday.
    await stageEvent(94800000 + run, 'Submission Preparation', 'Internal Review');
    await flush();
    wrote('a stage set by hand, through the stage webhook');
  } finally {
    restore.reverse().forEach((x) => x());
    if (savedResume === undefined) delete process.env.ONBOARDING_RESUME; else process.env.ONBOARDING_RESUME = savedResume;
  }
  assert.deepEqual(reached, [], 'nothing got past the stubs');
  return out;
}

test('every other writer of a case\'s Stage Start Date: the UTC day off, the Toronto day on, nothing moves at noon', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  for (const v of OFF_VALUES) {
    const days = await withSwitch(v, stageStartDays);
    assert.equal(Object.keys(days).length, 7, 'all the writers ran');
    allAre(days, '2026-12-07', `${offLabel(v)}: the UTC day, exactly as before`);
    allAre(days, oldStamp(SUNDAY_EVENING), `${offLabel(v)}: what the old code wrote`);
  }
  const on = await withSwitch('on', stageStartDays);
  assert.equal(Object.keys(on).length, 7);
  allAre(on, '2026-12-06', 'on: Sunday evening in Toronto is dated Sunday');
  // The same day the case gets when it starts at Paid, so every start follows one rule.
  assert.equal(on['a held case started later (onboardingResumeService)'], (await withSwitch('on', () => casePaidDates()))[STAGE_START_COL]);
  t.mock.timers.setTime(SUMMER_MONTH_END);
  allAre(await withSwitch('off', stageStartDays), '2026-06-01', 'summer, off');
  allAre(await withSwitch('on', stageStartDays), '2026-05-31', 'summer, on: the last evening of May is dated May');
  t.mock.timers.setTime(NOON);
  const noonOn = await withSwitch('on', stageStartDays);
  allAre(noonOn, '2026-12-06', 'noon, on');
  assert.deepEqual(noonOn, await withSwitch('off', stageStartDays), 'nothing moves in the daytime');
});

test('the stand-in "paid" day handed to the signature check is not written anywhere and stays as it was', async () => {
  // onboardingResumeService keeps its own plain-UTC today() for that stand-in; the Stage Start Date beside it uses the switch.
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/services/onboardingResumeService.js'), 'utf8');
  // A spelling check only (the test above proves the day that is written): however the line
  // is laid out, the Stage Start Date takes stampDay() and never the plain-UTC today().
  assert.match(src, /COLS\.stageStart\]\s*:\s*\{\s*date\s*:\s*stampDay\(\)/);
  assert.doesNotMatch(src, /COLS\.stageStart\][^\n]*today\(\)/);
});
