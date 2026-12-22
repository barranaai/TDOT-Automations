'use strict';

// Health watch on the shared Monday caller and the staff "Sign in with Monday" login. Watch only: one note per
// call (not per retry), the same error object thrown, the same answer returned. No network (test/helpers/mondayFake).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const api = require('../src/services/mondayApi');
const health = require('../src/services/serviceHealth');
const F = require('./helpers/mondayFake');

const part = (svc, p) => health.snapshot().find((s) => s.service === svc).parts.find((x) => x.part === p);

test('retry then ok = 1 ok, 0 fail; the answer is unchanged', async () => {
  health._reset();
  const r = await F.run(api, [F.httpError(503), F.answer({ data: { ok: 1 } })]);
  assert.equal(r.sent.length, 2);
  assert.deepEqual(r.result, { ok: 1 });
  const p = part('monday', 'api');
  assert.equal(p.okCount, 1); assert.equal(p.failCount, 0); assert.equal(p.colour, 'green');
});

test('every try fails = 1 fail, with the status number and fixed words', async () => {
  health._reset();
  const r = await F.run(api, [F.httpError(500)]);
  assert.equal(r.sent.length, 4);
  assert.ok(r.error);
  const p = part('monday', 'api');
  assert.equal(p.okCount, 0); assert.equal(p.failCount, 1);
  assert.equal(p.lastCode, 'http-5xx'); assert.equal(p.lastStatus, 500); assert.equal(p.colour, 'red');
});

test('daily limit: in an answer and with HTTP 429 — daily-limit words and the time', async () => {
  for (const env of [undefined, 'on']) {
    for (const script of [
      [F.answer({ errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })],
      [F.httpError(429, { errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })],
    ]) {
      health._reset();
      const r = await F.withEnv({ MONDAY_RETRY_FIX: env }, () => F.run(api, script));
      assert.ok(r.error);
      const p = part('monday', 'api');
      assert.equal(p.failCount, 1); assert.equal(p.lastCode, 'daily-limit');
      assert.equal(p.lastWords, health.WORDS['daily-limit']); assert.ok(p.limitAt);
    }
  }
});

test('a GraphQL error is refused-change; a network error is network; nothing of the message is kept', async () => {
  health._reset();
  await F.withEnv({ MONDAY_RETRY_FIX: 'on' }, () => F.run(api, [F.answer({ errors: [{ message: 'Column not found secret@x.com' }] })]));
  assert.equal(part('monday', 'api').lastCode, 'refused-change');
  assert.ok(!JSON.stringify(health.snapshot()).includes('secret@x.com'));
  health._reset();
  await F.run(api, [F.netError('ECONNRESET')]);
  assert.equal(part('monday', 'api').lastCode, 'network');
});

test('the very same error object is thrown', async () => {
  health._reset();
  const boom = Object.assign(new Error('x'), { response: { status: 403, data: {} } });
  const r = await F.run(api, [{ throws: () => boom }]);
  assert.equal(r.error, boom);
  assert.equal(part('monday', 'api').lastCode, 'no-access');
});

test('a broken health module never changes the call', async () => {
  health._reset();
  const real = health.note;
  health.note = () => { throw new Error('broken'); };
  try {
    const ok = await F.run(api, [F.answer({ data: { ok: 9 } })]);
    assert.deepEqual(ok.result, { ok: 9 });
    const boom = Object.assign(new Error('y'), { response: { status: 400, data: {} } });
    const bad = await F.run(api, [{ throws: () => boom }]);
    assert.equal(bad.error, boom);
  } finally { health.note = real; }
});

test('staff sign-in: token exchange and me read are watched as monday/login, wrapped, never awaited', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/htmlQuestionnaireForm.js'), 'utf8');
  const lines = src.split('\n').filter((l) => l.includes('serviceHealth.note('));
  assert.equal(lines.length, 3);
  for (const l of lines) {
    assert.match(l, /^\s*try \{ serviceHealth\.note\('monday', 'login', (true|false, serviceHealth\.codeFromError\(err\), serviceHealth\.statusFromError\(err\))\); \} catch \(_\) \{\}$/);
    assert.ok(!/await|message|response\.data/.test(l));
  }
});
