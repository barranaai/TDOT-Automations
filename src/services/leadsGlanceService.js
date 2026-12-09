'use strict';

/**
 * The Leads page "at a glance" numbers (2026-12-08, switch LEADS_GLANCE; Faran's answers 1–10 of the plan).
 * Five boxes above the Leads list, for the WHOLE office (the list has no per-person limit):
 *
 *   A  New leads · last 7 days   — every lead received today and the 6 days before (Toronto days), across the
 *                                  whole board (the Reporting / weekly email funnel rule, so booked and signed
 *                                  ones count too); beside it how many of them are still on the Leads list
 *                                  ("still waiting to book" — what the box's click shows) and the top 3 sources.
 *   B  Urgent — no invite yet    — Leads-list rows that are urgent (services/leadUrgency, the pill's own flag),
 *                                  on the New tab, with no Outcome; the oldest wait among those received in the
 *                                  last 30 days, how many older ones, how many have no email.
 *   C  Invite sent, no booking after 7 days (9 days in a 3-reminder round — leadStatusService) — Expired-tab rows
 *                                  with no Outcome that expired in the last 7 days;
 *                                  and the whole Expired tab with no Outcome (= the weekly email's
 *                                  "Invites expired, no booking and no outcome"). Only when the notes copy can be
 *                                  trusted — else null with the reason, never a 0.
 *   D  Consultations this week   — the rows its link opens: the Consultations page's Booked tab on Monday–Sunday of
 *                                  this week, with test records hidden — so the ones still to come, today to Sunday
 *                                  (a past day is under Needs outcome or Completed there); and today's. Counted with the
 *                                  page's own rows (consultantPortalService.upcomingConsultRows) and its own tab rule
 *                                  (listSpecs.consultListSpec). This is NOT the weekly email's "consultations booked"
 *                                  figure (the Reporting rule counts the whole week, held ones too): the two differ on
 *                                  purpose — the box is the list its link opens (review 2026-12-08).
 *   E  Typical wait for a first invite — the median time from a lead arriving to its FIRST booking invite, for
 *                                  leads received 7 to 37 days ago; never-invited leads and leads whose invite
 *                                  time the notes copy does not hold are counted apart, never as 0. Trust-checked
 *                                  like C.
 *
 * The office's own test records ("Test client", "e2e" — kpiService.TEST_NAME_RE) are left out of every number.
 * With closing on (B-close), leads closed in the Lead plan are left out of A's "still" line, B and C (deps.closedOut).
 *
 * PURE: the board list, the Leads-list rows, the time and two things from memory in → numbers out. No Monday,
 * no OneDrive, no clock of its own. The answer holds numbers, Toronto days, source labels and fixed words only —
 * never a name, an id or an email.
 */

const DAY = 24 * 60 * 60 * 1000;
const NEW_WINDOW_DAYS = 7;          // Boxes A and C: today and the 6 days before (Faran 2026-12-08, answer 1 = A)
const URGENT_AGE_LIMIT_DAYS = 30;   // Box B: the "oldest waiting" looks at leads received in the last 30 days only
const TOP_SOURCES = 3;              // Box A: the top 3 sources
const WAIT_FROM_DAYS = 37;          // Box E: leads received 37 …
const WAIT_TO_DAYS = 7;             // … to 7 days ago (old enough that slow invites are in; inside the notes copy's 45 days)

const s = (v) => String(v == null ? '' : v).trim();

function torontoToday(now) { return require('../utils/torontoTime').torontoDay(new Date(now).toISOString()); }
function addDays(day, n) {
  const p = day.split('-');
  return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)).toISOString().slice(0, 10);
}
/** Monday–Sunday of the Toronto week holding `day` (the list engine's 'week' preset, the same sums). */
function weekOf(day) {
  const p = day.split('-'), dow = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();   // 0 = Sunday
  const mon = addDays(day, -((dow + 6) % 7));
  return { from: mon, to: addDays(mon, 6) };
}

/** Is this Lead Board row one of the office's own test records? (the weekly email's own test) */
function isTestLead(l) {
  const re = require('./kpiService').TEST_NAME_RE;
  return re.test(String((l && l.fullName) || '')) || re.test(String((l && l.name) || ''));
}

/** The middle value of a list of numbers (two middles: their mean, rounded), or null for none. */
function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

/**
 * Every number of the strip.
 * @param {object[]} leads  the WHOLE Lead Board copy (leadSnapshot.leads()) — booked, signed and retained too
 * @param {object[]} rows   the Leads-list rows (consultantPortalService.getLeadsQueue's own, with `test` and `expiredDay`)
 * @param {number}   now    epoch ms
 * @param {{ notesState?: Function, activityFor?: Function, classify?: Function, upcomingConsults?: Function }} deps
 *   notesState → leadStatusService.copyState() · activityFor(id) → the notes copy for one lead ·
 *   classify(l) → consultantPortalService.classifyLead ('lead' = still on the Leads list) ·
 *   upcomingConsults(leads, today) → consultantPortalService.upcomingConsultRows (the Consultations page's rows)
 */
function computeGlance(leads, rows, now, deps = {}) {
  const kpi = require('./kpiService');
  const { rankSources, notesTrust } = require('./reportEmailService');
  const list = (Array.isArray(leads) ? leads : []).filter((l) => l && !isTestLead(l));
  const testsLeftOut = (Array.isArray(leads) ? leads : []).filter((l) => l && isTestLead(l)).length;
  // Closed leads (B-close: the closure in force — r.closed comes only with closing on) leave Box A's "still" line,
  // B and C: each box is the list its click opens, and closed leads sit under the Closed sheet only. newLeads and
  // Box E are unchanged (a closed lead is still a lead received).
  const R = (Array.isArray(rows) ? rows : []).filter((r) => r && !r.test && r.closed !== true);
  const closedOut = deps.closedOut === true;
  const today = torontoToday(now);
  const win = { from: addDays(today, -(NEW_WINDOW_DAYS - 1)), to: today, label: 'last 7 days' };
  const inWin = (day) => !!day && day >= win.from && day <= win.to;
  const noOutcome = (r) => !(r.status && r.status.key === 'outcome');

  // ── A: new leads ──
  const KA = kpi.computeKpis(list, '', { now, from: win.from, to: win.to });
  const newLeads = Number(KA.funnel.leads) || 0;
  const stillWaiting = R.filter((r) => inWin(s(r.createdDay))).length;
  const topSources = rankSources(KA.funnel.leadsBySource, TOP_SOURCES);

  // ── B: urgent, no invite yet ──
  const urgentRows = R.filter((r) => r.urgent === true && r.phase === 'new' && noOutcome(r));
  let oldestUrgentMs = null, olderUrgent = 0;
  for (const r of urgentRows) {
    const at = Date.parse(s(r.createdAt));
    if (!Number.isFinite(at)) continue;                       // when it came is not known: in the big number only
    const age = Math.max(0, now - at);
    if (age > URGENT_AGE_LIMIT_DAYS * DAY) { olderUrgent++; continue; }
    if (oldestUrgentMs == null || age > oldestUrgentMs) oldestUrgentMs = age;
  }
  const noEmailUrgent = urgentRows.filter((r) => r.hasEmail === false).length;

  // ── The notes copy: can it be trusted for C and E? ──
  let notes;
  try { notes = notesTrust(typeof deps.notesState === 'function' ? deps.notesState() : null, now); }
  catch (_) { notes = { ok: false, why: 'the notes copy was not ready', capped: false }; }

  // ── C: invite sent, no booking after 7 days ──
  let expiredRecent = null, expiredAll = null;
  if (notes.ok) {
    const exp = R.filter((r) => r.phase === 'expired' && noOutcome(r));
    expiredAll = exp.length;
    expiredRecent = exp.filter((r) => inWin(s(r.expiredDay))).length;
  }

  // ── D: consultations this week (the Booked tab, Monday–Sunday, test records hidden), and today ──
  // The page's own rows and tab rule, so the box = the list its link opens. Tests by the row's name, as the page's
  // "Test records hidden" filter does.
  const week = weekOf(today);
  const CS = require('../routes/listSpecs').consultListSpec({ today: () => today });
  const tabOf = CS.facets.tab.get, slotDay = CS.date.get;
  const upcoming = (typeof deps.upcomingConsults === 'function' ? deps.upcomingConsults(Array.isArray(leads) ? leads : [], today) : [])
    .filter((r) => r && !kpi.TEST_NAME_RE.test(s(r.name)) && tabOf(r) === 'booked');
  const consultsWeek = upcoming.filter((r) => { const d = slotDay(r); return d >= week.from && d <= week.to; }).length;
  const consultsToday = upcoming.filter((r) => slotDay(r) === today).length;

  // ── E: typical wait for a first invite (leads received 7–37 days ago) ──
  const waitWin = { from: addDays(today, -WAIT_FROM_DAYS), to: addDays(today, -WAIT_TO_DAYS) };
  let firstInviteMedianMs = null, firstInviteN = null, neverInvited = null, firstInviteUnknown = null, bookedNoInvite = null;
  if (notes.ok && typeof deps.activityFor === 'function') {
    const waits = [];
    neverInvited = 0; firstInviteUnknown = 0; bookedNoInvite = 0;
    for (const l of list) {
      const day = kpi.dayKey(l.createdAt);
      if (!day || day < waitWin.from || day > waitWin.to || !kpi.countsAsLead(l)) continue;
      const at = Date.parse(s(l.createdAt));
      const act = deps.activityFor(l.id);
      const invites = act && Array.isArray(act.invites) ? act.invites.filter((t) => Number.isFinite(t)) : [];
      if (invites.length && Number.isFinite(at)) { waits.push(Math.max(0, Math.min(...invites) - at)); continue; }
      if (s(l.bookingInvite) === 'Sent' || invites.length) { firstInviteUnknown++; continue; }   // invited — when is not known here
      const stillLead = typeof deps.classify === 'function' ? deps.classify(l) === 'lead' : true;
      if (stillLead) neverInvited++; else bookedNoInvite++;   // booked / retained with no invite: not a wait at all
    }
    firstInviteN = waits.length;
    firstInviteMedianMs = median(waits);
  }

  return {
    v: 1,
    asOf: new Date(now).toISOString(),
    scope: 'office',
    testsLeftOut,
    window: win,
    newLeads, stillWaiting, topSources,
    urgentNoInvite: urgentRows.length, oldestUrgentMs, olderUrgent, noEmailUrgent, urgentAgeLimitDays: URGENT_AGE_LIMIT_DAYS,
    expiredRecent, expiredAll,
    week, consultsWeek, consultsToday,
    waitWindow: waitWin, firstInviteMedianMs, firstInviteN, neverInvited, firstInviteUnknown, bookedNoInvite,
    notes: { ok: notes.ok, why: notes.why, capped: notes.capped },
    // with closing on: Box A says "still open on the Leads list" (closed leads are on the list, under Closed)
    ...(closedOut ? { closedOut: true } : {}),
  };
}

module.exports = {
  computeGlance, isTestLead, median, weekOf,
  NEW_WINDOW_DAYS, URGENT_AGE_LIMIT_DAYS, TOP_SOURCES, WAIT_FROM_DAYS, WAIT_TO_DAYS,
};
