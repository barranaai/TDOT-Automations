'use strict';

// Questionnaire edition ("era") hardening — stage 1, 2026-11-30. Runs for EVERY form.
//
//  1a  the era cache (and the one-resolution-at-a-time map) is keyed by the case
//      AND the form files asked about — an answer for one form set is never
//      handed to a question about another;
//  1b  a save that writes a NEW file, or changes the file's form record, forgets
//      the case's cached era at once (so does an admin restore) — and so does a
//      write that REPORTS a failure, because it may have landed all the same;
//  1c  a file that records a form name this build does not know is never saved
//      over and never loaded into the client's page — "temporarily unavailable",
//      nothing written. A file with no record, or with any name this build
//      knows (of any form), behaves exactly as before;
//  1d  one log line whenever a file's form record changes — case reference and
//      form file names only.
//
// Fakes only: storage is an in-memory map; no live service is called.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');

const svc      = require('../src/services/htmlQuestionnaireService');
const oneDrive = require('../src/services/oneDriveService');
const formMap  = require('../config/questionnaireFormMap');
const { LEGACY_FORM_FILES, knownFormFiles, isKnownFormFile, resolveForm } = formMap;

const AUG1 = '1. Express Entry - PNP - PR Application -  Questionnaire - August 2026.html';
const APR1 = '1. Express Entry - PNP - PR Application -  Questionnaire - April 2025.html';
const AUG2 = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnaire - August 2026.html';
const APR2 = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnair - April 2025.html';
const F6   = '6. Express Entry Profile - PNP Profile Creation - Questionnair - July 2025.html';
const F19  = resolveForm('OINP', 'Workforce Priority Stream + CEC Profile (New Client)').primary;
const F20  = resolveForm('OINP', 'Workforce Priority Stream (Existing Client)').primary;
// A name no table of this build holds — what a NEWER build would record.
const UNKNOWN = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Zzz 2099.html';

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

let N = 0;
const freshRef = () => `2026-EH-${String(++N).padStart(3, '0')}`;   // unique per test — the era cache is per case
const qFile = (caseRef, key) => `questionnaire-${caseRef}-${key}.json`;
const ANSWER = { section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'Made Up' };
const SECRETS = [{ section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'Zyxwv-Answer-One' }, { section: 'Main Applicant', label: 'SIN number', key: 'ma-sin', value: '999-888-777' }];
const FILE_KEYS = ['primary', 'primary-additional', 'spouse', 'child-1-additional'];   // main applicant, second form, member, member's second form

// In-memory storage. store[filename] = text. log = every storage call, in order.
function storage(initial = {}, { readDelayMs = 0 } = {}) {
  const store = { ...initial };
  const log = [];
  const restores = [
    stub(oneDrive, 'readFile', async (a) => {
      log.push(`read ${a.filename}`);
      if (readDelayMs) await new Promise((r) => setTimeout(r, readDelayMs));
      return store[a.filename] != null ? Buffer.from(store[a.filename]) : null;
    }),
    stub(oneDrive, 'uploadFile', async (a) => { log.push(`upload ${a.filename}`); store[a.filename] = a.buffer.toString('utf8'); }),
    stub(oneDrive, 'ensureClientFolder', async () => { log.push('ensureFolder'); }),
    // Stage 2 (2026-11-30): with no members list file the era resolver lists the
    // folder to find member files — the listing is the store's own file names.
    stub(oneDrive, 'listFiles', async () => { log.push('list'); return Object.keys(store).map((name) => ({ name })); }),
  ];
  return {
    store, log,
    resolutions: (caseRef) => log.filter((l) => l === `read questionnaire-members-${caseRef}.json`).length,   // one members-list read per era resolution
    writes: () => log.filter((l) => l.startsWith('upload') || l === 'ensureFolder'),
    restore: () => restores.forEach((r) => r()),
  };
}

// Capture console output while fn runs.
async function withConsole(fn) {
  const lines = [];
  const restores = ['log', 'warn', 'error'].map((k) => stub(console, k, (...a) => { lines.push(a.map(String).join(' ')); }));
  try { await fn(lines); } finally { restores.forEach((r) => r()); }
  return lines;
}
const quiet = (fn) => withConsole(fn);

const resolve = (caseRef, formFiles) => svc.versionFormFilesForCase({ clientName: 'T', caseRef, formFiles });
const save = (caseRef, formKey, fields, formFile) => svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey, fields, completionPct: 10, formFile });

// ─── 1a — the cache is per case AND per form set ─────────────────────────────

test('1a: an era answer cached for one form set is never returned for another form set of the same case', async () => {
  const caseRef = freshRef();
  // The case is first asked about as "profile form + form 1" and its form-1 file records April.
  const s = storage({ [qFile(caseRef, 'primary-additional')]: JSON.stringify({ formFile: APR1, fields: [ANSWER] }) });
  try {
    const first = await resolve(caseRef, { primary: F6, additional: AUG1, memberTypes: ['x'] });
    assert.equal(first.primary, F6);
    assert.equal(first.additional, APR1, 'the April record pins form 1');
    // The case type is corrected; within the minute the case is asked about as form 2.
    const second = await resolve(caseRef, { primary: AUG2, additional: null, memberTypes: [] });
    assert.notEqual(second.primary, F6, 'the answer for the old form set is NOT handed back');
    assert.ok(second.primary === AUG2 || second.primary === APR2, 'the answer is about form 2');
    assert.equal(second.additional, null);
    assert.equal(s.resolutions(caseRef), 2, 'the second form set was worked out from storage, not from the cache');
  } finally { s.restore(); }
});

test('1a: each form set keeps its own cached answer — asking again about either costs nothing', async () => {
  const caseRef = freshRef();
  const s = storage({});
  try {
    const setA = { primary: AUG1, additional: null };
    const setB = { primary: AUG2, additional: null };
    await resolve(caseRef, setA);
    await resolve(caseRef, setB);
    assert.equal(s.resolutions(caseRef), 2);
    const reads = s.log.length;
    assert.equal((await resolve(caseRef, setA)).primary, AUG1);
    assert.equal((await resolve(caseRef, setB)).primary, AUG2);
    assert.equal((await resolve(caseRef, setA)).primary, AUG1);
    assert.equal(s.log.length, reads, 'repeat questions inside the minute read nothing');
  } finally { s.restore(); }
});

test('1a: the second form of a set is part of the key (same first form, different second form)', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary-additional')]: JSON.stringify({ formFile: APR1, fields: [ANSWER] }) });
  try {
    // Two sets that share the FIRST form and differ only in the second.
    const withForm1 = await resolve(caseRef, { primary: F6, additional: AUG1 });
    assert.equal(withForm1.primary, F6);
    assert.equal(withForm1.additional, APR1, 'the April record pins form 1');
    assert.equal(s.resolutions(caseRef), 1);
    const withForm2 = await resolve(caseRef, { primary: F6, additional: AUG2 });
    assert.equal(withForm2.primary, F6);
    assert.ok(withForm2.additional === AUG2 || withForm2.additional === APR2, 'the answer is about form 2 — never the form-1 answer of the other set');
    assert.equal(s.resolutions(caseRef), 2, 'the second set was worked out from storage, not handed the first set\'s cached answer');
  } finally { s.restore(); }
});

test('1a: a single-form question never gets a two-form answer', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary-additional')]: JSON.stringify({ formFile: APR1, fields: [ANSWER] }) });
  try {
    const withForm1 = await resolve(caseRef, { primary: F6, additional: AUG1 });
    assert.equal(withForm1.additional, APR1);
    const alone = await resolve(caseRef, { primary: AUG1, additional: null });
    assert.equal(alone.additional, null);
    assert.ok(alone.primary === AUG1 || alone.primary === APR1);
  } finally { s.restore(); }
});

test('1a: a burst of questions about the SAME form set still costs one resolution; two form sets cost two', async () => {
  const caseRef = freshRef();
  const s = storage({}, { readDelayMs: 15 });
  try {
    const setA = { primary: AUG1, additional: null };
    const setB = { primary: AUG2, additional: null };
    const out = await Promise.all([resolve(caseRef, setA), resolve(caseRef, setA), resolve(caseRef, setA), resolve(caseRef, setB), resolve(caseRef, setB)]);
    assert.deepEqual(out.map((r) => r.primary), [AUG1, AUG1, AUG1, AUG2, AUG2]);
    assert.equal(s.resolutions(caseRef), 2, 'one resolution per form set, however many callers');
  } finally { s.restore(); }
});

test('1a: the cache key is built from the case and both form file names', () => {
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const fn = src.slice(src.indexOf('async function versionFormFilesForCase'), src.indexOf('function editionFromLabels'));
  assert.match(fn, /const cacheKey = _eraCacheKey\(clientName, caseRef, formFiles\);/);
  assert.match(fn, /_eraCache\.get\(cacheKey\)/);
  assert.match(fn, /_eraInFlight\.get\(cacheKey\)/, 'the in-flight map uses the same key');
  assert.match(fn, /formFiles\.primary\) \|\| '', \(formFiles && formFiles\.additional\) \|\| ''\]\.join\('::'\)/);
  assert.doesNotMatch(fn, /const cacheKey = `\$\{clientName\}::\$\{caseRef\}`;/, 'the old case-only key is gone');
});

// ─── 1b — a save that creates the file or changes its record clears the cache ─

test('1b: no file → resolve → save recording the older edition → resolve AT ONCE sees the new record', async () => {
  const caseRef = freshRef();
  const s = storage({});
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1, 'no file yet: the current edition (now cached)');
    await quiet(() => save(caseRef, 'primary', [ANSWER], APR1));   // an April page still open in a browser saves first
    assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, APR1);
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the very next question follows the file — not the minute-old cache');
  } finally { s.restore(); }
});

test('1b: a NEW file that records no form name still clears the cache (an unrecorded file pins the older edition)', async () => {
  const caseRef = freshRef();
  const s = storage({});
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1, 'no file yet: the current edition (now cached)');
    assert.equal(s.resolutions(caseRef), 1);
    await quiet(() => save(caseRef, 'primary', [ANSWER], ''));   // no form name came with the save
    assert.ok(!JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, 'the new file records no form');
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the very next question follows the file');
    assert.equal(s.resolutions(caseRef), 2, 'worked out from storage again — the file being NEW is what cleared the cache');
  } finally { s.restore(); }
});

test('1b: a save clears EVERY cached form set of the case, not just one', async () => {
  const caseRef = freshRef();
  const s = storage({});
  try {
    const setA = { primary: AUG1, additional: null };
    const setB = { primary: AUG1, additional: AUG2 };
    assert.equal((await resolve(caseRef, setA)).primary, AUG1);
    assert.equal((await resolve(caseRef, setB)).primary, AUG1);
    assert.equal(s.resolutions(caseRef), 2, 'both sets are cached');
    await quiet(() => save(caseRef, 'primary', [ANSWER], APR1));
    // asked in the other order than they were cached
    assert.equal((await resolve(caseRef, setB)).primary, APR1, 'set B follows the file');
    assert.equal((await resolve(caseRef, setA)).primary, APR1, 'set A follows the file');
    assert.equal(s.resolutions(caseRef), 4, 'both were worked out again');
  } finally { s.restore(); }
});

// Storage whose NEXT upload lands (the file is stored) but reports a failure.
function landsThenFails(initial = {}) {
  const s = storage(initial);
  let failNext = true;
  const restoreUpload = stub(oneDrive, 'uploadFile', async (a) => {
    s.log.push(`upload ${a.filename}`);
    s.store[a.filename] = a.buffer.toString('utf8');
    if (failNext) { failNext = false; throw new Error('gateway error (after the write landed)'); }
  });
  return { ...s, restore: () => { restoreUpload(); s.restore(); } };
}

test('1b: a write that LANDS but reports a failure still clears the cache — the retry would find nothing to clear', async () => {
  const caseRef = freshRef();
  const s = landsThenFails({});
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1, 'no file yet: the current edition (now cached)');
    assert.equal(s.resolutions(caseRef), 1);
    const lines = await withConsole(async () => {
      await assert.rejects(save(caseRef, 'primary', [ANSWER], APR1), /gateway error/, 'the failure reaches the caller unchanged');
      assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, APR1, 'yet the file is there, recording the older edition');
      await save(caseRef, 'primary', [ANSWER], APR1);            // the page retries: file exists, same record
    });
    assert.equal(lines.filter((l) => /form record changed/.test(l)).length, 0, 'no "record changed" line: neither save knew of a change');
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the next question follows the file — not the minute-old cache');
    assert.equal(s.resolutions(caseRef), 2, 'storage was read again');
  } finally { s.restore(); }
});

test('1b: a failed write clears the cache even when the retry never comes', async () => {
  const caseRef = freshRef();
  const s = landsThenFails({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: AUG1, fields: [ANSWER] }) });
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1);
    await quiet(() => assert.rejects(save(caseRef, 'primary', [ANSWER], APR1)));
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the record that landed is followed at once');
    assert.equal(s.resolutions(caseRef), 2);
  } finally { s.restore(); }
});

test('1b: a save that CHANGES the recorded form clears the cache; the next question follows the new record', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: AUG1, fields: [ANSWER] }) });
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1);
    await quiet(() => save(caseRef, 'primary', [ANSWER], APR1));
    assert.equal((await resolve(caseRef, ff)).primary, APR1);
  } finally { s.restore(); }
});

test('1b: a member file written new clears the cache of the whole case', async () => {
  const caseRef = freshRef();
  const s = storage({ [`questionnaire-members-${caseRef}.json`]: JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] }) });
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1);
    await quiet(() => save(caseRef, 'spouse', [ANSWER], APR1));
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the old record in the member file pins the case at once');
  } finally { s.restore(); }
});

test('1b: an ordinary save (file exists, same record) does NOT clear the cache — autosaves stay cheap', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: AUG1, fields: [ANSWER] }) });
  try {
    const ff = { primary: AUG1, additional: null };
    await resolve(caseRef, ff);
    assert.equal(s.resolutions(caseRef), 1);
    const lines = await withConsole(async () => {
      await save(caseRef, 'primary', [{ ...ANSWER, value: 'Changed' }], AUG1);
      await save(caseRef, 'primary', [{ ...ANSWER, value: 'Changed again' }], '');   // no echo: the record is kept
    });
    assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, AUG1);
    await resolve(caseRef, ff);
    assert.equal(s.resolutions(caseRef), 1, 'still served from the cache');
    assert.equal(lines.filter((l) => /form record changed/.test(l)).length, 0, 'and no "record changed" line');
  } finally { s.restore(); }
});

test('1b: clearing one case leaves every other case cached', async () => {
  const a = freshRef(); const b = freshRef();
  const s = storage({});
  try {
    const ff = { primary: AUG1, additional: null };
    await resolve(a, ff); await resolve(b, ff);
    await quiet(() => save(a, 'primary', [ANSWER], AUG1));        // new file on case a
    await resolve(a, ff); await resolve(b, ff);
    assert.equal(s.resolutions(a), 2, 'case a was worked out again');
    assert.equal(s.resolutions(b), 1, 'case b was not touched');
    // a case reference that is the start of another is not confused with it
    assert.equal(svc.clearEraCache(b.slice(0, -1)), 0);
    await resolve(b, ff);
    assert.equal(s.resolutions(b), 1);
  } finally { s.restore(); }
});

test('1b: a resolution still reading when the save lands does not put its old answer back in the cache', async () => {
  const caseRef = freshRef();
  const ff = { primary: AUG1, additional: null };
  const store = {};
  let gate; const held = new Promise((r) => { gate = r; });
  let holdReads = true;
  const restores = [
    stub(oneDrive, 'readFile', async (a) => {
      const seen = store[a.filename] != null ? Buffer.from(store[a.filename]) : null;   // what storage held when the read was made
      if (holdReads && !a.filename.includes('members')) await held;
      return seen;
    }),
    stub(oneDrive, 'uploadFile', async (a) => { store[a.filename] = a.buffer.toString('utf8'); }),
    stub(oneDrive, 'ensureClientFolder', async () => {}),
    stub(oneDrive, 'listFiles', async () => Object.keys(store).map((name) => ({ name }))),   // stage 2: no members list → the folder is listed (not held)
  ];
  try {
    const early = resolve(caseRef, ff);                        // starts reading: no file yet
    await new Promise((r) => setTimeout(r, 10));
    holdReads = false;                                         // the save's own read is not held
    await quiet(() => save(caseRef, 'primary', [ANSWER], APR1));   // the file is written, recording April
    const late = resolve(caseRef, ff);                         // asked AFTER the save, while the early resolution is still reading
    await new Promise((r) => setTimeout(r, 10));
    gate();                                                    // the early resolution now finishes on what it read: "no file"
    assert.equal((await early).primary, AUG1, 'the caller that asked before the save gets the answer of that moment');
    assert.equal((await late).primary, APR1, 'a question asked after the save does not join the resolution that started before it');
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'but that answer was not cached — the next question reads the file');
  } finally { restores.forEach((r) => r()); }
});

const restoreWrite = (caseRef, formKey, writtenText, currentText) => svc.writeRestoredFile({
  clientName: 'T', caseRef, formKey, filename: qFile(caseRef, formKey), buffer: Buffer.from(writtenText, 'utf8'), currentText,
});

test('1b: an admin restore of a version recording another edition — the next question follows the restored file at once', async () => {
  const caseRef = freshRef();
  const current = JSON.stringify({ formFile: AUG1, fields: SECRETS });
  const version = JSON.stringify({ formFile: APR1, fields: SECRETS });
  const s = storage({ [qFile(caseRef, 'primary')]: current });
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1);
    assert.equal(s.resolutions(caseRef), 1);
    let out;
    const lines = await withConsole(async () => { out = await restoreWrite(caseRef, 'primary', version, current); });
    assert.deepEqual(out, { isNew: false, changed: true });
    assert.equal(s.store[qFile(caseRef, 'primary')], version, 'exactly the given bytes were written');
    assert.deepEqual(s.writes(), [`upload ${qFile(caseRef, 'primary')}`], 'one upload, nothing else written');
    assert.deepEqual(lines, [`[HtmlQ] form record changed for ${caseRef}/primary: "${AUG1}" -> "${APR1}"`], 'one line, carrying the real case reference and the two form names');
    assert.ok(!lines.join('\n').includes('Zyxwv') && !lines.join('\n').includes('999-888'), 'no answer in the log');
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the restored record is followed at once');
    assert.equal(s.resolutions(caseRef), 2);
  } finally { s.restore(); }
});

test('1b: an admin restore ALWAYS clears the case\'s cache — same record, no record, no current file, a member file', async () => {
  for (const [label, formKey, currentText, writtenText, expectOut, expectLine] of [
    ['same record',     'primary', JSON.stringify({ formFile: AUG1, fields: [ANSWER] }), JSON.stringify({ formFile: AUG1, fields: [] }), { isNew: false, changed: false }, null],
    ['record removed',  'primary', JSON.stringify({ formFile: AUG1, fields: [ANSWER] }), JSON.stringify([ANSWER]),                       { isNew: false, changed: true },  '"AUG" -> (none)'],
    ['no current file', 'primary', null,                                                 JSON.stringify({ formFile: AUG1, fields: [ANSWER] }), { isNew: true, changed: true }, '(new file) -> "AUG"'],
    ['member file',     'spouse',  JSON.stringify({ formFile: AUG1, fields: [ANSWER] }), JSON.stringify({ formFile: AUG1, fields: [ANSWER] }), { isNew: false, changed: false }, null],
  ]) {
    const caseRef = freshRef();
    const s = storage(currentText == null ? {} : { [qFile(caseRef, formKey)]: currentText });
    try {
      const ff = { primary: AUG1, additional: null };
      await resolve(caseRef, ff);
      assert.equal(s.resolutions(caseRef), 1, label);
      let out;
      const lines = await withConsole(async () => { out = await restoreWrite(caseRef, formKey, writtenText, currentText); });
      assert.deepEqual(out, expectOut, label);
      assert.deepEqual(lines, expectLine ? [`[HtmlQ] form record changed for ${caseRef}/${formKey}: ${expectLine.replace('AUG', AUG1)}`] : [], label);
      await resolve(caseRef, ff);
      assert.equal(s.resolutions(caseRef), 2, `${label}: the cache was cleared`);
    } finally { s.restore(); }
  }
});

test('1b: an admin restore whose write lands but reports a failure still clears the cache, and logs no change', async () => {
  const caseRef = freshRef();
  const current = JSON.stringify({ formFile: AUG1, fields: [ANSWER] });
  const version = JSON.stringify({ formFile: APR1, fields: [ANSWER] });
  const s = landsThenFails({ [qFile(caseRef, 'primary')]: current });
  try {
    const ff = { primary: AUG1, additional: null };
    assert.equal((await resolve(caseRef, ff)).primary, AUG1);
    const lines = await withConsole(() => assert.rejects(restoreWrite(caseRef, 'primary', version, current), /gateway error/));
    assert.deepEqual(lines, [], 'nothing logged by the helper — the route reports the failure');
    assert.equal((await resolve(caseRef, ff)).primary, APR1, 'the version that landed is followed at once');
    assert.equal(s.resolutions(caseRef), 2);
  } finally { s.restore(); }
});

test('1b: the admin restore route writes through that helper — after the dry-run answer, with the case\'s own reference', () => {
  const src = fs.readFileSync(require.resolve('../src/server.js'), 'utf8');
  const i = src.indexOf("app.post('/admin/questionnaire/:caseRef/restore'");
  const block = src.slice(i, src.indexOf('\n});', i));
  const code = block.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');   // comments do not count
  assert.doesNotMatch(code, /oneDrive\.uploadFile\(/, 'the route has no write of its own that could skip the bookkeeping');
  assert.equal((code.match(/svc\.writeRestoredFile\(/g) || []).length, 1);
  const call = code.indexOf('await svc.writeRestoredFile({');
  assert.ok(call > 0, 'the write is awaited');
  assert.ok(code.indexOf('if (dryRun) return res.json(') > 0 && code.indexOf('if (dryRun) return res.json(') < call, 'a dry run answers before the write');
  assert.ok(call < code.indexOf('RESTORED'), 'and "RESTORED" is logged only after it');
  const args = code.slice(call, code.indexOf('});', call));
  assert.match(args, /\{\s*clientName, caseRef, formKey, filename, currentText,\s*buffer: plan\.rewritten \? Buffer\.from\(plan\.text, 'utf8'\) : buf,\s*$/);
  // every line that leads to the write is live code: nothing like "if (false)" in front of it
  const line = code.slice(code.lastIndexOf('\n', call) + 1, call);
  assert.match(line, /^\s*$/, 'the call starts its own statement');

  // the helper itself: clearAlways clears even when the record is the same
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: AUG1, fields: [ANSWER] }) });
  return (async () => {
    try {
      const ff = { primary: AUG1, additional: null };
      await resolve(caseRef, ff);
      const lines = await withConsole(() => {
        const r = svc.noteFormFileWritten({ caseRef, formKey: 'primary', before: AUG1, after: AUG1, clearAlways: true });
        assert.deepEqual(r, { isNew: false, changed: false });
      });
      assert.equal(lines.length, 0, 'same record: nothing logged');
      await resolve(caseRef, ff);
      assert.equal(s.resolutions(caseRef), 2, 'the cache was cleared');
    } finally { s.restore(); }
  })();
});

test('1b: recordedFormFileOf reads the record of a saved file\'s text, and nothing else', () => {
  assert.equal(svc.recordedFormFileOf(JSON.stringify({ formFile: AUG1, fields: [] })), AUG1);
  assert.equal(svc.recordedFormFileOf(JSON.stringify({ fields: [] })), '');
  assert.equal(svc.recordedFormFileOf(JSON.stringify([ANSWER])), '', 'a plain list of answers records nothing');
  assert.equal(svc.recordedFormFileOf('not json'), '');
  assert.equal(svc.recordedFormFileOf(null), '');
  assert.equal(svc.recordedFormFileOf('null'), '');
});

// ─── 1c — a recorded form name this build does not know ─────────────────────

test('1c: "known" = every form file named in the form map tables, of any form; nothing else', () => {
  const known = knownFormFiles();
  // every file-name constant written in the config is known
  const src = fs.readFileSync(require.resolve('../config/questionnaireFormMap'), 'utf8');
  const constants = [...src.matchAll(/^const F\d+(?:_LEGACY)?\s*=\s*'([^']+\.html)';/gm)].map((m) => m[1]);
  assert.ok(constants.length >= 19, `found the file-name constants (${constants.length})`);
  for (const name of constants) assert.equal(isKnownFormFile(name), true, `known: ${name}`);
  assert.equal(known.size, new Set(constants).size, 'and the known set holds nothing but those constants');
  for (const [cur, leg] of Object.entries(LEGACY_FORM_FILES)) { assert.ok(known.has(cur)); assert.ok(known.has(leg)); }
  // every form a case type / sub-type resolves to is known
  for (const [type, sub] of [['OINP', null], ['OINP', 'Workforce Priority Stream + CEC Profile (New Client)'], ['OINP', 'Workforce Priority Stream (Existing Client)'],
    ['PGWP', null], ['SOWP', 'Outland (Spouse or Child)'], ['Visitor Visa', 'Both Parents'], ['Canadian Experience Class (EE after ITA)', null]]) {
    const f = resolveForm(type, sub);
    assert.equal(isKnownFormFile(f.primary), true);
    if (f.additional) assert.equal(isKnownFormFile(f.additional), true);
  }
  // unknown: a name in no table — even one that sits in the forms folder
  assert.equal(isKnownFormFile(UNKNOWN), false);
  assert.equal(isKnownFormFile('Spousal Sponsorship Quetsionaires-.html'), false, 'a file on disk that no table names is not "known"');
  assert.equal(isKnownFormFile('../../etc/passwd'), false);
  // an empty record is not a name (callers never refuse it)
  assert.equal(isKnownFormFile(''), false);
  assert.equal(isKnownFormFile(null), false);
  // surrounding blanks do not make a known name unknown
  assert.equal(isKnownFormFile(`  ${AUG1} `), true);
});

for (const formKey of FILE_KEYS) {
  test(`1c: SAVE over a file that records an unknown form is refused — transient, nothing written, the file untouched [${formKey}]`, async () => {
    const caseRef = freshRef();
    const original = JSON.stringify({ fields: [ANSWER, { section: 'S', label: 'PIN number', key: 'pin', value: '0000' }], completionPct: 40, savedAt: '2026-11-30T10:00:00.000Z', formFile: UNKNOWN }, null, 2);
    const s = storage({ [qFile(caseRef, formKey)]: original });
    try {
      const lines = await withConsole(async () => {
        await assert.rejects(
          save(caseRef, formKey, [{ ...ANSWER, value: 'typed on an older page' }], F19),
          (e) => e.transient === true && e.unknownFormFile === true && !/token|not found|missing/i.test(e.message),
          'a retry-later failure whose message cannot be mistaken for an access denial');
        // an echo-less save (old engine) is refused the same way
        await assert.rejects(save(caseRef, formKey, [ANSWER], ''), (e) => e.transient === true && e.unknownFormFile === true);
      });
      assert.equal(s.store[qFile(caseRef, formKey)], original, 'the file is byte for byte what it was');
      assert.deepEqual(Object.keys(s.store), [qFile(caseRef, formKey)], 'and no other file appeared');
      assert.deepEqual(s.writes(), [], 'no upload, no folder call');
      assert.deepEqual(s.log, [`read ${qFile(caseRef, formKey)}`, `read ${qFile(caseRef, formKey)}`], 'one read per attempt — the read the save always made, no extra one');
      const refused = lines.filter((l) => /REFUSED/.test(l));
      assert.equal(refused.length, 2);
      assert.ok(refused[0].includes(`${caseRef}/${formKey}`) && refused[0].includes(UNKNOWN), 'the server log names the case, the file key and the unknown form');
      assert.ok(!lines.join('\n').includes('typed on an older page') && !lines.join('\n').includes('0000') && !lines.join('\n').includes('Made Up'), 'no answer in any log line');
    } finally { s.restore(); }
  });

  test(`1c: LOAD for the client page refuses the same file; a caller that did not ask for the check loads as before [${formKey}]`, async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, formKey)]: JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] }) });
    try {
      await quiet(async () => {
        await assert.rejects(
          svc.loadFormData({ clientName: 'T', caseRef, formKey, refuseUnknownFormFile: true }),
          (e) => e.transient === true && e.unknownFormFile === true && !/token|not found|missing/i.test(e.message));
        assert.deepEqual(s.log, [`read ${qFile(caseRef, formKey)}`], 'checked on the one read the load already makes');
        const fields = await svc.loadFormData({ clientName: 'T', caseRef, formKey });
        assert.deepEqual(fields, [ANSWER], 'staff pages, PDFs and every other reader are unchanged');
      });
      assert.deepEqual(s.writes(), []);
    } finally { s.restore(); }
  });
}

test('1c: a file that records ANY form this build knows is never refused — save and load, on any slot', async () => {
  const names = [...knownFormFiles()];
  assert.ok(names.includes(APR1) && names.includes(APR2) && names.includes(F6) && names.includes(F19) && names.includes(F20));
  await quiet(async () => {
    for (const recorded of names) {
      for (const formKey of ['primary', 'primary-additional', 'spouse', 'child-1-additional']) {
        const caseRef = freshRef();
        const s = storage({ [qFile(caseRef, formKey)]: JSON.stringify({ formFile: recorded, fields: [ANSWER] }) });
        try {
          const loaded = await svc.loadFormData({ clientName: 'T', caseRef, formKey, refuseUnknownFormFile: true });
          assert.deepEqual(loaded, [ANSWER], `load: ${recorded} on ${formKey}`);
          await save(caseRef, formKey, [{ ...ANSWER, value: 'New' }], '');
          const w = JSON.parse(s.store[qFile(caseRef, formKey)]);
          assert.equal(w.fields[0].value, 'New', `save: ${recorded} on ${formKey}`);
          assert.equal(w.formFile, recorded, 'and an echo-less save keeps the record, as before');
        } finally { s.restore(); }
      }
    }
  });
});

test('1c: named situations that work today keep working — corrected sub-type, legacy April, form 6 on a two-form case', async () => {
  const cases = [
    // [what the file records, the form the case is on now, the echo of the page, file key]
    [F20,  F19,  F19,  'primary'],             // sub-type corrected: Existing Client → New Client
    [F19,  F20,  F20,  'primary'],             // and the reverse
    [F6,   F19,  F19,  'primary'],             // an older OINP stream case moved onto the Workforce stream
    [APR1, AUG1, APR1, 'primary'],             // an April case saving on its April page
    [APR1, AUG1, AUG1, 'primary'],             // an April file met by the August page
    [F6,   F6,   F6,   'primary'],             // the profile form of a two-form case
    [AUG1, AUG1, AUG1, 'primary-additional'],  // …and its second form
    [APR2, AUG2, APR2, 'spouse'],              // a member file on the April work-permit form
  ];
  await quiet(async () => {
    for (const [recorded, , echo, formKey] of cases) {
      const caseRef = freshRef();
      const s = storage({ [qFile(caseRef, formKey)]: JSON.stringify({ formFile: recorded, fields: [ANSWER] }) });
      try {
        assert.deepEqual(await svc.loadFormData({ clientName: 'T', caseRef, formKey, refuseUnknownFormFile: true }), [ANSWER]);
        await save(caseRef, formKey, [ANSWER], echo);
        assert.equal(JSON.parse(s.store[qFile(caseRef, formKey)]).formFile, echo, `${recorded} → ${echo} saved`);
      } finally { s.restore(); }
    }
  });
});

test('1c: a file with NO recorded form is not "unknown" — object without a record, plain list, unreadable text, no file', async () => {
  await quiet(async () => {
    for (const [label, text, expectLoad] of [
      ['no record',  JSON.stringify({ fields: [ANSWER], completionPct: 5 }), [ANSWER]],
      ['empty record', JSON.stringify({ fields: [ANSWER], formFile: '' }), [ANSWER]],
      ['blank record', JSON.stringify({ fields: [ANSWER], formFile: '   ' }), [ANSWER]],
      ['plain list', JSON.stringify([ANSWER]), [ANSWER]],
      ['not JSON',   '{{{ broken', []],
      ['no file',    null, []],
    ]) {
      const caseRef = freshRef();
      const s = storage(text == null ? {} : { [qFile(caseRef, 'primary')]: text });
      try {
        assert.deepEqual(await svc.loadFormData({ clientName: 'T', caseRef, formKey: 'primary', refuseUnknownFormFile: true }), expectLoad, `load: ${label}`);
        await save(caseRef, 'primary', [{ ...ANSWER, value: 'New' }], AUG1);
        const w = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(w.fields[0].value, 'New', `save: ${label}`);
        assert.equal(w.formFile, AUG1);
      } finally { s.restore(); }
    }
  });
});

test('1c: the legacy CSV fallback of the load is untouched by the check', async () => {
  const caseRef = freshRef();
  const s = storage({ [`questionnaire-${caseRef}-primary.csv`]: 'section,label,key,value\n"S","Given Name","k","Made Up"\n' });
  try {
    let fields;
    await quiet(async () => { fields = await svc.loadFormData({ clientName: 'T', caseRef, formKey: 'primary', refuseUnknownFormFile: true }); });
    assert.equal(fields.length, 1);
    assert.equal(fields[0].value, 'Made Up');
  } finally { s.restore(); }
});

test('1c: a storage failure is still a storage failure (the check never turns a failed read into "no data")', async () => {
  const caseRef = freshRef();
  const restore = stub(oneDrive, 'readFile', async () => { throw new Error('429 too many requests'); });
  try {
    await quiet(async () => {
      await assert.rejects(svc.loadFormData({ clientName: 'T', caseRef, formKey: 'primary', refuseUnknownFormFile: true }),
        (e) => e.transient === true && e.unknownFormFile !== true);
      await assert.rejects(save(caseRef, 'primary', [ANSWER], AUG1), (e) => e.transient === true && e.unknownFormFile !== true);
    });
  } finally { restore(); }
});

// The routes: the client's data load asks for the check; the three client save
// routes all go through saveFormData (pinned in questionnaireVersioning.test.js).
function routeHandler(method, at) {
  const router = require('../src/routes/htmlQuestionnaireForm');
  const layer = router.stack.find((l) => l.route && l.route.path === at && l.route.methods[method]);
  assert.ok(layer, `route ${method} ${at} exists`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function fakeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.type = () => res;
  res.send = (b) => { res.body = b; return res; };
  return res;
}

test('1c: GET /q/:caseRef/data answers 503 "temporarily unavailable" for an unknown-form file, and 200 for a known one', async () => {
  const src = fs.readFileSync(require.resolve('../src/routes/htmlQuestionnaireForm'), 'utf8');
  const i = src.indexOf("router.get('/:caseRef/data'");
  const block = src.slice(i, src.indexOf('\n});', i));
  assert.match(block, /svc\.loadFormData\(\{ clientName, caseRef, formKey, refuseUnknownFormFile: true \}\)/);

  const caseRef = freshRef();
  const s = storage({
    [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] }),
    [qFile(caseRef, 'primary-additional')]: JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] }),
    [qFile(caseRef, 'child-1')]: JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] }),
    [qFile(caseRef, 'child-1-additional')]: JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] }),
    [qFile(caseRef, 'spouse')]:  JSON.stringify({ formFile: F20, fields: [ANSWER] }),
  });
  const restoreAccess = stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', formFiles: { primary: F19, additional: null } }));
  try {
    const handle = routeHandler('get', '/:caseRef/data');
    await quiet(async () => {
      for (const formKey of ['primary', 'primary-additional', 'child-1', 'child-1-additional']) {
        const refused = fakeRes();
        await handle({ params: { caseRef }, query: { t: 'x', formKey } }, refused);
        assert.equal(refused.statusCode, 503, formKey);
        assert.deepEqual(refused.body, { error: 'Saved answers are temporarily unavailable. Please try again shortly.', retriable: true }, formKey);
        assert.ok(!JSON.stringify(refused.body).includes('Made Up'), 'no answer is sent');
      }

      const ok = fakeRes();
      await handle({ params: { caseRef }, query: { t: 'x', formKey: 'spouse' } }, ok);
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(ok.body, { fields: [ANSWER] });
    });
    assert.deepEqual(s.writes(), []);
  } finally { restoreAccess(); s.restore(); }
});

test('1c: POST /q/:caseRef/save and /submit answer 503 "temporarily unavailable" for an unknown-form file and write nothing', async () => {
  const caseRef = freshRef();
  const original = JSON.stringify({ formFile: UNKNOWN, fields: [ANSWER] });
  const keys = ['primary', 'spouse', 'primary-additional', 'child-1-additional'];
  const s = storage(Object.fromEntries(keys.map((k) => [qFile(caseRef, k), original])));
  const restoreAccess = stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', caseType: 'OINP', caseSubType: 'Workforce Priority Stream + CEC Profile (New Client)', formFiles: { primary: F19, additional: null } }));
  try {
    await quiet(async () => {
      for (const at of ['/:caseRef/save', '/:caseRef/submit']) {
        for (const formKey of keys) {
          const res = fakeRes();
          await routeHandler('post', at)({ params: { caseRef }, body: { token: 'x', formKey, fields: [{ ...ANSWER, value: 'Other' }], completionPct: 100, formFile: F19 } }, res);
          assert.equal(res.statusCode, 503, `${at} ${formKey}`);
          assert.deepEqual(res.body, { error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true }, `${at} ${formKey}`);
        }
      }
    });
    for (const k of keys) assert.equal(s.store[qFile(caseRef, k)], original, `the ${k} file is untouched`);
    assert.deepEqual(Object.keys(s.store).sort(), keys.map((k) => qFile(caseRef, k)).sort(), 'no other file appeared');
    assert.deepEqual(s.writes(), [], 'nothing was written');
  } finally { restoreAccess(); s.restore(); }
});

test('1c: the guard sits on the read the save already makes — before anything is built or written', () => {
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const fn = src.slice(src.indexOf('async function saveFormData'), src.indexOf('function eraAuditFlags'));
  const read  = fn.indexOf('const previous = await _readFileForSave(');
  const guard = fn.indexOf('_isUnknownRecordedFormFile(previous.formFile)');
  const up    = fn.indexOf('oneDrive.uploadFile(');
  const ensure = fn.indexOf('oneDrive.ensureClientFolder(');
  assert.ok(read > 0 && guard > read, 'after the read');
  assert.ok(guard < ensure && guard < up, 'before the folder call and the upload');
  assert.equal((fn.match(/_readFileForSave\(/g) || []).length, 1, 'one read, as before');
});

// ─── 1d — one log line when a file's recorded form changes ───────────────────

const SECRET_ANSWERS = [
  { section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'Zyxwv-Answer-One' },
  { section: 'Main Applicant', label: 'SIN number', key: 'ma-sin', value: '999-888-777' },
];
const changeLines = (lines) => lines.filter((l) => /form record changed/.test(l));

test('1d: a changed record logs ONE line — the case reference and the two form file names, nothing else of the case', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: AUG1, fields: SECRET_ANSWERS }) });
  try {
    const lines = await withConsole(() => svc.saveFormData({ clientName: 'Qqq Client-Name', caseRef, itemId: '424242', formKey: 'primary', fields: SECRET_ANSWERS, completionPct: 50, formFile: APR1 }));
    const changed = changeLines(lines);
    assert.equal(changed.length, 1, 'exactly one line');
    assert.equal(changed[0], `[HtmlQ] form record changed for ${caseRef}/primary: "${AUG1}" -> "${APR1}"`);
    const all = lines.join('\n');
    for (const secret of ['Zyxwv-Answer-One', '999-888-777', 'Qqq Client-Name', '424242']) {
      assert.ok(!all.includes(secret), `no log line of the save carries "${secret}"`);
    }
  } finally { s.restore(); }
});

test('1d: a first record on a new file is logged; a first record on an unrecorded file is logged; no change → no line', async () => {
  // new file
  let caseRef = freshRef();
  let s = storage({});
  try {
    const lines = await withConsole(() => save(caseRef, 'child-1', SECRET_ANSWERS, AUG2));
    assert.deepEqual(changeLines(lines), [`[HtmlQ] form record changed for ${caseRef}/child-1: (new file) -> "${AUG2}"`]);
  } finally { s.restore(); }
  // existing file with no record gains one
  caseRef = freshRef();
  s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ fields: SECRET_ANSWERS }) });
  try {
    const lines = await withConsole(() => save(caseRef, 'primary', SECRET_ANSWERS, APR1));
    assert.deepEqual(changeLines(lines), [`[HtmlQ] form record changed for ${caseRef}/primary: (none) -> "${APR1}"`]);
  } finally { s.restore(); }
  // new file that records nothing (a form echo that was not accepted): nothing changed, nothing logged
  caseRef = freshRef();
  s = storage({});
  try {
    const lines = await withConsole(() => save(caseRef, 'primary', SECRET_ANSWERS, ''));
    assert.deepEqual(changeLines(lines), []);
  } finally { s.restore(); }
  // same record: nothing logged
  caseRef = freshRef();
  s = storage({ [qFile(caseRef, 'primary')]: JSON.stringify({ formFile: F19, fields: SECRET_ANSWERS }) });
  try {
    const lines = await withConsole(async () => { await save(caseRef, 'primary', SECRET_ANSWERS, F19); await save(caseRef, 'primary', SECRET_ANSWERS, ''); });
    assert.deepEqual(changeLines(lines), []);
  } finally { s.restore(); }
});

test('1d: a failed write logs no "record changed" line (the record did not change)', async () => {
  const caseRef = freshRef();
  const restores = [
    stub(oneDrive, 'readFile', async () => Buffer.from(JSON.stringify({ formFile: AUG1, fields: SECRET_ANSWERS }))),
    stub(oneDrive, 'uploadFile', async () => { throw new Error('Graph 500'); }),
    stub(oneDrive, 'ensureClientFolder', async () => {}),
  ];
  try {
    const lines = await withConsole(() => assert.rejects(save(caseRef, 'primary', SECRET_ANSWERS, APR1)));
    assert.deepEqual(changeLines(lines), []);
  } finally { restores.forEach((r) => r()); }
});

test('1d: the line is built from the case reference, the file key and form file names only; odd characters cannot break the line', async () => {
  const lines = await withConsole(() => {
    svc.noteFormFileWritten({ caseRef: '2026-EH-900', formKey: 'spouse', before: 'A\nB\r\n[HtmlQ] fake line.html', after: 'x'.repeat(400) });
  });
  assert.equal(lines.length, 1);
  assert.ok(!/[\r\n]/.test(lines[0]), 'one line, whatever the recorded text holds');
  assert.ok(lines[0].length < 420, 'and a bounded length');
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const fn = src.slice(src.indexOf('function noteFormFileWritten'), src.indexOf('/**', src.indexOf('function noteFormFileWritten')));
  assert.doesNotMatch(fn, /clientName|fields|value|token|itemId/, 'the function is never given an answer, a client name, an item id or a link key');
});
