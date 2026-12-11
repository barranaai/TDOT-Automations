'use strict';

// Switch MONDAY_TRIM_STATUS_SYNC (ops-admin plan v2, step 2, 2026-12-11): the 15-minute
// retainer status sync reads the same leads and case rows in fewer Monday calls.
//   off (unset / anything but "on") — the very same queries, variables, writes and logs as before.
//   on  — the Lead Board 500 rows a page with only the sweep's 6 lead columns, the case rows
//         100 ids a call (a failed call is re-read as today's two 50-id calls). Same result.
// Everything runs against a fake Monday that answers both query shapes from ONE board.

const test   = require('node:test');
const assert = require('node:assert/strict');

const mondayApi   = require('../src/services/mondayApi');
const leadService = require('../src/services/leadService');
const R           = require('../src/services/retainerStatusReconciler');
const { leadBoardId, clientMasterBoardId } = require('../config/monday');
const COLS = require('../src/data/newLeadsBoard.json').columns;

// Today's two read queries, copied from fa786b2 (LIVE) — off must send these byte for byte.
const TODAY_LIST_GQL = 'query($boardId: ID!, $cursor: String) {\n         boards(ids: [$boardId]) {\n           items_page(limit: 100, cursor: $cursor) {\n             cursor\n             items { id name created_at column_values { id text value } }\n           }\n         }\n       }';
const TODAY_CASES_GQL = 'query($ids:[ID!], $lim:Int!){ items(ids:$ids, limit:$lim){ id state board{id} column_values(ids:["color_mm0x9fnn","text_mm142s49","date_mm0xgk76","color_mm0x8faa","color_mm0xs7kp"]){ id text } } }';

const CM = { paymentStatus: 'color_mm0x9fnn', paymentConfDate: 'date_mm0xgk76', caseRef: 'text_mm142s49', caseStage: 'color_mm0x8faa', applied: 'color_mm0xs7kp' };
const STATUS_TYPE_IDS = new Set([COLS.outcome, COLS.tier, COLS.conversionStatus, COLS.bookingStatus].filter(Boolean));

/* ── the fake board ─────────────────────────────────────────────────────── */

/** One Lead Board row with EVERY column (as Monday has them), the given fields set. */
function leadRow(id, fields = {}, name) {
  const column_values = Object.entries(COLS).map(([key, colId]) => {
    const v = fields[key];
    if (key === 'outcome' && v) return { id: colId, text: v, value: JSON.stringify({ index: 1, changed_at: '2026-12-01T10:00:00Z' }) };
    if (STATUS_TYPE_IDS.has(colId)) return { id: colId, text: v || 'Follow-Up', value: v ? '{"index":1}' : null };
    return { id: colId, text: v == null ? '' : String(v), value: v == null ? null : JSON.stringify(String(v)) };
  });
  return { id: String(id), name: name || `Lead ${id}`, created_at: '2026-01-01T00:00:00Z', column_values };
}

function caseRow(id, { status = '', ref = '', date = '', stage = '', applied = 'No', board = clientMasterBoardId, state = 'active' } = {}) {
  return { id: String(id), state, board: { id: String(board) }, cols: { [CM.paymentStatus]: status, [CM.caseRef]: ref, [CM.paymentConfDate]: date, [CM.caseStage]: stage, [CM.applied]: applied } };
}

/**
 * A realistic board: 1,234 leads (13 pages at 100, 3 at 500), 241 of them with retainer activity, every
 * verdict kind, rows on the page boundaries, a bad case id (free text) and a held-onboarding case.
 */
function buildBoard() {
  const leads = [];
  const cases = new Map();
  const N = 1234;
  const special = new Map();
  const put = (i, fields, name) => special.set(i, { fields, name });
  // Interesting rows sit on page boundaries for both page sizes.
  put(99,   { fullName: 'Upgrade Paid', retainerSigned: '2026-11-01', retainerPaid: '2026-11-02 10:30', clientMasterItemId: '7000001' });
  cases.set('7000001', caseRow('7000001', { status: '', ref: '2026-EE-001' }));
  put(100,  { fullName: 'Signed Only', retainerSigned: '2026-11-03', clientMasterItemId: '7000002' });
  cases.set('7000002', caseRow('7000002', { status: 'Alreaday Sent', ref: '2026-EE-002' }));
  put(499,  { fullName: 'Paid On Board', retainerSigned: '2026-11-04', clientMasterItemId: '7000003' });
  cases.set('7000003', caseRow('7000003', { status: 'Paid', ref: '2026-EE-003', date: '2026-11-05' }));
  put(500,  { fullName: 'Staff Not Paid', retainerSigned: '2026-11-04', retainerPaid: '2026-11-06', clientMasterItemId: '7000004' });
  cases.set('7000004', caseRow('7000004', { status: 'Not Paid', ref: '2026-EE-004' }));
  put(501,  { fullName: 'Dangling', retainerSigned: '2026-11-04', clientMasterItemId: '7999999' });            // deleted case
  put(999,  { fullName: 'No Case', retainerSigned: '2026-11-07' });                                                  // broken handoff
  put(1000, { fullName: 'Deleted On Purpose', retainerSigned: '2026-10-20', caseDeleted: '2026-11-05 · 2026-EE-9 · Gauri' });
  put(601, { fullName: 'Other Board', retainerSigned: '2026-11-04', clientMasterItemId: '7000005' });
  cases.set('7000005', caseRow('7000005', { status: 'Paid', board: '123' }));
  put(602, { fullName: 'Archived', retainerSigned: '2026-11-04', clientMasterItemId: '7000006' });
  cases.set('7000006', caseRow('7000006', { status: 'Paid', state: 'archived' }));
  // Countersign pending through Documenso: derive says leave it — and a held-onboarding check on the gate.
  put(603, { fullName: 'Countersign Pending', retainerSigned: '2026-11-08', retainerPaid: '2026-11-08', clientMasterItemId: '7000007',
    retainerCountersign: JSON.stringify({ clientSignedVia: 'documenso', envelopeId: 'env1' }) });
  cases.set('7000007', caseRow('7000007', { status: '', ref: '2026-EE-007' }));
  // Held onboarding: staff set Paid by hand, executed agreement, DCS, checklist not applied.
  put(604, { fullName: 'Held Onboarding', retainerSigned: '2026-11-08', retainerPaid: '2026-11-09', clientMasterItemId: '7000008',
    retainerCountersign: JSON.stringify({ clientSignedVia: 'documenso', envelopeId: 'env2', signedAt: '2026-11-09T12:00:00Z' }) });
  cases.set('7000008', caseRow('7000008', { status: 'Paid', ref: '2026-EE-008', stage: 'Document Collection Started', applied: 'No' }));
  // Two leads claim the same case; whitespace-only fields; the name fallback; a Webinar mark; an "Unnamed Lead".
  put(605, { fullName: 'Second Claimant', retainerSigned: '2026-11-03', clientMasterItemId: ' 7000002 ' });
  put(606, { fullName: '', retainerSigned: '   ', retainerPaid: ' ', clientMasterItemId: '  ' }, 'Name From Item');
  put(607, { fullName: '', retainerSigned: '2026-11-10', clientMasterItemId: '7000009', outcome: 'Webinar' }, 'Unnamed Lead');
  cases.set('7000009', caseRow('7000009', { status: '', ref: '2026-EE-009' }));
  put(1233, { fullName: 'Last Row', caseDeleted: '2026-11-11 · 2026-EE-10 · Gauri' });
  // A malformed case id (the column is free text) — Monday rejects the whole items(ids:) query holding it,
  // so every case in that chunk (the second one here) reads as unreadable this cycle — today's behaviour.
  put(403, { fullName: 'Bad Id', retainerSigned: '2026-11-04', clientMasterItemId: 'abc' });
  // 225 in-sync retained clients — enough candidates for several case chunks.
  let cm = 8000000;
  for (let i = 0; i < N; i++) {
    if (special.has(i)) { const { fields, name } = special.get(i); leads.push(leadRow(500000 + i, fields, name)); continue; }
    if (i % 5 === 2 && cm < 8000225) {
      const id = String(cm++);
      cases.set(id, caseRow(id, { status: 'Paid', ref: `2026-PS-${id}`, date: '2026-10-01', stage: 'Case Submitted', applied: 'Yes' }));
      leads.push(leadRow(500000 + i, { fullName: `Client ${i}`, retainerSigned: '2026-10-01', retainerPaid: '2026-10-01', clientMasterItemId: id, email: `c${i}@example.com`, phone: '555' }));
    } else {
      leads.push(leadRow(500000 + i, { fullName: `Prospect ${i}`, email: `p${i}@example.com` }));
    }
  }
  return { leads, cases };
}

/**
 * Monday as the sweep sees it. Records every call. `failListingRow`: the listing page holding that row
 * throws (as mondayApi does after its retries). Case reads honour limit (max 100) and answer in id order
 * (Monday does not keep the order asked).
 */
function fakeMonday(board, { failListingRow = -1 } = {}) {
  const calls = [];
  const mutations = [];
  const handler = async (q, v = {}) => {
    calls.push({ q, v: JSON.parse(JSON.stringify(v)) });
    if (/items_page\(limit: (\d+), cursor: \$cursor\)/.test(q)) {
      assert.equal(v.boardId, String(leadBoardId));
      const limit = Number(/items_page\(limit: (\d+)/.exec(q)[1]);
      assert.ok(limit <= 500, 'items_page takes at most 500');
      const only = /column_values\(ids: \[([^\]]*)\]\)/.exec(q);
      const keep = only ? new Set(JSON.parse(`[${only[1]}]`)) : null;
      const from = v.cursor ? Number(String(v.cursor).slice(2)) : 0;
      if (failListingRow >= from && failListingRow < from + limit) throw new Error('Internal server error');
      const items = board.leads.slice(from, from + limit).map((it) => ({ id: it.id, name: it.name, created_at: it.created_at,
        column_values: keep ? it.column_values.filter((c) => keep.has(c.id)) : it.column_values }));
      return { boards: [{ items_page: { cursor: from + limit < board.leads.length ? `c:${from + limit}` : null, items } }] };
    }
    if (/items\(ids: \[\$itemId\]\)/.test(q)) {                    // leadService.getLead — full row
      return { items: board.leads.filter((l) => l.id === String(v.itemId)) };
    }
    if (/items\(ids:\$ids/.test(q)) {                               // case reads (bulk, or one)
      const ids = v.ids.map(String);
      if (ids.length > 100) throw new Error('items(ids:) takes at most 100 ids');
      const bad = ids.find((id) => !/^\d+$/.test(id));
      if (bad) throw new Error(`Argument 'ids' on Field 'items' has an invalid value (${bad}).`);
      const lim = /limit:\$lim/.test(q) ? v.lim : 25;
      const items = [...ids].sort((a, b) => Number(b) - Number(a)).map((id) => board.cases.get(id)).filter(Boolean).slice(0, lim)
        .map((c) => ({ id: c.id, state: c.state, board: c.board, column_values: Object.entries(c.cols).filter(([k]) => q.includes(`"${k}"`)).map(([id, text]) => ({ id, text })) }));
      return { items };
    }
    if (/change_multiple_column_values/.test(q)) {
      mutations.push({ kind: 'cm-write', itemId: v.itemId, cols: v.cols });
      const c = board.cases.get(String(v.itemId));
      if (c) { const cols = JSON.parse(v.cols); if (cols[CM.paymentStatus]) c.cols[CM.paymentStatus] = cols[CM.paymentStatus].label; }
      return { change_multiple_column_values: { id: v.itemId } };
    }
    if (/create_update/.test(q)) { mutations.push({ kind: 'note', itemId: v.i, body: v.b }); return { create_update: { id: '1' } }; }
    throw new Error(`unexpected query: ${q.slice(0, 80)}`);
  };
  return { handler, calls, mutations };
}

const isListing = (c) => /items_page/.test(c.q);
const isCaseBulk = (c) => /items\(ids:\$ids, limit:\$lim\)/.test(c.q);

/** One whole sweep against a fresh copy of the board, with the switch as given. Everything it did. */
async function runSweep(mode, { board = buildBoard(), failListingRow = -1, opts = {} } = {}) {
  const fake = fakeMonday(board, { failListingRow });
  const io = [];
  const logs = [];
  const saved = { query: mondayApi.query, env: process.env.MONDAY_TRIM_STATUS_SYNC, io: { ...R.io }, log: console.log, warn: console.warn, error: console.error };
  mondayApi.query = fake.handler;
  if (mode == null) delete process.env.MONDAY_TRIM_STATUS_SYNC; else process.env.MONDAY_TRIM_STATUS_SYNC = mode;
  R.io.updateLead = async (id, fields) => { io.push(['updateLead', String(id), fields]); };
  R.io.maybeMarkRetained = async (id) => { io.push(['maybeMarkRetained', String(id)]); };
  R.io.moveCaseToActiveGroup = async (id) => { io.push(['moveCaseToActiveGroup', String(id)]); };
  R.io.sweepHeldOnboarding = async ({ leads, cases, dryRun }) => {
    const cand = require('../src/services/onboardingResumeService').sweepCandidates(leads, cases);
    io.push(['sweepHeldOnboarding', cand, dryRun]);
    return { resumed: [], wouldResume: cand.map((c) => c.itemId), reported: [], waiting: [] };
  };
  const capture = (lvl) => (...a) => logs.push([lvl, a.map(String).join(' ')]);
  console.log = capture('log'); console.warn = capture('warn'); console.error = capture('error');
  let result;
  try { result = await R.sweepRetainerStatus(opts); }
  finally {
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
    mondayApi.query = saved.query;
    Object.assign(R.io, saved.io);
    if (saved.env === undefined) delete process.env.MONDAY_TRIM_STATUS_SYNC; else process.env.MONDAY_TRIM_STATUS_SYNC = saved.env;
  }
  return { result, calls: fake.calls, mutations: fake.mutations, io, logs };
}

/** Everything but the two reads the switch changes: per-lead reads, writes, notes, io, logs, result. */
function effects(run) {
  return { result: run.result, mutations: run.mutations, io: run.io, logs: run.logs,
    otherCalls: run.calls.filter((c) => !isListing(c) && !isCaseBulk(c)) };
}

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

test('the sweep reads no lead field outside SWEEP_LEAD_KEYS (+ id, name)', async () => {
  // Every property the sweep and its pure helpers read from a bulk lead is recorded; a field read but
  // not listed would be missing with the switch on. (A {...lead} copy — sweepCandidates — is not a read
  // by itself; the gate it feeds is checked directly below.)
  const allowed = new Set(['id', 'name', ...R.SWEEP_LEAD_KEYS]);
  const seen = new Set();
  const wrap = (lead) => {
    let copying = new Set();
    return new Proxy(lead, {
      getOwnPropertyDescriptor(t, k) { copying.add(k); return Reflect.getOwnPropertyDescriptor(t, k); },
      get(t, k, r) {
        if (typeof k === 'string') { if (copying.has(k)) copying.delete(k); else seen.add(k); }
        return Reflect.get(t, k, r);
      },
    });
  };
  const board = buildBoard();
  const saved = { list: leadService.listAllLeads, env: process.env.MONDAY_TRIM_STATUS_SYNC };
  process.env.MONDAY_TRIM_STATUS_SYNC = 'off';
  const real = saved.list;
  leadService.listAllLeads = async (o) => (await real(o)).map(wrap);
  try {
    const run = await runSweep('off', { board });
    assert.ok(run.result.repaired.length && run.result.attention.length && run.result.onboarding.wouldResume.length);
  } finally { leadService.listAllLeads = saved.list; process.env.MONDAY_TRIM_STATUS_SYNC = saved.env; }
  const extra = [...seen].filter((k) => !allowed.has(k));
  assert.deepEqual(extra, [], `lead fields read but not in SWEEP_LEAD_KEYS: ${extra.join(', ')}`);
  // the gate and the derivation, read directly
  const gateSeen = new Set();
  const probe = (o) => new Proxy(o, { get(t, k, r) { if (typeof k === 'string') gateSeen.add(k); return Reflect.get(t, k, r); } });
  const gate = require('../src/services/caseGateService');
  for (const l of [{ retainerSigned: '2026-01-01', retainerPaid: '2026-01-02', retainerCountersign: '{"clientSignedVia":"documenso"}' }, {}]) {
    gate.signatureGateForLead(probe(l)); R.deriveCmPaymentStatus(probe(l)); R.classifyDrift(probe({ ...l, clientMasterItemId: '1' }), 'Paid');
  }
  assert.deepEqual([...gateSeen].filter((k) => !allowed.has(k)), []);
});
