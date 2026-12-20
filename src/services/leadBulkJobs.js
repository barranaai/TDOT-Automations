'use strict';

/**
 * Bulk changes: the queue, the runner, Stop, Stop all, Undo, boot, the runner tick, the 30-day clean-up, the owed team
 * email and the SIGTERM hook (design v4 §3-§10; owner answers v4 Q1-Q7, 12-19).
 *
 *   start / stop / stopAll / undo / status     what the routes call (leadsPortalBulkRoutes.js)
 *   boot()      server.js listen: reads the files (0 Monday calls), closes stale runs, sends an owed email, starts the
 *               60 s runner tick. Starts no run itself (the first tick does: Q1 = A waiting runs, Q2 = A cut-off Undo)
 *   tick()      60 s, unref'd: closes stale runs, resumes paused Undo, starts the queue head
 *   cleanup()   hourly from the scheduler, acts at 3 a.m. Toronto: deletes run files 30 days after their end (recycle bin)
 *
 * One run at a time (order[0]). Leads one by one, never in parallel, at least 400 ms between Monday calls, each call
 * ONE send (retries = 0), under the meter label 'leads-bulk' ('leads-bulk-undo' for Undo). The run file is saved with
 * the lead's intent (before / after + the calls) BEFORE its Monday write. Log lines: run id, lead id and a code only.
 */

const crypto = require('crypto');
const R = require('./leadBulkRules');
const store = require('./leadBulkStore');
const M = require('./leadBulkMonday');
const W = require('../../config/leadsPortalWords');

const PACE_MS = 400;
const LOCK_WAIT_MS = 5000;
const HEARTBEAT_MS = 60 * 1000;
const STALE_MS = 5 * 60 * 1000;
const TICK_MS = 60 * 1000;
const SAVE_CAP_MS = 8000;
const CACHE_MS = 10 * 1000;
const FAILS_IN_A_ROW = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 30 * DAY_MS;
const KEEP_UNENDED_MS = 31 * DAY_MS;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const s = (v) => String(v == null ? '' : v).trim();
const esc = (v) => String(v == null ? '' : v).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

/** Everything outside this file, behind one seam (tests replace it: fake clock, fake Monday, fake drive). */
const io = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t && t.unref) t.unref(); }),
  lock: (id, ms, fn) => require('./leadMutex').withLeadLockOrSkip(id, ms, fn),
  copy: () => require('./leadSnapshot').copyForJobs(),
  patchLead: (id, fields) => { try { require('./leadSnapshot').patchLead(id, fields); } catch (_) { /* the copy is a convenience */ } },
  markStale: () => { try { require('./consultantPortalService').markLeadsQueueStale(); } catch (_) { /* idem */ } },
  snapshot: () => require('./mondayCallMeter').snapshot(),
  als: () => require('./mondayCallMeter')._als,
  runInBackground: (fn) => require('./leadSnapshot').runInBackground(fn),
  env: () => process.env,
  newLookOn: () => require('./leadsNewLook').mode() !== 'off',
  closeOn: () => require('./leadPlanGate').closeOn(),
  followUpRequired: () => require('../../config/outcomes').followUpDateRequired(),
  roster: () => require('../../config/portalStaff').staffRoster(),
  rosterNameFor: (n) => require('../../config/portalStaff').rosterNameFor(n),
  onRoster: (n) => require('../../config/portalStaff').onRoster(n),
  leadBoardId: () => String(require('../../config/monday').leadBoardId || ''),
  teamEmails: () => String(process.env.STAFF_OUTCOME_NOTIFY_EMAILS || '').split(',').map((x) => x.trim()).filter(Boolean),
  sendEmail: (a) => require('./microsoftMailService').sendEmail(a),
  isTorontoHour: (h, ms) => require('./needsAttentionService').isTorontoHour(h, ms),
  torontoToday: (ms) => require('./leadPlanRules').torontoToday(ms),
  torontoTime: (ms) => require('../utils/torontoTime').torontoTime(ms),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t && t.unref) t.unref(); return t; },
  clearInterval: (t) => clearInterval(t),
  onSigterm: (fn) => process.prependOnceListener('SIGTERM', fn),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

function fresh() {
  return {
    ready: false, booting: null, broken: false, sigterm: false, sigHooked: false,
    stopAllMem: false, stopAsked: new Set(), controlEtag: '', queueEtag: '',
    runnerId: process.pid + ':' + crypto.randomBytes(4).toString('hex'),
    running: false, active: '', reasons: new Map(), cache: new Map(), cacheAt: 0,
    mondayLimitDay: '', lastCallAt: 0, timer: null,
  };
}
let st = fresh();

const nowIso = () => new Date(io.now()).toISOString();
const today = () => R.dayKey(io.now());
const isOpenStatus = (x) => x === 'waiting' || x === 'running' || x === 'paused';
const ms = (iso) => { const t = Date.parse(s(iso)); return Number.isNaN(t) ? 0 : t; };

// ── Small helpers ────────────────────────────────────────────────────────────

function remember(run) { if (run && run.id) st.cache.set(String(run.id), run); }
async function getRun(id) {
  const got = await store.readRun(id);
  if (got) remember(got.data);
  return got;
}
// SINGLE INSTANCE (owner 12-20: Render runs 1 instance). The bulk call count below and the Monday meter snapshot are
// this process's own memory; with more than one instance each would count only its own calls and the daily budget
// could be passed. No multi-instance logic is built — scaling out needs a shared counter first.
function filesCallsToday() {
  const d = today();
  let n = 0;
  for (const run of st.cache.values()) if (run.kind !== 'undo' && run.calls && Number.isFinite(run.calls[d])) n += run.calls[d];
  return n;
}
async function gateNow(cost) {
  let snap = null;
  try { snap = io.snapshot(); } catch (_) { snap = null; }
  return R.gate({ env: io.env(), snap, stopAllOn: st.stopAllMem, filesCallsToday: filesCallsToday(), cost, now: io.now(), newLookOn: io.newLookOn() });
}
function withCap(p, capMs) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => { const e = new Error('slow'); e.slow = true; rej(e); }, capMs); if (t.unref) t.unref(); })])
    .finally(() => clearTimeout(t));
}
/** One Monday call, at least 400 ms after the last one. */
async function mondayCall(fn) {
  const wait = st.lastCallAt + PACE_MS - io.now();
  if (wait > 0) await io.sleep(wait);
  try { return await fn(); } finally { st.lastCallAt = io.now(); }
}
function dayText(iso) {
  const d = io.torontoToday(ms(iso) || io.now());
  return Number(d.slice(8, 10)) + ' ' + MONTHS[Number(d.slice(5, 7)) - 1];
}
function longDay(iso) {
  const d = io.torontoToday(ms(iso) || io.now());
  return Number(d.slice(8, 10)) + ' ' + MONTHS[Number(d.slice(5, 7)) - 1] + ' ' + d.slice(0, 4);
}
function leadOf(id) {
  const c = io.copy();
  return ((c && c.leads) || []).find((l) => l && String(l.id) === String(id)) || null;
}
function nameOf(id) { const l = leadOf(id); return s(l && (l.fullName || l.name)) || '—'; }
function heldWord(code) {
  const c = s(code);
  if (c.indexOf('dl:') === 0) {
    const d = c.slice(3);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? W.HELD.dl + ' ' + Number(d.slice(8, 10)) + ' ' + MONTHS[Number(d.slice(5, 7)) - 1] + ' ' + d.slice(0, 4) : W.HELD.dl;
  }
  return W.HELD[c] || '';
}
function catWord(id) { return require('../../config/leadCategoryWords').DEMO[id] || ''; }

// ── Control and queue re-read (before every Monday write: §5) ───────────────

async function refreshControlQueue() {
  if (await store.changed(store.CONTROL, st.controlEtag)) {
    const c = await store.readControl();
    st.controlEtag = c.etag; st.stopAllMem = !!c.data.stopAll.on;
  }
  if (await store.changed(store.QUEUE, st.queueEtag)) {
    const q = await store.readQueue();
    st.queueEtag = q.etag;
    for (const id of q.data.stopAsked) st.stopAsked.add(String(id));
  }
}

// ── Starting a run (§4) ──────────────────────────────────────────────────────

function newId() { return io.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'); }

/**
 * @param {{actor:{name,email}, request:object}} a
 * @returns {Promise<{status:number, body:object}>}
 */
async function start({ actor, request }) {
  if (!st.ready) return { status: 409, body: { code: 'not-ready', error: W.BK_NOT_READY } };
  const email = s(actor && actor.email).toLowerCase();
  const v = R.validateRequest(request, io.roster());
  if (!v.ok) return { status: 400, body: { code: v.code, error: v.code === 'too-short' ? W.CL_REASON_SHORT : v.code === 'too-long' ? W.CL_REASON_LONG : W.BK_START_FAILED } };
  // One run never holds more leads than a whole day's bulk budget can reach (review fix: bounded run files).
  const cap = R.perRunCap(io.env(), v.kind);   // floor(daily / cost per lead): 250 at the default 500, cost 2
  if (cap != null && v.leads.length > cap) {
    return { status: 400, body: { code: 'too-many', max: cap, error: W.BK_TOO_MANY } };
  }
  const refused = await gateNow(R.costOf(v.kind));
  if (refused) return { status: 409, body: { code: 'refused', why: refused, error: W.BK_REFUSED[refused] } };
  let q;
  try { q = await store.readQueue(); } catch (_) { return { status: 503, body: { code: 'storage', error: W.BK_START_FAILED } }; }
  for (const id of q.data.order) {
    const run = st.cache.get(String(id)) || ((await getRun(id).catch(() => null)) || {}).data;
    if (run && run.kind !== 'undo' && s(run.byEmail).toLowerCase() === email && (run.status === 'waiting' || run.status === 'running')) {
      return { status: 409, body: { code: 'yours', run: summaryOf(run, email) } };
    }
  }
  const by = io.rosterNameFor(actor && actor.name) || s(actor && actor.name);
  const run = {
    v: 1, id: newId(), kind: v.kind, undoOf: '', params: v.params, byName: by, byEmail: email,
    createdAt: nowIso(), startedAt: '', endedAt: '', status: 'waiting', stopCode: '', refused: '', runner: '', heartbeatAt: '',
    calls: {}, email: { state: 'none', lines: [] },
    // classify only: the typed reason, kept on file until the run ends so a waiting run survives a restart (owner 12-20)
    reason: v.reason || '',
    leads: v.leads.map((l) => ({ id: l.id, seenRev: l.seenRev, ownerSeen: l.ownerSeen, st: 'todo' })),
  };
  try {
    await store.createRun(run);
    if (v.reason) st.reasons.set(run.id, v.reason);
    remember(run);
    await store.mutateQueue((qq) => { qq.order.push(run.id); });
  } catch (err) {
    io.warn(`[LeadBulk] run ${run.id}: could not be started (storage)`);
    return { status: 503, body: { code: 'storage', error: W.BK_START_FAILED } };
  }
  io.log(`[LeadBulk] run ${run.id}: ${run.kind}, ${run.leads.length} leads, waiting`);
  ensureTimer();
  kick();
  return { status: 202, body: { run: summaryOf(run, email) } };
}

// ── The queue runner (§4, §6) ────────────────────────────────────────────────

/** Start the queue head in the background (the end of a run and the runner tick call this; never a status call). */
function kick() {
  if (st.running || st.sigterm || !st.ready) return st.kicked || Promise.resolve();
  st.kicked = io.runInBackground(() => runQueue()).catch((err) => io.warn(`[LeadBulk] runner failed: ${err && err.message}`));
  return st.kicked;
}

async function runQueue() {
  if (st.running) return;
  st.running = true;
  try {
    for (let guard = 0; guard < 1000 && !st.sigterm; guard++) {
      let q;
      try { q = await store.readQueue(); st.queueEtag = q.etag; } catch (_) { return; }
      for (const id of q.data.stopAsked) st.stopAsked.add(String(id));
      const headId = q.data.order[0];
      if (!headId) return;
      let got;
      try { got = await getRun(headId); } catch (err) { if (err && err.corrupt) { await dropFromQueue(headId); continue; } return; }
      if (!got) { await dropFromQueue(headId); continue; }
      const run = got.data;
      if (run.status === 'done' || run.status === 'stopped') { await dropFromQueue(run.id); continue; }
      if (run.status === 'running') {
        if (io.now() - ms(run.heartbeatAt) < STALE_MS) return;   // another process holds it
        await closeStale(run, got.etag);
        continue;
      }
      if (run.status === 'paused' && !undoResumable(run)) { await dropFromQueue(run.id); continue; }
      const etag = await claim(run, got.etag);
      if (!etag) return;
      await execRun(run, etag);
    }
  } finally {
    st.running = false;
    st.active = '';
  }
}

async function dropFromQueue(id) {
  try { const w = await store.mutateQueue((q) => { const i = q.order.indexOf(String(id)); if (i < 0) return false; q.order.splice(i, 1); }); st.queueEtag = w.etag; } catch (_) { /* the next tick tries again */ }
}

async function claim(run, etag) {
  run.status = 'running'; run.stopCode = ''; run.runner = st.runnerId; run.heartbeatAt = nowIso();
  if (!run.startedAt) run.startedAt = nowIso();
  try { const e = await store.writeRun(run, etag); remember(run); return e; }
  catch (err) { st.cache.delete(run.id); return null; }   // another process has it (or the file could not be written)
}

/** A run whose heartbeat is older than 5 min: change runs are closed as 'restart' (never run again by themselves);
 *  Undo goes back to waiting at the front (Q2 = A). Any process may do this. */
async function closeStale(run, etag) {
  if (run.kind === 'undo') {
    run.status = 'waiting'; run.runner = '';
    try { await store.writeRun(run, etag); remember(run); } catch (_) { return; }
    io.log(`[LeadBulk] run ${run.id}: undo cut off by a restart, carries on`);
    return;
  }
  for (const l of run.leads) { if (l.st === 'intent') l.st = 'unconfirmed'; else if (l.st === 'todo') l.st = 'left'; }
  run.status = 'stopped'; run.stopCode = 'restart'; run.endedAt = nowIso(); run.runner = ''; run.reason = '';   // cut off mid-way: never again
  if (run.kind === 'ncsf' && run.email.state === 'none' && run.leads.some((l) => l.st === 'written' || l.st === 'unconfirmed')) run.email = { state: 'owed', lines: run.leads.filter((l) => l.st === 'written' || l.st === 'unconfirmed').map((l) => l.id) };
  let e2;
  try { e2 = await store.writeRun(run, etag); remember(run); } catch (_) { return; }
  io.log(`[LeadBulk] run ${run.id}: closed (restart)`);
  await dropFromQueue(run.id);
  await sendOwed(run, e2);
}

/** Only the two pauses v4 allows come back by themselves (§3, §7): Stop all once it is off, Monday's daily limit once
 *  the UTC day has changed. Anything else never resumes on its own (review fix: no retry loop outside the budget). */
function undoResumable(run) {
  if (st.stopAllMem) return false;
  if (run.stopCode === 'monday-limit') return st.mondayLimitDay !== today();
  return run.stopCode === 'stop-all';
}

async function execRun(run, etag) {
  st.active = run.id;
  const label = run.kind === 'undo' ? R.UNDO_LABEL : R.BULK_LABEL;
  const als = io.als();
  const go = () => (run.kind === 'undo' ? execUndo(run, etag) : execChange(run, etag));
  return als ? als.run({ label }, go) : go();
}

/** The runner's own file: saved over its version only. → true, or the stop code ('lost-claim' | 'storage'). */
function saver(run, ctx) {
  return async () => {
    try { ctx.etag = await withCap(store.writeRun(run, ctx.etag), SAVE_CAP_MS); remember(run); return true; }
    catch (err) { return err && err.conflict ? 'lost-claim' : 'storage'; }
  };
}

async function finish(run, ctx, status, code) {
  if (status !== 'paused' && run.reason) run.reason = '';   // the typed reason leaves the file when the run ends
  st.reasons.delete(run.id);
  run.status = status; run.stopCode = code || ''; run.runner = status === 'paused' ? '' : run.runner;
  if (status !== 'paused') run.endedAt = nowIso();
  if (run.kind === 'ncsf' && run.email.state === 'none') {
    const ids = run.leads.filter((l) => l.st === 'written' || l.st === 'unconfirmed').map((l) => l.id);
    if (ids.length) run.email = { state: 'owed', lines: ids };
  }
  const ok = await ctx.save();
  if (ok !== true) { io.warn(`[LeadBulk] run ${run.id}: end not saved (${ok})`); return; }
  io.log(`[LeadBulk] run ${run.id}: ${status}${code ? ' (' + code + ')' : ''}`);
  st.stopAsked.delete(run.id);
  await dropFromQueue(run.id);
  if (run.kind === 'undo' && status === 'paused') ensureTimer();
  await sendOwed(run, ctx.etag, ctx);
}

/** The owed team email (WORDS 5): only while the new page is on and Stop all is off; owed -> sent after Graph took it. */
async function sendOwed(run, etag, ctx) {
  if (!run.email || run.email.state !== 'owed') return;
  if (!io.newLookOn() || st.stopAllMem) return;
  const to = io.teamEmails();
  const rows = run.email.lines.map((id) => { const l = leadOf(id) || {}; return { name: s(l.fullName || l.name) || '—', caseType: s(l.confirmedCaseType || l.caseTypeInterest) }; });
  const mail = R.ncsfEmail({ byName: run.byName, rows, dayText: dayText(run.endedAt || run.startedAt) });
  try {
    if (to.length) { await io.sendEmail({ to, subject: mail.subject, html: mail.html }); run.email.state = 'sent'; }
    else { run.email.state = 'no-recipients'; io.warn(`[LeadBulk] run ${run.id}: team email not sent (no recipients set)`); }
  } catch (err) {
    run.email.state = 'failed';
    io.warn(`[LeadBulk] run ${run.id}: team email failed`);
  }
  try {
    if (ctx) await ctx.save(); else { await store.writeRun(run, etag); remember(run); }
  } catch (_) { /* a crash here may send twice (accepted, design v4 §10) */ }
}

// ── A change run ─────────────────────────────────────────────────────────────

async function execChange(run, etag) {
  const ctx = { etag, fails: 0 };
  ctx.save = saver(run, ctx);
  const cost = R.costOf(run.kind);
  const reason = st.reasons.get(run.id) || s(run.reason);   // memory, else the run file (a restart before it began)
  if (st.stopAsked.has(run.id)) return finish(run, ctx, 'stopped', 'user-stop');
  if (R.CLASSIFY_KINDS.includes(run.kind) && !reason) return finish(run, ctx, 'stopped', 'restart');   // an old file with no reason
  const refused = await gateNow(cost);
  if (refused) { run.refused = refused === 'limit' ? 'limit' : refused; return finish(run, ctx, 'stopped', refused === 'limit' ? 'daily-limit' : refused); }
  const by = run.byName;
  const byOnRoster = io.onRoster(by);
  const later = [];
  const list = run.leads.filter((l) => l.st === 'todo');
  for (let i = 0; i < list.length + later.length; i++) {
    const retry = i >= list.length;
    const entry = retry ? later[i - list.length] : list[i];
    const r = await changeOne(run, ctx, entry, { retry, cost, reason, by, byOnRoster });
    if (r === 'halt') return undefined;
    if (r === 'busy') { later.push(entry); continue; }
    if (r && r.stop) {
      if (r.nosave) { io.warn(`[LeadBulk] run ${run.id}: stopped (${r.stop})`); return undefined; }
      return finish(run, ctx, 'stopped', r.stop);
    }
  }
  return finish(run, ctx, 'done', '');
}

async function changeOne(run, ctx, entry, o) {
  // 1. memory checks
  if (st.sigterm) return 'halt';
  if (st.stopAsked.has(run.id)) return { stop: 'user-stop' };
  if (st.stopAllMem) return { stop: 'stop-all' };
  // 2. control.json and queue.json (fail closed)
  try { await refreshControlQueue(); } catch (_) { return { stop: 'storage' }; }
  if (st.stopAsked.has(run.id)) return { stop: 'user-stop' };
  if (st.stopAllMem) return { stop: 'stop-all' };
  // 3. the budget for this lead
  const refused = await gateNow(o.cost);
  if (refused) { if (refused === 'limit') run.refusedMid = 'limit'; return { stop: refused === 'limit' ? 'daily-limit' : refused }; }
  // 4. heartbeat
  if (io.now() - ms(run.heartbeatAt) > HEARTBEAT_MS) {
    run.heartbeatAt = nowIso();
    const ok = await ctx.save();
    if (ok !== true) return { stop: ok, nosave: true };
  }
  // 5-9. the lead's lock, the fresh read, intent, the write
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await io.lock(entry.id, LOCK_WAIT_MS, () => changeInLock(run, ctx, entry, o, attempt));
    if (res && res.busy) {
      if (!o.retry) return 'busy';
      entry.st = 'busy'; entry.at = nowIso();
      const ok = await ctx.save();
      return ok === true ? null : { stop: ok, nosave: true };
    }
    if (res === 'halt') return 'halt';
    if (res && res.again) {
      await io.sleep((res.wait || 0) * 1000);
      if (st.sigterm) return 'halt';
      if (st.stopAsked.has(run.id)) return { stop: 'user-stop' };
      if (st.stopAllMem) return { stop: 'stop-all' };
      continue;
    }
    if (res && res.stop && res.nosave) return res;
    // after the lock: New & unreviewed posts its one note (decision 33)
    let stop = res && res.stop;
    if (entry.st === 'written' && run.kind === 'unreviewed') {
      const pre = await ctx.save();   // 'written' is on file before the note goes out (review fix)
      if (pre !== true) return { stop: pre, nosave: true };
      const day = longDay(entry.at);
      const n = await mondayCall(() => M.postNoteOnce(entry.id, esc(W.NONE_NOTE_A + o.by + (day ? W.NCSF_NOTE_ON + day : '') + W.NONE_NOTE_B)));
      if (n === 'daily-limit') { st.mondayLimitDay = today(); stop = stop || 'monday-limit'; }
      else if (n === true) entry.noteSent = true;
    }
    const ok = await ctx.save();
    if (ok !== true) return { stop: ok, nosave: true };
    return stop ? { stop } : null;
  }
  return null;
}

function addCalls(run, n) { const d = today(); run.calls[d] = (run.calls[d] || 0) + n; }

/** Inside the lead's lock. → 'halt' | { again, wait } | { stop, nosave? } | {} */
async function changeInLock(run, ctx, entry, o, attempt) {
  if (st.sigterm) return 'halt';
  let got;
  try { got = await mondayCall(() => M.getLeadOnce(entry.id)); }
  catch (err) {
    addCalls(run, R.READ_COST);
    if (err.bulk === 'daily-limit') { st.mondayLimitDay = today(); return { stop: 'monday-limit' }; }
    if (err.bulk === 'rate' && attempt === 0) return { again: true, wait: (err.retryAfter || 0) + 1 };
    entry.st = 'failed'; entry.at = nowIso();
    ctx.fails += 1;
    return ctx.fails >= FAILS_IN_A_ROW ? { stop: 'monday-down' } : {};
  }
  const nowMs = io.now();
  const c = R.checkLead({
    kind: run.kind, params: run.params, reason: o.reason, entry, got, leadBoardId: io.leadBoardId(), today: io.torontoToday(nowMs),
    at: new Date(nowMs).toISOString(), closeOn: io.closeOn(), by: o.by, byOnRoster: o.byOnRoster, roster: io.roster(), followUpRequired: io.followUpRequired(),
  });
  if (c.code !== 'ok') {
    addCalls(run, R.READ_COST);
    entry.st = c.code === 'closed' ? 'not-open' : c.code === 'stale' ? 'skipped' : c.code;
    entry.at = c.at || nowIso();
    if (c.by !== undefined) entry.by = c.by;
    if (c.heldWhy) entry.heldWhy = c.heldWhy;
    if (c.home) entry.home = c.home;
    ctx.fails = 0;
    io.log(`[LeadBulk] run ${run.id}: lead ${entry.id} ${entry.st}`);
    return {};
  }
  // 7. intent first
  entry.st = 'intent'; entry.before = c.before; entry.after = c.after; entry.at = nowIso();
  addCalls(run, o.cost);
  const saved = await ctx.save();
  if (saved !== true) return { stop: saved, nosave: true };
  if (st.sigterm) { entry.st = 'left'; await ctx.save(); return 'halt'; }   // nothing was sent: not 'may have been changed'
  // 8. ONE write
  try {
    await mondayCall(() => M.updateLeadOnce(entry.id, c.fields, { clearKeys: c.clearKeys }));
    entry.st = 'written';
    const patch = { ...c.fields };
    for (const k of c.clearKeys) patch[k] = '';
    io.patchLead(entry.id, patch);
    io.markStale();
    ctx.fails = 0;
  } catch (err) {
    if (err.unconfirmed || err.bulk === 'no-answer') { entry.st = 'unconfirmed'; io.markStale(); return {}; }
    if (err.bulk === 'daily-limit') { entry.st = 'failed'; st.mondayLimitDay = today(); return { stop: 'monday-limit' }; }
    if (err.bulk === 'rate' && attempt === 0) { entry.st = 'todo'; return { again: true, wait: (err.retryAfter || 0) + 1 }; }
    entry.st = 'failed';
    ctx.fails += 1;
    if (ctx.fails >= FAILS_IN_A_ROW) return { stop: 'monday-down' };
  }
  io.log(`[LeadBulk] run ${run.id}: lead ${entry.id} ${entry.st}`);
  return {};
}

// ── Undo (§7) ────────────────────────────────────────────────────────────────

async function execUndo(run, etag) {
  const ctx = { etag, fails: 0 };
  ctx.save = saver(run, ctx);
  const later = [];
  const list = run.leads.filter((l) => l.st !== 'restored' && l.st !== 'left' && l.st !== 'gone');
  for (let i = 0; i < list.length + later.length; i++) {
    const retry = i >= list.length;
    const entry = retry ? later[i - list.length] : list[i];
    const r = await undoOne(run, ctx, entry, retry);
    if (r === 'halt') return undefined;
    if (r === 'busy') { later.push(entry); continue; }
    if (r && r.pause) {
      if (r.nosave) return undefined;
      // v4 §7: an Undo pauses only for Stop all or Monday's daily limit; Monday down / storage end it (press Undo again).
      return (r.pause === 'stop-all' || r.pause === 'monday-limit') ? finish(run, ctx, 'paused', r.pause) : finish(run, ctx, 'stopped', r.pause);
    }
  }
  return finish(run, ctx, 'done', '');
}

async function undoOne(run, ctx, entry, retry) {
  if (st.sigterm) return 'halt';
  if (st.stopAllMem) return { pause: 'stop-all' };
  try { await refreshControlQueue(); } catch (_) { return { pause: 'storage' }; }
  if (st.stopAllMem) return { pause: 'stop-all' };
  if (R.undoGate({ stopAllOn: st.stopAllMem, mondayLimitDay: st.mondayLimitDay, now: io.now() })) return { pause: 'monday-limit' };
  if (io.now() - ms(run.heartbeatAt) > HEARTBEAT_MS) {
    run.heartbeatAt = nowIso();
    const ok = await ctx.save();
    if (ok !== true) return { pause: ok, nosave: true };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await io.lock(entry.id, LOCK_WAIT_MS, () => undoInLock(run, ctx, entry, attempt));
    if (res && res.busy) {
      if (!retry) return 'busy';
      entry.st = 'busy';
      const ok = await ctx.save();
      return ok === true ? null : { pause: ok, nosave: true };
    }
    if (res === 'halt') return 'halt';
    if (res && res.again) {
      await io.sleep((res.wait || 0) * 1000);
      if (st.sigterm) return 'halt';
      if (st.stopAllMem) return { pause: 'stop-all' };
      continue;
    }
    if (res && res.pause && res.nosave) return res;
    let pause = res && res.pause;
    if (res && res.wrote && entry.st === 'restored') {
      const day = longDay(nowIso());
      const n = await mondayCall(() => M.postNoteOnce(entry.id, esc(W.BK_UNDO_NOTE_A + run.byName + W.BK_UNDO_NOTE_B + day + W.BK_UNDO_NOTE_C)));
      if (n === 'daily-limit') { st.mondayLimitDay = today(); pause = pause || 'monday-limit'; }
    }
    const ok = await ctx.save();
    if (ok !== true) return { pause: ok, nosave: true };
    return pause ? { pause } : null;
  }
  return null;
}

async function undoInLock(run, ctx, entry, attempt) {
  if (st.sigterm) return 'halt';
  let got;
  try { got = await mondayCall(() => M.getLeadOnce(entry.id)); }
  catch (err) {
    addCalls(run, R.READ_COST);
    if (err.bulk === 'daily-limit') { st.mondayLimitDay = today(); return { pause: 'monday-limit' }; }
    if (err.bulk === 'rate' && attempt === 0) return { again: true, wait: (err.retryAfter || 0) + 1 };
    entry.st = 'failed'; ctx.fails += 1;
    return ctx.fails >= FAILS_IN_A_ROW ? { pause: 'monday-down' } : {};
  }
  addCalls(run, R.READ_COST);
  if (!got || !got.lead || s(got.boardId) !== io.leadBoardId()) { entry.st = 'gone'; return {}; }
  const verdict = R.undoCheck(entry, got.lead);
  if (verdict !== 'restore') { entry.st = verdict; ctx.fails = 0; io.log(`[LeadBulk] run ${run.id}: lead ${entry.id} ${verdict}`); return {}; }
  const w = R.undoWrite(entry, got.lead);
  entry.st = 'intent';
  addCalls(run, 2);
  const saved = await ctx.save();
  if (saved !== true) return { pause: saved, nosave: true };
  if (st.sigterm) return 'halt';
  try {
    await mondayCall(() => M.updateLeadOnce(entry.id, w.fields, { clearKeys: w.clearKeys }));
    entry.st = 'restored';
    const patch = { ...w.fields };
    for (const k of w.clearKeys) patch[k] = '';
    io.patchLead(entry.id, patch);
    io.markStale();
    ctx.fails = 0;
    io.log(`[LeadBulk] run ${run.id}: lead ${entry.id} restored`);
    return { wrote: true };
  } catch (err) {
    if (err.unconfirmed || err.bulk === 'no-answer') { entry.st = 'unconfirmed'; io.markStale(); return {}; }
    if (err.bulk === 'daily-limit') { entry.st = 'todo'; st.mondayLimitDay = today(); return { pause: 'monday-limit' }; }
    if (err.bulk === 'rate' && attempt === 0) { entry.st = 'todo'; return { again: true, wait: (err.retryAfter || 0) + 1 }; }
    entry.st = 'failed'; ctx.fails += 1;
    return ctx.fails >= FAILS_IN_A_ROW ? { pause: 'monday-down' } : {};
  }
}

/** Undo pressed (the run's own person, within 30 days; bulk runs only). */
async function undo({ actor, runId }) {
  if (!st.ready) return { status: 409, body: { code: 'not-ready', error: W.BK_NOT_READY } };
  const email = s(actor && actor.email).toLowerCase();
  let got;
  try { got = await getRun(runId); } catch (_) { return { status: 503, body: { code: 'storage', error: W.BK_START_FAILED } }; }
  if (!got) return { status: 404, body: { code: 'gone' } };
  const orig = got.data;
  const why = R.canUndo(orig, email, io.now());
  if (why === 'too-old') return { status: 409, body: { code: 'too-old', error: W.BK_UNDO_TOO_OLD } };
  if (why) return { status: 409, body: { code: why } };
  // An Undo of it already: open -> that one; done -> a new one only for the leads it did not settle (idempotent).
  const mine = [...st.cache.values()].filter((r) => r.kind === 'undo' && r.undoOf === orig.id).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const lastUndo = mine[0];
  if (lastUndo && isOpenStatus(lastUndo.status)) return { status: 200, body: { run: summaryOf(lastUndo, email) } };
  const settled = new Set();
  for (const u of mine) for (const l of u.leads) if (l.st === 'restored' || l.st === 'left' || l.st === 'gone') settled.add(String(l.id));
  const leads = orig.leads.filter((l) => ['written', 'unconfirmed', 'intent'].includes(l.st) && l.before && l.after && !settled.has(String(l.id)))
    .map((l) => ({ id: l.id, st: 'todo', before: l.before, after: l.after }));
  if (!leads.length) return { status: 200, body: { run: lastUndo ? summaryOf(lastUndo, email) : summaryOf(orig, email) } };
  const run = {
    v: 1, id: newId(), kind: 'undo', undoOf: orig.id, params: {}, byName: orig.byName, byEmail: email,
    createdAt: nowIso(), startedAt: '', endedAt: '', status: 'waiting', stopCode: '', refused: '', runner: '', heartbeatAt: '',
    calls: {}, email: { state: 'none', lines: [] }, leads,
  };
  try {
    await store.createRun(run);
    remember(run);
    await store.mutateQueue((q) => {
      // Undo goes to the front of the line, behind the run in hand (it starts after it).
      const runningHead = q.order[0] && (st.cache.get(String(q.order[0])) || {}).status === 'running';
      q.order.splice(runningHead ? 1 : 0, 0, run.id);
    });
  } catch (_) { return { status: 503, body: { code: 'storage', error: W.BK_START_FAILED } }; }
  io.log(`[LeadBulk] run ${run.id}: undo of ${orig.id}, ${leads.length} leads, waiting`);
  ensureTimer();
  kick();
  return { status: 202, body: { run: summaryOf(run, email) } };
}

// ── Stop, Stop all (§5) ──────────────────────────────────────────────────────

async function stop({ actor, runId }) {
  const email = s(actor && actor.email).toLowerCase();
  let got;
  try { got = await getRun(runId); } catch (_) { return { status: 503, body: { code: 'storage' } }; }
  if (!got) return { status: 404, body: { code: 'gone' } };
  const run = got.data;
  if (!email || s(run.byEmail).toLowerCase() !== email || run.kind === 'undo') return { status: 403, body: { code: 'who' } };
  if (!(run.status === 'waiting' || run.status === 'running')) return { status: 200, body: { run: summaryOf(run, email) } };
  st.stopAsked.add(run.id);   // memory first
  try { const w = await store.mutateQueue((q) => { if (q.stopAsked.includes(run.id)) return false; q.stopAsked.push(run.id); }); st.queueEtag = w.etag; }
  catch (_) { return { status: 503, body: { code: 'storage' } }; }
  io.log(`[LeadBulk] run ${run.id}: stop asked`);
  return { status: 200, body: { run: summaryOf(run, email) } };
}

async function stopAll({ actor, on }) {
  if (on) {
    st.stopAllMem = true;   // FIRST: this process stops whatever the file write does
    try { const c = await store.setStopAll(true, actor); st.controlEtag = c.etag; }
    catch (_) { return { status: 503, body: { code: 'storage', stopAll: true } }; }
    io.log('[LeadBulk] stop all: on');
    return { status: 200, body: { stopAll: true } };
  }
  try { const c = await store.setStopAll(false, actor); st.controlEtag = c.etag; }
  catch (_) { return { status: 503, body: { code: 'storage', stopAll: st.stopAllMem } }; }
  st.stopAllMem = false;
  io.log('[LeadBulk] stop all: off');
  // Paused Undo runs only go back to the front (12-19); no change run is restarted.
  const paused = [...st.cache.values()].filter((r) => r.kind === 'undo' && r.status === 'paused').map((r) => r.id);
  if (paused.length) {
    try { await store.mutateQueue((q) => { q.order = paused.concat(q.order.filter((id) => !paused.includes(id))); }); } catch (_) { /* the tick tries again */ }
  }
  ensureTimer();
  kick();
  return { status: 200, body: { stopAll: false } };
}

// ── Status (0 Monday calls) ──────────────────────────────────────────────────

function summaryOf(run, email) {
  const order = st.lastOrder || [];
  const head = order.length ? st.cache.get(String(order[0])) : null;
  const undone = [...st.cache.values()].some((r) => r.kind === 'undo' && r.undoOf === run.id);
  const out = R.summarize(run, {
    nameOf, heldWord, catWord, whenOf: (iso) => (ms(iso) ? io.torontoTime(ms(iso)) : ''),
    head: head && head.status === 'running' ? head : (run.status === 'waiting' ? head : null),
    isMine: !!email && s(run.byEmail).toLowerCase() === s(email).toLowerCase(), email, now: io.now(), undone,
  });
  if (run.refused && run.status === 'stopped') out.lines = [W.BK_REFUSED[run.refused] || W.BK_REFUSED['not-set']];
  else if (run.refusedMid === 'limit' && run.status === 'stopped') out.lines.splice(1, 0, W.BK_REFUSED.limit);
  out.undoOf = run.undoOf || '';
  return out;
}

async function refreshCache() {
  if (io.now() - st.cacheAt < CACHE_MS) return;
  st.cacheAt = io.now();
  try {
    const q = await store.readQueue();
    st.lastOrder = q.data.order.slice();
    for (const id of q.data.order) if (String(id) !== st.active) await getRun(id).catch(() => null);
  } catch (_) { /* the cache stays */ }
}

/** The lines for this person: their open runs and their latest ended change run (+ its Undo). */
async function status({ actor }) {
  const email = s(actor && actor.email).toLowerCase();
  if (st.ready) await refreshCache();
  const mineAll = email ? [...st.cache.values()].filter((r) => s(r.byEmail).toLowerCase() === email) : [];
  mineAll.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const pick = [];
  const open = mineAll.filter((r) => isOpenStatus(r.status));
  pick.push(...open);
  const lastEnded = mineAll.find((r) => r.kind !== 'undo' && (r.status === 'done' || r.status === 'stopped') && io.now() - ms(r.endedAt) <= KEEP_MS);
  if (lastEnded && !pick.includes(lastEnded)) pick.push(lastEnded);
  if (lastEnded) for (const u of mineAll) if (u.kind === 'undo' && u.undoOf === lastEnded.id && !pick.includes(u)) { pick.push(u); break; }
  return { ready: st.ready, stopAll: st.stopAllMem, runs: pick.slice(0, 4).map((r) => summaryOf(r, email)) };
}

// ── Boot, tick, SIGTERM (§10) ────────────────────────────────────────────────

function hookSigterm() {
  if (st.sigHooked) return;
  st.sigHooked = true;
  try { io.onSigterm(() => { st.sigterm = true; }); } catch (_) { /* tests */ }
}

function ensureTimer() {
  if (st.timer) return;
  st.timer = io.setInterval(() => { tick().catch(() => {}); }, TICK_MS);
}

/** server.js listen. 0 Monday calls; returns at once when the folder is missing. Never starts a run itself. */
function boot() {
  if (st.booting) return st.booting;
  hookSigterm();
  st.booting = (async () => {
    let ids;
    try { ids = await store.listRunIds(); }
    catch (_) { ensureTimer(); st.booting = null; return { ready: false }; }   // OneDrive not reachable: the tick tries again
    try {
      const c = await store.readControl();
      st.controlEtag = c.etag; st.stopAllMem = !!c.data.stopAll.on;
      if (!ids.length) { st.ready = true; return { ready: true, runs: 0 }; }
      const q = await store.readQueue();
      st.queueEtag = q.etag; st.lastOrder = q.data.order.slice();
      for (const id of q.data.stopAsked) st.stopAsked.add(String(id));
      const got = [];
      for (const id of ids) { const g = await store.readRun(id); if (g) { remember(g.data); got.push(g); } }
      for (const g of got) {
        const run = g.data;
        if (run.status === 'running' && io.now() - ms(run.heartbeatAt) >= STALE_MS) await closeStale(run, g.etag);
      }
      for (const g of got) {
        const run = st.cache.get(g.data.id);
        if (run && run.email && run.email.state === 'owed' && run.status !== 'running') {
          const fresh2 = await store.readRun(run.id);
          if (fresh2) await sendOwed(fresh2.data, fresh2.etag);
        }
      }
      st.ready = true;
      ensureTimer();
      io.log(`[LeadBulk] boot: ${ids.length} run files, ready`);
      return { ready: true, runs: ids.length };
    } catch (err) {
      st.broken = !!(err && err.corrupt);
      io.warn(`[LeadBulk] boot: not ready (${st.broken ? 'a damaged file — fix it by hand' : 'storage'})`);
      if (!st.broken) { ensureTimer(); st.booting = null; }
      return { ready: false };
    }
  })();
  return st.booting;
}

async function tick() {
  if (!st.ready) { if (!st.broken && !st.booting && io.newLookOn()) await boot(); return; }   // no retry loop with the switch off
  if (st.sigterm) return;
  // resume paused Undo (after 00:00 UTC for a Monday limit; storage / Monday down the next minute)
  const paused = [...st.cache.values()].filter((r) => r.kind === 'undo' && r.status === 'paused' && undoResumable(r)).map((r) => r.id);
  if (paused.length) {
    try { await store.mutateQueue((q) => { const add = paused.filter((id) => !q.order.includes(id)); if (!add.length) return false; q.order = add.concat(q.order); }); } catch (_) { /* next tick */ }
  }
  await kick();
  const anyOpen = [...st.cache.values()].some((r) => isOpenStatus(r.status));
  if (!anyOpen && !st.running && st.timer) { io.clearInterval(st.timer); st.timer = null; }
}

// ── Clean-up (§9) ────────────────────────────────────────────────────────────

/** Hourly from the scheduler; acts in Toronto's 3 o'clock hour only. 0 Monday calls, never an email, any switch. */
async function cleanup({ force = false } = {}) {
  if (!force && !io.isTorontoHour(3, io.now())) return { skipped: 'hour' };
  let q, ids;
  try { q = await store.readQueue(); ids = await store.listRunIds(); } catch (_) { return { skipped: 'storage' }; }
  const runs = new Map();
  for (const id of ids) { try { const g = await store.readRun(id); if (g) runs.set(id, g.data); } catch (_) { /* a damaged file is left for a person */ } }
  const now = io.now();
  const gone = [];
  for (const run of runs.values()) {
    if (run.kind === 'undo') continue;
    const end = ms(run.endedAt) ? ms(run.endedAt) + KEEP_MS : ms(run.createdAt) + KEEP_UNENDED_MS;
    if (!(now > end)) continue;
    if (isOpenStatus(run.status) && ms(run.endedAt)) continue;
    const undos = [...runs.values()].filter((u) => u.kind === 'undo' && u.undoOf === run.id);
    if (undos.some((u) => u.status === 'running' || u.status === 'waiting')) continue;
    for (const r of [run, ...undos]) {
      try { await store.deleteRun(r.id); gone.push(r.id); st.cache.delete(r.id); } catch (_) { /* tomorrow */ }
    }
  }
  // An Undo whose change run is long gone (or never matched) ages out by its own end.
  for (const run of runs.values()) {
    if (run.kind !== 'undo' || gone.includes(run.id) || runs.has(run.undoOf)) continue;
    const end = ms(run.endedAt) ? ms(run.endedAt) + KEEP_MS : ms(run.createdAt) + KEEP_UNENDED_MS;
    if (now > end && !(run.status === 'running' || run.status === 'waiting')) {
      try { await store.deleteRun(run.id); gone.push(run.id); st.cache.delete(run.id); } catch (_) { /* tomorrow */ }
    }
  }
  if (gone.length && q.data.order.some((id) => gone.includes(id))) {
    try { await store.mutateQueue((qq) => { qq.order = qq.order.filter((id) => !gone.includes(id)); }); } catch (_) { /* tomorrow */ }
  }
  if (gone.length) io.log(`[LeadBulk] clean-up: ${gone.length} run files moved to the recycle bin`);
  return { deleted: gone };
}

function _reset() { if (st.timer) io.clearInterval(st.timer); st = fresh(); }
function _state() { return st; }

module.exports = {
  start, stop, stopAll, undo, status, boot, tick, cleanup, kick, runQueue, io, _reset, _state,
  PACE_MS, LOCK_WAIT_MS, HEARTBEAT_MS, STALE_MS, TICK_MS, KEEP_MS,
};
