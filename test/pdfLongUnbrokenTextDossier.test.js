'use strict';
/**
 * The consultation dossier PDF (intake + pre-consultation answers) is drawn with
 * the same pdfkit calls as the questionnaire PDF, so it froze the app the same
 * way: one answer of 100,000 characters with no place to end a line took about
 * 10 seconds to lay out (2026-12-28). It now draws on the same document class
 * (PdfDoc, src/services/questionnairePdfService.js), which breaks such runs up.
 * See test/pdfLongUnbrokenText.test.js for the rule itself.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const { spawnSync } = require('child_process');
const PDFDocument = require('pdfkit');

const SVC_PATH = require.resolve('../src/services/consultationService');
const { PdfDoc, _internal } = require('../src/services/questionnairePdfService');
const P = _internal.MAX_UNBROKEN_CHARS;
const SURE = /\n|(?<=[!-~])(?<![(\[{]) (?=[0-9A-Za-z])/;
const longestStretch = (s) => String(s).split(SURE).reduce((m, piece) => Math.max(m, piece.length), 0);
const LEAD = { id: '7000000001', fullName: 'Made Up Person' };

test('the dossier is drawn on the document class that breaks long runs', () => {
  const src = fs.readFileSync(SVC_PATH, 'utf8');
  const fn = src.slice(src.indexOf('function buildPreConsultPdf('), src.indexOf('function buildPreConsultPdf(') + 400);
  assert.match(fn, /const PDFDocument = require\('\.\/questionnairePdfService'\)\.PdfDoc;/);
  assert.ok(!fn.includes("require('pdfkit')"), 'not a bare pdfkit document');
  assert.equal(PdfDoc, _internal.PdfDoc);
});

test('every text of the dossier reaches pdfkit breakable; ordinary answers reach it word for word', async () => {
  const svc = require('../src/services/consultationService');
  const ordinary = 'The applicant lived in Toronto from 2019 until March and worked as a software developer at Made Up Company Limited. '.repeat(8).trim();
  const sections = [
    { title: `${'t'.repeat(3 * P)}A`, rows: [[`${'q'.repeat(3 * P)}B`, `${'!'.repeat(3 * P)}C`], ['Age', '34'], ['Notes', ordinary], ['Marks', '! '.repeat(2 * P)]] },
  ];
  const seen = [];
  const origText = PDFDocument.prototype.text, origHeight = PDFDocument.prototype.heightOfString;
  PDFDocument.prototype.text = function (t, ...rest) { seen.push(String(t)); return origText.call(this, t, ...rest); };
  PDFDocument.prototype.heightOfString = function (t, ...rest) { seen.push(String(t)); return origHeight.call(this, t, ...rest); };
  let buf;
  try { buf = await svc.buildPreConsultPdf(LEAD, sections); }
  finally { PDFDocument.prototype.text = origText; PDFDocument.prototype.heightOfString = origHeight; }
  assert.equal(buf.slice(0, 4).toString(), '%PDF');
  const worst = seen.reduce((m, s) => Math.max(m, longestStretch(s)), 0);
  assert.ok(worst <= P + 1, `a text reached pdfkit with ${worst} characters and no place to break`);
  for (const mark of 'ABC') assert.ok(seen.some((s) => s.includes('\n') && s.replace(/\n/g, '').endsWith(mark)), `the long ${mark} text was reached and broken`);
  assert.ok(seen.includes(ordinary) && seen.includes('34') && seen.includes('Age'), 'ordinary texts are handed on as they are');
});

// In a child process with a kill timer and a memory cap: without the guard this build takes about 40 seconds.
test('a 200,000-character answer that cannot be broken: the dossier builds in a moment', () => {
  const LIMIT_MS = 5000;
  const script = `
    const svc = require(${JSON.stringify(SVC_PATH)});
    (async () => {
      const t0 = Date.now();
      const buf = await svc.buildPreConsultPdf(${JSON.stringify(LEAD)}, [{ title: 'Pre-Consultation — Notes', rows: [['Anything else for the consultant', 'a'.repeat(200000)], ['Age', '34']] }]);
      process.stdout.write(JSON.stringify({ ms: Date.now() - t0, pdf: buf.slice(0, 4).toString() }));
      process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', '-e', script], { encoding: 'utf8', timeout: 3 * LIMIT_MS, maxBuffer: 1 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the build was stopped after ${3 * LIMIT_MS} ms — the text is no longer broken up before pdfkit lays it out`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.pdf, '%PDF');
  assert.ok(out.ms < LIMIT_MS, `${out.ms} ms`);
});
