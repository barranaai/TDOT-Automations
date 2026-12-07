'use strict';

/**
 * The "Process checks" card on Summary → Reporting (round 3 step 7; switch REPORTS part "checks").
 *
 * Plain browser JavaScript injected with Function#toString (like reportPeriodsUi, reportOutcomesUi and
 * reportBreakdownsUi): the one function below refers to nothing outside itself, and it is on the page
 * only when the part is on. Node requires this file for the tests, so they run the very code the page runs.
 *
 * What it draws (Faran 2026-12-07), from the "checks" block of the same /api/kpis answer as the cards:
 *   - card(d): one box, last in the Reporting figures — open-now COUNTS, each with a link to the list
 *     that shows the rows. It does not follow the Period box and says so.
 *       Waiting for an outcome      · the Consultations list (its Needs outcome tab counts from the next day)
 *       Follow-up date passed       · the attention list's own number, "as of" its last check;
 *                                     no check yet = "not checked yet" — never a 0 that reads as "none"
 *       Follow-Up with no date      · only when the answer carries it (FOLLOWUP_DATE_REQUIRED on)
 *       Package not complete        · consultations of the last 7 days: "client had not finished" and
 *                                     "not sent"; says whether the meeting-time record or today's was read
 *   - No name, no record id and no other text from a record is ever drawn: whole numbers the server
 *     sent (anything else reads as 0), two dates and one time.
 *   - An answer with no "checks" block (the part switched off on the server, an older server during a
 *     deploy) draws nothing — never an empty card that would read as "nothing is waiting".
 */

/* eslint-disable no-var */
function reportChecksUi() {
  var FOOTNOTES = [
    'Recorded in the app: work done outside the app shows as a miss.',
    'Counts only: the lists show the rows.',
    'Working days are Monday to Friday; holidays are not known.',
    'Test records are left out.'
  ];
  var LINKS = {
    needsOutcome: '<a href="/admin/consultations">Consultations list</a>, Needs outcome tab',
    attention: '<a href="#na-panel">Needs attention</a>, at the top of this page · <a href="/admin/retainers?outcome=Follow-Up">Follow-Up tab</a>',
    consultations: '<a href="/admin/consultations">Consultations list</a>, All tab (Agreement and Pre-consult columns)'
  };

  /** A count from the answer: a whole number, never below 0; anything else is 0. */
  function num(v) { var n = Math.floor(Number(v)); return (isFinite(n) && n > 0) ? n : 0; }
  /** A day from the answer, only when it is written YYYY-MM-DD; anything else is ''. */
  function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : ''; }
  /** "7 Dec, 07:00" in Toronto, from the check's own time; '' when it cannot be read. */
  function when(v) {
    var t = Date.parse(String(v == null ? '' : v));
    if (!isFinite(t)) return '';
    try { return new Date(t).toLocaleString('en-GB', { timeZone: 'America/Toronto', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (e) { return ''; }
  }
  function line(label, value, under) {
    return '<div style="padding:8px 0;border-top:1px solid #eef2f7">'
      + '<div class="rp-row"><span>' + label + '</span><b>' + value + '</b></div>'
      + (under ? '<div style="font-size:12px;color:#64748b;margin-top:3px">' + under + '</div>' : '') + '</div>';
  }

  /** The card, for the answer d. '' when the answer carries no checks block. */
  function card(d) {
    var c = d && d.checks;
    if (!c || typeof c !== 'object') return '';
    var w = c.waiting || {}, f = c.followUps || {}, p = c.package || {};
    var wd = num(w.workingDays) || 2;
    /* rp-mini: the look of the other small boxes (and of their rows) */
    var h = '<div class="rp-mini rp-ck" style="margin-bottom:28px">';
    h += '<h4>Process checks</h4>';
    h += '<div class="rp-muted" style="margin:0 0 8px">Open now — counted from today, whatever the Period box says. No names here: each count links to the list that shows the rows.</div>';

    h += line('Waiting for an outcome', num(w.count),
      /* the words say what the count does: full working days AFTER the consultation day (2 = Monday's counts from Thursday) */
      'Booked, ' + wd + ' full working days have gone by since the consultation day' + (wd === 2 ? ' (a Monday consultation counts from Thursday)' : '')
      + ', no outcome recorded, still at the consultation stage. '
      + 'The Needs outcome tab counts from the next day, so its number is higher. → ' + LINKS.needsOutcome);

    /* The follow-up numbers are the attention list's: shown with the time of the check they come from, or not at all. */
    var at = when(f.checkedAt), known = f.checked === true && f.unchecked !== true && f.due != null && !!at;
    var asOf = known ? 'As of the last check of the attention list, ' + at + ' (Toronto). '
      : (f.checked === true && at ? 'The last check of the attention list (' + at + ', Toronto) could not read the client records. ' : 'The attention list has not been checked since the app last started. ');
    var naValue = known ? null : (f.checked === true && at ? 'could not be checked' : 'not checked yet');
    h += line('Follow-up date passed', known ? num(f.due) : naValue, asOf + '→ ' + LINKS.attention);
    if (Object.prototype.hasOwnProperty.call(c, 'followUpNoDate')) {
      h += line('Follow-Up with no date', (known && c.followUpNoDate != null) ? num(c.followUpNoDate) : naValue, asOf + '→ ' + LINKS.attention);
    }

    var base = num(p.base), days = num(p.days) || 7, from = day(p.from), to = day(p.to);
    var how = (p.history === true && num(p.atMeeting) > 0)
      ? 'Read from the record at the meeting time for ' + num(p.atMeeting) + ' of them' + (num(p.asNow) > 0 ? ', and as it is now for ' + num(p.asNow) : '') + '.'
      : 'Read from the record as it is now, not as it was at the meeting time.';
    h += '<div style="padding:8px 0;border-top:1px solid #eef2f7">'
      + '<div style="font-size:13px;color:#33425a">Package not complete, consultations of the last ' + days + ' days'
      + (from && to ? ' (' + from + ' to ' + to + ')' : '') + ' — ' + base + (base === 1 ? ' consultation' : ' consultations') + ' whose time has passed</div>'
      + '<div class="rp-row"><span>Client had not finished (sent; not signed, or the form not in)</span><b>' + num(p.notFinished) + '</b></div>'
      + '<div class="rp-row"><span>Not sent</span><b>' + num(p.notSent) + '</b></div>'
      + '<div style="font-size:12px;color:#64748b;margin-top:3px">The package is the consultation agreement and the pre-consultation form; payment is not part of it. '
      + num(p.ready) + ' had both in' + (num(p.notAsked) > 0 ? '; for ' + num(p.notAsked) + ' staff chose not to send it (not counted)' : '') + '. '
      + how + ' → ' + LINKS.consultations + '</div>'
      + '</div>';

    h += '<div class="rp-muted" style="margin:8px 0 0">' + FOOTNOTES.join(' ') + '</div>';
    h += '</div>';
    return h;
  }

  return { FOOTNOTES: FOOTNOTES, LINKS: LINKS, card: card };
}

module.exports = { reportChecksUi };
