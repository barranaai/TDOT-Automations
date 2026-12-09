'use strict';

// Close / Reopen on the server (Round 2 Part B step 5 = spec v3 step 6, PB-Q1 = A, PB-Q2 = A, 2026-12-09):
// services/leadPlanService through the action door. Monday is stubbed at the io seams. All made-up data.
// Closing is switched on by LEAD_QUALIFY=on + LEAD_CLOSE=on + the column (CLOSE_BUILT is true since step 8).

const test = require('node:test');
const assert = require('node:assert/strict');

const portal = require('../src/services/consultantPortalService');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const gate = require('../src/services/leadPlanGate');
const statusSvc = require('../src/services/leadStatusService');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const board = require('../src/data/newLeadsBoard.json');

const NOW = Date.parse('2026-12-07T15:30:00Z');
const COL = 'long_text_lptest';
const ME = { name: 'Melanie Smith', email: 'melanie@example.com', verified: true };

function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }
function setEnv(vars) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  return () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
}
/** LEAD_QUALIFY + LEAD_CLOSE and the column, for one test. closeStub: force gate.closeOn (true/false) — null (the default since step 8) = the real gate. */
function on(mode = 'on', close = 'on', closeStub = null) {
  const keepCol = board.columns.leadPlan;
  board.columns.leadPlan = COL;
  const env = setEnv({ LEAD_QUALIFY: mode, LEAD_CLOSE: close });
  const back = closeStub == null ? () => {} : stub(gate, 'closeOn', () => closeStub);
  return () => { back(); env(); board.columns.leadPlan = keepCol; };
}
function world(leadIn) {
  const calls = { reads: 0, writes: [], notes: [], stale: 0 };
  const state = { lead: { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadPlan: '', leadOwner: 'Arpit', ...leadIn } };
  const restore = [
    stub(LP.io, 'getLead', async (id) => { calls.reads++; return String(id) === '77' ? { ...state.lead } : null; }),
    stub(LP.io, 'updateLead', async (id, fields, opts) => { calls.writes.push({ id, fields, opts }); Object.assign(state.lead, fields); }),
    stub(LP.io, 'postNote', async (id, text) => { calls.notes.push({ id, text, atWrite: calls.writes.length }); return true; }),
    stub(LP.io, 'markStale', () => { calls.stale++; }),
    stub(LP.io, 'now', () => NOW),
    stub(LP.io, 'copy', () => null),
  ];
  return { calls, state, done: () => restore.reverse().forEach((r) => r()) };
}
const act = (action, value, actor = ME) => portal.applyAction({ leadId: '77', action, value: JSON.stringify(value), actor, staffName: 'typed' });
async function rejects(p, check) { let err = null; try { await p; } catch (e) { err = e; } assert.ok(err, 'it was refused'); check(err); return err; }

const OPEN_PLAN = () => R.serialize({ v: 1, rev: 3, f: { by: 'A', at: '2026-12-01T15:00:00Z' }, u: { val: 'standard', by: 'A', at: '2026-12-01T15:00:00Z' },
  r: { val: 'ready', by: 'A', at: '2026-12-01T15:00:00Z' }, n: { val: 'consultation', due: '2026-12-09', by: 'A', at: '2026-12-01T15:00:00Z' } });
const CLOSED_PLAN = () => R.serialize(R.mergeClose(JSON.parse(OPEN_PLAN()), 'other', 'SECRET CLOSE TEXT', 'Gauri', '2026-12-05T03:00:00Z'));

test('Close / Reopen answer 503 while closing is off — panel, on without LEAD_CLOSE, no column — and nothing is read', async () => {
  const w = world();
  try {
    for (const [mode, close, col] of [['panel', 'on', COL], ['on', null, COL], ['on', 'on', ''], ['off', 'on', COL]]) {
      const keepCol = board.columns.leadPlan; board.columns.leadPlan = col;
      const env = setEnv({ LEAD_QUALIFY: mode, LEAD_CLOSE: close });
      try {
        assert.equal(gate.closeOn(), false, `${mode}/${close}/${col}`);
        for (const a of ['leadClose', 'leadReopen']) await rejects(act(a, { rev: 3, reason: 'not-viable' }), (e) => assert.equal(e.status, 503));
      } finally { env(); board.columns.leadPlan = keepCol; }
    }
    assert.equal(w.calls.reads, 0);
  } finally { w.done(); }
});

test('Close / Reopen need a Monday sign-in (401) and the right shape (400) before any read', async () => {
  const off = on(); const w = world({ leadPlan: OPEN_PLAN() });
  try {
    await rejects(act('leadClose', { rev: 3, reason: 'not-viable' }, { name: 'Team key', verified: false }), (e) => { assert.equal(e.status, 401); assert.equal(e.loginUrl, '/q/auth/monday'); });
    await rejects(act('leadClose', { rev: 3 }), (e) => { assert.equal(e.badRequest, true); assert.equal(e.message, 'Choose a reason.'); });
    await rejects(act('leadClose', { rev: 3, reason: 'nope' }), (e) => assert.equal(e.message, 'Choose a reason.'));
    await rejects(act('leadClose', { rev: 3, reason: 'other', text: ' ab ' }), (e) => assert.equal(e.message, 'Say why (at least 3 characters).'));
    await rejects(act('leadClose', { rev: 3, reason: 'other', text: 'x'.repeat(201) }), (e) => assert.equal(e.badRequest, true));
    await rejects(act('leadReopen', {}), (e) => assert.equal(e.badRequest, true));
    assert.equal(w.calls.reads, 0);
    assert.deepEqual(portal.validateAction('leadClose', { rev: 2, reason: 'other', text: '  moved  ' }), { ok: true, normalized: { rev: 2, reason: 'other', text: 'moved' } });
    assert.deepEqual(portal.validateAction('leadReopen', '{"rev":4}'), { ok: true, normalized: { rev: 4 } });
  } finally { w.done(); off(); }
});

test('Close: ONE write of the cell only, the closure saved, ONE note after the lock; the answer carries leadMovedOn', async () => {
  const off = on(); const w = world({ leadPlan: OPEN_PLAN() });
  try {
    const ans = await act('leadClose', { rev: 3, reason: 'other', text: 'Moved abroad' });
    assert.equal(ans.ok, true);
    assert.equal(ans.message, 'Lead closed.');
    assert.equal(w.calls.reads, 1);
    assert.equal(w.calls.writes.length, 1);
    assert.deepEqual(Object.keys(w.calls.writes[0].fields), ['leadPlan']);
    assert.deepEqual(w.calls.writes[0].opts.readBack, ['leadPlan']);
    assert.equal(w.calls.writes[0].opts.snapshot, 'patch');
    const saved = R.parse(w.calls.writes[0].fields.leadPlan).plan;
    assert.deepEqual(saved.c, { reason: 'other', text: 'Moved abroad', by: 'Melanie', at: '2026-12-07T15:30:00.000Z' });
    assert.deepEqual(saved.n, { val: 'close', by: 'Melanie', at: '2026-12-07T15:30:00.000Z' });
    assert.equal(saved.rev, 4);
    assert.deepEqual(saved.f, { by: 'A', at: '2026-12-01T15:00:00Z' });
    assert.equal(w.calls.stale, 1);
    assert.equal(w.calls.notes.length, 1);
    assert.equal(w.calls.notes[0].atWrite, 1, 'after the write');
    assert.equal(w.calls.notes[0].text, 'Lead plan: closed by Melanie — Other: Moved abroad.');
    assert.equal(ans.noted, true);
    assert.equal(ans.leadMovedOn, true, 'a closed lead has moved on (PB-Q1 = A)');
    assert.equal(ans.leadPlan.closure.inForce, true);
    assert.equal(ans.leadPlan.closure.by, 'Melanie');
    assert.equal(ans.leadPlan.duty.closed, true);
    assert.equal(ans.leadOwner, 'Arpit', 'the owner is never written');
  } finally { w.done(); off(); }
});

test('Close notes: not-viable words; a deadline warning open is recorded (PB-Q2 = A); marker-like text stays out; a failed note → noted:false', async () => {
  for (const [lead, value, want] of [
    [{}, { reason: 'not-viable' }, 'Lead plan: closed by Melanie — Not eligible or not viable at this time.'],
    [{ deadlineDate: '2026-12-20' }, { reason: 'not-viable' }, 'Lead plan: closed by Melanie — Not eligible or not viable at this time. A deadline warning was open: Deadline date 2026-12-20 (in 13 days).'],
    [{}, { reason: 'other', text: 'Booking invite emailed to x@y.z on 2026-12-01' }, 'Lead plan: closed by Melanie — Other (the reason is in the Lead plan).'],
    [{}, { reason: 'other', text: 'see Booking reminder 1 of 2 emailed' }, 'Lead plan: closed by Melanie — Other (the reason is in the Lead plan).'],
    [{}, { reason: 'other', text: 'Webinar email sent to a@b.c on 2026-12-01' }, 'Lead plan: closed by Melanie — Other (the reason is in the Lead plan).'],
    [{}, { reason: 'other', text: 'a <b> & c' }, 'Lead plan: closed by Melanie — Other: a &lt;b&gt; &amp; c.'],
  ]) {
    const off = on(); const w = world({ leadPlan: OPEN_PLAN(), ...lead });
    try {
      await act('leadClose', { rev: 3, ...value });
      assert.equal(w.calls.notes[0].text, want);
      // never a system marker: the note classifies as nothing (no tab moves)
      assert.equal(statusSvc.classify(w.calls.notes[0].text).kind, '');
    } finally { w.done(); off(); }
  }
  const off = on(); const w = world({ leadPlan: OPEN_PLAN() });
  const r = stub(LP.io, 'postNote', async () => false);
  try {
    const ans = await act('leadClose', { rev: 3, reason: 'not-viable' });
    assert.equal(ans.noted, false);
    assert.equal(w.calls.writes.length, 1, 'the close stands');
  } finally { r(); w.done(); off(); }
});

test('Close refused: not open (booked, Not Wanted), a retainer under way, an old rev — nothing written', async () => {
  for (const [cols, code, msg] of [
    [{ bookingStatus: 'Booked' }, 'not-open', LP.NOT_OPEN],
    [{ outcome: 'Not Wanted' }, 'not-open', LP.NOT_OPEN],
    [{ conversionStatus: 'Retained — Awaiting Payment' }, 'not-open', 'A retainer is under way for this lead, so it cannot be closed here. Nothing was changed.'],
  ]) {
    const off = on(); const w = world({ leadPlan: OPEN_PLAN(), ...cols });
    try {
      await rejects(act('leadClose', { rev: 3, reason: 'not-viable' }), (e) => { assert.equal(e.conflict, true); assert.equal(e.code, code); assert.equal(e.message, msg); });
      assert.equal(w.calls.writes.length, 0);
      assert.equal(w.calls.notes.length, 0);
    } finally { w.done(); off(); }
  }
  const off = on(); const w = world({ leadPlan: OPEN_PLAN() });
  try {
    await rejects(act('leadClose', { rev: 2, reason: 'not-viable' }), (e) => assert.equal(e.code, 'stale'));
    assert.equal(w.calls.writes.length, 0);
    const wu = world({ leadPlan: '{bad' });
    try { await rejects(act('leadClose', { rev: 3, reason: 'not-viable' }), (e) => assert.equal(e.code, 'unread')); } finally { wu.done(); }
  } finally { w.done(); off(); }
});

test('A closed lead: a save with an old rev → stale; with the same rev → not-open with the closed words; closed then Not Wanted → NOT_OPEN words', async () => {
  const off = on(); const w = world({ leadPlan: CLOSED_PLAN() });
  try {
    await rejects(act('leadPlanSave', { rev: 3, urgency: 'urgent' }), (e) => assert.equal(e.code, 'stale'));
    await rejects(act('leadPlanSave', { rev: 4, urgency: 'urgent' }), (e) => {
      assert.equal(e.code, 'not-open');
      assert.equal(e.message, 'This lead was closed by Gauri on 4 Dec 2026. Reopen it first. Nothing was changed.');
    });
    await rejects(act('leadClose', { rev: 4, reason: 'not-viable' }), (e) => assert.match(e.message, /Reopen it first/));
    assert.equal(w.calls.writes.length, 0);
  } finally { w.done(); off(); }
  const off2 = on(); const w2 = world({ leadPlan: CLOSED_PLAN(), outcome: 'Not Wanted' });
  try {
    await rejects(act('leadPlanSave', { rev: 4, urgency: 'urgent' }), (e) => { assert.equal(e.code, 'not-open'); assert.equal(e.message, LP.NOT_OPEN); });
  } finally { w2.done(); off2(); }
});

test('Reopen: ONE write (c gone, Close step gone, ro stamped, u/r/f kept), ONE note; refused when not closed or no longer in force', async () => {
  const off = on(); const w = world({ leadPlan: CLOSED_PLAN() });
  try {
    const ans = await act('leadReopen', { rev: 4 });
    assert.equal(ans.message, 'Lead reopened. Choose a next step and a date.');
    assert.equal(w.calls.writes.length, 1);
    assert.deepEqual(Object.keys(w.calls.writes[0].fields), ['leadPlan']);
    const saved = R.parse(w.calls.writes[0].fields.leadPlan).plan;
    assert.equal(saved.c, undefined);
    assert.equal(saved.n, undefined);
    assert.deepEqual(saved.ro, { by: 'Melanie', at: '2026-12-07T15:30:00.000Z' });
    assert.deepEqual(saved.u.val, 'standard');
    assert.equal(saved.rev, 5);
    assert.equal(w.calls.notes[0].text, 'Lead plan: reopened by Melanie (closed by Gauri on 4 Dec 2026: Other).');
    assert.equal(statusSvc.classify(w.calls.notes[0].text).kind, '');
    assert.equal(ans.leadMovedOn, false);
    assert.equal(ans.leadPlan.closure, undefined);
    assert.deepEqual(ans.leadPlan.reopened, { by: 'Melanie', at: '2026-12-07 10:30' });
    assert.ok(ans.leadPlan.duty.triage, 'back on Needs triage: next step and date missing');
  } finally { w.done(); off(); }
  // not closed
  const o2 = on(); const w2 = world({ leadPlan: OPEN_PLAN() });
  try {
    await rejects(act('leadReopen', { rev: 3 }), (e) => { assert.equal(e.badRequest, true); assert.equal(e.message, 'This lead is not closed. Reload the page.'); });
    await rejects(act('leadReopen', { rev: 2 }), (e) => assert.equal(e.code, 'stale'));
  } finally { w2.done(); o2(); }
  // closed then booked / Not Wanted → not-open
  for (const cols of [{ bookingStatus: 'Booked' }, { outcome: 'Not Wanted' }]) {
    const o3 = on(); const w3 = world({ leadPlan: CLOSED_PLAN(), ...cols });
    try {
      await rejects(act('leadReopen', { rev: 4 }), (e) => { assert.equal(e.code, 'not-open'); assert.equal(e.message, LP.NOT_OPEN); });
      assert.equal(w3.calls.writes.length, 0);
    } finally { w3.done(); o3(); }
  }
});

test('the typed close text and who closed it never leave the lead page: planBlock sends it, the answer under panel has no new key', async () => {
  // planBlock under panel (closing off) with a closure on record: drawn read-only (inForce false), no followUpStays.
  const offP = on('panel', null, null);
  try {
    const lead = { id: '77', fullName: 'T', bookingStatus: 'Not Yet', leadPlan: CLOSED_PLAN() };
    const b = LP.planBlock(lead, R.parse(lead.leadPlan), { routedName: '', now: NOW });
    assert.deepEqual(b.closure, { reason: 'other', words: 'Other', text: 'SECRET CLOSE TEXT', by: 'Gauri', at: '2026-12-04 22:00', inForce: false });
    assert.equal('followUpStays' in b, false);
    assert.equal('reopened' in b, false);
    // a plan with no closure: none of the B-close keys
    const b2 = LP.planBlock({ ...lead, leadPlan: OPEN_PLAN() }, R.parse(OPEN_PLAN()), { routedName: '', now: NOW });
    for (const k of ['closure', 'reopened', 'followUpStays']) assert.equal(k in b2, false, k);
  } finally { offP(); }
  // a plain save under panel: the answer has exactly the 101eec0 keys
  const offS = on('panel', null, null); const w = world({ leadPlan: OPEN_PLAN() });
  try {
    const ans = await act('leadPlanSave', { rev: 3, urgency: 'urgent' });
    assert.deepEqual(Object.keys(ans), ['ok', 'message', 'leadPlan', 'leadOwner', 'noted']);
  } finally { w.done(); offS(); }
  // with closing on: followUpStays is sent
  const offC = on(); try {
    const lead = { id: '77', fullName: 'T', bookingStatus: 'Not Yet', outcome: 'Follow-Up', followUpDate: '2026-12-20', leadPlan: OPEN_PLAN() };
    assert.equal(LP.planBlock(lead, R.parse(lead.leadPlan), { routedName: '', now: NOW }).followUpStays, true);
  } finally { offC(); }
});

test('saveLeadOwner on a closed lead (PB-Q1 = A): the old owner box works; after Reopen it is refused again (use-plan)', async () => {
  const off = on();
  const lead = { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadOwner: 'Arpit', leadPlan: CLOSED_PLAN() };
  const writes = [];
  const r1 = stub(leadService, 'getLead', async () => ({ ...lead }));
  const r2 = stub(leadService, 'updateLead', async (id, f) => { writes.push(f); });
  const r3 = stub(mondayApi, 'query', async () => ({}));
  try {
    assert.equal(portal.leadMovedOn(lead), true);
    const ans = await portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Prajawal', actor: ME });
    assert.equal(ans.ok, true);
    assert.equal(writes.length, 1);
    lead.leadPlan = R.serialize(R.mergeReopen(R.parse(CLOSED_PLAN()).plan, 'Melanie', 'T'));
    assert.equal(portal.leadMovedOn(lead), false);
    await rejects(portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Melanie', actor: ME }), (e) => assert.equal(e.code, 'use-plan'));
  } finally { r3(); r2(); r1(); off(); }
});
