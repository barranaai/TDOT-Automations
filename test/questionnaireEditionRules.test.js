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
// These tests were written while forms 19 and 20 had ONE edition (stage 2):
// the rules are proven with a copy of the edition tables swapped in for one
// test (svc._setEditionTablesForTest) in which each of the two forms gets a
// made-up NEWER edition on top of the file it is served from — the real
// tables are never edited. Since stage 3 (2026-11-30) the forms have two real
// editions (November 2026 over August 2026), so in the copy the made-up
// edition sits on top of the November file; the rules are the same whichever
// two editions they compare. The rules on the REAL tables and the real files
// are tested in questionnaireNovForms.test.js. Fakes only: storage is an
// in-memory map; no live service is called. All case references and answers
// are made up.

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

test('a rules form with ONE edition is served as is and nothing is read from storage — whatever the files hold', async () => {
  // Since stage 3 forms 19 and 20 both have two editions, so the real tables no longer hold a one-edition rules form
  // (until the review of 2026-11-30 this test looped over the real list, skipped both forms and asserted nothing).
  // The path is still there for the next form put on the rules list, so it is checked on a made-up one: a rules form
  // that has NO older edition in the tables.
  const ONE = '98. A Made-Up Rules Form With One Edition - Questionnaire.html';
  const tables = { ...formMap, EDITION_RULES_FORMS: [...formMap.EDITION_RULES_FORMS, ONE],
    isKnownFormFile: (n) => formMap.isKnownFormFile(n) || String(n == null ? '' : n).trim() === ONE };
  assert.equal(tables.LEGACY_FORM_FILES[ONE], undefined, 'the made-up form has no older edition');
  let checked = 0;
  await withTables(tables, async () => {
    for (const form of tables.EDITION_RULES_FORMS) {
      if (tables.LEGACY_FORM_FILES[form]) continue;   // two editions: proven by the tests below
      const caseRef = freshRef();
      const s = storage({
        [qFile(caseRef, 'primary')]: file(OLD19, [ANSWER]),
        [qFile(caseRef, 'spouse')]:  file(form, [PREFILL]),
        [qFile(caseRef, 'child-1')]: file(F6, [ANSWER], { setAside: [{ ...ANSWER, fromFormFile: form }] }),
      });
      try {
        const out = await resolve(caseRef, { primary: form, additional: null, memberTypes: [] });
        assert.deepEqual(out, { primary: form, additional: null, memberTypes: [] });
        assert.deepEqual(s.log, [], 'no read, no listing, no write');
        checked++;
      } finally { s.restore(); }
    }
  });
  assert.equal(checked, 1, 'the one-edition path was really exercised');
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
    assert.equal((await served({ primary: file(NEW19, [ANSWER]), additional: file(OLD19, [ANSWER]) }, set19)).primary, OLD19, 'even beside answers on the newer edition');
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

// ─── 2b — kept-aside evidence (every refreshed form) ─────────────────────────

const aside = (fromFormFile, more = {}) => ({ section: 'Main Applicant', label: 'Job Offer ID', key: 'ma-job-offer-id', value: 'made-up-offer', setAsideAt: '2026-11-02T00:00:00.000Z', ...(fromFormFile ? { fromFormFile } : {}), ...more });
const AUG_LABELLED = { section: 'Section 3', label: 'NOC Code (if known)', key: 's3-noc', value: '00000' };   // a label only the August edition of forms 1 and 2 has
const set1 = () => ({ primary: AUG1, additional: null, memberTypes: [] });
const set2 = () => ({ primary: AUG2, additional: null, memberTypes: [] });

test('2b: there and back — a form-19 case moved to form 20 and back keeps the OLDER form 19: its older-edition answers sit aside', async () => {
  await withTwoEditions(async () => {
    // The file now records form 20's newer edition; the form-19 answers typed before the move are kept aside.
    const moved = file(NEW20, [ANSWER], { setAside: [aside(OLD19)] });
    assert.equal((await served({ primary: moved }, set19)).primary, OLD19);
    // The same file with nothing kept aside is no evidence (2a) → newer edition.
    assert.equal((await served({ primary: file(NEW20, [ANSWER]) }, set19)).primary, NEW19);
    // Form 20, the other way round.
    assert.equal((await served({ primary: file(NEW19, [ANSWER], { setAside: [aside(OLD20)] }) }, set20)).primary, OLD20);
  });
});

test('2b: there and back with the REAL save — the older answers go aside with their form name, and the way back is the older edition', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [{ section: 'Main Applicant', label: 'Only On Form 19', key: 'ma-only-19', value: 'typed on the older form 19' }]) });
    try {
      await quiet(async () => {
        assert.equal((await resolve(caseRef, set19())).primary, OLD19, 'answered on the older form 19');
        // Staff move the case to "Existing Client": form 20, newer edition (2a).
        const as20 = await resolve(caseRef, set20());
        assert.equal(as20.primary, NEW20);
        // The client saves on the form-20 page.
        await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', completionPct: 10,
          fields: [{ section: 'Main Applicant', label: 'Only On Form 20', key: 'ma-only-20', value: 'typed on form 20' }],
          formFile: svc.validSaveFormFile(as20, 'primary', NEW20) });
        const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(saved.formFile, NEW20);
        assert.equal(saved.setAside.length, 1);
        assert.equal(saved.setAside[0].value, 'typed on the older form 19');
        assert.equal(saved.setAside[0].fromFormFile, OLD19);
        // Staff move it back to "New Client".
        assert.equal((await resolve(caseRef, set19())).primary, OLD19, 'the client typed on the older form 19 → the older form 19');
      });
    } finally { s.restore(); }
  });
});

test('2b: counted in ANY slot — a member file, the second-form slot — and beside a main file that says nothing', async () => {
  await withTwoEditions(async () => {
    const list = JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] });
    assert.equal((await served({ members: list, spouse: file(NEW20, [], { setAside: [aside(OLD19)] }) }, set19)).primary, OLD19);
    assert.equal((await served({ 'primary-additional': file(F6, [ANSWER], { setAside: [aside(OLD20)] }) }, set20)).primary, OLD20);
    assert.equal((await served({ primary: file('', [], { setAside: [aside(OLD19)] }) }, set19)).primary, OLD19, 'a file with no record and no answer');
  });
});

test('2b: only an answer kept aside FROM THIS FORM\'S OLDER EDITION counts — nothing else in a kept-aside list is evidence', async () => {
  await withTwoEditions(async () => {
    const none = [aside(''), aside(NEW19), aside(OLD20), aside(F6), aside(UNKNOWN), aside(OLD19, { value: '   ' }), null, 'text', { fromFormFile: OLD19 }, { fromFormFile: 19, value: 'x' }];
    assert.equal((await served({ primary: file(NEW20, [ANSWER], { setAside: none }) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file(NEW19, [], { setAside: none }) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file(NEW19, [], { setAside: 'not a list' }) }, set19)).primary, NEW19);
  });
  assert.equal((await served({ primary: file(AUG1, [], { setAside: [aside(''), aside(AUG1), aside(APR2), aside(F6)] }) }, set1)).primary, AUG1);
});

test('2b: it can only ADD an "older" verdict — a file that PROVES the current edition is never moved back by a kept-aside answer', async () => {
  // Forms 1 and 2, as served today (the files repaired after 2026-CEC-EE-077 look like this).
  assert.equal((await served({ primary: file(AUG1, [ANSWER], { setAside: [aside(APR1)] }) }, set1)).primary, AUG1, 'August record + client answers');
  assert.equal((await served({ primary: file('', [AUG_LABELLED], { setAside: [aside(APR1)] }) }, set1)).primary, AUG1, 'no record, answers with August-only labels');
  assert.equal((await served({ primary: file(AUG2, [ANSWER], { setAside: [aside(APR2)] }) }, set2)).primary, AUG2);
  assert.equal((await served({ 'primary-additional': file(AUG1, [ANSWER], { setAside: [aside(APR1)] }) }, { primary: F6, additional: AUG1 })).additional, AUG1);
  await withTwoEditions(async () => {
    assert.equal((await served({ primary: file(NEW19, [ANSWER], { setAside: [aside(OLD19)] }) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file('', [{ ...ANSWER, label: 'PNP enrollment number' }], { setAside: [aside(OLD20)] }) }, set20)).primary, NEW20);
  });
});

test('2b: forms 1 and 2 — the situations whose answer changes (each was the August form before, and is the April form now)', async () => {
  // (i) the file records August but holds NO client answer, and April answers sit aside
  assert.equal((await served({ primary: file(AUG1, [], { setAside: [aside(APR1)] }) }, set1)).primary, APR1);
  assert.equal((await served({ primary: file(AUG1, [PREFILL], { setAside: [aside(APR1)] }) }, set1)).primary, APR1);
  assert.equal((await served({ primary: file(AUG2, [{ ...ANSWER, value: '' }], { setAside: [aside(APR2)] }) }, set2)).primary, APR2);
  // (ii) no record (or another form's record), no client answer, April answers aside
  assert.equal((await served({ primary: file('', [], { setAside: [aside(APR1)] }) }, set1)).primary, APR1);
  assert.equal((await served({ primary: file(AUG2, [], { setAside: [aside(APR1)] }) }, set1)).primary, APR1);
  // (iii) answers whose labels say nothing, April answers aside — and ANOTHER file of the case proves August
  const list = JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] });
  assert.equal((await served({ members: list, primary: file('', [ANSWER], { setAside: [aside(APR1)] }), spouse: file(AUG1, [ANSWER]) }, set1)).primary, APR1);
  // Without the kept-aside answers each of these is the August form, as before.
  assert.equal((await served({ primary: file(AUG1, [PREFILL]) }, set1)).primary, AUG1);
  assert.equal((await served({ primary: file(AUG2, []) }, set1)).primary, AUG1);
  assert.equal((await served({ members: list, primary: file('', [ANSWER]), spouse: file(AUG1, [ANSWER]) }, set1)).primary, AUG1);
});

test('2b: a failed read with no older-edition evidence still throws; with kept-aside evidence in a readable file the case is the older edition', async () => {
  const failSpouse = { failRead: (name) => name.endsWith('-spouse.json') };
  const list = JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] });
  await assert.rejects(served({ members: list, primary: file(AUG1, [ANSWER]) }, set1, failSpouse), (err) => err.transient === true);
  assert.equal((await served({ members: list, primary: file(AUG1, [], { setAside: [aside(APR1)] }) }, set1, failSpouse)).primary, APR1);
});

test('2b: loadFormMeta hands the kept-aside list to the resolver and changes nothing else it returns', async () => {
  const caseRef = freshRef();
  const s = storage({
    [qFile(caseRef, 'primary')]: file(AUG1, [ANSWER], { setAside: [aside(APR1)] }),
    [qFile(caseRef, 'spouse')]:  JSON.stringify([ANSWER]),
    [qFile(caseRef, 'child-1')]: 'not json',
  });
  try {
    assert.deepEqual(await svc.loadFormMeta({ clientName: 'T', caseRef, formKey: 'primary' }), { fields: [ANSWER], formFile: AUG1, setAside: [aside(APR1)] });
    assert.deepEqual(await svc.loadFormMeta({ clientName: 'T', caseRef, formKey: 'spouse' }), { fields: [ANSWER], formFile: '', setAside: [] });
    assert.deepEqual(await svc.loadFormMeta({ clientName: 'T', caseRef, formKey: 'child-1' }), { fields: [], formFile: '', setAside: [], unreadable: true });
    assert.deepEqual(await svc.loadFormMeta({ clientName: 'T', caseRef, formKey: 'child-2' }), { fields: [], formFile: '', missing: true });
  } finally { s.restore(); }
});

// ─── 2c — member files when there is no members list file (every refreshed form) ─

test('2c: a member\'s pre-fill file (older name recorded) and NO members list file → the older edition on the FIRST question', async () => {
  // Forms 1 and 2 today: BEFORE, the first question read the three base slots only and answered "August".
  assert.equal((await served({ spouse: file(APR1, [PREFILL]) }, set1)).primary, APR1);
  assert.equal((await served({ 'child-1': file(APR2, [PREFILL]) }, set2)).primary, APR2);
  assert.equal((await served({ 'spouse-additional': file(APR1, [ANSWER]) }, { primary: F6, additional: AUG1 })).additional, APR1, 'a member\'s second-form file');
  assert.equal((await served({ spouse: file('', [ANSWER]) }, set1)).primary, APR1, 'a member file with answers and no record');
  await withTwoEditions(async () => {
    assert.equal((await served({ spouse: file(OLD19, [ANSWER]) }, set19)).primary, OLD19);
    assert.equal((await served({ 'child-2': file(OLD20, [ANSWER]) }, set20)).primary, OLD20);
  });
});

test('2c: first question and later questions agree — the answer no longer changes once the members list file appears', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'spouse')]: file(APR1, [PREFILL]) });
  try {
    assert.equal((await resolve(caseRef, set1())).primary, APR1, 'no list file yet');
    svc.clearEraCache(caseRef);
    s.store[membersFile(caseRef)] = JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] });   // the page was opened: the list now exists
    assert.equal((await resolve(caseRef, set1())).primary, APR1, 'with the list file');
  } finally { s.restore(); }
});

test('2c: the folder is listed ONLY when there is no members list file — one listing, before the files are read', async () => {
  const noList = freshRef();
  const s1 = storage({ [qFile(noList, 'spouse')]: file(AUG1, [ANSWER]) });
  try {
    await resolve(noList, set1());
    // The slot reads run in parallel and each absent JSON file is followed by a CSV read — the answer files are compared as a set.
    assert.equal(s1.log[0], `read ${membersFile(noList)}`);
    assert.equal(s1.log[1], 'list Questionnaire');
    assert.equal(s1.log.filter((l) => l.startsWith('list ')).length, 1);
    const read = s1.log.slice(2).filter((l) => l.endsWith('.json')).sort();
    assert.deepEqual(read, ['primary', 'primary-additional', 'additional', 'spouse', 'spouse-additional'].map((k) => `read ${qFile(noList, k)}`).sort());
  } finally { s1.restore(); }

  const withList = freshRef();
  const s2 = storage({
    [membersFile(withList)]: JSON.stringify({ members: [{ key: 'primary' }] }),
    [qFile(withList, 'spouse')]: file(APR1, [ANSWER]),     // a file the list does not name (a removed member)
  });
  try {
    assert.equal((await resolve(withList, set1())).primary, AUG1, 'with a members list file the list decides, exactly as before');
    assert.equal(s2.log.filter((l) => l.startsWith('list ')).length, 0, 'no listing');
    assert.ok(!s2.log.includes(`read ${qFile(withList, 'spouse')}`));
  } finally { s2.restore(); }
});

test('2c: only answer files of THIS case count — the members list, flags files, PDFs, other names and the base slots add nothing', async () => {
  const caseRef = freshRef();
  const s = storage({
    [qFile(caseRef, 'primary')]: file(AUG1, [ANSWER]),
    [`questionnaire-${caseRef}-spouse-flags.json`]: file(APR1, [ANSWER]),
    [`questionnaire-${caseRef}-primary-flags.json`]: '{}',
    [`questionnaire-${caseRef}-spouse.pdf`]: 'pdf',
    [`questionnaire-${caseRef}0-spouse.json`]: file(APR1, [ANSWER]),          // another case reference
    [`Questionnaire-${caseRef}-child-1.docx`]: 'x',
    ['email-throttle.json']: '{}',
    [`questionnaire-${caseRef}-.json`]: file(APR1, [ANSWER]),                  // no key
  });
  try {
    assert.equal((await resolve(caseRef, set1())).primary, AUG1);
    const read = s.log.filter((l) => l.startsWith('read ') && l.endsWith('.json')).map((l) => l.slice(5)).sort();
    assert.deepEqual(read, [membersFile(caseRef), ...['primary', 'primary-additional', 'additional'].map((k) => qFile(caseRef, k))].sort(), 'only the list file and the three base slots were read');
  } finally { s.restore(); }
});

test('2c: a member\'s second-form file alone brings in both of that member\'s slots; a legacy .csv answer file is found too', async () => {
  const caseRef = freshRef();
  const s = storage({ [`questionnaire-${caseRef}-parent-2-additional.json`]: file(AUG1, [ANSWER]), [`questionnaire-${caseRef}-sibling-1.csv`]: 'section,label,key,value\n"A","B","k","typed long ago"\n' });
  try {
    const out = await resolve(caseRef, { primary: F6, additional: AUG1 });
    assert.equal(out.additional, AUG1, 'the sibling\'s slot belongs to form 6 (not refreshed) — it says nothing about form 1');
    for (const k of ['parent-2', 'parent-2-additional', 'sibling-1', 'sibling-1-additional']) assert.ok(s.log.includes(`read ${qFile(caseRef, k)}`), k);
  } finally { s.restore(); }
  // The same .csv on a single-form case IS that form's answers, with no record → the older edition.
  const ref2 = freshRef();
  const s2 = storage({ [`questionnaire-${ref2}-sibling-1.csv`]: 'section,label,key,value\n"A","B","k","typed long ago"\n' });
  try { assert.equal((await resolve(ref2, set2())).primary, APR2); } finally { s2.restore(); }
});

test('2c: at most five members are read, the same ceiling as with a members list file', async () => {
  const caseRef = freshRef();
  const files = {};
  for (let i = 1; i <= 8; i++) files[qFile(caseRef, `child-${i}`)] = file(AUG2, [ANSWER]);
  const s = storage(files);
  try {
    await resolve(caseRef, set2());
    const members = new Set(s.log.filter((l) => /-child-\d+\.json$/.test(l)).map((l) => l.match(/child-\d+/)[0]));
    assert.equal(members.size, 5);
  } finally { s.restore(); }
});

test('2c: a failed listing THROWS "temporarily unavailable" — never "no member files"; one blip is retried', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, [ANSWER]) }, { failList: true });
  try {
    await assert.rejects(resolve(caseRef, set1()), (err) => err.transient === true && /temporarily unavailable/.test(err.message) && !/token|missing|not found/i.test(err.message));
    assert.equal(s.log.filter((l) => l.startsWith('list ')).length, 2, 'tried twice');
    assert.deepEqual(s.writes(), []);
    // Nothing was cached: once storage answers, the question is worked out.
    s.state.failList = false;
    assert.equal((await resolve(caseRef, set1())).primary, AUG1);
  } finally { s.restore(); }

  // One blip: the second try answers.
  const ref2 = freshRef();
  const s2 = storage({ [qFile(ref2, 'spouse')]: file(APR1, [PREFILL]) });
  let calls = 0;
  const restore = stub(oneDrive, 'listFiles', async () => { if (++calls === 1) throw new Error('blip'); return Object.keys(s2.store).map((name) => ({ name })); });
  try { assert.equal((await resolve(ref2, set1())).primary, APR1); assert.equal(calls, 2); }
  finally { restore(); s2.restore(); }

  // A listing that is not a list is a failure too.
  const ref3 = freshRef();
  const s3 = storage({});
  const restore3 = stub(oneDrive, 'listFiles', async () => null);
  try { await assert.rejects(resolve(ref3, set1()), (err) => err.transient === true); }
  finally { restore3(); s3.restore(); }
});

test('2c: a failed listing never un-pins — an older-edition record in a readable file still answers "older"', async () => {
  assert.equal((await served({ primary: file(APR1, [ANSWER]) }, set1, { failList: true })).primary, APR1);
  assert.equal((await served({ 'primary-additional': file(APR1, []) }, { primary: F6, additional: AUG1 }, { failList: true })).additional, APR1);
});

test('2c: a case with no file at all, or with no Questionnaire folder, is still the current edition', async () => {
  assert.equal((await served({}, set1)).primary, AUG1);
  const caseRef = freshRef();
  const s = storage({});
  const restore = stub(oneDrive, 'listFiles', async () => []);   // an absent folder lists as empty
  try { assert.equal((await resolve(caseRef, set2())).primary, AUG2); } finally { restore(); s.restore(); }
});

// ─── 2d — a save from a page showing the OTHER edition (every refreshed form) ─

const STALE_WORDS = 'This form was updated — please reload the page. Your answers on this device are kept.';
const PAGE_FIELDS = [{ section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'typed on the stale page' }];
const saveFrom = (caseRef, formKey, pageEdition, servedEdition, fields = PAGE_FIELDS) =>
  svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey, fields, completionPct: 10, formFile: pageEdition, servedFormFile: servedEdition });
const isStale = (err) => err.staleEdition === true && err.transient !== true && err.message === STALE_WORDS;

test('2d: the words of the refusal are the agreed plain words', () => {
  assert.equal(svc.STALE_EDITION_MESSAGE, STALE_WORDS);
});

test('2d: refused in BOTH directions — the file holds answers typed on the served edition and the page shows the other one; nothing is written', async () => {
  const pairs = [
    ['form 1: an April page over August answers', APR1, AUG1],
    ['form 1: an August page over April answers', AUG1, APR1],
    ['form 2: an April page over August answers', APR2, AUG2],
    ['form 2: an August page over April answers', AUG2, APR2],
  ];
  for (const formKey of ['primary', 'spouse', 'child-1']) {
    for (const [name, page, servedNow] of pairs) {
      const caseRef = freshRef();
      const original = file(servedNow, [ANSWER]);
      const s = storage({ [qFile(caseRef, formKey)]: original });
      try {
        const lines = await quiet(async () => { await assert.rejects(saveFrom(caseRef, formKey, page, servedNow), isStale, `${name} (${formKey})`); });
        assert.equal(s.store[qFile(caseRef, formKey)], original, `${name}: the file is untouched`);
        assert.deepEqual(s.writes(), [], `${name}: no folder call, no upload`);
        const line = lines.filter((l) => l.includes('REFUSED'));
        assert.equal(line.length, 1);
        assert.ok(line[0].includes(caseRef) && line[0].includes(page) && line[0].includes(servedNow), 'the log line names the case and the two form files');
        assert.ok(!line[0].includes('typed on the stale page') && !line[0].includes(ANSWER.value), 'and no answer');
      } finally { s.restore(); }
    }
  }
  // The second form of a two-form case, and the Workforce Priority forms once they have two editions.
  const ref2 = freshRef();
  const s2 = storage({ [qFile(ref2, 'primary-additional')]: file(APR1, [ANSWER]) });
  try { await quiet(() => assert.rejects(saveFrom(ref2, 'primary-additional', AUG1, APR1), isStale)); assert.deepEqual(s2.writes(), []); } finally { s2.restore(); }
  await withTwoEditions(async () => {
    for (const [page, servedNow] of [[OLD19, NEW19], [NEW19, OLD19], [OLD20, NEW20], [NEW20, OLD20]]) {
      const caseRef = freshRef();
      const s = storage({ [qFile(caseRef, 'primary')]: file(servedNow, [ANSWER]) });
      try { await quiet(() => assert.rejects(saveFrom(caseRef, 'primary', page, servedNow), isStale)); assert.deepEqual(s.writes(), []); } finally { s.restore(); }
    }
  });
});

test('2d: a case held on the older edition by ANOTHER file is still saved — the echo is compared with the served edition, never with the file\'s record alone', async () => {
  const caseRef = freshRef();
  const s = storage({
    [membersFile(caseRef)]: JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] }),
    [qFile(caseRef, 'primary')]: file(AUG1, [ANSWER]),          // the main file records August, with answers
    [qFile(caseRef, 'spouse')]:  file(APR1, [ANSWER]),          // the spouse's file pins the case to April
  });
  try {
    const now = await resolve(caseRef, set1());
    assert.equal(now.primary, APR1, 'the case is served the April form');
    // The April page (what the client was served) saves the main applicant's section: page = served ≠ the file's record.
    await quiet(() => saveFrom(caseRef, 'primary', svc.validSaveFormFile(now, 'primary', APR1), svc.formFileForKey(now, 'primary')));
    const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
    assert.equal(saved.formFile, APR1);
    assert.equal(saved.fields[0].value, 'typed on the stale page');
    assert.equal(saved.setAside[0].value, ANSWER.value, 'the August answer with no box on this page is kept aside, as before');
  } finally { s.restore(); }
});

test('2d: saved exactly as before when ANY of the three conditions is missing', async () => {
  const accepted = async (name, initial, page, servedNow, expectRecord) => {
    const caseRef = freshRef();
    const s = storage(initial == null ? {} : { [qFile(caseRef, 'primary')]: initial });
    try {
      await quiet(() => saveFrom(caseRef, 'primary', page, servedNow));
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.equal(saved.fields[0].value, 'typed on the stale page', name);
      assert.equal(saved.formFile || '', expectRecord, name);
    } finally { s.restore(); }
  };
  await accepted('the page shows the served edition', file(AUG1, [ANSWER]), AUG1, AUG1, AUG1);
  await accepted('the file records the PAGE\'s edition (the page is not behind the file)', file(APR1, [ANSWER]), APR1, AUG1, APR1);
  await accepted('the file records the served edition but holds no client answer (pre-fill only)', file(AUG1, [PREFILL]), APR1, AUG1, APR1);
  await accepted('the file records the served edition and every box is empty', file(AUG1, [{ ...ANSWER, value: '  ' }]), APR1, AUG1, APR1);
  await accepted('the file has answers but no record', file('', [ANSWER]), APR1, AUG1, APR1);
  await accepted('the file records another form', file(F6, [ANSWER]), APR1, AUG1, APR1);
  await accepted('there is no file', null, APR1, AUG1, APR1);
  await accepted('the page sent no edition (an engine older than 2026-09-16): the record is kept', file(AUG1, [ANSWER]), '', AUG1, AUG1);
  await accepted('the caller names no served edition (pre-fill, carry-over)', file(AUG1, [ANSWER]), APR1, undefined, APR1);
  await accepted('the two names are not the two editions of one form', file(AUG1, [ANSWER]), AUG2, AUG1, AUG2);
  await accepted('a form with one edition', file(F6, [ANSWER]), F6, F6, F6);
});

test('2d: the check sits on the read the save already makes — after the unknown-name guard, before anything is built or written', () => {
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const fn = src.slice(src.indexOf('async function saveFormData'), src.indexOf('function eraAuditFlags'));
  const read   = fn.indexOf('const previous = await _readFileForSave(');
  const guard  = fn.indexOf('_isUnknownRecordedFormFile(previous.formFile)');
  const stale  = fn.indexOf('_isStaleEditionSave({ echoed: formFile, served: servedFormFile, previous })');
  const build  = fn.indexOf('computeSetAside(');
  const ensure = fn.indexOf('oneDrive.ensureClientFolder(');
  const up     = fn.indexOf('oneDrive.uploadFile(');
  assert.ok(read > 0 && guard > read && stale > guard, 'after the read and the unknown-name guard');
  assert.ok(stale < build && stale < ensure && stale < up, 'before the kept-aside list is built, the folder call and the upload');
  assert.equal((fn.match(/_readFileForSave\(/g) || []).length, 1, 'one read, as before');
  assert.ok(fn.indexOf('_serialiseSave(') < read, 'inside the one-save-at-a-time queue');
});

test('2d: two pages racing — the save that arrives second is judged against what the first one wrote', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, [PREFILL]) });   // pre-fill only: either page may save first
  try {
    await quiet(async () => {
      const results = await Promise.allSettled([
        saveFrom(caseRef, 'primary', AUG1, AUG1, [{ ...PAGE_FIELDS[0], value: 'from the current page' }]),
        saveFrom(caseRef, 'primary', APR1, AUG1, [{ ...PAGE_FIELDS[0], value: 'from the stale page' }]),
      ]);
      assert.equal(results[0].status, 'fulfilled');
      assert.equal(results[1].status, 'rejected', 'the stale page lost the race and is refused');
      assert.ok(isStale(results[1].reason));
    });
    assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).fields[0].value, 'from the current page');
  } finally { s.restore(); }
});

// The three client save routes.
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

test('2d: POST /q/:caseRef/save, /submit and /submit-all answer 409 with the plain words, write nothing and mark nothing submitted', async () => {
  const caseRef = freshRef();
  const original = file(AUG1, [ANSWER]);
  const s = storage({ [qFile(caseRef, 'primary')]: original, [qFile(caseRef, 'spouse')]: original });
  const called = [];
  const restores = [
    stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', caseType: 'PGWP', caseSubType: '', formFiles: { primary: AUG1, additional: null } })),   // the case is served August
    stub(svc, 'markSubmitted', async () => { called.push('markSubmitted'); }),
    stub(svc, 'markAllSubmitted', async () => { called.push('markAllSubmitted'); }),
    stub(svc, 'syncProgressToMonday', () => { called.push('sync'); }),
  ];
  try {
    await quiet(async () => {
      for (const formKey of ['primary', 'spouse']) {
        const save = fakeRes();
        await routeHandler('post', '/:caseRef/save')({ params: { caseRef }, body: { token: 'x', formKey, fields: PAGE_FIELDS, completionPct: 50, formFile: APR1 } }, save);
        assert.equal(save.statusCode, 409, `save ${formKey}`);
        assert.deepEqual(save.body, { error: STALE_WORDS, reload: true });
        const submit = fakeRes();
        await routeHandler('post', '/:caseRef/submit')({ params: { caseRef }, body: { token: 'x', formKey, fields: PAGE_FIELDS, completionPct: 100, formFile: APR1 } }, submit);
        assert.equal(submit.statusCode, 409, `submit ${formKey}`);
        assert.deepEqual(submit.body, { error: STALE_WORDS, reload: true });
      }
      const all = fakeRes();
      await routeHandler('post', '/:caseRef/submit-all')({ params: { caseRef }, body: { token: 'x', formFile: APR1,
        members: [{ formKey: 'primary', fields: PAGE_FIELDS, completionPct: 100, filled: 1, total: 1 }, { formKey: 'spouse', fields: PAGE_FIELDS, completionPct: 100, filled: 1, total: 1, formFile: APR1 }] } }, all);
      assert.equal(all.statusCode, 409);
      assert.deepEqual(all.body, { error: STALE_WORDS, reload: true });
    });
    assert.equal(s.store[qFile(caseRef, 'primary')], original);
    assert.equal(s.store[qFile(caseRef, 'spouse')], original);
    assert.deepEqual(s.writes(), [], 'nothing was written');
    assert.deepEqual(called, [], 'nothing was marked submitted, no progress was sent');
  } finally { restores.forEach((r) => r()); s.restore(); }
});

test('2d: the routes pass the served edition of the slot being saved, and still RECORD only the validated echo', () => {
  const r = fs.readFileSync(require.resolve('../src/routes/htmlQuestionnaireForm'), 'utf8');
  const calls = [...r.matchAll(/svc\.saveFormData\(\{[\s\S]{0,700}?\}\);/g)].map((m) => m[0]);
  assert.equal(calls.length, 3, 'the three client save routes');
  for (const c of calls) {
    assert.match(c, /formFile:\s+svc\.validSaveFormFile\(formFiles, (savedKey|key|subKey), /);
    assert.match(c, /servedFormFile:\s+svc\.formFileForKey\(formFiles, (savedKey|key|subKey)\)/);
  }
  assert.equal((r.match(/if \(err\.staleEdition\) return res\.status\(409\)\.json\(\{ error: svc\.STALE_EDITION_MESSAGE, reload: true \}\);/g) || []).length, 3);
});

test('2d: a save the page\'s own edition allows goes through the route as before (200)', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, [ANSWER]) });
  const restores = [
    stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', caseType: 'PGWP', caseSubType: '', formFiles: { primary: AUG1, additional: null } })),
    stub(svc, 'syncProgressToMonday', () => {}),
    stub(require('../src/services/questionnairePdfService'), 'scheduleDraftPdf', () => {}),
  ];
  try {
    const res = fakeRes();
    await quiet(() => routeHandler('post', '/:caseRef/save')({ params: { caseRef }, body: { token: 'x', formKey: 'primary', fields: PAGE_FIELDS, completionPct: 50, formFile: AUG1 } }, res));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).fields[0].value, 'typed on the stale page');
  } finally { restores.forEach((r) => r()); s.restore(); }
});

// The page: what the client's browser does with the 409.
const vm = require('vm');
function clientScript() {
  const html = svc.buildFormPage({ formFile: AUG2, caseRef: '2026-ER-PAGE', token: 'tok', formKey: 'primary', formTitle: 'Made Up', hasAdditionalForm: false, overviewUrl: '' });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const engine = scripts.find((t) => t.includes('async function doSave(silent)'));
  assert.ok(engine, 'the client engine script is in the page');
  return engine;
}
// The engine's own doSave / doSubmit and stale-page functions, run with a made-up page around them.
function pageHarness({ multi = false } = {}) {
  const engine = clientScript();
  const cut = (from, to) => { const a = engine.indexOf(from); const b = engine.indexOf(to, a); assert.ok(a >= 0 && b > a, `engine part "${from.trim().slice(0, 40)}"`); return engine.slice(a, b); };
  const stalePart = cut('  var _staleEdition     = false;', '  function showServerLoadFailedBanner() {');
  const savePart  = cut('  async function doSave(silent) {', '  /* ── Flags (correction notes from consultant) ── */');
  const local = {};
  const page = { fetches: [], alerts: [], responses: [], els: {}, typed: 'typed text' };
  const el = (id) => (page.els[id] = page.els[id] || { id, style: {}, textContent: '', disabled: false, appendChild() {}, setAttribute() {}, removeAttribute() {} });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 0, clearInterval() {}, confirm: () => true,
    alert: (t) => page.alerts.push(String(t)),
    localStorage: { setItem: (k, v) => { local[k] = String(v); }, getItem: (k) => (k in local ? local[k] : null), removeItem: (k) => { delete local[k]; } },
    document: {
      getElementById: (id) => (id === 'tdot-stale-edition-banner' ? (page.els[id] || null) : el(id)),
      createElement: () => ({ style: {}, appendChild(c) { (this.kids = this.kids || []).push(c); }, set id(v) { this._id = v; page.els[v] = this; }, get id() { return this._id; } }),
      createTextNode: (t) => ({ text: t }),
      body: { firstChild: null, appendChild() {}, insertBefore() {}, set innerHTML(v) { page.replaced = v; } },
    },
    window: { location: { reload() { page.reloaded = true; } } },
    fetch: async (url, init) => {
      page.fetches.push({ url, body: JSON.parse(init.body) });
      const r = page.responses.shift() || { status: 200, body: { ok: true } };
      return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
    },
    Date, JSON, encodeURIComponent, Error, Promise,
  };
  const fieldsNow = () => [{ section: 'S', label: 'L', key: 'k', value: page.typed }];
  const prelude = `
    var CASE_REF = '2026-ER-PAGE', TOKEN = 'tok', FORM_KEY = 'primary', FORM_KEY_SUFFIX = '', FORM_FILE = 'the-stale-edition.html';
    var IS_MULTI = ${multi ? 'true' : 'false'}, MEMBERS = [{ key: 'primary', label: 'Main' }, { key: 'spouse', label: 'Spouse' }], SUBMIT_THRESHOLD_PCT = 80;
    var _serverLoadSettled = true, _serverLoadFailed = false, _isDirty = true, _autoSaveTimer = null, _LS_KEY = 'tdot_form_' + CASE_REF + '_' + FORM_KEY;
    function showServerLoadFailedBanner() {}
    function getActiveMemberKeys() { return ['primary', 'spouse']; }
    function getSerializableFields() { return __fields(); }
    function getSerializableFieldsForMember() { return __fields(); }
    function noBackupBoxes() { return null; }            /* this made-up page marks no box "never kept on the device" (form 20's login box is tested in questionnaireNovForms) */
    function withoutNoBackup(data) { return data; }
    function getProgress() { return { pct: 90, filled: 9, total: 10 }; }
    function getProgressForMember() { return { pct: 90, filled: 9, total: 10 }; }
    function collectMissingFieldsForMember() { return { sections: [] }; }
    function backupToLocal() {
      if (IS_MULTI) { var ks = getActiveMemberKeys(); for (var i = 0; i < ks.length; i++) localStorage.setItem('tdot_form_' + CASE_REF + '_' + ks[i], JSON.stringify({ ts: 1, fields: __fields() })); }
      else localStorage.setItem(_LS_KEY, JSON.stringify({ ts: 1, fields: __fields() }));
    }
  `;
  sandbox.__fields = fieldsNow;
  vm.createContext(sandbox);
  vm.runInContext(prelude + svc.STALE_EDITION_JS + stalePart + savePart + '\n;this.__api = { doSave: doSave, doSubmit: doSubmit, state: function () { return { stale: _staleEdition, dirty: _isDirty }; } };', sandbox);
  return { page, local, api: sandbox.__api };
}

test('2d (page): the client page parses, carries the stale-page functions once, and they hold no backtick, no ${ and no backslash', () => {
  const engine = clientScript();
  new vm.Script(engine);
  assert.equal(engine.split('function keepRefusedCopy(').length - 1, 1);
  assert.equal(engine.split('async function noteStaleEdition(').length - 1, 1);
  const js = svc.STALE_EDITION_JS;
  assert.ok(!js.includes('`') && !js.includes('${') && !js.includes('\\'));
  assert.ok(js.includes(`'${STALE_WORDS}'`), 'the page\'s fallback words are the server\'s words');
  // The review page does not save answers — it does not carry them.
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  assert.equal(src.split('${STALE_EDITION_JS}').length - 1, 1);
});

test('2d (page): a refused autosave shows the words, keeps the typed text on the device (two copies) and sends nothing more', async () => {
  const { page, local, api } = pageHarness();
  page.responses.push({ status: 409, body: { error: STALE_WORDS, reload: true } });
  await api.doSave(true);                                   // the 60-second autosave
  assert.equal(page.fetches.length, 1);
  assert.equal(page.fetches[0].body.formFile, 'the-stale-edition.html', 'the page said which edition it shows');
  assert.equal(api.state().stale, true);
  assert.equal(api.state().dirty, true, 'the page still knows it holds unsaved text');
  assert.equal(page.els['tdot-saved-msg'].textContent, STALE_WORDS);
  assert.ok(page.els['tdot-stale-edition-banner'], 'the banner with the Reload button is on the page');
  assert.deepEqual(page.alerts, [], 'an autosave does not pop up a dialog');
  const backup = JSON.parse(local['tdot_form_2026-ER-PAGE_primary']);
  const kept   = JSON.parse(local['tdot_form_kept_2026-ER-PAGE_primary']);
  assert.equal(backup.fields[0].value, 'typed text');
  assert.equal(kept.fields[0].value, 'typed text');
  assert.equal(kept.formFile, 'the-stale-edition.html', 'the kept copy says which form it was typed on');

  // The client keeps typing; the next autosave and a click on Save send NOTHING, and both copies follow the typing.
  page.typed = 'typed more';
  await api.doSave(true);
  await api.doSave(false);
  assert.equal(page.fetches.length, 1, 'no further request');
  assert.deepEqual(page.alerts, [STALE_WORDS], 'a click on Save says why');
  assert.equal(JSON.parse(local['tdot_form_2026-ER-PAGE_primary']).fields[0].value, 'typed more');
  assert.equal(JSON.parse(local['tdot_form_kept_2026-ER-PAGE_primary']).fields[0].value, 'typed more');
  assert.equal(page.els['tdot-save-btn'].disabled, false, 'the Save button is not left greyed out');

  // Submit is stopped the same way.
  await api.doSubmit();
  assert.equal(page.fetches.length, 1);
  assert.deepEqual(page.alerts, [STALE_WORDS, STALE_WORDS]);
  assert.equal(page.replaced, undefined, 'the page is not replaced by "Submitted"');
});

test('2d (page): a refused Submit shows the words — not "Submission failed" — keeps both copies and does not show "Submitted"', async () => {
  const { page, local, api } = pageHarness();
  page.responses.push({ status: 409, body: { error: STALE_WORDS } });
  await api.doSubmit();
  assert.equal(page.fetches.length, 1);
  assert.ok(page.fetches[0].url.endsWith('/submit'));
  assert.deepEqual(page.alerts, [STALE_WORDS]);
  assert.equal(page.replaced, undefined);
  assert.equal(api.state().stale, true);
  assert.ok(local['tdot_form_2026-ER-PAGE_primary'], 'the ordinary backup is NOT cleared');
  assert.ok(local['tdot_form_kept_2026-ER-PAGE_primary']);
});

test('2d (page): a family page stops at the first refused member and keeps every member\'s text', async () => {
  const { page, local, api } = pageHarness({ multi: true });
  page.responses.push({ status: 409, body: {} });           // no words in the answer → the page's own
  await api.doSave(false);
  assert.equal(page.fetches.length, 1, 'the second member is not sent');
  assert.equal(page.els['tdot-saved-msg'].textContent, STALE_WORDS);
  for (const k of ['primary', 'spouse']) {
    assert.ok(local[`tdot_form_2026-ER-PAGE_${k}`], `backup ${k}`);
    assert.ok(local[`tdot_form_kept_2026-ER-PAGE_${k}`], `kept copy ${k}`);
  }
  await api.doSubmit();
  assert.equal(page.fetches.length, 1);
});

test('2d (page): every other answer is handled as before — 200 saves, 503 says "backed up locally" and tries again later', async () => {
  const ok = pageHarness();
  await ok.api.doSave(true);
  assert.equal(ok.api.state().stale, false);
  assert.equal(ok.api.state().dirty, false);
  assert.ok(ok.page.els['tdot-saved-msg'].textContent.startsWith('✓ Saved at'));
  assert.equal(ok.local['tdot_form_kept_2026-ER-PAGE_primary'], undefined, 'no kept copy on an ordinary save');

  const down = pageHarness();
  down.page.responses.push({ status: 503, body: { error: 'Temporarily unavailable', retriable: true } });
  await down.api.doSave(true);
  assert.equal(down.api.state().stale, false);
  assert.equal(down.api.state().dirty, true);
  assert.equal(down.page.els['tdot-saved-msg'].textContent, '⚠ Save failed — your data is backed up locally');
  await down.api.doSave(true);                              // the next autosave tries again and succeeds
  assert.equal(down.page.fetches.length, 2);
  assert.equal(down.api.state().dirty, false);
});

test('2d (page): the kept copy is its own entry — named in one place, never written over by an ordinary backup, never put into the boxes', () => {
  const engine = clientScript();
  assert.equal(engine.split("'tdot_form_kept_'").length - 1, 1, 'named in one place');
  assert.equal(engine.split('keptCopyKey(caseRef, fullKey)').length - 1, 4, 'its name is built by the one function: defined, written, read (age and form name only), removed');
  const backup = engine.slice(engine.indexOf('  function backupToLocal() {'), engine.indexOf('  /* Read back from localStorage.'));
  assert.ok(!/kept/i.test(backup), 'the ordinary backup never touches it');
  assert.equal(engine.split('readKeptCopy(').length - 1, 2, 'read in one place only: when the page opens');
});

// ─── 2e — the zero-answer rule (rules forms only) ────────────────────────────
//
// Owner's decision 2026-11-30: a case already added whose client has typed
// NOTHING gets the newer edition. Pre-fill recorded the older name at case
// set-up; that record alone no longer holds the case on the older edition.

const PREFILL2 = { section: 'Pre-filled from intake', label: 'Email Address', key: 'prefill__email-address', value: 'made.up@example.invalid', source: 'prefill' };
const list = (...members) => JSON.stringify({ members: members.map((m) => (typeof m === 'string' ? { key: m } : m)) });

test('2e: pre-fill only, older name recorded, nothing typed anywhere → the NEWER edition (forms 19 and 20)', async () => {
  await withTwoEditions(async () => {
    assert.equal((await served({ primary: file(OLD19, [PREFILL, PREFILL2]) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file(OLD20, [PREFILL]) }, set20)).primary, NEW20);
    // with family: every member's pre-fill file too — members list present, and not yet written
    assert.equal((await served({ members: list('primary', 'spouse', 'child-1'), primary: file(OLD19, [PREFILL]), spouse: file(OLD19, [PREFILL]), 'child-1': file(OLD19, [PREFILL2]) }, set19)).primary, NEW19);
    assert.equal((await served({ primary: file(OLD19, [PREFILL]), spouse: file(OLD19, [PREFILL]) }, set19)).primary, NEW19, 'no members list file: the member file is found in the folder');
    // a file with every box empty, an empty file, a member with no file yet
    assert.equal((await served({ primary: file(OLD19, [{ ...ANSWER, value: '' }, { ...ANSWER, key: 'k2', value: '   ' }]) }, set19)).primary, NEW19);
    assert.equal((await served({ members: list('primary', 'spouse'), primary: file(OLD20, []) }, set20)).primary, NEW20);
  });
});

test('2e: BEFORE the rule the same cases were held on the older edition by the pre-fill record (control: same tables, rules list empty)', async () => {
  await withoutTheRules(async () => {
    assert.equal((await served({ primary: file(OLD19, [PREFILL, PREFILL2]) }, set19)).primary, OLD19);
    assert.equal((await served({ primary: file(OLD20, []) }, set20)).primary, OLD20);
  });
});

// Each line: ONE condition broken, everything else as in the passing case above → the OLDER edition.
const ZERO = () => ({ members: list('primary', 'spouse'), primary: file(OLD19, [PREFILL]), spouse: file(OLD19, [PREFILL]) });
const BROKEN = [
  ['a client answer in the main file',                     (f) => { f.primary = file(OLD19, [PREFILL, ANSWER]); }],
  ['a client answer in a family member\'s file',           (f) => { f.spouse = file(OLD19, [PREFILL, ANSWER]); }],
  ['a client answer in the second-form slot',              (f) => { f['primary-additional'] = file('', [ANSWER]); }],
  ['a client answer in the old standalone second slot',    (f) => { f.additional = file(OLD19, [ANSWER]); }],
  ['a client answer in a member\'s second-form slot',      (f) => { f['spouse-additional'] = file(OLD19, [ANSWER]); }],
  // (A client answer in a file that records ANOTHER form was in this list until stage 3. It is no longer a reason
  //  for the older edition — the owner's rule "a moved case gets the newer edition"; see the moved-case test below.)
  ['a pre-fill value whose tag was lost (so it counts as typed)', (f) => { f.primary = file(OLD19, [{ ...PREFILL, source: undefined }]); }],
  ['an answer carried over from another file (not pre-fill)', (f) => { f.spouse = file(OLD19, [{ ...ANSWER, source: 'carry-over' }]); }],
  ['the main applicant is marked submitted',               (f) => { f.members = list({ key: 'primary', submittedAt: '2026-11-20T00:00:00.000Z' }, 'spouse'); }],
  ['a family member is marked submitted',                  (f) => { f.members = list('primary', { key: 'spouse', submittedAt: '2026-11-20T00:00:00.000Z' }); }],
  ['something kept aside in the main file',                (f) => { f.primary = file(OLD19, [PREFILL], { setAside: [aside(OLD19)] }); }],
  ['something kept aside from ANOTHER form',               (f) => { f.spouse = file(OLD19, [PREFILL], { setAside: [aside(F6)] }); }],
  ['something kept aside with no form name',               (f) => { f.spouse = file(OLD19, [PREFILL], { setAside: [aside('')] }); }],
  ['a kept-aside list with an entry nobody can read',      (f) => { f.primary = file(OLD19, [PREFILL], { setAside: [null] }); }],
  ['a file that is not readable JSON',                     (f) => { f.spouse = '{ not json'; }],
  ['a second-form file that is not readable JSON',         (f) => { f['primary-additional'] = 'garbage'; }],
  ['a members list that is not readable JSON',             (f) => { f.members = '{ not json'; }],
  ['a members list with no list in it',                    (f) => { f.members = JSON.stringify({ updatedAt: 'x' }); }],
  ['an answer file in the folder the members list does not name', (f) => { f['child-1'] = file(OLD19, [PREFILL]); }],
  ['an answer file with an odd name in the folder',        (f) => { f['primary (1)'] = file(OLD19, [PREFILL]); }],
  ['a legacy .csv answer file',                            (f, ref) => { f[`raw:questionnaire-${ref}-primary-additional.csv`] = 'section,label,key,value\n"A","B","k","typed long ago"\n'; }],
];

test('2e: each condition alone keeps the OLDER edition — any sign the client typed something, any doubt', async () => {
  await withTwoEditions(async () => {
    // The starting point really is a zero-answer case.
    assert.equal((await served(ZERO(), set19)).primary, NEW19);
    for (const [name, breakIt] of BROKEN) {
      const caseRef = freshRef();
      const files = ZERO();
      breakIt(files, caseRef);
      const built = {};
      for (const [k, v] of Object.entries(files)) built[k.startsWith('raw:') ? k.slice(4) : (k === 'members' ? membersFile(caseRef) : qFile(caseRef, k))] = v;
      const s = storage(built);
      try { assert.equal((await resolve(caseRef, set19())).primary, OLD19, name); } finally { s.restore(); }
    }
  });
});

test('2e, moved case (stage 3, owner\'s rule 2026-11-30): client answers ONLY in a file that records ANOTHER form do not hold a pre-fill-only case on the older edition — everything else about that file still does', async () => {
  await withTwoEditions(async () => {
    const moved = (other, more) => { const f = ZERO(); f['primary-additional'] = file(other, [ANSWER], more); return f; };
    // answers typed on another form — whichever known form — beside this form's pre-fill-only files → the NEWER edition
    for (const other of [APR1, AUG1, F6, OLD20, NEW20]) assert.equal((await served(moved(other), set19)).primary, NEW19, other);
    assert.equal((await served({ members: list('primary', 'spouse'), primary: file(OLD19, [ANSWER]), spouse: file(OLD20, [PREFILL]) }, set20)).primary, NEW20, 'form 20 the same way');
    // …but not when the name is unknown, missing, or this form's own older name
    assert.equal((await served(moved(UNKNOWN), set19)).primary, OLD19, 'a name this build does not know is not "another form"');
    assert.equal((await served(moved(''), set19)).primary, OLD19, 'no recorded name');
    assert.equal((await served(moved(OLD19), set19)).primary, OLD19, 'this form\'s own older name: typed on the older edition');
    // …and the file's other signs of doubt still count
    assert.equal((await served(moved(F6, { setAside: [aside(F6)] }), set19)).primary, OLD19, 'something kept aside in it');
    assert.equal((await served(moved(F6, { setAside: [aside(OLD19)] }), set19)).primary, OLD19, 'kept aside from this form\'s older edition');
    const submitted = moved(F6); submitted.members = list({ key: 'primary', submittedAt: '2026-11-20T00:00:00.000Z' }, 'spouse');
    assert.equal((await served(submitted, set19)).primary, OLD19, 'a questionnaire of the case is marked submitted');
    const twoFiles = moved(F6); twoFiles.spouse = file(OLD19, [PREFILL, ANSWER]);
    assert.equal((await served(twoFiles, set19)).primary, OLD19, 'an answer typed on THIS form\'s older edition beside it');
  });
  // The same tables with the rules list empty (the rules off): the older edition, as before stage 2.
  await withoutTheRules(async () => {
    const f = ZERO(); f['primary-additional'] = file(F6, [ANSWER]);
    assert.equal((await served(f, set19)).primary, OLD19);
  });
});

test('2e: a members list that cannot be read as a list keeps the OLDER edition even when the main file is the only file — it may have said "submitted"', async () => {
  await withTwoEditions(async () => {
    assert.equal((await served({ members: list('primary'), primary: file(OLD19, [PREFILL]) }, set19)).primary, NEW19, 'a readable list: newer');
    assert.equal((await served({ members: '{ not json', primary: file(OLD19, [PREFILL]) }, set19)).primary, OLD19);
    assert.equal((await served({ members: JSON.stringify({ members: 'nobody' }), primary: file(OLD20, [PREFILL]) }, set20)).primary, OLD20);
    assert.equal((await served({ members: JSON.stringify([{ key: 'primary' }]), primary: file(OLD19, [PREFILL]) }, set19)).primary, OLD19, 'a bare array is not the list file\'s shape');
    assert.equal((await served({ members: list(), primary: file(OLD19, [PREFILL]) }, set19)).primary, NEW19, 'an empty but readable list: newer');
  });
});

test('2e: a rules form reads EVERY listed family member, not only the first five — the sixth member\'s older-edition answer pins the case', async () => {
  // Until the review of 2026-11-30 only five members were read: six pre-fill files were "doubt" (older edition), and an
  // answer typed on the older edition in the SIXTH member's file, with no pre-fill file beside it, was never seen (newer).
  await withTwoEditions(async () => {
    const kids = (n) => Array.from({ length: n }, (_, i) => `child-${i + 1}`);
    const files = { primary: file(OLD19, [PREFILL]) };
    for (const k of kids(6)) files[k] = file(OLD19, [PREFILL]);
    assert.equal((await served({ ...files }, set19)).primary, NEW19, 'no members list: six pre-fill files in the folder are all read → newer');
    assert.equal((await served({ ...files, members: list('primary', ...kids(6)) }, set19)).primary, NEW19, 'six members on the list, nothing typed → newer');
    // the sixth member typed on the older edition
    assert.equal((await served({ 'child-6': file(OLD19, [ANSWER]), members: list('primary', ...kids(6)) }, set19)).primary, OLD19, 'the only answer is in the sixth member\'s file, no other file');
    assert.equal((await served({ ...files, 'child-6': file(OLD19, [ANSWER]), members: list('primary', ...kids(6)) }, set19)).primary, OLD19, 'the same beside pre-fill files');
    assert.equal((await served({ 'child-6': file(OLD19, [ANSWER]) }, set19)).primary, OLD19, 'the same before the members list exists');
    assert.equal((await served({ 'child-6': file(OLD20, [ANSWER]), members: list('primary', ...kids(6)) }, set20)).primary, OLD20, 'form 20 alike');
    // the reading still has an end (nineteen family members): a file beyond it is not read, and beside a pre-fill file that is doubt
    const many = { primary: file(OLD19, [PREFILL]) };
    for (const k of kids(20)) many[k] = file(OLD19, [PREFILL]);
    const nineteen = { ...many }; delete nineteen['child-20'];
    assert.equal((await served({ ...nineteen, members: list('primary', ...kids(19)) }, set19)).primary, NEW19, 'nineteen members are all read');
    assert.equal((await served({ ...many, members: list('primary', ...kids(20)) }, set19)).primary, OLD19, 'twenty members: one file is not read → doubt → older');
  });
});

test('2e: forms outside the rules list keep the old reading — the first five family members only', async () => {
  await withoutTheRules(async () => {
    const kids = Array.from({ length: 6 }, (_, i) => `child-${i + 1}`);
    const caseRef = freshRef();
    const s = storage({ [membersFile(caseRef)]: list('primary', ...kids), [qFile(caseRef, 'child-6')]: file(OLD19, [ANSWER]) });
    try {
      assert.equal((await resolve(caseRef, set19())).primary, NEW19, 'as before: the sixth member is not read');
      assert.ok(s.log.includes(`read ${qFile(caseRef, 'child-5')}`) && !s.log.includes(`read ${qFile(caseRef, 'child-6')}`));
    } finally { s.restore(); }
  });
});

test('2e: a failed read THROWS "temporarily unavailable" — the unread file decides, so neither edition is served on a guess', async () => {
  await withTwoEditions(async () => {
    const transient = (err) => err.transient === true && /temporarily unavailable/.test(err.message);
    // a member's file cannot be read
    await assert.rejects(served(ZERO(), set19, { failRead: (n) => n.endsWith('-spouse.json') }), transient);
    // the second-form slot cannot be read
    await assert.rejects(served(ZERO(), set19, { failRead: (n) => n.endsWith('-primary-additional.json') }), transient);
    // the members list cannot be read
    await assert.rejects(served(ZERO(), set19, { failRead: (n) => n.includes('questionnaire-members-') }), transient);
    // the folder cannot be listed — with a members list (listed to be sure nothing is unread) and without one
    await assert.rejects(served(ZERO(), set19, { failList: true }), transient);
    await assert.rejects(served({ primary: file(OLD19, [PREFILL]) }, set19, { failList: true }), transient);
  });
});

test('2e: a failed read does NOT throw when the readable files already settle it — the client typed something → older edition', async () => {
  await withTwoEditions(async () => {
    const files = { ...ZERO(), primary: file(OLD19, [PREFILL, ANSWER]) };
    assert.equal((await served(files, set19, { failRead: (n) => n.endsWith('-spouse.json') })).primary, OLD19);
    assert.equal((await served(files, set19, { failList: true })).primary, OLD19, 'the folder is not even listed: the answer is known');
  });
});

test('2e: nothing is remembered from a failed attempt — once storage answers, the case is worked out', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]), [membersFile(caseRef)]: list('primary') }, { failList: true });
    try {
      await assert.rejects(resolve(caseRef, set19()), (err) => err.transient === true);
      s.state.failList = false;
      await quiet(async () => { assert.equal((await resolve(caseRef, set19())).primary, NEW19); });
    } finally { s.restore(); }
  });
});

test('2e: with a members list the folder is listed only when the rule is about to apply — an answered case costs no extra call', async () => {
  await withTwoEditions(async () => {
    const answered = freshRef();
    const s1 = storage({ [membersFile(answered)]: list('primary'), [qFile(answered, 'primary')]: file(OLD19, [ANSWER]) });
    try { assert.equal((await resolve(answered, set19())).primary, OLD19); assert.equal(s1.log.filter((l) => l.startsWith('list ')).length, 0); } finally { s1.restore(); }
    const fresh = freshRef();
    const s2 = storage({ [membersFile(fresh)]: list('primary'), [qFile(fresh, 'primary')]: file(NEW19, [ANSWER]) });
    try { assert.equal((await resolve(fresh, set19())).primary, NEW19); assert.equal(s2.log.filter((l) => l.startsWith('list ')).length, 0); } finally { s2.restore(); }
    const zero = freshRef();
    const s3 = storage({ [membersFile(zero)]: list('primary'), [qFile(zero, 'primary')]: file(OLD19, [PREFILL]) });
    try { await quiet(async () => { assert.equal((await resolve(zero, set19())).primary, NEW19); }); assert.equal(s3.log.filter((l) => l.startsWith('list ')).length, 1); } finally { s3.restore(); }
    // The normal new case after stage 3: pre-fill only, ALREADY on the newer name. No listing is needed — and a listing that is down must not stop the page.
    const already = freshRef();
    const s4 = storage({ [membersFile(already)]: list('primary'), [qFile(already, 'primary')]: file(NEW19, [PREFILL]) }, { failList: true });
    try { assert.equal((await resolve(already, set19())).primary, NEW19); assert.equal(s4.log.filter((l) => l.startsWith('list ')).length, 0); } finally { s4.restore(); }
  });
});

test('2e: one log line says the case was moved — the case reference and the form file name, nothing else', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL, PREFILL2]) });
    try {
      const lines = await quiet(async () => { await resolve(caseRef, set19()); });
      const moved = lines.filter((l) => l.includes('no client answer in any questionnaire file'));
      assert.equal(moved.length, 1);
      assert.ok(moved[0].includes(caseRef) && moved[0].includes(NEW19));
      assert.ok(!moved[0].includes('Made Up') && !moved[0].includes('example.invalid'), 'no pre-filled value');
    } finally { s.restore(); }
  });
});

test('2e: forms 1 and 2 are untouched — pre-fill with the April name recorded still holds the case on April, and no folder is listed for it', async () => {
  for (const tables of [null, twoEditionTables()]) {
    const run = async () => {
      for (const [set, apr] of [[set1, APR1], [set2, APR2]]) {
        const caseRef = freshRef();
        const s = storage({ [membersFile(caseRef)]: list('primary', 'spouse'), [qFile(caseRef, 'primary')]: file(apr, [PREFILL]), [qFile(caseRef, 'spouse')]: file(apr, [PREFILL]) });
        try {
          assert.equal((await resolve(caseRef, set())).primary, apr);
          assert.equal(s.log.filter((l) => l.startsWith('list ')).length, 0);
        } finally { s.restore(); }
      }
      // a failed read beside an April pre-fill record: April, exactly as before — never "temporarily unavailable"
      assert.equal((await served({ members: list('primary', 'spouse'), primary: file(APR1, [PREFILL]) }, set1, { failRead: (n) => n.endsWith('-spouse.json') })).primary, APR1);
    };
    if (tables) await withTables(tables, run); else await run();
  }
});

test('2e: a form set that also holds a refreshed form outside the rules list keeps the older edition', async () => {
  await withTwoEditions(async () => {
    const out = await served({ primary: file(OLD19, [PREFILL]) }, { primary: NEW19, additional: AUG1, memberTypes: [] });
    assert.equal(out.primary, OLD19);
  });
});

// What the client then sees and saves.
const restoreEngine = vm.runInNewContext(svc.RESTORE_MATCH_JS + '\n;({ planRestoreValues })');
const fold = (t) => (t || '').replace(/[‘’ʼ]/g, "'").trim().toLowerCase();   // the client engine's normLbl
function form19Boxes() {
  const html = fs.readFileSync(path.join(formMap.FORMS_DIR, OLD19), 'utf8');
  const main = html.slice(0, html.indexOf('Dependent (If Accompanying)'));
  const labels = [...main.matchAll(/<div class="form-group[^"]*"><label>([^<]+)<\/label>/g)].map((m) => m[1].replace(/&rsquo;/g, '’').replace(/&amp;/g, '&').trim());
  const seen = new Set();
  return labels.filter((l) => (seen.has(l) ? false : seen.add(l))).map((label, i) => ({ section: 'Main Applicant › Section 1 — Profile Details', label, key: `ma-s1-${i}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` }));
}

test('2e: the pre-filled details appear on the newer page exactly as on the older one — pre-fill is placed by LABEL, not by the recorded form', () => {
  const olderPage = form19Boxes();
  assert.ok(olderPage.length > 20, 'the real form-19 boxes were read');
  // The newer page: every box of the older page, plus boxes only the newer edition has.
  const newerPage = [...olderPage.slice(0, 12),
    { section: olderPage[0].section, label: 'PNP enrollment number', key: 'new-pnp' }, { section: olderPage[0].section, label: 'PIN number', key: 'new-pin' },
    ...olderPage.slice(12),
    { section: 'Main Applicant › Section 2', label: 'Are you currently a member of a union that represents your work in the job offer NOC?', key: 'new-union' }];
  const want = ['Family Name (Surname)', 'Given Name', 'Mobile Number', 'Email Address', 'Spouse\'s Given Name'];   // labels pre-fill writes (straight apostrophe) that form 19 has
  const prefill = want.map((label, i) => ({ section: 'Pre-filled from intake', label, key: 'prefill__' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-'), value: `made-up-${i}`, source: 'prefill' }));
  prefill.push({ section: 'Pre-filled from intake', label: 'A Detail No Form-19 Box Asks For', key: 'prefill__nobox', value: 'no-box', source: 'prefill' });
  const place = (page) => {
    const planned = Array.from(restoreEngine.planRestoreValues(page, prefill, fold));
    const byLabel = {};
    page.forEach((b, i) => { if (planned[i]) byLabel[fold(b.label)] = planned[i]; });
    return byLabel;
  };
  const onOlder = place(olderPage);
  const onNewer = place(newerPage);
  for (let i = 0; i < want.length; i++) assert.equal(onOlder[fold(want[i])], `made-up-${i}`, `older page: ${want[i]}`);
  assert.deepEqual(onNewer, onOlder, 'the newer page shows the same pre-filled details in the same boxes');
  assert.ok(!Object.values(onNewer).includes('no-box'), 'a pre-fill detail no box asks for is shown on neither page (as on any new case)');
  for (const k of ['pnp enrollment number', 'pin number']) assert.equal(onNewer[k], undefined, 'the new boxes start empty');
});

test('2e: the FIRST save from the newer page records the newer name; nothing pre-filled is kept aside; the case then stays on the newer edition', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL, PREFILL2, { ...PREFILL, label: 'A Detail No Box Asks For', key: 'prefill__nobox', value: 'no-box' }]) });
    try {
      const lines = await quiet(async () => {
        const now = await resolve(caseRef, set19());
        assert.equal(now.primary, NEW19);
        // The page sends every box: the pre-filled details it showed, and what the client typed.
        const pageFields = [
          { section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'Made Up' },
          { section: 'Main Applicant', label: 'Email Address', key: 'ma-email', value: 'made.up@example.invalid' },
          { section: 'Main Applicant', label: 'PIN number', key: 'ma-pin', value: '0000' },
        ];
        await saveFrom(caseRef, 'primary', svc.validSaveFormFile(now, 'primary', NEW19), svc.formFileForKey(now, 'primary'), pageFields);
        assert.equal((await resolve(caseRef, set19())).primary, NEW19, 'answers under the newer name → newer, for good');
      });
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.equal(saved.formFile, NEW19, 'the newer name is recorded');
      assert.equal(saved.setAside, undefined, 'nothing kept aside — pre-fill is ours and is never kept aside');
      assert.deepEqual(saved.fields.map((f) => f.value), ['Made Up', 'made.up@example.invalid', '0000'], 'the pre-filled details the page showed are saved with the client\'s answers');
      assert.ok(lines.some((l) => l.includes(`form record changed for ${caseRef}/primary: "${OLD19}" -> "${NEW19}"`)), 'the change of record is logged');
    } finally { s.restore(); }
  });
});

test('2e: an older-edition page still open saves FIRST → the case has answers under the older name and stays on the older edition for good', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]) });
    try {
      await quiet(async () => {
        const now = await resolve(caseRef, set19());
        assert.equal(now.primary, NEW19, 'nothing typed yet → newer (and remembered for a minute)');
        // The page opened before the newer edition existed says "older"; the case is served "newer"; the file records "older" with no client answer.
        await saveFrom(caseRef, 'primary', svc.validSaveFormFile(now, 'primary', OLD19), svc.formFileForKey(now, 'primary'));
        const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(saved.formFile, OLD19);
        assert.equal(saved.fields[0].value, 'typed on the stale page', 'the save is accepted — nothing typed on the newer edition is at stake');
        // The record did not change (older → older): the remembered answer must be forgotten all the same.
        const readsBefore = s.reads().length;
        const after = await resolve(caseRef, set19());
        assert.equal(after.primary, OLD19, 'AT ONCE the older edition — not the remembered "newer" for the rest of the minute');
        assert.ok(s.reads().length > readsBefore, 'worked out from storage again');
        // A newer-edition page opened in that short window now tries to save: refused, the older-edition answers are safe.
        await assert.rejects(saveFrom(caseRef, 'primary', svc.validSaveFormFile(after, 'primary', NEW19), svc.formFileForKey(after, 'primary'), [{ ...PAGE_FIELDS[0], value: 'from the newer page' }]), isStale);
        assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).fields[0].value, 'typed on the stale page');
        assert.equal((await resolve(caseRef, set19())).primary, OLD19);
      });
    } finally { s.restore(); }
  });
});

test('2e: the newer page saves FIRST → the older-edition page still open is refused and the case stays on the newer edition', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(OLD20, [PREFILL]) });
    try {
      await quiet(async () => {
        const now = await resolve(caseRef, set20());
        assert.equal(now.primary, NEW20);
        await saveFrom(caseRef, 'primary', NEW20, NEW20, [{ ...PAGE_FIELDS[0], value: 'from the newer page' }]);
        const served2 = await resolve(caseRef, set20());
        assert.equal(served2.primary, NEW20);
        await assert.rejects(saveFrom(caseRef, 'primary', svc.validSaveFormFile(served2, 'primary', OLD20), NEW20), isStale);
      });
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.equal(saved.formFile, NEW20);
      assert.equal(saved.fields[0].value, 'from the newer page');
    } finally { s.restore(); }
  });
});

test('2e: a save that lands while the edition is being worked out — the answer of that moment is not remembered', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const store = { [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]) };
    let gate; const held = new Promise((r) => { gate = r; });
    let holdReads = true;
    const restores = [
      stub(oneDrive, 'readFile', async (a) => {
        const seen = store[a.filename] != null ? Buffer.from(store[a.filename]) : null;   // what storage held when the read was made
        if (holdReads && !a.filename.includes('members')) await held;
        return seen;
      }),
      stub(oneDrive, 'listFiles', async () => Object.keys(store).map((name) => ({ name }))),
      stub(oneDrive, 'uploadFile', async (a) => { store[a.filename] = a.buffer.toString('utf8'); }),
      stub(oneDrive, 'ensureClientFolder', async () => {}),
    ];
    try {
      await quiet(async () => {
        const early = resolve(caseRef, set19());                 // starts reading: pre-fill only
        await new Promise((r) => setTimeout(r, 10));
        holdReads = false;
        await saveFrom(caseRef, 'primary', OLD19, NEW19);        // an older-edition page saves the first answers (record unchanged)
        gate();
        assert.equal((await early).primary, NEW19, 'the question asked before the save gets the answer of that moment');
        assert.equal((await resolve(caseRef, set19())).primary, OLD19, 'but it was not remembered: the next question sees the answers');
      });
    } finally { restores.forEach((r) => r()); }
  });
});

test('2e: a save forgets the remembered edition when the first client answers arrive, when the last ones go, and when the kept-aside list appears — rules forms only', async () => {
  const resolutions = (s, caseRef) => s.log.filter((l) => l === `read ${membersFile(caseRef)}`).length;
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(NEW19, [PREFILL]) });
    try {
      await quiet(async () => {
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 1);
        await saveFrom(caseRef, 'primary', NEW19, NEW19);                                        // first answers
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 2, 'first client answers → worked out again');
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [{ ...PAGE_FIELDS[0], value: 'changed' }]);   // an ordinary autosave
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 2, 'answers before and after → the remembered answer is kept (autosaves stay cheap)');
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [{ ...PAGE_FIELDS[0], value: '' }]);         // the client clears the box
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 3, 'last client answer gone → worked out again');
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [{ section: 'X', label: 'Y', key: 'another-box', value: '' }]);   // nothing to keep aside (the box was empty)
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 3);
        // The kept-aside list appears while "has client answers" stays the same: box A answered, then a page that sends box B answered and no box A.
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [{ section: 'X', label: 'Box A', key: 'box-a', value: 'in A' }]);
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 4, 'answers arrive again → worked out again');
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [{ section: 'X', label: 'Box B', key: 'box-b', value: 'in B' }]);
        assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).setAside.length, 1, 'the answer of box A is kept aside');
        await resolve(caseRef, set19());
        assert.equal(resolutions(s, caseRef), 5, 'answers before and after, but a kept-aside list appeared → worked out again');
      });
    } finally { s.restore(); }
  });
  // Forms 1 and 2: the first answers on a pre-filled file do NOT clear the remembered answer — exactly as before.
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, [PREFILL]) });
  try {
    await quiet(async () => {
      await resolve(caseRef, set1());
      await saveFrom(caseRef, 'primary', AUG1, AUG1);
      await resolve(caseRef, set1());
    });
    assert.equal(resolutions(s, caseRef), 1);
  } finally { s.restore(); }
});

test('2e: the era audit of such a case reads cleanly — served the newer edition, not "flipped", nothing to attend to', async () => {
  await withTwoEditions(async () => {
    const flags = svc.eraAuditFlags({
      forms: { primary: NEW19, additional: null }, resolved: { primary: NEW19, additional: null },
      slots: [{ formKey: 'primary', formFile: NEW19, recorded: OLD19, verdict: 'unknown', clientAnswers: 0, keptAside: 0 }],
    });
    assert.deepEqual(flags, { servedEdition: NEW19, flipped: false, unrecordedAnswers: 0, keptAside: 0, slotsWithAnswers: [], severity: 'none' });
  });
});

// ─── Around the rules: what a save may record once forms 19 and 20 have two editions ─

test('two editions: a save may record only the two names of its own form; a save with no edition keeps the record it found', async () => {
  await withTwoEditions(async () => {
    for (const [cur, old, other] of [[NEW19, OLD19, NEW20], [NEW20, OLD20, OLD19]]) {
      for (const served of [cur, old]) {
        const ff = { primary: served, additional: null };
        for (const key of ['primary', 'spouse', 'child-1']) {
          assert.equal(svc.validSaveFormFile(ff, key, cur), cur);
          assert.equal(svc.validSaveFormFile(ff, key, old), old);
          for (const bad of [other, F6, AUG1, UNKNOWN, '', '../x.html']) assert.equal(svc.validSaveFormFile(ff, key, bad), '', `${key}: "${bad}" is not recordable`);
        }
      }
      // A page that sends no edition (an engine older than 2026-09-16) over older-edition answers: the older record stays.
      const caseRef = freshRef();
      const s = storage({ [qFile(caseRef, 'primary')]: file(old, [ANSWER]) });
      try {
        await quiet(() => svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: [{ ...ANSWER, value: 'changed' }], completionPct: 10, formFile: '', servedFormFile: old }));
        assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, old);
        assert.equal((await resolve(caseRef, { primary: cur, additional: null, memberTypes: [] })).primary, old);
      } finally { s.restore(); }
    }
  });
});

// ═══ Review fixes, 2026-11-30 ════════════════════════════════════════════════

// ─── 2a — another form's file is no PROOF either ────────────────────────────

test('2a: another form\'s answered file is no proof of the newer edition — beside unrecorded answers that prove nothing the case stays on the OLDER edition', async () => {
  const members = JSON.stringify({ members: [{ key: 'primary' }, { key: 'spouse' }] });
  await withTwoEditions(async () => {
    assert.equal((await served({ primary: file(OLD20, [ANSWER]), members, spouse: file('', [ANSWER]) }, set19)).primary, OLD19, 'other form in the main file, unclear answers in a member file');
    assert.equal((await served({ primary: file('', [ANSWER]), members, spouse: file(OLD20, [ANSWER]) }, set19)).primary, OLD19, 'unclear answers in the main file, other form in a member file');
  });
});

// ─── 2c — files found only by the folder listing ────────────────────────────

const AUG_ONLY = { section: 'Main Applicant', label: 'NOC Code (if known)', key: 'ma-noc', value: '00000' };   // a label only the August edition of forms 1 and 2 has
const NEUTRAL  = { section: 'Main Applicant', label: 'Given Name', key: 'ma-given-name', value: 'Made Up' };  // a label both editions have

test('2c: one read per slot — a member with BOTH files is taken once, so the fifth member is still read (four members, both files each)', async () => {
  const caseRef = freshRef();
  const files = {};
  for (const m of ['spouse', 'child-1', 'child-2', 'child-3']) {
    files[qFile(caseRef, m)] = file(F6, [ANSWER]);
    files[qFile(caseRef, `${m}-additional`)] = file(m === 'child-3' ? APR1 : AUG1, [ANSWER]);
  }
  const s = storage(files);
  try {
    const out = await resolve(caseRef, { primary: F6, additional: AUG1 });
    assert.equal(out.additional, APR1, 'the last member\'s second-form file records April — it must have been read');
    const reads = s.log.filter((l) => l.startsWith('read ') && l.endsWith('.json'));
    assert.equal(new Set(reads).size, reads.length, 'no file is read twice');
    assert.ok(reads.includes(`read ${qFile(caseRef, 'child-3-additional')}`));
  } finally { s.restore(); }
});

test('2c: a file with a name the app never writes (a hand-made copy, a sync conflict copy) is NOT read — the case is served what the live code served', async () => {
  for (const stray of ['primary 1', 'primary - Copy', 'primary (1)', 'Primary', 'spouse_1']) {
    // Toward August: the main file's answers prove nothing; the copy carries an August-only label. Live: April.
    const a = freshRef();
    const sa = storage({ [qFile(a, 'primary')]: file('', [NEUTRAL]), [qFile(a, stray)]: file('', [AUG_ONLY]) });
    try {
      assert.equal((await resolve(a, set1())).primary, APR1, `"${stray}" does not prove August`);
      assert.ok(!sa.log.includes(`read ${qFile(a, stray)}`), `"${stray}" is never read`);
    } finally { sa.restore(); }
    // Toward April: the main file proves August; the copy records April. Live: August.
    const b = freshRef();
    const sb = storage({ [qFile(b, 'primary')]: file(AUG1, [AUG_ONLY]), [qFile(b, stray)]: file(APR1, [NEUTRAL]) });
    try {
      assert.equal((await resolve(b, set1())).primary, AUG1, `"${stray}" does not pin April`);
      assert.ok(!sb.log.includes(`read ${qFile(b, stray)}`));
    } finally { sb.restore(); }
  }
});

test('2c: a member file found ONLY by the folder listing can add an April sign, never PROVE August — a case never moves toward the newer edition because of it', async () => {
  for (const leftover of ['primary-copy', 'child-9', 'spouse']) {
    // Unclear answers in the main file + a listed file that would prove August (by labels, or by its record): April, as the live code answered.
    assert.equal((await served({ primary: file('', [NEUTRAL]), [leftover]: file('', [AUG_ONLY]) }, set1)).primary, APR1, `${leftover}: August labels`);
    assert.equal((await served({ primary: file('', [NEUTRAL]), [leftover]: file(AUG1, [AUG_ONLY]) }, set1)).primary, APR1, `${leftover}: August record`);
    assert.equal((await served({ primary: file('', [NEUTRAL]), [leftover]: file(AUG2, [AUG_ONLY]) }, set2)).primary, APR2, `${leftover}: form 2`);
    // On its own such a file is no evidence at all (the live code never read it).
    assert.equal((await served({ [leftover]: file(AUG1, [AUG_ONLY], { setAside: [{ ...NEUTRAL, fromFormFile: APR1 }] }) }, set1)).primary, AUG1, `${leftover}: a proving file is simply not counted`);
    // The April direction stays (2c): a well-formed member file that records April holds the case on April.
    assert.equal((await served({ primary: file(AUG1, [AUG_ONLY]), [leftover]: file(APR1, [NEUTRAL]) }, set1)).primary, APR1, `${leftover}: April record`);
  }
  // Named by the members list, the same member file IS proof — exactly as in the live code.
  assert.equal((await served({ primary: file('', [NEUTRAL]), members: list('primary', 'spouse'), spouse: file('', [AUG_ONLY]) }, set1)).primary, AUG1);
});

// ─── The pre-fill rule after the FIRST save (rules forms only) ──────────────

const NEWER_ANSWER = { section: 'Main Applicant', label: 'PIN number', key: 'ma-pin', value: '0000' };   // a box only the newer edition has

test('pre-fill rule: a family member\'s pre-fill file (older name) does NOT move the case back once the client has typed on the newer page — members list present and absent', async () => {
  for (const withList of [true, false]) {
    await withTwoEditions(async () => {
      const caseRef = freshRef();
      const spouseBefore = file(OLD19, [PREFILL]);
      const s = storage({ [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]), [qFile(caseRef, 'spouse')]: spouseBefore,
        ...(withList ? { [membersFile(caseRef)]: list('primary', 'spouse') } : {}) });
      try {
        const lines = await quiet(async () => {
          assert.equal((await resolve(caseRef, set19())).primary, NEW19, 'nothing typed → newer');
          await saveFrom(caseRef, 'primary', NEW19, NEW19, [NEWER_ANSWER]);                       // the first save writes ONE file
          assert.equal(s.store[qFile(caseRef, 'spouse')], spouseBefore, 'the member\'s pre-fill file still records the older name');
          assert.equal((await resolve(caseRef, set19())).primary, NEW19, 'the client typed on the newer page → the case stays there');
          // The page that would have been served by mistake: an older-edition save is refused, the answer keeps its box.
          await assert.rejects(saveFrom(caseRef, 'primary', OLD19, NEW19, [NEUTRAL]), isStale);
          await assert.rejects(saveFrom(caseRef, 'spouse', OLD19, NEW19, [NEUTRAL]), isStale, 'and into the member\'s slot too');
        });
        const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(saved.formFile, NEW19);
        assert.equal(saved.fields[0].value, '0000');
        assert.equal(saved.setAside, undefined);
        assert.ok(lines.some((l) => l.includes(caseRef) && l.includes('does not move the case back')), 'one plain log line says why');
      } finally { s.restore(); }
    });
  }
});

test('pre-fill rule: the first answers typed in a MEMBER\'s section — the main applicant\'s pre-fill file does not move the case back', async () => {
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [membersFile(caseRef)]: list('primary', 'spouse'), [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]), [qFile(caseRef, 'spouse')]: file(OLD19, [PREFILL]) });
    try {
      await quiet(async () => {
        assert.equal((await resolve(caseRef, set19())).primary, NEW19);
        await saveFrom(caseRef, 'spouse', NEW19, NEW19, [NEWER_ANSWER]);
        assert.equal((await resolve(caseRef, set19())).primary, NEW19);
      });
    } finally { s.restore(); }
  });
});

test('pre-fill rule: ANY hard sign of the older edition still wins — and any doubt about a file a page reads keeps the older edition', async () => {
  const proof = file(NEW19, [NEWER_ANSWER]);
  const soft  = file(OLD19, [PREFILL]);
  const members = list('primary', 'spouse', 'child-1');
  const older = [
    ['a client answer under the older name in another file',      { primary: proof, members, spouse: soft, 'child-1': file(OLD19, [ANSWER]) }],
    ['the pre-fill file ALSO holds a client answer',               { primary: proof, members, spouse: file(OLD19, [PREFILL, ANSWER]) }],
    ['something kept aside in the pre-fill file',                  { primary: proof, members, spouse: file(OLD19, [PREFILL], { setAside: [{ ...ANSWER, fromFormFile: OLD19 }] }) }],
    ['something kept aside (any origin) in a file that is not proof', { primary: proof, members, spouse: soft, 'child-1': file('', [], { setAside: [{ ...ANSWER, fromFormFile: F6 }] }) }],
    ['a file that cannot be read as JSON',                         { primary: proof, members, spouse: soft, 'child-1': '{ not json' }],
    ['a members list that cannot be read as a list',               { primary: proof, members: '{ not json', additional: soft }],
    // (until the review of 2026-11-30 two more rows stood here, beside PROOF of the newer edition: 'an answer file the
    //  members list does not name' and 'a copy with a name the app never writes'. No page reads or writes such a file, and
    //  holding the case on the older edition hid the client's newer-edition answers — see the controls below. WITHOUT
    //  proof both still keep the older edition:)
    ['no proof: an answer file the members list does not name',   { primary: soft, members: list('primary', 'spouse'), spouse: soft, 'child-7': file(NEW19, [PREFILL]) }],
    ['no proof: a copy with a name the app never writes',         { primary: soft, members, spouse: soft, 'primary - Copy': file(NEW19, [PREFILL]) }],
    ['unrecorded answers that prove nothing, and no proof',        { primary: file('', [NEUTRAL]), members, spouse: soft }],
    // ('answers on ANOTHER form and no proof' was in this list until stage 3 — now the newer edition, see the controls below.)
    ['no members list: the proving file is found only by listing', { primary: soft, spouse: proof }],
  ];
  await withTwoEditions(async () => {
    for (const [name, files] of older) {
      await quiet(async () => { assert.equal((await served(files, set19)).primary, OLD19, name); });
    }
    // Controls: the same shapes without the doubt are the newer edition — also when the questionnaire was SUBMITTED from the newer page.
    await quiet(async () => {
      assert.equal((await served({ primary: proof, members, spouse: soft, 'child-1': soft }, set19)).primary, NEW19);
      assert.equal((await served({ primary: proof, members: list('primary', { key: 'spouse', submittedAt: '2026-11-20T00:00:00Z' }), spouse: soft }, set19)).primary, NEW19, 'submitted, and the answers prove the newer edition');
      assert.equal((await served({ primary: file(NEW19, [NEWER_ANSWER], { setAside: [{ ...ANSWER, fromFormFile: F6 }] }), members, spouse: soft }, set19)).primary, NEW19, 'kept-aside in the file that itself proves the newer edition');
      // Stage 3 (owner's rule, a moved case): answers typed on ANOTHER form are not answers on this form — with only a pre-fill record for the older edition the case gets the newer one.
      assert.equal((await served({ primary: file(OLD20, [ANSWER]), members, spouse: soft }, set19)).primary, NEW19, 'answers on ANOTHER form and no proof');
      // Review 2026-11-30: beside PROOF of the newer edition, a file in the folder that no page reads does not move the case back.
      assert.equal((await served({ primary: proof, members: list('primary', 'spouse'), spouse: soft, 'child-7': file(NEW19, [PREFILL]) }, set19)).primary, NEW19, 'proof + an answer file the members list does not name');
      assert.equal((await served({ primary: proof, members: list('primary', 'spouse'), spouse: soft, 'child-7': file(OLD19, [PREFILL]) }, set19)).primary, NEW19, 'proof + a removed member\'s pre-fill file under the older name');
      assert.equal((await served({ primary: proof, members, spouse: soft, 'primary - Copy': file(NEW19, [PREFILL]) }, set19)).primary, NEW19, 'proof + a copy with a name the app never writes');
    });
  });
});

test('pre-fill rule: a failed read THROWS when only a pre-fill record speaks for the older edition — also beside proof; a hard older sign still answers', async () => {
  const transient = (err) => err.transient === true && /temporarily unavailable/.test(err.message);
  await withTwoEditions(async () => {
    for (const failing of ['primary', 'spouse', 'child-1']) {
      const caseRef = freshRef();
      const s = storage({ [membersFile(caseRef)]: list('primary', 'spouse', 'child-1'), [qFile(caseRef, 'primary')]: file(NEW19, [NEWER_ANSWER]),
        [qFile(caseRef, 'spouse')]: file(OLD19, [PREFILL]), [qFile(caseRef, 'child-1')]: file(OLD19, [PREFILL]) }, { failRead: (n) => n === qFile(caseRef, failing) });
      try { await quiet(() => assert.rejects(resolve(caseRef, set19()), transient, `unread: ${failing}`)); } finally { s.restore(); }
    }
    // The folder listing fails when the rule is about to apply: thrown, not guessed.
    const c2 = freshRef();
    const s2 = storage({ [membersFile(c2)]: list('primary', 'spouse'), [qFile(c2, 'primary')]: file(NEW19, [NEWER_ANSWER]), [qFile(c2, 'spouse')]: file(OLD19, [PREFILL]) }, { failList: true });
    try { await quiet(() => assert.rejects(resolve(c2, set19()), transient)); } finally { s2.restore(); }
    // A client answer under the older name in a readable file settles it whatever else failed.
    const c3 = freshRef();
    const s3 = storage({ [membersFile(c3)]: list('primary', 'spouse'), [qFile(c3, 'primary')]: file(OLD19, [ANSWER]), [qFile(c3, 'spouse')]: file(OLD19, [PREFILL]) }, { failRead: (n) => n === qFile(c3, 'spouse') });
    try { await quiet(async () => { assert.equal((await resolve(c3, set19())).primary, OLD19); }); } finally { s3.restore(); }
  });
});

test('pre-fill rule: forms 1 and 2 are untouched — a pre-fill file that records April still holds the case on April beside August answers', async () => {
  const members = list('primary', 'spouse');
  const shapes = [
    [{ primary: file(AUG1, [AUG_ONLY]), members, spouse: file(APR1, [PREFILL]) }, set1, APR1],
    [{ primary: file(AUG2, [AUG_ONLY]), members, spouse: file(APR2, [PREFILL]) }, set2, APR2],
    [{ primary: file(AUG1, [AUG_ONLY]), members, spouse: file(APR1, []) }, set1, APR1],
    [{ primary: file(APR1, [PREFILL]) }, set1, APR1],
  ];
  for (const tables of [null, twoEditionTables(), twoEditionTables({ rulesForms: [] })]) {
    for (const [files, set, want] of shapes) {
      const run = async () => { assert.equal((await served(files, set)).primary, want); };
      if (tables) await withTables(tables, run); else await run();
    }
  }
});

// ─── 2d — the stale page and the OTHER files of the case ────────────────────

test('2d: a stale page saving into ANOTHER slot is refused when any file of the case holds answers typed on the served edition — nothing written, the case does not move', async () => {
  // Forms 1/2 today, both directions; the slot's own file absent, empty, or pre-fill only.
  for (const [page, servedNow] of [[APR1, AUG1], [AUG1, APR1], [APR2, AUG2]]) {
    for (const own of [null, file(servedNow, []), file(servedNow, [PREFILL]), file(page, [PREFILL])]) {
      const caseRef = freshRef();
      const initial = { [membersFile(caseRef)]: list('primary', 'spouse'), [qFile(caseRef, 'primary')]: file(servedNow, [ANSWER]) };
      if (own) initial[qFile(caseRef, 'spouse')] = own;
      const s = storage(initial);
      try {
        await quiet(() => assert.rejects(saveFrom(caseRef, 'spouse', page, servedNow), isStale));
        assert.deepEqual(s.writes(), [], 'no folder call, no upload');
        assert.equal(s.store[qFile(caseRef, 'spouse')], own || undefined);
      } finally { s.restore(); }
    }
  }
  // The Workforce Priority forms once they have two editions: device A typed on the newer page, device B still shows the older one.
  await withTwoEditions(async () => {
    const caseRef = freshRef();
    const s = storage({ [membersFile(caseRef)]: list('primary', 'spouse'), [qFile(caseRef, 'primary')]: file(OLD19, [PREFILL]) });
    try {
      await quiet(async () => {
        assert.equal((await resolve(caseRef, set19())).primary, NEW19);
        await saveFrom(caseRef, 'primary', NEW19, NEW19, [NEWER_ANSWER]);
        const now = await resolve(caseRef, set19());
        await assert.rejects(saveFrom(caseRef, 'spouse', svc.validSaveFormFile(now, 'spouse', OLD19), svc.formFileForKey(now, 'spouse')), isStale);
        assert.equal(s.store[qFile(caseRef, 'spouse')], undefined, 'nothing written');
        assert.equal((await resolve(caseRef, set19())).primary, NEW19, 'the case stays on the newer edition');
      });
      assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).fields[0].value, '0000');
    } finally { s.restore(); }
  });
});

test('2d: with no members list file the other files are found in the folder — and the check never accepts on a failed read', async () => {
  const transient = (err) => err.transient === true && err.staleEdition !== true && /temporarily unavailable/.test(err.message);
  // Found by the folder listing.
  const a = freshRef();
  const sa = storage({ [qFile(a, 'child-1')]: file(AUG1, [ANSWER]) });
  try { await quiet(() => assert.rejects(saveFrom(a, 'primary', APR1, AUG1), isStale)); assert.deepEqual(sa.writes(), []); } finally { sa.restore(); }
  // The listing fails / another file's read fails / the members list read fails → "temporarily unavailable", nothing written.
  const b = freshRef();
  const sb = storage({ [qFile(b, 'child-1')]: file(AUG1, [ANSWER]) }, { failList: true });
  try { await quiet(() => assert.rejects(saveFrom(b, 'primary', APR1, AUG1), transient)); assert.deepEqual(sb.writes(), []); } finally { sb.restore(); }
  for (const failing of ['spouse', 'members']) {
    const c = freshRef();
    const sc = storage({ [membersFile(c)]: list('primary', 'spouse'), [qFile(c, 'spouse')]: file(AUG1, [ANSWER]) },
      { failRead: (n) => n === (failing === 'members' ? membersFile(c) : qFile(c, failing)) });
    try { await quiet(() => assert.rejects(saveFrom(c, 'primary', APR1, AUG1), transient, failing)); assert.deepEqual(sc.writes(), []); } finally { sc.restore(); }
  }
});

test('2d: still saved when NO file of the case holds answers typed on the served edition — and a page of the served edition costs no extra read', async () => {
  // The other file: absent, pre-fill only, recorded under the PAGE's edition, unrecorded, another form's.
  for (const other of [null, file(AUG1, [PREFILL]), file(APR1, [ANSWER]), file('', [ANSWER]), file(F6, [ANSWER])]) {
    const caseRef = freshRef();
    const initial = { [membersFile(caseRef)]: list('primary', 'spouse') };
    if (other) initial[qFile(caseRef, 'primary')] = other;
    const s = storage(initial);
    try {
      await quiet(() => saveFrom(caseRef, 'spouse', APR1, AUG1));
      assert.equal(JSON.parse(s.store[qFile(caseRef, 'spouse')]).formFile, APR1);
    } finally { s.restore(); }
  }
  // The page shows the served edition: only the file being replaced is read — exactly as before.
  const caseRef = freshRef();
  const s = storage({ [membersFile(caseRef)]: list('primary', 'spouse'), [qFile(caseRef, 'primary')]: file(APR1, [ANSWER]) });
  try {
    await quiet(() => saveFrom(caseRef, 'spouse', AUG1, AUG1));
    assert.deepEqual(s.reads().filter((l) => !l.includes(qFile(caseRef, 'spouse')) && !l.includes(`-spouse.csv`)), [], 'no other file, no members list, no listing');
  } finally { s.restore(); }
});

test('2d: a refused family Submit writes NO file at all — the member whose own file holds no answers is not saved either, in any order', async () => {
  for (const order of [['primary', 'child-1'], ['child-1', 'primary']]) {
    const caseRef = freshRef();
    const initial = { [membersFile(caseRef)]: list('primary', 'child-1'), [qFile(caseRef, 'primary')]: file(AUG1, [AUG_ONLY]), [qFile(caseRef, 'child-1')]: file(AUG1, [PREFILL]) };
    const s = storage(initial);
    const called = [];
    const restores = [
      stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', caseType: 'PGWP', caseSubType: '', formFiles: { primary: AUG1, additional: null } })),
      stub(svc, 'markAllSubmitted', async () => { called.push('markAllSubmitted'); }),
      stub(svc, 'syncProgressToMonday', () => { called.push('sync'); }),
    ];
    try {
      await quiet(async () => {
        const all = fakeRes();
        await routeHandler('post', '/:caseRef/submit-all')({ params: { caseRef }, body: { token: 'x', formFile: APR1,
          members: order.map((formKey) => ({ formKey, fields: PAGE_FIELDS, completionPct: 100, filled: 1, total: 1 })) } }, all);
        assert.equal(all.statusCode, 409);
        assert.deepEqual(all.body, { error: STALE_WORDS, reload: true });
        assert.deepEqual(s.writes(), [], 'nothing was written');
        for (const [name, text] of Object.entries(initial)) assert.equal(s.store[name], text, name);
        assert.deepEqual(called, []);
        assert.equal((await resolve(caseRef, set1())).primary, AUG1, 'the reload the answer asks for serves the edition the case is on');
      });
    } finally { restores.forEach((r) => r()); s.restore(); }
  }
  // A storage failure while deciding is "try again" (503) — nothing written, nothing submitted.
  const caseRef = freshRef();
  const s = storage({ [membersFile(caseRef)]: list('primary', 'child-1'), [qFile(caseRef, 'primary')]: file(AUG1, [AUG_ONLY]) }, { failRead: (n) => n === qFile(caseRef, 'child-1') });
  const restores = [
    stub(svc, 'validateAccess', async () => ({ clientName: 'T', itemId: '1', caseType: 'PGWP', caseSubType: '', formFiles: { primary: AUG1, additional: null } })),
    stub(svc, 'markAllSubmitted', async () => { throw new Error('must not be reached'); }),
  ];
  try {
    const all = fakeRes();
    await quiet(() => routeHandler('post', '/:caseRef/submit-all')({ params: { caseRef }, body: { token: 'x', formFile: APR1,
      members: [{ formKey: 'child-1', fields: PAGE_FIELDS, completionPct: 100, filled: 1, total: 1 }] } }, all));
    assert.equal(all.statusCode, 503);
    assert.deepEqual(s.writes(), []);
  } finally { restores.forEach((r) => r()); s.restore(); }
});

test('2d: the submit-all route asks the stale-page question for every member BEFORE its first save, and stops at a refusal', () => {
  const r = fs.readFileSync(require.resolve('../src/routes/htmlQuestionnaireForm'), 'utf8');
  const all = r.slice(r.indexOf("router.post('/:caseRef/submit-all'"), r.indexOf("router.get('/:caseRef/members'"));
  assert.ok(all.indexOf('await svc.assertSaveNotStale(') > 0 && all.indexOf('await svc.assertSaveNotStale(') < all.indexOf('await svc.saveFormData('));
  assert.match(all, /if \(saveErr && saveErr\.staleEdition\) \{ saveStale = true; break; \}/);
});

// ─── The reloaded page after a refused save ─────────────────────────────────

// The engine's own backupToLocal + prefillMemberSection + loadAndPrefill, with a made-up page of boxes around them.
function restoreHarness({ formFile, boxes, serverFields, local = {}, multiKey = null, serverStatus = 200 }) {
  const engine = clientScript();
  const cut = (from, to) => { const a = engine.indexOf(from); const b = engine.indexOf(to, a); assert.ok(a >= 0 && b > a, `engine part "${from.trim().slice(0, 40)}"`); return engine.slice(a, b); };
  const backupPart  = cut('  function backupToLocal() {', '  /* Read back from localStorage.');
  const restorePart = cut('  async function prefillMemberSection(memberKey, sectionEl) {', '  /* ── Multi-member DOM setup ── */');
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, Event: function () {}, encodeURIComponent, JSON, Math, Array, Date, String,
    document: { querySelectorAll: () => (multiKey ? [{ getAttribute: () => multiKey }] : []), querySelector: () => null },
    localStorage: { setItem: (k, v) => { local[k] = String(v); }, getItem: (k) => (k in local ? local[k] : null), removeItem: (k) => { delete local[k]; } },
    fetch: async () => ({ ok: serverStatus === 200, status: serverStatus, json: async () => ({ fields: JSON.parse(JSON.stringify(serverFields)) }) }),
    __boxes: () => boxes,
  };
  const prelude = `
    var CASE_REF = '2026-ER-PAGE', TOKEN = 'tok', FORM_KEY = 'primary', FORM_KEY_SUFFIX = '', FORM_FILE = ${JSON.stringify(formFile)};
    var IS_MULTI = ${multiKey ? 'true' : 'false'}, _LS_KEY = 'tdot_form_' + CASE_REF + '_' + FORM_KEY;
    var _hydrating = false, _serverLoadSettled = false, _serverLoadFailed = false, _localNewerThanServer = false, _prefillSeen = false, _isDirty = false;
    function markDirty() { if (_hydrating) return; _isDirty = true; }
    function stripLegacyStatutoryPairs(a) { return a; }
    async function expandTableRows() {}
    function invalidateCache() {}
    function showServerLoadFailedBanner() {}
    function showPrefillBanner() {}
    function updateProgressUI() {}
    function collectFields() { return __boxes(); }
    function getMemberKeyForEl() { return ${JSON.stringify(multiKey || 'primary')}; }
    function setFieldValue(f, v) { f.value = v; }
    function getActiveMemberKeys() { return [${JSON.stringify(multiKey || 'primary')}]; }
    function getSerializableFields() { return __boxes().map(function (b) { return { section: b.section, label: b.label, key: b.key, value: b.value }; }); }
    function getSerializableFieldsForMember() { return getSerializableFields(); }
  `;
  vm.createContext(sandbox);
  vm.runInContext(prelude + svc.STALE_EDITION_JS + svc.RESTORE_MATCH_JS + backupPart + restorePart
    + '\n;this.__api = { load: loadAndPrefill, backup: backupToLocal, payload: getSerializableFields, dirty: function () { return _isDirty; } };', sandbox);
  return { local, api: sandbox.__api };
}
const box = (key, label, value = '') => ({ key, label, section: 'S', value, el: { dispatchEvent() {} } });
const saved = (key, label, value) => ({ section: 'S', label, key, value });
const augustBoxes = () => [box('g', 'Given Name'), box('f', 'Family Name'), box('noc', 'NOC Code (if known)')];
const serverCopy  = () => [saved('noc', 'NOC Code (if known)', '21231'), saved('g', 'Given Name', 'A'), saved('f', 'Family Name', '')];
// What a refused April page left on the device: MORE filled boxes than the server copy holds.
const aprilFields = () => [saved('g', 'Given Name', 'A-stale'), saved('f', 'Family Name', 'B'), saved('city', 'City', 'X'), saved('z', 'Another April Box', 'Y')];

test('reload after a refused save: the other edition\'s fuller backup does NOT replace the server copy — server answers keep their boxes, the backup only fills empty ones', async () => {
  const boxes = augustBoxes();
  const h = restoreHarness({ formFile: AUG1, boxes, serverFields: serverCopy(),
    local: { 'tdot_form_2026-ER-PAGE_primary': JSON.stringify({ ts: Date.now(), formFile: APR1, fields: aprilFields() }) } });
  await h.api.load();
  const byKey = Object.fromEntries(h.api.payload().map((f) => [f.key, f.value]));
  assert.equal(byKey.noc, '21231', 'the answer typed on the served edition is in its box');
  assert.equal(byKey.g, 'A', 'a box both hold keeps the SERVER answer');
  assert.equal(byKey.f, 'B', 'a box the server copy has empty is filled from the device');
  assert.equal(h.api.dirty(), true, 'the recovered answer is saved on the next autosave');

  // …and that autosave, through the real save: nothing typed on the served edition is lost or kept aside.
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, serverCopy()) });
  try {
    await quiet(() => saveFrom(caseRef, 'primary', AUG1, AUG1, h.api.payload()));
    const after = JSON.parse(s.store[qFile(caseRef, 'primary')]);
    assert.equal(after.fields.find((f) => f.key === 'noc').value, '21231');
    assert.equal(after.setAside, undefined);
  } finally { s.restore(); }
});

test('reload after a refused save: nothing recovered → the page is NOT marked changed; a server copy with no answers is still not replaced', async () => {
  const boxes = augustBoxes();
  const h = restoreHarness({ formFile: AUG1, boxes, serverFields: [saved('noc', 'NOC Code (if known)', '21231'), saved('g', 'Given Name', 'A'), saved('f', 'Family Name', 'Server')],
    local: { 'tdot_form_2026-ER-PAGE_primary': JSON.stringify({ ts: Date.now(), formFile: APR1, fields: aprilFields() }) } });
  await h.api.load();
  assert.deepEqual(h.api.payload().map((f) => f.value), ['A', 'Server', '21231']);
  assert.equal(h.api.dirty(), false);

  // A box id both editions use for DIFFERENT questions is not filled across (same id, other label).
  const boxes2 = [box('x1', 'NOC Code (if known)'), box('g', 'Given Name')];
  const h2 = restoreHarness({ formFile: AUG1, boxes: boxes2, serverFields: [saved('x1', 'NOC Code (if known)', ''), saved('g', 'Given Name', '')],
    local: { 'tdot_form_2026-ER-PAGE_primary': JSON.stringify({ ts: Date.now(), formFile: APR1, fields: [saved('x1', 'City', 'X'), saved('g', 'Given Name', 'A')] }) } });
  await h2.api.load();
  assert.deepEqual(h2.api.payload().map((f) => f.value), ['', 'A'], 'the City text does not land in the NOC box');
});

test('reload: a backup of the SAME edition with more answers still wins, exactly as before — and every backup now says which form it was typed on', async () => {
  const boxes = augustBoxes();
  const sameEdition = [saved('g', 'Given Name', 'Local'), saved('f', 'Family Name', 'B'), saved('noc', 'NOC Code (if known)', '99999'), saved('q', 'Gone', 'x')];
  const h = restoreHarness({ formFile: AUG1, boxes, serverFields: serverCopy(),
    local: { 'tdot_form_2026-ER-PAGE_primary': JSON.stringify({ ts: 1, formFile: AUG1, fields: sameEdition }) } });
  await h.api.load();
  assert.deepEqual(h.api.payload().map((f) => f.value), ['Local', 'B', '99999'], 'the device copy wins on count');
  assert.equal(h.api.dirty(), true);
  h.api.backup();
  const written = JSON.parse(h.local['tdot_form_2026-ER-PAGE_primary']);
  assert.equal(written.formFile, AUG1);
  assert.equal(written.fields.length, 3);

  // A backup with NO form name and no kept copy beside it (written before this went live, never refused): as before.
  const old = restoreHarness({ formFile: AUG1, boxes: augustBoxes(), serverFields: serverCopy(),
    local: { 'tdot_form_2026-ER-PAGE_primary': JSON.stringify({ ts: 1, fields: sameEdition }) } });
  await old.api.load();
  assert.deepEqual(old.api.payload().map((f) => f.value), ['Local', 'B', '99999']);
});

test('reload: a backup with no form name is the other edition\'s when the copy kept at the refusal names another form — family pages the same', async () => {
  for (const multiKey of [null, 'spouse']) {
    const k = multiKey || 'primary';
    const boxes = augustBoxes();
    const h = restoreHarness({ formFile: AUG1, boxes, serverFields: serverCopy(), multiKey, local: {
      [`tdot_form_2026-ER-PAGE_${k}`]: JSON.stringify({ ts: Date.now(), fields: aprilFields() }),
      [`tdot_form_kept_2026-ER-PAGE_${k}`]: JSON.stringify({ ts: Date.now(), formFile: APR1, fields: aprilFields() }) } });
    await h.api.load();
    assert.deepEqual(h.api.payload().map((f) => f.value), ['A', 'B', '21231'], k);
    // The served page's own backup (same form name) is an ordinary backup again, whatever the kept copy says.
    h.api.backup();
    assert.equal(JSON.parse(h.local[`tdot_form_2026-ER-PAGE_${k}`]).formFile, AUG1);
    assert.ok(h.local[`tdot_form_kept_2026-ER-PAGE_${k}`], 'the kept copy is still on the device');
  }
});

test('the kept copy does not stay on the device for good: removed after a successful Submit, and when older than 30 days; an ordinary save writes none', async () => {
  // After Submit — single form and family page.
  for (const multi of [false, true]) {
    const { page, local, api } = pageHarness({ multi });
    for (const k of ['primary', 'spouse']) local[`tdot_form_kept_2026-ER-PAGE_${k}`] = JSON.stringify({ ts: Date.now(), formFile: 'another-edition.html', fields: [{ key: 'k', value: 'v' }] });
    await api.doSubmit();
    assert.ok(page.replaced, 'submitted');
    assert.equal(local['tdot_form_kept_2026-ER-PAGE_primary'], undefined, `removed (${multi ? 'family' : 'single'})`);
    if (multi) assert.equal(local['tdot_form_kept_2026-ER-PAGE_spouse'], undefined);
    assert.equal(local['tdot_form_2026-ER-PAGE_primary'], undefined, 'the ordinary backup too, as before');
  }
  // A refused Submit keeps it (the existing 2d test), and an ordinary save writes none (the existing 2d test).
  // Older than 30 days: removed when the page opens, and no longer a sign of anything.
  const day = 24 * 60 * 60 * 1000;
  for (const [age, kept] of [[31 * day, false], [29 * day, true]]) {
    const h = restoreHarness({ formFile: AUG1, boxes: augustBoxes(), serverFields: serverCopy(),
      local: { 'tdot_form_kept_2026-ER-PAGE_primary': JSON.stringify({ ts: Date.now() - age, formFile: APR1, fields: aprilFields() }) } });
    await h.api.load();
    assert.equal('tdot_form_kept_2026-ER-PAGE_primary' in h.local, kept, `${age / day} days`);
  }
  const js = svc.STALE_EDITION_JS;
  assert.ok(!js.includes('`') && !js.includes('${') && !js.includes('\\'), 'the page functions hold no backtick, no ${ and no backslash');
});

// ─── The era audit shows the files the resolver reads ───────────────────────

test('era audit: with no members list file the member file that explains the served edition is in the list — marked as not named by the list', async () => {
  const caseRef = freshRef();
  const s = storage({ [qFile(caseRef, 'primary')]: file(AUG1, [AUG_ONLY]), [qFile(caseRef, 'spouse')]: file(APR1, [PREFILL]),
    [qFile(caseRef, 'primary - Copy')]: file(APR1, [NEUTRAL]), [`questionnaire-${caseRef}-primary-flags.json`]: '{}' });
  try {
    assert.equal((await resolve(caseRef, set1())).primary, APR1, 'the member file holds the case on April');
    const got = await svc.eraAuditSlotKeys({ clientName: 'T', caseRef, forms: set1(), memberKeys: [], membersListExists: false });
    assert.deepEqual(got.slotKeys, ['primary', 'primary-additional', 'additional', 'spouse']);
    assert.deepEqual(got.notInMembersList, ['spouse']);
    assert.deepEqual(got.oddFiles, [qFile(caseRef, 'primary - Copy')], 'a copy is named, never read');
    assert.equal(got.listError, null);
    assert.deepEqual(s.writes(), [], 'read-only');
  } finally { s.restore(); }
  // A listing that fails is SAID, not hidden behind a shorter list.
  const c2 = freshRef();
  const s2 = storage({}, { failList: true });
  try {
    const got = await svc.eraAuditSlotKeys({ clientName: 'T', caseRef: c2, forms: set1(), memberKeys: [], membersListExists: false });
    assert.deepEqual(got.slotKeys, ['primary', 'primary-additional', 'additional']);
    assert.match(got.listError, /temporarily unavailable/);
  } finally { s2.restore(); }
  // With a members list: forms 1/2 are not listed (the resolver does not list either); a rules form always is.
  const c3 = freshRef();
  const s3 = storage({ [qFile(c3, 'child-7')]: file(NEW19, [PREFILL]) });
  try {
    const f12 = await svc.eraAuditSlotKeys({ clientName: 'T', caseRef: c3, forms: set1(), memberKeys: ['spouse'], membersListExists: true });
    assert.deepEqual(f12.slotKeys, ['primary', 'primary-additional', 'additional', 'spouse', 'spouse-additional']);
    assert.equal(s3.log.length, 0);
    await withTwoEditions(async () => {
      const rules = await svc.eraAuditSlotKeys({ clientName: 'T', caseRef: c3, forms: set19(), memberKeys: ['spouse'], membersListExists: true });
      assert.deepEqual(rules.notInMembersList, ['child-7'], 'the file that keeps a pre-fill-only case on the older edition is shown');
    });
  } finally { s3.restore(); }
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const audit = server.slice(server.indexOf("app.get('/admin/questionnaire/:caseRef/era-audit'"));
  assert.ok(audit.indexOf('await svc.eraAuditSlotKeys(') > 0 && audit.indexOf('await svc.eraAuditSlotKeys(') < audit.indexOf('for (const formKey of slotKeys)'), 'the endpoint gathers its slots through it');
});
