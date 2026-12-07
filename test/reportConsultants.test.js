'use strict';

// The per-consultant table on Summary → Reporting (round 3 step 6; switch REPORT_CONSULTANTS + REPORT_VIEWERS).
// One row per consultant — booked, time passed, outcome recorded, signed so far — for the listed viewers only.
//
// Pinned here:
//   - the switch: only the word "on" is on, read at call time; the viewers list; who may see the table;
//   - the route (outside /api): switch off = passed on untouched (today's "no such page"), nothing read;
//     the team key alone → refused; signed in but not listed → refused; listed or a named admin → 200;
//   - the numbers: the outcome bar's own base grouped by Assigned Consultant — the columns add up to the
//     bar's totals for a month, a week and all time; blank = "Unassigned"; test records and existing-client
//     consultations left out; the two consultants by name, everyone else in one "Others" row (never named), never by rate; no money in the block;
//   - the rate: only for a consultant the routing list names, only on 10 or more;
//   - OFF = today: /api/kpis answers, the service calls and the Summary page are exactly as now, whatever
//     the REPORTS parts say — and /api/kpis never carries the table, on or off;
//   - the page's own code, run here against a fake page.
// Offline: nothing here reads Monday, Square or Graph. Every name, email and date below is made up
// (the two consultants' names are read from the routing list, as the code reads them).

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');
const fs     = require('node:fs');
const path   = require('node:path');

const K = require('../src/services/kpiService');
const { computeKpis } = K;
const reportParts = require('../config/reportParts');
const reportViewers = require('../config/reportViewers');
const routing = require('../config/consultantRouting');
const outcomes = require('../config/outcomes');
const { kpis } = require('../src/routes/kpiRoutes');
const { consultants: consultantsRoute } = require('../src/routes/reportConsultantsRoutes');
const { reportConsultantsUi } = require('../src/routes/reportConsultantsUi');
const { reportChecksUi } = require('../src/routes/reportChecksUi');
const { reportBreakdownsUi } = require('../src/routes/reportBreakdownsUi');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const dash = require('../src/routes/adminDashboard');

const NOW = Date.parse('2026-12-09T17:00:00Z');   // Wed 9 Dec 2026, 12:00 in Toronto
const RCIC_A = routing.CONSULTANTS.shafoli.name, RCIC_B = routing.CONSULTANTS.shermin.name;   // the two the routing list names
const OTHER = 'Made Up Manager';                  // holds consultations, not on the routing list — counted under "Others", never named
const OTHERS = K.CONSULTANT_OTHERS;
const BLANK = K.CONSULTANT_BLANK;

/** Run fn with some settings set (undefined = not set at all), then put them back. */
async function withEnvs(values, fn) {
  const names = Object.keys(values), old = {};
  for (const n of names) { old[n] = Object.prototype.hasOwnProperty.call(process.env, n) ? process.env[n] : undefined; if (values[n] === undefined) delete process.env[n]; else process.env[n] = values[n]; }
  try { return await fn(); } finally { for (const n of names) { if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n]; } }
}
const withSwitch = (value, fn, reports) => withEnvs({ REPORT_CONSULTANTS: value, ...(reports === undefined ? {} : { REPORTS: reports }) }, fn);

let seq = 90000;
/** A booked consultation on `day` at 10:00 with `who`, plus whatever else is given. */
const consult = (day, who, more = {}) => ({ id: String(++seq), fullName: 'Made Up Person', createdAt: `${day}T15:00:00Z`, bookingStatus: 'Booked', bookedSlot: `${day} 10:00`, consultationHeld: day, meetingType: 'Virtual', assignedConsultant: who, ...more });
const table = (leads, month = '', opts = {}) => computeKpis(leads, month, { now: NOW, consultants: true, ...opts }).consultants;
const rowOf = (t, name) => t.rows.find((r) => r.name === name);
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

/* A board with every kind of row, spread over two months and four "consultants". */
const WHO = [RCIC_A, RCIC_B, OTHER, '', `  ${RCIC_A} `, RCIC_B];
const DAYS = ['2026-10-28', '2026-11-03', '2026-11-17', '2026-11-30', '2026-12-01', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-11', '2026-12-18'];
const BOARD = many(132, (i) => {
  const day = DAYS[i % DAYS.length];
  const more = {};
  switch (i % 7) {
    case 0: more.retainerSigned = '2026-12-02'; if (i % 2) more.retainerPaid = '2026-12-03'; break;
    case 1: more.outcome = outcomes.OUTCOME_RETAIN; break;
    case 2: more.outcome = outcomes.OUTCOME_FOLLOW_UP; break;
    case 3: more.outcome = outcomes.OUTCOME_NEWSLETTER; break;
    case 4: more.outcome = outcomes.OUTCOME_NOT_WANTED; break;
    case 5: more.retainerSent = '2026-12-05'; break;
    default: break;   // no outcome yet
  }
  if (i % 17 === 0) more.fullName = 'Test Client';                        // the office's own test record
  if (i % 19 === 0) more.directConsult = 'Existing client';               // about a current file
  if (i % 23 === 0) more.consultationHeld = '';                           // booked by hand, never got a held date
  if (i % 29 === 0) more.bookingStatus = 'Abandoned';                     // a hold that ran out: with a held date it still reads as booked
  if (i % 31 === 0) { more.bookingStatus = 'Slot Held'; more.consultationHeld = ''; more.slotHeldUntil = '2026-12-09T23:00:00Z'; }   // a hold still running: not a booking
  if (i % 37 === 0) { more.bookedSlot = '2026-11'; more.consultationHeld = '2026-11-12'; }   // a time typed without a day
  return consult(day, WHO[i % WHO.length], more);
});
const WEEK = { from: '2026-11-30', to: '2026-12-06' };
const PERIODS = [['2026-11', {}], ['2026-12', {}], ['2026-10', {}], ['', {}], ['', WEEK], ['', { from: '2026-12-07', to: '2026-12-13' }], ['', { from: '2026-11-01', to: '2026-11-30' }]];

/* ── the switch and the viewers ── */

test('REPORT_CONSULTANTS: only the word "on" is on — unset, empty or anything else is off; read at call time', async () => {
  for (const v of [undefined, '', ' ', 'off', 'OFF', 'true', '1', 'yes', 'enabled', 'on,off', 'onn', 'o n', 'consultants', 'report']) {
    assert.equal(reportViewers.on(v === undefined ? {} : { REPORT_CONSULTANTS: v }), false, `REPORT_CONSULTANTS=${JSON.stringify(v)} is off`);
  }
  for (const v of ['on', 'ON', ' On ']) assert.equal(reportViewers.on({ REPORT_CONSULTANTS: v }), true, JSON.stringify(v));
  await withSwitch(undefined, () => assert.equal(reportViewers.on(), false));
  await withSwitch('on', () => assert.equal(reportViewers.on(), true));
  await withSwitch('off', () => assert.equal(reportViewers.on(), false));
  // it is not a REPORTS part, and no REPORTS word turns it on
  assert.ok(!reportParts.BUILT.includes('consultants'));
  await withSwitch(undefined, () => assert.equal(reportViewers.on(), false), 'periods,outcomes,breakdowns,checks,consultants,on');
  await withSwitch('on', () => assert.deepEqual(reportParts.parts(), []), '');
});

test('REPORT_VIEWERS: a comma list of emails, spaces and capitals do not matter; empty by default', () => {
  assert.deepEqual(reportViewers.viewerEmails({}), []);
  assert.deepEqual(reportViewers.viewerEmails({ REPORT_VIEWERS: '' }), []);
  assert.deepEqual(reportViewers.viewerEmails({ REPORT_VIEWERS: ' Owner@Example.test , ,manager@example.test,' }), ['owner@example.test', 'manager@example.test']);
});

test('who may see the table: a Monday sign-in on the list, or a named admin — nobody else, and never without a sign-in', () => {
  const env = { REPORT_VIEWERS: 'owner@example.test, Manager@Example.test' };
  const isAdmin = (e) => e === 'admin@example.test';
  for (const staff of [null, undefined, {}, { name: 'No Email' }, { email: '' }, { email: '   ' }, { email: 42 }, { email: ['owner@example.test'] }]) {
    const r = reportViewers.viewerCheck(staff, isAdmin, env);
    assert.equal(r.ok, false);
    assert.equal(r.status, 401, JSON.stringify(staff));
    assert.equal(r.loginUrl, '/q/auth/monday');
  }
  for (const email of ['owner@example.test', 'OWNER@example.test', ' manager@example.test ', 'admin@example.test', 'Admin@Example.test']) {
    assert.deepEqual(reportViewers.viewerCheck({ name: 'Made Up', email }, isAdmin, env), { ok: true }, email);
  }
  for (const email of ['staff@example.test', 'owner@example.test.evil.test', 'xowner@example.test', 'owner', '@example.test']) {
    const r = reportViewers.viewerCheck({ name: 'Made Up', email }, isAdmin, env);
    assert.deepEqual([r.ok, r.status], [false, 403], email);
    assert.ok(!('loginUrl' in r));
  }
  // an empty list: only the named admins; an admin rule that fails is "not an admin"
  assert.equal(reportViewers.viewerCheck({ email: 'owner@example.test' }, isAdmin, {}).status, 403);
  assert.equal(reportViewers.viewerCheck({ email: 'admin@example.test' }, isAdmin, {}).ok, true);
  assert.equal(reportViewers.viewerCheck({ email: 'admin@example.test' }, () => { throw new Error('no list'); }, {}).status, 403);
  assert.equal(reportViewers.viewerCheck({ email: 'admin@example.test' }, () => 'yes', {}).status, 403, 'only a plain true counts');
  // the viewers list gives nothing else: it is not the admin list
  assert.equal(require('../src/services/caseAccessService').isAdminEmail('owner@example.test'), false);
});

/* ── the numbers ── */

test('computeKpis without { consultants: true } has no "consultants" key; with it every other figure is the same', () => {
  for (const [month, period] of PERIODS) {
    for (const extra of [{}, { outcomes: true }, { outcomes: true, breakdowns: true, checks: true }]) {
      const plain = computeKpis(BOARD, month, { now: NOW, ...period, ...extra });
      assert.ok(!('consultants' in plain));
      for (const v of [false, 'true', 1, null, undefined, {}]) assert.ok(!('consultants' in computeKpis(BOARD, month, { now: NOW, ...period, ...extra, consultants: v })), String(v));
      const { consultants, ...rest } = computeKpis(BOARD, month, { now: NOW, ...period, ...extra, consultants: true });
      assert.equal(typeof consultants, 'object');
      assert.deepEqual(rest, plain, `${month || JSON.stringify(period)}: the block is the whole difference`);
      assert.deepEqual(Object.keys(rest), Object.keys(plain), 'and the keys come in the same order');
    }
  }
});

test('computeKpis stays pure with the table: the leads are not changed and the same question gives the same answer', () => {
  const before = JSON.stringify(BOARD);
  const a = table(BOARD, '2026-12'), b = table(BOARD, '2026-12');
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(BOARD), before);
  assert.deepEqual(Object.keys(a), ['rateMin', 'rows', 'totals']);
  for (const r of a.rows) assert.deepEqual(Object.keys(r), ['name', 'booked', 'timePassed', 'outcomeRecorded', 'signed', 'signedRate']);
  assert.deepEqual(Object.keys(a.totals), ['booked', 'timePassed', 'outcomeRecorded', 'signed']);
});

test('the columns add up to the outcome bar\'s totals — for a month, a week and all time', () => {
  let nonEmpty = 0;
  for (const [month, period] of PERIODS) {
    const k = computeKpis(BOARD, month, { now: NOW, ...period, outcomes: true, consultants: true });
    const o = k.outcomes, t = k.consultants;
    const sum = (key) => t.rows.reduce((n, r) => n + r[key], 0);
    const label = month || JSON.stringify(period);
    assert.equal(sum('timePassed'), o.base, `${label}: time passed adds up to the bar's N`);
    assert.equal(sum('signed'), o.signed, `${label}: signed so far adds up to the bar's Signed`);
    assert.equal(sum('signed'), o.groups.signed);
    assert.equal(sum('outcomeRecorded'), o.base - o.groups.none, `${label}: outcome recorded adds up to N minus "No outcome yet"`);
    assert.deepEqual(t.totals, { booked: sum('booked'), timePassed: o.base, outcomeRecorded: o.base - o.groups.none, signed: o.signed }, label);
    for (const r of t.rows) {
      assert.ok(r.booked >= r.timePassed && r.timePassed >= r.outcomeRecorded && r.outcomeRecorded >= r.signed && r.signed >= 0, `${label} ${r.name}: each column is part of the one before`);
      assert.ok(r.booked > 0, 'no row of zeros');
    }
    if (o.base > 0) nonEmpty++;
    // the same table whether or not the bar is asked for with it
    assert.deepEqual(computeKpis(BOARD, month, { now: NOW, ...period, consultants: true }).consultants, t, `${label}: the table does not need the bar's block`);
  }
  assert.ok(nonEmpty >= 5, 'the fixture really has consultations in these periods');
  const dec = computeKpis(BOARD, '2026-12', { now: NOW, outcomes: true, consultants: true });
  assert.ok(dec.outcomes.testNamed > 0 && dec.outcomes.existingClient > 0 && dec.outcomes.noHeldDate > 0, 'with test records, existing-client rows and rows with no held date among them');
  assert.ok(dec.consultants.totals.booked > dec.consultants.totals.timePassed, 'and consultations still ahead');
});

test('one fixture per column: booked, time passed, outcome recorded, signed so far', () => {
  const rows = [
    consult('2026-12-01', RCIC_B, { retainerSigned: '2026-12-02' }),                    // signed
    consult('2026-12-01', RCIC_B, { outcome: outcomes.OUTCOME_RETAIN }),                // outcome recorded
    consult('2026-12-01', RCIC_B, { retainerSent: '2026-12-02' }),                      // a retainer sent reads as Retain
    consult('2026-12-02', RCIC_B, { outcome: outcomes.OUTCOME_FOLLOW_UP }),
    consult('2026-12-02', RCIC_B, { outcome: outcomes.OUTCOME_NEWSLETTER }),
    consult('2026-12-02', RCIC_B, { outcome: outcomes.OUTCOME_NOT_WANTED }),
    consult('2026-12-03', RCIC_B, { outcome: 'Webinar' }),                              // never an outcome
    consult('2026-12-03', RCIC_B),                                                      // time passed, nothing recorded
    consult('2026-12-09', RCIC_B, { bookedSlot: '2026-12-09 15:00' }),                  // later today: booked, time not passed
    consult('2026-12-20', RCIC_B, { consultationHeld: '' }),                            // ahead
    consult('2026-12-20', RCIC_B, { retainerSigned: '2026-12-02', consultationHeld: '' }),   // ahead: its signature is not counted yet
  ];
  const t = table(rows, '2026-12');
  assert.deepEqual(t.rows, [{ name: RCIC_B, booked: 11, timePassed: 8, outcomeRecorded: 6, signed: 1, signedRate: null }]);
  assert.deepEqual(t.totals, { booked: 11, timePassed: 8, outcomeRecorded: 6, signed: 1 });
  assert.deepEqual(table(rows, '2026-11'), { rateMin: 10, rows: [], totals: { booked: 0, timePassed: 0, outcomeRecorded: 0, signed: 0 } }, 'nothing in the period: no rows');
});

test('grouped by the Assigned Consultant on the record now: blank = "Unassigned", spaces around a name do not make a second row', () => {
  const rows = [
    consult('2026-12-01', RCIC_A), consult('2026-12-01', ` ${RCIC_A}  `), consult('2026-12-02', RCIC_B),
    consult('2026-12-02', ''), consult('2026-12-02', '   '), consult('2026-12-02', null), consult('2026-12-03', undefined),
    consult('2026-12-03', OTHER),
  ];
  const t = table(rows, '2026-12');
  const two = [[RCIC_A, 2], [RCIC_B, 1]].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(t.rows.map((r) => [r.name, r.booked]), [...two, [OTHERS, 1], [BLANK, 4]]);
  assert.equal(t.rows[t.rows.length - 1].name, 'Unassigned', 'Unassigned comes last');
  assert.equal(BLANK, 'Unassigned');
});

test('the same rows left out as the outcome bar: test records, existing-client consultations, holds that are not bookings', () => {
  const rows = [
    consult('2026-12-01', RCIC_A),
    consult('2026-12-01', RCIC_A, { fullName: 'Test Client' }),
    consult('2026-12-01', RCIC_A, { fullName: 'E2E Check' }),
    consult('2026-12-01', RCIC_A, { directConsult: 'Existing client' }),
    consult('2026-12-01', RCIC_A, { consultOption: JSON.stringify({ directConsult: { kind: 'Existing client' } }) }),
    consult('2026-12-01', RCIC_A, { bookingStatus: 'Abandoned', consultationHeld: '' }),
    consult('2026-12-20', RCIC_A, { bookingStatus: 'Slot Held', consultationHeld: '', slotHeldUntil: '2026-12-09T23:00:00Z' }),
    consult('2026-12-02', RCIC_A, { directConsult: 'New' }),         // a direct consultation that is a new person: counted
    consult('2026-12-02', RCIC_A, { directConsult: 'Follow-up' }),   // and a follow-up one, as in the bar
    consult('2026-12-02', RCIC_A, { relationshipWithTdot: 'Existing client' }),   // a relationship label is not the direct kind: counted
  ];
  const k = computeKpis(rows, '2026-12', { now: NOW, outcomes: true, consultants: true });
  assert.deepEqual(k.consultants.rows, [{ name: RCIC_A, booked: 4, timePassed: 4, outcomeRecorded: 0, signed: 0, signedRate: null }]);
  assert.equal(k.outcomes.base, 4);
  assert.deepEqual([k.outcomes.testNamed, k.outcomes.existingClient], [2, 2]);
});

test('the bar\'s own placing: a hand booking with no held date is in; one booked again counts in its new time\'s period', () => {
  const byHand = consult('2026-12-01', RCIC_B, { consultationHeld: '', bookingStatus: '' });
  const again = consult('2026-12-08', RCIC_B, { consultationHeld: '2026-11-10', outcome: outcomes.OUTCOME_FOLLOW_UP });   // booked again: an old held date
  const noHour = consult('2026-12-20', RCIC_B, { bookedSlot: '2026-12-20', consultationHeld: '2026-11-10' });           // a new time with no hour: not yet
  const onlyHeld = consult('2026-12-03', RCIC_A, { bookedSlot: '' });                                                    // no booked time: placed by the held date
  const rows = [byHand, again, noHour, onlyHeld];
  assert.deepEqual(table(rows, '2026-12').rows, [
    { name: RCIC_A, booked: 1, timePassed: 1, outcomeRecorded: 0, signed: 0, signedRate: null },
    { name: RCIC_B, booked: 3, timePassed: 2, outcomeRecorded: 1, signed: 0, signedRate: null },
  ]);
  assert.deepEqual(table(rows, '2026-11').rows, [], 'the old held date places nothing in November');
  const wk = computeKpis(rows, '', { now: NOW, from: '2026-12-07', to: '2026-12-13', outcomes: true, consultants: true });
  assert.deepEqual(wk.consultants.rows, [{ name: RCIC_B, booked: 1, timePassed: 1, outcomeRecorded: 1, signed: 0, signedRate: null }]);
  assert.equal(wk.outcomes.base, 1);
});

test('the rate: only for a consultant the routing list names, and only on 10 or more consultations whose time has passed', () => {
  assert.equal(K.CONSULTANT_RATE_MIN, 10);
  assert.notEqual(RCIC_A, RCIC_B);
  const past = (n, who, signed) => many(n, (i) => consult('2026-12-01', who, i < signed ? { retainerSigned: '2026-12-02' } : {}));
  const ahead = (n, who) => many(n, () => consult('2026-12-20', who, { consultationHeld: '' }));
  const t = table([
    ...past(10, RCIC_A, 3),                       // exactly 10: a rate
    ...past(9, RCIC_B, 9), ...ahead(5, RCIC_B),   // 9 passed (14 booked): no rate — the base is time passed, not booked
    ...past(12, OTHER, 6),                        // not on the routing list: never a rate
    ...past(15, '', 5),                           // Unassigned: never a rate
    ...past(11, RCIC_A.toUpperCase(), 11),        // not the name as the routing list writes it: no rate
  ], '2026-12');
  assert.equal(rowOf(t, RCIC_A).signedRate, 30);
  assert.equal(rowOf(t, RCIC_B).signedRate, null);
  assert.deepEqual([rowOf(t, RCIC_B).booked, rowOf(t, RCIC_B).timePassed], [14, 9]);
  assert.equal(rowOf(t, OTHER), undefined, 'a name that is not on the routing list has no row of its own');
  assert.equal(rowOf(t, RCIC_A.toUpperCase()), undefined, 'nor has another spelling of a consultant\'s name: it is counted in Others');
  assert.deepEqual(rowOf(t, OTHERS), { name: OTHERS, booked: 23, timePassed: 23, outcomeRecorded: 17, signed: 17, signedRate: null }, 'Others: never a rate, on any base');
  assert.equal(rowOf(t, BLANK).signedRate, null);
  // one more for the second consultant: now a rate, to one decimal
  const t2 = table([...past(9, RCIC_B, 2), ...past(3, RCIC_B, 2)], '2026-12');
  assert.equal(rowOf(t2, RCIC_B).signedRate, 33.3);
  assert.equal(table(past(10, RCIC_B, 0), '2026-12').rows[0].signedRate, 0, 'none signed on a base of 10 is a real 0%');
  // "named by the routing list" is the app's own rule — a direct-only consultant is not on it
  for (const c of Object.values(routing.CONSULTANTS)) assert.equal(routing.isUnknownConsultant(c.name), false);
  assert.equal(routing.isUnknownConsultant(OTHER), true);
  assert.equal(Object.keys(routing.CONSULTANTS).length, 2, 'two consultants on the routing list');
});

test('rows come by name, never by rate or by count; there is no money and no record text but the name', () => {
  const past = (n, who, signed) => many(n, (i) => consult('2026-12-01', who, { retainerFee: '$4,500', consultOption: JSON.stringify({ feeCents: 30000 }), email: 'made.up@example.test', phone: '555-0100', ...(i < signed ? { retainerSigned: '2026-12-02' } : {}) }));
  const lo = past(10, [RCIC_A, RCIC_B].sort()[0], 1), hi = past(20, [RCIC_A, RCIC_B].sort()[1], 18);
  for (const leads of [[...lo, ...hi], [...hi, ...lo]]) {
    const t = table([...leads, ...past(30, 'Zed Made Up', 0), ...past(1, 'Abe Made Up', 1), ...past(40, '', 0)], '2026-12');
    assert.deepEqual(t.rows.map((r) => r.name), [...[RCIC_A, RCIC_B].sort(), OTHERS, BLANK]);
    assert.deepEqual([rowOf(t, OTHERS).booked, rowOf(t, OTHERS).signed], [31, 1]);
    const json = JSON.stringify(t);
    for (const word of ['revenue', 'fee', '4,500', '30000', 'example.test', '555-0100', 'Made Up Person', 'Zed', 'Abe', 'email', 'phone', 'id']) assert.ok(!json.includes(word), `no "${word}" in the block`);
  }
});

/* ── "Others": everyone who is not one of the two consultants, in one row (Faran 2026-12-07) ── */

const MANAGER = 'Made Up Manager', SECOND = 'Another Made Up Person';

test('Others: a manager with 12 passed consultations is counted in Others — the name is in neither the answer nor the page', () => {
  assert.equal(OTHERS, 'Others');
  const leads = [
    ...many(12, (i) => consult('2026-12-01', MANAGER, i < 5 ? { retainerSigned: '2026-12-02' } : i < 8 ? { outcome: outcomes.OUTCOME_FOLLOW_UP } : {})),
    ...many(3, () => consult('2026-12-02', RCIC_A)),
  ];
  const k = computeKpis(leads, '2026-12', { now: NOW, outcomes: true, consultants: true });
  assert.deepEqual(k.consultants.rows, [
    { name: RCIC_A, booked: 3, timePassed: 3, outcomeRecorded: 0, signed: 0, signedRate: null },
    { name: OTHERS, booked: 12, timePassed: 12, outcomeRecorded: 8, signed: 5, signedRate: null },
  ], 'Others on a base of 12: counted, and no percentage');
  const json = JSON.stringify(k.consultants);
  assert.ok(!json.includes(MANAGER) && !json.includes('Manager'), 'the name is not in the answer');
  const html = RPT.table({ month: k.month, consultants: JSON.parse(json) });
  assert.ok(!html.includes(MANAGER) && !html.includes('Manager'), 'nor on the page');
  assert.ok(text(html).includes('Others 12 12 8 5 —'));
  assert.equal(k.consultants.totals.timePassed, k.outcomes.base);
  assert.equal(k.consultants.totals.signed, k.outcomes.signed);
});

test('Others: two different names that are not consultants make ONE row; the order is the two consultants, Others, Unassigned', () => {
  const leads = [
    consult('2026-12-01', SECOND), consult('2026-12-01', MANAGER), consult('2026-12-02', MANAGER, { retainerSigned: '2026-12-03' }),
    consult('2026-12-02', ''), consult('2026-12-03', RCIC_B), consult('2026-12-03', RCIC_A),
    consult('2026-12-03', RCIC_A.toLowerCase()),      // another spelling of a consultant: exact names only, so Others
    consult('2026-12-03', 'Unassigned'),              // the word typed as a name is a name, not a blank cell
    consult('2026-12-03', 'Others'),
  ];
  const t = table(leads, '2026-12');
  assert.deepEqual(t.rows.map((r) => [r.name, r.booked, r.signed, r.signedRate]), [
    ...[[RCIC_A, 1, 0, null], [RCIC_B, 1, 0, null]].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    [OTHERS, 6, 1, null], [BLANK, 1, 0, null],
  ]);
  assert.equal(t.rows.filter((r) => r.name === OTHERS).length, 1);
  const json = JSON.stringify(t);
  for (const name of [MANAGER, SECOND, RCIC_A.toLowerCase()]) assert.ok(!json.includes(name), 'no name outside the routing list');
  // the answer of the route is the same block: only the two names can ever be in it
  for (const r of t.rows) assert.ok([RCIC_A, RCIC_B, OTHERS, BLANK].includes(r.name));
});

test('Others: no row when nobody but the two consultants (or nobody) is on the records', () => {
  const t = table([consult('2026-12-01', RCIC_A), consult('2026-12-01', RCIC_B), consult('2026-12-02', '')], '2026-12');
  assert.deepEqual(t.rows.map((r) => r.name), [...[RCIC_A, RCIC_B].sort(), BLANK]);
  assert.equal(rowOf(t, OTHERS), undefined);
  const html = RPT.table({ consultants: t });
  assert.ok(!html.includes('<td style="padding:6px 10px;text-align:left">Others</td>'), 'no Others row drawn');
  // a period where the non-consultant has nothing: no row either
  assert.equal(rowOf(table([consult('2026-11-03', MANAGER), consult('2026-12-01', RCIC_A)], '2026-12'), OTHERS), undefined);
});

test('Others: the columns still add up to the outcome bar — a month, a week and all time, with every kind of name on the board', () => {
  for (const [month, per] of PERIODS) {
    const k = computeKpis(BOARD, month, { now: NOW, outcomes: true, consultants: true, ...per });
    const t = k.consultants, sum = (c) => t.rows.reduce((n, r) => n + r[c], 0);
    for (const c of ['booked', 'timePassed', 'outcomeRecorded', 'signed']) assert.equal(sum(c), t.totals[c], `${c} ${month} ${JSON.stringify(per)}`);
    assert.equal(t.totals.timePassed, k.outcomes.base);
    assert.equal(t.totals.signed, k.outcomes.signed);
    assert.equal(t.totals.outcomeRecorded, k.outcomes.base - k.outcomes.groups.none);
    assert.ok(!JSON.stringify(t).includes(OTHER), 'the board\'s non-consultant is never named');
    for (const r of t.rows) assert.ok([RCIC_A, RCIC_B, OTHERS, BLANK].includes(r.name));
    if (rowOf(t, OTHERS)) assert.equal(rowOf(t, OTHERS).signedRate, null);
  }
  assert.ok(rowOf(table(BOARD, ''), OTHERS).booked > 0, 'the board does have an Others row');
});

/* ── the service ── */

test('getKpis: the table only when its own route asks, from the same one read of the shared lead copy', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads, realNow = Date.now;
  let reads = 0;
  snap.leads = async () => { reads++; return BOARD; };
  Date.now = () => NOW;
  try {
    const plain = await K.getKpis('2026-12');
    assert.deepEqual(Object.keys(plain), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'months']);
    for (const more of [undefined, null, {}, { consultants: false }, { consultants: 'true' }, 'consultants', true, { outcomes: true }, { breakdowns: true }]) assert.ok(!('consultants' in await K.getKpis('2026-12', null, more)), String(more));
    reads = 0;
    const one = await K.getKpis('2026-12', null, { consultants: true });
    assert.equal(reads, 1, 'the table costs no extra read');
    assert.deepEqual(one.consultants, table(BOARD, '2026-12'));
    assert.ok(!('outcomes' in one) && !('breakdowns' in one) && !('checks' in one));
    const { consultants, ...rest } = one;
    assert.deepEqual(rest, plain);
    const wk = await K.getKpis('', WEEK, { consultants: true });
    assert.equal(wk.month, 'period');
    assert.deepEqual(wk.consultants, table(BOARD, '', WEEK));
    assert.deepEqual((await K.getKpis('', null, { consultants: true })).consultants, table(BOARD, ''));
  } finally { snap.leads = orig; Date.now = realNow; }
});

/* ── the route ── */

function fakeService(answer) {
  const calls = { getKpis: [], readPeriod: [] };
  return {
    calls,
    readPeriod(f, t) { calls.readPeriod.push([f, t]); return K.readPeriod(f, t); },
    async getKpis(...args) { calls.getKpis.push(args); if (answer instanceof Error) throw answer; return answer === undefined ? { month: args[1] ? 'period' : (args[0] || 'all'), ...(args[1] ? { period: { ...args[1], unreadable: 0 } } : {}), totalLeads: 7, consultations: { revenue: 999 }, consultants: { rateMin: 10, rows: [], totals: {} }, months: [] } : answer; },
  };
}
const OWNER = { name: 'Made Up Owner', email: 'owner@example.test' };
const STAFF = { name: 'Made Up Staff', email: 'staff@example.test' };
const ADMIN = { name: 'Made Up Admin', email: 'admin@example.test' };
const isAdminEmail = (e) => String(e).toLowerCase() === ADMIN.email;
/** Ask the route. `staff` = who the Monday sign-in says is asking (null = nobody signed in). */
async function ask({ query = {}, staff = null, headers = {}, service } = {}) {
  const out = { status: 200, body: undefined, headers: {}, next: 0, staffAsks: 0, answered: false };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; out.answered = true; return res; }, set(k, v) { out.headers[k] = v; return res; } };
  const svc = service || fakeService();
  await consultantsRoute({ query, headers }, res, () => { out.next++; }, { staff: () => { out.staffAsks++; return staff; }, isAdminEmail, service: svc });
  out.calls = svc.calls;
  return out;
}
const VIEWERS = 'owner@example.test, manager@example.test';
const onWith = (fn, reports = '') => withEnvs({ REPORT_CONSULTANTS: 'on', REPORT_VIEWERS: VIEWERS, REPORTS: reports }, fn);

test('route, switch OFF: the request is passed on untouched — no answer, no sign-in read, nothing counted', async () => {
  for (const setting of [undefined, '', 'off', 'true', '1', 'yes', 'on,off']) {
    for (const staff of [null, STAFF, OWNER, ADMIN]) {
      const r = await withEnvs({ REPORT_CONSULTANTS: setting, REPORT_VIEWERS: VIEWERS, REPORTS: 'periods,outcomes,breakdowns,checks' }, () => ask({ staff, query: { month: '2026-12' }, headers: { 'x-api-key': 'made-up-key' } }));
      assert.equal(r.next, 1, `REPORT_CONSULTANTS=${JSON.stringify(setting)}: passed on`);
      assert.equal(r.answered, false);
      assert.deepEqual(r.headers, {}, 'not even a header is set');
      assert.equal(r.staffAsks, 0);
      assert.deepEqual(r.calls, { getKpis: [], readPeriod: [] });
    }
  }
});

test('route, ON: the team key alone is refused — in a header or in the address, with or without viewers listed', async () => {
  for (const [query, headers] of [[{}, {}], [{}, { 'x-api-key': 'made-up-key' }], [{ key: 'made-up-key' }, {}], [{ key: 'made-up-key', month: '2026-12' }, { 'x-api-key': 'made-up-key' }]]) {
    const r = await onWith(() => ask({ staff: null, query, headers }));
    assert.equal(r.status, 401);
    assert.equal(r.next, 0);
    assert.equal(r.body.loginUrl, '/q/auth/monday');
    assert.ok(/Sign in with Monday/.test(r.body.error));
    assert.deepEqual(Object.keys(r.body).sort(), ['error', 'loginUrl']);
    assert.deepEqual(r.calls, { getKpis: [], readPeriod: [] }, 'nothing is counted for a refused request');
    assert.equal(r.headers['Cache-Control'], 'private, no-store');
  }
  // the route's own code never reads a key at all
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/reportConsultantsRoutes.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/x-api-key|api[_-]?key|ADMIN_API_KEY|query\.key/i.test(src));
});

test('route, ON: signed in but not listed is refused; listed and named admins get the table', async () => {
  const no = await onWith(() => ask({ staff: STAFF, headers: { 'x-api-key': 'made-up-key' } }));
  assert.equal(no.status, 403);
  assert.deepEqual(no.body, { error: 'The per-consultant table is for its listed viewers only.' });
  assert.deepEqual(no.calls, { getKpis: [], readPeriod: [] });
  // a consultant is not a viewer by being a consultant
  const rcic = await onWith(() => ask({ staff: { name: RCIC_A, email: routing.CONSULTANTS.shafoli.email } }));
  assert.equal(rcic.status, 403);
  for (const staff of [OWNER, { name: 'Made Up Manager', email: 'Manager@Example.test' }, ADMIN]) {
    const r = await onWith(() => ask({ staff, query: { month: '2026-12' } }));
    assert.equal(r.status, 200, staff.email);
    assert.equal(r.next, 0);
    assert.deepEqual(r.calls.getKpis, [['2026-12', null, { consultants: true }]]);
    assert.deepEqual(r.body, { month: '2026-12', consultants: { rateMin: 10, rows: [], totals: {} } }, 'only the table and its period — no other figure');
    assert.equal(r.headers['Cache-Control'], 'private, no-store');
  }
  // an empty viewers list: the named admins only
  const empty = (staff) => withEnvs({ REPORT_CONSULTANTS: 'on', REPORT_VIEWERS: undefined }, () => ask({ staff }));
  assert.equal((await empty(OWNER)).status, 403);
  assert.equal((await empty(ADMIN)).status, 200);
});

test('route, ON: a month, all time and a week are asked for as written — anything else is refused, never answered as another period', async () => {
  for (const [query, args] of [[{}, ['', null]], [{ month: '' }, ['', null]], [{ month: '2026-11' }, ['2026-11', null]], [{ nonsense: '1' }, ['', null]]]) {
    const r = await onWith(() => ask({ staff: OWNER, query }));
    assert.equal(r.status, 200, JSON.stringify(query));
    assert.deepEqual(r.calls.getKpis, [[...args, { consultants: true }]]);
    assert.equal(r.calls.readPeriod.length, 0);
  }
  for (const month of ['nonsense', '2026-13', '2026-00', '2026-1', '2026-11-01', ' 2026-11', ['2026-11', '2026-12'], { a: '2026-11' }]) {
    const r = await onWith(() => ask({ staff: OWNER, query: { month } }), 'periods');
    assert.equal(r.status, 400, JSON.stringify(month));
    assert.equal(r.calls.getKpis.length, 0);
  }
  // a week: only with REPORTS part "periods" on
  const wk = await onWith(() => ask({ staff: OWNER, query: { ...WEEK } }), 'periods');
  assert.equal(wk.status, 200);
  assert.deepEqual(wk.calls.getKpis, [['', WEEK, { consultants: true }]]);
  assert.deepEqual(wk.body, { month: 'period', period: { ...WEEK, unreadable: 0 }, consultants: { rateMin: 10, rows: [], totals: {} } });
  for (const reports of ['', 'outcomes,breakdowns,checks', 'period']) {
    const off = await onWith(() => ask({ staff: OWNER, query: { ...WEEK } }), reports);
    assert.equal(off.status, 400, `REPORTS=${reports}: a from–to period is refused`);
    assert.deepEqual(off.calls, { getKpis: [], readPeriod: [] });
  }
  for (const query of [{ from: WEEK.from }, { to: WEEK.to }, { from: WEEK.to, to: WEEK.from }, { from: '2026-02-30', to: '2026-03-02' }, { from: '2025-01-01', to: '2026-12-31' }, { ...WEEK, month: '2026-12' }, { from: [WEEK.from, WEEK.from], to: WEEK.to }]) {
    const r = await onWith(() => ask({ staff: OWNER, query }), 'periods');
    assert.equal(r.status, 400, JSON.stringify(query));
    assert.equal(r.calls.getKpis.length, 0);
    assert.equal(typeof r.body.error, 'string');
  }
});

test('route, ON: a failed read is said in plain words — the reason is not sent; an answer with no table is not sent as one', async (t) => {
  t.mock.method(console, 'error', () => {});
  const failed = await onWith(() => ask({ staff: OWNER, service: fakeService(new Error('secret detail from the board')) }));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: 'The per-consultant table could not be read.' });
  const none = await onWith(() => ask({ staff: OWNER, service: fakeService({ month: 'all', totalLeads: 3 }) }));
  assert.equal(none.status, 500);
  assert.ok(!('totalLeads' in none.body));
});

test('route, end to end with the real figures: the answer is the table alone, and it adds up to the bar /api/kpis shows', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads, realNow = Date.now;
  let reads = 0;
  snap.leads = async () => { reads++; return BOARD; };
  Date.now = () => NOW;
  const askKpis = async (query) => { const out = { status: 200 }; const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } }; await kpis({ query }, res); return out; };
  const realAsk = async (query) => {
    const out = { status: 200, headers: {} };
    const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; }, set(k, v) { out.headers[k] = v; return res; } };
    await consultantsRoute({ query, headers: {} }, res, () => { out.next = true; }, { staff: () => OWNER, isAdminEmail });
    return out;
  };
  try {
    await onWith(async () => {
      for (const query of [{ month: '2026-12' }, { month: '2026-11' }, {}, { ...WEEK }]) {
        reads = 0;
        const t = await realAsk(query);
        assert.equal(t.status, 200, JSON.stringify(query));
        assert.equal(reads, 1, 'one read of the shared copy, as for the cards');
        assert.deepEqual(Object.keys(t.body), query.from ? ['month', 'period', 'consultants'] : ['month', 'consultants']);
        const bar = (await askKpis(query)).body.outcomes;
        assert.equal(t.body.consultants.totals.timePassed, bar.base);
        assert.equal(t.body.consultants.totals.signed, bar.signed);
        assert.equal(t.body.consultants.totals.outcomeRecorded, bar.base - bar.groups.none);
        assert.ok(t.body.consultants.rows.length >= 3);
        const json = JSON.stringify(t.body);
        for (const word of ['revenue', 'feeValue', 'totalLeads', 'funnel', 'Made Up Person', 'months']) assert.ok(!json.includes(word), `no "${word}"`);
      }
    }, 'periods,outcomes');
  } finally { snap.leads = orig; Date.now = realNow; }
});

test('/api/kpis never carries the table: with the switch on or off the service is called and answers exactly as now', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads, realNow = Date.now;
  snap.leads = async () => BOARD;
  Date.now = () => NOW;
  const askKpis = async (query, service) => { const out = { status: 200 }; const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } }; await kpis({ query }, res, service ? { service } : undefined); return out; };
  try {
    for (const reports of [undefined, '', 'periods', 'outcomes', 'breakdowns,checks', 'periods,outcomes,breakdowns,checks']) {
      for (const query of [{}, { month: '2026-12' }, { ...WEEK }, { consultants: '1' }]) {
        const off = await withEnvs({ REPORT_CONSULTANTS: undefined, REPORT_VIEWERS: undefined, REPORTS: reports }, async () => { const svc = fakeService(); await askKpis(query, svc); return { calls: svc.calls.getKpis, real: await askKpis(query) }; });
        for (const setting of ['on', 'off', 'yes']) {
          const on = await withEnvs({ REPORT_CONSULTANTS: setting, REPORT_VIEWERS: VIEWERS, REPORTS: reports }, async () => { const svc = fakeService(); await askKpis(query, svc); return { calls: svc.calls.getKpis, real: await askKpis(query) }; });
          assert.deepEqual(on.calls, off.calls, `REPORTS=${reports} ${JSON.stringify(query)}: the same call`);
          assert.equal(on.calls[0].length, off.calls[0].length);
          assert.equal(JSON.stringify(on.real.body), JSON.stringify(off.real.body), 'the same answer, to the letter');
          assert.ok(!('consultants' in on.real.body));
        }
      }
    }
    const today = await withEnvs({ REPORT_CONSULTANTS: undefined, REPORTS: undefined }, () => askKpis({ month: '2026-12' }));
    assert.deepEqual(JSON.parse(JSON.stringify(today.body)), JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-12', { now: NOW }), months: K.distinctMonths(BOARD, NOW) })));
  } finally { snap.leads = orig; Date.now = realNow; }
});

test('server.js: the route is registered once, outside /api, with the Monday sign-in and the named-admin rule', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const line = "app.get('/admin/reports/consultants', (req, res, next) => require('./routes/reportConsultantsRoutes').consultants(req, res, next, { staff: tryStaffAuth, isAdminEmail: caseAccess.isAdminEmail }));";
  assert.equal(src.split(line).length, 2);
  assert.equal(src.split('reportConsultantsRoutes').length, 2, 'nowhere else');
  assert.ok(!src.includes("'/api/reports/consultants'") && !src.includes("'/api/kpis/consultants'"));
});

/* ── the page helper ── */

const RPT = reportConsultantsUi();
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const answerOf = (leads, month = '2026-12') => { const k = JSON.parse(JSON.stringify(computeKpis(leads, month, { now: NOW, consultants: true }))); return { month: k.month, consultants: k.consultants }; };
const RATED = [...many(10, (i) => consult('2026-12-01', RCIC_A, i < 4 ? { retainerSigned: '2026-12-02' } : {})), ...many(12, (i) => consult('2026-12-02', OTHER, i < 6 ? { outcome: outcomes.OUTCOME_FOLLOW_UP } : {})), consult('2026-12-03', ''), consult('2026-12-20', RCIC_B, { consultationHeld: '' })];

test('page helper: one row per consultant with the four counts, a total row, the rate only where the server sent one', () => {
  const html = RPT.table(answerOf(RATED));
  const t = text(html);
  assert.ok(t.includes('By consultant'));
  // the last column's name is short; what it is a share of is the first note under the table
  assert.ok(t.includes('Consultant Booked Time passed Outcome recorded Signed so far % signed so far'));
  assert.ok(!t.includes('% of time passed'));
  assert.ok(t.includes(`${OTHERS} 12 12 6 0 —`), 'no rate for the Others row');
  assert.ok(!html.includes(OTHER) && !html.includes('Manager'), 'the name of someone who is not a consultant is not on the page');
  assert.ok(t.includes(`${RCIC_A} 10 10 4 4 40%`));
  assert.ok(t.includes(`${RCIC_B} 1 0 0 0 —`));
  assert.ok(t.includes('Unassigned 1 1 0 0 —'));
  assert.ok(t.includes('Total 24 23 10 4'));
  assert.equal(html.split('<tr').length - 1, 6, 'a heading row, four consultants, a total');
  const at = (label) => html.indexOf('<td style="padding:6px 10px;text-align:left">' + label + '</td>');
  assert.ok(at(RCIC_A) > 0 && at(RCIC_A) < at(RCIC_B) && at(RCIC_B) < at(OTHERS) && at(OTHERS) < at('Unassigned') && at('Unassigned') < html.indexOf('>Total<'), 'the two consultants, Others, Unassigned, Total');
  assert.ok(t.includes('Others = consultations assigned to someone who is not one of the two consultants.'));
  assert.ok(t.includes('Shown to the listed viewers only'));
  assert.ok(t.includes('The percentage is Signed so far out of Time passed. It is shown only for the two RCICs, and only on 10 or more consultations whose time has passed.'));
  assert.ok(t.includes('The consultant is the one on the record now.'));
  assert.ok(t.includes('No-shows, phone work and work outside the app are not visible.') && t.includes('The two consultants handle different case types.'));
  // two different points, so two lines (one note per line): neither sentence shares its line with the other
  assert.ok(html.includes('<div>No-shows, phone work and work outside the app are not visible.</div><div>The two consultants handle different case types.</div>'));
  for (const f of RPT.FOOTNOTES) assert.ok(!/visible\. The two/.test(f), f);
  assert.ok(t.includes('Unassigned = no consultant on the record.'), 'the blank row is explained like the Others row');
  assert.ok(t.includes("'Time passed' does not mean the client came: a no-show is counted too."), 'the outcome bar\'s own sentence');
  assert.ok(require('../src/routes/reportOutcomesUi').reportOutcomesUi().FOOTNOTES.includes(RPT.FOOTNOTES[5]), 'word for word the same note as under the bar');
  // why Booked here can be under the card: the same rows are left out as in the bar (kpiService: test records, direct "Existing client")
  assert.ok(t.endsWith("Test records and existing-client consultations are left out, as in the outcome bar, so Booked here can be lower than the 'Consultations booked' card."));
  for (const f of RPT.FOOTNOTES) assert.ok(html.includes(f));
  assert.equal(RPT.FOOTNOTES.length, 7);
  // one note per line: the percentage rule first, then the seven notes, each in its own line
  assert.ok(html.endsWith('<div class="rp-notes"><div>The percentage is Signed so far out of Time passed. It is shown only for the two RCICs, and only on 10 or more consultations whose time has passed.</div><div>'
    + RPT.FOOTNOTES.join('</div><div>') + '</div></div></div></div>'));
  // the box stays edge to edge like its neighbours and now has room under it; the table and notes keep a readable width inside
  assert.ok(html.startsWith('<div class="rp-pc" style="background:#fff;border:1px solid #eef2f7;border-radius:12px;padding:14px 16px;margin:14px 0 28px;box-shadow:0 1px 3px rgba(0,0,0,.06)">'));
  assert.ok(!/max-width:\s*7/.test(html) && html.includes('<div class="rp-fit"><div class="rp-muted" style="margin:0 0 8px">Shown to the listed viewers only'), 'no width on the box itself: the limit is the page\'s rp-fit rule on the content');
  // on a phone the table keeps its shape and is moved sideways inside its own wrapper (never the page); the line that says so is shown by the page's style only there
  assert.ok(html.includes('<div style="overflow-x:auto;max-width:100%;-webkit-overflow-scrolling:touch"><table style="border-collapse:collapse;width:100%;min-width:540px;font-size:13px;color:#33425a">'));
  assert.ok(html.includes('</tbody></table></div><div class="rp-slide">Slide the table sideways to see every column.</div>'));
  assert.ok(html.includes('<span style="color:#64748b">—</span>') && !html.includes('#8a94a6'), 'the dash for "no percentage" is readable grey');
  assert.ok(!/completed|retained|revenue|\$/i.test(t), 'no word the new cards must not say, and no money');
  assert.ok(!/onclick|sort/i.test(html), 'nothing to sort by');
  assert.equal(RPT.URL, '/admin/reports/consultants');
  assert.ok(!RPT.URL.startsWith('/api'));
});

test('page helper: an empty period says so; an answer with no table draws nothing; odd values never reach the page as text', () => {
  const none = RPT.table(answerOf([], '2026-12'));
  assert.ok(text(none).includes('No booked consultations in this period.'));
  assert.ok(none.includes('<div class="rp-muted" style="margin:0">No booked consultations in this period.</div>'), 'no blank band under the line');
  assert.ok(!none.includes('<table') && !none.includes('rp-slide'), 'no table: nothing to slide');
  for (const bad of [undefined, null, {}, { consultants: null }, { consultants: 'x' }, { consultants: {} }, { consultants: { rows: 'x' } }, 'text', 7]) assert.equal(RPT.table(bad), '', JSON.stringify(bad));
  const html = RPT.table({ consultants: { rateMin: '<b>', totals: { booked: '<img>', timePassed: -3, outcomeRecorded: 2.9, signed: 'x' }, rows: [
    { name: '<script>alert(1)</script> & "Co" \'s', booked: '7<b>', timePassed: '5', outcomeRecorded: null, signed: {}, signedRate: '<i>' },
    { name: null, booked: 1e3, timePassed: NaN, outcomeRecorded: Infinity, signed: -1, signedRate: '12.5' },
    null,
  ] } });
  assert.ok(!/<script|<img|<b>|<i>/.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot; &#39;s'));
  const t = text(html);
  assert.ok(t.includes('0 5 0 0 —'), 'a count that is not a number reads as 0; a rate that is not a number is a dash');
  assert.ok(t.includes('1000 0 0 0 12.5%'));
  assert.ok(t.includes('Total 0 0 2 0'));
  assert.ok(t.includes('only on 10 or more'));
});

test('page helper: only the answer to the last question is drawn', () => {
  const ui = reportConsultantsUi();
  const a = ui.begin();
  assert.equal(ui.stale(a), false);
  const b = ui.begin();
  assert.equal(ui.stale(a), true);
  assert.equal(ui.stale(b), false);
  assert.equal(ui.slot(), '<div id="rp-consultants"></div>');
});

test('page helper: it refers to nothing outside itself (it is injected with toString)', () => {
  const ctx = vm.createContext({});
  const a = answerOf(RATED);
  assert.equal(vm.runInContext('(' + reportConsultantsUi.toString() + ')().table(' + JSON.stringify(a) + ')', ctx), RPT.table(a));
  const src = reportConsultantsUi.toString();
  assert.ok(!src.includes('`') && !src.includes('${'), 'no template text: it lands inside a page script');
  assert.ok(!/<\/script/i.test(src));
  assert.ok(!/fetch|document|window|localStorage|X-Api-Key/.test(src), 'it only makes text');
});

/* ── the page ── */

function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const ON_ONLY = ['RPT', 'reportConsultantsUi', 'loadConsultants', 'rp-consultants', '/admin/reports/consultants', 'By consultant</div>', 'listed viewers', 'Outcome recorded', 'rp-pc'];
const HELPER = '\n/* The per-consultant table (switch REPORT_CONSULTANTS): an empty place last in the Reporting figures, filled only for a listed viewer. */\nvar RPT = (' + reportConsultantsUi.toString() + ')();';
const LOADER = `
/* The per-consultant table: asked from its own address with the Monday sign-in only (no team key is sent — the key alone
   is refused there). Anything but a good answer draws nothing: the rest of the team sees the page as it always was. */
function loadConsultants(q){
  var ask = RPT.begin();
  fetch(RPT.URL + q, {credentials:'same-origin'})
   .then(function(r){ return r.status===200 ? r.json() : null; })
   .then(function(t){ var el = document.getElementById('rp-consultants'); if (el && t && !RPT.stale(ask)) el.innerHTML = RPT.table(t); })
   .catch(function(){ /* nothing drawn */ });
}`;
const MIXES = [undefined, 'periods', 'outcomes', 'breakdowns', 'checks', 'periods,outcomes', 'breakdowns,checks', 'periods,checks', 'periods,outcomes,breakdowns,checks'];
const page = (setting, reports, p = '/summary') => withEnvs({ REPORT_CONSULTANTS: setting, REPORTS: reports, REPORT_VIEWERS: VIEWERS }, () => renderRoute(p));

test('page, switch OFF: the Summary page is today\'s page to the letter — with every mix of the REPORTS parts', async () => {
  for (const reports of MIXES) {
    const base = await withEnvs({ REPORT_CONSULTANTS: undefined, REPORT_VIEWERS: undefined, REPORTS: reports }, () => renderRoute('/summary'));
    for (const setting of ['', 'off', 'true', '1', 'yes', 'on,off', 'consultants']) {
      assert.equal(await page(setting, reports), base, `REPORTS=${reports} REPORT_CONSULTANTS=${JSON.stringify(setting)}: the same page, to the letter`);
    }
    for (const word of ON_ONLY) assert.ok(!base.includes(word), `REPORTS=${reports}: off, no "${word}"`);
    assert.ok(!base.includes('owner@example.test') && !base.includes('manager@example.test'), 'and never a viewer\'s email');
  }
  const plain = await page(undefined, undefined);
  assert.ok(plain.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + mini;"), 'the figures are drawn as today');
  assert.ok(plain.includes('fillMonths(d.months, m); renderKpis(d);\n'), 'and nothing more is asked after them');
});

test('page: the Client Master page is the same page with the switch on or off', async () => {
  const off = await page(undefined, 'periods,outcomes,breakdowns,checks', '/');
  const on = await page('on', 'periods,outcomes,breakdowns,checks', '/');
  assert.equal(on, off);
  for (const word of ON_ONLY) assert.ok(!on.includes(word), `no "${word}"`);
});

test('page, switch ON: the scripts parse; the helper is on the page as written; four places are the whole difference — with every mix', async () => {
  for (const reports of MIXES) {
    const off = await page(undefined, reports);
    const html = await page(' On ', reports);
    assert.notEqual(html, off);
    const scripts = scriptsOf(html);
    assert.ok(scripts.length >= 1);
    for (const s of scripts) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
    assert.ok(html.includes(HELPER), 'the tested function, to the letter');
    assert.equal(html.split('var RPT = ').length, 2, 'once');
    assert.ok(html.indexOf('var RPT = ') < html.indexOf('function renderKpis('), 'before the code that uses it');
    assert.ok(html.includes(' + RPT.slot();\n}' + LOADER + '\nfunction fillMonths('), 'the empty place is the last of the Reporting figures');
    const periods = String(reports || '').includes('periods');
    const call = periods ? " loadConsultants((wk ? wk.query : (m?('?month='+encodeURIComponent(m)):'')));" : " loadConsultants((m?('?month='+encodeURIComponent(m)):''));";
    assert.equal(html.split(call).length, 2, 'asked once, right after the figures are drawn, for the same period');
    assert.ok(html.includes('renderKpis(d);' + call));
    const back = html.replace(HELPER, '').replace(' + RPT.slot();\n}' + LOADER, ';\n}').replace(call, '');
    assert.equal(back, off, `REPORTS=${reports}: these places are the whole difference`);
    assert.ok(!html.includes('owner@example.test') && !html.includes('manager@example.test'), 'the viewers\' emails are never on the page');
    assert.ok(!/completed|retained/i.test(reportConsultantsUi.toString()));
  }
});

/* Run the page's own Reporting code against a small fake page and a fake fetch. */
async function pageHarness({ setting = 'on', reports = '', answers = {} } = {}) {
  const html = await page(setting, reports);
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helpers = (src.includes('var RPP = ') ? 'var RPP = (' + reportPeriodsUi.toString() + ')();\n' : '') + (src.includes('var RPO = ') ? 'var RPO = (' + reportOutcomesUi.toString() + ')();\n' : '')
    + (src.includes('var RPB = ') ? 'var RPB = (' + reportBreakdownsUi.toString() + ')();\n' : '') + (src.includes('var RPC = ') ? 'var RPC = (' + reportChecksUi.toString() + ')();\n' : '')
    + (src.includes('var RPT = ') ? 'var RPT = (' + reportConsultantsUi.toString() + ')();\n' : '');
  const code = 'var _charts = {};\n' + helpers
    + src.slice(src.indexOf('/* ── Reporting: the monthly consultation'), src.indexOf('/* ── Render all'));
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false, attrs: {}, onchange: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }, getContext() { return {}; } });
  const tags = [{ textContent: '' }, { textContent: '' }, { textContent: '' }];
  const fetched = [];
  // answers: { kpis: [..], table: [..] } — each a queue of { status, body } (or a function giving a promise, for a slow answer)
  const queues = { kpis: (answers.kpis || []).slice(), table: (answers.table || []).slice() };
  const sandbox = {
    document: { getElementById: (id) => { const e = el(id); if (id === 'kpi-body' && !e._wired) { e._wired = true; let v = ''; Object.defineProperty(e, 'innerHTML', { get: () => v, set: (x) => { v = x; if (els['rp-consultants']) els['rp-consultants'].innerHTML = ''; } }); } return e; }, querySelectorAll: () => tags },
    peekKey: () => 'made-up-key',
    escHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fetch: (url, opts) => {
      const kind = String(url).startsWith('/admin/reports/consultants') ? 'table' : 'kpis';
      fetched.push({ url, opts, kind });
      const a = queues[kind].length ? queues[kind].shift() : { status: kind === 'table' ? 404 : 200, body: {} };
      if (typeof a === 'function') return a();
      if (a.reject) return Promise.reject(new Error('network down'));
      return Promise.resolve({ status: a.status, ok: a.status >= 200 && a.status < 300, json: () => (a.notJson ? Promise.reject(new Error('not json')) : Promise.resolve(a.body)) });
    },
    Chart: function () { this.destroy = () => {}; },
  };
  el('rp-intro').textContent = 'Consultations and retainers by month.';
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(NOW) + '; };', sandbox);   // the page's clock, fixed
  const settle = async () => { for (let i = 0; i < 16; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, els, el, fetched, settle };
}
const MONTHS = ['2026-12', '2026-11'];
/** What is drawn in the table's place ('' when the page never even reached for it). */
const drawn = (h) => (h.els['rp-consultants'] ? h.els['rp-consultants'].innerHTML : '');
const kpisBody = (month, opts = {}) => JSON.parse(JSON.stringify({ ...computeKpis(BOARD, month, { now: NOW, ...opts }), months: MONTHS }));

test('page code, ON, a listed viewer: the figures are asked exactly as before; the table is asked for the same period with the sign-in only, and drawn in its place', async () => {
  const dec = answerOf(BOARD, '2026-12'), all = answerOf(BOARD, '');
  const h = await pageHarness({ answers: { kpis: [{ status: 200, body: kpisBody('2026-12') }, { status: 200, body: kpisBody('') }], table: [{ status: 200, body: dec }, { status: 200, body: all }] } });
  const offPage = await pageHarness({ setting: 'off', answers: { kpis: [{ status: 200, body: kpisBody('2026-12') }] } });
  h.sandbox.loadKpis('2026-12'); offPage.sandbox.loadKpis('2026-12');
  await h.settle(); await offPage.settle();
  assert.deepEqual(h.fetched.map((f) => f.url), ['/api/kpis?month=2026-12', '/admin/reports/consultants?month=2026-12']);
  assert.equal(JSON.stringify(h.fetched[0].opts), JSON.stringify({ headers: { 'X-Api-Key': 'made-up-key' } }), 'the figures: asked exactly as before');
  assert.equal(JSON.stringify(h.fetched[1].opts), JSON.stringify({ credentials: 'same-origin' }), 'the table: no team key is sent');
  assert.ok(!h.fetched[1].url.includes('key'));
  assert.equal(h.els['kpi-body'].innerHTML, offPage.els['kpi-body'].innerHTML + '<div id="rp-consultants"></div>', 'the figures are today\'s, plus the empty place at the end');
  assert.equal(h.els['rp-consultants'].innerHTML, RPT.table(dec));
  assert.ok(text(h.els['rp-consultants'].innerHTML).includes(`Total ${dec.consultants.totals.booked} ${dec.consultants.totals.timePassed}`));
  assert.deepEqual(offPage.fetched.map((f) => f.url), ['/api/kpis?month=2026-12'], 'switch off: the table is never asked for');
  h.els['kpi-month'].value = ''; h.els['kpi-month'].onchange();
  await h.settle();
  assert.deepEqual(h.fetched.slice(2).map((f) => f.url), ['/api/kpis', '/admin/reports/consultants']);
  assert.equal(h.els['rp-consultants'].innerHTML, RPT.table(all), 'the table follows the Period box');
});

test('page code, ON, with every part on: a week is asked for as the figures ask for it, and the table comes after the Process checks card', async () => {
  const wkOpts = { from: '2026-12-07', to: '2026-12-13' };
  const week = kpisBody('', { ...wkOpts, outcomes: true, breakdowns: true, checks: true });
  const k = JSON.parse(JSON.stringify(computeKpis(BOARD, '', { now: NOW, ...wkOpts, consultants: true })));
  const wkTable = { month: k.month, period: k.period, consultants: k.consultants };
  const h = await pageHarness({ reports: 'periods,outcomes,breakdowns,checks', answers: { kpis: [{ status: 200, body: week }], table: [{ status: 200, body: wkTable }] } });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  assert.deepEqual(h.fetched.map((f) => f.url), ['/api/kpis?from=2026-12-07&to=2026-12-13', '/admin/reports/consultants?from=2026-12-07&to=2026-12-13']);
  const body = h.els['kpi-body'].innerHTML;
  assert.ok(body.endsWith(reportChecksUi().card(week) + '<div id="rp-consultants"></div>'));
  assert.ok(body.indexOf('Consultation outcomes') < body.indexOf('Process checks'));
  assert.equal(h.els['rp-consultants'].innerHTML, RPT.table(wkTable));
  assert.equal(wkTable.consultants.totals.timePassed, week.outcomes.base, 'and it adds up to the bar drawn above it');
  assert.equal(wkTable.consultants.totals.signed, week.outcomes.signed);
});

test('page code, ON, not a listed viewer: refused, not found, a broken answer or no network — nothing is drawn and the figures stay', async () => {
  const offPage = await pageHarness({ setting: 'off', answers: { kpis: [{ status: 200, body: kpisBody('2026-12') }] } });
  offPage.sandbox.loadKpis('2026-12'); await offPage.settle();
  for (const answer of [{ status: 401, body: { error: 'Sign in with Monday', loginUrl: '/q/auth/monday' } }, { status: 403, body: { error: 'listed viewers only' } }, { status: 404, body: {} }, { status: 500, body: { error: 'x' } },
    { status: 200, body: {}, notJson: true }, { status: 200, body: { error: 'x' } }, { status: 200, body: null }, { status: 201, body: answerOf(BOARD) }, { reject: true }]) {
    const h = await pageHarness({ answers: { kpis: [{ status: 200, body: kpisBody('2026-12') }], table: [answer] } });
    h.sandbox.loadKpis('2026-12'); await h.settle();
    assert.equal(h.fetched.length, 2);
    assert.equal(drawn(h), '', `${JSON.stringify(answer).slice(0, 60)}: nothing drawn`);
    assert.equal(h.els['kpi-body'].innerHTML, offPage.els['kpi-body'].innerHTML + '<div id="rp-consultants"></div>');
    assert.ok(!/Sign in with Monday|listed viewers/.test(h.els['kpi-body'].innerHTML + drawn(h)), 'no message either');
  }
});

test('page code, ON: figures that could not be read ask for no table; a slow answer for an earlier period is never drawn under a later one', async () => {
  const failed = await pageHarness({ answers: { kpis: [{ status: 500, body: { error: 'the board could not be read' } }] } });
  failed.sandbox.loadKpis('2026-12'); await failed.settle();
  assert.deepEqual(failed.fetched.map((f) => f.kind), ['kpis']);
  assert.ok(failed.els['kpi-body'].innerHTML.includes('The figures could not be read: the board could not be read'));
  assert.ok(!failed.els['kpi-body'].innerHTML.includes('rp-consultants'));

  let release;
  const slow = () => new Promise((resolve) => { release = () => resolve({ status: 200, ok: true, json: () => Promise.resolve(answerOf(BOARD, '2026-12')) }); });
  const nov = answerOf(BOARD, '2026-11');
  const h = await pageHarness({ answers: { kpis: [{ status: 200, body: kpisBody('2026-12') }, { status: 200, body: kpisBody('2026-11') }], table: [slow, { status: 200, body: nov }] } });
  h.sandbox.loadKpis('2026-12'); await h.settle();
  assert.equal(drawn(h), '', 'still waiting');
  h.sandbox.loadKpis('2026-11'); await h.settle();
  assert.equal(h.els['rp-consultants'].innerHTML, RPT.table(nov));
  release(); await h.settle();
  assert.equal(h.els['rp-consultants'].innerHTML, RPT.table(nov), 'the late December answer is dropped');
  assert.notEqual(RPT.table(nov), RPT.table(answerOf(BOARD, '2026-12')));
});
