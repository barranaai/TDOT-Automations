'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sh = require('../src/services/serviceHealth');
const routes = require('../src/routes/systemPageRoutes');

const part = (service, p) => sh.snapshot().find((c) => c.service === service).parts.find((x) => x.part === p);

test('counts, last ok / last fail, colours (grey, green, red, amber) and the daily-limit line', () => {
  sh._reset();
  assert.equal(part('monday', 'api').colour, 'grey');
  sh.note('monday', 'api', true);
  let p = part('monday', 'api');
  assert.equal(p.okCount, 1); assert.ok(p.lastOkAt); assert.equal(p.colour, 'green'); assert.equal(p.lastWords, 'worked');
  sh.note('monday', 'api', false, 'daily-limit', 429);
  p = part('monday', 'api');
  assert.equal(p.failCount, 1); assert.equal(p.colour, 'red'); assert.equal(p.lastStatus, 429); assert.ok(p.limitAt);
  assert.equal(p.lastWords, "today's calls are used up");
  sh.note('monday', 'api', true);
  assert.equal(part('monday', 'api').colour, 'amber');
  assert.equal(sh.snapshot().find((c) => c.service === 'monday').colour, 'amber');
  assert.equal(sh.snapshot().length, 12);
});

test('unknown services, parts and codes are dropped; odd statuses are not kept; noteState is code-based', () => {
  sh._reset();
  sh.note('nope', 'api', true); sh.note('monday', 'nope', true); sh.note('__proto__', 'x', true); sh.note('monday', 'toString', true);
  assert.ok(sh.snapshot().every((c) => c.parts.every((p) => p.okCount === 0 && p.failCount === 0)));
  sh.note('pdf', 'convert', false, 'some free text a@b.com', 'x');
  const p = part('pdf', 'convert');
  assert.equal(p.lastCode, 'other'); assert.equal(p.lastStatus, null);
  sh.note('pdf', 'convert', false, 'busy', 99); assert.equal(part('pdf', 'convert').lastStatus, null);
  sh.noteState('email', 'send-as', 'paused'); assert.equal(part('email', 'send-as').stateWords, 'paused');
  sh.noteState('email', 'send-as', 'free text'); assert.equal(part('email', 'send-as').state, '');
});

test('note / noteState / codeFromError never throw and return nothing', () => {
  const evil = new Proxy({}, { get() { throw new Error('boom'); } });
  assert.equal(sh.note(evil, evil, evil, evil, evil), undefined);
  assert.equal(sh.noteState(evil, evil, evil), undefined);
  assert.equal(sh.codeFromError(evil), 'other');
  assert.equal(sh.codeFromError(null), 'other');
  assert.equal(sh.note('monday', 'api', true), undefined);
});

test('codeFromError uses only the status and the network code, never the message', () => {
  const m = (o) => sh.codeFromError(Object.assign(new Error('401 403 404 429 ETIMEDOUT daily limit'), o));
  assert.equal(m({}), 'other');
  assert.equal(m({ response: { status: 401 } }), 'auth-refused');
  assert.equal(m({ status: 403 }), 'no-access');
  assert.equal(m({ response: { status: 402 } }), 'not-available');
  assert.equal(m({ response: { status: 429 } }), 'rate-limited');
  assert.equal(m({ response: { status: 503 } }), 'busy');
  assert.equal(m({ response: { status: 500 } }), 'http-5xx');
  assert.equal(m({ response: { status: 422 } }), 'http-4xx');
  assert.equal(m({ code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(m({ code: 'ECONNABORTED' }), 'timeout');
  for (const c of ['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN']) assert.equal(m({ code: c }), 'network');
  assert.equal(sh.statusFromError({ response: { status: 404 } }), 404);
  assert.equal(sh.statusFromError({ status: 'abc' }), null);
});

test('no leak: private things in an error never reach the snapshot or the Health tab; never "credit"', () => {
  sh._reset();
  const SECRETS = ['zz.client@example.com', 'Bearer zzsecrettoken123', 'https://zz.example.com/signed?x=1', '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'Zzmarker Client', 'Payment Required', '/Clients/Zzmarker Client/Docs', 'credits'];
  const text = SECRETS.join(' ');
  const err = Object.assign(new Error(text), { code: text, status: text,
    config: { url: SECRETS[2], headers: { Authorization: SECRETS[1] } }, response: { status: 402, data: { message: text } } });
  for (const [s, c] of Object.entries(sh.SERVICES)) for (const p of Object.keys(c.parts)) {
    sh.note(s, p, false, sh.codeFromError(err), sh.statusFromError(err));
    sh.note(s, p, false, text, text);
    sh.noteState(s, p, text);
  }
  const snap = JSON.stringify(sh.snapshot());
  const html = routes.healthHtml(routes.healthData({}), Date.now());
  for (const out of [snap, html]) {
    for (const x of SECRETS) assert.ok(!out.toLowerCase().includes(x.toLowerCase()), x);
    assert.doesNotMatch(out, /credit|billing|payment required|[\w.]+@[\w-]+\.|Bearer/i);
  }
  assert.doesNotMatch(html, /<script|<form|<button/i);
});

test('the Health tab with nothing used: every card says not used since the app last started', () => {
  sh._reset();
  const html = routes.healthHtml(routes.healthData({}), Date.now());
  assert.match(html, /since the app last started/);
  for (const c of Object.values(sh.SERVICES)) assert.ok(html.includes(c.title), c.title);
  assert.doesNotMatch(html, /p-on">worked</);
});
