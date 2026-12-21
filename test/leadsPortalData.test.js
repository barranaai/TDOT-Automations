'use strict';
/**
 * The new Leads page (LEADS_NEW_LOOK) step 1c: the list answer and the router; step 2d: the export.
 * Offline: a made-up board (test/helpers/leadListBoard.js), a fixed clock, 0 Monday calls. The router runs in a real
 * Express app on 127.0.0.1.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const LB = require('./helpers/leadListBoard');
const D = require('../src/services/leadsPortalData');

const snap = require('../src/services/leadSnapshot');
const portal = require('../src/services/consultantPortalService');
const LS = require('../src/services/leadStatusService');
const notes = require('../src/services/consultNotesIndex');
const mondayApi = require('../src/services/mondayApi');

const SECRET_TEXT = 'call 416-555-0199 or secret@mail.com';
function boardWithContacts() {
  const list = LB.board().map((l) => ({ ...l }));
  list.push({ ...list[0], id: '601', fullName: 'Booked Since', bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00', createdAt: '2026-11-01T15:00:00Z' });
  list.push({ ...list[0], id: '602', fullName: 'Consulted Outcome', bookingStatus: 'Booked', bookedSlot: '2026-11-21 10:00', outcome: 'Retain', outcomeChangedAt: '2026-11-22T15:00:00Z', createdAt: '2026-11-02T15:00:00Z' });
  list.push({ ...list[0], id: '603', fullName: 'Old Booking', bookingStatus: 'Booked', bookedSlot: '2026-11-01 10:00' });
  list.push({ ...list[0], id: '604', fullName: 'Cancelled One', bookingStatus: 'Cancelled', bookedSlot: '2026-11-25 10:00' });
  list.push({ ...list[0], id: '605', fullName: 'Noted', bookingStatus: 'Booked', bookedSlot: '2026-11-26 10:00', createdAt: '2026-11-03T15:00:00Z' });
  list.push({ ...list[0], id: '606', fullName: 'Hand Booked', bookingStatus: 'Not Yet', bookedSlot: '2026-11-27 10:00' });
  list.push({ ...list[0], id: '607', fullName: 'First Saved', leadPlan: LB.planCell({ f: { by: 'Melanie', at: '2026-12-06T15:00:00Z' }, u: { val: 'standard' } }) });
  list.push({ ...list[0], id: '701', fullName: 'Test Client Person' });
  for (const l of list) {
    Object.defineProperty(l, snap.CONTACT, { value: { email: l.id === '501' || l.id === '502' ? 'Same@Mail.com' : `p${l.id}@mail.com`, phone: '', clientId: '' }, enumerable: false });
    l.caseAccessToken = 'TOKEN-SECRET'; l.oneDriveFolderId = 'FOLDER-SECRET'; l.clientAccountId = 'ACCOUNT-SECRET';
  }
  return list;
}

async function withWorld(env, fn) {
  const list = boardWithContacts();
  return LB.withEnv({ LEAD_QUALIFY: 'on', LEADS_GLANCE: null, LEAD_CLOSE: null, LEADS_NEW_LOOK: 'preview', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com', ...env }, async () => {
    const keep = { leads: snap.leads, copy: snap.copyForJobs, cs: LS.copyState, act: LS.activityFor, now: Date.now, q: mondayApi.query, known: notes.known, times: notes.timesFor };
    let mondayCalls = 0;
    snap.leads = async () => list;
    snap.copyForJobs = () => ({ leads: list, at: LB.NOW - 60000, ageMs: 60000 });
    LS.copyState = () => ({ at: LB.NOW, needsFull: false, capped: false });
    const A = LB.acts();
    A['502'] = { ...(A['503'] || {}), invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: { label: 'Remark: ' + SECRET_TEXT.slice(0, 20), by: 'Melanie', at: LB.NOW - 1000, text: SECRET_TEXT } };
    LS.activityFor = (id) => A[String(id)] || null;
    Date.now = () => LB.NOW;
    mondayApi.query = async () => { mondayCalls++; throw new Error('no Monday call'); };
    notes.known = () => true;
    notes.timesFor = (id) => (String(id) === '605' ? [Date.parse('2026-11-26T20:00:00Z'), Date.parse('2026-11-26T20:00:00Z')] : null);
    portal.invalidateLeadsQueue(); D._reset();
    try { return await fn({ list, calls: () => mondayCalls }); } finally {
      snap.leads = keep.leads; snap.copyForJobs = keep.copy; LS.copyState = keep.cs; LS.activityFor = keep.act; Date.now = keep.now; mondayApi.query = keep.q;
      notes.known = keep.known; notes.timesFor = keep.times; portal.invalidateLeadsQueue(); D._reset();
    }
  });
}

test('1c list answer: named keys only, copies, 0 Monday calls, the base rows untouched', () => withWorld({}, async ({ calls }) => {
  const base = await portal.getLeadsQueue();
  const before = JSON.stringify(base);
  const a = await D.listAnswer();
  assert.equal(calls(), 0);
  assert.equal(JSON.stringify(await portal.getLeadsQueue()), before, 'cached /api/leads rows unchanged');
  assert.equal(a.v, 1);
  assert.equal(a.today, '2026-12-07');
  const want = [...D.COPIED, 'status', 'planRev', 'test', 'followUpDay', 'nr24c', 'matchN', 'heldBy', 'heldWhy', 'bp', 'country', 'lastRemark', 'sugg', 'capture', 'webSince', 'webSent', 'webSlot', 'webPay'].sort();   // sugg / capture: codes (group 1a, 12-21); bp: yes/no booking-or-payment (12-20)
  for (const r of a.leads) for (const k of Object.keys(r)) assert.ok(want.includes(k), 'unexpected key ' + k);
  const text = JSON.stringify(a);
  for (const bad of ['TOKEN-SECRET', 'FOLDER-SECRET', 'ACCOUNT-SECRET', 'secret@mail.com', '416-555-0199', 'Same@Mail', 'SECRET CLOSE TEXT', 'detail']) assert.ok(!text.includes(bad), bad);
  const r502 = a.leads.find((r) => r.id === '502');
  assert.equal(r502.matchN, 1, 'shares an email with 501');
  assert.deepEqual(r502.lastRemark, { label: 'Remark', by: 'Melanie', at: LB.NOW - 1000 });
  for (const r of a.leads) {
    if (r.heldBy === 'review') assert.equal(r.home, 'urgent-unclear');
    if (r.home === 'closed' || r.home === 'not-wanted') assert.equal(r.heldBy, '');
  }
  assert.deepEqual(a.leads.find((r) => r.id === '508').heldWhy, ['ro']);
  assert.equal(a.leads.find((r) => r.id === '701').test, true);
}));

test('1c nr24c: open, readable cell, no first save, arrived on/after 1 Dec 2026', () => withWorld({}, async () => {
  const a = await D.listAnswer();
  const by = (id) => a.leads.find((r) => r.id === id);
  assert.equal(by('501').nr24c, true);
  assert.equal(by('607').nr24c, false, 'a first-save stamp');
  assert.equal(by('507').nr24c, false, 'unreadable cell');
  assert.equal(by('515').nr24c, false, 'arrived 20 Nov');
  assert.equal(by('512').nr24c, false, 'Not Wanted');
}));

test('1c offList: Booked / Consulted from 10 Nov, cancelled and older bookings left out', () => withWorld({}, async () => {
  const a = await D.listAnswer();
  assert.equal(a.offList.known, true);
  assert.equal(a.offList.since, '2026-11-10');
  const rows = a.offList.rows;
  assert.ok(rows.every((x) => Array.isArray(x) && x.length === 2 && /^(b|c)$/.test(x[1])));
  // 601 booked (b), 602 Retain outcome (c), 605 notes (c), 606 hand-booked and still on the list (b), 522 (booked 9 Dec, b).
  // 603 booked before 10 Nov, 604 cancelled: left out.
  const c = rows.filter((x) => x[1] === 'c').length, b = rows.filter((x) => x[1] === 'b').length;
  assert.equal(c, 2);
  assert.equal(b, 3);
}));

test('1c offList: unknown notes record = no rows, known false', () => withWorld({}, async () => {
  notes.known = () => false;
  const a = await D.listAnswer();
  assert.deepEqual(a.offList.rows, []);
  assert.equal(a.offList.known, false);
}));

test('1c meOf: signed in only with an email; never the email; viewsKey 10 hex', () => {
  assert.deepEqual(D.meOf(null), { signedIn: false, name: '', rosterName: '', onRoster: false, canChange: false, bin: false, viewsKey: '' });
  const m = D.meOf({ name: 'Melanie X', email: 'mel@example.com' });
  assert.equal(m.signedIn, true);
  assert.match(m.viewsKey, /^[0-9a-f]{10}$/);
  assert.ok(!JSON.stringify(m).includes('mel@'));
  assert.equal(D.meOf({ name: 'Melanie', email: '' }).signedIn, false);
});

// ── the router through a real Express app ──
function serve(app) {
  return new Promise((res) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => res(s)); });
}
async function call(server, method, p, { cookie, body } = {}) {
  const port = server.address().port;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, headers: r.headers };
}
function app(staffGetter) {
  const express = require('express');
  const a = express();
  a.use(express.json());
  a.use(require('cookie-parser')());
  a.use('/api/leads-portal', require('../src/routes/leadsPortalRoutes').router({ staff: staffGetter }));
  return a;
}
const { createStaffToken, tryStaffAuth } = require('../src/middleware/staffAuth');
const cookieFor = (email) => 'tdot_staff=' + createStaffToken({ id: '1', name: 'Faran', email });

test('1c router: off / not ready / not listed = exactly an unknown path, for every address and method; the cookie is not read while off', async () => {
  const unknown = await (async () => { const s = await serve(app(() => null)); try { return await call(s, 'GET', '/api/nothing-here'); } finally { s.close(); } })();
  const cases = [
    [{ LEADS_NEW_LOOK: null }, () => { throw new Error('cookie read while off'); }],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: null }, () => { throw new Error('cookie read while not ready'); }],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, () => ({ name: 'X', email: 'x@example.com' })],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, () => null],
  ];
  for (const [env, getter] of cases) {
    await LB.withEnv(env, async () => {
      const s = await serve(app(getter));
      try {
        for (const [m, p] of [['GET', '/api/leads-portal'], ['POST', '/api/leads-portal/contacts'], ['POST', '/api/leads-portal/export'], ['OPTIONS', '/api/leads-portal']]) {
          const r = await call(s, m, p, m === 'POST' ? { body: { ids: ['501'] } } : {});
          assert.equal(r.status, 404, JSON.stringify(env) + m + p);
          if (m === 'GET') assert.equal(r.text.replace('/api/leads-portal', '/api/nothing-here'), unknown.text);
        }
      } finally { s.close(); }
    });
  }
});

test('1c router: GET answers for a listed viewer with no-store + Vary: Cookie; contacts 401 / 21 ids / off-list / ok', () => withWorld({}, async () => {
  const s = await serve(app(tryStaffAuth));
  const logs = [];
  const keepLog = console.log;
  try {
    const g = await call(s, 'GET', '/api/leads-portal', { cookie: cookieFor('Faran@example.com') });
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('cache-control'), 'private, no-store');
    assert.equal(g.headers.get('vary'), 'Cookie');
    const body = JSON.parse(g.text);
    assert.equal(body.me.signedIn, true);
    assert.ok(Array.isArray(body.roster));
    await LB.withEnv({ LEADS_NEW_LOOK: 'on' }, async () => {
      const noSign = await call(s, 'POST', '/api/leads-portal/contacts', { body: { ids: ['501'] } });
      assert.equal(noSign.status, 401);
      assert.deepEqual(JSON.parse(noSign.text), { error: 'Sign in with Monday to see email and phone', loginUrl: '/q/auth/monday' });
    });
    const many = await call(s, 'POST', '/api/leads-portal/contacts', { cookie: cookieFor('faran@example.com'), body: { ids: Array.from({ length: 21 }, (_, i) => String(501 + i)) } });
    assert.equal(many.status, 400);
    const off = await call(s, 'POST', '/api/leads-portal/contacts', { cookie: cookieFor('faran@example.com'), body: { ids: ['522'] } });
    assert.equal(off.status, 400, 'a booked lead is not on the Leads list');
    console.log = (m) => logs.push(String(m));
    const ok = await call(s, 'POST', '/api/leads-portal/contacts', { cookie: cookieFor('faran@example.com'), body: { ids: ['501'] } });
    console.log = keepLog;
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.text), { contacts: { 501: { email: 'Same@Mail.com', phone: '' } } });
    assert.ok(logs.some((l) => l === '[LeadsPortal] contacts: 1 leads by Faran'));
    assert.ok(!logs.join(' ').includes('Same@Mail'));
  } finally { console.log = keepLog; s.close(); }
}));

test('1c router: contacts 30 a minute per person, then 429', () => withWorld({}, async () => {
  const s = await serve(app(tryStaffAuth));
  const keepLog = console.log; console.log = () => {};
  try {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await call(s, 'POST', '/api/leads-portal/contacts', { cookie: cookieFor('faran@example.com'), body: { ids: ['501'] } })).status;
    assert.equal(last, 429);
  } finally { console.log = keepLog; s.close(); }
}));

test('2d export: 13 headings, cells 1-7 as today, off-list skipped, empty contacts without a Monday sign-in, 5,001 -> 413', () => withWorld({}, async ({ calls }) => {
  const E = require('../src/services/leadsPortalExport');
  const LE = require('../src/services/leadExport');
  assert.deepEqual(E.HEADERS, ['Lead Name', 'Email', 'Contact Number', 'Service', 'Source/Reference', 'Referred By', 'Current Status', 'Category', 'Stage', 'Owner', 'Next step', 'Due date', 'Received date']);
  const keepIo = { q: LE.io.queue, s: LE.io.snapshot };
  const rows = await E.buildRows(['502', '522', '999', '501'], { withContacts: true });
  const old = await LE.buildRows(['502', '522', '999', '501']);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.slice(0, 7)), old);
  assert.equal(rows[0][7], 'Urgent and Ready');
  const noContacts = await E.buildRows(['502'], { withContacts: false });
  assert.equal(noContacts[0][1], ''); assert.equal(noContacts[0][2], '');
  assert.equal(calls(), 0);
  LE.io.queue = keepIo.q; LE.io.snapshot = keepIo.s;
  const s = await serve(app(tryStaffAuth));
  try {
    const big = await call(s, 'POST', '/api/leads-portal/export', { cookie: cookieFor('faran@example.com'), body: { ids: Array.from({ length: 5001 }, (_, i) => String(i + 1)) } });
    assert.equal(big.status, 413);
    assert.match(JSON.parse(big.text).error, /5000 at most/);
  } finally { s.close(); }
}));

// ---- fixer checks (12-19 review) ----
test('offListOf: the late Booked/Consulted rules', () => {
  const D = require('../src/services/leadsPortalData');
  const base = { createdAt: '2026-11-01T15:00:00Z' };
  const rows = [
    { ...base, id: 'w', bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00', outcome: 'Webinar', outcomeChangedAt: '2026-11-20T15:00:00Z' },
    { ...base, id: 'early', bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00', outcome: 'Retain', outcomeChangedAt: '2026-11-09T15:00:00Z' },
    { ...base, id: 'nw', bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00', outcome: 'Not Wanted' },
    { ...base, id: 'hand', bookingStatus: 'Not Yet', bookedSlot: '2026-11-27 10:00' },
    { ...base, id: 'handc', bookingStatus: 'Cancelled', bookedSlot: '2026-11-27 10:00' },
    { ...base, id: 'handclosed', bookingStatus: 'Not Yet', bookedSlot: '2026-11-27 10:00' },
    { ...base, id: 'prenote', bookingStatus: 'Booked', bookedSlot: '2026-11-25 10:00' },
    { ...base, id: 'ocOnly', bookingStatus: '', bookedSlot: '', outcome: 'Follow-Up', outcomeChangedAt: '2026-11-15T15:00:00Z' },
    { ...base, id: 'ocOld', bookingStatus: 'Booked', bookedSlot: '2026-11-01 10:00', outcome: 'Newsletter', outcomeChangedAt: '2026-11-12T15:00:00Z' },
  ];
  const on = new Set(['hand', 'handc', 'handclosed']);
  const got = new Map();
  const out = [];
  for (const l of rows) {
    const r = D.offListOf([l], on, { isTest: () => false, countsAsLead: () => true, closedIds: new Set(['handclosed']),
      notesTimes: (id) => (id === 'prenote' ? [0, Date.parse('2026-11-20T15:00:00Z')] : null), torontoDay: (x) => String(x).slice(0, 10) });
    out.push(...r); got.set(l.id, r.length ? r[0][1] : null);
  }
  assert.equal(got.get('w'), 'b', 'Webinar is not a consult outcome');
  assert.equal(got.get('early'), 'b', 'Outcome before 10 Nov does not count');
  assert.equal(got.get('nw'), null, 'Not Wanted left out');
  assert.equal(got.get('hand'), 'b', 'hand-booked on-list lead counts');
  assert.equal(got.get('handc'), null, 'hand-booked Cancelled left out');
  assert.equal(got.get('handclosed'), null, 'closed on-list lead left out');
  assert.equal(got.get('prenote'), 'b', 'notes before the consult day do not count');
  assert.equal(got.get('ocOnly'), 'c', 'Outcome on/after 10 Nov counts with no consultation date');
  assert.equal(got.get('ocOld'), 'c', 'Outcome on/after 10 Nov counts with an earlier consultation date');
});

test('words waiting for approval are listed (cannot ship unnoticed) — step 3 approved 2026-12-20; the dashboard\'s builder words approved 2026-12-21', () => {
  const W = require('../config/leadsPortalWords');
  // exact-demo round (12-21): the builder-written DX_ words wait for the owner; nothing else does
  // group 1a (12-21): its builder-written words wait for the owner
  assert.deepEqual([...W.PENDING_APPROVAL], ['DX_ENQUIRIES_TIP', 'DX_MKT_NEWSLETTER', 'DX_CAPTURE', 'DX_CAPTURE_TIP', 'DX_SUGG_TIP', 'DX_MKT_TIP',
    'DX_QH_NOTE', 'DX_QH', 'DX_STOP', 'DX_STOP_LINK', 'DX_TL_INTRO', 'DX_TL', 'DX_NOTES_IN_TL_A', 'DX_NOTES_IN_TL_B', 'DX_COMMS_INTRO', 'DX_COMMS_HEAD', 'DX_COMMS_OUT',
    'DX_COMMS_WEBINAR', 'DX_COMMS_RETAINER', 'DX_COMMS_CASE', 'DX_COMMS_NOCASE', 'DX_DESC', 'DX_CAL', 'DX_WEB', 'DX_NUR', 'DX_MKT_NOTWANTED', 'DX_ROW_OPEN']);   // group 1a (6) + group 1b (15) + group 1c (1) + group 2a (1)
  assert.ok(Object.isFrozen(W.PENDING_APPROVAL));
  for (const k of ['BK_OWNER', 'BK_START', 'BK_TOO_MANY', 'BK_RESTART_CLOSED', 'BD_TABLE', 'BD_BOARD', 'BD_STAGE_NOTE', 'DB_RATE_TIP', 'DB_COUNT_NOTE', 'DB_REPORT_HEAD']) assert.ok(typeof W[k] === 'string' && W[k], k + ' is a real key');
});

test('grouping: empty group last, priority High > Medium > Low', () => {
  const U = require('../src/routes/leadsPortalUi');
  const rows = [{ priority: 'Low' }, { priority: '' }, { priority: 'High' }, { priority: 'Medium' }];
  const g = U.lpxGroup(rows, 'priority', (by, k) => k || 'Not set');
  assert.deepEqual(g.map((x) => x.key), ['High', 'Medium', 'Low', '']);
  const g2 = U.lpxGroup([{ owner: '' }, { owner: 'Zed' }, { owner: 'Amy' }], 'owner', (by, k) => k || 'No owner');
  assert.deepEqual(g2.map((x) => x.key), ['Amy', 'Zed', '']);
  const s = U.lpxSort([{ priority: 'Low', id: 1 }, { priority: 'High', id: 2 }, { priority: 'Medium', id: 3 }], 'priority', 1);
  assert.deepEqual(s.map((r) => r.priority), ['High', 'Medium', 'Low']);
});
