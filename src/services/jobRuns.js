'use strict';

/**
 * The scheduled jobs' last runs, for the System page (step 1, owner 2026-12-22 "approve all ★").
 *
 * IN MEMORY ONLY: nothing is written anywhere, and the record starts empty at every restart or deploy.
 * Every job the scheduler starts goes through track(): the job is called exactly as before and its own
 * return value (or throw) is handed straight back — this record only watches. It never calls Monday,
 * never reads a file and never logs the error text (only a short, cleaned line is kept for the page).
 *
 *   track(fn, expr, nameFn) -> a function that runs fn and records start / end / result under its key
 *   snapshot()              -> [{ key, runs, lastStart, lastEnd, lastMs, result, error, running }] (key order)
 *
 * The key is the Monday call meter's own job name ("caseReadinessService.runDailyReadinessCheck +4 @0 7 * * *",
 * "leadSnapshot.warm (at start-up)"), worked out once, from the job's own source, at its first run.
 * result: 'finished' (returned, or its promise settled) | 'failed' (threw, or its promise was rejected).
 * Most jobs catch their own errors and log them, so "finished" means the job ended, not that it found nothing wrong.
 */

const MAX_KEYS = 100;        // a bound, whatever happens
const ERR_MAX = 140;

const _runs = new Map();

const now = () => Date.now();

/** A short, one-line error for the page — no addresses, no long tokens, no digits runs that could be ids. */
function cleanError(err) {
  let t = '';
  try { t = String((err && err.message) || err || ''); } catch (_) { t = ''; }
  return t.replace(/\s+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[address]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[…]')
    .replace(/\d{6,}/g, '[number]')
    .trim().slice(0, ERR_MAX);
}

function entry(key) {
  let e = _runs.get(key);
  if (!e) {
    if (_runs.size >= MAX_KEYS) return null;
    e = { key, runs: 0, lastStart: 0, lastEnd: 0, lastMs: 0, result: '', error: '', running: 0 };
    _runs.set(key, e);
  }
  return e;
}

function done(e, startedAt, ok, err) {
  try {
    e.running = Math.max(0, e.running - 1);
    e.lastEnd = now();
    e.lastMs = e.lastEnd - startedAt;
    e.result = ok ? 'finished' : 'failed';
    e.error = ok ? '' : cleanError(err);
  } catch (_) { /* the record never gets in the job's way */ }
}

/**
 * Wrap a job. fn is what will actually run (it may already carry the meter's wrapper); nameFn() names it
 * (called once, lazily). Behaviour is the job's own: same arguments, same return value, same throw.
 */
function track(fn, nameFn) {
  let key = null;
  return function trackedJob(...a) {
    let e = null, startedAt = 0;
    try {
      if (key === null) { try { key = String(nameFn() || 'unnamed'); } catch (_) { key = 'unnamed'; } }
      e = entry(key);
      if (e) { startedAt = now(); e.runs += 1; e.lastStart = startedAt; e.running += 1; }
    } catch (_) { e = null; }
    let out;
    try {
      out = fn(...a);
    } catch (err) {
      if (e) done(e, startedAt, false, err);
      throw err;
    }
    if (e) {
      if (out && typeof out.then === 'function') {
        try { out.then(() => done(e, startedAt, true), (err) => done(e, startedAt, false, err)); } catch (_) { done(e, startedAt, true); }
      } else {
        done(e, startedAt, true);
      }
    }
    return out;
  };
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function snapshot() {
  return [..._runs.values()].map((e) => ({
    key: e.key, runs: e.runs, lastStart: iso(e.lastStart), lastEnd: iso(e.lastEnd),
    lastMs: e.lastEnd ? e.lastMs : null, result: e.result, error: e.error, running: e.running > 0,
  }));
}

/** Tests only. */
function _reset() { _runs.clear(); }

module.exports = { track, snapshot, cleanError, MAX_KEYS, _reset };
