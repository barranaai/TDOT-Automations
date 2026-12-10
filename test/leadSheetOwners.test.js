'use strict';

// The sheet owner line (Round 2 Part B, PB4-Q4 = A, 2026-12-09): the LEAD_SHEET_OWNERS format. Display only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const O = require('../src/services/leadSheetOwners');

function withEnv(vars, fn) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
}

test('the sheets that take an owner; Today, Needs triage, All and Closed never do', () => {
  assert.deepEqual(O.SHEET_OWNER_KEYS, ['urgent-ready', 'standard-ready', 'urgent-unclear', 'getting-info', 'future', 'no-fit']);
  assert.deepEqual(O.parse('today=Ann; triage=Bo; all=Cy; closed=Di; =Ed'), { owners: {}, ignored: ['today', 'triage', 'all', 'closed'] });
});

test("Faran's starting names; entries split on ; new line or |; key and names on the first = or :", () => {
  assert.deepEqual(O.parse('urgent-ready=Melanie; standard-ready=Melanie; no-fit=Prajawal'),
    { owners: { 'urgent-ready': ['Melanie'], 'standard-ready': ['Melanie'], 'no-fit': ['Prajawal'] }, ignored: [] });
  assert.deepEqual(O.parse('no-fit: Prajawal\nurgent-ready = Melanie | future=Arpit;;'),
    { owners: { 'urgent-ready': ['Melanie'], future: ['Arpit'], 'no-fit': ['Prajawal'] }, ignored: [] });
  assert.deepEqual(O.parse('urgent-unclear=Shafoli: Kapur').owners, { 'urgent-unclear': ['Shafoli Kapur'] }, 'only the first = / : splits');
});

test('keys are read loosely, with aliases; anything else is not understood', () => {
  const one = (k) => Object.keys(O.parse(`${k}=Ann`).owners);
  assert.deepEqual(one('Urgent + Ready'), ['urgent-ready']);
  assert.deepEqual(one('STANDARD & READY'), ['standard-ready']);
  assert.deepEqual(one(' urgent__unclear '), ['urgent-unclear']);
  for (const k of ['getting-info', 'Getting information', 'info']) assert.deepEqual(one(k), ['getting-info'], k);
  for (const k of ['future', 'Future potential']) assert.deepEqual(one(k), ['future'], k);
  // 'No current service fit' is the name on the category card (the Leads list by category, 2026-12-10)
  for (const k of ['no-fit', 'No service fit', 'nofit', 'No-Fit', 'No current service fit', 'no-current-service-fit']) assert.deepEqual(one(k), ['no-fit'], k);
  assert.deepEqual(O.parse('xyz=Ann; Urgent=Bo; xyz=Cy').ignored, ['xyz', 'urgent']);
  assert.deepEqual(O.parse('<script>=Ann').ignored, ['script'], 'a not-understood key keeps only a–z, 0–9 and -');
});

test('names: split on , or /; only letters, spaces . apostrophes -; 40 characters; 5 names; duplicates dropped', () => {
  assert.deepEqual(O.parse('future=Prajawal, Arpit / Anna').owners.future, ['Prajawal', 'Arpit', 'Anna']);
  assert.deepEqual(O.parse('future=Zoë, José-María, D’Souza, O\'Neil, Ann B. Lee').owners.future, ['Zoë', 'José-María', 'D’Souza', 'O\'Neil', 'Ann B. Lee']);
  assert.deepEqual(O.parse('future=A, B, C, D, E, F, G').owners.future, ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(O.parse('future=Ann, ann, Ann ,Bo').owners.future, ['Ann', 'Bo']);
  assert.equal(O.parse(`future=${'x'.repeat(60)}`).owners.future[0], 'x'.repeat(40));
  assert.deepEqual(O.parse('future=  Mary    Ann  ').owners.future, ['Mary Ann']);
  const odd = O.parse('urgent-ready=<img src=x onerror=alert(1)>, Mel\\anie, `Bo`, ${Cy}, 123, ;no-fit=</script>Ann');
  assert.deepEqual(odd.owners, { 'urgent-ready': ['img srcx onerroralert', 'Melanie', 'Bo', 'Cy'], 'no-fit': ['scriptAnn'] });
  const j = JSON.stringify(odd);
  for (const bad of ['<', '>', '\\\\', '`', '${', '(', '=']) assert.ok(!JSON.stringify(odd.owners).includes(bad), bad);
  assert.ok(j.length > 0);
});

test('a later entry for the same sheet replaces the earlier one; a sheet with no usable name has no owner', () => {
  assert.deepEqual(O.parse('future=Ann; future=Bo').owners, { future: ['Bo'] });
  assert.deepEqual(O.parse('future=Ann; future=<>').owners, {});
  assert.deepEqual(O.parse('future=').owners, {});
  assert.deepEqual(O.parse('future').owners, {});
});

test('empty / unset → no owner anywhere; fromEnv reads the setting on every call', () => {
  for (const v of [undefined, null, '', '   ', ';;|\n']) assert.deepEqual(O.parse(v), { owners: {}, ignored: [] });
  withEnv({ LEAD_SHEET_OWNERS: null }, () => assert.deepEqual(O.fromEnv(), { owners: {}, ignored: [] }));
  withEnv({ LEAD_SHEET_OWNERS: 'no-fit=Prajawal' }, () => assert.deepEqual(O.fromEnv().owners, { 'no-fit': ['Prajawal'] }));
  withEnv({ LEAD_SHEET_OWNERS: 'urgent-ready=Melanie' }, () => assert.deepEqual(O.fromEnv().owners, { 'urgent-ready': ['Melanie'] }));
});

test('display only: no require; nothing else in src reads the setting yet', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/leadSheetOwners.js'), 'utf8');
  assert.doesNotMatch(src, /require\(/);
  const ruleSrc = fs.readFileSync(path.join(__dirname, '../src/services/leadPlanRules.js'), 'utf8');
  assert.doesNotMatch(ruleSrc, /leadSheetOwners|LEAD_SHEET_OWNERS/, 'suggestPerson never sees it');
});
