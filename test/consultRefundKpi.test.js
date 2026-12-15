'use strict';

// A cancelled consultation's fee stays in the consultation revenue until Square says it was refunded
// (Faran 2026-12-15) — the report side. PURE: kpiService.computeKpis / cancelledKept on lists of leads.
// The refund fact is read from the record alone (consultOption.refund); no service is reached here.

const test   = require('node:test');
const assert = require('node:assert/strict');

const kpi         = require('../src/services/kpiService');
const snap        = require('../src/services/leadSnapshot');
const reportEmail = require('../src/services/reportEmailService');
const fx          = require('./helpers/consultCancelFixture');

const NOW  = fx.NOW;                       // Friday 2026-12-18, 12:00 in Toronto
const DAY  = 24 * 3600e3;
const SLOT = '2026-12-19 10:00';
const FLAT = (Number(require('../src/services/bookingService').CONSULT_FEE_CENTS) || 20000) / 100;
const opt = (o = {}) => JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, ...o });
/** A cancelled consultation that was paid on the booking page ($300 + HST = $339). */
const cancelled = (id, over = {}) => ({
  id: String(id), name: `Client ${id}`, fullName: `Client ${id}`, createdAt: '2026-12-01T15:00:00Z', email: `c${id}@example.com`, phone: '',
  bookingStatus: 'Cancelled', bookedSlot: SLOT, squareConsultTxnId: `pay_${id}`, consultOption: opt(), assignedConsultant: 'Shafoli', ...over,
});
const refund = (cents, of = 33900) => opt({ refund: { cents, of, at: '2026-12-18T16:00:00.000Z' } });
/** The rebook: a "＋ Direct consultation" row, by default recorded "Paid in Square" $300, added the day after the cancelled time. */
const rebook = (id, over = {}, pay = {}) => ({
  id: String(id), name: `Client ${id}`, fullName: `Client ${id}`, createdAt: '2026-12-20T15:00:00Z', email: 'c1@example.com', phone: '',
  bookingStatus: 'Booked', bookedSlot: '2026-12-22 10:00', directConsult: 'New', assignedConsultant: 'Shafoli',
  consultOption: JSON.stringify({ directConsult: { kind: 'New', inSquare: true, by: 'Melanie' } }),
  consultPayment: pay === null ? '' : JSON.stringify({ kind: 'square', amountCents: 30000, on: '2026-12-20', by: 'Melanie', verified: true, at: '2026-12-20T15:00:00Z', ...pay }),
  ...over,
});
const K = (leads, month = '2026-12', opts = {}) => kpi.computeKpis(leads, month, { now: NOW, ...opts });
const rev = (leads, month, opts) => K(leads, month, opts).consultations.revenue;

test('1. no cancelled consultation in the list: nothing is worked out and every number is what it was', () => {
  const leads = fx.leads();
  assert.equal(kpi.cancelledKept(leads, FLAT, NOW).size, 0);
  const all = { now: NOW, outcomes: true, feeNotes: true, breakdowns: true, oneConsultant: true };
  const a = kpi.computeKpis(leads, '2026-12', all);
  assert.deepEqual(kpi.computeKpis(fx.leads(), '2026-12', all), a);
  assert.ok(a.consultations.revenue > 0);
  // a cancelled row that was never paid online does not start the work either
  for (const txn of ['', '   ', 'free-config']) assert.equal(kpi.cancelledKept([cancelled(1, { squareConsultTxnId: txn })], FLAT, NOW).size, 0);
  assert.equal(kpi.cancelledKept(undefined).size, 0);
  assert.equal(kpi.cancelledKept([null, undefined, {}], FLAT, NOW).size, 0);
});

test('2. the fee stays while nothing is refunded; refunded in full → it is out', () => {
  assert.equal(rev([cancelled(1)]), 300);
  assert.equal(rev([cancelled(1, { consultOption: refund(0) })]), 300, 'Square was asked: nothing refunded');
  assert.equal(rev([cancelled(1, { consultOption: refund(33900) })]), 0);
  assert.equal(rev([cancelled(1, { consultOption: refund(40000) })]), 0, 'more than the payment is still "in full"');
  // the counts are untouched either way
  for (const o of [opt(), refund(33900)]) {
    const k = K([cancelled(1, { consultOption: o })]);
    for (const key of ['booked', 'held', 'upcoming', 'abandonedHolds', 'holdsInProgress', 'paidByStaff', 'waived']) assert.equal(k.consultations[key], 0, key);
    assert.equal(k.funnel.booked, 0);
    assert.ok(!JSON.stringify(k).includes('ancelled') && !JSON.stringify(k).includes('refund'), 'no new key in the answer');
  }
});

test('3. a part refund takes the same share of the fee out — and the money sits in the period of the booked day', () => {
  const part = [cancelled(1, { consultOption: refund(11300) })];   // $113 of $339 refunded → 2/3 of $300 stays
  assert.equal(rev(part), 200);
  assert.equal(rev(part, ''), 200);
  assert.equal(rev(part, '2026-11'), 0);
  assert.equal(rev(part, '', { from: '2026-12-19', to: '2026-12-19' }), 200);
  assert.equal(rev(part, '', { from: '2026-12-14', to: '2026-12-18' }), 0);
  assert.equal(rev(part, '', { from: '2026-12-20', to: '2026-12-26' }), 0);
  assert.equal(rev([cancelled(1, { consultOption: refund(1, 3) })]), 200, 'a share, rounded to the cent');
  assert.equal(rev([cancelled(1, { consultOption: refund(16950) })]), 150);
  assert.deepEqual(kpi.refundFactOf(part[0]), { cents: 11300, of: 33900 });
});

test('4. a refund fact that cannot be read means "not refunded"; no fee on the record → the flat fee, and the fee note counts it', () => {
  const bad = [
    { cents: 100, of: 0 }, { cents: -1, of: 33900 }, { cents: '33900', of: '33900' }, { cents: 1.5, of: 33900 }, { of: 33900 }, { cents: 33900 },
    null, 'yes', 33900, [33900, 33900], true,
  ];
  for (const r of bad) {
    const l = cancelled(1, { consultOption: opt({ refund: r }) });
    assert.equal(kpi.refundFactOf(l), null, JSON.stringify(r));
    assert.equal(rev([l]), 300, JSON.stringify(r));
  }
  for (const text of ['not json', '[1,2]', '"text"', '{"refund":']) {
    assert.equal(kpi.refundFactOf(cancelled(1, { consultOption: text })), null);
    assert.equal(rev([cancelled(1, { consultOption: text })]), FLAT, text);
  }
  assert.equal(kpi.refundFactOf(null), null); assert.equal(kpi.refundFactOf({}), null);
  // no fee on the record
  const blank = [cancelled(1, { consultOption: '' })];
  assert.equal(rev(blank), FLAT);
  assert.equal(K(blank, '2026-12', { feeNotes: true }).feeNotes.flatEstimate, 1);
  assert.equal(K([cancelled(1)], '2026-12', { feeNotes: true }).feeNotes.flatEstimate, 0, 'a fee on the record is no estimate');
  // … refunded in part: the share of the flat fee; in full: nothing, and no estimate is counted
  const half = [cancelled(1, { consultOption: JSON.stringify({ refund: { cents: 100, of: 200 } }) })];
  assert.equal(rev(half), FLAT / 2);
  assert.equal(K(half, '2026-12', { feeNotes: true }).feeNotes.flatEstimate, 1);
  const gone = [cancelled(1, { consultOption: JSON.stringify({ refund: { cents: 200, of: 200 } }) })];
  assert.equal(rev(gone), 0);
  assert.equal(K(gone, '2026-12', { feeNotes: true }).feeNotes.flatEstimate, 0);
});

test('5. a free booking, no payment id, or a fee staff recorded on a cancelled row: never revenue (as built)', () => {
  assert.equal(rev([cancelled(1, { squareConsultTxnId: 'free-config' })]), 0);
  assert.equal(rev([cancelled(1, { squareConsultTxnId: '' })]), 0);
  for (const kind of ['cash', 'e-transfer', 'square', 'invoice', 'other', 'waived']) {
    const l = cancelled(1, { squareConsultTxnId: '', consultPayment: JSON.stringify({ kind, amountCents: 30000, on: '2026-12-16', by: 'Melanie', verified: true, note: 'a reason long enough to pass' }) });
    const k = K([l]);
    assert.deepEqual([k.consultations.revenue, k.consultations.paidByStaff, k.consultations.waived], [0, 0, 0], kind);
  }
  // paid online AND a staff record: the online payment decides, once
  const both = cancelled(1, { consultPayment: JSON.stringify({ kind: 'cash', amountCents: 50000, on: '2026-12-16', by: 'Melanie', verified: true }) });
  assert.deepEqual([rev([both]), K([both]).consultations.paidByStaff], [300, 0]);
  // flipped back to Booked by hand: a booked row again — the whole fee, a stored refund is not read
  const back = cancelled(1, { bookingStatus: 'Booked', consultOption: refund(33900) });
  assert.deepEqual([rev([back]), K([back]).consultations.booked], [300, 1]);
});

test('6. booked again and recorded "Paid in Square": the money counts ONCE, on the new row', () => {
  const leads = [cancelled(1), rebook(2)];
  const k = K(leads);
  assert.equal(k.consultations.revenue, 300, 'not 600');
  assert.equal(k.consultations.booked, 1); assert.equal(k.consultations.paidByStaff, 1);
  const kept = kpi.cancelledKept(leads, FLAT, NOW);
  assert.deepEqual(kept.get(leads[0]), { dollars: 0, flat: false, takenOver: true });
  // the new row's own typed amount, in its own consultation's month
  const jan = [cancelled(1), rebook(2, { bookedSlot: '2027-01-12 10:00' }, { amountCents: 25000 })];
  assert.equal(rev(jan, '2026-12'), 0);
  assert.equal(rev(jan, '2027-01'), 250);
  assert.equal(rev(jan, ''), 250);
  // the order of the list does not matter
  assert.equal(rev([rebook(2), cancelled(1)]), 300);
});

test('7. what does NOT take the fee over', () => {
  const both = (n) => rev([cancelled(1), n], '');
  assert.equal(both(rebook(2, {}, { kind: 'cash' })), 600, 'cash on the new row is new money: two payments were made');
  assert.equal(both(rebook(2, {}, { kind: 'e-transfer' })), 600);
  assert.equal(both(rebook(2, {}, { kind: 'waived', note: 'the first payment is kept, waived by management' })), 300, 'free on the new row: the old fee, once');
  assert.equal(both(rebook(2, {}, { amountCents: 0 })), 300, '"Paid in Square" with no amount adds nothing and takes nothing');
  assert.equal(both(rebook(2, {}, null)), 300, 'no payment recorded');
  assert.equal(both(rebook(2, { bookingStatus: 'Cancelled' })), 300, 'a new row that is itself cancelled');
  assert.equal(both(rebook(2, { bookingStatus: 'Slot Held', slotHeldUntil: '2026-12-30T00:00:00Z', consultPayment: '' })), 300);
  assert.equal(both(rebook(2, { directConsult: '', consultOption: '' })), 600, 'not a direct consultation row: both count');
  assert.equal(both(rebook(2, { email: 'someone.else@example.com' })), 600, 'another person');
  assert.equal(both(rebook(2, { email: '', fullName: 'Client 1', name: 'Client 1' })), 600, 'the same NAME alone is never enough');
  assert.equal(both(rebook(2, { email: '', phone: '' })), 600);
  assert.equal(both(rebook(2, { createdAt: '2026-11-30T15:00:00Z' })), 600, 'added the day before the cancelled record itself was made');
  assert.equal(rev([cancelled(1, { createdAt: '2026-06-01T15:00:00Z' }), rebook(2, { createdAt: '2026-09-19T15:00:00Z' })], ''), 600, 'added 91 days before the cancelled day');
  assert.equal(rev([cancelled(1, { createdAt: '' }), rebook(2, { createdAt: '2026-12-17T15:00:00Z' })], ''), 600, 'the cancelled record has no "made on" day: only from 1 day before');
  assert.equal(both(rebook(2, { createdAt: '2027-03-20T15:00:00Z' })), 600, 'added 91 days after');
  assert.equal(both(rebook(2, { createdAt: '' })), 600, 'no created time');
  assert.equal(both(rebook(2, { createdAt: undefined })), 600);
  // the edges of the window are in
  assert.equal(both(rebook(2, { createdAt: '2026-12-01T15:00:00Z' })), 300, 'the day the cancelled record was made');
  assert.equal(rev([cancelled(1, { createdAt: '2026-06-01T15:00:00Z' }), rebook(2, { createdAt: '2026-09-20T15:00:00Z' })], ''), 300, '90 days before');
  assert.equal(rev([cancelled(1, { createdAt: '' }), rebook(2, { createdAt: '2026-12-18T15:00:00Z' })], ''), 300, 'no "made on" day: 1 day before is in');
  assert.equal(both(rebook(2, { createdAt: '2027-03-19T15:00:00Z' })), 300, '90 days after');
  // a cancelled row with no readable booked day is never taken over (and is in no month)
  assert.equal(kpi.cancelledKept([cancelled(1, { bookedSlot: '' }), rebook(2)], FLAT, NOW).values().next().value.takenOver, false);
  // already refunded in full: it takes part in nothing — the new row counts as always
  assert.equal(both(rebook(2)), 300);
  assert.equal(rev([cancelled(1, { consultOption: refund(33900) }), rebook(2)], ''), 300);
});

test('8. the same phone is enough — however it is written', () => {
  const c = cancelled(1, { email: 'old@example.com', phone: '+1 (416) 555-0100' });
  assert.equal(rev([c, rebook(2, { email: 'new@example.com', phone: '4165550100' })], ''), 300);
  assert.equal(rev([c, rebook(2, { email: 'new@example.com', phone: '416.555.0100' })], ''), 300);
  assert.equal(rev([c, rebook(2, { email: 'new@example.com', phone: '4165550199' })], ''), 600, 'another number');
  assert.equal(rev([cancelled(1, { email: 'a@example.com', phone: '12345' }), rebook(2, { email: 'b@example.com', phone: '12345' })], ''), 600, 'too short to be a phone number');
  assert.equal(rev([cancelled(1, { email: ' C1@Example.com ' }), rebook(2)], ''), 300, 'capitals and spaces in an email do not matter');
});

test('9. the shared copy keeps email and phone out of sight: the same answer from there', () => {
  const hide = (l) => { Object.defineProperty(l, snap.CONTACT, { value: { email: l.email, phone: l.phone, clientId: '' }, enumerable: false }); delete l.email; delete l.phone; return l; };
  assert.equal(rev([hide(cancelled(1)), hide(rebook(2))], ''), 300);
  assert.equal(rev([hide(cancelled(1)), hide(rebook(2, { email: 'other@example.com' }))], ''), 600);
  assert.equal(rev([hide(cancelled(1, { email: 'x@example.com', phone: '1 416 555 0100' })), hide(rebook(2, { email: 'y@example.com', phone: '(416) 555-0100' }))], ''), 300);
});

test('10. one new row takes over one cancelled row (a family can share an email)', () => {
  const two = () => [cancelled(1), cancelled(3, { email: 'c1@example.com', bookedSlot: '2026-12-19 11:00' })];
  assert.equal(rev([...two()], ''), 600);
  assert.equal(rev([...two(), rebook(2)], ''), 600, 'one rebook: one cancelled fee is kept (300) + the new row (300)');
  const kept = (() => { const l = [...two(), rebook(2)]; const m = kpi.cancelledKept(l, FLAT, NOW); return [m.get(l[0]).takenOver, m.get(l[1]).takenOver]; })();
  assert.deepEqual(kept, [true, false], 'the earlier cancelled time is the one taken over');
  assert.equal(rev([...two(), rebook(2), rebook(4, { createdAt: '2026-12-20T16:00:00Z' })], ''), 600, 'two rebooks: both taken over, the two new rows count');
  // one of the two cancelled is refunded in full: the rebook takes the other
  const l = [cancelled(1, { consultOption: refund(33900) }), cancelled(3, { email: 'c1@example.com', bookedSlot: '2026-12-19 11:00' }), rebook(2)];
  assert.equal(rev(l, ''), 300);
  assert.equal(kpi.cancelledKept(l, FLAT, NOW).get(l[1]).takenOver, true);
});

test('11. the trend and the weekly email work the same lists out and agree with the month', () => {
  for (const leads of [[cancelled(1)], [cancelled(1, { consultOption: refund(11300) })], [cancelled(1), rebook(2)], [cancelled(1, { consultOption: 'x' })]]) {
    const T = kpi.computeTrend(leads, { now: NOW });
    assert.ok(Array.isArray(T.months) && T.trend);
    assert.equal(JSON.stringify(kpi.computeTrend(leads, { now: NOW })), JSON.stringify(T));
    const week = kpi.computeKpis(leads, '', { now: NOW, from: '2026-12-14', to: '2026-12-20' }).consultations.revenue;
    const F = reportEmail.figures(leads, NOW + 4 * DAY, {});   // the edition that covers that week
    assert.equal(F.fees, Math.round(week / 10) * 10);
    assert.equal(F.booked, 0);
  }
  // one row that throws when read does not stop the others
  const odd = cancelled(9);
  Object.defineProperty(odd, 'consultOption', { get() { return '{"feeCents":30000}'; } });
  assert.equal(rev([odd, cancelled(1)], ''), 600);
});

/* ── review fixes (2026-12-15) ── */

test('12. cancelled by hand days ahead and booked again at once ("Paid in Square"): counted once', () => {
  // the client asks on the 14th to move the 19th: staff set Cancelled and add the 23rd, payment "Paid in Square"
  const c = cancelled(1);
  const n = rebook(2, { createdAt: '2026-12-14T15:00:00Z', bookedSlot: '2026-12-23 10:00' }, { on: '2026-12-14' });
  const late = NOW + 10 * DAY;
  const k = kpi.computeKpis([c, n], '2026-12', { now: late });
  assert.equal(k.consultations.revenue, 300, 'one Square payment, one fee — not 600');
  assert.equal(k.consultations.booked, 1);
  assert.deepEqual(kpi.cancelledKept([c, n], FLAT, late).get(c), { dollars: 0, flat: false, takenOver: true });
  // an earlier time than the cancelled one works the same
  assert.equal(rev([cancelled(1), rebook(2, { createdAt: '2026-12-10T15:00:00Z', bookedSlot: '2026-12-16 10:00' })], ''), 300);
  // still never another person, and never a new row that was paid some other way
  assert.equal(rev([cancelled(1), rebook(2, { createdAt: '2026-12-14T15:00:00Z', email: 'x@example.com' })], ''), 600);
  assert.equal(rev([cancelled(1), rebook(2, { createdAt: '2026-12-14T15:00:00Z' }, { kind: 'cash' })], ''), 600);
});

test('13. two cancelled payments of one person: the rebook takes over the NEAREST one — the fee leaves the right month', () => {
  const nov = () => cancelled(1, { bookedSlot: '2026-11-10 10:00', createdAt: '2026-10-01T15:00:00Z' });
  const dec = () => cancelled(3, { email: 'c1@example.com', createdAt: '2026-10-01T15:00:00Z' });           // 2026-12-19
  // the new row was added the day after the December one
  let l = [nov(), dec(), rebook(2)];
  assert.deepEqual([rev(l, '2026-11'), rev(l, '2026-12'), rev(l, '')], [300, 300, 600], 'November keeps its fee; December counts the new row only');
  let m = kpi.cancelledKept(l, FLAT, NOW);
  assert.deepEqual([m.get(l[0]).takenOver, m.get(l[1]).takenOver], [false, true]);
  // the order of the list does not matter
  l = [rebook(2), dec(), nov()];
  assert.deepEqual([rev(l, '2026-11'), rev(l, '2026-12')], [300, 300]);
  // the new row was added right after the NOVEMBER one: that one is taken over
  l = [nov(), dec(), rebook(2, { createdAt: '2026-11-11T15:00:00Z', bookedSlot: '2026-11-20 10:00' }, { on: '2026-11-11' })];
  m = kpi.cancelledKept(l, FLAT, NOW);
  assert.deepEqual([m.get(l[0]).takenOver, m.get(l[1]).takenOver], [true, false]);
  assert.deepEqual([rev(l, '2026-11'), rev(l, '2026-12')], [300, 300]);
  // two new rows: each takes its own
  l = [nov(), dec(), rebook(2), rebook(4, { createdAt: '2026-11-11T15:00:00Z', bookedSlot: '2026-11-20 10:00' }, { on: '2026-11-11' })];
  m = kpi.cancelledKept(l, FLAT, NOW);
  assert.deepEqual([m.get(l[0]).takenOver, m.get(l[1]).takenOver], [true, true]);
  assert.deepEqual([rev(l, '2026-11'), rev(l, '2026-12')], [300, 300]);
});
