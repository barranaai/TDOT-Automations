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
    assert.deepEqual(await svc.loadFormMeta({ clientName: 'T', caseRef, formKey: 'child-1' }), { fields: [], formFile: '', setAside: [] });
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
