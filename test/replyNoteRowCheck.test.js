'use strict';
/**
 * A reply to a document note is posted only on a row of THIS case.
 *
 * POST /documents/:caseRef/reply-note (the "Reply to case officer" box on the documents page) checked the link
 * and the shape of the request, then handed the body's row id straight to Monday. It never asked whether that
 * row is on the case of the link: a client with a valid link for one case could post a note on a document row of
 * another case — or on any Monday item at all.
 *
 * Now the route reads the one row first (the same small read the upload route makes) and posts only when the
 * row's case number is this request's case number (letter case and spaces round it aside). Refused with the
 * words the two upload routes already use — 404 "That document is not on this case." — and nothing posted:
 *   - a row of another case;
 *   - a row with no case number (no such row is ever on a client's page; this is also every Monday item that is
 *     not a document row);
 *   - an id Monday does not return.
 * A read that fails is the route's own "Could not post reply." (500), nothing posted.
 * What must stay exactly as it was: a reply on the case's own row — the same answer, the same note with the
 * same words, the same log line — and every earlier refusal, answered first, with no read of the row at all.
 *
 * How the route is driven: its own handlers (the link check in front included) are called in order with a
 * made-up request — no listener, no port. The link check is the REAL one; only Monday beneath it is a stand-in,
 * and every call to it is recorded in order. Offline; made-up case numbers, ids and codes only.
 */
process.env.MONDAY_OAUTH_CLIENT_ID = process.env.MONDAY_OAUTH_CLIENT_ID || 'made-up-client-id';
process.env.MONDAY_OAUTH_CLIENT_SECRET = process.env.MONDAY_OAUTH_CLIENT_SECRET || 'made-up-client-secret';
process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'made-up-team-key';
process.env.STAFF_EMAIL_DOMAIN = 'example.invalid';
process.env.CASE_VISIBILITY = 'all';   // the default (every case visible to staff), whatever the shell or a .env file says

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

const mondayApi = require('../src/services/mondayApi');
const staffAuth = require('../src/middleware/staffAuth');
const docRouter = require('../src/routes/documentUploadForm');

const ANSWER_WITHIN_MS = 1000;
const REF    = '2026-TEST-901';                              // made up: the case of the link
const OTHER  = '2026-TEST-902';                              // made up: somebody else's case
const CODE   = 'TDOT-0123456789abcdef0123456789abcdef';      // made up, in the shape of a client's access code
const WRONG  = 'TDOT-ffffffffffffffffffffffffffffffff';      // made up
const CASE_ROW = '700000001';                                // made up: the case's row on the Client Master
const ITEM   = '700000101';                                  // made up: a document row of the case
const THEIRS = '700000202';                                  // made up: a document row of the other case
const BLANK  = '700000303';                                  // made up: a row with no case number (any item that is not a document row)
const GONE   = '900000404';                                  // made up: an id Monday does not return
const REPLY  = 'Here is the corrected scan.';

/* The words the routes already answer today. */
const NOT_ON_CASE = 'That document is not on this case.';    // the two upload routes: documentUploadForm.js, clientPortal.js
const NO_POST     = 'Could not post reply.';
const BAD_ITEM    = 'Invalid item ID.';
const NEED_REPLY  = 'Reply text is required.';
const TOO_LONG    = 'Reply must be under 5000 characters.';
const BAD_CASE    = 'Invalid case reference format.';
const GATE_NO_CODE  = 'Your Monday sign-in has expired — reload this page and sign in again.';
const GATE_BAD_CODE = 'Access denied — please use the most recent link from your case officer.';
/* The note as it has always been written, and the call that writes it. */
const WRITE_GQL = 'mutation($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }';
const torontoNow = () => new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto', hour12: true });
const noteBody = (caseRef, reply, at) => `\u2709\ufe0f Client Reply\n\nCase: ${caseRef}\n\n"${reply}"\n\nPosted from the Document Upload Portal at ${at} (Toronto).`;

const parseQuery = express().get('query parser fn');   // Express's own query parser
const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
const staffCookies = () => ({ tdot_staff: staffAuth.createStaffToken({ id: 9001, name: 'Made Up Staffer', email: 'made.up.staffer@example.invalid' }) });

/** console.log / warn / error are captured (and kept off the test output) until restore(). */
function quiet() {
  const o = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(o)) console[k] = (...a) => lines.push(`${k}: ${a.map(String).join(' ')}`);
  return { lines, restore: () => Object.assign(console, o) };
}

/** The columns a query asks for, in its order, filled with the values given. */
const columns = (text, values) => [...((text.match(/column_values\(ids:\s*\[([^\]]*)\]/) || [])[1] || '').matchAll(/"([^"]+)"/g)]
  .map((m, i) => ({ id: m[1], text: values[i] === undefined ? '' : values[i] }));

/** The made-up document rows: row id → what its status and case-number cells read. */
const ROWS = {
  [ITEM]:   { status: 'Rework Required', caseRef: REF },
  [THEIRS]: { status: 'Rework Required', caseRef: OTHER },
  [BLANK]:  { status: '', caseRef: '' },
};

/**
 * Monday, made up, with every call recorded in order as { kind, text, vars }:
 *   'case'  — the link check's read of the Client Master (one row: REF, whose code is CODE; Monday's search
 *             ignores letter case, so does this one);
 *   'row'   — the read of one document row (rows[id]; an id not in rows is not returned);
 *   'write' — a note posted.
 * rowRead / write, when given, replace what that call does (to throw, or to answer something odd).
 */
function monday({ rows = ROWS, rowRead = null, write = null } = {}) {
  const calls = [];
  const restore = stub(mondayApi, 'query', async (gql, vars) => {
    const text = String(gql);
    if (/^\s*mutation/.test(text)) {
      calls.push({ kind: 'write', text, vars });
      return write ? write() : { create_update: { id: '900000001' } };
    }
    if (/items_page_by_column_values/.test(text)) {
      calls.push({ kind: 'case', text, vars });
      if (!vars || String(vars.val).toUpperCase() !== REF) return { items_page_by_column_values: { items: [] } };
      // the four columns the link check asks for, in its order: case number, case type, sub type, access code
      return { items_page_by_column_values: { items: [{ id: CASE_ROW, name: 'Made Up Person', column_values: columns(text, [REF, 'TRV', '', CODE]) }] } };
    }
    if (/\bitems\(ids: \$ids, limit: 1\)/.test(text)) {
      calls.push({ kind: 'row', text, vars });
      if (rowRead) return rowRead();
      const row = rows[vars && vars.ids && vars.ids[0]];
      // the two columns the row read asks for, in its order: document status, case number
      return { items: row ? [{ column_values: columns(text, [row.status, row.caseRef]) }] : [] };
    }
    calls.push({ kind: 'other', text, vars });
    return {};
  });
  return { calls, restore };
}

/**
 * One POST /documents/:caseRef/reply-note in a fresh made-up world: the route's own handlers, in order, with a
 * made-up request whose query is shaped by Express's parser and whose body has been through JSON. Resolves with
 * what was answered (answered:false when nothing was, within ANSWER_WITHIN_MS), every Monday call, and every log line.
 */
async function post({ caseRef = REF, query = `t=${CODE}`, body = { itemId: ITEM, reply: REPLY }, cookies = {}, world = {} } = {}) {
  const layer = docRouter.stack.find((l) => l.route && l.route.path === '/:caseRef/reply-note' && l.route.methods.post);
  assert.ok(layer, 'POST /:caseRef/reply-note is a route');
  const fns = layer.route.stack.map((l) => l.handle);   // the link check first, then the route
  const q = quiet(); const m = monday(world);
  try {
    const out = await new Promise((resolve) => {
      const o = { answered: false, status: 200, body: undefined, threw: undefined, nexted: undefined };
      const timer = setTimeout(() => resolve(o), ANSWER_WITHIN_MS);
      const done = (b) => { if (o.answered) return res; o.answered = true; o.body = b; clearTimeout(timer); resolve(o); return res; };
      const res = { headersSent: false, status(c) { o.status = c; return res; }, set() { return res; }, setHeader() { return res; }, on() { return res; }, json: done, send: done };
      const req = { method: 'POST', params: { caseRef }, query: parseQuery(query), body: JSON.parse(JSON.stringify(body)), headers: {}, cookies, ip: '127.0.0.1', originalUrl: `/documents/${caseRef}/reply-note`, get: () => undefined };
      const run = (i) => {
        if (i >= fns.length) { o.nexted = 'the last handler handed the request on'; return; }
        Promise.resolve().then(() => fns[i](req, res, (e) => { if (e) o.nexted = e; else run(i + 1); })).catch((e) => { o.threw = e; });
      };
      run(0);
    });
    return { out, calls: m.calls, kinds: m.calls.map((c) => c.kind), lines: q.lines };
  } finally { m.restore(); q.restore(); }
}

function assertAnswered(r, name) {
  assert.ok(r.out.answered, `${name}: no answer within ${ANSWER_WITHIN_MS} ms${r.out.threw ? ` — the handler threw "${String(r.out.threw.message).slice(0, 200)}"` : ''}`);
  assert.equal(r.out.threw, undefined, `${name}: the handler never throws`);
  assert.equal(r.out.nexted, undefined, `${name}: nothing is handed on`);
}
/** Refused as "not on this case": 404, the upload routes' sentence, the row read once, nothing posted, no log line. */
function assertNotOnCase(r, name, { gate = ['case'] } = {}) {
  assertAnswered(r, name);
  assert.equal(r.out.status, 404, `${name}: 404`);
  assert.deepEqual(r.out.body, { success: false, error: NOT_ON_CASE }, `${name}: the upload routes' sentence, letter for letter`);
  assert.deepEqual(r.kinds, [...gate, 'row'], `${name}: the row is read once and NOTHING is posted`);
  assert.deepEqual(r.lines, [], `${name}: no log line`);
}
/** Posted as it always was: 200, one read of the row and then one note, written with today's call and words. */
function assertPosted(r, name, { item = ITEM, caseRef = REF, reply = REPLY, gate = ['case'], before, after } = {}) {
  assertAnswered(r, name);
  assert.equal(r.out.status, 200, `${name}: 200`);
  assert.deepEqual(r.out.body, { success: true }, `${name}: today's answer`);
  assert.deepEqual(r.kinds, [...gate, 'row', 'write'], `${name}: one read of the row, then one note — in that order`);
  const read = r.calls[gate.length]; const write = r.calls[gate.length + 1];
  assert.deepEqual(read.vars, { ids: [item] }, `${name}: the row read is of the row in the request`);
  assert.equal(write.text, WRITE_GQL, `${name}: the note is posted with today's call`);
  assert.deepEqual(Object.keys(write.vars), ['itemId', 'body'], `${name}: today's two values`);
  assert.equal(write.vars.itemId, item, `${name}: on the row in the request`);
  if (before) assert.ok([noteBody(caseRef, reply, before), noteBody(caseRef, reply, after)].includes(write.vars.body), `${name}: the note's words are today's, letter for letter`);
  else assert.ok(write.vars.body.startsWith(`\u2709\ufe0f Client Reply\n\nCase: ${caseRef}\n\n"${reply}"\n\nPosted from the Document Upload Portal at `), `${name}: the note's words are today's`);
  assert.deepEqual(r.lines, [`log: [DocForm] Client reply posted for item ${item} on case ${caseRef}`], `${name}: today's one log line`);
}

/* ── the case's own row ── */

test('a reply on the case\'s own row: today\'s answer — the row is read once, then the note is posted once, with today\'s call, words and log line', async () => {
  const before = torontoNow();
  const r = await post();
  const after = torontoNow();
  assertPosted(r, 'own row', { before, after });
  assert.match(r.calls[1].text, /\bitems\(ids: \$ids, limit: 1\)/, 'the row read is the one small read the upload route makes');

  // the reply is still posted without the spaces round it; a row id sent as a number or as a list of one still posts
  const spaced = await post({ body: { itemId: ITEM, reply: `   ${REPLY}  ` } });
  assertPosted(spaced, 'a reply with spaces round it');
  for (const [kind, itemId] of [['a number', Number(ITEM)], ['a list of one', [ITEM]]]) {
    assertPosted(await post({ body: { itemId, reply: REPLY } }), `a row id sent as ${kind}`);
  }
  // a reply exactly 5000 long (the longest allowed) is still posted
  assertPosted(await post({ body: { itemId: ITEM, reply: 'x'.repeat(5000) } }), 'a reply exactly 5000 long', { reply: 'x'.repeat(5000) });
  // the row's status plays no part (the page can be older than the row): the case's own row posts whatever its status reads
  for (const status of ['Received', 'Reviewed', 'Missing', 'Not Applicable', '']) {
    assertPosted(await post({ world: { rows: { [ITEM]: { status, caseRef: REF } } } }), `own row, status "${status}"`);
  }
  // the code in the body instead of the address, as the gate has always allowed
  assertPosted(await post({ query: '', body: { t: CODE, itemId: ITEM, reply: REPLY } }), 'the code in the body');
});

test('the case number is compared without regard to letter case or the spaces round it — in the address or on the row', async () => {
  // the row's own spelling differs
  for (const [kind, onRow] of [['lower case on the row', REF.toLowerCase()], ['mixed case on the row', '2026-Test-901'], ['spaces round it on the row', `  ${REF} `]]) {
    const r = await post({ world: { rows: { [ITEM]: { status: 'Rework Required', caseRef: onRow } } } });
    assertPosted(r, kind);
  }
  // the address's spelling differs (Monday's search finds the case whatever the letter case): the note still
  // says the case number as the address has it, as it always did
  for (const [kind, inAddress] of [['lower case in the address', REF.toLowerCase()], ['mixed case in the address', '2026-tEsT-901'], ['spaces round it in the address', ` ${REF}  `]]) {
    const r = await post({ caseRef: inAddress });
    assertPosted(r, kind, { caseRef: inAddress.trim() });
  }
});

/* ── not on this case ── */

test('a row of ANOTHER case: 404 "That document is not on this case." — nothing is posted, nothing is logged', async () => {
  assertNotOnCase(await post({ body: { itemId: THEIRS, reply: REPLY } }), 'another case\'s row');
  // the same from the other side: every spelling of "almost this case" is another case
  for (const onRow of [`${REF}1`, `1${REF}`, REF.slice(0, -1), `${REF}-A`, `${REF} ${OTHER}`, `${OTHER} ${REF}`, REF.replace(/-/g, ''), REF.replace(/-/g, ' - ')]) {
    const r = await post({ world: { rows: { [ITEM]: { status: 'Rework Required', caseRef: onRow } } } });
    assertNotOnCase(r, `a row whose case number reads "${onRow}"`);
  }
  // sent as a number or a list of one, the other case's row is refused all the same
  for (const itemId of [Number(THEIRS), [THEIRS]]) assertNotOnCase(await post({ body: { itemId, reply: REPLY } }), 'another case\'s row, id not sent as text');
});

test('a row with NO case number (any Monday item that is not a document row): 404, nothing is posted', async () => {
  assertNotOnCase(await post({ body: { itemId: BLANK, reply: REPLY } }), 'a row with an empty case number');
  for (const [kind, onRow] of [['spaces only', '   '], ['a tab and a line break', '\t\n'], ['null', null], ['undefined', undefined]]) {
    const r = await post({ world: { rows: { [ITEM]: { status: 'Missing', caseRef: onRow } } } });
    assertNotOnCase(r, `a row whose case number is ${kind}`);
  }
  // Monday returns the item with no columns at all, or without a column list
  for (const [kind, item] of [['no columns', { column_values: [] }], ['no column list', {}]]) {
    assertNotOnCase(await post({ world: { rowRead: () => ({ items: [item] }) } }), `an item with ${kind}`);
  }
});

test('an id Monday does not return: 404, nothing is posted', async () => {
  assertNotOnCase(await post({ body: { itemId: GONE, reply: REPLY } }), 'an id Monday does not return');
  for (const [kind, answer] of [['an empty answer', {}], ['items: null', { items: null }], ['items: [null]', { items: [null] }], ['no answer at all', undefined]]) {
    assertNotOnCase(await post({ world: { rowRead: () => answer } }), `Monday answers ${kind}`);
  }
});

test('the three refusals are one and the same answer — nothing tells a visitor which rows exist or whose they are', async () => {
  const answers = [];
  for (const itemId of [THEIRS, BLANK, GONE]) { const r = await post({ body: { itemId, reply: REPLY } }); answers.push(JSON.stringify([r.out.status, r.out.body, r.lines])); }
  assert.equal(new Set(answers).size, 1, 'another case\'s row, a row with no case number and an unknown id are answered alike');
  assert.equal(answers[0], JSON.stringify([404, { success: false, error: NOT_ON_CASE }, []]));
});

/* ── Monday down ── */

test('the read of the row fails (Monday down): the route\'s own "Could not post reply." (500) with its own log line — nothing is posted', async () => {
  const r = await post({ world: { rowRead: () => { throw new Error('made-up outage'); } } });
  assertAnswered(r, 'read throws');
  assert.equal(r.out.status, 500);
  assert.deepEqual(r.out.body, { success: false, error: NO_POST }, 'today\'s sentence for a note that could not be posted');
  assert.deepEqual(r.kinds, ['case', 'row'], 'the read was tried once; NOTHING is posted');
  assert.deepEqual(r.lines, [`error: [DocForm] Reply error for item ${ITEM}: made-up outage`], 'today\'s log line, in today\'s shape');
});

test('the row is the case\'s own but the note cannot be posted: today\'s 500 "Could not post reply." and log line, as before', async () => {
  const r = await post({ world: { write: () => { throw new Error('made-up write failure'); } } });
  assertAnswered(r, 'write throws');
  assert.equal(r.out.status, 500);
  assert.deepEqual(r.out.body, { success: false, error: NO_POST });
  assert.deepEqual(r.kinds, ['case', 'row', 'write'], 'one read, one try at the note');
  assert.deepEqual(r.lines, [`error: [DocForm] Reply error for item ${ITEM}: made-up write failure`]);
});

/* ── the earlier refusals still answer first ── */

test('the earlier refusals answer first, exactly as before, and the row is NOT read: a bad row id, an empty reply, a reply that is too long', async () => {
  const refused = [
    ['a row id with letters', { itemId: 'abc', reply: REPLY }, BAD_ITEM],
    ['no row id', { reply: REPLY }, BAD_ITEM],
    ['a row id of 0', { itemId: 0, reply: REPLY }, BAD_ITEM],
    ['a negative row id', { itemId: '-700000101', reply: REPLY }, BAD_ITEM],
    ['two row ids in a list', { itemId: [ITEM, THEIRS], reply: REPLY }, BAD_ITEM],
    ['a row id that cannot be made text', { itemId: { toString: 1 }, reply: REPLY }, BAD_ITEM],
    ['an empty reply', { itemId: ITEM, reply: '' }, NEED_REPLY],
    ['a reply of spaces only', { itemId: ITEM, reply: '    ' }, NEED_REPLY],
    ['no reply', { itemId: ITEM }, NEED_REPLY],
    ['a reply that is not text', { itemId: ITEM, reply: 5 }, NEED_REPLY],
    ['a reply 5001 long', { itemId: ITEM, reply: 'x'.repeat(5001) }, TOO_LONG],
    // on another case's row too: the shape of the request is answered before the row is looked at
    ['an empty reply on another case\'s row', { itemId: THEIRS, reply: '' }, NEED_REPLY],
    ['a reply 5001 long on another case\'s row', { itemId: THEIRS, reply: 'x'.repeat(5001) }, TOO_LONG],
    ['a bad row id and an empty reply', { itemId: 'abc', reply: '' }, BAD_ITEM],
  ];
  for (const [kind, body, sentence] of refused) {
    const r = await post({ body });
    assertAnswered(r, kind);
    assert.equal(r.out.status, 400, kind);
    assert.deepEqual(r.out.body, { success: false, error: sentence }, `${kind}: today's sentence`);
    assert.deepEqual(r.kinds, ['case'], `${kind}: the link check's one read — the row is not read, nothing is posted`);
    assert.deepEqual(r.lines, [], `${kind}: no log line`);
  }
});

test('the link check still stands in front: no code, a wrong code, a case number that is not one — Monday is not asked for the row and nothing is posted', async () => {
  for (const [kind, opts, status, sentence, kinds] of [
    ['no code', { query: '' }, 401, GATE_NO_CODE, []],
    ['a wrong code', { query: `t=${WRONG}` }, 403, GATE_BAD_CODE, ['case']],
    ['the right code of this case on the address of another case', { caseRef: OTHER }, 403, GATE_BAD_CODE, ['case']],
    ['a case number that is not one', { caseRef: '2026/TEST/901' }, 400, BAD_CASE, []],
  ]) {
    for (const itemId of [ITEM, THEIRS]) {
      const r = await post({ ...opts, body: { itemId, reply: REPLY } });
      assertAnswered(r, kind);
      assert.equal(r.out.status, status, kind);
      assert.deepEqual(r.out.body, { success: false, error: sentence }, `${kind}: today's sentence`);
      assert.deepEqual(r.kinds, kinds, `${kind}: the row is not read, nothing is posted`);
    }
  }
});

/* ── staff ── */

test('a signed-in staff member on the documents page: the same rule — the case\'s own row posts as before, any other row is refused', async () => {
  const cookies = staffCookies();
  // every case is visible to staff here, so the link check asks Monday nothing
  assertPosted(await post({ query: '', cookies }), 'staff, the case\'s own row', { gate: [] });
  assertPosted(await post({ query: '', cookies, caseRef: REF.toLowerCase() }), 'staff, the case number typed in lower case', { gate: [], caseRef: REF.toLowerCase() });
  for (const [kind, itemId] of [['another case\'s row', THEIRS], ['a row with no case number', BLANK], ['an id Monday does not return', GONE]]) {
    assertNotOnCase(await post({ query: '', cookies, body: { itemId, reply: REPLY } }), `staff, ${kind}`, { gate: [] });
  }
});

/* ── what is logged ── */

test('no log line ever carries the reply or a code — posted, refused or failed', async () => {
  const secret = 'made-up private words 4417';
  const runs = [
    await post({ body: { itemId: ITEM, reply: secret } }),
    await post({ body: { itemId: THEIRS, reply: secret } }),
    await post({ body: { itemId: BLANK, reply: secret } }),
    await post({ body: { itemId: GONE, reply: secret } }),
    await post({ body: { itemId: ITEM, reply: secret }, world: { rowRead: () => { throw new Error('made-up outage'); } } }),
    await post({ body: { itemId: ITEM, reply: secret }, world: { write: () => { throw new Error('made-up write failure'); } } }),
    await post({ query: `t=${WRONG}`, body: { itemId: THEIRS, reply: secret } }),
  ];
  const all = runs.flatMap((r) => r.lines).join('\n');
  assert.ok(!all.includes(secret), 'the reply is in no log line');
  assert.ok(!/TDOT-[0-9a-f]{8}/i.test(all), 'no code is in any log line');
  assert.equal(runs.filter((r) => r.kinds.includes('write')).length, 2, 'a note is tried only for the case\'s own row');
});

/* ── the source ── */

test('source: inside the route\'s try, the row is read and checked BEFORE the note is posted; the earlier checks keep their order in front of the try; the sentence is the upload routes\' own', () => {
  const D = fs.readFileSync(path.join(__dirname, '../src/routes/documentUploadForm.js'), 'utf8');
  const P = fs.readFileSync(path.join(__dirname, '../src/routes/clientPortal.js'), 'utf8');
  const head = D.indexOf("router.post('/:caseRef/reply-note', requireClientOrStaff, async (req, res) => {");
  assert.ok(head > 0, 'the route, behind the link check');
  const end = D.indexOf('\nrouter.post(', head + 1);
  assert.ok(end > head, 'the route ends where the next one starts');
  const route = D.slice(head, end);

  const at = (needle) => { const i = route.indexOf(needle); assert.ok(i >= 0, `the route has: ${needle}`); assert.equal(route.indexOf(needle, i + 1), -1, `once only: ${needle}`); return i; };
  const order = [
    at('if (!validateCaseRef(caseRef)) {'),
    at('if (!validateItemId(itemId)) {'),
    at("if (typeof reply !== 'string' || !reply.trim()) {"),
    at('if (reply.length > MAX_REPLY_LENGTH) {'),
    at('\n  try {\n'),
    at('const row = await getDocumentRow(itemId);'),
    at(`return res.status(404).json({ success: false, error: '${NOT_ON_CASE}' });`),
    at('await mondayApi.query('),
    at('create_update(item_id: $itemId, body: $body)'),
    at('console.log(`[DocForm] Client reply posted for item ${itemId} on case ${caseRef}`);'),
    at('\n  } catch (err) {\n'),
    at('console.error(`[DocForm] Reply error for item ${itemId}:`, err.message);'),
    at(`return res.status(500).json({ success: false, error: '${NO_POST}' });`),
  ];
  assert.deepEqual(order, order.slice().sort((a, b) => a - b), 'the checks, the read of the row, its refusal, the note, the catch — in this order');

  // between the read and the note: the refusal, and no log line of its own
  const between = route.slice(order[5], order[7]);
  assert.doesNotMatch(between, /console\.(log|warn|error)/, 'a refusal writes no log line');
  assert.match(between, /\.toUpperCase\(\) !== caseRef\.toUpperCase\(\)/, 'the two case numbers are compared in upper case, as the upload route compares them');
  // the route still reads nothing of the request but what it read before
  assert.equal((route.match(/req\.(body|query|params|cookies|headers)\b/g) || []).join(','), 'req.params,req.body', 'the route reads the case number from the address and the row id and reply from the body, nothing else');

  // the sentence: the same words in all three places, letter for letter
  assert.equal(D.split(`error: '${NOT_ON_CASE}'`).length - 1, 2, 'the documents page: the upload route and this route');
  assert.equal(P.split(`error: '${NOT_ON_CASE}'`).length - 1, 1, 'the client portal\'s upload');
  // the page's reply box still posts to this route with the page's own case number and the row id from the page's list
  assert.ok(D.includes("fetch(withToken('/documents/' + encodeURIComponent(CASE_REF) + '/reply-note'), {"), 'the page posts to this route');
  assert.ok(D.includes('body:    JSON.stringify({ itemId: itemId, reply: reply }),'), 'with the row id and the reply');
});
