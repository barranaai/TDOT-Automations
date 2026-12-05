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
//   on  — every stamp is the Toronto day; a typed date and the date printed on
//         the old retainer PDF do not move.
// No network: every outbound seam is a stub, and the clock is a fake.

const test   = require('node:test');
const assert = require('node:assert/strict');
const zlib   = require('zlib');

// The deadline question at Retain is pinned by its own test; here it would only hold the send.
process.env.DEADLINE_REQUIRED = '0';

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

/* ── each place that writes one of the four stamps ── */

// What each writer stamps at a given moment, with the switch as given.
// Every one returns the day(s) it wrote — nothing leaves the process.

async function consultAgreementSignedStamp() {
  const writes = [];
  const restore = [
    stub(leadService, 'getLead', async (id) => ({ id, fullName: 'Test Person', retainerSigned: '' })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(mondayApi, 'query', async () => ({})),
  ];
  try {
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'consult-4101', items: [] } });   // no items → no download
  } finally { restore.forEach((r) => r()); }
  const w = writes.filter((f) => 'consultAgreementSigned' in f);
  assert.equal(w.length, 1, 'Consultation Agreement Signed is written once');
  assert.ok(!writes.some((f) => 'retainerSigned' in f));
  return w[0].consultAgreementSigned;
}

async function eSignedRetainerStamp() {
  const writes = [];
  const restore = [
    stub(leadService, 'getLead', async (id) => ({ id, fullName: 'Test Person', retainerSigned: '' })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(mondayApi, 'query', async () => ({})),
  ];
  try {
    await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { id: 61, externalId: 'retainer-4102', status: 'COMPLETED', items: [] } });
  } finally { restore.forEach((r) => r()); }
  const w = writes.filter((f) => 'retainerSigned' in f);
  assert.equal(w.length, 1, 'Retainer Signed is written once');
  return w[0].retainerSigned;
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
// The same day goes to three places: the record, milestone 1's row and the case.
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
    'Retainer Paid (case payment date)':           paid.caseDate,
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
      const writes = [];
      let restore = [
        stub(leadService, 'getLead', async (id) => ({ id, fullName: 'Test Person', retainerSigned: '2026-11-20', consultAgreementSigned: '2026-11-10' })),
        stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
        stub(mondayApi, 'query', async () => ({})),
      ];
      try {
        await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { id: 62, externalId: 'retainer-4110', status: 'COMPLETED', items: [] } });
        await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { externalId: 'consult-4110', items: [] } });
      } finally { restore.forEach((r) => r()); }
      assert.ok(!writes.some((f) => 'retainerSigned' in f || 'consultAgreementSigned' in f), 'a signature delivered twice does not move the signed dates');

      const paidWrites = [];
      restore = [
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

test('the "Date:" printed on the old standard retainer PDF does not move with the switch', async (t) => {
  clockAt(t, SUNDAY_EVENING);
  const lead = { id: '4112', fullName: 'Test Person', email: 'person@example.test', caseTypeInterest: 'Visitor Visa', retainerFee: '2500' };
  for (const v of [undefined, 'off', 'on']) {
    const text = await withSwitch(v, async () => pdfText(await retainer2.buildRetainerPdf(lead)));
    assert.match(text, /Retainer Agreement/, 'the PDF text is readable in this test');
    assert.match(text, /Date: 2026-12-07/, `switch ${v === undefined ? 'not set' : `"${v}"`}: the printed date is as before`);
    assert.doesNotMatch(text, /Date: 2026-12-06/);
  }
});
