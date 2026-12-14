'use strict';

// Switch MONDAY_TRIM_READINESS (2026-12-14): the daily readiness check reads the same things in
// fewer Monday calls.
//   off (unset / anything but "on") — the very same Monday calls (query text and variables, in the
//        same order), the same lines, the same gates, the same pauses, as origin/main 89bd95e.
//   on  — 25 cases at a time: one request reads their checklists, one the current numbers of their
//         'numbers' cases; template ids already read in the run are not read again. A failed
//         request, or a case it did not answer, is read on its own at its turn, as before. The
//         same writes, gates, lines (one warning line a run per kind of failed batch) and counts.
// Everything runs against a fake Monday (test/helpers/readinessHarness.js).

const test   = require('node:test');
const assert = require('node:assert/strict');

const { harness, buildWorld, standardPoison, seeded, C, FULL, NUMBERS, TERMINAL } = require('./helpers/readinessHarness');
const H = harness();
const { runDaily, goldenOf, kindOf, execParts, freshService, mondayApi } = H;

const plain = (x) => JSON.parse(JSON.stringify(x));
const byKind = (calls) => { const k = {}; for (const c of calls) { const x = kindOf(c); k[x] = (k[x] || 0) + 1; } return k; };
const WARN_RE = /^\[Readiness\] (checklist read|current numbers read): \d+ of \d+ batch request\(s\) failed, read one by one instead: /;
/** What must be the same on and off: every write (text + variables), gate, line and pause, in order. */
const outcome = (run, { dropWarns = false } = {}) => run.events
  .filter((e) => e.t !== 'call' || /^\s*mutation/.test(e.q))
  .filter((e) => !(dropWarns && e.t === 'log' && e.level === 'warn' && WARN_RE.test(e.msg)))
  .map((e) => JSON.stringify(e));
const doneLine = (run) => run.events.filter((e) => e.t === 'log' && /Done in/.test(e.msg)).map((e) => e.msg);
const warns = (run) => run.events.filter((e) => e.t === 'log' && e.level === 'warn').map((e) => e.msg);
const withWorld = (seed, n) => { const w = buildWorld({ seed, n }); return w; };

/* ── the switch ─────────────────────────────────────────────────────────── */

test('the switch reads "on" only (any case, spaces); unset, off and anything else are off', () => {
  const CR = freshService();
  const saved = process.env.MONDAY_TRIM_READINESS;
  try {
    for (const v of ['on', 'ON', ' On ']) { process.env.MONDAY_TRIM_READINESS = v; assert.equal(CR.trimOn(), true, v); }
    for (const v of ['', 'off', 'yes', 'true', '1', 'count']) { process.env.MONDAY_TRIM_READINESS = v; assert.equal(CR.trimOn(), false, v); }
    delete process.env.MONDAY_TRIM_READINESS; assert.equal(CR.trimOn(), false);
  } finally { if (saved === undefined) delete process.env.MONDAY_TRIM_READINESS; else process.env.MONDAY_TRIM_READINESS = saved; }
});

test('the suite runs with the switch forced off; it is written up in config/features.js', () => {
  assert.equal(process.env.MONDAY_TRIM_READINESS, '');
  const doc = require('fs').readFileSync(require.resolve('../config/features.js'), 'utf8');
  assert.match(doc, /MONDAY_TRIM_READINESS = off \| on/);
});

test('the switch is read once, at the start of a run — a run never mixes the two ways', async () => {
  const flip = (to) => { let done = false; return (q) => { if (!done && /items_page\(limit: 200/.test(q)) { done = true; process.env.MONDAY_TRIM_READINESS = to; } }; };
  // turned on while the list is read: the rest of that run still reads one case at a time
  const off = await runDaily('off', { during: flip('on') });
  assert.equal(off.error, null);
  assert.ok(!Object.keys(byKind(off.calls)).some((k) => k.endsWith(':batch')), 'no batched read in a run that started off');
  // turned off while the list is read: the run that started on keeps batching
  const on = await runDaily('on', { during: flip('off') });
  assert.equal(on.error, null);
  assert.ok(byKind(on.calls)['exec:batch'] > 0);
  assert.equal(byKind(on.calls).exec || 0, 0);
});

/* ── off = today, byte for byte ─────────────────────────────────────────── */

test('off: every Monday call (text and variables, in order), line, gate and pause equal origin/main 89bd95e\'s (golden fixture)', async () => {
  // test/fixtures/readinessOffGolden.json: this harness run against `git archive 89bd95e src config` (before the trim).
  const gold = require('./fixtures/readinessOffGolden.json');
  for (const mode of [undefined, '', 'off', 'yes', 'true']) {
    const world = buildWorld();
    const run = await runDaily(mode, { world, faults: { poison: standardPoison(world) } });
    assert.equal(run.error, null);
    assert.deepEqual(plain(goldenOf(run)), gold, JSON.stringify(mode));
  }
  // the golden covers what it should: full and numbers paths, templates, writes, both gates, errors
  const kinds = {};
  for (const e of gold.events) if (e.t === 'call') { const x = kindOf({ q: gold.queries[e.k], v: e.v }); kinds[x] = (kinds[x] || 0) + 1; }
  assert.deepEqual(kinds, { list: 3, sla: 1, exec: 329, tmpl: 105, cur: 169, write: 216 });
  assert.deepEqual([...new Set(gold.events.filter((e) => e.t === 'gate').map((e) => e.name))].sort(), ['onFullyComplete', 'onThresholdMet']);
  assert.ok(gold.events.some((e) => e.t === 'log' && /gate failed/.test(e.msg)));
  assert.ok(gold.events.some((e) => e.t === 'log' && /numbers only/.test(e.msg)));
  assert.equal(gold.events.filter((e) => e.t === 'log' && /Done in/.test(e.msg))[0].msg, '[Readiness] Done in Xs — 238 updated, 227 skipped, 13 errors');
});

test('off: the single checklist read still sends today\'s exact text (shared with the batched read)', async () => {
  const CR = freshService();
  const TODAY = 'query($boardId: ID!, $colId: String!, $val: String!) {\n       items_page_by_column_values(\n         limit: 500,\n         board_id: $boardId,\n         columns: [{ column_id: $colId, column_values: [$val] }]\n       ) {\n         items {\n           id\n           column_values(ids: ["a","b"]) { id text }\n         }\n       }\n     }';
  const calls = [];
  const saved = mondayApi.query;
  mondayApi.query = async (q, v) => { calls.push({ q, v }); return {}; };
  try { assert.deepEqual(await CR._internal.fetchExecutionItems('1', 'c', ['a', 'b'], 'R-1'), []); } finally { mondayApi.query = saved; }
  assert.equal(calls[0].q, TODAY);
  assert.deepEqual(calls[0].v, { boardId: '1', colId: 'c', val: 'R-1' });
});

/* ── on = the same writes, fewer calls ──────────────────────────────────── */

test('on: the standard world — the same writes, gates, lines, pauses and counts as off, in far fewer calls', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1, faults: { poison: standardPoison(w1) } });
  const on = await runDaily('on', { world: w2, faults: { poison: standardPoison(w2) } });
  assert.equal(on.error, null);
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  assert.deepEqual(doneLine(on), doneLine(off));
  assert.deepEqual(plain(w2.cm), plain(w1.cm), 'the board ends the same');
  assert.ok(on.calls.length < off.calls.length / 2, `${on.calls.length} vs ${off.calls.length}`);
  // the poisoned checklist made its batch fail: one line, its cases read on their own
  assert.equal(warns(on).length, 1);
  assert.match(warns(on)[0], /^\[Readiness\] checklist read: 1 of \d+ batch request\(s\) failed/);
});

test('on: every batched part is the single read\'s text; every items(ids:) read sends a limit equal to its ids', async () => {
  const run = await runDaily('on');
  const single = (cols) => { const CR = freshService(); let q; const saved = mondayApi.query; mondayApi.query = async (x) => { q = x; return {}; }; return CR._internal.fetchExecutionItems('1', 'c', cols, 'r').then(() => { mondayApi.query = saved; return q; }); };
  let batches = 0;
  for (const c of run.calls) {
    const kind = kindOf(c);
    if (kind === 'exec:batch') {
      batches++;
      const parts = execParts(c.q, c.v);
      assert.ok(parts.length >= 1 && parts.length <= 25);
      const one = await single(parts[0].cols);
      const body = one.slice(one.indexOf('items_page_by_column_values'), one.lastIndexOf('}'));
      parts.forEach((p, i) => assert.ok(c.q.includes(`a${i}: ` + body.replace('[$val]', `[$v${i}]`).trimEnd()), `part ${i}`));
      assert.equal(new Set(parts.map((p) => p.ref)).size, parts.length, 'a ref once per request');
    }
    if (kind === 'cur:batch' || kind === 'tmpl') assert.equal(c.v.lim, c.v.ids.length);
    if (kind === 'cur:batch') assert.ok(c.v.ids.length <= 25);
  }
  assert.ok(batches > 0);
});

test('on: no template id is asked twice in a run — not even one Monday did not return', async () => {
  const world = buildWorld();
  const run = await runDaily('on', { world });
  const asked = run.calls.filter((c) => kindOf(c) === 'tmpl').flatMap((c) => c.v.ids);
  assert.equal(new Set(asked).size, asked.length);
  const missing = asked.filter((id) => !world.templates.has(id));
  assert.ok(missing.length > 0, 'the world has ids Monday does not return');
  const offAsked = (await runDaily('off')).calls.filter((c) => kindOf(c) === 'tmpl').flatMap((c) => c.v.ids);
  assert.deepEqual(new Set(asked), new Set(offAsked), 'the same ids, each once');
});

test('on: a failed template read is not remembered — the next case with that id asks again, as off', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const p = (w) => ({ poison: { tmpl: standardPoison(w).tmpl } });
  const off = await runDaily('off', { world: w1, faults: p(w1) });
  const on = await runDaily('on', { world: w2, faults: p(w2) });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  const bad = [...standardPoison(w2).tmpl][0];
  const onAsks = on.calls.filter((c) => kindOf(c) === 'tmpl' && c.v.ids.includes(bad)).length;
  const offAsks = off.calls.filter((c) => kindOf(c) === 'tmpl' && c.v.ids.includes(bad)).length;
  assert.ok(onAsks > 1 && onAsks === offAsks, `${onAsks} / ${offAsks}`);
});

/* ── failures: each case ends as it would have off ──────────────────────── */

test('on: a checklist batch that throws → one line, its cases read on their own at their turn; same outcome', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const on = await runDaily('on', { world: w2, faults: { batchThrow: (kind, k) => kind === 'exec' && (k === 1 || k === 4) } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  assert.deepEqual(warns(on), [warns(on)[0]]);
  assert.match(warns(on)[0], /^\[Readiness\] checklist read: 2 of \d+ batch request\(s\) failed, read one by one instead: socket hang up \(fake\)$/);
  const k = byKind(on.calls);
  assert.ok(k.exec > 25 && k.exec <= 50, `single checklist reads: ${k.exec}`);
});

test('on: a numbers batch that throws → one line, those cases read their numbers on their own; same outcome', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const on = await runDaily('on', { world: w2, faults: { batchThrow: (kind) => kind === 'cur' } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  assert.equal(warns(on).length, 1);
  assert.match(warns(on)[0], /^\[Readiness\] current numbers read: (\d+) of \1 batch request\(s\) failed/);
  assert.equal(byKind(on.calls).cur, byKind(off.calls).cur, 'every numbers case read its own, as off');
});

test('on: a part missing or null, an id left out → only those cases read on their own; no warning line', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const refs = w2.cm.map((c) => c.cols[C.caseRef]).filter(Boolean);
  const drop = new Set(refs.filter((_, i) => i % 17 === 3)), nul = new Set(refs.filter((_, i) => i % 23 === 5));
  const ids = new Set(w2.cm.filter((c, i) => i % 7 === 2).map((c) => c.id));
  const on = await runDaily('on', { world: w2, faults: { aliasFault: (ref) => (drop.has(ref) ? 'drop' : nul.has(ref) ? 'null' : null), idDrop: (id) => ids.has(id) } });
  assert.deepEqual(outcome(on), outcome(off));
  assert.deepEqual(warns(on), []);
  const singles = on.calls.filter((c) => kindOf(c) === 'exec').map((c) => c.v.val);
  assert.ok(singles.length > 0);
  for (const r of singles) assert.ok(drop.has(r) || nul.has(r), r);
  const curSingles = on.calls.filter((c) => kindOf(c) === 'cur').map((c) => c.v.ids[0]);
  assert.ok(curSingles.length > 0);
  for (const id of curSingles) {
    const c = w2.cm.find((x) => x.id === id);
    assert.ok(ids.has(id) || drop.has(c.cols[C.caseRef]) || nul.has(c.cols[C.caseRef]), id);
  }
});

test('on: Monday failing on a case\'s own read after its batch failed → that case is an error, as off', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const poison = (w) => ({ exec: standardPoison(w).exec, cur: standardPoison(w).cur, write: standardPoison(w).write });
  const off = await runDaily('off', { world: w1, faults: { poison: poison(w1) } });
  const on = await runDaily('on', { world: w2, faults: { poison: poison(w2), batchThrow: (kind, k) => k % 3 === 0 } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  assert.match(doneLine(on)[0], /[1-9]\d* errors$/);
  // a batch holding a poisoned case fails too, so here the checklist batch fails twice in a row and
  // is not sent again this run (BATCH_GIVE_UP) — one line for it; the outcome is the same either way
  assert.ok(warns(on).length >= 1 && warns(on).every((m) => WARN_RE.test(m)), JSON.stringify(warns(on)));
});

/* ── a failing batch costs little: sent at most twice, given up after 2 in a row ── */

test('on: each batched read is sent with retries 1 (at most twice); off, and every other call on, passes no retries (today\'s 3)', async () => {
  const CR = freshService();
  assert.equal(CR._internal.BATCH_RETRIES, 1); assert.equal(CR._internal.BATCH_GIVE_UP, 2);
  const off = await runDaily('off', { world: buildWorld() });
  assert.ok(off.retries.every((r) => r === null), 'off: no call passes a retries argument');
  const on = await runDaily('on', { world: buildWorld() });
  const callsOn = on.events.filter((e) => e.t === 'call');
  assert.equal(callsOn.length, on.retries.length);
  let batches = 0;
  callsOn.forEach((c, i) => {
    const kind = kindOf(c);
    if (kind === 'exec:batch' || kind === 'cur:batch') { batches++; assert.deepEqual(on.retries[i], { n: 1, r: 1 }, kind); }
    else assert.equal(on.retries[i], null, kind);
  });
  assert.ok(batches > 10);
});

test('on: a checklist batch failing every time → asked twice, then every case reads its own, as off; one line says so', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const on = await runDaily('on', { world: w2, faults: { batchThrow: (kind) => kind === 'exec' } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  assert.deepEqual(doneLine(on), doneLine(off));
  const k = byKind(on.calls), ko = byKind(off.calls);
  assert.equal(k['exec:batch'], 2);
  assert.equal(k['cur:batch'] || 0, 0, 'no numbers batch without pre-read checklists');
  assert.equal(k.exec, ko.exec); assert.equal(k.cur, ko.cur);
  assert.ok(on.calls.length <= off.calls.length + 2, `on ${on.calls.length} vs off ${off.calls.length}`);
  assert.deepEqual(warns(on), ['[Readiness] checklist read: 2 of 2 batch request(s) failed, read one by one instead: socket hang up (fake) (2 in a row: not batched again this run)']);
});

test('on: a numbers batch failing every time → asked twice, then read one by one; checklists stay batched', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const on = await runDaily('on', { world: w2, faults: { batchThrow: (kind) => kind === 'cur' } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  const k = byKind(on.calls), ko = byKind(off.calls);
  assert.equal(k['cur:batch'], 2);
  assert.equal(k.cur, ko.cur);
  assert.ok(k['exec:batch'] > 10 && (k.exec || 0) < ko.exec);
  assert.deepEqual(warns(on), ['[Readiness] current numbers read: 2 of 2 batch request(s) failed, read one by one instead: socket hang up (fake) (2 in a row: not batched again this run)']);
});

test('on: failures not in a row never stop the batching (a success resets the count)', async () => {
  const w1 = buildWorld(), w2 = buildWorld();
  const off = await runDaily('off', { world: w1 });
  const on = await runDaily('on', { world: w2, faults: { batchThrow: (kind, k) => kind === 'exec' && k % 2 === 0 } });
  assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off));
  const n = byKind(on.calls)['exec:batch'];
  assert.ok(n > 10, String(n));
  assert.equal(warns(on).length, 1);
  assert.doesNotMatch(warns(on)[0], /not batched again/);
});

test('on: 48 random boards with random failures — the same writes, gates, lines, pauses and counts as off', async () => {
  for (let seed = 101; seed < 149; seed++) {
    const rnd = seeded(seed * 7);
    const n = 20 + Math.floor(rnd() * 240);
    const w1 = withWorld(seed, n), w2 = withWorld(seed, n);
    const refs = w1.cm.map((c) => c.cols[C.caseRef]).filter(Boolean);
    const ids = w1.cm.map((c) => c.id);
    const tmplIds = [...new Set([...w1.exec.values()].flat().map((r) => r.intake).filter((x) => /^\d+$/.test(x)))];
    const some = (arr, p) => new Set(arr.filter(() => rnd() < p));
    const poison = { exec: some(refs, 0.02), tmpl: some(tmplIds, 0.02), cur: some(ids, 0.02), write: some(ids, 0.02) };
    const throwP = rnd() < 0.5 ? 0 : 0.3;
    const throwAt = new Set(Array.from({ length: 40 }, (_, k) => k).filter(() => rnd() < throwP));
    const drop = some(refs, 0.05), nul = some(refs, 0.03), idOut = some(ids, 0.05);
    const off = await runDaily(undefined, { world: w1, faults: { poison } });
    const on = await runDaily('on', { world: w2, faults: { poison, batchThrow: (kind, k) => throwAt.has(k), aliasFault: (r) => (drop.has(r) ? 'drop' : nul.has(r) ? 'null' : null), idDrop: (id) => idOut.has(id) } });
    assert.equal(off.error, null); assert.equal(on.error, null);
    assert.deepEqual(outcome(on, { dropWarns: true }), outcome(off), `seed ${seed}`);
    assert.deepEqual(doneLine(on), doneLine(off), `seed ${seed}`);
    assert.deepEqual(plain(w2.cm), plain(w1.cm), `seed ${seed}: the board ends the same`);
    assert.ok(warns(on).length <= 2 && warns(on).every((m) => WARN_RE.test(m)), `seed ${seed}`);
    // fewer calls whenever no batch failed (a failed batch is one call more than off, for its cases)
    if (!warns(on).length) assert.ok(on.calls.length <= off.calls.length, `seed ${seed}`);
  }
});

/* ── the probe-sized board ──────────────────────────────────────────────── */

/** 840 rows as the 2026-12-14 probe: 94 with no case number, 88 locked, 109 'full', 549 'numbers'. */
function probeWorld() {
  const rnd = seeded(2026);
  const cm = [], exec = new Map(), templates = new Map();
  for (let i = 0; i < 60; i++) templates.set(String(5000000 + i), { color_mm0x78rc: 'Yes', color_mm0xmrw: 'No', dropdown_mm0x9v5q: 'Mandatory' });
  const kinds = [...Array(94).fill('noref'), ...Array(88).fill('locked'), ...Array(109).fill('full'), ...Array(549).fill('numbers')];
  for (let i = kinds.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [kinds[i], kinds[j]] = [kinds[j], kinds[i]]; }
  kinds.forEach((k, i) => {
    const ref = k === 'noref' ? '' : `2026-P-${i}`;
    const stage = k === 'full' ? FULL[i % 4] : k === 'numbers' ? NUMBERS[i % NUMBERS.length] : TERMINAL[i % 3];
    cm.push({ id: String(8100000 + i), cols: { [C.caseRef]: ref, [C.caseType]: 'CEC', [C.caseStage]: stage, [C.lock]: k === 'locked' ? 'Yes' : '', [C.qReadiness]: '50', [C.qStatus]: '', [C.rfr]: '', [C.docReadiness]: '0', [C.docUploaded]: '0', [C.blockingDoc]: '0', [C.missing]: '0' } });
    if (ref) {
      const rows = [];
      const m = rnd() < 0.08 ? 0 : 3 + Math.floor(rnd() * 20);
      for (let j = 0; j < m; j++) {
        const legacy = rnd() < 0.1;
        rows.push({ id: `${i}-${j}`, status: rnd() < 0.5 ? 'Reviewed' : 'Missing', intake: legacy ? String(5000000 + Math.floor(rnd() * 70)) : `code:D${j}`, counts: '', blocking: null, required: '' });
      }
      exec.set(ref, rows);
    }
  });
  return { cm, exec, templates, sla: [{ name: 'CEC', threshold: '80', active: 'Yes' }] };
}

test('on: the probe-sized board (840 rows; 658 cases read) — 5 list pages + 1 + 27 checklist batches + ≤27 numbers batches + templates + writes', async () => {
  const off = await runDaily('off', { world: probeWorld() });
  const on = await runDaily('on', { world: probeWorld() });
  assert.deepEqual(outcome(on), outcome(off));
  const k = byKind(on.calls), ko = byKind(off.calls);
  assert.equal(k.list, 5); assert.equal(k.sla, 1);
  assert.equal(k['exec:batch'], Math.ceil(658 / 25));      // 27
  assert.equal(k.exec || 0, 0); assert.equal(k.cur || 0, 0);
  assert.ok(k['cur:batch'] <= 27, String(k['cur:batch']));
  assert.equal(k.write, ko.write);
  assert.ok(k.tmpl <= 1 + Math.ceil(70 / 100) * 70, String(k.tmpl));
  assert.equal(ko.exec, 658);
  const reads = on.calls.length - k.write, readsOff = off.calls.length - ko.write;
  console.log(`probe-sized board: off ${off.calls.length} calls (${readsOff} reads + ${ko.write} writes); on ${on.calls.length} calls (${reads} reads: ${JSON.stringify(k)})`);
  assert.ok(reads <= 5 + 1 + 27 + 27 + k.tmpl);
});

/* ── the other callers are untouched by the switch ──────────────────────── */

test('on: calculateForCase / refreshAllDocNumbers called from elsewhere read as always (no batch, no cache)', async () => {
  const world = buildWorld({ seed: 5, n: 60 });
  const fake = H.fakeMonday(world);
  const saved = mondayApi.query, savedEnv = process.env.MONDAY_TRIM_READINESS, savedLog = console.log;
  mondayApi.query = fake.query; process.env.MONDAY_TRIM_READINESS = 'on'; console.log = () => {};
  try {
    const CR = freshService();
    await CR.refreshAllDocNumbers({ dryRun: true });
    const c = world.cm.find((x) => x.cols[C.caseRef] && (world.exec.get(x.cols[C.caseRef]) || []).length);
    await CR.calculateForCase({ masterItemId: c.id, caseRef: c.cols[C.caseRef], caseType: 'CEC', caseStage: 'Profile Created' });
    await CR.calculateForCase({ masterItemId: c.id, caseRef: c.cols[C.caseRef], caseType: 'CEC', caseStage: 'Internal Review' });
  } finally { mondayApi.query = saved; process.env.MONDAY_TRIM_READINESS = savedEnv; console.log = savedLog; }
  assert.ok(fake.calls.length > 0);
  assert.ok(!fake.calls.some((c) => /\$lim:Int!|a0:/.test(c.q)), 'no batched read');
});
