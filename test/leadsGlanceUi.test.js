'use strict';

// The Leads page "at a glance" strip (2026-12-08, switch LEADS_GLANCE; Faran's answers 1–10), the page part:
//   listShow (one ready-made list, the focus stays put — an add-on outside the shared engine), the box filters (No outcome yet, Expired in
//   the last 7 days, Test records hidden), the five boxes, the pressed box, urgent leads first under the normal order,
//   Export = the screen order, and the Consultations link (?list=booked&when=week).
// The real engine and the real server rows run here: a box's click list is counted, never assumed.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');

const { listCore, listTableUi, listShow } = require('../src/routes/listFilters');
const LF = require('../src/routes/leadsTableFilters');
const UI = require('../src/routes/leadsGlanceUi');
const S = require('../src/routes/listSpecs');
const LS = require('../src/services/leadStatusService');
const portal = require('../src/services/consultantPortalService');
const snap = require('../src/services/leadSnapshot');

const DAY = 24 * 60 * 60 * 1000, MIN = 60 * 1000;
const NOW = Date.parse('2026-12-07T15:30:00Z');   // Mon 7 Dec 2026, 10:30 am Toronto
const GOOD_NOTES = { at: NOW - 2 * MIN, needsFull: false, capped: false };
const C = UI.leadsGlanceCore();

function withSwitch(v, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEADS_GLANCE'), old = process.env.LEADS_GLANCE;
  if (v == null) delete process.env.LEADS_GLANCE; else process.env.LEADS_GLANCE = v;
  const back = () => { if (had) process.env.LEADS_GLANCE = old; else delete process.env.LEADS_GLANCE; };
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}
const daysAgo = (n, hour = 10) => new Date(NOW - n * DAY + (hour - 10) * 60 * MIN).toISOString();
let nextId = 500;
function lead(extra) {
  nextId++;
  return { id: String(nextId), fullName: `Person ${nextId}`, createdAt: daysAgo(2), bookingStatus: 'Not Yet', bookingInvite: '', sourceChannel: 'Website', ...extra };
}
/** One cache fill, as the server does it (stubbed board read and notes copy, fixed clock). */
async function fill(list, { notes = GOOD_NOTES } = {}) {
  return withSwitch('on', async () => {
    const origLeads = snap.leads, origState = LS.copyState, origAct = LS.activityFor, origNow = Date.now;
    snap.leads = async () => list;
    LS.copyState = () => notes;
    LS.activityFor = () => null;
    Date.now = () => NOW;
    try { portal.invalidateLeadsQueue(); return await portal.getLeadsQueueAndGlance(); }
    finally { snap.leads = origLeads; LS.copyState = origState; LS.activityFor = origAct; Date.now = origNow; snap._reset(); portal.invalidateLeadsQueue(); }
  });
}

/** A stub element: enough DOM for the list engine and the strip. Buttons inside are made from the innerHTML. */
function el(id) {
  const e = { id, innerHTML: '', textContent: '', value: '', hidden: false, style: {}, _attr: {}, focused: 0, _btns: [],
    setAttribute(k, v) { this._attr[k] = String(v); }, getAttribute(k) { return k in this._attr ? this._attr[k] : null; }, removeAttribute(k) { delete this._attr[k]; },
    classList: { add() {}, remove() {}, contains() { return false; } }, appendChild() {}, addEventListener() {},
    querySelector() { return null; }, contains(x) { return this._btns.indexOf(x) >= 0; }, focus() { this.focused++; },
    querySelectorAll(sel) {
      if (sel !== 'button[data-lg]') return [];
      this._btns = [...this.innerHTML.matchAll(/<button[^>]*data-lg="(\w)"/g)].map((m) => { const b = el(''); b._attr['data-lg'] = m[1]; return b; });
      return this._btns;
    } };
  return e;
}
/** The Leads list on a stub window, with the glance filters (clock fixed), the strip, and the page's own order hook. */
function leadsPage({ store = {}, now = NOW } = {}) {
  const els = {}, get = (id) => (els[id] = els[id] || el(id));
  const drawn = [];
  const win = { document: { getElementById: get, createElement: () => el(''), body: el('body'), addEventListener() {}, activeElement: null, documentElement: el('html'), dispatchEvent() {} },
    sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } }, addEventListener() {}, location: { search: '' },
    renderRows(rows, why, st, h) { rows = win.LeadsGlance.order(rows, h); win.LeadsGlance.render(st); drawn.push({ rows, st, h }); } };
  const LT = listCore(LF.leadsGlanceFlags(LF.leadsTableSpec(), { now: () => now }));
  const o = Object.assign({}, LF.leadsTableOpts(), { serverSearch: null });
  UI.leadsGlanceUi(C, win, listShow);
  const api = listTableUi(LT, o, win);
  api.show = (v) => win.LeadsGlance.show(v);   // a box's click goes through the strip's own show (listShow on window.LeadsTable)
  return { api, win, els, get, drawn, store, last: () => drawn[drawn.length - 1] };
}

// ── listShow (the box clicks) ───────────────────────────────────────────────────────────────────────────────

test('listShow (Leads): every filter and the search off, then the tab, flags, dates and sort on — the focus stays where it is', () => {
  const p = leadsPage();
  p.api.setRows([{ id: '1', name: 'Asha', phase: 'new', urgent: true, createdDay: '2026-12-05', status: { key: 'new' } }]);
  const s0 = p.api.state(); s0.q = 'zz'; s0.sel.service = ['Study Permit']; p.get('q-search').value = 'zz'; p.api.apply('filter');
  const st = p.api.show({ tab: 'new', flags: { urgent: true, noOutcome: true, nonsense: true }, from: '2026-12-01', to: '2026-12-07', sort: { key: 'received', dir: 'asc' } });
  assert.equal(st.q, '');
  assert.equal(p.get('q-search').value, '', 'the search box is emptied');
  assert.equal(p.get('q-search').focused, 0, 'no focus move (no phone keyboard)');
  assert.deepEqual(st.sel, { phase: ['new'] });
  assert.equal(st.urgent, true); assert.equal(st.noOutcome, true); assert.equal(st.noTest, false); assert.ok(!('nonsense' in st));
  assert.deepEqual([st.from, st.to], ['2026-12-01', '2026-12-07']);
  assert.deepEqual(st.sort, { key: 'received', dir: 'asc' });
  assert.equal(p.store.tdot_list_leads_tab, 'new', 'the tab is kept for the browser tab');
  assert.equal(JSON.parse(p.store.tdot_leads_table_v1).urgent, true, 'the choice is kept like any filter');
  // tab '' = All; sort null = the normal order; a sort the list does not have is ignored; tab left out = the tab stays
  let s2 = p.api.show({ tab: '', sort: null });
  assert.ok(!s2.sel.phase); assert.deepEqual(s2.sort, { key: 'received', dir: 'desc' }); assert.equal(s2.urgent, false);
  assert.deepEqual([s2.from, s2.to], ['', '']);
  p.api.show({ tab: 'expired' });
  s2 = p.api.show({ sort: { key: 'nope', dir: 'asc' } });
  assert.deepEqual(s2.sel.phase, ['expired']); assert.deepEqual(s2.sort, { key: 'received', dir: 'desc' });
});

test('listShow works on any list (it uses only the list\'s api): Consultations keeps each tab\'s own dates; Retainers sets its tab', () => {
  const store = {};
  const els = {}, get = (id) => (els[id] = els[id] || el(id));
  const mk = (render) => ({ document: { getElementById: get, createElement: () => el(''), body: el('body'), addEventListener() {}, activeElement: null, documentElement: el('html'), dispatchEvent() {} },
    sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } }, addEventListener() {}, location: { search: '' }, [render]: () => null });
  const cw = mk('renderConsultList');
  const ca = listTableUi(listCore(S.consultListSpec({ today: () => '2026-12-07' })), Object.assign({}, S.consultListOpts({}), { serverSearch: null }), cw);
  ca.setRows([]);
  listShow(ca, { tab: 'done', from: '2026-11-01', to: '2026-11-30' }, null);
  let st = listShow(ca, { tab: 'booked', from: '2026-12-07', to: '2026-12-13' }, null);
  assert.deepEqual(st.sel, { tab: ['booked'] });
  assert.deepEqual(st.dates.booked, { from: '2026-12-07', to: '2026-12-13' });
  assert.deepEqual(st.dates.done, { from: '2026-11-01', to: '2026-11-30' }, 'another tab keeps its own range');
  assert.equal(store.tdot_list_consult_tab4, 'booked');
  const rw = mk('renderRetainerList');
  const ra = listTableUi(listCore(S.retainerListSpec({ outcomes: ['Retain', 'Follow-Up'], today: () => '2026-12-07' })),
    Object.assign({}, S.retainerListOpts({ outcomes: ['Retain', 'Follow-Up'] }), { serverSearch: null }), rw);
  ra.setRows([]);
  st = listShow(ra, { tab: 'Follow-Up' }, null);
  assert.deepEqual(st.sel.outcome, ['Follow-Up']);
});

// ── The new filters ─────────────────────────────────────────────────────────────────────────────────────────

test('the box filters exist only with the switch\'s ctx; each filters and shows its chip', () => {
  assert.deepEqual(Object.keys(LF.leadsTableCore().FLAGS), ['urgent'], 'switch off: the list is as it was');
  const LT = LF.leadsTableCore({ glance: true, now: () => NOW });
  assert.deepEqual(Object.keys(LT.FLAGS), ['urgent', 'noOutcome', 'expiredRecent', 'noTest']);
  const rows = [
    { id: '1', status: { key: 'outcome', label: 'Follow-Up' }, expiredDay: '2026-12-01', test: false },
    { id: '2', status: { key: 'expired' }, expiredDay: '2026-11-30', test: false },
    { id: '3', status: { key: 'expired' }, expiredDay: '2026-12-07', test: true },
    { id: '4', status: { key: 'new' }, expiredDay: '', test: false },
  ];
  const ids = (st) => LT.filterRows(rows, Object.assign(LT.emptyState(), st)).map((r) => r.id);
  assert.deepEqual(ids({ noOutcome: true }), ['2', '3', '4']);
  assert.deepEqual(ids({ expiredRecent: true }), ['1', '3'], '1 Dec – 7 Dec, Toronto days; no day = not recent');
  assert.deepEqual(ids({ noTest: true }), ['1', '2', '4']);
  assert.deepEqual(LT.chips(Object.assign(LT.emptyState(), { noOutcome: true, expiredRecent: true, noTest: true })).map((c) => c.text),
    ['No outcome yet', 'Expired in the last 7 days', 'Test records hidden']);
  // 11:30 pm Monday in Toronto is Tuesday in UTC: still Monday's window
  const late = LF.leadsTableCore({ glance: true, now: () => Date.parse('2026-12-08T04:30:00Z') });
  assert.deepEqual(late.filterRows(rows, Object.assign(late.emptyState(), { expiredRecent: true })).map((r) => r.id), ['1', '3']);

  // the page's own spec (source text, as the browser gets it): the same four filters, on the browser's clock
  const pageSpec = vm.runInNewContext(LF.LEADS_GLANCE_SPEC_SRC)({});
  assert.deepEqual(Object.keys(pageSpec.flags), ['urgent', 'noOutcome', 'expiredRecent', 'noTest']);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  assert.equal(pageSpec.flags.expiredRecent.test({ expiredDay: today }), true);
  assert.equal(pageSpec.flags.expiredRecent.test({ expiredDay: '2000-01-01' }), false);
  assert.ok(LF.leadsTableScript({ glance: true }).includes(LF.LEADS_GLANCE_SPEC_SRC));
});

test('the emitted strip script runs on its own: window.LeadsGlance.show goes through listShow to the Leads list', () => {
  const calls = [];
  const lt = { core: { FACETS: {}, FLAGS: {}, clearAll: () => ({ sel: {}, sort: null }), setDates() {}, normalizeState: (x) => x }, state: () => ({ sel: {} }),
    close: () => calls.push('close'), apply: (w) => calls.push('apply:' + w) };
  const search = { value: 'asha' };
  const win = { document: { getElementById: (id) => (id === 'q-search' ? search : null), activeElement: null }, LeadsTable: lt };
  win.window = win;
  vm.runInNewContext(UI.leadsGlanceScript(), win);
  assert.equal(typeof win.LeadsGlance.show, 'function');
  win.LeadsGlance.show({ tab: '' });
  assert.equal(search.value, '', 'the search box is emptied');
  assert.deepEqual(calls, ['close', 'apply:filter']);
});

// ── Click = count, on the real server rows and the real engine ──────────────────────────────────────────────

test('each box\'s click shows exactly as many leads as the box says (A still waiting, B, C) — tests hidden', async () => {
  const list = [
    lead({ createdAt: daysAgo(1) }),                                                           // A
    lead({ createdAt: daysAgo(6, 1) }),                                                        // A (first day of the window)
    lead({ createdAt: daysAgo(8) }),                                                           // not A
    lead({ createdAt: daysAgo(2), fullName: 'Test client X' }),                                // a test: never shown by a box
    lead({ removalOrder: 'Yes', createdAt: daysAgo(3) }),                                      // A + B
    lead({ enforcementLetter: 'Yes', createdAt: daysAgo(40) }),                                // B (older)
    lead({ removalOrder: 'Yes', outcome: 'Not Wanted', createdAt: daysAgo(3) }),               // an outcome: not B
    lead({ removalOrder: 'Yes', fullName: 'e2e lead', createdAt: daysAgo(3) }),                // a test: not B
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12) }),       // C (expired 4 Dec)
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-24', createdAt: daysAgo(15) }),       // C (expired 1 Dec)
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-20', createdAt: daysAgo(18) }),       // expired 27 Nov: not C
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12), outcome: 'Follow-Up' }),   // an outcome: not C
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12), fullName: 'Test client Y' }),   // a test: not C
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00', createdAt: daysAgo(2) }),  // booked: not on the list
  ];
  const { rows, glance } = await fill(list);
  assert.ok(glance.stillWaiting > 0 && glance.urgentNoInvite > 0 && glance.expiredRecent > 0, 'every box has something to show');
  const p = leadsPage();
  p.api.setRows(rows);
  const clicks = C.clicks(glance);
  for (const [id, want] of [['A', glance.stillWaiting], ['B', glance.urgentNoInvite], ['C', glance.expiredRecent]]) {
    p.api.show(clicks[id]);
    const shown = p.last().rows;
    assert.equal(shown.length, want, `box ${id}`);
    assert.ok(shown.every((r) => !r.test), `box ${id}: no test record`);
    assert.equal(C.pressed(p.api.state(), glance), id, `box ${id} shows pressed`);
  }
  assert.deepEqual(clicks.B.sort, { key: 'received', dir: 'asc' }, 'B: the longest-waiting lead on top');
  p.api.show(clicks.B);
  const b = p.last().rows.map((r) => Date.parse(r.createdAt));
  assert.deepEqual(b, b.slice().sort((x, y) => x - y), 'oldest first');
});

// ── The boxes ───────────────────────────────────────────────────────────────────────────────────────────────

const G0 = {
  v: 1, asOf: '2026-12-07T15:42:00.000Z', scope: 'office', testsLeftOut: 2, window: { from: '2026-12-01', to: '2026-12-07', label: 'last 7 days' },
  newLeads: 12, stillWaiting: 8, topSources: [{ label: 'Website', count: 5 }, { label: 'Client Referral', count: 3 }, { label: 'Facebook', count: 2 }],
  urgentNoInvite: 3, oldestUrgentMs: 3 * DAY + 5 * 60 * MIN, olderUrgent: 4, noEmailUrgent: 1, urgentAgeLimitDays: 30,
  expiredRecent: 5, expiredAll: 21, week: { from: '2026-12-07', to: '2026-12-13' }, consultsWeek: 6, consultsToday: 2,
  waitWindow: { from: '2026-10-31', to: '2026-11-30' }, firstInviteMedianMs: 1.5 * DAY, firstInviteN: 42, neverInvited: 3, firstInviteUnknown: 1, bookedNoInvite: 2,
  notes: { ok: true, why: '', capped: false },
};

test('the five boxes: words, numbers, tones; D is a link to Booked + this week; E has no click', () => {
  const b = C.boxes(G0), by = {}; b.forEach((x) => { by[x.id] = x; });
  assert.deepEqual(b.map((x) => x.id), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual([by.A.label, by.A.big, by.A.lines, by.A.sources], ['New leads · last 7 days', '12', ['8 still on the Leads list'], ['Website 5', 'Client Referral 3', 'Facebook 2']]);
  assert.deepEqual([by.B.tone, by.B.big, by.B.lines], ['red', '3', ['Oldest waiting: 3 days', '+ 4 older ones (over 30 days)', '1 has no email — phone them']]);
  assert.deepEqual([by.C.tone, by.C.big, by.C.lines, by.C.kind], ['red', '5', ['Expired in the last 7 days (7 days after the invite)', '21 with no outcome yet on the Expired tab'], 'button']);
  assert.equal(by.C.label, 'No booking after invite', 'C: a label short enough for one line at 1200px and wider');
  assert.equal(by.E.label, 'Typical wait for first invite', 'E: short enough for one line at 1200px and wider');
  assert.deepEqual([by.D.kind, by.D.href, by.D.big, by.D.lines], ['link', '/admin/consultations?list=booked&when=week', '6', ['Still to come, today to Sunday', '2 today']]);
  assert.deepEqual([by.E.kind, by.E.big, by.E.lines], ['plain', '1.5 days', ['From 42 leads received 7 to 37 days ago', '3 never invited', '1 invited, time not known']]);
  assert.equal(C.meta(G0), 'numbers as of 10:42 · test records left out');
  assert.equal(C.meta(G0, Date.parse('2026-12-08T04:59:00Z')), 'numbers as of 10:42 · test records left out', 'the same Toronto day: the time only');
  // a page left open overnight: the day is said too (the numbers are from the last load)
  assert.match(C.meta(G0, Date.parse('2026-12-08T14:00:00Z')), /^numbers as of Mon\W+Dec\W+7 10:42 · test records left out$/);
  // none urgent: green, never a made-up age; and never "every urgent lead has an invite" (an urgent lead with an outcome
  // has none) — nor a "notes still loading" next to None
  const none0 = Object.assign({}, G0, { urgentNoInvite: 0, oldestUrgentMs: null, olderUrgent: 0, noEmailUrgent: 0 });
  const none = C.boxes(none0)[1];
  assert.deepEqual([none.tone, none.big, none.lines], ['green', 'None', ['No urgent lead is waiting for an invite']]);
  assert.deepEqual(C.boxes(Object.assign({}, none0, { notes: { ok: false, why: 'x', capped: false } }))[1].lines, ['No urgent lead is waiting for an invite']);
  // ages: hours under a day
  assert.equal(C.age(5 * 60 * MIN + 1), '5 hours'); assert.equal(C.age(20 * MIN), 'under 1 hour'); assert.equal(C.age(DAY), '1 day');
  assert.equal(C.wait(30 * DAY), '30 days'); assert.equal(C.wait(DAY), '1 day'); assert.equal(C.wait(2 * 60 * MIN), '2 hours');
});

test('the typical wait: minutes under an hour, hours with one decimal under a day, days with one decimal after', () => {
  const H = 60 * MIN;
  const cases = [
    [0, '1 min'], [20 * 1000, '1 min'], [MIN, '1 min'], [45 * MIN, '45 min'], [59 * MIN, '59 min'],
    [59.4 * MIN, '59 min'], [59.6 * MIN, '1 hour'], [H, '1 hour'], [64 * MIN, '1.1 hours'], [89 * MIN, '1.5 hours'],
    [90 * MIN, '1.5 hours'], [2 * H, '2 hours'], [2 * H + 2 * MIN, '2 hours'], [23.5 * H, '23.5 hours'], [23.94 * H, '23.9 hours'],
    [23.96 * H, '1 day'], [DAY, '1 day'], [1.5 * DAY, '1.5 days'], [2 * DAY, '2 days'], [2.04 * DAY, '2 days'], [9.96 * DAY, '10 days'],
    [12.34 * DAY, '12.3 days'], [30 * DAY, '30 days'],
  ];
  for (const [ms, want] of cases) assert.equal(C.wait(ms), want, ms + ' ms');
  for (const bad of [null, undefined, NaN, Infinity, -1, '5']) assert.equal(C.wait(bad), '', String(bad));
  // box E shows it: an 89-minute median is "1.5 hours", never "1 hour"
  assert.equal(C.boxes(Object.assign({}, G0, { firstInviteMedianMs: 89 * MIN }))[4].big, '1.5 hours');
  // box B's "Oldest waiting" keeps its own rule (whole hours / whole days)
  assert.equal(C.age(89 * MIN), '1 hour'); assert.equal(C.age(1.5 * DAY), '1 day');
});

test('notes copy not ready: C and E say "Still loading — check again in a few minutes" (no click, never a 0); B says a few may have an invite', () => {
  const g = Object.assign({}, G0, { expiredRecent: null, expiredAll: null, firstInviteMedianMs: null, firstInviteN: null, neverInvited: null,
    notes: { ok: false, why: 'the notes copy was not ready', capped: false } });
  const by = {}; C.boxes(g).forEach((x) => { by[x.id] = x; });
  for (const id of ['C', 'E']) { assert.equal(by[id].kind, 'plain'); assert.equal(by[id].loading, true); assert.deepEqual(by[id].lines, ['Still loading — check again in a few minutes']); }
  assert.ok(by.B.lines.includes('Notes still loading — a few may already have an invite'));
  assert.equal(C.canClick('C', g), false);
  // capped: the email's own note
  const cap = C.boxes(Object.assign({}, G0, { notes: { ok: true, why: '', capped: true } }));
  assert.ok(cap[2].lines.includes('Older invites may be missing') && cap[4].lines.includes('Older invites may be missing'));
  // no invites to measure: a dash, never 0
  assert.equal(C.boxes(Object.assign({}, G0, { firstInviteN: 0, firstInviteMedianMs: null }))[4].big, '—');
});

test('the strip on the page: heading "Whole office", pressed box from the list state, a pressed box pressed again takes its filters off', () => {
  const p = leadsPage();
  p.win.LeadsGlance.setData(G0);
  p.api.setRows([{ id: '1', phase: 'new', urgent: true, createdDay: '2026-12-05', createdAt: '2026-12-05T15:00:00Z', status: { key: 'new' } }]);
  const strip = p.get('lg-strip');
  assert.equal(strip.hidden, false);
  assert.match(strip.innerHTML, /<h2 class="lg-h" id="lg-h">Whole office<\/h2><span class="lg-meta">numbers as of (?:[^<]* )?10:42 · test records left out<\/span>/);
  assert.match(strip.innerHTML, /<a class="lg-box lg-green" data-lg="D" href="\/admin\/consultations\?list=booked&amp;when=week"/);
  assert.match(strip.innerHTML, /<div class="lg-box lg-grey" data-lg="E" role="group"/);
  assert.equal((strip.innerHTML.match(/aria-pressed="true"/g) || []).length, 0, 'nothing pressed on the New tab alone');
  // click B
  strip._btns.find((b) => b.getAttribute('data-lg') === 'B').onclick();
  assert.match(strip.innerHTML, /data-lg="B" aria-pressed="true"/);
  assert.equal(p.api.state().urgent, true);
  // click B again: its filters off, the tab stays, the order back to normal (B chose oldest first)
  strip._btns.find((b) => b.getAttribute('data-lg') === 'B').onclick();
  const st = p.api.state();
  assert.deepEqual([st.urgent, st.noOutcome, st.noTest, st.sel.phase[0]], [false, false, false, 'new']);
  assert.deepEqual(st.sort, { key: 'received', dir: 'desc' });
  assert.equal((strip.innerHTML.match(/aria-pressed="true"/g) || []).length, 0);
  // a search or another filter on: the list is no longer the box's list
  p.api.show(C.clicks(G0).A);
  assert.equal(C.pressed(p.api.state(), G0), 'A');
  p.api.state().sel.service = ['Study Permit']; p.api.apply('filter');
  assert.equal(C.pressed(p.api.state(), G0), '');
  // null = could not be worked out (said in plain words); missing = no strip
  p.win.LeadsGlance.setData(null);
  assert.match(strip.innerHTML, /could not be worked out just now/);
  p.win.LeadsGlance.setData(undefined);
  assert.equal(strip.hidden, true);
});

test('the pressed box is restored from the kept list state when the page opens again (coming back from a lead)', () => {
  const p1 = leadsPage();
  p1.win.LeadsGlance.setData(G0);
  p1.api.setRows([]);
  p1.api.show(C.clicks(G0).C);
  const kept = Object.assign({}, p1.store);
  const p2 = leadsPage({ store: kept });
  p2.win.LeadsGlance.setData(G0);
  p2.api.setRows([]);
  assert.equal(p2.last().st.expiredRecent, true);
  assert.match(p2.get('lg-strip').innerHTML, /data-lg="C" aria-pressed="true"/);
});

// ── Urgent leads first ──────────────────────────────────────────────────────────────────────────────────────

test('urgent leads first only under the normal order (stable, each part newest first); a column sort wins', () => {
  const rows = [{ id: 'a' }, { id: 'b', urgent: true }, { id: 'c' }, { id: 'd', urgent: true }];
  assert.deepEqual(C.order(rows, { defaultSort: true }).map((r) => r.id), ['b', 'd', 'a', 'c']);
  assert.deepEqual(C.order(rows, { defaultSort: false }).map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(C.order(rows, undefined).map((r) => r.id), ['a', 'b', 'c', 'd']);
  const p = leadsPage();
  p.api.setRows([
    { id: '1', createdAt: '2026-12-07T10:00:00Z', createdDay: '2026-12-07', phase: 'new', status: { key: 'new' } },
    { id: '2', createdAt: '2026-12-05T10:00:00Z', createdDay: '2026-12-05', phase: 'new', urgent: true, status: { key: 'new' } },
    { id: '3', createdAt: '2026-12-06T10:00:00Z', createdDay: '2026-12-06', phase: 'new', status: { key: 'new' } },
    { id: '4', createdAt: '2026-12-04T10:00:00Z', createdDay: '2026-12-04', phase: 'new', urgent: true, status: { key: 'new' } },
  ]);
  assert.deepEqual(p.last().rows.map((r) => r.id), ['2', '4', '1', '3']);
  p.api.show({ sort: { key: 'received', dir: 'asc' } });
  assert.deepEqual(p.last().rows.map((r) => r.id), ['4', '2', '3', '1'], 'Oldest first: no split');
});

/** The page's own script, run for real: renderRows and the Export ids. */
function pagePieces(html) {
  const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  return pick;
}

test('the page (switch on): renderRows puts urgent leads first under the normal order and keeps that order for Export; off: no hook', () => {
  const on = withSwitch('on', () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
  const off = withSwitch(null, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
  const pick = pagePieces(on);
  const tb = { innerHTML: '' };
  const ctx = { document: { getElementById: (id) => (id === 'qbody' ? tb : null), querySelectorAll: () => [] }, TDOT_DEL_SVG: '<svg/>', ALLROWS: [], SHOWN: [], SHOWN_TAB: '' };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill', 'renderRows'].map(pick).join('\n'), ctx);
  const rendered = [];
  ctx.LeadsGlance = { order: C.order, render: (st) => rendered.push(st) };
  const rows = [{ id: '1', name: 'A' }, { id: '2', name: 'B', urgent: true }, { id: '3', name: 'C' }];
  ctx.renderRows(rows, 'filter', { sel: {} }, { defaultSort: true, without: () => 3 });
  assert.deepEqual(ctx.SHOWN.map((r) => r.id), ['2', '1', '3'], 'what Export sends = the screen');
  assert.ok(tb.innerHTML.indexOf('data-id="2"') < tb.innerHTML.indexOf('data-id="1"'), 'the screen order');
  ctx.renderRows(rows, 'sort', { sel: {} }, { defaultSort: false, without: () => 3 });
  assert.deepEqual(ctx.SHOWN.map((r) => r.id), ['1', '2', '3']);
  assert.equal(rendered.length, 2, 'the strip follows every draw');
  assert.ok(on.includes('var ids=SHOWN.map(function(r){ return String(r.id); });'), 'Export sends SHOWN, in order');
  // The page sentence and the parts: on vs off
  assert.ok(on.includes('— urgent leads first, then newest first, in tabs by how far the booking invite has gone.'));
  assert.ok(off.includes('— newest first, in tabs by how far the booking invite has gone.'));
  assert.ok(on.includes('id="lg-strip"') && on.includes('LeadsGlance.setData(d.glance)') && on.includes('LeadsGlance.order(rows||[],h)'));
  for (const x of ['lg-strip', 'LeadsGlance', 'urgent leads first', '.lg-grid', 'leadsTableGlanceSpec', 'leadsGlanceFlags', 'noOutcome', 'expiredRecent', 'noTest']) assert.ok(!off.includes(x), 'off: ' + x);
  assert.ok(on.includes('function leadsTableGlanceSpec(ctx)') && on.includes('function leadsGlanceFlags(spec, ctx)'), 'on: the box filters are in the list');
  assert.ok(off.includes(LF.leadsTableScript()) && LF.leadsTableScript() === LF.leadsTableScript({ glance: false }), 'off: the list script is the one it always was');
});

test('the strip CSS: auto-fit grid, 44px tap height, the shared status colours; the boxes are real buttons with full aria-labels', () => {
  const css = UI.LEADS_GLANCE_CSS;
  assert.ok(css.includes('grid-template-columns:repeat(auto-fit, minmax(170px, 1fr))'));
  assert.ok(css.includes('min-height:44px'));
  for (const v of ['--st-blue-solid', '--st-red-solid', '--st-green-solid', '--st-grey-solid', '--st-focus']) assert.ok(css.includes(v), v);
  assert.ok(/\.lg-src \+ \.lg-src \{ display:none; \}/.test(css), 'a phone shows the top source only');
  // the look (2026-12-08 check): fits a phone, numbers of a row line up, a source never splits
  assert.ok(css.includes('max-width:calc(100vw - 28px)'), 'the strip is never wider than the screen');
  assert.ok(/@media \(max-width: 600px\) \{\s*\.lg-grid \{ grid-template-columns:repeat\(2, minmax\(0, 1fr\)\); \}/.test(css), 'a phone: two columns');
  assert.ok(css.includes('.lg-box[data-lg="E"] { grid-column:1 / -1; }'), 'a phone: E takes the whole width');
  assert.ok(/@supports \(grid-template-rows: subgrid\)[\s\S]*grid-row:span 3; grid-template-rows:subgrid;/.test(css), 'label, number, lines share the row\'s tracks');
  assert.ok(/\.lg-src \{[^}]*white-space:nowrap;/.test(css), 'one source never splits');
  const src = UI.leadsGlanceScript();
  assert.ok(!src.includes('</script'), 'nothing closes the script early');
  new vm.Script(src);
  const html = (() => { const p = leadsPage(); p.win.LeadsGlance.setData(G0); p.api.setRows([]); return p.get('lg-strip').innerHTML; })();
  assert.equal((html.match(/<button type="button" class="lg-box/g) || []).length, 3, 'A, B, C are buttons');
  assert.ok(html.includes('<span class="lg-s lg-srcs">Most from: <span class="lg-src">Website 5</span> <span class="lg-src">Client Referral 3</span> <span class="lg-src">Facebook 2</span></span>'),
    'the sources: one item each, a space between items (they wrap between items, never inside one)');
  assert.equal((html.match(/<span class="lg-n">[^<]*<\/span><span class="lg-b">/g) || []).length, 5, 'every box: label, number, then one block of lines');
  // the spoken name starts with the visible label (voice control) and says every line the box shows
  assert.ok(html.includes('aria-label="New leads · last 7 days: 12. 8 still on the Leads list. Most from: Website 5, Client Referral 3, Facebook 2. Shows the 8 still on the Leads list."'));
  assert.ok(html.includes('aria-label="Urgent — no invite yet: 3. Oldest waiting: 3 days. + 4 older ones (over 30 days). 1 has no email — phone them. Shows them, oldest first."'));
  assert.ok(html.includes('aria-label="Consultations this week: 6. Still to come, today to Sunday. 2 today. Opens the Consultations page on Booked, this week."'));
  for (const b of C.boxes(G0)) assert.ok(b.aria.startsWith(b.label), b.id + ': the name starts with the visible label');
  const cap = C.boxes(Object.assign({}, G0, { notes: { ok: true, why: '', capped: true } }));
  assert.ok(cap[2].aria.includes('Older invites may be missing'), 'C says the capped note');
  const wait = C.boxes(Object.assign({}, G0, { expiredRecent: null, expiredAll: null, notes: { ok: false, why: 'x', capped: false } }));
  assert.equal(wait[2].aria, 'No booking after invite. Still loading — check again in a few minutes.');
  assert.ok(html.includes('aria-label="No booking after invite: 5. Expired in the last 7 days (7 days after the invite). 21 with no outcome yet on the Expired tab. Shows them, oldest first."'));
  assert.ok(wait[1].aria.includes('Notes still loading — a few may already have an invite'), 'B says the notes warning');
  assert.ok(!/Person|\b5\d\d\b@|@/.test(html), 'no names or emails in the strip');
});

// ── The Consultations link ──────────────────────────────────────────────────────────────────────────────────

test('Consultations ?list=booked&when=week: Booked tab, Monday–Sunday this week, other filters and the search off; the link leaves the address bar', () => {
  const html = withSwitch('on', () => require('../src/routes/adminConsultation').buildQueueHTML());
  assert.ok(html.includes("initial: consultInitial") && html.includes('function consultListOptsWithInitial(ctx)'), 'wired into the list (switch on)');
  const off = withSwitch('off', () => require('../src/routes/adminConsultation').buildQueueHTML());
  for (const x of ['consultInitial', 'consultListOptsWithInitial']) assert.ok(!off.includes(x), 'switch off: no ' + x);
  assert.ok(off.includes("{ onChange: consultOnChange }"));
  // the composed options hand the page's initial to the list engine, and are the list's own options otherwise
  const optsSrc = html.match(/\(function consultListOptsWithInitial\(ctx\) \{[\s\S]*?return o; \}\)/)[0];
  const composed = vm.runInNewContext(optsSrc)({ initial: 'x', onChange: 'y' });
  assert.equal(composed.initial, 'x');
  assert.deepEqual(Object.keys(composed).filter((k) => k !== 'initial'), Object.keys(S.consultListOpts({ onChange: 'y' })));
  const js = html.match(/<script>([\s\S]*?)<\/script>/g).map((x) => x.slice(8, -9)).find((x) => x.includes('function consultInitial('));
  assert.ok(js);
  const get = (name) => { const i = js.indexOf(`function ${name}(`); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const run = (search, today) => {
    const replaced = [];
    const ctx = { URLSearchParams, todayStr: () => today, window: { location: { search, pathname: '/admin/consultations' }, history: { replaceState: (a, b, u) => replaced.push(u) } } };
    vm.createContext(ctx);
    vm.runInContext(['dParts', 'dAdd', 'dDow', 'consultInitial'].map(get).join('\n'), ctx);
    const st = { q: 'asha', sel: { tab: ['done'], consultant: ['Shafoli'] }, sort: { key: 'client', dir: 'asc' }, dates: { done: { from: '2026-11-01', to: '2026-11-30' } } };
    const r = ctx.consultInitial(st);
    return { r, st: JSON.parse(JSON.stringify(st)), replaced: replaced.slice() };
  };
  let o = run('?list=booked&when=week', '2026-12-09');   // a Wednesday
  assert.equal(o.r, true);
  assert.deepEqual(o.st.sel, { tab: ['booked'] });
  assert.equal(o.st.q, ''); assert.equal(o.st.sort, null);
  assert.deepEqual(o.st.dates.booked, { from: '2026-12-07', to: '2026-12-13' });
  assert.deepEqual(o.st.dates.done, { from: '2026-11-01', to: '2026-11-30' }, 'another tab keeps its own range');
  assert.deepEqual(o.replaced, ['/admin/consultations']);
  assert.deepEqual(run('?list=booked&when=week', '2026-12-13').st.dates.booked, { from: '2026-12-07', to: '2026-12-13' }, 'Sunday: the same week');
  assert.deepEqual(run('?list=booked&when=week', '2026-11-02').st.dates.booked, { from: '2026-11-02', to: '2026-11-08' }, 'the DST week');
  o = run('', '2026-12-09');
  assert.equal(o.r, false); assert.deepEqual(o.st.sel.tab, ['done'], 'no link: the page opens as always');
  assert.deepEqual(o.replaced, []);
});

test('Consultations page (switch on), run for real: the link opens Booked on Monday–Sunday with tests hidden — after the opening-day rule, over a kept list, and the tab is kept', () => {
  const html = withSwitch('on', () => require('../src/routes/adminConsultation').buildQueueHTML());
  const scripts = html.match(/<script>([\s\S]*?)<\/script>/g).map((x) => x.slice(8, -9));
  const js = scripts.find((x) => x.includes('function consultInitial('));
  const get = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const listJs = scripts.find((x) => x.includes('function consultListSpecWithTest(ctx)'));
  const specSrc = listJs.match(/\(function consultListSpecWithTest\(ctx\) \{[\s\S]*?\)\(ctx\)\); \}\)/)[0];
  const optsSrc = listJs.match(/\(function consultListOptsWithInitial\(ctx\) \{[\s\S]*?return o; \}\)/)[0];
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const week = require('../src/services/leadsGlanceService').weekOf(today);
  // A: a browser tab that was on Completed, with a search, a consultant filter and Booked kept on "today" (the opening-day
  // mark); B: a new browser tab (no mark — the opening-day rule puts Booked on today first, the link must win over it)
  for (const [label, withMark] of [['kept list', true], ['new browser tab', false]]) {
    const LT0 = listCore(vm.runInNewContext(specSrc)({}));
    const kept = LT0.emptyState(); kept.q = 'asha'; kept.sel = { tab: ['done'], consultant: ['Shafoli'] }; LT0.setDates(kept, today, today, 'booked');
    const store = withMark ? { tdot_list_consultations: JSON.stringify(kept), tdot_list_consultations_day: today, tdot_list_consult_tab4: 'done' } : {};
    const replaced = [];
    const els = {}, get2 = (id) => (els[id] = els[id] || el(id));
    const drawn = [];
    const win = { document: { getElementById: get2, createElement: () => el(''), body: el('body'), addEventListener() {}, activeElement: null, documentElement: el('html'), dispatchEvent() {} },
      sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } }, addEventListener() {},
      location: { search: '?list=booked&when=week', pathname: '/admin/consultations' }, history: { replaceState: (a, b, u) => replaced.push(u) },
      renderConsultList: (rows, why, st) => { drawn.push({ rows, st }); } };
    const ctx = { URLSearchParams, todayStr: () => today, window: win };
    vm.createContext(ctx);
    vm.runInContext(['dParts', 'dAdd', 'dDow', 'consultInitial'].map(get).join('\n'), ctx);
    const CTX = { onChange: null, initial: ctx.consultInitial };
    const LT = listCore(vm.runInNewContext(specSrc)(CTX));
    const api = listTableUi(LT, Object.assign(vm.runInNewContext(optsSrc)(CTX), { serverSearch: null }), win);
    api.setRows([
      { id: '1', name: 'Asha', bookedSlot: week.to + ' 10:00' }, { id: '2', name: 'Test client Z', bookedSlot: week.to + ' 11:00' },
      { id: '3', name: 'Bo', bookedSlot: week.from + ' 09:00', done: true, now: 'Closed' },
    ]);
    const st = api.state(), plain = (x) => JSON.parse(JSON.stringify(x));   // the page's own objects come from the vm
    assert.deepEqual(plain(st.sel), { tab: ['booked'] }, label + ': the Booked tab, no other filter');
    assert.equal(st.q, ''); assert.equal(st.noTest, true);
    assert.deepEqual(plain(LT.getDates(st, 'booked')), { from: week.from, to: week.to }, label + ': Monday–Sunday — not put back on "today" by the opening-day rule');
    assert.equal(store.tdot_list_consult_tab4, 'booked', label + ': the tab is kept for the browser tab');
    assert.deepEqual(replaced, ['/admin/consultations'], 'the link leaves the address bar');
    assert.deepEqual(drawn[drawn.length - 1].rows.map((r) => r.id), ['1'], label + ': the test record is hidden');
    assert.ok(LT.chips(st).some((c) => c.text === 'Test records hidden'), 'and says so in a chip');
  }
});

test('"Expired in the last 7 days" uses the boxes\' own 7 days when the page has them (a page left open past midnight)', () => {
  const rows = [{ id: '1', expiredDay: '2026-12-01' }, { id: '2', expiredDay: '2026-12-08' }];
  const tue = () => Date.parse('2026-12-08T14:00:00Z');   // Tuesday: the browser's own 7 days are 2 – 8 Dec
  const own = LF.leadsTableCore({ glance: true, now: tue });
  assert.deepEqual(own.filterRows(rows, Object.assign(own.emptyState(), { expiredRecent: true })).map((r) => r.id), ['2']);
  const boxes = LF.leadsTableCore({ glance: true, now: tue, glanceWindow: () => ({ from: '2026-12-01', to: '2026-12-07' }) });
  assert.deepEqual(boxes.filterRows(rows, Object.assign(boxes.emptyState(), { expiredRecent: true })).map((r) => r.id), ['1'], 'the days box C was counted with');
  const none = LF.leadsTableCore({ glance: true, now: tue, glanceWindow: () => null });
  assert.deepEqual(none.filterRows(rows, Object.assign(none.emptyState(), { expiredRecent: true })).map((r) => r.id), ['2'], 'no numbers yet: the browser\'s own days');
  const p = leadsPage();
  assert.equal(p.win.LeadsGlance.window(), null);
  p.win.LeadsGlance.setData(G0);
  assert.deepEqual(p.win.LeadsGlance.window(), { from: '2026-12-01', to: '2026-12-07' });
  // the page ctx hands the strip's window to the list, read when the filter runs
  const pageCtx = vm.runInNewContext('(' + LF.LEADS_GLANCE_CTX + ')', { window: { LeadsGlance: { window: () => ({ from: 'a', to: 'b' }) } } });
  assert.deepEqual(pageCtx.glanceWindow(), { from: 'a', to: 'b' });
  assert.equal(vm.runInNewContext('(' + LF.LEADS_GLANCE_CTX + ')', { window: {} }).glanceWindow(), null);
  // the Received column says urgent leads come first (switch on only)
  const opts = vm.runInNewContext(LF.LEADS_GLANCE_OPTS_SRC)({});
  assert.match(opts.cols.find((c) => c.id === 'received').note, /urgent leads are shown first/);
  assert.ok(!LF.leadsTableOpts().cols.find((c) => c.id === 'received').note, 'switch off: no note');
});

test('the emitted strip script draws the boxes and its button clicks go through listShow (no module-level names)', () => {
  const calls = [];
  let live = { sel: { phase: ['new'] }, sort: { key: 'received', dir: 'desc' } };
  const lt = { core: { FACETS: { phase: { quick: true, order: ['new', 'expired'] } }, FLAGS: { urgent: {}, noOutcome: {}, noTest: {}, expiredRecent: {} },
    clearAll: () => ({ sel: {}, sort: null }), setDates() {}, normalizeState: (x) => x, DATE: null, DEFAULT_SORT: { key: 'received', dir: 'desc' } },
  state: () => live, close: () => calls.push('close'), apply: (w) => calls.push('apply:' + w) };
  const strip = el('lg-strip');
  const search = { value: 'asha' };
  const win = { document: { getElementById: (id) => (id === 'q-search' ? search : id === 'lg-strip' ? strip : null), activeElement: null }, LeadsTable: lt };
  win.window = win;
  vm.runInNewContext(UI.leadsGlanceScript(), win);
  win.LeadsGlance.setData(G0);
  win.LeadsGlance.render(live);
  assert.equal(strip.hidden, false);
  assert.equal((strip.innerHTML.match(/class="lg-box /g) || []).length, 5, 'five boxes');
  assert.match(strip.innerHTML, /Whole office/);
  strip._btns.find((b) => b.getAttribute('data-lg') === 'B').onclick();
  assert.deepEqual(calls, ['close', 'apply:filter'], 'box B went through listShow');
  assert.deepEqual(JSON.parse(JSON.stringify([live.sel.phase, live.urgent, live.noOutcome, live.noTest])), [['new'], true, true, true]);
  assert.equal(search.value, '');
});

test('Consultations ?tab= links still redirect (the box uses ?list=, never ?tab=)', async () => {
  const router = require('../src/routes/adminConsultation');
  const layer = router.stack.find((l) => l.route && l.route.path === '/consultations');
  const go = (query) => new Promise((resolve) => layer.route.stack[0].handle({ query }, { redirect: (code, url) => resolve(['redirect', code, url]), type: () => ({ send: () => resolve(['page']) }) }));
  assert.deepEqual(await go({ tab: 'retainers' }), ['redirect', 302, '/admin/retainers']);
  assert.deepEqual(await go({ list: 'booked', when: 'week' }), ['page']);
});
