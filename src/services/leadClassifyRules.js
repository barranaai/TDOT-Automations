'use strict';

/**
 * Classify rules for the new Leads page (decisions 31-35; step 0c). PURE: no switch, no Monday, no clock of its own.
 * Nothing calls this yet — the classify write is step 4.
 *
 *   TARGETS            the seven category ids, in the page's tab order (decision 9)
 *   FORM[target]       what a classify writes (decision 33): urgency, readiness, next step, due rule, outcome
 *   defaultDue(target, today)  'today' or the next WORKING day, Monday to Friday (owner 12-19: next working day;
 *                      public holidays are not known, a holiday Monday still counts)
 *   validateReason(text)  5 to 200 characters after white space is collapsed (owner 12-19), at most 250 once JSON-escaped
 */

const TARGETS = Object.freeze(['none', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'getting-info']);

const FORM = Object.freeze({
  'urgent-ready':   Object.freeze({ u: 'urgent',   r: 'ready',  n: 'consultation', due: 'today' }),
  'urgent-unclear': Object.freeze({ u: 'urgent',   r: '',       n: 'assess',       due: 'next' }),
  'standard-ready': Object.freeze({ u: 'standard', r: 'ready',  n: 'consultation', due: 'next' }),
  future:           Object.freeze({ u: 'standard', r: 'future', n: 'nurture',      due: 'next' }),
  'getting-info':   Object.freeze({ u: 'standard', r: 'info',   n: 'getinfo',      due: 'next' }),
  'no-fit':         Object.freeze({ outcome: 'Newsletter', n: '', due: '' }),
  none:             Object.freeze({ u: '', r: '', n: '', due: '', unclassify: true }),
});

const REASON_MIN = 5, REASON_MAX = 200, REASON_JSON_MAX = 250;

const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(String(d) + 'T12:00:00Z'));

function addDays(day, n) {
  const t = new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000);
  return t.toISOString().slice(0, 10);
}

/** The next working day after `day` (Mon-Fri). */
function nextWorkingDay(day) {
  let d = addDays(day, 1);
  for (;;) {
    const dow = new Date(Date.parse(d + 'T12:00:00Z')).getUTCDay();
    if (dow !== 0 && dow !== 6) return d;
    d = addDays(d, 1);
  }
}

/** The due day a classify writes, for a Toronto `today` (YYYY-MM-DD). '' when the target has none. */
function defaultDue(target, today) {
  const f = FORM[target];
  if (!f || !f.due) return '';
  if (!isDay(today)) throw new Error('defaultDue: today must be a YYYY-MM-DD day');
  return f.due === 'today' ? today : nextWorkingDay(today);
}

/** { ok, text } or { ok:false, code:'too-short'|'too-long' }. */
function validateReason(raw) {
  const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (text.length < REASON_MIN) return { ok: false, code: 'too-short' };
  if (text.length > REASON_MAX || JSON.stringify(text).length - 2 > REASON_JSON_MAX) return { ok: false, code: 'too-long' };
  return { ok: true, text };
}

module.exports = { TARGETS, FORM, defaultDue, nextWorkingDay, validateReason, REASON_MIN, REASON_MAX, REASON_JSON_MAX };
