'use strict';

/**
 * The quiet lead history recorder (Round 3 step 3, Faran 2026-12-05).
 *
 * Monday keeps only how a lead is NOW. Once an hour this job looks at the two copies the app already
 * holds — the Lead Board copy (leadSnapshot) and the notes copy (leadStatusService) — and writes down,
 * in ONE small file in OneDrive, the moment it first saw a few things, so later reports can answer
 * "what happened, and when". Staff see nothing; named admins see one status line on Engine Controls.
 *
 * Switch — LEAD_HISTORY: unset / off / anything else = nothing at all (no read, no write);
 * record = the hourly check (scheduler.js, :29). Read at call time.
 *
 * What it never does: write to Monday, read Monday (it only looks at the two copies, through accessors
 * that neither count as a "view" nor start a read), or keep a name, an email, a phone number, a token
 * or any typed text. The file holds lead ids, times and a few fixed words. No page or button writes it.
 *
 * The file — "TDOT System/lead-history.json":
 *   { version: 1, startedAt, checkedAt, leads: { "<lead id>": { fa, exp, bk, at, web, fu } } }
 *   startedAt = recording since · checkedAt = the last good check · a lead is listed once it has a stamp.
 *
 *   fa   first staff action seen — the earliest invite note or remark the notes copy knew:
 *        { at, k: 'invite'|'remark', how, prev }. Written once, never changed.
 *        NOT always the very first action: the notes copy keeps every invite but only the LATEST remark, so
 *        when several actions fall between two checks an earlier remark is not seen. The true first action
 *        lies between `prev` and `at` — a report must read fa as "between prev and at", not as the minute.
 *   exp  invite expiry seen — the lead stood at "Expired" (no booking 7 days after the invite; 9 days for a
 *        3-reminder round):
 *        [{ at (the expiry moment), seen, how, prev }]. ONLY when the invite is known from a note; one per
 *        invite round; and only from a Lead Board copy read AFTER the moment (see "A moment" below).
 *        late: true = the moment was already 20 minutes or more past at the check before, whose copy was
 *        therefore read after it (a booking taken off again, a note that turned up later) — it was not seen
 *        as it happened.
 *   bk   booking seen, with its slot: [{ slot, seen, how, prev }]. A time that is only HELD (Slot Held, or a
 *        hold that ran out) is never a booking, whatever older signs the row carries. slot '' = booked by a
 *        sign only (no readable time yet): when the time is filled in later that is a SECOND stamp of the
 *        same booking — a report must not count a slot-'' stamp as a booking of its own.
 *   at   the package at the first check after the slot passed: [{ slot, ready, paid, seen, how, prev }]
 *        ready = consultReady's word · paid = how the fee stood ('' = none on record) · only from a copy read
 *        after the slot. late: true = NOT the meeting-time state: the check came more than 85 minutes after
 *        the slot (a missed check, the switch off for a while), or the check before could already have seen it.
 *   web  Webinar marks: [{ at (Monday's own time of the mark, when readable), seen, how, prev }]
 *   fu   follow-up due, ended, and how:
 *        [{ due, seen, how, prev,  rem,  ended, endedPrev, by: 'booked'|'outcome'|'moved'|'cleared' }]
 *        rem = the first remark seen on or after the due day while the follow-up was open — and made after
 *        the check before the entry opened (a remark older than the follow-up itself is not its remark).
 *        A follow-up that ended and comes back — same due day or not — is a NEW entry (one that ended by
 *        'booked' is not opened again while the lead simply still shows that date).
 *
 * Every stamp says how it was known and when the check before it was (prev; null on the first check):
 *   how 'note'     — the time is a note's own time (about a minute accurate);
 *   how 'seen'     — read off the lead's record at a check: it became so between `prev` and `seen`
 *                    (about an hour; longer after a missed check);
 *   how 'baseline' — it was already so when recording began. Not an event; a report must never count it.
 * `fa` is the first action the RECORDER saw. For a lead older than the recording it may not be the lead's
 * first ever (the notes copy reaches back 45 days and keeps only the latest remark) — a report should
 * count it only for leads created after startedAt.
 *
 * Wrong history cannot be taken back, so a check is SKIPPED (nothing read from OneDrive, nothing written)
 * unless the notes copy is ready, was read in the last 22 minutes and is not waiting for a full re-read,
 * and the Lead Board copy is under 20 minutes old. After a restart the notes copy is empty for a while;
 * without this guard a check in that gap would stamp guesses for good.
 *
 * A moment (exp, at): the Lead Board copy says how a lead stood when it was READ — up to 20 minutes before
 * the check, and it can be behind a write made since (a client who booked five minutes ago). So "has the
 * 7-day mark / the slot passed?" is asked at the copy's own time, not the check's. A moment that falls after
 * the copy was read waits for the next check, which holds a copy read after it.
 *
 * Two app copies (a deploy overlapping :29) hold Lead Board copies of different age. When the file was
 * checked less than 10 minutes ago this check adds nothing and writes nothing: applied one after the other,
 * the older copy would undo what the newer one just wrote (a moved follow-up date flapping back and forth).
 *
 * Safe write: read with the eTag → the edit (same result however often it is applied) → write If-Match;
 * a change made meanwhile (a second app copy during a deploy) is read again and the edit re-applied, 4
 * tries. The shape guard is the one the private answers form uses for its answers file (that service's own
 * tests forbid naming it in any other file) — NOT the Otter save's, which starts an empty file over an
 * unknown one: no file = start a new one; not a JSON object, a version other than 1 (higher too — a newer
 * build's file after a rollback) or no `leads` = write NOTHING, stop, say why on the status line.
 */

const FILE_PATH = 'TDOT System/lead-history.json';
const MIN = 60 * 1000;
const LEAD_COPY_MAX_AGE_MS = 20 * MIN;   // an older Lead Board copy: skip the check
const NOTES_MAX_AGE_MS = 22 * MIN;       // the notes copy is read every 10 minutes (:04, :14, :24): at :29 one missed read is still recent, two are not
const SAME_NOTE_MS = 5 * MIN;            // two note times this close are one event (the app's own entry + Monday's note)
const SAME_CHECK_MS = 10 * MIN;          // a check this soon after another (a second app copy) adds nothing at all
const AT_LATE_MS = 85 * MIN;             // an hourly check sees a slot at most 60 minutes after it passed (80 when its copy was read before the slot): later = a check was missed
const WRITE_TRIES = 4;
const MAX_STAMPS = 20;                   // per list, per lead; a full list takes no more (old history is never rewritten)
const HOWS = { note: 'note', seen: 'seen', baseline: 'baseline' };
const PAID_WORDS = ['app', 'cash', 'e-transfer', 'square', 'invoice', 'other', 'waived'];

const s = (v) => String(v == null ? '' : v).trim();
const iso = (ms) => new Date(ms).toISOString();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const leadIdOk = (v) => /^\d{4,20}$/.test(String(v));

/** 'off' | 'record' — anything else is off. */
function mode() { return s(process.env.LEAD_HISTORY).toLowerCase() === 'record' ? 'record' : 'off'; }

// ─── The side effects, behind one seam (tests replace these; nothing here is called while the switch is off) ───
const io = {
  now: () => Date.now(),
  /** The Lead Board copy as it is: { leads, at, ageMs } | null. Not a view, never starts a read. */
  leadCopy: () => require('./leadSnapshot').copyForJobs(),
  /** { at, needsFull, capped } of the notes copy. */
  notesState: () => require('./leadStatusService').copyState(),
  /** What the notes copy holds for one lead (null = nothing). */
  activityFor: (leadId) => require('./leadStatusService').activityFor(leadId),
  /** → { data, etag } | null (no file yet); throws err.corrupt when it is not a JSON object. */
  read: () => require('./oneDriveService').readJsonFile(FILE_PATH),
  /** With etag: only over that version. Without: only when there is no file yet. A clash throws err.conflict. */
  write: (data, etag) => require('./oneDriveService').writeJsonFile(FILE_PATH, data, { etag }),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

/** What may be said about a failure: a status or a code — never the message. */
function safeErr(err) {
  const st = err && err.response && err.response.status;
  if (st) return `status ${st}`;
  const code = s(err && err.code);
  return /^[A-Z_0-9]{2,40}$/.test(code) ? code : 'error';
}

// ─── What one lead shows right now (PURE — ids, times and fixed words only) ────

/** A booked slot as 'YYYY-MM-DD HH:MM' or 'YYYY-MM-DD' (Toronto) — digits only, so typed text never reaches the file. */
function cleanSlot(v) {
  const { torontoWallClock } = require('../utils/torontoTime');
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(s(torontoWallClock(v)));
  return m ? (m[2] ? `${m[1]} ${m[2]}` : m[1]) : '';
}
/** Has the slot passed at this Toronto wall time ('YYYY-MM-DD HH:MM')? A slot with no hour: once its day is over. */
const slotPassed = (slot, wall) => !!slot && !!wall && (slot.length === 16 ? slot <= wall : slot < wall.slice(0, 10));
const wallOf = (ms) => require('../utils/torontoTime').torontoWallClock(iso(ms));

/**
 * The facts of one lead at `now`. `act` = the notes copy's entry for it (or null). `copyAt` = when the Lead
 * Board copy was read (left out: now) — the two facts about a MOMENT, exp and at, are judged at that time.
 * @returns {{ fa, exp, bk, at, web, fu, remarkAt }} each null when it does not apply
 */
function factsOf(lead, act, now, copyAt) {
  const LS = require('./leadStatusService');
  const l = isObj(lead) ? lead : {};
  // The lead is known as it stood when the copy was read. A booking, a signature or a payment made between
  // that read and this check is not in it — so a moment after the read is not yet "passed with nothing done".
  const asOf = Number.isFinite(copyAt) && copyAt < now ? copyAt : now;
  const out = { fa: null, exp: null, bk: null, at: null, web: null, fu: null, remarkAt: null };

  // fa — the earliest invite note or remark the notes copy knows.
  const invites = ((act && act.invites) || []).filter(Number.isFinite);
  const remarkAt = act && act.remark && Number.isFinite(act.remark.at) ? act.remark.at : null;
  out.remarkAt = remarkAt;
  const firstInvite = invites.length ? Math.min(...invites) : null;
  if (firstInvite != null && (remarkAt == null || firstInvite <= remarkAt)) out.fa = { at: firstInvite, k: 'invite' };
  else if (remarkAt != null) out.fa = { at: remarkAt, k: 'remark' };

  // exp — the list's own "Expired" rule, and ONLY when the invite is known from a note: with no invite note the
  // expiry moment is a guess from the latest-invite day or the lead's age, and it moves with every resend.
  const f = LS.inviteFacts(l, act, asOf);
  if (f.expired && f.ep && f.ep.fromColumn === false && invites.length && Number.isFinite(f.expired.at)
    && LS.leadPhase(l, act, asOf) === 'expired') out.exp = f.ep.three ? { at: f.expired.at, round: require('./bookingRemindersService').EPISODE_3_MS } : { at: f.expired.at };

  // bk — booked by the Current status's own rule (Booked, or the signs a booking made by hand leaves). One
  // difference: a time that is only HELD, or a hold that ran out, is never a booking here. The list's rule calls
  // such a row "booked" once it carries any older consultation sign (agreement sent, form in, a meeting link),
  // and a returning client who picks a time and never pays would be written down as booked — and "seen" later.
  const st = s(l.bookingStatus);
  if (st !== 'Slot Held' && st !== 'Abandoned' && (st === 'Booked' || LS.bookedByHand(l))) {
    const slot = cleanSlot(l.bookedSlot);
    out.bk = { slot };
    // at — the package once the slot has passed (as the copy saw it: read after the slot).
    if (slotPassed(slot, wallOf(asOf))) {
      let ready = '', paid = '';
      try { ready = require('../utils/consultReady').consultReady(l); } catch (_) { /* not known */ }
      try { paid = s(require('./consultPaymentService').paidState(l).paid); } catch (_) { /* not known */ }
      out.at = { slot, ready, paid: !paid ? '' : (PAID_WORDS.includes(paid) ? paid : 'other') };
    }
  }

  // web — the Webinar mark (it sits on the Outcome cell, so a later outcome wipes it).
  if (l.webinar === 'Yes') {
    const at = Date.parse(s(l.webinarAt));
    out.web = { at: Number.isFinite(at) ? at : null };
  }

  // fu — outcome Follow-Up (the old "Ineligible" label reads as Follow-Up); due = its date, '' when it has none.
  if (require('../../config/outcomes').canonicalOutcome(l.outcome) === 'Follow-Up') {
    const due = s(l.followUpDate).slice(0, 10);
    out.fu = { due: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : '' };
  }
  return out;
}

// ─── The edit (PURE: same file + same copies + same time → same result; applied twice it adds nothing) ───────

const freshFile = (now) => ({ version: 1, startedAt: iso(now), checkedAt: '', leads: {} });

/** Why this file must not be written over ('' = it is ours). `got` = io.read()'s answer (null = no file yet). */
function shapeProblem(got) {
  if (!got) return '';
  const d = got.data;
  if (!isObj(d)) return 'the history file is not a JSON object';
  // Only a whole number is repeated (a newer build's file after a rollback). Anything else is text from a file
  // that is not ours — it goes neither to the log nor onto the status line.
  if (d.version !== 1) return Number.isSafeInteger(d.version) ? `the history file is version ${d.version}, not 1` : 'the history file has an unknown version';
  if (!isObj(d.leads)) return 'the history file has no "leads" list';
  return '';
}

const near = (aIso, ms, within = SAME_NOTE_MS) => { const t = Date.parse(s(aIso)); return Number.isFinite(t) && Math.abs(t - ms) <= within; };

/**
 * One check: add what is newly seen. Changes `data` in place.
 * @param {object} data            the file's content (shapeProblem() said it is ours) or freshFile()
 * @param {object[]} leads         the Lead Board copy
 * @param {(id:string)=>object|null} activityFor  the notes copy
 * @param {number} now
 * @param {number} [copyAt]        when the Lead Board copy was read (left out: now)
 * @returns {{ changed: boolean, added: number, baseline: boolean, leads: number }}
 */
function applyCheck(data, leads, activityFor, now, copyAt) {
  const baseline = !s(data.checkedAt);                 // the first check: what is already so is a baseline, not an event
  const prev = baseline ? null : s(data.checkedAt);
  const prevMs = prev ? Date.parse(prev) : NaN;
  const nowIso = iso(now);
  const how = (h) => (baseline ? HOWS.baseline : h);
  let added = 0;

  for (const lead of leads || []) {
    const id = s(lead && lead.id);
    if (!leadIdOk(id)) continue;
    const existing = data.leads[id];
    if (existing !== undefined && !isObj(existing)) continue;   // not ours to repair: left as it is
    const f = factsOf(lead, activityFor(id), now, copyAt);
    const e = existing || {};
    // A list of this lead: made when first needed; one that is not a list is left alone (null).
    const listOf = (k) => { if (e[k] === undefined) e[k] = []; return Array.isArray(e[k]) ? e[k] : null; };
    const push = (k, stamp) => { const xs = listOf(k); if (!xs || xs.length >= MAX_STAMPS) return false; xs.push(stamp); added++; return true; };
    const has = (k) => Array.isArray(e[k]) && e[k].length > 0;
    const last = (k) => (has(k) ? e[k][e[k].length - 1] : null);

    if (f.fa && e.fa === undefined) { e.fa = { at: iso(f.fa.at), k: f.fa.k, how: how(HOWS.note), prev }; added++; }

    // exp — ONE stamp per invite round. The round is dated from its first invite note, and that note can change:
    // the app's own entry gives way to Monday's note a minute or two later, and old notes fall out of the 45-day
    // copy. The expiry moment then moves by up to one round's length — the same expiry, never a second one.
    if (f.exp) {
      const round = Math.max(f.exp.round || require('./bookingRemindersService').EPISODE_MS, SAME_NOTE_MS);   // a 3-reminder round: 8 days
      if (!(has('exp') && e.exp.some((x) => near(x && x.at, f.exp.at, round)))) {
        const stamp = { at: iso(f.exp.at), seen: nowIso, how: how(HOWS.note), prev };
        // Late = the check before could already have seen it: its copy was under 20 minutes old, so a moment
        // 20 minutes or more before that check was in it. (A moment in those last 20 minutes may simply have
        // waited for a copy read after it — that is not late.)
        if (!baseline && Number.isFinite(prevMs) && f.exp.at <= prevMs - LEAD_COPY_MAX_AGE_MS) stamp.late = true;
        push('exp', stamp);
      }
    }

    let newBooking = false;
    if (f.bk) {
      const lb = last('bk');
      if (!lb || s(lb.slot) !== f.bk.slot) newBooking = push('bk', { slot: f.bk.slot, seen: nowIso, how: how(HOWS.seen), prev }) && !baseline;
    }

    if (f.at && !(has('at') && e.at.some((x) => s(x && x.slot) === f.at.slot))) {
      const stamp = { slot: f.at.slot, ready: f.at.ready, paid: f.at.paid, seen: nowIso, how: how(HOWS.seen), prev };
      // Late = not the meeting-time state: this check comes long after the slot (checks were missed, or the
      // switch was off), or the check before could already have seen the slot passed.
      if (!baseline && (slotPassed(f.at.slot, wallOf(now - AT_LATE_MS))
        || (Number.isFinite(prevMs) && slotPassed(f.at.slot, wallOf(prevMs - LEAD_COPY_MAX_AGE_MS))))) stamp.late = true;
      push('at', stamp);
    }

    if (f.web) {
      const same = has('web') && e.web.some((x) => (f.web.at == null ? !s(x && x.at) : near(x && x.at, f.web.at)));
      if (!same) push('web', { ...(f.web.at == null ? {} : { at: iso(f.web.at) }), seen: nowIso, how: how(HOWS.seen), prev });
    }

    // fu — one entry per follow-up; the open one (no `ended`) is closed when the follow-up stops being so.
    const lf = last('fu');
    const open = lf && isObj(lf) && !s(lf.ended) ? lf : null;
    if (open) {
      const due = s(open.due);
      if (!s(open.rem) && due && f.remarkAt != null) {
        const dayStart = require('./bookingRemindersService').torontoWallToUtc(`${due} 00:00`);
        // …and not a remark from before the follow-up existed (a "no answer" in the morning, Follow-Up set for
        // today in the afternoon): it must be later than the check before the entry opened. `rem` is written
        // once, so an old remark taken here would keep the real one out for good. A baseline entry has no check
        // before it: the due-day rule alone.
        const openedAfter = Date.parse(s(open.prev));
        const tooOld = Number.isFinite(openedAfter) && f.remarkAt <= openedAfter;
        if (Number.isFinite(dayStart) && f.remarkAt >= dayStart && !tooOld) { open.rem = iso(f.remarkAt); added++; }
      }
      const by = newBooking ? 'booked' : !f.fu ? 'outcome' : f.fu.due === due ? '' : f.fu.due ? 'moved' : 'cleared';
      if (by) { open.ended = nowIso; open.endedPrev = prev; open.by = by; added++; }
    }
    // A new entry: a due day the last entry does not have — or the same day when that entry has ENDED (the
    // outcome or the date was taken off and put back): the follow-up is open again. One that ended by 'booked'
    // is the exception: the lead usually still shows Follow-Up with that date, and that is not a new follow-up.
    const stillThat = lf && isObj(lf) && s(lf.due) === (f.fu ? f.fu.due : '') && (!s(lf.ended) || lf.by === 'booked');
    if (f.fu && f.fu.due && !stillThat) {
      push('fu', { due: f.fu.due, seen: nowIso, how: how(HOWS.seen), prev });
    }

    // Lists made above and left empty are not kept; a lead with nothing to say is not listed.
    for (const k of ['exp', 'bk', 'at', 'web', 'fu']) if (Array.isArray(e[k]) && !e[k].length) delete e[k];
    if (existing === undefined && Object.keys(e).length) data.leads[id] = e;
  }

  // The last good check. Nothing new and another check moments ago (a second app copy): leave the file alone.
  const checkedMs = Date.parse(s(data.checkedAt));
  const justChecked = Number.isFinite(checkedMs) && now - checkedMs < SAME_CHECK_MS;
  const changed = added > 0 || !justChecked;
  if (changed && !(Number.isFinite(checkedMs) && checkedMs > now)) data.checkedAt = nowIso;
  return { changed, added, baseline, leads: Object.keys(data.leads).length };
}

// ─── The hourly check ────────────────────────────────────────────────────────

let _running = false;
let _last = null;   // the last check of THIS app copy: { at, outcome: 'ok'|'skipped'|'stopped'|'failed', reason, added }
// The meeting-time package stamps (`at`) as the last GOOD check of this app copy left them in the file — kept in
// memory only, for the "Process checks" card of Reporting (round 3 step 7). Nothing is read for it: it is a copy of
// what the hourly check already held. Lead ids, slots and consultReady's fixed words — nothing else.
let _meeting = null;   // { loadedAt: ISO, stamps: Map<'<lead id>|<slot>', ready word> }
function rememberMeeting(data, now) {
  try {
    const READY_WORDS = require('../utils/consultReady').WORDS;
    const stamps = new Map();
    for (const id of Object.keys((data && data.leads) || {})) {
      const list = data.leads[id] && data.leads[id].at;
      if (!leadIdOk(id) || !Array.isArray(list)) continue;
      for (const x of list) {
        // Only a stamp that IS the meeting-time state: not one from the baseline (already so when recording began)
        // and not a late one (a missed check — the package may have changed since the meeting).
        if (!x || x.late || x.how !== HOWS.seen || !READY_WORDS.includes(x.ready) || !s(x.slot)) continue;
        stamps.set(`${id}|${s(x.slot)}`, x.ready);
      }
    }
    _meeting = { loadedAt: iso(now), stamps };
  } catch (_) { _meeting = null; }   // never a reason for the check itself to fail: the card then says "as it is now"
}
/**
 * The meeting-time package stamps this app copy holds in memory, or null (the switch is off, or no good check has
 * run here yet — after a restart, until the next hourly check). NO I/O: it never reads the file, OneDrive or Monday.
 * The caller must not change the Map. A key is '<lead id>|<slot as cleanSlot writes it>', a value one of consultReady's words.
 */
function meetingStamps() {
  if (mode() !== 'record' || !_meeting) return null;
  return { loadedAt: _meeting.loadedAt, stamps: _meeting.stamps };
}
const remember = (r) => { _last = { at: iso(io.now()), outcome: r.outcome, reason: r.reason || '', added: r.added || 0 }; return r; };

/** Why the two copies cannot be trusted right now ('' = they can). Reads no file, starts no read. */
function notReady(now) {
  const notes = io.notesState();
  if (!notes || !(notes.at > 0)) return { why: 'the notes copy is not ready yet' };
  if (now - notes.at > NOTES_MAX_AGE_MS) return { why: 'the notes copy was last read more than 22 minutes ago' };
  if (notes.needsFull) return { why: 'the notes copy is waiting for a full re-read' };
  const copy = io.leadCopy();
  if (!copy || !Array.isArray(copy.leads)) return { why: 'there is no Lead Board copy yet' };
  if (!(copy.ageMs < LEAD_COPY_MAX_AGE_MS)) return { why: 'the Lead Board copy is 20 minutes old or more' };
  return { why: '', copy, capped: !!notes.capped };
}

/**
 * One check. Never throws.
 * @returns {Promise<{ ok: boolean, outcome: 'off'|'ok'|'skipped'|'stopped'|'failed', reason?: string, added?: number, wrote?: boolean }>}
 */
async function runOnce() {
  if (mode() !== 'record') return { ok: true, outcome: 'off' };   // off: nothing is read, nothing is remembered
  if (_running) return { ok: true, outcome: 'skipped', reason: 'a check is already running' };
  _running = true;
  try {
    const now = io.now();
    const ready = notReady(now);
    if (ready.why) {
      io.log(`[LeadHistory] check skipped: ${ready.why}`);
      return remember({ ok: true, outcome: 'skipped', reason: ready.why });
    }
    if (ready.capped) io.warn('[LeadHistory] the notes copy stopped at its page cap, so it reaches back less than its 45 days');
    for (let attempt = 0; ; attempt++) {
      let got;
      try { got = await io.read(); }
      catch (err) {
        if (err && err.corrupt) {
          io.warn('[LeadHistory] STOPPED: the history file is not a JSON object — nothing was written');
          return remember({ ok: false, outcome: 'stopped', reason: 'the history file is not a JSON object' });
        }
        io.warn(`[LeadHistory] the history file could not be read (${safeErr(err)})`);
        return remember({ ok: false, outcome: 'failed', reason: 'the history file could not be read' });
      }
      const problem = shapeProblem(got);
      if (problem) {
        io.warn(`[LeadHistory] STOPPED: ${problem} — nothing was written`);
        return remember({ ok: false, outcome: 'stopped', reason: problem });
      }
      // Another app copy checked moments ago (a deploy overlapping :29; also found on a re-read after a clash):
      // add nothing, write nothing. Its Lead Board copy and this one are of different age, and the older one
      // applied second would contradict the newer (close the follow-up it just opened, re-open the old date).
      const lastMs = got ? Date.parse(s(got.data.checkedAt)) : NaN;
      if (Number.isFinite(lastMs) && Math.abs(now - lastMs) < SAME_CHECK_MS) {
        io.log('[LeadHistory] check left alone: the history file was checked moments ago (another app copy)');
        rememberMeeting(got.data, now);
        return remember({ ok: true, outcome: 'ok', added: 0, wrote: false });
      }
      const data = got ? got.data : freshFile(now);
      const r = applyCheck(data, ready.copy.leads, io.activityFor, now, ready.copy.at);   // the same `now` and the same copy on every try
      if (!r.changed) { rememberMeeting(data, now); return remember({ ok: true, outcome: 'ok', added: 0, wrote: false }); }
      try {
        await io.write(data, got ? (got.etag || '') : '');
        rememberMeeting(data, now);   // only what was really written
        io.log(`[LeadHistory] check done: ${r.added} new stamp(s)${r.baseline ? ' (the baseline)' : ''}, ${r.leads} lead(s) tracked`);
        return remember({ ok: true, outcome: 'ok', added: r.added, wrote: true });
      } catch (err) {
        if (err && err.conflict && attempt < WRITE_TRIES - 1) continue;   // changed meanwhile: read again, apply again
        io.warn(`[LeadHistory] the history file could not be written (${err && err.conflict ? 'it kept changing' : safeErr(err)})`);
        return remember({ ok: false, outcome: 'failed', reason: 'the history file could not be written' });
      }
    }
  } catch (_) {
    io.warn('[LeadHistory] the check failed');
    return remember({ ok: false, outcome: 'failed', reason: 'the check failed' });
  } finally { _running = false; }
}

/** The scheduler's hourly call. */
const tick = () => runOnce();

// ─── The status line (named admins, Engine Controls) ─────────────────────────

/** PURE. The one line, in plain words. */
function statusLine(st) {
  const { torontoTime } = require('../utils/torontoTime');
  const when = (v) => { const t = torontoTime(Date.parse(s(v))); return t ? `${t} (Toronto)` : ''; };
  if (!st || st.mode !== 'record') return 'Lead history: switched off (LEAD_HISTORY). Nothing is read or written.';
  if (st.stopReason) return `Lead history: STOPPED — ${st.stopReason}. Nothing is written until the file is put right.`;
  const parts = [];
  if (st.unread) parts.push('the history file could not be read just now');
  else if (!st.exists) parts.push('switched on — no history file yet (the first good check starts it, hourly at :29)');
  else {
    parts.push(`recording since ${when(st.recordingSince) || 'an unknown time'}`);
    parts.push(`${st.leadsTracked} lead${st.leadsTracked === 1 ? '' : 's'} tracked`);
    parts.push(`last good check ${when(st.lastGoodCheck) || 'not yet'}`);
  }
  const lr = st.lastRun;
  if (lr && lr.outcome !== 'ok' && lr.reason) parts.push(`last check here ${lr.outcome === 'skipped' ? 'skipped' : 'did not finish'}: ${lr.reason}`);
  return `Lead history: ${parts.join(' · ')}.`;
}

/**
 * What the status line says. Off: nothing is read. On: ONE read of the history file (never a write, never
 * Monday). Carries times, a count and fixed reasons — never a lead id.
 */
async function status() {
  if (mode() !== 'record') { const st = { mode: 'off' }; return { ...st, line: statusLine(st) }; }
  const st = { mode: 'record', exists: false, unread: false, recordingSince: '', leadsTracked: 0, lastGoodCheck: '', stopReason: '', lastRun: _last };
  try {
    const got = await io.read();
    const problem = shapeProblem(got);
    if (problem) st.stopReason = problem;
    else if (got) {
      st.exists = true;
      st.recordingSince = s(got.data.startedAt);
      st.leadsTracked = Object.keys(got.data.leads).length;
      st.lastGoodCheck = s(got.data.checkedAt);
    }
  } catch (err) {
    if (err && err.corrupt) st.stopReason = 'the history file is not a JSON object';
    else st.unread = true;
  }
  return { ...st, line: statusLine(st) };
}

module.exports = {
  mode, tick, runOnce, status, statusLine, meetingStamps,
  factsOf, applyCheck, shapeProblem, freshFile, cleanSlot, slotPassed,
  FILE_PATH, LEAD_COPY_MAX_AGE_MS, NOTES_MAX_AGE_MS, SAME_NOTE_MS, SAME_CHECK_MS, AT_LATE_MS, WRITE_TRIES, MAX_STAMPS,
  io,
  _reset: () => { _running = false; _last = null; _meeting = null; },
};
