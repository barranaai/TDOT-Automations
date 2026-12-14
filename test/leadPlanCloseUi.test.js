'use strict';

// Closing a lead on the lead page (Round 2 Part B step 6 = spec v3 step 7, PB-Q1/2/3 = A, 2026-12-09) — the browser
// half. The lead page is built as it is served with LEAD_QUALIFY=on (+ closing on, LEAD_CLOSE), parsed into the fake
// DOM, and the very Lead plan script the page carries runs on it with recording fakes. The box's data comes from the
// real planBlock on made-up leads. No network, no Monday.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { El, parseHtml } = require('./helpers/fakeDom');
const UI = require('../src/routes/leadPlanUi');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const gate = require('../src/services/leadPlanGate');
const portal = require('../src/services/consultantPortalService');
const board = require('../src/data/newLeadsBoard.json');
const adminLeads = require('../src/routes/adminLeads');
const adminConsultation = require('../src/routes/adminConsultation');

const COL = 'long_text_lptest';
const NOW = Date.parse('2026-12-08T15:00:00Z');
const TODAY = '2026-12-08';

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
if (!Object.getOwnPropertyDescriptor(El.prototype, 'options')) {
  Object.defineProperty(El.prototype, 'options', { configurable: true, get() { return this.querySelectorAll('option'); } });
}
if (!El.prototype.focus) El.prototype.focus = function focus() {};

/** LEAD_QUALIFY + the column, and closing on / off (the real switches since step 8: CLOSE_BUILT is true). */
function withEnv(env, fn) {
  const back = setEnvFor(env);
  try { return fn(); } finally { back(); }
}
/** withEnv for an async fn: the switches stay set until its promise settles. */
async function withEnvAsync(env, fn) {
  const back = setEnvFor(env);
  try { return await fn(); } finally { back(); }
}
function setEnvFor({ mode = 'on', close = true }) {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = COL;
  const keep = { LEAD_QUALIFY: process.env.LEAD_QUALIFY, LEAD_CLOSE: process.env.LEAD_CLOSE };
  process.env.LEAD_QUALIFY = mode;
  if (close) process.env.LEAD_CLOSE = 'on'; else delete process.env.LEAD_CLOSE;
  const keepGate = gate.closeOn;
  if (!gate.CLOSE_BUILT) gate.closeOn = () => !!close && mode === 'on';
  return () => {
    gate.closeOn = keepGate;
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    board.columns.leadPlan = keepCol;
  };
}
const BASE = {
  id: '501', fullName: 'Test Person', email: 'test.person@example.com', phone: '4165550101', bookingStatus: 'Not Yet',
  serviceRequired: 'Study Permit', sourceChannel: 'Website', currentStatus: 'Visitor', statusExpiry: '2027-03-01', leadOwner: 'Arpit',
};
const OPEN = () => R.serialize({ v: 1, rev: 3, f: { by: 'A', at: '2026-12-01T15:00:00Z' }, u: { val: 'standard', by: 'A', at: '2026-12-01T15:00:00Z' },
  r: { val: 'ready', by: 'A', at: '2026-12-01T15:00:00Z' }, n: { val: 'consultation', due: '2026-12-10', by: 'A', at: '2026-12-01T15:00:00Z' } });
const CLOSED = (reason = 'other', text = 'Moved abroad') => R.serialize(R.mergeClose(JSON.parse(OPEN()), reason, text, 'Gauri', '2026-12-05T03:00:00Z'));

function blockFor(env, lead, cell) {
  const keep = LP.io.copy; LP.io.copy = () => null;
  try { return withEnv(env, () => LP.planBlock({ ...lead, leadPlan: cell }, R.parse(cell), { routedName: '', now: NOW })); }
  finally { LP.io.copy = keep; }
}
function detail(env, lead, cell) {
  const leadMovedOn = withEnv(env, () => portal.leadMovedOn({ ...lead, leadPlan: cell }));
  return { leadId: '501', name: lead.fullName, leadOwner: lead.leadOwner || '', priorityReasons: '', aiTierOpinion: '', aiDisagrees: false, leadMovedOn, leadPlan: blockFor(env, lead, cell) };
}
function scriptOf(html, marker) {
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) if (m[1].includes(marker)) return m[1];
  return '';
}

/** The page on the fake DOM. js: the Lead plan script to run (default: the one the page carries for env). */
function page(env, { viewer = { signedIn: true, name: 'Melanie' }, js } = {}) {
  const html = withEnv(env, () => adminLeads.buildLeadDetailHTML('501'));
  const want = js || UI.leadPlanJs({ on: env.mode !== 'panel', close: env.close && env.mode !== 'panel' });
  assert.ok(html.includes(want), 'the page carries this Lead plan script');
  const doc = parseHtml(html).document;
  const rec = { actions: [], pending: [], loads: 0, updates: 0, msgs: {}, dialogs: [], confirms: [] };
  const sb = {
    LEAD_ID: '501', document: doc, console,
    window: { tdotUpdatesReload_updw: () => { rec.updates++; } },
    TDOT_BL: { viewer: { signedIn: true } },
    LEAD_DETAIL: null,
    doAction(btn, action, confirmText, value, msgId) {
      rec.actions.push({ action, value: JSON.parse(value), msgId, confirmText });
      return new Promise((resolve) => rec.pending.push(resolve));
    },
    actMsg(id, cls, t) { rec.msgs[id] = { cls, t }; },
    tdotBlViewer(cb) { cb(viewer); },
    tdotDialogNew() {
      const ov = new El('div'); doc.body.appendChild(ov);
      const box = new El('div'); ov.appendChild(box);
      const d = { box, openId: 1, busy: false, dirty: false, closed: false,
        setBusy(on) { d.busy = !!on; }, still(id) { return !d.closed && id === d.openId; },
        close() { d.closed = true; ov.remove(); return true; }, tryClose() { return d.busy ? false : d.close(); } };
      rec.dialogs.push(d); return d;
    },
    tdotTorontoDay: () => TODAY,
    load() { rec.loads++; },
    confirm(t) { rec.confirms.push(t); return true; },
  };
  vm.createContext(sb);
  vm.runInContext(want, sb);
  const $ = (id) => doc.getElementById(id);
  const btn = (id, v) => $(id).querySelectorAll('[data-lq-v]').find((b) => b.getAttribute('data-lq-v') === v);
  const click = (el) => { for (let n = el; n; n = n.parentElement) n.dispatchEvent({ type: 'click', target: el }); };
  const show = (d) => { sb.LEAD_DETAIL = d; sb.hydrateLeadPlan(d); };
  const answer = async (res) => { rec.pending.shift()({ ok: res.ok, j: res.j }); for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  return { sb, doc, rec, $, btn, click, show, answer, html };
}
function text(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').replace(/ ([.,:;)])/g, '$1').trim();
}
const off = (b) => b.hasAttribute('disabled');
const ON = { mode: 'on', close: true };
const ON_NOCLOSE = { mode: 'on', close: false };

test('the close window: 3 reasons, Other needs text, the no-email and reminders lines, the house rules; one leadClose', async () => {
  const P = page(ON);
  P.show(detail(ON, BASE, OPEN()));
  assert.ok(P.btn('lq-next', 'close'), 'Close is offered with closing on');
  P.click(P.btn('lq-next', 'close'));
  assert.equal(P.rec.dialogs.length, 1);
  const d = P.rec.dialogs[0];
  const t = text(d.box);
  assert.match(t, /^Close this lead/);
  assert.deepEqual(d.box.querySelectorAll('[data-lq-v]').map((b) => b.getAttribute('data-lq-v')), ['not-viable', 'resolved', 'other']);
  assert.match(t, /Reason Not eligible or not viable at this time Resolved without a consultation Other /);
  assert.match(t, /No email is sent\. Contact the client yourself if they should hear from us\./);
  assert.match(t, /Booking reminders stop\./);
  assert.doesNotMatch(t, /Follow-Up date stays/);
  assert.doesNotMatch(t, /deadline warning/);
  assert.doesNotMatch(t, /not saved by closing/);
  // the Close step is not picked in the box
  assert.equal(P.btn('lq-next', 'close').getAttribute('aria-pressed'), 'false');
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.msgs['lq-cl-msg'], { cls: 'err', t: 'Choose a reason.' });
  P.click(d.box.querySelector('[data-lq-v="other"]'));
  assert.ok(d.dirty);
  assert.equal(d.box.querySelector('#lq-cl-other').style.display, '');
  d.box.querySelector('#lq-cl-text').value = ' ab ';
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.msgs['lq-cl-msg'], { cls: 'err', t: 'Say why (at least 3 characters).' });
  assert.equal(P.rec.actions.length, 0);
  d.box.querySelector('#lq-cl-text').value = '  Moved abroad ';
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.actions.pop(), { action: 'leadClose', value: { rev: 3, reason: 'other', text: 'Moved abroad' }, msgId: 'lq-cl-msg', confirmText: null });
  assert.ok(d.busy, 'no closing while saving');
  const cell = CLOSED();
  const blk = blockFor(ON, BASE, cell);
  await P.answer({ ok: true, j: { ok: true, message: 'Lead closed.', leadPlan: blk, leadOwner: 'Arpit', noted: true, leadMovedOn: true } });
  assert.ok(d.closed);
  assert.equal(P.rec.loads, 0, 'no load()');
  assert.equal(P.rec.updates, 1);
  assert.equal(P.sb.LEAD_DETAIL.leadMovedOn, true, 'the answer swaps the owner area at once');
  assert.equal(P.$('lead-owner-edit').style.display, '', 'the old owner select (PB-Q1 = A)');
  assert.equal(P.$('lead-owner-ro-wrap').style.display, 'none');
  assert.match(text(P.$('lq-state')), /^Closed by Gauri on 2026-12-04: Other\. Other: Moved abroad Reopen$/);
  assert.equal(P.$('lq-save').style.display, 'none');
  for (const id of ['lq-urg', 'lq-rdy', 'lq-next']) for (const b of P.$(id).querySelectorAll('[data-lq-v]')) assert.ok(off(b));
  assert.ok(P.$('lq-person').disabled && P.$('lq-due').disabled);
  assert.equal(text(P.$('lq-summary')), 'Closed by Gauri · 2026-12-04');
});

test('the close window lines: Follow-Up with a date (NQ2), an open deadline warning (PB-Q2 = A), unsaved changes', () => {
  const P = page(ON);
  const lead = { ...BASE, outcome: 'Follow-Up', followUpDate: '2026-12-20', deadlineDate: '2026-12-20' };
  P.show(detail(ON, lead, OPEN()));
  P.click(P.btn('lq-rdy', 'future'));
  P.click(P.btn('lq-next', 'close'));
  const t = text(P.rec.dialogs[0].box);
  assert.match(t, /This lead’s Follow-Up date stays and will still show as due\. Change the Outcome too if they should not be followed up\./);
  assert.match(t, /This lead has a deadline warning: Deadline date 2026-12-20 \(in 12 days\)\. Closing it records that you looked at it\./);
  assert.match(t, /Your other changes in the box are not saved by closing\./);
});

test('a closed lead: Reopen when signed in (with the reminders sentence), the sign-in link when not; the answer redraws the box', async () => {
  const P = page(ON);
  P.show(detail(ON, BASE, CLOSED('not-viable', '')));
  assert.match(text(P.$('lq-state')), /^Closed by Gauri on 2026-12-04: Not eligible or not viable at this time Reopen$/);
  P.click(P.$('lq-state').querySelector('[data-lq-reopen]'));
  const a = P.rec.actions.pop();
  assert.equal(a.action, 'leadReopen');
  assert.deepEqual(a.value, { rev: 4 });
  // the words name the Leads list by category (2026-12-10; a DRAFT until the owner approves it). Only the Part B lead page carries them.
  assert.equal(a.confirmText, 'Reopen this lead? It goes back to its category and stage on the Leads list. Booking reminders that are still due may go out again.');
  const reo = R.serialize(R.mergeReopen(R.parse(CLOSED('not-viable', '')).plan, 'Melanie', '2026-12-08T15:00:00Z'));
  await P.answer({ ok: true, j: { ok: true, message: 'Lead reopened. Choose a next step and a date.', leadPlan: blockFor(ON, BASE, reo), leadOwner: 'Arpit', noted: true, leadMovedOn: false } });
  assert.equal(P.rec.loads, 0);
  assert.equal(text(P.$('lq-state')), '');
  assert.ok(!off(P.btn('lq-urg', 'urgent')), 'editable again');
  assert.equal(P.$('lead-owner-ro-wrap').style.display, '', 'the read-only owner text again');
  assert.equal(P.$('lead-owner-edit').style.display, 'none');
  // not signed in
  const Q = page(ON, { viewer: { signedIn: false } });
  Q.show(detail(ON, BASE, CLOSED()));
  assert.equal(Q.$('lq-state').querySelectorAll('[data-lq-reopen]').length, 0);
  assert.equal(text(Q.$('lq-state').querySelector('a')), 'Sign in with Monday to reopen');
});

test('closed is checked before moved: closed then booked / Not Wanted → moved, the closure line, no Reopen, no "send anyway?"', () => {
  for (const cols of [{ bookingStatus: 'Booked' }, { outcome: 'Not Wanted' }]) {
    const P = page(ON);
    const d = detail(ON, { ...BASE, ...cols }, CLOSED());
    assert.equal(d.leadPlan.duty.closed, false);
    P.show(d);
    assert.match(text(P.$('lq-state')), /moved on .* Closed earlier by Gauri on 2026-12-04: Other\. Other: Moved abroad\.$/);
    assert.equal(P.$('lq-state').querySelectorAll('[data-lq-reopen]').length, 0);
    assert.equal(P.sb.lqIsClosed(), false);
  }
  const P = page(ON);
  P.show(detail(ON, BASE, CLOSED()));
  assert.equal(P.sb.lqIsClosed(), true);
});

test('closing off at page build (LEAD_QUALIFY=on, no LEAD_CLOSE): no Close step, no Reopen, a saved closure read-only with the §5.3 line', () => {
  const P = page(ON_NOCLOSE);
  P.show(detail(ON_NOCLOSE, BASE, OPEN()));
  assert.equal(P.btn('lq-next', 'close'), undefined, 'no Close step');
  assert.ok(!P.html.includes('function lqIsClosed'), 'no "send anyway?" asks');
  const Q = page(ON_NOCLOSE);
  Q.show(detail(ON_NOCLOSE, BASE, CLOSED()));
  assert.equal(Q.$('lq-card').style.display, '', 'the box stays');
  assert.equal(text(Q.$('lq-state')), 'Closed earlier by Gauri on 2026-12-04: Other. Other: Moved abroad. Closing is switched off, so this lead is treated as open, but its booking reminders stay stopped. Changing the urgency, readiness or next step and saving removes the closure for good.');
  assert.ok(!off(Q.btn('lq-urg', 'urgent')), 'the box is editable');
  assert.ok(off(Q.btn('lq-next', 'close')), 'the saved Close shows greyed');
});

test('a panel page (101eec0 script) given a cell that holds a closure: the box draws, it does not fall back to lqBare', () => {
  const env = { mode: 'panel', close: false };
  const P = page(env, { js: UI.LEAD_PLAN_JS });
  P.show(detail(env, BASE, CLOSED()));
  assert.equal(P.$('lq-card').style.display, '');
  assert.ok(P.btn('lq-urg', 'urgent'));
  assert.ok(off(P.btn('lq-next', 'close')), 'the saved Close shows greyed, as live');
});

test('a closure left behind: change the urgency and Save → no next (the server then leaves Close); a date only → "Close has no date…", nothing sent', () => {
  const P = page(ON_NOCLOSE);
  P.show(detail(ON_NOCLOSE, BASE, CLOSED()));
  P.$('lq-due').value = '2026-12-20';
  P.$('lq-due').dispatchEvent({ type: 'change', target: P.$('lq-due') });
  P.click(P.$('lq-save'));
  assert.deepEqual(P.rec.msgs['lq-msg'], { cls: 'err', t: 'Close has no date. Choose another next step to set a date.' });
  assert.equal(P.rec.actions.length, 0);
  const Q = page(ON_NOCLOSE);
  Q.show(detail(ON_NOCLOSE, BASE, CLOSED()));
  Q.click(Q.btn('lq-urg', 'urgent'));
  const p = JSON.parse(JSON.stringify(Q.sb.LQ.payload()));
  assert.notEqual(p.next, 'close', 'the greyed Close goes from the box (a suggested step may take its place)');
  assert.equal(p.urgency, 'urgent');
  // the server rule (step 4): that save leaves Close for good
  const merged = R.mergeChange(R.parse(CLOSED()).plan, { urgency: 'urgent' }, 'Melanie', 'T');
  assert.equal(merged.c, undefined);
  assert.equal(merged.n, undefined);
});

test('the 3 "send anyway?" asks and the reminder sentence exist only when the page was built with closing on', () => {
  const ask = UI.CLOSED_SEND_ASK;
  assert.equal(ask, 'This lead is closed in the Lead plan — send anyway? It stays closed and no reminders follow. Reopen it if you are working on it again.');
  const lp = (env) => withEnv(env, () => adminLeads.buildLeadDetailHTML('501'));
  const cp = (env) => withEnv(env, () => adminConsultation.buildDetailHTML('501'));
  const on = lp(ON);
  assert.equal(on.split(UI.CLOSED_SEND_JS).length - 1, 2, 'the invite and the webinar send');
  const inv = on.indexOf("document.getElementById('btn-invite').onclick");
  assert.ok(on.indexOf(UI.CLOSED_SEND_JS, inv) < on.indexOf('if(FEE_RECORDED', inv), 'the first ask of the invite, before the fee ask');
  const web = on.indexOf("document.getElementById('btn-webinar-send').onclick");
  assert.ok(on.indexOf(UI.CLOSED_SEND_JS, web) < on.indexOf('var ask=sent', web), 'before the webinar ask');
  assert.ok(on.includes('Setting an Outcome stops the reminders. Closing the lead in the Lead plan stops them too.</div>'));
  const c = cp(ON);
  assert.ok(c.includes('LAST_DETAIL.leadClosed===true && !confirm(' + JSON.stringify(ask) + ')) return;'));
  for (const env of [ON_NOCLOSE, { mode: 'panel', close: true }]) {
    const p = lp(env);
    assert.ok(!p.includes(UI.CLOSED_SEND_JS) && !p.includes('Closing the lead in the Lead plan'));
    assert.ok(!cp(env).includes('leadClosed'));
  }
  // every script of both pages parses, with closing on
  for (const html of [on, c]) for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
  assert.ok(!UI.leadPlanJs({ on: true, close: true }).match(/[`\\]|\$\{/), 'inside the inline-script rules');
});

test('the lead page confirms run before the send: a closed lead is asked, an open one is not', () => {
  const html = withEnv(ON, () => adminLeads.buildLeadDetailHTML('501'));
  const js = scriptOf(html, 'function lqIsClosed');
  assert.ok(js);
  const sb = { LEAD_DETAIL: { leadPlan: { duty: { closed: true } } } };
  vm.createContext(sb);
  vm.runInContext(UI.lqIsClosed.toString(), sb);
  assert.equal(sb.lqIsClosed(), true);
  sb.LEAD_DETAIL = { leadPlan: { duty: { closed: false } } };
  assert.equal(sb.lqIsClosed(), false);
  sb.LEAD_DETAIL = null;
  assert.equal(sb.lqIsClosed(), false);
});

test('the consultation detail carries leadClosed only while closing is on (0 extra calls: from the lead already read)', async () => {
  const leadService = require('../src/services/leadService');
  const keep = leadService.getLead;
  let reads = 0;
  leadService.getLead = async () => { reads++; return { id: '501', fullName: 'T', bookingStatus: 'Not Yet', leadPlan: CLOSED() }; };
  try {
    const offD = await withEnvAsync(ON_NOCLOSE, () => portal.getConsultationDetail('501'));
    assert.equal('leadClosed' in offD, false);
    const onD = await withEnvAsync(ON, () => portal.getConsultationDetail('501'));
    assert.equal(onD.leadClosed, true);
    assert.equal(reads, 2);
  } finally { leadService.getLead = keep; }
});

test('the closing swaps of the box script: each text found once; the panel script never changes', () => {
  for (const [from] of UI.CLOSE_KEYS_SWAPS) assert.equal(UI.lqcMake.toString().split(from).length - 1, 1, from);
  const src = UI.tdotLeadPlan.toString();
  for (const [from] of UI.CLOSE_SWAPS) assert.equal(src.split(from).length - 1, 1, from);
  for (const [from] of UI.BOOT_SWAPS) assert.equal(UI.leadPlanBoot.toString().split(from).length - 1, 1, from);
  assert.equal(UI.leadPlanJs({ on: false, close: true }), UI.LEAD_PLAN_JS);
  assert.ok(!UI.LEAD_PLAN_JS.includes('lqc') && !UI.LEAD_PLAN_JS.includes('closed'));
});

// ── "Resolved without a consultation" (Gauri's doc, 2026-12-14): offered only while closing is on ──

test('Resolved without a consultation: picked in the close window it sends reason resolved and no text; the closed box names it; Reopen', async () => {
  const P = page(ON);
  P.show(detail(ON, BASE, OPEN()));
  P.click(P.btn('lq-next', 'close'));
  const d = P.rec.dialogs[0];
  P.click(d.box.querySelector('[data-lq-v="resolved"]'));
  assert.equal(d.box.querySelector('[data-lq-v="resolved"]').getAttribute('aria-pressed'), 'true');
  assert.equal(d.box.querySelector('#lq-cl-other').style.display, 'none', 'no text box: only Other is typed');
  d.box.querySelector('#lq-cl-text').value = 'typed then left';   // typed for Other, then Resolved picked: not sent
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.actions.pop(), { action: 'leadClose', value: { rev: 3, reason: 'resolved', text: '' }, msgId: 'lq-cl-msg', confirmText: null });
  await P.answer({ ok: true, j: { ok: true, message: 'Lead closed.', leadPlan: blockFor(ON, BASE, CLOSED('resolved', '')), leadOwner: 'Arpit', noted: true, leadMovedOn: true } });
  assert.match(text(P.$('lq-state')), /^Closed by Gauri on 2026-12-04: Resolved without a consultation Reopen$/);
  assert.equal(text(P.$('lq-summary')), 'Closed by Gauri · 2026-12-04');
  P.click(P.$('lq-state').querySelector('[data-lq-reopen]'));
  assert.deepEqual(P.rec.actions.pop().value, { rev: 4 });
});

test('closing off at page build: the page carries the two reasons of before and the Close window code of before, byte for byte', () => {
  const js = UI.leadPlanJs({ on: true, close: false });
  assert.ok(js.includes('var LQC = {"reasons":{"not-viable":"Not eligible or not viable at this time","other":"Other"},"close":false};'));
  assert.ok(js.includes("    var keys = ['not-viable', 'other'];"));
  assert.ok(!js.includes('resolved') && !js.includes('Resolved'));
  const on = UI.leadPlanJs({ on: true, close: true });
  assert.ok(on.includes('"resolved":"Resolved without a consultation"'));
  assert.ok(on.includes('    var keys = Object.keys(LQC.reasons);') && !on.includes("var keys = ['not-viable', 'other'];"));
  // the only differences between the two: the LQC line, the keys line, and lqIsClosed (closing on only, as before)
  const strip = (s) => s.split('\n').filter((l) => !l.startsWith('var LQC = ') && !/^ {4}var keys = /.test(l)).join('\n');
  assert.equal(strip(on).replace(UI.lqIsClosed.toString() + '\n', ''), strip(js));
  // a page built with closing off, given a resolved closure left behind, names it read-only
  const Q = page(ON_NOCLOSE);
  Q.show(detail(ON_NOCLOSE, BASE, CLOSED('resolved', '')));
  assert.match(text(Q.$('lq-state')), /^Closed earlier by Gauri on 2026-12-04: Resolved without a consultation\. Closing is switched off/);
});
