'use strict';

/**
 * Automatic cancel of consultations that are not ready — THE RULES (pure).
 *
 * Gauri's list: before a consultation the client must have paid, the time must be
 * blocked, and the pre-consultation form must be filled in and the consultation
 * agreement signed — "Consultation should automatically be cancelled if these above
 * things are not done". Faran's answers (2026-12-14):
 *   - only consultations booked AND paid on the app's booking page, whose form and
 *     agreement were really sent (never staff bookings, direct consultations, free /
 *     waived, walk-ins, test names, leads that already moved on);
 *   - ONE warning email about 48 hours before, naming what is missing;
 *   - cancelled 24 hours before (Toronto) if it is still not done — and only when a
 *     warning is PROVEN sent at least 6 hours before that 24-hour mark;
 *   - no refund by the app; staff decide in Square.
 *
 * This file decides and writes words. It calls nothing: no Monday, no Square, no
 * Graph, no Documenso, no email. The sweep (consultAutoCancelService) reads, hands
 * the facts in, and does what `decide` says. Everything here is safe to call from
 * a test or a page.
 *
 * The two email texts were APPROVED by Faran on 2026-12-15, as written. Do not change
 * their words without a new approval. WARN_TEXT_APPROVED and CANCEL_TEXT_APPROVED are
 * the gates: if either is false the switch "on" behaves as "report" (nothing is
 * emailed, cancelled or changed).
 */

const { consultReady } = require('../utils/consultReady');
const directClient = require('../utils/directClient');
const directConsult = require('../utils/directConsult');
const clientContact = require('../utils/clientContact');

// ─── Gates (code constants — both texts approved by Faran 2026-12-15) ───

const WARN_TEXT_APPROVED   = true;
const CANCEL_TEXT_APPROVED = true;

// ─── Constants ───────────────────────────────────────────────────────────────

const HOUR = 3600000;
const MIN  = 60000;
const TZ   = 'America/Toronto';

const WARN_LEAD_H         = 48;   // warn from this many hours before the slot
const CUTOFF_H            = 24;   // must be ready this many hours before the slot
const MIN_NOTICE_H        = 6;    // a warning counts only if it went out at least this long before the cutoff
const CANCEL_WINDOW_H     = 4;    // a cancel may START from the cutoff until 4h after it; later = never
const MAX_CANCELS_PER_RUN = 5;    // more than this due in one run = the breaker trips, NONE is cancelled
const MAX_CANCELS_PER_DAY = 8;    // Toronto day; reaching it trips the breaker too
const MAX_CANCEL_READS_PER_RUN = 12; // fresh reads spent on cancel candidates in one run
const MAX_WARNS_PER_RUN   = 10;
const WARN_MAX_TRIES      = 2;
const COPY_MAX_AGE_MS     = 20 * MIN; // how old a shared copy of the leads the scheduled run accepts
const REMINDER_HOLD_MS    = 20 * MIN; // how long after the cutoff the 24h reminder is held back for a warned lead
const SQUARE_TIME_TOLERANCE_MS = 60 * 1000;
const SLOT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

// The office's own test records, by name — the same words as kpiService.TEST_NAME_RE (a test keeps them the same).
const TEST_NAME_RE = /\btest client\b|\be2e\b/i;
// A Square booking in one of these states no longer holds its time — the same list as
// squareBookingsService.TERMINAL_BOOKING_STATUSES (a test keeps them the same).
const SQUARE_TERMINAL = Object.freeze(['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']);

// Words other parts of the app write in a lead's notes (read here, never written here).
const FORM_NOTE_TEXT        = 'Pre-Consultation Form submitted';                       // consultationService (the form save)
const PACKAGE_FAIL_TEXTS    = ['Consultation package email FAILED', 'Consultation package NOT sent automatically'];
const TIME_IN_DOUBT_TEXTS   = ['Two clients are booked for the same time', 'Paid after the slot hold had expired'];   // bookingService
const FREE_TXN              = 'free-config';

const s = (v) => { try { return String(v == null ? '' : v).trim(); } catch (_) { return ''; } };
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plain = (v) => String(v == null ? '' : v).replace(/<[^>]*>/g, '');
const REASONS = ['form', 'agreement'];
const cleanReasons = (list) => REASONS.filter((r) => (Array.isArray(list) ? list : []).includes(r));

// ─── Time (Toronto, DST-aware) ───────────────────────────────────────────────

/** "YYYY-MM-DD HH:MM" Toronto wall time → UTC ms. The same sum as meetingService / postConsultService (a test compares them). */
function torontoSlotToUTC(slotStr) {
  const [d, t] = String(slotStr).split(' ');
  if (!d || !t) return NaN;
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  const utcGuess = Date.UTC(y, mo - 1, da, h, mi);
  if (!Number.isFinite(utcGuess)) return NaN;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(new Date(utcGuess));
  const m = {}; for (const p of parts) m[p.type] = p.value;
  const asUTC = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour % 24, +m.minute);
  return utcGuess - (asUTC - utcGuess);
}

const WALL_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const WORD_FMT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });

/** UTC ms → the Toronto wall clock as stored on a lead: "YYYY-MM-DD HH:MM" ('' when the time cannot be read). */
function formatToronto(ms) {
  if (!Number.isFinite(ms)) return '';
  const f = {}; for (const p of WALL_FMT.formatToParts(new Date(ms))) f[p.type] = p.value;
  return `${f.year}-${f.month}-${f.day} ${f.hour === '24' ? '00' : f.hour}:${f.minute}`;
}
const torontoDayOf = (ms) => formatToronto(ms).slice(0, 10);

function wordParts(ms) {
  const f = {}; for (const p of WORD_FMT.formatToParts(new Date(ms))) f[p.type] = p.value;
  const pm = /p/i.test(f.dayPeriod || '');
  return { weekday: f.weekday, month: f.month, day: f.day, time: `${f.hour}:${f.minute} ${pm ? 'p.m.' : 'a.m.'}` };
}
/** "Saturday, December 20" (Toronto). */
function dayWords(ms) { if (!Number.isFinite(ms)) return ''; const p = wordParts(ms); return `${p.weekday}, ${p.month} ${p.day}`; }
/** "2:00 p.m." (Toronto). */
function timeWords(ms) { return Number.isFinite(ms) ? wordParts(ms).time : ''; }
/** "Sat, Dec 19 at 2:00 p.m." (Toronto) — for staff notes. */
function shortWhen(ms) {
  if (!Number.isFinite(ms)) return '';
  const p = wordParts(ms);
  return `${p.weekday.slice(0, 3)}, ${p.month.slice(0, 3)} ${p.day} at ${p.time}`;
}

/**
 * The four marks around one slot, in UTC ms — all ELAPSED hours (on the two DST days
 * "24 hours before" is a different clock time from the slot's own; the emails print it
 * from cutoffMs). null when the slot is not a real Toronto time: wrong shape, cannot be
 * converted, or does not round-trip (02:30 on the night the clocks skip an hour).
 * The app's converter is also an hour out for a slot in the first hours after a clock
 * change (03:00-06:59 that one morning); such a slot does not round-trip either, so it
 * reads as "cannot be read" and is never cancelled — the safe side.
 */
function timesOf(slot, { toUtc = torontoSlotToUTC } = {}) {
  const text = s(slot);
  if (!SLOT_RE.test(text)) return null;
  const slotMs = toUtc(text);
  if (!Number.isFinite(slotMs)) return null;
  if (formatToronto(slotMs) !== text) return null;
  const cutoffMs = slotMs - CUTOFF_H * HOUR;
  return {
    slotMs,
    warnFromMs: slotMs - WARN_LEAD_H * HOUR,
    warnUntilMs: cutoffMs - MIN_NOTICE_H * HOUR,
    cutoffMs,
    cancelUntilMs: cutoffMs + CANCEL_WINDOW_H * HOUR,
  };
}

/** 'early' | 'warn' | 'wait' | 'cancel' | 'late' (late runs until the slot itself). */
function phaseOf(times, now) {
  if (now < times.warnFromMs) return 'early';
  if (now <= times.warnUntilMs) return 'warn';
  if (now < times.cutoffMs) return 'wait';
  if (now <= times.cancelUntilMs) return 'cancel';
  return 'late';
}

// ─── Plain words ─────────────────────────────────────────────────────────────

const REASON_WORDS  = { form: 'the pre-consultation form was not filled in', agreement: 'the consultation agreement was not signed' };
const MISSING_WORDS = { form: 'the pre-consultation form', agreement: 'the signed consultation agreement' };
const CLIENT_WORDS  = { form: 'your pre-consultation form', agreement: 'your signed consultation agreement' };
const COLUMN_WORDS  = { form: 'form not filled in', agreement: 'agreement not signed' };

/** "the pre-consultation form was not filled in, and the consultation agreement was not signed" */
function reasonWords(reasons) { return cleanReasons(reasons).map((r) => REASON_WORDS[r]).join(', and '); }
/** "the pre-consultation form and the signed consultation agreement" */
function missingWords(reasons) { return cleanReasons(reasons).map((r) => MISSING_WORDS[r]).join(' and '); }

/** How staff book a cancelled client again — ONE helper for the cancel note, the to-do line, the invite note and the portal refusal. */
function rebookWords({ directOn = true } = {}) {
  return directOn
    ? 'To book again: book the time in Square, then add it with "＋ Direct consultation" (leave "Use this lead" off; for payment choose the Square one if the first payment is kept).'
    : 'To book again: book the new time in Square and tell the admin — the app cannot add it yet.';
}

/**
 * The words of the Needs-attention line "Consultation cancelled — decide refund or rebook" (one per client
 * record at Booking Status "Cancelled", whoever set it). Pure.
 *
 * @param {object} o
 *   lead         the client record (bookedSlot, squareConsultTxnId)
 *   paid         consultPaymentService.paidState(lead), or null when it could not be read
 *   reason       the record's "Cancel reason" text ('' = none). The app writes one when IT cancels.
 *   reasonKnown  false = the reason could not be read just now (nothing is claimed about who cancelled)
 *   directOn     is "＋ Direct consultation" switched on (rebookWords)
 * @returns {{ slot: string, sinceMs: number, why: string, todo: string, by: 'app'|'hand'|'unknown' }}
 */
function cancelledItemWords({ lead, paid = null, reason = '', reasonKnown = true, directOn = true } = {}) {
  const l = lead || {};
  const slot = s(l.bookedSlot).slice(0, 16);
  const times = timesOf(slot);
  const paidOnline = !!paid && paid.paid === 'app' && s(l.squareConsultTxnId) !== 'free-config';
  const paidLine = paidOnline ? ` ${paidWords(paid.paidCents)}.` : '';
  const when = slot ? `The consultation on ${slot}` : 'The consultation';
  const rebook = rebookWords({ directOn });
  const money = paidOnline ? 'Decide: refund in Square, or book the client again. ' : '';
  const out = { slot, sinceMs: times ? times.cutoffMs : 0 };
  if (s(reason)) {
    return { ...out, by: 'app',
      why: `${when} was cancelled because the client was not ready 24 hours before.${paidLine}`,
      todo: `${money || 'Decide whether to book the client again. '}${rebook} The reason is in the note on the client's record. Then mark this handled.` };
  }
  if (reasonKnown) {
    return { ...out, by: 'hand',
      why: `Booking Status was set to Cancelled by hand. The client was not told by the app.${paidLine}`,
      todo: `Check that the client was told. ${money}${rebook} Then mark this handled.` };
  }
  return { ...out, by: 'unknown',
    why: `${when} is marked Cancelled. The app could not read why just now.${paidLine}`,
    todo: `Read the notes on the client's record. ${money}${rebook} Then mark this handled.` };
}

/**
 * The words of a Needs-attention line that comes from the automatic cancel's own run (the three kinds beside
 * "Consultation cancelled"): a run the app stopped, a cancel that did not finish, a lead to check by hand,
 * a consultation that will be cancelled soon, and a test-run line. Pure.
 *
 * @param {'cap'|'interrupted'|'check'|'due'|'report'} type
 * @param {object} row  one line of the run's result (reasons, why, told, cutoffAt, would, stopped)
 * @returns {{ why: string, todo: string }}
 */
/** Why the app held a cancel back: 'run' (more than 5 due in one run), 'day' (more than 8 in a day), 'reads' (too many near the mark), 'next' (the 6th+ after a release). */
function heldWords(heldWhy) {
  if (heldWhy === 'day') return `The app stopped: more than ${MAX_CANCELS_PER_DAY} consultations would be cancelled in one day. This one was not cancelled.`;
  if (heldWhy === 'reads') return 'The app stopped: too many consultations reached the 24-hour mark at once. None was cancelled.';
  if (heldWhy === 'next') return `Held for the next run: the app cancels at most ${MAX_CANCELS_PER_RUN} at a time.`;
  return `The app stopped: more than ${MAX_CANCELS_PER_RUN} consultations were due to be cancelled at once. None was cancelled.`;
}

function sweepItemWords(type, row) {
  const r = (row && typeof row === 'object') ? row : {};
  const reasons = cleanReasons(r.reasons);
  if (type === 'cap') {
    if (r.heldWhy === 'next') {
      return { why: heldWords('next'), todo: 'Nothing to do. The app looks at this one again at its next run (every 15 minutes).' };
    }
    return {
      why: heldWords(r.heldWhy),
      todo: 'Check why so many are not ready, then tell the admin. Only a named admin can let the app carry on.',
    };
  }
  if (type === 'interrupted') {
    if (r.stopped) {
      return {
        why: 'The automatic cancel started and was stopped before anything was cancelled. The consultation goes ahead. The client has NOT been told.',
        todo: 'Do not cancel by hand without telling the client. Read the notes on the record first.',
      };
    }
    if (r.told === 'unknown') {
      return {
        why: 'The consultation was cancelled, but the app cannot tell whether the client was emailed.',
        todo: 'Please tell the client the consultation is cancelled. Read the notes on the record first.',
      };
    }
    const told = r.told === 'yes';
    return {
      why: `The automatic cancel started and did not finish. ${told ? 'The client HAS been emailed that it is cancelled.' : 'The client has NOT been told.'}`,
      todo: told ? 'Read the notes on the record and finish by hand: Square, Teams, Booking Status.'
        : 'Do not cancel by hand without telling the client. Read the notes on the record first.',
    };
  }
  if (type === 'check') {
    const why = s(r.why) || 'This consultation needs a look.';
    if (r.code === 'warn-unconfirmed') {       // an email MAY have gone: never "Nothing was done."
      return { why: `${why} Check by hand: ask the client whether the warning email arrived.`,
        todo: 'Open the client record and ask the client. The app does not warn or cancel this consultation.' };
    }
    return {
      why: /Check by hand\.$/.test(why) ? why : /Nothing was done\.$/.test(why) ? `${why} Check by hand.` : `${why} Nothing was done. Check by hand.`,
      todo: 'Open the client record and check the booking by hand. The app does not warn or cancel this consultation.',
    };
  }
  if (type === 'due') {
    const unless = reasons.length === 2 ? 'the form is filled in and the agreement is signed'
      : reasons[0] === 'form' ? 'the form is filled in' : reasons[0] === 'agreement' ? 'the agreement is signed' : 'the client gets ready';
    const when = shortWhen(Date.parse(s(r.cutoffAt)));
    return {
      why: `Will be cancelled${when ? ` on ${when}` : ' 24 hours before'} unless ${unless}. The client got one warning email.`,
      todo: 'A call helps — the warning email may not have been seen.',
    };
  }
  const would = r.would === 'warn' ? 'emailed a warning' : r.would === 'cancel' ? 'cancelled this consultation' : 'left this alone: no warning in time';
  return {
    why: `Test run, nothing was done. The app would have ${would}.${reasons.length ? ` Missing: ${reasonWords(reasons)}.` : ''}`,
    todo: 'Nothing to do. This shows what switching on would do.',
  };
}

/** One plain sentence per code — for the preview page and the report lines. */
const WHY = Object.freeze({
  'not-booked':               'This lead has no booked consultation.',
  test:                       'This is a test record.',
  'direct-client':            'This is a direct client. The app never cancels their consultation.',
  'direct-consult':           'Staff added this consultation by hand. The app never cancels it.',
  'moved-on':                 'This lead already has an Outcome, a retainer or a case.',
  'not-app-paid':             'This consultation was not paid on the booking page.',
  'staff-recorded':           'Staff recorded this booking or its payment. The app never cancels it.',
  'no-square-booking':        'The app did not make a Square appointment for this consultation.',
  'time-changed-by-hand':     'The time or the consultant was changed by hand after the meeting was made. Nothing was done.',
  'bad-slot':                 'The consultation time on the lead cannot be read.',
  past:                       'The consultation time has passed.',
  'no-meeting-link':          'The video meeting link is missing. That is not the client\'s fault, so nothing was done.',
  ready:                      'The client is ready: the form is in and the agreement is signed.',
  'package-not-sent':         'The form and the agreement were never sent to this client.',
  'form-in-notes':            'The form was filled in (its note is on the lead), so nothing is missing.',
  'no-envelope':              'The agreement did not go out for e-signature, so the app cannot check it. Nothing was done.',
  'package-held':             'The consultation package is on hold or did not finish. Nothing was done.',
  'package-late':             'The consultation package went out less than 24 hours before the consultation. Nothing was done.',
  'package-email-failed':     'The package email failed once on this lead. Check by hand.',
  'time-in-doubt':            'A note on this lead says the booked time needs a look. Nothing was done.',
  'no-email':                 'There is no email address on the lead, so the client cannot be warned.',
  'square-missing':           'The appointment was not found in Square. Nothing was done.',
  'square-already-cancelled': 'The appointment is already cancelled in Square. Nothing was done.',
  'square-time-differs':      'The time in Square is not the time on the lead. Nothing was done.',
  'square-unchecked':         'Square could not be checked just now. Nothing was done; it is checked again at the next run.',
  early:                      'The consultation is more than 48 hours away.',
  'window-passed':            'The consultation is less than 20 hours away, so it is not cancelled. It goes ahead.',
  waiting:                    'The client was warned. The app looks again 24 hours before the consultation.',
  warned:                     'The client was warned. The app looks again 24 hours before the consultation.',
  'not-warned-in-time':       'No warning went out at least 6 hours before the 24-hour mark, so this consultation is not cancelled.',
  'warn-unconfirmed':         'The app cannot tell whether the warning email went out, so this consultation is not cancelled.',
  'warn-gave-up':             'The warning email failed twice. The client was not warned, so this consultation is not cancelled.',
  warn:                       'The client is not ready. One warning email is due.',
  cancel:                     'The client was warned and is still not ready 24 hours before. The consultation is due to be cancelled.',
  resume:                     'An automatic cancel started on this consultation and did not finish.',
  done:                       'This consultation was already cancelled by the app.',
  'already-claimed':          'An automatic cancel was started on this consultation before, and the lead is no longer booked.',
  'signed-live':              'The agreement is signed in Documenso, so nothing is missing.',
  'agreement-not-signable':   'The agreement cannot be signed as it is in Documenso (it is a draft, or it was cancelled or declined). That is not the client\'s fault. Nothing was done.',
  'agreement-unchecked':      'The agreement could not be checked in Documenso just now. Nothing was done; it is checked again at the next run.',
  'not-warned-for-this':      'What is missing now is not what the warning email named, so this consultation is not cancelled.',
  'agreement-sent-again':     'The agreement was sent again after the warning, so this consultation is not cancelled.',
  'needs-fresh':              'The lead has to be read again before anything is decided.',
  'needs-square':             'The appointment has to be checked in Square before anything is decided.',
  'needs-doc':                'The agreement has to be checked in Documenso before anything is decided.',
});
const whyOf = (code) => WHY[code] || '';

// ─── Reading the lead ────────────────────────────────────────────────────────

/** The stored consultOption: { opt, raw, unreadable } (opt is null when blank or unreadable). */
function optionOf(lead) {
  const raw = s(lead && lead.consultOption);
  if (!raw) return { opt: null, raw, unreadable: false };
  try {
    const o = JSON.parse(raw);
    return (o && typeof o === 'object' && !Array.isArray(o)) ? { opt: o, raw, unreadable: false } : { opt: null, raw, unreadable: true };
  } catch (_) { return { opt: null, raw, unreadable: true }; }
}

/** The stored consultCountersign as an object ({} when blank or unreadable). */
function countersignOf(lead) {
  try {
    const v = JSON.parse(s(lead && lead.consultCountersign));
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (_) { return {}; }
}

function paidStateOf(lead) {
  try { return require('./consultPaymentService').paidState(lead); } catch (_) { return null; }
}

/** What is missing, from the lead's own fields: [] | ['form'] | ['agreement'] | ['form','agreement']. */
function reasonsOf(lead) {
  const word = consultReady(lead);
  if (word === 'form') return ['form'];
  if (word === 'agreement') return ['agreement'];
  if (word === 'both') return ['form', 'agreement'];
  return [];
}

const noteHas = (notes, words) => (Array.isArray(notes) ? notes : []).some((n) => {
  const text = plain(n && (n.text != null ? n.text : n.body));
  return (Array.isArray(words) ? words : [words]).some((w) => text.includes(w));
});

/**
 * What the live Square appointment says, for row 14. PURE: the caller does the GET
 * (and passes { state: 'unknown' } itself when the GET threw).
 * @param {object|null} booking  Square booking ({ status, start_at }) or null (Square does not know it)
 * @param {number} slotMs        the lead's slot
 */
function squareStateOf(booking, slotMs, terminal = SQUARE_TERMINAL) {
  if (!booking) return { state: 'missing' };
  const status = s(booking.status).toUpperCase();
  if (terminal.includes(status)) return { state: 'cancelled' };
  const startMs = Date.parse(s(booking.start_at));
  if (!Number.isFinite(startMs) || !Number.isFinite(slotMs) || Math.abs(startMs - slotMs) > SQUARE_TIME_TOLERANCE_MS) return { state: 'differs' };
  return { state: 'ok' };
}

/**
 * What Documenso's answer for the client's envelope says. PURE: the caller does the GET
 * (and passes { state: 'unknown' } itself when it threw or Documenso is off).
 */
function docStateOf(envelope) {
  if (!envelope || typeof envelope !== 'object') return { state: 'unknown' };
  // The same two places consultAgreementService reads (the status may sit under `document`).
  const doc = (envelope.document && typeof envelope.document === 'object') ? envelope.document : {};
  const status = (s(envelope.status) || s(doc.status)).toUpperCase();
  if (!status) return { state: 'unknown' };
  const createdAtMs = Date.parse(s(envelope.createdAt) || s(doc.createdAt));
  // Documenso statuses: DRAFT, PENDING, COMPLETED, REJECTED, CANCELLED. ONLY "PENDING" is an agreement the
  // client can still sign. A draft, a cancelled, declined or deleted one — or a word this file does not
  // know — is an office-side state: the client is never warned or cancelled for it.
  const deleted = !!(envelope.deletedAt || doc.deletedAt);
  const out = { state: status.includes('COMPLET') ? 'signed' : (status === 'PENDING' && !deleted) ? 'pending' : 'not-signable' };
  if (Number.isFinite(createdAtMs)) out.createdAtMs = createdAtMs;
  return out;
}

// ─── Eligibility ─────────────────────────────────────────────────────────────

/**
 * May the app warn / cancel this consultation at all? First failing row wins.
 * Rows 11b-13 need the full lead and its notes (`fresh`); row 14 needs the live
 * Square answer (`square`) — both are skipped when not given.
 *
 * @param {object} lead
 * @param {object} [o]
 *   now         ms (row 9: the slot must be ahead); default Date.now()
 *   testNameRe  default TEST_NAME_RE
 *   fresh       true when `lead` is a fresh full read and `notes` are its notes
 *   notes       [{ id, text, at }]
 *   square      undefined | { state: 'ok'|'missing'|'cancelled'|'differs'|'unknown' }
 *   toUtc       slot converter (tests)
 * @returns {{ ok: boolean, code: string, why: string, reasons: string[], times: object|null }}
 */
function eligibility(lead, o = {}) {
  const l = (lead && typeof lead === 'object') ? lead : {};
  const { testNameRe = TEST_NAME_RE, fresh = false, notes = [], square, toUtc } = o;
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  let times = null;
  const no = (code, reasons = []) => ({ ok: false, code, why: whyOf(code), reasons, times });

  // 1
  if (s(l.bookingStatus) !== 'Booked') return no('not-booked');
  // 2
  if (testNameRe.test(s(l.fullName)) || testNameRe.test(s(l.name))) return no('test');
  // 3
  if (directClient.isDirectClient(l)) return no('direct-client');
  // 4 (either marker; an unreadable consultOption that names it counts — fail closed)
  if (directConsult.isDirectConsult(l)) return no('direct-consult');
  // 5
  if (s(l.outcome) || l.webinar === 'Yes' || s(l.retainerSent) || s(l.retainerSigned) || s(l.retainerPaid)
    || s(l.clientMasterItemId) || s(l.conversionStatus) === 'Retained') return no('moved-on');
  // 6
  const ps = paidStateOf(l);
  if (!ps || ps.paid !== 'app' || s(l.squareConsultTxnId) === FREE_TXN) return no('not-app-paid');
  // 7 (a staff fee record of any kind, or a booking staff typed in; unreadable = fail closed)
  const { opt, raw, unreadable } = optionOf(l);
  if (ps.record != null || (opt && opt.bookedByStaff === true) || (unreadable && /bookedByStaff/.test(raw))) return no('staff-recorded');
  // 8
  if (!s(l.squareBookingId)) return no('no-square-booking');
  // 8b (the same test as the package gate: a meeting made for another time or consultant)
  const mf = opt && opt.meetingFor;
  if (mf && (typeof mf !== 'object' || mf.slot !== s(l.bookedSlot) || mf.consultant !== s(l.assignedConsultant))) return no('time-changed-by-hand');
  if (unreadable && /meetingFor/.test(raw)) return no('time-changed-by-hand');
  // 9
  times = timesOf(l.bookedSlot, toUtc ? { toUtc } : {});
  if (!times) return no('bad-slot');
  if (times.slotMs <= now) return no('past');
  // 10
  if (s(l.meetingType) === 'Virtual' && !s(l.meetingLink)) return no('no-meeting-link');
  // 11
  const word = consultReady(l);
  if (word === 'ready') return no('ready');
  if (word !== 'form' && word !== 'agreement' && word !== 'both') return no('package-not-sent');
  let reasons = reasonsOf(l);

  if (fresh) {
    // 11b — the form save posts its note first and sets the flag second; the note is the truth.
    if (reasons.includes('form') && noteHas(notes, FORM_NOTE_TEXT)) {
      reasons = reasons.filter((r) => r !== 'form');
      if (!reasons.length) return no('form-in-notes');
    }
    // 12
    const cs = countersignOf(l);
    if (!s(cs.clientEnvelopeId)) return no('no-envelope', reasons);
    if (cs.packageHeld || cs.packagePending || cs.packageStalled) return no('package-held', reasons);
    const emailedAt = Date.parse(s(cs.packageEmailedAt));
    if (Number.isFinite(emailedAt) && emailedAt > times.cutoffMs) return no('package-late', reasons);
    // 12b
    if (noteHas(notes, PACKAGE_FAIL_TEXTS)) return no('package-email-failed', reasons);
    // 12c
    if (noteHas(notes, TIME_IN_DOUBT_TEXTS)) return no('time-in-doubt', reasons);
    // 13
    if (!s(l.email)) return no('no-email', reasons);
  }

  // 14
  if (square !== undefined) {
    const st = s(square && square.state);
    if (st === 'missing') return no('square-missing', reasons);
    if (st === 'cancelled') return no('square-already-cancelled', reasons);
    if (st === 'differs') return no('square-time-differs', reasons);
    if (st !== 'ok') return no('square-unchecked', reasons);
  }
  return { ok: true, code: 'ok', why: '', reasons, times };
}

// ─── The decision ────────────────────────────────────────────────────────────

const provenWarning = (warn, times) => !!(warn && warn.ok === true && Number.isFinite(warn.at) && warn.at <= times.warnUntilMs);

/**
 * What to do with one booked consultation, from the facts handed in. PURE.
 *
 * @param {object} a
 *   lead        full lead (fresh: true) or a list-copy lead (fresh: false)
 *   now         ms
 *   fresh       true when `lead` is a fresh full read (rows 11b-13 are then checked, from a.notes)
 *   notes       [{ id, text, at }]  (fresh only)
 *   warn        null | { at: ms, ok: boolean, reasons: ('form'|'agreement')[], unconfirmed?: true }
 *               ok ONLY when a "warning was sent" note exists for THIS slot; in a test run the simulated one
 *   warnTries   number of warning claims for this slot
 *   cancel      { claimed, emailed, done, recorded }   the cancel notes for THIS slot
 *   square      undefined | { state: 'ok'|'missing'|'cancelled'|'differs'|'unknown' }
 *   docStatus   undefined | { state: 'signed'|'pending'|'not-signable'|'unknown', createdAtMs?: number }
 *   envelopeAtWarn  undefined | string   the envelope id remembered when the warning went out
 *   testNameRe, toUtc   (tests)
 * @returns {{ action: 'none'|'warn'|'cancel'|'resume'|'skip', reasons: string[], code: string, why: string,
 *             times: object|null, phase?: string, needs?: 'fresh'|'square'|'doc', signedLive?: true }}
 */
function decide(a = {}) {
  const lead = (a.lead && typeof a.lead === 'object') ? a.lead : {};
  const now = Number.isFinite(a.now) ? a.now : Date.now();
  const fresh = a.fresh === true;
  const warn = a.warn || null;
  const warnTries = Number(a.warnTries) || 0;
  const cancel = a.cancel || {};
  const toUtcOpt = a.toUtc ? { toUtc: a.toUtc } : {};
  const out = (action, code, reasons = [], extra = {}) => ({ action, reasons: cleanReasons(reasons), code, why: whyOf(code), times: extra.times === undefined ? null : extra.times, ...extra });
  const booked = s(lead.bookingStatus) === 'Booked';

  // 1 — a cancel already started for this slot
  if (cancel.claimed || cancel.done) {
    if (!booked) return out('none', cancel.done ? 'done' : 'already-claimed');
    // The done note says the status WAS set, and the lead reads Booked again: staff put it back by hand. Left alone.
    if (cancel.recorded) return out('none', 'done');
    const t = timesOf(lead.bookedSlot, toUtcOpt);
    if (t && t.slotMs > now) {
      if (!fresh) return out('none', 'needs-fresh', [], { times: t, phase: phaseOf(t, now), needs: 'fresh' });
      return out('resume', 'resume', reasonsOf(lead), { times: t, phase: phaseOf(t, now) });
    }
  }

  // 2 — eligibility (rows 1-13; row 14 once Square has been asked)
  const base = { now, testNameRe: a.testNameRe, fresh, notes: fresh ? a.notes : [], ...toUtcOpt };
  let el = eligibility(lead, base);
  if (!el.ok) {
    const quiet = el.code === 'ready' || el.code === 'form-in-notes';
    return out(quiet ? 'none' : 'skip', el.code, el.reasons, { times: el.times });
  }
  const times = el.times;
  const phase = phaseOf(times, now);
  let reasons = el.reasons;
  const X = { times, phase };

  // 3 — phases where nothing is done
  if (phase === 'early') return out('none', 'early', reasons, X);
  if (phase === 'late') return out('none', 'window-passed', reasons, X);
  if (phase === 'wait') {
    if (provenWarning(warn, times)) return out('none', 'waiting', reasons, X);
    return out('none', warn && warn.unconfirmed ? 'warn-unconfirmed' : 'not-warned-in-time', reasons, X);
  }

  // Answers that need no further read (so no Square / Documenso call is spent on them).
  if (phase === 'warn') {
    if (warn && warn.ok) return out('none', 'warned', reasons, X);
    if (warn && warn.unconfirmed) return out('skip', 'warn-unconfirmed', reasons, X);
    if (warnTries >= WARN_MAX_TRIES) return out('skip', 'warn-gave-up', reasons, X);
  }

  // 4 — the list copy is never enough to warn or cancel
  if (!fresh) return out('none', 'needs-fresh', reasons, { ...X, needs: 'fresh' });

  if (phase === 'cancel' && !provenWarning(warn, times)) {
    return out('skip', warn && warn.unconfirmed ? 'warn-unconfirmed' : 'not-warned-in-time', reasons, X);
  }

  // 5 — Square (row 14)
  if (a.square === undefined) return out('none', 'needs-square', reasons, { ...X, needs: 'square' });
  el = eligibility(lead, { ...base, square: a.square });
  if (!el.ok) return out('skip', el.code, el.reasons, X);

  // 6-8 — Documenso, only when the agreement is one of the reasons
  let signedLive = false;
  if (reasons.includes('agreement')) {
    const doc = a.docStatus;
    if (doc === undefined) return out('none', 'needs-doc', reasons, { ...X, needs: 'doc' });
    const st = s(doc && doc.state);
    if (st === 'signed') {
      signedLive = true;
      reasons = reasons.filter((r) => r !== 'agreement');
      if (!reasons.length) return out('none', 'signed-live', [], { ...X, signedLive: true });
    } else if (st === 'not-signable') {
      return out('skip', 'agreement-not-signable', reasons, X);
    } else if (st !== 'pending') {
      return out('skip', 'agreement-unchecked', reasons, X);
    }
  }
  const Y = signedLive ? { ...X, signedLive: true } : X;

  // 9
  if (phase === 'warn') return out('warn', 'warn', reasons, Y);

  // 10 — cancel: only for something the warning named, and never for an agreement sent again after it
  reasons = reasons.filter((r) => cleanReasons(warn.reasons).includes(r));
  if (!reasons.length) return out('skip', 'not-warned-for-this', [], Y);
  if (reasons.includes('agreement')) {
    const doc = a.docStatus || {};
    const envNow = s(countersignOf(lead).clientEnvelopeId);
    const sentDay = s(lead.consultAgreementSent).slice(0, 10);
    const again = (Number.isFinite(doc.createdAtMs) && doc.createdAtMs > warn.at)
      || (!!s(a.envelopeAtWarn) && s(a.envelopeAtWarn) !== envNow)
      || (/^\d{4}-\d{2}-\d{2}$/.test(sentDay) && sentDay > torontoDayOf(warn.at));
    if (again) {
      reasons = reasons.filter((r) => r !== 'agreement');
      if (!reasons.length) return out('skip', 'agreement-sent-again', [], Y);
    }
  }
  return out('cancel', 'cancel', reasons, Y);
}

// ─── Markers (plain words in the lead's notes) ───────────────────────────────

const WARN_CLAIM_MARK   = (slot) => `Not-ready warning is being emailed for ${s(slot)}`;
const WARN_SENT_MARK    = (slot) => `Not-ready warning was sent for ${s(slot)}`;
const WARN_FAIL_MARK    = (slot) => `Not-ready warning did not go out for ${s(slot)}`;
const CANCEL_CLAIM_MARK = (slot) => `Automatic cancel started for ${s(slot)}`;
const CANCEL_EMAIL_MARK = (slot) => `Cancel email is being sent for ${s(slot)}`;
const CANCEL_DONE_MARK  = (slot) => `Consultation cancelled by the app for ${s(slot)}`;
const MARKS = Object.freeze({ WARN_CLAIM_MARK, WARN_SENT_MARK, WARN_FAIL_MARK, CANCEL_CLAIM_MARK, CANCEL_EMAIL_MARK, CANCEL_DONE_MARK });
const STATUS_SET_WORDS = 'Booking Status set to Cancelled';

const noteOrder = (x, y) => ((x.at || 0) - (y.at || 0)) || ((Number(x.id) || 0) - (Number(y.id) || 0));
const isAfter = (x, y) => noteOrder(x, y) > 0;

/**
 * What the notes say about THIS slot. A note written for another slot never counts
 * (the slot is in every marker), so a consultation moved to a new time starts clean.
 *
 * @param {{id:string,text:string,at:number}[]} notes
 * @param {string} slot  the stored "YYYY-MM-DD HH:MM"
 * @returns {{ warn: {at:number, ok:boolean, reasons:string[], unconfirmed?:true}|null, warnTries: number,
 *             warnClaimIds: string[], cancel: {claimed:boolean, emailed:boolean, done:boolean, recorded:boolean},
 *             cancelClaimIds: string[], cancelClaims: {id:string, at:number}[], cancelEmailIds: string[] }}
 */
function readMarkers(notes, slot, { toUtc = torontoSlotToUTC } = {}) {
  const list = (Array.isArray(notes) ? notes : []).filter(Boolean)
    .map((n) => ({ id: s(n.id), at: Number.isFinite(n.at) ? n.at : NaN, text: plain(n.text != null ? n.text : n.body) }));
  const none = { warn: null, warnTries: 0, warnClaimIds: [], cancel: { claimed: false, emailed: false, done: false, recorded: false }, cancelClaimIds: [], cancelClaims: [], cancelEmailIds: [] };
  if (!SLOT_RE.test(s(slot))) return none;
  const having = (mark) => list.filter((n) => n.text.includes(mark)).sort(noteOrder);
  const claims = having(WARN_CLAIM_MARK(slot));
  const sents  = having(WARN_SENT_MARK(slot));
  const fails  = having(WARN_FAIL_MARK(slot));
  const cClaims = having(CANCEL_CLAIM_MARK(slot));
  const cEmails = having(CANCEL_EMAIL_MARK(slot));
  const cDones  = having(CANCEL_DONE_MARK(slot));

  let warn = null;
  if (sents.length) {
    const n = sents[0];   // the first proven warning is the one the client had the longest
    const m = /\(sent (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/.exec(n.text);
    const written = m ? toUtc(m[1]) : NaN;
    const seg = (/Still missing:([^.]*)\./.exec(n.text) || [])[1] || '';
    // The written time is a Toronto wall clock. The converter can be an hour out in the hours after a clock
    // change, and 01:00-01:59 happens twice on the morning the clocks go back. So: of the instants within an
    // hour that really show that wall clock, the LATEST counts (a warning is never read as earlier than it
    // was); when none does, the note's own time (never before the send) is used.
    let at = n.at;
    if (Number.isFinite(written)) {
      const fits = [written - HOUR, written, written + HOUR].filter((x) => formatToronto(x) === m[1]);
      if (fits.length) at = fits[fits.length - 1];
    }
    warn = { at, ok: true, reasons: REASONS.filter((r) => seg.includes(MISSING_WORDS[r])) };
    if (!Number.isFinite(warn.at)) warn.ok = false;   // a warning whose time cannot be read proves nothing
  } else if (claims.length) {
    const last = claims[claims.length - 1];
    warn = { at: last.at, ok: false, reasons: [] };
    if (!fails.some((f) => isAfter(f, last))) warn.unconfirmed = true;
  }
  return {
    warn,
    warnTries: claims.length,
    warnClaimIds: claims.map((n) => n.id),
    cancel: {
      claimed: cClaims.length > 0,
      emailed: cEmails.length > 0,
      done: cDones.length > 0,
      recorded: cDones.some((n) => n.text.includes(STATUS_SET_WORDS)),
    },
    cancelClaimIds: cClaims.map((n) => n.id),
    cancelClaims: cClaims.map((n) => ({ id: n.id, at: n.at })),
    cancelEmailIds: cEmails.map((n) => n.id),
  };
}

/** Has the client been told "cancelled" for this slot? (the cancel-email marker or the done marker; a claim alone = no) */
function clientToldCancelled(body, slot) {
  if (!SLOT_RE.test(s(slot))) return false;
  const text = plain(body);
  return text.includes(CANCEL_EMAIL_MARK(slot)) || text.includes(CANCEL_DONE_MARK(slot));
}

// ─── Notes (every value escaped; no ids, no tokens, no links) ────────────────

const errText = (e) => esc(s(e && e.message != null ? e.message : e).replace(/\s+/g, ' ').slice(0, 160) || 'no reason given');

function warnClaimNote({ slot, email }) {
  return `⏳ <b>${esc(WARN_CLAIM_MARK(slot))}</b> (Toronto time) to ${esc(s(email))}.`;
}
function warnSentNote({ slot, sentAtMs, reasons, cutoffMs }) {
  return `✅ <b>${esc(WARN_SENT_MARK(slot))}</b> (sent ${esc(formatToronto(sentAtMs))}, Toronto time). `
    + `Still missing: ${esc(missingWords(reasons))}. `
    + `The client was told to finish by ${esc(shortWhen(cutoffMs))} — after that the app cancels the consultation.`;
}
function warnFailedNote({ slot, error, last = false }) {
  return `⚠ <b>${esc(WARN_FAIL_MARK(slot))}</b> — ${errText(error)}. `
    + (last ? 'The app does not try again. The client was not warned, so this consultation will not be cancelled.' : 'The app tries once more.');
}
function cancelClaimNote({ slot }) {
  return `🚫 <b>${esc(CANCEL_CLAIM_MARK(slot))}</b> — the steps are in the next note.`;
}
function cancelEmailNote({ slot, email }) {
  return `✉ <b>${esc(CANCEL_EMAIL_MARK(slot))}</b> to ${esc(s(email))}.`;
}
function cancelEmailFailedNote({ slot, error }) {
  return `⚠ <b>The cancel email did not reach the client</b> (${errText(error)}). The client has NOT been told. `
    + `Please tell them the consultation on ${esc(s(slot))} is cancelled.`;
}
function cancelStoppedNote({ slot }) {
  return `⚠ <b>Automatic cancel for ${esc(s(slot))} was stopped</b> — nothing was cancelled and the client was not told. The consultation goes ahead.`;
}

const dollars = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
/** "The client paid $339.00 (incl. HST) online" — or, when the amount is not on record, "The client paid online (amount: see Square)". */
function paidWords(paidCents) {
  return (Number.isFinite(paidCents) && paidCents > 0)
    ? `The client paid ${dollars(paidCents)} (incl. HST) online`
    : 'The client paid online (amount: see Square)';
}

/**
 * The note staff read after a cancel — every part is built from what really happened.
 *
 * @param {object} o
 *   slot, consultant, reasons, warnedAtMs, paidCents, directOn
 *   steps  { square?: { ok:true, did:'cancelled'|'already' } | { ok:false, text },
 *            meeting?: { ok:true } | { ok:false, text }      (absent = in person / phone: no Teams words at all)
 *            monday?: { ok:true } | { ok:false, text } }
 *   told   'now' (the email is about to go) | 'already' (it went in an earlier run) | 'no' |
 *          'unknown' (the app sends no email and cannot tell whether one went: staff tell the client).
 *          Default: 'now' when the status was set or Square was really cancelled, else 'no'.
 */
function cancelDoneNote(o = {}) {
  const steps = o.steps || {};
  const sq = steps.square, mt = steps.meeting, md = steps.monday;
  const told = o.told || (((md && md.ok) || (sq && sq.ok && sq.did === 'cancelled')) ? 'now' : 'no');
  const who = s(o.consultant);
  const lines = [];
  lines.push(`🚫 <b>${esc(CANCEL_DONE_MARK(o.slot))}</b> (Toronto time)${who ? ` with ${esc(who)}` : ''}.`);
  lines.push(`It was not ready 24 hours before: ${esc(reasonWords(o.reasons))}.`);
  if (Number.isFinite(o.warnedAtMs)) lines.push(`The client was warned by email on ${esc(shortWhen(o.warnedAtMs))}`);   // ends "a.m." / "p.m." — its own full stop

  const done = [], todo = [];
  if (sq && sq.ok) done.push(sq.did === 'cancelled' ? 'Square appointment cancelled' : 'Square appointment was already cancelled or not found');
  else if (sq) todo.push(`Cancel the appointment in Square (${errText(sq.text)}).`);
  if (mt && mt.ok) done.push('Teams meeting deleted');
  else if (mt) todo.push(`Check the calendar and delete the Teams meeting by hand if it is still there (${errText(mt.text)}).`);
  if (md && md.ok) done.push(STATUS_SET_WORDS);
  else if (md) todo.push(`Set Booking Status to "Cancelled" in Monday (${errText(md.text)}) — the app keeps trying.`);
  if (done.length) lines.push(`Done: ${done.join(' · ')}.`);

  lines.push(told === 'now' ? 'The client is being emailed that it is cancelled.'
    : told === 'already' ? 'The client has already been emailed that it is cancelled.'
    : told === 'unknown' ? 'The app cannot tell whether the client was emailed. Please tell the client the consultation is cancelled.'
    : 'The client has NOT been told yet — the app sends the email once the cancel is recorded.');
  if (todo.length) lines.push(`To do by hand:<br>${todo.map((t) => `· ${t}`).join('<br>')}`);
  lines.push(`No refund was made. ${paidWords(o.paidCents)} — decide: refund in Square, or book them again.`);
  lines.push('The email to the client does not mention the fee.');
  lines.push(`${md && md.ok ? 'The client\'s booking link is closed.' : 'The client\'s booking link closes once Booking Status is "Cancelled".'} ${esc(rebookWords({ directOn: o.directOn !== false }))}`);
  lines.push('If the client signs the agreement later, the consultant may get a countersign request — ignore it unless the client is booked again.');
  return lines.join('<br>');
}

/** The "Cancel reason" column: one plain line, at most 250 characters. */
function cancelReasonText({ reasons, atMs, steps } = {}) {
  const st = steps || {};
  const hand = [];
  if (st.square && !st.square.ok) hand.push('Square');
  if (st.meeting && !st.meeting.ok) hand.push('Teams');
  const text = `Not ready 24 hours before: ${cleanReasons(reasons).map((r) => COLUMN_WORDS[r]).join('; ')}. `
    + `Cancelled by the app on ${formatToronto(atMs)}.${hand.length ? ` To do by hand: ${hand.join(', ')}.` : ''}`;
  return text.slice(0, 250);
}

// ─── The two client emails — APPROVED 2026-12-15 (see the gates at the top) ──

const firstName = (lead) => esc((s(lead && lead.fullName) || s(lead && lead.name) || 'there').split(/\s+/)[0] || 'there');
const SIGN_OFF = '<p>Thank you,<br>TDOT Immigration</p>';
const notice = () => clientContact.replyNoticeHtml('lead', { margin: '16px 0 0' });

/**
 * The ONE warning email (about 48 hours before). Approved text.
 * @param {object} o  lead, reasons, times (from timesOf), formUrl (needed when the form is missing)
 * @returns {{ to, subject, html, replyTo, tag }}
 */
function warningEmail({ lead, reasons, times, formUrl } = {}) {
  const why = cleanReasons(reasons);
  if (!why.length) throw new Error('warning email: nothing is missing');
  if (!times || !Number.isFinite(times.slotMs)) throw new Error('warning email: the consultation time cannot be read');
  if (why.includes('form') && !s(formUrl)) throw new Error('warning email: no link to the pre-consultation form');
  const two = why.length > 1;
  const items = [];
  if (why.includes('form')) items.push(`<li><b>Your pre-consultation form.</b> <a href="${esc(s(formUrl))}">Complete the form</a></li>`);
  if (why.includes('agreement')) items.push('<li><b>Your signed consultation agreement.</b> We emailed it to you for signature. Please look for that email in your inbox (and your spam folder) and sign it.</li>');
  const html = `<p>Hi ${firstName(lead)},</p>`
    + `<p>Your consultation with TDOT Immigration is on <b>${esc(dayWords(times.slotMs))} at ${esc(timeWords(times.slotMs))}</b> (Toronto time).</p>`
    + `<p>Before we meet, we still need ${two ? 'these two things' : 'this'} from you:</p>`
    + `<ul>${items.join('')}</ul>`
    + `<p>Please finish by <b>${esc(dayWords(times.cutoffMs))} at ${esc(timeWords(times.cutoffMs))}</b> (Toronto time). That is 24 hours before your consultation. `
    + `If ${two ? 'they are' : 'it is'} not done by then, your consultation will be cancelled.</p>`
    + '<p>If you need any help, just reply to this email.</p>'
    + SIGN_OFF + notice();
  return {
    to: s(lead && lead.email),
    subject: `Please finish before your TDOT consultation on ${dayWords(times.slotMs)}`,
    html,
    replyTo: clientContact.CLIENT_REPLY_TO,
    tag: { leadId: s(lead && lead.id), kind: 'consult-cancel-warning' },
  };
}

/**
 * The "your consultation was cancelled" email. Approved text. Says nothing about money, refunds or how to book again.
 * @param {object} o  lead, reasons, times (from timesOf)
 * @returns {{ to, subject, html, replyTo, tag }}
 */
function cancelEmail({ lead, reasons, times } = {}) {
  const why = cleanReasons(reasons);
  if (!why.length) throw new Error('cancel email: no reason');
  if (!times || !Number.isFinite(times.slotMs)) throw new Error('cancel email: the consultation time cannot be read');
  const addr = clientContact.CLIENT_CONTACT_EMAIL;
  const html = `<p>Hi ${firstName(lead)},</p>`
    + `<p>We are sorry to tell you that your consultation on <b>${esc(dayWords(times.slotMs))} at ${esc(timeWords(times.slotMs))}</b> (Toronto time) was cancelled.</p>`
    + `<p>We did not receive ${why.map((r) => CLIENT_WORDS[r]).join(' and ')} by 24 hours before the consultation.</p>`
    + `<p>If you would still like to meet with us, please contact us at <a href="mailto:${addr}">${addr}</a> and we will be glad to help.</p>`
    + SIGN_OFF + notice();
  return {
    to: s(lead && lead.email),
    subject: `Your TDOT consultation on ${dayWords(times.slotMs)} was cancelled`,
    html,
    replyTo: clientContact.CLIENT_REPLY_TO,
    tag: { leadId: s(lead && lead.id), kind: 'consult-cancelled' },
  };
}

module.exports = {
  // gates
  WARN_TEXT_APPROVED, CANCEL_TEXT_APPROVED,
  // constants
  WARN_LEAD_H, CUTOFF_H, MIN_NOTICE_H, CANCEL_WINDOW_H, MAX_CANCELS_PER_RUN, MAX_CANCELS_PER_DAY, MAX_CANCEL_READS_PER_RUN,
  MAX_WARNS_PER_RUN, WARN_MAX_TRIES, COPY_MAX_AGE_MS, REMINDER_HOLD_MS, SQUARE_TIME_TOLERANCE_MS, SLOT_RE, HOUR,
  TEST_NAME_RE, SQUARE_TERMINAL, FORM_NOTE_TEXT, PACKAGE_FAIL_TEXTS, TIME_IN_DOUBT_TEXTS,
  // time
  torontoSlotToUTC, formatToronto, torontoDayOf, timesOf, phaseOf, dayWords, timeWords, shortWhen,
  // rules
  reasonsOf, eligibility, decide, squareStateOf, docStateOf, countersignOf, WHY, whyOf,
  // markers
  MARKS, WARN_CLAIM_MARK, WARN_SENT_MARK, WARN_FAIL_MARK, CANCEL_CLAIM_MARK, CANCEL_EMAIL_MARK, CANCEL_DONE_MARK,
  readMarkers, clientToldCancelled,
  // words
  REASON_WORDS, reasonWords, missingWords, rebookWords, paidWords, cancelledItemWords, sweepItemWords, heldWords,
  warnClaimNote, warnSentNote, warnFailedNote, cancelClaimNote, cancelEmailNote, cancelEmailFailedNote, cancelStoppedNote,
  cancelDoneNote, cancelReasonText,
  // emails (approved)
  warningEmail, cancelEmail,
};
