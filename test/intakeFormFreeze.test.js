'use strict';
/**
 * One small form could stop the whole app for a minute or more — on the public intake form, with no sign-in.
 *
 * The upload reader (multer) hands every text field of a form to a small library (append-field) that NESTS
 * bracketed names: "a[5]" makes a list with a value at place 5, "a[b]" an object. So:
 *   1. a field named  f9_zz[4294967294]  made a list four thousand million places long. The intake route walked it:
 *      no answer for over a minute, and for that long the app answered NOBODY (one process serves everyone);
 *   2. a field named  zz[1000000]  was answered, and stored an intake file of 12 MB (an ordinary one: about 1 KB);
 *   3. two fields,  zz[4294967294]  then  zz[a] , made the library walk that list ITSELF, inside the reader, before
 *      any route code runs — on every upload address, the portal's included (its reader runs before the code check);
 *   4. the same after a plain name sent twice:  zz , zz , zz[4294967294] , zz[a] .
 *
 * Now (src/utils/flatFormFields.js, on all five upload routes): a text field whose NAME has a "[" or a "]" counts as
 * NOT SENT. No answer of its own and no log line: every answer below is the one the same form gets without that field.
 * Files are untouched, and a plain name sent twice is still a list, exactly as before.
 *
 * multer has no setting for this, so the helper stands where multer hands the request to its reader. That leans on
 * how the libraries work inside; the tests under "the REAL multer" run the helper against multer itself (no stand-in
 * for multer or its reader), so a library version that slips past the helper FAILS here.
 *
 * Offline: the real routers on throw-away apps on 127.0.0.1, every outside service replaced by a stand-in. The real
 * server is never started; the two upload routes that live in src/server.js are lifted from it as written. Every
 * name, code and id below is made up. Everything that could freeze runs in a CHILD process this file starts, watches
 * and stops: a request not answered within ANSWER_MS fails its test and the child is killed, so on code without the
 * fix these tests FAIL by that limit and never hang the run.
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const HELPER = path.join(ROOT, 'src/utils/flatFormFields.js');
const CHILD_ENV = 'INTAKE_FORM_FREEZE_CHILD';       // set → this file is a throw-away app, not the tests
const CHILD_LIFE_MS = 120000;                       // a child stops by itself after this, whatever happens

// All made up.
const CASE  = '2026-ZZ-901';
const ITEM  = '700000001';
const LEAD  = '700000111';
const CODE  = `made-up-code-${'ab12'.repeat(4)}`;
const STAFF = { id: '700000777', name: 'Made Up Staff', email: 'made.up.staff@example.invalid' };

if (process.env[CHILD_ENV] === 'routes') routesChild();
else if (process.env[CHILD_ENV] === 'multer') multerChild();
else tests();

/* ══ What both children share ══ */

function childBasics() {
  const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  // What src/server.js does with an uncaught exception: it logs it and stops the process with code 1.
  process.on('uncaughtException', (err) => { say({ ev: 'uncaught', message: String(err && err.message) }); process.exit(1); });
  process.stdin.on('end', () => process.exit(0));   // the test process is gone
  process.stdin.resume();
  setTimeout(() => process.exit(3), CHILD_LIFE_MS);
  return say;
}

/**
 * A form body as the route got it: what it inherits from, whether it is the plain object itself, its names in order
 * and their values. A list over 1,000 long is only counted — walking it is the very fault under test.
 */
function describeBody(b) {
  const util = require('util');
  if (b === undefined || b === null) return { missing: true };
  const safe = (v, depth) => {
    if (Array.isArray(v)) return v.length > 1000 ? { $hugeList: v.length } : (depth > 4 ? '[deep]' : Array.from(v, (x) => safe(x, depth + 1)));
    if (v && typeof v === 'object') {
      if (depth > 4) return '{deep}';
      return { $object: Object.keys(v).map((k) => [k, safe(v[k], depth + 1)]) };
    }
    return v === undefined ? { $undefined: true } : v;
  };
  const proto = Object.getPrototypeOf(b);
  const keys = Object.keys(b);
  return { inherits: proto === null ? 'nothing' : (proto === Object.prototype ? 'Object' : 'something else'), isProxy: util.types.isProxy(b), names: keys, values: keys.map((k) => safe(b[k], 0)) };
}

function describeFile(f) {
  if (!f) return null;
  const crypto = require('crypto');
  return { field: f.fieldname, name: f.originalname, type: f.mimetype, size: f.size, sha256: f.buffer ? crypto.createHash('sha256').update(f.buffer).digest('hex') : null };
}

/* ══ Child "routes": the five real upload routes on a throw-away app, a stand-in behind every outside service ══ */

function routesChild() {
  const say = childBasics();
  const fs = require('fs');
  const util = require('util');
  const Module = require('module');
  process.env.STAFF_ATTACHMENT_EMAILS = STAFF.email;   // who may attach files: the made-up staff member, nobody real

  const seen = [];                                     // what reached the stand-ins, in order
  const logs = [];                                     // every line the app would have written to the server log
  for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(util.format(...a));
  const stub = (obj, key, fn) => { obj[key] = fn; };

  // Stand-ins first: some routers copy these functions when they load.
  const leadService = require('../src/services/leadService');
  stub(leadService, 'createLead', async (f) => ({ id: LEAD, ...f }));
  stub(leadService, 'updateLead', async () => {});
  stub(leadService, 'qualifyLead', async () => {});
  stub(require('../src/services/leadPriorityService'), 'applyPriority', async () => ({ priority: 'Normal', tier: 'T2' }));
  stub(require('../src/services/microsoftMailService'), 'sendEmail', async () => ({}));
  stub(require('../src/services/oneDriveService'), 'uploadFile', async ({ filename, buffer }) => {
    const e = { what: 'stored', filename, bytes: buffer.length };
    if (/\.json$/.test(filename) && buffer.length < 200000) e.text = buffer.toString('utf8');
    seen.push(e);
    return {};
  });
  stub(require('../src/services/mondayApi'), 'query', async (_q, v) => { seen.push({ what: 'staff note', bytes: String((v && v.body) || '').length }); return {}; });
  const intake = require('../src/services/intakeFormService');
  const realProcess = intake.processIntakeSubmission;
  stub(intake, 'processIntakeSubmission', async (body, files) => {
    seen.push({ what: 'form', body: describeBody(body), files: Object.keys(files || {}).map((k) => `${k}=${files[k].map((f) => f.originalname).join(',')}`) });
    return realProcess(body, files);
  });

  stub(require('../src/services/htmlQuestionnaireService'), 'validateAccess', async (caseRef, token) => {
    seen.push({ what: 'code check', code: token === CODE ? 'right' : (token ? 'wrong' : 'none') });
    if (!caseRef || !token) throw new Error('Missing case reference or access token.');
    if (token !== CODE) throw new Error('Invalid or expired access token.');
    return { itemId: ITEM, clientName: 'Made Up Person', accessToken: CODE, formFiles: { primary: 'made-up-form.html' } };
  });
  const docSvc = require('../src/services/documentFormService');
  stub(docSvc, 'getCaseDocuments', async () => [{ id: ITEM, status: 'Missing' }]);
  stub(docSvc, 'getDocumentRow', async () => ({ found: true, caseRef: CASE, status: 'Missing' }));
  stub(docSvc, 'uploadFileToOneDrive', async (itemId, caseRef, buffer, name) => { seen.push({ what: 'document saved', itemId, caseRef, name, text: buffer.toString('utf8') }); return { name, url: 'https://example.invalid/made-up' }; });
  stub(docSvc, 'markDocumentReceived', async (itemId) => { seen.push({ what: 'document marked', itemId }); });
  stub(docSvc, 'onStatusWriteFailed', async () => {});
  stub(require('../src/services/clientMasterService'), 'updateLastActivityDate', async () => {});
  stub(require('../src/services/caseReadinessService'), 'calculateForCaseRef', async () => {});
  stub(require('../src/services/leadAttachmentService'), 'attach', async ({ leadId, file, staff }) => {
    seen.push({ what: 'attachment saved', leadId, by: staff && staff.email, name: file && file.originalname, text: file && file.buffer.toString('utf8') });
    return { ok: true };
  });
  const jobs = require('../src/services/clientIdBackfillJobs');
  stub(jobs, '_busy', () => false);
  stub(jobs, '_current', () => null);
  stub(jobs, 'saveSheet', async ({ buffer, originalName }) => { seen.push({ what: 'sheet saved', name: originalName, text: buffer.toString('utf8') }); return { sheetFile: 'made-up-sheet.xlsx', sheet: {} }; });
  stub(jobs, 'startPreview', () => ({ started: true, job: { id: 'made-up-job' } }));

  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { tryStaffAuth } = require('../src/middleware/staffAuth');

  const app = express();
  app.get('/__seen', (_req, res) => res.json({ seen: seen.splice(0), logs: logs.splice(0) }));
  app.use(express.json());
  app.use(cookieParser());
  app.use('/documents', require('../src/routes/documentUploadForm'));
  app.use('/client', require('../src/routes/clientPortal'));

  // The two upload routes that live in src/server.js, as written there: each is one { … } block of the file.
  const SERVER = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8').split('\n');
  const blockOf = (firstLine) => {
    const i = SERVER.findIndex((l) => l.trim() === firstLine);
    if (i < 1 || SERVER[i - 1] !== '{') return null;
    const j = SERVER.indexOf('}', i);
    return j < 0 ? null : SERVER.slice(i - 1, j + 1).join('\n');
  };
  const signedIn = (req, res) => {          // stands in for the server's own "a named admin" gates
    const s = tryStaffAuth(req);
    if (!s) { res.status(401).json({ error: 'made-up stand-in: not signed in' }); return null; }
    return { name: s.name, email: s.email };
  };
  const given = {
    app, express, tryStaffAuth, console,
    require: Module.createRequire(path.join(ROOT, 'src/server.js')),
    caseAccess: { isAdminEmail: () => true },
    resolveNamedAdminViewerOrReject: signedIn,
    resolveAdminOrReject: signedIn,
  };
  const lifted = {};
  for (const [name, firstLine] of [['sheet', "const bfPage = require('./routes/clientIdBackfillPage');"], ['attachment', "const attachRules = require('../config/staffAttachments');"]]) {
    const text = blockOf(firstLine);
    lifted[name] = !!text;
    if (text) new Function(...Object.keys(given), text)(...Object.values(given));
  }

  app.use('/', require('../src/routes/phase2'));
  const server = app.listen(0, '127.0.0.1', () => { logs.length = 0; say({ ev: 'ready', port: server.address().port, lifted }); });
}

/* ══ Child "multer": the helper around the REAL multer — and the same multer bare, which is "as before" ══ */

function multerChild() {
  const say = childBasics();
  const { Readable } = require('stream');
  const express = require('express');
  const multer = require('multer');                    // the real one; its reader (busboy) and append-field with it
  const { flatFormFields } = require(HELPER);

  // Small limits, so the tests can reach every one of them with small made-up forms.
  const make = () => multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2000, files: 2, fields: 8, fieldSize: 200, parts: 10 },
    fileFilter: (_req, file, cb) => cb(null, !/\.exe$/i.test(file.originalname || '')),
  });
  const kinds = {
    fields: (m) => m.fields([{ name: 'letter', maxCount: 1 }, { name: 'other', maxCount: 2 }]),
    single: (m) => m.single('file'),
    array: (m) => m.array('file', 2),
    any: (m) => m.any(),
    none: (m) => m.none(),
  };
  const filesOf = (req) => {
    if (Array.isArray(req.files)) return req.files.map(describeFile);
    if (req.files) return Object.keys(req.files).map((k) => [k, req.files[k].map(describeFile)]);
    return null;
  };
  const answer = (req, res) => res.json({
    body: describeBody(req.body), file: describeFile(req.file), files: filesOf(req),
    pipeIsItsOwn: Object.prototype.hasOwnProperty.call(req, 'pipe'), pipeIsTheUsual: req.pipe === Readable.prototype.pipe,
  });
  const app = express();
  for (const [kind, of] of Object.entries(kinds)) {
    app.post(`/bare/${kind}`, of(make()), answer);                     // as before: multer alone
    app.post(`/flat/${kind}`, flatFormFields(of(make())), answer);     // the same, inside the helper
  }
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => res.status(400).json({ refused: err.code || err.message, field: err.field === undefined ? null : err.field }));
  const server = app.listen(0, '127.0.0.1', () => say({ ev: 'ready', port: server.address().port }));
}

/* ══ The tests ══ */

function tests() {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const http = require('http');
  const { spawn } = require('child_process');
  const { EventEmitter } = require('events');
  const { createStaffToken } = require('../src/middleware/staffAuth');
  const { CURRENT_STATUS, STATUS_WITH_EXPIRY } = require('../config/optionLists');

  const NO_NETWORK = path.join(__dirname, 'helpers', 'noNetwork.js');
  const ANSWER_MS      = 6000;         // one request to a child (a busy machine is allowed for); the fixed code answers in about 10 ms
  const CHILD_READY_MS = 45000;        // a child loads the real routers before it listens

  const ACCESS_DENIED = { success: false, error: 'Access denied — please use the most recent link from your case officer.' };   // clientPortal.js
  const NO_FILE       = { success: false, error: 'No file provided.' };                                                         // clientPortal.js, documentUploadForm.js
  const NOT_SIGNED_IN = { success: false, error: 'Your Monday sign-in has expired — reload this page and sign in again.' };     // clientOrStaffAccess.js
  const SAVED         = { success: true };
  const HUGE = '4294967294';           // the last place a list can have
  const MARK = 'made-up-93571';        // in every bracketed field's value: it must show nowhere

  const within = (p, ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); p.then(() => { clearTimeout(t); resolve(); }); });
  const hasBracket = (name) => /[[\]]/.test(name);

  /** One request with a time limit. Resolves either way: answered, or not (and why). */
  function ask(base, method, pathAndQuery, { raw, type, headers = {}, limit = ANSWER_MS } = {}) {
    return new Promise((resolve) => {
      const h = { ...headers };
      if (raw !== undefined) { h['content-type'] = type; h['content-length'] = Buffer.byteLength(raw); }
      const out = { answered: false, status: 0, text: '', why: '' };
      let timer = null;
      const req = http.request(base + pathAndQuery, { method, headers: h, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { clearTimeout(timer); out.answered = true; out.status = res.statusCode; out.text = Buffer.concat(chunks).toString('utf8'); resolve(out); });
      });
      timer = setTimeout(() => { out.why = `no answer within ${limit} ms`; req.destroy(); resolve(out); }, limit);
      req.on('error', (e) => { clearTimeout(timer); if (!out.answered && !out.why) out.why = `the connection was cut (${e.code || e.message})`; resolve(out); });
      req.end(raw);
    });
  }
  const jsonOf = (out) => { try { return JSON.parse(out.text); } catch (_) { return undefined; } };

  /** A multipart body. A part is [name, text] or [name, { filename, data }]. */
  function multipart(parts) {
    const boundary = '----made-up-boundary-0123456789';
    const chunks = [];
    for (const [name, v] of parts) {
      if (v && typeof v === 'object') {
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${v.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'), Buffer.from(v.data === undefined ? 'made-up file' : v.data, 'utf8'), Buffer.from('\r\n'));
      } else {
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${v}\r\n`, 'utf8'));
      }
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { raw: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
  }

  /* ── the children: one of each kind for the whole file; one that stopped answering is killed and replaced ── */

  const running = {};
  function start(kind) {
    return new Promise((resolve) => {
      const env = { ...process.env, [CHILD_ENV]: kind };
      delete env.NODE_TEST_CONTEXT;
      const child = spawn(process.execPath, ['--require', NO_NETWORK, __filename], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const a = { kind, child, base: '', ready: null, uncaught: null, exit: undefined, stderr: '', gone: null };
      let buf = '';
      let onGone; a.gone = new Promise((r) => { onGone = r; });
      const timer = setTimeout(() => resolve(a), CHILD_READY_MS);
      child.stderr.on('data', (d) => { if (a.stderr.length < 4000) a.stderr += d; });
      child.stdout.on('data', (d) => {
        buf += d;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          let m = null;
          try { m = JSON.parse(buf.slice(0, i)); } catch (_) { m = null; }
          buf = buf.slice(i + 1);
          if (m && m.ev === 'ready') { a.ready = m; a.base = `http://127.0.0.1:${m.port}`; clearTimeout(timer); resolve(a); }
          if (m && m.ev === 'uncaught') a.uncaught = m.message;
        }
      });
      child.on('error', () => { a.exit = a.exit || { code: null }; onGone(); clearTimeout(timer); resolve(a); });
      child.on('exit', (code) => { a.exit = { code }; onGone(); clearTimeout(timer); resolve(a); });
      child.stdin.on('error', () => {});
    });
  }
  async function stop(a) {
    if (!a) return;
    if (a.exit === undefined) a.child.kill('SIGKILL');
    await within(a.gone, 5000);
    a.child.stdin.destroy();
  }
  async function appOf(kind) {
    let a = running[kind];
    if (a && a.ready && a.exit === undefined) return a;
    await stop(a);
    a = running[kind] = await start(kind);
    if (!a.ready) {
      const why = a.uncaught || a.stderr.split('\n').filter((l) => /Error|Cannot find/.test(l))[0] || '';
      await stop(a);
      running[kind] = null;
      assert.fail(`the throw-away app "${kind}" did not start${a.exit ? ` (it stopped with exit code ${a.exit.code})` : ` within ${CHILD_READY_MS} ms`}${why ? `: ${why.trim().slice(0, 300)}` : ''}`);
    }
    return a;
  }
  test.after(async () => { for (const k of Object.keys(running)) await stop(running[k]); });

  let hop = 0;
  /** One request to a child. Not answered in time → the child is killed (the next request starts a new one). */
  async function send(kind, method, url, { parts, headers = {}, raw, type } = {}) {
    const a = await appOf(kind);
    const m = parts ? multipart(parts) : { raw, type };
    // Each request comes from its own made-up address, so the routes' own per-address limits never count here.
    const out = await ask(a.base, method, url, { raw: m.raw, type: m.type, headers: { 'x-forwarded-for': `203.0.113.${(hop++ % 250) + 1}`, ...headers } });
    if (!out.answered) {
      await within(a.gone, 300);
      out.stopped = a.exit !== undefined ? `the app process STOPPED (exit code ${a.exit.code}${a.uncaught ? `, uncaught "${a.uncaught}"` : ''})` : '';
      await stop(a);
      running[kind] = null;
    }
    return out;
  }
  /** Answered — or the test fails saying what happened instead (never the request body, never a code). */
  function assertAnswered(out, name) {
    assert.ok(out.answered, `${name}: ${out.stopped || `${out.why} — for that long the app answered NOBODY (this test then killed it)`}`);
  }
  /** What reached the stand-ins, and the log lines, since the last look. */
  async function seenBy(kind) {
    const out = await send(kind, 'GET', '/__seen');
    assertAnswered(out, 'what reached the stand-ins');
    return jsonOf(out);
  }

  /* ═══ A. The helper by itself (no library: a made-up request and reader) ═══ */

  test('A1. the name test: a "[" or a "]" anywhere in a text name — and nothing else', () => {
    const { hasBracket: has } = require(HELPER);
    for (const n of ['a[1]', 'a[b]', 'a[]', `a[${HUGE}]`, '[a]', 'a]', 'a[', ']', '[', 'a[b][c]', 'a b[c]', 'x.y[0]', '_rejectedUploads[x]']) assert.equal(has(n), true, `"${n}" has a bracket`);
    for (const n of ['a', '', 'fullName', 'f9_refusalType', 'a.b', 'a(1)', 'a{1}', 'a<1>', '__proto__', 'constructor', '0', HUGE, 'a%5B1%5D']) assert.equal(has(n), false, `"${n}" is a plain name`);
    for (const n of [undefined, null, 0, 5, true, {}, [], ['a[1]'], Symbol('a[1]')]) assert.equal(has(n), false, 'only text is ever judged; anything else is passed on untouched');
  });

  test('A2. the reader skips a text field with a bracketed name, passes everything else on untouched, and never throws', () => {
    const { flatFormFields } = require(HELPER);
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const reader = new EventEmitter();
    const got = [];
    reader.on('field', (...a) => got.push(['field', ...a]));
    reader.on('file', (...a) => got.push(['file', ...a]));
    reader.on('close', (...a) => got.push(['close', ...a]));
    const req = Object.create({ pipe(dest) { this.pipedTo = dest; return dest; } });
    const back = flatFormFields((rq) => { assert.equal(rq.pipe(reader, { end: true }), reader, 'pipe returns what it always did'); return 'what multer returned'; })(req, {}, () => {});
    assert.equal(back, 'what multer returned');
    assert.equal(req.pipedTo, reader, 'the request was piped into the reader as usual');
    assert.equal(own(req, 'pipe'), false, 'req.pipe is the usual one again');

    const info = { nameTruncated: false, valueTruncated: false };
    assert.equal(reader.emit('field', 'a', '1', info), true);
    assert.equal(reader.emit('field', 'a[1]', 'x', info), false, 'skipped: as if no listener had been there');
    assert.equal(reader.emit('field', `zz[${HUGE}]`, 'x', info), false);
    assert.equal(reader.emit('field', 'zz]', 'x', info), false);
    assert.equal(reader.emit('field', 'b', '2', info), true);
    assert.equal(reader.emit('file', 'a[1]', 'a made-up stream', { filename: 'x.pdf' }), true, 'a FILE is never skipped, whatever its field name');
    assert.equal(reader.emit('close'), true);
    assert.deepEqual(got, [['field', 'a', '1', info], ['field', 'b', '2', info], ['file', 'a[1]', 'a made-up stream', { filename: 'x.pdf' }], ['close']]);
    // Names that are not text (the reader gives none when a part has no name) and odd events: passed on, never a throw.
    for (const name of [undefined, null, 5, {}, ['a[1]'], Symbol('x')]) assert.doesNotThrow(() => reader.emit('field', name, 'v', info));
    assert.doesNotThrow(() => reader.emit(Symbol('an event')));
    assert.doesNotThrow(() => reader.emit('field'));
    assert.equal(got.filter((g) => g[0] === 'field').length, 2 + 7, 'each of those reached the listener');

    // A reader that cannot be changed, or is no reader at all: the upload goes on as before, nothing is thrown.
    for (const odd of [Object.freeze(new EventEmitter()), {}, null, undefined, 'text']) {
      const r2 = Object.create({ pipe(dest) { this.pipedTo = dest; return dest; } });
      assert.doesNotThrow(() => flatFormFields((rq) => { rq.pipe(odd); })(r2, {}, () => {}));
      assert.equal(r2.pipedTo, odd);
      assert.equal(own(r2, 'pipe'), false);
    }
  });

  test('A3. req.pipe is put back at once, whatever the upload reader does', () => {
    const { flatFormFields } = require(HELPER);
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const usual = function pipe(dest) { return dest; };
    const mk = () => Object.create({ pipe: usual });

    // Not a form: multer calls next() at once and never pipes. The usual pipe is back BEFORE the next handler runs.
    {
      const req = mk();
      const calls = [];
      flatFormFields((rq, _rs, next) => next())(req, {}, (...a) => { calls.push(a); assert.equal(own(req, 'pipe'), false, 'back before next()'); assert.equal(req.pipe, usual); });
      assert.deepEqual(calls, [[]], 'next() was called once, with nothing');
    }
    // A refusal: next(err) hands the same error on.
    {
      const req = mk();
      const err = new Error('a made-up refusal');
      const calls = [];
      flatFormFields((rq, _rs, next) => next(err))(req, {}, (...a) => calls.push(a));
      assert.deepEqual(calls, [[err]]);
      assert.equal(own(req, 'pipe'), false);
    }
    // next() later (the ordinary case: multer answers when the form has been read).
    {
      const req = mk();
      let later;
      const calls = [];
      flatFormFields((rq, _rs, next) => { rq.pipe(new EventEmitter()); later = next; })(req, {}, (...a) => calls.push(a));
      assert.equal(own(req, 'pipe'), false);
      assert.deepEqual(Reflect.ownKeys(req), [], 'nothing at all is left on the request');
      later();
      later(new Error('x'));
      assert.equal(calls.length, 2);
    }
    // The upload reader throws: the same error comes out (Express answers it as before), and the pipe is back.
    {
      const req = mk();
      const boom = new Error('a made-up failure');
      assert.throws(() => flatFormFields(() => { throw boom; })(req, {}, () => {}), (e) => e === boom);
      assert.equal(own(req, 'pipe'), false);
    }
    // It neither pipes nor answers during the call (a later version of the library): the pipe is back all the same.
    {
      const req = mk();
      flatFormFields(() => {})(req, {}, () => {});
      assert.equal(own(req, 'pipe'), false);
      assert.equal(req.pipe, usual);
    }
    // A request that had a pipe of its own keeps exactly that one.
    {
      const req = mk();
      const mine = function myPipe(dest) { return dest; };
      req.pipe = mine;
      flatFormFields((rq) => { rq.pipe(new EventEmitter()); })(req, {}, () => {});
      assert.equal(own(req, 'pipe'), true);
      assert.equal(req.pipe, mine);
    }
    // Only the FIRST pipe of the call is the reader's: a second one is the usual pipe, its target untouched.
    {
      const req = mk();
      const first = new EventEmitter();
      const second = new EventEmitter();
      flatFormFields((rq) => { rq.pipe(first); rq.pipe(second); })(req, {}, () => {});
      assert.equal(own(first, 'emit'), true);
      assert.equal(own(second, 'emit'), false);
    }
  });

  /* ═══ B. The helper around the REAL multer (a child; no stand-in for multer or its reader) ═══ */

  const A = ['first', 'made-up one'];
  const Z = ['last', 'made-up two'];
  const PDF = { filename: 'made-up-letter.pdf', data: 'made-up letter' };
  const post = (which, kind, parts) => send('multer', 'POST', `/${which}/${kind}`, { parts });
  /** The helper's answer for `parts` must be exactly multer's own answer for `same` (default: the same parts). */
  async function sameAsBefore(name, kind, parts, same = parts) {
    const before = await post('bare', kind, same);
    assertAnswered(before, `${name} (multer alone)`);
    const now = await post('flat', kind, parts);
    assertAnswered(now, name);
    assert.equal(now.status, before.status, `${name}: the status`);
    assert.deepEqual(jsonOf(now), jsonOf(before), `${name}: the body, the files and the request, exactly as multer alone leaves them`);
    return jsonOf(now);
  }

  test('B1. the REAL multer: no text field with a bracketed name reaches the form — the helper still bites', async () => {
    const names = ['a[1]', 'a[b]', 'a[]', `a[${HUGE}]`, 'a[1000000]', '[a]', 'a]', 'a[', ']', '[', 'a[b][c]', 'a[0][b]', 'first[x]', 'last[]', 'a b[c]'];
    for (const kind of ['fields', 'single', 'array', 'any', 'none']) {
      for (const n of (kind === 'fields' ? names : names.slice(0, 5))) {
        const name = `${kind}: a field named "${n}"`;
        const got = await sameAsBefore(name, kind, [A, [n, MARK], Z], [A, Z]);
        assert.deepEqual(got.body, { inherits: 'nothing', isProxy: false, names: ['first', 'last'], values: ['made-up one', 'made-up two'] }, `${name}: counts as not sent`);
        assert.ok(!JSON.stringify(got).includes(MARK), `${name}: its value is nowhere`);
      }
    }
  });

  test('B2. the REAL multer: the forms that froze INSIDE the reader are answered, like the same form without those fields', async () => {
    const cases = [
      ['a huge place, then a name in the same list', [A, [`zz[${HUGE}]`, MARK], ['zz[a]', MARK], Z], [A, Z]],
      ['the same after a plain name sent twice', [A, ['zz', '1'], ['zz', '2'], [`zz[${HUGE}]`, MARK], ['zz[a]', MARK], Z], [A, ['zz', '1'], ['zz', '2'], Z]],
      ['the same on a name the form really has', [A, [`first[${HUGE}]`, MARK], ['first[a]', MARK], Z], [A, Z]],
      ['a huge place alone', [A, [`zz[${HUGE}]`, MARK], Z], [A, Z]],
      ['a million places', [A, ['zz[1000000]', MARK], Z], [A, Z]],
    ];
    for (const kind of ['fields', 'single']) {
      for (const [what, parts, same] of cases) {
        const got = await sameAsBefore(`${kind}: ${what}`, kind, parts, same);
        assert.ok(!JSON.stringify(got).includes('$hugeList'), `${kind}: ${what}: no long list anywhere in the form`);
      }
    }
  });

  test('B3. the REAL multer: ordinary forms are exactly as before — what the body inherits, the order, every value, the files', async () => {
    const forms = [
      ['an empty form', []],
      ['one field', [A]],
      ['fields in the order sent', [['c', '3'], ['a', '1'], ['b', '2']]],
      ['a plain name sent twice is a list of both', [['a', '1'], ['b', '2'], ['a', '3']]],
      ['a plain name sent three times', [['a', '1'], ['a', '2'], ['a', '3'], ['b', '']]],
      ['empty values', [['a', ''], ['b', ''], ['a', '']]],
      ['values with brackets in them', [['a', 'x[1]'], ['b', '[]'], ['c', `zz[${HUGE}]`]]],
      ['names with dots, dashes, spaces and digits', [['a.b', '1'], ['a-b', '2'], ['a b', '3'], ['0', '4'], [HUGE, '5'], ['a(1)', '6'], ['a{1}', '7']]],
      ['names every object has', [['__proto__', '1'], ['constructor', '2'], ['toString', '3'], ['hasOwnProperty', '4'], ['length', '5']]],
      ['a name every object has, sent twice', [['__proto__', '1'], ['__proto__', '2'], ['constructor', 'x'], ['constructor', 'y']]],
      ['accents in a value', [['fullName', 'Zoé Inventée'], ['note', 'naïve — “quoted”']]],
      ['spaces and tabs around a value are kept', [['a', '  made-up  '], ['b', '\tmade-up\t'], ['c', ' ']]],
      ['a long value, just under the limit', [['a', 'x'.repeat(199)]]],
      ['eight fields — the most allowed here', Array.from({ length: 8 }, (_, i) => [`f${i}`, String(i)])],
    ];
    for (const kind of ['fields', 'single', 'array', 'any', 'none']) {
      for (const [what, parts] of forms) {
        const got = await sameAsBefore(`${kind}: ${what}`, kind, parts);
        assert.equal(got.refused, undefined, `${kind}: ${what}: an ordinary form is not refused`);
        assert.equal(got.body.inherits, 'nothing', `${kind}: ${what}: the body inherits nothing, as multer makes it`);
        assert.equal(got.body.isProxy, false, `${kind}: ${what}: the body is the plain object itself`);
        assert.equal(got.pipeIsItsOwn, false, `${kind}: ${what}: the request's pipe is the usual one again`);
        assert.equal(got.pipeIsTheUsual, true);
      }
    }
    // Pinned in full once, so "as before" is not only "as multer says today".
    const pinned = jsonOf(await post('flat', 'fields', [['a', '1'], ['b', '2'], ['a', '3'], ['c', '']]));
    assert.deepEqual(pinned, { body: { inherits: 'nothing', isProxy: false, names: ['a', 'b', 'c'], values: [['1', '3'], '2', ''] }, file: null, files: [], pipeIsItsOwn: false, pipeIsTheUsual: true });
  });

  test('B4. the REAL multer: files are untouched — with fields around them, and when the FILE\'s own field name has brackets', async () => {
    const got = await sameAsBefore('fields: a file between fields', 'fields', [A, ['letter', PDF], Z, ['other', { filename: 'two.pdf', data: 'second made-up file' }]]);
    assert.deepEqual(got.files.map(([k, list]) => [k, list.map((f) => [f.name, f.size])]), [['letter', [['made-up-letter.pdf', 14]]], ['other', [['two.pdf', 19]]]]);
    const one = await sameAsBefore('single: a file and bracketed fields', 'single', [[`zz[${HUGE}]`, MARK], ['file', PDF], ['zz[a]', MARK], A], [['file', PDF], A]);
    assert.equal(one.file.name, 'made-up-letter.pdf');
    assert.equal(one.file.size, 14);
    await sameAsBefore('fields: a file of a kind the route does not accept', 'fields', [A, ['letter', { filename: 'made-up.exe' }], Z]);
    await sameAsBefore('array: two files', 'array', [['file', PDF], A, ['file', { filename: 'two.pdf' }]]);
    // multer never nests FILE names: a bracketed one is an unexpected file where the route names its files, and a
    // file like any other where it takes any. Both exactly as before.
    const refused = await sameAsBefore('fields: a FILE whose field name has brackets', 'fields', [A, ['letter[1]', PDF], Z]);
    assert.deepEqual(refused, { refused: 'LIMIT_UNEXPECTED_FILE', field: 'letter[1]' });
    const any = await sameAsBefore('any: a FILE whose field name has brackets', 'any', [A, [`zz[${HUGE}]`, PDF], ['zz[a]', { filename: 'two.pdf' }], Z]);
    assert.deepEqual(any.files.map((f) => f.field), [`zz[${HUGE}]`, 'zz[a]'], 'kept under the name it was sent with, flat');
    assert.deepEqual(any.body.names, ['first', 'last']);
  });

  test('B5. the REAL multer: every limit and refusal as before; a bracketed field still counts toward the limits', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => [`f${i}`, String(i)]);
    const refusals = [
      ['too many fields', 'fields', [...eight, ['f8', 'x']], 'LIMIT_FIELD_COUNT'],
      ['a value over the limit', 'fields', [A, ['a', 'x'.repeat(200)]], 'LIMIT_FIELD_VALUE'],
      ['a file over the limit', 'fields', [A, ['letter', { filename: 'big.pdf', data: 'x'.repeat(2001) }]], 'LIMIT_FILE_SIZE'],
      ['too many files', 'any', [['x', PDF], ['y', PDF], ['z', PDF]], 'LIMIT_FILE_COUNT'],
      ['too many parts', 'any', [...eight, ['x', PDF], ['y', PDF]], 'LIMIT_PART_COUNT'],
      ['a file the route does not name', 'fields', [A, ['surprise', PDF]], 'LIMIT_UNEXPECTED_FILE'],
      ['a second file where one is allowed', 'single', [['file', PDF], ['file', PDF]], 'LIMIT_UNEXPECTED_FILE'],
      ['a file where none is allowed', 'none', [A, ['file', PDF]], 'LIMIT_UNEXPECTED_FILE'],
    ];
    for (const [what, kind, parts, code] of refusals) {
      const got = await sameAsBefore(`${kind}: ${what}`, kind, parts);
      assert.equal(got.refused, code, `${kind}: ${what}`);
    }
    // A bracketed field is dropped AFTER the reader has counted it: it cannot be used to slip past a limit.
    const counted = await sameAsBefore('eight fields and a ninth, bracketed', 'fields', [...eight, ['f8[1]', MARK]]);
    assert.equal(counted.refused, 'LIMIT_FIELD_COUNT', 'refused exactly as nine plain fields are');
    const parts = await sameAsBefore('too many parts, bracketed ones among them', 'any', [...eight.slice(0, 6), ['a[1]', MARK], ['a[2]', MARK], ['x', PDF], ['y', PDF]]);
    assert.equal(parts.refused, 'LIMIT_PART_COUNT');
    // "Not sent" also when its value is too long: the form goes through without it (before: refused for that value).
    const long = await sameAsBefore('a bracketed field with a value over the limit', 'fields', [A, ['a[1]', 'x'.repeat(300)], Z], [A, Z]);
    assert.deepEqual(long.body.names, ['first', 'last']);
  });

  test('B6. the REAL multer: a request that is not a form, or a broken one, is handed on exactly as before', async () => {
    const cases = [
      ['JSON', '{"a":"1","b[1]":"2"}', 'application/json'],
      ['a urlencoded form', 'a=1&b[1]=2', 'application/x-www-form-urlencoded'],
      ['plain text', 'a made-up line', 'text/plain'],
      ['a form with no boundary', 'x', 'multipart/form-data'],
      ['a form cut short', '------made-up-boundary-0123456789\r\nContent-Disposition: form-data; name="a"\r\n\r\n1', 'multipart/form-data; boundary=----made-up-boundary-0123456789'],
      ['a part with a broken header', '------made-up-boundary-0123456789\r\nContent-Disposition form-data\r\n\r\n1\r\n------made-up-boundary-0123456789--\r\n', 'multipart/form-data; boundary=----made-up-boundary-0123456789'],
      ['a part with no name', '------made-up-boundary-0123456789\r\nContent-Disposition: form-data\r\n\r\n1\r\n------made-up-boundary-0123456789--\r\n', 'multipart/form-data; boundary=----made-up-boundary-0123456789'],
    ];
    for (const [what, raw, type] of cases) {
      const before = await send('multer', 'POST', '/bare/fields', { raw, type });
      assertAnswered(before, `${what} (multer alone)`);
      const now = await send('multer', 'POST', '/flat/fields', { raw, type });
      assertAnswered(now, what);
      assert.equal(now.status, before.status, what);
      assert.deepEqual(jsonOf(now), jsonOf(before), what);
    }
    const none = await send('multer', 'POST', '/flat/fields');
    assertAnswered(none, 'no body at all');
    assert.deepEqual(jsonOf(none), jsonOf(await send('multer', 'POST', '/bare/fields')));
  });

  /* ═══ C. The five real upload routes (a child; a stand-in behind every outside service) ═══ */

  const STATUS = CURRENT_STATUS.find((s) => !STATUS_WITH_EXPIRY.includes(s));
  /** A complete made-up intake form: every answer the form requires, as the page's own fields. */
  const FORM = [
    ['fullName', 'Made Up Person'], ['email', 'made.up.person@example.invalid'], ['phone', '+1 555 0100'],
    ['residentialAddress', '1 Made Up Street, Nowhere'], ['insideCanada', 'Yes'], ['hasSpouse', 'No'], ['childrenCount', '0'],
    ['currentStatus', STATUS], ['relationshipWithTdot', 'New inquiry'], ['serviceRequired', 'Refusal review'],
    ['whatDoYouWant', 'Book consultation'], ['situationDescription', 'A made-up inquiry.'], ['f9_refusalType', 'Visitor visa'],
    ['urgentDeadline', 'No'], ['removalOrder', 'No'], ['enforcementLetter', 'No'], ['restorationPeriod', 'No'], ['recentRefusal', 'No'],
    ['howHeard', 'Google'], ['consentContact', 'on'], ['consentAccuracy', 'on'], ['consentDisclaimer', 'on'], ['consentStorage', 'on'],
  ];
  const FILE = ['file', PDF];

  /** One intake form through the real route: the answer, the form the route handed on, what was stored, the log. */
  async function intake(name, parts) {
    const out = await send('routes', 'POST', '/lead/new', { parts });
    assertAnswered(out, name);
    const { seen, logs } = await seenBy('routes');
    const stored = seen.filter((e) => e.what === 'stored' && e.filename === 'intake-submission.json');
    return {
      status: out.status, text: out.text, logs,
      form: (seen.filter((e) => e.what === 'form')[0] || {}).body,
      files: seen.filter((e) => e.what === 'stored').map((e) => e.filename),
      storedBytes: stored.length ? stored[0].bytes : null,
      storedFields: stored.length && stored[0].text ? JSON.parse(stored[0].text).fields : null,
      staffNoteBytes: (seen.filter((e) => e.what === 'staff note')[0] || {}).bytes,
    };
  }

  test('C1. /lead/new: the forms that froze the app are answered at once, like the same form without the bracketed field', async () => {
    await seenBy('routes');
    const shapes = [
      ['1. a huge place in a list (froze the route for over a minute)', [[`f9_zz[${HUGE}]`, MARK]]],
      ['2. a million places (stored a 12 MB intake file)', [['zz[1000000]', MARK]]],
      ['3. a huge place, then a name in the same list (froze inside the reader)', [[`zz[${HUGE}]`, MARK], ['zz[a]', MARK]]],
      ['4. the same after a plain name sent twice', [['f9_zz', 'one'], ['f9_zz', 'two'], [`f9_zz[${HUGE}]`, MARK], ['f9_zz[a]', MARK]]],
      ['5. on names the form really has', [[`fullName[${HUGE}]`, MARK], ['fullName[a]', MARK], ['email[]', MARK], ['consentContact[x]', MARK]]],
    ];
    for (const [what, extra] of shapes) {
      for (const [where, parts] of [['at the end of the form', [...FORM, ...extra]], ['at the start of the form', [...extra, ...FORM]]]) {
        const name = `${what}, ${where}`;
        const plain = await intake(`${name}: the same form without the bracketed field`, parts.filter(([n]) => !hasBracket(n)));
        assert.equal(plain.status, 200, `${name}: the form without the bracketed field is an ordinary, complete form`);
        const got = await intake(name, parts);
        assert.equal(got.status, 200, name);
        assert.equal(got.text, plain.text, `${name}: the same thank-you page`);
        assert.deepEqual(got.form, plain.form, `${name}: the route hands on the same form — same names, same order, same values`);
        assert.equal(got.form.inherits, 'nothing');
        assert.equal(got.form.isProxy, false);
        assert.ok(got.form.names.every((n) => !hasBracket(n)) && !got.form.names.includes('zz'), `${name}: nothing of the bracketed field is in the form`);
        assert.deepEqual(got.files, ['intake-submission.json'], `${name}: the intake file is stored`);
        assert.equal(got.storedBytes, plain.storedBytes, `${name}: the stored intake file is the ordinary size`);
        assert.ok(got.storedBytes > 500 && got.storedBytes < 4000, `${name}: about 1 KB, not megabytes (it is ${got.storedBytes} bytes)`);
        assert.deepEqual(got.storedFields, plain.storedFields, `${name}: and holds the same answers`);
        assert.equal(got.staffNoteBytes, plain.staffNoteBytes, `${name}: the note for staff is the same size`);
        assert.deepEqual(got.logs, plain.logs, `${name}: the same log lines — none about the field`);
        assert.ok(!JSON.stringify(got).includes(MARK), `${name}: the field's value is in no answer, no stored file and no log line`);
        const next = await send('routes', 'GET', '/lead/new');
        assertAnswered(next, `${name}: the next visitor's form page`);
        assert.equal(next.status, 200);
      }
    }

    // A bracketed name is not an answer: a form with answers missing gets the same page with or without it.
    const short = FORM.filter(([n]) => n !== 'phone' && n !== 'consentStorage');
    const plain = await intake('answers missing', short);
    const odd = await intake('answers missing, and bracketed fields', [...short, ['phone[0]', '+1 555 0100'], ['consentStorage[]', 'on'], [`zz[${HUGE}]`, MARK], ['zz[a]', MARK]]);
    assert.equal(plain.status, 400);
    assert.ok(plain.text.includes('Contact number is required.') && plain.text.includes('Permission to store information checkbox must be accepted.'));
    assert.equal(odd.status, 400, 'the same answers are still missing');
    assert.equal(odd.text, plain.text, 'the same page, word for word');
    assert.deepEqual(odd.files, [], 'nothing is stored');
  });

  test('C2. /lead/new, as before: ordinary forms are handed on unchanged — the order, every value, a name sent twice, the files', async () => {
    await seenBy('routes');
    const got = await intake('a complete form with one plain name sent twice', [...FORM, ['f9_note', 'one'], ['f9_note', 'two'], ['zz', '']]);
    assert.equal(got.status, 200);
    assert.ok(got.text.includes('Thank you, Made.'), 'the thank-you page');
    assert.deepEqual(got.form.names, [...FORM.map(([n]) => n), 'f9_note', 'zz'], 'the names in the order the form sent them');
    assert.deepEqual(got.form.values, [...FORM.map(([, v]) => v), ['one', 'two'], ''], 'every value; the name sent twice is a list of both');
    assert.equal(got.form.inherits, 'nothing', 'the body inherits nothing, as the upload reader makes it');
    assert.equal(got.form.isProxy, false, 'and is the plain object itself');
    assert.deepEqual(got.storedFields.f9_note, ['one', 'two']);
    assert.deepEqual(Object.keys(got.storedFields), [...FORM.map(([n]) => n).filter((n) => !n.startsWith('consent')), 'f9_note', 'zz'], 'the stored intake file holds the answers in the same order');
    assert.ok(got.storedBytes > 500 && got.storedBytes < 4000, `an ordinary intake file is about 1 KB (it is ${got.storedBytes} bytes)`);
    assert.deepEqual(got.logs, ['[Intake] Acknowledgement emailed to made.up.person@example.invalid']);

    const withFile = await send('routes', 'POST', '/lead/new', { parts: [...FORM, ['refusalLetterFile', PDF], ['f9LetterFile', { filename: 'made-up-notes.exe' }]] });
    assertAnswered(withFile, 'a complete form with an accepted file and a not-accepted one');
    assert.equal(withFile.status, 200);
    const seen = (await seenBy('routes')).seen;
    assert.deepEqual(seen.filter((e) => e.what === 'form')[0].files, ['refusalLetterFile=made-up-letter.pdf']);
    assert.deepEqual(seen.filter((e) => e.what === 'form')[0].body.names, [...FORM.map(([n]) => n), '_rejectedUploads'], 'the dropped file is named where it stood');
    assert.deepEqual(seen.filter((e) => e.what === 'stored').map((e) => [e.filename, e.filename === 'refusal-letter.pdf' ? e.bytes : 'n/a']), [['refusal-letter.pdf', 14], ['intake-submission.json', 'n/a']]);

    const short = await intake('answers missing', FORM.filter(([n]) => n !== 'phone'));
    assert.equal(short.status, 400);
    assert.ok(short.text.includes('Contact number is required.'));
    assert.deepEqual(short.files, [], 'nothing is stored');

    const refused = await send('routes', 'POST', '/lead/new', { parts: [...FORM, ['surprise', PDF]] });
    assertAnswered(refused, 'a file the form does not have');
    assert.equal(refused.status, 400);
    assert.ok(refused.text.includes('There was a problem with your upload'), 'the upload-problem page, as before');
    assert.deepEqual((await seenBy('routes')).logs, ['[Lead] /lead/new upload error: LIMIT_UNEXPECTED_FILE'], 'and its one log line, as before');
  });

  const portal = (query, parts) => send('routes', 'POST', `/client/${CASE}/document/${ITEM}/upload${query}`, { parts });
  const documents = (query, parts) => send('routes', 'POST', `/documents/${CASE}/upload/${ITEM}${query}`, { parts });
  const SHAPES = [
    ['a huge place in a list', [[`zz[${HUGE}]`, MARK]]],
    ['a million places', [['zz[1000000]', MARK]]],
    ['a huge place, then a name in the same list', [[`zz[${HUGE}]`, MARK], ['zz[a]', MARK]]],
    ['the same after a plain name sent twice', [['zz', '1'], ['zz', '2'], [`zz[${HUGE}]`, MARK], ['zz[a]', MARK]]],
  ];
  const SAVED_ONCE = [{ what: 'code check', code: 'right' }, { what: 'document saved', itemId: ITEM, caseRef: CASE, name: 'made-up-letter.pdf', text: 'made-up letter' }, { what: 'document marked', itemId: ITEM }];
  /** Each case [name, how (the address's query, or the headers), parts, status, answer, what reached the stand-ins, log lines]: all as stated. */
  async function eachCase(sendTo, cases) {
    await seenBy('routes');
    for (const [name, how, parts, status, body, seen, logs] of cases) {
      const out = await sendTo(how, parts);
      assertAnswered(out, name);
      assert.equal(out.status, status, name);
      assert.deepEqual(jsonOf(out), body, name);
      const got = await seenBy('routes');
      assert.deepEqual(got.seen, seen, `${name}: what was checked and saved`);
      assert.deepEqual(got.logs, logs, `${name}: the log lines`);
    }
  }

  test('C3. the portal upload (the code check runs BEFORE its reader): a stranger with no code is refused at once, whatever the form holds', async () => {
    const cases = [];
    for (const [what, extra] of SHAPES) {
      cases.push([`no code: ${what}`, '', [...extra, FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []]);
      cases.push([`no code, no file: ${what}`, '', extra, 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []]);
    }
    // The code field itself, bracketed: not a code.
    cases.push(['the right code inside bracketed names', '', [[`t[${HUGE}]`, CODE], ['t[a]', CODE], ['t[]', CODE], FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []]);
    await eachCase(portal, cases);
  });

  test('C4. the portal upload with the right code: the bracketed fields count as not sent — the file is saved once, at once', async () => {
    await eachCase(portal, SHAPES.map(([what, extra]) => [`the right code in the address: ${what}`, `?t=${CODE}`, [...extra, FILE, ...extra], 200, SAVED, SAVED_ONCE, []]));
  });

  test('C5. the portal upload: the page\'s own request, the code as a form field (no longer read), a wrong code, no file, a wrong kind of file', async () => {
    await eachCase(portal, [
      ['the page\'s own request: the code in the address, the file and nothing else', `?t=${CODE}`, [FILE], 200, SAVED, SAVED_ONCE, []],
      ['the code as a plain form field', '', [['t', CODE], FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []],
      ['the code as a plain form field after the file, with other plain fields', '', [A, FILE, ['t', CODE], Z], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []],
      ['the code in the address, the file and other plain fields', `?t=${CODE}`, [A, FILE, ['t', CODE], Z], 200, SAVED, SAVED_ONCE, []],
      ['no code', '', [FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []],
      ['a wrong code', '?t=made-up-wrong-code', [FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'wrong' }], []],
      ['a wrong code as a form field', '', [['t', 'made-up-wrong-code'], FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'none' }], []],
      ['the right code, no file', `?t=${CODE}`, [A], 400, NO_FILE, [{ what: 'code check', code: 'right' }], []],
      ['the right code, a file of a kind not allowed', `?t=${CODE}`, [['file', { filename: 'made-up.exe' }]], 400, { success: false, error: 'File type ".exe" is not allowed.' }, [{ what: 'code check', code: 'right' }], []],
      ['the right code, a second file', `?t=${CODE}`, [FILE, FILE], 400, { success: false, error: 'There was a problem with that upload — please try again.' }, [{ what: 'code check', code: 'right' }], ['[/client upload] multer error: LIMIT_UNEXPECTED_FILE']],
    ]);
  });

  test('C6. the documents upload with a right code: the bracketed fields count as not sent — the file is saved once, at once', async () => {
    await eachCase(documents, SHAPES.map(([what, extra]) => [`a right code: ${what}`, `?t=${CODE}`, [...extra, FILE, ...extra], 200, SAVED, SAVED_ONCE, []]));
  });

  test('C7. the documents upload, as before: the page\'s own request, no code, the code as a form field, a wrong code, no file', async () => {
    await eachCase(documents, [
      ['the page\'s own request: the code in the address, the file and nothing else', `?t=${CODE}`, [FILE], 200, SAVED, SAVED_ONCE, []],
      ['no code (the gate is before the reader)', '', [FILE], 401, NOT_SIGNED_IN, [{ what: 'code check', code: 'none' }], []],
      ['no code and bracketed fields (the gate is before the reader: they are never read)', '', [...SHAPES[2][1], FILE], 401, NOT_SIGNED_IN, [{ what: 'code check', code: 'none' }], []],
      ['the code only as a form field (the gate reads the address)', '', [['t', CODE], FILE], 401, NOT_SIGNED_IN, [{ what: 'code check', code: 'none' }], []],
      ['a wrong code', '?t=made-up-wrong-code', [FILE], 403, ACCESS_DENIED, [{ what: 'code check', code: 'wrong' }], []],
      ['a right code, no file', `?t=${CODE}`, [A], 400, NO_FILE, [{ what: 'code check', code: 'right' }], []],
      ['a right code, a second file', `?t=${CODE}`, [FILE, FILE], 400, { success: false, error: 'There was a problem with that upload — please try again.' }, [{ what: 'code check', code: 'right' }], ['[DocForm upload] multer error: LIMIT_UNEXPECTED_FILE']],
    ]);
  });

  const SHEET = ['sheet', { filename: 'made-up-answers.xlsx', data: 'made-up sheet' }];
  const staffCookie = () => ({ cookie: `tdot_staff=${createStaffToken(STAFF)}` });
  const sheetUpload = (headers, parts) => send('routes', 'POST', '/admin/client-ids/backfill/upload', { parts, headers });
  const attachment = (headers, parts) => send('routes', 'POST', `/api/leads/${LEAD}/attachments`, { parts, headers });
  const SHEET_SAVED = [{ what: 'sheet saved', name: 'made-up-answers.xlsx', text: 'made-up sheet' }];
  const ATTACHED = [{ what: 'attachment saved', leadId: LEAD, by: STAFF.email, name: 'made-up-letter.pdf', text: 'made-up letter' }];

  test('C8. the two upload routes in src/server.js (staff, signed in): the bracketed fields count as not sent — saved at once', async () => {
    const a = await appOf('routes');
    assert.deepEqual(a.ready.lifted, { sheet: true, attachment: true }, 'both routes are where they were in src/server.js');
    await eachCase(sheetUpload, SHAPES.map(([what, extra]) => [`the check-list upload: ${what}`, staffCookie(), [...extra, SHEET, ...extra], 202, { ok: true, jobId: 'made-up-job', sheetFile: 'made-up-sheet.xlsx', state: 'running' }, SHEET_SAVED, []]));
    await eachCase(attachment, SHAPES.map(([what, extra]) => [`a staff attachment: ${what}`, staffCookie(), [...extra, FILE, ...extra], 200, { ok: true }, ATTACHED, []]));
  });

  test('C9. the two upload routes in src/server.js, as before: the pages\' own requests, and not signed in', async () => {
    const a = await appOf('routes');
    assert.deepEqual(a.ready.lifted, { sheet: true, attachment: true }, 'both routes are where they were in src/server.js');
    await eachCase(sheetUpload, [
      ['the check-list page\'s own request: the file and nothing else', staffCookie(), [SHEET], 202, { ok: true, jobId: 'made-up-job', sheetFile: 'made-up-sheet.xlsx', state: 'running' }, SHEET_SAVED, []],
      ['the check list with plain fields around it', staffCookie(), [A, SHEET, Z], 202, { ok: true, jobId: 'made-up-job', sheetFile: 'made-up-sheet.xlsx', state: 'running' }, SHEET_SAVED, []],
      ['a file that is not a sheet', staffCookie(), [['sheet', PDF]], 400, { ok: false, error: 'Choose the answered check list (.xlsx) first.' }, [], []],
    ]);
    await eachCase(attachment, [
      ['the attach page\'s own request: the file and nothing else', staffCookie(), [FILE], 200, { ok: true }, ATTACHED, []],
      ['not signed in (refused before the reader: bracketed fields are never read)', {}, [...SHAPES[2][1], FILE], 401, { error: 'Sign in with Monday to attach files.', loginUrl: '/q/auth/monday' }, [], []],
      ['a second file', staffCookie(), [FILE, FILE], 400, { error: 'There was a problem with that upload — please try again.' }, [], []],
    ]);
  });

  test('C10. every upload reader made anywhere in src/ sits inside the helper', () => {
    const SRC = path.join(ROOT, 'src');
    const files = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!e.name.startsWith('_backup_')) walk(path.join(dir, e.name)); } else if (e.name.endsWith('.js')) files.push(path.join(dir, e.name));
      }
    })(SRC);
    const made = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      if (!/require\((['"`])multer\1\)/.test(text)) continue;
      for (const m of text.matchAll(/\.(single|array|fields|any|none)\(/g)) {
        const before = text.slice(0, m.index);
        const at = before.lastIndexOf('flatFormFields(');
        // Inside the helper's call: the nearest "flatFormFields(" before it is in the same statement.
        made.push({ where: `src/${path.relative(SRC, f).split(path.sep).join('/')}:${before.split('\n').length}`, wrapped: at >= 0 && !before.slice(at).includes(';') });
      }
    }
    assert.deepEqual(made.filter((m) => !m.wrapped).map((m) => m.where), [], 'an upload reader made without flatFormFields(...) lets bracketed names through again');
    const where = made.map((m) => m.where.replace(/:\d+$/, ''));
    for (const [file, n] of [['src/routes/phase2.js', 1], ['src/routes/clientPortal.js', 1], ['src/routes/documentUploadForm.js', 1], ['src/server.js', 2]]) {
      assert.equal(where.filter((w) => w === file).length, n, `${file}: its ${n === 1 ? 'upload reader is' : `${n} upload readers are`} found by this test`);
    }
  });
}
