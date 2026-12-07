'use strict';

/**
 * The outcome bar on Summary → Reporting (round 3 step 2; switch REPORTS part "outcomes").
 *
 * Plain browser JavaScript injected with Function#toString (like reportPeriodsUi): the one function
 * below refers to nothing outside itself, and it is on the page only when the part is on. Node
 * requires this file for the tests, so they run the very code the page runs.
 *
 * What it draws (Faran 2026-12-06), from the "outcomes" block of the same /api/kpis answer as the cards:
 *   - heading(): the sub-heading "Consultation analytics" above the card row.
 *   - bar(d): under the cards, one stacked bar — "Consultation outcomes — N consultations whose time
 *     has passed in this period" — in six groups that always add up to N; then "X of N signed so far
 *     (Y%) · Z of those have a first payment"; then the two side lines and the footnotes, one note per line.
 *   - A period in which no consultation's time has passed at all (nothing in the bar and nothing left out of
 *     it) says so in one line; the footnotes explain a bar, so they are not drawn without one.
 *   - Every group is also written out as words with its count, so the bar never depends on colour
 *     (a colour-blind reader, a grey printout and a screen reader all get the same numbers).
 *   - The rate (Y%) is the server's: it sends none on a base under 5, and then none is shown.
 *   - The counts are whole numbers the server sent; anything else reads as 0. No name or other text
 *     from a record is ever drawn here.
 *   - An answer with no "outcomes" block (the part switched off on the server, an older server during
 *     a deploy) draws nothing — never an empty bar that would read as "no consultations".
 */

/* eslint-disable no-var */
function reportOutcomesUi() {
  /* The six groups, in the order they are matched and drawn. key = the name in the answer. */
  var GROUPS = [
    { key: 'signed', label: 'Signed', color: 'var(--st-green-solid)' },
    { key: 'retain', label: 'Retain, not signed yet', color: 'var(--st-blue-solid)' },
    { key: 'followUp', label: 'Follow-Up', color: 'var(--st-amber-solid)' },
    { key: 'newsletter', label: 'Newsletter', color: 'var(--st-purple-solid)' },
    { key: 'notWanted', label: 'Not Wanted', color: 'var(--st-red-solid)' },
    { key: 'none', label: 'No outcome yet', color: 'var(--st-grey-solid)' }
  ];
  var FOOTNOTES = [
    '&#39;Time passed&#39; does not mean the client came: a no-show is counted too.',
    '&#39;Signed so far&#39; is low for a recent period and goes up as more clients sign.',
    'The bar counts consultations, not people.',
    /* The row under the cards also has a "Signed" step since 2026-12-07 (the card's number): the note names both. */
    '&#39;Signed&#39; in the bar is not the &#39;Retainers signed&#39; card or the &#39;Signed&#39; step of the Leads → Paid row: those count every retainer signed in the period.',
    'An outcome left from an earlier consultation on the same record counts for the later one.'
  ];

  /** A count from the answer: a whole number, never below 0; anything else is 0. */
  function num(v) { var n = Math.floor(Number(v)); return (isFinite(n) && n > 0) ? n : 0; }

  /** The sub-heading above the card row. */
  function heading() {
    return '<h3 class="rp-oc-h" style="font-size:13px;font-weight:800;color:var(--navy);margin:0 0 10px">Consultation analytics</h3>';
  }

  /** The bar with its lines, for the answer d. '' when the answer carries no outcomes block. */
  function bar(d) {
    var o = d && d.outcomes;
    if (!o || typeof o !== 'object') return '';
    var g = o.groups || {};
    var n = num(o.base), i, c, said = [], segs = '', list = '';
    for (i = 0; i < GROUPS.length; i++) {
      c = num(g[GROUPS[i].key]);
      said.push(GROUPS[i].label + ' ' + c);
      if (c > 0 && n > 0) segs += '<span title="' + GROUPS[i].label + ': ' + c + '" style="display:block;height:100%;width:' + (Math.round((c / n) * 10000) / 100) + '%;background:' + GROUPS[i].color + ';box-shadow:inset -1px 0 0 #fff"></span>';
      list += '<span style="display:inline-flex;align-items:center;gap:6px;margin:0 16px 4px 0;font-size:12.5px;color:#33425a">'
        + '<span aria-hidden="true" style="display:inline-block;width:10px;height:10px;border-radius:2px;background:' + GROUPS[i].color + '"></span>'
        + GROUPS[i].label + ' <b style="color:var(--navy);font-variant-numeric:tabular-nums">' + c + '</b></span>';
    }
    var h = '<div class="rp-oc" style="background:#fff;border:1px solid #eef2f7;border-radius:12px;padding:14px 16px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.06)">';
    h += '<div style="font-size:13px;font-weight:700;color:var(--navy);margin-bottom:8px">Consultation outcomes — ' + n + (n === 1 ? ' consultation' : ' consultations') + ' whose time has passed in this period</div>';
    if (n > 0) {
      h += '<div role="img" aria-label="' + said.join(', ') + '" style="display:flex;height:18px;border-radius:6px;overflow:hidden;background:#eef2f7;margin-bottom:8px">' + segs + '</div>';
      h += '<div style="display:flex;flex-wrap:wrap">' + list + '</div>';
      var rate = (o.signedRate == null || !isFinite(Number(o.signedRate))) ? '' : ' (' + Number(o.signedRate) + '%)';
      h += '<div style="font-size:13px;color:#33425a;margin-top:6px"><b>' + num(o.signed) + ' of ' + n + ' signed so far' + rate + '</b> · ' + num(o.signedPaid) + ' of those have a first payment</div>';
    }
    var e = num(o.existingClient), noHeld = num(o.noHeldDate);
    /* Nothing in the bar and nothing left out of it (no existing-client consultation, no test record): no time has passed at all. */
    var nothing = n === 0 && e === 0 && num(o.testNamed) === 0;
    if (nothing) h += '<div class="rp-muted" style="margin:0">No consultation time has passed in this period.</div>';
    if (e > 0) h += '<div class="rp-muted" style="margin:6px 0 0">' + e + (e === 1 ? ' existing-client consultation' : ' existing-client consultations') + ', not in the bar</div>';
    if (noHeld > 0) h += '<div class="rp-muted" style="margin:4px 0 0">' + noHeld + ' of the ' + n + ' have no Consultation Held date on the record, so the &#39;Consultations held&#39; card does not count them</div>';
    if (!nothing) h += '<div class="rp-notes"><div>' + FOOTNOTES.join('</div><div>') + '</div></div>';
    h += '</div>';
    return h;
  }

  return { GROUPS: GROUPS, FOOTNOTES: FOOTNOTES, heading: heading, bar: bar };
}

module.exports = { reportOutcomesUi };
