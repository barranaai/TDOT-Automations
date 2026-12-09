'use strict';

// The Leads list core with the Lead plan (Round 2 Part B step 3, 2026-12-09 — LEAD_QUALIFY=on): the "Lead plan" column's
// filters (lane, next step), "Review needed only", the sort by lane, the page hooks (o.countable / o.pickCols), and the
// columns. Without the Lead plan the list script is exactly 101eec0's (sha256 pins). The sheets themselves are outside the
// engine (test/leadsSheetsUi.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('crypto');

const LF = require('../src/routes/leadsTableFilters');
const LFil = require('../src/routes/listFilters');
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

test('the options: countable and pickCols only with the Lead plan; the columns in table order; every sortable column has its directions; labels', () => {
  const off = LF.leadsTableOpts();
  assert.ok(!('countable' in off) && !('pickCols' in off));
  const on = LF.leadsPlanOpts(LF.leadsTableOpts(), {});
  assert.equal(on.countable, 'lqlInSheet');
  assert.equal(on.pickCols, 'lqlPickCols');
  assert.deepEqual(on.cols.map((c) => c.id), LQL.LQL_COL_IDS);
  assert.deepEqual(LF.leadsPlanOpts(LF.leadsGlanceOpts(LF.leadsTableOpts()), { glance: true }).cols.map((c) => c.id), LQL.LQL_COL_IDS);
  for (const c of on.cols) {
    if (c.sort) assert.equal((c.sortDirs || []).length, c.sortText.length, c.id);
    if (c.id !== 'del') assert.ok(c.label, c.id + ' has a label');
    assert.ok(!c.tabs, 'no column has tabs: the page picks them');
  }
  const lp = on.cols.find((c) => c.id === 'leadPlan');
  assert.deepEqual([lp.label, lp.menu, lp.facets, lp.flags, lp.sort, lp.sortText, lp.sortDirs],
    ['Lead plan', 'facet', ['lane', 'nextStep'], ['review'], 'lane', ['Most urgent first', 'Least urgent first'], ['asc', 'desc']]);
  for (const id of ['due', 'missing', 'closed']) { const c = on.cols.find((x) => x.id === id); assert.ok(!c.menu && !c.sort); }
  assert.deepEqual(on.cols.filter((c) => ['due', 'missing', 'closed'].includes(c.id)).map((c) => c.label), ['Due', 'Missing', 'Closed']);
  // the stage tabs are today's: no sheet among them
  assert.deepEqual(on.quick.values, ['new', 'invite', 'reminder1', 'reminder2', 'expired']);
  assert.equal(on.quick.default, 'new');
  const rec = (o) => o.cols.find((c) => c.id === 'received').note;
  assert.equal(rec(on), 'While no other sort is picked: the Today and Needs triage sheets show existing and previous clients first, then reviews, overdue (oldest first), lane, newest. Other sheets: newest first.');
  assert.equal(rec(LF.leadsPlanOpts(LF.leadsGlanceOpts(LF.leadsTableOpts()), { glance: true })), 'While no other sort is picked: the Today and Needs triage sheets show existing and previous clients first, then reviews, overdue (oldest first), lane, newest. Other sheets: urgent leads first, then newest first.');
});

test('the core: the Lead plan filter (order, words, unread, not classified), the Next step filter, "Review needed only", the sort by lane', () => {
  const LT = LF.leadsTableCore(CTX());
  const rows = [
    { id: '1', planState: 'ok', lane: 'red', nextStep: 'consultation', urgency: 'urgent' },
    { id: '2', planState: 'ok', lane: 'orange', nextStep: '', urgency: 'review', review: true },      // a forced review
    { id: '3', planState: 'ok', lane: 'orange', nextStep: 'assess', urgency: 'review', review: false }, // a hand-picked review
    { id: '4', planState: 'ok', lane: 'green', nextStep: 'consultation', urgency: 'standard' },
    { id: '5', planState: 'ok', lane: 'blue', nextStep: 'nurture', urgency: 'standard' },
    { id: '6', planState: 'ok', lane: 'info', nextStep: 'getinfo', urgency: 'standard' },
    { id: '7', planState: 'unread', lane: '', nextStep: '', urgency: '' },
    { id: '8', planState: 'ok', lane: '', nextStep: '', urgency: '' },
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
  // the stage facet is today's
  assert.deepEqual(LT.FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'expired']);
  assert.ok(!LT.FACETS.phase.apart);
  // with the glance too: both sets of flags
  assert.deepEqual(Object.keys(LF.leadsTableCore(CTX({ glance: true })).FLAGS), ['urgent', 'noOutcome', 'expiredRecent', 'noTest', 'review']);
  // the words are plain text for a page script
  assert.doesNotMatch(JSON.stringify(LF.LEADS_PLAN_WORDS), /[<\\`]|\$\{/);
});

test('o.countable: the stage-tab counts and h.without count only the rows on the sheet (listTableUi with the page hooks)', () => {
  const doc = { getElementById: () => null, createElement: () => ({ setAttribute() {}, classList: { add() {} }, style: {} }), body: { appendChild() {} }, addEventListener() {}, activeElement: null };
  const win = { document: doc, sessionStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, LQL: { sheet: 'today', all: false } };
  let got = null;
  win.lqlInSheet = (r) => (r.sheets || []).indexOf(win.LQL.sheet) >= 0;
  win.lqlPickCols = () => null;
  win.renderRows = (rows, why, st, h) => { got = { rows: rows.map((r) => r.id), without: h.without('phase') }; };
  const LT = LF.leadsTableCore(CTX());
  const o = Object.assign(LF.leadsPlanOpts(LF.leadsTableOpts(), {}), { serverSearch: null });
  const api = LFil.listTableUi(LT, o, win);
  api.setRows([{ id: '1', phase: 'new', sheets: ['today'] }, { id: '2', phase: 'new', sheets: ['triage'] }, { id: '3', phase: 'invite', sheets: ['today'] }]);
  assert.deepEqual(got, { rows: ['1', '2'], without: 2 }, 'the engine hands every New row to the page; h.without counts the sheet\'s rows only');
});
