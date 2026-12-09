'use strict';

// The Leads list as Lead plan sheets (Round 2 Part B step 3, 2026-12-09 — only with LEAD_QUALIFY=on).
// The page is built as it is served, parsed into the small fake DOM, and the very scripts the page carries run on it:
// the renderRows piece, the shared list engine with the Leads spec and options, the glance strip, and the sheet start.
// The rows are the made-up board's GET /api/leads answer (fixed clock, 0 Monday calls).
// With LEAD_QUALIFY off / panel (live) every page is byte for byte 101eec0 (sha256 pins recorded from 101eec0).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { El, parseHtml } = require('./helpers/fakeDom');
const H = require('./helpers/leadListBoard');
const LQL = require('../src/routes/leadsPlanListUi');
const LF = require('../src/routes/leadsTableFilters');
const GUI = require('../src/routes/leadsGlanceUi');
const R = require('../src/services/leadPlanRules');
const leadExport = require('../src/services/leadExport');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ROOT = path.join(__dirname, '..');
const OWNERS = 'urgent-ready=Melanie; standard-ready=Melanie; no-fit=Prajawal; future=Arpit/Zoë';

// ── 101eec0 pins (recorded with git archive 101eec0, the dummy env and the shipped Lead plan column id) ──
const BASE = {
  leadsTableScriptGlance: 'c34ffe5a4b8ac1cab878197f46b8b40713451094d1ef59aeae085494343a12b0',
  leadsTableScriptPlain: '27fa0b1742ebd66c6c8373dd78652dbae40860a4cdeada757f3e9e4c1a988fe5',
  leadsGlanceScript: '2ea76bdcbe2902f74586f57d0f2a56761bdf5950aa6d3bcce5d529610c996ea6',
  leadsPage: { off: 'a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', on: 'f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0' },
  leadPage: { unset: 'a8c44d47069f042c7b4aea5559efc076fd0a5b02af75e61d96c444a35c854aae', panel: '5b1019ef794fe252848fb50ea55a536084c1d5994675e9b25125164e2a704d34' },
  consultPage: '8bde552efddebb06bf024d504790ddb14f1b1925638d1871823c9d4808ddef74',
  engines: { off: '719c10826b03b1737c5dfe33dfd0d82fda26842a4b2073232c851603ef6c0c60', on: 'd2002a72563b35f1a77f8a6a54677aabbc2567a6335c89b41af5852fdf3cf5b0' },
};
const FILE_PINS = {
  'src/routes/listFilters.js': 'fca5983143b6f720988ba2c02085450e7cc8b94dd2cea50e66122520c80c4c6f',
  'src/routes/listSpecs.js': '044e988d7f097dd89e29d1c1035cc2055ae4918ed35141157bcceb66a1e43542',
  'src/routes/todoPage.js': 'cdea512e1350b833e1995ea20b0921d528d1ba420e19c7772424b883ad88d3e3',
  'src/routes/todoUi.js': '1776de24cdf4a3234039f7c2586fb9f98126b1354b6e3072456613461edab7eb',
  'src/routes/clientMasterUi.js': 'f92da57202589a793202a20c8e9c0bcc7c89a22508925265f05131cf0ff7ba30',
  'src/routes/clientMasterColumnsUi.js': '9b9f08f5c1ba485dd987326b3ba4bbcbad637b032266ac521e4d7de9379e4acc',
};

const withEnv = H.withEnv;
const leadsHtml = (env) => withEnv({ LEAD_CLOSE: null, LEAD_SHEET_OWNERS: null, ...env }, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());

// ── The fake DOM learns what the page uses ──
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
El.prototype.click = function click() { if (typeof this.onclick === 'function') this.onclick({ type: 'click', target: this }); };
El.prototype.getBoundingClientRect = function getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 20 }; };
El.prototype.isConnected = true;

function store(init) {
  const m = { ...(init || {}) };
  return { m, getItem: (k) => (Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
const scriptsOf = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
function pickFn(js, name) {
  const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name);
  let depth = 0, j = js.indexOf('{', i);
  for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; }
  return js.slice(i, j + 1);
}

/**
 * The Leads page with LEAD_QUALIFY=on, on the fake DOM, its own scripts running. Rows: the board's /api/leads answer
 * (or `rows`). session / local: the browser's storage to start from.
 */
async function leadsPage({ glance = false, owners = null, session = {}, local = {}, rows = null, signedOut = false, close = false } = {}) {
  const env = { LEAD_QUALIFY: 'on', LEADS_GLANCE: glance ? 'on' : null, LEAD_SHEET_OWNERS: owners };
  const html = leadsHtml(env);
  const api = await H.apiLeads(env);
  const body = api.body;
  const dom = parseHtml(html);
  const doc = dom.document;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => FOCUS.el });
  FOCUS.el = null;
  const ss = store(session), ls = store(local);
  const nav = { href: '' };
  const sb = { document: doc, sessionStorage: ss, localStorage: ls, console, location: nav, innerWidth: 1200, innerHeight: 800,
    addEventListener() {}, TDOT_DEL_SVG: '<svg/>', TDOT_SIGNED_OUT: signedOut || undefined };
  sb.window = sb;
  vm.createContext(sb);
  const js = scriptsOf(html);
  const main = js[0];
  const a = main.indexOf("var SHOWN=[], SHOWN_TAB='';"), b = main.indexOf('function load(){');
  assert.ok(a > 0 && b > a, 'the renderRows piece');
  vm.runInContext('var ALLROWS=[];\n' + ['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill'].map((n) => pickFn(main, n)).join('\n') + '\n' + main.slice(a, b), sb);
  vm.runInContext("lqlToday = function () { return '2026-12-07'; };", sb);   // the board's clock (Mon 7 Dec 2026)
  if (close) vm.runInContext('LQL.close = true;', sb);
  for (const s of js.slice(1)) vm.runInContext(s, sb);
  const list = rows || body.leads;
  const load = (r) => { sb.ALLROWS = r; vm.runInContext('ALLROWS = this.ALLROWS;', sb); sb.LeadsTable.setRows(r); };
  load(list);
  if (glance && sb.LeadsGlance) sb.LeadsGlance.setData(body.glance);
  const $ = (id) => doc.getElementById(id);
  const sheetBtns = () => $('q-sheet').querySelectorAll('button[data-sheet]');
  const sheetBtn = (id) => sheetBtns().find((x) => x.getAttribute('data-sheet') === id);
  const stepBtn = (v) => $('q-phase').querySelectorAll('button[data-quick]').find((x) => x.getAttribute('data-quick') === v);
  const n = (btn) => Number(btn.querySelector('.lt-tab-n').textContent);
  const heads = () => $('q-headrow').querySelectorAll('th');
  const headText = () => heads().map((th) => th.textContent.replace(/[▲▼]/g, '').trim() || 'Actions');
  const trs = () => $('qbody').querySelectorAll('tr');
  const shownIds = () => $('qbody').querySelectorAll('tr.row').map((tr) => tr.getAttribute('data-id'));
  const st = () => sb.LeadsTable.state();
  const LQLv = () => vm.runInContext('LQL', sb);
  return { html, sb, doc, $, ss, ls, body, list, load, sheetBtns, sheetBtn, stepBtn, n, heads, headText, trs, shownIds, st, LQL: LQLv, nav };
}
const sheetsOfRow = (r) => r.sheets || [];
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));   // a value made inside the page's sandbox, as a plain value here
/** The words a person reads: every text piece, with a space between pieces (the fake DOM drops spaces between tags). */
function words(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

// ══ Byte identity: LEAD_QUALIFY off / panel (live) = 101eec0 ══════════════════════════════════════════════════

test('101eec0 pins: the Leads page under LEAD_QUALIFY unset / off / panel × LEADS_GLANCE off / on × LEAD_SHEET_OWNERS unset / set', () => {
  for (const lq of [null, 'off', 'panel']) for (const g of [null, 'on']) for (const ow of [null, OWNERS]) {
    const html = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_SHEET_OWNERS: ow, LEAD_CLOSE: 'on' });
    assert.equal(sha(html), BASE.leadsPage[g ? 'on' : 'off'], `${lq} / ${g} / ${ow ? 'owners' : 'no owners'}`);
  }
});

test('101eec0 pins: the lead page and the consultation page under LEAD_QUALIFY unset / panel × LEADS_GLANCE off / on; Engine Controls under panel', () => {
  const L = require('../src/routes/adminLeads'), C = require('../src/routes/adminConsultation'), E = require('../src/routes/adminEngines');
  for (const lq of [null, 'panel']) for (const g of [null, 'on']) for (const ow of [null, OWNERS]) {
    const env = { LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: null, LEAD_SHEET_OWNERS: ow };
    assert.equal(withEnv(env, () => sha(L.buildLeadDetailHTML('501'))), BASE.leadPage[lq ? 'panel' : 'unset'], `lead page ${lq} / ${g}`);
    assert.equal(withEnv(env, () => sha(C.buildDetailHTML('12345', {}))), BASE.consultPage, `consultation page ${lq} / ${g}`);
  }
  for (const g of [null, 'on']) {
    assert.equal(withEnv({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: g, LEAD_CLOSE: null, LEAD_SHEET_OWNERS: OWNERS }, () => sha(E.buildEnginesHTML())), BASE.engines[g ? 'on' : 'off'], `Engine Controls panel / ${g}`);
  }
});

test('101eec0 pins: the list scripts without the Lead plan, and the six shared list files are not changed at all', () => {
  assert.equal(sha(LF.leadsTableScript({ glance: true })), BASE.leadsTableScriptGlance);
  assert.equal(sha(LF.leadsTableScript({ glance: false })), BASE.leadsTableScriptPlain);
  assert.equal(sha(LF.leadsTableScript({ glance: true, lq: false, close: true })), BASE.leadsTableScriptGlance);
  assert.equal(sha(LF.leadsTableScript()), BASE.leadsTableScriptPlain);
  assert.equal(sha(GUI.leadsGlanceScript()), BASE.leadsGlanceScript);
  assert.equal(sha(GUI.leadsGlanceScript({ lq: false })), BASE.leadsGlanceScript);
  for (const [f, h] of Object.entries(FILE_PINS)) assert.equal(sha(fs.readFileSync(path.join(ROOT, f))), h, f);
});

test('every other list page is the same with every new switch on: Consultations, Retainers, the dashboard (Client Master, To-do)', async () => {
  const C = require('../src/routes/adminConsultation');
  const router = require('../src/routes/adminDashboard');
  const route = (p) => { const layer = router.stack.find((l) => l.route && l.route.path === p); return new Promise((resolve) => layer.route.stack[0].handle({ query: {} }, { type: () => ({ send: resolve }) })); };
  const allOn = { LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on', BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-15', LEAD_SHEET_OWNERS: OWNERS };
  const live = { LEAD_QUALIFY: 'panel', LEAD_CLOSE: null, BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null, LEAD_SHEET_OWNERS: null };
  for (const g of [null, 'on']) {
    for (const build of [() => C.buildQueueHTML(), () => C.buildRetainersHTML()]) {
      assert.equal(withEnv({ ...allOn, LEADS_GLANCE: g }, build), withEnv({ ...live, LEADS_GLANCE: g }, build));
    }
    for (const p of ['/', '/summary']) {
      const a = await withEnv({ ...allOn, LEADS_GLANCE: g }, () => route(p));
      const b = await withEnv({ ...live, LEADS_GLANCE: g }, () => route(p));
      assert.equal(a, b, p);
    }
  }
});

// ══ The page with LEAD_QUALIFY=on ════════════════════════════════════════════════════════════════════════════

test('on: the page pieces stay inside the inline-script rules and every script parses (glance on / off, odd owner names)', () => {
  for (const f of LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart, LF.leadsPlanAddOn, LF.leadsPlanOpts])) {
    const src = f.toString();
    assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), `${f.name}: inside the inline-script rules`);
  }
  for (const g of [null, 'on']) for (const ow of [null, OWNERS, 'urgent-ready=<script>`x${y}\\z</script>; no-fit=Zoë O’Neil']) {
    const html = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_SHEET_OWNERS: ow });
    const js = scriptsOf(html);
    assert.equal(js.length, g ? 4 : 3);
    for (const s of js) new vm.Script(s);
    for (const w of ['LEAD_QUALIFY', 'LEAD_CLOSE', 'LEAD_SHEET_OWNERS', 'switched on', 'switched off']) assert.ok(!html.includes(w), w);
    assert.equal(html.split("var SHOWN=[], SHOWN_TAB='';").length, 2, 'the Export globals line once');
    assert.ok(!html.includes('<td colspan="12"'), 'the old 12-column empty row is not on the sheet page');
    assert.ok(!/<script>[^<]*<\/script>/.test(html.replace(/<script>[\s\S]*?<\/script>/g, '')));
  }
  const odd = leadsHtml({ LEAD_QUALIFY: 'on', LEAD_SHEET_OWNERS: 'urgent-ready=<script>`x${y}\\z</script>' });
  assert.ok(odd.includes('"owners":{"urgent-ready":["scriptxyz","script"]}'), 'the name is cleaned before it reaches the page (a "/" splits names)');
  // the off text keeps its own literal 12 (pinned elsewhere): untouched
  assert.ok(leadsHtml({ LEAD_QUALIFY: 'panel' }).includes('<td colspan="12" class="empty">'));
});

test('on: the page is the panel page plus only the Part B pieces', () => {
  for (const g of [null, 'on']) {
    const panel = leadsHtml({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: g });
    const on = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_SHEET_OWNERS: OWNERS });
    const cfg = { owners: require('../src/services/leadSheetOwners').parse(OWNERS).owners, close: false, glance: !!g };
    let x = on;
    const cut = (piece, label) => { assert.equal(x.split(piece).length, 2, 'exactly once: ' + label); x = x.replace(piece, () => ''); };
    const swap = (a, b, label) => { assert.equal(x.split(a).length, 2, 'exactly once: ' + label); x = x.replace(a, () => b); };
    cut(LQL.LEADS_PLAN_LIST_CSS, 'CSS');
    cut(LQL.PAGE_SENTENCE, 'page sentence');
    cut(LQL.SHEETS_HTML, 'sheet row markup');
    cut(LQL.ALLCOLS_BTN_HTML, 'All columns button');
    cut('\n<script>' + LQL.leadsPlanListScript() + '</script>', 'the start script');
    const offRows = panel.slice(panel.indexOf("var SHOWN=[], SHOWN_TAB='';"), panel.indexOf('function load(){') - 1);
    swap(LQL.leadsPlanRowsJs(cfg), offRows, 'renderRows');
    swap(LF.leadsTableScript({ glance: !!g, lq: true, close: false }), LF.leadsTableScript({ glance: !!g }), 'the list script');
    if (g) swap(GUI.leadsGlanceScript({ lq: true }), GUI.leadsGlanceScript(), 'the strip script');
    assert.equal(x, panel, `nothing else differs (glance ${g})`);
  }
});

test('the glance strip with lq: "Review needed only" is a box filter, and the click tests the drawn box (the literal swapped once)', () => {
  const ui = GUI.leadsGlanceUi.toString();
  assert.equal(ui.split(GUI.PRESSED_LIVE).length, 2, 'the live-state test occurs exactly once');
  assert.ok(!ui.includes(GUI.PRESSED_DRAWN));
  const on = GUI.leadsGlanceScript({ lq: true });
  assert.ok(on.includes('C.FLAG_KEYS.push("review");'));
  assert.ok(on.includes(GUI.PRESSED_DRAWN) && !on.includes(GUI.PRESSED_LIVE));
  const off = GUI.leadsGlanceScript();
  assert.ok(!off.includes('review') && off.includes(GUI.PRESSED_LIVE));
  new vm.Script(on);
});

// ── the sheet row ──

test('opens on All · New with empty storage; a kept Closed while closing is off, or an unknown sheet, opens on All', async () => {
  const p = await leadsPage();
  assert.equal(p.LQL().sheet, '');
  assert.equal(p.sheetBtn('').getAttribute('aria-selected'), 'true');
  assert.equal(p.sheetBtn('').getAttribute('tabindex'), '0');
  assert.deepEqual(plain(p.st().sel.phase), ['new']);
  assert.equal(p.stepBtn('new').getAttribute('aria-selected'), 'true');
  assert.deepEqual(p.sheetBtns().map((b) => b.getAttribute('data-sheet')), [...R.SHEET_ORDER, ''], 'the sheets in order, then All; no Closed while closing is off');
  assert.deepEqual(p.sheetBtns().map((b) => b.textContent.replace(/\s*\d+$/, '').trim()),
    ['Today', 'Needs triage', 'Urgent + ready', 'Standard + ready', 'Urgent + unclear', 'Getting information', 'Future potential', 'No service fit', 'All']);
  assert.equal(p.$('q-sheet').getAttribute('aria-label'), 'Lead plan sheets');
  assert.equal(p.$('q-phase').getAttribute('aria-label'), 'Leads by stage');
  for (const kept of ['closed', 'nonsense', 'today ']) {
    const q = await leadsPage({ session: { tdot_list_leads_sheet: kept } });
    assert.equal(q.LQL().sheet, '', kept);
  }
  const k = await leadsPage({ session: { tdot_list_leads_sheet: 'triage', tdot_list_leads_tab: 'invite' } });
  assert.equal(k.LQL().sheet, 'triage', 'a kept sheet comes back on a reload');
  assert.deepEqual(plain(k.st().sel.phase), ['invite']);
  // with closing on (step 6), Closed is after All
  const c = await leadsPage({ close: true });
  assert.deepEqual(c.sheetBtns().map((b) => b.getAttribute('data-sheet')).slice(-2), ['', 'closed']);
});

test('the sheet numbers count every stage with every other filter on; the stage tabs count inside the sheet (idea 9)', async () => {
  const p = await leadsPage();
  const passes = (r, sel) => !sel || sel(r);
  const expectFor = (sel) => {
    const c = { '': 0 };
    for (const id of R.SHEET_ORDER) c[id] = 0;
    for (const r of p.list) { if (!passes(r, sel)) continue; if (sheetsOfRow(r)[0] !== 'closed') c['']++; for (const id of sheetsOfRow(r)) c[id]++; }
    return c;
  };
  const check = (sel, label) => {
    const want = expectFor(sel);
    for (const b of p.sheetBtns()) assert.equal(p.n(b), want[b.getAttribute('data-sheet')], `${label}: ${b.getAttribute('data-sheet')}`);
  };
  check(null, 'no filter');
  assert.ok(p.n(p.sheetBtn('today')) > 0 && p.n(p.sheetBtn('triage')) > 0 && p.n(p.sheetBtn('no-fit')) === 1);
  // a filter of another column narrows the sheet numbers too; the stage tab never does
  p.st().sel.priority = ['Medium']; p.sb.LeadsTable.apply('filter');
  check((r) => r.priority === 'Medium', 'priority Medium');
  delete p.st().sel.priority;
  p.sb.LeadsTable.apply('filter');
  // the stage tabs: inside the sheet
  for (const sheet of ['', 'today', 'triage', 'urgent-unclear', 'future']) {
    p.sheetBtn(sheet).click();
    const inSheet = p.list.filter((r) => (sheet === '' ? sheetsOfRow(r)[0] !== 'closed' : sheetsOfRow(r).includes(sheet)));
    for (const v of ['new', 'invite', 'reminder1', 'reminder2', 'expired']) assert.equal(p.n(p.stepBtn(v)), inSheet.filter((r) => r.phase === v).length, `${sheet || 'All'} · ${v}`);
    assert.equal(p.n(p.stepBtn('')), inSheet.length, `${sheet || 'All'} · All`);
    assert.deepEqual(p.shownIds().sort(), inSheet.filter((r) => r.phase === 'new').map((r) => r.id).sort(), `${sheet || 'All'}: the rows`);
    assert.match(p.$('q-count').textContent, new RegExp('\\(' + inSheet.filter((r) => r.phase === 'new').length + '( of ' + inSheet.length + ')?\\)'));
  }
});

test('All leaves out closed rows; an empty sheet says "right now" when only the stage hides nothing (compared with the sheet\'s own total)', async () => {
  const base = (await H.apiLeads({ LEAD_QUALIFY: 'on' })).body.leads;
  const closed = { ...base.find((r) => r.id === '502'), id: '900', name: 'Closed One', phase: 'reminder1', sheets: ['closed'], closed: true, closeReason: 'not-viable', closedBy: 'Melanie', closedAt: '2026-12-05' };
  const p = await leadsPage({ rows: base.concat([closed]) });
  assert.equal(p.n(p.sheetBtn('')), base.length, 'All counts the open rows only');
  p.stepBtn('reminder1').click();
  assert.ok(!p.shownIds().includes('900'), 'a closed row is never under All');
  assert.equal(p.n(p.stepBtn('reminder1')), base.filter((r) => r.phase === 'reminder1').length);
  // an empty stage on All: "right now" (the closed row does not make it "match your filters")
  const empty = await leadsPage({ rows: base.filter((r) => r.phase !== 'reminder2').concat([closed]) });
  empty.stepBtn('reminder2').click();
  assert.equal(empty.$('qbody').textContent.trim(), 'No leads in “2nd reminder” right now.');
  // on a lane sheet as well
  empty.sheetBtn('standard-ready').click();
  assert.equal(empty.$('qbody').textContent.trim(), 'No leads in “Standard + ready · 2nd reminder” right now.');
  // a filter that hides them: "match your filters"
  const ph503 = base.find((r) => r.id === '503').phase;
  empty.stepBtn(ph503).click();
  assert.ok(empty.shownIds().includes('503'));
  empty.st().sel.priority = ['High']; empty.sb.LeadsTable.apply('filter');
  assert.equal(empty.$('qbody').textContent.trim(), 'No leads in “Standard + ready · ' + empty.sb.LeadsTable.label('phase', ph503) + '” match your filters.');
  // no leads at all: the old sentence
  const none = await leadsPage({ rows: [] });
  assert.equal(none.$('qbody').textContent.trim(), 'No leads awaiting booking — new intake submissions land here.');
  const td = none.$('qbody').querySelector('td');
  assert.equal(td.getAttribute('colspan'), String(none.heads().length));
});

test('No service fit: no stage tabs (the stage filter is taken off and remembered), back to the stage on leaving; a reload there keeps the memory', async () => {
  const p = await leadsPage();
  p.stepBtn('invite').click();
  assert.deepEqual(plain(p.st().sel.phase), ['invite']);
  p.sheetBtn('no-fit').click();
  assert.equal(p.$('q-phase').hidden, true, '#q-phase hidden');
  assert.ok(!p.st().sel.phase, 'the stage filter is off');
  assert.equal(p.ss.m.tdot_list_leads_sheet_step, 'invite');
  assert.equal(p.ss.m.tdot_list_leads_sheet, 'no-fit');
  assert.equal(p.ss.m.tdot_list_leads_tab, '', 'the engine keeps "All" for the stage while there');
  assert.deepEqual(p.shownIds(), ['509']);
  p.sheetBtn('future').click();
  assert.equal(p.$('q-phase').hidden, false);
  assert.deepEqual(plain(p.st().sel.phase), ['invite'], 'the stage comes back');
  // Future potential and Getting information keep their stage tabs (idea 13)
  for (const s of ['future', 'getting-info', 'today', 'triage']) { p.sheetBtn(s).click(); assert.equal(p.$('q-phase').hidden, false, s); assert.ok(p.st().sel.phase, s); }
  // New → No service fit → reload → leave: back on New (the start never writes the remembered stage)
  const q = await leadsPage();
  q.sheetBtn('no-fit').click();
  assert.equal(q.ss.m.tdot_list_leads_sheet_step, 'new');
  const r = await leadsPage({ session: { ...q.ss.m } });
  assert.equal(r.LQL().sheet, 'no-fit');
  assert.equal(r.$('q-phase').hidden, true);
  assert.ok(!r.st().sel.phase);
  assert.equal(r.ss.m.tdot_list_leads_sheet_step, 'new', 'the reload did not write the memory');
  r.sheetBtn('').click();
  assert.deepEqual(plain(r.st().sel.phase), ['new']);
  assert.equal(r.$('q-phase').hidden, false);
  // the CSS really hides it: .lt-tabs is display:flex
  assert.ok(LQL.LEADS_PLAN_LIST_CSS.includes('#q-phase[hidden], .lql-sheets[hidden], .lql-owner[hidden], .lql-note[hidden] { display:none; }'));
});

test('the owner line (LEAD_SHEET_OWNERS) under a lane sheet only, escaped; none on Today, Needs triage, All; none when unset. The amber line on No service fit only', async () => {
  const p = await leadsPage({ owners: OWNERS });
  const line = () => (p.$('q-sheet-owner').hidden ? '' : p.$('q-sheet-owner').textContent);
  const note = () => (p.$('q-sheet-note').hidden ? '' : p.$('q-sheet-note').textContent);
  assert.equal(line(), '');
  for (const [s, want] of [['today', ''], ['triage', ''], ['urgent-ready', 'Owner: Melanie'], ['standard-ready', 'Owner: Melanie'], ['urgent-unclear', ''],
    ['future', 'Owner: Arpit, Zoë'], ['no-fit', 'Owner: Prajawal'], ['', '']]) {
    p.sheetBtn(s).click();
    assert.equal(line(), want, s || 'All');
    assert.equal(note(), s === 'no-fit' ? 'No marketing consent is collected yet. Check before adding anyone to a newsletter.' : '', s);
  }
  assert.equal(p.$('q-sheet-note').getAttribute('role'), 'note');
  assert.equal(LQL.lqlNoteHtml('no-fit'), LQL.NOFIT_NOTE);
  assert.equal(LQL.lqlOwnerLine('urgent-ready', { 'urgent-ready': ['A<b>', 'O"N'] }), 'Owner: A&lt;b&gt;, O&quot;N');
  assert.equal(LQL.lqlOwnerLine('closed', { closed: ['X'] }), 'Owner: X', 'only what the setting holds (it never has Closed)');
  const q = await leadsPage();
  for (const s of R.SHEET_ORDER) { q.sheetBtn(s).click(); assert.equal(q.$('q-sheet-owner').hidden, true, s); }
});

test('keyboard: arrows, Home and End move along the sheets and the newly picked sheet keeps the focus after the redraw', async () => {
  const p = await leadsPage();
  const key = (k) => { const cur = p.sheetBtns().find((b) => b.getAttribute('aria-selected') === 'true'); cur.onkeydown({ key: k, preventDefault() {} }); };
  key('ArrowRight');
  assert.equal(p.LQL().sheet, 'today', 'from All, the right arrow wraps to the first sheet');
  assert.equal(FOCUS.el, p.sheetBtn('today'), 'focus on the new active sheet');
  assert.equal(p.$('q-sheet').getAttribute('data-focus'), null);
  key('ArrowRight'); assert.equal(p.LQL().sheet, 'triage'); assert.equal(FOCUS.el, p.sheetBtn('triage'));
  key('End'); assert.equal(p.LQL().sheet, ''); assert.equal(FOCUS.el, p.sheetBtn(''));
  key('Home'); assert.equal(p.LQL().sheet, 'today');
  key('ArrowLeft'); assert.equal(p.LQL().sheet, '');
  const before = p.LQL().sheet;
  p.sheetBtn(before).onkeydown({ key: 'ArrowRight', altKey: true, preventDefault() { throw new Error('Alt + arrow is the browser\'s'); } });
  assert.equal(p.LQL().sheet, before);
});

test('signed out: no sheet, step or column choice is written', async () => {
  const p = await leadsPage({ signedOut: true });
  p.sheetBtn('no-fit').click();
  p.sheetBtn('today').click();
  p.$('btn-allcols').click();
  for (const k of ['tdot_list_leads_sheet', 'tdot_list_leads_sheet_step']) assert.ok(!(k in p.ss.m), k);
  assert.ok(!('tdot_leads_allcols' in p.ls.m));
});

test('Export: the list name carries the sheet (idea 11) and the file name stays short', async () => {
  const p = await leadsPage();
  const tab = () => vm.runInContext('SHOWN_TAB', p.sb);
  assert.equal(tab(), 'New', 'All: the stage alone, as today');
  p.sheetBtn('urgent-ready').click();
  assert.equal(tab(), 'Urgent + ready - New');
  p.stepBtn('reminder1').click();
  assert.equal(tab(), 'Urgent + ready - 1st reminder');
  p.stepBtn('').click();
  assert.equal(tab(), 'Urgent + ready - All');
  p.sheetBtn('no-fit').click();
  assert.equal(tab(), 'No service fit');
  assert.deepEqual(plain(vm.runInContext('SHOWN', p.sb).map((r) => r.id)), p.shownIds(), 'Export sends the rows on screen');
  const NOW = Date.parse('2026-12-15T15:00:00Z');
  assert.equal(leadExport.fileName('Urgent + ready - 1st reminder', NOW), 'Leads - Urgent ready 1st reminder - 2026-12-15.xlsx');
  for (const s of [...R.SHEET_ORDER, '']) for (const step of ['', 'Invite sent', '2nd reminder']) {
    const t = LQL.lqlShownTab(s, step, LQL.LQL_WORDS);
    const name = leadExport.fileName(t, NOW);
    assert.ok(name.length <= 'Leads - '.length + 40 + ' - 2026-12-15.xlsx'.length, name);
  }
  assert.ok(p.html.includes('body:JSON.stringify({ids:ids,tab:SHOWN_TAB})'), 'Export sends the list name');
});

// ── the slim table ──

test('the slim table: Lead, Received, Source / Reference, Priority, Lead plan, Current status (+ Actions); All columns adds the six and is kept per computer', async () => {
  const p = await leadsPage();
  assert.deepEqual(p.headText(), ['Lead', 'Received', 'Source / Reference', 'Priority', 'Lead plan', 'Current status', 'Actions']);
  assert.ok(p.$('qbody').parentNode.classList.contains('lql-slim'));
  const btn = p.$('btn-allcols');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  btn.click();
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(p.ls.m.tdot_leads_allcols, '1');
  assert.deepEqual(p.headText(), ['Lead', 'Service', 'Source / Reference', 'Referred By', 'Received', 'Tier', 'Priority', 'Lead plan', 'Booking', 'Invite', 'Current status', 'Webinar', 'Actions']);
  assert.ok(p.$('qbody').parentNode.classList.contains('lql-wide') && !p.$('qbody').parentNode.classList.contains('lql-slim'));
  const q = await leadsPage({ local: { ...p.ls.m } });
  assert.equal(q.LQL().all, true, 'kept per computer (localStorage)');
  assert.equal(q.$('btn-allcols').getAttribute('aria-pressed'), 'true');
  assert.equal(q.heads().length, 13);
  q.$('btn-allcols').click();
  assert.equal(q.ls.m.tdot_leads_allcols, '0');
  assert.equal(q.heads().length, 7);
  assert.ok(p.html.includes('title="Show every column: Service, Referred By, Tier, Booking, Invite, Webinar">All columns</button>'));
});

test('Due on Today, Missing on Needs triage only; the header count, the empty-row colspan and every row\'s cells agree on every sheet × columns', async () => {
  const p = await leadsPage();
  p.stepBtn('').click();
  for (const all of [false, true]) {
    if (p.LQL().all !== all) p.$('btn-allcols').click();
    for (const s of [...R.SHEET_ORDER, '']) {
      p.sheetBtn(s).click();
      const ids = LQL.lqlColIds(s, all);
      assert.equal(p.heads().length, ids.length, `${s} / ${all}: never the 16-column fallback`);
      const h = p.headText();
      assert.equal(h.includes('Due'), s === 'today', s);
      assert.equal(h.includes('Missing'), s === 'triage', s);
      assert.ok(!h.includes('Closed'));
      if (s === 'today') assert.equal(h[h.indexOf('Lead plan') + 1], 'Due');
      if (s === 'triage') assert.equal(h[h.indexOf('Lead plan') + 1], 'Missing');
      for (const tr of p.$('qbody').querySelectorAll('tr.row')) assert.equal(tr.querySelectorAll('td').length, ids.length, `${s}: cells under each header`);
    }
  }
  // the empty row: colspan = the header count on every sheet × columns
  const none = await leadsPage({ rows: [] });
  for (const all of [false, true]) {
    if (none.LQL().all !== all) none.$('btn-allcols').click();
    for (const s of [...R.SHEET_ORDER, '']) {
      none.sheetBtn(s).click();
      assert.equal(none.$('qbody').querySelector('td').getAttribute('colspan'), String(none.heads().length), `${s} / ${all}`);
    }
  }
  // lqlPickCols looks the columns up by id in the engine's list, in lqlColIds order
  const cols = LF.leadsPlanOpts(LF.leadsTableOpts(), {}).cols;
  const ctx = { LQL: { sheet: 'closed', all: true } };
  vm.createContext(ctx); vm.runInContext(LQL.lqlTabKind.toString() + LQL.lqlColIds.toString() + LQL.lqlPickCols.toString(), ctx);
  assert.deepEqual(plain(ctx.lqlPickCols(cols, '', cols).map((c) => c.id)), LQL.lqlColIds('closed', true));
  assert.equal(LQL.lqlColIds('closed', false).length, 8);
  assert.deepEqual(LQL.lqlColIds('', false), ['lead', 'received', 'source', 'priority', 'leadPlan', 'status', 'del']);
  assert.deepEqual(LQL.lqlColIds('today', false), ['lead', 'received', 'source', 'priority', 'leadPlan', 'due', 'status', 'del']);
  assert.equal(LQL.lqlColIds('', true).length, 13);
  assert.equal(LQL.lqlColIds('triage', true).length, 14);
});

test('the cells: the Lead plan pill and its second line, URGENT / No email kept, the lead owner under the source, Due and Missing', async () => {
  const p = await leadsPage();
  p.stepBtn('').click();
  const rowOf = (id) => p.$('qbody').querySelectorAll('tr.row').find((tr) => tr.getAttribute('data-id') === id);
  const cellText = (id, col) => { const ids = LQL.lqlColIds(p.LQL().sheet, p.LQL().all); return words(rowOf(id).querySelectorAll('td')[ids.indexOf(col)]); };
  assert.equal(cellText('502', 'leadPlan'), 'Urgent + ready Consultation · due Dec 9');
  assert.ok(rowOf('502').querySelectorAll('td')[4].querySelector('.pill.red'));
  assert.match(cellText('503', 'leadPlan'), /^Standard \+ ready Consultation · due Dec 4 Overdue$/);
  assert.match(cellText('506', 'leadPlan'), /^Urgent \+ unclear Review needed: /);
  assert.equal(cellText('507', 'leadPlan'), '?');
  assert.equal(cellText('501', 'leadPlan'), 'Not classified');
  assert.equal(cellText('521', 'leadPlan'), 'Not classified Existing client');
  assert.match(cellText('506', 'lead'), /URGENT/);
  assert.match(cellText('527', 'lead'), /No email/);
  assert.equal(cellText('502', 'source'), 'Website Owner: Melanie');
  // Due on Today
  p.sheetBtn('today').click();
  assert.equal(cellText('503', 'due'), 'Dec 4 Overdue 3 days');
  // Missing on Needs triage: the gaps, then the basics (lower case); unread says so
  p.sheetBtn('triage').click();
  assert.equal(cellText('501', 'missing'), 'urgency readiness next step due date service current status status expiry');
  assert.ok(rowOf('501').querySelectorAll('.lql-tag.lql-amber').length === 3, 'the basics in amber');
  assert.equal(cellText('507', 'missing'), 'Plan could not be read — open the lead');
  assert.match(cellText('527', 'missing'), /^urgency readiness next step person due date phone email service source current status status expiry$/);
  // the pure cells
  assert.equal(LQL.lqlTabCell({ due: '2026-12-04', overdue: true }, 'due', LQL.LQL_WORDS, '2026-12-07'), 'Dec 4<div class="lql-od">Overdue 3 days</div>');
  assert.equal(LQL.lqlTabCell({ due: '2026-12-06', overdue: true }, 'due', LQL.LQL_WORDS, '2026-12-07'), 'Dec 6<div class="lql-od">Overdue 1 day</div>');
  assert.equal(LQL.lqlTabCell({}, 'due', LQL.LQL_WORDS, '2026-12-07'), '<span class="muted">—</span>');
  assert.equal(LQL.lqlTabCell({ closed: true, closeReason: 'not-viable', closedBy: 'Melanie', closedAt: '2026-12-05' }, 'closed', LQL.LQL_WORDS), 'Not eligible or not viable at this time · Melanie · Dec 5');
  assert.equal(LQL.lqlTabCell({ closed: true, closeReason: 'other', closedBy: 'A<b>' }, 'closed', LQL.LQL_WORDS), 'Other · A&lt;b&gt;', 'never the typed text');
  assert.equal(LQL.lqlLaneCell({ lane: 'orange', urgency: 'review', planState: 'ok' }, LQL.LQL_WORDS), '<span class="pill amber">Urgent + unclear</span><div class="lql-sub">Human review required</div>');
  assert.equal(LQL.lqlLaneCell({ lane: 'green', nextStep: 'close', closed: false, planState: 'ok' }, LQL.LQL_WORDS), '<span class="pill green">Standard + ready</span>', 'a Close step not in force: no second line');
  assert.equal(LQL.lqlLaneCell({ lane: '', planState: 'ok', client: 'previous' }, LQL.LQL_WORDS), '<span class="lql-nc">Not classified</span><div><span class="lql-tag lql-client">Previous client</span></div>');
  assert.equal(LQL.lqlShortDay('2026-12-15'), 'Dec 15');
});

test('the action order on Today / Needs triage under the normal order only; a picked sort wins; other sheets urgent first with the glance', async () => {
  const p = await leadsPage({ glance: true });
  p.stepBtn('').click();
  const keyOrder = (ids) => LQL.lqlActionSort(p.list.filter((r) => ids.includes(r.id))).map((r) => r.id);
  for (const s of ['today', 'triage']) {
    p.sheetBtn(s).click();
    assert.deepEqual(p.shownIds(), keyOrder(p.shownIds()), `${s}: the action order`);
  }
  // existing clients first on Needs triage (521: Existing Client)
  assert.equal(p.shownIds()[0], '521');
  // a picked sort wins
  p.st().sort = { key: 'received', dir: 'asc' }; p.sb.LeadsTable.apply('sort');
  const asc = p.list.filter((r) => p.shownIds().includes(r.id)).slice().sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : String(a.createdAt) > String(b.createdAt) ? 1 : 0)).map((r) => r.createdAt);
  assert.deepEqual(p.shownIds().map((id) => p.list.find((r) => r.id === id).createdAt), asc);
  p.st().sort = { key: 'received', dir: 'desc' }; p.sb.LeadsTable.apply('sort');
  // another sheet: urgent first (the glance order)
  p.sheetBtn('urgent-unclear').click();
  const ids = p.shownIds(), urg = ids.map((id) => !!p.list.find((r) => r.id === id).urgent);
  assert.deepEqual(urg, urg.slice().sort((a, b) => Number(b) - Number(a)), 'urgent first');
  // the pure sort: stable, actionKey, then newest, then the higher id
  const rows = [{ id: '1', actionKey: '1|1|1|2', createdAt: '2026-12-01' }, { id: '2', actionKey: '0|1|1|2', createdAt: '2026-12-01' },
    { id: '3', actionKey: '1|1|1|2', createdAt: '2026-12-03' }, { id: '10', actionKey: '1|1|1|2', createdAt: '2026-12-01' }];
  assert.deepEqual(LQL.lqlActionSort(rows).map((r) => r.id), ['2', '3', '10', '1']);
});

test('the Lead plan column\'s panel: the Lead plan filter, the Next step filter, "Review needed only", both sorts (the header shows the sort)', async () => {
  const p = await leadsPage();
  p.stepBtn('').click();
  const th = p.heads()[4];
  assert.equal(th.getAttribute('title'), 'The Lead plan: urgency and readiness, then the next step and its date');
  th.querySelector('.th-f').onclick({ stopPropagation() {} });
  const pop = p.$('q-pop');
  const t = pop.textContent.replace(/\s+/g, ' ');
  for (const w of ['Lead plan', 'Next step', 'Review needed only', 'Most urgent first', 'Least urgent first', 'Urgent + ready', 'Urgent + unclear', 'Not classified', 'Could not read', 'No next step', 'Consultation'])
    assert.ok(t.includes(w), w);
  const lanes = pop.querySelectorAll('input[data-f="lane"]').map((i) => i.getAttribute('value'));
  assert.deepEqual(lanes, ['red', 'orange', 'green', 'blue', 'info', 'unread', '__none__'], 'the Lead plan filter order; Closed only with closing');
  // Review needed only keeps the forced and the hand-picked reviews
  const flag = pop.querySelector('input[data-flag="review"]');
  flag.checked = true; flag.onchange();
  assert.deepEqual(p.shownIds().sort(), p.list.filter((r) => r.urgency === 'review' && sheetsOfRow(r)[0] !== 'closed').map((r) => r.id).sort());
  assert.ok(p.$('q-chips').textContent.includes('Review needed only'));
  p.st().review = false;
  pop.querySelector('button[data-sort="asc"]').onclick();
  // the Leads list has no "Sorted" chip (it has no sortReset): the header says it — ▲ and aria-sort on Lead plan
  assert.deepEqual(plain(p.st().sort), { key: 'lane', dir: 'asc' });
  assert.equal(p.heads()[4].getAttribute('aria-sort'), 'ascending');
  assert.ok(p.$('q-pop').querySelector('button[data-sort="asc"]').getAttribute('aria-pressed') === 'true', 'Most urgent first is on');
  const order = p.shownIds().map((id) => { const r = p.list.find((x) => x.id === id); return R.LANE_ORDER.indexOf(r.planState === 'unread' ? '' : r.lane); });
  assert.deepEqual(order, order.slice().sort((a, b) => a - b));
});

test('the glance boxes: a box click from any sheet puts the sheet back to All; a box is drawn pressed only on All; the click tests the drawn box', async () => {
  const p = await leadsPage({ glance: true });
  const box = (id) => p.$('lg-strip').querySelectorAll('button[data-lg]').find((b) => b.getAttribute('data-lg') === id);
  const isOn = (id) => box(id).getAttribute('aria-pressed') === 'true';
  // from Needs triage, box B: All · New with B's filters, B pressed
  p.sheetBtn('triage').click();
  box('B').click();
  assert.equal(p.LQL().sheet, '');
  assert.deepEqual(plain(p.st().sel.phase), ['new']);
  assert.equal(p.st().urgent, true);
  assert.ok(isOn('B'));
  // the same filters on another sheet: B drawn NOT pressed (the list there is not B's list)
  p.sheetBtn('urgent-unclear').click();
  assert.equal(p.st().urgent, true);
  assert.ok(!isOn('B'), 'not pressed off All');
  // …and a click shows B's list (All, filters on, pressed) — it does not take B's filters off (the LAST swap)
  box('B').click();
  assert.equal(p.LQL().sheet, '');
  assert.equal(p.st().urgent, true);
  assert.equal(p.st().noOutcome, true);
  assert.ok(isOn('B'));
  // on All, pressing B again releases it (as today)
  box('B').click();
  assert.equal(p.st().urgent, false);
  assert.ok(!isOn('B'));
  // "Review needed only" on: no box is pressed
  box('A').click(); assert.ok(isOn('A'));
  p.st().review = true; p.sb.LeadsTable.apply('filter');
  assert.ok(!isOn('A'), 'a box is pressed only with "Review needed only" off');
  // from No service fit: the stage comes back, then the box's tab
  const q = await leadsPage({ glance: true });
  q.sheetBtn('no-fit').click();
  q.$('lg-strip').querySelectorAll('button[data-lg]').find((b) => b.getAttribute('data-lg') === 'B').click();
  assert.equal(q.LQL().sheet, '');
  assert.equal(q.$('q-phase').hidden, false);
  assert.deepEqual(plain(q.st().sel.phase), ['new']);
});

test('the sheet store keys sit under the Sign Out prefix; the column choice does not (it holds no client data)', () => {
  const { LIST_STATE_KEYS_PREFIX } = require('../src/routes/listFilters');
  const src = LQL.LQL_ROW_FUNCTIONS.map((f) => f.toString()).join('\n');
  for (const k of ['tdot_list_leads_sheet', 'tdot_list_leads_sheet_step']) { assert.ok(src.includes("'" + k + "'")); assert.ok(k.startsWith(LIST_STATE_KEYS_PREFIX)); }
  assert.ok(src.includes("'tdot_leads_allcols'") && !'tdot_leads_allcols'.startsWith(LIST_STATE_KEYS_PREFIX));
});

// ── the suggested person is never fed by the owners (PB4-Q4 = A; PB4-Q6 held) ──

test('suggestPerson: the same answer with LEAD_SHEET_OWNERS set, under panel and on', () => {
  const leads = H.board();
  const cells = ['', H.planCell({ u: { val: 'urgent' }, r: { val: 'ready' } }), H.planCell({ u: { val: 'standard' }, r: { val: 'future' } }), H.planCell({ u: { val: 'urgent' }, r: { val: 'info' } })];
  for (const mode of ['panel', 'on']) {
    for (const l of leads) for (const c of cells) {
      const parsed = R.parse(c);
      const plan = parsed.ok ? parsed.plan : { v: 1, rev: 0 };
      const a = withEnv({ LEAD_QUALIFY: mode, LEAD_SHEET_OWNERS: null }, () => R.suggestPerson(l, plan, 'Shafoli', { roster: ['Melanie', 'Prajawal', 'Arpit', 'Shafoli'] }));
      const b = withEnv({ LEAD_QUALIFY: mode, LEAD_SHEET_OWNERS: 'urgent-unclear=Arpit; urgent-ready=Prajawal; future=Melanie' }, () => R.suggestPerson(l, plan, 'Shafoli', { roster: ['Melanie', 'Prajawal', 'Arpit', 'Shafoli'] }));
      assert.deepEqual(b, a, `${mode} ${l.id}`);
    }
  }
  // the routed consultant stays the suggestion on Urgent + unclear (PB4-Q6 held)
  const orange = R.suggestPerson({ id: '1', deadlineDate: '2026-12-20' }, { v: 1, rev: 1, u: { val: 'urgent' }, r: { val: 'info' } }, 'Shermin', {});
  assert.deepEqual(orange.names, ['Shermin']);
  const svc = fs.readFileSync(path.join(ROOT, 'src/services/leadPlanRules.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'src/services/leadPlanService.js'), 'utf8');
  assert.ok(!svc.includes('LEAD_SHEET_OWNERS') && !svc.includes('leadSheetOwners'), 'the rules and the box never read the owners');
});

// ══ Step 6 (B-close): the Closed sheet with closing on at page build ═════════════════════════════════════════

test('closing on at page build: Closed after All; closed rows only under Closed with the Closed column; closed then Not Wanted under All on its stage tab', async () => {
  const gate = require('../src/services/leadPlanGate');
  const keep = gate.closeOn;
  gate.closeOn = () => true;   // closing on for the page build (the real switches need LEAD_QUALIFY=on + LEAD_CLOSE=on + the column)
  try {
    const p = await leadsPage();
    assert.equal(p.LQL().close, true, 'the page was built with closing on');
    assert.deepEqual(p.sheetBtns().map((b) => b.getAttribute('data-sheet')).slice(-2), ['', 'closed']);
    const r513 = p.list.find((r) => r.id === '513'), r514 = p.list.find((r) => r.id === '514');
    assert.deepEqual(plain(r513.sheets), ['closed']);
    assert.deepEqual(plain(r514.sheets), []);
    // All: the closed row never; the closed-then-Not-Wanted row on its stage tab
    p.sheetBtn('').click();
    p.stepBtn(r514.phase).click();
    assert.ok(p.shownIds().includes('514'), 'closed then Not Wanted: under All, on its stage tab');
    assert.ok(!p.shownIds().includes('513'));
    p.stepBtn(r513.phase).click();
    assert.ok(!p.shownIds().includes('513'), 'a closed row is never under All');
    // Closed: only the closed row, with the Closed column (reason · who · day), never the typed text
    p.sheetBtn('closed').click();
    p.stepBtn(r513.phase).click();
    assert.deepEqual(p.shownIds(), ['513']);
    assert.ok(p.headText().includes('Closed'));
    assert.equal(p.n(p.sheetBtn('closed')), p.list.filter((r) => (r.sheets || [])[0] === 'closed').length);
    assert.ok(!words(p.$('qbody')).includes('SECRET CLOSE TEXT'));
    assert.match(words(p.$('qbody')), /Other · Melanie · Dec 5/);
    // no other sheet holds it
    for (const s of R.SHEET_ORDER) { p.sheetBtn(s).click(); assert.ok(!p.shownIds().includes('513'), s); }
  } finally { gate.closeOn = keep; }
  // closing off at page build: no Closed sheet, the lead with a closure on record is open again
  const q = await leadsPage();
  assert.ok(!q.sheetBtn('closed'));
  assert.ok(!(q.list.find((r) => r.id === '513').sheets || []).includes('closed'));
});
