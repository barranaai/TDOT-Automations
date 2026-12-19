'use strict';

/**
 * The consultation-notes record (2026-12-19): which leads have consultation notes in the app, and WHEN.
 *
 * A lead counts as "Consulted" once consultation notes are recorded in the app — a typed "Consultation notes"
 * entry or an Otter summary, whichever comes first — and only from 10 November 2026 (Toronto). For a client
 * who booked again, the notes must be dated on or after the day of the current booking; that comparison is
 * made by whoever reads this record, so the record keeps TIMES: per lead, the first and the latest entry.
 *
 * Where the facts come from (this file makes no Monday call of its own):
 *   - the Lead Board notes copy (leadStatusService.refresh) shows every note it reads to see();
 *   - a consultation-notes save and an Otter entry the app has just posted call seeEntry() at once.
 * The notes copy only reaches back 45 days, so the record is KEPT: one small file in OneDrive,
 *   "TDOT System/consult-notes-index.json" = { v, since, savedAt, coveredFrom, leads: { "<item id>": [first, last] } }
 * It holds item ids and times ONLY — never a name, a note's words, an email or a phone number.
 * coveredFrom = the earliest day the record can vouch for: set when a full notes read ends without stopping
 * at its page cap, and it only ever moves earlier. Until it is 10 November the record is not complete
 * (known() says so) and nobody should treat "not in the record" as "no notes".
 * savedAt = the instant the record vouches UP TO: the time of the save — except when this process's notes
 * reads do not join up with what the file vouches for (the app was away longer than a read reaches back, or
 * a read failed and is not made good yet): then the file's own savedAt is kept, so a hole is never papered over.
 *
 * Known limits of this cut (nothing reads the record yet — settle them before a reader ships):
 *   - the record only grows: a consultation note deleted on Monday (typed on the wrong lead) keeps that lead
 *     in the record, and so does a lead that was deleted;
 *   - the save taps record any item id they are given, not only Lead Board ids;
 *   - past 20,000 leads the oldest are dropped, and from then on known() is false (absence proves nothing).
 *
 * There is no switch for this record: it is kept from the day it ships. Nothing here ever throws to a caller.
 * Nothing touches OneDrive until start() is called (the server does that once; tests never do without fakes).
 */

const FILE_PATH = 'TDOT System/consult-notes-index.json';
const SINCE_DAY = '2026-11-10';
// 10 November 2026, 00:00 in Toronto. Toronto is on standard time then (EST, UTC-5; the clocks went back on
// 1 November 2026), so that instant is 05:00 UTC.
const SINCE_MS = Date.parse('2026-11-10T05:00:00Z');
const MAX_LEADS = 20000;
const HOUR = 60 * 60 * 1000;
// Two stretches of reading count as joined only when they overlap by this much (a save comes a little after
// the read it follows, and a note can arrive in between).
const JOIN_MARGIN_MS = HOUR;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^\d{1,20}$/;

/** The side effects behind one seam (tests replace them). */
const io = {
  now: () => Date.now(),
  /** → { data, etag } | null (no file yet); throws err.corrupt when it is not a JSON object. */
  readFile: () => require('./oneDriveService').readJsonFile(FILE_PATH),
  /** With etag: only over that version. Without: only when there is no file yet. A clash throws err.conflict. */
  writeFile: (data, etag) => require('./oneDriveService').writeJsonFile(FILE_PATH, data, { etag: etag || '' }),
  /** A copy of a damaged file, kept beside it before it is written again (the case-number record's way). */
  writeBackup: (raw, stamp) => require('./oneDriveService').writeJsonFile(FILE_PATH.replace(/\.json$/, `.corrupt-${stamp}.json`), { raw }),
  /** Is this note a consultation entry (typed notes or the Otter summary)? The notes reader's own test. */
  isEntry: (text) => require('./updatesService').isStaffTypedEntry(text),
  /** The Toronto day ('YYYY-MM-DD') of an instant. */
  dayOf: (ms) => require('../utils/torontoTime').torontoDay(new Date(ms).toISOString()),
  warn: (m) => console.warn(m),
  log: (m) => console.log(m),
};

let _leads = new Map();     // item id → [first ms, last ms]
let _coveredFrom = '';      // 'YYYY-MM-DD' or '' (not known yet): the day the record vouches from…
let _coveredTo = 0;         // …and the instant it vouches up to (ms)
let _started = false;       // start() was called: the file may be read and written
let _loaded = false;        // the file was read (or found absent) and merged in — stays true from then on
let _stale = false;         // the file's version is not in hand: read it again before the next write
let _etag = '';             // the file's version ('' = no file yet)
let _fileKey = '';          // what the file held when last read or written (to write only a change)
let _damaged = null;        // { raw, etag, kept } — the file could not be understood and is not written again yet
let _from = Infinity;       // this process's notes reads hold every note from this instant (Infinity = none yet)…
let _to = 0;                // …up to the end of the latest read that joined up (0 = none yet)
let _ownDay = '';           // the day those reads vouch from (set by a full read that did not stop at its cap)
let _gap = false;           // a read failed or fell behind: notes may be missing until a full read joins up again
let _fullDone = false;      // a full notes read of this process has ended
let _lastCapped = false;    // the latest full notes read stopped at its page cap
let _runLow = Infinity;     // the oldest note shown to see() in the read under way
let _dropped = false;       // leads were dropped at the 20,000 cap: absence proves nothing any more
let _busy = null;           // a load or a save under way

const okTime = (t) => typeof t === 'number' && Number.isFinite(t) && t >= SINCE_MS;

/** Add one entry's time to a lead (earliest first, latest last). → did anything change? */
function put(map, id, first, last) {
  const cur = map.get(id);
  if (!cur) { map.set(id, [first, last]); return true; }
  let changed = false;
  if (first < cur[0]) { cur[0] = first; changed = true; }
  if (last > cur[1]) { cur[1] = last; changed = true; }
  return changed;
}

/**
 * A consultation entry the caller KNOWS is one (the app has just posted it), dated `at`.
 * Never throws. Entries before 10 November 2026 (Toronto) are left out.
 */
function seeEntry(itemId, at) {
  try {
    const id = String(itemId == null ? '' : itemId).trim();
    const t = Number(at);
    if (!ID_RE.test(id) || !okTime(t)) return false;
    return put(_leads, id, t, t);
  } catch (_) { return false; }
}

/**
 * One note the notes copy has read: counted only when it is a consultation entry (typed notes or the Otter
 * summary) dated on or after 10 November 2026 (Toronto). The text is looked at and dropped — never kept.
 * Every note's time (entry or not) also tells how far back the read under way really went. Never throws.
 */
function see(itemId, at, text) {
  try {
    const t = Number(at);
    if (Number.isFinite(t) && t < _runLow) _runLow = t;
    if (!okTime(t)) return false;
    if (typeof text !== 'string' || !text || !io.isEntry(text)) return false;
    return seeEntry(itemId, at);
  } catch (_) { return false; }
}

/** The earlier of two days ('' = not known). */
const earlierDay = (a, b) => (!a ? b : !b ? a : (a < b ? a : b));
/** An instant by which a day has surely begun in Toronto (its midnight is 04:00 or 05:00 UTC). */
const dayStartMs = (day) => Date.parse(`${day}T05:00:00Z`);

/** The first Toronto day a notes read that went back to `fromMs` holds in full (never before 10 November). */
function coveredDayOf(fromMs) {
  if (!(fromMs > SINCE_MS)) return SINCE_DAY;
  // The day it reached is only held from that hour on: the first whole day is the next one.
  const d = new Date(`${io.dayOf(fromMs)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  const day = d.toISOString().slice(0, 10);
  return day < SINCE_DAY ? SINCE_DAY : day;
}

/**
 * Join what this process's reads hold ([_from, _to]) to what the record vouches for ([_coveredFrom, _coveredTo]).
 * They join only when they overlap; a stretch that does not reach the record leaves the record as it is.
 */
function settle() {
  if (!(_to > 0) || _from === Infinity) return;
  if (!_coveredFrom) {
    if (_ownDay) { _coveredFrom = _ownDay; _coveredTo = _to; }
    return;
  }
  if (!(_from <= _coveredTo - JOIN_MARGIN_MS)) return;
  if (_to > _coveredTo) _coveredTo = _to;
  if (_ownDay) _coveredFrom = earlierDay(_coveredFrom, _ownDay);
}

/** What a file vouches for ([day, to]), joined to what is held. The earlier day is kept; a hole is never bridged. */
function mergeClaim(day, to) {
  if (!day || !(to > 0)) return;
  if (!_coveredFrom) { _coveredFrom = day; _coveredTo = to; }
  else if (day === _coveredFrom) { if (to > _coveredTo) _coveredTo = to; }
  else if (day < _coveredFrom) {
    // The file starts earlier: one stretch when they overlap; otherwise the earlier one is the one kept.
    _coveredTo = dayStartMs(_coveredFrom) <= to - JOIN_MARGIN_MS ? Math.max(_coveredTo, to) : to;
    _coveredFrom = day;
  } else if (dayStartMs(day) <= _coveredTo - JOIN_MARGIN_MS && to > _coveredTo) _coveredTo = to;
  settle();
}

/** What a notes read just ended tells the record (memory only). */
function noteRead(read) {
  const low = _runLow;
  _runLow = Infinity;
  if (!read) return;
  const t = io.now();
  if (!read.full) {
    // A step read that could not catch up: notes are missing until a full read joins up again.
    if (read.behind) _gap = true;
    else if (!_gap && _to > 0) _to = t;
    settle();
    return;
  }
  _fullDone = true;
  _lastCapped = !!read.capped;
  // How far back this read really went: to its horizon when the board itself ended; otherwise to the oldest
  // note it was shown (a read that stopped early — at its cap, or at one stray old note — vouches for no more).
  const horizon = Number(read.horizon);
  const reach = !read.capped && read.end && Number.isFinite(horizon) ? horizon : low;
  if (!Number.isFinite(reach)) { _gap = true; return; }
  if (_to > 0 && reach <= _to) { if (reach < _from) _from = reach; }
  else { _from = reach; _ownDay = ''; }              // it does not join the reads before it: start again from here
  if (!read.capped) _ownDay = coveredDayOf(_from);
  _to = t;
  _gap = false;
  settle();
}

/** A notes read that failed part-way: what it did read may hide newer notes from the next step read. */
function readFailed() {
  try { _runLow = Infinity; _gap = true; } catch (_) { /* nothing more to do */ }
}

/** Past the cap, the leads whose latest entry is the oldest go first. */
function prune() {
  if (_leads.size <= MAX_LEADS) return;
  const over = _leads.size - MAX_LEADS;
  const oldest = [..._leads.entries()].sort((a, b) => a[1][1] - b[1][1]).slice(0, over);
  for (const [id] of oldest) _leads.delete(id);
  _dropped = true;
  io.warn(`[ConsultNotesIndex] over ${MAX_LEADS} leads: ${over} with the oldest notes were dropped from the record`);
}

const byId = (a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
/** The record as it is written: ids in order, so the same facts always give the same text. */
function leadsObject() {
  const out = {};
  for (const id of [..._leads.keys()].sort(byId)) {
    const [first, last] = _leads.get(id);
    out[id] = [first, last];
  }
  return out;
}
const keyOf = (coveredFrom, leads) => JSON.stringify([coveredFrom || '', leads]);

/** What a file holds, cleaned: anything that is not a digit id with two good times is left out. */
function parseFile(data) {
  const map = new Map();
  const leads = data && data.leads && typeof data.leads === 'object' && !Array.isArray(data.leads) ? data.leads : {};
  for (const id of Object.keys(leads)) {
    const v = leads[id];
    if (!ID_RE.test(id) || !Array.isArray(v) || !okTime(v[0]) || !okTime(v[1]) || v[0] > v[1]) continue;
    map.set(id, [v[0], v[1]]);
  }
  const day = data && typeof data.coveredFrom === 'string' && DAY_RE.test(data.coveredFrom) && data.coveredFrom >= SINCE_DAY ? data.coveredFrom : '';
  // Up to when it vouches: its savedAt (never later than now). Without a readable one it vouches for nothing.
  const saved = data && typeof data.savedAt === 'string' ? Date.parse(data.savedAt) : NaN;
  const to = Number.isFinite(saved) && saved >= SINCE_MS ? Math.min(saved, io.now()) : 0;
  return { map, day: to ? day : '', to };
}

/** Every "<digits>": [number, number] that can still be read out of a damaged file's text (ids and times only). */
function salvage(raw) {
  const map = new Map();
  const re = /"(\d{1,20})"\s*:\s*\[\s*(\d{1,16})\s*,\s*(\d{1,16})\s*\]/g;
  let m;
  while ((m = re.exec(String(raw || '')))) {
    const a = Number(m[2]), b = Number(m[3]);
    if (okTime(a) && okTime(b) && a <= b) put(map, m[1], a, b);
  }
  return map;
}

/** Read the file and merge it in. → true when the file is now known (read, or found absent). Never throws. */
async function load() {
  let r, bad = null;
  try { r = await io.readFile(); }
  catch (err) {
    if (!(err && err.corrupt)) { io.warn(`[ConsultNotesIndex] the record could not be read: ${(err && err.message) || err}`); return false; }
    // Not a JSON object. One bad read is not proof: read it once more before calling the file damaged.
    try { r = await io.readFile(); }
    catch (err2) {
      if (!(err2 && err2.corrupt)) { io.warn(`[ConsultNotesIndex] the record could not be read: ${(err2 && err2.message) || err2}`); return false; }
      bad = err2;
    }
  }
  if (bad) {
    // Damaged. Keep what can still be read out of it (ids and times; never its covered-from day — leads may be
    // missing). It is written again only after a copy of it is kept and a full notes read has ended (save()).
    const raw = String(bad.raw == null ? '' : bad.raw);
    const saved = salvage(raw);
    for (const [id, v] of saved) put(_leads, id, v[0], v[1]);
    _damaged = { raw, etag: String(bad.etag || ''), kept: !!(_damaged && _damaged.kept && _damaged.raw === raw) };
    _etag = _damaged.etag; _fileKey = '';
    _loaded = true; _stale = false;
    io.warn(`[ConsultNotesIndex] the record file could not be understood — ${saved.size} leads could still be read out of it; a copy is kept before it is written again`);
    return true;
  }
  const file = parseFile(r && r.data);
  // What the file itself says (cleaned the same way) is remembered, so an untouched record is not written back.
  const sorted = {};
  for (const id of [...file.map.keys()].sort(byId)) sorted[id] = file.map.get(id);
  _fileKey = keyOf(file.day, sorted);
  _etag = r ? String(r.etag || '') : '';
  _damaged = null;
  // Merge: for each lead the earliest first time and the latest last time; the earlier covered-from day.
  for (const [id, v] of file.map) put(_leads, id, v[0], v[1]);
  if (file.map.size >= MAX_LEADS) _dropped = true;   // a full file may already have lost its oldest leads
  mergeClaim(file.day, file.to);
  _loaded = true; _stale = false;
  return true;
}

/** Does the record vouch right up to this process's latest notes read? */
const live = () => _to > 0 && !_gap && _coveredTo >= _to;

/** One save: only when something changed; a newer file is read, merged and written once more. Never throws. */
async function save() {
  if ((!_loaded || _stale) && !(await load())) return { ok: false, reason: 'not-read' };
  prune();
  let leads = leadsObject();
  if (keyOf(_coveredFrom, leads) === _fileKey) return { ok: true, written: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (_damaged) {
      // A damaged file is written again only from a whole picture, and only once a copy of it is kept.
      if (!_fullDone) return { ok: false, reason: 'damaged' };
      if (!_damaged.kept) {
        try { await io.writeBackup(_damaged.raw, new Date(io.now()).toISOString().replace(/[:.]/g, '-')); _damaged.kept = true; }
        catch (err) {
          io.warn(`[ConsultNotesIndex] a copy of the damaged record could not be kept, so it is left as it is (tried again at the next notes read): ${(err && err.message) || err}`);
          return { ok: false, reason: 'backup' };
        }
      }
    }
    const coveredFrom = _coveredFrom;
    // savedAt = up to when the record vouches: now — or, when this process's reads do not join up with it, as before.
    const savedAt = new Date(coveredFrom && !live() ? _coveredTo : io.now()).toISOString();
    const data = { v: 1, since: SINCE_DAY, savedAt, coveredFrom, leads };
    try {
      const w = await io.writeFile(data, _etag);
      _fileKey = keyOf(coveredFrom, leads);
      _etag = String((w && w.etag) || '');
      _stale = !_etag;               // the write gave no version back: read the file before the next write
      _damaged = null;
      io.log(`[ConsultNotesIndex] saved: ${Object.keys(leads).length} leads, covered from ${coveredFrom || 'not known yet'}, full read capped: ${_lastCapped ? 'yes' : 'no'}`);
      return { ok: true, written: true };
    } catch (err) {
      if (!(err && err.conflict) || attempt) {
        io.warn(`[ConsultNotesIndex] the record could not be saved (kept in memory, tried again at the next notes read): ${(err && err.message) || err}`);
        if (err && err.conflict) _stale = true;
        return { ok: false, reason: err && err.conflict ? 'conflict' : 'write' };
      }
      // A newer file: read it, merge (earliest first, latest last for each lead), write once more.
      _stale = true;
      if (!(await load())) return { ok: false, reason: 'not-read' };
      prune();
      leads = leadsObject();
      if (keyOf(_coveredFrom, leads) === _fileKey) return { ok: true, written: false };
    }
  }
  return { ok: false, reason: 'write' };
}

/** One load or save at a time; the next waits its turn. Never rejects. */
function queue(job) {
  const run = (_busy || Promise.resolve()).then(job).catch((err) => {
    try { io.warn(`[ConsultNotesIndex] ${(err && err.message) || err}`); } catch (_) { /* nothing more to do */ }
    return { ok: false, reason: 'error' };
  });
  _busy = run;
  run.then(() => { if (_busy === run) _busy = null; });
  return run;
}

/** Called once when the server starts: read the record back. Not awaited by the caller; never rejects. */
function start() {
  if (_started) return _busy || Promise.resolve({ ok: true });
  _started = true;
  return queue(async () => ({ ok: await load() }));
}

/**
 * Called when a notes read has ended (leadStatusService.refresh): `read` = { full, capped, horizon, end, behind }
 * of that read (end = the board itself ended; behind = a step read that could not catch up). Writes the file
 * only when something changed. Not awaited by the caller; never throws, never rejects.
 */
function saveSoon(read) {
  try {
    noteRead(read);
    if (!_started) return Promise.resolve({ ok: true, written: false });
    return queue(save);
  } catch (_) { return Promise.resolve({ ok: false, reason: 'error' }); }
}

// ─── Reading the record ──────────────────────────────────────────────────────

/** [first ms, last ms] of the lead's consultation entries, or null. */
function timesFor(itemId) {
  const v = _leads.get(String(itemId == null ? '' : itemId).trim());
  return v ? [v[0], v[1]] : null;
}
const has = (itemId) => _leads.has(String(itemId == null ? '' : itemId).trim());
/**
 * Can "not in the record" be read as "no consultation notes since 10 November"? Only when the file was read
 * (or found absent) and is not damaged, the record vouches from 10 November itself, this process has ended a
 * notes read that joins up with it (its reads reach back to where the record stops — a later full read that
 * stops at its page cap does not undo that), no read has failed or fallen behind since without a full read
 * making it good, and no lead was dropped at the 20,000 cap.
 */
const known = () => _loaded && !_damaged && !_dropped && _coveredFrom === SINCE_DAY && live();
/** For logs and tests — counts and days only. */
const state = () => ({
  started: _started, loaded: _loaded, leads: _leads.size, coveredFrom: _coveredFrom, fullRead: _fullDone,
  capped: _lastCapped, changed: keyOf(_coveredFrom, leadsObject()) !== _fileKey, known: known(),
  behind: _gap, dropped: _dropped, damaged: !!_damaged,
});

module.exports = {
  see, seeEntry, start, saveSoon, readFailed, has, timesFor, known, state,
  SINCE_DAY, SINCE_MS, MAX_LEADS, FILE_PATH,
  io,
  _reset: () => {
    _leads = new Map(); _coveredFrom = ''; _coveredTo = 0; _started = false; _loaded = false; _stale = false; _etag = ''; _fileKey = '';
    _damaged = null; _from = Infinity; _to = 0; _ownDay = ''; _gap = false; _fullDone = false; _lastCapped = false; _runLow = Infinity;
    _dropped = false; _busy = null;
  },
  _idle: () => _busy || Promise.resolve(),
};
