'use strict';

// Closing a lead — the pure rules (Round 2 Part B step 4 = spec v3 step 5, PB-Q2 = A, 2026-12-09). All made-up data.

const test = require('node:test');
const assert = require('node:assert/strict');

const R = require('../src/services/leadPlanRules');

const TODAY = '2026-12-07';
const ROSTER = ['Gauri', 'Melanie', 'Prajawal', 'Arpit', 'Shafoli Kapur', 'Shermin'];
const lead = (o) => ({ id: '1', fullName: 'Test Person', bookingStatus: 'Not Yet', leadOwner: 'Melanie', ...o });
const plan = (o) => ({ v: 1, rev: 1, ...o });
const base = () => plan({ rev: 3, f: { by: 'A', at: 't0' }, u: { val: 'standard', by: 'A', at: 't1' }, r: { val: 'ready', by: 'A', at: 't1' },
  n: { val: 'consultation', due: '2026-12-09', by: 'A', at: 't1' }, h: { sig: 'crit', to: 'standard', by: 'A', at: 't1' } });
const closedPlan = () => R.mergeClose(base(), 'other', 'SECRET CLOSE TEXT', 'Melanie', '2026-12-05T03:00:00Z');

test('mergeClose / mergeReopen round-trip through parse: f kept, no due on close, reopen drops n only when it is Close', () => {
  const c = closedPlan();
  assert.deepEqual(c.c, { reason: 'other', text: 'SECRET CLOSE TEXT', by: 'Melanie', at: '2026-12-05T03:00:00Z' });
  assert.deepEqual(c.n, { val: 'close', by: 'Melanie', at: '2026-12-05T03:00:00Z' }, 'no due on the Close step');
  assert.deepEqual(c.f, { by: 'A', at: 't0' });
  assert.deepEqual([c.u, c.r, c.h], [base().u, base().r, base().h], 'u/r/h kept');
  assert.equal(c.rev, 4);
  const back = R.parse(R.serialize(c));
  assert.equal(back.ok, true);
  assert.deepEqual(back.plan, c);
  // not-viable stores no text
  const nv = R.mergeClose(plan({}), 'not-viable', 'ignored', 'Gauri', 'T');
  assert.deepEqual(nv.c, { reason: 'not-viable', by: 'Gauri', at: 'T' });
  assert.deepEqual(nv.f, { by: 'Gauri', at: 'T' }, 'f set when missing');
  assert.equal(nv.rev, 2);
  // reopen
  const ro = R.mergeReopen(c, 'Gauri', 'T2');
  assert.equal(ro.c, undefined);
  assert.equal(ro.n, undefined, 'the Close step goes');
  assert.deepEqual(ro.ro, { by: 'Gauri', at: 'T2' });
  assert.deepEqual([ro.f, ro.u, ro.r, ro.h], [c.f, c.u, c.r, c.h]);
  assert.equal(ro.rev, 5);
  assert.deepEqual(R.parse(R.serialize(ro)).plan, ro);
  // a closure left behind with another step (rollback): reopen keeps that step
  const odd = R.mergeReopen(plan({ n: { val: 'nurture', due: '2026-12-20' }, c: { reason: 'not-viable' } }), 'G', 'T');
  assert.deepEqual(odd.n, { val: 'nurture', due: '2026-12-20' });
  // only PART_KEYS are written
  for (const p of [c, ro, nv]) for (const k of Object.keys(p)) assert.ok(['v', 'rev', 'f', 'u', 'r', 'n', 'h', 'c', 'ro'].includes(k), k);
});

test('canClose: closing on, open lead, no retainer under way; an open deadline review does not block (PB-Q2 = A)', () => {
  assert.equal(R.canClose(lead({}), base(), true), true);
  assert.equal(R.canClose(lead({}), base(), false), false, 'closing off');
  assert.equal(R.canClose(lead({ deadlineDate: '2025-01-01' }), plan({}), true), true, 'a review does not block');
  assert.equal(R.canClose(lead({ conversionStatus: 'Retained' }), base(), true), false);
  assert.equal(R.canClose(lead({ conversionStatus: 'Retained — Awaiting Payment' }), base(), true), false);
  assert.equal(R.canClose(lead({ outcome: 'Not Wanted' }), base(), true), false, 'not open');
  assert.equal(R.canClose(lead({}), closedPlan(), true), false, 'already closed');
});

test('validateClose: two reasons; Other needs 3–200 trimmed characters; not-viable stores no text', () => {
  assert.deepEqual(R.validateClose({ reason: 'not-viable', text: 'x' }), { ok: true, reason: 'not-viable', text: '' });
  assert.deepEqual(R.validateClose({ reason: 'other', text: '  moved abroad  ' }), { ok: true, reason: 'other', text: 'moved abroad' });
  assert.deepEqual(R.validateClose({ reason: 'bad' }), { ok: false, field: 'reason', error: 'Choose a reason.' });
  assert.deepEqual(R.validateClose({}), { ok: false, field: 'reason', error: 'Choose a reason.' });
  assert.deepEqual(R.validateClose(null), { ok: false, field: 'reason', error: 'Choose a reason.' });
  assert.equal(R.validateClose({ reason: 'other', text: ' ab ' }).error, 'Say why (at least 3 characters).');
  assert.equal(R.validateClose({ reason: 'other', text: 5 }).field, 'text');
  assert.equal(R.validateClose({ reason: 'other', text: 'x'.repeat(200) }).ok, true);
  assert.equal(R.validateClose({ reason: 'other', text: 'x'.repeat(201) }).field, 'text');
});

test('canReopen = the closure in force: false once booked or Not Wanted since; closedInfo', () => {
  assert.equal(R.canReopen(lead({}), closedPlan(), true), true);
  assert.equal(R.canReopen(lead({}), closedPlan(), false), false);
  assert.equal(R.canReopen(lead({ bookingStatus: 'Booked' }), closedPlan(), true), false, 'closed then booked');
  assert.equal(R.canReopen(lead({ outcome: 'Not Wanted' }), closedPlan(), true), false, 'closed then Not Wanted');
  assert.deepEqual(R.closedInfo(closedPlan()), { reason: 'other', words: 'Other', text: 'SECRET CLOSE TEXT', by: 'Melanie', at: '2026-12-05T03:00:00Z' });
  assert.deepEqual(R.closedInfo(R.mergeClose(plan({}), 'not-viable', '', 'G', 'T')).words, 'Not eligible or not viable at this time');
  assert.equal(R.closedInfo(base()), null);
  assert.equal(R.closedInfo(null), null);
});

test('isClosedCell: codes only; unread → false; closing off → false; closed then Not Wanted → false', () => {
  const text = R.serialize(closedPlan());
  assert.equal(R.isClosedCell(lead({}), text, true), true);
  assert.equal(R.isClosedCell(lead({}), text, false), false);
  assert.equal(R.isClosedCell(lead({}), '{bad', true), false);
  assert.equal(R.isClosedCell(lead({}), '', true), false);
  assert.equal(R.isClosedCell(lead({ outcome: 'Not Wanted' }), text, true), false);
  assert.equal(R.isClosedCell(lead({ bookingStatus: 'Booked' }), text, true), false);
  assert.equal(typeof R.isClosedCell(lead({}), text, true), 'boolean');
});

test('followUpStays: Outcome Follow-Up with a date (NQ2)', () => {
  assert.equal(R.followUpStays(lead({ outcome: 'Follow-Up', followUpDate: '2026-12-20' })), true);
  assert.equal(R.followUpStays(lead({ outcome: 'Follow-Up' })), false);
  assert.equal(R.followUpStays(lead({ outcome: 'Newsletter', followUpDate: '2026-12-20' })), false);
  assert.equal(R.followUpStays(null), false);
});

test('duty with a closure left behind: on Needs triage while closing is off; Closed while on', () => {
  const p = closedPlan();
  const off = R.duty(lead({}), p, TODAY, false);
  assert.equal(off.closed, false);
  assert.equal(off.open, true);
  assert.equal(off.triage, true);
  assert.ok(off.missing.includes('next step') && off.missing.includes('due date'));
  const on = R.duty(lead({}), p, TODAY, true);
  assert.equal(on.closed, true);
  assert.equal(on.open, false);
  assert.equal(on.triage, false);
  assert.equal(on.lane, 'grey');
});

test('validateChange: an unchanged Close is accepted, a new one refused, Close with a date refused', () => {
  const V = (prev, change) => R.validateChange(prev, change, lead({}), ROSTER, TODAY);
  const p = closedPlan();
  assert.deepEqual(V(p, { next: 'close', person: 'Gauri' }), { ok: true }, 'the page re-sends the saved step');
  assert.deepEqual(V(p, { next: 'close', due: '' }), { ok: true });
  assert.deepEqual(V(p, { next: 'close', due: '2026-12-20' }), { ok: false, field: 'due', error: 'Close has no date. Choose another next step to set a date.' });
  assert.equal(V(base(), { next: 'close' }).error, 'Use Close lead to close a lead.');
  assert.equal(V(plan({}), { next: 'close' }).error, 'Use Close lead to close a lead.');
  assert.deepEqual(V(p, { urgency: 'urgent' }), { ok: true }, 'urgency only (the page sent no next)');
  assert.deepEqual(V(p, { next: 'nurture', due: '2026-12-20' }), { ok: true });
});

test('mergeChange on a saved Close: re-sent Close keeps c; any other save leaves Close for good (ro stamped)', () => {
  const p = closedPlan();
  const keep = R.mergeChange(p, { next: 'close', person: 'Gauri' }, 'Gauri', 'T9');
  assert.deepEqual(keep.c, p.c);
  assert.deepEqual(keep.n, p.n);
  assert.equal(keep.ro, undefined);
  assert.equal(keep.rev, p.rev + 1);
  const urg = R.mergeChange(p, { urgency: 'urgent' }, 'Gauri', 'T9');
  assert.equal(urg.c, undefined);
  assert.equal(urg.n, undefined);
  assert.deepEqual(urg.ro, { by: 'Gauri', at: 'T9' });
  assert.deepEqual(urg.u, { val: 'urgent', by: 'Gauri', at: 'T9' });
  const step = R.mergeChange(p, { next: 'nurture', due: '2026-12-20' }, 'Gauri', 'T9');
  assert.equal(step.c, undefined);
  assert.deepEqual(step.n, { val: 'nurture', due: '2026-12-20', by: 'Gauri', at: 'T9' });
  assert.deepEqual(step.ro, { by: 'Gauri', at: 'T9' });
  const dateOnly = R.mergeChange(p, { due: '2026-12-20' }, 'Gauri', 'T9');
  assert.deepEqual(dateOnly.n, { due: '2026-12-20', by: 'Gauri', at: 'T9' }, 'a date sent alone stays as n.due');
  assert.equal(dateOnly.c, undefined);
  // after leaving Close, the lead is not closed even with closing on
  assert.equal(R.closedInForce(lead({}), urg, true), false);
  // a plan with no closure: mergeChange as before
  const plain = R.mergeChange(base(), { next: 'nurture' }, 'B', 'T');
  assert.equal(plain.ro, undefined);
  assert.deepEqual(plain.n, { val: 'nurture', due: '2026-12-09', by: 'B', at: 'T' });
});
