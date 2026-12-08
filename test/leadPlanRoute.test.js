'use strict';

// The action route's HTTP answers for the Lead plan's errors (Round 2 Part A step 2, 2026-12-08). The route's OWN
// error lines are taken from src/server.js and run against a stand-in `res` (the server is never started), with
// the errors leadPlanService really throws.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const SRC = fs.readFileSync(require.resolve('../src/server.js'), 'utf8');
const start = SRC.indexOf("app.post('/api/consultation/:leadId/action'");
const block = SRC.slice(start, SRC.indexOf('\n});', start));
const afterCatch = block.slice(block.indexOf('} catch (err) {') + '} catch (err) {'.length);
const catchBody = afterCatch.slice(0, afterCatch.lastIndexOf('}'));   // the catch's own closing brace
// eslint-disable-next-line no-new-func
const mapError = new Function('err', 'res', 'console', catchBody);

function answer(err) {
  const out = { status: 200, body: null };
  const res = { status(n) { out.status = n; return res; }, json(b) { out.body = b; return res; } };
  mapError(err, res, { error() {}, warn() {}, log() {} });
  return out;
}
const conflict = (code, message, extra) => Object.assign(new Error(message), { conflict: true, code }, extra || {});

test('409 for each Lead plan conflict code, with the code (and the clash for stale)', () => {
  for (const code of ['busy', 'stale', 'unread', 'not-open', 'use-plan']) {
    const extra = code === 'stale' ? { clash: { by: 'Arpit', at: '2026-12-07 15:02' } } : null;
    const a = answer(conflict(code, `msg ${code}`, extra));
    assert.equal(a.status, 409, code);
    assert.equal(a.body.code, code);
    assert.equal(a.body.error, `msg ${code}`);
    if (extra) assert.deepEqual(a.body.clash, extra.clash); else assert.ok(!('clash' in a.body));
  }
});

test('502 for a write Monday did not confirm; 401 with the sign-in link; 503 switched off; 400; 404; anything else 500', () => {
  const un = answer(Object.assign(new Error('Saved, but the saved copy could not be confirmed — reload.'), { unconfirmed: true }));
  assert.deepEqual(un, { status: 502, body: { error: 'Saved, but the saved copy could not be confirmed — reload.' } });
  assert.deepEqual(answer(Object.assign(new Error('Sign in with Monday to save the lead plan.'), { status: 401, loginUrl: '/q/auth/monday' })),
    { status: 401, body: { error: 'Sign in with Monday to save the lead plan.', loginUrl: '/q/auth/monday' } });
  assert.deepEqual(answer(Object.assign(new Error('The lead plan is not switched on yet.'), { status: 503 })),
    { status: 503, body: { error: 'The lead plan is not switched on yet.' } });
  assert.deepEqual(answer(Object.assign(new Error('Choose by when.'), { badRequest: true, field: 'due' })), { status: 400, body: { error: 'Choose by when.' } });
  assert.equal(answer(Object.assign(new Error('Lead not found'), { notFound: true })).status, 404);
  assert.deepEqual(answer(new Error('boom')), { status: 500, body: { error: 'Internal server error' } });
});

test('the real service errors map as the page expects', async () => {
  const LP = require('../src/services/leadPlanService');
  const keep = process.env.LEAD_QUALIFY; delete process.env.LEAD_QUALIFY;
  try {
    let err = null;
    try { await LP.handle({ leadId: '1', action: 'leadPlanSave', value: '{"rev":0}', actor: null }); } catch (e) { err = e; }
    assert.equal(answer(err).status, 503, 'off → 503 before anything else');
  } finally { if (keep === undefined) delete process.env.LEAD_QUALIFY; else process.env.LEAD_QUALIFY = keep; }
});
