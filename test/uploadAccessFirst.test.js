'use strict';
/**
 * The client portal upload asks WHO is uploading before it gives the upload a place in the in-flight budget.
 *
 * The fault (found 2026-12-28): POST /client/:caseRef/document/:itemId/upload took its place in the shared
 * 100 MB budget by the size the request DECLARED, then waited for the whole body, and only then checked the
 * access code (the code could arrive as a form field). Two connections that declared a full-size file
 * (52,428,800 bytes each) and then sent nothing held the whole budget — with no code at all — and every real
 * upload on both upload routes was told "Several uploads are in progress right now. Please try again in a
 * minute." for as long as they stayed open (15 minutes, then again).
 *
 * Now the route's own link check (uploadAccess) runs in front of the slot, as the documents page has done since
 * 2026-10-31: a staff sign-in, or the case's code in the ADDRESS (?t=) — where the portal page has always sent
 * it. The one deliberate change for a caller who was let in before: a code sent ONLY as a form field is no
 * longer read (it is refused like no code). Every sentence is one the route already answered.
 *
 * How the route is driven (the house style of test/mangledLinks.test.js): the route's own steps — the address
 * limit, the link check, the upload slot, the upload parser and the handler — are called in order with a
 * made-up request whose body is a real stream, so a body that never arrives is exactly that. No listener, no
 * port. The code check is the REAL one (validateAccess); Monday and the document service beneath are stand-ins
 * and every call is counted. No request is given longer than ANSWER_WITHIN_MS, so on the code before the fix
 * the stalled-connection tests FAIL by assertion — they never hang the run.
 *
 * Offline, made-up case numbers and codes only. A code is never written into a failure message.
 */
process.env.CASE_VISIBILITY = 'all';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');

const mondayApi    = require('../src/services/mondayApi');
const docSvc       = require('../src/services/documentFormService');
const staffAuth    = require('../src/middleware/staffAuth');
const uploadLimits = require('../src/utils/uploadLimits');
const portalRouter = require('../src/routes/clientPortal');

const ANSWER_WITHIN_MS = 1000;
const REF   = '2026-TEST-901';                              // made up
const CODE  = 'TDOT-0123456789abcdef0123456789abcdef';      // made up, in the shape of a client's access code
const WRONG = 'TDOT-ffffffffffffffffffffffffffffffff';      // made up
const ITEM  = '700000101';                                  // made up (a document row on the case)
const FULL  = 50 * 1024 * 1024;                             // 52,428,800: a full-size file, as declared
const BOUNDARY = 'madeupboundary7000';
const PATH = '/:caseRef/document/:itemId/upload';

/* The sentences this route already answers. */
const REFUSED = 'Access denied — please use the most recent link from your case officer.';
const TRY_AGAIN = 'We could not verify your link just now — please try again in a moment.';

const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
const safe = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/TDOT-[0-9a-f]{4,}/gi, '<code>').slice(0, 300);

/** The made-up world behind the route, everything counted. restore() puts every stand-in back. */
function world({ mondayDown = false } = {}) {
  const seen = { monday: [], reached: [], logs: [] };
  const o = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(o)) console[k] = (...a) => seen.logs.push(`${k}: ${a.map(String).join(' ')}`);
  const hit = (name, value) => async (...a) => { seen.reached.push(name); return typeof value === 'function' ? value(...a) : value; };
  const restores = [
    () => Object.assign(console, o),
    stub(mondayApi, 'query', async (gql, vars) => {
      const text = String(gql);
      seen.monday.push(vars && vars.val);
      if (mondayDown) throw new Error('Monday API error: 503 Service Unavailable');
      if (/items_page_by_column_values/.test(text) && vars && vars.val === REF) {
        const ids = [...((text.match(/column_values\(ids:\s*\[([^\]]*)\]/) || [])[1] || '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        const values = [REF, 'TRV', '', CODE];
        return { items_page_by_column_values: { items: [{ id: '700000001', name: 'Made Up Person', column_values: ids.map((id, i) => ({ id, text: values[i] === undefined ? '' : values[i] })) }] } };
      }
      return { items_page_by_column_values: { items: [] }, items: [] };
    }),
    stub(docSvc, 'getCaseDocuments', hit('getCaseDocuments', [{ id: ITEM, status: 'Missing' }])),
    stub(docSvc, 'uploadFileToOneDrive', hit('uploadFileToOneDrive', { name: 'made-up.pdf', url: 'https://files.invalid/made-up.pdf' })),
    stub(docSvc, 'markDocumentReceived', hit('markDocumentReceived')),
    stub(require('../src/services/clientMasterService'), 'updateLastActivityDate', hit('updateLastActivityDate')),
    stub(require('../src/services/caseReadinessService'), 'calculateForCaseRef', hit('calculateForCaseRef')),
  ];
  return { seen, restore: () => restores.reverse().forEach((r) => r()) };
}

/** A multipart body: text fields ({ name, value }) and files ({ name, filename, bytes }) in the order given. */
function form(parts) {
  const bufs = [];
  for (const p of parts) {
    if (p.filename !== undefined) bufs.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/pdf\r\n\r\n`), p.bytes, Buffer.from('\r\n'));
    else bufs.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`));
  }
  bufs.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(bufs);
}
const scan = () => ({ name: 'file', filename: 'made-up-scan.pdf', bytes: Buffer.alloc(2048, 0x61) });

let address = 0;
/**
 * One request through the route's own steps, in order. `body` is the bytes that arrive (a Buffer), or
 * 'never' for a connection that sends its headers — with `declared` as its Content-Length — and then nothing.
 * Resolves with what was answered; when nothing is answered within ANSWER_WITHIN_MS, with answered:false.
 * out.release() does what the visitor's giving up does (frees an upload's place) — call it in finally.
 */
function send({ query = {}, cookies = {}, body = form([scan()]), declared, itemId = ITEM, caseRef = REF, from } = {}) {
  const layer = portalRouter.stack.find((l) => l.route && l.route.path === PATH && l.route.methods.post);
  assert.ok(layer, 'the portal upload route exists');
  const steps = layer.route.stack.map((l) => l.handle);
  const req = new PassThrough();
  const stalled = body === 'never';
  Object.assign(req, {
    method: 'POST', params: { caseRef, itemId }, query, cookies, body: {}, ip: '127.0.0.1',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': String(declared !== undefined ? declared : body.length), 'x-forwarded-for': from || `203.0.113.${(address++ % 250) + 1}` },
  });
  if (!stalled) req.end(body);
  const listeners = {};
  const emit = (ev) => { for (const fn of (listeners[ev] || []).splice(0)) fn(); };
  return new Promise((resolve) => {
    const out = { answered: false, status: 200, body: undefined, reachedStep: [], heldWhenAnswered: undefined, release: () => { emit('close'); req.destroy(); } };
    const timer = setTimeout(() => { out.heldNow = uploadLimits._inFlightBytes(); resolve(out); }, ANSWER_WITHIN_MS);
    const res = {
      headersSent: false,
      status(c) { out.status = c; return res; },
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return res; },
      json(b) {
        if (out.answered) return res;
        out.answered = true; out.body = b; res.headersSent = true; clearTimeout(timer);
        emit('finish');
        out.heldWhenAnswered = uploadLimits._inFlightBytes();
        setImmediate(() => resolve(out));   // the housekeeping after an answer has run
        return res;
      },
    };
    const run = (i) => {
      if (i >= steps.length) return;
      out.reachedStep.push(steps[i].name || (i === steps.length - 1 ? '(the handler)' : '(the upload parser)'));
      Promise.resolve().then(() => steps[i](req, res, (e) => { if (e) out.nexted = e; else run(i + 1); })).catch((e) => { out.threw = e; });
    };
    run(0);
  });
}
/** Every request of a test gives up (which frees an upload's place), and what that sets off has run. */
async function letGo(open) { open.forEach((o) => o.release()); await new Promise((r) => setTimeout(r, 20)); }
const staffCookies = () => ({ tdot_staff: staffAuth.createStaffToken({ id: 9001, name: 'Made Up Staffer', email: 'made.up.staffer@example.invalid' }) });

test('the route asks who is uploading BEFORE the upload slot: address limit → link check → slot → upload parser → handler', () => {
  const layer = portalRouter.stack.find((l) => l.route && l.route.path === PATH && l.route.methods.post);
  const names = layer.route.stack.map((l) => l.handle.name);
  assert.deepEqual(names.slice(0, 3), ['uploadRateLimit', 'uploadAccess', 'uploadSlot']);
  assert.equal(layer.route.stack.length, 5, 'and then the upload parser and the handler');
  assert.equal(layer.route.stack[2].handle, uploadLimits.uploadSlot, 'the shared slot, unchanged');
});

test('THE FAULT: two connections that declare a full-size file, send nothing and carry no code hold no part of the budget — a real upload after them is stored', async () => {
  const w = world(); const open = [];
  try {
    for (const n of [1, 2]) {
      const stalled = await send({ body: 'never', declared: FULL });
      open.push(stalled);
      assert.ok(stalled.answered, `stalled connection ${n}: answered at once, not left waiting for a body (held now: ${stalled.heldNow})`);
      assert.equal(stalled.status, 403, `stalled connection ${n}`);
      assert.deepEqual(stalled.body, { success: false, error: REFUSED }, `stalled connection ${n}: the refusal a missing code gets`);
      assert.deepEqual(stalled.reachedStep, ['uploadRateLimit', 'uploadAccess'], `stalled connection ${n}: stopped at the link check — never the slot, never the upload parser`);
    }
    assert.equal(uploadLimits._inFlightBytes(), 0, 'the two hold nothing (before the fix: 104,857,600 — the whole budget)');
    assert.deepEqual(w.seen.monday, [], 'and cost no Monday read');
    const real = await send({ query: { t: CODE } });
    open.push(real);
    assert.ok(real.answered, 'the real upload is answered');
    assert.equal(real.status, 200, `the real upload is not told "busy" — got ${safe(real.body)}`);
    assert.deepEqual(real.body, { success: true });
    assert.ok(w.seen.reached.includes('uploadFileToOneDrive') && w.seen.reached.includes('markDocumentReceived'), 'the file is stored and the row marked');
  } finally { await letGo(open); w.restore(); }
  assert.equal(uploadLimits._inFlightBytes(), 0);
});

test('a stalled connection with a WRONG code in the address is refused the same way: one Monday read, no place held, nothing buffered', async () => {
  const w = world(); const open = [];
  try {
    const stalled = await send({ query: { t: WRONG }, body: 'never', declared: FULL });
    open.push(stalled);
    assert.ok(stalled.answered, 'answered at once');
    assert.equal(stalled.status, 403);
    assert.deepEqual(stalled.body, { success: false, error: REFUSED });
    assert.deepEqual(stalled.reachedStep, ['uploadRateLimit', 'uploadAccess']);
    assert.equal(uploadLimits._inFlightBytes(), 0);
    assert.deepEqual(w.seen.monday, [REF], 'the code check reads the case row once — as a small complete upload with a wrong code always has');
    assert.deepEqual(w.seen.reached, [], 'nothing behind the check runs');
    assert.ok(!/TDOT-[0-9a-f]{8}/i.test(w.seen.logs.join('\n')), 'no code in any log line');
  } finally { await letGo(open); w.restore(); }
});

test('the right code in the address: stored exactly as before, with ONE read of the case row for the check (the handler does not ask again)', async () => {
  const w = world(); const open = [];
  try {
    const out = await send({ query: { t: CODE } });
    open.push(out);
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { success: true });
    assert.deepEqual(out.reachedStep, ['uploadRateLimit', 'uploadAccess', 'uploadSlot', '(the upload parser)', '(the handler)']);
    assert.deepEqual(w.seen.monday, [REF], 'one Monday read for the check');
    assert.deepEqual(w.seen.reached, ['getCaseDocuments', 'uploadFileToOneDrive', 'markDocumentReceived', 'updateLastActivityDate', 'calculateForCaseRef']);
    assert.equal(out.heldWhenAnswered, 0, 'its place is given back when it is answered');
    // the right code twice (?t=A&t=A) is the right code once, as everywhere else
    const twice = await send({ query: { t: [CODE, CODE] } });
    open.push(twice);
    assert.equal(twice.status, 200);
  } finally { await letGo(open); w.restore(); }
});

test('a staff sign-in uploads with no code and no Monday read for the check, as before', async () => {
  const w = world(); const open = [];
  try {
    const out = await send({ cookies: staffCookies() });
    open.push(out);
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { success: true });
    assert.deepEqual(w.seen.monday, []);
    const withWrong = await send({ cookies: staffCookies(), query: { t: WRONG } });
    open.push(withWrong);
    assert.equal(withWrong.status, 200, 'a staff sign-in comes first, as before');
  } finally { await letGo(open); w.restore(); }
});

test('THE ONE DELIBERATE CHANGE: a code sent only as a form field is no longer read — refused like no code, before the file is taken; the same form with the code in the address is stored', async () => {
  const w = world(); const open = [];
  try {
    for (const [kind, parts] of [['before the file', [{ name: 't', value: CODE }, scan()]], ['after the file', [scan(), { name: 't', value: CODE }]]]) {
      const out = await send({ body: form(parts) });
      open.push(out);
      assert.equal(out.status, 403, `the right code as a form field ${kind}`);
      assert.deepEqual(out.body, { success: false, error: REFUSED }, `the right code as a form field ${kind}`);
      assert.deepEqual(out.reachedStep, ['uploadRateLimit', 'uploadAccess'], `the right code as a form field ${kind}: the form is never read`);
    }
    assert.deepEqual(w.seen.monday, [], 'no code in the address: no Monday read');
    assert.deepEqual(w.seen.reached, [], 'nothing stored');
    const inAddress = await send({ query: { t: CODE }, body: form([{ name: 't', value: WRONG }, scan()]) });
    open.push(inAddress);
    assert.equal(inAddress.status, 200, 'the address decides — a form field named t changes nothing');
  } finally { await letGo(open); w.restore(); }
});

test('nothing is answered before the check: without a code, a bad item id, a missing file and an over-size declaration all get the refusal; with the right code they get today\'s answers', async () => {
  const w = world(); const open = [];
  try {
    const noFile = form([{ name: 'note', value: 'made up' }]);
    for (const [kind, opts] of Object.entries({ 'an item id that is not a number': { itemId: 'abc' }, 'no file in the form': { body: noFile }, 'a declared size over the limit, nothing sent': { body: 'never', declared: 900 * 1024 * 1024 } })) {
      const out = await send(opts);
      open.push(out);
      assert.ok(out.answered, `no code, ${kind}: answered`);
      assert.equal(out.status, 403, `no code, ${kind}`);
      assert.deepEqual(out.body, { success: false, error: REFUSED }, `no code, ${kind}`);
    }
    assert.equal(uploadLimits._inFlightBytes(), 0);
    const badId = await send({ query: { t: CODE }, itemId: 'abc' });
    open.push(badId);
    assert.equal(badId.status, 400);
    assert.deepEqual(badId.body, { success: false, error: 'Invalid item id.' });
    const none = await send({ query: { t: CODE }, body: noFile });
    open.push(none);
    assert.equal(none.status, 400);
    assert.deepEqual(none.body, { success: false, error: 'No file provided.' });
    assert.deepEqual(w.seen.reached, [], 'nothing stored by any of them');
  } finally { await letGo(open); w.restore(); }
});

test('Monday down while the code is checked: "try again" (never "bad link"), the same log line as before, and no place taken', async () => {
  const w = world({ mondayDown: true }); const open = [];
  try {
    const out = await send({ query: { t: CODE }, body: 'never', declared: FULL });
    open.push(out);
    assert.ok(out.answered, 'answered at once');
    assert.equal(out.status, 500);
    assert.deepEqual(out.body, { success: false, error: TRY_AGAIN });
    assert.deepEqual(w.seen.logs, [`error: [/client upload] auth backend error for ${REF}: Monday API error: 503 Service Unavailable`]);
    assert.equal(uploadLimits._inFlightBytes(), 0);
    // no code at all never reaches Monday, down or not
    const noCode = await send({});
    open.push(noCode);
    assert.equal(noCode.status, 403);
    assert.deepEqual(w.seen.monday, [REF], 'one read, for the request that carried a code');
  } finally { await letGo(open); w.restore(); }
});

test('the address limit still runs first: the 61st request from one address is refused before the check — no Monday read for it', async () => {
  const w = world(); const open = [];
  try {
    let last;
    for (let i = 1; i <= 61; i++) { last = await send({ query: { t: WRONG }, body: 'never', declared: FULL, from: '198.51.100.44' }); open.push(last); }
    assert.equal(last.status, 429);
    assert.deepEqual(last.reachedStep, ['uploadRateLimit']);
    assert.equal(w.seen.monday.length, 60, 'sixty checks for sixty requests, none for the 61st');
    assert.equal(uploadLimits._inFlightBytes(), 0);
  } finally { await letGo(open); w.restore(); }
});

test('a holder of a valid link is admitted to the slot as before — and two real full-size uploads still fill the budget (the budget itself is unchanged)', async () => {
  const w = world(); const open = [];
  try {
    const a = await send({ query: { t: CODE }, body: 'never', declared: FULL });
    const b = await send({ query: { t: CODE }, body: 'never', declared: FULL });
    open.push(a, b);
    assert.equal(a.answered, false, 'still arriving');
    assert.equal(uploadLimits._inFlightBytes(), 2 * FULL, 'two full-size files in flight: the whole budget, as designed');
    const third = await send({ query: { t: CODE } });
    open.push(third);
    assert.equal(third.status, 503);
    assert.deepEqual(third.body, { success: false, error: uploadLimits.BUSY_MESSAGE, retriable: true });
  } finally { await letGo(open); w.restore(); }
  assert.equal(uploadLimits._inFlightBytes(), 0, 'and given back when they go away');
});

test('already full: "busy" is answered before the link check — no Monday read, and never "could not verify" when Monday is down', async () => {
  const w = world(); const open = [];
  try {
    for (const n of [1, 2]) open.push(await send({ query: { t: CODE }, body: 'never', declared: FULL }));
    assert.equal(uploadLimits._inFlightBytes(), 2 * FULL);
    w.seen.monday.length = 0;
    const third = await send({ query: { t: CODE } });
    open.push(third);
    assert.equal(third.status, 503);
    assert.deepEqual(third.reachedStep, ['uploadRateLimit', 'uploadAccess']);
    assert.deepEqual(w.seen.monday, [], 'no read for an upload that has no place anyway');
    assert.equal(uploadLimits._inFlightBytes(), 2 * FULL, 'and it holds nothing');
  } finally { await letGo(open); w.restore(); }
});

test('a form with hundreds of text fields is refused instead of being kept in memory; a few short ones pass (the pages send none)', async () => {
  const w = world(); const open = [];
  try {
    const fields = (n, size) => Array.from({ length: n }, (_, i) => ({ name: `note${i}`, value: 'a'.repeat(size) }));
    const ok = await send({ query: { t: CODE }, body: form([...fields(20, 100), scan()]) });
    open.push(ok);
    assert.equal(ok.status, 200);
    for (const [kind, parts] of [['21 fields', fields(21, 1)], ['one field over 64 KB', fields(1, 64 * 1024 + 1)]]) {
      const out = await send({ query: { t: CODE }, body: form([...parts, scan()]) });
      open.push(out);
      assert.equal(out.status, 400, kind);
      assert.deepEqual(out.body, { success: false, error: 'There was a problem with that upload — please try again.' }, kind);
    }
    assert.equal(w.seen.reached.filter((n) => n === 'uploadFileToOneDrive').length, 1, 'only the ordinary one was stored');
  } finally { await letGo(open); w.restore(); }
  assert.equal(uploadLimits._inFlightBytes(), 0);
});
