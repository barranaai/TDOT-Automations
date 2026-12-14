'use strict';

// "Older, never invited" on the Leads list (LEADS_OLDER_GROUP, 2026-12-14 — the owner's option B: Gauri asked for the
// July–November leads to be set to Expired; the owner forbids changing lead records, so they are only SHOWN apart).
// With LEAD_QUALIFY=on and the switch on, the leads leadPlanRules.oldUntouched picks (received before TRIAGE_FROM_DAY,
// 1 Dec 2026, never invited, an empty Lead plan cell — the rule that already keeps them off Needs triage) sit in their own
// group directly under New, CLOSED until opened. Nothing else changes; nothing is written anywhere.
//
// Off: byte for byte f2b2316 (sha256 pins recorded from git archive f2b2316 with the dummy env, the shipped Lead plan
// column id, owners 'urgent-ready=Melanie; future=Arpit', the 3rd reminder off). A full-output comparison of f2b2316 and
// this commit over 128 switch combinations was also made when this was built (see the commit).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('crypto');

const { El, parseHtml } = require('./helpers/fakeDom');
const H = require('./helpers/leadListBoard');
const LQL = require('../src/routes/leadsPlanListUi');
const R = require('../src/services/leadPlanRules');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const withEnv = H.withEnv;
const OWNERS = 'urgent-ready=Melanie; future=Arpit';
const BASE_ENV = { LEAD_SHEET_OWNERS: OWNERS, BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null };

// ── f2b2316 pins: [LEAD_QUALIFY, LEADS_GLANCE, LEAD_CLOSE] → the Leads page, the GET /api/leads text, Engine Controls ──
// The two Leads-page pins with closing ON (["on",null,"on"], ["on","on","on"]) were re-recorded 2026-12-14: with closing on the
// page's words carry the closing reason "Resolved without a consultation" (its only change — a full-output comparison of
// f7ca572 and that commit showed it). Every pin with closing off is f2b2316's still.
const PINS = {
  '[null,null,null]': ['a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', 'ae108e3b09b7dfcf713cadfab069c3c47bcf5b6fcd0e9a0a27b399dd719045b0', '6a2548a337b0ef4e4b6011c53427c1d35179d5453972f9f86dd52a934c14e88b'],
  '[null,null,"on"]': ['a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', 'ae108e3b09b7dfcf713cadfab069c3c47bcf5b6fcd0e9a0a27b399dd719045b0', '6a2548a337b0ef4e4b6011c53427c1d35179d5453972f9f86dd52a934c14e88b'],
  '[null,"on",null]': ['f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0', '8c3eafdb9364d31c806185ca4196c16ac3f4d3684c6669970f99e01b71240b40', '85ac2ce87bf1b56041396982fa9c4b7490513954347dff03c71eb7f4adc7ea28'],
  '[null,"on","on"]': ['f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0', '8c3eafdb9364d31c806185ca4196c16ac3f4d3684c6669970f99e01b71240b40', '85ac2ce87bf1b56041396982fa9c4b7490513954347dff03c71eb7f4adc7ea28'],
  '["panel",null,null]': ['a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', 'ae108e3b09b7dfcf713cadfab069c3c47bcf5b6fcd0e9a0a27b399dd719045b0', '719c10826b03b1737c5dfe33dfd0d82fda26842a4b2073232c851603ef6c0c60'],
  '["panel",null,"on"]': ['a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', 'ae108e3b09b7dfcf713cadfab069c3c47bcf5b6fcd0e9a0a27b399dd719045b0', '719c10826b03b1737c5dfe33dfd0d82fda26842a4b2073232c851603ef6c0c60'],
  '["panel","on",null]': ['f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0', '8c3eafdb9364d31c806185ca4196c16ac3f4d3684c6669970f99e01b71240b40', 'd2002a72563b35f1a77f8a6a54677aabbc2567a6335c89b41af5852fdf3cf5b0'],
  '["panel","on","on"]': ['f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0', '8c3eafdb9364d31c806185ca4196c16ac3f4d3684c6669970f99e01b71240b40', 'd2002a72563b35f1a77f8a6a54677aabbc2567a6335c89b41af5852fdf3cf5b0'],
  '["on",null,null]': ['9314dad79a5b79c673ff26fd71f086cc445bc3cb318cf1952334a73f3ed37969', 'c09b54dbf84957742f327d1a5368048736dcb349042d5bea152c68c4d7264b2c', '75e5f71f8230a9d80f45bc58b1c45aa070e4a8fbd4eb7e642c110e4d4da37c8e'],
  '["on",null,"on"]': ['7ba0cdb9c64d607c4c36f37b6bf22f873528a4b5c48addd56f952d124b75d006', 'aa7520d21ea4b59f451f2ee2d0c5e8bc832a90f9a4f3f96706c7b6b1ca0badc3', 'f461665d776955b313dc2f3cf9dd6f6b69174a2bc97bd647da4d3aad1b6f3d4a'],
  '["on","on",null]': ['23ab419587dd8b95b2d19ee6db954b5f5413e7eca4eef67f9ab6b16b745fba7a', '7b56c92d4930d453f5206213ae13cb4b0e04f9b4139a771299043d96c4923e13', '777e62dd17712371926b171a9efef89f45d3bfb7c9c4f483ea3290e069475fb7'],
  '["on","on","on"]': ['719f7cdf343d763e2e92b2b028b5d2b552156f5c0a81226a09c1864b07f8c523', 'e8b0bc4a1b54ff541dc207b0c34273fe47a2e1a308de66385de132f2141a8294', '7e115faa19f7f4f04e79bb81a07afd051a3b902d0b73c90454e4dc9168e478a4'],
};

const envOf = (lq, g, cl, og) => ({ ...BASE_ENV, LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: cl, LEADS_OLDER_GROUP: og });
const pageOf = (env) => withEnv(env, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
const enginesOf = (env) => withEnv(env, () => require('../src/routes/adminEngines').buildEnginesHTML());

// ══ Off = f2b2316, byte for byte ═════════════════════════════════════════════════════════════════════════════

test('off (unset, "off", "yes", "", or on without LEAD_QUALIFY=on): the Leads page, GET /api/leads and Engine Controls are f2b2316 byte for byte', async () => {
  for (const key of Object.keys(PINS)) {
    const [lq, g, cl] = JSON.parse(key);
    const olders = lq === 'on' ? [null, 'off', 'yes', '', 'ON-ish'] : [null, 'off', 'yes', 'on', ' On '];
    for (const og of olders) {
      const env = envOf(lq, g, cl, og), what = `${key} older=${JSON.stringify(og)}`;
      assert.equal(sha(pageOf(env)), PINS[key][0], what + ': Leads page');
      const api = await H.apiLeads(env);
      assert.equal(sha(api.text), PINS[key][1], what + ': GET /api/leads');
      assert.ok(!api.text.includes('"older"'), what + ': no older key');
      assert.equal(sha(enginesOf(env)), PINS[key][2], what + ': Engine Controls');
    }
  }
});

test('the switch: only "on" (any case, trimmed) is on; it counts only with LEAD_QUALIFY=on', () => {
  const F = require('../config/features'), gate = require('../src/services/leadPlanGate');
  for (const [v, on] of [[null, false], ['', false], ['off', false], ['yes', false], ['1', false], ['true', false], ['on', true], [' ON ', true]]) {
    withEnv({ LEADS_OLDER_GROUP: v }, () => assert.equal(F.leadsOlderGroupOn(), on, JSON.stringify(v)));
  }
  for (const [lq, on] of [[null, false], ['off', false], ['panel', false], ['on', true]]) {
    withEnv({ LEADS_OLDER_GROUP: 'on', LEAD_QUALIFY: lq }, () => assert.equal(gate.olderGroupOn(), on, String(lq)));
  }
  assert.equal(process.env.LEADS_OLDER_GROUP, '', 'off for the whole suite (test/helpers/noNetwork.js)');
});

// ══ The split uses exactly the rule ══════════════════════════════════════════════════════════════════════════

const L = (id, o) => ({ id: String(id), fullName: `Person ${id}`, createdAt: '2026-12-05T15:00:00Z', bookingStatus: 'Not Yet', bookingInvite: '',
  sourceChannel: 'Website', leadOwner: 'Melanie', hasEmail: true, hasPhone: true, priority: 'Medium', leadPlan: '', ...o });
const STD = H.planCell({ u: { val: 'standard' } });
/** Boundary leads: [lead, in the older group?] */
const EDGE = [
  [L(601, { createdAt: '2026-11-30T15:00:00Z' }), true],                     // 30 Nov (Toronto): before the day
  [L(602, { createdAt: '2026-12-01T15:00:00Z' }), false],                    // 1 Dec: the day itself — New
  [L(603, { createdAt: '2026-12-01T04:30:00Z' }), true],                     // 1 Dec UTC but 30 Nov 11:30 pm in Toronto
  [L(604, { createdAt: '2026-12-01T05:30:00Z' }), false],                    // 1 Dec 12:30 am in Toronto
  [L(605, { createdAt: '2026-07-10T15:00:00Z' }), true],                     // July
  [L(606, { createdAt: '2026-08-10T15:00:00Z', leadPlan: STD }), false],     // a saved plan: stays in New
  [L(607, { createdAt: '2026-09-10T15:00:00Z', leadPlan: '{bad' }), false],  // an unreadable cell is not empty: New
  [L(608, { createdAt: '' }), false],                                        // no received day: New
  [L(609, { createdAt: 'not a day' }), false],                               // a bad received day: New
  [L(610, { createdAt: '2026-10-10T15:00:00Z', bookingInvite: 'Sent', inviteSentAt: '2026-12-06' }), false],   // invited: not New at all
  [L(611, { createdAt: '2026-10-10T15:00:00Z', bookingInvite: 'Invite failed' }), true],   // a failed invite is still New, never invited
  [L(612, { createdAt: '2026-11-15T15:00:00Z', deadlineDate: '2026-12-20' }), true],   // an open deadline review: the rule does not look at it
  [L(613, { createdAt: '2026-11-15T15:00:00Z', outcome: 'Newsletter' }), true],         // an Outcome: the rule does not look at it either
  [L(614, { createdAt: '2026-11-15T15:00:00Z', leadPlan: '   ' }), true],               // a blank cell is an empty cell (the rule's own reading)
];

test('on: GET /api/leads marks older: true on exactly the rows oldUntouched picks — the boundary days in Toronto time, invited leads, a saved plan, an unread cell, a blank or bad received day', async () => {
  const list = EDGE.map(([l]) => l);
  const on = (await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_OLDER_GROUP: 'on' }, { list })).body.leads;
  const off = (await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_OLDER_GROUP: null }, { list })).body.leads;
  for (const [l, want] of EDGE) {
    const r = on.find((x) => x.id === l.id);
    assert.ok(r, l.id + ' on the list');
    assert.equal(r.older === true, want, `${l.id} (${l.createdAt}) older`);
    // the very rule, with the very facts of the row
    assert.equal(r.older === true, R.oldUntouched({ phase: r.phase, createdDay: r.createdDay, cellEmpty: String(l.leadPlan).trim() === '' }), l.id + ' = oldUntouched');
    if (want) assert.equal(r.phase, 'new');
    assert.ok(!('older' in r) || r.older === true, 'the key is there only when true');
  }
  // apart from the key, every row is the same (the category, the sheets, Needs triage, the lane …)
  assert.deepEqual(on.map((r) => { const c = { ...r }; delete c.older; return c; }), off);
  assert.equal(R.TRIAGE_FROM_DAY, '2026-12-01');
});

test('on: listRow marks a row only with ctx.older; the mark is oldUntouched itself (one rule) — every row of the made-up board', () => {
  const today = '2026-12-07';
  for (const l of H.board()) for (const phase of ['new', 'invite', 'expired']) {
    const createdDay = String(l.createdAt).slice(0, 10);
    const a = R.listRow(l, R.parse(l.leadPlan), today, false, { phase, createdDay });
    const b = R.listRow(l, R.parse(l.leadPlan), today, false, { phase, createdDay, older: true });
    assert.ok(!('older' in a), 'without ctx.older: no key');
    const want = R.oldUntouched({ phase, createdDay, cellEmpty: String(l.leadPlan).trim() === '' });
    assert.equal(b.older === true, want, `${l.id} ${phase}`);
    const c = { ...b }; delete c.older;
    assert.deepEqual(c, a, 'nothing else changes');
  }
});

test('on: no Monday call is added — the same one board read per GET /api/leads, no query; the glance numbers are the same', async () => {
  for (const g of [null, 'on']) for (const cl of [null, 'on']) {
    let calls = 0;
    const onQuery = async () => { calls++; throw new Error('no Monday call may be made'); };
    const off = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_CLOSE: cl, LEADS_OLDER_GROUP: null }, { onQuery });
    const on = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_CLOSE: cl, LEADS_OLDER_GROUP: 'on' }, { onQuery });
    assert.equal(calls, 0);
    assert.equal(on.reads, off.reads);
    assert.equal(on.reads, 1);
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.glance, off.body.glance);
    assert.deepEqual(on.body.leads.filter((r) => r.older).map((r) => r.id).sort(), ['515', '517'], 'the board: old, never invited, empty cell');
  }
});

test('the API cache is not shared between the switch on and off', async () => {
  const portal = require('../src/services/consultantPortalService');
  const snap = require('../src/services/leadSnapshot');
  const LS = require('../src/services/leadStatusService');
  const keep = { leads: snap.leads, copyState: LS.copyState, activityFor: LS.activityFor, now: Date.now };
  snap.leads = async () => H.board();
  LS.copyState = () => ({ at: H.NOW, needsFull: false, capped: false });
  LS.activityFor = () => null;
  Date.now = () => H.NOW;
  try {
    portal.invalidateLeadsQueue();
    const a = await withEnv({ LEAD_QUALIFY: 'on', LEADS_OLDER_GROUP: null }, () => portal.getLeadsQueue());
    const b = await withEnv({ LEAD_QUALIFY: 'on', LEADS_OLDER_GROUP: 'on' }, () => portal.getLeadsQueue());
    const c = await withEnv({ LEAD_QUALIFY: 'on', LEADS_OLDER_GROUP: null }, () => portal.getLeadsQueue());
    assert.equal(a.filter((r) => r.older).length, 0);
    assert.equal(b.filter((r) => r.older).length, 2);
    assert.equal(c.filter((r) => r.older).length, 0);
    assert.ok(!('olderOn' in portal._leadsQueueCacheForTests()), 'off: the cache is shaped as before');
  } finally {
    snap.leads = keep.leads; LS.copyState = keep.copyState; LS.activityFor = keep.activityFor; Date.now = keep.now;
    if (typeof snap._reset === 'function') snap._reset();
    portal.invalidateLeadsQueue();
  }
});

// ══ The words ════════════════════════════════════════════════════════════════════════════════════════════════

test('words: the heading is exactly "Older, never invited"; the note names TRIAGE_FROM_DAY; plain words only; off they are nowhere on the page', () => {
  const W = LQL.LQL_OLDER_SAY;
  assert.equal(W.olderTitle, 'Older, never invited');
  assert.equal(W.olderNote, 'Received before 1 Dec 2026 and never invited. Shown apart so New shows recent leads. Nothing is changed on these leads.');
  const [y, m, d] = R.TRIAGE_FROM_DAY.split('-').map(Number);
  const inWords = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
  assert.ok(W.olderNote.startsWith('Received before ' + inWords + ' '), inWords);
  for (const w of Object.values(W)) assert.ok(!/["<>\\`]|\$\{/.test(w), 'plain words: ' + w);
  assert.deepEqual(Object.keys(W).filter((k) => k in LQL.LQL_SAY), [], 'never a key of the words the page has with it off');
  const off = pageOf(envOf('on', 'on', 'on', null));
  for (const w of Object.values(W)) assert.ok(!off.includes(w), 'off: not on the page');
  assert.ok(!off.includes('lqlOlder'), 'off: no older function on the page');
  const on = pageOf(envOf('on', 'on', 'on', 'on'));
  assert.ok(on.includes('"olderTitle":"Older, never invited"') && on.includes('"older":"' + W.olderNote + '"') && on.includes('"older":"grey"'));
});

test('page-script rules: the older functions carry no backtick, dollar-brace or backslash; each parses alone; the page scripts parse; nothing on the page writes or fetches', () => {
  for (const f of LQL.LQL_OLDER_FUNCTIONS) {
    const src = f.toString();
    assert.ok(!/[`\\]/.test(src) && !src.includes('${'), f.name);
    assert.doesNotThrow(() => new vm.Script('(' + src + ')'), f.name);
    assert.ok(!/fetch|setItem|XMLHttpRequest|sendBeacon/.test(src), f.name + ': reads and draws only');
  }
  assert.deepEqual(Object.keys(LQL.OLDER).sort(), LQL.LQL_OLDER_FUNCTIONS.map((f) => f.name).sort());
  for (const g of [null, 'on']) for (const cl of [null, 'on']) {
    const html = pageOf(envOf('on', g, cl, 'on'));
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
    assert.equal(html.split('lqlOlderInstall();').length, 2, 'installed once');
  }
});

// ══ The page, on the fake DOM ════════════════════════════════════════════════════════════════════════════════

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
const FOCUS = { el: null };
El.prototype.focus = function focus() { FOCUS.el = this; };
El.prototype.click = function click() { if (typeof this.onclick === 'function') this.onclick({ type: 'click', target: this }); };
El.prototype.scrollIntoView = function scrollIntoView() {};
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
function words(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/** The Leads page with LEAD_QUALIFY=on (and the older group on or off), its own scripts running on the fake DOM. */
async function leadsPage({ older = true, glance = false, close = false, session = {}, list = null } = {}) {
  const env = envOf('on', glance ? 'on' : null, close ? 'on' : null, older ? 'on' : null);
  const html = pageOf(env);
  const body = (await H.apiLeads(env, list ? { list } : {})).body;
  const dom = parseHtml(html);
  const doc = dom.document;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => FOCUS.el });
  FOCUS.el = null;
  doc.addEventListener = () => {};
  const ss = store(session), ls = store({});
  const fetches = [];
  const sb = { document: doc, sessionStorage: ss, localStorage: ls, console, location: { href: '' }, innerWidth: 1200, innerHeight: 800,
    addEventListener() {}, setTimeout, clearTimeout, TDOT_DEL_SVG: '<svg/>', matchMedia: () => ({ matches: false }),
    getKey: () => 'k', fetch: (url, o) => { fetches.push({ url, body: o && o.body ? JSON.parse(o.body) : null }); return new Promise(() => {}); },
    tdotOpenDeleteModal: () => {} };
  sb.window = sb;
  vm.createContext(sb);
  const js = scriptsOf(html);
  const main = js[0];
  const a = main.indexOf("var SHOWN=[], SHOWN_TAB='';"), b = main.indexOf('function load(){');
  assert.ok(a > 0 && b > a, 'the rows piece');
  vm.runInContext('var ALLROWS=[];\n' + ['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill'].map((n) => pickFn(main, n)).join('\n') + '\n' + main.slice(a, b), sb);
  vm.runInContext(pickFn(main, 'exportMsg') + '\n' + pickFn(main, 'exportLeads'), sb);
  vm.runInContext("lqlToday = function () { return '2026-12-07'; };", sb);
  for (const s of js.slice(1)) vm.runInContext(s, sb);
  const rows = body.leads;
  sb.ALLROWS = rows; vm.runInContext('ALLROWS = this.ALLROWS;', sb); sb.LeadsTable.setRows(rows);
  if (glance && sb.LeadsGlance) sb.LeadsGlance.setData(body.glance);
  const $ = (id) => doc.getElementById(id);
  const tabs = () => $('q-cat').querySelectorAll('button[data-quick]');
  const tab = (id) => tabs().find((x) => x.getAttribute('data-quick') === id);
  const heads = () => $('qbody').querySelectorAll('tr.lql-grp');
  const head = (k) => heads().find((x) => x.getAttribute('data-gk') === k);
  const state = () => Object.fromEntries(heads().map((h) => [h.getAttribute('data-gk'), h.classList.contains('open') ? 'open' : h.classList.contains('zero') ? 'zero' : 'shut']));
  const drawn = () => { const out = {}; let cur = null; for (const tr of $('qbody').querySelectorAll('tr')) { if (tr.classList.contains('lql-grp')) { cur = tr.getAttribute('data-gk'); out[cur] = []; } else if (tr.classList.contains('row')) out[cur].push(tr.getAttribute('data-id')); } return out; };
  const strip = () => $('q-stage').querySelectorAll('button');
  const st = () => sb.LeadsTable.state();
  const apply = () => sb.LeadsTable.apply('filter');
  const SHOWN = () => JSON.parse(vm.runInContext('JSON.stringify(SHOWN.map(function (r) { return String(r.id); }))', sb));
  const SHOWN_TAB = () => vm.runInContext('SHOWN_TAB', sb);
  const cards = () => Object.fromEntries(tabs().map((t) => [t.getAttribute('data-quick'), t.querySelector('.lt-tab-n').textContent]));
  return { html, sb, $, ss, body, rows, tabs, tab, heads, head, state, drawn, strip, st, apply, SHOWN, SHOWN_TAB, cards, fetches };
}
const OLD = ['515', '517'];
const sameSet = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());

test('on, All: "Older, never invited" sits directly after New, closed; New opens as before with the recent leads only; the heading has the count and the muted note', async () => {
  const p = await leadsPage();
  const keys = p.heads().map((h) => h.getAttribute('data-gk'));
  assert.equal(keys.indexOf('older'), keys.indexOf('new') + 1, 'directly after New: ' + keys.join(','));
  assert.equal(p.state().older, 'shut');
  assert.equal(p.state().new, 'open');
  const h = p.head('older');
  assert.match(words(h), /^Older, never invited · 2 /);
  assert.equal(words(h.querySelector('.lql-grp-h')), LQL.LQL_OLDER_SAY.olderNote);
  assert.equal(h.querySelector('.lql-grp-b').getAttribute('aria-label'), 'Older, never invited, 2 leads, closed — press to open');
  assert.ok(h.classList.contains('tone-grey'));
  assert.equal(h.querySelector('.lql-grp-x').getAttribute('aria-label'), 'Export Older, never invited, 2 leads');
  // New: every New lead but the two
  const off = await leadsPage({ older: false });
  const newOff = off.drawn().new;
  sameSet(p.drawn().new, newOff.filter((id) => !OLD.includes(id)));
  assert.deepEqual(p.drawn().older, [], 'closed: no lead rows drawn');
  // opening it shows the two, in the list's order; kept for the tab like any group
  h.onclick({ target: h });
  assert.equal(p.state().older, 'open');
  assert.deepEqual(p.drawn().older, newOff.filter((id) => OLD.includes(id)));
  assert.deepEqual(JSON.parse(p.ss.m.tdot_list_leads_groups).all, { older: true });
  const q = await leadsPage({ session: { tdot_list_leads_groups: p.ss.m.tdot_list_leads_groups } });
  assert.equal(q.state().older, 'open', 'remembered');
});

test('on: the cards, the tab numbers, the Due today number and the categories are the same as off; the card Export still sends every lead, the older ones too', async () => {
  for (const close of [false, true]) for (const glance of [false, true]) {
    const on = await leadsPage({ close, glance }), off = await leadsPage({ older: false, close, glance });
    assert.deepEqual(on.cards(), off.cards(), 'card and tab numbers');
    assert.equal(on.$('due-n').textContent, off.$('due-n').textContent);
    for (const t of on.tabs().map((x) => x.getAttribute('data-quick'))) {
      on.tab(t).click(); off.tab(t).click();
      sameSet(on.SHOWN(), off.SHOWN());
      assert.equal(on.SHOWN_TAB(), off.SHOWN_TAB());
    }
    if (glance) assert.equal(on.$('lg-strip').innerHTML, off.$('lg-strip').innerHTML, 'the at-a-glance boxes');
  }
});

test('on: closed by default on every tab — Not classified yet, a card where groups start open, a Stage filter, a glance box; a search that finds only older leads opens it', async () => {
  const p = await leadsPage({ glance: true });
  const homes = Object.fromEntries(p.rows.map((r) => [r.id, r.home]));
  for (const t of p.tabs().map((x) => x.getAttribute('data-quick'))) {
    p.tab(t).click();
    const st = p.state();
    if (st.older) assert.equal(st.older, 'shut', 'tab ' + t);
  }
  // 517 has an open deadline review: its home is Urgent + unclear, where every group with leads starts open
  assert.equal(homes['517'], 'urgent-unclear');
  p.tab('urgent-unclear').click();
  assert.equal(p.state().older, 'shut');
  assert.ok(Object.entries(p.state()).filter(([k, v]) => k !== 'older' && v !== 'zero').every(([, v]) => v === 'open'), 'the others open as before');
  assert.equal(homes['515'], 'none');
  p.tab('none').click();
  assert.equal(p.state().older, 'shut');
  // a search that matches only an older lead (review fix): New has no match, so the older group opens like any group and
  // the lead is on screen; no greyed "New · 0" heading above it
  p.tab('').click();
  p.$('q-search').value = 'Person 515'; p.st().q = 'Person 515'; p.apply();
  assert.equal(p.state().older, 'open');
  assert.deepEqual(p.drawn().older, ['515'], 'the lead row is drawn');
  assert.equal(p.head('new'), undefined, 'no empty New heading');
  assert.match(words(p.head('older')), /· 1 /);
  assert.deepEqual(p.SHOWN(), ['515'], 'Export still sends the match');
  // closed by the person under this search: stays closed for it
  p.head('older').onclick({ target: p.head('older') });
  assert.equal(p.state().older, 'shut');
  p.sb.LeadsTable.clearFilters();
  assert.equal(p.state().older, 'shut', 'no search: closed again');
  // the Stage filter New (what a glance box sets): New open, the older group closed, nothing hidden
  p.st().sel.phase = ['new']; p.apply();
  assert.equal(p.state().new, 'open');
  assert.equal(p.state().older, 'shut');
  assert.ok(OLD.every((id) => p.SHOWN().includes(id)));
  p.sb.LeadsTable.clearFilters();
  // glance box B (urgent, no invite yet: Stage New) — 517 is urgent and old
  p.$('lg-strip').querySelectorAll('button[data-lg]').find((b) => b.getAttribute('data-lg') === 'B').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(p.st().sel.phase)), ['new']);
  assert.equal(p.state().older, 'shut');
  assert.ok(p.SHOWN().includes('517'));
  assert.match(words(p.head('older')), /· 1 /);
});

test('on: the stage buttons — no new button; New\'s number is the whole New stage; "New" goes to New; "All stages" opens the older group too', async () => {
  const p = await leadsPage();
  const off = await leadsPage({ older: false });
  const label = (b) => words(b);
  assert.deepEqual(p.strip().map(label), off.strip().map(label));
  assert.ok(!p.strip().some((b) => b.getAttribute('data-go') === 'older'));
  p.strip().find((b) => b.getAttribute('data-go') === 'new').onclick();
  assert.equal(p.state().new, 'open');
  assert.equal(p.state().older, 'shut');
  p.strip().find((b) => b.getAttribute('data-all') === '1').onclick();
  assert.equal(p.state().older, 'open');
  // New with only older leads on view (a search for one of them): the New button goes to the older group and opens it
  const q = await leadsPage();
  q.$('q-search').value = 'Person 515'; q.st().q = 'Person 515'; q.apply();
  const nb = q.strip().find((b) => b.getAttribute('data-go') === 'new');
  assert.equal(words(nb), 'New 1');
  assert.ok(!nb.hasAttribute('disabled'));
  nb.onclick();
  assert.equal(q.state().older, 'open');
});

test('on, every New lead older with no search (review fix): no "New · 0" heading; the older group closed in New\'s place; the New button counts them and opens it', async () => {
  // the board with every recent New lead taken out: New's leads are only the two older ones
  const base = await leadsPage({ older: false });
  const recentNew = base.rows.filter((r) => String(r.phase) === 'new' && !OLD.includes(String(r.id))).map((r) => String(r.id));
  assert.ok(recentNew.length > 0);
  const list = H.board().filter((l) => !recentNew.includes(String(l.id)));
  const p = await leadsPage({ list }), off = await leadsPage({ older: false, list });
  assert.equal(p.head('new'), undefined, 'no empty New heading');
  const keys = p.heads().map((h) => h.getAttribute('data-gk')), offKeys = off.heads().map((h) => h.getAttribute('data-gk'));
  assert.deepEqual(keys, offKeys.map((k) => (k === 'new' ? 'older' : k)), 'the older group where New was');
  assert.equal(p.state().older, 'shut');
  assert.deepEqual(p.strip().map(words), off.strip().map(words), 'the stage buttons as off (New 2)');
  const nb = p.strip().find((b) => b.getAttribute('data-go') === 'new');
  assert.equal(words(nb), 'New 2');
  nb.onclick();
  assert.equal(p.state().older, 'open');
  assert.deepEqual(p.cards(), off.cards());
});

test('on: the heading\'s own Export sends that group only, named after the category and the group; the page Export sends every group', async () => {
  const p = await leadsPage();
  const x = p.head('older').querySelector('.lql-grp-x');
  x.onclick({ stopPropagation() {} });
  const last = p.fetches[p.fetches.length - 1];
  assert.equal(last.url, '/api/leads/export');
  assert.deepEqual(last.body.ids, p.drawn().older.length ? p.drawn().older : p.rows.filter((r) => r.older).map((r) => String(r.id)));
  sameSet(last.body.ids, OLD);
  assert.equal(last.body.tab, 'All - Older, never invited');
  assert.equal(p.state().older, 'shut', 'Export never opens or closes it');
  // the page Export: every lead of the category (all groups) — the older two included
  assert.ok(OLD.every((id) => p.SHOWN().includes(id)));
  assert.equal(p.SHOWN_TAB(), 'All');
});

test('on, no older lead on the list: the page draws exactly as off (no older heading)', async () => {
  const list = H.board().filter((l) => !['515', '517'].includes(l.id));
  const on = await leadsPage({ list }), off = await leadsPage({ older: false, list });
  assert.equal(on.$('qbody').innerHTML, off.$('qbody').innerHTML);
  assert.equal(on.$('q-stage').innerHTML, off.$('q-stage').innerHTML);
});

test('the older functions, run alone: split, default open, open map, strip, go', () => {
  const O = LQL.OLDER, say = { ...LQL.LQL_SAY, ...LQL.LQL_OLDER_SAY };
  const rows = [{ id: 1, phase: 'new' }, { id: 2, phase: 'new', older: true }, { id: 3, phase: 'invite' }, { id: 4, phase: 'new', older: true }];
  const label = (k) => ({ new: 'New', invite: 'Invite sent' }[k] || k);
  const g = O.lqlOlderGroups(LQL.lqlGroups, rows, ['new', 'invite'], label, say);
  assert.deepEqual(g.map((x) => [x.key, x.title, x.rows.map((r) => r.id)]), [['new', 'New', [1]], ['older', 'Older, never invited', [2, 4]], ['invite', 'Invite sent', [3]]]);
  // nothing older: the very same groups
  const plain = LQL.lqlGroups(rows.filter((r) => !r.older), ['new', 'invite'], label, say);
  assert.deepEqual(O.lqlOlderSplit(plain, say), plain);
  // default open: never the older group; New empty on All → the next stage, not the older group
  const g2 = O.lqlOlderGroups(LQL.lqlGroups, rows.filter((r) => r.id !== 1), ['new', 'invite'], label, say);
  assert.deepEqual(g2.map((x) => x.key), ['older', 'invite'], 'New with no row of its own: no New group');
  assert.deepEqual(O.lqlOlderDefaultOpen(LQL.lqlDefaultOpen, '', g2), ['invite']);
  assert.deepEqual(O.lqlOlderDefaultOpen(LQL.lqlDefaultOpen, 'urgent-unclear', g), ['new', 'invite']);
  const om = (tab, gs, o) => O.lqlOlderOpenMap(LQL.lqlOpenMap, tab, gs, o);
  assert.equal(om('urgent-unclear', g, {}).older, false);
  assert.equal(om('', g, { filtered: true, temp: {} }).older, false, 'under a filter too, while New has a match');
  assert.equal(om('', g2, { filtered: true, temp: {} }).older, true, 'under a filter that leaves New empty: opens like any group');
  assert.equal(om('', g2, { filtered: true, temp: { older: false } }).older, false, '…unless closed under this search');
  assert.equal(om('', g2, {}).older, false, 'no filter: closed even with New empty');
  assert.equal(om('', g, { filtered: true, temp: { older: true } }).older, true, 'opened under this search');
  assert.equal(om('', g, { kept: { older: true } }).older, true, 'kept open');
  assert.equal(om('', g, { kept: { older: false } }).older, false);
  // strip: the base gets New with every New row, no older group
  let seen = null;
  O.lqlOlderStrip((gs) => { seen = gs; return ''; }, g, 4, {}, false, say);
  assert.deepEqual(seen.map((x) => [x.key, x.rows.map((r) => r.id)]), [['new', [1, 2, 4]], ['invite', [3]]]);
  O.lqlOlderStrip((gs) => { seen = gs; return ''; }, g2, 3, {}, false, say);
  assert.deepEqual(seen.map((x) => [x.key, x.title, x.rows.map((r) => r.id)]), [['new', 'New', [2, 4]], ['invite', 'Invite sent', [3]]], 'New still a button when its heading is left out');
});

// ══ Engine Controls ══════════════════════════════════════════════════════════════════════════════════════════

test('Engine Controls: one plain line while the older group is on (LEAD_QUALIFY=on); none otherwise', () => {
  const line = require('../src/routes/adminEngines')._leadsOlderParts.OLDER_LINE;
  assert.ok(!/[`\\]/.test(line));
  assert.match(line, /id="leads-older-line"/);
  assert.match(line, /Older, never invited: switched on \(LEADS_OLDER_GROUP\)\. .*Nothing is changed on these leads\.<\/div>$/);
  for (const g of [null, 'on']) for (const cl of [null, 'on']) {
    const on = enginesOf(envOf('on', g, cl, 'on')), off = enginesOf(envOf('on', g, cl, null));
    assert.equal(on.split(line).length, 2, 'once');
    assert.equal(on.replace(line, ''), off, 'the only change');
    assert.ok(on.indexOf('id="lead-plan-line"') < on.indexOf('id="leads-older-line"'), 'right after the Lead plan line');
  }
  for (const lq of [null, 'off', 'panel']) assert.ok(!enginesOf(envOf(lq, null, null, 'on')).includes('leads-older-line'), String(lq));
});
