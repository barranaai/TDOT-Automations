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
 *   - The box runs edge to edge like its neighbours; its rows and notes stay within a readable width
 *     (class rp-fit), so a label sits near its number. Every note is on its own line.
 *   - An answer with no "checks" block (the part switched off on the server, an older server during a
 *     deploy) draws nothing — never an empty card that would read as "nothing is waiting".
 */

/* eslint-disable no-var */
function reportChecksUi() {
  var FOOTNOTES = [
    'These checks see only what is recorded in the app: work done outside the app is counted as not done.',
    'Working days are Monday to Friday; public holidays count as working days.',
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
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /** "1 Dec" (or "1 Dec 2026") for a day written YYYY-MM-DD; '' when it is not one. */
  function dayLabel(v, withYear) {
    var d = day(v), m = d ? MONTHS[Number(d.slice(5, 7)) - 1] : '';
    return m ? Number(d.slice(8, 10)) + ' ' + m + (withYear ? ' ' + d.slice(0, 4) : '') : '';
  }
  /** "7 Dec 2026, 7:00 am" in Toronto, from the check's own time (written as the weekly email writes it); '' when it cannot be read. */
  function when(v) {
    var t = Date.parse(String(v == null ? '' : v));
    if (!isFinite(t)) return '';
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(t));
      var p = {}, i;
      for (i = 0; i < parts.length; i++) p[parts[i].type] = parts[i].value;
      if (!p.day || !p.month || !p.year || !p.hour || !p.minute || !p.dayPeriod) return '';
      return p.day + ' ' + p.month + ' ' + p.year + ', ' + p.hour + ':' + p.minute + ' ' + String(p.dayPeriod).toLowerCase();
    } catch (e) { return ''; }
  }
  /** The small grey notes under a count: one note per line. */
  function under(notes) {
    var h = '', i;
    for (i = 0; i < notes.length; i++) if (notes[i]) h += '<div style="font-size:12px;color:#64748b;margin-top:3px">' + notes[i] + '</div>';
    return h;
  }
  function line(label, value, notes) {
    return '<div style="padding:8px 0;border-top:1px solid #eef2f7">'
      + '<div class="rp-row"><span>' + label + '</span><b>' + value + '</b></div>' + under(notes) + '</div>';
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
    h += '<div class="rp-fit">';
    h += '<div class="rp-muted" style="margin:0 0 8px">Open now — counted as of today; the Period box does not change these numbers. No names here: the link under each count opens the list.</div>';

    h += line('Waiting for an outcome', num(w.count), [
      /* the words say what the count does: full working days AFTER the consultation day (2 = Monday's is counted from Thursday) */
      'Consultations with no outcome recorded ' + wd + (wd === 1 ? ' full working day' : ' full working days') + ' after the consultation day'
        + (wd === 2 ? ' (a Monday consultation is counted from Thursday)' : '') + ', and still at the consultation stage.',
      'The Needs outcome tab counts from the next day, so its number is higher.',
      '→ ' + LINKS.needsOutcome]);

    /* The follow-up numbers are the attention list's: shown with the time of the check they come from, or not at all. */
    var at = when(f.checkedAt), known = f.checked === true && f.unchecked !== true && f.due != null && !!at;
    var asOf = known ? 'From the Needs attention list, last checked ' + at + ' (Toronto).'
      : (f.checked === true && at ? 'The last check of the Needs attention list (' + at + ', Toronto) could not read the client records.' : 'The Needs attention list has not been checked since the app last started.');
    var naValue = known ? null : (f.checked === true && at ? 'could not be checked' : 'not checked yet');
    h += line('Follow-up date passed', known ? num(f.due) : naValue, [asOf, '→ ' + LINKS.attention]);
    if (Object.prototype.hasOwnProperty.call(c, 'followUpNoDate')) {
      h += line('Follow-Up with no date', (known && c.followUpNoDate != null) ? num(c.followUpNoDate) : naValue, [asOf, '→ ' + LINKS.attention]);
    }

    var base = num(p.base), days = num(p.days) || 7, from = day(p.from), to = day(p.to);
    /* "1 Dec – 7 Dec 2026": the year on both days when they differ */
    var fromL = dayLabel(from, from.slice(0, 4) !== to.slice(0, 4)), toL = dayLabel(to, true);
    var how = (p.history === true && num(p.atMeeting) > 0)
      ? 'For ' + num(p.atMeeting) + ' of them this is the record as it was at the meeting time' + (num(p.asNow) > 0 ? '; for the other ' + num(p.asNow) + ', the record as it is now' : '') + '.'
      : 'Read from the record as it is now, not as it was at the meeting time.';
    h += '<div style="padding:8px 0;border-top:1px solid #eef2f7">'
      /* weight 600: it is the heading of the two rows under it */
      + '<div style="font-size:13px;font-weight:600;color:#33425a">Package not complete, consultations of the last ' + days + ' days'
      + (fromL && toL ? ' (' + fromL + ' – ' + toL + ')' : '') + ' — ' + base + (base === 1 ? ' consultation' : ' consultations') + ' whose time has passed</div>'
      + '<div class="rp-row"><span>Sent, but the client had not signed the agreement or had not sent in the form</span><b>' + num(p.notFinished) + '</b></div>'
      + '<div class="rp-row"><span>Not sent</span><b>' + num(p.notSent) + '</b></div>'
      + under([
        'The package is the consultation agreement and the pre-consultation form; payment is not part of it.',
        /* every one of the consultations is in exactly one of the four: the two rows, "had both done", "staff chose not to send it" */
        num(p.ready) + ' had both done.' + (num(p.notAsked) > 0 ? ' For ' + num(p.notAsked) + ', staff chose not to send it; those are not counted in the two rows above.' : ''),
        how,
        '→ ' + LINKS.consultations])
      + '</div>';

    h += '<div class="rp-notes"><div>' + FOOTNOTES.join('</div><div>') + '</div></div>';
    h += '</div>';   /* rp-fit */
    h += '</div>';
    return h;
  }

  return { FOOTNOTES: FOOTNOTES, LINKS: LINKS, card: card };
}

module.exports = { reportChecksUi };
