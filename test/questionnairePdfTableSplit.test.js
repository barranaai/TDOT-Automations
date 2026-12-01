'use strict';

// Questionnaire PDF: two tables that share one section print as two tables
// (2026-12-01). The page saves a table cell as "…-tbl-{tableId}-r{N}-{column}";
// the PDF layout read only the "-tbl-tbl-" shape (ids that themselves start
// with "tbl-"), so form 6's job table (ma-employment) and vacation table
// (ma-vacation) — one section, the same "Start Date" / "End Date" columns —
// were joined into ONE table: an extra "Reason for Vacation" column, and the
// vacation dates printed OVER the job dates of the same row. Display only: the
// saved answers were always right. Made-up values only; no live service.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const pdf       = require('../src/services/questionnairePdfService');
const svc       = require('../src/services/htmlQuestionnaireService');
const { FORMS_DIR } = require('../config/questionnaireFormMap');
const { parseHtml } = require('./helpers/fakeDom');

const F6    = '6. Express Entry Profile - PNP Profile Creation - Questionnair - July 2025.html';
const NOV19 = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Nov 2026.html';
const AUG1  = '1. Express Entry - PNP - PR Application -  Questionnaire - August 2026.html';

// ─── The real page code (collectFields and its key rules), run on a real form file ─

const SRC = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService.js'), 'utf8');
function slice(startMarker, endMarker) {
  const start = SRC.indexOf(startMarker);
  const end = SRC.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, `page code located: ${startMarker.trim()}`);
  const raw = SRC.slice(start, end);
  assert.ok(!raw.includes('`') && !raw.includes('${'), 'the slice is plain template text');
  return new Function('return `' + raw + '`')();
}
const ENGINE = [
  'var IS_MULTI = false, _fieldCache = null, _cacheStale = true;',
  slice('  function slugify(s) {', '\n  function isVisible(el) {'),
  slice('  var CONDITIONAL_CLASSES =', '\n  /* ── Dirty-tracking'),
  svc.STATIC_TABLE_COLLECTOR_JS, svc.STAT_Q_COLLECTOR_JS, svc.RESTORE_MATCH_JS,
  slice('  function collectFields() {', '\n  function updateProgressUI() {'),
  ';({ collectFields, getSerializableFields, fresh: function () { _cacheStale = true; } })',
].join('\n');

/**
 * The boxes a save sends for `formFile`, every box answered with a made-up value
 * that names its own box; `rows` body rows per dynamic table (the first row cloned,
 * as "+ Add Row" does); `rowsOf[tableId]` overrides that per table.
 */
function savedBoxes(formFile, { rows = 3, rowsOf = {} } = {}) {
  const dom = parseHtml(fs.readFileSync(path.join(FORMS_DIR, formFile), 'utf8'));
  for (const t of dom.document.querySelectorAll('.dynamic-table')) {
    const tbody = t.querySelector('tbody');
    const first = tbody && tbody.querySelectorAll('tr')[0];
    if (!first) continue;
    const want = rowsOf[t.id] || rows;
    while (tbody.querySelectorAll('tr').length < want) tbody.appendChild(first.cloneNode(true));
  }
  const eng = vm.runInNewContext(ENGINE, { document: dom.document, window: dom.window, console });
  eng.fresh();
  eng.collectFields().forEach((f, i) => { if (!f.el.value) f.el.value = `made-up ${i + 1}`; });
  eng.fresh();
  return [...eng.getSerializableFields()].map((f) => ({ ...f }));   // an array of this realm, not the page's
}
const tableIdOf = (key) => (/-tbl-(.+?)-r\d+-/.exec(key) || [])[1];
const ROW = /^(.*?) — Row (\d+)$/;
/** Every table cell of one table as the page saved it: [{ col, row, key, value }]. */
const cellsOf = (fields, id) => fields.filter((f) => / › Table$/.test(f.section) && tableIdOf(f.key) === id)
  .map((f) => { const m = ROW.exec(f.label); return { col: m[1], row: Number(m[2]), key: f.key, value: f.value }; });

/** Each cell of `id` prints in `block` at its own row and column, with its own key beside it (staff flags are keyed by field key). */
function assertTablePrintsExactly(block, cells, msg) {
  const cols = [...new Set(cells.map((c) => c.col))];
  assert.deepEqual(block.columns, cols, `${msg}: the table's own columns, in order, and no other`);
  assert.equal(block.rows.length, Math.max(...cells.map((c) => c.row)), `${msg}: one printed row per saved row`);
  for (const c of cells) {
    const ci = block.columns.indexOf(c.col);
    assert.equal(block.rows[c.row - 1][ci], c.value, `${msg}: "${c.col}" row ${c.row} holds its own answer`);
    assert.equal(block.keys[c.row - 1][ci], c.key, `${msg}: "${c.col}" row ${c.row} carries its own field key`);
  }
}

// ═══ Form 6 as served: the job table and the vacation table ══════════════════

test('form 6: the job table and the vacation table print as two tables, "· Employment" and "· Vacation" — job dates are never overwritten', () => {
  const fields = savedBoxes(F6, { rowsOf: { 'ma-employment': 3, 'ma-vacation': 2, 'dep-employment': 2, 'dep-vacation': 3 } });
  const jobs = cellsOf(fields, 'ma-employment'), vac = cellsOf(fields, 'ma-vacation');
  assert.equal(jobs.length, 3 * 7, 'the real page saves 3 job rows × 7 columns');
  assert.equal(vac.length, 2 * 3, 'and 2 vacation rows × 3 columns');
  // the real keys carry the plain ids after ONE "-tbl-" (the shape the old pattern missed)
  assert.ok(jobs.every((c) => c.key.includes('-tbl-ma-employment-r') && !c.key.includes('-tbl-tbl-')));
  // a key over 90 characters is saved in the shortened form, which keeps the same "-tbl-{id}-r{N}-" tail
  assert.ok(jobs.some((c) => c.key.length === 90 && !c.key.startsWith('main-applicant-section-2-employment-history-tbl-')),
    'form 6 has shortened (long-section) keys among its job cells');

  const blocks = pdf.buildLayoutModel(fields);
  const titled = (t) => blocks.filter((b) => b.type === 'table' && b.title === t);
  const emp = titled('Section 2 — Employment History · Employment');
  const vacB = titled('Section 2 — Employment History · Vacation');
  assert.equal(emp.length, 2, 'the main applicant\'s and the dependent\'s job tables');
  assert.equal(vacB.length, 2, 'the main applicant\'s and the dependent\'s vacation tables');
  assert.equal(titled('Section 2 — Employment History').length, 0, 'no joined table is left');
  assertTablePrintsExactly(emp[0], jobs, 'main applicant jobs');
  assertTablePrintsExactly(vacB[0], vac, 'main applicant vacations');
  assert.ok(!emp[0].columns.includes('Reason for Vacation'), 'no vacation column on the job table');
  assert.equal(emp[0].columns.length, 7, 'form 6 job table: 7 columns');
  assert.ok(emp[0].columns.length <= pdf.MAX_GRID_COLS, 'not past the column cap (grid or records also depends on word lengths — see the grid test below)');
  // the dependent's pair (dep-employment + dep-vacation) splits the same way
  assertTablePrintsExactly(emp[1], cellsOf(fields, 'dep-employment'), 'dependent jobs');
  assertTablePrintsExactly(vacB[1], cellsOf(fields, 'dep-vacation'), 'dependent vacations');
  // a table alone under its title keeps its plain title (no " · name")
  assert.equal(blocks.filter((b) => b.type === 'table' && b.title === 'Section 2 — Education').length, 2);
  // every answer of the page has its place in the layout
  const printed = JSON.stringify(blocks);
  assert.deepEqual(fields.filter((f) => f.value && !printed.includes(JSON.stringify(f.value))).map((f) => f.key), []);
});

test('form 19 (November): education, jobs and vacations print as three tables; the job table is 8 columns', () => {
  const fields = savedBoxes(NOV19);
  const blocks = pdf.buildLayoutModel(fields);
  const T = 'Section 2 — Education and Employment';
  const ours = blocks.filter((b) => b.type === 'table' && b.title.startsWith(T));
  assert.deepEqual(ours.map((b) => b.title), [`${T} · Education`, `${T} · Employment`, `${T} · Vacation`,
    `${T} · Education`, `${T} · Employment`, `${T} · Vacation`], 'main applicant and dependent, each table on its own');
  assertTablePrintsExactly(ours[0], cellsOf(fields, 'ma-education'), 'education');
  assertTablePrintsExactly(ours[1], cellsOf(fields, 'ma-employment'), 'jobs');
  assertTablePrintsExactly(ours[2], cellsOf(fields, 'ma-vacation'), 'vacations');
  assert.equal(ours[1].columns.length, 8);
  assert.ok(ours[1].columns.length <= pdf.MAX_GRID_COLS, 'not past the column cap (grid or records also depends on word lengths — see the grid test below)');
  const printed = JSON.stringify(blocks);
  assert.deepEqual(fields.filter((f) => f.value && !printed.includes(JSON.stringify(f.value))).map((f) => f.key), []);
});

test('form 1 (August): the living and the deceased relatives print as two tables; the same title in two parts gets no suffix', () => {
  const fields = savedBoxes(AUG1, { rows: 2 });
  const blocks = pdf.buildLayoutModel(fields);
  const T = 'Section 2 — Family Information';
  const fam = blocks.filter((b) => b.type === 'table' && b.title.startsWith(T));
  assert.deepEqual(fam.map((b) => b.title), [`${T} · Family Living`, `${T} · Family Deceased`, `${T} · Family Living`, `${T} · Family Deceased`]);
  assertTablePrintsExactly(fam[0], cellsOf(fields, 'ma-family-living'), 'living');
  assertTablePrintsExactly(fam[1], cellsOf(fields, 'ma-family-deceased'), 'deceased');
  // "Flagged Polling" is one table in the main applicant's part and one in the spouse's: no " · Flagged"
  const flagged = blocks.filter((b) => b.type === 'table' && b.title.startsWith('Flagged Polling'));
  assert.deepEqual(flagged.map((b) => b.title), ['Flagged Polling', 'Flagged Polling']);
});

// ═══ The key shapes, by hand ═════════════════════════════════════════════════

const S = 'Main Applicant › Section 2 — Employment History › Table';
const cell = (id, row, col, value, prefix = 'main-applicant-section-2-employment-history') =>
  ({ section: S, label: `${col} — Row ${row}`, key: `${prefix}-tbl-${id}-r${row}-${col.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, value });

test('the real key shape: ma-employment + ma-vacation in one section → two blocks, own columns, own keys', () => {
  const fields = [
    cell('ma-employment', 1, 'Start Date', 'J1-start'), cell('ma-employment', 1, 'End Date', 'J1-end'), cell('ma-employment', 1, 'Job Title', 'J1-title'),
    cell('ma-employment', 2, 'Start Date', 'J2-start'), cell('ma-employment', 2, 'End Date', 'J2-end'), cell('ma-employment', 2, 'Job Title', 'J2-title'),
    cell('ma-vacation', 1, 'Start Date', 'V1-start'), cell('ma-vacation', 1, 'End Date', 'V1-end'), cell('ma-vacation', 1, 'Reason for Vacation', 'V1-why'),
  ];
  const blocks = pdf.buildLayoutModel(fields);
  assert.deepEqual(blocks.map((b) => [b.type, b.title]), [['part', 'Main Applicant'],
    ['table', 'Section 2 — Employment History · Employment'], ['table', 'Section 2 — Employment History · Vacation']]);
  assert.deepEqual(blocks[1].columns, ['Start Date', 'End Date', 'Job Title']);
  assert.deepEqual(blocks[1].rows, [['J1-start', 'J1-end', 'J1-title'], ['J2-start', 'J2-end', 'J2-title']], 'the job dates are the job dates');
  assert.deepEqual(blocks[2].columns, ['Start Date', 'End Date', 'Reason for Vacation']);
  assert.deepEqual(blocks[2].rows, [['V1-start', 'V1-end', 'V1-why']]);
  assert.deepEqual(blocks[1].keys, fields.slice(0, 6).map((f) => f.key).reduce((a, k, i) => { (a[Math.floor(i / 3)] = a[Math.floor(i / 3)] || []).push(k); return a; }, []));
  assert.deepEqual(blocks[2].keys, [fields.slice(6).map((f) => f.key)], 'flags on a vacation cell sit on the vacation table');
});

test('the shortened (over 90 characters) key shape splits the same way', () => {
  const long = 'main-applicant-section-2-employment-history-and-a-very-long-heading'.slice(0, 40);
  const fields = [
    cell('dep-employment', 1, 'Start Date', 'J1', long), cell('dep-employment', 1, 'Company Name', 'C1', long),
    cell('dep-vacation', 1, 'Start Date', 'V1', long), cell('dep-vacation', 1, 'Reason for Vacation', 'R1', long),
  ];
  const tables = pdf.buildLayoutModel(fields).filter((b) => b.type === 'table');
  assert.deepEqual(tables.map((b) => b.title), ['Section 2 — Employment History · Employment', 'Section 2 — Employment History · Vacation']);
  assert.deepEqual(tables.map((b) => b.rows), [[['J1', 'C1']], [['V1', 'R1']]]);
});

test('the "-tbl-tbl-" shape (ids that start with "tbl-") prints exactly as before', () => {
  const R = 'Relationship Details › Relationship Story';
  const fields = [
    { section: R, label: 'From — Row 1', key: 'relationship-details-relationship-story-tbl-tbl-rel-visits-r1-from', value: 'a' },
    { section: R, label: 'Family Name — Row 1', key: 'relationship-details-relationship-story-tbl-tbl-rel-friends-r1-family-name', value: 'b' },
    { section: 'X › Address › Table', label: 'City — Row 1', key: 'x-address-tbl-tbl-ma-address-r1-city', value: 'c' },
    { section: 'Y › Address › Table', label: 'City — Row 1', key: 'y-address-tbl-tbl-sp-address-r1-city', value: 'd' },
  ];
  const blocks = pdf.buildLayoutModel(fields);
  // historical rule for this shape: a title shared ANYWHERE gets the table name
  assert.deepEqual(blocks.filter((b) => b.type === 'table').map((b) => b.title),
    ['Relationship Story · Visits', 'Relationship Story · Friends', 'Address · Address', 'Address · Address']);
  // and a lone one keeps the plain title
  assert.equal(pdf.buildLayoutModel([{ section: 'A › B › Table', label: 'X — Row 1', key: 'a-b-tbl-tbl-ma-parents-r1-x', value: 'v' }])[1].title, 'B');
});

test('a single plain-id table under its title keeps its plain title — no " · name" suffix', () => {
  const one = pdf.buildLayoutModel([cell('ma-employment', 1, 'Job Title', 'J1')]);
  assert.equal(one[1].title, 'Section 2 — Employment History');
  // the same title in another part is another person's table: still no suffix
  const two = pdf.buildLayoutModel([
    cell('ma-address', 1, 'City', 'c1'),
    { section: 'Spouse › Section 2 — Employment History › Table', label: 'City — Row 1', key: 'spouse-section-2-employment-history-tbl-sp-address-r1-city', value: 'c2' },
  ]);
  assert.deepEqual(two.filter((b) => b.type === 'table').map((b) => b.title), ['Section 2 — Employment History', 'Section 2 — Employment History']);
});

// A member's copy of a section: every id carries the member key (deduplicateIds), the section has no top part.
const MS = 'Section 2 — Employment History › Table';
const mcell = (id, row, col, value) => ({ ...cell(id, row, col, value, 'section-2-employment-history'), section: MS });

test('a family member\'s section (ids prefixed with the member key) splits too, labelled by the table — not by the member', () => {
  const spouse = pdf.buildLayoutModel([
    mcell('spouse-dep-employment', 1, 'Job Title', 'J1'),
    mcell('spouse-dep-vacation', 1, 'Reason for Vacation', 'V1'),
    mcell('spouse-tbl-ma-travel', 1, 'Country', 'T1'),
  ]).filter((b) => b.type === 'table');
  assert.deepEqual(spouse.map((b) => b.title.replace('Section 2 — Employment History · ', '')), ['Employment', 'Vacation', 'Travel']);
  assert.deepEqual(spouse.map((b) => b.rows[0][0]), ['J1', 'V1', 'T1']);
  const child = pdf.buildLayoutModel([
    mcell('child-1-dep-employment', 1, 'Job Title', 'J2'),
    mcell('child-1-dep-vacation', 1, 'Reason for Vacation', 'V2'),
  ]).filter((b) => b.type === 'table');
  assert.deepEqual(child.map((b) => b.title.replace('Section 2 — Employment History · ', '')), ['Employment', 'Vacation']);
  // ids that need no known table word behind the member key: the member key still goes ("Visits Table", not "Spouse Visits Table")
  const story = pdf.buildLayoutModel([mcell('spouse-visits-table', 1, 'From', 'a'), mcell('spouse-aware-table', 1, 'Family Name', 'b')])
    .filter((b) => b.type === 'table');
  assert.deepEqual(story.map((b) => b.title.replace('Section 2 — Employment History · ', '')), ['Visits Table', 'Aware Table']);
});

test('a table\'s OWN id that starts with a member word keeps that word: "sponsor-rel-table" reads "Rel Table", never a bare "Table"', () => {
  const R = 'Main Applicant › Relationship › Table';
  const rc = (id, col, value) => ({ section: R, label: `${col} — Row 1`, key: `main-applicant-relationship-tbl-${id}-r1-${col.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, value });
  const titles = (fields) => pdf.buildLayoutModel(fields).filter((b) => b.type === 'table').map((b) => b.title);
  assert.deepEqual(titles([rc('sponsor-rel-table', 'Name', 'n1'), rc('rel-friends-table', 'Name', 'n2')]),
    ['Relationship · Rel Table', 'Relationship · Friends Table']);
  assert.deepEqual(titles([rc('sponsor-rel-table', 'Name', 'n1'), rc('fam-canada-table', 'Name', 'n2')]),
    ['Relationship · Rel Table', 'Relationship · Fam Canada Table']);
  // the same two tables on the spouse's copy of the page (every id prefixed "spouse-") read the same
  const SP = 'Communication & Family › Table';
  const sc = (id, col, value) => ({ section: SP, label: `${col} — Row 1`, key: `communication-family-tbl-${id}-r1-${col.toLowerCase()}`, value });
  assert.deepEqual(titles([sc('spouse-sponsor-rel-table', 'Name', 'n1'), sc('spouse-fam-canada-table', 'Name', 'n2')]),
    ['Communication & Family · Rel Table', 'Communication & Family · Fam Canada Table']);
  // two people's tables under one title (not a member's copy): nothing is cut from either id
  assert.deepEqual(titles([sc('spouse-dep-employment', 'Name', 'n1'), sc('child-1-dep-employment', 'Name', 'n2')]),
    ['Communication & Family · Spouse Dep Employment', 'Communication & Family · Child 1 Dep Employment']);
});

// ═══ Parts: each person's blocks under that person's heading ═════════════════

test('parts saved back and forth (Main Applicant, Spouse, Main Applicant, Spouse): every block prints under its own person', () => {
  const f = (section, label, value) => ({ section, label, key: `${section}-${label}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'), value });
  const sig = (blocks) => blocks.map((b) => (b.type === 'part' ? `part:${b.title}` : b.title)).join(' | ');
  assert.equal(sig(pdf.buildLayoutModel([
    f('Main Applicant › A', 'x', '1'), f('Spouse › B', 'x', '2'), f('Main Applicant › C', 'x', '3'), f('Spouse › D', 'x', '4'),
  ])), 'part:Main Applicant | A | C | part:Spouse | B | D');
  // three people, three rounds
  assert.equal(sig(pdf.buildLayoutModel([
    f('P1 › A', 'x', '1'), f('P2 › B', 'x', '2'), f('P3 › C', 'x', '3'),
    f('P1 › D', 'x', '4'), f('P2 › E', 'x', '5'), f('P3 › F', 'x', '6'), f('P2 › G', 'x', '7'), f('P1 › H', 'x', '8'),
  ])), 'part:P1 | A | D | H | part:P2 | B | E | G | part:P3 | C | F');
  // blocks before any part stay first; a part-less block after a part stays with that part (as before)
  assert.equal(sig(pdf.buildLayoutModel([f('Intro', 'x', '0'), f('P1 › A', 'x', '1'), f('Loose', 'x', '2'), f('P2 › B', 'x', '3')])),
    'Intro | part:P1 | A | Loose | part:P2 | B');
});

test('the dependent\'s table saved after a Main Applicant section prints under "Dependent (If Accompany)", not under the Main Applicant', () => {
  const blocks = pdf.buildLayoutModel([
    { section: 'Main Applicant › Personal', label: 'Name', key: 'ma-name', value: 'A' },
    { section: 'Dependent (If Accompany) › Personal', label: 'Name', key: 'dep-name', value: 'B' },
    { section: 'Main Applicant › Address', label: 'City', key: 'ma-city', value: 'C' },
    { section: 'Dependent (If Accompany) › Education › Table', label: 'School — Row 1', key: 'q-dep-tbl-dep-education-r1-school', value: 'S' },
  ]);
  assert.deepEqual(blocks.map((b) => `${b.type}:${b.title}`), ['part:Main Applicant', 'fields:Personal', 'fields:Address',
    'part:Dependent (If Accompany)', 'fields:Personal', 'table:Education']);
});

// ═══ Saves from before 2026-08-19: keys cut at 90 characters ═════════════════

const legacySlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '').slice(0, 90);
/** The pre-ISS-010 key of a table cell: slugify(section--tbl-id--rN--header), cut at 90. */
const legacyKey = (section, id, row, header) => legacySlug(`${section}--tbl-${legacySlug(id)}--r${row}--${header}`);
/** A member section title padded so that row 9's legacy key ends exactly with `end`. */
function sectionCutAt(id, end) {
  for (let n = 1; n < 80; n++) {
    const sec = `Section 5 — Family ${'x'.repeat(n)}`;
    if (legacyKey(sec, id, 9, 'Name').endsWith(end) && legacyKey(sec, id, 9, 'Name').length === 90) return sec;
  }
  throw new Error('no padding gives that cut');
}

for (const [cut, end10] of [['-r9-', '-r10'], ['-r9', '-r1'], ['-r', '-r']]) {
  test(`an old 90-character key cut at "…${cut}" (rows 10+ end "…${end10}"): a 12-row table stays ONE table`, () => {
    const id = 'worker-spouse-ma-deceased';
    const sec = sectionCutAt(id, `-ma-deceased${cut}`);
    const fields = [];
    for (let r = 1; r <= 12; r++) {
      for (const h of ['Name', 'Relationship']) fields.push({ section: `${sec} › Table`, label: `${h} — Row ${r}`, key: legacyKey(sec, id, r, h), value: `${h[0]}${r}` });
    }
    assert.ok(fields.find((f) => f.label === 'Name — Row 10').key.endsWith(end10), 'the cut is where this case says');
    // a second table of the same member under the same title (short: its keys are whole)
    fields.push({ section: `${sec} › Table`, label: 'Name — Row 1', key: legacyKey('S', 'worker-spouse-ma-children', 1, 'Name'), value: 'kid' });
    const tables = pdf.buildLayoutModel(fields).filter((b) => b.type === 'table');
    // cut after the row number: every row reads the id → the table's own sub-title; cut before it: no row
    // has an id, so the table keeps the plain title (and still never joins the other table)
    assert.deepEqual(tables.map((b) => b.title), [cut === '-r' ? sec : `${sec} · Deceased`, `${sec} · Children`]);
    assert.equal(tables[0].rows.length, 12, 'rows 1-12 in one table');
    assert.deepEqual(tables[0].rows.map((r) => r.join('/')), Array.from({ length: 12 }, (_, i) => `N${i + 1}/R${i + 1}`));
  });
}

test('a key cut inside its table id prints on its own — never inside another table of the section', () => {
  const S2 = 'X › Section › Table';
  const fields = [
    { section: S2, label: 'A — Row 1', key: 'x-section-tbl-ma-employment-r1-a', value: '1' },
    { section: S2, label: 'A — Row 1', key: 'x-section-tbl-ma-vacation-r1-a', value: '2' },
    { section: S2, label: 'A — Row 2', key: 'x-section-tbl-ma', value: '3' },   // cut inside the id
  ];
  const tables = pdf.buildLayoutModel(fields).filter((b) => b.type === 'table');
  assert.deepEqual(tables.map((b) => b.title), ['Section · Employment', 'Section · Vacation', 'Section']);
  assert.deepEqual(tables.map((b) => b.rows), [[['1']], [['2']], [['3']]], 'nothing overwritten');
});

test('cells with no table id keep the old behaviour (one table per section, matched by column name)', () => {
  const fields = [
    { section: 'A › T › Table', label: 'X — Row 1', key: 'k1', value: '1' },
    { section: 'A › T › Table', label: 'Y — Row 1', key: 'k2', value: '2' },
  ];
  const t = pdf.buildLayoutModel(fields)[1];
  assert.equal(t.title, 'T');
  assert.deepEqual(t.rows, [['1', '2']]);
});

// ═══ Rendering ═══════════════════════════════════════════════════════════════

const PDFDocument = require('pdfkit');
const { _internal } = pdf;
const newDoc = () => { const d = new PDFDocument({ size: 'LETTER', margins: _internal.PAGE_MARGINS, bufferPages: true }); d.on('data', () => {}); return d; };
const CTX = { clientName: 'Made Up', caseRef: '2026-TS-PDF', memberLabel: 'Primary Applicant', submitted: true };
const JOB_COLS = ['Start Date', 'End Date', 'Job Title', 'Company Name', 'City', 'Country', 'Hours per Week', 'Duties'];

test('grid or records: an 8-column job table with ordinary answers prints as a grid; with words too long for the page, as records', () => {
  const doc = newDoc();
  const realistic = { columns: JOB_COLS, rows: [['2019-01-01', '2021-01-28', 'Software Developer', 'Made Up Ltd', 'Toronto', 'Canada', '40', 'Writing code']], keys: [[]] };
  assert.equal(_internal.tableLayout(doc, realistic).kind, 'grid');
  const long = 'made-up-hyphenated-word-far-too-long-for-a-narrow-column';
  const wordy = { columns: JOB_COLS, rows: [JOB_COLS.map(() => long)], keys: [[]] };
  assert.equal(_internal.tableLayout(doc, wordy).kind, 'records');
  assert.equal(_internal.tableLayout(doc, { columns: [...JOB_COLS, 'Ninth'], rows: [JOB_COLS.concat('x')], keys: [[]] }).kind, 'records', 'over the column cap');
  doc.end();
});

/** Draw one table with its heading starting `room` pt above the content bottom; returns the page each printed text landed on. */
function drawNearPageFoot(block, room) {
  const doc = newDoc();
  let page = 0;
  doc.on('pageAdded', () => { page++; });
  const printed = [];
  const text = doc.text.bind(doc);
  doc.text = (t, ...rest) => { printed.push({ t: String(t), page }); return text(t, ...rest); };
  doc.y = doc.page.height - _internal.CONTENT_BOTTOM - room;
  _internal.drawTable(doc, block, CTX, {});
  doc.end();
  return printed;
}

test('a table\'s heading never stands alone at the foot of a page: it moves to the next page with the column header and first row', () => {
  const block = { title: 'Section 2 — Employment History · Employment', columns: JOB_COLS.slice(0, 7),
    rows: [['2019-01-01', '2021-01-28', 'Software Developer', 'Made Up Ltd', 'Toronto', 'Canada', '40']], keys: [[]] };
  for (let room = 40; room <= 140; room += 3) {
    const p = drawNearPageFoot(block, room);
    const on = (t) => p.find((x) => x.t === t).page;
    assert.equal(on(block.title), on('Start Date'), `room ${room}: heading and column header on one page`);
    assert.equal(on('Start Date'), on('2019-01-01'), `room ${room}: and the first row with them`);
  }
  // room for the heading's old 40pt minimum, but not for heading + header + row: all of it moves on
  assert.equal(drawNearPageFoot(block, 45).find((x) => x.t === block.title).page, 1);
  // plenty of room: nothing moves
  assert.equal(drawNearPageFoot(block, 300).find((x) => x.t === block.title).page, 0);
  // the records layout keeps its heading with "Entry 1" the same way
  const wide = { ...block, columns: [...JOB_COLS, 'Ninth'], rows: [[...block.rows[0], 'x', 'y']] };
  const pr = drawNearPageFoot(wide, 45);
  assert.equal(pr.find((x) => x.t === block.title).page, pr.find((x) => x.t === 'Entry 1').page);
});

test('a real PDF comes out of form 6 with staff flags on a job cell and a vacation cell', async () => {
  const fields = savedBoxes(F6, { rowsOf: { 'ma-employment': 2, 'ma-vacation': 2 } });
  const job = cellsOf(fields, 'ma-employment')[0], vac = cellsOf(fields, 'ma-vacation')[0];
  const flags = { [job.key]: { comment: 'made-up note on a job' }, [vac.key]: { comment: 'made-up note on a vacation' } };
  const blocks = pdf.buildLayoutModel(fields);
  const where = (k) => blocks.filter((b) => b.type === 'table' && b.keys.some((r) => r.includes(k))).map((b) => b.title);
  assert.deepEqual(where(job.key), ['Section 2 — Employment History · Employment']);
  assert.deepEqual(where(vac.key), ['Section 2 — Employment History · Vacation']);
  // record every text the render prints (the PDF's own streams are compressed)
  const printed = [];
  const orig = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function (t, ...rest) { printed.push(String(t)); return orig.call(this, t, ...rest); };
  let buf;
  try {
    buf = await pdf.buildPdfBuffer({ clientName: 'Made Up', caseRef: '2026-TS-PDF', formLabel: 'Made-up form', memberLabel: 'Primary Applicant',
      completionPct: 100, submittedAt: '2026-12-01T10:00:00.000Z', fields, submitted: true, flags });
  } finally { PDFDocument.prototype.text = orig; }
  assert.equal(buf.slice(0, 4).toString(), '%PDF');
  const jobTitle = printed.indexOf('Section 2 — Employment History · Employment');
  const vacTitle = printed.indexOf('Section 2 — Employment History · Vacation');
  assert.ok(jobTitle >= 0 && vacTitle > jobTitle, 'both tables print, jobs first');
  const at = (pred) => printed.findIndex(pred);
  const jobVal = at((t) => t === `[!] ${job.value}`), vacVal = at((t) => t === `[!] ${vac.value}`);
  assert.ok(jobVal > jobTitle && jobVal < vacTitle, 'the flagged job answer prints in the job table, marked');
  assert.ok(vacVal > vacTitle, 'the flagged vacation answer prints in the vacation table, marked');
  const jobNote = at((t) => t.includes('made-up note on a job')), vacNote = at((t) => t.includes('made-up note on a vacation'));
  assert.ok(jobNote > jobVal && jobNote < vacTitle, 'the job note sits under the job table');
  assert.ok(vacNote > vacVal, 'the vacation note sits under the vacation table');
  for (const c of cellsOf(fields, 'ma-employment').filter((c) => c.key !== job.key)) assert.ok(printed.includes(c.value), `job answer "${c.value}" prints`);
});
