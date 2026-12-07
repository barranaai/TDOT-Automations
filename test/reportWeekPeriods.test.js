'use strict';

// Week periods on Summary → Reporting (round 3 step 1; switch REPORTS part "periods").
// "This week" / "Last week" in the Period box, and /api/kpis?from=&to=.
//
// Pinned here:
//   - the switch: unset / unknown = off, read at call time;
//   - OFF = today: the same answers, the same keys, the same page texts, from/to ignored like any unknown query;
//   - a month by its key = the same month by from–to for well-formed dates; the one difference (a date with a
//     readable month but no readable day) is pinned;
//   - a week is Monday to Sunday in Toronto: across both clock changes, a Sunday 23:30 lead, and sent / signed /
//     paid stamps on a Sunday and on a month's last day;
//   - the route's refusals (400) and the page's own code, run here against a fake page.
// Offline: nothing here reads Monday, Square or Graph. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const vm     = require('node:vm');

const K = require('../src/services/kpiService');
const { computeKpis, readPeriod, dayKey } = K;
const reportParts = require('../config/reportParts');
const { kpis } = require('../src/routes/kpiRoutes');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const { torontoDay } = require('../src/utils/torontoTime');
const dash = require('../src/routes/adminDashboard');

const NOW = Date.parse('2026-12-05T17:00:00Z');   // Sat 5 Dec 2026, 12:00 in Toronto

/** Run fn with REPORTS set to `value` (undefined = not set at all), then put the setting back. */
async function withReports(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'REPORTS');
  const old = process.env.REPORTS;
  if (value === undefined) delete process.env.REPORTS; else process.env.REPORTS = value;
  try { return await fn(); } finally { if (had) process.env.REPORTS = old; else delete process.env.REPORTS; }
}

const LEADS = [
  // booked consultation → sent, signed and paid in October
  { sourceChannel: 'Website', assignedConsultant: 'Consultant A', leadOwner: 'Owner P', createdAt: '2026-10-02T14:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-10-06 10:00', consultationHeld: '2026-10-06', meetingType: 'Virtual', squareConsultTxnId: 't1', confirmedCaseType: 'Study Permit', retainerSent: '2026-10-07', retainerSigned: '2026-10-09', retainerPaid: '2026-10-12', retainerFee: '2000' },
  // signed on October's last day, paid on November's first
  { sourceChannel: 'Google', assignedConsultant: 'Consultant B', createdAt: '2026-10-20T14:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-10-22 11:00', consultationHeld: '2026-10-22', meetingType: 'In-person', squareConsultTxnId: 't2', confirmedCaseType: 'Inland Spousal Sponsorship', retainerSent: '2026-10-30', retainerSigned: '2026-10-31', retainerPaid: '2026-11-01', retainerFee: '3500' },
  // 03:30 UTC on 1 Nov is still 31 Oct in Toronto: an October lead
  { sourceChannel: '', createdAt: '2026-11-01T03:30:00Z' },
  // 04:30 UTC on 1 Nov is 00:30 on 1 Nov in Toronto: a November lead
  { sourceChannel: 'Website', createdAt: '2026-11-01T04:30:00Z' },
  // an abandoned hold and a hold still running in November
  { sourceChannel: 'Instagram', createdAt: '2026-11-02T15:00:00Z', bookingStatus: 'Abandoned', bookedSlot: '2026-11-04 10:00' },
  { sourceChannel: 'Instagram', createdAt: '2026-11-03T15:00:00Z', bookingStatus: 'Slot Held', bookedSlot: '2026-11-28 10:00', slotHeldUntil: '2027-01-01T00:00:00Z' },
  // a phone consultation paid in cash (recorded by staff), held in November
  { sourceChannel: 'Referral', assignedConsultant: 'Consultant A', createdAt: '2026-11-05T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-11-10 09:30', consultationHeld: '2026-11-10', meetingType: 'Phone', consultPayment: JSON.stringify({ v: 1, kind: 'cash', amountCents: 15000, on: '2026-11-10', by: 'Staff One', at: '2026-11-10T15:00:00Z' }) },
  // a walk-in signed in November, and a lead converted into a direct retainer
  { sourceChannel: 'Direct Retainer', assignedConsultant: 'Consultant A', createdAt: '2026-11-05T15:00:00Z', retainerSigned: '2026-11-06', confirmedCaseType: 'Study Permit', retainerFee: '1500' },
  { sourceChannel: 'Direct Retainer', originalChannel: 'Phone', assignedConsultant: 'Consultant B', createdAt: '2026-09-15T15:00:00Z', retainerSigned: '2026-11-07', retainerPaid: '2026-11-30', retainerFee: '1800' },
  // booked for later in December (upcoming at NOW), and one already held this week
  { sourceChannel: 'Website', assignedConsultant: 'Consultant A', createdAt: '2026-11-30T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-12-15 10:00', meetingType: 'Virtual' },
  { sourceChannel: 'Website', assignedConsultant: 'Consultant B', createdAt: '2026-12-01T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-12-03 10:00', consultationHeld: '2026-12-03', meetingType: 'Virtual', squareConsultTxnId: 't3', retainerSent: '2026-12-04' },
  // a leap day
  { sourceChannel: 'Website', createdAt: '2028-02-29T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2028-02-29 10:00', consultationHeld: '2028-02-29', squareConsultTxnId: 't4', retainerSigned: '2028-02-29' },
];

/** The figures without the two keys that only name the window (month) or exist only for a period. */
function figures(k) { const { month, period, ...rest } = k; return JSON.parse(JSON.stringify(rest)); }
function lastDayOf(mk) { const [y, m] = mk.split('-').map(Number); return `${mk}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; }

/* ── the switch ── */

test('REPORTS: unset, empty or an unknown word = off; "periods" in the list = on; read on every call', () => {
  for (const v of [undefined, '', ' ', 'off', 'on', 'true', '1', 'yes', 'all', 'period', 'periodsx', 'weeks', 'weekly,followups', 'periods outcomes', ';periods']) {
    const env = v === undefined ? {} : { REPORTS: v };
    assert.equal(reportParts.on('periods', env), false, `REPORTS=${JSON.stringify(v)} is off`);
    assert.deepEqual(reportParts.parts(env), []);
  }
  for (const v of ['periods', 'PERIODS', ' Periods ', 'periods,followups', 'followups, periods ,weekly', 'periods,periods', 'nonsense,periods']) {
    assert.equal(reportParts.on('periods', { REPORTS: v }), true, `REPORTS=${JSON.stringify(v)} is on`);
    assert.deepEqual(reportParts.parts({ REPORTS: v }), ['periods'], 'each part once; a word that is not built is ignored');
  }
  // a part that is not built is never on, whatever the setting says
  // ("outcomes" was in these lists until round 3 step 2 built it — its own tests are in test/reportOutcomeBar.test.js;
  //  "breakdowns" until step 5 — test/reportBreakdowns.test.js; "checks" until step 7 — test/reportProcessChecks.test.js)
  for (const p of ['followups', '', undefined, 'constructor', 'toString']) assert.equal(reportParts.on(p, { REPORTS: 'periods,outcomes,breakdowns,checks,followups,constructor' }), false, String(p));
  assert.deepEqual(reportParts.BUILT.slice(0, 2), ['periods', 'outcomes']);   // later steps add their own words after these
});

test('REPORTS is read at call time from the real setting', async () => {
  await withReports(undefined, () => assert.equal(reportParts.on('periods'), false));
  await withReports('periods', () => assert.equal(reportParts.on('periods'), true));
  await withReports('off', () => assert.equal(reportParts.on('periods'), false));
});

/* ── the period check ── */

test('readPeriod: both needed, real YYYY-MM-DD days, from on or before to, at most 366 days', () => {
  assert.deepEqual(readPeriod('2026-11-30', '2026-12-06'), { from: '2026-11-30', to: '2026-12-06' });
  assert.deepEqual(readPeriod('2026-12-05', '2026-12-05'), { from: '2026-12-05', to: '2026-12-05' }, 'one day is a period');
  assert.deepEqual(readPeriod(' 2026-11-30 ', '2026-12-06'), { from: '2026-11-30', to: '2026-12-06' });
  // a whole leap year is 366 days and is allowed; one day more is not
  assert.deepEqual(readPeriod('2028-01-01', '2028-12-31'), { from: '2028-01-01', to: '2028-12-31' });
  assert.match(readPeriod('2028-01-01', '2029-01-01').error, /at most 366 days/);
  assert.match(readPeriod('2026-01-01', '2027-01-02').error, /at most 366 days/);
  assert.ok(!readPeriod('2026-01-01', '2027-01-01').error, '366 days with both ends counted');
  for (const [f, t] of [['2026-11-30', ''], ['', '2026-12-06'], [undefined, '2026-12-06'], ['2026-11-30', undefined], [undefined, undefined], [null, null], ['2026-11-30', ['2026-12-06', '2026-12-07']], [20261130, 20261206]]) {
    assert.match(readPeriod(f, t).error, /Both from and to are needed/, JSON.stringify([f, t]));
  }
  for (const [f, t] of [['2026-11-30', '2026-12-6'], ['30-11-2026', '2026-12-06'], ['2026-02-30', '2026-03-05'], ['2026-11-01', '2026-11-31'], ['2026-13-01', '2026-13-05'], ['2026-11', '2026-12'], ['2026-11-30T00:00:00Z', '2026-12-06'], ['today', 'tomorrow']]) {
    assert.match(readPeriod(f, t).error, /real dates written YYYY-MM-DD/, JSON.stringify([f, t]));
  }
  assert.match(readPeriod('2026-12-06', '2026-11-30').error, /from must not be after to/);
});

/* ── the figures ── */

test('OFF path of computeKpis: no from/to = the same keys and the same month label as before (no "period" key)', () => {
  for (const m of ['', '2026-10', '2026-11']) {
    const k = computeKpis(LEADS, m, { now: NOW });
    assert.deepEqual(Object.keys(k), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel']);
    assert.equal(k.month, m || 'all');
    assert.ok(!('period' in k));
    // undefined from/to (a caller that spreads optional values) is still "no period"
    assert.deepEqual(computeKpis(LEADS, m, { now: NOW, from: undefined, to: undefined }), k);
  }
});

test('a month by its key = the same month by from–to, for well-formed dates (every figure)', () => {
  for (const mk of ['2026-09', '2026-10', '2026-11', '2026-12', '2028-02', '2027-05']) {
    const byKey = computeKpis(LEADS, mk, { now: NOW });
    const byRange = computeKpis(LEADS, '', { now: NOW, from: `${mk}-01`, to: lastDayOf(mk) });
    assert.deepEqual(figures(byRange), figures(byKey), mk);
    assert.equal(byRange.month, 'period');
    assert.deepEqual(byRange.period, { from: `${mk}-01`, to: lastDayOf(mk), unreadable: 0 });
  }
  // the fixture is not empty where it matters
  const oct = computeKpis(LEADS, '', { now: NOW, from: '2026-10-01', to: '2026-10-31' });
  assert.equal(oct.funnel.leads, 3);            // two October leads + the 31 Oct 23:30 one
  assert.equal(oct.consultations.booked, 2);
  assert.equal(oct.retainers.signed, 2);
  assert.equal(oct.retainers.paid, 1);          // the second was paid on 1 Nov
  const nov = computeKpis(LEADS, '', { now: NOW, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(nov.consultations.abandonedHolds, 1);
  assert.equal(nov.consultations.holdsInProgress, 1);
  assert.equal(nov.consultations.paidByStaff, 1);
  assert.equal(nov.consultations.revenue, 150);
  assert.equal(nov.retainers.paid, 2);
  assert.deepEqual(nov.funnel.retainedFrom, { booked: 0, converted: 1, walkIn: 1 });
});

test('the whole fixture by from–to (one year) adds up to the months inside it', () => {
  const year = computeKpis(LEADS, '', { now: NOW, from: '2026-01-01', to: '2026-12-31' });
  let leads = 0, booked = 0, signed = 0, paid = 0;
  for (let m = 1; m <= 12; m++) {
    const k = computeKpis(LEADS, `2026-${String(m).padStart(2, '0')}`, { now: NOW });
    leads += k.funnel.leads; booked += k.consultations.booked; signed += k.retainers.signed; paid += k.retainers.paid;
  }
  assert.deepEqual([year.funnel.leads, year.consultations.booked, year.retainers.signed, year.retainers.paid], [leads, booked, signed, paid]);
  assert.equal(year.totalLeads, LEADS.length, 'totalLeads is the whole board, as in every answer');
});

test('the unreadable-day rule: a readable month with no readable day counts under its MONTH; a from–to period leaves it out and says how many', () => {
  const rows = [
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-11', assignedConsultant: 'Consultant A', meetingType: 'Virtual' },            // typed by hand: month only
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-11-31 10:00', assignedConsultant: 'Consultant A', meetingType: 'Virtual' },   // not a real day
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-11-5 2pm', assignedConsultant: 'Consultant B' },                              // one-digit day
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-11-12 10:00', assignedConsultant: 'Consultant B', meetingType: 'Virtual' },   // well-formed
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-12', retainerSigned: '2026-12-xx' },                                           // December, two unreadable dates: ONE record
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: 'next Tuesday' },                                                                    // no month either: never counted, never listed
    { createdAt: '2026-11-03T15:00:00Z', bookedSlot: '2026-03' },                                                                         // unreadable, but in March
  ];
  // by month key (today's rule, unchanged): all three November slots count
  const nov = computeKpis(rows, '2026-11', { now: NOW });
  assert.equal(nov.consultations.booked, 4);
  assert.equal(nov.consultations.byConsultant['Consultant A'], 2);
  assert.ok(!('period' in nov));
  // the same month by from–to: only the well-formed one, and the three are reported
  const novRange = computeKpis(rows, '', { now: NOW, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(novRange.consultations.booked, 1);
  assert.deepEqual(novRange.consultations.byConsultant, { 'Consultant B': 1 });
  assert.equal(novRange.period.unreadable, 3);
  assert.equal(novRange.funnel.leads, 7, 'the arrival dates are instants: always readable');
  // a week inside November: the same three
  assert.equal(computeKpis(rows, '', { now: NOW, from: '2026-11-09', to: '2026-11-15' }).period.unreadable, 3);
  assert.equal(computeKpis(rows, '', { now: NOW, from: '2026-11-09', to: '2026-11-15' }).consultations.booked, 1);
  // a week that touches November and December: both months' records, the two-date record once
  const straddle = computeKpis(rows, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' });
  assert.equal(straddle.period.unreadable, 4);
  assert.equal(straddle.consultations.booked, 0);
  assert.equal(straddle.retainers.signed, 0);
  // a week in October: none of them can be in it
  assert.equal(computeKpis(rows, '', { now: NOW, from: '2026-10-05', to: '2026-10-11' }).period.unreadable, 0);
  // all time (no period) is as before: every date with a readable month counts
  assert.equal(computeKpis(rows, '', { now: NOW }).consultations.booked, 6);
  assert.equal(dayKey('2026-11'), '');
  assert.equal(dayKey('2026-11-31 10:00'), '');
  assert.equal(dayKey('2026-11-12 10:00'), '2026-11-12');
  assert.equal(dayKey('2026-11-02T04:30:00Z'), '2026-11-01', 'an instant is read as its Toronto day');
  assert.equal(dayKey(''), '');
  assert.equal(dayKey(null), '');
});

test('a staff-recorded payment with no booked time counts by the day it was received, in a period too', () => {
  const rows = [{ createdAt: '2026-11-03T15:00:00Z', consultPayment: JSON.stringify({ v: 1, kind: 'e-transfer', amountCents: 20000, on: '2026-11-12', by: 'Staff One', at: '2026-11-12T15:00:00Z' }) }];
  const month = computeKpis(rows, '2026-11', { now: NOW });
  const inWeek = computeKpis(rows, '', { now: NOW, from: '2026-11-09', to: '2026-11-15' });
  const otherWeek = computeKpis(rows, '', { now: NOW, from: '2026-11-16', to: '2026-11-22' });
  assert.equal(month.consultations.paidByStaff, 1);
  assert.deepEqual([inWeek.consultations.paidByStaff, inWeek.consultations.revenue], [month.consultations.paidByStaff, month.consultations.revenue]);
  assert.deepEqual([otherWeek.consultations.paidByStaff, otherWeek.consultations.revenue], [0, 0]);
});

test('a week across the spring clock change (Mon 2 – Sun 8 Mar 2026): the Toronto day decides, at both ends', () => {
  const wk = { now: NOW, from: '2026-03-02', to: '2026-03-08' };
  const lead = (createdAt) => computeKpis([{ sourceChannel: 'Website', createdAt }], '', wk).funnel.leads;
  assert.equal(lead('2026-03-02T04:30:00Z'), 0, 'Sun 1 Mar 23:30 (winter time): the week before');
  assert.equal(lead('2026-03-02T05:30:00Z'), 1, 'Mon 2 Mar 00:30 (winter time)');
  assert.equal(lead('2026-03-08T06:30:00Z'), 1, 'Sun 8 Mar 01:30, just before the clocks go forward');
  assert.equal(lead('2026-03-08T07:30:00Z'), 1, 'Sun 8 Mar 03:30, just after');
  assert.equal(lead('2026-03-09T03:30:00Z'), 1, 'Sun 8 Mar 23:30 (summer time): still that Sunday');
  assert.equal(lead('2026-03-09T04:30:00Z'), 0, 'Mon 9 Mar 00:30 (summer time): the next week');
});

test('a week across the autumn clock change (Mon 26 Oct – Sun 1 Nov 2026): the Toronto day decides, at both ends', () => {
  const wk = { now: NOW, from: '2026-10-26', to: '2026-11-01' };
  const lead = (createdAt) => computeKpis([{ sourceChannel: 'Website', createdAt }], '', wk).funnel.leads;
  assert.equal(lead('2026-10-26T03:30:00Z'), 0, 'Sun 25 Oct 23:30 (summer time): the week before');
  assert.equal(lead('2026-10-26T04:30:00Z'), 1, 'Mon 26 Oct 00:30 (summer time)');
  assert.equal(lead('2026-11-01T05:30:00Z'), 1, 'Sun 1 Nov 01:30, the first time round');
  assert.equal(lead('2026-11-01T06:30:00Z'), 1, 'Sun 1 Nov 01:30, the second time round');
  assert.equal(lead('2026-11-02T04:30:00Z'), 1, 'Sun 1 Nov 23:30 (winter time): still that Sunday — 04:30 on Monday in UTC');
  assert.equal(lead('2026-11-02T05:30:00Z'), 0, 'Mon 2 Nov 00:30 (winter time): the next week');
});

test('a Sunday 23:30 lead belongs to that Sunday\'s week (and month), not to the UTC Monday', () => {
  // Sun 6 Dec 2026 23:30 in Toronto = 04:30 on Mon 7 Dec in UTC
  const rows = [{ sourceChannel: 'Website', createdAt: '2026-12-07T04:30:00Z' }];
  assert.equal(computeKpis(rows, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' }).funnel.leads, 1);
  assert.equal(computeKpis(rows, '', { now: NOW, from: '2026-12-07', to: '2026-12-13' }).funnel.leads, 0);
  // Mon 30 Nov 23:30 in Toronto = 04:30 on 1 Dec in UTC: November's last day, and the week of 30 Nov
  const eom = [{ sourceChannel: 'Website', createdAt: '2026-12-01T04:30:00Z' }];
  assert.equal(computeKpis(eom, '2026-11', { now: NOW }).funnel.leads, 1);
  assert.equal(computeKpis(eom, '2026-12', { now: NOW }).funnel.leads, 0);
  assert.equal(computeKpis(eom, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' }).funnel.leads, 1);
  assert.equal(computeKpis(eom, '', { now: NOW, from: '2026-11-23', to: '2026-11-29' }).funnel.leads, 0);
});

test('sent, signed and paid at 23:30 on a Sunday and on a month\'s last day: counted on the day the stamp SAYS', () => {
  const count = (rows, opts, month = '') => { const k = computeKpis(rows, month, { now: NOW, ...opts }); return [k.retainers.sent, k.retainers.signed, k.retainers.paid, k.funnel.retained, k.funnel.paid]; };
  const all = (day) => [{ createdAt: '2026-10-01T15:00:00Z', retainerSent: day, retainerSigned: day, retainerPaid: day }];
  const thisWeek = { from: '2026-11-30', to: '2026-12-06' }, nextWeek = { from: '2026-12-07', to: '2026-12-13' }, weekBefore = { from: '2026-11-23', to: '2026-11-29' };
  // (1) the stamp is the Toronto day (what the DATE_STAMPS_TORONTO switch writes): Sunday 6 Dec stays in its week
  assert.deepEqual(count(all('2026-12-06'), thisWeek), [1, 1, 1, 1, 1]);
  assert.deepEqual(count(all('2026-12-06'), nextWeek), [0, 0, 0, 0, 0]);
  // (2) the stamp is the UTC day (how the four stamps are written today): 23:30 on Sunday 6 Dec is stored as Mon 7 Dec,
  //     so it is counted in the NEXT week — one day late. Known, and not something a report can undo.
  assert.deepEqual(count(all('2026-12-07'), thisWeek), [0, 0, 0, 0, 0]);
  assert.deepEqual(count(all('2026-12-07'), nextWeek), [1, 1, 1, 1, 1]);
  // (3) a month's last day (Mon 30 Nov 2026): the Toronto-day stamp is November and the week of 30 Nov …
  assert.deepEqual(count(all('2026-11-30'), {}, '2026-11'), [1, 1, 1, 1, 1]);
  assert.deepEqual(count(all('2026-11-30'), {}, '2026-12'), [0, 0, 0, 0, 0]);
  assert.deepEqual(count(all('2026-11-30'), thisWeek), [1, 1, 1, 1, 1]);
  assert.deepEqual(count(all('2026-11-30'), weekBefore), [0, 0, 0, 0, 0]);
  //     … and the UTC-day stamp taken at 23:30 that evening (1 Dec) is December — the same week here, the next month
  assert.deepEqual(count(all('2026-12-01'), {}, '2026-11'), [0, 0, 0, 0, 0]);
  assert.deepEqual(count(all('2026-12-01'), {}, '2026-12'), [1, 1, 1, 1, 1]);
  assert.deepEqual(count(all('2026-12-01'), thisWeek), [1, 1, 1, 1, 1]);
  // (4) a stamp written as an instant with its zone is read as its Toronto day, in a week as in a month
  assert.deepEqual(count(all('2026-12-07T04:30:00Z'), thisWeek), [1, 1, 1, 1, 1]);
  assert.deepEqual(count(all('2026-12-01T04:30:00Z'), {}, '2026-11'), [1, 1, 1, 1, 1]);
});

test('computeKpis stays pure with a period: nothing is changed, a wrong period throws, month and period together throw', () => {
  const frozen = JSON.parse(JSON.stringify(LEADS)).map((l) => Object.freeze(l));
  Object.freeze(frozen);
  const before = JSON.stringify(frozen);
  const a = computeKpis(frozen, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' });
  const b = computeKpis(frozen, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' });
  assert.deepEqual(a, b, 'the same question twice = the same answer');
  assert.equal(JSON.stringify(frozen), before);
  assert.throws(() => computeKpis(LEADS, '', { now: NOW, from: '2026-11-30' }), /Both from and to are needed/);
  assert.throws(() => computeKpis(LEADS, '', { now: NOW, to: '2026-12-06' }), /Both from and to are needed/);
  assert.throws(() => computeKpis(LEADS, '', { now: NOW, from: '2026-12-06', to: '2026-11-30' }), /from must not be after to/);
  assert.throws(() => computeKpis(LEADS, '', { now: NOW, from: '2026-01-01', to: '2027-06-01' }), /at most 366 days/);
  assert.throws(() => computeKpis(LEADS, '2026-11', { now: NOW, from: '2026-11-30', to: '2026-12-06' }), /not both/);
  const src = fs.readFileSync(require.resolve('../src/services/kpiService'), 'utf8');
  assert.ok(!/process\.env\.REPORTS|reportParts/.test(src), 'the switch is the route\'s business: the figures never read it');
});

test('this week at NOW: held vs upcoming still follow the clock, inside the week', () => {
  const k = computeKpis(LEADS, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' });
  assert.equal(k.funnel.leads, 2);                  // 30 Nov and 1 Dec
  assert.equal(k.consultations.booked, 1);          // 3 Dec; the 15 Dec one is not in this week
  assert.equal(k.consultations.held, 1);
  assert.equal(k.consultations.upcoming, 0);
  assert.equal(k.retainers.sent, 1);
  assert.equal(k.retainers.paid, 1);                // paid 30 Nov
  assert.deepEqual(k.period, { from: '2026-11-30', to: '2026-12-06', unreadable: 0 });
  // the week of 14 Dec: the booking is there, and it is still ahead
  const later = computeKpis(LEADS, '', { now: NOW, from: '2026-12-14', to: '2026-12-20' });
  assert.deepEqual([later.consultations.booked, later.consultations.held, later.consultations.upcoming], [1, 0, 1]);
});

test('getKpis: one read of the shared lead copy either way; no period = the answer as before', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  let calls = 0;
  snap.leads = async () => { calls++; return LEADS; };
  try {
    const month = await K.getKpis('2026-10');
    assert.equal(calls, 1);
    assert.deepEqual(Object.keys(month), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'months']);
    assert.equal(month.month, '2026-10');
    assert.deepEqual(await K.getKpis('2026-10', null), month);
    assert.equal((await K.getKpis()).month, 'all');
    calls = 0;
    const wk = await K.getKpis('', { from: '2026-11-30', to: '2026-12-06' });
    assert.equal(calls, 1, 'a week costs the same one read of the copy');
    assert.equal(wk.month, 'period');
    assert.equal(wk.period.from, '2026-11-30');
    assert.ok(Array.isArray(wk.months) && wk.months.length > 0, 'the month list still comes with it');
    // a period wins over a month handed in by mistake (the route refuses that mix before it gets here)
    assert.deepEqual((await K.getKpis('2026-10', { from: '2026-11-30', to: '2026-12-06' })).period, wk.period);
  } finally { snap.leads = orig; }
});

/* ── the route ── */

function fakeService(answer) {
  const calls = { getKpis: [], readPeriod: [] };
  return {
    calls,
    readPeriod(f, t) { calls.readPeriod.push([f, t]); return readPeriod(f, t); },
    async getKpis(...args) { calls.getKpis.push(args); if (answer instanceof Error) throw answer; return answer || { ok: true, args }; },
  };
}
async function ask(query, service) {
  const out = { status: 200, body: undefined };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
  await kpis({ query }, res, { service });
  return out;
}

test('route, switch OFF: from/to are not read — every request gets the answer it got before', async () => {
  for (const setting of [undefined, '', 'off', 'on', 'followups', 'period']) {
    await withReports(setting, async () => {
      const cases = [
        [{}, ['']],
        [{ month: '2026-11' }, ['2026-11']],
        [{ month: 'nonsense' }, ['']],
        [{ from: '2026-11-30', to: '2026-12-06' }, ['']],                      // ignored like ?anything=else: all time, as today
        [{ from: 'x' }, ['']],                                                 // not even checked
        [{ month: '2026-11', from: '2026-11-30', to: '2026-12-06' }, ['2026-11']],
        [{ anything: 'else' }, ['']],
      ];
      for (const [query, args] of cases) {
        const svc = fakeService();
        const out = await ask(query, svc);
        assert.equal(out.status, 200, JSON.stringify(query));
        assert.deepEqual(svc.calls.getKpis, [args], `REPORTS=${JSON.stringify(setting)} ${JSON.stringify(query)}`);
        assert.equal(svc.calls.readPeriod.length, 0);
      }
    });
  }
});

test('route, switch ON: ?from=&to= answers that period; ?month= and no query are unchanged', async () => {
  await withReports('periods', async () => {
    let svc = fakeService();
    let out = await ask({ from: '2026-11-30', to: '2026-12-06' }, svc);
    assert.equal(out.status, 200);
    assert.deepEqual(svc.calls.getKpis, [['', { from: '2026-11-30', to: '2026-12-06' }]]);
    for (const [query, args] of [[{}, ['']], [{ month: '2026-11' }, ['2026-11']], [{ month: 'nonsense' }, ['']], [{ anything: 'else' }, ['']]]) {
      svc = fakeService();
      out = await ask(query, svc);
      assert.equal(out.status, 200);
      assert.deepEqual(svc.calls.getKpis, [args], JSON.stringify(query));
      assert.equal(svc.calls.readPeriod.length, 0, 'a month question never touches the period check');
    }
    // an empty month beside a period is no month
    svc = fakeService();
    out = await ask({ month: '', from: '2026-11-30', to: '2026-12-06' }, svc);
    assert.equal(out.status, 200);
    assert.deepEqual(svc.calls.getKpis, [['', { from: '2026-11-30', to: '2026-12-06' }]]);
  });
});

test('route, switch ON: a wrong period is refused with 400 and the reason — never answered as another period', async () => {
  await withReports('periods', async () => {
    const refused = [
      [{ from: '2026-11-30' }, /Both from and to are needed/],
      [{ to: '2026-12-06' }, /Both from and to are needed/],
      [{ from: '', to: '' }, /Both from and to are needed/],
      [{ from: '2026-11-30', to: '' }, /Both from and to are needed/],
      [{ from: ['2026-11-30', '2026-11-23'], to: '2026-12-06' }, /Both from and to are needed/],
      [{ from: '2026-11-30', to: '06-12-2026' }, /real dates written YYYY-MM-DD/],
      [{ from: '2026-02-30', to: '2026-03-05' }, /real dates written YYYY-MM-DD/],
      [{ from: '2026-12-06', to: '2026-11-30' }, /from must not be after to/],
      [{ from: '2026-01-01', to: '2027-01-02' }, /at most 366 days/],
      [{ month: '2026-11', from: '2026-11-30', to: '2026-12-06' }, /not both/],
      [{ month: 'nonsense', from: '2026-11-30', to: '2026-12-06' }, /not both/],
    ];
    for (const [query, why] of refused) {
      const svc = fakeService();
      const out = await ask(query, svc);
      assert.equal(out.status, 400, JSON.stringify(query));
      assert.match(out.body.error, why);
      assert.equal(svc.calls.getKpis.length, 0, 'nothing is read for a refused question');
    }
    // 366 days is allowed
    const svc = fakeService();
    assert.equal((await ask({ from: '2028-01-01', to: '2028-12-31' }, svc)).status, 200);
  });
});

test('route: a failed read is a 500 with the reason, on and off', async () => {
  for (const setting of [undefined, 'periods']) {
    await withReports(setting, async () => {
      for (const query of [{ month: '2026-11' }, { from: '2026-11-30', to: '2026-12-06' }]) {
        const out = await ask(query, fakeService(new Error('the board could not be read')));
        assert.equal(out.status, 500);
        assert.deepEqual(out.body, { error: 'the board could not be read' });
      }
    });
  }
});

test('route, end to end with the real figures: the week\'s answer carries the week', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  snap.leads = async () => LEADS;
  try {
    await withReports('periods', async () => {
      const out = await ask({ from: '2026-11-30', to: '2026-12-06' });
      assert.equal(out.status, 200);
      assert.equal(out.body.period.from, '2026-11-30');
      assert.equal(out.body.period.to, '2026-12-06');
      assert.equal(out.body.funnel.leads, 2);
    });
    await withReports(undefined, async () => {
      const out = await ask({ from: '2026-11-30', to: '2026-12-06' });
      assert.equal(out.body.month, 'all');
      assert.ok(!('period' in out.body), 'off: the all-time answer, with no period on it — the page will not draw it as a week');
    });
  } finally { snap.leads = orig; }
});

test('server.js: /api/kpis is behind the /api key gate and handed to the route file; the trend route is untouched', () => {
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const gate = server.indexOf("app.use('/api', requireApiKey)");
  const route = server.indexOf("app.get('/api/kpis', (req, res) => require('./routes/kpiRoutes').kpis(req, res));");
  assert.ok(gate > 0 && route > gate, 'registered after the gate');
  assert.equal((server.match(/app\.get\('\/api\/kpis'/g) || []).length, 1);
  assert.ok(server.includes("res.json(await require('./services/kpiService').getTrend(month));"));
  const routes = fs.readFileSync(require.resolve('../src/routes/kpiRoutes'), 'utf8');
  assert.ok(!/require\([^)]*(monday|square|graph|leadSnapshot)/i.test(routes), 'the route reads nothing itself: the service does, from the shared copy');
});

/* ── the page helper (the very function the page runs) ── */

const RPP = reportPeriodsUi();

test('page helper: "This week" and "Last week" are Monday to Sunday in Toronto', () => {
  // Sat 5 Dec 2026, noon in Toronto
  assert.deepEqual(RPP.ask('this-week', NOW), { from: '2026-11-30', to: '2026-12-06', query: '?from=2026-11-30&to=2026-12-06' });
  assert.deepEqual(RPP.ask('last-week', NOW), { from: '2026-11-23', to: '2026-11-29', query: '?from=2026-11-23&to=2026-11-29' });
  // a Monday is the first day of its own week; a Sunday the last
  assert.equal(RPP.ask('this-week', Date.parse('2026-11-30T17:00:00Z')).from, '2026-11-30');
  assert.equal(RPP.ask('this-week', Date.parse('2026-12-06T17:00:00Z')).from, '2026-11-30');
  // Sunday 23:30 in Toronto is already Monday in UTC: still the week that ends that Sunday
  assert.deepEqual(RPP.ask('this-week', Date.parse('2026-12-07T04:30:00Z')), { from: '2026-11-30', to: '2026-12-06', query: '?from=2026-11-30&to=2026-12-06' });
  assert.equal(RPP.ask('this-week', Date.parse('2026-12-07T05:30:00Z')).from, '2026-12-07', 'Monday 00:30 in Toronto: the new week');
  assert.equal(RPP.ask('last-week', Date.parse('2026-12-07T05:30:00Z')).from, '2026-11-30');
  // across a year end: Fri 1 Jan 2027 is in the week of Mon 28 Dec 2026
  assert.deepEqual(RPP.ask('this-week', Date.parse('2027-01-01T17:00:00Z')), { from: '2026-12-28', to: '2027-01-03', query: '?from=2026-12-28&to=2027-01-03' });
  // every week is seven days, Monday first
  for (let i = 0; i < 400; i++) {
    const w = RPP.ask('this-week', NOW + i * 86400000 + 3600000 * (i % 24));
    const f = new Date(w.from + 'T00:00:00Z'), t = new Date(w.to + 'T00:00:00Z');
    assert.equal(f.getUTCDay(), 1, w.from + ' is a Monday');
    assert.equal(t.getUTCDay(), 0, w.to + ' is a Sunday');
    assert.equal((t - f) / 86400000, 6);
  }
  // not a week choice: the caller asks as it always did
  for (const v of ['', '2026-11', undefined, null, 'week', 'This week', 'next-week']) assert.equal(RPP.ask(v, NOW), null, String(v));
  assert.equal(RPP.isWeek('this-week'), true);
  assert.equal(RPP.isWeek('2026-11'), false);
});

test('page helper: the weeks across both clock changes, and its "today" agrees with the app\'s Toronto helper', () => {
  // spring: clocks go forward on Sun 8 Mar 2026
  assert.equal(RPP.ask('this-week', Date.parse('2026-03-08T06:30:00Z')).from, '2026-03-02', 'Sun 01:30, before');
  assert.equal(RPP.ask('this-week', Date.parse('2026-03-08T07:30:00Z')).from, '2026-03-02', 'Sun 03:30, after');
  assert.deepEqual(RPP.ask('this-week', Date.parse('2026-03-09T03:30:00Z')), { from: '2026-03-02', to: '2026-03-08', query: '?from=2026-03-02&to=2026-03-08' });
  assert.equal(RPP.ask('this-week', Date.parse('2026-03-09T04:30:00Z')).from, '2026-03-09', 'Mon 00:30 summer time');
  assert.deepEqual(RPP.ask('last-week', Date.parse('2026-03-09T04:30:00Z')), { from: '2026-03-02', to: '2026-03-08', query: '?from=2026-03-02&to=2026-03-08' });
  assert.equal(RPP.ask('this-week', Date.parse('2026-03-02T04:30:00Z')).from, '2026-02-23', 'Sun 1 Mar 23:30 winter time');
  // autumn: clocks go back on Sun 1 Nov 2026
  assert.equal(RPP.ask('this-week', Date.parse('2026-11-01T05:30:00Z')).from, '2026-10-26', 'Sun 01:30, first time round');
  assert.equal(RPP.ask('this-week', Date.parse('2026-11-01T06:30:00Z')).from, '2026-10-26', 'Sun 01:30, second time round');
  assert.deepEqual(RPP.ask('this-week', Date.parse('2026-11-02T04:30:00Z')), { from: '2026-10-26', to: '2026-11-01', query: '?from=2026-10-26&to=2026-11-01' });
  assert.equal(RPP.ask('this-week', Date.parse('2026-11-02T05:30:00Z')).from, '2026-11-02', 'Mon 00:30 winter time');
  assert.deepEqual(RPP.ask('last-week', Date.parse('2026-11-02T05:30:00Z')), { from: '2026-10-26', to: '2026-11-01', query: '?from=2026-10-26&to=2026-11-01' });
  // the same "today" as src/utils/torontoTime, hour by hour over both changes and a year end
  for (const start of ['2026-03-07T00:00:00Z', '2026-10-31T00:00:00Z', '2026-12-30T00:00:00Z']) {
    for (let h = 0; h < 96; h++) {
      const t = Date.parse(start) + h * 3600000;
      assert.equal(RPP.torontoToday(t), torontoDay(new Date(t).toISOString()));
    }
  }
  // and every week the page asks for is one the server accepts
  for (const t of [NOW, Date.parse('2026-03-09T03:30:00Z'), Date.parse('2026-11-02T04:30:00Z'), Date.parse('2027-01-01T17:00:00Z')]) {
    for (const v of ['this-week', 'last-week']) { const w = RPP.ask(v, t); assert.deepEqual(readPeriod(w.from, w.to), { from: w.from, to: w.to }); }
  }
});

test('page helper: an answer is drawn as a week only when it carries that same week', () => {
  const asked = RPP.ask('this-week', NOW);
  assert.doesNotThrow(() => RPP.check(asked, { period: { from: '2026-11-30', to: '2026-12-06', unreadable: 0 } }));
  assert.doesNotThrow(() => RPP.check(null, { month: '2026-11' }), 'a month or All time is never checked');
  assert.doesNotThrow(() => RPP.check(null, undefined));
  for (const d of [{ month: 'all' }, { month: '2026-12' }, {}, null, undefined, { period: null }, { period: { from: '2026-11-23', to: '2026-11-29' } }, { period: { from: '2026-11-30', to: '2026-12-05' } }]) {
    assert.throws(() => RPP.check(asked, d), /the week figures are not available right now/, JSON.stringify(d));
  }
  // a week that could not be worked out is never "matched" by anything
  assert.throws(() => RPP.check({ from: '', to: '', query: '?from=&to=' }, { period: { from: '', to: '' } }), /not available/);
});

test('page helper: the option tags, the period tag and the footnote', () => {
  assert.equal(RPP.options(), '<option value="this-week">This week</option><option value="last-week">Last week</option>');
  assert.equal(RPP.rangeLabel({ from: '2026-11-30', to: '2026-12-06' }), '30 Nov – 6 Dec 2026');
  assert.equal(RPP.rangeLabel({ from: '2026-12-28', to: '2027-01-03' }), '28 Dec 2026 – 3 Jan 2027');
  assert.equal(RPP.rangeLabel({ from: '2026-03-02', to: '2026-03-08' }), '2 Mar – 8 Mar 2026');
  // a month or All time: no footnote at all
  for (const d of [{ month: '2026-11' }, { month: 'all' }, {}, null, undefined]) assert.equal(RPP.note(d), '');
  const none = RPP.note({ period: { from: '2026-11-30', to: '2026-12-06', unreadable: 0 } });
  // polish 2026-12-07: both lines reworded (same meaning), and no 28px band under either — the space comes once, above the small boxes
  assert.equal(none, '<div class="rp-muted" style="margin:4px 0 0">Monday to Sunday, 30 Nov – 6 Dec 2026. The leads, bookings and signings of one week are not always the same clients.</div>'
    + '<div class="rp-muted" style="margin:4px 0 0">A retainer sent, signed or paid in the evening can carry the next day&#39;s date, so one from the evening before 30 Nov 2026 may be counted in this week.</div>');
  assert.ok(!none.includes('different clients') && !none.includes('one day late'));
  assert.ok(!none.includes('unreadable'), 'nothing is said about unreadable dates when there are none');
  const one = RPP.note({ period: { from: '2026-11-30', to: '2026-12-06', unreadable: 1 } });
  assert.ok(one.includes('<b>1 record with an unreadable date</b> — counted under its month, not in a week.'));
  const many = RPP.note({ period: { from: '2026-11-30', to: '2026-12-06', unreadable: 12 } });
  assert.ok(many.includes('The leads, bookings and signings of one week are not always the same clients. <b>12 records with an unreadable date</b> — counted under their month, not in a week.'));
  // whatever comes back in the answer is text, never markup
  const odd = RPP.note({ period: { from: '<img src=x onerror=1>', to: '"><script>', unreadable: '<b>9</b>' } });
  assert.ok(!/<img|<script/.test(odd));
  assert.ok(!odd.includes('unreadable'));
  assert.ok(odd.includes('so one from the evening before &lt;img src=x onerror=1&gt; may be counted in this week.'), 'an odd first day is shown as text');
});

test('page helper: the chosen week\'s days beside the Period box — written for a week, emptied and hidden for a month or All time', () => {
  const el = { textContent: 'old', hidden: false };
  RPP.dates(el, RPP.ask('last-week', NOW));
  assert.deepEqual(el, { textContent: '23 Nov – 29 Nov 2026', hidden: false }, 'the days of the very question that is asked');
  RPP.dates(el, RPP.ask('this-week', NOW));
  assert.deepEqual(el, { textContent: '30 Nov – 6 Dec 2026', hidden: false });
  assert.equal(el.textContent, RPP.rangeLabel(RPP.ask('this-week', NOW)), 'written as the chart tags write a week');
  // a month and All time are not weeks (ask answers null): nothing is left beside the box
  for (const value of ['2026-12', '']) {
    el.textContent = '30 Nov – 6 Dec 2026'; el.hidden = false;
    RPP.dates(el, RPP.ask(value, NOW));
    assert.deepEqual(el, { textContent: '', hidden: true }, JSON.stringify(value));
  }
  // a week whose days could not be worked out: no half-written dates
  for (const asked of [{ from: '', to: '', query: '?from=&to=' }, { from: '2026-11-30', to: '' }, {}, undefined]) {
    el.textContent = 'old'; el.hidden = false;
    RPP.dates(el, asked);
    assert.deepEqual(el, { textContent: '', hidden: true });
  }
  RPP.dates(null, RPP.ask('this-week', NOW));   // no such place on the page: nothing happens
  // text only: whatever the days are, they are written as text, never as markup
  const odd = { textContent: '', hidden: true };
  RPP.dates(odd, { from: '<img src=x>', to: '<b>' });
  assert.equal(odd.textContent, '<img src=x> – <b>');
  assert.ok(!Object.prototype.hasOwnProperty.call(odd, 'innerHTML'));
});

test('page helper: the evening line names the week\'s Monday in the page\'s day style; the line above the cards says "by period" only for a week', () => {
  const LATE = (day) => '<div class="rp-muted" style="margin:4px 0 0">A retainer sent, signed or paid in the evening can carry the next day&#39;s date, so one from the evening before ' + day + ' may be counted in this week.</div>';
  assert.ok(RPP.note({ period: { from: '2026-11-23', to: '2026-11-29', unreadable: 0 } }).endsWith(LATE('23 Nov 2026')));
  assert.ok(RPP.note({ period: { from: '2026-12-28', to: '2027-01-03', unreadable: 3 } }).endsWith('not in a week.</div>' + LATE('28 Dec 2026')), 'under the week line, the year always written');
  assert.ok(RPP.note({ period: { from: '2026-03-02', to: '2026-03-08' } }).endsWith(LATE('2 Mar 2026')));
  for (const d of [{ month: '2026-11' }, { month: 'all' }, {}, null]) assert.ok(!RPP.note(d).includes('may be counted in this week'), 'never for a month or All time');
  // the line above the cards
  const MONTH = "Consultations and retainers by month. Each figure counts by its own date, so one month's steps are not always the same clients.";
  const PERIOD = "Consultations and retainers by period. Each figure counts by its own date, so one month's steps are not always the same clients.";
  const el = { textContent: MONTH };
  RPP.intro(el, false); assert.equal(el.textContent, MONTH);
  RPP.intro(el, true);  assert.equal(el.textContent, PERIOD);
  RPP.intro(el, true);  assert.equal(el.textContent, PERIOD, 'twice is the same');
  RPP.intro(el, false); assert.equal(el.textContent, MONTH, 'back to the page\'s own words, to the letter');
  RPP.intro(null, true);   // no such line on the page: nothing happens
  const other = { textContent: 'Some other words' };
  RPP.intro(other, true); assert.equal(other.textContent, 'Some other words');
});

test('page helper: it refers to nothing outside itself (it is injected with toString)', () => {
  const ctx = vm.createContext({});
  const R = vm.runInContext('(' + reportPeriodsUi.toString() + ')()', ctx);
  assert.equal(R.ask('this-week', NOW).from, '2026-11-30');
  assert.equal(R.options(), RPP.options());
  const src = reportPeriodsUi.toString();
  assert.ok(!src.includes('`') && !src.includes('${'), 'no template text: it lands inside a page script');
  assert.ok(!/<\/script/i.test(src));
});

/* ── the page ── */

function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const ON_ONLY = ['RPP', 'reportPeriodsUi', 'this-week', 'last-week', 'This week', 'Last week', 'Paid in this period', 'this period&#39;s', 'Nothing to show for this period', 'unreadable date', 'different clients', 'signings of one week', 'one day late', 'may be counted in this week', 'by period', 'id="rp-intro"', "getElementById('rp-intro')",
  'rp-week-dates', 'RPP.dates'];

test('page, switch OFF (unset or any unknown word): none of the week code or texts; the cards read as today', async () => {
  let first = null;
  for (const setting of [undefined, '', 'off', 'on', 'followups', 'period', 'weeks']) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    if (first == null) first = html;
    assert.equal(html, first, `REPORTS=${JSON.stringify(setting)}: the same page, to the letter`);
    for (const word of ON_ONLY) assert.ok(!html.includes(word), `off: no "${word}"`);
    // today's texts, exactly
    // (2026-12-07: the bracket follows the "5 or more, never above 100" rule — paidRate, see reportRateRule.test.js; the words and the counts are today's)
    assert.ok(html.includes("+ kpiCard('Paid this month', f.paid||0, 'Of this month&#39;s signers: '+(f.signersPaid||0)+' of '+(f.retained||0)+' paid'+(paidRate!=null?' ('+paidRate+'%)':''))"));
    assert.ok(html.includes("+ kpiCard('Retainer value', kpiMoney(r.feeValue||0), 'signed in this period')"));
    assert.equal(html.split('in this period').length, 2, 'the only "in this period" on the switched-off page is the one under Retainer value');
    assert.ok(html.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + mini;"));
    assert.ok(html.includes("el.innerHTML='<option value=\"\">All time</option>'+list.map(function(m){ return '<option value=\"'+m+'\">'+rpMonthOpt(m)+'</option>'; }).join('');"));
    assert.ok(html.includes('<div class="rp-period"><label for="kpi-month">Period</label><select id="kpi-month" class="filter-sel"><option value="">All time</option></select></div>'), 'nothing beside the Period box');
    assert.ok(html.includes("fetch('/api/kpis'+(m?('?month='+encodeURIComponent(m)):''),{headers:{'X-Api-Key':key}})"));
    assert.ok(html.includes('     fillMonths(d.months, m); renderKpis(d);'));
    assert.ok(html.includes("     body.innerHTML='<div class=\"rp-muted\">The figures could not be read: '+escHtml(e.message)+"));
    assert.ok(html.includes("rpClear(id, period==='All time' ? 'Nothing to show yet' : 'Nothing to show for this month'); return; }"));
    assert.ok(html.includes('  var period=rpMonthName(d && d.month);'));
    assert.ok(html.includes('the same number as the "Paid this month" card. It is not the "Paid" step'));
    assert.ok(html.includes('<p class="rp-intro">Consultations and retainers by month. Each figure counts by its own date, so one month\'s steps are not always the same clients.</p>'));
    assert.ok(html.includes("  body.innerHTML='<div class=\"rp-muted\">Loading the figures…</div>';"));
    assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
    for (const s of scriptsOf(html)) new vm.Script(s);
  }
});

test('page: the Client Master page is the same page with the switch on or off (the week code is on the Summary only)', async () => {
  const off = await withReports(undefined, () => renderRoute('/'));
  const on = await withReports('periods', () => renderRoute('/'));
  assert.equal(on, off);
  for (const word of ON_ONLY) assert.ok(!on.includes(word), `no "${word}"`);
});

test('page, switch ON: the scripts parse; the helper is on the page as written; the texts say "in this period"', async () => {
  const off = await withReports(undefined, () => renderRoute('/summary'));
  const html = await withReports(' Periods ', () => renderRoute('/summary'));
  assert.notEqual(html, off);
  const scripts = scriptsOf(html);
  assert.ok(scripts.length >= 1);
  for (const s of scripts) new vm.Script(s);   // throws on a syntax error inside the template literal
  assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
  assert.ok(html.includes('var RPP = (' + reportPeriodsUi.toString() + ')();'), 'the tested function, to the letter');
  assert.equal(html.split('var RPP = ').length, 2, 'once');
  assert.ok(html.indexOf('var RPP = ') < html.indexOf('function renderKpis('), 'before the code that uses it');
  // cards
  assert.ok(html.includes("+ kpiCard('Paid in this period', f.paid||0, 'Of this period&#39;s signers: '+"));
  assert.ok(!html.includes("kpiCard('Paid this month'"));
  assert.ok(html.includes("'Nothing to show for this period'") && !html.includes("'Nothing to show for this month'"));
  // the sentence under the 12-month chart names the card by its new label; the chart itself is not touched
  assert.ok(html.includes('the same number as the "Paid in this period" card when that month is chosen in the Period box. It is not the "Paid" step'));
  assert.ok(!html.includes('the same number as the "Paid this month" card.'));
  assert.ok(html.includes("{ label:'Paid this month', data:pick('paidThisMonth')"), 'the 12-month line keeps its name: it IS one month per point');
  // the line above the cards is written "by month" (the first load is a month); only its tag gains an id, once
  assert.ok(html.includes('<p class="rp-intro" id="rp-intro">Consultations and retainers by month. Each figure counts by its own date, so one month\'s steps are not always the same clients.</p>'));
  assert.equal(html.split('id="rp-intro"').length, 2);
  assert.ok(!html.includes('<p class="rp-intro">'));
  // the box starts as it always did (the weeks arrive with the first answer), and the first load is still the month
  assert.ok(html.includes('<select id="kpi-month" class="filter-sel"><option value="">All time</option></select>'));
  // beside the box: an empty, hidden place for the chosen week's dates — once
  assert.ok(html.includes('<div class="rp-period"><label for="kpi-month">Period</label><select id="kpi-month" class="filter-sel"><option value="">All time</option></select><span id="rp-week-dates" style="white-space:nowrap;color:var(--th-fg)" hidden></span></div>'), 'the dates sit on the page\'s grey background: the labels\' darker grey, written on the element itself');
  assert.equal(html.split('id="rp-week-dates"').length, 2);
  assert.ok(html.includes("if (VIEW === 'summary') { loadKpis(); loadTrend(); }"));
  // everything else on the page is the same: take the week pieces out and the two pages are equal
  const back = html
    .replace('\n/* Week periods (REPORTS part "periods"): the week choices of the Period box. */\nvar RPP = (' + reportPeriodsUi.toString() + ')();', '')
    .replace("kpiCard('Paid in this period', f.paid||0, 'Of this period&#39;s signers: '", "kpiCard('Paid this month', f.paid||0, 'Of this month&#39;s signers: '")
    .replace('+ funnel + split + RPP.note(d) + mini;', '+ funnel + split + mini;')
    .replace("'<option value=\"\">All time</option>'+RPP.options()+list.map(", "'<option value=\"\">All time</option>'+list.map(")
    .replace("  var wk = RPP.ask(m, Date.now()), rpAsk = RPP.begin(); RPP.intro(document.getElementById('rp-intro'), !!wk); RPP.dates(document.getElementById('rp-week-dates'), wk); body.innerHTML=", '  body.innerHTML=')
    .replace('</select><span id="rp-week-dates" style="white-space:nowrap;color:var(--th-fg)" hidden></span></div>', '</select></div>')
    .replace('<p class="rp-intro" id="rp-intro">Consultations and retainers by month.', '<p class="rp-intro">Consultations and retainers by month.')
    .replace("fetch('/api/kpis'+(wk ? wk.query : (m?('?month='+encodeURIComponent(m)):'')),{", "fetch('/api/kpis'+(m?('?month='+encodeURIComponent(m)):''),{")
    .replace('     if (RPP.stale(rpAsk)) return; RPP.check(wk, d); fillMonths(d.months, m);', '     fillMonths(d.months, m);')
    .replace("     if (RPP.stale(rpAsk)) return; body.innerHTML='<div class=\"rp-muted\">The figures could not be read: '", "     body.innerHTML='<div class=\"rp-muted\">The figures could not be read: '")
    .replace("'Nothing to show for this period'", "'Nothing to show for this month'")
    .replace('  var period=(d && d.period) ? RPP.rangeLabel(d.period) : rpMonthName(d && d.month);', '  var period=rpMonthName(d && d.month);')
    .replace('the same number as the "Paid in this period" card when that month is chosen in the Period box.', 'the same number as the "Paid this month" card.');
  assert.equal(back, off, 'these thirteen places are the whole difference');
});

/* Run the ON page's own Reporting code against a small fake page and a fake fetch. */
async function pageHarness({ now = NOW, answers = [], byHand = false } = {}) {
  const html = await withReports('periods', () => renderRoute('/summary'));
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helper = 'var RPP = (' + reportPeriodsUi.toString() + ')();';
  assert.ok(src.includes(helper));
  const code = 'var _charts = {};\n' + helper + '\n'
    + src.slice(src.indexOf('/* ── Reporting: the monthly consultation'), src.indexOf('/* ── Render all'));
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false, attrs: {}, onchange: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }, getContext() { return {}; } });
  const tags = [{ textContent: '' }, { textContent: '' }, { textContent: '' }];
  const fetched = [], made = [], waiting = [];
  const queue = answers.slice();
  const reply = (a) => ({ status: a.status, ok: a.status >= 200 && a.status < 300, json: () => Promise.resolve(a.body) });
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => tags },
    peekKey: () => 'made-up-key',
    escHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fetch: (url, opts) => {
      fetched.push({ url, opts });
      // byHand: the answer waits until the test lets it go (waiting[i](answer)), so two answers can arrive in either order
      if (byHand) return new Promise((resolve) => waiting.push((a) => resolve(reply(a))));
      const a = queue.length ? queue.shift() : { status: 200, body: {} };
      return Promise.resolve(reply(a));
    },
    Chart: function (ctx, cfg) { made.push(cfg); this.destroy = () => {}; },
  };
  // the line above the cards, with the words the ON page really carries
  const introTag = /<p class="rp-intro" id="rp-intro">([^<]*)<\/p>/.exec(html);
  assert.ok(introTag);
  el('rp-intro').textContent = introTag[1];
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(now) + '; };', sandbox);   // the page's clock, fixed
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, els, el, tags, fetched, made, waiting, settle };
}

test('page code, ON: choosing "This week" asks /api/kpis?from=&to= for the Toronto week and draws the answer with its footnote', async () => {
  const month = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '2026-12', { now: NOW }), months: K.distinctMonths(LEADS, NOW) }));
  const week = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' }), months: K.distinctMonths(LEADS, NOW) }));
  week.period.unreadable = 2;
  const h = await pageHarness({ answers: [{ status: 200, body: month }, { status: 200, body: week }, { status: 200, body: month }] });
  // the first load is still the month, asked exactly as before
  h.sandbox.loadKpis('2026-12');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?month=2026-12');
  assert.deepEqual(JSON.parse(JSON.stringify(h.fetched[0].opts)), { headers: { 'X-Api-Key': 'made-up-key' } });
  const INTRO_MONTH = "Consultations and retainers by month. Each figure counts by its own date, so one month's steps are not always the same clients.";
  const intro = h.el('rp-intro');
  assert.equal(intro.textContent, INTRO_MONTH, 'a month: the line above the cards as written');
  assert.ok(!h.els['kpi-body'].innerHTML.includes('may be counted in this week'), 'a month has no evening line');
  const box = h.els['kpi-month'];
  // a month reads "Dec 2026" in the box (as on the chart tags); what is asked for — the option's value — stays 2026-12
  assert.ok(box.innerHTML.startsWith('<option value="">All time</option><option value="this-week">This week</option><option value="last-week">Last week</option><option value="2026-12">Dec 2026</option>'), 'the weeks sit above the months');
  assert.ok(!/>[0-9]{4}-[0-9]{2}</.test(box.innerHTML), 'no month is shown as 2026-12');
  assert.equal(box.value, '2026-12');
  const dates = h.el('rp-week-dates');
  assert.ok(dates.textContent === '' && dates.hidden === true, 'a month: nothing beside the box');
  assert.ok(h.els['kpi-body'].innerHTML.includes('Paid in this period'));
  assert.ok(!h.els['kpi-body'].innerHTML.includes('of one week are not always the same clients'), 'a month has no week footnote');
  assert.ok(h.tags.every((t) => t.textContent === 'Dec 2026'));
  // choose "This week" in the box
  box.value = 'this-week';
  box.onchange();
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
  const body = h.els['kpi-body'].innerHTML;
  assert.ok(body.includes('Monday to Sunday, 30 Nov – 6 Dec 2026. The leads, bookings and signings of one week are not always the same clients.'));
  assert.ok(body.includes('<b>2 records with an unreadable date</b>'));
  assert.ok(body.includes('<div class="rp-muted" style="margin:4px 0 0">A retainer sent, signed or paid in the evening can carry the next day&#39;s date, so one from the evening before 30 Nov 2026 may be counted in this week.</div>'));
  assert.ok(body.indexOf('of one week are not always the same clients') > 0 && body.indexOf('of one week are not always the same clients') < body.indexOf('may be counted in this week') && body.indexOf('may be counted in this week') < body.indexOf('Retainers by type'), 'under the week line, above the small lists');
  assert.ok(dates.textContent === '30 Nov – 6 Dec 2026' && dates.hidden === false, 'the week\'s dates beside the box');
  assert.equal(intro.textContent, INTRO_MONTH.replace('by month.', 'by period.'), 'a week: "by period"');
  assert.ok(body.includes('Of this period&#39;s signers: 0 of 0 paid'));
  assert.ok(body.indexOf('Counting changed on 9 Nov 2026') < body.indexOf('of one week are not always the same clients'), 'the footnote sits under the counting note');
  assert.ok(body.indexOf('of one week are not always the same clients') < body.indexOf('Retainers by type'), 'and above the small lists');
  assert.ok(h.tags.every((t) => t.textContent === '30 Nov – 6 Dec 2026'), 'the three period charts name the week');
  assert.ok(box.innerHTML.includes('<option value="this-week">This week</option>'), 'the box is not rebuilt');
  // and back to a month
  box.value = '2026-12';
  box.onchange();
  await h.settle();
  assert.equal(h.fetched[2].url, '/api/kpis?month=2026-12');
  assert.ok(!h.els['kpi-body'].innerHTML.includes('of one week are not always the same clients'));
  assert.ok(!h.els['kpi-body'].innerHTML.includes('may be counted in this week'));
  assert.equal(intro.textContent, INTRO_MONTH, 'back on a month: the month wording again');
  assert.ok(dates.textContent === '' && dates.hidden === true, 'back on a month: the dates are gone');
  // All time keeps the month wording too
  box.value = 'last-week'; box.onchange(); await h.settle();
  assert.equal(intro.textContent, INTRO_MONTH.replace('by month.', 'by period.'));
  assert.ok(dates.textContent === '23 Nov – 29 Nov 2026' && dates.hidden === false, '"Last week": the week before');
  box.value = ''; box.onchange(); await h.settle();
  assert.equal(h.fetched[4].url, '/api/kpis');
  assert.equal(intro.textContent, INTRO_MONTH);
  assert.ok(dates.textContent === '' && dates.hidden === true, 'All time: no dates');
});

test('page code, ON: "Last week" asks the week before; the week is worked out when it is asked, not when the page loaded', async () => {
  const h = await pageHarness({ answers: [{ status: 200, body: { period: { from: '2026-11-23', to: '2026-11-29', unreadable: 0 }, months: [] } }, { status: 200, body: { period: { from: '2026-11-30', to: '2026-12-06', unreadable: 0 }, months: [] } }] });
  h.sandbox.loadKpis('last-week');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?from=2026-11-23&to=2026-11-29');
  assert.ok(h.els['kpi-body'].innerHTML.includes('Monday to Sunday, 23 Nov – 29 Nov 2026.'));
  // the page stays open into Monday 7 Dec (00:30 in Toronto): "Last week" is now the week of 30 Nov
  vm.runInContext('Date.now = function () { return ' + Date.parse('2026-12-07T05:30:00Z') + '; };', h.sandbox);
  h.sandbox.loadKpis('last-week');
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
});

test('page code, ON: an answer that is not for the asked week is said as a failed read — never drawn under the week\'s name', async () => {
  const allTime = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '', { now: NOW }), months: K.distinctMonths(LEADS, NOW) }));
  const wrongWeek = { ...allTime, month: 'period', period: { from: '2026-11-23', to: '2026-11-29', unreadable: 0 } };
  for (const body of [allTime, wrongWeek]) {
    // the server has the part switched off (or is an older copy during a deploy): it ignores from/to and answers all time
    const h = await pageHarness({ answers: [{ status: 200, body }] });
    h.sandbox.loadKpis('this-week');
    await h.settle();
    assert.equal(h.fetched[0].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
    const out = h.els['kpi-body'].innerHTML;
    assert.equal(out, '<div class="rp-muted">The figures could not be read: the week figures are not available right now — choose a period again, or reload the page.</div>');
    assert.ok(!out.includes('rp-card'), 'no figures are drawn');
    assert.equal(h.made.length, 0, 'no chart is drawn');
    assert.equal(h.els['chart-rp-source-empty'].textContent, 'This chart could not be read — choose a period again, or reload the page.');
  }
  // a refusal from the server (400) is shown with its reason
  const h = await pageHarness({ answers: [{ status: 400, body: { error: 'Both from and to are needed, each as YYYY-MM-DD.' } }] });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes('The figures could not be read: Both from and to are needed, each as YYYY-MM-DD.'));
});

test('page code, ON: the line above the cards follows the Period box — a week whose figures could not be read still says "by period"; the next month choice puts the month wording back', async () => {
  const INTRO_MONTH = "Consultations and retainers by month. Each figure counts by its own date, so one month's steps are not always the same clients.";
  const month = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '2026-12', { now: NOW }), months: K.distinctMonths(LEADS, NOW) }));
  const allTime = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '', { now: NOW }), months: K.distinctMonths(LEADS, NOW) }));
  // a refusal, then an answer for another period (the check throws), then a good month
  const h = await pageHarness({ answers: [{ status: 400, body: { error: 'Both from and to are needed, each as YYYY-MM-DD.' } }, { status: 200, body: allTime }, { status: 200, body: month }] });
  const intro = h.el('rp-intro');
  for (const choice of ['this-week', 'last-week']) {
    h.sandbox.loadKpis(choice);
    await h.settle();
    assert.ok(h.els['kpi-body'].innerHTML.startsWith('<div class="rp-muted">The figures could not be read: '));
    assert.ok(!h.els['kpi-body'].innerHTML.includes('may be counted in this week'), 'no evening line without the week\'s figures');
    assert.equal(intro.textContent, INTRO_MONTH.replace('by month.', 'by period.'), 'the week is still the choice in the box');
    assert.equal(h.el('rp-week-dates').textContent, choice === 'this-week' ? '30 Nov – 6 Dec 2026' : '23 Nov – 29 Nov 2026', 'and its dates stay beside the box: they say what the choice means');
  }
  h.sandbox.loadKpis('2026-12');
  await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes('rp-card'));
  assert.equal(intro.textContent, INTRO_MONTH, 'to the letter');
  assert.ok(h.el('rp-week-dates').textContent === '' && h.el('rp-week-dates').hidden === true, 'a month again: no dates beside the box');
});

test('page code, ON: an empty week says "Nothing to show for this period"; All time is unchanged', async () => {
  const empty = JSON.parse(JSON.stringify({ ...computeKpis([], '', { now: NOW, from: '2026-11-30', to: '2026-12-06' }), months: [] }));
  const all = JSON.parse(JSON.stringify({ ...computeKpis([], '', { now: NOW }), months: [] }));
  const h = await pageHarness({ answers: [{ status: 200, body: empty }, { status: 200, body: all }] });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  for (const id of ['chart-rp-source', 'chart-rp-consultant', 'chart-rp-signed']) assert.equal(h.els[id + '-empty'].textContent, 'Nothing to show for this period');
  h.sandbox.loadKpis('');
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis');
  for (const id of ['chart-rp-source', 'chart-rp-consultant', 'chart-rp-signed']) assert.equal(h.els[id + '-empty'].textContent, 'Nothing to show yet');
  assert.ok(h.tags.every((t) => t.textContent === 'All time'));
});

/* ── review fixes (2026-12-05) ── */

test('page code, ON: two quick choices in the Period box — only the answer to the LAST choice is drawn, whichever arrives last', async () => {
  const months = K.distinctMonths(LEADS, NOW);
  const nov = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '2026-11', { now: NOW }), months }));
  const week = JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '', { now: NOW, from: '2026-11-30', to: '2026-12-06' }), months }));
  const NOV_SIGNERS = 'Of this period&#39;s signers: 1 of 2 paid', WEEK_SIGNERS = 'Of this period&#39;s signers: 0 of 0 paid';
  const WEEK_NOTE = 'Monday to Sunday, 30 Nov – 6 Dec 2026.';
  assert.notEqual(nov.funnel.retained, week.funnel.retained, 'the two answers must differ for this test to mean anything');

  /** A page whose first answer (December) has arrived, so the box is filled; then two choices, both still waiting. */
  async function twoChoices(first, second) {
    const h = await pageHarness({ byHand: true });
    h.sandbox.loadKpis('2026-12');
    h.waiting[0]({ status: 200, body: JSON.parse(JSON.stringify({ ...computeKpis(LEADS, '2026-12', { now: NOW }), months })) });
    await h.settle();
    const box = h.els['kpi-month'];
    box.value = first; box.onchange();
    box.value = second; box.onchange();
    await h.settle();
    assert.equal(h.fetched.length, 3);
    assert.equal(h.els['kpi-body'].innerHTML, '<div class="rp-muted">Loading the figures…</div>');
    return h;
  }

  // 1) a month, then "This week": the week's answer arrives first, the month's answer second
  let h = await twoChoices('2026-11', 'this-week');
  assert.equal(h.fetched[1].url, '/api/kpis?month=2026-11');
  assert.equal(h.fetched[2].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
  h.waiting[2]({ status: 200, body: week });
  await h.settle();
  h.waiting[1]({ status: 200, body: nov });
  await h.settle();
  let body = h.els['kpi-body'].innerHTML;
  assert.equal(h.els['kpi-month'].value, 'this-week');
  assert.ok(body.includes(WEEK_NOTE) && body.includes(WEEK_SIGNERS), 'the box says This week: the week stays drawn');
  assert.ok(!body.includes(NOV_SIGNERS), 'the late month answer is not drawn over it');
  assert.ok(h.tags.every((t) => t.textContent === '30 Nov – 6 Dec 2026'));
  assert.ok(h.el('rp-week-dates').textContent === '30 Nov – 6 Dec 2026' && h.el('rp-week-dates').hidden === false, 'the dates beside the box are the last choice\'s: the late month answer does not take them away');

  // 2) "This week", then a month: the month's answer arrives first, the week's answer second
  h = await twoChoices('this-week', '2026-11');
  h.waiting[2]({ status: 200, body: nov });
  await h.settle();
  h.waiting[1]({ status: 200, body: week });
  await h.settle();
  body = h.els['kpi-body'].innerHTML;
  assert.equal(h.els['kpi-month'].value, '2026-11');
  assert.ok(body.includes(NOV_SIGNERS), 'the box says 2026-11: the month stays drawn');
  assert.ok(!body.includes('of one week are not always the same clients') && !body.includes(WEEK_SIGNERS), 'the late week answer is not drawn over it');
  assert.ok(h.tags.every((t) => t.textContent === 'Nov 2026'));
  assert.ok(h.el('rp-week-dates').textContent === '' && h.el('rp-week-dates').hidden === true, 'the box says a month: the late week answer does not put dates beside it');

  // 3) the earlier answer arrives first: it is not drawn at all — the page keeps waiting for the last choice
  h = await twoChoices('2026-11', 'this-week');
  h.waiting[1]({ status: 200, body: nov });
  await h.settle();
  assert.equal(h.els['kpi-body'].innerHTML, '<div class="rp-muted">Loading the figures…</div>');
  h.waiting[2]({ status: 200, body: week });
  await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes(WEEK_NOTE));

  // 4) an earlier ask that FAILS late does not wipe the figures of the last choice
  h = await twoChoices('2026-11', 'this-week');
  h.waiting[2]({ status: 200, body: week });
  await h.settle();
  h.waiting[1]({ status: 500, body: { error: 'made-up failure' } });
  await h.settle();
  body = h.els['kpi-body'].innerHTML;
  assert.ok(body.includes(WEEK_NOTE) && !body.includes('could not be read'));
  assert.equal(h.els['chart-rp-source-empty'].textContent || '', '', 'the charts are not marked as failed');

  // and the last choice failing is still said
  h = await twoChoices('2026-11', 'this-week');
  h.waiting[1]({ status: 200, body: nov });
  h.waiting[2]({ status: 500, body: { error: 'made-up failure' } });
  await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes('The figures could not be read: made-up failure'));
});

test('page helper: each ask takes the next number and only the latest one is not stale', () => {
  const a = reportPeriodsUi(), b = reportPeriodsUi();
  const one = a.begin();
  assert.equal(a.stale(one), false);
  const two = a.begin();
  assert.equal(a.stale(one), true);
  assert.equal(a.stale(two), false);
  assert.equal(b.stale(b.begin()), false, 'each page has its own count');
});

test('the suite runs with the report parts OFF whatever REPORTS says outside (the older page tests pin today\'s texts)', () => {
  // The older Summary tests (reportingCharts, dashboardViews) build the page through the real route, which reads the
  // real REPORTS. A REPORTS=periods in the shell or in a local .env must not make them fail: the helper every
  // `npm test` process loads first pins the setting off. Tests that want a part on set it themselves (withReports).
  const { spawnSync } = require('node:child_process');
  const helper = path.join(__dirname, 'helpers', 'noNetwork.js');
  const env = { ...process.env, REPORTS: 'periods', NODE_OPTIONS: '' };
  delete env.NODE_TEST_CONTEXT;
  const probe = "process.stdout.write(JSON.stringify({ reports: process.env.REPORTS, on: require('./config/reportParts').on('periods') }))";
  const out = spawnSync(process.execPath, ['--require', helper, '-e', probe], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { reports: '', on: false });
  // dotenv keeps a key that is already there, so a line in a local .env cannot turn it back on
  const src = fs.readFileSync(path.join(__dirname, '..', 'config', 'monday.js'), 'utf8');
  assert.ok(src.includes("require('dotenv').config();"), 'no override:true — an existing key wins over .env');
});
