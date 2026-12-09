'use strict';

// The 3rd booking reminder switches (Round 2 Part B, PB4-Q7 = B, 2026-12-09): BOOKING_REMINDER_3 and its start day.
// Read by nobody yet (step 9). Both off / unset at deploy.

const test = require('node:test');
const assert = require('node:assert/strict');
const features = require('../config/features');

function withEnv(vars, fn) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
}

test('BOOKING_REMINDER_3 is off | on; anything else is off', () => {
  for (const [v, want] of [[null, 'off'], ['', 'off'], ['off', 'off'], ['on', 'on'], [' ON ', 'on'], ['1', 'off'], ['true', 'off'], ['yes', 'off'], ['report', 'off']]) {
    withEnv({ BOOKING_REMINDER_3: v }, () => assert.equal(features.bookingReminder3Mode(), want, String(v)));
  }
});

test('BOOKING_REMINDER_3_FROM: a real calendar day, trimmed; an ISO time keeps its day; anything else is ""', () => {
  for (const [v, want] of [
    [null, ''], ['', ''], ['2026-12-15', '2026-12-15'], ['  2026-12-15 ', '2026-12-15'], ['2026-12-15T09:00:00-05:00', '2026-12-15'],
    ['2026-02-30', ''], ['2026-13-01', ''], ['15/12/2026', ''], ['2026-1-5', ''], ['tomorrow', ''], ['2028-02-29', '2028-02-29'], ['2027-02-29', ''],
  ]) withEnv({ BOOKING_REMINDER_3_FROM: v }, () => assert.equal(features.bookingReminder3From(), want, String(v)));
});

test('bookingReminder3On needs the switch AND a real start day', () => {
  const on = (sw, from) => withEnv({ BOOKING_REMINDER_3: sw, BOOKING_REMINDER_3_FROM: from }, () => features.bookingReminder3On());
  assert.equal(on('on', '2026-12-15'), true);
  assert.equal(on('on', null), false, 'no start day: off, never "everyone"');
  assert.equal(on('on', '2026-02-30'), false);
  assert.equal(on('off', '2026-12-15'), false);
  assert.equal(on(null, null), false);
});
