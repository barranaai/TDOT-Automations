'use strict';
/**
 * One crafted questionnaire save could take the whole app down (2026-12-29).
 *
 * The questionnaire PDF is built from whatever a save request sent (up to
 * 2 MB), in one go, with every page held in memory — and the same stored
 * answers are built again on submit, export and regenerate. A few saved values
 * made that build take all the memory or many seconds:
 *   - a label "… — Row 100000000" (every row up to that number was made);
 *   - a column title taller than a page (every row then took pages of its own);
 *   - a member name of 300,000 characters, or of line ends (it is printed on
 *     every page);
 *   - a field key of 400,000 characters (the table pattern tried it from
 *     every "-tbl-" in it);
 *   - 200,000 words in one table cell (too many for one Math.max() call);
 *   - a table of 1,000 column titles and 1,000 rows (a million boxes from
 *     2,000 saved cells), or simply 200,000 empty answers.
 *
 * The fix (src/services/questionnairePdfService.js) changes nothing a form
 * page can produce — the pins at the end of this file, and an old-against-new
 * comparison of 234 ordinary PDFs, byte for byte. What a crafted save prints
 * instead is said in each test's name.
 *
 * A build the old code could not finish runs in a child process with a kill
 * timer and a memory cap, so a failure here stops that child and nothing else.
 * Every name and number in this file is made up.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const PDFDocument = require('pdfkit');

const SVC_PATH   = require.resolve('../src/services/questionnairePdfService');
const CARRY_PATH = require.resolve('../src/services/questionnaireCarryOverService');
const CROSS_PATH = require.resolve('../src/services/questionnaireCrossFormPrefill');
const svc = require('../src/services/questionnairePdfService');
const I = svc._internal;

const BASE = { clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', completionPct: 50, submittedAt: '2026-01-02T03:04:05.000Z', submitted: false };
const F = (section, label, key, value) => ({ section, label, key, value });
const JOBS = 'Part Two › Employment › Table';
const cell = (col, row, value) => F(JOBS, `${col} — Row ${row}`, `p-tbl-ma-employment-r${Number(row)}-${col.toLowerCase()}`, value);
const pagesOf = (buf) => Number(/\/Type \/Pages[^]*?\/Count (\d+)/.exec(buf.toString('latin1'))[1]);

// Every text handed to pdfkit while one PDF is built.
async function textsOf(args) {
  const seen = [];
  const orig = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function (t, ...rest) { seen.push(String(t)); return orig.call(this, t, ...rest); };
  let buf;
  try { buf = await svc.buildPdfBuffer(args); } finally { PDFDocument.prototype.text = orig; }
  return { seen, buf, pages: pagesOf(buf) };
}

// `body` runs in a child process (async; `svc`, `carry` and `cross` are the services) and what it returns comes back.
// The child is stopped after `limitMs` and cannot use more than `heapMb` of memory for its objects.
function inChild(body, { limitMs, heapMb = 256 }) {
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)}), carry = require(${JSON.stringify(CARRY_PATH)}), cross = require(${JSON.stringify(CROSS_PATH)});
    const pagesOf = ${pagesOf.toString()};
    (async () => {
      const t0 = Date.now();
      const out = await (async () => { ${body} })();
      process.stdout.write(JSON.stringify({ ms: Date.now() - t0, out }));
      process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, [`--max-old-space-size=${heapMb}`, '-e', script], { encoding: 'utf8', timeout: limitMs, maxBuffer: 16 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the child process was stopped after ${limitMs} ms — the build no longer finishes in time`);
  const why = /heap out of memory/.test(String(r.stderr)) ? 'it ran out of memory' : String(r.stderr).slice(-400);
  assert.equal(r.status, 0, `the child process failed (${r.signal || `exit ${r.status}`}): ${why}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// ─── Row numbers ─────────────────────────────────────────────────────────────

test('a label "… — Row 100000000" prints as one row — it no longer takes all the memory', () => {
  const { out } = inChild(`
    const model = (n) => svc.buildLayoutModel([{ section: 'Part Two › Employment › Table', label: 'Employer — Row ' + n, key: 'p-tbl-ma-employment-r1-employer', value: 'Far Co' },
                                               { section: 'Part Two › Employment › Table', label: 'Employer — Row 2', key: 'p-tbl-ma-employment-r2-employer', value: 'Second Co' }]);
    const buf = await svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false,
      fields: [{ section: 'Jobs › Table', label: 'Employer — Row 100000000', key: 'k', value: 'Far Co' }] });
    return { models: ['100000000', '99999999999999999999999999'].map(model), pages: pagesOf(buf) };`, { limitMs: 30000, heapMb: 128 });
  const expected = [
    { type: 'part', title: 'Part Two' },
    { type: 'table', title: 'Employment', columns: ['Employer'], rows: [['Second Co'], ['Far Co']], keys: [['p-tbl-ma-employment-r2-employer'], ['p-tbl-ma-employment-r1-employer']] },
  ];
  assert.deepEqual(out.models, [expected, expected]);
  assert.equal(out.pages, 2);
});

test('"Row 0" (no form page numbers a row 0) prints as a row before row 1 — it no longer fails the build', async () => {
  const fields = [cell('Employer', 0, 'Zero Co'), cell('Employer', 1, 'First Co')];
  assert.deepEqual(svc.buildLayoutModel(fields), [
    { type: 'part', title: 'Part Two' },
    { type: 'table', title: 'Employment', columns: ['Employer'], rows: [['Zero Co'], ['First Co']], keys: [['p-tbl-ma-employment-r0-employer'], ['p-tbl-ma-employment-r1-employer']] },
  ]);
  const { seen } = await textsOf({ ...BASE, fields });
  assert.ok(seen.includes('Zero Co') && seen.includes('First Co'));
});

// ─── Tables larger than any form's ───────────────────────────────────────────

test('a table that would need more than 20,000 boxes prints as a plain list of the saved cells, in row order', async () => {
  // 150 column titles in row 1 and 149 more rows of one cell each: 299 saved cells, 22,500 boxes
  const fields = [];
  for (let c = 0; c < 150; c++) fields.push(F('Wide › Table', `Column ${c} — Row 1`, `p-tbl-ma-wide-r1-c${c}`, `v${c}`));
  for (let r = 150; r >= 2; r--) fields.push(F('Wide › Table', `Column 0 — Row ${r}`, `p-tbl-ma-wide-r${r}-c0`, `row ${r}`));
  const model = svc.buildLayoutModel(fields);
  assert.equal(model.length, 1);
  assert.equal(model[0].type, 'fields');
  assert.equal(model[0].title, 'Wide');
  assert.equal(model[0].rows.length, 299);
  assert.deepEqual(model[0].rows[0], { label: 'Column 0 — Row 1', value: 'v0', key: 'p-tbl-ma-wide-r1-c0' });
  assert.deepEqual(model[0].rows[149], { label: 'Column 149 — Row 1', value: 'v149', key: 'p-tbl-ma-wide-r1-c149' });
  assert.deepEqual(model[0].rows[150], { label: 'Column 0 — Row 2', value: 'row 2', key: 'p-tbl-ma-wide-r2-c0' });
  assert.deepEqual(model[0].rows[298], { label: 'Column 0 — Row 150', value: 'row 150', key: 'p-tbl-ma-wide-r150-c0' });
  assert.ok(!('columns' in model[0]) && !('keys' in model[0]) && !('byRow' in model[0]) && !('colIndex' in model[0]));
  const { pages, seen } = await textsOf({ ...BASE, fields, flags: { 'p-tbl-ma-wide-r150-c0': { comment: 'Which row is this?' } } });
  assert.ok(pages <= 12, `${pages} pages`);
  assert.ok(seen.some((s) => s.includes('Which row is this?')), 'an officer note on one of the cells is still printed');
});

test('a table of exactly 20,000 boxes is still a table; 46,000 column titles are placed at once', () => {
  const at = [];
  for (let r = 1; r <= 2500; r++) at.push(F(JOBS, `C${r % 8} — Row ${r}`, `k${r}`, 'x'));
  const table = svc.buildLayoutModel(at)[1];
  assert.equal(table.type, 'table');
  assert.equal(table.rows.length * table.columns.length, 20000);
  // each new title used to be searched for among all the earlier ones: 46,000 took about 4 seconds
  const many = [];
  for (let c = 0; c < 46000; c++) many.push({ section: 'Table', label: `c${c} - Row 1`, value: '1' });
  const t0 = Date.now();
  const model = svc.buildLayoutModel(many);
  const ms = Date.now() - t0;
  assert.equal(model[0].rows.length, 46000);
  assert.ok(ms < 1500, `${ms} ms`);
  assert.equal(I.MAX_TABLE_BOXES, 20000);
});

// ─── Column titles ───────────────────────────────────────────────────────────

test('a column title is printed up to 1,000 characters, then "…"; its cells stay in their own column', () => {
  const long = 'Made up title '.repeat(400);            // 5,600 characters
  const exact = 'Made up title '.repeat(72).slice(0, 1000);
  const other = `${long.slice(0, 1200)}other`;          // the same first 1,000 characters: still another column
  const emoji = `${'x'.repeat(999)}😀 and more`;         // character 1,000 is the first half of a pair
  const fields = [F(JOBS, `${long} — Row 1`, 'k1', 'a'), F(JOBS, `${exact} — Row 1`, 'k2', 'b'), F(JOBS, `${other} — Row 1`, 'k3', 'c'), F(JOBS, `${emoji} — Row 1`, 'k4', 'd'), F(JOBS, `${long} — Row 2`, 'k5', 'e')];
  const table = svc.buildLayoutModel(fields)[1];
  assert.deepEqual(table.columns, [`${long.slice(0, 1000)}…`, exact, `${other.slice(0, 1000)}…`, `${'x'.repeat(999)}…`]);
  assert.deepEqual(table.rows, [['a', 'b', 'c', 'd'], ['e', '', '', '']]);
  assert.deepEqual(table.keys, [['k1', 'k2', 'k3', 'k4'], ['k5', '', '', '']]);
  assert.equal(I.MAX_COLUMN_TITLE_CHARS, 1000);
});

test('a column header taller than half a page: the table prints entry by entry instead of taking pages for every row', async () => {
  // two columns that need most of the width, and a title of 500 one-letter words squeezed beside them
  const title = 'a '.repeat(500).trim();
  const fields = [F('Jobs › Table', `${title} — Row 1`, 'k1', '1'), F('Jobs › Table', 'B — Row 1', 'k2', 'W'.repeat(26)), F('Jobs › Table', 'C — Row 1', 'k3', 'W'.repeat(26))];
  for (let r = 2; r <= 30; r++) fields.push(F('Jobs › Table', `B — Row ${r}`, `kb${r}`, 'x'));
  const block = svc.buildLayoutModel(fields)[0];
  const doc = new I.PdfDoc({ size: 'LETTER', margins: I.PAGE_MARGINS });
  assert.equal(I.tableLayout(doc, block).kind, 'records');
  // the same table with an ordinary title in that column is a grid, as before
  assert.equal(I.tableLayout(doc, { ...block, columns: ['Notes', 'B', 'C'] }).kind, 'grid');
  const { pages } = await textsOf({ ...BASE, fields });
  assert.ok(pages <= 40, `${pages} pages`);   // the 1,000-character title is printed with every entry; as a grid it was 8 pages a row
});

test('a 100,000-character column title over 1,000 rows builds in a moment (it took 32 seconds and 17,000 pages)', () => {
  const { ms, out } = inChild(`
    const title = 'word '.repeat(20000).trim();
    const fields = [{ section: 'Jobs › Table', label: title + ' — Row 1', value: 'x' }];
    for (let r = 1; r <= 1000; r++) fields.push({ section: 'Jobs › Table', label: 'b — Row ' + r, value: 'x' });
    const buf = await svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false, fields });
    return { pages: pagesOf(buf) };`, { limitMs: 15000 });
  assert.ok(out.pages <= 60, `${out.pages} pages`);
  assert.ok(ms < 5000, `${ms} ms`);
});

// ─── The member's name (printed on every page) ───────────────────────────────

test('the member name from a save is printed on one line, up to 1,000 characters, then "…"', async () => {
  const fields = Array.from({ length: 300 }, (_, i) => F('Part One › Details', `Question ${i + 1}`, `k${i}`, 'answer'));
  const ordinary = await textsOf({ ...BASE, fields });
  for (const label of ['N'.repeat(30000), '\n'.repeat(3000), '\u2028'.repeat(3000), `Made Up${'\r\n\u0085\v\f\u2029'.repeat(500)}Person`]) {
    const { pages, seen } = await textsOf({ ...BASE, memberLabel: label, fields });
    assert.equal(pages, ordinary.pages, `${JSON.stringify(label.slice(0, 12))}…: ${pages} pages, ${ordinary.pages} with an ordinary name`);
    assert.ok(!seen.some((s) => s.replace(/\n/g, '').length > 1200 && !s.includes('answer')), 'the whole name is not handed to pdfkit');
  }
  const { seen } = await textsOf({ ...BASE, memberLabel: `Made Up\r\nPerson\u2028Second${'\n'.repeat(40)}Line`, fields: fields.slice(0, 3) });
  assert.ok(seen.some((s) => s.includes('Made Up Person Second Line')), 'line ends become one space');
  const cut = await textsOf({ ...BASE, memberLabel: `${'Made Up Name '.repeat(100)}END`, fields: fields.slice(0, 3) });
  assert.ok(cut.seen.some((s) => s.includes(`${'Made Up Name '.repeat(100).slice(0, 1000)}…`)) && !cut.seen.some((s) => s.includes('END')));
  assert.equal(I.MAX_MEMBER_LABEL_CHARS, 1000);
});

test('a member name of 300,000 characters over 3,000 answers builds in a moment (it took 11 seconds and 4,000 pages)', () => {
  const { ms, out } = inChild(`
    const fields = Array.from({ length: 3000 }, () => ({ label: 'q', value: 'v' }));
    const build = (memberLabel) => svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel, submitted: false, fields });
    return { pages: pagesOf(await build('a'.repeat(300000))), ordinary: pagesOf(await build('Spouse')) };`, { limitMs: 15000 });
  assert.equal(out.pages, out.ordinary);
  assert.ok(ms < 5000, `${ms} ms`);
});

// ─── Field keys ──────────────────────────────────────────────────────────────

test('a field key of 300,000 characters is not tried as a table key — in the PDF, the carry-over and the cross-form pre-fill', () => {
  const { ms, out } = inChild(`
    const key = '-tbl-a'.repeat(50000);
    const t = [Date.now()];
    const model = svc.buildLayoutModel([{ section: 'Part One › Details', label: 'Notes', key, value: 'x' }, { section: 'Jobs', label: 'Employer — Row 1', key: key + '-r1-employer', value: 'Made Up Co' }]);
    t.push(Date.now());
    const rekeyed = carry.rekeyTableCell({ section: 'Dependent Spouse › Jobs › Table', label: 'Employer — Row 1', key, value: 'x' }, 'spouse');
    t.push(Date.now());
    const plan = cross.planCrossFormPrefill({ memberFields: [{ section: 'Made Up Section', label: 'Notes — Row 1', key, value: 'x' }], principalFields: [], memberKey: 'spouse' });
    t.push(Date.now());
    return { types: model.map((b) => b.type), sameKey: rekeyed === key, unmapped: plan.unmapped, copied: plan.copied, each: [t[1] - t[0], t[2] - t[1], t[3] - t[2]] };`, { limitMs: 6000 });
  assert.deepEqual(out.types, ['part', 'fields', 'fields'], 'a field with such a key is an ordinary answer, never a table cell');
  assert.equal(out.sameKey, true);
  assert.deepEqual(out.unmapped, ['Notes']);
  assert.equal(out.copied, 0);
  assert.ok(ms < 2000, `${ms} ms (${out.each.join(' / ')})`);
});

test('a key of 1,000 characters is still read as a table cell; one of 1,001 is an ordinary answer', () => {
  const tail = '-tbl-ma-jobs-r1-employer';
  const at = `${'x'.repeat(1000 - tail.length)}${tail}`, over = `x${at}`;
  assert.deepEqual(svc.buildLayoutModel([F('Jobs', 'Employer — Row 1', at, 'Made Up Co')]),
    [{ type: 'table', title: 'Jobs', columns: ['Employer'], rows: [['Made Up Co']], keys: [[at]] }]);
  assert.deepEqual(svc.buildLayoutModel([F('Jobs', 'Employer — Row 1', over, 'Made Up Co')]),
    [{ type: 'fields', title: 'Jobs', rows: [{ label: 'Employer — Row 1', value: 'Made Up Co', key: over }] }]);
  // the carry-over: a real cell's key is re-made for the member; the long one is kept as it is
  const carry = require('../src/services/questionnaireCarryOverService');
  const real = { section: 'Dependent Spouse › Jobs › Table', label: 'Employer — Row 1', key: 'dependent-spouse-jobs-tbl-dep-employment-r1-employer', value: 'x' };
  assert.notEqual(carry.rekeyTableCell(real, 'spouse'), real.key);
  assert.match(carry.rekeyTableCell(real, 'spouse'), /-tbl-spouse-dep-employment-r1-/);
  assert.equal(carry.rekeyTableCell({ ...real, key: `${'x'.repeat(1001)}${real.key}` }, 'spouse'), `${'x'.repeat(1001)}${real.key}`);
  assert.equal(I.MAX_TABLE_KEY_CHARS, 1000);
  assert.equal(require('../src/utils/tableKeyLimit').MAX_TABLE_KEY_CHARS, 1000);
});

// ─── Too many words for one call ─────────────────────────────────────────────

test('300,000 words in one table cell, or in one column title: the PDF is built (the build failed)', async () => {
  const words = 'a '.repeat(300000).trim();
  const inCell = await svc.buildPdfBuffer({ ...BASE, fields: [F('Jobs › Table', 'Employer — Row 1', 'p-tbl-ma-jobs-r1-employer', words)] });
  assert.equal(inCell.slice(0, 4).toString(), '%PDF');
  const inTitle = await svc.buildPdfBuffer({ ...BASE, fields: [F('Jobs › Table', `${words} — Row 1`, 'p-tbl-ma-jobs-r1-employer', 'x')] });
  assert.equal(pagesOf(inTitle), 2);
});

// ─── No PDF longer than 1,000 pages ──────────────────────────────────────────

test('a PDF stops at 1,000 pages and says so on its first and last page (two forms of 20,000 empty answers were 1,300 pages; 200,000 took all the memory)', () => {
  const { ms, out } = inChild(`
    const PDFDocument = require('pdfkit');
    const said = [];
    const orig = PDFDocument.prototype.text, origSwitch = PDFDocument.prototype.switchToPage;
    let at = null;
    PDFDocument.prototype.switchToPage = function (n) { at = n; return origSwitch.call(this, n); };
    PDFDocument.prototype.text = function (t, ...rest) { if (/^This PDF stops at page/.test(String(t))) said.push([at, String(t)]); return orig.call(this, t, ...rest); };
    const form = () => ({ formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false, fields: Array.from({ length: 20000 }, () => ({})) });
    const buf = await svc.buildCasePdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', forms: [form(), form()] });
    const one = await svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', ...form() });
    const most = await svc.buildPdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', submitted: false, fields: Array.from({ length: 200000 }, () => ({})) });
    return { pages: pagesOf(buf), said, onePages: pagesOf(one), mostPages: pagesOf(most), text: svc._internal.CUT_SHORT_TEXT, max: svc._internal.MAX_PDF_PAGES };`, { limitMs: 60000 });
  assert.equal(out.max, 1000);
  assert.equal(out.pages, 1000);
  assert.equal(out.text, 'This PDF stops at page 1,000 — the saved answers are too many to print. The saved answers file holds all of them.');
  // said three times: on the first and the last page of the two PDFs that were cut short … and not on the one that was not
  assert.deepEqual(out.said, [[0, out.text], [999, out.text], [0, out.text], [999, out.text]]);
  assert.ok(out.onePages > 600 && out.onePages < 1000, `one form of 20,000 empty answers: ${out.onePages} pages, printed whole`);
  assert.equal(out.mostPages, 1000);
  assert.ok(ms < 30000, `${ms} ms`);
});

// ─── What a form page can produce is laid out exactly as before ──────────────

test('pins: rows never saved, rows saved out of order, a cell saved twice, "Row 007", two tables under one title', () => {
  const part = { type: 'part', title: 'Part Two' };
  // rows 1, 2 and 5 (3 and 4 were never saved)
  assert.deepEqual(svc.buildLayoutModel([cell('Employer', 1, 'First Co'), cell('From', 1, '2019'), cell('Employer', 2, 'Second Co'), cell('From', 2, ''), cell('Employer', 5, 'Fifth Co'), cell('From', 5, '2023')]), [part,
    { type: 'table', title: 'Employment', columns: ['Employer', 'From'], rows: [['First Co', '2019'], ['Second Co', ''], ['Fifth Co', '2023']],
      keys: [['p-tbl-ma-employment-r1-employer', 'p-tbl-ma-employment-r1-from'], ['p-tbl-ma-employment-r2-employer', 'p-tbl-ma-employment-r2-from'], ['p-tbl-ma-employment-r5-employer', 'p-tbl-ma-employment-r5-from']] }]);
  // saved 3, 1, 7, 2 — with "row 007", an en dash and a hyphen
  assert.deepEqual(svc.buildLayoutModel([cell('From', 3, '2021'), cell('Employer', 3, 'Third Co'), cell('Employer', 1, 'First Co'),
    F(JOBS, 'Employer – row 007', 'p-tbl-ma-employment-r7-employer', 'Seventh Co'), F(JOBS, 'From - ROW 2', 'p-tbl-ma-employment-r2-from', '2020')]), [part,
    { type: 'table', title: 'Employment', columns: ['From', 'Employer'], rows: [['', 'First Co'], ['2020', ''], ['2021', 'Third Co'], ['', 'Seventh Co']],
      keys: [['', 'p-tbl-ma-employment-r1-employer'], ['p-tbl-ma-employment-r2-from', ''], ['p-tbl-ma-employment-r3-from', 'p-tbl-ma-employment-r3-employer'], ['', 'p-tbl-ma-employment-r7-employer']] }]);
  // a cell saved twice: the later one counts; a row saved empty is left out
  assert.deepEqual(svc.buildLayoutModel([cell('Employer', 1, 'First Co'), cell('From', 1, '2019'), F(JOBS, 'Employer — Row 1', 'p-tbl-ma-employment-r1-employer-2', 'First Co (corrected)'), cell('From', 4, ''), cell('Employer', 4, '')]), [part,
    { type: 'table', title: 'Employment', columns: ['Employer', 'From'], rows: [['First Co (corrected)', '2019']], keys: [['p-tbl-ma-employment-r1-employer-2', 'p-tbl-ma-employment-r1-from']] }]);
  // two tables under one title, their cells saved in turn
  const H = 'Part Two › History › Table';
  assert.deepEqual(svc.buildLayoutModel([F(H, 'Employer — Row 1', 'p-tbl-ma-employment-r1-employer', 'First Co'), F(H, 'Place — Row 1', 'p-tbl-ma-vacation-r1-place', 'Made Up Town'),
    F(H, 'Employer — Row 2', 'p-tbl-ma-employment-r2-employer', 'Second Co'), F(H, 'Place — Row 3', 'p-tbl-ma-vacation-r3-place', 'Other Town')]), [part,
    { type: 'table', title: 'History · Employment', columns: ['Employer'], rows: [['First Co']], keys: [['p-tbl-ma-employment-r1-employer']] },
    { type: 'table', title: 'History · Vacation', columns: ['Place'], rows: [['Made Up Town']], keys: [['p-tbl-ma-vacation-r1-place']] },
    { type: 'table', title: 'History · Employment', columns: ['Employer'], rows: [['Second Co']], keys: [['p-tbl-ma-employment-r2-employer']] },
    { type: 'table', title: 'History · Vacation', columns: ['Place'], rows: [['Other Town']], keys: [['p-tbl-ma-vacation-r3-place']] }]);
  // the same title in two parts
  assert.deepEqual(svc.buildLayoutModel([F('Main Applicant › Travel › Table', 'Country — Row 1', 'p-tbl-ma-travel-r1-country', 'Madeupland'), F('Spouse › Travel › Table', 'Country — Row 2', 'p-tbl-sp-travel-r2-country', 'Otherland'),
    F('Main Applicant › Personal', 'Family name', 'ma-f', 'Person'), F('Main Applicant › Travel › Table', 'Country — Row 9', 'p-tbl-ma-travel-r9-country', 'Thirdland')]), [
    { type: 'part', title: 'Main Applicant' },
    { type: 'table', title: 'Travel · Travel', columns: ['Country'], rows: [['Madeupland']], keys: [['p-tbl-ma-travel-r1-country']] },
    { type: 'fields', title: 'Personal', rows: [{ label: 'Family name', value: 'Person', key: 'ma-f' }] },
    { type: 'table', title: 'Travel · Travel', columns: ['Country'], rows: [['Thirdland']], keys: [['p-tbl-ma-travel-r9-country']] },
    { type: 'part', title: 'Spouse' },
    { type: 'table', title: 'Travel', columns: ['Country'], rows: [['Otherland']], keys: [['p-tbl-sp-travel-r2-country']] }]);
});

test('pins: the longest real column titles and the widest real table print as before; a name is printed as it was written', async () => {
  // the longest column title on the form pages (66 characters) is handed on whole, in a grid
  const FRIENDS = ['Name', 'Relationship to sponsor or applicant', 'Date they met sponsor or applicant for the first time (DD/MM/YYYY)', 'Did you stay together at the same location? (Yes / No)'];
  const friends = FRIENDS.map((c, i) => F('Sponsor › Friends › Table', `${c} — Row 1`, `p-tbl-rel-friends-r1-c${i}`, ['Made Up Friend', 'Friend of the sponsor', '01/02/2015', 'Yes'][i]));
  const block = svc.buildLayoutModel(friends)[1];
  assert.deepEqual(block.columns, FRIENDS);
  const doc = new I.PdfDoc({ size: 'LETTER', margins: I.PAGE_MARGINS });
  assert.equal(I.tableLayout(doc, block).kind, 'grid');
  const a = await textsOf({ ...BASE, fields: friends });
  for (const c of FRIENDS) assert.ok(a.seen.includes(c), c);
  // the widest real table has nine columns: entry by entry, as before
  const NINE = ['From (MM/YYYY)', 'To (MM/YYYY)', 'Unit / Apt', 'Street Number and Name', 'City', 'Province / State', 'Country', 'Postal Code', 'Status in that country'];
  const nine = svc.buildLayoutModel(NINE.map((c, i) => F('Address History › Table', `${c} — Row 1`, `p-tbl-sp-address-table-r1-c${i}`, `value ${i}`)))[0];
  assert.equal(I.tableLayout(doc, nine).kind, 'records');
  // names: two spaces, a space at the end, a tab, other alphabets, 255 characters — every one handed to pdfkit as it is
  for (const label of ['First parent (principal applicant)', 'Made  Up  Partner ', ' Leading Space', 'Tab\tName', 'ਮੇਡ ਅੱਪ ਨਾਮ', 'Zoë Ñandú-Ångström', 'Made Up Name '.repeat(20).slice(0, 255)]) {
    const { seen, pages } = await textsOf({ ...BASE, memberLabel: label, fields: [F('Part One › Details', 'Full name', 'k', 'Made Up Person')] });
    assert.ok(seen.some((s) => s === label || s.endsWith(`· ${label}`) || s.endsWith(` ${label}`)), `${JSON.stringify(label)} is printed as written`);
    assert.ok(seen.filter((s) => s.includes(label)).length >= 2, 'on the cover and in the running header');
    assert.equal(pages, 2);
  }
});

test('pins: an ordinary PDF is the same size as ever and carries no "stops at page" line', async () => {
  const fields = [F('Part One › Details', 'Full name', 'a1', 'Made Up Person'), cell('Employer', 1, 'First Co'), cell('From', 1, '2019'), cell('Employer', 2, 'Second Co')];
  const { seen, pages } = await textsOf({ ...BASE, fields });
  assert.equal(pages, 2);
  assert.ok(!seen.some((s) => /stops at page/.test(s)));
});
