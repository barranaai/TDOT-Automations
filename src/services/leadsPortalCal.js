'use strict';

/**
 * The Leads page's Calendar view (LEADS_NEW_LOOK, group 2a; demo pages-dash.js renderCalendar). READ ONLY and 0 Monday
 * calls: built from the shared Lead Board copy already held in memory (leadSnapshot.copyForJobs) — never a read of its
 * own. Before the copy is first read the answer says so (known: false) and the page asks to try again.
 *
 * One booking per Lead Board row with a consultation slot (bookedSlot), shown on its Toronto day and time:
 *   booked     Booking Status Booked, or a slot saved by hand on a lead that is not Booked (the Booked strip's rule)
 *   held       Slot Held: the client is paying online right now
 *   done       a consultation held date is saved
 *   cancelled  Booking Status Cancelled (shown struck through)
 * Left out: test records, Abandoned slots, rows whose slot is not a date.
 * Each booking carries only: lead id, name, day, time, consultant, meeting type (In-person / Virtual / Phone Call), state,
 * and whether the lead is on the Leads list (its side panel opens; otherwise the lead page). Never a meeting link, a
 * Square id, an amount, an email, a phone, a token, a folder id or a client account id.
 */

const MAX_DAYS = 62;                        // a month grid is at most 42 days; a little room
const MEETING_TYPES = ['In-person', 'Virtual', 'Phone Call'];   // consultationService.js MEETING_TYPES
const NEXT_N = 8;                           // the demo's "Next appointments" (pages-dash.js:179)

const s = (v) => String(v == null ? '' : v).trim();
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(s(d));
const dayMs = (d) => Date.parse(d + 'T12:00:00Z');

/** A slot as { day, time } in Toronto ('' time = no hour saved); null when it is not a date. PURE. */
function slotOf(v) {
  const { torontoWallClock } = require('../utils/torontoTime');
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(s(torontoWallClock(v)));
  if (!m) return null;
  return { day: m[1], time: m[2] ? m[2] + ':' + m[3] : '' };
}

/** The booking's state, or '' (not shown). PURE. */
function stateOf(l, now) {
  const st = s(l.bookingStatus);
  if (st === 'Abandoned') return '';
  if (st === 'Cancelled') return 'cancelled';
  if (s(l.consultationHeld)) return 'done';
  if (st === 'Slot Held') {
    // a hold that has run out is no booking (bookingService's own rule: live only while slotHeldUntil > now)
    const until = Date.parse(s(l.slotHeldUntil));
    if (now && now.ms != null && !(until > now.ms)) return '';
    return 'held';
  }
  if (!st || st === 'Not Yet') return '';   // 'Not Yet' (or no status) with a slot left over is not a booking
  // a Booked slot whose time has passed with no consultation-held date: shown grey, not as a live booking
  if (now && now.wall) {
    const sl = slotOf(l.bookedSlot);
    if (sl && (sl.day < now.wall.slice(0, 10) || (sl.time && (sl.day + ' ' + sl.time) < now.wall.slice(0, 16)))) return 'past';
  }
  return 'booked';
}

/** Every booking in the copy (PURE). onList: Set of lead ids on the Leads list. */
function eventsOf(all, { isTest, onList, now }) {
  const out = [];
  for (const l of all || []) {
    if (!l || !s(l.bookedSlot) || (isTest && isTest(l))) continue;
    const sl = slotOf(l.bookedSlot);
    if (!sl) continue;
    const state = stateOf(l, now);
    if (!state) continue;
    const mt = s(l.meetingType);
    out.push({
      id: String(l.id), name: s(l.fullName || l.name), day: sl.day, time: sl.time,
      consultant: s(l.assignedConsultant), type: MEETING_TYPES.includes(mt) ? mt : '', state,
      list: !!(onList && onList.has(String(l.id))),
    });
  }
  out.sort((a, b) => (a.day + (a.time || '99:99')).localeCompare(b.day + (b.time || '99:99')) || a.name.localeCompare(b.name));
  return out;
}

/** The query: from / to Toronto days, from <= to, at most MAX_DAYS. PURE. */
function queryOk(q) {
  if (!q || !isDay(q.from) || !isDay(q.to)) return false;
  if (Number.isNaN(dayMs(q.from)) || Number.isNaN(dayMs(q.to))) return false;
  const span = (dayMs(q.to) - dayMs(q.from)) / 86400000;
  return span >= 0 && span < MAX_DAYS;
}

/** The answer for a window (PURE over its inputs). */
function calOf({ all, isTest, onList, from, to, today, consultants }) {
  const evs = eventsOf(all, { isTest, onList, now: today && today.wall ? { wall: today.wall, ms: today.ms } : null });
  const names = new Set((consultants || []).filter(Boolean));
  evs.forEach((x) => { if (x.consultant) names.add(x.consultant); });
  const wall = today.wall || '';
  return {
    known: true, from, to, today: today.day,
    types: MEETING_TYPES.slice(),
    consultants: [...names].sort((a, b) => a.localeCompare(b)),
    events: evs.filter((x) => x.day >= from && x.day <= to),
    // the next bookings from now on (not cancelled), whatever the window
    next: evs.filter((x) => x.state !== 'cancelled' && x.state !== 'past' && (x.day > today.day || (x.day === today.day && (!x.time || (x.day + ' ' + x.time) >= wall)))).slice(0, NEXT_N),
  };
}

/** GET /api/leads-portal/cal — from memory only. */
function calAnswer(q, { now } = {}) {
  const snap = require('./leadSnapshot');
  const T = require('../utils/torontoTime');
  const t = now == null ? Date.now() : now;
  const wall = T.torontoWallClock(new Date(t).toISOString());
  const today = { day: wall.slice(0, 10), wall, ms: t };
  const copy = snap.copyForJobs();
  if (!copy) return { known: false, from: q.from, to: q.to, today: today.day, types: MEETING_TYPES.slice(), consultants: [], events: [], next: [] };
  const body = require('./leadsPortalData').lastAnswer();
  const onList = new Set(((body && body.leads) || []).map((r) => String(r.id)));
  let consultants = [];
  try { consultants = Object.values(require('../../config/consultantRouting').CONSULTANTS).map((c) => s(c.name)); } catch (_) { /* optional */ }
  return { ...calOf({ all: copy.leads, isTest: require('./leadsGlanceService').isTestLead, onList, from: q.from, to: q.to, today, consultants }), at: copy.at };
}

module.exports = { calAnswer, calOf, eventsOf, stateOf, slotOf, queryOk, MEETING_TYPES, MAX_DAYS, NEXT_N };
