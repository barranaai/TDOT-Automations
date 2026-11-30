'use strict';

// Questionnaire edition RULES — stage 2, 2026-11-30.
//
//  2a  sub-type rule (forms 19/20 only — config EDITION_RULES_FORMS): a file
//      that records a known file of a DIFFERENT form is no evidence for either
//      edition of this form;
//  2b  kept-aside evidence (every refreshed form): a kept-aside answer that
//      came from this form's OLDER edition counts as older-edition evidence;
//  2c  member files when the members list file does not exist yet (every
//      refreshed form): the case's member questionnaire files are found by
//      listing the folder; a failed listing throws;
//  2d  stale-tab save (every refreshed form): refused with 409 when the page's
//      edition is not the one the case is served now AND the file holds client
//      answers recorded under the served edition;
//  2e  zero-answer rule (forms 19/20 only): a case with NO client answer in
//      any file is served the newer edition even though pre-fill recorded the
//      older name.
//
// Forms 19 and 20 have ONE edition until stage 3, so the rules limited to them
// do nothing in production today. They are proven here with a two-edition copy
// of the edition tables swapped in for one test (svc._setEditionTablesForTest)
// — the real tables are never edited. Fakes only: storage is an in-memory
// map; no live service is called. All case references and answers are made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

const svc      = require('../src/services/htmlQuestionnaireService');
const oneDrive = require('../src/services/oneDriveService');
const formMap  = require('../config/questionnaireFormMap');
const { resolveForm } = formMap;

const AUG1 = '1. Express Entry - PNP - PR Application -  Questionnaire - August 2026.html';
const APR1 = '1. Express Entry - PNP - PR Application -  Questionnaire - April 2025.html';
const AUG2 = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnaire - August 2026.html';
const APR2 = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnair - April 2025.html';
const F6   = '6. Express Entry Profile - PNP Profile Creation - Questionnair - July 2025.html';
// The files forms 19 and 20 are served from today — the OLDER edition in the two-edition copy.
const OLD19 = resolveForm('OINP', 'Workforce Priority Stream + CEC Profile (New Client)').primary;
const OLD20 = resolveForm('OINP', 'Workforce Priority Stream (Existing Client)').primary;
// Made-up names of a NEWER edition (no such file exists; stage 3 will add the real ones).
const NEW19 = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Zz-Test 2099.html';
const NEW20 = '20. EOI OINP- Existing Client - Questionnaire - Zz-Test 2099.html';
const UNKNOWN = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Never-Was 2098.html';

// A two-edition copy of the edition tables: forms 19 and 20 each get a newer
// edition, and the rules list names the newer files — what stage 3 will do.
function twoEditionTables({ rulesForms = [NEW19, NEW20] } = {}) {
  const extra = new Set([NEW19, NEW20]);
  return {
    ...formMap,
    LEGACY_FORM_FILES: { ...formMap.LEGACY_FORM_FILES, [NEW19]: OLD19, [NEW20]: OLD20 },
    FORM_EDITION_MARKERS: { ...formMap.FORM_EDITION_MARKERS,
      [NEW19]: { current: ['PNP enrollment number', 'PIN number'], legacy: [] },
      [NEW20]: { current: ['PNP enrollment number', 'PIN number'], legacy: ['Total income (Line 15000)'] } },
    EDITION_RULES_FORMS: rulesForms,
    isKnownFormFile: (n) => formMap.isKnownFormFile(n) || extra.has(String(n == null ? '' : n).trim()),
  };
}
async function withTables(tables, fn) {
  svc._setEditionTablesForTest(tables);
  try { return await fn(); } finally { svc._setEditionTablesForTest(null); }
}
const withTwoEditions = (fn) => withTables(twoEditionTables(), fn);
const withoutTheRules = (fn) => withTables(twoEditionTables({ rulesForms: [] }), fn);   // the same two editions, the extra rules switched off — "before"

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

let N = 0;
const freshRef = () => `2026-ER-${String(++N).padStart(3, '0')}`;   // unique per test — the era cache is per case
const qFile = (caseRef, key) => `questionnaire-${caseRef}-${key}.json`;
const membersFile = (caseRef) => `questionnaire-members-${caseRef}.json`;
const ANSWER  = { section: 'Main Applicant › Section 1 — Profile Details', label: 'SIN number', key: 'main-applicant-section-1-profile-details-sin-number', value: '000-000-000' };
const PREFILL = { section: 'Pre-filled from intake', label: 'Given Name', key: 'prefill__given-name', value: 'Made Up', source: 'prefill' };
const file = (formFile, fields, more = {}) => JSON.stringify({ fields, completionPct: 0, savedAt: '2026-11-01T00:00:00.000Z', ...(formFile ? { formFile } : {}), ...more });

// In-memory storage. store[filename] = text. log = every storage call, in order.
function storage(initial = {}, { failRead = () => false, failList = false } = {}) {
  const store = { ...initial };
  const log = [];
  const state = { failList };
  const restores = [
    stub(oneDrive, 'readFile', async (a) => {
      log.push(`read ${a.filename}`);
      if (failRead(a.filename)) throw new Error('made-up storage failure');
      return store[a.filename] != null ? Buffer.from(store[a.filename]) : null;
    }),
    stub(oneDrive, 'listFiles', async (a) => {
      log.push(`list ${a.subfolder}`);
      if (state.failList) throw new Error('made-up listing failure');
      return Object.keys(store).map((name) => ({ name, size: store[name].length, lastModifiedDateTime: '2026-11-01T00:00:00Z' }));
    }),
    stub(oneDrive, 'uploadFile', async (a) => { log.push(`upload ${a.filename}`); store[a.filename] = a.buffer.toString('utf8'); }),
    stub(oneDrive, 'ensureClientFolder', async () => { log.push('ensureFolder'); }),
  ];
  return {
    store, log, state,
    reads: () => log.filter((l) => l.startsWith('read ') || l.startsWith('list ')),
    writes: () => log.filter((l) => l.startsWith('upload') || l === 'ensureFolder'),
    restore: () => restores.forEach((r) => r()),
  };
}
async function quiet(fn) {
  const lines = [];
  const restores = ['log', 'warn', 'error'].map((k) => stub(console, k, (...a) => { lines.push(a.map(String).join(' ')); }));
  try { await fn(lines); } finally { restores.forEach((r) => r()); }
  return lines;
}
const resolve = (caseRef, formFiles) => svc.versionFormFilesForCase({ clientName: 'T', caseRef, formFiles });
const set19 = () => ({ primary: NEW19, additional: null, memberTypes: [] });
const set20 = () => ({ primary: NEW20, additional: null, memberTypes: [] });
// One case, one stored state, one question → the first form it is served.
async function served(files, formFiles, opts) {
  const caseRef = freshRef();
  const built = {};
  for (const [k, v] of Object.entries(files)) built[k === 'members' ? membersFile(caseRef) : qFile(caseRef, k)] = v;
  const s = storage(built, opts);
  try { return (await resolve(caseRef, typeof formFiles === 'function' ? formFiles() : formFiles)); } finally { s.restore(); }
}

// ─── The test seam itself ────────────────────────────────────────────────────

test('seam: the two-edition copy is used only while swapped in; afterwards the real tables are back and untouched', async () => {
  const before = JSON.stringify(formMap.LEGACY_FORM_FILES);
  await withTwoEditions(async () => {
    assert.equal(svc.validSaveFormFile({ primary: NEW19 }, 'primary', OLD19), OLD19, 'inside: the older edition of form 19 is recordable');
  });
  assert.equal(svc.validSaveFormFile({ primary: NEW19 }, 'primary', OLD19), '', 'outside: the made-up newer edition means nothing');
  assert.equal(JSON.stringify(formMap.LEGACY_FORM_FILES), before, 'the real table was never edited');
  assert.equal(formMap.LEGACY_FORM_FILES[NEW19], undefined);
});

test('seam: the swap refuses to work outside the test runner', () => {
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const fn = src.slice(src.indexOf('function _setEditionTablesForTest'), src.indexOf('async function versionFormFilesForCase'));
  assert.match(fn, /if \(!process\.env\.NODE_TEST_CONTEXT\) throw new Error\(/);
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try { assert.throws(() => svc._setEditionTablesForTest(twoEditionTables()), /only be replaced inside the test runner/); }
  finally { if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved; }
  assert.equal(svc.validSaveFormFile({ primary: NEW19 }, 'primary', OLD19), '', 'nothing was swapped in');
});

test('seam: every edition decision of the service reads the tables through the one reading point', () => {
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const direct = src.match(/(LEGACY_FORM_FILES|FORM_EDITION_MARKERS|isKnownFormFile|EDITION_RULES_FORMS)[^\n]*require\('\.\.\/\.\.\/config\/questionnaireFormMap'\)/g) || [];
  assert.deepEqual(direct, [], 'no edition table is read straight from the config module');
});

// ─── Production today: forms 19 and 20 have one edition — the rules do nothing ─

test('today: the rules list names exactly the files forms 19 and 20 are served from — forms 1 and 2 are not in it', () => {
  assert.deepEqual([...formMap.EDITION_RULES_FORMS].sort(), [OLD19, OLD20].sort());
  for (const f of [AUG1, APR1, AUG2, APR2, F6]) assert.ok(!formMap.EDITION_RULES_FORMS.includes(f));
});

test('today: a rules form with ONE edition is served as is and nothing is read from storage — whatever the files hold', async () => {
  for (const form of formMap.EDITION_RULES_FORMS) {
    if (formMap.LEGACY_FORM_FILES[form]) continue;   // stage 3 gives the form a second edition; the rules are then proven by the tests below
    const caseRef = freshRef();
    const s = storage({
      [qFile(caseRef, 'primary')]: file(form === OLD19 ? OLD20 : OLD19, [ANSWER]),
      [qFile(caseRef, 'spouse')]:  file(form, [PREFILL]),
      [qFile(caseRef, 'child-1')]: file(F6, [ANSWER], { setAside: [{ ...ANSWER, fromFormFile: form }] }),
    });
    try {
      const out = await resolve(caseRef, { primary: form, additional: null, memberTypes: [] });
      assert.deepEqual(out, { primary: form, additional: null, memberTypes: [] });
      assert.deepEqual(s.log, [], 'no read, no listing, no write');
    } finally { s.restore(); }
  }
});

// ─── 2a — the sub-type rule (rules forms only) ───────────────────────────────

test('2a: a case moved from the OTHER Workforce Priority form gets the newer edition — its old file is no evidence', async () => {
  await withTwoEditions(async () => {
    // was "Existing Client" (form 20, either edition), now "New Client" (form 19)
    assert.equal((await served({ primary: file(OLD20, [ANSWER]) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file(NEW20, [ANSWER]) }, set19)).primary, NEW19);
    // and the other way round
    assert.equal((await served({ primary: file(OLD19, [ANSWER]) }, set20)).primary, NEW20);
    assert.equal((await served({ primary: file(NEW19, [ANSWER]) }, set20)).primary, NEW20);
  });
});

test('2a: a case moved from an older OINP stream (profile form 6, form 1 beside it) gets the newer edition', async () => {
  await withTwoEditions(async () => {
    for (const set of [set19, set20]) {
      assert.equal((await served({ primary: file(F6, [ANSWER]) }, set)).primary, set().primary, 'form 6 in the first slot');
      assert.equal((await served({ primary: file(F6, [ANSWER]), 'primary-additional': file(APR1, [ANSWER]) }, set)).primary, set().primary, 'form 1 (April) in the second slot');
      assert.equal((await served({ primary: file(F6, [ANSWER]), 'primary-additional': file(AUG1, [ANSWER]), spouse: file(F6, [ANSWER]) }, set)).primary, set().primary, 'and a member file of the other form');
    }
  });
});

test('2a: BEFORE the rule the same moved cases were always served the older edition (control: same tables, rules list empty)', async () => {
  await withoutTheRules(async () => {
    assert.equal((await served({ primary: file(OLD20, [ANSWER]) }, set19)).primary, OLD19);
    assert.equal((await served({ primary: file(NEW20, [ANSWER]) }, set19)).primary, OLD19);
    assert.equal((await served({ primary: file(F6, [ANSWER]) }, set20)).primary, OLD20);
    assert.equal((await served({ primary: file(F6, [ANSWER]), 'primary-additional': file(APR1, [ANSWER]) }, set19)).primary, OLD19);
  });
});

test('2a: this form\'s OWN older name still wins, first and case-wide — in any slot, beside any other form\'s file', async () => {
  await withTwoEditions(async () => {
    assert.equal((await served({ primary: file(OLD19, [ANSWER]) }, set19)).primary, OLD19);
    assert.equal((await served({ primary: file(OLD20, [ANSWER]), members: JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] }), spouse: file(OLD19, [ANSWER]) }, set19)).primary, OLD19,
      'the main file is another form\'s; a member file records this form\'s older edition → older');
    assert.equal((await served({ primary: file(F6, [ANSWER]), 'primary-additional': file(OLD20, [ANSWER]) }, set20)).primary, OLD20, 'recorded in the second slot');
    assert.equal((await served({ primary: file(NEW19, [ANSWER]), additional: file(OLD19, []) }, set19)).primary, OLD19, 'even beside answers on the newer edition');
  });
});

test('2a: only a KNOWN file of another form is set aside as evidence — no record, an unknown name, and this form\'s own names keep their rules', async () => {
  await withTwoEditions(async () => {
    assert.equal((await served({ primary: file('', [ANSWER]) }, set19)).primary, OLD19, 'answers with no record: older edition (labels say nothing)');
    assert.equal((await served({ primary: file(UNKNOWN, [ANSWER]) }, set19)).primary, OLD19, 'a name this build does not know: older edition');
    assert.equal((await served({ primary: file('not a form file.html', [ANSWER]) }, set20)).primary, OLD20);
    assert.equal((await served({ additional: file('', [ANSWER]) }, set19)).primary, OLD19, 'the old standalone second-form slot, no record: older edition');
    assert.equal((await served({ primary: file(NEW19, [ANSWER]) }, set19)).primary, NEW19, 'answers on the newer edition: newer');
    assert.equal((await served({}, set19)).primary, NEW19, 'no file: newer');
  });
});

test('2a: a failed read still throws for a moved case — never a guess', async () => {
  await withTwoEditions(async () => {
    await assert.rejects(
      served({ primary: file(OLD20, [ANSWER]) }, set19, { failRead: (name) => name.endsWith('-primary-additional.json') }),
      (err) => err.transient === true && /temporarily unavailable/.test(err.message));
  });
});

test('2a: the rule is off for a form set that holds a refreshed form outside the rules list', async () => {
  await withTwoEditions(async () => {
    // A made-up pair: form 19 first, form 1 second. Form 1 is not a rules form → the whole set keeps the cautious rules.
    const pair = { primary: NEW19, additional: AUG1, memberTypes: [] };
    const out = await served({ primary: file(OLD20, [ANSWER]) }, pair);
    assert.equal(out.primary, OLD19);
    assert.equal(out.additional, APR1);
  });
});

// Forms 1 and 2 under 2a: every outcome is the same with the rules list filled or empty.
const F12_CASES = [
  ['form 1 case, main file records form 2 (August) with answers', { primary: file(AUG2, [ANSWER]) }, { primary: AUG1, additional: null }],
  ['form 1 case, main file records form 2 (April) with answers',  { primary: file(APR2, [ANSWER]) }, { primary: AUG1, additional: null }],
  ['form 1 case, main file records form 6 with answers',          { primary: file(F6, [ANSWER]) },   { primary: AUG1, additional: null }],
  ['form 1 case, main file records form 19 with answers',         { primary: file(OLD19, [ANSWER]) }, { primary: AUG1, additional: null }],
  ['form 2 case, main file records form 1 (August) with answers', { primary: file(AUG1, [ANSWER]) }, { primary: AUG2, additional: null }],
  ['form 2 case, main file records form 1 (April) with answers',  { primary: file(APR1, [ANSWER]) }, { primary: AUG2, additional: null }],
  ['form 2 case, a member file records form 6',                   { members: JSON.stringify({ members: [{ key: 'spouse' }] }), spouse: file(F6, [ANSWER]) }, { primary: AUG2, additional: null }],
  ['profile + form 1 case, second slot records form 2',           { 'primary-additional': file(AUG2, [ANSWER]) }, { primary: F6, additional: AUG1 }],
  ['form 1 case, pre-fill only, older name recorded',             { primary: file(APR1, [PREFILL]) }, { primary: AUG1, additional: null }],
  ['form 2 case, pre-fill only, older name recorded',             { primary: file(APR2, [PREFILL]) }, { primary: AUG2, additional: null }],
  ['form 1 case, empty file, older name recorded',                { primary: file(APR1, []) },        { primary: AUG1, additional: null }],
];
const F12_EXPECTED = [APR1, APR1, APR1, APR1, APR2, APR2, APR2, APR1, APR1, APR2, APR1];   // the edition of the refreshed form of the set, as served at 7a72122

test('2a + 2e change NOTHING for forms 1 and 2 — same answers with the real tables, with the rules list filled, and with it empty', async () => {
  for (let i = 0; i < F12_CASES.length; i++) {
    const [name, files, set] = F12_CASES[i];
    const pick = (out) => (set.additional ? out.additional : out.primary);
    const real = pick(await served(files, { ...set }));
    const on   = pick(await withTwoEditions(() => served(files, { ...set })));
    const off  = pick(await withoutTheRules(() => served(files, { ...set })));
    assert.equal(real, F12_EXPECTED[i], `${name}: real tables`);
    assert.equal(on,   F12_EXPECTED[i], `${name}: rules list filled`);
    assert.equal(off,  F12_EXPECTED[i], `${name}: rules list empty`);
  }
});
