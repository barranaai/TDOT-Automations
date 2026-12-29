/**
 * Questionnaire PDF Service
 *
 * Generates a clean, consultant-readable PDF of a questionnaire and saves it
 * to OneDrive alongside the JSON data file.
 *
 * Output path:
 *   Client Documents/{Client Name} - {CaseRef}/Questionnaire/questionnaire-{caseRef}-{formKey}.pdf
 *
 * Behaviour:
 *   - ONE file per form, overwritten on every submit and (throttled) on every
 *     save — OneDrive keeps its own version history, so we never manage
 *     versions ourselves.
 *   - Never throws to the caller; a PDF failure never blocks a save/submit.
 *   - Reads the fields it is given (or the freshly-saved JSON) so the PDF
 *     always reflects exactly what was persisted.
 *
 * Layout (redesigned 2026-08-29 for readability + easy copy by consultants):
 *   - every page carries a running header (client · case · member · status);
 *   - the section path "Part › Section › Sub-section" becomes a real
 *     hierarchy: a part heading when the part changes, then a sub-heading;
 *   - dynamic tables ("… › Table" sections with "Label — Row N" cells) are
 *     rendered as REAL GRIDS — header row, one row per entry, wrapped cells,
 *     header repeated after a page break — instead of a long label list;
 *   - plain fields are label / value on one baseline so a copied row reads
 *     "Label   value"; empty answers show a quiet "—" (consultants see gaps
 *     without the page being dominated by "not answered").
 */

const PDFDocument = require('pdfkit');
const oneDrive    = require('./oneDriveService');
const { stripLegacyStatutoryPairs, NOT_RECORDED_TEXT } = require('../utils/statutoryLegacy');
const { MAX_TABLE_KEY_CHARS } = require('../utils/tableKeyLimit');

const QUESTIONNAIRE_SUBFOLDER = 'Questionnaire';

// ─── Palette / metrics ───────────────────────────────────────────────────────

const NAVY       = '#1e3a5f';
const ACCENT     = '#C9A84C';
const TEXT_BODY  = '#111827';
const TEXT_MUTED = '#6b7280';
const RULE       = '#e5e7eb';
const BAND       = '#f3f4f6';
const ZEBRA      = '#fafafa';
const TABLE_HEAD = '#eef2f7';
const FLAG_TEXT  = '#8a5a00';   // staff correction flags ("Officer note")

const PAGE_MARGINS   = { top: 64, bottom: 30, left: 48, right: 48 };
const CONTENT_BOTTOM = 62;   // content stops this many pt above the page bottom (footer lives below)
const LABEL_W        = 190;  // plain-field label column width

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatTimestamp(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso || '');
  return d.toLocaleString('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }) + ' (Toronto)';
}

const clean = (s) => (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim();

// ─── Text pdfkit can always break (the PDF only; stored answers are untouched) ─
//
// pdfkit lays out a stretch of text that has NO place where a line may end —
// one "word" wider than the line — by measuring the whole rest of it again for
// every line it fills, so the time grows with the SQUARE of its length
// (measured, pdfkit 0.18: 40,000 characters ≈ 2 s, 80,000 ≈ 9 s, 200,000 ≈
// 58 s). The build runs in one go, so meanwhile the app answers nobody.
// Such a stretch is not only an answer typed without spaces: "! ! ! !" or
// ". . . ." has spaces and still no place to break (a line never ends before
// "!" "." "," ")", nor after "("), and "!!!!" stays one word even with spaces
// put into it.
//
// So every string handed to pdfkit's layout (PdfDoc, below) passes through
// breakLongRuns: wherever MAX_UNBROKEN_CHARS characters go by without a place
// where a line can SURELY end, a line break is put in. "Surely" = a line break
// already there, or a space with a plain letter or digit (0-9 A-Z a-z) after it
// and any plain printable character except an opening bracket ( [ { before it
// (checked against pdfkit's own breaker for every such pair). One more
// exception: a "-" or "|" before the space counts only when the character
// before IT is plain too (or it starts the text) — after a Hebrew letter
// pdfkit's breaker keeps "letter, hyphen, space, next word" in one piece, so
// "\u05D0- a" over and over is one unbreakable word. Ordinary writing
// has such a space every few words, so it comes back the very same string — as
// does any text of MAX_UNBROKEN_CHARS characters or fewer, a web address
// included. A longer unbroken run only has a line end early once every
// MAX_UNBROKEN_CHARS characters; no character is added to what is printed.
const MAX_UNBROKEN_CHARS = 200;
const isPlainAlnum   = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);   // 0-9 A-Z a-z
const isBeforeABreak = (c) => c >= 33 && c <= 126 && c !== 40 && c !== 91 && c !== 123;                // ! to ~ except ( [ {
// the character before the space is "-" or "|" and what stands before THAT is not plain (space to ~)
const isHyphenAfterOther = (text, j) => (text.charCodeAt(j) === 45 || text.charCodeAt(j) === 124) && j > 0 && !(text.charCodeAt(j - 1) >= 32 && text.charCodeAt(j - 1) <= 126);
function breakLongRuns(text) {
  if (typeof text !== 'string' || text.length <= MAX_UNBROKEN_CHARS) return text;
  let out = '', from = 0, run = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // a place where a line can surely end: the count starts again
    if (c === 10 || (c === 32 && i > 0 && isBeforeABreak(text.charCodeAt(i - 1)) && isPlainAlnum(text.charCodeAt(i + 1)) && !isHyphenAfterOther(text, i - 1))) { run = 0; continue; }
    if (run >= MAX_UNBROKEN_CHARS) {
      // never between the two halves of one character (a surrogate pair)
      const insidePair = c >= 0xDC00 && c <= 0xDFFF && text.charCodeAt(i - 1) >= 0xD800 && text.charCodeAt(i - 1) <= 0xDBFF;
      if (!insidePair) { out += `${text.slice(from, i)}\n`; from = i; run = 0; }
    }
    run++;
  }
  return from === 0 ? text : out + text.slice(from);
}

// ─── No PDF longer than MAX_PDF_PAGES pages ──────────────────────────────────
//
// Every page stays in memory until the PDF is finished (the footer needs the
// page total) and the build runs in one go. A saved form is whatever a request
// sent — up to 2 MB — and one request could ask for tens of thousands of pages
// (measured 2026-12-29: 200,000 empty answers, a 600 KB request, ran a 512 MB
// process out of memory; a table of 1,000 column titles and 1,000 rows, 60 KB,
// did the same). A filled-in form is 10 to 30 pages and a whole family's case
// about 200. So:
//   - the document stops adding pages at MAX_PDF_PAGES: buildCasePdfBuffer
//     sets stopAtPages, the page that would pass it is refused with PAGE_LIMIT
//     (wherever it was asked for — our own page breaks or pdfkit's, inside a
//     long text), and the PDF is finished as it stands, with a line on its
//     first and last page saying so;
//   - pdfkit holds what is drawn on a page as thousands of small pieces (up to
//     0.35 MB a page for a page of table rows); when a page is left they are
//     joined into one — the same bytes in the PDF, a tenth of the memory.
const MAX_PDF_PAGES = 1000;
const PAGE_LIMIT = new Error('questionnaire PDF: page limit reached');
const CUT_SHORT_TEXT = `This PDF stops at page ${MAX_PDF_PAGES.toLocaleString('en-CA')} — the saved answers are too many to print. The saved answers file holds all of them.`;

/** The PDF document every questionnaire PDF is drawn on: all text it lays out is breakable (see above). */
class PdfDoc extends PDFDocument {
  text(text, ...rest) { return super.text(breakLongRuns(text), ...rest); }
  heightOfString(text, ...rest) { return super.heightOfString(breakLongRuns(text), ...rest); }
  addPage(...rest) {
    if (this.stopAtPages && this.bufferedPageRange().count >= this.stopAtPages) throw PAGE_LIMIT;
    const drawn = this.page && this.page.content;   // the page being left (none before the first)
    if (drawn && Array.isArray(drawn.buffer) && drawn.buffer.length > 1) drawn.buffer = [Buffer.concat(drawn.buffer)];
    return super.addPage(...rest);
  }
}

/** A text cut to `max` characters, "…" in place of the rest (never between the two halves of one character). The same string when it fits. */
function cutTo(text, max) {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xD800 && last <= 0xDBFF ? max - 1 : max)}…`;
}

// ─── Layout model (pure; exported for tests) ─────────────────────────────────
//
// Input:  saved fields [{ section, label, key, value }]
// Output: ordered blocks:
//   { type: 'part',   title }                                   — top-level part changed
//   { type: 'fields', title, rows: [{ label, value }] }         — plain sub-section
//   { type: 'table',  title, columns: [...], rows: [[cell,…]] } — dynamic table

const ROW_RE = /^(.*?)\s+[—–-]\s+Row\s+(\d+)\s*$/i;
// Dynamic-table cell keys carry the table id: the page saves each cell as
// "…-tbl-{tableId}-r{N}-{column}" (collectFields pass 2; also the shortened
// form of a key over 90 characters, which keeps that same tail). A table whose
// own id starts with "tbl-" therefore gives "…-tbl-tbl-{rest}-r{N}-…".
// Several tables can live under ONE section title (Relationship Story holds
// visits / friends / ceremonies; form 6's Employment History holds the jobs AND
// the vacations) — the id is what tells them apart. Until 2026-12-01 only the
// "-tbl-tbl-" shape was read, so tables with plain ids ("ma-employment" +
// "ma-vacation") were joined into one table whose shared columns overwrote each
// other. Group 1 marks the "tbl-" id shape, group 2 is the id: for that shape it
// is exactly what the old pattern read (the same id, the same sub-title).
// The row number may also END the key: a save from before 2026-08-19 cut every
// key at 90 characters, and when that cut falls right after "-r9-" (or "-r9")
// rows 1-9 still read the id while rows 10+ end in "-r10" (or "-r1") — still
// the same table, so they must read the same id or the table prints in two.
// (A cut that falls earlier leaves no row of that table with an id: all its
// rows then stay together, as before.)
const TABLE_ID_RE = /-tbl-(tbl-)?([a-z0-9-]+?)-r\d+(?:-|$)/i;
// Sizes no form page comes near (measured on the 23 form pages, 170 dynamic
// tables, 2026-12-29); past them a saved value is treated as below, so that no
// request can make the build take time or memory out of proportion to its size:
//   - a table cell's key is at most about 110 characters, the longest column
//     title 66, the widest table 9 columns;
//   - a table that would need more than MAX_TABLE_BOXES boxes (rows × columns)
//     prints as a plain list of the boxes that were saved, "Title — Row N"
//     each (1,000 column titles and 1,000 rows of one cell each are 2,000 saved
//     cells but a million boxes);
//   - a column title is printed up to MAX_COLUMN_TITLE_CHARS characters (it is
//     printed again for every row or page of its table).
const MAX_TABLE_BOXES = 20000;
const MAX_COLUMN_TITLE_CHARS = 1000;
const MAX_GRID_COLS = 8; // wider tables are rendered as records (one entry = label/value rows); the longest-word rule still guards legibility

function splitPath(section) {
  return clean(section || 'General').split(/\s*›\s*/).filter(Boolean);
}

function humanizeTableId(id) {
  return String(id || '').replace(/^(ma|sp|pa|rel|main|sponsor|applicant|dep|inv)-/, '')
    .split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// On a family member's copy of a section every id is prefixed with the member
// key ("spouse-dep-employment", "child-1-dep-vacation", "spouse-tbl-ma-travel"
// — deduplicateIds in the page script). For the sub-title only, that prefix
// (and a "tbl-" behind it) is dropped so the label reads "Employment", not
// "Spouse Dep Employment". The saved data does not say which page a table came
// from, and a table's OWN id may start with a member word ("sponsor-rel-table"
// on the main applicant's page must still read "Rel Table", not "Table"). So
// the prefix is dropped only when EVERY table sharing the title carries the
// same member prefix — what a member's copy looks like (deduplicateIds
// prefixes every id in it); a group that mixes prefixes keeps its ids whole.
const MEMBER_ID_PREFIX_RE = /^((?:primary|spouse|worker-spouse|sponsor|child|parent|sibling)(?:-\d+)?)-(?=[a-z0-9])/;
const memberPrefixOf = (id) => { const m = MEMBER_ID_PREFIX_RE.exec(String(id || '')); return m ? m[1] : null; };
function tableSubTitle(id, tblShape, memberPrefix = null) {
  if (tblShape) return humanizeTableId(id); // the "-tbl-tbl-" shape: unchanged
  let rest = String(id || '');
  if (memberPrefix && rest.startsWith(`${memberPrefix}-`)) rest = rest.slice(memberPrefix.length + 1).replace(/^tbl-/, '');
  return humanizeTableId(rest);
}

/**
 * A table cell's own table: { tableId, id, tblShape }, or null. `tableId` is the
 * id as the page had it ("tbl-rel-visits", "ma-employment"); `id` drops the
 * "tbl-" of that shape (the part the sub-title is made from).
 */
function parseTableId(key) {
  const k = String(key || '');
  // not a table cell's key (see MAX_TABLE_KEY_CHARS): the pattern is never run on it
  if (k.length > MAX_TABLE_KEY_CHARS) return null;
  const m = TABLE_ID_RE.exec(k);
  if (!m) return null;
  const tblShape = Boolean(m[1]);
  const id = m[2].toLowerCase();
  return { tableId: (tblShape ? 'tbl-' : '') + id, id, tblShape };
}

function buildLayoutModel(fields) {
  const blocks = [];
  let currentPart = null;
  let open = null; // the block currently being filled (fields or table)

  const flush = () => { if (open) { blocks.push(open); open = null; } };

  // Pre-2026-09-09 statutory placeholder pairs ("yes"/"no" option labels the
  // old engine saved for every row) print as ONE "not recorded" row, never as
  // an answer (Gauri 2026-09-04, point 02).
  const { fields: cleaned } = stripLegacyStatutoryPairs(fields || [], { keep: true });

  for (const f of cleaned) {
    const parts = splitPath(f.section);
    const label = clean(f.label || '(Untitled field)');
    const value = f.notRecorded ? NOT_RECORDED_TEXT : clean(f.value);
    const parsed = parseTableId(f.key);
    const tblShape = Boolean(parsed && parsed.tblShape);
    // the table's own id as the page had it ("tbl-rel-visits", "ma-employment") — what separates two tables
    const tableId = parsed ? parsed.tableId : '';
    // A table cell is a "… › Table" section, or a "Label — Row N" cell whose key
    // carries a table id (some forms keep table cells under the plain section).
    const isTable = parts[parts.length - 1].toLowerCase() === 'table' || (Boolean(tableId) && ROW_RE.test(label));
    if (parts[parts.length - 1].toLowerCase() === 'table') parts.pop();
    const part  = parts.length > 1 ? parts[0] : null;
    const title = (parts.length > 1 ? parts.slice(1) : parts).join(' › ') || 'General';

    if (part !== currentPart) { flush(); currentPart = part; if (part) blocks.push({ type: 'part', title: part }); }

    if (isTable) {
      const m = ROW_RE.exec(label);
      const col = m ? clean(m[1]) : label;
      const row = m ? parseInt(m[2], 10) : 1;
      if (!open || open.type !== 'table' || open.title !== title || open.tableId !== tableId) {
        flush();
        open = { type: 'table', title, tableId, tblShape, part, id: parsed ? parsed.id : '', columns: [], rows: [], keys: [], colIndex: new Map(), byRow: new Map() };
      }
      // Only the rows that HAVE a cell are held, by row number, and put in
      // order below (rows left empty were always dropped there). Until
      // 2026-12-29 every row up to the number was made here, so one label
      // "… — Row 100000000" took all the memory and the whole app down. The
      // column's place is looked up, not searched for (thousands of different
      // column titles took seconds).
      let ci = open.colIndex.get(col);
      if (ci === undefined) { ci = open.columns.length; open.columns.push(col); open.colIndex.set(col, ci); }
      let cells = open.byRow.get(row);
      if (!cells) { cells = new Map(); open.byRow.set(row, cells); }
      cells.set(ci, { value, key: String(f.key || ''), label });
    } else {
      if (!open || open.type !== 'fields' || open.title !== title) {
        flush();
        open = { type: 'fields', title, rows: [] };
      }
      open.rows.push({ label, value, key: String(f.key || '') });
    }
  }
  flush();

  // Saved field order can interleave parts (Main Applicant › … then Sponsor › …
  // then Main Applicant again). Regroup so each PART appears ONCE, in
  // first-seen order, with its sub-sections contiguous — one heading per part.
  // One list per part, joined at the end: blocks before any part heading come
  // first; a block goes to the part whose heading came last before it. (Until
  // 2026-12-01 this was done by inserting at remembered positions that were
  // never moved on after an insert, so with an order like Main Applicant ›
  // Spouse › Main Applicant › Spouse, the second Spouse block landed at the end
  // of the Main Applicant's part — a person's table under someone else's name.)
  const lead = [];
  const byPart = new Map(); // part title → [its 'part' block, …its blocks], first-seen order
  let cur = null;
  for (const b of blocks) {
    if (b.type === 'part') {
      cur = b.title;
      if (!byPart.has(cur)) byPart.set(cur, [b]);
      continue;
    }
    (cur ? byPart.get(cur) : lead).push(b);
  }
  // (one by one: 200,000 blocks spread into one push() call failed the build)
  blocks.length = 0;
  for (const b of lead) blocks.push(b);
  for (const list of byPart.values()) for (const b of list) blocks.push(b);

  // Normalise table rows to full column count; drop rows that are entirely empty.
  // When several tables share one section title, label each with its table name.
  // A "tbl-" id table keeps its historical rule (any table anywhere with the same
  // title). A plain-id table ("ma-employment") is labelled only when another
  // table shares its title within its OWN part (the part its section path
  // names — the Main Applicant's "Flagged Polling" table and the Spouse's are
  // different tables of different people), so a lone table keeps its plain
  // title exactly as before.
  const titleCount = new Map();
  const partTitleCount = new Map();
  const groupMember = new Map(); // part+title → the member prefix EVERY plain-id table there shares (else null)
  const partTitle = (b) => `${b.part == null ? '' : b.part}\u0000${b.title}`;
  for (const b of blocks) {
    if (b.type !== 'table') continue;
    titleCount.set(b.title, (titleCount.get(b.title) || 0) + 1);
    partTitleCount.set(partTitle(b), (partTitleCount.get(partTitle(b)) || 0) + 1);
    if (b.tblShape || !b.id) continue; // an id-less table gets no sub-title and says nothing about whose copy this is
    const g = partTitle(b), mp = memberPrefixOf(b.id);
    groupMember.set(g, groupMember.has(g) ? (groupMember.get(g) === mp ? mp : null) : mp);
  }
  for (const b of blocks) {
    if (b.type !== 'table') continue;
    const rowNumbers = [...b.byRow.keys()].sort((x, y) => x - y);
    if (rowNumbers.length * b.columns.length > MAX_TABLE_BOXES) {
      // more boxes than any real table: a plain list of the saved cells, in row order
      b.type = 'fields';
      b.rows = [];
      for (const n of rowNumbers) {
        const cells = b.byRow.get(n);
        for (const c of [...cells.keys()].sort((x, y) => x - y)) b.rows.push({ label: cells.get(c).label, value: cells.get(c).value, key: cells.get(c).key });
      }
      delete b.columns; delete b.keys;
    } else {
      const kept = [];
      for (const n of rowNumbers) {
        const cells = b.byRow.get(n);
        const full = b.columns.map((_, c) => (cells.has(c) ? cells.get(c).value : ''));
        if (full.some((c) => c !== '')) kept.push({ row: full, keys: b.columns.map((_, c) => (cells.has(c) ? cells.get(c).key : '')) });
      }
      b.rows = kept.map((k) => k.row);
      b.keys = kept.map((k) => k.keys);   // field keys per cell (staff flags are keyed by field key)
      b.columns = b.columns.map((c) => cutTo(c, MAX_COLUMN_TITLE_CHARS));
    }
    const shared = b.tblShape ? titleCount.get(b.title) > 1 : partTitleCount.get(partTitle(b)) > 1;
    const sub = b.id ? tableSubTitle(b.id, b.tblShape, b.tblShape ? null : groupMember.get(partTitle(b))) : '';
    if (shared && sub) b.title = `${b.title} · ${sub}`;
    delete b.tableId; delete b.id; delete b.tblShape; delete b.part; delete b.colIndex; delete b.byRow;
  }
  return blocks;
}

// ─── Page chrome ─────────────────────────────────────────────────────────────

function pageWidth(doc) { return doc.page.width - PAGE_MARGINS.left - PAGE_MARGINS.right; }

function drawRunningHeader(doc, ctx) {
  const left = PAGE_MARGINS.left, right = doc.page.width - PAGE_MARGINS.right, y = 24;
  doc.save();
  doc.font('Helvetica-Bold').fontSize(8).fillColor(NAVY)
     .text('TDOT IMMIGRATION', left, y, { lineBreak: false });
  const meta = [ctx.clientName, ctx.caseRef, ctx.memberLabel && ctx.memberLabel !== 'Primary Applicant' ? ctx.memberLabel : null, ctx.submitted ? (ctx.editedAt ? 'Submitted · edited after' : 'Submitted') : (ctx.statusUnknown ? 'Saved' : 'In progress')]
    .filter(Boolean).join('  ·  ');
  doc.font('Helvetica').fontSize(8).fillColor(TEXT_MUTED)
     .text(meta, left, y, { width: right - left, align: 'right', lineBreak: false });
  doc.moveTo(left, y + 14).lineTo(right, y + 14).lineWidth(0.5).strokeColor(RULE).stroke();
  doc.restore();
}

function drawFooter(doc, caseRef, pageNum, totalPages, generatedStr) {
  const { width, height } = doc.page;
  const y = height - 40, left = PAGE_MARGINS.left, innerW = width - PAGE_MARGINS.left - PAGE_MARGINS.right;
  doc.save();
  doc.fontSize(8).fillColor(TEXT_MUTED).font('Helvetica');
  doc.text(`Case ${caseRef}`, left, y, { width: innerW, align: 'left',   lineBreak: false });
  doc.text(`Page ${pageNum} of ${totalPages}`, left, y, { width: innerW, align: 'center', lineBreak: false });
  doc.text(`Generated ${generatedStr}`, left, y, { width: innerW, align: 'right',  lineBreak: false });
  doc.restore();
}

function ensureSpace(doc, needed, ctx) {
  if (doc.y + needed > doc.page.height - CONTENT_BOTTOM) {
    doc.addPage();
    drawRunningHeader(doc, ctx);
    doc.y = PAGE_MARGINS.top;
  }
}

// ─── Cover ───────────────────────────────────────────────────────────────────

function drawCoverBlock(doc, { formLabel, clientName, caseRef, memberLabel, completionPct, submittedAt, submitted = true, editedAt = null, statusUnknown = false, flagsUnavailable = false, blocks = [] }) {
  const leftX = PAGE_MARGINS.left, rightEdge = doc.page.width - PAGE_MARGINS.right, W = rightEdge - leftX;

  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(20).text('Client Questionnaire', leftX, PAGE_MARGINS.top, { lineBreak: false });
  doc.fillColor(TEXT_MUTED).font('Helvetica').fontSize(10).text(formLabel || 'Questionnaire', leftX, PAGE_MARGINS.top + 26, { width: W });
  let y = doc.y + 10;
  doc.moveTo(leftX, y).lineTo(rightEdge, y).lineWidth(1).strokeColor(ACCENT).stroke();
  y += 12;

  // Meta rows
  const rows = [
    ['Client',     clientName || '(Unknown)'],
    ['Case Ref',   caseRef],
  ];
  if (memberLabel && memberLabel !== 'Primary Applicant') rows.push(['Member', memberLabel]);
  rows.push(['Completion', `${Math.max(0, Math.min(100, Math.round(completionPct || 0)))}%`]);
  // A DRAFT save (client still working) must never read as a submission —
  // the same file is overwritten on every save, so the cover states the truth.
  if (submitted && editedAt) {
    // Submitted, then edited again by the client: newest content, honest status.
    rows.push(['Status', 'Submitted — edited after submission'], ['Submitted', formatTimestamp(submittedAt)], ['Last saved', formatTimestamp(editedAt)]);
  } else if (submitted) {
    rows.push(['Status', 'Submitted'], ['Submitted', formatTimestamp(submittedAt)]);
  } else if (statusUnknown) {
    // On-demand staff export where per-form submission cannot be confirmed
    // (per-member stamp on a two-form case): say what is known, no more.
    rows.push(['Status', 'Saved — submission status not confirmed for this form'], ['Last saved', formatTimestamp(submittedAt)]);
  } else {
    rows.push(['Status', 'In progress — not yet submitted'], ['Last saved', formatTimestamp(submittedAt)]);
  }
  if (flagsUnavailable) rows.push(['Officer notes', 'could not be loaded at export time — see the review page']);
  for (const [label, value] of rows) {
    doc.font('Helvetica').fontSize(10);
    const h = Math.max(doc.heightOfString(value, { width: W - 96 }), 12);
    doc.fillColor(TEXT_MUTED).font('Helvetica-Bold').fontSize(10).text(label, leftX, y, { width: 90, lineBreak: false });
    doc.fillColor(TEXT_BODY).font('Helvetica').fontSize(10).text(value, leftX + 96, y, { width: W - 96 });
    y += h + 5;
  }

  // Contents — parts and sub-sections, so a consultant can scan to what they need.
  const parts = blocks.filter((b) => b.type === 'part');
  if (blocks.length) {
    y += 14;
    doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(10).text('Contents', leftX, y, { lineBreak: false });
    y += 18;
    const lines = [];
    const describe = (b) => b.type === 'table'
      ? `${b.title}  (table · ${b.rows.length ? `${b.rows.length} ${b.rows.length === 1 ? 'row' : 'rows'}` : 'no entries'})`
      : b.title;
    if (parts.length) {
      let cur = null;
      for (const b of blocks) {
        if (b.type === 'part') { cur = b.title; lines.push({ text: b.title, indent: 0, bold: true }); }
        else lines.push({ text: describe(b), indent: cur ? 14 : 0, bold: false });
      }
    } else {
      for (const b of blocks) lines.push({ text: describe(b), indent: 0, bold: false });
    }
    for (const l of lines) {
      if (y > doc.page.height - CONTENT_BOTTOM - 14) break; // keep the cover to one page
      doc.fillColor(l.bold ? TEXT_BODY : TEXT_MUTED).font(l.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9)
         .text(l.text, leftX + l.indent, y, { width: W - l.indent, lineBreak: false });
      y += 13;
    }
  }
  doc.y = y + 8;
}

// ─── Body blocks ─────────────────────────────────────────────────────────────

function drawPartHeading(doc, title, ctx) {
  ensureSpace(doc, 46, ctx);
  const leftX = PAGE_MARGINS.left, W = pageWidth(doc), y = doc.y + 6;
  doc.save();
  doc.rect(leftX, y, 4, 20).fill(ACCENT);
  doc.restore();
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(14).text(title, leftX + 12, y + 2, { width: W - 12, lineBreak: false });
  doc.y = y + 30;
}

// `keepWith` = the height of what must print right under the heading (a
// table's column header and first row): the heading moves to the next page
// with it rather than stand alone at the foot of a page.
const HEADING_H = 26; // the band (20) + the gap under it (6)
const KEEP_WITH_MAX = 160; // never ask for more than this, so a tall first row cannot force a page that is almost empty
function drawSectionHeading(doc, title, ctx, keepWith = 0) {
  ensureSpace(doc, Math.max(40, HEADING_H + Math.min(keepWith, KEEP_WITH_MAX)), ctx);
  const leftX = PAGE_MARGINS.left, W = pageWidth(doc), y = doc.y, h = 20;
  doc.save();
  doc.rect(leftX, y, W, h).fill(BAND);
  doc.restore();
  doc.fillColor(TEXT_BODY).font('Helvetica-Bold').fontSize(9.5)
     .text(title, leftX + 8, y + 5.5, { width: W - 16, lineBreak: false });
  doc.y = y + h + 6;
}

// Built-in PDF fonts (WinAnsi) have no flag glyph — plain-text markers only.
const flagNote = (flag) => (flag ? `Officer note: ${clean(flag.comment) || '(flagged for correction)'}` : '');

function drawFieldRow(doc, label, value, ctx, zebra, flag = null) {
  const leftX = PAGE_MARGINS.left, rightEdge = doc.page.width - PAGE_MARGINS.right;
  const valueX = leftX + LABEL_W + 10, valueW = rightEdge - valueX - 6;
  const hasValue = Boolean(value);
  const shown = hasValue ? value : '—';
  const note = flagNote(flag);

  doc.font('Helvetica').fontSize(9);
  const labelH = doc.heightOfString(label, { width: LABEL_W - 12, lineGap: 1.5 });
  doc.font('Helvetica').fontSize(10);
  let valueH = doc.heightOfString(shown, { width: valueW, lineGap: 1.5 });
  if (note) { doc.font('Helvetica-Oblique').fontSize(8.5); valueH += doc.heightOfString(note, { width: valueW }) + 3; }
  const rowH = Math.max(labelH, valueH) + 8;
  ensureSpace(doc, rowH, ctx);

  const y0 = doc.y;
  if (zebra) { doc.save(); doc.rect(leftX, y0 - 2, rightEdge - leftX, rowH).fill(ZEBRA); doc.restore(); }
  if (flag) { doc.save(); doc.rect(leftX, y0 - 2, 3, rowH).fill(FLAG_TEXT); doc.restore(); }
  doc.fillColor(TEXT_MUTED).font('Helvetica').fontSize(9).text(label, leftX + 6, y0 + 2, { width: LABEL_W - 12, lineGap: 1.5 });
  doc.fillColor(hasValue ? TEXT_BODY : TEXT_MUTED).font('Helvetica').fontSize(10)
     .text(shown, valueX, y0 + 1, { width: valueW, lineGap: 1.5 });
  if (note) {
    doc.fillColor(FLAG_TEXT).font('Helvetica-Oblique').fontSize(8.5).text(note, valueX, doc.y + 2, { width: valueW });
  }
  doc.y = y0 + rowH;
}

// Column widths: every column gets at least its longest single WORD (so
// "PUDUCHERRY" never breaks into "PUDUCH / ERRY"), the remaining width is
// shared in proportion to content length. Returns null when even the
// word-minimums cannot fit — the caller then uses the record layout.
function tableColumnWidths(doc, columns, rows, totalW) {
  const longestWord = (s, font, size) => {
    doc.font(font).fontSize(size);
    // (word by word: 200,000 words spread into one Math.max() call failed the build)
    let widest = 0;
    for (const w of String(s || '').split(/\s+/)) widest = Math.max(widest, doc.widthOfString(w));
    return widest;
  };
  const fullWidth = (s, font, size) => { doc.font(font).fontSize(size); return doc.widthOfString(String(s || '')); };
  const need = columns.map((c, i) => {
    let w = longestWord(c, 'Helvetica-Bold', 8.5);
    for (const r of rows) w = Math.max(w, longestWord(r[i], 'Helvetica', 9));
    return Math.min(w, 220) + 10;   // a single very long token (an email) may still wrap
  });
  const want = columns.map((c, i) => {
    let w = fullWidth(c, 'Helvetica-Bold', 8.5) + 12;
    for (const r of rows) w = Math.max(w, Math.min(fullWidth(r[i], 'Helvetica', 9) + 12, 200));
    return Math.max(need[i], w);
  });
  const needSum = need.reduce((a, b) => a + b, 0);
  if (needSum > totalW) return null;
  const extra = totalW - needSum;
  const growth = want.map((w, i) => w - need[i]);
  const gsum = growth.reduce((a, b) => a + b, 0) || 1;
  return need.map((n, i) => n + extra * (growth[i] / gsum));
}

function tableHeaderHeight(doc, columns, widths) {
  doc.font('Helvetica-Bold').fontSize(8.5);
  let h = 0;
  columns.forEach((c, i) => { h = Math.max(h, doc.heightOfString(c, { width: widths[i] - 8 })); });
  return h + 8;
}

// The text each grid cell prints ("[!] " marks a flagged cell) and the row's height.
function gridRowText(doc, row, ri, block, widths, flags) {
  doc.font('Helvetica').fontSize(9);
  const cellText = row.map((cell, i) => (flags[(block.keys[ri] || [])[i]] ? '[!] ' : '') + (cell || '—'));
  let h = 0;
  cellText.forEach((t, i) => { h = Math.max(h, doc.heightOfString(t, { width: widths[i] - 8, lineGap: 1 })); });
  return { cellText, h: h + 8 };
}

function drawTableHeader(doc, columns, widths, ctx) {
  const leftX = PAGE_MARGINS.left, W = pageWidth(doc);
  const h = tableHeaderHeight(doc, columns, widths);
  ensureSpace(doc, h + 24, ctx);
  const y = doc.y;
  doc.save(); doc.rect(leftX, y, W, h).fill(TABLE_HEAD); doc.restore();
  let x = leftX;
  columns.forEach((c, i) => {
    doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(8.5).text(c, x + 4, y + 4, { width: widths[i] - 8 });
    x += widths[i];
  });
  doc.y = y + h;
}

// Wide tables (more columns than fit legibly) → one "Entry N" block per row,
// label / value lines: readable, and each line copies as "Label   value".
function drawRecords(doc, block, ctx, flags) {
  block.rows.forEach((row, ri) => {
    ensureSpace(doc, 40, ctx);
    doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(9)
       .text(`Entry ${ri + 1}`, PAGE_MARGINS.left + 6, doc.y + 2, { lineBreak: false });
    doc.y += 16;
    block.columns.forEach((col, i) => drawFieldRow(doc, col, row[i], ctx, i % 2 === 1, flags[(block.keys[ri] || [])[i]] || null));
    doc.y += 6;
  });
  doc.y += 4;
}

// How a table prints: 'empty', 'records' (one "Entry N" block per row) or
// 'grid' (with its column widths). Over MAX_GRID_COLS columns, or words too
// long for the page width, or a column header taller than MAX_HEADER_H, →
// records. (The header is printed again at the top of every page of its grid:
// one taller than the page left no room for a row, so every row took pages of
// its own — a 100,000-character title with 1,000 rows made 17,000 pages. The
// tallest header the form pages' own titles can make is 99 pt, whatever the
// cells hold — measured, and pinned in test/craftedQuestionnaireSaveRealForms.test.js.)
const MAX_HEADER_H = 330; // half the height a page gives the answers
function tableLayout(doc, block) {
  if (!block.rows.length) return { kind: 'empty' };
  if (block.columns.length > MAX_GRID_COLS) return { kind: 'records' };
  const widths = tableColumnWidths(doc, block.columns, block.rows, pageWidth(doc));
  if (!widths || tableHeaderHeight(doc, block.columns, widths) > MAX_HEADER_H) return { kind: 'records' };
  return { kind: 'grid', widths };
}

function drawTable(doc, block, ctx, flags = {}) {
  const layout = tableLayout(doc, block);
  // keep the heading on the page of what follows it: the "no entries" line, the
  // first entry's label and first line, or the column header and the first row
  const keepWith = layout.kind === 'empty' ? 16
    : layout.kind === 'records' ? 40
    // (drawTableHeader itself asks for header + 24)
    : tableHeaderHeight(doc, block.columns, layout.widths) + Math.max(24, gridRowText(doc, block.rows[0], 0, block, layout.widths, flags).h);
  drawSectionHeading(doc, block.title, ctx, keepWith);
  if (layout.kind === 'empty') {
    doc.fillColor(TEXT_MUTED).font('Helvetica-Oblique').fontSize(9).text('— no entries —', PAGE_MARGINS.left + 6, doc.y, { lineBreak: false });
    doc.y += 16;
    return;
  }
  if (layout.kind === 'records') return drawRecords(doc, block, ctx, flags);
  const leftX = PAGE_MARGINS.left, W = pageWidth(doc);
  const { widths } = layout;
  drawTableHeader(doc, block.columns, widths, ctx);

  const notes = []; // flagged cells → listed under the table
  block.rows.forEach((row, ri) => {
    row.forEach((cell, i) => {
      const flag = flags[(block.keys[ri] || [])[i]];
      if (flag) notes.push(`Officer note — Entry ${ri + 1} · ${block.columns[i]}: ${clean(flag.comment) || '(flagged for correction)'}`);
    });
    const { cellText, h } = gridRowText(doc, row, ri, block, widths, flags);
    if (doc.y + h > doc.page.height - CONTENT_BOTTOM) {
      doc.addPage(); drawRunningHeader(doc, ctx); doc.y = PAGE_MARGINS.top;
      drawTableHeader(doc, block.columns, widths, ctx);   // repeat the header after a break
    }
    const y = doc.y;
    if (ri % 2 === 1) { doc.save(); doc.rect(leftX, y, W, h).fill(ZEBRA); doc.restore(); }
    let x = leftX;
    row.forEach((cell, i) => {
      const flagged = Boolean(flags[(block.keys[ri] || [])[i]]);
      doc.fillColor(flagged ? FLAG_TEXT : (cell ? TEXT_BODY : TEXT_MUTED)).font('Helvetica').fontSize(9)
         .text(cellText[i], x + 4, y + 4, { width: widths[i] - 8, lineGap: 1 });
      x += widths[i];
    });
    doc.moveTo(leftX, y + h).lineTo(leftX + W, y + h).lineWidth(0.25).strokeColor(RULE).stroke();
    doc.y = y + h;
  });
  for (const n of notes) {
    ensureSpace(doc, 14, ctx);
    doc.fillColor(FLAG_TEXT).font('Helvetica-Oblique').fontSize(8.5).text(n, leftX + 6, doc.y + 3, { width: W - 12 });
    doc.y += 2;
  }
  doc.y += 10;
}

// ─── Build PDF buffer from field data ────────────────────────────────────────

/**
 * Render ONE form (cover + body) into an open document. `first` = the
 * document's first page is still blank (no addPage before the cover).
 */
// Flags whose field never made it into the rendered model (e.g. a cell of an
// all-empty table row, or a key the form no longer has) — never dropped silently.
function drawUnmatchedFlags(doc, flags, modelKeys, ctx) {
  const left = Object.keys(flags).filter((k) => !modelKeys.has(k) && flags[k] && typeof flags[k] === 'object');
  if (!left.length) return;
  drawSectionHeading(doc, 'Officer notes on fields not shown above', ctx);
  for (const k of left) {
    const f = flags[k];
    const where = [clean(f.section), clean(f.label) || k].filter(Boolean).join(' › ');
    ensureSpace(doc, 16, ctx);
    doc.fillColor(FLAG_TEXT).font('Helvetica-Oblique').fontSize(8.5)
       .text(`${where}: ${clean(f.comment) || '(flagged for correction)'}`, PAGE_MARGINS.left + 6, doc.y + 2, { width: pageWidth(doc) - 12 });
    doc.y += 3;
  }
  doc.y += 8;
}

// The member's name is printed on every page (the running header) and on the
// cover, and on a save it is whatever the request said: 300,000 characters of
// it, or 900,000 line ends, made thousands of pages. It is printed on ONE line
// (a line end in it becomes a space; nothing else is touched, so a name is
// printed exactly as before) and up to MAX_MEMBER_LABEL_CHARS characters — the
// app's own labels are a role ("First parent (principal applicant)") or a
// person's name.
const MAX_MEMBER_LABEL_CHARS = 1000;
function memberLabelText(label) {
  if (!label) return label;
  return cutTo(String(label).replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, ' '), MAX_MEMBER_LABEL_CHARS);
}

function renderFormInto(doc, form, base, first) {
  const blocks = buildLayoutModel(form.fields);
  const memberLabel = memberLabelText(form.memberLabel);
  const flags  = form.flags && typeof form.flags === 'object' ? form.flags : {};
  const modelKeys = new Set();
  for (const b of blocks) {
    if (b.type === 'fields') b.rows.forEach((r) => modelKeys.add(r.key));
    if (b.type === 'table') (b.keys || []).forEach((row) => row.forEach((k) => modelKeys.add(k)));
  }
  const submitted = form.submitted !== undefined ? Boolean(form.submitted) : true;
  const ctx = { clientName: base.clientName, caseRef: base.caseRef, memberLabel, submitted,
                editedAt: submitted ? (form.editedAt || null) : null, statusUnknown: !submitted && Boolean(form.statusUnknown) };
  if (!first) doc.addPage();
  drawRunningHeader(doc, ctx);
  drawCoverBlock(doc, { formLabel: form.formLabel, clientName: base.clientName, caseRef: base.caseRef, memberLabel,
    completionPct: form.completionPct, submittedAt: form.submittedAt, submitted, editedAt: ctx.editedAt, statusUnknown: ctx.statusUnknown,
    flagsUnavailable: Boolean(form.flagsUnavailable), blocks });
  if (!blocks.length) {
    doc.fillColor(TEXT_MUTED).font('Helvetica-Oblique').fontSize(10).text('No responses were recorded.', { width: pageWidth(doc) });
    drawUnmatchedFlags(doc, flags, modelKeys, ctx);
    return;
  }
  // Body starts on a fresh page so the cover/contents stay clean.
  doc.addPage(); drawRunningHeader(doc, ctx); doc.y = PAGE_MARGINS.top;
  for (const b of blocks) {
    if (b.type === 'part') { drawPartHeading(doc, b.title, ctx); continue; }
    if (b.type === 'table') { drawTable(doc, b, ctx, flags); continue; }
    drawSectionHeading(doc, b.title, ctx);
    b.rows.forEach((r, i) => drawFieldRow(doc, r.label, r.value, ctx, i % 2 === 1, flags[r.key] || null));
    doc.y += 8;
  }
  drawUnmatchedFlags(doc, flags, modelKeys, ctx);
}

/**
 * One PDF holding one or more forms (a whole case: every member / form slot),
 * each with its own cover; page numbers run across the document.
 * forms: [{ formLabel, memberLabel, completionPct, submittedAt, fields, submitted, editedAt, statusUnknown, flags }]
 */
function buildCasePdfBuffer({ clientName, caseRef, forms }) {
  return new Promise((resolve, reject) => {
    try {
      if (!Array.isArray(forms) || !forms.length) throw new Error('buildCasePdfBuffer: no forms');
      const first = forms[0];
      const doc = new PdfDoc({
        size: 'LETTER', margins: PAGE_MARGINS, bufferPages: true,
        info: {
          Title:    forms.length === 1
            ? `Questionnaire — ${caseRef}${first.memberLabel ? ' — ' + memberLabelText(first.memberLabel) : ''}`
            : `Questionnaire — ${caseRef} — ${forms.length} forms`,
          Author:   'TDOT Immigration',
          Subject:  forms.length === 1 ? (first.formLabel || 'Client Questionnaire') : 'Client Questionnaire',
          Keywords: `questionnaire, ${caseRef}`,
        },
      });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // The answers are drawn up to MAX_PDF_PAGES pages (see there); what is drawn by then is the PDF.
      let cutShort = false;
      doc.stopAtPages = MAX_PDF_PAGES;
      try { forms.forEach((form, i) => renderFormInto(doc, form, { clientName, caseRef }, i === 0)); }
      catch (err) { if (err !== PAGE_LIMIT) throw err; cutShort = true; }
      doc.stopAtPages = 0;

      const generatedStr = formatTimestamp();
      const range = doc.bufferedPageRange();
      if (cutShort) {
        // said on the first page and on the last, in the band between the running header and the answers
        for (const i of [range.start, range.start + range.count - 1]) {
          doc.switchToPage(i);
          doc.save();
          doc.font('Helvetica-Bold').fontSize(8).fillColor(FLAG_TEXT).text(CUT_SHORT_TEXT, PAGE_MARGINS.left, 46, { lineBreak: false });
          doc.restore();
        }
      }
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        drawFooter(doc, caseRef, i - range.start + 1, range.count, generatedStr);
      }
      doc.end();
    } catch (err) { reject(err); }
  });
}

/** One-form PDF (the save/submit path). */
function buildPdfBuffer({ clientName, caseRef, formLabel, memberLabel, completionPct, submittedAt, fields, submitted = true, editedAt = null, flags = null, statusUnknown = false }) {
  return buildCasePdfBuffer({ clientName, caseRef, forms: [{ formLabel, memberLabel, completionPct, submittedAt, fields, submitted, editedAt, flags, statusUnknown }] });
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Generate the PDF and save it to OneDrive. Fire-and-forget from the caller:
 * errors are caught and logged here so a save/submit never fails because of
 * PDF trouble. `submitted` (default true) picks the cover wording.
 */
async function generateAndSaveSubmissionPdf(params) {
  const { clientName, caseRef, formKey, formLabel, memberLabel, completionPct, submittedAt } = params;
  const submitted = params.submitted !== undefined ? !!params.submitted : true;
  let { fields } = params;

  if (!clientName || !caseRef || !formKey) {
    console.warn('[QPdf] Missing clientName/caseRef/formKey — skipping PDF generation');
    return;
  }
  try {
    if (submitted) await _draftOutOfTheWay(`${caseRef}|${formKey}`);
    if (!Array.isArray(fields)) {
      const read = () => oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: `questionnaire-${caseRef}-${formKey}.json` });
      // one retry: a single storage blip must not lose the PDF (a waiting draft is asked for only once)
      const jsonBuf = await read().catch(() => new Promise((r) => setTimeout(r, 350)).then(read));
      if (!jsonBuf) { console.warn(`[QPdf] No JSON found for ${caseRef}/${formKey} — skipping PDF`); return; }
      const parsed = JSON.parse(jsonBuf.toString('utf8'));
      fields = Array.isArray(parsed) ? parsed : (parsed.fields || []);
    }
    const buffer = await buildPdfBuffer({
      clientName, caseRef, formLabel, memberLabel, completionPct,
      submittedAt: submittedAt || new Date().toISOString(), fields, submitted,
    });
    const filename = `questionnaire-${caseRef}-${formKey}.pdf`;
    await oneDrive.uploadFile({ clientName, caseRef, category: QUESTIONNAIRE_SUBFOLDER, filename, buffer, mimeType: 'application/pdf' });
    console.log(`[QPdf] Saved ${submitted ? 'submission' : 'draft'} PDF → ${filename} (${buffer.length} bytes, ${fields.length} fields)`);
  } catch (err) {
    console.warn(`[QPdf] PDF generation/upload failed for ${caseRef}/${formKey}: ${err.message}`);
  }
}

/**
 * DRAFT PDFs on every save (user request 2026-08-29): the SAME file
 * questionnaire-{caseRef}-{formKey}.pdf is overwritten, so staff always see
 * one current PDF per form (no version clutter; OneDrive keeps history).
 *
 * Trigger policy — the autosave fires every 60s while the client types, so a
 * PDF per autosave would churn hundreds of overwrites per session. Instead:
 *   - a MANUAL "Save Progress" (or submit) regenerates immediately, and
 *   - autosaves are THROTTLED per form: the first autosave in a window
 *     schedules one PDF DRAFT_PDF_THROTTLE_MS later, built from the answers
 *     file as it stands when it fires; later autosaves in the window just
 *     refresh its details (completion, time). A manual save flushes and
 *     cancels the pending one.
 * The answers themselves are NOT held while a PDF waits: every save is in the
 * file before it is scheduled here, and the generator reads the file when it is
 * given no fields. (Until 2026-12-29 they were: ten 2 MB autosaves of ten forms
 * held 458 MB for five minutes, thirty ran a 1 GB process out of memory.)
 * Fire-and-forget: never throws, never blocks the JSON save (the truth).
 */
const DRAFT_PDF_THROTTLE_MS = (() => {
  const n = Number(process.env.DRAFT_PDF_THROTTLE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 5 * 60 * 1000;
})();
const _draftPending = new Map(); // "caseRef|formKey" → { timer, params (without the answers) }
const _draftRunning = new Map(); // "caseRef|formKey" → the draft PDF being made now
/**
 * A submission PDF replaces the draft, never the other way round: both have the
 * same file name, and until 2026-12-29 a draft still waiting from an autosave
 * came minutes after the submission and put its "In progress — not yet
 * submitted" cover over it. The waiting draft is dropped; one being made at this
 * moment is let finish first (but never waited for longer than 30 s).
 */
async function _draftOutOfTheWay(key) {
  const pending = _draftPending.get(key);
  if (pending) { clearTimeout(pending.timer); _draftPending.delete(key); }
  const running = _draftRunning.get(key);
  if (!running) return;
  let timer;
  await Promise.race([running, new Promise((r) => { timer = setTimeout(r, 30_000); })]);
  clearTimeout(timer);
}

function scheduleDraftPdf(params, { immediate = false } = {}) {
  const key = `${params.caseRef}|${params.formKey}`;
  // Called via module.exports so tests can stub the generator.
  const run = (p) => {
    const made = module.exports.generateAndSaveSubmissionPdf({ ...p, submitted: false, submittedAt: p.savedAt || new Date().toISOString() })
      .catch((err) => console.warn(`[QPdf] draft PDF failed for ${key}: ${err.message}`))
      .then(() => { if (_draftRunning.get(key) === made) _draftRunning.delete(key); });
    _draftRunning.set(key, made);
    return made;
  };
  const pending = _draftPending.get(key);
  if (immediate) {
    if (pending) { clearTimeout(pending.timer); _draftPending.delete(key); }
    return run(params);
  }
  const waiting = { ...params, fields: undefined };   // read from the file when the PDF is made
  if (pending) { pending.params = waiting; return; }   // keep the window, refresh the details
  const timer = setTimeout(() => {
    const p = _draftPending.get(key);
    _draftPending.delete(key);
    if (p) run(p.params);
  }, DRAFT_PDF_THROTTLE_MS);
  if (timer.unref) timer.unref();
  _draftPending.set(key, { timer, params: waiting });
}

// ─── One-time regeneration from the JSON truth files (admin-driven) ──────────

const MEMBERS_PREFIX   = 'questionnaire-members-';
// Until the draft-PDF-on-save policy went live (5c2c4dc, deployed 2026-09-02
// 10:42 UTC) a questionnaire PDF was ONLY ever written by a submission — so a
// PDF last modified before that moment is per-form proof of submission.
const LEGACY_PDF_CUTOFF_MS = Date.parse('2026-09-02T10:42:00Z');
const RECENT_WINDOW_MS = 15 * 60 * 1000;   // a form saved this recently may have a live client on it → skip, re-run later
const MONTHS_RE        = '(January|February|March|April|May|June|July|August|September|October|November|December)';
const formTitleFromFile = (file) => String(file || '')
  .replace(/\.html?$/i, '')
  .replace(/^\d+\.\s*/, '')
  .replace(/\s*-\s*Questionnaire?.*$/i, '')
  .replace(new RegExp(`\\s*-\\s*${MONTHS_RE}\\s+\\d{4}\\s*$`, 'i'), '')
  .trim();
const escapeRe = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A CLIENT answer: prefill-seeded values (source:'prefill' / prefill__ keys) are not answers.
const isPrefill      = (f) => Boolean(f) && (f.source === 'prefill' || String(f.key || '').startsWith('prefill__'));
const isClientAnswer = (f) => Boolean(f) && !isPrefill(f) && String(f.value == null ? '' : f.value).trim() !== '';

/** Normalise a stored form key. Legacy bare "additional" = the primary member's additional slot. */
function splitFormKey(formKey) {
  const k = String(formKey || '');
  if (/^additional$/i.test(k)) return { formKey: 'primary-additional', memberKey: 'primary', isAdditional: true };
  const isAdditional = /-additional$/i.test(k);
  return { formKey: k, memberKey: k.replace(/-additional$/i, ''), isAdditional };
}

/**
 * Submission evidence from the case's Monday Updates (plain-text bodies).
 * Two audit-comment shapes exist (htmlQuestionnaireService.markSubmitted /
 * markAllSubmitted):
 *   single form:  "📋 Questionnaire Submitted … Staff Review Link: …/review?formKey=<formKey>"
 *   batch:        "📋 Questionnaire Submitted (N members) … Members submitted:\n  • <label>: <pct>% …"
 * @param {Array<{ body: string, createdAt?: string }>|null|undefined} updates — null/undefined = not fetched
 * @returns {{ exact: Map<string, string|null>, batches: Array<{ labels: string[], createdAt: string|null }>, count: number }|null}
 */
function parseSubmissionUpdates(updates) {
  if (!Array.isArray(updates)) return null;
  const exact = new Map(), batches = [];
  let count = 0;
  for (const u of updates) {
    const body = String((u && u.body) || '').trim();
    // Anchor on the audit-comment prefix: a staff note that merely mentions
    // "questionnaire submitted" and carries a review link is NOT evidence.
    if (!/^(📋\s*)?Questionnaire Submitted\b/.test(body)) continue;
    count++;
    const createdAt = (u && u.createdAt) || null;
    if (/Questionnaire Submitted\s*\(\d+\s+members?\)/i.test(body)) {
      const labels = [];
      const re = /•\s*([^:<\n]+?):\s*\d+%/g;
      let m;
      while ((m = re.exec(body))) labels.push(m[1].trim());
      batches.push({ labels, createdAt });
      continue;
    }
    const km = /review\?formKey=([^\s&"'<>]+)/i.exec(body);
    if (!km) continue;
    let key;
    try { key = decodeURIComponent(km[1]); } catch (_) { key = km[1]; }
    key = splitFormKey(key).formKey;
    const prev = exact.get(key);
    if (!exact.has(key) || (createdAt && (!prev || createdAt > prev))) exact.set(key, createdAt);
  }
  return { exact, batches, count };
}

/**
 * Decide whether ONE stored form was submitted. Pure.
 * Precedence — and ambiguity NEVER resolves to "submitted":
 *   1. an exact per-form audit comment (review?formKey=<this form>)        → submitted
 *   1b. a PDF written before the draft-PDF policy (submission-only era)     → submitted
 *   2. a batch comment naming this member — only if the case has a single
 *      form slot (with an additional slot, which page was batch-submitted is unknown)
 *   3. the member's manifest submittedAt — same single-slot condition (the
 *      stamp is per member, set by whichever slot was submitted)
 *   4. Q Completion Status "Done" alone is never evidence for a form: with a
 *      manifest the unstamped member is a draft; without one → uncertain
 *   5. otherwise: draft
 * @returns {{ submitted: boolean, via: string, submittedAt?: string|null, uncertain?: boolean }}
 */
/** The member's name on a cover: the manifest label, named for the case (a Super Visa's "Second parent"). */
function memberShown(member, memberKey, caseType, caseSubType) {
  const shown = member ? require('../utils/familyRoleLabels').decorateMembers(caseType, [member], caseSubType)[0].label : '';
  return shown || (memberKey === 'primary' ? 'Primary Applicant' : memberKey);
}

function decideSubmission({ formKey, memberKey, member, manifestExists, hasAdditionalSlot, evidence, caseDone, savedAt, legacyPdfAt = null }) {
  const stamp = (member && member.submittedAt) || null;
  if (evidence && evidence.exact.has(formKey)) {
    return { submitted: true, via: 'update-exact', submittedAt: evidence.exact.get(formKey) || stamp || savedAt || null };
  }
  if (legacyPdfAt) return { submitted: true, via: 'legacy-pdf', submittedAt: legacyPdfAt };   // per-form proof (see LEGACY_PDF_CUTOFF_MS)
  const label = (member && member.label) || (memberKey === 'primary' ? 'Primary Applicant' : null);
  const batch = evidence && label
    ? evidence.batches.find((b) => b.labels.some((l) => l.toLowerCase() === label.toLowerCase()))
    : null;
  if (batch) {
    if (!hasAdditionalSlot) return { submitted: true, via: 'update-batch', submittedAt: batch.createdAt || stamp || savedAt || null };
    return { submitted: false, via: 'ambiguous-batch', uncertain: true };
  }
  if (stamp) {
    if (!hasAdditionalSlot) return { submitted: true, via: 'manifest', submittedAt: stamp };
    return { submitted: false, via: 'ambiguous-manifest', uncertain: true };
  }
  if (caseDone) {
    // "Done" is written only after a submission — but WHICH forms is unknown.
    // With a manifest, a member lacking a stamp (e.g. added later) is a draft.
    // Without a manifest there is nothing per member to lean on → uncertain.
    return manifestExists ? { submitted: false, via: 'draft-despite-done' } : { submitted: false, via: 'ambiguous-done', uncertain: true };
  }
  return { submitted: false, via: 'none' };
}

/**
 * Regenerate the PDF of EVERY saved form of one case from its JSON truth
 * file (layout refresh; run by an admin over the portfolio).
 *
 * Reads: the case's Questionnaire folder listing, each form JSON, the members
 * manifest (read directly — loadMembers would seed + WRITE a manifest when
 * absent). The ONLY write is the overwrite of questionnaire-{caseRef}-{formKey}.pdf,
 * and only when dryRun === false. Never touches JSON, manifest, Monday, email.
 *
 * Skips (all reported with a reason, never written): forms with no CLIENT
 * answer, forms with no existing PDF (unless createMissing), forms saved
 * within RECENT_WINDOW_MS (a client may be on it), members missing from an
 * existing manifest, and forms whose submission status is ambiguous.
 * Per-form failures are recorded (action 'failed') and the case continues.
 * In dry-run the PDF is still BUILT (not uploaded) so render errors surface.
 */
async function regenerateCasePdfs({ clientName, caseRef, formFiles = null, caseType = '', caseSubType = '', qCompletionStatus = '', updates = null, updatesTruncated = false,
                                    skipKeys = [], dryRun = true, createMissing = false, editedAfterSubmission = 'skip', now = Date.now() }) {
  if (!clientName || !caseRef) throw new Error('clientName and caseRef are required');
  const write = dryRun === false;
  const files = await oneDrive.listFiles({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER });
  const byName = new Map(files.map((f) => [f.name, f]));
  const re = new RegExp(`^questionnaire-${escapeRe(caseRef)}-(.+)\\.json$`, 'i');
  const forms = [];
  for (const f of files) {
    const m = re.exec(f.name);
    if (!m) continue;
    const storedKey = m[1];
    if (/-flags$/i.test(storedKey)) continue;              // staff correction flags sidecar
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(storedKey)) continue; // not a form key we ever write
    forms.push({ storedKey, filename: f.name, lastModified: f.lastModifiedDateTime || null });
  }

  let members = [], manifestExists = false;
  const manifestBuf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: `${MEMBERS_PREFIX}${caseRef}.json` });
  if (manifestBuf) {
    let d;
    try { d = JSON.parse(manifestBuf.toString('utf8')); }
    catch (_) { throw new Error(`members manifest for ${caseRef} is not valid JSON — nothing regenerated for this case`); }
    if (Array.isArray(d.members)) { members = d.members; manifestExists = members.length > 0; }
  }
  const caseDone = String(qCompletionStatus || '').trim().toLowerCase() === 'done';
  const evidence = parseSubmissionUpdates(updates);
  // Two form slots? The CURRENT form map can disagree with history (case re-typed,
  // sub-type override, unmapped type) — so also trust what is on disk / in the
  // audit trail. Over-counting slots only makes the run more cautious.
  const slotFromMap      = Boolean(formFiles && formFiles.additional);
  const slotFromDisk     = forms.some((f) => splitFormKey(f.storedKey).isAdditional);
  const slotFromEvidence = Boolean(evidence) && [...evidence.exact.keys()].some((k) => /-additional$/i.test(k));
  const hasAdditionalSlot = slotFromMap || slotFromDisk || slotFromEvidence;
  const hasAdditionalSlotSource = slotFromMap ? 'map' : slotFromDisk ? 'disk' : slotFromEvidence ? 'evidence' : 'none';
  // Legacy bare "additional" and "primary-additional" normalise to ONE slot — if
  // both files exist, one comment cannot tell them apart.
  const normCount = new Map();
  for (const f of forms) { const k = splitFormKey(f.storedKey).formKey; normCount.set(k, (normCount.get(k) || 0) + 1); }
  const skip = new Set((Array.isArray(skipKeys) ? skipKeys : []).map(String));

  const results = [];
  let failed = 0, transientFailures = 0;
  for (const form of forms) {
    const { formKey, memberKey, isAdditional } = splitFormKey(form.storedKey);
    const r = { formKey: form.storedKey, action: 'skipped', reason: '', fieldCount: 0, answered: 0, submitted: false, submittedVia: '',
                memberLabel: '', formLabel: '', hadPdf: byName.has(`questionnaire-${caseRef}-${form.storedKey}.pdf`) };
    results.push(r);
    try {
      if (skip.has(form.storedKey)) { r.reason = 'skipped-by-caller'; continue; }   // already done in an earlier (partially failed) attempt
      const buf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: form.filename });
      if (!buf) { r.reason = 'vanished'; continue; }
      let parsed;
      try { parsed = JSON.parse(buf.toString('utf8')); } catch (_) { r.reason = 'invalid-json'; continue; }
      const data   = Array.isArray(parsed) ? { fields: parsed } : (parsed || {});
      const fields = Array.isArray(data.fields) ? data.fields : [];
      r.fieldCount = fields.length;
      r.answered   = stripLegacyStatutoryPairs(fields).fields.filter(isClientAnswer).length;   // placeholder pairs are not answers
      r.savedAt    = data.savedAt || null;
      if (!r.answered) { r.reason = fields.some(isPrefill) ? 'prefill-only' : 'no-answers'; continue; }
      if (!createMissing && !r.hadPdf) { r.reason = 'no-existing-pdf'; continue; }
      const recent = [form.lastModified, r.savedAt].some((t) => { const ms = Date.parse(t || ''); return Number.isFinite(ms) && (now - ms) < RECENT_WINDOW_MS; });
      if (recent) { r.reason = 'recently-saved'; continue; }

      const member = members.find((m) => m && m.key === memberKey) || null;
      if (manifestExists && !member) { r.reason = 'orphan-member'; continue; }
      r.memberLabel = memberShown(member, memberKey, caseType, caseSubType);
      const fileForLabel = data.formFile || (isAdditional ? (formFiles && formFiles.additional) : (formFiles && formFiles.primary)) || '';
      r.formLabel = formTitleFromFile(fileForLabel) || (isAdditional ? 'Additional Questionnaire' : 'Questionnaire');
      r.completionPct = Number(data.completionPct) || 0;

      if (normCount.get(formKey) > 1) { r.reason = 'status-uncertain'; r.submittedVia = 'ambiguous-legacy-key'; continue; }
      const pdfMeta = byName.get(`questionnaire-${caseRef}-${form.storedKey}.pdf`);
      const pdfMs   = pdfMeta ? Date.parse(pdfMeta.lastModifiedDateTime || '') : NaN;
      const legacyPdfAt = Number.isFinite(pdfMs) && pdfMs < LEGACY_PDF_CUTOFF_MS ? pdfMeta.lastModifiedDateTime : null;
      const decision = decideSubmission({ formKey, memberKey, member, manifestExists, hasAdditionalSlot, evidence, caseDone, savedAt: r.savedAt, legacyPdfAt });
      r.submitted = decision.submitted; r.submittedVia = decision.via;
      if (decision.uncertain) { r.reason = 'status-uncertain'; continue; }
      // The Updates feed was cut at the fetch limit: an older exact comment may be missing.
      if (!decision.submitted && updatesTruncated && !(member && member.submittedAt)) { r.reason = 'status-uncertain'; r.submittedVia = 'updates-truncated'; continue; }
      // Edited after submission: the live save path labels such saves "In progress";
      // re-labelling newer content "Submitted <old date>" would be wrong → report, never write.
      let editedAt = null;
      if (decision.submitted) {
        // Only the CLIENT save timestamp counts: admin repairs/restores rewrite
        // the file (listing lastModified moves) but preserve savedAt.
        const subMs   = Date.parse(decision.submittedAt || '');
        const savedMs = Date.parse(r.savedAt || '') || 0;
        if (Number.isFinite(subMs) && savedMs > subMs + 5 * 60 * 1000) {
          r.editedAt = new Date(savedMs).toISOString();
          if (editedAfterSubmission !== 'render') { r.reason = 'edited-after-submission'; continue; }
          editedAt = r.editedAt;   // third cover state: "Submitted — edited after submission"
        }
      }
      const submittedAt = decision.submittedAt || r.savedAt || new Date(now).toISOString();

      const buffer = await buildPdfBuffer({ clientName, caseRef, formLabel: r.formLabel, memberLabel: r.memberLabel,
        completionPct: r.completionPct, submittedAt, fields, submitted: r.submitted, editedAt });
      r.bytes = buffer.length;
      if (!write) { r.action = 'would-regenerate'; r.reason = ''; continue; }
      await oneDrive.uploadFile({ clientName, caseRef, category: QUESTIONNAIRE_SUBFOLDER,
        filename: `questionnaire-${caseRef}-${form.storedKey}.pdf`, buffer, mimeType: 'application/pdf' });
      r.action = 'regenerated';
    } catch (err) {
      r.action = 'failed'; r.reason = ''; r.error = err.message; r.transient = Boolean(err.transient);
      failed++; if (err.transient) transientFailures++;
    }
  }
  return { caseRef, clientName, dryRun: !write, manifestExists, memberCount: members.length, hasAdditionalSlot, hasAdditionalSlotSource, updatesTruncated: Boolean(updatesTruncated),
           evidence: evidence ? { exact: [...evidence.exact.keys()], batches: evidence.batches.length, comments: evidence.count } : null,
           forms: results, failed, transientFailures };
}

// ─── On-demand staff export (the review bar / cockpit "Export PDF" button) ───

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Build the PDF a staff member downloads: ONE form (formKey = exact stored
 * key) or the whole case (every saved form with a client answer, primary
 * first, then manifest order, each member's additional slot right after its
 * main form; members removed from the manifest and legacy duplicate slots are
 * dropped). Read-only. Status per form: a submission-era PDF or the member's
 * manifest stamp on a single-slot case; when nothing per member can back a
 * verdict the cover says "Saved — submission status not confirmed" rather
 * than guessing either way. Staff correction flags are printed beside the
 * answers; a transient flags-read failure fails the export (never a PDF that
 * quietly claims "no corrections").
 * @returns {Promise<{ buffer: Buffer, forms: Array }|null>} null when nothing is saved
 */
async function exportCasePdf({ clientName, caseRef, formFiles = null, formKey = null, caseDone = false, loadFlags = null, caseType = '', caseSubType = '' }) {
  if (!clientName || !caseRef) throw new Error('clientName and caseRef are required');
  const files  = await oneDrive.listFiles({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER });
  const byName = new Map(files.map((f) => [f.name, f]));
  const re = new RegExp(`^questionnaire-${escapeRe(caseRef)}-(.+)\\.json$`, 'i');
  const allKeys = files.map((f) => re.exec(f.name)).filter(Boolean).map((m) => m[1])
    .filter((k) => !/-flags$/i.test(k) && /^[a-z0-9][a-z0-9-]*$/i.test(k));
  // the slot count comes from EVERYTHING on disk, never from the one key being exported
  const slotFromDisk = allKeys.some((k) => splitFormKey(k).isAdditional);
  // legacy "additional" and "primary-additional" are one slot → keep the normalised file
  const byNorm = new Map();
  for (const k of allKeys) { const nk = splitFormKey(k).formKey; const prev = byNorm.get(nk); if (!prev || (prev.toLowerCase() === 'additional' && k.toLowerCase() !== 'additional')) byNorm.set(nk, k); }
  let keys = formKey ? allKeys.filter((k) => k === formKey) : [...byNorm.values()];
  if (!keys.length) return null;

  let members = [], manifestExists = false;
  const manifestBuf = await oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: `${MEMBERS_PREFIX}${caseRef}.json` });
  if (manifestBuf) { try { const d = JSON.parse(manifestBuf.toString('utf8')); if (Array.isArray(d.members)) { members = d.members; manifestExists = members.length > 0; } } catch (_) { /* treat as absent */ } }
  const hasAdditionalSlot = Boolean(formFiles && formFiles.additional) || slotFromDisk;
  // whole-case export: a member removed from the manifest is not part of the case any more
  if (!formKey && manifestExists) keys = keys.filter((k) => { const { memberKey } = splitFormKey(k); return memberKey === 'primary' || members.some((m) => m && m.key === memberKey); });
  if (!keys.length) return null;

  const position = (k) => {
    const { memberKey, isAdditional } = splitFormKey(k);
    const mi = memberKey === 'primary' ? 0 : (members.findIndex((m) => m && m.key === memberKey) + 1 || 1e6);
    return mi * 2 + (isAdditional ? 1 : 0);
  };
  keys.sort((a, b) => position(a) - position(b) || a.localeCompare(b));

  // read each form's JSON + flags together, a few forms at a time (order kept)
  const loaded = await mapLimit(keys, 4, async (storedKey) => {
    const [buf, flagsRes] = await Promise.all([
      oneDrive.readFile({ clientName, caseRef, subfolder: QUESTIONNAIRE_SUBFOLDER, filename: `questionnaire-${caseRef}-${storedKey}.json` }),
      (async () => {
        if (typeof loadFlags !== 'function') return { flags: {}, flagsUnavailable: false };
        try { return { flags: (await loadFlags(storedKey)) || {}, flagsUnavailable: false }; }
        catch (err) {
          if (err && err.transient) throw err;   // outage → the route answers 503; never a PDF that claims "no corrections"
          console.warn(`[QPdf] export: flags unreadable for ${caseRef}/${storedKey}: ${err.message}`);
          return { flags: {}, flagsUnavailable: true };
        }
      })(),
    ]);
    return { storedKey, buf, ...flagsRes };
  });

  const forms = [];
  for (const { storedKey, buf, flags, flagsUnavailable } of loaded) {
    if (!buf) continue;
    let parsed; try { parsed = JSON.parse(buf.toString('utf8')); } catch (_) { continue; }
    const data   = Array.isArray(parsed) ? { fields: parsed } : (parsed || {});
    const fields = Array.isArray(data.fields) ? data.fields : [];
    if (!stripLegacyStatutoryPairs(fields).fields.some(isClientAnswer)) continue;   // nothing the client answered (prefill-only / placeholder-only / empty)
    const { formKey: normKey, memberKey, isAdditional } = splitFormKey(storedKey);
    const member = members.find((m) => m && m.key === memberKey) || null;
    const memberLabel = memberShown(member, memberKey, caseType, caseSubType);
    const fileForLabel = data.formFile || (isAdditional ? (formFiles && formFiles.additional) : (formFiles && formFiles.primary)) || '';
    const formLabel = formTitleFromFile(fileForLabel) || (isAdditional ? 'Additional Questionnaire' : 'Questionnaire');
    const savedAt = data.savedAt || null;
    const pdfMeta = byName.get(`questionnaire-${caseRef}-${storedKey}.pdf`);
    const pdfMs   = pdfMeta ? Date.parse(pdfMeta.lastModifiedDateTime || '') : NaN;
    const legacyPdfAt = Number.isFinite(pdfMs) && pdfMs < LEGACY_PDF_CUTOFF_MS ? pdfMeta.lastModifiedDateTime : null;
    const decision = decideSubmission({ formKey: normKey, memberKey, member, manifestExists, hasAdditionalSlot, evidence: null, caseDone: Boolean(caseDone), savedAt, legacyPdfAt });
    // a definitive "not submitted" needs a manifest member to back it
    const statusUnknown = Boolean(decision.uncertain) || (!decision.submitted && (!manifestExists || !member));
    let editedAt = null;
    if (decision.submitted) {
      const subMs = Date.parse(decision.submittedAt || ''), savedMs = Date.parse(savedAt || '') || 0;
      if (Number.isFinite(subMs) && savedMs > subMs + 5 * 60 * 1000) editedAt = savedAt;
    }
    forms.push({ formKey: storedKey, formLabel, memberLabel, completionPct: Number(data.completionPct) || 0,
      submittedAt: decision.submittedAt || savedAt || new Date().toISOString(),
      submitted: decision.submitted, editedAt, statusUnknown, fields, flags, flagsUnavailable });
  }
  if (!forms.length) return null;
  const buffer = await buildCasePdfBuffer({ clientName, caseRef, forms });
  return { buffer, forms: forms.map((f) => ({ formKey: f.formKey, memberLabel: f.memberLabel, formLabel: f.formLabel, submitted: f.submitted, statusUnknown: f.statusUnknown, editedAt: f.editedAt, flagsUnavailable: f.flagsUnavailable, fieldCount: f.fields.length })) };
}

/** Test seam: pending draft windows (keys) — not for production use. */
function _pendingDraftKeys() { return [..._draftPending.keys()]; }

// Internal layout helpers, exported for tests only.
const _internal = { tableLayout, drawTable, HEADING_H, CONTENT_BOTTOM, PAGE_MARGINS, breakLongRuns, MAX_UNBROKEN_CHARS, PdfDoc,
  MAX_PDF_PAGES, MAX_TABLE_BOXES, MAX_COLUMN_TITLE_CHARS, MAX_MEMBER_LABEL_CHARS, MAX_HEADER_H, MAX_TABLE_KEY_CHARS, CUT_SHORT_TEXT };

module.exports = { _internal, PdfDoc, generateAndSaveSubmissionPdf, scheduleDraftPdf, regenerateCasePdfs, exportCasePdf, decideSubmission, parseSubmissionUpdates, splitFormKey, buildPdfBuffer, buildCasePdfBuffer, buildLayoutModel, MAX_GRID_COLS, DRAFT_PDF_THROTTLE_MS, RECENT_WINDOW_MS, LEGACY_PDF_CUTOFF_MS, _pendingDraftKeys };
