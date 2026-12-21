'use strict';
/**
 * Group 2a (owner 12-21 'approve all ★'): the new Leads page's read-only Calendar view (demo pages-dash.js renderCalendar).
 * Offline (test/helpers/noNetwork.js): pure functions, the route on 127.0.0.1, a fake DOM-free render check and the
 * whole page's scripts under vm.Script + node --check.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const W0 = require('../config/leadsPortalWords');
const SUI = require('../src/routes/leadsPortalSideUi');
const CUI = require('../src/routes/leadsPortalCalUi');
const UI = require('../src/routes/leadsPortalUi');
const CS = require('../src/services/leadsPortalCal');

const W = SUI.demoWords(W0);
const fn = (list, name) => { const f = list.find((x) => x.name === name); assert.ok(f, name); return String(f); };
const withEnv = (env, f) => { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; } try { return f(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } };

function browserCtx() {
  const ctx = { LPC_C: CUI.LPC_C, LPC_STATES: CUI.LPC_STATES };
  vm.createContext(ctx);
  vm.runInContext([fn(UI.PURE.concat(UI.RUNTIME), 'lpxEsc'), 'var LPX_MONTHS=' + JSON.stringify(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']) + ', LPX_MONTHS_LONG=' + JSON.stringify(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']) + ';',
    'function lpxIsDay(d){return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(d||""));}',
    'function lpxDayWords(d) { if (!lpxIsDay(d)) return ""; return Number(d.slice(8, 10)) + " " + LPX_MONTHS[Number(d.slice(5, 7)) - 1] + " " + d.slice(0, 4); }',
    'function lpxMonthWords(m) { return LPX_MONTHS_LONG[Number(m.slice(5, 7)) - 1] + " " + m.slice(0, 4); }',
  ].concat(CUI.PURE.map(String)).join('\n'), ctx);
  return ctx;
}

const L = (o) => ({ id: 1, fullName: 'Asha', bookingStatus: 'Booked', bookedSlot: '2026-12-22 10:30', assignedConsultant: 'Shafoli Kapur', meetingType: 'Virtual', ...o });

test('slots and states: Toronto day + time, Booked / Slot held / held / Cancelled, Abandoned and tests left out', () => {
  assert.deepEqual(CS.slotOf('2026-12-22 10:30'), { day: '2026-12-22', time: '10:30' });
  assert.deepEqual(CS.slotOf('2026-12-22'), { day: '2026-12-22', time: '' });
  assert.deepEqual(CS.slotOf('2026-12-23T01:30:00Z'), { day: '2026-12-22', time: '20:30' }, 'a UTC instant shown on its Toronto day');
  assert.equal(CS.slotOf('soon'), null);
  assert.equal(CS.stateOf({ bookingStatus: 'Booked' }), 'booked');
  assert.equal(CS.stateOf({ bookingStatus: 'Not Yet' }), '', 'a leftover slot with Not Yet is not a booking');
  assert.equal(CS.stateOf({ bookingStatus: '' }), '');
  // review fixes: an expired hold is dropped; a past Booked slot with no held date is 'past' (grey), not a live booking
  const now = { ms: Date.parse('2026-12-21T15:00:00Z'), wall: '2026-12-21 10:00' };
  assert.equal(CS.stateOf({ bookingStatus: 'Slot Held', slotHeldUntil: '2026-12-21T14:00:00Z' }, now), '');
  assert.equal(CS.stateOf({ bookingStatus: 'Slot Held', slotHeldUntil: '2026-12-21T16:00:00Z' }, now), 'held');
  assert.equal(CS.stateOf({ bookingStatus: 'Slot Held' }, now), '', 'no hold time = not live');
  assert.equal(CS.stateOf({ bookingStatus: 'Booked', bookedSlot: '2026-12-20 11:00' }, now), 'past');
  assert.equal(CS.stateOf({ bookingStatus: 'Booked', bookedSlot: '2026-12-21 09:30' }, now), 'past');
  assert.equal(CS.stateOf({ bookingStatus: 'Booked', bookedSlot: '2026-12-21 11:30' }, now), 'booked');
  assert.equal(CS.stateOf({ bookingStatus: 'Booked', bookedSlot: '2026-12-20 11:00', consultationHeld: '2026-12-20' }, now), 'done');
  assert.equal(CS.stateOf({ bookingStatus: 'Slot Held' }), 'held');
  assert.equal(CS.stateOf({ bookingStatus: 'Booked', consultationHeld: '2026-12-01' }), 'done');
  assert.equal(CS.stateOf({ bookingStatus: 'Cancelled', consultationHeld: 'x' }), 'cancelled');
  assert.equal(CS.stateOf({ bookingStatus: 'Abandoned' }), '');
  const evs = CS.eventsOf([
    L({ id: 1 }), L({ id: 2, bookedSlot: '', fullName: 'NoSlot' }), L({ id: 3, bookingStatus: 'Abandoned' }), L({ id: 4, fullName: 'Test T' }),
    L({ id: 5, bookedSlot: '2026-12-22 09:00', meetingType: 'Zoom??', fullName: 'Ben' }), L({ id: 6, bookedSlot: 'junk' }),
  ], { isTest: (l) => l.fullName === 'Test T', onList: new Set(['5']) });
  assert.deepEqual(evs.map((x) => x.id), ['5', '1'], 'sorted by time; empty, abandoned, test and unreadable slots left out');
  assert.equal(evs[0].type, '', 'an unknown meeting type is not passed on');
  assert.equal(evs[0].list, true); assert.equal(evs[1].list, false);
  assert.deepEqual(Object.keys(evs[1]).sort(), ['consultant', 'day', 'id', 'list', 'name', 'state', 'time', 'type']);
});

test('calOf: the window, the filter lists and "Next appointments" (from now on, not cancelled, at most 8); nothing secret', () => {
  const all = [L({ id: 1, bookedSlot: '2026-12-21 09:00' }), L({ id: 2, bookedSlot: '2026-12-21 15:00' }), L({ id: 3, bookedSlot: '2027-01-05 11:00', bookingStatus: 'Cancelled' }),
    L({ id: 4, bookedSlot: '2026-12-30', assignedConsultant: 'Zed', meetingLink: 'https://x.example/join', squareBookingId: 'SQ1', retainerFee: '999', email: 'a@b.c' })];
  const a = CS.calOf({ all, isTest: () => false, onList: new Set(), from: '2026-12-01', to: '2026-12-31', today: { day: '2026-12-21', wall: '2026-12-21 12:00' }, consultants: ['Shafoli Kapur', 'Shermin'] });
  assert.deepEqual(a.events.map((x) => x.id), ['1', '2', '4']);
  assert.deepEqual(a.next.map((x) => x.id), ['2', '4'], 'past times and cancelled left out');
  assert.deepEqual(a.consultants, ['Shafoli Kapur', 'Shermin', 'Zed']);
  assert.deepEqual(a.types, ['In-person', 'Virtual', 'Phone Call']);
  const text = JSON.stringify(a);
  for (const bad of ['https://', 'SQ1', '999', 'a@b.c', 'meetingLink', 'token', 'folder']) assert.ok(!text.includes(bad), bad);
  assert.ok(CS.queryOk({ from: '2026-11-24', to: '2027-01-04' }));
  assert.ok(!CS.queryOk({ from: '2026-12-10', to: '2026-12-01' }));
  assert.ok(!CS.queryOk({ from: '2026-01-01', to: '2026-12-31' }), 'at most 62 days');
  assert.ok(!CS.queryOk({ from: '2026-12-01<', to: '2026-12-02' }));
});

test('calAnswer: from memory only (no copy yet = known false); on-list ids from the last list answer', () => {
  const snap = require('../src/services/leadSnapshot');
  const D = require('../src/services/leadsPortalData');
  const keep = { cj: snap.copyForJobs, la: D.lastAnswer, l: snap.leads, g: snap.getLeadSnapshot };
  snap.leads = snap.getLeadSnapshot = () => { throw new Error('no Monday read'); };
  try {
    snap.copyForJobs = () => null;
    assert.equal(CS.calAnswer({ from: '2026-12-01', to: '2026-12-31' }).known, false);
    snap.copyForJobs = () => ({ at: 5, leads: [L({ id: 7 }), L({ id: 8, bookedSlot: '2026-12-23 10:00' })] });
    D.lastAnswer = () => ({ leads: [{ id: 8 }] });
    const a = CS.calAnswer({ from: '2026-12-01', to: '2026-12-31' }, { now: Date.parse('2026-12-21T17:00:00Z') });
    assert.equal(a.known, true); assert.equal(a.today, '2026-12-21');
    assert.deepEqual(a.events.map((x) => [x.id, x.list]), [['7', false], ['8', true]]);
  } finally { snap.copyForJobs = keep.cj; D.lastAnswer = keep.la; snap.leads = keep.l; snap.getLeadSnapshot = keep.g; }
});

function serve(gate, cal) {
  const express = require('express');
  const a = express();
  a.use('/api/leads-portal', require('../src/routes/leadsPortalRoutes').router({ gate, staff: () => ({ email: 'm@example.com', name: 'M' }), cal }));
  a.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return new Promise((res) => { const s = http.createServer(a); s.listen(0, '127.0.0.1', () => res(s)); });
}
test('GET /api/leads-portal/cal: query checked, no-store; switch off or not allowed = an unknown address', async () => {
  const seen = [];
  const cal = { queryOk: CS.queryOk, calAnswer: (q) => { seen.push(q); return { known: true, events: [] }; } };
  const s = await serve({ mode: () => 'preview', ready: () => true, apiAllowed: () => true }, cal);
  try {
    const base = 'http://127.0.0.1:' + s.address().port + '/api/leads-portal/cal';
    let r = await fetch(base + '?from=2026-11-30&to=2027-01-10&x=1');
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(seen.pop(), { from: '2026-11-30', to: '2027-01-10' });
    r = await fetch(base + '?from=2026-01-01&to=2026-12-31'); assert.equal(r.status, 400);
    r = await fetch(base); assert.equal(r.status, 400);
  } finally { s.close(); }
  for (const gate of [{ mode: () => 'off', ready: () => true, apiAllowed: () => true }, { mode: () => 'preview', ready: () => true, apiAllowed: () => false }]) {
    const s2 = await serve(gate, cal);
    try { assert.equal((await fetch('http://127.0.0.1:' + s2.address().port + '/api/leads-portal/cal?from=2026-12-01&to=2026-12-02')).status, 404); } finally { s2.close(); }
  }
  assert.equal(seen.length, 0);
});

test('grid maths: weeks from Monday, 5 or 6 rows, Previous / Next by month or week', () => {
  const c = browserCtx();
  assert.equal(c.lpcWeekStart('2026-12-21'), '2026-12-21', 'a Monday');
  assert.equal(c.lpcWeekStart('2026-12-27'), '2026-12-21', 'a Sunday belongs to the week before');
  assert.equal(c.lpcAdd('2026-12-31', 1), '2027-01-01');
  const m = c.lpcGrid('month', '2026-12-21');
  assert.equal(m.days[0], '2026-11-30'); assert.equal(m.days.length, 35); assert.equal(m.title, 'December 2026');
  assert.equal(c.lpcGrid('month', '2026-03-10').days.length, 42, 'March 2026 needs six rows');
  const w = c.lpcGrid('week', '2026-12-24');
  assert.deepEqual([w.days[0], w.days[6], w.title], ['2026-12-21', '2026-12-27', '21 Dec 2026 – 27 Dec 2026']);
  assert.equal(c.lpcShift('month', '2026-12-21', 1), '2027-01-01');
  assert.equal(c.lpcShift('month', '2026-01-15', -1), '2025-12-01');
  assert.equal(c.lpcShift('week', '2026-12-21', -1), '2026-12-14');
  const evs = [{ type: 'Virtual', consultant: 'A' }, { type: '', consultant: 'B' }, { type: 'In-person', consultant: '' }];
  assert.equal(c.lpcFilter(evs, 'Virtual', '').length, 1);
  assert.equal(c.lpcFilter(evs, '', 'B').length, 1);
  assert.equal(c.lpcFilter(evs, '', '').length, 3);
});

test('a chip: time, name, consultant; escaped; on the list = a button for the side panel, else the lead page; cancelled struck', () => {
  const c = browserCtx();
  const on = c.lpcChip({ id: '5', name: '<b>Asha</b>', time: '10:30', consultant: 'Shafoli Kapur', type: 'Virtual', state: 'booked', list: true }, W);
  assert.ok(on.startsWith('<button') && on.includes('data-lpc-id="5"') && on.includes('&lt;b&gt;Asha') && !on.includes('<b>Asha'));
  assert.ok(on.includes('10:30') && on.includes('Shafoli Kapur') && on.includes('--c:#3b6fe0'));
  const off = c.lpcChip({ id: '9', name: 'Ben', time: '', consultant: '', type: '', state: 'cancelled', list: false }, W);
  assert.ok(off.startsWith('<a') && off.includes('href="/admin/consultation/9"') && off.includes(' cx') && off.includes(W0.DX_CAL.noTime));
});

test('menu: Calendar opens the in-page view; header, current item; the view hides the list and the Dashboard', () => {
  assert.equal(SUI.lpsCurrent(true, null, 'all', true), 'calendar');
  assert.equal(SUI.lpsCurrent(true, null, 'all'), 'dashboard');
  assert.deepEqual(SUI.lpsHead('calendar', W), { title: 'Calendar', lede: W0.DX_DESC.calendar });
  const go = fn(SUI.LPS_FUNCTIONS, 'lpsGo');
  assert.ok(go.includes("if (k === 'calendar') { lpcSet(true); lpsDraw(); return; }") && go.includes('if (LPX.cal && LPX.cal.on) lpcSet(false);'));
  assert.ok(!fn(SUI.LPS_FUNCTIONS, 'lpsStart').includes("'calendar') return"), 'no longer a plain link');
  const set = fn(CUI.RUNTIME, 'lpcSet');
  assert.ok(set.includes('lpdSet(false)') && set.includes("lpxEl('lpx-listview').style.display"));
  // the Consultations page link stays (menu href for a new tab, and inside the view)
  assert.ok(SUI.sideHtml((v) => String(v).replace(/&/g, '&amp;'), W).includes('href="' + UI.CONSULT_LINK.replace(/&/g, '&amp;') + 'booked" data-lps="calendar"'));
  assert.ok(fn(CUI.RUNTIME, 'lpcRender').includes("href=\"' + LPX_CONSULT_LINK + 'booked\">"));
});

test('words: DX_CAL waits for approval; DX_CAL_DEMO is the demo\'s own; frozen', () => {
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_CAL'));
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_CAL_DEMO'));
  assert.ok(Object.isFrozen(W0.DX_CAL) && Object.isFrozen(W0.DX_CAL.status) && Object.isFrozen(W0.DX_CAL_DEMO));
  assert.deepEqual(Object.keys(W0.DX_CAL.status), CUI.LPC_STATES);
  assert.ok(typeof W0.DX_DESC.calendar === 'string' && W0.DX_DESC.calendar.length < 160);
});

test('inline-script rules; every page script parses with the switch on (vm.Script + node --check); the view is on the page', () => {
  for (const f of CUI.LPC_FUNCTIONS) { const t = String(f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f.name + ' has ' + bad); }
  for (const f of ['lpsGo', 'lpsCurrent', 'lpsHead', 'lpsDraw', 'lpsStart']) { const t = fn(SUI.LPS_FUNCTIONS, f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f); }
  assert.ok(!CUI.LPC_CSS.includes('${'));
  for (const mode of ['preview', 'on']) {
    const html = withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
    assert.ok(html.includes('<section id="lpc" class="lpc" style="display:none"') && html.includes('function lpcRender') && html.includes('lpcStart(); lpwStart(); lpnStart(); lpsStart();'), mode);
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      n++;
      assert.doesNotThrow(() => new vm.Script(m[1]), mode + ' script ' + n);
      const f = path.join(os.tmpdir(), 'lpc-2a-' + process.pid + '-' + n + '.js');
      fs.writeFileSync(f, m[1]);
      try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
    }
    assert.ok(n > 0);
  }
});

test('render (fake DOM): month grid with chips, "+N more" past 3 a day, the legend, Next appointments, filters applied', () => {
  const c = browserCtx();
  const els = {};
  const mk = () => ({ innerHTML: '', value: '', style: {}, onclick: null, onchange: null, querySelectorAll: () => [] });
  c.document = { getElementById: (id) => (els[id] = els[id] || mk()) };
  c.lpxEl = (id) => c.document.getElementById(id);
  c.LPX_CONSULT_LINK = UI.CONSULT_LINK;
  vm.runInContext(CUI.RUNTIME.map(String).join('\n'), c);
  const ev = (id, time, who) => ({ id: String(id), name: 'N' + id, day: '2026-12-22', time, consultant: who, type: 'Virtual', state: 'booked', list: true });
  c.LPX = { W, data: { today: '2026-12-21' }, cal: { on: true, mode: 'month', anchor: null, type: '', who: '', cache: {}, seq: 0,
    data: { known: true, today: '2026-12-21', types: ['In-person', 'Virtual', 'Phone Call'], consultants: ['A', 'B'],
      events: [ev(1, '09:00', 'A'), ev(2, '10:00', 'A'), ev(3, '11:00', 'B'), ev(4, '12:00', 'A')], next: [ev(1, '09:00', 'A')] } } };
  c.lpcRender();
  let h = els['lpc-body'].innerHTML;
  assert.equal((h.match(/class="lpc-cd/g) || []).length, 35);
  assert.equal((h.match(/data-lpc-id=/g) || []).length, 4, '3 in the day + 1 in Next appointments');
  assert.ok(h.includes('data-lpc-day="2026-12-22">+1 more<'));
  assert.ok(h.includes('December 2026') && h.includes('Next appointments') && h.includes('Consultation held') && h.includes('Open Consultations page'));
  assert.ok(h.includes('class="lpc-cd today"'));
  c.LPX.cal.who = 'B'; c.lpcRender(); h = els['lpc-body'].innerHTML;
  assert.equal((h.match(/data-lpc-id=/g) || []).length, 1, 'consultant filter: one booking, none in Next');
  assert.ok(h.includes('<option value="B" selected>B</option>'));
  c.LPX.cal.who = ''; c.LPX.cal.mode = 'week'; c.lpcRender(); h = els['lpc-body'].innerHTML;
  assert.equal((h.match(/class="lpc-cd/g) || []).length, 7);
  assert.ok(!h.includes('more<'), 'a week shows every booking');
});
