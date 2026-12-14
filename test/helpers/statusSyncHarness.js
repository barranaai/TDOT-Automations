'use strict';
/**
 * The fake Monday board and the whole-sweep runner for the status-sync trim tests
 * (switch MONDAY_TRIM_STATUS_SYNC, test/mondayTrimStatusSync.test.js).
 *
 * `harness(root)` loads the app's modules from `root` (default: this checkout). The golden
 * fixture test/fixtures/statusSyncOffGolden.json was made by pointing this very harness at
 * a copy of fa786b2 (LIVE before the trim: `git archive fa786b2 src config`), running
 * GOLDEN_SCENARIOS with the switch off and saving golden(run) for each — so "off" is compared
 * with the code that is live today, not only with "on".
 */

const path   = require('path');
const assert = require('node:assert/strict');

function harness(root = path.join(__dirname, '..', '..')) {
  const req = (p) => require(path.join(root, p));
  const mondayApi   = req('src/services/mondayApi');
  const leadService = req('src/services/leadService');
  const R           = req('src/services/retainerStatusReconciler');
  const onboarding  = req('src/services/onboardingResumeService');
  const { leadBoardId, clientMasterBoardId } = req('config/monday');
  const COLS = req('src/data/newLeadsBoard.json').columns;

  const CM = { paymentStatus: 'color_mm0x9fnn', paymentConfDate: 'date_mm0xgk76', caseRef: 'text_mm142s49', caseStage: 'color_mm0x8faa', applied: 'color_mm0xs7kp' };
  const STATUS_TYPE_IDS = new Set([COLS.outcome, COLS.tier, COLS.conversionStatus, COLS.bookingStatus].filter(Boolean));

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

  /** Monday's own words when items(ids:) is given an id that is not a number (a GraphQL error, HTTP 200). */
  const BAD_ID = /^Argument 'ids' on Field 'items' has an invalid value/;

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

  /**
   * The same fake behind HTTP: an axios.post stand-in for the REAL mondayApi.query (its retries, its
   * "[MondayAPI] … retry" lines). A bad id answers as Monday does — HTTP 200 with a GraphQL `errors`
   * list; any other failure is an HTTP 500. `attempts` counts every HTTP request, as the call meter does.
   */
  function fakeHttp(fake) {
    const attempts = [];
    const post = async (url, body) => {
      attempts.push({ q: body.query, n: Array.isArray(body.variables && body.variables.ids) ? body.variables.ids.length : 0 });
      try {
        return { status: 200, data: { data: await fake.handler(body.query, body.variables) } };
      } catch (err) {
        if (BAD_ID.test(err.message)) return { status: 200, data: { errors: [{ message: err.message }] } };
        const e = new Error('Request failed with status code 500');
        e.response = { status: 500, data: {} };
        throw e;
      }
    };
    return { post, attempts };
  }

  const isListing = (c) => /items_page/.test(c.q);
  const isCaseBulk = (c) => /items\(ids:\$ids, limit:\$lim\)/.test(c.q);

  /**
   * One whole sweep against a fresh copy of the board, with the switch as given. Everything it did.
   *   wrapLeads   — a function given every listed lead (to poison or record reads); default none.
   *   realOnboarding — run the REAL held-onboarding step (sweepHeldOnboarding → sweepCandidates →
   *                 resumeIfOwed) with its Monday/e-mail seams faked, instead of the candidates-only stub.
   *   http        — run through the REAL mondayApi.query with axios.post faked (retries and all).
   */
  async function runSweep(mode, { board = buildBoard(), failListingRow = -1, opts = {}, wrapLeads = null, realOnboarding = false, http = false } = {}) {
    const fake = fakeMonday(board, { failListingRow });
    const io = [];
    const logs = [];
    const axios = require('axios');
    const net = http ? fakeHttp(fake) : null;
    const saved = { query: mondayApi.query, post: axios.post, setTimeout: global.setTimeout, list: leadService.listAllLeads,
      env: process.env.MONDAY_TRIM_STATUS_SYNC, io: { ...R.io }, obIo: { ...onboarding.io }, log: console.log, warn: console.warn, error: console.error };
    if (http) {
      axios.post = net.post;
      // mondayApi waits 1-8 s between retries; the wait is not what is tested.
      global.setTimeout = (fn, ms, ...a) => saved.setTimeout(fn, 0, ...a);
    } else {
      mondayApi.query = fake.handler;
    }
    if (wrapLeads) leadService.listAllLeads = async (o) => (await saved.list(o)).map(wrapLeads);
    if (mode == null) delete process.env.MONDAY_TRIM_STATUS_SYNC; else process.env.MONDAY_TRIM_STATUS_SYNC = mode;
    R.io.updateLead = async (id, fields) => { io.push(['updateLead', String(id), fields]); };
    R.io.maybeMarkRetained = async (id) => { io.push(['maybeMarkRetained', String(id)]); };
    R.io.moveCaseToActiveGroup = async (id) => { io.push(['moveCaseToActiveGroup', String(id)]); };
    if (realOnboarding) {
      const ob = onboarding.io;
      ob.readCase = async (id) => {
        io.push(['onboarding.readCase', String(id)]);
        const c = board.cases.get(String(id));
        if (!c || c.state !== 'active') return null;
        return { paymentStatus: c.cols[CM.paymentStatus], stage: c.cols[CM.caseStage], applied: c.cols[CM.applied], caseRef: c.cols[CM.caseRef], clientEmail: 'x@example.com', stageStart: '' };
      };
      ob.readUpdates = async () => [];
      ob.findClaimants = async () => [];
      ob.countRows = async () => 0;
      ob.readChanges = async () => [];
      for (const k of ['postNote', 'writeCols', 'sendIntakeEmail', 'ensureSponsor', 'seedChecklist']) ob[k] = async (...a) => { io.push(['onboarding.' + k, ...a.map(String)]); };
    } else {
      R.io.sweepHeldOnboarding = async ({ leads, cases, dryRun }) => {
        const cand = onboarding.sweepCandidates(leads, cases);
        io.push(['sweepHeldOnboarding', cand, dryRun]);
        return { resumed: [], wouldResume: cand.map((c) => c.itemId), reported: [], waiting: [] };
      };
    }
    const capture = (lvl) => (...a) => logs.push([lvl, a.map(String).join(' ')]);
    console.log = capture('log'); console.warn = capture('warn'); console.error = capture('error');
    let result;
    try { result = await R.sweepRetainerStatus(opts); }
    finally {
      console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
      mondayApi.query = saved.query; axios.post = saved.post; global.setTimeout = saved.setTimeout;
      leadService.listAllLeads = saved.list;
      Object.assign(R.io, saved.io);
      Object.assign(onboarding.io, saved.obIo);
      if (realOnboarding && typeof onboarding._resetForTests === 'function') onboarding._resetForTests();
      if (saved.env === undefined) delete process.env.MONDAY_TRIM_STATUS_SYNC; else process.env.MONDAY_TRIM_STATUS_SYNC = saved.env;
    }
    return { result, calls: fake.calls, mutations: fake.mutations, io, logs, attempts: net ? net.attempts : null };
  }

  /** Everything but the two reads the switch changes: per-lead reads, writes, notes, io, logs, result. */
  function effects(run) {
    return { result: run.result, mutations: run.mutations, io: run.io, logs: run.logs,
      otherCalls: run.calls.filter((c) => !isListing(c) && !isCaseBulk(c)) };
  }

  /** A run as the golden fixture holds it: the board ids (they come from the environment) as names. */
  function golden(run) {
    const ids = { [String(leadBoardId)]: '<leadBoardId>', [String(clientMasterBoardId)]: '<clientMasterBoardId>' };
    const norm = (x) => typeof x === 'string' ? (Object.prototype.hasOwnProperty.call(ids, x) ? ids[x] : x)
      : Array.isArray(x) ? x.map(norm)
        : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, norm(v)])) : x;
    return norm(JSON.parse(JSON.stringify({ result: run.result, calls: run.calls, mutations: run.mutations, io: run.io, logs: run.logs })));
  }

  /** The three runs the golden fixture holds, by name → runSweep options (switch off). */
  const GOLDEN_SCENARIOS = { plain: {}, dryRun: { opts: { dryRun: true } }, failedListingPage: { failListingRow: 700 } };

  return { mondayApi, leadService, R, onboarding, COLS, CM, leadBoardId, clientMasterBoardId,
    leadRow, caseRow, buildBoard, fakeMonday, fakeHttp, runSweep, effects, golden, GOLDEN_SCENARIOS, isListing, isCaseBulk };
}

module.exports = harness;
