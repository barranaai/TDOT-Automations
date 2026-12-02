'use strict';
// One office address, written the same way everywhere (owner, 2026-12-02):
//   "20 De Boers Dr, Unit 202, North York, ON M3J 0H1, Canada"
// Client emails, notifications, app-made PDFs and the Word agreement/retainer
// templates must all show exactly this — never the old Suite 321, never the
// old template forms (Suite 202, Toronto, "202- 20 DeBoers Drive", M3J 0G6).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');

const ADDRESS = '20 De Boers Dr, Unit 202, North York, ON M3J 0H1, Canada';
const SRC = path.join(__dirname, '..', 'src');
const OLD_FORMS = /(suite|unit)\s*321|suite\s*202|m3j\s*0g6|deboers|202-\s*20\s*de\s*boers|de\s*boers\s*dr\.|toronto,?\s*on\s*m3j|de\s*boers\s*drive/i;

function* files(dir, re) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^_backup/.test(e.name)) yield* files(p, re); }
    else if (re.test(e.name)) yield p;
  }
}
const rel = (f) => path.relative(SRC, f);
const docxText = (f) => {
  const zip = new PizZip(fs.readFileSync(f));
  return Object.keys(zip.files)
    .filter((n) => /^word\/(document|header\d*|footer\d*)\.xml$/.test(n))
    .map((n) => zip.file(n).asText().replace(/<w:tab\/>/g, ' ').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, ''))
    .join('\n');
};
// Every "De Boers" mention must be the start of the full, exact address.
const strays = (text) => {
  const out = [];
  const re = /20\s*De\s*Boers/gi;
  let m;
  while ((m = re.exec(text))) if (text.slice(m.index, m.index + ADDRESS.length) !== ADDRESS) out.push(text.slice(m.index, m.index + 60));
  return out;
};

test('the shared constant is the exact office address', () => {
  assert.strictEqual(require('../src/config/office').OFFICE_ADDRESS, ADDRESS);
});

test('no app code, staff guide text or served page still names an old office form', () => {
  const hits = [];
  for (const f of files(SRC, /\.(js|json|html)$/)) if (OLD_FORMS.test(fs.readFileSync(f, 'utf8'))) hits.push(rel(f));
  assert.deepStrictEqual(hits, []);
});

test('only src/config/office.js writes the address in code; emails and PDFs use the constant', () => {
  const hits = [];
  for (const f of files(SRC, /\.js$/)) {
    if (/^scripts[\\/]/.test(rel(f)) || rel(f) === path.join('config', 'office.js')) continue; // offline parsers only DETECT the footer
    if (/20\s*De\s*Boers/i.test(fs.readFileSync(f, 'utf8'))) hits.push(rel(f));
  }
  assert.deepStrictEqual(hits, []);
  for (const svc of ['consultationService', 'milestoneAnnexService', 'retainerService2']) {
    const s = fs.readFileSync(path.join(SRC, 'services', svc + '.js'), 'utf8');
    assert.match(s, /const \{ OFFICE_ADDRESS \} = require\('\.\.\/config\/office'\)/, svc);
    assert.match(s, /\$\{(\w+\()?OFFICE_ADDRESS\)?\}/, svc + ' prints the constant');
  }
});

test('the staff guide prints the exact address wherever it names the street', () => {
  const s = fs.readFileSync(path.join(SRC, 'staffGuide', 'guide-data.json'), 'utf8');
  assert.deepStrictEqual(strays(s), []);
  assert.ok(s.includes(ADDRESS));
});

test('every Word template the app fills shows the exact address and no old form', () => {
  const dir = path.join(SRC, 'templates');
  const docs = [...files(dir, /\.docx$/)];
  assert.ok(docs.length >= 4);
  for (const f of docs) {
    const t = docxText(f);
    assert.ok(!OLD_FORMS.test(t), `${rel(f)} still has an old address form`);
    assert.deepStrictEqual(strays(t), [], rel(f));
  }
  for (const name of ['consult', 'pa', 'pa-inviter', 'employer']) {
    assert.ok(docxText(path.join(dir, 'retainer', name + '.docx')).includes(ADDRESS), name);
  }
});

test('the agreement opening sentence still reads as a sentence around the address', () => {
  const t = docxText(path.join(SRC, 'templates', 'retainer', 'consult.docx'));
  assert.ok(t.includes(`located at ${ADDRESS} and {paName}`));
  for (const name of ['pa', 'pa-inviter']) {
    assert.ok(docxText(path.join(SRC, 'templates', 'retainer', name + '.docx')).includes(`located at ${ADDRESS} and `), name);
  }
});
