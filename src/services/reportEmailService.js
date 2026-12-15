'use strict';

/**
 * The weekly report email (Round 3 step 8, Faran 2026-12-07).
 *
 * One email on Monday morning about the week just ended (Monday–Sunday, Toronto): counts and percentages
 * only. Never a client name, an email, a phone number, a case number, a token, or a number about one
 * person or one consultant.
 *
 * Switch — REPORT_EMAIL, read at call time:
 *   unset / off / anything else   nothing at all: no scheduler work, no OneDrive read or write, no Lead Board
 *                                 read, no mail. (The on-screen preview for named admins still works: it only
 *                                 looks at what the app already holds in memory and sends nothing.)
 *   preview                       the edition goes ONLY to REPORT_EMAIL_PREVIEW_TO, subject "[Preview] …".
 *   on                            the edition goes to REPORT_EMAIL_TO.
 * Either list: firm addresses only (…@tdotimm.com, exactly). Any other address is left out and the log says
 * how many — never the address. No address left = nothing is sent. The preview list and the main list are
 * never mixed. Reply-To = the first address on the list used. No `tag` (a tag would make it a client email).
 *
 * THE NUMBERS are the Reporting page's own (kpiService.computeKpis — the week period, the outcome bar's base
 * and groups, "signed so far", the process checks). Nothing is counted a second way here: this file only
 * picks numbers out of that answer. Two things differ from the page, and the email's footer says both:
 *   - the office's own test records (by name) are left out of EVERY number (the page's older cards count them);
 *   - only today's source labels are named (the most leads first); every other label — three old ones are
 *     people's names — and a lead with no source is counted with "Other", which is said last and never ranked.
 * It does not matter which REPORTS parts are switched on for the page.
 *
 * ONE FRESH READ per edition: the Lead Board is read anew (leadSnapshot, fresh), and the email says when
 * ("figures as of"). A read that fails, comes back empty or hands back an older copy = no send; the next
 * hourly check tries again. The on-screen preview is different on purpose: it never starts a read — it shows
 * the copy the app already holds, with that copy's own time.
 *
 * WHEN: the scheduler asks every hour (scheduler.js, :00). It acts only on a Monday from 08:00 to 16:59 in
 * Toronto (an hourly check with a Toronto weekday-and-hour test — never the cron library's own time zone,
 * which skips a run when the clocks change). Outside those hours the check reads nothing. After 17:00 the
 * edition is not sent; the status line says so.
 *
 * AT MOST ONCE A WEEK — "TDOT System/report-email-state.json":
 *   { version: 1, weeks: { "<the week's Monday, YYYY-MM-DD>": { claimId, claimedAt, by, mode, tries, result,
 *     status, sentAt, to, totals } } }
 *   One entry per week whatever the mode (a week sent as a preview is not sent again when the switch goes
 *   to "on": a mode change applies from the next edition). Numbers, times and fixed words only.
 *   The order: read the file → the mail sign-in → read the board → build the email → CLAIM the week (ONE write,
 *   only over the version that was read; no file yet = only if there is still none) → send → write sentAt and
 *   the totals. A claim write that gives no clear answer is looked up once: our own claim in the file = carry on.
 *   A second app copy (a deploy overlapping the hour) loses the claim write and stops there — no second read,
 *   no second claim (nothing else writes this file, so a clash is always the other copy on this edition): one send.
 *   What a failed send means:
 *     - Microsoft answered 4xx (not 429): certainly NOT sent. Tried again in the same run, 3 tries at most,
 *       then the week is closed as "not sent".
 *     - the mail was never handed over (the mail sign-in failed, or the sender's own set-up error): certainly
 *       NOT sent. Nothing is closed: the sign-in is asked for before the claim, so a failure leaves no claim;
 *       after the claim, the claim is taken back. The next hourly check tries again, as after a failed read.
 *     - anything else — a timeout, a network error, 5xx, 429, an error in any other wording — or a claim older
 *       than 15 minutes with no sentAt (the app stopped mid-send) = "unknown, may have been sent": never sent
 *       again on its own. Staff emails keep no Sent copy, so the app cannot look it up.
 *   A named admin may press "Send now".
 *   This app copy also remembers the weeks it handed to the mail service: if the file is removed or the week's
 *   entry goes missing, it still does not send that week again on its own (a restart forgets this).
 *   Shape guard (the lead history recorder's): no file = start one; not a JSON object, a version other than 1
 *   (higher too) or no `weeks` = write NOTHING, stop, say why on the status line.
 *
 * Named admins (Engine Controls, while the switch is preview or on): the status line, "Send test to me"
 * (their own sign-in address only, subject "[Test] …", the send-once file is not touched) and "Send now"
 * (the edition for the week that ended last Sunday, to the list of the mode; refused when it was already sent;
 * the question and the answer name the week). On a Monday before 08:00 Toronto "Send now" is refused with "It goes
 * out at 8:00 am." (Faran 2026-12-07): that edition is the 08:00 check's own, so nothing is read, claimed, written
 * or sent and the send-once file is not looked at. From 08:00 on Monday to Sunday night it works as said above.
 * "Send test to me" and the on-screen preview work at any hour.
 *
 * Never: a Monday write, a new column, an error's own text on the status line or in the file (a Microsoft
 * error can repeat addresses) — a status number or a fixed reason only.
 */

const FILE_PATH = 'TDOT System/report-email-state.json';
const FIRM_DOMAIN = 'tdotimm.com';
const MIN = 60 * 1000;
const SEND_FROM_HOUR = 8;                // Monday 08:00 Toronto …
const SEND_BEFORE_HOUR = 17;             // … to 16:59: the hours 8 to 16
const CLAIM_FRESH_MS = 15 * MIN;         // a claim younger than this with no sentAt: another app copy is sending right now
const MAX_TRIES = 3;                     // sends of one edition in one run, and only after a clear refusal
const RETRY_WAIT_MS = 3000;
const WRITE_TRIES = 4;
const READ_JOIN_MS = 60 * 1000;          // a fresh read may join one begun moments before the ask (leadSnapshot: 30 s)
const READ_MAX_AGE_MS = 5 * MIN;         // "figures as of" older than this when the read comes back: not fresh
const NOTES_MAX_AGE_MS = 22 * MIN;       // the notes copy is read every 10 minutes: one missed read is still recent
const TOP_SOURCES = 5;
const SUBJECT = 'TDOT weekly report';
const REPORTING_PATH = '/admin/dashboard/summary#reporting';
const EARLY_WORDS = 'It goes out at 8:00 am.';   // what "Send now" answers on a Monday before 08:00 Toronto

const s = (v) => String(v == null ? '' : v).trim();
const iso = (ms) => new Date(ms).toISOString();
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** 'off' | 'preview' | 'on' — anything else is off. */
function mode() {
  const v = s(process.env.REPORT_EMAIL).toLowerCase();
  return v === 'on' || v === 'preview' ? v : 'off';
}

// ─── The side effects, behind one seam (tests replace these; while the switch is off only the on-screen
// preview touches any of them, and only the three that look at memory) ─────────────────────────────────
const io = {
  now: () => Date.now(),
  /** ONE fresh Lead Board read: { leads, at, stale }. Throws when the board cannot be read (no old copy instead). */
  readLeads: async () => {
    const snap = await require('./leadSnapshot').getLeadSnapshot({ fresh: true });
    return { leads: snap.leads, at: snap.at, stale: snap.stale === true };
  },
  /** The copy the app already holds, as it is: { leads, at, ageMs } | null. Not a view, never starts a read. */
  heldLeads: () => require('./leadSnapshot').copyForJobs(),
  /** What the process checks need from memory (the attention list's last check). No read, never starts a check. */
  checkFacts: () => require('./kpiService').checkFacts(),
  /** { at, needsFull, capped } of the notes copy — memory only. */
  notesState: () => require('./leadStatusService').copyState(),
  /** What the notes copy holds for one lead (null = nothing) — memory only. */
  activityFor: (leadId) => require('./leadStatusService').activityFor(leadId),
  /** Is this row on the Leads list? The list's own two tests (consultantPortalService.getLeadsQueue). */
  isLeadRow: (l) => require('./consultantPortalService').classifyLead(l) === 'lead' && !require('../utils/directConsult').isDirectConsult(l),
  /** Is this row closed in the Lead plan (B-close: closing on, the closure in force — codes only)? Never while closing is off. */
  isClosedRow: (l) => require('./leadPlanGate').closeOn() && require('./leadPlanRules').isClosedCell(l, l.leadPlan, true),
  /** → { data, etag } | null (no file yet); throws err.corrupt when it is not a JSON object. */
  readState: () => require('./oneDriveService').readJsonFile(FILE_PATH),
  /** With etag: only over that version. Without: only when there is no file yet. A clash throws err.conflict. */
  writeState: (data, etag) => require('./oneDriveService').writeJsonFile(FILE_PATH, data, { etag }),
  /** The app's usual mail sender. Called with to, subject, html and replyTo only — never a tag. */
  sendEmail: (msg) => require('./microsoftMailService').sendEmail(msg),
  /** The mail sign-in by itself (the mail sender's own, remembered) — throws when it fails. Nothing is handed back. */
  mailSignIn: async () => { await require('./microsoftMailService').getAccessToken(); },
  /** After a 401 the remembered mail sign-in is dropped, so the next try signs in again. */
  dropMailSignIn: () => require('./microsoftMailService').invalidateAccessToken(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  claimId: () => require('crypto').randomBytes(6).toString('hex'),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

/** What may be said about a failure: a status or a code — never the message. */
function safeErr(err) {
  const st = err && err.response && err.response.status;
  if (st) return `status ${st}`;
  const code = s(err && err.code);
  return /^[A-Z_0-9]{2,40}$/.test(code) ? code : 'error';
}

// ─── Time (Toronto) ──────────────────────────────────────────────────────────

const TORONTO_CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
/** The Toronto weekday ('Mon' … 'Sun') and hour (0–23) of a moment. PURE. */
function torontoWeekdayHour(ms) {
  const p = {};
  for (const x of TORONTO_CLOCK.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { weekday: s(p.weekday), hour: Number(p.hour) % 24 };
}
/** Is this moment inside the sending hours — a Monday, 08:00 to 16:59 in Toronto? PURE. */
function inSendWindow(ms) {
  const c = torontoWeekdayHour(ms);
  return c.weekday === 'Mon' && c.hour >= SEND_FROM_HOUR && c.hour < SEND_BEFORE_HOUR;
}
/** Is this moment a Monday before the sending hours begin — 00:00 to 07:59 in Toronto? PURE. */
function beforeSendHour(ms) {
  const c = torontoWeekdayHour(ms);
  return c.weekday === 'Mon' && c.hour < SEND_FROM_HOUR;
}
/**
 * The two weeks an edition is about, at `now` — worked out by the Reporting page's own week rule
 * (routes/reportPeriodsUi: "Last week" / "This week", Monday to Sunday on the Toronto calendar).
 * @returns {{ key, last: {from,to,label}, next: {from,to,label} } | null}   key = the reported week's Monday
 */
function weeks(now) {
  const ui = require('../routes/reportPeriodsUi').reportPeriodsUi();
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const one = (value) => {
    const w = ui.ask(value, now);
    return w && day.test(w.from) && day.test(w.to) ? { from: w.from, to: w.to, label: ui.rangeLabel(w) } : null;
  };
  const last = one('last-week'), next = one('this-week');
  return last && next ? { key: last.from, last, next } : null;
}
const when = (v) => {
  const t = require('../utils/torontoTime').torontoTime(typeof v === 'number' ? v : Date.parse(s(v)));
  return t ? `${t} (Toronto)` : '';
};

// ─── Who gets it ─────────────────────────────────────────────────────────────

/** A firm address, lower case — or '' for anything else (another domain, a sub-domain, a name with <…>, two @, a stray dot). PURE. */
function firmAddress(v) {
  const a = s(v).toLowerCase();
  const m = /^([a-z0-9][a-z0-9._+-]{0,62})@([a-z0-9.-]+)$/.exec(a);
  if (!m || m[2] !== FIRM_DOMAIN) return '';
  // A dot at the end of the name, or two in a row, is a typing slip the mail service refuses — and one refused
  // address refuses the whole email (everybody is on one To line). Left out here, the rest still get it.
  return m[1].endsWith('.') || m[1].includes('..') ? '' : a;
}
/** The list's plain name on the status line and in the answers: "preview list" or "send list". PURE. */
const listName = (m) => (m === 'preview' ? 'preview list' : 'send list');
/**
 * The list for a mode: preview = REPORT_EMAIL_PREVIEW_TO only, on = REPORT_EMAIL_TO only — never both.
 * @returns {{ to: string[], dropped: number, setting: string }}   dropped = how many entries were not firm addresses
 */
function recipients(m = mode(), env = process.env) {
  const setting = m === 'preview' ? 'REPORT_EMAIL_PREVIEW_TO' : m === 'on' ? 'REPORT_EMAIL_TO' : '';
  const out = { to: [], dropped: 0, setting };
  if (!setting) return out;
  for (const part of String(env[setting] == null ? '' : env[setting]).split(/[,;]/)) {
    if (!s(part)) continue;
    const a = firmAddress(part);
    if (!a) out.dropped++;
    else if (!out.to.includes(a)) out.to.push(a);
  }
  return out;
}

// ─── The numbers (PURE: the list, the time and three things from memory in → numbers out) ────────────

/**
 * Leads by source, ranked (shared with the Leads page "at a glance" strip, 2026-12-08). PURE.
 * Only today's source labels are named, the most leads first (a tie: the list's own order). "Other", a blank, an
 * old label or typed text is never ranked. n: how many to give back (left out = all of them).
 * @param {Object<string, number>} bySource  label → count (kpiService funnel.leadsBySource)
 * @returns {{ label: string, count: number }[]}
 */
function rankSources(bySource, n) {
  const { LEAD_SOURCES } = require('../../config/leadSources');
  const by = isObj(bySource) ? bySource : {};
  const own = (label) => (Object.prototype.hasOwnProperty.call(by, label) ? num(by[label]) : 0);
  const order = LEAD_SOURCES.filter((label) => label !== 'Other');
  const ranked = order.map((label) => ({ label, count: own(label) })).filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count || order.indexOf(a.label) - order.indexOf(b.label));
  return n == null ? ranked : ranked.slice(0, Math.max(0, Math.floor(Number(n)) || 0));
}

/**
 * Can the notes copy be trusted for a count right now? (shared with the Leads page "at a glance" strip.) PURE.
 * Read at least once, the last read under 22 minutes old, and no full re-read waiting. capped = the last full
 * read stopped at its page cap (older invite notes may be missing): still counted, with that said beside it.
 * @param {{ at: number, needsFull: boolean, capped: boolean }|null} notes  leadStatusService.copyState()
 * @returns {{ ok: boolean, why: string, capped: boolean }}
 */
function notesTrust(notes, now) {
  const no = (why) => ({ ok: false, why, capped: false });
  if (!notes || !(notes.at > 0)) return no('the notes copy was not ready');
  if (now - notes.at > NOTES_MAX_AGE_MS) return no('the notes copy was more than 22 minutes old');
  if (notes.needsFull) return no('the notes copy was waiting for a full re-read');
  return { ok: true, why: '', capped: notes.capped === true };
}

/**
 * Every number of one edition. `leads` is never changed. `deps`: checkFacts (kpiService.checkFacts' answer),
 * notesState, activityFor, isLeadRow. Nothing but numbers, days and fixed words comes out — no lead, no id.
 */
function figures(leads, now, deps = {}) {
  const kpi = require('./kpiService');
  const W = weeks(now);
  if (!W) throw new Error('the week could not be worked out');
  // The office's own test records are left out of every number: filtered once, here, into a new list.
  const isTest = (l) => kpi.TEST_NAME_RE.test(String((l && l.fullName) || '')) || kpi.TEST_NAME_RE.test(String((l && l.name) || ''));
  const list = (Array.isArray(leads) ? leads : []).filter((l) => l && !isTest(l));

  const K = kpi.computeKpis(list, '', { now, from: W.last.from, to: W.last.to, outcomes: true, consultants: true, checks: true, checkFacts: deps.checkFacts || null, feeNotes: true, oneConsultant: true });
  const N = kpi.computeKpis(list, '', { now, from: W.next.from, to: W.next.to, consultants: true });

  // Leads by source: only today's labels are named, the most leads first (a tie: the list's own order). "Other"
  // is never ranked — it is said last, together with every other label (an old one, typed text) and the leads
  // with no source. That last count is "the leads minus the named ones", so the counts always add up to
  // New leads, whatever a label is called.
  const ranked = rankSources(K.funnel.leadsBySource);
  const top = ranked.slice(0, TOP_SOURCES);
  const rest = ranked.slice(TOP_SOURCES).reduce((n, r) => n + r.count, 0);
  const other = Math.max(0, num(K.funnel.leads) - ranked.reduce((n, r) => n + r.count, 0));

  // Booked / time passed / outcome recorded: the outcome bar's own base (the per-consultant table's TOTALS —
  // only the totals are read, never a row), so the three numbers sit inside one another.
  const totals = (K.consultants && K.consultants.totals) || {};
  const ob = K.outcomes || { base: 0, groups: { none: 0 }, signed: 0, signedRate: null };
  const fu = (K.checks && K.checks.followUps) || {};
  // Only one consultant named on the week's consultations (kpiService's own yes/no — no name comes with it; rows
  // that name nobody do not change it): the signed share would then be read as that one person's rate, so it is
  // not worked out at all (Faran 2026-12-07).
  const oneConsultant = K.oneConsultant === true;

  return {
    key: W.key,
    week: W.last, nextWeek: W.next,
    leads: num(K.funnel.leads), sources: top, sourcesRest: rest, sourcesOther: other,
    booked: num(totals.booked), timePassed: num(ob.base), outcomeRecorded: num(ob.base) - num(ob.groups.none),
    signedSoFar: num(ob.signed), signedRate: !oneConsultant && typeof ob.signedRate === 'number' ? ob.signedRate : null, rateMin: kpi.OUTCOME_RATE_MIN,
    oneConsultant,
    bookedNext: num(N.consultants && N.consultants.totals && N.consultants.totals.booked),
    // "The week now starting" is true on a Monday only; "Send now", a test and the preview can be on any day.
    weekStarting: torontoWeekdayHour(now).weekday === 'Mon',
    sent: num(K.retainers.sent), signed: num(K.retainers.signed), paid: num(K.retainers.paid),
    fees: Math.round((Number(K.consultations.revenue) || 0) / 10) * 10, flatEstimate: num(K.feeNotes && K.feeNotes.flatEstimate),
    waiting: num(K.checks && K.checks.waiting && K.checks.waiting.count), waitingDays: kpi.WAITING_WORKING_DAYS,
    // null = not known (no check since the app started, or it could not read the client records) — never a 0.
    followUpsDue: typeof fu.due === 'number' ? num(fu.due) : null, followUpsCheckedAt: s(fu.checkedAt), followUpsUnchecked: fu.unchecked === true,
    ...expiredInvites(list, now, deps),
    // B-close: closed leads are left out of the expired line — said in its footnote (only while closing is on).
    ...(typeof deps.isClosedRow === 'function' && require('./leadPlanGate').closeOn() ? { expiredClosedOut: true } : {}),
    // The 3rd booking reminder (PB4-Q7 = B): its start day, said in the expired line's footnote — only while it is live.
    ...(require('./bookingRemindersService').r3Live() ? { r3From: require('./bookingRemindersService').r3StartWords(true) } : {}),
    // The Leads list by category (Faran's answer A, 2026-12-10): with LEAD_QUALIFY=on that page has no Expired tab — the
    // expired line's footnote then names the Expired group under All. Only then: off or panel, this key is not there.
    ...(require('./leadPlanGate').partB() ? { expiredGroups: true } : {}),
    unreadable: num(K.period && K.period.unreadable),
  };
}

/**
 * "Invites expired, no booking and no outcome" (under "Open now") — the Leads list's own Expired tab (the rows the
 * list shows, in the phase leadStatusService gives them) minus the rows whose Current status is an outcome.
 * Counted only when the notes copy can be trusted (read, recent, not waiting for a full re-read); else null
 * with the reason. A copy whose last full read was cut short is counted, and the email says so beside the number.
 * Memory only: it never asks for the notes to be read.
 */
function expiredInvites(list, now, deps) {
  const skip = (why) => ({ expired: null, expiredWhy: why, expiredCutShort: false });
  try {
    if (typeof deps.notesState !== 'function' || typeof deps.activityFor !== 'function' || typeof deps.isLeadRow !== 'function') return skip('the notes copy was not ready');
    const trust = notesTrust(deps.notesState(), now);
    if (!trust.ok) return skip(trust.why);
    const LS = require('./leadStatusService');
    let n = 0;
    for (const l of list) {
      if (!deps.isLeadRow(l)) continue;
      if (typeof deps.isClosedRow === 'function' && deps.isClosedRow(l)) continue;   // B-close: under Closed, not on the Expired tab
      const act = deps.activityFor(l.id);
      if (LS.leadPhase(l, act, now) !== 'expired') continue;
      if (LS.leadStatus(l, act, now).key === 'outcome') continue;
      n++;
    }
    // capped = the last full notes read stopped at its page cap: older invite notes are missing from the copy, so a
    // lead can sit in another tab than its notes would put it. The count is the Leads list's own all the same —
    // it is printed, with that said beside it.
    return { expired: n, expiredWhy: '', expiredCutShort: trust.capped };
  } catch (_) { return skip('it could not be counted'); }
}

/** The numbers kept in the send-once file beside sentAt — numbers only. */
function totalsOf(F) {
  const out = {};
  for (const k of ['leads', 'booked', 'timePassed', 'outcomeRecorded', 'signedSoFar', 'bookedNext', 'sent', 'signed', 'paid', 'fees', 'flatEstimate', 'waiting', 'followUpsDue', 'expired']) {
    out[k] = typeof F[k] === 'number' && Number.isFinite(F[k]) ? F[k] : null;
  }
  return out;
}

// ─── The email (PURE: numbers in → subject, HTML and the same words as plain text) ───────────────────

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = (n) => `$${String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
/**
 * One line of the email is a list of pieces: plain words, or B(a figure). The HTML draws a figure bold; the plain
 * text is the same pieces joined — so the two can never differ in a word.
 */
const B = (v) => ({ b: String(v) });
const pieces = (line) => (Array.isArray(line) ? line : [line]);
const plainOf = (line) => pieces(line).map((p) => (isObj(p) ? p.b : String(p))).join('');
const htmlOf = (line) => pieces(line).map((p) => (isObj(p) ? `<b>${esc(p.b)}</b>` : esc(p))).join('');
/** Where the app lives — as the other staff emails build their links. Read at call time. */
const baseUrl = () => s(process.env.RENDER_URL || 'https://app.tdotimm.com').replace(/\/+$/, '');

/**
 * @param {object} F       figures()' answer
 * @param {{ asOf: number, prefix?: string, heldCopy?: boolean }} o   asOf = when the Lead Board copy was read
 * @returns {{ subject: string, html: string, text: string }}
 */
function buildEmail(F, o = {}) {
  const subject = `${o.prefix ? `${o.prefix} ` : ''}${SUBJECT} — ${F.week.label}`;
  const link = `${baseUrl()}${REPORTING_PATH}`;
  // The first line of the body: the four main numbers of the week, to be read at a glance (the subject already
  // says "TDOT weekly report" and the dates, so the body does not repeat it as a heading). The week is always the
  // one that ended last Sunday — also for "Send now", a test and the preview on another day.
  const headParts = [`Last week: ${plural(F.leads, 'new lead', 'new leads')}`, plural(F.booked, 'consultation booked', 'consultations booked'), plural(F.signed, 'retainer signed', 'retainers signed'), plural(F.paid, 'first payment', 'first payments')];
  const headline = headParts.join(' · ');
  const intro = `Week of ${F.week.label}, Monday to Sunday, Toronto time. Counts only — no client is named.`;

  const sourceParts = [
    ...F.sources.map((x) => [`${x.label} `, B(x.count)]),
    ...(F.sourcesRest ? [['other listed sources ', B(F.sourcesRest)]] : []),
    ...(F.sourcesOther ? [['“Other”, an old label or no source ', B(F.sourcesOther)]] : []),
  ];
  const sourceLine = sourceParts.length ? [`By source${F.sourcesRest ? ' (top five)' : ''}: `, ...sourceParts.flatMap((p, i) => (i ? [' · ', ...p] : p))] : null;
  // The spec's words on a Monday; on any other day ("Send now", a test, the preview) the week is already under way.
  const nextName = F.weekStarting === false ? 'Booked for this week' : 'Booked for the week now starting';
  // The count is always said. The percentage: not on a handful (the older rule, said first), and not when only
  // one consultant had consultations in the week — that would be one person's rate. One wording for both cases
  // (every row with that name, or some rows with nobody): "every consultation" would be untrue with blanks.
  // No name is said, ever.
  const onePerson = F.oneConsultant === true;
  const showRate = F.signedRate != null && !onePerson;
  const signedNote = onePerson && F.timePassed >= F.rateMin ? ' (no percentage this week: the consultations were with one consultant)'
    : showRate ? ` (${F.signedRate}%)`
      : F.timePassed > 0 ? ` (no percentage on fewer than ${F.rateMin})` : '';
  // A percentage is a figure (bold, with its count); a reason for having none is a note beside the count.
  const signedCount = `${F.signedSoFar} of ${F.timePassed}`;
  const signedLine = showRate ? ['Signed so far: ', B(`${signedCount}${signedNote}`)] : ['Signed so far: ', B(signedCount), signedNote];
  const followLine = F.followUpsDue != null
    ? ['Follow-up date passed: ', B(F.followUpsDue), when(F.followUpsCheckedAt) ? ` — Needs attention list, checked ${when(F.followUpsCheckedAt)}` : '']
    : `Follow-up date passed: not checked (${F.followUpsUnchecked ? 'the Needs attention list’s last check could not read the client records' : 'the Needs attention list has not been checked since the app restarted'})`;
  // Why the invites could not be counted, in plain words: whatever kept the notes copy from being used (not read
  // yet, too old, waiting for a full re-read) reads the same to staff. The exact reason stays in the figures.
  const notReady = 'the app’s copy of the notes was not ready';
  const expiredWhy = !F.expiredWhy || /^the notes copy /.test(F.expiredWhy) ? notReady : F.expiredWhy;
  const expiredLine = F.expired != null
    ? ['Invites expired, no booking and no outcome: ', B(F.expired), ` ${F.expired === 1 ? 'record' : 'records'}${F.expiredCutShort ? ' (the notes copy was cut short this time, so the count may be off)' : ''}`]
    : `Invites expired, no booking and no outcome: not counted this time (${expiredWhy})`;
  // A week with no booking at all: one plain line instead of "0", "0 of 0", "0 of 0", "0 of 0". "Counted here":
  // a consultation about an existing client's current file is left out of Booked, so one may have had its day in
  // the week all the same (its fee is then in the fee line below). The week is named by its dates — "this week"
  // is the week under way, on the line that follows.
  const noConsultations = F.booked === 0 && F.timePassed === 0;

  const sections = [
    { title: 'New leads', items: [['Added in the week: ', B(F.leads)], sourceLine].filter(Boolean) },
    { title: 'Consultations with their day in the week', items: [
      ...(noConsultations ? [`No consultations counted here had their day in the week of ${F.week.label}.`] : [
        ['Booked: ', B(F.booked)],
        ['Time passed: ', B(`${F.timePassed} of ${F.booked}`)],
        ['Outcome recorded: ', B(`${F.outcomeRecorded} of ${F.timePassed}`)],
        signedLine,
      ]),
      [`${nextName} (${F.nextWeek.label}): `, B(F.bookedNext)],
    ] },
    { title: 'Retainers — each step dated in the week (can be other clients)', items: [['Sent: ', B(F.sent)], ['Signed: ', B(F.signed)], ['First payment: ', B(F.paid)]] },
    { title: 'Consultation fees', items: [
      // The standard-fee count is said only when there is one: "0 at the flat estimate" every week was noise.
      ['Before HST. Refunds are not deducted, except for cancelled consultations: ', B(`about ${money(F.fees)}`), ...(F.flatEstimate > 0 ? [' — ', B(F.flatEstimate), ' of them counted at the standard fee (no fee on the record)'] : [])],
    ] },
    { title: 'Open now — from any week, counted today', items: [
      ['Waiting for an outcome: ', B(F.waiting)],
      followLine,
      expiredLine,
    ] },
  ];
  // The small print keeps every counting rule, one rule per bullet in short sentences (Faran 2026-12-07: keep it
  // all, tidied — nothing removed, nothing made less exact). Each bullet must stay true to kpiService's counting.
  const counted = [
    'New leads: records added to the Lead Board in the week.',
    'Not a new lead: a walk-in retainer client, or a follow-up or existing-client consultation added by hand.',
    'Sources: only the sources on today’s list are named, the ones with the most leads first.',
    'The last source count holds the leads marked “Other”, every older label and the leads with no source recorded.',
    // "Reserved (not paid yet)", never "held": on the Reporting page "Consultations held" means the meeting took place.
    'Booked: bookings whose consultation day is in the week. A time that is only reserved (not paid yet) is not a booking.',
    'Time passed: of the booked ones, those whose consultation time has passed. It does not say the client came.',
    'Outcome recorded: of those, the ones that now have an outcome or a retainer step on the record.',
    // Its base is said in full: "of those" after the line above could read as "of the ones with an outcome".
    'Signed so far: of the ones whose time has passed, those that now have a Retainer Signed date, whenever it was signed.',
    'Consultations about an existing client’s current file are left out of these four numbers.',
    `${nextName}: the same “Booked”, for ${F.nextWeek.label}, as the board stood when it was read.`,
    'Retainers sent, signed, first payment: records whose date for that step (Retainer Sent, Retainer Signed, Retainer Paid) is in the week.',
    'The leads, bookings and signings of one week are not always the same clients.',
    'A retainer sent, signed or paid in the evening may be counted one day late.',
    'Consultation fees: the fee of each paid consultation whose day is in the week, rounded to $10.',
    'These are fees charged, not money received.',
    // Only a payment through the booking link with no fee on it stands at the standard fee (kpiService); a payment
    // recorded by staff with no amount adds nothing. The words "counted at the standard fee" are the fee line's own.
    'Counted at the standard fee: bookings paid through the booking link with no fee on the record.',
    `Waiting for an outcome: still on the Consultations list with no outcome, ${F.waitingDays} full working days after the consultation day.`,
    'Follow-up date passed: the “Needs attention” list’s own count from its last check.',
    // Built from parts: the 3rd reminder's start day and closing each add their own words (off/off = the old sentence).
    // Where the list is: its Expired tab — or, with the Leads list by category (F.expiredGroups), the Expired group under All.
    'Invites expired: ' + (F.expiredGroups ? 'the Expired group under All on the Leads list' : 'the Leads list’s Expired tab') + ' (no booking 7 days after the invite'
      + (F.r3From ? `, or 9 days for invites first sent on or after ${F.r3From}, which get a 3rd reminder` : '')
      + ') minus the records that have an outcome'
      + (F.expiredClosedOut ? ' or were closed in the Lead plan' : '') + '. One person can have more than one record.',
    'Test records are left out of every number here, so a number can be lower than the same card on the Reporting page.',
    // "Booked" is the per-consultant totals' Booked, not the outcome bar's count (the bar counts the time-passed ones);
    // the first line's "consultations booked" is the same figure, so it is named too.
    '“Booked” here, and “consultations booked” in the first line, are not the “Consultations booked” card on the Reporting page. That card also counts consultations about an existing client’s current file, and it goes by the booked time only.',
    'Bookings made only in Square are not counted.',
    'A percentage is shown only on 5 or more consultations whose time has passed. None is shown for a week in which only one consultant had consultations: it would be one person’s number.',
  ];
  if (F.unreadable > 0) counted.push(`${plural(F.unreadable, 'record has', 'records have')} a date with no readable day: counted under the month on the Reporting page, not in this week.`);
  const asOf = `Figures as of ${when(o.asOf) || 'an unknown time'} — the Lead Board as it was read then${o.heldCopy ? ' (this preview shows the copy the app already holds; the real email reads the Lead Board again first)' : ''}. A later edit to a record changes past weeks.`;
  // Right after the numbers: a worded link at normal size. The plain address stays once, in the small print.
  const openWords = 'Open the Reporting page', openNote = ' (sign-in needed)';
  const linkLine = 'Reporting (sign-in needed):';

  const text = [
    headline, intro, '',
    ...sections.flatMap((sec) => [sec.title, ...sec.items.map((x) => `- ${plainOf(x)}`), '']),
    `${openWords}${openNote}: ${link}`, '',
    'How each number is counted', ...counted.map((x) => `- ${x}`), '',
    asOf, `${linkLine} ${link}`,
  ].join('\n');

  // The layout is made for the older Outlook on Windows too (it draws mail with Word): it takes no max-width, so
  // the width is held by a table — and, for Outlook alone, by a fixed 640 table around it (the "if mso" lines are
  // comments to every other mail program). It places a list's bullets by the margin and takes no padding, so the
  // lists are indented by margin. Line heights are in pixels.
  const li = (x) => `<li style="margin:0 0 4px">${htmlOf(x)}</li>`;
  // The headline is a little wider than the column: each part is held together with no-break spaces (the HTML
  // only — the words are the text part's), so the line breaks after a " ·" and never leaves one word alone.
  const headHtml = headParts.map((p) => esc(p).replace(/ /g, '&nbsp;')).join('&nbsp;· ');
  const html = [
    '<!--[if mso]><table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->',
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;border-collapse:collapse" lang="en"><tr><td style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#1f2937">',
    `<p style="font-size:16px;line-height:24px;margin:0 0 4px"><b>${headHtml}</b></p>`,
    `<p style="margin:0 0 14px;color:#4b5563">${esc(intro)}</p>`,
    ...sections.map((sec) => `<h3 style="font-size:15px;margin:16px 0 6px">${esc(sec.title)}</h3><ul style="margin:0 0 0 24px;padding:0">${sec.items.map(li).join('')}</ul>`),
    `<p style="margin:16px 0 0"><a href="${esc(link)}">${esc(openWords)}</a>${esc(openNote)}</p>`,
    '<hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0 12px">',
    '<div style="font-size:12px;line-height:18px;color:#6b7280">',
    '<p style="margin:0 0 6px"><b>How each number is counted</b></p>',
    `<ul style="margin:0 0 0 22px;padding:0">${counted.map(li).join('')}</ul>`,
    `<p style="margin:12px 0 4px">${esc(asOf)}</p>`,
    `<p style="margin:0">${esc(linkLine)} <a href="${esc(link)}">${esc(link)}</a></p>`,
    '</div></td></tr></table>',
    '<!--[if mso]></td></tr></table><![endif]-->',
  ].join('');
  return { subject, html, text };
}

// ─── The send-once file ──────────────────────────────────────────────────────

const freshFile = () => ({ version: 1, weeks: {} });

/** Why this file must not be written over ('' = it is ours). `got` = io.readState()'s answer (null = no file yet). */
function shapeProblem(got) {
  if (!got) return '';
  const d = got.data;
  if (!isObj(d)) return 'the send-once file is not a JSON object';
  // Only a whole number is repeated. Anything else is text from a file that is not ours — it is said nowhere.
  if (d.version !== 1) return Number.isSafeInteger(d.version) ? `the send-once file is version ${d.version}, not 1` : 'the send-once file has an unknown version';
  if (!isObj(d.weeks)) return 'the send-once file has no "weeks" list';
  return '';
}

/**
 * Where one week's edition stands. PURE.
 *   none     no entry at all: nothing was claimed
 *   sent     sentAt is written
 *   refused  certainly NOT sent (a clear refusal, 3 tries) — closed for the hourly check
 *   sending  claimed under 15 minutes ago, no result yet: another app copy is sending right now
 *   unknown  it may have been sent: no clear answer, or a claim older than 15 minutes with no result
 *   bad      the entry is not one this build wrote (null too) — treated as "may have been sent"
 */
function editionState(entry, now) {
  if (entry === undefined) return 'none';
  if (!isObj(entry)) return 'bad';
  if (s(entry.sentAt)) return 'sent';
  if (entry.result === 'refused') return 'refused';
  if (entry.result === 'unknown') return 'unknown';
  const at = Date.parse(s(entry.claimedAt));
  return Number.isFinite(at) && Math.abs(now - at) < CLAIM_FRESH_MS ? 'sending' : 'unknown';
}

/**
 * What a failed send means. PURE. Only what is positively known counts as "not sent" — every other wording is
 * "nobody knows", the safe side:
 *   - "sendMail failed (<4xx, not 429>)": Microsoft took the request and refused it;
 *   - "Microsoft Mail: …": the mail sender's own set-up errors, thrown before anything is posted.
 * (A failed mail sign-in is told apart one step earlier, by handOver: the sign-in is asked for by itself.)
 * @returns {{ kind: 'refused'|'before'|'unknown', status: number|'before'|'no answer'|'unclear' }}
 *   refused = Microsoft said no: certainly not sent, may be tried again in the same run
 *   before  = never handed over: certainly not sent, nothing is closed — the next hourly check tries again
 *   unknown = it may have been sent: never tried again on its own
 */
function classifySendError(err) {
  const text = String((err && err.message) || '');
  const m = /^sendMail failed \((\d{3}|undefined)\)/.exec(text);
  if (m && m[1] === 'undefined') return { kind: 'unknown', status: 'no answer' };
  if (m) {
    const st = Number(m[1]);
    return st >= 400 && st < 500 && st !== 429 ? { kind: 'refused', status: st } : { kind: 'unknown', status: st };
  }
  if (/^Microsoft Mail: /.test(text)) return { kind: 'before', status: 'before' };
  return { kind: 'unknown', status: 'unclear' };
}
const statusWords = (st) => (st === 'before' ? 'the mail could not be handed over (mail sign-in or set-up)' : st === 'no answer' ? 'no answer from the mail service' : st === 'unclear' ? 'no clear answer from the mail service' : `the mail service answered ${st}`);

/**
 * One try at handing the mail over. → null when the mail service took it, else what the failure means. Never throws.
 * The mail sign-in is asked for by itself first (it is remembered, so a good one costs nothing): a failure there is
 * known to be BEFORE anything was handed over.
 */
async function handOver(send) {
  try { await io.mailSignIn(); } catch (_) { return { kind: 'before', status: 'before' }; }
  try { await send(); return null; } catch (err) { return classifySendError(err); }
}

// ─── One edition ─────────────────────────────────────────────────────────────

let _running = false;   // an edition (the hourly check or "Send now") is under way in this app copy
let _testing = false;   // a "Send test to me" is under way — its own flag: a test never holds up the edition
let _last = null;       // the last run of THIS app copy: { at, outcome, reason, week } (week = the edition's key)
// The weeks THIS app copy handed to the mail service (sent, or no clear answer). Should the send-once file be
// removed or lose the week's entry, such a week is still never sent again on its own. A restart forgets it.
const _handed = new Set();
const remember = (r, week) => { _last = { at: iso(io.now()), outcome: r.outcome, reason: r.reason || '', week: s(week) }; return r; };

/** Read the send-once file, judged. → { got } or { stop: outcome, reason }. Never throws. */
async function readStateSafe() {
  let got;
  try { got = await io.readState(); }
  catch (err) {
    if (err && err.corrupt) return { stop: 'stopped', reason: 'the send-once file is not a JSON object' };
    io.warn(`[ReportEmail] the send-once file could not be read (${safeErr(err)})`);
    return { stop: 'failed', reason: 'the send-once file could not be read' };
  }
  const problem = shapeProblem(got);
  if (problem) return { stop: 'stopped', reason: problem };
  return { got };
}

/** ONE fresh Lead Board read, judged. → { leads, at } or { why }. Never throws. */
async function readLeadsFresh(askedAt) {
  let snap;
  try { snap = await io.readLeads(); }
  catch (err) { io.warn(`[ReportEmail] the Lead Board could not be read (${safeErr(err)})`); return { why: 'the Lead Board could not be read' }; }
  if (!snap || snap.stale === true || !Array.isArray(snap.leads)) return { why: 'the Lead Board read handed back an older copy' };
  if (!snap.leads.length) return { why: 'the Lead Board read came back empty' };
  if (!Number.isFinite(snap.at) || snap.at < askedAt - READ_JOIN_MS || io.now() - snap.at > READ_MAX_AGE_MS) return { why: 'the Lead Board read handed back an older copy' };
  return { leads: snap.leads, at: snap.at };
}

const memoryDeps = () => {
  let checkFacts = null;
  try { checkFacts = io.checkFacts(); } catch (_) { /* not known: the email says "not checked" */ }
  return { checkFacts, notesState: io.notesState, activityFor: io.activityFor, isLeadRow: io.isLeadRow, isClosedRow: io.isClosedRow };
};

/** After the send: write the result on OUR claim (read again, only over that version). → true when written. */
async function finish(key, claimId, edit) {
  for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
    let got;
    try { got = await io.readState(); } catch (_) { return false; }
    if (!got || shapeProblem(got)) return false;
    const e = got.data.weeks[key];
    if (!isObj(e) || e.claimId !== claimId) return false;   // no longer this run's claim: leave it alone
    edit(e, got.data.weeks);
    try { await io.writeState(got.data, got.etag || ''); return true; }
    catch (err) { if (!(err && err.conflict)) return false; }
  }
  return false;
}

/**
 * One edition. Never throws.
 * @param {{ by?: 'schedule'|'admin', again?: boolean }} opts   by 'admin' = "Send now" (no hour test but one: on a
 *        Monday before 08:00 it is refused; `again` = the admin has confirmed sending an edition that may already
 *        have gone out)
 * @returns {Promise<{ ok: boolean, outcome: string, reason?: string, to?: number, week?: string, needsConfirm?: boolean }>}
 *   outcome: off · early · outside · skipped · stopped · failed · left · confirm · sent · refused · unknown
 *   week (with sent, confirm and early) = the dates of the week the edition is about
 */
async function runEdition(opts = {}) {
  const m = mode();
  if (m === 'off') return { ok: true, outcome: 'off' };   // off: nothing is read, nothing is remembered
  const by = opts.by === 'admin' ? 'admin' : 'schedule';
  if (by === 'admin') {
    // "Send now" on a Monday before 08:00 Toronto (Faran 2026-12-07): the week's edition is the 08:00 check's own,
    // so it is refused here — before anything else. Only the clock is looked at: no file, no board, no mail, no
    // claim, nothing remembered for the status line. Confirmed or not (`again`), the answer is the same.
    const t = io.now();
    if (beforeSendHour(t)) {
      let week = '';
      try { week = s(((weeks(t) || {}).last || {}).label); } catch (_) { /* the plain sentence alone */ }
      return { ok: false, outcome: 'early', week, reason: week ? `${EARLY_WORDS} That is the edition for ${week}.` : EARLY_WORDS };
    }
  }
  if (_running) {
    const busy = { ok: by !== 'admin', outcome: 'skipped', reason: 'a send is already running' };
    if (by !== 'schedule') return busy;
    // An hourly check inside the sending hours that stood aside is said on the status line; outside them, nothing.
    const t = io.now();
    return inSendWindow(t) ? remember(busy, (weeks(t) || {}).key) : busy;
  }
  _running = true;
  let key = '';
  const note = (r) => remember(r, key);
  try {
    const t0 = io.now();
    if (by === 'schedule' && !inSendWindow(t0)) return { ok: true, outcome: 'outside' };   // not Monday 08:00–16:59 Toronto: nothing is read
    const W = weeks(t0);
    if (!W) return note({ ok: false, outcome: 'failed', reason: 'the week could not be worked out' });
    key = W.key;
    const rc = recipients(m);
    if (rc.dropped) io.warn(`[ReportEmail] ${plural(rc.dropped, 'entry', 'entries')} on ${rc.setting} left out: not a firm address`);
    if (!rc.to.length) return note({ ok: by !== 'admin', outcome: 'skipped', reason: `the ${listName(m)} holds no ${FIRM_DOMAIN} address` });

    // 1. The send-once file: has this week been claimed?
    const first = await readStateSafe();
    if (first.stop) { io.warn(`[ReportEmail] ${first.stop === 'stopped' ? 'STOPPED' : 'not sent'}: ${first.reason}`); return note({ ok: false, outcome: first.stop, reason: first.reason }); }
    const before = first.got ? first.got.data.weeks[W.key] : undefined;
    let state = editionState(before, t0);
    // The file no longer says it (removed, moved, the entry gone) — but THIS app copy handed this week's edition to
    // the mail service: it may have been sent, whatever the file says.
    const fileForgot = state === 'none' && _handed.has(W.key);
    if (fileForgot) state = 'unknown';
    // Named by its dates: the edition is about LAST week, so "this week's edition" could be read either way.
    if (state === 'sent') return note({ ok: by !== 'admin', outcome: 'left', reason: `the edition for ${W.last.label} was already sent` });
    if (state === 'sending') return note({ ok: by !== 'admin', outcome: 'left', reason: `the edition for ${W.last.label} is being sent right now` });
    if (by === 'schedule' && state !== 'none') {
      return note({ ok: true, outcome: 'left', reason: state === 'refused' ? 'this week’s edition was refused by the mail service — it is not tried again on its own' : 'this week’s edition may already have been sent — it is never sent again on its own' });
    }
    if (by === 'admin' && (state === 'unknown' || state === 'bad') && opts.again !== true) {
      const why = fileForgot ? 'this app handed it to the mail service, and the send-once file no longer says so' : 'the mail service gave no clear answer, or the app stopped mid-send';
      return { ok: false, outcome: 'confirm', needsConfirm: true, week: W.last.label, reason: `The edition for ${W.last.label} may already have gone out (${why}). Send it again?` };
    }

    // 2. The mail sign-in — before the board read and before the claim, so a sign-in that fails costs no read and
    // leaves no claim: the next hourly check tries again.
    try { await io.mailSignIn(); }
    catch (err) {
      io.warn(`[ReportEmail] not sent: the mail sign-in failed (${safeErr(err)}) — the next hourly check tries again`);
      return note({ ok: false, outcome: 'failed', reason: 'the mail sign-in failed' });
    }

    // 3. One fresh read of the Lead Board, then the email — before the claim, so a failed read leaves no claim.
    const read = await readLeadsFresh(t0);
    if (read.why) { io.log(`[ReportEmail] not sent: ${read.why} — the next hourly check tries again`); return note({ ok: false, outcome: 'failed', reason: read.why }); }
    let F, mail;
    try {
      F = figures(read.leads, t0, memoryDeps());
      mail = buildEmail(F, { asOf: read.at, prefix: m === 'preview' ? '[Preview]' : '' });
    } catch (_) {
      io.warn('[ReportEmail] not sent: the figures could not be counted');
      return note({ ok: false, outcome: 'failed', reason: 'the figures could not be counted' });
    }

    // 4. The claim: ONE write, only over the version that was read (no file yet: only if there is still none).
    const claimId = s(io.claimId());
    const claim = { claimId, claimedAt: iso(io.now()), by, mode: m, tries: 0, result: '', status: '', sentAt: '', to: rc.to.length };
    const data = first.got ? first.got.data : freshFile();
    data.weeks[W.key] = claim;
    try { await io.writeState(data, first.got ? (first.got.etag || '') : ''); }
    catch (err) {
      if (err && err.conflict) {
        // Nothing but this service writes this file, so a clash means another app copy is on this very edition.
        // Stop here: no second read, no second claim. (A read straight after the other copy's write can still hand
        // back the older text; a claim built on that would send a second email.) The next hourly check — or the
        // admin pressing again — reads the file anew and decides.
        io.log('[ReportEmail] left alone: another app copy has this week’s edition');
        return note({ ok: by !== 'admin', outcome: 'left', reason: 'another app copy has this week’s edition' });
      }
      // No clear answer to the write: it may have been stored all the same. Look once — our own claim there = carry
      // on to the send; anything else = not sent, and the next hourly check decides from what the file then says.
      const check = await readStateSafe();
      const e = check.got ? check.got.data.weeks[W.key] : undefined;
      if (!(isObj(e) && e.claimId === claimId)) {
        io.warn(`[ReportEmail] not sent: the send-once file could not be written (${safeErr(err)})`);
        return note({ ok: false, outcome: 'failed', reason: 'the send-once file could not be written' });
      }
      io.log('[ReportEmail] the claim was stored although its write gave no answer — carrying on');
    }

    // 5. The send. Tried again in this run only after a clear refusal (Microsoft answered 4xx), 3 tries at most.
    let tries = 0, fail = null;
    for (;;) {
      tries++;
      fail = await handOver(async () => { await io.sendEmail({ to: rc.to, subject: mail.subject, html: mail.html, replyTo: rc.to[0] }); });
      if (!fail || fail.kind !== 'refused' || tries >= MAX_TRIES) break;
      if (fail.status === 401) { try { io.dropMailSignIn(); } catch (_) { /* the next try signs in as it can */ } }
      await io.wait(RETRY_WAIT_MS);
    }
    if (!fail || fail.kind === 'unknown') _handed.add(W.key);   // remembered before the result is written

    // 6. The result, on our claim.
    if (!fail) {
      const sentAt = iso(io.now());
      const wrote = await finish(W.key, claimId, (e) => { e.sentAt = sentAt; e.result = 'sent'; e.tries = tries; e.totals = totalsOf(F); });
      io.log(`[ReportEmail] the edition for the week of ${W.key} was sent to ${plural(rc.to.length, 'address', 'addresses')} (${m})`);
      if (!wrote) io.warn('[ReportEmail] sent, but the send-once file could not be updated — it will read "may have been sent" and is not sent again on its own');
      return note({ ok: true, outcome: 'sent', to: rc.to.length, week: W.last.label, reason: wrote ? '' : 'sent — the send-once file could not be updated, so the status line will say it may have been sent' });
    }
    if (fail.kind === 'before') {
      // Certainly never handed over (the tries before it, if any, were clear refusals). The claim is taken back —
      // the week's entry is put back as it was read — so the next hourly check tries again, as after a failed read.
      // If it cannot be taken back it stays, and reads "may have been sent": never a second send.
      const freed = await finish(W.key, claimId, (e, all) => { if (before === undefined) delete all[W.key]; else all[W.key] = before; });
      io.warn(`[ReportEmail] not sent: ${statusWords('before')} — ${freed ? 'the next hourly check tries again' : 'the claim could not be taken back, so it is not tried again on its own'}`);
      return note({ ok: false, outcome: 'failed', reason: freed ? statusWords('before') : `${statusWords('before')} — the claim could not be taken back, so the status line will say it may have been sent` });
    }
    const result = fail.kind === 'refused' ? 'refused' : 'unknown';
    await finish(W.key, claimId, (e) => { e.result = result; e.status = fail.status; e.tries = tries; });
    if (result === 'refused') {
      io.warn(`[ReportEmail] NOT sent: ${statusWords(fail.status)}, ${plural(tries, 'try', 'tries')} — not tried again on its own`);
      // No "not sent:" in front: the page already opens with "Nothing was sent:".
      return note({ ok: false, outcome: 'refused', reason: `${statusWords(fail.status)} (${plural(tries, 'try', 'tries')})` });
    }
    io.warn(`[ReportEmail] UNKNOWN: ${statusWords(fail.status)} — the edition may have been sent; it is never sent again on its own`);
    return note({ ok: false, outcome: 'unknown', reason: `it may have been sent: ${statusWords(fail.status)}` });
  } catch (_) {
    io.warn('[ReportEmail] the check failed');
    return note({ ok: false, outcome: 'failed', reason: 'the check failed' });
  } finally { _running = false; }
}

/** The scheduler's hourly call. */
const tick = () => runEdition({ by: 'schedule' });
/** "Send now" (a named admin). */
const sendNow = (opts = {}) => runEdition({ by: 'admin', again: opts.again === true });

/**
 * "Send test to me": one copy, subject "[Test] …", to the named admin's own sign-in address ONLY — and only when
 * that is a firm address. Needs the switch at preview or on. One fresh Lead Board read; the send-once file is
 * neither read nor written; one try, no retry. It has its own "under way" flag, so a test never makes the hourly
 * check stand aside. Never throws.
 */
async function sendTest(actor) {
  if (mode() === 'off') return { ok: false, outcome: 'off', reason: 'The weekly report email is switched off (REPORT_EMAIL). A test needs preview or on.' };
  const to = firmAddress(actor && actor.email);
  if (!to) return { ok: false, outcome: 'skipped', reason: `your sign-in address is not a ${FIRM_DOMAIN} address` };   // the page puts "Nothing was sent:" before it
  if (_testing) return { ok: false, outcome: 'skipped', reason: 'a test is already being sent' };
  _testing = true;
  try {
    const t0 = io.now();
    const read = await readLeadsFresh(t0);
    if (read.why) return { ok: false, outcome: 'failed', reason: `not sent: ${read.why}` };
    let mail;
    try { mail = buildEmail(figures(read.leads, t0, memoryDeps()), { asOf: read.at, prefix: '[Test]' }); }
    catch (_) { return { ok: false, outcome: 'failed', reason: 'not sent: the figures could not be counted' }; }
    const fail = await handOver(async () => { await io.sendEmail({ to: [to], subject: mail.subject, html: mail.html, replyTo: to }); });
    if (fail) {
      io.warn(`[ReportEmail] test copy: ${statusWords(fail.status)}`);
      // refused / never handed over = certainly not sent; anything else = nobody knows.
      return { ok: false, outcome: fail.kind === 'before' ? 'failed' : fail.kind, reason: fail.kind === 'unknown' ? `it may have been sent: ${statusWords(fail.status)}` : `not sent: ${statusWords(fail.status)}` };
    }
    io.log('[ReportEmail] a test copy was sent to the named admin who asked');
    return { ok: true, outcome: 'sent', to: 1 };
  } catch (_) { return { ok: false, outcome: 'failed', reason: 'the test could not be sent' }; }
  finally { _testing = false; }
}

/**
 * The on-screen preview (named admins; any mode, off included). Sends nothing, writes nothing, and starts NO
 * read: it is built from the Lead Board copy the app already holds, and says that copy's own time.
 * @returns {{ ok: true, subject, html, text, asOf } | { ok: false, reason }}
 */
function preview() {
  try {
    const copy = io.heldLeads();
    if (!copy || !Array.isArray(copy.leads) || !copy.leads.length || !Number.isFinite(copy.at)) {
      return { ok: false, reason: 'The app holds no Lead Board copy yet (it has just started). Open the Leads list once, then come back.' };
    }
    const m = mode();
    const F = figures(copy.leads, io.now(), memoryDeps());
    return { ok: true, asOf: copy.at, ...buildEmail(F, { asOf: copy.at, prefix: m === 'preview' ? '[Preview]' : '', heldCopy: true }) };
  } catch (_) { return { ok: false, reason: 'The preview could not be built.' }; }
}

// ─── The status line (named admins, Engine Controls) ─────────────────────────

/** PURE. The one line, in plain words — counts, times and fixed reasons; never an address. */
function statusLine(st) {
  if (!st || (st.mode !== 'preview' && st.mode !== 'on')) return 'Weekly report email: switched off (REPORT_EMAIL). Nothing is sent, read or written.';
  const parts = [st.mode === 'preview' ? 'PREVIEW mode — it goes only to the preview list' : 'switched on'];
  // Who gets it, in plain words first — the setting's name after it, for the person who has to change the list.
  // "Not a plain … address": an entry can name the firm's domain and still be left out (a name with <…> around the
  // address, a stray dot) — "not a tdotimm.com address" would be untrue of it and no help in finding the slip.
  const who = `${listName(st.mode)}: ${st.to ? plural(st.to, `${FIRM_DOMAIN} address`, `${FIRM_DOMAIN} addresses`) : `no ${FIRM_DOMAIN} address — nothing will be sent`} (setting ${st.setting})`;
  parts.push(st.dropped ? `${who}, ${st.dropped === 1 ? `1 entry left out (not a plain ${FIRM_DOMAIN} address)` : `${st.dropped} entries left out (not plain ${FIRM_DOMAIN} addresses)`}` : who);
  if (st.stopReason) parts.push(`STOPPED — ${st.stopReason}. Nothing is sent until the file is put right`);
  else if (st.unread) parts.push('the send-once file could not be read just now');
  else {
    const wk = `the edition for ${st.weekLabel || 'last week'}`;
    const e = st.entry || {};
    if (st.state === 'sent') parts.push(`${wk} was sent ${when(e.sentAt) || 'at an unknown time'} to ${plural(num(e.to), 'address', 'addresses')}${e.mode === 'preview' ? ' (as a preview)' : ''}`);
    else if (st.state === 'sending') parts.push(`${wk} is being sent right now`);
    else if (st.state === 'refused') parts.push(`${wk} was NOT sent — ${statusWords(typeof e.status === 'number' || e.status === 'before' ? e.status : 'before')}, ${plural(num(e.tries) || 1, 'try', 'tries')}. It is not tried again on its own; a named admin can press Send now`);
    else if (st.state === 'unknown' || st.state === 'bad') parts.push(`${wk}: UNKNOWN — it may have been sent (no clear answer from the mail service, or the app stopped mid-send). It is never sent again on its own; a named admin can press Send now`);
    // Nobody on the list: the hourly check and "Send now" both send nothing, so the line must not say "goes out"
    // or "the next hourly check sends it" right after "nothing will be sent".
    else if (!st.to && st.window !== 'after') parts.push(`${wk} cannot go out until an address is on the list`);
    else if (!st.to) parts.push(`${wk} was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm (Toronto). It cannot go out until an address is on the list; then a named admin can press Send now`);
    else if (st.window === 'before') parts.push(`${wk} goes out today from 8:00 am (Toronto)`);
    else if (st.window === 'in') parts.push(`${wk} is not sent yet — the next hourly check sends it`);
    else parts.push(`${wk} was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm (Toronto). A named admin can press Send now; the next edition goes out next Monday`);
  }
  // What this app copy's last check ran into, when the file cannot say it: a read that failed, nothing to send to,
  // or a send whose result could not be written (the file then reads "may have been sent").
  // Only when it is about the week on this line: last Monday's reason says nothing about this Monday's edition.
  const lr = st.lastRun;
  if (lr && lr.reason && ['failed', 'skipped', 'sent'].includes(lr.outcome) && (!lr.week || !st.week || lr.week === st.week)) parts.push(`last check here: ${lr.reason}`);
  return `Weekly report email: ${parts.join(' · ')}.`;
}

/**
 * What the status line says. Off: nothing is read. Preview / on: ONE read of the send-once file (never a write,
 * never the Lead Board, never mail). Carries counts, times and fixed reasons — never an address.
 */
async function status() {
  const m = mode();
  if (m === 'off') { const st = { mode: 'off' }; return { ...st, line: statusLine(st) }; }
  const now = io.now();
  const W = weeks(now);
  const rc = recipients(m);
  const c = torontoWeekdayHour(now);
  const st = {
    mode: m, setting: rc.setting, to: rc.to.length, dropped: rc.dropped,
    week: W ? W.key : '', weekLabel: W ? W.last.label : '',
    window: c.weekday !== 'Mon' ? 'after' : c.hour < SEND_FROM_HOUR ? 'before' : c.hour < SEND_BEFORE_HOUR ? 'in' : 'after',
    state: 'none', entry: null, stopReason: '', unread: false, lastRun: _last,
  };
  const r = await readStateSafe();
  if (r.stop === 'stopped') st.stopReason = r.reason;
  else if (r.stop) st.unread = true;
  else if (r.got && W) {
    const e = r.got.data.weeks[W.key];
    st.state = editionState(e, now);
    // Only what the line needs, and only in the shapes this build writes — nothing else from the file goes out.
    if (isObj(e)) st.entry = { sentAt: s(e.sentAt).slice(0, 30), to: num(e.to), tries: num(e.tries), mode: e.mode === 'preview' ? 'preview' : 'on', status: Number.isSafeInteger(e.status) ? e.status : e.status === 'no answer' ? 'no answer' : 'before' };
  }
  // The file no longer says it, but this app copy handed the week's edition over: the hourly check will not send
  // it again, and the line says the same.
  if (W && st.state === 'none' && !st.stopReason && !st.unread && _handed.has(W.key)) st.state = 'unknown';
  return { ...st, line: statusLine(st) };
}

module.exports = {
  mode, tick, runEdition, sendNow, sendTest, preview, status, statusLine,
  figures, buildEmail, totalsOf, rankSources, notesTrust, weeks, torontoWeekdayHour, inSendWindow, beforeSendHour, firmAddress, recipients,
  shapeProblem, freshFile, editionState, classifySendError,
  FILE_PATH, FIRM_DOMAIN, EARLY_WORDS, SEND_FROM_HOUR, SEND_BEFORE_HOUR, CLAIM_FRESH_MS, MAX_TRIES, WRITE_TRIES, TOP_SOURCES, NOTES_MAX_AGE_MS, READ_MAX_AGE_MS,
  io,
  _reset: () => { _running = false; _testing = false; _last = null; _handed.clear(); },
};
