'use strict';

/**
 * A form that is too large to save is told so — the right status, and words
 * the client can act on.
 *
 * src/server.js ends with two last-resort error handlers:
 *   - one for the body reader's own failures: a body over the limit → 413 and
 *     "The form data is too large to save in one request — please contact your
 *     consultant."; a body that is not JSON → 400 "Malformed request body.";
 *   - the catch-all: every other fault → a logged 500 "Internal server error".
 * The catch-all answers every error it is handed, so the first one has to be
 * registered BEFORE it. From 2026-08-21 it sat after it and never ran: a
 * questionnaire over the limit was answered 500 "Internal server error".
 *
 * Here the server's OWN JSON reader (its limit included) and its OWN two
 * handlers are lifted from src/server.js as written, and put on a throwaway
 * app in the file's real order. The real server is never started. Every value
 * below is made up, and nothing leaves this machine (127.0.0.1 only).
 */

const test    = require('node:test');
const assert  = require('node:assert/strict');
const fs      = require('fs');
const path    = require('path');
const http    = require('http');
const express = require('express');

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'src/server.js'), 'utf8');
const { errorText } = require('../src/utils/logSafe');

const TOO_LARGE = { error: 'The form data is too large to save in one request — please contact your consultant.' };
const MALFORMED = { error: 'Malformed request body.' };
const FAULT     = { error: 'Internal server error' };

const TOKEN = 'zz-made-up-share-token-0123456789abcdef';   // a private no-sign-in link's token (made up)
const CODE  = `TDOT-${'0a1b2c3d'.repeat(4)}`;              // a client's access code (made up)
const JSON_TYPE = { 'content-type': 'application/json' };
const FORM_TYPE = { 'content-type': 'application/x-www-form-urlencoded' };

// ─── The server's own pieces ──────────────────────────────────────────────────

const RE_JSON   = /\napp\.use\((express\.json\(\{ limit: '(\d+)(kb|mb)', verify: [^\n]*\}\))\);\n/;
const RE_BODY   = /\/\/ Body-parser failures[^\n]*\n[^\n]*\napp\.use\(((?:.|\n)*?\n\})\);\n/;
const RE_GLOBAL = /\/\/ ─── Global error handler[^\n]*\napp\.use\(((?:.|\n)*?\n\})\);\n/;

function fromServer() {
  const j = RE_JSON.exec(SERVER);
  const b = RE_BODY.exec(SERVER);
  const g = RE_GLOBAL.exec(SERVER);
  assert.ok(j, 'the JSON reader, with its limit, is where it was');
  assert.ok(b, 'the body-parser error handler is where it was');
  assert.ok(g, 'the global error handler is where it was');
  return {
    jsonReader: new Function('express', `return (${j[1]});`)(express),
    limitBytes: Number(j[2]) * (j[3] === 'mb' ? 1024 * 1024 : 1024),
    bodyAt: b.index,
    globalAt: g.index,
    globalEnd: g.index + g[0].length,
    // the two handlers, in the order the file registers them
    handlers: [
      [b.index, new Function(`return (${b[1]});`)()],
      [g.index, new Function('errorText', `return (${g[1]});`)(errorText)],
    ].sort((x, y) => x[0] - y[0]).map(([, fn]) => fn),
  };
}

/** A JSON body of exactly `bytes` bytes. */
function jsonOf(bytes) {
  const head = '{"pad":"';
  const tail = '"}';
  return head + 'a'.repeat(bytes - head.length - tail.length) + tail;
}

/**
 * Runs `fn` against a throwaway app: the server's own JSON reader, a few routes
 * of the same shape as the real ones, then the server's own two error handlers
 * in the file's order. Everything the app logs meanwhile is collected in `lines`.
 */
async function withApp(fn) {
  const own = fromServer();
  const app = express();
  app.use(own.jsonReader);
  app.post('/q/:caseRef/save', (req, res) => res.json({ saved: true }));
  app.get('/share/questions/:token', (req, res) => res.json({ page: true }));
  app.put('/share/questions/:token/answers/:qid', (req, res) => res.json({ saved: true }));
  app.post('/consultation/submit', express.urlencoded({ extended: true, limit: '256kb' }), (req, res) => res.json({ sent: true }));
  app.get('/boom', () => { throw new Error('a real fault'); });
  app.get('/outside-413', (_req, _res, next) => next(Object.assign(new Error('the storage service refused the file'), { status: 413 })));
  for (const h of own.handlers) app.use(h);

  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ask = async (method, url, headers, body) => {
    // A time limit of its own: if a handler ever stops passing an error on, the request is never answered —
    // the test must then FAIL here, not wait for ever.
    const res = await fetch(base + url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch (_) { json = undefined; }
    return { status: res.status, json, text };
  };
  const lines = [];
  const NAMES = ['log', 'warn', 'error', 'info', 'debug'];
  const real = {};
  for (const n of NAMES) { real[n] = console[n]; console[n] = (...a) => { lines.push(a.map(String).join(' ')); }; }
  try {
    await fn({ ask, lines, limitBytes: own.limitBytes });
  } finally {
    for (const n of NAMES) console[n] = real[n];
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}

// ─── The order ────────────────────────────────────────────────────────────────

test('the handler for a body that is too large is registered BEFORE the catch-all, and nothing is registered after the catch-all', () => {
  const own = fromServer();
  assert.ok(own.bodyAt < own.globalAt, 'after the catch-all it never runs: the catch-all answers every error it is handed');
  const listenAt = SERVER.indexOf('\nconst server = app.listen(');
  assert.ok(listenAt > own.globalEnd, 'the server starts listening after both');
  // Anywhere after the catch-all, indented or not, before or after the server starts listening: a route added
  // there would answer normally but its errors would skip both handlers.
  assert.ok(!/\bapp\.(use|get|post|put|patch|delete|all)\(/.test(SERVER.slice(own.globalEnd)), 'no route or handler is added after the catch-all');
});

// ─── What the client is told ──────────────────────────────────────────────────

test('a form over the limit: 413 and the sentence the client can act on — one exactly at the limit is still saved', async () => {
  await withApp(async ({ ask, lines, limitBytes }) => {
    const atLimit = await ask('POST', '/q/2026-ZZ-901/save', JSON_TYPE, jsonOf(limitBytes));
    assert.equal(atLimit.status, 200, 'exactly the limit is not too large');
    assert.deepEqual(atLimit.json, { saved: true });
    assert.deepEqual(lines, []);

    const oneOver = await ask('POST', '/q/2026-ZZ-901/save', JSON_TYPE, jsonOf(limitBytes + 1));
    assert.equal(oneOver.status, 413);
    assert.deepEqual(oneOver.json, TOO_LARGE);

    const half = Math.round(limitBytes * 1.5);
    const wayOver = await ask('POST', '/q/2026-ZZ-901/save', JSON_TYPE, jsonOf(half));
    assert.equal(wayOver.status, 413);
    assert.deepEqual(wayOver.json, TOO_LARGE);

    // a form sent the plain way (not JSON), over its own route's smaller limit, is told the same
    const form = await ask('POST', '/consultation/submit', FORM_TYPE, `a=${'x'.repeat(300 * 1024)}`);
    assert.equal(form.status, 413);
    assert.deepEqual(form.json, TOO_LARGE);

    assert.deepEqual(lines, [
      `[Body] POST /q/2026-ZZ-901/save: payload too large (${limitBytes + 1} bytes)`,
      `[Body] POST /q/2026-ZZ-901/save: payload too large (${half} bytes)`,
      `[Body] POST /consultation/submit: payload too large (${300 * 1024 + 2} bytes)`,
    ], 'one short line each, and no "[Server] Unhandled error" line');
  });
});

test('a body that is not JSON: 400 "Malformed request body." — and nothing of it in the log', async () => {
  await withApp(async ({ ask, lines }) => {
    const cutShort = await ask('POST', '/q/2026-ZZ-901/save', JSON_TYPE, `{"token":"${CODE}","fields":{`);
    assert.equal(cutShort.status, 400);
    assert.deepEqual(cutShort.json, MALFORMED);
    const words = await ask('POST', '/q/2026-ZZ-901/save', JSON_TYPE, 'not json at all');
    assert.equal(words.status, 400);
    assert.deepEqual(words.json, MALFORMED);
    assert.deepEqual(lines, [], 'the body reader\'s complaint quotes the body: it is not logged');
  });
});

// ─── Unchanged around it ──────────────────────────────────────────────────────

test('any other fault is still a logged 500 "Internal server error"', async () => {
  await withApp(async ({ ask, lines }) => {
    const r = await ask('GET', '/boom');
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, FAULT);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[Server\] Unhandled error: Error: a real fault\n/);
  });
});

test('a link with a broken percent-escape still falls through to the ordinary "not found": no 500, nothing logged', async () => {
  await withApp(async ({ ask, lines }) => {
    for (const url of [`/share/questions/${TOKEN}%E2%80`, `/share/questions/${TOKEN}%`, `/q/2026-ZZ-901%E2%80/save`]) {
      const r = await ask(url.startsWith('/q/') ? 'POST' : 'GET', url, url.startsWith('/q/') ? JSON_TYPE : undefined, url.startsWith('/q/') ? '{}' : undefined);
      assert.equal(r.status, 404, 'the ordinary not-found');
      assert.equal(r.json, undefined, 'not the JSON of a 500 or a 400');
    }
    assert.deepEqual(lines, [], 'and never logged: the message repeats the piece of the address');
    assert.equal((await ask('GET', `/share/questions/${TOKEN}`)).status, 200, 'a good link is still served');
  });
});

// ─── The log line ─────────────────────────────────────────────────────────────

test('the "[Body]" line names the page — never a private link\'s token, a client\'s access code or anything after "?"', async () => {
  await withApp(async ({ ask, lines, limitBytes }) => {
    const n = limitBytes + 1;
    const big = jsonOf(n);
    const CASES = [
      // the private no-sign-in link: its token is in the path (routing ignores letter case)
      ['PUT',  `/share/questions/${TOKEN}/answers/G1`,   '/share/…'],
      ['PUT',  `/Share/Questions/${TOKEN}/answers/G1`,   '/share/…'],
      // the client's page: the code travels after "?" — and, on a link mangled on the way, in the path
      ['POST', `/q/2026-ZZ-901/save?t=${CODE}`,          '/q/2026-ZZ-901/save'],
      ['POST', `/q/2026-ZZ-901%3Ft%3D${CODE}/save`,      '/q/2026-ZZ-901'],
      ['POST', `/q/2026-ZZ-901;t=${CODE}/save`,          '/q/2026-ZZ-901'],
      ['POST', `/q/${CODE}/save`,                        '/q/TDOT-…/save'],
      ['POST', `/q/2026-ZZ-901/${CODE.slice(5)}`,        '/q/2026-ZZ-901/…'],
    ];
    for (const [method, url] of CASES) {
      const r = await ask(method, url, JSON_TYPE, big);
      assert.equal(r.status, 413);
      assert.deepEqual(r.json, TOO_LARGE);
    }
    const all = lines.join('\n');
    for (const secret of [TOKEN, CODE, CODE.slice(5), encodeURIComponent(CODE)]) assert.ok(!all.includes(secret), 'a token or a code is in the log');
    assert.ok(!all.includes('t='), 'nothing after "?" is logged');
    assert.deepEqual(lines, CASES.map(([method, , shown]) => `[Body] ${method} ${shown}: payload too large (${n} bytes)`));
  });
});

test('the path rule of the "[Body]" line is the "[Canonical]" line\'s rule, letter for letter — and the raw address is never handed to it', () => {
  // The rule is written twice in src/server.js (the old-host redirect line and here). test/accessCodeLog.test.js puts
  // the first through every mangled link it knows; this keeps the second from drifting away from it.
  const rules = (SERVER.match(/^ *const shown = [^\n]*\n *: [^\n]*;\n/gm) || []).map((t) => t.split('\n').map((l) => l.trim()).join('\n'));
  assert.equal(rules.length, 2, 'the rule is in two places: the redirect line and the "[Body]" line');
  assert.equal(rules[0], rules[1], 'the two are the same');
  assert.ok(SERVER.includes("console.warn(`[Body] ${req.method} ${shown}: payload too large (${err.length || '?'} bytes)`);"), 'the "[Body]" line, as pinned here');
  assert.equal((SERVER.match(/\[Body\]/g) || []).length, 1, 'there is one "[Body]" line');
});

// ─── Only a body that is too large ────────────────────────────────────────────
// (The handler looks at err.type, not at a bare status of 413: the status alone says who refused, not what.)

test('only the body reader\'s own "too large" is told so: another error that merely carries a 413 stays a logged 500', async () => {
  await withApp(async ({ ask, lines }) => {
    const outside = await ask('GET', '/outside-413');
    assert.equal(outside.status, 500, 'an outside service refusing a file is a fault of ours to look at, not a form that is too large');
    assert.deepEqual(outside.json, FAULT);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[Server\] Unhandled error: Error: the storage service refused the file\n/, 'and its real reason is in the log');
    lines.length = 0;
    // … while the body reader's other 413 — a plain form with more fields than it accepts — is told the same sentence
    const many = await ask('POST', '/consultation/submit', FORM_TYPE, Array.from({ length: 1001 }, (_, i) => `f${i}=1`).join('&'));
    assert.equal(many.status, 413);
    assert.deepEqual(many.json, TOO_LARGE);
    assert.deepEqual(lines, ['[Body] POST /consultation/submit: payload too large (? bytes)']);
  });
});
