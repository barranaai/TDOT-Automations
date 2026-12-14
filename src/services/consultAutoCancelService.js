'use strict';

/**
 * Automatic cancel of consultations that are not ready — THE SWEEP.
 *
 * The rules (who, when, the words) are in consultAutoCancelRules.js and are pure.
 * This file reads, hands the facts to `rules.decide`, and does what it says:
 *   - ONE warning email about 48 hours before the consultation;
 *   - the cancel 24 hours before, when a warning is proven sent and the client is
 *     still not ready: Square appointment, Teams meeting, Booking Status + reason,
 *     a note for staff, one email to the client. No refund.
 *
 * The switch CONSULT_AUTO_CANCEL (config/features.js):
 *   off    — runOnce() returns at once. Nothing is read, nothing is called.
 *   report — a test run: reads only. It lists who WOULD be warned / cancelled.
 *   on     — acts, but ONLY when the two email texts are approved, the "Cancel
 *            reason" column is made and Direct consultation is on for somebody;
 *            otherwise it behaves exactly as report (effectiveMode()).
 *
 * Every side effect goes through `io`, so the tests never reach a live service.
 * runOnce never throws. One real run at a time; a preview has its own lock and
 * never writes anything, not even this file's memory.
 *
 * Monday load (the app is over Monday's daily limit): the shortlist comes from
 * the shared copy of the leads (never a view, never a board read while the copy
 * is at most 20 minutes old); one lead is read only when it is about to be
 * warned, cancelled or finished, and what was learnt is remembered so it is not
 * read again in the same phase.
 *
 * Known limits (on purpose):
 *   - only a lead's latest 50 notes are read. A form note, a "package email failed" note or a "time needs a
 *     look" note older than that is not seen; a warning note out of range reads as "not warned" (never cancelled).
 *   - the daily count, the breaker and every sticky list live in this process: they start again at a restart.
 *   - a "check by hand" line stays until a later look at the lead says otherwise, the lead leaves Booked, or
 *     7 days after its time; Needs attention reads the notes of each lead it lists at each of its checks.
 */

const rules = require('./consultAutoCancelRules');

const HOUR = rules.HOUR;
const STICKY_MS = 7 * 24 * HOUR;        // the sticky lists keep a line until 7 days after its consultation time
const REFRESH_EVERY_MS = 6 * HOUR;      // Needs attention is asked to re-check at most this often (it re-reads the boards)
const LOCK_WAIT_MS = 10 * 1000;
const RETRY_MS = 1500;
const TRANSIENT = new Set(['agreement-unchecked', 'square-unchecked']);   // looked at again at the next run
const TRANSIENT_MAX = 16;               // …at most this many times in one phase
const CLAIM_RETRY_MAX = 3;              // a cancel claim posted and taken back (a check failed right after it): at most this often
const SIGNED_RETRY_MAX = 3;             // a signature found in Documenso that could not be recorded: tried this often
const CLAIM_FRESH_MS = 10 * 60 * 1000;  // a cancel claim of ANOTHER app instance younger than this is still being worked on
const MAX_READY_READS_PER_RUN = 6;      // "ready" leads read once each after a restart, to find a cancel left half done
const CHECK_CODES = new Set(['square-time-differs', 'square-missing', 'square-already-cancelled', 'time-in-doubt', 'package-email-failed', 'warn-unconfirmed', 'agreement-not-signable']);
const SOFT_CODES = new Set(['lead-unread', 'lead-busy', 'cancel-in-progress']);   // "could not look just now" — like TRANSIENT, never a verdict
const NOT_WARNED = new Set(['not-warned-in-time', 'warn-gave-up']);
const SIM_WORDS = ' (test run: the app was not watching early enough to say)';

const s = (v) => { try { return String(v == null ? '' : v).trim(); } catch (_) { return ''; } };
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '');
const msg = (err) => s(err && err.message != null ? err.message : err).replace(/\s+/g, ' ').slice(0, 200) || 'no reason given';

// ─── The side effects, behind one seam (tests replace them) ──────────────────

const io = {
  now: () => Date.now(),
  mode: () => require('../../config/features').consultAutoCancelMode(),
  warnTextApproved: () => rules.WARN_TEXT_APPROVED,
  cancelTextApproved: () => rules.CANCEL_TEXT_APPROVED,
  /** Is the "Cancel reason" column made on the Lead Board? (scripts/add-cancel-reason-column.js) */
  columnLive: () => !!s(require('../data/newLeadsBoard.json').columns.cancelReason),
  /** Can staff add a cancelled client's new time in the app? ("＋ Direct consultation" is on for somebody) */
  rebookOpen: () => require('../utils/directConsult').usableBySomebody(),
  baseUrl: () => process.env.RENDER_URL || 'https://tdot-automations.onrender.com',
  sleep: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t && typeof t.unref === 'function') t.unref(); }),

  /**
   * The leads to look through: { leads, ageMs, from: 'copy' | 'read' }.
   * A scheduled run takes the shared copy AS IT IS (never a view, never a board read) when it is at most
   * 20 minutes old; otherwise ONE read of the Booked leads (columns only, no notes). It never calls
   * leads() / getLeadSnapshot() / peek(): each counts as somebody looking and keeps the whole board
   * re-read every 3 minutes. A person looking at the preview may use the shared list as a page does.
   */
  async leads({ person = false } = {}) {
    const snap = require('./leadSnapshot');
    if (person) {
      const got = await snap.getLeadSnapshot();
      return { leads: got.leads, ageMs: got.ageMs, from: 'copy' };
    }
    const copy = snap.copyForJobs();
    if (copy && copy.ageMs <= rules.COPY_MAX_AGE_MS) return { leads: copy.leads, ageMs: copy.ageMs, from: 'copy' };
    const leadService = require('./leadService');
    const items = await leadService.readBookedLeadItems({ columnIds: snap.SNAPSHOT_IDS, updates: false });
    return { leads: items.map((it) => leadService.parseItem(it)).filter(Boolean), ageMs: 0, from: 'read' };
  },

  /** ONE Monday query: the whole lead and its latest 50 notes. { lead: null } when it is gone or archived. */
  async readLead(id) {
    const leadService = require('./leadService');
    const d = await require('./mondayApi').query(
      'query($ids:[ID!]){ items(ids:$ids){ id name created_at state column_values { id text value } updates(limit: 50){ id body text_body created_at } } }',
      { ids: [String(id)] });
    const item = d && d.items && d.items[0];
    if (!item || (item.state && item.state !== 'active')) return { lead: null, notes: [], notesFull: false };
    const all = item.updates || [];
    let typed = () => false;
    try { typed = require('./updatesService').isStaffTypedEntry; } catch (_) { /* every note is read */ }
    // Notes staff typed themselves are left out: free text is never one of the app's markers.
    const notes = all.map((u) => ({ id: s(u.id), at: Date.parse(s(u.created_at)), text: s(u.text_body) || s(u.body).replace(/<[^>]*>/g, '') }))
      .filter((n) => { try { return !typed(n.text); } catch (_) { return true; } });
    return { lead: leadService.parseItem(item), notes, notesFull: all.length >= 50 };
  },

  /** The live Square appointment ({ status, start_at }), or null when Square does not know it. Throws on a real failure. */
  squareBooking: (id) => require('./squareBookingsService').retrieveBooking(id),
  squareErrorText: (err) => require('./squareBookingsService').squareErrorText(err),
  /** What Documenso says about the client's envelope: { state: 'signed' | 'pending' | 'not-signable' | 'unknown', createdAtMs? }. */
  async docStatus(envelopeId) {
    const documenso = require('./documensoService');
    if (!documenso.isEnabled()) return { state: 'unknown' };
    return rules.docStateOf(await documenso.getEnvelope(envelopeId));
  },
  /** Record a signature the same way the e-signature webhook does. */
  recordSigned: (envelopeId) => require('./documensoService').captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { envelopeId } }),

  /** Post a note on the lead → the new note's id. THROWS when it was not saved. */
  async postNote(leadId, body) {
    const d = await require('./mondayApi').query(
      'mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }', { i: String(leadId), b: body });
    const id = d && d.create_update && d.create_update.id;
    if (!id) throw new Error('the note was not saved');
    return s(id);
  },
  deleteNote: (id) => require('./mondayApi').query('mutation($i: ID!){ delete_update(id: $i){ id } }', { i: String(id) }),
  withLeadLock: (leadId, waitMs, fn) => require('./leadMutex').withLeadLockOrSkip(leadId, waitMs, fn),
  cancelSquare: (bookingId) => require('./squareBookingsService').cancelBookingIfActive(bookingId),
  deleteMeeting: (eventId) => require('./meetingService').deleteTeamsEvent(eventId),
  meetingProvider: () => require('./meetingService').provider(),
  updateLead: (id, fields, opts) => require('./leadService').updateLead(id, fields, opts),
  /** The client's link code (it WRITES the lead when there is none) — effective "on" only, after the warning claim. */
  ensureToken: (leadId) => require('./leadTokenService').ensureToken(leadId),
  sendEmail: (m) => require('./microsoftMailService').sendEmail(m),
  refreshAttention: (reason) => require('./needsAttentionService').refresh({ reason }),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
};

// ─── Memory (this process only — it starts again at every restart / deploy) ──

/** What was learnt about one lead + booked time. One map per mode: a test run's memory is never read when on. */
let _mem = { on: new Map(), report: new Map() };
let _running = false;
let _previewing = false;
let _last = null;                         // the last real run's result
let _since = { on: 0, report: 0 };        // when this process started watching, per mode
let _tripped = null;                      // the breaker: { at, due, why } — cleared only by a named admin (release)
let _day = { day: '', n: 0 };             // cancels started today (Toronto day)
let _lastRefreshAt = 0;
const _reportLog = new Map();             // '<lead>|<slot>|<would>' → row (test run: what the app would have done)
const _capLog = new Map();                // '<lead>|<slot>' → row held back by the breaker
const _attention = new Map();             // '<lead>|<slot>' → an unfinished cancel, or a lead to check by hand

function newMem(slotMs, now) {
  return { slotMs, firstSeenAt: now, warn: null, warnTries: 0, cancel: { claimed: false, emailed: false, done: false, recorded: false } };
}
function copyMem(m) {
  return { ...m, cancel: { ...m.cancel }, steps: m.steps ? { ...m.steps } : undefined, tries: m.tries ? { ...m.tries } : undefined };
}
/** The memory for one candidate. A preview gets a copy (or a blank) that is thrown away: it never writes. */
function memOf(ctx, c) {
  const map = _mem[ctx.em.mode];
  const have = map.get(c.key);
  if (ctx.dryRun) return have ? copyMem(have) : newMem(c.times.slotMs, ctx.now);
  if (have) return have;
  const made = newMem(c.times.slotMs, ctx.now);
  map.set(c.key, made);
  return made;
}
function prune(now) {
  for (const map of [_mem.on, _mem.report]) for (const [k, m] of map) if (!(m.slotMs > now)) map.delete(k);
  for (const log of [_reportLog, _capLog, _attention]) for (const [k, r] of log) if (!(r.slotMs + STICKY_MS > now)) log.delete(k);
}
const sticky = (log) => [...log.values()].map(({ slotMs: _slot, ...row }) => row);

// ─── The switch, with everything that must be true before "on" acts ──────────

/** → { mode: 'off' | 'report' | 'on', switch, blockedBy: ('texts' | 'column' | 'rebook')[] } */
function effectiveMode() {
  const sw = io.mode();
  if (sw !== 'on' && sw !== 'report') return { mode: 'off', switch: 'off', blockedBy: [] };
  const blockedBy = [];
  if (!(io.warnTextApproved() === true && io.cancelTextApproved() === true)) blockedBy.push('texts');
  if (!io.columnLive()) blockedBy.push('column');
  if (!io.rebookOpen()) blockedBy.push('rebook');
  if (sw === 'report') return { mode: 'report', switch: 'report', blockedBy };
  return { mode: blockedBy.length ? 'report' : 'on', switch: 'on', blockedBy };
}

const STATE_WORDS = {
  report: 'Test run: nothing is sent or changed.',
  texts: 'Switched on, but the email texts are not approved yet, so nothing is sent or changed.',
  column: 'Switched on, but the Cancel reason column is not made on the Lead Board yet, so nothing is sent or changed.',
  rebook: 'Switched on, but staff cannot book a cancelled client again in the app while Direct consultation is switched off, so nothing is sent or changed.',
  on: 'Switched on.',
  tripped: ' Stopped: too many consultations were due to be cancelled. Nothing more is cancelled until a named admin lets the app carry on.',
};
/** One plain sentence for the state (the preview). */
function stateWords(em, tripped) {
  const base = em.switch === 'report' ? STATE_WORDS.report
    : em.blockedBy.includes('texts') ? STATE_WORDS.texts
    : em.blockedBy.includes('column') ? STATE_WORDS.column
    : em.blockedBy.includes('rebook') ? STATE_WORDS.rebook
    : STATE_WORDS.on;
  return base + (tripped ? STATE_WORDS.tripped : '');
}

// ─── Rows and lists ──────────────────────────────────────────────────────────

/** One line of the result. Never an email address, a phone number, a link code or any id but the lead's. */
function rowOf(c, lead, d, extra = {}) {
  const l = lead || c.lead;
  const reasons = Array.isArray(d.reasons) ? d.reasons : [];
  return {
    leadId: s(l.id), name: s(l.fullName || l.name), slot: c.slot, consultant: s(l.assignedConsultant),
    reasons, reasonWords: rules.reasonWords(reasons), code: d.code, why: d.why || rules.whyOf(d.code),
    cutoffAt: iso(c.times.cutoffMs), ...extra,
  };
}
const count = (R, code) => { R.skipped[code] = (R.skipped[code] || 0) + 1; };
const slim = (d) => ({ action: d.action, code: d.code, why: d.why, reasons: d.reasons });

function logReport(ctx, c, row, would) {
  if (ctx.dryRun || ctx.em.mode !== 'report') return;
  const k = `${c.key}|${would}`;
  if (!_reportLog.has(k)) _reportLog.set(k, { ...row, would, firstSeenAt: iso(ctx.now), slotMs: c.times.slotMs });
}
function needsAttention(ctx, c, row, extra) {
  if (!ctx.acting) return;
  _attention.set(c.key, { ...row, ...extra, at: iso(ctx.now), slotMs: c.times.slotMs });
}

/** The warning the decision may count on: the real one, or (test run only) the one the app would have sent. */
function warnFor(ctx, c, mem) {
  if (ctx.em.mode !== 'report' || mem.warn) return { warn: mem.warn || null, simulated: false };
  if (mem.firstSeenAt > c.times.warnUntilMs) {
    // First seen after the warning window (the app restarted): nothing was written in a test run, so there is
    // no note to read. A package that went out a day before the window closed "would have been warned".
    const sentDay = s(c.lead.consultAgreementSent).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(sentDay) && sentDay < rules.torontoDayOf(c.times.warnUntilMs)) {
      return { warn: { at: c.times.warnUntilMs, ok: true, reasons: ['form', 'agreement'] }, simulated: true };
    }
    return { warn: null, simulated: true };
  }
  return { warn: null, simulated: false };
}

/** Count one more failed try of `what` in this phase → true once it has been tried `max` times. */
function strike(mem, phase, what, max = TRANSIENT_MAX) {
  mem.tries = mem.tries || {};
  const k = `${what}:${phase}`;
  mem.tries[k] = (mem.tries[k] || 0) + 1;
  return mem.tries[k] >= max;
}

/** Put a decision that needs no action in the right list. */
function place(ctx, c, lead, d, mem, { simulated = false, warnAt } = {}) {
  const R = ctx.result;
  const code = d.code;
  // A real answer that is not "check by hand" takes an older "check by hand" / "held" line for this lead away.
  if (ctx.acting && !CHECK_CODES.has(code) && !TRANSIENT.has(code) && !SOFT_CODES.has(code) && !mem.sentUnrecorded) {
    const old = _attention.get(c.key);
    if (old && old.type === 'check') _attention.delete(c.key);
    if (code !== 'held') _capLog.delete(c.key);
  }
  const extra = {};
  if (simulated) extra.simulated = true;
  if (Number.isFinite(warnAt)) extra.warnedAt = iso(warnAt);
  const row = rowOf(c, lead, d, extra);
  if (code === 'warned' || code === 'waiting') { R.dueSoon.push(row); return; }
  if (NOT_WARNED.has(code)) {
    if (simulated && code === 'not-warned-in-time') row.why += SIM_WORDS;
    R.notWarnedInTime.push(row);
    logReport(ctx, c, row, 'none');
    return;
  }
  if (code === 'window-passed') { R.windowPassed.push(row); return; }
  if (TRANSIENT.has(code) || SOFT_CODES.has(code)) { R.unchecked.push(row); return; }
  if (CHECK_CODES.has(code)) { R.needsCheck.push(row); needsAttention(ctx, c, row, { type: 'check', told: 'no' }); return; }
  count(R, code);
}

// ─── Asking the outside world (reads only) ───────────────────────────────────

async function squareState(lead, times) {
  try { return rules.squareStateOf(await io.squareBooking(s(lead.squareBookingId)), times.slotMs); }
  catch (err) { io.warn(`[ConsultCancel] Square could not be checked for lead ${s(lead.id)}: ${msg(err)}`); return { state: 'unknown' }; }
}
async function docState(lead) {
  try {
    const got = await io.docStatus(s(rules.countersignOf(lead).clientEnvelopeId));
    return (got && typeof got === 'object' && s(got.state)) ? got : { state: 'unknown' };
  } catch (err) { io.warn(`[ConsultCancel] Documenso could not be checked for lead ${s(lead.id)}: ${msg(err)}`); return { state: 'unknown' }; }
}

/** `rules.decide` on a fresh read, asking Square and Documenso when it says it needs them. */
async function decideFresh(ctx, c, lead, notes, mem, { fromScratch = false } = {}) {
  const { warn, simulated } = warnFor(ctx, c, mem);
  const base = {
    lead, now: ctx.now, fresh: true, notes, warn, warnTries: mem.warnTries,
    cancel: fromScratch ? {} : mem.cancel, envelopeAtWarn: mem.envelopeAtWarn,
  };
  let square, docStatus;
  let d = rules.decide(base);
  for (let i = 0; i < 3 && d.needs; i++) {
    if (d.needs === 'square') square = await squareState(lead, d.times);
    else if (d.needs === 'doc') docStatus = await docState(lead);
    else break;
    d = rules.decide({ ...base, square, docStatus });
  }
  return { d, square, docStatus, warn, simulated };
}

/** The agreement is signed in Documenso although the lead does not say so: let the normal signed path record it. */
async function signedLive(ctx, c, lead, mem, d) {
  const row = rowOf(c, lead, { ...d, code: 'signed-live', why: rules.whyOf('signed-live') });
  if (ctx.acting && !mem.signedRecorded) {
    try { await io.recordSigned(s(rules.countersignOf(lead).clientEnvelopeId)); mem.signedRecorded = true; }
    catch (err) {
      mem.signedTries = (mem.signedTries || 0) + 1;
      row.code = 'signed-live-not-recorded';
      row.why = 'The agreement is signed in Documenso, but the app could not record it just now. The consultation is not cancelled for the agreement.';
      io.warn(`[ConsultCancel] signed agreement could not be recorded for lead ${s(lead.id)}: ${msg(err)}`);
    }
  }
  ctx.result.signedLive.push(row);
}

/** What the notes say goes into the memory (so the next run does not have to read the lead again). */
function absorb(ctx, mem, mk) {
  if (ctx.em.mode === 'on') {
    mem.warn = (mk.warn && mk.warn.ok) ? mk.warn : (mem.warn && mem.warn.ok) ? mem.warn : (mk.warn || mem.warn || null);
    if (mem.sentUnrecorded && !(mk.warn && mk.warn.ok)) mem.warn = { at: mem.sentUnrecorded.at, ok: false, reasons: [], unconfirmed: true };
    mem.warnTries = Math.max(mk.warnTries, mem.warnTries || 0);
    mem.cancel = {
      claimed: mem.cancel.claimed || mk.cancel.claimed, emailed: mem.cancel.emailed || mk.cancel.emailed,
      done: mem.cancel.done || mk.cancel.done, recorded: mem.cancel.recorded || mk.cancel.recorded,
    };
  } else {
    if (mk.warn && mk.warn.ok) mem.warn = mk.warn;          // a real warning from an earlier "on" counts
    mem.cancel = { ...mk.cancel };
  }
}

// ─── WARN ────────────────────────────────────────────────────────────────────

async function postSentNote(ctx, c, id, sent) {
  const body = rules.warnSentNote({ slot: c.slot, sentAtMs: sent.at, reasons: sent.reasons, cutoffMs: c.times.cutoffMs });
  try { await io.postNote(id, body); return true; }
  catch (_) {
    await io.sleep(RETRY_MS);
    try { await io.postNote(id, body); return true; }
    catch (err) { io.warn(`[ConsultCancel] the "warning was sent" note could not be posted on lead ${id}: ${msg(err)}`); return false; }
  }
}

async function doWarn(ctx, c, lead, d, mem, mk) {
  const R = ctx.result;
  const id = s(lead.id);
  if (ctx.warns >= rules.MAX_WARNS_PER_RUN) { count(R, 'warn-next-run'); return; }
  ctx.warns++;

  // 1. The claim — before the email.
  let mine;
  try { mine = await io.postNote(id, rules.warnClaimNote({ slot: c.slot, email: lead.email })); }
  catch (err) {
    const why = 'The warning note could not be posted, so no email was sent. The app tries again at the next run.';
    if (strike(mem, 'warn', 'claim')) mem.resolved = { phase: 'warn', d: { action: 'none', code: 'lead-unread', reasons: d.reasons, why: 'The warning note could not be posted many times, so no email was sent. The client was not warned.' } };
    R.unchecked.push(rowOf(c, lead, { ...d, code: 'warn-claim-failed', why }));
    return;
  }
  mem.warnTries = (mem.warnTries || 0) + 1;
  mem.warn = { at: ctx.now, ok: false, reasons: [], unconfirmed: true };

  // 2. Two app instances: only the earliest open claim sends; the other takes its own claim back.
  try {
    const again = await io.readLead(id); R.counts.read++;
    const m2 = rules.readMarkers(again.notes, c.slot);
    const open = m2.warnClaimIds.filter((x) => !mk.warnClaimIds.includes(x)).sort((a, b) => (Number(a) || 0) - (Number(b) || 0));
    // Our own claim must be in what was read back. If it is not (Monday is behind), nothing is sent now.
    if (!(m2.warn && m2.warn.ok) && !open.includes(mine)) throw new Error('the claim is not on the lead yet');
    const lost = (m2.warn && m2.warn.ok) || (open.length && open[0] !== mine);
    if (lost) {
      // The other instance's claim is what counts now: forget ours, and read the lead again at the next run.
      try {
        await io.deleteNote(mine);
        mem.warn = (m2.warn && m2.warn.ok) ? m2.warn : null;
        mem.warnTries = Math.max(0, m2.warnClaimIds.length - 1);
      } catch (_) { /* our claim stays: it reads as "cannot tell", never as a warning */ }
      count(R, 'warn-claimed-elsewhere');
      return;
    }
  } catch (err) {
    // The notes could not be read back: nothing is sent. The claim is taken back so the next run starts clean.
    try { await io.deleteNote(mine); mem.warnTries--; mem.warn = mk.warn || null; } catch (_) { /* stays "cannot tell" */ }
    R.unchecked.push(rowOf(c, lead, { ...d, code: 'lead-unread', why: 'The lead could not be read just now, so no email was sent. The app tries again at the next run.' }));
    return;
  }

  const failed = async (error) => {
    const last = mem.warnTries >= rules.WARN_MAX_TRIES;
    try { await io.postNote(id, rules.warnFailedNote({ slot: c.slot, error, last })); mem.warn = { at: ctx.now, ok: false, reasons: [] }; }
    catch (_) { /* no failure note: the claim reads as "cannot tell" — no second email, no cancel */ }
    R.unchecked.push(rowOf(c, lead, { ...d, code: 'warn-failed', why: last
      ? 'The warning email did not go out. The app does not try again; the client was not warned, so this consultation will not be cancelled.'
      : 'The warning email did not go out. The app tries once more.' }));
  };

  // 3. The email is built only here. A missing form needs the client's link; no link code → no email.
  let email;
  try {
    let formUrl = '';
    if (d.reasons.includes('form')) {
      const code = s(lead.leadToken) || s(await io.ensureToken(id));
      if (!code) throw new Error('no link code could be made for the form');
      formUrl = `${io.baseUrl()}/consult/${encodeURIComponent(id)}?t=${encodeURIComponent(code)}`;
    }
    email = rules.warningEmail({ lead, reasons: d.reasons, times: c.times, formUrl });
  } catch (err) { await failed(err); return; }

  // 4-5. Send.
  // (the reply address and the stamp are named here too, where the send is — the words are built in the rules)
  try { await io.sendEmail({ ...email, replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId: id, kind: 'consult-cancel-warning' } }); }
  catch (err) { await failed(err); return; }

  // 6. Only the "was sent" note proves a warning. Until it is on the lead the warning does not count.
  const sent = { at: io.now(), reasons: d.reasons.slice() };
  mem.envelopeAtWarn = s(rules.countersignOf(lead).clientEnvelopeId);
  if (await postSentNote(ctx, c, id, sent)) {
    mem.warn = { at: sent.at, ok: true, reasons: sent.reasons };
    R.warned.push(rowOf(c, lead, { ...d, code: 'warned', why: rules.whyOf('warned') }, { warnedAt: iso(sent.at) }));
  } else {
    mem.sentUnrecorded = sent;
    const row = rowOf(c, lead, { ...d, code: 'warn-unconfirmed', why: rules.whyOf('warn-unconfirmed') });
    R.needsCheck.push(row);
    needsAttention(ctx, c, row, { type: 'check', told: 'no' });
  }
}

/** A warning email that went out while its note could not be posted: try the note again (one write a run). */
async function retrySentNote(ctx, c, mem) {
  const sent = mem.sentUnrecorded;
  if (await postSentNote(ctx, c, s(c.lead.id), sent)) {
    delete mem.sentUnrecorded;
    mem.warn = { at: sent.at, ok: true, reasons: sent.reasons };
    delete mem.resolved;
    _attention.delete(c.key);
  }
}

// ─── CANCEL ──────────────────────────────────────────────────────────────────

const sameReasons = (a, b) => a.length === b.length && a.every((r) => b.includes(r));

async function dropNotes(ids) {
  let ok = true;
  for (const id of ids) { try { await io.deleteNote(id); } catch (_) { ok = false; } }
  return ok;
}

/**
 * Steps 2-6 of a cancel (Square, Teams, Monday, the note, the client email). Every step in its own
 * try/catch; a failure is written down and the next step still runs. Safe to run again: a step this
 * process knows is done is skipped, and the client is emailed at most once for one booked time.
 */
async function finishCancel(ctx, c, lead, mem, { reasons, warnAt, noEmail = false, list }) {
  const R = ctx.result;
  const id = s(lead.id);
  const steps = mem.steps || (mem.steps = {});
  mem.reasons = reasons.slice();

  // 2. Square
  if (!(steps.square && steps.square.ok)) {
    try {
      const got = await io.cancelSquare(s(lead.squareBookingId));
      steps.square = { ok: true, did: got && got.cancelled ? 'cancelled' : 'already' };
      if (got && got.cancelled) mem.squareCancelled = true;
    } catch (err) { steps.square = { ok: false, text: s(io.squareErrorText(err)) || msg(err) }; }
  }

  // 3. Teams — a video meeting only; a meeting the app cannot find is NOT "deleted".
  if (s(lead.meetingType) === 'Virtual' && !(steps.meeting && steps.meeting.ok)) {
    if (!s(lead.zoomMeetingId)) steps.meeting = { ok: false, text: 'no meeting id on the lead' };
    else if (io.meetingProvider() !== 'teams') steps.meeting = { ok: false, text: 'the meeting was not made in Teams' };
    else {
      try {
        const got = await io.deleteMeeting(s(lead.zoomMeetingId));
        steps.meeting = (got && got.ok) ? { ok: true }
          : { ok: false, text: (got && got.notFound) ? 'the meeting was not found on the organiser\'s calendar' : 'the meeting could not be deleted' };
      } catch (err) { steps.meeting = { ok: false, text: msg(err) }; }
    }
  }

  // 4. Monday — one write; one retry.
  if (!(steps.monday && steps.monday.ok)) {
    const clearKeys = ['consultationHeld'];
    if (steps.square.ok) clearKeys.push('squareBookingId');
    if (steps.meeting && steps.meeting.ok) clearKeys.push('zoomMeetingId', 'meetingLink');
    const fields = { bookingStatus: 'Cancelled', cancelReason: rules.cancelReasonText({ reasons, atMs: ctx.now, steps }) };
    try { await io.updateLead(id, fields, { clearKeys }); steps.monday = { ok: true }; }
    catch (_) {
      await io.sleep(RETRY_MS);
      try { await io.updateLead(id, fields, { clearKeys }); steps.monday = { ok: true }; }
      catch (err) { steps.monday = { ok: false, text: msg(err) }; }
    }
  }

  // The client is told only when the cancel is recorded, or the Square appointment is really gone.
  const already = mem.cancel.emailed === true;
  const mayEmail = !noEmail && !already && (steps.monday.ok || mem.squareCancelled === true);
  // Has anything really been cancelled yet? While nothing has (Square refused, Monday refused, no meeting
  // deleted) NO "cancelled" note is posted: that note stops the client's reminders, and the consultation
  // may still go ahead. Only the claim stays; the next run tries again, or stops when the window has passed.
  const happened = steps.monday.ok || mem.squareCancelled === true || !!(steps.meeting && steps.meeting.ok) || already || mem.cancel.done === true;
  const toldNote = already ? 'already' : mayEmail ? 'now' : noEmail ? 'unknown' : 'no';
  let paidCents = null;
  try { paidCents = require('./consultPaymentService').paidState(lead).paidCents; } catch (_) { /* the note says "see Square" */ }

  // 5. The note staff read — the first time, and once more when the status write worked on a later run.
  if (happened && (!mem.cancel.done || (steps.monday.ok && !mem.cancel.recorded))) {
    try {
      await io.postNote(id, rules.cancelDoneNote({
        slot: c.slot, consultant: s(lead.assignedConsultant), reasons, warnedAtMs: warnAt, paidCents,
        directOn: io.rebookOpen(), steps, told: toldNote,
      }));
      mem.cancel.done = true;
      if (steps.monday.ok) mem.cancel.recorded = true;
    } catch (err) { io.error(`[ConsultCancel] the cancel note could not be posted on lead ${id}: ${msg(err)}`); }
  }

  // 6. The client email — at most once for this booked time (the marker goes first).
  if (mayEmail) {
    let marked = false, mine = '';
    try { mine = await io.postNote(id, rules.cancelEmailNote({ slot: c.slot, email: lead.email })); marked = true; mem.cancel.emailed = true; }
    catch (err) { steps.email = { ok: false, text: 'the email note could not be posted' }; }
    // Two app instances (a deploy overlap): only the EARLIEST email marker sends. The notes are read once more;
    // when they cannot be read the email still goes (our marker is on the lead — a client left untold is worse).
    if (marked) {
      try {
        const again = await io.readLead(id); R.counts.read++;
        const marks = rules.readMarkers(again && again.notes, c.slot).cancelEmailIds.slice().sort((a, b) => (Number(a) || 0) - (Number(b) || 0));
        if (marks.length && marks.includes(mine) && marks[0] !== mine) { marked = false; steps.email = { ok: true, did: 'elsewhere' }; }
      } catch (_) { /* cannot tell → send */ }
    }
    if (marked) {
      try {
        await io.sendEmail({ ...rules.cancelEmail({ lead, reasons, times: c.times }), replyTo: require('../utils/clientContact').CLIENT_REPLY_TO, tag: { leadId: id, kind: 'consult-cancelled' } });
        steps.email = { ok: true };
      }
      catch (err) {
        steps.email = { ok: false, text: msg(err) };
        try { await io.postNote(id, rules.cancelEmailFailedNote({ slot: c.slot, error: err })); } catch (_) { /* logged below */ }
        io.error(`[ConsultCancel] the cancel email failed for lead ${id}: ${msg(err)}`);
      }
    }
  }

  const told = (already || (steps.email && steps.email.ok)) ? 'yes' : noEmail ? 'unknown' : 'no';
  const row = rowOf(c, lead, { code: steps.monday.ok ? 'cancelled' : 'cancel-unfinished', reasons,
    why: steps.monday.ok ? 'The consultation was cancelled.'
      : happened ? 'The automatic cancel started and did not finish.'
      : 'The automatic cancel started, but nothing could be cancelled yet. The consultation is still booked; the app tries again at the next run.' },
    { steps: { ...steps }, told, paid: rules.paidWords(paidCents), ...(Number.isFinite(warnAt) ? { warnedAt: iso(warnAt) } : {}) });
  if (steps.monday.ok) {
    mem.finished = true;
    // Cancelled without an email the app can vouch for: staff must tell the client — the line stays (keep)
    // although the lead is no longer Booked, until 7 days after the consultation time.
    if (told === 'unknown' && ctx.acting) _attention.set(c.key, { ...row, type: 'interrupted', told, keep: true, at: iso(ctx.now), slotMs: c.times.slotMs });
    else _attention.delete(c.key);
    _capLog.delete(c.key);
    list.push(row);
    io.log(`[ConsultCancel] cancelled the consultation of lead ${id} on ${c.slot} (${reasons.join(' + ')})`);
  } else {
    R.interrupted.push(row);
    needsAttention(ctx, c, row, { type: 'interrupted', told });
    ctx.refresh = ctx.refresh || 'consult auto-cancel did not finish';
    io.error(`[ConsultCancel] the cancel of lead ${id} on ${c.slot} did not finish — Booking Status could not be set; tried again at the next run`);
  }
}

/** One cancel, from the claim on — the whole of it inside the lead's lock. */
async function doCancel(ctx, x) {
  const { c, mem } = x;
  const R = ctx.result;
  const id = s(x.lead.id);
  const out = await io.withLeadLock(id, LOCK_WAIT_MS, async () => {
    // 1. The claim. Not posted → nothing else is done.
    let mine;
    try { mine = await io.postNote(id, rules.cancelClaimNote({ slot: c.slot })); }
    catch (err) {
      const why = 'The cancel note could not be posted, so nothing was done. The app tries again at the next run.';
      if (strike(mem, 'cancel', 'claim')) mem.resolved = { phase: 'cancel', d: { action: 'none', code: 'lead-unread', reasons: x.d.reasons, why: 'The cancel note could not be posted many times, so nothing was done. This consultation is not cancelled.' } };
      R.unchecked.push(rowOf(c, x.lead, { ...x.d, code: 'cancel-claim-failed', why }));
      return 'no-claim';
    }
    // Read the lead again and decide again on THAT read.
    let again;
    try { again = await io.readLead(id); R.counts.read++; if (!again || !again.lead) throw new Error('the lead is gone'); }
    catch (err) {
      await dropNotes([mine]);
      R.unchecked.push(rowOf(c, x.lead, { ...x.d, code: 'lead-unread', why: 'The lead could not be read again just before the cancel. Nothing was done; the app tries again at the next run.' }));
      return 'unread';
    }
    const lead = again.lead;
    const m2 = rules.readMarkers(again.notes, c.slot);
    const claims = m2.cancelClaimIds.slice().sort((a, b) => (Number(a) || 0) - (Number(b) || 0));
    if (!claims.includes(mine)) {            // our own claim is not in what was read back (Monday is behind): nothing is done now
      await dropNotes([mine]);
      R.unchecked.push(rowOf(c, x.lead, { ...x.d, code: 'lead-unread', why: 'The cancel note was not on the lead when it was read again. Nothing was done; the app tries again at the next run.' }));
      return 'unread';
    }
    if (claims[0] !== mine) {                // another app instance was first
      await dropNotes([mine]);
      count(R, 'cancel-claimed-elsewhere');
      return 'elsewhere';
    }
    const look = s(lead.bookedSlot) === c.slot ? await decideFresh(ctx, c, lead, again.notes, mem, { fromScratch: true }) : { d: { action: 'skip', code: 'slot-changed', reasons: [], why: '' } };
    const d2 = look.d;
    if (d2.signedLive) await signedLive(ctx, c, lead, mem, d2);
    if (d2.action !== 'cancel' || !sameReasons(d2.reasons, x.d.reasons)) {
      await dropNotes([mine]);
      if (TRANSIENT.has(d2.code)) {
        // Not again and again: each try posts a note and takes it back.
        if (strike(mem, 'cancel', 'claim-check', CLAIM_RETRY_MAX)) mem.resolved = { phase: 'cancel', d: slim(d2) };
        R.unchecked.push(rowOf(c, lead, d2));
        return 'unchecked';
      }
      const row = rowOf(c, lead, { ...d2, code: 'ready-at-cutoff', why: `Something changed just before the cancel, so nothing was cancelled. ${d2.why || rules.whyOf(d2.code)}`.trim() });
      R.readyAtCutoff.push(row);
      mem.resolved = { phase: 'cancel', d: slim({ ...d2, code: 'ready-at-cutoff', why: row.why }), list: 'readyAtCutoff' };
      return 'changed';
    }
    mem.cancel.claimed = true;
    mem.claimIds = (mem.claimIds || []).concat(mine);
    _day.n++;
    await finishCancel(ctx, c, lead, mem, { reasons: d2.reasons, warnAt: mem.warn && mem.warn.at, list: R.cancelled });
    return 'done';
  });
  if (out && out.busy) R.unchecked.push(rowOf(c, x.lead, { ...x.d, code: 'lead-busy', why: 'The lead was busy with other work just now. Nothing was done; the app tries again at the next run.' }));
}

/** A cancel that started (its claim is on the lead) while the lead still reads Booked. */
async function doResume(ctx, c, lead, d, mem, mk, fr) {
  const R = ctx.result;
  const id = s(lead.id);
  // A claim this process did not post, only minutes old: another app instance (a deploy overlap) is working
  // on this cancel right now. Left alone; looked at again at the next run.
  if (!mem.steps && !(mem.claimIds && mem.claimIds.length)) {
    const newest = Math.max(-Infinity, ...(mk.cancelClaims || []).map((x) => x.at).filter(Number.isFinite));
    if (ctx.now - newest < CLAIM_FRESH_MS) {
      R.unchecked.push(rowOf(c, lead, { ...d, code: 'cancel-in-progress', why: 'An automatic cancel started on this consultation a few minutes ago. The app looks again at the next run.' }));
      return;
    }
  }
  const out = await io.withLeadLock(id, LOCK_WAIT_MS, async () => {
    const sq = await squareState(lead, c.times);
    const steps = mem.steps || {};
    if (sq.state === 'cancelled') { mem.steps = { ...steps, square: { ok: true, did: 'already' } }; mem.squareCancelled = true; }
    const reached = sq.state === 'cancelled' || mem.cancel.emailed || mem.squareCancelled
      || !!((steps.square && steps.square.ok) || (steps.meeting && steps.meeting.ok) || (steps.monday && steps.monday.ok));
    const warnReasons = (mem.warn && Array.isArray(mem.warn.reasons)) ? mem.warn.reasons : [];
    const warnAt = mem.warn && mem.warn.ok ? mem.warn.at : undefined;

    if (reached) {
      // Something already reached the outside world: finish it, at any time before the consultation.
      let reasons = mem.reasons || d.reasons.filter((r) => warnReasons.includes(r));
      if (!reasons.length) reasons = warnReasons.length ? warnReasons : d.reasons;
      // A long note list with no trace of the cancel in it: the email marker cannot be seen → no email.
      const blind = fr.notesFull && !mk.cancel.claimed && !mk.cancel.done && !mk.cancel.emailed;
      // Nothing is missing any more (the client got ready after the cancel started), and this process does not
      // know what the cancel was for: no "you were not ready" email — staff tell the client.
      const nothingMissing = !d.reasons.length && !mem.reasons;
      await finishCancel(ctx, c, lead, mem, { reasons, warnAt, noEmail: blind || nothingMissing || !reasons.length, list: R.resumed });
      return 'finished';
    }
    if (sq.state === 'unknown') {
      R.unchecked.push(rowOf(c, lead, { ...d, code: 'square-unchecked', why: rules.whyOf('square-unchecked') }));
      return 'unchecked';
    }
    const phase = rules.phaseOf(c.times, ctx.now);
    if (phase === 'cancel') {
      // Only the claim exists: decide again from scratch, with every check.
      const look = await decideFresh(ctx, c, lead, fr.notes, mem, { fromScratch: true });
      if (look.d.signedLive) await signedLive(ctx, c, lead, mem, look.d);
      if (look.d.action === 'cancel') {
        if (_tripped) { hold(ctx, c, lead, look.d, _tripped.why); return 'held'; }
        _day.n++;
        await finishCancel(ctx, c, lead, mem, { reasons: look.d.reasons, warnAt, list: R.resumed });
        return 'finished';
      }
      if (TRANSIENT.has(look.d.code)) { R.unchecked.push(rowOf(c, lead, look.d)); return 'unchecked'; }
      await dropNotes(mk.cancelClaimIds);
      mem.cancel.claimed = false;
      const row = rowOf(c, lead, { ...look.d, code: 'ready-at-cutoff', why: `Something changed just before the cancel, so nothing was cancelled. ${look.d.why || ''}`.trim() });
      R.readyAtCutoff.push(row);
      mem.resolved = { phase, d: slim({ ...look.d, code: 'ready-at-cutoff', why: row.why }), list: 'readyAtCutoff' };
      return 'changed';
    }
    // Only the claim exists and the window has passed: nothing is cancelled; the consultation goes ahead.
    const gone = await dropNotes(mk.cancelClaimIds);
    if (!gone || !mk.cancelClaimIds.length) {
      try { await io.postNote(id, rules.cancelStoppedNote({ slot: c.slot })); } catch (err) { io.error(`[ConsultCancel] the "cancel was stopped" note could not be posted on lead ${id}: ${msg(err)}`); }
    }
    mem.cancel.claimed = false;
    const row = rowOf(c, lead, { ...d, code: 'cancel-stopped', why: 'The automatic cancel started and was stopped: nothing was cancelled. The consultation goes ahead.' }, { told: 'no' });
    R.interrupted.push(row);
    needsAttention(ctx, c, row, { type: 'interrupted', told: 'no', stopped: true });
    mem.resolved = { phase, d: slim(row), list: 'interrupted', extra: { told: 'no' } };
    return 'stopped';
  });
  if (out && out.busy) R.unchecked.push(rowOf(c, lead, { ...d, code: 'lead-busy', why: 'The lead was busy with other work just now. Nothing was done; the app tries again at the next run.' }));
}

// ─── The breaker ─────────────────────────────────────────────────────────────

/** heldWhy: 'run' | 'day' | 'reads' (the breaker, and which limit) | 'next' (the 6th+ of a run: looked at again in 15 minutes). */
function hold(ctx, c, lead, d, heldWhy = 'run') {
  const row = rowOf(c, lead, { ...d, code: 'held', why: rules.heldWords(heldWhy) }, { heldWhy });
  ctx.result.heldByCap.push(row);
  if (ctx.acting && heldWhy !== 'next') _capLog.set(c.key, { ...row, at: iso(ctx.now), slotMs: c.times.slotMs });
}

async function settleDue(ctx) {
  const R = ctx.result;
  const due = ctx.due;
  if (!ctx.acting) {
    for (const x of due) {
      const row = rowOf(x.c, x.lead, x.d, { ...(x.simulated ? { simulated: true } : {}), ...(x.warnAt ? { warnedAt: iso(x.warnAt) } : {}) });
      R.wouldCancel.push(row);
      logReport(ctx, x.c, row, 'cancel');
    }
    for (const x of ctx.unread) R.heldByCap.push(rowOf(x.c, x.c.lead, { ...x.d, code: 'held', why: 'Too many consultations were close to the 24-hour mark at once. This one was not looked at in this run.' }));
    if (due.length > rules.MAX_CANCELS_PER_RUN || ctx.unread.length) R.capHit = true;
    return;
  }
  const today = rules.torontoDayOf(ctx.now);
  if (_day.day !== today) _day = { day: today, n: 0 };
  if (!ctx.release && !_tripped) {
    const why = ctx.unread.length ? 'reads'
      : due.length > rules.MAX_CANCELS_PER_RUN ? 'run'
      : (due.length && _day.n + due.length > rules.MAX_CANCELS_PER_DAY) ? 'day' : '';
    if (why) {
      const n = due.length + ctx.unread.length;
      _tripped = { at: iso(ctx.now), due: n, why };
      R.capHit = true;
      ctx.refresh = 'consult auto-cancel stopped';
      io.error(`[ConsultCancel] BREAKER — ${n} consultation${n === 1 ? '' : 's'} due to be cancelled at once${why === 'day' ? ' (over the limit for one day)' : ''}; none was cancelled. `
        + 'Nothing more is cancelled until a named admin lets it carry on (POST /admin/consult-auto-cancel/run with release).');
    }
  }
  for (const x of ctx.unread) hold(ctx, x.c, x.c.lead, x.d, _tripped ? _tripped.why : 'next');
  if (_tripped) { for (const x of due) hold(ctx, x.c, x.lead, x.d, _tripped.why); return; }
  let started = 0;
  for (const x of due) {
    if (started >= rules.MAX_CANCELS_PER_RUN) { hold(ctx, x.c, x.lead, x.d, 'next'); continue; }
    started++;
    try { await doCancel(ctx, x); }
    catch (err) { io.error(`[ConsultCancel] the cancel of lead ${s(x.lead.id)} failed: ${msg(err)}`); count(R, 'error'); }
  }
}

// ─── One lead ────────────────────────────────────────────────────────────────

function replay(ctx, c, mem) {
  const r = mem.resolved;
  if (r.list && ctx.result[r.list]) { ctx.result[r.list].push(rowOf(c, c.lead, r.d, r.extra || {})); return; }
  place(ctx, c, c.lead, r.d, mem, r.extra || {});
}

/** Stage B: read the lead and its notes, decide on that, and act (or list what would be done). */
async function examine(ctx, c, mem, phase, { readyLook = false } = {}) {
  const R = ctx.result;
  const id = s(c.lead.id);
  let fr;
  try { fr = await io.readLead(id); R.counts.read++; }
  catch (err) {
    io.warn(`[ConsultCancel] lead ${id} could not be read: ${msg(err)}`);
    const d = { action: 'none', code: 'lead-unread', reasons: [], why: 'The lead could not be read just now. Nothing was done; it is looked at again at the next run.' };
    // Monday keeps failing: not read for ever (each try is one more call) — at most 16 times in one phase.
    if (strike(mem, phase, 'unread')) { mem.resolved = { phase, d }; if (readyLook) mem.readyChecked = true; }
    R.unchecked.push(rowOf(c, c.lead, d));
    return;
  }
  if (phase === 'late') mem.lateChecked = true;
  if (readyLook) mem.readyChecked = true;
  if (!fr || !fr.lead) { count(R, 'gone'); mem.resolved = { phase, d: { action: 'none', code: 'gone', reasons: [], why: '' } }; return; }
  const lead = fr.lead;
  if (s(lead.bookedSlot) !== c.slot) { count(R, 'slot-changed'); return; }   // the new time is seen at the next run

  const mk = rules.readMarkers(fr.notes, c.slot);
  absorb(ctx, mem, mk);
  const look = await decideFresh(ctx, c, lead, fr.notes, mem);
  const d = look.d;
  const warnAt = look.warn && look.warn.ok ? look.warn.at : undefined;
  if (d.signedLive) await signedLive(ctx, c, lead, mem, d);

  // The form's note is on the lead but its flag is not (the save wrote the note and then failed): set the flag.
  if (ctx.acting && !mem.healed && s(lead.preConsultSubmitted) !== 'Yes'
    && (fr.notes || []).some((n) => s(n && n.text).includes(rules.FORM_NOTE_TEXT))) {
    mem.healed = true;
    try { await io.updateLead(id, { preConsultSubmitted: 'Yes' }); } catch (err) { io.warn(`[ConsultCancel] the form flag could not be set on lead ${id}: ${msg(err)}`); }
  }

  if (d.action === 'warn') {
    if (ctx.acting) return doWarn(ctx, c, lead, d, mem, mk);
    const row = rowOf(c, lead, d);
    R.wouldWarn.push(row);
    logReport(ctx, c, row, 'warn');
    if (!ctx.dryRun && ctx.em.mode === 'report') mem.warn = { at: ctx.now, ok: true, reasons: d.reasons.slice() };   // the warning it would have sent
    return;
  }
  if (d.action === 'cancel') {                                   // counted first; cancelled after the loop
    ctx.due.push({ c, lead, d, mem, simulated: look.simulated, warnAt });
    // A test run does nothing about it, so it need not read the lead again in this phase.
    if (!ctx.dryRun && ctx.em.mode === 'report') {
      mem.resolved = { phase, d: slim(d), list: 'wouldCancel', extra: { ...(look.simulated ? { simulated: true } : {}), ...(warnAt ? { warnedAt: iso(warnAt) } : {}) } };
    }
    return;
  }
  if (d.action === 'resume') {
    if (ctx.acting) return doResume(ctx, c, lead, d, mem, mk, fr);
    R.interrupted.push(rowOf(c, lead, d, { told: mk.cancel.emailed ? 'yes' : 'no' }));
    if (!ctx.dryRun) mem.resolved = { phase, d: slim(d), list: 'interrupted', extra: { told: mk.cancel.emailed ? 'yes' : 'no' } };
    return;
  }

  // Nothing to do. Remember it, so the lead is not read again in this phase.
  if (TRANSIENT.has(d.code)) {
    mem.tries = mem.tries || {};
    mem.tries[phase] = (mem.tries[phase] || 0) + 1;
    if (mem.tries[phase] >= TRANSIENT_MAX) mem.resolved = { phase, d: slim(d), extra: { simulated: look.simulated, warnAt } };
  } else if (d.code !== 'signed-live' || mem.signedRecorded || !ctx.acting || (mem.signedTries || 0) >= SIGNED_RETRY_MAX) {
    mem.resolved = { phase, d: slim(d), extra: { simulated: look.simulated, warnAt } };
  }
  place(ctx, c, lead, d, mem, { simulated: look.simulated, warnAt });
}

/** Stage A for one booked lead inside 48 hours: decide from the shared copy; read the lead only when needed. */
async function lookAt(ctx, c) {
  const R = ctx.result;
  const mem = memOf(ctx, c);
  if (mem.finished) { count(R, 'done'); return; }
  if (ctx.acting && mem.sentUnrecorded) await retrySentNote(ctx, c, mem);

  const { warn, simulated } = warnFor(ctx, c, mem);
  const d = rules.decide({ lead: c.lead, now: ctx.now, fresh: false, warn, warnTries: mem.warnTries, cancel: mem.cancel, envelopeAtWarn: mem.envelopeAtWarn });
  const phase = rules.phaseOf(c.times, ctx.now);
  // After the window (effective on only): ONE read, to find a cancel that a restart left half done.
  const lateLook = ctx.acting && d.code === 'window-passed' && !mem.lateChecked;
  // The list copy says "ready" inside the last 24 hours (effective on only): ONE read per lead per process,
  // a few a run. A cancel that reached Square or the client and then lost its Monday write — and whose
  // client has since filled in the form or signed — is found only this way after a restart (the memory is gone).
  const readyLook = ctx.acting && d.code === 'ready' && !mem.readyChecked && (phase === 'cancel' || phase === 'late')
    && !(mem.resolved && mem.resolved.phase === phase) && ctx.readyReads < MAX_READY_READS_PER_RUN;
  if (d.needs !== 'fresh' && !lateLook && !readyLook) {
    place(ctx, c, c.lead, d, mem, { simulated, warnAt: warn && warn.ok ? warn.at : undefined });
    return;
  }
  if (mem.resolved && mem.resolved.phase === phase && !(ctx.acting && mem.cancel.claimed)) { replay(ctx, c, mem); return; }
  if (readyLook) { ctx.readyReads++; await examine(ctx, c, mem, phase, { readyLook: true }); return; }
  if (phase === 'cancel') {
    if (ctx.cancelReads >= rules.MAX_CANCEL_READS_PER_RUN) { ctx.unread.push({ c, d }); return; }   // no more reads in this run
    ctx.cancelReads++;
  }
  await examine(ctx, c, mem, phase);
}

// ─── The run ─────────────────────────────────────────────────────────────────

function blankResult(ctx) {
  return {
    at: iso(ctx.now), mode: ctx.em.mode, switch: ctx.em.switch, blockedBy: ctx.em.blockedBy.slice(), dryRun: ctx.dryRun,
    since: iso(_since[ctx.em.mode] || ctx.now), copy: { ageMs: null, from: '' },
    wouldWarn: [], wouldCancel: [], warned: [], cancelled: [], resumed: [], dueSoon: [],
    notWarnedInTime: [], windowPassed: [], unchecked: [], signedLive: [], readyAtCutoff: [], needsCheck: [],
    heldByCap: [], interrupted: [], skipped: {}, tripped: null, capHit: false, counts: { looked: 0, read: 0 },
    reported: [], capHits: [], attention: [],
  };
}

function ageWords(copy) {
  if (!copy || !Number.isFinite(copy.ageMs)) return '';
  if (copy.from === 'read') return 'The booked leads were read from the Lead Board just now.';
  const min = Math.round(copy.ageMs / 60000);
  return min < 1 ? 'The list of leads is less than a minute old.' : `The list of leads is ${min} minute${min === 1 ? '' : 's'} old.`;
}
function finishResult(ctx) {
  const R = ctx.result;
  R.tripped = _tripped ? { ..._tripped } : null;
  R.reported = sticky(_reportLog);
  R.capHits = sticky(_capLog);
  R.attention = sticky(_attention);
  R.words = stateWords(ctx.em, _tripped);
  const since = _since[ctx.em.mode] || ctx.now;
  R.watchingSince = `Watching since ${rules.formatToronto(since)} (Toronto time).${ctx.em.mode === 'report' ? ' The test-run list starts again when the app restarts.' : ''}`;
  R.copyAge = ageWords(R.copy);
  return R;
}

async function sweep(ctx) {
  const R = ctx.result;
  prune(ctx.now);
  if (ctx.acting && ctx.release && _tripped) { io.log('[ConsultCancel] the breaker was released by a named admin'); _tripped = null; _capLog.clear(); }

  const got = await io.leads({ person: ctx.dryRun });
  const all = (got && Array.isArray(got.leads)) ? got.leads : [];
  R.copy = { ageMs: got && Number.isFinite(got.ageMs) ? got.ageMs : null, from: s(got && got.from) };

  // A line about an unfinished cancel or a lead to check leaves once the lead is no longer Booked.
  if (!ctx.dryRun && (_attention.size || _capLog.size)) {
    const status = new Map(all.filter(Boolean).map((l) => [s(l.id), s(l.bookingStatus)]));
    for (const log of [_attention, _capLog]) for (const [k, r] of log) if (!r.keep && status.get(r.leadId) !== 'Booked') log.delete(k);
  }

  const cands = [];
  for (const lead of all) {
    if (!lead || s(lead.bookingStatus) !== 'Booked') continue;
    const slot = s(lead.bookedSlot);
    const times = rules.timesOf(slot);
    if (!times) continue;
    const ahead = times.slotMs - ctx.now;
    if (!(ahead > 0 && ahead <= rules.WARN_LEAD_H * HOUR)) continue;
    cands.push({ lead, slot, times, key: `${s(lead.id)}|${slot}` });
  }
  cands.sort((a, b) => a.times.slotMs - b.times.slotMs);
  R.counts.looked = cands.length;

  for (const c of cands) {
    try { await lookAt(ctx, c); }
    catch (err) { io.error(`[ConsultCancel] lead ${s(c.lead.id)} could not be looked at: ${msg(err)}`); count(R, 'error'); }
  }
  await settleDue(ctx);
}

/**
 * One run. Never throws.
 * @param {object} [o]
 *   dryRun   the preview: the same reads, nothing done, nothing remembered
 *   release  a named admin lets a stopped breaker carry on (this run cancels at most 5)
 *   now      ms (tests)
 */
async function runOnce({ dryRun = false, release = false, now } = {}) {
  let em;
  try { em = effectiveMode(); } catch (err) { return { mode: 'off', error: msg(err) }; }
  if (em.mode === 'off') return { mode: 'off' };          // before any read: zero calls while the switch is off
  if (dryRun) { if (_previewing) return { status: 'already-running', mode: em.mode }; _previewing = true; }
  else { if (_running) return { status: 'already-running', mode: em.mode }; _running = true; }
  let ctx = null;
  try {
    const at = Number.isFinite(now) ? now : io.now();
    if (!dryRun && !_since[em.mode]) _since[em.mode] = at;
    ctx = { now: at, em, dryRun: !!dryRun, release: !!release && !dryRun, acting: !dryRun && em.mode === 'on',
      warns: 0, cancelReads: 0, readyReads: 0, due: [], unread: [], refresh: '' };
    ctx.result = blankResult(ctx);
    try { await sweep(ctx); }
    catch (err) { ctx.result.error = msg(err); io.error(`[ConsultCancel] the run failed: ${msg(err)}`); }
    const R = finishResult(ctx);
    if (!dryRun) {
      _last = R;
      // Needs attention re-reads the boards, so it is asked only for a stopped breaker or an unfinished cancel,
      // and at most once in 6 hours. Everything else shows at its next check (07:00, or "Check now").
      if (ctx.refresh && at - _lastRefreshAt >= REFRESH_EVERY_MS) {
        _lastRefreshAt = at;
        try { Promise.resolve(io.refreshAttention(ctx.refresh)).catch(() => {}); } catch (_) { /* its own log says why */ }
      }
    }
    return R;
  } catch (err) {
    try { io.error(`[ConsultCancel] the run failed: ${msg(err)}`); } catch (_) { /* never throws */ }
    return { at: iso(Number.isFinite(now) ? now : Date.now()), mode: em.mode, switch: em.switch, blockedBy: em.blockedBy, dryRun: !!dryRun, error: msg(err) };
  } finally {
    if (dryRun) _previewing = false; else _running = false;
  }
}

/** The last real run, with the sticky lists as they are now; null when there was none. (Needs attention reads this.) */
function lastRun() {
  if (!_last) return null;
  return { ..._last, tripped: _tripped ? { ..._tripped } : null, reported: sticky(_reportLog), capHits: sticky(_capLog), attention: sticky(_attention) };
}

function _resetForTests() {
  _mem = { on: new Map(), report: new Map() };
  _running = false; _previewing = false; _last = null;
  _since = { on: 0, report: 0 };
  _tripped = null; _day = { day: '', n: 0 }; _lastRefreshAt = 0;
  _reportLog.clear(); _capLog.clear(); _attention.clear();
}
const _state = () => ({ seen: _mem.on, simSeen: _mem.report, tripped: _tripped, day: { ..._day }, running: _running, previewing: _previewing });

module.exports = { runOnce, effectiveMode, lastRun, stateWords, STATE_WORDS, io, _resetForTests, _state };
