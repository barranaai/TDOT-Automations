'use strict';
/**
 * One answer the PDF library cannot break froze the whole app (2026-12-28).
 *
 * pdfkit lays out a stretch of text with no place where a line may end by
 * measuring the whole rest of it again for every line it fills: 40,000
 * characters ≈ 2 s, 80,000 ≈ 9 s, 600,000 more than 290 s — and the build is
 * one synchronous run, so meanwhile the app answers nobody. A client's save can
 * carry about 1.9 million characters. Such a stretch is not only an answer
 * typed without spaces: "! ! ! !" has spaces and still no place to break, and
 * "!!!!" stays one word even with spaces put into it.
 *
 * The fix is in the PDF text only (src/services/questionnairePdfService.js):
 * every string handed to pdfkit's layout goes through breakLongRuns, which puts
 * a line break wherever MAX_UNBROKEN_CHARS characters pass without a place a
 * line can surely end. Stored answers and the layout model are not touched,
 * and ordinary text comes back the very same string.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const { spawnSync } = require('child_process');
const PDFDocument = require('pdfkit');

const SVC_PATH = require.resolve('../src/services/questionnairePdfService');
const svc = require('../src/services/questionnairePdfService');
const { breakLongRuns, MAX_UNBROKEN_CHARS: P, PdfDoc } = svc._internal;

// ── The test's own reading of "a place a line can surely end" ────────────────
// a line break, or a space with a plain letter/digit after it and any plain
// printable character except ( [ { before it. Written apart from the helper.
const SURE = /\n|(?<=[!-~])(?<![(\[{]) (?=[0-9A-Za-z])/;
const longestStretch = (s) => String(s).split(SURE).reduce((m, piece) => Math.max(m, piece.length), 0);
const brokenPair = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const WORDS = ['the', 'applicant', 'lived', 'in', 'Toronto', 'from', '2019', 'until', 'March', 'and', 'worked', 'as', 'a', 'software', 'developer', 'at', 'Made', 'Up', 'Company', 'Limited.'];
const prose = (n) => { const out = []; let len = 0, i = 0; while (len < n) { const w = WORDS[i++ % WORDS.length]; out.push(w); len += w.length + 1; } return out.join(' ').slice(0, n).trim(); };
const webAddress = (n) => {
  let u = 'https://www.example.invalid/immigration/applications/2026/made-up-person/supporting-documents/view?caseRef=2026-TEST-901&document=employment-letter&version=3&token=';
  const fill = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (let i = 0; u.length < n; i++) u += fill[i % fill.length];
  return u.slice(0, n);
};

const BASE = { clientName: 'Made Up Person', caseRef: '2026-TEST-901', formLabel: 'Made Up Form', memberLabel: 'Primary Applicant', completionPct: 50, submittedAt: '2026-01-02T03:04:05.000Z', submitted: false };

test('the limit is 200 characters', () => {
  assert.equal(P, 200);
});

test('ordinary text comes back the very same string', () => {
  const same = {
    'empty':                      '',
    'a name':                     'Made Up Person',
    'exactly the limit, unbroken': 'v'.repeat(P),
    'a web address of 150':       webAddress(150),
    'a web address of the limit': webAddress(P),
    'prose, 20,000 characters':   prose(20000),
    'prose with line breaks and tabs': `${prose(900)}\n\n${prose(700)}\tand\ttabbed\r\n${prose(800)}`,
    'a list with commas':         Array.from({ length: 300 }, (_, i) => ['India', 'Canada', 'Mexico', 'Brazil', 'Kenya', 'Japan'][i % 6]).join(', '),
    'a list of dates':            Array.from({ length: 200 }, (_, i) => `20${10 + (i % 15)}-0${1 + (i % 9)}-1${i % 10}`).join(', '),
    'numbers':                    Array.from({ length: 600 }, (_, i) => String(i * 7)).join(' '),
    'accents':                    `${prose(300)} Zoë Ñandú-Ångström née O’Brien, 12 rue de l’Église — Montréal (Québec) ${prose(300)}`,
    'non-Latin, under the limit': '虚构的名字'.repeat(P / 5),
    'emoji, under the limit':     '😀'.repeat(P / 2),
    'questions and exclamations': Array.from({ length: 120 }, (_, i) => `Is item ${i} right? Yes! Go on.`).join(' '),
    'telephone numbers':          Array.from({ length: 60 }, (_, i) => `(416) 555-01${10 + (i % 80)}`).join(', '),
    'a list with dashes':         Array.from({ length: 150 }, (_, i) => ['Toronto', 'Brampton', 'Ottawa'][i % 3]).join(' - '),
    'a word of exactly the limit between words': `${prose(100)} ${'v'.repeat(P)} and ${prose(100)}`,
    'words of exactly the limit, one after another': Array.from({ length: 30 }, () => 'v'.repeat(P)).join(' '),
  };
  for (const [name, text] of Object.entries(same)) assert.equal(breakLongRuns(text), text, name);
  // not text at all: handed on as it is (pdfkit makes its own string of it)
  const obj = { a: 1 };
  for (const v of [null, undefined, 0, 12345, true, obj]) assert.equal(breakLongRuns(v), v);
});

test('one character over the limit: a line break after the limit, nothing added to what is printed', () => {
  assert.equal(breakLongRuns('v'.repeat(P + 1)), `${'v'.repeat(P)}\nv`);
  assert.equal(breakLongRuns('v'.repeat(3 * P + 7)), [P, P, P, 7].map((n) => 'v'.repeat(n)).join('\n'));
  assert.equal(breakLongRuns(webAddress(P + 50)), `${webAddress(P + 50).slice(0, P)}\n${webAddress(P + 50).slice(P)}`);
  // a break already there counts; text before it is left alone
  assert.equal(breakLongRuns(`${'a'.repeat(P)}\n${'b'.repeat(P)}`), `${'a'.repeat(P)}\n${'b'.repeat(P)}`);
  // ordinary words before and after a long run stay as they are
  const mixed = `${prose(400)} ${'x'.repeat(2 * P + 3)} ${prose(400)}`;
  const out = breakLongRuns(mixed);
  assert.equal(out.replace(/\n/g, ''), mixed);
  assert.ok(out.startsWith(`${prose(400)} `) && out.endsWith(` ${prose(400)}`));
});

test('whatever the text, no stretch without a sure place to break is longer than the limit — and no character is added, lost or moved', () => {
  const nbsp = '\u00a0';
  const nasty = {
    'letters, no space':            'a'.repeat(7 * P + 13),
    'exclamation marks, no space':  '!'.repeat(7 * P + 13),
    'exclamation marks WITH spaces': '! '.repeat(4 * P),
    'opening brackets with spaces': '( '.repeat(4 * P),
    'full stops with spaces':       '. '.repeat(4 * P),
    'commas with spaces':           ', '.repeat(4 * P),
    'closing brackets with spaces': ') '.repeat(4 * P),
    'no-break spaces between words': `word${nbsp}`.repeat(2 * P),
    'tabs between words':           'word\t'.repeat(2 * P),
    'letters and full stops':       'a.'.repeat(4 * P),
    'digits and commas':            '1,'.repeat(4 * P),
    'non-Latin, no space':          '虚构的故事'.repeat(P),
    'non-Latin words with spaces':  'ਮੇਡ ਅੱਪ '.repeat(P),
    'emoji':                        '😀'.repeat(3 * P + 1),
    'emoji after one letter':       `a${'😀'.repeat(3 * P)}`,
    'lone second halves':           '\uDC00'.repeat(3 * P),
    'lone first halves':            '\uD83D'.repeat(3 * P),
    'a long web address':           webAddress(5 * P + 9),
    'long runs between ordinary words': `${prose(300)} ${'W'.repeat(3 * P)} ${prose(300)} ${'@'.repeat(2 * P + 1)}`,
  };
  for (const [name, text] of Object.entries(nasty)) {
    const out = breakLongRuns(text);
    assert.equal(out.replace(/\n/g, ''), text, `${name}: only line breaks were put in`);
    assert.ok(out.includes('\n'), `${name}: it was broken`);
    assert.ok(longestStretch(out) <= P + 1, `${name}: longest stretch ${longestStretch(out)} > ${P + 1}`);
    assert.equal(breakLongRuns(out), out, `${name}: doing it twice changes nothing more`);
  }
});

test('a character made of two halves (an emoji) is never cut in half', () => {
  // the limit falls between the two halves of the emoji: the break goes after it
  assert.equal(breakLongRuns(`${'a'.repeat(P - 1)}😀b`), `${'a'.repeat(P - 1)}😀\nb`);
  assert.equal(breakLongRuns(`${'a'.repeat(P)}😀b`), `${'a'.repeat(P)}\n😀b`);
  for (const text of ['😀'.repeat(3 * P + 1), `a${'😀'.repeat(3 * P)}`, `ab${'👍🏽'.repeat(2 * P)}`]) {
    for (const line of breakLongRuns(text).split('\n')) assert.ok(!brokenPair.test(line), 'no half character at a line end');
  }
  // halves that belong to nothing are no reason to stop breaking
  assert.ok(breakLongRuns('\uDC00'.repeat(3 * P)).split('\n').length >= 3);
});

test('pdfkit itself ends a line at every place the helper counts as sure — and not at the ones it does not count', () => {
  const doc = new PDFDocument({ size: 'LETTER' });
  doc.on('data', () => {});
  doc.font('Helvetica').fontSize(10);
  const seg = 'm'.repeat(20);
  // three pieces joined twice by "<before> <after>", in a width that holds less than two pieces:
  // 3 lines when a line may end at the space, 2 when the whole thing is one word cut at the edge
  const lines = (before, after, sep = ' ') => Math.round(doc.heightOfString(`${seg}${before}${sep}${after}${seg}${before}${sep}${after}${seg}`, { width: 320 }) / doc.currentLineHeight(true));
  const plain = []; for (let c = 48; c <= 122; c++) if (c <= 57 || (c >= 65 && c <= 90) || c >= 97) plain.push(String.fromCharCode(c));
  assert.equal(plain.length, 62);
  const befores = []; for (let c = 33; c <= 126; c++) if (!'([{'.includes(String.fromCharCode(c))) befores.push(String.fromCharCode(c));
  assert.equal(befores.length, 91);
  let checked = 0;
  for (const before of befores) {
    for (const after of plain) {
      checked++;
      if (lines(before, after) !== 3) assert.fail(`pdfkit does not end a line in ${JSON.stringify(`${before} ${after}`)}`);
      // and the helper does count it: a long text made of such joins is left alone
    }
    const joined = Array.from({ length: P }, () => `mm${before}`).join(' ');
    assert.equal(breakLongRuns(joined), joined, `the helper counts ${JSON.stringify(before)} + space + letter`);
  }
  assert.equal(checked, 91 * 62);
  // a line break put in by the helper always ends the line, whatever stands around it
  for (const [before, after] of [['a', 'a'], ['!', '!'], ['(', '('], ['.', ','], [')', ')'], ['\u00a0', '\u00a0'], ['😀', '😀'], ['虚', '构']]) {
    assert.equal(lines(before, after, '\n'), 3, `a line break between ${JSON.stringify(before)} and ${JSON.stringify(after)}`);
  }
  // why a plain "has a space" rule is not enough: pdfkit does NOT end a line here
  for (const [before, after] of [['(', 'm'], ['[', 'm'], ['{', 'm'], ['m', '.'], ['m', ','], ['m', ';'], ['m', ':'], ['m', ')'], ['(', '('], ['.', '.'], [',', ','], [')', ')']]) {
    assert.equal(lines(before, after), 2, `no line end in ${JSON.stringify(`${before} ${after}`)}`);
  }
  assert.equal(lines('m', 'm', '\u00a0'), 2, 'a no-break space is no place to end a line');
  doc.end();
});

test('the helper counts exactly those places as sure, for every character there is', () => {
  // "<after><before> " over and over: every space has <before> before it and <after> after it.
  // Left alone = the helper counted that space as a sure place; broken = it did not.
  const leftAlone = (before, after) => { const s = `${after}${before} `.repeat(Math.ceil(P / 3) + 2); return breakLongRuns(s) === s; };
  const plain = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  const wrong = [];
  for (let c = 0; c < 65536; c++) {
    if (c === 10) continue; // a line break is itself a sure place
    const ch = String.fromCharCode(c);
    if (leftAlone(ch, 'm') !== (c >= 33 && c <= 126 && !'([{'.includes(ch))) wrong.push(`before U+${c.toString(16)}`);
    if (leftAlone('m', ch) !== plain(c)) wrong.push(`after U+${c.toString(16)}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} wrong, the first: ${wrong.slice(0, 6).join(', ')}`);
});

// A form with an unbreakable run in every place text can come from.
function everywhere(run) {
  const fields = [
    { section: `${run}A › ${run}B`, label: `${run}C`, key: 'k1', value: `${run}D` },
    { section: 'Part One › Details', label: 'Full name', key: 'k2', value: 'Made Up Person' },
    // a grid table: long column title, long cell
    { section: 'Part One › Jobs › Table', label: 'Employer — Row 1', key: 'p-tbl-ma-jobs-r1-employer', value: 'Made Up Co' },
    { section: 'Part One › Jobs › Table', label: `${run}E — Row 1`, key: 'p-tbl-ma-jobs-r1-duties', value: `${run}F` },
    // two tables under one title: the sub-title comes from the key's table id
    { section: 'Part One › History › Table', label: 'Place — Row 1', key: `p-tbl-${'t'.repeat(3 * P)}-r1-place`, value: 'Made Up Town' },
    { section: 'Part One › History › Table', label: 'Place — Row 1', key: 'p-tbl-ma-other-r1-place', value: 'Other Town' },
    // a wide table: printed as records
    ...Array.from({ length: 10 }, (_, i) => ({ section: 'Part One › Travel › Table', label: `Col ${i} — Row 1`, key: `p-tbl-ma-travel-r1-c${i}`, value: i === 3 ? `${run}G` : `v${i}` })),
  ];
  const flags = {
    k2: { comment: `${run}H` },
    'p-tbl-ma-jobs-r1-employer': { comment: `${run}I` },
    'p-tbl-ma-travel-r1-c1': { comment: `${run}J` },
    gone: { section: `${run}K`, label: `${run}L`, comment: `${run}M` },
    [`${run}N`]: { comment: 'no label' },
  };
  return { clientName: `${run}O`, caseRef: `${run}P`, forms: [{ ...BASE, formLabel: `${run}Q`, memberLabel: `${run}R`, fields, flags }] };
}

test('every text pdfkit lays out for a questionnaire PDF is breakable — values, labels, titles, tables, officer notes, cover and header', async () => {
  for (const run of ['a'.repeat(3 * P + 5), '!'.repeat(3 * P + 5), '! '.repeat(2 * P), `x${'\u00a0x'.repeat(2 * P)}`]) {
    const seen = [];
    const origText = PDFDocument.prototype.text, origHeight = PDFDocument.prototype.heightOfString;
    PDFDocument.prototype.text = function (t, ...rest) { seen.push(String(t)); return origText.call(this, t, ...rest); };
    PDFDocument.prototype.heightOfString = function (t, ...rest) { seen.push(String(t)); return origHeight.call(this, t, ...rest); };
    let buf;
    try { buf = await svc.buildCasePdfBuffer(everywhere(run)); }
    finally { PDFDocument.prototype.text = origText; PDFDocument.prototype.heightOfString = origHeight; }
    assert.equal(buf.slice(0, 4).toString(), '%PDF');
    assert.ok(seen.length > 60, `pdfkit was handed ${seen.length} texts`);
    const worst = seen.reduce((m, s) => Math.max(m, longestStretch(s)), 0);
    assert.ok(worst <= P + 1, `a text reached pdfkit with ${worst} characters and no place to break`);
    // each place really was reached (its marker letter follows the run), and was broken
    // (white space is compared as plain spaces: the clean-up turns a no-break space into one)
    const plainText = (s) => s.replace(/\n/g, '').replace(/\s/g, ' ');
    for (const mark of 'ABCDEFGHIJKLMNOPQR') {
      const reached = seen.filter((s) => plainText(s).includes(`${plainText(run)}${mark}`));
      assert.ok(reached.length > 0, `place ${mark} reached pdfkit (run ${JSON.stringify(run.slice(0, 4))}…)`);
      for (const s of reached) assert.ok(longestStretch(s) <= P + 1 && (s.includes('\n') || longestStretch(s) <= P), `place ${mark} is breakable`);
    }
    assert.ok(seen.some((s) => s.includes('\n')), 'line breaks were put in');
    assert.ok(seen.some((s) => /T{3,}\n?T/i.test(s) && s.includes('\n')), 'the table sub-title made from a key reached pdfkit broken');
  }
});

test('source pins: one document class, built in one place; only guarded layout calls', () => {
  const src = fs.readFileSync(SVC_PATH, 'utf8');
  assert.equal(src.split('new PdfDoc(').length - 1, 1, 'the questionnaire PDF is created in one place, as a PdfDoc');
  assert.ok(!src.includes('new PDFDocument('), 'never a bare pdfkit document');
  // (the class also has addPage() since 2026-12-29 — the page limit, test/craftedQuestionnaireSave.test.js — which lays out no text)
  assert.match(src, /class PdfDoc extends PDFDocument \{\s*text\(text, \.\.\.rest\) \{ return super\.text\(breakLongRuns\(text\), \.\.\.rest\); \}\s*heightOfString\(text, \.\.\.rest\) \{ return super\.heightOfString\(breakLongRuns\(text\), \.\.\.rest\); \}\s*addPage\(/);
  // text() and heightOfString() are the guarded calls; widthOfString() measures in one pass and breaks nothing.
  // Any other pdfkit call that lays text out would go round the guard.
  for (const call of ['.list(', '.boundsOfString(', '.table(', '._text(', '.formText(', '.textAnnotation(']) assert.ok(!src.includes(call), `${call} is not guarded`);
  assert.ok(Object.getPrototypeOf(PdfDoc) === PDFDocument);
});

test('the layout model and the answers handed in are not touched — the break exists only in the text given to pdfkit', async () => {
  const run = 'z'.repeat(3 * P + 5);
  const args = { ...BASE, memberLabel: `${run}M`, fields: [
    { section: `${run}A › ${run}B`, label: `${run}C`, key: 'k1', value: `${run}D` },
    { section: `${run}A › Jobs › Table`, label: `${run}E — Row 1`, key: 'p-tbl-ma-jobs-r1-duties', value: `${run}F` },
    { section: 'Part One › Details', label: 'Full name', key: 'k2', value: 'Made Up Person' },
  ] };
  const before = structuredClone(args);
  const model = svc.buildLayoutModel(args.fields);
  assert.deepEqual(model, [
    { type: 'part', title: `${run}A` },
    { type: 'fields', title: `${run}B`, rows: [{ label: `${run}C`, value: `${run}D`, key: 'k1' }] },
    { type: 'table', title: 'Jobs', columns: [`${run}E`], rows: [[`${run}F`]], keys: [['p-tbl-ma-jobs-r1-duties']] },
    { type: 'part', title: 'Part One' },
    { type: 'fields', title: 'Details', rows: [{ label: 'Full name', value: 'Made Up Person', key: 'k2' }] },
  ]);
  assert.ok(!JSON.stringify(model).includes('\\n'), 'no line break in the model');
  const buf = await svc.buildPdfBuffer(args);
  assert.equal(buf.slice(0, 4).toString(), '%PDF');
  assert.deepEqual(args, before, 'the fields handed in are as they were');
  assert.deepEqual(svc.buildLayoutModel(args.fields), model);
});

test('an ordinary form reaches pdfkit word for word as before: no line break is put into any of its texts', async () => {
  const fields = [
    { section: 'Part One › Details', label: 'Full name', key: 'a1', value: 'Made Up Person' },
    { section: 'Part One › Details', label: 'Website', key: 'a2', value: webAddress(P) },
    { section: 'Part One › Story', label: 'Tell us how you met', key: 'a3', value: prose(6000) },
    { section: 'Part One › Jobs › Table', label: 'Employer — Row 1', key: 'p-tbl-ma-jobs-r1-employer', value: 'Made Up Co' },
    { section: 'Part One › Jobs › Table', label: 'Duties — Row 1', key: 'p-tbl-ma-jobs-r1-duties', value: prose(900) },
  ];
  const flags = { a1: { comment: prose(700) } };
  const seen = [];
  const origText = PDFDocument.prototype.text, origHeight = PDFDocument.prototype.heightOfString;
  PDFDocument.prototype.text = function (t, ...rest) { seen.push(String(t)); return origText.call(this, t, ...rest); };
  PDFDocument.prototype.heightOfString = function (t, ...rest) { seen.push(String(t)); return origHeight.call(this, t, ...rest); };
  try { await svc.buildCasePdfBuffer({ clientName: 'Made Up Person', caseRef: '2026-TEST-901', forms: [{ ...BASE, fields, flags }] }); }
  finally { PDFDocument.prototype.text = origText; PDFDocument.prototype.heightOfString = origHeight; }
  assert.ok(seen.every((s) => !s.includes('\n')), 'no line break added');
  for (const text of [webAddress(P), prose(6000), prose(900), `Officer note: ${prose(700)}`, 'Made Up Person', 'Tell us how you met']) {
    assert.ok(seen.includes(text), `handed to pdfkit as it is: ${text.slice(0, 40)}…`);
  }
});

// The builds run in a child process with a kill timer: should the guard ever be
// lost, this test fails at the timer instead of freezing the whole suite (the
// old code needs about a minute for ONE of these builds).
test('a 200,000-character run that cannot be broken builds in a moment — plain field, table cell, label, officer note, member name', () => {
  const N = 200000, LIMIT_MS = 5000;
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)});
    const N = ${N};
    const base = ${JSON.stringify(BASE)};
    const plain = [{ section: 'Part One › Details', label: 'Full name', key: 'a1', value: 'Made Up Person' }];
    const run = 'a'.repeat(N);
    const cases = {
      'plain field':  { fields: [...plain, { section: 'Part One › Details', label: 'Notes', key: 'a2', value: run }] },
      'table cell':   { fields: [...plain, { section: 'Part One › Jobs › Table', label: 'Employer — Row 1', key: 'p-tbl-ma-jobs-r1-employer', value: 'Made Up Co' }, { section: 'Part One › Jobs › Table', label: 'Duties — Row 1', key: 'p-tbl-ma-jobs-r1-duties', value: run }] },
      'label':        { fields: [...plain, { section: 'Part One › Details', label: run, key: 'a2', value: 'x' }] },
      'officer note': { fields: plain, flags: { a1: { comment: run } } },
      'member name':  { fields: plain, memberLabel: run },
      'marks with spaces': { fields: [...plain, { section: 'Part One › Details', label: 'Notes', key: 'a2', value: '! '.repeat(N / 2) }] },
    };
    (async () => {
      const out = {};
      for (const [name, c] of Object.entries(cases)) {
        const t0 = Date.now();
        const buf = await svc.buildCasePdfBuffer({ clientName: base.clientName, caseRef: base.caseRef, forms: [{ ...base, ...c }] });
        out[name] = { ms: Date.now() - t0, pdf: buf.slice(0, 4).toString() };
      }
      process.stdout.write(JSON.stringify(out));
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 6 * LIMIT_MS, maxBuffer: 1 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the builds were stopped after ${6 * LIMIT_MS} ms — the text is no longer broken up before pdfkit lays it out`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['plain field', 'table cell', 'label', 'officer note', 'member name', 'marks with spaces']);
  for (const [name, res] of Object.entries(out)) {
    assert.equal(res.pdf, '%PDF', name);
    assert.ok(res.ms < LIMIT_MS, `${name}: ${res.ms} ms`);
  }
});

// ── Review 2026-12-29: the judge is pdfkit's own breaker, not this file's reading of it ──
// After a Hebrew letter pdfkit's breaker keeps "letter, hyphen (or |), space,
// next word" in one piece, so "\u05D0- a" over and over is ONE unbreakable word
// although every space in it has a plain character before and a letter after.
// 200,000 characters of it froze the guarded build for 40 s.
const LineBreaker = require(require.resolve('linebreak', { paths: [require.resolve('pdfkit')] }));
const longestRealStretch = (s) => {
  const breaker = new LineBreaker(s); let bk, last = 0, longest = 0;
  while ((bk = breaker.nextBreak())) { longest = Math.max(longest, bk.position - last); last = bk.position; }
  return Math.max(longest, s.length - last);
};

test('judged by pdfkit\'s own breaker: no stretch it cannot break is longer than the limit — a "-" or "|" after a Hebrew letter included', () => {
  // the library fact the exception rests on: not one place to break in the raw text
  for (const unit of ['\u05D0- a', '\u05D0| a', '\u05E9\u05B8- 5']) assert.equal(longestRealStretch(unit.repeat(P)), unit.length * P, JSON.stringify(unit));
  // every character there is (as one UTF-16 unit) before "- a" and "| a", and a few two-character contexts
  const wrong = [];
  const check = (unit) => {
    const text = unit.repeat(Math.ceil((P + 60) / unit.length));
    const out = breakLongRuns(text);
    if (out.replace(/\n/g, '') !== text || longestRealStretch(out) > P + 3) wrong.push([...unit].map((ch) => `U+${ch.codePointAt(0).toString(16)}`).join(' '));
  };
  for (let c = 0; c < 65536; c++) {
    if (c === 10 || (c >= 0xD800 && c <= 0xDFFF)) continue;
    const ch = String.fromCharCode(c);
    check(`${ch}- a`); check(`${ch}| a`);
  }
  for (const ctx of ['\u05D0\u0301', '\u05D0\u200D', '\u05D0\u0001', '\u05D0 ', '\u05D0\u00A0', '\u05D0-', '\u05D0|', 'x\u05D0', '(\u05D0', '\u05D0\u05D1']) {
    for (const before of ['-', '|', 'a', '!', ')', ',', '.', '/']) for (const after of ['a', '5']) check(`${ctx}${before} ${after}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} texts keep a stretch pdfkit cannot break, the first: ${wrong.slice(0, 6).join(' | ')}`);
  // ordinary dash and bar lists are still left alone (a plain character, or a space, stands before the "-" / "|")
  for (const same of [Array.from({ length: 150 }, (_, i) => ['Toronto', 'Brampton', 'Ottawa'][i % 3]).join(' - '), Array.from({ length: 150 }, (_, i) => `item${i}`).join(' | '), Array.from({ length: 150 }, (_, i) => `19${10 + (i % 80)}- 20${10 + (i % 15)}`).join(' '), `- ${'item - '.repeat(100)}end`]) {
    assert.equal(breakLongRuns(same), same);
  }
});

test('200,000 characters of "Hebrew letter, hyphen, space, letter" build in a moment — plain field and member name', () => {
  const N = 200000, LIMIT_MS = 5000;
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)});
    const base = ${JSON.stringify(BASE)};
    const plain = [{ section: 'Part One › Details', label: 'Full name', key: 'a1', value: 'Made Up Person' }];
    const run = '\\u05D0- a'.repeat(${N} / 4);
    const cases = { 'plain field': { fields: [...plain, { section: 'Part One › Details', label: 'Notes', key: 'a2', value: run }] }, 'member name': { fields: plain, memberLabel: run } };
    (async () => {
      const out = {};
      for (const [name, c] of Object.entries(cases)) {
        const t0 = Date.now();
        const buf = await svc.buildCasePdfBuffer({ clientName: base.clientName, caseRef: base.caseRef, forms: [{ ...base, ...c }] });
        out[name] = { ms: Date.now() - t0, pdf: buf.slice(0, 4).toString() };
      }
      process.stdout.write(JSON.stringify(out));
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 4 * LIMIT_MS, maxBuffer: 1 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the builds were stopped after ${4 * LIMIT_MS} ms — text pdfkit cannot break still reaches it`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['plain field', 'member name']);
  for (const [name, res] of Object.entries(out)) { assert.equal(res.pdf, '%PDF', name); assert.ok(res.ms < LIMIT_MS, `${name}: ${res.ms} ms`); }
});
