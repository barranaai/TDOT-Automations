'use strict';

// Was a cancelled consultation's booking-page payment refunded in Square? (Faran 2026-12-15) — the check.
// Every outside call goes through the service's io seam and is replaced here: no test reaches Square or Monday.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

const features = require('../config/features');
const kpi      = require('../src/services/kpiService');
const SVC_PATH = require.resolve('../src/services/consultRefundService');
const svc      = require(SVC_PATH);
const REAL_IO  = { ...svc.io };

const HOUR = 3600e3, DAY = 24 * HOUR;
const NOW  = Date.parse('2026-12-22T17:00:00Z');          // Tuesday noon in Toronto
const SLOT = '2026-12-19 10:00';                          // three days ago
const opt = (o = {}) => JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, ...o });
const cancelled = (id, over = {}) => ({
  id: String(id), name: `Client ${id}`, fullName: `Client ${id}`, createdAt: '2026-12-01T15:00:00Z', email: `c${id}@example.com`,
  bookingStatus: 'Cancelled', bookedSlot: SLOT, squareConsultTxnId: `pay_${id}`, consultOption: opt(), ...over,
});
const sqPayment = (id, refunded, amount = 33900, over = {}) => ({
  id, status: 'COMPLETED', amount_money: { amount, currency: 'CAD' },
  ...(refunded == null ? {} : { refunded_money: { amount: refunded, currency: 'CAD' } }), ...over,
});

function withSwitch(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CONSULT_AUTO_CANCEL');
  const old = process.env.CONSULT_AUTO_CANCEL;
  if (value === undefined) delete process.env.CONSULT_AUTO_CANCEL; else process.env.CONSULT_AUTO_CANCEL = value;
  const back = () => { if (had) process.env.CONSULT_AUTO_CANCEL = old; else delete process.env.CONSULT_AUTO_CANCEL; };
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}

/**
 * A world of fakes. leads = the shared copy; square = payment id → Square's answer (a function may throw).
 * Every call is counted; the "record" on Monday is `store` (what getLead hands back and updateLead changes).
 */
function world({ mode = 'on', blockedBy = [], leads = [], square = {}, ageMs = 0 } = {}) {
  const w = {
    now: NOW, mode, blockedBy, leads, square, ageMs, copy: true,
    calls: { leads: 0, payment: [], getLead: [], updateLead: [], postNote: [], lock: [] }, warns: [], logs: [],
    store: new Map(), busy: new Set(), failWrite: new Set(), failNote: false,
  };
  for (const l of leads) w.store.set(l.id, { ...l });
  svc._resetForTests();
  Object.assign(svc.io, {
    now: () => w.now,
    effectiveMode: () => (w.mode === 'off' ? { mode: 'off', switch: 'off', blockedBy: [] }
      : { mode: w.mode === 'on' && w.blockedBy.length ? 'report' : w.mode, switch: w.mode, blockedBy: w.blockedBy }),
    leads: () => { w.calls.leads++; return w.copy ? { leads: w.leads, at: w.now - w.ageMs, ageMs: w.ageMs } : null; },
    payment: async (id) => { w.calls.payment.push(id); const a = w.square[id]; return typeof a === 'function' ? a() : (a === undefined ? sqPayment(id) : a); },
    squareErrorText: (err) => `SQ: ${err.message}`,
    getLead: async (id) => { w.calls.getLead.push(id); const l = w.store.get(String(id)); return l ? { ...l } : null; },
    updateLead: async (id, fields) => {
      w.calls.updateLead.push([id, fields]);
      if (w.failWrite.has(String(id))) throw new Error('Monday said no');
      Object.assign(w.store.get(String(id)), fields);
    },
    postNote: async (id, body) => { w.calls.postNote.push([id, body]); if (w.failNote) throw new Error('note failed'); return 'n1'; },
    withLeadLock: async (id, waitMs, fn) => { w.calls.lock.push([id, waitMs]); return w.busy.has(String(id)) ? { busy: true } : fn(); },
    log: (m) => w.logs.push(m), warn: (m) => w.warns.push(m),
  });
  /** What the reports see after the copy is fresh again. */
  w.syncCopy = () => { w.leads = w.leads.map((l) => ({ ...l, ...w.store.get(l.id) })); };
  w.outside = () => [w.calls.payment.length, w.calls.getLead.length, w.calls.updateLead.length, w.calls.postNote.length];
  return w;
}
test.afterEach(() => { Object.assign(svc.io, REAL_IO); svc._resetForTests(); });

/* ── 12. reading Square's answer ── */

test('12. refundOf: nothing refunded, a part, in full — and "unknown" for every answer that cannot be trusted', () => {
  assert.deepEqual(svc.refundOf(sqPayment('p1'), 'p1'), { state: 'none', cents: 0, of: 33900 });
  assert.deepEqual(svc.refundOf(sqPayment('p1', 0), 'p1'), { state: 'none', cents: 0, of: 33900 });
  assert.deepEqual(svc.refundOf(sqPayment('p1', 11300), 'p1'), { state: 'part', cents: 11300, of: 33900 });
  assert.deepEqual(svc.refundOf(sqPayment('p1', 33900), 'p1'), { state: 'full', cents: 33900, of: 33900 });
  assert.deepEqual(svc.refundOf(sqPayment('p1', 40000), 'p1'), { state: 'full', cents: 33900, of: 33900 }, 'never more than the payment');
  const unknown = { state: 'unknown', cents: 0, of: 0 };
  for (const p of [null, undefined, 'x', 7, [], {}]) assert.deepEqual(svc.refundOf(p, 'p1'), unknown, JSON.stringify(p));
  assert.deepEqual(svc.refundOf(sqPayment('p2', 33900), 'p1'), unknown, 'another payment');
  assert.deepEqual(svc.refundOf(sqPayment('p1', 33900), ''), unknown);
  for (const status of ['APPROVED', 'PENDING', 'CANCELED', 'FAILED', undefined, 'completed']) assert.deepEqual(svc.refundOf(sqPayment('p1', 33900, 33900, { status }), 'p1'), unknown, String(status));
  for (const amount of [0, -5, 1.5, '33900', null]) assert.deepEqual(svc.refundOf(sqPayment('p1', 100, amount), 'p1'), unknown, String(amount));
  assert.deepEqual(svc.refundOf({ id: 'p1', status: 'COMPLETED' }, 'p1'), unknown, 'no amount');
  for (const r of [-1, 1.5, '100', NaN]) assert.deepEqual(svc.refundOf(sqPayment('p1', r), 'p1'), unknown, String(r));
  assert.deepEqual(svc.refundOf({ ...sqPayment('p1'), refunded_money: {} }, 'p1'), unknown);
  assert.deepEqual(svc.refundOf({ ...sqPayment('p1'), refunded_money: 'all' }, 'p1'), unknown);
  const bad = {}; Object.defineProperty(bad, 'id', { get() { throw new Error('boom'); } });
  assert.deepEqual(svc.refundOf(bad, 'p1'), unknown, 'never throws');
});

/* ── 13. who is asked about ── */

test('13. candidateOf: only a cancelled consultation paid online, not refunded in full on the record, not taken over', () => {
  const c = svc.candidateOf(cancelled(1));
  assert.deepEqual({ ...c, slotMs: undefined }, { leadId: '1', txn: 'pay_1', name: 'Client 1', slot: SLOT, slotMs: undefined, key: '1|pay_1', full: false });
  assert.equal(c.slotMs, Date.parse('2026-12-19T15:00:00Z'));
  for (const st of ['Booked', '', 'Slot Held', 'Abandoned', 'Not Yet', 'cancelled']) assert.equal(svc.candidateOf(cancelled(1, { bookingStatus: st })), null, st);
  for (const txn of ['', '  ', 'free-config']) assert.equal(svc.candidateOf(cancelled(1, { squareConsultTxnId: txn })), null);
  assert.equal(svc.candidateOf(cancelled(1, { id: '' })), null);
  assert.equal(svc.candidateOf(null), null);
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: opt({ refund: { cents: 33900, of: 33900 } }) })), null, 'refunded in full: nothing more to learn');
  assert.ok(svc.candidateOf(cancelled(1, { consultOption: opt({ refund: { cents: 11300, of: 33900 } }) })), 'a part refund can still grow');
  assert.ok(svc.candidateOf(cancelled(1, { consultOption: 'not json' })));
  assert.ok(Number.isNaN(svc.candidateOf(cancelled(1, { bookedSlot: 'soon' })).slotMs));
  assert.ok(svc.candidateOf(cancelled(1, { fullName: 'TEST Person' })), 'test records are asked about too: the revenue counts them');
  // taken over by a rebook recorded "Paid in Square": its money already counts on the new row
  const old = cancelled(1);
  const again = { id: '2', fullName: 'Client 1', createdAt: '2026-12-20T15:00:00Z', email: 'c1@example.com', bookingStatus: 'Booked', bookedSlot: '2026-12-23 10:00', directConsult: 'New',
    consultPayment: JSON.stringify({ kind: 'square', amountCents: 30000, on: '2026-12-20', by: 'Melanie', verified: true }) };
  const kept = kpi.cancelledKept([old, again], undefined, NOW);
  assert.equal(svc.candidateOf(old, kept), null);
  assert.equal(svc.candidateOf(again, kept), null);
});

/* ── 14. switch off ── */

test('14. switch off: nothing — no copy read, Square not asked, no read, no write, no note', async () => {
  const w = world({ mode: 'off', leads: [cancelled(1)], square: { pay_1: sqPayment('pay_1', 33900) } });
  assert.deepEqual(await svc.runOnce(), { mode: 'off' });
  assert.deepEqual(await svc.runOnce({ force: true }), { mode: 'off' });
  assert.equal(w.calls.leads, 0); assert.deepEqual(w.outside(), [0, 0, 0, 0]);
  assert.deepEqual(svc.lastRun(), { last: null, would: [] });
  // the real switch: off unless it says report or on — and the automatic cancel's own file is not loaded for "off"
  Object.assign(svc.io, { effectiveMode: REAL_IO.effectiveMode });
  for (const v of [undefined, '', 'off', 'yes', 'true']) assert.deepEqual(await withSwitch(v, () => svc.runOnce()), { mode: 'off' }, JSON.stringify(v));
  assert.equal(w.calls.leads, 0); assert.deepEqual(w.outside(), [0, 0, 0, 0]);
  // an effectiveMode that throws is "off"
  Object.assign(svc.io, { effectiveMode: () => { throw new Error('x'); } });
  assert.deepEqual(await svc.runOnce(), { mode: 'off' });
});

test('14. the hourly job: switch off → it returns at once and the check\'s file is not even loaded; no other job runs at :16', async () => {
  const src = fs.readFileSync(require.resolve('../src/services/scheduler'), 'utf8');
  assert.ok(src.includes("cron.schedule('16 * * * *', consultRefundJob);"));
  const minutes = (expr) => {
    const m = expr.split(' ')[0]; const out = new Set();
    for (const part of m.split(',')) {
      const [range, step] = part.split('/'); const st = step ? Number(step) : 1;
      let [a, b] = range === '*' ? [0, 59] : range.split('-').map(Number); if (b === undefined) b = step ? 59 : a;
      for (let i = a; i <= b; i += st) out.add(i);
    }
    return out;
  };
  let mine = 0;
  for (const m of src.matchAll(/cron\.schedule\('([^']+)'/g)) {
    if (m[1] === '16 * * * *') { mine++; continue; }
    assert.ok(!minutes(m[1]).has(16), `another job runs at minute 16: ${m[1]}`);
  }
  assert.equal(mine, 1);
  const mondayApi = require('../src/services/mondayApi');
  const job = require('../src/services/scheduler')._consultRefundJob;
  const real = mondayApi.query; let calls = 0;
  mondayApi.query = async () => { calls++; throw new Error('Monday was called'); };
  const kept = require.cache[SVC_PATH];
  delete require.cache[SVC_PATH];
  try {
    for (const v of [undefined, '', 'off', 'yes']) {
      assert.equal(withSwitch(v, () => job()), undefined);
      assert.equal(require.cache[SVC_PATH], undefined, 'not loaded');
    }
    // report: it runs the check — with no copy of the leads yet it asks nobody
    const fresh = require(SVC_PATH);
    let asked = 0;
    Object.assign(fresh.io, { leads: () => null, payment: async () => { asked++; return null; }, warn: () => {}, log: () => {} });
    const r = await withSwitch('report', () => job());
    assert.equal(r.mode, 'report'); assert.equal(r.status, 'no-copy');
    assert.equal(asked, 0); assert.equal(calls, 0);
  } finally { mondayApi.query = real; delete require.cache[SVC_PATH]; if (kept) require.cache[SVC_PATH] = kept; }
});

/* ── 15. nobody to ask about ── */

test('15. no cancelled paid-online record (today): Square is not asked. No copy of the leads, or an old one: not asked either', async () => {
  let w = world({ mode: 'on', leads: [cancelled(1, { bookingStatus: 'Booked' }), cancelled(2, { squareConsultTxnId: 'free-config' }), cancelled(3, { squareConsultTxnId: '' }), { id: '4', fullName: 'A lead' }] });
  let r = await svc.runOnce();
  assert.deepEqual([r.mode, r.candidates, r.asked], ['on', 0, 0]); assert.deepEqual(w.outside(), [0, 0, 0, 0]);
  w = world({ mode: 'on', leads: [cancelled(1)] }); w.copy = false;
  r = await svc.runOnce();
  assert.equal(r.status, 'no-copy'); assert.deepEqual(w.outside(), [0, 0, 0, 0]);
  w = world({ mode: 'on', leads: [cancelled(1)], ageMs: 24 * HOUR + 1 });
  assert.equal((await svc.runOnce()).status, 'no-copy'); assert.deepEqual(w.outside(), [0, 0, 0, 0]);
  w = world({ mode: 'on', leads: [cancelled(1)], ageMs: 24 * HOUR });
  assert.equal((await svc.runOnce()).asked, 1, 'a copy up to a day old is used');
  w = world({ mode: 'on', leads: [cancelled(1)] }); svc.io.leads = () => { throw new Error('no copy'); };
  assert.equal((await svc.runOnce()).status, 'no-copy');
});

/* ── 16. report, and "on" with a gate closed ── */

test('16. report mode, and "on" with a gate still closed: Square is read, nothing is written — the run lists what it would record', async () => {
  for (const [mode, blockedBy] of [['report', []], ['on', ['texts']], ['on', ['column']], ['on', ['rebook']], ['report', ['texts', 'column', 'rebook']]]) {
    const w = world({ mode, blockedBy, leads: [cancelled(1), cancelled(2), cancelled(3)], square: { pay_1: sqPayment('pay_1', 33900), pay_2: sqPayment('pay_2', 11300) } });
    const r = await svc.runOnce();
    assert.equal(r.mode, 'report', `${mode} ${blockedBy}`); assert.equal(r.switch, mode); assert.deepEqual(r.blockedBy, blockedBy);
    assert.deepEqual(w.calls.payment.sort(), ['pay_1', 'pay_2', 'pay_3'], 'once per record');
    assert.deepEqual(w.outside().slice(1), [0, 0, 0], 'no read, no write, no note');
    assert.deepEqual([r.candidates, r.asked, r.unchanged, r.unknown, r.recorded.length], [3, 3, 1, 0, 0]);
    assert.deepEqual(r.would, [
      { leadId: '1', name: 'Client 1', slot: SLOT, state: 'full', refundedCents: 33900, ofCents: 33900 },
      { leadId: '2', name: 'Client 2', slot: SLOT, state: 'part', refundedCents: 11300, ofCents: 33900 },
    ]);
    assert.ok(!JSON.stringify(r).includes('pay_') && !JSON.stringify(svc.lastRun()).includes('pay_'), 'no payment id in the answer');
    assert.ok(!JSON.stringify(r).includes('@'), 'no email address');
    // the reports are unchanged by the run
    assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 900);
    assert.deepEqual(svc.lastRun().last, r);
    assert.deepEqual(svc.lastRun().would.map((x) => x.leadId), ['1', '2']);
    // an hour later: nobody is asked again, and the list of what it would record is still there
    w.now += HOUR;
    const again = await svc.runOnce();
    assert.equal(again.asked, 0); assert.equal(w.calls.payment.length, 3);
    assert.deepEqual(svc.lastRun().would.map((x) => x.leadId), ['1', '2']);
  }
});

test('16. a change found while nothing could be written is recorded as soon as the app may write (not six hours later)', async () => {
  const w = world({ mode: 'report', leads: [cancelled(1), cancelled(2)], square: { pay_1: sqPayment('pay_1', 33900) } });
  await svc.runOnce();
  w.mode = 'on'; w.now += HOUR;
  const r = await svc.runOnce();
  assert.deepEqual(w.calls.payment, ['pay_1', 'pay_2', 'pay_1'], 'only the one with a change is asked again');
  assert.deepEqual(r.recorded.map((x) => x.leadId), ['1']);
  assert.deepEqual(svc.lastRun().would, []);
});

/* ── 17. on ── */

test('17. on, refunded in full: one fresh read, one write that keeps every other key, one note — and the fee leaves the revenue', async () => {
  const w = world({ mode: 'on', leads: [cancelled(1), cancelled(2)], square: { pay_1: sqPayment('pay_1', 33900) } });
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 600);
  const r = await svc.runOnce();
  assert.deepEqual(w.calls.payment, ['pay_1', 'pay_2']);
  assert.deepEqual(w.calls.getLead, ['1']); assert.deepEqual(w.calls.lock, [['1', 10000]]);
  assert.equal(w.calls.updateLead.length, 1);
  const [id, fields] = w.calls.updateLead[0];
  assert.equal(id, '1'); assert.deepEqual(Object.keys(fields), ['consultOption'], 'only the booking-choice field is written');
  assert.deepEqual(JSON.parse(fields.consultOption), { durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, refund: { cents: 33900, of: 33900, at: new Date(NOW).toISOString() } });
  assert.deepEqual(w.calls.postNote, [['1', '💵 <b>Square shows this consultation payment refunded in full</b> ($339.00). The fee is no longer counted in consultation revenue.']]);
  assert.deepEqual(r.recorded, [{ leadId: '1', name: 'Client 1', slot: SLOT, state: 'full', refundedCents: 33900, ofCents: 33900 }]);
  assert.deepEqual([r.unchanged, r.would.length, r.skipped.length], [1, 0, 0]);
  w.syncCopy();
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 300, 'only the other one is left');
  // later: the refunded one is only looked at once a day now; the other one at its next time, no write
  w.now += 7 * HOUR;
  const next = await svc.runOnce();
  assert.deepEqual([next.candidates, next.asked, next.unchanged], [2, 1, 1]);
  assert.deepEqual(w.calls.payment, ['pay_1', 'pay_2', 'pay_2']);
  assert.equal(w.calls.updateLead.length, 1); assert.equal(w.calls.postNote.length, 1);
});

test('17. on, a part refund: the part words, the share stays — and a refund that grows is recorded again', async () => {
  const w = world({ mode: 'on', leads: [cancelled(1)], square: { pay_1: sqPayment('pay_1', 11300) } });
  await svc.runOnce();
  assert.deepEqual(w.calls.postNote, [['1', '💵 <b>Square shows part of this consultation payment refunded</b> ($113.00 of $339.00). The rest of the fee is still counted in consultation revenue.']]);
  w.syncCopy();
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 200);
  // six hours on, nothing new: asked, no write
  w.now += 6 * HOUR;
  let r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unchanged, w.calls.updateLead.length], [1, 1, 1]);
  // the rest is refunded
  w.square.pay_1 = sqPayment('pay_1', 33900); w.now += 6 * HOUR;
  r = await svc.runOnce();
  assert.equal(r.recorded[0].state, 'full'); assert.equal(w.calls.updateLead.length, 2);
  w.syncCopy();
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 0);
  assert.equal(JSON.parse(w.store.get('1').consultOption).feeCents, 30000, 'the other keys are still there');
  // the notes: plain words, no payment id, no link
  for (const [, body] of w.calls.postNote) { assert.ok(!/pay_|http|credit/i.test(body), body); }
  for (const st of ['full', 'part', 'none']) assert.ok(!/credit|pay_|http/i.test(svc.refundNote(st, 11300, 33900)));
});

/* ── 18. on: the guards ── */

test('18. on: the fresh record decides — Booked again, another payment, gone, unreadable booking choice, busy, a failed write, a failed note', async () => {
  const full = { pay_1: sqPayment('pay_1', 33900) };
  // Booked again by hand meanwhile
  let w = world({ mode: 'on', leads: [cancelled(1)], square: full });
  w.store.get('1').bookingStatus = 'Booked';
  let r = await svc.runOnce();
  assert.deepEqual([w.calls.getLead.length, w.calls.updateLead.length, w.calls.postNote.length], [1, 0, 0]);
  assert.deepEqual(r.skipped.map((x) => x.why), ['changed']); assert.deepEqual(r.recorded, []);
  // another payment id on the record now
  w = world({ mode: 'on', leads: [cancelled(1)], square: full });
  w.store.get('1').squareConsultTxnId = 'pay_other';
  r = await svc.runOnce();
  assert.deepEqual([w.calls.updateLead.length, r.skipped[0].why], [0, 'changed']);
  // the record is gone
  w = world({ mode: 'on', leads: [cancelled(1)], square: full });
  w.store.delete('1');
  r = await svc.runOnce();
  assert.deepEqual([w.calls.updateLead.length, r.skipped[0].why], [0, 'changed']);
  // the booking choice is text that is not JSON: never overwritten, listed
  for (const text of ['Shafoli 30 min', '[1]', '"x"', '7']) {
    w = world({ mode: 'on', leads: [cancelled(1, { consultOption: text })], square: full });
    r = await svc.runOnce();
    assert.deepEqual([w.calls.updateLead.length, w.calls.postNote.length, r.skipped[0].why], [0, 0, 'option-unreadable'], text);
    assert.equal(w.store.get('1').consultOption, text);
  }
  // blank: the refund alone is written
  w = world({ mode: 'on', leads: [cancelled(1, { consultOption: '' })], square: full });
  await svc.runOnce();
  assert.deepEqual(JSON.parse(w.calls.updateLead[0][1].consultOption), { refund: { cents: 33900, of: 33900, at: new Date(NOW).toISOString() } });
  // already written (another copy of the app was faster): no second write, no second note
  w = world({ mode: 'on', leads: [cancelled(1)], square: full });
  w.store.get('1').consultOption = opt({ refund: { cents: 33900, of: 33900, at: 'x' } });
  r = await svc.runOnce();
  assert.deepEqual([w.calls.updateLead.length, w.calls.postNote.length, r.unchanged, r.skipped.length], [0, 0, 1, 0]);
  // somebody is working on the record: skipped, nothing read or written
  w = world({ mode: 'on', leads: [cancelled(1)], square: full }); w.busy.add('1');
  r = await svc.runOnce();
  assert.deepEqual([w.calls.getLead.length, w.calls.updateLead.length, r.skipped[0].why], [0, 0, 'busy']);
  // the write fails: listed, the run goes on with the next record, tried again when it is due
  w = world({ mode: 'on', leads: [cancelled(1), cancelled(2)], square: { ...full, pay_2: sqPayment('pay_2', 33900) } }); w.failWrite.add('1');
  r = await svc.runOnce();
  assert.deepEqual(r.skipped.map((x) => [x.leadId, x.why]), [['1', 'failed']]);
  assert.deepEqual(r.recorded.map((x) => x.leadId), ['2']);
  assert.equal(w.calls.postNote.length, 1, 'no note for the write that failed');
  assert.ok(w.warns.some((m) => /could not be recorded on lead 1/.test(m)));
  w.failWrite.clear(); w.syncCopy(); w.now += HOUR;
  assert.equal((await svc.runOnce()).asked, 0, 'not before its time');
  w.now += 5 * HOUR;
  r = await svc.runOnce();
  assert.deepEqual(r.recorded.map((x) => x.leadId), ['1']);
  // the note fails: the write stands
  w = world({ mode: 'on', leads: [cancelled(1)], square: full }); w.failNote = true;
  r = await svc.runOnce();
  assert.deepEqual([r.recorded.length, r.skipped.length, w.calls.updateLead.length], [1, 0, 1]);
  assert.ok(w.warns.some((m) => /note could not be posted/.test(m)));
  // a preview writes nothing, even when really on
  w = world({ mode: 'on', leads: [cancelled(1)], square: full });
  r = await svc.runOnce({ dryRun: true });
  assert.deepEqual(w.outside(), [1, 0, 0, 0]); assert.equal(r.would.length, 1); assert.equal(svc.lastRun().last, null);
});

/* ── 19. answers that say nothing ── */

test('19. Square fails, knows nothing or answers oddly: "not refunded yet" — nothing is written, the record is untouched, nothing throws', async () => {
  const answers = [() => { throw new Error('timeout of 20000ms exceeded'); }, null, {}, sqPayment('pay_other', 33900), sqPayment('pay_1', 33900, 33900, { status: 'PENDING' }), sqPayment('pay_1', -1), 'x'];
  for (const a of answers) {
    const w = world({ mode: 'on', leads: [cancelled(1, { consultOption: opt({ refund: { cents: 11300, of: 33900, at: 'x' } }) })], square: { pay_1: a } });
    const before = w.store.get('1').consultOption;
    const r = await svc.runOnce();
    assert.deepEqual([r.asked, r.unknown, r.unchanged, r.recorded.length, r.would.length, r.skipped.length], [1, 1, 0, 0, 0, 0]);
    assert.deepEqual(w.outside().slice(1), [0, 0, 0]);
    assert.equal(w.store.get('1').consultOption, before);
    assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 200, 'the part refund already known still stands');
    // not asked again before its time
    w.now += HOUR;
    assert.equal((await svc.runOnce()).asked, 0);
  }
  // a failure is said once, with Square's own words, and names no payment
  const w = world({ mode: 'on', leads: [cancelled(1)], square: { pay_1: () => { throw new Error('UNAUTHORIZED'); } } });
  await svc.runOnce();
  assert.deepEqual(w.warns, ['[ConsultRefund] Square could not be asked about the payment of lead 1: SQ: UNAUTHORIZED — nothing changed']);
});

test('19. Square is down: after three failures in a row the run stops asking', async () => {
  const leads = [1, 2, 3, 4, 5, 6].map((i) => cancelled(i));
  const square = {}; for (const l of leads) square[l.squareConsultTxnId] = () => { throw new Error('ECONNRESET'); };
  let w = world({ mode: 'on', leads, square });
  let r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unknown, w.calls.payment.length], [3, 3, 3]);
  assert.match(r.stopped, /three times in a row/);
  // the other three are asked at the next run
  w.now += HOUR;
  for (const k of Object.keys(square)) square[k] = undefined;
  r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unchanged], [3, 3]);
  // a good answer between two failures: the count starts again
  w = world({ mode: 'on', leads, square: { pay_1: () => { throw new Error('a'); }, pay_2: () => { throw new Error('b'); }, pay_4: () => { throw new Error('c'); }, pay_5: () => { throw new Error('d'); } } });
  r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unknown, r.stopped], [6, 4, undefined]);
  // whatever goes wrong inside, runOnce resolves
  w = world({ mode: 'on', leads: [cancelled(1)] });
  Object.defineProperty(w.leads, 'map', { value: () => { throw new Error('boom'); } });
  assert.deepEqual(await svc.runOnce(), { mode: 'on', status: 'failed' });
  assert.equal((await svc.runOnce({ now: NOW })).status, 'failed', 'and it is not left "running"');
});

/* ── 20. few Square reads ── */

test('20. how often one record is asked: every 6 hours for 14 days, then daily to 90 days, weekly to 400 days, then never', async () => {
  const slotMs = Date.parse('2026-12-19T15:00:00Z');
  assert.equal(svc.recheckEveryMs(slotMs, slotMs - 5 * DAY), 6 * HOUR, 'before its time');
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 14 * DAY), 6 * HOUR);
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 14 * DAY + 1), DAY);
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 90 * DAY), DAY);
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 90 * DAY + 1), 7 * DAY);
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 400 * DAY), 7 * DAY);
  assert.equal(svc.recheckEveryMs(slotMs, slotMs + 400 * DAY + 1), Infinity);
  assert.equal(svc.recheckEveryMs(NaN, NOW), DAY, 'no readable time: once a day');
  const run = async (slot, steps) => {
    const w = world({ mode: 'on', leads: [cancelled(1, { bookedSlot: slot })] });
    const asked = [];
    await svc.runOnce(); asked.push(w.calls.payment.length);
    for (const ms of steps) { w.now = NOW + ms; await svc.runOnce(); asked.push(w.calls.payment.length); }
    return asked;
  };
  assert.deepEqual(await run(SLOT, [HOUR, 5 * HOUR + 59 * 60e3, 6 * HOUR + 60e3, 7 * HOUR]), [1, 1, 1, 2, 2], '3 days old');
  assert.deepEqual(await run('2026-11-22 10:00', [6 * HOUR + 60e3, 23 * HOUR, 24 * HOUR]), [1, 1, 1, 2], '30 days old');
  assert.deepEqual(await run('2026-09-13 10:00', [24 * HOUR, 6 * DAY, 7 * DAY]), [1, 1, 1, 2], '100 days old');
  assert.deepEqual(await run('2025-11-16 10:00', [DAY, 30 * DAY]), [0, 0, 0], '401 days old: never');
  assert.deepEqual(await run('some day', [6 * HOUR + 60e3, DAY]), [1, 1, 2], 'no readable time');
});

test('20. at most 10 Square reads a run — the rest at the next runs, each once; "check now" ignores the wait, not the limit', async () => {
  const leads = Array.from({ length: 25 }, (_, i) => cancelled(i + 1));
  const w = world({ mode: 'report', leads });
  const per = [];
  for (let i = 0; i < 4; i++) { const r = await svc.runOnce(); per.push(r.asked); w.now += HOUR; }
  assert.deepEqual(per, [10, 10, 5, 0]);
  assert.equal(new Set(w.calls.payment).size, 25); assert.equal(w.calls.payment.length, 25, 'each once');
  // check now
  let r = await svc.runOnce({ force: true });
  assert.equal(r.asked, 10);
  r = await svc.runOnce({ force: true });
  assert.equal(r.asked, 10);
  assert.equal(new Set(w.calls.payment.slice(25)).size, 20, 'the ones asked longest ago go first — not the same ten twice');
  assert.equal(svc.MAX_READS_PER_RUN, 10); assert.equal(svc.MAX_WRITES_PER_RUN, 5);
});

test('20. at most 5 records changed a run — the others at the next run', async () => {
  const leads = Array.from({ length: 8 }, (_, i) => cancelled(i + 1));
  const square = {}; for (const l of leads) square[l.squareConsultTxnId] = sqPayment(l.squareConsultTxnId, 33900);
  const w = world({ mode: 'on', leads, square });
  let r = await svc.runOnce();
  assert.deepEqual([r.asked, r.recorded.length, w.calls.updateLead.length], [5, 5, 5]);
  w.syncCopy(); w.now += HOUR;
  r = await svc.runOnce();
  // the five recorded ones stay on the list for their once-a-day look, but are not asked again now
  assert.deepEqual([r.candidates, r.asked, r.recorded.length, w.calls.updateLead.length], [8, 3, 3, 8]);
  w.syncCopy(); w.now += HOUR;
  r = await svc.runOnce();
  assert.deepEqual([r.candidates, r.asked], [8, 0]);
  assert.equal(w.calls.payment.length, 8, 'each payment was asked about once');
  assert.equal(kpi.computeKpis(w.leads, '', { now: NOW }).consultations.revenue, 0);
});

test('20. one run at a time', async () => {
  let release; const gate = new Promise((res) => { release = res; });
  const w = world({ mode: 'on', leads: [cancelled(1)] });
  svc.io.payment = async (id) => { w.calls.payment.push(id); await gate; return sqPayment(id); };
  const first = svc.runOnce();
  assert.deepEqual(await svc.runOnce(), { status: 'already-running', mode: 'on' });
  release();
  assert.equal((await first).asked, 1);
  assert.equal(w.calls.payment.length, 1);
});

/* ── 21. the two admin addresses ── */

test('21. the two admin routes: switch off → both fall through; report / on → admins see the last check (no Square call), only NAMED admins check now', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const from = src.indexOf("app.get('/admin/consult-auto-cancel/refunds'");
  const to = src.indexOf('// ─── Automatic cancel of consultations that are not ready', from);
  assert.ok(from > 0 && to > from);
  const routes = {};
  const app = { get: (p, h) => { routes[`GET ${p}`] = h; }, post: (p, h) => { routes[`POST ${p}`] = h; } };
  const ran = []; let lastAsked = 0;
  const fakeSvc = { runOnce: async (o) => { ran.push(o); return { ok: true }; }, lastRun: () => { lastAsked++; return { last: null, would: [] }; } };
  let admin = true, named = true; const asked = [];
  const req = (rel) => (rel === '../config/features' ? features : rel === './services/consultRefundService' ? fakeSvc : (() => { throw new Error(`unexpected require ${rel}`); })());
  new Function('app', 'require', 'resolveAdminOrReject', 'resolveNamedAdminViewerOrReject', src.slice(from, to))(app, req,
    (rq, rs, m) => { asked.push(['admin', m]); if (!admin) rs.status(403).json({ error: m }); return admin; },
    (rq, rs, what) => { asked.push(['named', what]); if (!named) rs.status(403).json({ error: what }); return named ? { email: 'a@x' } : null; });
  assert.deepEqual(Object.keys(routes).sort(), ['GET /admin/consult-auto-cancel/refunds', 'POST /admin/consult-auto-cancel/refunds/run']);
  const call = async (key, body) => {
    const out = { next: 0, json: undefined, status: 200, headers: {} };
    const res = { set: (k, v) => { out.headers[k] = v; }, status: (c) => { out.status = c; return res; }, json: (j) => { out.json = j; } };
    await routes[key]({ body }, res, () => { out.next++; });
    return out;
  };
  for (const v of [undefined, '', 'off', 'yes']) {
    for (const key of Object.keys(routes)) {
      const out = await withSwitch(v, () => call(key, { force: true }));
      assert.deepEqual([out.next, out.json], [1, undefined], `${key} ${JSON.stringify(v)}`);
    }
  }
  assert.deepEqual(asked, []); assert.deepEqual(ran, []); assert.equal(lastAsked, 0);
  for (const v of ['report', 'on']) {
    asked.length = 0; ran.length = 0; lastAsked = 0;
    let out = await withSwitch(v, () => call('GET /admin/consult-auto-cancel/refunds'));
    assert.deepEqual([out.next, out.headers['Cache-Control'], out.json], [0, 'private, no-store', { last: null, would: [] }]);
    assert.deepEqual([lastAsked, ran.length], [1, 0], 'the GET never runs a check');
    out = await withSwitch(v, () => call('POST /admin/consult-auto-cancel/refunds/run', { dryRun: true, now: 5 }));
    assert.deepEqual(ran, [{ force: true }], 'nothing from the request reaches the check');
    assert.deepEqual(asked, [['admin', 'Only an admin can see the refund check.'], ['named', 'run the refund check']]);
  }
  ran.length = 0; lastAsked = 0; admin = false; named = false;
  let out = await withSwitch('on', () => call('GET /admin/consult-auto-cancel/refunds'));
  assert.deepEqual([out.status, out.next, lastAsked], [403, 0, 0]);
  out = await withSwitch('on', () => call('POST /admin/consult-auto-cancel/refunds/run', {}));
  assert.deepEqual([out.status, out.next], [403, 0]); assert.deepEqual(ran, []);
  // the real lastRun: memory only
  const w = world({ mode: 'report', leads: [cancelled(1)], square: { pay_1: sqPayment('pay_1', 33900) } });
  await svc.runOnce();
  const before = w.outside().join(); const copyReads = w.calls.leads;
  const lr = svc.lastRun();
  assert.equal(lr.would.length, 1); assert.equal(lr.last.asked, 1);
  assert.equal(w.outside().join(), before); assert.equal(w.calls.leads, copyReads);
});

/* ── 22. the one new Square call ── */

test('22. retrievePayment: one GET of /v2/payments/<id>, read only — 404 → null, any other failure throws', async () => {
  const axios = require('axios');
  const sq = require('../src/services/squareBookingsService');
  const real = { get: axios.get, post: axios.post, put: axios.put, delete: axios.delete };
  const calls = [];
  let answer = () => ({ data: { payment: { id: 'p 1/x', status: 'COMPLETED' } } });
  axios.get = async (url, cfg) => { calls.push(['GET', url, cfg && cfg.timeout]); return answer(); };
  for (const m of ['post', 'put', 'delete']) axios[m] = async () => { calls.push([m]); throw new Error('a write was tried'); };
  try {
    assert.deepEqual(await sq.retrievePayment('p 1/x'), { id: 'p 1/x', status: 'COMPLETED' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'GET'); assert.ok(calls[0][1].endsWith('/v2/payments/p%201%2Fx'), calls[0][1]); assert.equal(calls[0][2], 20000);
    answer = () => ({ data: {} });
    assert.equal(await sq.retrievePayment('p2'), null);
    answer = () => { const e = new Error('Request failed with status code 404'); e.response = { status: 404, data: { errors: [{ code: 'NOT_FOUND' }] } }; throw e; };
    assert.equal(await sq.retrievePayment('p3'), null);
    answer = () => { const e = new Error('Request failed with status code 500'); e.response = { status: 500 }; throw e; };
    await assert.rejects(() => sq.retrievePayment('p4'), /500/);
    answer = () => { throw new Error('timeout of 20000ms exceeded'); };
    await assert.rejects(() => sq.retrievePayment('p5'), /timeout/);
    assert.ok(calls.every((c) => c[0] === 'GET'), 'never anything but a read');
  } finally { Object.assign(axios, real); }
});

/* ── review fix (2026-12-15): a refund in full that Square later drops ── */

test('23. a refund in full is looked at again once a day for 30 days — a refund Square dropped brings the fee back', async () => {
  const at = (ms) => opt({ refund: { cents: 33900, of: 33900, at: new Date(ms).toISOString() } });
  // who is still asked about
  assert.equal(svc.FULL_RECHECK_DAYS, 30);
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: at(NOW - DAY) }), null, NOW).full, true);
  assert.ok(svc.candidateOf(cancelled(1, { consultOption: at(NOW - 30 * DAY) }), null, NOW), '30 days: still in');
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: at(NOW - 30 * DAY - 1) }), null, NOW), null, 'after 30 days: settled');
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: opt({ refund: { cents: 33900, of: 33900 } }) }), null, NOW), null, 'no time on the record: settled');
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: opt({ refund: { cents: 33900, of: 33900, at: 'soon' } }) }), null, NOW), null);
  assert.equal(svc.candidateOf(cancelled(1, { consultOption: opt({ refund: { cents: 11300, of: 33900 } }) }), null, NOW).full, false);

  // run 1: Square says refunded in full → recorded, the fee is out
  const w = world({ mode: 'on', leads: [cancelled(1)], square: { pay_1: sqPayment('pay_1', 33900) } });
  await svc.runOnce(); w.syncCopy();
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 0);
  // not asked again within the day (the 6-hour look is for open ones only)
  w.now += 7 * HOUR;
  let r = await svc.runOnce();
  assert.deepEqual([r.candidates, r.asked], [1, 0]); assert.equal(w.calls.payment.length, 1);
  // a day later Square still shows the refund: one read, nothing written
  w.now += 18 * HOUR;
  r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unchanged], [1, 1]); assert.equal(w.calls.updateLead.length, 1); assert.equal(w.calls.postNote.length, 1);
  // Square drops the refund (it was rejected): the next daily look records it and the whole fee counts again
  w.square.pay_1 = sqPayment('pay_1');
  w.now += 25 * HOUR;
  r = await svc.runOnce();
  assert.deepEqual(r.recorded, [{ leadId: '1', name: 'Client 1', slot: SLOT, state: 'none', refundedCents: 0, ofCents: 33900 }]);
  assert.deepEqual(JSON.parse(w.calls.updateLead[1][1].consultOption).refund, { cents: 0, of: 33900, at: new Date(w.now).toISOString() });
  assert.equal(w.calls.postNote[1][1], svc.refundNote('none', 0, 33900));
  w.syncCopy();
  assert.equal(kpi.computeKpis(w.leads, '2026-12', { now: NOW }).consultations.revenue, 300, 'the fee is back');

  // an unknown or failed answer never brings a fee back
  const u = world({ mode: 'on', leads: [cancelled(1, { consultOption: at(NOW - 2 * DAY) })], square: { pay_1: () => { throw new Error('down'); } } });
  r = await svc.runOnce();
  assert.deepEqual([r.asked, r.unknown, u.calls.updateLead.length, u.calls.getLead.length], [1, 1, 0, 0]);
  // report mode: the dropped refund is only listed — no read of the record, no write, no note
  const rep = world({ mode: 'report', leads: [cancelled(1, { consultOption: at(NOW - 2 * DAY) })], square: { pay_1: sqPayment('pay_1') } });
  r = await svc.runOnce();
  assert.equal(r.would[0].state, 'none'); assert.deepEqual(rep.outside(), [1, 0, 0, 0]);
  // settled (older than 30 days): Square is never asked
  const old = world({ mode: 'on', leads: [cancelled(1, { consultOption: at(NOW - 31 * DAY) })], square: { pay_1: sqPayment('pay_1') } });
  r = await svc.runOnce({ force: true });
  assert.deepEqual([r.candidates, r.asked], [0, 0]); assert.deepEqual(old.outside(), [0, 0, 0, 0]);
});
