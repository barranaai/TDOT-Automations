'use strict';

/**
 * The outside services' health, for the System page's Health tab (step 2, owner 2026-12-22 "approve all ★").
 *
 * IN MEMORY ONLY, per server: nothing is written anywhere, and the record starts empty at every restart or deploy.
 * The hooks in the services only WATCH: each is one synchronous note(...) call that returns nothing, never throws,
 * never awaits. NO error text is ever kept — only a reason CODE from a fixed list (shown as fixed plain words) and the
 * HTTP status number. Never pass err.message, err.config, response data, URLs, addresses, ids or names.
 *
 *   note(service, part, ok, code, status)  -> undefined. ok = the call worked. code: one of CODES (default 'ok' / 'other').
 *   noteState(service, part, code)         -> undefined. A standing state with no call ('switched-off', 'paused', ...).
 *   codeFromError(err)                     -> a code, from err.response.status / err.status / err.code ONLY.
 *   statusFromError(err)                   -> the HTTP status number (100-599) or null.
 *   snapshot()                             -> [{ service, title, parts: [{ part, title, lastOkAt, lastFailAt, lastCode,
 *                                              lastWords, lastStatus, okCount, failCount, limitAt, state, stateWords,
 *                                              stateAt, colour }], colour }]
 *
 * Unknown services, parts or codes are dropped (codes fall back to 'other'), so memory stays small and fixed.
 */

const SERVICES = Object.freeze({
  monday: { title: 'Monday', parts: { api: 'App calls to Monday', login: 'Staff "Sign in with Monday"' } },
  signin: { title: 'Microsoft sign-in', parts: { token: 'Mail sign-in' } },
  files: { title: 'Files (OneDrive)', parts: { graph: 'Most file calls' } },
  email: { title: 'Sending email', parts: { send: 'Emails sent', 'send-as': 'Sending as the office mailbox' } },
  infomail: { title: 'Reading info@', parts: { run: 'Mailbox reading' } },
  teams: { title: 'Teams', parts: { recordings: 'Recordings', transcripts: 'Transcripts' } },
  meetings: { title: 'Meetings provider', parts: { teams: 'Teams meetings', zoom: 'Zoom meetings' } },
  square: { title: 'Square', parts: { payments: 'Payments', bookings: 'Bookings', invoices: 'Invoices', prices: 'Prices', links: 'Payment links', webhook: 'Payment messages from Square' } },
  esign: { title: 'E-signing', parts: { api: 'Signing service calls', webhook: 'Signed-agreement messages' } },
  pdf: { title: 'PDF service', parts: { convert: 'PDFs made' } },
  ai: { title: 'AI lead opinion', parts: { 'lead-opinion': 'Lead opinions' } },
  otter: { title: 'Otter reader', parts: { run: 'Reader runs', 'key-check': 'Key check' } },
});

/** The fixed reason codes and their plain words. Nothing else is ever shown. */
const WORDS = Object.freeze({
  ok: 'worked',
  'not-found-ok': 'worked (nothing found, which is normal)',
  'nothing-yet': 'nothing there yet',
  'daily-limit': "today's calls are used up",
  'rate-limited': 'asked the app to slow down',
  'refused-change': 'refused a change (bad value)',
  'http-5xx': 'service error',
  'http-4xx': 'refused the request',
  'auth-refused': 'refused (sign-in or key)',
  'no-access': 'access not granted',
  'not-found': 'not found',
  timeout: 'did not answer in time',
  network: 'could not be reached',
  'not-configured': 'not set up',
  'not-available': 'service not available',
  busy: 'busy, try later',
  'unusable-answer': 'answer could not be used',
  'switched-off': 'switched off',
  'preview-only': 'preview only',
  paused: 'paused',
  'fallback-used': 'refused, sent from the usual address instead',
  rejected: 'rejected',
  other: 'did not work',
});
const CODES = Object.freeze(Object.keys(WORDS));

const _rec = new Map();   // "service/part" -> record
const _startedAt = Date.now();

function known(service, part) {
  const s = Object.prototype.hasOwnProperty.call(SERVICES, service) ? SERVICES[service] : null;
  return !!(s && typeof part === 'string' && Object.prototype.hasOwnProperty.call(s.parts, part));
}

function rec(service, part) {
  const k = service + '/' + part;
  let r = _rec.get(k);
  if (!r) {
    r = { lastOkAt: 0, lastFailAt: 0, lastCode: '', lastStatus: null, okCount: 0, failCount: 0, limitAt: 0, state: '', stateAt: 0, lastOk: false };
    _rec.set(k, r);
  }
  return r;
}

const okCode = (c) => (typeof c === 'string' && Object.prototype.hasOwnProperty.call(WORDS, c) ? c : null);
const okStatus = (s) => (Number.isInteger(s) && s >= 100 && s <= 599 ? s : null);

function note(service, part, ok, code, status) {
  try {
    if (!known(service, part)) return;
    const r = rec(service, part);
    const t = Date.now();
    if (ok) {
      r.okCount += 1; r.lastOkAt = t; r.lastCode = okCode(code) || 'ok'; r.lastOk = true; r.state = '';
    } else {
      r.failCount += 1; r.lastFailAt = t; r.lastCode = okCode(code) || 'other'; r.lastOk = false;
      if (r.lastCode === 'daily-limit') r.limitAt = t;
    }
    r.lastStatus = okStatus(status);
  } catch (_) { /* the record never gets in the way */ }
}

function noteState(service, part, code) {
  try {
    if (!known(service, part)) return;
    const r = rec(service, part);
    r.state = okCode(code) || ''; r.stateAt = r.state ? Date.now() : 0;
  } catch (_) { /* never */ }
}

function statusFromError(err) {
  try {
    if (!err || typeof err !== 'object') return null;
    const s = (err.response && err.response.status) != null ? err.response.status : err.status;
    return okStatus(typeof s === 'string' && /^\d{3}$/.test(s) ? Number(s) : s);
  } catch (_) { return null; }
}

/** A reason code from the status number or the network code ONLY — never the message. */
function codeFromError(err) {
  try {
    const s = statusFromError(err);
    if (s != null) {
      if (s === 401) return 'auth-refused';
      if (s === 403) return 'no-access';
      if (s === 404) return 'not-found';
      if (s === 402) return 'not-available';
      if (s === 408) return 'timeout';
      if (s === 429) return 'rate-limited';
      if (s === 503) return 'busy';
      if (s >= 500) return 'http-5xx';
      if (s >= 400) return 'http-4xx';
      return 'other';
    }
    const c = err && typeof err.code === 'string' ? err.code : '';
    if (c === 'ETIMEDOUT' || c === 'ECONNABORTED') return 'timeout';
    if (c === 'ECONNRESET' || c === 'ENOTFOUND' || c === 'EAI_AGAIN' || c === 'ECONNREFUSED') return 'network';
    return 'other';
  } catch (_) { return 'other'; }
}

/** green: last call worked (no failure) · amber: failed, but worked since · red: last call failed · grey: unused / off. */
function colourOf(r) {
  if (!r || (!r.lastOkAt && !r.lastFailAt)) return 'grey';
  if (!r.lastOk) return 'red';
  return r.lastFailAt ? 'amber' : 'green';
}
const RANK = { grey: 0, green: 1, amber: 2, red: 3 };

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function snapshot() {
  return Object.entries(SERVICES).map(([service, s]) => {
    const parts = Object.entries(s.parts).map(([part, title]) => {
      const r = _rec.get(service + '/' + part) || null;
      return {
        part, title,
        lastOkAt: r ? iso(r.lastOkAt) : null, lastFailAt: r ? iso(r.lastFailAt) : null,
        lastCode: r ? r.lastCode : '', lastWords: r && r.lastCode ? WORDS[r.lastCode] : '',
        lastStatus: r ? r.lastStatus : null, okCount: r ? r.okCount : 0, failCount: r ? r.failCount : 0,
        limitAt: r ? iso(r.limitAt) : null,
        state: r ? r.state : '', stateWords: r && r.state ? WORDS[r.state] : '', stateAt: r ? iso(r.stateAt) : null,
        colour: colourOf(r),
      };
    });
    const colour = parts.reduce((c, p) => (RANK[p.colour] > RANK[c] ? p.colour : c), 'grey');
    return { service, title: s.title, parts, colour };
  });
}

function startedAt() { return _startedAt; }

/** Tests only. */
function _reset() { _rec.clear(); }

module.exports = { note, noteState, codeFromError, statusFromError, snapshot, startedAt, SERVICES, WORDS, CODES, _reset };
