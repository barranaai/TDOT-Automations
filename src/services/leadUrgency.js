'use strict';

/**
 * When is a lead URGENT? (Leads "at a glance", Faran's decision 2, 2026-12-08.)
 *
 * ONE rule for the red URGENT pill on the Leads list, the "Urgent only" filter,
 * the urgent-first order and the "Urgent — no invite yet" box, and for the URGENT
 * chip and red banner on the lead page. Every one of them asks this file.
 *
 * Behind the switch LEADS_GLANCE (config/features), read by the caller:
 *   off (the default) — today's rule, exactly: a removal order, a CBSA / IRCC
 *       letter, or ANY deadline date (months away, long passed, or a date copied
 *       from another service at intake).
 *   on — a removal order (Yes), a CBSA / IRCC letter (Yes), or a deadline date
 *       from 14 days ago up to 30 days from today, both ends counted, in Toronto
 *       days. A blank date, or one that is not a real day, never makes a lead
 *       urgent.
 *
 * PURE: no clock, no switch, no Monday. The caller passes `now` and `tight`.
 */

const { torontoWallClock } = require('../utils/torontoTime');

/** A deadline this many days ahead (today + 30) still counts — one more day does not. */
const URGENT_DEADLINE_AHEAD_DAYS = 30;
/** A deadline this many days gone (today − 14) still counts — one more day does not. */
const URGENT_DEADLINE_PAST_DAYS = 14;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 'YYYY-MM-DD' when the value names a real calendar day (in Toronto for an instant with its zone); '' otherwise. */
function dayOf(v) {
  if (v == null || typeof v === 'object') return '';
  const d = torontoWallClock(String(v).trim()).slice(0, 10);
  const m = DAY_RE.exec(d);
  if (!m) return '';
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.getUTCFullYear() === Number(m[1]) && t.getUTCMonth() === Number(m[2]) - 1 && t.getUTCDate() === Number(m[3]) ? d : '';
}

/** A calendar day moved by n days ('2026-03-01' − 1 = '2026-02-28'). Calendar arithmetic, so DST never moves it. */
function addDays(day, n) {
  const m = DAY_RE.exec(day);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

/** Today's Toronto day at the instant `now` (epoch ms, Date or ISO instant); '' when it is not a time. */
function torontoToday(now) {
  const d = new Date(now instanceof Date ? now.getTime() : now);
  if (Number.isNaN(d.getTime())) return '';
  return dayOf(d.toISOString());
}

/**
 * Is this deadline date close enough to make a lead urgent (the tight rule)?
 * From today − 14 up to today + 30, both ends counted, Toronto days.
 * @param {*} deadline  the deadline date ('YYYY-MM-DD' as Monday keeps it)
 * @param {number|Date|string} now
 * @returns {boolean}   false for a blank or unreadable date
 */
function deadlineIsNear(deadline, now) {
  const d = dayOf(deadline), today = torontoToday(now);
  if (!d || !today) return false;
  return d >= addDays(today, -URGENT_DEADLINE_PAST_DAYS) && d <= addDays(today, URGENT_DEADLINE_AHEAD_DAYS);
}

/**
 * Why this lead is urgent: any of 'removal', 'letter', 'deadline', in that order. Empty = not urgent.
 * @param {{removalOrder?, enforcementLetter?, deadlineDate?}} l  the lead's columns
 * @param {number|Date|string} now
 * @param {{tight?: boolean}} [opts]  tight = the LEADS_GLANCE rule; otherwise today's rule
 * @returns {string[]}
 */
function urgentReasons(l, now, opts) {
  l = l || {};
  const tight = !!(opts && opts.tight);
  const out = [];
  if (l.removalOrder === 'Yes') out.push('removal');
  if (l.enforcementLetter === 'Yes') out.push('letter');
  // Today's rule: any date at all (a non-text value, which the board never holds, is read as itself instead of throwing).
  const any = (d) => (typeof d === 'string' ? Boolean(d.trim()) : Boolean(d));
  if (tight ? deadlineIsNear(l.deadlineDate, now) : any(l.deadlineDate)) out.push('deadline');
  return out;
}

/**
 * THE rule: is this lead urgent? With tight off it is today's rule exactly
 *   removalOrder === 'Yes' || enforcementLetter === 'Yes' || Boolean((deadlineDate || '').trim())
 * @param {{removalOrder?, enforcementLetter?, deadlineDate?}} l
 * @param {number|Date|string} now
 * @param {{tight?: boolean}} [opts]
 * @returns {boolean}
 */
function isUrgentLead(l, now, opts) {
  l = l || {};
  if (!(opts && opts.tight)) return l.removalOrder === 'Yes' || l.enforcementLetter === 'Yes' || Boolean((l.deadlineDate || '').trim());
  return urgentReasons(l, now, { tight: true }).length > 0;   // the lead page's chips and banner ask urgentReasons: one rule
}

module.exports = { isUrgentLead, urgentReasons, deadlineIsNear, URGENT_DEADLINE_AHEAD_DAYS, URGENT_DEADLINE_PAST_DAYS };
