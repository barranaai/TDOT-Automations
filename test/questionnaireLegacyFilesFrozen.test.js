'use strict';

// THE RULE (case 2026-CEC-EE-077): never edit a served form in place.
//
// A case that has answers saved keeps the form file it started on, and every
// save rewrites the whole answer file from the boxes on the page. Remove or
// rename one box inside a file that cases are already being served, and the
// next save of every such case moves that answer out of the form.
//
// So the files below are pinned byte for byte. Exactly these six:
//   - the older editions listed in LEGACY_FORM_FILES (the April 2025 files of
//     forms 1 and 2, the August 2026 files of forms 19 and 20), and
//   - the November 2026 files of forms 19 and 20 — the current editions,
//     pinned from the day they are first served.
// The August 2026 files of forms 1 and 2 (the current editions, served to
// every case that started after the refresh) fall under the same rule but are
// NOT pinned here — an in-place edit of those two is not caught by this test.
// To change a form: add a NEW
// dated file beside the old one, point the constant in
// config/questionnaireFormMap.js at it, and list the old name in
// LEGACY_FORM_FILES. Then add the old file here. Never "fix" a hash below to
// make this test pass.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const { FORMS_DIR, LEGACY_FORM_FILES, isKnownFormFile } = require('../config/questionnaireFormMap');

const RULE = 'Never edit a served form in place — add a new dated file beside it '
  + '(new file name, the old name added to LEGACY_FORM_FILES in config/questionnaireFormMap.js) '
  + 'and leave this file exactly as it is. Clients who already started keep this file; '
  + 'changing a box in it moves their saved answers out of the form (case 2026-CEC-EE-077). '
  + 'If the edit was a mistake, restore the file from git. Do NOT update the hash in this test.';

// file name → SHA-256 of its bytes as served.
const FROZEN = {
  // The two April 2025 files — the older editions of forms 1 and 2 (still served to cases that started on them).
  '1. Express Entry - PNP - PR Application -  Questionnaire - April 2025.html':
    '5cd2caab10d853579a2faf9983f240ea5ab1fa94047541b704b053edc22ee107',
  '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnair - April 2025.html':
    'a21268eaf4336f216aaa00a1f9ec650a5adf3adc5b0c840bbfe047e7f0616851',
  // The August 2026 files of forms 19 and 20 — the older editions: Workforce Priority
  // Stream cases with answers typed on them keep them.
  '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Aug 2026.html':
    '7fbbe7eb254cc4f6e1f651a451a2c96f9d908a6e8c5fb36c1e217fcc5b29714a',
  '20. EOI OINP- Existing Client - Questionnaire.html':
    'c027519aa5d8a5fd5ccda227d3f22e41254c07d65325db1913d3aafcf7f1b439',
  // The November 2026 files of forms 19 and 20 — the current editions (the firm's
  // documents of 2026-11-19). Pinned from their first day: the next change to either
  // form is again a NEW dated file.
  '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Nov 2026.html':
    '43a0a82a1167edbb01858f921741568ad19a8f867fa85d1d7f4d3dc85986577a',
  '20. EOI OINP- Existing Client - Questionnaire - Nov 2026.html':
    'c0a13799779c670dc2473b35ffddc9031e89936201c0329a0353efa5f61d1c5b',
};

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

for (const [name, expected] of Object.entries(FROZEN)) {
  test(`frozen form file is unchanged, byte for byte: ${name}`, () => {
    const full = path.join(FORMS_DIR, name);
    assert.ok(fs.existsSync(full), `"${name}" is gone from "Questionnair Documents/". ${RULE}`);
    const actual = sha256(fs.readFileSync(full));
    assert.equal(actual, expected, `"${name}" has been changed. ${RULE}`);
  });
}

test('every older edition listed in LEGACY_FORM_FILES is frozen here', () => {
  for (const legacy of Object.values(LEGACY_FORM_FILES)) {
    assert.ok(Object.prototype.hasOwnProperty.call(FROZEN, legacy),
      `"${legacy}" is an older edition that cases are still served, but it is not pinned in this test. `
      + 'Add its SHA-256 to FROZEN in the same commit that lists it in LEGACY_FORM_FILES. ' + RULE);
  }
});

test('every frozen file is a form this build knows (a frozen file must stay reachable)', () => {
  for (const name of Object.keys(FROZEN)) {
    assert.equal(isKnownFormFile(name), true,
      `"${name}" is frozen here but is no longer named in config/questionnaireFormMap.js — a case that recorded it could not be served. ${RULE}`);
  }
});

test('the rule is written above LEGACY_FORM_FILES in the form map', () => {
  const src = fs.readFileSync(require.resolve('../config/questionnaireFormMap'), 'utf8');
  const before = src.slice(0, src.indexOf('const LEGACY_FORM_FILES'));
  assert.match(before, /NEVER edit a served form in\s*\n?\/\/\s*place/i, 'the rule is stated in the comment');
  assert.match(before, /questionnaireLegacyFilesFrozen\.test\.js/, 'and the comment names this test');
});
