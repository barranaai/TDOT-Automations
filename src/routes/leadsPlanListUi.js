'use strict';

/**
 * The Leads list by category (2026-12-10 — only while LEAD_QUALIFY=on; Faran: the five chart categories are the
 * top-level tabs, the booking stages are groups under each. Build spec leads-category-tabs-build-spec-v1, steps 3 + 4).
 *
 * What it puts on the Leads page (nothing at all while LEAD_QUALIFY is off or panel — the page is then the old page):
 *   #q-cat          the list engine's OWN tab row (leadsTableFilters.leadsPlanOpts: the facet "home"), drawn by CSS only as
 *                   a navy panel of five cards — Urgent + ready · Urgent + unclear · Standard + ready · Future potential ·
 *                   No current service fit — with the small buttons Not classified yet · Getting information · All (· Closed,
 *                   after All, only while closing is on) on the panel's top line. A new browser tab opens on All.
 *   #q-stage        directly under the panel: one button per booking stage with its number, ending in "All stages".
 *                   A press opens that group and goes to it; it never closes another.
 *   the lines       the stale-page line, "Owner: …" (LEAD_SHEET_OWNERS, display only), where the leads came from (on
 *                   Urgent + unclear), the amber consent line and the "closed as not viable" pointer (on No current service
 *                   fit), and the grey line "Each lead has one place on this list."
 *   the table       ONE table; the booking stages are GROUPS that open and close: a heading row per stage (never tr.row),
 *                   the lead rows of the open groups only. All and Not classified yet open on New only (or the first stage
 *                   with leads); every other tab opens every stage with leads; a person's open / close is kept per tab
 *                   (sessionStorage tdot_list_leads_groups); with a search or filter on every group with a match is open.
 *                   Slim by default — Lead · Received · Source / Reference · Priority · Lead plan · Current status — and
 *                   "All columns" brings back the other six (kept per computer). Closed on the Closed tab.
 * The shared list engine (listFilters.js) is not changed: this uses its hooks — o.render (renderRows) and o.pickCols
 * (lqlPickCols) — and the list's api (state, apply, core). Nothing is saved or changed on any lead from the list.
 *
 * The functions below are real functions: the page gets their source (fn.toString()) and the tests run the very same
 * code. They sit in a page script inside a Node template literal, so inside them: no backtick, no dollar-brace, no
 * backslash (test/leadsTabsUi.test.js and test/inlineScripts.test.js check).
 *
 * Also here (build spec §11.2 step 5 — Faran's Q3 = A and his Export answer A):
 *   "Due today"     a toggle button beside the search box, after Export: the list flag dueToday (leadsTableFilters) on /
 *                   off in ONE draw, inside any category; its number = the leads due in the category on view. While it is
 *                   on the table gains the Due column; while "Plan not finished" (a tick box in the Lead plan column) is
 *                   on, the Missing column; with either on and no column sort picked, the action order.
 *   Export          the page's Export button sends EVERY matching lead of the category on view — open and closed groups —
 *                   in group order, named after the category (and the stage, when ONE Stage chip is on). Each group
 *                   heading has its own small "Export" for that group only: the page's two Export globals are swapped
 *                   around the page's own exportLeads() and put back straight after. leadExport.js is not changed.
 * The "at a glance" boxes' click with the categories is in leadsGlanceUi.js (lqlGlanceShow): nothing of it is here.
 */

const rules = require('../services/leadPlanRules');
const { lqLaneClass } = require('./leadPlanUi');
const { leadsTableOpts, leadsR3Opts } = require('./leadsTableFilters');

// ══ THE WORDS ═══════════════════════════════════════════════════════════════════════════════════════════════════
// Every NEW or CHANGED sentence this file puts on screen is in the two objects below — one place, so a change is one
// edit. Approved by Faran on 2026-12-10 (build spec §13 A6 / A7).
// (The tab labels, their hover hints, the chart lines on the cards and the "a lead comes here when" sentences are
// leadPlanRules' HOME_WORDS / HOME_TIPS / HOME_HINTS / HOME_HOW. The amber consent line is NOFIT_NOTE, unchanged.)

/** Words the page is BUILT with (Node side: markup, CSS, the page sentence). Plain words: no quote marks, no < or >. */
const LQL_PAGE_WORDS = {
  caption: 'Leads by category',   // the tab row's name for a screen reader AND the caption on the panel (CSS shows it in capitals)
  stages: 'Stages in this category: press a stage to go to its group',   // the stage button row's name for a screen reader
  // the page sentence's extra words (never the switch's name)
  sentence: ' The cards at the top sort the leads by category, from each lead’s Lead plan and Outcome.',
  // the page sentence says "in groups by how far the booking invite has gone" (the old page: "in tabs by …")
  stageWord: 'groups',
  // the "Due today" button beside the search box, and its hover words
  dueBtn: 'Due today',
  dueTip: 'Show only the leads with something due today, in the category on view. Press again to show every lead.',
  // the Export button's hover words up to " as an Excel file: name, email, …" (the old page: "Download the leads shown
  // below (this tab, with your search and filters)")
  exportTip: 'Download the leads of the category on view (every stage group, open or closed, with your search and filters)',
  // Export's "Too many leads for one file (N) — narrow the list with …, 5000 at most." (the old page: "a tab or a filter").
  // It sits inside a quoted page-script sentence: no straight quote mark (' or ").
  exportNarrow: 'a category, a search or a filter',
};

/** Words the page FUNCTIONS put on screen (they reach the page as LQL.words.say). {n}, {m}, {title}, {count} are filled in. */
const LQL_SAY = {
  // ── a stage group's heading ──
  otherStage: 'Other stage',                          // the one last group for a stage this page does not know
  changed: 'This page has changed. Refresh it.',      // that group's hint, and the stale-page line
  count1: '1 lead',
  countN: '{n} leads',
  grpOpen: '{title}, {count}, open — press to close',     // the heading button's spoken name
  grpShut: '{title}, {count}, closed — press to open',
  grpNoLeads: '{title}, no leads',
  grpNoMatch: '{title}, no match',                    // while a search or filter is on: the leads are only filtered out
  grpExport: 'Export',                                // a heading's own small Export (that group only)
  grpExportTip: 'Download this group only (with your search and filters) as an Excel file',
  grpExportName: 'Export {title}, {count}',           // its spoken name: "Export New, 403 leads"
  // ── the stage buttons under the panel ──
  stGo: 'Go to this group in the list (opens it if it is closed)',
  stNoLeads: 'No leads at this stage',
  stNoMatch: 'No match at this stage',
  stAll: 'All stages',
  stAllTip: 'Open every group in the list',
  // ── a list with no rows ──
  emptyList: 'No leads awaiting booking — new intake submissions land here.',   // today's words
  emptyAll: 'No open leads on this list.',
  emptyAllClosed1: ' 1 closed lead is under Closed.',
  emptyAllClosedN: ' {n} closed leads are under Closed.',
  emptyNone: 'No leads here: every lead on this list has a category.',
  emptyYet: 'No leads here yet.',                     // then the tab's HOME_HOW sentence, then:
  emptyYetNone1: ' 1 lead is not classified yet.',
  emptyYetNoneN: ' {n} leads are not classified yet.',
  goNone: 'Go to Not classified yet',
  noMatchElsewhere: 'No match in this category — {n} elsewhere on the list.',
  showAll1: 'Show it in All',
  showAllN: 'Show them in All',
  noMatchClosed1: 'No match in this category. 1 match under Closed.',
  noMatchClosedN: 'No match in this category. {n} matches under Closed.',
  noMatchAllClosed1: 'No leads match your filters. 1 more match under Closed.',
  noMatchAllClosedN: 'No leads match your filters. {n} more matches under Closed.',
  showClosed: 'Show Closed',
  noMatch: 'No leads match your filters.',
  // ── the lines under the stage buttons ──
  from1: 'An automatic review is open on {n} of the 1 lead listed here (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).',
  fromN: 'An automatic review is open on {n} of the {m} leads listed here (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical).',
  closed1: '1 lead was closed as not eligible or not viable — see Closed',        // plan Q7 = A: the owner's own words
  closedN: '{n} leads were closed as not eligible or not viable — see Closed',
  sum: 'Each lead has one place on this list.',
  sumMore: ' All shows every category together. Numbers count records; one person can have more than one record.',   // not shown on a phone
  sumNotWanted1: ' 1 Not Wanted lead is only under All.',
  sumNotWantedN: ' {n} Not Wanted leads are only under All.',
  sumClosed: ' Closed leads are not in All.',
  // ── the Due column (it comes with "Due today") ──
  // a lead with an open automatic review and no due date: these two words in place of the dash (Faran's answer B, 2026-12-10)
  dueReview: 'Review open',
};

/** The words of the "Older, never invited" group (LEADS_OLDER_GROUP, 2026-12-14 — the owner's option B). They reach the
    page ONLY while that switch is on (merged into LQL.words.say there; off = the words above, exactly). The note is the
    group heading's muted line; the day in it is leadPlanRules.TRIAGE_FROM_DAY in words (a test pins the two together). */
const LQL_OLDER_SAY = {
  olderTitle: 'Older, never invited',
  olderNote: 'Received before 1 Dec 2026 and never invited. Shown apart so New shows recent leads. Nothing is changed on these leads.',
};

/** The words the page needs (the Lead plan's own: leadPlanRules, never copied; this page's new ones: LQL_SAY). */
const LQL_WORDS = {
  homes: rules.HOME_WORDS,
  lanes: rules.LANES,
  unread: rules.LANE_UNREAD,
  next: rules.NEXT,
  reasons: rules.reasonWords(false),   // closing off: the two reasons of before; closing on: all (cfgJson)
  say: LQL_SAY,
};

/** Every column with the Lead plan, in table order (= the list options' columns; a test pins it). */
const LQL_COL_IDS = ['lead', 'service', 'source', 'referred', 'received', 'tier', 'priority', 'leadPlan', 'due', 'missing', 'closed', 'booking', 'invite', 'status', 'webinar', 'del'];

/** The amber line on the No current service fit tab (idea 15 — Faran's exact words). */
const NOFIT_NOTE = 'No marketing consent is collected yet. Check before adding anyone to a newsletter.';

/* eslint-disable no-var, no-undef */
// ══ THE PAGE FUNCTIONS (their source goes on the page; the tests run them as they are) ════════════════════════════

// ── Pure (no DOM, no page globals) ──────────────────────────────────────────────────────────────────────────────

function lqlEsc(v) {
  return String(v == null ? '' : v).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');
}

function lqlHas(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }

/** A sentence with its numbers and names put in: every {key} of o. */
function lqlFill(text, o) {
  var out = String(text == null ? '' : text), k;
  for (k in (o || {})) if (lqlHas(o, k)) out = out.split('{' + k + '}').join(String(o[k]));
  return out;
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

/** An extra column's cell: Due (the day, "Overdue N days"; with no day, "Review open" while an automatic review is open on
    the lead — the row's own review, the one the "Review needed" line and the Due today rule read — else the dash), Missing
    (the gaps, then the basics), Closed (reason · who · day — never the typed "Other" text: it is not on the row; the lead
    page shows it). A cell reads the row only: the same under any filter. */
function lqlTabCell(c, kind, words, today) {
  var w = words || {}, none = '<span class="muted">—</span>';
  if (kind === 'due') {
    /* a day always wins (also while a review is open); the words come from LQL_SAY only — without them, the dash */
    if (!c.due) { var rv = (w.say || {}).dueReview; return c.review && rv ? lqlEsc(rv) : none; }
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

/** The action order while "Due today" or "Plan not finished" is on (no column sort picked): the row's actionKey (existing
    and previous clients, reviews, overdue oldest first, lane), then newest, then the higher id. Stable. */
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
    "All columns": every column in table order. Right after Lead plan: Due while "Due today" is on, Missing while "Plan not
    finished" is on (both on = Due, then Missing), Closed on the Closed tab.
    tab = the category tab on view ('' = All); st = the list's state. */
function lqlColIds(tab, all, st) {
  var base = all ? ['lead', 'service', 'source', 'referred', 'received', 'tier', 'priority', 'leadPlan', 'booking', 'invite', 'status', 'webinar', 'del']
    : ['lead', 'received', 'source', 'priority', 'leadPlan', 'status', 'del'];
  var extra = [];
  if (st && st.dueToday) extra.push('due');
  if (st && st.unfinished) extra.push('missing');
  if (tab === 'closed') extra.push('closed');
  if (!extra.length) return base;
  var i = base.indexOf('leadPlan');
  return base.slice(0, i + 1).concat(extra).concat(base.slice(i + 1));
}

/** "Owner: Melanie, Arpit" under the panel on a tab that has owners (LEAD_SHEET_OWNERS; display only); '' when none. */
function lqlOwnerLine(sheet, owners) {
  var names = (owners && sheet && Object.prototype.hasOwnProperty.call(owners, sheet)) ? owners[sheet] : null;
  if (!names || !names.length) return '';
  return 'Owner: ' + names.map(lqlEsc).join(', ');
}

/** The amber line on the No current service fit tab (idea 15); '' on the others. */
function lqlNoteHtml(sheet) {
  return sheet === 'no-fit' ? 'No marketing consent is collected yet. Check before adding anyone to a newsletter.' : '';
}

/** The tab on view: the category chosen in the list engine's own tab row ('' = All). */
function lqlTabOf(st) { var l = st && st.sel && st.sel.home; return (l && l.length) ? String(l[0]) : ''; }

/** The key a tab's open / closed choices are kept under ('all' for the All tab). */
function lqlTabKey(tab) { return tab ? String(tab) : 'all'; }

/**
 * The rows split into stage groups: [{ key, title, rows, known }] — a STABLE split (each group keeps the rows' order).
 * One group for EVERY stage of the engine's own order (also with no rows: an empty heading), in that order; a row whose
 * stage is not in the order goes to one last group (say.otherStage), never dropped.
 */
function lqlGroups(rows, order, labelOf, say) {
  var groups = [], by = {}, other = null;
  (order || []).forEach(function (k) {
    var id = String(k), g = { key: id, title: labelOf ? String(labelOf(id)) : id, rows: [], known: true };
    by['s:' + id] = g; groups.push(g);
  });
  (rows || []).forEach(function (r) {
    var k = String(r && r.phase != null ? r.phase : '').trim(), g = by['s:' + k];
    if (!g) { if (!other) other = { key: '~other', title: String((say || {}).otherStage || ''), rows: [], known: false }; g = other; }
    g.rows.push(r);
  });
  if (other) groups.push(other);
  return groups;
}

/**
 * The groups that start open on a tab nobody has touched (Faran's Q6 = A).
 * All ('') and Not classified yet ('none'): only New — or, when New has no lead, the first stage that has one.
 * Every other tab: every stage that has leads. newOnly (optional): the tabs of the first kind.
 */
function lqlDefaultOpen(tab, groups, newOnly) {
  var list = (groups || []).filter(function (g) { return g.rows.length > 0; });
  var one = (newOnly || ['', 'none']).indexOf(tab == null ? '' : String(tab)) >= 0;
  if (!one) return list.map(function (g) { return String(g.key); });
  for (var i = 0; i < list.length; i++) if (String(list[i].key) === 'new') return ['new'];
  return list.length ? [String(list[0].key)] : [];
}

/**
 * Which groups are open: { stage: true | false } for every group on screen.
 * o: { kept: this tab's kept choices, filtered: is a search or filter on, temp: the choices made under this very search }.
 * Not filtered: a kept choice, else the tab's default. Filtered: OPEN, unless the person closed it under this search.
 * A stage with no lead is never open (its heading is greyed and cannot open).
 */
function lqlOpenMap(tab, groups, o) {
  o = o || {};
  var out = {}, def = {}, pick = (o.filtered ? o.temp : o.kept) || {};
  if (!o.filtered) lqlDefaultOpen(tab, groups, o.newOnly).forEach(function (id) { def[id] = true; });
  (groups || []).forEach(function (g) {
    var id = String(g.key);
    if (!g.rows.length) { out[id] = false; return; }
    out[id] = lqlHas(pick, id) && typeof pick[id] === 'boolean' ? pick[id] : (o.filtered ? true : def[id] === true);
  });
  return out;
}

/** A copy of a choices map with these stages set open or closed. */
function lqlSetOpen(map, ids, open) {
  var out = {}, k;
  for (k in (map || {})) if (lqlHas(map, k) && typeof map[k] === 'boolean') out[k] = map[k];
  (ids || []).forEach(function (id) { out[String(id == null ? '' : id)] = open === true; });
  return out;
}

/** What was kept, made safe: { tab: { stage: true | false } } — anything else in it is dropped. */
function lqlNormKept(v) {
  var out = {}, t, k;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (t in v) {
    if (!lqlHas(v, t) || !v[t] || typeof v[t] !== 'object' || Array.isArray(v[t])) continue;
    out[t] = {};
    for (k in v[t]) if (lqlHas(v[t], k) && typeof v[t][k] === 'boolean') out[t][k] = v[t][k];
  }
  return out;
}

/** Is any search or filter on — anything the list shows as a chip (search, a flag, the dates, a column filter, the Stage chip)? The tab is not one. */
function lqlHasFilter(LT, st) { return !!(LT && st && LT.chips(st).length); }

/** The search and filters in words a change can be seen in (the tab too): the choices made under one are forgotten at the next. */
function lqlFilterSig(LT, st, tab) {
  return JSON.stringify([String(tab || ''), LT.chips(st).map(function (c) { return [c.key, String(c.text).toLowerCase()]; })]);
}

/** The heading button's spoken name: "New, 403 leads, open — press to close". An empty stage: "…, no leads"; while a
    search or filter is on: "…, no match" (the leads are only filtered out). */
function lqlGroupLabel(title, n, open, filtered, say) {
  var w = say || {};
  if (!n) return lqlFill(filtered ? w.grpNoMatch : w.grpNoLeads, { title: title });
  return lqlFill(open ? w.grpOpen : w.grpShut, { count: lqlFill(n === 1 ? w.count1 : w.countN, { n: n }), title: title });
}

/** A stage's colour name (the look only): blue New / Invite sent, amber the reminders, red Expired; grey for a stage the page does not know. */
function lqlStageTone(key, stage) {
  var t = stage && stage.tones && lqlHas(stage.tones, key) ? String(stage.tones[key]) : 'grey';
  return ['blue', 'amber', 'red', 'green', 'grey'].indexOf(t) >= 0 ? t : 'grey';
}

/**
 * A group's heading row. NEVER class "row" (the lead rows' click and hover are bound to tr.row).
 * The whole line opens and closes it; the button carries aria-expanded and the spoken name; the words stay in view when
 * the table scrolls sideways (.lql-grp-t is sticky-left). An empty stage: greyed, a disabled button, no Export.
 * A group with leads also carries its own small Export (class lql-grp-x): that group only; it never opens or closes it.
 * filtered: a search or filter is on (only the zero words change).
 */
function lqlGroupHead(g, open, span, stage, filtered, say) {
  var id = String(g.key), n = g.rows.length, tone = lqlStageTone(id, stage), w = say || {};
  var hint = g.known === false ? String(w.changed || '') : ((stage && stage.hints && lqlHas(stage.hints, id)) ? stage.hints[id] : '');
  var cls = 'lql-grp ' + (n ? (open ? 'open' : 'shut') : 'zero') + ' tone-' + tone;
  return '<tr class="' + cls + '" data-gk="' + lqlEsc(id) + '"><td colspan="' + span + '"><span class="lql-grp-t">'
    + '<button type="button" class="lql-grp-b" data-gk="' + lqlEsc(id) + '"' + (n ? ' aria-expanded="' + (open ? 'true' : 'false') + '"' : ' disabled')
    + ' aria-label="' + lqlEsc(lqlGroupLabel(g.title, n, open, filtered, say)) + '">'
    + '<span class="lql-chev" aria-hidden="true"></span><span><b>' + lqlEsc(g.title) + '</b> · <span class="lql-grp-n">' + n + '</span></span></button>'
    + (hint ? '<span class="lql-grp-h">' + lqlEsc(hint) + '</span>' : '')
    + (n ? '<button type="button" class="lql-grp-x" data-gx="' + lqlEsc(id) + '" title="' + lqlEsc(w.grpExportTip) + '" aria-label="'
      + lqlEsc(lqlFill(w.grpExportName, { count: lqlFill(n === 1 ? w.count1 : w.countN, { n: n }), title: g.title })) + '">' + lqlEsc(w.grpExport) + '</button>' : '')
    + '</span></td></tr>';
}

/** The stage buttons (Faran's Q5 = A): one per stage with its number, ENDING in "All stages". A stage with no lead: greyed
    and disabled — "No match at this stage" while a search or filter is on, "No leads at this stage" otherwise.
    A press never closes a group. (No "Close all": not in the approved look — build spec §13 A3.) */
function lqlStripHtml(groups, total, stage, filtered, say) {
  var w = say || {};
  var h = (groups || []).map(function (g) {
    var id = String(g.key), n = g.rows.length;
    return '<button type="button" class="lql-st tone-' + lqlStageTone(id, stage) + (n ? '' : ' zero') + '" data-go="' + lqlEsc(id) + '"' + (n ? '' : ' disabled')
      + ' title="' + lqlEsc(n ? w.stGo : (filtered ? w.stNoMatch : w.stNoLeads)) + '">' + lqlEsc(g.title) + ' <b>' + n + '</b></button>';
  }).join('');
  h += '<button type="button" class="lql-st lql-st-all" data-all="1" title="' + lqlEsc(w.stAllTip) + '">' + lqlEsc(w.stAll) + ' <b>' + total + '</b></button>';
  return h;
}

/**
 * The words of a list with no rows (one table row; never a heading).
 * i: { any: are there leads at all, tab, tabTotal: leads in this category with no filter, how: when a lead comes to this
 *      tab, none: leads not classified yet (no filter), inAll: matches All would show, inClosed: matches under Closed }.
 * Answers { text, go: '' | a tab id the button opens ('all' = All), goText }.
 */
function lqlEmptyWords(i, say) {
  var w = say || {}, m;
  if (!i.any) return { text: w.emptyList, go: '', goText: '' };
  if (!i.tabTotal && i.tab === '') return { text: w.emptyAll + (i.inClosed ? lqlFill(i.inClosed === 1 ? w.emptyAllClosed1 : w.emptyAllClosedN, { n: i.inClosed }) : ''), go: '', goText: '' };
  if (!i.tabTotal && i.tab === 'none') return { text: w.emptyNone, go: '', goText: '' };
  if (!i.tabTotal) {
    m = (i.none && i.tab !== 'closed') ? i.none : 0;
    return { text: w.emptyYet + (i.how ? ' ' + i.how : '') + (m ? lqlFill(m === 1 ? w.emptyYetNone1 : w.emptyYetNoneN, { n: m }) : ''),
      go: m ? 'none' : '', goText: m ? w.goNone : '' };
  }
  if (i.tab !== '' && i.inAll) return { text: lqlFill(w.noMatchElsewhere, { n: i.inAll }), go: 'all', goText: i.inAll === 1 ? w.showAll1 : w.showAllN };
  if (i.tab !== 'closed' && i.inClosed) {
    if (i.tab === '') return { text: lqlFill(i.inClosed === 1 ? w.noMatchAllClosed1 : w.noMatchAllClosedN, { n: i.inClosed }), go: 'closed', goText: w.showClosed };
    return { text: lqlFill(i.inClosed === 1 ? w.noMatchClosed1 : w.noMatchClosedN, { n: i.inClosed }), go: 'closed', goText: w.showClosed };
  }
  return { text: w.noMatch, go: '', goText: '' };
}

/** The line on Urgent + unclear: how many of the leads listed (with the search and filters) have an automatic review open. '' for an empty list. */
function lqlFromLine(rows, say) {
  var w = say || {}, m = (rows || []).length, n = 0;
  (rows || []).forEach(function (r) { if (r && r.review === true) n++; });
  if (!m) return '';
  return lqlFill(m === 1 ? w.from1 : w.fromN, { n: n, m: m });
}

/** The owner's line on the fifth card while closing is on (plan Q7 = A, his words). '' when there is none. */
function lqlClosedLine(n, say) {
  var w = say || {};
  if (!n) return '';
  return lqlFill(n === 1 ? w.closed1 : w.closedN, { n: n });
}

/** The grey line (HTML: the words escaped, numbers only). The Not Wanted and Closed sentences are never hidden, on a phone
    too: they are why the categories do not add up to All / why All is not every lead. */
function lqlSumLine(notWanted, close, say) {
  var w = say || {};
  return lqlEsc(w.sum)
    + '<span class="lql-sum-more">' + lqlEsc(w.sumMore) + '</span>'
    + (notWanted ? lqlEsc(lqlFill(notWanted === 1 ? w.sumNotWanted1 : w.sumNotWantedN, { n: notWanted })) : '')
    + (close ? lqlEsc(w.sumClosed) : '');
}

// ── On the page (reads the page's globals: LQL, ALLROWS, SHOWN, SHOWN_TAB, LeadsTable, LeadsGlance, the cell helpers) ──

/** Storage that never fails, and never writes after Sign Out (like the list engine's own save). */
function lqlGet(store, k) { try { return window[store].getItem(k); } catch (e) { return null; } }
function lqlPut(store, k, v) { if (window.TDOT_SIGNED_OUT) return; try { window[store].setItem(k, v); } catch (e) { /* not kept — fine */ } }

/** The page's state: what the groups and the lines need. cfg.homes = every home id this page knows. "All columns" is kept
    per computer. (The category tab on view is the list engine's own: lqlTabOf(state).) */
function lqlState(cfg) {
  var c = cfg || {}, L = { all: false, close: !!c.close, glance: !!c.glance, owners: c.owners || {}, words: c.words || {}, stage: c.stage || {}, how: c.how || {},
    homes: c.homes || [], kept: null, temp: { sig: null, map: {} }, last: null };
  L.all = lqlGet('localStorage', 'tdot_leads_allcols') === '1';
  return L;
}

/** The kept open / closed choices, { tab: { stage: true | false } }: read once per page, for this browser tab. */
function lqlKept() {
  if (LQL.kept) return LQL.kept;
  var raw = null;
  try { raw = JSON.parse(lqlGet('sessionStorage', 'tdot_list_leads_groups') || 'null'); } catch (e) { raw = null; }
  LQL.kept = lqlNormKept(raw);
  return LQL.kept;
}
/** Nothing is written after Sign Out (lqlPut); Sign Out clears the key by its tdot_list_ prefix. */
function lqlKeptSave() { lqlPut('sessionStorage', 'tdot_list_leads_groups', JSON.stringify(LQL.kept || {})); }

/** Open / closed for the groups on view. Another search or filter (or none): the temporary choices go. */
function lqlGroupState(tab, groups, st) {
  var api = window.LeadsTable, LT = api && api.core;
  var filtered = lqlHasFilter(LT, st);
  var sig = filtered ? lqlFilterSig(LT, st, tab) : null;
  if (LQL.temp.sig !== sig) LQL.temp = { sig: sig, map: {} };
  return { filtered: filtered, open: lqlOpenMap(tab, groups, { kept: lqlKept()[lqlTabKey(tab)], filtered: filtered, temp: LQL.temp.map }) };
}

/** Open or close these groups: under a search or filter only for that search; otherwise kept for the tab. Then the table
    again — from the last hand-over (LQL.last), never through the list engine. */
function lqlSetGroups(ids, open) {
  var L = LQL.last;
  if (!L) return;
  if (L.filtered) LQL.temp.map = lqlSetOpen(LQL.temp.map, ids, open);
  else { var k = lqlKept(), t = lqlTabKey(L.tab); k[t] = lqlSetOpen(k[t], ids, open); lqlKeptSave(); }
  lqlDrawGroups();
}
function lqlToggle(id) { var L = LQL.last; id = String(id); if (L && L.count[id]) lqlSetGroups([id], L.open[id] !== true); }
function lqlAllGroups(open) { var L = LQL.last; if (L) lqlSetGroups(L.ids, open === true); }

function lqlGrpButton(id) {
  var list = document.querySelectorAll('#qbody .lql-grp-b');
  for (var i = 0; i < list.length; i++) if (list[i].getAttribute('data-gk') === String(id)) return list[i];
  return null;
}
/** A group heading's own Export button, as it is in the page now (null when the group has no leads). */
function lqlGrpExport(id) {
  var list = document.querySelectorAll('#qbody .lql-grp-x');
  for (var i = 0; i < list.length; i++) if (list[i].getAttribute('data-gx') === String(id)) return list[i];
  return null;
}

/** A group heading's own Export: that group only (every matching lead of it, open or closed), named "<category> - <stage>".
    The page's own exportLeads() reads SHOWN and SHOWN_TAB at once when it is called, so the two are swapped for the call
    and put back straight after — also when it throws. (While one export runs, a second press is ignored by the page's own
    guard on the Export button.) Nothing else of the page's state is touched. */
function lqlExportGroup(id) {
  var L = LQL.last, g = null;
  if (!L) return;
  L.groups.forEach(function (x) { if (String(x.key) === String(id)) g = x; });
  if (!g || !g.rows.length) return;
  var keepRows = SHOWN, keepName = SHOWN_TAB;
  SHOWN = g.rows;
  SHOWN_TAB = L.tabName + ' - ' + g.title;
  try { exportLeads(); } finally { SHOWN = keepRows; SHOWN_TAB = keepName; }
}

/** A stage button above the table: open that group if it is closed, bring its heading into view, put the focus on it.
    Never closes another. (The one media query read here is "reduce motion": the scroll is then not animated.) */
function lqlGo(id) {
  var L = LQL.last;
  id = String(id);
  if (!L || !L.count[id]) return;
  if (L.open[id] !== true) lqlSetGroups([id], true);
  var b = lqlGrpButton(id);
  if (!b) return;
  var calm = false;
  try { calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { calm = true; }
  try { b.focus({ preventScroll: true }); } catch (e) { b.focus(); }
  try { b.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' }); } catch (e) { try { b.scrollIntoView(); } catch (e2) { /* nothing to scroll */ } }
}

/** The list engine's o.pickCols: the columns of lqlColIds, looked up by id in the engine's column list (it draws them in
    this order). The state is read fresh on every call: "Clear filters" replaces the state object. */
function lqlPickCols(tabCols, tab, allCols) {
  var list = allCols || tabCols || [], st = window.LeadsTable ? LeadsTable.state() : null;
  return lqlColIds(tab == null ? '' : String(tab), LQL.all, st).map(function (id) {
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    return null;
  }).filter(Boolean);
}

/** One lead's row (the cells the page drew before, moved as they are); ids = the column ids on view; cls = the group's classes for the row. */
function lqlRowHtml(c, ids, words, today, cls) {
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
    if (id === 'due' || id === 'missing' || id === 'closed') return '<td class="lql-' + id + '">' + lqlTabCell(c, id, words, today) + '</td>';
    if (id === 'booking') return '<td>' + statusPill(c.bookingStatus) + '</td>';
    if (id === 'invite') return '<td>' + invitePill(c) + '</td>';
    if (id === 'status') return '<td>' + statusCell(c.status) + '</td>';
    if (id === 'webinar') return '<td>' + (c.webinar ? qpill('blue', 'Webinar') + (c.webinarDay ? '<div class="muted" style="font-size:11.5px;margin-top:2px">' + escHtml(stDay(Date.parse(c.webinarDay + 'T12:00:00Z'))) + '</div>' : '') + (c.webinarEmailDay ? '<div class="muted" style="font-size:11.5px;margin-top:2px">Email sent ' + escHtml(stDay(Date.parse(c.webinarEmailDay + 'T12:00:00Z'))) + '</div>' : '') : '<span class="muted">—</span>') + '</td>';
    if (id === 'del') return '<td><button class="del-btn" type="button" data-del-lead="' + escHtml(c.id) + '" title="Delete this lead (careful — removes its Monday row and OneDrive folder)">' + TDOT_DEL_SVG + '</button></td>';
    return '<td></td>';
  };
  return '<tr class="row' + (cls ? ' ' + cls : '') + '" data-id="' + escHtml(c.id) + '">' + ids.map(cell).join('') + '</tr>';
}

/** The stage buttons, drawn again with the numbers of the rows on view; a button that had the focus keeps it. */
function lqlDrawStrip(show) {
  var box = document.getElementById('q-stage'), L = LQL.last;
  if (!box) return;
  if (!show || !L) { box.innerHTML = ''; box.hidden = true; return; }
  var act = document.activeElement, on = (act && box.contains(act)) ? (act.getAttribute('data-go') !== null ? 'go:' + act.getAttribute('data-go') : 'all:' + act.getAttribute('data-all')) : null;
  box.hidden = false;
  box.innerHTML = lqlStripHtml(L.groups, L.rows.length, LQL.stage, L.filtered, LQL.words.say);
  Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
    var go = b.getAttribute('data-go'), all = b.getAttribute('data-all');
    b.onclick = go !== null ? function () { lqlGo(go); } : function () { lqlAllGroups(all === '1'); };
    if (on !== null && on === (go !== null ? 'go:' + go : 'all:' + all)) b.focus();
  });
}

/** The table body from the last hand-over (LQL.last): every heading, the rows of the OPEN groups only. Also after open / close. */
function lqlDrawGroups() {
  var L = LQL.last, tb = document.getElementById('qbody');
  if (!L || !tb) return;
  var gs = lqlGroupState(L.tab, L.groups, L.st);
  L.filtered = gs.filtered; L.open = gs.open;
  /* a redraw must not take the focus off a heading's button OR its Export (open / close with the keyboard; the list read
     again after an export) */
  var act = document.activeElement, cls = (act && act.getAttribute) ? String(act.className || '') : '', back = null;
  if (cls === 'lql-grp-b') back = ['b', act.getAttribute('data-gk')];
  else if (cls === 'lql-grp-x') back = ['x', act.getAttribute('data-gx')];
  var span = L.cols.length, html = [];
  L.groups.forEach(function (g) {
    var id = String(g.key), open = gs.open[id] === true, n = g.rows.length, tone = lqlStageTone(id, LQL.stage);
    html.push(lqlGroupHead(g, open, span, LQL.stage, gs.filtered, LQL.words.say));
    if (!open) return;
    g.rows.forEach(function (c, i) { html.push(lqlRowHtml(c, L.cols, LQL.words, L.today, 'lql-in tone-' + tone + (i === n - 1 ? ' lql-last' : ''))); });
  });
  tb.innerHTML = html.join('');
  Array.prototype.forEach.call(tb.querySelectorAll('tr.row'), function (tr) {
    tr.onclick = function () { window.location.href = '/admin/lead/' + encodeURIComponent(tr.getAttribute('data-id')); };
  });
  Array.prototype.forEach.call(tb.querySelectorAll('tr.lql-grp'), function (tr) {
    /* the whole heading line; Enter / Space on its button arrive here as a click too — never a press on its Export */
    tr.onclick = function (e) { var t = e && e.target; if (t && t.closest && t.closest('.lql-grp-x')) return; lqlToggle(tr.getAttribute('data-gk')); };
  });
  Array.prototype.forEach.call(tb.querySelectorAll('.lql-grp-x'), function (b) {
    b.onclick = function (e) { if (e && e.stopPropagation) e.stopPropagation(); lqlExportGroup(b.getAttribute('data-gx')); };
  });
  lqlDrawStrip(true);
  if (back) {
    var nb = back[0] === 'b' ? lqlGrpButton(back[1]) : (lqlGrpExport(back[1]) || lqlGrpButton(back[1]));   /* the Export is gone when the group emptied: its heading takes the focus */
    if (nb) { try { nb.focus({ preventScroll: true }); } catch (e) { nb.focus(); } }
  }
}

/** Open a tab of the engine's own tab row ('all' = All). The focus goes on the tab BEFORE the press: the engine then carries
    it over its own redraw (it keeps the focus only when it was inside the tab row). Afterwards the button that is in the
    page NOW is focused again — never the old, detached one. */
function lqlOpenTab(id) {
  var want = id === 'all' ? '' : String(id), list = document.querySelectorAll('#q-cat button'), i, j, now;
  for (i = 0; i < list.length; i++) {
    if (list[i].getAttribute('data-quick') !== want) continue;
    try { list[i].focus(); } catch (e) { /* fine */ }
    list[i].click();
    now = document.querySelectorAll('#q-cat button');
    for (j = 0; j < now.length; j++) if (now[j].getAttribute('data-quick') === want) { try { now[j].focus(); } catch (e2) { /* fine */ } break; }
    return true;
  }
  return false;
}

/** The lines under the stage buttons, for the category on view, and the table's width class. Every number is on the same
    footing as the numbers on the cards: with the search and every filter. rows = the matching leads of the category. */
function lqlDrawLines(st, tab, rows) {
  var api = window.LeadsTable, LT = api && api.core, known = LQL.homes || [], say = LQL.words.say || {}, stale = false, nw = 0, nv = 0;
  var set = function (id, html) { var el = document.getElementById(id); if (el) { el.innerHTML = html; el.hidden = !html; } };
  ALLROWS.forEach(function (r) {
    var h = String(r && r.home != null ? r.home : '');
    if (known.indexOf(h) < 0) stale = true;   /* no home, or one this page does not know (built before a switch changed) */
    if (!LT || !LT.passes(r, st, 'home')) return;
    if (h === 'not-wanted') nw++;
    if (h === 'closed' && r.closeReason === 'not-viable') nv++;
  });
  set('q-cat-stale', stale ? lqlEsc(say.changed) : '');
  set('q-cat-owner', lqlOwnerLine(tab, LQL.owners));
  set('q-cat-from', tab === 'urgent-unclear' ? lqlEsc(lqlFromLine(rows, say)) : '');
  set('q-cat-note', lqlNoteHtml(tab));
  set('q-cat-closed', (LQL.close && tab === 'no-fit') ? lqlEsc(lqlClosedLine(nv, say)) : '');
  var sum = document.getElementById('q-cat-sum');
  if (sum) sum.innerHTML = lqlSumLine(nw, LQL.close, say);
  /* the table's width: slim / all columns (the only place that sets it — it runs on every draw) */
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

/** The "Due today" button: the list flag on / off, ONE draw. The state is read fresh ("Clear filters" replaces the state
    object). Nothing is kept by this button itself: the flag is part of the list's own kept filters. */
function lqlDueToggle() {
  var api = window.LeadsTable; if (!api) return;
  var st = api.state(); st.dueToday = !st.dueToday; api.apply('filter');
}

/** The table (the list engine's o.render): the rows it filtered and sorted (the category, the search, every filter), split
    by stage. Answers { shown: the matching leads of the category (open and closed groups), total: every lead of the
    category with no search or filter }. It never reads the tab row or the header (the engine draws them afterwards). */
function lqlRenderRows(rows, why, st, h) {
  var tb = document.getElementById('qbody'), api = window.LeadsTable, LT = api && api.core, tab = lqlTabOf(st), say = LQL.words.say || {};
  rows = rows || [];
  if (!tb || !LT) return { shown: rows.length, total: ALLROWS.length };
  if (h && h.defaultSort && st && (st.dueToday || st.unfinished)) rows = lqlActionSort(rows);
  else if (window.LeadsGlance) rows = LeadsGlance.order(rows, h);   /* urgent leads first under the normal order */
  if (window.LeadsGlance) LeadsGlance.render(st);   /* always the list's own state: a box is pressed only on All by its own test */
  var ph = (LT.FACETS && LT.FACETS.phase) || null, order = (ph && ph.order) || [];
  var groups = lqlGroups(rows, order, function (k) { return LT.labelOf('phase', k); }, say);
  /* this category with no search and no filter: the engine's own rules (a tab kept apart is never in All) */
  var e0 = LT.emptyState(); if (tab) e0.sel.home = [tab];
  var tabTotal = LT.filterRows(ALLROWS, e0).length;
  var cols = lqlColIds(tab, LQL.all, st), count = {};
  groups.forEach(function (g) { count[String(g.key)] = g.rows.length; });
  var tabName = tab ? LT.labelOf('home', tab) : ((LQL.words.homes || {})[''] || 'All');
  LQL.last = { tab: tab, tabName: tabName, st: st, h: h, rows: rows, groups: groups, count: count, ids: groups.map(function (g) { return String(g.key); }),
    cols: cols, today: lqlToday(), tabTotal: tabTotal, filtered: false, open: {} };
  /* Export (Faran's answer A) sends every matching lead of the category on view — open AND closed groups — in group
     order; the name is the category, then the stage when exactly ONE Stage chip is on ("All - Expired") */
  var all = [];
  groups.forEach(function (g) { all = all.concat(g.rows); });
  SHOWN = all;
  var one = (st && st.sel && st.sel.phase && st.sel.phase.length === 1) ? LT.labelOf('phase', st.sel.phase[0]) : '';
  SHOWN_TAB = tabName + (one ? ' - ' + one : '');
  lqlDrawLines(st, tab, rows);
  /* the "Due today" button: pressed while its flag is on; its number = the leads due in the category on view, with the
     search and every other filter (the same footing as the numbers on the cards) */
  var db = document.getElementById('btn-due'), dn = document.getElementById('due-n');
  if (db) {
    db.setAttribute('aria-pressed', st && st.dueToday ? 'true' : 'false');
    if (dn) dn.textContent = String(ALLROWS.filter(function (r) { return LT.FLAGS.dueToday.test(r) && LT.passes(r, st, 'dueToday'); }).length);
  }
  if (!rows.length) {
    var noneState = LT.emptyState(); noneState.sel.home = ['none'];
    var inAll = 0, inClosed = 0;
    ALLROWS.forEach(function (r) { if (!LT.passes(r, st, 'home')) return; if (LT.apartOf('home', r)) inClosed++; else inAll++; });
    var w = lqlEmptyWords({ any: ALLROWS.length > 0, tab: tab, tabTotal: tabTotal, how: (LQL.how || {})[tab] || '',
      none: LT.filterRows(ALLROWS, noneState).length, inAll: inAll, inClosed: inClosed }, say);
    tb.innerHTML = '<tr class="lql-none"><td colspan="' + cols.length + '" class="empty"><span class="lql-none-t">' + lqlEsc(w.text)
      + (w.go ? ' <button type="button" class="btn lql-none-b" data-open="' + lqlEsc(w.go) + '">' + lqlEsc(w.goText) + '</button>' : '') + '</span></td></tr>';
    var nb = tb.querySelector('.lql-none-b');
    if (nb) nb.onclick = function () { lqlOpenTab(nb.getAttribute('data-open')); };
    lqlDrawStrip(false);
    return { shown: 0, total: tabTotal };
  }
  lqlDrawGroups();
  return { shown: rows.length, total: tabTotal };
}

/** After the list (and the strip) are on the page, before the first rows arrive: "All columns" and "Due today" are wired,
    and a kept stage this page no longer knows (the 3rd reminder switched off) is taken out of the Stage filter. */
function lqlStart() {
  var api = window.LeadsTable;
  var b = document.getElementById('btn-allcols');
  if (b) { b.setAttribute('aria-pressed', LQL.all ? 'true' : 'false'); b.onclick = lqlToggleAll; }
  var d = document.getElementById('btn-due');
  if (d) d.onclick = lqlDueToggle;
  if (!api || !api.core) return;
  var st = api.state(), ph = api.core.FACETS && api.core.FACETS.phase, order = (ph && ph.order) || [];
  if (st && st.sel && st.sel.phase) {
    var keep = st.sel.phase.filter(function (v) { return order.indexOf(v) >= 0; });
    if (keep.length) st.sel.phase = keep; else delete st.sel.phase;
  }
}

// ── "Older, never invited" (LEADS_OLDER_GROUP, 2026-12-14): on the page ONLY while that switch is on ─────────────────
// The owner's option B: the leads leadPlanRules.oldUntouched picks (received before 1 Dec 2026, never invited, an empty
// Lead plan cell — the server marks their rows older: true; the rule is not copied here) are shown in their own group,
// directly under New, CLOSED until a person opens it (on every tab; under a search, a filter or a glance box too while
// New itself has a match on view — when the search or filter leaves New empty, it opens like any group, review 2026-12-14).
// When every New lead on view is an older one, the empty New heading is left out (the stage button New still counts them
// all and goes to the older group): never "New · 0" above leads that are only shown apart.
// A display split of the New group only: the stage buttons (New's number is the whole stage; no new button), the cards,
// the boxes, the filters, Export and each lead's category are unchanged. Nothing is saved or changed on any lead.
// Each function takes the function it wraps as its first argument (base); lqlOlderInstall puts them in place on the page.

/** The New group split in two: the rows marked older: true go to their own group (key 'older'), directly after New; New
    keeps the rest. Stable. No such row (with the search and filters): the groups exactly as they were. Every New row an
    older one: the older group in New's place, no New heading (it carries New's title for the stage button). */
function lqlOlderSplit(groups, say) {
  var out = [], w = say || {};
  (groups || []).forEach(function (g) {
    if (String(g.key) !== 'new') { out.push(g); return; }
    var keep = [], old = [];
    g.rows.forEach(function (r) { if (r && r.older === true) old.push(r); else keep.push(r); });
    if (!old.length) { out.push(g); return; }
    if (keep.length) out.push({ key: g.key, title: g.title, rows: keep, known: g.known });
    out.push({ key: 'older', title: String(w.olderTitle || ''), rows: old, known: true, newTitle: g.title, newKnown: g.known });
  });
  return out;
}

/** lqlGroups, then the split. */
function lqlOlderGroups(base, rows, order, labelOf, say) { return lqlOlderSplit(base(rows, order, labelOf, say), say); }

/** The groups a tab opens by itself, never the older group: chosen as if it were not there (on All with New empty, the
    next stage with leads opens — not the older group). */
function lqlOlderDefaultOpen(base, tab, groups, newOnly) {
  return base(tab, (groups || []).filter(function (g) { return String(g.key) !== 'older'; }), newOnly);
}

/** Open / closed: the older group is open only when the person opened it (kept for the tab, or under this very search) —
    except under a search or filter that leaves New with no match on view: then it opens like any group (a name search
    that finds only an older lead shows that lead). Everything else exactly as lqlOpenMap answers. */
function lqlOlderOpenMap(base, tab, groups, o) {
  var m = base(tab, groups, o), x = o || {}, pick = (x.filtered ? x.temp : x.kept) || {}, newRows = 0;
  (groups || []).forEach(function (g) { if (String(g.key) === 'new') newRows = g.rows.length; });
  if (x.filtered && !newRows) return m;
  if (m.older === true && !(lqlHas(pick, 'older') && pick.older === true)) m.older = false;
  return m;
}

/** The stage buttons: no button for the older group; New's number is the whole New stage (its rows and the older ones). */
function lqlOlderStrip(base, groups, total, stage, filtered, say) {
  var old = null, hasNew = false, list = [];
  (groups || []).forEach(function (g) { if (String(g.key) === 'older') old = g; if (String(g.key) === 'new') hasNew = true; });
  if (!old) return base(groups, total, stage, filtered, say);
  groups.forEach(function (g) {
    var id = String(g.key);
    if (id === 'older') { if (!hasNew) list.push({ key: 'new', title: old.newTitle, rows: old.rows.slice(), known: old.newKnown }); return; }
    list.push(id === 'new' ? { key: g.key, title: g.title, rows: g.rows.concat(old.rows), known: g.known } : g);
  });
  return base(list, total, stage, filtered, say);
}

/** The New stage button: goes to New; when every New lead on view is in the older group, to that group. */
function lqlOlderGo(base, id) {
  var L = LQL.last;
  id = String(id);
  if (id === 'new' && L && !L.count['new'] && L.count.older) return base('older');
  return base(id);
}

/** Put the five in place of lqlGroups, lqlDefaultOpen, lqlOpenMap, lqlStripHtml and lqlGo (the page's own globals: every
    caller reads them by name when it runs). Runs once, right after the page functions. */
function lqlOlderInstall() {
  var b = { groups: lqlGroups, def: lqlDefaultOpen, open: lqlOpenMap, strip: lqlStripHtml, go: lqlGo };
  lqlGroups = function (rows, order, labelOf, say) { return lqlOlderGroups(b.groups, rows, order, labelOf, say); };
  lqlDefaultOpen = function (tab, groups, newOnly) { return lqlOlderDefaultOpen(b.def, tab, groups, newOnly); };
  lqlOpenMap = function (tab, groups, o) { return lqlOlderOpenMap(b.open, tab, groups, o); };
  lqlStripHtml = function (groups, total, stage, filtered, say) { return lqlOlderStrip(b.strip, groups, total, stage, filtered, say); };
  lqlGo = function (id) { return lqlOlderGo(b.go, id); };
}

const NL = '\n';
/** In the first page script, in place of the old renderRows block (it starts with the same globals line Export reads). */
const LQL_ROW_FUNCTIONS = [
  // pure
  lqlEsc, lqlHas, lqlFill, lqLaneClass, lqlShortDay, lqlDaysBetween, lqlToday, lqlLaneCell, lqlTabCell, lqlActionSort, lqlColIds, lqlOwnerLine, lqlNoteHtml,
  lqlTabOf, lqlTabKey, lqlGroups, lqlDefaultOpen, lqlOpenMap, lqlSetOpen, lqlNormKept, lqlHasFilter, lqlFilterSig, lqlGroupLabel, lqlStageTone, lqlGroupHead,
  lqlStripHtml, lqlEmptyWords, lqlFromLine, lqlClosedLine, lqlSumLine,
  // on the page
  lqlGet, lqlPut, lqlState, lqlKept, lqlKeptSave, lqlGroupState, lqlSetGroups, lqlToggle, lqlAllGroups, lqlGrpButton, lqlGrpExport, lqlExportGroup, lqlGo,
  lqlPickCols, lqlRowHtml, lqlDrawStrip, lqlDrawGroups, lqlOpenTab, lqlDrawLines, lqlToggleAll, lqlDueToggle, lqlRenderRows,
];

/** The "Older, never invited" functions (LEADS_OLDER_GROUP on only), then their install. */
const LQL_OLDER_FUNCTIONS = [lqlOlderSplit, lqlOlderGroups, lqlOlderDefaultOpen, lqlOlderOpenMap, lqlOlderStrip, lqlOlderGo, lqlOlderInstall];

// ══ NODE SIDE: the page's settings, markup and CSS ════════════════════════════════════════════════════════════════

const UNSAFE = /[<\\`]|\$\{/;
const WORDS_JSON = JSON.stringify(LQL_WORDS);
// The words go into a page script: plain text only — checked here, once.
if (UNSAFE.test(WORDS_JSON)) throw new Error('leadsPlanListUi: the page words must be plain text');
if (/["<>\\`]|\$\{/.test(Object.keys(LQL_PAGE_WORDS).map((k) => LQL_PAGE_WORDS[k]).join(''))) throw new Error('leadsPlanListUi: the page-build words must be plain words');
// With LEADS_OLDER_GROUP on: the same words, the older group's two added to say (off = WORDS_JSON, exactly).
const OLDER_WORDS_JSON = JSON.stringify(Object.assign({}, LQL_WORDS, { say: Object.assign({}, LQL_SAY, LQL_OLDER_SAY) }));
if (UNSAFE.test(OLDER_WORDS_JSON) || /["<>\\`]|\$\{/.test(LQL_OLDER_SAY.olderTitle + LQL_OLDER_SAY.olderNote)) throw new Error('leadsPlanListUi: the older group words must be plain words');
// With closing on (LEAD_CLOSE): the same words with every closing reason ("Resolved without a consultation" among them),
// for the Closed column. Closing off = WORDS_JSON / OLDER_WORDS_JSON, exactly.
const CLOSE_WORDS_JSON = JSON.stringify(Object.assign({}, LQL_WORDS, { reasons: rules.reasonWords(true) }));
const CLOSE_OLDER_WORDS_JSON = JSON.stringify(Object.assign({}, LQL_WORDS, { reasons: rules.reasonWords(true), say: Object.assign({}, LQL_SAY, LQL_OLDER_SAY) }));
if (UNSAFE.test(CLOSE_WORDS_JSON) || UNSAFE.test(CLOSE_OLDER_WORDS_JSON)) throw new Error('leadsPlanListUi: the closing words must be plain text');
// …and the words that sit inside a quoted sentence of the page script: no straight quote mark, one line.
if (/['"\n\r]/.test(LQL_PAGE_WORDS.exportNarrow)) throw new Error('leadsPlanListUi: the Export words must carry no straight quote mark');

/** A stage's colour name (the look only): the same hues as the Current status pills. */
const STAGE_TONES = { new: 'blue', invite: 'blue', reminder1: 'amber', reminder2: 'amber', reminder3: 'amber', expired: 'red' };

/** The stage words the group headings need, taken from the list's own options (never copied): the hover hints the stage
    tabs carry on the old page — with the 3rd reminder live (r3 = its start day in words) the two changed hints — and each
    stage's colour. */
function stageCfg(r3) {
  const q = r3 ? leadsR3Opts(leadsTableOpts(), { r3: { from: String(r3) } }).quick : leadsTableOpts().quick;
  const hints = {}, tones = {};
  for (const k of q.values) {
    if (q.hints[k]) hints[k] = q.hints[k];
    tones[k] = STAGE_TONES[k] || 'grey';
  }
  return { hints, tones };
}

/** The page's settings as page-script JSON. cfg: { owners, close, glance, r3, older }. older (LEADS_OLDER_GROUP on): the
    older group's words, its heading note (as its stage hint) and its grey colour are added — without it, not a byte. The owners' names are already cleaned
    (leadSheetOwners); a name that still is not plain text (it never is) drops the owner lines rather than the page.
    homes = every home id this page knows (the stale-page line reads it). */
function cfgJson(cfg) {
  const c = cfg || {};
  let owners = JSON.stringify((c.owners && typeof c.owners === 'object') ? c.owners : {});
  if (UNSAFE.test(owners)) owners = '{}';
  const sc = stageCfg(c.r3);
  if (c.older) { sc.hints.older = LQL_OLDER_SAY.olderNote; sc.tones.older = 'grey'; }
  const rest = '"stage":' + JSON.stringify(sc) + ',"how":' + JSON.stringify(rules.HOME_HOW)
    + ',"homes":' + JSON.stringify(rules.HOME_ORDER.concat(c.close ? ['closed'] : [], ['not-wanted']));
  if (UNSAFE.test(rest)) throw new Error('leadsPlanListUi: the stage words and the category words must be plain text');
  return '{"owners":' + owners + ',"close":' + !!c.close + ',"glance":' + !!c.glance + ',"words":' + (c.close ? (c.older ? CLOSE_OLDER_WORDS_JSON : CLOSE_WORDS_JSON) : (c.older ? OLDER_WORDS_JSON : WORDS_JSON)) + ',' + rest + '}';
}

/** The first script's piece (replaces the old renderRows block): the same globals line, the functions, the state, renderRows. */
function leadsPlanRowsJs(cfg) {
  return "var SHOWN=[], SHOWN_TAB='';   /* what the table is showing right now — what Export sends */" + NL
    + '/* ── The Leads list by category (leadsPlanListUi.js) ── */' + NL
    + LQL_ROW_FUNCTIONS.map(function (f) { return f.toString(); }).join(NL) + NL
    + (cfg && cfg.older ? '/* ── Older, never invited (LEADS_OLDER_GROUP) ── */' + NL + LQL_OLDER_FUNCTIONS.map(function (f) { return f.toString(); }).join(NL) + NL + 'lqlOlderInstall();' + NL : '')
    + 'var LQL = lqlState(' + cfgJson(cfg) + ');' + NL
    + 'function renderRows(rows,why,st,h){ return lqlRenderRows(rows,why,st,h); }';
}

/** The last script (after the list and the strip): the start. */
function leadsPlanListScript() {
  return lqlStart.toString() + NL + 'lqlStart();';
}

/** Above the toolbar: the list engine's own tab box, then — directly under the panel, as in the approved look — the stage
    buttons, then the lines. All of it is filled by the page functions; the box #q-cat by the engine itself. */
const CAT_HTML = '<div class="lt-tabs" id="q-cat" role="tablist" aria-label="' + LQL_PAGE_WORDS.caption + '"></div>\n'
  + '    <div class="lql-strip" id="q-stage" role="group" aria-label="' + LQL_PAGE_WORDS.stages + '" hidden></div>\n'
  + '    <div id="q-cat-stale" class="lql-note" role="note" hidden></div>\n'
  + '    <div id="q-cat-owner" class="lql-owner" hidden></div>\n'
  + '    <div id="q-cat-from" class="lql-owner" hidden></div>\n'
  + '    <div id="q-cat-note" class="lql-note" role="note" hidden></div>\n'
  + '    <div id="q-cat-closed" class="lql-owner" hidden></div>\n'
  + '    <p id="q-cat-sum" class="lql-sum"></p>\n    ';

/** After the Export button: "Due today" (a toggle; its number is filled in on every draw), then "All columns". */
const TOOLS_HTML = '<button class="btn" id="btn-due" type="button" aria-pressed="false" title="' + LQL_PAGE_WORDS.dueTip + '">' + LQL_PAGE_WORDS.dueBtn + ' <b id="due-n"></b></button>'
  + '<button class="btn" id="btn-allcols" type="button" aria-pressed="false" title="Show every column: Service, Referred By, Tier, Booking, Invite, Webinar">All columns</button>';

/** The Export button's hover words up to " as an Excel file: …", and how its "too many for one file" message says to narrow
    the list (the page builder, adminLeads.js, puts them in with the switch on; off / panel keeps its own words). */
const EXPORT_TIP = LQL_PAGE_WORDS.exportTip;
const EXPORT_NARROW = LQL_PAGE_WORDS.exportNarrow;

/** The page sentence's extra words, and the word for the stages in it ("in groups by how far …"; the old page: "in tabs"). */
const PAGE_SENTENCE = LQL_PAGE_WORDS.sentence;
const PAGE_STAGE_WORD = LQL_PAGE_WORDS.stageWord;

// ── The cards (Q-look = A): CSS only, generated from one table ─────────────────────────────────────────────────────

/** The look of each of the five cards: tone = one of the app's --st-* hues; fg = that hue's -fg hex (a data URI cannot
    read a CSS variable — a test pins each hex to STATUS_COLOUR_VARS); icon = an SVG shape with FG where the colour goes. */
const CARD_LOOK = {
  // a lightning bolt
  'urgent-ready': { tone: 'red', fg: '#991b1b', icon: "<path fill='FG' d='M11.6 1.5 4 11.2h4.6l-1.2 7.3L15.9 8.3h-4.9z'/>" },
  // a question mark
  'urgent-unclear': { tone: 'amber', fg: '#92400e', icon: "<path fill='none' stroke='FG' stroke-width='2.2' stroke-linecap='round' d='M6.9 7.2a3.2 3.2 0 1 1 5 2.6c-1.1.8-1.9 1.4-1.9 2.9'/><circle cx='10' cy='16.2' r='1.4' fill='FG'/>" },
  // a tick
  'standard-ready': { tone: 'green', fg: '#166534', icon: "<path fill='none' stroke='FG' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round' d='M4.2 10.6l3.7 3.7 7.9-8.4'/>" },
  // a clock
  future: { tone: 'blue', fg: '#1e40af', icon: "<circle cx='10' cy='10' r='7.2' fill='none' stroke='FG' stroke-width='2'/><path fill='none' stroke='FG' stroke-width='2' stroke-linecap='round' stroke-linejoin='round' d='M10 5.9v4.3l2.9 1.8'/>" },
  // a circle with a bar through it
  'no-fit': { tone: 'grey', fg: '#334155', icon: "<circle cx='10' cy='10' r='7.2' fill='none' stroke='FG' stroke-width='2'/><path stroke='FG' stroke-width='2' stroke-linecap='round' d='M5 5l10 10'/>" },
};

/** The five cards, in the chart's order: the first five category tabs (leadPlanRules.HOME_ORDER), each with the chart's own
    subtitle (HOME_HINTS) — never typed again here. */
const CARDS = rules.HOME_ORDER.slice(0, 5).map((id) => {
  if (!CARD_LOOK[id] || !rules.HOME_HINTS[id]) throw new Error('leadsPlanListUi: no card look or chart line for ' + id);
  return { id, tone: CARD_LOOK[id].tone, fg: CARD_LOOK[id].fg, icon: CARD_LOOK[id].icon, line: rules.HOME_HINTS[id] };
});

/** An icon as a data-URI SVG (no network, no icon font). */
function iconUrl(c) {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'>" + c.icon.replace(/FG/g, c.fg) + '</svg>';
  return 'url("data:image/svg+xml,' + svg.replace(/</g, '%3C').replace(/>/g, '%3E').replace(/#/g, '%23') + '")';
}

/** The CSS that draws the engine's own tab row (#q-cat, its markup untouched) as the approved navy panel of cards.
    The chosen tab has a 3px gold edge (the 1px border + a 2px inset shadow); five cards in one row down to 761px, two to
    a row at 760px and under. (Three cards then two on a narrow window is NOT built — build spec §13 A4.) */
function leadsCardsCss(cards, caption) {
  cards = cards || CARDS;
  caption = caption == null ? LQL_PAGE_WORDS.caption : String(caption);
  if (/["<>]/.test(caption)) throw new Error('leadsPlanListUi: the caption must be plain words');
  const CARD = '#q-cat .lt-tab:is(' + cards.map((c) => '[data-quick="' + c.id + '"]').join(', ') + ')';
  const per = cards.map((c) => {
    if (/["<>]/.test(c.line)) throw new Error('leadsPlanListUi: a chart line must be plain words');
    return '  #q-cat .lt-tab[data-quick="' + c.id + '"] { --lqc-tint:var(--st-' + c.tone + '-bg); --lqc-ic:' + iconUrl(c) + '; --lqc-say:"' + c.line + '"; }';
  }).join('\n');
  const css = `
  /* ── Leads by category (Q-look = A): the engine's own tab row, #q-cat, drawn as a navy panel of cards. CSS only:
        the markup is the shared engine's (listFilters.js renderQuick), not touched. Every tab that is not one of the
        five cards is a small button on the panel's top line (Not classified yet, Getting information, All, Closed). ── */
  #q-cat { --lqc-gold:#C9A84C; --lqc-soft:#cbd5e1; --lqc-quiet:#a8b8cf; --lqc-line:#5f7fb5;
    display:flex; flex-wrap:wrap; align-items:stretch; column-gap:10px; row-gap:0; background:var(--navy-dark); border:0; border-radius:14px; padding:12px 16px 16px; margin:0 0 12px; }
  /* the caption: the tab row's own name (its aria-label says the same words, so this copy is silent to a screen reader) */
  #q-cat::before { content:"${caption}"; content:"${caption}" / ""; order:-3; flex:1 1 auto; align-self:center; margin:0 0 6px; color:var(--lqc-gold);
    font-size:11.5px; font-weight:800; letter-spacing:.12em; text-transform:uppercase; line-height:1.3; }
  /* a line break between the top line (caption + small buttons) and the cards */
  #q-cat::after { content:""; order:-1; flex:0 0 100%; height:0; }

  /* a small button (the default: a tab the page does not know as a card can never become a sixth big card) */
  #q-cat .lt-tab { order:-2; display:inline-flex; align-items:center; flex:0 0 auto; min-height:34px; margin:0 0 6px; padding:5px 13px; border:1px solid var(--lqc-line); border-radius:999px;
    background:transparent; color:#fff; font-size:12.5px; font-weight:600; line-height:1.2; white-space:nowrap; }
  #q-cat .lt-tab .lt-tab-n { display:inline; min-width:0; margin:0; padding:0; border-radius:0; background:none; color:inherit; font-size:inherit; font-weight:800; }
  #q-cat .lt-tab .lt-tab-n::before { content:"·"; content:"·" / ""; margin:0 6px; color:var(--lqc-quiet); }
  #q-cat .lt-tab:hover { background:var(--navy); color:#fff; border-radius:999px; }
  /* a 3px gold edge: the chosen tab differs from the others by THICKNESS (their 1px outline), not by hue alone */
  #q-cat .lt-tab.active { background:var(--navy); border-color:var(--lqc-gold); box-shadow:inset 0 0 0 2px var(--lqc-gold); }
  #q-cat .lt-tab.zero { color:var(--lqc-soft); font-weight:600; }
  #q-cat .lt-tab.zero .lt-tab-n { color:var(--lqc-quiet); }
  /* keyboard focus on navy: a white ring, 2px clear of the button (the app's blue ring is 2.4:1 on a card) */
  #q-cat .lt-tab:focus-visible { outline:2px solid #fff; outline-offset:2px; }

  /* the five cards */
${per}
  ${CARD} { order:0; position:relative; display:flex; flex-direction:column; justify-content:flex-start; align-items:stretch; flex:1 1 0; min-width:0; min-height:132px;
    margin:10px 0 0; padding:62px 14px 14px; border-radius:12px; background:var(--navy); text-align:left; white-space:normal; overflow-wrap:anywhere;
    font-size:14.5px; font-weight:700; line-height:1.25; }
  ${CARD}::before { content:""; position:absolute; left:14px; top:14px; width:36px; height:36px; border-radius:9px; background:var(--lqc-ic) center / 20px 20px no-repeat, var(--lqc-tint); }
  ${CARD}::after { content:var(--lqc-say); display:block; margin-top:5px; font-size:12px; font-weight:500; line-height:1.35; color:var(--lqc-soft); }
  ${CARD} .lt-tab-n { position:absolute; right:14px; top:12px; font-size:32px; line-height:40px; font-weight:800; letter-spacing:-.02em; color:#fff; font-variant-numeric:tabular-nums; }
  ${CARD} .lt-tab-n::before { content:none; }
  ${CARD}:hover { background:var(--navy-light); border-radius:12px; }
  ${CARD}.active { background:var(--navy-light); }
  /* an empty card: quieter, never fainter than 4.5:1 */
  ${CARD}.zero { color:var(--lqc-soft); font-weight:600; }
  ${CARD}.zero .lt-tab-n, ${CARD}.zero::after { color:var(--lqc-quiet); }
  ${CARD}.zero::before { opacity:.6; }
  @media (prefers-reduced-motion: no-preference) { #q-cat .lt-tab { transition:background-color .12s, border-color .12s; } }
  /* Windows high-contrast colours: the gold edge and the fills are replaced by system colours, so the chosen tab takes the system's own mark */
  @media (forced-colors: active) { #q-cat .lt-tab.active { border-color:Highlight; border-width:3px; } }
  /* a phone: the caption on its own line, the small buttons wrap under it (finger-sized), two cards to a row */
  @media (max-width:760px) {
    #q-cat { padding:12px; column-gap:8px; }
    #q-cat::before { flex-basis:100%; margin-bottom:8px; }
    #q-cat .lt-tab { min-height:44px; margin-bottom:8px; padding:5px 15px; font-size:13px; }
    ${CARD} { flex:1 1 calc(50% - 4px); min-height:124px; margin:8px 0 0; padding:58px 12px 12px; }
    ${CARD}::before { left:12px; top:12px; }
    ${CARD} .lt-tab-n { right:12px; top:10px; font-size:28px; }
  }
`;
  if (/[`\\]|\$\{/.test(css)) throw new Error('leadsPlanListUi: the cards CSS must carry no backtick, backslash or dollar-brace');
  return css;
}

/** The stage groups' look: Client Master's group rules under lql- names (that page's files are pinned and not loaded here). */
const GROUPS_CSS = `
  /* Stage groups that open and close (Client Master's pattern). A heading is never tr.row: no hand cursor rule, no row hover, no lead link. */
  #q-stage[hidden] { display:none; }
  .lql-strip { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:0 0 10px; }
  .lql-st { display:inline-flex; align-items:center; gap:6px; border:1px solid #e2e8f0; background:#fff; color:var(--navy); border-radius:999px; padding:5px 11px; font:inherit; font-size:12.5px; font-weight:600; cursor:pointer; min-height:30px; }
  .lql-st b { font-variant-numeric:tabular-nums; }
  .lql-st[class*=tone-]::before { content:''; display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--grp); }
  .lql-st:hover:not(:disabled) { border-color:var(--navy); background:var(--head-bg); }
  .lql-st.zero, .lql-st:disabled { color:#64748b; font-weight:500; cursor:default; background:#f8fafc; }
  .lql-st.zero::before { background:#cbd5e1; }
  .lql-st-all { border-color:var(--navy); }
  .lql-grp.tone-blue, .lql-in.tone-blue, .lql-st.tone-blue { --grp:var(--st-blue-solid); } .lql-grp.tone-amber, .lql-in.tone-amber, .lql-st.tone-amber { --grp:var(--st-amber-solid); }
  .lql-grp.tone-red, .lql-in.tone-red, .lql-st.tone-red { --grp:var(--st-red-solid); } .lql-grp.tone-green, .lql-in.tone-green, .lql-st.tone-green { --grp:var(--st-green-solid); }
  .lql-grp.tone-grey, .lql-in.tone-grey, .lql-st.tone-grey { --grp:var(--st-grey-solid); }
  tr.lql-grp td { background:#f8fafc; padding:7px 14px; font-size:12px; color:#334155; border-top:1px solid #e2e8f0; border-bottom:1px solid #e2e8f0; box-shadow:inset 4px 0 0 var(--grp, var(--navy)); cursor:pointer; }
  tr.lql-grp.open td { background:#e2e8f0; border-top:2px solid var(--navy); border-bottom:1px solid var(--navy); color:var(--navy); }
  tr.lql-grp:hover td { background:#f1f5f9; }
  tr.lql-grp.open:hover td { background:#e2e8f0; }
  tr.lql-grp.zero td { cursor:default; color:#64748b; background:#fbfcfd; padding-top:3px; padding-bottom:3px; box-shadow:inset 4px 0 0 #cbd5e1; }
  tr.lql-grp.zero:hover td { background:#fbfcfd; }
  tr.lql-in td:first-child { box-shadow:inset 4px 0 0 var(--grp, var(--navy)); }
  tr.row.lql-in:hover td:first-child { box-shadow:inset 4px 0 0 var(--grp, var(--navy)), inset 7px 0 0 var(--st-blue-solid); }
  tr.lql-in.lql-last td { border-bottom:2px solid var(--navy); }
  /* the heading's words stay in view when the table is scrolled sideways (sticky on the td itself does nothing: it is as wide as the table) */
  .lql-grp-t { position:sticky; left:14px; display:inline-flex; align-items:center; gap:10px; white-space:nowrap; }
  .lql-grp-b { display:inline-flex; align-items:center; gap:8px; border:0; background:none; color:inherit; font:inherit; padding:3px 8px 3px 2px; margin:-3px 0; border-radius:6px; cursor:pointer; white-space:nowrap; }
  .lql-grp-b:disabled { cursor:default; }
  .lql-grp-b b { color:var(--navy); }
  tr.lql-grp.zero .lql-grp-b b { color:#64748b; font-weight:600; }
  tr.lql-grp:not(.zero):hover .lql-grp-b b, .lql-grp-b:not(:disabled):hover b { text-decoration:underline; }
  .lql-chev { display:inline-block; width:0; height:0; border-top:5px solid transparent; border-bottom:5px solid transparent; border-left:7px solid #64748b; transition:transform .15s; }
  tr.lql-grp.open .lql-chev { transform:rotate(90deg); border-left-color:var(--navy); }
  tr.lql-grp.zero .lql-chev { border-left-color:#cbd5e1; }
  @media (prefers-reduced-motion: reduce) { .lql-chev { transition:none; } }
  .lql-grp-h { color:#475569; font-weight:500; }
  tr.lql-grp.zero .lql-grp-h { display:none; }
  .lql-grp-x { border:0; background:none; color:var(--st-blue-fg); font:inherit; font-size:11.5px; font-weight:700; text-decoration:underline; cursor:pointer; padding:3px 6px; border-radius:6px; }
  .lql-grp-x:hover { background:#fff; }
  tr.lql-none td { cursor:default; }
  /* the words of an empty list in a colour that can be read: the page's own .empty grey, #94a3b8, is 2.56 to 1 on white
     (the need is 4.5 to 1); #475569 is 7.58 to 1. Only here: the page's .empty rule is not touched */
  tr.lql-none td.empty { color:#475569; }
  /* the words of an empty list are never wider than the window: the table can be wider than the window (the slim table
     under about 930px, "All columns" under about 1450px), and words centred in the whole table were cut off there */
  .lql-none-t { position:sticky; left:14px; display:block; width:min(100%, calc(100vw - 110px)); }
  .lql-none-b { margin-left:8px; }
  @media (max-width:760px) {
    /* a phone: the stage buttons stay on ONE line that scrolls sideways (wrapped they take four lines before the first lead) */
    .lql-strip { flex-wrap:nowrap; overflow-x:auto; -webkit-overflow-scrolling:touch; padding-bottom:2px; max-width:calc(100vw - 28px); }
    .lql-st { min-height:44px; padding:8px 13px; font-size:14px; flex:none; white-space:nowrap; }
    /* keyboard focus: the ring is drawn INSIDE the button here. The row scrolls sideways, and a box that scrolls cuts
       off what is drawn outside it: the app's ring, 2px clear of the button, lost its top and its left side */
    .lql-st:focus-visible { outline-offset:-2px; }
    tr.lql-grp td { padding-top:0; padding-bottom:0; }
    .lql-grp-t { flex-wrap:wrap; gap:0 10px; white-space:normal; max-width:calc(100vw - 62px); }
    .lql-grp-b { min-height:44px; margin:0; padding:6px 8px 6px 2px; }
    /* the hint goes under the name, and only on an OPEN group: a closed heading stays one finger-high line */
    .lql-grp-h { flex-basis:100%; order:3; white-space:normal; font-size:11.5px; padding:0 0 8px 17px; }
    tr.lql-grp.shut .lql-grp-h { display:none; }
    .lql-grp-x { min-height:44px; padding:6px 10px; }
    tr.lql-grp.zero .lql-grp-b { min-height:32px; }
    /* the words of an empty list start at the left edge: centred in the wide table they are off the screen on a phone */
    tr.lql-none td.empty { text-align:left; padding:22px 14px; }
    .lql-none-t { width:auto; max-width:calc(100vw - 62px); }
    .lql-none-b { display:flex; margin:10px 0 0; min-height:44px; }
  }
  @media print { .lql-strip, .lql-grp-x, .lql-chev { display:none !important; } .lql-grp-t { position:static; } }
`;

/** A phone, this page only: the search box on its own line at full width, the buttons under it. (The page's own rule
    keeps the toolbar on one line; with more buttons beside Export it squeezes the search box to nothing.) */
const TOOLS_PHONE_CSS = '@media (max-width:760px) { .q-toolbar .q-tools { flex-wrap:wrap; } .q-toolbar .q-tools .q-search { flex:1 1 100%; } }';

const LEADS_PLAN_LIST_CSS = `
  /* The Leads list by category (2026-12-10) */
  #q-phase { display:none; }   /* the old stage tab row's box stays in the page, empty: the stages are groups in the table now */
  .lql-owner[hidden], .lql-note[hidden] { display:none; }
${leadsCardsCss()}${GROUPS_CSS}
  /* the lines under the stage buttons sit on the page's own background, #f1f5f9: #475569 is 6.92 to 1 there (#64748b was 4.34 to 1; the need is 4.5 to 1) */
  .lql-owner { font-size:12.5px; color:#475569; margin:0 0 8px; }
  .lql-note { background:var(--st-amber-bg); color:var(--st-amber-fg); border-radius:8px; padding:8px 12px; margin:0 0 10px; font-size:13px; }
  .lql-sum { font-size:12px; color:#475569; margin:0 0 10px; }
  .lql-nc { color:#64748b; font-size:12px; }
  .lql-sub { font-size:11.5px; color:#64748b; margin-top:3px; }
  .lql-rev { color:var(--st-red-fg); font-weight:600; }
  .lql-od { color:var(--st-red-fg); font-weight:700; }
  td.lql-due { white-space:nowrap; }   /* the words of the Due cell (a day, the overdue line, the review words) each stay on one line */
  td.lql-due .lql-od { font-size:11.5px; margin-top:2px; }
  .lql-tag { display:inline-block; font-size:10.5px; font-weight:700; padding:1px 7px; border-radius:10px; background:var(--st-grey-bg); color:var(--st-grey-fg); margin:2px 2px 0 0; }
  .lql-tag.lql-amber { background:var(--st-amber-bg); color:var(--st-amber-fg); }
  .lql-tag.lql-client { background:var(--st-blue-bg); color:var(--st-blue-fg); }
  #btn-allcols[aria-pressed="true"], #btn-due[aria-pressed="true"] { background:var(--head-bg); border-color:var(--navy); }
  #btn-due b { font-variant-numeric:tabular-nums; }
  .tbl-wrap table.lql-slim { min-width:900px; }
  .tbl-wrap table.lql-wide { min-width:1420px; }
  @media (max-width:760px) { .lql-sum-more { display:none; } }
  ${TOOLS_PHONE_CSS}
`;
if (/[`\\]|\$\{/.test(LEADS_PLAN_LIST_CSS)) throw new Error('leadsPlanListUi: the page CSS must carry no backtick, backslash or dollar-brace');

/** The "Older, never invited" heading (LEADS_OLDER_GROUP on only; adminLeads.js adds it after LEADS_PLAN_LIST_CSS): its
    muted note stays on screen on a phone while the group is closed (every other closed heading hides its hint there) —
    the note says nothing is changed on these leads. */
const OLDER_CSS = `
  /* Older, never invited (LEADS_OLDER_GROUP): the note under the name on a phone, also while the group is closed */
  @media (max-width:760px) { tr.lql-grp.shut[data-gk="older"] .lql-grp-h { display:block; } }
`;
if (/[`\\]|\$\{/.test(OLDER_CSS)) throw new Error('leadsPlanListUi: the older group CSS must carry no backtick, backslash or dollar-brace');

/**
 * The "at a glance" boxes, quieter (Faran's answer A2 = B, 2026-12-10: "Keep them above, but quieter: label and number
 * on one line, with a smaller number"). ONLY on the Leads list by category while the strip is on: adminLeads.js puts this
 * constant on the page right after the strip's own CSS (leadsGlanceUi.LEADS_GLANCE_CSS), which is not edited — off or
 * panel = that strip exactly as it is live. To take the quieter look out: remove this constant's one use in adminLeads.js.
 *
 * Same boxes, words, numbers, clicks, pressed look, left-edge colour and width. What changes, by CSS only:
 *   - each box is a wrapping row instead of three stacked rows: the label (left) and the number (right) share the first
 *     line on one baseline; the lines of small words take the full width under them;
 *   - the number is 17px (24px on a desk and 20px on a phone before), never splits ("1.5 days") and keeps its tabular
 *     figures; a long label wraps beside it, between words only;
 *   - beside its number a label keeps a least width of 8em (88px; its longest word when that is wider), so the four
 *     short labels take two lines at most and the long one ("Typical wait for first invite") three — never a word a
 *     line. Where that does not fit (a wait in hours in a narrow box; "None" on a 360px phone) the number goes under
 *     the label, on the left, exactly where it is on the live strip. So no box is taller than on the live strip
 *     (scripts/leads-look-check.js measures it with five sets of numbers at nine widths);
 *   - on a phone 340px wide and under, the four half-width boxes ALWAYS have the number under the label: there the
 *     room is 117px, which only a one-digit number would share with a label — an even row instead of a mixed one. The
 *     full-width box (E) keeps label and number on one line;
 *   - less padding above and under (7px; 10px before, 9px on a phone), and each box is one row of the strip's grid (the
 *     old look's three shared rows — label / number / lines — would put every number on a row of its own again).
 * Every rule starts with #lg-strip (the strip's own id), so it wins over the strip's class rules — in their media
 * rules and in their subgrid rule too — without !important, wherever it sits; it is put after them all the same.
 * Not changed here: the small words' size, the left edge, the colours, the pressed look, the keyboard ring, the phone
 * rules for the sources, and the 44px least height of a box.
 */
const GLANCE_QUIET_CSS = `
  /* ── At a glance, quieter (answer A2 = B): label and number on one line, a smaller number. Only on the Leads list by
        category; the strip's own CSS is above and is not changed. ── */
  #lg-strip .lg-grid { row-gap:10px; margin-bottom:0; }
  #lg-strip .lg-box { display:flex; flex-flow:row wrap; align-items:baseline; align-content:flex-start; gap:2px 8px; grid-row:auto; margin-bottom:0; padding-top:7px; padding-bottom:7px; }
  #lg-strip .lg-l { flex:1 1 8em; min-width:min-content; align-self:baseline; overflow-wrap:break-word; }
  #lg-strip .lg-n { flex:none; font-size:17px; line-height:1.2; white-space:nowrap; }
  #lg-strip .lg-b { flex:0 0 100%; }
  @media (max-width:760px) { #lg-strip .lg-grid { row-gap:8px; } }
  @media (max-width:340px) { #lg-strip .lg-box:not([data-lg="E"]) .lg-l { flex-basis:100%; } }
`;
if (/[`\\]|\$\{|!important/.test(GLANCE_QUIET_CSS)) throw new Error('leadsPlanListUi: the quieter at-a-glance CSS must carry no backtick, backslash, dollar-brace or !important');

module.exports = {
  // LEADS_OLDER_GROUP (2026-12-14): its words, page functions and CSS — kept off the lql* names below on purpose (those are
  // every function of the page with the switch off; a test pins that list)
  LQL_OLDER_SAY, LQL_OLDER_FUNCTIONS, OLDER_CSS, OLDER: { lqlOlderSplit, lqlOlderGroups, lqlOlderDefaultOpen, lqlOlderOpenMap, lqlOlderStrip, lqlOlderGo, lqlOlderInstall },
  LQL_PAGE_WORDS, LQL_SAY, LQL_WORDS, LQL_COL_IDS, NOFIT_NOTE, LQL_ROW_FUNCTIONS, STAGE_TONES, CARD_LOOK, CARDS, GROUPS_CSS, TOOLS_PHONE_CSS, LEADS_PLAN_LIST_CSS, GLANCE_QUIET_CSS,
  CAT_HTML, TOOLS_HTML, PAGE_SENTENCE, PAGE_STAGE_WORD, EXPORT_TIP, EXPORT_NARROW,
  stageCfg, cfgJson, iconUrl, leadsCardsCss, leadsPlanRowsJs, leadsPlanListScript,
  lqlEsc, lqlHas, lqlFill, lqlShortDay, lqlDaysBetween, lqlToday, lqlLaneCell, lqlTabCell, lqlActionSort, lqlColIds, lqlOwnerLine, lqlNoteHtml,
  lqlTabOf, lqlTabKey, lqlGroups, lqlDefaultOpen, lqlOpenMap, lqlSetOpen, lqlNormKept, lqlHasFilter, lqlFilterSig, lqlGroupLabel, lqlStageTone, lqlGroupHead,
  lqlStripHtml, lqlEmptyWords, lqlFromLine, lqlClosedLine, lqlSumLine,
  lqlGet, lqlPut, lqlState, lqlKept, lqlKeptSave, lqlGroupState, lqlSetGroups, lqlToggle, lqlAllGroups, lqlGrpButton, lqlGrpExport, lqlExportGroup, lqlGo,
  lqlPickCols, lqlRowHtml, lqlDrawStrip, lqlDrawGroups, lqlOpenTab, lqlDrawLines, lqlToggleAll, lqlDueToggle, lqlRenderRows, lqlStart,
};
