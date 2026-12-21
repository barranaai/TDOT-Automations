'use strict';

/**
 * The Webinar Pipeline view of the new Leads page (LEADS_NEW_LOOK, group 2b; the demo's pages-mkt.js renderPipeline,
 * MKT-01..05, NAV-05). The left menu's "Webinar Pipeline" opens it inside the page, like the Calendar and the Dashboard.
 * READ ONLY: stage tabs with counts, a name search, a Table / Kanban switch (the board has NO drag and no stage picker —
 * decisions-final: no stage drag, no inline stage change). A row or card opens the lead's side panel, whose existing
 * "Send webinar email" button stays the only action.
 *
 * The leads: every Webinar lead on the Leads list (lpsIsWebinar; test records left out). Its stage is worked out from what
 * is recorded, never typed (lpwStage):
 *   closed    the lead is closed or Not Wanted
 *   booked    a consultation booking on the lead (Booking Status other than Not Yet / Cancelled / Abandoned)
 *   sent      the app's "Webinar email sent" note was seen in the board-wide notes copy (row.webSent, server side)
 *   referred  the rest — an email NOT seen is said so ("Not seen in recent notes — open to check"), never "not sent"
 * Data: the list answer already loaded (GET /api/leads-portal; webSince / webSent / webNotes from leadsPortalData) —
 * 0 new requests, 0 Monday calls.
 *
 * lpw* functions are sent with toString(), like the others: single quotes, no template text, no backslash, no width test
 * or media listener, no browser storage. The phone look is CSS only (the demo's 860px block).
 */

const LPW_STAGES = ['referred', 'sent', 'booked', 'closed'];
const LPW_C = { referred: '#64748b', sent: '#3b6fe0', booked: '#2f9e5b', closed: '#94a3b8' };

// ── Pure (tested in Node) ────────────────────────────────────────────────────
/** A booking on the row (the list row says 'Not Yet' for none). */
function lpwBooked(row) {
  var bs = String((row && row.bookingStatus) || '');
  return !!bs && bs !== 'Not Yet' && bs !== 'Cancelled' && bs !== 'Abandoned';
}
/** The derived stage of a Webinar row. */
function lpwStage(row) {
  if (row.home === 'closed') return 'closed';
  if (lpwBooked(row)) return 'booked';
  if (row.home === 'not-wanted') return 'closed';
  if (row.webSent) return 'sent';
  return 'referred';
}
/** The Webinar rows (test records left out), newest referral first. */
function lpwRows(rows) {
  return (rows || []).filter(function (r) { return r && !r.test && lpsIsWebinar(r); }).slice().sort(function (a, b) {
    var x = String(a.webSince || a.createdDay || ''), y = String(b.webSince || b.createdDay || '');
    return x < y ? 1 : x > y ? -1 : String(a.name || '').localeCompare(String(b.name || ''));
  });
}
/** Counts per stage, and 'all'. */
function lpwCounts(rows) {
  var c = { all: 0, referred: 0, sent: 0, booked: 0, closed: 0 };
  (rows || []).forEach(function (r) { c.all++; c[lpwStage(r)]++; });
  return c;
}
/** The rows a stage tab and the name search keep ('' = all stages). */
function lpwPick(rows, stage, q) {
  var n = String(q || '').trim().toLowerCase();
  return (rows || []).filter(function (r) {
    if (stage && lpwStage(r) !== stage) return false;
    if (n && String(r.name || '').toLowerCase().indexOf(n) < 0) return false;
    return true;
  });
}
/** The Webinar email cell: the day seen, or an honest "not seen" (never "not sent"). Escaped. */
function lpwSentCell(row, notesReady, W) {
  var K = W.DX_WEB;
  if (!row.webSent && row.webinar !== true && row.webinar !== 'Yes' && K.noMarkTip) return '<span class="lpx-msg" title="' + lpxEsc(K.noMarkTip) + '">' + lpxEsc(K.noMark) + '</span>';
  if (row.webSent) return '<span class="lpw-ok">' + lpxEsc(lpxDayWords(row.webSent)) + '</span>';
  return '<span class="lpx-msg" title="' + lpxEsc(K.notSeenTip) + '">' + lpxEsc(notesReady ? K.notSeen : K.notesLoading) + '</span>';
}
/** The Booking cell: the booking's status, or the demo's "Not booked". Escaped. */
function lpwBookCell(row, W) {
  if (lpwBooked(row)) return lpxPill('green', String(row.bookingStatus));
  if (row.bookingStatus === 'Cancelled') return lpxPill('grey', W.DX_CAL.status.cancelled);
  return '<span class="lpx-msg">' + lpxEsc(W.DX_WEB_DEMO.notBooked) + '</span>';
}
/** The Qualification badge: the Leads table's own (lpxCatBtn), as a plain badge here (the row opens the panel). Escaped. */
function lpwQual(row) {
  return lpxCatBtn(row.home, '').replace('<button type="button" ', '<span ').replace('</button>', '</span>');
}
/** The Referred cell: the day the Outcome Webinar was set. Who referred is not recorded, so no "by" is shown. Escaped. */
function lpwRefCell(row) {
  return row.webSince ? '<span class="nowrap">' + lpxEsc(lpxDayWords(row.webSince)) + '</span>' : '—';
}
/** The Appointment cell: the booked slot's Toronto day and time, only while there is a booking. Escaped. */
function lpwApptCell(row, W) {
  var v = String(row.webSlot || '');
  if (!lpwBooked(row) || !lpxIsDay(v.slice(0, 10))) return '—';
  var tm = /^[0-9]{2}:[0-9]{2}$/.test(v.slice(11)) ? ' ' + v.slice(11) : '';
  return '<span class="nowrap" title="' + lpxEsc(W.DX_WEB.apptTip) + '">' + lpxEsc(lpxDayWords(v.slice(0, 10)) + tm) + '</span>';
}
/** The Payment cell: a status only (never an amount or a reference), and only while there is a booking. Escaped. */
function lpwPayCell(row, W) {
  if (!lpwBooked(row)) return '—';
  var k = row.webPay, D = W.DX_WEB_DEMO.pay, K = W.DX_WEB.pay;
  if (k === 'paid') return lpxPill('green', K.paid, W.DX_WEB.payTip);
  if (k === 'invoice') return lpxPill('blue', K.invoice, W.DX_WEB.payTip);
  if (k === 'waived') return lpxPill('blue', D.waived, W.DX_WEB.payTip);
  if (k === 'none') return lpxPill('grey', D.none, W.DX_WEB.payTip);
  return '—';
}
/** The table: the demo's columns (pages-mkt.js) the app can fill. Escaped; a row is a button-like line that opens the panel. */
function lpwTable(rows, notesReady, W) {
  var H = W.DX_WEB.head, HD = W.DX_WEB_DEMO.head, none = '—';
  var head = [HD.name, HD.qual, HD.referred, H.owner, H.sent, HD.booking, HD.appt, HD.pay].map(function (k) { return '<th scope="col">' + lpxEsc(k) + '</th>'; }).join('');
  var body = rows.map(function (r) {
    var id = lpxEsc(String(r.id));
    return '<tr class="lpw-row" data-lpw-id="' + id + '" tabindex="0" aria-label="' + lpxEsc((r.name || none) + ': ' + (W.DX_ROW_OPEN || '')) + '">'
      + '<td><b>' + lpxEsc(r.name || none) + '</b> <span class="lpx-msg">#' + id + '</span>' + (r.service ? '<div class="lpx-msg">' + lpxEsc(r.service) + '</div>' : '') + '</td>'
      + '<td>' + lpwQual(r) + '</td>'
      + '<td>' + lpwRefCell(r) + '</td>'
      + '<td>' + lpxEsc(r.owner || none) + '</td>'
      + '<td>' + lpwSentCell(r, notesReady, W) + '</td>'
      + '<td>' + lpwBookCell(r, W) + '</td>'
      + '<td>' + lpwApptCell(r, W) + '</td>'
      + '<td>' + lpwPayCell(r, W) + '</td></tr>';
  }).join('');
  return '<div class="lpx-card lpw-card"><table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}
/** The board: one column per derived stage, cards that open the panel. No drag, no stage picker. */
function lpwBoard(rows, notesReady, W) {
  var K = W.DX_WEB;
  return '<div class="lpw-board">' + LPW_STAGES.map(function (s) {
    var list = rows.filter(function (r) { return lpwStage(r) === s; });
    return '<section class="lpw-col" style="--c:' + LPW_C[s] + '" aria-label="' + lpxEsc(K.stages[s] + ': ' + list.length) + '"><h3><span>' + lpxEsc(K.stages[s]) + '</span><span class="lpx-msg">' + list.length + '</span></h3>'
      + list.map(function (r) {
        return '<article class="lpw-kc" data-lpw-id="' + lpxEsc(String(r.id)) + '" tabindex="0" role="button" aria-label="' + lpxEsc((r.name || '—') + ': ' + (W.DX_ROW_OPEN || '')) + '"><b>' + lpxEsc(r.name || '—') + '</b>'
          + '<div class="lpx-msg">' + lpxEsc(r.service || '') + '</div>'
          + '<div class="lpw-meta">' + (r.webSince ? lpxEsc(W.DX_WEB_DEMO.referred + ' ' + lpxDayWords(r.webSince)) + ' · ' : '') + lpwSentCell(r, notesReady, W) + '</div>'
          + (r.owner ? '<div class="lpx-msg">' + lpxEsc(r.owner) + '</div>' : '') + '</article>';
      }).join('') + '</section>';
  }).join('') + '</div>';
}

// ── Runtime ──────────────────────────────────────────────────────────────────
function lpwRender() {
  var W = LPX.W, P = LPX.web, K = W.DX_WEB, D = W.DX_WEB_DEMO, box = lpxEl('lpw-body');
  if (!box || !LPX.data) return;
  var all = lpwRows(LPX.data.leads), c = lpwCounts(all), ready = !!LPX.data.webNotes;
  var rows = lpwPick(all, P.stage, P.q);
  var tabs = [['', D.all]].concat(LPW_STAGES.map(function (s) { return [s, K.stages[s]]; }));
  var unknown = all.filter(function (r) { return lpwStage(r) === 'referred'; }).length;
  var h = '<div class="lpw-tools"><div class="lpx-seg" role="group" aria-label="' + lpxEsc(K.view) + '">'
    + ['table', 'board'].map(function (m) { return '<button type="button" class="lpx-rb' + (P.mode === m ? ' on' : '') + '" data-lpw-mode="' + m + '" aria-pressed="' + (P.mode === m) + '">' + lpxEsc(m === 'table' ? D.table : D.kanban) + '</button>'; }).join('') + '</div>'
    + '<input type="search" id="lpw-q" placeholder="' + lpxEsc(D.search) + '" aria-label="' + lpxEsc(D.searchLabel) + '" autocomplete="off"></div>';
  h += '<div class="lpx-tabs lpw-tabs" role="tablist" aria-label="' + lpxEsc(K.view) + '">' + tabs.map(function (t) {
    var on = P.stage === t[0];
    return '<button type="button" role="tab" class="lpx-tab' + (on ? ' on' : '') + '" data-lpw-stage="' + t[0] + '" aria-selected="' + on + '" tabindex="' + (on ? '0' : '-1') + '">' + lpxEsc(t[1]) + ' <span class="lpx-tn">' + c[t[0] || 'all'] + '</span></button>';
  }).join('') + '</div>';
  h += '<p class="lpx-msg lpw-note">' + lpxEsc(K.action) + '</p>'
    + '<details class="lpw-how"><summary>' + lpxEsc(K.how) + '</summary><p class="lpx-msg">' + lpxEsc(K.stageTip) + (unknown ? ' ' + unknown + lpxEsc(K.unknownN) + '.' : '') + '</p></details>';
  if (!rows.length) h += '<div class="lpx-card lpw-empty"><p class="lpx-msg">' + lpxEsc(K.empty) + '</p></div>';
  else h += P.mode === 'board' ? lpwBoard(rows, ready, W) : lpwTable(rows, ready, W);
  box.innerHTML = h;
  var q = lpxEl('lpw-q'); q.value = P.q;
  q.oninput = function () { P.q = q.value; lpwRender(); var n = lpxEl('lpw-q'); if (n) { n.focus(); try { n.setSelectionRange(n.value.length, n.value.length); } catch (e) { /* not a text box */ } } };
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpw-mode]'), function (b) { b.onclick = function () { P.mode = b.getAttribute('data-lpw-mode'); lpwRender(); }; });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpw-stage]'), function (b) {
    b.onclick = function () { P.stage = b.getAttribute('data-lpw-stage'); lpwRender(); var n = box.querySelector('[data-lpw-stage="' + P.stage + '"]'); if (n && n.focus) n.focus(); };
    b.onkeydown = function (e) {
      var list = Array.prototype.slice.call(box.querySelectorAll('[data-lpw-stage]')), i = list.indexOf(b);
      var to = lpxTabNext(list.length, i, e && e.key);
      if (to < 0 || to === i) return;
      if (e.preventDefault) e.preventDefault();
      list[to].onclick();
    };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpw-id]'), function (el) {
    var id = el.getAttribute('data-lpw-id');
    el.onclick = function () { lppOpen(id); };
    el.onkeydown = function (e) { if (!e || e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return; if (e.preventDefault) e.preventDefault(); lppOpen(id); };
  });
}
/** Webinar Pipeline on / off. On hides the list, the Calendar and the Dashboard; off shows the list. */
function lpwSet(on) {
  var P = LPX.web;
  if (on && LPX.dash && LPX.dash.on) lpdSet(false);
  if (on && LPX.cal && LPX.cal.on) lpcSet(false);
  if (on && LPX.nur && LPX.nur.on) lpnSet(false);
  P.on = !!on;
  lpxEl('lpw').style.display = P.on ? '' : 'none';
  lpxEl('lpx-listview').style.display = P.on ? 'none' : '';
  lpxEl('lpx-export').style.display = P.on ? 'none' : '';
  if (!P.on) return;
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) { var x = lpxEl(id); if (x) { x.className = 'lpx-btn'; x.setAttribute('aria-pressed', 'false'); } });
  LPX.ticks = {};
  lpwRender();
}
function lpwStart() {
  LPX.web = { on: false, mode: 'table', stage: '', q: '' };
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) {
    var b = lpxEl(id); if (!b) return;
    var was = b.onclick;
    b.onclick = function (ev) { if (LPX.web.on) lpwSet(false); if (was) return was(ev); };
  });
}

const PURE = [lpwBooked, lpwStage, lpwRows, lpwCounts, lpwPick, lpwSentCell, lpwBookCell, lpwQual, lpwRefCell, lpwApptCell, lpwPayCell, lpwTable, lpwBoard];
const RUNTIME = [lpwRender, lpwSet, lpwStart];
const LPW_FUNCTIONS = PURE.concat(RUNTIME);

/** The view's script (after the lpx, lpp, lpk, lpd, lpc and lps scripts: it uses their helpers). */
function buildLpwScript() {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return 'var LPW_STAGES=' + json(LPW_STAGES) + ', LPW_C=' + json(LPW_C) + ';\n' + LPW_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}

/** The view's box (after the Calendar's). */
function lpwHtml(e, W) {
  return `<section id="lpw" class="lpw" style="display:none" aria-label="${e(W.DX_NAV.webinar)}">
    <div id="lpw-body"></div>
  </section>`;
}

// The demo's pipeline look (app.css .views / .kan / .col / .kc), this page only.
const LPW_CSS = `
  .lpw-tools { display:flex; flex-wrap:wrap; gap:10px 14px; align-items:center; margin:4px 0 10px; }
  .lpw-tools input[type=search] { min-width:220px; }
  .lpw-note { margin:6px 0 4px; }
  .lpw-how { margin:0 0 10px; font-size:13px; } .lpw-how summary { cursor:pointer; color:var(--lpx-muted); } .lpw-how p { margin:6px 0 0; }
  .lpw-row { cursor:pointer; } .lpw-row:hover { background:var(--lpx-panel2); } .lpw-row:focus-visible, .lpw-kc:focus-visible { outline:3px solid var(--lpx-gold); }
  .lpw-ok { color:#1d4ed8; font-weight:600; }
  .lpw-empty { padding:24px; text-align:center; }
  .lpw-board { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; align-items:start; }
  .lpw-col { background:var(--lpx-panel2); border:1px solid var(--lpx-line); border-top:3px solid var(--c); border-radius:12px; padding:10px; display:flex; flex-direction:column; gap:8px; min-width:0; }
  .lpw-col h3 { display:flex; justify-content:space-between; margin:0 0 2px; font-size:14px; }
  .lpw-kc { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:10px; padding:9px 10px; cursor:pointer; display:flex; flex-direction:column; gap:3px; font-size:13px; }
  .lpw-kc:hover { box-shadow:0 2px 8px rgb(15 18 24 / .08); }
  .lpw-meta { font-size:12.5px; }
  @media (max-width: 1000px) { .lpw-board { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  @media (max-width: 860px) { .lpw-board { grid-template-columns:minmax(0,1fr); } .lpw-tools input[type=search] { min-width:0; width:100%; } }
`;

module.exports = { buildLpwScript, lpwHtml, LPW_CSS, LPW_FUNCTIONS, PURE, RUNTIME, LPW_STAGES, LPW_C, lpwBooked, lpwStage, lpwRows, lpwCounts, lpwPick };
