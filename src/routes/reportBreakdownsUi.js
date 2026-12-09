'use strict';

/**
 * The breakdowns on Summary → Reporting (round 3 step 5; switch REPORTS part "breakdowns").
 *
 * Plain browser JavaScript injected with Function#toString (like reportPeriodsUi and reportOutcomesUi):
 * the one function below refers to nothing outside itself, and it is on the page only when the part is
 * on. Node requires this file for the tests, so they run the very code the page runs.
 *
 * What it draws (Faran 2026-12-07), from the "breakdowns" block of the same /api/kpis answer as the cards:
 *   - lists(d): under the cards (and under the outcome bar when that part is on) four small boxes —
 *     "By case type", "How it was booked", "Retainer sent" and "Lead deadlines" — then the footnotes,
 *     one note per line.
 *     The first three follow the Period box. "Lead deadlines" is a look ahead from today and says so.
 *   - cardNote(d): the dated note for the "New / existing" card — a previous client now counts as
 *     existing. Only for an answer that carries the block: without it the server counted the card the
 *     older way, so nothing is said.
 *   - The counts are whole numbers the server sent; anything else reads as 0. The only text from the
 *     board that is drawn is a case type's name, and it is escaped. No person's name is ever drawn.
 *   - An answer with no "breakdowns" block (the part switched off on the server, an older server during
 *     a deploy) draws nothing — never empty lists that would read as "no consultations".
 */

/* eslint-disable no-var */
function reportBreakdownsUi() {
  /* How it was booked: the four groups in the order they are matched and drawn. key = the name in the answer. */
  var HOW = [
    { key: 'direct', label: 'Direct consultation' },
    { key: 'link', label: 'Paid through the booking link' },
    { key: 'staff', label: 'Recorded by staff' },
    { key: 'other', label: 'Other / set on the Monday board' }
  ];
  var FOOTNOTES = [
    'Case type is what the client asked about unless staff confirmed it.',
    'Sent date is the latest send; a re-sent agreement counts in the later period.',
    'The deadline is the client&#39;s own answer on the website form.'
  ];
  /* When the "New / existing" card began to count a previous client as existing (the day this part was built). */
  var EXISTING_RULE_SINCE = 'Dec 2026';

  /** A count from the answer: a whole number, never below 0; anything else is 0. */
  function num(v) { var n = Math.floor(Number(v)); return (isFinite(n) && n > 0) ? n : 0; }
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  function row(label, count) { return '<div class="rp-row"><span>' + label + '</span><b>' + count + '</b></div>'; }
  function small(text) { return '<div style="font-size:12px;color:#64748b;margin-top:6px">' + text + '</div>'; }

  /** The words added under the "New / existing" card. '' when the answer carries no breakdowns block. */
  function cardNote(d) {
    var b = d && d.breakdowns;
    if (!b || typeof b !== 'object') return '';
    var n = num(b.existingRule && b.existingRule.previousClients);
    return ' · a previous client counts as existing since ' + EXISTING_RULE_SINCE + ' (' + n + ' in this period). All periods use this rule.';
  }

  /** The four boxes and the footnotes, for the answer d. '' when the answer carries no breakdowns block. */
  function lists(d) {
    var b = d && d.breakdowns;
    if (!b || typeof b !== 'object') return '';
    var booked = num(b.booked), i;

    /* By case type: the named ones, then the rest together ("The rest": a case type of the board can itself be called "Other"), then the rows with no case type. */
    var ct = b.caseTypes || {}, top = (ct.top && typeof ct.top.length === 'number') ? ct.top : [], types = '';
    for (i = 0; i < top.length; i++) if (top[i] && num(top[i].count) > 0) types += row(esc(top[i].label), num(top[i].count));
    if (num(ct.other) > 0) types += row('The rest' + (num(ct.otherTypes) > 0 ? ' (' + num(ct.otherTypes) + (num(ct.otherTypes) === 1 ? ' more type' : ' more types') + ')' : ''), num(ct.other));
    if (num(ct.notRecorded) > 0) types += row('Not recorded', num(ct.notRecorded));
    if (!types) types = '<div style="font-size:12.5px;color:#64748b">None</div>';

    var how = b.how || {}, hows = '';
    for (i = 0; i < HOW.length; i++) hows += row(HOW[i].label, num(how[HOW[i].key]));

    var s = b.sent || {}, sent = num(s.sent), noSent = num(s.signedNoSent);
    var dl = b.deadlines || {};

    var h = '<div class="rp-bd rp-2col" style="margin-bottom:8px">';
    h += '<div class="rp-mini"><h4>By case type — ' + booked + ' booked</h4>' + types + '</div>';
    h += '<div class="rp-mini"><h4>How it was booked — ' + booked + ' booked</h4>' + hows + '</div>';
    h += '<div class="rp-mini"><h4>Retainer sent</h4>'
      + '<div style="font-size:13px;color:#33425a"><b style="color:var(--navy)">' + sent + ' sent in this period; ' + num(s.signedSoFar) + ' of those signed so far</b></div>'
      + (noSent > 0 ? small(noSent + ' signed in this period had no Sent date') : '')
      + '</div>';
    h += '<div class="rp-mini"><h4>Lead deadlines</h4>'
      + '<div style="font-size:13px;color:#33425a"><b style="color:var(--navy)">' + num(dl.count) + '</b> — Website-form leads who gave a deadline in the next ' + (num(dl.days) || 30) + ' days (not a full deadline list)</div>'
      + small('Leads who have signed or are marked Not Wanted are left out. Counted as of today; the Period box does not change it.')
      + small('<a href="/admin/leads">Leads list</a> · <a href="/admin/dashboard?view=deadlines">Client Master → Deadlines</a>')
      + '</div>';
    h += '</div>';
    var t = num(b.testNamed);
    /* the card counts every booking, so it can be above the lists' "booked" by exactly the test bookings */
    h += '<div class="rp-notes" style="margin:0 0 14px"><div>' + FOOTNOTES.join('</div><div>') + '</div>'
      + '<div>Test records are left out of these lists' + (t > 0 ? '; the &#39;Consultations booked&#39; card still counts ' + t + (t === 1 ? ' test booking' : ' test bookings') : '') + '.</div></div>';
    return h;
  }

  return { HOW: HOW, FOOTNOTES: FOOTNOTES, EXISTING_RULE_SINCE: EXISTING_RULE_SINCE, cardNote: cardNote, lists: lists };
}

/** The "Lead deadlines" note with closing on (B-close, NQ3 = A): only when the answer says closed leads were left out. */
const DL_NOTE_LIVE = "small('Leads who have signed or are marked Not Wanted are left out. Counted as of today; the Period box does not change it.')";
const DL_NOTE_CLOSE = "small((dl.closedOut === true ? 'Leads who have signed, are marked Not Wanted or were closed in the Lead plan are left out.' : 'Leads who have signed or are marked Not Wanted are left out.') + ' Counted as of today; the Period box does not change it.')";
/** The page's source: exactly reportBreakdownsUi's own, or — built with closing on — with the note above swapped in. */
function reportBreakdownsSrc(o) {
  const src = reportBreakdownsUi.toString();
  if (!(o && o.close)) return src;
  if (src.split(DL_NOTE_LIVE).length !== 2) throw new Error('reportBreakdownsUi: the Lead deadlines note must occur exactly once');
  return src.split(DL_NOTE_LIVE).join(DL_NOTE_CLOSE);
}

module.exports = { reportBreakdownsUi, reportBreakdownsSrc, DL_NOTE_LIVE, DL_NOTE_CLOSE };
