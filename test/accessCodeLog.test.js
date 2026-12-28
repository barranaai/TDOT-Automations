'use strict';

/**
 * A client's or a lead's access code is not written to the server log.
 *
 * A case's access code, with the case number, opens that client's pages; a
 * lead's code with the lead id is the lead's whole private link. The server
 * log is kept by the hosting company and read from its dashboard, so neither
 * belongs there.
 *
 * What this file covers — the places that did write one:
 *   - the lines that say a code was made, or is already there (case and lead);
 *   - the line for a page opened on the old host name (it logged the whole
 *     address: the code after "?", and the staff key);
 *   - the two page error lines that print the case number from the address
 *     (on a link whose "?" was mangled, that piece holds the code);
 *   - the three catch-all error lines, which printed a failed request's error
 *     whole: the Monday key in its header, the code in its body.
 * It does not cover values the app never treated as a code (a row id, an
 * invoice id) or copies outside the log (a Monday note, a staff browser).
 *
 * Every value below is made up. No test here reaches Monday or the network.
 */

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const util   = require('util');
const axios  = require('axios');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const mondayApi    = require('../src/services/mondayApi');
const accessTokens = require('../src/services/accessTokenService');
const leadTokens   = require('../src/services/leadTokenService');
const { errorText, refForLog } = require('../src/utils/logSafe');

const CASE_CODE = /^TDOT-[0-9a-f]{32}$/;
const LEAD_CODE = /^LEAD-[0-9a-f]{32}$/;
const MADE_UP_KEY = 'made-up-monday-key-0000';
const OLD_STYLE = 'TDOT-1234567890-0412';   // how codes were built for a few weeks in spring 2026: row id + month and day

// ─── Helpers ──────────────────────────────────────────────────────────────────

const CONSOLE = ['log', 'warn', 'error', 'info', 'debug', 'dir', 'trace', 'table'];

/** Runs `fn` with every console method collected exactly as it would be printed (objects spelled out). */
async function logged(fn) {
  const lines = [];
  const real = {};
  for (const m of CONSOLE) { real[m] = console[m]; console[m] = (...a) => { lines.push(util.format(...a)); }; }
  let out; let err;
  try { out = await fn(); } catch (e) { err = e; } finally { for (const m of CONSOLE) console[m] = real[m]; }
  return { lines, out, err };
}

/** Runs `fn` with Monday answered by `answer(query, variables)`. */
async function withMonday(answer, fn) {
  const real = mondayApi.query;
  mondayApi.query = async (q, v) => answer(q, v);
  try { return await fn(); } finally { mondayApi.query = real; }
}

/** None of the secrets, in whole or by its random part, is in the lines. This helper's own failure texts never repeat a secret. */
function noSecretIn(lines, secrets, what) {
  const text = lines.join('\n');
  for (const s of secrets) {
    assert.ok(typeof s === 'string' && s.length >= 6, 'the test holds a real-looking secret to look for');
    assert.ok(!text.includes(s), `${what}: a secret is in the log`);
    const random = s.replace(/^(TDOT|LEAD)-/i, '');
    assert.ok(!text.includes(random), `${what}: the random part of a secret is in the log`);
    assert.ok(!text.includes(encodeURIComponent(s)), `${what}: a secret is in the log, percent-encoded`);
  }
  // "where it happened" lines carry this checkout's own folder path, which may hold a long hex name: not looked at here
  const words = text.split('\n').filter((l) => !/^\s+at /.test(l)).join('\n');
  assert.ok(!/[0-9a-f]{16,}/i.test(words), `${what}: something that looks like a code is in the log`);
}

/** The error a failed Monday request really throws: it carries the request — the key and the whole body. */
function failedRequest(body) {
  const config = {
    url: 'https://monday.invalid/v2', method: 'post',
    headers: new axios.AxiosHeaders({ Authorization: MADE_UP_KEY, 'Content-Type': 'application/json' }),
    data: JSON.stringify(body),
  };
  const request  = { _header: `POST /v2 HTTP/1.1\r\nAuthorization: ${MADE_UP_KEY}\r\n\r\n` };
  const response = { status: 401, statusText: 'Unauthorized', headers: { 'set-cookie': [`sid=${MADE_UP_KEY}`] }, config, request, data: { errors: ['Not Authenticated'], extensions: { sent: body } } };
  return new axios.AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, request, response);
}

const isWrite = (q) => /change_column_value/.test(q);
const rowWith = (text) => ({ items: [{ column_values: [{ text }] }] });

// ─── The case access code ─────────────────────────────────────────────────────

test('a new case: its code is made and saved exactly as before — and the log says so WITHOUT the code', async () => {
  const writes = [];
  const { lines, err } = await withMonday((q, v) => {
    if (isWrite(q)) { writes.push(v); return { change_column_value: { id: v.itemId } }; }
    return rowWith('');
  }, () => logged(() => accessTokens.onItemCreated({ itemId: '9001' })));
  assert.equal(err, undefined);
  assert.equal(writes.length, 1, 'one code is saved');
  assert.equal(writes[0].itemId, '9001');
  const code = JSON.parse(writes[0].value);
  assert.match(code, CASE_CODE, 'the code is the same kind as before');
  noSecretIn(lines, [code], 'new case');
  assert.deepEqual(lines, ['[AccessToken] Assigned a new access code to item 9001']);
});

test('a case that already has a code: nothing is written, and the code in use is NOT printed', async () => {
  // (an old-style code is built from the row id, which this line has always named: see the report, not this test)
  for (const existing of [`TDOT-${'ab12cd34'.repeat(4)}`, 'TDOT-9001-0412']) {
    const writes = [];
    const { lines, err } = await withMonday((q, v) => {
      if (isWrite(q)) { writes.push(v); return {}; }
      return rowWith(existing);
    }, () => logged(() => accessTokens.onItemCreated({ itemId: '9001' })));
    assert.equal(err, undefined);
    assert.equal(writes.length, 0, 'the code in use is left alone');
    assert.ok(!lines.join('\n').includes(existing) && !lines.join('\n').includes('0412') && !lines.join('\n').includes('TDOT-'), 'the code in use is not in the log');
    assert.deepEqual(lines, ['[AccessToken] Item 9001 already has an access code, skipping']);
  }
});

test('ensureAccessToken: hands back the code as before (the one in use, or a new one) and never prints it', async () => {
  const inUse = `TDOT-${'0f1e2d3c'.repeat(4)}`;
  let wroteWhenThere = 0;
  const kept = await withMonday((q) => { if (isWrite(q)) wroteWhenThere++; return rowWith(inUse); },
    () => logged(() => accessTokens.ensureAccessToken('9001')));
  assert.equal(kept.err, undefined);
  assert.equal(wroteWhenThere, 0, 'nothing is written when a code is there');
  assert.equal(kept.out, inUse);
  assert.deepEqual(kept.lines, [], 'a code that is there is read without a word in the log');

  const writes = [];
  const made = await withMonday((q, v) => {
    if (isWrite(q)) { writes.push(v); return {}; }
    return rowWith('');
  }, () => logged(() => accessTokens.ensureAccessToken('9001')));
  assert.equal(made.err, undefined);
  assert.match(made.out, CASE_CODE);
  assert.equal(JSON.parse(writes[0].value), made.out, 'the code handed back is the one saved');
  noSecretIn(made.lines, [made.out], 'fallback code');
  assert.deepEqual(made.lines, [
    '[AccessToken] Token missing for item 9001 — generating fallback token',
    '[AccessToken] Assigned a new access code to item 9001',
  ]);
});

test('when saving the code fails, the log has the reason only — not the code that was being saved, not the Monday key', async () => {
  let tried = null;
  const { lines, err } = await withMonday((q, v) => {
    if (isWrite(q)) { tried = JSON.parse(v.value); throw failedRequest({ query: q, variables: v }); }
    return rowWith('');
  }, () => logged(() => accessTokens.onItemCreated({ itemId: '9001' })));
  assert.equal(err, undefined, 'the new-row step still swallows the failure, as before');
  assert.match(tried, CASE_CODE);
  noSecretIn(lines, [tried, MADE_UP_KEY], 'failed save');
  assert.deepEqual(lines, ['[AccessToken] Error assigning token to item 9001: Request failed with status code 401']);
});

// ─── The lead code ────────────────────────────────────────────────────────────

test('a lead: its code is made, saved and checked as before — the log names the lead, never the code', async () => {
  const writes = [];
  let reads = 0;
  const one = await withMonday((q, v) => { if (isWrite(q)) writes.push(v); else reads++; return {}; },
    () => logged(() => leadTokens.assignToken('7001')));
  assert.equal(one.err, undefined);
  assert.equal(reads, 0);
  assert.match(one.out, LEAD_CODE);
  assert.equal(JSON.parse(writes[0].value), one.out);
  assert.equal(writes[0].itemId, '7001');
  noSecretIn(one.lines, [one.out], 'lead code');
  assert.deepEqual(one.lines, ['[LeadToken] Assigned a new link code to lead 7001']);

  // ensureToken: none yet → one is made; the stored one is what comes back
  let stored = '';
  const two = await withMonday((q, v) => {
    if (isWrite(q)) { stored = JSON.parse(v.value); return {}; }
    return rowWith(stored);
  }, () => logged(() => leadTokens.ensureToken('7002')));
  assert.equal(two.err, undefined);
  assert.match(two.out, LEAD_CODE);
  assert.equal(two.out, stored);
  noSecretIn(two.lines, [two.out], 'lead code via ensureToken');
  assert.deepEqual(two.lines, ['[LeadToken] Assigned a new link code to lead 7002']);

  // already there → read, no word in the log
  let wrote = 0;
  const three = await withMonday((q) => { if (isWrite(q)) wrote++; return rowWith(stored); },
    () => logged(() => leadTokens.ensureToken('7002')));
  assert.equal(three.err, undefined);
  assert.equal(wrote, 0);
  assert.equal(three.out, stored);
  assert.deepEqual(three.lines, []);

  // checking a link's code — the right one, a wrong one, none — says nothing in the log either
  const checks = await withMonday(() => rowWith(stored), () => logged(async () => [
    await leadTokens.validateToken('7002', stored),
    await leadTokens.validateToken('7002', `LEAD-${'9'.repeat(32)}`),
    await leadTokens.validateToken('7002', ''),
  ]));
  assert.equal(checks.err, undefined);
  assert.deepEqual(checks.out, [true, false, false]);
  assert.deepEqual(checks.lines, []);
});

test('the two code services print through console only, so the checks above see every line', () => {
  for (const f of ['src/services/accessTokenService.js', 'src/services/leadTokenService.js']) {
    assert.ok(!/process\.std(out|err)|=\s*console\b|console\.\w+\.bind|util\.(log|debuglog)/.test(read(f)), f);
  }
});

// ─── The old-host redirect line ───────────────────────────────────────────────

/** The server's OWN redirect middleware, as written in src/server.js. */
function canonicalMiddleware() {
  const server = read('src/server.js');
  const m = /\nconst NO_REDIRECT = [^\n]*\napp\.use\(((?:.|\n)*?\n\})\);\n/.exec(server);
  assert.ok(m, 'the canonical-host redirect is where it was');
  assert.ok(!/process\.std(out|err)|\brequire\(/.test(m[1]), 'the redirect logs through console only');
  const nr = /\nconst NO_REDIRECT = \/(.+)\/;\n/.exec(server); assert.ok(nr, 'the never-redirected pattern is where it was');
  return new Function('CANONICAL_HOST', 'NO_REDIRECT', `return (${m[1]});`)('app.example.test', new RegExp(nr[1]));
}

/** One request through a real Express router (no socket): resolves with the redirect, or 'fell through'. */
function through(mw, method, url, headers) {
  const express = require('express');
  const router = express.Router();
  router.use(mw);
  return new Promise((resolve) => {
    const res = { statusCode: 200 };
    res.redirect = (c, to) => { res.statusCode = c; res.to = to; resolve(res); };
    res.setHeader = () => {};
    const req = Object.assign(Object.create(express.request), { method, url, originalUrl: url, headers });
    router.handle(req, res, () => resolve({ fellThrough: true }));
  });
}

test('a page opened on the old host name: the log gets the page only — never the code, the staff key or anything else after "?" — and the visitor is still sent on with the whole address', async () => {
  const mw = canonicalMiddleware();
  const code = `TDOT-${'7a6b5c4d'.repeat(4)}`;
  const lead = `LEAD-${'1b2a3d4c'.repeat(4)}`;
  const staffKey = 'made-up-staff-key-777';
  const share = 'made-up-share-token-0001-abcdefgh';
  const wrapped = encodeURIComponent(`/client/2026-ZZ-901?t=${code}&staff=1`);
  const state = Buffer.from(JSON.stringify({ n: 'x', r: `/client/2026-ZZ-901?t=${code}&staff=1` })).toString('base64url');
  const CASES = [
    // the links the app really sends, and the staff ones
    [`/client/2026-ZZ-901?t=${code}&staff=1`,                      '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901?t=${encodeURIComponent(code)}`,          '/client/2026-ZZ-901'],
    [`/q/2026-ZZ-901?t=${code}`,                                   '/q/2026-ZZ-901'],
    [`/documents/2026-ZZ-901?t=${code}`,                           '/documents/2026-ZZ-901'],
    [`/questionnaire/2026-ZZ-901?t=${code}`,                       '/questionnaire/2026-ZZ-901'],
    [`/book/7001?t=${lead}`,                                       '/book/7001'],
    [`/consult/7001?t=${lead}`,                                    '/consult/7001'],
    [`/retainer/7001?t=${lead}`,                                   '/retainer/7001'],
    [`/consult-agreement/7001?t=${lead}`,                          '/consult-agreement/7001'],
    [`/q/2026-ZZ-901/review?embed=1&key=${staffKey}`,              '/q/2026-ZZ-901/review'],
    [`/admin/leads?key=${staffKey}`,                               '/admin/leads'],
    [`/q/auth/monday?returnTo=${wrapped}`,                         '/q/auth/monday'],
    [`/q/auth/monday/callback?code=made-up-one-time-code&state=${state}`, '/q/auth/monday/callback'],
    ['/admin/consultations',                                       '/admin/consultations'],
    // a link mangled on the way: its "?" arrived as %3F, ";" or "&", or the code sits in the path itself
    [`/client/2026-ZZ-901%3Ft=${code}`,                            '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901%3Ft%3D${code}%26staff%3D1`,              '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901;t=${code}`,                              '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901&t=${code}`,                              '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901=${code}`,                                '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901 t=${code}`,                              '/client/2026-ZZ-901'],
    [`/client/2026-ZZ-901/${code}`,                                '/client/2026-ZZ-901/TDOT-…'],
    [`/client/${code}`,                                            '/client/TDOT-…'],
    [`/q/2026-ZZ-901/${OLD_STYLE}`,                                '/q/2026-ZZ-901/TDOT-…'],
    [`/client/2026-ZZ-901/${code.slice(5)}`,                       '/client/2026-ZZ-901/…'],
    [`/book/7001;t=${lead}`,                                       '/book/7001'],
    [`/book/7001/${lead.toLowerCase()}`,                           '/book/7001/lead-…'],
    [`/client/2026-ZZ-901/${'k'.repeat(20)}`,                      '/client/2026-ZZ-901/…'],
    [`/client/2026-ZZ-901/${'k'.repeat(19)}`,                      `/client/2026-ZZ-901/${'k'.repeat(19)}`],
    // a private no-sign-in link in a form the server does not even serve: its token is not logged either
    [`//share/questions/${share}`,                                 '/share/…'],
    [`/./share/questions/${share}`,                                '/share/…'],
    [`/%73hare/questions/${share}`,                                '/'],
    [`/share%2Fquestions%2F${share}`,                              '/share'],
    [`/share\\questions\\${share}`,                                '/share'],
    [`/x/../share/questions/${share}`,                             '/x/../share/questions/…'],
  ];
  const secrets = [code, lead, lead.toLowerCase(), OLD_STYLE, staffKey, share, 'made-up-one-time-code', state];
  const old = { host: 'old-name.example.test', referer: `https://old-name.example.test/client/2026-ZZ-901?t=${code}`, cookie: `sid=${staffKey}` };
  for (const method of ['GET', 'HEAD']) {
    const sent = [];
    const { lines, err } = await logged(async () => {
      for (const [url] of CASES) sent.push(await through(mw, method, url, old));
    });
    assert.equal(err, undefined);
    CASES.forEach(([url], i) => {
      assert.equal(sent[i].statusCode, 302, `${method} is redirected`);
      assert.equal(sent[i].to, `https://app.example.test${url}`, 'the visitor is sent on to the SAME address, code and all — only the log changed');
    });
    noSecretIn(lines, secrets, `${method} on the old host`);
    assert.ok(!lines.join('\n').includes('?'), 'nothing after "?" is ever logged');
    assert.deepEqual(lines, CASES.map(([, shown]) => `[Canonical] old-name.example.test${shown} → app.example.test`));
  }
  // over plain http (the proxy says so) the visitor is sent on over http, and the log line is the same
  const plain = await logged(() => through(mw, 'GET', `/client/2026-ZZ-901?t=${code}`, { ...old, 'x-forwarded-proto': 'http' }));
  assert.equal(plain.out.to, `http://app.example.test/client/2026-ZZ-901?t=${code}`);
  assert.deepEqual(plain.lines, ['[Canonical] old-name.example.test/client/2026-ZZ-901 → app.example.test']);
  // unchanged around it: the main host, and the paths that are never redirected, pass straight through without a line
  const { lines: none } = await logged(async () => {
    assert.ok((await through(mw, 'GET', `/client/2026-ZZ-901?t=${code}`, { host: 'app.example.test' })).fellThrough);
    assert.ok((await through(mw, 'GET', `/api/x?key=${staffKey}`, old)).fellThrough);
    assert.ok((await through(mw, 'POST', `/client/2026-ZZ-901?t=${code}`, old)).fellThrough);
  });
  assert.deepEqual(none, []);
});

// ─── The case number printed by a page's error line ───────────────────────────

test('refForLog: a case number is shown; anything else from the address is not', () => {
  const code = `TDOT-${'3c2b1a09'.repeat(4)}`;
  for (const ok of ['2026-ZZ-901', '2026-ZZ-EE-901', '2026-ZZ-902', '2026-ZZZZ-YYYY-903', '2026-ZZZ-EE-12345', '7001', 'A']) assert.equal(refForLog(ok), ok);
  const NOT = [
    `2026-ZZ-901?t=${code}`, `2026-ZZ-901%3Ft=${code}`, `2026-ZZ-901;t=${code}`, `2026-ZZ-901&t=${code}`,
    `2026-ZZ-901tTDOT-${'3c2b1a09'.repeat(2)}`,          // what the /q route's own cleaner leaves of a mangled link
    code, code.toLowerCase(), OLD_STYLE, `LEAD-${'3c2b1a09'.repeat(4)}`, 'TDOT-x',
    'x'.repeat(31), '', ' 2026-ZZ-901', '../x', 'a/b', 'a\nb', undefined, null, {}, 12.5e40,
    '2026-ZZ-901?t=abc', 'a?b', '2026-ZZ-901%3Ft', 'a=b', 'a&b', 'a;b', 'tdot-x', OLD_STYLE.toLowerCase(), '2026-ZZ-901tTDOT-3c2b1a09', 'LEAD-x', 'lead-x',
  ];
  for (const bad of NOT) assert.equal(refForLog(bad), '(not a case number)');
  noSecretIn(NOT.map(refForLog), [code, OLD_STYLE], 'refForLog');
  // a piece of a code without its "TDOT-" start: no case number has 16 hex characters in a row
  const piece = code.slice(5, 35);                       // 30 of its 32 characters: short and plain enough otherwise
  assert.equal(piece.length, 30);
  assert.equal(refForLog(piece), '(not a case number)');
  assert.equal(refForLog(piece.slice(0, 16).toUpperCase()), '(not a case number)');
  assert.equal(refForLog('2026-ABCDEF01-901'), '2026-ABCDEF01-901', 'a few hex-looking letters in a row are fine');
  // it is called inside a page's catch block, where a throw would leave the visitor without an answer: it never throws
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  for (const odd of [Object.create(null), { toString() { throw new Error('no'); } }, { [Symbol.toPrimitive]() { throw new Error('no'); } }, revoked.proxy, Symbol('s')]) {
    assert.equal(refForLog(odd), '(not a case number)');
  }
});

/** The last handler of a router's GET /:caseRef page route. */
function pageHandler(router) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/:caseRef' && l.route.methods.get);
  assert.ok(layer, 'the page route is where it was');
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function pageRes() {
  const res = { statusCode: 200, body: null, to: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.type = () => res; res.set = () => res; res.setHeader = () => res;
  res.send = (b) => { res.body = b; return res; };
  res.json = res.send;
  res.redirect = (...a) => { res.to = a[a.length - 1]; return res; };
  return res;
}

test('the client page and the questionnaire page: a link whose "?" was mangled is refused as before, and its code is not in the error line', async () => {
  const code = `TDOT-${'6f5e4d3c'.repeat(4)}`;
  // Express hands the route the path piece decoded: for …/2026-ZZ-901%3Ft=<code> that is the case number, "?t=" and the code
  const mangled = `2026-ZZ-901?t=${code}`;
  const pages = [
    ['/client', require('../src/routes/clientPortal'), 403, '[/client] Error for'],
    ['/q', require('../src/routes/htmlQuestionnaireForm'), 403, '[/q] Access error for'],
  ];
  // Monday answers nothing: these addresses are refused before any case is looked up
  let asked = 0;
  for (const [name, router, status, tag] of pages) {
    const handle = pageHandler(router);
    const run = (caseRef) => withMonday(() => { asked++; return {}; }, () => logged(async () => {
      const res = pageRes();
      await handle({ params: { caseRef }, query: {}, cookies: {}, headers: {}, originalUrl: `${name}/x`, get: () => undefined }, res, () => {});
      return res;
    }));
    const bad = await run(mangled);
    assert.equal(bad.err, undefined);
    if (status) assert.equal(bad.out.statusCode, status, 'the visitor still gets "Access denied"');
    assert.ok(bad.out.body && !String(bad.out.body).includes(code), 'the page answered, and does not repeat the code');
    noSecretIn(bad.lines, [code], `${name} with a mangled link`);
    assert.deepEqual(bad.lines, [`${tag} (not a case number): Missing case reference or access token.`]);
    // a real case number is still named, so the line is as useful as before
    const plain = await run('2026-ZZ-901');
    assert.equal(plain.err, undefined);
    assert.deepEqual(plain.lines, [`${tag} 2026-ZZ-901: Missing case reference or access token.`]);
    // a plain link whose code is refused — the code offered is not in the line either
    const refused = await withMonday(() => ({ items_page_by_column_values: { items: [] } }), () => logged(async () => {
      const res = pageRes();
      await handle({ params: { caseRef: '2026-ZZ-901' }, query: { t: code }, cookies: {}, headers: {}, originalUrl: `${name}/2026-ZZ-901?t=${code}`, url: `/2026-ZZ-901?t=${code}`, get: () => undefined }, res, () => {});
      return res;
    }));
    assert.equal(refused.err, undefined);
    assert.equal(refused.lines.length, 1, 'one line for the refused link');
    assert.ok(refused.lines[0].startsWith(`${tag} 2026-ZZ-901: `));
    noSecretIn(refused.lines, [code], `${name} with a code that is refused`);
  }
  assert.equal(asked, 0);
});

// ─── A failed request's error is never printed whole ─────────────────────────

test('errorText: the error\'s own words, never the request it carries (the Monday key, the code being saved)', () => {
  const code = `TDOT-${'9e8d7c6b'.repeat(4)}`;
  const err = failedRequest({ query: 'mutation', variables: { value: JSON.stringify(code) } });

  // the danger this guards against: printed whole, the error shows both
  const whole = util.format('[Server] Unhandled promise rejection:', err);
  assert.ok(whole.includes(MADE_UP_KEY) && whole.includes(code),
    'a whole print of a failed request shows its key and its body (if this ever stops being true the guard is still right — update this line)');

  const text = errorText(err);
  assert.ok(text.startsWith('AxiosError: Request failed with status code 401\n'), 'what went wrong is still said');
  assert.ok(/\n\s+at /.test(text), 'and where');
  assert.ok(text.endsWith('\n  (code ERR_BAD_REQUEST, status 401)'), 'and its short code and status');
  noSecretIn([text], [code, MADE_UP_KEY], 'errorText of a failed request');

  // ordinary errors and other values: as useful as before
  const plain = new Error('a real fault');
  assert.equal(errorText(plain), plain.stack);
  const noStack = new Error('only a message'); noStack.stack = '';
  assert.equal(errorText(noStack), 'only a message');
  const oddStack = new Error('the real reason'); oddStack.stack = 12345;
  assert.equal(errorText(oddStack), 'the real reason', 'a stack that is not text does not hide the message');
  const bare = new TypeError(''); bare.stack = '';
  assert.equal(errorText(bare), 'TypeError');
  assert.equal(errorText('a string reason'), 'a string reason');
  assert.equal(errorText(42), '42');
  assert.equal(errorText(null), 'null');
  assert.equal(errorText(undefined), 'undefined');
  assert.equal(errorText(Symbol('s')), 'Symbol(s)');
  assert.equal(errorText(10n), '10');

  // the short reason is kept: a connection failure's code, and the words of the cause
  const refused = new AggregateError([new Error('a'), new Error('b')], ''); refused.code = 'ECONNREFUSED'; refused.stack = '';
  assert.equal(errorText(refused), 'AggregateError\n  (code ECONNREFUSED)');
  const fetchFailed = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.invalid'), { code: 'ENOTFOUND', stack: '' }) });
  fetchFailed.stack = '';
  assert.equal(errorText(fetchFailed), 'fetch failed\n  caused by: getaddrinfo ENOTFOUND nowhere.invalid\n  (code ENOTFOUND)');
  // … a cause that is a failed request is put into words too, never printed whole
  const wrapped = new Error('could not save', { cause: err }); wrapped.stack = '';
  const w = errorText(wrapped);
  assert.ok(w.startsWith('could not save\n  caused by: AxiosError: Request failed with status code 401\n'));
  noSecretIn([w], [code, MADE_UP_KEY], 'errorText of an error caused by a failed request');
  // … and a cause that points back at itself ends
  const loop = new Error('round'); loop.stack = ''; loop.cause = loop;
  assert.equal(errorText(loop), 'round\n  caused by: round\n  caused by: round');
  // a code that is not a short upper-case word is not repeated
  const oddCode = new Error('x'); oddCode.stack = ''; oddCode.code = code;
  assert.equal(errorText(oddCode), 'x');

  // an error whose own WORDS hold a code or an address: the code, and what follows "?", are shown as "…"
  const wordy = new Error(`could not open https://app.example.test/client/2026-ZZ-901?t=${code}&staff=1 for ${code} (was ${OLD_STYLE})`); wordy.stack = '';
  assert.equal(errorText(wordy), 'could not open https://app.example.test/client/2026-ZZ-901?… for TDOT-… (was TDOT-…)');
  assert.equal(errorText(`lead LEAD-${'5c4b3a29'.repeat(4)} failed`), 'lead LEAD-… failed');
  assert.equal(errorText('GET https://graph.example.test/v1/items?$select=id&x=1 failed'), 'GET https://graph.example.test/v1/items?… failed');
  // … while a folder that merely starts with the same letters is left alone
  assert.equal(errorText('    at run (/srv/TDOT-Automations/src/a.js:1:1)'), '    at run (/srv/TDOT-Automations/src/a.js:1:1)');
  assert.equal(errorText('lead-deadline lead-added tdot-face TDOT-2026 lead-1234'), 'lead-deadline lead-added tdot-face TDOT-2026 lead-1234');

  // a code glued to what is around it — the shape a percent-encoded link has (returnTo=…%3Ft%3D<code>%26staff%3D1)
  const leadCode = `LEAD-${'5c4b3a29'.repeat(4)}`;
  assert.equal(errorText(`x %2Fclient%2F2026-ZZ-901%3Ft%3D${code}%26staff%3D1 y`), 'x %2Fclient%2F2026-ZZ-901%3Ft%3DTDOT-…%26staff%3D1 y');
  assert.equal(errorText(`2026-ZZ-901t${code} token_${code} ${code}staff1 ${code}_x lead${leadCode}`), '2026-ZZ-901tTDOT-… token_TDOT-… TDOT-…staff1 TDOT-…_x leadLEAD-…');
  // an old-style code with a short row id, and a code that was cut short on the way
  assert.equal(errorText('was TDOT-9001-0412'), 'was TDOT-…');
  assert.equal(errorText(`cut ${code.slice(0, 17)} and ${leadCode.slice(0, 13)}`), 'cut TDOT-… and LEAD-…');
  noSecretIn([errorText(`cut ${code.slice(0, 17)}`)], [code.slice(5, 17)], 'a code cut short');

  // a very long text is cut, and takes no time to speak of whatever it holds: the three catch-all lines are
  // written while visitors are being answered (uncut, 140,000 characters of addresses took seconds)
  const started = process.hrtime.bigint();
  const longOnes = [
    errorText(Object.assign(new Error('http://'.repeat(20000)), { stack: '' })),
    errorText(',http://a'.repeat(64000)),
    errorText({ ['http://'.repeat(20000)]: 1 }),
    errorText(`${'x'.repeat(7990)} ${code} and then ${code} once more ${'y'.repeat(9000)}`),
  ];
  const tookMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(tookMs < 1000, `four very long texts took ${Math.round(tookMs)} ms`);
  assert.ok(longOnes[0].length < 8100 && longOnes[1].length < 8100, 'cut to a length no log line needs more than');
  assert.match(longOnes[0], /… \(cut; 140000 characters in all\)$/);
  assert.ok(longOnes[2].length < 100, 'a field name is kept short');
  noSecretIn(longOnes, [code, code.slice(5, 13)], 'a code at the place where a long text is cut');
  assert.match(longOnes[3], /x TDOT-…… \(cut; \d+ characters in all\)$/, 'a code lying across the cut is hidden whole, not left as a piece');
  for (const [kind, c] of [['a case code', code], ['a case code in lower case', code.toLowerCase()], ['a lead code', leadCode], ['a lead code in lower case', leadCode.toLowerCase()]]) {
    for (let at = 7960; at <= 8003; at++) {             // the code starting at every place around the cut
      const out = errorText(`${'x'.repeat(at)}${c} ${'y'.repeat(200)}`);
      assert.ok(!/(TDOT|LEAD)-[0-9a-f]/i.test(out) && !/[0-9a-f]{6,}/i.test(out), `a piece of ${kind} is left when it starts at character ${at}`);
    }
  }
  assert.equal(errorText('x'.repeat(8000)), 'x'.repeat(8000), 'a text of exactly the length kept is not cut');

  // a very long MESSAGE is cut, but the lines that say where it happened are kept — each of them, once, in order
  const isAt = (l) => /^\s+at /.test(l);
  const longErr = new Error(`made-up upload failed: ${code} ${'<p>made-up page</p>'.repeat(600)} ${code}`);
  const longOut = errorText(longErr);
  assert.ok(longErr.stack.length > 11000 && longErr.stack.split('\n').filter(isAt).length >= 2, 'the made-up error is long and has its "at …" lines');
  assert.deepEqual(longOut.split('\n').filter(isAt), longErr.stack.split('\n').filter(isAt), 'every "at …" line of a very long error is kept');
  assert.match(longOut, /^Error: made-up upload failed: TDOT-… <p>made-up page<\/p>/, 'the message starts as it was, its code hidden');
  assert.match(longOut, /… \(cut; \d+ characters in all\)\n\s+at /, 'the cut falls on the message; the "at …" lines follow it');
  assert.ok(longOut.length < 8100 + longErr.stack.split('\n').filter(isAt).join('\n').length, 'and the whole stays short');
  noSecretIn([longOut], [code, code.slice(5, 13)], 'a very long error with its "at …" lines');
  // a text that is over the length only because of its "at …" lines loses nothing
  const justOver = new Error(`made-up failure ${'z'.repeat(7600)}`);
  assert.ok(justOver.stack.length > 8000, 'with its "at …" lines the made-up error is over the length');
  assert.ok(errorText(justOver) === justOver.stack, 'a message under the length is not cut because of the lines that follow it');
  // an "at …" line that holds a code is cleaned like any other text
  const framed = new Error('q'.repeat(9000)); framed.stack = `Error: ${'q'.repeat(9000)}\n    at open (/srv/app/a.js:1:1)\n    at https://app.example.test/x?t=${code} (${leadCode})`;
  assert.match(errorText(framed), /characters in all\)\n    at open \(\/srv\/app\/a\.js:1:1\)\n    at https:\/\/app\.example\.test\/x\?… \(LEAD-…\)$/);
  // many "at …"-like lines and no real ones, or lines that only look like them in the middle: nothing is set aside, and it stays quick
  const manyLines = Object.assign(new Error('x'), { stack: `${'\n at x'.repeat(1500)}\nthe end` });
  const t0 = process.hrtime.bigint();
  assert.ok(errorText(manyLines).endsWith(`… (cut; ${manyLines.stack.length} characters in all)`), 'no line is set aside when the text does not end with "at …" lines; it is cut as any long text');
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500, 'a text of many short lines is quick too');

  // field names: a code in one is hidden, wherever it stands; twelve very long ones are quick
  const named = errorText({ [`${'k'.repeat(30)}${code}`]: 1, [`${'k'.repeat(36)}${leadCode}`]: 2, [`${'k'.repeat(190)}${code}`]: 3, [`${code}${'k'.repeat(300)}`]: 4 });
  assert.equal(named, `(not an error object; fields: ${'k'.repeat(30)}TDOT-…, ${'k'.repeat(36)}LEAD, ${'k'.repeat(40)}, TDOT-…${'k'.repeat(34)})`);
  const t1 = process.hrtime.bigint();
  const twelve = errorText(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${'http://'.repeat(1143)}${i}`, i])));
  assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 500, 'twelve very long field names are quick');
  assert.ok(twelve.length < 600, 'and each is kept short');

  // a cause that is not an error is described by its field names too
  assert.equal(errorText(Object.assign(new Error('x', { cause: { token: code, config: { data: code } } }), { stack: '' })), 'x\n  caused by: (not an error object; fields: token, config)');
  // a status that is not a number is not repeated
  assert.equal(errorText(Object.assign(new Error('x'), { stack: '', response: { status: code } })), 'x');
  // a code in lower case; a plain-http address; two addresses in one text
  assert.equal(errorText(`x ${code.toLowerCase()} y`), 'x tdot-… y');
  assert.equal(errorText('GET http://old-name.example.test/client/2026-ZZ-901?key=made-up-staff-key-777 failed'), 'GET http://old-name.example.test/client/2026-ZZ-901?… failed');
  assert.equal(errorText('from https://a.example.test/x?key=made-up-one to https://b.example.test/y?key=made-up-two'), 'from https://a.example.test/x?… to https://b.example.test/y?…');
  // a code inside quotes, and after "=" in an address without its host
  assert.equal(errorText(`bad value "${code}" for /client/2026-ZZ-901?t=${code}`), 'bad value "TDOT-…" for /client/2026-ZZ-901?t=TDOT-…');
  // a plain object WITH a text message: the message, never its other fields
  assert.equal(errorText({ message: 'said so', token: code, config: { headers: { Authorization: MADE_UP_KEY } } }), 'said so');
  // an AggregateError's inner errors are not printed
  assert.equal(errorText(Object.assign(new AggregateError([err], 'all failed'), { stack: '' })), 'all failed');
  // old-style codes with a 6-digit and an 11-digit row id
  assert.equal(errorText('was TDOT-12345678901-0412 or TDOT-123456-0412'), 'was TDOT-… or TDOT-…');
  // a name that cannot be read
  const noName = new Error(''); noName.stack = ''; Object.defineProperty(noName, 'name', { get() { throw new Error('no'); } });
  assert.equal(errorText(noName), 'Error');
  // at most 12 field names
  assert.equal(errorText(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, 1]))), `(not an error object; fields: ${Array.from({ length: 12 }, (_, i) => `k${i}`).join(', ')})`);
  // the address a request was sent to is not repeated
  assert.equal(errorText(Object.assign(new Error('x'), { stack: '', config: { url: `https://app.example.test/client/2026-ZZ-901?t=${code}` } })), 'x');
  // a failed request two causes down
  const deep = new Error('top', { cause: new Error('mid', { cause: err }) }); deep.stack = ''; deep.cause.stack = '';
  noSecretIn([errorText(deep)], [code, MADE_UP_KEY], 'a failed request two causes down');

  // a rejected plain object: its field names, never its values
  assert.equal(errorText({ token: code, headers: { Authorization: MADE_UP_KEY }, status: 500 }), '(not an error object; fields: token, headers, status)');
  assert.equal(errorText({ message: { token: code }, stack: [code] }), '(not an error object; fields: message, stack)');
  assert.equal(errorText({ [code]: 1 }), '(not an error object; fields: TDOT-…)');
  assert.equal(errorText({}), '(not an error object; fields: none)');
  assert.equal(errorText(() => code), '(not an error object; fields: none)');
  // and it never throws itself, whatever it is given
  const hostile = {}; Object.defineProperty(hostile, 'stack', { get() { throw new Error('no'); }, enumerable: true });
  assert.equal(errorText(hostile), '(not an error object; fields: stack)');
  const closed = new Proxy({}, { ownKeys() { throw new Error('no'); }, get() { throw new Error('no'); }, getPrototypeOf() { throw new Error('no'); } });
  assert.equal(errorText(closed), '(not an error object; fields: none)');
  const thorny = new Error('still said'); thorny.stack = '';
  for (const k of ['code', 'response', 'cause']) Object.defineProperty(thorny, k, { get() { throw new Error('no'); } });
  assert.equal(errorText(thorny), 'still said');
});

test('the server\'s three catch-all lines (a route that failed, a promise nobody caught, a crash) print the error\'s words only', async () => {
  const server = read('src/server.js');
  assert.ok(server.includes("const { errorText } = require('./utils/logSafe');"), 'the server file really has errorText in reach');
  const mRoute = /\/\/ ─── Global error handler[^\n]*\napp\.use\(((?:.|\n)*?\n\})\);\n/.exec(server);
  assert.ok(mRoute, 'the route error handler is where it was');
  const mProc = /\nprocess\.on\('unhandledRejection',[\s\S]*?\n\}\);\nprocess\.on\('uncaughtException',[\s\S]*?\n\}\);\n/.exec(server);
  assert.ok(mProc, 'the two process-wide handlers are where they were');
  for (const src of [mRoute[1], mProc[0]]) {
    assert.ok(!/console\.\w+\([^\n]*,\s*(reason|err|promise)\s*\)/.test(src), 'no handler hands the error object itself to the log');
    assert.ok(!/\|\|\s*(reason|err)\s*\)/.test(src), 'nor falls back to it');
    assert.equal((src.match(/console\.error\(/g) || []).length, (src.match(/errorText\(/g) || []).length, 'every line it logs goes through errorText');
  }

  const routeHandler = new Function('errorText', `return (${mRoute[1]});`)(errorText);
  const handlers = {}; const exits = [];
  new Function('process', 'errorText', mProc[0])({ on: (n, f) => { handlers[n] = f; }, exit: (c) => exits.push(c) }, errorText);
  assert.deepEqual(Object.keys(handlers).sort(), ['uncaughtException', 'unhandledRejection']);

  const code = `LEAD-${'5c4b3a29'.repeat(4)}`;
  const err = failedRequest({ query: 'mutation', variables: { value: JSON.stringify(code) } });
  // not an error at all, yet carrying a request: the shape that must never be printed whole
  const notAnError = { token: code, config: { headers: { Authorization: MADE_UP_KEY }, data: code } };
  // what Node really hands the rejection handler as its second value: the rejected promise itself
  const rejected = (reason) => { const p = Promise.reject(reason); p.catch(() => {}); return p; };
  const askedFor = { method: 'GET', originalUrl: `/client/2026-ZZ-901?t=${code}`, url: `/client/2026-ZZ-901?t=${code}`, path: '/client/2026-ZZ-901', query: { t: code }, params: { caseRef: '2026-ZZ-901' }, headers: { referer: `https://app.example.test/client/2026-ZZ-901?t=${code}` } };
  const answers = [];
  const answer = () => { const res = { headersSent: false }; res.status = (c) => { res.code = c; return res; }; res.json = (b) => { res.body = b; answers.push(res); return res; }; return res; };
  const { lines, err: threw } = await logged(async () => {
    handlers.unhandledRejection(err, rejected(err));
    handlers.unhandledRejection(notAnError, rejected(notAnError));
    handlers.unhandledRejection('a plain reason', rejected('a plain reason'));
    handlers.uncaughtException(err);
    handlers.uncaughtException(notAnError);
    routeHandler(err, askedFor, answer(), () => assert.fail('a real fault is answered here'));
    routeHandler(notAnError, askedFor, answer(), () => assert.fail('a real fault is answered here'));
  });
  assert.equal(threw, undefined);
  noSecretIn(lines, [code, MADE_UP_KEY], 'catch-all lines');
  assert.equal(lines.length, 7);
  const SAID = 'AxiosError: Request failed with status code 401\n';
  const NOT = '(not an error object; fields: token, config)';
  assert.ok(lines[0].startsWith(`[Server] Unhandled promise rejection: ${SAID}`) && lines[0].endsWith('(code ERR_BAD_REQUEST, status 401)'));
  assert.equal(lines[1], `[Server] Unhandled promise rejection: ${NOT}`);
  assert.equal(lines[2], '[Server] Unhandled promise rejection: a plain reason');
  assert.ok(lines[3].startsWith(`[Server] Uncaught exception: ${SAID}`));
  assert.equal(lines[4], `[Server] Uncaught exception: ${NOT}`);
  assert.ok(lines[5].startsWith(`[Server] Unhandled error: ${SAID}`));
  assert.equal(lines[6], `[Server] Unhandled error: ${NOT}`);
  assert.deepEqual(exits, [1, 1], 'a crash still stops the process, as before');
  assert.deepEqual(answers.map((r) => [r.code, r.body]), [[500, { error: 'Internal server error' }], [500, { error: 'Internal server error' }]], 'a failed route still answers 500, as before');
});

test('why it matters: the app\'s own Monday caller hands a failed request\'s error on untouched — key and body inside', async () => {
  const code = `TDOT-${'2b3c4d5e'.repeat(4)}`;
  let thrown = null;
  const realPost = axios.post;
  axios.post = async (url, body) => { thrown = failedRequest(body); throw thrown; };
  let caught = null;
  const { lines } = await logged(async () => {
    try { await mondayApi.query('mutation($v: JSON!) { change_column_value(value: $v) { id } }', { v: JSON.stringify(code) }); }
    catch (e) { caught = e; }
  }).finally(() => { axios.post = realPost; });
  assert.ok(thrown, 'the request was attempted (and answered 401 here, without the network)');
  assert.equal(caught, thrown, 'the very same error object comes out of mondayApi.query');
  assert.ok(util.format(caught).includes(code) && util.format(caught).includes(MADE_UP_KEY), 'so printing it whole would show the code and the key');
  noSecretIn([errorText(caught)], [code, MADE_UP_KEY], 'errorText of what mondayApi throws');
  noSecretIn(lines, [code, MADE_UP_KEY], 'what mondayApi itself logged on the way');
});

// ─── Kept that way ────────────────────────────────────────────────────────────

/**
 * A tripwire, not a proof: it knows the common spellings of "print the error
 * whole" and fails when one appears in code the server runs. A spelling it
 * does not know (a logger handed in from outside, a call split over lines)
 * gets past it.
 */
const NAMES = '(err|error|e|ex|exc|reason|rejection|cause)';
const WHOLE_ERROR = [
  new RegExp(`console\\.(error|warn|log|info|debug|dir|trace)\\(([^\\n]*,)?\\s*${NAMES}\\s*[,)]`),       // console.error('…', err)
  new RegExp(`console\\.\\w+\\([^\\n]*\\|\\|\\s*${NAMES}\\s*\\)\\s*;?\\s*$`),                          // console.error('…', err.message || err);
  new RegExp(`console\\.\\w+\\([^\\n]*(JSON\\.stringify|inspect)\\(\\s*${NAMES}\\s*[,)]`),              // console.log(JSON.stringify(err))
  /\.catch\(\s*console\.(error|warn|log|info|debug)\s*\)/,                                              // .catch(console.error)
];
const printsWholeError = (line) => !/^\s*(\*|\/\/)/.test(line) && WHOLE_ERROR.some((re) => re.test(line));

test('no log line in the code the server runs hands a caught error object to the log (the common spellings)', () => {
  // the tripwire knows what it is looking for …
  for (const bad of [
    "    console.error('[X] failed:', err);",
    "    console.error('[X] failed:', err, itemId);",
    '    console.error(err);',
    "  }).catch(err => console.warn('[X] failed', err));",
    "  } catch (e) { console.log('[X]', e); }",
    "    console.error('[X] failed:', err.stack || err.message || err);",
    "    console.error('[X] failed: ' + JSON.stringify(err));",
    "    console.log('[X]', util.inspect(reason, { depth: 4 }));",
    '  main().catch(console.error);',
  ]) assert.ok(printsWholeError(bad), `should be noticed: ${bad.trim()}`);
  // … and what is fine
  for (const ok of [
    "    console.error('[X] failed:', err.message);",
    "    console.error('[X] failed:', errorText(err));",
    '    console.error(`[X] failed: ${err.message}`);',
    "  }).catch(err => console.warn('[X] failed', err.message));",
    "    console.error('[X] failed:', String(err.message || err));",
    "    // console.error('[X] failed:', err);",
  ]) assert.ok(!printsWholeError(ok), `should pass: ${ok.trim()}`);

  // Hand-run tools are not the server: only the one script the server itself loads is read.
  const SKIP = (rel) => /^src\/_backup_[^/]*\//.test(rel) || (/^src\/scripts\//.test(rel) && rel !== 'src/scripts/generateDocumentCodes.js');
  // The questionnaire page's own script runs in the CLIENT'S browser, not on the server: its lines are not the server log.
  const BROWSER_SIDE = (rel, line) => rel === 'src/services/htmlQuestionnaireService.js' && /console\.error\('\[TDOT( Review)?\] /.test(line);
  // Not an error object: the short text Monday puts in the address when a staff sign-in is refused.
  const TEXT_NOT_ERROR = "console.error('[StaffAuth] OAuth error from Monday:', error);";
  const found = [];
  let files = 0;
  const walk = (dir) => {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (fs.statSync(path.join(ROOT, rel)).isDirectory()) { if (!/^src\/_backup_[^/]*$/.test(rel)) walk(rel); continue; }
      if (!rel.endsWith('.js') || SKIP(rel)) continue;
      files++;
      read(rel).split('\n').forEach((line, i) => {
        if (!printsWholeError(line)) return;
        if (BROWSER_SIDE(rel, line) || line.includes(TEXT_NOT_ERROR)) return;
        found.push(`${rel}:${i + 1}`);
      });
    }
  };
  walk('src'); walk('config');
  assert.ok(files > 300, 'the whole of src and config was read');
  assert.ok(fs.existsSync(path.join(ROOT, 'src/scripts/generateDocumentCodes.js')), 'the one script the server loads is among them');
  assert.deepEqual(found, [], 'Print err.message or errorText(err), not the error object: a failed request\'s error carries the Monday key and the request body. '
    + '(If the value is a plain text, put it inside the template; if the line runs in the client\'s browser, add it to the exceptions above.)');
});

test('the two hand-run tools print that a code is there, or the page without its code — never a code or a whole client link', () => {
  const prints = (src) => src.split('\n').filter((l) => /console\.\w+\(|\brecord\(/.test(l) && !/^\s*(\*|\/\/)/.test(l));

  const host = read('scripts/fix-portal-link-host.js');
  const SHOWN = '  for (const s of stale.slice(0, 5)) { const u = new URL(s.from); console.log(`  e.g. ${s.name}: ${u.origin}${u.pathname} → ${CANONICAL}${u.pathname}`); }';
  assert.ok(host.includes(SHOWN));
  // the values a print line hands over: what sits inside ${…}, and any bare name given as an argument
  const handedOver = (line) => [...(line.match(/\$\{[^}]*\}/g) || []), ...(line.match(/[(,]\s*[A-Za-z_$][\w$.]*\s*(?=[,)])/g) || [])].join(' ');
  const LINK = /\bs\.(from|to)\b|\burl\b|\bparsed\b|\bu\b|\bstale\b(?!\.length)|\bs\b(?!\.(name|id)\b)/;
  assert.ok(LINK.test(handedOver('  console.log(`  e.g. ${s.name}: ${s.from}`);')) && LINK.test(handedOver("  console.log('   ', s.to);")) && LINK.test(handedOver('  console.log(JSON.stringify(stale));')),
    'the check notices a link handed to a print');
  for (const line of prints(host)) {
    if (line === SHOWN) continue;
    assert.ok(!LINK.test(handedOver(line)), 'a stored client link (it carries ?t=) is never printed');
    assert.ok(!/JSON\.stringify\(|inspect\(|console\.(dir|table)\(/.test(line), 'no print line spells a whole value out');
  }
  assert.ok(!/\bu\.(href|search|searchParams)\b|\$\{u\}/.test(SHOWN), 'the one line that shows a link shows its host and path only');

  const e2e = read('scripts/e2e-test.js');
  const OK = "      record('Step 2 — Access Token assigned', true, 'a code is on the row (not printed)');";
  const BAD = "      record('Step 2 — Access Token assigned', false, token ? 'a value is on the row, but it does not start with TDOT-' : 'no value on the row');";
  const ROW = "    console.log(`  Access Token:        ${cols[CM.accessToken] ? 'present (not printed)' : '(empty)'}`);";
  for (const pinned of [OK, BAD, ROW]) assert.ok(e2e.includes(pinned));
  for (const line of prints(e2e)) {
    if (line === OK || line === BAD || line === ROW) continue;
    assert.ok(!/\btoken\b|cols\[CM\.accessToken\]/.test(line), 'the test case\'s code is not handed to any other printout');
    assert.ok(!/JSON\.stringify\(\s*cols\b|console\.(dir|table)\(\s*cols\b|,\s*cols\s*\)/.test(line), 'the whole row is not printed');
  }
  // the step still checks the same thing as before
  assert.ok(e2e.includes("if (token && token.startsWith('TDOT-')) {"));
});
