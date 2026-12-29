'use strict';
/**
 * Odd requests: six places where a request of an unusual SHAPE did harm, and what each one answers now.
 *
 *   1. POST /lead/new (the public intake form). A form field named "_rejectedUploads", placed before a file of a
 *      kind we do not accept, made the upload filter throw inside the upload parser. Nothing catches a throw there:
 *      src/server.js logs it and STOPS THE WHOLE APP. The same field placed after the file added made-up names to
 *      the list of dropped files that staff read. Now the filter keeps its list on the request itself and the form
 *      cannot touch it.
 *   2. POST /q/:caseRef/reply-flag. A client with a right code could "reply" to a flag named "__proto__" or
 *      "constructor": the reply was written onto an object every part of the app shares, and showed on other cases.
 *      Now only a key the flags file itself holds is a flag; anything else is the 404 the route already had.
 *   3. POST /q/:caseRef/save (and submit, submit-all). Answers the app cannot read were WRITTEN to the client's file
 *      and only then refused with a 500. Now the same 500, with the same words, and nothing is written.
 *   4. POST /admin/case-notes/:caseRef. A leadId that cannot be made text was never answered. Now it counts as
 *      missing: the 401 (not signed in) or the 400 (signed in) the route already had.
 *   5. POST /d/:caseRef/review/:itemId/status. A rework whose note is not text was never answered. Now the 400
 *      "notes are required for rework" the route already had.
 *   6. GET /documents, GET /admin/consultations, GET /admin/consultation/:leadId. A query value of an unusual shape
 *      (?ref=a&ref=b, ?tab[toString]=1) was a bare 500. Now each is read as the route reads an empty value.
 *
 * No new words and no new status anywhere: every answer below is one the route gave before, for a missing value.
 *
 * Offline: the real routers on throw-away apps on 127.0.0.1, every outside service replaced by a stand-in. The real
 * server is never started. Every case number, row id, name and code below is made up. Fault 1 can stop a process, so
 * it runs in a CHILD process this file starts, watches and stops. Every request has a time limit (ANSWER_WITHIN_MS;
 * CHILD_ANSWER_MS for the child), so on the code before the fix these tests FAIL by that limit, or by the child's
 * exit, and never hang the run.
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHILD_ENV = 'ODD_REQUEST_FAULTS_CHILD';       // set → this file is the throw-away intake app, not the tests
const CHILD_LIFE_MS = 120000;                       // the child stops by itself after this, whatever happens

if (process.env[CHILD_ENV]) intakeChild(process.env[CHILD_ENV]);
else tests();

/* ══ The child: the real /lead/new route on a throw-away app. Mode "filter-throws": the upload filter's own helper throws. ══ */

function intakeChild(mode) {
  const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  // What src/server.js does with an uncaught exception: it logs it and stops the process with code 1.
  process.on('uncaughtException', (err) => { say({ ev: 'uncaught', message: String(err && err.message) }); process.exit(1); });
  process.stdin.on('end', () => process.exit(0));   // the test process is gone
  process.stdin.resume();
  setTimeout(() => process.exit(3), CHILD_LIFE_MS);
  console.log = console.warn = console.error = () => {};

  const express = require('express');
  const intake = require('../src/services/intakeFormService');
  // The stand-in for everything behind the route: it records the form it was handed and answers a fixed page.
  const seen = [];
  intake.processIntakeSubmission = async (body, files) => {
    seen.push({
      keys: Object.keys(body),
      hasList: Object.prototype.hasOwnProperty.call(body, '_rejectedUploads'),
      rejected: body._rejectedUploads === undefined ? null : body._rejectedUploads,
      files: Object.keys(files || {}).map((k) => `${k}=${files[k].map((f) => f.originalname).join(',')}`),
    });
    return { ok: true, html: 'RECEIVED' };
  };
  if (mode === 'filter-throws') {
    require('../src/utils/uploadFilename').decodeUploadFilename = () => { throw new Error('a made-up failure inside the upload filter'); };
  }
  const app = express();
  app.use(express.json());
  app.get('/__seen', (_req, res) => res.json(seen));
  app.use('/', require('../src/routes/phase2'));
  const server = app.listen(0, '127.0.0.1', () => say({ ev: 'ready', port: server.address().port }));
}

/* ══ The tests ══ */

function tests() {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const http = require('http');
  const { spawn } = require('child_process');
  const express = require('express');
  const cookieParser = require('cookie-parser');

  const svc           = require('../src/services/htmlQuestionnaireService');
  const oneDrive      = require('../src/services/oneDriveService');
  const qReview       = require('../src/services/htmlQuestionnaireReviewService');
  const pdfService    = require('../src/services/questionnairePdfService');
  const reviewFormSvc = require('../src/services/documentReviewFormService');
  const updates       = require('../src/services/updatesService');
  const caseNotes     = require('../src/routes/caseNotesRoutes');
  const { createStaffToken } = require('../src/middleware/staffAuth');

  const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const NO_NETWORK = path.join(__dirname, 'helpers', 'noNetwork.js');

  const ANSWER_WITHIN_MS = 1500;       // one request to an app in this process
  const CHILD_ANSWER_MS  = 6000;       // one request to the child (a busy machine is allowed for)
  const CHILD_READY_MS   = 45000;      // the child loads the real router before it listens

  // All made up.
  const CASE   = '2026-ZZ-901';
  const OTHER  = '2026-ZZ-902';
  const ITEM   = '700000001';
  const DOC    = '700000002';
  const LEAD   = '700000111';
  const CLIENT = 'Made Up Person';
  const CODE   = `made-up-code-${'ab12'.repeat(4)}`;
  const STAFF  = { id: '700000777', name: 'Made Up Staff', email: 'made.up.staff@example.invalid' };
  const KEY1   = 'personal_details__family_name';
  const KEY2   = 'personal_details__given_name';

  const NOT_FOUND     = { error: 'Flag not found for this field.' };                                             // htmlQuestionnaireForm.js, reply-flag
  const NOTES_401     = 'Sign in with Monday to add notes.';                                                    // caseNotesRoutes.js post()
  const NOTES_400     = 'Nothing was saved: the consultation is missing. Reload the page.';                     // caseNotesRoutes.js post()
  const REWORK_400    = { ok: false, error: 'notes are required for rework' };                                  // documentReviewForm.js
  const BARE_500      = 'Internal server error';

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Waits for `p`, but no longer than `ms` (the timer is cleared, so it never holds the test process open). */
  const within = (p, ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); p.then(() => { clearTimeout(t); resolve(); }); });
  const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
  const undo = (list) => () => list.slice().reverse().forEach((f) => f());

  /** console.log / warn / error are captured (and kept off the test output) until restore(). */
  function quiet() {
    const o = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    for (const k of Object.keys(o)) console[k] = (...a) => lines.push(a.map(String).join(' '));
    return { lines, restore: () => Object.assign(console, o) };
  }

  /**
   * A handler that throws and answers nothing shows here (Express 4 does not catch an async handler). While this
   * watches, it is the ONLY listener: the test runner's own would fail the test with the bare error before the
   * test can say which request was left unanswered. Whatever is seen fails the test (assertAnswered); the
   * runner's listeners are put back by restore().
   */
  function watchUnhandled() {
    const seen = [];
    const h = (e) => seen.push(String(e && e.message));
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', h);
    return { seen, restore: () => { process.removeListener('unhandledRejection', h); for (const l of others) process.on('unhandledRejection', l); } };
  }

  /** One request with a time limit. Resolves either way: answered, or not (and why). */
  function ask(base, method, pathAndQuery, { json, raw, type, headers = {}, limit = ANSWER_WITHIN_MS } = {}) {
    return new Promise((resolve) => {
      const body = raw !== undefined ? raw : (json !== undefined ? JSON.stringify(json) : null);
      const h = { ...headers };
      if (body !== null) { h['content-type'] = type || 'application/json'; h['content-length'] = Buffer.byteLength(body); }
      const out = { answered: false, status: 0, headers: {}, text: '', why: '' };
      let timer = null;
      const req = http.request(base + pathAndQuery, { method, headers: h, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          out.answered = true; out.status = res.statusCode; out.headers = res.headers; out.text = Buffer.concat(chunks).toString('utf8');
          resolve(out);
        });
      });
      timer = setTimeout(() => { out.why = `no answer within ${limit} ms`; req.destroy(); resolve(out); }, limit);
      req.on('error', (e) => { clearTimeout(timer); if (!out.answered && !out.why) out.why = `the connection was cut (${e.code || e.message})`; resolve(out); });
      req.end(body === null ? undefined : body);
    });
  }
  const jsonOf = (out) => { try { return JSON.parse(out.text); } catch (_) { return undefined; } };

  /** Answered — or the test fails saying what happened instead (never the request body, never a code). */
  function assertAnswered(out, name, watch) {
    const threw = watch && watch.seen.length ? ` — the handler threw "${watch.seen[0]}" and answered nothing (the browser waits with no page)` : '';
    assert.ok(out.answered, `${name}: ${out.why}${threw}`);
    if (watch) assert.deepEqual(watch.seen, [], `${name}: no handler throws`);
  }

  /** Runs `fn` against a throw-away app on 127.0.0.1; the listener is closed afterwards, open requests included. */
  async function withApp(mount, fn) {
    const app = express();
    mount(app);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${server.address().port}`); }
    finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  }

  /** OneDrive as the questionnaire sees it: files by name, in memory. Every call is recorded in order. */
  function storage(files = {}, { failUpload = false } = {}) {
    const store = new Map(Object.entries(files));
    const calls = [];
    const restore = undo([
      stub(oneDrive, 'readFile', async ({ filename }) => { calls.push(`read ${filename}`); return store.has(filename) ? Buffer.from(store.get(filename), 'utf8') : null; }),
      stub(oneDrive, 'ensureClientFolder', async () => { calls.push('folder'); return {}; }),
      stub(oneDrive, 'uploadFile', async ({ filename, buffer }) => {
        calls.push(`write ${filename}`);
        if (failUpload) throw new Error('a made-up storage failure');
        store.set(filename, buffer.toString('utf8'));
        return {};
      }),
    ]);
    return { store, calls, writes: () => calls.filter((c) => !c.startsWith('read ')), restore };
  }

  /** The code check: the made-up code is right for every made-up case, anything else is refused as today. */
  function access() {
    return stub(svc, 'validateAccess', async (caseRef, token) => {
      if (!caseRef || !token) throw new Error('Missing case reference or access token.');
      if (token !== CODE) throw new Error('Invalid or expired access token.');
      return { itemId: ITEM, clientName: CLIENT, accessToken: CODE, formFiles: { primary: 'made-up-form.html' } };
    });
  }

  const qApp = (app) => { app.use(express.json()); app.use(cookieParser()); app.use('/q', require('../src/routes/htmlQuestionnaireForm')); };

  /* ── 1. POST /lead/new ─────────────────────────────────────────────────── */

  /** A multipart body. A part is [name, text] or [name, { filename, data }]. */
  function multipart(parts) {
    const boundary = '----made-up-boundary-0123456789';
    const chunks = [];
    for (const [name, v] of parts) {
      if (v && typeof v === 'object') {
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${v.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'), Buffer.from(v.data || 'made-up file', 'utf8'), Buffer.from('\r\n'));
      } else {
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${v}\r\n`, 'utf8'));
      }
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { raw: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
  }
  const BAD_FILE  = ['refusalLetterFile', { filename: 'made-up-notes.exe' }];
  const BAD_FILE2 = ['f9LetterFile', { filename: 'made-up-sheet.docx' }];
  const GOOD_FILE = ['refusalLetterFile', { filename: 'made-up-letter.pdf' }];

  /**
   * Starts this file again as the throw-away intake app (a CHILD process), hands `fn` its address, and stops it.
   * ctx.state.exit is set the moment the child stops by itself.
   */
  async function withIntakeChild(mode, fn) {
    const env = { ...process.env, [CHILD_ENV]: mode };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--require', NO_NETWORK, __filename], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const state = { port: 0, uncaught: null, exit: undefined };
    let onReady, onGone, buf = '';
    const ready = new Promise((r) => { onReady = r; });
    const gone = new Promise((r) => { onGone = r; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        let m = null;
        try { m = JSON.parse(buf.slice(0, i)); } catch (_) { m = null; }
        buf = buf.slice(i + 1);
        if (m && m.ev === 'ready') { state.port = m.port; onReady(true); }
        if (m && m.ev === 'uncaught') state.uncaught = m.message;
      }
    });
    child.on('error', () => { state.exit = state.exit || { code: null }; onGone(); onReady(false); });
    child.on('exit', (code) => { state.exit = { code }; onGone(); onReady(false); });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => onReady(false), CHILD_READY_MS);
    try {
      const ok = await ready;
      assert.ok(ok, `the throw-away intake app did not start within ${CHILD_READY_MS} ms${state.exit ? ` (it stopped with exit code ${state.exit.code})` : ''}`);
      const base = `http://127.0.0.1:${state.port}`;
      const ctx = { state, gone, base };
      ctx.post = (parts) => { const m = multipart(parts); return ask(base, 'POST', '/lead/new', { raw: m.raw, type: m.type, limit: CHILD_ANSWER_MS }); };
      ctx.postJson = (body) => ask(base, 'POST', '/lead/new', { json: body, limit: CHILD_ANSWER_MS });
      ctx.seen = async () => jsonOf(await ask(base, 'GET', '/__seen', { limit: CHILD_ANSWER_MS })) || [];
      return await fn(ctx);
    } finally {
      clearTimeout(timer);
      if (state.exit === undefined) child.kill('SIGKILL');
      await within(gone, 5000);
      child.stdin.destroy();
    }
  }

  /** The request was answered AND the app is still running — or the test fails saying which it was. */
  async function assertStillServing(ctx, out, name) {
    if (!out.answered) await within(ctx.gone, 2000);
    const stopped = ctx.state.exit !== undefined;
    assert.ok(!stopped, `${name}: the app process STOPPED (exit code ${stopped ? ctx.state.exit.code : ''})`
      + (ctx.state.uncaught ? ` on an uncaught "${ctx.state.uncaught}"` : '') + ' — one form cut off every other visitor until the app restarted');
    assert.ok(out.answered, `${name}: ${out.why}`);
  }

  test('1. the server still stops on an uncaught exception — which is why the upload filter must never throw', () => {
    assert.ok(/process\.on\('uncaughtException', \(err\) => \{\n[^\n]*\n\s*process\.exit\(1\);\n\}\);/.test(SERVER_SRC),
      'src/server.js: an uncaught exception is logged and the process exits with code 1 (the child above does the same)');
  });

  test('1a. /lead/new: a form field named _rejectedUploads before a not-accepted file is answered — the app keeps running', async () => {
    for (const field of ['_rejectedUploads', '_rejectedUploads[x]', '_rejectedUploads[0][y]']) {
      await withIntakeChild('plain', async (ctx) => {
        const name = `field "${field}" then a not-accepted file`;
        const out = await ctx.post([['fullName', CLIENT], [field, 'made-up-name.pdf'], BAD_FILE, ['email', 'made.up.person@example.invalid']]);
        await assertStillServing(ctx, out, name);
        assert.equal(out.status, 200, name);
        assert.equal(out.text, 'RECEIVED', `${name}: the form goes through like any other`);
        const page = await ask(ctx.base, 'GET', '/lead/new', { limit: CHILD_ANSWER_MS });
        await assertStillServing(ctx, page, `${name}: the next visitor's form page`);
        assert.equal(page.status, 200, `${name}: the next visitor gets the form`);
        const seen = await ctx.seen();
        assert.equal(seen.length, 1, name);
        assert.deepEqual(seen[0].rejected, ['made-up-notes.exe'], `${name}: staff are told of the one file that was dropped, and of nothing the form typed`);
        assert.deepEqual(seen[0].keys, ['fullName', '_rejectedUploads', 'email'], `${name}: the list sits where the file stood, as for any form with a dropped file`);
      });
    }
  });

  test('1b. /lead/new: the names of dropped files come only from the upload filter — never from a form field', async () => {
    await withIntakeChild('plain', async (ctx) => {
      const cases = [
        { name: 'the field AFTER the not-accepted file', send: () => ctx.post([['fullName', CLIENT], BAD_FILE, ['_rejectedUploads', 'made-up-name.pdf'], ['email', 'x']]), rejected: ['made-up-notes.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'the field as a list AFTER the not-accepted file', send: () => ctx.post([['fullName', CLIENT], BAD_FILE, ['_rejectedUploads[]', 'made-up-name.pdf'], ['email', 'x']]), rejected: ['made-up-notes.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'an empty field BEFORE the not-accepted file', send: () => ctx.post([['_rejectedUploads', ''], ['fullName', CLIENT], BAD_FILE, ['email', 'x']]), rejected: ['made-up-notes.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'the field as a list BEFORE the not-accepted file', send: () => ctx.post([['_rejectedUploads[]', 'made-up-name.pdf'], ['fullName', CLIENT], BAD_FILE, ['email', 'x']]), rejected: ['made-up-notes.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'the field between two not-accepted files', send: () => ctx.post([['fullName', CLIENT], BAD_FILE, ['_rejectedUploads', 'made-up-name.pdf'], BAD_FILE2, ['email', 'x']]), rejected: ['made-up-notes.exe', 'made-up-sheet.docx'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'the field, no file at all', send: () => ctx.post([['fullName', CLIENT], ['_rejectedUploads', 'made-up-name.pdf'], ['email', 'x']]), rejected: null, keys: ['fullName', 'email'] },
        { name: 'the field as a list, no file at all', send: () => ctx.post([['fullName', CLIENT], ['_rejectedUploads[]', 'made-up-name.pdf'], ['email', 'x']]), rejected: null, keys: ['fullName', 'email'] },
        { name: 'the field with an accepted file', send: () => ctx.post([['fullName', CLIENT], ['_rejectedUploads', 'made-up-name.pdf'], GOOD_FILE, ['email', 'x']]), rejected: null, keys: ['fullName', 'email'], files: ['refusalLetterFile=made-up-letter.pdf'] },
        { name: 'the form sent as JSON with the list in it', send: () => ctx.postJson({ fullName: CLIENT, _rejectedUploads: ['made-up-name.pdf'], email: 'x' }), rejected: null, keys: ['fullName', 'email'] },
        // A plain name sent twice is still a list of the form's own making, and it still reaches the upload filter
        // (the "[]" spelling above counts as not sent since src/utils/flatFormFields.js).
        { name: 'the field sent twice (a list) BEFORE the not-accepted file', send: () => ctx.post([['_rejectedUploads', 'made-up-name.pdf'], ['_rejectedUploads', 'made-up-other.pdf'], ['fullName', CLIENT], BAD_FILE, ['email', 'x']]), rejected: ['made-up-notes.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'the field sent twice (a list), no file at all', send: () => ctx.post([['fullName', CLIENT], ['_rejectedUploads', 'made-up-name.pdf'], ['_rejectedUploads', 'made-up-other.pdf'], ['email', 'x']]), rejected: null, keys: ['fullName', 'email'] },
      ];
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        const out = await c.send();
        await assertStillServing(ctx, out, c.name);
        assert.equal(out.status, 200, c.name);
        const seen = (await ctx.seen())[i];
        assert.ok(seen, `${c.name}: the form reached the intake service`);
        assert.deepEqual(seen.rejected, c.rejected, `${c.name}: the list of dropped files holds only what the filter dropped`);
        assert.equal(seen.hasList, c.rejected !== null, `${c.name}: no list at all when nothing was dropped`);
        assert.deepEqual(seen.keys, c.keys, `${c.name}: the form's fields, in order`);
        assert.deepEqual(seen.files, c.files || [], c.name);
      }
    });
  });

  test('1c. /lead/new: ordinary forms are handed on exactly as before (dropped file named where it stood; none → no list)', async () => {
    await withIntakeChild('plain', async (ctx) => {
      const cases = [
        { name: 'one not-accepted file in the middle of the form', parts: [['fullName', CLIENT], ['phone', '+1 555 0100'], BAD_FILE, ['email', 'x'], ['notes', 'y']], rejected: ['made-up-notes.exe'], keys: ['fullName', 'phone', '_rejectedUploads', 'email', 'notes'] },
        { name: 'two not-accepted files', parts: [['fullName', CLIENT], BAD_FILE, ['email', 'x'], BAD_FILE2, ['notes', 'y']], rejected: ['made-up-notes.exe', 'made-up-sheet.docx'], keys: ['fullName', '_rejectedUploads', 'email', 'notes'] },
        { name: 'a not-accepted file whose name has an accent', parts: [['fullName', CLIENT], ['refusalLetterFile', { filename: 'résumé inventé.exe' }], ['email', 'x']], rejected: ['résumé inventé.exe'], keys: ['fullName', '_rejectedUploads', 'email'] },
        { name: 'an accepted file and a not-accepted one', parts: [['fullName', CLIENT], GOOD_FILE, BAD_FILE2, ['email', 'x']], rejected: ['made-up-sheet.docx'], keys: ['fullName', '_rejectedUploads', 'email'], files: ['refusalLetterFile=made-up-letter.pdf'] },
        { name: 'an accepted file only', parts: [['fullName', CLIENT], GOOD_FILE, ['email', 'x']], rejected: null, keys: ['fullName', 'email'], files: ['refusalLetterFile=made-up-letter.pdf'] },
        { name: 'no file', parts: [['fullName', CLIENT], ['email', 'x']], rejected: null, keys: ['fullName', 'email'] },
      ];
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        const out = await ctx.post(c.parts);
        await assertStillServing(ctx, out, c.name);
        assert.equal(out.status, 200, c.name);
        assert.equal(out.text, 'RECEIVED', c.name);
        const seen = (await ctx.seen())[i];
        assert.deepEqual(seen.rejected, c.rejected, c.name);
        assert.equal(seen.hasList, c.rejected !== null, c.name);
        assert.deepEqual(seen.keys, c.keys, `${c.name}: the fields in the order the form sent them`);
        assert.deepEqual(seen.files, c.files || [], c.name);
      }
    });
  });

  test('1d. /lead/new: a throw of any kind inside the upload filter means "file not accepted" — the app keeps running', async () => {
    await withIntakeChild('filter-throws', async (ctx) => {
      const name = 'the filter\'s own helper throws';
      const out = await ctx.post([['fullName', CLIENT], BAD_FILE, ['email', 'x']]);
      await assertStillServing(ctx, out, name);
      assert.equal(out.status, 200, name);
      const good = await ctx.post([['fullName', CLIENT], GOOD_FILE, ['email', 'x']]);
      await assertStillServing(ctx, good, `${name}: the next form`);
      const seen = await ctx.seen();
      assert.deepEqual(seen[0].files, [], `${name}: the file is not accepted`);
      assert.deepEqual(seen[0].keys, ['fullName', 'email'], name);
      assert.deepEqual(seen[1].files, ['refusalLetterFile=made-up-letter.pdf'], `${name}: an accepted file still goes through`);
    });
  });

  /* ── 2. POST /q/:caseRef/reply-flag ─────────────────────────────────────── */

  const flagsName = (caseRef, formKey = 'primary') => `questionnaire-${caseRef}-${formKey}-flags.json`;
  const FLAGS_A = JSON.stringify({ [KEY1]: { label: 'Family name', comment: 'A made-up note.' }, [KEY2]: { label: 'Given name', comment: 'Another made-up note.' } });
  const FLAGS_B = JSON.stringify({ [KEY1]: { label: 'Family name', comment: 'A note for the second made-up case.' } });

  /** Every object the whole app shares that a flag name can reach, by name. */
  function sharedObjects() {
    const out = { 'Object.prototype': Object.prototype, 'Object (the constructor)': Object, 'Function.prototype': Function.prototype };
    for (const k of Object.getOwnPropertyNames(Object.prototype)) {
      const d = Object.getOwnPropertyDescriptor(Object.prototype, k);
      if (typeof d.value === 'function' && d.value !== Object) out[`Object.prototype.${k}`] = d.value;
    }
    return out;
  }
  /** What a reply left on a shared object — and takes it off again at once, so a failing run leaves nothing behind. */
  function takeOffSharedObjects() {
    const found = [];
    for (const [name, obj] of Object.entries(sharedObjects())) {
      for (const k of ['clientReply', 'clientRepliedAt']) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) { found.push(`${name}.${k}`); delete obj[k]; }
      }
    }
    return found;
  }
  const BUILT_IN_NAMES = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__', '__lookupSetter__'];

  test('2a. reply-flag: a name every object answers to is not a flag — 404, nothing saved, nothing left on a shared object, no other case touched', async () => {
    const q = quiet();
    const restoreAccess = access();
    const s = storage({ [flagsName(CASE)]: FLAGS_A, [flagsName(OTHER)]: FLAGS_B });
    const results = [];
    try {
      await withApp(qApp, async (base) => {
        for (const fieldKey of BUILT_IN_NAMES) {
          let out, other, left;
          try {
            out = await ask(base, 'POST', `/q/${CASE}/reply-flag`, { json: { token: CODE, fieldKey, reply: 'A made-up reply.' } });
            other = await ask(base, 'GET', `/q/${OTHER}/flags?t=${CODE}`);
          } finally { left = takeOffSharedObjects(); }
          results.push({ fieldKey, out, other, left });
        }
      });
    } finally { takeOffSharedObjects(); s.restore(); restoreAccess(); q.restore(); }
    for (const { fieldKey, out, other, left } of results) {
      const name = `fieldKey "${fieldKey}"`;
      assertAnswered(out, name);
      assert.deepEqual(left, [], `${name}: the reply was written onto an object the whole app shares`);
      assert.equal(out.status, 404, `${name}: the answer for a flag that is not there`);
      assert.deepEqual(jsonOf(out), NOT_FOUND, name);
      assert.deepEqual(jsonOf(other), { flags: { [KEY1]: { comment: 'A note for the second made-up case.' } } }, `${name}: another case's flags do not show the reply`);
    }
    assert.deepEqual(s.writes(), [], 'nothing is written for any of them');
    assert.equal(s.store.get(flagsName(CASE)), FLAGS_A, 'the case\'s flags file is untouched');
  });

  test('2b. reply-flag: every other request is answered as before (a real flag, an unknown one, a wrong code, a file that holds such a name itself)', async () => {
    const q = quiet();
    const restoreAccess = access();
    const s = storage({ [flagsName(CASE)]: FLAGS_A });
    let left = [];
    try {
      await withApp(qApp, async (base) => {
        const post = (body, caseRef = CASE) => ask(base, 'POST', `/q/${caseRef}/reply-flag`, { json: body });

        let out = await post({ token: CODE, fieldKey: 'no_such_field', reply: 'A made-up reply.' });
        assert.equal(out.status, 404, 'an unknown flag'); assert.deepEqual(jsonOf(out), NOT_FOUND);
        out = await post({ token: 'a-wrong-made-up-code', fieldKey: KEY1, reply: 'A made-up reply.' });
        assert.equal(out.status, 403, 'a wrong code'); assert.deepEqual(jsonOf(out), { error: 'Invalid or expired access token.' });
        out = await post({ token: CODE, fieldKey: KEY1, reply: '   ' });
        assert.equal(out.status, 400, 'an empty reply'); assert.deepEqual(jsonOf(out), { error: 'Reply cannot be empty.' });
        out = await post({ token: CODE, reply: 'A made-up reply.' });
        assert.equal(out.status, 400, 'no fieldKey'); assert.deepEqual(jsonOf(out), { error: 'fieldKey is required.' });
        assert.deepEqual(s.writes(), [], 'none of these writes anything');

        out = await post({ token: CODE, fieldKey: KEY1, reply: '  A made-up reply.  ' });
        assert.equal(out.status, 200, 'a real flag'); assert.deepEqual(jsonOf(out), { ok: true });
        assert.deepEqual(s.writes(), ['folder', `write ${flagsName(CASE)}`], 'a real flag: one write of the flags file');
        const saved = JSON.parse(s.store.get(flagsName(CASE)));
        assert.equal(saved[KEY1].clientReply, 'A made-up reply.', 'the reply is on the flag, trimmed');
        assert.match(saved[KEY1].clientRepliedAt, /^\d{4}-\d\d-\d\dT/, 'with its time');
        assert.deepEqual(saved[KEY2], { label: 'Given name', comment: 'Another made-up note.' }, 'the other flag is as it was');
        assert.ok(q.lines.includes(`[/q/reply-flag] Client replied to flag ${KEY1} for ${CASE}/primary`), 'the route\'s own log line');

        // A flags file that itself holds a key with such a name: that IS a flag of this case, as before.
        for (const own of ['__proto__', 'constructor', 'hasOwnProperty']) {
          s.store.set(flagsName(CASE), `{"${own}":{"comment":"A made-up note."}}`);
          out = await post({ token: CODE, fieldKey: own, reply: 'A made-up reply.' });
          assert.equal(out.status, 200, `the file's own key "${own}"`);
          const kept = JSON.parse(s.store.get(flagsName(CASE)));
          assert.equal(Object.getOwnPropertyDescriptor(kept, own).value.clientReply, 'A made-up reply.', `the file's own key "${own}": the reply is saved on it`);
        }
        s.store.set(flagsName(CASE), `{"${KEY1}":null}`);
        out = await post({ token: CODE, fieldKey: KEY1, reply: 'A made-up reply.' });
        assert.equal(out.status, 404, 'a key the file holds with nothing in it'); assert.deepEqual(jsonOf(out), NOT_FOUND);
        left = takeOffSharedObjects();
      });
    } finally { takeOffSharedObjects(); s.restore(); restoreAccess(); q.restore(); }
    assert.deepEqual(left, [], 'nothing on a shared object');
  });

  /* ── 3. POST /q/:caseRef/save: nothing is written for answers the app cannot read ───────────────── */

  const dataName = (caseRef, formKey = 'primary') => `questionnaire-${caseRef}-${formKey}.json`;
  const GOOD_FIELDS = [
    { section: 'Personal Details', label: 'Family name', key: KEY1, value: 'Person' },
    { section: 'Personal Details', label: 'Given name', key: KEY2, value: '' },
  ];
  const EXISTING = JSON.stringify({ fields: [{ section: 'Personal Details', label: 'Family name', key: KEY1, value: 'Earlier' }], completionPct: 10, savedAt: '2027-01-04T15:00:00.000Z' }, null, 2);
  /** What today's code says for these answers: the error of the very expressions saveFormData runs. */
  function refusalFor(fields, completionPct) {
    try { const filled = fields.filter((f) => f.value && f.value.trim()).length; return String(`${filled}${completionPct}`) && null; }
    catch (e) { return e.message; }
  }
  const UNREADABLE = [
    { name: 'an answer that is null', fields: [null], completionPct: 40 },
    { name: 'a value that is a number', fields: [{ section: 'S', label: 'L', key: 'k', value: 5 }], completionPct: 40 },
    { name: 'a value that is true', fields: [{ section: 'S', label: 'L', key: 'k', value: true }], completionPct: 40 },
    { name: 'a value that is a list', fields: [{ section: 'S', label: 'L', key: 'k', value: ['x'] }], completionPct: 40 },
    { name: 'a value that is an object', fields: [{ section: 'S', label: 'L', key: 'k', value: { a: 1 } }], completionPct: 40 },
    { name: 'a good answer after an unreadable one', fields: [GOOD_FIELDS[0], { section: 'S', label: 'L', key: 'k', value: 7 }], completionPct: 40 },
    { name: 'a percentage that cannot be made text', fields: GOOD_FIELDS, completionPct: { toString: 1 } },
  ];

  function saveWorld(files, opts) {
    const q = quiet();
    const s = storage(files, opts);
    const restore = undo([
      () => q.restore(), s.restore, access(),
      stub(svc, 'syncProgressToMonday', () => {}),
      stub(pdfService, 'scheduleDraftPdf', () => {}),
    ]);
    return { q, s, restore };
  }

  for (const [when, files] of [['over a file already there', { [dataName(CASE)]: EXISTING }], ['as the first save', {}]]) {
    test(`3a. save ${when}: answers the app cannot read are refused with the same 500 and the same words — and NOTHING is written`, async () => {
      const results = [];
      await withApp(qApp, async (base) => {
        for (const u of UNREADABLE) {
          const w = saveWorld(files);
          let out;
          try { out = await ask(base, 'POST', `/q/${CASE}/save`, { json: { token: CODE, formKey: 'primary', fields: u.fields, completionPct: u.completionPct } }); }
          finally { w.restore(); }
          results.push({ u, out, w });
        }
      });
      for (const { u, out, w } of results) {
        const said = refusalFor(u.fields, u.completionPct);
        assert.ok(said, `${u.name}: these answers are ones the app cannot read`);
        assertAnswered(out, u.name);
        assert.deepEqual(w.s.writes(), [], `${u.name}: the client's file was written BEFORE the save was refused`);
        assert.equal(w.s.store.get(dataName(CASE)), files[dataName(CASE)], `${u.name}: the file is as it was`);
        assert.equal(out.status, 500, u.name);
        assert.deepEqual(jsonOf(out), { error: said }, `${u.name}: the words are the ones this save was always refused with`);
        assert.ok(w.q.lines.includes(`[/q] Save error for ${CASE}: ${said}`), `${u.name}: the route's own log line`);
        assert.ok(!w.q.lines.some((l) => l.startsWith('[HtmlQ] Saved ')), `${u.name}: no "Saved" line for a save that was refused`);
      }
    });
  }

  test('3b. save: an ordinary save writes the same file and logs the same line, AFTER the write', async () => {
    const w = saveWorld({ [dataName(CASE)]: EXISTING });
    const order = [];
    const restoreUpload = stub(oneDrive, 'uploadFile', ((inner) => async (a) => { const r = await inner(a); order.push('written'); return r; })(oneDrive.uploadFile));
    const restoreLog = stub(console, 'log', ((inner) => (...a) => { if (String(a[0]).startsWith('[HtmlQ] Saved ')) order.push('logged'); return inner(...a); })(console.log));
    let out;
    try {
      await withApp(qApp, async (base) => {
        out = await ask(base, 'POST', `/q/${CASE}/save`, { json: { token: CODE, formKey: 'primary', fields: GOOD_FIELDS, completionPct: 40 } });
      });
    } finally { restoreLog(); restoreUpload(); w.restore(); }
    assertAnswered(out, 'an ordinary save');
    assert.equal(out.status, 200); assert.deepEqual(jsonOf(out), { ok: true });
    assert.deepEqual(w.s.writes(), ['folder', `write ${dataName(CASE)}`], 'one write of the client\'s file');
    const saved = JSON.parse(w.s.store.get(dataName(CASE)));
    assert.deepEqual(saved.fields, GOOD_FIELDS, 'the answers as sent');
    assert.equal(saved.completionPct, 40);
    assert.deepEqual(Object.keys(saved), ['fields', 'completionPct', 'savedAt'], 'the file\'s shape');
    assert.ok(w.q.lines.includes(`[HtmlQ] Saved 2 fields (1 non-empty) as JSON for ${CASE}/primary (40%)`), 'the "Saved" line, word for word');
    assert.deepEqual(order, ['written', 'logged'], 'the "Saved" line is logged after the write, never before');
  });

  test('3c. save: when the write itself fails, the answer is the storage failure and no "Saved" line is logged', async () => {
    const w = saveWorld({}, { failUpload: true });
    let threw = null;
    try { await svc.saveFormData({ clientName: CLIENT, caseRef: CASE, itemId: ITEM, formKey: 'primary', fields: GOOD_FIELDS, completionPct: 40 }); }
    catch (e) { threw = e; }
    finally { w.restore(); }
    assert.equal(threw && threw.message, 'a made-up storage failure');
    assert.ok(!w.q.lines.some((l) => l.startsWith('[HtmlQ] Saved ')), 'nothing was saved, so nothing says so');
  });

  test('3e. save: unreadable answers over a file recorded on a form this build does not know keep the answer every such save gets (503), nothing written', async () => {
    const UNKNOWN = JSON.stringify({ fields: [{ section: 'S', label: 'L', key: 'k', value: 'Earlier' }], completionPct: 10, savedAt: '2027-01-04T15:00:00.000Z', formFile: '999. Made Up Form - Questionnair - Never.html' });
    const results = [];
    await withApp(qApp, async (base) => {
      for (const u of [{ name: 'ordinary answers', fields: GOOD_FIELDS, completionPct: 40 }, ...UNREADABLE.slice(0, 2)]) {
        const w = saveWorld({ [dataName(CASE)]: UNKNOWN });
        let out;
        try { out = await ask(base, 'POST', `/q/${CASE}/save`, { json: { token: CODE, formKey: 'primary', fields: u.fields, completionPct: u.completionPct } }); }
        finally { w.restore(); }
        results.push({ u, out, w });
      }
    });
    for (const { u, out, w } of results) {
      assertAnswered(out, u.name);
      assert.equal(out.status, 503, `${u.name}: the answer of a save over such a file, whatever the answers look like`);
      assert.equal(out.text, results[0].out.text, `${u.name}: word for word what ordinary answers are told`);
      assert.deepEqual(w.s.writes(), [], `${u.name}: nothing is written`);
    }
  });

  test('3d. submit-all: the one member whose answers cannot be read is not written; the answer is the same 500', async () => {
    // (the case has a spouse: a save goes only into a form the case has)
    const w = saveWorld({ [`questionnaire-members-${CASE}.json`]: JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] }) });
    let out;
    try {
      await withApp(qApp, async (base) => {
        out = await ask(base, 'POST', `/q/${CASE}/submit-all`, { json: { token: CODE, members: [
          { formKey: 'primary', fields: GOOD_FIELDS, completionPct: 100 },
          { formKey: 'spouse', fields: [null], completionPct: 100 },
        ] } });
      });
    } finally { w.restore(); }
    assertAnswered(out, 'submit-all');
    assert.ok(!w.s.calls.includes(`write ${dataName(CASE, 'spouse')}`), 'the unreadable member\'s file was written before it was refused');
    assert.equal(out.status, 500);
    assert.deepEqual(jsonOf(out), { error: 'Failed to save data for: spouse. Submission aborted.' });
  });

  /* ── 4. POST /admin/case-notes/:caseRef ─────────────────────────────────── */

  /** The route as src/server.js registers it, with made-up people. viewer: 'none' | 'key' | 'staff'. */
  function notesWorld(viewer) {
    const reached = [];
    const service = {
      enabled: () => true,
      readCaseRow: async () => { reached.push('readCaseRow'); return { assignees: { emails: [], names: [], ids: [] }, recordUrl: '' }; },
      caseLeadSet: async () => { reached.push('caseLeadSet'); return { leads: [{ leadId: LEAD, clientName: CLIENT, kind: 'lead' }], partial: false, multipleClaimants: false, claimantCount: 1 }; },
      readLeadEntries: async () => { reached.push('readLeadEntries'); return { notes: [], recordings: [], typedKeys: [] }; },
    };
    const deps = {
      service,
      lookupCase: async () => ({ itemId: ITEM }),
      resolveViewer: () => (viewer === 'none' ? null : { isAdmin: true, scope: 'all', name: viewer === 'key' ? 'Admin' : STAFF.name, email: '' }),
      staffActor: () => (viewer === 'staff' ? { verified: true, name: STAFF.name } : { verified: false, name: '' }),
    };
    const mount = (app) => app.post('/admin/case-notes/:caseRef', express.json(), (req, res) => caseNotes.post(req, res, deps));
    return { reached, mount };
  }
  const UNREADABLE_IDS = ['{"toString":1}', '[{"toString":1}]', '{"toString":1,"valueOf":1}', '{"toString":null,"valueOf":null}'];

  test('4. the case-notes route is registered in src/server.js as this file registers it', () => {
    assert.ok(SERVER_SRC.includes("app.post('/admin/case-notes/:caseRef', express.json(), (req, res) => require('./routes/caseNotesRoutes').post(req, res, { resolveViewer, staffActor }));"),
      'src/server.js no longer registers POST /admin/case-notes/:caseRef with this exact line — make notesWorld() in this file register it the same new way, then update this line');
  });

  for (const [viewer, who, status, error] of [
    ['none', 'not signed in', 401, NOTES_401],
    ['key', 'the shared key only', 401, 'Sign in with Monday to add notes — the shared admin key does not say who you are. Nothing was saved.'],
    ['staff', 'signed in', 400, NOTES_400],
  ]) {
    test(`4a. case notes, ${who}: a leadId that cannot be made text is answered ${status}, as a missing leadId is`, async () => {
      const q = quiet();
      const watch = watchUnhandled();
      const restorePost = stub(updates, 'postConsultNotes', async () => { throw new Error('must not be reached'); });
      const w = notesWorld(viewer);
      const results = [];
      let missing;
      try {
        await withApp(w.mount, async (base) => {
          missing = await ask(base, 'POST', `/admin/case-notes/${CASE}`, { json: { body: 'A made-up note.' } });
          for (const id of UNREADABLE_IDS) {
            const from = watch.seen.length;
            const out = await ask(base, 'POST', `/admin/case-notes/${CASE}`, { raw: `{"leadId":${id},"body":"A made-up note."}` });
            await wait(20);
            results.push({ id, out, watch: { seen: watch.seen.slice(from) } });
          }
        });
      } finally { restorePost(); watch.restore(); q.restore(); }
      assert.equal(missing.status, status, 'a missing leadId');
      assert.equal(jsonOf(missing).error, error, 'a missing leadId');
      for (const { id, out, watch: own } of results) {
        const name = `leadId ${id}`;
        assertAnswered(out, name, own);
        assert.equal(out.status, status, name);
        assert.equal(out.text, missing.text, `${name}: word for word what a missing leadId is told`);
        assert.equal(out.headers['cache-control'], 'private, no-store', name);
      }
      assert.deepEqual(w.reached, [], 'nothing behind the checks runs');
    });
  }

  test('4b. case notes: ordinary requests are answered as before (a real note is saved; a leadId with no digits is the 400)', async () => {
    const q = quiet();
    const posted = [];
    const restorePost = stub(updates, 'postConsultNotes', async (leadId, o) => { posted.push([leadId, o.body, o.staffName]); return { already: false, updated: false }; });
    const w = notesWorld('staff');
    try {
      await withApp(w.mount, async (base) => {
        for (const leadId of [LEAD, Number(LEAD), [LEAD], ` ${LEAD} `]) {
          const out = await ask(base, 'POST', `/admin/case-notes/${CASE}`, { json: { leadId, body: 'A made-up note.' } });
          assert.equal(out.status, 200, `leadId ${JSON.stringify(leadId)}`);
          assert.equal(jsonOf(out).ok, true);
        }
        for (const leadId of ['', null, 'abc', {}, [], true]) {
          const out = await ask(base, 'POST', `/admin/case-notes/${CASE}`, { json: { leadId, body: 'A made-up note.' } });
          assert.equal(out.status, 400, `leadId ${JSON.stringify(leadId)}`);
          assert.equal(jsonOf(out).error, NOTES_400, `leadId ${JSON.stringify(leadId)}`);
        }
      });
    } finally { restorePost(); q.restore(); }
    assert.deepEqual(posted, [[LEAD, 'A made-up note.', STAFF.name], [LEAD, 'A made-up note.', STAFF.name], [LEAD, 'A made-up note.', STAFF.name], [LEAD, 'A made-up note.', STAFF.name]]);
  });

  /* ── 5. POST /d/:caseRef/review/:itemId/status ──────────────────────────── */

  function reviewWorld() {
    const q = quiet();
    const done = [];
    const restore = undo([
      () => q.restore(),
      stub(qReview, 'getCaseAssignees', async () => ({ emails: [STAFF.email], names: [STAFF.name], ids: [STAFF.id] })),
      stub(reviewFormSvc, 'requestRework', async (...a) => { done.push(['requestRework', ...a]); }),
      stub(reviewFormSvc, 'markReviewed', async (...a) => { done.push(['markReviewed', ...a]); }),
    ]);
    const mount = (app) => { app.use(express.json()); app.use(cookieParser()); app.use('/d', require('../src/routes/documentReviewForm')); };
    const headers = { cookie: `tdot_staff=${createStaffToken(STAFF)}` };
    const post = (base, body) => ask(base, 'POST', `/d/${CASE}/review/${DOC}/status`, { json: body, headers });
    return { q, done, restore, mount, post };
  }

  test('5a. document review: a rework whose note is not text is answered 400 "notes are required for rework" — nothing is sent', async () => {
    const watch = watchUnhandled();
    const w = reviewWorld();
    const results = [];
    try {
      await withApp(w.mount, async (base) => {
        for (const notes of [5, true, [], ['x'], {}, { toString: 1 }, { trim: 1 }]) {
          const from = watch.seen.length;
          const out = await w.post(base, { action: 'rework', notes });
          await wait(20);
          results.push({ notes, out, watch: { seen: watch.seen.slice(from) } });
        }
      });
    } finally { w.restore(); watch.restore(); }
    for (const { notes, out, watch: own } of results) {
      const name = `notes ${JSON.stringify(notes)}`;
      assertAnswered(out, name, own);
      assert.equal(out.status, 400, name);
      assert.deepEqual(jsonOf(out), REWORK_400, name);
    }
    assert.deepEqual(w.done, [], 'no rework is sent, no client is emailed');
  });

  test('5b. document review: every other request is answered as before', async () => {
    const w = reviewWorld();
    try {
      await withApp(w.mount, async (base) => {
        for (const notes of [undefined, '', '   ', null, 0, false]) {
          const out = await w.post(base, { action: 'rework', notes });
          assert.equal(out.status, 400, `rework, notes ${JSON.stringify(notes)}`);
          assert.deepEqual(jsonOf(out), REWORK_400);
        }
        assert.deepEqual(w.done, []);
        let out = await w.post(base, { action: 'rework', notes: ' A made-up note. ' });
        assert.equal(out.status, 200, 'a rework with a note'); assert.deepEqual(jsonOf(out), { ok: true });
        out = await w.post(base, { action: 'reviewed', notes: 5 });
        assert.equal(out.status, 200, 'reviewed takes no note, whatever is sent'); assert.deepEqual(jsonOf(out), { ok: true });
        out = await ask(base, 'POST', `/d/${CASE}/review/${DOC}/status`, { json: { action: 'rework', notes: 5 } });
        assert.equal(out.status, 302, 'not signed in: sent to the sign-in before anything is read');
      });
    } finally { w.restore(); }
    assert.deepEqual(w.done, [['requestRework', DOC, ' A made-up note. ', CASE], ['markReviewed', DOC, CASE]]);
  });

  /* ── 6. Query values of an unusual shape ───────────────────────────────── */

  const pagesApp = (app) => {
    app.use('/documents', require('../src/routes/documentUploadForm'));
    app.use('/admin', require('../src/routes/adminConsultation'));
    // the server's last word for an error nothing else answered
    app.use((err, _req, res, _next) => { res.status(500).json({ error: BARE_500 }); });   // eslint-disable-line no-unused-vars
  };

  /** Each unusual request must get exactly the answer of the plain request beside it. */
  async function sameAs(base, pairs) {
    for (const [odd, plain] of pairs) {
      const a = await ask(base, 'GET', odd);
      const b = await ask(base, 'GET', plain);
      assertAnswered(a, odd);
      assert.ok(b.answered && b.status < 500, `${plain}: the plain request is answered`);
      assert.notEqual(a.status, 500, `${odd}: a bare 500 "${BARE_500}"`);
      assert.equal(a.status, b.status, `${odd}: the same status as ${plain}`);
      assert.equal(a.headers.location, b.headers.location, `${odd}: the same place as ${plain}`);
      assert.ok(a.text === b.text, `${odd}: the same page as ${plain} (${a.text.length} characters against ${b.text.length})`);
      assert.equal(a.headers['content-type'], b.headers['content-type'], `${odd}: the same kind of answer as ${plain}`);
    }
  }

  test('6a. /documents: a ref or an error of an unusual shape is read as the route reads the plain one', async () => {
    const q = quiet();
    try {
      await withApp(pagesApp, async (base) => {
        await sameAs(base, [
          ['/documents?ref=a&ref=b', '/documents?ref=a'],
          ['/documents?ref=a&ref=a', '/documents?ref=a'],
          ['/documents?ref[]=a', '/documents?ref=a'],
          ['/documents?ref=%20a%20&ref=b', '/documents?ref=a'],
          ['/documents?ref=&ref=b', '/documents'],
          ['/documents?ref[x]=1', '/documents'],
          ['/documents?ref[toString]=1', '/documents'],
          ['/documents?ref[0][x]=1', '/documents'],
          ['/documents?ref[x]=1&error=made-up', '/documents?error=made-up'],
          ['/documents?error[toString]=1', '/documents'],
          ['/documents?error[0][toString]=1', '/documents'],
        ]);
        const to = await ask(base, 'GET', '/documents?ref=a&ref=b');
        assert.equal(to.status, 302); assert.equal(to.headers.location, '/documents/a');
        const plain = await ask(base, 'GET', '/documents');
        assert.equal(plain.status, 200); assert.ok(!plain.text.includes('class="error"'), 'the plain page shows no message');
      });
    } finally { q.restore(); }
  });

  test('6b. /documents: every value that was shown before is shown the same', async () => {
    const q = quiet();
    try {
      await withApp(pagesApp, async (base) => {
        const shows = async (query, inner) => {
          const out = await ask(base, 'GET', `/documents${query}`);
          assert.equal(out.status, 200, query);
          assert.ok(out.text.includes(`<div class="error">${inner}</div>`), `${query}: the message as before`);
        };
        await shows('?error=made-up', 'made-up');
        await shows('?error=a&error=b', 'a,b');
        await shows('?error[]=', '');
        await shows('?error[]=a', 'a');
        await shows('?error[x]=1', '[object Object]');
        const out = await ask(base, 'GET', '/documents?ref=%20made%20up%20');
        assert.equal(out.status, 302); assert.equal(out.headers.location, '/documents/made%20up');
      });
    } finally { q.restore(); }
  });

  test('6c. /admin/consultations and /admin/consultation/:leadId: a value that cannot be made text is read as an empty one', async () => {
    const q = quiet();
    try {
      await withApp(pagesApp, async (base) => {
        await sameAs(base, [
          ['/admin/consultations?tab[toString]=1', '/admin/consultations'],
          ['/admin/consultations?tab[0][toString]=1', '/admin/consultations'],
          ['/admin/consultations?outcome[toString]=1', '/admin/consultations?outcome='],
          ['/admin/consultations?convertLead[toString]=1', '/admin/consultations?convertLead='],
          ['/admin/consultations?newAppFrom[0][toString]=1', '/admin/consultations?newAppFrom='],
          ['/admin/consultations?tab=retainers&outcome[toString]=1', '/admin/consultations?tab=retainers&outcome='],
          [`/admin/consultation/${LEAD}?from[toString]=1`, `/admin/consultation/${LEAD}`],
          [`/admin/consultation/${LEAD}?from[0][toString]=1`, `/admin/consultation/${LEAD}`],
        ]);
        // and what these routes answered before, they answer still
        const was = async (url, status, location) => {
          const out = await ask(base, 'GET', url);
          assert.equal(out.status, status, url);
          assert.equal(out.headers.location, location, url);
        };
        await was('/admin/consultations', 200, undefined);
        await was('/admin/consultations?tab=retainers', 302, '/admin/retainers');
        await was('/admin/consultations?tab[]=retainers', 302, '/admin/retainers');
        await was('/admin/consultations?tab=reporting', 302, '/admin/dashboard/summary#reporting');
        await was('/admin/consultations?outcome=', 302, '/admin/retainers?outcome=');
        await was('/admin/consultations?outcome=Retained&convertLead=700000111', 302, '/admin/retainers?outcome=Retained&convertLead=700000111');
        await was('/admin/consultations?outcome=a&outcome=b', 302, '/admin/retainers?outcome=a');
        await was('/admin/consultations?outcome[x]=1', 302, '/admin/retainers?outcome=%5Bobject+Object%5D');
        const fromRetainers = await ask(base, 'GET', `/admin/consultation/${LEAD}?from=retainers`);
        const fromNowhere = await ask(base, 'GET', `/admin/consultation/${LEAD}`);
        assert.equal(fromRetainers.status, 200);
        assert.notEqual(fromRetainers.text, fromNowhere.text, '?from=retainers still changes the page');
      });
    } finally { q.restore(); }
  });
}
