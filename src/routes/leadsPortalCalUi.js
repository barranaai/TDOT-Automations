'use strict';

/**
 * The Calendar view of the new Leads page (LEADS_NEW_LOOK, group 2a; the demo's pages-dash.js renderCalendar and app.css
 * .calbar / .calgrid / .ev). The left menu's "Calendar" opens it inside the page, like the Dashboard view. READ ONLY:
 * Month and Week, Previous / Today / Next, a meeting-type and a consultant filter, a legend of the booking's state, chips
 * per booking (time, name, consultant, state colour), "+N more" per day (opens that week), and the demo's "Next
 * appointments". A chip opens the lead's side panel when the lead is on the Leads list, else the lead page. Bookings are
 * made and changed on the Consultations page only — a link to it stays in the view.
 *
 * Data: GET /api/leads-portal/cal?from&to (services/leadsPortalCal — the board copy in memory, 0 Monday calls). Days and
 * times are Toronto's, worked out on the server.
 *
 * lpc* functions are sent with toString(), like the others: single quotes, no template text, no backslash, no width test
 * or media listener, no browser storage. The phone look is CSS only (the demo's 860px block: one column).
 */

// The state colours (the demo's APPT_C blue for a booking; gold, green and grey for the app's other states)
const LPC_C = { booked: '#3b6fe0', held: '#b8862b', done: '#2f9e5b', past: '#a0a7b4', cancelled: '#94a3b8' };
const LPC_STATES = ['booked', 'held', 'done', 'past', 'cancelled'];

// ── Pure (tested in Node) ────────────────────────────────────────────────────
function lpcPad(n) { return (n < 10 ? '0' : '') + n; }
/** A Toronto day plus n days (calendar arithmetic on the day itself, no clock). */
function lpcAdd(day, n) {
  var d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)) + n));
  return d.getUTCFullYear() + '-' + lpcPad(d.getUTCMonth() + 1) + '-' + lpcPad(d.getUTCDate());
}
/** The Monday on or before the day (the demo's weeks start on Monday). */
function lpcWeekStart(day) {
  var dow = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)))).getUTCDay();
  return lpcAdd(day, -((dow + 6) % 7));
}
/** The grid's days and title: a month (5 or 6 weeks from Monday) or a week. */
function lpcGrid(mode, anchor) {
  var days = [], i;
  if (mode === 'week') {
    var w0 = lpcWeekStart(anchor);
    for (i = 0; i < 7; i++) days.push(lpcAdd(w0, i));
    return { days: days, title: lpxDayWords(days[0]) + ' – ' + lpxDayWords(days[6]), month: '' };
  }
  var m0 = anchor.slice(0, 8) + '01', g0 = lpcWeekStart(m0);
  var last = lpcAdd(lpcShift('month', m0, 1), -1);
  for (i = 0; i < 42; i++) days.push(lpcAdd(g0, i));
  if (days[35] > last) days = days.slice(0, 35);
  return { days: days, title: lpxMonthWords(anchor.slice(0, 7)), month: anchor.slice(0, 7) };
}
/** Previous / Next: a month (to its first day) or a week. */
function lpcShift(mode, anchor, d) {
  if (mode === 'week') return lpcAdd(anchor, 7 * d);
  var y = Number(anchor.slice(0, 4)), m = Number(anchor.slice(5, 7)) - 1 + d;
  y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
  return y + '-' + lpcPad(m + 1) + '-01';
}
/** The bookings the two filters keep ('' = all; '-' = no value saved). */
function lpcFilter(evs, type, who) {
  return (evs || []).filter(function (x) {
    if (type && (type === '-' ? x.type !== '' : x.type !== type)) return false;
    if (who && (who === '-' ? x.consultant !== '' : x.consultant !== who)) return false;
    return true;
  });
}
/** One chip: the time, the name; consultant, meeting type and state in its label. Escaped. */
function lpcChip(x, W) {
  var C = W.DX_CAL, st = C.status[x.state] || '', t = x.time || C.noTime;
  var label = t + ', ' + x.name + (x.consultant ? ', ' + x.consultant : '') + (x.type ? ', ' + x.type : '') + ', ' + st;
  if (x.state === 'past' && C.pastTip) label += '. ' + C.pastTip;
  var cls = 'lpc-ev' + (x.state === 'cancelled' ? ' cx' : '');
  var inner = '<span class="lpc-t">' + lpxEsc(x.time || '—') + '</span> ' + lpxEsc(x.name) + (x.consultant ? ' <span class="lpc-who">· ' + lpxEsc(x.consultant) + '</span>' : '');
  var style = ' style="--c:' + (LPC_C[x.state] || '#64748b') + '"';
  if (x.list) return '<button type="button" class="' + cls + '"' + style + ' data-lpc-id="' + lpxEsc(x.id) + '" aria-label="' + lpxEsc(label) + '" title="' + lpxEsc(label) + '">' + inner + '</button>';
  return '<a class="' + cls + '"' + style + ' href="/admin/consultation/' + encodeURIComponent(x.id) + '" aria-label="' + lpxEsc(label + '. ' + C.notOnList) + '" title="' + lpxEsc(label + '. ' + C.notOnList) + '">' + inner + '</a>';
}

// ── Runtime ──────────────────────────────────────────────────────────────────
function lpcToday() { var C = LPX.cal; return (C.data && C.data.today) || (LPX.data && LPX.data.today) || ''; }
function lpcRender() {
  var W = LPX.W, C = LPX.cal, D = W.DX_CAL_DEMO, K = W.DX_CAL, box = lpxEl('lpc-body');
  if (!box) return;
  var today = lpcToday(); if (!today) return;
  var anchor = C.anchor || today, g = lpcGrid(C.mode, anchor), d = C.data;
  var opts = function (list, cur, all) {
    return '<option value="">' + lpxEsc(all) + '</option>' + list.map(function (v) { return '<option value="' + lpxEsc(v) + '"' + (v === cur ? ' selected' : '') + '>' + lpxEsc(v) + '</option>'; }).join('');
  };
  var types = (d && d.types) || [], who = (d && d.consultants) || [];
  var evs = d ? lpcFilter(d.events, C.type, C.who) : [];
  var lim = C.mode === 'month' ? 3 : 50;
  var h = '<div class="lpc-tools"><div class="lpx-seg" role="group" aria-label="' + lpxEsc(D.view) + '">'
    + ['month', 'week'].map(function (k) { return '<button type="button" class="lpx-rb' + (C.mode === k ? ' on' : '') + '" data-lpc-mode="' + k + '" aria-pressed="' + (C.mode === k) + '">' + lpxEsc(D[k]) + '</button>'; }).join('') + '</div>'
    + '<label class="lpx-dbf">' + lpxEsc(D.show) + ' <select id="lpc-type">' + opts(types, C.type, K.allTypes) + '</select></label>'
    + '<label class="lpx-dbf">' + lpxEsc(K.consultant) + ' <select id="lpc-who">' + opts(who, C.who, K.allConsultants) + '</select></label>'
    + '<a class="lpx-btn sm lpc-out" href="' + LPX_CONSULT_LINK + 'booked">' + lpxEsc(K.openConsult) + ' ↗</a></div>';
  h += '<div class="lpc-bar"><button type="button" class="lpx-btn sm" data-lpc-nav="-1" aria-label="' + lpxEsc(K.prev + ' ' + D[C.mode].toLowerCase()) + '">‹</button>'
    + '<button type="button" class="lpx-btn sm" data-lpc-nav="0">' + lpxEsc(D.today) + '</button>'
    + '<button type="button" class="lpx-btn sm" data-lpc-nav="1" aria-label="' + lpxEsc(K.nextP + ' ' + D[C.mode].toLowerCase()) + '">›</button>'
    + '<h2 aria-live="polite">' + lpxEsc(g.title) + '</h2>'
    + '<span class="lpc-leg">' + LPC_STATES.map(function (k) { return '<span><i style="background:' + LPC_C[k] + '"></i>' + lpxEsc(K.status[k]) + '</span>'; }).join('') + '</span></div>';
  h += '<p class="lpx-msg lpc-n">' + (d ? evs.length + lpxEsc(K.count) : '') + '</p>';
  h += '<div class="lpc-grid ' + (C.mode === 'week' ? 'week' : 'month') + '">' + D.days.map(function (n) { return '<div class="lpc-ch" aria-hidden="true">' + lpxEsc(n) + '</div>'; }).join('');
  g.days.forEach(function (day) {
    var list = evs.filter(function (x) { return x.day === day; });
    var out = C.mode === 'month' && day.slice(0, 7) !== g.month, isT = day === today;
    h += '<section class="lpc-cd' + (isT ? ' today' : '') + (out ? ' out' : '') + '" aria-label="' + lpxEsc(lpxDayWords(day) + (isT ? ' (' + D.today + ')' : '') + ': ' + list.length) + '">'
      + '<div class="lpc-h"><span class="lpc-dn">' + Number(day.slice(8, 10)) + '</span>' + (isT ? '<span class="lpc-tdy">' + lpxEsc(D.today) + '</span>' : '') + '</div>'
      + list.slice(0, lim).map(function (x) { return lpcChip(x, W); }).join('')
      + (list.length > lim ? '<button type="button" class="lpc-more" data-lpc-day="' + lpxEsc(day) + '">+' + (list.length - lim) + lpxEsc(D.more) + '</button>' : '')
      + '</section>';
  });
  h += '</div>';
  var next = d ? lpcFilter(d.next, C.type, C.who) : [];
  h += '<section class="lpx-card lpc-next" aria-labelledby="lpc-next-h"><h2 id="lpc-next-h">' + lpxEsc(D.next) + '</h2>'
    + (next.length ? '<ul class="lpc-agenda">' + next.map(function (x) {
      return '<li>' + lpcChip(x, W) + '<span class="lpx-msg">' + lpxEsc(lpxDayWords(x.day)) + (x.type ? ' · ' + lpxEsc(x.type) : '') + '</span></li>';
    }).join('') + '</ul>' : '<p class="lpx-msg">' + lpxEsc(d ? D.nothing : '') + '</p>') + '</section>';
  box.innerHTML = h;
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpc-mode]'), function (b) { b.onclick = function () { C.mode = b.getAttribute('data-lpc-mode'); lpcLoad(); }; });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpc-nav]'), function (b) {
    b.onclick = function () { var n = Number(b.getAttribute('data-lpc-nav')); C.anchor = n === 0 ? null : lpcShift(C.mode, C.anchor || lpcToday(), n); lpcLoad(); };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpc-day]'), function (b) { b.onclick = function () { C.mode = 'week'; C.anchor = b.getAttribute('data-lpc-day'); lpcLoad(); }; });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpc-id]'), function (b) { b.onclick = function () { lppOpen(b.getAttribute('data-lpc-id')); }; });
  lpxEl('lpc-type').onchange = function () { C.type = lpxEl('lpc-type').value; lpcRender(); };
  lpxEl('lpc-who').onchange = function () { C.who = lpxEl('lpc-who').value; lpcRender(); };
}
function lpcLoad() {
  var W = LPX.W, C = LPX.cal;
  if (LPX.lapsed) return;
  var today = lpcToday(); if (!today) return;
  var g = lpcGrid(C.mode, C.anchor || today), from = g.days[0], to = g.days[g.days.length - 1], k = from + '|' + to;
  var msg = lpxEl('lpc-msg');
  if (C.cache[k]) { C.data = C.cache[k]; msg.innerHTML = ''; lpcRender(); return; }
  var key = getKey(); if (!key) return;
  var mine = ++C.seq;
  msg.innerHTML = lpxEsc(W.LOADING);
  lpcRender();
  fetch('/api/leads-portal/cal?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to), { credentials: 'same-origin', headers: { 'X-Api-Key': key } })
    .then(function (r) {
      if (r.status === 404) { lpxLapsed(); throw new Error('x'); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (d) {
      if (mine !== C.seq) return;
      if (!d || !d.known) { msg.innerHTML = lpxEsc(W.DX_CAL.notReady); C.data = null; lpcRender(); return; }
      C.cache[k] = d; C.data = d; msg.innerHTML = '';
      lpcRender();
    })
    .catch(function (e) {
      if (mine !== C.seq) return;
      if (e && e.message === 'x') { msg.innerHTML = ''; return; }
      msg.innerHTML = lpxEsc(W.FAILED) + ' <button type="button" class="lpx-link" id="lpc-retry">' + lpxEsc(W.TRY_AGAIN) + '</button>';
      var b = lpxEl('lpc-retry'); if (b) b.onclick = lpcLoad;
    });
}
/** Calendar on / off. On hides the list and the Dashboard; off shows the list (the caller then draws what it opens). */
function lpcSet(on) {
  var C = LPX.cal;
  if (on && LPX.dash && LPX.dash.on) lpdSet(false);
  if (on && LPX.web && LPX.web.on) lpwSet(false);
  if (on && LPX.nur && LPX.nur.on) lpnSet(false);
  C.on = !!on;
  lpxEl('lpc').style.display = C.on ? '' : 'none';
  lpxEl('lpx-listview').style.display = C.on ? 'none' : '';
  lpxEl('lpx-export').style.display = C.on ? 'none' : '';
  if (!C.on) return;
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) { var x = lpxEl(id); if (x) { x.className = 'lpx-btn'; x.setAttribute('aria-pressed', 'false'); } });
  LPX.ticks = {};
  C.cache = {};   // every opening reads the bookings again (from the server's memory)
  lpcLoad();
}
function lpcStart() {
  LPX.cal = { on: false, mode: 'month', anchor: null, type: '', who: '', data: null, cache: {}, seq: 0 };
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) {
    var b = lpxEl(id); if (!b) return;
    var was = b.onclick;
    b.onclick = function (ev) { if (LPX.cal.on) lpcSet(false); if (was) return was(ev); };
  });
}

const PURE = [lpcPad, lpcAdd, lpcWeekStart, lpcGrid, lpcShift, lpcFilter, lpcChip];
const RUNTIME = [lpcToday, lpcRender, lpcLoad, lpcSet, lpcStart];
const LPC_FUNCTIONS = PURE.concat(RUNTIME);

/** The calendar script (after the lpx, lpp, lpk and lpd scripts: it uses their helpers). */
function buildLpcScript() {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return 'var LPC_C=' + json(LPC_C) + ', LPC_STATES=' + json(LPC_STATES) + ';\n' + LPC_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}

/** The view's box (after the Dashboard's). */
function lpcHtml(e, W) {
  return `<section id="lpc" class="lpc" style="display:none" aria-label="${e(W.DX_NAV.calendar)}">
    <div id="lpc-msg" class="lpx-msg" role="status" aria-live="polite"></div>
    <div id="lpc-body"></div>
  </section>`;
}

// The demo's calendar look (app.css .calbar / .cal-leg / .calgrid / .cd / .ev / .more / .agenda), this page only.
const LPC_CSS = `
  .lpc-tools { display:flex; flex-wrap:wrap; gap:10px 14px; align-items:flex-end; margin:4px 0 12px; }
  .lpc-tools .lpc-out { margin-left:auto; text-decoration:none; }
  .lpc-bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px; }
  .lpc-bar h2 { margin:0 10px 0 6px; font-size:19px; }
  .lpc-leg { margin-left:auto; display:flex; gap:14px; flex-wrap:wrap; font-size:12.5px; color:var(--lpx-ink2); }
  .lpc-leg span { display:inline-flex; align-items:center; gap:6px; } .lpc-leg i { width:12px; height:12px; border-radius:3px; display:inline-block; }
  .lpc-n { margin:0 0 8px; }
  .lpc-grid { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:1px; background:var(--lpx-line); border:1px solid var(--lpx-line); border-radius:12px; overflow:hidden; }
  .lpc-ch { background:var(--lpx-panel2); padding:8px 10px; font-size:12px; font-weight:700; color:var(--lpx-ink2); text-transform:uppercase; letter-spacing:.06em; }
  .lpc-cd { background:var(--lpx-panel); min-height:118px; padding:6px 8px 8px; display:flex; flex-direction:column; gap:4px; min-width:0; }
  .lpc-grid.week .lpc-cd { min-height:340px; }
  .lpc-cd.out { background:var(--lpx-panel2); } .lpc-cd.out .lpc-dn { opacity:.5; }
  .lpc-cd.today { box-shadow:inset 0 0 0 2px var(--lpx-gold); }
  .lpc-h { display:flex; align-items:center; justify-content:space-between; }
  .lpc-dn { font-weight:600; font-size:13px; color:var(--lpx-ink2); }
  .lpc-tdy { font-size:11px; font-weight:700; color:var(--lpx-gold-ink); background:var(--lpx-gold-bg); border-radius:10px; padding:0 7px; }
  .lpc-ev { all:unset; box-sizing:border-box; cursor:pointer; display:block; width:100%; font-size:12px; line-height:1.35; padding:3px 6px; border-radius:6px; background:color-mix(in srgb, var(--c) 13%, var(--lpx-panel)); border-left:3px solid var(--c); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--lpx-ink); }
  .lpc-ev:hover { background:color-mix(in srgb, var(--c) 22%, var(--lpx-panel)); }
  .lpc-ev:focus-visible, .lpc-more:focus-visible { outline:3px solid var(--lpx-gold); }
  .lpc-t { font-weight:700; color:color-mix(in srgb, var(--c) 70%, var(--lpx-ink)); }
  .lpc-who { color:var(--lpx-muted); }
  .lpc-ev.cx { text-decoration:line-through; opacity:.6; }
  .lpc-more { all:unset; cursor:pointer; font-size:12px; font-weight:600; color:#1d4ed8; padding:2px 4px; }
  .lpc-next { margin-top:14px; padding:16px 18px; } .lpc-next h2 { font-size:17px; margin:0; }
  .lpc-agenda { list-style:none; margin:10px 0 0; padding:0; display:flex; flex-direction:column; gap:6px; }
  .lpc-agenda li { display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; } .lpc-agenda .lpc-ev { width:auto; max-width:100%; font-size:14px; }
  @media (max-width: 860px) {
    .lpc-grid { grid-template-columns:minmax(0,1fr); } .lpc-ch, .lpc-cd.out { display:none; } .lpc-cd, .lpc-grid.week .lpc-cd { min-height:auto; }
    .lpc-tools { display:block; } .lpc-tools > * { margin:4px 0; } .lpc-tools .lpc-out { margin-left:0; } .lpc-leg { margin-left:0; width:100%; }
  }
`;

module.exports = { buildLpcScript, lpcHtml, LPC_CSS, LPC_FUNCTIONS, PURE, RUNTIME, LPC_C, LPC_STATES, lpcAdd, lpcWeekStart, lpcGrid, lpcShift, lpcFilter, lpcChip, lpcPad };
