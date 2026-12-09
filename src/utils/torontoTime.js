'use strict';

/**
 * "12 Sep 2026, 2:03 pm" in Toronto — the wording of the Monday notes (the
 * sponsor onboarding notes, the payment-undo record and its alarm notes), so
 * one event is dated the same way wherever it is written up. The pages print
 * their own timestamps (adminShared's payWhen, en-CA with the zone shown, on
 * every payment panel and the sponsor card); a change here does not reach them.
 *
 * @param {number} ms  epoch milliseconds
 * @returns {string}   '' when the value is not a time
 */
function torontoTime(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(d)) parts[p.type] = p.value;
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod || '').toLowerCase()}`;
}

// An instant written WITH its zone: Monday's created_at ('2026-10-01T01:30:00Z'), a
// new Date().toISOString() stamp ('…T01:30:00.123Z'), an offset ('…T21:30:00-04:00').
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
// Built ONCE: the KPI converts every lead's arrival on every request (a formatter per call cost ~80x).
const TORONTO_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * 'YYYY-MM-DD HH:MM' in Toronto (the booked-slot shape) for an instant that
 * carries its zone (2026-10-12): a lead that arrives at 9:30 pm Toronto is
 * 01:30 the NEXT day in UTC, and pages that cut the UTC string showed it on
 * the wrong day, hours late. Anything else comes back exactly as it was — a
 * date-only '2026-09-30' is already a Toronto day (new Date() would make it
 * the evening before) and a slot '2026-09-30 22:00' is already Toronto time.
 *
 * @param {*} v
 * @returns {string}
 */
function torontoWallClock(v) {
  const s = String(v == null ? '' : v).trim();
  if (!ZONED_ISO.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const p = {};
  for (const x of TORONTO_PARTS.formatToParts(d)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/** The Toronto calendar day of the same value: 'YYYY-MM-DD' (a date-only value unchanged, '' stays ''). */
function torontoDay(v) { return torontoWallClock(v).slice(0, 10); }

// Built ONCE, like TORONTO_PARTS: case numbers ask for the year on every allocation.
const TORONTO_YEAR = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric' });

/**
 * The year in Toronto at an instant (2026-11-25). Case numbers carry the year
 * ("2026-VV-012"), and new Date().getFullYear() is the SERVER's year — UTC on
 * Render, so a case made on 31 Dec after 7 pm Toronto (00:00 UTC on 1 Jan)
 * got next year's number. Toronto's own year is the office's year.
 *
 * @param {Date|number|string} [at]  a Date, epoch milliseconds, an ISO instant or a date-only 'YYYY-MM-DD'
 *                                   (a Toronto day: its own year); now when left out
 * @returns {number}                 NaN when the value is not a time
 */
function torontoYear(at) {
  // A date-only '2026-01-01' is a Toronto day already: its year is its own (new Date()
  // reads it as UTC midnight, the evening of 31 Dec in Toronto — review 2026-11-25).
  if (typeof at === 'string') {
    const day = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(at);
    if (day) return Number.isNaN(Date.parse(`${day[1]}-${day[2]}-${day[3]}T12:00:00Z`)) ? NaN : Number(day[1]);
  }
  const d = at == null ? new Date()
    : new Date(at instanceof Date ? at.getTime() : (typeof at === 'number' ? at : String(at)));
  if (Number.isNaN(d.getTime())) return NaN;
  return Number(TORONTO_YEAR.format(d));
}

/**
 * The day to write as "today" on the four date stamps of the consultation
 * record: Retainer Sent, Retainer Signed, Retainer Paid and Consultation
 * Agreement Signed (2026-12-05). They were always the UTC day, so an agreement
 * sent, signed or paid after 7 pm (8 pm in summer) Toronto was dated the NEXT
 * day — the wrong day on the record, and the wrong week or month in a report.
 *
 * Behind the switch DATE_STAMPS_TORONTO (config/features), read on every call:
 *   off (the default, and any unknown value) — the UTC day, exactly as before;
 *   on — the Toronto day.
 * It only decides what is written from now on: a date already on a record is
 * never rewritten, and a date a person typed is not touched.
 *
 * The same switch also decides these "today"s (owner's follow-up answers, 2026-12-05):
 *   - the date PRINTED on the retainer agreement (retainerService2 "Date:" and the
 *     template plan's agreement date in retainerPlanBuilder) — a typed date is kept;
 *   - the case's Payment Confirmation Date and Stage Start Date written when a case
 *     turns Paid (retainerService.onRetainerPaid). The document reminders, the
 *     deadline columns and the needs-attention grace are counted from those days;
 *   - the four days in the retainer countersign record (sent / signed, consultant
 *     and sponsor — retainerCountersignService);
 *   - EVERY other "today" written to a case's Stage Start Date, so a case gets the
 *     same day rule however it starts or moves on (owner's decision, 2026-12-05):
 *     a held case started later (onboardingResumeService), a case moved to Document
 *     Collection Started by hand (the stage webhook in routes/mondayWebhook), a case
 *     started when its Case Type arrives late (caseRefService.resumeOnboardingIfStuck)
 *     and the three stage changes in stageGateService (to Internal Review, to
 *     Submission Preparation, and the reset when staff set either stage by hand).
 * NOT on the switch: full instants (a time with its zone), day counting and deadline
 * arithmetic, and the consultation agreement's own printed date.
 *
 * @param {Date|number|string} [now]  the instant (a Date, epoch milliseconds or an ISO instant), or a date-only
 *                                    'YYYY-MM-DD' (a day already: kept as it is); now when left out
 * @returns {string}                  'YYYY-MM-DD'; '' when the value is not a time
 */
function stampDay(now) {
  // A date-only '2026-12-06' is a day already — its own day, switch on or off, the way
  // torontoDay and torontoYear keep it. Read as an instant it is UTC midnight, which is the
  // evening BEFORE in Toronto (review 2026-12-05; no caller hands one in today).
  if (typeof now === 'string') {
    const day = /^\s*(\d{4}-\d{2}-\d{2})\s*$/.exec(now);
    if (day) return Number.isNaN(Date.parse(`${day[1]}T12:00:00Z`)) ? '' : day[1];
  }
  const d = now == null ? new Date() : new Date(now);
  if (Number.isNaN(d.getTime())) return '';
  const iso = d.toISOString();
  // Asked for here, not at the top: config/features fixes two older switches the moment
  // it first loads, and nearly everything loads this file — so loading it must not move
  // that moment for a script or a test that sets those switches first.
  return require('../../config/features').dateStampsTorontoOn() ? torontoDay(iso) : iso.split('T')[0];
}

/**
 * A Toronto calendar day in words: '2026-12-15' → "Dec 15, 2026" (withYear) or "Dec 15" (2026-12-09, the 3rd
 * booking reminder's start day). The day is already a Toronto day: it is read at noon UTC and written in UTC, so it is
 * never moved to the day before (new Date('2026-12-15') shown in Toronto is Dec 14). '' when it is not a day.
 *
 * @param {string} day       'YYYY-MM-DD'
 * @param {boolean} [withYear]
 * @returns {string}
 */
function dayWords(day, withYear) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day == null ? '' : day).trim());
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3])) return '';
  return d.toLocaleDateString('en-US', withYear ? { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' } : { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

module.exports = { torontoTime, torontoWallClock, torontoDay, torontoYear, stampDay, dayWords };
