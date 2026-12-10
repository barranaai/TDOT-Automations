'use strict';

// ANSWER A1 = B (build spec leads-category-tabs-build-spec-v1 §13; Faran, 2026-12-10, "go with B"):
//   "A lead has a deadline warning. A staff member presses 'I have reviewed it' and marks it Urgent, but does not fill in
//    the rest of the Lead plan. … It stays under 'Urgent + unclear' until its plan is finished. A lead a person has just
//    judged urgent should not fall into the biggest pile. The lead's own page would need the same change so both say
//    the same thing."
// Only with LEAD_QUALIFY=on (leadPlanGate.partB()). This file proves, on made-up leads:
//   - the lead's own page and the Leads list say the same thing with the switch on (the server's block, the real save,
//     the page as served, GET /api/leads through the route);
//   - panel (LIVE) and off: the lead page's block and GET /api/leads are byte for byte what 1bf4213 answers
//     (sha256 recorded on a clean copy of 1bf4213 with these same inputs);
//   - the lead is still "Plan not finished" and every "Missing" word stays.
// The pure rule is tested in test/leadPlanRules.test.js (lane, duty, listRow, truth-table rows 33 and 40); the list page
// in test/leadsTabsUi.test.js. No network, no Monday.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('crypto');

const { El, parseHtml } = require('./helpers/fakeDom');
const H = require('./helpers/leadListBoard');
const UI = require('../src/routes/leadPlanUi');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const gate = require('../src/services/leadPlanGate');
const portal = require('../src/services/consultantPortalService');
const board = require('../src/data/newLeadsBoard.json');
const adminLeads = require('../src/routes/adminLeads');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const COL = 'long_text_lptest';
const NOW = Date.parse('2026-12-08T15:00:00Z');   // 10:00 in Toronto, 8 Dec 2026
const TODAY = '2026-12-08';
const STAMP = { by: 'Melanie', at: '2026-12-06T15:00:00.000Z' };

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

/** LEAD_QUALIFY as given (null = unset), the column made, closing as given. Back to what it was afterwards. */
function setEnv(mode, close) {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = COL;
  const keep = { LEAD_QUALIFY: process.env.LEAD_QUALIFY, LEAD_CLOSE: process.env.LEAD_CLOSE };
  if (mode == null) delete process.env.LEAD_QUALIFY; else process.env.LEAD_QUALIFY = mode;
  if (close) process.env.LEAD_CLOSE = 'on'; else delete process.env.LEAD_CLOSE;
  return () => {
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    board.columns.leadPlan = keepCol;
  };
}
function withEnv(mode, fn, close) { const back = setEnv(mode, close); try { return fn(); } finally { back(); } }

const BASE = {
  id: '501', fullName: 'Test Person', email: 'test.person@example.com', phone: '4165550101', bookingStatus: 'Not Yet',
  serviceRequired: 'Study Permit', sourceChannel: 'Website', currentStatus: 'Visitor', statusExpiry: '2027-03-01', leadOwner: 'Arpit',
};
const DEADLINE = { deadlineDate: '2027-01-20' };
// The cells as text, exactly as Monday would hold them.
const URGENT_ONLY = '{"v":1,"rev":1,"f":{"by":"Melanie","at":"2026-12-06T15:00:00.000Z"},"u":{"val":"urgent","by":"Melanie","at":"2026-12-06T15:00:00.000Z"}}';
const REVIEWED = '{"v":1,"rev":1,"f":{"by":"Melanie","at":"2026-12-06T15:00:00.000Z"},"u":{"val":"urgent","by":"Melanie","at":"2026-12-06T15:00:00.000Z"},'
  + '"h":{"sig":"dl:2027-01-20","to":"urgent","by":"Melanie","at":"2026-12-06T15:00:00.000Z"}}';
const cellOf = (o) => R.serialize({ v: 1, rev: 1, ...o });

/** The box's data as the server makes it (planBlock), for a made-up lead, under a switch setting. */
function blockFor(mode, lead, cell, close) {
  const keep = LP.io.copy; LP.io.copy = () => null;
  try { return withEnv(mode, () => LP.planBlock({ ...lead, leadPlan: cell }, R.parse(cell), { routedName: 'Shermin', now: NOW }), close); }
  finally { LP.io.copy = keep; }
}
function text(el) {
  const out = [];
  (function walk(n) { if (n.nodeType === 3) out.push(n.textContent); else (n.childNodes || []).forEach(walk); })(el);
  return out.join(' ').replace(/\s+/g, ' ').replace(/ ([.,:;)])/g, '$1').trim();
}

// The lead page's block under LEAD_QUALIFY=panel, recorded on a clean copy of 1bf4213 (what is LIVE) with the very
// inputs of blockFor above (2026-12-10): JSON.stringify(planBlock(...)) → sha256.
const PANEL_BLOCK_SHA_1BF4213 = {
  urgentOnly: '0612dcd96a2235dfcc19381783391f2fe59f86d058d22c4541e4722437c7de30',   // BASE + URGENT_ONLY
  reviewed: '99663b4bf84195ecc078bab9266d9330913359796875948e6fcb9f1b476c0d38',     // BASE + a Deadline Date + REVIEWED
};

test('the two made-up cells are what the app itself writes: "I have reviewed it" = Urgent with nothing else saved, and a save of Urgent alone', () => {
  const lead = { ...BASE, ...DEADLINE };
  assert.equal(R.serialize(R.mergeClearReview({ v: 1, rev: 0 }, lead, 'urgent', STAMP.by, STAMP.at)), REVIEWED);
  assert.equal(R.serialize(R.mergeChange({ v: 1, rev: 0 }, { urgency: 'urgent' }, STAMP.by, STAMP.at)), URGENT_ONLY);
  assert.equal(R.reviewOpen(lead, R.parse(REVIEWED).plan), false, 'the review is cleared');
  assert.equal(R.reviewOpen(lead, R.parse('').plan), true, 'before it, the deadline review was open');
});

test('the lead page\'s block (planBlock): with LEAD_QUALIFY=on the lane is Urgent + unclear; under panel and off it is byte for byte the 1bf4213 block (no lane)', () => {
  for (const [name, lead, cell] of [['urgentOnly', BASE, URGENT_ONLY], ['reviewed', { ...BASE, ...DEADLINE }, REVIEWED]]) {
    const on = blockFor('on', lead, cell), panel = blockFor('panel', lead, cell);
    // on: Urgent + unclear, and still not finished
    assert.deepEqual([on.lane, on.duty.lane, on.effectiveUrgency, on.review.open], ['orange', 'orange', 'urgent', false], name);
    assert.equal(UI.LQ_WORDS.lanes[on.lane], 'Urgent + unclear');
    assert.deepEqual(on.duty.missing, ['readiness', 'next step', 'due date'], name + ': every gap stays');
    assert.deepEqual([on.duty.open, on.duty.triage, on.duty.today], [true, true, false], name + ': still "Plan not finished", not due today');
    // panel (LIVE): what it says today — no lane — and every byte of the block as on 1bf4213
    assert.deepEqual([panel.lane, panel.duty.lane, panel.mode], ['', '', 'panel'], name);
    assert.equal(sha(JSON.stringify(panel)), PANEL_BLOCK_SHA_1BF4213[name], name + ': the panel block is byte for byte 1bf4213\'s');
    // on = the panel block with ONLY the mode and the lane moved (the duty's lane is the same value)
    assert.deepEqual({ ...on, mode: 'panel', lane: '', duty: { ...on.duty, lane: '' } }, panel, name + ': nothing else in the block moves');
    // off / unset (the box is not on the page then; the function itself still answers the old way)
    for (const mode of ['off', null, '', 'yes']) {
      const b = blockFor(mode, lead, cell);
      assert.deepEqual([b.lane, b.duty.lane], ['', ''], name + ' / ' + JSON.stringify(mode));
    }
    // the column gate: LEAD_QUALIFY=on with no Lead plan column is not "on"
    const keep = LP.io.copy; LP.io.copy = () => null;
    const back = setEnv('on'); board.columns.leadPlan = '';
    try { assert.equal(gate.partB(), false); assert.equal(LP.planBlock({ ...lead, leadPlan: cell }, R.parse(cell), { routedName: 'Shermin', now: NOW }).lane, ''); }
    finally { back(); LP.io.copy = keep; }
  }
});

test('with LEAD_QUALIFY=on nothing else moves on the lead page: Standard with no readiness, only readiness, nothing saved, an unreadable cell, a finished plan, a closed lead', () => {
  const same = (words, lead, cell, close) => {
    const on = blockFor('on', lead, cell, close), panel = blockFor('panel', lead, cell, false);
    if (!close) assert.deepEqual({ ...on, mode: 'panel' }, panel, words + ': the on block is the panel block');
    return on;
  };
  assert.equal(same('Standard, no readiness', BASE, cellOf({ u: { val: 'standard' } })).lane, '');
  assert.equal(same('only readiness', BASE, cellOf({ r: { val: 'ready' } })).lane, '');
  assert.equal(same('nothing saved', BASE, '').lane, '');
  assert.deepEqual([same('could not be read', BASE, '{not json').lane, same('could not be read', BASE, '{not json').state], ['', 'unread']);
  assert.equal(same('Urgent + Ready now', BASE, cellOf({ u: { val: 'urgent' }, r: { val: 'ready' } })).lane, 'red');
  assert.equal(same('Urgent + Information needed', BASE, cellOf({ u: { val: 'urgent' }, r: { val: 'info' } })).lane, 'orange');
  assert.equal(same('Human review required, by hand', BASE, cellOf({ u: { val: 'review' } })).lane, 'orange');
  assert.equal(same('an open deadline review, nothing saved', { ...BASE, ...DEADLINE }, '').lane, 'orange');
  // closed (closing on): Closed, whatever the urgency saved
  const closed = R.serialize(R.mergeClose(R.parse(URGENT_ONLY).plan, 'not-viable', '', 'Gauri', '2026-12-07T15:00:00.000Z'));
  const c = same('closed', BASE, closed, true);
  assert.deepEqual([c.lane, c.duty.closed], ['grey', true]);
  // who is suggested does not move with the answer (it was about where the lead sits)
  const on = blockFor('on', BASE, URGENT_ONLY), panel = blockFor('panel', BASE, URGENT_ONLY);
  assert.deepEqual(on.suggested, panel.suggested);
  assert.deepEqual(on.suggestedByChoice, panel.suggestedByChoice);
  assert.deepEqual(on.suggestions, panel.suggestions);
});

// ── the real save ("I have reviewed it") ────────────────────────────────────────────────────────────────────────

function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }
/** A stubbed Monday for the save door (leadPlanService.io): one lead; the writes are recorded and applied. */
function world(leadIn) {
  const calls = { writes: [], notes: [] };
  const state = { lead: { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadPlan: '', leadOwner: 'Arpit', ...leadIn } };
  const restore = [
    stub(LP.io, 'getLead', async (id) => (String(id) === '77' ? { ...state.lead } : null)),
    stub(LP.io, 'updateLead', async (id, fields) => { calls.writes.push(fields); Object.assign(state.lead, fields); }),
    stub(LP.io, 'postNote', async (id, t) => { calls.notes.push(t); return true; }),
    stub(LP.io, 'markStale', () => {}),
    stub(LP.io, 'now', () => NOW),
    stub(LP.io, 'copy', () => null),
  ];
  return { calls, state, done: () => restore.reverse().forEach((r) => r()) };
}
const ME = { name: 'Melanie Smith', email: 'melanie@example.com', verified: true };
const act = (action, value) => portal.applyAction({ leadId: '77', action, value: JSON.stringify(value), actor: ME, staffName: 'typed' });

test('the real save: a lead with a deadline warning and nothing saved, "I have reviewed it" = Urgent — the answer\'s block says Urgent + unclear with on, and what it says today under panel; then finishing the plan moves it', async () => {
  for (const mode of ['on', 'panel']) {
    const back = setEnv(mode); const w = world({ ...DEADLINE });
    try {
      const before = LP.planBlock({ ...w.state.lead }, R.parse(''), { routedName: '', now: NOW });
      assert.deepEqual([before.lane, before.review.open], ['orange', true], mode + ': the open review is Urgent + unclear before the press, as today');
      const ans = await act('leadPlanClearReview', { rev: 0, to: 'urgent', sig: 'dl:2027-01-20' });
      assert.equal(ans.message, 'Review done. Urgency set to Urgent.');
      assert.equal(w.calls.writes.length, 1, 'one write');
      const cell = JSON.parse(w.calls.writes[0].leadPlan);
      assert.deepEqual(Object.keys(cell), ['v', 'rev', 'f', 'u', 'h'], 'only the review stamp and the urgency are saved: nothing new in the cell, no new column');
      assert.deepEqual([ans.leadPlan.review.open, ans.leadPlan.effectiveUrgency], [false, 'urgent']);
      assert.deepEqual([ans.leadPlan.lane, ans.leadPlan.duty.lane], mode === 'on' ? ['orange', 'orange'] : ['', ''], mode);
      assert.deepEqual(ans.leadPlan.duty.missing, ['readiness', 'next step', 'due date'], mode + ': the plan is not finished');
      assert.equal(ans.leadPlan.duty.triage, true, mode);
      // the list row of that same lead, as the list works it out (only ever with on)
      const row = R.listRow({ ...w.state.lead }, R.parse(w.state.lead.leadPlan), TODAY, false, { phase: 'new', createdDay: '2026-12-05' });
      assert.deepEqual([row.home, row.lane, row.triage], ['urgent-unclear', 'orange', true]);
      if (mode === 'on') {
        assert.equal(ans.leadPlan.lane, row.lane, 'the lead page and the list carry the same lane');
        assert.deepEqual(ans.leadPlan.duty.missing, row.missing, 'and the same gaps');
        assert.equal(UI.LQ_WORDS.lanes[ans.leadPlan.lane], R.HOME_WORDS[row.home], 'and the same words: Urgent + unclear');
      }
      // finishing the plan: Ready now → Urgent + ready (both modes, as before); it had stayed until then
      const done = await act('leadPlanSave', { rev: 1, readiness: 'ready', next: 'consultation', due: '2026-12-10' });
      assert.equal(done.leadPlan.lane, 'red', mode);
      assert.deepEqual(done.leadPlan.duty.missing, [], mode);
    } finally { w.done(); back(); }
  }
});

// ── the page as served ──────────────────────────────────────────────────────────────────────────────────────────

/** The lead page on the fake DOM with the very Lead plan script it carries for the switch setting. */
function page(mode) {
  const html = withEnv(mode, () => adminLeads.buildLeadDetailHTML('501'));
  const js = mode === 'on' ? UI.leadPlanJs({ on: true, close: false }) : UI.LEAD_PLAN_JS;
  assert.ok(html.includes(js), mode + ': the page carries this Lead plan script');
  const doc = parseHtml(html).document;
  const rec = { actions: [], pending: [], dialogs: [], msgs: {} };
  const sb = {
    LEAD_ID: '501', document: doc, console,
    window: { tdotUpdatesReload_updw() {} },
    TDOT_BL: { viewer: { signedIn: true } },
    LEAD_DETAIL: null,
    doAction(btn, action, confirmText, value) { rec.actions.push({ action, value: JSON.parse(value) }); return new Promise((resolve) => rec.pending.push(resolve)); },
    actMsg(id, cls, t) { rec.msgs[id] = { cls, t }; },
    tdotBlViewer(cb) { cb({ signedIn: true, name: 'Melanie' }); },
    tdotDialogNew() {
      const ov = new El('div'); doc.body.appendChild(ov);
      const box = new El('div'); ov.appendChild(box);
      const d = { box, openId: 1, busy: false, dirty: false, closed: false,
        setBusy(on) { d.busy = !!on; }, still(id) { return !d.closed && id === d.openId; },
        close() { d.closed = true; ov.remove(); return true; }, tryClose() { return d.busy ? false : d.close(); } };
      rec.dialogs.push(d); return d;
    },
    tdotTorontoDay: () => TODAY,
    load() {},
    confirm() { return true; },
  };
  vm.createContext(sb);
  vm.runInContext(js, sb);
  const $ = (id) => doc.getElementById(id);
  const click = (el) => { for (let n = el; n; n = n.parentElement) n.dispatchEvent({ type: 'click', target: el }); };
  const show = (d) => { sb.LEAD_DETAIL = d; sb.hydrateLeadPlan(d); };
  const answer = async (res) => { rec.pending.shift()({ ok: res.ok, j: res.j }); for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  return { $, click, show, answer, rec, sb };
}
function detail(mode, lead, cell) {
  const leadMovedOn = withEnv(mode, () => portal.leadMovedOn({ ...lead, leadPlan: cell }));
  return { leadId: '501', name: lead.fullName, leadOwner: lead.leadOwner || '', priorityReasons: '', aiTierOpinion: '', aiDisagrees: false, leadMovedOn, leadPlan: blockFor(mode, lead, cell) };
}

test('the lead page as served: with on the summary line carries the amber "Urgent + unclear" chip for a lead saved as Urgent with no readiness; the panel page says what it says today (no chip)', () => {
  const lead = { ...BASE, ...DEADLINE };
  const On = page('on');
  On.show(detail('on', lead, REVIEWED));
  assert.equal(text(On.$('lq-summary')), 'Urgent + unclear Next: not chosen yet — Arpit');
  const chips = On.$('lq-summary').querySelectorAll('.chip');
  assert.deepEqual(chips.map((c) => [c.getAttribute('class'), text(c)]), [['chip amber', 'Urgent + unclear']], 'one chip, amber, no "Review needed" (the review is done)');
  // the box itself: Urgent is the saved choice, readiness is still to choose — the page leads the person to finish
  const pressed = (id) => On.$(id).querySelectorAll('[data-lq-v]').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-lq-v'));
  assert.deepEqual(pressed('lq-urg'), ['urgent']);
  assert.deepEqual(pressed('lq-rdy'), []);
  // the same line from the page function itself
  assert.equal(UI.lqSummaryHtmlOn(blockFor('on', lead, REVIEWED), UI.LQ_WORDS), '<span class="chip amber">Urgent + unclear</span> <span class="lq-next">Next: not chosen yet — Arpit</span>');
  // Urgent alone, saved without a review ever: the same
  On.show(detail('on', BASE, URGENT_ONLY));
  assert.equal(text(On.$('lq-summary')), 'Urgent + unclear Next: not chosen yet — Arpit');
  // panel (LIVE): no lane chip, exactly the old line
  const Panel = page('panel');
  Panel.show(detail('panel', lead, REVIEWED));
  assert.equal(text(Panel.$('lq-summary')), 'Next: not chosen yet — Arpit');
  assert.equal(Panel.$('lq-summary').querySelectorAll('.chip').length, 0);
  assert.equal(UI.lqSummaryHtml(blockFor('panel', lead, REVIEWED), UI.LQ_WORDS), '<span class="lq-next">Next: not chosen yet — Arpit</span>');
});

test('the lead page, the whole press: an open deadline review → "I have reviewed it" → Urgent. With on the chip stays "Urgent + unclear" before and after; under panel it goes, as today', async () => {
  const lead = { ...BASE, ...DEADLINE };
  for (const mode of ['on', 'panel']) {
    const P = page(mode);
    P.show(detail(mode, lead, ''));
    // before: the open review. With on the lane chip is there already (the list's card); panel never showed it.
    assert.equal(text(P.$('lq-summary')), (mode === 'on' ? 'Urgent + unclear ' : '') + 'Not classified yet: fill in the Lead plan below Review needed', mode);
    P.click(P.$('lq-rev').querySelector('[data-lq-review]'));
    const d = P.rec.dialogs[0];
    P.click(d.box.querySelector('[data-lq-v="urgent"]'));
    d.box.querySelector('[data-go]').onclick();
    assert.deepEqual(P.rec.actions.pop(), { action: 'leadPlanClearReview', value: { rev: 0, to: 'urgent', sig: 'dl:2027-01-20' } }, mode);
    // the server's answer: the real block for the cell that press writes
    await P.answer({ ok: true, j: { ok: true, message: 'Review done. Urgency set to Urgent.', leadPlan: blockFor(mode, lead, REVIEWED), leadOwner: 'Arpit', noted: true } });
    assert.ok(d.closed);
    assert.equal(text(P.$('lq-summary')), (mode === 'on' ? 'Urgent + unclear ' : '') + 'Next: not chosen yet — Arpit', mode + ': after the press');
    assert.equal(text(P.$('lq-rev')), 'Reviewed by Melanie · 2026-12-06');
  }
});

// ── GET /api/leads, through the route ───────────────────────────────────────────────────────────────────────────

// H.board() plus four leads: reviewed as Urgent (a Deadline Date), Urgent alone, Standard alone, Urgent alone + Newsletter.
const moreLeads = () => {
  const L = (id, o) => ({ id: String(id), fullName: `Person ${id}`, createdAt: new Date(H.NOW - 2 * H.DAY).toISOString(), bookingStatus: 'Not Yet', bookingInvite: '',
    sourceChannel: 'Website', leadOwner: 'Melanie', hasEmail: true, hasPhone: true, priority: 'Medium', leadPlan: '', ...o });
  return H.board().concat([
    L(601, { ...DEADLINE, leadPlan: REVIEWED }),
    L(602, { leadPlan: URGENT_ONLY }),
    L(603, { leadPlan: cellOf({ u: { val: 'standard' } }) }),
    L(604, { outcome: 'Newsletter', leadPlan: URGENT_ONLY }),
  ]);
};
// GET /api/leads on moreLeads() with LEAD_QUALIFY off / panel, recorded on a clean copy of 1bf4213 (the same helper,
// its `root` option) — glance off / on. 2026-12-10.
const LEADS_SHA_1BF4213 = {
  off: '970af1195101afc227b184f5c4688bf75f3b4ecd8c0b8e6274f9a00039a5b9a6',
  on: 'fa71a219124d140dfdbce70279dbd91aa7ad979242c9506354f6fb3fcb0293ee',
};

test('GET /api/leads through the route, on a board that holds such leads: on → home Urgent + unclear and the orange lane, still "Plan not finished"; panel / off → byte for byte 1bf4213 (no plan field at all)', async () => {
  const list = moreLeads();
  const on = await H.apiLeads({ LEAD_QUALIFY: 'on' }, { list });
  const row = (id) => on.body.leads.find((r) => r.id === String(id));
  for (const id of [601, 602]) {
    assert.deepEqual([row(id).home, row(id).lane, row(id).urgency, row(id).triage, row(id).today, row(id).review], ['urgent-unclear', 'orange', 'urgent', true, false, false], 'lead ' + id);
    assert.deepEqual(row(id).missing, ['readiness', 'next step', 'due date'], 'lead ' + id);
  }
  assert.deepEqual([row(603).home, row(603).lane], ['none', ''], 'Standard with no readiness: Not classified yet, as before');
  assert.deepEqual([row(604).home, row(604).triage], ['no-fit', false], 'the Outcome Newsletter still wins; an Outcome lead is never "Plan not finished"');
  // the board's own rows do not move (it holds no lead saved as Urgent with no readiness)
  const plain = await H.apiLeads({ LEAD_QUALIFY: 'on' });
  for (const r of plain.body.leads) assert.deepEqual(row(r.id), r, 'lead ' + r.id);
  assert.equal(on.reads, 1, 'one board read, no Monday call');
  // the at-a-glance numbers never read the lane: the same with and without these four leads' plans
  const g1 = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }, { list });
  const g2 = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }, { list: list.map((l) => (Number(l.id) > 600 ? { ...l, leadPlan: '' } : l)) });
  assert.deepEqual(g1.body.glance, g2.body.glance);
  // panel (LIVE) and off: not a byte moves
  for (const g of [false, true]) {
    for (const lq of [null, 'off', 'panel']) {
      const r = await H.apiLeads({ LEAD_QUALIFY: lq, LEADS_GLANCE: g ? 'on' : null }, { list });
      assert.equal(sha(r.text), LEADS_SHA_1BF4213[g ? 'on' : 'off'], `${lq} / glance ${g}`);
      assert.ok(!r.text.includes('"home"') && !r.text.includes('"lane"') && !r.text.includes('leadQualify'), `${lq} / glance ${g}: no plan field`);
    }
  }
});
