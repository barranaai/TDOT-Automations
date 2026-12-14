'use strict';

// MONDAY_RETRY_FIX (ops-admin workspace plan v2, step 1 — 2026-12-11). Off (the default) = the shared caller
// retries as the live one (1bf4213) does: every GraphQL error is sent 4 times. On = an error that cannot succeed
// is thrown at once; rate / complexity / try-again / server / network errors keep their retries; "daily limit
// exceeded" is never sent again. The error thrown is the same one either way. No network (test/helpers/mondayFake).

const test = require('node:test');
const assert = require('node:assert/strict');

const api = require('../src/services/mondayApi');
const F = require('./helpers/mondayFake');

const gql = (message, code, extra = {}) => F.answer({ errors: [{ message, ...(code ? { extensions: { code, ...extra } } : {}) }] });

// name → [script, sends with the fix OFF, sends with the fix ON, answered (true) or thrown]
const TABLE = {
  'GraphQL: wrong column id (cannot succeed)': [[gql('Column not found', 'InvalidColumnIdException')], 4, 1],
  'GraphQL: bad value (cannot succeed)': [[gql('invalid value, please check our API documentation', 'ColumnValueException')], 4, 1],
  'GraphQL: no message': [[F.answer({ errors: [{}] })], 4, 1],
  'GraphQL: two errors, one hopeless one not': [[F.answer({ errors: [{ message: 'Column not found' }, { message: 'Complexity budget exhausted' }] })], 4, 4],
  'GraphQL: rate limit (message)': [[gql('Rate limit exceeded')], 4, 4],
  'GraphQL: rate limit (code)': [[gql('Slow down', 'RATE_LIMIT')], 4, 4],
  'GraphQL: complexity budget': [[gql('Complexity budget exhausted, query cost 30001 budget remaining 0 out of 1000000 reset in 20 seconds', 'COMPLEXITY_BUDGET_EXHAUSTED')], 4, 4],
  'GraphQL: complexity (old code)': [[gql('Query has complexity of 6000000, which exceeds max complexity of 5000000', 'ComplexityException')], 4, 4],
  'GraphQL: concurrency': [[gql('Max concurrency exceeded', 'maxConcurrencyExceeded')], 4, 4],
  'GraphQL: "try again"': [[gql('Something went wrong, please try again later')], 4, 4],
  'GraphQL: internal server error': [[gql('Internal server error', 'INTERNAL_SERVER_ERROR')], 4, 4],
  'GraphQL: status 500 inside': [[gql('Oops', 'X', { status_code: 500 })], 4, 4],
  'GraphQL: timeout': [[gql('Request timed out')], 4, 4],
  'GraphQL: daily limit (code)': [[gql('Daily limit exceeded', 'DAILY_LIMIT_EXCEEDED')], 4, 1],
  'GraphQL: daily limit (message only)': [[gql('Daily limit exceeded for this account')], 4, 1],
  'GraphQL: daily limit next to a rate error': [[F.answer({ errors: [{ message: 'Rate limit exceeded' }, { message: 'x', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })], 4, 1],
  'HTTP 429 (rate)': [[F.httpError(429, { errors: [{ message: 'Rate Limit Exceeded', extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] })], 4, 4],
  'HTTP 429 daily limit': [[F.httpError(429, { errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })], 4, 1],
  'HTTP 500': [[F.httpError(500)], 4, 4],
  'HTTP 503 then ok': [[F.httpError(503), F.answer({ data: { ok: 1 } })], 2, 2, true],
  'HTTP 400': [[F.httpError(400, { errors: [{ message: 'Parse error' }] })], 1, 1],
  'HTTP 403': [[F.httpError(403)], 1, 1],
  'network reset': [[F.netError('ECONNRESET')], 4, 4],
  'network timeout (axios)': [[F.netError('ECONNABORTED')], 4, 4],
  'network ETIMEDOUT': [[F.netError('ETIMEDOUT')], 4, 4],
  'complexity, then ok': [[gql('Complexity budget exhausted', 'COMPLEXITY_BUDGET_EXHAUSTED'), F.answer({ data: { ok: 2 } })], 2, 2, true],
  'rate, then ok': [[gql('Rate limit exceeded'), F.answer({ data: { ok: 3 } })], 2, 2, true],
  'ok': [[F.answer({ data: { ok: 4 } })], 1, 1, true],
};

test('the retry table, OFF and ON — how many times each kind of answer is sent', async () => {
  for (const [name, [script, offSends, onSends, answered]] of Object.entries(TABLE)) {
    const off = await F.withEnv({ MONDAY_RETRY_FIX: undefined }, () => F.run(api, script));
    const on = await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, script));
    assert.equal(off.sent.length, offSends, `${name}: off`);
    assert.equal(on.sent.length, onSends, `${name}: on`);
    assert.equal(!off.error, !!answered, `${name}: off answered/thrown`);
    assert.equal(!on.error, !!answered, `${name}: on answered/thrown`);
    if (answered) assert.deepEqual(on.result, off.result, name);
    if (onSends === 1 && offSends > 1) {
      assert.deepEqual(on.delays, [], `${name}: no wait at all`);
      assert.deepEqual(on.warns, [], `${name}: no retry line`);
    }
  }
});

test('ON: the thrown error is the same one as today — same message, same kind, same fields (the callers that read it see no change)', async () => {
  for (const [name, [script, , , answered]] of Object.entries(TABLE)) {
    if (answered) continue;
    const off = await F.withEnv({ MONDAY_RETRY_FIX: undefined }, () => F.run(api, script));
    const on = await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, script));
    assert.equal(on.error.message, off.error.message, name);
    assert.equal(on.error.constructor, off.error.constructor, name);
    assert.equal(on.error.name, off.error.name, name);
    assert.deepEqual(Object.keys(on.error), Object.keys(off.error), name);
    assert.equal(on.error.response?.status, off.error.response?.status, name);
    assert.equal(on.error.code, off.error.code, name);
  }
  // caseStageService's "Monday said no" test (definitiveRefusal) reads exactly these: a plain Error, no code, no request
  const on = await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, TABLE['GraphQL: wrong column id (cannot succeed)'][0]));
  assert.equal(on.error.name, 'Error');
  assert.ok(!on.error.code && !on.error.request && !on.error.isAxiosError);
  assert.equal(on.error.message, 'Column not found');
});

test('ON: the retries that are kept wait and log exactly as today', async () => {
  for (const name of ['GraphQL: rate limit (message)', 'GraphQL: complexity budget', 'HTTP 500', 'network reset', 'HTTP 503 then ok']) {
    const off = await F.withEnv({ MONDAY_RETRY_FIX: undefined }, () => F.run(api, TABLE[name][0]));
    const on = await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, TABLE[name][0]));
    assert.deepEqual(on.delays, off.delays, name);
    assert.deepEqual(on.warns, off.warns, name);
    assert.deepEqual(on.sent, off.sent, name);
  }
});

test('ON with retries = 0: nothing is sent twice either way', async () => {
  for (const [name, [script]] of Object.entries(TABLE)) {
    const on = await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, script, { retries: 0 }));
    assert.equal(on.sent.length, 1, name);
  }
});

test('OFF is the live caller (1bf4213), send for send — and only "on" switches the fix on', async () => {
  const live = F.loadLiveCaller();
  for (const v of [undefined, '', 'off', 'yes', '1', 'true', 'ON-ish']) {
    await F.withEnv({ MONDAY_RETRY_FIX: v }, async () => {
      assert.equal(api.retryFixOn(), false, String(v));
      for (const [name, [script]] of Object.entries(TABLE)) {
        const a = await F.run(api, script);
        const b = await F.run(live, script);
        assert.deepEqual(a.sent, b.sent, `${v}: ${name}`);
        assert.deepEqual(a.warns, b.warns, `${v}: ${name}`);
        assert.deepEqual(a.delays, b.delays, `${v}: ${name}`);
      }
    });
  }
  for (const v of ['on', 'ON', ' on ']) await F.withEnv({ MONDAY_RETRY_FIX: v }, async () => assert.equal(api.retryFixOn(), true, v));
});

test('ON + the meter counting: a hopeless error is ONE attempt counted, a daily limit ONE, a rate error four', async (t) => {
  const meter = require('../src/services/mondayCallMeter');
  meter._reset();
  const saved = { ...meter.io };
  Object.assign(meter.io, { now: () => Date.parse('2026-12-11T12:00:00Z'), setTimer: () => ({}), clearTimer: () => {}, read: async () => null, write: async () => ({}), warn: () => {}, log: () => {} });
  t.after(() => { meter._reset(); Object.assign(meter.io, saved); });
  await F.withEnv({ MONDAY_RETRY_FIX: 'on', MONDAY_CALL_METER: 'count' }, async () => {
    await F.run(api, TABLE['GraphQL: wrong column id (cannot succeed)'][0]);
    await F.run(api, TABLE['HTTP 429 daily limit'][0]);
    await F.run(api, TABLE['GraphQL: rate limit (message)'][0]);
  });
  const row = meter.snapshot().days[0].labels[0];
  assert.deepEqual(row, { label: 'other', total: 6, retries: 3, ok: 0, 'graphql-error': 1, 'rate-limited': 4, 'http-error': 0, 'network-error': 0, 'daily-limit': 1 });
});
