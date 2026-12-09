'use strict';

// The Lead plan save and review clear (Round 2 Part A step 2, 2026-12-08): services/leadPlanService through the
// action door (consultantPortalService.applyAction). Monday is stubbed at the service's io seam (getLead,
// updateLead, the lock, the note) — nothing reaches Monday. All made-up data.

const test = require('node:test');
const assert = require('node:assert/strict');

const portal = require('../src/services/consultantPortalService');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const mutex = require('../src/services/leadMutex');
const snap = require('../src/services/leadSnapshot');
const board = require('../src/data/newLeadsBoard.json');

// Mon 7 Dec 2026, 10:30 am Toronto (EST, UTC−5).
const NOW = Date.parse('2026-12-07T15:30:00Z');
const TODAY = '2026-12-07';
const COL = 'long_text_lptest';
const ME = { name: 'Melanie Smith', email: 'melanie@example.com', verified: true };
const KEY_ONLY = { name: 'Team key', email: '', verified: false };

function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }
function setEnv(vars) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  return () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
}
/** The switch on (panel) and the column made, for one test. */
function on(mode = 'panel', close) {
  const keepCol = board.columns.leadPlan;
  board.columns.leadPlan = COL;
  const env = setEnv({ LEAD_QUALIFY: mode, LEAD_CLOSE: close == null ? null : close });
  return () => { env(); board.columns.leadPlan = keepCol; };
}

/** A stubbed Monday: one lead, the writes and notes recorded, the lock real unless replaced. */
function world(leadIn, { lock } = {}) {
  const calls = { reads: 0, writes: [], notes: [], stale: 0 };
  const state = { lead: { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadPlan: '', leadOwner: '', ...leadIn } };
  const restore = [
    stub(LP.io, 'getLead', async (id) => { calls.reads++; return String(id) === '77' ? { ...state.lead } : null; }),
    stub(LP.io, 'updateLead', async (id, fields, opts) => { calls.writes.push({ id, fields, opts }); Object.assign(state.lead, fields); }),
    stub(LP.io, 'postNote', async (id, text) => { calls.notes.push({ id, text, atWrite: calls.writes.length }); return true; }),
    stub(LP.io, 'markStale', () => { calls.stale++; }),
    stub(LP.io, 'now', () => NOW),
    stub(LP.io, 'copy', () => null),
    ...(lock ? [stub(LP.io, 'lock', lock)] : []),
  ];
  return { calls, state, done: () => restore.reverse().forEach((r) => r()) };
}
const act = (action, value, actor = ME, leadId = '77') => portal.applyAction({ leadId, action, value: typeof value === 'string' ? value : JSON.stringify(value), actor, staffName: 'typed' });
async function rejects(p, check) { let err = null; try { await p; } catch (e) { err = e; } assert.ok(err, 'it was refused'); check(err); return err; }

// ── the switch, the sign-in, the shape — all before any Monday read ─────────

test('switched off (or the column not made) → 503 for all four actions, and nothing is read', async () => {
  const w = world();
  try {
    for (const [mode, col] of [['off', COL], ['', COL], ['panel', ''], ['on', '']]) {
      const keepCol = board.columns.leadPlan; board.columns.leadPlan = col;
      const env = setEnv({ LEAD_QUALIFY: mode, LEAD_CLOSE: 'on' });
      try {
        for (const a of ['leadPlanSave', 'leadPlanClearReview', 'leadClose', 'leadReopen']) {
          await rejects(act(a, { rev: 0 }), (e) => { assert.equal(e.status, 503); assert.equal(e.message, 'The lead plan is not switched on yet.'); });
        }
      } finally { env(); board.columns.leadPlan = keepCol; }
    }
    assert.equal(w.calls.reads, 0);
    assert.equal(w.calls.writes.length, 0);
  } finally { w.done(); }
});

test('close and reopen: 503 with closing off (panel, or LEAD_CLOSE off) — nothing read; with closing on they get past the switch', async () => {
  for (const [q, c] of [['panel', 'on'], ['on', 'off'], ['on', null]]) {
    const off = on(q, c); const w = world();
    try {
      for (const a of ['leadClose', 'leadReopen']) await rejects(act(a, { rev: 0 }), (e) => assert.equal(e.status, 503), `${q}/${c}`);
      assert.equal(w.calls.reads, 0);
    } finally { w.done(); off(); }
  }
  const off = on('on', 'on'); const w = world();
  try {
    for (const a of ['leadClose', 'leadReopen']) await rejects(act(a, { rev: 0 }), (e) => assert.notEqual(e.status, 503), a);
  } finally { w.done(); off(); }
});

test('the shared team key alone (not signed in with Monday) → 401 with the sign-in link; nothing is read', async () => {
  const off = on(); const w = world();
  try {
    for (const actor of [KEY_ONLY, null]) {
      await rejects(act('leadPlanSave', { rev: 0, urgency: 'urgent' }, actor), (e) => {
        assert.equal(e.status, 401); assert.equal(e.loginUrl, '/q/auth/monday'); assert.equal(e.message, 'Sign in with Monday to save the lead plan.');
      });
    }
    assert.equal(w.calls.reads, 0);
  } finally { w.done(); off(); }
});

test('the shape: no rev, a bad rev, not JSON, a non-string part, a clear with no choice → 400 before any read', async () => {
  const off = on(); const w = world();
  try {
    for (const [a, v] of [['leadPlanSave', {}], ['leadPlanSave', { rev: -1 }], ['leadPlanSave', { rev: '1' }], ['leadPlanSave', 'not json'],
      ['leadPlanSave', { rev: 0, urgency: 5 }], ['leadPlanClearReview', { rev: 0 }], ['leadPlanClearReview', { rev: 0, to: 'review', sig: '' }],
      ['leadPlanClearReview', { rev: 0, to: 'urgent' }], ['leadPlanClearReview', { rev: 0, to: 'urgent', sig: 5 }], ['leadPlanSave', { rev: 0, person: 'Arpit', ownerWas: 3 }]]) {
      await rejects(act(a, v), (e) => assert.equal(e.badRequest, true, JSON.stringify(v)));
    }
    assert.equal(w.calls.reads, 0);
    // validateAction answers the same shape, purely.
    assert.deepEqual(portal.validateAction('leadPlanSave', JSON.stringify({ rev: 2, urgency: 'urgent', next: '', due: '2026-12-08', person: ' Melanie ' })),
      { ok: true, normalized: { rev: 2, change: { urgency: 'urgent', due: '2026-12-08', person: 'Melanie' } } });
    assert.deepEqual(portal.validateAction('leadPlanClearReview', { rev: 0, to: 'standard', sig: 'ro' }), { ok: true, normalized: { rev: 0, to: 'standard', sig: 'ro' } });
    assert.deepEqual(portal.validateAction('leadPlanSave', { rev: 0, person: 'Arpit', ownerWas: ' Prajawal ' }), { ok: true, normalized: { rev: 0, change: { person: 'Arpit' }, ownerWas: 'Prajawal' } });
  } finally { w.done(); off(); }
});

// ── inside the lock ──────────────────────────────────────────────────────────

test('the lock is busy → conflict "busy", nothing read or written', async () => {
  const off = on(); const w = world({}, { lock: async () => ({ busy: true }) });
  try {
    await rejects(act('leadPlanSave', { rev: 0, urgency: 'urgent' }), (e) => {
      assert.equal(e.conflict, true); assert.equal(e.code, 'busy'); assert.equal(e.message, 'Someone is saving this lead — try again in a moment.');
    });
    assert.equal(w.calls.reads, 0); assert.equal(w.calls.writes.length, 0);
  } finally { w.done(); off(); }
});

test('the lock: the save runs under withLeadLockOrSkip (20 s) — a held lock makes it wait', async () => {
  const off = on(); const w = world();
  try {
    let release; const held = new Promise((r) => { release = r; });
    const holder = mutex.withLeadLock('77', () => held);
    const save = act('leadPlanSave', { rev: 0, urgency: 'standard' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(w.calls.reads, 0, 'not read while another save holds the lead');
    release(); await holder;
    const ans = await save;
    assert.equal(ans.ok, true);
    assert.equal(LP.LOCK_WAIT_MS, 20000);
  } finally { w.done(); off(); }
});

test('an old rev → conflict "stale" naming who changed it and when (Toronto time); nothing written', async () => {
  const off = on();
  const cell = R.serialize({ v: 1, rev: 3, f: { by: 'Prajawal', at: '2026-12-07T14:00:00Z' }, u: { val: 'standard', by: 'Arpit', at: '2026-12-07T20:02:00Z' } });
  const w = world({ leadPlan: cell });
  try {
    const err = await rejects(act('leadPlanSave', { rev: 2, readiness: 'ready' }), (e) => { assert.equal(e.conflict, true); assert.equal(e.code, 'stale'); });
    assert.equal(err.message, 'Changed by Arpit at 3:02 pm — reload to see it. Nothing was saved.');
    assert.deepEqual(err.clash, { by: 'Arpit', at: '2026-12-07 15:02' });
    assert.equal(w.calls.writes.length, 0);
    // another day says the day
    assert.equal(LP.whenWords('2026-12-04T20:02:00Z', NOW), 'on 4 Dec 2026 at 3:02 pm');
  } finally { w.done(); off(); }
});

test('not open: booked after the page loaded, a retainer, Not Wanted, a direct consultation → conflict "not-open"', async () => {
  const off = on();
  try {
    for (const extra of [{ bookingStatus: 'Booked' }, { retainerSent: '2026-12-01' }, { outcome: 'Not Wanted' }, { conversionStatus: 'Retained' }]) {
      const w = world(extra);
      try {
        await rejects(act('leadPlanSave', { rev: 0, urgency: 'urgent' }), (e) => {
          assert.equal(e.code, 'not-open', JSON.stringify(extra));
          assert.equal(e.message, 'This lead is not open (booked, retainer, case, or Not Wanted). Nothing was changed.');
        });
        assert.equal(w.calls.writes.length, 0);
      } finally { w.done(); }
    }
  } finally { off(); }
});

test('a cell that could not be read → conflict "unread"; it is never taken as empty, nothing is written', async () => {
  const off = on();
  try {
    for (const cell of ['{not json', '{"v":2,"rev":1}', 'x'.repeat(1600), '{"v":1,"rev":1,"u":{"val":"maybe"}}']) {
      const w = world({ leadPlan: cell });
      try {
        await rejects(act('leadPlanSave', { rev: 0, urgency: 'urgent' }), (e) => {
          assert.equal(e.code, 'unread'); assert.equal(e.message, "This lead's plan could not be read. Nothing was changed.");
        });
        assert.equal(w.calls.writes.length, 0);
      } finally { w.done(); }
    }
  } finally { off(); }
});

test('a lead that is not there → 404 (notFound)', async () => {
  const off = on(); const w = world();
  try { await rejects(act('leadPlanSave', { rev: 0 }, ME, '999'), (e) => assert.equal(e.notFound, true)); } finally { w.done(); off(); }
});

// ── the save itself ──────────────────────────────────────────────────────────

test('a plain save: ONE write of the cell (read back, patched copy), who + when stamped, f set once, rev+1, no note', async () => {
  const off = on(); const w = world();
  try {
    const ans = await act('leadPlanSave', { rev: 0, urgency: 'urgent', readiness: 'ready', next: 'consultation', due: TODAY });
    assert.equal(ans.ok, true); assert.equal(ans.message, 'Lead plan saved.');
    assert.equal(ans.noted, false); assert.equal(w.calls.notes.length, 0, 'a plain save posts no note');
    assert.equal(ans.leadOwner, '');
    assert.equal(w.calls.reads, 1); assert.equal(w.calls.writes.length, 1);
    const wr = w.calls.writes[0];
    assert.deepEqual(Object.keys(wr.fields), ['leadPlan'], 'the owner did not change: the cell only');
    assert.deepEqual(wr.opts, { readBack: ['leadPlan'], snapshot: 'patch', clearKeys: [] });
    const cell = JSON.parse(wr.fields.leadPlan);
    const stamp = { by: 'Melanie', at: '2026-12-07T15:30:00.000Z' };
    assert.deepEqual(cell, { v: 1, rev: 1, f: stamp, u: { val: 'urgent', ...stamp }, r: { val: 'ready', ...stamp }, n: { val: 'consultation', due: TODAY, ...stamp } });
    assert.equal(w.calls.stale, 1, 'the Leads list is marked stale');
    // the answer is the same block as the lead page's, redrawn from the new cell
    assert.equal(ans.leadPlan.state, 'ok'); assert.equal(ans.leadPlan.rev, 1); assert.equal(ans.leadPlan.lane, 'red');
    assert.deepEqual(ans.leadPlan.lastSaved, { by: 'Melanie', at: '2026-12-07 10:30' }, 'shown in Toronto time');

    // a second save by someone else: only the changed part is re-stamped, f stays
    LP.io.now = () => NOW + 3600e3;
    const ans2 = await act('leadPlanSave', { rev: 1, urgency: 'urgent', readiness: 'future', next: 'consultation', due: TODAY }, { name: 'Arpit Patel', email: 'a@example.com', verified: true });
    const c2 = JSON.parse(w.calls.writes[1].fields.leadPlan);
    assert.equal(c2.rev, 2);
    assert.deepEqual(c2.f, stamp, 'first classified is never changed');
    assert.deepEqual(c2.u, { val: 'urgent', ...stamp }, 'urgency not changed → its stamp kept');
    assert.deepEqual(c2.r, { val: 'future', by: 'Arpit', at: '2026-12-07T16:30:00.000Z' });
    assert.equal(ans2.leadPlan.lane, 'orange');
  } finally { w.done(); off(); }
});

test('the same values again → "No change.", nothing written', async () => {
  const off = on();
  const cell = R.serialize({ v: 1, rev: 4, f: { by: 'Melanie', at: '2026-12-07T15:00:00Z' }, u: { val: 'standard', by: 'Melanie', at: '2026-12-07T15:00:00Z' } });
  const w = world({ leadPlan: cell, leadOwner: 'Prajawal' });
  try {
    const ans = await act('leadPlanSave', { rev: 4, urgency: 'standard', person: 'Prajawal' });
    assert.equal(ans.message, 'No change.'); assert.equal(w.calls.writes.length, 0); assert.equal(ans.leadPlan.rev, 4);
  } finally { w.done(); off(); }
});

test('the person: Lead Owner written ONLY when it changed, cleared with clearKeys; an off-roster owner sent back unchanged is fine', async () => {
  const off = on();
  try {
    let w = world({ leadOwner: 'Melanie' });
    try {
      const ans = await act('leadPlanSave', { rev: 0, urgency: 'standard', person: 'Prajawal' });
      assert.deepEqual(w.calls.writes[0].fields.leadOwner, 'Prajawal');
      assert.equal(ans.leadOwner, 'Prajawal'); assert.ok(!/Prajawal/.test(w.calls.writes[0].fields.leadPlan), 'the person is never in the cell');
      assert.ok(!ans.leadPlan.duty.missing.includes('person'));
    } finally { w.done(); }
    w = world({ leadOwner: 'Melanie' });
    try {
      await act('leadPlanSave', { rev: 0, person: '' });
      assert.equal(w.calls.writes[0].fields.leadOwner, '');
      assert.deepEqual(w.calls.writes[0].opts.clearKeys, ['leadOwner']);
    } finally { w.done(); }
    w = world({ leadOwner: 'Faran Arshad' });   // added by someone signed in, not on the roster
    try {
      await act('leadPlanSave', { rev: 0, urgency: 'standard', person: 'Faran Arshad' });
      assert.deepEqual(Object.keys(w.calls.writes[0].fields), ['leadPlan']);
      await rejects(act('leadPlanSave', { rev: 1, person: 'Nobody Here' }), (e) => { assert.equal(e.badRequest, true); assert.equal(e.message, 'Choose a person from the list.'); });
    } finally { w.done(); }
  } finally { off(); }
});

test('a signed-in name not on the roster is stored as Monday gives it', async () => {
  const off = on(); const w = world();
  try {
    await act('leadPlanSave', { rev: 0, urgency: 'standard' }, { name: 'Faran Arshad', email: 'f@example.com', verified: true });
    assert.equal(JSON.parse(w.calls.writes[0].fields.leadPlan).u.by, 'Faran Arshad');
  } finally { w.done(); off(); }
});

test('the rules refuse with 400: by-when needed (FQ5), a past day, close, a step that does not fit; an overdue lead can change urgency', async () => {
  const off = on();
  try {
    let w = world();
    try {
      await rejects(act('leadPlanSave', { rev: 0, urgency: 'standard', readiness: 'ready', next: 'consultation' }), (e) => assert.equal(e.message, 'Choose by when.'));
      await rejects(act('leadPlanSave', { rev: 0, next: 'nurture', due: '2026-12-06' }), (e) => assert.equal(e.message, 'Choose today or a later day.'));
      await rejects(act('leadPlanSave', { rev: 0, next: 'close' }), (e) => assert.equal(e.message, 'Use Close lead to close a lead.'));
      await rejects(act('leadPlanSave', { rev: 0, urgency: 'standard', readiness: 'info', next: 'consultation', due: TODAY }), (e) => assert.equal(e.field, 'next'));
      const partial = await act('leadPlanSave', { rev: 0, urgency: 'standard' });
      assert.equal(partial.ok, true, 'a partial save with no next step yet is allowed');
      assert.equal(w.calls.writes.length, 1);
    } finally { w.done(); }
    const overdue = R.serialize({ v: 1, rev: 2, f: { by: 'M', at: '2026-12-01T15:00:00Z' }, u: { val: 'standard', by: 'M', at: '2026-12-01T15:00:00Z' }, r: { val: 'ready', by: 'M', at: '2026-12-01T15:00:00Z' }, n: { val: 'consultation', due: '2026-12-03', by: 'M', at: '2026-12-01T15:00:00Z' } });
    w = world({ leadPlan: overdue });
    try {
      const ans = await act('leadPlanSave', { rev: 2, urgency: 'urgent' });
      assert.equal(ans.ok, true);
      assert.equal(JSON.parse(w.calls.writes[0].fields.leadPlan).n.due, '2026-12-03', 'the date did not have to move');
      assert.equal(ans.leadPlan.duty.overdue, true);
    } finally { w.done(); }
  } finally { off(); }
});

test('the cell is never cut short: over 1,500 characters → 400, nothing written', async () => {
  const off = on(); const w = world();
  const keep = R.MAX_CELL_CHARS;
  try {
    // the real limit cannot be reached by a Part A save; a lower one shows the refusal path
    require('../src/services/leadPlanRules').MAX_CELL_CHARS = 50;
    await rejects(act('leadPlanSave', { rev: 0, urgency: 'standard', readiness: 'ready' }), (e) => { assert.equal(e.badRequest, true); assert.match(e.message, /too long/); });
    assert.equal(w.calls.writes.length, 0);
  } finally { require('../src/services/leadPlanRules').MAX_CELL_CHARS = keep; w.done(); off(); }
});

// ── the review ───────────────────────────────────────────────────────────────

test('an open review: Urgent / Standard are refused on a save; "I have reviewed it" writes h AND u in ONE write, then ONE note', async () => {
  const off = on();
  const w = world({ deadlineDate: '2026-05-01', priority: 'High' });
  try {
    await rejects(act('leadPlanSave', { rev: 0, urgency: 'urgent' }), (e) => { assert.equal(e.field, 'urgency'); assert.match(e.message, /I have reviewed it/); });
    const manual = await act('leadPlanSave', { rev: 0, urgency: 'review' });
    assert.equal(manual.ok, true, 'choosing "Human review required" by hand is allowed');
    const ans = await act('leadPlanClearReview', { rev: 1, to: 'urgent', sig: 'dl:2026-05-01' });
    assert.equal(ans.message, 'Review done. Urgency set to Urgent.');
    assert.equal(w.calls.writes.length, 2);
    const cell = JSON.parse(w.calls.writes[1].fields.leadPlan);
    const stamp = { by: 'Melanie', at: '2026-12-07T15:30:00.000Z' };
    assert.deepEqual(cell.h, { sig: 'dl:2026-05-01', to: 'urgent', ...stamp });
    assert.deepEqual(cell.u, { val: 'urgent', ...stamp }, 'the urgency is set by the same write');
    assert.equal(cell.rev, 2);
    assert.equal(w.calls.notes.length, 1, 'exactly one note');
    assert.equal(w.calls.notes[0].text, 'Lead plan: review done by Melanie (Deadline date 2026-05-01 (passed)). Urgency set to Urgent.');
    assert.equal(ans.noted, true);
    assert.equal(ans.leadPlan.review.open, false);
    assert.equal(ans.leadPlan.review.clearedBy, 'Melanie'); assert.equal(ans.leadPlan.review.clearedAt, '2026-12-07 10:30');
    assert.equal(ans.leadPlan.effectiveUrgency, 'urgent');
    // the note is not a remark (it never counts as a first action)
    assert.doesNotMatch(`🧑‍💼 <b>[Consultant portal]</b> ${w.calls.notes[0].text}`, /^\s*📝\s*\[Remark/);
  } finally { w.done(); off(); }
});

test('review clear: the note is posted AFTER the lock is released; a failed note leaves the save standing (noted:false)', async () => {
  const off = on();
  const w = world({ removalOrder: 'Yes' });
  let heldAtNote = null;
  LP.io.postNote = async () => { heldAtNote = mutex.holdsLeadLock('77'); return false; };
  try {
    const ans = await act('leadPlanClearReview', { rev: 0, to: 'standard', sig: 'ro' });
    assert.equal(heldAtNote, false, 'the lock was released before the note');
    assert.equal(ans.ok, true); assert.equal(ans.noted, false);
    assert.equal(w.calls.writes.length, 1);
  } finally { w.done(); off(); }
});

test('review clear with no open review → 400, nothing written', async () => {
  const off = on(); const w = world();
  try {
    await rejects(act('leadPlanClearReview', { rev: 0, to: 'urgent', sig: '' }), (e) => assert.equal(e.badRequest, true));
    assert.equal(w.calls.writes.length, 0);
  } finally { w.done(); off(); }
});

test('review clear: a reason added after the page loaded (the rev does not move) → conflict "stale", nothing written (review 12-08)', async () => {
  const off = on();
  // 10:00 the page shows only the removal order
  const w = world({ removalOrder: 'Yes' });
  try {
    const shown = LP.planBlock({ ...w.state.lead }, R.parse(''), { routedName: '', now: NOW });
    assert.equal(shown.review.sig, 'ro', 'the page gets the reasons it shows as a fingerprint');
    // 10:02 a Deadline Date is set on the lead's own column (the plan's rev stays 0)
    w.state.lead.deadlineDate = '2026-12-10';
    await rejects(act('leadPlanClearReview', { rev: 0, to: 'standard', sig: shown.review.sig }), (e) => {
      assert.equal(e.conflict, true); assert.equal(e.code, 'stale');
      assert.equal(e.message, 'The reasons to review changed just now. Nothing was saved.');
    });
    assert.equal(w.calls.writes.length, 0); assert.equal(w.calls.notes.length, 0);
    // after a reload the person sees both reasons, and the clear goes through
    const ans = await act('leadPlanClearReview', { rev: 0, to: 'urgent', sig: 'dl:2026-12-10|ro' });
    assert.equal(ans.ok, true);
    assert.equal(JSON.parse(w.calls.writes[0].fields.leadPlan).h.sig, 'dl:2026-12-10|ro');
  } finally { w.done(); off(); }
});

test('the owner changed by someone else after the box was filled → conflict "stale", the newer owner is never undone (review 12-08)', async () => {
  const off = on();
  const w = world({ leadOwner: 'Arpit' });   // the box was filled with Prajawal; Arpit was set since (Monday / consultation page)
  try {
    await rejects(act('leadPlanSave', { rev: 0, urgency: 'standard', person: 'Prajawal', ownerWas: 'Melanie' }), (e) => {
      assert.equal(e.conflict, true); assert.equal(e.code, 'stale');
      assert.equal(e.message, 'The owner was changed by someone else just now. Nothing was saved.');
    });
    assert.equal(w.calls.writes.length, 0);
    // the box filled from the owner as it is: saved
    const ans = await act('leadPlanSave', { rev: 0, urgency: 'standard', person: 'Prajawal', ownerWas: 'Arpit' });
    assert.equal(ans.leadOwner, 'Prajawal');
    assert.equal(w.calls.writes[0].fields.leadOwner, 'Prajawal');
  } finally { w.done(); off(); }
});

test('a cell holding a part this build does not know is never rewritten (could not read)', async () => {
  const off = on();
  const w = world({ leadPlan: '{"v":1,"rev":3,"u":{"val":"urgent","by":"A","at":"T"},"lane":"red"}' });
  try {
    await rejects(act('leadPlanSave', { rev: 3, readiness: 'ready' }), (e) => { assert.equal(e.conflict, true); assert.equal(e.code, 'unread'); });
    assert.equal(w.calls.writes.length, 0);
  } finally { w.done(); off(); }
});

// ── the write: read back from the mutation's own answer ──────────────────────

test('updateLead readBack: confirmed from the SAME mutation answer (re-spaced JSON is fine); a mismatch → unconfirmed, never retried', async () => {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = COL;
  const qs = [];
  let answerText = null;
  const r1 = stub(mondayApi, 'query', async (q, v) => { qs.push({ q, v }); return { change_multiple_column_values: { id: '77', column_values: [{ id: COL, text: answerText }] } }; });
  const r2 = stub(snap, 'patchLead', () => true);
  let invalidated = 0; const r3 = stub(snap, 'invalidate', () => { invalidated++; });
  try {
    const sent = R.serialize({ v: 1, rev: 1, u: { val: 'urgent', by: 'M', at: 'x' } });
    answerText = JSON.stringify(JSON.parse(sent), null, 2);
    await leadService.updateLead('77', { leadPlan: sent }, { readBack: ['leadPlan'], snapshot: 'patch' });
    assert.equal(qs.length, 1);
    assert.match(qs[0].q, new RegExp(`column_values\\(ids: \\["${COL}"\\]\\) \\{ id text \\}`), 'the read-back is in the mutation itself');
    assert.equal(invalidated, 0, 'a confirmed patch save does not invalidate the copy');
    answerText = R.serialize({ v: 1, rev: 0 });
    await rejects(leadService.updateLead('77', { leadPlan: sent }, { readBack: ['leadPlan'], snapshot: 'patch' }), (e) => {
      assert.equal(e.unconfirmed, true); assert.equal(e.message, 'Saved, but the saved copy could not be confirmed — reload.');
    });
    assert.equal(qs.length, 2, 'never retried');
    assert.equal(invalidated, 1, 'unconfirmed: the copy is invalidated as always');
    answerText = null;
    await rejects(leadService.updateLead('77', { leadPlan: sent }, { readBack: ['leadPlan'] }), (e) => assert.equal(e.unconfirmed, true));
    // old callers: the mutation text is exactly as before
    await leadService.updateLead('77', { leadOwner: 'Melanie' });
    assert.match(qs[qs.length - 1].q, /create_labels_if_missing: true\) \{ id \}\n/);
  } finally { r3(); r2(); r1(); board.columns.leadPlan = keepCol; }
});

test('an unconfirmed write through the save: the error reaches the page (502 at the route) and the list is still marked stale', async () => {
  const off = on(); const w = world();
  LP.io.updateLead = async () => { const e = new Error('Saved, but the saved copy could not be confirmed — reload.'); e.unconfirmed = true; throw e; };
  try {
    await rejects(act('leadPlanSave', { rev: 0, urgency: 'standard' }), (e) => assert.equal(e.unconfirmed, true));
    assert.equal(w.calls.stale, 1);
  } finally { w.done(); off(); }
});

// ── the queue cache ──────────────────────────────────────────────────────────

test('after a save the Leads queue cache keeps its shape and only `at` is 0', async () => {
  const cache = portal._leadsQueueCacheForTests();
  const keep = { ...cache };
  Object.assign(cache, { at: 12345, rows: [{ id: '1' }], glance: { a: 1 }, glanceOn: true, lqOn: true, closeOn: false });
  try {
    portal.markLeadsQueueStale();
    assert.deepEqual(portal._leadsQueueCacheForTests(), { at: 0, rows: [{ id: '1' }], glance: { a: 1 }, glanceOn: true, lqOn: true, closeOn: false });
    assert.equal(portal._leadsQueueCacheForTests(), cache, 'the same object — not a reset');
    // and the save calls it through its io seam by default
    assert.match(LP.io.markStale.toString(), /markLeadsQueueStale\(\)/);
  } finally { Object.assign(cache, keep); }
});

// ── the old owner box ────────────────────────────────────────────────────────

test('saveLeadOwner on an OPEN lead while the Lead plan box is on → conflict "use-plan" after the one read, nothing written', async () => {
  for (const mode of ['panel', 'on']) {
    const off = on(mode);
    let reads = 0; const writes = [], notes = [];
    const lead = { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadOwner: 'Arpit', leadPlan: '' };
    const r1 = stub(leadService, 'getLead', async () => { reads++; return { ...lead }; });
    const r2 = stub(leadService, 'updateLead', async (id, f) => { writes.push(f); });
    const r3 = stub(mondayApi, 'query', async (q) => { notes.push(q); return {}; });
    try {
      await rejects(portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Melanie', actor: ME }), (e) => {
        assert.equal(e.conflict, true); assert.equal(e.code, 'use-plan'); assert.equal(e.message, 'Change the person in the Lead plan box.');
      });
      assert.equal(reads, 1, 'one read');
      assert.deepEqual(writes, []); assert.deepEqual(notes, [], 'no write, no note');
      // a plan cell that cannot be read does not change it: the lead is open by its own columns
      lead.leadPlan = '{"v":9,"rev":1}';
      await rejects(portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Melanie', actor: ME }), (e) => assert.equal(e.code, 'use-plan'));
      assert.deepEqual(writes, []);
      // the shape is checked first (no read), and a missing lead is "not found", not "use-plan"
      reads = 0;
      await rejects(portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Not A Person', actor: ME }), (e) => assert.equal(e.badRequest, true));
      assert.equal(reads, 0);
      r1(); const r1b = stub(leadService, 'getLead', async () => null);
      try { await rejects(portal.applyAction({ leadId: '78', action: 'saveLeadOwner', value: 'Melanie', actor: ME }), (e) => assert.equal(e.notFound, true)); } finally { r1b(); }
    } finally { r3(); r2(); r1(); off(); }
  }
});

test('saveLeadOwner on a lead that has MOVED ON while the Lead plan box is on (Faran PA-Q1 = A): one read, one write, one note', async () => {
  const moved = [
    ['booked', { bookingStatus: 'Booked' }],
    ['Not Wanted', { outcome: 'Not Wanted' }],
    ['retainer', { retainerSigned: '2026-12-01' }],
    ['a case', { conversionStatus: 'Retained', clientMasterItemId: '9001' }],
    ['booked, plan cell unreadable', { bookingStatus: 'Booked', leadPlan: '{"v":9,"rev":1}' }],
  ];
  for (const [why, cols] of moved) {
    const off = on();
    let reads = 0; const writes = [], qs = [];
    const lead = { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadOwner: 'Arpit', leadPlan: R.serialize({ v: 1, rev: 2 }), ...cols };
    const r1 = stub(leadService, 'getLead', async () => { reads++; return { ...lead }; });
    const r2 = stub(leadService, 'updateLead', async (id, f, o) => { writes.push({ id, f, o }); });
    const r3 = stub(mondayApi, 'query', async (q, vars) => { qs.push({ q, vars }); return {}; });
    try {
      assert.equal(portal.leadMovedOn(lead), true, why);
      const ans = await portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Prajawal', actor: ME });
      assert.equal(ans.ok, true); assert.equal(ans.message, 'Lead owner: Prajawal.'); assert.equal(ans.leadOwner, 'Prajawal');
      assert.equal(reads, 1, `${why}: one read`);
      assert.deepEqual(writes, [{ id: '77', f: { leadOwner: 'Prajawal' }, o: { clearKeys: [] } }], `${why}: one write, the owner only`);
      assert.equal(qs.length, 1, `${why}: one note`);
      assert.match(JSON.stringify(qs[0]), /Lead owner set to Prajawal \(was Arpit\) by Melanie Smith\./);
      // the same owner again: no change, nothing written
      lead.leadOwner = 'Prajawal';
      const same = await portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Prajawal', actor: ME });
      assert.equal(same.message, 'No change.'); assert.equal(writes.length, 1); assert.equal(qs.length, 1);
    } finally { r3(); r2(); r1(); off(); }
  }
});

test('switched off (or the column not made): saveLeadOwner on an open lead is as before — one read, one write, one note', async () => {
  for (const [mode, col] of [['off', COL], [null, COL], ['panel', '']]) {
    const keepCol = board.columns.leadPlan; board.columns.leadPlan = col;
    const env = setEnv({ LEAD_QUALIFY: mode });
    let reads = 0; const writes = [], qs = [];
    const r1 = stub(leadService, 'getLead', async () => { reads++; return { id: '77', fullName: 'Test Person', bookingStatus: 'Not Yet', leadOwner: '' }; });
    const r2 = stub(leadService, 'updateLead', async (id, f) => { writes.push(f); });
    const r3 = stub(mondayApi, 'query', async (q) => { qs.push(q); return {}; });
    try {
      const ans = await portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Melanie', actor: ME });
      assert.equal(ans.message, 'Lead owner: Melanie.');
      assert.equal(reads, 1); assert.deepEqual(writes, [{ leadOwner: 'Melanie' }]); assert.equal(qs.length, 1);
    } finally { r3(); r2(); r1(); env(); board.columns.leadPlan = keepCol; }
  }
});

test('the lead detail says whether the lead has moved on (leadMovedOn) only with the Lead plan on — the same rule as the save', () => {
  const R0 = require('../src/services/leadPlanRules');
  for (const [lead, movedOn] of [
    [{ bookingStatus: 'Not Yet' }, false], [{ bookingStatus: 'Booked' }, true], [{ outcome: 'Not Wanted' }, true],
    [{ retainerSent: '2026-12-01' }, true], [{ bookingStatus: 'Not Yet', leadPlan: 'garbage' }, false],
  ]) {
    assert.equal(portal.leadMovedOn(lead), movedOn, JSON.stringify(lead));
    const p = R0.parse(lead.leadPlan);
    assert.equal(R0.isOpen(lead, p.ok ? p.plan : null, false), !movedOn, 'the Lead plan box says the same');
  }
});

test('saveLeadOwner (switch off) writes under the lead lock: it waits for a Lead plan save holding the lead', async () => {
  const writes = [];
  const r1 = stub(leadService, 'getLead', async (id) => ({ id, leadOwner: 'Melanie' }));
  const r2 = stub(leadService, 'updateLead', async (id, f) => { writes.push(f); });
  const r3 = stub(mondayApi, 'query', async () => ({}));
  try {
    let release; const held = new Promise((r) => { release = r; });
    const holder = mutex.withLeadLock('77', () => held);
    const p = portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Prajawal', actor: ME });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(writes.length, 0, 'not written while the lead is held');
    release(); await holder;
    const ans = await p;
    assert.equal(ans.message, 'Lead owner: Prajawal.');
    assert.deepEqual(writes, [{ leadOwner: 'Prajawal' }]);
    assert.equal(portal.LEAD_PLAN_LOCK_WAIT_MS, 20000);
  } finally { r3(); r2(); r1(); }
});

test('saveLeadOwner: a lock that stays busy → conflict "busy", nothing written', async () => {
  const writes = [];
  const r1 = stub(leadService, 'getLead', async (id) => ({ id, leadOwner: 'Melanie' }));
  const r2 = stub(leadService, 'updateLead', async (id, f) => { writes.push(f); });
  const r3 = stub(mutex, 'withLeadLockOrSkip', async () => ({ busy: true }));
  try {
    await rejects(portal.applyAction({ leadId: '77', action: 'saveLeadOwner', value: 'Prajawal', actor: ME }), (e) => assert.equal(e.code, 'busy'));
    assert.equal(writes.length, 0);
  } finally { r3(); r2(); r1(); }
});

// ── the webhook ignores the Lead plan column ─────────────────────────────────

test('the Lead Board webhook ignores a Lead plan column event (it acts on outcome, retainer signed / fee, booking invite only)', async () => {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = COL;
  const fired = [];
  const r2s = require('../src/services/retainerService2');
  const restore = [
    ...['onOutcomeRetain', 'onRetainerSigned', 'maybeSendRetainerAgreement', 'maybeSendRetainerPaymentLink'].map((k) => stub(r2s, k, async () => { fired.push(k); })),
    stub(require('../src/services/blacklistService'), 'addFromLeadId', async () => { fired.push('blacklist'); return {}; }),
    stub(require('../src/services/bookingService'), 'sendBookingInvite', async () => { fired.push('invite'); }),
    stub(snap, 'invalidate', () => { fired.push('invalidate'); }),
  ];
  try {
    const router = require('../src/routes/phase2');
    const layer = router.stack.find((l) => l.route && l.route.path === '/webhook/lead' && l.route.methods.post);
    const handlers = layer.route.stack.map((s) => s.handle);
    const handler = handlers[handlers.length - 1];
    let answered = null;
    await handler({ body: { event: { pulseId: 77, columnId: COL, value: { text: '{"v":1,"rev":1}' } } } }, { json: (b) => { answered = b; } });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(answered, { status: 'received' });
    assert.deepEqual(fired, [], 'nothing fires, the copy is not invalidated');
  } finally { restore.reverse().forEach((r) => r()); board.columns.leadPlan = keepCol; }
});
