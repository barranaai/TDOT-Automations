'use strict';

/**
 * The new Leads page's browser code and look (LEADS_NEW_LOOK). No control here changes a lead: a row click opens the
 * side panel and the category label the classify pop-up (both in leadsPortalPanelUi.js, build step 2). Bulk and the board
 * are later steps. The careful-delete bin is today's (named admins only).
 *
 * Every lpx* function is written here as a real function and sent to the page with Function.prototype.toString, so
 * the pure ones are tested in Node as they run in the browser. Rules a test enforces on every lpx* function: no
 * backtick, no dollar-brace, no backslash; no addEventListener('change', innerWidth, max-width or matchMedia.
 * Pickers use el.onchange / el.onclick.
 *
 * Browser storage: sessionStorage tdot_list_leadsp_v1 (tab, filters, group, sort, page, columns; wiped by Sign Out);
 * localStorage tdot_leadsp_views_v1 (saved views); the board adds tdot_leadsp_mode_v1 (Table / Board, step 3). No other key.
 */

const SESSION_KEY = 'tdot_list_leadsp_v1';
const VIEWS_KEY = 'tdot_leadsp_views_v1';
const PAGE_SIZE = 20;
const MAX_VIEWS = 12;
const VIEW_NAME_MAX = 40;
const VIEWS_MAX_CHARS = 20000;
const MAX_EXPORT = 5000;
const CONSULT_LINK = '/admin/consultations?from=leads&list=';   // + booked | consulted (the Consultations page's link reader, LEADS_NEW_LOOK)
// 'booking' (group 1a): on by default, as in the demo (ui.js:9); the other four new ones are off by default
const DEFAULT_COLS = ['lead', 'category', 'stage', 'service', 'source', 'owner', 'next', 'due', 'booking', 'received', 'status'];
const OPTIONAL_COLS = ['referredBy', 'priority', 'country', 'remark', 'email', 'phone', 'ref', 'suggestion', 'marketing', 'capture'];
const STAGE_ORDER = ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'];
const TAB_ORDER = ['all', 'none', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'getting-info', 'my', 'noresp', 'overdue', 'review', 'booked', 'closed'];
// Demo look (12-21 demo-match round): the demo's avatar colours (viz.js AV_COLORS), its channel colours and icons
// (viz.js CHANNELS) keyed by our Source / Reference values, and its category icons (core.js QUAL). Look only.
const LPX_AV = ['#3b6fe0', '#d6407a', '#0f9488', '#b8862b', '#8b5cf6', '#e07a2e', '#4f9d3a', '#6366f1'];
const LPX_SRC = {
  'Employee Referral': ['#b8862b', '★'], 'Client Referral': ['#e07a2e', '♥'], 'Existing Client': ['#e07a2e', '♥'],
  Website: ['#3b6fe0', '◎'], Phone: ['#0f9488', '☎'], Instagram: ['#d6407a', '◈'], Facebook: ['#d6407a', '◈'], TikTok: ['#d6407a', '◈'],
  LinkedIn: ['#d6407a', '◈'], YouTube: ['#d6407a', '◈'], WhatsApp: ['#4f9d3a', '✆'], Email: ['#6366f1', '✉'], Webinar: ['#8b5cf6', '▶'],
  'Walk-in': ['#8b5e3c', '⌂'],
};
const LPX_SRC_NONE = ['#a3a3a3', '?'];
const LPX_CAT_ICON = { none: '◌', 'urgent-ready': '⚑', 'urgent-unclear': '?', 'standard-ready': '✓', future: '↗', 'no-fit': '–', 'getting-info': 'ⓘ', closed: '–', 'not-wanted': '–' };

// ── Pure helpers (also run in Node by the tests) ─────────────────────────────

function lpxEsc(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function lpxPad(n) { return (n < 10 ? '0' : '') + n; }
function lpxIsDay(d) { return typeof d === 'string' && d.length === 10 && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d); }
/** The Toronto day range of a date-bar choice: {from, to} ('' = open end). today = 'YYYY-MM-DD' from the server. */
function lpxRange(p, today, month, start, end) {
  var y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  var first = function (yy, mm) { return yy + '-' + lpxPad(mm) + '-01'; };
  var last = function (yy, mm) { var d = new Date(Date.UTC(yy, mm, 0)); return yy + '-' + lpxPad(mm) + '-' + lpxPad(d.getUTCDate()); };
  if (p === 'month') return { from: first(y, m), to: today };
  if (p === 'last') { var ly = m === 1 ? y - 1 : y, lm = m === 1 ? 12 : m - 1; return { from: first(ly, lm), to: last(ly, lm) }; }
  if (p === 'last3') { var ty = y, tm = m - 2; if (tm < 1) { tm += 12; ty -= 1; } return { from: first(ty, tm), to: today }; }
  if (p === 'ytd') return { from: y + '-01-01', to: today };
  if (p === 'pick' && typeof month === 'string' && /^[0-9]{4}-[0-9]{2}$/.test(month)) return { from: month + '-01', to: last(Number(month.slice(0, 4)), Number(month.slice(5, 7))) };
  if (p === 'custom') return { from: lpxIsDay(start) ? start : '', to: lpxIsDay(end) ? end : '' };
  return { from: '', to: '' };
}
function lpxInRange(day, r) {
  var d = String(day || '');
  if (r.from && (!d || d < r.from)) return false;
  if (r.to && (!d || d > r.to)) return false;
  return true;
}
function lpxIsOpen(row) { return row.home !== 'closed' && row.home !== 'not-wanted'; }
function lpxStageOf(row) { return STAGE_ORDER.indexOf(row.phase) >= 0 ? row.phase : 'other'; }
function lpxNorm(v) { return String(v == null ? '' : v).replace(/ +/g, ' ').trim().toLowerCase(); }
/** Is this row in the tab? me = { signedIn, rosterName }. (Tests are handled by the caller.) */
function lpxInTab(row, tab, me) {
  if (tab === 'all') return row.home !== 'closed';
  if (tab === 'closed') return row.home === 'closed';
  if (tab === 'my') return !!(me && me.signedIn && me.rosterName) && lpxIsOpen(row) && lpxNorm(row.owner) === lpxNorm(me.rosterName);
  if (tab === 'noresp') return lpxIsOpen(row) && ['reminder1', 'reminder2', 'reminder3', 'expired'].indexOf(row.phase) >= 0 && !row.outcome && !row.webinar;
  if (tab === 'overdue') return lpxIsOpen(row) && !!row.overdue;
  if (tab === 'review') return lpxIsOpen(row) && row.heldBy === 'review';
  if (tab === 'booked') return false;
  return row.home === tab;
}
/** Tab and strip numbers: the date bar only (never the filters or the search); test records never counted. */
function lpxTabCounts(rows, r, me, offRows) {
  var out = {}, i, t;
  for (i = 0; i < TAB_ORDER.length; i++) out[TAB_ORDER[i]] = 0;
  for (i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.test || !lpxInRange(row.createdDay, r)) continue;
    for (t = 0; t < TAB_ORDER.length; t++) if (lpxInTab(row, TAB_ORDER[t], me)) out[TAB_ORDER[t]]++;
  }
  out.booked = lpxOffCounts(offRows || [], r).b;
  return out;
}
/** The stage strip: OPEN leads only, each in exactly one stage; 'other' for anything else. */
function lpxStageCounts(rows, r) {
  var out = { other: 0 }, i;
  for (i = 0; i < STAGE_ORDER.length; i++) out[STAGE_ORDER[i]] = 0;
  for (i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row.test || !lpxIsOpen(row) || !lpxInRange(row.createdDay, r)) continue;
    out[lpxStageOf(row)]++;
  }
  return out;
}
function lpxOpenCount(rows, r) {
  var n = 0;
  for (var i = 0; i < rows.length; i++) if (!rows[i].test && lpxIsOpen(rows[i]) && lpxInRange(rows[i].createdDay, r)) n++;
  return n;
}
/** Booked / Consulted from the off-list rows [createdDay, 'b'|'c'], bucketed by arrival day. */
function lpxOffCounts(offRows, r) {
  var b = 0, c = 0;
  for (var i = 0; i < offRows.length; i++) {
    if (!lpxInRange(offRows[i][0], r)) continue;
    b++; // owner 12-19: Booked = every booked lead since 10 Nov, consulted included
    if (offRows[i][1] === 'c') c++;
  }
  return { b: b, c: c };
}
/** The count line (WORDS 1). */
function lpxCountLine(n, p, r, W, monthWords) {
  var head = n + ' ' + (n === 1 ? W.COUNT_ONE : W.COUNT_MANY);
  var when = '';
  if (W.WHEN[p]) when = W.WHEN[p];
  else if (p === 'pick' && monthWords) when = W.WHEN_MONTH + ' ' + monthWords;
  else if (p === 'custom') {
    if (r.from && r.to) when = W.WHEN_RANGE + ' ' + lpxDayWords(r.from) + ' ' + W.WHEN_TO_WORD + ' ' + lpxDayWords(r.to);
    else if (r.from) when = W.WHEN_FROM + ' ' + lpxDayWords(r.from);
    else if (r.to) when = W.WHEN_TO + ' ' + lpxDayWords(r.to);
    else when = W.WHEN.all;
  } else when = W.WHEN.all;
  return head + ' · ' + when;
}
var LPX_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var LPX_MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function lpxDayWords(d) { if (!lpxIsDay(d)) return ''; return Number(d.slice(8, 10)) + ' ' + LPX_MONTHS[Number(d.slice(5, 7)) - 1] + ' ' + d.slice(0, 4); }
function lpxMonthWords(m) { if (!/^[0-9]{4}-[0-9]{2}$/.test(String(m || ''))) return ''; return LPX_MONTHS_LONG[Number(m.slice(5, 7)) - 1] + ' ' + m.slice(0, 4); }
/** One choice per filter (owner 12-19). The value '-' picks the rows with no value. */
function lpxFieldOf(row, key) {
  if (key === 'category') return row.home || '';
  if (key === 'stage') return lpxStageOf(row);
  if (key === 'source') return row.source || '';
  if (key === 'owner') return row.owner || '';
  if (key === 'service') return row.service || '';
  return '';
}
function lpxFilter(rows, f) {
  var keys = ['category', 'stage', 'source', 'owner', 'service'];
  return rows.filter(function (row) {
    for (var i = 0; i < keys.length; i++) {
      var want = f[keys[i]];
      if (!want) continue;
      var have = lpxFieldOf(row, keys[i]);
      if (want === '-' ? have !== '' : have !== want) return false;
    }
    return true;
  });
}
/** A whole enquiry ref typed in the search ('1234567890' or '#1234567890', 6-20 digits) -> its digits; else ''.
 *  (No regular expression here: the inline-script rules forbid backslashes in lpx functions.) */
function lpxRefOf(t) {
  var x = String(t == null ? '' : t).trim();
  if (x.charAt(0) === '#') x = x.slice(1).trim();
  if (x.length < 6 || x.length > 20) return '';
  for (var i = 0; i < x.length; i++) { var ch = x.charAt(i); if (ch < '0' || ch > '9') return ''; }
  return x;
}
/** The search in the browser: name, service, source, owner, referred by, and the enquiry ref (the lead's number, typed
 *  whole, '#' allowed — never part of it, so a phone number's digits do not hit refs). ids = extra ids from the server's
 *  phone / email / Client ID search. */
function lpxSearch(rows, q, ids) {
  var t = lpxNorm(q);
  if (!t) return rows;
  var extra = {};
  (ids || []).forEach(function (id) { extra[String(id)] = true; });
  var ref = lpxRefOf(t);
  return rows.filter(function (row) {
    if (extra[String(row.id)]) return true;
    if (ref && String(row.id) === ref) return true;
    var hay = [row.name, row.service, row.source, row.owner, row.referredBy].map(lpxNorm).join(' | ');
    return hay.indexOf(t) >= 0;
  });
}
var LPX_SORTS = { lead: 'name', category: 'home', stage: 'phase', service: 'service', source: 'source', owner: 'owner', next: 'nextStep',
  due: 'due', received: 'createdAt', status: 'status', referredBy: 'referredBy', priority: 'priority', country: 'country', remark: 'lastRemark', ref: 'id' };
function lpxSortVal(row, key) {
  var f = LPX_SORTS[key] || 'createdAt';
  var v = row[f];
  if (f === 'status') v = row.status ? row.status.label : '';
  if (f === 'lastRemark') v = row.lastRemark ? row.lastRemark.at : '';
  if (f === 'id') v = Number(row.id) || 0;
  if (f === 'priority') v = ({ High: 0, Medium: 1, Low: 2 })[v] !== undefined ? ({ High: 0, Medium: 1, Low: 2 })[v] : 9;
  if (f === 'phase') v = STAGE_ORDER.indexOf(row.phase) < 0 ? 99 : STAGE_ORDER.indexOf(row.phase);
  return v == null ? '' : v;
}
/** Newest first by arrival (id breaks ties); a heading sorts by its column. Email / Phone do not sort. */
function lpxSort(rows, key, dir) {
  var d = dir === 1 ? 1 : -1;
  var k = key && LPX_SORTS[key] ? key : 'received';
  return rows.slice().sort(function (a, b) {
    var x = lpxSortVal(a, k), y = lpxSortVal(b, k), c;
    if (typeof x === 'number' && typeof y === 'number') c = x - y;
    else c = String(x).toLowerCase() < String(y).toLowerCase() ? -1 : String(x).toLowerCase() > String(y).toLowerCase() ? 1 : 0;
    if (c === 0) { c = String(a.createdAt).localeCompare(String(b.createdAt)); if (c === 0) c = Number(a.id) - Number(b.id); }
    return c * d;
  });
}
/** Rows ordered by group (heading row per group with its FULL total), then cut into pages of 20 leads. */
function lpxGroup(rows, by, labelOf) {
  if (!by) return [{ key: '', label: '', rows: rows }];
  var order = [], map = {};
  rows.forEach(function (row) {
    var k = by === 'category' ? (row.home || '') : by === 'stage' ? lpxStageOf(row) : (row[by] || '');
    if (!map[k]) { map[k] = []; order.push(k); }
    map[k].push(row);
  });
  // the empty group ('No owner' / 'No source' / 'Not set') goes last; priority goes High, Medium, Low
  var PRI = { High: 0, Medium: 1, Low: 2 };
  order.sort(function (a, b) {
    if (!a !== !b) return a ? -1 : 1;
    if (by === 'priority' && (a in PRI || b in PRI)) return (a in PRI ? PRI[a] : 9) - (b in PRI ? PRI[b] : 9);
    var la = labelOf(by, a), lb = labelOf(by, b); return la < lb ? -1 : la > lb ? 1 : 0;
  });
  return order.map(function (k) { return { key: k, label: labelOf(by, k), rows: map[k] }; });
}
/** folded = { groupKey: true } for groups closed by a click on their heading row (demo look): such a group keeps its
 *  heading (with its full total) where it falls, and its leads are left out of the pages. */
function lpxPage(groups, page, folded) {
  var seq = [], n = 0;
  groups.forEach(function (g) {
    if (folded && g.label && folded[g.key]) { seq.push({ g: g, fold: true, at: n }); return; }
    g.rows.forEach(function (row) { seq.push({ g: g, row: row, at: n }); n++; });
  });
  var pages = Math.max(1, Math.ceil(n / PAGE_SIZE));
  var p = Math.min(Math.max(1, page || 1), pages);
  var lo = (p - 1) * PAGE_SIZE, hi = p * PAGE_SIZE, shownRows = 0;
  var out = [], last = null;
  seq.forEach(function (x) {
    if (x.fold) {
      if ((x.at >= lo && x.at < hi) || (x.at >= hi && p === pages)) { out.push({ head: true, label: x.g.label, total: x.g.rows.length, key: x.g.key, folded: true }); last = null; }
      return;
    }
    if (x.at < lo || x.at >= hi) return;
    if (x.g.label && x.g !== last) out.push({ head: true, label: x.g.label, total: x.g.rows.length, key: x.g.key });
    last = x.g;
    out.push({ head: false, row: x.row });
    shownRows++;
  });
  return { items: out, page: p, pages: pages, total: n, from: n ? lo + 1 : 0, to: lo + shownRows };
}
/** The demo's initials: the first letters of the first two words that start with a letter; '?' when none. */
function lpxInitials(name) {
  var words = String(name == null ? '' : name).replace(/[ ]+/g, ' ').trim().split(' ').filter(function (w) { return /^[A-Za-z]/.test(w); }).slice(0, 2);
  return words.map(function (w) { return w.charAt(0).toUpperCase(); }).join('') || '?';
}
/** A round initials avatar in one of the demo's 8 colours (picked from the name, as the demo does). size = '' | 'lg' | 'sm'. */
function lpxAvatar(name, size) {
  var s = String(name == null ? '' : name);
  if (!s.trim()) return '<span class="lpx-av empty ' + (size || '') + '" aria-hidden="true"></span>';
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return '<span class="lpx-av ' + (size || '') + '" style="--c:' + LPX_AV[h % LPX_AV.length] + '" aria-hidden="true">' + lpxEsc(lpxInitials(s)) + '</span>';
}
/** The source as the demo's channel chip (colour + icon); the text is the lead's own Source / Reference. */
function lpxSrcChip(src, W) {
  var k = LPX_SRC[src] || LPX_SRC_NONE;
  return '<span class="lpx-src" style="--c:' + k[0] + '"><i aria-hidden="true">' + k[1] + '</i>' + lpxEsc(src || W.NO_SOURCE) + '</span>';
}
/** The arrival time on a Toronto clock ('3:05 p.m.'); '' when the time is not known. */
function lpxTimeWords(iso) {
  var s = String(iso || '');
  if (s.length <= 10) return '';
  var t = Date.parse(s);
  if (isNaN(t)) return '';
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' }).format(new Date(t)); } catch (e) { return ''; }
}
function lpxPct(n, total) { return Math.round((n / (total || 1)) * 100) + '%'; }
/** The month picker: this month and the 11 before it, newest first ('YYYY-MM'). */
function lpxMonthList(today) {
  var y = Number(String(today).slice(0, 4)), m = Number(String(today).slice(5, 7)), out = [];
  if (!y || !m) return out;
  for (var i = 0; i < 12; i++) { out.push(y + '-' + lpxPad(m)); m--; if (m < 1) { m = 12; y--; } }
  return out;
}
/** The count line with its number in bold (the demo's date-bar summary). Same words as lpxCountLine. */
function lpxCountHtml(n, p, r, W, monthWords) {
  var line = lpxCountLine(n, p, r, W, monthWords), head = String(n);
  return '<b>' + lpxEsc(head) + '</b>' + lpxEsc(line.slice(head.length));
}
/** The labels beside a lead's name (decision 18; test grey). nowMs = the browser clock. */
function lpxBadges(row, today, nowMs, W) {
  var out = [];
  if (row.test) out.push({ cls: 'grey', text: W.TEST });
  if (row.heldBy === 'review' && row.heldWhy && row.heldWhy.length) out.push({ cls: 'red', text: W.REVIEW_NEEDED + ' ' + lpxHeldWord(row.heldWhy[0], W) });
  if (row.nr24c && Date.parse(row.createdAt) + 24 * 3600 * 1000 <= nowMs) out.push({ cls: 'amber', text: W.NR24 });
  if (row.matchN > 0 && W.ENQ_N && W.DX_ENQUIRIES) out.push({ cls: 'grey', text: (row.matchN + 1) + W.DX_ENQUIRIES, tip: W.DX_ENQUIRIES_TIP });   // group 1a (demo pages-leads.js:72)
  if (row.matchN > 0) out.push({ cls: 'blue', text: W.MATCH + (W.MATCH_NO_N ? '' : ' (' + row.matchN + ')') });   // the demo's words carry no number
  if (row.followUpDay && row.followUpDay === today) out.push({ cls: 'amber', text: W.FU_TODAY });
  else if (row.followUpDay && row.followUpDay < today) out.push({ cls: 'red', text: W.FU_PASSED });
  if (row.bookingStatus === 'Cancelled') out.push({ cls: 'red', text: W.CANCELLED });
  return out;
}
function lpxHeldWord(code, W) {
  var c = String(code || '');
  if (c.indexOf('dl:') === 0) return W.HELD.dl + ' ' + lpxDayWords(c.slice(3));
  return W.HELD[c] || '';
}
/** A saved view, cleaned: known keys only, filter values that still exist, name 40 plain characters. */
function lpxViewClean(v, opts) {
  if (!v || typeof v !== 'object') return null;
  var name = String(v.name == null ? '' : v.name).replace(/[<>]/g, '').replace(/ +/g, ' ').trim().slice(0, VIEW_NAME_MAX);
  if (!name) return null;
  var out = { name: name, tab: TAB_ORDER.indexOf(v.tab) >= 0 && v.tab !== 'booked' ? v.tab : 'all', f: {}, group: '', cols: DEFAULT_COLS.slice(), dropped: false };
  var keys = ['category', 'stage', 'source', 'owner', 'service'];
  var f = v.f && typeof v.f === 'object' ? v.f : {};
  keys.forEach(function (k) {
    var val = typeof f[k] === 'string' ? f[k] : '';
    if (!val) { out.f[k] = ''; return; }
    if (opts && opts[k] && opts[k].indexOf(val) < 0) { out.f[k] = ''; out.dropped = true; return; }
    out.f[k] = val;
  });
  if (['owner', 'source', 'category', 'stage'].indexOf(v.group) >= 0) out.group = v.group;
  if (Array.isArray(v.cols)) {
    var cols = v.cols.filter(function (c) { return DEFAULT_COLS.indexOf(c) >= 0 || OPTIONAL_COLS.indexOf(c) >= 0; });
    if (cols.length) out.cols = cols;
  }
  return out;
}
/** The saved-view lists: { '<viewsKey or team>': [views] }. Unreadable = null (no views, and no overwrite until a save). */
function lpxViewsRead(raw) {
  if (raw == null || raw === '') return {};
  if (String(raw).length > VIEWS_MAX_CHARS) return null;
  try { var o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; }
}
/** Add a view to a person's list: { ok, lists } or { ok:false, why:'full'|'name'|'long' }. */
function lpxViewsAdd(lists, who, view) {
  var name = String(view && view.name || '').replace(/ +/g, ' ').trim();
  if (!name) return { ok: false, why: 'name' };
  if (name.length > VIEW_NAME_MAX) return { ok: false, why: 'long' };
  var mine = Array.isArray(lists[who]) ? lists[who].slice() : [];
  if (mine.length >= MAX_VIEWS) return { ok: false, why: 'full' };
  var c = lpxViewClean(view, null);
  if (!c) return { ok: false, why: 'name' };
  delete c.dropped;
  mine.push(c);
  var next = {};
  Object.keys(lists).forEach(function (k) { next[k] = lists[k]; });
  next[who] = mine;
  if (JSON.stringify(next).length > VIEWS_MAX_CHARS) return { ok: false, why: 'full' };
  return { ok: true, lists: next };
}
/** Ticks: id -> { seen: planRev at the tick, ownerSeen: owner at the tick }; never refreshed while ticked. */
function lpxTick(ticks, row, on) {
  var t = {};
  Object.keys(ticks).forEach(function (k) { t[k] = ticks[k]; });
  var id = String(row.id);
  if (on) { if (!t[id]) t[id] = { seen: row.planRev == null ? null : row.planRev, ownerSeen: row.owner || '' }; }
  else delete t[id];
  return t;
}
function lpxTicksGone(ticks, rows) {
  var ids = {};
  rows.forEach(function (r) { ids[String(r.id)] = true; });
  return Object.keys(ticks).filter(function (id) { return !ids[id]; }).length;
}

/** A copy of a date-bar choice, only its four known parts (the Leads table and the Dashboard share one range). PURE. */
function lpxRangeCopy(R) {
  var x = R || {}, ok = ['month', 'last', 'last3', 'ytd', 'all', 'pick', 'custom'];
  var str = function (v) { return typeof v === 'string' ? v : ''; };
  return { p: ok.indexOf(x.p) >= 0 ? x.p : 'all', month: str(x.month), start: str(x.start), end: str(x.end) };
}
/** A tab list's arrow keys: the index to move to (ArrowLeft/ArrowRight wrap, Home, End), or -1 for any other key. PURE. */
function lpxTabNext(n, i, key) {
  if (!(n > 0) || i < 0) return -1;
  if (key === 'ArrowRight') return (i + 1) % n;
  if (key === 'ArrowLeft') return (i - 1 + n) % n;
  if (key === 'Home') return 0;
  if (key === 'End') return n - 1;
  return -1;
}
const PURE = [lpxRefOf, lpxRangeCopy, lpxTabNext, lpxEsc, lpxPad, lpxIsDay, lpxRange, lpxInRange, lpxIsOpen, lpxStageOf, lpxNorm, lpxInTab, lpxTabCounts, lpxStageCounts,
  lpxOpenCount, lpxOffCounts, lpxCountLine, lpxDayWords, lpxMonthWords, lpxFieldOf, lpxFilter, lpxSearch, lpxSortVal, lpxSort, lpxGroup,
  lpxPage, lpxInitials, lpxAvatar, lpxSrcChip, lpxTimeWords, lpxPct, lpxMonthList, lpxCountHtml,
  lpxBadges, lpxHeldWord, lpxViewClean, lpxViewsRead, lpxViewsAdd, lpxTick, lpxTicksGone];

// ── The page at run time (browser only) ──────────────────────────────────────

/* global document, window, sessionStorage, localStorage, fetch, getKey, LPX, URL, setTimeout, lppOpen, lcOpen, lpbButtons, LPX_CONSULT_LINK */
function lpxState() {
  var st = { tab: 'all', f: { category: '', stage: '', source: '', owner: '', service: '' }, group: '', sort: { key: 'received', dir: -1 }, page: 1, cols: DEFAULT_COLS.slice() };
  try {
    var s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    if (s && typeof s === 'object') {
      var c = lpxViewClean({ name: 'x', tab: s.tab, f: s.f, group: s.group, cols: s.cols }, null);
      if (c) { st.tab = c.tab; st.f = c.f; st.group = c.group; st.cols = c.cols; }
      if (s.sort && LPX_SORTS[s.sort.key]) st.sort = { key: s.sort.key, dir: s.sort.dir === 1 ? 1 : -1 };
      if (Number(s.page) > 0) st.page = Number(s.page);
    }
  } catch (e) { /* a broken copy: start clean */ }
  return st;
}
function lpxStore() {
  if (window.TDOT_SIGNED_OUT) return;
  var S = LPX.st;
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ tab: S.tab, f: S.f, group: S.group, sort: S.sort, page: S.page, cols: S.cols })); } catch (e) { /* full or private */ }
}
function lpxEl(id) { return document.getElementById(id); }
function lpxCatWord(id) { var W = LPX.W; return LPX.CAT[id] || (id === 'not-wanted' ? W.NOT_WANTED : id === 'closed' ? W.CLOSED : W.NOT_SET); }
function lpxStageWord(k) { return LPX.W.STAGES[k] || LPX.W.OTHER_STAGE; }
function lpxLabelOf(by, k) {
  var W = LPX.W;
  if (by === 'category') return lpxCatWord(k);
  if (by === 'stage') return lpxStageWord(k);
  if (by === 'owner') return k || W.NO_OWNER;
  if (by === 'source') return k || W.NO_SOURCE;
  return k || W.NOT_SET;
}
function lpxRangeNow() { var R = LPX.range; return lpxRange(R.p, LPX.data.today, R.month, R.start, R.end); }
function lpxRows() { return (LPX.data && LPX.data.leads) || []; }
/** The rows the table shows now: tab, date bar, filters, search, test records, sort. */
function lpxShown() {
  var S = LPX.st, r = lpxRangeNow(), me = LPX.data.me, dr = LPX.drill;
  // a dashboard number (drill-down): exactly those leads, whatever the tab, the date bar or the test box
  var rows = dr ? lpxRows().filter(function (row) { return !!dr.set[String(row.id)]; })
    : lpxRows().filter(function (row) { return lpxInTab(row, S.tab, me) && lpxInRange(row.createdDay, r) && (LPX.showTest || !row.test); });
  rows = lpxFilter(rows, S.f);
  rows = lpxSearch(rows, LPX.q, LPX.qIds);
  return lpxSort(rows, S.sort.key, S.sort.dir);
}
/** The category label in the demo's look: its icon, then the name. extra = more attributes (the row's data-cl). */
function lpxCatBtn(home, extra) {
  var k = home || 'none';
  return '<button type="button" class="lpx-pill cat cat-' + lpxEsc(k) + '"' + (extra || '') + '><i aria-hidden="true">' + (LPX_CAT_ICON[k] || '◌') + '</i>' + lpxEsc(lpxCatWord(home)) + '</button>';
}
function lpxPill(cls, text, tip) { return '<span class="lpx-pill ' + cls + '"' + (tip ? ' title="' + lpxEsc(tip) + '"' : '') + '>' + lpxEsc(text) + '</span>'; }
function lpxRender() {
  var W = LPX.W, d = LPX.data, S = LPX.st, r = lpxRangeNow(), me = d.me;
  var rows = lpxRows();
  // count line + date bar look
  var p = LPX.range.p;
  lpxEl('lpx-count').innerHTML = lpxCountHtml(lpxOpenCount(rows, r), p, r, W, lpxMonthWords(LPX.range.month));
  Array.prototype.forEach.call(document.querySelectorAll('[data-range]'), function (b) {
    var on = b.getAttribute('data-range') === p;
    b.className = 'lpx-rb' + (on ? ' on' : '');
    if (b.setAttribute) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  lpxEl('lpx-date-btn').textContent = (p === 'pick' && LPX.range.month ? lpxMonthWords(LPX.range.month) : (W.RANGES[p] || W.RANGES.all)) + ' ▾';
  // the month picker: the last 12 months by name (demo), the picked one kept
  var mo = lpxEl('lpx-month');
  mo.innerHTML = '<option value="">' + lpxEsc(W.PICK_MONTH) + '</option>' + lpxMonthList(d.today).map(function (m) {
    return '<option value="' + m + '"' + (p === 'pick' && LPX.range.month === m ? ' selected' : '') + '>' + lpxEsc(lpxMonthWords(m)) + '</option>';
  }).join('');
  // stage strip (demo card): a bar split by count in the stage colours, then a grid of buttons (dot, label, count, %)
  var sc = lpxStageCounts(rows, r), off = lpxOffCounts(d.offList.rows || [], r), known = !!d.offList.known;
  var stages = STAGE_ORDER.filter(function (k) { return k !== 'reminder3' || d.r3; });
  if (sc.other > 0) stages.push('other');
  var total = 0;
  stages.forEach(function (k) { total += sc[k]; });
  var track = stages.map(function (k) {
    return sc[k] ? '<span class="st-' + k + '" style="flex:' + sc[k] + '" title="' + lpxEsc(lpxStageWord(k) + ': ' + sc[k]) + '"></span>' : '';
  }).join('');
  var strip = stages.map(function (k) {
    var on = S.f.stage === k;
    return '<button type="button" class="lpx-stage st-' + k + (on ? ' on' : '') + '" data-stage="' + k + '" aria-pressed="' + (on ? 'true' : 'false') + '" title="' + lpxEsc(W.STAGE_TIP) + '">'
      + '<span class="lpx-sdot" aria-hidden="true"></span><span class="lpx-sl">' + lpxEsc(lpxStageWord(k)) + '</span><span class="lpx-sn">' + sc[k] + '</span><span class="lpx-sp">' + lpxPct(sc[k], total) + '</span></button>';
  });
  strip.push('<a href="' + LPX_CONSULT_LINK + 'booked" class="lpx-stage st-booked lpx-off" title="' + lpxEsc(known ? W.BOOKED_TIP : W.NOT_COUNTED_TIP) + '"><span class="lpx-sdot" aria-hidden="true"></span><span class="lpx-sl">' + lpxEsc(W.BOOKED) + '</span><span class="lpx-sn">' + (known ? off.b : '—') + '</span><span class="lpx-sp"></span></a>');
  strip.push('<a href="' + LPX_CONSULT_LINK + 'consulted" class="lpx-stage st-consulted lpx-off" title="' + lpxEsc(known ? W.CONSULTED_TIP : W.NOT_COUNTED_TIP) + '"><span class="lpx-sdot" aria-hidden="true"></span><span class="lpx-sl">' + lpxEsc(W.CONSULTED) + '</span><span class="lpx-sn">' + (known ? off.c : '—') + '</span><span class="lpx-sp"></span></a>');
  lpxEl('lpx-strip').innerHTML = '<div class="lpx-sbtrack" aria-hidden="true">' + track + '</div><div class="lpx-sbitems">' + strip.join('') + '</div>';
  Array.prototype.forEach.call(document.querySelectorAll('[data-stage]'), function (b) {
    b.onclick = function () { var k = b.getAttribute('data-stage'); S.f.stage = S.f.stage === k ? '' : k; S.page = 1; lpxStore(); lpxRender(); };
  });
  // tabs
  var tc = lpxTabCounts(rows, r, me, known ? d.offList.rows : []);
  var tabs = [], pick = [];
  TAB_ORDER.forEach(function (t) {
    if (t === 'closed' && !d.close) return;
    var label = t === 'all' ? W.ALL : t === 'my' ? W.MY : t === 'noresp' ? W.NO_RESPONSE : t === 'overdue' ? W.OVERDUE : t === 'review' ? W.REVIEW : t === 'booked' ? W.BOOKED_TAB : t === 'closed' ? W.CLOSED : LPX.CAT[t];
    var n = t === 'booked' && !known ? '—' : String(tc[t]);
    if (t === 'my' && !me.signedIn) { tabs.push('<span class="lpx-tab lpx-grey" title="' + lpxEsc(W.MY_SIGN_IN) + '">' + lpxEsc(label) + '</span>'); return; }
    if (t === 'booked') { tabs.push('<a href="' + LPX_CONSULT_LINK + 'booked" class="lpx-tab lpx-off" title="' + lpxEsc(known ? W.BOOKED_TIP : W.NOT_COUNTED_TIP) + '">' + lpxEsc(label) + ' <span class="lpx-tn">' + n + '</span></a>'); return; }
    var tip = t === 'my' && !me.onRoster ? ' title="' + lpxEsc(W.MY_NOT_ROSTER) + '"' : '';
    tabs.push('<button type="button" role="tab" aria-selected="' + (S.tab === t ? 'true' : 'false') + '" tabindex="' + (S.tab === t ? '0' : '-1') + '" class="lpx-tab' + (S.tab === t ? ' on' : '') + ' tab-' + t + '" data-tab="' + t + '"' + tip + '>' + lpxEsc(label) + ' <span class="lpx-tn">' + n + '</span></button>');
    pick.push('<option value="' + t + '"' + (S.tab === t ? ' selected' : '') + '>' + lpxEsc(label + ' (' + n + ')') + '</option>');
  });
  var views = lpxMyViews();
  views.forEach(function (v, i) {
    tabs.push('<span class="lpx-tab lpx-view"><button type="button" class="lpx-vbtn" data-view="' + i + '">★ ' + lpxEsc(v.name) + '</button><button type="button" class="lpx-vdel" data-vdel="' + i + '" aria-label="' + lpxEsc(W.DELETE) + '">×</button></span>');
  });
  lpxEl('lpx-tabs').innerHTML = tabs.join('');
  lpxEl('lpx-tabpick').innerHTML = pick.join('');
  lpxEl('lpx-tabpick').onchange = function () { lpxSetTab(lpxEl('lpx-tabpick').value); };
  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (b) { b.onclick = function () { lpxSetTab(b.getAttribute('data-tab')); }; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-view]'), function (b) { b.onclick = function () { lpxOpenView(Number(b.getAttribute('data-view'))); }; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-vdel]'), function (b) { b.onclick = function () { lpxDeleteView(Number(b.getAttribute('data-vdel'))); }; });
  lpxFilters();
  lpxTable();
  if (typeof lpsDraw === 'function') lpsDraw();   // the left menu's counts and current item (exact-demo step 2)
}
function lpxSetTab(t) {
  var S = LPX.st;
  if (S.tab !== t) LPX.ticks = {};   // ticks are cleared on a tab switch (decision 23)
  LPX.drill = null;   // a tab or a date choice ends a dashboard drill-down
  S.tab = t; S.page = 1; lpxStore(); lpxRender();
}
function lpxOptions() {
  var rows = lpxRows(), o = { category: LPX.CATORDER.slice(), stage: STAGE_ORDER.slice().concat(['other']), source: [], owner: [], service: [] };
  rows.forEach(function (r) {
    ['source', 'owner', 'service'].forEach(function (k) { var v = r[k] || ''; if (v && o[k].indexOf(v) < 0) o[k].push(v); });
  });
  ['source', 'owner', 'service'].forEach(function (k) { o[k].sort(); o[k].push('-'); });
  o.category.push('-');
  return o;
}
function lpxFilters() {
  var W = LPX.W, S = LPX.st, o = lpxOptions();
  ['category', 'stage', 'source', 'owner', 'service'].forEach(function (k) {
    var el = lpxEl('lpx-f-' + k);
    var opts = ['<option value="">' + lpxEsc(W.ANY[k]) + '</option>'];
    o[k].forEach(function (v) {
      var label = v === '-' ? (k === 'owner' ? W.NO_OWNER : k === 'source' ? W.NO_SOURCE : W.NOT_SET) : k === 'category' ? lpxCatWord(v) : k === 'stage' ? lpxStageWord(v) : v;
      opts.push('<option value="' + lpxEsc(v) + '"' + (S.f[k] === v ? ' selected' : '') + '>' + lpxEsc(label) + '</option>');
    });
    el.innerHTML = opts.join('');
    el.onchange = function () { S.f[k] = el.value; S.page = 1; lpxStore(); lpxRender(); };
  });
  var g = lpxEl('lpx-group');
  g.value = S.group;
  g.onchange = function () { S.group = g.value; S.page = 1; lpxStore(); lpxRender(); };
  // chips
  var chips = [];
  ['category', 'stage', 'source', 'owner', 'service'].forEach(function (k) {
    if (!S.f[k]) return;
    var v = S.f[k], label = v === '-' ? (k === 'owner' ? W.NO_OWNER : k === 'source' ? W.NO_SOURCE : W.NOT_SET) : k === 'category' ? lpxCatWord(v) : k === 'stage' ? lpxStageWord(v) : v;
    chips.push('<span class="lpx-chip">' + lpxEsc(W.FILTERS[k] + ': ' + label) + '<button type="button" data-chipx="' + k + '" aria-label="' + lpxEsc(W.DM_REMOVE_FILTER) + '">×</button></span>');
  });
  if (LPX.drill) chips.unshift('<span class="lpx-chip">' + lpxEsc(W.DB_DRILL + ' ' + LPX.drill.label + ' (' + LPX.drill.ids.length + ')') + '<button type="button" data-chipx="drill" aria-label="' + lpxEsc(W.DB_DRILL_X) + '">×</button></span>');
  var anyDate = LPX.range.p !== 'all';
  var box = lpxEl('lpx-chips');
  box.innerHTML = chips.join('') + (chips.length || LPX.q || anyDate ? '<button type="button" class="lpx-link" id="lpx-clear">' + lpxEsc(W.CLEAR_FILTERS) + '</button>' : '');
  var c = lpxEl('lpx-clear'); if (c) c.onclick = lpxClear;
  // the demo's × on a chip removes that one filter
  Array.prototype.forEach.call(document.querySelectorAll('[data-chipx]'), function (b) {
    b.onclick = function () { var k = b.getAttribute('data-chipx'); if (k === 'drill') LPX.drill = null; else S.f[k] = ''; S.page = 1; lpxStore(); lpxRender(); };
  });
}
/** Clear filters: the filters, the search and the date bar (back to All time); the tab and the ticks stay (owner 12-19). */
function lpxClear() {
  var S = LPX.st;
  S.f = { category: '', stage: '', source: '', owner: '', service: '' };
  LPX.q = ''; LPX.qIds = []; lpxEl('lpx-search').value = '';
  LPX.drill = null;
  lpxSetRange({ p: 'all' });
  lpxEl('lpx-month').value = ''; lpxEl('lpx-start').value = ''; lpxEl('lpx-end').value = '';
  S.page = 1; lpxStore(); lpxRender();
}
function lpxCell(row, col) {
  var W = LPX.W;
  if (col === 'lead') {
    var b = lpxBadges(row, LPX.data.today, Date.now(), W).map(function (x) { return ' ' + lpxPill(x.cls, x.text, x.tip); }).join('');
    return '<div class="lpx-who">' + lpxAvatar(row.name, 'lg') + '<div><span class="lpx-name">' + lpxEsc(row.name || '—') + '</span>' + b + '</div></div>';
  }
  if (col === 'category') return lpxCatBtn(row.home, ' data-cl="' + lpxEsc(String(row.id)) + '"');
  if (col === 'stage') return '<span class="lpx-stg">' + lpxEsc(lpxStageWord(lpxStageOf(row))) + '</span>';
  if (col === 'service') return lpxEsc(row.service || '—');
  if (col === 'source') return lpxSrcChip(row.source, W);
  // exact-demo step 5 (choice 3A): Owner / Next action / Due change in the row (leadsPortalActUi); '' = today's text
  var qc = (col === 'owner' || col === 'next' || col === 'due') && typeof lpaCell === 'function' ? lpaCell(row, col) : '';
  if (qc) return col === 'owner' ? '<span class="lpx-own">' + lpxAvatar(row.owner, 'sm') + qc + '</span>' : qc;
  if (col === 'owner') return '<span class="lpx-own">' + lpxAvatar(row.owner, 'sm') + lpxEsc(row.owner || W.NO_OWNER) + '</span>';
  if (col === 'next') return lpxEsc(LPX.NEXT[row.nextStep] || row.nextStep || '—');
  if (col === 'due') return row.due ? '<span class="lpx-nowrap' + (row.overdue ? ' lpx-due-over' : '') + '">' + lpxEsc(lpxDayWords(row.due)) + '</span>' : '<span class="lpx-muted">—</span>';
  if (col === 'received') { var tm = lpxTimeWords(row.createdAt); return row.createdDay ? '<span class="lpx-nowrap">' + lpxEsc(lpxDayWords(row.createdDay)) + '</span>' + (tm ? '<div class="lpx-sub lpx-nowrap">' + lpxEsc(tm) + '</div>' : '') : '—'; }
  if (col === 'status') { var st = row.status; return st && st.label ? lpxPill(st.tone || 'grey', st.label) + (st.by || st.at ? '<div class="lpx-sub">' + lpxEsc([st.slot || (st.at ? lpxDayWords(new Date(st.at).toISOString().slice(0, 10)) : ''), st.key === 'remark' ? st.by : ''].filter(Boolean).join(' · ')) + '</div>' : '') : '—'; }
  if (col === 'referredBy') return lpxEsc(row.referredBy || '—');
  if (col === 'priority') return lpxEsc(row.priority || '—');
  if (col === 'country') return lpxEsc(row.country || '');
  if (col === 'remark') { var m = row.lastRemark; return m ? lpxEsc([m.label, m.by, m.at ? lpxDayWords(new Date(m.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) : '—'; }
  if (col === 'booking' || col === 'ref' || col === 'suggestion' || col === 'marketing' || col === 'capture') return lpxCellMore(row, col, W);
  if (col === 'email' || col === 'phone') {
    if (LPX.contactsOff) return '<a href="/q/auth/monday">' + lpxEsc(W.CONTACT_SIGN_IN) + '</a>';
    var c = LPX.contacts[String(row.id)];
    return c ? lpxEsc(c[col] || '—') : '…';
  }
  return '';
}
/** PURE. Group 1a's columns (owner 12-21): Booking summary (the board card's lpkBooking), Enquiry ref (the lead's number),
 *  Suggestion (row.sugg, never applied), Marketing permission (only what is recorded: Not Wanted list / Newsletter outcome),
 *  Capture method (row.capture, derived on the server). '—' when a word set lacks them. */
function lpxCellMore(row, col, W) {
  var none = '<span class="lpx-muted">—</span>';
  if (col === 'booking') { var bk = typeof lpkBooking === 'function' ? lpkBooking(row, W) : ''; return bk || none; }
  if (col === 'ref') return '<span class="lpx-nowrap">' + lpxEsc(String(row.id == null ? '' : row.id)) + '</span>';
  if (col === 'suggestion') {
    var U = W.DX_URGENCY || {};
    if (!row.sugg || !U[row.sugg] || !W.DX_SUGGESTS) return none;
    return '<span class="lpx-sub">' + lpxEsc(W.DX_SUGGESTS) + '</span> ' + lpxPill(row.sugg === 'urgent' ? 'red' : 'grey', U[row.sugg], W.DX_SUGG_TIP) + ' <span class="lpx-muted lpx-sub">' + lpxEsc(W.DX_NOT_APPLIED || '') + '</span>';
  }
  if (col === 'marketing') {
    if (String(row.outcome || '').trim().toLowerCase() === 'not wanted' && W.DX_MKT_NOTWANTED) return lpxPill('red', W.DX_MKT_NOTWANTED, W.DX_MKT_TIP);
    if (row.outcome === 'Newsletter' && W.DX_MKT_NEWSLETTER) return lpxPill('blue', W.DX_MKT_NEWSLETTER, W.DX_MKT_TIP);
    return '<span class="lpx-muted" title="' + lpxEsc(W.DX_MKT_TIP || '') + '">' + lpxEsc(W.DX_NOT_RECORDED || '—') + '</span>';
  }
  if (col === 'capture') {
    var C = W.DX_CAPTURE || {};
    var w = row.capture ? (C[row.capture] || C.unknown || '—') : '—';
    return '<span class="lpx-nowrap" title="' + lpxEsc(W.DX_CAPTURE_TIP || '') + '">' + lpxEsc(w) + '</span>';
  }
  return '';
}
function lpxTable() {
  var W = LPX.W, S = LPX.st, me = LPX.data.me;
  var shown = lpxShown();
  LPX.shown = shown;
  var cols = S.cols.filter(function (c) { return (c !== 'email' && c !== 'phone') || me.signedIn; });
  var head = '<th class="lpx-tk"><input type="checkbox" id="lpx-tick-page" aria-label="' + lpxEsc(W.TICK_PAGE) + '"></th>' + cols.map(function (c) {
    var sortable = !!LPX_SORTS[c];   // email, phone, booking, suggestion, marketing, capture do not sort
    var arrow = S.sort.key === c ? (S.sort.dir === 1 ? ' ▲' : ' ▼') : '';
    return '<th' + (sortable ? ' class="lpx-sort" data-sort="' + c + '"' : '') + '>' + lpxEsc(W.COLS[c]) + arrow + '</th>';
  }).join('') + (me.bin ? '<th></th>' : '');
  lpxEl('lpx-head').innerHTML = head;
  if (!LPX.folded || LPX.foldedBy !== S.group) { LPX.folded = {}; LPX.foldedBy = S.group; }   // closed groups: in memory, per grouping
  var pg = lpxPage(lpxGroup(shown, S.group, lpxLabelOf), S.page, LPX.folded);
  S.page = pg.page;
  var span = cols.length + 1 + (me.bin ? 1 : 0);
  var html = pg.items.map(function (it) {
    if (it.head) return '<tr class="lpx-gh" data-fold="' + lpxEsc(it.key) + '" aria-expanded="' + (it.folded ? 'false' : 'true') + '"><td colspan="' + span + '">' + (it.folded ? '▸ ' : '▾ ') + lpxEsc(it.label) + ' <span class="lpx-muted">· ' + it.total + '</span></td></tr>';
    var row = it.row, id = String(row.id), on = !!LPX.ticks[id];
    return '<tr class="lpx-row qa-' + lpxEsc(row.home || 'none') + (on ? ' ticked' : '') + (row.test ? ' test' : '') + '" data-id="' + lpxEsc(id) + '"><td class="lpx-tk"><input type="checkbox" data-tick="' + lpxEsc(id) + '"' + (on ? ' checked' : '') + ' aria-label="' + lpxEsc(W.TICK + ' ' + (row.name || '')) + '"></td>'
      + cols.map(function (c) { return '<td class="c-' + c + '">' + lpxCell(row, c) + '</td>'; }).join('')
      + (me.bin ? '<td><button class="del-btn" type="button" data-del-lead="' + lpxEsc(id) + '">' + window.TDOT_DEL_SVG + '</button></td>' : '') + '</tr>';
  }).join('');
  if (!pg.items.length) {
    var since = LPX.range.p !== 'all' && lpxRangeNow().to && lpxRangeNow().to < LPX.data.offList.since;
    html = '<tr class="lpx-static"><td colspan="' + span + '" class="lpx-empty"><b>' + lpxEsc(W.EMPTY) + '</b>' + lpxEsc(W.DM_EMPTY_HINT) + (since ? '<div class="lpx-sub">' + lpxEsc(W.EMPTY_SINCE) + '</div>' : '') + '<div class="lpx-empty-act"><button type="button" class="lpx-btn" id="lpx-empty-clear">' + lpxEsc(W.CLEAR_FILTERS) + '</button></div></td></tr>';
  }
  lpxEl('lpx-body').innerHTML = html;
  var ec = lpxEl('lpx-empty-clear'); if (ec) ec.onclick = lpxClear;
  lpxEl('lpx-pager').innerHTML = pg.total ? lpxEsc(W.SHOWING + ' ' + pg.from + '–' + pg.to + ' ' + W.OF + ' ' + pg.total) + ' <button type="button" class="lpx-btn sm" id="lpx-prev"' + (pg.page <= 1 ? ' disabled' : '') + '>' + lpxEsc(W.PREV) + '</button> ' + lpxEsc(W.PAGE + ' ' + pg.page + ' / ' + pg.pages) + ' <button type="button" class="lpx-btn sm" id="lpx-next"' + (pg.page >= pg.pages ? ' disabled' : '') + '>' + lpxEsc(W.NEXT) + '</button>' : '';
  var pv = lpxEl('lpx-prev'); if (pv) pv.onclick = function () { S.page--; lpxStore(); lpxTable(); };
  var nx = lpxEl('lpx-next'); if (nx) nx.onclick = function () { S.page++; lpxStore(); lpxTable(); };
  Array.prototype.forEach.call(document.querySelectorAll('[data-fold]'), function (tr) {
    tr.onclick = function () { var k = tr.getAttribute('data-fold'); LPX.folded[k] = !LPX.folded[k]; lpxTable(); };
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-sort]'), function (th) {
    th.onclick = function () { var k = th.getAttribute('data-sort'); S.sort = S.sort.key === k ? { key: k, dir: -S.sort.dir } : { key: k, dir: k === 'received' ? -1 : 1 }; S.page = 1; lpxStore(); lpxTable(); };
  });
  var pageIds = pg.items.filter(function (it) { return !it.head; }).map(function (it) { return it.row; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-tick]'), function (cb) {
    cb.onclick = function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      var row = pageIds.filter(function (x) { return String(x.id) === cb.getAttribute('data-tick'); })[0];
      if (row) LPX.ticks = lpxTick(LPX.ticks, row, cb.checked);
      lpxTable();
    };
  });
  var tp = lpxEl('lpx-tick-page');
  tp.checked = pageIds.length > 0 && pageIds.every(function (x) { return !!LPX.ticks[String(x.id)]; });
  tp.onclick = function () { var on = tp.checked; pageIds.forEach(function (x) { LPX.ticks = lpxTick(LPX.ticks, x, on); }); lpxTable(); };
  Array.prototype.forEach.call(document.querySelectorAll('tr.lpx-row'), function (tr) {
    tr.onclick = function (e) {
      var t = e && e.target;
      var cl = t && t.closest ? t.closest('[data-cl]') : null;
      if (cl) { lcOpen(cl.getAttribute('data-cl')); return; }
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'OPTION' || t.tagName === 'BUTTON' || t.tagName === 'A' || (t.closest && t.closest('button')))) return;
      lppOpen(tr.getAttribute('data-id'));
    };
  });
  if (typeof lpaBindRows === 'function') lpaBindRows();
  lpxTickBar(pageIds);
  if (me.signedIn && (S.cols.indexOf('email') >= 0 || S.cols.indexOf('phone') >= 0)) lpxContacts(pageIds);
}
function lpxTickBar(pageIds) {
  var W = LPX.W, n = Object.keys(LPX.ticks).length, shown = LPX.shown || [];
  var line = '';
  var allPage = pageIds.length > 0 && pageIds.every(function (x) { return !!LPX.ticks[String(x.id)]; });
  var allView = shown.length > 0 && shown.every(function (x) { return !!LPX.ticks[String(x.id)]; });
  if (allView && shown.length > pageIds.length) line = lpxEsc(W.ALL_WORD + ' ' + shown.length + ' ' + W.TICKED_VIEW);
  else if (allPage) line = lpxEsc(W.ALL_WORD + ' ' + pageIds.length + ' ' + W.TICKED_PAGE) + ' <button type="button" class="lpx-link" id="lpx-all">' + lpxEsc(W.SELECT_ALL + ' ' + shown.length + ' ' + W.IN_VIEW) + '</button>';
  var gone = lpxTicksGone(LPX.ticks, lpxRows());
  if (gone) line += (line ? ' ' : '') + lpxEsc(gone === 1 ? W.TICKED_GONE_ONE : gone + ' ' + W.TICKED_GONE_MANY);
  lpxEl('lpx-tickline').innerHTML = line;
  var a = lpxEl('lpx-all'); if (a) a.onclick = function () { shown.forEach(function (x) { LPX.ticks = lpxTick(LPX.ticks, x, true); }); lpxTable(); };
  var bar = lpxEl('lpx-bar');
  bar.style.display = n ? '' : 'none';
  if (n && typeof lpbButtons === 'function') lpbButtons();   // the bar's owner picker is filled from the loaded roster
  lpxEl('lpx-bar-n').textContent = n + ' ' + W.SELECTED;
}
function lpxContacts(rows) {
  var want = rows.map(function (r) { return String(r.id); }).filter(function (id) { return !LPX.contacts[id]; }).slice(0, 20);
  if (!want.length || LPX.contactsBusy) return;
  var key = getKey(); if (!key) return;
  LPX.contactsBusy = true;
  fetch('/api/leads-portal/contacts', { method: 'POST', credentials: 'same-origin', headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: want }) })
    .then(function (r) {
      if (r.status === 401) { LPX.contactsOff = true; return null; }
      if (r.status === 404) { lpxLapsed(); return null; }
      return r.ok ? r.json() : null;
    })
    .then(function (j) {
      LPX.contactsBusy = false;
      if (j && j.contacts) { Object.keys(j.contacts).forEach(function (id) { LPX.contacts[id] = j.contacts[id]; }); }
      if (j || LPX.contactsOff) lpxTable();
    })
    .catch(function () { LPX.contactsBusy = false; });
}
/** One of the page's own addresses answered 'not found' (the sign-in lapsed in preview): stop, keep the screen, one line. */
function lpxLapsed() {
  LPX.lapsed = true;
  var m = lpxEl('lpx-lapsed');
  m.innerHTML = lpxEsc(LPX.W.SIGNED_OUT) + ' <a href="/q/auth/monday">' + lpxEsc(LPX.W.SIGN_IN) + '</a>';
  m.style.display = '';
}
function lpxLoad() {
  if (LPX.lapsed) return;
  var key = getKey(); if (!key) return;
  var first = !LPX.data;
  if (first) { lpxEl('lpx-loading').style.display = ''; lpxEl('lpx-failed').style.display = 'none'; }
  fetch('/api/leads-portal', { credentials: 'same-origin', headers: { 'X-Api-Key': key } })
    .then(function (r) {
      if (r.status === 401) { window.location.href = '/admin'; throw new Error('x'); }
      if (r.status === 404) { lpxLapsed(); throw new Error('x'); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (d) {
      LPX.data = d;
      lpxEl('lpx-loading').style.display = 'none';
      lpxEl('lpx-content').style.display = '';
      lpxEl('lpx-stale').style.display = d.stale ? '' : 'none';
      lpxRender();
    })
    .catch(function (e) {
      if (e && e.message === 'x') return;
      lpxEl('lpx-loading').style.display = 'none';
      if (first) lpxEl('lpx-failed').style.display = '';
    });
}
function lpxDoSearch() {
  var q = lpxEl('lpx-search').value;
  LPX.q = q; LPX.qIds = []; LPX.st.page = 1;
  lpxRender();
  var t = String(q || '').trim();
  if (t.length < 3) return;
  var key = getKey(); if (!key) return;
  var mine = ++LPX.qSeq;
  fetch('/api/leads/search', { method: 'POST', headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: t }) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      if (mine !== LPX.qSeq) return;
      var note = lpxEl('lpx-search-note');
      if (!j || !j.ok) { note.textContent = LPX.W.SEARCH_NAMES_ONLY; return; }
      note.textContent = j.mode === 'names' ? LPX.W.SEARCH_NAMES_ONLY : '';
      LPX.qIds = j.ids || [];
      lpxRender();
    })
    .catch(function () { lpxEl('lpx-search-note').textContent = LPX.W.SEARCH_NAMES_ONLY; });
}
function lpxViewsWho() { var me = LPX.data && LPX.data.me; return me && me.viewsKey ? me.viewsKey : 'team'; }
function lpxViewsAll() { var raw = null; try { raw = localStorage.getItem(VIEWS_KEY); } catch (e) { raw = null; } return lpxViewsRead(raw); }
function lpxMyViews() {
  var all = lpxViewsAll();
  var mine = all && Array.isArray(all[lpxViewsWho()]) ? all[lpxViewsWho()] : [];
  return mine.map(function (v) { return lpxViewClean(v, null); }).filter(Boolean);
}
function lpxSaveView() {
  var W = LPX.W, S = LPX.st;
  var all = lpxViewsAll() || {};
  var mine = Array.isArray(all[lpxViewsWho()]) ? all[lpxViewsWho()] : [];
  if (mine.length >= MAX_VIEWS) { window.alert(W.VIEWS_FULL); return; }
  var name = window.prompt(W.SAVE_VIEW + ' — ' + W.VIEW_NAME + ' (' + W.VIEWS_NOTE + ')', '');
  if (name == null) return;
  var res = lpxViewsAdd(all, lpxViewsWho(), { name: name, tab: S.tab, f: S.f, group: S.group, cols: S.cols });
  if (!res.ok) { window.alert(res.why === 'full' ? W.VIEWS_FULL : res.why === 'long' ? W.VIEW_NAME_LONG : W.VIEW_NAME_NEEDED); return; }
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify(res.lists)); } catch (e) { /* full */ }
  lpxRender();
}
function lpxOpenView(i) {
  var v = lpxMyViews()[i]; if (!v) return;
  var c = lpxViewClean(v, lpxOptions());
  var S = LPX.st;
  if (S.tab !== c.tab) LPX.ticks = {};
  S.tab = c.tab; S.f = c.f; S.group = c.group; S.cols = c.cols; S.page = 1;
  lpxEl('lpx-view-note').textContent = c.dropped ? LPX.W.VIEW_DROPPED : '';
  lpxStore(); lpxRender();
}
function lpxDeleteView(i) {
  var W = LPX.W, all = lpxViewsAll(); if (!all) return;
  var mine = Array.isArray(all[lpxViewsWho()]) ? all[lpxViewsWho()].slice() : [];
  var v = mine[i]; if (!v) return;
  if (!window.confirm(W.VIEW_DELETE_Q + " '" + String(v.name || '') + "'?")) return;
  mine.splice(i, 1);
  all[lpxViewsWho()] = mine;
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify(all)); } catch (e) { /* full */ }
  lpxRender();
}
function lpxColumns() {
  var W = LPX.W, S = LPX.st, me = LPX.data.me, box = lpxEl('lpx-cols');
  if (box.style.display !== 'none') { box.style.display = 'none'; return; }
  var all = DEFAULT_COLS.concat(OPTIONAL_COLS);
  box.innerHTML = '<div class="lpx-sub">' + lpxEsc(W.CHOOSE_COLUMNS) + '</div>' + all.map(function (c) {
    var off = (c === 'email' || c === 'phone') && !me.signedIn;
    return '<label class="lpx-cl' + (off ? ' lpx-grey' : '') + '"' + (off ? ' title="' + lpxEsc(W.CONTACT_SIGN_IN) + '"' : '') + '><input type="checkbox" data-col="' + c + '"' + (S.cols.indexOf(c) >= 0 ? ' checked' : '') + (off ? ' disabled' : '') + '> ' + lpxEsc(W.COLS[c]) + '</label>';
  }).join('') + '<div><button type="button" class="lpx-btn" id="lpx-cols-apply">' + lpxEsc(W.APPLY) + '</button> <button type="button" class="lpx-link" id="lpx-cols-reset">' + lpxEsc(W.RESET_COLUMNS) + '</button></div>';
  box.style.display = '';
  lpxEl('lpx-cols-apply').onclick = function () {
    var on = [];
    Array.prototype.forEach.call(document.querySelectorAll('[data-col]'), function (cb) { if (cb.checked) on.push(cb.getAttribute('data-col')); });
    S.cols = on.length ? on : DEFAULT_COLS.slice(); box.style.display = 'none'; lpxStore(); lpxTable();
  };
  lpxEl('lpx-cols-reset').onclick = function () { S.cols = DEFAULT_COLS.slice(); box.style.display = 'none'; lpxStore(); lpxTable(); };
}
function lpxExport(selected) {
  var W = LPX.W, key = getKey(); if (!key) return;
  // an id list = the dashboard's "Lead list" (exact-demo step 3); true = the ticked rows; otherwise the rows shown
  var ids = Array.isArray(selected) ? selected : selected ? Object.keys(LPX.ticks) : (LPX.shown || []).map(function (r) { return String(r.id); });
  var msg = lpxEl('lpx-export-msg');
  if (!ids.length) { msg.textContent = W.NO_EXPORT; return; }
  if (ids.length > MAX_EXPORT) { msg.textContent = W.EXPORT_LIMIT; return; }
  msg.textContent = W.MAKING_FILE;
  var S = LPX.st;
  var tabWord = S.tab === 'all' ? W.ALL : S.tab === 'my' ? W.MY : S.tab === 'noresp' ? W.NO_RESPONSE : S.tab === 'overdue' ? W.OVERDUE : S.tab === 'review' ? W.REVIEW : S.tab === 'closed' ? W.CLOSED : (LPX.CAT[S.tab] || '');
  fetch('/api/leads-portal/export', { method: 'POST', credentials: 'same-origin', headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids, tab: tabWord, selected: !!selected }) })
    .then(function (r) {
      if (r.status === 404) { lpxLapsed(); throw new Error('x'); }
      if (!r.ok) return r.json().then(function (j) { throw new Error((j && j.error) || W.FILE_FAILED); }, function () { throw new Error(W.FILE_FAILED); });
      var cd = r.headers.get('Content-Disposition') || '';
      var m = /filename="([^"]+)"/.exec(cd);
      return r.blob().then(function (b) { return { blob: b, name: m ? m[1] : 'Leads.xlsx' }; });
    })
    .then(function (f) {
      var url = URL.createObjectURL(f.blob), a = document.createElement('a');
      a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      msg.textContent = '';
    })
    .catch(function (e) { if (e && e.message === 'x') return; msg.textContent = (e && e.message) || W.FILE_FAILED; });
}
function lpxStart() {
  LPX.st = lpxState();
  LPX.range = { p: 'all', month: '', start: '', end: '' };   // the date bar opens on All time every load; never stored
  LPX.rangeTouched = false;   // until a date is chosen here, the Dashboard opens on its own Last 3 months
  if (document.addEventListener && !LPX.keyBound) { LPX.keyBound = true; document.addEventListener('keydown', lpxTabKeydown); }
  LPX.ticks = {}; LPX.contacts = {}; LPX.q = ''; LPX.qIds = []; LPX.qSeq = 0; LPX.showTest = false;
  Array.prototype.forEach.call(document.querySelectorAll('[data-range]'), function (b) {
    b.onclick = function () { LPX.drill = null; lpxSetRange({ p: b.getAttribute('data-range') }); lpxEl('lpx-month').value = ''; lpxEl('lpx-start').value = ''; lpxEl('lpx-end').value = ''; LPX.st.page = 1; lpxRender(); };
  });
  lpxEl('lpx-month').onchange = function () { var v = lpxEl('lpx-month').value; LPX.drill = null; lpxSetRange(v ? { p: 'pick', month: v } : { p: 'all' }); LPX.st.page = 1; lpxRender(); };
  var custom = function () { var s = lpxEl('lpx-start').value, e = lpxEl('lpx-end').value; LPX.drill = null; lpxSetRange((s || e) ? { p: 'custom', start: s, end: e } : { p: 'all' }); LPX.st.page = 1; lpxRender(); };
  lpxEl('lpx-start').onchange = custom; lpxEl('lpx-end').onchange = custom;
  lpxEl('lpx-date-btn').onclick = function () { var d = lpxEl('lpx-datebar'); d.className = d.className.indexOf(' open') >= 0 ? d.className.replace(' open', '') : d.className + ' open'; };
  var timer = null;
  lpxEl('lpx-search').oninput = function () { if (timer) clearTimeout(timer); timer = setTimeout(lpxDoSearch, 250); };
  lpxEl('lpx-test').onchange = function () { LPX.showTest = lpxEl('lpx-test').checked; LPX.st.page = 1; lpxRender(); };
  lpxEl('lpx-colbtn').onclick = lpxColumns;
  lpxEl('lpx-saveview').onclick = lpxSaveView;
  lpxEl('lpx-export').onclick = function () { lpxExport(false); };
  lpxEl('lpx-export-sel').onclick = function () { lpxExport(true); };
  lpxEl('lpx-bar-clear').onclick = function () { LPX.ticks = {}; lpxTable(); };
  lpxEl('lpx-retry').onclick = function () { lpxLoad(); };
  lpxLoad();
}

/** A date choice made on the table: kept for the Dashboard too (one shared range while the page is open; never stored). */
function lpxSetRange(R) { LPX.range = lpxRangeCopy(R); LPX.rangeTouched = true; }
/** Use a range chosen on the Dashboard in the table: the range, and the month / Start / End boxes to match. */
function lpxUseRange(R) {
  lpxSetRange(R);
  var x = LPX.range, mo = lpxEl('lpx-month'), st = lpxEl('lpx-start'), en = lpxEl('lpx-end');
  if (mo) mo.value = x.p === 'pick' ? x.month : '';
  if (st) st.value = x.p === 'custom' ? x.start : '';
  if (en) en.value = x.p === 'custom' ? x.end : '';
  if (LPX.st) LPX.st.page = 1;
}
/** Arrow keys on the page's tab lists (category, panel and report tabs): move to the next tab, open it, keep the focus on it. */
function lpxTabKeydown(e) {
  var t = e && e.target, list = t && t.parentNode;
  if (!t || !list || !t.getAttribute || t.getAttribute('role') !== 'tab' || !list.getAttribute || list.getAttribute('role') !== 'tablist') return;
  var tabs = Array.prototype.filter.call(list.children, function (x) { return x.getAttribute && x.getAttribute('role') === 'tab'; });
  var j = lpxTabNext(tabs.length, tabs.indexOf(t), e.key);
  if (j < 0) return;
  if (e.preventDefault) e.preventDefault();
  var a = ['data-tab', 'data-ptab', 'data-lpdtab'].filter(function (k) { return tabs[j].hasAttribute(k); })[0];
  var v = a ? tabs[j].getAttribute(a) : '';
  tabs[j].click();
  var again = a ? document.querySelector('[role="tab"][' + a + '="' + v + '"]') : tabs[j];
  if (again && again.focus) again.focus();
}
const RUNTIME = [lpxSetRange, lpxUseRange, lpxTabKeydown, lpxCellMore, lpxState, lpxStore, lpxEl, lpxCatWord, lpxStageWord, lpxLabelOf, lpxRangeNow, lpxRows, lpxShown, lpxPill, lpxRender,
  lpxCatBtn, lpxSetTab, lpxOptions, lpxFilters, lpxClear, lpxCell, lpxTable, lpxTickBar, lpxContacts, lpxLapsed, lpxLoad, lpxDoSearch, lpxViewsWho,
  lpxViewsAll, lpxMyViews, lpxSaveView, lpxOpenView, lpxDeleteView, lpxColumns, lpxExport, lpxStart];

const LPX_FUNCTIONS = PURE.concat(RUNTIME);

/** The page's script: constants, the words, then every lpx* function as written above. */
function buildLpxScript(cfg) {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const consts = [
    'var SESSION_KEY=' + json(SESSION_KEY) + ', VIEWS_KEY=' + json(VIEWS_KEY) + ', PAGE_SIZE=' + PAGE_SIZE + ', MAX_VIEWS=' + MAX_VIEWS
      + ', VIEW_NAME_MAX=' + VIEW_NAME_MAX + ', VIEWS_MAX_CHARS=' + VIEWS_MAX_CHARS + ', MAX_EXPORT=' + MAX_EXPORT + ';',
    'var DEFAULT_COLS=' + json(DEFAULT_COLS) + ', OPTIONAL_COLS=' + json(OPTIONAL_COLS) + ', STAGE_ORDER=' + json(STAGE_ORDER) + ', TAB_ORDER=' + json(TAB_ORDER) + ';',
    'var LPX_MONTHS=' + json(LPX_MONTHS) + ', LPX_MONTHS_LONG=' + json(LPX_MONTHS_LONG) + ';',
    'var LPX_SORTS=' + json(LPX_SORTS) + ';',
    'var LPX_AV=' + json(LPX_AV) + ', LPX_SRC=' + json(LPX_SRC) + ', LPX_SRC_NONE=' + json(LPX_SRC_NONE) + ', LPX_CAT_ICON=' + json(LPX_CAT_ICON) + ';',
    // Booked / Consulted (strip) and the Consultation booked tab open the Consultations page (owner 12-18/12-19). The page
    // has no address for 'every consultation since 10 Nov' or 'consulted' today, so the plain page is opened (see report).
    'var LPX_CONSULT_LINK=' + json(CONSULT_LINK) + ';',
    'var LPX={ W:' + json(cfg.words) + ', CAT:' + json(cfg.cat) + ', CATORDER:' + json(cfg.catOrder) + ', NEXT:' + json(cfg.next) + ', data:null };',
  ];
  return consts.join('\n') + '\n' + LPX_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}

// ── The look (demo colours on this page only, owner 12-19). Phone layout: exactly one 760px block. ──
const LPX_CSS = `
  .lpx { --lpx-gold:#9a6f14; --lpx-gold-bg:#f7efdc; --lpx-gold-ink:#6e4f0c; --lpx-ink:#1b1e23; --lpx-ink2:#4b515b; --lpx-muted:#6b717c; --lpx-line:#e3e0d8; --lpx-line2:#efede7; --lpx-panel:#fff; --lpx-panel2:#faf9f6; --lpx-bg:#f5f4f0; --lpx-primary:#1f2733; }
  .lpx { color:var(--lpx-ink); background:var(--lpx-bg); font-size:15px; line-height:1.5; }
  .lpx h1, .lpx h2, .lpx h3 { letter-spacing:-.01em; margin:0; line-height:1.15; }
  .lpx :focus-visible { outline:3px solid var(--lpx-gold); outline-offset:2px; }
  .lpx-banner { background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); border:1px solid #ecd9a8; border-radius:20px; padding:6px 14px; font-size:13px; font-weight:600; margin:0 0 14px; }
  .lpx-banner a { color:var(--lpx-gold-ink); font-weight:700; }
  .lpx-title { display:flex; align-items:flex-end; gap:16px; flex-wrap:wrap; margin-bottom:16px; }
  .lpx-title h1 { font-size:26px; font-weight:700; color:var(--lpx-ink); }
  .lpx-lede { margin:4px 0 0; color:var(--lpx-muted); max-width:760px; }
  .lpx-acts { margin-left:auto; display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .lpx-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:38px; padding:7px 14px; border-radius:8px; border:1px solid var(--lpx-line); background:var(--lpx-panel); color:var(--lpx-ink); font:inherit; font-weight:600; font-size:14px; cursor:pointer; white-space:nowrap; text-decoration:none; }
  .lpx-btn:hover { border-color:var(--lpx-ink2); }
  .lpx-btn.primary { background:var(--lpx-primary); border-color:var(--lpx-primary); color:#fff; }
  .lpx-btn.sm { min-height:32px; padding:4px 10px; font-size:13px; }
  .lpx-btn.ghost { background:transparent; border-color:transparent; } .lpx-btn.ghost:hover { background:var(--lpx-panel2); }
  .lpx-btn[disabled] { opacity:.5; cursor:not-allowed; }
  .lpx-link { border:0; background:none; color:var(--lpx-gold); font:inherit; font-size:13px; font-weight:700; cursor:pointer; padding:0 4px; }
  .lpx-link:disabled { color:var(--lpx-muted); cursor:default; }
  .lpx-sub { font-size:12.5px; color:var(--lpx-muted); }
  .lpx-muted { color:var(--lpx-muted); }
  .lpx-nowrap { white-space:nowrap; }
  .lpx-due-over { color:#b42318; font-weight:600; }
  /* date bar (demo .datebar: joined presets, labelled fields, the count at the right) */
  .lpx-datebar { display:flex; flex-wrap:wrap; gap:10px 14px; align-items:flex-end; background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:12px; padding:12px 14px; margin-bottom:14px; }
  .lpx-seg { display:inline-flex; border:1px solid var(--lpx-line); border-radius:8px; overflow:hidden; background:var(--lpx-panel); }
  .lpx-rb { border:0; background:none; padding:6px 12px; font:inherit; font-weight:600; font-size:13px; cursor:pointer; min-height:38px; color:var(--lpx-ink2); }
  .lpx-rb.on { background:var(--lpx-primary); color:#fff; }
  .lpx-dbf { display:flex; flex-direction:column; gap:3px; font-size:12.5px; font-weight:600; color:var(--lpx-ink2); }
  .lpx-dbf input, .lpx-dbf select { min-height:38px; min-width:150px; border:1px solid var(--lpx-line); background:var(--lpx-panel); border-radius:8px; padding:7px 10px; font:inherit; font-size:14px; font-weight:400; color:var(--lpx-ink); }
  #lpx-date-btn { display:none; border:1px solid var(--lpx-line); border-radius:8px; background:var(--lpx-panel); }
  .lpx-count { margin:0 0 0 auto; font-size:13.5px; color:var(--lpx-ink2); align-self:center; }
  .lpx-count b { font-size:18px; font-weight:700; color:var(--lpx-ink); margin-right:2px; }
  /* stage strip (demo .stagebar card) */
  .lpx-stagebar { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:10px; padding:14px 16px; margin-bottom:12px; }
  .lpx-sbhead { display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; margin-bottom:10px; }
  .lpx-sbhead h2 { font-size:16px; }
  .lpx-sbtrack { display:flex; height:10px; border-radius:6px; overflow:hidden; gap:2px; background:var(--lpx-line2); margin-bottom:10px; }
  .lpx-sbtrack span { background:var(--sc); }
  .lpx-sbitems { display:grid; grid-template-columns:repeat(auto-fit, minmax(122px, 1fr)); gap:6px; }
  .lpx-stage { box-sizing:border-box; cursor:pointer; display:grid; grid-template-columns:10px 1fr auto; grid-template-areas:"d l n" ". p n"; gap:0 8px; align-items:center; padding:8px 10px; border-radius:9px; border:1px solid var(--lpx-line); background:var(--lpx-panel); font:inherit; color:var(--lpx-ink); text-align:left; text-decoration:none; }
  .lpx-stage:hover { border-color:var(--sc); }
  .lpx-stage.on { background:color-mix(in srgb, var(--sc) 14%, #fff); border-color:var(--sc); box-shadow:inset 0 0 0 1px var(--sc); }
  .lpx-sdot { grid-area:d; width:10px; height:10px; border-radius:50%; background:var(--sc); }
  .lpx-sl { grid-area:l; font-size:13px; font-weight:600; }
  .lpx-sp { grid-area:p; font-size:12px; color:var(--lpx-muted); }
  .lpx-sn { grid-area:n; font-size:20px; font-weight:700; font-variant-numeric:tabular-nums; color:var(--lpx-ink); }
  /* stage colours: the demo's stage set (pages-dash.js STAGE_C); each reminder and Expired its own (owner 12-21) */
  .st-new { --sc:#6366f1; } .st-invite { --sc:#b8862b; } .st-reminder1 { --sc:#3b6fe0; } .st-reminder2 { --sc:#8b5cf6; } .st-reminder3 { --sc:#e07a2e; }
  .st-expired { --sc:#94a3b8; } .st-other { --sc:#8b5e3c; } .st-booked { --sc:#0f9488; } .st-consulted { --sc:#4f9d3a; }
  /* view tabs (demo .views: pills, navy when on, sliding sideways) */
  .lpx-tabs { display:flex; gap:6px; overflow-x:auto; padding-bottom:6px; margin-bottom:10px; }
  .lpx-tab { flex:none; border:1px solid var(--lpx-line); background:var(--lpx-panel); border-radius:20px; padding:5px 12px; font:inherit; font-size:13px; font-weight:600; color:var(--lpx-ink2); cursor:pointer; min-height:34px; display:inline-flex; gap:6px; align-items:center; white-space:nowrap; }
  .lpx-tab:not(.on):hover { border-color:var(--lpx-gold); color:var(--lpx-ink); }
  .lpx-tab.on { background:var(--lpx-primary); color:#fff; border-color:var(--lpx-primary); box-shadow:0 2px 8px rgba(0,0,0,.12); }
  .lpx-tab.lpx-grey { color:#a3a3a3; cursor:default; }
  a.lpx-tab { text-decoration:none; }
  .lpx-tab .lpx-tn { font-weight:500; opacity:.8; }
  .lpx-tn { font-size:12px; background:var(--lpx-line2); border-radius:20px; padding:0 7px; color:var(--lpx-ink2); }
  .lpx-tabs .lpx-tn { background:none; padding:0; font-size:13px; color:inherit; }
  .lpx-view { padding:0 4px 0 0; }
  .lpx-vbtn, .lpx-vdel { border:0; background:none; font:inherit; font-size:13px; font-weight:600; cursor:pointer; color:inherit; padding:5px 4px 5px 12px; }
  .lpx-vdel { padding:0 6px; font-size:15px; }
  #lpx-tabpick { display:none; }
  /* toolbar (demo .toolbar) */
  .lpx-tools { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:10px; }
  .lpx-tools input[type=search], .lpx-tools select { min-height:38px; border:1px solid var(--lpx-line); background:var(--lpx-panel); border-radius:8px; padding:7px 10px; font:inherit; font-size:14px; color:var(--lpx-ink); }
  .lpx-tools input[type=search] { flex:1 1 220px; max-width:340px; }
  .lpx-tools select { width:auto; min-width:130px; }
  .lpx-chk { display:inline-flex; gap:6px; align-items:center; font-size:13px; }
  .lpx-chips { display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-bottom:8px; }
  .lpx-chip { display:inline-flex; align-items:center; gap:6px; background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); border-radius:20px; padding:3px 4px 3px 10px; font-size:13px; font-weight:600; }
  .lpx-chip button { border:0; background:none; cursor:pointer; color:inherit; font-size:15px; line-height:1; min-width:24px; min-height:24px; }
  .lpx-cols { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:10px; padding:12px 14px; margin-bottom:10px; display:flex; flex-wrap:wrap; gap:8px 16px; font-size:14px; }
  .lpx-cl.lpx-grey { color:#a3a3a3; }
  /* table (demo .tw / table.t) */
  .lpx-card { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:10px; overflow:auto; max-height:calc(100vh - 230px); box-shadow:0 1px 2px rgba(0,0,0,.04), 0 6px 18px rgba(0,0,0,.04); }
  .lpx-card table { width:100%; border-collapse:separate; border-spacing:0; font-size:14px; }
  .lpx-card th { position:sticky; top:0; z-index:2; background:var(--lpx-panel2); text-align:left; font-size:11.5px; font-weight:600; text-transform:uppercase; letter-spacing:.06em; color:var(--lpx-muted); padding:10px 12px; border-bottom:1px solid var(--lpx-line); white-space:nowrap; }
  .lpx-card th.lpx-sort { cursor:pointer; }
  .lpx-card td { padding:9px 10px; border-bottom:1px solid var(--lpx-line2); vertical-align:middle; transition:background .12s; }
  .lpx tr.lpx-row { cursor:pointer; }
  .lpx tr.lpx-row td:first-child { box-shadow:inset 4px 0 0 var(--qa, transparent); }
  .lpx tr.lpx-row:hover td { background:color-mix(in srgb, var(--lpx-gold-bg) 45%, #fff); }
  .lpx tr.ticked td { background:var(--lpx-gold-bg); }
  .lpx tr.test td { color:#8a8f98; }
  .lpx tr.lpx-gh td { background:var(--lpx-panel2); font-weight:700; cursor:pointer; position:sticky; top:41px; z-index:1; }
  .lpx tr.lpx-static td { cursor:default; }
  .lpx td.lpx-tk, .lpx th.lpx-tk { width:40px; padding-right:0; }
  .lpx-tk input { width:17px; height:17px; cursor:pointer; }
  .lpx-who { display:flex; gap:10px; align-items:center; }
  .lpx-name { font-weight:600; color:var(--lpx-ink); }
  .lpx-own { display:inline-flex; align-items:center; gap:4px; }
  .lpx-stg { color:var(--lpx-ink2); }
  /* category stripe + label colours: the demo's text colours (app.css --purple, --red, --orange, --green, --blue, --grey) */
  .qa-none { --qa:#6b21a8; } .qa-urgent-ready { --qa:#b42318; } .qa-urgent-unclear { --qa:#b54708; } .qa-standard-ready { --qa:#067647; }
  .qa-future { --qa:#1d4ed8; } .qa-no-fit, .qa-closed, .qa-not-wanted { --qa:#4b5563; } .qa-getting-info { --qa:#0f9488; }
  /* avatars and source chips (demo .av / .src) */
  .lpx-av { --c:#3b6fe0; flex:none; width:28px; height:28px; border-radius:50%; display:inline-grid; place-items:center; font-weight:700; font-size:11px; color:#fff; background:linear-gradient(135deg, var(--c), color-mix(in srgb, var(--c) 65%, #000)); box-shadow:0 0 0 2px #fff; }
  .lpx-av.lg { width:34px; height:34px; font-size:12.5px; } .lpx-av.sm { width:22px; height:22px; font-size:9.5px; }
  .lpx-av.empty { background:transparent; border:1.5px dashed var(--lpx-muted); box-shadow:none; }
  .lpx-src { --c:#a3a3a3; display:inline-flex; align-items:center; gap:6px; padding:2px 10px 2px 4px; border-radius:20px; font-size:12.5px; font-weight:600; white-space:nowrap; background:color-mix(in srgb, var(--c) 12%, #fff); color:color-mix(in srgb, var(--c) 75%, #1b1e23); border:1px solid color-mix(in srgb, var(--c) 22%, transparent); }
  .lpx-src i { font-style:normal; width:18px; height:18px; border-radius:50%; display:grid; place-items:center; background:var(--c); color:#fff; font-size:10px; }
  /* badges (demo .b, its tone colours) */
  .lpx-pill { display:inline-flex; align-items:center; gap:5px; border-radius:20px; padding:2px 10px; font-size:12.5px; font-weight:600; white-space:nowrap; border:1px solid transparent; line-height:1.5; background:#eeeff1; color:#4b5563; }
  .lpx-pill i { font-style:normal; font-size:11px; }
  .lpx-pill.red { background:#fdeceb; color:#b42318; } .lpx-pill.amber, .lpx-pill.orange { background:#fff1e5; color:#b54708; }
  .lpx-pill.green { background:#e7f6ee; color:#067647; } .lpx-pill.blue { background:#e9effd; color:#1d4ed8; } .lpx-pill.grey { background:#eeeff1; color:#4b5563; }
  .lpx-pill.cat-none { background:#f3eafc; color:#6b21a8; } .lpx-pill.cat-urgent-ready { background:#fdeceb; color:#b42318; }
  .lpx-pill.cat-urgent-unclear { background:#fff1e5; color:#b54708; } .lpx-pill.cat-standard-ready { background:#e7f6ee; color:#067647; }
  .lpx-pill.cat-future { background:#e9effd; color:#1d4ed8; } .lpx-pill.cat-no-fit, .lpx-pill.cat-closed, .lpx-pill.cat-not-wanted { background:#eeeff1; color:#4b5563; }
  .lpx-pill.cat-getting-info { background:#e6f6f4; color:#0f766e; }
  .lpx-pill.stg { background:#eeeff1; color:var(--lpx-ink2); }
  button.lpx-pill { cursor:pointer; font-family:inherit; }
  .lpx-pager { display:flex; justify-content:flex-end; align-items:center; gap:8px; font-size:13px; color:var(--lpx-muted); padding:10px 4px; }
  .lpx-tickline { font-size:13px; color:var(--lpx-ink2); min-height:4px; margin:2px 2px 6px; }
  .lpx-empty { padding:40px 20px; text-align:center; color:var(--lpx-muted); }
  .lpx-empty b { display:block; color:var(--lpx-ink); font-size:16px; margin-bottom:4px; }
  .lpx-empty-act { margin-top:12px; }
  /* bulk bar (demo .bulk: a navy pill at its own width, centred) */
  .lpx-bar { position:sticky; bottom:12px; z-index:15; margin:10px auto 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap; background:var(--lpx-primary); color:#fff; border-radius:12px; padding:10px 14px; box-shadow:0 1px 2px rgba(0,0,0,.05), 0 8px 24px rgba(0,0,0,.06); width:fit-content; max-width:100%; font-size:14px; }
  .lpx-bar select { min-height:34px; width:auto; border:1px solid var(--lpx-line); background:#fff; color:var(--lpx-ink); border-radius:8px; padding:4px 8px; font:inherit; font-size:14px; }
  .lpx-bar .lpx-btn { min-height:34px; background:transparent; color:#fff; border-color:rgba(255,255,255,.35); }
  .lpx-msg { font-size:13px; color:var(--lpx-muted); }
  .lpx-lapsed { background:#fdeceb; color:#b42318; border-left:3px solid #b42318; border-radius:0 8px 8px 0; padding:10px 14px; font-size:13.5px; margin-bottom:10px; }
  @media (prefers-reduced-motion: reduce) { .lpx *, .lpp, .lpp * { transition:none !important; animation:none !important; } }
  @media (max-width: 760px) {
    .lpx-datebar { display:block; padding:8px 10px; }
    .lpx-datebar > *:not(#lpx-date-btn):not(#lpx-count) { display:none; }
    .lpx-datebar.open > * { display:inline-flex; margin:4px 0; }
    #lpx-date-btn { display:inline-flex; }
    .lpx-count { display:block; margin:6px 0 0; }
    .lpx-sbitems { display:flex; overflow-x:auto; }
    .lpx-stage { flex:0 0 132px; }
    .lpx-tabs { display:none; }
    #lpx-tabpick { display:block; width:100%; margin-bottom:10px; font-size:16px; padding:8px; }
    .lpx-tools input[type=search], .lpx-tools select { font-size:16px; width:100%; max-width:none; }
    .lpx-card { max-height:none; }
    .lpx table thead { display:none; }
    .lpx tr.lpx-row { display:block; border-bottom:1px solid var(--lpx-line); padding:8px 4px; }
    .lpx tr.lpx-row td { display:none; border:0; padding:2px 8px; }
    .lpx tr.lpx-row td.lpx-tk, .lpx tr.lpx-row td.c-lead, .lpx tr.lpx-row td.c-category, .lpx tr.lpx-row td.c-stage, .lpx tr.lpx-row td.c-owner, .lpx tr.lpx-row td.c-due { display:block; }
    .lpx tr.lpx-gh td { position:static; }
    .lpx-bar { position:fixed; left:8px; right:8px; bottom:8px; width:auto; margin:0; }
  }
`;

module.exports = { lpxCellMore, CONSULT_LINK, LPX_CSS, buildLpxScript, LPX_FUNCTIONS, PURE, RUNTIME, SESSION_KEY, VIEWS_KEY, DEFAULT_COLS, OPTIONAL_COLS, STAGE_ORDER, TAB_ORDER, PAGE_SIZE, MAX_VIEWS,
  lpxEsc, lpxRange, lpxInRange, lpxInTab, lpxTabCounts, lpxStageCounts, lpxOpenCount, lpxOffCounts, lpxCountLine, lpxFilter, lpxSearch, lpxSort,
  lpxGroup, lpxPage, lpxBadges, lpxViewClean, lpxViewsRead, lpxViewsAdd, lpxTick, lpxTicksGone, lpxDayWords, lpxStageOf,
  lpxInitials, lpxAvatar, lpxSrcChip, lpxTimeWords, lpxPct, lpxMonthList, lpxCountHtml, LPX_SRC, LPX_AV };
