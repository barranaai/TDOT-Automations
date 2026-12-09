'use strict';

/**
 * The Leads list as Lead plan sheets (Round 2 Part B, 2026-12-09 — only while LEAD_QUALIFY=on; Faran's answers
 * PB4-Q1 = A, PB4-Q3 = A, PB4-Q4 = A, PB4-Q8 = A, PB4-Q13 = B and ideas 4, 9–17).
 *
 * What it puts on the Leads page (nothing at all while LEAD_QUALIFY is off or panel — the page is then the old page):
 *   #q-sheet        a row of sheets ABOVE the stage tabs: Today · Needs triage · Urgent + ready · Standard + ready ·
 *                   Urgent + unclear · Getting information · Future potential · No service fit · All (· Closed, after All,
 *                   only while closing is on). Each sheet's number counts every stage (idea 9); the stage tabs underneath
 *                   count INSIDE the chosen sheet. A new browser tab opens on All · New. No service fit has no stage tabs
 *                   (idea 14) and an amber line about marketing consent (idea 15).
 *   #q-sheet-owner  "Owner: …" under a lane sheet, from the setting LEAD_SHEET_OWNERS (display only, PB4-Q4).
 *   the table       slim by default — Lead · Received · Source / Reference (the lead owner underneath) · Priority ·
 *                   Lead plan · Current status — and "All columns" brings back the other six (kept per computer).
 *                   Due on Today, Missing on Needs triage, Closed on Closed.
 * The sheet row is built OUTSIDE the shared list engine (listFilters.js is not changed): it uses the engine's own hooks
 * — o.countable (lqlInSheet: the stage tabs, the filter panels and the empty-list words count inside the sheet), o.pickCols
 * (lqlPickCols: the columns to draw) and o.render (renderRows) — and the list's api (state, apply, core).
 *
 * The functions below are real functions: the page gets their source (fn.toString()) and the tests run the very same
 * code. They sit in a page script inside a Node template literal, so inside them: no backtick, no dollar-brace, no
 * backslash (test/leadsSheetsUi.test.js checks).
 */

const rules = require('../services/leadPlanRules');
const { lqLaneClass } = require('./leadPlanUi');

/** The words the page needs (one place: leadPlanRules). */
const LQL_WORDS = {
  sheets: rules.SHEET_WORDS,
  order: rules.SHEET_ORDER,
  lanes: rules.LANES,
  unread: rules.LANE_UNREAD,
  next: rules.NEXT,
  reasons: rules.REASONS,
};

/** Every column with the Lead plan, in table order (= the list options' columns; a test pins it). */
const LQL_COL_IDS = ['lead', 'service', 'source', 'referred', 'received', 'tier', 'priority', 'leadPlan', 'due', 'missing', 'closed', 'booking', 'invite', 'status', 'webinar', 'del'];

/** The amber line on the No service fit sheet (idea 15 — Faran's exact words). */
const NOFIT_NOTE = 'No marketing consent is collected yet. Check before adding anyone to a newsletter.';

/* eslint-disable no-var */
// ── The page functions (their source goes on the page; the tests run them as they are) ──

function lqlEsc(v) {
  return String(v == null ? '' : v).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');
}

/** "Dec 15" — a Toronto day (YYYY-MM-DD) in short words (noon UTC, so never the day before). */
function lqlShortDay(day) {
  var p = String(day || '').split('-');
  if (p.length !== 3) return String(day || '');
  try { return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 12)).toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'short', day: 'numeric' }); } catch (e) { return String(day); }
}

/** Whole days from day a to day b (both YYYY-MM-DD); 0 when either is not a day. */
function lqlDaysBetween(a, b) {
  var p = String(a || '').split('-'), q = String(b || '').split('-');
  if (p.length !== 3 || q.length !== 3) return 0;
  var n = Math.round((Date.UTC(+q[0], +q[1] - 1, +q[2]) - Date.UTC(+p[0], +p[1] - 1, +p[2])) / 86400000);
  return isFinite(n) ? n : 0;
}

/** Today in Toronto (YYYY-MM-DD). */
function lqlToday() {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }); } catch (e) { return ''; }
}

/** The extra column of a sheet: Due on Today, Missing on Needs triage, Closed on Closed; '' on the others. */
function lqlTabKind(sheet) {
  return sheet === 'today' ? 'due' : sheet === 'triage' ? 'missing' : sheet === 'closed' ? 'closed' : '';
}

/** The "Lead plan" cell: the lane pill, a second line (the review, or the next step and its date), the client tag (idea 4). */
function lqlLaneCell(c, words) {
  var w = words || {}, lanes = w.lanes || {}, next = w.next || {}, out;
  if (c.planState === 'unread') out = '<span class="pill grey" title="This lead’s plan could not be read — open the lead">?</span>';
  else if (c.lane) out = '<span class="pill ' + lqLaneClass(c.lane) + '">' + lqlEsc(lanes[c.lane] || c.lane) + '</span>';
  else out = '<span class="lql-nc">' + lqlEsc(lanes[''] || 'Not classified') + '</span>';
  var sub = '';
  if (c.review) sub = '<span class="lql-rev">Review needed' + (c.reviewWhy ? ': ' + lqlEsc(c.reviewWhy) : '') + '</span>';
  else if (c.urgency === 'review') sub = 'Human review required';
  /* a Close step that is not in force (closed, then Not Wanted; or closing is off) gets no second line */
  else if (c.nextStep && !(c.nextStep === 'close' && !c.closed)) {
    sub = lqlEsc(next[c.nextStep] || c.nextStep) + (c.due ? ' · due ' + lqlEsc(lqlShortDay(c.due)) : '') + (c.overdue ? ' <b class="lql-od">Overdue</b>' : '');
  }
  if (sub) out += '<div class="lql-sub">' + sub + '</div>';
  if (c.client === 'existing' || c.client === 'previous') out += '<div><span class="lql-tag lql-client">' + (c.client === 'existing' ? 'Existing client' : 'Previous client') + '</span></div>';
  return out;
}

/** The sheet's own column: Due (the day, "Overdue N days"), Missing (the gaps, then the basics), Closed (reason · who · day —
    never the typed "Other" text: it is not on the row; the lead page shows it). */
function lqlTabCell(c, kind, words, today) {
  var w = words || {}, none = '<span class="muted">—</span>';
  if (kind === 'due') {
    if (!c.due) return none;
    var t = lqlEsc(lqlShortDay(c.due));
    if (c.overdue) { var n = lqlDaysBetween(c.due, today); t += '<div class="lql-od">Overdue' + (n > 0 ? ' ' + n + (n === 1 ? ' day' : ' days') : '') + '</div>'; }
    return t;
  }
  if (kind === 'missing') {
    if (c.planState === 'unread') return '<span class="lql-tag">Plan could not be read — open the lead</span>';
    var tags = (c.missing || []).map(function (m) { return '<span class="lql-tag">' + lqlEsc(m) + '</span>'; })
      .concat((c.basics || []).map(function (b) { return '<span class="lql-tag lql-amber">' + lqlEsc(String(b).toLowerCase()) + '</span>'; }));
    return tags.length ? tags.join(' ') : none;
  }
  if (kind === 'closed') {
    if (!c.closed) return none;
    var why = (w.reasons || {})[c.closeReason] || c.closeReason || 'Closed';
    return lqlEsc([why, c.closedBy, c.closedAt ? lqlShortDay(c.closedAt) : ''].filter(Boolean).join(' · '));
  }
  return '';
}

/** The action order of Today and Needs triage (no column sort picked): the row's actionKey (existing and previous clients,
    reviews, overdue oldest first, lane), then newest, then the higher id. Stable. */
function lqlActionSort(rows) {
  return (rows || []).map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
    var ka = String(a.r.actionKey || ''), kb = String(b.r.actionKey || '');
    if (ka !== kb) return ka < kb ? -1 : 1;
    var ca = String(a.r.createdAt || ''), cb = String(b.r.createdAt || '');
    if (ca !== cb) return ca < cb ? 1 : -1;
    var ia = Number(a.r.id), ib = Number(b.r.id);
    if (isFinite(ia) && isFinite(ib) && ia !== ib) return ib - ia;
    var sa = String(a.r.id || ''), sb = String(b.r.id || '');
    if (sa !== sb) return sa < sb ? 1 : -1;
    return a.i - b.i;
  }).map(function (o) { return o.r; });
}

/** The columns to draw, in this order. Slim (PB4-Q8 = A): Lead, Received, Source, Priority, Lead plan, Current status;
    "All columns": every column in table order. Due / Missing / Closed right after Lead plan on their sheet. */
function lqlColIds(sheet, all) {
  var base = all ? ['lead', 'service', 'source', 'referred', 'received', 'tier', 'priority', 'leadPlan', 'booking', 'invite', 'status', 'webinar', 'del']
    : ['lead', 'received', 'source', 'priority', 'leadPlan', 'status', 'del'];
  var k = lqlTabKind(sheet);
  if (!k) return base;
  var i = base.indexOf('leadPlan');
  return base.slice(0, i + 1).concat([k]).concat(base.slice(i + 1));
}

/** Is the sheet one this page has? ('' = All; Closed only while closing is on.) */
function lqlSheetOk(id, close, words) {
  var order = (words && words.order) || [];
  return id === '' || order.indexOf(id) >= 0 || (id === 'closed' && !!close);
}

/** The list engine's o.countable: is the row on the sheet on view? All = every row not closed. */
function lqlInSheet(r) {
  var sh = (r && r.sheets) || [], cur = LQL.sheet;
  if (cur === '') return sh[0] !== 'closed';
  return sh.indexOf(cur) >= 0;
}

/** The list engine's o.pickCols: the columns of lqlColIds, looked up by id in the engine's column list (it draws them in this order). */
function lqlPickCols(tabCols, tab, allCols) {
  var list = allCols || tabCols || [];
  return lqlColIds(LQL.sheet, LQL.all).map(function (id) {
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    return null;
  }).filter(Boolean);
}

/** The sheet numbers: rows that pass every filter except the stage tab, counted on each sheet they are on (idea 9). */
function lqlSheetCounts(rows, LT, st, order) {
  var c = { '': 0, closed: 0 };
  (order || []).forEach(function (k) { c[k] = 0; });
  (rows || []).forEach(function (r) {
    if (!LT.passes(r, st, 'phase')) return;
    var sh = r.sheets || [];
    if (sh[0] !== 'closed') c['']++;
    sh.forEach(function (k) { if (Object.prototype.hasOwnProperty.call(c, k)) c[k]++; });
  });
  return c;
}

/** The sheet row's buttons (the stage tabs' own look): the sheets in order, then All, then Closed only while closing is on. */
function lqlSheetsHtml(counts, cur, close, words) {
  var w = words || {}, ids = (w.order || []).concat(['']).concat(close ? ['closed'] : []);
  return ids.map(function (id) {
    var on = id === cur, n = (counts && counts[id]) || 0;
    return '<button type="button" role="tab" class="lt-tab' + (on ? ' active' : '') + (n ? '' : ' zero') + '" data-sheet="' + lqlEsc(id) + '" aria-selected="' + (on ? 'true' : 'false') + '" tabindex="' + (on ? '0' : '-1') + '">'
      + lqlEsc((w.sheets || {})[id]) + ' <span class="lt-tab-n">' + n + '</span></button>';
  }).join('');
}

/** "Owner: Melanie, Arpit" under a lane sheet (LEAD_SHEET_OWNERS; display only); '' when none. */
function lqlOwnerLine(sheet, owners) {
  var names = (owners && sheet && Object.prototype.hasOwnProperty.call(owners, sheet)) ? owners[sheet] : null;
  if (!names || !names.length) return '';
  return 'Owner: ' + names.map(lqlEsc).join(', ');
}

/** The amber line on the No service fit sheet (idea 15); '' on the others. */
function lqlNoteHtml(sheet) {
  return sheet === 'no-fit' ? 'No marketing consent is collected yet. Check before adding anyone to a newsletter.' : '';
}

/** What Export calls the list (idea 11): "Urgent + ready - New"; "No service fit" (no stage tabs); on All the stage alone. */
function lqlShownTab(sheet, stepLabel, words) {
  var sw = (words && words.sheets) || {};
  if (sheet === 'no-fit') return sw['no-fit'];
  return (sheet ? sw[sheet] + ' - ' : '') + (stepLabel || 'All');
}

/** Storage that never fails, and never writes after Sign Out (like the list engine's own save). */
function lqlGet(store, k) { try { return window[store].getItem(k); } catch (e) { return null; } }
function lqlPut(store, k, v) { if (window.TDOT_SIGNED_OUT) return; try { window[store].setItem(k, v); } catch (e) { /* not kept — fine */ } }

/** The page's sheet state: a new browser tab opens on All (the stage tabs open on New: All · New). A kept sheet this page
    does not have (Closed while closing is off) is All. "All columns" is kept per computer. */
function lqlState(cfg) {
  var c = cfg || {}, L = { sheet: '', all: false, owners: c.owners || {}, close: !!c.close, glance: !!c.glance, words: c.words || {} };
  var s = lqlGet('sessionStorage', 'tdot_list_leads_sheet');
  if (s && lqlSheetOk(s, L.close, L.words)) L.sheet = s;
  L.all = lqlGet('localStorage', 'tdot_leads_allcols') === '1';
  return L;
}

/** Pick a sheet. Into No service fit: the stage tab on view is remembered and taken off, the stage tabs hidden (idea 14);
    out of it: the remembered stage comes back. quiet: no redraw (the glance box redraws itself). */
function lqlSetSheet(id, quiet) {
  id = id == null ? '' : String(id);
  if (!lqlSheetOk(id, LQL.close, LQL.words)) id = '';
  var prev = LQL.sheet, api = window.LeadsTable, st = api ? api.state() : null, ph = document.getElementById('q-phase');
  if (id !== prev) {
    if (id === 'no-fit') {
      var cur = (st && st.sel && st.sel.phase && st.sel.phase.length) ? String(st.sel.phase[0]) : '';
      lqlPut('sessionStorage', 'tdot_list_leads_sheet_step', cur);
      if (st && st.sel) delete st.sel.phase;
      if (ph) ph.hidden = true;
    } else if (prev === 'no-fit') {
      var m = lqlGet('sessionStorage', 'tdot_list_leads_sheet_step');
      var vals = (api && api.core && api.core.FACETS && api.core.FACETS.phase && api.core.FACETS.phase.order) || [];
      if (st && st.sel && m && vals.indexOf(m) >= 0) st.sel.phase = [m];
      if (ph) ph.hidden = false;
    }
    LQL.sheet = id;
    lqlPut('sessionStorage', 'tdot_list_leads_sheet', id);
  }
  if (!quiet && api) api.apply('filter');
}

/** Draw the sheet row (arrows / Home / End move like the stage tabs; the newly picked sheet keeps the focus after the redraw). */
function lqlDrawSheets(counts) {
  var box = document.getElementById('q-sheet');
  if (!box) return;
  var act = document.activeElement, focusV = act && box.contains(act) ? act.getAttribute('data-sheet') : null;
  box.innerHTML = lqlSheetsHtml(counts, LQL.sheet, LQL.close, LQL.words);
  var btns = box.querySelectorAll('button[data-sheet]');
  Array.prototype.forEach.call(btns, function (b, idx) {
    b.onclick = function () { lqlSetSheet(b.getAttribute('data-sheet')); };
    b.onkeydown = function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;   /* Alt/Cmd + arrow = the browser's Back: left alone */
      var to = e.key === 'ArrowRight' ? idx + 1 : e.key === 'ArrowLeft' ? idx - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : null;
      if (to === null) return;
      if (e.preventDefault) e.preventDefault();
      to = (to + btns.length) % btns.length;
      box.setAttribute('data-focus', String(to));
      btns[to].click();
    };
    if (focusV !== null && b.getAttribute('data-sheet') === focusV) b.focus();
  });
  var ft = box.getAttribute('data-focus');
  if (ft !== null) { box.removeAttribute('data-focus'); var nb = box.querySelectorAll('button[data-sheet]')[Number(ft)]; if (nb) nb.focus(); }
}

/** Everything around the table that follows the sheet: the sheet row and its numbers, the owner line, the amber line, the
    stage tabs hidden on No service fit, the table's width (slim / all columns). */
function lqlDrawChrome(st) {
  var api = window.LeadsTable;
  if (api && api.core) lqlDrawSheets(lqlSheetCounts(ALLROWS, api.core, st, LQL.words.order));
  var ow = document.getElementById('q-sheet-owner');
  if (ow) { var t = lqlOwnerLine(LQL.sheet, LQL.owners); ow.innerHTML = t; ow.hidden = !t; }
  var nt = document.getElementById('q-sheet-note');
  if (nt) { var n = lqlNoteHtml(LQL.sheet); nt.innerHTML = n; nt.hidden = !n; }
  var ph = document.getElementById('q-phase');
  if (ph) ph.hidden = LQL.sheet === 'no-fit';
  var tb = document.getElementById('qbody'), tbl = tb && tb.parentNode;
  if (tbl && tbl.classList) { tbl.classList.toggle('lql-slim', !LQL.all); tbl.classList.toggle('lql-wide', !!LQL.all); }
}

/** "All columns": on / off, kept per computer, the table drawn again. */
function lqlToggleAll() {
  LQL.all = !LQL.all;
  lqlPut('localStorage', 'tdot_leads_allcols', LQL.all ? '1' : '0');
  var b = document.getElementById('btn-allcols');
  if (b) b.setAttribute('aria-pressed', LQL.all ? 'true' : 'false');
  if (window.LeadsTable) LeadsTable.apply('filter');
}

/** The table (the list engine's o.render) with the sheets: the rows of the sheet, in the action order on Today / Needs triage,
    the cells of the columns drawn. Answers { shown, total } (total = the rows on the sheet). */
function lqlRenderRows(rows, why, st, h) {
  var tb = document.getElementById('qbody'), sheet = LQL.sheet, words = LQL.words;
  rows = (rows || []).filter(lqlInSheet);
  var sheetTotal = ALLROWS.filter(lqlInSheet).length;
  if (h && h.defaultSort && (sheet === 'today' || sheet === 'triage')) rows = lqlActionSort(rows);
  else if (window.LeadsGlance) rows = LeadsGlance.order(rows, h);   /* urgent leads first under the normal order */
  if (window.LeadsGlance) LeadsGlance.render(sheet === '' ? st : null);   /* a box shows pressed only on All */
  SHOWN = rows;
  var ph = (st && st.sel && st.sel.phase && st.sel.phase.length) ? st.sel.phase[0] : '';
  var tl = (ph && window.LeadsTable) ? LeadsTable.label('phase', ph) : '';
  SHOWN_TAB = lqlShownTab(sheet, tl, words);
  lqlDrawChrome(st);
  var ids = lqlColIds(sheet, LQL.all), kind = lqlTabKind(sheet);
  if (!rows.length) {
    var msg = 'No leads match your filters.';
    if (!ALLROWS.length) msg = 'No leads awaiting booking — new intake submissions land here.';
    else {
      var name = sheet ? (words.sheets[sheet] + (tl ? ' · ' + tl : '')) : tl;
      /* "right now" vs "match your filters": the rows of this sheet with every filter but the stage tab, against the sheet's own total */
      if (name && h) msg = (h.without('phase') === sheetTotal) ? ('No leads in “' + name + '” right now.') : ('No leads in “' + name + '” match your filters.');
    }
    tb.innerHTML = '<tr><td colspan="' + ids.length + '" class="empty">' + escHtml(msg) + '</td></tr>';
    return { shown: 0, total: sheetTotal };
  }
  var today = lqlToday();
  tb.innerHTML = rows.map(function (c) {
    var urgent = c.urgent ? (' ' + qpill('red', 'URGENT')) : '';
    var wants = (c.wantsTo && c.wantsTo !== 'Book consultation') ? (' ' + qpill('amber', c.wantsTo)) : '';
    var noEmail = (c.hasEmail === false) ? ' <span class="pill amber" title="No email address — the booking invite and the retainer agreement cannot be emailed until one is added">No email</span>' : '';
    var cell = function (id) {
      if (id === 'lead') return '<td style="font-weight:600;color:var(--navy)">' + escHtml(c.name) + urgent + wants + noEmail + '</td>';
      if (id === 'service') return '<td style="color:var(--muted)">' + escHtml(c.service || '—') + '</td>';
      if (id === 'source') return '<td>' + escHtml(c.source || '—') + (c.owner ? '<div class="muted" style="font-size:11.5px">Owner: ' + escHtml(c.owner) + '</div>' : '') + '</td>';
      if (id === 'referred') return '<td class="ref-by">' + (c.referredBy ? escHtml(c.referredBy) : '<span class="muted">—</span>') + '</td>';
      if (id === 'received') return '<td>' + escHtml(createdOf(c) || '—') + '</td>';
      if (id === 'tier') return '<td class="tier">' + escHtml(c.tier || '—') + '</td>';
      if (id === 'priority') return '<td>' + (c.priority ? qpill(c.priority === 'Critical' ? 'red' : c.priority === 'High' ? 'amber' : 'grey', c.priority) : '<span class="pill grey">—</span>') + '</td>';
      if (id === 'leadPlan') return '<td class="lql-lp">' + lqlLaneCell(c, words) + '</td>';
      if (id === kind) return '<td class="lql-' + kind + '">' + lqlTabCell(c, kind, words, today) + '</td>';
      if (id === 'booking') return '<td>' + statusPill(c.bookingStatus) + '</td>';
      if (id === 'invite') return '<td>' + invitePill(c) + '</td>';
      if (id === 'status') return '<td>' + statusCell(c.status) + '</td>';
      if (id === 'webinar') return '<td>' + (c.webinar ? qpill('blue', 'Webinar') + (c.webinarDay ? '<div class="muted" style="font-size:11.5px;margin-top:2px">' + escHtml(stDay(Date.parse(c.webinarDay + 'T12:00:00Z'))) + '</div>' : '') + (c.webinarEmailDay ? '<div class="muted" style="font-size:11.5px;margin-top:2px">Email sent ' + escHtml(stDay(Date.parse(c.webinarEmailDay + 'T12:00:00Z'))) + '</div>' : '') : '<span class="muted">—</span>') + '</td>';
      if (id === 'del') return '<td><button class="del-btn" type="button" data-del-lead="' + escHtml(c.id) + '" title="Delete this lead (careful — removes its Monday row and OneDrive folder)">' + TDOT_DEL_SVG + '</button></td>';
      return '<td></td>';
    };
    return '<tr class="row" data-id="' + escHtml(c.id) + '">' + ids.map(cell).join('') + '</tr>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('tr.row'), function (tr) {
    tr.onclick = function () { window.location.href = '/admin/lead/' + encodeURIComponent(tr.getAttribute('data-id')); };
  });
  return { shown: rows.length, total: sheetTotal };
}

/** After the list and the strip are on the page: a reload on No service fit hides the stage tabs again (it never writes the
    remembered stage), "All columns" is wired, and a glance box's click first puts the sheet back to All (idea 10). */
function lqlStart() {
  var api = window.LeadsTable;
  if (LQL.sheet === 'no-fit') {
    var st = api ? api.state() : null;
    if (st && st.sel) delete st.sel.phase;
    var ph = document.getElementById('q-phase');
    if (ph) ph.hidden = true;
  }
  var b = document.getElementById('btn-allcols');
  if (b) { b.setAttribute('aria-pressed', LQL.all ? 'true' : 'false'); b.onclick = lqlToggleAll; }
  if (LQL.glance && window.LeadsGlance) {
    var gShow = LeadsGlance.show;
    LeadsGlance.show = function (v) { lqlSetSheet('', true); return gShow(v); };
  }
}

const NL = '\n';
/** In the first page script, in place of the old renderRows block (it starts with the same globals line Export reads). */
const LQL_ROW_FUNCTIONS = [lqlEsc, lqLaneClass, lqlShortDay, lqlDaysBetween, lqlToday, lqlTabKind, lqlLaneCell, lqlTabCell, lqlActionSort,
  lqlColIds, lqlSheetOk, lqlInSheet, lqlPickCols, lqlSheetCounts, lqlSheetsHtml, lqlOwnerLine, lqlNoteHtml, lqlShownTab, lqlGet, lqlPut,
  lqlState, lqlSetSheet, lqlDrawSheets, lqlDrawChrome, lqlToggleAll, lqlRenderRows];

const WORDS_JSON = JSON.stringify(LQL_WORDS);
const UNSAFE = /[<\\`]|\$\{/;
// The words go into a page script: plain text only — checked here, once.
if (UNSAFE.test(WORDS_JSON)) throw new Error('leadsPlanListUi: the sheet words must be plain text');

/** The page's settings as page-script JSON. The owners' names are already cleaned (leadSheetOwners); a name that still is
    not plain text (it never is) drops the owner lines rather than the page. */
function cfgJson(cfg) {
  const c = cfg || {};
  let owners = JSON.stringify((c.owners && typeof c.owners === 'object') ? c.owners : {});
  if (UNSAFE.test(owners)) owners = '{}';
  return '{"owners":' + owners + ',"close":' + !!c.close + ',"glance":' + !!c.glance + ',"words":' + WORDS_JSON + '}';
}

/** The first script's piece (replaces the old renderRows block): the same globals line, the functions, the state, renderRows. */
function leadsPlanRowsJs(cfg) {
  return "var SHOWN=[], SHOWN_TAB='';   /* what the table is showing right now — what Export sends */" + NL
    + '/* ── The Lead plan sheets (leadsPlanListUi.js) ── */' + NL
    + LQL_ROW_FUNCTIONS.map(function (f) { return f.toString(); }).join(NL) + NL
    + 'var LQL = lqlState(' + cfgJson(cfg) + ');' + NL
    + 'function renderRows(rows,why,st,h){ return lqlRenderRows(rows,why,st,h); }';
}

/** The last script (after the list and the strip): the start. */
function leadsPlanListScript() {
  return lqlStart.toString() + NL + 'lqlStart();';
}

const SHEETS_HTML = `<div class="lt-tabs lql-sheets" id="q-sheet" role="tablist" aria-label="Lead plan sheets"></div>
    <div id="q-sheet-owner" class="lql-owner" hidden></div>
    <div id="q-sheet-note" class="lql-note" role="note" hidden></div>
    `;

const ALLCOLS_BTN_HTML = '<button class="btn" id="btn-allcols" type="button" aria-pressed="false" title="Show every column: Service, Referred By, Tier, Booking, Invite, Webinar">All columns</button>';

/** The page sentence's extra words (never the switch's name). */
const PAGE_SENTENCE = ' The sheets above the tabs come from each lead’s Lead plan and Outcome.';

const LEADS_PLAN_LIST_CSS = `
  /* The Lead plan sheets (Round 2 Part B) */
  .lql-sheets { margin-bottom:6px; }
  #q-phase[hidden], .lql-sheets[hidden], .lql-owner[hidden], .lql-note[hidden] { display:none; }   /* .lt-tabs is display:flex: [hidden] must win */
  #q-sheet .lt-tab[data-sheet="today"], #q-sheet .lt-tab[data-sheet="urgent-ready"] { --tn-bg:var(--st-red-bg); --tn-fg:var(--st-red-fg); --tn-solid:var(--st-red-solid); }
  #q-sheet .lt-tab[data-sheet="triage"], #q-sheet .lt-tab[data-sheet="urgent-unclear"] { --tn-bg:var(--st-amber-bg); --tn-fg:var(--st-amber-fg); --tn-solid:var(--st-amber-solid); }
  #q-sheet .lt-tab[data-sheet="standard-ready"] { --tn-bg:var(--st-green-bg); --tn-fg:var(--st-green-fg); --tn-solid:var(--st-green-solid); }
  #q-sheet .lt-tab[data-sheet="future"] { --tn-bg:var(--st-blue-bg); --tn-fg:var(--st-blue-fg); --tn-solid:var(--st-blue-solid); }
  #q-sheet .lt-tab[data-sheet="getting-info"], #q-sheet .lt-tab[data-sheet="no-fit"], #q-sheet .lt-tab[data-sheet="closed"] { --tn-bg:var(--st-grey-bg); --tn-fg:var(--st-grey-fg); --tn-solid:var(--st-grey-solid); }
  .lql-owner { font-size:12.5px; color:#64748b; margin:0 0 8px; }
  .lql-note { background:var(--st-amber-bg); color:var(--st-amber-fg); border-radius:8px; padding:8px 12px; margin:0 0 10px; font-size:13px; }
  .lql-nc { color:#64748b; font-size:12px; }
  .lql-sub { font-size:11.5px; color:#64748b; margin-top:3px; }
  .lql-rev { color:var(--st-red-fg); font-weight:600; }
  .lql-od { color:var(--st-red-fg); font-weight:700; }
  td.lql-due .lql-od { font-size:11.5px; margin-top:2px; }
  .lql-tag { display:inline-block; font-size:10.5px; font-weight:700; padding:1px 7px; border-radius:10px; background:var(--st-grey-bg); color:var(--st-grey-fg); margin:2px 2px 0 0; }
  .lql-tag.lql-amber { background:var(--st-amber-bg); color:var(--st-amber-fg); }
  .lql-tag.lql-client { background:var(--st-blue-bg); color:var(--st-blue-fg); }
  #btn-allcols[aria-pressed="true"] { background:var(--head-bg); border-color:var(--navy); }
  .tbl-wrap table.lql-slim { min-width:900px; }
  .tbl-wrap table.lql-wide { min-width:1420px; }
  @media (max-width:760px) {
    .lql-sheets { border-bottom:0; gap:6px; }
    .lql-sheets .lt-tab { border:1px solid #e2e8f0; border-radius:999px; padding:6px 11px; margin-bottom:0; font-size:12.5px; }
    .lql-sheets .lt-tab.active { border-color:var(--navy); background:var(--head-bg); }
  }
`;

module.exports = {
  LQL_WORDS, LQL_COL_IDS, NOFIT_NOTE, LQL_ROW_FUNCTIONS, LEADS_PLAN_LIST_CSS, SHEETS_HTML, ALLCOLS_BTN_HTML, PAGE_SENTENCE,
  leadsPlanRowsJs, leadsPlanListScript, cfgJson,
  lqlEsc, lqlShortDay, lqlDaysBetween, lqlToday, lqlTabKind, lqlLaneCell, lqlTabCell, lqlActionSort, lqlColIds, lqlSheetOk, lqlInSheet,
  lqlPickCols, lqlSheetCounts, lqlSheetsHtml, lqlOwnerLine, lqlNoteHtml, lqlShownTab, lqlGet, lqlPut, lqlState, lqlSetSheet,
  lqlDrawSheets, lqlDrawChrome, lqlToggleAll, lqlRenderRows, lqlStart,
};
