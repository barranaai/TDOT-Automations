/**
 * kpiService — automatic reporting/KPIs computed from the Lead Board.
 *
 * computeKpis() is PURE (leads array → metrics) so it's fully testable; getKpis()
 * reads the shared Lead Board snapshot (leadSnapshot — one cached copy for every list) and
 * computes for a given month. Windowing is by the event's own date: consultations
 * by bookedSlot, "held" by consultationHeld, retainer sent/signed/paid by their
 * dates, leads by createdAt. Consultation revenue = the fee (before HST) of each PAID
 * consult: the booking link's own payment (squareConsultTxnId; the per-booking fee or
 * the flat fee) plus the fees staff recorded as paid another way (consultPaymentService:
 * cash / e-transfer / invoice / other; waived counts separately, adds nothing);
 * retainer value = summed retainerFee of signed cases.
 *
 * Direct consultations (step 2, "＋ Direct consultation": booked outside the app, added
 * by hand) count in the consultation figures like any booking. In the FUNNEL (leads →
 * booked → consulted) only a "New" one counts: a "Follow-up" (the person's earlier
 * consultation already counted them) and an "Existing client" (about their current
 * file) are not new leads. An "Existing client" row is "existing" on the new / existing
 * card whatever its relationship label says. The kind is read from the row
 * (utils/directConsult.kindOf); a marked row whose kind cannot be read counts like any
 * lead, as before.
 *
 * COUNTING RULES (step 6, Faran 2026-11-09 — every month, past ones included):
 *   - Booked = a booked time in the month whose Booking Status is a real booking: "Booked",
 *     or a time recorded by hand with no hold status (leadStatusService.bookedByHand). A
 *     "Slot Held" hold still running and an "Abandoned" hold (it ran out unpaid) are NOT
 *     bookings: abandoned holds are their own number (consultations.abandonedHolds), holds
 *     still running are consultations.holdsInProgress. By consultant / by owner, the mode
 *     split, new/existing and the booking-link revenue use the same rule.
 *   - Consulted / held = a consultation in the month that has already happened (its booked
 *     time — or, with none, its held date — on or before NOW). A later one is "Upcoming".
 *     NOW is injected (opts.now) so the numbers are testable.
 *   - Retained = EVERY row with a Retainer Signed date in the month, walk-ins (direct
 *     retainers) included, split by where it came from: a booked consultation, a lead
 *     converted into a direct retainer, or a walk-in. retainedDirect (the old "+Direct")
 *     is kept only as converted + walk-in.
 *   - Paid: signersPaid = of the rows SIGNED in the month, how many have any paid date
 *     (rates.paidOfSigners); paid = rows with a paid date IN the month, whenever (or
 *     whether) they were signed.
 *
 * A FROM–TO PERIOD (round 3 step 1 — "This week" / "Last week" on the page; switch REPORTS
 * part "periods", decided by the route, never here): computeKpis(leads, '', { from, to })
 * counts by the Toronto DAY instead of the month: from <= day <= to, both ends in. The
 * counting rules above are the same. One difference, on purpose: a date with a readable
 * month but no readable day (a hand-typed slot like "2026-11") still counts under its
 * month, but a day window cannot place it — it is left out and reported as
 * period.unreadable (how many records have such a date in the months the period touches).
 * Without from/to nothing changes: the same numbers and the same keys as before.
 *
 * THE OUTCOME BAR (round 3 step 2 — "Consultation outcomes" on the page; switch REPORTS part
 * "outcomes", decided by the route, never here): computeKpis(leads, month, { outcomes: true })
 * adds K.outcomes. Left out, nothing changes: the same numbers and the same keys as before.
 *   - Base N = a real booking (bookingKind, the rule above) whose time has passed (the same
 *     "happened" as the held card) and whose CONSULTATION DAY is in the period: the booked
 *     time's day, or the held date when there is no readable booked time. So a consultation
 *     booked by hand that never got a held date IS counted (the "Consultations held" card
 *     needs a held date and does not count it: noHeldDate says how many), and one booked
 *     again counts where its new time is, not where an old held date is. A booked time typed
 *     without a readable hour ("2026-12-20") counts only once that day has come, whatever an
 *     older held date says. In a from–to period a booked time with no readable day ("2026-11")
 *     is placed by its held date; a month still goes by the booked month.
 *   - Left out of N: the office's own test records (by name) and direct "Existing client"
 *     consultations (about a current file — no outcome to set; existingClient says how many).
 *   - Six groups, the first that fits wins, so they always add up to N:
 *       signed     a Retainer Signed date (whenever it was signed — "signed so far")
 *       retain     outcome Retain, or a Retainer Sent date, or a direct retainer client
 *       followUp   outcome Follow-Up (the old "Ineligible" label reads as it)
 *       newsletter outcome Newsletter
 *       notWanted  outcome Not Wanted (the old label reads as it)
 *       none       no outcome yet (Webinar is a mark on a lead, never an outcome)
 *   - signedPaid = of the signed ones, how many have a Retainer Paid date. signedRate = the
 *     signed share of N in percent, only on a base of OUTCOME_RATE_MIN or more (else null).
 * Time passed is not attendance, and the outcome is the record's outcome as it is now.
 */

'use strict';

const { torontoWallClock } = require('../utils/torontoTime');
const consultPayment = require('./consultPaymentService');
const directConsult = require('../utils/directConsult');

function consultFeeDollars() {
  try { return (Number(require('./bookingService').CONSULT_FEE_CENTS) || 20000) / 100; }
  catch (_) { return 200; }
}

/**
 * 'YYYY-MM' — the TORONTO month — from an ISO instant (a lead's createdAt: an
 * evening lead is the next day in UTC), a 'YYYY-MM-DD' date or a
 * 'YYYY-MM-DD HH:MM' slot (both already Toronto); '' if unparseable.
 */
function monthKey(dateStr) {
  const m = torontoWallClock(dateStr).match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : '';
}
function feeToNum(v) { const n = parseFloat(String(v || '').replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : 0; }

/** 'YYYY-MM-DD' — the TORONTO day of the same values monthKey reads; '' when no real calendar day can be read. */
function dayKey(dateStr) {
  const d = torontoWallClock(dateStr).slice(0, 10);
  return consultPayment.isRealDay(d) ? d : '';
}

const MAX_PERIOD_DAYS = 366;   // a whole leap year, both ends counted
/**
 * A from–to period, checked. PURE. Both are needed, each a real day written 'YYYY-MM-DD',
 * from on or before to, at most MAX_PERIOD_DAYS days with both ends counted.
 * @returns {{from: string, to: string}|{error: string}}  the reason is in plain words (the route answers 400 with it)
 */
function readPeriod(from, to) {
  const txt = (v) => (typeof v === 'string' ? v.trim() : '');
  const f = txt(from), t = txt(to);
  if (!f || !t) return { error: 'Both from and to are needed, each as YYYY-MM-DD.' };
  if (!consultPayment.isRealDay(f) || !consultPayment.isRealDay(t)) return { error: 'from and to must be real dates written YYYY-MM-DD.' };
  if (f > t) return { error: 'from must not be after to.' };
  const days = Math.round((Date.parse(`${t}T00:00:00Z`) - Date.parse(`${f}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_PERIOD_DAYS) return { error: `A period can be at most ${MAX_PERIOD_DAYS} days.` };
  return { from: f, to: t };
}

/** Temporary- vs permanent-resident from the case type, via the annex catalogue group. */
function trPrOf(caseType) {
  const t = String(caseType || '').trim(); if (!t) return null;
  try {
    const { pickAnnex } = require('./retainerPlanService');
    const { byCode } = require('../../config/annexCatalogue');
    const a = pickAnnex(t, '');
    const grp = a && a.code ? (byCode(a.code) || {}).group : null;
    return grp === 'permanent' ? 'PR' : grp === 'temporary' ? 'TR' : null;
  } catch (_) { return null; }
}
function isExistingClient(lead) {
  // NOTE: misses "Previous client with completed or inactive application" — fixed in step 6
  // (changing it now would move the months already reported). Direct rows are checked first.
  return /exist|return|prior|current/i.test(lead.relationshipWithTdot || '') || !!String(lead.existingFileType || '').trim();
}
/** 'YYYY-MM-DD HH:MM' in Toronto for an instant (ms or Date). */
function nowWall(now) { return torontoWallClock(new Date(now).toISOString()); }

/**
 * Is this booking a real one? (not a hold still running, not an abandoned hold)
 * A row that was paid (Square / staff-recorded) or whose consultation was held IS a booking,
 * whatever the status still says (a missed webhook leaves 'Slot Held'; a late payment after the
 * hold ran out leaves 'Abandoned') — the same signs leadStatusService reads. A 'Slot Held' whose
 * Slot Held Until has passed is a dead hold: abandoned, not running.
 */
function bookingKind(l, now = Date.now()) {
  const s = (v) => String(v || '').trim();
  const st = s(l.bookingStatus);
  if (st !== 'Abandoned' && st !== 'Slot Held') return 'booked';
  let paid = false;
  try { paid = !!consultPayment.paidState(l).paid; } catch (_) { /* unreadable: not paid */ }
  if (paid || s(l.squareConsultTxnId) || s(l.consultPayment) || s(l.consultationHeld)) return 'booked';
  if (st === 'Abandoned') return 'abandoned';
  const until = Date.parse(s(l.slotHeldUntil));
  if (Number.isFinite(until) && until <= now) return 'abandoned';
  return 'held';
}

function inc(o, k) { o[k] = (o[k] || 0) + 1; }

// The outcome bar (round 3 step 2).
const OUTCOME_RATE_MIN = 5;   // a rate is shown only on a base of this many or more
// The office's own test records, by name — the same words as the attention list's rule
// (needsAttentionService TEST_NAME_RE; test/reportOutcomeBar.test.js keeps the two the same).
const TEST_NAME_RE = /\btest client\b|\be2e\b/i;
const isTestNamed = (l) => TEST_NAME_RE.test(String(l.fullName || '')) || TEST_NAME_RE.test(String(l.name || ''));
/**
 * Which of the six groups a consultation is in — the first that fits wins. PURE.
 * @returns {'signed'|'retain'|'followUp'|'newsletter'|'notWanted'|'none'}
 */
function outcomeGroup(l) {
  const outcomes = require('../../config/outcomes');
  const { isDirectClient } = require('../utils/directClient');
  if (monthKey(l.retainerSigned)) return 'signed';
  const o = outcomes.canonicalOutcome(l.outcome);   // old labels read as their new meaning; Webinar and unknown text read as blank
  if (o === outcomes.OUTCOME_RETAIN || monthKey(l.retainerSent) || isDirectClient(l)) return 'retain';
  if (o === outcomes.OUTCOME_FOLLOW_UP) return 'followUp';
  if (o === outcomes.OUTCOME_NEWSLETTER) return 'newsletter';
  if (o === outcomes.OUTCOME_NOT_WANTED) return 'notWanted';
  return 'none';
}
const SOURCE_BLANK = 'Not recorded';   // a lead with no Source / Reference

/** Distinct 'YYYY-MM' present across the KPI dates, newest first — drives the month picker. */
function distinctMonths(leads, now = Date.now()) {
  const cur = nowWall(now).slice(0, 7);   // no future months in the picker
  const set = new Set();
  for (const l of leads) {
    for (const d of [l.bookedSlot, l.consultationHeld, l.retainerSent, l.retainerSigned, l.retainerPaid, l.createdAt]) {
      const mk = monthKey(d); if (mk && mk <= cur) set.add(mk);
    }
  }
  return [...set].sort().reverse();
}

/**
 * Compute the KPI bundle for `month` ('YYYY-MM'), or all-time when month is ''.
 * With opts.from + opts.to ('YYYY-MM-DD', see readPeriod) and no month: for that period, by the Toronto day.
 * PURE — no I/O. `leads` is the parsed Lead Board (leadService.parseItem shape).
 */
function computeKpis(leads = [], month = '', opts = {}) {
  // A from–to period, only when one is asked for. A wrong one throws: it must never be answered as "all time".
  let period = null;
  if (opts.from != null || opts.to != null) {
    if (month) throw new Error('computeKpis: give a month or a from–to period, not both');
    period = readPeriod(opts.from, opts.to);
    if (period.error) throw new Error(`computeKpis: ${period.error}`);
  }
  const fee = consultFeeDollars();
  const nowMs = opts.now == null ? Date.now() : opts.now;
  const nowW = nowWall(nowMs);
  // Has this consultation happened? Its booked time, or (none) its held date, on or before now.
  const happened = (l) => {
    const slot = torontoWallClock(l.bookedSlot).trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(slot)) return slot.slice(0, 16) <= nowW;
    const d = torontoWallClock(l.consultationHeld).slice(0, 10);
    return !!d && d <= nowW.slice(0, 10);
  };
  const inM = period
    ? (d) => { const day = dayKey(d); return !!day && day >= period.from && day <= period.to; }
    : (d) => { const mk = monthKey(d); return month ? mk === month : !!mk; };
  // In a period: a date with a readable month the period touches but no readable day — a month counts it, a day window cannot.
  const noDay = (d) => { const mk = monthKey(d); return !!mk && !dayKey(d) && mk >= period.from.slice(0, 7) && mk <= period.to.slice(0, 7); };
  let unreadable = 0;
  const K = {
    month: period ? 'period' : (month || 'all'),
    totalLeads: leads.length,
    consultations: { booked: 0, held: 0, upcoming: 0, abandonedHolds: 0, holdsInProgress: 0, revenue: 0, paidByStaff: 0, waived: 0, virtual: 0, inPerson: 0, phone: 0, newClients: 0, existingClients: 0, byConsultant: {}, byLeadOwner: {} },
    retainers: { sent: 0, signed: 0, paid: 0, tr: 0, pr: 0, feeValue: 0, byConsultant: {} },
    funnel: { leads: 0, booked: 0, consulted: 0, retained: 0, retainedDirect: 0, signersPaid: 0, paid: 0,
      retainedFrom: { booked: 0, converted: 0, walkIn: 0 },
      // The same leads as funnel.leads, by their Source / Reference (blank = "Not recorded") — always sums to funnel.leads.
      leadsBySource: {} },
  };
  // The outcome bar — only when asked for (opts.outcomes === true); otherwise the answer has no such key.
  const OB = opts.outcomes === true
    ? { base: 0, groups: { signed: 0, retain: 0, followUp: 0, newsletter: 0, notWanted: 0, none: 0 }, signed: 0, signedPaid: 0, signedRate: null, existingClient: 0, noHeldDate: 0, testNamed: 0 }
    : null;
  // Walk-in/referral clients enter at the retainer stage with no booking or
  // consultation — count their retentions separately so booked→retained
  // conversion isn't inflated by retentions that never entered the funnel.
  // Classified by the EXPLICIT tag (createDirectClient's Source Channel), never
  // by missing booking data — inference would silently reclassify historical
  // leads whose booking fields simply weren't stamped.
  const { isDirectClient: isDirect, shownSource } = require('../utils/directClient');   // the marker column, or the old "Direct Retainer" source
  for (const l of leads) {
    // A direct consultation (step 2): its kind — 'New' / 'Follow-up' / 'Existing client', or ''
    // (not one, or no kind readable). Only Follow-up and Existing client stay out of the funnel.
    const dcKind = directConsult.isDirectConsult(l) ? directConsult.kindOf(l) : '';
    const inFunnel = dcKind !== 'Follow-up' && dcKind !== directConsult.EXISTING;
    // Direct clients never enter the booking funnel — they'd deflate the
    // booked-from-leads rate. totalLeads still counts them.
    // A lead CONVERTED to a direct retainer was a lead first (Faran 2026-10-15): it still counts.
    if (inM(l.createdAt) && inFunnel && !(isDirect(l) && !String(l.originalChannel || '').trim())) {
      K.funnel.leads++;
      // The old "Direct Retainer" marker in Source / Reference is not a source: a lead converted before
      // 2026-11-04 keeps its real one in Original Channel (review 2026-11-10).
      inc(K.funnel.leadsBySource, shownSource(l) || String(l.originalChannel || '').trim() || SOURCE_BLANK);
    }
    const ps = consultPayment.paidState(l);
    const bk = bookingKind(l, nowMs);
    // One record counts once, however many of its dates cannot be placed. The dates are the ones the figures below are
    // counted by (a staff-recorded payment's own day only when there is no booked time, as below).
    if (period && [l.createdAt, l.bookedSlot, l.consultationHeld, l.retainerSent, l.retainerSigned, l.retainerPaid, l.bookedSlot ? '' : ps.on].some(noDay)) unreadable++;
    if (inM(l.bookedSlot) && bk === 'abandoned') K.consultations.abandonedHolds++;
    if (inM(l.bookedSlot) && bk === 'held') K.consultations.holdsInProgress++;
    if (inM(l.bookedSlot) && bk === 'booked') {
      K.consultations.booked++;           // every consultation, direct ones too
      if (inFunnel) K.funnel.booked++;     // the funnel: not a follow-up or an existing client's own file
      inc(K.consultations.byConsultant, l.assignedConsultant || 'Unassigned');
      inc(K.consultations.byLeadOwner, l.leadOwner || 'Unattributed');
      if (/person/i.test(l.meetingType || '')) K.consultations.inPerson++;
      else if (/phone/i.test(l.meetingType || '')) K.consultations.phone++;
      else if (String(l.meetingType || '').trim()) K.consultations.virtual++;
      if (dcKind === directConsult.EXISTING || isExistingClient(l)) K.consultations.existingClients++; else K.consultations.newClients++;
      if (ps.paid === 'app') {
        // Per-lead fee (the booking-page duration choice) when recorded; the
        // flat env fee covers legacy leads booked before per-duration pricing.
        let f = fee;
        try {
          const o = JSON.parse(l.consultOption || '');
          if (o && Number.isFinite(o.feeCents)) f = o.feeCents / 100;
        } catch (_) { /* legacy lead */ }
        K.consultations.revenue += f;
      }
    }
    // A fee recorded by staff (cash / e-transfer / invoice / other, the fee before
    // HST as entered; waived = nothing) counts in the consultation's month — or, for
    // a consultation with no booked time (the page's "No date" list: hand-booked
    // consults, exactly the ones paid outside the app), in the month it was received
    // (review 2026-10-15: those were never counted at all).
    if (ps.paid && ps.paid !== 'app' && bk === 'booked' && inM(l.bookedSlot || ps.on)) {
      if (ps.paid === 'waived') K.consultations.waived++;
      else { K.consultations.paidByStaff++; if (ps.paidCents != null) K.consultations.revenue += ps.paidCents / 100; }
    }
    // Consulted: held (date in the month) and its time has passed. Upcoming: a confirmed booking
    // whose time is still ahead — counted in its booked month (Consultation Held is normally blank
    // before the meeting), or the held month when there is no booked time.
    if (bk === 'booked') {
      if (happened(l)) {
        if (inM(l.consultationHeld)) { K.consultations.held++; if (inFunnel) K.funnel.consulted++; }
      } else if (inM(l.bookedSlot || l.consultationHeld)) K.consultations.upcoming++;
    }
    // The outcome bar: a real booking, its time passed, counted on its consultation day — the booked time's day, or
    // the held date when no booked time can be read (so a new booking is never placed by an old held date).
    const slotDay = OB ? dayKey(l.bookedSlot) : '', slotKey = OB ? (slotDay || monthKey(l.bookedSlot)) : '';
    // A booked time typed by hand without a readable hour ("2026-12-20"): happened() then goes by the held date, which
    // can be an earlier meeting's. So the booked day (or, with no readable day, its month) must itself have come.
    const slotCame = !slotKey || slotKey <= nowW.slice(0, slotKey.length);
    // In a from–to period a booked time with a month but no readable day cannot be placed on a day: the held date
    // places it there, as the "Consultations held" card does. A month still goes by the booked month.
    const obDay = !slotKey || (period && !slotDay && dayKey(l.consultationHeld)) ? l.consultationHeld : l.bookedSlot;
    if (OB && bk === 'booked' && happened(l) && slotCame && inM(obDay)) {
      if (isTestNamed(l)) OB.testNamed++;                               // the office's own test records: left out
      else if (dcKind === directConsult.EXISTING) OB.existingClient++;   // about a current file, no outcome to set: left out, said beside the bar
      else {
        OB.base++;
        const g = outcomeGroup(l);
        OB.groups[g]++;
        if (g === 'signed' && monthKey(l.retainerPaid)) OB.signedPaid++;
        if (!monthKey(l.consultationHeld)) OB.noHeldDate++;             // the "Consultations held" card needs a held date
      }
    }
    if (inM(l.retainerSent)) K.retainers.sent++;
    if (inM(l.retainerSigned)) {
      K.retainers.signed++;
      K.funnel.retained++;   // every signed retainer, walk-ins included
      if (!isDirect(l)) K.funnel.retainedFrom.booked++;
      else { K.funnel.retainedDirect++; if (String(l.originalChannel || '').trim()) K.funnel.retainedFrom.converted++; else K.funnel.retainedFrom.walkIn++; }
      if (String(l.retainerPaid || '').trim() && monthKey(l.retainerPaid)) K.funnel.signersPaid++;
      K.retainers.feeValue += feeToNum(l.retainerFee);
      const t = trPrOf(l.confirmedCaseType || l.caseTypeInterest);
      if (t === 'TR') K.retainers.tr++; else if (t === 'PR') K.retainers.pr++;
      inc(K.retainers.byConsultant, l.assignedConsultant || 'Unassigned');
    }
    if (inM(l.retainerPaid)) { K.retainers.paid++; K.funnel.paid++; }
  }
  K.consultations.revenue = Math.round(K.consultations.revenue * 100) / 100;
  K.retainers.feeValue = Math.round(K.retainers.feeValue * 100) / 100;
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  K.funnel.rates = {
    bookedFromLeads: pct(K.funnel.booked, K.funnel.leads),
    // Retained from a booked consultation over booked — walk-ins and converted leads are
    // left out so a month with walk-ins can't show >100% conversion.
    retainedFromBooked: pct(K.funnel.retainedFrom.booked, K.funnel.booked),
    // Of this month's signers, how many have paid (same group on both sides: never >100%).
    paidOfSigners: pct(K.funnel.signersPaid, K.funnel.retained),
  };
  if (OB) {
    OB.signed = OB.groups.signed;
    OB.signedRate = OB.base >= OUTCOME_RATE_MIN ? pct(OB.signed, OB.base) : null;   // no rate on a handful
    K.outcomes = OB;
  }
  if (period) K.period = { from: period.from, to: period.to, unreadable };
  return K;
}

/** The `count` calendar months ending at the Toronto month of `now`, oldest first: ['YYYY-MM', …]. Never a future month. */
function lastMonths(count = 12, now = Date.now()) {
  const cur = nowWall(now).slice(0, 7);
  let y = Number(cur.slice(0, 4)), m = Number(cur.slice(5, 7));
  const n = Math.max(1, Math.min(60, Math.floor(Number(count)) || 12));
  const out = [];
  for (let i = 0; i < n; i++) {
    out.unshift(`${y}-${String(m).padStart(2, '0')}`);
    m--; if (m === 0) { m = 12; y--; }
  }
  return out;
}

/** One month's chart numbers, READ from a computeKpis bundle — the only place the chart's numbers are picked. */
function trendPoint(K) {
  return {
    month: K.month,
    leads: K.funnel.leads,
    booked: K.funnel.booked,                 // confirmed bookings only (the funnel's "Booked")
    consulted: K.funnel.consulted,           // consultations that have happened
    retained: K.funnel.retained,             // every signed retainer
    retainedFrom: { ...K.funnel.retainedFrom },   // booked consultation / converted lead / walk-in
    paidThisMonth: K.funnel.paid,
    abandonedHolds: K.consultations.abandonedHolds,
    consultationsBooked: K.consultations.booked,   // every confirmed consultation (follow-ups too) — the "Consultations booked" card
    consultationsHeld: K.consultations.held,
  };
}

/**
 * The reporting charts' data. PURE — every number comes out of computeKpis for that month
 * (one set of counting rules: a chart can never disagree with the cards).
 *   trend:     one point per calendar month for the last `months` (default 12) Toronto months,
 *              oldest first, ending at the month of `now` — never a future month.
 *   breakdown: for `month` ('YYYY-MM'; default the current month; a future or unreadable one
 *              falls back to the current month): leads by source, consultations by consultant,
 *              retainers signed by consultant, TR vs PR.
 */
function computeTrend(leads = [], opts = {}) {
  const now = opts.now == null ? Date.now() : opts.now;
  const list = lastMonths(opts.months == null ? 12 : opts.months, now);
  const cur = list[list.length - 1];
  const byMonth = new Map(list.map((mk) => [mk, computeKpis(leads, mk, { now })]));
  let sel = /^\d{4}-\d{2}$/.test(String(opts.month || '')) ? String(opts.month) : cur;
  if (sel > cur) sel = cur;
  const S = byMonth.get(sel) || computeKpis(leads, sel, { now });
  const signed = S.retainers.signed;
  return {
    months: list,
    trend: list.map((mk) => trendPoint(byMonth.get(mk))),
    breakdown: {
      month: sel,
      leads: S.funnel.leads,
      leadsBySource: { ...S.funnel.leadsBySource },
      consultationsByConsultant: { ...S.consultations.byConsultant },
      retainersSignedByConsultant: { ...S.retainers.byConsultant },
      trPr: { tr: S.retainers.tr, pr: S.retainers.pr, unclassified: Math.max(0, signed - S.retainers.tr - S.retainers.pr) },
    },
  };
}

// The shared Lead Board snapshot (leadSnapshot): one cached copy for every list
// page and the KPIs, refreshed in the background — the KPIs no longer page the
// whole board on their own.
async function loadLeads() { return require('./leadSnapshot').leads(); }

/**
 * Fetch (cached) + compute. Returns the KPI bundle plus the months that have data.
 * `period` ({ from, to } — only the /api/kpis route passes one, and only with REPORTS part "periods" on) answers
 * for those days instead of a month; left out, everything is as before. The same shared copy either way: no extra read.
 * `more` ({ outcomes: true } — only the route passes it, and only with REPORTS part "outcomes" on) adds the outcome bar's
 * block, counted from the same copy; left out, the answer is as before.
 */
async function getKpis(month = '', period = null, more = null) {
  const leads = await loadLeads();
  const now = Date.now();
  const opts = period ? { now, from: period.from, to: period.to } : { now };
  if (more && more.outcomes === true) opts.outcomes = true;   // the outcome bar: only the route asks, with REPORTS part "outcomes" on
  return { ...computeKpis(leads, period ? '' : month, opts), months: distinctMonths(leads, now) };
}

/** The charts' data from the SAME shared snapshot as getKpis — no board read of its own, and never Square. */
async function getTrend(month = '', months = 12) {
  const leads = await loadLeads();
  return computeTrend(leads, { month, months, now: Date.now() });
}

module.exports = { getKpis, getTrend, computeKpis, computeTrend, trendPoint, lastMonths, distinctMonths, monthKey, dayKey, readPeriod, MAX_PERIOD_DAYS, trPrOf, bookingKind, SOURCE_BLANK, outcomeGroup, OUTCOME_RATE_MIN, TEST_NAME_RE };
