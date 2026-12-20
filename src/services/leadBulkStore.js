'use strict';

/**
 * Every OneDrive read and write of bulk changes (design v4 §2), under "TDOT System/lead-bulk/" ONLY:
 *   control.json   { v:1, stopAll:{ on, byName, byEmail, at }, savedAt }       Stop all (named admins)
 *   queue.json     { v:1, order:[runId…], stopAsked:[runId…], savedAt }        the line; re-read and merged on a clash (5 tries)
 *   run-<id>.json  one per run; written ONLY by the process holding its claim (the claim is an If-Match write of it)
 * Microsoft Graph only — never Monday. No name, email or phone of a client in any file (the staff
 * member's own name/email is the run's owner; before.planText is the only long-kept free text, deleted at 30 days;
 * a classify run's typed 'reason' sits in its run file only while the run waits or runs, blanked when it ends — owner 12-20).
 */

const DIR = 'TDOT System/lead-bulk';
const CONTROL = DIR + '/control.json';
const QUEUE = DIR + '/queue.json';
const runPath = (id) => DIR + '/run-' + id + '.json';
const RUN_RE = /^run-([A-Za-z0-9-]{6,64})\.json$/;
const QUEUE_TRIES = 5;
const CONTROL_TRIES = 3;

/** The OneDrive side, behind one seam (tests replace it with a fake drive that honours If-Match). */
const io = {
  read: (path) => require('./oneDriveService').readJsonFile(path),
  write: (path, data, etag) => require('./oneDriveService').writeJsonFile(path, data, { etag: etag || '' }),
  etagOf: (path) => require('./oneDriveService').systemFileEtag(path),
  list: () => require('./oneDriveService').listSystemFolder(DIR),
  del: (path) => require('./oneDriveService').deleteSystemFile(path),
  now: () => Date.now(),
};

const iso = () => new Date(io.now()).toISOString();
const emptyControl = () => ({ v: 1, stopAll: { on: false, byName: '', byEmail: '', at: '' }, savedAt: '' });
const emptyQueue = () => ({ v: 1, order: [], stopAsked: [], savedAt: '' });

function checkShape(data, what) {
  if (!data || data.v !== 1) { const e = new Error(what + ' is damaged'); e.corrupt = true; throw e; }
  return data;
}

/** → { data, etag } ('' etag = no file yet). Throws when unreadable or damaged. */
async function readControl() {
  const got = await io.read(CONTROL);
  if (!got) return { data: emptyControl(), etag: '' };
  const d = checkShape(got.data, 'control.json');
  if (!d.stopAll || typeof d.stopAll !== 'object') { const e = new Error('control.json is damaged'); e.corrupt = true; throw e; }
  return { data: d, etag: got.etag };
}

async function readQueue() {
  const got = await io.read(QUEUE);
  if (!got) return { data: emptyQueue(), etag: '' };
  const d = checkShape(got.data, 'queue.json');
  if (!Array.isArray(d.order) || !Array.isArray(d.stopAsked)) { const e = new Error('queue.json is damaged'); e.corrupt = true; throw e; }
  return { data: d, etag: got.etag };
}

/** Stop all on / off (If-Match, 3 tries). → the saved control. */
async function setStopAll(on, who) {
  let lastErr;
  for (let i = 0; i < CONTROL_TRIES; i++) {
    const { data, etag } = await readControl();
    const next = { ...data, stopAll: { on: !!on, byName: String((who && who.name) || ''), byEmail: String((who && who.email) || ''), at: iso() }, savedAt: iso() };
    try { const w = await io.write(CONTROL, next, etag); return { data: next, etag: w.etag }; }
    catch (err) { lastErr = err; if (!err.conflict) throw err; }
  }
  throw lastErr;
}

/**
 * Change the queue: fn(queue) changes it in place (or returns false = nothing to save). Re-read and re-applied on a
 * clash, 5 tries. → the saved queue.
 */
async function mutateQueue(fn) {
  let lastErr;
  for (let i = 0; i < QUEUE_TRIES; i++) {
    const { data, etag } = await readQueue();
    const q = JSON.parse(JSON.stringify(data));
    if (fn(q) === false) return { data: q, etag };
    q.order = [...new Set(q.order.map(String))];
    q.stopAsked = [...new Set(q.stopAsked.map(String))].filter((id) => q.order.includes(id));
    q.savedAt = iso();
    try { const w = await io.write(QUEUE, q, etag); return { data: q, etag: w.etag }; }
    catch (err) { lastErr = err; if (!err.conflict) throw err; }
  }
  throw lastErr;
}

/** A new run file (create-only). → its etag. */
async function createRun(run) { const w = await io.write(runPath(run.id), run, ''); return w.etag; }
/** → { data, etag } | null */
async function readRun(id) {
  const got = await io.read(runPath(id));
  if (!got) return null;
  return { data: checkShape(got.data, 'run file'), etag: got.etag };
}
/** Over this version only (If-Match) — a clash throws err.conflict (= the claim is lost). → the new etag. */
async function writeRun(run, etag) {
  if (!etag) { const e = new Error('writeRun needs the etag'); e.conflict = true; throw e; }
  const w = await io.write(runPath(run.id), run, etag);
  return w.etag;
}
/** The run ids in the folder. */
async function listRunIds() {
  const names = await io.list();
  const out = [];
  for (const n of names || []) { const m = RUN_RE.exec(String(n)); if (m) out.push(m[1]); }
  return out;
}
async function deleteRun(id) { return io.del(runPath(id)); }
/** Has the file changed from this etag? (a metadata GET only). Throws when it cannot be checked. */
async function changed(path, etag) { const now = await io.etagOf(path); return String(now || '') !== String(etag || ''); }

module.exports = {
  DIR, CONTROL, QUEUE, runPath, RUN_RE, io, emptyControl, emptyQueue,
  readControl, readQueue, setStopAll, mutateQueue, createRun, readRun, writeRun, listRunIds, deleteRun, changed,
};
