'use strict';
/**
 * One crafted questionnaire save could fill the memory of the whole app
 * (review of 2026-12-29) — in the save itself, before any PDF is built.
 *
 * The answers file is written with every level of nesting on its own indented
 * line. A page saves plain text answers; a request that puts lists INSIDE
 * lists in an answer (or in place of one, or of the completion) was written
 * far larger than it came: 1,000 levels around 100,000 zeros — a 200 KB
 * request — became a 200 MB file and took 730 MB of memory; 490 KB became
 * 504 MB and 1.3 GB.
 *
 * Such a save is now refused (400) by the three client save routes before
 * anything is read or written. Nothing a form page sends changes, and one
 * level (a completion sent as [90]) passes as before: the pins at the end.
 * The routes run in a child process with a kill timer and a memory
 * cap; storage, the access check, the board sync and the PDF are replaced in
 * memory. Every name and number here is made up.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');

const SVC_PATH    = require.resolve('../src/services/htmlQuestionnaireService');
const ROUTE_PATH  = require.resolve('../src/routes/htmlQuestionnaireForm');
const DRIVE_PATH  = require.resolve('../src/services/oneDriveService');
const PDF_PATH    = require.resolve('../src/services/questionnairePdfService');

// `body` runs in a child process (async) and what it returns comes back. The child is stopped after `limitMs`
// and cannot use more than `heapMb` of memory for its objects.
function inChild(body, { limitMs, heapMb = 256 }) {
  const script = `
    (async () => {
      const t0 = Date.now();
      const out = await (async () => { ${body} })();
      process.stdout.write('\\n' + JSON.stringify({ ms: Date.now() - t0, out }));
      process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, [`--max-old-space-size=${heapMb}`, '-e', script], { encoding: 'utf8', timeout: limitMs, maxBuffer: 16 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the child process was stopped after ${limitMs} ms — the save no longer finishes in time`);
  assert.equal(r.status, 0, `the child process failed (${r.signal || `exit ${r.status}`}): ${String(r.stderr).slice(-400)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// ─── Lists inside an answer ──────────────────────────────────────────────────

// The three client save routes, driven in a child process: storage, the access check, the board sync and the PDF
// are replaced in memory, so nothing leaves the process. Returns what each request was answered and what was stored.
const ROUTES = `
  const oneDrive = require(${JSON.stringify(DRIVE_PATH)});
  const stored = new Map(); let reads = 0;
  oneDrive.readFile = async ({ filename }) => { reads++; return stored.has(filename) ? stored.get(filename) : null; };
  oneDrive.uploadFile = async ({ filename, buffer }) => { stored.set(filename, buffer); return { id: 'x' }; };
  oneDrive.ensureClientFolder = async () => ({ id: 'f' });
  const svc = require(${JSON.stringify(SVC_PATH)});
  let asked = 0;
  svc.validateAccess = async () => { asked++; return { itemId: '9001', clientName: 'Made Up Person', caseType: 'Made Up Type', caseSubType: '', formFiles: { primary: '99. Made Up Form - Questionnaire.html' } }; };
  svc.syncProgressToMonday = () => Promise.resolve();
  svc.markSubmitted = async () => {}; svc.markAllSubmitted = async () => {};
  require(${JSON.stringify(PDF_PATH)}).scheduleDraftPdf = () => {};
  const router = require(${JSON.stringify(ROUTE_PATH)});
  const handlerOf = (name) => { const l = router.stack.find((x) => x.route && x.route.path === '/:caseRef/' + name && x.route.methods.post); return l.route.stack[l.route.stack.length - 1].handle; };
  const post = async (name, raw) => {
    let status = 200, answer = null;
    const res = { status(c) { status = c; return res; }, json(o) { answer = o; return res; } };
    const log = console.log, err = console.error; console.log = console.error = () => {};
    try { await handlerOf(name)({ params: { caseRef: '2026-TEST-901' }, body: JSON.parse(raw), query: {}, headers: {}, cookies: {} }, res); } finally { console.log = log; console.error = err; }
    return { status, answer };
  };
  const nest = (depth, zeros) => '['.repeat(depth) + Array(zeros).fill('0').join(',') + ']'.repeat(depth);
`;

test('a save with lists nested inside an answer, in place of one, or as the completion is refused before anything is read or written (500 levels around 5,000 zeros was written as a 5 MB file)', () => {
  const { out } = inChild(`${ROUTES}
    const plain = '{"section":"S","label":"q","key":"k","value":"v"}';
    const deep = nest(500, 5000);
    const answers = {
      inAnAnswer:   await post('save', '{"token":"t","formKey":"primary","completionPct":40,"fields":[' + plain + ',{"section":"S","label":"q2","key":"k2","value":"v","extra":' + deep + '}]}'),
      asTheValue:   await post('save', '{"token":"t","formKey":"primary","completionPct":40,"fields":[{"section":"S","label":"q","key":"k","value":{"a":["b"]}}]}'),
      listInAList:  await post('save', '{"token":"t","formKey":"primary","completionPct":40,"fields":[[[["a"]]],' + plain + ']}'),
      asAnAnswer:   await post('save', '{"token":"t","formKey":"primary","completionPct":40,"fields":[' + deep + ']}'),
      asCompletion: await post('save', '{"token":"t","formKey":"primary","completionPct":' + deep + ',"fields":[' + plain + ']}'),
      submit:       await post('submit', '{"token":"t","formKey":"primary","completionPct":90,"fields":[{"section":"S","label":"q","key":"k","value":' + deep + '}]}'),
      submitAll:    await post('submit-all', '{"token":"t","members":[{"formKey":"primary","completionPct":90,"fields":[' + plain + ']},{"formKey":"spouse","completionPct":90,"fields":[{"section":"S","label":"q","key":"k","value":"v","extra":' + deep + '}]}]}'),
      submitAllPct: await post('submit-all', '{"token":"t","members":[{"formKey":"primary","completionPct":[[90]],"total":10,"filled":9,"fields":[' + plain + ']}]}'),
      submitPct:    await post('submit', '{"token":"t","formKey":"primary","completionPct":[[90]],"fields":[' + plain + ']}'),
    };
    return { answers, asked, reads, files: [...stored.keys()] };`, { limitMs: 30000 });
  for (const [name, a] of Object.entries(out.answers)) {
    assert.equal(a.status, 400, `${name}: answered ${a.status} ${JSON.stringify(a.answer)}`);
    assert.deepEqual(a.answer, { error: 'fields must be plain answers (text only)' }, name);
  }
  assert.equal(out.asked, 0, 'refused before the access check');
  assert.equal(out.reads, 0, 'nothing was read');
  assert.deepEqual(out.files, [], 'nothing was written');
});

test('pins: a page\'s own save is stored exactly as before — and one level (a number, true/false, nothing, a completion sent as [90]) still passes', () => {
  const { out } = inChild(`${ROUTES}
    const fields = [{ section: 'Part One \u203a Details', label: 'Full name', key: 'a1', value: 'Made Up Person' },
                    { section: 'Part Two \u203a Jobs \u203a Table', label: 'Employer \u2014 Row 1', key: 'p-tbl-ma-jobs-r1-employer', value: 'Made Up Co' },
                    { section: 'Part Two \u203a Jobs \u203a Table', label: 'From \u2014 Row 1', key: 'p-tbl-ma-jobs-r1-from', value: '' }];
    // the case's people: a save goes only into a form the case has
    stored.set('questionnaire-members-2026-TEST-901.json', Buffer.from(JSON.stringify({ members: ['primary', 'spouse', 'child-1', 'odd', 'num', 'list', 'flat'].map((key) => ({ key })) })));
    const save = await post('save', JSON.stringify({ token: 't', formKey: 'primary', completionPct: 40, aggregatePct: 40, manual: true, memberLabel: 'Primary Applicant', fields, formFile: '99. Made Up Form - Questionnaire.html' }));
    const text = stored.get('questionnaire-2026-TEST-901-primary.json').toString('utf8');
    const submit = await post('submit', JSON.stringify({ token: 't', formKey: 'spouse', completionPct: 90, fields }));
    const all = await post('submit-all', JSON.stringify({ token: 't', members: [{ formKey: 'child-1', completionPct: 90, total: 10, filled: 9, fields }] }));
    // not what a page sends, but plain: accepted or refused exactly as before this check (a value that is not text fails the save's own count afterwards)
    const odd = await post('save', JSON.stringify({ token: 't', formKey: 'odd', completionPct: '40', fields: [{ section: 'S', label: 'q', key: 'k', value: '', n: 5, b: true, z: null }] }));
    const numberValue = await post('save', JSON.stringify({ token: 't', formKey: 'num', completionPct: 40, fields: [{ section: 'S', label: 'q', key: 'k', value: 5 }] }));
    // ONE plain list or object as a value is not deep: left to the save's own answer, as before (never this check's 400)
    const listValue = await post('save', JSON.stringify({ token: 't', formKey: 'num', completionPct: 40, fields: [{ section: 'S', label: 'q', key: 'k', value: ['x'] }] }));
    const objectValue = await post('save', JSON.stringify({ token: 't', formKey: 'num', completionPct: 40, fields: [{ section: 'S', label: 'q', key: 'k', value: { a: 1 } }] }));
    const extraList = await post('save', JSON.stringify({ token: 't', formKey: 'odd', completionPct: 40, fields: [{ section: 'S', label: 'q', key: 'k', value: '', extra: ['x', 1, null] }] }));
    // one level, as before: a completion sent as a list of one, an answer sent as a list of plain values
    const listOfOne = await post('submit', JSON.stringify({ token: 't', formKey: 'list', completionPct: [90], fields }));
    const listAnswer = await post('save', JSON.stringify({ token: 't', formKey: 'flat', completionPct: 40, fields: [['a', 1, null, true]] }));
    return { save, submit, all, odd, numberValue, listValue, objectValue, extraList, listOfOne, listAnswer, text, fields, files: [...stored.keys()].filter((f) => !f.startsWith('questionnaire-members-')).sort() };`, { limitMs: 30000 });
  assert.deepEqual(out.save, { status: 200, answer: { ok: true } });
  assert.deepEqual(out.submit, { status: 200, answer: { ok: true } });
  assert.deepEqual(out.all, { status: 200, answer: { ok: true } });
  assert.deepEqual(out.odd, { status: 200, answer: { ok: true } });
  assert.equal(out.numberValue.status, 500, 'as before: the count of filled answers fails on a value that is not text');
  assert.equal(out.listValue.status, 500, 'a value that is one plain list: the save\'s own answer, as before');
  assert.equal(out.objectValue.status, 500, 'a value that is one plain object: the save\'s own answer, as before');
  for (const a of [out.numberValue, out.listValue, out.objectValue]) assert.notEqual(a.answer && a.answer.error, 'fields must be plain answers (text only)');
  assert.deepEqual(out.extraList, { status: 200, answer: { ok: true } });
  assert.deepEqual(out.listOfOne, { status: 200, answer: { ok: true } });
  assert.deepEqual(out.listAnswer, { status: 200, answer: { ok: true } });
  const parsed = JSON.parse(out.text);
  assert.deepEqual(parsed.fields, out.fields);
  assert.equal(out.text, JSON.stringify({ fields: out.fields, completionPct: 40, savedAt: parsed.savedAt, formFile: '99. Made Up Form - Questionnaire.html' }, null, 2), 'the file is written as it always was');
  // (the "num" saves fail in the save's own count of filled answers; whether their file was written first is not this check's business)
  assert.deepEqual(out.files.filter((n) => !n.endsWith('-num.json')), ['child-1', 'flat', 'list', 'odd', 'primary', 'spouse'].map((k) => `questionnaire-2026-TEST-901-${k}.json`));
});
