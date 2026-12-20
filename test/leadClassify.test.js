'use strict';
/**
 * The new Leads page, build step 2: the single classify (leadClassifyRules.decide / mergeClassify and
 * leadClassifyService.classifyOne). Offline: every Monday call goes through a fake io; nothing else is reached.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../src/services/leadClassifyRules');
const S = require('../src/services/leadClassifyService');
const rules = require('../src/services/leadPlanRules');
const CW = require('../config/leadCategoryWords');
const W = require('../config/leadsPortalWords');

const AT = '2026-12-18T15:00:00Z';     // a Friday in Toronto
const TODAY = '2026-12-18';
const cell = (o) => JSON.stringify({ v: 1, rev: 3, ...o });
const lead = (o) => ({ id: '901', fullName: 'Person', bookingStatus: 'Not Yet', leadOwner: '', leadPlan: '', outcome: '', ...o });
const plan = (l) => rules.parse(l.leadPlan).plan;
const run = (l, target, extra) => R.decide({ lead: l, plan: plan(l), target, reason: 'Called them today', seen: plan(l).rev, by: 'Melanie', byOnRoster: true, at: AT, today: TODAY, closeOn: false, ...extra });

test('mergeClassify: every target round-trips; FORM per decision 33; q replaces q; rev + 1', () => {
  const prev = rules.parse(cell({ f: { by: 'A', at: '2026-12-01T00:00:00Z' }, u: { val: 'standard', by: 'A', at: 'x' }, r: { val: 'future' }, n: { val: 'nurture', due: '2026-12-30' }, h: { sig: 'ro', to: 'urgent' }, q: { cat: 'future', why: 'old reason' } })).plan;
  for (const t of R.TARGETS) {
    const out = R.mergeClassify(prev, t, R.defaultDue(t, TODAY), 'new reason', 'Melanie', AT);
    assert.ok(rules.parse(rules.serialize(out)).ok, t);
    assert.equal(out.rev, 4);
    assert.deepEqual(out.q, { cat: t, why: 'new reason', by: 'Melanie', at: AT });
    assert.ok(out.h, 'the cleared review is kept');
    assert.equal(out.f.by, 'A', 'the first-classified stamp is kept');
  }
  const ur = R.mergeClassify(prev, 'urgent-ready', TODAY, 'x x x', 'M', AT);
  assert.deepEqual([ur.u.val, ur.r.val, ur.n.val, ur.n.due], ['urgent', 'ready', 'consultation', TODAY]);
  const uu = R.mergeClassify(prev, 'urgent-unclear', '2026-12-21', 'x x x', 'M', AT);
  assert.equal(uu.r, undefined, 'readiness removed'); assert.equal(uu.n.val, 'assess'); assert.equal(uu.n.due, '2026-12-21');
  const fp = R.mergeClassify(prev, 'future', '2026-12-21', 'x x x', 'M', AT);
  assert.equal(fp.u.by, 'A', 'an unchanged urgency keeps its stamp');
  assert.equal(R.mergeClassify(prev, 'getting-info', '2026-12-21', 'x x x', 'M', AT).n.val, 'getinfo');
  const nf = R.mergeClassify(prev, 'no-fit', '', 'x x x', 'M', AT);
  assert.equal(nf.n, undefined); assert.equal(nf.u.val, 'standard');
  const none = R.mergeClassify(prev, 'none', '', 'x x x', 'M', AT);
  assert.deepEqual([none.u, none.r, none.n], [undefined, undefined, undefined]);
  assert.equal(R.mergeClassify({ v: 1, rev: 0 }, 'none', '', 'x x x', 'M', AT).f, undefined, 'none never adds f');
  assert.equal(R.mergeClassify({ v: 1, rev: 0 }, 'standard-ready', '2026-12-21', 'x x x', 'M', AT).f.by, 'M');
});

test('the classify lands the lead in the picked category on the list (lane / homeOf)', () => {
  for (const t of ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'getting-info', 'none']) {
    const l = t === 'none' ? lead({ leadPlan: cell({ u: { val: 'standard' } }) }) : lead();
    const d = run(l, t);
    assert.equal(d.ok, true, t);
    assert.equal(R.homeNow({ ...l, leadPlan: d.fields.leadPlan }, d.plan, TODAY, false), t);
    if (d.plan.n && d.plan.n.val) assert.ok(rules.allowedNext(d.plan.u && d.plan.u.val, d.plan.r && d.plan.r.val).includes(d.plan.n.val), t);
  }
});

test('due days: urgent-ready today; others next WORKING day (Friday -> Monday)', () => {
  assert.equal(run(lead(), 'urgent-ready').due, TODAY);
  assert.equal(run(lead(), 'standard-ready').due, '2026-12-21');
  assert.equal(run(lead(), 'no-fit').due, '');
});

test('decide: refusals in order — closed, not-open, held (every target), outcome, already, stale, too-long', () => {
  const closedCell = cell({ n: { val: 'close' }, c: { reason: 'not-viable' } });
  assert.equal(run(lead({ leadPlan: closedCell }), 'future').code, 'closed', 'a closure on record (closing off) is not reopened');
  assert.equal(run(lead({ outcome: 'Not Wanted' }), 'future').code, 'not-open');
  assert.equal(run(lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' }), 'future').code, 'not-open');
  for (const t of R.TARGETS) {
    const d = run(lead({ removalOrder: 'Yes' }), t);
    assert.equal(d.code, 'held', t); assert.deepEqual(d.heldWhy, ['ro']);
  }
  assert.equal(run(lead({ outcome: 'Newsletter' }), 'future').code, 'outcome');
  assert.equal(run(lead({ outcome: 'Newsletter' }), 'no-fit').code, 'already');
  assert.equal(run(lead({ webinar: 'Yes' }), 'no-fit').code, 'outcome', 'a Webinar-marked lead is not moved');
  const ur = cell({ u: { val: 'urgent' }, r: { val: 'ready' }, n: { val: 'consultation', due: TODAY } });
  const a = run(lead({ leadPlan: ur }), 'urgent-ready');
  assert.equal(a.code, 'already'); assert.equal(a.home, 'urgent-ready');
  assert.equal(run(lead(), 'none').code, 'already', 'nothing to remove');
  assert.equal(run(lead({ leadPlan: ur }), 'future', { seen: 2 }).code, 'stale');
  assert.equal(run(lead(), 'future', { reason: 'abc' }).code, 'too-short');
  assert.equal(run(lead(), 'future', { reason: 'x'.repeat(201) }).code, 'too-long');
  const big = cell({ u: { val: 'standard', by: 'b'.repeat(1300) } });
  assert.equal(run(lead({ leadPlan: big }), 'future').code, 'too-long');
});

test('decide: owner only when none and the classifier is on the roster; no-fit writes Newsletter (+ the follow-up date cleared when asked)', () => {
  assert.equal(run(lead(), 'future').fields.leadOwner, 'Melanie');
  assert.equal(run(lead({ leadOwner: 'Gauri' }), 'future').fields.leadOwner, undefined);
  assert.equal(run(lead(), 'future', { byOnRoster: false }).fields.leadOwner, undefined);
  assert.equal(run(lead({ leadPlan: cell({ u: { val: 'standard' } }) }), 'none').fields.leadOwner, undefined);
  const nf = run(lead({ outcome: 'Follow-Up', followUpDate: '2026-12-30' }), 'no-fit', { followUpClear: true });
  assert.equal(nf.fields.outcome, 'Newsletter');
  assert.deepEqual(nf.clearKeys, ['followUpDate']);
  assert.deepEqual(run(lead(), 'no-fit').clearKeys, []);
});

// ── classifyOne with a fake io ──
function fakeIo(l, o = {}) {
  const calls = { read: 0, write: [], notes: [], email: [], stale: 0 };
  const keep = { ...S.io };
  Object.assign(S.io, {
    copy: () => ({ leads: [{ id: l.id }] }),
    getLead: async () => { calls.read++; return l; },
    updateLead: async (id, fields, opts) => { calls.write.push({ id, fields, opts }); if (o.writeErr) throw o.writeErr; },
    lock: async (id, w, fn) => (o.busy ? { busy: true } : fn()),
    postNote: async (id, text) => { calls.notes.push(text); return true; },
    notifyOutcome: async (a) => { calls.email.push(a); return { sent: true }; },
    markStale: () => { calls.stale++; },
    closeOn: () => false,
    followUpRequired: () => true,
    now: () => Date.parse(AT),
  });
  return { calls, restore: () => Object.assign(S.io, keep) };
}
const actor = { name: 'Melanie', email: 'mel@example.com', verified: true };

test('classifyOne: changed = 1 read + 1 write (readBack leadPlan, patch), no note for a plan target; the "was" values returned', async () => {
  const l = lead({ leadPlan: cell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: '2026-12-20' } }) });
  const f = fakeIo(l);
  try {
    const r = await S.classifyOne({ leadId: '901', target: 'future', reason: 'Wants to wait a year', seen: 3, actor });
    assert.equal(r.code, 'changed');
    assert.equal(f.calls.read, 1); assert.equal(f.calls.write.length, 1); assert.equal(f.calls.notes.length, 0);
    assert.deepEqual(f.calls.write[0].opts.readBack, ['leadPlan']); assert.equal(f.calls.write[0].opts.snapshot, 'patch');
    assert.equal(JSON.parse(f.calls.write[0].fields.leadPlan).q.why, 'Wants to wait a year');
    assert.deepEqual(r.before, { home: 'standard-ready', next: 'consultation', due: '2026-12-20', owner: '' });
    assert.equal(r.owner, 'Melanie'); assert.equal(r.next, 'nurture'); assert.equal(r.due, '2026-12-21'); assert.equal(r.planRev, 4);
    assert.equal(r.words, CW.DEMO.future);
    assert.ok(!JSON.stringify(r).includes('mel@example.com'));
  } finally { f.restore(); }
});

test('classifyOne: New & unreviewed posts ONE note naming who; No Current Service Fit posts the approved note and today\'s staff email', async () => {
  let f = fakeIo(lead({ leadPlan: cell({ u: { val: 'standard' } }) }));
  try {
    const r = await S.classifyOne({ leadId: '901', target: 'none', reason: 'Wrongly classified', seen: 3, actor });
    assert.equal(r.code, 'changed');
    assert.deepEqual(f.calls.notes, ['Put back to New &amp; unreviewed by Melanie on 18 Dec 2026: urgency, readiness and next step removed.']);
  } finally { f.restore(); }
  f = fakeIo(lead({ outcome: 'Follow-Up', followUpDate: '2026-12-30' }));
  try {
    const r = await S.classifyOne({ leadId: '901', target: 'no-fit', reason: 'Not eligible <now>', seen: 0, actor });
    assert.equal(r.code, 'changed');
    assert.equal(f.calls.write[0].fields.outcome, 'Newsletter');
    assert.deepEqual(f.calls.write[0].opts.clearKeys, ['followUpDate']);
    assert.equal(f.calls.write[0].opts.snapshot, undefined, 'the copy is read again after an Outcome write');
    assert.deepEqual(f.calls.notes, ['Marked No Current Service Fit by Melanie on 18 Dec 2026. Reason: Not eligible &lt;now&gt;']);
    assert.equal(f.calls.email.length, 1); assert.equal(f.calls.email[0].to, 'Newsletter'); assert.equal(f.calls.email[0].from, 'Follow-Up');
    assert.equal(r.email, 'sent');
  } finally { f.restore(); }
});

test('classifyOne: refusals write nothing; busy and gone make no read; unconfirmed / failed say so', async () => {
  let f = fakeIo(lead({ removalOrder: 'Yes' }));
  try {
    const r = await S.classifyOne({ leadId: '901', target: 'future', reason: 'Calling back', seen: 3, actor });
    assert.equal(r.code, 'held'); assert.deepEqual(r.heldWhy, ['ro']); assert.equal(f.calls.write.length, 0); assert.equal(f.calls.read, 1);
  } finally { f.restore(); }
  f = fakeIo(lead(), { busy: true });
  try { assert.equal((await S.classifyOne({ leadId: '901', target: 'future', reason: 'Calling back', seen: 3, actor })).code, 'busy'); assert.equal(f.calls.read, 0); } finally { f.restore(); }
  f = fakeIo(lead());
  try { assert.equal((await S.classifyOne({ leadId: '999', target: 'future', reason: 'Calling back', seen: 3, actor })).code, 'gone'); assert.equal(f.calls.read, 0); } finally { f.restore(); }
  f = fakeIo(lead({ leadPlan: '{bad' }));
  try { assert.equal((await S.classifyOne({ leadId: '901', target: 'future', reason: 'Calling back', seen: 3, actor })).code, 'unread'); } finally { f.restore(); }
  f = fakeIo(lead(), { writeErr: Object.assign(new Error('x'), { unconfirmed: true }) });
  try {
    const r = await S.classifyOne({ leadId: '901', target: 'future', reason: 'Calling back', seen: 0, actor });
    assert.equal(r.code, 'unconfirmed'); assert.equal(f.calls.notes.length, 0); assert.equal(f.calls.stale, 1);
  } finally { f.restore(); }
  f = fakeIo(lead(), { writeErr: new Error('boom') });
  const keepWarn = console.warn; console.warn = () => {};
  try { assert.equal((await S.classifyOne({ leadId: '901', target: 'future', reason: 'Calling back', seen: 0, actor })).code, 'failed'); } finally { console.warn = keepWarn; f.restore(); }
});

test('the approved words are used as they are', () => {
  assert.equal(W.HELD_A + 'Removal order' + W.HELD_B, "Held for a safety review (Removal order). Review it on the lead's own page. Nothing was changed.");
  assert.equal(W.ALREADY_A + CW.DEMO.future + W.ALREADY_B, 'Already under Future Potential.');
  assert.deepEqual(W.MATCH_TYPES, { lead: 'Lead', booked: 'Booked consultation', consult: 'Consultation', retainer: 'Retainer in progress', case: 'Case' });
});
