'use strict';

/**
 * Classify rules for the new Leads page (decisions 31-35; step 0c). PURE: no switch, no Monday, no clock of its own.
 * The single classify write (step 2 of the build) is services/leadClassifyService.js; it calls decide().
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

const s = (v) => String(v == null ? '' : v).trim();

/**
 * The new Lead plan after a classify (decision 33/34). Its own merge (leadPlanRules.mergeChange would write an empty
 * readiness part). Works on a copy; prev is not changed.
 *   plan targets: urgency/readiness get a new stamp only when the value changes; readiness REMOVED for urgent-unclear;
 *                 next step ALWAYS replaced with the category's own and its due day; f added when missing
 *   no-fit:       next step removed (the Outcome is written beside the cell); u, r kept; f added when missing
 *   none:         u, r and n removed; f and h kept; f is NOT added
 *   every target: q = { cat, why, by, at } replaces any earlier q (latest only, decision 32); rev + 1
 */
function mergeClassify(prev, target, due, why, by, at) {
  const rules = require('./leadPlanRules');
  const F = FORM[target];
  if (!F) throw new Error('mergeClassify: unknown target');
  const out = JSON.parse(rules.serialize(prev || {}));
  const stamp = { by: s(by), at: s(at) };
  const cur = (k) => (out[k] && out[k].val) || '';
  if (target === 'none') {
    delete out.u; delete out.r; delete out.n;
  } else if (target === 'no-fit') {
    delete out.n;
  } else {
    if (cur('u') !== F.u) out.u = { val: F.u, ...stamp };
    if (F.r) { if (cur('r') !== F.r) out.r = { val: F.r, ...stamp }; } else delete out.r;
    out.n = { val: F.n, due, ...stamp };
  }
  if (target !== 'none' && !out.f) out.f = { ...stamp };
  out.q = { cat: target, why: s(why), ...stamp };
  out.rev = (Number.isInteger(out.rev) ? out.rev : 0) + 1;
  return out;
}

/** The category a lead is under now, as the Leads list works it out (listOn true). */
function homeNow(lead, plan, today, closeOn) {
  const rules = require('./leadPlanRules');
  return rules.homeOf(lead, rules.duty(lead, plan, today, closeOn, true), true);
}

/**
 * Every rule of one single classify, in order (pure). Returns { ok:false, code, ... } or { ok:true, plan, fields,
 * clearKeys, before, home }.
 *   closed (a closure on record — in force, or left while closing is off) · not-open · held (an open safety review;
 *   every target, owner 12-19) · outcome (under a category by its Outcome Newsletter / Webinar mark; a no-fit on a
 *   Newsletter lead is 'already') · already (same category; owner 12-19) · stale (seen != rev) · too-long
 * lead = the lead as read now; plan = its parsed cell; by = the name written; byOnRoster = may become the owner.
 */
function decide({ lead, plan, target, reason, seen, by, byOnRoster, at, today, closeOn, followUpClear }) {
  const rules = require('./leadPlanRules');
  const l = lead || {};
  if (!FORM[target]) return { ok: false, code: 'bad' };
  const v = validateReason(reason);
  if (!v.ok) return { ok: false, code: v.code };
  if (rules.closedInForce(l, plan, closeOn) || (plan.c && plan.n && plan.n.val === 'close')) return { ok: false, code: 'closed' };
  if (!rules.isOpen(l, plan, closeOn)) return { ok: false, code: 'not-open' };
  if (rules.reviewOpen(l, plan)) return { ok: false, code: 'held', heldWhy: rules.riskSignals(l).codes.slice() };
  const sheet = rules.outcomeSheet(l);
  if (sheet) {
    if (target === 'no-fit' && sheet === 'no-fit') return { ok: false, code: 'already', home: 'no-fit' };
    return { ok: false, code: 'outcome', home: sheet };
  }
  const home = homeNow(l, plan, today, closeOn);
  if (target === 'none' ? !(plan.u || plan.r || plan.n) : home === target) return { ok: false, code: 'already', home };
  if (!Number.isInteger(seen) || seen !== plan.rev) return { ok: false, code: 'stale' };
  const due = defaultDue(target, today);
  const merged = mergeClassify(plan, target, due, v.text, by, at);
  const text = rules.serialize(merged);
  if (text.length > rules.MAX_CELL_CHARS || !rules.parse(text).ok) return { ok: false, code: 'too-long' };
  const fields = { leadPlan: text };
  const clearKeys = [];
  const ownerBefore = s(l.leadOwner);
  if (!ownerBefore && target !== 'none' && byOnRoster) fields.leadOwner = s(by);
  if (target === 'no-fit') {
    fields.outcome = 'Newsletter';
    if (followUpClear) clearKeys.push('followUpDate');
  }
  const before = { home, next: (plan.n && plan.n.val) || '', due: (plan.n && plan.n.due) || '', owner: ownerBefore };
  return { ok: true, plan: merged, fields, clearKeys, before, reason: v.text, due };
}

module.exports = { TARGETS, FORM, defaultDue, nextWorkingDay, validateReason, mergeClassify, homeNow, decide, REASON_MIN, REASON_MAX, REASON_JSON_MAX };
