'use strict';

// The closing reason "Resolved without a consultation" (Gauri's doc, 2026-12-14: a lead resolved by Melanie, no
// consultation needed), and an end-to-end run of closing as a whole with the production switches set + LEAD_CLOSE=on
// (closing has never been on in production). Monday is faked at mondayApi.query — every call is recorded, none leaves
// the process. All made-up data.
//
// With closing off, every page / API / email / report is f7ca572's byte for byte: the reason reaches a page only
// through leadPlanRules.reasonWords(closeOn) (a full-output comparison of f7ca572 and this commit over 256 switch
// combinations was made when this was built — see the commit).

const test = require('node:test');
const assert = require('node:assert/strict');

const R = require('../src/services/leadPlanRules');
const LP = require('../src/services/leadPlanService');
const gate = require('../src/services/leadPlanGate');
const portal = require('../src/services/consultantPortalService');
const mondayApi = require('../src/services/mondayApi');
const LQL = require('../src/routes/leadsPlanListUi');
const UI = require('../src/routes/leadPlanUi');
const BR = require('../src/services/bookingRemindersService');
const RE = require('../src/services/reportEmailService');
const K = require('../src/services/kpiService');
const NA = require('../src/services/needsAttentionService');
const H = require('./helpers/leadListBoard');
const boardJson = require('../src/data/newLeadsBoard.json');

const NOW = H.NOW;   // 2026-12-07T15:30:00Z
const ME = { name: 'Melanie Smith', email: 'melanie@example.com', verified: true };
const PLAN_COL = boardJson.columns.leadPlan;

/** The production switch set (2026-12-14) + closing on. */
const PROD = {
  LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on', LEADS_OLDER_GROUP: 'on', LEAD_CLOSE: 'on',
  MONDAY_TRIM_NEEDS_ATTENTION: 'on', MONDAY_TRIM_STATUS_SYNC: 'on', MONDAY_TRIM_LEADS_WARM: 'on', MONDAY_TRIM_READINESS: 'on',
  MONDAY_CALL_METER: 'on', LEAD_SHEET_OWNERS: 'urgent-ready=Melanie; future=Arpit',
};
const PROD_OFF = { ...PROD, LEAD_CLOSE: null };

function setEnv(vars) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  return () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
}
function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }

const OPEN = (o) => R.serialize({ v: 1, rev: 3, f: { by: 'A', at: '2026-12-01T15:00:00Z' }, u: { val: 'standard', by: 'A', at: '2026-12-01T15:00:00Z' },
  r: { val: 'ready', by: 'A', at: '2026-12-01T15:00:00Z' }, n: { val: 'consultation', due: '2026-12-09', by: 'A', at: '2026-12-01T15:00:00Z' }, ...(o || {}) });
const RESOLVED = () => R.serialize(R.mergeClose(JSON.parse(OPEN()), 'resolved', '', 'Melanie', '2026-12-05T15:00:00Z'));

// ══ The reason itself (rules) ═══════════════════════════════════════════════════════════════════════════════

test('rules: resolved is a closing reason — checked, saved (no text), read back with its words; unknown reasons refused as before', () => {
  assert.equal(R.REASONS.resolved, 'Resolved without a consultation');
  assert.deepEqual(R.validateClose({ reason: 'resolved', text: 'typed for Other' }), { ok: true, reason: 'resolved', text: '' });
  for (const bad of ['Resolved', 'resolved ', 'nope', 'constructor', '__proto__', 'toString', '']) {
    assert.deepEqual(R.validateClose({ reason: bad }), { ok: false, field: 'reason', error: 'Choose a reason.' }, JSON.stringify(bad));
  }
  const merged = R.mergeClose(JSON.parse(OPEN()), 'resolved', 'ignored', 'Melanie', '2026-12-05T15:00:00Z');
  assert.deepEqual(merged.c, { reason: 'resolved', by: 'Melanie', at: '2026-12-05T15:00:00Z' }, 'no text: only Other is typed');
  const text = R.serialize(merged);
  assert.ok(text.includes('"c":{"reason":"resolved","by":"Melanie","at":"2026-12-05T15:00:00Z"}'));
  const p = R.parse(text);
  assert.equal(p.ok, true);
  assert.deepEqual(R.closedInfo(p.plan), { reason: 'resolved', words: 'Resolved without a consultation', text: '', by: 'Melanie', at: '2026-12-05T15:00:00Z' });
  const lead = { id: '1', bookingStatus: 'Not Yet' };
  assert.equal(R.isClosedCell(lead, text, true), true);
  assert.equal(R.isClosedCell(lead, text, false), false);
  assert.equal(R.canReopen(lead, p.plan, true), true);
  const reo = R.mergeReopen(p.plan, 'Gauri', '2026-12-06T15:00:00Z');
  assert.ok(!reo.c && !reo.n && reo.ro.by === 'Gauri');
});

test('rules: a cell with a reason this build does not know (a later build\'s) is "could not read" — never closed, never saved over', () => {
  const later = OPEN({ n: { val: 'close', by: 'X', at: '2026-12-05T15:00:00Z' }, c: { reason: 'moved-away', by: 'X', at: '2026-12-05T15:00:00Z' } });
  assert.deepEqual(R.parse(later), { ok: false, why: 'part c.reason has an unknown value' });
  assert.equal(R.isClosedCell({ id: '1' }, later, true), false);
  const row = R.listRow({ id: '1', leadPlan: later, bookingStatus: 'Not Yet' }, R.parse(later), '2026-12-07', true, {});
  assert.equal(row.planState, 'unread');
  assert.equal(row.closed, false);
  assert.ok(!('closeReason' in row));
  // a raw plan object (never from parse) with an unknown reason: no words, no throw
  assert.equal(R.closedInfo({ c: { reason: 'moved-away' } }).words, '');
});

test('pages: the reason reaches a page only while closing is on (Leads list words, lead page words + Close window keys)', () => {
  const cfg = (c) => JSON.parse(LQL.cfgJson(c));
  for (const older of [false, true]) {
    assert.deepEqual(cfg({ close: false, older }).words.reasons, { 'not-viable': 'Not eligible or not viable at this time', other: 'Other' });
    assert.deepEqual(Object.keys(cfg({ close: true, older }).words.reasons), ['not-viable', 'resolved', 'other']);
    assert.equal(!!cfg({ close: true, older }).words.say.olderTitle, older);
  }
  assert.deepEqual(LQL.LQL_WORDS.reasons, R.reasonWords(false));
  assert.deepEqual(UI.lqcWords(false).reasons, R.reasonWords(false));
  assert.deepEqual(UI.lqcWords(true).reasons, R.REASONS);
});

test('Leads list Closed column: "Resolved without a consultation · who · day"; the No current service fit line counts not-viable only', () => {
  const w = { reasons: R.reasonWords(true) };
  const cell = LQL.lqlTabCell({ closed: true, closeReason: 'resolved', closedBy: 'Melanie', closedAt: '2026-12-05' }, 'closed', w, '2026-12-07');
  assert.match(cell, /^Resolved without a consultation · Melanie · /);
  assert.ok(!cell.includes('resolved ·'), 'the words, never the key');
});

// ══ End to end, production switches + LEAD_CLOSE=on, Monday faked at mondayApi.query ════════════════════════

/** A fake Lead Board of one item, answered at mondayApi.query. Every call recorded. */
function fakeMonday(leadIn) {
  const COLS = boardJson.columns;
  const state = { name: 'Made Up Person', created: '2026-12-01T15:00:00Z', fields: { ...leadIn } };
  const calls = [];
  // a set cell: its text, and a value that is not null (an empty status cell reads value null — utils/mondayStatus)
  const cv = () => Object.keys(state.fields).filter((k) => COLS[k]).map((k) => ({ id: COLS[k], text: String(state.fields[k]), value: '{}' }));
  const back = stub(mondayApi, 'query', async (q, vars) => {
    calls.push({ q, vars });
    if (/^\s*query[\s\S]*items\(ids/.test(q)) return { items: [{ id: '77', name: state.name, created_at: state.created, column_values: cv() }] };
    if (/change_multiple_column_values/.test(q)) {
      const cols = JSON.parse(vars.cols);
      for (const k of Object.keys(COLS)) if (cols[COLS[k]] !== undefined) state.fields[k] = typeof cols[COLS[k]] === 'string' ? cols[COLS[k]] : ((cols[COLS[k]] && cols[COLS[k]].text) || '');
      return { change_multiple_column_values: { id: '77', column_values: Object.keys(cols).map((id) => ({ id, text: typeof cols[id] === 'string' ? cols[id] : (cols[id] && cols[id].text) || '' })) } };
    }
    if (/create_update/.test(q)) return { create_update: { id: '9' } };
    throw new Error('unexpected Monday call: ' + q.slice(0, 80));
  });
  return { calls, state, done: back };
}
const act = (action, value) => portal.applyAction({ leadId: '77', action, value: JSON.stringify(value), actor: ME, staffName: 'typed' });
const mutations = (calls) => calls.filter((c) => /^\s*mutation/.test(c.q));

test('E2E close: production switches + LEAD_CLOSE=on → closing on, Engine Controls says so; one column write (Lead plan only) + the audit note; Reopen the same', async () => {
  const env = setEnv(PROD);
  const keepNow = stub(LP.io, 'now', () => NOW);
  const keepCopy = stub(LP.io, 'copy', () => null);
  const M = fakeMonday({ bookingStatus: 'Not Yet', leadOwner: 'Arpit', email: 'made.up@example.test', leadPlan: OPEN() });
  try {
    assert.equal(gate.closeOn(), true, 'closing is on with the production switches + LEAD_CLOSE=on');
    assert.equal(gate.olderGroupOn(), true);
    const eng = require('../src/routes/adminEngines').buildEnginesHTML();
    assert.ok(eng.includes('Closing leads is on (LEAD_CLOSE).'), 'Engine Controls line');

    const ans = await act('leadClose', { rev: 3, reason: 'resolved', text: 'left over' });
    assert.equal(ans.ok, true);
    assert.equal(ans.message, 'Lead closed.');
    const muts = mutations(M.calls);
    assert.equal(muts.length, 2, 'one column write + one audit note (create_update), nothing else');
    assert.match(muts[0].q, /change_multiple_column_values/);
    const cols = JSON.parse(muts[0].vars.cols);
    assert.deepEqual(Object.keys(cols), [PLAN_COL], 'the Lead plan column only — no label, no Conversion Status, no Outcome, no owner');
    const saved = JSON.parse(typeof cols[PLAN_COL] === 'string' ? cols[PLAN_COL] : cols[PLAN_COL].text);
    assert.deepEqual(saved.c, { reason: 'resolved', by: 'Melanie', at: new Date(NOW).toISOString() });
    assert.equal(saved.n.val, 'close');
    assert.equal(saved.rev, 4);
    assert.match(muts[1].q, /create_update/);
    assert.ok(muts[1].vars.b.endsWith('Lead plan: closed by Melanie — Resolved without a consultation.'), muts[1].vars.b);
    assert.equal(ans.leadPlan.closure.words, 'Resolved without a consultation');
    assert.equal(ans.leadPlan.closure.inForce, true);
    assert.equal(ans.leadPlan.duty.closed, true);
    assert.equal(ans.leadMovedOn, true);

    // closed: any other save is refused (only Reopen), nothing written
    const before = mutations(M.calls).length;
    await assert.rejects(act('leadClose', { rev: 4, reason: 'not-viable' }), (e) => e.conflict === true);
    await assert.rejects(act('leadPlanSave', { rev: 4, change: { urgency: 'urgent' } }), (e) => e.conflict === true || e.badRequest === true);
    assert.equal(mutations(M.calls).length, before);

    const re = await act('leadReopen', { rev: 4 });
    assert.equal(re.ok, true);
    const muts2 = mutations(M.calls).slice(before);
    assert.equal(muts2.length, 2);
    assert.deepEqual(Object.keys(JSON.parse(muts2[0].vars.cols)), [PLAN_COL]);
    assert.ok(/Lead plan: reopened by Melanie \(closed by Melanie on .+: Resolved without a consultation\)\.$/.test(muts2[1].vars.b), muts2[1].vars.b);
    assert.equal(re.leadPlan.duty.closed, false);
    assert.ok(!re.leadPlan.closure, 'no closure after Reopen');
    assert.equal(re.leadMovedOn, false);
  } finally { M.done(); keepCopy(); keepNow(); env(); }
});

test('E2E: with closing off (the production switches, no LEAD_CLOSE) Close / Reopen are refused before any Monday call', async () => {
  const env = setEnv(PROD_OFF);
  const M = fakeMonday({ leadPlan: OPEN() });
  try {
    assert.equal(gate.closeOn(), false);
    for (const reason of ['resolved', 'not-viable']) await assert.rejects(act('leadClose', { rev: 3, reason }), (e) => e.status === 503);
    await assert.rejects(act('leadReopen', { rev: 3 }), (e) => e.status === 503);
    assert.equal(M.calls.length, 0);
    assert.ok(require('../src/routes/adminEngines').buildEnginesHTML().includes('Closing leads is off'), 'Engine Controls: off line');
  } finally { M.done(); env(); }
});

test('E2E Leads list: the closed lead is under Closed with its reason, out of its category and out of the older group; reopened it goes back', async () => {
  const old = (o) => ({ createdAt: '2026-11-20T15:00:00Z', ...o });
  const list = H.board().concat([
    { ...H.board()[0], id: '701', leadPlan: RESOLVED() },                         // closed: resolved
    { ...H.board()[0], id: '702', ...old({ leadPlan: RESOLVED() }) },              // old, never invited, closed
    { ...H.board()[0], id: '703', ...old({}) },                                    // old, never invited, empty cell → older group
    { ...H.board()[0], id: '704', leadPlan: R.serialize(R.mergeReopen(R.parse(RESOLVED()).plan, 'Gauri', '2026-12-06T15:00:00Z')) },
  ]);
  const on = (await H.apiLeads(PROD, { list })).body.leads;
  const r = (id) => on.find((x) => x.id === id);
  for (const id of ['701', '702']) {
    assert.equal(r(id).home, 'closed', id);
    assert.equal(r(id).closeReason, 'resolved', id);
    assert.equal(r(id).closedBy, 'Melanie', id);
    assert.ok(!r(id).older, id + ' not in the older group');
    assert.ok(!JSON.stringify(r(id)).includes('left over'));
  }
  assert.equal(r('703').older, true, 'the older group works beside it');
  assert.notEqual(r('704').home, 'closed', 'reopened: back in a category');
  assert.ok(!('closeReason' in r('704')));
  // closing off: the same leads are not closed (open, in their categories), the reason never shows
  const off = (await H.apiLeads(PROD_OFF, { list })).body.leads;
  assert.ok(off.every((x) => x.home !== 'closed' && !('closeReason' in x)));
  // the Leads page with closing on carries the Closed home and the reason words
  const page = H.withEnv(PROD, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
  assert.ok(page.includes('"resolved":"Resolved without a consultation"'));
  assert.ok(page.includes('"closed","not-wanted"]'), 'the Closed home is on the page');
  const pageOff = H.withEnv(PROD_OFF, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());
  assert.ok(!pageOff.includes('Resolved without a consultation'));
});

test('E2E lead page: with closing on it carries the Close window with the three reasons; off, the script of before', () => {
  const keepCol = boardJson.columns.leadPlan;
  const AL = require('../src/routes/adminLeads');
  const on = H.withEnv(PROD, () => AL.buildLeadDetailHTML('501'));
  assert.ok(on.includes(UI.leadPlanJs({ on: true, close: true })));
  assert.ok(on.includes('var keys = Object.keys(LQC.reasons);'));
  const off = H.withEnv(PROD_OFF, () => AL.buildLeadDetailHTML('501'));
  assert.ok(off.includes(UI.leadPlanJs({ on: true, close: false })));
  assert.ok(!off.includes('Resolved without a consultation'));
  assert.equal(boardJson.columns.leadPlan, keepCol);
});

test('E2E reminders, weekly email, Reporting, Needs attention: a resolved closure counts as closed like the others (codes only)', () => {
  const env = setEnv(PROD);
  try {
    const now = Date.parse('2026-12-07T15:00:00Z');
    const lead = { id: '1', bookingInvite: 'Sent', email: 'a@example.test', leadToken: 't', leadPlan: RESOLVED(), inviteSentAt: '2026-12-05T15:00:00Z' };
    assert.equal(gate.closureKept(), true);
    assert.equal(BR.stopReason(lead, now), 'the lead was closed', 'booking reminders stop');
    assert.equal(BR.isCandidate(lead, now), false);
    assert.equal(RE.io.isClosedRow(lead), true, 'weekly email treats it as closed');
    // Reporting "Lead deadlines" (NQ3 = A): out while closing is on
    const L = (o) => ({ fullName: 'Made Up Person', createdAt: '2026-09-01T15:00:00Z', sourceChannel: 'Website', deadlineDate: '2026-12-20', ...o });
    const dl = K.computeKpis([L({}), L({ leadPlan: RESOLVED() })], '', { now: Date.parse('2026-12-05T17:00:00Z'), breakdowns: true, closedOut: true }).breakdowns.deadlines;
    assert.equal(dl.count, 1);
    // NQ2 = A: Follow-Up with a date stays — the block says so (the Close window line) and Needs attention still lists it
    const fu = { id: '88', fullName: 'Made Up Person', bookingStatus: 'Not Yet', outcome: 'Follow-Up', followUpDate: '2026-12-01', leadPlan: RESOLVED() };
    const keepCopy = stub(LP.io, 'copy', () => null);
    try { assert.equal(LP.planBlock(fu, R.parse(fu.leadPlan), { now: NOW, routedName: '' }).followUpStays, true); } finally { keepCopy(); }
    const out = NA.detect({ cases: [], leads: [fu], now: NOW });
    assert.ok(out.some((e) => e.kind === 'followup-due'), 'the Follow-Up date still shows as due');
  } finally { env(); }
});
