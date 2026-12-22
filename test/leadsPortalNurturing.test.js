'use strict';
/**
 * Group 2c (owner 12-21 'approve all ★'): the new Leads page's read-only Nurturing view (demo pages-dash.js
 * renderNurturing / pages-mkt.js audiences). Offline (test/helpers/noNetwork.js): membership and exclusion rules, the
 * cards and the member table, the render on a fake DOM, the menu wiring, the words (never claims consent), and every
 * page script under vm.Script + node --check.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const W0 = require('../config/leadsPortalWords');
const SUI = require('../src/routes/leadsPortalSideUi');
const NUI = require('../src/routes/leadsPortalNurUi');
const UI = require('../src/routes/leadsPortalUi');

const W = SUI.demoWords(W0);
const fn = (list, name) => { const f = list.find((x) => x.name === name); assert.ok(f, name); return String(f); };
const withEnv = (env, f) => { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; } try { return f(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } };

function browserCtx() {
  const ctx = { LPN_AUDS: NUI.LPN_AUDS };
  vm.createContext(ctx);
  const U = UI.PURE.concat(UI.RUNTIME);
  vm.runInContext([fn(U, 'lpxEsc'), fn(U, 'lpxPill'), fn(U, 'lpxTabNext'), fn(SUI.LPS_FUNCTIONS, 'lpsIsWebinar'),
    'var LPX_MONTHS=' + JSON.stringify(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']) + ';',
    'function lpxIsDay(d){return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(d||""));}',
    'function lpxDayWords(d) { if (!lpxIsDay(d)) return ""; return Number(d.slice(8, 10)) + " " + LPX_MONTHS[Number(d.slice(5, 7)) - 1] + " " + d.slice(0, 4); }',
  ].concat(NUI.PURE.map(String)).join('\n'), ctx);
  return ctx;
}
const R = (o) => ({ id: '1', name: 'Asha', service: 'Express Entry', source: 'Website', createdDay: '2026-12-01', home: 'future', lane: 'blue', outcome: '', webinar: false, ...o });

test('membership: the three audiences, exclusion of closed and Not Wanted, test records left out', () => {
  const c = browserCtx();
  const rows = [
    R({ id: '1' }),                                                            // future, classified
    R({ id: '2', lane: '', webinar: true, outcome: 'Webinar', createdDay: '2026-12-05' }),  // future, webinar
    R({ id: '3', home: 'no-fit', lane: 'blue', outcome: 'Newsletter' }),     // newsletter + nofit (outcome wins over the lane)
    R({ id: '4', home: 'closed', lane: 'blue' }),                             // future, excluded closed
    R({ id: '5', home: 'not-wanted', lane: '', outcome: 'Newsletter' }),      // newsletter + nofit, excluded Not Wanted
    R({ id: '6', home: 'urgent-ready', lane: 'red' }),                        // none
    R({ id: '7', test: true }),                                               // test: never
    R({ id: '8', home: 'urgent-unclear', lane: 'blue', outcome: 'Newsletter' }),  // forced review: Newsletter only (not in the no-fit tab)
  ];
  const ids = (s) => JSON.parse(JSON.stringify([s.inRows.map((r) => r.id), s.outRows.map((r) => r.id)]));
  assert.deepEqual(ids(c.lpnSplit(rows, 'future')), [['2', '1'], ['4']], 'newest received first; closed excluded');
  assert.deepEqual(ids(c.lpnSplit(rows, 'newsletter')), [['3', '8'], ['5']]);
  assert.deepEqual(ids(c.lpnSplit(rows, 'nofit')), [['3'], ['5']]);
  assert.equal(c.lpnExcl(R({ home: 'closed' })), 'closed');
  assert.equal(c.lpnExcl(R({ home: 'not-wanted', outcome: 'Not Wanted' })), 'notWanted');
  assert.equal(c.lpnExcl(R({ home: 'not-wanted' })), 'notOpen', 'not open without Outcome Not Wanted = a direct consultation');
  assert.equal(c.lpnExcl(R()), '');
  assert.equal(c.lpnWhy(rows[1], 'future'), 'webinar');
  assert.equal(c.lpnWhy(rows[0], 'future'), 'classified');
  assert.deepEqual(ids(c.lpnSplit([], 'future')), [[], []]);
  assert.deepEqual(ids(c.lpnSplit(null, 'nope')), [[], []]);
});

test('cards and table: counts, reasons, escaping, row opens the panel; never claims consent', () => {
  const c = browserCtx();
  const rows = [R({ id: '1', name: '<b>x</b>', service: '"s"' }), R({ id: '4', home: 'closed' }), R({ id: '5', home: 'not-wanted', outcome: 'Newsletter' })];
  const cards = c.lpnCards(rows, 'future', W);
  assert.equal((cards.match(/role="radio"/g) || []).length, 4);
  assert.ok(cards.includes('aria-checked="true"') && cards.includes('tabindex="0"') && cards.includes('tabindex="-1"'));
  assert.ok(cards.includes('<b>1</b> In') && cards.includes('<b>1</b> Excluded'));
  assert.ok(cards.includes('Future Potential') && cards.includes('No current service fit') && cards.includes('Newsletter'));
  const t = c.lpnTable(rows, 'future', W);
  assert.ok(!t.includes('<b>x</b>') && t.includes('&lt;b&gt;x&lt;/b&gt;') && t.includes('&quot;s&quot;'), 'escaped');
  assert.ok(t.includes(W0.DX_NUR.why.classified) && t.includes(W0.DX_NUR.excl.closed));
  assert.ok(t.indexOf('data-lpn-id="1"') < t.indexOf('data-lpn-id="4"'), 'members before excluded');
  for (const h of Object.values(W0.DX_NUR.head)) assert.ok(t.includes('>' + h + '<'), h);
  assert.ok(c.lpnTable(rows, 'newsletter', W).includes(W0.DX_NUR.excl.notOpen));
  assert.ok(c.lpnTable([], 'future', W).includes(W0.DX_NUR.empty));
  const all = JSON.stringify(W0.DX_NUR) + JSON.stringify(W0.DX_NUR_DEMO);
  assert.ok(/Only leads who ticked the website box/.test(W0.DX_NUR.consent) && /not permission/.test(W0.DX_NUR.consent));
  assert.ok(!/opted in|has consented|consent given|eligible for email|can be emailed/i.test(all), 'never implies consent');
});

test('render (fake DOM): consent line, cards, stats, audience switch, row opens the side panel', () => {
  const c = browserCtx();
  const els = {};
  const mk = (id) => ({ id, innerHTML: '', style: {}, querySelectorAll: () => [], querySelector: () => null });
  c.document = { getElementById: (id) => (els[id] = els[id] || mk(id)) };
  c.lpxEl = (id) => c.document.getElementById(id);
  const opened = [];
  c.lppOpen = (id) => opened.push(id);
  vm.runInContext(NUI.RUNTIME.map(String).join('\n'), c);
  c.LPX = { W, data: { leads: [R({ id: '1' }), R({ id: '3', home: 'no-fit', outcome: 'Newsletter' }), R({ id: '4', home: 'closed' })] }, nur: { on: true, sel: 'future' } };
  const audBtns = [];
  const rowNodes = [];
  els['lpn-body'] = mk('lpn-body');
  els['lpn-body'].querySelectorAll = (sel) => {
    if (sel === '[data-lpn-aud]') { if (!audBtns.length) for (const a of NUI.LPN_AUDS) audBtns.push({ a, getAttribute: () => a, onclick: null, onkeydown: null, focus() {} }); return audBtns.slice(); }
    if (sel === '[data-lpn-id]') { const n = { getAttribute: () => '1', onclick: null, onkeydown: null }; rowNodes.push(n); return [n]; }
    return [];
  };
  c.lpnRender();
  let h = els['lpn-body'].innerHTML;
  assert.ok(h.includes(W0.DX_NUR.consent) && h.includes('role="note"'));
  assert.ok(h.includes('<h2 id="lpn-h">Future Potential</h2>') && h.includes('In audience') && h.includes(W0.DX_NUR.exNote));
  rowNodes[rowNodes.length - 1].onclick(); assert.deepEqual(opened, ['1']);
  audBtns[2].onclick(); assert.equal(c.LPX.nur.sel, 'newsletter');
  h = els['lpn-body'].innerHTML;
  assert.ok(h.includes('<h2 id="lpn-h">Newsletter</h2>'));
  let prevented = false;
  audBtns[2].onkeydown({ key: 'ArrowDown', preventDefault() { prevented = true; } });
  assert.ok(prevented && c.LPX.nur.sel === 'nofit', 'arrow keys move the radio group');
  audBtns[3].onkeydown({ key: 'Home', preventDefault() {} });
  assert.equal(c.LPX.nur.sel, 'future');
});

test('menu: Nurturing opens the in-page view; the other views close it; current item; header', () => {
  assert.equal(SUI.lpsCurrent(false, null, 'all', false, false, true), 'nurture');
  assert.equal(SUI.lpsCurrent(true, null, 'all', true, true, true), 'nurture');
  assert.deepEqual(SUI.lpsHead('nurture', W), { title: 'Nurturing', lede: W0.DX_DESC.nurture });
  const go = fn(SUI.LPS_FUNCTIONS, 'lpsGo');
  assert.ok(go.includes("if (k === 'nurture') { lpnSet(true); lpsDraw(); return; }") && go.includes('if (LPX.nur && LPX.nur.on) lpnSet(false);'));
  assert.ok(!go.includes("lpxSetTab('future')"), 'the menu no longer jumps to the Future Potential tab');
  const set = fn(NUI.RUNTIME, 'lpnSet');
  for (const x of ['lpdSet(false)', 'lpcSet(false)', 'lpwSet(false)', "lpxEl('lpx-listview').style.display", "lpxEl('lpx-export').style.display"]) assert.ok(set.includes(x), x);
  assert.ok(fn(require('../src/routes/leadsPortalCalUi').RUNTIME, 'lpcSet').includes('lpnSet(false)'), 'the Calendar closes Nurturing');
  assert.ok(fn(require('../src/routes/leadsPortalWebUi').RUNTIME, 'lpwSet').includes('lpnSet(false)'), 'the Webinar Pipeline closes Nurturing');
  assert.ok(fn(SUI.LPS_FUNCTIONS, 'lpsDraw').includes('lpnRender()'));
});

test('words: DX_NUR waits for approval; DX_NUR_DEMO is the demo\'s own; frozen; no secret, no fetch, no send', () => {
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_NUR'));
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_NUR_DEMO'));
  for (const o of [W0.DX_NUR, W0.DX_NUR_DEMO, W0.DX_NUR.aud, W0.DX_NUR.desc, W0.DX_NUR.why, W0.DX_NUR.excl, W0.DX_NUR.head]) assert.ok(Object.isFrozen(o));
  for (const a of NUI.LPN_AUDS) assert.ok(NUI.lpnName(a, W0) && NUI.lpnDesc(a, W0), a);
  assert.equal(W0.DX_NUR_DEMO.awaiting, 'Leads awaiting future outreach', 'the demo\'s own name (pages-mkt.js:98)');
  const all = NUI.LPN_FUNCTIONS.map(String).join('\n');
  for (const bad of ['accessToken', 'oneDrive', 'clientAccount', 'bookingLink', 'amount', 'paymentRef', 'fetch(', 'XMLHttpRequest', 'lpxApi', 'localStorage']) assert.ok(!all.includes(bad), bad);
  const words = JSON.stringify(W0.DX_NUR) + JSON.stringify(W0.DX_NUR_DEMO);
  const flat = [];
  const walk = (o) => { for (const v of Object.values(o)) { if (typeof v === 'string') flat.push(v); else walk(v); } };
  walk(W0.DX_NUR); walk(W0.DX_NUR_DEMO);
  for (const w of flat) for (const bad of ['"', '\\', '`', '<', '>', '${']) assert.ok(!w.includes(bad), w);
  assert.ok(words.length > 0);
});

test('inline-script rules; every page script parses with the switch on (vm.Script + node --check); the view is on the page', () => {
  for (const f of NUI.LPN_FUNCTIONS) { const t = String(f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f.name + ' has ' + bad); }
  for (const f of ['lpsGo', 'lpsCurrent', 'lpsDraw']) { const t = fn(SUI.LPS_FUNCTIONS, f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f); }
  for (const f of ['lpwSet']) { const t = fn(require('../src/routes/leadsPortalWebUi').RUNTIME, f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f); }
  for (const f of ['lpcSet']) { const t = fn(require('../src/routes/leadsPortalCalUi').RUNTIME, f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f); }
  assert.ok(!NUI.LPN_CSS.includes('${'));
  for (const mode of ['preview', 'on']) {
    const html = withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
    assert.ok(html.includes('<section id="lpn" class="lpn-view" style="display:none"') && html.includes('function lpnRender') && html.includes('lpwStart(); lpnStart(); lpsStart();'), mode);
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      n++;
      assert.doesNotThrow(() => new vm.Script(m[1]), mode + ' script ' + n);
      const f = path.join(os.tmpdir(), 'lpn-2c-' + process.pid + '-' + n + '.js');
      fs.writeFileSync(f, m[1]);
      try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
    }
    assert.ok(n > 0);
  }
});

test('Leads awaiting future outreach: Webinar leads at Referred (same rule as the pipeline), In / Excluded with reasons', () => {
  const c = browserCtx();
  const WUI = require('../src/routes/leadsPortalWebUi');
  const rows = [
    R({ id: '1', webinar: true, outcome: 'Webinar', home: 'future', bookingStatus: 'Not Yet', webSent: '' }),            // in
    R({ id: '2', webinar: true, outcome: 'Webinar', home: 'future', bookingStatus: 'Not Yet', webSent: '2026-12-11' }),  // emailed: out of the audience
    R({ id: '3', webinar: true, outcome: 'Webinar', home: 'future', bookingStatus: 'Slot Held' }),                        // booked: out
    R({ id: '4', webinar: true, outcome: 'Webinar', home: 'closed', bookingStatus: 'Cancelled' }),                        // excluded: closed
    R({ id: '5', webinar: true, outcome: 'Not Wanted', home: 'not-wanted' }),                                             // excluded: Not Wanted
    R({ id: '6', webinar: false, outcome: '' }),                                                                         // not a Webinar lead
    R({ id: '7', webinar: true, outcome: 'Webinar', test: true }),                                                       // test: never
  ];
  const s = c.lpnSplit(rows, 'awaiting');
  assert.deepEqual(JSON.parse(JSON.stringify([s.inRows.map((r) => r.id), s.outRows.map((r) => r.id).sort()])), [['1'], ['4', '5']]);
  // parity with the pipeline: every open member is at Referred there
  const wc = vm.createContext({ LPW_STAGES: WUI.LPW_STAGES, LPW_C: WUI.LPW_C });
  vm.runInContext([fn(SUI.LPS_FUNCTIONS, 'lpsIsWebinar'), fn(WUI.PURE, 'lpwBooked'), fn(WUI.PURE, 'lpwStage')].join('\n'), wc);
  for (const r of rows.filter((x) => !x.test && c.lpnAwaiting(x) && !c.lpnExcl(x))) assert.equal(wc.lpwStage(r), 'referred', r.id);
  for (const r of rows.filter((x) => !x.test && x.home !== 'closed' && x.home !== 'not-wanted' && c.lpsIsWebinar(x) && !c.lpnAwaiting(x))) assert.notEqual(wc.lpwStage(r), 'referred', r.id);
  const t = c.lpnTable(rows, 'awaiting', W);
  assert.ok(t.includes(W0.DX_NUR.whyAwait) && t.includes(W0.DX_NUR.excl.closed) && t.includes(W0.DX_NUR.excl.notWanted));
  const cards = c.lpnCards(rows, 'awaiting', W);
  assert.ok(cards.includes('Leads awaiting future outreach') && cards.includes(W0.DX_NUR.awaitDesc) && cards.includes('<b>1</b> In') && cards.includes('<b>2</b> Excluded'));
  assert.ok(!/Eligible for email|campaign/i.test(cards + t), 'no eligible-for-email count, no campaigns');
});
