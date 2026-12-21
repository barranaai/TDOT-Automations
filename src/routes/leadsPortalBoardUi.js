'use strict';

/**
 * The board of the new Leads page (LEADS_NEW_LOOK, build step 3 part B; decisions 36-38, v2 Q49/Q51/Q52, WORDS 13).
 * Browser functions (lpk*) are sent with toString(), like lpx / lpp / lpb: single quotes, no template text, no
 * backslash, no width test or media listener in a function (the phone look — one column at a time with a picker — is
 * CSS only).
 *
 *   Table | Board toggle; columns By category (the tab order) or By stage (display only).
 *   The board draws LPX.shown — the very rows the table shows (tab, date bar, filters, search, test records, sort) —
 *   so cards are in the table's order. Closed / Not Wanted rows are left off with one line pointing to the table.
 *   60 cards a column, then "Show 60 more" (each press adds 60); the heading always shows the true total.
 *   A card click opens the side panel (lppOpen). "Move to…" on every card and a drag between CATEGORY columns (mouse,
 *   computer) both open step 2's classify pop-up (lcOpen) — nothing changes until it is saved; the drag pre-picks the
 *   column. Stage columns take no drop. No new write path: the pop-up posts to /api/leads-portal/classify as before.
 *
 * The Table / Board choice is remembered per browser (owner 12-20): localStorage tdot_leadsp_mode_v1 = 'board' | 'table'
 * (nothing else; a browser that refuses storage just opens the table). The rest of the board state is in memory only.
 */

const BOARD_STEP = 60;
const MODE_KEY = 'tdot_leadsp_mode_v1';

// ── Pure (tested in Node) ────────────────────────────────────────────────────

/** Is this row left off the board? (Closed and Not Wanted live in the table view; v2 Q51.) */
function lpkOff(row) { return row.home === 'closed' || row.home === 'not-wanted'; }

/**
 * The columns for rows already in the table's order. by = 'category' | 'stage'.
 * Category columns: every category in catOrder (empty ones too). Stage columns: STAGE_ORDER (3rd reminder only when
 * r3 or it has leads) and 'other' only when it has leads. A category row whose home is not a known category is counted
 * with the off-board rows (never dropped silently).
 * @returns {{cols:{key:string,rows:object[]}[], off:number}}
 */
function lpkColumns(rows, by, catOrder, r3) {
  var cols = [], map = {}, off = 0;
  var keys = by === 'stage' ? STAGE_ORDER.concat(['other']) : catOrder.slice();
  keys.forEach(function (k) { map[k] = []; });
  (rows || []).forEach(function (row) {
    if (lpkOff(row)) { off++; return; }
    var k = by === 'stage' ? lpxStageOf(row) : (row.home || '');
    if (!map[k]) { off++; return; }
    map[k].push(row);
  });
  keys.forEach(function (k) {
    if (by === 'stage' && k === 'reminder3' && !r3 && !map[k].length) return;
    if (by === 'stage' && k === 'other' && !map[k].length) return;
    cols.push({ key: k, rows: map[k] });
  });
  return { cols: cols, off: off };
}

/** How many cards a column shows: 60, plus 60 for each "Show 60 more" press, never more than it has. */
function lpkLimit(total, presses) { var p = Math.max(0, Math.floor(Number(presses) || 0)); return Math.min(total, BOARD_STEP * (p + 1)); }

/** May a card be dropped here? Only between two different CATEGORY columns of the board. */
function lpkCanDrop(by, fromKey, toKey, catOrder) {
  return by === 'category' && !!toKey && toKey !== fromKey && catOrder.indexOf(toKey) >= 0;
}

/** PURE. May this row be dropped on this column? Not on No Current Service Fit with a booking or payment (row.bp). */
function lpkDropOk(row, toKey) { return !(toKey === 'no-fit' && row && row.bp); }

/** The off-board line (approved via v2 Q51): "N closed leads are in the table view". '' when none. */
function lpkOffLine(n, W) { return n > 0 ? n + W.BD_OFF_B : ''; }

// ── The page at run time (browser only) ──────────────────────────────────────

/* global document, localStorage, LPK_MODE_KEY, LPX, lpxTable, lpxEl, lpxEsc, lpxCatWord, lpxStageWord, lpxStageOf, lpxPill, lpxBadges, lpxDayWords, lpxAvatar, lpxSrcChip, lppOpen, lppRowOf, lcOpen, lcWarn, lcBlock */
function lpkEl(id) { return document.getElementById(id); }
function lpkWord(by, k) { return by === 'stage' ? lpxStageWord(k) : lpxCatWord(k); }
function lpkCard(row, by, drag) {
  var W = LPX.W, id = String(row.id);
  var b = lpxBadges(row, LPX.data.today, Date.now(), W).map(function (x) { return ' ' + lpxPill(x.cls, x.text, x.tip); }).join('');
  // demo card: avatar + name with the service under it, the source chip, the other grouping's label (+ booking), next action + due, owner footer
  var other = by === 'stage'
    ? lpxPill('cat cat-' + lpxEsc(row.home || 'none'), lpxCatWord(row.home))
    : lpxPill('stg st-' + lpxEsc(lpxStageOf(row)), lpxStageWord(lpxStageOf(row)));
  var booking = ' ' + lpkBooking(row, W);
  var next = LPX.NEXT[row.nextStep] || row.nextStep || '';
  var held = lcBlock(row, W, LPX.CAT);
  return '<div class="lpk-card qa-' + lpxEsc(row.home || 'none') + (row.test ? ' test' : '') + '" data-card="' + lpxEsc(id) + '" tabindex="0" role="button"' + (drag ? ' draggable="true"' : '') + '>'
    + '<div class="lpk-ch">' + lpxAvatar(row.name, '') + '<div><b class="lpx-name">' + lpxEsc(row.name || '—') + '</b><span class="lpx-sub">' + lpxEsc(row.service || '—') + '</span></div></div>'
    + (b ? '<div>' + b + '</div>' : '')
    + '<div>' + lpxSrcChip(row.source, W) + '</div>'
    + '<div class="lpk-meta">' + other + booking + '</div>'
    + (next ? '<div class="lpk-next">' + lpxEsc(next) + (row.due ? ' · <span class="' + (row.overdue ? 'lpx-due-over' : 'lpx-muted') + '">' + lpxEsc(lpxDayWords(row.due)) + '</span>' : '') + '</div>' : '')
    + (held ? '<div class="lpk-held">' + lpxEsc(held) + '</div>' : '')
    + '<div class="lpk-f">' + lpxAvatar(row.owner, 'sm') + '<span class="lpx-sub">' + lpxEsc(row.owner || W.NO_OWNER) + '</span>'
    + '<button type="button" class="lpx-link lpk-move" data-move="' + lpxEsc(id) + '">' + lpxEsc(W.BD_MOVE) + '</button></div>'
    + '</div>';
}
/**
 * PURE. The card's booking summary, as the demo's bookingOf (exact-demo step 3): a booked consultation, else the invite,
 * else "Not invited". Only when the page has the demo words (W.DX_BOOKING); otherwise today's pill (Booked only). The
 * cancelled booking keeps its red row label.
 */
function lpkBooking(row, W) {
  var B = W.DX_BOOKING, bs = row.bookingStatus || '', ph = row.phase || '';
  if (!B) return bs && bs !== 'Cancelled' ? lpxPill('blue', bs) : '';
  if (bs === 'Cancelled') return '';
  // the list row says 'Not Yet' for a lead with no booking (consultantPortalService loadLeadsQueue): that is not a booking
  if (bs && bs !== 'Not Yet') return lpxPill('green', B.consult + ' · ' + bs);
  if (ph === 'expired') return lpxPill('amber', B.expired);
  if (ph === 'invite' || ph.indexOf('reminder') === 0) return lpxPill('grey', B.invited);
  return lpxPill('grey', B.none);
}
/** PURE. The saved Table / Board choice -> true for the board; anything else (none, unreadable) -> the table. */
function lpkModeOf(raw) { return raw === 'board'; }
function lpkModeRead() { var raw = null; try { raw = localStorage.getItem(LPK_MODE_KEY); } catch (e) { raw = null; } return lpkModeOf(raw); }
function lpkModeSave(on) { try { localStorage.setItem(LPK_MODE_KEY, on ? 'board' : 'table'); } catch (e) { /* storage refused: not remembered */ } }
function lpkSetMode(on, quiet) {
  var B = LPX.board;
  B.on = !!on;
  if (!quiet) lpkModeSave(B.on);
  // ticks are not shown on the board, so none stay behind it (the bulk bar hides with them)
  if (B.on) LPX.ticks = {};
  lpkEl('lpk-table').className = 'lpx-btn' + (B.on ? '' : ' on');
  lpkEl('lpk-board-btn').className = 'lpx-btn' + (B.on ? ' on' : '');
  lpkEl('lpk-table').setAttribute('aria-pressed', B.on ? 'false' : 'true');
  lpkEl('lpk-board-btn').setAttribute('aria-pressed', B.on ? 'true' : 'false');
  if (LPX.data) lpxTable();   // before the first load the table draws itself when the data comes
}
function lpkDraw() {
  var W = LPX.W, B = LPX.board;
  var card = lpkEl('lpx-tablecard'), pager = lpkEl('lpx-pager'), box = lpkEl('lpk'), byEl = lpkEl('lpk-by');
  if (!card || !box) return;
  card.style.display = B.on ? 'none' : '';
  pager.style.display = B.on ? 'none' : '';
  box.style.display = B.on ? '' : 'none';
  byEl.style.display = B.on ? '' : 'none';
  if (!B.on || !LPX.data) { box.innerHTML = ''; return; }
  var by = B.by === 'stage' ? 'stage' : 'category';
  byEl.value = by;
  var shown = LPX.shown || [];
  var c = lpkColumns(shown, by, LPX.CATORDER, LPX.data.r3);
  if (!c.cols.some(function (x) { return x.key === B.pick; })) B.pick = c.cols.length ? c.cols[0].key : '';
  var drag = by === 'category';
  var pick = '<select id="lpk-pick" class="lpk-pick" aria-label="' + lpxEsc(W.BD_PICK) + '">' + c.cols.map(function (x) {
    return '<option value="' + lpxEsc(x.key) + '"' + (x.key === B.pick ? ' selected' : '') + '>' + lpxEsc(lpkWord(by, x.key) + ' (' + x.rows.length + ')') + '</option>';
  }).join('') + '</select>';
  var cols = c.cols.map(function (x) {
    var lim = lpkLimit(x.rows.length, (B.more[by + ':' + x.key]) || 0);
    var cls = by === 'stage' ? 'st-' + x.key : 'cat-' + x.key;
    return '<section class="lpk-col ' + lpxEsc(cls) + (x.key === B.pick ? ' pick' : '') + '" data-lpk-col="' + lpxEsc(x.key) + '" aria-label="' + lpxEsc(lpkWord(by, x.key)) + '">'
      + '<h3 class="lpk-h"><span>' + (by === 'stage' ? lpxEsc(lpkWord(by, x.key)) : lpxPill('cat cat-' + lpxEsc(x.key), lpkWord(by, x.key))) + '</span> <span class="lpx-tn">' + x.rows.length + '</span></h3>'
      + '<div class="lpk-cards">' + x.rows.slice(0, lim).map(function (row) { return lpkCard(row, by, drag); }).join('') + '</div>'
      + (lim < x.rows.length ? '<button type="button" class="lpx-btn lpk-more" data-more="' + lpxEsc(x.key) + '">' + lpxEsc(W.BD_MORE) + '</button>' : '')
      + '</section>';
  }).join('');
  var note = by === 'stage' ? '<div class="lpx-sub lpk-note">' + lpxEsc(W.BD_STAGE_NOTE) + '</div>' : '';
  var offLine = lpkOffLine(c.off, W);
  box.innerHTML = pick + note + (shown.length ? '' : '<div class="lpx-empty lpk-empty"><b>' + lpxEsc(W.EMPTY) + '</b>' + lpxEsc(W.DM_EMPTY_HINT) + '</div>')
    + '<div class="lpk-cols">' + cols + '</div>' + (offLine ? '<div class="lpx-msg lpk-off">' + lpxEsc(offLine) + '</div>' : '')
    + '<div id="lpk-msg" class="lpx-msg" role="status" aria-live="polite"></div>';
  lpkEl('lpk-pick').onchange = function () { B.pick = lpkEl('lpk-pick').value; lpkDraw(); };
  Array.prototype.forEach.call(box.querySelectorAll('[data-more]'), function (b) {
    b.onclick = function () { var k = by + ':' + b.getAttribute('data-more'); B.more[k] = (B.more[k] || 0) + 1; lpkDraw(); };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-card]'), function (el) {
    var id = el.getAttribute('data-card');
    el.onclick = function (e) {
      var t = e && e.target;
      var mv = t && t.closest ? t.closest('[data-move]') : null;
      if (mv) { lpkMoveTo(id); return; }
      if (t && (t.tagName === 'BUTTON' || t.tagName === 'A' || t.tagName === 'INPUT')) return;
      lppOpen(id);
    };
    el.onkeydown = function (e) {
      if (!e || e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
      if (e.preventDefault) e.preventDefault();
      lppOpen(id);
    };
    if (!drag) return;
    el.ondragstart = function (e) {
      B.drag = id;
      if (e && e.dataTransfer) { try { e.dataTransfer.setData('text/plain', id); e.dataTransfer.effectAllowed = 'move'; } catch (x) { /* old browser */ } }
    };
    el.ondragend = function () { B.drag = ''; lpkHover(''); };
  });
  if (!drag) return;
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpk-col]'), function (col) {
    var key = col.getAttribute('data-lpk-col');
    col.ondragover = function (e) {
      var row = B.drag ? lppRowOf(B.drag) : null;
      if (!row || !lpkCanDrop(by, row.home, key, LPX.CATORDER)) return;
      if (!lpkDropOk(row, key)) { lpkSay(LPX.W.BD_BLOCKED); return; }   // not a drop target: the card snaps back
      if (e && e.preventDefault) e.preventDefault();
      lpkHover(key);
    };
    col.ondragleave = function () { lpkHover(''); };
    col.ondrop = function (e) {
      if (e && e.preventDefault) e.preventDefault();
      var id = B.drag; B.drag = ''; lpkHover('');
      lpkDrop(id, key);
    };
  });
}
function lpkSay(text) { var m = lpkEl('lpk-msg'); if (m && m.textContent !== text) m.textContent = text; }
function lpkHover(key) {
  var box = lpkEl('lpk'); if (!box) return;
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpk-col]'), function (col) {
    var on = !!key && col.getAttribute('data-lpk-col') === key;
    col.className = col.className.replace(/ over/g, '') + (on ? ' over' : '');
  });
}
/** A drop on a category column: step 2's pop-up for this one lead, with the column picked. Nothing is saved here. */
function lpkDrop(id, toKey) {
  var row = id ? lppRowOf(id) : null;
  if (!row || !lpkCanDrop('category', row.home, toKey, LPX.CATORDER)) return;
  // a lead with a booking or payment snaps back off No Current Service Fit before any pop-up (the server refuses too)
  if (!lpkDropOk(row, toKey)) { lpkDraw(); lpkSay(LPX.W.BD_BLOCKED); return; }
  lcOpen(id);
  if (!LPX.lc) return;
  var lc = LPX.lc, radios = document.querySelectorAll('[name=lc-cat]');
  Array.prototype.forEach.call(radios, function (r) {
    if (r.value === toKey) { r.checked = true; lc.pick = toKey; }
    // only the dropped-on column counts as the drag; any other pick in the same pop-up is a plain pick
    r.onclick = function () { lc.pick = r.value; lc.via = r.value === toKey ? 'board' : ''; lcWarn(); };
  });
  if (lc.pick === toKey) { lc.via = 'board'; lcWarn(); }
}
/** "Move to…": the same pop-up, nothing picked. */
function lpkMoveTo(id) { lcOpen(id); }
function lpkStart() {
  // The board opens on Stage, as the demo (exact-demo choice 8A, owner 12-21); the switch to Category stays.
  LPX.board = { on: false, by: 'stage', pick: '', more: {}, drag: '' };
  var tableDraw = lpxTable;
  lpxTable = function () { tableDraw(); if (!LPX.board.drag) lpkDraw(); };
  lpkEl('lpk-table').onclick = function () { lpkSetMode(false); };
  lpkEl('lpk-board-btn').onclick = function () { lpkSetMode(true); };
  lpkEl('lpk-by').onchange = function () { LPX.board.by = lpkEl('lpk-by').value === 'stage' ? 'stage' : 'category'; LPX.board.pick = ''; lpkDraw(); };
  if (lpkModeRead()) lpkSetMode(true, true);   // this browser last chose the board
}

const PURE = [lpkOff, lpkColumns, lpkLimit, lpkCanDrop, lpkDropOk, lpkOffLine, lpkModeOf];
const RUNTIME = [lpkEl, lpkWord, lpkBooking, lpkCard, lpkModeRead, lpkModeSave, lpkSetMode, lpkDraw, lpkSay, lpkHover, lpkDrop, lpkMoveTo, lpkStart];
const LPK_FUNCTIONS = PURE.concat(RUNTIME);

/** The board script (after the lpx, lpp and lpb scripts: it uses LPX and their helpers). */
function buildLpkScript() { return 'var BOARD_STEP = ' + BOARD_STEP + ';\nvar LPK_MODE_KEY = ' + JSON.stringify(MODE_KEY) + ';\n' + LPK_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n'; }

/** The Table | Board | Dashboard toggle (top right, the demo's joined switch); e = the page's HTML escaper. */
function toggleHtml(e, W) {
  return `<span class="lpk-toggle" role="group" aria-label="${e(W.VIEW)}"><button type="button" class="lpx-btn on" id="lpk-table" aria-pressed="true">${e(W.BD_TABLE)}</button><button type="button" class="lpx-btn" id="lpk-board-btn" aria-pressed="false">${e(W.BD_BOARD)}</button><button type="button" class="lpx-btn" id="lpd-btn" aria-pressed="false">${e(W.DB_VIEW)}</button></span>`;
}
/** The board's column picker (in the tools row, shown with the board). */
function byHtml(e, W) {
  return `<select id="lpk-by" aria-label="${e(W.BD_COLUMNS)}" style="display:none"><option value="stage" selected>${e(W.BD_BY_STAGE)}</option><option value="category">${e(W.BD_BY_CATEGORY)}</option></select>`;
}
const LPK_HTML = '<div id="lpk" class="lpk" style="display:none"></div>';

// Demo colours as step 1 (the category and stage colours of leadsPortalUi). Phone: one column at a time + the picker.
const LPK_CSS = `
  .lpk-toggle { display:inline-flex; border:1px solid var(--lpx-line); border-radius:8px; overflow:hidden; background:#fff; }
  .lpk-toggle .lpx-btn { border:0; border-radius:0; min-height:38px; padding:6px 12px; font-size:13px; color:var(--lpx-ink2); background:none; }
  .lpk-toggle .lpx-btn.on { background:#1f2733; color:#fff; }
  .lpk-pick { display:none; }
  .lpk-cols { display:flex; gap:12px; overflow-x:auto; align-items:flex-start; padding-bottom:10px; }
  .lpk-col { flex:0 0 268px; background:#faf9f6; border:1px solid var(--lpx-line); border-radius:10px; display:flex; flex-direction:column; max-height:calc(100vh - 250px); }
  .lpk-col.over { outline:2px dashed var(--lpx-gold); outline-offset:-2px; }
  .lpk-h { display:flex; justify-content:space-between; align-items:center; font-size:14px; margin:0; padding:12px 14px 8px; color:var(--lpx-ink); }
  .lpk-h .lpx-tn { background:none; padding:0; font-size:14px; font-weight:400; color:var(--lpx-muted); }
  .lpk-cards { overflow-y:auto; padding:4px 10px 10px; display:flex; flex-direction:column; gap:8px; min-height:60px; }
  .lpk-card { background:#fff; border:1px solid var(--lpx-line); border-left:4px solid var(--qa,var(--lpx-line)); border-radius:8px; padding:10px 12px; font-size:13px; cursor:pointer; display:flex; flex-direction:column; gap:6px; box-shadow:0 1px 2px rgba(0,0,0,.04); transition:transform .12s, box-shadow .12s; }
  .lpk-card:hover { border-color:var(--lpx-gold); border-left-color:var(--qa,var(--lpx-line)); transform:translateY(-2px); box-shadow:0 8px 20px rgba(0,0,0,.08); }
  .lpk-card[draggable=true] { cursor:grab; }
  .lpk-card.test { opacity:.6; }
  .lpk-ch { display:flex; gap:10px; align-items:center; }
  .lpk-ch > div { display:flex; flex-direction:column; }
  .lpk-ch .lpx-name { font-size:14px; }
  .lpk-meta { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
  .lpk-f { display:flex; gap:6px; align-items:center; border-top:1px solid var(--lpx-line2); padding-top:6px; }
  .lpk-held { background:#fdeceb; color:#b42318; border-radius:6px; padding:4px 6px; font-size:12px; }
  .lpk-move { margin-left:auto; padding:0; font-size:12.5px; }
  .lpk-more { margin:0 10px 10px; justify-content:center; }
  .lpk-off, .lpk-note { margin:6px 2px; }
  @media (max-width: 760px) {
    .lpk-pick { display:block; width:100%; margin-bottom:8px; border:1px solid var(--lpx-line); border-radius:8px; padding:8px; font:inherit; font-size:16px; background:#fff; }
    .lpk-cols { display:block; overflow:visible; }
    .lpk-col { display:none; max-height:none; }
    .lpk-col.pick { display:block; }
    .lpk-cards { overflow:visible; }
    .lpk-card[draggable=true] { cursor:pointer; }
  }
  @media (pointer: coarse) { .lpk-card[draggable=true] { -webkit-user-drag:none; cursor:pointer; } }
`;

module.exports = { buildLpkScript, LPK_FUNCTIONS, PURE, RUNTIME, LPK_HTML, LPK_CSS, toggleHtml, byHtml, BOARD_STEP, lpkOff, lpkColumns, lpkLimit, lpkCanDrop, lpkDropOk, lpkOffLine, lpkModeOf, MODE_KEY };
