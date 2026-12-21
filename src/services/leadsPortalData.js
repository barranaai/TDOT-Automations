'use strict';

/**
 * The new Leads page's list answer (LEADS_NEW_LOOK, step 1c). READ ONLY: never calls Monday, never changes a cached row.
 * Takes the Leads list rows (consultantPortalService.getLeadsQueue — the same rows as GET /api/leads) and the board
 * copy (leadSnapshot), and returns COPIES built from a NAMED key list. A remark's text, a plan reason, an email or a
 * phone, a case access token, a OneDrive folder id or a client account id never go into a row.
 *
 * Answer: { v:1, at, stale?, today, close, r3, me, roster, offList:{known, since, rows:[[createdDay,'b'|'c']]}, leads }
 */

const SINCE_DAY = '2026-11-10';   // Booked / Consulted count from 10 Nov 2026 only (owner 12-17)
const NR24_FROM = '2026-12-01';   // "Not reviewed in 24 h" only for leads that arrived on/after 1 Dec 2026 (owner 12-18)
const CACHE_MS = 20 * 1000;
const CONSULT_OUTCOMES = ['Retain', 'Follow-Up', 'Newsletter'];   // a consultation Outcome (Webinar is not one; owner 12-19)

const COPIED = ['id', 'name', 'createdAt', 'createdDay', 'service', 'source', 'owner', 'referredBy', 'hasEmail', 'priority',
  'bookingStatus', 'outcome', 'webinar', 'phase', 'planState', 'lane', 'urgency', 'nextStep', 'due', 'overdue', 'review',
  'closed', 'home', 'client'];

const s = (v) => String(v == null ? '' : v).trim();
const realDay = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(s(d)) ? s(d) : '');

let _cache = null;   // { base, key, at, body }

/** The status cell, rebuilt: { key, label, at, by, slot } — detail (a remark's text) is never sent. */
function statusOf(st) {
  if (!st || typeof st !== 'object') return null;
  return { key: s(st.key), label: remarkLabel(st), at: st.at || null, by: s(st.by), slot: s(st.slot), tone: s(st.tone) };
}
/** A remark shows its ready-made line only; free text shows the word 'Remark' (the text stays in the side panel). */
function remarkLabel(st) {
  if (s(st.key) !== 'remark') return s(st.label);
  const { REMARK_PRESETS } = require('../../config/leadRemarks');
  return REMARK_PRESETS.some((p) => p.label === s(st.label)) ? s(st.label) : 'Remark';
}

/** Why a lead is held, as codes in the order ro, el, dl:<day>, crit. */
function heldWhyOf(lead) {
  const rules = require('./leadPlanRules');
  const codes = rules.riskSignals(lead || {}).codes || [];
  const rank = (c) => (c === 'ro' ? 0 : c === 'el' ? 1 : c.startsWith('dl:') ? 2 : c === 'crit' ? 3 : 4);
  return codes.slice().sort((a, b) => rank(a) - rank(b));
}

/** heldBy: mirrors homeOf's rungs — '' | 'review' | 'outcome' | 'unread'. */
function heldByOf(row, lead) {
  if (row.home === 'closed' || row.home === 'not-wanted') return '';
  if (row.review) return 'review';
  if (require('./leadPlanRules').outcomeSheet(lead)) return 'outcome';
  if (row.planState !== 'ok') return 'unread';
  return '';
}

/** Is this row still open (not closed, not Not Wanted)? */
const isOpen = (row) => row.home !== 'closed' && row.home !== 'not-wanted';

/** The consultation day of a Lead Board row ('' = none) — the Completed rule's "had a consultation". */
function consultDayOf(l) {
  const st = s(l.bookingStatus);
  const day = (s(l.bookedSlot).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const real = st === 'Booked' || !!s(l.consultationHeld);
  if (!(real || (day && st !== 'Slot Held' && st !== 'Abandoned'))) return '';
  return day || '';
}

/**
 * Booked / Consulted (pure): the Lead Board rows NOT on the Leads list, plus hand-booked leads still on it (a
 * consultation date saved on the lead, owner 12-19), as [createdDay, 'b'|'c'].
 * Left out: test records, rows that do not count as a lead, Booking Status Cancelled, Not Wanted, a consultation
 * day before 10 Nov 2026. 'c' = consultation notes / an Otter summary on or after the consultation day, or a
 * consultation Outcome (Retain / Follow-Up / Newsletter) set on or after 10 Nov 2026; else 'b'.
 */
function offListOf(leads, onListIds, deps) {
  const d = deps || {};
  const out = [];
  const torontoDay = d.torontoDay || require('../utils/torontoTime').torontoDay || ((x) => s(x).slice(0, 10));
  for (const l of leads || []) {
    if (!l) continue;
    // A lead still on the Leads list counts only when it was booked by hand (a consultation date saved on it; owner 12-19, v3 Q4).
    if (onListIds.has(String(l.id)) && !(consultDayOf(l) && s(l.bookingStatus) !== 'Booked')) continue;
    // open leads only (owner 12-19): an on-list hand-booked lead that is closed / Not Wanted is left out.
    if (d.closedIds && d.closedIds.has(String(l.id))) continue;
    if (d.isTest(l) || !d.countsAsLead(l)) continue;
    if (s(l.bookingStatus) === 'Cancelled') continue;
    if (s(l.outcome) === 'Not Wanted') continue;
    const day = consultDayOf(l);
    const oc = s(l.outcome), ocDay = l.outcomeChangedAt ? torontoDay(s(l.outcomeChangedAt)) : '';
    // Outcome branch (owner 12-19): counted by the Outcome's changed_at day alone, whatever the booking day.
    const byOutcome = !!(CONSULT_OUTCOMES.includes(oc) && ocDay && ocDay >= SINCE_DAY);
    if (!byOutcome && (!day || day < SINCE_DAY)) continue;
    const t = day ? d.notesTimes(l.id) : null;
    const noteDay = t ? torontoDay(new Date(t[1]).toISOString()) : '';
    const consulted = byOutcome || !!(noteDay && noteDay >= day);
    out.push([torontoDay(s(l.createdAt)) || '', consulted ? 'c' : 'b']);
  }
  return out;
}

/**
 * The Suggestion column (group 1a): the rules' urgency from Priority ('urgent' | 'standard'), for a lead nobody has
 * reviewed yet (no first Lead plan save) — '' otherwise. Never applied: a hint, as the side panel's "not applied".
 */
function suggOf(lead, parsed) {
  const rules = require('./leadPlanRules');
  const plan = parsed && parsed.ok ? parsed.plan : null;
  if (plan && plan.f && plan.f.at) return '';
  const u = rules.prefillUrgency(lead || {}, plan || {});
  return u === 'urgent' || u === 'standard' ? u : '';
}

/**
 * The Capture method column (group 1a), derived only — never typed, no new column:
 *   'form'    the website form's consent date is saved (only the website form fills it, intakeFormService)
 *   'email'   Source Email (the info@ inbox's email-to-lead, or a person who chose Email)
 *   'walkin'  Source Walk-in
 *   'staff'   any other Source except Website (only a person picks those)
 *   'unknown' Source Website without the form's consent date, or no Source
 */
function captureOf(source, consentsAt) {
  const src = s(source);
  if (s(consentsAt)) return 'form';
  if (src === 'Email') return 'email';
  if (src === 'Walk-in') return 'walkin';
  if (src && src !== 'Website') return 'staff';
  return 'unknown';
}

/** The Webinar row's booked slot as 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM' Toronto, '' when there is no booking. PURE. */
function webSlotOf(r) {
  const bs = s(r && r.bookingStatus);
  if (!bs || bs === 'Not Yet' || bs === 'Cancelled' || bs === 'Abandoned') return '';
  const sl = require('./leadsPortalCal').slotOf(s(r.bookedSlot));
  return sl ? sl.day + (sl.time ? ' ' + sl.time : '') : '';
}
/** The consultation fee as a status code only: 'paid' | 'waived' | 'invoice' | 'none'. PURE. */
function webPayOf(l) {
  let p = '';
  try { p = require('./consultPaymentService').paidState(l || {}).paid || ''; } catch (_) { p = ''; }
  if (!p) return 'none';
  if (p === 'waived' || p === 'invoice') return p;
  return 'paid';
}

/** The list rows (copies). leadsById: the board copy by id. */
function rowsOf(baseRows, leadsById, ctx) {
  const rules = require('./leadPlanRules');
  const M = require('./leadsPortalMatches');
  const { CONTACT, PLACE, FACTS } = require('./leadSnapshot');
  const out = [];
  for (const r of baseRows || []) {
    const l = leadsById.get(String(r.id)) || {};
    const row = {};
    for (const k of COPIED) if (r[k] !== undefined) row[k] = r[k];
    row.status = statusOf(r.status);
    const parsed = rules.parse(l.leadPlan);
    row.planRev = parsed.ok ? parsed.plan.rev : null;
    row.test = ctx.isTest(l);
    row.followUpDay = rules.followUpStays(l) ? realDay(s(l.followUpDate).slice(0, 10)) : '';
    if (!row.followUpDay) row.followUpDay = '';
    row.nr24c = !!(isOpen(row) && parsed.ok && !(parsed.plan.f && parsed.plan.f.at) && s(row.createdDay) >= NR24_FROM);
    const c = l[CONTACT] || {};
    row.matchN = ctx.index ? M.countFor(ctx.index, { id: row.id, email: c.email, phone: c.phone, test: row.test }) : 0;
    row.heldBy = heldByOf(row, l);
    row.heldWhy = row.heldBy === 'review' ? heldWhyOf(l) : [];
    // yes/no only: a booking or a payment on the board copy already loaded (0 new Monday calls). The board drag and the
    // bulk No Current Service Fit check use it; the server refuses again on a fresh read (the backstop).
    row.bp = require('./leadBulkRules').hasBookingOrPayment(l);
    const place = l[PLACE];
    row.country = place ? s(place.country) : '';
    const act = ctx.activityFor(r.id);
    const rm = act && act.remark;
    row.lastRemark = rm ? { label: remarkLabel({ key: 'remark', label: rm.label }), by: s(rm.by), at: rm.at || null } : null;
    // group 1a (owner 12-21): the Suggestion and Capture method columns — codes only, from the copy already loaded (0 Monday calls)
    row.sugg = suggOf(l, parsed);
    // the form's consent date is only read while the extra fact columns are on: without them, no claim ('' -> '—')
    row.capture = l[FACTS] ? captureOf(row.source, l[FACTS].consentsAt) : '';
    // group 2b (12-21): the Webinar Pipeline view — Webinar leads only, two days already on the base row (0 Monday calls):
    // webSince = the Toronto day the Outcome Webinar was set; webSent = the day the app's "Webinar email sent" note was
    // seen in the board-wide notes copy ('' = not seen there: never "not sent" — the copy looks back 45 days only).
    if (r.webinar === true || s(r.outcome) === 'Webinar') {
      row.webSince = realDay(r.webinarDay); row.webSent = realDay(r.webinarEmailDay);
      // demo columns (12-21): Appointment = the booked slot's Toronto day and time, only while there is a booking;
      // Payment = a status code only (never an amount, a reference or who) — both from rows already loaded.
      row.webSlot = webSlotOf(r);
      row.webPay = webPayOf(l);
    }
    out.push(row);
  }
  return out;
}

/** The answer, from the 20-second cache when it is fresh (keyed on the base rows, the mode, the notes record, the day). */
async function listAnswer({ now } = {}) {
  const portal = require('./consultantPortalService');
  const snap = require('./leadSnapshot');
  const rules = require('./leadPlanRules');
  const gate = require('./leadPlanGate');
  const notes = require('./consultNotesIndex');
  const LS = require('./leadStatusService');
  const t = now == null ? Date.now() : now;
  const base = await portal.getLeadsQueue();
  const today = rules.torontoToday(t);
  const known = !!notes.known();
  const copy = snap.copyForJobs();
  const key = [require('./leadsNewLook').mode(), today, known, gate.closeOn(), copy ? copy.at : ''].join('|');
  if (_cache && _cache.base === base && _cache.key === key && t - _cache.at < CACHE_MS) return _cache.body;
  const all = (copy && copy.leads) || [];
  const byId = new Map(all.map((l) => [String(l.id), l]));
  const isTest = require('./leadsGlanceService').isTestLead;
  const { CONTACT } = snap;
  const index = require('./leadsPortalMatches').buildIndex(all.map((l) => ({ id: l.id, email: (l[CONTACT] || {}).email, phone: (l[CONTACT] || {}).phone, test: isTest(l) })));
  const leads = rowsOf(base, byId, { isTest, index, activityFor: (id) => LS.activityFor(id) });
  const onIds = new Set(base.map((r) => String(r.id)));
  const offRows = offListOf(all, onIds, {
    isTest, countsAsLead: require('./kpiService').countsAsLead,
    closedIds: new Set(base.filter((r) => !isOpen(r)).map((r) => String(r.id))), notesTimes: (id) => notes.timesFor(id),
  });
  const r3 = require('./bookingRemindersService').r3StartWords(true) || '';
  const body = {
    v: 1, at: copy ? copy.at : t, today, close: gate.closeOn(), r3: !!r3,
    offList: { known, since: SINCE_DAY, rows: known ? offRows : [] },
    webNotes: (() => { try { return !!LS.ready(); } catch (_) { return false; } })(),   // group 2b: the notes copy has been read once
    leads,
  };
  _cache = { base, key, at: t, body };
  return body;
}

/** me (per request): never the email. */
function meOf(staff) {
  const P = require('../../config/portalStaff');
  const email = staff && typeof staff.email === 'string' ? staff.email.trim().toLowerCase() : '';
  const name = staff ? s(staff.name) : '';
  const signedIn = !!email;
  const rosterName = signedIn ? P.rosterNameFor(name) : '';
  return {
    signedIn, name: signedIn ? name : '', rosterName, onRoster: signedIn && P.onRoster(rosterName), canChange: signedIn,
    // today's careful-delete bin: named admins only (owner 12-19); the delete address keeps its own checks
    bin: signedIn && (() => { try { return !!require('./caseAccessService').isAdminEmail(email); } catch (_) { return false; } })(),
    viewsKey: signedIn ? require('crypto').createHash('sha256').update('leadsp-views|' + email).digest('hex').slice(0, 10) : '',
  };
}

/** The last list answer kept in memory, whatever its age (null before the first load). Never reads Monday. */
function lastAnswer() { return _cache ? _cache.body : null; }

function _reset() { _cache = null; }

module.exports = { listAnswer, lastAnswer, meOf, rowsOf, webSlotOf, webPayOf, suggOf, captureOf, offListOf, consultDayOf, statusOf, heldByOf, heldWhyOf, COPIED, SINCE_DAY, NR24_FROM, CONSULT_OUTCOMES, _reset };
