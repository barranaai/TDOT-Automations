'use strict';

// Switch MONDAY_TRIM_NEEDS_ATTENTION (2026-12-12): the daily "Needs attention" check reads the
// same things in fewer Monday calls.
//   off (unset / anything but "on") — the very same queries and variables, in the same order, as before.
//   on  — the Cases board 100 rows a page; the per-case look-ups (checklist there? family members,
//         checklist member types, newest checklist row, balance owed) 25 to a request; a failed
//         request, or a case it did not answer, asked again on its own as before. Same list.
// Everything runs against a fake Monday (test/helpers/needsAttentionHarness.js).

const test   = require('node:test');
const assert = require('node:assert/strict');

const { harness, buildWorld, NOW } = require('./helpers/needsAttentionHarness');
const H = harness();
const { NA, mondayApi, runCheck, goldenOf, kindOf, parseSubs } = H;
const leadService = require('../src/services/leadService');

const plain = (x) => JSON.parse(JSON.stringify(x));
const byKind = (calls) => { const k = {}; for (const c of calls) { const x = kindOf(c); k[x] = (k[x] || 0) + 1; } return k; };
const askedValues = (calls, kind) => calls.flatMap((c) => (/items_page_by_column_values/.test(c.q) ? parseSubs(c.q, c.v) : []))
  .filter((s) => s.kind === kind).map((s) => s.value);

/* ── the switch ─────────────────────────────────────────────────────────── */

test('the switch reads "on" only (any case, spaces); unset, off and anything else are off', () => {
  const saved = process.env.MONDAY_TRIM_NEEDS_ATTENTION;
  try {
    for (const v of ['on', 'ON', ' On ']) { process.env.MONDAY_TRIM_NEEDS_ATTENTION = v; assert.equal(NA.trimOn(), true, v); }
    for (const v of ['', 'off', 'yes', 'true', '1', 'count']) { process.env.MONDAY_TRIM_NEEDS_ATTENTION = v; assert.equal(NA.trimOn(), false, v); }
    delete process.env.MONDAY_TRIM_NEEDS_ATTENTION; assert.equal(NA.trimOn(), false);
  } finally { if (saved === undefined) delete process.env.MONDAY_TRIM_NEEDS_ATTENTION; else process.env.MONDAY_TRIM_NEEDS_ATTENTION = saved; }
});

test('the suite runs with the switch forced off; it is written up in config/features.js', () => {
  assert.equal(process.env.MONDAY_TRIM_NEEDS_ATTENTION, '');
  const doc = require('fs').readFileSync(require.resolve('../config/features.js'), 'utf8');
  assert.match(doc, /MONDAY_TRIM_NEEDS_ATTENTION = off \| on/);
});

test('the switch is read once, at the start of a check — a check never mixes the two ways', async () => {
  // turned on while the Cases board is being read: the rest of that check still reads one case at a time
  const world = buildWorld();
  const savedRead = NA.io.readCases;
  NA.io.readCases = async (...a) => { const r = await savedRead(...a); process.env.MONDAY_TRIM_NEEDS_ATTENTION = 'on'; return r; };
  try {
    const run = await runCheck('off', { world });
    assert.ok(!Object.keys(byKind(run.calls)).some((k) => k.endsWith(':batch')), 'no batched read in a check that started off');
  } finally { NA.io.readCases = savedRead; }
});

/* ── off = today, byte for byte ─────────────────────────────────────────── */

test('off: every Monday call (query text and variables, in order) and the whole result equal origin/main adf0b8e\'s (golden fixture)', async () => {
  // test/fixtures/needsAttentionOffGolden.json: this harness run against `git archive adf0b8e src config` (before the trim).
  const gold = require('./fixtures/needsAttentionOffGolden.json');
  for (const mode of [undefined, '', 'off', 'yes']) {
    const run = await runCheck(mode);
    assert.equal(run.error, null);
    assert.deepEqual(plain(goldenOf(run)), gold, JSON.stringify(mode));
  }
  assert.equal(gold.calls.length, 300);
  assert.equal(gold.snapshot.entries.length, 260);
});

test('off: findAllByColumnValue sends today\'s query text (shared with the batched read, unchanged)', async () => {
  const TODAY = 'query($boardId: ID!, $colId: String!, $val: String!, $limit: Int!) {\n       items_page_by_column_values(limit: $limit, board_id: $boardId, columns: [{ column_id: $colId, column_values: [$val] }]) {\n         items { id name created_at column_values { id text value } }\n       }\n     }';
  const calls = [];
  const saved = mondayApi.query;
  mondayApi.query = async (q, v) => { calls.push({ q, v }); return {}; };
  try { assert.deepEqual(await leadService.findAllByColumnValue('clientMasterItemId', '777'), []); } finally { mondayApi.query = saved; }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].q, TODAY);
  assert.deepEqual(Object.keys(calls[0].v), ['boardId', 'colId', 'val', 'limit']);
  assert.equal(calls[0].v.limit, 50);
});

/* ── on = the same list, fewer calls ────────────────────────────────────── */

test('on: the very same result as off (golden), in far fewer calls — CM pages = ceil(rows/100), look-ups = ceil(cases/25)', async () => {
  const gold = require('./fixtures/needsAttentionOffGolden.json');
  const world = buildWorld();
  const on = await runCheck('on', { world });
  assert.equal(on.error, null);
  assert.deepEqual(plain(on.snap), gold.snapshot);
  const off = await runCheck('off', { world });
  const k = byKind(on.calls), ko = byKind(off.calls);
  assert.equal(k.cm, Math.ceil(world.cm.length / 100));
  assert.equal(ko.cm, Math.ceil(world.cm.length / 25));
  for (const kind of ['checklist', 'family', 'members', 'newest', 'balance']) {
    assert.ok(ko[kind] > 0, `the fixture asks ${kind}`);
    assert.equal(k[`${kind}:batch`], Math.ceil(ko[kind] / 25), kind);
    assert.equal(k[kind], undefined, `${kind}: nothing asked on its own when nothing fails`);
  }
  assert.ok(ko.checklist > 100, 'more than 4 checklist batches');
  assert.ok(ko.balance > 50, 'several balance batches');
  assert.equal(k.deep, ko.deep, 'the deep notes read is not touched');
  assert.equal(on.calls.length, 22);
  assert.equal(off.calls.length, 300);
  // the same cases asked, each once
  for (const kind of ['checklist', 'family', 'members', 'newest', 'balance']) {
    assert.deepEqual(askedValues(on.calls, kind), askedValues(off.calls, kind), kind);
  }
});

test('on: each part of a batched read is exactly today\'s single read (same text, same limit, same variables but the value)', async () => {
  const world = buildWorld();
  const on = await runCheck('on', { world });
  const off = await runCheck('off', { world });
  for (const kind of ['checklist', 'family', 'members', 'newest']) {
    const single = off.calls.find((c) => kindOf(c) === kind);
    const HEAD = 'query($b:ID!,$v:String!){ ';
    assert.ok(single.q.startsWith(HEAD) && single.q.endsWith(' }'));
    const part = single.q.slice(HEAD.length, -2);
    for (const c of on.calls.filter((x) => kindOf(x) === `${kind}:batch`)) {
      const n = Object.keys(c.v).length - 1;
      assert.ok(n >= 1 && n <= 25);
      const want = 'query($b:ID!,' + Array.from({ length: n }, (_, i) => `$v${i}:String!`).join(',') + '){ '
        + Array.from({ length: n }, (_, i) => `a${i}: ` + part.replace('[$v]', `[$v${i}]`)).join(' ') + ' }';
      assert.equal(c.q, want, kind);
      assert.equal(c.v.b, single.v.b, kind);
    }
  }
  const single = off.calls.find((c) => kindOf(c) === 'balance');
  const part = single.q.slice(single.q.indexOf('items_page_by_column_values'), single.q.lastIndexOf('\n     }'));
  for (const c of on.calls.filter((x) => kindOf(x) === 'balance:batch')) {
    const n = Object.keys(c.v).length - 3;
    const want = `query($boardId: ID!, $colId: String!, $limit: Int!, ${Array.from({ length: n }, (_, i) => `$v${i}: String!`).join(', ')}) {\n       `
      + Array.from({ length: n }, (_, i) => `a${i}: ` + part.replace('[$val]', `[$v${i}]`)).join('\n       ') + '\n     }';
    assert.equal(c.q, want);
    assert.deepEqual([c.v.boardId, c.v.colId, c.v.limit], [single.v.boardId, single.v.colId, single.v.limit]);
  }
});

test('on: the Cases board pages carry today\'s columns and notes; only the page size changes', async () => {
  const world = buildWorld();
  const on = await runCheck('on', { world });
  const off = await runCheck('off', { world });
  const cmOn = on.calls.filter((c) => kindOf(c) === 'cm'), cmOff = off.calls.filter((c) => kindOf(c) === 'cm');
  assert.equal(cmOn[0].q, cmOff[0].q.replace('items_page(limit:25)', 'items_page(limit:100)'));
  for (const c of cmOn.slice(1)) assert.equal(c.q, cmOff[1].q.replace('items_page(limit:25, cursor:$c)', 'items_page(limit:100, cursor:$c)'));
  assert.equal(world.cm.length, 305);
  assert.deepEqual(cmOn.map((c) => c.v.c), [undefined, 'p:100', 'p:200', 'p:300']);
});

test('on: same result as off over many made-up boards (seeded, so the same every run)', async () => {
  for (let seed = 101; seed <= 112; seed++) {
    const world = buildWorld({ seed, n: 130 + (seed % 5) * 30 });
    const off = await runCheck('off', { world });
    const on = await runCheck('on', { world });
    assert.equal(off.error, null);
    assert.deepEqual(plain(on.snap), plain(off.snap), `seed ${seed}`);
    assert.ok(on.calls.length < off.calls.length / 4, `seed ${seed}: ${on.calls.length} vs ${off.calls.length}`);
  }
});

test('on asks the checklist for the very same cases as off (the note rule for "Onboarding started automatically" is not trimmed)', async () => {
  for (let seed = 201; seed <= 220; seed++) {
    const world = buildWorld({ seed, n: 120 });
    const off = await runCheck('off', { world });
    const on = await runCheck('on', { world });
    assert.deepEqual(askedValues(on.calls, 'checklist'), askedValues(off.calls, 'checklist'), `seed ${seed}`);
  }
});

/* ── on, when Monday fails: the same answers, the same "could not be checked" lines ─ */

/**
 * Off with some single reads failing, and on with every batch holding one of those cases failing
 * (or the case's part missing) — the cases then go one by one and fail the same way.
 */
async function sameAsOff(world, { fail = {}, how = {}, alias = {} }, tag) {
  const failSingle = (kind, v) => !!(fail[kind] && fail[kind].has(String(v)));
  const off = await runCheck('off', { world, faults: { failSingle } });
  const on = await runCheck('on', { world, faults: {
    failSingle,
    batchFault: (kind, values) => (how[kind] && values.some((v) => (how[kind].refs || new Set()).has(String(v))) ? how[kind].kind : null),
    aliasFault: (kind, v) => (alias[kind] && alias[kind].has(String(v)) ? alias[kind].get(String(v)) : null),
  } });
  assert.equal(off.error, null, tag);
  assert.equal(on.error, null, tag);
  assert.deepEqual(plain(on.snap), plain(off.snap), tag);
  return { on, off };
}

/** The values a world's off run asks for, per kind (in order). */
async function asked(world) {
  const off = await runCheck('off', { world });
  const out = {};
  for (const kind of ['checklist', 'family', 'members', 'newest', 'balance']) out[kind] = askedValues(off.calls, kind).map(String);
  return out;
}

test('on, a whole batch request fails: its cases are asked one by one — same unknown count and partial lines as off', async () => {
  const world = buildWorld();
  const a = await asked(world);
  const fail = { checklist: new Set([a.checklist[3], a.checklist[60]]), balance: new Set([a.balance[30]]) };
  const how = { checklist: { kind: 'throw', refs: new Set([a.checklist[3], a.checklist[60], a.checklist[110]]) }, balance: { kind: 'throw', refs: new Set([a.balance[30]]) } };
  const { on, off } = await sameAsOff(world, { fail, how }, 'whole batch');
  assert.match(off.snap.partial.join(' '), /2 cases could not be checked for a document checklist\./);
  assert.match(off.snap.partial.join(' '), /1 case at submission could not be checked for a balance still owed\./);
  // the three failed checklist batches (cases 0-24, 50-74, 100-124) were asked again one by one: 75 single reads
  assert.equal(on.calls.filter((c) => kindOf(c) === 'checklist').length, 75);
  assert.equal(on.calls.filter((c) => kindOf(c) === 'balance').length, 25);
});

test('on, one case missing (or null) in a batched answer: only that case is asked again on its own', async () => {
  const world = buildWorld();
  const a = await asked(world);
  const alias = {
    checklist: new Map([[a.checklist[7], 'drop'], [a.checklist[40], 'null']]),
    family: new Map([[a.family[2], 'drop']]),
    balance: new Map([[a.balance[0], 'null'], [a.balance[26], 'drop']]),
  };
  const fail = { checklist: new Set([a.checklist[40]]), family: new Set([a.family[2]]), balance: new Set([a.balance[26]]) };
  const { on, off } = await sameAsOff(world, { fail, alias }, 'missing alias');
  assert.match(off.snap.partial.join(' '), /1 case could not be checked for a document checklist\./);
  assert.match(off.snap.partial.join(' '), /could not be checked for family members\./);
  assert.match(off.snap.partial.join(' '), /1 case at submission could not be checked for a balance still owed\./);
  assert.deepEqual(askedValues(on.calls.filter((c) => kindOf(c) === 'checklist'), 'checklist'), [a.checklist[7], a.checklist[40]]);
  assert.deepEqual(askedValues(on.calls.filter((c) => kindOf(c) === 'balance'), 'balance').map(String), [a.balance[0], a.balance[26]]);
});

test('on, an answer with GraphQL errors (mondayApi.query throws it) on every kind of look-up: same result as off', async () => {
  const world = buildWorld();
  const a = await asked(world);
  const how = {}, fail = {};
  for (const kind of ['checklist', 'family', 'members', 'newest', 'balance']) {
    how[kind] = { kind: 'errors', refs: new Set([a[kind][0]]) };
    fail[kind] = new Set([a[kind][0]]);
  }
  const { off } = await sameAsOff(world, { fail, how }, 'graphql errors');
  assert.match(off.snap.partial.join(' '), /1 case could not be checked for a document checklist\./);
});

test('on, everything batched fails and many single reads fail too: same counts as off', async () => {
  const world = buildWorld();
  const a = await asked(world);
  const how = {}, fail = {};
  for (const kind of ['checklist', 'family', 'members', 'newest', 'balance']) {
    how[kind] = { kind: 'throw', refs: new Set(a[kind]) };
    fail[kind] = new Set(a[kind].filter((_, i) => i % 3 === 0));
  }
  const { on, off } = await sameAsOff(world, { fail, how }, 'all batches fail');
  assert.ok(off.snap.partial.length >= 3);
  // every case was asked once in a batch and once on its own
  for (const kind of ['checklist', 'family', 'balance']) assert.equal(on.calls.filter((c) => kindOf(c) === kind).length, a[kind].length, kind);
});

test('on, a failed Client Master page fails the check exactly as off does', async () => {
  const world = buildWorld();
  for (const page of [0, 1]) {
    const off = await runCheck('off', { world, faults: { failCmPage: page } });
    const on = await runCheck('on', { world, faults: { failCmPage: page } });
    assert.ok(off.error && on.error);
    assert.equal(on.error.message, off.error.message);
  }
});

test('readCases: the listing stops at the same 5,000 rows either way (200 pages of 25, 50 of 100)', async () => {
  const saved = mondayApi.query;
  for (const [opts, want] of [[undefined, 201], [{ pageSize: 100 }, 51]]) {
    let n = 0;
    mondayApi.query = async () => { n++; return { boards: [{ items_page: { cursor: 'more', items: [] } }] }; };
    try { await assert.rejects(() => NA.io.readCases(opts), /the Cases board listing did not end/); } finally { mondayApi.query = saved; }
    assert.equal(n, want);
  }
});

/* ── through the real Monday caller: a GraphQL error with partial data ─── */

test('real caller: an answer with an errors list AND partial data throws (retry fix on or off) — the batch is asked again one by one', async () => {
  const axios = require('axios');
  const refs = ['R1', 'R2', 'R3'];
  for (const fix of ['', 'on']) {
    const posts = [];
    const saved = { post: axios.post, st: global.setTimeout, fix: process.env.MONDAY_RETRY_FIX, warn: console.warn };
    axios.post = async (url, body) => {
      posts.push(body);
      if (/a0:/.test(body.query)) return { status: 200, data: { data: { a0: { items: [{ id: '1' }] }, a1: null, a2: { items: [] } }, errors: [{ message: 'Column not found' }] } };
      return { status: 200, data: { data: { items_page_by_column_values: { items: body.variables.v === 'R2' ? [{ id: '2' }] : [] } } } };
    };
    global.setTimeout = (fn, ms, ...a) => saved.st(fn, 0, ...a);
    console.warn = () => {};
    process.env.MONDAY_RETRY_FIX = fix;
    try {
      const res = await NA.lookupBatched(refs, 4, (chunk) => NA.io.hasChecklistMany(chunk), (ref) => NA.io.hasChecklist(ref));
      assert.deepEqual(res, [{ ok: true, value: false }, { ok: true, value: true }, { ok: true, value: false }], `fix=${fix || 'off'}`);
      const singles = posts.filter((b) => !/a0:/.test(b.query));
      assert.deepEqual(singles.map((b) => b.variables.v), refs, `fix=${fix || 'off'}`);
      assert.equal(posts.length - singles.length, fix ? 1 : 4, 'the batch: once with the fix, 4 times without (today\'s retries)');
    } finally {
      axios.post = saved.post; global.setTimeout = saved.st; process.env.MONDAY_RETRY_FIX = saved.fix; console.warn = saved.warn;
    }
  }
});

/* ── the batched Lead Board read ────────────────────────────────────────── */

test('findAllByColumnValueMany: the same leads, parsed the same way, as findAllByColumnValue one by one', async () => {
  const { leadFor, seeded } = require('./helpers/needsAttentionHarness');
  const rnd = seeded(3);
  const rows = new Map([['11', [leadFor('1', '11', rnd), leadFor('2', '11', rnd)]], ['12', []], ['13', [leadFor('3', '13', rnd)]]]);
  const saved = mondayApi.query;
  const calls = [];
  mondayApi.query = async (q, v) => {
    calls.push({ q, v });
    const subs = parseSubs(q, v);
    if (!subs[0].alias) return { items_page_by_column_values: { items: rows.get(subs[0].value) || [] } };
    const out = {};
    for (const s of subs) if (s.value !== '13') out[s.alias] = { items: rows.get(s.value) || [] };   // '13' left out of the answer
    return out;
  };
  try {
    const many = await leadService.findAllByColumnValueMany('clientMasterItemId', ['11', '12', '13', '']);
    assert.deepEqual([...many.keys()], ['', '11', '12'], 'a blank value answers [] unasked; a value missing from the answer is left out');
    assert.deepEqual(many.get(''), []);
    for (const id of ['11', '12']) assert.deepEqual(many.get(id), await leadService.findAllByColumnValue('clientMasterItemId', id), id);
    assert.equal(calls.filter((c) => /a0:/.test(c.q)).length, 1, 'one request for the three values');
    mondayApi.query = async () => { throw new Error('Monday 500'); };
    await assert.rejects(() => leadService.findAllByColumnValueMany('clientMasterItemId', ['11']), /Monday 500/);
  } finally { mondayApi.query = saved; }
});

test('lookupBatched: keys keep their order; 25 to a request; at most `parallel` requests at a time', async () => {
  const keys = Array.from({ length: 130 }, (_, i) => `k${i}`);
  let open = 0, most = 0;
  const sizes = [];
  const res = await NA.lookupBatched(keys, 4, async (chunk) => {
    open++; most = Math.max(most, open); sizes.push(chunk.length);
    await new Promise((r) => setImmediate(r));
    open--;
    return new Map(chunk.filter((k) => k !== 'k77').map((k) => [k, k.toUpperCase()]));
  }, async (k) => { if (k === 'k77') throw new Error('no'); return 'single'; });
  assert.deepEqual(sizes, [25, 25, 25, 25, 25, 5]);
  assert.equal(most, 4);
  assert.deepEqual(res.map((r) => (r.ok ? r.value : 'ERR')), keys.map((k) => (k === 'k77' ? 'ERR' : k.toUpperCase())));
  assert.deepEqual(await NA.lookupBatched([], 4, async () => { throw new Error('never'); }, async () => { throw new Error('never'); }), []);
});

test('lookupBatched: a failed batch writes one log line naming the kind; no failure writes nothing', async () => {
  const keys = Array.from({ length: 60 }, (_, i) => `k${i}`);
  const saved = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    const res = await NA.lookupBatched(keys, 4, async (chunk) => {
      if (chunk[0] === 'k0' || chunk[0] === 'k50') throw new Error('Monday 500');
      return new Map(chunk.map((k) => [k, 'batch']));
    }, async () => 'single', 'checklist check');
    assert.deepEqual(res.map((r) => r.value), keys.map((k, i) => (i < 25 || i >= 50 ? 'single' : 'batch')));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /checklist check: 2 of 3 batch request\(s\) failed.*Monday 500/);
    lines.length = 0;
    await NA.lookupBatched(keys, 4, async (chunk) => new Map(chunk.map((k) => [k, 1])), async () => 0, 'balance');
    assert.equal(lines.length, 0);
  } finally { console.warn = saved; }
});

test('NOW in the fixture is fixed (the golden depends on it)', () => {
  assert.equal(new Date(NOW).toISOString(), '2026-12-10T15:00:00.000Z');
});
