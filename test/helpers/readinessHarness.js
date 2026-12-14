'use strict';
/**
 * The fake Monday and the whole-run runner for the daily readiness trim tests
 * (switch MONDAY_TRIM_READINESS, test/mondayTrimReadiness.test.js).
 *
 * `harness(root)` loads the app's modules from `root` (default: this checkout). The golden
 * fixture test/fixtures/readinessOffGolden.json was made by pointing this very harness at a
 * copy of origin/main 89bd95e (before the trim: `git archive 89bd95e src config`), running
 * buildWorld() with the switch unset and saving goldenOf(run) — so "off" is compared with the
 * code that is live today, not only with "on".
 *
 * Only Monday is faked (at mondayApi.query); the stage gates are recorded (stageGateService
 * onThresholdMet / onFullyComplete), the 200 ms pause is recorded and skipped.
 */

const path = require('path');

/** A small seeded random number maker (same numbers every run). */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Client Master columns (caseReadinessService CM)
const C = {
  caseRef: 'text_mm142s49', caseType: 'dropdown_mm0xd1qn', caseStage: 'color_mm0x8faa', lock: 'color_mm0x3x1x',
  qReadiness: 'numeric_mm0x9dea', qStatus: 'color_mm0x9s08', rfr: 'color_mm0xh2fh', thr: 'color_mm0xvxq2',
  docReadiness: 'numeric_mm0x5g9x', docUploaded: 'numeric_mm2njqk1', blockingDoc: 'numeric_mm0xje6p', missing: 'numeric_mm0x6qy4',
};
// Document Execution columns (D_COLS) and Template columns (T_COLS)
const D = { ref: 'text_mm0z2cck', counts: 'lookup_mm0zhkkd', status: 'color_mm0zwgvr', blocking: 'lookup_mm0zb0p6', required: 'lookup_mm0z1chx', intake: 'text_mm0zfsp1' };
const T = { counts: 'color_mm0x78rc', blocking: 'color_mm0xmrw', required: 'dropdown_mm0x9v5q' };

const FULL = ['Document Collection Started', 'Internal Review', 'Submission Preparation', 'Stuck', ''];
const NUMBERS = ['Profile Created', 'Profile Linked', 'Application Submitted', 'ADR', 'Pre-Onboarding', 'Task Done', 'LMIA Submitted', 'Retainer Confirmed'];
const TERMINAL = ['Submitted', 'Approved', 'Refused', 'Closed', 'Withdrawn', 'Cancelled'];
const CASE_TYPES = ['Visitor Visa', 'Super Visa', 'Study Permit', 'CEC', 'Work Permit', 'Unknown Type', ''];
const STATUSES = ['Reviewed', 'Reviewed', 'Received', 'Under Review', 'Rework Required', 'Missing', 'Not Applicable', '', 'Pending'];
const IN_PIPE = new Set(['Reviewed', 'Received', 'Under Review', 'Rework Required']);

/** The four numbers a code:-only checklist gives (DOC_OPTIONAL off): what the readiness check would write. */
function codeOnlyNumbers(rows) {
  let countable = 0, reviewed = 0, inPipe = 0, missing = 0;
  for (const r of rows) {
    if (r.status === 'Not Applicable') continue;
    countable++;
    if (r.status === 'Reviewed') reviewed++;
    if (IN_PIPE.has(r.status)) inPipe++; else missing++;
  }
  return {
    [C.docReadiness]: String(countable ? Math.round(reviewed / countable * 100) : 0),
    [C.docUploaded]: String(countable ? Math.round(inPipe / countable * 100) : 0),
    [C.blockingDoc]: '0', [C.missing]: String(missing),
  };
}

/**
 * A made-up Monday: Client Master rows (several pages of 200), their checklists (schema code: rows,
 * legacy numeric template rows sharing template ids across cases, some ids the Template board does
 * not have), the Template board, the SLA config board. `n` random cases plus hand-made ones.
 */
function buildWorld({ seed = 11, n = 470, templatePool = 140 } = {}) {
  const rnd = seeded(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const cm = [], exec = new Map(), templates = new Map();
  const tmplIds = [];
  for (let i = 0; i < templatePool; i++) {
    const id = String(5000000 + i);
    tmplIds.push(id);
    if (i % 13 === 7) continue;                                  // a template id Monday does not return
    templates.set(id, { [T.counts]: pick(['Yes', 'Yes', 'No', '']), [T.blocking]: pick(['No', 'No', 'Yes', '']), [T.required]: pick(['Mandatory', 'Mandatory', 'Conditional', 'Optional', '']) });
  }
  let rowSeq = 0;
  const execRow = (kind) => {
    const status = pick(STATUSES);
    const intake = kind === 'code' ? `code:DOC${Math.floor(rnd() * 40)}` : kind === 'tmpl' ? pick(tmplIds) : kind === 'blank' ? '' : 'legacy-text';
    const mirror = () => (rnd() < 0.15 ? pick(['Yes', 'No']) : rnd() < 0.5 ? '' : null);
    return { id: String(7000000 + (++rowSeq)), status, intake,
      counts: kind === 'tmpl' ? mirror() : rnd() < 0.1 ? 'No' : '', blocking: kind === 'tmpl' ? mirror() : rnd() < 0.05 ? 'Yes' : null,
      required: kind === 'tmpl' ? (rnd() < 0.1 ? 'Optional' : null) : '' };
  };
  const addCase = (i, cols) => {
    const id = String(8000000 + i);
    cm.push({ id, cols });
    return id;
  };
  for (let i = 0; i < n; i++) {
    let ref = rnd() < 0.1 ? '' : `2026-R-${String(i).padStart(4, '0')}`;
    if (i % 41 === 9 && cm.length && cm[cm.length - 1].cols[C.caseRef]) ref = cm[cm.length - 1].cols[C.caseRef];   // one case number on two cases
    const r = rnd();
    const stage = r < 0.17 ? pick(FULL) : r < 0.8 ? pick(NUMBERS) : pick(TERMINAL);
    const q = rnd();
    const cols = {
      [C.caseRef]: ref, [C.caseType]: pick(CASE_TYPES), [C.caseStage]: stage, [C.lock]: rnd() < 0.1 ? 'Yes' : pick(['', 'No']),
      [C.qReadiness]: q < 0.3 ? '' : pick(['40', '80', '85', '100', '100', '62.5']), [C.qStatus]: pick(['', 'Done', 'Done', 'Working on it']),
      [C.rfr]: pick(['', 'Done', 'Working on it']), [C.thr]: pick(['', 'Yes', 'No']),
      [C.docReadiness]: pick(['', '0', '50', '100']), [C.docUploaded]: pick(['', '0', '50', '100']), [C.blockingDoc]: pick(['', '0', '1']), [C.missing]: pick(['', '0', '2']),
    };
    addCase(i, cols);
    if (ref && !exec.has(ref)) {
      const rows = [];
      const shape = rnd();
      if (shape < 0.2) { /* no checklist rows */ } else if (shape < 0.65) {
        const k = 1 + Math.floor(rnd() * 14);
        for (let j = 0; j < k; j++) rows.push(execRow('code'));
        // half the code-only checklists already show the true numbers (nothing to write on the numbers path)
        if (rnd() < 0.5) Object.assign(cols, codeOnlyNumbers(rows));
      } else {
        const k = 1 + Math.floor(rnd() * 14);
        for (let j = 0; j < k; j++) rows.push(execRow(pick(['tmpl', 'tmpl', 'tmpl', 'code', 'blank', 'text'])));
      }
      exec.set(ref, rows);
    }
  }
  // Hand-made cases: gates firing, a 100% case, a case with more than 100 template ids.
  const allReviewed = (k) => Array.from({ length: k }, () => ({ ...execRow('code'), status: 'Reviewed' }));
  const hand = (k, cols, rows) => {
    const ref = `2026-H-${k}`;
    addCase(n + k, { [C.caseRef]: ref, [C.caseType]: 'Study Permit', [C.lock]: '', [C.rfr]: '', ...cols });
    exec.set(ref, rows);
  };
  hand(1, { [C.caseStage]: 'Document Collection Started', [C.qReadiness]: '90', [C.qStatus]: 'Done' },
    [...allReviewed(8), { ...execRow('code'), status: 'Received' }]);                            // threshold met → gate 1
  hand(2, { [C.caseStage]: 'Internal Review', [C.qReadiness]: '100', [C.qStatus]: 'Done' }, allReviewed(6));   // 100% → gate 2
  hand(3, { [C.caseStage]: 'Document Collection Started', [C.qReadiness]: '95', [C.qStatus]: 'Done' }, allReviewed(5));   // full, at DCS: no gate 1 (fully complete)
  hand(4, { [C.caseStage]: 'Internal Review', [C.qReadiness]: '100', [C.qStatus]: 'Done' }, allReviewed(4));   // gate 2, its gate fails (log)
  hand(5, { [C.caseStage]: 'Document Collection Started', [C.qReadiness]: '85', [C.qStatus]: '' , [C.rfr]: 'Done' }, allReviewed(7));   // lagging
  hand(6, { [C.caseStage]: 'Document Collection Started', [C.qReadiness]: '90', [C.qStatus]: 'Done' },
    [...allReviewed(9), { ...execRow('code'), status: 'Missing' }]);                             // gate 1, its gate fails (log)
  hand(7, { [C.caseStage]: 'Profile Created' }, Array.from({ length: 120 }, (_, j) => ({ ...execRow('tmpl'), intake: tmplIds[j % templatePool] }))); // > 100 template ids
  hand(8, { [C.caseStage]: 'Submission Preparation', [C.qReadiness]: '100', [C.qStatus]: 'Done' }, Array.from({ length: 30 }, () => execRow('tmpl')));
  const sla = CASE_TYPES.filter(Boolean).map((t, k) => ({ name: t, threshold: k % 3 === 0 ? '' : String(70 + k * 5), active: k === 4 ? 'No' : 'Yes' }));
  return { cm, exec, templates, sla };
}

/**
 * Monday failing on a few things in every run (the golden run included), so "a case throwing" is
 * pinned: one case's checklist read, one Template board id, one case's current-numbers read, one
 * case's write. Picked from the world by rule (the same picks every run).
 */
function standardPoison(world) {
  const open = world.cm.filter((c) => c.cols[C.caseRef] && c.cols[C.lock] !== 'Yes' && (world.exec.get(c.cols[C.caseRef]) || []).length);
  const numbers = open.filter((c) => NUMBERS.includes(c.cols[C.caseStage]));
  const full = open.filter((c) => FULL.includes(c.cols[C.caseStage]));
  const usedTmpl = [...world.exec.values()].flat().map((r) => r.intake).filter((x) => /^\d+$/.test(x) && world.templates.has(x));
  return {
    exec: new Set([numbers[3].cols[C.caseRef], full[2].cols[C.caseRef]]),
    tmpl: new Set([usedTmpl[5]]),
    cur: new Set([numbers[10].id]),
    write: new Set([full[5].id, numbers[20].id]),
  };
}

function harness(root = path.join(__dirname, '..', '..')) {
  const req = (p) => require(path.join(root, p));
  const mondayApi = req('src/services/mondayApi');
  const gates = req('src/services/stageGateService');
  const { clientMasterBoardId } = req('config/monday');
  const READINESS = require.resolve(path.join(root, 'src/services/caseReadinessService'));
  const CMB = String(clientMasterBoardId);
  const EXECB = String(process.env.MONDAY_EXECUTION_BOARD_ID || '18401875593');
  const SLAB = String(process.env.MONDAY_SLA_CONFIG_BOARD_ID || '18402401449');

  /** A fresh copy of the service (its 30-minute threshold cache starts empty, as at a fresh start). */
  function freshService() { delete require.cache[READINESS]; return require(READINESS); }

  const EXEC_RE = /(?:(\w+):\s*)?items_page_by_column_values\(\s*limit: 500,\s*board_id: \$boardId,\s*columns: \[\{ column_id: \$colId, column_values: \[\$(\w+)\] \}\]\s*\)\s*\{\s*items \{\s*id\s*column_values\(ids: (\[[^\]]*\])\) \{ id text \}\s*\}\s*\}/g;
  function execParts(q, v) {
    const out = [];
    let m;
    EXEC_RE.lastIndex = 0;
    while ((m = EXEC_RE.exec(q))) out.push({ alias: m[1] || null, ref: v[m[2]], cols: JSON.parse(m[3]) });
    return out;
  }

  /**
   * Monday as the readiness check sees it. Records every call ({ q, v }).
   *   poison: { exec: Set(ref), tmpl: Set(id), cur: Set(itemId), write: Set(itemId) } — any request that
   *     asks for one of these throws (the single read and any batch holding it), as Monday failing does.
   *   batchThrow(kind, k) — the k-th batched request of that kind ('exec' | 'cur') throws (a passing failure).
   *   aliasFault(ref) — 'drop' (the part is not in the answer) | 'null' | null.
   *   idDrop(itemId) — the batched numbers read leaves that item out.
   */
  function fakeMonday(world, { poison = {}, batchThrow = () => false, aliasFault = () => null, idDrop = () => false, onCall = null } = {}) {
    const P = { exec: poison.exec || new Set(), tmpl: poison.tmpl || new Set(), cur: poison.cur || new Set(), write: poison.write || new Set() };
    const calls = [];
    const nBatch = { exec: 0, cur: 0 };
    const cmById = new Map(world.cm.map((c) => [c.id, c]));
    const fail = () => { throw new Error('Monday 500 (fake)'); };
    const rowCols = (r) => ({ [D.counts]: r.counts, [D.status]: r.status, [D.blocking]: r.blocking, [D.required]: r.required, [D.intake]: r.intake });
    const execAnswer = (ref, cols) => (world.exec.get(ref) || []).map((r) => {
      const vals = rowCols(r);
      return { id: r.id, column_values: cols.map((id) => ({ id, text: vals[id] === undefined ? null : vals[id] })) };
    });
    const idsLimit = (ids, lim) => ids.slice(0, lim == null ? 25 : lim);    // Monday: items(ids:) without a limit gives 25 rows
    async function query(q, v = {}) {
      calls.push({ q, v: JSON.parse(JSON.stringify(v)) });
      if (onCall) onCall(q, v);
      if (/^\s*mutation/.test(q) && /change_multiple_column_values/.test(q)) {
        if (v.boardId !== CMB) throw new Error('fake Monday: write to another board');
        if (P.write.has(v.itemId)) fail();
        const c = cmById.get(v.itemId);
        if (!c) throw new Error('fake Monday: no such item');
        for (const [k, val] of Object.entries(JSON.parse(v.colValues))) c.cols[k] = val && typeof val === 'object' ? val.label : String(val);
        return { change_multiple_column_values: { id: v.itemId } };
      }
      const list = /boards\(ids: \["(\d+)"\]\) \{\s*items_page\(limit: 200(, cursor: \$cursor)?\) \{\s*cursor\s*items \{ id column_values\(ids: (\[[^\]]*\])\) \{ id text \} \}/.exec(q);
      if (list) {
        if (list[1] !== CMB) throw new Error('fake Monday: listing of another board');
        const ids = JSON.parse(list[3]);
        const from = list[2] ? Number(String(v.cursor).slice(2)) : 0;
        const items = world.cm.slice(from, from + 200).map((c) => ({ id: c.id, column_values: ids.map((id) => ({ id, text: c.cols[id] === undefined ? null : c.cols[id] })) }));
        return { boards: [{ items_page: { cursor: from + 200 < world.cm.length ? `p:${from + 200}` : null, items } }] };
      }
      const all = /boards\(ids:\$b\)\{ items_page\(limit:200, cursor:\$c\)\{ cursor items \{ id column_values\(ids:(\[[^\]]*\])\)/.exec(q);   // refreshAllDocNumbers' own list
      if (all) {
        if (String(v.b[0]) !== CMB) throw new Error('fake Monday: listing of another board');
        const ids = JSON.parse(all[1]);
        const from = v.c ? Number(String(v.c).slice(2)) : 0;
        const items = world.cm.slice(from, from + 200).map((c) => ({ id: c.id, column_values: ids.map((id) => ({ id, text: c.cols[id] === undefined ? null : c.cols[id] })) }));
        return { boards: [{ items_page: { cursor: from + 200 < world.cm.length ? `p:${from + 200}` : null, items } }] };
      }
      if (/items_page\(limit: 100\)/.test(q) && v.boardId === SLAB) {
        return { boards: [{ items_page: { items: world.sla.map((s) => ({ name: s.name, column_values: [{ id: 'numeric_mm13t15j', text: s.threshold }, { id: 'color_mm1361s8', text: s.active }] })) } }] };
      }
      const parts = execParts(q, v);
      if (parts.length) {
        if (v.boardId !== EXECB || v.colId !== D.ref) throw new Error('fake Monday: checklist read on another board or column');
        if (parts.some((p) => P.exec.has(p.ref))) fail();
        if (!parts[0].alias) return { items_page_by_column_values: { items: execAnswer(parts[0].ref, parts[0].cols) } };
        if (parts.length > 25) throw new Error('fake Monday: more than 25 checklist reads in one request');
        if (batchThrow('exec', nBatch.exec++)) throw new Error('socket hang up (fake)');
        const out = {};
        for (const p of parts) {
          const f = aliasFault(p.ref);
          if (f === 'drop') continue;
          out[p.alias] = f === 'null' ? null : { items: execAnswer(p.ref, p.cols) };
        }
        return out;
      }
      const itemsRe = /items\(ids: ?\$ids(, ?limit: ?\$lim)?\) ?\{\s*id\s*column_values\(ids: ?(\[[^\]]*\])\) \{ id text \}/.exec(q);
      if (itemsRe) {
        const cols = JSON.parse(itemsRe[2]);
        const ids = idsLimit(v.ids.map(String), itemsRe[1] ? v.lim : undefined);
        if (cols.includes(T.counts)) {                                              // the Template board
          if (ids.some((id) => P.tmpl.has(id))) fail();
          return { items: ids.filter((id) => world.templates.has(id)).map((id) => ({ id, column_values: cols.map((c) => ({ id: c, text: world.templates.get(id)[c] })) })) };
        }
        if (cols.includes(C.docReadiness)) {                                        // the four numbers on Client Master
          if (ids.some((id) => P.cur.has(id))) fail();
          const batched = !!itemsRe[1];
          if (batched && batchThrow('cur', nBatch.cur++)) throw new Error('socket hang up (fake)');
          return { items: ids.filter((id) => cmById.has(id) && !(batched && idDrop(id))).map((id) => ({ id, column_values: cols.map((c) => ({ id: c, text: cmById.get(id).cols[c] === undefined ? null : cmById.get(id).cols[c] })) })) };
        }
      }
      throw new Error(`fake Monday: unexpected query ${q.slice(0, 120)}`);
    }
    return { query, calls };
  }

  /** What one Monday call is: 'list' | 'sla' | 'exec' | 'exec:batch' | 'tmpl' | 'cur' | 'cur:batch' | 'write'. */
  function kindOf(call) {
    if (/change_multiple_column_values/.test(call.q)) return 'write';
    if (/items_page\(limit: 200/.test(call.q)) return 'list';
    if (/items_page\(limit: 100\)/.test(call.q)) return 'sla';
    const parts = execParts(call.q, call.v);
    if (parts.length) return parts[0].alias ? 'exec:batch' : 'exec';
    if (/color_mm0x78rc/.test(call.q)) return 'tmpl';
    return /\$lim/.test(call.q) ? 'cur:batch' : 'cur';
  }

  /**
   * One whole daily run against `world`, with the switch as given (undefined = unset).
   * Returns { events, calls, retries, error } (retries[i]: the retries argument of call i, null when none was passed): events in order — { t: 'call', q, v } | { t: 'log', level, msg } |
   * { t: 'gate', name, args } | { t: 'pause', ms }. The elapsed seconds in the last line read "Xs".
   *   gateFails(ref) — that case's gate promise rejects (the readiness check logs it).
   */
  async function runDaily(mode, { world = buildWorld(), faults = {}, gateFails = (ref) => /H-(4|6)$/.test(ref), during = null } = {}) {
    const events = [];
    const fake = fakeMonday(world, { ...faults, onCall: during });
    const realQuery = mondayApi.query;
    // the third argument (retries) is kept apart, so the golden form of the events is unchanged
    const retries = [];
    mondayApi.query = async (q, v, ...rest) => { events.push({ t: 'call', q, v: JSON.parse(JSON.stringify(v === undefined ? {} : v)) }); retries.push(rest.length ? { n: rest.length, r: rest[0] } : null); return fake.query(q, v); };
    const savedGates = { onThresholdMet: gates.onThresholdMet, onFullyComplete: gates.onFullyComplete };
    for (const name of Object.keys(savedGates)) {
      gates[name] = (args) => { events.push({ t: 'gate', name, args: JSON.parse(JSON.stringify(args)) }); return gateFails(args.caseRef) ? Promise.reject(new Error('gate failed (fake)')) : Promise.resolve(); };
    }
    const fmt = (a) => a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    const saved = { log: console.log, warn: console.warn, error: console.error, st: global.setTimeout, env: process.env.MONDAY_TRIM_READINESS, opt: process.env.DOC_OPTIONAL };
    console.log = (...a) => events.push({ t: 'log', level: 'log', msg: fmt(a).replace(/Done in [\d.]+s/, 'Done in Xs') });
    console.warn = (...a) => events.push({ t: 'log', level: 'warn', msg: fmt(a) });
    console.error = (...a) => events.push({ t: 'log', level: 'error', msg: fmt(a) });
    global.setTimeout = (f, ms, ...a) => { events.push({ t: 'pause', ms }); return setImmediate(f, ...a); };
    if (mode === undefined) delete process.env.MONDAY_TRIM_READINESS; else process.env.MONDAY_TRIM_READINESS = mode;
    process.env.DOC_OPTIONAL = '';
    let error = null;
    try {
      const CR = freshService();
      await CR.runDailyReadinessCheck();
      await new Promise((r) => setImmediate(r));      // let the last gate's .catch log land
    } catch (err) { error = err; } finally {
      console.log = saved.log; console.warn = saved.warn; console.error = saved.error; global.setTimeout = saved.st;
      mondayApi.query = realQuery;
      Object.assign(gates, savedGates);
      if (saved.env === undefined) delete process.env.MONDAY_TRIM_READINESS; else process.env.MONDAY_TRIM_READINESS = saved.env;
      if (saved.opt === undefined) delete process.env.DOC_OPTIONAL; else process.env.DOC_OPTIONAL = saved.opt;
    }
    return { events, calls: fake.calls, retries, error };
  }

  /** The golden form of a run: each distinct query text once, then the events with calls as [text index, variables]. */
  function goldenOf(run) {
    const queries = [];
    const events = run.events.map((e) => {
      if (e.t !== 'call') return e;
      let k = queries.indexOf(e.q);
      if (k < 0) { k = queries.length; queries.push(e.q); }
      return { t: 'call', k, v: e.v };
    });
    return { queries, events };
  }

  return { mondayApi, gates, freshService, fakeMonday, runDaily, goldenOf, kindOf, execParts, CMB, EXECB };
}

module.exports = { harness, buildWorld, standardPoison, seeded, codeOnlyNumbers, C, D, T, FULL, NUMBERS, TERMINAL };
