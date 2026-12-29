'use strict';
/**
 * More pins for the crafted-save fix of 2026-12-29 (see
 * test/craftedQuestionnaireSave.test.js) — parts of it that no test held in
 * place (review of the same day: each was taken out in turn and every test
 * still passed):
 *   - a finished page's drawn pieces are joined into one, which is what keeps
 *     a 1,000-page PDF of table rows inside a small server's memory;
 *   - the parts are put back in order one block at a time (120,000 blocks
 *     handed over in one call failed the build — inside a 2 MB request);
 *   - a build that FAILS is still a failure, never a PDF that says it was
 *     "cut short at page 1,000";
 *   - the member name in the PDF's own title field is the cut one;
 *   - in the plain list a too-large table prints as, a row's cells are in the
 *     table's column order.
 * Every name and number here is made up.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const PDFDocument = require('pdfkit');

const SVC_PATH = require.resolve('../src/services/questionnairePdfService');
const svc = require('../src/services/questionnairePdfService');

const BASE = { clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', completionPct: 50, submittedAt: '2026-01-02T03:04:05.000Z', submitted: false };
const pagesOf = (buf) => Number(/\/Type \/Pages[^]*?\/Count (\d+)/.exec(buf.toString('latin1'))[1]);

test('sixteen 8-column tables of 2,500 rows (1,000 pages) build inside 128 MB — a finished page\'s pieces are joined', () => {
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)});
    const fields = [];
    for (let t = 0; t < 16; t++) {
      for (let c = 0; c < 8; c++) fields.push({ section: 't' + t + ' \u203a Table', label: 'c' + c + ' - Row 1', value: '1' });
      for (let r = 2; r <= 2500; r++) fields.push({ section: 't' + t + ' \u203a Table', label: 'c0 - Row ' + r, value: '1' });
    }
    svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false, fields })
      .then((buf) => { process.stdout.write(String(buf.toString('latin1').match(/\\/Type \\/Pages[^]*?\\/Count (\\d+)/)[1])); process.exit(0); })
      .catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['--max-old-space-size=128', '-e', script], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), 'the build was stopped after 60 seconds');
  assert.equal(r.status, 0, /heap out of memory/.test(String(r.stderr)) ? 'the build ran out of memory under a 128 MB limit' : String(r.stderr).slice(-300));
  assert.equal(r.stdout.trim(), '1000');
});

test('130,000 answers, each in a different section from the one before, are laid out (120,000 failed the build)', () => {
  const fields = Array.from({ length: 130000 }, (_, i) => ({ section: i % 2 ? 'Made Up Section' : 'Other Section' }));
  const model = svc.buildLayoutModel(fields);
  assert.equal(model.length, 130000);
  assert.deepEqual(model[1], { type: 'fields', title: 'Made Up Section', rows: [{ label: '(Untitled field)', value: '', key: '' }] });
  // the same under part headings: one list per part, joined at the end
  const parts = svc.buildLayoutModel(Array.from({ length: 130000 }, (_, i) => ({ section: `Made Up Part \u203a ${i % 2 ? 'One' : 'Two'}` })));
  assert.equal(parts.length, 130001);
  assert.deepEqual(parts[0], { type: 'part', title: 'Made Up Part' });
});

test('a build that fails is still a failure — it is never finished as a PDF "cut short at page 1,000"', async () => {
  const said = [];
  const orig = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function (t, ...rest) { said.push(String(t)); return orig.call(this, t, ...rest); };
  try {
    // an answer that is not an answer at all, and one whose text cannot be read
    await assert.rejects(svc.buildPdfBuffer({ ...BASE, fields: [{ section: 'Part One \u203a Details', label: 'Full name', key: 'a1', value: 'Made Up Person' }, null] }), /Cannot read properties of null/);
    await assert.rejects(svc.buildPdfBuffer({ ...BASE, fields: [{ section: 'S', label: 'q', key: 'k', value: { toString: 1 } }] }), /Cannot convert object to primitive value/);
    // … and in the second form of a whole-case PDF, after the first was drawn
    await assert.rejects(svc.buildCasePdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', forms: [
      { formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false, fields: [{ section: 'S', label: 'q', key: 'k', value: 'v' }] },
      { formLabel: 'Made Up Form', memberLabel: 'Spouse', submitted: false, fields: [null] }] }), /Cannot read properties of null/);
  } finally { PDFDocument.prototype.text = orig; }
  assert.ok(!said.some((s) => /stops at page/.test(s)), 'no "stops at page" line was drawn');
});

test('the PDF\'s own title field carries the member name cut to 1,000 characters, on one line', async () => {
  const fields = [{ section: 'Part One \u203a Details', label: 'Full name', key: 'a1', value: 'Made Up Person' }];
  const ordinary = await svc.buildPdfBuffer({ ...BASE, memberLabel: 'Spouse', fields });
  const long = await svc.buildPdfBuffer({ ...BASE, memberLabel: 'N'.repeat(300000), fields });
  const lines = await svc.buildPdfBuffer({ ...BASE, memberLabel: `Made Up${'\n'.repeat(5000)}Partner`, fields });
  assert.match(ordinary.toString('latin1'), /\/Title \d+ 0 R/, 'the PDF has its title field');
  // the title field is not compressed: the whole name there would add 300,000 characters to the file
  assert.ok(long.length < ordinary.length + 20000, `${long.length} bytes against ${ordinary.length}`);
  assert.ok(lines.length < ordinary.length + 2000, `${lines.length} bytes against ${ordinary.length}`);
  assert.equal(pagesOf(long), pagesOf(ordinary));
});

test('in the plain list of a too-large table, each row\'s cells are in the table\'s column order whatever order they were saved in', () => {
  const fields = [];
  for (let c = 0; c < 150; c++) fields.push({ section: 'Wide \u203a Table', label: `Column ${c} \u2014 Row 1`, key: `r1c${c}`, value: `v${c}` });
  for (let r = 2; r <= 150; r++) fields.push({ section: 'Wide \u203a Table', label: `Column 0 \u2014 Row ${r}`, key: `r${r}c0`, value: 'x' });
  // row 200: saved as column 7, then 3, then 0
  for (const c of [7, 3, 0]) fields.push({ section: 'Wide \u203a Table', label: `Column ${c} \u2014 Row 200`, key: `r200c${c}`, value: `late ${c}` });
  const [block] = svc.buildLayoutModel(fields);
  assert.equal(block.type, 'fields');
  assert.deepEqual(block.rows.slice(-3).map((r) => r.label), ['Column 0 \u2014 Row 200', 'Column 3 \u2014 Row 200', 'Column 7 \u2014 Row 200']);
});
