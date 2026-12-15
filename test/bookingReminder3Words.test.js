'use strict';

// The 3rd booking reminder — the words (Round 2 Part B step 9b, PB4-Q7 = B, 2026-12-09): the "3rd reminder" stage tab,
// its hint and colour, the Expired hint, box C's line, the lead page's reminder sentence, the weekly email's footnote and
// the Engine Controls line. All only while the 3rd reminder is live (BOOKING_REMINDER_3=on, a start day, and its text
// approved — it IS approved since 2026-12-16; the "live" tests still stub it true through BR.io, as the spec says, and
// the gate tests stub it false). With the switch unset / off or no valid start day (production today), or in a version
// whose text is not approved, every page, script and email is byte for byte what it was.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { El, parseHtml } = require('./helpers/fakeDom');
const H = require('./helpers/leadListBoard');
const BR = require('../src/services/bookingRemindersService');
const LF = require('../src/routes/leadsTableFilters');
const GU = require('../src/routes/leadsGlanceUi');
const RE = require('../src/services/reportEmailService');
const TT = require('../src/utils/torontoTime');

const withEnv = H.withEnv;
const FROM = '2026-12-15';
const R3_ON = { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: FROM };
// Not live with NOTHING stubbed (the text is approved): the switch unset / off / not "on", or no valid start day.
// OFFS[0] is production today. These are the production-safety proofs.
const OFFS = [
  { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null },
  { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: FROM },           // a start day alone switches nothing on
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: null },           // on, no start day
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-02-30' },   // on, not a day
  { BOOKING_REMINDER_3: 'off', BOOKING_REMINDER_3_FROM: FROM },
  { BOOKING_REMINDER_3: 'maybe', BOOKING_REMINDER_3_FROM: FROM },
];
// The switch on + a real start day: changes nothing ONLY in a version whose text is not approved (stubbed false).
const GATED = [
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2027-03-01' },   // a future day
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-01-01' },   // a past day
];
function approval(value, fn) {
  const keep = BR.io.r3TextApproved;
  BR.io.r3TextApproved = () => value;
  let out;
  try { out = fn(); } catch (e) { BR.io.r3TextApproved = keep; throw e; }
  if (out && typeof out.then === 'function') return out.finally(() => { BR.io.r3TextApproved = keep; });
  BR.io.r3TextApproved = keep; return out;
}
const approved = (fn) => approval(true, fn);
/** The gate: a version whose 3rd reminder text is NOT approved. */
const notApproved = (fn) => approval(false, fn);
const live = (env, fn) => approved(() => withEnv({ ...R3_ON, ...env }, fn));

const L = () => require('../src/routes/adminLeads');
const C = () => require('../src/routes/adminConsultation');
const E = () => require('../src/routes/adminEngines');
const leadsHtml = (env) => withEnv({ LEAD_CLOSE: null, LEAD_SHEET_OWNERS: null, ...env }, () => L().buildLeadsQueueHTML());

// ── The fake DOM learns what the page uses (as test/leadsSheetsUi.test.js) ──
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
El.prototype.focus = El.prototype.focus || function focus() {};
El.prototype.getBoundingClientRect = El.prototype.getBoundingClientRect || function () { return { left: 0, right: 100, top: 0, bottom: 20 }; };
El.prototype.isConnected = true;
function store() { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } }; }
const scriptsOf = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
function pickFn(js, name) {
  const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name);
  let depth = 0, j = js.indexOf('{', i);
  for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; }
  return js.slice(i, j + 1);
}
/** The Leads page as served, its scripts run on the fake DOM with the made-up board's rows (one moved to reminder 3). */
async function leadsPage(env) {
  const html = leadsHtml(env);
  const api = await H.apiLeads(env);
  const rows = api.body.leads.map((r) => ({ ...r }));
  const r3row = rows.find((r) => r.phase === 'reminder1' || r.phase === 'invite');
  r3row.phase = 'reminder3'; r3row.status = { key: 'reminder3', label: '3rd reminder sent', at: H.NOW - 3600e3, tone: 'amber' };
  const dom = parseHtml(html);
  const doc = dom.document;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => null });
  const sb = { document: doc, sessionStorage: store(), localStorage: store(), console, location: { href: '' }, innerWidth: 1200, innerHeight: 800, addEventListener() {}, TDOT_DEL_SVG: '<svg/>' };
  sb.window = sb;
  vm.createContext(sb);
  const js = scriptsOf(html);
  const main = js[0];
  const a = main.indexOf("var SHOWN=[], SHOWN_TAB='';"), b = main.indexOf('function load(){');
  vm.runInContext('var ALLROWS=[];\n' + ['escHtml', 'qpill', 'statusPill', 'createdOf', 'stDay', 'statusCell', 'invitePill'].map((n) => pickFn(main, n)).join('\n') + '\n' + main.slice(a, b), sb);
  vm.runInContext("var lqlToday = function () { return '2026-12-07'; };", sb);
  for (const s of js.slice(1)) vm.runInContext(s, sb);
  sb.ALLROWS = rows; vm.runInContext('ALLROWS = this.ALLROWS;', sb); sb.LeadsTable.setRows(rows);
  const tab = (v) => doc.getElementById('q-phase').querySelectorAll('button[data-quick]').find((x) => x.getAttribute('data-quick') === v);
  return { html, sb, doc, tab, rows, r3row };
}

// ══ Off: byte for byte ═════════════════════════════════════════════════════════════════════════════════════════════

test('the day words: one helper, a Toronto day never moved to the day before', () => {
  assert.equal(TT.dayWords('2026-12-15', true), 'Dec 15, 2026');
  assert.equal(TT.dayWords('2026-12-15'), 'Dec 15');
  assert.equal(TT.dayWords('2027-01-01', true), 'Jan 1, 2027');
  assert.equal(TT.dayWords('2026-02-30', true), '');
  assert.equal(TT.dayWords('', true), '');
  approved(() => withEnv(R3_ON, () => { assert.equal(BR.r3StartWords(true), 'Dec 15, 2026'); assert.equal(BR.r3StartWords(false), 'Dec 15'); }));
  notApproved(() => withEnv(R3_ON, () => assert.equal(BR.r3StartWords(true), '', 'not approved: no words')));
  withEnv(R3_ON, () => assert.equal(BR.r3StartWords(true), 'Dec 15, 2026', 'nothing stubbed: the text is approved'));
  for (const env of OFFS) withEnv(env, () => assert.equal(BR.r3StartWords(true), '', JSON.stringify(env)));
});

test('switch unset / off / no valid start day (nothing stubbed), or the text not approved (stubbed): the Leads page, the lead page, the consultation page and the list / strip scripts are byte for byte the same', () => {
  const build = () => {
    const out = {};
    for (const lq of [null, 'panel', 'on']) for (const g of [null, 'on']) {
      out[`leads ${lq} ${g}`] = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: g });
      out[`lead ${lq} ${g}`] = withEnv({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: null }, () => L().buildLeadDetailHTML('501'));
      out[`consult ${lq} ${g}`] = withEnv({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: null }, () => C().buildDetailHTML('12345', {}));
    }
    return out;
  };
  const base = withEnv(OFFS[0], build);
  for (const env of OFFS.slice(1)) {
    const got = withEnv(env, build);
    for (const k of Object.keys(base)) assert.equal(got[k], base[k], `${k} under ${JSON.stringify(env)}`);
  }
  // The gate: on + a real start day in a version whose text is not approved.
  for (const env of GATED) {
    const got = notApproved(() => withEnv(env, build));
    for (const k of Object.keys(base)) assert.equal(got[k], base[k], `not approved: ${k} under ${JSON.stringify(env)}`);
  }
  // The scripts take the words only when the page passes them (never with r3 off).
  for (const o of [{}, { glance: true }, { lq: true }, { lq: true, glance: true, close: true }]) {
    assert.equal(LF.leadsTableScript({ ...o, r3: '' }), LF.leadsTableScript(o));
  }
  for (const o of [{}, { lq: true }, { lq: true, close: true }]) assert.equal(GU.leadsGlanceScript({ ...o, r3: '' }), GU.leadsGlanceScript(o));
  assert.ok(!base['leads null null'].includes('reminder3'));
});

test('Engine Controls: switch off = the page as before; on = the page plus ONE line (no day; the text not approved, stubbed; or the "on" line)', () => {
  const page = (env) => withEnv({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: null, LEAD_CLOSE: null, ...env }, () => E().buildEnginesHTML());
  const off = page(OFFS[0]);
  assert.equal(page({ BOOKING_REMINDER_3: 'off', BOOKING_REMINDER_3_FROM: FROM }), off);
  assert.equal(page({ BOOKING_REMINDER_3: 'maybe', BOOKING_REMINDER_3_FROM: FROM }), off);
  const { R3_WORDS, R3_LINE_START } = E()._r3Parts;
  const lineOf = (w) => R3_LINE_START + w + '</div>';
  assert.equal(page({ BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: FROM }), off);
  assert.ok(!off.includes('booking-reminder-3-line'));
  const gated = notApproved(() => page(R3_ON));
  assert.equal(gated.replace(lineOf(R3_WORDS.notApproved), ''), off);
  assert.equal(gated.split('booking-reminder-3-line').length, 2);
  // Nothing stubbed (the text is approved): the "on" line and nothing else. A far start day: no early-day warning.
  const real = page({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2099-01-01', BOOKING_REMINDERS: null });
  assert.equal(real.replace(lineOf(R3_WORDS.on('Jan 1, 2099')), ''), off);
  assert.equal(real.split('booking-reminder-3-line').length, 2);
  assert.ok(!real.includes(R3_WORDS.notApproved));
  assert.equal(page({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: 'soon' }).replace(lineOf(R3_WORDS.noDay), ''), off);
});

test('the weekly email footnote: built from parts — off/off is the old sentence; the 3rd reminder and closing each add their words', () => {
  const MON_8 = Date.parse('2026-12-07T13:00:00Z');
  const inv = MON_8 - 12 * 864e5;
  const board = [{ id: '1', fullName: 'Made Up 1', createdAt: '2026-11-10T15:00:00Z', bookingStatus: 'Not Yet', sourceChannel: 'Phone', bookingInvite: 'Sent', inviteSentAt: new Date(inv).toISOString(), email: 'm1@example.test' }];
  const act = { invites: [inv], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null };
  const deps = { checkFacts: null, notesState: () => ({ at: MON_8 - 60e3, needsFull: false, capped: false }), activityFor: () => act, isLeadRow: () => true };
  const F0 = withEnv(OFFS[0], () => RE.figures(board, MON_8, deps));
  for (const env of OFFS.slice(1)) assert.deepEqual(withEnv(env, () => RE.figures(board, MON_8, deps)), F0, JSON.stringify(env));
  for (const env of GATED) assert.deepEqual(notApproved(() => withEnv(env, () => RE.figures(board, MON_8, deps))), F0, 'not approved: ' + JSON.stringify(env));
  assert.ok(!('r3From' in F0));
  const F1 = approved(() => withEnv(R3_ON, () => RE.figures(board, MON_8, deps)));
  assert.deepEqual(withEnv(R3_ON, () => RE.figures(board, MON_8, deps)), F1, 'nothing stubbed: the same figures (the text is approved)');
  assert.equal(F1.r3From, 'Dec 15, 2026');
  const { r3From, ...rest } = F1; void r3From;
  assert.deepEqual(rest, F0, 'only the start day is added');
  const foot = (F) => RE.buildEmail(F, { asOf: MON_8 }).text.split('\n').find((x) => x.includes('Invites expired: the Leads list'));
  const start = 'Invites expired: the Leads list’s Expired tab (no booking 7 days after the invite';
  const r3w = ', or 9 days for invites first sent on or after Dec 15, 2026, which get a 3rd reminder';
  const cw = ' or were closed in the Lead plan';
  const want = (r3, cl) => start + (r3 ? r3w : '') + ') minus the records that have an outcome' + (cl ? cw : '') + '. One person can have more than one record.';
  for (const [r3, cl] of [[false, false], [true, false], [false, true], [true, true]]) {
    const F = { ...F0, ...(r3 ? { r3From: 'Dec 15, 2026' } : {}), ...(cl ? { expiredClosedOut: true } : {}) };
    assert.ok(foot(F).endsWith(want(r3, cl)), `${r3} / ${cl}: ${foot(F)}`);
  }
  assert.ok(foot(F0).endsWith('Invites expired: the Leads list’s Expired tab (no booking 7 days after the invite) minus the records that have an outcome. One person can have more than one record.'), 'the old sentence exactly');
  for (const env of OFFS.slice(1)) assert.equal(RE.buildEmail(F0, { asOf: MON_8 }).html, withEnv(env, () => RE.buildEmail(RE.figures(board, MON_8, deps), { asOf: MON_8 }).html), JSON.stringify(env));
  assert.equal(RE.buildEmail(F0, { asOf: MON_8 }).html, notApproved(() => withEnv(GATED[0], () => RE.buildEmail(RE.figures(board, MON_8, deps), { asOf: MON_8 }).html)));
});

// Before 2026-12-16 "on" + a past or future start day changed no page, ONLY because the text was not approved (now the
// GATED cases above, with the approval stubbed false). With the text approved they show the live words.
test('nothing stubbed — the switch on + a start day (past or future): the pages are the live pages, word for word those built with the approval stubbed true', () => {
  for (const [from, words, short] of [['2027-03-01', 'Mar 1, 2027', 'Mar 1'], ['2026-01-01', 'Jan 1, 2026', 'Jan 1'], [FROM, 'Dec 15, 2026', 'Dec 15']]) {
    const env = { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: from };
    withEnv(env, () => { assert.equal(BR.r3Live(), true, from); assert.equal(BR.r3StartWords(true), words); assert.equal(BR.r3StartWords(false), short); });
    for (const lq of [null, 'panel', 'on']) for (const g of [null, 'on']) {
      const sw = { LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: null };
      const leads = leadsHtml({ ...sw, ...env });
      assert.equal(leads, approved(() => leadsHtml({ ...sw, ...env })), `leads ${from} ${lq} ${g}`);
      assert.notEqual(leads, leadsHtml({ ...sw, ...OFFS[0] }));
      assert.ok(leads.includes('reminder3') && leads.includes(words), `leads ${from} ${lq} ${g}: the 3rd reminder and its start day`);
      assert.ok(!leadsHtml({ ...sw, ...OFFS[0] }).includes(words));
      const lead = withEnv({ ...sw, ...env }, () => L().buildLeadDetailHTML('501'));
      const off = withEnv({ ...sw, ...OFFS[0] }, () => L().buildLeadDetailHTML('501'));
      assert.equal(lead.replace(', and a last one after 7 days for invites first sent on or after ' + words, ''), off, `lead ${from} ${lq} ${g}: one clause added, nothing else`);
      assert.notEqual(lead, off);
      // the consultation page never names the reminders
      assert.equal(withEnv({ ...sw, ...env }, () => C().buildDetailHTML('12345', {})), withEnv({ ...sw, ...OFFS[0] }, () => C().buildDetailHTML('12345', {})));
    }
  }
});

// ══ On (the approval stubbed through BR.io) ═══════════════════════════════════════════════════════════════════════

test('the list: the "3rd reminder" stage tab after "2nd reminder", its hint and amber colour, the Expired hint with the start day, "3rd reminder sent" in Current status', async () => {
  // The page WITHOUT the Lead plan: the stages are its tab row. (With the Lead plan on, since 2026-12-10, the tab row is
  // the categories and the stage is a filter and a group — the 3rd reminder is then never a tab: below, and
  // test/leadsListPlan.test.js "regression: with the 3rd reminder live and the Lead plan on…". On the page it is a GROUP
  // between "2nd reminder" and "Expired", amber, with this hint: test/leadsTabsUi.test.js "a stage the page does not know…".)
  for (const lq of [null]) for (const g of [null, 'on']) {
    const env = { LEAD_QUALIFY: lq, LEADS_GLANCE: g };
    const p = await live(env, () => leadsPage(env));
    assert.ok(p.html.includes('#q-phase .lt-tab[data-quick="reminder3"] { --tn-bg:var(--st-amber-bg); --tn-fg:var(--st-amber-fg); --tn-solid:var(--st-amber-solid); }'), 'amber');
    const order = p.doc.getElementById('q-phase').querySelectorAll('button[data-quick]').map((x) => x.getAttribute('data-quick'));
    assert.deepEqual(order.filter(Boolean), ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'], `${lq} / ${g}`);
    const t3 = p.tab('reminder3');
    assert.match(t3.textContent, /3rd reminder/);
    assert.equal(t3.getAttribute('title'), 'The third reminder went out (7 days after the invite)');
    assert.equal(p.tab('expired').getAttribute('title'), 'No booking 7 days after the first invite (9 days for invites first sent on or after Dec 15, 2026)');
    assert.equal(Number(t3.querySelector('.lt-tab-n').textContent), 1, 'the row on reminder 3 is counted');
    assert.equal(p.sb.LeadsTable.label('status', 'reminder3'), '3rd reminder sent');
    assert.equal(p.sb.LeadsTable.label('status', 'reminder2'), '2nd reminder sent');
    assert.equal(p.sb.LeadsTable.label('phase', 'reminder1'), '1st reminder');
  }
  // With the Lead plan on: a stage between 2nd reminder and Expired with the same words, an ordinary filter — and no
  // "reminder3" among the category tabs (the options are not wrapped by leadsR3Opts; the spec still is).
  for (const g of [false, true]) for (const close of [false, true]) {
    const core = LF.leadsTableCore({ lq: true, glance: g, close, words: LF.LEADS_PLAN_WORDS, r3: { from: 'Dec 15, 2026' } });
    assert.deepEqual(core.FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'], `${g} / ${close}`);
    assert.equal(core.FACETS.phase.quick, false);
    assert.deepEqual([core.labelOf('phase', 'reminder3'), core.labelOf('status', 'reminder3'), core.labelOf('status', 'reminder2'), core.labelOf('phase', 'reminder1')],
      ['3rd reminder', '3rd reminder sent', '2nd reminder sent', '1st reminder']);
    assert.ok(core.FACETS.home.quick === true && !core.FACETS.home.order.includes('reminder3'));
    const src = LF.leadsTableScript({ lq: true, glance: g, close, r3: 'Dec 15, 2026' });
    new vm.Script(src);
    assert.ok(src.includes('function leadsTableR3Spec(ctx)') && !src.includes('function leadsTableR3Opts(ctx)'));
  }
  // the pure core with r3
  const LT = LF.leadsTableCore({ r3: { from: 'Dec 15, 2026' } });
  assert.deepEqual(LT.FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired']);
  assert.deepEqual(LT.CST_ORDER.slice(5, 8), ['reminder2', 'reminder3', 'remark']);
  assert.deepEqual(LF.leadsTableCore({}).FACETS.phase.order, ['new', 'invite', 'reminder1', 'reminder2', 'expired']);
});

test('box C\'s line: ONE literal replaced with the start day; off = the script as before', () => {
  assert.equal(GU.leadsGlanceCore.toString().split(GU.EXPIRED_LINE_LIVE).length, 2, 'the literal occurs exactly once in the core');
  for (const o of [{}, { lq: true }, { lq: true, close: true }]) {
    const on = GU.leadsGlanceScript({ ...o, r3: 'Dec 15' });
    assert.equal(on, GU.leadsGlanceScript(o).replace(GU.EXPIRED_LINE_LIVE, GU.expiredLineR3('Dec 15')));
    assert.ok(on.includes("'Expired in the last 7 days (7 days after the invite, or 9 for invites first sent on or after Dec 15)'"));
    new vm.Script(on);
  }
  for (const bad of ['`', '${', '\\']) assert.ok(!GU.expiredLineR3('Dec 15').includes(bad));
  assert.throws(() => GU.leadsGlanceScript({ r3: "Dec 15'" }), /plain words/);
  assert.throws(() => LF.leadsTableScript({ r3: 'Dec `15' }), /plain words/);
  // on the page, with the glance strip
  const html = live({}, () => leadsHtml({ LEADS_GLANCE: 'on' }));
  assert.ok(html.includes('or 9 for invites first sent on or after Dec 15)'));
  const C = (new Function('return (' + GU.leadsGlanceCore.toString().replace(GU.EXPIRED_LINE_LIVE, GU.expiredLineR3('Dec 15')) + ')()'))();
  const box = C.boxes({ newLeads: 0, stillWaiting: 0, topSources: [], notes: { ok: true }, expiredRecent: 2, expiredAll: 3 }).find((b) => b.id === 'C');
  assert.equal(box.lines[0], 'Expired in the last 7 days (7 days after the invite, or 9 for invites first sent on or after Dec 15)');
});

test('the lead page: the reminder sentence names the last reminder and the start day (Toronto) only while live', () => {
  const s = 'If the client does not book, the app emails them a reminder 48 hours and 5 days after the first invite, and a last one after 7 days for invites first sent on or after Dec 15, 2026. Setting an Outcome stops the reminders.';
  for (const lq of [null, 'panel', 'on']) {
    const html = live({ LEAD_QUALIFY: lq, LEAD_CLOSE: null }, () => L().buildLeadDetailHTML('501'));
    assert.ok(html.includes(s), String(lq));
    const off = withEnv({ LEAD_QUALIFY: lq, LEAD_CLOSE: null, ...OFFS[0] }, () => L().buildLeadDetailHTML('501'));
    assert.equal(html.replace(', and a last one after 7 days for invites first sent on or after Dec 15, 2026', ''), off, 'nothing else changes');
  }
});

test('Engine Controls: the 3rd reminder line — which words win (no day, then not approved, then on), the early-day warning and the reminders-off words', () => {
  const { r3Line, R3_WORDS, R3_LINE_START } = E()._r3Parts;
  const NOW = Date.parse('2026-12-09T17:00:00Z');   // Wed 9 Dec, Toronto
  const line = (env, ok, extra = {}) => {
    const run = () => withEnv({ BOOKING_REMINDERS: null, ...env, ...extra }, () => r3Line(NOW));
    return ok === 'real' ? run() : ok ? approved(run) : notApproved(run);
  };
  const ON = 'Booking reminders: a 3rd reminder is switched on (BOOKING_REMINDER_3) for invites first sent on or after Dec 15, 2026 (BOOKING_REMINDER_3_FROM): reminders 48 hours, 5 days and 7 days after the first invite, and Expired after 9 days. Older invites keep 2 reminders and Expired after 7 days.';
  // {day ok, day bad} × {approved, not}
  assert.equal(line(R3_ON, true), R3_LINE_START + ON + '</div>');
  assert.equal(line(R3_ON, 'real'), R3_LINE_START + ON + '</div>', 'nothing stubbed: the text is approved, so the "on" line');
  assert.equal(line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: null }, 'real'), R3_LINE_START + R3_WORDS.noDay + '</div>');
  assert.equal(line({ BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: FROM }, 'real'), '', 'nothing stubbed, switch unset: not a byte');
  assert.equal(line(R3_ON, false), R3_LINE_START + "Booking reminders: BOOKING_REMINDER_3 is on, but the 3rd reminder's text is not approved in this version yet, so nothing changes: every invite keeps 2 reminders.</div>");
  const NODAY = R3_LINE_START + 'Booking reminders: BOOKING_REMINDER_3 is on, but BOOKING_REMINDER_3_FROM is not a day (YYYY-MM-DD), so nothing changes: every invite keeps 2 reminders.</div>';
  assert.equal(line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-02-30' }, true), NODAY);
  assert.equal(line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: null }, false), NODAY);
  assert.equal(line({ BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: FROM }, true), '', 'switch off: not a byte');
  // the start day today or earlier: the red warning (only on the "on" line)
  const early = (day, words) => ' <span style="color:#b91c1c;font-weight:600">The start day is today or earlier: invites already sent since ' + words + ' get a 3rd reminder and may leave the Expired tab. Set a later day.</span>';
  assert.equal(line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-09' }, true), R3_LINE_START + ON.replace('Dec 15, 2026', 'Dec 9, 2026') + early('2026-12-09', 'Dec 9, 2026') + '</div>');
  assert.ok(line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-11-01' }, true).includes(early('', 'Nov 1, 2026')));
  assert.ok(!line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-10' }, true).includes('today or earlier'), 'tomorrow: no warning');
  assert.ok(!line({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-09' }, false).includes('today or earlier'), 'not approved: the one line only');
  // BOOKING_REMINDERS off
  assert.equal(line(R3_ON, true, { BOOKING_REMINDERS: 'off' }), R3_LINE_START + ON + R3_WORDS.remindersOff + '</div>');
  assert.equal(R3_WORDS.remindersOff, ' Booking reminders are switched off (BOOKING_REMINDERS), so no reminder email goes out.');
  for (const w of [ON, R3_WORDS.noDay, R3_WORDS.notApproved, early('', 'Dec 9, 2026'), R3_WORDS.remindersOff]) for (const bad of ['`', '${', '\\']) assert.ok(!w.includes(bad));
  // on the page, after the Lead plan line
  const html = approved(() => withEnv({ ...R3_ON, LEAD_QUALIFY: 'panel', LEAD_CLOSE: null }, () => E().buildEnginesHTML()));
  assert.ok(html.indexOf('booking-reminder-3-line') > html.indexOf('lead-plan-line'));
  // staff pages never spell the switch
  for (const lq of [null, 'on']) {
    const leads = live({ LEAD_QUALIFY: lq }, () => leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: 'on' }));
    assert.ok(!/BOOKING_REMINDER_3|switched on|switched off/.test(leads), String(lq));
  }
});

test('inline scripts with the 3rd reminder on: every Leads page script parses; the add-ons keep the inline-JS rules', () => {
  for (const lq of [null, 'on']) for (const g of [null, 'on']) for (const cl of [null, 'on']) {
    const html = live({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: cl }, () => L().buildLeadsQueueHTML());
    for (const s of scriptsOf(html)) new vm.Script(s);
    const lead = live({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: cl }, () => L().buildLeadDetailHTML('501'));
    for (const s of scriptsOf(lead)) new vm.Script(s);
  }
  for (const f of [LF.leadsR3Spec, LF.leadsR3Opts]) {
    const s = f.toString();
    assert.ok(!s.includes('`') && !s.includes('${') && !s.includes('\\'), `${f.name}: inside the inline-JS rules`);
  }
});
