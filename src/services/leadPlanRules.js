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
 *    "c":{"reason":"not-viable|other","text","by","at"}   closed (B-close)
 *    "ro":{"by","at"}}                        last reopen (B-close)
 * `rev` goes up by 1 on every write — the one staleness token. The person who does
 * the next step is NOT in the cell: it is the lead's Lead Owner column.
 *
 * PURE: no Monday, no clock, no switch. The caller passes today's Toronto day and
 * the LEAD_CLOSE answer (closeOn). The only requires are pure helpers.
 */

const { torontoDay } = require('../utils/torontoTime');
const { isNotWanted, canonicalOutcome, OUTCOME_NEWSLETTER } = require('../../config/outcomes');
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
const REASONS = { 'not-viable': 'Not eligible or not viable at this time', other: 'Other' };
/** The 5 next steps of the chart (image5); "Get the missing information" only for Standard + Information needed. */
const NEXT_STEPS = ['consultation', 'direct', 'nurture', 'assess', 'close'];
const NEXT_GETINFO = ['getinfo', 'close'];
/** Lane words, in the fixed order of the Lane filter. */
const LANES = {
  red: 'Urgent + ready', orange: 'Urgent + unclear', green: 'Standard + ready', blue: 'Future potential',
  info: 'Getting information', grey: 'Closed', '': 'Not classified',
};
const LANE_ORDER = ['red', 'orange', 'green', 'info', 'blue', '', 'grey'];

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
};
const PART_ORDER = ['f', 'u', 'r', 'n', 'h', 'c', 'ro'];
// The values a part may hold. Anything else means the cell is not one we wrote: "could not read".
const PART_VALUES = {
  u: { val: Object.keys(URGENCY) },
  r: { val: Object.keys(READINESS) },
  n: { val: Object.keys(NEXT) },
  h: { to: ['urgent', 'standard'] },
  c: { reason: Object.keys(REASONS) },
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

/** The chart lane (FQ6 = A): 'red' | 'orange' | 'green' | 'blue' | 'info' | 'grey' | '' (not classified). */
function lane(lead, plan, closedNow) {
  if (closedNow) return 'grey';
  const urg = effectiveUrgency(lead, plan || {});
  const rdy = (plan && plan.r && plan.r.val) || '';
  if (urg === 'review') return 'orange';
  if (urg === 'urgent') return rdy === 'ready' ? 'red' : (rdy === 'info' || rdy === 'future') ? 'orange' : '';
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
 * THE closed rule (used by every reader): closing is switched on AND the plan has a closure.
 * `plan` is from a parse that was ok — a cell that could not be read (pass null) counts as NOT closed.
 * @param {object|null} plan
 * @param {boolean} closeOn  services/leadPlanGate.closeOn(), passed in by the caller
 */
function isClosed(plan, closeOn) { return !!closeOn && !!(plan && plan.c); }

/** Is the lead still the Lead plan's to work on (FQ8 = A)? On the Leads list, not a direct consultation, not closed, not Not Wanted. */
function isOpen(lead, plan, closeOn) {
  const l = lead || {};
  return classifyLead(l) === 'lead' && !isDirectConsult(l) && !isClosed(plan, closeOn) && !isNotWanted(l.outcome);
}

// ── Duty: what is owed on this lead today ────────────────────────────────────

/**
 * @param {object} lead
 * @param {object|null} plan  null = the cell could not be read
 * @param {string} today      today's Toronto day 'YYYY-MM-DD'
 * @param {boolean} closeOn
 * @returns {{open, closed, unread, lane, review, urgency, readiness, next, due, overdue, missing:string[],
 *            basics:string[], existing, today, triage}}
 *   missing — the classification gaps: 'urgency', 'readiness', 'next step', 'person', 'due date'
 *   today   — open and (a review, getting information whatever the date, or due today / earlier)
 *   triage  — open and any gap (every open lead, from day one: A-Q6)
 */
function duty(lead, plan, today, closeOn) {
  const l = lead || {};
  const unread = plan == null;
  const p = plan || { v: 1, rev: 0 };
  const open = isOpen(l, unread ? null : p, closeOn);
  const closed = isClosed(unread ? null : p, closeOn);
  const review = reviewOpen(l, p);
  const urgency = effectiveUrgency(l, p);
  const readiness = (p.r && p.r.val) || null;
  const next = (p.n && p.n.val) || null;
  const due = (p.n && p.n.due) || '';
  const t = realDay(today);
  const missing = [];
  if (urgency == null || review) missing.push('urgency');
  if (!readiness) missing.push('readiness');
  if (!next) missing.push('next step');
  if (!s(l.leadOwner)) missing.push('person');
  if (next !== 'close' && !due) missing.push('due date');
  const overdue = !!due && !!t && due < t;
  return {
    open, closed, unread,
    lane: lane(l, p, closed),
    review, urgency, readiness, next, due, overdue,
    missing,
    basics: missingBasics(l),
    existing: isExistingClient(l),
    today: open && (review || next === 'getinfo' || (!!due && !!t && due <= t)),
    triage: open && missing.length > 0,
  };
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
  if (has('next') && c.next === 'close') return bad('next', 'Use Close lead to close a lead.');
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
  const next = c.next !== undefined ? c.next : nextNow;
  const due = c.due !== undefined ? c.due : dueNow;
  if (next !== nextNow || due !== dueNow) {
    if (next || due) out.n = { ...(next ? { val: next } : {}), ...(due ? { due } : {}), ...stamp };
    else delete out.n;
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

module.exports = {
  // wording
  URGENCY, READINESS, NEXT, REASONS, LANES, LANE_ORDER, NEXT_STEPS, OFFICER_TEXT, PREVIOUS_TEXT,
  MAX_CELL_CHARS, CLOSE_TEXT_MIN, CLOSE_TEXT_MAX,
  // the cell
  parse, serialize,
  // rules
  riskSignals, riskSig, reviewOpen, effectiveUrgency, prefillUrgency, prefillNext, allowedNext, lane,
  clientKind, isExistingClient, missingBasics, isClosed, isOpen, duty, suggestPerson,
  validateChange, mergeChange, mergeClearReview,
  // days
  torontoToday, realDay,
};
