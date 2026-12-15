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
 * cash / e-transfer / invoice / other; waived counts separately, adds nothing) —
 * plus the fee of a CANCELLED consultation that was paid on the booking page, for as
 * long as Square has not refunded it (cancelledKept below; the rule is under COUNTING RULES);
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
 *     A CANCELLED consultation (Booking Status "Cancelled") is none of the three: not a
 *     booking, not a hold, not an abandoned hold — and no "cancelled" number is reported.
 *     Its MONEY is another matter (Faran 2026-12-15): when it was paid on the booking page
 *     (a real Square payment id in squareConsultTxnId — not the free booking's word), its
 *     fee STAYS in the consultation revenue, in the period of its booked time, until Square
 *     says the payment was refunded. A part refund takes the same share of the fee out
 *     (refunded ÷ paid, both with HST — the fee on the record is before HST, so a share is
 *     used, never a subtraction). The refund is read from the record alone
 *     (consultOption.refund = { cents, of }, written by consultRefundService after it asked
 *     Square): no Square call is ever made from this file. A fact that is missing or cannot
 *     be read means "not refunded". And the money counts ONCE: when the client is booked
 *     again and that new "＋ Direct consultation" row is recorded "Paid in Square" (same
 *     email or phone; added within 90 days of the cancelled time, before or after, and
 *     not before the cancelled record itself was made; of two cancelled payments of one
 *     person the one nearest to the day the new row was added is the one taken over), the
 *     cancelled row counts nothing and the money counts on the new row only, as that row
 *     always did. A fee staff recorded on a cancelled row (cash, e-transfer, …) stays out,
 *     as before: there is no Square payment to ask about.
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
 *
 * THE BREAKDOWNS (round 3 step 5 — small lists under the cards; switch REPORTS part "breakdowns", decided
 * by the route, never here): computeKpis(leads, month, { breakdowns: true }) adds K.breakdowns. Left out,
 * nothing changes: the same numbers and the same keys as before. The office's own test records (by name)
 * are left out of every number in the block.
 *   - booked = the real bookings with a booked time in the period (the "Consultations booked" card's rule)
 *     minus the test records (testNamed says how many). The two lists below each add up to it.
 *   - caseTypes: each booked row under the first filled of Confirmed Case Type, Case Type Interest, Service
 *     Required. The BREAKDOWN_TOP most frequent types by name, the rest together as "other" (otherTypes =
 *     how many different types that is), and the rows with none of the three as notRecorded.
 *   - how (how it was booked), the first that fits wins: direct (the Direct consultation marker) · link (an
 *     online payment id from the booking link) · staff (a fee recorded by staff: cash, e-transfer, paid in Square, invoice,
 *     other, waived) · other (the rest: set in Monday, and a free booking — its payment id is the word
 *     "free-config", not a payment).
 *   - sent: rows with a Retainer Sent date in the period; signedSoFar = of those, how many have a Retainer
 *     Signed date (whenever); signedNoSent = rows SIGNED in the period with no readable Sent date. The Sent
 *     date is the latest send: an agreement sent again counts in the later period.
 *   - deadlines: leads whose website-form deadline (Deadline Date — the client's own answer) is from today
 *     to DEADLINE_DAYS days ahead, not signed (no Retainer Signed date, and not marked Retained — a client signed
 *     outside the app has no date but is off the Leads list), not Not Wanted. Counted from NOW, whatever the
 *     period — it is a look ahead, not a figure of the period. Not a full deadline list. With opts.closedOut (B-close,
 *     asked by the route only while closing is on) leads closed in the Lead plan are left out too, and the block says so.
 *   - The "New / existing" card, ONLY with this option: a "Previous client…" relationship counts as existing
 *     (the older rule misses that label). existingRule.previousClients says how many rows that moved. Without
 *     the option the card is counted exactly as it always was.
 *
 * THE PROCESS CHECKS (round 3 step 7 — the "Process checks" card; switch REPORTS part "checks", decided by the
 * route, never here): computeKpis(leads, month, { checks: true, checkFacts }) adds K.checks. Left out, nothing
 * changes: the same numbers and the same keys as before. Open-now COUNTS, counted from NOW whatever the period —
 * never a name or a record id. The office's own test records (by name) are left out.
 *   - waiting (waiting for an outcome): on the Consultations list (the lists' rule: Booked, no retainer under way,
 *     not retained), no outcome (the Outcome cell is blank, the Needs outcome tab's own test — a label typed by hand in
 *     Monday is an outcome there, so it is one here), not a direct "Existing client" consultation, and its consultation day passed
 *     WAITING_WORKING_DAYS full working days ago (Mon–Fri, holidays unknown — the attention list's own way of
 *     counting working days): a Monday consultation counts from Thursday, a Friday one from Wednesday. The
 *     "Needs outcome" tab counts from the next day, so its number is higher.
 *   - followUps: NOT counted here. The numbers the attention list's last check left (checkFacts.followUps —
 *     getKpis reads them from memory, it never starts a check): due, with the check's time. No check yet, or a
 *     check that could not read the client records: due is null, never a 0 that would read as "none".
 *   - followUpNoDate: in the answer ONLY when checkFacts.followUpNeedsDate is true (FOLLOWUP_DATE_REQUIRED on).
 *   - package (consultations of the last PACKAGE_DAYS days — today and the PACKAGE_DAYS - 1 days before it — whose
 *     time has passed): by consultReady's word —
 *     notFinished (the agreement was sent; not signed, or the form is not in) · notSent · ready · notAsked (staff
 *     chose not to send it). Payment is not part of it. The word is the lead history recorder's meeting-time
 *     stamp for that very slot when checkFacts.meeting holds one (atMeeting), else the record as it is now (asNow).
 *
 * THE PER-CONSULTANT TABLE (round 3 step 6 — listed viewers only; switch REPORT_CONSULTANTS, decided by its own
 * route outside /api, never here and never by /api/kpis): computeKpis(leads, month, { consultants: true }) adds
 * K.consultants. Left out, nothing changes: the same numbers and the same keys as before. It is the OUTCOME BAR's
 * own base, grouped by the Assigned Consultant on the record now (blank = "Unassigned") — the same test in the
 * same place of the loop, the same outcomeGroup(), the same rows left out (test records, direct "Existing client"
 * consultations). Only the two consultants the routing list names (config/consultantRouting CONSULTANTS) get a row
 * of their own. EVERY other name on a record — a manager, a name typed by hand, a consultant's name spelled another
 * way (the match is exact, as the routing list writes it) — is counted in ONE row, "Others", and the name itself is
 * never in the answer (Faran 2026-12-07). Rows: the two consultants by name (never by rate), then "Others" (only
 * when it has something), then "Unassigned":
 *     booked           a real booking whose consultation day is in the period, its time passed or still ahead
 *     timePassed       of those, the ones whose time has passed — these add up to the bar's N
 *     outcomeRecorded  of timePassed, every group but "none" — adds up to N minus the bar's "No outcome yet"
 *     signed           of timePassed, the "signed" group — adds up to the bar's Signed
 *     signedRate       signed of timePassed in percent — ONLY for a consultant the routing list names (an RCIC:
 *                      config/consultantRouting CONSULTANTS) and only on CONSULTANT_RATE_MIN or more; else null.
 *                      "Others" and "Unassigned" never get one.
 * No money in it. totals = the sums of the four columns.
 *
 * THE FEE NOTE (round 3 step 8 — the weekly email only; no page asks for it): computeKpis(leads, month,
 * { feeNotes: true }) adds K.feeNotes = { flatEstimate }. Left out, nothing changes: the same numbers and the same
 * keys as before. flatEstimate = how many of the booking-link payments counted in consultations.revenue had no fee
 * on the record, so the flat fee stood in for it (the "legacy lead" branch below) — counted in the same place of
 * the loop as the revenue itself, so the two can never disagree. A kept cancelled fee (COUNTING RULES) with no fee
 * on the record counts too — it is in the revenue the same way.
 *
 * ONE CONSULTANT ONLY (round 3 step 8 — the weekly email only; no page asks for it): computeKpis(leads, month,
 * { outcomes: true, oneConsultant: true }) adds K.oneConsultant — true or false, nothing else. Left out (or asked
 * without the outcome bar), nothing changes: the same numbers and the same keys as before. True = the rows of the
 * OUTCOME BAR's base that NAME a consultant all name the same ONE consultant — also when other rows of the base
 * name nobody (5 with one consultant and 1 with nobody is a yes; so is 1 with a consultant and 5 with nobody).
 * False = two or more different names, or no row that names anyone. The base is the bar's own
 * (counted in the same place of the loop, so the two can never disagree). It goes by what is typed on the record —
 * not by the table's row labels, where two different names can both be "Others" — compared by its letters and
 * digits alone (consultantNameKey below): capitals, spacing, a full stop, a hyphen, an accent or a character that
 * cannot be seen do not make a second name. A shorter or longer name (a first name alone, an initial) IS another
 * name: who is meant is never guessed. A row with no consultant is with nobody — an empty cell, a dash, or the
 * page's own word "Unassigned" typed by hand: it is no second name, so it does not bring the percentage back
 * beside one name; all blank is nobody's rate and stays a no. The names stay inside the loop; only the yes/no
 * comes out. Why: a "signed" share on such a base would be one person's own rate, or close enough to it to be
 * read as theirs (Faran 2026-12-07; the mixed case — one name beside blanks — is his answer A of the same day).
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
/**
 * The missed label, for the breakdowns only (round 3 step 5): a row the rule above calls new whose relationship
 * says "Previous client…". With REPORTS part "breakdowns" on such a row counts as existing; with it off this
 * is never asked, so the card stays as it was.
 */
function isPreviousClient(lead) {
  return !isExistingClient(lead) && /previous/i.test(lead.relationshipWithTdot || '');
}
// ─── A cancelled consultation's fee: kept until it is refunded, counted once ─────────────────────

const FREE_BOOKING_WORD = 'free-config';   // = FREE_BOOKING_ID below: what a free booking leaves in the payment-id cell
// A rebook row is looked for among the rows ADDED from 90 days before the cancelled consultation's day to 90 days
// after it (both ends in), and never before the cancelled record itself was made. The early end is wide on
// purpose: staff can set "Cancelled" by hand days ahead (the client asks to move the time) and add the new time
// at once — the app's own cancel is never earlier than 24 hours before the time, a cancel by hand has no such
// limit, and the record does not say when it was cancelled. 90 days is more than the 12 weeks a client can book
// ahead. A cancelled record whose own "made on" day cannot be read keeps the narrow start: 1 day before.
const REBOOK_FROM_DAYS = -90;
const REBOOK_FROM_DAYS_UNDATED = -1;
const REBOOK_TO_DAYS = 90;

/**
 * The refund Square reported for this record's booking-page payment: { cents, of } — refunded so far and the
 * payment's own amount, both in cents WITH HST — or null when there is none or it cannot be read (then nothing
 * counts as refunded). PURE; never throws.
 */
function refundFactOf(lead) {
  try {
    const o = JSON.parse(String((lead && lead.consultOption) || ''));
    const r = o && typeof o === 'object' && !Array.isArray(o) ? o.refund : null;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    if (!Number.isInteger(r.of) || r.of <= 0 || !Number.isInteger(r.cents) || r.cents < 0) return null;
    return { cents: r.cents, of: r.of };
  } catch (_) { return null; }
}

/** Email and phone to compare two rows by: from the shared copy's hidden contact when it is there, else the row's own. */
function contactKeys(lead, CONTACT) {
  const c = (CONTACT && lead && lead[CONTACT]) || null;
  const email = String((c && c.email) || (lead && lead.email) || '').trim().toLowerCase();
  let phone = String((c && c.phone) || (lead && lead.phone) || '').replace(/\D/g, '');
  if (phone.length === 11 && phone[0] === '1') phone = phone.slice(1);
  if (phone.length < 7) phone = '';
  return { email, phone };
}
const dayNumber = (day) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN; };

/**
 * What each CANCELLED consultation that was paid on the booking page still adds to the consultation revenue.
 * PURE — no I/O, never throws. → Map<lead object, { dollars, flat, takenOver }>:
 *   dollars    the fee (before HST) that still counts: the whole fee, the share not refunded, or 0
 *   flat       no fee on the record — the flat fee stood in for it
 *   takenOver  the client was booked again and that row is recorded "Paid in Square": the money counts there
 * With no such row in the list (every list before the first cancel) the Map is empty and nothing else is done.
 */
function cancelledKept(leads = [], flatFeeDollars = consultFeeDollars(), now = Date.now()) {
  const out = new Map();
  const s = (v) => String(v == null ? '' : v).trim();
  const list = Array.isArray(leads) ? leads : [];
  const rows = list.filter((l) => {
    if (!l || s(l.bookingStatus) !== 'Cancelled') return false;
    const txn = s(l.squareConsultTxnId);
    return !!txn && txn !== FREE_BOOKING_WORD;
  });
  if (!rows.length) return out;
  for (const l of rows) {
    // the same two branches as a booked row: the fee on the record, else the flat fee
    let dollars = Number(flatFeeDollars) || 0, flat = true;
    try {
      const o = JSON.parse(l.consultOption || '');
      if (o && Number.isFinite(o.feeCents)) { dollars = o.feeCents / 100; flat = false; }
    } catch (_) { /* legacy lead, or a text that is not JSON: the flat fee, nothing refunded */ }
    const r = refundFactOf(l);
    if (r) dollars = r.cents >= r.of ? 0 : Math.round(dollars * 100 * (r.of - r.cents) / r.of) / 100;
    out.set(l, { dollars, flat, takenOver: false });
  }
  // Booked again and recorded "Paid in Square": the same money, counted on the new row only.
  const mine = new Set(rows);
  const news = [];
  for (const n of list) {
    try {
      if (!n || mine.has(n) || !directConsult.isDirectConsult(n) || bookingKind(n, now) !== 'booked') continue;
      const ps = consultPayment.paidState(n);
      if (ps.paid !== 'square' || !(ps.paidCents > 0)) continue;
      const day = dayKey(n.createdAt);
      if (day) news.push({ n, day: dayNumber(day), at: Date.parse(n.createdAt) || 0 });
    } catch (_) { /* a row that cannot be read takes nothing over */ }
  }
  if (!news.length) return out;
  let CONTACT = null;
  try { CONTACT = require('./leadSnapshot').CONTACT; } catch (_) { /* no shared copy here: the rows' own email / phone */ }
  for (const x of news) x.who = contactKeys(x.n, CONTACT);
  news.sort((a, b) => a.at - b.at || s(a.n.id).localeCompare(s(b.n.id)));
  // The cancelled rows that still count something, each with its day, the first day a rebook row may be from, and who.
  const open = [];
  for (const c of rows) {
    if (!(out.get(c).dollars > 0)) continue;
    const cDay = dayNumber(dayKey(c.bookedSlot));
    if (!Number.isFinite(cDay)) continue;                           // no readable booked day: never taken over
    const made = dayNumber(dayKey(c.createdAt));
    const from = Number.isFinite(made) ? Math.max(made, cDay + REBOOK_FROM_DAYS) : cDay + REBOOK_FROM_DAYS_UNDATED;
    open.push({ c, cDay, from, to: cDay + REBOOK_TO_DAYS, who: contactKeys(c, CONTACT) });
  }
  // Each new row (in the order they were added) takes over ONE cancelled row of the same person: the one whose
  // consultation day is NEAREST to the day the new row was added — so with two cancelled payments of one person
  // the fee leaves the month it was rebooked from, not an older one. Same distance: the earlier time, then the id.
  const taken = new Set();
  for (const x of news) {
    let best = null;
    for (const o of open) {
      if (taken.has(o.c)) continue;
      if (!((o.who.email && o.who.email === x.who.email) || (o.who.phone && o.who.phone === x.who.phone))) continue;
      if (x.day < o.from || x.day > o.to) continue;
      const far = Math.abs(x.day - o.cDay);
      if (!best || far < best.far
        || (far === best.far && (s(o.c.bookedSlot).localeCompare(s(best.o.c.bookedSlot)) || s(o.c.id).localeCompare(s(best.o.c.id))) < 0)) best = { o, far };
    }
    if (!best) continue;
    taken.add(best.o.c);
    out.set(best.o.c, { dollars: 0, flat: out.get(best.o.c).flat, takenOver: true });
  }
  return out;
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
  if (st === 'Cancelled') return 'cancelled';   // a cancelled consultation is no booking, no hold and no abandoned hold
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

/**
 * Does this row count as a LEAD in the funnel ("New leads")? The rule computeKpis counts funnel.leads by (its loop
 * keeps the same test inline — test/leadsGlance.test.js checks the two agree): not a walk-in direct client (one
 * converted from a lead still counts), not a follow-up or existing-client direct consultation. PURE.
 */
function countsAsLead(l) {
  const dcKind = directConsult.isDirectConsult(l) ? directConsult.kindOf(l) : '';
  if (dcKind === 'Follow-up' || dcKind === directConsult.EXISTING) return false;
  const { isDirectClient } = require('../utils/directClient');
  return !(isDirectClient(l) && !String(l.originalChannel || '').trim());
}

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
// The per-consultant table (round 3 step 6).
const CONSULTANT_RATE_MIN = 10;   // a consultant's rate is shown only on this many or more consultations whose time has passed
const CONSULTANT_BLANK = 'Unassigned';   // no Assigned Consultant on the record
const CONSULTANT_OTHERS = 'Others';      // every name that is not one of the routing list's consultants, together — the name is never sent
/**
 * An Assigned Consultant cell made comparable, for the "one consultant only" yes/no and nothing else. The cell is
 * typed text, so the same name must not count as two people because of how it was typed: only its letters and
 * digits are kept — capitals, spacing, punctuation, Latin accents (typed as one character or as two) and characters
 * that cannot be seen (a zero-width space, a soft hyphen) are dropped. '' = nobody: an empty cell, punctuation
 * alone ("-", "?"), or the page's own word for a blank typed by hand. Never part of any answer.
 */
function consultantNameKey(v) {
  const key = String(v == null ? '' : v).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
  return key === CONSULTANT_BLANK.toLowerCase() ? '' : key;
}
// The breakdowns (round 3 step 5).
const BREAKDOWN_TOP = 8;      // case types shown by name; the rest are "Other"
const DEADLINE_DAYS = 30;     // the lead-deadline look-ahead: today and the next 30 days, both ends in
const FREE_BOOKING_ID = 'free-config';   // what a free booking leaves in the payment-id cell (bookingService.confirmSlot) — not a payment
/** How a booked consultation was booked — the first that fits wins. PURE. @returns {'direct'|'link'|'staff'|'other'} */
function bookedHow(l) {
  if (directConsult.isDirectConsult(l)) return 'direct';
  const txn = String((l && l.squareConsultTxnId) || '').trim();
  if (txn && txn !== FREE_BOOKING_ID) return 'link';
  let rec = null;
  try { rec = consultPayment.parseConsultPayment(l); } catch (_) { /* unreadable: no staff record */ }
  return rec ? 'staff' : 'other';
}
/** The case type a booked row is listed under: the first filled of the three cells, '' when none is. */
function caseTypeOf(l) {
  for (const k of ['confirmedCaseType', 'caseTypeInterest', 'serviceRequired']) { const v = String((l && l[k]) || '').trim(); if (v) return v; }
  return '';
}
/** 'YYYY-MM-DD' + n days, as plain calendar arithmetic. */
function addDays(day, n) { return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10); }
const SOURCE_BLANK = 'Not recorded';   // a lead with no Source / Reference
// The process checks (round 3 step 7).
const WAITING_WORKING_DAYS = 2;   // "Waiting for an outcome" starts after this many full working days
const PACKAGE_DAYS = 7;           // "Package not complete" looks at the consultations of the last 7 days: today and the 6 before it
/**
 * 'YYYY-MM-DD' + n working days (Mon–Fri; holidays are not known). PURE. The same counting as the attention
 * list's paidUnsignedGraceEnd (test/reportProcessChecks.test.js keeps the two the same).
 */
function addWorkingDays(day, n) {
  let d = Date.parse(`${day}T12:00:00Z`), left = n;
  while (left > 0) { d += 86400000; const wd = new Date(d).getUTCDay(); if (wd !== 0 && wd !== 6) left--; }
  return new Date(d).toISOString().slice(0, 10);
}
/**
 * Still at the consultation stage? PURE. The lists' own rule (consultantPortalService.classifyLead === 'consultation':
 * Booked, not retained, no retainer under way, not a direct retainer client, outcome not Retain), written out here so
 * this file stays free of that large module — test/reportProcessChecks.test.js keeps the two the same.
 */
function atConsultationStage(l) {
  const s = (v) => String(v == null ? '' : v).trim();
  if (s(l.conversionStatus) === 'Retained') return false;
  if (require('../utils/directClient').isDirectClient(l) || s(l.retainerSent) || s(l.retainerSigned) || s(l.retainerPaid) || s(l.outcome) === 'Retain') return false;
  return s(l.bookingStatus) === 'Booked';
}
/** A count handed in from outside: a whole number, never below 0; anything else is 0. */
function countOf(v) { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; }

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
  const kept = cancelledKept(leads, fee, nowMs);   // empty unless a cancelled consultation was paid on the booking page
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
  // The breakdowns — only when asked for (opts.breakdowns === true); otherwise the answer has no such key and the
  // "New / existing" card is counted by the older rule alone.
  const BD = opts.breakdowns === true
    ? { booked: 0, testNamed: 0, types: new Map(), how: { direct: 0, link: 0, staff: 0, other: 0 }, previousClients: 0,
      sent: { sent: 0, signedSoFar: 0, signedNoSent: 0 }, deadlines: 0 }
    : null;
  // The per-consultant table — only when asked for (opts.consultants === true); otherwise the answer has no such key.
  const PC = opts.consultants === true ? new Map() : null;   // row label (a routing-list consultant, "Others" or "Unassigned") → its four counts
  // The names the routing list writes — the only names that may be a row label. Asked for only with the table.
  const PC_NAMES = PC ? new Set(Object.values(require('../../config/consultantRouting').CONSULTANTS).map((c) => c.name)) : null;
  const today = nowW.slice(0, 10), deadlineTo = BD ? addDays(today, DEADLINE_DAYS) : '';
  // The process checks — only when asked for (opts.checks === true); otherwise the answer has no such key.
  const CK = opts.checks === true
    ? { waiting: 0, pkg: { base: 0, notFinished: 0, notSent: 0, ready: 0, notAsked: 0, atMeeting: 0, asNow: 0 } }
    : null;
  // The fee note — only when asked for (opts.feeNotes === true); otherwise the answer has no such key.
  const FN = opts.feeNotes === true ? { flatEstimate: 0 } : null;
  // "One consultant only" — only when asked for, with the outcome bar (opts.oneConsultant === true); otherwise the
  // answer has no such key. The names typed on the bar's rows are kept here and nowhere else: never in the answer.
  const ONE = OB && opts.oneConsultant === true ? { names: new Set() } : null;
  const facts = CK && opts.checkFacts && typeof opts.checkFacts === 'object' ? opts.checkFacts : {};
  // The recorder's meeting-time stamps, when some were handed in: Map<'<lead id>|<slot>', consultReady word>.
  const stamps = CK && facts.meeting && facts.meeting.stamps instanceof Map ? facts.meeting.stamps : null;
  const pkgFrom = CK ? addDays(today, -(PACKAGE_DAYS - 1)) : '';   // 7 days with today — not 8
  const ckTools = CK ? {
    consultOutcomeText: require('../../config/outcomes').consultOutcomeText,   // the Outcome cell as the Consultations list is sent it
    consultReady: require('../utils/consultReady'),
    cleanSlot: require('./leadHistoryService').cleanSlot,               // the slot exactly as the recorder writes it (the stamps' key)
  } : null;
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
    if (inM(l.createdAt) && inFunnel && !(isDirect(l) && !String(l.originalChannel || '').trim())) {   // = countsAsLead(l) — keep the two the same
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
      // With the breakdowns on, a "Previous client…" counts as existing too (and is counted, so the card can say so).
      const previous = !!BD && dcKind !== directConsult.EXISTING && isPreviousClient(l);
      if (previous) BD.previousClients++;
      if (dcKind === directConsult.EXISTING || isExistingClient(l) || previous) K.consultations.existingClients++; else K.consultations.newClients++;
      if (BD) {
        if (isTestNamed(l)) BD.testNamed++;   // the office's own test records: left out of the new lists
        else {
          BD.booked++;
          const t = caseTypeOf(l);
          BD.types.set(t, (BD.types.get(t) || 0) + 1);
          BD.how[bookedHow(l)]++;
        }
      }
      if (ps.paid === 'app') {
        // Per-lead fee (the booking-page duration choice) when recorded; the
        // flat env fee covers legacy leads booked before per-duration pricing.
        let f = fee, flat = true;
        try {
          const o = JSON.parse(l.consultOption || '');
          if (o && Number.isFinite(o.feeCents)) { f = o.feeCents / 100; flat = false; }
        } catch (_) { /* legacy lead */ }
        K.consultations.revenue += f;
        if (FN && flat) FN.flatEstimate++;   // no fee on the record: the flat fee stood in for it
      }
    }
    // A cancelled consultation paid on the booking page: its fee stays until Square says it was refunded (the kept
    // share), or until the client is booked again and that row is recorded "Paid in Square" (then the money counts
    // there, once). Only the revenue: it is still no booking, no hold and no consultation.
    if (bk === 'cancelled' && kept.size && inM(l.bookedSlot)) {
      const k = kept.get(l);
      if (k && k.dollars > 0) { K.consultations.revenue += k.dollars; if (FN && k.flat) FN.flatEstimate++; }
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
    const slotDay = (OB || PC) ? dayKey(l.bookedSlot) : '', slotKey = (OB || PC) ? (slotDay || monthKey(l.bookedSlot)) : '';
    // A booked time typed by hand without a readable hour ("2026-12-20"): happened() then goes by the held date, which
    // can be an earlier meeting's. So the booked day (or, with no readable day, its month) must itself have come.
    const slotCame = !slotKey || slotKey <= nowW.slice(0, slotKey.length);
    // In a from–to period a booked time with a month but no readable day cannot be placed on a day: the held date
    // places it there, as the "Consultations held" card does. A month still goes by the booked month.
    const obDay = !slotKey || (period && !slotDay && dayKey(l.consultationHeld)) ? l.consultationHeld : l.bookedSlot;
    // The bar's base, said once: a real booking with its consultation day in the period (obIn), its time passed (obPassed).
    const obIn = !!(OB || PC) && bk === 'booked' && inM(obDay);
    const obPassed = obIn && happened(l) && slotCame;
    // The per-consultant table: the same base and the same rows left out, under the consultant on the record now.
    if (PC && obIn && !isTestNamed(l) && dcKind !== directConsult.EXISTING) {
      // Blank = "Unassigned"; one of the two consultants = their own row; anyone else = "Others" (their name goes no further).
      const typed = String(l.assignedConsultant == null ? '' : l.assignedConsultant).trim();
      const who = !typed ? CONSULTANT_BLANK : PC_NAMES.has(typed) ? typed : CONSULTANT_OTHERS;
      if (!PC.has(who)) PC.set(who, { booked: 0, timePassed: 0, outcomeRecorded: 0, signed: 0 });
      const row = PC.get(who);
      row.booked++;
      if (obPassed) {
        row.timePassed++;
        const g = outcomeGroup(l);
        if (g !== 'none') row.outcomeRecorded++;
        if (g === 'signed') row.signed++;
      }
    }
    if (OB && obPassed) {
      if (isTestNamed(l)) OB.testNamed++;                               // the office's own test records: left out
      else if (dcKind === directConsult.EXISTING) OB.existingClient++;   // about a current file, no outcome to set: left out, said beside the bar
      else {
        OB.base++;
        const g = outcomeGroup(l);
        OB.groups[g]++;
        if (g === 'signed' && monthKey(l.retainerPaid)) OB.signedPaid++;
        if (!monthKey(l.consultationHeld)) OB.noHeldDate++;             // the "Consultations held" card needs a held date
        if (ONE) {
          // The name as typed on the record, by its letters and digits alone. Blank = with nobody: no name to add.
          const typed = consultantNameKey(l.assignedConsultant);
          if (typed) ONE.names.add(typed);
        }
      }
    }
    if (BD && !isTestNamed(l)) {
      if (inM(l.retainerSent)) { BD.sent.sent++; if (monthKey(l.retainerSigned)) BD.sent.signedSoFar++; }
      if (inM(l.retainerSigned) && !monthKey(l.retainerSent)) BD.sent.signedNoSent++;
      // The website-form deadline, from today to DEADLINE_DAYS days ahead — by the clock, not by the period.
      const dl = dayKey(l.deadlineDate);
      if (dl && dl >= today && dl <= deadlineTo && !monthKey(l.retainerSigned) && String(l.conversionStatus == null ? '' : l.conversionStatus).trim() !== 'Retained' && !require('../../config/outcomes').isNotWanted(l.outcome)
        // B-close (NQ3 = A): a lead closed in the Lead plan (the closure in force), only when asked. leadPlanRules is
        // required here, lazily: it requires this file when it loads.
        && !(opts.closedOut === true && require('./leadPlanRules').isClosedCell(l, l.leadPlan, true))) BD.deadlines++;
    }
    if (CK && bk === 'booked' && !isTestNamed(l)) {
      // Waiting for an outcome: still on the Consultations list, nothing recorded, and two full working days gone.
      const cDay = dayKey(l.bookedSlot);
      if (cDay && today > addWorkingDays(cDay, WAITING_WORKING_DAYS) && dcKind !== directConsult.EXISTING
        && atConsultationStage(l) && !ckTools.consultOutcomeText(l.outcome)) CK.waiting++;
      // The package of a consultation of the last 7 days whose time has passed (a time with no hour: once its day is over).
      const slot = ckTools.cleanSlot(l.bookedSlot), sDay = slot.slice(0, 10);
      if (slot && dayKey(sDay) && sDay >= pkgFrom && (slot.length === 16 ? slot <= nowW : sDay < today)) {
        const stamped = stamps ? stamps.get(`${String(l.id == null ? '' : l.id).trim()}|${slot}`) : '';
        const atMeeting = ckTools.consultReady.WORDS.includes(stamped);
        const word = atMeeting ? stamped : ckTools.consultReady.consultReady(l);
        CK.pkg.base++;
        if (atMeeting) CK.pkg.atMeeting++; else CK.pkg.asNow++;
        if (word === 'ready') CK.pkg.ready++;
        else if (word === 'notasked') CK.pkg.notAsked++;
        else if (word === 'notsent') CK.pkg.notSent++;
        else CK.pkg.notFinished++;   // form / agreement / both: sent, and the client had not finished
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
  if (PC) {
    // A rate only for a consultant the routing list names (the two RCICs) — never for "Others", never for "Unassigned".
    // The order: the consultants by name, then "Others", then "Unassigned".
    const rank = (n) => (n === CONSULTANT_BLANK ? 2 : n === CONSULTANT_OTHERS ? 1 : 0);
    const names = [...PC.keys()].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    const totals = { booked: 0, timePassed: 0, outcomeRecorded: 0, signed: 0 };
    const rows = names.map((name) => {
      const r = PC.get(name);
      for (const k of Object.keys(totals)) totals[k] += r[k];
      const rated = rank(name) === 0 && PC_NAMES.has(name) && r.timePassed >= CONSULTANT_RATE_MIN;
      return { name, ...r, signedRate: rated ? pct(r.signed, r.timePassed) : null };
    });
    K.consultants = { rateMin: CONSULTANT_RATE_MIN, rows, totals };
  }
  if (BD) {
    // Case types: the most frequent first (the same count: by name, so the order never jumps about), the rest together.
    const named = [...BD.types.entries()].filter(([label]) => label).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const rest = named.slice(BREAKDOWN_TOP);
    K.breakdowns = {
      booked: BD.booked,
      testNamed: BD.testNamed,
      caseTypes: {
        top: named.slice(0, BREAKDOWN_TOP).map(([label, count]) => ({ label, count })),
        other: rest.reduce((n, [, c]) => n + c, 0),
        otherTypes: rest.length,
        notRecorded: BD.types.get('') || 0,
      },
      how: BD.how,
      existingRule: { previousClients: BD.previousClients },
      sent: BD.sent,
      deadlines: { count: BD.deadlines, from: today, to: deadlineTo, days: DEADLINE_DAYS, ...(opts.closedOut === true ? { closedOut: true } : {}) },
    };
  }
  if (CK) {
    // The follow-up numbers are the attention list's own, from its last check — only repeated here, never counted.
    const fu = facts.followUps && typeof facts.followUps === 'object' ? facts.followUps : null;
    const checkedAt = fu && typeof fu.checkedAt === 'string' && Number.isFinite(Date.parse(fu.checkedAt)) ? fu.checkedAt : '';
    const known = !!checkedAt && fu.unchecked !== true;   // a check has run AND it could read the client records
    K.checks = {
      today,
      waiting: { count: CK.waiting, workingDays: WAITING_WORKING_DAYS },
      followUps: { checked: !!checkedAt, checkedAt, unchecked: !!checkedAt && !known, due: known ? countOf(fu.due) : null },
      // "Follow-Up with no date": only while "Follow-Up needs a date" is switched on — off, the key is not there at all.
      ...(facts.followUpNeedsDate === true ? { followUpNoDate: known ? countOf(fu.noDate) : null } : {}),
      package: { days: PACKAGE_DAYS, from: pkgFrom, to: today, ...CK.pkg, history: !!stamps },
    };
  }
  if (FN) K.feeNotes = FN;
  // Only the yes/no leaves: the rows of the bar's base that name a consultant all name the same one. Rows that
  // name nobody change nothing; no row with a name (or no row at all) is a no.
  if (ONE) K.oneConsultant = ONE.names.size === 1;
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

/**
 * What the process checks need from outside the Lead Board copy — three things the app already holds IN MEMORY.
 * No Monday call, no OneDrive read, and it never starts the attention list's check. Each is asked on its own:
 * one that cannot be had is simply not known (the card then says "not checked yet" / "as it is now").
 *   followUps          the attention list's last check: { checkedAt, due, noDate, unchecked }
 *   followUpNeedsDate  the switch FOLLOWUP_DATE_REQUIRED, as it is right now
 *   meeting            the lead history recorder's meeting-time stamps, or null (LEAD_HISTORY off / nothing loaded)
 * `deps` is for the tests.
 */
function checkFacts(deps = {}) {
  const out = { followUps: null, followUpNeedsDate: false, meeting: null };
  try { out.followUps = (deps.attention || require('./needsAttentionService')).followUpCounts(); } catch (_) { /* not known */ }
  try { out.followUpNeedsDate = (deps.outcomes || require('../../config/outcomes')).followUpDateRequired() === true; } catch (_) { /* off */ }
  try { out.meeting = (deps.history || require('./leadHistoryService')).meetingStamps(); } catch (_) { /* as it is now */ }
  return out;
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
 * block, counted from the same copy; left out, the answer is as before. { breakdowns: true } (REPORTS part "breakdowns")
 * adds the breakdowns block the same way, and the two can be asked together. { checks: true } (REPORTS part "checks")
 * adds the process checks; only then checkFacts() is asked — three things already in memory, no read of any kind.
 * { closedOut: true } (B-close, with breakdowns, only while closing is on) leaves leads closed in the Lead plan out of "Lead deadlines".
 * { consultants: true } adds the per-consultant table's block — asked ONLY by its own route (routes/reportConsultantsRoutes,
 * outside /api, listed viewers only), never by /api/kpis.
 */
async function getKpis(month = '', period = null, more = null) {
  const leads = await loadLeads();
  const now = Date.now();
  const opts = period ? { now, from: period.from, to: period.to } : { now };
  if (more && more.outcomes === true) opts.outcomes = true;   // the outcome bar: only the route asks, with REPORTS part "outcomes" on
  if (more && more.breakdowns === true) opts.breakdowns = true;   // the breakdowns: the same, with REPORTS part "breakdowns" on
  if (more && more.checks === true) { opts.checks = true; opts.checkFacts = checkFacts(); }   // the process checks: the same, with REPORTS part "checks" on
  if (more && more.consultants === true) opts.consultants = true;   // the per-consultant table: only its own route asks
  if (more && more.closedOut === true) opts.closedOut = true;   // B-close: closed leads out of "Lead deadlines" (the route asks while closing is on)
  return { ...computeKpis(leads, period ? '' : month, opts), months: distinctMonths(leads, now) };
}

/** The charts' data from the SAME shared snapshot as getKpis — no board read of its own, and never Square. */
async function getTrend(month = '', months = 12) {
  const leads = await loadLeads();
  return computeTrend(leads, { month, months, now: Date.now() });
}

module.exports = { getKpis, getTrend, computeKpis, cancelledKept, refundFactOf, REBOOK_FROM_DAYS, REBOOK_FROM_DAYS_UNDATED, REBOOK_TO_DAYS, countsAsLead, computeTrend, trendPoint, lastMonths, distinctMonths, monthKey, dayKey, readPeriod, MAX_PERIOD_DAYS, trPrOf, bookingKind, SOURCE_BLANK, outcomeGroup, OUTCOME_RATE_MIN, TEST_NAME_RE, bookedHow, caseTypeOf, isExistingClient, isPreviousClient, BREAKDOWN_TOP, DEADLINE_DAYS, FREE_BOOKING_ID, checkFacts, addWorkingDays, atConsultationStage, WAITING_WORKING_DAYS, PACKAGE_DAYS, CONSULTANT_RATE_MIN, CONSULTANT_BLANK, CONSULTANT_OTHERS };
