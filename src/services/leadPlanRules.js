'use strict';

/**
 * The Lead plan rules (Round 2, 2026-12-08) — ONE place for the Leads list, the
 * lead page, the save actions and the reminder stop.
 *
 * The plan of a lead lives in one long-text column on the Lead Board ("Lead plan",
 * key leadPlan), as JSON:
 *   {"v":1,"rev":7,
 *    "f":{"by","at"}                          first classified — written once, never changed
 *    "u":{"val":"urgent|standard|review","by","at"}
 *    "r":{"val":"ready|future|info","by","at"}
 *    "n":{"val":"consultation|direct|nurture|assess|getinfo|close","due":"YYYY-MM-DD","by","at"}
 *    "h":{"sig","to":"urgent|standard","by","at"}   a person cleared the forced review
 *    "c":{"reason":"not-viable|resolved|other","text","by","at"}   closed (B-close)
 *    "ro":{"by","at"}}                        last reopen (B-close)
 * `rev` goes up by 1 on every write — the one staleness token. The person who does
 * the next step is NOT in the cell: it is the lead's Lead Owner column.
 *
 * PURE: no Monday, no clock, no switch. The caller passes today's Toronto day, the
 * LEAD_CLOSE answer (closeOn) and, for the lane, whether the Leads list by category
 * is on (listOn = leadPlanGate.partB()). The only requires are pure helpers.
 */

const { torontoDay } = require('../utils/torontoTime');
const { isNotWanted, canonicalOutcome, OUTCOME_NEWSLETTER, OUTCOME_WEBINAR, OUTCOME_FOLLOW_UP } = require('../../config/outcomes');
const { isDirectConsult } = require('../utils/directConsult');
const { classifyLead } = require('../utils/classifyLead');
// The SAME rules Reporting uses (owner answer NQ1 = A, 2026-12-08): shared, never copied.
const kpi = require('./kpiService');

// ── The chart wording ────────────────────────────────────────────────────────
const URGENCY = { urgent: 'Urgent', standard: 'Standard', review: 'Human review required' };
const READINESS = { ready: 'Ready now', future: 'Future opportunity', info: 'Information needed' };
const NEXT = {
  consultation: 'Consultation', direct: 'Direct retainer', nurture: 'Nurture', assess: 'Further assessment',
  close: 'Close', getinfo: 'Get the missing information',
};
/** The closing reasons, in the order the Close window shows them. "Resolved without a consultation" (Gauri's doc,
 *  2026-12-14: the lead was resolved by Melanie, no consultation needed) is the one stored as 'resolved'. Reading,
 *  checking and saving use this whole list; the PAGES get it only while closing is on (reasonWords). */
const REASONS = {
  'not-viable': 'Not eligible or not viable at this time',
  resolved: 'Resolved without a consultation',
  other: 'Other',
};
/** The reasons the pages carried before 'resolved' (closing off): kept exactly, so a page built with closing off is
 *  the same to the byte as before. */
const REASONS_CLOSE_OFF = { 'not-viable': REASONS['not-viable'], other: REASONS.other };
/** The reasons a page carries: all of them while closing is on (LEAD_CLOSE), the two of before while it is off. */
function reasonWords(closeOn) { return closeOn ? REASONS : REASONS_CLOSE_OFF; }
/** The 5 next steps of the chart (image5); "Get the missing information" only for Standard + Information needed. */
const NEXT_STEPS = ['consultation', 'direct', 'nurture', 'assess', 'close'];
const NEXT_GETINFO = ['getinfo', 'close'];
/** Lane words, in the fixed order of the Lane filter. */
const LANES = {
  red: 'Urgent + ready', orange: 'Urgent + unclear', green: 'Standard + ready', blue: 'Future potential',
  info: 'Getting information', grey: 'Closed', '': 'Not classified',
};
const LANE_ORDER = ['red', 'orange', 'green', 'info', 'blue', '', 'grey'];
/** The Lead plan filter word for a cell that could not be read (Part B). Its own constant, NOT a LANES key: LANES goes
 *  to the live lead page as it is. */
const LANE_UNREAD = 'Could not read';

/** The serialized cell is at most this long; a save over it is refused, never cut short. */
const MAX_CELL_CHARS = 1500;
/** The close note ("Other") is 3 to 200 characters, trimmed. */
const CLOSE_TEXT_MIN = 3;
const CLOSE_TEXT_MAX = 200;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const s = (v) => String(v == null ? '' : v).trim();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 'YYYY-MM-DD' when the value is a real calendar day; '' otherwise. */
function realDay(v) {
  const d = s(v);
  const m = DAY_RE.exec(d);
  if (!m) return '';
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.getUTCFullYear() === Number(m[1]) && t.getUTCMonth() === Number(m[2]) - 1 && t.getUTCDate() === Number(m[3]) ? d : '';
}

/** Whole days from day a to day b (b − a), calendar days, so a clock change never moves it. */
function daysBetween(a, b) {
  const p = (d) => { const m = DAY_RE.exec(d); return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])); };
  return Math.round((p(b) - p(a)) / 86400000);
}

/** Today's Toronto day at an instant (epoch ms, Date or ISO instant) — for callers; '' when it is not a time. */
function torontoToday(now) {
  const d = new Date(now instanceof Date ? now.getTime() : now);
  if (Number.isNaN(d.getTime())) return '';
  return torontoDay(d.toISOString());
}

// ── The cell ─────────────────────────────────────────────────────────────────
// Fixed key order, so the same plan always writes the same text.
const PART_KEYS = {
  f: ['by', 'at'],
  u: ['val', 'by', 'at'],
  r: ['val', 'by', 'at'],
  n: ['val', 'due', 'by', 'at'],
  h: ['sig', 'to', 'by', 'at'],
  c: ['reason', 'text', 'by', 'at'],
  ro: ['by', 'at'],
  // The category picked on the new Leads page, with its required reason (step 0d, read only; nothing writes it until
  // the classify step). Written last.
  q: ['cat', 'why', 'by', 'at'],
};
const PART_ORDER = ['f', 'u', 'r', 'n', 'h', 'c', 'ro', 'q'];
// The values a part may hold. Anything else means the cell is not one we wrote: "could not read".
const PART_VALUES = {
  u: { val: Object.keys(URGENCY) },
  r: { val: Object.keys(READINESS) },
  n: { val: Object.keys(NEXT) },
  h: { to: ['urgent', 'standard'] },
  c: { reason: Object.keys(REASONS) },
  q: { cat: ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'getting-info', 'no-fit', 'none'] },
};

/**
 * Read the cell.
 *   empty                                   → { ok:true, plan:{v:1,rev:0} }   "not classified"
 *   bad JSON, unknown v, a part we did not
 *   write, or longer than MAX_CELL_CHARS   → { ok:false, why }               "could not read"
 * NEVER treat "could not read" as "not classified": saves are refused and nothing is repaired by itself
 * (a column can be wiped — the PS-080 lesson).
 * @param {*} text  the cell text
 * @returns {{ok:true, plan:object}|{ok:false, why:string}}
 */
function parse(text) {
  const t = s(text);
  if (!t) return { ok: true, plan: { v: 1, rev: 0 } };
  if (t.length > MAX_CELL_CHARS) return { ok: false, why: 'too long' };
  let o;
  try { o = JSON.parse(t); } catch (_) { return { ok: false, why: 'not JSON' }; }
  if (!isObj(o)) return { ok: false, why: 'not a plan' };
  if (o.v !== 1) return { ok: false, why: 'unknown version' };
  if (!Number.isInteger(o.rev) || o.rev < 0) return { ok: false, why: 'no revision number' };
  // A key this build does not know (a later build's part or field): "could not read", so the box goes read-only
  // and the next save cannot rewrite the cell without it.
  for (const k of Object.keys(o)) if (k !== 'v' && k !== 'rev' && !PART_KEYS[k]) return { ok: false, why: `unknown part ${k}` };
  const plan = { v: 1, rev: o.rev };
  for (const k of PART_ORDER) {
    if (o[k] == null) continue;
    if (!isObj(o[k])) return { ok: false, why: `part ${k} is not readable` };
    for (const f of Object.keys(o[k])) if (!PART_KEYS[k].includes(f)) return { ok: false, why: `unknown field ${k}.${f}` };
    const part = {};
    for (const f of PART_KEYS[k]) {
      if (o[k][f] == null || o[k][f] === '') continue;
      if (typeof o[k][f] !== 'string') return { ok: false, why: `part ${k}.${f} is not readable` };
      part[f] = o[k][f];
    }
    const allowed = PART_VALUES[k] || {};
    for (const f of Object.keys(allowed)) {
      if (part[f] != null && !allowed[f].includes(part[f])) return { ok: false, why: `part ${k}.${f} has an unknown value` };
    }
    if (part.due != null && !realDay(part.due)) return { ok: false, why: 'the due date is not a day' };
    if (Object.keys(part).length) plan[k] = part;
  }
  return { ok: true, plan };
}

/**
 * Write the cell: fixed key order, empty parts and empty fields left out. `f` is written as it is.
 * The caller checks the length against MAX_CELL_CHARS (a save over it is refused with 400).
 * @param {object} plan
 * @returns {string}
 */
function serialize(plan) {
  const p = plan || {};
  const out = { v: 1, rev: Number.isInteger(p.rev) && p.rev >= 0 ? p.rev : 0 };
  for (const k of PART_ORDER) {
    if (!isObj(p[k])) continue;
    const part = {};
    for (const f of PART_KEYS[k]) if (p[k][f] != null && p[k][f] !== '') part[f] = String(p[k][f]);
    if (Object.keys(part).length) out[k] = part;
  }
  return JSON.stringify(out);
}

// ── Risk and review ──────────────────────────────────────────────────────────

/**
 * The risk signals that force a person's review (FQ2 = A): a removal order, a CBSA / IRCC letter, ANY deadline
 * date in the lead's Deadline Date column (past dates too), Priority Critical.
 *
 * The review rule is FQ2, wider than the URGENT pill on purpose — do not merge them. This must NOT call
 * leadUrgency.urgentReasons / isUrgentLead: the pill keeps its tight 30-day rule (Faran 12-08), the review
 * names each signal and its date in words, so a review with no pill is explained on screen.
 * It reads the column only — not the intake-archive fallback the lead page's flags use — so the lead page and
 * the Leads list agree.
 *
 * @param {object} lead   removalOrder, enforcementLetter, deadlineDate, priority
 * @param {string} [today] today's Toronto day 'YYYY-MM-DD' — for "(passed)" / "(in N days)"; left out, no distance
 * @returns {{codes:string[], why:string[]}}  codes sorted; why[] in the order removal, letter, deadline, priority
 */
function riskSignals(lead, today) {
  const l = lead || {};
  const codes = [], why = [];
  if (s(l.removalOrder) === 'Yes') { codes.push('ro'); why.push('Removal / enforcement order'); }
  if (s(l.enforcementLetter) === 'Yes') { codes.push('el'); why.push('CBSA / IRCC letter received'); }
  const raw = s(l.deadlineDate);
  if (raw) {
    // A Monday date cell is 'YYYY-MM-DD' (or 'YYYY-MM-DD HH:MM'); an instant with its zone is read in Toronto.
    const day = realDay(torontoDay(raw).slice(0, 10));
    if (day) {
      codes.push(`dl:${day}`);
      const t = realDay(today);
      if (!t) why.push(`Deadline date ${day}`);
      else {
        const n = daysBetween(t, day);
        why.push(`Deadline date ${day} (${n < 0 ? 'passed' : n === 0 ? 'today' : n === 1 ? 'in 1 day' : `in ${n} days`})`);
      }
    } else {
      // A date that is not a day (the board never holds one): still a deadline — a person looks.
      codes.push('dl:unknown');
      why.push('Deadline date (the date could not be read)');
    }
  }
  if (s(l.priority) === 'Critical') { codes.push('crit'); why.push('Priority Critical'); }
  codes.sort();
  return { codes, why };
}

/** The risk fingerprint: the sorted codes joined with '|'; '' when there are none. */
function riskSig(lead) { return riskSignals(lead).codes.join('|'); }

/** A review is open while there is a signal and nobody has cleared THIS fingerprint. A new or changed signal reopens it. */
function reviewOpen(lead, plan) {
  const sig = riskSig(lead);
  const h = (plan && plan.h) || null;
  return sig !== '' && (!h || h.sig !== sig);
}

/** 'review' (forced, or chosen by hand) | 'urgent' | 'standard' | null. A forced review is never stored. */
function effectiveUrgency(lead, plan) {
  const u = plan && plan.u && plan.u.val;
  if (reviewOpen(lead, plan) || u === 'review') return 'review';
  return u || null;
}

// ── Pre-fill (shown with a grey "suggested" tag; nothing is saved until Save) ─

/**
 * The urgency to suggest (FQ3 = A): an open review → 'review'; Priority High → 'urgent'; Medium / Low →
 * 'standard'; blank, Existing Client (or anything else) → null.
 */
function prefillUrgency(lead, plan) {
  if (reviewOpen(lead, plan || {})) return 'review';
  const p = s(lead && lead.priority);
  if (p === 'High') return 'urgent';
  if (p === 'Medium' || p === 'Low') return 'standard';
  return null;
}

/** The next step to suggest — only where the chart's lane names one (image9: orange is "determine safe next step"). */
function prefillNext(urg, rdy) {
  if (urg === 'urgent' && rdy === 'ready') return 'consultation';
  if (urg === 'standard' && rdy === 'ready') return 'consultation';
  if (urg === 'standard' && rdy === 'future') return 'nurture';
  if (urg === 'standard' && rdy === 'info') return 'getinfo';
  return null;
}

/** The next steps a person may pick. Standard + Information needed: get the information, or close. Otherwise the chart's 5 (A-Q3). */
function allowedNext(urg, rdy) {
  return (urg === 'standard' && rdy === 'info') ? NEXT_GETINFO.slice() : NEXT_STEPS.slice();
}

// ── Lane ─────────────────────────────────────────────────────────────────────

/**
 * The chart lane (FQ6 = A): 'red' | 'orange' | 'green' | 'blue' | 'info' | 'grey' | '' (not classified).
 *
 * Saved as Urgent with NO readiness saved (owner answer A1 = B, Faran 2026-12-10: "It stays under 'Urgent + unclear'
 * until its plan is finished. A lead a person has just judged urgent should not fall into the biggest pile."):
 *   listOn true  → 'orange' (Urgent + unclear) — on the Leads list by category and on the lead's own page alike
 *   left out / false → '' (not classified), exactly as before the answer
 * Nothing else moves: Standard with no readiness, only readiness saved and nothing saved all stay ''.
 * WHAT IS BUILT, exactly: the lead stays orange until a READINESS is saved, whatever else of the plan is saved or not
 * (a next step or a date does not move it). Ready now then makes it red (Urgent + ready) even while a next step is still
 * missing; Information needed or Future opportunity keep it orange, as before. "Plan not finished" is duty().triage,
 * which this never touches.
 * @param {boolean} [listOn]  services/leadPlanGate.partB() (LEAD_QUALIFY=on), passed in by the caller — the rules never
 *                            read a switch. Off or panel the caller passes false, so every answer is the old one.
 */
function lane(lead, plan, closedNow, listOn) {
  if (closedNow) return 'grey';
  const urg = effectiveUrgency(lead, plan || {});
  const rdy = (plan && plan.r && plan.r.val) || '';
  if (urg === 'review') return 'orange';
  if (urg === 'urgent') return rdy === 'ready' ? 'red' : (rdy === 'info' || rdy === 'future' || (!rdy && listOn === true)) ? 'orange' : '';
  if (urg === 'standard') return rdy === 'ready' ? 'green' : rdy === 'future' ? 'blue' : rdy === 'info' ? 'info' : '';
  return '';
}

// ── Existing clients (FQ7 = A, NQ1 = A) ──────────────────────────────────────

/**
 * 'existing' — a client with an open case: Reporting's rule (kpiService.isExistingClient), Priority
 *              "Existing Client", or a linked Client Master item
 * 'previous' — the form says "Previous client with completed or inactive application": Reporting's rule
 *              (kpiService.isPreviousClient; owner answer NQ1 = A, 2026-12-08)
 * ''         — a new lead
 * Which of the two comes from the RELATIONSHIP answer first: the form asks "Which service or file type, if
 * known?" of previous clients too, and Reporting's existing rule is true for any file type — so a previous client
 * who filled that box in is still 'previous' (their case is closed: no case officer to send them to). Asked as
 * kpiService.isPreviousClient on the relationship alone — the shared rule, never a copy of it.
 * A previous client with a linked Client Master item stays 'previous': the link is their old file.
 * Whether the lead counts as a client at all is unchanged: Reporting's two rules, Priority, the Client Master link.
 */
function clientKind(lead) {
  const l = lead || {};
  if (s(l.priority) === 'Existing Client') return 'existing';
  if (kpi.isPreviousClient({ ...l, existingFileType: '' })) return 'previous';
  if (kpi.isExistingClient(l)) return 'existing';
  if (kpi.isPreviousClient(l)) return 'previous';
  if (s(l.clientMasterItemId)) return 'existing';
  return '';
}

/** Does this lead count as an existing client in the Lead plan? Previous clients too (NQ1 = A). */
function isExistingClient(lead) { return clientKind(lead) !== ''; }

// ── Basics, closed, open ─────────────────────────────────────────────────────

/**
 * The basics a lead is missing, in this order: Name, Phone, Email, Service, Source, Current status, Status expiry.
 * Shown only — it never blocks anything (Add lead still needs only a name). The lead page shows them lowercased
 * ("Missing: current status, status expiry" — the immigration-status pair, Faran X2 = A, 2026-12-08).
 * Phone / Email: the list copy keeps only hasPhone / hasEmail; a full lead has the values.
 */
function missingBasics(lead) {
  const l = lead || {};
  const has = (flag, value) => (typeof l[flag] === 'boolean' ? l[flag] : !!s(value));
  const out = [];
  if (!s(l.fullName || l.name)) out.push('Name');
  if (!has('hasPhone', l.phone)) out.push('Phone');
  if (!has('hasEmail', l.email)) out.push('Email');
  if (!s(l.confirmedCaseType || l.serviceRequired || l.caseTypeInterest)) out.push('Service');
  if (!s(l.sourceChannel)) out.push('Source');
  if (!s(l.currentStatus)) out.push('Current status');
  if (!s(l.statusExpiry)) out.push('Status expiry');
  return out;
}

/**
 * The closure on record: closing is switched on AND the plan has a closure AND its saved step is Close.
 * A close always writes both; a `c` without the Close step only comes from a save made after a rollback, and
 * must not close the lead again (Round 2 Part B, 2026-12-09).
 * `plan` is from a parse that was ok — a cell that could not be read (pass null) counts as NOT closed.
 * Readers use closedInForce, which also asks whether the lead is still open apart from the closure.
 * @param {object|null} plan
 * @param {boolean} closeOn  services/leadPlanGate.closeOn(), passed in by the caller
 */
function isClosed(plan, closeOn) { return !!closeOn && !!(plan && plan.c && plan.n && plan.n.val === 'close'); }

/** Is the lead still the Lead plan's to work on (FQ8 = A)? On the Leads list, not a direct consultation, not closed, not Not Wanted. */
function isOpen(lead, plan, closeOn) {
  const l = lead || {};
  return classifyLead(l) === 'lead' && !isDirectConsult(l) && !isClosed(plan, closeOn) && !isNotWanted(l.outcome);
}

/**
 * THE closed rule (used by every reader): the closure is IN FORCE — on record (isClosed) and the lead would still be
 * open without it. A lead closed and then booked, signed or marked Not Wanted has a closure on record but not in force:
 * it is not counted as closed anywhere (it sits on its stage tab, or has left the list).
 */
function closedInForce(lead, plan, closeOn) {
  if (!isClosed(plan, closeOn)) return false;
  const rest = { ...plan };
  delete rest.c;
  return isOpen(lead, rest, closeOn);
}

// ── Duty: what is owed on this lead today ────────────────────────────────────

/**
 * @param {object} lead
 * @param {object|null} plan  null = the cell could not be read
 * @param {string} today      today's Toronto day 'YYYY-MM-DD'
 * @param {boolean} closeOn
 * @param {boolean} [listOn]  services/leadPlanGate.partB(), passed in by the caller — only the lane reads it (see lane():
 *                            answer A1 = B). missing, today and triage never do: a lead saved as Urgent with no
 *                            readiness still has the 'readiness' gap, so it is still "Plan not finished".
 * @returns {{open, closed, unread, lane, review, urgency, readiness, next, due, overdue, missing:string[],
 *            basics:string[], existing, today, triage}}
 *   missing — the classification gaps: 'urgency', 'readiness', 'next step', 'person', 'due date'
 *   today   — open and (a review, getting information whatever the date, or due today / earlier)
 *   triage  — open and any gap (every open lead, from day one: A-Q6)
 */
function duty(lead, plan, today, closeOn, listOn) {
  const l = lead || {};
  const unread = plan == null;
  const p = plan || { v: 1, rev: 0 };
  const open = isOpen(l, unread ? null : p, closeOn);
  const closed = closedInForce(l, unread ? null : p, closeOn);
  const review = reviewOpen(l, p);
  const urgency = effectiveUrgency(l, p);
  const readiness = (p.r && p.r.val) || null;
  const next = (p.n && p.n.val) || null;
  const due = (p.n && p.n.due) || '';
  const t = realDay(today);
  // A saved Close step counts as no step unless the lead is closed (a closure left while closing is off): it shows
  // the "next step" and "due date" gaps, so the lead is on Needs triage.
  const step = next === 'close' && !closed ? null : next;
  const missing = [];
  if (urgency == null || review) missing.push('urgency');
  if (!readiness) missing.push('readiness');
  if (!step) missing.push('next step');
  if (!s(l.leadOwner)) missing.push('person');
  if (step !== 'close' && !due) missing.push('due date');
  const overdue = !!due && !!t && due < t;
  return {
    open, closed, unread,
    lane: lane(l, p, closed, listOn),
    review, urgency, readiness, next, due, overdue,
    missing,
    basics: missingBasics(l),
    existing: isExistingClient(l),
    today: open && (review || next === 'getinfo' || (!!due && !!t && due <= t)),
    triage: open && missing.length > 0,
  };
}

// ── The Leads list (Round 2 Part B, 2026-12-09) ──────────────────────────────

/** The sheets above the stage tabs, in order (PB4-Q1 = A); then All, then Closed (only while closing is on). */
const SHEET_ORDER = ['today', 'triage', 'urgent-ready', 'standard-ready', 'urgent-unclear', 'getting-info', 'future', 'no-fit'];
const SHEET_NOFIT = 'No service fit';
const SHEET_WORDS = {
  today: 'Today', triage: 'Needs triage', 'urgent-ready': LANES.red, 'standard-ready': LANES.green,
  'urgent-unclear': LANES.orange, 'getting-info': LANES.info, future: LANES.blue, 'no-fit': SHEET_NOFIT, closed: LANES.grey, '': 'All',
};
const LANE_SHEET = { red: 'urgent-ready', green: 'standard-ready', orange: 'urgent-unclear', info: 'getting-info', blue: 'future' };
/** PB4-Q13 = B: leads received before this Toronto day, never invited, with no saved plan, are left out of Needs triage (screen only). */
const TRIAGE_FROM_DAY = '2026-12-01';

/** The Outcome's sheet ('no-fit' | 'future' | ''), read with Current status's own precedence (leadStatusService.leadStatus). */
function outcomeSheet(lead) {
  const l = lead || {};
  const oc = canonicalOutcome(l.outcome) || s(l.outcome) || (s(l.webinar) === 'Yes' ? OUTCOME_WEBINAR : '');
  return oc === OUTCOME_NEWSLETTER ? 'no-fit' : oc === OUTCOME_WEBINAR ? 'future' : '';
}

/** PB4-Q13 = B. ctx: { phase, createdDay, cellEmpty }. True only for a real day before TRIAGE_FROM_DAY, never invited
 *  (stage tab New) and an empty cell (an unread cell is not empty: it stays on Needs triage). */
function oldUntouched(ctx) {
  const c = ctx || {};
  const d = realDay(c.createdDay);
  return !!d && d < TRIAGE_FROM_DAY && c.phase === 'new' && c.cellEmpty === true;
}

/**
 * The sheets a row is on, in SHEET_ORDER order (All is implicit: every row whose sheets are not ['closed']). Pure.
 * d = duty(...) of the row; for an unread cell d.lane is ignored and only d.review counts.
 */
function sheetsOf(lead, d, ctx) {
  if (d.closed) return ['closed'];                  // the closure in force — only under Closed
  if (!d.open) return [];                           // Not Wanted (and anything not open): only under All (idea 12)
  const oc = outcomeSheet(lead);
  // The Outcome wins over the plan's lane; off Today and Needs triage (PB4-Q3). An OPEN deadline review still puts the
  // lead on Urgent + unclear as well (a forced review is not the plan's lane) — spec v4 §10 Q2.
  if (oc) return d.review ? ['urgent-unclear', oc] : [oc];
  const out = [];
  if (d.today) out.push('today');
  if (d.triage && !oldUntouched(ctx)) out.push('triage');
  const ln = d.review ? 'orange' : (d.unread ? '' : d.lane);
  if (LANE_SHEET[ln]) out.push(LANE_SHEET[ln]);
  return out;
}

// ── The ONE home of a lead: the category tabs of the Leads list (2026-12-10, only while LEAD_QUALIFY=on) ──────
// Faran's instruction: the five chart categories are the top-level tabs; the booking stages are groups under each.
// Worked out when the list is read — nothing is saved, no Monday column. sheetsOf (above) stays as it is.
//
// THE WORDS BELOW WERE APPROVED BY FARAN on 2026-12-10 (build spec §13 A6 / A7): the labels, the hover hints and the
// "a lead comes here when" sentences. They are all here, in one place, so a change is one edit.
// WHEN CHANGING A WORD: no straight double quote ("), no < or >, no backslash, no backtick — the words go into a page
// script and into CSS. Use the curly quotes “ ” instead. npm test checks it (test/leadPlanRules.test.js); a word that
// breaks it stops only the Leads page with LEAD_QUALIFY=on, never the app (leadsTableFilters.leadsPlanWordsJson).

/** The two tab labels that are not a lane word. */
const HOME_NOFIT = 'No current service fit';   // the chart's own name (the sheets layer said "No service fit")
const HOME_NONE = 'Not classified yet';
/** The category tabs in the order they are drawn: the chart's five cards, then the two small buttons. All comes after
 *  them and Closed after All (only while closing is on) — the list add-on appends it, so 'closed' is never here. */
const HOME_ORDER = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info'];
/** The label of each tab ('' = All). The lane words come from LANES, never copied. */
const HOME_WORDS = {
  'urgent-ready': LANES.red, 'urgent-unclear': LANES.orange, 'standard-ready': LANES.green, future: LANES.blue,
  'no-fit': HOME_NOFIT, none: HOME_NONE, 'getting-info': LANES.info, closed: LANES.grey, '': 'All',
};
/** The short line on each of the five cards: the chart's own subtitles, word for word. */
const HOME_HINTS = {
  'urgent-ready': 'High priority, likely retainable',
  'urgent-unclear': 'Urgent need, more review required',
  'standard-ready': 'Not urgent, but retainable now',
  future: 'Not ready now, but may convert',
  'no-fit': 'Not eligible or not viable at this time',
};
/** The hover hint of each tab ('' = All). Approved by Faran 2026-12-10. */
const HOME_TIPS = {
  'urgent-ready': 'Lead plan saved as Urgent and Ready now',
  'urgent-unclear': 'An automatic review is open (deadline date, removal order, CBSA or IRCC letter, Priority Critical), or the Lead plan says Urgent and is not marked Ready now, or Human review required',
  'standard-ready': 'Lead plan saved as Standard and Ready now',
  future: 'Lead plan saved as Standard and Future opportunity, or the Outcome is Webinar',
  'no-fit': 'The Outcome is Newsletter',
  none: 'No category yet: the Lead plan is not saved, has no urgency yet, says Standard with no readiness yet, or could not be read',
  'getting-info': 'Lead plan saved as Standard and Information needed',
  '': 'Every card, Not classified yet and Getting information together, and Not Wanted leads',
  closed: 'Closed in the Lead plan. Not counted in All',
};
/** When a lead comes to a tab — said on a tab that has no lead yet. Approved by Faran 2026-12-10. (None for Not classified yet and All.) */
const HOME_HOW = {
  'urgent-ready': 'A lead comes here when someone saves its Lead plan as Urgent and Ready now.',
  'urgent-unclear': 'A lead comes here when an automatic review is open on it (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical), or its Lead plan is saved as Urgent and not marked Ready now, or as Human review required.',
  'standard-ready': 'A lead comes here when someone saves its Lead plan as Standard and Ready now.',
  future: 'A lead comes here when its Lead plan is saved as Standard and Future opportunity, or its Outcome is Webinar.',
  'no-fit': 'A lead comes here when its Outcome is Newsletter.',
  'getting-info': 'A lead comes here when its Lead plan is saved as Standard and Information needed.',
  closed: 'A lead comes here when someone closes it in its Lead plan.',
};

/**
 * The ONE home of a row. d = duty(..., listOn true) of the row, as listRow works it out; ok = the cell could be read.
 * First match wins. Pure.
 * Answers one of: a HOME_ORDER id, 'closed' (the closure in force) or 'not-wanted' (no tab of its own: under All only).
 *
 * ANSWER A1 = B (build spec §13; Faran, 2026-12-10, "go with B"): a lead saved as Urgent with no readiness stays under
 * Urgent + unclear until its plan is finished. No rung of its own here: the rule is in lane() (the ONE place — the pill,
 * the Lead plan filter, the sort and the lead's own page read the same lane), and rung 6 follows d.lane. So the rungs
 * above still win: closed, Not Wanted, an open review, an Outcome (Newsletter / Webinar), a cell that could not be read.
 */
function homeOf(lead, d, ok) {
  if (d.closed) return 'closed';                    // 1. the closure in force (only possible with closing on)
  if (!d.open) return 'not-wanted';                 // 2. on the list this is Outcome Not Wanted: under All only (idea 12)
  if (d.review) return 'urgent-unclear';            // 3. an open forced review wins (Q2 = A), until "I have reviewed it"
  const oc = outcomeSheet(lead);
  if (oc) return oc;                                // 4. Newsletter -> 'no-fit'; Webinar / the webinar mark -> 'future'
  if (!ok) return 'none';                           // 5. the cell could not be read
  return LANE_SHEET[d.lane] || 'none';              // 6. red, orange, green, blue, info; anything else -> 'none'
}

/**
 * The order key of the Today and Needs triage sheets (ascending): clients first (existing and previous), then an open
 * review, then overdue (oldest due first), then the lane in LANE_ORDER (an unread cell sorts with Not classified).
 * The page breaks ties by createdAt (newest first), then id.
 */
function actionKey(client, review, overdue, due, laneCode) {
  const li = LANE_ORDER.indexOf(laneCode);
  return [client ? '0' : '1', review ? '0' : '1', overdue ? `0${due}` : '1', String(li < 0 ? LANE_ORDER.indexOf('') : li)].join('|');
}

/**
 * The Lead plan fields of one Leads-list row. Fed the raw snapshot lead (the list copy) and the parse of its cell.
 * Never the typed close text, never a phone, never who saved an open plan.
 * @param {object} lead
 * @param {{ok:boolean, plan?:object}} parsed  parse(lead.leadPlan)
 * @param {string} today    today's Toronto day
 * @param {boolean} closeOn leadPlanGate.closeOn()
 * @param {{phase?:string, createdDay?:string, older?:boolean}} [ctx]  the row's stage tab and received day (for PB4-Q13);
 *   older: LEADS_OLDER_GROUP on — the row gets older: true when oldUntouched picks it
 *
 * A list row exists only with LEAD_QUALIFY=on (its one caller, consultantPortalService.loadLeadsQueue, is behind leadPlanGate.partB()), so the
 * lane here is always the list's lane: listOn is true (answer A1 = B, see lane()). The row's lane, its action order,
 * its sheets and its home all come from this one duty, so they cannot disagree.
 */
function listRow(lead, parsed, today, closeOn, ctx) {
  const l = lead || {};
  const ok = !!(parsed && parsed.ok);
  const plan = ok ? parsed.plan : null;
  const d = duty(l, plan, today, closeOn, true);
  const cellEmpty = s(l.leadPlan) === '';
  const sheets = sheetsOf(l, d, { ...(ctx || {}), cellEmpty });
  const client = clientKind(l);
  const laneCode = ok ? d.lane : '';
  const nextStep = ok ? (d.next || '') : '';
  const due = ok ? d.due : '';
  const overdue = ok ? d.overdue : false;
  const row = {
    planState: ok ? 'ok' : 'unread',
    lane: laneCode,
    urgency: d.urgency || '',
    nextStep,
    due,
    overdue,
    review: d.review,
    today: sheets.includes('today'),
    triage: sheets.includes('triage'),
    closed: d.closed,
    missing: ok ? d.missing.slice() : [],
    basics: d.basics,
    client,
    actionKey: actionKey(client, d.review, overdue, due, laneCode),
    sheets,
    home: homeOf(l, d, ok),
  };
  if (d.review) row.reviewWhy = riskSignals(l, today).why[0] || '';
  // LEADS_OLDER_GROUP (2026-12-14, screen only): with ctx.older true, a lead that oldUntouched picks (the same rule, the
  // same facts as Needs triage reads above) is marked for the "Older, never invited" group under New. Without it: no key.
  if (ctx && ctx.older === true && oldUntouched({ ...ctx, cellEmpty })) row.older = true;
  if (d.closed) {
    const c = plan.c || {};
    row.closeReason = s(c.reason);
    row.closedBy = s(c.by);
    row.closedAt = realDay(torontoDay(s(c.at)));
  }
  return row;
}

// ── Suggested person (lead page only; shown, never saved by itself) ─────────

const OFFICER_TEXT = 'Their case officer — open the case';
const PREVIOUS_TEXT = 'A previous client — look up their old file on Client Master';

/**
 * Who should do the next step (FQ8 / A-Q8). Shown only: the Use button fills the select, nothing more.
 *   existing client (open case)          → { kind:'officer' }
 *   previous client (NQ1 = A)            → { kind:'previous', link } — link only from what the caller already has:
 *       known.oldFileHref   → { href, label:'Open their old file' }   (a linked Client Master item / account)
 *       known.matchHref     → { href, label:'Possible match' }        (same email / phone — never called certain)
 *   orange lane                          → the routed consultant (routedName)
 *   next step Consultation, or red/green → Melanie
 *   blue, Nurture, or Newsletter/Webinar → Prajawal, Arpit
 *   otherwise                            → { kind:'none' }
 * Names not on the roster (when one is given) are left out.
 * @param {object} lead
 * @param {object} plan
 * @param {string} routedName  the consultant getLeadDetail already routed to ('' = none)
 * @param {{roster?:string[], known?:{oldFileHref?:string, matchHref?:string}}} [opts]
 * @returns {{kind:string, names:string[], text:string, link?:{href:string,label:string}}}
 */
function suggestPerson(lead, plan, routedName, opts) {
  const l = lead || {};
  const p = plan || {};
  const o = opts || {};
  const onList = (names) => (Array.isArray(o.roster) ? names.filter((n) => o.roster.includes(n)) : names);
  const kind = clientKind(l);
  if (kind === 'existing') return { kind: 'officer', names: [], text: OFFICER_TEXT };
  if (kind === 'previous') {
    const k = o.known || {};
    const link = s(k.oldFileHref) ? { href: s(k.oldFileHref), label: 'Open their old file' }
      : s(k.matchHref) ? { href: s(k.matchHref), label: 'Possible match' } : null;
    return link ? { kind: 'previous', names: [], text: PREVIOUS_TEXT, link } : { kind: 'previous', names: [], text: PREVIOUS_TEXT };
  }
  // The lane WITHOUT answer A1 (listOn left out), on purpose: who is suggested for a lead saved as Urgent with no
  // readiness is as before — the owner's answer was about where the lead sits, not who should do the next step.
  const ln = lane(l, p, false);
  const next = (p.n && p.n.val) || '';
  if (ln === 'orange') {
    const names = s(routedName) ? onList([s(routedName)]) : [];
    return names.length ? { kind: 'routed', names, text: 'Needs a consultant to look first' } : { kind: 'none', names: [], text: '' };
  }
  if (next === 'consultation' || ln === 'red' || ln === 'green') {
    const names = onList(['Melanie']);
    if (names.length) return { kind: 'person', names, text: 'Books the consultation' };
  }
  const outcome = canonicalOutcome(l.outcome);
  if (ln === 'blue' || next === 'nurture' || outcome === OUTCOME_NEWSLETTER || s(l.webinar) === 'Yes') {
    const names = onList(['Prajawal', 'Arpit']);
    if (names.length) return { kind: 'person', names, text: 'Keeps in touch with future clients' };
  }
  return { kind: 'none', names: [], text: '' };
}

// ── Checking and merging a save ──────────────────────────────────────────────

/**
 * Check a save before it is merged. `change` holds only what the person sent:
 *   { urgency?, readiness?, next?, due?, person? }   (undefined = not in this save)
 * @param {object} prev     the plan as read now (a parse that was ok)
 * @param {object} change
 * @param {object} lead     the lead as read now (for the review)
 * @param {string[]} roster the staff roster (config/portalStaff.staffRoster())
 * @param {string} today    today's Toronto day
 * @returns {{ok:true}|{ok:false, error:string, field:string}}
 */
function validateChange(prev, change, lead, roster, today) {
  const p = prev || { v: 1, rev: 0 };
  const c = change || {};
  const bad = (field, error) => ({ ok: false, field, error });
  const has = (k) => c[k] !== undefined;
  const str = (k) => typeof c[k] === 'string';
  if (has('urgency') && !(str('urgency') && URGENCY[c.urgency])) return bad('urgency', 'Choose Urgent, Standard or Human review required.');
  if (has('readiness') && !(str('readiness') && READINESS[c.readiness])) return bad('readiness', 'Choose Ready now, Future opportunity or Information needed.');
  if (has('next') && !(str('next') && NEXT[c.next])) return bad('next', 'Choose a next step from the list.');
  // A saved Close step (a closure left while closing is off, spec v3 §0.7) may be re-sent as it is: the page re-sends the
  // saved step. A NEW Close goes through Close lead. Close never carries a date.
  const savedClose = !!(p.n && p.n.val === 'close');
  if (has('next') && c.next === 'close' && !savedClose) return bad('next', 'Use Close lead to close a lead.');
  if (savedClose && has('next') && c.next === 'close' && has('due') && s(c.due) !== '') {
    return bad('due', 'Close has no date. Choose another next step to set a date.');
  }
  if (has('due')) {
    if (!str('due')) return bad('due', 'The date is not a day.');
    if (c.due !== '') {
      if (!realDay(c.due)) return bad('due', 'The date is not a day.');
      const t = realDay(today);
      if (t && c.due < t) return bad('due', 'Choose today or a later day.');
    }
  }
  if (has('person')) {
    if (!str('person')) return bad('person', 'Choose a person from the list.');
    if (s(c.person) && !(Array.isArray(roster) && roster.includes(s(c.person)))) return bad('person', 'Choose a person from the list.');
  }
  // A forced review is cleared only by "I have reviewed it" (A-Q5).
  if (has('urgency') && (c.urgency === 'urgent' || c.urgency === 'standard') && reviewOpen(lead, p)) {
    return bad('urgency', 'A person must review this lead first. Use "I have reviewed it".');
  }
  // After the merge. While a forced review is open the urgency in force is 'review' (effectiveUrgency), whatever
  // was saved before — the same choices the box offers then, so the page and the server agree on the next steps.
  const urg = has('urgency') ? c.urgency : (reviewOpen(lead, p) ? 'review' : ((p.u && p.u.val) || null));
  const rdy = has('readiness') ? c.readiness : ((p.r && p.r.val) || null);
  const next = has('next') ? c.next : ((p.n && p.n.val) || null);
  const due = has('due') ? c.due : ((p.n && p.n.due) || '');
  if (next && next !== 'close' && (has('next') || has('urgency') || has('readiness')) && !allowedNext(urg, rdy).includes(next)) {
    return bad('next', 'That next step does not fit this urgency and readiness. Choose another next step.');
  }
  // FQ5: a next step other than Close needs a by-when date. A save with no next step yet is allowed.
  if (next && next !== 'close' && !due) return bad('due', 'Choose by when.');
  return { ok: true };
}

const sameStamp = (by, at) => ({ by: s(by), at: s(at) });

/**
 * Merge a checked save into the plan: only the parts that changed get a new by / at; `f` is set on the first
 * save and never again; `rev` + 1. The person is NOT in the cell (it is the Lead Owner column).
 * @returns {object} the new plan (prev is not changed)
 */
function mergeChange(prev, change, by, at) {
  const p = JSON.parse(serialize(prev || {}));
  const out = JSON.parse(JSON.stringify(p));
  const c = change || {};
  const stamp = sameStamp(by, at);
  if (c.urgency !== undefined && c.urgency !== ((p.u && p.u.val) || '')) out.u = { val: c.urgency, ...stamp };
  if (c.readiness !== undefined && c.readiness !== ((p.r && p.r.val) || '')) out.r = { val: c.readiness, ...stamp };
  const nextNow = (p.n && p.n.val) || '', dueNow = (p.n && p.n.due) || '';
  if (nextNow === 'close') {
    // A saved Close (spec v3 §0.7 / step 5): a save that re-sends next:'close' keeps the closure (only the person or
    // nothing changed). ANY other save leaves Close for good: c goes, ro is stamped, and the step becomes the one sent
    // or none (a date sent alone stays as n.due, as for any plan with no step). No note (the ro stamp records it).
    if (c.next !== 'close') {
      delete out.c;
      delete out.n;
      const due = c.due !== undefined ? c.due : '';
      if (c.next || due) out.n = { ...(c.next ? { val: c.next } : {}), ...(due ? { due } : {}), ...stamp };
      out.ro = { ...stamp };
    }
  } else {
    const next = c.next !== undefined ? c.next : nextNow;
    const due = c.due !== undefined ? c.due : dueNow;
    if (next !== nextNow || due !== dueNow) {
      if (next || due) out.n = { ...(next ? { val: next } : {}), ...(due ? { due } : {}), ...stamp };
      else delete out.n;
    }
  }
  if (!out.f) out.f = { ...stamp };
  out.rev = (Number.isInteger(p.rev) ? p.rev : 0) + 1;
  return out;
}

/**
 * "I have reviewed it" (A-Q5): ONE write records the clear (h: the fingerprint now, the urgency chosen, by, at)
 * AND sets the urgency (u) — without u the lead would show an urgency gap right after the person chose.
 * @param {'urgent'|'standard'} to
 */
function mergeClearReview(prev, lead, to, by, at) {
  const out = JSON.parse(serialize(prev || {}));
  const stamp = sameStamp(by, at);
  out.h = { sig: riskSig(lead), to, ...stamp };
  out.u = { val: to, ...stamp };
  if (!out.f) out.f = { ...stamp };
  out.rev = (Number.isInteger(out.rev) ? out.rev : 0) + 1;
  return out;
}

// ── Closing a lead (B-close, Round 2 Part B, 2026-12-09) ─────────────────────
// Only keys PART_KEYS already knows are written (c, n, ro, f, rev), so a cell written here reads on 101eec0 too.

/**
 * May this lead be closed? Closing is on, the lead is open, and no retainer is under way. An open deadline review
 * does NOT block (PB-Q2 = A): the close window repeats the warning and the note records it.
 */
function canClose(lead, plan, closeOn) {
  const l = lead || {};
  return !!closeOn && isOpen(l, plan, closeOn) && !/retained/i.test(s(l.conversionStatus));
}

/**
 * Check a Close: the reason is one of REASONS; Other needs CLOSE_TEXT_MIN..MAX trimmed characters; Not eligible or
 * not viable stores no text (A-Q10: only Other is typed).
 * @returns {{ok:true, reason:string, text:string}|{ok:false, field:string, error:string}}
 */
function validateClose(input) {
  const i = input || {};
  const reason = typeof i.reason === 'string' ? i.reason : '';
  // an own key only: 'constructor', 'toString' or '__proto__' are not reasons (they would save a cell parse cannot read)
  if (!Object.prototype.hasOwnProperty.call(REASONS, reason)) return { ok: false, field: 'reason', error: 'Choose a reason.' };
  if (reason !== 'other') return { ok: true, reason, text: '' };
  const text = typeof i.text === 'string' ? i.text.trim() : '';
  if (text.length < CLOSE_TEXT_MIN) return { ok: false, field: 'text', error: 'Say why (at least 3 characters).' };
  if (text.length > CLOSE_TEXT_MAX) return { ok: false, field: 'text', error: `Say why in at most ${CLOSE_TEXT_MAX} characters.` };
  return { ok: true, reason, text };
}

/** Close: c {reason, text?, by, at} and the Close step n {val:'close', by, at} (no due). f set if missing; rev + 1; u/r/h kept. */
function mergeClose(prev, reason, text, by, at) {
  const out = JSON.parse(serialize(prev || {}));
  const stamp = sameStamp(by, at);
  out.c = { reason, ...(reason === 'other' && s(text) ? { text: s(text) } : {}), ...stamp };
  out.n = { val: 'close', ...stamp };
  if (!out.f) out.f = { ...stamp };
  out.rev = (Number.isInteger(out.rev) ? out.rev : 0) + 1;
  return out;
}

/** May this lead be reopened? Only while its closure is in force (not once it was booked, signed or marked Not Wanted). */
function canReopen(lead, plan, closeOn) { return closedInForce(lead, plan, closeOn); }

/** Reopen: c goes; n goes only when it is the Close step; ro {by, at}; rev + 1; f/u/r/h kept (idea 1: needs a new next step and date). */
function mergeReopen(prev, by, at) {
  const out = JSON.parse(serialize(prev || {}));
  delete out.c;
  if (out.n && out.n.val === 'close') delete out.n;
  out.ro = { ...sameStamp(by, at) };
  out.rev = (Number.isInteger(out.rev) ? out.rev : 0) + 1;
  return out;
}

/** The closure on record, for the lead page: {reason, words, text, by, at} (at as saved); null when there is none. */
function closedInfo(plan) {
  const c = plan && plan.c;
  if (!c) return null;
  return { reason: s(c.reason), words: REASONS[s(c.reason)] || '', text: s(c.text), by: s(c.by), at: s(c.at) };
}

/**
 * THE one call for readers outside the lead page (reminders, glance, weekly email, Reporting): is this lead's
 * closure in force? Codes only — a reader never sees who closed it or the typed text. Unread cell → false.
 */
function isClosedCell(lead, text, closeOn) {
  if (!closeOn) return false;
  const r = parse(text);
  return r.ok && closedInForce(lead, r.plan, closeOn);
}

/** NQ2 = A: the Outcome is Follow-Up with a Follow-Up date — it stays and still shows as due after a close. */
function followUpStays(lead) {
  const l = lead || {};
  return canonicalOutcome(l.outcome) === OUTCOME_FOLLOW_UP && !!s(l.followUpDate);
}

module.exports = {
  // wording
  URGENCY, READINESS, NEXT, REASONS, REASONS_CLOSE_OFF, reasonWords, LANES, LANE_ORDER, LANE_UNREAD, NEXT_STEPS, OFFICER_TEXT, PREVIOUS_TEXT,
  MAX_CELL_CHARS, CLOSE_TEXT_MIN, CLOSE_TEXT_MAX,
  SHEET_ORDER, SHEET_NOFIT, SHEET_WORDS, LANE_SHEET, TRIAGE_FROM_DAY,
  HOME_ORDER, HOME_NOFIT, HOME_NONE, HOME_WORDS, HOME_HINTS, HOME_TIPS, HOME_HOW,
  // the cell
  parse, serialize,
  // rules
  riskSignals, riskSig, reviewOpen, effectiveUrgency, prefillUrgency, prefillNext, allowedNext, lane,
  clientKind, isExistingClient, missingBasics, isClosed, closedInForce, isOpen, duty, suggestPerson,
  // the Leads list (Part B)
  outcomeSheet, oldUntouched, sheetsOf, homeOf, listRow,
  validateChange, mergeChange, mergeClearReview,
  // closing (B-close)
  canClose, validateClose, mergeClose, canReopen, mergeReopen, closedInfo, isClosedCell, followUpStays,
  // days
  torontoToday, realDay,
};
