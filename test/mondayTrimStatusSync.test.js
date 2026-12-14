'use strict';

// Switch MONDAY_TRIM_STATUS_SYNC (ops-admin plan v2, step 2, 2026-12-11): the 15-minute
// retainer status sync reads the same leads and case rows in fewer Monday calls.
//   off (unset / anything but "on") — the very same queries, variables, writes and logs as before.
//   on  — the Lead Board 500 rows a page with only the sweep's 6 lead columns, the case rows
//         100 ids a call (a failed call is re-read as today's two 50-id calls). Same result.
// Everything runs against a fake Monday that answers both query shapes from ONE board.

const test   = require('node:test');
const assert = require('node:assert/strict');

const H = require('./helpers/statusSyncHarness')();
const { mondayApi, leadService, R, COLS, leadBoardId, caseRow, buildBoard, fakeMonday, runSweep, effects, isListing, isCaseBulk } = H;

// Today's two read queries, copied from fa786b2 (LIVE) — off must send these byte for byte.
const TODAY_LIST_GQL = 'query($boardId: ID!, $cursor: String) {\n         boards(ids: [$boardId]) {\n           items_page(limit: 100, cursor: $cursor) {\n             cursor\n             items { id name created_at column_values { id text value } }\n           }\n         }\n       }';
const TODAY_CASES_GQL = 'query($ids:[ID!], $lim:Int!){ items(ids:$ids, limit:$lim){ id state board{id} column_values(ids:["color_mm0x9fnn","text_mm142s49","date_mm0xgk76","color_mm0x8faa","color_mm0xs7kp"]){ id text } } }';

// The fake board, the fake Monday and the whole-sweep runner live in test/helpers/statusSyncHarness.js.

/* ── the switch ─────────────────────────────────────────────────────────── */

test('the switch reads "on" only (any case, spaces); unset, off and anything else are off', () => {
  const saved = process.env.MONDAY_TRIM_STATUS_SYNC;
  try {
    for (const v of ['on', 'ON', ' On ']) { process.env.MONDAY_TRIM_STATUS_SYNC = v; assert.equal(R.trimOn(), true, v); }
    for (const v of ['', 'off', 'yes', 'true', '1', 'count']) { process.env.MONDAY_TRIM_STATUS_SYNC = v; assert.equal(R.trimOn(), false, v); }
    delete process.env.MONDAY_TRIM_STATUS_SYNC; assert.equal(R.trimOn(), false);
  } finally { if (saved === undefined) delete process.env.MONDAY_TRIM_STATUS_SYNC; else process.env.MONDAY_TRIM_STATUS_SYNC = saved; }
});

test('the suite runs with the switch forced off', () => {
  assert.equal(process.env.MONDAY_TRIM_STATUS_SYNC, '');
});

/* ── off = today, byte for byte ─────────────────────────────────────────── */

test('off: listAllLeads() with no options sends today\'s query, 100 a page, every column', async () => {
  const fake = fakeMonday(buildBoard());
  const saved = mondayApi.query; mondayApi.query = fake.handler;
  try { await leadService.listAllLeads(); } finally { mondayApi.query = saved; }
  assert.equal(fake.calls.length, 13);
  fake.calls.forEach((c, k) => {
    assert.equal(c.q, TODAY_LIST_GQL);
    assert.deepEqual(c.v, { boardId: String(leadBoardId), cursor: k === 0 ? null : `c:${k * 100}` });
  });
});

for (const mode of [undefined, '', 'off', 'yes']) {
  test(`off (${JSON.stringify(mode)}): the sweep sends today's listing and 50-id case reads, nothing else changed`, async () => {
    const run = await runSweep(mode);
    const listing = run.calls.filter(isListing);
    const caseReads = run.calls.filter(isCaseBulk);
    assert.equal(listing.length, 13, 'ceil(1234 / 100)');
    for (const c of listing) assert.equal(c.q, TODAY_LIST_GQL);
    for (const c of caseReads) { assert.equal(c.q, TODAY_CASES_GQL); assert.equal(c.v.lim, c.v.ids.length); assert.ok(c.v.ids.length <= 50); }
    // 236 distinct case ids (one bad) → 5 chunks of 50, in first-seen order
    assert.deepEqual(caseReads.map((c) => c.v.ids.length), [50, 50, 50, 50, 36]);
    // the listing comes first, then the case reads, then per-lead work — today's order
    const firstCase = run.calls.findIndex(isCaseBulk);
    assert.ok(run.calls.slice(0, firstCase).every(isListing));
    assert.ok(run.logs.some(([, l]) => /^\[StatusSync\] Case batch \d failed \(Argument 'ids'.*abc/.test(l)), 'the bad chunk is skipped with today\'s line');
  });
}

/* ── on = the same result in fewer calls ────────────────────────────────── */

test('on: the same repairs, notes, case writes, held-onboarding cases, result and logs as off — in 8 calls instead of 18', async () => {
  const off = await runSweep('off');
  const on  = await runSweep('on');
  assert.deepEqual(effects(on), effects(off));
  // the scenario really covers every verdict kind
  const r = off.result;
  assert.equal(r.checked, 239);
  assert.deepEqual(r.repaired.map((e) => [e.name, e.action, e.to || '']).sort(), [
    ['', 'upgrade-cm', 'Signed (Unpaid)'],   // the "Unnamed Lead" row: no name, as today
    ['Paid On Board', 'backstamp-lead', ''], ['Second Claimant', 'upgrade-cm', 'Signed (Unpaid)'],
    ['Signed Only', 'upgrade-cm', 'Signed (Unpaid)'], ['Upgrade Paid', 'upgrade-cm', 'Paid'],
  ].sort());
  assert.deepEqual(r.attention.filter((e) => !/^Client /.test(e.name)).map((e) => [e.name, e.action]).sort(), [
    ['Archived', 'dangling'], ['Bad Id', 'dangling'], ['Dangling', 'dangling'], ['No Case', 'no-case'],
    ['Other Board', 'dangling'], ['Staff Not Paid', 'conflict'],
  ].sort());
  assert.equal(r.attention.filter((e) => /^Client /.test(e.name) && e.action === 'dangling').length, 49, 'the bad id\'s chunk-mates are skipped this cycle');
  assert.deepEqual(r.onboarding.wouldResume, ['7000003', '7000008'], 'the held-onboarding cases are found from the same rows');
  assert.ok(off.mutations.some((m) => m.kind === 'note' && /Retainer payment recorded from the case board/.test(m.body)));
  assert.ok(off.io.some(([k, id, f]) => k === 'updateLead' && f && f.retainerPaid === '2026-11-05'));
  // the counted calls: listing 13 → 3, case reads 5 → 5 (the 100-call holding the bad id fails and is re-read as two 50s)
  assert.equal(off.calls.filter(isListing).length, 13);
  assert.equal(on.calls.filter(isListing).length, 3);
  assert.deepEqual(on.calls.filter(isCaseBulk).map((c) => c.v.ids.length), [100, 50, 50, 100, 36]);
  assert.equal(off.calls.filter((c) => isListing(c) || isCaseBulk(c)).length, 18);
  assert.equal(on.calls.filter((c) => isListing(c) || isCaseBulk(c)).length, 8);
});

test('on, without a bad id: listing 13 → 3 and case reads 5 → 3 — 18 calls become 6', async () => {
  const board = buildBoard();
  const bad = board.leads.find((l) => l.column_values.some((c) => c.id === COLS.clientMasterItemId && c.text === 'abc'));
  bad.column_values.find((c) => c.id === COLS.clientMasterItemId).text = '';
  const clone = () => JSON.parse(JSON.stringify({ leads: board.leads, cases: [...board.cases] }));
  const mk = () => { const b = clone(); return { leads: b.leads, cases: new Map(b.cases) }; };
  const off = await runSweep('off', { board: mk() });
  const on  = await runSweep('on', { board: mk() });
  assert.deepEqual(effects(on), effects(off));
  assert.deepEqual(off.calls.filter(isCaseBulk).map((c) => c.v.ids.length), [50, 50, 50, 50, 35]);
  assert.deepEqual(on.calls.filter(isCaseBulk).map((c) => c.v.ids.length), [100, 100, 35]);
  for (const c of on.calls.filter(isCaseBulk)) { assert.equal(c.q, TODAY_CASES_GQL); assert.equal(c.v.lim, c.v.ids.length); }
  assert.equal(off.calls.filter((c) => isListing(c) || isCaseBulk(c)).length, 18);
  assert.equal(on.calls.filter((c) => isListing(c) || isCaseBulk(c)).length, 6);
});

test('on: audit mode (dry run) gives the same report as off', async () => {
  const off = await runSweep('off', { opts: { dryRun: true } });
  const on  = await runSweep('on', { opts: { dryRun: true } });
  assert.deepEqual(effects(on), effects(off));
  assert.equal(off.mutations.length, 0);
  assert.ok(off.result.wouldRepair.length >= 3);
});

test('on: a listing page that fails fails the whole sweep exactly as off — no case read, no write', async () => {
  for (const row of [0, 99, 100, 700, 1233]) {
    const off = await runSweep('off', { failListingRow: row });
    const on  = await runSweep('on', { failListingRow: row });
    assert.deepEqual(effects(on), effects(off), `row ${row}`);
    assert.equal(off.result.error, 'Internal server error');
    assert.equal(on.calls.filter(isCaseBulk).length, 0);
    assert.equal(on.mutations.length + on.io.length, 0);
  }
});

test('on: an empty board — the same empty result, one listing call each', async () => {
  const off = await runSweep('off', { board: { leads: [], cases: new Map() } });
  const on  = await runSweep('on', { board: { leads: [], cases: new Map() } });
  assert.deepEqual(effects(on), effects(off));
  assert.equal(on.result.checked, 0);
  assert.equal(off.calls.length, 1); assert.equal(on.calls.length, 1);
});

test('on: boards of every size around the page edges list the same leads', async () => {
  for (const n of [1, 99, 100, 101, 499, 500, 501, 1000, 1001]) {
    const board = buildBoard(); board.leads = board.leads.slice(0, n);
    const mk = () => ({ leads: JSON.parse(JSON.stringify(board.leads)), cases: new Map(JSON.parse(JSON.stringify([...board.cases]))) });
    const off = await runSweep('off', { board: mk() });
    const on  = await runSweep('on', { board: mk() });
    assert.deepEqual(effects(on), effects(off), `n=${n}`);
    assert.equal(off.calls.filter(isListing).length, Math.max(1, Math.ceil(n / 100)), `n=${n}`);
    assert.equal(on.calls.filter(isListing).length, Math.max(1, Math.ceil(n / 500)), `n=${n}`);
  }
});

test('on: two sweeps at once — the second bows out, as off', async () => {
  const saved = { list: leadService.listAllLeads, env: process.env.MONDAY_TRIM_STATUS_SYNC };
  process.env.MONDAY_TRIM_STATUS_SYNC = 'on';
  let concurrent = 0, overlap = false; const args = [];
  leadService.listAllLeads = async (o) => { args.push(o); concurrent++; if (concurrent > 1) overlap = true; await new Promise((r) => setTimeout(r, 20)); concurrent--; return []; };
  try {
    const [a, b] = await Promise.all([R.sweepRetainerStatus({ dryRun: true }), R.sweepRetainerStatus({ dryRun: true })]);
    assert.ok(a.skipped || b.skipped);
    assert.equal(overlap, false);
    assert.deepEqual(args, [{ keys: R.SWEEP_LEAD_KEYS, pageSize: 500 }], 'on: still through leadService.listAllLeads (the stubs see it)');
  } finally { leadService.listAllLeads = saved.list; process.env.MONDAY_TRIM_STATUS_SYNC = saved.env; }
});

/* ── the parts, on their own ────────────────────────────────────────────── */

test('listAllLeads({ keys, pageSize: 500 }): every asked field, id, name and fullName read exactly as in the full read', async () => {
  const board = buildBoard();
  const saved = mondayApi.query;
  try {
    mondayApi.query = fakeMonday(board).handler;
    const full = await leadService.listAllLeads();
    const fake = fakeMonday(board);
    mondayApi.query = fake.handler;
    const trimmed = await leadService.listAllLeads({ keys: R.SWEEP_LEAD_KEYS, pageSize: 500 });
    assert.equal(trimmed.length, full.length);
    const pick = (l) => Object.fromEntries(['id', 'name', 'createdAt', ...R.SWEEP_LEAD_KEYS].map((k) => [k, l[k]]));
    assert.deepEqual(trimmed.map(pick), full.map(pick));
    assert.equal(fake.calls.length, 3);
    assert.match(fake.calls[0].q, /items_page\(limit: 500, cursor: \$cursor\)/);
    assert.match(fake.calls[0].q, /column_values\(ids: \["text_mm44r6k2", "date_mm442m5f", "date_mm44xpeh", "text_mm44k4ha", "text_mm8t4mcd", "text_mm5say4s"\]\) \{ id text value \}/);
    assert.equal(trimmed.find((l) => l.name === 'Name From Item').fullName, 'Name From Item', 'the name fallback still applies');
  } finally { mondayApi.query = saved; }
});

test('listAllLeads refuses an unknown field rather than read a lead without it', async () => {
  await assert.rejects(() => leadService.listAllLeads({ keys: ['retainerPaid', 'noSuchField'] }), /unknown lead field\(s\) noSuchField/);
});

test('readCasesBulk pair: 101-250 ids read as 100/100/50, every id answered; off reads 50s', async () => {
  const board = { leads: [], cases: new Map() };
  const ids = [];
  for (let i = 0; i < 250; i++) { const id = String(9000000 + i); ids.push(id); board.cases.set(id, caseRow(id, { status: 'Paid', ref: `R${i}` })); }
  const saved = mondayApi.query;
  try {
    for (const [n, offSizes, onSizes] of [[101, [50, 50, 1], [100, 1]], [150, [50, 50, 50], [100, 50]], [200, [50, 50, 50, 50], [100, 100]], [250, [50, 50, 50, 50, 50], [100, 100, 50]]]) {
      const fOff = fakeMonday(board); mondayApi.query = fOff.handler;
      const off = await R.readCasesBulk(ids.slice(0, n));
      const fOn = fakeMonday(board); mondayApi.query = fOn.handler;
      const on = await R.readCasesBulk(ids.slice(0, n), { pair: true });
      assert.deepEqual(fOff.calls.map((c) => c.v.lim), offSizes, `off n=${n}`);
      assert.deepEqual(fOn.calls.map((c) => c.v.lim), onSizes, `on n=${n}`);
      for (const c of fOn.calls) { assert.equal(c.q, TODAY_CASES_GQL); assert.equal(c.v.lim, c.v.ids.length); }
      assert.equal(on.size, n);
      assert.deepEqual(new Map([...on].sort()), new Map([...off].sort()));
    }
  } finally { mondayApi.query = saved; }
});

test('readCasesBulk pair: a bad id costs only its own 50 — same rows, same "Case batch k" line as off', async () => {
  const board = { leads: [], cases: new Map() };
  const ids = [];
  for (let i = 0; i < 250; i++) { const id = String(9000000 + i); ids.push(id); board.cases.set(id, caseRow(id, { status: 'Paid' })); }
  for (const badAt of [0, 49, 50, 120, 249]) {
    const list = [...ids]; list[badAt] = 'not-an-id';
    const saved = { q: mondayApi.query, warn: console.warn };
    const run = async (opts) => {
      const f = fakeMonday(board); const warns = [];
      mondayApi.query = f.handler; console.warn = (m) => warns.push(String(m));
      try { return { map: await R.readCasesBulk(list, opts), warns, sizes: f.calls.map((c) => c.v.ids.length) }; }
      finally { mondayApi.query = saved.q; console.warn = saved.warn; }
    };
    const off = await run(undefined);
    const on = await run({ pair: true });
    assert.deepEqual(on.warns, off.warns, `bad at ${badAt}`);
    assert.equal(off.warns.length, 1);
    assert.match(off.warns[0], new RegExp(`Case batch ${Math.floor(badAt / 50) + 1} failed`));
    assert.deepEqual(new Map([...on.map].sort()), new Map([...off.map].sort()));
    assert.equal(on.map.size, 200);
  }
});

test('the sweep touches no lead field outside SWEEP_LEAD_KEYS: leads from the trimmed read, every other key poisoned', async () => {
  // The leads are the ones the switch-on read gives (only the 6 columns), and any other string key THROWS —
  // read (lead.x), asked for ('x' in lead, Object.hasOwn) or copied ({ ...lead }) — anywhere in the sweep, in
  // applyVerdict and in the REAL held-onboarding step (sweepHeldOnboarding → sweepCandidates → the gate).
  // A throw inside a guarded step would be swallowed into an "error" entry, so every touch is also recorded.
  const allowed = new Set(['id', 'name', 'createdAt', ...R.SWEEP_LEAD_KEYS]);
  const touched = [];
  const poison = (lead) => {
    // The trimmed read also carries outcomeChangedAt — parseItem always sets it, '' here because the Outcome column
    // was not asked for (the full read gives its date). It is not a field the sweep may use, so it is left off the
    // object and poisoned like every other key: a read of it, or a copy holding it, throws.
    assert.deepEqual(Object.keys(lead).filter((k) => !allowed.has(k)), ['outcomeChangedAt']);
    lead = Object.fromEntries(Object.entries(lead).filter(([k]) => allowed.has(k)));
    const deny = (how, k) => {
      if (typeof k !== 'string' || allowed.has(k)) return;
      touched.push(`${how} ${k}`);
      throw new Error(`lead field outside SWEEP_LEAD_KEYS: ${how} ${k}`);
    };
    return new Proxy(lead, {
      get(t, k, r) { deny('get', k); return Reflect.get(t, k, r); },
      has(t, k) { deny('has', k); return Reflect.has(t, k); },
      getOwnPropertyDescriptor(t, k) { deny('getOwnPropertyDescriptor', k); return Reflect.getOwnPropertyDescriptor(t, k); },
    });
  };
  for (const opts of [{}, { dryRun: true }]) {
    for (const realOnboarding of [true, false]) {
      const plain = await runSweep('on', { opts, realOnboarding });
      const poisoned = await runSweep('on', { opts, realOnboarding, wrapLeads: poison });
      const tag = `${JSON.stringify(opts)} real onboarding: ${realOnboarding}`;
      assert.deepEqual(touched, [], tag);
      assert.ok(poisoned.result.repaired.length + poisoned.result.wouldRepair.length > 0, tag);
      assert.ok(poisoned.result.attention.length > 0, tag);
      assert.deepEqual(poisoned.result.attention.filter((e) => e.action === 'error'), [], tag);
      assert.equal(poisoned.result.onboarding.error, undefined, tag);
      assert.deepEqual(poisoned.result, plain.result, tag);
      if (realOnboarding) {
        const looked = poisoned.io.filter(([k]) => k === 'onboarding.readCase').map(([, id]) => id);
        assert.deepEqual(looked, ['7000003', '7000008'], `${tag}: the held-onboarding cases came through sweepCandidates`);
      }
    }
  }
  // A copy ({ ...lead }) carries only the listed fields, so a read of another field from the COPY reads nothing
  // instead of throwing. Such a read can only matter if its value changes what the sweep does — so the sweep is
  // also run with every other lead field present and filled with nonsense (two different sets): same effects.
  const others = [...Object.keys(COLS), 'outcomeChangedAt', 'webinar', 'webinarAt', 'clientId'].filter((k) => !allowed.has(k));
  for (const junk of ['x', '2026-01-01 · Yes · Paid · {"clientSignedVia":"documenso","signedAt":"2026-01-02T00:00:00Z"}']) {
    const noisy = (lead) => ({ ...Object.fromEntries(others.map((k) => [k, junk])), ...Object.fromEntries(Object.entries(lead).filter(([k]) => allowed.has(k))) });
    for (const opts of [{}, { dryRun: true }]) {
      for (const realOnboarding of [true, false]) {
        const plain = await runSweep('on', { opts, realOnboarding });
        const noise = await runSweep('on', { opts, realOnboarding, wrapLeads: noisy });
        assert.deepEqual(effects(noise), effects(plain), `${JSON.stringify(opts)} real onboarding: ${realOnboarding} junk: ${junk}`);
      }
    }
  }
  // The guard itself: a copy, an "in" and a plain read of another field are all caught.
  const p = poison({ id: '1', name: 'n', fullName: 'n', retainerPaid: '', outcomeChangedAt: '' });
  assert.throws(() => p.outcomeChangedAt, /get outcomeChangedAt/);
  assert.throws(() => p.email, /get email/);
  assert.throws(() => 'phone' in p, /has phone/);
  assert.throws(() => Object.hasOwn(p, 'phone'), /getOwnPropertyDescriptor phone/);
  assert.doesNotThrow(() => ({ ...p }));
  touched.length = 0;
});

/* ── off = fa786b2, byte for byte (golden) ──────────────────────────────── */

test('off: result, every call (query and variables), writes, notes, io and logs equal fa786b2\'s (golden fixture)', async () => {
  // test/fixtures/statusSyncOffGolden.json: this harness run against `git archive fa786b2` (LIVE before the trim).
  const gold = require('./fixtures/statusSyncOffGolden.json');
  assert.deepEqual(Object.keys(gold), Object.keys(H.GOLDEN_SCENARIOS));
  for (const mode of [undefined, '', 'off']) {
    for (const [name, o] of Object.entries(H.GOLDEN_SCENARIOS)) {
      assert.deepEqual(H.golden(await runSweep(mode, o)), gold[name], `${JSON.stringify(mode)} ${name}`);
    }
  }
  assert.equal(gold.plain.calls.length, 25);
  assert.equal(gold.plain.mutations.length, 5);
});

/* ── through the real Monday caller: HTTP requests, retries and all ────── */

/** mondayApi's own retry lines carry a random wait; the wait is not compared. */
const steadyLogs = (logs) => logs.map(([lvl, l]) => [lvl, l.replace(/ in \d+ms$/, ' in …ms')]);

test('real caller, a bad id among 250: the 100-id read is not re-sent — at most one HTTP request more than off, same logs and rows', async () => {
  const board = { leads: [], cases: new Map() };
  const ids = [];
  for (let i = 0; i < 250; i++) { const id = String(9000000 + i); ids.push(id); board.cases.set(id, caseRow(id, { status: 'Paid' })); }
  const axios = require('axios');
  for (const fix of ['', 'on']) {                 // MONDAY_RETRY_FIX off (today) and on
    for (const badAt of [0, 49, 50, 120, 249]) {
      const list = [...ids]; list[badAt] = 'not-an-id';
      const run = async (opts) => {
        const net = H.fakeHttp(fakeMonday(board)); const logs = [];
        const saved = { post: axios.post, warn: console.warn, st: global.setTimeout, fix: process.env.MONDAY_RETRY_FIX };
        axios.post = net.post; console.warn = (...a) => logs.push(['warn', a.map(String).join(' ')]);
        global.setTimeout = (fn, ms, ...a) => saved.st(fn, 0, ...a);
        process.env.MONDAY_RETRY_FIX = fix;
        try { return { map: await R.readCasesBulk(list, opts), logs, attempts: net.attempts.map((a) => a.n) }; }
        finally { axios.post = saved.post; console.warn = saved.warn; global.setTimeout = saved.st; process.env.MONDAY_RETRY_FIX = saved.fix; }
      };
      const off = await run(undefined);
      const on = await run({ pair: true });
      const tag = `fix=${fix || 'off'} bad at ${badAt}`;
      assert.deepEqual(new Map([...on.map].sort()), new Map([...off.map].sort()), tag);
      assert.equal(on.map.size, 200, tag);
      assert.deepEqual(steadyLogs(on.logs), steadyLogs(off.logs), tag);
      assert.ok(on.attempts.length <= off.attempts.length + 1, `${tag}: on ${on.attempts} vs off ${off.attempts}`);
      // the failed 100-id read went out exactly once
      assert.equal(on.attempts.filter((n) => n === 100).length, 2, tag);
      assert.equal(off.attempts.length, fix ? 5 : 8, `${tag}: today — 4 good reads + the bad one ${fix ? 'once' : '4 times'}`);
    }
  }
});

test('real caller, the whole sweep: fewer HTTP requests with the switch on — with and without a bad id — and the same effects', async () => {
  const axiosCounts = {};
  for (const withBad of [true, false]) {
    const mk = () => { const b = buildBoard(); if (!withBad) { const bad = b.leads.find((l) => l.column_values.some((c) => c.id === COLS.clientMasterItemId && c.text === 'abc')); bad.column_values.find((c) => c.id === COLS.clientMasterItemId).text = ''; } return b; };
    const off = await runSweep('off', { board: mk(), http: true });
    const on  = await runSweep('on', { board: mk(), http: true });
    const eff = (r) => ({ ...effects(r), logs: steadyLogs(r.logs) });
    assert.deepEqual(eff(on), eff(off), `bad id: ${withBad}`);
    const reads = (r) => r.attempts.filter((a) => /items_page|items\(ids:\$ids, limit:\$lim\)/.test(a.q)).length;
    axiosCounts[withBad] = [reads(off), reads(on), off.attempts.length, on.attempts.length];
    assert.ok(on.attempts.length < off.attempts.length, `bad id: ${withBad}`);
  }
  // listing 13 → 3; case reads: with the bad id 8 → 8 (100 once, 50, 50 ×4 as today, 100, 36); without 5 → 3
  assert.deepEqual(axiosCounts[true].slice(0, 2), [21, 11]);
  assert.deepEqual(axiosCounts[false].slice(0, 2), [18, 6]);
});

test('readCasesBulk: a 50-id read calls mondayApi.query exactly as before (two arguments); only the 100-id read says "no retries"', async () => {
  const board = { leads: [], cases: new Map() };
  const ids = [];
  for (let i = 0; i < 160; i++) { const id = String(9100000 + i); ids.push(id); board.cases.set(id, caseRow(id, { status: 'Paid' })); }
  const list = [...ids]; list[120] = 'bad';
  const saved = mondayApi.query;
  try {
    for (const [opts, want] of [[undefined, [[2, 50], [2, 50], [2, 50], [2, 10]]], [{ pair: true }, [[3, 100, 0], [3, 60, 0], [2, 50], [2, 10]]]]) {
      const f = fakeMonday(board); const seen = [];
      mondayApi.query = function (q, v) { seen.push(arguments.length === 3 ? [3, v.ids.length, arguments[2]] : [arguments.length, v.ids.length]); return f.handler(q, v); };
      await R.readCasesBulk(list, opts);
      assert.deepEqual(seen, want, JSON.stringify(opts));
    }
  } finally { mondayApi.query = saved; }
});
