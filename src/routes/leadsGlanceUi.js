'use strict';

/**
 * The Leads page "at a glance" strip (2026-12-08, switch LEADS_GLANCE; Faran's answers 1–10 of the plan).
 *
 * Five boxes above the Leads list, for the WHOLE office, from the `glance` numbers /api/leads sends beside the rows
 * (services/leadsGlanceService — no extra call of any kind):
 *   A  New leads · last 7 days            — click: All tab, Received = the 7 days, test records hidden (newest first)
 *   B  Urgent — no invite yet              — click: New tab, Urgent only, No outcome yet, test records hidden, oldest first
 *   C  No booking after invite             — click: Expired tab, No outcome yet, Expired in the last 7 days, test records
 *                                            hidden, oldest first. "Still loading" (no click) while the notes copy is not ready.
 *   D  Consultations this week             — a link: the Consultations page, Booked tab, this week, test records hidden
 *                                            (the box counts those same rows: still to come, today to Sunday)
 *   E  Typical wait for first invite       — no click (a health figure, not a to-do list)
 * A box click shows exactly the leads the box counts (listFilters.listShow, an add-on to the list — the focus stays put). The box whose list
 * is on view shows pressed (worked out from the list's own state at every draw, so a list kept from earlier shows too);
 * pressing it again takes its filters off (the tab stays).
 *
 * Also here: urgent leads first when staff have not picked a column sort (Faran's answer 3) — a stable split, so each
 * part stays newest first; the page applies it before it keeps the rows Export sends, so the file has the screen order.
 *
 * Plain browser JavaScript injected with Function#toString (the inline-script rule: no template-literal escaping).
 *   leadsGlanceCore()        — pure: the boxes' words and numbers, the click choices, the pressed box, the order. Node-tested.
 *   leadsGlanceUi(C, win, show) — draws the strip into #lg-strip and wires the clicks; window.LeadsGlance.
 */

const { listShow } = require('./listFilters');   // one ready-made list on the Leads list (a box's click)

/* eslint-disable no-var */
function leadsGlanceCore() {
  var DAY = 24 * 60 * 60 * 1000, HOUR = 60 * 60 * 1000, MIN = 60 * 1000;
  var FLAG_KEYS = ['urgent', 'noOutcome', 'expiredRecent', 'noTest'];
  var OLDEST_FIRST = { key: 'received', dir: 'asc' };
  function n(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function plural(k, one, many) { return k + ' ' + (k === 1 ? one : many); }
  /** How long a lead has waited: hours under a day ("5 hours", "under 1 hour"), whole days after ("3 days"). */
  function age(ms) {
    if (n(ms) == null) return '';
    if (ms < HOUR) return 'under 1 hour';
    if (ms < DAY) return plural(Math.floor(ms / HOUR), 'hour', 'hours');
    return plural(Math.floor(ms / DAY), 'day', 'days');
  }
  /** A typical wait: minutes under an hour ("45 min"), hours with one decimal under a day ("1.5 hours", "2 hours",
      "1 hour"), days with one decimal after ("1.5 days", "30 days"). Rounded first, so 59.7 min is "1 hour", 23.97 h "1 day". */
  function wait(ms) {
    if (n(ms) == null || ms < 0) return '';
    var m = Math.round(ms / MIN);
    if (m < 60) return Math.max(1, m) + ' min';
    var h = Math.round(ms / HOUR * 10) / 10;
    if (h < 24) return h === 1 ? '1 hour' : h + ' hours';
    var d = Math.round(ms / DAY * 10) / 10;
    return d === 1 ? '1 day' : d + ' days';
  }
  /** "10:42" — the Toronto time the numbers were worked out; with the day in front ("Mon, Dec 7 10:42") when that is not
      today in Toronto (a page left open overnight: the numbers are from the last load, and say so). */
  function asOf(iso, now) {
    var t = Date.parse(String(iso || ''));
    if (!isFinite(t)) return '';
    try {
      var tz = 'America/Toronto', hm = new Date(t).toLocaleTimeString('en-CA', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      if (n(now) == null || new Date(t).toLocaleDateString('en-CA', { timeZone: tz }) === new Date(now).toLocaleDateString('en-CA', { timeZone: tz })) return hm;
      return new Date(t).toLocaleDateString('en-CA', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + hm;
    } catch (e) { return ''; }
  }
  /** What each box's click shows (listShow's choices) — exactly the leads the box counts. */
  function clicks(g) {
    var w = (g && g.window) || {};
    return {
      A: { tab: '', flags: { noTest: true }, from: w.from || '', to: w.to || '', sort: null },
      B: { tab: 'new', flags: { urgent: true, noOutcome: true, noTest: true }, from: '', to: '', sort: OLDEST_FIRST },
      C: { tab: 'expired', flags: { noOutcome: true, expiredRecent: true, noTest: true }, from: '', to: '', sort: OLDEST_FIRST },
    };
  }
  function tabOf(st) { var l = st && st.sel && st.sel.phase; return (l && l.length) ? String(l[0]) : ''; }
  /** Does the list on view show exactly box c's leads? The tab, the four box filters, the dates; no search, no other filter.
      (The sort is the person's own: changing it does not unpress the box.) */
  function matches(st, c) {
    if (!st || !c) return false;
    if (String(st.q || '').trim()) return false;
    if (tabOf(st) !== c.tab) return false;
    for (var i = 0; i < FLAG_KEYS.length; i++) { var k = FLAG_KEYS[i]; if ((st[k] === true) !== (c.flags[k] === true)) return false; }
    if (String(st.from || '') !== c.from || String(st.to || '') !== c.to) return false;
    var sel = st.sel || {};
    for (var f in sel) { if (f !== 'phase' && sel[f] && sel[f].length) return false; }
    return true;
  }
  /** The box whose list is on view ('A' | 'B' | 'C'), or ''. */
  function pressed(st, g) {
    if (!g) return '';
    var c = clicks(g), ids = ['A', 'B', 'C'];
    for (var i = 0; i < ids.length; i++) { if (canClick(ids[i], g) && matches(st, c[ids[i]])) return ids[i]; }
    return '';
  }
  /** Pressing the pressed box again: its filters off, the tab stays; the order goes back to normal if the box chose it. */
  function release(st, id, g) {
    var c = clicks(g)[id], s = st && st.sort, out = { tab: tabOf(st), flags: {}, from: '', to: '' };
    if (c && c.sort && s && s.key === c.sort.key && s.dir === c.sort.dir) out.sort = null;
    return out;
  }
  function trusted(g) { return !!(g && g.notes && g.notes.ok); }
  function canClick(id, g) { return id === 'A' || id === 'B' || (id === 'C' && trusted(g) && n(g.expiredRecent) != null); }
  /** Urgent leads first when no column sort is chosen (h.defaultSort): a stable split, each part keeps its order. */
  function order(rows, h) {
    if (!rows || !h || h.defaultSort !== true) return rows;
    var u = [], o = [];
    for (var i = 0; i < rows.length; i++) (rows[i] && rows[i].urgent ? u : o).push(rows[i]);
    return u.length ? u.concat(o) : rows;
  }
  var LOADING = 'Still loading — check again in a few minutes';
  /** What a screen reader says for a box: the visible label first (so voice control finds it by its words), the number,
      every line the box shows, then what a click does. */
  function ariaOf(b) {
    var parts = [b.loading ? b.label : b.label + ': ' + b.big].concat(b.lines);
    if (b.sources && b.sources.length) parts.push('Most from: ' + b.sources.join(', '));
    if (b.act) parts.push(b.act);
    return parts.join('. ') + '.';
  }
  /** The boxes to draw: [{ id, tone, label, big, lines: [text], kind: 'button' | 'link' | 'plain', href, aria, loading }]. */
  function boxes(g) {
    if (!g) return [];
    var out = [], k;
    // A — new leads
    var nl = n(g.newLeads) || 0, sw = n(g.stillWaiting) || 0, src = Array.isArray(g.topSources) ? g.topSources : [];
    out.push({ id: 'A', tone: 'blue', kind: 'button', label: 'New leads · last 7 days', big: String(nl),
      lines: [sw + ' still on the Leads list'], sources: src.map(function (x) { return String(x.label) + ' ' + x.count; }),
      act: 'Shows the ' + sw + ' still on the Leads list' });
    // B — urgent, no invite yet
    var u = n(g.urgentNoInvite) || 0, lb = [];
    if (u > 0) {
      if (n(g.oldestUrgentMs) != null) lb.push('Oldest waiting: ' + age(g.oldestUrgentMs));
      if (n(g.olderUrgent)) lb.push('+ ' + plural(g.olderUrgent, 'older one', 'older ones') + ' (over ' + (n(g.urgentAgeLimitDays) || 30) + ' days)');
      if (n(g.noEmailUrgent)) lb.push(g.noEmailUrgent === 1 ? '1 has no email — phone them' : g.noEmailUrgent + ' have no email — phone them');
      if (!trusted(g)) lb.push('Notes still loading — a few may already have an invite');
    } else lb.push('No urgent lead is waiting for an invite');
    out.push({ id: 'B', tone: u > 0 ? 'red' : 'green', kind: 'button', label: 'Urgent — no invite yet', big: u > 0 ? String(u) : 'None', lines: lb,
      act: u > 0 ? 'Shows them, oldest first' : '' });
    // C — no booking after invite (the invite expired: 7 days with no booking)
    if (canClick('C', g)) {
      var er = g.expiredRecent, lc = ['Expired in the last 7 days (7 days after the invite)'];
      if (n(g.expiredAll) != null) lc.push(g.expiredAll + ' with no outcome yet on the Expired tab');
      if (g.notes.capped) lc.push('Older invites may be missing');
      out.push({ id: 'C', tone: er > 0 ? 'red' : 'green', kind: 'button', label: 'No booking after invite', big: String(er), lines: lc,
        act: 'Shows them, oldest first' });
    } else {
      out.push({ id: 'C', tone: 'grey', kind: 'plain', loading: true, label: 'No booking after invite', big: '…', lines: [LOADING] });
    }
    // D — consultations this week
    var cw = n(g.consultsWeek) || 0, ct = n(g.consultsToday) || 0;
    out.push({ id: 'D', tone: 'green', kind: 'link', href: '/admin/consultations?list=booked&when=week', label: 'Consultations this week', big: String(cw),
      lines: ['Still to come, today to Sunday', ct + ' today'], act: 'Opens the Consultations page on Booked, this week' });
    // E — typical wait for a first invite
    if (trusted(g) && n(g.firstInviteN) != null) {
      var fn = g.firstInviteN, le = [];
      if (fn > 0) le.push('From ' + plural(fn, 'lead', 'leads') + ' received 7 to 37 days ago');
      else le.push('No invites to measure yet (leads received 7 to 37 days ago)');
      if (n(g.neverInvited)) le.push(g.neverInvited + ' never invited');
      if (n(g.firstInviteUnknown)) le.push(g.firstInviteUnknown + ' invited, time not known');
      if (g.notes.capped) le.push('Older invites may be missing');
      k = fn > 0 ? wait(g.firstInviteMedianMs) : '—';
      out.push({ id: 'E', tone: 'grey', kind: 'plain', label: 'Typical wait for first invite', big: k, lines: le,
        aria: fn > 0 ? '' : 'Typical wait for first invite: not known yet. ' + le.join('. ') + '.' });
    } else {
      out.push({ id: 'E', tone: 'grey', kind: 'plain', loading: true, label: 'Typical wait for first invite', big: '…', lines: [LOADING] });
    }
    for (var i = 0; i < out.length; i++) { if (!out[i].aria) out[i].aria = ariaOf(out[i]); }
    return out;
  }
  /** The line beside the heading. */
  function meta(g, now) { var t = asOf(g && g.asOf, now); return (t ? 'numbers as of ' + t + ' · ' : '') + 'test records left out'; }
  return { age: age, wait: wait, asOf: asOf, ariaOf: ariaOf, clicks: clicks, matches: matches, pressed: pressed, release: release, canClick: canClick,
    order: order, boxes: boxes, meta: meta, LOADING: LOADING, FLAG_KEYS: FLAG_KEYS };
}

/** The strip on the page: window.LeadsGlance = { setData(glance), render(state), order(rows, h), show(v) }.
    show = listFilters.listShow (one ready-made list on the Leads list, window.LeadsTable). */
function leadsGlanceUi(C, win, show) {
  var doc = win.document, G = null, ERR = false, LAST = null;
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function list() { return win.LeadsTable || null; }
  function boxHtml(b, on) {
    // label · number · the lines (one block, so the numbers of a row line up even when a label wraps — see the CSS);
    // each source is one unbreakable item, with a space between items so they wrap between each other only
    var inner = '<span class="lg-l">' + esc(b.label) + '</span><span class="lg-n">' + esc(b.big) + '</span><span class="lg-b">'
      + b.lines.map(function (t) { return '<span class="lg-s">' + esc(t) + '</span>'; }).join('')
      + (b.sources && b.sources.length ? '<span class="lg-s lg-srcs">Most from: ' + b.sources.map(function (t) { return '<span class="lg-src">' + esc(t) + '</span>'; }).join(' ') + '</span>' : '')
      + '</span>';
    var cls = 'lg-box lg-' + b.tone + (b.loading ? ' lg-wait' : '') + (on ? ' on' : '');
    if (b.kind === 'button') return '<button type="button" class="' + cls + '" data-lg="' + b.id + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + esc(b.aria) + '">' + inner + '</button>';
    if (b.kind === 'link') return '<a class="' + cls + '" data-lg="' + b.id + '" href="' + esc(b.href) + '" aria-label="' + esc(b.aria) + '">' + inner + '</a>';
    return '<div class="' + cls + '" data-lg="' + b.id + '" role="group" aria-label="' + esc(b.aria) + '">' + inner + '</div>';
  }
  function draw() {
    var box = doc.getElementById('lg-strip');
    if (!box) return;
    if (ERR) { box.hidden = false; box.innerHTML = '<p class="lg-err">The numbers at the top could not be worked out just now. The list below is up to date — reload the page to try again.</p>'; return; }
    if (!G) { box.hidden = true; box.innerHTML = ''; return; }
    var focusId = doc.activeElement && box.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-lg') : null;
    var on = C.pressed(LAST, G);
    box.hidden = false;
    box.innerHTML = '<div class="lg-head"><h2 class="lg-h" id="lg-h">Whole office</h2><span class="lg-meta">' + esc(C.meta(G, Date.now())) + '</span></div>'
      + '<div class="lg-grid">' + C.boxes(G).map(function (b) { return boxHtml(b, b.id === on); }).join('') + '</div>';
    Array.prototype.forEach.call(box.querySelectorAll('button[data-lg]'), function (b) {
      b.onclick = function () {
        var lt = list(); if (!lt || !G) return;
        var id = b.getAttribute('data-lg'), st = lt.state();
        if (C.pressed(st, G) === id) api.show(C.release(st, id, G));
        else { var c = C.clicks(G)[id]; if (c && C.canClick(id, G)) api.show(c); }
      };
      if (focusId && b.getAttribute('data-lg') === focusId) b.focus();   // the redraw keeps the focus on the box pressed
    });
  }
  var api = {
    /** The glance from /api/leads: an object = draw it; null = it could not be worked out (say so); missing = no strip. */
    setData: function (g) { ERR = g === null; G = (g && typeof g === 'object' && g.v === 1) ? g : null; draw(); },
    /** Every list draw: the pressed box follows the list's own state. */
    render: function (st) { LAST = st || null; draw(); },
    order: function (rows, h) { return C.order(rows, h); },
    /** The boxes' 7 days ({ from, to }, Toronto days) from the last load, or null — the list's "Expired in the last 7 days"
        filter uses it, so box C's click shows the box's own count also on a page left open past midnight. */
    window: function () { return G && G.window && G.window.from && G.window.to ? { from: String(G.window.from), to: String(G.window.to) } : null; },
    /** One ready-made list on the Leads list (a box's click); the search box is emptied, the focus stays. */
    show: function (v) { var lt = list(); return lt ? show(lt, v, doc.getElementById('q-search')) : null; },
  };
  win.LeadsGlance = api;
  return api;
}

const LEADS_GLANCE_CSS = `
  .lg { margin:0 0 16px; min-width:0; max-width:calc(100vw - 28px); box-sizing:border-box; }   /* never wider than the screen (the page's side padding is 14px) */
  .lg[hidden] { display:none; }
  .lg-head { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; margin:0 0 8px; }
  .lg-h { font-size:13px; font-weight:800; color:var(--navy); margin:0; text-transform:uppercase; letter-spacing:.06em; }
  .lg-meta { font-size:12px; color:#64748b; }
  .lg-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:10px; }
  .lg-box { display:flex; flex-direction:column; align-items:flex-start; gap:2px; min-height:44px; min-width:0; box-sizing:border-box; text-align:left; font:inherit; color:var(--navy); text-decoration:none;
    overflow-wrap:anywhere; background:#fff; border:1px solid #e2e8f0; border-left:4px solid var(--lg-solid, var(--st-grey-solid)); border-radius:10px; padding:10px 12px; }
  button.lg-box, a.lg-box { cursor:pointer; }
  button.lg-box:hover, a.lg-box:hover { border-color:var(--lg-solid, var(--navy)); background:#f8fafc; }
  .lg-box:focus-visible { outline:2px solid var(--st-focus); outline-offset:2px; }
  .lg-box.on { background:var(--lg-bg, var(--st-grey-bg)); border-color:var(--lg-solid, var(--navy)); box-shadow:inset 0 0 0 1px var(--lg-solid, var(--navy)); }
  .lg-blue  { --lg-bg:var(--st-blue-bg);  --lg-fg:var(--st-blue-fg);  --lg-solid:var(--st-blue-solid); }
  .lg-red   { --lg-bg:var(--st-red-bg);   --lg-fg:var(--st-red-fg);   --lg-solid:var(--st-red-solid); }
  .lg-green { --lg-bg:var(--st-green-bg); --lg-fg:var(--st-green-fg); --lg-solid:var(--st-green-solid); }
  .lg-grey  { --lg-bg:var(--st-grey-bg);  --lg-fg:var(--st-grey-fg);  --lg-solid:var(--st-grey-solid); }
  .lg-l { font-size:11px; font-weight:700; color:#475569; text-transform:uppercase; letter-spacing:.04em; }
  .lg-n { font-size:24px; font-weight:800; line-height:1.15; color:var(--lg-fg, var(--navy)); font-variant-numeric:tabular-nums; }
  .lg-wait .lg-n { color:#64748b; }
  .lg-b { display:flex; flex-direction:column; gap:2px; min-width:0; max-width:100%; }
  .lg-s { font-size:12px; color:#475569; line-height:1.35; }
  .lg-src { display:inline-block; white-space:nowrap; max-width:100%; overflow:hidden; text-overflow:ellipsis; vertical-align:bottom; }   /* "Client Referral 5" never splits */
  .lg-src:not(:last-child)::after { content:' ·'; }   /* the dot ends a line, never starts one */
  /* The numbers of a row line up: each box takes three rows of the strip's grid (label, number, lines) and shares them
     with the boxes beside it, so when one label wraps the label row grows for the whole row only. */
  @supports (grid-template-rows: subgrid) {
    .lg-grid { row-gap:0; margin-bottom:-10px; }   /* the boxes' own bottom margin is the space between rows */
    .lg-box { display:grid; grid-row:span 3; grid-template-rows:subgrid; row-gap:2px; align-content:start; justify-items:start; margin-bottom:10px; }
    .lg-l { align-self:start; }
    .lg-b { align-self:start; }
  }
  .lg-err { font-size:12.5px; color:#64748b; margin:0; }
  @media (max-width: 760px) {
    .lg-grid { grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); column-gap:8px; }
    .lg-box { padding:9px 10px; }
    .lg-n { font-size:20px; }
    .lg-src + .lg-src { display:none; }   /* a phone shows the top source only */
    .lg-src:not(:last-child)::after { content:none; }   /* …so no dot after it */
  }
  @media (max-width: 600px) {
    .lg-grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }   /* a phone: two columns, never wider than the screen */
    .lg-box[data-lg="E"] { grid-column:1 / -1; }
  }
`;

/** The strip's place on the page (filled by the script once /api/leads answers). */
function leadsGlanceHtml() {
  return '<section id="lg-strip" class="lg" aria-labelledby="lg-h" hidden></section>';
}

/** With the Leads list by category (LEAD_QUALIFY=on): a click tests what is DRAWN — the state render() was last given —
    never a state read afresh, so a box that is not shown pressed is never treated as pressed. (A box is pressed only on All:
    the core's own test fails while a category is chosen, so under a category whose filters equal a box's a click shows the
    box's list on All instead of taking the filters off.) ONE literal of the strip's source is swapped (only with lq). */
const PRESSED_LIVE = 'C.pressed(st, G) === id';
const PRESSED_DRAWN = 'C.pressed(LAST, G) === id';

/** With the Leads list by category (LEAD_QUALIFY=on) the stages are groups, not tabs: box C's second line names the group.
    ONE literal of the core is replaced (only with lq); the number is the same number. */
const EXPIRED_TAB_LIVE = "' with no outcome yet on the Expired tab'";
const EXPIRED_TAB_LQ = "' with no outcome yet in the Expired group, under All'";

/**
 * A box's click on the Leads list by category (LEAD_QUALIFY=on only): the strip's "show", in place of the plain listShow.
 * The box's `tab` is a STAGE there ('new' / 'expired'), and the list's tab row holds the categories. So: the category
 * always goes to All, and the stage goes on as the Stage chip just before the ONE draw listShow makes — through a small
 * stand-in for the list's api. The stage is set only when the box sends a filter that is on (boxes B and C) — never by a
 * second press (its flags are {}), never by box A (its tab is ''). One stage or none: never two.
 * listFilters.js is not changed. Injected with toString beside `listShow` (a local of the strip's script).
 */
function lqlGlanceShow(api, v, search) {
  v = v || {};
  var LT = api.core, ph = LT.FACETS.phase, stage = v.tab == null ? '' : String(v.tab), on = false, k, w = {};
  for (k in (v.flags || {})) { if (Object.prototype.hasOwnProperty.call(v.flags, k) && v.flags[k] === true) on = true; }
  for (k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) w[k] = v[k]; }
  w.tab = '';
  var standIn = { core: LT, state: function () { return api.state(); }, close: function () { api.close(); },
    apply: function (why) {
      var live = api.state();
      if (on && stage && ph && (ph.order || []).indexOf(stage) >= 0) live.sel.phase = [stage];
      api.apply(why);
    } };
  return listShow(standIn, w, search);
}

/** The browser script: the pure core, then the strip wired to the page (window.LeadsGlance), with the list's listShow.
    opts.lq (LEAD_QUALIFY=on, the Leads list by category): "Review needed only", "Due today" and "Plan not finished" count
    as box filters (a box is pressed only with all three off; a box click takes them off), the click tests the drawn box,
    a click goes through lqlGlanceShow (All + the Stage chip in one draw), and box C's second line names the Expired group
    (all above). Without it the script is exactly what it was. */
/** Box A's "still" words with closing on (B-close): only when the numbers say closed leads were left out. */
const STILL_LIVE = "' still on the Leads list'";
const STILL_CLOSE = "(g.closedOut === true ? ' still open on the Leads list' : ' still on the Leads list')";

function leadsGlanceScript(opts) {
  if (opts && opts.r3) return leadsGlanceR3Script(opts);
  if (!(opts && opts.lq)) return `(function(){ (${leadsGlanceUi.toString()})((${leadsGlanceCore.toString()})(), window, (${listShow.toString()})); })();`;
  const ui = leadsGlanceUi.toString();
  if (ui.split(PRESSED_LIVE).length !== 2) throw new Error('leadsGlanceUi: the pressed-box test must occur exactly once');
  let core = leadsGlanceCore.toString();
  if (opts.close) {
    if (core.split(STILL_LIVE).length !== 3) throw new Error('leadsGlanceCore: the "still on the Leads list" words must occur exactly twice');
    core = core.split(STILL_LIVE).join(STILL_CLOSE);
  }
  if (core.split(EXPIRED_TAB_LIVE).length !== 2) throw new Error('leadsGlanceCore: the box C "Expired tab" words must occur exactly once');
  core = core.split(EXPIRED_TAB_LIVE).join(EXPIRED_TAB_LQ);
  return `(function(){ var listShow=(${listShow.toString()}); var C=(${core})(); C.FLAG_KEYS.push("review"); C.FLAG_KEYS.push("dueToday"); C.FLAG_KEYS.push("unfinished"); (${ui.replace(PRESSED_LIVE, () => PRESSED_DRAWN)})(C, window, (${lqlGlanceShow.toString()})); })();`;
}

// The 3rd booking reminder (PB4-Q7 = B, only while it is live): box C's first line names the 9 days of the rounds that
// started on/after the start day. ONE literal of the core is replaced, with the day put in when the page is built.
const EXPIRED_LINE_LIVE = "'Expired in the last 7 days (7 days after the invite)'";
const expiredLineR3 = (day) => "'Expired in the last 7 days (7 days after the invite, or 9 for invites first sent on or after " + day + ")'";

/** The strip's script with the 3rd reminder's words (opts.r3 = the start day, "Dec 15"); the rest as leadsGlanceScript
    builds it without r3 — the same core text with one literal replaced. */
function leadsGlanceR3Script(opts) {
  const day = String(opts.r3);
  if (/['"<>\\`]|\$\{/.test(day)) throw new Error('leadsGlanceUi: the 3rd reminder start day must be plain words');
  const core = leadsGlanceCore.toString();
  if (core.split(EXPIRED_LINE_LIVE).length !== 2) throw new Error('leadsGlanceCore: the box C line must occur exactly once');
  const rest = Object.assign({}, opts); delete rest.r3;
  const plain = leadsGlanceScript(rest);
  // The core text sits in the plain script exactly once; its one literal is replaced there.
  if (plain.split(EXPIRED_LINE_LIVE).length !== 2) throw new Error('leadsGlanceScript: the box C line must occur exactly once');
  return plain.replace(EXPIRED_LINE_LIVE, () => expiredLineR3(day));
}

module.exports = { leadsGlanceCore, leadsGlanceUi, leadsGlanceHtml, leadsGlanceScript, LEADS_GLANCE_CSS, PRESSED_LIVE, PRESSED_DRAWN, STILL_LIVE, STILL_CLOSE,
  EXPIRED_LINE_LIVE, expiredLineR3, EXPIRED_TAB_LIVE, EXPIRED_TAB_LQ, lqlGlanceShow };
