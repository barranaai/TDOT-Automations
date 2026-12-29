'use strict';
/**
 * The limits that guard the questionnaire PDF against a crafted save
 * (test/craftedQuestionnaireSave.test.js) must stay far above anything a form
 * page can produce — otherwise a real client's PDF changes (2026-12-29).
 *
 * This file reads the form pages themselves ("Questionnair Documents/", as
 * text) and measures the real maximum behind every limit: the widest table,
 * the longest column title, the longest table-cell key, the tallest column
 * header. A new form page with, say, a 400-character column title fails here
 * BEFORE it can make a client's table print differently.
 *
 * It also covers the one way to the page limit the other file does not: the
 * limit met inside pdfkit's own page break (one answer longer than the pages
 * left), in a child process with a kill timer and a memory cap.
 * Every name and number in this file is made up.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const { spawnSync } = require('child_process');

const SVC_PATH  = require.resolve('../src/services/questionnairePdfService');
const svc = require('../src/services/questionnairePdfService');
const I = svc._internal;
const FORMS_DIR = path.join(__dirname, '..', 'Questionnair Documents');

// Every dynamic table of every form page: its id and its column titles, as the page script reads them
// (thead th texts; an empty one and "Remove" are not columns).
const decode = (s) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, '\u00a0').trim();
function realTables() {
  const out = [];
  for (const file of fs.readdirSync(FORMS_DIR).filter((f) => /\.html$/i.test(f)).sort()) {
    const html = fs.readFileSync(path.join(FORMS_DIR, file), 'utf8');
    for (const m of html.matchAll(/<table\b([^>]*\bclass="[^"]*\bdynamic-table\b[^"]*"[^>]*)>([\s\S]*?)<\/table>/gi)) {
      const id = (/\bid="([^"]*)"/i.exec(m[1]) || [])[1] || '';
      const thead = (/<thead\b[\s\S]*?<\/thead>/i.exec(m[2]) || [''])[0];
      const titles = [...thead.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((t) => decode(t[1])).filter((t) => t && t.toLowerCase() !== 'remove');
      out.push({ file, id, titles });
    }
  }
  return out;
}
const TABLES = realTables();
const TITLES = [...new Set(TABLES.flatMap((t) => t.titles))];
// the page script's slug (collectFields): what a table id and a column title look like inside a key
const slugFull = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '');

test('the form pages are read: 150 or more dynamic tables with ids and column titles', () => {
  assert.ok(TABLES.length >= 150, `${TABLES.length} dynamic tables found`);
  assert.ok(TABLES.every((t) => t.id && t.titles.length >= 2), 'every table has an id and two or more column titles');
  assert.ok(TITLES.length >= 100, `${TITLES.length} different column titles`);
});

test('the widest real table is 9 columns: a client would have to add 2,000 rows or more before a table prints as a list', () => {
  const widest = Math.max(...TABLES.map((t) => t.titles.length));
  assert.ok(widest <= 10, `the widest table has ${widest} columns`);
  assert.ok(I.MAX_TABLE_BOXES / widest >= 2000, `${I.MAX_TABLE_BOXES} boxes / ${widest} columns`);
});

test('the longest real column title is a tenth, or less, of what is printed before "…"', () => {
  const longest = TITLES.reduce((a, b) => (b.length > a.length ? b : a), '');
  assert.ok(longest.length >= 20, 'titles were read');
  assert.ok(longest.length * 10 <= I.MAX_COLUMN_TITLE_CHARS, `"${longest}" has ${longest.length} characters`);
});

test('the longest key a form page can make for a table cell is a fifth, or less, of the longest key still read as one', () => {
  // the key is the section (cut) + this tail, and at least the tail: row 999,999 on the copy of the member with the longest key prefix
  let longest = 0;
  for (const t of TABLES) for (const title of t.titles) {
    const tail = `-tbl-${slugFull(`worker-spouse-12-${t.id}`)}-r999999-${slugFull(title)}`;
    longest = Math.max(longest, tail.length, 90);
  }
  assert.ok(longest * 5 <= I.MAX_TABLE_KEY_CHARS, `${longest} characters`);
  // and such a key is read as its table's, exactly as before
  const t = TABLES.find((x) => /^tbl-/.test(x.id)) || TABLES[0];
  const key = `some-section-tbl-${slugFull(t.id)}-r999999-${slugFull(t.titles[0])}`;
  const block = svc.buildLayoutModel([{ section: 'Some Section', label: `${t.titles[0]} — Row 999999`, key, value: 'x' }])[0];
  assert.equal(block.type, 'table');
  assert.deepEqual(block.keys, [[key]]);
});

test('no real column title can make a header a third as tall as the height that turns a table into entries — whatever its cells hold', () => {
  // A column is never narrower than its own longest word + 10 pt (tableColumnWidths), and its title gets that
  // width - 8: the header can be no taller than the title set in that width. (Ordinary cells leave it far lower.)
  const doc = new I.PdfDoc({ size: 'LETTER', margins: I.PAGE_MARGINS });
  let tallest = 0, which = '';
  for (const title of TITLES) {
    doc.font('Helvetica-Bold').fontSize(8.5);
    let word = 0;
    for (const w of title.split(/\s+/)) word = Math.max(word, doc.widthOfString(w));
    const h = doc.heightOfString(title, { width: Math.min(word, 220) + 2 }) + 8;
    if (h > tallest) { tallest = h; which = title; }
  }
  assert.ok(tallest > 30, 'titles were measured');
  assert.ok(tallest * 3 <= I.MAX_HEADER_H, `"${which}" can make a header ${tallest.toFixed(1)} pt tall; the limit is ${I.MAX_HEADER_H}`);
});

test('every real table of 8 columns or fewer is still a grid when one column is squeezed by long words in the others', () => {
  const doc = new I.PdfDoc({ size: 'LETTER', margins: I.PAGE_MARGINS });
  let grids = 0;
  const seen = new Set();
  for (const t of TABLES) {
    if (t.titles.length > svc.MAX_GRID_COLS || seen.has(t.titles.join('|'))) continue;
    seen.add(t.titles.join('|'));
    for (let squeezed = 0; squeezed < t.titles.length; squeezed++) {
      // a 12-letter word in every other column: the grid still fits, the squeezed column gets little more than its longest word
      const row = t.titles.map((_, i) => (i === squeezed ? 'Yes' : 'Madeupperson'));
      const block = { columns: t.titles, rows: [row], keys: [row.map(() => '')] };
      const withShortTitles = { ...block, columns: t.titles.map((c) => c.split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), '')) };
      // the titles' own height never decides the layout: the same table with each title cut to its longest word lays out the same way
      assert.equal(I.tableLayout(doc, block).kind, I.tableLayout(doc, withShortTitles).kind, `${t.file} / ${t.id} / column ${squeezed + 1}`);
      if (I.tableLayout(doc, block).kind === 'grid') grids++;
    }
  }
  assert.ok(grids >= 100, `${grids} grids checked`);
});

// In a child process with a kill timer and a memory cap: before the page limit this PDF had 3,870 pages.
test('the page limit met inside one long answer (pdfkit starts those pages itself): the PDF stops at 1,000 pages, says so, and is a whole PDF', () => {
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)});
    const PDFDocument = require('pdfkit');
    const said = [];
    const orig = PDFDocument.prototype.text, origSwitch = PDFDocument.prototype.switchToPage;
    let at = null;
    PDFDocument.prototype.switchToPage = function (n) { at = n; return origSwitch.call(this, n); };
    PDFDocument.prototype.text = function (t, ...rest) { if (/^This PDF stops at page/.test(String(t))) said.push(at); return orig.call(this, t, ...rest); };
    (async () => {
      const t0 = Date.now();
      // 200,000 line ends that the answer keeps (U+0085): one answer, 3,870 pages of it
      const buf = await svc.buildCasePdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-902', forms: [
        { formLabel: 'Made Up Form', memberLabel: 'Spouse', submitted: false, fields: [{ section: 'Story', label: 'Tell us', key: 'k1', value: 'line\\u0085'.repeat(200000) }] },
        { formLabel: 'Second Form', memberLabel: 'Child 2', submitted: false, fields: [{ section: 'S', label: 'L', key: 'k2', value: 'second form' }] }] });
      const s = buf.toString('latin1');
      process.stdout.write(JSON.stringify({ ms: Date.now() - t0, said, head: s.slice(0, 4), tail: s.trimEnd().slice(-5), count: Number(/\\/Type \\/Pages[^]*?\\/Count (\\d+)/.exec(s)[1]),
        pageObjects: (s.match(/\\/Type \\/Page\\b(?!s)/g) || []).length }));
      process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', '-e', script], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), 'the child process was stopped after 60 s — the build no longer finishes in time');
  assert.equal(r.status, 0, `the child process failed (${r.signal || `exit ${r.status}`}): ${/heap out of memory/.test(String(r.stderr)) ? 'it ran out of memory' : String(r.stderr).slice(-400)}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.count, I.MAX_PDF_PAGES);
  assert.equal(out.pageObjects, I.MAX_PDF_PAGES, 'every page is in the file');
  assert.deepEqual(out.said, [0, I.MAX_PDF_PAGES - 1], 'the line is on the first page and on the last');
  assert.equal(out.head, '%PDF');
  assert.equal(out.tail, '%%EOF', 'the file is finished');
  assert.ok(out.ms < 20000, `${out.ms} ms`);
});
