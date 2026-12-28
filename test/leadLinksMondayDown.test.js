'use strict';
/**
 * Lead links when Monday is down.
 *
 * The six lead-link routes in src/routes/phase2.js (the booking page and its POST, the pre-consult form and its
 * POST, the retainer PDF, the consultation-agreement PDF) check the code in the link by reading the Lead Board.
 * That read used to sit BEFORE the route's try: when Monday failed, the async handler threw, Express 4 answered
 * nothing, and the client's browser waited with no page at all. With the check inside the try the client gets
 * the route's own error page — the one these routes already send for any other failure.
 *
 * What must stay exactly as it was: a wrong or missing code is refused with the same 403 and the same words,
 * and a right code runs the same code as before.
 *
 * Offline, made-up ids and codes only (no real lead, no real code). No handler is given longer than
 * ANSWER_WITHIN_MS to answer, so on the code before the fix these tests FAIL by that limit
 * ("no answer within 300 ms") — they never hang the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const axios = require('axios');

const phase2           = require('../src/routes/phase2');
const mondayApi        = require('../src/services/mondayApi');
const leadService      = require('../src/services/leadService');
const consultation     = require('../src/services/consultationService');
const retainer2        = require('../src/services/retainerService2');
const consultAgreement = require('../src/services/consultAgreementService');
const { BRAND }        = require('../src/branding');
const F                = require('./helpers/mondayFake');

// The real timers, taken before any test swaps global.setTimeout (the retry test skips the caller's waits).
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;

const ANSWER_WITHIN_MS = 300;
const LEAD = '700000001';                                   // made up
const CODE = 'LEAD-0123456789abcdef0123456789abcdef';       // made up, in the shape generateToken() makes
const WRONG = 'LEAD-ffffffffffffffffffffffffffffffff';      // made up

/** The page buildErrorHtml() sends, byte for byte (phase2.js:148). One place to change if the words change. */
const ERROR_PAGE = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Error</title></head>
  <body style="font-family:-apple-system,sans-serif;padding:48px;color:${BRAND.textOnLight};">
  <h1>Something went wrong</h1><p>Please try again, or email us at info@tdotimm.com.</p></body></html>`;

/** The six routes: what a wrong code is told (unchanged by the fix) and the line the route's catch logs. */
const ROUTES = [
  { name: 'GET /book/:leadId',              path: '/book/:leadId',              method: 'get',  refused: 'Invalid or expired link.', tag: '[Book] GET failed:' },
  { name: 'POST /book/:leadId',             path: '/book/:leadId',              method: 'post', refused: 'Invalid token',            tag: '[Book] POST failed:' },
  { name: 'GET /consult/:leadId',           path: '/consult/:leadId',           method: 'get',  refused: 'Invalid or expired link.', tag: '[Consult] GET failed:' },
  { name: 'POST /consult/:leadId',          path: '/consult/:leadId',           method: 'post', refused: 'Invalid token',            tag: '[Consult] POST failed:' },
  { name: 'GET /retainer/:leadId',          path: '/retainer/:leadId',          method: 'get',  refused: 'Invalid or expired link.', tag: '[Retainer] GET failed:' },
  { name: 'GET /consult-agreement/:leadId', path: '/consult-agreement/:leadId', method: 'get',  refused: 'Invalid or expired link.', tag: '[ConsultAgreement] GET failed:' },
];
const route = (name) => ROUTES.find((r) => r.name === name);

const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };

/** console.log / warn / error are captured (and kept off the test output) until restore(). */
function quiet() {
  const o = { log: console.log, warn: console.warn, error: console.error };
  const lines = { log: [], warn: [], error: [] };
  for (const k of Object.keys(o)) console[k] = (...a) => lines[k].push(a.map(String).join(' '));
  return { lines, restore: () => Object.assign(console, o) };
}

/**
 * Call one route's own handler with a made-up request. Resolves with what the route answered — or, when nothing
 * was answered within ANSWER_WITHIN_MS, with answered:false (and the error the handler threw, if it threw).
 * A token of null means the link carries no ?t= at all.
 */
function call(r, { leadId = LEAD, token = CODE, body = {} } = {}) {
  const layer = phase2.stack.find((l) => l.route && l.route.path === r.path && l.route.methods[r.method]);
  assert.ok(layer, `${r.name} is a route of phase2.js`);
  const handle = layer.route.stack[layer.route.stack.length - 1].handle;   // the async handler (after any body parser)
  return new Promise((resolve) => {
    const out = { answered: false, status: 200, type: '', headers: {}, body: undefined, redirect: undefined, threw: undefined, nexted: undefined };
    const timer = realSetTimeout(() => resolve(out), ANSWER_WITHIN_MS);
    const done = () => { if (out.answered) return; out.answered = true; realClearTimeout(timer); resolve(out); };
    const res = {
      status(c) { out.status = c; return res; },
      type(t) { out.type = t; return res; },
      set(k, v) { out.headers[k] = v; return res; },
      setHeader(k, v) { out.headers[k] = v; return res; },
      send(b) { out.body = b; done(); return res; },
      redirect(...a) { out.redirect = a; done(); return res; },
    };
    const req = { params: { leadId }, query: token === null ? {} : { t: token }, body, headers: {}, get: () => '' };
    Promise.resolve()
      .then(() => handle(req, res, (e) => { out.nexted = e || true; }))
      .catch((e) => { out.threw = e; });
  });
}

function assertAnswered(out, name) {
  assert.ok(out.answered, `${name}: no answer within ${ANSWER_WITHIN_MS} ms`
    + (out.threw ? ` — the handler threw "${out.threw.message}" and answered nothing (the client's browser would wait with no page)` : ''));
  assert.equal(out.threw, undefined, `${name}: the handler never throws`);
  assert.equal(out.nexted, undefined, `${name}: nothing is handed to Express's error handler`);
}

/** No code — the right one, the wrong one, or anything in a code's shape — in ANY log line (log, warn or error). */
function assertNoCodeLogged(q, name) {
  const all = [...q.lines.log, ...q.lines.warn, ...q.lines.error].join('\n');
  assert.ok(!all.includes(CODE) && !all.includes(WRONG) && !/LEAD-[0-9a-f]{8}/i.test(all), `${name}: no code in any log line`);
}

/** Monday as the code check sees it: `read(vars)` answers (or throws for) the Lead Board read; the calls are counted. */
function monday(read) {
  const seen = { reads: [] };
  const restore = stub(mondayApi, 'query', async (gql, vars) => { seen.reads.push({ gql: String(gql), vars }); return read(vars || {}, String(gql)); });
  return { seen, restore };
}
const storedCode = (code) => () => ({ items: [{ column_values: [{ text: code }] }] });

/** The first thing each route's body does, stubbed and counted — to see whether the body was reached. */
function bodyWorld({ lead = { id: LEAD, bookingStatus: 'Cancelled' }, fail = null } = {}) {
  const reached = [];
  const hit = (name, value) => async (...a) => { reached.push({ name, args: a }); if (fail) throw fail; return typeof value === 'function' ? value(...a) : value; };
  const restore = [
    stub(leadService, 'getLead', hit('getLead', () => ({ ...lead }))),
    stub(leadService, 'updateLead', hit('updateLead')),
    stub(consultation, 'buildPreConsultFormHtml', hit('buildPreConsultFormHtml', (l) => `FORM for ${l.id}`)),
    stub(consultation, 'savePreConsultData', hit('savePreConsultData')),
    stub(retainer2, 'getRetainerDocument', hit('getRetainerDocument', () => Buffer.from('%PDF-made-up-retainer'))),
    stub(consultAgreement, 'getConsultAgreementDocument', hit('getConsultAgreementDocument', () => Buffer.from('%PDF-made-up-agreement'))),
  ];
  return { reached, restore: () => restore.reverse().forEach((x) => x()) };
}

/* ── 1. Monday down at the code check ── */

test('1. Monday down while the code is checked: each of the six routes ANSWERS its error page (500) — the request is never left open', async () => {
  const failures = {
    'HTTP 503 from Monday': () => F.httpError(503).throws(),
    'no answer (network)': () => F.netError('ECONNRESET').throws(),
    'timeout': () => F.netError('ECONNABORTED').throws(),
    'an error in Monday\'s answer': () => new Error('Internal server error'),
  };
  for (const [kind, make] of Object.entries(failures)) {
    for (const r of ROUTES) {
      const name = `${r.name} (${kind})`;
      const q = quiet();
      const m = monday(() => { throw make(); });
      const w = bodyWorld();
      let out;
      try { out = await call(r, { body: { slotDate: '2027-01-12', slotTime: '10:00', meetingType: 'Virtual' } }); }
      finally { w.restore(); m.restore(); q.restore(); }
      assertAnswered(out, name);
      assert.equal(out.status, 500, name);
      assert.equal(out.type, 'html', name);
      assert.equal(out.body, ERROR_PAGE, `${name}: the fixed page, byte for byte`);
      assert.equal(out.redirect, undefined, name);
      assert.equal(m.seen.reads.length, 1, `${name}: one read of the code`);
      assert.deepEqual(w.reached, [], `${name}: nothing behind the check runs`);
      const said = make().message;
      assert.deepEqual(q.lines.error, [`${r.tag} ${said}`], `${name}: one log line, the route's own, with the message only`);
      assert.ok(!String(out.body).includes(said) && !String(out.body).includes(CODE) && !String(out.body).includes(LEAD), `${name}: the page says nothing of the error, the code or the lead`);
      assertNoCodeLogged(q, name);
    }
  }
});

test('1b. the same through the REAL Monday caller: four sends, the three waits, then the page (waits skipped here)', async () => {
  const realPost = axios.post, realRandom = Math.random;
  for (const r of ROUTES) {
    const q = quiet();
    const w = bodyWorld();
    let sends = 0; const waits = [];
    axios.post = async () => { sends++; throw F.httpError(503).throws(); };
    Math.random = () => 0.25;
    // Only the Monday caller's own waits are counted and skipped; a timer set by anything else stays a real one.
    global.setTimeout = (f, ms, ...a) => {
      if (!/mondayApi\.js/.test(String(new Error().stack))) return realSetTimeout(f, ms, ...a);
      waits.push(ms); return setImmediate(f, ...a);
    };
    let out;
    try { out = await call(r, { body: {} }); }
    finally { axios.post = realPost; Math.random = realRandom; global.setTimeout = realSetTimeout; w.restore(); q.restore(); }
    assertAnswered(out, r.name);
    assert.equal(out.status, 500, r.name); assert.equal(out.body, ERROR_PAGE, r.name);
    assert.equal(sends, 4, `${r.name}: sent once and again three times`);
    assert.deepEqual(waits, [1125, 2125, 4125], `${r.name}: the caller's waits (1 s, 2 s, 4 s, each plus up to half a second) — 7 to 8.5 s in real time`);
    assert.deepEqual(w.reached, [], r.name);
    assert.deepEqual(q.lines.error, [`${r.tag} Request failed with status code 503`], r.name);
    assertNoCodeLogged(q, r.name);
  }
});

test('1c. a read that throws for any other reason (a lead id Monday refuses, an answer in an unexpected shape) gets the page too', async () => {
  // What Monday really answers for a made-up or malformed id is not known offline. If it is an ERROR, the client now
  // gets the page with 500 (before: no answer at all). If it is an empty list, the client gets the 403 (test 2).
  const cases = {
    'Monday refuses the id': { leadId: 'not-a-number', read: () => { throw new Error('made-up refusal of this id'); }, said: 'made-up refusal of this id' },
    'items is null': { leadId: LEAD, read: () => ({ items: null }), said: null },
    'no data at all': { leadId: LEAD, read: () => undefined, said: null },
  };
  for (const [kind, c] of Object.entries(cases)) {
    for (const r of ROUTES) {
      const name = `${r.name} (${kind})`;
      const q = quiet(); const m = monday(c.read); const w = bodyWorld();
      let out;
      try { out = await call(r, { leadId: c.leadId, body: {} }); } finally { w.restore(); m.restore(); q.restore(); }
      assertAnswered(out, name);
      assert.equal(out.status, 500, name); assert.equal(out.type, 'html', name); assert.equal(out.body, ERROR_PAGE, name);
      assert.deepEqual(w.reached, [], name);
      assert.equal(q.lines.error.length, 1, name);
      assert.ok(q.lines.error[0].startsWith(`${r.tag} `), name);
      if (c.said) assert.equal(q.lines.error[0], `${r.tag} ${c.said}`, name);
      assertNoCodeLogged(q, name);
    }
  }
});

/* ── 2. a wrong or missing code: the same refusal as before ── */

test('2. a wrong code, no code, a lead with no code, a lead that is not there: the same 403 and the same words as before; nothing behind the check runs', async () => {
  const cases = {
    'a wrong code':                 { token: WRONG,     read: storedCode(CODE), reads: 1 },
    // Near misses: the comparison is exact. A looser one (starts with, contains, capitals ignored, spaces forgiven,
    // a list accepted) would open every lead link to a guess — each of these must be refused like any wrong code.
    'the right code, one character changed':   { token: CODE.slice(0, -1) + (CODE.slice(-1) === '0' ? '1' : '0'), read: storedCode(CODE), reads: 1 },
    'only the first five of the right code':   { token: CODE.slice(0, 5),   read: storedCode(CODE), reads: 1 },
    'the right code, its last one missing':    { token: CODE.slice(0, -1),  read: storedCode(CODE), reads: 1 },
    'only the last one of the right code':     { token: CODE.slice(-1),     read: storedCode(CODE), reads: 1 },
    'the right code and one character more':   { token: `${CODE}0`,         read: storedCode(CODE), reads: 1 },
    'the right code in capitals':              { token: CODE.toUpperCase(), read: storedCode(CODE), reads: 1 },
    'the right code and a space':              { token: `${CODE} `,         read: storedCode(CODE), reads: 1 },
    'the right code twice (?t=…&t=…, a list)': { token: [CODE, CODE],       read: storedCode(CODE), reads: 1 },
    'the right code in a list of one (?t[]=)': { token: [CODE],             read: storedCode(CODE), reads: 1 },
    'no ?t= at all':                { token: null,      read: storedCode(CODE), reads: 0 },
    'an empty ?t=':                 { token: '',        read: storedCode(CODE), reads: 0 },
    'the lead has no code':         { token: CODE,      read: storedCode(''),   reads: 1 },
    'the code column reads null':   { token: CODE,      read: storedCode(null), reads: 1 },
    'no such lead (empty list)':    { token: CODE,      read: () => ({ items: [] }), reads: 1 },
    'the lead has no such column':  { token: CODE,      read: () => ({ items: [{ column_values: [] }] }), reads: 1 },
  };
  for (const [kind, c] of Object.entries(cases)) {
    for (const r of ROUTES) {
      const name = `${r.name} (${kind})`;
      const q = quiet(); const m = monday(c.read); const w = bodyWorld();
      let out;
      try { out = await call(r, { token: c.token, body: { slotDate: '2027-01-12', slotTime: '10:00' } }); } finally { w.restore(); m.restore(); q.restore(); }
      assertAnswered(out, name);
      assert.equal(out.status, 403, name);
      assert.equal(out.type, 'html', name);
      assert.equal(out.body, r.refused, `${name}: the words are the route's own, unchanged`);
      assert.equal(out.redirect, undefined, name);
      assert.deepEqual(out.headers, {}, name);
      assert.equal(m.seen.reads.length, c.reads, `${name}: ${c.reads ? 'one read of the code' : 'Monday is not asked at all'}`);
      if (c.reads) assert.deepEqual(m.seen.reads[0].vars, { itemId: LEAD }, name);
      assert.deepEqual(w.reached, [], `${name}: nothing behind the check runs`);
      assert.deepEqual(q.lines.error, [], `${name}: a refused link is not an error in the log`);
      assertNoCodeLogged(q, name);
    }
  }
});

/* ── 3. the right code: the route does what it did ── */

test('3. the right code still reaches each route\'s own work, with the same answers', async () => {
  const run = async (name, opts, lead) => {
    const q = quiet(); const m = monday(storedCode(CODE)); const w = bodyWorld(lead ? { lead } : {});
    try {
      const out = await call(route(name), opts); assertAnswered(out, name);
      // every one of them reads the code once, for this lead, logs no error and no code
      assert.deepEqual(m.seen.reads.map((c) => c.vars), [{ itemId: LEAD }], `${name}: the code is read once, for this lead`);
      assert.deepEqual(q.lines.error, [], `${name}: no error logged`);
      assertNoCodeLogged(q, name);
      return { out, w, m, q };
    }
    finally { w.restore(); m.restore(); q.restore(); }
  };

  // GET /book: the lead is read; a cancelled consultation shows its fixed page (the first branch of the body)
  let x = await run('GET /book/:leadId');
  assert.equal(x.out.status, 200); assert.equal(x.out.type, 'html');
  assert.equal(x.out.body, phase2.buildBookingCancelledHtml());
  assert.deepEqual(x.w.reached.map((c) => [c.name, c.args[0]]), [['getLead', LEAD]]);

  // POST /book: the body's own first check (no time chosen), then the lead read with a time chosen
  x = await run('POST /book/:leadId', { body: {} });
  assert.equal(x.out.status, 400); assert.equal(x.out.type, 'html'); assert.equal(x.out.body, 'Please choose a slot.');
  assert.deepEqual(x.w.reached, []);
  x = await run('POST /book/:leadId', { body: { slotDate: '2027-01-12', slotTime: '10:00', meetingType: 'Virtual' } });
  assert.equal(x.out.status, 200); assert.equal(x.out.body, phase2.buildBookingCancelledHtml());
  assert.deepEqual(x.w.reached.map((c) => [c.name, c.args[0]]), [['getLead', LEAD]]);

  // GET /consult: the form built for this lead
  x = await run('GET /consult/:leadId');
  assert.equal(x.out.status, 200); assert.equal(x.out.type, 'html'); assert.equal(x.out.body, `FORM for ${LEAD}`);
  assert.deepEqual(x.w.reached.map((c) => c.name), ['getLead', 'buildPreConsultFormHtml']);

  // POST /consult: the answers saved, then on to the thank-you page
  const answers = { occupation: 'made-up answer' };
  x = await run('POST /consult/:leadId', { body: answers });
  assert.deepEqual(x.out.redirect, [`/consult/${LEAD}/thanks`]);
  assert.deepEqual(x.w.reached.map((c) => [c.name, c.args]), [['savePreConsultData', [LEAD, answers]]]);

  // GET /retainer and GET /consult-agreement: the PDF, shown in the browser under its file name
  x = await run('GET /retainer/:leadId');
  assert.equal(x.out.status, 200); assert.equal(x.out.type, 'application/pdf');
  assert.deepEqual(x.out.headers, { 'Content-Disposition': 'inline; filename="TDOT-Retainer.pdf"' });
  assert.equal(String(x.out.body), '%PDF-made-up-retainer');
  assert.deepEqual(x.w.reached.map((c) => c.name), ['getLead', 'getRetainerDocument']);
  x = await run('GET /consult-agreement/:leadId');
  assert.equal(x.out.status, 200); assert.equal(x.out.type, 'application/pdf');
  assert.deepEqual(x.out.headers, { 'Content-Disposition': 'inline; filename="TDOT-Initial-Consultation.pdf"' });
  assert.equal(String(x.out.body), '%PDF-made-up-agreement');
  assert.deepEqual(x.w.reached.map((c) => c.name), ['getLead', 'getConsultAgreementDocument']);
});

/* ── 4. a failure AFTER the check: the same page as a failure AT the check ── */

test('4. Monday failing after a right code (as before the fix) and Monday failing at the check give the client the very same page', async () => {
  for (const r of ROUTES) {
    const q = quiet(); const m = monday(storedCode(CODE)); const w = bodyWorld({ fail: new Error('Request failed with status code 503') });
    let out;
    try { out = await call(r, { body: { slotDate: '2027-01-12', slotTime: '10:00' } }); } finally { w.restore(); m.restore(); q.restore(); }
    assertAnswered(out, r.name);
    assert.equal(out.status, 500, r.name); assert.equal(out.type, 'html', r.name); assert.equal(out.body, ERROR_PAGE, r.name);
    assert.equal(w.reached.length, 1, `${r.name}: the body was reached and failed at its first step`);
    assert.deepEqual(q.lines.error, [`${r.tag} Request failed with status code 503`], r.name);
    assertNoCodeLogged(q, r.name);
  }
});

/* ── 5. the wiring (source pins) ── */

test('5. in each of the six routes the code check is inside the try; nothing is awaited before it; there is no seventh', () => {
  const src = fs.readFileSync(require.resolve('../src/routes/phase2.js'), 'utf8');
  assert.equal((src.match(/leadTokenService\.validateToken\(/g) || []).length, ROUTES.length, 'six code checks — a new lead-link route belongs in ROUTES above');
  // A new route that takes a lead id but checks its code some other way (or not at all) is caught here.
  const withLead = [...src.matchAll(/\brouter\.(get|post|put|patch|delete|all|use)\(\s*['"`]([^'"`]*:leadId[^'"`]*)['"`]/g)].map((x) => `${x[1]} ${x[2]}`).sort();
  assert.deepEqual(withLead, [...ROUTES.map((r) => `${r.method} ${r.path}`), 'get /consult/:leadId/thanks'].sort(),
    'every route that takes a lead id is one of the six, or the thank-you page (a fixed page: it reads nothing of the lead)');
  for (const r of ROUTES) {
    const start = src.indexOf(`router.${r.method}('${r.path}'`);
    assert.ok(start > 0, `${r.name} is in the file`);
    const end = src.indexOf('\nrouter.', start + 1);
    const body = src.slice(start, end > 0 ? end : undefined);
    const tryAt = body.indexOf('try {');
    const checkAt = body.indexOf('leadTokenService.validateToken(leadId, req.query.t)');
    assert.ok(tryAt > 0 && checkAt > 0, `${r.name}: a try and a code check`);
    assert.ok(tryAt < checkAt, `${r.name}: the code check is inside the try`);
    assert.ok(!/\bawait\b/.test(body.slice(0, tryAt)), `${r.name}: nothing is awaited outside the try`);
    assert.ok(body.includes(`return res.status(403).type('html').send('${r.refused}');`), `${r.name}: the refusal is word for word the old one`);
    assert.ok(body.includes(`console.error('${r.tag}', err.message);\n    res.status(500).type('html').send(buildErrorHtml(err.message));`), `${r.name}: the route's own catch answers`);
  }
});
