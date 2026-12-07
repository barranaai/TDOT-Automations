'use strict';

/**
 * The per-consultant table on Summary → Reporting (round 3 step 6; switch REPORT_CONSULTANTS).
 *
 * Plain browser JavaScript injected with Function#toString (like reportPeriodsUi, reportOutcomesUi,
 * reportBreakdownsUi and reportChecksUi): the one function below refers to nothing outside itself, and
 * it is on the page only when the switch is on. Node requires this file for the tests, so they run the
 * very code the page runs.
 *
 * What it draws (Faran 2026-12-07), from the answer of /admin/reports/consultants — NOT from /api/kpis:
 *   - slot(): an empty place, last in the Reporting figures. It stays empty for everyone who is not a
 *     listed viewer (the server refuses them, and nothing is drawn — no message either).
 *   - table(t): one row per consultant — booked, time passed, outcome recorded, signed so far — and a
 *     total row. The server sends a row by name only for the two consultants; everyone else a record names
 *     comes as one row, "Others", with a footnote saying what it is.
 *     The rate is the server's: it sends one only for the two RCICs and only on 10 or more,
 *     and where it sends none a dash is drawn. No money column. The rows come in the server's order
 *     (the consultants by name, then "Others", then "Unassigned"); nothing here sorts.
 *   - A consultant's name is text from a record: it is always escaped before it is drawn. The counts
 *     are whole numbers the server sent; anything else reads as 0.
 *   - begin() / stale(): only the answer to the LAST question is drawn, so a slow answer for an earlier
 *     period never lands under the figures of a later one.
 *   - An answer with no table in it draws nothing.
 *   - The first footnote is the plan's, with one word changed: the new cards never say "retained", so it
 *     reads "so the retainer could be sent".
 */

/* eslint-disable no-var */
function reportConsultantsUi() {
  var URL = '/admin/reports/consultants';
  var FOOTNOTES = [
    'The consultant is the one on the record now. A consultation moved to an RCIC so the retainer could be sent counts for that RCIC.',
    'No-shows, phone work and work outside the app are not visible. The two consultants see different case types.',
    'Others = consultations assigned to someone who is not one of the two consultants.',
    'Time passed is not attendance; a no-show counts.',
    'Test records and existing-client consultations are left out, as in the outcome bar.'
  ];
  var asked = 0;

  /** A count from the answer: a whole number, never below 0; anything else is 0. */
  function num(v) { var n = Math.floor(Number(v)); return (isFinite(n) && n > 0) ? n : 0; }
  /** Text from a record, made safe to draw. */
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** A new question is being asked: its number. */
  function begin() { asked += 1; return asked; }
  /** Has a later question been asked since this one? */
  function stale(n) { return n !== asked; }

  /** The empty place the table is drawn into. */
  function slot() { return '<div id="rp-consultants"></div>'; }

  function cell(v, bold) { return '<td style="padding:6px 10px;text-align:right;font-variant-numeric:tabular-nums' + (bold ? ';font-weight:700' : '') + '">' + v + '</td>'; }

  /** The table for the answer t. '' when the answer carries no table. */
  function table(t) {
    var c = t && t.consultants;
    if (!c || typeof c !== 'object' || Object.prototype.toString.call(c.rows) !== '[object Array]') return '';
    var min = num(c.rateMin) || 10, tot = c.totals || {}, i, r, rate, body = '';
    for (i = 0; i < c.rows.length; i++) {
      r = c.rows[i] || {};
      rate = (r.signedRate == null || !isFinite(Number(r.signedRate))) ? '<span style="color:#8a94a6">—</span>' : Number(r.signedRate) + '%';
      body += '<tr style="border-top:1px solid #eef2f7"><td style="padding:6px 10px;text-align:left">' + esc(r.name) + '</td>'
        + cell(num(r.booked)) + cell(num(r.timePassed)) + cell(num(r.outcomeRecorded)) + cell(num(r.signed)) + cell(rate) + '</tr>';
    }
    var th = 'padding:6px 10px;text-align:right;font-size:12px;color:#5b6b85;font-weight:700';
    var h = '<div class="rp-pc" style="background:#fff;border:1px solid #eef2f7;border-radius:12px;padding:14px 16px;margin-top:14px;box-shadow:0 1px 3px rgba(0,0,0,.06)">';
    h += '<div style="font-size:13px;font-weight:700;color:var(--navy);margin-bottom:2px">By consultant</div>';
    h += '<div class="rp-muted" style="margin:0 0 8px">Shown to the listed viewers only — the rest of the team does not see this table.</div>';
    if (!c.rows.length) h += '<div class="rp-muted">No booked consultations in this period.</div>';
    else {
      h += '<div style="overflow-x:auto"><table style="border-collapse:collapse;width:100%;font-size:13px;color:#33425a"><thead><tr>'
        + '<th scope="col" style="' + th + ';text-align:left">Consultant</th><th scope="col" style="' + th + '">Booked</th><th scope="col" style="' + th + '">Time passed</th>'
        + '<th scope="col" style="' + th + '">Outcome recorded</th><th scope="col" style="' + th + '">Signed so far</th><th scope="col" style="' + th + '">Signed so far, % of time passed</th>'
        + '</tr></thead><tbody>' + body
        + '<tr style="border-top:2px solid #d9e1ec"><td style="padding:6px 10px;text-align:left;font-weight:700">Total</td>'
        + cell(num(tot.booked), true) + cell(num(tot.timePassed), true) + cell(num(tot.outcomeRecorded), true) + cell(num(tot.signed), true) + cell('') + '</tr>'
        + '</tbody></table></div>';
    }
    h += '<div class="rp-muted" style="margin:8px 0 0">A percentage is shown only for the two RCICs, and only on ' + min + ' or more consultations whose time has passed. ' + FOOTNOTES.join(' ') + '</div>';
    h += '</div>';
    return h;
  }

  return { URL: URL, FOOTNOTES: FOOTNOTES, begin: begin, stale: stale, slot: slot, table: table };
}

module.exports = { reportConsultantsUi };
