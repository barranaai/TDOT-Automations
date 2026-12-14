'use strict';

// "Cancelled" everywhere in the app (automatic cancel of consultations that are not ready, 2026-12-14).
// Chunk 1: Square. The lists, pages, reminders and reports are added with the part that teaches them the status.

const test   = require('node:test');
const assert = require('node:assert/strict');

const sq = require('../src/services/squareBookingsService');

test('Square: a booking the client cancelled is terminal under BOTH names (the repo does not prove which one Square sends)', () => {
  const now = Date.parse('2026-12-18T15:00:00Z');
  const future = '2026-12-20T19:00:00Z';
  assert.deepEqual([...sq.TERMINAL_BOOKING_STATUSES], ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']);
  assert.ok(Object.isFrozen(sq.TERMINAL_BOOKING_STATUSES));
  for (const status of ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'cancelled_by_customer']) {
    const v = sq.classifyBookingForCancel({ status, start_at: future, version: 3 }, now);
    assert.equal(v.act, 'skip', status);
    assert.match(v.reason, /^already cancelled by (buyer|customer)$/);
  }
  // unchanged: the seller's cancel, a declined and a no-show are skipped; a live or unknown future booking is cancelled; the past is left
  for (const status of ['CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']) assert.equal(sq.classifyBookingForCancel({ status, start_at: future }, now).act, 'skip');
  assert.deepEqual(sq.classifyBookingForCancel({ status: 'ACCEPTED', start_at: future }, now), { act: 'cancel', reason: 'status ACCEPTED' });
  assert.equal(sq.classifyBookingForCancel({ status: 'PENDING', start_at: future }, now).act, 'cancel');
  assert.equal(sq.classifyBookingForCancel({ start_at: future }, now).act, 'cancel');
  assert.equal(sq.classifyBookingForCancel({ status: 'ACCEPTED', start_at: '2026-12-18T14:00:00Z' }, now).act, 'skip');
});
