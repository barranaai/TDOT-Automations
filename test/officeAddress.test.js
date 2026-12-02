'use strict';
// The office moved: client emails and app-made documents must show Unit 202, never the old Suite 321 (owner, 2026-12-02).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^_backup/.test(e.name)) yield* files(p); }
    else if (/\.(js|json|html)$/.test(e.name)) yield p;
  }
}

test('no app code or staff guide text still names the old office (Suite 321)', () => {
  const hits = [];
  for (const f of files(SRC)) if (/(suite|unit)\s*321/i.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(SRC, f));
  assert.deepStrictEqual(hits, []);
});

test('the consultation emails print the current office address', () => {
  const s = fs.readFileSync(path.join(SRC, 'services', 'consultationService.js'), 'utf8');
  assert.match(s, /const OFFICE_ADDRESS = '20 De Boers Dr, Unit 202, North York, ON M3J 0H1';/);
});
