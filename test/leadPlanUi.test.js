'use strict';

// The Lead plan box on the lead page (Round 2 Part A step 3, 2026-12-08) — the browser half.
// The page is built as it is served (switch LEAD_QUALIFY=panel, a made-up column id), parsed into the small fake DOM,
// and the very same Lead plan script the page carries runs on it. The box's data comes from the real server
// function (leadPlanService.planBlock) on made-up leads. No network, no Monday: doAction, the viewer, the pop-up and
// load / render are fakes that record what the page asked for.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { El, parseHtml } = require('./helpers/fakeDom');
const UI = require('../src/routes/leadPlanUi');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const board = require('../src/data/newLeadsBoard.json');
const adminLeads = require('../src/routes/adminLeads');

const COL = 'long_text_lptest';
const NOW = Date.parse('2026-12-08T15:00:00Z');   // 10:00 in Toronto, 8 Dec 2026
const TODAY = '2026-12-08';
const PREVIOUS = 'Previous client with completed or inactive application';
// The lead page's text on live 95a7645 (copied from it once; the switched-off page must keep it byte for byte).
const LIVE_PRIORITY_LINE = `  if(d.priorityReasons) ai+='<div class="subhead">Priority reasons</div><div class="longtext" style="margin-bottom:10px">'+escHtml(d.priorityReasons)+'</div>';\n  if(d.aiComplianceFlags)`;
const LIVE_OWNER_HTML = `          <label class="al-l" for="lead-owner">Lead owner <span style="text-transform:none;letter-spacing:0;font-weight:400">(follows up on this lead)</span></label>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><select id="lead-owner" style="border:1px solid #e2e8f0;border-radius:8px;padding:7px 10px;font:inherit;min-width:200px">`;
const LIVE_OWNER_TAIL = `</select><button class="btn" id="btn-lead-owner">Save owner</button></div>
          <div id="lead-owner-msg" class="act-msg"></div>
          <div class="al-l" id="lead-incanada-l" style="margin-top:14px">In Canada now?`;

// The fake DOM learns innerHTML (the box draws its parts as HTML).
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

// ... and a select's options (the page's old owner script reads them).
if (!Object.getOwnPropertyDescriptor(El.prototype, 'options')) {
  Object.defineProperty(El.prototype, 'options', { configurable: true, get() { return this.querySelectorAll('option'); } });
}

// ... and focus (the box puts the keyboard focus back after a redraw): the document remembers the focused element.
if (!El.prototype.focus) {
  El.prototype.focus = function focus() { let n = this; while (n.parentElement) n = n.parentElement; n._focused = this; FOCUS.el = this; };
}
const FOCUS = { el: null };

function withEnv({ mode, col, glance, checklist }, fn) {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = col;
  const vars = { LEAD_QUALIFY: mode, LEADS_GLANCE: glance, CONSULT_CHECKLIST: checklist, LEAD_CLOSE: null };
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    board.columns.leadPlan = keepCol;
  }
}
const panel = (fn) => withEnv({ mode: 'panel', col: COL }, fn);

/** The box's data as the server makes it (planBlock), for a made-up lead. */
function blockFor(lead, cell, opts) {
  const keep = LP.io.copy; LP.io.copy = () => (opts && opts.copy) || null;
  try { return panel(() => LP.planBlock(lead, R.parse(cell == null ? '' : cell), { routedName: (opts && opts.routed) || '', now: NOW })); }
  finally { LP.io.copy = keep; }
}
const BASE = {
  id: '501', fullName: 'Test Person', email: 'test.person@example.com', phone: '4165550101', bookingStatus: 'Not Yet',
  serviceRequired: 'Study Permit', sourceChannel: 'Website', currentStatus: 'Visitor', statusExpiry: '2027-03-01',
};
/** The lead detail as getLeadDetail sends it with the Lead plan on: the box, and leadMovedOn from the server's own rule. */
function detail(lead, cell, extra) {
  const leadMovedOn = panel(() => require('../src/services/consultantPortalService').leadMovedOn({ ...lead, leadPlan: cell == null ? '' : cell }));
  return { leadId: '501', name: lead.fullName, leadOwner: lead.leadOwner || '', priority: lead.priority || '',
    priorityReasons: '', aiTierOpinion: '', aiDisagrees: false, leadMovedOn, ...extra, leadPlan: blockFor(lead, cell, extra && extra._opts) };
}

/** The served page on the fake DOM, with the Lead plan script running against recording fakes. */
function page({ viewer = { signedIn: true, name: 'Melanie' } } = {}) {
  const html = panel(() => adminLeads.buildLeadDetailHTML('501'));
  assert.ok(html.includes(UI.LEAD_PLAN_JS), 'the page carries the Lead plan script as it is');
  const dom = parseHtml(html);
  const doc = dom.document;
  const rec = { actions: [], pending: [], loads: 0, renders: 0, updates: 0, msgs: {}, dialogs: [], scrolled: 0 };
  const sb = {
    LEAD_ID: '501', document: doc, console,
    window: { tdotUpdatesReload_updw: () => { rec.updates++; } },
    TDOT_BL: { viewer: { signedIn: true } },
    LEAD_DETAIL: null,
    doAction(btn, action, confirmText, value, msgId) {
      let v = value; try { v = JSON.parse(value); } catch (_) { /* the old owner select sends a plain name */ }
      rec.actions.push({ action, value: v, msgId });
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
    render(d) { rec.renders++; sb.hydrateLeadPlan(d); },
  };
  vm.createContext(sb);
  vm.runInContext(UI.LEAD_PLAN_JS, sb);
  const card = doc.getElementById('lq-card');
  card.scrollIntoView = () => { rec.scrolled++; };
  const $ = (id) => doc.getElementById(id);
  const btns = (id) => $(id).querySelectorAll('[data-lq-v]');
  const btn = (id, v) => btns(id).find((b) => b.getAttribute('data-lq-v') === v);
  const click = (el) => { for (let n = el; n; n = n.parentElement) n.dispatchEvent({ type: 'click', target: el }); };
  const show = (d) => { sb.LEAD_DETAIL = d; sb.render(d); };
  const answer = async (res) => { rec.pending.shift()({ ok: res.ok, j: res.j }); for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  return { sb, doc, rec, $, btns, btn, click, show, answer, html };
}
const plain = (v) => JSON.parse(JSON.stringify(v));   // a value made inside the page's sandbox, as a plain value here
const pressed = (b) => b.getAttribute('aria-pressed') === 'true';
const off = (b) => b.hasAttribute('disabled');
/** The words a person reads: every text piece, with a space between pieces (the fake DOM drops spaces between tags). */
function text(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').replace(/ ([.,:;)])/g, '$1').trim();
}

// ── The page as served ───────────────────────────────────────────────────────

test('the Lead plan script and its pieces stay inside the inline-script rules (no backtick, no ${, no backslash) and parse', () => {
  for (const f of UI.LEAD_PLAN_FUNCTIONS.concat([UI.leadPlanBoot])) {
    const src = f.toString();
    assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), `${f.name}: inside the inline-script rules`);
  }
  for (const s of [UI.LEAD_PLAN_JS, UI.WEB_CONSENT_RENDER_JS, UI.WEB_CONSENT_ASK_JS]) {
    assert.ok(!s.includes('`') && !s.includes('${') && !s.includes('\\'));
  }
  const html = panel(() => adminLeads.buildLeadDetailHTML('501'));
  let n = 0;
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) { n++; new vm.Script(m[1]); }
  assert.ok(n >= 1);
  // the page never spells the switch (the guide and Engine Controls name it; the page does not)
  for (const w of ['LEAD_QUALIFY', 'LEAD_CLOSE', 'switched on', 'switched off']) assert.ok(!html.includes(w), w);
});

test('switched off — or the column not made — the lead page and the Leads page are exactly the old pages', () => {
  for (const glance of [null, 'on']) for (const checklist of [null, 'on']) {
    const base = withEnv({ mode: null, col: '', glance, checklist }, () => [adminLeads.buildLeadDetailHTML('501'), adminLeads.buildLeadsQueueHTML()]);
    for (const [mode, col] of [['off', COL], [null, COL], ['nonsense', COL], ['panel', ''], ['on', '']]) {
      const now = withEnv({ mode, col, glance, checklist }, () => [adminLeads.buildLeadDetailHTML('501'), adminLeads.buildLeadsQueueHTML()]);
      assert.equal(now[0], base[0], `lead page: ${mode} / column ${col ? 'made' : 'not made'} / glance ${glance} / checklist ${checklist}`);
      assert.equal(now[1], base[1], `Leads page: ${mode} / ${col}`);
    }
    // Part A leaves the Leads list alone, on as well
    const q = withEnv({ mode: 'panel', col: COL, glance, checklist }, () => adminLeads.buildLeadsQueueHTML());
    assert.equal(q, base[1], 'panel: the Leads page is unchanged');
    const off = base[0];
    for (const id of ['lq-card', 'lq-summary', 'lq-why-card', 'web-consent', 'lead-owner-ro', 'hydrateLeadPlan', 'tdotLeadPlan']) assert.ok(!off.includes(id), id);
    assert.ok(off.includes('<div class="subhead">Priority reasons</div>'), 'off: the AI card keeps its Priority reasons line');
    assert.ok(off.includes('id="lead-owner"') && off.includes('id="btn-lead-owner"'), 'off: the owner select and Save owner stay');
    // Pinned to the page as it is LIVE (95a7645), not only to this branch's own off output: the two pieces the switch
    // swaps out are copied text, so a slip in either would reach every staff member with the switch off.
    assert.ok(off.includes(LIVE_PRIORITY_LINE), 'off: the Priority reasons line exactly as live');
    assert.ok(off.includes(LIVE_OWNER_HTML), 'off: the owner select block exactly as live');
    assert.ok(off.includes(LIVE_OWNER_TAIL), 'off: the end of the owner block exactly as live');
  }
});

test('panel: the box sits after the email warning and before the two columns, the summary line under the header chips', () => {
  const html = panel(() => adminLeads.buildLeadDetailHTML('501'));
  const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at('id="email-warn"') < at('id="lq-row"') && at('id="lq-row"') < at('<div class="cols">'));
  assert.ok(at('id="c-pills"') < at('id="lq-summary"') && at('id="lq-summary"') < at('id="c-alert"'));
  // "Why this priority" is its own card, next to the box; the AI card keeps its name and loses only the reasons line
  assert.ok(at('id="lq-card"') < at('id="lq-why-card"') && at('id="lq-why-card"') < at('<div class="cols">'));
  assert.ok(html.includes('Why this priority'));
  assert.ok(html.includes('AI triage notes</div><div id="c-ai">'));
  assert.ok(!html.includes('<div class="subhead">Priority reasons</div>'));
  const ckl = withEnv({ mode: 'panel', col: COL, checklist: 'on' }, () => adminLeads.buildLeadDetailHTML('501'));
  assert.ok(ckl.includes('AI briefing</div><div id="c-ai">') && !ckl.includes('<div class="subhead">Priority reasons</div>'));
  // the owner: the read-only text (shown first) AND the old select + Save owner exactly as live, hidden until the lead is
  // known to have moved on (Faran PA-Q1 = A)
  assert.ok(html.includes('<div id="lead-owner-ro-wrap">\n' + UI.LEAD_OWNER_RO_HTML + '\n          </div>'));
  assert.ok(html.includes('<div id="lead-owner-edit" style="display:none">\n' + LIVE_OWNER_HTML));
  assert.ok(html.includes(LIVE_OWNER_TAIL.replace('\n          <div class="al-l" id="lead-incanada-l"', '\n          </div>\n          <div class="al-l" id="lead-incanada-l"')));
  assert.ok(at('id="lead-owner-ro-wrap"') < at('id="lead-owner-edit"') && at('id="lead-owner-edit"') < at('id="lead-owner"') && at('id="btn-lead-owner"') < at('id="lead-incanada-l"'));
  for (const id of ['lead-owner', 'btn-lead-owner', 'lead-owner-msg', 'lead-owner-ro', 'lead-owner-ro-hint']) assert.equal(html.split(`id="${id}"`).length, 2, `${id} once`);
  // the old owner script is the one the switched-off page carries
  const offHtml = withEnv({ mode: null, col: '' }, () => adminLeads.buildLeadDetailHTML('501'));
  const ownerJs = (h) => h.slice(h.indexOf('var OWNER_DIRTY=false'), h.indexOf('startClock(); checkApiStatus(); load();'));
  // ... with ONE piece added on: a 'use-plan' refusal loads the lead again (review 12-08)
  assert.ok(ownerJs(html).length > 500 && ownerJs(html).split(UI.OWNER_USE_PLAN_JS).length === 2);
  assert.equal(ownerJs(html).replace(UI.OWNER_USE_PLAN_JS, ''), ownerJs(offHtml));
  assert.ok(!offHtml.includes('use-plan'), 'off: the page never speaks of use-plan');
  // render() draws the box next to the owner, and the script is after the remarks code
  assert.ok(html.includes('hydrateOwnerLocation(d);\n  hydrateLeadPlan(d);'));
  assert.ok(at('function tdotRemarksMount') < at('function tdotLeadPlan'));
  // phone: buttons at least 44px and wrapping, 16px inputs
  assert.ok(UI.LEAD_PLAN_CSS.includes('.lq-b { min-height:44px') && UI.LEAD_PLAN_CSS.includes('flex-wrap:wrap'));
  assert.ok(/max-width:900px\)\{ #lq-person, #lq-due \{ font-size:16px; \}/.test(UI.LEAD_PLAN_CSS));
  // three button groups, each a radiogroup
  for (const id of ['lq-urg', 'lq-rdy', 'lq-next']) assert.ok(html.includes(`id="${id}" role="radiogroup"`), id);
});

// ── The box ──────────────────────────────────────────────────────────────────

test('nothing saved yet: the suggestions show a grey "suggested" tag; the next step follows the chosen lane; Save needs a date', async () => {
  const P = page();
  const lead = { ...BASE, priority: 'High' };
  P.show(detail(lead, ''));
  const urgent = P.btn('lq-urg', 'urgent');
  assert.ok(pressed(urgent) && text(urgent).includes('suggested'), 'High → Urgent, suggested');
  assert.equal(P.btns('lq-rdy').filter(pressed).length, 0, 'readiness is never guessed');
  assert.equal(text(P.$('lq-summary')), 'Not classified yet: fill in the Lead plan below');
  P.click(P.$('lq-summary').querySelector('[data-lq-go]'));
  assert.equal(P.rec.scrolled, 1, 'the summary line scrolls to the box');
  // Ready now → Consultation, suggested
  P.click(P.btn('lq-rdy', 'ready'));
  const consult = P.btn('lq-next', 'consultation');
  assert.ok(pressed(consult) && text(consult).includes('suggested'));
  assert.deepEqual(P.btns('lq-next').map((b) => b.getAttribute('data-lq-v')), ['consultation', 'direct', 'nurture', 'assess'], 'Close is not offered while closing is off');
  // the person suggestion: Melanie books the consultation; Use only fills the select
  assert.match(text(P.$('lq-sugg')), /Suggested: Melanie — Books the consultation/);
  P.click(P.$('lq-sugg').querySelector('[data-lq-use]'));
  assert.equal(P.$('lq-person').value, 'Melanie');
  assert.equal(P.rec.actions.length, 0, 'Use saves nothing');
  // Save without a date
  P.click(P.$('lq-save'));
  assert.deepEqual(P.rec.msgs['lq-msg'], { cls: 'err', t: 'Choose by when.' });
  assert.equal(P.rec.actions.length, 0);
  // with a date: one save with what the box shows
  P.$('lq-due').value = '2026-12-09';
  P.click(P.$('lq-save'));
  assert.equal(P.rec.actions.length, 1);
  assert.deepEqual(P.rec.actions[0], { action: 'leadPlanSave', msgId: 'lq-msg',
    value: { rev: 0, urgency: 'urgent', readiness: 'ready', next: 'consultation', due: '2026-12-09', person: 'Melanie', ownerWas: '' } });
  // the answer: the page redraws from it — no load(), no Updates reload (a plain save posts no note)
  const saved = R.serialize({ v: 1, rev: 1, f: { by: 'Melanie', at: '2026-12-08T15:00:00Z' },
    u: { val: 'urgent', by: 'Melanie', at: '2026-12-08T15:00:00Z' }, r: { val: 'ready', by: 'Melanie', at: '2026-12-08T15:00:00Z' },
    n: { val: 'consultation', due: '2026-12-09', by: 'Melanie', at: '2026-12-08T15:00:00Z' } });
  const lead2 = { ...lead, leadOwner: 'Melanie', leadPlan: saved };
  const rendersBefore = P.rec.renders;
  // the Lead status card's own "Lead owner" line (drawn by render(); here as render() draws it)
  P.$('c-status').innerHTML = '<div class="kv"><div class="k">Booking status</div><div class="v">Not Yet</div></div><div class="kv"><div class="k">Lead owner</div><div class="v">Not set</div></div>';
  await P.answer({ ok: true, j: { ok: true, message: 'Lead plan saved.', leadPlan: blockFor(lead2, saved), leadOwner: 'Melanie', noted: false } });
  assert.equal(P.rec.loads, 0, 'no load() after a save');
  assert.equal(P.rec.updates, 0, 'no Updates reload after a plain save');
  assert.equal(P.rec.renders, rendersBefore, 'never the whole page (render() would put back older invite text, consultant, "invite sent")');
  assert.equal(text(P.$('c-status')), 'Booking status Not Yet Lead owner Melanie', 'the status card follows the new owner');
  assert.equal(P.sb.LEAD_DETAIL.leadOwner, 'Melanie');
  assert.equal(text(P.$('lead-owner-ro')), 'Melanie', 'the read-only owner follows the answer');
  assert.ok(!text(P.btn('lq-urg', 'urgent')).includes('suggested'), 'saved values carry no tag');
  assert.equal(text(P.$('lq-summary')), 'Urgent + ready Next: Consultation — Melanie, due 2026-12-09');
  assert.match(text(P.$('lq-foot')), /^Last saved by Melanie · 2026-12-08 10:00$/);
});

test('the forced review: the red box names each reason with its date; Urgent and Standard wait; "I have reviewed it" saves once', async () => {
  const P = page();
  const lead = { ...BASE, priority: 'Medium', deadlineDate: '2026-05-01', leadOwner: 'Arpit' };
  P.show(detail(lead, ''));
  const box = text(P.$('lq-rev'));
  assert.match(box, /^Needs a person’s review: Deadline date 2026-05-01 \(passed\)\. A person must review this lead before choosing Urgent or Standard\./);
  assert.ok(off(P.btn('lq-urg', 'urgent')) && off(P.btn('lq-urg', 'standard')) && !off(P.btn('lq-urg', 'review')));
  assert.ok(pressed(P.btn('lq-urg', 'review')), 'shown as needing a review');
  assert.match(text(P.$('lq-summary')), /Review needed/);
  // a press on a disabled button does nothing
  P.click(P.btn('lq-urg', 'urgent'));
  assert.ok(pressed(P.btn('lq-urg', 'review')));
  // a plain save while the review is open never stores the forced review
  P.click(P.btn('lq-rdy', 'future'));
  assert.equal(P.sb.LQ.payload().urgency, undefined);
  // the review
  P.click(P.$('lq-rev').querySelector('[data-lq-review]'));
  assert.equal(P.rec.dialogs.length, 1);
  const d = P.rec.dialogs[0];
  assert.match(text(d.box), /Deadline date 2026-05-01 \(passed\)/);
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.msgs['lq-dlg-msg'], { cls: 'err', t: 'Choose Urgent or Standard.' });
  P.click(d.box.querySelector('[data-lq-v="standard"]'));
  assert.ok(d.dirty, 'a choice made: an outside click keeps the pop-up');
  d.box.querySelector('[data-go]').onclick();
  assert.deepEqual(P.rec.actions.pop(), { action: 'leadPlanClearReview', value: { rev: 0, to: 'standard', sig: 'dl:2026-05-01' }, msgId: 'lq-dlg-msg' },
    'the reasons shown go with the clear: one added since is refused');
  assert.ok(d.busy, 'no closing while saving');
  const cell = R.serialize(R.mergeClearReview({ v: 1, rev: 0 }, lead, 'standard', 'Melanie', '2026-12-08T15:00:00Z'));
  await P.answer({ ok: true, j: { ok: true, message: 'Review done. Urgency set to Standard.', leadPlan: blockFor({ ...lead, leadPlan: cell }, cell), leadOwner: 'Arpit', noted: true } });
  assert.ok(d.closed);
  assert.equal(P.rec.loads, 0, 'no load()');
  assert.equal(P.rec.updates, 1, 'the note shows: the Updates reload once');
  assert.equal(text(P.$('lq-rev')), 'Reviewed by Melanie · 2026-12-08');
  assert.ok(pressed(P.btn('lq-urg', 'standard')) && !off(P.btn('lq-urg', 'urgent')));
  assert.equal(P.rec.msgs['lq-msg'].t, 'Review done. Urgency set to Standard.');
});

test('not signed in with Monday: every control is disabled with the sign-in link; a 401 on Save keeps the choices and shows it', async () => {
  const P = page({ viewer: { signedIn: false, name: '' } });
  P.show(detail({ ...BASE, priority: 'High' }, ''));
  for (const id of ['lq-urg', 'lq-rdy', 'lq-next']) for (const b of P.btns(id)) assert.ok(off(b), `${id} ${b.getAttribute('data-lq-v')}`);
  assert.ok(P.$('lq-person').disabled && P.$('lq-due').disabled && P.$('lq-save').disabled);
  const a = P.$('lq-state').querySelector('a');
  assert.equal(text(a), 'Sign in with Monday to fill this in');
  assert.equal(a.getAttribute('href'), '/q/auth/monday?returnTo=%2Fadmin%2Flead%2F501');
  assert.equal(P.$('lq-sugg').querySelectorAll('[data-lq-use]').length, 0, 'no Use button');
  P.click(P.$('lq-save'));
  assert.equal(P.rec.actions.length, 0);

  // signed in at first, then the sign-in ran out
  const Q = page();
  Q.show(detail({ ...BASE, priority: 'High' }, ''));
  Q.click(Q.btn('lq-rdy', 'ready'));
  Q.$('lq-due').value = '2026-12-10';
  Q.click(Q.$('lq-save'));
  await Q.answer({ ok: false, j: { error: 'Sign in with Monday to save the lead plan.', loginUrl: '/q/auth/monday' } });
  assert.equal(Q.sb.TDOT_BL.viewer, null, 'the shared viewer is asked again next time');
  assert.equal(text(Q.$('lq-state').querySelector('a')), 'Sign in with Monday to fill this in');
  assert.ok(pressed(Q.btn('lq-rdy', 'ready')), 'the choices are kept');
  assert.equal(Q.$('lq-due').value, '2026-12-10');
  assert.equal(Q.rec.loads, 0);
});

test('a lead that moved on (booked, retainer, case, Not Wanted): the box is read-only with the plain line, no Save', () => {
  for (const lead of [{ ...BASE, bookingStatus: 'Booked' }, { ...BASE, outcome: 'Not Wanted' }, { ...BASE, retainerSigned: '2026-12-01' }]) {
    const P = page();
    const cell = R.serialize({ v: 1, rev: 2, u: { val: 'standard', by: 'Arpit', at: '2026-12-01T15:00:00Z' } });
    P.show(detail(lead, cell));
    assert.equal(text(P.$('lq-state')), 'This lead has moved on (booked, retainer, case, or Not Wanted) — the plan is kept as it was.');
    assert.equal(P.$('lq-save').style.display, 'none');
    for (const b of P.btns('lq-urg')) assert.ok(off(b));
    assert.ok(pressed(P.btn('lq-urg', 'standard')), 'the plan as it was');
    assert.equal(text(P.$('lq-sugg')), '');
    assert.ok(!/Not classified|Review needed|Missing/.test(text(P.$('lq-summary'))));
    // the owner: the old select + Save owner instead of the read-only text (Faran PA-Q1 = A)
    assert.equal(P.$('lead-owner-edit').style.display, '');
    assert.equal(P.$('lead-owner-ro-wrap').style.display, 'none');
  }
  const Q = page();
  Q.show(detail({ ...BASE }, ''));
  assert.equal(Q.$('lead-owner-edit').style.display, 'none', 'an open lead: no old select');
  assert.equal(Q.$('lead-owner-ro-wrap').style.display, '');
  assert.equal(text(Q.$('lead-owner-ro-hint')), 'Change it in the Lead plan box at the top of the page (Who does it).', 'an open lead: the box');
  // the moved-on wording is gone from the page
  assert.ok(!Q.html.includes('so the owner is not changed on this page'));
});

test('the owner on a lead that moved on: the old select saves through saveLeadOwner, and after the reload every owner line shows the new one', async () => {
  const P = page();
  const run = P.html.slice(P.html.indexOf('var OWNER_DIRTY=false'), P.html.indexOf('startClock(); checkApiStatus(); load();'));
  vm.runInContext(run, P.sb);
  P.sb.render = (d) => { P.sb.hydrateOwnerLocation(d); P.sb.hydrateLeadPlan(d); };
  P.$('c-status').innerHTML = '<div class="kv"><div class="k">Lead owner</div><div class="v">x</div></div>';
  const lead = { ...BASE, bookingStatus: 'Booked', leadOwner: 'Arpit' };
  P.show(detail(lead, ''));
  const sel = P.$('lead-owner');
  assert.equal(sel.value, 'Arpit', 'the old select is filled by its own script');
  assert.equal(P.$('lq-card').style.display, 'none', 'moved on with no plan saved: no box (Faran X1 = A)');
  assert.equal(P.$('lq-person').value, 'Arpit');
  assert.ok(P.$('lq-person').disabled, 'Who does it stays read-only in the (hidden) box');
  sel.value = 'Prajawal'; sel.dispatchEvent({ type: 'change', target: sel });
  P.$('btn-lead-owner').onclick();
  assert.deepEqual(P.rec.actions.map(plain), [{ action: 'saveLeadOwner', value: 'Prajawal', msgId: 'lead-owner-msg' }]);
  await P.answer({ ok: true, j: { ok: true, message: 'Lead owner: Prajawal.', leadOwner: 'Prajawal' } });
  assert.equal(P.rec.loads, 1, 'the page loads the lead again');
  assert.equal(P.rec.updates, 1);
  // the reload
  P.show(detail({ ...lead, leadOwner: 'Prajawal' }, ''));
  assert.equal(sel.value, 'Prajawal');
  assert.equal(P.$('lq-person').value, 'Prajawal', 'the box shows the new owner');
  assert.equal(text(P.$('c-status').querySelector('.v')), 'Prajawal', 'the Lead status card line');
  assert.equal(P.$('lead-owner-edit').style.display, '');
  // an open lead on the same page: the text again, never the select
  P.show(detail({ ...BASE, leadOwner: 'Prajawal' }, ''));
  assert.equal(P.$('lead-owner-edit').style.display, 'none');
  assert.equal(text(P.$('lead-owner-ro')), 'Prajawal');
});

test('the old Save owner refused with use-plan (the lead was reopened meanwhile): the page loads the lead again and the box comes back', async () => {
  const P = page();
  const run = P.html.slice(P.html.indexOf('var OWNER_DIRTY=false'), P.html.indexOf('startClock(); checkApiStatus(); load();'));
  assert.ok(run.includes(UI.OWNER_USE_PLAN_JS), 'switched on: the Save owner answer handles use-plan');
  assert.doesNotMatch(UI.OWNER_USE_PLAN_JS, /[`\\]|\$\{/, 'it sits in a template literal');
  vm.runInContext(run, P.sb);
  P.sb.render = (d) => { P.sb.hydrateOwnerLocation(d); P.sb.hydrateLeadPlan(d); };
  const lead = { ...BASE, bookingStatus: 'Booked', leadOwner: 'Arpit' };
  P.show(detail(lead, ''));
  assert.equal(P.$('lq-card').style.display, 'none', 'moved on, no plan: no box');
  const sel = P.$('lead-owner');
  sel.value = 'Prajawal'; sel.dispatchEvent({ type: 'change', target: sel });
  P.$('btn-lead-owner').onclick();
  await P.answer({ ok: false, j: { error: 'Change the person in the Lead plan box.', code: 'use-plan' } });
  assert.equal(P.rec.loads, 1, 'the page loads the lead again');
  assert.equal(P.rec.updates, 0, 'nothing was written, so the Updates box is not reloaded');
  // the reload: the lead is open again — the box shows, the old select goes, and the select is no longer "being edited"
  P.show(detail({ ...BASE, leadOwner: 'Arpit' }, ''));
  assert.notEqual(P.$('lq-card').style.display, 'none', 'the box is back');
  assert.equal(P.$('lead-owner-edit').style.display, 'none');
  assert.equal(P.$('lead-owner-ro-wrap').style.display, '');
  assert.equal(text(P.$('lead-owner-ro')), 'Arpit');
  assert.equal(sel.value, 'Arpit', 'the select follows the lead again (not left on the refused pick)');
  // any other refusal: no reload (as before)
  P.show(detail(lead, ''));
  P.$('btn-lead-owner').onclick();
  await P.answer({ ok: false, j: { error: 'Internal server error' } });
  assert.equal(P.rec.loads, 1, 'no reload for another error');
});

test('a plan cell that cannot be read: the owner follows the lead itself, as the server does (booked → select; open → text)', () => {
  const P = page();
  P.show(detail({ ...BASE, bookingStatus: 'Booked' }, '{"v":9,"rev":1}'));
  assert.equal(P.$('lead-owner-edit').style.display, '');
  assert.equal(P.$('lead-owner-ro-wrap').style.display, 'none');
  const Q = page();
  Q.show(detail({ ...BASE }, '{"v":9,"rev":1}'));
  assert.equal(Q.$('lead-owner-edit').style.display, 'none');
  assert.equal(text(Q.$('lead-owner-ro-hint')), 'The owner cannot be changed on this page for now.');
});

test('a plan that could not be read: read-only, the plain line, never shown as "not classified"', () => {
  const P = page();
  P.show(detail({ ...BASE }, '{"v":9,"rev":1}'));
  assert.equal(text(P.$('lq-state')), 'This lead’s plan could not be read. Nothing was changed.');
  assert.equal(P.$('lq-save').style.display, 'none');
  assert.equal(text(P.$('lq-summary')), 'The lead plan could not be read');
});

test('someone else changed the plan: the page says so and loads the lead again (the one reload)', async () => {
  const P = page();
  const cell = R.serialize({ v: 1, rev: 3, u: { val: 'standard', by: 'Arpit', at: '2026-12-01T15:00:00Z' }, r: { val: 'future', by: 'Arpit', at: '2026-12-01T15:00:00Z' },
    n: { val: 'nurture', due: '2026-12-20', by: 'Arpit', at: '2026-12-01T15:00:00Z' } });
  P.show(detail({ ...BASE, leadOwner: 'Arpit' }, cell));
  P.click(P.btn('lq-rdy', 'ready'));
  P.click(P.$('lq-save'));
  assert.equal(P.rec.actions[0].value.rev, 3);
  await P.answer({ ok: false, j: { error: 'Changed by Prajawal at 3:02 pm — reload to see it. Nothing was saved.', code: 'stale', clash: { by: 'Prajawal', at: '2026-12-08 15:02' } } });
  assert.deepEqual(P.rec.msgs['lq-msg'], { cls: 'err', t: 'Someone else changed this lead’s plan just now — the page has been refreshed.' });
  assert.equal(P.rec.loads, 1);
  assert.equal(P.sb.LQ.state().dirty, false, 'the next load draws the saved plan');
});

test('half-made choices survive a redraw (an Outcome save elsewhere on the page) and keep the rev they were made on', () => {
  const P = page();
  const c1 = R.serialize({ v: 1, rev: 1, u: { val: 'standard', by: 'Arpit', at: '2026-12-01T15:00:00Z' } });
  P.show(detail({ ...BASE }, c1));
  P.click(P.btn('lq-rdy', 'info'));
  const c2 = R.serialize({ v: 1, rev: 2, u: { val: 'urgent', by: 'Anna', at: '2026-12-08T14:00:00Z' } });
  P.show(detail({ ...BASE }, c2));
  assert.ok(pressed(P.btn('lq-urg', 'standard')) && pressed(P.btn('lq-rdy', 'info')));
  assert.equal(P.sb.LQ.payload().rev, 1, 'a save is refused as stale, never overwrites Anna');
  // Standard + Information needed: only "Get the missing information" (Close only with closing on)
  assert.deepEqual(P.btns('lq-next').map((b) => b.getAttribute('data-lq-v')), ['getinfo']);
  assert.ok(pressed(P.btn('lq-next', 'getinfo')) && text(P.btn('lq-next', 'getinfo')).includes('suggested'));
});

test('an overdue lead changes its urgency without moving its date; a saved step that no longer fits must be chosen again', () => {
  const P = page();
  const cell = R.serialize({ v: 1, rev: 4, u: { val: 'standard', by: 'Arpit', at: '2026-11-01T15:00:00Z' }, r: { val: 'ready', by: 'Arpit', at: '2026-11-01T15:00:00Z' },
    n: { val: 'consultation', due: '2026-12-01', by: 'Arpit', at: '2026-11-01T15:00:00Z' } });
  P.show(detail({ ...BASE, leadOwner: 'Melanie' }, cell));
  assert.match(text(P.$('lq-summary')), /^Standard \+ ready Next: Consultation — Melanie, due 2026-12-01 Overdue/);
  P.click(P.btn('lq-urg', 'urgent'));
  const p = plain(P.sb.LQ.payload());
  assert.deepEqual(p, { rev: 4, urgency: 'urgent', readiness: 'ready', next: 'consultation' }, 'no due, no person: unchanged');
  assert.equal(P.sb.LQ.check(p), null);
  // Standard + Information needed: Consultation no longer fits
  P.click(P.btn('lq-urg', 'standard'));
  P.click(P.btn('lq-rdy', 'info'));
  assert.ok(pressed(P.btn('lq-next', 'getinfo')), 'the fitting step is suggested instead');
  P.$('lq-due').value = '2026-12-02';
  assert.deepEqual(plain(P.sb.LQ.check(P.sb.LQ.payload())), { msg: 'Choose today or a later day.', focus: 'lq-due' });
});

test('"Why this priority": the reasons, then the AI\'s view only when it disagrees', () => {
  const P = page();
  P.show(detail({ ...BASE, priority: 'High' }, '', { priorityReasons: 'High: refusal in the last year', aiTierOpinion: 'Medium', aiDisagrees: true }));
  assert.equal(text(P.$('lq-why')), 'High: refusal in the last year The AI’s view: Medium');
  P.show(detail({ ...BASE, priority: 'High' }, '', { priorityReasons: 'High: refusal', aiTierOpinion: 'High', aiDisagrees: false }));
  assert.equal(text(P.$('lq-why')), 'High: refusal');
  P.show(detail({ ...BASE }, '', {}));
  assert.equal(text(P.$('lq-why')), 'No priority reasons recorded.');
  assert.equal(UI.lqWhyHtml({ priorityReasons: '<b>x</b>' }), '<div class="longtext">&lt;b&gt;x&lt;/b&gt;</div>');
});

test('the summary line: review needed, missing basics, the lane words', () => {
  const lead = { ...BASE, phone: '', statusExpiry: '', deadlineDate: '2027-01-10', leadOwner: '' };
  const b = blockFor(lead, '');
  assert.equal(UI.lqSummaryHtml(b, UI.LQ_WORDS).replace(/<[^>]+>/g, ''), 'Not classified yet: fill in the Lead plan below Review needed Missing: phone, status expiry');
  const cell = R.serialize({ v: 1, rev: 1, u: { val: 'standard', by: 'A', at: '2026-12-01T15:00:00Z' }, r: { val: 'future', by: 'A', at: '2026-12-01T15:00:00Z' } });
  const b2 = blockFor({ ...BASE }, cell);
  assert.equal(UI.lqSummaryHtml(b2, UI.LQ_WORDS), '<span class="chip blue">Future potential</span> <span class="lq-next">Next: not chosen yet</span>');
  assert.equal(UI.lqLaneClass('orange'), 'amber');
  assert.equal(UI.lqLaneClass('info'), 'grey');
});

test('the suggested person (NQ1 = A): previous clients look up their old file — a known link, a possible match, or the words alone', () => {
  const prev = { ...BASE, relationshipWithTdot: PREVIOUS };
  assert.equal(R.clientKind(prev), 'previous', 'the made-up lead is a previous client by Reporting\'s rule');
  // the old case named on the lead
  const P = page();
  P.show(detail({ ...prev, previousCaseRef: '2025-SP-010' }, ''));
  const s1 = P.$('lq-sugg');
  assert.match(text(s1), /^Suggested: A previous client — look up their old file on Client Master Open their old file$/);
  assert.equal(s1.querySelector('a').getAttribute('href'), '/admin/case/2025-SP-010');
  assert.equal(s1.querySelectorAll('[data-lq-use]').length, 0, 'nobody to "Use"');
  // only a same-email row that became a client, in the shared copy as it is
  const { CONTACT } = require('../src/services/leadSnapshot');
  const copy = { leads: [{ id: '77', clientMasterItemId: '5', createdAt: '2024-01-01', [CONTACT]: { email: 'test.person@example.com', phone: '' } }] };
  P.show(detail(prev, '', { _opts: { copy } }));
  assert.match(text(P.$('lq-sugg')), /Possible match$/);
  assert.equal(P.$('lq-sugg').querySelector('a').getAttribute('href'), '/admin/lead/77');
  // a previous client who also filled in "Which service or file type" is still a previous client (review 12-08)
  P.show(detail({ ...prev, existingFileType: 'PGWP', priority: 'Medium' }, '', { _opts: { copy } }));
  assert.match(text(P.$('lq-sugg')), /^Suggested: A previous client — look up their old file on Client Master Possible match$/);
  // nothing known
  P.show(detail(prev, ''));
  assert.equal(text(P.$('lq-sugg')), 'Suggested: A previous client — look up their old file on Client Master');
  // an existing client with an open case keeps the case officer
  P.show(detail({ ...BASE, priority: 'Existing Client' }, ''));
  assert.equal(text(P.$('lq-sugg')), 'Suggested: Their case officer — open the case');
  // the client account id is never on the page
  assert.ok(!P.html.includes('clientAccountId') && !P.html.includes('Client Account Id'));
});

test('two suggested people get one Use button each; a name not on the roster is never offered', () => {
  const html = UI.lqSuggHtml({ kind: 'person', names: ['Prajawal', 'Arpit'], text: 'Keeps in touch with future clients' }, true);
  assert.ok(html.includes('Suggested: Prajawal or Arpit — Keeps in touch with future clients'));
  assert.ok(html.includes('data-lq-use="Prajawal">Use Prajawal</button>') && html.includes('data-lq-use="Arpit">Use Arpit</button>'));
  const P = page();
  P.show(detail({ ...BASE }, ''));
  const fake = new El('button', { attrs: { 'data-lq-use': 'Not A Person' } });
  P.$('lq-sugg').appendChild(fake);
  P.click(fake);
  assert.equal(P.$('lq-person').value, '', 'only names in the list');
});

// ── The Webinar email's consent warning (A-Q12) ──────────────────────────────

test('the Webinar card warns that no marketing consent is recorded — only with the Lead plan on; the send is not blocked', () => {
  const on = panel(() => adminLeads.buildLeadDetailHTML('501'));
  const offHtml = withEnv({ mode: null, col: '' }, () => adminLeads.buildLeadDetailHTML('501'));
  assert.ok(on.includes('<div id="inv-webinar" style="display:none">\n            ' + UI.WEB_CONSENT_HTML));
  assert.ok(on.includes('No marketing consent is recorded for this client — the website form does not ask for it yet. You can still send the webinar email.'));
  assert.ok(on.includes("else WEB_DIRTY=false;\n  " + UI.WEB_CONSENT_RENDER_JS));
  assert.ok(on.includes(":'Email this client the webinar invitation with this message?';\n  " + UI.WEB_CONSENT_ASK_JS));
  assert.ok(!offHtml.includes('web-consent') && !offHtml.includes('marketing consent'));
  // the two lines, run: consent null → the box shows and the question says so
  const box = { style: { display: 'none' } };
  const sb = { document: { getElementById: () => box }, WEBINAR: { consent: null }, ask: 'Send?' };
  vm.runInNewContext(UI.WEB_CONSENT_RENDER_JS + UI.WEB_CONSENT_ASK_JS, sb);
  assert.equal(box.style.display, '');
  assert.equal(sb.ask, 'Send? (no marketing consent recorded)');
  const sb2 = { document: { getElementById: () => box }, WEBINAR: { consent: true }, ask: 'Send?' };
  vm.runInNewContext(UI.WEB_CONSENT_RENDER_JS + UI.WEB_CONSENT_ASK_JS, sb2);
  assert.equal(box.style.display, 'none');
  assert.equal(sb2.ask, 'Send?');
});

test('the lead detail sends consent: null on the Webinar email only with the Lead plan on', async () => {
  const portal = require('../src/services/consultantPortalService');
  const leadService = require('../src/services/leadService');
  const mondayApi = require('../src/services/mondayApi');
  const web = require('../src/services/webinarEmailService');
  const keep = [[leadService, 'getLead'], [mondayApi, 'query'], [web, 'lastSent'], [require('../src/services/consultPriceService'), 'ensureFresh'],
    [require('../src/services/blacklistService'), 'check'], [LP.io, 'copy']].map(([o, k]) => [o, k, o[k]]);
  leadService.getLead = async () => ({ ...BASE, webinar: 'Yes', inviteMessage: 'x' });
  mondayApi.query = async () => ({});
  web.lastSent = async () => '';
  require('../src/services/consultPriceService').ensureFresh = async () => {};
  require('../src/services/blacklistService').check = async () => ({ checked: false, hit: false, matchedOn: [], entries: [] });
  LP.io.copy = () => null;
  try {
    const run = (mode, col) => {
      const kc = board.columns.leadPlan, km = process.env.LEAD_QUALIFY;
      board.columns.leadPlan = col; if (mode == null) delete process.env.LEAD_QUALIFY; else process.env.LEAD_QUALIFY = mode;
      return portal.getLeadDetail('501').finally(() => { board.columns.leadPlan = kc; if (km === undefined) delete process.env.LEAD_QUALIFY; else process.env.LEAD_QUALIFY = km; });
    };
    const offD = await run(null, '');
    assert.ok(offD.webinarEmail && !('consent' in offD.webinarEmail));
    assert.ok(!('leadMovedOn' in offD), 'off: no leadMovedOn');
    const onD = await run('panel', COL);
    assert.equal(onD.webinarEmail.consent, null);
    assert.equal(onD.leadMovedOn, false, 'an open lead');
    leadService.getLead = async () => ({ ...BASE, bookingStatus: 'Booked' });
    assert.equal((await run('panel', COL)).leadMovedOn, true, 'a booked lead has moved on');
  } finally { for (const [o, k, v] of keep) o[k] = v; }
});

// ── "Who does it" follows the choices in the box (the server works each choice out; nothing is saved by it) ──

test('the suggestion follows the urgency / readiness / next step being chosen, before Save', () => {
  const b = blockFor({ ...BASE }, '', { routed: 'Shafoli Kapur' });
  const at = (k) => (b.suggestedByChoice[k] == null ? null : b.suggestions[b.suggestedByChoice[k]]);
  assert.equal(at('||'), null, 'nothing chosen: nobody');
  assert.deepEqual(at('urgent|ready|'), { kind: 'person', names: ['Melanie'], text: 'Books the consultation' });
  assert.deepEqual(at('standard|future|'), { kind: 'person', names: ['Prajawal', 'Arpit'], text: 'Keeps in touch with future clients' });
  assert.deepEqual(at('urgent|info|'), { kind: 'routed', names: ['Shafoli Kapur'], text: 'Needs a consultant to look first' });
  assert.equal(new Set(b.suggestions.map((x) => JSON.stringify(x))).size, b.suggestions.length, 'each listed once');
  // a forced review: the box shows "Human review required" — the consultant looks first
  const r = blockFor({ ...BASE, deadlineDate: '2027-01-10' }, '', { routed: 'Shafoli Kapur' });
  assert.equal(r.suggestions[r.suggestedByChoice['review||']].kind, 'routed');
  // an existing client: the case officer, whatever is chosen
  const e = blockFor({ ...BASE, priority: 'Existing Client' }, '');
  assert.equal(e.suggestions.length, 1);
  assert.equal(e.suggestions[0].kind, 'officer');
  // on the page
  const P = page();
  P.show(detail({ ...BASE }, ''));
  assert.equal(text(P.$('lq-sugg')), '');
  P.click(P.btn('lq-urg', 'standard'));
  P.click(P.btn('lq-rdy', 'future'));
  assert.match(text(P.$('lq-sugg')), /^Suggested: Prajawal or Arpit — Keeps in touch with future clients Use Prajawal Use Arpit$/);
  P.click(P.$('lq-sugg').querySelector('[data-lq-use="Arpit"]'));
  assert.equal(P.$('lq-person').value, 'Arpit');
  assert.equal(P.rec.actions.length, 0);
});

test('a slip inside the box never stops the rest of the lead page from drawing (hydrateLeadPlan catches it)', () => {
  const p = page();
  const warned = [];
  p.sb.console = { warn: (m) => warned.push(String(m)) };
  p.sb.LQ.hydrate = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => p.sb.hydrateLeadPlan({ leadPlan: {}, leadOwner: 'Arpit', priorityReasons: 'High: refusal' }));
  assert.deepEqual(warned, ['Lead plan box: boom']);
  // the owner and the priority reasons still show; only the box is hidden (review 12-08)
  assert.equal(text(p.$('lead-owner-ro')), 'Arpit');
  assert.equal(text(p.$('lq-why')), 'High: refusal');
  assert.equal(p.$('lq-card').style.display, 'none');
  assert.notEqual(p.$('lq-row').style.display, 'none');
});

test('no box data on the detail (the server left it out after a slip): owner, reasons and the status line still show', () => {
  const P = page();
  P.$('c-status').innerHTML = '<div class="kv"><div class="k">Lead owner</div><div class="v">x</div></div>';
  P.show({ leadId: '501', leadOwner: 'Prajawal', priorityReasons: 'Medium: study permit' });
  assert.equal(text(P.$('lead-owner-ro')), 'Prajawal', 'never "—" while an owner is set');
  assert.equal(text(P.$('lead-owner-ro-hint')), 'The owner cannot be changed on this page for now.');
  assert.equal(text(P.$('lq-why')), 'Medium: study permit');
  assert.equal(P.$('lq-card').style.display, 'none');
  assert.equal(text(P.$('lq-summary')), '');
  assert.equal(P.$('lead-owner-edit').style.display, 'none', 'an open lead (or not known): the text');
  // no box data on a lead that has moved on: the old select still shows (leadMovedOn comes apart from the box)
  P.show({ leadId: '501', leadOwner: 'Prajawal', leadMovedOn: true });
  assert.equal(P.$('lead-owner-edit').style.display, '');
  assert.equal(P.$('lead-owner-ro-wrap').style.display, 'none');
  // a later load with the data: the box is back
  P.show(detail({ ...BASE, leadOwner: 'Prajawal' }, ''));
  assert.equal(P.$('lq-card').style.display, '');
});

test('the box script did not start (LQ null): hydrateLeadPlan still shows the owner and the reasons', () => {
  const html = panel(() => adminLeads.buildLeadDetailHTML('501'));
  const doc = parseHtml(html).document;
  const sb = { document: doc, console };
  vm.createContext(sb);
  // only the page functions and the hook, with LQ = null
  vm.runInContext(UI.LEAD_PLAN_FUNCTIONS.map((f) => f.toString()).join('\n') + '\nvar LQ = null;\n' + UI.LEAD_PLAN_JS.split('\n').filter((l) => l.startsWith('function hydrateLeadPlan')).join('\n'), sb);
  sb.hydrateLeadPlan({ leadOwner: 'Arpit', priorityReasons: 'Low' });
  assert.equal(text(doc.getElementById('lead-owner-ro')), 'Arpit');
  assert.equal(text(doc.getElementById('lq-why')), 'Low');
  assert.equal(doc.getElementById('lead-owner-edit').style.display, 'none');
  sb.hydrateLeadPlan({ leadOwner: 'Arpit', leadMovedOn: true });
  assert.equal(doc.getElementById('lead-owner-edit').style.display, '', 'moved on: the old select');
});

test('keyboard: after a choice the focus stays on the pressed button (the group is redrawn); in the review pop-up too', () => {
  const P = page();
  P.show(detail({ ...BASE, priority: 'High' }, ''));
  P.click(P.btn('lq-urg', 'standard'));
  assert.equal(FOCUS.el, P.btn('lq-urg', 'standard'), 'the new Standard button has the focus');
  assert.ok(FOCUS.el.parentElement, 'it is on the page, not a removed button');
  P.click(P.btn('lq-rdy', 'future'));
  assert.equal(FOCUS.el, P.btn('lq-rdy', 'future'));
  P.click(P.btn('lq-next', 'assess'));
  assert.equal(FOCUS.el, P.btn('lq-next', 'assess'));
  // the review pop-up
  const R2 = page();
  R2.show(detail({ ...BASE, removalOrder: 'Yes' }, ''));
  R2.click(R2.$('lq-rev').querySelector('[data-lq-review]'));
  const d = R2.rec.dialogs[0];
  R2.click(d.box.querySelector('[data-lq-v="urgent"]'));
  const now = d.box.querySelector('[data-lq-v="urgent"]');
  assert.equal(FOCUS.el, now, 'the focus stays in the pop-up, on the choice');
  assert.equal(now.getAttribute('aria-pressed'), 'true');
});

test('the review box (an alert) is put on the page once — a press elsewhere in the box does not read it out again', () => {
  const P = page();
  P.show(detail({ ...BASE, removalOrder: 'Yes' }, ''));
  const first = P.$('lq-rev').firstChild;
  assert.ok(first && first.getAttribute('role') === 'alert');
  P.click(P.btn('lq-rdy', 'ready'));
  P.click(P.btn('lq-next', 'assess'));
  assert.equal(P.$('lq-rev').firstChild, first, 'the same box, not a new alert');
});

test('the owner changed elsewhere while the box had unsaved choices: Save never puts the old owner back', () => {
  const P = page();
  P.show(detail({ ...BASE, leadOwner: 'Prajawal' }, ''));
  P.click(P.btn('lq-urg', 'urgent'));   // unsaved
  // a deadline save elsewhere loads the lead again: the owner is now Arpit (set in Monday)
  P.show(detail({ ...BASE, leadOwner: 'Arpit' }, ''));
  assert.equal(text(P.$('lead-owner-ro')), 'Arpit');
  assert.equal(P.sb.LQ.payload().person, undefined, 'the select was not touched: no person is sent');
  // a person chosen on purpose goes with the owner the box was filled from: the server refuses it if that moved on
  P.$('lq-person').value = 'Melanie';
  const p = plain(P.sb.LQ.payload());
  assert.equal(p.person, 'Melanie'); assert.equal(p.ownerWas, 'Prajawal');
});

test('a "stale" refusal with no clash (the reasons to review, or the owner, changed): its own words, then the reload', async () => {
  const P = page();
  P.show(detail({ ...BASE, removalOrder: 'Yes' }, ''));
  P.click(P.$('lq-rev').querySelector('[data-lq-review]'));
  const d = P.rec.dialogs[0];
  P.click(d.box.querySelector('[data-lq-v="standard"]'));
  d.box.querySelector('[data-go]').onclick();
  await P.answer({ ok: false, j: { error: 'The reasons to review changed just now. Nothing was saved.', code: 'stale' } });
  assert.deepEqual(P.rec.msgs['lq-msg'], { cls: 'err', t: 'The reasons to review changed just now. Nothing was saved. The page has been refreshed.' });
  assert.equal(P.rec.loads, 1);
  assert.ok(d.closed);
});

// ── Faran 2026-12-08: X1 = A (no box on a moved-on lead with no plan), X2 = A ("current status", "status expiry") ──

test('X1: a lead that moved on with no plan ever saved — no box; "Why this priority", the owner select and the summary stay right', () => {
  for (const lead of [{ ...BASE, bookingStatus: 'Booked' }, { ...BASE, outcome: 'Not Wanted' }, { ...BASE, retainerSigned: '2026-12-01' }]) {
    const P = page();
    P.show(detail({ ...lead, leadOwner: 'Arpit', priority: 'High' }, '', { priorityReasons: 'High: refusal in the last year' }));
    assert.equal(P.sb.LEAD_DETAIL.leadMovedOn, true);
    assert.equal(P.$('lq-card').style.display, 'none', 'the box is hidden');
    assert.ok(P.$('lq-row').classList.contains('lq-solo'), '"Why this priority" takes the whole row');
    assert.notEqual(P.$('lq-row').style.display, 'none');
    assert.notEqual(P.$('lq-why-card').style.display, 'none');
    assert.equal(text(P.$('lq-why')), 'High: refusal in the last year');
    // the old owner select (07e7994) still shows, the read-only text does not
    assert.equal(P.$('lead-owner-edit').style.display, '');
    assert.equal(P.$('lead-owner-ro-wrap').style.display, 'none');
    // the summary line never invites filling in a box that is not there
    assert.equal(text(P.$('lq-summary')), '');
    assert.equal(P.$('lq-summary').querySelectorAll('[data-lq-go]').length, 0);
  }
  assert.ok(!UI.lqHideBox({ state: 'ok', rev: 0, plan: { v: 1, rev: 0 }, duty: { open: true } }), 'an open lead: never hidden');
  assert.ok(UI.lqHideBox({ state: 'ok', rev: 0, plan: { v: 1, rev: 0 }, duty: { open: false } }));
  assert.ok(!UI.lqHideBox({ state: 'ok', rev: 1, plan: { v: 1, rev: 1 }, duty: { open: false } }), 'saved before (rev moved): shown');
  assert.ok(!UI.lqHideBox({ state: 'ok', rev: 0, plan: { v: 1, rev: 0, u: { val: 'standard' } }, duty: { open: false } }), 'a part saved: shown');
  assert.ok(!UI.lqHideBox({ state: 'unread', rev: null, plan: null, duty: { open: false } }), 'could not be read: shown');
  assert.ok(!UI.lqHideBox(null));
});

test('X1: a moved-on lead WITH a saved plan still shows the box read-only; the layout is two cards again', () => {
  const P = page();
  P.show(detail({ ...BASE, bookingStatus: 'Booked' }, ''));
  assert.equal(P.$('lq-card').style.display, 'none');
  const cell = R.serialize({ v: 1, rev: 2, u: { val: 'standard', by: 'Arpit', at: '2026-12-01T15:00:00Z' } });
  P.show(detail({ ...BASE, bookingStatus: 'Booked' }, cell));
  assert.equal(P.$('lq-card').style.display, '');
  assert.ok(!P.$('lq-row').classList.contains('lq-solo'));
  assert.equal(text(P.$('lq-state')), 'This lead has moved on (booked, retainer, case, or Not Wanted) — the plan is kept as it was.');
  assert.equal(P.$('lq-save').style.display, 'none');
  assert.ok(pressed(P.btn('lq-urg', 'standard')));
  for (const b of P.btns('lq-urg')) assert.ok(off(b));
  // the CSS puts "Why this priority" across the row only while the box is hidden
  assert.ok(UI.LEAD_PLAN_CSS.includes('.lq-row.lq-solo { grid-template-columns:minmax(0,1fr); }'));
});

test('X1: a moved-on lead whose plan cell cannot be read still shows the box with its could-not-read line', () => {
  const P = page();
  P.show(detail({ ...BASE, bookingStatus: 'Booked' }, '{"v":9,"rev":1}'));
  assert.equal(P.$('lq-card').style.display, '');
  assert.ok(!P.$('lq-row').classList.contains('lq-solo'));
  assert.equal(text(P.$('lq-state')), 'This lead’s plan could not be read. Nothing was changed.');
  assert.equal(text(P.$('lq-summary')), 'The lead plan could not be read');
});

test('X1: an open lead with nothing saved keeps the box and the "Not classified yet" link that scrolls to it', () => {
  const P = page();
  P.show(detail({ ...BASE }, ''));
  assert.equal(P.$('lq-card').style.display, '');
  assert.ok(!P.$('lq-row').classList.contains('lq-solo'));
  assert.equal(P.$('lead-owner-edit').style.display, 'none');
  const go = P.$('lq-summary').querySelector('[data-lq-go]');
  assert.ok(go && text(go) === 'Not classified yet: fill in the Lead plan below');
  P.click(go);
  assert.equal(P.rec.scrolled, 1);
  // the same page, the lead then moves on (no plan saved): the box goes, a stray click scrolls nowhere
  P.show(detail({ ...BASE, bookingStatus: 'Booked' }, ''));
  assert.equal(P.$('lq-card').style.display, 'none');
  P.$('lq-summary').innerHTML = '<button type="button" class="lq-go" data-lq-go="1">x</button>';
  P.click(P.$('lq-summary').querySelector('[data-lq-go]'));
  assert.equal(P.rec.scrolled, 1, 'never scrolls to a hidden box');
  // and back to open: the box is back
  P.show(detail({ ...BASE }, ''));
  assert.equal(P.$('lq-card').style.display, '');
  assert.ok(!P.$('lq-row').classList.contains('lq-solo'));
});

test('X2: the "Missing" pill says "current status" and "status expiry", in the basics order', () => {
  const b = blockFor({ ...BASE, currentStatus: '', statusExpiry: '' }, '');
  assert.deepEqual(b.duty.basics, ['Current status', 'Status expiry']);
  assert.equal(UI.lqSummaryHtml(b, UI.LQ_WORDS).replace(/<[^>]+>/g, ''), 'Not classified yet: fill in the Lead plan below Missing: current status, status expiry');
  const P = page();
  P.show(detail({ ...BASE, phone: '', currentStatus: '', statusExpiry: '' }, ''));
  assert.match(text(P.$('lq-summary')), /Missing: phone, current status, status expiry$/);
  const c = blockFor({ ...BASE, currentStatus: '' }, '');
  assert.match(UI.lqSummaryHtml(c, UI.LQ_WORDS), /Missing: current status<\/span>$/);
});

// Round 2 Part B step 3 (2026-12-09): with LEAD_QUALIFY=on the summary line starts with the lane chip; panel is unchanged.
test('the summary line with LEAD_QUALIFY=on: the lane chip also before "Not classified yet" when the lane is known; classified and panel lines unchanged', () => {
  const cell = R.serialize({ v: 1, rev: 1, u: { val: 'urgent', by: 'A', at: '2026-12-01T15:00:00Z' }, r: { val: 'ready', by: 'A', at: '2026-12-01T15:00:00Z' } });
  const b = blockFor({ ...BASE }, cell);
  assert.equal(UI.lqSummaryHtmlOn(b, UI.LQ_WORDS), UI.lqSummaryHtml(b, UI.LQ_WORDS), 'classified: the chip is already there');
  const none = blockFor({ ...BASE }, '');
  assert.ok(none.duty.open);
  const forced = { ...none, lane: 'orange' };   // e.g. a forced review: lane known, nothing classified
  assert.equal(UI.lqSummaryHtmlOn(forced, UI.LQ_WORDS), '<span class="chip amber">Urgent + unclear</span> ' + UI.lqSummaryHtml(forced, UI.LQ_WORDS));
  assert.equal(UI.lqSummaryHtmlOn({ ...none, lane: '' }, UI.LQ_WORDS), UI.lqSummaryHtml({ ...none, lane: '' }, UI.LQ_WORDS), 'no lane: the panel line');
  assert.equal(UI.lqSummaryHtmlOn({ ...forced, duty: { ...none.duty, open: false } }, UI.LQ_WORDS), UI.lqSummaryHtml({ ...forced, duty: { ...none.duty, open: false } }, UI.LQ_WORDS), 'moved on: the panel line');
  assert.ok(UI.LEAD_PLAN_ON_JS.includes('var lqSummaryHtmlOff = lqSummaryHtml;') && UI.LEAD_PLAN_ON_JS.includes('lqSummaryHtml = lqSummaryHtmlOn;'));
  assert.ok(!UI.LEAD_PLAN_ON_JS.includes('`') && !UI.LEAD_PLAN_ON_JS.includes('${') && !UI.LEAD_PLAN_ON_JS.includes('\\'));
  const pPanel = withEnv({ mode: 'panel', col: COL }, () => adminLeads.buildLeadDetailHTML('501'));
  const pOn = withEnv({ mode: 'on', col: COL }, () => adminLeads.buildLeadDetailHTML('501'));
  assert.equal(pOn.split(UI.LEAD_PLAN_ON_JS).length, 2);
  // the on page = the panel page with the box script built for Part B (the summary swap and the closing swaps, B-close)
  assert.equal(pOn.replace(UI.leadPlanJs({ on: true, close: false }), () => UI.LEAD_PLAN_JS), pPanel, 'the on page = the panel page + the Part B box script only');
  assert.ok(!pPanel.includes('lqSummaryHtmlOn'));
});
