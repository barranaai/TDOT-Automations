'use strict';
/**
 * Mangled links and odd request values are answered — the request is never left open.
 *
 * Express 4 does not catch an async route handler that throws. Several spots read a value of the request as
 * text (or as a number) BEFORE the route's try: a link that carries its code twice (?t=A&t=A arrives as a list),
 * a reply that is not text ({"reply":5}), a members list that holds a null, and one shape that makes String(x),
 * Number(x) and a pattern test themselves throw — an object with a key called "toString" (?t[toString]=1).
 * The handler threw, nothing was sent, and the visitor's browser waited with no page at all.
 *
 *    1. GET  /q/:caseRef                     ?t=, ?f=, ?form=
 *    2. GET  /q/:caseRef/data                ?t=, ?formKey=
 *    3. GET  /q/:caseRef/flags               ?t=, ?formKey=
 *    4. GET  /q/:caseRef/members             ?t=
 *    5. POST /q/:caseRef/reply-flag          reply
 *    6. POST /q/:caseRef/submit-all          members
 *    7. POST /documents/:caseRef/reply-note  reply, itemId
 *    8. GET  /q/:caseRef/review              ?formKey=            (staff)
 *    9. GET  /q/:caseRef/export-pdf          ?formKey=            (staff)
 *   10. POST /q/:caseRef/submit              completionPct
 *   11. GET  /q/auth/monday                  ?returnTo=           (not async: Express answered a bare 500)
 *   12. GET  /q/auth/monday/callback         returnTo inside the state
 *   13. the shared link check                ?t= / body t, ?staff=  (documents page, old questionnaire page, their POSTs)
 *   14. the client portal                    ?t= / body t, ?staff=  (portal page, portal upload)
 *
 * Each spot now answers what the SAME route already answers for a missing, wrong or empty value — the same
 * status and the same words, no new sentence:
 *   - a link that carries a value twice uses the FIRST one, as the client portal and the documents page always
 *     have: the right code twice opens the page exactly as the right code once does;
 *   - a code, f= or form= that is not text at all (?t[x]=1) counts as absent;
 *   - a reply that is not text gets the route's "reply is empty / required" answer;
 *   - a member the completion sum cannot read gets the route's "members must be…" answer;
 *   - a value that cannot be made text or a number counts as empty / absent / 0 / not valid.
 * What must stay exactly as it was: every request that was answered before is answered the same.
 *
 * How the routes are driven: each route's own handlers (the link check and the upload steps in front included)
 * are called in order with a made-up request — no listener, no port. The query is shaped by Express's own query
 * parser and the body by JSON.parse, so the handler is handed exactly what it is handed on the wire. The code
 * check itself is the REAL one (validateAccess); only Monday and OneDrive beneath it are stand-ins, and every
 * call to them is counted. No handler is given longer than ANSWER_WITHIN_MS to answer, so on the code before the
 * fix these tests FAIL by that limit ("no answer within 1000 ms") — they never hang the run.
 *
 * Offline, made-up case numbers and codes only. A code is never written into a failure message.
 */
// Made-up settings the two sign-in routes and the staff review routes read when they are loaded.
process.env.MONDAY_OAUTH_CLIENT_ID = process.env.MONDAY_OAUTH_CLIENT_ID || 'made-up-client-id';
process.env.MONDAY_OAUTH_CLIENT_SECRET = process.env.MONDAY_OAUTH_CLIENT_SECRET || 'made-up-client-secret';
process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'made-up-team-key';
process.env.STAFF_EMAIL_DOMAIN = 'example.invalid';
process.env.CASE_VISIBILITY = 'all';   // the default (every case visible to staff), whatever the shell or a .env file says

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const express = require('express');
const axios = require('axios');

const mondayApi = require('../src/services/mondayApi');
const oneDrive  = require('../src/services/oneDriveService');
const svc       = require('../src/services/htmlQuestionnaireService');
const review    = require('../src/services/htmlQuestionnaireReviewService');
const pdfSvc    = require('../src/services/questionnairePdfService');
const portalSvc = require('../src/services/clientPortalService');
const docSvc    = require('../src/services/documentFormService');
const staffAuth = require('../src/middleware/staffAuth');
const uploadLimits = require('../src/utils/uploadLimits');
const linkCheck = require('../src/middleware/clientOrStaffAccess');
const qRouter   = require('../src/routes/htmlQuestionnaireForm');
const docRouter = require('../src/routes/documentUploadForm');
const oldQRouter = require('../src/routes/questionnaireForm');
const portalRouter = require('../src/routes/clientPortal');

const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;

// Generous on purpose: an answer takes a few milliseconds, and the limit is only ever waited out when a handler
// answers nothing.
const ANSWER_WITHIN_MS = 1000;
const REF   = '2026-ZZ-901';                                // made up
const CODE  = 'TDOT-0123456789abcdef0123456789abcdef';      // made up, in the shape of a client's access code
const WRONG = 'TDOT-ffffffffffffffffffffffffffffffff';      // made up
const ITEM  = '700000101';                                  // made up (a document row)
const TEAM_KEY = { 'x-api-key': process.env.ADMIN_API_KEY };

/* The words these routes already answer today. One place to change if the words change. */
const NO_CODE      = 'Missing case reference or access token.';                                    // htmlQuestionnaireService.js validateAccess
const BAD_CODE     = 'Invalid or expired access token.';                                           // htmlQuestionnaireService.js validateAccess
const EMPTY_REPLY  = 'Reply cannot be empty.';                                                     // POST /q/:caseRef/reply-flag
const NO_FIELD     = 'fieldKey is required.';                                                      // POST /q/:caseRef/reply-flag
const BAD_MEMBERS  = 'members must be a non-empty array of { formKey, fields, completionPct }';    // POST /q/:caseRef/submit-all
const NEED_REPLY   = 'Reply text is required.';                                                    // POST /documents/:caseRef/reply-note
const BAD_ITEM     = 'Invalid item ID.';                                                           // POST /documents/:caseRef/reply-note
const UNKNOWN_FORM = 'Unknown form.';                                                              // GET /q/:caseRef/export-pdf
const GATE_NO_CODE = 'Your Monday sign-in has expired — reload this page and sign in again.';      // clientOrStaffAccess.js (POSTs, no code)
const GATE_BAD_CODE = 'Access denied — please use the most recent link from your case officer.';   // clientOrStaffAccess.js / clientPortal.js upload
const tooLow = (pct) => `Submission requires at least ${svc.SUBMIT_THRESHOLD_PCT}% average completion across all family members (received ${pct}%). Please complete more fields and try again.`;
const tooLowOne = (pct) => `Submission requires at least ${svc.SUBMIT_THRESHOLD_PCT}% completion (received ${pct}%). Please complete more fields and try again.`;

/** Express's own query parser (the one a route's req.query comes from). */
const parseQuery = express().get('query parser fn');
/** The one shape that String(x), Number(x) and a pattern test all throw on, three ways it can sit in an address. */
const unreadable = (name) => ({
  [`?${name}[toString]=1`]: `${name}[toString]=1`,
  [`?${name}[toString]=1&${name}[valueOf]=1`]: `${name}[toString]=1&${name}[valueOf]=1`,
  [`a list holding it (?${name}[0][toString]=1)`]: `${name}[0][toString]=1`,
});
/** The same in a JSON body. */
const UNREADABLE_JSON = { '{"toString":1}': { toString: 1 }, '{"toString":1,"valueOf":1}': { toString: 1, valueOf: 1 }, 'a list holding it': [{ toString: 1 }] };

const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
/** Text for a failure message with every code taken out. */
const safe = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/TDOT-[0-9a-f]{4,}/gi, '<code>').replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '<sign-in>').slice(0, 400);
/** Equal or not — the failure message carries the words given and the value with its codes removed, never a code. */
function same(actual, expected, words) {
  const a = typeof actual === 'string' ? actual : JSON.stringify(actual);
  const e = typeof expected === 'string' ? expected : JSON.stringify(expected);
  assert.ok(a === e, `${words} — got ${safe(a)}`);
}

/** console.log / warn / error are captured (and kept off the test output) until restore(). */
function quiet() {
  const o = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(o)) console[k] = (...a) => lines.push(`${k}: ${a.map(String).join(' ')}`);
  return { lines, restore: () => Object.assign(console, o) };
}

/**
 * The made-up world behind the code check, with everything counted:
 *   monday   — every call to Monday (the Client Master read of the code check answers one row whose code is CODE);
 *   drive    — every OneDrive read or write (no file exists);
 *   reached  — the work behind the check: the service calls each route makes once the code is accepted.
 * restore() puts every stand-in back.
 */
function world({ caseType = 'TRV', flags = null } = {}) {
  const seen = { monday: [], drive: [], reached: [] };
  const hit = (name, value) => async (...a) => { seen.reached.push({ name, args: a }); return typeof value === 'function' ? value(...a) : value; };
  const members = [
    { key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant' },
    { key: 'spouse', type: 'Spouse / Common-Law Partner', label: 'Spouse' },
    { key: 'child-1', type: 'Dependent Child', label: 'Child' },
  ];
  const restores = [
    stub(mondayApi, 'query', async (gql, vars) => {
      const text = String(gql);
      seen.monday.push({ write: /^\s*mutation/.test(text), text, vars });
      if (/^\s*mutation/.test(text)) return { create_update: { id: '900000001' } };
      if (/items_page_by_column_values/.test(text) && vars && vars.val === REF) {
        // the four columns the code check asks for, in its order: case number, case type, sub type, access code
        // (if that order ever changes, the "right code" tests below fail: the row would carry no matching code)
        const ids = [...((text.match(/column_values\(ids:\s*\[([^\]]*)\]/) || [])[1] || '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        const values = [REF, caseType, '', CODE];
        return { items_page_by_column_values: { items: [{ id: '700000001', name: 'Made Up Person', column_values: ids.map((id, i) => ({ id, text: values[i] === undefined ? '' : values[i] })) }] } };
      }
      if (/\bitems\(ids: \$ids, limit: 1\)/.test(text) && vars && Array.isArray(vars.ids) && vars.ids.length === 1 && vars.ids[0] === ITEM) {
        // the read of the one document row (reply-note checks the row is on this case before it posts): the two
        // columns it asks for, in its order — document status, case number. The made-up row is on the made-up case.
        const ids = [...((text.match(/column_values\(ids:\s*\[([^\]]*)\]/) || [])[1] || '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        const values = ['Rework Required', REF];
        return { items: [{ column_values: ids.map((id, i) => ({ id, text: values[i] === undefined ? '' : values[i] })) }] };
      }
      return { items_page_by_column_values: { items: [] }, items: [] };
    }),
    stub(oneDrive, 'readFile', async (a) => { seen.drive.push({ fn: 'readFile', file: a && a.filename }); return null; }),
    stub(oneDrive, 'listFiles', async () => { seen.drive.push({ fn: 'listFiles' }); return []; }),
    stub(oneDrive, 'ensureClientFolder', async () => { seen.drive.push({ fn: 'ensureClientFolder' }); }),
    stub(oneDrive, 'uploadFile', async (a) => { seen.drive.push({ fn: 'uploadFile', file: a && a.filename }); return { name: a && a.filename }; }),
    stub(svc, 'loadMembers', hit('loadMembers', () => members.map((m) => ({ ...m })))),
    stub(svc, 'getMemberStatuses', hit('getMemberStatuses', (a) => a.members.map((m) => ({ ...m, status: 'Not Started', hasData: false, hasAdditionalData: false, completionPct: 0 })))),
    // answers are on file for the principal applicant's form only
    stub(svc, 'loadFormData', hit('loadFormData', (a) => (a && a.formKey === 'primary' ? [{ section: 'Personal Details', label: 'Family Name', key: 'family_name', value: 'Person' }] : []))),
    stub(svc, 'assertSaveNotStale', hit('assertSaveNotStale')),
    stub(svc, 'assertFormsOfCase', hit('assertFormsOfCase')),
    stub(svc, 'saveFormData', hit('saveFormData')),
    stub(svc, 'markSubmitted', hit('markSubmitted')),
    stub(svc, 'markAllSubmitted', hit('markAllSubmitted')),
    stub(svc, 'syncProgressToMonday', hit('syncProgressToMonday')),
    stub(pdfSvc, 'scheduleDraftPdf', () => { seen.reached.push({ name: 'scheduleDraftPdf', args: [] }); }),
    stub(pdfSvc, 'exportCasePdf', hit('exportCasePdf', null)),
    // notes are on file for the principal applicant's form only
    stub(review, 'loadFlags', hit('loadFlags', (a) => (a && a.formKey === 'primary' ? JSON.parse(JSON.stringify(flags || {})) : {}))),
    stub(review, 'saveFlags', hit('saveFlags')),
    stub(review, 'getCaseDetails', hit('getCaseDetails', () => ({ itemId: '700000001', clientName: 'Made Up Person', caseType, caseSubType: null, clientEmail: 'client@example.invalid', accessToken: CODE, caseStage: '', qCompletionStatus: '' }))),
    stub(portalSvc, 'getPortalSnapshot', hit('getPortalSnapshot', () => ({ made: 'up' }))),
    stub(portalSvc, 'buildPortalPage', (snap, opts) => { seen.reached.push({ name: 'buildPortalPage', args: [opts] }); return `<html>made-up portal page (${opts && opts.mode})</html>`; }),
    stub(docSvc, 'getCaseDocuments', hit('getCaseDocuments', [])),
    stub(docSvc, 'uploadFileToOneDrive', hit('uploadFileToOneDrive', { name: 'made-up.pdf', url: 'https://files.invalid/made-up.pdf' })),
    stub(docSvc, 'markDocumentReceived', hit('markDocumentReceived')),
  ];
  return { seen, restore: () => restores.reverse().forEach((r) => r()) };
}

/**
 * Call one route's own handlers, in order, with a made-up request. `query` is the text after the "?" and `body`
 * the JSON text of the request body, each shaped by the parser Express uses (`bodyObj` hands an object over as it
 * is, for what the upload parser builds). Resolves with what the route answered — or, when nothing was answered
 * within ANSWER_WITHIN_MS, with answered:false (and the error the handler threw).
 */
function call(router, method, routePath, { caseRef = REF, params = {}, query = '', body = '{}', bodyObj, headers = {}, cookies = {}, file } = {}) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${routePath} is a route`);
  const fns = layer.route.stack.map((l) => l.handle);   // the link check and the upload steps first, where the route has them
  return new Promise((resolve) => {
    const out = { answered: false, status: 200, type: '', body: undefined, redirect: undefined, cookies: [], threw: undefined, threwInSync: false, nexted: undefined, uploadBytesHeld: undefined };
    const listeners = {};
    const emit = (ev) => { for (const fn of listeners[ev] || []) fn(); };
    // nothing answered: the visitor gives up, which is what frees an upload's place
    const timer = realSetTimeout(() => { emit('close'); resolve(out); }, ANSWER_WITHIN_MS);
    const done = () => { if (out.answered) return; out.answered = true; res.headersSent = true; realClearTimeout(timer); emit('finish'); out.uploadBytesHeld = uploadLimits._inFlightBytes(); resolve(out); };
    const res = {
      headersSent: false,
      status(c) { out.status = c; return res; },
      type(t) { out.type = t; return res; },
      set() { return res; },
      setHeader() { return res; },
      cookie(name, value) { out.cookies.push([name, value]); return res; },
      clearCookie(name) { out.cookies.push([name, null]); return res; },
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return res; },
      json(b) { out.body = b; done(); return res; },
      send(b) { out.body = b; done(); return res; },
      redirect(...a) { out.redirect = a; done(); return res; },
    };
    const h = {}; for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
    const req = { method: method.toUpperCase(), params: { caseRef, ...params }, query: parseQuery(query), body: bodyObj !== undefined ? bodyObj : JSON.parse(body), headers: h, cookies, file, ip: '127.0.0.1', originalUrl: `/x/${caseRef}`, get: (n) => h[String(n).toLowerCase()] };
    const run = (i) => {
      if (i >= fns.length) { out.nexted = 'the last handler handed the request on'; return; }
      Promise.resolve()
        .then(() => fns[i](req, res, (e) => { if (e) out.nexted = e; else run(i + 1); }))
        .catch((e) => { out.threw = e; out.threwInSync = fns[i].constructor.name !== 'AsyncFunction'; });
    };
    run(0);
  });
}
const J = (o) => JSON.stringify(o);
/** A made-up staff sign-in, made with the app's own function. */
const staffCookies = () => ({ tdot_staff: staffAuth.createStaffToken({ id: 9001, name: 'Made Up Staffer', email: 'made.up.staffer@example.invalid' }) });

function assertAnswered(out, name) {
  assert.ok(out.answered, `${name}: no answer within ${ANSWER_WITHIN_MS} ms`
    + (out.threw ? ` — the handler threw "${safe(out.threw.message)}" and answered nothing ${out.threwInSync
      ? '(this route is not async, so Express answers its bare 500 "Internal server error" instead of the route\'s own answer)'
      : '(the visitor\'s browser would wait with no page)'}` : ''));
  assert.ok(out.threw === undefined, `${name}: the handler never throws`);
  assert.ok(out.nexted === undefined, `${name}: nothing is handed to Express's error handler`);
}
/** No code — the right one, the wrong one, or anything in a code's shape — in any captured log line. */
function assertNoCodeLogged(lines, name) {
  assert.ok(!/TDOT-[0-9a-f]{8}/i.test(lines.join('\n')), `${name}: no code in any log line`);
}
function assertNothingBehind(seen, name) {
  assert.equal(seen.monday.length, 0, `${name}: Monday is not asked anything`);
  assert.equal(seen.drive.length, 0, `${name}: no file is read or written`);
  assert.deepEqual(seen.reached.map((r) => r.name), [], `${name}: nothing behind the check runs`);
}
/** One request in a fresh made-up world: what was answered, what was logged, what was reached. */
async function go(router, method, routePath, opts = {}, worldOpts = {}) {
  const q = quiet(); const w = world(worldOpts);
  let out;
  try { out = await call(router, method, routePath, opts); } finally { w.restore(); q.restore(); }
  return { out, seen: w.seen, lines: q.lines };
}
/** The whole answer and everything behind it is the same as for the ordinary request it is compared with. */
function assertSameAs(got, like, name, words) {
  assertAnswered(got.out, name);
  assert.equal(got.out.status, like.out.status, `${name}: the status of ${words}`);
  assert.equal(got.out.type, like.out.type, `${name}: the kind of answer of ${words}`);
  same(got.out.body, like.out.body, `${name}: the answer of ${words}, letter for letter`);
  same(got.out.redirect, like.out.redirect, `${name}: sent on to where ${words} is sent`);
  same(got.lines, like.lines, `${name}: the log lines of ${words}`);
  same(got.seen.reached.map((r) => r.name), like.seen.reached.map((r) => r.name), `${name}: the same work behind the check as ${words}`);
  same(got.seen.monday.map((c) => [c.write, c.vars]), like.seen.monday.map((c) => [c.write, c.vars]), `${name}: the same Monday calls as ${words}`);
  same(got.seen.drive, like.seen.drive, `${name}: the same file reads as ${words}`);
}

/* The four routes that read the code from the address. */
const CODE_ROUTES = [
  { n: 1, name: 'GET /q/:caseRef',         path: '/:caseRef',         page: true },
  { n: 2, name: 'GET /q/:caseRef/data',    path: '/:caseRef/data' },
  { n: 3, name: 'GET /q/:caseRef/flags',   path: '/:caseRef/flags' },
  { n: 4, name: 'GET /q/:caseRef/members', path: '/:caseRef/members' },
];
const FLAGS = { family_name: { comment: 'Please check the spelling.', flaggedByEmail: 'officer@example.invalid' } };

/* ── 1–4. the code ── */

test('1–4. a link that carries its code twice uses the first one: the right code twice opens exactly what the right code once opens', async () => {
  /** [how the link carries the code, the ordinary link it must behave as] */
  const doubled = {
    'the right code twice (?t=A&t=A)': [`t=${CODE}&t=${CODE}`, `t=${CODE}`],
    'the right code three times': [`t=${CODE}&t=${CODE}&t=${CODE}`, `t=${CODE}`],
    'the right code then a wrong one': [`t=${CODE}&t=${WRONG}`, `t=${CODE}`],
    'the right code in a list of one (?t[]=A)': [`t[]=${CODE}`, `t=${CODE}`],
    '?t[0]=A': [`t[0]=${CODE}`, `t=${CODE}`],
    'the right code with spaces round it, then another value': [`t=%20${CODE}%20&t=x`, `t=${CODE}`],
    'the right code and an object after it (?t=A&t[x]=1)': [`t=${CODE}&t[x]=1`, `t=${CODE}`],
    'a wrong code then the right one': [`t=${WRONG}&t=${CODE}`, `t=${WRONG}`],
    'the wrong code twice': [`t=${WRONG}&t=${WRONG}`, `t=${WRONG}`],
    'an empty value then the right code (?t=&t=A)': [`t=&t=${CODE}`, 't='],
    'two empty values (?t[]=&t[]=)': ['t[]=&t[]=', 't='],
  };
  for (const r of CODE_ROUTES) {
    await go(qRouter, 'get', r.path, { query: `t=${CODE}` }, { flags: FLAGS });   // once first: the form edition of the case is worked out on the first visit and kept
    for (const [kind, [query, likeQuery]] of Object.entries(doubled)) {
      const name = `${r.name} — ${kind}`;
      assert.ok(Array.isArray(parseQuery(query).t), `${name}: Express hands the route a list, not text`);
      const like = await go(qRouter, 'get', r.path, { query: likeQuery }, { flags: FLAGS });
      const got = await go(qRouter, 'get', r.path, { query }, { flags: FLAGS });
      assertSameAs(got, like, name, 'the same link with that code once');
      assertNoCodeLogged(got.lines, name);
    }
    // and it is the real thing: the right code twice reaches the route's work, a wrong code first does not
    const open = await go(qRouter, 'get', r.path, { query: `t=${CODE}&t=${CODE}` }, { flags: FLAGS });
    assert.equal(open.out.status, 200, `${r.name}: the right code twice opens`);
    assert.ok(open.seen.reached.length > 0, `${r.name}: the right code twice reaches the route's work`);
    const shut = await go(qRouter, 'get', r.path, { query: `t=${WRONG}&t=${CODE}` }, { flags: FLAGS });
    assert.equal(shut.out.status, 403, `${r.name}: a wrong code first is refused`);
    same(shut.out.body, r.page ? svc.buildErrorPage(BAD_CODE) : { error: BAD_CODE }, `${r.name}: a wrong code first gets today's refusal`);
    same(shut.seen.reached.map((x) => x.name), [], `${r.name}: a wrong code first reaches nothing`);
  }
});

test('1–4. a code that is not text at all (?t[x]=A, ?t[toString]=1, a list whose first value is an object) is refused exactly like a link with no code — and nothing behind the check runs', async () => {
  const notText = {
    'the right code under a name (?t[x]=A)': `t[x]=${CODE}`,
    'nested (?t[x][y]=A)': `t[x][y]=${CODE}`,
    'an object, then the right code (?t[x]=1&t=A)': `t[x]=1&t=${CODE}`,
    '?t[trim]=1': 't[trim]=1',
    'the right code in a list inside a list (?t[0][0]=A)': `t[0][0]=${CODE}`,
    ...unreadable('t'),
    'a list whose first value is an object, then the right code': `t[0][x]=1&t[1]=${CODE}`,
  };
  for (const r of CODE_ROUTES) {
    // what this route answers today for a link with NO code: the answer every such code must get
    const plain = await go(qRouter, 'get', r.path, { query: '' });
    assertAnswered(plain.out, `${r.name} (no code)`);
    assert.equal(plain.out.status, 403, `${r.name} (no code)`);
    same(plain.out.body, r.page ? svc.buildErrorPage(NO_CODE) : { error: NO_CODE }, `${r.name} (no code): today's sentence`);
    assertNothingBehind(plain.seen, `${r.name} (no code)`);

    for (const [kind, query] of Object.entries(notText)) {
      const name = `${r.name} — ${kind}`;
      const t = parseQuery(query).t;
      assert.ok(typeof t !== 'string' && typeof (Array.isArray(t) ? t[0] : t) !== 'string', `${name}: Express hands the route no text to use`);
      const got = await go(qRouter, 'get', r.path, { query });
      assertSameAs(got, plain, name, 'a link with no code');
      assertNothingBehind(got.seen, name);
      assertNoCodeLogged(got.lines, name);
    }
    // Monday being down changes nothing: it is not asked
    const q = quiet(); const w = world();
    const down = stub(mondayApi, 'query', async () => { w.seen.monday.push({ text: 'asked while down' }); throw new Error('Request failed with status code 503'); });
    let out;
    try { out = await call(qRouter, 'get', r.path, { query: 't[toString]=1&formKey=primary&f=spouse' }); } finally { down(); w.restore(); q.restore(); }
    assertAnswered(out, `${r.name} — not text, Monday down`);
    assert.equal(out.status, 403, `${r.name} — not text, Monday down`);
    assertNothingBehind(w.seen, `${r.name} — not text, Monday down`);
  }
});

/* ── 1. f= and form= ── */

test('1. GET /q/:caseRef: an f= or form= sent twice uses the first one (f=spouse twice is the spouse\'s page); one that is not text counts as absent', async () => {
  // a case with two forms and family members, so f= and form= choose between different pages
  const page = (query) => go(qRouter, 'get', '/:caseRef', { query }, { caseType: 'OINP' });
  await page(`t=${CODE}`);   // once first: the form edition of the case is worked out on the first visit and kept
  const t = `t=${CODE}`;
  const plain = await page(t);
  assertAnswered(plain.out, 'no f, no form');
  assert.equal(plain.out.status, 200); assert.equal(plain.out.type, 'html');
  const bySpouse = await page(`${t}&f=spouse`);
  const byChild = await page(`${t}&f=child-1`);
  const byForm = await page(`${t}&form=additional`);
  const spouseSecond = await page(`${t}&f=spouse&form=additional`);
  const oldTwo = await page(`${t}&f=2`);
  for (const [n, p] of [['f=spouse', bySpouse], ['f=child-1', byChild], ['form=additional', byForm], ['f=spouse&form=additional', spouseSecond]]) {
    assertAnswered(p.out, n);
    assert.equal(p.out.status, 200, n);
    assert.ok(p.out.body !== plain.out.body, `${n} shows a different page than a link without it (so "the same page" below means something)`);
  }
  assert.ok(bySpouse.out.body !== byForm.out.body && bySpouse.out.body !== byChild.out.body && bySpouse.out.body !== spouseSecond.out.body, 'the member pages and the second form are all different pages');

  const cases = {
    'f twice (?f=spouse&f=spouse)':                  [`${t}&f=spouse&f=spouse`, bySpouse],
    'f twice, different: the first is used':         [`${t}&f=spouse&f=child-1`, bySpouse],
    'f twice, the other way round':                  [`${t}&f=child-1&f=spouse`, byChild],
    'f in a list (?f[]=spouse)':                     [`${t}&f[]=spouse`, bySpouse],
    'f as text, then an object (?f=spouse&f[x]=1)':  [`${t}&f=spouse&f[x]=1`, bySpouse],
    'f with spaces round it, twice':                 [`${t}&f=%20spouse%20&f=x`, bySpouse],
    'an old f=2 link, twice':                        [`${t}&f=2&f=2`, oldTwo],
    'f under a name (?f[x]=1)':                      [`${t}&f[x]=1`, plain],
    '?f[toString]=1':                                [`${t}&f[toString]=1`, plain],
    '?f[toString]=1&f[valueOf]=1':                   [`${t}&f[toString]=1&f[valueOf]=1`, plain],
    'a list holding it (?f[0][toString]=1)':         [`${t}&f[0][toString]=1`, plain],
    'form twice':                                    [`${t}&form=additional&form=additional`, byForm],
    'form twice, different: the first is used':      [`${t}&form=additional&form=primary`, byForm],
    'form twice, the other way round':               [`${t}&form=primary&form=additional`, plain],
    'form in a list (?form[]=additional)':           [`${t}&form[]=additional`, byForm],
    'form under a name (?form[x]=1)':                [`${t}&form[x]=1`, plain],
    '?form[toString]=1':                             [`${t}&form[toString]=1`, plain],
    'f twice and form twice':                        [`${t}&f=spouse&f=child-1&form=additional&form=primary`, spouseSecond],
    'f=spouse with form twice':                      [`${t}&f=spouse&form=additional&form=additional`, spouseSecond],
    'f twice with form=additional':                  [`${t}&f=spouse&f=spouse&form=additional`, spouseSecond],
    'the code twice, f twice and form twice':        [`${t}&${t}&f=spouse&f=spouse&form=additional&form=additional`, spouseSecond],
  };
  for (const [kind, [query, like]] of Object.entries(cases)) {
    const got = await page(query);
    assertAnswered(got.out, kind);
    assert.equal(got.out.status, 200, kind);
    assert.equal(got.out.type, 'html', kind);
    assert.ok(got.out.body === like.out.body, `${kind}: the same page, byte for byte, as the ordinary link it stands for`);
    same(got.seen.reached.map((r) => r.name), like.seen.reached.map((r) => r.name), `${kind}: the same work behind the check`);
    assert.equal(got.seen.monday.length, like.seen.monday.length, `${kind}: the same Monday reads`);
    assert.ok(got.seen.monday.every((c) => !c.write), `${kind}: nothing is written`);
    same(got.lines, like.lines, `${kind}: the same log lines`);
  }

  // a mangled f= or form= never opens anything by itself: with a wrong code or none, the refusal is today's
  for (const [kind, query, sentence] of [
    ['wrong code, f twice', `t=${WRONG}&f=spouse&f=spouse`, BAD_CODE],
    ['wrong code, form twice', `t=${WRONG}&form=additional&form=additional`, BAD_CODE],
    ['no code, f twice', 'f=spouse&f=spouse', NO_CODE],
    ['no code, form under a name', 'form[x]=1', NO_CODE],
    ['no code, ?f[toString]=1', 'f[toString]=1', NO_CODE],
  ]) {
    const got = await page(query);
    assertAnswered(got.out, kind);
    assert.equal(got.out.status, 403, kind);
    same(got.out.body, svc.buildErrorPage(sentence), `${kind}: today's "Access Denied" page`);
    assert.deepEqual(got.seen.reached.map((r) => r.name), [], `${kind}: nothing behind the check runs`);
  }
});

/* ── 5 and 7. a reply that is not text ── */

/** Every reply JSON can carry that is not text and is not already answered today (null, 0, false and "" are). */
const NOT_TEXT_REPLIES = {
  'a number (5)': 5, 'a fraction (1.5)': 1.5, 'a negative number': -1, 'true': true, 'an empty list': [], 'text in a list': ['Fixed.'],
  'an empty object': {}, 'an object with a "trim" of its own': { trim: 'x' }, 'an object with a "length"': { length: 3 }, 'a list in a list': [['x']],
  'an object with a "toString" of its own': { toString: 1 },
};

test('5. POST /q/:caseRef/reply-flag: a reply that is not text gets today\'s "Reply cannot be empty." (400) — nothing is looked up, nothing is saved', async () => {
  for (const [kind, reply] of Object.entries(NOT_TEXT_REPLIES)) {
    for (const [who, token] of [['right code', CODE], ['wrong code', WRONG], ['no code', undefined]]) {
      const name = `reply ${kind}, ${who}`;
      const got = await go(qRouter, 'post', '/:caseRef/reply-flag', { body: J({ token, formKey: 'primary', fieldKey: 'family_name', reply }) }, { flags: { family_name: { comment: 'Please check the spelling.' } } });
      assertAnswered(got.out, name);
      assert.equal(got.out.status, 400, name);
      same(got.out.body, { error: EMPTY_REPLY }, `${name}: today's sentence for an empty reply`);
      assertNothingBehind(got.seen, name);
      same(got.lines, [], `${name}: no log line, as for an empty reply`);
    }
  }
});

test('7. POST /documents/:caseRef/reply-note: with a valid link, a reply that is not text gets today\'s "Reply text is required." (400) — nothing is posted to Monday', async () => {
  for (const [kind, reply] of Object.entries(NOT_TEXT_REPLIES)) {
    for (const [where, query, extra] of [['code in the address', `t=${CODE}`, {}], ['code in the body', '', { t: CODE }]]) {
      const name = `reply ${kind}, ${where}`;
      const got = await go(docRouter, 'post', '/:caseRef/reply-note', { query, body: J({ ...extra, itemId: ITEM, reply }) });
      assertAnswered(got.out, name);
      assert.equal(got.out.status, 400, name);
      same(got.out.body, { success: false, error: NEED_REPLY }, `${name}: today's sentence for a missing reply`);
      // the link check in front has read the case row once, as for every request — nothing more
      assert.equal(got.seen.monday.length, 1, `${name}: the one read of the link check, nothing else`);
      assert.ok(got.seen.monday.every((c) => !c.write), `${name}: nothing is posted to Monday`);
      assert.equal(got.seen.drive.length, 0, name);
      same(got.lines, [], `${name}: no log line, as for a missing reply`);
    }
  }
});

test('7. POST /documents/:caseRef/reply-note: a row id that cannot be made text gets today\'s "Invalid item ID." (400) — nothing is posted to Monday', async () => {
  const like = await go(docRouter, 'post', '/:caseRef/reply-note', { query: `t=${CODE}`, body: J({ itemId: 'abc', reply: 'Here it is.' }) });
  assert.equal(like.out.status, 400); same(like.out.body, { success: false, error: BAD_ITEM }, 'a row id with letters: today\'s sentence');
  for (const [kind, itemId] of Object.entries({ ...UNREADABLE_JSON, 'a list in a list holding it': [[{ toString: 1 }]] })) {
    for (const reply of ['Here it is.', 5]) {
      const name = `row id ${kind}, reply ${typeof reply === 'string' ? 'text' : 'not text'}`;
      const got = await go(docRouter, 'post', '/:caseRef/reply-note', { query: `t=${CODE}`, body: J({ itemId, reply }) });
      assertSameAs(got, like, name, 'a row id with letters');
      assert.ok(got.seen.monday.every((c) => !c.write), `${name}: nothing is posted to Monday`);
    }
  }
});

/* ── 6. members ── */

test('6. POST /q/:caseRef/submit-all: a member the completion sum cannot read (a null, a count that cannot be a number) gets today\'s "members must be…" (400) — nothing is looked up, nothing is saved', async () => {
  const good = (formKey) => ({ formKey, fields: [{ key: 'family_name', label: 'Family Name', value: 'Person' }], completionPct: 100, total: 2, filled: 2 });
  const notANumber = { toString: 1, valueOf: 1 };   // JSON can carry it; it cannot be made a number
  const lists = {
    'one null': [null],
    'two nulls': [null, null],
    'a complete member, then a null': [good('primary'), null],
    'a null, then a complete member': [null, good('primary')],
    'a null between two complete members': [good('primary'), null, good('spouse')],
    'a total that cannot be a number': [{ ...good('primary'), total: notANumber }],
    'a total with only a "toString" of its own': [{ ...good('primary'), total: { toString: 1 } }],
    'a filled count that cannot be a number': [{ ...good('primary'), filled: notANumber }],
    'no counts and a percentage that cannot be a number': [{ formKey: 'primary', fields: [], completionPct: notANumber }],
    'a complete member, then one whose total cannot be a number': [good('primary'), { ...good('spouse'), total: notANumber }],
  };
  for (const [kind, members] of Object.entries(lists)) {
    for (const [who, token] of [['right code', CODE], ['wrong code', WRONG], ['no code', undefined]]) {
      const name = `${kind}, ${who}`;
      const got = await go(qRouter, 'post', '/:caseRef/submit-all', { body: J({ token, members }) }, { caseType: 'OINP' });
      assertAnswered(got.out, name);
      assert.equal(got.out.status, 400, name);
      same(got.out.body, { error: BAD_MEMBERS }, `${name}: today's sentence for a bad members value`);
      assertNothingBehind(got.seen, name);
      same(got.lines, [], `${name}: no log line, as for an empty members list`);
    }
  }
});

/* ── 2, 3, 8, 9. a formKey in the address that cannot be made text ── */

test('2–3. GET /q/:caseRef/data and /flags: a formKey that cannot be made text is a formKey with nothing usable in it — the answer ?formKey=!!! gets today', async () => {
  for (const [route, empty] of [['/:caseRef/data', { fields: [] }], ['/:caseRef/flags', { flags: {} }]]) {
    await go(qRouter, 'get', route, { query: `t=${CODE}` }, { flags: FLAGS });
    for (const [who, code, status] of [['right code', `t=${CODE}&`, 200], ['wrong code', `t=${WRONG}&`, 403], ['no code', '', 403], ['the right code twice', `t=${CODE}&t=${CODE}&`, 200]]) {
      const like = await go(qRouter, 'get', route, { query: `${code === `t=${CODE}&t=${CODE}&` ? `t=${CODE}&` : code}formKey=%21%21%21` }, { flags: FLAGS });
      assert.equal(like.out.status, status, `${route} ${who}, ?formKey=!!!`);
      if (status === 200) same(like.out.body, empty, `${route} ${who}, ?formKey=!!!: nothing is on file under an empty key`);
      for (const [kind, k] of Object.entries(unreadable('formKey'))) {
        const name = `GET /q${route.replace(':caseRef', '<case>')} — ${who}, ${kind}`;
        const got = await go(qRouter, 'get', route, { query: `${code}${k}` }, { flags: FLAGS });
        assertSameAs(got, like, name, 'the same link with ?formKey=!!!');
        if (status === 200) same(got.seen.reached[0].args[0].formKey, '', `${name}: asked for under an empty key — never the principal applicant's answers`);
        else same(got.seen.reached.map((r) => r.name), [], `${name}: nothing behind the check runs`);
      }
    }
  }
});

test('8. GET /q/:caseRef/review (staff): a formKey that cannot be made text shows what ?formKey=!!! shows today — the "Nothing to review yet" page', async () => {
  for (const [who, opts] of [['the team key', { headers: TEAM_KEY }], ['a staff sign-in', { cookies: staffCookies() }]]) {
    await go(qRouter, 'get', '/:caseRef/review', { ...opts, query: '' });
    const like = await go(qRouter, 'get', '/:caseRef/review', { ...opts, query: 'formKey=%21%21%21' });
    assertAnswered(like.out, `${who}, ?formKey=!!!`);
    assert.equal(like.out.status, 200, `${who}, ?formKey=!!!`);
    assert.ok(String(like.out.body).includes('Nothing to review yet'), `${who}, ?formKey=!!!: today's notice page`);
    for (const [kind, k] of Object.entries(unreadable('formKey'))) {
      const name = `review with ${who} — ${kind}`;
      const got = await go(qRouter, 'get', '/:caseRef/review', { ...opts, query: k });
      assertSameAs(got, like, name, 'the same address with ?formKey=!!!');
    }
  }
});

test('9. GET /q/:caseRef/export-pdf (staff): a formKey that cannot be made text gets today\'s "Unknown form." page (400) — nothing is looked up', async () => {
  for (const [who, opts] of [['the team key', { headers: TEAM_KEY }], ['a staff sign-in', { cookies: staffCookies() }]]) {
    const like = await go(qRouter, 'get', '/:caseRef/export-pdf', { ...opts, query: 'formKey=' });
    assert.equal(like.out.status, 400, `${who}, empty formKey`);
    same(like.out.body, svc.buildErrorPage(UNKNOWN_FORM), `${who}, empty formKey: today's page`);
    for (const [kind, k] of Object.entries(unreadable('formKey'))) {
      const name = `export-pdf with ${who} — ${kind}`;
      const got = await go(qRouter, 'get', '/:caseRef/export-pdf', { ...opts, query: k });
      assertSameAs(got, like, name, 'the same address with an empty formKey');
      assertNothingBehind(got.seen, name);
    }
  }
});

/* ── 10. completionPct ── */

test('10. POST /q/:caseRef/submit: a completionPct that cannot be made a number counts as 0 — today\'s "at least N% completion (received 0%)" (400), nothing is looked up, nothing is saved', async () => {
  const fields = [{ key: 'family_name', label: 'Family Name', value: 'Person' }];
  for (const [who, token] of [['right code', CODE], ['wrong code', WRONG], ['no code', undefined]]) {
    const like = await go(qRouter, 'post', '/:caseRef/submit', { body: J({ token, formKey: 'primary', fields }) });
    assert.equal(like.out.status, 400, `${who}, no completionPct`);
    same(like.out.body, { error: tooLowOne(0), threshold: svc.SUBMIT_THRESHOLD_PCT, received: 0 }, `${who}, no completionPct: today's sentence`);
    for (const [kind, completionPct] of Object.entries(UNREADABLE_JSON)) {
      const name = `completionPct ${kind}, ${who}`;
      const got = await go(qRouter, 'post', '/:caseRef/submit', { body: J({ token, formKey: 'primary', fields, completionPct }) });
      assertSameAs(got, like, name, 'the same request with no completionPct');
      assertNothingBehind(got.seen, name);
    }
  }
});

/* ── 11 and 12. the staff sign-in's return address ── */

test('11. GET /q/auth/monday: a returnTo that cannot be made text is treated like a missing one — on to the Monday sign-in, to come back to the default page', async () => {
  const stateOf = (out) => JSON.parse(Buffer.from(new URL(out.redirect[0]).searchParams.get('state'), 'base64url').toString());
  const like = await go(qRouter, 'get', '/auth/monday', { query: '' });
  assertAnswered(like.out, 'no returnTo');
  assert.ok(/^https:\/\/auth\.monday\.com\/oauth2\/authorize\?/.test(like.out.redirect[0]), 'no returnTo: on to the Monday sign-in');
  same(stateOf(like.out).returnTo, '/admin/dashboard', 'no returnTo: the default page');
  // ordinary return addresses come out as before — also one whose text cannot be decoded a second time (the
  // fallback inside safeReturnTo) and one that arrives as a list of one
  for (const [query, back] of [['returnTo=%2Fadmin%2Fleads', '/admin/leads'], ['returnTo=%2Fadmin%2Fleads%3Fq%3D100%25', '/admin/leads?q=100%'], ['returnTo[]=%2Fadmin%2Fleads', '/admin/leads']]) {
    const ordinary = await go(qRouter, 'get', '/auth/monday', { query });
    assertAnswered(ordinary.out, `?${query}`);
    same(stateOf(ordinary.out).returnTo, back, `?${query}: back to that page, as before`);
  }
  for (const [kind, k] of Object.entries(unreadable('returnTo'))) {
    const name = `GET /q/auth/monday — ${kind}`;
    const got = await go(qRouter, 'get', '/auth/monday', { query: k });
    assertAnswered(got.out, name);
    assert.ok(/^https:\/\/auth\.monday\.com\/oauth2\/authorize\?/.test(String(got.out.redirect && got.out.redirect[0])), `${name}: on to the Monday sign-in`);
    same(stateOf(got.out).returnTo, '/admin/dashboard', `${name}: the default page`);
    same(got.out.cookies.map((c) => c[0]), like.out.cookies.map((c) => c[0]), `${name}: the same cookie as with no returnTo`);
    same(got.lines, like.lines, `${name}: the log lines of no returnTo`);
  }
});

test('12. GET /q/auth/monday/callback: a signed-in staff member whose state carries a returnTo that cannot be made text lands on the default page — the sign-in is not left hanging', async () => {
  const back = async (returnTo) => {
    const state = Buffer.from(JSON.stringify(returnTo === undefined ? { ts: 1 } : { ts: 1, returnTo })).toString('base64url');
    const q = quiet(); const w = world();
    let n = 0;
    const net = stub(axios, 'post', async () => (++n === 1
      ? { data: { access_token: 'made-up-sign-in-token' } }
      : { data: { data: { me: { id: 9001, name: 'Made Up Staffer', email: 'made.up.staffer@example.invalid', teams: [] } } } }));
    let out;
    try { out = await call(qRouter, 'get', '/auth/monday/callback', { query: `code=made-up&state=${state}`, cookies: { tdot_oauth_state: state } }); } finally { net(); w.restore(); q.restore(); }
    return { out, lines: q.lines, posts: n };
  };
  const like = await back(undefined);
  assertAnswered(like.out, 'no returnTo in the state');
  same(like.out.redirect, ['/admin/dashboard'], 'no returnTo in the state: the default page');
  const ordinary = await back(`/admin/case/${REF}`);
  same(ordinary.out.redirect, [`/admin/case/${REF}`], 'an ordinary returnTo: back to that page, as before');
  const outside = await back('https://elsewhere.invalid/x');
  same(outside.out.redirect, ['/admin/dashboard'], 'a returnTo on another site: the default page, as before');
  for (const [kind, returnTo] of Object.entries(UNREADABLE_JSON)) {
    const name = `the sign-in return — returnTo ${kind}`;
    const got = await back(returnTo);
    assertAnswered(got.out, name);
    same(got.out.redirect, like.out.redirect, `${name}: the default page, as with no returnTo`);
    same(got.out.cookies.map((c) => c[0]), like.out.cookies.map((c) => c[0]), `${name}: signed in — the same cookies as with no returnTo`);
    same(got.lines, like.lines, `${name}: the log lines of no returnTo`);
    assert.equal(got.posts, 2, `${name}: the two Monday sign-in calls, as before`);
  }
});

/* ── 13. the shared link check (documents page, old questionnaire page, their POSTs) ── */

const GATE_PAGES = [
  ['GET /documents/:caseRef', docRouter, () => docRouter._accessPage(REF, 'token')],
  ['GET /questionnaire/:caseRef', oldQRouter, () => oldQRouter._noticePage(REF, 'token')],
];

test('13. the documents page and the old questionnaire page: a code that cannot be made text counts as no code — today\'s "open this page from your email" page (403), Monday is not asked', async () => {
  for (const [route, router, refusal] of GATE_PAGES) {
    const like = await go(router, 'get', '/:caseRef', { query: '' });
    assertAnswered(like.out, `${route}, no code`);
    assert.equal(like.out.status, 403, `${route}, no code`);
    same(like.out.body, refusal(), `${route}, no code: today's page`);
    for (const [kind, k] of Object.entries(unreadable('t'))) {
      const name = `${route} — ${kind}`;
      const got = await go(router, 'get', '/:caseRef', { query: k });
      assertSameAs(got, like, name, 'the same address with no code');
      assertNothingBehind(got.seen, name);
    }
    for (const [kind, t] of Object.entries(UNREADABLE_JSON)) {
      const name = `${route} — a code in a JSON body: ${kind}`;
      const got = await go(router, 'get', '/:caseRef', { body: J({ t }) });
      assertSameAs(got, like, name, 'the same address with no code');
      assertNothingBehind(got.seen, name);
    }
  }
});

test('13. the documents page and the old questionnaire page: a ?staff= flag that cannot be made text counts as no flag — the page goes on to the code check as if it were not there', async () => {
  for (const [route, router] of GATE_PAGES) {
    for (const [who, code, opts] of [['right code', `&t=${CODE}`, {}], ['wrong code', `&t=${WRONG}`, {}], ['no code', '', {}], ['a staff sign-in', '', { cookies: staffCookies() }]]) {
      const like = await go(router, 'get', '/:caseRef', { ...opts, query: code.slice(1) });
      assertAnswered(like.out, `${route}, ${who}, no staff flag`);
      for (const [kind, k] of Object.entries(unreadable('staff'))) {
        const name = `${route} — ${who}, ${kind}`;
        const got = await go(router, 'get', '/:caseRef', { ...opts, query: `${k}${code}` });
        assertSameAs(got, like, name, 'the same address without the staff flag');
        assert.ok(got.out.redirect === undefined || !/\/q\/auth\/monday/.test(String(got.out.redirect[0])), `${name}: not sent to the staff sign-in`);
      }
    }
  }
});

test('13. the POSTs behind the link check (reply-note, upload, complete, old questionnaire save and submit): a code that cannot be made text counts as no code — today\'s 401, Monday is not asked, nothing behind the check runs', async () => {
  const posts = [
    ['POST /documents/:caseRef/reply-note', docRouter, '/:caseRef/reply-note', { itemId: ITEM, reply: 'Here it is.' }, {}],
    ['POST /documents/:caseRef/upload/:itemId', docRouter, '/:caseRef/upload/:itemId', {}, { params: { itemId: ITEM }, file: { originalname: 'made-up-scan.pdf', buffer: Buffer.from('made up'), mimetype: 'application/pdf' } }],
    ['POST /documents/:caseRef/complete', docRouter, '/:caseRef/complete', {}, {}],
    ['POST /questionnaire/:caseRef/save', oldQRouter, '/:caseRef/save', { answers: [] }, {}],
    ['POST /questionnaire/:caseRef/submit', oldQRouter, '/:caseRef/submit', {}, {}],
  ];
  for (const [route, router, path, body, extra] of posts) {
    const like = await go(router, 'post', path, { ...extra, query: '', body: J(body) });
    assertAnswered(like.out, `${route}, no code`);
    assert.equal(like.out.status, 401, `${route}, no code`);
    same(like.out.body, { success: false, error: GATE_NO_CODE }, `${route}, no code: today's sentence`);
    assertNothingBehind(like.seen, `${route}, no code`);
    for (const [kind, k] of Object.entries(unreadable('t'))) {
      const name = `${route} — ${kind}`;
      const got = await go(router, 'post', path, { ...extra, query: k, body: J(body) });
      assertSameAs(got, like, name, 'the same request with no code');
      assertNothingBehind(got.seen, name);
    }
    for (const [kind, t] of Object.entries(UNREADABLE_JSON)) {
      const name = `${route} — a code in the JSON body: ${kind}`;
      const got = await go(router, 'post', path, { ...extra, query: '', body: J({ ...body, t }) });
      assertSameAs(got, like, name, 'the same request with no code');
      assertNothingBehind(got.seen, name);
    }
  }
  // unreadable in the address, the right code in the body: the body's code is used, as for an address with no code
  const like = await go(docRouter, 'post', '/:caseRef/reply-note', { query: '', body: J({ t: CODE, itemId: ITEM, reply: 'Here it is.' }) });
  assert.equal(like.out.status, 200, 'the right code in the body posts the reply, as before');
  const got = await go(docRouter, 'post', '/:caseRef/reply-note', { query: 't[toString]=1', body: J({ t: CODE, itemId: ITEM, reply: 'Here it is.' }) });
  assertSameAs(got, like, 'reply-note — ?t[toString]=1 with the right code in the body', 'the same request with only the code in the body');
});

test('13. the link check\'s own reader: the first of a list, text as it is, a plain object as today — and \'\' for what cannot be made text', () => {
  const { oneStr } = linkCheck;
  same(oneStr(undefined), '', 'nothing'); same(oneStr(null), '', 'null'); same(oneStr(''), '', 'empty text');
  same(oneStr('abc'), 'abc', 'text'); same(oneStr(' abc '), ' abc ', 'text is not trimmed, as before');
  same(oneStr(['a', 'b']), 'a', 'the first of a list'); same(oneStr([]), '', 'an empty list'); same(oneStr(5), '5', 'a number');
  same(oneStr({ x: '1' }), '[object Object]', 'a plain object is still the text it always was (a wrong code)');
  same(oneStr([['a', 'b'], 'c']), 'a,b', 'a list in a list, as before');
  for (const [kind, v] of Object.entries(UNREADABLE_JSON)) {
    let got; assert.doesNotThrow(() => { got = oneStr(v); }, `${kind}: never throws`);
    same(got, '', `${kind}: counts as absent`);
  }
});

/* ── 14. the client portal ── */

test('14. GET /client/:caseRef: a code that cannot be made text counts as no code — today\'s "Access denied" page (403), Monday is not asked; a ?staff= flag that cannot be made text counts as no flag', async () => {
  const like = await go(portalRouter, 'get', '/:caseRef', { query: '' });
  assertAnswered(like.out, 'the portal, no code');
  assert.equal(like.out.status, 403, 'the portal, no code');
  assert.ok(String(like.out.body).includes('The link you followed is invalid or expired. Please use the most recent link from your case officer.'), 'the portal, no code: today\'s sentence');
  same(like.lines, [`error: [/client] Error for ${REF}: ${NO_CODE}`], 'the portal, no code: today\'s log line');
  for (const [kind, k] of Object.entries(unreadable('t'))) {
    const name = `the portal — ${kind}`;
    const got = await go(portalRouter, 'get', '/:caseRef', { query: k });
    assertSameAs(got, like, name, 'the same address with no code');
    assertNothingBehind(got.seen, name);
  }
  for (const [who, code, opts, status] of [['right code', `&t=${CODE}`, {}, 200], ['wrong code', `&t=${WRONG}`, {}, 403], ['no code', '', {}, 403], ['a staff sign-in', '', { cookies: staffCookies() }, 200]]) {
    const plain = await go(portalRouter, 'get', '/:caseRef', { ...opts, query: code.slice(1) });
    assert.equal(plain.out.status, status, `the portal, ${who}, no staff flag`);
    for (const [kind, k] of Object.entries(unreadable('staff'))) {
      const name = `the portal — ${who}, ${kind}`;
      const got = await go(portalRouter, 'get', '/:caseRef', { ...opts, query: `${k}${code}` });
      assertSameAs(got, plain, name, 'the same address without the staff flag');
      assert.ok(got.out.redirect === undefined, `${name}: not sent to the staff sign-in`);
    }
    for (const [kind, k] of Object.entries(unreadable('t'))) {
      if (who !== 'a staff sign-in') continue;
      const got = await go(portalRouter, 'get', '/:caseRef', { ...opts, query: k });
      assertSameAs(got, plain, `the portal — a staff sign-in, ${kind}`, 'the same address with no code');
    }
  }
});

test('14. POST /client/:caseRef/document/:itemId/upload: a code that cannot be made text — in the address, in a JSON body, or as a form field next to a file — counts as no code: today\'s refusal, nothing is stored, the upload\'s place is given back', async () => {
  const path = '/:caseRef/document/:itemId/upload';
  const file = () => ({ originalname: 'made-up-scan.pdf', buffer: Buffer.alloc(2048, 0x61), mimetype: 'application/pdf' });
  // what the upload parser builds for a form field named t[x]: an object with no "toString" at all
  const fieldObject = () => { const body = Object.create(null); body.t = Object.create(null); body.t.x = '1'; return body; };
  const base = { params: { itemId: ITEM } };

  const noCodeWithFile = await go(portalRouter, 'post', path, { ...base, file: file() });
  assertAnswered(noCodeWithFile.out, 'no code, a file');
  assert.equal(noCodeWithFile.out.status, 403, 'no code, a file');
  same(noCodeWithFile.out.body, { success: false, error: GATE_BAD_CODE }, 'no code, a file: today\'s sentence');
  assert.equal(noCodeWithFile.out.uploadBytesHeld, 0, 'no code, a file: the upload\'s place is given back');
  // the link check runs before the upload is read (2026-12-28): without a code nothing else is answered first
  const noCodeNoFile = await go(portalRouter, 'post', path, { ...base });
  assert.equal(noCodeNoFile.out.status, 403, 'no code, no file');
  same(noCodeNoFile.out.body, { success: false, error: GATE_BAD_CODE }, 'no code, no file: the refusal a missing code gets');

  const shapes = [];
  for (const [kind, k] of Object.entries(unreadable('t'))) {
    shapes.push([`${kind} in the address, a file`, { ...base, query: k, file: file() }, noCodeWithFile]);
    shapes.push([`${kind} in the address, no file`, { ...base, query: k }, noCodeNoFile]);
  }
  for (const [kind, t] of Object.entries(UNREADABLE_JSON)) {
    shapes.push([`${kind} in a JSON body, a file`, { ...base, body: J({ t }), file: file() }, noCodeWithFile]);
    shapes.push([`${kind} in a JSON body, no file`, { ...base, body: J({ t }) }, noCodeNoFile]);
  }
  shapes.push(['a form field named t[x] next to a file', { ...base, bodyObj: fieldObject(), file: file() }, noCodeWithFile]);
  for (const [kind, opts, like] of shapes) {
    const name = `the portal upload — ${kind}`;
    const got = await go(portalRouter, 'post', path, opts);
    assertSameAs(got, like, name, 'the same upload with no code');
    assertNothingBehind(got.seen, name);
    assert.equal(got.out.uploadBytesHeld, 0, `${name}: the upload's place is given back, as for any refused upload`);
  }
  // the address is read first: an unreadable form field beside a right code in the address changes nothing
  const right = await go(portalRouter, 'post', path, { ...base, query: `t=${CODE}`, file: file() });
  const rightAndField = await go(portalRouter, 'post', path, { ...base, query: `t=${CODE}`, bodyObj: fieldObject(), file: file() });
  assertSameAs(rightAndField, right, 'the portal upload — the right code in the address and a form field named t[x]', 'the same upload without that field');
  // a code sent only as a form field is no longer read (2026-12-28: the check runs before the form is read, so a
  // stranger never holds an upload's place) — it is refused exactly like no code, with or without an unreadable ?t=
  const fieldCode = await go(portalRouter, 'post', path, { ...base, body: J({ t: CODE }), file: file() });
  assertSameAs(fieldCode, noCodeWithFile, 'the portal upload — the right code only as a form field', 'the same upload with no code');
  assertNothingBehind(fieldCode.seen, 'the portal upload — the right code only as a form field');
  const oddAndFieldCode = await go(portalRouter, 'post', path, { ...base, query: 't[toString]=1', body: J({ t: CODE }), file: file() });
  assertSameAs(oddAndFieldCode, fieldCode, 'the portal upload — ?t[toString]=1 with the right code as a form field', 'the same upload with only the form field');
  assert.ok(right.seen.reached.some((r) => r.name === 'getCaseDocuments'), 'the right code in the address passes the check, as before');
});

/* ── ordinary requests: exactly as before ── */

test('ordinary links: the right code reaches each route\'s work; a wrong code and no code get today\'s refusal, word for word', async () => {
  // the page of a one-form case reads the family list, finds members, and reads how far each has got
  const expectWork = { '/:caseRef': ['loadMembers', 'getMemberStatuses'], '/:caseRef/data': ['loadFormData'], '/:caseRef/flags': ['loadFlags'], '/:caseRef/members': ['loadMembers', 'getMemberStatuses'] };
  for (const r of CODE_ROUTES) {
    const one = (query) => go(qRouter, 'get', r.path, { query }, { flags: FLAGS });
    // the right code — also with spaces round it (the route has always trimmed it)
    for (const [kind, query] of [['the right code', `t=${CODE}`], ['the right code with spaces round it', `t=%20${CODE}%20`]]) {
      const name = `${r.name} — ${kind}`;
      const ok = await one(query);
      assertAnswered(ok.out, name);
      assert.equal(ok.out.status, 200, name);
      assert.equal(ok.seen.monday.length, 1, `${name}: one read of the case row for the code check`);
      assert.ok(ok.seen.monday[0].vars.val === REF && !ok.seen.monday[0].write, `${name}: the read is of this case`);
      same(ok.seen.reached.map((x) => x.name), expectWork[r.path], `${name}: the route's work runs`);
      assertNoCodeLogged(ok.lines, name);
      if (r.path === '/:caseRef') { assert.equal(ok.out.type, 'html', name); assert.ok(String(ok.out.body).includes('<form') || String(ok.out.body).includes('<input'), `${name}: the questionnaire page`); }
      if (r.path === '/:caseRef/data') { same(ok.out.body, { fields: [{ section: 'Personal Details', label: 'Family Name', key: 'family_name', value: 'Person' }] }, name); same(ok.seen.reached[0].args, [{ clientName: 'Made Up Person', caseRef: REF, formKey: 'primary', refuseUnknownFormFile: true }], `${name}: the saved answers of the primary form are asked for`); }
      if (r.path === '/:caseRef/flags') same(ok.out.body, { flags: { family_name: { comment: 'Please check the spelling.' } } }, `${name}: the note, without the officer's address`);
      if (r.path === '/:caseRef/members') { assert.equal(ok.out.body.members.length, 3, name); same(ok.out.body.allowedMemberTypes, [], name); }
    }
    // a wrong code, and none
    for (const [kind, query, sentence, reads] of [
      ['a wrong code', `t=${WRONG}`, BAD_CODE, 1],
      ['the right code, one character short', `t=${CODE.slice(0, -1)}`, BAD_CODE, 1],
      ['the right code in capitals', `t=${CODE.toUpperCase()}`, BAD_CODE, 1],
      ['no code', '', NO_CODE, 0],
      ['an empty code (?t=)', 't=', NO_CODE, 0],
      ['a code of spaces', 't=%20%20', NO_CODE, 0],
    ]) {
      const name = `${r.name} — ${kind}`;
      const no = await one(query);
      assertAnswered(no.out, name);
      assert.equal(no.out.status, 403, name);
      same(no.out.body, r.page ? svc.buildErrorPage(sentence) : { error: sentence }, `${name}: today's refusal`);
      assert.equal(no.seen.monday.length, reads, `${name}: ${reads ? 'one read of the case row' : 'Monday is not asked'}`);
      same(no.seen.reached.map((x) => x.name), [], `${name}: nothing behind the check runs`);
      assertNoCodeLogged(no.lines, name);
    }
  }
});

test('ordinary page links: f= and form= choose the page as before (old f=1 / f=2 links, spaces trimmed, an unknown value)', async () => {
  const page = async (query) => {
    const { out } = await go(qRouter, 'get', '/:caseRef', { query }, { caseType: 'OINP' });
    assertAnswered(out, safe(query));
    assert.equal(out.status, 200, safe(query));
    return out.body;
  };
  await page(`t=${CODE}`);
  const t = `t=${CODE}`;
  const pages = {};
  for (const k of ['', 'f=primary', 'f=spouse', 'f=child-1', 'f=1', 'f=2', 'f=child-9', 'form=primary', 'form=additional', 'form=zzz', 'f=primary&form=additional', 'f=spouse&form=additional', 'f=%20spouse%20', 'form=%20additional%20', 'f=', 'form=']) pages[k] = await page([t, k].filter(Boolean).join('&'));
  const eq = (a, b, words) => assert.ok(pages[a] === pages[b], words);
  const ne = (a, b, words) => assert.ok(pages[a] !== pages[b], words);
  eq('f=1', 'f=primary', 'an old f=1 link is the principal\'s first form');
  eq('f=2', 'f=primary&form=additional', 'an old f=2 link is the principal\'s second form');
  eq('f=%20spouse%20', 'f=spouse', 'spaces round f are trimmed');
  eq('form=%20additional%20', 'form=additional', 'spaces round form are trimmed');
  eq('f=', '', 'an empty f is no f');
  eq('form=', '', 'an empty form is no form');
  eq('form=primary', '', 'form=primary is the first form, as with no form');
  eq('form=zzz', '', 'an unknown form is the first form');
  ne('f=spouse', 'f=primary', 'each member has a page of their own');
  ne('f=child-1', 'f=spouse', 'each member has a page of their own');
  ne('f=spouse&form=additional', 'f=spouse', 'the second form is a different page');
  ne('form=additional', '', 'the second form is a different page');
  ne('f=child-9', '', 'an unknown member key is still served as a member page, as before');
});

test('ordinary formKey values in the address: text, a value sent twice and ?formKey[x]=1 give the same key as before on /data, /flags and /export-pdf', async () => {
  // [the address, the key the route has always made of it]
  const keys = [['formKey=spouse', 'spouse'], ['formKey=', 'primary'], ['', 'primary'], ['formKey=a&formKey=b', 'ab'], ['formKey[x]=1', 'objectObject'], ['formKey=%21%21%21', ''], ['formKey[]=', ''], ['formKey=sp%20ouse%2F..', 'spouse']];
  for (const [k, key] of keys) {
    for (const [route, fn] of [['/:caseRef/data', 'loadFormData'], ['/:caseRef/flags', 'loadFlags']]) {
      const got = await go(qRouter, 'get', route, { query: [`t=${CODE}`, k].filter(Boolean).join('&') });
      assertAnswered(got.out, `${route} ?${k}`);
      assert.equal(got.out.status, 200, `${route} ?${k}`);
      same(got.seen.reached.find((r) => r.name === fn).args[0].formKey, key, `${route} ?${k}: the key as before`);
    }
  }
  // export-pdf: no formKey = the whole case; an empty one or one with nothing usable = "Unknown form."; else that form
  for (const [k, key] of [['', null], ['formKey=spouse', 'spouse'], ['formKey=a&formKey=b', 'ab'], ['formKey[x]=1', 'objectObject'], ['formKey=sp%20ouse', 'spouse']]) {
    const got = await go(qRouter, 'get', '/:caseRef/export-pdf', { headers: TEAM_KEY, query: k });
    assertAnswered(got.out, `export-pdf ?${k}`);
    assert.equal(got.out.status, 200, `export-pdf ?${k}`);
    assert.ok(String(got.out.body).includes('Nothing to export yet'), `export-pdf ?${k}: today's notice (the stand-in has nothing on file)`);
    same(got.seen.reached.find((r) => r.name === 'exportCasePdf').args[0].formKey, key, `export-pdf ?${k}: the key as before`);
  }
  for (const k of ['formKey=', 'formKey=%20%20', 'formKey=%21%21%21', 'formKey[]=']) {
    const got = await go(qRouter, 'get', '/:caseRef/export-pdf', { headers: TEAM_KEY, query: k });
    assert.equal(got.out.status, 400, `export-pdf ?${k}`);
    same(got.out.body, svc.buildErrorPage(UNKNOWN_FORM), `export-pdf ?${k}: today's "Unknown form." page`);
    assertNothingBehind(got.seen, `export-pdf ?${k}`);
  }
});

test('a formKey in a POST body that cannot be made text is answered as before — and nothing is written under an empty key', async () => {
  const fields = [{ key: 'family_name', label: 'Family Name', value: 'Person' }];
  for (const [route, body] of [
    ['/:caseRef/save', { token: CODE, formKey: { toString: 1 }, fields, completionPct: 40 }],
    ['/:caseRef/submit', { token: CODE, formKey: { toString: 1 }, fields, completionPct: 100 }],
    ['/:caseRef/submit-all', { token: CODE, members: [{ formKey: { toString: 1 }, fields, completionPct: 100, total: 2, filled: 2 }] }],
    ['/:caseRef/reply-flag', { token: CODE, formKey: { toString: 1 }, fieldKey: 'family_name', reply: 'Fixed.' }],
  ]) {
    const got = await go(qRouter, 'post', route, { body: J(body) }, { flags: FLAGS });
    assertAnswered(got.out, `POST /q${route.replace(':caseRef', '<case>')}`);
    assert.equal(got.out.status, 500, `${route}: the route's own 500, as before`);
    const names = got.seen.reached.map((r) => r.name);
    for (const write of ['saveFormData', 'saveFlags', 'markSubmitted', 'markAllSubmitted']) assert.ok(!names.includes(write), `${route}: nothing is written (${write})`);
  }
});

test('10. ordinary submissions of one form: a number, text and a list as completionPct are judged as before', async () => {
  const fields = [{ key: 'family_name', label: 'Family Name', value: 'Person' }];
  const one = (completionPct, token = CODE) => go(qRouter, 'post', '/:caseRef/submit', { body: J({ token, formKey: 'primary', fields, completionPct }) });
  for (const [kind, pct] of [['100', 100], ['exactly the limit', svc.SUBMIT_THRESHOLD_PCT], ['"90" as text', '90'], ['[90] in a list of one', [90]]]) {
    const ok = await one(pct);
    assertAnswered(ok.out, kind);
    assert.equal(ok.out.status, 200, `completionPct ${kind}`);
    same(ok.seen.reached.map((r) => r.name), ['saveFormData', 'markSubmitted'], `completionPct ${kind}: saved, then submitted`);
  }
  for (const [kind, pct, received] of [['79', 79, 79], ['0', 0, 0], ['"abc"', 'abc', 0], ['a list of two', [1, 2], 0], ['a plain object', { a: 1 }, 0], ['null', null, 0], ['none', undefined, 0]]) {
    const no = await one(pct);
    assert.equal(no.out.status, 400, `completionPct ${kind}`);
    same(no.out.body, { error: tooLowOne(received), threshold: svc.SUBMIT_THRESHOLD_PCT, received }, `completionPct ${kind}: today's sentence`);
    assertNothingBehind(no.seen, `completionPct ${kind}`);
  }
  const wrong = await one(100, WRONG);
  assert.equal(wrong.out.status, 403); same(wrong.out.body, { error: BAD_CODE }, 'a wrong code: today\'s refusal');
});

test('5. ordinary replies to a flag: text is saved trimmed; an empty one is refused; a wrong code is refused — as before', async () => {
  const flags = { family_name: { comment: 'Please check the spelling.' } };
  const one = async (bodyObj) => {
    const r = await go(qRouter, 'post', '/:caseRef/reply-flag', { body: J(bodyObj) }, { flags });
    assertAnswered(r.out, safe(bodyObj));
    return r;
  };
  for (const [kind, reply, saved] of [['an ordinary reply', 'Fixed, thank you.', 'Fixed, thank you.'], ['a reply with spaces round it', '   Fixed, thank you.  ', 'Fixed, thank you.'], ['a very long reply', 'Long answer. '.repeat(500), 'Long answer. '.repeat(500).trim()]]) {
    const ok = await one({ token: CODE, formKey: 'primary', fieldKey: 'family_name', reply });
    assert.equal(ok.out.status, 200, kind);
    same(ok.out.body, { ok: true }, kind);
    same(ok.seen.reached.map((x) => x.name), ['loadFlags', 'saveFlags'], `${kind}: the flags are read, then saved`);
    assert.ok(ok.seen.reached[1].args[0].flags.family_name.clientReply === saved, `${kind}: the reply is saved without the spaces round it`);
    same(ok.lines, [`log: [/q/reply-flag] Client replied to flag family_name for ${REF}/primary`], kind);
  }
  for (const [kind, reply] of [['an empty reply', ''], ['a reply of spaces only', '    '], ['no reply', undefined], ['a null reply', null], ['a reply of 0', 0], ['a reply of false', false]]) {
    for (const token of [CODE, WRONG, undefined]) {
      const no = await one({ token, formKey: 'primary', fieldKey: 'family_name', reply });
      assert.equal(no.out.status, 400, kind);
      same(no.out.body, { error: EMPTY_REPLY }, kind);
      assertNothingBehind(no.seen, kind);
    }
  }
  const noField = await one({ token: CODE, formKey: 'primary', reply: 'Fixed.' });
  assert.equal(noField.out.status, 400); same(noField.out.body, { error: NO_FIELD }, 'no field named'); assertNothingBehind(noField.seen, 'no field named');
  // the reply is judged before the field: an empty reply with no field named gets the reply's refusal
  const neither = await one({ token: CODE, formKey: 'primary', reply: '' });
  assert.equal(neither.out.status, 400); same(neither.out.body, { error: EMPTY_REPLY }, 'an empty reply and no field named'); assertNothingBehind(neither.seen, 'an empty reply and no field named');
  const unknown = await one({ token: CODE, formKey: 'primary', fieldKey: 'no_such_field', reply: 'Fixed.' });
  assert.equal(unknown.out.status, 404); same(unknown.out.body, { error: 'Flag not found for this field.' }, 'a field with no flag');
  for (const [kind, token, sentence] of [['a wrong code', WRONG, BAD_CODE], ['no code', undefined, NO_CODE]]) {
    const no = await one({ token, formKey: 'primary', fieldKey: 'family_name', reply: 'Fixed.' });
    assert.equal(no.out.status, 403, kind);
    same(no.out.body, { error: sentence }, kind);
    same(no.seen.reached.map((x) => x.name), [], `${kind}: nothing is read or saved`);
    assertNoCodeLogged(no.lines, kind);
  }
});

test('6. ordinary submissions: real members are saved and submitted; an empty list, too little filled in and a wrong code are refused — as before', async () => {
  const member = (formKey, extra = {}) => ({ formKey, fields: [{ key: 'family_name', label: 'Family Name', value: 'Person' }], completionPct: 100, total: 2, filled: 2, ...extra });
  const one = async (bodyObj) => {
    const r = await go(qRouter, 'post', '/:caseRef/submit-all', { body: J(bodyObj) }, { caseType: 'OINP' });
    assertAnswered(r.out, safe(bodyObj));
    return r;
  };
  for (const [kind, members] of [
    ['one member', [member('primary')]],
    ['several members', [member('primary'), member('spouse'), member('child-1', { completionPct: 90, total: 10, filled: 9 })]],
    ['sub totals of 0, percentages sent', [member('primary', { total: 0, filled: 0, completionPct: 90 }), member('spouse', { total: 0, filled: 0, completionPct: 85 })]],
    ['counts sent as text', [member('primary', { total: '10', filled: '9' })]],
    ['exactly at the limit', [member('primary', { total: 10, filled: 8, completionPct: 80 })]],
  ]) {
    const ok = await one({ token: CODE, members });
    assert.equal(ok.out.status, 200, kind);
    same(ok.out.body, { ok: true }, kind);
    const names = ok.seen.reached.map((x) => x.name);
    assert.equal(names.filter((n) => n === 'saveFormData').length, members.length, `${kind}: every member is saved`);
    assert.equal(names.filter((n) => n === 'markAllSubmitted').length, 1, `${kind}: submitted once`);
    assert.equal(names[names.length - 1], 'markAllSubmitted', `${kind}: submitted after the saves`);
    same(ok.seen.reached[names.length - 1].args[0].memberSubmissions, members, `${kind}: the members are handed on as they were sent`);
  }
  for (const [kind, members] of [['an empty list', []], ['no members at all', undefined], ['members as text', 'primary'], ['members as an object', { formKey: 'primary' }], ['members null', null]]) {
    for (const token of [CODE, WRONG, undefined]) {
      const no = await one({ token, members });
      assert.equal(no.out.status, 400, kind);
      same(no.out.body, { error: BAD_MEMBERS }, kind);
      assertNothingBehind(no.seen, kind);
    }
  }
  // too little filled in — and the members this route has always counted as "nothing filled in" stay so
  for (const [kind, members, pct] of [
    ['counts below the limit', [member('primary', { total: 10, filled: 3 })], 30],
    ['one below the limit', [member('primary', { total: 100, filled: 79 })], 79],
    ['no counts, a low percentage', [{ formKey: 'primary', fields: [], completionPct: 10 }], 10],
    ['no counts and no percentage', [{ formKey: 'primary', fields: [] }], 0],
    ['a member that is a number', [5], 0],
    ['a member that is text', ['x'], 0],
    ['a member that is true', [true], 0],
    ['a member that is an empty object', [{}], 0],
    ['counts that are an object and a list', [{ formKey: 'primary', fields: [], total: {}, filled: [] }], 0],
  ]) {
    const no = await one({ token: CODE, members });
    assert.equal(no.out.status, 400, kind);
    same(no.out.body, { error: tooLow(pct), threshold: svc.SUBMIT_THRESHOLD_PCT, received: pct }, `${kind}: today's "at least ${svc.SUBMIT_THRESHOLD_PCT}%" answer`);
    assertNothingBehind(no.seen, kind);
  }
  for (const [kind, token, sentence, reads] of [['a wrong code', WRONG, BAD_CODE, 1], ['no code', undefined, NO_CODE, 0]]) {
    const no = await one({ token, members: [member('primary')] });
    assert.equal(no.out.status, 403, kind);
    same(no.out.body, { error: sentence }, kind);
    assert.equal(no.seen.monday.length, reads, kind);
    same(no.seen.reached.map((x) => x.name), [], `${kind}: nothing is saved`);
    assertNoCodeLogged(no.lines, kind);
  }
});

test('7. ordinary replies to a document note: text is posted trimmed; a row id as text, a number or a list of one posts as before; an empty or too long reply and a wrong code are refused', async () => {
  const one = async (query, bodyObj) => {
    const r = await go(docRouter, 'post', '/:caseRef/reply-note', { query, body: J(bodyObj) });
    assertAnswered(r.out, safe(bodyObj));
    return r;
  };
  for (const [kind, reply, posted] of [['an ordinary reply', 'Here it is.', 'Here it is.'], ['a reply with spaces round it', '   Here it is.  ', 'Here it is.'], ['a reply exactly 5000 long', 'x'.repeat(5000), 'x'.repeat(5000)]]) {
    const ok = await one(`t=${CODE}`, { itemId: ITEM, reply });
    assert.equal(ok.out.status, 200, kind);
    same(ok.out.body, { success: true }, kind);
    const writes = ok.seen.monday.filter((c) => c.write);
    assert.equal(writes.length, 1, `${kind}: one note posted`);
    assert.ok(writes[0].vars.itemId === ITEM && writes[0].vars.body.includes(`"${posted}"`), `${kind}: on the document row, with the reply without the spaces round it`);
    same(ok.lines, [`log: [DocForm] Client reply posted for item ${ITEM} on case ${REF}`], kind);
  }
  for (const [kind, itemId] of [['a number', Number(ITEM)], ['a list of one', [ITEM]]]) {
    const ok = await one(`t=${CODE}`, { itemId, reply: 'Here it is.' });
    assert.equal(ok.out.status, 200, `a row id sent as ${kind} posts, as before`);
    const writes = ok.seen.monday.filter((c) => c.write);
    assert.ok(writes.length === 1 && writes[0].vars.itemId === ITEM, `a row id sent as ${kind}: the note is posted on that row`);
  }
  for (const [kind, reply, sentence] of [['an empty reply', '', NEED_REPLY], ['a reply of spaces only', '    ', NEED_REPLY], ['no reply', undefined, NEED_REPLY], ['a null reply', null, NEED_REPLY], ['a reply of 0', 0, NEED_REPLY], ['a reply of false', false, NEED_REPLY], ['a reply 5001 long', 'x'.repeat(5001), 'Reply must be under 5000 characters.']]) {
    const no = await one(`t=${CODE}`, { itemId: ITEM, reply });
    assert.equal(no.out.status, 400, kind);
    same(no.out.body, { success: false, error: sentence }, kind);
    assert.ok(no.seen.monday.every((c) => !c.write), `${kind}: nothing is posted`);
  }
  for (const [kind, itemId] of [['letters', 'abc'], ['none', undefined], ['empty', ''], ['a plain object', { a: 1 }], ['a list of two', [ITEM, ITEM]]]) {
    const bad = await one(`t=${CODE}`, { itemId, reply: 'Here it is.' });
    assert.equal(bad.out.status, 400, `row id: ${kind}`); same(bad.out.body, { success: false, error: BAD_ITEM }, `row id: ${kind}`);
  }
  // the link check in front: a wrong code and no code never reach the route
  for (const [kind, query, status, sentence] of [['a wrong code', `t=${WRONG}`, 403, GATE_BAD_CODE], ['no code', '', 401, GATE_NO_CODE]]) {
    for (const reply of ['Here it is.', 5]) {
      const no = await one(query, { itemId: ITEM, reply });
      assert.equal(no.out.status, status, kind);
      same(no.out.body, { success: false, error: sentence }, kind);
      assert.ok(no.seen.monday.every((c) => !c.write), `${kind}: nothing is posted`);
      assertNoCodeLogged(no.lines, kind);
    }
  }
});

test('13–14. ordinary links behind the link check and on the portal: the first of a doubled code is used, a plain object is a wrong code — as before', async () => {
  // the documents page's POSTs
  const post = (query, body = {}) => go(docRouter, 'post', '/:caseRef/complete', { query, body: J(body) });
  for (const [kind, query, body, status] of [
    ['the right code', `t=${CODE}`, {}, 200], ['the right code twice', `t=${CODE}&t=${CODE}`, {}, 200], ['the right code, then a wrong one', `t=${CODE}&t=${WRONG}`, {}, 200],
    ['a wrong code, then the right one', `t=${WRONG}&t=${CODE}`, {}, 403], ['the right code in the body', '', { t: CODE }, 200], ['the right code in a list in the body', '', { t: [CODE, 'x'] }, 200],
    ['a wrong code', `t=${WRONG}`, {}, 403], ['?t[x]=1 (a plain object)', 't[x]=1', {}, 403], ['a number in the body', '', { t: 5 }, 403], ['no code', '', {}, 401], ['an empty code', 't=', {}, 401],
  ]) {
    const r = await post(query, body);
    assertAnswered(r.out, `complete — ${kind}`);
    assert.equal(r.out.status, status, `complete — ${kind}`);
    if (status === 403) { same(r.out.body, { success: false, error: GATE_BAD_CODE }, `complete — ${kind}`); assert.equal(r.seen.monday.length, 1, `complete — ${kind}: the code is checked against the case row`); }
    if (status === 401) { same(r.out.body, { success: false, error: GATE_NO_CODE }, `complete — ${kind}`); assert.equal(r.seen.monday.length, 0, `complete — ${kind}: Monday is not asked`); }
  }
  // the portal page: the first of a doubled code, trimmed
  const portal = (query) => go(portalRouter, 'get', '/:caseRef', { query });
  for (const [kind, query, status] of [['the right code', `t=${CODE}`, 200], ['the right code twice', `t=${CODE}&t=${CODE}`, 200], ['the right code with spaces round it', `t=%20${CODE}%20`, 200], ['a wrong code, then the right one', `t=${WRONG}&t=${CODE}`, 403], ['?t[x]=1 (a plain object)', 't[x]=1', 403], ['no code', '', 403]]) {
    const r = await portal(query);
    assertAnswered(r.out, `the portal — ${kind}`);
    assert.equal(r.out.status, status, `the portal — ${kind}`);
    if (status === 200) same(r.out.body, '<html>made-up portal page (client)</html>', `the portal — ${kind}: the client's portal`);
  }
  const plainObject = await portal('t[x]=1');
  same(plainObject.lines, [`error: [/client] Error for ${REF}: ${BAD_CODE}`], 'the portal — ?t[x]=1 is still a wrong code (checked against the case row), as before');
  assert.equal(plainObject.seen.monday.length, 1, 'the portal — ?t[x]=1: one read of the case row, as before');
  // ?staff=1 without a sign-in goes to the Monday sign-in, also when sent twice
  for (const [route, router] of [...GATE_PAGES.map((g) => [g[0], g[1]]), ['GET /client/:caseRef', portalRouter]]) {
    for (const query of ['staff=1', 'staff=1&staff=1']) {
      const r = await go(router, 'get', '/:caseRef', { query });
      assertAnswered(r.out, `${route} ?${query}`);
      assert.ok(/^\/q\/auth\/monday\?returnTo=/.test(String(r.out.redirect && r.out.redirect[0])), `${route} ?${query}: on to the staff sign-in, as before`);
    }
  }
});

/* ── the source: nothing of the request is read as text in front of a route's try ── */

test('the source: in front of each route\'s try, the code, f and form pass through oneText(), the reply is checked to be text, the members are read only inside a try — and the readers cannot throw', () => {
  const Q = fs.readFileSync(require.resolve('../src/routes/htmlQuestionnaireForm.js'), 'utf8');
  const D = fs.readFileSync(require.resolve('../src/routes/documentUploadForm.js'), 'utf8');
  /** A route's text from its first line up to its own try (a line that is "  try {" and nothing else). */
  const beforeTry = (src, head) => {
    const i = src.indexOf(head);
    assert.ok(i >= 0, `${head} is where it was`);
    const end = src.indexOf('\n});', i);
    const t = src.indexOf('\n  try {\n', i);
    assert.ok(t > i && t < end, `${head} has a try of its own`);
    return src.slice(i, t);
  };

  // oneText: the first of a list, text as it is, anything else ''
  assert.match(Q, /function oneText\(v\) \{\n  const first = Array\.isArray\(v\) \? v\[0\] : v;\n  return typeof first === 'string' \? first : '';\n\}/);
  // safeText: String() inside a try
  assert.match(Q, /function safeText\(raw\) \{\n  try \{ return String\(raw \|\| ''\); \} catch \(_\) \{ return ''; \}\n\}/);

  // 1–4: the code, f and form are read through oneText — and no query value has a text method called on it directly
  const heads = ["router.get('/:caseRef/flags'", "router.get('/:caseRef/data'", "router.get('/:caseRef/members'", "router.get('/:caseRef', async"];
  for (const head of heads) {
    const part = beforeTry(Q, head);
    assert.match(part, /const token\s+= oneText\(req\.query\.t\)\.trim\(\);/, `${head}: the code is read through oneText`);
    const rest = part.replace(/oneText\(req\.query\.\w+\)/g, 'TEXT');
    assert.doesNotMatch(rest, /req\.query\.\w+\s*(\|\|[^)\n]*)?\)?\s*\.\s*[A-Za-z]+\s*\(/, `${head}: no text method on a raw query value in front of the try`);
  }
  const pagePart = beforeTry(Q, "router.get('/:caseRef', async");
  assert.match(pagePart, /const fParam\s+= oneText\(req\.query\.f\)\.trim\(\);/);
  assert.match(pagePart, /const formParam\s+= oneText\(req\.query\.form\)\.trim\(\);/);
  // …and nowhere else in the file is t, f or form read raw
  const raw = (Q.match(/req\.query\.(t|f|form)\b/g) || []).length;
  const wrapped = (Q.match(/oneText\(req\.query\.(t|f|form)\)/g) || []).length;
  assert.ok(wrapped >= 6, 'at least six reads: the code on four routes, f and form on the page');
  assert.equal(raw, wrapped, 'every read of ?t=, ?f= and ?form= goes through oneText');

  // 2, 3, 8, 9: a formKey from the address is made text safely before it is cleaned, in front of the try
  for (const head of ["router.get('/:caseRef/flags'", "router.get('/:caseRef/data'", "router.get('/:caseRef/review'"]) {
    const part = beforeTry(Q, head);
    assert.match(part, /const formKey = sanitiseFormKey\(safeText\(req\.query\.formKey \|\| 'primary'\)\);/, `${head}: the formKey is made text safely`);
  }
  const exportPart = beforeTry(Q, "router.get('/:caseRef/export-pdf'");
  assert.doesNotMatch(exportPart, /String\(rawKey\)/, 'export-pdf: the formKey is not made text blind');
  assert.match(exportPart, /safeText\(rawKey\)/, 'export-pdf: the formKey is made text safely');

  // 10: the percentage is made a number inside a try
  const submitPart = beforeTry(Q, "router.post('/:caseRef/submit'");
  assert.doesNotMatch(submitPart.replace(/try \{ pct = Number\(completionPct\) \|\| 0; \} catch/, ''), /Number\(completionPct\)/, 'submit: the percentage is made a number only inside a try');

  // 5 and 7: the reply is checked to be text before anything is called on it
  for (const [src, head, words] of [[Q, "router.post('/:caseRef/reply-flag'", EMPTY_REPLY], [D, "router.post('/:caseRef/reply-note'", NEED_REPLY]]) {
    const part = beforeTry(src, head);
    const check = part.indexOf("if (typeof reply !== 'string' || !reply.trim()) {");
    assert.ok(check > 0, `${head}: the reply is checked to be text`);
    assert.ok(part.slice(check).includes(words), `${head}: and refused with the route's own words`);
    const firstUse = part.search(/\breply\s*\.\s*[A-Za-z]+/);
    assert.ok(firstUse > check, `${head}: nothing is called on the reply before that check`);
    assert.doesNotMatch(part, /if \(!reply \|\| !reply\.trim\(\)\)/, `${head}: the old check (which threw on a number) is gone`);
  }

  // 6: the members are read by one function, called once, inside a try that answers the route's own words
  const part = beforeTry(Q, "router.post('/:caseRef/submit-all'");
  const fnAt = part.indexOf('const sumCompletion = () => {');
  const fnEnd = part.indexOf('\n  };', fnAt);
  assert.ok(fnAt > 0 && fnEnd > fnAt, 'the completion sum is a function of its own');
  const outside = part.slice(0, fnAt) + part.slice(fnEnd);
  assert.doesNotMatch(outside, /memberSubmissions\s*\.\s*(reduce|map|forEach|filter|find|every|flatMap)\s*\(/, 'no member is read outside that function in front of the try');
  assert.doesNotMatch(outside, /\bsub\s*\.\s*\w+|\bs\s*\.\s*(total|filled|completionPct)/, 'no member is read outside that function in front of the try');
  assert.equal((part.match(/sumCompletion\(\)/g) || []).length, 1, 'the sum is called once');
  assert.match(part, /try \{ aggregatePct = sumCompletion\(\); \} catch \(_\) \{\n    return res\.status\(400\)\.json\(\{ error: 'members must be a non-empty array of \{ formKey, fields, completionPct \}' \}\);\n  \}/, 'and a throw there answers the route\'s own "members must be…" (400)');
  assert.equal(part.split(`error: '${BAD_MEMBERS}'`).length - 1, 2, 'the same sentence as the first check, letter for letter');
});
