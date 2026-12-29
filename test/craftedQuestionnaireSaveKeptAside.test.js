'use strict';
/**
 * One crafted questionnaire save could hold the whole app for minutes
 * (review of 2026-12-29) — in the save itself, before any PDF is built.
 *
 * The kept-aside check (computeSetAside, run on every save of a form that
 * already has a file) removed a " — Row N" ending from each label with a
 * pattern that tried every space of a run of spaces as a start, so the time
 * grew with the SQUARE of the run: a label of 80,000 spaces and a dash held
 * the app for 10 seconds, a 1 MB one for about 25 minutes — and again on every
 * later save of that form, because the label is then in the stored file.
 *
 * The pattern now looks for the ending only where its spaces begin. It removes
 * the same ending from every label (old pattern against new, below). What
 * would hang runs in a child process with a kill timer and a memory cap.
 * Every name and number here is made up.
 */
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const { spawnSync } = require('child_process');

const SVC_PATH = require.resolve('../src/services/htmlQuestionnaireService');

// `body` runs in a child process (async) and what it returns comes back. The child is stopped after `limitMs`
// and cannot use more than `heapMb` of memory for its objects.
function inChild(body, { limitMs, heapMb = 256 }) {
  const script = `
    (async () => {
      const t0 = Date.now();
      const out = await (async () => { ${body} })();
      process.stdout.write('\\n' + JSON.stringify({ ms: Date.now() - t0, out }));
      process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const r = spawnSync(process.execPath, [`--max-old-space-size=${heapMb}`, '-e', script], { encoding: 'utf8', timeout: limitMs, maxBuffer: 16 << 20 });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the child process was stopped after ${limitMs} ms — the save no longer finishes in time`);
  assert.equal(r.status, 0, `the child process failed (${r.signal || `exit ${r.status}`}): ${String(r.stderr).slice(-400)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// ─── The kept-aside check ────────────────────────────────────────────────────

test('a label of 200,000 spaces and a dash — in the save, in the stored file or in the kept-aside list — is checked in a moment (it held the app for a minute)', () => {
  const { ms, out } = inChild(`
    const svc = require(${JSON.stringify(SVC_PATH)});
    const bad = (n) => ({ section: 'Made Up Section', label: ' '.repeat(200000) + '\\u2014' + n, key: 'k' + n, value: 'x' });
    const plain = { section: 'Made Up Section', label: 'Full name', key: 'a1', value: 'Made Up Person' };
    const t = [Date.now()];
    const a = svc.computeSetAside({ previousFields: [plain], previousSetAside: [], incomingFields: [bad(1), plain] });           // in the save
    t.push(Date.now());
    const b = svc.computeSetAside({ previousFields: [bad(2), plain], previousSetAside: [], incomingFields: [plain] });           // in the stored file
    t.push(Date.now());
    const c = svc.computeSetAside({ previousFields: [plain], previousSetAside: [{ ...bad(3), setAsideAt: '2026-01-02T03:04:05.000Z' }], incomingFields: [plain] });   // in the kept-aside list
    t.push(Date.now());
    // three runs of spaces around a dash and "Row", not ending in a number: nothing to remove, still a moment
    const d = svc.computeSetAside({ previousFields: [plain], previousSetAside: [], incomingFields: [{ section: 'S', label: ' '.repeat(60000) + '\\u2014' + ' '.repeat(60000) + 'Row' + ' '.repeat(60000) + '1x', key: 'k4', value: 'x' }, plain] });
    t.push(Date.now());
    return { added: [a.added, b.added, c.added, d.added], held: [a.setAside.length, b.setAside.length, c.setAside.length, d.setAside.length], each: t.slice(1).map((x, i) => x - t[i]) };`, { limitMs: 20000 });
  assert.deepEqual(out.added, [0, 1, 0, 0]);
  assert.deepEqual(out.held, [0, 1, 1, 0]);
  assert.ok(ms < 5000, `${ms} ms (${out.each.join(' / ')})`);
});

test('the " — Row N" ending is removed from the same labels as before: old pattern against new, 120,000 made-up labels', () => {
  const src = fs.readFileSync(SVC_PATH, 'utf8');
  const m = /const _asideSpot = .*\.replace\(\/(.+?)\/i, ''\)\.trim\(\)\.toLowerCase\(\)/.exec(src);
  assert.ok(m, 'the kept-aside label pattern is where it was');
  assert.equal(m[1], '(?<!\\s)\\s+\\u2014\\s+Row\\s+\\d+$', 'the ending is looked for only where its spaces begin');
  const now = new RegExp(m[1], 'i'), before = /\s+\u2014\s+Row\s+\d+$/i;
  const strip = (re, s) => s.replace(re, '').trim().toLowerCase();
  const real = ['Employer \u2014 Row 1', 'From (MM/YYYY) \u2014 Row 12', 'City  \u2014  row 007', 'Name\t\u2014\nROW 3', 'Employer \u2014 Row 1 ', 'Employer\u2014 Row 1', 'Employer \u2014Row 1', 'Employer - Row 1',
    'Employer \u2014 Row', 'Employer \u2014 Row x', ' \u2014 Row 5', '\u2014 Row 5', '  \u2014 Row 5', 'A \u2014 Row 1 \u2014 Row 2', 'A \u2014 Row 1 \u2014 Row 2x', 'Row 5', '', ' ', 'Full name', 'Employer\u00a0\u2014\u00a0Row\u00a09', 'Employer \u2014  Row 1\n'];
  for (const s of real) assert.equal(strip(now, s), strip(before, s), JSON.stringify(s));
  assert.equal(strip(now, 'Employer \u2014 Row 12'), 'employer');
  assert.equal(strip(now, 'A \u2014 Row 1 \u2014 Row 2'), 'a \u2014 row 1');
  // every mix of these pieces, by a fixed made-up sequence
  const pieces = [' ', ' ', '  ', '\t', '\n', '\u00a0', '\u2014', '\u2014', 'Row', 'row', 'ROW', 'Ro', 'w', '1', '23', 'x', 'A', '-', '\u2013'];
  let seed = 20261229;
  const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  for (let i = 0; i < 120000; i++) {
    let s = '';
    for (let n = 1 + (next() % 9); n > 0; n--) s += pieces[next() % pieces.length];
    assert.equal(s.replace(now, ''), s.replace(before, ''), JSON.stringify(s));
  }
});

test('pins: an answer still on the page in the same column (its row moved up) is not kept aside; one that left the page is', () => {
  const svc = require('../src/services/htmlQuestionnaireService');
  const was = [{ section: 'Jobs \u203a Table', label: 'Employer \u2014 Row 2', key: 'p-tbl-ma-jobs-r2-employer', value: 'Second Co' },
               { section: 'Jobs \u203a Table', label: 'Employer \u2014 Row 3', key: 'p-tbl-ma-jobs-r3-employer', value: 'Third Co' }];
  const moved = svc.computeSetAside({ previousFields: was, previousSetAside: [], now: '2026-01-02T03:04:05.000Z',
    incomingFields: [{ section: 'Jobs \u203a Table', label: 'Employer  \u2014  Row 1', key: 'p-tbl-ma-jobs-r1-employer', value: 'Second Co' }] });
  assert.equal(moved.added, 1);
  assert.deepEqual(moved.setAside.map((e) => e.value), ['Third Co']);
});
