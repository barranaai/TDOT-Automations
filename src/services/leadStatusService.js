'use strict';

/**
 * The Leads list's "Current status" (Faran 2026-10-28): where the lead is WITH
 * US — not their immigration status. One line per lead, the latest thing that
 * happened:
 *   an Outcome (Retain / Follow-Up / Newsletter / Not Wanted)  — always wins;
 *   Booked (also booked by hand), Paid / fee waived — not booked yet,
 *   Booking in progress (a time held while they pay);
 *   otherwise the LATEST of: Invite sent · 1st reminder sent · 2nd reminder sent ·
 *   a remark from "Outcome & remarks" (its preset, e.g. "No answer / voicemail") ·
 *   Booking not finished (a held time ran out) · Expired (no booking 7 days
 *   after the first invite — both reminders are over by then; 9 days, and a
 *   3rd reminder sent, in a 3-reminder round — bookingRemindersService);
 *   Invite failed / Invite sending; New (nothing yet).
 *
 * The invite, the reminders and the remarks live in the lead's NOTES. Reading
 * every lead's notes per page load is far too slow, so this keeps a copy of the
 * Lead Board's recent notes (one board-wide read, newest first — 1,000 notes
 * ≈ 8 days ≈ 13 s on 2026-10-28): a first read back HORIZON_DAYS at boot, then
 * every 10 minutes only the new ones, and a full re-read every 6 hours. The app's
 * own invite / reminder / remark writes are added at once (record()). Until the
 * first read finishes, the list shows what the lead's columns alone say.
 * Read-only on Monday.
 */

const { canonicalOutcome } = require('../../config/outcomes');

const HOUR = 60 * 60 * 1000, DAY = 24 * HOUR;
const HORIZON_DAYS   = 45;
const PAGE           = 100;
const MAX_PAGES_FULL = 70;
const MAX_PAGES_STEP = 15;
const FULL_EVERY_MS  = 6 * HOUR;
const EXPIRE_AFTER_MS = 7 * DAY;     // no booking 7 days after the first invite (reminders at 2 and 5 days)
const EXPIRE_AFTER_3_MS = 9 * DAY;   // a 3-reminder round (reminders at 2, 5 and 7 days — PB4-Q7 = B): 9 days
const EMPTY_REM = Object.freeze({ claims: [], fails: [], copies: [] });
/** The reminder numbers of a round (numbers, never Object.keys strings): 1, 2 — and 3 in a 3-reminder round. */
const nsFor = (ep) => (ep && ep.three ? [1, 2, 3] : [1, 2]);
const REMINDER_LABEL = { 1: '1st reminder sent', 2: '2nd reminder sent', 3: '3rd reminder sent' };

const s = (v) => String(v == null ? '' : v).trim();
const INVITE_RE = /Booking invite emailed|Booking invite email WAS DELIVERED/i;
// The app's own note only — "📧 Webinar email sent to <address> on <day>" — never a remark or a typed update that mentions those words.
const WEBINAR_RE = /^\s*(?:📧\s*)?Webinar email sent to \S+ on \d{4}-\d{2}-\d{2}\b/;
const REMARK_RE = /^\s*📝\s*\[Remark(?:\s*·\s*([^\]]*))?\]\s*([\s\S]*)$/;

/** The side effects behind one seam (tests replace them). */
const io = {
  now: () => Date.now(),
  async fetchPage(page) {
    const { leadBoardId } = require('../../config/monday');
    const d = await require('./mondayApi').query(
      `query($b:[ID!]){ boards(ids:$b){ updates(limit:${PAGE}, page:${page}){ id item_id created_at text_body } } }`,
      { b: [String(leadBoardId)] });
    return (d && d.boards && d.boards[0] && d.boards[0].updates) || [];
  },
  warn: (m) => console.warn(m),
  log: (m) => console.log(m),
};

// ─── The notes copy ──────────────────────────────────────────────────────────

let _byItem = new Map();   // itemId → { invites: [ms], rem: {1:{claims,fails,copies}, 2:{…}}, remark: {label, by, at} }
let _seen = new Set();     // note ids already applied
let _at = 0, _fullAt = 0, _inFlight = null;
let _fullCapped = false;   // the last full read stopped at its page cap: the copy reaches back less than HORIZON_DAYS

function entry(map, itemId) {
  const k = String(itemId);
  if (!map.has(k)) map.set(k, { invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null });
  return map.get(k);
}

/** What one note says, for the status ('' kinds are ignored). */
function classify(text) {
  const t = s(text);
  // Staff-typed consultation notes / Otter summaries are free text: never a system marker (2026-11-10).
  if (require('./updatesService').isStaffTypedEntry(t)) return { kind: '' };
  if (INVITE_RE.test(t)) return { kind: 'invite' };
  if (WEBINAR_RE.test(t)) return { kind: 'webinar' };
  const BR = require('./bookingRemindersService');
  for (const n of [1, 2, 3]) {   // no note before the 3rd reminder carries its "3 (the last)" words
    if (t.includes(BR.failText(n))) return { kind: 'fail', n };
    if (t.includes(BR.copyText(n))) return { kind: 'copy', n };
    if (t.includes(BR.claimText(n))) return { kind: 'claim', n };
  }
  const m = REMARK_RE.exec(t);
  if (m) {
    const rest = s(m[2]);
    const { REMARK_PRESETS } = require('../../config/leadRemarks');
    const preset = REMARK_PRESETS.find((p) => rest === p.label || rest.startsWith(`${p.label} — `));
    const label = preset ? preset.label : (rest ? `Remark: ${rest.length > 40 ? `${rest.slice(0, 39)}…` : rest}` : 'Remark');
    return { kind: 'remark', label, by: s(m[1]), text: rest.slice(0, 300) };
  }
  return { kind: '' };
}

function apply(map, itemId, at, c) {
  if (!c.kind || !Number.isFinite(at)) return;
  const e = entry(map, itemId);
  if (c.kind === 'invite') e.invites.push(at);
  else if (c.kind === 'webinar') e.webinars.push(at);
  else if (c.kind === 'remark') { if (!e.remark || at >= e.remark.at) e.remark = { label: c.label, by: c.by, at, text: c.text || '' }; }
  else (e.rem[c.n] = e.rem[c.n] || { claims: [], fails: [], copies: [] })[{ claim: 'claims', fail: 'fails', copy: 'copies' }[c.kind]].push(at);
}

/*
 * The person's invites, across their lead rows (2026-12-10 review of the 3rd reminder). The reminder engine keeps ONE
 * round per person — every row with the same email, read together — but the list reads one row's notes. A second row
 * invited on/after the 3rd reminder's start day, inside a round the person began BEFORE it, would otherwise wait for a
 * 3rd reminder the engine never sends (and stay off Expired for 2 more days). So the copy also remembers, per invite
 * address, when invites went out (the address the invite note itself names). Kept beside the copy it belongs to (a
 * full read swaps both at once); held in memory only, never shown or sent anywhere. Read only for a 3-reminder round.
 */
const _personIdx = new WeakMap();   // notes copy (Map) → { byAddr: Map<addr, ms[]>, ofItem: Map<itemId, Set<addr>> }
function personIdx(map) {
  if (!_personIdx.has(map)) _personIdx.set(map, { byAddr: new Map(), ofItem: new Map() });
  return _personIdx.get(map);
}
function indexInvite(map, itemId, at, text) {
  const addr = require('./bookingRemindersService').inviteAddress(text);
  if (!addr || !Number.isFinite(at)) return;
  const idx = personIdx(map);
  if (!idx.byAddr.has(addr)) idx.byAddr.set(addr, []);
  idx.byAddr.get(addr).push(at);
  const k = String(itemId);
  if (!idx.ofItem.has(k)) idx.ofItem.set(k, new Set());
  idx.ofItem.get(k).add(addr);
}
/** Every invite time the person had (by the addresses this row's invites went to, and the row's email). [] = not known. */
function personInvites(l) {
  const idx = _personIdx.get(_byItem);
  if (!idx || !l) return [];
  const addrs = new Set(idx.ofItem.get(s(l.id)) || []);
  const e = s(l.email).toLowerCase();
  if (e) addrs.add(e);
  const out = [];
  for (const a of addrs) out.push(...(idx.byAddr.get(a) || []));
  return out;
}

/**
 * Read the board's notes newest first. full: back to the horizon; otherwise
 * until a note already seen. Never throws (the list keeps the last copy).
 */
function refresh({ full = false } = {}) {
  if (_inFlight) return _inFlight;
  const now = io.now();
  const doFull = full || !_at || now - _fullAt > FULL_EVERY_MS;
  _inFlight = (async () => {
    const horizon = now - HORIZON_DAYS * DAY;
    const map = doFull ? new Map() : _byItem;
    const seen = doFull ? new Set() : _seen;
    let pages = 0, overlap = false, reachedEnd = false, reachedHorizon = false;
    const cap = doFull ? MAX_PAGES_FULL : MAX_PAGES_STEP;
    for (let page = 1; page <= cap; page++) {
      const ups = await io.fetchPage(page);
      pages++;
      if (!ups.length) { reachedEnd = true; break; }
      let old = false;
      for (const u of ups) {
        const id = s(u.id);
        if (!doFull && _seen.has(id)) { overlap = true; continue; }
        if (seen.has(id)) continue;                 // a page that shifted while reading
        const at = Date.parse(s(u.created_at));
        if (at < horizon) { old = true; continue; }
        seen.add(id);
        try { require('./consultNotesIndex').see(u.item_id, at, u.text_body); } catch (_) { /* the consultation-notes record never stops the notes copy */ }
        const c = classify(u.text_body);
        apply(map, u.item_id, at, c);
        if (c.kind === 'invite') indexInvite(map, u.item_id, at, u.text_body);
      }
      if (old) reachedHorizon = true;
      if (overlap || old) break;
    }
    if (!doFull && !overlap && !reachedEnd) {
      // More new notes than one step reads — start over from a full read next time.
      _fullAt = 0;
    }
    if (doFull) { _byItem = map; _seen = seen; _fullAt = now; _fullCapped = !reachedEnd && !reachedHorizon; }
    _at = now;
    try { require('./consultNotesIndex').saveSoon({ full: doFull, capped: _fullCapped, horizon, end: reachedEnd, behind: _fullAt === 0 }); } catch (_) { /* the consultation-notes record is saved at the next read */ }
    return { ok: true, full: doFull, pages, leads: _byItem.size };
  })().catch((err) => { io.warn(`[LeadStatus] the notes could not be read: ${err.message}`); return { ok: false, error: err.message }; })
    .finally(() => { _inFlight = null; });
  _inFlight.then((r) => { try { if (r && r.ok === false) require('./consultNotesIndex').readFailed(); } catch (_) { /* the consultation-notes record never stops the notes copy */ } });
  return _inFlight;
}

/** The app's own writes, added at once (the next read brings the real note too). */
function record(itemId, text, at = io.now()) {
  try {
    const c = classify(text);
    apply(_byItem, itemId, at, c);
    if (c.kind === 'invite') indexInvite(_byItem, itemId, at, text);
  } catch (_) { /* never in the way of the write */ }
}

/** What the notes copy holds for one lead (null = nothing / not read yet). */
const activityFor = (itemId) => _byItem.get(String(itemId)) || null;
const ready = () => _at > 0;
/**
 * For a background job that must not stamp from a half-known copy (the lead history recorder, 2026-12-05).
 * Read-only: at = when the last good notes read began (0 = none yet) · needsFull = a step read could not catch
 * up, so notes are missing until the next read starts over · capped = the last full read stopped at its page cap.
 */
const copyState = () => ({ at: _at, needsFull: _at > 0 && _fullAt === 0, capped: _fullCapped });

// ─── The status ──────────────────────────────────────────────────────────────

/** Was the lead booked by hand (status never set to "Booked")? The signs a booking leaves. */
function bookedByHand(l) {
  const st = s(l.bookingStatus);
  if (st === 'Cancelled') return false;   // a cancelled consultation keeps its time, payment and package facts: they are not a booking
  return !!((s(l.bookedSlot) && st !== 'Slot Held' && st !== 'Abandoned') || s(l.consultationHeld) || s(l.meetingLink)
    || s(l.squareBookingId) || s(l.consultAgreementSent) || s(l.preConsultSubmitted) === 'Yes');
}

/**
 * The invite facts both the status and the stage read (one place, so they never disagree). Pure.
 * invite: { at } the latest invite of the current pair · reminders[1|2]: { at } sent in that pair (and [3] in a
 * 3-reminder round) · abandoned: { at } a held time ran out · expired: { at } no booking 7 days after the pair's first
 * invite (9 days in a 3-reminder round).
 */
function inviteFacts(l, act, now) {
  const st = s(l.bookingStatus);
  const invited = s(l.bookingInvite) === 'Sent';
  const BR = require('./bookingRemindersService');
  const invites = act ? act.invites.slice().sort((a, b) => a - b) : [];
  let ep = null;
  if (invited || invites.length) {
    ep = BR.episodeOf(invites.map((at) => ({ at, text: 'Booking invite emailed' })), invited ? s(l.inviteSentAt).slice(0, 10) : '');
  }
  if (ep && ep.three) ep = personRound(ep, invites, l);
  const out = { invited, ep, invite: null, reminders: ep && ep.three ? { 1: null, 2: null, 3: null } : { 1: null, 2: null }, abandoned: null, expired: null };
  const lastInvite = ep ? ep.lastInvite : NaN;   // a resend whose note was lost counts by its Booking Invite date
  if (Number.isFinite(lastInvite) && (invited || invites.length)) out.invite = { at: lastInvite };
  if (act && ep) {
    for (const n of nsFor(ep)) {
      const r = act.rem[n] || EMPTY_REM;
      const inPair = (xs) => xs.filter((t) => t >= ep.anchor);
      const claims = inPair(r.claims), fails = inPair(r.fails), copies = inPair(r.copies);
      if (claims.length > fails.length || copies.length) out.reminders[n] = { at: Math.max(...claims, ...copies) };
    }
  }
  if (st === 'Abandoned') {
    const at = Date.parse(s(l.slotHeldUntil));
    out.abandoned = { at: Number.isFinite(at) ? at : 0 };
  }
  const expMs = ep && ep.three ? EXPIRE_AFTER_3_MS : EXPIRE_AFTER_MS;
  if (ep && invited && now >= ep.anchor + expMs) out.expired = { at: ep.anchor + expMs };
  if (invited && !ep) {
    // "Sent" with no date and no invite note in the 45-day copy (2026-11-05 review): an invite from before the date
    // stamp (2026-07-04) or set by hand — when is unknown. It IS an invite (never "New"), and expired once the lead
    // is 7 days old (the invite cannot be older than the lead).
    out.invite = { at: 0 };
    const c = Date.parse(s(l.createdAt));
    if (!Number.isFinite(c) || now >= c + EXPIRE_AFTER_MS) out.expired = { at: Number.isFinite(c) ? c + EXPIRE_AFTER_MS : 0 };
  }
  return out;
}

/**
 * A 3-reminder round on this row, checked against the person's round (only called when ep.three, so with the 3rd
 * reminder off nothing here runs). The engine's round for the person is the one their FIRST invite started: when
 * another of their rows was invited earlier, inside the same round (as the engine counts it), and that round began
 * before the start day, the engine gives it 2 reminders — so this row does too (today's rules: its own first invite,
 * 7 days to Expired). Anything else keeps the row's 3-reminder round.
 */
function personRound(ep, invites, l) {
  const others = personInvites(l);
  if (!others.length) return ep;
  const BR = require('./bookingRemindersService');
  const upTo = [...new Set([...invites, ...others])].filter((t) => Number.isFinite(t) && t <= ep.lastInvite);
  const pep = BR.episodeOf(upTo.map((at) => ({ at, text: 'Booking invite emailed' })), '');
  if (!pep || pep.three || !(pep.anchor < ep.anchor)) return ep;
  const { three, ...rest } = ep;   // eslint-disable-line no-unused-vars
  return rest;
}

/**
 * The lead's current status. Pure.
 * @returns {{ key: string, label: string, at: number|null, tone: 'green'|'blue'|'amber'|'red'|'grey', by?: string }}
 */
function leadStatus(l, act, now) {
  // The Webinar mark (2026-11-11) is read off `outcome` by leadService: here — the Leads list — it shows as the lead's outcome.
  const oc = canonicalOutcome(l.outcome) || s(l.outcome) || (l.webinar === 'Yes' ? 'Webinar' : '');
  if (oc) {
    const at = Date.parse(s(l.outcomeChangedAt) || s(l.webinarAt));
    return { key: 'outcome', label: `Outcome: ${oc}`, at: Number.isFinite(at) ? at : null,
      tone: { Retain: 'green', 'Follow-Up': 'amber', Newsletter: 'grey', 'Not Wanted': 'red', Webinar: 'blue' }[oc] || 'grey' };
  }
  const st = s(l.bookingStatus);
  // A cancelled consultation (an Outcome, above, still wins). The key is the label's own words: the Leads
  // filter and the export print a key they do not know as it is, so the pill, the filter and the sheet agree.
  if (st === 'Cancelled') return { key: 'Consultation cancelled', label: 'Consultation cancelled', at: null, tone: 'red', slot: s(l.bookedSlot) };
  if (st === 'Booked' || bookedByHand(l)) return { key: 'booked', label: 'Booked', at: null, tone: 'green', slot: s(l.bookedSlot) };
  if (s(l.squareConsultTxnId)) return { key: 'paid', label: 'Paid — no time booked yet', at: null, tone: 'green' };
  if (s(l.consultPayment)) {
    let waived = false; try { waived = JSON.parse(s(l.consultPayment)).kind === 'waived'; } catch (_) { /* recorded */ }
    return { key: 'paid', label: waived ? 'Fee waived — no time booked yet' : 'Fee recorded — no time booked yet', at: null, tone: 'green' };
  }
  if (st === 'Slot Held' && Date.parse(s(l.slotHeldUntil)) > now) return { key: 'holding', label: 'Booking in progress', at: null, tone: 'blue' };

  // The latest of the dated events.
  const events = [];
  const f = inviteFacts(l, act, now);
  if (f.invite) events.push({ key: 'invite', label: 'Invite sent', at: f.invite.at, tone: 'blue' });
  for (const n of nsFor(f.ep)) {
    if (f.reminders[n]) events.push({ key: `reminder${n}`, label: REMINDER_LABEL[n], at: f.reminders[n].at, tone: 'amber' });
  }
  if (act && act.remark) events.push({ key: 'remark', label: act.remark.label, at: act.remark.at, tone: 'grey', by: act.remark.by, detail: act.remark.text || '' });
  if (f.abandoned) events.push({ key: 'abandoned', label: 'Booking not finished', at: f.abandoned.at, tone: 'amber' });
  if (f.expired) events.push({ key: 'expired', label: 'Expired', at: f.expired.at, tone: 'red' });
  if (events.length) return events.reduce((a, b) => (b.at >= a.at ? b : a));
  if (s(l.bookingInvite) === 'Failed') return { key: 'invite-failed', label: 'Invite failed', at: null, tone: 'red' };
  if (s(l.bookingInvite) === 'Send') return { key: 'invite-sending', label: 'Invite sending', at: null, tone: 'blue' };
  return { key: 'new', label: 'New', at: null, tone: 'blue' };   // new = blue on every staff page (the pill's colour only)
}

/**
 * The Leads list tabs (Faran 2026-11-05): how far the booking invite has gone. Every lead is in exactly one:
 *   new        — no invite yet (also "Invite failed" / "Invite sending")
 *   invite     — invite sent, no reminder yet; also a booking in progress, a booking not finished, and paid /
 *                fee recorded with no time yet (Faran: "booking in progress under invite sent")
 *   reminder1  — the 48-hour reminder went out · reminder2 — the 5-day reminder went out
 *   reminder3  — the 7-day reminder went out (only in a 3-reminder round, PB4-Q7 = B; not in PHASES)
 *   expired    — no booking 7 days after the first invite (9 in a 3-reminder round; the same rule as the "Expired" status)
 * The tab is the latest invite step, picked exactly as the Current status picks it; a remark or an Outcome never
 * moves a lead between tabs (the Current status column shows those). Pure.
 */
const PHASES = ['new', 'invite', 'reminder1', 'reminder2', 'expired'];   // 'reminder3' exists only in 3-reminder rounds (not listed here)
function leadPhase(l, act, now) {
  const st = s(l.bookingStatus);
  // Booking under way or done (live hold, paid / fee recorded, booked by hand): in the booking, never New or Expired.
  // A cancelled consultation stays here too (said on purpose: every lead is in exactly one tab).
  if (st === 'Cancelled' || st === 'Booked' || bookedByHand(l) || s(l.squareConsultTxnId) || s(l.consultPayment)) return 'invite';
  if (st === 'Slot Held' && Date.parse(s(l.slotHeldUntil)) > now) return 'invite';
  const f = inviteFacts(l, act, now);
  // The latest invite step — picked exactly as the Current status picks it (same order, same ties), minus remarks
  // and Outcomes; "Booking not finished" counts as the invite stage (and never New).
  const steps = [];
  if (f.invite) steps.push({ phase: 'invite', at: f.invite.at });
  for (const n of nsFor(f.ep)) if (f.reminders[n]) steps.push({ phase: `reminder${n}`, at: f.reminders[n].at });
  if (f.abandoned) steps.push({ phase: 'invite', at: f.abandoned.at });
  if (f.expired) steps.push({ phase: 'expired', at: f.expired.at });
  if (!steps.length) return 'new';
  return steps.reduce((a, b) => (b.at >= a.at ? b : a)).phase;
}

/**
 * The Toronto day ('YYYY-MM-DD') a lead on the Expired tab expired: no booking 7 days after the first invite of its
 * current pair (Leads "at a glance", 2026-12-08). '' when the lead is NOT on the Expired tab (leadPhase decides, so
 * the tab and the day never disagree), and '' when the expiry time is not known (an undated "Sent" with no created
 * date). Pure.
 */
function expiredDayOf(l, act, now) {
  if (leadPhase(l, act, now) !== 'expired') return '';
  const f = inviteFacts(l, act, now);
  const at = f.expired ? f.expired.at : 0;
  if (!(at > 0)) return '';
  return require('../utils/torontoTime').torontoDay(new Date(at).toISOString());
}

module.exports = {
  refresh, record, activityFor, ready, copyState, leadStatus, leadPhase, inviteFacts, expiredDayOf, PHASES, bookedByHand, classify,
  EXPIRE_AFTER_MS, EXPIRE_AFTER_3_MS, HORIZON_DAYS,
  io,
  _reset: () => { _byItem = new Map(); _seen = new Set(); _at = 0; _fullAt = 0; _inFlight = null; _fullCapped = false; },
};
