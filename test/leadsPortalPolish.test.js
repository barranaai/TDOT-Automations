'use strict';
/**
 * Group 1c (owner 12-21 'approve all ★'): the new Leads page's polish —
 *   D06    the Dashboard and the table share one date range while the page is open (demo pages-dash.js:4)
 *   D37    tab lists (category, panel, report tabs): ArrowLeft/ArrowRight/Home/End, roving tabindex, aria-selected
 *   MKT-01 a one-line description under the page header for the Webinar Pipeline and Nurturing menu items
 * Offline (test/helpers/noNetwork.js): pure functions and a small fake DOM only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const W0 = require('../config/leadsPortalWords');
const UI = require('../src/routes/leadsPortalUi');
const DUI = require('../src/routes/leadsPortalDashUi');
const SUI = require('../src/routes/leadsPortalSideUi');
const PUI = require('../src/routes/leadsPortalPanelUi');

const W = SUI.demoWords(W0);
const fn = (list, name) => { const f = list.find((x) => x.name === name); assert.ok(f, name); return String(f); };

function el(attrs) {
  const a = { ...(attrs || {}) };
  return {
    value: '', style: {}, className: '', children: [], parentNode: null, clicked: 0, focused: 0,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(a, k) ? a[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(a, k); },
    setAttribute(k, v) { a[k] = String(v); },
    click() { this.clicked++; }, focus() { this.focused++; },
  };
}

test('lpxRangeCopy keeps the four known parts only; lpxTabNext wraps and knows Home/End', () => {
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(fn(UI.PURE, 'lpxRangeCopy') + '\n' + fn(UI.PURE, 'lpxTabNext'), ctx);
  assert.deepEqual({ ...ctx.lpxRangeCopy({ p: 'pick', month: '2026-11', x: 'no' }) }, { p: 'pick', month: '2026-11', start: '', end: '' });
  assert.deepEqual({ ...ctx.lpxRangeCopy({ p: 'bogus', start: 3 }) }, { p: 'all', month: '', start: '', end: '' });
  assert.deepEqual({ ...ctx.lpxRangeCopy(null) }, { p: 'all', month: '', start: '', end: '' });
  const R = { p: 'custom', month: '', start: '2026-10-01', end: '2026-10-31' }, c = ctx.lpxRangeCopy(R);
  assert.notEqual(c, R); assert.deepEqual({ ...c }, R);
  assert.equal(ctx.lpxTabNext(5, 4, 'ArrowRight'), 0);
  assert.equal(ctx.lpxTabNext(5, 0, 'ArrowLeft'), 4);
  assert.equal(ctx.lpxTabNext(5, 2, 'ArrowRight'), 3);
  assert.equal(ctx.lpxTabNext(5, 2, 'Home'), 0);
  assert.equal(ctx.lpxTabNext(5, 2, 'End'), 4);
  assert.equal(ctx.lpxTabNext(5, 2, 'Enter'), -1);
  assert.equal(ctx.lpxTabNext(5, -1, 'ArrowRight'), -1);
  assert.equal(ctx.lpxTabNext(0, 0, 'ArrowRight'), -1);
});

test('arrow keys on a tab list open the next tab and put the focus on the redrawn tab; other keys and non-tabs are left alone', () => {
  const list = el({ role: 'tablist' });
  const tabs = ['all', 'my', 'none'].map((k) => el({ role: 'tab', 'data-tab': k }));
  const view = el({ class: 'lpx-view' });   // a saved view: not a tab
  list.children = [tabs[0], tabs[1], view, tabs[2]];
  list.children.forEach((c) => { c.parentNode = list; });
  const redrawn = el({ role: 'tab', 'data-tab': 'none' });
  const asked = [];
  const ctx = { document: { querySelector(sel) { asked.push(sel); return sel === '[role="tab"][data-tab="none"]' ? redrawn : null; } } };
  vm.createContext(ctx);
  vm.runInContext(fn(UI.PURE, 'lpxTabNext') + '\n' + fn(UI.RUNTIME, 'lpxTabKeydown'), ctx);
  let prevented = 0;
  ctx.lpxTabKeydown({ target: tabs[1], key: 'ArrowRight', preventDefault() { prevented++; } });
  assert.equal(tabs[2].clicked, 1); assert.equal(redrawn.focused, 1); assert.equal(prevented, 1);
  assert.deepEqual(asked, ['[role="tab"][data-tab="none"]']);
  ctx.lpxTabKeydown({ target: tabs[1], key: 'Enter', preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  ctx.lpxTabKeydown({ target: view, key: 'ArrowRight', preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  // the panel and report tabs use their own attribute
  const pl = el({ role: 'tablist' }), pt = ['overview', 'history'].map((k) => el({ role: 'tab', 'data-ptab': k }));
  pl.children = pt; pt.forEach((c) => { c.parentNode = pl; });
  asked.length = 0;
  ctx.lpxTabKeydown({ target: pt[0], key: 'End', preventDefault() {} });
  assert.equal(pt[1].clicked, 1); assert.deepEqual(asked, ['[role="tab"][data-ptab="history"]']);
});

/** The Dashboard switch with a fake page: what range each side ends up with. */
function dashBox() {
  const els = {};
  const lpxEl = (id) => (els[id] = els[id] || el());
  const ctx = { LPX: { range: { p: 'all', month: '', start: '', end: '' }, rangeTouched: false, st: { page: 3 }, ticks: {} }, lpxEl, loads: 0, els };
  vm.createContext(ctx);
  vm.runInContext([fn(UI.PURE, 'lpxRangeCopy'), fn(UI.RUNTIME, 'lpxSetRange'), fn(UI.RUNTIME, 'lpxUseRange'), fn(DUI.RUNTIME, 'lpdSet')].join('\n')
    + '\nfunction lpdRender() {}\nfunction lpdLoad() { loads++; }', ctx);
  ctx.LPX.dash = { on: false, range: { p: 'last3', month: '', start: '', end: '' }, data: null };
  return ctx;
}

test('one shared range: the Dashboard opens on Last 3 months until a date is chosen on the table; leaving it takes its range back', () => {
  const c = dashBox();
  c.lpdSet(true);
  assert.equal(c.LPX.dash.range.p, 'last3', 'first open, nothing chosen on the table: the approved default');
  assert.equal(c.loads, 1);
  c.LPX.dash.range = { p: 'pick', month: '2026-11', start: '', end: '' };   // chosen on the Dashboard
  c.lpdSet(false);
  assert.deepEqual({ ...c.LPX.range }, { p: 'pick', month: '2026-11', start: '', end: '' }, 'the table takes the Dashboard range');
  assert.equal(c.els['lpx-month'].value, '2026-11'); assert.equal(c.els['lpx-start'].value, ''); assert.equal(c.LPX.st.page, 1);
  c.LPX.range = { p: 'custom', month: '', start: '2026-09-01', end: '2026-09-30' }; c.LPX.rangeTouched = true;   // chosen on the table
  c.lpdSet(true);
  assert.deepEqual({ ...c.LPX.dash.range }, { p: 'custom', month: '', start: '2026-09-01', end: '2026-09-30' });
  assert.notEqual(c.LPX.dash.range, c.LPX.range, 'a copy, not the same object');
  c.lpdSet(false);
  assert.equal(c.els['lpx-start'].value, '2026-09-01'); assert.equal(c.els['lpx-end'].value, '2026-09-30'); assert.equal(c.els['lpx-month'].value, '');
});

test('the table keeps All time when the Dashboard was never opened; a second "off" changes nothing', () => {
  const c = dashBox();
  c.lpdSet(false);   // e.g. Table pressed on first load
  assert.deepEqual({ ...c.LPX.range }, { p: 'all', month: '', start: '', end: '' });
  assert.equal(c.LPX.rangeTouched, false);
  c.lpdSet(true); c.lpdSet(false);
  assert.equal(c.LPX.range.p, 'last3', 'after a visit the table shows what the Dashboard showed (the demo keeps one range)');
  c.LPX.range = { p: 'ytd', month: '', start: '', end: '' };
  c.lpdSet(false);
  assert.equal(c.LPX.range.p, 'ytd', 'off while already off does not copy again');
});

test('the table date controls go through lpxSetRange; the date bar still opens on All time every load', () => {
  const start = fn(UI.RUNTIME, 'lpxStart'), clear = fn(UI.RUNTIME, 'lpxClear');
  assert.ok(start.includes("LPX.range = { p: 'all', month: '', start: '', end: '' };"));
  assert.ok(start.includes('LPX.rangeTouched = false;'));
  assert.ok(start.includes("document.addEventListener('keydown', lpxTabKeydown)"));
  assert.equal((start.match(/lpxSetRange\(/g) || []).length, 3);
  assert.ok(clear.includes("lpxSetRange({ p: 'all' })"));
  for (const f of UI.RUNTIME.concat(DUI.RUNTIME)) assert.ok(!/LPX\.range = (?!\{ p: 'all', month: '', start: '', end: '' \};)/.test(String(f)) || f.name === 'lpxSetRange', f.name + ' sets LPX.range directly');
  assert.ok(!/localStorage|sessionStorage/.test(fn(UI.RUNTIME, 'lpxSetRange') + fn(UI.RUNTIME, 'lpxUseRange') + fn(DUI.RUNTIME, 'lpdSet')), 'never stored');
});

test('roving tabindex + aria-selected on the panel and report tabs', () => {
  const ctx = { LPX: { W, panelTab: 'history' }, lpxEsc: (v) => String(v) };
  vm.createContext(ctx);
  vm.runInContext(fn(PUI.LPP_FUNCTIONS, 'lppTabs'), ctx);
  const html = ctx.lppTabs();
  assert.match(html, /aria-selected="true" tabindex="0" class="on" data-ptab="history"/);
  assert.equal((html.match(/tabindex="-1"/g) || []).length, 4);
  assert.equal((html.match(/tabindex="0"/g) || []).length, 1);
  const rep = fn(DUI.RUNTIME, 'lpdReports');
  assert.ok(rep.includes("tabindex=\"' + (on ? '0' : '-1') + '\""));
  const render = fn(UI.RUNTIME, 'lpxRender');
  assert.ok(render.includes("role=\"tab\" aria-selected=\"' + (S.tab === t ? 'true' : 'false') + '\" tabindex=\"' + (S.tab === t ? '0' : '-1') + '\""));
});

test('page header: Webinar Pipeline and Nurturing get their name and one-line description; Leads and Dashboard keep the page header', () => {
  assert.deepEqual(SUI.lpsHead('webinar', W), { title: 'Webinar Pipeline', lede: W0.DX_DESC.webinar });
  assert.deepEqual(SUI.lpsHead('nurture', W), { title: 'Nurturing', lede: W0.DX_DESC.nurture });
  assert.deepEqual(SUI.lpsHead('leads', W), { title: W.TITLE, lede: W.DM_LEDE });
  assert.deepEqual(SUI.lpsHead('dashboard', W), { title: W.TITLE, lede: W.DM_LEDE });
  assert.deepEqual(SUI.lpsHead('webinar', { ...W, DX_DESC: undefined }), { title: W.TITLE, lede: W.DM_LEDE });
  const draw = fn(SUI.LPS_FUNCTIONS, 'lpsDraw');
  assert.ok(draw.includes('h1.textContent = hd.title') && draw.includes('le.textContent = hd.lede'), 'set as text, never as HTML');
});

test('words: the two descriptions wait for approval; no banned word; frozen', () => {
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_DESC'));
  assert.ok(Object.isFrozen(W0.DX_DESC));
  for (const v of Object.values(W0.DX_DESC)) { assert.ok(typeof v === 'string' && v.length < 120); assert.ok(!/campaign|consent|marketing email/i.test(v), v); }
});

test('inline-script rules for the new functions; every page script parses with the switch on (vm.Script + node --check); ids on the header', () => {
  const fns = [fn(UI.PURE, 'lpxRangeCopy'), fn(UI.PURE, 'lpxTabNext'), fn(UI.RUNTIME, 'lpxSetRange'), fn(UI.RUNTIME, 'lpxUseRange'), fn(UI.RUNTIME, 'lpxTabKeydown'),
    fn(DUI.RUNTIME, 'lpdSet'), fn(SUI.LPS_FUNCTIONS, 'lpsHead'), fn(SUI.LPS_FUNCTIONS, 'lpsDraw')];
  for (const t of fns) for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), t.slice(0, 30) + ' has ' + bad);
  const withEnv = (env, f) => { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; } try { return f(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } };
  for (const mode of ['preview', 'on']) {
    const html = withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      n++;
      assert.doesNotThrow(() => new vm.Script(m[1]), mode + ' script ' + n);
      const f = path.join(os.tmpdir(), 'lpx-1c-' + process.pid + '-' + n + '.js');
      fs.writeFileSync(f, m[1]);
      try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
    }
    assert.ok(n > 0);
    if (html.includes('function lpxStart')) {
      assert.ok(html.includes('function lpxTabKeydown') && html.includes('function lpsHead'), mode);
      assert.ok(html.includes('<h1 id="lpx-h1">') && html.includes('id="lpx-lede"'), mode);
    }
  }
});
