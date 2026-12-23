'use strict';

/**
 * "Booked on" (the Consultations list, 2026-12-23): WHEN a consultation was booked. PURE — it reads the lead in
 * hand and nothing else: no Monday call, no Square call, nothing written.
 *
 * Going forward the app saves the exact moment as consultOption.bookedAt (bookingService._confirmSlot and
 * consultantPortalService.writeRecordedBooking — no new Monday column). Older rows fall back, in this order:
 *   1. consultOption.bookedAt          — 'app'    (saved by the app when the booking was made)
 *   2. consultOption.directConsult.at  — 'direct' (when staff added the direct consultation)
 *   3. Booking Status last changed     — 'status' (Monday's changed_at on the status value, read with the board;
 *                                                  ONLY while the status is Booked — any later change moves it)
 *   4. the online hold worked back     — 'hold'   (slotHeldUntil minus the hold length; only for a booking made
 *                                                  through the booking link)
 *   otherwise nothing ("Not known").
 */

const HOLD_HOURS = [15 / 60, 24, 72, 24 * 7];

/**
 * How long the booking page holds a time, by how far away the slot's day is from `nowMs`. The ONE rule:
 * bookingService.getExpirationHours asks this. slotMs = the slot day's midnight, server time (as the hold step reads it).
 */
function holdHoursFor(slotMs, nowMs) {
  const daysOut = (slotMs - nowMs) / (1000 * 60 * 60 * 24);
  if (daysOut < 1)  return 15 / 60; // 15 min
  if (daysOut < 7)  return 24;      // 24 hours
  if (daysOut < 30) return 72;      // 72 hours
  return 24 * 7;                    // 7 days
}

function s(v) { return String(v == null ? '' : v).trim(); }

/** An ISO time, or '' when the value is not a real time. */
function iso(v) {
  const t = s(v);
  if (!t) return '';
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function optionOf(lead) {
  try {
    const o = JSON.parse(s(lead && lead.consultOption));
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : null;
  } catch (_) { return null; }
}

/**
 * When the client picked the time online: slotHeldUntil minus the hold length. Each of the four lengths is tried;
 * the one the hold rule would have given at that moment is the answer (the shortest when more than one fits, near a
 * boundary). '' when none fits or a value is missing.
 */
function holdStartedAt(slotHeldUntil, bookedSlot) {
  const until = Date.parse(s(slotHeldUntil));
  const day = s(bookedSlot).slice(0, 10);
  if (!Number.isFinite(until) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const slotMs = new Date(`${day}T00:00:00`).getTime();   // the hold step's own reading of the day
  if (!Number.isFinite(slotMs)) return '';
  for (const h of HOLD_HOURS) {
    const at = until - h * 3600 * 1000;
    if (holdHoursFor(slotMs, at) === h) return new Date(at).toISOString();
  }
  return '';
}

/** { at: ISO time, from: 'app' | 'direct' | 'status' | 'hold' } — or { at: '', from: '' } when not known. */
function bookedAtOf(lead) {
  const none = { at: '', from: '' };
  if (!lead) return none;
  const o = optionOf(lead);
  const app = iso(o && o.bookedAt);
  if (app) return { at: app, from: 'app' };
  const dc = o && o.directConsult && typeof o.directConsult === 'object' && !Array.isArray(o.directConsult) ? o.directConsult : null;
  const direct = iso(dc && dc.at);
  if (direct) return { at: direct, from: 'direct' };
  if (s(lead.bookingStatus) === 'Booked') {
    const st = iso(lead.bookingStatusChangedAt);
    if (st) return { at: st, from: 'status' };
  }
  // The booking link only: a time staff typed (Record payment / a direct consultation) is not the online pick.
  if (!(o && (o.bookedByStaff || o.directConsult))) {
    const hold = holdStartedAt(lead.slotHeldUntil, lead.bookedSlot);
    if (hold) return { at: hold, from: 'hold' };
  }
  return none;
}

module.exports = { bookedAtOf, holdStartedAt, holdHoursFor, HOLD_HOURS };
