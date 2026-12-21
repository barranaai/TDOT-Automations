'use strict';
/**
 * The Leads dashboard (LEADS_NEW_LOOK, owner 12-21): every number of services/leadsPortalDash (pure, counted from the
 * loaded list + board copy + notes record, 0 Monday calls), the GET /api/leads-portal/dash route, and the browser view
 * (routes/leadsPortalDashUi.js: report tables, CSV, the inline-script rules, the drill-down into the Leads table).
 * Offline: nothing reaches Monday.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const http = require('http');
const DS = require('../src/services/leadsPortalDash');
const DUI = require('../src/routes/leadsPortalDashUi');
const UI = require('../src/routes/leadsPortalUi');
const W = require('../config/leadsPortalWords');
const CW = require('../config/leadCategoryWords');

const row = (o) => ({ id: '1', createdDay: '2026-12-05', home: 'none', phase: 'new', owner: '', source: '', service: '', overdue: false, test: false, ...o });
const R = (from, to) => DS.rangeOf({ p: 'custom', start: from, end: to }, '2026-12-21', '');

// ── the dates ──

test('dash range: the five presets, a month, custom (swapped), All time from the first arrival; previous period of the same length', () => {
  const t = '2026-12-21';
  assert.deepEqual(DS.rangeOf({ p: 'last3' }, t, ''), { p: 'last3', from: '2026-10-01', to: t, days: 82, prevFrom: '2026-07-11', prevTo: '2026-09-30', swapped: false });
  assert.deepEqual(DS.rangeOf({}, t, '').p, 'last3', 'the dashboard opens on Last 3 months');
  const m = DS.rangeOf({ p: 'month' }, t, ''); assert.equal(m.from, '2026-12-01'); assert.equal(m.days, 21); assert.equal(m.prevFrom, '2026-11-10'); assert.equal(m.prevTo, '2026-11-30');
  const l = DS.rangeOf({ p: 'last' }, t, ''); assert.equal(l.from, '2026-11-01'); assert.equal(l.to, '2026-11-30'); assert.equal(l.days, 30);
  assert.equal(DS.rangeOf({ p: 'last' }, '2026-01-10', '').from, '2025-12-01');
  assert.equal(DS.rangeOf({ p: 'last3' }, '2026-02-10', '').from, '2025-12-01');
  assert.equal(DS.rangeOf({ p: 'ytd' }, t, '').from, '2026-01-01');
  const pk = DS.rangeOf({ p: 'pick', month: '2026-02' }, t, ''); assert.equal(pk.from, '2026-02-01'); assert.equal(pk.to, '2026-02-28');
  const sw = DS.rangeOf({ p: 'custom', start: '2026-12-10', end: '2026-12-01' }, t, ''); assert.equal(sw.from, '2026-12-01'); assert.equal(sw.to, '2026-12-10'); assert.equal(sw.swapped, true);
  const op = DS.rangeOf({ p: 'custom', start: '2026-12-10' }, t, ''); assert.equal(op.to, t, 'an open end is today');
  const all = DS.rangeOf({ p: 'all' }, t, '2026-08-03'); assert.equal(all.from, '2026-08-03'); assert.equal(all.to, t);
  assert.equal(DS.rangeOf({ p: 'all' }, t, '').from, t, 'no leads: today');
  assert.equal(DS.queryOk({ p: 'last3' }), true);
  for (const bad of [{ p: 'week' }, { month: '2026-1' }, { start: '12/01/2026' }, { end: 'x' }]) assert.equal(DS.queryOk(bad), false, JSON.stringify(bad));
});

// ── the tiles ──

test('dash tiles: New leads (test records and other dates out) with the previous period; Need review; Urgent; ids are exactly those leads', () => {
  const rows = [
    row({ id: '1', createdDay: '2026-12-02', home: 'none' }),
    row({ id: '2', createdDay: '2026-12-03', home: 'urgent-ready' }),
    row({ id: '3', createdDay: '2026-12-04', home: 'urgent-unclear' }),
    row({ id: '4', createdDay: '2026-12-04', home: 'future' }),
    row({ id: '5', createdDay: '2026-12-04', home: 'none', test: true }),
    row({ id: '6', createdDay: '2026-11-25', home: 'none' }),              // the previous period
    row({ id: '7', createdDay: '2026-11-01', home: 'none' }),              // before both
    row({ id: '8', createdDay: '2026-12-05', home: 'closed' }),
  ];
  const d = DS.dashOf({ rows, booked: [], range: R('2026-12-01', '2026-12-07'), r3: false });
  assert.equal(d.tiles.newLeads.n, 5); assert.deepEqual(d.tiles.newLeads.ids, ['1', '2', '3', '4', '8']);
  assert.equal(d.tiles.newLeads.prev, 1); assert.equal(d.tiles.newLeads.delta, 4);
  assert.equal(d.range.prevFrom, '2026-11-24'); assert.equal(d.range.prevTo, '2026-11-30');
  assert.deepEqual(d.tiles.review.ids, ['1']); assert.equal(d.tiles.review.n, 1);
  assert.deepEqual(d.tiles.urgent.ids, ['2', '3']); assert.equal(d.tiles.urgent.n, 2);
});

test('dash Booked / Consulted / Booking rate: the strip rule (Booked includes consulted); rate = Booked ÷ (New leads + booked that left the list), never over 100%', () => {
  const rows = [row({ id: '1', createdDay: '2026-12-02' }), row({ id: '2', createdDay: '2026-12-03' })];
  const booked = [
    { id: '1', day: '2026-12-02', kind: 'b', onList: true, service: 'Study', owner: 'Melanie' },        // hand-booked, still on the list
    { id: '9', day: '2026-12-03', kind: 'c', onList: false, service: 'Study', owner: 'Melanie' },
    { id: '10', day: '2026-12-04', kind: 'b', onList: false, service: '', owner: '' },
    { id: '11', day: '2026-10-04', kind: 'c', onList: false, service: '', owner: '' },                  // other dates
  ];
  const d = DS.dashOf({ rows, booked, range: R('2026-12-01', '2026-12-07'), r3: false });
  assert.equal(d.known, true);
  assert.equal(d.tiles.booked.n, 3); assert.equal(d.tiles.consulted.n, 1);
  assert.deepEqual(d.tiles.rate, { pct: 75, num: 3, den: 4 });
  assert.equal(d.stages.booked, 3); assert.equal(d.stages.consulted, 1);
  // a range with only booked leads that left the list: 100%, not more
  const only = DS.dashOf({ rows: [], booked: [{ id: '9', day: '2026-12-03', kind: 'b', onList: false }], range: R('2026-12-01', '2026-12-07') });
  assert.equal(only.tiles.rate.pct, 100);
  // nothing at all: no rate
  assert.equal(DS.dashOf({ rows: [], booked: [], range: R('2026-12-01', '2026-12-07') }).tiles.rate.pct, null);
  // the notes record not known yet: Booked / Consulted / rate are not counted (null), New leads still are
  const u = DS.dashOf({ rows, booked: null, range: R('2026-12-01', '2026-12-07') });
  assert.equal(u.known, false); assert.equal(u.tiles.booked.n, null); assert.equal(u.tiles.consulted.n, null);
  assert.equal(u.tiles.rate.pct, null); assert.equal(u.tiles.newLeads.n, 2);
});

test('dash bookedOf: lead by lead the strip rule — the same count as leadsPortalData.offListOf over the whole copy', () => {
  const D = require('../src/services/leadsPortalData');
  const base = { createdAt: '2026-12-01T15:00:00Z' };
  const copy = [
    { ...base, id: 'a', bookingStatus: 'Booked', bookedSlot: '2026-12-10 10:00', caseTypeInterest: 'Study', leadOwner: 'Melanie' },
    { ...base, id: 'b', bookingStatus: 'Booked', bookedSlot: '2026-12-10 10:00', outcome: 'Retain', outcomeChangedAt: '2026-12-11T15:00:00Z' },
    { ...base, id: 'c', bookingStatus: 'Cancelled', bookedSlot: '2026-12-10 10:00' },
    { ...base, id: 'd', bookingStatus: 'Booked', bookedSlot: '2026-12-10 10:00', outcome: 'Not Wanted' },
    { ...base, id: 'e', bookingStatus: 'Not Yet', bookedSlot: '2026-12-12 10:00', serviceRequired: 'Visitor' },   // hand-booked, on the list
    { ...base, id: 'f', bookingStatus: 'Not Yet' },                                                             // a plain lead on the list
    { ...base, id: 'g', bookingStatus: 'Booked', bookedSlot: '2026-11-01 10:00' },                              // before 10 Nov
    { ...base, id: 'h', bookingStatus: 'Not Yet', bookedSlot: '2026-12-12 10:00' },                              // hand-booked but closed
  ];
  const list = [{ id: 'e', home: 'none' }, { id: 'f', home: 'none' }, { id: 'h', home: 'closed' }];
  const deps = { isTest: () => false, countsAsLead: () => true, notesTimes: (id) => (id === 'a' ? [0, Date.parse('2026-12-10T18:00:00Z')] : null), torontoDay: (x) => String(x).slice(0, 10) };
  const got = DS.bookedOf(copy, list, true, deps);
  const strip = D.offListOf(copy, new Set(list.map((r) => r.id)), { ...deps, closedIds: new Set(['h']) });
  assert.equal(got.length, strip.length, 'the strip count, lead by lead');
  assert.deepEqual(got.map((x) => [x.day, x.kind]), strip);
  assert.deepEqual(got.map((x) => x.id), ['a', 'b', 'e']);
  assert.deepEqual(got.map((x) => x.kind), ['c', 'c', 'b']);
  assert.deepEqual(got.map((x) => x.onList), [false, false, true]);
  assert.equal(got[0].service, 'Study'); assert.equal(got[0].owner, 'Melanie'); assert.equal(got[2].service, 'Visitor');
  assert.equal(DS.bookedOf(copy, list, false, deps), null, 'notes record not known: not counted');
  assert.ok(!JSON.stringify(got).match(/@|fullName|phone/), 'ids, days and words only');
});

// ── the charts ──

test('dash Leads over time: per day up to 45 days, per week (Monday) up to 190, else per month; ids per bar; the first highest bar is the peak', () => {
  const rows = [row({ id: '1', createdDay: '2026-12-01' }), row({ id: '2', createdDay: '2026-12-01' }), row({ id: '3', createdDay: '2026-12-03' })];
  const d = DS.dashOf({ rows, booked: [], range: R('2026-12-01', '2026-12-07') });
  assert.equal(d.trend.unit, 'day'); assert.equal(d.trend.buckets.length, 7);
  assert.deepEqual(d.trend.buckets[0], { start: '2026-12-01', n: 2, ids: ['1', '2'] });
  assert.deepEqual(d.trend.peak, { start: '2026-12-01', n: 2 });
  assert.equal(d.trend.buckets.reduce((n, b) => n + b.n, 0), d.tiles.newLeads.n, 'every new lead in one bar');
  const wk = DS.bucketsOf('2026-10-01', '2026-12-21', 82);
  assert.equal(wk.unit, 'week'); assert.equal(wk.buckets[0].start, '2026-09-28', 'weeks start on Monday'); assert.equal(wk.buckets.at(-1).start, '2026-12-21');
  const mo = DS.bucketsOf('2026-01-15', '2026-12-21', 341);
  assert.equal(mo.unit, 'month'); assert.equal(mo.buckets.length, 12); assert.equal(mo.buckets[0].start, '2026-01-01'); assert.equal(mo.buckets[11].next, '2027-01-01');
  const w2 = DS.dashOf({ rows: [row({ id: '1', createdDay: '2026-10-01' }), row({ id: '2', createdDay: '2026-10-04' }), row({ id: '3', createdDay: '2026-10-05' })], booked: [], range: DS.rangeOf({ p: 'last3' }, '2026-12-21', '') });
  assert.deepEqual(w2.trend.buckets[0].ids, ['1', '2']); assert.deepEqual(w2.trend.buckets[1].ids, ['3']);
});

test('dash Current stage: the strip stages for OPEN leads (3rd reminder with r3 or leads, Other only with leads), overdue per stage, then Booked / Consulted', () => {
  const rows = [
    row({ id: '1', phase: 'new', overdue: true }), row({ id: '2', phase: 'invite' }), row({ id: '3', phase: 'reminder1' }),
    row({ id: '4', phase: 'expired' }), row({ id: '5', phase: 'new', home: 'closed' }), row({ id: '6', phase: 'new', home: 'not-wanted' }),
    row({ id: '7', phase: 'weird' }),
  ];
  const d = DS.dashOf({ rows, booked: [], range: R('2026-12-01', '2026-12-07'), r3: false });
  assert.equal(d.stages.open, 5);
  assert.deepEqual(d.stages.rows.map((x) => x.key), ['new', 'invite', 'reminder1', 'reminder2', 'expired', 'other']);
  assert.deepEqual(d.stages.rows.find((x) => x.key === 'new'), { key: 'new', n: 1, ids: ['1'], overdue: 1 });
  assert.deepEqual(d.stages.rows.find((x) => x.key === 'other').ids, ['7']);
  assert.equal(d.stages.rows.reduce((n, x) => n + x.n, 0), d.stages.open, 'the stages add up to the open leads');
  const r3 = DS.dashOf({ rows: [row({ id: '1' })], booked: [], range: R('2026-12-01', '2026-12-07'), r3: true });
  assert.deepEqual(r3.stages.rows.map((x) => x.key), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired']);
});

test('dash Where leads came from: the demo channels, referrals ONE channel (no employee/client split), social with its parts, biggest first', () => {
  const rows = [
    row({ id: '1', source: 'Employee Referral' }), row({ id: '2', source: 'Client Referral' }), row({ id: '3', source: 'Existing Client' }),
    row({ id: '4', source: 'Instagram' }), row({ id: '5', source: 'Facebook' }), row({ id: '6', source: 'Instagram' }),
    row({ id: '7', source: 'Phone' }), row({ id: '8', source: '' }), row({ id: '9', source: 'Other' }), row({ id: '10', source: 'Nasir Khan' }),
  ];
  const d = DS.dashOf({ rows, booked: [], range: R('2026-12-01', '2026-12-07') });
  assert.deepEqual(d.sources.rows.map((x) => [x.key, x.n]), [['referral', 4], ['social', 3], ['phone', 1], ['other', 1], ['none', 1]]);
  assert.deepEqual(d.sources.rows[0].ids, ['1', '2', '3', '10']);
  assert.deepEqual(d.sources.rows[1].sub, { Instagram: 2, Facebook: 1 });
  assert.equal(d.sources.top, 'referral'); assert.equal(d.sources.referrals, 4);
  assert.equal(d.sources.rows.reduce((n, x) => n + x.n, 0), d.tiles.newLeads.n);
  assert.ok(!d.sources.rows.some((x) => /employee|client/i.test(x.key)));
  assert.equal(DS.channelOf('Walk-in'), 'walkin'); assert.equal(DS.channelOf('  '), 'none'); assert.equal(DS.channelOf('Direct Retainer'), 'other');
});

test('dash Qualification: every category (even 0) in the tab order, Closed / Not Wanted only with leads; still open and closed', () => {
  const rows = [row({ id: '1', home: 'none' }), row({ id: '2', home: 'future' }), row({ id: '3', home: 'closed' }), row({ id: '4', home: 'future' })];
  const d = DS.dashOf({ rows, booked: [], range: R('2026-12-01', '2026-12-07') });
  assert.deepEqual(d.qual.map((x) => x.key), CW.ORDER.concat(['closed']));
  assert.deepEqual(d.qual.find((x) => x.key === 'future'), { key: 'future', n: 2, ids: ['2', '4'], open: 2, closed: 0 });
  assert.deepEqual(d.qual.find((x) => x.key === 'closed'), { key: 'closed', n: 1, ids: ['3'], open: 0, closed: 1 });
  assert.equal(d.qual.find((x) => x.key === 'urgent-ready').n, 0);
  assert.equal(d.qual.reduce((n, x) => n + x.n, 0), d.tiles.newLeads.n);
});

test('dash report tables: Services and Team — leads, urgent, need review, overdue (open only), booked or consulted from the strip rule; empty last', () => {
  const rows = [
    row({ id: '1', service: 'Study', owner: 'Melanie', home: 'urgent-ready', overdue: true }),
    row({ id: '2', service: 'Study', owner: 'Melanie', home: 'none' }),
    row({ id: '3', service: '', owner: '', home: 'closed', overdue: true }),
    row({ id: '4', service: 'Visitor', owner: 'Arpit', home: 'future' }),
  ];
  const booked = [{ id: '9', day: '2026-12-03', kind: 'c', onList: false, service: 'Work', owner: 'Arpit' }, { id: '1', day: '2026-12-03', kind: 'b', onList: true, service: 'Study', owner: 'Melanie' }];
  const d = DS.dashOf({ rows, booked, range: R('2026-12-01', '2026-12-07') });
  assert.deepEqual(d.tables.services, [
    { key: 'Study', n: 2, urgent: 1, booked: 1 }, { key: 'Visitor', n: 1, urgent: 0, booked: 0 }, { key: '', n: 1, urgent: 0, booked: 0 }, { key: 'Work', n: 0, urgent: 0, booked: 1 },
  ]);
  assert.deepEqual(d.tables.team, [
    { key: 'Melanie', n: 2, review: 1, overdue: 1, booked: 1 }, { key: 'Arpit', n: 1, review: 0, overdue: 0, booked: 1 }, { key: '', n: 1, review: 0, overdue: 0, booked: 0 },
  ]);
  const u = DS.dashOf({ rows, booked: null, range: R('2026-12-01', '2026-12-07') });
  assert.equal(u.tables.services[0].booked, null, 'not counted while the notes record is read');
});

test('dash answer: from the loaded list, board copy and notes record only (0 Monday calls); nothing personal in it', async () => {
  const D = require('../src/services/leadsPortalData');
  const snap = require('../src/services/leadSnapshot');
  const notes = require('../src/services/consultNotesIndex');
  const keep = { la: D.listAnswer, cj: snap.copyForJobs, tf: notes.timesFor };
  let lists = 0;
  D.listAnswer = async () => { lists++; return { at: 1, r3: false, offList: { known: true, since: '2026-11-10', rows: [] }, leads: [row({ id: '1', createdDay: '2026-12-02', name: 'Asha Patel' }), row({ id: '2', createdDay: '2026-08-01' })] }; };
  snap.copyForJobs = () => ({ at: 1, leads: [{ id: '5', fullName: 'Ben Test-free', createdAt: '2026-12-03T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-12-10 10:00', email: 'x@y.z' }] });
  notes.timesFor = () => null;
  try {
    const a = await DS.dashAnswer({ p: 'month' }, { now: Date.parse('2026-12-21T17:00:00Z') });
    assert.equal(lists, 1);
    assert.equal(a.today, '2026-12-21');
    assert.equal(a.range.from, '2026-12-01');
    assert.equal(a.tiles.newLeads.n, 1); assert.equal(a.tiles.booked.n, 1); assert.deepEqual(a.tiles.rate, { pct: 50, num: 1, den: 2 });
    const all = await DS.dashAnswer({ p: 'all' }, { now: Date.parse('2026-12-21T17:00:00Z') });
    assert.equal(all.range.from, '2026-08-01', 'All time starts at the first arrival');
    const text = JSON.stringify(a);
    for (const bad of ['Asha', 'Ben', 'x@y.z', 'fullName', 'email']) assert.ok(!text.includes(bad), bad);
  } finally { D.listAnswer = keep.la; snap.copyForJobs = keep.cj; notes.timesFor = keep.tf; }
});

// ── the route ──

function serve(gate, dash) {
  const express = require('express');
  const a = express();
  a.use('/api/leads-portal', require('../src/routes/leadsPortalRoutes').router({ gate, staff: () => ({ email: 'm@example.com', name: 'M' }), dash }));
  a.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return new Promise((res) => { const s = http.createServer(a); s.listen(0, '127.0.0.1', () => res(s)); });
}
test('GET /api/leads-portal/dash: the query is checked; the answer is no-store; switch off = an unknown address', async () => {
  const seen = [];
  const dash = { queryOk: DS.queryOk, dashAnswer: async (q) => { seen.push(q); return { v: 1, ok: true }; } };
  const on = { mode: () => 'preview', ready: () => true, apiAllowed: () => true };
  const s = await serve(on, dash);
  try {
    const base = `http://127.0.0.1:${s.address().port}/api/leads-portal/dash`;
    let r = await fetch(base + '?p=custom&start=2026-12-01&end=2026-12-07&junk=1');
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(seen.pop(), { p: 'custom', start: '2026-12-01', end: '2026-12-07' });
    r = await fetch(base + '?p=forever'); assert.equal(r.status, 400);
    r = await fetch(base + '?start=1%2F2'); assert.equal(r.status, 400);
    assert.equal(seen.length, 0);
  } finally { s.close(); }
  const s2 = await serve({ mode: () => 'off', ready: () => true, apiAllowed: () => true }, dash);
  try {
    const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/leads-portal/dash`);
    assert.equal(r.status, 404);
  } finally { s2.close(); }
  const s3 = await serve({ mode: () => 'preview', ready: () => true, apiAllowed: () => false }, dash);
  try {
    const r = await fetch(`http://127.0.0.1:${s3.address().port}/api/leads-portal/dash`);
    assert.equal(r.status, 404, 'a person not allowed: as an unknown address');
  } finally { s3.close(); }
});

// ── the view ──

function sample() {
  const rows = [
    row({ id: '1', createdDay: '2026-12-02', home: 'none', source: 'Instagram', service: 'Study', owner: 'Melanie' }),
    row({ id: '2', createdDay: '2026-12-03', home: 'urgent-ready', source: 'Client Referral', service: 'Study, Work', owner: 'Melanie' }),
    row({ id: '3', createdDay: '2026-12-04', home: 'closed', phase: 'expired', source: '' }),
  ];
  return { ...DS.dashOf({ rows, booked: [{ id: '9', day: '2026-12-03', kind: 'c', onList: false, service: 'Study', owner: '' }], range: R('2026-12-01', '2026-12-07'), r3: false }), today: '2026-12-21' };
}
function lpdCtx(extra) {
  const ctx = { Date, JSON, Object, Array, String, Number, Math, RegExp, encodeURIComponent, ...extra };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: {} }), ctx);
  vm.runInContext(DUI.buildLpdScript(), ctx);
  return ctx;
}

test('dash view pure: report tables (demo columns, % of leads, — when not counted), CSV quoting and the formula guard, labels', () => {
  const ctx = lpdCtx();
  ctx.__d = sample();
  const T = JSON.parse(vm.runInContext('JSON.stringify(lpdTables(__d, LPX.W, LPX.CAT))', ctx));
  assert.deepEqual(Object.keys(T), ['stages', 'qual', 'services', 'team', 'sources'], 'the demo\'s Lead sources table (exact-demo step 3)');
  assert.deepEqual(T.stages.head, ['Stage', 'Leads', '% of leads', 'Overdue next action']);
  assert.deepEqual(T.stages.rows[0], ['New', 2, '100%', 0]);
  assert.deepEqual(T.stages.rows.at(-2), ['Booked', '1', '—', '—']);
  assert.deepEqual(T.stages.rows.at(-1), ['Consulted', '1', '—', '—']);
  assert.deepEqual(T.qual.rows.find((r) => r[0] === 'Closed'), ['Closed', 1, '33%', 0, 1]);
  assert.deepEqual(T.services.rows[0], ['Study', 1, '33%', 0, '1']);
  assert.deepEqual(T.services.rows.find((r) => r[0] === 'Not set'), ['Not set', 1, '33%', 0, '0']);
  assert.deepEqual(T.team.rows[0], ['Melanie', 2, 1, 0, '0']);
  assert.deepEqual(T.team.rows[1], ['No owner', 1, 0, 0, '1']);
  const csv = vm.runInContext('lpdCsv([["Service","Leads"],["Study, Work",2],["say \\"hi\\"",1],["=SUM(A1)",0],["-5",1],["-1+cmd",1]])', ctx);
  assert.equal(csv, 'Service,Leads\r\n"Study, Work",2\r\n"say ""hi""",1\r\n\'=SUM(A1),0\r\n-5,1\r\n\'-1+cmd,1');
  assert.equal(vm.runInContext("lpdBucketLabel('2026-12-03', 'day', false)", ctx), '3 Dec');
  assert.equal(vm.runInContext("lpdBucketLabel('2026-01-01', 'month', false)", ctx), 'Jan');
  assert.equal(vm.runInContext("lpdBucketLabel('2026-01-01', 'month', true)", ctx), 'Jan 2026');
  assert.equal(vm.runInContext("lpdRangeName({ p: 'last3' }, LPX.W)", ctx), 'Last 3 months');
  assert.equal(vm.runInContext("lpdRangeName({ p: 'pick', month: '2026-11' }, LPX.W)", ctx), 'November 2026');
  assert.equal(vm.runInContext("lpdRangeName({ p: 'custom' }, LPX.W)", ctx), 'Custom range');
  assert.equal(vm.runInContext('lpdPct(1, 0)', ctx), '—');
  const full = JSON.parse(vm.runInContext('JSON.stringify(lpdFullRows(__d, LPX.W, LPX.CAT))', ctx));
  assert.deepEqual(full.slice(0, 3), [['TDOT Immigration lead report'], ['Dates', '1 Dec 2026 – 7 Dec 2026'], ['Leads received', 3]]);
  for (const t of ['Current stage', 'Qualification', 'Services requested', 'Team workload']) assert.ok(full.some((r) => r.length === 1 && r[0] === t), t);
  assert.ok(!full.some((r) => /Webinar pipeline/.test(r.join(' '))), 'the webinar table is left out');
  assert.ok(full.some((r) => r.length === 1 && r[0] === 'Lead sources'), 'the Lead sources table is in the full report (exact-demo step 3)');
});

test('dash view inline-script rules: no backtick, dollar-brace or backslash; no storage, width read or listener; no sentence outside the words file', () => {
  for (const f of DUI.LPD_FUNCTIONS) {
    const t = f.toString();
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'addListener', 'innerWidth', 'max-width', 'matchMedia', 'localStorage', 'sessionStorage']) assert.ok(!t.includes(bad), f.name + ' has ' + bad);
    assert.ok(!/'[A-Z][a-z]+ [a-z]+/.test(t), f.name + ' has a sentence outside the words file');
    if (f.name !== 'lpdLoad') assert.ok(!t.includes('fetch('), f.name + ' fetches');
  }
  // the demo's own dashboard breakpoints (app.css:387-389): tiles 3 a row at 1240px, cards one a row at 1000px, phone at 860px
  assert.deepEqual(DUI.LPD_CSS.match(/@media \(max-width: ?[0-9]+px\)/g).map((m) => m.match(/[0-9]+/)[0]), ['1240', '1000', '860']);
  assert.ok(/@media \(max-width: ?1240px\) \{ \.lpd-kpis \{ grid-template-columns:repeat\(3,minmax\(0,1fr\)\); \} \}/.test(DUI.LPD_CSS), '1240: three tiles a row');
  assert.ok(/@media \(max-width: ?1000px\) \{ \.lpd-grid \{ grid-template-columns:minmax\(0,1fr\); \} \}/.test(DUI.LPD_CSS), '1000: one card a row');
  const phone = DUI.LPD_CSS.split(/@media \(max-width: ?860px\)/)[1];
  assert.ok(phone.includes('.lpd-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }'), '860: two tiles a row');
  assert.ok(phone.includes('grid-template-columns:110px 1fr 30px 40px'), '860: the demo funnel columns');
});

test('dash words: the demo\'s own words verbatim; the three builder words approved (none wait in PENDING_APPROVAL); no banned word', () => {
  assert.equal(W.DB_VIEW, 'Dashboard');
  assert.equal(W.DB_LEDE, 'Lead counts, stages and reports for the dates you choose. Every number comes straight from the lead board and opens the matching leads.');
  assert.deepEqual({ ...W.DB_TILES }, { newLeads: 'New leads', review: 'Need review', urgent: 'Urgent', booked: 'Booked', consulted: 'Consulted', rate: 'Booking rate' });
  assert.equal(W.DB_SUB_URGENT, 'Urgent and Ready + Unclear');
  assert.equal(W.DB_STAGE_NOTE, 'Stage buttons open the list filtered by that stage for the same dates.', 'a stage opens the table, not the board (owner 12-21)');
  assert.ok([...W.PENDING_APPROVAL].every((k) => k.startsWith('DX_')), 'the dashboard words approved by the owner 2026-12-21; only exact-demo DX_ words wait');
  for (const k of ['DB_RATE_TIP', 'DB_COUNT_NOTE', 'DB_REPORT_HEAD']) assert.ok(typeof W[k] === 'string' && W[k], k);
  const all = JSON.stringify(Object.fromEntries(Object.entries(W).filter(([k]) => k.startsWith('DB_'))));
  for (const bad of ['credit', 'Webinar pipeline', 'Employee referral', 'Client referral', 'token', 'folder']) assert.ok(!all.toLowerCase().includes(bad.toLowerCase()), bad);
});

test('dash page: the Dashboard button beside Table / Board, the view box and its script; lpdStart after the others; every script parses', () => {
  const keep = process.env.LEADS_NEW_LOOK;
  process.env.LEADS_NEW_LOOK = 'preview';
  try {
    const html = require('../src/routes/leadsPortalPage').buildLeadsPortalHTML();
    for (const good of ['id="lpd-btn"', '>Dashboard</button></span>', 'id="lpd"', 'id="lpd-body"', 'id="lpd-full"', 'id="lpx-listview"', 'function lpdStart', 'lpkStart(); lpxStart(); lpbStart(); lpdStart();', '/api/leads-portal/dash?']) assert.ok(html.includes(good), good);
    for (const src of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])) assert.doesNotThrow(() => new vm.Script(src));
  } finally { if (keep === undefined) delete process.env.LEADS_NEW_LOOK; else process.env.LEADS_NEW_LOOK = keep; }
});

// ── the view in a stub browser: load, render, click a number, the drill-down in the table ──

function world() {
  const els = {};
  const el = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', value: '', checked: false, style: { display: '' }, className: '', attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
    querySelectorAll(sel) { return doc.querySelectorAll(sel, this); } });
  const doc = {
    getElementById: el,
    querySelectorAll(sel, root) {
      const attr = (sel.match(/^\[([a-z-]+)\]$/) || [])[1];
      if (!attr) return [];
      const html = (root || els['lpd-body'] || { innerHTML: '' }).innerHTML;
      const out = [], re = new RegExp(attr + '="([^"]*)"', 'g'); let m;
      while ((m = re.exec(html))) { const n = el('n' + Math.random()); n.attrs[attr] = m[1]; n.tagName = 'BUTTON'; out.push(n); }
      return out;
    },
    createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} },
  };
  const calls = [];
  const answer = sample();
  const ctx = lpdCtx({
    document: doc, window: { TDOT_DEL_SVG: '', scrollTo() {}, print() {}, addEventListener() {} },
    sessionStorage: { getItem: () => null, setItem() {} }, localStorage: { getItem: () => null, setItem() {} },
    getKey: () => 'k', setTimeout: (f) => f(), clearTimeout() {},
    fetch: (u) => { calls.push(u); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer) }); },
  });
  ctx.LPX.data = { today: '2026-12-21', r3: false, close: true, me: { signedIn: true, rosterName: 'Melanie', onRoster: true }, offList: { known: true, since: '2026-11-10', rows: [] },
    leads: [row({ id: '1', createdDay: '2026-12-02' }), row({ id: '2', createdDay: '2026-12-03', home: 'urgent-ready' }), row({ id: '3', createdDay: '2026-12-04', home: 'closed' }), row({ id: '4', createdDay: '2025-01-04' })] };
  ctx.LPX.st = { tab: 'my', f: { category: 'future', stage: '', source: '', owner: '', service: '' }, group: '', sort: { key: 'received', dir: -1 }, page: 1, cols: ['lead'] };
  ctx.LPX.range = { p: 'month', month: '', start: '', end: '' };
  ctx.LPX.ticks = {}; ctx.LPX.contacts = {}; ctx.LPX.q = 'zz'; ctx.LPX.qIds = [];
  // the board's own pieces (lpkSetMode) and the table draw are stubbed: this test is about the dashboard
  let mode = null, renders = 0;
  ctx.lpkSetMode = (on, quiet) => { mode = [on, quiet]; };
  ctx.lpxRender = () => { renders++; };
  return { ctx, els, calls, mode: () => mode, renders: () => renders };
}

test('dash flow: Dashboard opens on Last 3 months and draws the demo blocks; a number opens the table on exactly those leads', async () => {
  const w = world();
  vm.runInContext('lpdStart()', w.ctx);
  w.els['lpd-btn'].onclick();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.calls[0], '/api/leads-portal/dash?p=last3');
  assert.equal(w.els['lpx-listview'].style.display, 'none'); assert.equal(w.els.lpd.style.display, '');
  assert.equal(w.els['lpx-export'].style.display, 'none');
  assert.equal(w.els['lpd-btn'].attrs['aria-pressed'], 'true'); assert.equal(w.els['lpk-table'].attrs['aria-pressed'], 'false');
  const h = w.els['lpd-body'].innerHTML;
  for (const t of ['New leads', 'Need review', 'Urgent', 'Booked', 'Consulted', 'Booking rate', 'Leads over time', 'Current stage', 'Where leads came from', 'Qualification', 'Detailed reports', 'Show as data table', W.DB_COUNT_NOTE, 'leads received']) assert.ok(h.includes(t), t);
  assert.ok(h.includes('href="/admin/consultations?from=leads&list=booked"'), 'Booked opens the Consultations page');
  assert.ok(h.includes('href="/admin/consultations?from=leads&list=consulted"'));
  assert.ok(!/Webinar pipeline|Employee referral|Client referral/.test(h), 'left out (owner 12-21)');
  // the New leads tile is a drill key with exactly its ids
  const key = (h.match(/data-lpdgo="(k[0-9]+)"[^>]*aria-label="New leads/) || [])[1];
  assert.ok(key);
  vm.runInContext('lpdGo(' + JSON.stringify(key) + ')', w.ctx);
  const drill = w.ctx.LPX.drill;
  assert.deepEqual([...drill.ids], ['1', '2', '3']);
  assert.equal(drill.label, 'New leads · Last 3 months');
  assert.deepEqual(w.mode(), [false, true], 'the table, the remembered choice untouched');
  assert.equal(w.els['lpx-listview'].style.display, ''); assert.equal(w.els.lpd.style.display, 'none');
  assert.equal(w.ctx.LPX.st.tab, 'all'); assert.equal(w.ctx.LPX.st.f.category, ''); assert.equal(w.ctx.LPX.q, '');
  assert.equal(w.renders(), 1);
  // the table shows exactly those leads, whatever the date bar (This month) or the tab
  const shown = vm.runInContext('lpxShown().map(function (r) { return r.id; })', w.ctx);
  assert.deepEqual([...shown].sort(), ['1', '2', '3']);
  // a tab choice ends the drill-down
  vm.runInContext("lpxSetTab('all')", w.ctx);
  assert.equal(w.ctx.LPX.drill, null);
  // a Current stage button opens the same table (the list), not the board, on that stage's leads (owner 12-21)
  const st = (h.match(/<li><button type="button" class="st-[^"]+" data-lpdgo="(k[0-9]+)"/) || [])[1];
  assert.ok(st, 'a stage button is a drill key');
  w.ctx.lpkSetMode(true, true);   // as if the board were showing before the dashboard
  const r0 = w.renders();
  vm.runInContext('lpdGo(' + JSON.stringify(st) + ')', w.ctx);
  assert.ok(w.ctx.LPX.drill, 'the stage drill-down is set');
  assert.deepEqual(w.mode(), [false, true], 'a stage opens the table (the list), never the board');
  assert.equal(w.renders(), r0 + 1);
  assert.equal(w.els['lpx-listview'].style.display, '');
  assert.ok(h.includes(W.DB_STAGE_NOTE));
});

test('dash flow: the drill-down chip reads as the demo\'s and its × removes only it; Clear filters removes it too', () => {
  const w = world();
  vm.runInContext('lpdStart()', w.ctx);
  w.ctx.LPX.drill = { ids: ['2'], set: { 2: true }, label: 'Urgent · Last 3 months' };
  w.ctx.LPX.st.f.category = '';
  vm.runInContext('lpxFilters()', w.ctx);
  assert.ok(w.els['lpx-chips'].innerHTML.includes('Drill-down: Urgent · Last 3 months (1)'));
  assert.ok(w.els['lpx-chips'].innerHTML.includes('aria-label="Remove drill-down filter"'));
  w.els['lpx-search'] = w.els['lpx-search'] || { value: '' };
  for (const id of ['lpx-month', 'lpx-start', 'lpx-end']) w.els[id] = w.els[id] || { value: '' };
  vm.runInContext('lpxClear()', w.ctx);
  assert.equal(w.ctx.LPX.drill, null);
});
