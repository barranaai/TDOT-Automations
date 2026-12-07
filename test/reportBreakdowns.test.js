'use strict';

// The breakdowns on Summary → Reporting (round 3 step 5; switch REPORTS part "breakdowns").
// Small lists under the cards: by case type, how it was booked, the "Retainer sent" line, lead deadlines —
// and the "New / existing" card counting a previous client as existing, with a dated note.
//
// Pinned here:
//   - the switch: unset / unknown = off, read at call time, alone or with any mix of the other parts;
//   - OFF = today: the same answers, the same keys, the same service calls, the same page, the same card;
//   - each list adds up to its base; blanks; top 8 then "Other";
//   - a hand booking later paid by the link, a staff-recorded fee, a free booking, a direct consultation;
//   - a re-sent agreement; signed with no Sent date;
//   - the deadline window's edges, not signed, not Not Wanted;
//   - the old and the new existing-client rule side by side;
//   - test-named records are left out of the new numbers; a month, a week and all time;
//   - the page's own code, run here against a fake page.
// Offline: nothing here reads Monday, Square or Graph. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const K = require('../src/services/kpiService');
const { computeKpis } = K;
const reportParts = require('../config/reportParts');
const { kpis } = require('../src/routes/kpiRoutes');
const { reportBreakdownsUi } = require('../src/routes/reportBreakdownsUi');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const dash = require('../src/routes/adminDashboard');

const NOW = Date.parse('2026-12-05T17:00:00Z');   // Sat 5 Dec 2026, 12:00 in Toronto
const PREVIOUS = 'Previous client with completed or inactive application';

/** Run fn with REPORTS set to `value` (undefined = not set at all), then put the setting back. */
async function withReports(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'REPORTS');
  const old = process.env.REPORTS;
  if (value === undefined) delete process.env.REPORTS; else process.env.REPORTS = value;
  try { return await fn(); } finally { if (had) process.env.REPORTS = old; else delete process.env.REPORTS; }
}

/** A booked consultation on `day` at 10:00, plus whatever else is given. */
const consult = (day, more = {}) => ({ fullName: 'Made Up Person', createdAt: `${day}T15:00:00Z`, bookingStatus: 'Booked', bookedSlot: `${day} 10:00`, consultationHeld: day, meetingType: 'Virtual', ...more });
const bd = (leads, month = '', opts = {}) => computeKpis(leads, month, { now: NOW, breakdowns: true, ...opts }).breakdowns;
const typeSum = (b) => b.caseTypes.top.reduce((n, t) => n + t.count, 0) + b.caseTypes.other + b.caseTypes.notRecorded;
const howSum = (b) => b.how.direct + b.how.link + b.how.staff + b.how.other;
const staffFee = (kind = 'cash') => JSON.stringify({ kind, amountCents: kind === 'waived' ? 0 : 20000, on: '2026-11-03', by: 'Staff Member', at: '2026-11-03T15:00:00Z', note: kind === 'waived' ? 'a made-up reason' : '' });

// November 2026: one of each way of booking, with different case-type cells filled.
const NOV = [
  consult('2026-11-02', { squareConsultTxnId: 'pay_1', confirmedCaseType: 'Study Permit', caseTypeInterest: 'Visitor Visa', serviceRequired: 'Work Permit' }),   // link; confirmed wins
  consult('2026-11-03', { consultPayment: staffFee('cash'), caseTypeInterest: 'Visitor Visa', serviceRequired: 'Work Permit' }),                                  // staff; interest wins
  consult('2026-11-04', { directConsult: 'New', serviceRequired: 'Work Permit' }),                                                                                // direct; service required
  consult('2026-11-05'),                                                                                                                                          // other; no case type
  consult('2026-11-06', { squareConsultTxnId: 'free-config', caseTypeInterest: 'Visitor Visa' }),                                                                 // a free booking: other
];

/* ── the switch ── */

test('REPORTS part "breakdowns": unset, empty or an unknown word = off; in the list = on, with any mix of the other parts', () => {
  for (const v of [undefined, '', ' ', 'off', 'on', 'true', '1', 'yes', 'all', 'breakdown', 'breakdownsx', 'periods', 'outcomes', 'periods,outcomes', 'periods breakdowns', 'lists', 'followups']) {
    const env = v === undefined ? {} : { REPORTS: v };
    assert.equal(reportParts.on('breakdowns', env), false, `REPORTS=${JSON.stringify(v)} is off`);
  }
  for (const v of ['breakdowns', 'BREAKDOWNS', ' Breakdowns ', 'breakdowns,breakdowns', 'nonsense,breakdowns', 'followups, breakdowns ']) {
    assert.equal(reportParts.on('breakdowns', { REPORTS: v }), true, `REPORTS=${JSON.stringify(v)} is on`);
    assert.equal(reportParts.on('periods', { REPORTS: v }), false, 'and it does not turn the weeks on');
    assert.equal(reportParts.on('outcomes', { REPORTS: v }), false, 'nor the bar');
    assert.deepEqual(reportParts.parts({ REPORTS: v }), ['breakdowns']);
  }
  assert.deepEqual(reportParts.parts({ REPORTS: 'breakdowns,periods' }), ['periods', 'breakdowns']);
  assert.deepEqual(reportParts.parts({ REPORTS: 'breakdowns, outcomes ,periods' }), ['periods', 'outcomes', 'breakdowns']);
  assert.deepEqual(reportParts.parts({ REPORTS: 'outcomes,breakdowns' }), ['outcomes', 'breakdowns']);
  assert.deepEqual(reportParts.BUILT.slice(0, 3), ['periods', 'outcomes', 'breakdowns']);
});

test('REPORTS is read at call time from the real setting', async () => {
  await withReports(undefined, () => assert.equal(reportParts.on('breakdowns'), false));
  await withReports('breakdowns', () => assert.equal(reportParts.on('breakdowns'), true));
  await withReports('off', () => assert.equal(reportParts.on('breakdowns'), false));
});

/* ── off = as before; the block is only added ── */

test('computeKpis without { breakdowns: true } has no "breakdowns" key; with it every other figure is the same (no previous client on the board)', () => {
  for (const [month, opts] of [['2026-11', {}], ['', {}], ['', { from: '2026-11-02', to: '2026-11-08' }], ['2026-11', { outcomes: true }]]) {
    const off = computeKpis(NOV, month, { now: NOW, ...opts });
    assert.ok(!('breakdowns' in off));
    for (const v of [false, 'true', 1, 'on', null, undefined]) assert.ok(!('breakdowns' in computeKpis(NOV, month, { now: NOW, ...opts, breakdowns: v })), `breakdowns: ${String(v)} is not a yes`);
    const { breakdowns, ...rest } = computeKpis(NOV, month, { now: NOW, ...opts, breakdowns: true });
    assert.deepEqual(rest, off);
    assert.equal(typeof breakdowns, 'object');
  }
  assert.deepEqual(Object.keys(computeKpis(NOV, '2026-11', { now: NOW })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel']);
  assert.deepEqual(Object.keys(computeKpis(NOV, '2026-11', { now: NOW, outcomes: true, breakdowns: true })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'outcomes', 'breakdowns']);
  assert.ok(!('breakdowns' in K.computeTrend(NOV, { now: NOW })), 'the charts are not touched');
});

test('computeKpis stays pure with the breakdowns: the leads are not changed and the same question gives the same answer', () => {
  const frozen = NOV.map((l) => Object.freeze({ ...l }));
  Object.freeze(frozen);
  const a = computeKpis(frozen, '2026-11', { now: NOW, breakdowns: true });
  const b = computeKpis(frozen, '2026-11', { now: NOW, breakdowns: true });
  assert.deepEqual(a, b);
  assert.deepEqual(frozen, NOV);
  assert.equal(JSON.stringify(a.breakdowns).includes('Made Up Person'), false, 'no name in the block');
});

/* ── by case type ── */

test('by case type: the first filled of Confirmed Case Type, Case Type Interest, Service Required; blank = not recorded; adds up to booked', () => {
  const b = bd(NOV, '2026-11');
  assert.equal(b.booked, 5);
  assert.deepEqual(b.caseTypes, { top: [{ label: 'Visitor Visa', count: 2 }, { label: 'Study Permit', count: 1 }, { label: 'Work Permit', count: 1 }], other: 0, otherTypes: 0, notRecorded: 1 });
  assert.equal(typeSum(b), b.booked);
  assert.equal(K.caseTypeOf({ confirmedCaseType: ' ', caseTypeInterest: '', serviceRequired: ' Work Permit ' }), 'Work Permit');
  assert.equal(K.caseTypeOf({}), '');
  assert.equal(K.caseTypeOf(null), '');
});

test('by case type: the 8 most frequent by name, then the rest together as "other"; equal counts go by name; blanks never hide in "other"', () => {
  const leads = [];
  // types T01…T11: T01 ×11, T02 ×10 … T11 ×1; plus 3 with no case type
  for (let t = 1; t <= 11; t++) for (let i = 0; i < 12 - t; i++) leads.push(consult('2026-11-10', { caseTypeInterest: `T${String(t).padStart(2, '0')}` }));
  for (let i = 0; i < 3; i++) leads.push(consult('2026-11-11'));
  const b = bd(leads, '2026-11');
  assert.equal(K.BREAKDOWN_TOP, 8);
  assert.deepEqual(b.caseTypes.top.map((t) => t.label), ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08']);
  assert.deepEqual(b.caseTypes.top.map((t) => t.count), [11, 10, 9, 8, 7, 6, 5, 4]);
  assert.equal(b.caseTypes.other, 3 + 2 + 1);
  assert.equal(b.caseTypes.otherTypes, 3);
  assert.equal(b.caseTypes.notRecorded, 3);
  assert.equal(typeSum(b), b.booked);
  assert.equal(b.booked, 69);
  // equal counts: by name
  const tie = bd(['Zeta', 'Alpha', 'Mid'].map((t) => consult('2026-11-10', { caseTypeInterest: t })), '2026-11');
  assert.deepEqual(tie.caseTypes.top.map((t) => t.label), ['Alpha', 'Mid', 'Zeta']);
  // exactly 8 types: no "other"
  const eight = bd(Array.from({ length: 8 }, (_, i) => consult('2026-11-10', { caseTypeInterest: `Type ${i}` })), '2026-11');
  assert.equal(eight.caseTypes.top.length, 8);
  assert.equal(eight.caseTypes.other, 0);
  assert.equal(eight.caseTypes.otherTypes, 0);
});

/* ── how it was booked ── */

test('how it was booked: four groups that add up to booked — direct, link, staff, other; a free booking is "other"', () => {
  const b = bd(NOV, '2026-11');
  assert.deepEqual(b.how, { direct: 1, link: 1, staff: 1, other: 2 });
  assert.equal(howSum(b), b.booked);
  assert.equal(K.FREE_BOOKING_ID, 'free-config');
  assert.equal(K.bookedHow({ squareConsultTxnId: 'free-config' }), 'other');
  assert.equal(K.bookedHow({ squareConsultTxnId: ' pay_9 ' }), 'link');
  assert.equal(K.bookedHow({}), 'other');
  assert.equal(K.bookedHow({ consultPayment: 'not json' }), 'other', 'an unreadable staff record is not a staff record');
});

test('how it was booked: a hand booking later paid by the link is "paid through the booking link"', () => {
  const hand = { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', bookingStatus: '', bookedSlot: '2026-11-12 14:00', meetingType: 'In person' };   // set in Monday, no held date
  assert.deepEqual(bd([hand], '2026-11').how, { direct: 0, link: 0, staff: 0, other: 1 });
  assert.deepEqual(bd([{ ...hand, squareConsultTxnId: 'pay_late' }], '2026-11').how, { direct: 0, link: 1, staff: 0, other: 0 });
});

test('how it was booked: every kind of staff-recorded fee (cash, e-transfer, paid in Square, invoice, other, waived) is "recorded by staff"', () => {
  const kinds = Object.keys(require('../src/services/consultPaymentService').KINDS);
  assert.ok(kinds.includes('cash') && kinds.includes('waived'));
  for (const kind of kinds) assert.equal(K.bookedHow(consult('2026-11-03', { consultPayment: staffFee(kind) })), 'staff', kind);
  // the first that fits wins: the direct marker, then a real online payment, then a staff record
  assert.equal(K.bookedHow(consult('2026-11-03', { directConsult: 'Follow-up', squareConsultTxnId: 'pay_1', consultPayment: staffFee() })), 'direct');
  assert.equal(K.bookedHow(consult('2026-11-03', { consultOption: JSON.stringify({ directConsult: { kind: 'New', inSquare: true } }) })), 'direct', 'the marker in the booking choice counts too');
  assert.equal(K.bookedHow(consult('2026-11-03', { squareConsultTxnId: 'pay_1', consultPayment: staffFee() })), 'link');
  assert.equal(K.bookedHow(consult('2026-11-03', { squareConsultTxnId: 'free-config', consultPayment: staffFee('waived') })), 'staff', 'a free booking with a staff record is the staff record');
});

test('the base is the "Consultations booked" card\'s own rule: holds and abandoned holds are not booked; a rescued hold is', () => {
  const leads = [
    consult('2026-11-02'),
    { fullName: 'Made Up Person', bookingStatus: 'Slot Held', bookedSlot: '2026-11-20 10:00', slotHeldUntil: '2026-12-30T00:00:00Z' },   // a hold still running
    { fullName: 'Made Up Person', bookingStatus: 'Abandoned', bookedSlot: '2026-11-21 10:00' },                                          // ran out unpaid
    { fullName: 'Made Up Person', bookingStatus: 'Abandoned', bookedSlot: '2026-11-22 10:00', squareConsultTxnId: 'pay_2' },             // paid late: a booking
    { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z' },                                                                   // a lead with no booking
    consult('2026-12-20', { caseTypeInterest: 'Visitor Visa' }),                                                                         // booked for later (another month)
  ];
  const k = computeKpis(leads, '2026-11', { now: NOW, breakdowns: true });
  assert.equal(k.breakdowns.booked, 2);
  assert.equal(k.breakdowns.booked, k.consultations.booked, 'no test records here: the same number as the card');
  assert.equal(howSum(k.breakdowns), 2);
  assert.equal(typeSum(k.breakdowns), 2);
  // a booking still ahead is booked (the lists are by booked time, like the card) — in its own month
  const dec = computeKpis(leads, '2026-12', { now: NOW, breakdowns: true });
  assert.equal(dec.breakdowns.booked, 1);
  assert.equal(dec.consultations.booked, 1);
});

/* ── test records ── */

test('test-named records are left out of every new number (the attention list\'s own name rule); the older cards still count them', () => {
  const leads = [
    ...NOV,
    consult('2026-11-09', { fullName: 'Test Client Nine', squareConsultTxnId: 'pay_t', caseTypeInterest: 'Visitor Visa', retainerSent: '2026-11-10', retainerSigned: '2026-11-11', deadlineDate: '2026-12-10' }),
    consult('2026-11-10', { fullName: 'E2E run', retainerSigned: '2026-11-12' }),
  ];
  const k = computeKpis(leads, '2026-11', { now: NOW, breakdowns: true });
  assert.equal(k.consultations.booked, 7, 'the card counts them, as before');
  assert.equal(k.retainers.sent, 1);
  assert.equal(k.breakdowns.booked, 5);
  assert.equal(k.breakdowns.testNamed, 2);
  assert.equal(k.breakdowns.booked + k.breakdowns.testNamed, k.consultations.booked);
  assert.equal(typeSum(k.breakdowns), 5);
  assert.equal(howSum(k.breakdowns), 5);
  assert.deepEqual(k.breakdowns.sent, { sent: 0, signedSoFar: 0, signedNoSent: 0 });
  assert.equal(k.breakdowns.deadlines.count, 0);
});

/* ── retainer sent ── */

test('retainer sent: N sent in the period, M of those signed so far (whenever), K signed in the period with no Sent date', () => {
  const leads = [
    consult('2026-11-02', { retainerSent: '2026-11-03', retainerSigned: '2026-11-05' }),    // sent in Nov, signed in Nov
    consult('2026-11-03', { retainerSent: '2026-11-20', retainerSigned: '2026-12-02' }),    // sent in Nov, signed in Dec: "so far"
    consult('2026-11-04', { retainerSent: '2026-11-25' }),                                  // sent in Nov, not signed
    consult('2026-11-05', { retainerSigned: '2026-11-15' }),                                // signed in Nov, no Sent date
    consult('2026-10-05', { retainerSent: '2026-10-28', retainerSigned: '2026-11-02' }),    // sent in Oct, signed in Nov
    { fullName: 'Made Up Person', directClient: 'Yes', retainerSigned: '2026-11-18' },      // a walk-in signed with no Sent date
  ];
  assert.deepEqual(bd(leads, '2026-11').sent, { sent: 3, signedSoFar: 2, signedNoSent: 2 });
  assert.deepEqual(bd(leads, '2026-10').sent, { sent: 1, signedSoFar: 1, signedNoSent: 0 });
  assert.deepEqual(bd(leads, '2026-12').sent, { sent: 0, signedSoFar: 0, signedNoSent: 0 });
  assert.deepEqual(bd(leads, '').sent, { sent: 4, signedSoFar: 3, signedNoSent: 2 });
  assert.deepEqual(bd(leads, '', { from: '2026-11-16', to: '2026-11-22' }).sent, { sent: 1, signedSoFar: 1, signedNoSent: 1 });
  const k = computeKpis(leads, '2026-11', { now: NOW, breakdowns: true });
  assert.equal(k.breakdowns.sent.sent, k.retainers.sent, 'no test records here: the same number as the card');
  assert.ok(!('median' in k.breakdowns.sent), 'no median');
});

test('retainer sent: an agreement sent again carries only its latest Sent date, so it counts in the later period', () => {
  const first = consult('2026-10-20', { retainerSent: '2026-10-28' });
  const again = { ...first, retainerSent: '2026-11-09' };   // re-issued: the old Sent date was cleared and a new one stamped
  assert.equal(bd([first], '2026-10').sent.sent, 1);
  assert.equal(bd([again], '2026-10').sent.sent, 0, 'no longer in the earlier period');
  assert.equal(bd([again], '2026-11').sent.sent, 1);
  // signed BEFORE the re-send date: still "signed so far" for the later period, never a negative anything
  assert.deepEqual(bd([{ ...again, retainerSigned: '2026-11-01' }], '2026-11').sent, { sent: 1, signedSoFar: 1, signedNoSent: 0 });
});

/* ── lead deadlines ── */

test('lead deadlines: today and the next 30 days, both ends in; not signed, not Not Wanted; counted from today whatever the period', () => {
  const lead = (deadlineDate, more = {}) => ({ fullName: 'Made Up Person', createdAt: '2026-09-01T15:00:00Z', sourceChannel: 'Website', deadlineDate, ...more });
  assert.equal(K.DEADLINE_DAYS, 30);
  const edges = [
    lead('2026-12-04'),   // yesterday: out
    lead('2026-12-05'),   // today: in
    lead('2026-12-20'),   // in
    lead('2027-01-04'),   // today + 30: in
    lead('2027-01-05'),   // today + 31: out
    lead(''),             // no deadline
    lead('soon'),         // not a date
    lead('2026-12'),      // no readable day
  ];
  const b = bd(edges, '2026-11');
  assert.deepEqual(b.deadlines, { count: 3, from: '2026-12-05', to: '2027-01-04', days: 30 });
  // the same count for any period: it is a look ahead from today
  for (const [month, opts] of [['', {}], ['2026-03', {}], ['', { from: '2026-11-30', to: '2026-12-06' }]]) assert.equal(bd(edges, month, opts).deadlines.count, 3);
  // signed, Not Wanted (the old label too), and test records are left out; the other outcomes stay in
  const who = [
    lead('2026-12-10'),
    lead('2026-12-10', { retainerSigned: '2026-12-01' }),
    lead('2026-12-10', { outcome: 'Not Wanted' }),
    lead('2026-12-10', { outcome: 'Don’t Retain — Not Wanted' }),
    lead('2026-12-10', { fullName: 'Test Client Ten' }),
    lead('2026-12-10', { outcome: 'Follow-Up' }),
    lead('2026-12-10', { outcome: 'Retain', retainerSent: '2026-12-02' }),
  ];
  assert.equal(bd(who, '').deadlines.count, 3);
  // a client the app lists as Retained is signed, with or without a Retainer Signed date (signed outside the app):
  // off the Leads list, so not a lead still to act on. Any other Conversion Status stays in.
  const retained = [
    lead('2026-12-05', { conversionStatus: 'Retained' }),
    lead('2026-12-05', { conversionStatus: ' Retained ' }),
    lead('2026-12-05', { conversionStatus: 'Retained', retainerSigned: '2026-12-01' }),
    lead('2026-12-05', { conversionStatus: 'Lead' }),
    lead('2026-12-05', { conversionStatus: '' }),
  ];
  assert.equal(bd(retained, '').deadlines.count, 2);
});

test('lead deadlines: "today" is the Toronto day — at 23:30 in Toronto it is still that day', () => {
  const late = Date.parse('2026-12-06T04:30:00Z');   // Sat 5 Dec, 23:30 in Toronto (already 6 Dec in UTC)
  const leads = [{ fullName: 'Made Up Person', deadlineDate: '2026-12-05' }, { fullName: 'Made Up Person', deadlineDate: '2027-01-05' }];
  const b = computeKpis(leads, '', { now: late, breakdowns: true }).breakdowns;
  assert.deepEqual(b.deadlines, { count: 1, from: '2026-12-05', to: '2027-01-04', days: 30 });
});

/* ── new / existing ── */

test('new / existing: the old and the new rule side by side — a "Previous client…" is existing only with the breakdowns on', () => {
  const leads = [
    consult('2026-11-02', { relationshipWithTdot: 'New inquiry' }),
    consult('2026-11-03', { relationshipWithTdot: 'Existing client with active application' }),
    consult('2026-11-04', { relationshipWithTdot: PREVIOUS }),
    consult('2026-11-05', { relationshipWithTdot: PREVIOUS }),
    consult('2026-11-06', { relationshipWithTdot: PREVIOUS, existingFileType: 'Work Permit' }),   // already existing by the old rule (a file type is named)
    consult('2026-11-09', { directConsult: 'Existing client', relationshipWithTdot: PREVIOUS }),  // already existing: a direct "Existing client"
    consult('2026-11-10'),
  ];
  const off = computeKpis(leads, '2026-11', { now: NOW });
  assert.equal(off.consultations.newClients, 4, 'old rule: the two previous clients count as new');
  assert.equal(off.consultations.existingClients, 3);
  const on = computeKpis(leads, '2026-11', { now: NOW, breakdowns: true });
  assert.equal(on.consultations.newClients, 2);
  assert.equal(on.consultations.existingClients, 5);
  assert.deepEqual(on.breakdowns.existingRule, { previousClients: 2 }, 'exactly the rows that moved');
  assert.equal(on.consultations.newClients + on.consultations.existingClients, on.consultations.booked);
  assert.equal(on.consultations.existingClients - on.breakdowns.existingRule.previousClients, off.consultations.existingClients);
  // nothing else moved
  const strip = (k) => { const { breakdowns, ...rest } = JSON.parse(JSON.stringify(k)); delete rest.consultations.newClients; delete rest.consultations.existingClients; return rest; };
  assert.deepEqual(strip(on), strip(off));
  // the outcome bar on its own never changes the card
  assert.deepEqual(computeKpis(leads, '2026-11', { now: NOW, outcomes: true }).consultations, off.consultations);
  assert.equal(K.isPreviousClient({ relationshipWithTdot: PREVIOUS }), true);
  assert.equal(K.isPreviousClient({ relationshipWithTdot: 'New inquiry' }), false);
  assert.equal(K.isPreviousClient({ relationshipWithTdot: 'Existing client with active application' }), false, 'already existing by the old rule');
  assert.equal(K.isPreviousClient({}), false);
});

/* ── a month, a week, all time ── */

test('the lists follow the period — a month, a week (both ends in) and all time — and always add up', () => {
  const leads = [
    ...NOV,
    consult('2026-11-30', { squareConsultTxnId: 'pay_3', caseTypeInterest: 'Visitor Visa' }),   // the week's Monday
    consult('2026-12-06', { consultPayment: staffFee('e-transfer'), caseTypeInterest: 'PR' }),    // the week's Sunday (still ahead: booked all the same)
    consult('2026-12-07', { caseTypeInterest: 'PR' }),                                           // the Monday after
    { fullName: 'Made Up Person', bookingStatus: 'Booked', bookedSlot: '2026-12', caseTypeInterest: 'PR' },   // a hand-typed time with no readable day
  ];
  for (const [month, opts, booked] of [['2026-11', {}, 6], ['2026-12', {}, 3], ['', {}, 9], ['', { from: '2026-11-30', to: '2026-12-06' }, 2], ['', { from: '2026-01-01', to: '2026-01-07' }, 0]]) {
    const k = computeKpis(leads, month, { now: NOW, breakdowns: true, ...opts });
    assert.equal(k.breakdowns.booked, booked, JSON.stringify([month, opts]));
    assert.equal(k.breakdowns.booked, k.consultations.booked);
    assert.equal(typeSum(k.breakdowns), booked);
    assert.equal(howSum(k.breakdowns), booked);
  }
  const wk = computeKpis(leads, '', { now: NOW, breakdowns: true, outcomes: true, from: '2026-11-30', to: '2026-12-06' });
  assert.deepEqual(wk.breakdowns.how, { direct: 0, link: 1, staff: 1, other: 0 });
  assert.equal(wk.period.unreadable, 1, 'the week still says what it could not place');
  assert.equal(typeof wk.outcomes.base, 'number', 'together with the bar');
  const empty = bd([], '2026-11');
  assert.deepEqual(empty, { booked: 0, testNamed: 0, caseTypes: { top: [], other: 0, otherTypes: 0, notRecorded: 0 }, how: { direct: 0, link: 0, staff: 0, other: 0 },
    existingRule: { previousClients: 0 }, sent: { sent: 0, signedSoFar: 0, signedNoSent: 0 }, deadlines: { count: 0, from: '2026-12-05', to: '2027-01-04', days: 30 } });
});

/* ── getKpis and the route ── */

test('getKpis: the block only when asked, from the same one read of the shared lead copy', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  let calls = 0;
  snap.leads = async () => { calls++; return NOV; };
  try {
    const plain = await K.getKpis('2026-11');
    assert.deepEqual(Object.keys(plain), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'months']);
    for (const more of [undefined, null, {}, { breakdowns: false }, { breakdowns: 'true' }, 'breakdowns', true, { outcomes: true }]) assert.ok(!('breakdowns' in await K.getKpis('2026-11', null, more)), String(more));
    calls = 0;
    const one = await K.getKpis('2026-11', null, { breakdowns: true });
    assert.equal(calls, 1, 'the block costs no extra read');
    assert.equal(one.breakdowns.booked, 5);
    assert.ok(!('outcomes' in one));
    const both = await K.getKpis('', null, { outcomes: true, breakdowns: true });
    assert.equal(both.breakdowns.booked, 5);
    assert.equal(typeof both.outcomes.base, 'number');
    const wk = await K.getKpis('', { from: '2026-11-02', to: '2026-11-08' }, { breakdowns: true });
    assert.equal(wk.month, 'period');
    assert.equal(wk.breakdowns.booked, 5);
    assert.ok(!('breakdowns' in await K.getKpis('', { from: '2026-11-02', to: '2026-11-08' })));
  } finally { snap.leads = orig; }
});

function fakeService(answer) {
  const calls = { getKpis: [], readPeriod: [] };
  return {
    calls,
    readPeriod(f, t) { calls.readPeriod.push([f, t]); return K.readPeriod(f, t); },
    async getKpis(...args) { calls.getKpis.push(args); if (answer instanceof Error) throw answer; return answer || { ok: true, args }; },
  };
}
async function ask(query, service) {
  const out = { status: 200, body: undefined };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
  await kpis({ query }, res, { service });
  return out;
}
const WEEK = { from: '2026-11-30', to: '2026-12-06' };

test('route, "breakdowns" OFF: the service is called exactly as it is today, whatever the other parts say', async () => {
  for (const setting of [undefined, '', 'off', 'on', 'breakdown', 'followups']) {
    await withReports(setting, async () => {
      for (const [query, args] of [[{}, ['']], [{ month: '2026-11' }, ['2026-11']], [{ month: 'nonsense' }, ['']], [{ ...WEEK }, ['']], [{ breakdowns: '1' }, ['']]]) {
        const svc = fakeService();
        assert.equal((await ask(query, svc)).status, 200);
        assert.deepEqual(svc.calls.getKpis, [args], `REPORTS=${JSON.stringify(setting)} ${JSON.stringify(query)}`);
        assert.equal(svc.calls.getKpis[0].length, 1, 'one argument, as it always was');
      }
    });
  }
  await withReports('periods', async () => {
    const svc = fakeService();
    await ask({ ...WEEK }, svc);
    assert.deepEqual(svc.calls.getKpis, [['', WEEK]]);
  });
  await withReports('outcomes', async () => {
    const svc = fakeService();
    await ask({ month: '2026-11' }, svc);
    assert.deepEqual(svc.calls.getKpis, [['2026-11', null, { outcomes: true }]], 'the bar alone asks only for the bar');
  });
  await withReports('periods,outcomes', async () => {
    const svc = fakeService();
    await ask({ ...WEEK }, svc);
    assert.deepEqual(svc.calls.getKpis, [['', WEEK, { outcomes: true }]]);
  });
});

test('route, "breakdowns" ON: every mix of parts asks for exactly the parts that are on', async () => {
  await withReports('breakdowns', async () => {
    for (const [query, args] of [
      [{}, ['', null, { breakdowns: true }]],
      [{ month: '2026-11' }, ['2026-11', null, { breakdowns: true }]],
      [{ ...WEEK }, ['', null, { breakdowns: true }]],                       // "periods" off: from/to not read, as today
    ]) {
      const svc = fakeService();
      assert.equal((await ask(query, svc)).status, 200, JSON.stringify(query));
      assert.deepEqual(svc.calls.getKpis, [args], JSON.stringify(query));
      assert.equal(svc.calls.readPeriod.length, 0);
    }
  });
  await withReports('outcomes,breakdowns', async () => {
    const svc = fakeService();
    await ask({ month: '2026-11' }, svc);
    assert.deepEqual(svc.calls.getKpis, [['2026-11', null, { outcomes: true, breakdowns: true }]]);
  });
  await withReports('breakdowns,periods', async () => {
    let svc = fakeService();
    await ask({ ...WEEK }, svc);
    assert.deepEqual(svc.calls.getKpis, [['', WEEK, { breakdowns: true }]]);
    svc = fakeService();
    const bad = await ask({ from: '2026-12-06', to: '2026-11-30' }, svc);
    assert.equal(bad.status, 400);
    assert.equal(svc.calls.getKpis.length, 0);
  });
  await withReports('periods,outcomes,breakdowns', async () => {
    let svc = fakeService();
    await ask({ ...WEEK }, svc);
    assert.deepEqual(svc.calls.getKpis, [['', WEEK, { outcomes: true, breakdowns: true }]]);
    svc = fakeService(new Error('the board could not be read'));
    const failed = await ask({}, svc);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: 'the board could not be read' });
  });
});

test('route, end to end with the real figures: part off = the answer exactly as now; part on = the same answer plus the block', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  const board = [...NOV, consult('2026-11-12', { relationshipWithTdot: PREVIOUS })];
  snap.leads = async () => board;
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const expected = JSON.parse(JSON.stringify({ ...computeKpis(board, '2026-11', { now: NOW }), months: K.distinctMonths(board, NOW) }));
    for (const setting of [undefined, '', 'breakdown', 'periods']) {
      const off = await withReports(setting, () => ask({ month: '2026-11' }));
      assert.equal(off.status, 200);
      assert.deepEqual(JSON.parse(JSON.stringify(off.body)), expected, `REPORTS=${JSON.stringify(setting)}: today's answer`);
      assert.ok(!('breakdowns' in off.body));
      assert.equal(off.body.consultations.existingClients, 0, 'the previous client is "new", as today');
    }
    const on = await withReports('breakdowns', () => ask({ month: '2026-11' }));
    assert.equal(on.body.breakdowns.booked, 6);
    assert.equal(on.body.consultations.existingClients, 1);
    assert.equal(on.body.consultations.newClients, 5);
    const rest = JSON.parse(JSON.stringify(on.body));
    delete rest.breakdowns;
    rest.consultations.existingClients = 0; rest.consultations.newClients = 6;
    assert.deepEqual(rest, expected, 'the block and the card\'s two numbers are the whole difference');
    const wk = await withReports('outcomes,periods,breakdowns', () => ask({ from: '2026-11-02', to: '2026-11-08' }));
    assert.equal(wk.body.breakdowns.booked, 5);
    assert.equal(wk.body.period.from, '2026-11-02');
    assert.equal(typeof wk.body.outcomes.base, 'number');
  } finally { snap.leads = orig; Date.now = realNow; }
});

/* ── the page helper ── */

const RPB = reportBreakdownsUi();
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const answerOf = (leads, month = '2026-11', opts = {}) => JSON.parse(JSON.stringify(computeKpis(leads, month, { now: NOW, breakdowns: true, ...opts })));

test('page helper: the four boxes with their counts, the links and the three footnotes', () => {
  const leads = [...NOV, consult('2026-11-10', { retainerSent: '2026-11-11', retainerSigned: '2026-11-12' }), consult('2026-11-11', { retainerSigned: '2026-11-13' }),
    { fullName: 'Made Up Person', deadlineDate: '2026-12-10' }];
  const html = RPB.lists(answerOf(leads));
  const t = text(html);
  assert.ok(t.includes('By case type — 7 booked Visitor Visa 2 Study Permit 1 Work Permit 1 Not recorded 3'), t);
  assert.ok(t.includes('How it was booked — 7 booked Direct consultation 1 Paid through the booking link 1 Recorded by staff 1 Other / set on the Monday board 4'), t);
  // "of those": signed so far is counted among the ones sent in the period (kpiService: BD.sent.signedSoFar)
  assert.ok(t.includes('Retainer sent 1 sent in this period; 1 of those signed so far 1 signed in this period had no Sent date'), t);
  assert.ok(t.includes('Lead deadlines 1 — Website-form leads who gave a deadline in the next 30 days (not a full deadline list)'), t);
  assert.ok(t.includes('Leads who have signed or are marked Not Wanted are left out. Counted as of today; the Period box does not change it.'));
  assert.ok(!t.includes('not Not Wanted') && !t.includes('whatever the Period box says'));
  assert.ok(html.includes('<a href="/admin/leads">Leads list</a>') && html.includes('<a href="/admin/dashboard?view=deadlines">Client Master → Deadlines</a>'));
  for (const f of ['Case type is what the client asked about unless staff confirmed it.', 'Sent date is the latest send; a re-sent agreement counts in the later period.', "The deadline is the client's own answer on the website form."]) assert.ok(t.includes(f), f);
  assert.ok(t.endsWith('Test records are left out of these lists.'));
  // one note per line (polish 2026-12-07): the three footnotes and the test-records line, each in its own line of the notes block
  assert.ok(html.endsWith('<div class="rp-notes" style="margin:0 0 14px"><div>' + RPB.FOOTNOTES.join('</div><div>') + '</div><div>Test records are left out of these lists.</div></div>'));
  assert.equal(RPB.FOOTNOTES.length, 3);
  assert.ok(!/median/i.test(t), 'no median');
  assert.ok(!/completed|retained/i.test(t), 'never "completed" or "retained"');
  assert.ok(!/%/.test(t), 'no rate is shown');
  assert.ok(!t.includes('Made Up Person'));
  assert.deepEqual(RPB.HOW.map((g) => g.key), Object.keys(answerOf(NOV).breakdowns.how), 'the four groups, in the server\'s order');
});

test('page helper: "The rest" with how many types it holds; no Sent line when there is nothing to say; test records said when there are some', () => {
  const b = { booked: 12, testNamed: 2, caseTypes: { top: [{ label: 'A', count: 9 }], other: 3, otherTypes: 2, notRecorded: 0 }, how: { direct: 0, link: 12, staff: 0, other: 0 }, sent: { sent: 0, signedSoFar: 0, signedNoSent: 0 }, deadlines: { count: 0, days: 30 } };
  let t = text(RPB.lists({ breakdowns: b }));
  // "The rest", not "Other": a case type on the board can itself be called "Other"
  assert.ok(t.includes('A 9 The rest (2 more types) 3 How it was booked'), t);
  assert.ok(!t.includes('Other ('));
  assert.ok(!t.includes('Not recorded'));
  assert.ok(t.includes('Retainer sent 0 sent in this period; 0 of those signed so far Lead deadlines 0 —'), t);
  assert.ok(!t.includes('had no Sent date'));
  // the card counts every booking and the lists leave the test records out: said as why the two numbers differ
  assert.ok(t.endsWith("Test records are left out of these lists; the 'Consultations booked' card still counts 2 test bookings."), t);
  t = text(RPB.lists({ breakdowns: { ...b, testNamed: 1, caseTypes: { top: [], other: 1, otherTypes: 1, notRecorded: 0 } } }));
  assert.ok(t.includes('The rest (1 more type) 1') && t.endsWith("the 'Consultations booked' card still counts 1 test booking."), t);
  // nothing booked: "None", never an empty box
  t = text(RPB.lists({ breakdowns: {} }));
  assert.ok(t.includes('By case type — 0 booked None How it was booked — 0 booked Direct consultation 0'), t);
});

test('page helper: an answer with no block draws nothing; a case type\'s text is escaped; odd values never reach the page as text', () => {
  for (const d of [undefined, null, {}, { breakdowns: null }, { breakdowns: 'yes' }, { breakdowns: 3 }]) {
    assert.equal(RPB.lists(d), '');
    assert.equal(RPB.cardNote(d), '');
  }
  const odd = RPB.lists({ breakdowns: { booked: '<b>3</b>', testNamed: '<i>', caseTypes: { top: [{ label: '<img src=x onerror=1>"\'&', count: 2 }, { label: 'gone', count: -4 }, null], other: '<u>', otherTypes: {}, notRecorded: 'x' },
    how: { direct: '<script>', link: 2.9 }, sent: { sent: '1<script>', signedSoFar: null, signedNoSent: '<b>' }, deadlines: { count: '<img>', days: '<b>' } } });
  assert.ok(!/<b>3|<img|<i>|<script|<u>/.test(odd));
  assert.ok(odd.includes('&lt;img src=x onerror=1&gt;&quot;&#39;&amp;'));
  assert.ok(!text(odd).includes('gone'));
  assert.ok(text(odd).includes('Paid through the booking link 2') && text(odd).includes('in the next 30 days'));
});

test('page helper: the card note is dated, says how many moved, and is only for an answer that carries the block', () => {
  assert.equal(RPB.EXISTING_RULE_SINCE, 'Dec 2026');
  assert.equal(RPB.cardNote({ breakdowns: { existingRule: { previousClients: 2 } } }), ' · a previous client counts as existing since Dec 2026 (2 in this period). All periods use this rule.');
  assert.ok(RPB.cardNote({ breakdowns: {} }).includes('(0 in this period)'));
  assert.ok(RPB.cardNote({ breakdowns: { existingRule: { previousClients: '<b>' } } }).includes('(0 in this period)'));
  assert.ok(!/completed|retained/i.test(RPB.cardNote({ breakdowns: {} })));
});

test('page helper: it refers to nothing outside itself (it is injected with toString)', () => {
  const ctx = vm.createContext({});
  const a = answerOf(NOV);
  assert.equal(vm.runInContext('(' + reportBreakdownsUi.toString() + ')().lists(' + JSON.stringify(a) + ')', ctx), RPB.lists(a));
  assert.equal(vm.runInContext('(' + reportBreakdownsUi.toString() + ')().cardNote(' + JSON.stringify(a) + ')', ctx), RPB.cardNote(a));
  const src = reportBreakdownsUi.toString();
  assert.ok(!src.includes('`') && !src.includes('${'), 'no template text: it lands inside a page script');
  assert.ok(!/<\/script/i.test(src));
});

/* ── the page ── */

function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const ON_ONLY = ['RPB', 'reportBreakdownsUi', 'By case type', 'How it was booked', 'Paid through the booking link', 'Recorded by staff', 'set on the Monday board', 'Lead deadlines', 'not a full deadline list', 'had no Sent date',
  'previous client', 'counts as existing', 'latest send', 'website form', 'rp-bd', 'view=deadlines'];
const HELPER = '\n/* The breakdowns (REPORTS part "breakdowns"): the small lists under the cards and the note on the "New / existing" card. */\nvar RPB = (' + reportBreakdownsUi.toString() + ')();';
const CARD_OFF = "+ kpiCard('New / existing', (c.newClients||0)+' / '+(c.existingClients||0), 'clients booked');";
const CARD_ON = "+ kpiCard('New / existing', (c.newClients||0)+' / '+(c.existingClients||0), 'clients booked'+RPB.cardNote(d));";

test('page, "breakdowns" OFF: the page is today\'s page to the letter — alone and beside each mix of the other parts', async () => {
  const base = await withReports(undefined, () => renderRoute('/summary'));
  for (const setting of ['', 'off', 'on', 'breakdown', 'followups', 'lists']) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    assert.equal(html, base, `REPORTS=${JSON.stringify(setting)}: the same page, to the letter`);
  }
  for (const word of ON_ONLY) assert.ok(!base.includes(word), `off: no "${word}"`);
  assert.ok(base.includes(CARD_OFF), 'the existing card, byte for byte');
  assert.ok(base.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + mini;"), 'the cards are drawn as today');
  for (const setting of ['periods', 'outcomes', 'periods,outcomes']) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    for (const word of ON_ONLY) assert.ok(!html.includes(word), `${setting}: no "${word}"`);
    assert.ok(html.includes(CARD_OFF), `${setting}: the existing card, byte for byte`);
  }
});

test('page: the Client Master page is the same page with the part on or off (the lists are on the Summary only)', async () => {
  const off = await withReports(undefined, () => renderRoute('/'));
  const on = await withReports('periods,outcomes,breakdowns', () => renderRoute('/'));
  assert.equal(on, off);
  for (const word of ON_ONLY) assert.ok(!on.includes(word), `no "${word}"`);
});

test('page, "breakdowns" ON: the scripts parse; the helper is on the page as written; three places are the whole difference — with every mix', async () => {
  for (const [offSetting, onSetting] of [[undefined, ' Breakdowns '], ['periods', 'periods,breakdowns'], ['outcomes', 'outcomes,breakdowns'], ['periods,outcomes', 'breakdowns,periods,outcomes']]) {
    const off = await withReports(offSetting, () => renderRoute('/summary'));
    const html = await withReports(onSetting, () => renderRoute('/summary'));
    assert.notEqual(html, off);
    const scripts = scriptsOf(html);
    assert.ok(scripts.length >= 1);
    for (const s of scripts) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
    assert.ok(html.includes(HELPER), 'the tested function, to the letter');
    assert.equal(html.split('var RPB = ').length, 2, 'once');
    assert.ok(html.indexOf('var RPB = ') < html.indexOf('function renderKpis('), 'before the code that uses it');
    assert.ok(html.includes(CARD_ON));
    assert.ok(html.includes("+ RPB.lists(d) + funnel + split + "), 'the lists sit under the cards (and the bar), above the funnel row');
    if (/outcomes/.test(onSetting)) assert.ok(html.includes("+ RPO.bar(d) + RPB.lists(d) + funnel"), 'under the bar');
    const back = html.replace(HELPER, '').replace(CARD_ON, CARD_OFF).replace('+ RPB.lists(d) + funnel', '+ funnel');
    assert.equal(back, off, `${onSetting}: these three places are the whole difference`);
  }
});

/* Run the page's own Reporting code against a small fake page and a fake fetch. */
async function pageHarness({ setting = 'breakdowns', answers = [] } = {}) {
  const html = await withReports(setting, () => renderRoute('/summary'));
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helpers = (src.includes('var RPP = ') ? 'var RPP = (' + reportPeriodsUi.toString() + ')();\n' : '') + (src.includes('var RPO = ') ? 'var RPO = (' + reportOutcomesUi.toString() + ')();\n' : '')
    + (src.includes('var RPB = ') ? 'var RPB = (' + reportBreakdownsUi.toString() + ')();\n' : '');
  const code = 'var _charts = {};\n' + helpers
    + src.slice(src.indexOf('/* ── Reporting: the monthly consultation'), src.indexOf('/* ── Render all'));
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false, attrs: {}, onchange: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }, getContext() { return {}; } });
  const tags = [{ textContent: '' }, { textContent: '' }, { textContent: '' }];
  const fetched = [];
  const queue = answers.slice();
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => tags },
    peekKey: () => 'made-up-key',
    escHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fetch: (url, opts) => {
      const a = queue.length ? queue.shift() : { status: 200, body: {} };
      const res = { status: a.status, ok: a.status >= 200 && a.status < 300, json: () => Promise.resolve(a.body) };
      fetched.push({ url, opts });
      return Promise.resolve(res);
    },
    Chart: function () { this.destroy = () => {}; },
  };
  el('rp-intro').textContent = 'Consultations and retainers by month.';
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(NOW) + '; };', sandbox);   // the page's clock, fixed
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, els, el, fetched, settle };
}
const MONTHS = ['2026-11', '2026-10'];
const BOARD = [...NOV, consult('2026-11-12', { relationshipWithTdot: PREVIOUS })];

test('page code, "breakdowns" ON alone: a month and All time draw the cards, then the lists, then the funnel row; the card carries its dated note', async () => {
  const month = { ...answerOf(BOARD, '2026-11'), months: MONTHS };
  const all = { ...answerOf(BOARD.slice(0, 2), ''), months: MONTHS };
  const h = await pageHarness({ setting: 'breakdowns', answers: [{ status: 200, body: month }, { status: 200, body: all }] });
  h.sandbox.loadKpis('2026-11');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?month=2026-11', 'asked exactly as before');
  let body = h.els['kpi-body'].innerHTML;
  assert.ok(body.startsWith('<div class="rp-grid">'), 'no heading of its own');
  assert.ok(body.includes(RPB.lists(month)));
  const at = (w) => body.indexOf(w);
  assert.ok(at('New / existing') < at('By case type') && at('Lead deadlines') < at('rp-funnel'), 'cards · lists · the funnel row');
  assert.ok(text(body).includes('New / existing 5 / 1 clients booked · a previous client counts as existing since Dec 2026 (1 in this period). All periods use this rule.'), text(body));
  assert.ok(body.includes('Paid this month'), 'the other cards read as today');
  // the Period box names a month as the chart tags do ("Nov 2026"); what is asked for (the value) stays 2026-11
  assert.equal(h.els['kpi-month'].innerHTML, '<option value="">All time</option><option value="2026-11">Nov 2026</option><option value="2026-10">Oct 2026</option>');
  h.els['kpi-month'].value = ''; h.els['kpi-month'].onchange();
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis');
  body = h.els['kpi-body'].innerHTML;
  assert.ok(text(body).includes('By case type — 2 booked') && text(body).includes('(0 in this period)'));
});

test('page code, all three parts ON: a week draws the heading, the cards, the bar, then the lists, with the week\'s own lines still there', async () => {
  const week = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '', { now: NOW, breakdowns: true, outcomes: true, from: '2026-11-30', to: '2026-12-06' }), months: MONTHS }));
  week.breakdowns = answerOf(BOARD, '2026-11').breakdowns;   // some figures to draw (the page draws what the answer says)
  const h = await pageHarness({ setting: 'periods,outcomes,breakdowns', answers: [{ status: 200, body: week }] });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
  const body = h.els['kpi-body'].innerHTML;
  const at = (w) => body.indexOf(w);
  assert.ok(at('Consultation analytics') < at('Consultations booked') && at('Consultation outcomes') < at('By case type') && at('Lead deadlines') < at('rp-funnel') && at('rp-funnel') < at('are not always the same clients'));
  assert.ok(body.includes(RPB.lists(week)));
  assert.ok(body.includes('Paid in this period'));
});

test('page code, ON: an answer without the block (the part off on the server, an older server in a deploy) draws today\'s figures — no lists, no card note; a failed read leaves no lists', async () => {
  const plain = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-11', { now: NOW }), months: MONTHS }));
  const on = await pageHarness({ setting: 'breakdowns', answers: [{ status: 200, body: plain }, { status: 200, body: { ...answerOf(BOARD), months: MONTHS } }, { status: 500, body: { error: 'the board could not be read' } }] });
  const off = await pageHarness({ setting: '', answers: [{ status: 200, body: plain }] });
  on.sandbox.loadKpis('2026-11'); off.sandbox.loadKpis('2026-11');
  await on.settle(); await off.settle();
  assert.equal(on.els['kpi-body'].innerHTML, off.els['kpi-body'].innerHTML, 'exactly what the page draws with the part off');
  assert.ok(text(on.els['kpi-body'].innerHTML).includes('New / existing 6 / 0 clients booked'));
  on.sandbox.loadKpis('2026-11'); await on.settle();
  assert.ok(on.els['kpi-body'].innerHTML.includes('By case type'));
  on.sandbox.loadKpis('2026-10'); await on.settle();
  assert.ok(on.els['kpi-body'].innerHTML.includes('The figures could not be read: the board could not be read'));
  assert.ok(!on.els['kpi-body'].innerHTML.includes('By case type'));
});

test('page code, OFF: an answer that carries the block anyway is drawn exactly as today (the lists\' code is not on the page)', async () => {
  const withBlock = { ...answerOf(NOV, '2026-11'), months: MONTHS };
  const { breakdowns, ...plain } = withBlock;
  for (const setting of ['', 'periods,outcomes']) {
    const a = await pageHarness({ setting, answers: [{ status: 200, body: withBlock }] });
    const b = await pageHarness({ setting, answers: [{ status: 200, body: plain }] });
    a.sandbox.loadKpis('2026-11'); b.sandbox.loadKpis('2026-11');
    await a.settle(); await b.settle();
    assert.equal(a.els['kpi-body'].innerHTML, b.els['kpi-body'].innerHTML);
    assert.ok(!a.els['kpi-body'].innerHTML.includes('By case type'));
  }
  assert.ok(typeof breakdowns === 'object');
});
