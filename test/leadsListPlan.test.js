'use strict';

// The Leads list core with the Lead plan (Round 2 Part B, LEAD_QUALIFY=on): the "Lead plan" column's filters (lane, next
// step), "Review needed only", the sort by lane, the page hook o.pickCols and the columns — and, since 2026-12-10 (Faran:
// the five chart categories are the top-level tabs, the booking stages are groups under each), the engine's own tab row
// as the CATEGORY tabs (the facet "home"), the stage as an ordinary filter, "Due today" and "Plan not finished", the
// page's own kept state, and the 3rd reminder as a stage, never a tab. Without the Lead plan the list script is exactly
// 101eec0's (sha256 pins). What the page draws around the engine is the page's (test/leadsSheetsUi.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('crypto');

const LF = require('../src/routes/leadsTableFilters');
const LFil = require('../src/routes/listFilters');
const { El, parseHtml } = require('./helpers/fakeDom');
const LQL = require('../src/routes/leadsPlanListUi');
const R = require('../src/services/leadPlanRules');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const BASE = { glance: 'c34ffe5a4b8ac1cab878197f46b8b40713451094d1ef59aeae085494343a12b0', plain: '27fa0b1742ebd66c6c8373dd78652dbae40860a4cdeada757f3e9e4c1a988fe5' };
const CTX = (o) => ({ lq: true, words: LF.LEADS_PLAN_WORDS, ...(o || {}) });

test('without the Lead plan the list script is 101eec0\'s, for each glance value; with it, the add-ons wrap the same spec and options', () => {
  for (const g of [false, true]) {
    assert.equal(LF.leadsTableScript({ glance: g }), LF.leadsTableScript({ glance: g, lq: false, close: true }));
    assert.equal(sha(LF.leadsTableScript({ glance: g, lq: false })), BASE[g ? 'glance' : 'plain']);
    const on = LF.leadsTableScript({ glance: g, lq: true, close: false });
    new vm.Script(on);
    assert.ok(on.includes('function leadsTablePlanSpec(ctx)') && on.includes('function leadsTablePlanOpts(ctx)'));
    assert.ok(on.includes(LF.leadsTableSpec.toString()) && on.includes(LF.leadsTableOpts.toString()), 'the spec and options as they are');
    assert.equal(on.includes('glanceWindow: function ()'), g);
    assert.equal(on.includes(LF.leadsGlanceFlags.toString()), g);
    assert.ok(on.includes('lq: true, close: false, words: ' + JSON.stringify(LF.LEADS_PLAN_WORDS)));
    for (const piece of [LF.leadsPlanAddOn.toString(), LF.leadsPlanOpts.toString(), JSON.stringify(LF.LEADS_PLAN_WORDS)]) assert.ok(!piece.includes('`') && !piece.includes('${') && !piece.includes('\\'));
  }
  assert.ok(LF.leadsTableScript({ lq: true, close: true }).includes('close: true'));
  // the shared engine and the Leads spec / options carry none of it
  for (const src of [LFil.listCore.toString(), LFil.listTableUi.toString(), LF.leadsTableSpec.toString(), LF.leadsTableOpts.toString()]) {
    for (const w of ['lqlInSheet', 'lqlPickCols', 'leadPlan', 'Review needed only']) assert.ok(!src.includes(w), w);
  }
  assert.deepEqual(Object.keys(LF.leadsTableCore().FLAGS), ['urgent']);
});

// ══ The options and the core ═══════════════════════════════════════════════════════════════════════════════════

const HOME_TABS = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info'];
const RECEIVED_NOTE = 'While no other sort is picked: newest first, inside each stage group. With “Due today” or “Plan not finished” on: existing and previous clients first, then reviews, overdue (oldest first), lane, newest.';
const RECEIVED_NOTE_GLANCE = 'While no other sort is picked: urgent leads first, then newest first, inside each stage group. With “Due today” or “Plan not finished” on: existing and previous clients first, then reviews, overdue (oldest first), lane, newest.';
const PLAN_NOTE = 'These lines count what is saved in each Lead plan. The cards at the top also use open reviews and Outcomes, so a card and a line here with the same name can show different numbers.';

test('the options: the category tab row (home, #q-cat, All last, its own kept tab, NO default), the page\'s own state key, pickCols and no countable; the columns in table order; the notes', () => {
  const off = LF.leadsTableOpts();
  assert.ok(!('countable' in off) && !('pickCols' in off));
  const on = LF.leadsPlanOpts(LF.leadsTableOpts(), CTX());
  // the engine counts the tabs itself: no o.countable
  assert.ok(!('countable' in on));
  assert.equal(on.pickCols, 'lqlPickCols');
  // its own kept state: never the old page's key
  assert.equal(on.key, 'tdot_list_leads_plan_v1');
  assert.equal(off.key, 'tdot_leads_table_v1');
  assert.ok(on.key.startsWith('tdot_list_'), 'Sign Out clears every tdot_list_ key');
  // the tab row: the categories, never the stages
  assert.deepEqual(on.quick, { facet: 'home', box: 'q-cat', tabs: true, allLast: true, all: 'All', storeKey: 'tdot_list_leads_cat', values: HOME_TABS, hints: R.HOME_TIPS });
  assert.ok(!('default' in on.quick), 'no default: a new browser tab opens on All');
  assert.ok(on.quick.storeKey.startsWith('tdot_list_') && on.quick.storeKey !== off.quick.storeKey);
  assert.deepEqual(on.quick.values, R.HOME_ORDER);
  // Closed is a tab only while closing is on, last (the add-on keeps it apart, so the engine draws it after All)
  assert.deepEqual(LF.leadsPlanOpts(LF.leadsTableOpts(), CTX({ close: true })).quick.values, [...HOME_TABS, 'closed']);
  for (const v of [...HOME_TABS, 'closed', '']) assert.ok(on.quick.hints[v], 'a hover hint for ' + JSON.stringify(v));
  // the options without the Lead plan are not touched: the stage tabs, opening on New
  assert.deepEqual([off.quick.facet, off.quick.box, off.quick.storeKey, off.quick.default, off.quick.values], ['phase', 'q-phase', 'tdot_list_leads_tab', 'new', ['new', 'invite', 'reminder1', 'reminder2', 'expired']]);
  // the columns
  assert.deepEqual(on.cols.map((c) => c.id), LQL.LQL_COL_IDS);
  assert.deepEqual(LF.leadsPlanOpts(LF.leadsGlanceOpts(LF.leadsTableOpts()), CTX({ glance: true })).cols.map((c) => c.id), LQL.LQL_COL_IDS);
  for (const c of on.cols) {
    if (c.sort) assert.equal((c.sortDirs || []).length, c.sortText.length, c.id);
    if (c.id !== 'del') assert.ok(c.label, c.id + ' has a label');
    assert.ok(!c.tabs, 'no column has tabs: the page picks them');
  }
  const lp = on.cols.find((c) => c.id === 'leadPlan');
  assert.deepEqual([lp.label, lp.menu, lp.facets, lp.flags, lp.sort, lp.sortText, lp.sortDirs],
    ['Lead plan', 'facet', ['lane', 'nextStep'], ['review', 'unfinished'], 'lane', ['Most urgent first', 'Least urgent first'], ['asc', 'desc']]);
  assert.equal(lp.note, PLAN_NOTE, 'a card counts homes, a line in this panel counts the saved lane');
  for (const id of ['due', 'missing', 'closed']) { const c = on.cols.find((x) => x.id === id); assert.ok(!c.menu && !c.sort); }
  assert.deepEqual(on.cols.filter((c) => ['due', 'missing', 'closed'].includes(c.id)).map((c) => c.label), ['Due', 'Missing', 'Closed']);
  // no column offers the stage or the category as a tick-box filter
  const offered = [].concat(...on.cols.map((c) => c.facets || []));
  assert.ok(!offered.includes('phase') && !offered.includes('home'), offered.join());
  // the Received note
  const rec = (o) => o.cols.find((c) => c.id === 'received').note;
  assert.equal(rec(on), RECEIVED_NOTE);
  assert.equal(rec(LF.leadsPlanOpts(LF.leadsGlanceOpts(LF.leadsTableOpts()), CTX({ glance: true }))), RECEIVED_NOTE_GLANCE);
  for (const o of [on, LF.leadsPlanOpts(LF.leadsTableOpts(), CTX({ close: true, glance: true }))]) assert.doesNotMatch(JSON.stringify(o), /sheet|undefined/i, 'no word of the sheets layer, nothing missing');
});

test('the words: every new sentence of the list add-on is in ONE place (LEADS_PLAN_SAY), the tab words are leadPlanRules\' own, all plain text', () => {
  // DRAFT words (build spec §3.2, §6): pinned so a change is seen; they change only with Faran's word
  assert.deepEqual(LF.LEADS_PLAN_SAY, {
    category: 'Category', dueToday: 'Due today', unfinished: 'Plan not finished',
    receivedNote: { start: 'While no other sort is picked: ', glance: 'urgent leads first, then ',
      end: 'newest first, inside each stage group. With “Due today” or “Plan not finished” on: existing and previous clients first, then reviews, overdue (oldest first), lane, newest.' },
    planNote: PLAN_NOTE,
  });
  const W = LF.LEADS_PLAN_WORDS;
  assert.deepEqual(Object.keys(W), ['lanes', 'unread', 'next', 'laneOrder', 'nextOrder', 'homes', 'homeOrder', 'homeTips', 'say']);
  assert.equal(W.homes, R.HOME_WORDS);
  assert.equal(W.homeOrder, R.HOME_ORDER);
  assert.equal(W.homeTips, R.HOME_TIPS);
  assert.equal(W.say, LF.LEADS_PLAN_SAY);
  assert.ok(!('homeHints' in W), 'the chart lines (HOME_HINTS) are the cards\' own, not the hover hints');
  assert.doesNotMatch(JSON.stringify(W), /[<\\`]|\$\{/);
  // the page functions carry none of the new sentences themselves: they come in through ctx.words
  for (const f of [LF.leadsPlanAddOn, LF.leadsPlanOpts]) {
    const src = f.toString().replace(/\/\*[\s\S]*?\*\//g, '');   // the code, without its comments
    for (const w of ['Due today', 'Plan not finished', 'Category', 'While no other sort', 'These lines count', 'Not classified yet', 'No current service fit']) assert.ok(!src.includes(w), f.name + ': ' + w);
    assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), f.name);
  }
  // …and with no words at all nothing is drawn as "undefined"
  const bare = LF.leadsPlanOpts(LF.leadsTableOpts(), {});
  assert.equal(bare.cols.find((c) => c.id === 'received').note, '');
  assert.equal(bare.cols.find((c) => c.id === 'leadPlan').note, undefined);
  assert.deepEqual([bare.quick.all, bare.quick.values, bare.quick.hints], ['All', [], {}]);
});

// Review 2026-12-10 (live safety): adminLeads requires leadsTableFilters when the app starts, whatever LEAD_QUALIFY says.
// The plain-text check there once ran over ALL the words when the file loaded — the DRAFT sentences included — so one
// straight double quote in a hover hint would have stopped the whole app with the switch off. Now: the words the page
// carried before the category tabs are checked at load (as before); the new words only when the list script WITH the
// Lead plan is built.
test('a draft word that is not plain text never stops the app: the file still loads and the scripts without the Lead plan are 101eec0\'s — only the list script with the Lead plan refuses', () => {
  const Module = require('node:module'), fs = require('node:fs'), path = require('node:path');
  const file = require.resolve('../src/routes/leadsTableFilters'), source = fs.readFileSync(file, 'utf8');
  /** A second copy of the file, loaded the way the app loads it — with one of its words changed in memory only. */
  const load = (edit) => {
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    const src = edit ? edit(source) : source;
    if (edit) assert.notEqual(src, source, 'the word to change was found');
    m._compile(src, file);
    return m.exports;
  };
  const offIsUnchanged = (L, what) => {
    for (const g of [false, true]) assert.equal(sha(L.leadsTableScript({ glance: g })), BASE[g ? 'glance' : 'plain'], what + ': the script without the Lead plan, glance ' + g);
    for (const g of [false, true]) assert.equal(L.leadsTableScript({ glance: g, r3: 'Dec 15, 2026' }), LF.leadsTableScript({ glance: g, r3: 'Dec 15, 2026' }), what + ': with the 3rd reminder, glance ' + g);
  };
  const onRefuses = (L, what) => {
    for (const o of [{ lq: true }, { lq: true, glance: true, close: true }, { lq: true, r3: 'Dec 15, 2026' }]) {
      assert.throws(() => L.leadsTableScript(o), /the Lead plan words must be plain text/, what + ' ' + JSON.stringify(o));
    }
    assert.throws(() => L.leadsPlanWordsJson(), /no straight double quote, no <, no backslash, no backtick/, what);
  };
  // the words as they are: both copies build the same scripts, with and without the Lead plan
  const same = load();
  offIsUnchanged(same, 'unchanged');
  for (const o of [{ lq: true }, { lq: true, glance: true, close: true }, { lq: true, r3: 'Dec 15, 2026' }]) assert.equal(same.leadsTableScript(o), LF.leadsTableScript(o));
  assert.equal(same.leadsPlanWordsJson(), JSON.stringify(LF.LEADS_PLAN_WORDS));

  // 1. a word of leadPlanRules (shared by both copies): changed in memory, put back afterwards
  const BAD = ['say "this"', 'a<b', 'a\\b', 'a`b', 'a${b}', 'two\nlines'];
  for (const [obj, key] of [[R.HOME_TIPS, 'future'], [R.HOME_TIPS, ''], [R.HOME_WORDS, 'no-fit'], [R.HOME_WORDS, 'none']]) {
    const was = obj[key];
    for (const bad of BAD) {
      try {
        obj[key] = bad;
        const L = load();   // the app's start: it must load
        offIsUnchanged(L, key + ' = ' + bad);
        onRefuses(L, key + ' = ' + bad);
        onRefuses(LF, key + ' = ' + bad);   // the copy already loaded checks on every build too
      } finally { obj[key] = was; }
    }
  }
  // 2. a word of this file's own LEADS_PLAN_SAY: the file's text changed in memory, as the next word edit would
  for (const [from, to] of [
    ["dueToday: 'Due today',", "dueToday: 'Due \"today\"',"],
    ["category: 'Category',", "category: 'Cat<b>egory',"],
    ["start: 'While no other sort is picked: ',", "start: 'While no other sort is picked:\\n',"],
    ['so a card and a line here with the same name can show different numbers.', 'so a card and a line here with the "same" name can show different numbers.'],
  ]) {
    const L = load((t) => t.split(from).join(to));
    offIsUnchanged(L, to);
    onRefuses(L, to);
  }
  // 3. the words the page carried before the category tabs are still checked when the file loads, as at 1bf4213
  for (const [obj, key] of [[R.LANES, 'red'], [R.NEXT, 'consultation']]) {
    const was = obj[key];
    try { obj[key] = 'a<b'; assert.throws(() => load(), /the Lead plan words must be plain text/, key); } finally { obj[key] = was; }
  }
  // …and everything is as it was
  assert.equal(load().leadsTableScript({ lq: true }), LF.leadsTableScript({ lq: true }));
  assert.doesNotThrow(() => LF.leadsPlanWordsJson());
});

test('the core: the Lead plan filter (order, words, unread, not classified), the Next step filter, "Review needed only", the sort by lane; the category and the stage facets; the two new filters', () => {
  const LT = LF.leadsTableCore(CTX());
  const rows = [
    { id: '1', planState: 'ok', lane: 'red', nextStep: 'consultation', urgency: 'urgent', home: 'urgent-ready' },
    { id: '2', planState: 'ok', lane: 'orange', nextStep: '', urgency: 'review', review: true, today: true, triage: true, home: 'urgent-unclear' },      // a forced review
    { id: '3', planState: 'ok', lane: 'orange', nextStep: 'assess', urgency: 'review', review: false, home: 'urgent-unclear' }, // a hand-picked review, its step due later
    { id: '4', planState: 'ok', lane: 'green', nextStep: 'consultation', urgency: 'standard', home: 'standard-ready' },
    { id: '5', planState: 'ok', lane: 'blue', nextStep: 'nurture', urgency: 'standard', home: 'future' },
    { id: '6', planState: 'ok', lane: 'info', nextStep: 'getinfo', urgency: 'standard', today: true, home: 'getting-info' },
    { id: '7', planState: 'unread', lane: '', nextStep: '', urgency: '', triage: true, home: 'none' },
    { id: '8', planState: 'ok', lane: '', nextStep: '', urgency: '', triage: true, home: 'none' },
  ];
  const st = LT.emptyState();
  assert.deepEqual(LT.facetCounts(rows, st, 'lane').map((x) => [x.value, x.label, x.count]),
    [['red', 'Urgent + ready', 1], ['orange', 'Urgent + unclear', 2], ['green', 'Standard + ready', 1], ['blue', 'Future potential', 1],
      ['info', 'Getting information', 1], ['unread', 'Could not read', 1], [LT.NONE, 'Not classified', 1]]);
  assert.deepEqual(LT.facetCounts(rows, st, 'nextStep').map((x) => x.label),
    ['Consultation', 'Nurture', 'Further assessment', 'Get the missing information', 'No next step']);
  st.review = true;
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['2', '3'], 'the forced and the hand-picked review');
  assert.deepEqual(LT.chips(st).map((c) => c.text), ['Review needed only']);
  st.review = false;
  st.sel.lane = ['unread', LT.NONE];
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['7', '8']);
  assert.deepEqual(LT.chips(st).map((c) => c.text), ['Lead plan: Could not read, Not classified']);
  delete st.sel.lane;
  assert.deepEqual(LT.sortRows(rows, { key: 'lane', dir: 'asc' }).map((r) => r.id), ['1', '2', '3', '4', '6', '5', '7', '8'], 'LANE_ORDER; unread with Not classified');
  assert.deepEqual(R.LANE_ORDER, ['red', 'orange', 'green', 'info', 'blue', '', 'grey']);
  // Closed is a Lead plan choice only while closing is on
  assert.ok(!LT.FACETS.lane.order.includes('grey'));
  assert.ok(LF.leadsTableCore(CTX({ close: true })).FACETS.lane.order.includes('grey'));

  // the STAGE: its order and words are the stage's own, but it is an ordinary filter now (a chip), no longer the tab row
  assert.deepEqual(LT.FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'expired']);
  assert.equal(LT.FACETS.phase.quick, false);
  assert.equal(LT.FACETS.phase.label, 'Stage');
  assert.deepEqual(LT.FACETS.phase.order.map((v) => LT.labelOf('phase', v)), ['New', 'Invite sent', '1st reminder', '2nd reminder', 'Expired']);
  assert.ok(!LT.FACETS.phase.apart);
  st.sel.phase = ['new'];
  assert.deepEqual(LT.chips(st).map((c) => c.text), ['Stage: New']);
  delete st.sel.phase;
  // …and the spec the page carries without the Lead plan is not touched (the add-on works on a copy)
  const plainCore = LF.leadsTableCore();
  assert.equal(plainCore.FACETS.phase.quick, true);
  assert.ok(!('home' in plainCore.FACETS) && !('lane' in plainCore.FACETS));

  // the CATEGORY: the one tab row
  const H = LT.FACETS.home;
  assert.deepEqual([H.quick, H.label, H.order, H.apart], [true, 'Category', HOME_TABS, []]);
  assert.deepEqual(HOME_TABS.map((v) => LT.labelOf('home', v)), ['Urgent + ready', 'Urgent + unclear', 'Standard + ready', 'Future potential', 'No current service fit', 'Not classified yet', 'Getting information']);
  const withClose = LF.leadsTableCore(CTX({ close: true })).FACETS.home;
  assert.deepEqual([withClose.order, withClose.apart], [[...HOME_TABS, 'closed'], ['closed']]);
  assert.equal(LF.leadsTableCore(CTX({ close: true })).labelOf('home', 'closed'), 'Closed');
  // a row's tab: its home; Not Wanted has none (under All only); a missing or unknown home is Not classified yet
  const tab = (home, core) => (core || LT).valuesOf('home', { home });
  for (const v of HOME_TABS) assert.deepEqual(tab(v), [v]);
  assert.deepEqual(tab('not-wanted'), [LT.NONE]);
  for (const odd of [undefined, null, '', 'weird-new-id', 'today', 'triage', '__none__']) assert.deepEqual(tab(odd), ['none'], String(odd));
  assert.deepEqual(tab('closed'), ['none'], 'closing off: no closure is in force, so no row says closed — a stale one is not lost');
  assert.deepEqual(tab('closed', LF.leadsTableCore(CTX({ close: true }))), ['closed']);
  assert.deepEqual(tab(' future '), ['future']);
  // a tab choice shows no chip (it is the tab row); a kept choice outside the tabs is dropped
  st.sel.home = ['future'];
  assert.deepEqual(LT.chips(st), []);
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['5']);
  delete st.sel.home;
  assert.ok(!LT.normalizeState({ sel: { home: ['__none__'] } }).sel.home);
  assert.ok(!LT.normalizeState({ sel: { home: ['closed', 'today'] } }).sel.home, 'closing off');
  assert.deepEqual(LT.normalizeState({ sel: { home: ['future'], phase: ['expired'] } }).sel, { home: ['future'], phase: ['expired'] });

  // the two new filters
  assert.deepEqual(Object.keys(LT.FLAGS), ['urgent', 'review', 'dueToday', 'unfinished']);
  assert.deepEqual([LT.FLAGS.dueToday.chip, LT.FLAGS.unfinished.chip], ['Due today', 'Plan not finished']);
  st.dueToday = true;
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['2', '6'], 'the row\'s own "today"; NOT the hand-picked review whose step is due later');
  assert.deepEqual(LT.chips(st).map((c) => c.text), ['Due today']);
  // an open review under Urgent + unclear is due even when the row is not on its own "today" (it has an Outcome)
  const D = LT.FLAGS.dueToday.test;
  assert.equal(D({ today: false, review: true, home: 'urgent-unclear' }), true);
  assert.equal(D({ today: false, review: false, home: 'urgent-unclear' }), false, 'hand-picked "Human review required", not due');
  assert.equal(D({ today: false, review: true, home: 'not-wanted' }), false, 'a Not Wanted lead with a deadline is not due');
  assert.equal(D({ today: false, review: true, home: 'closed' }), false);
  assert.equal(D({ today: true, review: false, home: 'standard-ready' }), true);
  assert.equal(D({}), false);
  st.dueToday = false; st.unfinished = true;
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['2', '7', '8'], 'exactly the rows with triage');
  assert.deepEqual(LT.chips(st).map((c) => c.text), ['Plan not finished']);
  st.unfinished = false;
  // with the glance too: both sets of flags
  assert.deepEqual(Object.keys(LF.leadsTableCore(CTX({ glance: true })).FLAGS), ['urgent', 'noOutcome', 'expiredRecent', 'noTest', 'review', 'dueToday', 'unfinished']);
  // the words are plain text for a page script
  assert.doesNotMatch(JSON.stringify(LF.LEADS_PLAN_WORDS), /[<\\`]|\$\{/);
});

// ══ The list script on a small page: the engine's own tab row as the category tabs ═════════════════════════════
// The REAL list script (leadsTableScript → the shared engine, unedited) runs on the repo's small fake DOM. The page's
// own functions (renderRows, lqlPickCols) are stand-ins that log; the real ones are the page's (test/leadsSheetsUi.test.js
// until the page is rebuilt for categories). Offline: no server, no network.

if (!Object.getOwnPropertyDescriptor(El.prototype, 'innerHTML')) {
  Object.defineProperty(El.prototype, 'innerHTML', {
    configurable: true,
    set(v) {
      for (const n of this._nodes) n.parentElement = null;
      this._nodes = [];
      const w = parseHtml('<div id="__wrap">' + String(v) + '</div>').html.querySelector('#__wrap');
      for (const n of w.childNodes) this.appendChild(n);
    },
  });
}
const FOCUS = { el: null };
El.prototype.focus = function focus() { FOCUS.el = this; };
El.prototype.click = function click() { if (typeof this.onclick === 'function') this.onclick({ type: 'click', target: this, stopPropagation() {} }); };
El.prototype.getBoundingClientRect = function getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 20 }; };
El.prototype.isConnected = true;

function store(init) {
  const m = { ...(init || {}) };
  return { m, getItem: (k) => (Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
const PAGE = '<html><body>'
  + '<div class="lt-tabs" id="q-cat" role="tablist" aria-label="Leads by category"></div>'   // the category tab row (the new page)
  + '<div class="lt-tabs" id="q-phase"></div>'                                                // the old page's stage tab row
  + '<h2>Awaiting booking <span id="q-count"></span></h2>'
  + '<div class="q-search"><input id="q-search" type="search"></div>'
  + '<div id="q-chips" class="q-chips" style="display:none"></div>'
  + '<table><thead><tr id="q-headrow"></tr></thead><tbody id="qbody"></tbody></table>'
  + '</body></html>';
const j = (v) => JSON.stringify(v);
const sum = (a) => a.reduce((x, y) => x + y, 0);

/** A small page with a list script running on it. o: { script, session, signedOut, box ('q-cat' | 'q-phase': the tab row to read) }. */
function page(o) {
  o = o || {};
  const dom = parseHtml(PAGE), doc = dom.document;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => FOCUS.el });
  FOCUS.el = null;
  const ss = store(o.session), ls = store();
  const sb = { document: doc, sessionStorage: ss, localStorage: ls, console, location: { href: '' }, innerWidth: 1200, innerHeight: 800,
    addEventListener() {}, setTimeout, clearTimeout, TDOT_SIGNED_OUT: o.signedOut || undefined };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext([
    'var LOG = [], RENDERS = [];',
    'function renderRows(rows, why, st, h) {',
    '  LOG.push({ hook: "render", api: typeof window.LeadsTable, tabsDrawn: document.getElementById("q-cat").querySelectorAll("button").length, headDrawn: document.getElementById("q-headrow").querySelectorAll("th").length });',
    '  RENDERS.push({ why: why, n: rows.length });',
    '  document.getElementById("qbody").innerHTML = rows.map(function (r) { return "<tr class=\\"row\\" data-id=\\"" + r.id + "\\"><td>" + r.id + "</td></tr>"; }).join("");',
    '  return { shown: rows.length };',
    '}',
    'function lqlPickCols(tabCols, tab, allCols) { LOG.push({ hook: "pickCols", api: typeof window.LeadsTable, tab: tab, n: (allCols || []).length }); return null; }',
  ].join('\n'), sb);
  const $ = (id) => doc.getElementById(id);
  /* the exact HTML string the engine writes into the tab box (the fake DOM keeps nodes, not the string) */
  const boxId = o.box || 'q-cat', box = $(boxId), CAT = { html: '' };
  Object.defineProperty(box, 'innerHTML', { configurable: true, set(v) { CAT.html = String(v); Object.getOwnPropertyDescriptor(El.prototype, 'innerHTML').set.call(this, v); } });
  vm.runInContext(o.script, sb);
  const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const api = () => sb.LeadsTable;
  const tabs = () => box.querySelectorAll('button[data-quick]');
  const tabRow = () => tabs().map((b) => ({ v: b.getAttribute('data-quick'), label: b.textContent.replace(/\s*\d+$/, '').trim(), n: Number(b.querySelector('.lt-tab-n').textContent),
    active: b.classList.contains('active'), sel: b.getAttribute('aria-selected'), tabindex: b.getAttribute('tabindex'), zero: b.classList.contains('zero'), title: b.getAttribute('title') }));
  const tab = (v) => tabs().find((b) => b.getAttribute('data-quick') === v);
  const chosen = () => { const t = tabRow().find((x) => x.active); return t ? t.v : null; };
  const n = (v) => tabRow().find((t) => t.v === v).n;
  const chips = () => $('q-chips').querySelectorAll('.q-chip').map((c) => c.textContent.replace(/×$/, '').trim());
  const chipBtn = (key) => $('q-chips').querySelectorAll('button[data-chip]').find((b) => b.getAttribute('data-chip') === key);
  const clearAllBtn = () => $('q-chips').querySelector('[data-clearall]');
  const shown = () => $('qbody').querySelectorAll('tr.row').map((tr) => tr.getAttribute('data-id'));
  const st = () => plain(api().state());
  const log = () => plain(vm.runInContext('LOG', sb));
  const draws = () => vm.runInContext('RENDERS.length', sb);
  const key = (b, k) => b.onkeydown({ key: k, preventDefault() {} });
  const heads = () => $('q-headrow').querySelectorAll('th');
  const openPanel = (colId) => { const b = $('q-headrow').querySelector('.th-f[data-col="' + colId + '"]'); assert.ok(b, 'a filter button on ' + colId); b.click(); return $('q-pop'); };
  /** Change the live state and draw once (as a column panel or the page does). */
  const set = (fn) => { fn(api().state()); api().apply('filter'); };
  return { CAT, sb, doc, $, ss, api, tabs, tabRow, tab, chosen, n, chips, chipBtn, clearAllBtn, shown, st, log, draws, key, heads, openPanel, set, plain };
}

const TODAY = '2026-12-07';
const later = '2026-12-10';
const planOf = (o) => JSON.stringify({ v: 1, rev: 1, ...o });
const CELL = {
  red: planOf({ u: { val: 'urgent' }, r: { val: 'ready' }, n: { val: 'consultation', due: later } }),
  green: planOf({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: later } }),
  blue: planOf({ u: { val: 'standard' }, r: { val: 'future' }, n: { val: 'nurture', due: later } }),
  info: planOf({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: later } }),
  picked: planOf({ u: { val: 'review' }, r: { val: 'ready' }, n: { val: 'assess', due: later } }),
  closed: planOf({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close', by: 'Melanie', at: '2026-12-05T15:00:00Z' }, c: { reason: 'not-viable', by: 'Melanie', at: '2026-12-05T15:00:00Z' } }),
};
const DL = { deadlineDate: '2027-01-20' };
const OUT = (label) => ({ key: 'outcome', label });

/**
 * Made-up list rows — a category × stage spread with the odd cases. Each row's Lead plan fields (its `home` too) come
 * from the REAL rule (leadPlanRules.listRow) on a made-up lead; the last rows are set by hand (what a stale or broken
 * answer could carry). close: built with closing on (the closed leads are then under Closed).
 */
function makeRows(close) {
  let id = 1000;
  const out = [];
  const add = (phase, leadFields, cellText, extra) => {
    const n = ++id, createdDay = '2026-12-0' + (1 + (n % 9));
    const lead = { id: String(n), fullName: 'Person ' + n, bookingStatus: 'Not Yet', leadOwner: 'Melanie', leadPlan: cellText || '', ...(leadFields || {}) };
    const row = { id: String(n), name: 'Person ' + n, createdAt: createdDay + 'T15:00:00Z', createdDay, phase, status: { key: phase, label: phase }, priority: 'Medium', source: 'Website',
      ...R.listRow(lead, R.parse(lead.leadPlan), TODAY, !!close, { phase, createdDay }), ...(extra || {}) };
    out.push(row);
    return row;
  };
  add('new', {}, CELL.red, { urgent: true });                                                   // 1001 Urgent + ready
  add('invite', {}, CELL.red);                                                                  // 1002
  add('new', DL, '', { urgent: true });                                                         // 1003 Urgent + unclear: an open review, no plan
  add('new', DL, '');                                                                           // 1004
  add('new', { ...DL, outcome: 'Webinar' }, '', { status: OUT('Outcome: Webinar') });           // 1005 a review + Webinar: under Urgent + unclear, not on the row's own "today"
  add('invite', { removalOrder: 'Yes' }, CELL.red);                                             // 1006 a review over a red plan
  add('expired', DL, '', { expiredDay: '2026-12-05' });                                         // 1007
  add('invite', {}, CELL.picked);                                                               // 1008 "Human review required" picked by hand, due later
  add('new', { ...DL, outcome: 'Newsletter' }, '', { status: OUT('Outcome: Newsletter') });     // 1009 a review + Newsletter
  add('reminder1', {}, CELL.green);                                                             // 1010 Standard + ready
  add('new', {}, CELL.blue);                                                                    // 1011 Future potential
  add('new', { outcome: 'Webinar' }, '', { status: OUT('Outcome: Webinar') });                  // 1012
  add('expired', {}, CELL.blue, { expiredDay: '2026-12-06' });                                  // 1013
  add('expired', { outcome: 'Newsletter' }, CELL.red, { status: OUT('Outcome: Newsletter'), expiredDay: '2026-11-20' });   // 1014 No current service fit
  add('new', {}, '', { urgent: true });                                                         // 1015 Not classified yet
  add('new', {}, '');                                                                           // 1016
  add('new', {}, '', { name: 'Zed Findme' });                                                   // 1017
  add('invite', {}, '');                                                                        // 1018
  add('reminder2', {}, '{not json');                                                            // 1019 a cell that could not be read
  add('expired', {}, '', { expiredDay: '2026-12-07' });                                         // 1020
  add('new', {}, CELL.info);                                                                    // 1021 Getting information
  add('new', { outcome: 'Not Wanted' }, CELL.red, { status: OUT('Outcome: Not Wanted') });      // 1022 Not Wanted: no tab
  add('expired', { ...DL, outcome: 'Not Wanted' }, '', { status: OUT('Outcome: Not Wanted'), expiredDay: '2026-12-04' });   // 1023
  add('invite', {}, CELL.closed);                                                               // 1024 closed in the Lead plan
  add('expired', DL, CELL.closed, { expiredDay: '2026-12-03' });                                // 1025 closed, with a deadline
  add('new', {}, '', { home: 'weird-new-id' });                                                 // 1026 by hand: a home this page does not know
  const stale = add('invite', {}, ''); delete stale.home;                                       // 1027 by hand: no home at all (a stale answer)
  add('reminder3', {}, '');                                                                     // 1028 a 3rd-reminder row
  return out;
}
/** The tab a row is under — worked out here, apart from the engine: '' = no tab of its own (under All only). */
function tabOf(r, close) {
  const h = String(r.home == null ? '' : r.home).trim();
  if (h === 'not-wanted') return '';
  return HOME_TABS.concat(close ? ['closed'] : []).includes(h) ? h : 'none';
}
const ORDER = (close) => [...HOME_TABS, ''].concat(close ? ['closed'] : []);
const script = (o) => LF.leadsTableScript({ lq: true, glance: false, close: false, ...(o || {}) });
function openPage(o, close) { const p = page(o); p.rows = makeRows(close); p.api().setRows(p.rows); return p; }

test('the rows of this file: the real rule gives every made-up lead its home (the spread the page tests run on)', () => {
  const homes = (close) => Object.fromEntries(makeRows(close).map((r) => [r.id, r.home]));
  const off = homes(false), on = homes(true);
  assert.deepEqual([off['1001'], off['1003'], off['1005'], off['1006'], off['1008'], off['1009'], off['1010'], off['1012'], off['1014'], off['1019'], off['1021'], off['1022'], off['1023']],
    ['urgent-ready', 'urgent-unclear', 'urgent-unclear', 'urgent-unclear', 'urgent-unclear', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info', 'not-wanted', 'not-wanted']);
  assert.deepEqual([off['1024'], off['1025'], on['1024'], on['1025']], ['standard-ready', 'urgent-unclear', 'closed', 'closed'], 'closing off: the home of what was saved (a deadline: Urgent + unclear)');
  assert.deepEqual([off['1026'], off['1027']], ['weird-new-id', undefined]);
  for (const id of Object.keys(off)) if (!['1024', '1025'].includes(id)) assert.equal(on[id], off[id], id);
});

test('the tab row: the five cards, Not classified yet, Getting information, All — then Closed only while closing is on; every number is its rows; All = the tabs before it + Not Wanted, never Closed', () => {
  for (const close of [false, true]) {
    const p = openPage({ script: script({ close }) }, close);
    const row = p.tabRow();
    assert.deepEqual(row.map((t) => t.v), ORDER(close), 'closing ' + close);
    assert.deepEqual(row.map((t) => t.label), ['Urgent + ready', 'Urgent + unclear', 'Standard + ready', 'Future potential', 'No current service fit', 'Not classified yet', 'Getting information', 'All'].concat(close ? ['Closed'] : []));
    const want = {};
    p.rows.forEach((r) => { const t = tabOf(r, close); want[t] = (want[t] || 0) + 1; });
    for (const t of row.filter((x) => x.v)) assert.equal(t.n, want[t.v] || 0, t.v);
    const all = row.find((t) => t.v === ''), before = row.slice(0, row.findIndex((t) => t.v === ''));
    assert.equal(want[''], 2, 'two Not Wanted rows');
    assert.equal(all.n, sum(before.map((t) => t.n)) + want[''], 'All = the tabs before it + the Not Wanted rows');
    assert.equal(all.n, p.rows.length - (close ? want.closed : 0), 'never the closed ones');
    if (close) assert.equal(row[row.length - 1].n, 2);
    // a new browser tab opens on All: the one tab the Tab key reaches
    assert.equal(p.chosen(), '');
    assert.ok(!p.st().sel.home);
    assert.deepEqual([all.tabindex, all.sel, row.filter((t) => t.tabindex === '0').length], ['0', 'true', 1]);
    assert.equal(p.shown().length, all.n);
    assert.ok(!p.shown().some((id) => tabOf(p.rows.find((r) => r.id === id), close) === 'closed'), 'on All the closed rows are not listed');
    // each tab's hover hint; a tab with no row is drawn quiet (class zero) and can still be clicked
    for (const t of row) assert.equal(t.title, R.HOME_TIPS[t.v], t.v);
    for (const t of row) assert.equal(t.zero, t.n === 0, t.v);
    // clicking a tab shows exactly its rows; no number moves; the kept tab follows
    const numbers = row.map((t) => t.n);
    for (const v of ORDER(close)) {
      p.tab(v).click();
      const exp = p.rows.filter((r) => (v === '' ? tabOf(r, close) !== 'closed' : tabOf(r, close) === v)).map((r) => r.id);
      assert.deepEqual(p.shown().slice().sort(), exp.sort(), v);
      assert.equal(p.chosen(), v);
      assert.equal(p.ss.m.tdot_list_leads_cat, v);
      assert.deepEqual(p.tabRow().map((t) => t.n), numbers, 'no number moves on a click');
      assert.deepEqual(p.chips(), [], 'a tab is never a chip');
    }
    if (close) { p.tab('closed').click(); assert.equal(p.n(''), all.n, 'on Closed, All\'s number does not change'); }
  }
  // closing off: `apart: []` is harmless — All is the last tab and counts every row
  const p = openPage({ script: script() }, false);
  assert.equal(p.tabRow()[p.tabRow().length - 1].v, '');
  assert.equal(p.n(''), p.rows.length);
});

test('the numbers add up under every kind of filter: a search, Urgent only, a date range, a Lead plan filter, a Stage chip, Due today, Plan not finished', () => {
  for (const close of [false, true]) {
    const p = openPage({ script: script({ glance: true, close }) }, close);
    const check = (label, mut, pred) => {
      p.set(mut);
      const row = p.tabRow(), got = Object.fromEntries(row.map((t) => [t.v, t.n]));
      const pass = p.rows.filter(pred);
      assert.ok(pass.length > 0 && pass.length < p.rows.length, label + ': the filter is a real one (' + pass.length + ')');
      for (const v of ORDER(close).filter(Boolean)) assert.equal(got[v], pass.filter((r) => tabOf(r, close) === v).length, label + ' / ' + v);
      const notWanted = pass.filter((r) => tabOf(r, close) === '').length;
      const before = sum(row.slice(0, row.findIndex((t) => t.v === '')).map((t) => t.n));
      assert.equal(got[''], before + notWanted, label + ': All = the tabs before it + Not Wanted');
      assert.equal(got[''], pass.filter((r) => tabOf(r, close) !== 'closed').length, label + ': never Closed');
      return got;
    };
    check('a search', (s) => { s.q = 'person'; }, (r) => r.name.toLowerCase().includes('person'));
    check('Urgent only', (s) => { s.q = ''; s.urgent = true; }, (r) => !!r.urgent);
    check('a date range', (s) => { s.urgent = false; s.from = '2026-12-03'; s.to = '2026-12-06'; }, (r) => r.createdDay >= '2026-12-03' && r.createdDay <= '2026-12-06');
    check('a Lead plan filter', (s) => { s.from = ''; s.to = ''; s.sel.lane = ['red', 'blue']; }, (r) => r.planState !== 'unread' && ['red', 'blue'].includes(r.lane));
    const stage = check('a Stage chip', (s) => { delete s.sel.lane; s.sel.phase = ['new']; }, (r) => r.phase === 'new');
    assert.deepEqual(p.chips(), ['Stage: New']);
    assert.equal(stage['standard-ready'], 0, 'no Standard + ready lead is on New');
    const due = check('Due today', (s) => { delete s.sel.phase; s.dueToday = true; }, (r) => !!r.today || (r.home === 'urgent-unclear' && !!r.review));
    assert.deepEqual(p.chips(), ['Due today']);
    assert.ok(p.shown().includes('1005') && p.shown().includes('1009'), 'the review + Webinar and the review + Newsletter leads are due');
    assert.ok(!p.shown().includes('1008'), 'the hand-picked review due later is not');
    assert.ok(!p.shown().includes('1023'), 'a Not Wanted lead with a deadline is not');
    assert.ok(due['urgent-unclear'] >= 5 && due['getting-info'] === 1);
    check('Plan not finished', (s) => { s.dueToday = false; s.unfinished = true; }, (r) => !!r.triage);
    assert.deepEqual(p.chips(), ['Plan not finished']);
    assert.ok(!p.shown().includes('1005') && !p.shown().includes('1009'), 'an Outcome lead with an open review is left out');
  }
});

test('a new browser tab opens on All; a kept tab is restored; a kept tab this page does not have opens on All, unfiltered, and the key is rewritten', () => {
  const open = (session, close) => openPage({ script: script({ close: !!close }), session }, !!close);
  let p = open({});
  assert.equal(p.chosen(), '');
  assert.deepEqual([p.ss.m.tdot_list_leads_cat, typeof p.ss.m.tdot_list_leads_plan_v1], ['', 'string'], 'written on the first draw');
  p = open({ tdot_list_leads_cat: 'future' });
  assert.equal(p.chosen(), 'future');
  assert.deepEqual(p.st().sel.home, ['future']);
  p = open({ tdot_list_leads_cat: '' });
  assert.equal(p.chosen(), '');
  // the sheets layer's ids, a stage, Closed while closing is off, junk
  for (const bad of ['today', 'triage', 'closed', 'reminder1', 'new', 'zzz', '__none__', 'not-wanted']) {
    p = open({ tdot_list_leads_cat: bad });
    assert.equal(p.chosen(), '', bad);
    assert.ok(!p.st().sel.home, bad);
    assert.equal(p.shown().length, p.rows.length, bad + ': nothing filtered');
    assert.equal(p.ss.m.tdot_list_leads_cat, '', bad + ': the key is rewritten to All');
  }
  // Closed kept, closing on: opens on Closed
  p = open({ tdot_list_leads_cat: 'closed' }, true);
  assert.equal(p.chosen(), 'closed');
  assert.deepEqual(p.shown().slice().sort(), ['1024', '1025']);
  // no kept tab at all wins over a kept engine state naming one: All
  p = open({ tdot_list_leads_plan_v1: j({ sel: { home: ['future'] } }) });
  assert.equal(p.chosen(), '');
  // a kept engine state naming only tabs this page does not have: dropped
  p = open({ tdot_list_leads_cat: 'zzz', tdot_list_leads_plan_v1: j({ sel: { home: ['closed', 'zzz'] } }) });
  assert.ok(p.chosen() === '' && !p.st().sel.home);
  // several kept tabs: one at a time
  p = open({ tdot_list_leads_cat: 'future', tdot_list_leads_plan_v1: j({ sel: { home: ['none', 'future'] } }) });
  assert.deepEqual(p.st().sel.home, ['future']);
  // the one known soft spot (accepted, build spec §3.3): an unknown kept tab AND a kept state naming a real tab → that tab (only a hand-edited store gets here)
  p = open({ tdot_list_leads_cat: 'zzz', tdot_list_leads_plan_v1: j({ sel: { home: ['future'] } }) });
  assert.equal(p.chosen(), 'future');
  assert.equal(p.ss.m.tdot_list_leads_cat, 'future', 'and the key then names the tab on view');
});

test('the keyboard: one tab stop; arrows walk the row in the order drawn and wrap; Home and End; the focus follows the chosen tab', () => {
  const p = openPage({ script: script({ close: true }) }, true);
  const cur = () => p.tabs().find((b) => b.classList.contains('active'));
  const walk = [];
  for (let i = 0; i < 10; i++) { p.key(cur(), 'ArrowRight'); walk.push(p.chosen()); assert.equal(FOCUS.el.getAttribute('data-quick'), p.chosen(), 'the focus follows'); assert.ok(p.tabs().includes(FOCUS.el), 'the focused tab is the one in the page now'); }
  assert.deepEqual(walk, ['closed', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info', '', 'closed'], 'from All: Closed, then round to the first card');
  const back = [];
  for (let i = 0; i < 3; i++) { p.key(cur(), 'ArrowLeft'); back.push(p.chosen()); }
  assert.deepEqual(back, ['', 'getting-info', 'none']);
  p.key(cur(), 'Home');
  assert.equal(p.chosen(), 'urgent-ready');
  p.key(cur(), 'End');
  assert.equal(p.chosen(), 'closed');
  assert.equal(p.tabRow().filter((t) => t.tabindex === '0').length, 1, 'one tab stop');
  assert.equal(p.tabRow().find((t) => t.tabindex === '0').v, 'closed');
  // a key with Alt / Ctrl / Cmd / Shift is the browser's
  cur().onkeydown({ key: 'ArrowRight', altKey: true, preventDefault() { assert.fail('left alone'); } });
  assert.equal(p.chosen(), 'closed');
  // closing off: End is All
  const q = openPage({ script: script() }, false);
  q.key(q.tab(''), 'End'); assert.equal(q.chosen(), '');
  q.key(q.tab(''), 'ArrowRight'); assert.equal(q.chosen(), 'urgent-ready', 'wraps');
});

test('Not Wanted: under All only, in no tab and with no button of its own; an unknown or a missing home is under Not classified yet', () => {
  const p = openPage({ script: script() }, false);
  const nw = p.rows.filter((r) => r.home === 'not-wanted').map((r) => r.id);
  assert.deepEqual(nw, ['1022', '1023']);
  assert.ok(nw.every((id) => p.shown().includes(id)), 'listed under All');
  for (const v of HOME_TABS) { p.tab(v).click(); assert.ok(!nw.some((id) => p.shown().includes(id)), v); }
  p.tab('').click();
  const row = p.tabRow();
  assert.equal(p.n(''), sum(row.filter((t) => t.v).map((t) => t.n)) + nw.length, 'counted in All, in no tab number');
  assert.deepEqual(row.map((t) => t.v), ORDER(false), 'no extra button');
  assert.ok(row.every((t) => t.label) && !row.some((t) => t.v === '__none__' || t.v === 'not-wanted'));
  const LT = p.api().core;
  assert.deepEqual(p.plain(LT.valuesOf('home', p.rows.find((r) => r.id === '1022'))), [LT.NONE]);
  p.tab('none').click();
  for (const id of ['1026', '1027']) assert.ok(p.shown().includes(id), id + ': never dropped from the tabs');
});

test('the stage is an ordinary filter: the chip "Stage: New", its × takes it off, "Clear filters" takes it off and keeps the tab and the sort; a kept stage comes back as its chip', () => {
  const p = openPage({ script: script() }, false);
  p.set((s) => { s.sel.phase = ['new']; });
  assert.deepEqual(p.chips(), ['Stage: New']);
  assert.ok(p.shown().length > 0 && p.shown().every((id) => p.rows.find((r) => r.id === id).phase === 'new'));
  assert.equal(p.n(''), p.shown().length, 'the tab numbers count New only');
  p.chipBtn('phase').click();
  assert.ok(!p.st().sel.phase);
  assert.deepEqual(p.chips(), []);
  assert.equal(p.shown().length, p.rows.length);
  // Clear filters: the Stage chip and the flag go; the category tab and the sort stay
  p.tab('none').click();
  p.set((s) => { s.sel.phase = ['expired']; s.urgent = true; s.sort = { key: 'name', dir: 'asc' }; });
  assert.deepEqual(p.chips(), ['Urgent only', 'Stage: Expired']);
  p.clearAllBtn().click();
  const s = p.st();
  assert.ok(!s.sel.phase && s.urgent === false);
  assert.deepEqual([s.sel.home, s.sort], [['none'], { key: 'name', dir: 'asc' }]);
  assert.equal(p.chosen(), 'none');
  // kept for the browser tab, like every filter
  const kept = openPage({ script: script(), session: { tdot_list_leads_plan_v1: j({ sel: { phase: ['expired'], home: ['none'] }, q: '' }), tdot_list_leads_cat: 'none' } }, false);
  assert.deepEqual([kept.st().sel.phase, kept.chips(), kept.chosen()], [['expired'], ['Stage: Expired'], 'none']);
  // the stage labels and the stages of the tab on view come from the core, in the stage's own order
  const LT = p.api().core;
  p.tab('urgent-unclear').click();
  const fc = LT.facetCounts(p.rows, p.api().state(), 'phase');
  assert.deepEqual(p.plain(fc.map((x) => [x.value, x.label])), [['new', 'New'], ['invite', 'Invite sent'], ['expired', 'Expired']]);
  assert.equal(sum(fc.map((x) => x.count)), p.shown().length, 'the stages of a tab add up to the tab');
  // no column's panel offers Stage or Category
  for (const th of p.heads()) {
    const b = th.querySelector('.th-f'); if (!b) continue;
    b.click();
    const pop = p.$('q-pop');
    assert.equal(pop.querySelectorAll('input[data-f="phase"]').length + pop.querySelectorAll('input[data-f="home"]').length, 0, b.getAttribute('data-col'));
    assert.ok(!pop.querySelectorAll('.qp-t').some((t) => ['Stage', 'Category'].includes(t.textContent.trim())), b.getAttribute('data-col'));
    b.click();
  }
});

test('Due today and Plan not finished on the page: one draw each, the chip, its ×, "Clear filters"; the Lead plan column\'s panel lists both tick boxes with their counts and the note about the two numbers', () => {
  const p = openPage({ script: script() }, false);
  const dueIds = p.rows.filter((r) => !!r.today || (r.home === 'urgent-unclear' && !!r.review)).map((r) => r.id).sort();
  let before = p.draws();
  p.set((s) => { s.dueToday = true; });
  assert.equal(p.draws(), before + 1, 'one draw');
  assert.deepEqual(p.chips(), ['Due today']);
  assert.deepEqual(p.shown().slice().sort(), dueIds);
  assert.deepEqual(dueIds, ['1003', '1004', '1005', '1006', '1007', '1009', '1021', '1025'], 'the open reviews (with an Outcome too) and the lead whose information is awaited');
  // inside a tab: the tab's due leads; the tab's number is the same count
  p.tab('urgent-unclear').click();
  assert.deepEqual(p.shown().slice().sort(), ['1003', '1004', '1005', '1006', '1007', '1009', '1025']);
  assert.equal(p.n('urgent-unclear'), 7);
  assert.equal(p.n('getting-info'), 1);
  p.chipBtn('dueToday').click();
  assert.deepEqual([p.st().dueToday, p.chips(), p.chosen()], [false, [], 'urgent-unclear'], 'the × takes it off; the tab stays');
  // Plan not finished: in the Lead plan column's panel, beside "Review needed only"
  p.tab('').click();
  const pop = p.openPanel('leadPlan');
  const text = pop.textContent.replace(/\s+/g, ' ');
  for (const w of ['Review needed only', 'Plan not finished', 'Most urgent first', 'Urgent + unclear', 'Not classified', PLAN_NOTE]) assert.ok(text.includes(w), w);
  assert.deepEqual(pop.querySelectorAll('input[data-flag]').map((i) => i.getAttribute('data-flag')), ['review', 'unfinished']);
  assert.equal(pop.querySelectorAll('.qp-note').filter((x) => x.textContent === PLAN_NOTE).length, 1, 'the note, once');
  const countOf = (flag) => Number(pop.querySelector('input[data-flag="' + flag + '"]').parentElement.querySelector('.qp-c').textContent);
  const triage = p.rows.filter((r) => r.triage).map((r) => r.id).sort();
  assert.equal(countOf('unfinished'), triage.length);
  assert.ok(triage.length > 3 && !triage.includes('1005') && !triage.includes('1009') && !triage.includes('1012'), 'a lead that has an Outcome is left out, also with an open review');
  before = p.draws();
  const box = pop.querySelector('input[data-flag="unfinished"]');
  box.checked = true; box.onchange();
  assert.equal(p.draws(), before + 1);
  assert.deepEqual(p.chips(), ['Plan not finished']);
  assert.deepEqual(p.shown().slice().sort(), triage);
  // a tab and the panel's line of the same name count different things — which is why the panel carries the note:
  // the line counts the lane of the Lead plan, the tab counts homes (an Outcome or Not Wanted moves a lead to another home)
  box.checked = false; box.onchange();
  const laneCount = (lane) => Number(p.$('q-pop').querySelectorAll('input[data-f="lane"]').find((i) => i.getAttribute('value') === lane).parentElement.querySelector('.qp-c').textContent);
  assert.deepEqual([p.n('urgent-ready'), laneCount('red')], [2, 4], 'the two red plans with Newsletter / Not Wanted are not under Urgent + ready');
  assert.deepEqual([p.n('urgent-unclear'), laneCount('orange')], [8, 9], 'the Not Wanted lead with a deadline has no tab');
  // Clear filters takes both off
  p.set((s) => { s.dueToday = true; s.unfinished = true; });
  assert.deepEqual(p.chips(), ['Due today', 'Plan not finished']);
  p.clearAllBtn().click();
  assert.deepEqual([p.st().dueToday, p.st().unfinished, p.chips()], [false, false, []]);
  // the Received column's panel carries its note
  const rec = p.openPanel('received');
  assert.ok(rec.textContent.includes(RECEIVED_NOTE));
});

test('the page hooks on a draw: render, then pickCols, then the engine\'s own head and tab row; window.LeadsTable is there in each; pickCols gets the category tab', () => {
  const p = page({ script: script() });
  assert.deepEqual(p.log(), [], 'building the list calls no hook');
  assert.equal(typeof p.sb.LeadsTable, 'object', 'window.LeadsTable is there before any row');
  p.api().setRows(makeRows(false));
  const first = p.log();
  assert.deepEqual(first.map((x) => x.hook), ['render', 'pickCols']);
  assert.ok(first.every((x) => x.api === 'object'));
  assert.deepEqual([first[0].tabsDrawn, first[0].headDrawn], [0, 0], 'render runs BEFORE the tab row and the header are drawn: the page must not read them');
  assert.deepEqual([first[1].tab, first[1].n], ['', 16], 'All = "" and every column');
  assert.equal(p.heads().length, 16, 'a pickCols that answers nothing leaves every column');
  p.tab('future').click();
  const second = p.log().slice(first.length);
  assert.deepEqual(second.map((x) => x.hook), ['render', 'pickCols']);
  assert.equal(second[1].tab, 'future');
  assert.equal(second[0].tabsDrawn, 8, 'on a later draw the row still holds the tabs of the draw before');
  // no o.countable: the engine counts every row it was given
  assert.ok(!/countable:\s*['"]/.test(LF.leadsPlanOpts.toString()) && !LF.leadsPlanOpts.toString().includes('lqlInSheet'));
});

test('the old page\'s kept state is never read and never written: with its keys present the new page opens unfiltered on All, they stay byte for byte, and the old script afterwards opens as it was', () => {
  const OLD = { tdot_leads_table_v1: j({ q: 'smith', urgent: true, from: '2026-11-01', to: '2026-11-30', sel: { phase: ['expired'], priority: ['High'] }, sort: { key: 'name', dir: 'asc' } }),
    tdot_list_leads_tab: 'reminder1', tdot_list_leads_sheet: 'triage', tdot_list_leads_sheet_step: 'invite' };
  const p = openPage({ script: script({ glance: true }), session: { ...OLD } }, false);
  const s = p.st();
  assert.deepEqual([s.q, s.urgent, s.from, Object.keys(s.sel), s.sort.key], ['', false, '', [], 'received']);
  assert.equal(p.shown().length, p.rows.length);
  assert.deepEqual(p.chips(), []);
  assert.equal(p.chosen(), '');
  // tab clicks, a filter, a search, Clear filters
  p.tab('future').click();
  p.set((x) => { x.sel.phase = ['new']; x.q = 'x'; x.dueToday = true; });
  p.clearAllBtn().click();
  p.tab('').click();
  for (const k of Object.keys(OLD)) assert.equal(p.ss.m[k], OLD[k], k + ' is byte for byte what it was');
  assert.deepEqual(Object.keys(p.ss.m).filter((k) => !(k in OLD)).sort(), ['tdot_list_leads_cat', 'tdot_list_leads_plan_v1'], 'exactly its two keys');
  // the old list script (the page without the Lead plan) on the same storage afterwards: its own tab and filters
  const old = page({ script: LF.leadsTableScript({ glance: true }), session: { ...p.ss.m }, box: 'q-phase' });
  old.api().setRows(p.rows);
  const os = old.st();
  assert.deepEqual([os.sel.phase, os.q, os.urgent, os.from, os.to, os.sel.priority, os.sort], [['reminder1'], 'smith', true, '2026-11-01', '2026-11-30', ['High'], { key: 'name', dir: 'asc' }]);
  assert.ok(!os.sel.home && !('dueToday' in os));
  assert.equal(old.chosen(), 'reminder1');
  assert.equal(old.ss.m.tdot_list_leads_cat, p.ss.m.tdot_list_leads_cat, 'and the old page leaves the new keys alone');
  assert.equal(old.ss.m.tdot_list_leads_plan_v1, p.ss.m.tdot_list_leads_plan_v1);
});

test('signed out: nothing is written — not the list\'s state, not the kept tab', () => {
  const p = openPage({ script: script(), signedOut: true }, false);
  p.tab('future').click();
  p.set((s) => { s.sel.phase = ['new']; s.dueToday = true; });
  assert.equal(p.chosen(), 'future', 'the page still works');
  assert.deepEqual(Object.keys(p.ss.m), []);
});

// ══ The 3rd booking reminder with the Lead plan on ═════════════════════════════════════════════════════════════

// The list scripts WITHOUT the Lead plan while the 3rd reminder is live, recorded on 1bf4213 (git archive 1bf4213).
const R3_BASE = { plain: 'e8ca38d7d1e9e8afe3a56b6ce72377561299ced7b12e4d1deab443a26a46b784', glance: '6504509d6e2dc6ce35625b44e8de69962ed95786a9bae9e853494f5034838bb5' };

test('regression: with the 3rd reminder live and the Lead plan on there is NO "reminder3" tab in the category row — the stage order gains it; without the Lead plan the scripts keep the options wrap, byte for byte', () => {
  const r3 = 'Dec 15, 2026';
  for (const o of [{ close: true }, { close: false }, { glance: true, close: true }]) {
    const src = LF.leadsTableScript({ lq: true, ...o, r3 });
    new vm.Script(src);
    assert.ok(src.includes('function leadsTableR3Spec(ctx)'), 'the spec is wrapped');
    assert.ok(!src.includes('function leadsTableR3Opts(ctx)') && !src.includes(LF.leadsR3Opts.toString()), 'the options are NOT wrapped');
    assert.ok(src.includes('{ r3: {"from":"Dec 15, 2026"}, '), 'one ctx, with r3');
    const p = openPage({ script: src }, !!o.close);
    assert.deepEqual(p.tabRow().map((t) => t.v), ORDER(!!o.close), j(o));
    assert.ok(!p.tabRow().some((t) => /remind/i.test(t.v + t.label)));
    const LT = p.api().core;
    assert.deepEqual(p.plain(LT.FACETS.phase.order), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'], 'a stage between 2nd reminder and Expired');
    assert.equal(LT.FACETS.phase.quick, false);
    assert.equal(LT.labelOf('phase', 'reminder3'), '3rd reminder');
    assert.equal(LT.labelOf('status', 'reminder3'), '3rd reminder sent');
    assert.deepEqual(p.plain(LT.FACETS.home.order), HOME_TABS.concat(o.close ? ['closed'] : []));
    p.set((s) => { s.sel.phase = ['reminder3']; });
    assert.deepEqual(p.chips(), ['Stage: 3rd reminder']);
    assert.deepEqual(p.shown(), ['1028']);
  }
  // what the wrap would do (and did before this fix): a "reminder3" tab FIRST in the category row
  const wrapped = LF.leadsR3Opts(LF.leadsPlanOpts(LF.leadsTableOpts(), CTX()), { r3: { from: r3 } });
  assert.equal(wrapped.quick.values[0], 'reminder3');
  // without the Lead plan: the wrap stays — the scripts are 1bf4213's
  for (const g of [false, true]) {
    const src = LF.leadsTableScript({ glance: g, r3 });
    assert.equal(sha(src), R3_BASE[g ? 'glance' : 'plain'], 'glance ' + g);
    assert.ok(src.includes('function leadsTableR3Opts(ctx)') && src.includes(LF.leadsR3Opts.toString()));
    assert.equal(LF.leadsTableScript({ glance: g, lq: false, close: true, r3 }), src);
    const old = page({ script: src, box: 'q-phase' });
    old.api().setRows(makeRows(false));
    assert.deepEqual(old.tabRow().map((t) => t.v), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired', ''], 'the stage tabs, with the 3rd reminder');
    assert.equal(old.tab('reminder3').getAttribute('title'), 'The third reminder went out (7 days after the invite)');
  }
  // the pure core, as the server-side tests build it
  const core = LF.leadsTableCore(CTX({ r3: { from: r3 } }));
  assert.deepEqual([core.FACETS.phase.order, core.FACETS.phase.quick, core.FACETS.home.quick], [['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'], false, true]);
});

test('every list script parses and runs: the Lead plan × at a glance × closing × the 3rd reminder; the page functions keep the inline-script rules', () => {
  for (const glance of [false, true]) for (const close of [false, true]) for (const r3 of [null, 'Dec 15, 2026']) {
    const o = { lq: true, glance, close, ...(r3 ? { r3 } : {}) };
    const src = LF.leadsTableScript(o);
    new vm.Script(src);
    assert.equal(src.includes('close: ' + close + ', words: ' + JSON.stringify(LF.LEADS_PLAN_WORDS)), true, j(o));
    const p = openPage({ script: src }, close);
    assert.deepEqual(p.tabRow().map((t) => t.v), ORDER(close), j(o));
    assert.deepEqual(Object.keys(p.api().core.FLAGS), glance ? ['urgent', 'noOutcome', 'expiredRecent', 'noTest', 'review', 'dueToday', 'unfinished'] : ['urgent', 'review', 'dueToday', 'unfinished'], j(o));
    assert.ok(!src.includes('lqlInSheet') && !src.includes('countable = '), 'no countable hook');
  }
  for (const f of [LF.leadsPlanAddOn, LF.leadsPlanOpts]) { const src = f.toString(); assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), f.name); }
});

// ══ The day-one picture ═════════════════════════════════════════════════════════════════════════════════════════

test('the tab row the engine writes on the day-one split is exactly the row built here from HOME_ORDER, HOME_WORDS and HOME_TIPS; with the chip "Stage: New" the numbers follow', () => {
  // real-counts (2026-12-10, a read-only count): 289 / 40 / 1 / 792 = 1,122, by stage
  const SPLIT = { 'urgent-unclear': { new: 193, invite: 6, expired: 90 }, future: { new: 40 }, none: { new: 403, invite: 18, reminder2: 2, expired: 369 }, 'getting-info': { new: 1 } };
  const rows = [];
  for (const home of Object.keys(SPLIT)) for (const phase of Object.keys(SPLIT[home])) for (let i = 0; i < SPLIT[home][phase]; i++) {
    const n = rows.length + 1;
    rows.push({ id: String(n), name: 'Person ' + n, createdAt: '2026-12-01T15:00:00Z', createdDay: '2026-12-01', phase, status: { key: phase, label: phase }, home, planState: 'ok', lane: '' });
  }
  assert.equal(rows.length, 1122);
  const p = page({ script: script() });
  p.api().setRows(rows);
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const build = (counts, chosen) => [...R.HOME_ORDER, ''].map((id) => {
    const cur = id === chosen, count = counts[id] || 0;
    return '<button type="button" role="tab" class="lt-tab' + (cur ? ' active' : '') + (count ? '' : ' zero') + '" data-quick="' + esc(id) + '" aria-selected="' + (cur ? 'true' : 'false') + '" tabindex="' + (cur ? '0' : '-1') + '" title="' + esc(R.HOME_TIPS[id]) + '">'
      + esc(R.HOME_WORDS[id]) + ' <span class="lt-tab-n">' + count + '</span></button>';
  }).join('');
  const DAY_ONE = { 'urgent-ready': 0, 'urgent-unclear': 289, 'standard-ready': 0, future: 40, 'no-fit': 0, none: 792, 'getting-info': 1, '': 1122 };
  assert.equal(p.CAT.html, build(DAY_ONE, ''), 'one text node and one span per tab: the only hooks the look may use');
  assert.equal(p.$('q-cat').getAttribute('role'), 'tablist');
  assert.equal(sum(HOME_TABS.map((v) => DAY_ONE[v])), 1122, 'the tabs add up to All (no Not Wanted lead on day one)');
  // a click moves the chosen tab only
  p.tab('urgent-unclear').click();
  assert.equal(p.CAT.html, build(DAY_ONE, 'urgent-unclear'));
  assert.equal(p.shown().length, 289);
  // the stages of the tab on view add up to it (the page draws them as groups)
  const LT = p.api().core;
  assert.deepEqual(p.plain(LT.facetCounts(rows, p.api().state(), 'phase').map((x) => [x.label, x.count])), [['New', 193], ['Invite sent', 6], ['Expired', 90]]);
  p.tab('').click();
  assert.deepEqual(p.plain(LT.facetCounts(rows, p.api().state(), 'phase').map((x) => [x.label, x.count])), [['New', 637], ['Invite sent', 24], ['2nd reminder', 2], ['Expired', 459]]);
  // a filter on: every number follows it (the engine draws them; a card's number shrinks under a search or a Stage chip)
  p.set((s) => { s.sel.phase = ['new']; });
  assert.equal(p.CAT.html, build({ 'urgent-unclear': 193, future: 40, none: 403, 'getting-info': 1, '': 637 }, ''));
  assert.deepEqual(p.chips(), ['Stage: New']);
});
