'use strict';
/**
 * The new Leads page, build step 3 part B: the board (leadsPortalBoardUi.js; decisions 36-38, v2 Q49/Q51/Q52, WORDS 13).
 * Offline: pure helpers in a vm with the page's own lpx helpers; the browser flow with a small fake DOM; the board-drag
 * No Current Service Fit refusal through leadClassifyService with a fake io. Nothing reaches Monday.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const K = require('../src/routes/leadsPortalBoardUi');
const UI = require('../src/routes/leadsPortalUi');
const PUI = require('../src/routes/leadsPortalPanelUi');
const W = require('../config/leadsPortalWords');
const CW = require('../config/leadCategoryWords');

// ── a tiny fake DOM: elements by id, and querySelectorAll over the attributes drawn into #lpk / the pop-up ──
function makeDom() {
  const els = {};
  const mk = (id) => ({ id, style: {}, className: '', value: '', textContent: '', _html: '', attrs: {},
    querySelectorAll(sel) { return document.querySelectorAll(sel); },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
    get innerHTML() { return this._html; }, set innerHTML(v) { this._html = String(v); } });
  const el = (id) => (els[id] = els[id] || mk(id));
  const nodes = {};   // selector -> nodes built from the last drawn HTML
  function parse(html, attr) {
    const out = [], re = new RegExp(attr + '="([^"]*)"', 'g'); let m;
    while ((m = re.exec(html))) { const n = mk(''); n.attrs[attr] = m[1]; n.className = /class="([^"]*)"[^>]*$/.test(html.slice(Math.max(0, m.index - 300), m.index)) ? RegExp.$1 : ''; out.push(n); }
    return out;
  }
  const document = {
    getElementById: el,
    querySelectorAll(sel) {
      const attr = (sel.match(/^\[([a-z-]+)/) || [])[1];
      if (attr === 'name=lc-cat' || sel === '[name=lc-cat]') return nodes.radios || [];
      const html = (els.lpk ? els.lpk.innerHTML : '') + (els.lc ? els.lc.innerHTML : '');
      const key = sel + '|' + html.length + '|' + html.slice(0, 50);
      if (!nodes[key]) nodes[key] = attr ? parse(html, attr) : [];
      return nodes[key];
    },
  };
  return { els, el, document, nodes };
}

function context(dom, extra) {
  const ctx = {
    document: dom.document, window: { TDOT_DEL_SVG: '', addEventListener() {} },
    sessionStorage: { getItem: () => null, setItem() {} }, localStorage: { getItem: () => null, setItem() {} },
    Date, JSON, Object, Array, String, Number, Math, encodeURIComponent, RegExp, getKey: () => 'k',
    ...extra,
  };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: { nurture: 'Nurture' } }), ctx);
  vm.runInContext(PUI.buildLppScript(), ctx);
  vm.runInContext(K.buildLpkScript(), ctx);
  return ctx;
}
const row = (o) => ({ id: '1', name: 'Asha', home: 'none', phase: 'new', owner: '', createdDay: '2026-12-01', createdAt: '2026-12-01T10:00:00Z', planRev: 2, heldBy: '', heldWhy: [], ...o });

// ── pure ──

test('board pure: category columns in the tab order (empty ones too); Closed / Not Wanted / unknown homes off the board', () => {
  const ctx = context(makeDom());
  const rows = [row({ id: '1', home: 'future' }), row({ id: '2', home: 'closed' }), row({ id: '3', home: 'not-wanted' }), row({ id: '4', home: 'none' }),
    row({ id: '5', home: 'future' }), row({ id: '6', home: 'mystery' })];
  const c = ctx.lpkColumns(rows, 'category', CW.ORDER, false);
  assert.deepEqual([...c.cols.map((x) => x.key)], CW.ORDER.slice());
  assert.deepEqual([...c.cols.find((x) => x.key === 'future').rows.map((r) => r.id)], ['1', '5'], 'cards keep the table order');
  assert.equal(c.off, 3);
  assert.equal(ctx.lpkOffLine(3, W), '3 closed leads are in the table view');
  assert.equal(ctx.lpkOffLine(0, W), '');
});

test('board pure: stage columns — 3rd reminder only with r3 or leads in it; Other only when it has leads', () => {
  const ctx = context(makeDom());
  let c = ctx.lpkColumns([row({ phase: 'invite' })], 'stage', CW.ORDER, false);
  assert.deepEqual([...c.cols.map((x) => x.key)], ['new', 'invite', 'reminder1', 'reminder2', 'expired']);
  c = ctx.lpkColumns([row({ phase: 'weird' }), row({ id: '2', phase: 'reminder3' })], 'stage', CW.ORDER, false);
  assert.deepEqual([...c.cols.map((x) => x.key)], ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired', 'other']);
  c = ctx.lpkColumns([], 'stage', CW.ORDER, true);
  assert.ok(c.cols.some((x) => x.key === 'reminder3'));
});

test('board pure: 60 a column, +60 a press, never over the total; drop only between two different category columns', () => {
  assert.equal(K.BOARD_STEP, 60);
  assert.equal(K.lpkLimit(130, 0), 60); assert.equal(K.lpkLimit(130, 1), 120); assert.equal(K.lpkLimit(130, 2), 130); assert.equal(K.lpkLimit(5, 0), 5);
  assert.equal(K.lpkLimit(130, 'x'), 60);
  assert.equal(K.lpkCanDrop('category', 'none', 'future', CW.ORDER), true);
  assert.equal(K.lpkCanDrop('category', 'future', 'future', CW.ORDER), false);
  assert.equal(K.lpkCanDrop('stage', 'none', 'future', CW.ORDER), false, 'stage columns take no drop');
  assert.equal(K.lpkCanDrop('category', 'none', 'closed', CW.ORDER), false);
  assert.equal(K.lpkCanDrop('category', 'none', '', CW.ORDER), false);
});

// ── rules for the inline script ──

test('board inline-script rules: no backtick, dollar-brace or backslash; no change listener, width read or matchMedia; the phone look is one 760px block', () => {
  for (const f of K.LPK_FUNCTIONS) {
    const t = f.toString();
    // localStorage: only the Table / Board choice (owner 12-20), in its two helpers
    const storageOk = f.name === 'lpkModeRead' || f.name === 'lpkModeSave';
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'addListener', 'innerWidth', 'max-width', 'matchMedia', 'localStorage', 'sessionStorage', 'fetch(']) {
      if (bad === 'localStorage' && storageOk) continue;
      assert.ok(!t.includes(bad), f.name + ' has ' + bad);
    }
  }
  // one 760px phone block, plus the touch rule that turns drag off (decision 37: drag only with a mouse)
  assert.equal((K.LPK_CSS.match(/@media \(max-width/g) || []).length, 1);
  assert.equal((K.LPK_CSS.match(/@media/g) || []).length, 2);
  assert.ok(K.LPK_CSS.includes('@media (pointer: coarse) { .lpk-card[draggable=true] { -webkit-user-drag:none;'));
  assert.ok(K.LPK_CSS.includes('.lpk-col.pick { display:block; }'));
});

test('board words: the approved texts verbatim; nothing waits in PENDING_APPROVAL (approved 2026-12-20)', () => {
  assert.equal(W.BD_MOVE, 'Move to…');
  assert.equal(W.BD_MORE, 'Show 60 more');
  assert.equal(W.BD_BLOCKED, 'This lead has a booking or payment — open the lead to change it.');
  for (const k of ['BD_TABLE', 'BD_BOARD', 'BD_COLUMNS', 'BD_BY_CATEGORY', 'BD_BY_STAGE', 'BD_PICK', 'BD_STAGE_NOTE', 'BD_MOVE', 'BD_MORE', 'BD_OFF_B', 'BD_BLOCKED']) assert.ok(!W.PENDING_APPROVAL.includes(k), k);
  const words = Object.keys(W).filter((k) => k.startsWith('BD_'));
  for (const k of words) assert.ok(typeof W[k] === 'string' && W[k], k);
  for (const f of K.LPK_FUNCTIONS) assert.ok(!/'[A-Z][a-z]+ [a-z]+/.test(f.toString().replace(/'text\/plain'/, '')), f.name + ' has a sentence outside the words file');
  assert.equal(PUI.lcResultText({ code: 'blocked' }, W, CW.DEMO, {}), W.BD_BLOCKED);
});

// ── the browser flow (fake DOM) ──

function boardWorld(rows, extra) {
  const dom = makeDom();
  const opened = { panel: [], lc: [] };
  const ctx = context(dom, extra);
  ctx.LPX.data = { today: '2026-12-07', r3: false, me: { signedIn: true, onRoster: true, rosterName: 'Melanie' }, leads: rows, offList: { known: true, rows: [], since: '2026-11-10' } };
  ctx.LPX.ticks = {};
  ctx.LPX.st = { tab: 'all', f: {}, group: '', sort: { key: 'received', dir: -1 }, page: 1, cols: [] };
  ctx.LPX.shown = rows;
  let tableCalls = 0;
  ctx.lpxTable = function () { tableCalls++; };
  vm.runInContext('lppOpen = function (id) { __opened.panel.push(id); };', Object.assign(ctx, { __opened: opened }));
  vm.runInContext('lpkStart()', ctx);
  // the board opens on Stage (exact-demo choice 8A); these flows test the Category board, as a person picking Category
  if (!(extra && extra.stageBoard)) vm.runInContext("LPX.board.by = 'category'", ctx);
  return { ctx, dom, opened, tableCalls: () => tableCalls };
}

test('board flow: Table | Board toggle hides the table and pager; lpxTable still runs first and then the board draws (state in memory only)', () => {
  const w = boardWorld([row({ id: '1', home: 'future' }), row({ id: '2', home: 'closed' })]);
  const { els } = w.dom;
  vm.runInContext('lpxTable()', w.ctx);
  assert.equal(w.tableCalls(), 1, 'the wrapped table draw still runs');
  assert.equal(els.lpk.style.display, 'none'); assert.equal(els['lpx-tablecard'].style.display, '');
  els['lpk-board-btn'].onclick();
  assert.equal(els.lpk.style.display, ''); assert.equal(els['lpx-tablecard'].style.display, 'none'); assert.equal(els['lpx-pager'].style.display, 'none');
  assert.equal(els['lpk-by'].style.display, '');
  assert.equal(els['lpk-board-btn'].attrs['aria-pressed'], 'true');
  const h = els.lpk.innerHTML;
  assert.ok(h.includes('data-card="1"') && !h.includes('data-card="2"'), 'the closed lead is left off');
  assert.ok(h.includes('1 closed leads are in the table view'));
  assert.ok(h.includes('draggable="true"'), 'category cards drag');
  assert.ok(h.includes(W.BD_MOVE));
  assert.ok(h.includes('id="lpk-pick"'), 'the phone column picker');
  els['lpk-table'].onclick();
  assert.equal(els.lpk.style.display, 'none'); assert.equal(els['lpx-tablecard'].style.display, ''); assert.equal(els.lpk.innerHTML, '');
});

test('board flow: a column shows 60 cards, the heading the true total, and "Show 60 more" adds 60', () => {
  const rows = []; for (let i = 1; i <= 130; i++) rows.push(row({ id: String(i), home: 'none' }));
  const w = boardWorld(rows);
  const { els } = w.dom;
  els['lpk-board-btn'].onclick();
  const count = () => (els.lpk.innerHTML.match(/data-card="/g) || []).length;
  assert.equal(count(), 60);
  assert.ok(els.lpk.innerHTML.includes('<span class="lpx-tn">130</span>'));
  assert.ok(els.lpk.innerHTML.includes(W.BD_MORE));
  w.dom.document.querySelectorAll('[data-more]')[0].onclick();
  assert.equal(count(), 120);
  w.dom.document.querySelectorAll('[data-more]')[0].onclick();
  assert.equal(count(), 130);
  assert.ok(!els.lpk.innerHTML.includes(W.BD_MORE));
});

test('board flow: a drop on another category column opens the classify pop-up with that column picked and via board; nothing is sent until Save', () => {
  const calls = [];
  const w = boardWorld([row({ id: '7', home: 'none', planRev: 5 })], { fetch: (u, o) => { calls.push({ u, o }); return new Promise(() => {}); } });
  const { els, document } = w.dom;
  els['lpk-board-btn'].onclick();
  // the pop-up's radios, as lcOpen draws them
  w.dom.nodes.radios = CW.ORDER.map((k) => ({ value: k, checked: false }));
  w.ctx.LPX.board.drag = '7';
  const cols = document.querySelectorAll('[data-lpk-col]');
  const future = cols.find((c) => c.attrs['data-lpk-col'] === 'future');
  const same = cols.find((c) => c.attrs['data-lpk-col'] === 'none');
  let prevented = 0;
  same.ondragover({ preventDefault() { prevented++; } });
  assert.equal(prevented, 0, 'no drop on its own column');
  future.ondragover({ preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  future.ondrop({ preventDefault() {} });
  assert.equal(els.lc.style.display, '', 'the pop-up is open');
  assert.equal(w.ctx.LPX.lc.pick, 'future'); assert.equal(w.ctx.LPX.lc.via, 'board');
  assert.ok(w.dom.nodes.radios.find((r) => r.value === 'future').checked);
  assert.equal(calls.length, 0, 'nothing is sent on the drop');
  // Save: the step-2 path, with via board
  els['lc-reason'].value = 'Called, wants to wait';
  vm.runInContext('lcSubmit()', w.ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].u, '/api/leads-portal/classify');
  const body = JSON.parse(calls[0].o.body);
  assert.deepEqual(body, { target: 'future', reason: 'Called, wants to wait', leads: [{ id: '7', seen: 5 }], via: 'board' });
});

test('board flow: Move to… opens the same pop-up with nothing picked (not via board); a card click opens the side panel', () => {
  const w = boardWorld([row({ id: '8', home: 'future' })], { fetch: () => new Promise(() => {}) });
  const { els, document } = w.dom;
  els['lpk-board-btn'].onclick();
  const card = document.querySelectorAll('[data-card]')[0];
  card.onclick({ target: { tagName: 'DIV', closest: () => null } });
  assert.deepEqual(w.opened.panel, ['8']);
  card.onclick({ target: { tagName: 'BUTTON', closest: (s) => (s === '[data-move]' ? {} : null) } });
  assert.equal(els.lc.style.display, '');
  assert.equal(w.ctx.LPX.lc.pick, ''); assert.equal(w.ctx.LPX.lc.via, undefined);
});

test('board flow: By stage = display only (no drag, no drop) with the note; a held lead shows its approved sentence and the pop-up refuses', () => {
  const w = boardWorld([row({ id: '9', home: 'urgent-unclear', heldBy: 'review', heldWhy: ['removal'] }), row({ id: '10', home: 'no-fit', heldBy: 'outcome' })]);
  const { els, document } = w.dom;
  els['lpk-board-btn'].onclick();
  const held = w.ctx.lcHeldText(['removal'], W);
  assert.ok(els.lpk.innerHTML.includes(held.replace(/'/g, '&#39;')) || els.lpk.innerHTML.includes(held));
  assert.ok(els.lpk.innerHTML.includes(W.CL_OUTCOME_A));
  els['lpk-by'].value = 'stage'; els['lpk-by'].onchange();
  assert.ok(!els.lpk.innerHTML.includes('draggable'));
  assert.ok(els.lpk.innerHTML.includes(W.BD_STAGE_NOTE));
  const cols = document.querySelectorAll('[data-lpk-col]');
  assert.ok(cols.length > 0 && cols.every((c) => !c.ondrop), 'no stage column takes a drop');
  vm.runInContext("lpkDrop('9', 'future')", w.ctx);
  assert.ok(els.lc.innerHTML.includes('id="lc-block"'), 'the held lead is refused with the same message');
});

test('board flow: the phone picker keeps one column picked; the board follows the table rows (filters, tab, sort)', () => {
  const w = boardWorld([row({ id: '1', home: 'future' }), row({ id: '2', home: 'none' })]);
  const { els } = w.dom;
  els['lpk-board-btn'].onclick();
  assert.ok(/class="lpk-col cat-none pick"/.test(els.lpk.innerHTML));
  els['lpk-pick'].value = 'future'; els['lpk-pick'].onchange();
  assert.ok(/class="lpk-col cat-future pick"/.test(els.lpk.innerHTML));
  assert.ok(!/class="lpk-col cat-none pick"/.test(els.lpk.innerHTML));
  w.ctx.LPX.shown = [row({ id: '2', home: 'none' })];
  vm.runInContext('lpxTable()', w.ctx);
  assert.ok(!els.lpk.innerHTML.includes('data-card="1"'), 'a filtered-out lead leaves the board');
});

// ── the server: a board drag never marks No Current Service Fit on a lead with a booking or payment ──

test('classifyOne via board: No Current Service Fit on a lead with a booking or payment is refused (1 read, 0 writes); the single pop-up still works', async () => {
  const S = require('../src/services/leadClassifyService');
  const keep = { ...S.io };
  const calls = { read: 0, write: 0 };
  const l = { id: '901', fullName: 'P', bookingStatus: 'Not Yet', squareBookingId: 'SQ-1', leadOwner: '', leadPlan: '', outcome: '' };
  Object.assign(S.io, {
    copy: () => ({ leads: [{ id: '901' }] }), getLead: async () => { calls.read++; return l; },
    updateLead: async () => { calls.write++; }, lock: async (id, w, fn) => fn(), postNote: async () => true,
    notifyOutcome: async () => ({ sent: true }), markStale: () => {}, closeOn: () => false, followUpRequired: () => true, now: () => Date.parse('2026-12-18T15:00:00Z'),
  });
  const actor = { name: 'Melanie', email: 'mel@example.com', verified: true };
  try {
    let r = await S.classifyOne({ leadId: '901', target: 'no-fit', reason: 'Not eligible', seen: 0, actor, via: 'board' });
    assert.equal(r.code, 'blocked'); assert.equal(calls.read, 1); assert.equal(calls.write, 0);
    r = await S.classifyOne({ leadId: '901', target: 'future', reason: 'Wants to wait', seen: 0, actor, via: 'board' });
    assert.equal(r.code, 'changed', 'other categories still move by drag');
    calls.write = 0;
    r = await S.classifyOne({ leadId: '901', target: 'no-fit', reason: 'Not eligible', seen: 0, actor: { ...actor }, via: '' });
    assert.notEqual(r.code, 'blocked', 'the single pop-up (not the board) is unchanged');
  } finally { Object.assign(S.io, keep); }
});

test('page: the toggle, the board box and the board script are on the new page; lpkStart runs before lpxStart', () => {
  const keep = process.env.LEADS_NEW_LOOK;
  process.env.LEADS_NEW_LOOK = 'preview';
  try {
    const html = require('../src/routes/leadsPortalPage').buildLeadsPortalHTML();
    for (const good of ['id="lpk-table"', 'id="lpk-board-btn"', 'id="lpk-by"', 'id="lpk"', 'id="lpx-tablecard"', 'function lpkStart', 'var BOARD_STEP = 60;']) assert.ok(html.includes(good), good);
    assert.ok(html.includes('lpkStart(); lpxStart(); lpbStart();'));
    // every inline script of the preview page parses (node --check equivalent)
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length > 0);
    for (const src of scripts) assert.doesNotThrow(() => new vm.Script(src));
  } finally { if (keep === undefined) delete process.env.LEADS_NEW_LOOK; else process.env.LEADS_NEW_LOOK = keep; }
});

test('board fixes: drop picks the column; another pick in the same pop-up is a plain pick (via cleared), back to the column = board again', () => {
  const w = boardWorld([row({ id: '7', home: 'none', planRev: 5 })], { fetch: () => new Promise(() => {}) });
  w.dom.els['lpk-board-btn'].onclick();
  w.dom.nodes.radios = CW.ORDER.map((k) => ({ value: k, checked: false }));
  vm.runInContext("lpkDrop('7', 'future')", w.ctx);
  assert.equal(w.ctx.LPX.lc.via, 'board');
  w.dom.nodes.radios.find((r) => r.value === 'no-fit').onclick();
  assert.equal(w.ctx.LPX.lc.pick, 'no-fit'); assert.equal(w.ctx.LPX.lc.via, '');
  w.dom.nodes.radios.find((r) => r.value === 'future').onclick();
  assert.equal(w.ctx.LPX.lc.via, 'board');
  // a drop key that matches no radio leaves the pop-up a plain one
  vm.runInContext("LPX.CATORDER = LPX.CATORDER.concat(['ghost'])", w.ctx);
  vm.runInContext("lpkDrop('7', 'ghost')", w.ctx);
  assert.notEqual(w.ctx.LPX.lc.via, 'board');
});

test('board fixes: card opens from the keyboard; unreadable plan shows its line; ticks clear when the board opens; escaped names', () => {
  const opened = [];
  const w = boardWorld([row({ id: '3', heldBy: 'unread', name: '<script>"x' })], {});
  w.ctx.lppOpen = (id) => opened.push(id);
  vm.runInContext('LPX.ticks = { 3: true }', w.ctx);
  w.dom.els['lpk-board-btn'].onclick();
  assert.deepEqual(Object.keys(w.ctx.LPX.ticks), []);
  const html = w.dom.els.lpk.innerHTML;
  assert.ok(html.includes('plan could not be read'), 'the unreadable-plan line is on the card');
  assert.ok(!html.includes('<script>') && html.includes('tabindex="0" role="button"'));
  const card = w.dom.document.querySelectorAll('[data-card]')[0];
  card.onkeydown({ key: 'Enter', target: card, preventDefault() {} });
  card.onkeydown({ key: 'a', target: card });
  assert.deepEqual(opened, ['3']);
});

// ── Owner's answers 2026-12-20 ──────────────────────────────────────────────

test('12-20 #8: each row carries a yes/no booking-or-payment marker from the loaded copy (no new Monday call)', () => {
  const D = require('../src/services/leadsPortalData');
  const ctx = { isTest: () => false, index: null, activityFor: () => null };
  const byId = new Map([['1', { id: '1', bookingStatus: 'Booked' }], ['2', { id: '2', consultPayment: 'Paid' }], ['3', { id: '3', bookingStatus: '' }]]);
  const rows = D.rowsOf([{ id: '1', status: '' }, { id: '2', status: '' }, { id: '3', status: '' }], byId, ctx);
  assert.deepEqual(rows.map((r) => r.bp), [true, true, false]);
  assert.ok(rows.every((r) => typeof r.bp === 'boolean'), 'yes/no only — never the booking or payment itself');
});

test('12-20 #8: a board drag of a booked/paid lead onto No Current Service Fit snaps back before any pop-up; other columns still open it', () => {
  assert.equal(K.lpkDropOk({ bp: true }, 'no-fit'), false);
  assert.equal(K.lpkDropOk({ bp: true }, 'future'), true);
  assert.equal(K.lpkDropOk({ bp: false }, 'no-fit'), true);
  const calls = [];
  const w = boardWorld([row({ id: '7', home: 'none', bp: true })], { fetch: (u, o) => { calls.push(u); return new Promise(() => {}); } });
  const { els, document } = w.dom;
  els['lpk-board-btn'].onclick();
  w.dom.nodes.radios = CW.ORDER.map((k) => ({ value: k, checked: false }));
  w.ctx.LPX.board.drag = '7';
  const cols = document.querySelectorAll('[data-lpk-col]');
  const noFit = cols.find((c) => c.attrs['data-lpk-col'] === 'no-fit');
  let prevented = 0;
  noFit.ondragover({ preventDefault() { prevented++; } });
  assert.equal(prevented, 0, 'No Current Service Fit is not a drop target for this lead (the card snaps back)');
  assert.equal(els['lpk-msg'].textContent, W.BD_BLOCKED);
  vm.runInContext("lpkDrop('7', 'no-fit')", w.ctx);
  assert.notEqual(els.lc && els.lc.style.display, '', 'no pop-up');
  assert.equal(w.ctx.LPX.lc == null, true);
  assert.equal(els['lpk-msg'].textContent, W.BD_BLOCKED);
  assert.equal(calls.length, 0);
  vm.runInContext("lpkDrop('7', 'future')", w.ctx);
  assert.equal(els.lc.style.display, '', 'another column still opens the pop-up');
});

test('12-20 #8: bulk No Current Service Fit counts out booked/paid leads; all booked -> the blocked line, nothing sent', () => {
  const B = require('../src/routes/leadsPortalBulkUi');
  const rows = { 1: { bp: true }, 2: { bp: false }, 3: {} };
  const rowOf = (id) => rows[id] || null;
  assert.equal(B.lpbNcsfCount([{ id: '1' }, { id: '2' }, { id: '3' }], rowOf), 2);
  assert.equal(B.lpbNcsfCount([{ id: '1' }], rowOf), 0);
  assert.equal(B.lpbNcsfCount([{ id: '9' }], rowOf), 1, 'an unknown row is left to the server');
  const src = B.buildLpbScript ? B.buildLpbScript() : '';
  assert.ok(src.includes('lpbNcsfCount(body.leads, lppRowOf)') && src.includes('W.BD_BLOCKED'));
});

test('12-20 #9: single-lead No Current Service Fit is NOT refused in the panel (only drag + bulk refuse it)', () => {
  assert.equal(PUI.PURE.find((f) => f.name === 'lcBlock')(row({ bp: true }), W, CW.DEMO), '', 'lcBlock ignores the booking/payment marker');
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/services/leadClassifyService.js'), 'utf8');
  assert.ok(/via === 'board' && target === 'no-fit' && require\('\.\/leadBulkRules'\)\.hasBookingOrPayment\(lead\)/.test(src));
});

test('12-20 #10: Table / Board choice remembered per browser; safe when storage is refused', () => {
  assert.equal(K.MODE_KEY, 'tdot_leadsp_mode_v1');
  assert.equal(K.lpkModeOf('board'), true);
  for (const v of [null, '', 'table', 'x']) assert.equal(K.lpkModeOf(v), false);
  assert.ok(K.buildLpkScript().includes('var LPK_MODE_KEY = "tdot_leadsp_mode_v1";'));
  // saved board -> the board opens
  const store = {};
  const ls = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  store.tdot_leadsp_mode_v1 = 'board';
  let w = boardWorld([row({ id: '1' })], { localStorage: ls });
  assert.equal(w.ctx.LPX.board.on, true);
  w.dom.els['lpk-table'].onclick();
  assert.equal(store.tdot_leadsp_mode_v1, 'table');
  w.dom.els['lpk-board-btn'].onclick();
  assert.equal(store.tdot_leadsp_mode_v1, 'board');
  assert.deepEqual(Object.keys(store), ['tdot_leadsp_mode_v1'], 'one key only');
  // storage that throws: the table opens, the buttons still work
  const bad = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  w = boardWorld([row({ id: '1' })], { localStorage: bad });
  assert.equal(w.ctx.LPX.board.on, false);
  assert.doesNotThrow(() => w.dom.els['lpk-board-btn'].onclick());
  assert.equal(w.ctx.LPX.board.on, true);
});

test('12-20 #11: the button under a full column reads the approved "Show 60 more"', () => {
  assert.equal(W.BD_MORE, 'Show 60 more');
  assert.ok(K.buildLpkScript().includes('W.BD_MORE'));
});

test('12-20 #7: the classify pop-up takes focus on open, keeps Tab inside, Escape closes, focus goes back to the opener', () => {
  const w = boardWorld([row({ id: '7', home: 'none' })]);
  const { els } = w.dom;
  const opener = { focused: 0, focus() { this.focused++; } };
  const focused = [];
  const radio = { value: 'none', checked: false, focus() { focused.push('radio'); } };
  w.dom.nodes.radios = [radio];
  w.ctx.document.activeElement = opener;
  w.ctx.document.body = { contains: (e) => e === opener };
  vm.runInContext("lcOpen('7')", w.ctx);
  assert.deepEqual(focused, ['radio'], 'focus moves into the dialog');
  assert.equal(w.ctx.LPX.lc.opener, opener);
  // Tab trap: two controls; Tab on the last goes to the first, Shift+Tab on the first to the last
  const a = { disabled: false, focus() { focused.push('a'); } }, b = { disabled: false, focus() { focused.push('b'); } };
  const box = els.lc;
  box.querySelectorAll = () => [a, b];
  box.contains = (e) => e === a || e === b;
  let prevented = 0;
  w.ctx.document.activeElement = b;
  box.onkeydown({ key: 'Tab', shiftKey: false, preventDefault() { prevented++; } });
  w.ctx.document.activeElement = a;
  box.onkeydown({ key: 'Tab', shiftKey: true, preventDefault() { prevented++; } });
  assert.deepEqual(focused.slice(1), ['a', 'b']); assert.equal(prevented, 2);
  w.ctx.document.activeElement = a;
  box.onkeydown({ key: 'Tab', shiftKey: false, preventDefault() { prevented++; } });
  assert.equal(prevented, 2, 'Tab inside the dialog is left to the browser');
  box.onkeydown({ key: 'Escape', preventDefault() {} });
  assert.equal(els.lc.style.display, 'none');
  assert.equal(w.ctx.LPX.lc, null);
  assert.equal(opener.focused, 1, 'focus goes back to the opener');
  assert.equal(box.onkeydown, null);
  // the bulk pop-up uses the same trap
  const bsrc = require('../src/routes/leadsPortalBulkUi').buildLpbScript();
  assert.ok(bsrc.includes('lcTrap(ev, box, lpbClose)'));
});
