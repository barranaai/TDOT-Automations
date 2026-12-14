'use strict';

/**
 * The Monday call meter (ops-admin workspace plan v2, step 1 — 2026-12-11).
 *
 * The app asks Monday more times a day than Monday's daily limit allows. Before anything is trimmed, this
 * counts WHO asks: every attempt the shared caller (mondayApi.query) sends — the first send and every
 * retry — is counted under the label of whatever caused it:
 *   - a scheduled job   → "job <service.method> @<cron expression>"   (the scheduler's cron.schedule wrapper)
 *   - a boot warm-up    → "boot <service.method>"                       (the scheduler's bootDelay wrapper)
 *   - an HTTP request   → "<METHOD> <route pattern>"                    (one Express middleware in server.js;
 *                          "<METHOD> <mount>/* (before a route)" for a call made before any route matched)
 *   - anything else     → "other"
 * The label travels with the work through AsyncLocalStorage (as leadMutex.js does), so a page view that starts
 * a board read is counted under that page's route, whenever the read actually goes out.
 *
 * Counted per Monday day (Monday's day rolls at 00:00 UTC), per label, per outcome
 * (ok | graphql-error | rate-limited | http-error | network-error | daily-limit), and the retries separately.
 * NUMBERS AND LABELS ONLY. A label is made from code (a route PATTERN such as "/admin/lead/:id", never the
 * address with its ids or query; a job's service and method names, read from the job's own source text) and
 * every label passes cleanLabel(). No board id, item id, name, email, query text, variable or error text is
 * ever kept, logged or written.
 *
 * Kept across restarts: one small file, TDOT System/monday-call-meter.json (the app's state-file folder, the
 * same convention as lead-history.json / email-leads-state.json), through the app's OneDrive JSON helper. Every
 * save READS the file, ADDS this process's unsaved counts and writes it back over that version (If-Match), so two
 * processes alive at once (a Render deploy overlaps the old and the new one) never overwrite each other's counts.
 * Saved at most every 10 minutes and when the process is told to stop (SIGTERM, bounded), read back at boot.
 * Each process records the span it was counting ("runs"); a stretch no run covers is listed as a GAP — the
 * counts of a gap are never invented. Only the last 14 Monday days are kept. A failed read or write never
 * touches query(): the counts stay in memory and the write is tried again 10 minutes later. The file calls go to
 * Microsoft Graph, never to Monday, so the meter cannot count (or cause) a Monday call of its own.
 *
 * Switch MONDAY_CALL_METER = off | count (unset, or any other value, is off). Read on every use.
 *   off   — nothing at all happens: no AsyncLocalStorage store is entered, no label is worked out, no timer is
 *           set, no file is read or written, no line is logged. query(), the jobs and the requests run exactly
 *           as before.
 *   count — the above.
 * The numbers page: GET /admin/monday-calls (+ /data), named admins only — routes/mondayCallsRoutes.js.
 */

const { AsyncLocalStorage, AsyncResource } = require('async_hooks');

const FILE_PATH = 'TDOT System/monday-call-meter.json';
const SAVE_EVERY_MS = 10 * 60 * 1000;          // at most every 10 minutes
const QUIET_SAVE_MS = 30 * 60 * 1000;          // nothing new to add: the span is still written every 30 minutes
const KEEP_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LABELS_PER_DAY = 300;                // a bound on the file, whatever happens
const MAX_RUNS = 500;
const GAP_MIN_MS = 60 * 1000;                  // a hole shorter than a minute is the start-up itself, not a gap
const STOP_SAVE_MS = 3000;                     // SIGTERM: the last save is given 3 s (the questionnaire's own flush exits at 4 s)
const STOP_EXIT_AFTER_MS = 4500;               // …and if nobody else ends the process, it ends as a SIGTERM would have

const OUTCOMES = Object.freeze(['ok', 'graphql-error', 'rate-limited', 'http-error', 'network-error', 'daily-limit']);
const COUNT_KEYS = Object.freeze([...OUTCOMES, 'retries']);
const OTHER = 'other';
const TOO_MANY = 'other (label limit)';

/** 'count' | 'off' — anything but "count" is off. */
function mode() { return String(process.env.MONDAY_CALL_METER || '').trim().toLowerCase() === 'count' ? 'count' : 'off'; }
const isCounting = () => mode() === 'count';

// ─── The side effects, behind one seam (tests replace these; none is touched while the switch is off) ───
const io = {
  now: () => Date.now(),
  /** → { data, etag } | null (no file yet); throws err.corrupt when it is not a JSON object. Microsoft Graph, not Monday. */
  read: () => require('./oneDriveService').readJsonFile(FILE_PATH),
  /** With etag: only over that version. Without: only when there is no file yet. A clash throws err.conflict. */
  write: (data, etag) => require('./oneDriveService').writeJsonFile(FILE_PATH, data, { etag }),
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; },
  clearTimer: (t) => clearTimeout(t),
  /** Run fn when the process is told to stop. fn is bounded; afterwards the process ends as a SIGTERM would have,
   *  unless another handler (the questionnaire's progress flush calls process.exit) has ended it first.
   *  fn answering null = another handler saves the counts and ends the process: nothing more is done here. */
  onStop: (fn) => {
    const h = async () => {
      const at = Date.now();
      let p = null;
      try { p = fn(); } catch (_) { p = undefined; }
      if (p === null) return;
      try { await p; } catch (_) { /* never in the way of stopping */ }
      const left = STOP_EXIT_AFTER_MS - (Date.now() - at);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
      process.removeListener('SIGTERM', h);
      if (process.listenerCount('SIGTERM') === 0) process.kill(process.pid, 'SIGTERM');
    };
    process.on('SIGTERM', h);
  },
  randomId: () => require('crypto').randomBytes(4).toString('hex'),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const iso = (ms) => new Date(ms).toISOString();
/** Monday's day: it rolls at 00:00 UTC. */
const dayKey = (ms) => iso(ms).slice(0, 10);
const dayStart = (key) => Date.parse(`${key}T00:00:00.000Z`);
const validIso = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) && Number.isFinite(Date.parse(v));

/** What may be said about a failure: a status or a code — never the message (an axios error carries the token). */
function safeErr(err) {
  const st = err && err.response && err.response.status;
  if (st) return `status ${Number(st) || '?'}`;
  if (err && err.conflict) return 'changed meanwhile';
  if (err && err.corrupt) return 'not readable as counts';
  const code = String((err && err.code) || '');
  return /^[A-Z_0-9]{2,40}$/.test(code) ? code : 'error';
}

// ─── Labels (made from code only) ──────────────────────────────────────────

/** The one gate every label passes: letters, digits and a few signs; at most 120 characters. */
function cleanLabel(v) {
  const s = String(v == null ? '' : v).replace(/[^A-Za-z0-9 _.,:/*@()+\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  return s || OTHER;
}

const NOT_A_SERVICE = new Set(['console', 'Date', 'Math', 'JSON', 'Promise', 'Object', 'Array', 'String', 'Number', 'process', 'require', 'Boolean', 'Reflect', 'this']);

/**
 * A job's name, read from its own source text — the scheduler's call sites are pinned by tests, so no name is
 * added there. Comments are dropped first. In order:
 *   require('./svc').method(…)        → "svc.method"
 *   const x = require('./svc'); …     → "svc"           (the hourly checks that test a switch first)
 *   x.method(…)                       → "x.method"      (the first call on something that is not a JS built-in)
 *   a named function                  → its name
 * When the job calls more than one service or engine (the 07:00 run) "+N" says how many more.
 */
function jobName(fn) {
  let src = '';
  try { src = Function.prototype.toString.call(fn); } catch (_) { src = ''; }
  src = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  let m = /require\(\s*['"]\.\/([A-Za-z0-9_]+)['"]\s*\)\s*\.\s*([A-Za-z0-9_]+)\s*\(/.exec(src);
  if (m) return `${m[1]}.${m[2]}`;
  m = /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*require\(\s*['"]\.\/([A-Za-z0-9_]+)['"]\s*\)/.exec(src);
  if (m) return m[1];
  const calls = [];
  for (const c of src.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!NOT_A_SERVICE.has(c[1])) calls.push([c[1], c[2]]);
  }
  if (calls.length) {
    const services = new Set(calls.map((c) => c[0]).filter((r) => /(Service|Engine)$/.test(r)));
    const more = services.size > 1 ? ` +${services.size - 1}` : '';
    return `${calls[0][0]}.${calls[0][1]}${more}`;
  }
  const n = typeof fn === 'function' && fn.name && fn.name !== 'anonymous' ? fn.name : '';
  return n || 'unnamed';
}

/** "job <name> @<cron>" for a scheduled job; "boot <name>" for a boot warm-up. */
function jobLabel(fn, expr) {
  const name = jobName(fn);
  return cleanLabel(expr ? `job ${name} @${String(expr)}` : `boot ${name}`);
}

/** A path piece that could carry data (digits, a long token) becomes ":x". */
const safePiece = (p) => (p === '' || /^[a-z][a-z-]{0,30}$/i.test(p) && !/\d/.test(p) ? p : ':x');
function patternText(p) {
  if (Array.isArray(p)) return p.map(patternText).join(',');
  if (p instanceof RegExp) return '(pattern)';
  return String(p == null ? '' : p);
}

/** "<METHOD> <route pattern>" — the matched route's PATTERN, never the address. Before a route has matched:
 *  "<METHOD> <mount>/* (before a route)" — the mount path of the router or middleware the call is made in (from
 *  code, as Express gives it in req.baseUrl), never a piece of the address itself. */
function routeLabel(req) {
  const method = /^[A-Z]{3,7}$/.test(String(req && req.method)) ? req.method : 'REQ';
  const base = String(req && typeof req.baseUrl === 'string' ? req.baseUrl : '').split('/').map(safePiece).join('/');
  if (req && req.route && req.route.path != null) return cleanLabel(`${method} ${base}${patternText(req.route.path)}`);
  return cleanLabel(`${method} ${base}/* (before a route)`);
}

// ─── The label of the work now running ─────────────────────────────────────

const _als = new AsyncLocalStorage();

function currentLabel() {
  const st = _als.getStore();
  if (!st) return OTHER;
  if (st.label) return st.label;
  const req = st.req;
  if (!req) return OTHER;
  if (req.route) { st.label = routeLabel(req); st.req = null; return st.label; }
  return routeLabel(req);   // not kept: a route may still match
}

/**
 * The scheduler's wrappers hand every job through here. Off: the job is called straight through, nothing else.
 * Count: the job runs under its label (worked out once, at its first counted run).
 */
function jobFn(fn, expr) {
  let label = null;
  return function meteredJob(...a) {
    if (!isCounting()) return fn(...a);
    if (label === null) label = jobLabel(fn, expr);
    return _als.run({ label }, () => fn(...a));
  };
}

/** One Express middleware (server.js). Off: next() and nothing else. */
function middleware(req, res, next) {
  if (!isCounting()) return next();
  const st = { req, label: null };
  // The request is not held past its answer: the label is settled then (work it left running keeps the label).
  if (res && typeof res.once === 'function') {
    res.once('finish', () => { if (!st.label && st.req) st.label = routeLabel(st.req); st.req = null; });
  }
  return _als.run(st, () => {
    // An upload (multer/busboy) calls next() from the request stream's own events, and those run in the context the
    // connection was made in — before this label existed — so the upload route's Monday calls would count as
    // "other". The request's events are run in this context instead (made here, inside the label).
    if (req && typeof req.emit === 'function') {
      const scope = new AsyncResource('MondayCallMeterRequest');
      const emit = req.emit;
      req.emit = function meteredEmit(...a) { return scope.runInAsyncScope(emit, this, ...a); };
    }
    return next();
  });
}

// ─── Outcomes (worked out from codes and statuses; nothing of the answer is kept) ───

const errText = (e) => String((e && e.message) || '').toLowerCase();
const errCode = (e) => String((e && e.extensions && e.extensions.code) || '').toUpperCase();
/** Monday's "the account's calls for today are used up". */
function isDailyLimitError(e) { return errCode(e) === 'DAILY_LIMIT_EXCEEDED' || /daily limit/.test(errText(e)); }
/** "Slow down": rate, complexity budget, concurrency. */
function isRateError(e) {
  return /RATE_LIMIT|COMPLEXITY|CONCURRENCY/.test(errCode(e)) || /rate limit|ratelimit|too many requests|complexity|budget|concurrency/.test(errText(e));
}
const errorsOf = (data) => (isObj(data) && Array.isArray(data.errors) ? data.errors : null);

/** The outcome of an answer Monday gave (HTTP 2xx). */
function outcomeOfData(data) {
  if (!isObj(data)) return 'http-error';
  const errs = errorsOf(data);
  if (!errs) return 'ok';
  if (errs.some(isDailyLimitError)) return 'daily-limit';
  if (errs.some(isRateError)) return 'rate-limited';
  return 'graphql-error';
}
/** The outcome of a send that threw (axios). */
function outcomeOfError(err) {
  const st = err && err.response && err.response.status;
  if (!st) return 'network-error';
  const errs = errorsOf(err.response.data);
  if (errs && errs.some(isDailyLimitError)) return 'daily-limit';
  if (st === 429 || (errs && errs.some(isRateError))) return 'rate-limited';
  return 'http-error';
}

// ─── The counts ────────────────────────────────────────────────────────────

let _pending = {};        // this process's counts not yet in the file: day → label → { outcome: n, retries: n }
let _inflight = null;     // the batch being written right now (shown, not lost)
let _unsure = null;       // a batch whose write failed with no clear answer (it may have landed): { to, batch }
let _base = null;         // the file as last read or written: { days, runs, savedAt }
let _loaded = false;
let _run = null;          // this process's span: { id, from, to }
let _timer = null;
let _saving = null;       // the save in progress (a promise)
let _lastTry = 0;
let _lastOk = 0;
let _fails = 0;
let _started = false;

function cell(days, day, label) {
  const d = days[day] || (days[day] = {});
  return d[label] || (d[label] = {});
}
function labelCount(day) {
  const s = new Set();
  for (const src of [_pending, _inflight, _unsure && _unsure.batch, _base && _base.days]) if (src && src[day]) for (const l of Object.keys(src[day])) s.add(l);
  return s;
}

function ensureRun() {
  if (_run) return;
  const now = io.now();
  _run = { id: String(io.randomId()).replace(/[^a-f0-9]/g, '').slice(0, 8).padEnd(8, '0'), from: iso(now), to: iso(now) };
  _lastTry = now;
}

/**
 * Count one attempt query() sent. `attempt` 0 = the first send; above 0 = a retry. Never throws, never waits.
 * Off: returns at once.
 */
function countAttempt(attempt, outcome) {
  try {
    if (!isCounting()) return;
    ensureRun();
    const day = dayKey(io.now());
    let label = currentLabel();
    const seen = labelCount(day);
    if (!seen.has(label) && seen.size >= MAX_LABELS_PER_DAY) label = TOO_MANY;
    const c = cell(_pending, day, label);
    const o = OUTCOMES.includes(outcome) ? outcome : 'http-error';
    c[o] = (c[o] || 0) + 1;
    if (attempt > 0) c.retries = (c.retries || 0) + 1;
    arm();
  } catch (_) { /* the meter never gets in the way of a Monday call */ }
}

/** Add counts b into a (both day → label → counts). */
function addInto(a, b) {
  for (const [day, labels] of Object.entries(b || {})) {
    for (const [label, c] of Object.entries(labels)) {
      const t = cell(a, day, label);
      for (const k of COUNT_KEYS) if (c[k]) t[k] = (t[k] || 0) + c[k];
    }
  }
  return a;
}
const hasCounts = (d) => Object.values(d || {}).some((labels) => Object.keys(labels).length > 0);

/** The file's contents, kept only where they are counts and labels (anything else is dropped). */
function sanitize(data) {
  const out = { days: {}, runs: [], savedAt: null };
  if (!isObj(data)) return out;
  if (isObj(data.days)) {
    for (const [day, labels] of Object.entries(data.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(dayStart(day)) || !isObj(labels)) continue;
      for (const [label, c] of Object.entries(labels)) {
        if (cleanLabel(label) !== label || !isObj(c)) continue;
        for (const k of COUNT_KEYS) {
          const n = c[k];
          if (Number.isSafeInteger(n) && n > 0) cell(out.days, day, label)[k] = n;
        }
      }
    }
  }
  if (Array.isArray(data.runs)) {
    for (const r of data.runs) {
      if (!isObj(r) || !/^[a-f0-9]{8}$/.test(String(r.id)) || !validIso(r.from) || !validIso(r.to) || Date.parse(r.to) < Date.parse(r.from)) continue;
      out.runs.push({ id: r.id, from: r.from, to: r.to });
    }
  }
  if (validIso(data.savedAt)) out.savedAt = data.savedAt;
  return out;
}

/** Only the last 14 Monday days (today included), and the runs that reach into them. */
function prune(state, now) {
  const firstDay = dayKey(now - (KEEP_DAYS - 1) * DAY_MS);
  for (const day of Object.keys(state.days)) if (day < firstDay) delete state.days[day];
  const from = dayStart(firstDay);
  state.runs = state.runs.filter((r) => Date.parse(r.to) >= from).sort((a, b) => Date.parse(a.from) - Date.parse(b.from)).slice(-MAX_RUNS);
  return state;
}

function arm() {
  if (_timer || _saving || !isCounting()) return;
  const wait = Math.max(0, _lastTry + SAVE_EVERY_MS - io.now());
  _timer = io.setTimer(() => {
    _timer = null;
    const quiet = !hasCounts(_pending) && io.now() - _lastOk < QUIET_SAVE_MS;
    (quiet ? Promise.resolve() : save()).catch(() => {}).then(() => { if (!quiet) return; _lastTry = io.now(); arm(); });
  }, wait);
}

/**
 * Read the file, add this process's unsaved counts and its span, write it back over that version.
 * A write that fails with no clear answer (a timeout, a dropped connection) may still have landed: its batch is
 * kept aside with the span's end it wrote ("to", unique per save). The next save reads the file: this run's span
 * ending there = it landed (the batch is dropped, never added twice); otherwise it is added then.
 */
function save() {
  if (_saving) return _saving.then(() => save());
  _saving = (async () => {
    ensureRun();
    const now = io.now();
    _lastTry = now;
    let batch = _pending;
    _pending = {};
    _inflight = batch;
    let writing = false;    // the write was sent (it may land even when no answer comes back)
    // Each save's span end is later than the last one's, so it tells this save's write from every other.
    const to = iso(Math.max(now, Date.parse(_run.to) + 1));
    try {
      let got = null;
      let etag = '';
      try {
        got = await io.read();
        etag = got ? String(got.etag || '') : '';
      } catch (err) {
        if (!err || !err.corrupt) throw err;
        // Not readable as counts: begun again over that version (it held numbers only).
        etag = String(err.etag || '');
        io.warn('[CallMeter] the counts file was not readable as counts — it is started again');
      }
      // What the file holds now is what the page shows from here on, even if this write is refused.
      _base = sanitize(got ? got.data : null);
      _loaded = true;
      const state = sanitize(got ? got.data : null);
      if (_unsure) {
        const mine = state.runs.find((r) => r.id === _run.id);
        if (!(mine && mine.to === _unsure.to)) batch = addInto(addInto({}, _unsure.batch), batch);   // it did not land
        _unsure = null;
        _inflight = batch;
      }
      addInto(state.days, batch);
      _run.to = to;
      const i = state.runs.findIndex((r) => r.id === _run.id);
      if (i >= 0) state.runs[i] = { ..._run }; else state.runs.push({ ..._run });
      state.savedAt = iso(now);
      prune(state, now);
      writing = true;
      await io.write({ about: 'Monday call meter: attempts per Monday day (UTC), per label and outcome. Numbers and labels only.', version: 1, savedAt: state.savedAt, days: state.days, runs: state.runs }, etag);
      _base = state;
      _loaded = true;
      _lastOk = now;
      if (_fails) io.log('[CallMeter] counts saved again');
      _fails = 0;
    } catch (err) {
      // Kept in memory; the next save adds them. A write refused for a clash (412/409) wrote nothing; any other
      // failed write may have landed — kept aside until the next read says which.
      if (writing && !(err && err.conflict)) _unsure = { to, batch };
      else addInto(_pending, batch);
      _fails += 1;
      if (_fails === 1 || _fails % 6 === 0) io.warn(`[CallMeter] counts not saved (${safeErr(err)}) — kept in memory, tried again in 10 minutes`);
    } finally {
      _inflight = null;
    }
  })().finally(() => { _saving = null; arm(); });
  return _saving;
}

let _stopShared = false;  // the questionnaire's SIGTERM handler saves the counts (saveOnStop) before it ends the process

/**
 * The questionnaire's SIGTERM handler (htmlQuestionnaireService, only when running as server.js) ends the process
 * with process.exit as soon as its own flush is done — a second SIGTERM listener here would be cut off mid-save.
 * So that handler saves the counts itself (after its flush, so the flush's own Monday writes are in them) and says
 * so here; the meter's own stop hook then does nothing. Off: a flag, nothing else.
 */
function shareStop() { _stopShared = true; }

/** The last save, bounded at 3 s. Off: an already-settled promise, nothing else. Never rejects. */
function saveOnStop() {
  if (!isCounting()) return Promise.resolve();
  return Promise.race([save().catch(() => {}), new Promise((r) => io.setTimer(r, STOP_SAVE_MS))]).catch(() => {});
}

/** Boot (server.js, once listening): read the file back and say when the process stops. Off: nothing. */
function start() {
  if (!isCounting() || _started) return;
  _started = true;
  ensureRun();
  io.log('[CallMeter] counting Monday calls (MONDAY_CALL_METER=count)');
  io.onStop(() => (_stopShared ? null : saveOnStop()));
  Promise.resolve().then(() => io.read()).then((got) => {
    if (!_loaded) { _base = sanitize(got ? got.data : null); _loaded = true; }
  }, (err) => {
    if (err && err.corrupt) { if (!_loaded) { _base = sanitize(null); _loaded = true; } return; }
    io.warn(`[CallMeter] the counts file could not be read (${safeErr(err)}) — counting goes on; the next save tries again`);
  }).finally(() => arm());
}

// ─── What the numbers page shows ───────────────────────────────────────────

/** Stretches of the last 14 days no counting process covered (from the first day anything was counted). */
function gapsOf(runs, now) {
  const firstDay = dayStart(dayKey(now - (KEEP_DAYS - 1) * DAY_MS));
  const spans = runs.map((r) => [Math.max(Date.parse(r.from), firstDay), Math.min(Date.parse(r.to), now)])
    .filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0]);
  if (!spans.length) return [];
  const gaps = [];
  let cursor = Math.max(firstDay, dayStart(dayKey(spans[0][0])));
  for (const [a, b] of spans) {
    if (a - cursor >= GAP_MIN_MS) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (now - cursor >= GAP_MIN_MS) gaps.push([cursor, now]);
  return gaps;
}

function snapshot() {
  const now = io.now();
  const days = {};
  addInto(days, _base && _base.days);
  addInto(days, _inflight);
  addInto(days, _unsure && _unsure.batch);
  addInto(days, _pending);
  const runs = [...((_base && _base.runs) || []).filter((r) => !_run || r.id !== _run.id)];
  if (_run) runs.push({ id: _run.id, from: _run.from, to: iso(now) });
  const state = prune({ days, runs }, now);
  const gaps = gapsOf(state.runs, now);
  const out = [];
  for (const day of Object.keys(state.days).sort().reverse()) {
    const ds = dayStart(day);
    const de = ds + DAY_MS;
    const gapMs = gaps.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, de) - Math.max(a, ds)), 0);
    const totals = { total: 0, retries: 0 };
    for (const o of OUTCOMES) totals[o] = 0;
    const labels = Object.entries(state.days[day]).map(([label, c]) => {
      const row = { label, total: 0, retries: c.retries || 0 };
      for (const o of OUTCOMES) { row[o] = c[o] || 0; row.total += row[o]; totals[o] += row[o]; }
      totals.total += row.total;
      totals.retries += row.retries;
      return row;
    }).sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1));
    out.push({ day, ...totals, gapMinutes: Math.round(gapMs / 60000), labels });
  }
  return {
    mode: mode(),
    now: iso(now),
    savedAt: (_base && _base.savedAt) || null,
    loadedFromFile: _loaded,
    saveFailing: _fails > 0,
    countingSince: _run ? _run.from : null,
    outcomes: [...OUTCOMES],
    days: out,
    gaps: gaps.map(([a, b]) => ({ from: iso(a), to: iso(b), minutes: Math.round((b - a) / 60000) })),
  };
}

/** Test hook: forget everything (no file is touched). */
function _reset() {
  if (_timer) io.clearTimer(_timer);
  _pending = {}; _inflight = null; _unsure = null; _base = null; _loaded = false; _run = null; _timer = null;
  _saving = null; _lastTry = 0; _lastOk = 0; _fails = 0; _started = false; _stopShared = false;
}

module.exports = {
  FILE_PATH, OUTCOMES, SAVE_EVERY_MS, KEEP_DAYS, OTHER,
  mode, isCounting, jobFn, middleware, countAttempt, outcomeOfData, outcomeOfError, isDailyLimitError, isRateError,
  start, save, snapshot, shareStop, saveOnStop,
  // for tests
  io, jobName, jobLabel, routeLabel, cleanLabel, sanitize, gapsOf, dayKey, currentLabel, _als, _reset,
};
