'use strict';

// The Leads list by category (2026-12-10 — only with LEAD_QUALIFY=on): the cards row, the stage groups that open and
// close, the stage buttons, the lines under the panel, the slim / wide table, the "Due today" button, "Plan not finished",
// the Due / Missing / Closed columns, Export (the whole category and one group), the "at a glance" boxes' click
// (build spec leads-category-tabs-build-spec-v1, steps 3 to 6 and 8; the test plan's "Page", "Due today / Plan not
// finished", "Glance", "Export" and "Look and words" lists).
// The page is built as it is served, parsed into the small fake DOM, and the very scripts the page carries run on it:
// the rows piece (leadsPlanListUi.js), the shared list engine with the Leads spec and options, the glance strip, the
// start. The rows are the made-up board's GET /api/leads answer (fixed clock, 0 Monday calls).
// Off / panel = byte for byte the old page: test/leadsSheetsUi.test.js (the 101eec0 pins, not edited).
//
// Truth-table rows 33 and 40 (a lead saved as Urgent with no readiness): answer A1 = B (Faran, 2026-12-10) — it stays
// under Urgent + unclear until its plan is finished. Pinned on the rules in test/leadPlanRules.test.js, on the lead's own
// page in test/leadPlanUrgentUnclear.test.js, and on this page in the test "answer A1 = B on the page" below.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { El, parseHtml } = require('./helpers/fakeDom');
const H = require('./helpers/leadListBoard');
const LQL = require('../src/routes/leadsPlanListUi');
const LF = require('../src/routes/leadsTableFilters');
const GUI = require('../src/routes/leadsGlanceUi');
const R = require('../src/services/leadPlanRules');
const BR = require('../src/services/bookingRemindersService');
const CMU = require('../src/routes/clientMasterUi');   // a PINNED file: only read, to compare answers
const { STATUS_COLOUR_VARS } = require('../src/routes/adminShared');
const { LIST_STATE_KEYS_PREFIX } = require('../src/routes/listFilters');

const withEnv = H.withEnv;
const OWNERS = 'urgent-ready=Melanie; standard-ready=Melanie; no-fit=Prajawal; future=Arpit/Zoë; urgent-unclear=Melanie, Arpit';
const R3_ON = { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-15' };
const R3_OFF = { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null };

/** The Leads page as it is served. r3: the 3rd reminder live (its text's approval stubbed through BR.io, as its own tests do). */
function leadsHtml(env, r3) {
  const build = () => withEnv({ LEAD_CLOSE: null, LEAD_SHEET_OWNERS: null, LEADS_GLANCE: null, ...(r3 ? R3_ON : R3_OFF), ...env }, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
  if (!r3) return build();
  const keep = BR.io.r3TextApproved;
  BR.io.r3TextApproved = () => true;
  try { return build(); } finally { BR.io.r3TextApproved = keep; }
}

// ── The fake DOM learns what the page uses ──
Object.defineProperty(El.prototype, 'innerHTML', {
  configurable: true,
  get() { return this._html === undefined ? '' : this._html; },
  set(v) {
    for (const n of this._nodes) n.parentElement = null;
    this._nodes = [];
    this._html = String(v);
    const w = parseHtml('<div id="__wrap">' + String(v) + '</div>').html.querySelector('#__wrap');
    for (const n of w.childNodes) this.appendChild(n);
  },
});
const FOCUS = { el: null, scrolled: [] };
const MEDIA = [];
El.prototype.focus = function focus() { FOCUS.el = this; };
El.prototype.click = function click() { if (typeof this.onclick === 'function') this.onclick({ type: 'click', target: this }); };
El.prototype.scrollIntoView = function scrollIntoView(o) { FOCUS.scrolled.push([this.getAttribute('data-gk'), o && o.block]); };
El.prototype.getBoundingClientRect = function getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 20 }; };
El.prototype.isConnected = true;

function store(init, reads) {
  const m = { ...(init || {}) };
  return { m, getItem: (k) => { if (reads) reads.push(String(k)); return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; }, setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
const scriptsOf = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
function pickFn(js, name) {
  const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name);
  let depth = 0, j = js.indexOf('{', i);
  for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; }
  return js.slice(i, j + 1);
}
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));   // a value made inside the page's sandbox, as a plain value here
/** The words a person reads: every text piece, with a space between pieces (the fake DOM drops spaces between tags). */
function words(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const count = (arr, f) => arr.filter(f).length;

/**
 * The Leads page with LEAD_QUALIFY=on, on the fake DOM, its own scripts running.
 * rows: the board's /api/leads answer (or `rows`, or a function of that answer). session / local: the browser's storage.
 * reads: an array that collects every storage key the page reads, from its first script on.
 */
async function leadsPage({ glance = false, close = false, r3 = false, owners = null, session = {}, local = {}, rows = null, signedOut = false, reads = null } = {}) {
  const env = { LEAD_QUALIFY: 'on', LEADS_GLANCE: glance ? 'on' : null, LEAD_CLOSE: close ? 'on' : null, LEAD_SHEET_OWNERS: owners };
  const html = leadsHtml(env, r3);
  const body = (await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: glance ? 'on' : null, LEAD_CLOSE: close ? 'on' : null })).body;
  const dom = parseHtml(html);
  const doc = dom.document;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => FOCUS.el });
  FOCUS.el = null; FOCUS.scrolled = []; MEDIA.length = 0;
  const captured = [];   // document-level listeners (the delete binding is one, in the capture phase)
  doc.addEventListener = (type, fn, cap) => { captured.push({ type, fn, cap: cap === true }); };
  const ss = store(session, reads), ls = store(local, reads);
  const nav = { href: '' };
  const fetches = [];
  const sb = { document: doc, sessionStorage: ss, localStorage: ls, console, location: nav, innerWidth: 1200, innerHeight: 800,
    addEventListener() {}, setTimeout, clearTimeout, TDOT_DEL_SVG: '<svg/>', TDOT_SIGNED_OUT: signedOut || undefined,
    matchMedia: (q) => { MEDIA.push(String(q)); return { matches: false }; },
    getKey: () => 'k', fetch: (url, o) => { fetches.push({ url, body: o && o.body ? JSON.parse(o.body) : null }); return new Promise(() => {}); },
    DELETES: [], tdotOpenDeleteModal: (what) => { sb.DELETES.push(what); } };
  sb.window = sb;
  vm.createContext(sb);
  const js = scriptsOf(html);
  assert.equal(js.length, glance ? 4 : 3, 'the page scripts');
  const main = js[0];
  const a = main.indexOf("var SHOWN=[], SHOWN_TAB='';"), b = main.indexOf('function load(){');
  assert.ok(a > 0 && b > a, 'the rows piece');
  // the page's own helpers, its rows piece, Export and the delete binding — as the page carries them
  vm.runInContext('var ALLROWS=[];\n' + ['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill'].map((n) => pickFn(main, n)).join('\n') + '\n' + main.slice(a, b), sb);
  vm.runInContext(pickFn(main, 'exportMsg') + '\n' + pickFn(main, 'exportLeads') + '\n' + pickFn(main, 'tdotBindDelete') + '\ntdotBindDelete(function(){});', sb);
  vm.runInContext("lqlToday = function () { return '2026-12-07'; };", sb);   // the board's clock (Mon 7 Dec 2026)
  vm.runInContext('var DRAWS=0; (function(){ var r=lqlRenderRows; lqlRenderRows=function(a,b,c,d){ DRAWS++; return r(a,b,c,d); }; })();', sb);
  for (const s of js.slice(1)) vm.runInContext(s, sb);   // the list engine, the glance strip (if on), the start
  const list = typeof rows === 'function' ? rows(body.leads) : (rows || body.leads);
  const load = (r) => { sb.ALLROWS = r; vm.runInContext('ALLROWS = this.ALLROWS;', sb); sb.LeadsTable.setRows(r); };
  load(list);
  if (glance && sb.LeadsGlance) sb.LeadsGlance.setData(body.glance);
  const $ = (id) => doc.getElementById(id);
  /** A click the way a browser delivers it: the document's capture listeners first, then onclick from the target up — until something stops it. */
  const click = (el) => {
    let stopped = false;
    const ev = { type: 'click', target: el, stopPropagation() { stopped = true; }, preventDefault() {} };
    for (const l of captured) { if (l.type === 'click' && l.cap && !stopped) l.fn(ev); }
    for (let n = el; n && !stopped; n = n.parentElement) { if (typeof n.onclick === 'function') n.onclick(ev); }
  };
  const tabs = () => $('q-cat').querySelectorAll('button[data-quick]');
  const tab = (id) => tabs().find((x) => x.getAttribute('data-quick') === id);
  const tabN = (id) => Number(tab(id).querySelector('.lt-tab-n').textContent);
  const curTab = () => tabs().find((x) => x.classList.contains('active')).getAttribute('data-quick');
  const heads = () => $('qbody').querySelectorAll('tr.lql-grp');
  const head = (k) => heads().find((x) => x.getAttribute('data-gk') === k);
  const headBtn = (k) => head(k).querySelector('.lql-grp-b');
  const headN = (k) => Number(head(k).querySelector('.lql-grp-n').textContent);
  const state = () => Object.fromEntries(heads().map((h) => [h.getAttribute('data-gk'), h.classList.contains('open') ? 'open' : h.classList.contains('zero') ? 'zero' : 'shut']));
  const openKeys = () => Object.entries(state()).filter(([, v]) => v === 'open').map(([k]) => k);
  const withLeads = () => Object.entries(state()).filter(([, v]) => v !== 'zero').map(([k]) => k);
  const shownIds = () => $('qbody').querySelectorAll('tr.row').map((tr) => tr.getAttribute('data-id'));
  /** the lead rows under each heading, as drawn */
  const drawn = () => { const out = {}; let cur = null; for (const tr of $('qbody').querySelectorAll('tr')) { if (tr.classList.contains('lql-grp')) { cur = tr.getAttribute('data-gk'); out[cur] = []; } else if (tr.classList.contains('row')) out[cur].push(tr.getAttribute('data-id')); } return out; };
  const strip = () => $('q-stage').querySelectorAll('button');
  const stripBtn = (k) => strip().find((x) => x.getAttribute('data-go') === k);
  const stripAll = () => strip().find((x) => x.getAttribute('data-all') === '1');
  const st = () => sb.LeadsTable.state();
  const apply = (why) => sb.LeadsTable.apply(why || 'filter');
  const set = (f) => { f(st()); apply(); };
  const search = (q) => { $('q-search').value = q; st().q = q; apply(); };
  const clear = () => sb.LeadsTable.clearFilters();
  const kept = () => (ss.m.tdot_list_leads_groups === undefined ? undefined : JSON.parse(ss.m.tdot_list_leads_groups));
  const byHome = (h) => list.filter((r) => r.home === h);
  const SHOWN = () => JSON.parse(vm.runInContext('JSON.stringify(SHOWN.map(function (r) { return String(r.id); }))', sb));
  const SHOWN_TAB = () => vm.runInContext('SHOWN_TAB', sb);
  const draws = () => vm.runInContext('DRAWS', sb);
  const heading = () => $('q-headrow').querySelectorAll('th');
  const headText = () => heading().map((th) => th.textContent.replace(/[▲▼]/g, '').trim() || 'Actions');
  const line = (id) => ($(id).hidden ? '' : words($(id)));
  const attached = (el) => !!el && doc.body.contains(el);
  const table = () => $('qbody').parentNode;
  return { html, sb, doc, $, ss, ls, body, list, load, click, tabs, tab, tabN, curTab, heads, head, headBtn, headN, state, openKeys, withLeads, shownIds, drawn, strip, stripBtn, stripAll,
    st, apply, set, search, clear, kept, byHome, SHOWN, SHOWN_TAB, draws, heading, headText, line, attached, table, nav, fetches, LQL: () => vm.runInContext('LQL', sb) };
}

const STAGES = ['new', 'invite', 'reminder1', 'reminder2', 'expired'];
const TITLES = { new: 'New', invite: 'Invite sent', reminder1: '1st reminder', reminder2: '2nd reminder', reminder3: '3rd reminder', expired: 'Expired' };
const label = (k) => TITLES[k] || k;
const SAY = LQL.LQL_SAY;
const rowsOf = (counts) => Object.entries(counts).flatMap(([ph, n]) => Array.from({ length: n }, (_, i) => ({ id: ph + i, phase: ph })));
const G = (counts, order = STAGES) => LQL.lqlGroups(rowsOf(counts), order, label, SAY);
const openIds = (m) => Object.keys(m).filter((k) => m[k]);
const CORE = (o) => LF.leadsTableCore({ lq: true, glance: true, close: false, words: LF.LEADS_PLAN_WORDS, ...o });
const CARD_IDS = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit'];
const TAB_IDS = CARD_IDS.concat(['none', 'getting-info']);

// ══ The page functions as text ════════════════════════════════════════════════════════════════════════════════

test('page-script rules: no backtick, no dollar-brace, no backslash in any page function; each parses alone; the list is complete', () => {
  const all = LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart]);
  for (const f of all) {
    const src = f.toString();
    assert.ok(!/[`\\]/.test(src), f.name + ': backtick or backslash');
    assert.ok(!src.includes('${'), f.name + ': dollar-brace');
    assert.doesNotThrow(() => new vm.Script('(' + src + ')'), f.name + ' parses alone');
  }
  // they survive the trip through a template literal unchanged (what the page does)
  const text = all.map((f) => f.toString()).join('\n');
  // eslint-disable-next-line no-eval
  assert.equal(eval('`' + text + '`'), text);
  // every lql function this file exports is on the page (none forgotten), each once
  const exported = Object.keys(LQL).filter((k) => /^lql[A-Z]/.test(k) && typeof LQL[k] === 'function').sort();
  assert.deepEqual(all.map((f) => f.name).filter((n) => n !== 'lqLaneClass').sort(), exported);
  assert.equal(new Set(all.map((f) => f.name)).size, all.length);
  // every function a page function calls by an lql name is on the page
  const names = new Set(all.map((f) => f.name));
  for (const m of text.matchAll(/\b(lql[A-Z][A-Za-z]*)\(/g)) assert.ok(names.has(m[1]), m[1] + ' is called and must be on the page');
  // the old sheet row and its helpers are gone
  for (const gone of ['lqlTabKind', 'lqlSheetOk', 'lqlInSheet', 'lqlSheetCounts', 'lqlSheetsHtml', 'lqlShownTab', 'lqlSetSheet', 'lqlDrawSheets', 'lqlDrawChrome', 'SHEETS_HTML', 'ALLCOLS_BTN_HTML']) {
    assert.equal(LQL[gone], undefined, gone);
    assert.ok(!LQL.leadsPlanRowsJs({}).includes(gone), gone + ' is not on the page');
  }
  // the words and the settings that go into the page script are plain text
  for (const cfg of [{}, { close: true, glance: true, r3: 'Dec 15, 2026', owners: { 'no-fit': ['Zoë O’Neil'] } }]) {
    const json = LQL.cfgJson(cfg);
    assert.ok(!/[<\\`]|\$\{/.test(json));
    assert.doesNotThrow(() => JSON.parse(json));
  }
  assert.deepEqual(JSON.parse(LQL.cfgJson({ owners: { 'no-fit': ['<script>'] } })).owners, {}, 'a name that is not plain text drops the owner lines, never the page');
});

// ══ The pure rules ════════════════════════════════════════════════════════════════════════════════════════════

test('lqlGroups: one group per stage of the engine order (empty ones too), stable inside a group, an unknown stage in ONE last group, never dropped', () => {
  const rows = [{ id: 1, phase: 'expired' }, { id: 2, phase: 'new' }, { id: 3, phase: 'expired' }, { id: 4, phase: 'reminder3' }, { id: 5, phase: '' }, { id: 6, phase: 'new' },
    { id: 7, phase: 'constructor' }, { id: 8 }, { id: 9, phase: ' invite ' }];
  const g = LQL.lqlGroups(rows, STAGES, label, SAY);
  assert.deepEqual(g.map((x) => [x.key, x.title, x.rows.map((r) => r.id)]), [
    ['new', 'New', [2, 6]], ['invite', 'Invite sent', [9]], ['reminder1', '1st reminder', []], ['reminder2', '2nd reminder', []], ['expired', 'Expired', [1, 3]],
    ['~other', 'Other stage', [4, 5, 7, 8]]]);
  assert.equal(g.reduce((n, x) => n + x.rows.length, 0), rows.length, 'every row is in exactly one group');
  assert.deepEqual(g.map((x) => x.known), [true, true, true, true, true, false]);
  // 3rd reminder live = it is in the engine order → its own group between 2nd reminder and Expired; no "Other stage"
  const g3 = LQL.lqlGroups(rows.slice(0, 4), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'], label, SAY);
  assert.deepEqual(g3.map((x) => x.key), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired']);
  assert.deepEqual(g3[4].rows.map((r) => r.id), [4]);
  // no rows: the five empty groups, no "Other stage"
  assert.deepEqual(LQL.lqlGroups([], STAGES, label, SAY).map((x) => [x.key, x.rows.length]), STAGES.map((k) => [k, 0]));
  // the engine order IS the stage order: 5 stages; 6 with the 3rd reminder live
  assert.deepEqual(CORE().FACETS.phase.order, STAGES);
  assert.deepEqual(CORE({ r3: { from: 'Dec 15, 2026' } }).FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired']);
});

test('which groups start open (the owner\'s Q6 = A) on the day-one numbers: All and Not classified yet open only New; every other tab opens every stage with leads', () => {
  const day1 = {
    '': { new: 637, invite: 24, reminder2: 2, expired: 459 },
    none: { new: 403, invite: 18, reminder2: 2, expired: 369 },
    'urgent-unclear': { new: 193, invite: 6, expired: 90 },
    future: { new: 40 },
    'getting-info': { new: 1 },
    'urgent-ready': {}, 'standard-ready': {}, 'no-fit': {},
  };
  const want = { '': ['new'], none: ['new'], 'urgent-unclear': ['new', 'invite', 'expired'], future: ['new'], 'getting-info': ['new'], 'urgent-ready': [], 'standard-ready': [], 'no-fit': [] };
  for (const tab of Object.keys(day1)) {
    assert.deepEqual(LQL.lqlDefaultOpen(tab, G(day1[tab])), want[tab], 'default of ' + (tab || 'All'));
    assert.deepEqual(openIds(LQL.lqlOpenMap(tab, G(day1[tab]), {})), want[tab], 'open map of ' + (tab || 'All'));
  }
  // New is empty → the first stage that has leads (All and Not classified yet only)
  assert.deepEqual(LQL.lqlDefaultOpen('', G({ invite: 3, expired: 9 })), ['invite']);
  assert.deepEqual(LQL.lqlDefaultOpen('none', G({ expired: 9 })), ['expired']);
  assert.deepEqual(LQL.lqlDefaultOpen('', G({})), []);
  assert.deepEqual(LQL.lqlDefaultOpen('', G({ reminder3: 2 })), ['~other'], 'only an unknown stage has leads: it opens');
  // the Closed tab is "every other tab"
  assert.deepEqual(LQL.lqlDefaultOpen('closed', G({ new: 1, expired: 2 })), ['new', 'expired']);
  assert.equal(LQL.lqlTabKey(''), 'all');
  assert.equal(LQL.lqlTabKey('future'), 'future');
  assert.equal(LQL.lqlTabOf({ sel: { home: ['future'] } }), 'future');
  assert.equal(LQL.lqlTabOf({ sel: {} }), '');
});

test('lqlOpenMap: kept choices per group win over the default; a filter opens every group with a match; closes made under it are temporary; an empty stage is never open', () => {
  const g = G({ new: 5, invite: 2, expired: 7 });
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, {})), ['new']);
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, { kept: { new: false, expired: true } })), ['expired']);
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, { kept: { reminder1: true } })), ['new'], 'a kept "open" on an empty stage does not open it');
  assert.deepEqual(openIds(LQL.lqlOpenMap('urgent-unclear', g, {})), ['new', 'invite', 'expired']);
  assert.deepEqual(openIds(LQL.lqlOpenMap('urgent-unclear', g, { kept: { invite: false } })), ['new', 'expired']);
  // filtered: every group with a match is open whatever was kept; only this search's own closes apply
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, { filtered: true, kept: { new: false, invite: false, expired: false } })), ['new', 'invite', 'expired']);
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, { filtered: true, kept: { expired: false }, temp: { invite: false } })), ['new', 'expired']);
  // junk in the kept map is ignored
  assert.deepEqual(openIds(LQL.lqlOpenMap('', g, { kept: { new: 'no', invite: 1, expired: null } })), ['new']);
  // every group on screen has an answer
  assert.deepEqual(Object.keys(LQL.lqlOpenMap('', g, {})), STAGES);
});

test('parity with Client Master (the pinned clientMasterUi openMap / setOpen / normalizeKept): the same answers on every kept × temp × filtered case', () => {
  const three = G({ new: 5, invite: 2, expired: 7 }, ['new', 'invite', 'expired']);   // every group has rows, as Client Master's always do
  const cmGroups = three.map((g) => ({ key: g.key, title: g.title, rows: g.rows }));
  const VIEW = { key: 'v', label: 'V', by: 'stage' };                                 // a view tab: every group open by default
  const tri = [undefined, true, false];
  let n = 0;
  for (const a of tri) for (const b of tri) for (const c of tri) for (const d of tri) for (const e of tri) for (const f of tri) for (const filtered of [false, true]) {
    const mk = (x, y, z) => { const m = {}; if (x !== undefined) m.new = x; if (y !== undefined) m.invite = y; if (z !== undefined) m.expired = z; return m; };
    const o = { kept: mk(a, b, c), temp: mk(d, e, f), filtered, today: '2026-12-10' };
    assert.deepEqual(LQL.lqlOpenMap('urgent-unclear', three, o), CMU.openMap(VIEW, cmGroups, o), 'category tab ' + JSON.stringify(o));
    // All: Client Master's "newest month" falls back to the FIRST group when no title is a month — New, when New has leads
    assert.deepEqual(LQL.lqlOpenMap('', three, o), CMU.openMap(CMU.ALL_VIEW, cmGroups, o), 'All ' + JSON.stringify(o));
    n += 2;
  }
  assert.equal(n, 2916);
  const maps = [undefined, null, {}, { new: true }, { new: false, invite: true, x: 'junk', y: 1 }];
  for (const m of maps) for (const ids of [[], ['new'], ['invite', 'expired'], [3, null]]) for (const open of [true, false, undefined, 1]) {
    assert.deepEqual(LQL.lqlSetOpen(m, ids, open), CMU.setOpen(m, ids, open));
  }
  const junk = [undefined, null, 'x', 5, [], [1], {}, { all: { new: true, invite: 'x' }, none: null, x: [1], y: 'z', 'urgent-unclear': { expired: false } }];
  for (const j of junk) assert.deepEqual(LQL.lqlNormKept(j), CMU.normalizeKept(j));
  // the ONE deliberate difference: a stage heading with no lead exists on Leads (Client Master has no empty groups) and is never open
  const withEmpty = G({ new: 5, expired: 7 });
  assert.deepEqual(openIds(LQL.lqlOpenMap('urgent-unclear', withEmpty, { filtered: true })), ['new', 'expired']);
  assert.deepEqual(openIds(CMU.openMap(VIEW, withEmpty, { filtered: true })), STAGES, 'Client Master would call the empty ones open');
});

test('lqlHasFilter = any chip of the list (search, a flag, the dates, a column filter, the Stage chip) — never the tab; lqlFilterSig changes with each, not with the sort or letter case', () => {
  const LT = CORE({ now: () => Date.parse('2026-12-07T15:30:00Z') });
  const cases = [
    ['nothing', (s) => s, false],
    ['the tab alone', (s) => { s.sel.home = ['urgent-unclear']; return s; }, false],
    ['a search', (s) => { s.q = 'ann'; return s; }, true],
    ['a column filter', (s) => { s.sel.source = ['Website']; return s; }, true],
    ['the Stage chip', (s) => { s.sel.phase = ['new']; return s; }, true],
    ['Urgent only', (s) => { s.urgent = true; return s; }, true],
    ['Due today', (s) => { s.dueToday = true; return s; }, true],
    ['Plan not finished', (s) => { s.unfinished = true; return s; }, true],
    ['Review needed only', (s) => { s.review = true; return s; }, true],
    ['a Received range', (s) => { s.from = '2026-12-01'; s.to = '2026-12-07'; return s; }, true],
    ['a sort only', (s) => { s.sort = { key: 'name', dir: 'asc' }; return s; }, false],
  ];
  for (const [name, make, want] of cases) assert.equal(LQL.lqlHasFilter(LT, make(LT.emptyState())), want, name);
  assert.equal(LQL.lqlHasFilter(null, LT.emptyState()), false);
  const base = LT.emptyState(); base.q = 'Ann';
  const sig = (s, tab) => LQL.lqlFilterSig(LT, s, tab);
  const copy = (f) => { const s = JSON.parse(JSON.stringify(base)); f(s); return s; };
  const a = sig(base, '');
  assert.equal(sig(copy((s) => { s.q = 'ann'; }), ''), a, 'letter case');
  assert.equal(sig(copy((s) => { s.sort = { key: 'name', dir: 'asc' }; }), ''), a, 'the sort');
  assert.notEqual(sig(copy((s) => { s.q = 'anna'; }), ''), a, 'one more letter');
  assert.notEqual(sig(base, 'future'), a, 'the tab');
  assert.notEqual(sig(copy((s) => { s.urgent = true; }), ''), a, 'a flag');
  assert.notEqual(sig(copy((s) => { s.from = '2026-12-01'; }), ''), a, 'a date');
  assert.notEqual(sig(copy((s) => { s.sel.phase = ['new']; }), ''), a, 'the Stage chip');
  assert.notEqual(sig(copy((s) => { s.sel.source = ['Website']; }), ''), sig(copy((s) => { s.sel.source = ['Referral']; }), ''), 'another choice of one filter');
});

test('a heading row: never tr.row; the chevron button with aria-expanded and the spoken name; the count; the hint; the stage colour; an empty stage is greyed and cannot open', () => {
  const stage = LQL.stageCfg('');
  const g = G({ new: 403, invite: 1 });
  const open = LQL.lqlGroupHead(g[0], true, 7, stage, false, SAY), shut = LQL.lqlGroupHead(g[1], false, 7, stage, false, SAY), zero = LQL.lqlGroupHead(g[2], false, 7, stage, false, SAY);
  assert.match(open, /^<tr class="lql-grp open tone-blue" data-gk="new"><td colspan="7"><span class="lql-grp-t">/);
  assert.ok(!/class="[^"]*\brow\b/.test(open + shut + zero), 'no heading is class row');
  assert.match(open, /<button type="button" class="lql-grp-b" data-gk="new" aria-expanded="true" aria-label="New, 403 leads, open — press to close">/);
  assert.match(open, /<span class="lql-chev" aria-hidden="true"><\/span><span><b>New<\/b> · <span class="lql-grp-n">403<\/span>/);
  assert.match(open, /<span class="lql-grp-h">No booking invite sent yet \(or it did not go out\)<\/span>/);
  assert.match(shut, /class="lql-grp shut tone-blue"/);
  assert.match(shut, /aria-expanded="false" aria-label="Invite sent, 1 lead, closed — press to open"/);
  assert.match(zero, /class="lql-grp zero tone-amber"/);
  assert.match(zero, /class="lql-grp-b" data-gk="reminder1" disabled aria-label="1st reminder, no leads"/);
  assert.ok(!zero.includes('aria-expanded'), 'an empty stage: nothing to open');
  // while a search or filter is on, an empty stage says "no match" (its leads are only filtered out)
  assert.match(LQL.lqlGroupHead(g[2], false, 7, stage, true, SAY), /aria-label="1st reminder, no match"/);
  assert.equal(LQL.lqlGroupLabel('New', 1, true, false, SAY), 'New, 1 lead, open — press to close');
  assert.equal(LQL.lqlGroupLabel('New', 2, false, true, SAY), 'New, 2 leads, closed — press to open');
  assert.equal(LQL.lqlGroupLabel('Expired', 0, false, false, SAY), 'Expired, no leads');
  assert.equal(LQL.lqlGroupLabel('Expired', 0, false, true, SAY), 'Expired, no match');
  // the colours: blue New / Invite sent, amber reminders, red Expired; the 3rd reminder amber when live; unknown grey + the refresh words
  assert.deepEqual(STAGES.map((k) => LQL.lqlStageTone(k, stage)), ['blue', 'blue', 'amber', 'amber', 'red']);
  assert.deepEqual(Object.keys(stage.tones), STAGES);
  assert.equal(LQL.lqlStageTone('reminder3', stage), 'grey', 'not live: a stage the page does not know');
  assert.equal(LQL.lqlStageTone('new', { tones: { new: 'url(x)' } }), 'grey', 'only a known colour name reaches a class');
  const s3 = LQL.stageCfg('Dec 15, 2026');
  assert.equal(LQL.lqlStageTone('reminder3', s3), 'amber');
  assert.equal(s3.hints.expired, 'No booking 7 days after the first invite (9 days for invites first sent on or after Dec 15, 2026)');
  assert.equal(s3.hints.reminder3, 'The third reminder went out (7 days after the invite)');
  assert.equal(stage.hints.expired, 'No booking 7 days after the first invite');
  // the hints are the list's own (the stage tabs' hover hints of the old page), never typed again
  assert.deepEqual(stage.hints, Object.fromEntries(STAGES.map((k) => [k, LF.leadsTableOpts().quick.hints[k]])));
  const other = LQL.lqlGroups([{ id: 1, phase: 'reminder3' }], STAGES, label, SAY).pop();
  assert.match(LQL.lqlGroupHead(other, true, 7, stage, false, SAY), /class="lql-grp open tone-grey" data-gk="~other".*<span class="lql-grp-h">This page has changed\. Refresh it\.<\/span>/);
  // a hostile title cannot break out of the heading
  assert.ok(!LQL.lqlGroupHead({ key: 'x"><img>', title: '<b>&"', rows: [{}], known: true }, true, 7, stage, false, SAY).includes('<img>'));
});

test('the stage buttons: one per stage with its number, zeros disabled, ending in "All stages" (the tab\'s number); no "Close all"', () => {
  const stage = LQL.stageCfg('');
  const g = G({ new: 403, invite: 18, reminder2: 2, expired: 369 });
  const html = LQL.lqlStripHtml(g, 792, stage, false, SAY);
  const btns = [...html.matchAll(/<button type="button" class="([^"]*)"( data-go="([^"]*)")?( data-all="(\d)")?( disabled)? title="([^"]*)">([^<]*)<b>(\d+)<\/b><\/button>/g)];
  assert.equal(btns.map((m) => m[0]).join(''), html, 'nothing but these buttons');
  assert.deepEqual(btns.map((m) => m[8].trim() + ' ' + m[9] + (m[6] ? ' (disabled)' : '')),
    ['New 403', 'Invite sent 18', '1st reminder 0 (disabled)', '2nd reminder 2', 'Expired 369', 'All stages 792']);
  assert.deepEqual(btns.map((m) => m[7]), ['Go to this group in the list (opens it if it is closed)', 'Go to this group in the list (opens it if it is closed)', 'No leads at this stage',
    'Go to this group in the list (opens it if it is closed)', 'Go to this group in the list (opens it if it is closed)', 'Open every group in the list']);
  assert.equal(btns[5][5], '1');
  assert.ok(!/Close all/i.test(html) && !html.includes('data-all="0"'), 'no "Close all" (not in the approved look)');
  assert.equal(g.reduce((n, x) => n + x.rows.length, 0), 792, 'the stage numbers add up to the tab number');
  assert.match(LQL.lqlStripHtml(g, 792, stage, true, SAY), /data-go="reminder1" disabled title="No match at this stage"/);
  assert.match(html, /class="lql-st tone-red" data-go="expired"/);
  assert.match(html, /class="lql-st tone-amber zero" data-go="reminder1"/);
});

test('the words of a list with no rows: each case of the table, word for word', () => {
  const how = R.HOME_HOW['urgent-ready'];
  const E = (i) => LQL.lqlEmptyWords(i, SAY);
  const none = { go: '', goText: '' };
  assert.deepEqual(E({ any: false }), { text: 'No leads awaiting booking — new intake submissions land here.', ...none });
  // All, and no open lead
  assert.deepEqual(E({ any: true, tab: '', tabTotal: 0, inClosed: 0 }), { text: 'No open leads on this list.', ...none });
  assert.deepEqual(E({ any: true, tab: '', tabTotal: 0, inClosed: 3 }), { text: 'No open leads on this list. 3 closed leads are under Closed.', ...none });
  assert.deepEqual(E({ any: true, tab: '', tabTotal: 0, inClosed: 1 }), { text: 'No open leads on this list. 1 closed lead is under Closed.', ...none });
  // Not classified yet, empty
  assert.deepEqual(E({ any: true, tab: 'none', tabTotal: 0, none: 0 }), { text: 'No leads here: every lead on this list has a category.', ...none });
  // any other tab with no lead
  assert.deepEqual(E({ any: true, tab: 'urgent-ready', tabTotal: 0, how, none: 792, inAll: 0, inClosed: 0 }),
    { text: 'No leads here yet. A lead comes here when someone saves its Lead plan as Urgent and Ready now. 792 leads are not classified yet.', go: 'none', goText: 'Go to Not classified yet' });
  assert.deepEqual(E({ any: true, tab: 'urgent-ready', tabTotal: 0, how, none: 1 }),
    { text: 'No leads here yet. A lead comes here when someone saves its Lead plan as Urgent and Ready now. 1 lead is not classified yet.', go: 'none', goText: 'Go to Not classified yet' });
  assert.deepEqual(E({ any: true, tab: 'urgent-ready', tabTotal: 0, how, none: 0 }), { text: 'No leads here yet. ' + how, ...none }, 'nothing to go to: no sentence, no button');
  assert.deepEqual(E({ any: true, tab: 'closed', tabTotal: 0, how: R.HOME_HOW.closed, none: 792, inAll: 0, inClosed: 0 }),
    { text: 'No leads here yet. A lead comes here when someone closes it in its Lead plan.', ...none }, 'never on Closed');
  // the tab has leads, none match, All would show some
  assert.deepEqual(E({ any: true, tab: 'future', tabTotal: 40, inAll: 2, inClosed: 0 }), { text: 'No match in this category — 2 elsewhere on the list.', go: 'all', goText: 'Show them in All' });
  assert.deepEqual(E({ any: true, tab: 'future', tabTotal: 40, inAll: 1, inClosed: 5 }), { text: 'No match in this category — 1 elsewhere on the list.', go: 'all', goText: 'Show it in All' });
  assert.equal(E({ any: true, tab: 'closed', tabTotal: 3, inAll: 1, inClosed: 0 }).goText, 'Show it in All', 'on Closed, a match elsewhere');
  // a category, none match, All would show none, closed leads match
  assert.deepEqual(E({ any: true, tab: 'future', tabTotal: 40, inAll: 0, inClosed: 1 }), { text: 'No match in this category. 1 match under Closed.', go: 'closed', goText: 'Show Closed' });
  assert.deepEqual(E({ any: true, tab: 'future', tabTotal: 40, inAll: 0, inClosed: 2 }), { text: 'No match in this category. 2 matches under Closed.', go: 'closed', goText: 'Show Closed' });
  // All, none match, closed leads match
  assert.deepEqual(E({ any: true, tab: '', tabTotal: 1122, inAll: 0, inClosed: 1 }), { text: 'No leads match your filters. 1 more match under Closed.', go: 'closed', goText: 'Show Closed' });
  assert.deepEqual(E({ any: true, tab: '', tabTotal: 1122, inAll: 0, inClosed: 2 }), { text: 'No leads match your filters. 2 more matches under Closed.', go: 'closed', goText: 'Show Closed' });
  // anything else
  assert.deepEqual(E({ any: true, tab: 'future', tabTotal: 40, inAll: 0, inClosed: 0 }), { text: 'No leads match your filters.', ...none });
  assert.deepEqual(E({ any: true, tab: 'closed', tabTotal: 3, inAll: 0, inClosed: 2 }), { text: 'No leads match your filters.', ...none }, 'on Closed the closed matches are this tab\'s own');
});

test('the lines\' words: where the leads came from, the closed pointer, the grey line, the owner line, the consent line; every sentence fills in from ONE place', () => {
  const FROM = ' (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).';
  assert.equal(LQL.lqlFromLine([{ review: true }], SAY), 'An automatic review is open on 1 of the 1 lead listed here' + FROM);
  assert.equal(LQL.lqlFromLine([{ review: true }, { review: false }, {}, { review: 'yes' }], SAY), 'An automatic review is open on 1 of the 4 leads listed here' + FROM, 'a hand-placed lead is in the M, not the N');
  assert.equal(LQL.lqlFromLine([{ review: true }, { review: true }], SAY), 'An automatic review is open on 2 of the 2 leads listed here' + FROM);
  assert.equal(LQL.lqlFromLine([], SAY), '');
  assert.equal(LQL.lqlClosedLine(0, SAY), '');
  assert.equal(LQL.lqlClosedLine(1, SAY), '1 lead was closed as not eligible or not viable — see Closed');
  assert.equal(LQL.lqlClosedLine(3, SAY), '3 leads were closed as not eligible or not viable — see Closed');
  const MORE = '<span class="lql-sum-more"> All shows every category together. Numbers count records; one person can have more than one record.</span>';
  assert.equal(LQL.lqlSumLine(0, false, SAY), 'Each lead has one place on this list.' + MORE);
  assert.equal(LQL.lqlSumLine(1, false, SAY), 'Each lead has one place on this list.' + MORE + ' 1 Not Wanted lead is only under All.');
  assert.equal(LQL.lqlSumLine(3, true, SAY), 'Each lead has one place on this list.' + MORE + ' 3 Not Wanted leads are only under All. Closed leads are not in All.');
  assert.equal(LQL.lqlSumLine(0, true, SAY), 'Each lead has one place on this list.' + MORE + ' Closed leads are not in All.');
  assert.equal(LQL.lqlNoteHtml('no-fit'), LQL.NOFIT_NOTE);
  assert.equal(LQL.NOFIT_NOTE, 'No marketing consent is collected yet. Check before adding anyone to a newsletter.');
  for (const t of ['', 'none', 'future', 'closed']) assert.equal(LQL.lqlNoteHtml(t), '');
  assert.equal(LQL.lqlOwnerLine('urgent-ready', { 'urgent-ready': ['A<b>', 'O"N'] }), 'Owner: A&lt;b&gt;, O&quot;N');
  assert.equal(LQL.lqlOwnerLine('', { '': ['X'] }), '', 'never on All');
  assert.equal(LQL.lqlOwnerLine('future', { future: [] }), '');
  assert.equal(LQL.lqlOwnerLine('toString', {}), '');
  // lqlFill: every {key}, more than once, nothing else touched
  assert.equal(LQL.lqlFill('{n} of {m}, {n} again, {x}', { n: 2, m: 5 }), '2 of 5, 2 again, {x}');
  assert.equal(LQL.lqlFill(undefined, { n: 1 }), '');
  // ONE place: every sentence the page functions print is in LQL_SAY (they carry no sentence of their own) …
  const src = LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart]).map((f) => f.toString()).join('\n');
  for (const [k, v] of Object.entries(SAY)) {
    assert.equal(typeof v, 'string', k);
    assert.ok(!/[<>"\\`]|\$\{/.test(v), k + ': plain words');
    if (v.length >= 12) assert.ok(!src.includes(v.replace(/\{[a-z]+\}/g, '').trim().slice(0, 24)), k + ' is not typed again inside a function');
    assert.ok(src.includes('.' + k), k + ' is used');
  }
  // … and it reaches the page inside the page's words
  assert.equal(LQL.LQL_WORDS.say, SAY);
  assert.deepEqual(JSON.parse(LQL.cfgJson({})).words.say, SAY);
  assert.equal(LQL.LQL_WORDS.homes, R.HOME_WORDS, 'the tab words are the rules\' own, never copied');
  // the words of this file, word for word (DRAFTS until the owner approves them — a change here is one edit and this list)
  assert.deepEqual(LQL.LQL_PAGE_WORDS, {
    caption: 'Leads by category',
    stages: 'Stages in this category: press a stage to go to its group',
    sentence: ' The cards at the top sort the leads by category, from each lead’s Lead plan and Outcome.',
    stageWord: 'groups',
    dueBtn: 'Due today',
    dueTip: 'Show only the leads with something due today, in the category on view. Press again to show every lead.',
    exportTip: 'Download the leads of the category on view (every stage group, open or closed, with your search and filters)',
    exportNarrow: 'a category, a search or a filter',
  });
  assert.deepEqual([SAY.grpExport, SAY.grpExportTip, SAY.grpExportName], ['Export', 'Download this group only (with your search and filters) as an Excel file', 'Export {title}, {count}']);
  assert.equal(LQL.LQL_PAGE_WORDS.dueBtn, LF.LEADS_PLAN_SAY.dueToday, 'the button and its chip say the same words (two files: change both together)');
  assert.deepEqual([SAY.otherStage, SAY.changed, SAY.stAll, SAY.stAllTip, SAY.stGo, SAY.goNone, SAY.showClosed],
    ['Other stage', 'This page has changed. Refresh it.', 'All stages', 'Open every group in the list', 'Go to this group in the list (opens it if it is closed)', 'Go to Not classified yet', 'Show Closed']);
});

// ══ The page ══════════════════════════════════════════════════════════════════════════════════════════════════

test('opens on All with only New open; every heading is there; the numbers count every matching lead, open or closed; the stage buttons carry the same numbers', async () => {
  const p = await leadsPage();
  assert.equal(p.curTab(), '', 'the All tab');
  assert.deepEqual(Object.keys(p.state()), STAGES);
  assert.deepEqual(p.openKeys(), ['new']);
  const inAll = p.list;   // closing is off: no lead is kept apart
  for (const k of STAGES) assert.equal(p.headN(k), count(inAll, (r) => r.phase === k), 'heading number of ' + k);
  assert.equal(p.shownIds().length, count(inAll, (r) => r.phase === 'new'), 'only the rows of the open group are drawn');
  assert.equal(STAGES.reduce((n, k) => n + p.headN(k), 0), p.tabN(''), 'the group numbers add up to the tab number');
  assert.equal(words(p.$('q-count')), '(' + inAll.length + ')', 'the count beside "Awaiting booking": every lead of the tab');
  assert.equal(p.kept(), undefined, 'nothing is written by just looking');
  // each lead is under one tab; Not Wanted leads are under All only, in their stage group
  const notWanted = p.byHome('not-wanted');
  assert.ok(notWanted.length >= 1);
  assert.equal(TAB_IDS.reduce((n, id) => n + p.tabN(id), 0) + notWanted.length, p.tabN(''));
  assert.deepEqual(p.tabs().map((b) => b.getAttribute('data-quick')), TAB_IDS.concat(['']));
  assert.ok(notWanted.filter((r) => r.phase === 'new').every((r) => p.shownIds().includes(String(r.id))), 'a Not Wanted lead is in its stage group under All');
  // the stage row above the table: the same numbers, zeros disabled, ending in All stages = the tab number
  assert.deepEqual(p.strip().map((b) => words(b) + (b.hasAttribute('disabled') ? ' (disabled)' : '')),
    STAGES.map((k) => TITLES[k] + ' ' + p.headN(k) + (p.headN(k) ? '' : ' (disabled)')).concat(['All stages ' + p.tabN('')]));
  assert.equal(p.$('q-stage').hidden, false);
  assert.equal(p.$('q-stage').getAttribute('role'), 'group');
  assert.equal(p.$('q-stage').getAttribute('aria-label'), 'Stages in this category: press a stage to go to its group');
  assert.equal(p.$('q-cat').getAttribute('aria-label'), 'Leads by category');
  assert.equal(p.$('q-cat').getAttribute('role'), 'tablist');
  // the old stage tab row's box is still in the page, empty (and hidden by the page's CSS)
  assert.equal(p.$('q-phase').querySelectorAll('button').length, 0);
  assert.ok(p.html.includes('#q-phase { display:none; }'));
  // Export's list: every matching lead of the category on view — the closed groups too — named by the category
  assert.deepEqual(p.SHOWN().slice().sort(), inAll.map((r) => String(r.id)).sort());
  assert.ok(p.SHOWN().length > p.shownIds().length, 'more than what is drawn');
  assert.equal(p.SHOWN_TAB(), 'All');
  p.tab('future').click();
  assert.deepEqual(p.SHOWN().slice().sort(), p.byHome('future').map((r) => String(r.id)).sort());
  assert.equal(p.SHOWN_TAB(), 'Future potential');
});

test('every tab: its default (Q6 = A); the group numbers add up to the tab number; an empty stage is greyed and cannot open; an empty tab has no headings', async () => {
  const p = await leadsPage();
  for (const b of p.tabs().map((x) => x.getAttribute('data-quick'))) {
    p.tab(b).click();
    const mine = b === '' ? p.list : p.byHome(b);
    assert.equal(p.tabN(b), mine.length, b);
    if (!mine.length) { assert.equal(p.heads().length, 0, b + ': an empty tab has no headings'); continue; }
    const st = p.state(), withLeads = p.withLeads();
    const want = (b === '' || b === 'none') ? [withLeads.includes('new') ? 'new' : withLeads[0]] : withLeads;
    assert.deepEqual(p.openKeys(), want, 'default open of ' + (b || 'All'));
    assert.equal(Object.keys(st).reduce((n, k) => n + p.headN(k), 0), p.tabN(b), 'adds up: ' + (b || 'All'));
    assert.equal(words(p.$('q-count')), '(' + mine.length + ')');
    for (const k of Object.keys(st).filter((x) => st[x] === 'zero')) {
      assert.equal(p.headN(k), 0);
      assert.ok(p.headBtn(k).hasAttribute('disabled') && !p.headBtn(k).hasAttribute('aria-expanded'));
      p.click(p.head(k));   // a press on the line (a disabled button takes no click)
      assert.equal(p.state()[k], 'zero', 'a press on an empty heading does nothing');
      assert.ok(p.stripBtn(k).hasAttribute('disabled'));
      p.stripBtn(k).onclick();   // even if something calls it
      assert.equal(p.state()[k], 'zero');
    }
    assert.equal(p.kept(), undefined, 'defaults are never written');
  }
  // the fixture has tabs of both kinds with leads in two stages
  p.tab('standard-ready').click();
  assert.deepEqual(p.openKeys(), ['new', 'reminder1']);
  p.tab('none').click();
  assert.deepEqual([p.openKeys(), p.withLeads()], [['new'], ['new', 'expired']]);
});

test('New is empty on All / Not classified yet: the first stage that has leads opens', async () => {
  const p = await leadsPage({ rows: (all) => all.filter((r) => r.phase !== 'new') });
  assert.deepEqual([p.curTab(), p.withLeads(), p.openKeys()], ['', ['reminder1', 'expired'], ['reminder1']]);
  p.tab('none').click();
  assert.deepEqual([p.withLeads(), p.openKeys()], [['expired'], ['expired']]);
  p.tab('future').click();
  assert.deepEqual(p.openKeys(), ['expired']);
});

test('a heading opens and closes its group (the whole line, and Enter / Space on its button); kept per tab; a reload and another tab keep it; a new session = the defaults', async () => {
  const p = await leadsPage();
  const total = p.tabN('');
  p.click(p.headBtn('expired'));                      // the button: the click reaches the heading line (Enter / Space arrive the same way)
  assert.deepEqual(p.openKeys(), ['new', 'expired']);
  assert.equal(p.headBtn('expired').getAttribute('aria-expanded'), 'true');
  assert.match(p.headBtn('expired').getAttribute('aria-label'), /^Expired, \d+ leads?, open — press to close$/);
  assert.equal(p.doc.activeElement, null, 'nothing had the focus: none is given');
  assert.deepEqual(p.kept(), { all: { expired: true } });
  p.click(p.head('new').querySelector('td'));         // anywhere on the line
  assert.deepEqual(p.openKeys(), ['expired']);
  assert.equal(p.headBtn('new').getAttribute('aria-expanded'), 'false');
  assert.match(p.headBtn('new').getAttribute('aria-label'), /^New, \d+ leads, closed — press to open$/);
  assert.deepEqual(p.kept(), { all: { expired: true, new: false } });
  assert.equal(words(p.$('q-count')), '(' + total + ')', 'closing a group changes no number');
  assert.equal(p.tabN(''), total);
  assert.equal(p.nav.href, '', 'a heading is not a lead: no page change');
  // another tab has its own choices; coming back finds All as it was left
  p.tab('future').click();
  assert.deepEqual(p.openKeys(), ['new', 'expired']);
  p.click(p.head('new'));
  assert.deepEqual(p.kept(), { all: { expired: true, new: false }, future: { new: false } });
  p.tab('').click();
  assert.deepEqual(p.openKeys(), ['expired']);
  // a reload (same browser tab): the kept choices and the kept tab come back
  const again = await leadsPage({ session: { ...p.ss.m } });
  assert.equal(again.curTab(), '');
  assert.deepEqual(again.openKeys(), ['expired']);
  again.tab('future').click();
  assert.deepEqual(again.openKeys(), ['expired']);
  const onFuture = await leadsPage({ session: { ...again.ss.m } });
  assert.deepEqual([onFuture.curTab(), onFuture.openKeys()], ['future', ['expired']], 'the kept tab and its own choices');
  // a new browser tab (empty session): the defaults
  assert.deepEqual((await leadsPage()).openKeys(), ['new']);
  // keys: everything this page keeps for the session carries the Sign Out prefix; the old page's keys are never written
  assert.deepEqual(Object.keys(p.ss.m).sort(), ['tdot_list_leads_cat', 'tdot_list_leads_groups', 'tdot_list_leads_plan_v1']);
  for (const k of Object.keys(p.ss.m)) assert.ok(k.startsWith(LIST_STATE_KEYS_PREFIX), k);
  assert.deepEqual(Object.keys(p.ls.m), [], 'nothing per computer until "All columns" is pressed');
  const src = LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart]).map((f) => f.toString()).join('\n');
  assert.ok(!src.includes('tdot_list_leads_sheet') && !p.html.includes('tdot_list_leads_sheet'), 'the old sheet keys are not on the page');
  assert.ok(src.includes("'tdot_leads_allcols'") && !'tdot_leads_allcols'.startsWith(LIST_STATE_KEYS_PREFIX), 'the column choice holds no client data: kept per computer');
});

test('the focus over a redraw: on a heading button it stays there — after open / close with the keyboard and after the rows are set again — and the focused node is in the document', async () => {
  const p = await leadsPage();
  const b = p.headBtn('expired');
  b.focus();
  p.click(b);                                          // Enter / Space on the button
  assert.deepEqual(p.openKeys(), ['new', 'expired']);
  assert.notEqual(p.doc.activeElement, b, 'the old button is gone with the old rows');
  assert.equal(p.doc.activeElement, p.headBtn('expired'), 'the focus is on the heading button that is in the page now');
  assert.ok(p.attached(p.doc.activeElement));
  p.click(p.doc.activeElement);
  assert.deepEqual(p.openKeys(), ['new']);
  assert.equal(p.doc.activeElement, p.headBtn('expired'));
  assert.ok(p.attached(p.doc.activeElement));
  // new data (the page reads the list again)
  p.load(p.list.slice());
  assert.equal(p.doc.activeElement, p.headBtn('expired'));
  assert.ok(p.attached(p.doc.activeElement));
  // a filter redraw through the engine
  p.search('Person');
  assert.equal(p.doc.activeElement, p.headBtn('expired'));
  assert.ok(p.attached(p.doc.activeElement));
  // the focus is never taken from somewhere else: with it on the search box a redraw leaves it there
  p.$('q-search').focus();
  p.click(p.head('new'));
  assert.equal(p.doc.activeElement, p.$('q-search'));
});

test('signed out: open / close still works on screen, nothing is written; junk in the kept key never breaks the page', async () => {
  const p = await leadsPage({ signedOut: true });
  p.click(p.head('expired'));
  assert.deepEqual(p.openKeys(), ['new', 'expired']);
  p.stripAll().onclick();
  assert.deepEqual(p.openKeys(), p.withLeads());
  p.$('btn-allcols').click();
  assert.equal(p.heading().length, 13, 'All columns works on screen');
  assert.deepEqual(p.ss.m, {}, 'no session key at all');
  assert.deepEqual(p.ls.m, {}, 'no key per computer');
  const j = await leadsPage({ session: { tdot_list_leads_groups: '{"all":{"new":"x","expired":true},"none":[1],"x":5' } });
  assert.deepEqual(j.openKeys(), ['new'], 'not JSON: the defaults');
  const j2 = await leadsPage({ session: { tdot_list_leads_groups: '{"all":{"new":"x","expired":true},"none":[1],"x":5}' } });
  assert.deepEqual(j2.openKeys(), ['new', 'expired'], 'only the true / false choices are read');
  j2.tab('none').click();
  assert.deepEqual(j2.openKeys(), ['new']);
});

test('a search or any filter: every group with a match is open; a close made then is only for that search; a sort does not reset it; clearing brings the kept choices back', async () => {
  const p = await leadsPage();
  p.click(p.head('new'));                                   // kept: New closed on All
  assert.deepEqual(p.openKeys(), []);
  const keptBefore = JSON.stringify(p.kept());
  p.search('Person');
  const hit = p.withLeads();
  assert.ok(hit.length >= 2, 'the search finds leads in several stages');
  assert.deepEqual(p.openKeys(), hit, 'every group with a match is open — the kept close does not hide a match');
  assert.equal(p.shownIds().length, p.tabN(''), 'every match is on screen');
  p.click(p.head(hit[0]));                                  // closed under this search
  assert.deepEqual(p.openKeys(), hit.slice(1));
  assert.equal(JSON.stringify(p.kept()), keptBefore, 'a choice under a search is not kept');
  p.st().sort = { key: 'name', dir: 'asc' }; p.apply('sort');
  assert.deepEqual(p.openKeys(), hit.slice(1), 'a sort is not another search');
  p.search('Person 5');
  assert.deepEqual(p.openKeys(), p.withLeads(), 'another search: the temporary close is forgotten');
  p.search('');
  assert.deepEqual(p.openKeys(), [], 'cleared: the kept choices are back');
  // a flag, a column filter, the Stage chip: each is "a filter"
  p.set((s) => { s.sel.phase = ['expired']; });
  assert.equal(words(p.$('q-chips')).replace(/×/g, '').replace(/\s+/g, ' ').trim(), 'Stage: Expired Clear filters');
  assert.deepEqual(p.openKeys(), ['expired'], 'the Stage chip: Expired opens by itself although All starts on New only');
  assert.equal(p.shownIds().length, p.tabN(''), 'the list length equals the number');
  p.$('q-chips').querySelector('[data-clearall]').onclick();
  assert.deepEqual(p.openKeys(), [], 'Clear filters: the Stage chip is gone and the kept choices are back');
  assert.equal(p.st().sel.phase, undefined);
  for (const flag of ['urgent', 'review', 'dueToday', 'unfinished']) {
    p.set((s) => { s[flag] = true; });
    assert.ok(p.withLeads().length >= 1, flag);
    assert.deepEqual(p.openKeys(), p.withLeads(), flag + ': a flag opens the groups with a match');
    p.clear();
  }
  p.set((s) => { s.sel.lane = ['blue']; });
  assert.deepEqual(p.openKeys(), p.withLeads(), 'a column filter');
});

test('the stage buttons (Q5 = A): a press opens that group, goes to its heading and focuses it — never closes another; "All stages" opens every group; the focus is kept; hidden over an empty list', async () => {
  const p = await leadsPage();
  assert.deepEqual(p.openKeys(), ['new']);
  p.stripBtn('expired').onclick();
  assert.deepEqual(p.openKeys(), ['new', 'expired'], 'New stays open');
  assert.equal(p.doc.activeElement, p.headBtn('expired'), 'the focus is on the heading button');
  assert.equal(p.doc.activeElement.className, 'lql-grp-b');
  assert.ok(p.attached(p.doc.activeElement));
  p.stripBtn('expired').onclick();
  assert.deepEqual(p.openKeys(), ['new', 'expired'], 'a second press does not close it');
  p.stripBtn('reminder1').onclick();
  assert.deepEqual(p.openKeys(), ['new', 'reminder1', 'expired']);
  assert.equal(p.doc.activeElement, p.headBtn('reminder1'));
  assert.deepEqual(FOCUS.scrolled, [['expired', 'center'], ['expired', 'center'], ['reminder1', 'center']], 'each press brings the heading into view');
  // the heading keeps the focus when it is closed with the keyboard
  p.click(p.headBtn('reminder1'));
  assert.deepEqual(p.openKeys(), ['new', 'expired']);
  assert.equal(p.doc.activeElement, p.headBtn('reminder1'), 'the heading keeps the focus after it closed');
  // All stages: every group that has leads; the button keeps the focus through the redraw
  p.click(p.head('new'));
  assert.deepEqual(p.openKeys(), ['expired']);
  p.stripAll().focus(); p.stripAll().onclick();
  assert.deepEqual(p.openKeys(), p.withLeads(), 'All stages opens every group that has leads');
  assert.equal(p.shownIds().length, p.tabN(''), 'the whole tab is on screen');
  assert.equal(new Set(p.shownIds()).size, p.shownIds().length, 'each lead once (there is no "All" group)');
  assert.equal(p.doc.activeElement, p.stripAll());
  assert.ok(p.attached(p.doc.activeElement));
  assert.deepEqual(p.kept().all, { new: true, invite: true, reminder1: true, reminder2: true, expired: true }, 'kept for every stage, the empty ones too: a lead that arrives there later is on screen');
  // a stage button keeps the focus through a redraw too
  p.stripBtn('new').focus();
  p.load(p.list.slice());
  assert.equal(p.doc.activeElement, p.stripBtn('new'));
  assert.ok(p.attached(p.doc.activeElement));
  // the row ends in "All stages"; there is no "Close all"
  const last = p.strip()[p.strip().length - 1];
  assert.match(words(last), /^All stages \d+$/);
  assert.ok(!p.strip().some((b) => /Close all/i.test(words(b)) || b.getAttribute('data-all') === '0'));
  assert.ok(!/Close all/i.test(p.html), 'no "Close all" anywhere on the page');
  // hidden over an empty list
  p.search('zzzz-nobody');
  assert.equal(p.$('q-stage').hidden, true);
  assert.equal(p.strip().length, 0);
  p.search('');
  assert.equal(p.$('q-stage').hidden, false);
});

test('the words of a stage with no lead: "No leads at this stage" / "…, no leads" with no filter; "No match at this stage" / "…, no match" with a Stage chip, a search or a flag', async () => {
  const p = await leadsPage();
  const zeroBtn = () => p.strip().filter((b) => b.classList.contains('zero'));
  const zeroHead = () => p.heads().filter((h) => h.classList.contains('zero')).map((h) => h.querySelector('.lql-grp-b').getAttribute('aria-label'));
  assert.deepEqual(zeroBtn().map((b) => [b.getAttribute('data-go'), b.getAttribute('title')]), [['invite', 'No leads at this stage'], ['reminder2', 'No leads at this stage']]);
  assert.deepEqual(zeroHead(), ['Invite sent, no leads', '2nd reminder, no leads']);
  p.set((s) => { s.sel.phase = ['new']; });
  assert.equal(zeroBtn().length, 4);
  assert.ok(zeroBtn().every((b) => b.getAttribute('title') === 'No match at this stage'));
  assert.deepEqual(zeroHead(), ['Invite sent, no match', '1st reminder, no match', '2nd reminder, no match', 'Expired, no match']);
  p.clear();
  p.search('Person 503');
  assert.ok(zeroBtn().length === 4 && zeroBtn().every((b) => b.getAttribute('title') === 'No match at this stage'), 'a search');
  p.clear();
  p.set((s) => { s.urgent = true; });
  assert.ok(zeroBtn().length >= 2 && zeroBtn().every((b) => b.getAttribute('title') === 'No match at this stage'), 'a flag');
  assert.ok(zeroHead().every((t) => /, no match$/.test(t)));
  p.clear();
  assert.deepEqual(zeroHead(), ['Invite sent, no leads', '2nd reminder, no leads']);
});

test('inside a group the list\'s order is kept (a stable split): urgent leads first with the glance switch; the action order only while Due today or Plan not finished is on; a picked sort wins', async () => {
  const p = await leadsPage({ glance: true });
  p.stripAll().onclick();
  const byId = (id) => p.list.find((r) => String(r.id) === id);
  const d = p.drawn();
  for (const k of Object.keys(d)) {
    const mine = p.list.filter((r) => r.phase === k);
    assert.deepEqual(d[k].slice().sort(), mine.map((r) => String(r.id)).sort(), k + ': the same leads');
    const urgentFlags = d[k].map((id) => !!byId(id).urgent);
    assert.deepEqual(urgentFlags, urgentFlags.slice().sort((x, y) => Number(y) - Number(x)), k + ': urgent first');
    for (const u of [true, false]) {
      const dates = d[k].filter((id) => !!byId(id).urgent === u).map((id) => String(byId(id).createdAt));
      assert.deepEqual(dates, dates.slice().sort().reverse(), k + ': then newest first');
    }
  }
  assert.ok(d.new.some((id) => byId(id).urgent) && !byId(d.new[d.new.length - 1]).urgent, 'the fixture has urgent and other leads under New');
  // without the glance switch: newest first, urgent or not
  const q = await leadsPage();
  const dq = q.drawn().new.map((id) => String(q.list.find((r) => String(r.id) === id).createdAt));
  assert.deepEqual(dq, dq.slice().sort().reverse());
  // the action order while a flag is on (no sort picked): inside each group, the order of lqlActionSort
  for (const flag of ['dueToday', 'unfinished']) {
    p.clear();
    p.set((s) => { s[flag] = true; });
    const g = p.drawn();
    let seen = 0;
    for (const k of Object.keys(g)) {
      const want = LQL.lqlActionSort(p.list.filter((r) => g[k].includes(String(r.id)))).map((r) => String(r.id));
      assert.deepEqual(g[k], want, flag + ' / ' + k + ': the action order');
      seen += g[k].length;
    }
    assert.ok(seen >= 3 && seen === p.tabN(''), flag + ': every match is on screen');
  }
  // existing clients first while Plan not finished is on (521: Existing Client)
  assert.equal(p.drawn().new[0], '521');
  // a picked sort wins over the action order
  p.st().sort = { key: 'name', dir: 'asc' }; p.apply('sort');
  for (const [k, ids] of Object.entries(p.drawn())) {
    const names = ids.map((id) => String(byId(id).name).toLowerCase());
    assert.deepEqual(names, names.slice().sort(), k + ': A → Z inside the group');
  }
  // … and over urgent first
  p.clear();
  p.st().sort = { key: 'name', dir: 'asc' }; p.apply('sort');
  p.stripAll().onclick();
  for (const [k, ids] of Object.entries(p.drawn())) {
    const names = ids.map((id) => String(byId(id).name).toLowerCase());
    assert.deepEqual(names, names.slice().sort(), k + ': A → Z');
  }
  // the pure sort: stable, actionKey, then newest, then the higher id
  const rows = [{ id: '1', actionKey: '1|1|1|2', createdAt: '2026-12-01' }, { id: '2', actionKey: '0|1|1|2', createdAt: '2026-12-01' },
    { id: '3', actionKey: '1|1|1|2', createdAt: '2026-12-03' }, { id: '10', actionKey: '1|1|1|2', createdAt: '2026-12-01' }];
  assert.deepEqual(LQL.lqlActionSort(rows).map((r) => r.id), ['2', '3', '10', '1']);
});

test('rows and headings together in the table: a lead row still opens the lead, the delete button still deletes, a heading does neither; the cells agree', async () => {
  const p = await leadsPage();
  p.stripAll().onclick();
  const trs = p.$('qbody').querySelectorAll('tr');
  const rows = trs.filter((t) => t.classList.contains('row')), heads = trs.filter((t) => t.classList.contains('lql-grp'));
  assert.equal(heads.length, 5);
  assert.equal(rows.length + heads.length, trs.length);
  assert.ok(heads.every((h) => !h.classList.contains('row') && !h.hasAttribute('data-id')), 'no heading is tr.row');
  assert.equal(p.doc.querySelectorAll('tr.row').length, rows.length, 'tr.row finds the lead rows only');
  assert.equal(p.$('qbody').querySelectorAll('.del-btn').length, rows.length, 'one delete button per lead row, none on a heading');
  assert.ok(rows.every((r) => r.classList.contains('lql-in')), 'each lead row carries its group class');
  // delete: the document-level capture handler takes the click; the row's own click (open the lead) never runs
  const del = rows[0].querySelector('.del-btn');
  p.click(del);
  assert.deepEqual(plain(p.sb.DELETES), [{ leadId: rows[0].getAttribute('data-id'), recordOnly: false }]);
  assert.equal(p.nav.href, '', 'the delete click did not open the lead');
  // a heading: neither
  p.click(heads[0].querySelector('td'));
  assert.equal(p.nav.href, '');
  assert.equal(plain(p.sb.DELETES).length, 1);
  p.stripAll().onclick();
  // a cell: opens the lead
  const row = p.$('qbody').querySelectorAll('tr.row')[1];
  p.click(row.querySelector('td'));
  assert.equal(p.nav.href, '/admin/lead/' + row.getAttribute('data-id'));
  // the last row of each open group closes the block; each row carries its stage's colour
  const d = p.drawn(), now = p.$('qbody').querySelectorAll('tr.row');
  const last = now.filter((r) => r.classList.contains('lql-last')).map((r) => r.getAttribute('data-id'));
  assert.deepEqual(last, Object.keys(d).filter((k) => d[k].length).map((k) => d[k][d[k].length - 1]));
  assert.ok(now.filter((r) => d.expired.includes(r.getAttribute('data-id'))).every((r) => r.classList.contains('tone-red')));
  assert.ok(now.filter((r) => d.new.includes(r.getAttribute('data-id'))).every((r) => r.classList.contains('tone-blue')));
  // the header and every row agree on the number of cells; the heading spans them all
  const cols = p.heading().length;
  assert.ok(now.every((r) => r.querySelectorAll('td').length === cols));
  assert.ok(p.heads().every((h) => h.querySelector('td').getAttribute('colspan') === String(cols)));
});

test('a stage the page does not know: its rows sit in one last group "Other stage", never dropped; with the 3rd reminder live it is a group of its own between 2nd reminder and Expired, never a tab', async () => {
  const swap = (all) => all.map((r, i) => (i === 0 ? { ...r, phase: 'reminder3' } : r));
  const p = await leadsPage({ rows: swap });
  assert.deepEqual(Object.keys(p.state()), ['new', 'invite', 'reminder1', 'reminder2', 'expired', '~other']);
  assert.equal(p.headN('~other'), 1);
  assert.equal(words(p.head('~other')), 'Other stage · 1 This page has changed. Refresh it. Export');
  assert.ok(p.head('~other').classList.contains('tone-grey'));
  assert.equal(Object.keys(p.state()).reduce((n, k) => n + p.headN(k), 0), p.tabN(''), 'still adds up');
  p.stripBtn('~other').onclick();
  assert.deepEqual(p.drawn()['~other'], [String(p.list[0].id)]);
  assert.deepEqual(p.strip().map((b) => words(b).replace(/ \d+$/, '')), ['New', 'Invite sent', '1st reminder', '2nd reminder', 'Expired', 'Other stage', 'All stages']);
  // live: the engine order has it → a 6th heading in its place, amber, with its hint; the category tabs are unchanged
  const live = await leadsPage({ rows: swap, r3: true });
  assert.deepEqual(Object.keys(live.state()), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired']);
  assert.ok(live.head('reminder3').classList.contains('tone-amber'));
  assert.equal(live.headN('reminder3'), 1);
  // on All only New starts open: the hint is in the heading whether open or closed (a phone hides it on a closed one, by CSS)
  assert.equal(words(live.head('reminder3')), '3rd reminder · 1 The third reminder went out (7 days after the invite) Export');
  assert.equal(words(live.head('expired').querySelector('.lql-grp-h')), 'No booking 7 days after the first invite (9 days for invites first sent on or after Dec 15, 2026)');
  assert.deepEqual(live.tabs().map((b) => b.getAttribute('data-quick')), TAB_IDS.concat(['']), 'no reminder3 among the category tabs');
  assert.deepEqual(live.strip().map((b) => words(b).replace(/ \d+$/, '')), ['New', 'Invite sent', '1st reminder', '2nd reminder', '3rd reminder', 'Expired', 'All stages']);
  assert.ok(live.stripBtn('reminder3').classList.contains('tone-amber'));
  live.stripBtn('reminder3').onclick();
  assert.deepEqual(live.drawn().reminder3, [String(live.list[0].id)]);
  // not live: the words of the old page's stage hints
  assert.equal(words(p.head('expired').querySelector('.lql-grp-h')), 'No booking 7 days after the first invite');
  assert.equal(words(p.head('new').querySelector('.lql-grp-h')), 'No booking invite sent yet (or it did not go out)');
});

test('start: a kept stage this page no longer knows (the 3rd reminder switched off) is taken out of the Stage filter; a known one comes back as its chip', async () => {
  const kept = (phase) => ({ tdot_list_leads_plan_v1: JSON.stringify({ q: '', sel: { phase }, sort: { key: 'received', dir: 'desc' } }) });
  const a = await leadsPage({ session: kept(['reminder3']) });
  assert.equal(a.st().sel.phase, undefined);
  assert.equal(words(a.$('q-chips')), '', 'no chip');
  assert.equal(a.tabN(''), a.list.length, 'nothing is filtered out');
  const b = await leadsPage({ session: kept(['reminder3', 'expired']) });
  assert.deepEqual(plain(b.st().sel.phase), ['expired']);
  assert.deepEqual(b.openKeys(), ['expired']);
  const c = await leadsPage({ session: kept(['reminder3']), r3: true });
  assert.deepEqual(plain(c.st().sel.phase), ['reminder3'], 'live: the stage is known and stays');
});

test('closing on: Closed is a tab after All with the same stage groups and the Closed column; a closed lead is never in All; closed then Not Wanted is under All', async () => {
  const p = await leadsPage({ close: true });
  const closed = p.byHome('closed');
  assert.deepEqual(closed.map((r) => r.id), ['513'], 'the fixture has one closed lead');
  assert.equal(p.LQL().close, true, 'the page was built with closing on');
  assert.deepEqual(p.tabs().map((b) => b.getAttribute('data-quick')), TAB_IDS.concat(['', 'closed']));
  assert.equal(p.tabN(''), p.list.length - closed.length);
  assert.equal(TAB_IDS.reduce((n, id) => n + p.tabN(id), 0) + p.byHome('not-wanted').length, p.tabN(''), 'Closed is not part of All');
  p.stripAll().onclick();
  assert.ok(!p.shownIds().includes('513'), 'a closed lead is never in All');
  assert.ok(p.shownIds().includes('514'), 'closed then Not Wanted: under All, in its stage group');
  assert.ok(!p.headText().includes('Closed'));
  for (const id of TAB_IDS) { p.tab(id).click(); assert.ok(!p.shownIds().includes('513') && !p.SHOWN().includes('513'), id); }
  p.tab('closed').click();
  assert.deepEqual(Object.keys(p.state()), STAGES, 'the same stage groups');
  assert.deepEqual(p.openKeys(), p.withLeads(), 'Closed starts with every stage that has leads open');
  assert.deepEqual(p.shownIds(), ['513']);
  assert.equal(words(p.$('q-count')), '(1)');
  assert.deepEqual(p.headText(), ['Lead', 'Received', 'Source / Reference', 'Priority', 'Lead plan', 'Closed', 'Current status', 'Actions']);
  assert.equal(words(p.$('qbody').querySelector('td.lql-closed')), 'Other · Melanie · Dec 5');
  assert.ok(!words(p.$('qbody')).includes('SECRET CLOSE TEXT'), 'never the typed text');
  assert.equal(p.SHOWN_TAB(), 'Closed');
  assert.equal(p.line('q-cat-owner'), '', 'no owner line on Closed');
  // on All, a search that matches only a closed lead says where it is
  p.tab('').click();
  p.search(closed[0].name);
  assert.equal(p.tabN(''), 0, 'the search matches a closed lead only');
  assert.equal(words(p.$('qbody')), 'No leads match your filters. 1 more match under Closed. Show Closed');
  assert.equal(words(p.$('q-count')), '(0 of ' + (p.list.length - 1) + ')');
  const go = p.$('qbody').querySelector('.lql-none-b');
  go.focus(); p.click(go);
  assert.equal(p.curTab(), 'closed');
  assert.deepEqual(p.shownIds(), ['513'], 'the closed match is on screen, its group open');
  assert.equal(p.doc.activeElement, p.tab('closed'), 'the focus is on the tab that is in the page now');
  assert.ok(p.attached(p.doc.activeElement));
  // from a card: the only match is closed
  p.tab('urgent-unclear').click();
  assert.equal(words(p.$('qbody')), 'No match in this category. 1 match under Closed. Show Closed');
  p.click(p.$('qbody').querySelector('.lql-none-b'));
  assert.equal(p.curTab(), 'closed');
  // an empty Closed tab: its words, no "not classified" sentence, no button
  const q = await leadsPage({ close: true, rows: (all) => all.filter((r) => r.home !== 'closed') });
  q.tab('closed').click();
  assert.equal(words(q.$('qbody')), 'No leads here yet. A lead comes here when someone closes it in its Lead plan.');
  assert.equal(q.$('qbody').querySelector('.lql-none-b'), null);
  // closing off at page build: no Closed tab, the lead with a closure on record is open again (under its own category)
  const off = await leadsPage();
  assert.ok(!off.tab('closed'));
  assert.equal(off.list.find((r) => r.id === '513').home, 'standard-ready');
  assert.equal(off.LQL().close, false);
});

test('a list with no rows: an empty card and "Go to Not classified yet"; no match here and the way to All; the focus lands on the chosen tab, in the document; the count text', async () => {
  const p = await leadsPage({ rows: (all) => all.filter((r) => r.home !== 'standard-ready') });
  p.tab('standard-ready').click();
  assert.equal(p.tabN('standard-ready'), 0);
  assert.equal(p.heads().length, 0);
  assert.equal(p.$('q-stage').hidden, true, 'no stage buttons over an empty list');
  const none = p.byHome('none').length;
  assert.equal(words(p.$('qbody')), 'No leads here yet. A lead comes here when someone saves its Lead plan as Standard and Ready now. ' + none + ' leads are not classified yet. Go to Not classified yet');
  assert.equal(words(p.$('q-count')), '(0)');
  const tr = p.$('qbody').querySelectorAll('tr');
  assert.equal(tr.length, 1);
  assert.equal(tr[0].getAttribute('class'), 'lql-none', 'one table row, never a heading, never tr.row');
  assert.equal(tr[0].querySelector('td').getAttribute('colspan'), String(p.heading().length));
  let go = p.$('qbody').querySelector('.lql-none-b');
  go.focus(); p.click(go);
  assert.equal(p.curTab(), 'none');
  assert.equal(p.ss.m.tdot_list_leads_cat, 'none', 'the engine kept the tab, as for a press on the tab itself');
  assert.ok(p.shownIds().length > 0);
  assert.equal(p.doc.activeElement, p.tab('none'), 'the focus is on the tab that is in the page now');
  assert.ok(p.attached(p.doc.activeElement));
  assert.equal(p.nav.href, '', 'the row of words is not a lead');
  // a search that matches only elsewhere
  const one = p.byHome('urgent-unclear')[0];
  p.tab('future').click();
  p.search(one.name);
  assert.equal(p.tabN('future'), 0);
  const inAll = p.tabN('');
  assert.equal(inAll, 1);
  assert.equal(words(p.$('qbody')), 'No match in this category — 1 elsewhere on the list. Show it in All');
  assert.equal(words(p.$('q-count')), '(0 of ' + p.byHome('future').length + ')', 'matching in this tab of all in this tab');
  go = p.$('qbody').querySelector('.lql-none-b');
  go.focus(); p.click(go);
  assert.equal(p.curTab(), '');
  assert.equal(p.st().q, one.name, 'the search is kept');
  assert.deepEqual(p.shownIds(), [String(one.id)], 'and the match is on screen (its group opened by itself)');
  assert.equal(p.doc.activeElement, p.tab(''));
  assert.ok(p.attached(p.doc.activeElement));
  // several elsewhere, Not Wanted leads included
  p.tab('no-fit').click();
  p.search('Person 51');
  const many = p.tabN('');
  assert.ok(many >= 2 && p.tabN('no-fit') === 0);
  assert.equal(words(p.$('qbody')), 'No match in this category — ' + many + ' elsewhere on the list. Show them in All');
  // no match anywhere
  p.search('zzzz-nobody');
  assert.equal(words(p.$('qbody')), 'No leads match your filters.');
  assert.equal(p.$('qbody').querySelector('.lql-none-b'), null);
  p.tab('').click();
  assert.equal(words(p.$('qbody')), 'No leads match your filters.');
  // Not classified yet, empty
  p.search('');
  p.load(p.list.filter((r) => r.home !== 'none'));
  p.tab('none').click();
  assert.equal(words(p.$('qbody')), 'No leads here: every lead on this list has a category.');
  p.tab('standard-ready').click();
  assert.equal(words(p.$('qbody')), 'No leads here yet. A lead comes here when someone saves its Lead plan as Standard and Ready now.', 'nobody is waiting to be classified: no sentence, no button');
  // no leads at all
  p.load([]);
  for (const id of ['', 'none', 'future']) { p.tab(id).click(); assert.equal(words(p.$('qbody')), 'No leads awaiting booking — new intake submissions land here.', id); }
  assert.equal(words(p.$('q-count')), '(0)');
});

test('the markup: the panel, the stage buttons right under it, then the lines; all of it filled by the page, nothing typed twice', () => {
  const ids = ['q-cat', 'q-stage', 'q-cat-stale', 'q-cat-owner', 'q-cat-from', 'q-cat-note', 'q-cat-closed', 'q-cat-sum'];
  const pos = ids.map((id) => LQL.CAT_HTML.indexOf('id="' + id + '"'));
  assert.ok(pos.every((v, i) => v >= 0 && (i === 0 || v > pos[i - 1])), JSON.stringify(pos));
  assert.equal(LQL.CAT_HTML, '<div class="lt-tabs" id="q-cat" role="tablist" aria-label="Leads by category"></div>\n'
    + '    <div class="lql-strip" id="q-stage" role="group" aria-label="Stages in this category: press a stage to go to its group" hidden></div>\n'
    + '    <div id="q-cat-stale" class="lql-note" role="note" hidden></div>\n'
    + '    <div id="q-cat-owner" class="lql-owner" hidden></div>\n'
    + '    <div id="q-cat-from" class="lql-owner" hidden></div>\n'
    + '    <div id="q-cat-note" class="lql-note" role="note" hidden></div>\n'
    + '    <div id="q-cat-closed" class="lql-owner" hidden></div>\n'
    + '    <p id="q-cat-sum" class="lql-sum"></p>\n    ');
  const html = leadsHtml({ LEAD_QUALIFY: 'on' });
  assert.ok(html.includes(LQL.CAT_HTML + '<div class="lt-tabs" id="q-phase" role="tablist" aria-label="Leads by stage"></div>'), 'right before the old stage row\'s box');
  for (const id of ids) assert.equal(html.split('id="' + id + '"').length, 2, id + ' once');
  assert.ok(!html.includes('q-sheet'), 'the old sheet row is gone');
  assert.ok(html.includes('</button>' + LQL.TOOLS_HTML), '"Due today", then "All columns", right after Export');
  assert.equal(LQL.TOOLS_HTML, '<button class="btn" id="btn-due" type="button" aria-pressed="false" title="Show only the leads with something due today, in the category on view. Press again to show every lead.">Due today <b id="due-n"></b></button>'
    + '<button class="btn" id="btn-allcols" type="button" aria-pressed="false" title="Show every column: Service, Referred By, Tier, Booking, Invite, Webinar">All columns</button>');
  // the toolbar's order: the search box, Export, Due today, All columns
  const order = ['id="q-search"', 'id="btn-export"', 'id="btn-due"', 'id="btn-allcols"'].map((x) => html.indexOf(x));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), JSON.stringify(order));
  for (const id of ['btn-due', 'due-n', 'btn-allcols', 'btn-export']) assert.equal(html.split('id="' + id + '"').length, 2, id + ' once');
});

test('the lines under the panel: the owner line, where the leads came from (Urgent + unclear), the consent line (No current service fit), the grey line, the stale-page line', async () => {
  const p = await leadsPage({ owners: OWNERS });
  const all5 = () => ['q-cat-stale', 'q-cat-owner', 'q-cat-from', 'q-cat-note', 'q-cat-closed'].map((id) => p.line(id));
  assert.deepEqual(all5(), ['', '', '', '', ''], 'on All: no owner, no where-from, no consent, no closed pointer, no stale');
  // the owner line: only on a tab that has owners; never All or Not classified yet
  for (const [t, want] of [['urgent-ready', 'Owner: Melanie'], ['standard-ready', 'Owner: Melanie'], ['urgent-unclear', 'Owner: Melanie, Arpit'], ['future', 'Owner: Arpit, Zoë'],
    ['no-fit', 'Owner: Prajawal'], ['getting-info', ''], ['none', ''], ['', '']]) {
    p.tab(t).click();
    assert.equal(p.line('q-cat-owner'), want, t || 'All');
    assert.equal(p.$('q-cat-owner').hidden, !want);
    assert.equal(p.line('q-cat-note'), t === 'no-fit' ? 'No marketing consent is collected yet. Check before adding anyone to a newsletter.' : '', t);
    assert.equal(p.line('q-cat-from') !== '', t === 'urgent-unclear', t);
    assert.equal(p.line('q-cat-closed'), '', 'no closed pointer while closing is off');
  }
  assert.equal(p.$('q-cat-note').getAttribute('role'), 'note');
  // unset: no owner line anywhere
  const q = await leadsPage();
  for (const t of TAB_IDS.concat([''])) { q.tab(t).click(); assert.equal(q.$('q-cat-owner').hidden, true, t); }
  // where the leads came from: N of M, M = the card's number — under a search too; a hand-placed lead is in the M, not the N
  p.tab('urgent-unclear').click();
  const uu = p.byHome('urgent-unclear'), rev = uu.filter((r) => r.review === true).length;
  const FROM = ' (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).';
  assert.equal(uu.length, p.tabN('urgent-unclear'));
  assert.equal(p.line('q-cat-from'), 'An automatic review is open on ' + rev + ' of the ' + uu.length + ' leads listed here' + FROM);
  p.search(uu[0].name);
  assert.equal(p.tabN('urgent-unclear'), 1);
  assert.equal(p.line('q-cat-from'), 'An automatic review is open on 1 of the 1 lead listed here' + FROM);
  p.search('zzzz-nobody');
  assert.equal(p.line('q-cat-from'), '', 'an empty list: no line');
  p.search('');
  const hand = { ...uu[0], id: '9100', name: 'Hand Placed', review: false };
  p.load(p.list.concat([hand]));
  assert.equal(p.line('q-cat-from'), 'An automatic review is open on ' + rev + ' of the ' + (uu.length + 1) + ' leads listed here' + FROM, 'a mixed card');
  p.load(p.list);
  // the grey line: always; the Not Wanted sentence is OUTSIDE the span hidden on a phone, its number follows a search
  p.tab('').click();
  const nw = p.byHome('not-wanted');
  assert.equal(nw.length, 2);
  assert.equal(words(p.$('q-cat-sum')), 'Each lead has one place on this list. All shows every category together. Numbers count records; one person can have more than one record. 2 Not Wanted leads are only under All.');
  const more = p.$('q-cat-sum').querySelector('.lql-sum-more');
  assert.equal(words(more), 'All shows every category together. Numbers count records; one person can have more than one record.');
  assert.ok(!words(more).includes('Not Wanted'));
  assert.ok(p.html.includes('@media (max-width:760px) { .lql-sum-more { display:none; } }'));
  p.search(nw[0].name);
  assert.ok(words(p.$('q-cat-sum')).endsWith(' 1 Not Wanted lead is only under All.'));
  assert.equal(TAB_IDS.reduce((n, id) => n + p.tabN(id), 0) + 1, p.tabN(''), 'the tabs + that number = All, under the search too');
  p.search('Person 502');
  assert.ok(words(p.$('q-cat-sum')).endsWith('more than one record.'), 'no Not Wanted lead matches: no sentence');
  p.search('');
  assert.ok(!words(p.$('q-cat-sum')).includes('Closed leads'), 'closing off');
  for (const t of TAB_IDS) { p.tab(t).click(); assert.ok(words(p.$('q-cat-sum')).startsWith('Each lead has one place on this list.'), t); }
  // the stale-page line: a row with no home, a row with a home this page does not know; gone again with good rows
  p.tab('').click();
  p.load(p.list.concat([{ ...p.list[0], id: '9001', home: undefined }]));
  assert.equal(p.line('q-cat-stale'), 'This page has changed. Refresh it.');
  assert.equal(p.$('q-cat-stale').getAttribute('role'), 'note');
  assert.equal(p.tabN('none'), p.byHome('none').length + 1, 'the row is under Not classified yet, never dropped');
  p.load(p.list);
  assert.equal(p.line('q-cat-stale'), '');
  p.load(p.list.concat([{ ...p.list[0], id: '9002', home: 'closed' }]));
  assert.equal(p.line('q-cat-stale'), 'This page has changed. Refresh it.', 'closed on a page built with closing off');
  p.load(p.list.concat([{ ...p.list[0], id: '9003', home: 'today' }]));
  assert.equal(p.line('q-cat-stale'), 'This page has changed. Refresh it.');
  p.load(p.list);
  assert.equal(p.line('q-cat-stale'), '');
  assert.deepEqual(plain(p.LQL().homes), R.HOME_ORDER.concat(['not-wanted']));
  // an owner's name is escaped on the page (the setting cleans it first; the page escapes again)
  const odd = await leadsPage({ owners: 'future=O’Neil & Sons' });
  odd.tab('future').click();
  assert.equal(odd.$('q-cat-owner').innerHTML, 'Owner: ' + LQL.lqlEsc(plain(odd.LQL().owners).future[0]));
});

test('the closed pointer (plan Q7 = A): closing on, No current service fit — none with 0, the owner\'s words with 2, "1 lead was closed…" under a search; not on another card; the grey line says Closed leads are not in All', async () => {
  const p = await leadsPage({ close: true, owners: 'no-fit=Praj' });
  assert.ok(words(p.$('q-cat-sum')).endsWith(' 2 Not Wanted leads are only under All. Closed leads are not in All.'));
  assert.ok(!words(p.$('q-cat-sum').querySelector('.lql-sum-more')).includes('Closed leads'), 'outside the span hidden on a phone');
  assert.deepEqual(plain(p.LQL().homes), R.HOME_ORDER.concat(['closed', 'not-wanted']));
  p.tab('no-fit').click();
  assert.equal(p.line('q-cat-closed'), '', 'the closed lead\'s reason is "other": no pointer line');
  assert.equal(p.line('q-cat-owner'), 'Owner: Praj');
  const cl = p.byHome('closed')[0];
  const made = p.list.map((r) => (r.id === cl.id ? { ...r, closeReason: 'not-viable' } : r))
    .concat([{ ...cl, id: '9003', name: 'Made Up Closed', closeReason: 'not-viable' }, { ...cl, id: '9004', name: 'Another Closed', closeReason: 'other' },
      { ...cl, id: '9005', name: 'Open Again', home: 'none', closeReason: 'not-viable' }]);   // a closure not in force is not counted
  p.load(made);
  assert.equal(p.line('q-cat-closed'), '2 leads were closed as not eligible or not viable — see Closed');
  p.search('Made Up Closed');
  assert.equal(p.line('q-cat-closed'), '1 lead was closed as not eligible or not viable — see Closed', 'the number follows the search');
  p.search('zzzz-nobody');
  assert.equal(p.line('q-cat-closed'), '');
  p.clear();
  for (const t of ['future', 'urgent-unclear', 'none', '', 'closed']) { p.tab(t).click(); assert.equal(p.line('q-cat-closed'), '', t || 'All'); }
  assert.equal(p.line('q-cat-stale'), '', 'closed is a home this page knows');
  // closing off: never, whatever the rows say
  const off = await leadsPage();
  off.load(made);
  off.tab('no-fit').click();
  assert.equal(off.line('q-cat-closed'), '');
});

test('the slim table and "All columns": lql-slim by default, lql-wide after the button — after every kind of draw; kept per computer', async () => {
  const p = await leadsPage();
  const cls = () => [p.table().classList.contains('lql-slim'), p.table().classList.contains('lql-wide')];
  assert.deepEqual(p.headText(), ['Lead', 'Received', 'Source / Reference', 'Priority', 'Lead plan', 'Current status', 'Actions']);
  assert.deepEqual(cls(), [true, false]);
  const everyDraw = (want, name) => {
    const steps = [
      ['a category', () => p.tab('future').click()], ['a search', () => p.search('Person')], ['a sort', () => { p.st().sort = { key: 'name', dir: 'asc' }; p.apply('sort'); }],
      ['open / close', () => p.click(p.heads().find((h) => !h.classList.contains('zero')))], ['All stages', () => p.stripAll().onclick()], ['Clear filters', () => p.clear()],
      ['an empty list', () => p.search('zzzz-nobody')], ['back', () => p.search('')], ['new data', () => p.load(p.list.slice())], ['All', () => p.tab('').click()],
    ];
    for (const [what, f] of steps) { f(); assert.deepEqual(cls(), want, name + ' after ' + what); }
  };
  everyDraw([true, false], 'slim');
  const btn = p.$('btn-allcols');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  const before = p.draws();
  btn.click();
  assert.equal(p.draws(), before + 1, 'one draw');
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(p.ls.m.tdot_leads_allcols, '1');
  assert.deepEqual(p.headText(), ['Lead', 'Service', 'Source / Reference', 'Referred By', 'Received', 'Tier', 'Priority', 'Lead plan', 'Booking', 'Invite', 'Current status', 'Webinar', 'Actions']);
  assert.deepEqual(cls(), [false, true]);
  everyDraw([false, true], 'wide');
  const q = await leadsPage({ local: { ...p.ls.m } });
  assert.equal(q.LQL().all, true, 'kept per computer (localStorage)');
  assert.equal(q.$('btn-allcols').getAttribute('aria-pressed'), 'true');
  assert.equal(q.heading().length, 13);
  assert.ok(q.table().classList.contains('lql-wide') && !q.table().classList.contains('lql-slim'));
  q.$('btn-allcols').click();
  assert.equal(q.ls.m.tdot_leads_allcols, '0');
  assert.equal(q.heading().length, 7);
  assert.ok(q.table().classList.contains('lql-slim') && !q.table().classList.contains('lql-wide'));
  assert.ok(p.html.includes('.tbl-wrap table.lql-slim { min-width:900px; }') && p.html.includes('.tbl-wrap table.lql-wide { min-width:1420px; }'));
});

test('the columns agree: the header count, every heading\'s colspan, the empty row\'s colspan and every row\'s cells — for every tab × All columns; Closed only on the Closed tab', async () => {
  const p = await leadsPage({ close: true });
  const none = await leadsPage({ close: true, rows: [] });
  for (const all of [false, true]) {
    for (const page of [p, none]) if (page.LQL().all !== all) page.$('btn-allcols').click();
    for (const t of TAB_IDS.concat(['', 'closed'])) {
      p.tab(t).click();
      if (p.stripAll()) p.stripAll().onclick();
      const ids = LQL.lqlColIds(t, all, p.st());
      assert.equal(p.heading().length, ids.length, `${t} / ${all}: never the 16-column fallback`);
      assert.equal(p.headText().includes('Closed'), t === 'closed', t);
      assert.ok(!p.headText().includes('Due') && !p.headText().includes('Missing'), t);
      if (t === 'closed') assert.equal(p.headText()[p.headText().indexOf('Lead plan') + 1], 'Closed');
      assert.ok(p.$('qbody').querySelectorAll('tr.row').length === p.tabN(t), t);
      for (const tr of p.$('qbody').querySelectorAll('tr.row')) assert.equal(tr.querySelectorAll('td').length, ids.length, `${t}: cells under each header`);
      for (const h of p.heads()) assert.equal(h.querySelector('td').getAttribute('colspan'), String(ids.length), `${t}: the heading spans the table`);
      none.tab(t).click();
      assert.equal(none.$('qbody').querySelector('td').getAttribute('colspan'), String(none.heading().length), `${t} / ${all}: the empty row`);
      assert.equal(none.heading().length, ids.length);
    }
  }
  // the pure list
  assert.deepEqual(LQL.lqlColIds('', false), ['lead', 'received', 'source', 'priority', 'leadPlan', 'status', 'del']);
  assert.deepEqual(LQL.lqlColIds('closed', false), ['lead', 'received', 'source', 'priority', 'leadPlan', 'closed', 'status', 'del']);
  assert.equal(LQL.lqlColIds('', true).length, 13);
  assert.equal(LQL.lqlColIds('closed', true).length, 14);
  assert.deepEqual(LQL.lqlColIds('future', false, { dueToday: false }), LQL.lqlColIds('', false));
  for (const t of ['', 'closed']) for (const all of [false, true]) for (const id of LQL.lqlColIds(t, all)) assert.ok(LQL.LQL_COL_IDS.includes(id), id);
  // lqlPickCols looks the columns up by id in the engine's list, in lqlColIds order, and reads the state fresh
  const cols = LF.leadsPlanOpts(LF.leadsTableOpts(), { words: LF.LEADS_PLAN_WORDS }).cols;
  const ctx = { LQL: { all: true }, window: {} };
  vm.createContext(ctx); vm.runInContext(LQL.lqlColIds.toString() + LQL.lqlPickCols.toString(), ctx);
  assert.deepEqual(plain(ctx.lqlPickCols(cols, 'closed', cols).map((c) => c.id)), LQL.lqlColIds('closed', true));
  assert.deepEqual(plain(ctx.lqlPickCols(null, null, cols).map((c) => c.id)), LQL.lqlColIds('', true));
});

test('no phone column order and no media listener: the only media query a page function reads is "reduce motion", once, in the stage buttons\' scroll', async () => {
  const src = LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart]).map((f) => [f.name, f.toString()]);
  const users = src.filter(([, s]) => s.includes('matchMedia')).map(([n]) => n);
  assert.deepEqual(users, ['lqlGo']);
  assert.equal(LQL.lqlGo.toString().split('matchMedia').length, 2, 'once');
  assert.ok(LQL.lqlGo.toString().includes("window.matchMedia('(prefers-reduced-motion: reduce)').matches"));
  for (const [n, s] of src) assert.ok(!/addListener|addEventListener\(['"]change|innerWidth|max-width/.test(s), n + ': no width test in a page function');
  const p = await leadsPage({ glance: true });
  assert.deepEqual(MEDIA, [], 'building and drawing the page reads no media query');
  p.tab('future').click(); p.search('Person'); p.clear(); p.$('btn-allcols').click();
  assert.deepEqual(MEDIA, []);
  p.stripBtn('expired').onclick();
  assert.deepEqual(MEDIA, ['(prefers-reduced-motion: reduce)']);
  // no matchMedia in a browser: the scroll still happens (not animated), the focus still lands
  delete p.sb.matchMedia;
  FOCUS.scrolled = [];
  p.stripBtn('new').onclick();
  assert.deepEqual(FOCUS.scrolled, [['new', 'center']]);
  assert.equal(p.doc.activeElement, p.headBtn('new'));
});

test('the cells (moved code, the same output): the Lead plan pill and its second line, URGENT / No email, the lead owner under the source, the Webinar day lines', async () => {
  const p = await leadsPage();
  p.stripAll().onclick();
  const rowOf = (id) => p.$('qbody').querySelectorAll('tr.row').find((tr) => tr.getAttribute('data-id') === id);
  const cellText = (id, col) => { const ids = LQL.lqlColIds(p.curTab(), p.LQL().all, p.st()); return words(rowOf(id).querySelectorAll('td')[ids.indexOf(col)]); };
  assert.equal(cellText('502', 'leadPlan'), 'Urgent + ready Consultation · due Dec 9');
  assert.ok(rowOf('502').querySelectorAll('td')[4].querySelector('.pill.red'));
  assert.equal(rowOf('502').querySelectorAll('td')[4].getAttribute('class'), 'lql-lp');
  assert.match(cellText('503', 'leadPlan'), /^Standard \+ ready Consultation · due Dec 4 Overdue$/);
  assert.match(cellText('506', 'leadPlan'), /^Urgent \+ unclear Review needed: /);
  assert.equal(cellText('507', 'leadPlan'), '?');
  assert.equal(cellText('501', 'leadPlan'), 'Not classified');
  assert.equal(cellText('521', 'leadPlan'), 'Not classified Existing client');
  assert.match(cellText('506', 'lead'), /URGENT/);
  assert.match(cellText('527', 'lead'), /No email/);
  assert.equal(cellText('502', 'source'), 'Website Owner: Melanie');
  assert.equal(cellText('502', 'received'), p.list.find((r) => r.id === '502').createdDay);
  // All columns: the six more, the Webinar cell with its day lines
  p.$('btn-allcols').click();
  const w = p.list.find((r) => r.webinar && r.webinarDay), nw = p.list.find((r) => !r.webinar);
  assert.ok(w && nw);
  assert.match(cellText(String(w.id), 'webinar'), /^Webinar \S+/);
  assert.equal(cellText(String(nw.id), 'webinar'), '—');
  assert.equal(cellText('502', 'booking'), 'Not Yet');
  assert.equal(cellText('502', 'service'), '—');
  assert.equal(rowOf('502').querySelectorAll('td').length, 13);
  // the same row html as the old page's row, cell for cell, for the twelve columns both pages have
  const oldJs = scriptsOf(leadsHtml({ LEAD_QUALIFY: 'panel' }))[0];
  const a = oldJs.indexOf("var SHOWN=[], SHOWN_TAB='';"), b = oldJs.indexOf('function load(){');
  const sb = { document: { getElementById: (id) => (id === 'qbody' ? sb.TB : null), querySelectorAll: () => [] }, TB: { innerHTML: '' }, TDOT_DEL_SVG: '<svg/>' };
  sb.window = sb; vm.createContext(sb);
  vm.runInContext('var ALLROWS=[];\n' + ['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill'].map((n) => pickFn(oldJs, n)).join('\n') + '\n' + oldJs.slice(a, b), sb);
  const cellsOf = (tr) => [...tr.matchAll(/<td[\s\S]*?(?=<td|<\/tr>)/g)].map((m) => m[0]);
  const ids = LQL.lqlColIds('', true);
  for (const r of p.list) {
    vm.runInContext('renderRows(' + JSON.stringify([r]) + ');', sb);
    const was = cellsOf(sb.TB.innerHTML);
    const now = cellsOf(vm.runInContext('lqlRowHtml(' + JSON.stringify(r) + ', ' + JSON.stringify(ids) + ', LQL.words, "2026-12-07", "")', p.sb));
    assert.equal(was.length, 12, 'the old row');
    assert.equal(now.length, 13);
    assert.deepEqual(now.filter((_, i) => ids[i] !== 'leadPlan'), was, 'lead ' + r.id + ': every cell but the Lead plan is the old page\'s');
  }
  // the pure cells
  assert.equal(LQL.lqlTabCell({ due: '2026-12-04', overdue: true }, 'due', LQL.LQL_WORDS, '2026-12-07'), 'Dec 4<div class="lql-od">Overdue 3 days</div>');
  assert.equal(LQL.lqlTabCell({ due: '2026-12-06', overdue: true }, 'due', LQL.LQL_WORDS, '2026-12-07'), 'Dec 6<div class="lql-od">Overdue 1 day</div>');
  assert.equal(LQL.lqlTabCell({}, 'due', LQL.LQL_WORDS, '2026-12-07'), '<span class="muted">—</span>');
  assert.equal(LQL.lqlTabCell({ missing: ['urgency'], basics: ['Phone'] }, 'missing', LQL.LQL_WORDS), '<span class="lql-tag">urgency</span> <span class="lql-tag lql-amber">phone</span>');
  assert.equal(LQL.lqlTabCell({ planState: 'unread' }, 'missing', LQL.LQL_WORDS), '<span class="lql-tag">Plan could not be read — open the lead</span>');
  assert.equal(LQL.lqlTabCell({ closed: true, closeReason: 'not-viable', closedBy: 'Melanie', closedAt: '2026-12-05' }, 'closed', LQL.LQL_WORDS), 'Not eligible or not viable at this time · Melanie · Dec 5');
  assert.equal(LQL.lqlTabCell({ closed: true, closeReason: 'other', closedBy: 'A<b>' }, 'closed', LQL.LQL_WORDS), 'Other · A&lt;b&gt;', 'never the typed text');
  assert.equal(LQL.lqlLaneCell({ lane: 'orange', urgency: 'review', planState: 'ok' }, LQL.LQL_WORDS), '<span class="pill amber">Urgent + unclear</span><div class="lql-sub">Human review required</div>');
  assert.equal(LQL.lqlLaneCell({ lane: 'green', nextStep: 'close', closed: false, planState: 'ok' }, LQL.LQL_WORDS), '<span class="pill green">Standard + ready</span>', 'a Close step not in force: no second line');
  assert.equal(LQL.lqlLaneCell({ lane: '', planState: 'ok', client: 'previous' }, LQL.LQL_WORDS), '<span class="lql-nc">Not classified</span><div><span class="lql-tag lql-client">Previous client</span></div>');
  assert.equal(LQL.lqlShortDay('2026-12-15'), 'Dec 15');
});

test('the Lead plan column\'s panel on the page: the Lead plan filter, the Next step filter, "Review needed only", both sorts (the header shows the sort)', async () => {
  const p = await leadsPage();
  p.stripAll().onclick();
  const th = p.heading()[4];
  assert.equal(th.getAttribute('title'), 'The Lead plan: urgency and readiness, then the next step and its date');
  th.querySelector('.th-f').onclick({ stopPropagation() {} });
  const pop = p.$('q-pop');
  const t = pop.textContent.replace(/\s+/g, ' ');
  for (const w of ['Lead plan', 'Next step', 'Review needed only', 'Plan not finished', 'Most urgent first', 'Least urgent first', 'Urgent + ready', 'Urgent + unclear', 'Not classified', 'Could not read', 'No next step', 'Consultation'])
    assert.ok(t.includes(w), w);
  assert.deepEqual(pop.querySelectorAll('input[data-f="lane"]').map((i) => i.getAttribute('value')), ['red', 'orange', 'green', 'blue', 'info', 'unread', '__none__'], 'the Lead plan filter order; Closed only with closing');
  assert.equal(pop.querySelectorAll('input[data-f="home"]').length + pop.querySelectorAll('input[data-f="phase"]').length, 0, 'no panel lists the category or the stage');
  // Review needed only keeps the forced and the hand-picked reviews; every group with a match opens
  const flag = pop.querySelector('input[data-flag="review"]');
  flag.checked = true; flag.onchange();
  assert.deepEqual(p.shownIds().sort(), p.list.filter((r) => r.urgency === 'review').map((r) => r.id).sort());
  assert.ok(p.$('q-chips').textContent.includes('Review needed only'));
  p.st().review = false;
  pop.querySelector('button[data-sort="asc"]').onclick();
  assert.deepEqual(plain(p.st().sort), { key: 'lane', dir: 'asc' });
  assert.equal(p.heading()[4].getAttribute('aria-sort'), 'ascending');
  assert.equal(p.$('q-pop').querySelector('button[data-sort="asc"]').getAttribute('aria-pressed'), 'true', 'Most urgent first is on');
  // the sort holds inside every group
  for (const ids of Object.values(p.drawn())) {
    const order = ids.map((id) => { const r = p.list.find((x) => x.id === id); return R.LANE_ORDER.indexOf(r.planState === 'unread' ? '' : r.lane); });
    assert.deepEqual(order, order.slice().sort((a, b) => a - b));
  }
});

test('the glance strip on the category page: drawn from the list\'s own state on every draw — under a category tab no box is pressed', async () => {
  const p = await leadsPage({ glance: true });
  const boxes = () => p.$('lg-strip').querySelectorAll('button[data-lg]');
  assert.ok(boxes().length >= 3, 'the strip is drawn');
  const pressed = () => boxes().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-lg'));
  assert.deepEqual(pressed(), []);
  for (const t of TAB_IDS) { p.tab(t).click(); assert.deepEqual(pressed(), [], t); }
  p.tab('').click();
  for (const flag of ['review', 'dueToday', 'unfinished']) { p.set((s) => { s[flag] = true; }); assert.deepEqual(pressed(), [], flag); p.clear(); }
  assert.equal(p.LQL().glance, true);
  assert.equal((await leadsPage()).$('lg-strip'), null, 'no strip while the glance switch is off');
});

test('size: the day-one list (1,122 made-up leads) — the first screen is the 637 New leads; All with every group open is one draw, every lead once', async () => {
  const base = (await leadsPage()).list;
  const mk = (n, phase, home) => Array.from({ length: n }, (_, i) => ({ ...base[i % base.length], id: phase + '-' + home + '-' + i, name: 'Lead ' + phase + ' ' + i, phase, home }));
  const rows = [].concat(mk(193, 'new', 'urgent-unclear'), mk(6, 'invite', 'urgent-unclear'), mk(90, 'expired', 'urgent-unclear'), mk(40, 'new', 'future'), mk(1, 'new', 'getting-info'),
    mk(403, 'new', 'none'), mk(18, 'invite', 'none'), mk(2, 'reminder2', 'none'), mk(369, 'expired', 'none'));
  assert.equal(rows.length, 1122);
  const p = await leadsPage({ rows });
  assert.deepEqual(Object.fromEntries(p.tabs().map((b) => [b.getAttribute('data-quick') || 'all', Number(b.querySelector('.lt-tab-n').textContent)])),
    { 'urgent-ready': 0, 'urgent-unclear': 289, 'standard-ready': 0, future: 40, 'no-fit': 0, none: 792, 'getting-info': 1, all: 1122 });
  assert.deepEqual(STAGES.map((k) => p.headN(k)), [637, 24, 0, 2, 459]);
  assert.equal(p.shownIds().length, 637, 'first screen: the 637 New leads, as today');
  const before = p.draws();
  let sets = 0;
  const tb = p.$('qbody'), desc = Object.getOwnPropertyDescriptor(El.prototype, 'innerHTML');
  Object.defineProperty(tb, 'innerHTML', { configurable: true, get() { return desc.get.call(this); }, set(v) { sets++; desc.set.call(this, v); } });
  p.stripAll().onclick();
  assert.equal(p.draws(), before, 'open / close never goes back through the list engine');
  assert.equal(sets, 1, 'the table body is written once');
  assert.equal(p.shownIds().length, 1122);
  assert.equal(new Set(p.shownIds()).size, 1122, 'every lead once');
  p.tab('urgent-unclear').click();
  assert.deepEqual(p.openKeys(), ['new', 'invite', 'expired']);
  assert.deepEqual(['new', 'invite', 'expired'].map((k) => p.headN(k)), [193, 6, 90]);
  assert.equal(p.line('q-cat-from'), 'An automatic review is open on ' + rows.filter((r) => r.home === 'urgent-unclear' && r.review === true).length + ' of the 289 leads listed here (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).');
  p.tab('none').click();
  assert.deepEqual(p.openKeys(), ['new']);
  assert.deepEqual(STAGES.map((k) => p.headN(k)), [403, 18, 0, 2, 369]);
  p.tab('urgent-ready').click();
  assert.equal(words(p.$('qbody')), 'No leads here yet. A lead comes here when someone saves its Lead plan as Urgent and Ready now. 792 leads are not classified yet. Go to Not classified yet');
});

// ══ "Due today" and "Plan not finished" (build step 5) ═════════════════════════════════════════════════════════

const chipWords = (p) => p.$('q-chips').querySelectorAll('.q-chip').map((c) => words(c).replace(/×/g, '').trim());
const chipX = (p, text) => p.$('q-chips').querySelectorAll('[data-chip]').find((b) => b.getAttribute('aria-label') === 'Remove filter: ' + text);
const ids = (rows) => rows.map((r) => String(r.id));
/** The column names of the header as drawn — the name only (a column with a filter on also shows how many). */
const colNames = (p) => p.heading().map((th) => { const l = th.querySelector('.th-l'); return (l ? words(l) : words(th)) || 'Actions'; });
const isDue = (r) => !!r.today || (r.home === 'urgent-unclear' && !!r.review);
/** Rows of the truth table (build spec 2.2) as the server sends them — the values are the ones test/leadPlanRules.test.js
    proves on the real rules: 37 a hand-picked "Human review required" with its step due later; 38 Outcome Webinar + an open
    deadline review; 41 Outcome Newsletter + an open deadline review. (Rows 33 and 40 — answer A1 = B, 2026-12-10 — have their
    own test below, on the server's own rows.) */
const tableRows = (all) => {
  const base = all.find((r) => String(r.id) === '511');
  const mk = (id, more) => ({ ...base, id, name: 'Table row ' + id, today: false, triage: false, review: false, urgent: false, ...more });
  return all.concat([
    mk('937', { home: 'urgent-unclear', lane: 'orange', urgency: 'review', nextStep: 'assess', due: '2026-12-20' }),
    mk('938', { home: 'urgent-unclear', review: true, outcome: 'Webinar', urgent: true }),
    mk('941', { home: 'urgent-unclear', review: true, outcome: 'Newsletter', urgent: true }),
  ]);
};

test('"Due today" (the owner\'s Q3 = A): a toggle beside the search box — ONE draw, the chip, aria-pressed; its number = the leads due in the category on view; press again, the chip\'s × and Clear filters take it off', async () => {
  const p = await leadsPage();
  const btn = p.$('btn-due'), n = () => Number(p.$('due-n').textContent);
  const due = p.list.filter(isDue);
  assert.ok(due.length >= 4 && due.length < p.list.length, 'the fixture has leads due today and others');
  assert.equal(words(btn), 'Due today ' + due.length);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(btn.getAttribute('title'), 'Show only the leads with something due today, in the category on view. Press again to show every lead.');
  // its number follows the category on view …
  for (const t of TAB_IDS.concat([''])) { p.tab(t).click(); assert.equal(n(), (t ? p.byHome(t) : p.list).filter(isDue).length, 'the number under ' + (t || 'All')); }
  // … and the search and every other filter (the same footing as the numbers on the cards)
  p.search('Person 50');
  assert.equal(n(), p.list.filter((r) => isDue(r) && /Person 50/i.test(r.name)).length);
  p.clear();
  // press: ONE draw, the flag, the chip, pressed; every group with a match opens; the count beside "Awaiting booking"
  let d = p.draws();
  btn.click();
  assert.equal(p.draws(), d + 1, 'one draw');
  assert.equal(p.st().dueToday, true);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(chipWords(p), ['Due today']);
  assert.equal(n(), due.length, 'the number does not change when it is pressed');
  assert.deepEqual(p.shownIds().sort(), ids(due).sort(), 'every lead due today is on screen, whatever its stage');
  assert.equal(p.tabN(''), due.length);
  assert.equal(words(p.$('q-count')), '(' + due.length + ' of ' + p.list.length + ')');
  assert.equal(p.kept(), undefined, 'the button keeps nothing of its own (no open / close choice is written)');
  // inside a category: the flag stays on, the number is the category's
  p.tab('urgent-unclear').click();
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(p.shownIds().sort(), ids(p.byHome('urgent-unclear').filter(isDue)).sort());
  assert.equal(n(), p.byHome('urgent-unclear').filter(isDue).length);
  p.tab('future').click();
  assert.equal(n(), 0);
  assert.equal(p.shownIds().length, 0);
  // press again: off, ONE draw
  d = p.draws();
  btn.click();
  assert.equal(p.draws(), d + 1);
  assert.equal(p.st().dueToday, false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(chipWords(p), []);
  assert.equal(p.curTab(), 'future', 'the category on view stays');
  // the chip's × takes it off
  p.tab('').click(); btn.click();
  chipX(p, 'Due today').onclick();
  assert.equal(p.st().dueToday, false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  // Clear filters takes it off — and the button still works on the new state object
  btn.click();
  p.$('q-chips').querySelector('[data-clearall]').onclick();
  assert.equal(!!p.st().dueToday, false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  btn.click();
  assert.equal(p.st().dueToday, true, 'the state is read fresh on every press');
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  // kept with the list's own filters: back from a lead it is still on
  const back = await leadsPage({ session: { ...p.ss.m } });
  assert.equal(back.$('btn-due').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(chipWords(back), ['Due today']);
  // the pure toggle: no list on the page = nothing happens
  const ctx = { window: {} }; vm.createContext(ctx); vm.runInContext(LQL.lqlDueToggle.toString(), ctx);
  assert.doesNotThrow(() => ctx.lqlDueToggle());
});

test('"Due today" = today OR an open review under Urgent + unclear: a review with Outcome Webinar or Newsletter IS due (rows 38, 41); a hand-picked "Human review required" lead whose step is due later is NOT (row 37)', async () => {
  const p = await leadsPage({ rows: tableRows });
  assert.deepEqual(['937', '938', '941'].map((id) => p.list.find((r) => r.id === id).home), ['urgent-unclear', 'urgent-unclear', 'urgent-unclear']);
  p.tab('urgent-unclear').click();
  p.stripAll().onclick();
  for (const id of ['937', '938', '941']) assert.ok(p.shownIds().includes(id), id + ' is on the Urgent + unclear card');
  p.$('btn-due').click();
  assert.ok(p.shownIds().includes('938'), 'row 38: Outcome Webinar + an open review is due today');
  assert.ok(p.shownIds().includes('941'), 'row 41: Outcome Newsletter + an open review is due today');
  assert.ok(!p.shownIds().includes('937'), 'row 37: hand-picked, the step due later — not due today');
  assert.deepEqual(p.shownIds().sort(), ids(p.byHome('urgent-unclear').filter(isDue)).sort());
  assert.equal(Number(p.$('due-n').textContent), p.byHome('urgent-unclear').filter(isDue).length);
  // the Due column is there while the button is on; the review line still counts the automatic reviews of the whole card
  assert.equal(colNames(p)[colNames(p).indexOf('Lead plan') + 1], 'Due');
  assert.match(p.line('q-cat-from'), /^An automatic review is open on \d+ of the \d+ leads? listed here/);
});

test('the Due column says "Review open" for a lead that is due only because an automatic review is open (Faran\'s answer B, 2026-12-10): a day always wins, no day and no review keeps the dash; the cell reads the row only', async () => {
  const W = LQL.LQL_WORDS, DASH = '<span class="muted">—</span>', T = '2026-12-07';
  // the words: ONE place (LQL_SAY, with the page's other draft words) — two words, sentence case, plain text
  assert.equal(LQL.LQL_SAY.dueReview, 'Review open');
  assert.equal(require('node:fs').readFileSync(require.resolve('../src/routes/leadsPlanListUi'), 'utf8').split('Review open').length - 1, 2, 'typed once as the word (and once in the comment that explains the cell)');
  // the pure cell
  assert.equal(LQL.lqlTabCell({ review: true }, 'due', W, T), 'Review open', 'an open review, no day');
  assert.equal(LQL.lqlTabCell({ review: true, reviewWhy: 'Deadline Dec 20', home: 'urgent-unclear', today: false }, 'due', W, T), 'Review open', 'row 38 / 41: an Outcome lead with an open review');
  assert.equal(LQL.lqlTabCell({ review: true, due: '2026-12-20' }, 'due', W, T), 'Dec 20', 'a day wins while a review is open');
  assert.equal(LQL.lqlTabCell({ review: true, due: '2026-12-04', overdue: true }, 'due', W, T), 'Dec 4<div class="lql-od">Overdue 3 days</div>', 'an overdue day, exactly as before');
  assert.equal(LQL.lqlTabCell({ due: '2026-12-07' }, 'due', W, T), 'Dec 7');
  assert.equal(LQL.lqlTabCell({}, 'due', W, T), DASH, 'no day, no review: the dash');
  assert.equal(LQL.lqlTabCell({ review: false, today: true, nextStep: 'getinfo' }, 'due', W, T), DASH, 'getting information with no day: the dash');
  assert.equal(LQL.lqlTabCell({ urgency: 'review' }, 'due', W, T), DASH, 'a hand-picked "Human review required" is not an open automatic review');
  // the words are never typed in the cell's code: without them the cell is the dash; other words are escaped
  assert.equal(LQL.lqlTabCell({ review: true }, 'due', {}, T), DASH);
  assert.equal(LQL.lqlTabCell({ review: true }, 'due', { say: { dueReview: 'A<b>' } }, T), 'A&lt;b&gt;');
  // the other two cells are as they were
  assert.equal(LQL.lqlTabCell({ review: true }, 'missing', W, T), DASH);
  assert.equal(LQL.lqlTabCell({ review: true }, 'closed', W, T), DASH);

  // on the page: press "Due today" — every row on screen has the cell its own row gives it
  const p = await leadsPage({ rows: (all) => {
    const base = all.find((r) => String(r.id) === '511');
    const mk = (id, more) => ({ ...base, id, name: 'Table row ' + id, today: false, triage: false, review: false, urgent: false, due: '', overdue: false, ...more });
    return tableRows(all).concat([
      mk('951', { home: 'urgent-unclear', review: true, today: true, nextStep: 'assess', due: '2026-12-20' }),      // a review AND a day: the day
      mk('952', { home: 'getting-info', lane: 'info', today: true, nextStep: 'getinfo' }),                          // due, no day, no review: the dash
    ]);
  } });
  const want = (r) => (r.due ? null : r.review ? 'Review open' : '—');
  const dueCells = () => { const at = colNames(p).indexOf('Due'); return p.$('qbody').querySelectorAll('tr.row').map((tr) => ({ id: tr.getAttribute('data-id'), td: tr.querySelectorAll('td')[at] })); };
  const check = (what) => {
    const seen = { 'Review open': 0, '—': 0, day: 0 };
    for (const c of dueCells()) {
      const r = p.list.find((x) => String(x.id) === c.id), w = want(r), text = words(c.td);
      if (w) { assert.equal(text, w, what + ': lead ' + c.id); seen[w]++; } else { assert.ok(text.indexOf('Dec ') === 0 && !/Review open|—/.test(text), what + ': lead ' + c.id + ' shows its day: ' + text); seen.day++; }
      assert.equal(c.td.getAttribute('class'), 'lql-due');
      assert.equal(c.td.getAttribute('title'), null, 'no hover words on the cell, as on a day');
    }
    return seen;
  };
  const n0 = Number(p.$('due-n').textContent);
  p.$('btn-due').click(); p.stripAll().onclick();
  const due = p.list.filter(isDue);
  assert.deepEqual(p.shownIds().sort(), ids(due).sort());
  const all = check('All');
  assert.equal(all['Review open'], due.filter((r) => !r.due && r.review).length);
  assert.ok(all['Review open'] >= 3 && all.day >= 2 && all['—'] >= 1, 'each kind is on the board: ' + JSON.stringify(all));
  assert.equal(all['Review open'] + all.day + all['—'], due.length);
  assert.equal(Number(p.$('due-n').textContent), n0, 'the Due today number is not changed by the words');
  const cellOf = (id) => words(dueCells().find((c) => c.id === id).td);
  assert.equal(cellOf('938'), 'Review open', 'row 38: Outcome Webinar + an open review');
  assert.equal(cellOf('941'), 'Review open', 'row 41: Outcome Newsletter + an open review');
  assert.equal(cellOf('951'), 'Dec 20', 'a review and a day: the day');
  assert.equal(cellOf('952'), '—', 'no day, no review');
  assert.match(cellOf('503'), /^Dec 4/, 'the dated lead keeps its day');
  // the same cell with "Plan not finished" on as well (Due, then Missing), and inside a category
  const before = Object.fromEntries(dueCells().map((c) => [c.id, c.td.innerHTML]));
  p.set((s) => { s.unfinished = true; }); p.stripAll().onclick();
  assert.deepEqual(colNames(p).slice(colNames(p).indexOf('Lead plan') + 1, colNames(p).indexOf('Lead plan') + 3), ['Due', 'Missing']);
  check('with Plan not finished');
  for (const c of dueCells()) assert.equal(c.td.innerHTML, before[c.id], 'lead ' + c.id + ': the same cell under both filters');
  p.set((s) => { s.unfinished = false; }); p.tab('urgent-unclear').click(); p.stripAll().onclick();
  const uu = check('Urgent + unclear');
  assert.equal(uu['Review open'], p.byHome('urgent-unclear').filter((r) => isDue(r) && !r.due && r.review).length);
  for (const c of dueCells()) assert.equal(c.td.innerHTML, before[c.id], 'lead ' + c.id + ': the same cell inside its category');
  // the order is the action order as before (the Due column has no sort of its own): the rows as lqlActionSort gives them
  p.tab('').click(); p.stripAll().onclick();
  const groupOf = (r) => String(r.phase);
  const drawn = p.drawn();
  for (const k of Object.keys(drawn)) assert.deepEqual(drawn[k], ids(LQL.lqlActionSort(due).filter((r) => groupOf(r) === k)), 'group ' + k + ': the action order');
  // Export still sends the same leads (the file has no Due column: leadExport.js, not edited)
  assert.deepEqual(p.SHOWN().sort(), ids(due).sort());
  assert.ok(!require('../src/services/leadExport').HEADERS.some((h) => /due|review/i.test(h)), 'the Excel file has no Due column');
  // the words are on the category page only: never on the off / panel page
  assert.ok(p.html.includes('"dueReview":"Review open"'));
  for (const lq of [null, 'off', 'panel']) assert.ok(!leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: 'on' }).includes('Review open'), String(lq));
});

test('"Plan not finished" (the old Needs triage rows): the rows with triage, no more — in the Lead plan column\'s panel with its count; the chip; Clear filters; an Outcome lead with an open review is left out (rows 38, 41)', async () => {
  const p = await leadsPage({ rows: tableRows });
  const triage = p.list.filter((r) => r.triage);
  assert.ok(triage.length >= 5 && triage.length < p.list.length);
  p.heading()[4].querySelector('.th-f').onclick({ stopPropagation() {} });
  const pop = p.$('q-pop');
  const box = pop.querySelector('input[data-flag="unfinished"]');
  assert.equal(words(box.parentElement), 'Plan not finished ' + triage.length, 'the tick box with its count');
  assert.ok(pop.textContent.includes(LF.LEADS_PLAN_SAY.planNote), 'the note about the two numbers');
  const d = p.draws();
  box.checked = true; box.onchange();
  assert.equal(p.draws(), d + 1, 'one draw');
  assert.equal(p.st().unfinished, true);
  assert.deepEqual(chipWords(p), ['Plan not finished']);
  assert.deepEqual(p.shownIds().sort(), ids(triage).sort(), 'exactly the rows with triage, every stage');
  for (const id of ['938', '941']) assert.ok(!p.shownIds().includes(id), id + ': an Outcome lead is never "not finished"');
  assert.equal(p.tabN(''), triage.length);
  // the cards split the same rows: the old ONE number is now a number on each card
  assert.equal(TAB_IDS.reduce((n, t) => n + p.tabN(t), 0), triage.length);
  assert.equal(p.$('btn-due').getAttribute('aria-pressed'), 'false', 'not the Due today button');
  // with Due today too: both, and the two columns
  p.$('btn-due').click();
  assert.deepEqual(chipWords(p), ['Due today', 'Plan not finished']);
  assert.deepEqual(p.shownIds().sort(), ids(triage.filter(isDue)).sort());
  p.clear();
  assert.deepEqual(chipWords(p), []);
  assert.equal(!!p.st().unfinished, false);
  assert.equal(p.tabN(''), p.list.length);
});

test('answer A1 = B on the page (Faran, 2026-12-10; rows 33 and 40): a lead saved as Urgent with no readiness — the server\'s own rows — is on the card Urgent + unclear with the amber pill, on the Lead plan filter\'s "Urgent + unclear" line, sorted with it, and under "Plan not finished" with "readiness" in Missing; Standard with no readiness stays under Not classified yet', async () => {
  const L = (id, o) => ({ id: String(id), fullName: `Person ${id}`, createdAt: new Date(H.NOW - 2 * H.DAY).toISOString(), bookingStatus: 'Not Yet', bookingInvite: '',
    sourceChannel: 'Website', leadOwner: 'Melanie', hasEmail: true, hasPhone: true, priority: 'Medium', leadPlan: '', ...o });
  const DL = { deadlineDate: '2027-01-20' };
  const list = H.board().concat([
    L(601, { ...DL, leadPlan: R.serialize(R.mergeClearReview({ v: 1, rev: 0 }, DL, 'urgent', 'Melanie', '2026-12-06T15:00:00.000Z')) }),   // row 33: "I have reviewed it" = Urgent, nothing else
    L(602, { leadPlan: H.planCell({ u: { val: 'urgent' } }) }),                                 // row 40: only urgency saved, as Urgent
    L(603, { leadPlan: H.planCell({ u: { val: 'standard' } }) }),                               // Standard with no readiness
    L(604, { outcome: 'Newsletter', leadPlan: H.planCell({ u: { val: 'urgent' } }) }),          // the Outcome still wins
  ]);
  const rows = (await H.apiLeads({ LEAD_QUALIFY: 'on' }, { list })).body.leads;   // GET /api/leads through the route
  const base = await leadsPage();
  const p = await leadsPage({ rows });
  assert.equal(p.list.length, base.list.length + 4);
  // the cards: Urgent + unclear gains the two; Not classified yet only the Standard one; No current service fit the Newsletter one
  const gain = Object.fromEntries(TAB_IDS.map((t) => [t, p.tabN(t) - base.tabN(t)]));
  assert.deepEqual(gain, { 'urgent-ready': 0, 'urgent-unclear': 2, 'standard-ready': 0, future: 0, 'no-fit': 1, none: 1, 'getting-info': 0 });
  const rowOf = (id) => p.$('qbody').querySelectorAll('tr.row').find((tr) => tr.getAttribute('data-id') === id);
  const cell = (id, col) => rowOf(id).querySelectorAll('td')[LQL.lqlColIds(p.curTab(), p.LQL().all, p.st()).indexOf(col)];
  // under the card: both leads, each with the amber pill that says the card's own words, and no second line (no review, no step)
  p.tab('urgent-unclear').click();
  p.stripAll().onclick();
  for (const id of ['601', '602']) {
    assert.ok(p.shownIds().includes(id), id + ' is under Urgent + unclear');
    assert.equal(words(cell(id, 'leadPlan')), 'Urgent + unclear', id);
    assert.ok(cell(id, 'leadPlan').querySelector('.pill.amber'), id + ': the amber pill');
    assert.ok(words(p.tab('urgent-unclear')).startsWith(words(cell(id, 'leadPlan'))), id + ': the pill says the card\'s own name');
  }
  assert.ok(!p.shownIds().includes('603') && !p.shownIds().includes('604'));
  // the line under the stage buttons counts open reviews only: these two are not reviews
  assert.equal(p.line('q-cat-from'), 'An automatic review is open on ' + p.byHome('urgent-unclear').filter((r) => r.review === true).length + ' of the ' + p.tabN('urgent-unclear') + ' leads listed here (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).');
  assert.ok(p.byHome('urgent-unclear').filter((r) => r.review === true).length === p.tabN('urgent-unclear') - 2);
  // "Plan not finished": still there, with the gaps in the Missing column
  p.set((st) => { st.unfinished = true; });
  assert.ok(p.shownIds().includes('601') && p.shownIds().includes('602'), 'both are still "Plan not finished"');
  const gaps = (id) => cell(id, 'missing').querySelectorAll('.lql-tag').filter((t) => !t.classList.contains('lql-amber')).map((t) => words(t));
  assert.deepEqual(gaps('601'), ['readiness', 'next step', 'due date']);
  assert.deepEqual(gaps('602'), ['readiness', 'next step', 'due date']);
  // "Due today": not due (no review is open, nothing is due)
  p.clear();
  p.$('btn-due').click();
  assert.ok(!p.shownIds().includes('601') && !p.shownIds().includes('602'));
  p.clear();
  // Not classified yet: the Standard one, never the two
  p.tab('none').click();
  p.stripAll().onclick();
  assert.ok(p.shownIds().includes('603'));
  assert.equal(words(cell('603', 'leadPlan')), 'Not classified');
  assert.ok(!p.shownIds().includes('601') && !p.shownIds().includes('602'));
  // No current service fit: the Outcome wins for the card; the pill still shows the plan's own lane (as for every Outcome lead)
  p.tab('no-fit').click();
  p.stripAll().onclick();
  assert.ok(p.shownIds().includes('604'));
  assert.equal(words(cell('604', 'leadPlan')), 'Urgent + unclear');
  // the Lead plan column's filter: its "Urgent + unclear" line holds them (All: every lead whose saved lane is orange)
  p.tab('').click();
  p.set((st) => { st.sel.lane = ['orange']; });
  assert.deepEqual(p.shownIds().length, p.tabN(''));
  assert.deepEqual(p.SHOWN().sort(), p.list.filter((r) => r.planState !== 'unread' && r.lane === 'orange').map((r) => String(r.id)).sort());
  for (const id of ['601', '602', '604']) assert.ok(p.SHOWN().includes(id), id);
  assert.ok(!p.SHOWN().includes('603'));
  p.set((st) => { st.sel.lane = ['__none__']; });
  assert.ok(p.SHOWN().includes('603') && !p.SHOWN().includes('601') && !p.SHOWN().includes('602'), 'the "Not classified" line no longer holds them');
  p.clear();
  // the sort "Most urgent first": with the orange lane, before Standard + ready and Not classified
  p.set((st) => { st.sort = { key: 'lane', dir: 'asc' }; });
  p.stripAll().onclick();
  for (const ids of Object.values(p.drawn())) {
    const order = ids.map((id) => { const r = p.list.find((x) => String(x.id) === id); return R.LANE_ORDER.indexOf(r.planState === 'unread' ? '' : r.lane); });
    assert.deepEqual(order, order.slice().sort((a, b) => a - b));
  }
  const newIds = p.drawn().new;
  for (const id of ['501', '601', '602', '603']) assert.ok(newIds.includes(id), id + ' is in the New group');
  assert.ok(newIds.indexOf('602') < newIds.indexOf('603') && newIds.indexOf('601') < newIds.indexOf('501'), 'before the Not classified leads of the same group');
});

test('the Due / Missing / Closed columns follow the filters: Due while "Due today" is on, Missing while "Plan not finished" is on (both: Due, then Missing), Closed on the Closed tab — and the header, every heading, the empty row and every row agree for every tab × flag × All columns', async () => {
  const p = await leadsPage({ close: true });
  const none = await leadsPage({ close: true, rows: [] });
  const FLAGSETS = [{}, { dueToday: true }, { unfinished: true }, { dueToday: true, unfinished: true }];
  for (const all of [false, true]) {
    for (const page of [p, none]) if (page.LQL().all !== all) page.$('btn-allcols').click();
    for (const fl of FLAGSETS) for (const t of TAB_IDS.concat(['', 'closed'])) {
      const what = `${t || 'All'} / ${JSON.stringify(fl)} / all columns ${all}`;
      for (const page of [p, none]) { page.clear(); page.tab(t).click(); page.set((s) => { s.dueToday = !!fl.dueToday; s.unfinished = !!fl.unfinished; }); }
      const want = LQL.lqlColIds(t, all, { dueToday: !!fl.dueToday, unfinished: !!fl.unfinished });
      const extra = [].concat(fl.dueToday ? ['Due'] : [], fl.unfinished ? ['Missing'] : [], t === 'closed' ? ['Closed'] : []);
      for (const page of [p, none]) {
        const names = colNames(page), at = names.indexOf('Lead plan');
        assert.ok(at > 0, what + ': the Lead plan column');
        assert.deepEqual(names.slice(at + 1, at + 1 + extra.length), extra, what + ': right after Lead plan, in this order');
        assert.equal(names.includes('Due'), !!fl.dueToday, what);
        assert.equal(names.includes('Missing'), !!fl.unfinished, what);
        assert.equal(names.includes('Closed'), t === 'closed', what);
      }
      assert.equal(p.heading().length, want.length, what + ': the header');
      for (const tr of p.$('qbody').querySelectorAll('tr.row')) assert.equal(tr.querySelectorAll('td').length, want.length, what + ': cells under each header');
      for (const h of p.heads()) assert.equal(h.querySelector('td').getAttribute('colspan'), String(want.length), what + ': the heading spans the table');
      if (!p.heads().length) assert.equal(p.$('qbody').querySelector('td').getAttribute('colspan'), String(want.length), what + ': the empty row');
      assert.equal(none.heading().length, want.length, what + ': the header of an empty list');
      assert.equal(none.$('qbody').querySelector('td').getAttribute('colspan'), String(want.length), what + ': the empty row of an empty list');
    }
  }
  // the pure list
  assert.deepEqual(LQL.lqlColIds('', false, { dueToday: true }), ['lead', 'received', 'source', 'priority', 'leadPlan', 'due', 'status', 'del']);
  assert.deepEqual(LQL.lqlColIds('none', false, { unfinished: true }), ['lead', 'received', 'source', 'priority', 'leadPlan', 'missing', 'status', 'del']);
  assert.deepEqual(LQL.lqlColIds('closed', false, { dueToday: true, unfinished: true }), ['lead', 'received', 'source', 'priority', 'leadPlan', 'due', 'missing', 'closed', 'status', 'del']);
  assert.equal(LQL.lqlColIds('closed', true, { dueToday: true, unfinished: true }).length, 16);
  assert.deepEqual(LQL.lqlColIds('', false, { dueToday: false, unfinished: false }), LQL.lqlColIds('', false));
  for (const id of LQL.lqlColIds('closed', true, { dueToday: true, unfinished: true })) assert.ok(LQL.LQL_COL_IDS.includes(id), id);
  // the cells: a date due, what is missing
  p.clear(); p.tab('').click(); p.$('btn-due').click();
  const row = p.$('qbody').querySelectorAll('tr.row').find((tr) => tr.getAttribute('data-id') === '503');
  assert.match(words(row.querySelectorAll('td')[colNames(p).indexOf('Due')]), /Dec 4/, 'the day the step was due');
});

// ══ Export (build step 5 — the owner's answer A) ═══════════════════════════════════════════════════════════════

/** Press the page's Export as if no other export were running; the request it made (the stub never answers). */
function exportNow(p, run) {
  p.$('btn-export').removeAttribute('data-busy');
  const before = p.fetches.length;
  run();
  assert.ok(p.fetches.length <= before + 1, 'at most one request');
  return p.fetches.length > before ? p.fetches[p.fetches.length - 1] : null;
}
/** Every matching lead of the category on view in group order, read from the screen with every group open. */
const byGroup = (p) => { p.stripAll().onclick(); const d = p.drawn(); return Object.keys(d).reduce((a, k) => a.concat(d[k]), []); };

test('Export: the button sends EVERY matching lead of the category on view — closed groups too — in group order, named after the category; a search and a filter narrow it; one Stage chip is in the name', async () => {
  const p = await leadsPage({ glance: true });
  const press = () => exportNow(p, () => vm.runInContext('exportLeads()', p.sb));
  // All: only New is open on screen, the file has every stage
  assert.deepEqual(p.openKeys(), ['new']);
  let x = press();
  assert.equal(x.url, '/api/leads/export');
  assert.equal(x.body.tab, 'All');
  assert.equal(x.body.ids.length, p.list.length);
  assert.ok(x.body.ids.length > p.shownIds().length, 'more than what is drawn');
  assert.deepEqual(x.body.ids, byGroup(p), 'group order, and inside a group the order on screen');
  const stageOf = (id) => STAGES.indexOf(p.list.find((r) => String(r.id) === id).phase);
  assert.deepEqual(x.body.ids.map(stageOf), x.body.ids.map(stageOf).slice().sort((a, b) => a - b), 'New first, Expired last');
  assert.ok(new Set(x.body.ids.map(stageOf)).size >= 3, 'the fixture has leads in three stages or more');
  assert.equal(new Set(x.body.ids).size, x.body.ids.length, 'each lead once');
  // open / close changes nothing of the file
  p.click(p.headBtn('new'));
  assert.ok(!p.openKeys().includes('new'), 'New is closed now');
  assert.deepEqual(press().body.ids, x.body.ids);
  // every category: its leads only, its name
  for (const t of TAB_IDS) {
    p.tab(t).click();
    const want = byGroup(p);
    x = press();
    if (!p.byHome(t).length) { assert.equal(x, null, t + ': nothing to send'); assert.equal(p.$('q-export-msg').textContent, 'No leads to export — the list is empty.'); continue; }
    assert.deepEqual(x.body.ids.slice().sort(), ids(p.byHome(t)).sort(), t);
    assert.deepEqual(x.body.ids, want, t + ': group order');
    assert.equal(x.body.tab, R.HOME_WORDS[t], t);
  }
  // a search narrows it; the name stays the category's
  p.tab('none').click(); p.search('Person 50');
  x = press();
  assert.ok(x.body.ids.length >= 1 && x.body.ids.length < p.byHome('none').length);
  assert.deepEqual(x.body.ids.slice().sort(), ids(p.byHome('none').filter((r) => /Person 50/i.test(r.name))).sort());
  assert.equal(x.body.tab, 'Not classified yet');
  // ONE Stage chip: the stage is in the name; two: it is not
  p.clear(); p.tab('').click(); p.set((s) => { s.sel.phase = ['expired']; });
  x = press();
  assert.equal(x.body.tab, 'All - Expired');
  assert.deepEqual(x.body.ids.slice().sort(), ids(p.list.filter((r) => r.phase === 'expired')).sort());
  p.tab('none').click();
  assert.equal(press().body.tab, 'Not classified yet - Expired');
  p.set((s) => { s.sel.phase = ['expired', 'new']; });
  assert.equal(press().body.tab, 'Not classified yet');
  // "Due today" narrows it too
  p.clear(); p.tab('').click(); p.$('btn-due').click();
  x = press();
  assert.deepEqual(x.body.ids.slice().sort(), ids(p.list.filter(isDue)).sort());
  assert.equal(x.body.tab, 'All');
  // while one export runs, a second press is ignored (the page's own guard)
  const n = p.fetches.length;
  vm.runInContext('exportLeads()', p.sb);
  assert.equal(p.fetches.length, n);
});

test('a group heading\'s own Export: that group only (open or closed), named "<category> - <stage>"; the page\'s two Export globals are back straight after — also when exportLeads throws; it never opens or closes the group', async () => {
  const p = await leadsPage();
  // the button: in every heading with leads, never in an empty one; its spoken name carries the count
  const gx = (k) => p.head(k).querySelector('.lql-grp-x');
  for (const k of STAGES) assert.equal(!!gx(k), p.headN(k) > 0, k);
  assert.ok(STAGES.some((k) => p.headN(k) === 0), 'the fixture has an empty stage');
  assert.equal(words(gx('new')), 'Export');
  assert.equal(gx('new').getAttribute('type'), 'button');
  assert.equal(gx('new').getAttribute('title'), 'Download this group only (with your search and filters) as an Excel file');
  assert.equal(gx('new').getAttribute('aria-label'), 'Export New, ' + p.headN('new') + ' leads');
  assert.equal(gx('reminder1').getAttribute('aria-label'), 'Export 1st reminder, 1 lead');
  assert.match(LQL.lqlGroupHead(G({ new: 403 })[0], true, 7, LQL.stageCfg(''), false, SAY), /<span class="lql-grp-h">[^<]*<\/span><button type="button" class="lql-grp-x" data-gx="new" title="Download this group only \(with your search and filters\) as an Excel file" aria-label="Export New, 403 leads">Export<\/button><\/span><\/td><\/tr>$/);
  assert.ok(!LQL.lqlGroupHead(G({ new: 1 })[1], false, 7, LQL.stageCfg(''), false, SAY).includes('lql-grp-x'), 'an empty stage has no Export');
  assert.ok(!LQL.lqlGroupHead({ key: 'x"><img>', title: '<b>&"', rows: [{}], known: true }, true, 7, LQL.stageCfg(''), false, SAY).includes('<img>'), 'a hostile title cannot break out of the Export button');
  // a CLOSED group: its Export sends that group, the group stays closed, nothing is kept
  const all = p.SHOWN(), state = p.state();
  assert.equal(state.expired, 'shut');
  let x = exportNow(p, () => p.click(gx('expired')));
  assert.deepEqual(x.body.ids.slice().sort(), ids(p.list.filter((r) => r.phase === 'expired')).sort());
  assert.equal(x.body.tab, 'All - Expired');
  assert.deepEqual(p.state(), state, 'the press never opens or closes a group');
  assert.equal(p.kept(), undefined, 'nothing is written');
  assert.deepEqual(p.SHOWN(), all, 'the page\'s rows are back');
  assert.equal(p.SHOWN_TAB(), 'All', 'the page\'s name is back');
  // the page's own Export right after: the whole category again
  x = exportNow(p, () => vm.runInContext('exportLeads()', p.sb));
  assert.deepEqual(x.body.ids, all);
  assert.equal(x.body.tab, 'All');
  // an OPEN group, in the order on screen; under a category the name is the category's
  x = exportNow(p, () => p.click(gx('new')));
  assert.deepEqual(x.body.ids, p.drawn().new);
  assert.equal(x.body.tab, 'All - New');
  assert.deepEqual(p.openKeys(), ['new'], 'still open');
  p.tab('none').click();
  x = exportNow(p, () => p.click(gx('expired')));
  assert.deepEqual(x.body.ids.slice().sort(), ids(p.byHome('none').filter((r) => r.phase === 'expired')).sort());
  assert.equal(x.body.tab, 'Not classified yet - Expired');
  assert.equal(p.SHOWN_TAB(), 'Not classified yet');
  // with a search: that group's matches only
  p.search('Person 5');
  const want = p.byHome('none').filter((r) => r.phase === 'new' && /Person 5/i.test(r.name));
  assert.ok(want.length >= 1 && want.length < p.byHome('none').filter((r) => r.phase === 'new').length);
  x = exportNow(p, () => p.click(gx('new')));
  assert.deepEqual(x.body.ids.slice().sort(), ids(want).sort());
  p.clear();
  // Enter / Space on the Export reach it as a click on the button itself: the same file, the group does not move
  p.tab('').click();
  const st2 = p.state();
  x = exportNow(p, () => gx('expired').click());
  assert.equal(x.body.tab, 'All - Expired');
  assert.deepEqual(p.state(), st2);
  // exportLeads throws: both globals are still put back
  const keepRows = p.SHOWN(), keepName = p.SHOWN_TAB();
  vm.runInContext('var __realExport = exportLeads; exportLeads = function () { throw new Error("boom"); };', p.sb);
  assert.throws(() => vm.runInContext('lqlExportGroup("expired")', p.sb), /boom/);
  assert.deepEqual(p.SHOWN(), keepRows);
  assert.equal(p.SHOWN_TAB(), keepName);
  vm.runInContext('exportLeads = __realExport;', p.sb);
  // a group that is not there, an empty one, a page with no draw yet: nothing happens
  for (const k of ['nope', 'invite', '']) assert.equal(exportNow(p, () => vm.runInContext('lqlExportGroup(' + JSON.stringify(k) + ')', p.sb)), null, k);
  assert.equal(p.headN('invite'), 0);
  const bare = { LQL: { last: null }, SHOWN: [1], SHOWN_TAB: 'x', exportLeads() { throw new Error('never'); } };
  vm.createContext(bare); vm.runInContext(LQL.lqlExportGroup.toString(), bare);
  assert.doesNotThrow(() => bare.lqlExportGroup('new'));
  // while one export runs the group's press is ignored (the page's guard), and the globals are still back
  p.$('btn-export').setAttribute('data-busy', '1');
  const n = p.fetches.length;
  p.click(gx('new'));
  assert.equal(p.fetches.length, n);
  assert.equal(p.SHOWN_TAB(), 'All');
});

test('the focus over a redraw stays on a heading\'s Export (the list is read again after an export); when the group emptied, its heading button takes it', async () => {
  const p = await leadsPage();
  const gx = (k) => p.head(k).querySelector('.lql-grp-x');
  FOCUS.el = gx('expired');
  p.load(p.list);
  assert.equal(p.doc.activeElement, gx('expired'), 'the new Export button of the same group');
  assert.ok(p.attached(p.doc.activeElement));
  // an open / close of another group redraws the body: still there
  FOCUS.el = gx('expired');
  const was = p.state().new;
  p.click(p.headBtn('new'));
  assert.notEqual(p.state().new, was, 'the body was drawn again');
  assert.equal(p.doc.activeElement, gx('expired'));
  // the group emptied: no Export left — the heading's own button takes the focus
  FOCUS.el = gx('expired');
  p.load(p.list.filter((r) => r.phase !== 'expired'));
  assert.equal(gx('expired'), null);
  assert.equal(p.doc.activeElement, p.headBtn('expired'));
  assert.ok(p.attached(p.doc.activeElement));
});

test('Export names: every category × stage fits the server\'s 40 characters after its cleaning; the server\'s export code is untouched', () => {
  const LE = require('../src/services/leadExport');
  const clean = (t) => String(t).replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const stages = Object.values(TITLES).concat([SAY.otherStage]);
  const NOW = Date.parse('2026-12-10T17:00:00Z');
  let longest = '';
  for (const home of Object.keys(R.HOME_WORDS)) for (const st of [''].concat(stages)) {
    const name = R.HOME_WORDS[home] + (st ? ' - ' + st : '');
    assert.ok(clean(name).length <= 40, name + ' (' + clean(name).length + ')');
    assert.equal(LE.fileName(name, NOW), 'Leads - ' + clean(name) + ' - 2026-12-10.xlsx');
    if (clean(name).length > longest.length) longest = clean(name);
  }
  assert.equal(longest, 'No current service fit 1st reminder');
  assert.equal(LE.fileName('Urgent + unclear', NOW), 'Leads - Urgent unclear - 2026-12-10.xlsx');
  assert.equal(LE.fileName('Urgent + unclear - Expired', NOW), 'Leads - Urgent unclear Expired - 2026-12-10.xlsx');
  assert.equal(LE.fileName('All - Expired', NOW), 'Leads - All Expired - 2026-12-10.xlsx');
  // src/services/leadExport.js is byte for byte the file of 1bf4213 (git show 1bf4213:src/services/leadExport.js | shasum -a 256)
  const sha = require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'services', 'leadExport.js'))).digest('hex');
  assert.equal(sha, '3d9d29983b1c006e12934fd494322ba15fa925d51fe6677e253ee58bfec48395');
  // the words: the Export hover and the "too many" message name the category, only on the category page
  const on = leadsHtml({ LEAD_QUALIFY: 'on' });
  assert.ok(on.includes('id="btn-export" type="button" title="Download the leads of the category on view (every stage group, open or closed, with your search and filters) as an Excel file: name, email, contact number, service, source / reference, referred by, current status">'));
  assert.ok(on.includes("exportMsg('err','Too many leads for one file ('+ids.length+') — narrow the list with a category, a search or a filter, 5000 at most.'); return; }"));
  assert.ok(!on.includes('this tab, with your search and filters') && !on.includes('a tab or a filter'));
  assert.equal(LQL.EXPORT_TIP, LQL.LQL_PAGE_WORDS.exportTip);
  assert.equal(LQL.EXPORT_NARROW, LQL.LQL_PAGE_WORDS.exportNarrow);
});

// ══ "At a glance" with the categories (build step 6) ═══════════════════════════════════════════════════════════

const lgBoxes = (p) => p.$('lg-strip').querySelectorAll('button[data-lg]');
const lgBox = (p, id) => lgBoxes(p).find((b) => b.getAttribute('data-lg') === id);
const lgPressed = (p) => lgBoxes(p).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-lg'));

test('at a glance, boxes B and C from a category: ONE draw lands on All with the Stage chip and the box\'s filters; the list is the box\'s number; the box is pressed — closing off and on', async () => {
  for (const close of [false, true]) {
    const p = await leadsPage({ glance: true, close });
    const g = p.body.glance;
    assert.ok(g.urgentNoInvite >= 2 && g.expiredRecent >= 1, 'the fixture has leads in both boxes');
    for (const from of ['future', 'none', 'urgent-unclear', '']) {
      const what = `closing ${close}, from ${from || 'All'}`;
      // B — urgent, no invite yet
      p.clear(); p.tab(from).click();
      let d = p.draws();
      lgBox(p, 'B').onclick();
      assert.equal(p.draws(), d + 1, what + ': B is one draw');
      assert.equal(p.curTab(), '', what + ': on All');
      assert.deepEqual(plain(p.st().sel), { phase: ['new'] }, what + ': the Stage chip is New');
      assert.deepEqual(chipWords(p).sort(), ['No outcome yet', 'Stage: New', 'Test records hidden', 'Urgent only'], what);
      assert.equal(p.SHOWN().length, g.urgentNoInvite, what + ': the list is the box\'s number');
      assert.deepEqual(p.shownIds().sort(), p.SHOWN().sort(), what + ': all of them on screen (the group with a match is open)');
      assert.deepEqual(p.withLeads(), ['new'], what);
      assert.equal(p.tabN(''), g.urgentNoInvite);
      assert.deepEqual(lgPressed(p), ['B'], what);
      const made = p.shownIds().map((id) => String(p.list.find((r) => String(r.id) === id).createdAt));
      assert.deepEqual(made, made.slice().sort(), what + ': oldest first');
      assert.equal(p.$('q-search').value, '');
      // C — no booking after invite
      p.clear(); p.tab(from).click();
      d = p.draws();
      lgBox(p, 'C').onclick();
      assert.equal(p.draws(), d + 1, what + ': C is one draw');
      assert.equal(p.curTab(), '');
      assert.deepEqual(plain(p.st().sel), { phase: ['expired'] });
      assert.deepEqual(chipWords(p).sort(), ['Expired in the last 7 days', 'No outcome yet', 'Stage: Expired', 'Test records hidden'], what);
      assert.equal(p.SHOWN().length, g.expiredRecent, what + ': the list is the box\'s number');
      assert.deepEqual(p.withLeads(), ['expired']);
      assert.deepEqual(p.shownIds().sort(), p.SHOWN().sort());
      assert.deepEqual(lgPressed(p), ['C'], what);
    }
  }
});

test('at a glance, box A: All with no Stage chip, the Received range and "Test records hidden"; the list is the box\'s "still on the Leads list" number — closing off and on', async () => {
  for (const close of [false, true]) {
    const p = await leadsPage({ glance: true, close });
    const g = p.body.glance;
    for (const from of ['none', '']) {
      p.clear(); p.tab(from).click();
      const d = p.draws();
      lgBox(p, 'A').onclick();
      assert.equal(p.draws(), d + 1, 'one draw');
      assert.equal(p.curTab(), '');
      assert.deepEqual(plain(p.st().sel), {}, 'no Stage chip, no category');
      assert.equal(chipWords(p).length, 2);
      assert.equal(chipWords(p).filter((c) => /^Received /.test(c)).length, 1, 'the Received range: ' + JSON.stringify(chipWords(p)));
      assert.ok(chipWords(p).includes('Test records hidden'));
      assert.ok(!chipWords(p).some((c) => /^Stage: /.test(c)), 'no Stage chip');
      assert.deepEqual([p.st().from, p.st().to], [g.window.from, g.window.to]);
      assert.equal(p.SHOWN().length, g.stillWaiting, `closing ${close}: the list is the box's number`);
      assert.deepEqual(lgPressed(p), ['A']);
    }
  }
});

test('at a glance: a box is pressed only on All; a second press clears its chips and the Stage chip and stays on All, one draw; the same filters under a category are not a pressed box and a click there shows the box\'s list on All', async () => {
  const p = await leadsPage({ glance: true });
  const g = p.body.glance;
  for (const id of ['B', 'C', 'A']) {
    p.clear(); p.tab('').click();
    lgBox(p, id).onclick();
    assert.deepEqual(lgPressed(p), [id]);
    // a category tab with the box's filters still on: nothing pressed, the list is the category's share
    p.tab('urgent-unclear').click();
    assert.deepEqual(lgPressed(p), [], id + ': not pressed under a category');
    assert.equal(p.curTab(), 'urgent-unclear');
    if (id !== 'A') assert.ok(chipWords(p).includes('Stage: ' + (id === 'B' ? 'New' : 'Expired')), 'the chips stay when a category is chosen');
    // a click there: the box's list on All (never "release")
    let d = p.draws();
    lgBox(p, id).onclick();
    assert.equal(p.draws(), d + 1);
    assert.equal(p.curTab(), '');
    assert.deepEqual(lgPressed(p), [id]);
    assert.equal(p.SHOWN().length, { A: g.stillWaiting, B: g.urgentNoInvite, C: g.expiredRecent }[id], id);
    // the second press: everything of the box off, All stays, one draw, the order back to normal
    d = p.draws();
    lgBox(p, id).onclick();
    assert.equal(p.draws(), d + 1, id + ': one draw');
    assert.equal(p.curTab(), '');
    assert.deepEqual(chipWords(p), [], id + ': no chip left — the Stage chip too');
    assert.deepEqual(plain(p.st().sel), {});
    assert.deepEqual(lgPressed(p), []);
    assert.equal(p.SHOWN().length, p.list.length);
    assert.deepEqual(p.openKeys(), ['new'], 'the groups are back to their start');
  }
  // with "Due today", "Plan not finished" or "Review needed only" on, no box is pressed; a box click takes them off
  for (const flag of ['dueToday', 'unfinished', 'review']) {
    p.clear(); p.tab('').click();
    lgBox(p, 'B').onclick();
    p.set((s) => { s[flag] = true; });
    assert.deepEqual(lgPressed(p), [], flag);
    lgBox(p, 'B').onclick();
    assert.equal(!!p.st()[flag], false, flag + ' is off after the box click');
    assert.deepEqual(lgPressed(p), ['B'], flag);
    assert.equal(p.SHOWN().length, g.urgentNoInvite);
  }
  assert.equal(p.$('btn-due').getAttribute('aria-pressed'), 'false');
  // a box click leaves ONE stage, never two (no panel on the page lists the stage: two can only come from an old kept state)
  p.set((s) => { s.sel.phase = ['expired', 'new']; });
  lgBox(p, 'B').onclick();
  assert.deepEqual(plain(p.st().sel), { phase: ['new'] }, 'one stage, never two');
  assert.deepEqual(lgPressed(p), ['B']);
  // a search or a column filter: not the box any more
  p.search('Person');
  assert.deepEqual(lgPressed(p), []);
  p.clear(); lgBox(p, 'B').onclick();
  p.set((s) => { s.sel.source = ['Website']; });
  assert.deepEqual(lgPressed(p), []);
  p.clear();
  // Clear filters unpresses
  lgBox(p, 'C').onclick();
  assert.deepEqual(lgPressed(p), ['C']);
  p.$('q-chips').querySelector('[data-clearall]').onclick();
  assert.deepEqual(lgPressed(p), []);
  assert.deepEqual(chipWords(p), []);
  assert.equal(p.curTab(), '');
  // back from a lead: the category (All), the chips and the pressed box are kept
  lgBox(p, 'B').onclick();
  const back = await leadsPage({ glance: true, session: { ...p.ss.m } });
  assert.equal(back.curTab(), '');
  assert.deepEqual(chipWords(back).sort(), ['No outcome yet', 'Stage: New', 'Test records hidden', 'Urgent only']);
  assert.deepEqual(lgPressed(back), ['B']);
  assert.equal(back.SHOWN().length, g.urgentNoInvite);
});

test('at a glance, box C\'s second line: "… in the Expired group, under All", and its number is that group\'s list; the old "Expired tab" words only on the page without the categories', async () => {
  for (const close of [false, true]) {
    const p = await leadsPage({ glance: true, close });
    const g = p.body.glance;
    assert.ok(words(lgBox(p, 'C')).includes(g.expiredAll + ' with no outcome yet in the Expired group, under All'), words(lgBox(p, 'C')));
    assert.ok(!p.html.includes('on the Expired tab'));
    // the number = the Expired group under All with "No outcome yet" (test records hidden)
    p.set((s) => { s.noOutcome = true; s.noTest = true; });
    assert.equal(p.headN('expired'), g.expiredAll, `closing ${close}`);
  }
  // the page without the categories keeps its words
  for (const lq of [null, 'panel']) {
    const off = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: 'on' });
    assert.ok(off.includes("' with no outcome yet on the Expired tab'") && !off.includes('in the Expired group'), String(lq));
  }
  // with the 3rd reminder live too: both of box C's lines carry their own change
  const live = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }, true);
  assert.ok(live.includes("' with no outcome yet in the Expired group, under All'") && live.includes('or 9 for invites first sent on or after Dec 15)'));
});

test('the strip\'s script: without the categories it is byte for byte the old one; with them it is built from the same parts with five named changes — each swapped literal occurs once; it parses with closing on / off × the 3rd reminder live / not', () => {
  const core = GUI.leadsGlanceCore.toString(), ui = GUI.leadsGlanceUi.toString();
  assert.equal(GUI.EXPIRED_TAB_LIVE, "' with no outcome yet on the Expired tab'");
  assert.equal(GUI.EXPIRED_TAB_LQ, "' with no outcome yet in the Expired group, under All'");
  assert.equal(core.split(GUI.EXPIRED_TAB_LIVE).length, 2, 'the "Expired tab" words occur exactly once in the core');
  assert.equal(ui.split(GUI.PRESSED_LIVE).length, 2, 'the pressed test occurs exactly once in the strip');
  assert.equal(core.split(GUI.EXPIRED_LINE_LIVE).length, 2);
  for (const bad of ['`', '${', '\\']) for (const w of [GUI.EXPIRED_TAB_LQ, GUI.lqlGlanceShow.toString()]) assert.ok(!w.includes(bad), 'no ' + bad);
  assert.doesNotThrow(() => new vm.Script('(' + GUI.lqlGlanceShow.toString() + ')'));
  const LIST = require('../src/routes/listFilters');
  for (const close of [false, true]) for (const r3 of ['', 'Dec 15']) {
    const off = GUI.leadsGlanceScript({ close, r3 }), on = GUI.leadsGlanceScript({ lq: true, close, r3 });
    assert.equal(off, GUI.leadsGlanceScript({ r3 }), 'without the categories closing changes nothing');
    assert.ok(!off.includes('lqlGlanceShow') && !off.includes('Expired group') && !off.includes('dueToday') && !off.includes('unfinished') && !off.includes('"review"'));
    assert.doesNotThrow(() => new vm.Script(on), `closing ${close} / 3rd reminder ${r3}`);
    for (const piece of [GUI.EXPIRED_TAB_LQ, GUI.PRESSED_DRAWN, 'function lqlGlanceShow(api, v, search)', 'var listShow=(function listShow(api, v, search)',
      'C.FLAG_KEYS.push("review"); C.FLAG_KEYS.push("dueToday"); C.FLAG_KEYS.push("unfinished");']) assert.equal(on.split(piece).length, 2, 'exactly once: ' + piece);
    assert.ok(!on.includes(GUI.EXPIRED_TAB_LIVE) && !on.includes(GUI.PRESSED_LIVE));
    // the list's own listShow is in it unchanged (listFilters.js is not edited): the wrapper only stands in front of it
    assert.ok(on.includes(LIST.listShow.toString()));
  }
  // both scripts, word for word, from the same three parts: the core, the strip, the list's listShow
  const show = LIST.listShow.toString();
  assert.equal(GUI.leadsGlanceScript(), '(function(){ (' + ui + ')((' + core + ')(), window, (' + show + ')); })();', 'the old script: not a byte changed');
  assert.equal(GUI.leadsGlanceScript({ lq: true }), '(function(){ var listShow=(' + show + '); var C=(' + core.replace(GUI.EXPIRED_TAB_LIVE, () => GUI.EXPIRED_TAB_LQ) + ')();'
    + ' C.FLAG_KEYS.push("review"); C.FLAG_KEYS.push("dueToday"); C.FLAG_KEYS.push("unfinished"); (' + ui.replace(GUI.PRESSED_LIVE, () => GUI.PRESSED_DRAWN) + ')(C, window, (' + GUI.lqlGlanceShow.toString() + ')); })();');
  // the wrapper alone, on a stand-in list: the category off, the stage only with a filter that is on, one apply
  const ctx = { calls: [] };
  vm.createContext(ctx);
  vm.runInContext('var listShow = function (api, v, search) { calls.push(JSON.parse(JSON.stringify(v))); api.apply("filter"); return api.state(); };\n' + GUI.lqlGlanceShow.toString(), ctx);
  const mk = () => { const st = { sel: { home: ['future'] } }; let applies = 0; return { st, n: () => applies, api: { core: { FACETS: { phase: { order: ['new', 'expired'] } } }, state: () => st, close() {}, apply() { applies++; } } }; };
  let m = mk();
  ctx.lqlGlanceShow(m.api, { tab: 'new', flags: { urgent: true }, sort: null });
  assert.deepEqual([plain(m.st.sel.phase), m.n(), ctx.calls.pop().tab], [['new'], 1, '']);
  m = mk(); ctx.lqlGlanceShow(m.api, { tab: 'new', flags: {} });
  assert.deepEqual([m.st.sel.phase, m.n(), ctx.calls.pop().tab], [undefined, 1, ''], 'a second press (no filter on): no stage');
  m = mk(); ctx.lqlGlanceShow(m.api, { tab: 'new', flags: { urgent: false } });
  assert.equal(m.st.sel.phase, undefined, 'a flag sent as off is not a filter');
  m = mk(); ctx.lqlGlanceShow(m.api, { tab: '', flags: { noTest: true } });
  assert.equal(m.st.sel.phase, undefined, 'box A: no stage');
  m = mk(); ctx.lqlGlanceShow(m.api, { tab: 'reminder9', flags: { noTest: true } });
  assert.equal(m.st.sel.phase, undefined, 'a stage the list does not know is never set');
  m = mk(); assert.doesNotThrow(() => ctx.lqlGlanceShow(m.api));
});

test('memory: the page keeps its state under the new keys only — the old sheet and stage-tab keys are never read or written, whatever is pressed', async () => {
  const OLD = { tdot_leads_table_v1: '{"q":"zzz","sel":{"phase":["expired"]},"review":true}', tdot_list_leads_tab: 'expired', tdot_list_leads_sheet: 'today' };
  const reads = [];
  const p = await leadsPage({ glance: true, close: true, session: { ...OLD }, local: { ...OLD }, reads });
  assert.ok(reads.includes('tdot_list_leads_plan_v1') && reads.includes('tdot_list_leads_groups') && reads.includes('tdot_leads_allcols'), 'the page reads its own keys: ' + JSON.stringify([...new Set(reads)]));
  assert.deepEqual(chipWords(p), [], 'the old keys\' filters are not on');
  assert.equal(p.curTab(), '');
  p.tab('none').click(); p.click(p.headBtn('new')); p.$('btn-due').click(); p.$('btn-due').click(); p.$('btn-allcols').click();
  lgBox(p, 'B').onclick(); lgBox(p, 'B').onclick(); p.search('Person'); p.clear(); p.tab('closed').click();
  for (const k of Object.keys(OLD)) {
    assert.equal(p.ss.m[k], OLD[k], k + ' is not written (session)');
    assert.equal(p.ls.m[k], OLD[k], k + ' is not written (this computer)');
    assert.ok(!reads.includes(k), k + ' is not read');
  }
  const mine = (m) => Object.keys(m).filter((k) => !(k in OLD)).sort();
  assert.deepEqual(mine(p.ss.m), ['tdot_list_leads_cat', 'tdot_list_leads_groups', 'tdot_list_leads_plan_v1'], 'this browser tab: the category, the open groups, the filters');
  assert.deepEqual(mine(p.ls.m), ['tdot_leads_allcols'], 'this computer: "All columns" only');
  const src = LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart, GUI.lqlGlanceShow]).map((f) => f.toString()).join('\n');
  for (const k of Object.keys(OLD)) assert.ok(!src.includes(k), k + ' is in no page function of this page');
});

test('the look-check script (scripts/leads-look-check.js): not part of npm test; it stands dotenv in before any app module, refuses the server and the network, and writes only into the folder it is given', () => {
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'leads-look-check.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src.replace(/^#!.*\n/, ''), { filename: 'leads-look-check.js' }), 'it parses');
  // npm test runs test/*.test.js only, and no test loads the script
  assert.match(require('../package.json').scripts.test, /node --test 'test\/\*\.test\.js'$/);
  for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith('.js'))) {
    assert.ok(!/require\([^)]*leads-look-check/.test(fs.readFileSync(path.join(__dirname, f), 'utf8')), f + ' does not load the script');
  }
  // the guards come before the first module of the app
  const firstApp = src.search(/require\(path\.join\(ROOT/);
  for (const guard of ["if (request === 'dotenv'", "if (file === SERVER) throw", "net.Socket.prototype.connect = noNet(", 'globalThis.fetch = function refusedFetch']) {
    assert.ok(src.indexOf(guard) > 0 && src.indexOf(guard) < firstApp, guard + ' is set before any app module loads');
  }
  assert.ok(!/require\(['"]dotenv['"]\)/.test(src) && !/require\([^)]*server['"]?\)/.test(src) && !/\.env['"`]/.test(src), 'it loads no dotenv, no server, and names no .env file');
  assert.ok(!/listen\(|createServer/.test(src), 'it opens no port');
  assert.ok(src.includes("'--host-resolver-rules=MAP * ~NOTFOUND'"), 'the browser it starts can resolve no host');
  // every file it writes is under the output folder
  for (const m of src.matchAll(/fs\.(writeFileSync|mkdirSync|unlinkSync|rmSync)\(([^,)]+)/g)) assert.match(m[2].trim(), /^(OUT|file|profile|desk|phone)$/, m[0]);
  for (const v of ['file', 'profile', 'desk', 'phone']) assert.match(src, new RegExp('\\b' + v + ' = path\\.join\\(OUT, '), v + ' is inside the output folder');
});

test('the words of an empty list are never wider than the window (the table can be wider than the window): one rule, and the phone rule', () => {
  assert.ok(LQL.GROUPS_CSS.includes('.lql-none-t { position:sticky; left:14px; display:block; width:min(100%, calc(100vw - 110px)); }'));
  assert.ok(LQL.GROUPS_CSS.includes('.lql-none-t { width:auto; max-width:calc(100vw - 62px); }'));
  assert.equal(LQL.GROUPS_CSS.split('.lql-none-t {').length, 3);
});

// Review 2026-12-10 (what staff see): the words of an empty card were #94a3b8 on white (2.56 to 1 — the page's own .empty
// grey), the lines under the stage buttons #64748b on the page's #f1f5f9 (4.34 to 1), and on a phone the keyboard ring of
// a stage button was cut off by the row that scrolls sideways. The numbers below are worked out here with the WCAG
// formula from the colours in the CSS itself; the real screen is measured by scripts/leads-look-check.js.
test('words under the panel can be read (4.5 to 1 or better): the words of an empty list, and the lines under the stage buttons; a stage button\'s keyboard ring is whole on a phone', () => {
  const lum = (hex) => {
    const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  /** The colour of the ONE rule with exactly this selector in the page's CSS. */
  const colourOf = (css, selector) => {
    const found = [...css.matchAll(/(?:^|[;{}\/])\s*([^{}\/;]+?)\s*\{([^{}]*)\}/g)].filter((m) => m[1].trim() === selector && /(?:^|;)\s*color:/.test(m[2]));
    assert.equal(found.length, 1, 'one rule gives ' + selector + ' its colour');
    const hex = /(?:^|;)\s*color:(#[0-9a-f]{6})\b/.exec(found[0][2]);
    assert.ok(hex, selector + ': a six-figure colour');
    return hex[1];
  };
  const on = leadsHtml({ LEAD_QUALIFY: 'on' }), css = LQL.LEADS_PLAN_LIST_CSS;
  assert.ok(on.includes(css), 'the page carries this CSS');
  // what is behind the words: the list's cells are white, the page is #f1f5f9 (the Leads page's own rules, not changed)
  assert.ok(on.includes('body { background:#f1f5f9; }') && on.includes('.empty { padding:40px; text-align:center; color:#94a3b8; }'));
  const PAGE = '#f1f5f9', CELL = '#ffffff';
  assert.ok(ratio('#94a3b8', CELL) < 4.5 && ratio('#64748b', PAGE) < 4.5, 'the two colours the review found are too faint (the formula here agrees: 2.56 and 4.34)');
  assert.equal(ratio('#94a3b8', CELL).toFixed(2), '2.56');
  assert.equal(ratio('#64748b', PAGE).toFixed(2), '4.34');

  // 1. the words of an empty list ("No leads here yet. …", "No match in this category …", "No leads match your filters.")
  const empty = colourOf(css, 'tr.lql-none td.empty');
  assert.ok(ratio(empty, CELL) >= 4.5, 'the words of an empty list: ' + ratio(empty, CELL).toFixed(2) + ' to 1 on white');
  assert.ok(LQL.GROUPS_CSS.includes('tr.lql-none td.empty { color:' + empty + '; }'), 'in the groups CSS, on the row this page draws');
  // …it beats the page's .empty rule (a class against two classes and two elements) and comes after it in the page
  assert.ok(on.indexOf('tr.lql-none td.empty { color:') > on.indexOf('.empty { padding:40px; text-align:center; color:#94a3b8; }'));
  // …and the words' own span sets no colour of its own: it takes the cell's
  assert.ok(![...css.matchAll(/\.lql-none-t\s*\{([^{}]*)\}/g)].some((m) => /color:/.test(m[1])));

  // 2. the lines under the stage buttons: Owner, "An automatic review is open on …", "… were closed as …", the grey line
  for (const sel of ['.lql-owner', '.lql-sum']) {
    const c = colourOf(css, sel);
    assert.ok(ratio(c, PAGE) >= 4.5, sel + ': ' + ratio(c, PAGE).toFixed(2) + ' to 1 on the page');
  }
  for (const id of ['q-cat-owner', 'q-cat-from', 'q-cat-closed']) assert.ok(LQL.CAT_HTML.includes('<div id="' + id + '" class="lql-owner" hidden></div>'), id + ' is drawn with .lql-owner');
  assert.ok(LQL.CAT_HTML.includes('<p id="q-cat-sum" class="lql-sum"></p>'));
  // the amber lines are the app's own amber pair, as before
  assert.ok(css.includes('.lql-note { background:var(--st-amber-bg); color:var(--st-amber-fg);'));

  // 3. a phone: the stage row scrolls sideways and cuts off what is drawn outside it, so the ring is drawn INSIDE the
  //    button there — and only there (on a desk the app's own ring, 2px clear of the button, stays)
  const RING = '.lql-st:focus-visible { outline-offset:-2px; }';
  assert.equal(LQL.GROUPS_CSS.split(RING).length, 2, 'once');
  assert.equal(LQL.GROUPS_CSS.split('.lql-st:focus-visible').length, 2, 'no other focus rule for a stage button');
  const phoneAt = LQL.GROUPS_CSS.indexOf('@media (max-width:760px) {'), printAt = LQL.GROUPS_CSS.indexOf('@media print');
  assert.ok(phoneAt > 0 && printAt > phoneAt);
  const phone = LQL.GROUPS_CSS.slice(phoneAt, printAt);
  assert.ok(phone.includes(RING) && phone.includes('.lql-strip { flex-wrap:nowrap; overflow-x:auto;'), 'in the phone block, with the rule that makes the row scroll');
  assert.ok(phone.indexOf(RING) > phone.indexOf('.lql-st { min-height:44px;'));
  // the ring itself is still the app's own (2px, the focus blue: 5.17 to 1 on the white button — the need is 3 to 1)
  assert.ok(on.includes(':focus-visible { outline: 2px solid var(--st-focus); outline-offset: 2px; }') && on.includes('--st-focus:     #2563eb;'));
  assert.ok(ratio('#2563eb', CELL) >= 3);

  // none of it is on the page with the switch off or on panel
  for (const mode of [null, 'off', 'panel']) {
    const off = leadsHtml({ LEAD_QUALIFY: mode });
    for (const piece of ['tr.lql-none', '.lql-owner', '.lql-sum', '.lql-st:focus-visible']) assert.ok(!off.includes(piece), String(mode) + ': ' + piece);
    assert.ok(off.includes('.empty { padding:40px; text-align:center; color:#94a3b8; }'), 'the page\'s own rule, as it was');
  }
});

// ══ The look (CSS only) and the page as a whole ═══════════════════════════════════════════════════════════════

test('the cards CSS: generated from one table — the five cards are the first five category tabs, each chart line is the rules\' own, each icon is its hue\'s own colour; a 3px gold edge; five in a row; no backtick, backslash or dollar-brace', () => {
  const css = LQL.leadsCardsCss();
  for (const [name, text] of [['cards', css], ['groups', LQL.GROUPS_CSS], ['page', LQL.LEADS_PLAN_LIST_CSS], ['phone toolbar', LQL.TOOLS_PHONE_CSS], ['CAT_HTML', LQL.CAT_HTML], ['TOOLS_HTML', LQL.TOOLS_HTML]]) {
    assert.ok(!/[`\\]|\$\{/.test(text), name + ': no backtick, backslash or dollar-brace');
  }
  assert.ok(LQL.LEADS_PLAN_LIST_CSS.includes(css) && LQL.LEADS_PLAN_LIST_CSS.includes(LQL.GROUPS_CSS) && LQL.LEADS_PLAN_LIST_CSS.includes(LQL.TOOLS_PHONE_CSS));
  // the five cards = the first five of HOME_ORDER, in the chart's order
  assert.deepEqual(LQL.CARDS.map((c) => c.id), R.HOME_ORDER.slice(0, 5));
  assert.deepEqual(LQL.CARDS.map((c) => c.id), CARD_IDS);
  assert.deepEqual(Object.keys(LQL.CARD_LOOK), CARD_IDS);
  assert.deepEqual(Object.keys(R.HOME_HINTS), CARD_IDS);
  const perCard = [...css.matchAll(/#q-cat \.lt-tab\[data-quick="([^"]+)"\] \{ --lqc-tint:var\(--st-([a-z]+)-bg\); --lqc-ic:url\("data:image\/svg\+xml,([^"]+)"\); --lqc-say:"([^"]*)"; \}/g)];
  assert.deepEqual(perCard.map((m) => m[1]), CARD_IDS);
  assert.deepEqual(perCard.map((m) => m[2]), ['red', 'amber', 'green', 'blue', 'grey']);
  // each chart line = HOME_HINTS (never typed again)
  assert.deepEqual(perCard.map((m) => m[4]), CARD_IDS.map((id) => R.HOME_HINTS[id]));
  assert.deepEqual(LQL.CARDS.map((c) => c.line), CARD_IDS.map((id) => R.HOME_HINTS[id]));
  // each icon's colour = the matching --st-*-fg of the app's colour table; the SVG is escaped for a data URI
  for (const [i, c] of LQL.CARDS.entries()) {
    const m = STATUS_COLOUR_VARS.match(new RegExp('--st-' + c.tone + '-fg:\\s*(#[0-9a-fA-F]{6});'));
    assert.ok(m, c.tone);
    assert.equal(c.fg.toLowerCase(), m[1].toLowerCase(), c.id + ': the icon colour is the hue\'s -fg');
    const svg = perCard[i][3];
    assert.ok(!/[<>#]/.test(svg), c.id + ': escaped');
    assert.ok(svg.includes('%23' + c.fg.slice(1)) && !svg.includes('FG'), c.id + ': the colour is in');
    assert.equal(decodeURIComponent(svg), "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'>" + c.icon.replace(/FG/g, c.fg) + '</svg>');
  }
  // the card selector lists exactly the five: a tab the page does not know as a card can never become a sixth big card
  assert.ok(css.includes('#q-cat .lt-tab:is(' + CARD_IDS.map((id) => '[data-quick="' + id + '"]').join(', ') + ') { order:0;'));
  assert.ok(!css.includes('data-quick="none"') && !css.includes('data-quick="getting-info"') && !css.includes('data-quick="closed"') && !css.includes('data-quick=""'));
  // the chosen tab: a 3px gold edge = the 1px border + a 2px inset shadow
  assert.ok(css.includes('#q-cat .lt-tab.active { background:var(--navy); border-color:var(--lqc-gold); box-shadow:inset 0 0 0 2px var(--lqc-gold); }'));
  assert.equal(css.split('box-shadow:inset').length, 2, 'one inset shadow');
  // five in a row down to 761px; two to a row at 760px and under; no rule in between (three-then-two is not built)
  assert.ok(!css.includes('max-width:1000px') && !LQL.LEADS_PLAN_LIST_CSS.includes('max-width:1000px'));
  assert.deepEqual([...css.matchAll(/@media \(([^)]*)\)/g)].map((m) => m[1]), ['prefers-reduced-motion: no-preference', 'forced-colors: active', 'max-width:760px']);
  assert.ok(css.includes('flex:1 1 0; min-width:0; min-height:132px;'), 'five equal cards in one row');
  assert.ok(css.includes('flex:1 1 calc(50% - 4px); min-height:124px;'), 'two to a row on a phone');
  // the caption: the word "category", once in the words table, shown in capitals by CSS, silent to a screen reader
  assert.ok(css.includes('#q-cat::before { content:"Leads by category"; content:"Leads by category" / ""; order:-3;'));
  assert.ok(css.includes('text-transform:uppercase;'));
  assert.ok(css.includes('#q-cat .lt-tab:focus-visible { outline:2px solid #fff; outline-offset:2px; }'));
  assert.ok(css.includes('@media (forced-colors: active) { #q-cat .lt-tab.active { border-color:Highlight; border-width:3px; } }'));
  // generated: another table gives another sheet; hostile words are refused
  assert.ok(LQL.leadsCardsCss(LQL.CARDS.slice(0, 2), 'Leads').includes('content:"Leads"'));
  assert.throws(() => LQL.leadsCardsCss(LQL.CARDS, 'a"b'), /plain words/);
  assert.throws(() => LQL.leadsCardsCss([{ ...LQL.CARDS[0], line: 'x<y' }]), /plain words/);
  // the stage groups: no "Close all" rule; a heading is never styled through tr.row
  assert.ok(!LQL.GROUPS_CSS.includes('lql-st-close'));
  assert.ok(LQL.GROUPS_CSS.includes('.lql-grp-t { position:sticky; left:14px;'));
  assert.ok(LQL.GROUPS_CSS.includes('tr.lql-grp.zero .lql-grp-h { display:none; }'), 'an empty stage shows no hint');
  assert.ok(LQL.GROUPS_CSS.includes('@media print { .lql-strip, .lql-grp-x, .lql-chev { display:none !important; } .lql-grp-t { position:static; } }'));
  // the colour names the page gives a stage each have a rule
  for (const t of new Set(Object.values(LQL.STAGE_TONES).concat(['grey', 'green']))) assert.ok(LQL.GROUPS_CSS.includes('.lql-st.tone-' + t + ' { --grp:var(--st-' + t + '-solid); }'), t);
  // the old sheet row's rules are gone
  for (const gone of ['.lql-sheets', '#q-sheet', 'q-sheet-owner']) assert.ok(!LQL.LEADS_PLAN_LIST_CSS.includes(gone), gone);
});

test('the phone toolbar rule is in the category page\'s CSS and not in the off / panel page; neither is anything else of this page', () => {
  assert.equal(LQL.TOOLS_PHONE_CSS, '@media (max-width:760px) { .q-toolbar .q-tools { flex-wrap:wrap; } .q-toolbar .q-tools .q-search { flex:1 1 100%; } }');
  for (const g of [null, 'on']) {
    const on = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g });
    assert.equal(on.split(LQL.TOOLS_PHONE_CSS).length, 2, 'once');
    for (const lq of [null, 'off', 'panel']) {
      const off = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: 'on', LEAD_SHEET_OWNERS: OWNERS });
      for (const piece of [LQL.TOOLS_PHONE_CSS, '.q-tools .q-search { flex:1 1 100%', 'q-cat', 'lql-', 'lqc-', 'q-stage', 'btn-allcols', 'btn-due', 'due-n', 'Due today', 'Leads by category', 'lqlRenderRows', 'lqlGlanceShow', 'in groups by how far',
        LQL.PAGE_SENTENCE.trim(), LQL.EXPORT_TIP, LQL.EXPORT_NARROW, 'in the Expired group, under All']) {
        assert.ok(!off.includes(piece), `${lq} / ${g}: ${piece}`);
      }
      assert.ok(off.includes('in tabs by how far the booking invite has gone.'));
      assert.ok(off.includes('title="Download the leads shown below (this tab, with your search and filters) as an Excel file: name,'), 'the old Export hover');
      assert.ok(off.includes("narrow the list with a tab or a filter, 5000 at most.'"), 'the old "too many" words');
    }
  }
});

// ── At a glance, quieter (Faran's answer A2 = B, 2026-12-10): CSS only, only on the category page with the strip on ──

/** The rules of a style sheet, flat: [{ sel, body, at }] — at = the @media / @supports the rule sits in ('' = none). */
function cssRules(css, at) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    let depth = 1, j = open + 1;
    for (; j < text.length && depth; j++) { if (text[j] === '{') depth++; else if (text[j] === '}') depth--; }
    const sel = text.slice(i, open).trim(), body = text.slice(open + 1, j - 1);
    if (sel[0] === '@') out.push(...cssRules(body, sel)); else out.push({ sel, body: body.trim(), at: at || '' });
    i = j;
  }
  return out;
}
const declsOf = (body) => body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]);

test('at a glance, quieter (answer A2 = B): the rules are on the category page with the strip on — once, right after the strip\'s own CSS (not edited), the last thing in the style sheet; not on the off / panel page; absent while the strip is off', () => {
  const QUIET = LQL.GLANCE_QUIET_CSS;
  assert.equal(typeof QUIET, 'string');
  assert.ok(QUIET.trim().length > 0);
  for (const close of [null, 'on']) for (const r3 of [false, true]) for (const ow of [null, OWNERS]) {
    // the category page with the strip on: once, and exactly here — the strip's own CSS, then these rules, then the sheet ends
    const on = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on', LEAD_CLOSE: close, LEAD_SHEET_OWNERS: ow }, r3);
    assert.equal(on.split(QUIET).length, 2, 'once');
    assert.equal(on.split(GUI.LEADS_GLANCE_CSS).length, 2, 'the strip\'s own CSS once, every byte');
    assert.equal(on.split(GUI.LEADS_GLANCE_CSS + QUIET + '\n</style></head><body>').length, 2, 'right after the strip\'s own CSS, and last in the style sheet');
    assert.ok(on.indexOf(QUIET) > on.indexOf(LQL.LEADS_PLAN_LIST_CSS) + LQL.LEADS_PLAN_LIST_CSS.length, 'after the category page\'s own CSS too');
    assert.equal(on.split('<style>').length, 2, 'one style sheet');
    assert.ok(on.includes(GUI.leadsGlanceHtml()), 'the strip\'s place, as it is');
    // the category page with the strip OFF: absent (not "harmless") — no rule names the strip at all
    for (const g of [null, 'off', 'yes']) {
      const noStrip = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_CLOSE: close, LEAD_SHEET_OWNERS: ow }, r3);
      for (const piece of [QUIET, '#lg-strip', '.lg-box', '.lg-grid', 'id="lg-strip"', 'At a glance, quieter']) assert.ok(!noStrip.includes(piece), `strip off (${g}): ${piece}`);
    }
    // off / panel, the strip on or off: never there; with the strip on the sheet ends with the strip's own CSS, as it does live
    for (const lq of [null, 'off', 'panel']) for (const g of [null, 'on']) {
      const off = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: close, LEAD_SHEET_OWNERS: ow }, r3);
      for (const piece of [QUIET, '#lg-strip', 'At a glance, quieter', 'flex-flow:row wrap', 'min-width:min-content']) assert.ok(!off.includes(piece), `${lq} / ${g}: ${piece}`);
      if (g) assert.equal(off.split(GUI.LEADS_GLANCE_CSS + '\n</style></head><body>').length, 2, `${lq}: the sheet ends with the strip's own CSS`);
      else assert.ok(!off.includes('.lg-box'), `${lq}: no strip CSS at all`);
    }
  }
  // taken out in one edit: the page without the constant has no rule left that names the strip by its id
  const without = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }).replace(QUIET, () => '');
  assert.ok(!without.includes('#lg-strip') && without.includes(GUI.LEADS_GLANCE_CSS + '\n</style></head><body>'));
});

test('at a glance, quieter: every rule starts with the strip\'s id and so wins over the strip\'s class rules without !important; only the layout and the number\'s size change — no colour, edge, pressed look, keyboard ring or least height; the number is 17px and never splits; beside it a label keeps 8em, else the number goes under the label; 340px and under the four half-width boxes always have it under', () => {
  const QUIET = LQL.GLANCE_QUIET_CSS;
  assert.ok(!/[`\\]|\$\{/.test(QUIET), 'no backtick, backslash or dollar-brace');
  assert.ok(!QUIET.includes('!important'));
  const rules = cssRules(QUIET), own = cssRules(GUI.LEADS_GLANCE_CSS);
  // the strip's own rules: classes only (no id) — so one id in front beats every one of them, in their media and subgrid rules too
  assert.ok(own.length > 20);
  for (const r of own) assert.ok(!r.sel.includes('#'), 'the strip\'s own selector has no id: ' + r.sel);
  assert.deepEqual(rules.map((r) => r.sel), ['#lg-strip .lg-grid', '#lg-strip .lg-box', '#lg-strip .lg-l', '#lg-strip .lg-n', '#lg-strip .lg-b', '#lg-strip .lg-grid', '#lg-strip .lg-box:not([data-lg="E"]) .lg-l']);
  assert.deepEqual(rules.map((r) => r.at), ['', '', '', '', '', '@media (max-width:760px)', '@media (max-width:340px)']);
  for (const r of rules) assert.ok(r.sel.startsWith('#lg-strip '), 'starts with the strip\'s id: ' + r.sel);
  // the id and the classes are the strip's own (its markup is not edited)
  assert.ok(GUI.leadsGlanceHtml().includes('<section id="lg-strip" class="lg"'));
  const ui = GUI.leadsGlanceUi.toString();
  for (const cls of ['lg-l', 'lg-n', 'lg-b', 'lg-grid']) assert.ok(ui.includes('class="' + cls + '"'), cls);
  assert.ok(ui.includes("var cls = 'lg-box lg-'"));
  // what the rules may touch: the layout, the spacing and the number's size — nothing else
  const ALLOWED = ['row-gap', 'margin-bottom', 'display', 'flex-flow', 'align-items', 'align-content', 'gap', 'grid-row', 'padding-top', 'padding-bottom', 'flex', 'flex-basis', 'min-width', 'align-self', 'overflow-wrap', 'font-size', 'line-height', 'white-space'];
  const by = {};
  for (const r of rules) for (const [k, v] of declsOf(r.body)) {
    assert.ok(ALLOWED.includes(k), 'not a layout property: ' + k);
    by[(r.at ? r.at + ' ' : '') + r.sel + ' ' + k] = v;
  }
  for (const never of ['color', 'background', 'border', 'box-shadow', 'outline', 'min-height', 'font-variant', 'font-weight', 'text-transform', 'content', 'grid-column', 'grid-template-columns', 'opacity', 'visibility']) {
    assert.ok(!new RegExp('(^|[;{\\s])' + never + '[a-z-]*\\s*:').test(QUIET.replace(/\/\*[\s\S]*?\*\//g, '')), 'never set: ' + never);
  }
  // each box: a wrapping row — the label and the number on the first line on one baseline, the small words under them at full width
  assert.equal(by['#lg-strip .lg-box display'], 'flex');
  assert.equal(by['#lg-strip .lg-box flex-flow'], 'row wrap');
  assert.equal(by['#lg-strip .lg-box align-items'], 'baseline');
  assert.equal(by['#lg-strip .lg-box grid-row'], 'auto', 'one row of the strip\'s grid (the live look spans three shared rows)');
  assert.equal(by['#lg-strip .lg-box margin-bottom'], '0');
  assert.equal(by['#lg-strip .lg-grid margin-bottom'], '0');
  assert.equal(by['#lg-strip .lg-grid row-gap'], '10px');
  assert.equal(by['@media (max-width:760px) #lg-strip .lg-grid row-gap'], '8px');
  assert.equal(by['#lg-strip .lg-b flex'], '0 0 100%');
  // the label: takes the room that is left and wraps between words only. Beside its number it keeps 8em (88px at its
  // 11px) — or its longest word when that is wider — so it is never a word a line (look review 2026-12-10: with no
  // least width "Typical wait for first invite" stood in five lines beside "1.5 hours", in a box taller than the live
  // one). Where 8em does not fit, the number goes under the label instead. (The strip's own "overflow-wrap:anywhere"
  // would let the label shrink to a letter.)
  assert.equal(by['#lg-strip .lg-l flex'], '1 1 8em');
  assert.ok(GUI.LEADS_GLANCE_CSS.includes('.lg-l { font-size:11px;'), 'the label is 11px, so 8em is 88px');
  assert.equal(by['#lg-strip .lg-l min-width'], 'min-content');
  assert.equal(by['#lg-strip .lg-l overflow-wrap'], 'break-word');
  assert.equal(by['#lg-strip .lg-l align-self'], 'baseline', 'the strip\'s subgrid rule sets align-self:start on the label; the baseline is put back');
  assert.ok(GUI.LEADS_GLANCE_CSS.includes('.lg-l { align-self:start; }') && GUI.LEADS_GLANCE_CSS.includes('overflow-wrap:anywhere;'));
  // the number: smaller, never split; its tabular figures and its colours are the strip's own. It has no margin of its
  // own: beside the label it is on the right because the label takes the room that is left; under the label it starts
  // at the left, where it is on the live strip
  assert.equal(by['#lg-strip .lg-n font-size'], '17px');
  assert.equal(by['#lg-strip .lg-n white-space'], 'nowrap');
  assert.equal(by['#lg-strip .lg-n flex'], 'none');
  assert.deepEqual(declsOf(rules[3].body).map((d) => d[0]), ['flex', 'font-size', 'line-height', 'white-space'], 'the number\'s rule: nothing that would push it to the right when it is under the label');
  assert.ok(!/margin-left|margin-inline|justify-content|text-align/.test(QUIET), 'nothing pushes a number under its label to the right');
  // a phone 340px wide and under (the strip's own rule makes two columns at 600px and under, box E the full width): in the
  // four half-width boxes the label takes the whole line, so the number is ALWAYS under it — an even row; box E is left as it is
  assert.equal(rules[6].body, 'flex-basis:100%;');
  assert.equal(by['@media (max-width:340px) #lg-strip .lg-box:not([data-lg="E"]) .lg-l flex-basis'], '100%');
  assert.ok(GUI.LEADS_GLANCE_CSS.includes('.lg-grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }') && GUI.leadsGlanceUi.toString().includes("data-lg=\"' + b.id + '\""), 'the two columns and the box ids are the strip\'s own');
  assert.ok(GUI.LEADS_GLANCE_CSS.includes('.lg-n { font-size:24px; font-weight:800; line-height:1.15; color:var(--lg-fg, var(--navy)); font-variant-numeric:tabular-nums; }'));
  assert.ok(GUI.LEADS_GLANCE_CSS.includes('.lg-n { font-size:20px; }'), 'the strip\'s own phone size, which the 17px wins over');
  // what stays the strip's own, word for word: the least height, the left edge, the pressed look, the keyboard ring, the waiting grey
  for (const kept of ['min-height:44px;', 'border-left:4px solid var(--lg-solid, var(--st-grey-solid));', '.lg-box:focus-visible { outline:2px solid var(--st-focus); outline-offset:2px; }',
    '.lg-box.on { background:var(--lg-bg, var(--st-grey-bg)); border-color:var(--lg-solid, var(--navy)); box-shadow:inset 0 0 0 1px var(--lg-solid, var(--navy)); }', '.lg-wait .lg-n { color:#64748b; }',
    '.lg-box[data-lg="E"] { grid-column:1 / -1; }']) assert.ok(GUI.LEADS_GLANCE_CSS.includes(kept), kept);
});

test('on: the page is the panel page plus only these pieces — the CSS, the page sentence, the word "groups", the panel markup, the Export hover and its "too many" words, the Due today and All columns buttons, the rows script, the list script, the strip script, the start script', () => {
  for (const g of [null, 'on']) for (const close of [null, 'on']) for (const r3 of [false, true]) {
    const panel = leadsHtml({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: g }, r3);
    const on = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_CLOSE: close, LEAD_SHEET_OWNERS: OWNERS }, r3);
    const r3Words = r3 ? 'Dec 15, 2026' : '', r3Short = r3 ? 'Dec 15' : '';
    const cfg = { owners: require('../src/services/leadSheetOwners').parse(OWNERS).owners, close: !!close, glance: !!g, r3: r3Words };
    let x = on;
    const cut = (piece, what) => { assert.equal(x.split(piece).length, 2, 'exactly once: ' + what); x = x.replace(piece, () => ''); };
    const swap = (a, b, what) => { assert.equal(x.split(a).length, 2, 'exactly once: ' + what); x = x.replace(a, () => b); };
    cut(LQL.LEADS_PLAN_LIST_CSS, 'CSS');
    if (g) cut(LQL.GLANCE_QUIET_CSS, 'the quieter at-a-glance CSS (answer A2 = B) — only with the strip on');
    cut(LQL.PAGE_SENTENCE, 'page sentence');
    swap('in groups by how far the booking invite has gone.', 'in tabs by how far the booking invite has gone.', 'the word for the stages');
    cut(LQL.CAT_HTML, 'the panel markup');
    cut(LQL.TOOLS_HTML, 'the Due today and All columns buttons');
    swap('title="' + LQL.EXPORT_TIP + ' as an Excel file: name,', 'title="Download the leads shown below (this tab, with your search and filters) as an Excel file: name,', 'the Export hover');
    swap("narrow the list with " + LQL.EXPORT_NARROW + ", 5000 at most.'", "narrow the list with a tab or a filter, 5000 at most.'", 'the "too many for one file" words');
    cut('\n<script>' + LQL.leadsPlanListScript() + '</script>', 'the start script');
    const offRows = panel.slice(panel.indexOf("var SHOWN=[], SHOWN_TAB='';"), panel.indexOf('function load(){') - 1);
    swap(LQL.leadsPlanRowsJs(cfg), offRows, 'the rows script');
    swap(LF.leadsTableScript({ glance: !!g, lq: true, close: !!close, r3: r3Words }), LF.leadsTableScript({ glance: !!g, r3: r3Words }), 'the list script');
    if (g) swap(GUI.leadsGlanceScript({ lq: true, close: !!close, r3: r3Short }), GUI.leadsGlanceScript({ r3: r3Short }), 'the strip script');
    assert.equal(x, panel, `nothing else differs (glance ${g}, closing ${close}, 3rd reminder ${r3})`);
  }
});

test('every page script parses: at a glance on / off × closing on / off × the 3rd reminder live / not × odd owner names; no switch name on the page; the page sentence', () => {
  const odd = 'urgent-ready=<script>`x${y}\\z</script>; no-fit=Zoë O’Neil; future=it\'s "me"';
  for (const g of [null, 'on']) for (const close of [null, 'on']) for (const r3 of [false, true]) for (const ow of [null, OWNERS, odd]) {
    const html = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_CLOSE: close, LEAD_SHEET_OWNERS: ow }, r3);
    const js = scriptsOf(html);
    assert.equal(js.length, g ? 4 : 3);
    for (const s of js) assert.doesNotThrow(() => new vm.Script(s), `${g} / ${close} / ${r3} / ${ow}`);
    for (const w of ['LEAD_QUALIFY', 'LEAD_CLOSE', 'LEAD_SHEET_OWNERS', 'LEADS_GLANCE', 'BOOKING_REMINDER_3', 'switched on', 'switched off']) assert.ok(!html.includes(w), w);
    assert.equal(html.split("var SHOWN=[], SHOWN_TAB='';").length, 2, 'the Export globals line once');
    assert.equal(html.split('function renderRows(rows,why,st,h){ return lqlRenderRows(rows,why,st,h); }').length, 2);
    assert.ok(!html.includes('<td colspan="12"'), 'the old 12-column empty row is not on the category page');
    assert.ok(html.includes('"close":' + (close ? 'true' : 'false') + ',"glance":' + (g ? 'true' : 'false') + ','));
    assert.equal(html.includes('"reminder3":"amber"'), r3, 'the 3rd reminder\'s group colour only while it is live');
    assert.ok(html.includes(' The cards at the top sort the leads by category, from each lead’s Lead plan and Outcome.</p>'), 'the page sentence ends with the new words');
    assert.ok(html.includes((g ? 'urgent leads first, then newest first' : 'newest first') + ', in groups by how far the booking invite has gone. Once a consultation is booked, the lead moves to Consultations.'));
  }
});
