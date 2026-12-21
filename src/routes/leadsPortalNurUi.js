'use strict';

/**
 * The Nurturing view of the new Leads page (LEADS_NEW_LOOK, group 2c; the demo's pages-dash.js renderNurturing and
 * pages-mkt.js audiences, N01 / MKT-11 / MKT-14 / MKT-16). The left menu's "Nurturing" opens it inside the page, like the
 * Webinar Pipeline. READ ONLY: no sending, no campaigns, no consent is ever claimed.
 *
 * Four audiences, built only from the list answer already loaded (GET /api/leads-portal) — 0 new requests, 0 Monday calls:
 *   future      Future Potential: an open lead in the Future Potential category tab (row.home 'future': classified
 *               Future Potential, or the Outcome Webinar / the webinar mark)
 *   awaiting    Leads awaiting future outreach (the demo's own name): a Webinar Pipeline lead at Referred — no booking, the
 *               Webinar email not seen in recent notes (the pipeline's own rule, lpwBooked / lpwStage)
 *   newsletter  Newsletter: Outcome Newsletter
 *   nofit       No current service fit: an open lead in that category tab (row.home 'no-fit'). The app marks No Current
 *               Service Fit by setting the Outcome to Newsletter, so these people are also in Newsletter — the card says so.
 * Every audience EXCLUDES the Not Wanted list and closed leads; those that would otherwise be in it are listed with the
 * reason (worked out from the same row: the outcome first, then the classification, as leadPlanRules.homeOf reads it).
 * Test records are left out.
 *
 * lpn* functions are sent with toString(), like the others: single quotes, no template text, no backslash, no width test
 * or media listener, no browser storage. The phone look is CSS only.
 */

const LPN_AUDS = ['future', 'awaiting', 'newsletter', 'nofit'];

// ── Pure (tested in Node) ────────────────────────────────────────────────────
/** Excluded from every audience: closed, or on the Not Wanted list ('' = not excluded). */
function lpnExcl(row) {
  if (row.home === 'closed') return 'closed';
  if (row.home === 'not-wanted') return String(row.outcome || '').trim().toLowerCase() === 'not wanted' ? 'notWanted' : 'notOpen';
  return '';
}
/** The category the row would sit in without its closure / Not Wanted: the outcome first, then the classification. */
function lpnBase(row) {
  if (row.outcome === 'Newsletter') return 'no-fit';
  if (lpsIsWebinar(row)) return 'future';
  if (row.lane === 'blue') return 'future';
  return '';
}
/** Leads awaiting future outreach (the demo's 'awaiting'): a Webinar Pipeline lead at Referred before any closure — no
 *  booking and the Webinar email not seen in recent notes. The same rule as the pipeline's lpwBooked / lpwStage. */
function lpnAwaiting(row) {
  if (!lpsIsWebinar(row)) return false;
  var bs = String(row.bookingStatus || '');
  if (bs && bs !== 'Not Yet' && bs !== 'Cancelled' && bs !== 'Abandoned') return false;
  return !row.webSent;
}
/** Is the row a member of the audience (before exclusion)? */
function lpnMember(row, aud) {
  var ex = !!lpnExcl(row);
  if (aud === 'newsletter') return row.outcome === 'Newsletter';
  if (aud === 'awaiting') return lpnAwaiting(row);
  if (aud === 'future') return ex ? lpnBase(row) === 'future' : row.home === 'future';
  if (aud === 'nofit') return ex ? lpnBase(row) === 'no-fit' : row.home === 'no-fit';
  return false;
}
/** The audience's name: Future Potential is the demo's own word. */
function lpnName(aud, W) { return aud === 'future' ? W.DX_NUR_DEMO.future : aud === 'awaiting' ? W.DX_NUR_DEMO.awaiting : W.DX_NUR.aud[aud]; }
/** The audience's description. */
function lpnDesc(aud, W) { return aud === 'awaiting' ? W.DX_NUR.awaitDesc : W.DX_NUR.desc[aud]; }
/** Why the row is in the audience (a key of DX_NUR.why). */
function lpnWhy(row, aud) {
  if (aud === 'future') return lpsIsWebinar(row) ? 'webinar' : 'classified';
  if (aud === 'awaiting') return 'await';
  return 'newsletter';
}
/** One audience: { inRows, outRows } — members newest received first, excluded after them. Test records left out. */
function lpnSplit(rows, aud) {
  var inRows = [], outRows = [];
  (rows || []).forEach(function (r) {
    if (!r || r.test || !lpnMember(r, aud)) return;
    (lpnExcl(r) ? outRows : inRows).push(r);
  });
  var by = function (a, b) {
    var x = String(a.createdDay || ''), y = String(b.createdDay || '');
    return x < y ? 1 : x > y ? -1 : String(a.name || '').localeCompare(String(b.name || ''));
  };
  inRows.sort(by); outRows.sort(by);
  return { inRows: inRows, outRows: outRows };
}
/** The reason cell: in (with why) or excluded (with the exclusion). Escaped. */
function lpnReasonCell(row, aud, W) {
  var K = W.DX_NUR, ex = lpnExcl(row);
  if (ex) return lpxPill('grey', K.excl[ex]);
  var w = lpnWhy(row, aud);
  return lpxPill('green', K.inWord) + ' <span class="lpx-msg">' + lpxEsc(w === 'await' ? K.whyAwait : K.why[w]) + '</span>';
}
/** The audience cards (a radio group, the demo's .aud list). Escaped. */
function lpnCards(rows, sel, W) {
  var K = W.DX_NUR;
  return '<div class="lpn-list" role="radiogroup" aria-label="' + lpxEsc(W.DX_NUR_DEMO.audiences) + '">' + LPN_AUDS.map(function (a) {
    var s = lpnSplit(rows, a), on = sel === a;
    return '<button type="button" role="radio" class="lpn-aud' + (on ? ' on' : '') + '" data-lpn-aud="' + a + '" aria-checked="' + on + '" tabindex="' + (on ? '0' : '-1') + '">'
      + '<b>' + lpxEsc(lpnName(a, W)) + '</b><span class="lpx-msg">' + lpxEsc(lpnDesc(a, W)) + '</span>'
      + '<span class="lpn-n"><span><b>' + s.inRows.length + '</b> ' + lpxEsc(K.inWord) + '</span><span class="lpn-x"><b>' + s.outRows.length + '</b> ' + lpxEsc(K.exWord) + '</span></span></button>';
  }).join('') + '</div>';
}
/** The member table of one audience (members, then excluded). A row opens the side panel. Escaped. */
function lpnTable(rows, aud, W) {
  var K = W.DX_NUR, H = K.head, none = '—', s = lpnSplit(rows, aud), all = s.inRows.concat(s.outRows);
  if (!all.length) return '<p class="lpx-msg lpn-empty">' + lpxEsc(K.empty) + '</p>';
  var head = ['name', 'service', 'source', 'received', 'reason'].map(function (k) { return '<th scope="col">' + lpxEsc(H[k]) + '</th>'; }).join('');
  var body = all.map(function (r) {
    var id = lpxEsc(String(r.id));
    return '<tr class="lpn-row' + (lpnExcl(r) ? ' ex' : '') + '" data-lpn-id="' + id + '" tabindex="0" aria-label="' + lpxEsc((r.name || none) + ': ' + (W.DX_ROW_OPEN || '')) + '">'
      + '<td><b>' + lpxEsc(r.name || none) + '</b> <span class="lpx-msg">#' + id + '</span></td>'
      + '<td>' + lpxEsc(r.service || none) + '</td>'
      + '<td>' + lpxEsc(r.source || none) + '</td>'
      + '<td class="nowrap">' + lpxEsc(r.createdDay ? lpxDayWords(r.createdDay) : none) + '</td>'
      + '<td>' + lpnReasonCell(r, aud, W) + '</td></tr>';
  }).join('');
  return '<table><caption class="lpn-sr">' + lpxEsc(lpnName(aud, W)) + '</caption><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>';
}

// ── Runtime ──────────────────────────────────────────────────────────────────
function lpnRender() {
  var W = LPX.W, P = LPX.nur, K = W.DX_NUR, box = lpxEl('lpn-body');
  if (!box || !LPX.data) return;
  var rows = LPX.data.leads || [], s = lpnSplit(rows, P.sel);
  var h = '<p class="lpn-consent" role="note">' + lpxEsc(K.consent) + '</p>';
  h += '<div class="lpn">' + lpnCards(rows, P.sel, W);
  h += '<section class="lpx-card lpn-detail" aria-labelledby="lpn-h"><h2 id="lpn-h">' + lpxEsc(lpnName(P.sel, W)) + '</h2><p class="lpx-msg">' + lpxEsc(lpnDesc(P.sel, W)) + '</p>'
    + '<div class="lpn-stats"><div><span class="v">' + s.inRows.length + '</span><span class="l">' + lpxEsc(W.DX_NUR_DEMO.inAud) + '</span></div><div><span class="v">' + s.outRows.length + '</span><span class="l">' + lpxEsc(K.exAud) + '</span></div></div>'
    + '<p class="lpx-msg">' + lpxEsc(K.exNote) + '</p>'
    + '<div class="lpn-tw">' + lpnTable(rows, P.sel, W) + '</div></section></div>';
  box.innerHTML = h;
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpn-aud]'), function (b) {
    b.onclick = function () { P.sel = b.getAttribute('data-lpn-aud'); lpnRender(); var n = box.querySelector('[data-lpn-aud="' + P.sel + '"]'); if (n && n.focus) n.focus(); };
    b.onkeydown = function (e) {
      var list = Array.prototype.slice.call(box.querySelectorAll('[data-lpn-aud]')), i = list.indexOf(b);
      var k = e && e.key, kk = k === 'ArrowDown' ? 'ArrowRight' : k === 'ArrowUp' ? 'ArrowLeft' : k;
      var to = lpxTabNext(list.length, i, kk);
      if (to < 0 || to === i) return;
      if (e.preventDefault) e.preventDefault();
      list[to].onclick();
    };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpn-id]'), function (el) {
    var id = el.getAttribute('data-lpn-id');
    el.onclick = function () { lppOpen(id); };
    el.onkeydown = function (e) { if (!e || e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return; if (e.preventDefault) e.preventDefault(); lppOpen(id); };
  });
}
/** Nurturing on / off. On hides the list, the Calendar, the Webinar Pipeline and the Dashboard; off shows the list. */
function lpnSet(on) {
  var P = LPX.nur;
  if (on && LPX.dash && LPX.dash.on) lpdSet(false);
  if (on && LPX.cal && LPX.cal.on) lpcSet(false);
  if (on && LPX.web && LPX.web.on) lpwSet(false);
  P.on = !!on;
  lpxEl('lpn').style.display = P.on ? '' : 'none';
  lpxEl('lpx-listview').style.display = P.on ? 'none' : '';
  lpxEl('lpx-export').style.display = P.on ? 'none' : '';
  if (!P.on) return;
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) { var x = lpxEl(id); if (x) { x.className = 'lpx-btn'; x.setAttribute('aria-pressed', 'false'); } });
  LPX.ticks = {};
  lpnRender();
}
function lpnStart() {
  LPX.nur = { on: false, sel: 'future' };
  ['lpk-table', 'lpk-board-btn', 'lpd-btn'].forEach(function (id) {
    var b = lpxEl(id); if (!b) return;
    var was = b.onclick;
    b.onclick = function (ev) { if (LPX.nur.on) lpnSet(false); if (was) return was(ev); };
  });
}

const PURE = [lpnExcl, lpnBase, lpnAwaiting, lpnMember, lpnDesc, lpnName, lpnWhy, lpnSplit, lpnReasonCell, lpnCards, lpnTable];
const RUNTIME = [lpnRender, lpnSet, lpnStart];
const LPN_FUNCTIONS = PURE.concat(RUNTIME);

/** The view's script (after the lpx, lpp, lpk, lpd, lpc, lps and lpw scripts: it uses their helpers). */
function buildLpnScript() {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return 'var LPN_AUDS=' + json(LPN_AUDS) + ';\n' + LPN_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}

/** The view's box (after the Webinar Pipeline's). */
function lpnHtml(e, W) {
  return `<section id="lpn" class="lpn-view" style="display:none" aria-label="${e(W.DX_NAV.nurture)}">
    <div id="lpn-body"></div>
  </section>`;
}

// The demo's audiences look (app.css .nur / .aud / .aud-stats), this page only. Phone: one column at 860px.
const LPN_CSS = `
  .lpn-consent { margin:4px 0 12px; padding:10px 12px; border-radius:10px; background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); font-size:13.5px; }
  .lpn { display:grid; grid-template-columns:300px minmax(0,1fr); gap:14px; align-items:start; }
  .lpn-list { display:flex; flex-direction:column; gap:8px; }
  .lpn-aud { all:unset; box-sizing:border-box; cursor:pointer; display:flex; flex-direction:column; gap:4px; padding:12px 14px; border-radius:12px; border:1px solid var(--lpx-line); background:var(--lpx-panel); }
  .lpn-aud:hover { border-color:var(--lpx-gold); }
  .lpn-aud.on { border-color:var(--lpx-gold); box-shadow:inset 4px 0 0 var(--lpx-gold), 0 6px 16px rgb(0 0 0 / .06); background:var(--lpx-gold-bg); }
  .lpn-aud:focus-visible, .lpn-row:focus-visible { outline:3px solid var(--lpx-gold); outline-offset:2px; }
  .lpn-n { display:flex; gap:14px; font-size:12.5px; margin-top:4px; }
  .lpn-n .lpn-x { color:var(--lpx-muted); }
  .lpn-detail { padding:14px 16px; min-width:0; }
  .lpn-detail h2 { margin:0 0 4px; font-size:18px; }
  .lpn-stats { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin:12px 0; }
  .lpn-stats > div { background:var(--lpx-panel2); border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; }
  .lpn-stats .v { font-weight:700; font-size:24px; } .lpn-stats .l { font-size:12.5px; color:var(--lpx-muted); }
  .lpn-tw { overflow-x:auto; }
  .lpn-row { cursor:pointer; } .lpn-row:hover { background:var(--lpx-panel2); } .lpn-row.ex { opacity:.7; }
  .lpn-sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
  .lpn-empty { padding:18px 0; text-align:center; }
  @media (max-width: 1000px) { .lpn { grid-template-columns:240px minmax(0,1fr); } }
  @media (max-width: 860px) { .lpn { grid-template-columns:minmax(0,1fr); } }
`;

module.exports = { buildLpnScript, lpnHtml, LPN_CSS, LPN_FUNCTIONS, PURE, RUNTIME, LPN_AUDS, lpnExcl, lpnBase, lpnAwaiting, lpnMember, lpnName, lpnDesc, lpnWhy, lpnSplit };
