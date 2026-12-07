'use strict';

/**
 * Week periods on Summary → Reporting (round 3 step 1; switch REPORTS part "periods").
 *
 * Plain browser JavaScript injected with Function#toString (like clientMasterWindows): the one
 * function below refers to nothing outside itself, and it is on the page only when the part is on.
 * Node requires this file for the tests, so they run the very code the page runs.
 *
 * Rules (Faran 2026-12-05):
 *   - A week is Monday to Sunday in Toronto, whatever the browser's time zone. "Today" is the Toronto
 *     calendar day; the Monday and Sunday are then plain day arithmetic, so a clock change in the
 *     week cannot move them.
 *   - Two choices only: "This week" and "Last week". No free From–To box.
 *   - The week is worked out when it is ASKED for (every time the box changes), never when the page
 *     loads: a page left open over a Sunday night still asks for the right week.
 *   - The figures are only drawn from an answer that carries the same week (check): an answer for
 *     any other period — the part switched off on the server, an older server during a deploy — is
 *     said as a failed read, never drawn under the week's name.
 *   - Two quick choices in the box: only the answer to the LAST choice is drawn (begin / stale). An
 *     earlier answer that arrives late — a month's or a week's, good or failed — is dropped, so the
 *     figures can never be for a period other than the one the box shows.
 *   - Follow-up answers (Faran 2026-12-05), both only while a week is chosen: under the week's figures
 *     the line "A retainer sent, signed or paid in the evening can carry the next day's date, so one
 *     from the evening before [the week's Monday] may be counted in this week."; and the small line
 *     above the cards says "by period" where it says "by month". A month and "All time" read as before.
 *   - The chosen week's days are written beside the Period box ("30 Nov – 6 Dec 2026") — the days of the
 *     very question that was asked, so the box and its dates always agree. The words "This week" and
 *     "Last week" in the box carry no dates: they would go stale on a page left open over a Sunday night.
 */

/* eslint-disable no-var */
function reportPeriodsUi() {
  var DAY = 86400000;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /* The Period box's week choices, in the order shown. back = how many weeks before the current one. */
  var WEEKS = [
    { value: 'this-week', label: 'This week', back: 0 },
    { value: 'last-week', label: 'Last week', back: 1 }
  ];

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  /** 'YYYY-MM-DD' → that calendar day as a UTC-midnight time (for day arithmetic only), or NaN. */
  function dayMs(day) {
    var p = String(day == null ? '' : day).split('-');
    if (p.length !== 3 || p[0].length !== 4 || p[1].length !== 2 || p[2].length !== 2) return NaN;
    var y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
    if (!(y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return NaN;
    return Date.UTC(y, m - 1, d);
  }
  function dayOf(ms) { var d = new Date(ms); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  /** The Toronto calendar day for a time (ms or Date) — the same rule as the list engine's torontoToday. */
  function torontoToday(now) { return new Date(now == null ? Date.now() : now).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }); }

  function find(value) {
    for (var i = 0; i < WEEKS.length; i++) if (WEEKS[i].value === value) return WEEKS[i];
    return null;
  }
  /** Is this Period box value one of the week choices (not a month, not "All time")? */
  function isWeek(value) { return !!find(value); }

  /**
   * The week a choice means at the time given: { from, to, query } — its Monday and Sunday in Toronto and the
   * /api/kpis query. null when the value is not a week choice (a month or "All time": the caller asks
   * as it always did). A week whose days cannot be worked out comes back with from and to empty: the
   * server refuses that question, so nothing is ever shown under the wrong name.
   */
  function ask(value, now) {
    var w = find(value);
    if (!w) return null;
    var t = dayMs(torontoToday(now));
    var from = '', to = '';
    if (!isNaN(t)) {
      var monday = t - ((new Date(t).getUTCDay() + 6) % 7) * DAY - w.back * 7 * DAY;
      from = dayOf(monday); to = dayOf(monday + 6 * DAY);
    }
    return { from: from, to: to, query: '?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to) };
  }

  /** Throws unless the answer d is for the week that was asked. A month or "All time" (asked = null) is never checked. */
  function check(asked, d) {
    if (!asked) return;
    var p = d && d.period;
    if (!asked.from || !p || p.from !== asked.from || p.to !== asked.to) throw new Error('the week figures are not available right now');
  }

  /* Each ask of the figures takes the next number; an answer is drawn only while its number is still the latest. */
  var asks = 0;
  function begin() { asks += 1; return asks; }
  function stale(n) { return n !== asks; }

  /** The week choices as <option>s for the Period box — they go above the months. */
  function options() {
    var h = '';
    for (var i = 0; i < WEEKS.length; i++) h += '<option value="' + WEEKS[i].value + '">' + WEEKS[i].label + '</option>';
    return h;
  }

  function dayLabel(day, withYear) {
    var t = dayMs(day);
    if (isNaN(t)) return String(day == null ? '' : day);
    var d = new Date(t);
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + (withYear ? ' ' + d.getUTCFullYear() : '');
  }
  /** "30 Nov – 6 Dec 2026" (the year on both days when they differ) — plain text, for the charts' period tag and beside the Period box. */
  function rangeLabel(p) {
    var from = String((p && p.from) || ''), to = String((p && p.to) || '');
    return dayLabel(from, from.slice(0, 4) !== to.slice(0, 4)) + ' – ' + dayLabel(to, true);
  }

  /**
   * The line under the figures when a week is shown: its days, the reminder that a week's steps are
   * not always the same clients, and — only when there are any — how many records have a date with no readable
   * day (a hand-typed slot): a month still counts those, a week cannot. '' for a month or "All time".
   */
  function note(d) {
    var p = d && d.period;
    if (!p) return '';
    var n = Math.floor(Number(p.unreadable)) || 0;
    var h = '<div class="rp-muted" style="margin:4px 0 0">Monday to Sunday, ' + esc(rangeLabel(p)) + '. The leads, bookings and signings of one week are not always the same clients.';
    if (n > 0) h += ' <b>' + n + (n === 1 ? ' record' : ' records') + ' with an unreadable date</b> — counted under ' + (n === 1 ? 'its' : 'their') + ' month, not in a week.';
    h += '</div>';
    /* Sent, signed and paid stamps made in the evening can carry the next day's date, so one made on the evening
       before the week's Monday may be counted in this week. The day is written like every other day on the page. */
    h += '<div class="rp-muted" style="margin:4px 0 0">A retainer sent, signed or paid in the evening can carry the next day&#39;s date, so one from the evening before ' + esc(dayLabel(String(p.from || ''), true)) + ' may be counted in this week.</div>';
    return h;
  }

  /* The small line above the cards: "by month" as written in the page, "by period" while a week is chosen. */
  var INTRO_MONTH = 'Consultations and retainers by month.';
  var INTRO_PERIOD = 'Consultations and retainers by period.';
  /**
   * Sets that line (el = its element) for the choice in the Period box: week = true for a week choice.
   * Only the first sentence changes, as plain text; a month or "All time" puts the page's own words back.
   */
  function intro(el, week) {
    if (!el) return;
    var t = String(el.textContent == null ? '' : el.textContent);
    var want = week ? t.split(INTRO_MONTH).join(INTRO_PERIOD) : t.split(INTRO_PERIOD).join(INTRO_MONTH);
    if (want !== t) el.textContent = want;
  }

  /**
   * Writes the days of the week that was asked beside the Period box (el = the place for them): "30 Nov – 6 Dec 2026".
   * A month or "All time" (asked = null), or a week whose days could not be worked out: the place is emptied and hidden.
   */
  function dates(el, asked) {
    if (!el) return;
    var t = (asked && asked.from && asked.to) ? rangeLabel(asked) : '';
    el.textContent = t;
    el.hidden = !t;
  }

  return { WEEKS: WEEKS, isWeek: isWeek, ask: ask, check: check, begin: begin, stale: stale, options: options, rangeLabel: rangeLabel, note: note, intro: intro, dates: dates, torontoToday: torontoToday };
}

module.exports = { reportPeriodsUi };
