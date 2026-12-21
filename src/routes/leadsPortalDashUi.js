'use strict';

/**
 * The Leads dashboard — the third view of the new Leads page, beside Table and Board (LEADS_NEW_LOOK; owner 12-21:
 * 'approve all ★, build it'). The demo's Dashboard (pages-dash.js renderDashboard, viz.js sourceCard) in its look and
 * words: a date bar (opens on Last 3 months, in memory only), six key figures, Leads over time, Current stage, Where
 * leads came from, Qualification and the Detailed reports (Stages · Qualification · Services · Team, each with its CSV,
 * a full report CSV and the browser's print). Left out (owner 12-21): the webinar pipeline table and the referral split.
 *
 * Every number comes from GET /api/leads-portal/dash (services/leadsPortalDash: counted server-side from memory, 0 Monday
 * calls). A number opens the Leads table on exactly those leads (a drill-down chip, as the demo's); Booked, Consulted and
 * the Booking rate open the Consultations page, as the Leads page strip does. The CSV files are made in the browser from
 * the numbers already on the page.
 *
 * lpd* functions are sent with toString(), like lpx / lpp / lpb / lpk: single quotes, no template text, no backslash, no
 * width test or media listener, no browser storage. The phone look is one 760px CSS block.
 */

// The demo's colours: channels (viz.js CHANNELS), categories (pages-dash.js QUAL_C; Getting information and Closed / Not
// Wanted are ours), tile accents (pages-dash.js kpis). Stage colours are the strip's own (.st-* classes, leadsPortalUi).
const LPD_CH_C = { referral: '#b8862b', website: '#3b6fe0', phone: '#0f9488', social: '#d6407a', whatsapp: '#4f9d3a', email: '#6366f1', webinar: '#8b5cf6', walkin: '#8b5e3c', other: '#6b717c', none: '#a3a3a3' };
const LPD_Q_C = { none: '#8b5cf6', 'urgent-ready': '#d64545', 'urgent-unclear': '#e07a2e', 'standard-ready': '#2f9e5b', future: '#3b6fe0', 'no-fit': '#94a3b8', 'getting-info': '#0f9488', closed: '#cbd5e1', 'not-wanted': '#4b5563' };
const LPD_TILE = {
  newLeads: ['◉', '#3b6fe0'], review: ['◌', '#8b5cf6'], urgent: ['⚑', '#d64545'], booked: ['◷', '#0f9488'], consulted: ['✓', '#2f9e5b'], rate: ['%', '#b8862b'],
};
const LPD_TABS = ['stages', 'qual', 'services', 'team'];

// ── Pure (tested in Node) ────────────────────────────────────────────────────

/** The demo's pct: a whole percent, or '—' when there is nothing to divide by. */
function lpdPct(n, d) { return d ? Math.round((n / d) * 100) + '%' : '—'; }
/** A count that may be unknown (null = the notes record is still being read). */
function lpdNum(n) { return n == null ? '—' : String(n); }
/** The date bar's range name: a preset's name, the picked month, or Custom range. */
function lpdRangeName(R, W) {
  if (R.p === 'pick') return lpxMonthWords(R.month) || W.DB_CUSTOM;
  if (R.p === 'custom') return W.DB_CUSTOM;
  return W.RANGES[R.p] || W.RANGES.all;
}
function lpdRangeLabel(r) { return lpxDayWords(r.from) + ' – ' + lpxDayWords(r.to); }
/** A chart label: 'Jan' (with the year when the chart spans two years) per month, else '3 Dec'. */
function lpdBucketLabel(start, unit, twoYears) {
  var m = LPX_MONTHS[Number(String(start).slice(5, 7)) - 1] || '';
  if (unit === 'month') return m + (twoYears ? ' ' + String(start).slice(0, 4) : '');
  return Number(String(start).slice(8, 10)) + ' ' + m;
}
/** The four report tables as text rows (the screen and the CSV files show the same values). */
/** The report tabs: the demo's "Lead sources" first when the page has the demo words (exact-demo step 3). PURE. */
function lpdTabsOf(W) { return W.DX_SOURCES_HEAD ? ['sources'].concat(LPD_TABS) : LPD_TABS.slice(); }
function lpdTables(d, W, CAT) {
  var catWord = function (k) { return CAT[k] || (k === 'closed' ? W.CLOSED : k === 'not-wanted' ? W.NOT_WANTED : W.NOT_SET); };
  var total = d.tiles.newLeads.n, open = d.stages.open, T = {};
  T.stages = d.stages.rows.map(function (x) { return [W.STAGES[x.key] || W.OTHER_STAGE, x.n, lpdPct(x.n, open), x.overdue]; })
    .concat([[W.BOOKED, lpdNum(d.stages.booked), '—', '—'], [W.CONSULTED, lpdNum(d.stages.consulted), '—', '—']]);
  T.qual = d.qual.map(function (x) { return [catWord(x.key), x.n, lpdPct(x.n, total), x.open, x.closed]; });
  T.services = d.tables.services.map(function (x) { return [x.key || W.NOT_SET, x.n, lpdPct(x.n, total), x.urgent, lpdNum(x.booked)]; });
  T.team = d.tables.team.map(function (x) { return [x.key || W.NO_OWNER, x.n, x.review, x.overdue, lpdNum(x.booked)]; });
  var out = {};
  LPD_TABS.forEach(function (k) { out[k] = { title: W.DB_TITLES[k], head: W.DB_HEADS[k].slice(), rows: T[k] }; });
  // Lead sources (the demo's columns): channel, leads, % of leads, unique people, booked or consulted, booking rate
  if (W.DX_SOURCES_HEAD) {
    out.sources = { title: W.DX_SOURCES_TAB, head: W.DX_SOURCES_HEAD.slice(), rows: ((d.tables && d.tables.sources) || []).map(function (x) {
      return [W.DB_CH[x.key] || x.key, x.n, lpdPct(x.n, total), x.people, lpdNum(x.booked), x.rate == null ? '—' : x.rate + '%'];
    }) };
  }
  return out;
}
/** One CSV cell: quoted when it holds a comma, a quote or a line break; a leading = + - @ is made harmless. */
function lpdCell(v) {
  var t = String(v == null ? '' : v);
  if (/^[=+@-]/.test(t) && !/^-?[0-9]+([.][0-9]+)?%?$/.test(t)) t = String.fromCharCode(39) + t;   // only a plain number keeps its sign
  var nl = t.indexOf(String.fromCharCode(10)) >= 0 || t.indexOf(String.fromCharCode(13)) >= 0;
  return /[",]/.test(t) || nl ? '"' + t.replace(/"/g, '""') + '"' : t;
}
function lpdCsv(rows) { return rows.map(function (r) { return r.map(lpdCell).join(','); }).join(String.fromCharCode(13, 10)); }
function lpdStamp(r) { return r.from + '_to_' + r.to; }
/** The full report (all four tables, one file), as the demo's: title, dates, leads received, then each table. */
function lpdFullRows(d, W, CAT) {
  var T = lpdTables(d, W, CAT), parts = [[W.DB_REPORT_HEAD], [W.DB_DATES, lpdRangeLabel(d.range)], [W.DB_LEADS_RECEIVED, d.tiles.newLeads.n], []];
  lpdTabsOf(W).forEach(function (k) { parts.push([T[k].title]); parts.push(T[k].head); T[k].rows.forEach(function (r) { parts.push(r); }); parts.push([]); });
  return parts;
}
/** The 'vs previous' line of New leads: arrow, size, words. */
function lpdDelta(t, days, W) {
  var dl = t.delta, cls = dl > 0 ? 'up' : dl < 0 ? 'dn' : '';
  return '<span class="' + cls + '">' + (dl > 0 ? '▲' : dl < 0 ? '▼' : '=') + ' ' + Math.abs(dl) + '</span> ' + lpxEsc(W.DB_VS_PREV + ' ' + days + ' ' + W.DB_DAYS);
}

// ── The view at run time (browser only) ──────────────────────────────────────

/* global document, window, fetch, getKey, encodeURIComponent, setTimeout, URL, Blob, LPX, LPX_CONSULT_LINK, LPX_MONTHS, lpxEl, lpxEsc, lpxDayWords, lpxMonthWords, lpxMonthList, lpxRender, lpxStore, lpxLapsed, lpkSetMode */
/** A clickable number: remembered under a short key (the demo's dk), opened by lpdGo. */
function lpdKey(ids, label) { var D = LPX.dash, k = 'k' + D.n++; D.keys[k] = { ids: ids || [], label: label }; return k; }
function lpdTile(id, v, sub, tip, opts) {
  var W = LPX.W, t = LPD_TILE[id], l = W.DB_TILES[id];
  var inner = '<span class="lpd-ic" aria-hidden="true">' + t[0] + '</span><span class="lpd-l">' + lpxEsc(l) + '</span><span class="lpd-v">' + lpxEsc(v) + '</span><span class="lpd-s">' + sub + '</span>';
  var aria = ' aria-label="' + lpxEsc(l + ': ' + v + '. ' + tip + (opts.href ? '' : ' ' + W.DB_OPEN_THESE)) + '" title="' + lpxEsc(tip) + '"';
  if (opts.href) return '<a class="lpd-kpi" style="--c:' + t[1] + '" href="' + lpxEsc(opts.href) + '"' + aria + '>' + inner + '</a>';
  return '<button type="button" class="lpd-kpi" style="--c:' + t[1] + '" data-lpdgo="' + opts.key + '"' + aria + '>' + inner + '</button>';
}
function lpdTiles(d, name) {
  var W = LPX.W, T = d.tiles, known = d.known, nt = known ? '' : W.NOT_COUNTED_TIP;
  var rate = T.rate.pct == null ? '—' : T.rate.pct + '%';
  return '<h2 class="lpd-sr">' + lpxEsc(W.DB_KEY) + '</h2><div class="lpd-kpis">'
    + lpdTile('newLeads', String(T.newLeads.n), lpdDelta(T.newLeads, d.range.days, W), W.DB_TIP_NEW, { key: lpdKey(T.newLeads.ids, W.DB_TILES.newLeads + ' · ' + name) })
    + lpdTile('review', String(T.review.n), lpxEsc(W.DB_SUB_REVIEW), W.DB_TIP_REVIEW, { key: lpdKey(T.review.ids, W.DB_TILES.review + ' · ' + name) })
    + lpdTile('urgent', String(T.urgent.n), lpxEsc(W.DB_SUB_URGENT), W.DB_TIP_URGENT, { key: lpdKey(T.urgent.ids, W.DB_TILES.urgent + ' · ' + name) })
    + lpdTile('booked', lpdNum(T.booked.n), lpxEsc(W.DB_SUB_BOOKED), nt || W.BOOKED_TIP, { href: LPX_CONSULT_LINK + 'booked' })
    + lpdTile('consulted', lpdNum(T.consulted.n), lpxEsc(W.DB_SUB_CONSULTED), nt || W.CONSULTED_TIP, { href: LPX_CONSULT_LINK + 'consulted' })
    + lpdTile('rate', rate, lpxEsc(lpdNum(T.rate.num) + ' ' + W.DB_OF + ' ' + T.rate.den + ' ' + W.DB_LEADS), nt || W.DB_RATE_TIP, { href: LPX_CONSULT_LINK + 'booked' })
    + '</div><p class="lpx-sub lpd-note">' + lpxEsc(W.DB_COUNT_NOTE) + '</p>';
}
function lpdTrend(d) {
  var W = LPX.W, t = d.trend, b = t.buckets, unit = t.unit;
  var twoYears = b.length > 0 && b[0].start.slice(0, 4) !== b[b.length - 1].start.slice(0, 4);
  var max = 1;
  b.forEach(function (x) { if (x.n > max) max = x.n; });
  var Wd = 640, H = 210, P = 28, bw = (Wd - P) / Math.max(1, b.length), every = Math.ceil(b.length / 8) || 1;
  var ticks = [0, Math.ceil(max / 2), max];
  var peak = t.peak ? lpdBucketLabel(t.peak.start, unit, twoYears) : '—';
  var svg = ticks.map(function (v) { var y = H - (v / max) * (H - 16); return '<line x1="' + P + '" x2="' + Wd + '" y1="' + y + '" y2="' + y + '" class="lpd-gl"/><text x="' + (P - 6) + '" y="' + (y + 4) + '" text-anchor="end" class="lpd-ax">' + v + '</text>'; }).join('')
    + b.map(function (x, i) {
      var h = (x.n / max) * (H - 16), xx = P + i * bw + bw * 0.15, lab = lpdBucketLabel(x.start, unit, twoYears);
      return '<rect class="lpd-tb" x="' + xx.toFixed(1) + '" y="' + (H - h).toFixed(1) + '" width="' + (bw * 0.7).toFixed(1) + '" height="' + Math.max(h, x.n ? 2 : 0).toFixed(1) + '" rx="3" data-lpdgo="' + lpdKey(x.ids, W.DB_RECEIVED + ' ' + lab) + '"><title>' + lpxEsc(lab + ': ' + x.n) + '</title></rect>'
        + (i % every === 0 ? '<text x="' + (xx + bw * 0.35).toFixed(1) + '" y="' + (H + 16) + '" text-anchor="middle" class="lpd-ax">' + lpxEsc(lab) + '</text>' : '');
    }).join('');
  var rows = b.map(function (x) { return '<tr class="lpx-static"><td>' + lpxEsc(lpdBucketLabel(x.start, unit, twoYears)) + '</td><td class="num">' + x.n + '</td></tr>'; }).join('');
  return '<section class="lpd-card"><div class="lpd-head"><h2>' + lpxEsc(W.DB_TREND) + '</h2><span class="lpx-sub">' + lpxEsc(W.DB_PER + ' ' + W.DB_UNITS[unit] + ' · ' + W.DB_PEAK + ' ' + (t.peak ? t.peak.n : 0) + ' (' + peak + ')') + '</span></div>'
    + '<svg class="lpd-trend" viewBox="0 0 ' + Wd + ' ' + (H + 24) + '" role="img" aria-label="' + lpxEsc(W.DB_TREND + ', ' + lpdRangeLabel(d.range)) + '">' + svg + '</svg>'
    + '<details class="lpd-dt"><summary>' + lpxEsc(W.DB_SHOW_TABLE) + '</summary><div class="lpd-tw"><table><thead><tr><th>' + lpxEsc(W.DB_UNIT_HEAD[unit]) + '</th><th class="num">' + lpxEsc(W.DB_HEADS.stages[1]) + '</th></tr></thead><tbody>' + rows + '</tbody></table></div></details></section>';
}
function lpdFunnel(d) {
  var W = LPX.W, S = d.stages, max = 1, name = lpdRangeName(LPX.dash.range, W);
  S.rows.forEach(function (x) { if (x.n > max) max = x.n; });
  if (S.booked != null && S.booked > max) max = S.booked;
  var li = S.rows.map(function (x) {
    var word = W.STAGES[x.key] || W.OTHER_STAGE;
    return '<li><button type="button" class="st-' + lpxEsc(x.key) + '" data-lpdgo="' + lpdKey(x.ids, word + ' · ' + name) + '" aria-label="' + lpxEsc(word + ': ' + x.n + ', ' + lpdPct(x.n, S.open)) + '"><span class="lpd-fl">' + lpxEsc(word) + '</span><span class="lpd-ft"><span style="width:' + (x.n / max * 100).toFixed(1) + '%"></span></span><b>' + x.n + '</b><span class="lpd-fp">' + lpdPct(x.n, S.open) + '</span></button></li>';
  });
  [['booked', W.BOOKED, S.booked, W.BOOKED_TIP], ['consulted', W.CONSULTED, S.consulted, W.CONSULTED_TIP]].forEach(function (x) {
    var tip = d.known ? x[3] : W.NOT_COUNTED_TIP;
    li.push('<li><a class="st-' + x[0] + '" href="' + LPX_CONSULT_LINK + x[0] + '" title="' + lpxEsc(tip) + '"><span class="lpd-fl">' + lpxEsc(x[1]) + '</span><span class="lpd-ft"><span style="width:' + ((x[2] || 0) / max * 100).toFixed(1) + '%"></span></span><b>' + lpdNum(x[2]) + '</b><span class="lpd-fp"></span></a></li>');
  });
  return '<section class="lpd-card"><div class="lpd-head"><h2>' + lpxEsc(W.DB_STAGE) + '</h2><span class="lpx-sub">' + lpxEsc(W.DB_WHERE + ' ' + S.open + ' ' + W.DB_ARE_NOW) + '</span></div>'
    + '<ul class="lpd-funnel">' + li.join('') + '</ul><p class="lpx-sub lpd-note">' + lpxEsc(W.DB_STAGE_NOTE) + '</p></section>';
}
function lpdSources(d) {
  var W = LPX.W, g = d.sources.rows, total = d.tiles.newLeads.n;
  var head = '<div class="lpd-head"><h2>' + lpxEsc(W.DB_SOURCES) + '</h2>' + (g.length ? '<span class="lpx-sub">' + lpxEsc(W.DB_TOP) + ' <b style="color:' + LPD_CH_C[g[0].key] + '">' + lpxEsc(W.DB_CH[g[0].key]) + '</b> (' + lpdPct(g[0].n, total) + ') · ' + lpxEsc(W.DB_REFERRALS) + ' ' + lpdPct(d.sources.referrals, total) + '</span>' : '') + '</div>';
  if (!total) return '<section class="lpd-card lpd-src">' + head + '<p class="lpx-muted">' + lpxEsc(W.DB_NO_LEADS) + '</p></section>';
  var off = 25, gap = g.length > 1 ? 0.6 : 0, keys = [];
  var slices = g.map(function (x) {
    var k = lpdKey(x.ids, W.DB_SOURCE + ' ' + W.DB_CH[x.key]); keys.push(k);
    var p = x.n / total * 100, len = Math.max(0, p - gap);
    var c = '<circle class="lpd-slice" r="15.915" cx="21" cy="21" fill="none" stroke="' + LPD_CH_C[x.key] + '" stroke-width="5.4" stroke-dasharray="' + len.toFixed(3) + ' ' + (100 - len).toFixed(3) + '" stroke-dashoffset="' + off.toFixed(3) + '" data-lpdgo="' + k + '" tabindex="0" role="button" aria-label="' + lpxEsc(W.DB_CH[x.key] + ': ' + x.n + ' (' + lpdPct(x.n, total) + ')') + '"><title>' + lpxEsc(W.DB_CH[x.key] + ': ' + x.n + ' · ' + lpdPct(x.n, total)) + '</title></circle>';
    off -= p;
    return c;
  }).join('');
  var svg = '<svg class="lpd-donut" viewBox="0 0 42 42" width="200" height="200" role="img" aria-label="' + lpxEsc(W.DB_SOURCES) + '"><circle r="15.915" cx="21" cy="21" fill="none" stroke="#efede7" stroke-width="5.4"/>' + slices + '<text x="21" y="20.2" text-anchor="middle" class="lpd-dv">' + total + '</text><text x="21" y="25" text-anchor="middle" class="lpd-dl">' + lpxEsc(W.DB_LEADS) + '</text></svg>';
  var legend = '<ul class="lpd-legend">' + g.map(function (x, i) {
    var sub = Object.keys(x.sub || {}).map(function (s) { return s + ' ' + x.sub[s]; }).join(' · ');
    return '<li><button type="button" data-lpdgo="' + keys[i] + '"><span class="lpd-sw" style="background:' + LPD_CH_C[x.key] + '"></span><span class="lpd-ln">' + lpxEsc(W.DB_CH[x.key]) + (sub ? '<small>' + lpxEsc(sub) + '</small>' : '') + '</span><span class="lpd-lb"><span style="width:' + (x.n / total * 100).toFixed(1) + '%;background:' + LPD_CH_C[x.key] + '"></span></span><b>' + x.n + '</b><span class="lpd-lp">' + lpdPct(x.n, total) + '</span></button></li>';
  }).join('') + '</ul>';
  return '<section class="lpd-card lpd-src">' + head + '<div class="lpd-dwrap">' + svg + legend + '</div></section>';
}
function lpdQual(d) {
  var W = LPX.W, total = d.tiles.newLeads.n, name = lpdRangeName(LPX.dash.range, W);
  var word = function (k) { return LPX.CAT[k] || (k === 'closed' ? W.CLOSED : W.NOT_WANTED); };
  var stack = d.qual.map(function (x) { return x.n ? '<span style="flex:' + x.n + ';background:' + LPD_Q_C[x.key] + '"></span>' : ''; }).join('');
  var li = d.qual.map(function (x) {
    return '<li><button type="button" data-lpdgo="' + lpdKey(x.ids, word(x.key) + ' · ' + name) + '" aria-label="' + lpxEsc(word(x.key) + ': ' + x.n + ', ' + lpdPct(x.n, total)) + '"><span class="lpd-sw" style="background:' + LPD_Q_C[x.key] + '"></span><span class="lpx-pill cat cat-' + lpxEsc(x.key) + '"><i aria-hidden="true">' + (LPX_CAT_ICON[x.key] || '◌') + '</i>' + lpxEsc(word(x.key)) + '</span><b>' + x.n + '</b><span class="lpd-fp">' + lpdPct(x.n, total) + '</span></button></li>';
  }).join('');
  return '<section class="lpd-card"><div class="lpd-head"><h2>' + lpxEsc(W.DB_QUAL) + '</h2><span class="lpx-sub">' + lpxEsc(W.DB_QUAL_NOTE) + '</span></div>'
    + '<div class="lpd-qstack" aria-hidden="true">' + stack + '</div><ul class="lpd-qlist">' + li + '</ul></section>';
}
function lpdReports(d) {
  var W = LPX.W, D = LPX.dash, T = lpdTables(d, W, LPX.CAT), cur = T[D.tab] || T.stages;
  var tabs = lpdTabsOf(W).map(function (k) { var on = D.tab === k; return '<button type="button" role="tab" class="' + (on ? 'on' : '') + '" aria-selected="' + (on ? 'true' : 'false') + '" tabindex="' + (on ? '0' : '-1') + '" data-lpdtab="' + k + '">' + lpxEsc(k === 'sources' ? W.DX_SOURCES_TAB : W.DB_TABS[k]) + '</button>'; }).join('');
  var body = cur.rows.length ? cur.rows.map(function (r) { return '<tr class="lpx-static">' + r.map(function (v, i) { return i ? '<td class="num">' + lpxEsc(v) + '</td>' : '<th scope="row">' + lpxEsc(v) + '</th>'; }).join('') + '</tr>'; }).join('')
    : '<tr class="lpx-static"><td colspan="' + cur.head.length + '" class="lpx-muted">' + lpxEsc(W.DB_NO_DATA) + '</td></tr>';
  return '<section class="lpd-card lpd-reports"><div class="lpd-rhead"><div><h2>' + lpxEsc(W.DB_REPORTS) + '</h2><p class="lpx-sub">' + lpxEsc(lpdRangeName(D.range, W) + ' · ' + lpdRangeLabel(d.range) + ' · ' + d.tiles.newLeads.n + ' ' + W.DB_LEADS) + '</p></div>'
    + '<span class="lpd-row"><button type="button" class="lpx-btn sm" id="lpd-csv">' + lpxEsc(W.DB_TABLE_CSV) + '</button><button type="button" class="lpx-btn sm" id="lpd-print">' + lpxEsc(W.DB_PRINT) + '</button></span></div>'
    + '<div class="lpd-tabs" role="tablist" aria-label="' + lpxEsc(W.DB_REPORTS) + '">' + tabs + '</div>'
    + '<div class="lpd-tw" role="tabpanel"><table><thead><tr>' + cur.head.map(function (h, i) { return '<th scope="col"' + (i ? ' class="num"' : '') + '>' + lpxEsc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' + body + '</tbody></table></div></section>';
}
function lpdDateBar(d) {
  var W = LPX.W, R = LPX.dash.range, r = d.range, n = d.tiles.newLeads.n;
  var seg = ['month', 'last', 'last3', 'ytd', 'all'].map(function (k) { var on = R.p === k; return '<button type="button" class="lpx-rb' + (on ? ' on' : '') + '" data-lpdr="' + k + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + lpxEsc(W.RANGES[k]) + '</button>'; }).join('');
  var months = lpxMonthList(d.today).map(function (m) { return '<option value="' + m + '"' + (R.p === 'pick' && R.month === m ? ' selected' : '') + '>' + lpxEsc(lpxMonthWords(m)) + '</option>'; }).join('');
  return '<div class="lpd-datebar" role="group" aria-label="' + lpxEsc(W.DATE_RANGE) + '"><div class="lpx-seg" role="group" aria-label="' + lpxEsc(W.DATE_RANGE) + '">' + seg + '</div>'
    + '<label class="lpx-dbf">' + lpxEsc(W.MONTH) + ' <select id="lpd-month"><option value="">' + lpxEsc(W.PICK_MONTH) + '</option>' + months + '</select></label>'
    + '<label class="lpx-dbf">' + lpxEsc(W.START) + ' <input type="date" id="lpd-start" value="' + lpxEsc(r.from) + '" max="' + lpxEsc(d.today) + '"></label>'
    + '<label class="lpx-dbf">' + lpxEsc(W.END) + ' <input type="date" id="lpd-end" value="' + lpxEsc(r.to) + '" max="' + lpxEsc(d.today) + '"></label>'
    + '<p class="lpx-count" aria-live="polite"><b>' + n + '</b> ' + lpxEsc((n === 1 ? W.DB_RECEIVED_ONE : W.DB_RECEIVED_MANY) + ' · ' + lpdRangeName(R, W) + ' · ' + lpdRangeLabel(r)) + '</p></div>';
}
function lpdRender() {
  var W = LPX.W, D = LPX.dash, d = D.data, box = lpxEl('lpd-body');
  if (!d || !box) return;
  D.keys = {}; D.n = 0;
  var name = lpdRangeName(D.range, W);
  box.innerHTML = lpdDateBar(d) + '<div id="lpd-say" class="lpx-msg" role="status" aria-live="polite">' + lpxEsc(D.say || '') + '</div>'
    + lpdTiles(d, name)
    + '<div class="lpd-grid">' + lpdTrend(d) + lpdFunnel(d) + '</div>'
    + '<div class="lpd-grid">' + lpdSources(d) + lpdQual(d) + '</div>'
    + lpdReports(d);
  D.say = '';
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpdgo]'), function (b) {
    b.onclick = function () { lpdGo(b.getAttribute('data-lpdgo')); };
    b.onkeydown = function (e) { if (e && (e.key === 'Enter' || e.key === ' ') && b.tagName !== 'BUTTON') { if (e.preventDefault) e.preventDefault(); lpdGo(b.getAttribute('data-lpdgo')); } };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpdr]'), function (b) {
    b.onclick = function () { D.range = { p: b.getAttribute('data-lpdr'), month: '', start: '', end: '' }; lpdLoad(); };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpdtab]'), function (b) {
    b.onclick = function () { D.tab = b.getAttribute('data-lpdtab'); lpdRender(); };
  });
  lpxEl('lpd-month').onchange = function () { var v = lpxEl('lpd-month').value; if (v) { D.range = { p: 'pick', month: v, start: '', end: '' }; lpdLoad(); } };
  var custom = function (which) {
    return function () {
      var s = which === 'start' ? lpxEl('lpd-start').value || d.range.from : d.range.from;
      var e = which === 'end' ? lpxEl('lpd-end').value || d.range.to : d.range.to;
      if (s && e && s > e) { var t = s; s = e; e = t; D.say = W.DB_SWAPPED; }
      D.range = { p: 'custom', month: '', start: s, end: e };
      lpdLoad();
    };
  };
  lpxEl('lpd-start').onchange = custom('start');
  lpxEl('lpd-end').onchange = custom('end');
  lpxEl('lpd-csv').onclick = function () { var T = lpdTables(d, W, LPX.CAT)[D.tab]; lpdDownload(W.DB_FILE + ' ' + T.title + ' ' + lpdStamp(d.range) + '.csv', lpdCsv([T.head].concat(T.rows))); };
  lpxEl('lpd-print').onclick = function () { window.print(); };
}
/** Save a CSV made from the numbers on the page (no server call). */
function lpdDownload(name, text) {
  try {
    var url = URL.createObjectURL(new Blob([String.fromCharCode(65279) + text], { type: 'text/csv;charset=utf-8' }));
    var a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  } catch (e) { /* an old browser: nothing saved */ }
}
function lpdLoad() {
  var W = LPX.W, D = LPX.dash;
  if (LPX.lapsed) return;
  var key = getKey(); if (!key) return;
  var R = D.range, mine = ++D.seq;
  var q = 'p=' + encodeURIComponent(R.p) + (R.month ? '&month=' + encodeURIComponent(R.month) : '') + (R.start ? '&start=' + encodeURIComponent(R.start) : '') + (R.end ? '&end=' + encodeURIComponent(R.end) : '');
  var msg = lpxEl('lpd-msg');
  msg.innerHTML = lpxEsc(W.LOADING);
  fetch('/api/leads-portal/dash?' + q, { credentials: 'same-origin', headers: { 'X-Api-Key': key } })
    .then(function (r) {
      if (r.status === 404) { lpxLapsed(); throw new Error('x'); }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (d) {
      if (mine !== D.seq) return;
      D.data = d; msg.innerHTML = '';
      lpdRender();
    })
    .catch(function (e) {
      if (mine !== D.seq) return;
      if (e && e.message === 'x') { msg.innerHTML = ''; return; }
      msg.innerHTML = lpxEsc(W.FAILED) + ' <button type="button" class="lpx-link" id="lpd-retry">' + lpxEsc(W.TRY_AGAIN) + '</button>';
      var b = lpxEl('lpd-retry'); if (b) b.onclick = lpdLoad;
    });
}
/** A number was clicked: the Leads table on exactly those leads (drill-down chip), every other filter cleared (demo goBoard). */
function lpdGo(k) {
  var D = LPX.dash, x = D.keys[k];
  if (!x) return;
  var set = {};
  x.ids.forEach(function (id) { set[String(id)] = true; });
  LPX.drill = { ids: x.ids.slice(), set: set, label: x.label };
  var S = LPX.st;
  S.tab = 'all'; S.f = { category: '', stage: '', source: '', owner: '', service: '' }; S.page = 1;
  LPX.q = ''; LPX.qIds = []; LPX.ticks = {};
  var se = lpxEl('lpx-search'); if (se) se.value = '';
  lpdSet(false);
  lpkSetMode(false, true);   // the table (the remembered Table / Board choice is left as it was)
  lpxStore();
  if (LPX.data) lpxRender();
  if (window.scrollTo) window.scrollTo(0, 0);
}
/** Dashboard on / off. Off is followed by the Table or Board button's own work (lpkSetMode). */
function lpdSet(on) {
  var D = LPX.dash, was = D.on;
  // one shared date range (demo pages-dash.js:4): the table's choice opens the Dashboard (its own Last 3 months until a
  // date is chosen on the table); leaving the Dashboard takes its range back to the table. Never stored.
  if (on && !was && LPX.rangeTouched) D.range = lpxRangeCopy(LPX.range);
  if (!on && was && D.seen) lpxUseRange(D.range);
  if (on) D.seen = true;
  D.on = !!on;
  lpxEl('lpx-listview').style.display = D.on ? 'none' : '';
  lpxEl('lpd').style.display = D.on ? '' : 'none';
  lpxEl('lpx-export').style.display = D.on ? 'none' : '';
  var b = lpxEl('lpd-btn');
  b.className = 'lpx-btn' + (D.on ? ' on' : '');
  b.setAttribute('aria-pressed', D.on ? 'true' : 'false');
  if (!D.on) return;
  ['lpk-table', 'lpk-board-btn'].forEach(function (id) { var x = lpxEl(id); x.className = 'lpx-btn'; x.setAttribute('aria-pressed', 'false'); });
  LPX.ticks = {};
  if (D.data) lpdRender();
  lpdLoad();
}
function lpdStart() {
  var W = LPX.W;
  LPX.dash = { on: false, range: { p: 'last3', month: '', start: '', end: '' }, data: null, tab: lpdTabsOf(W)[0], seq: 0, keys: {}, n: 0, say: '' };
  var tb = lpxEl('lpk-table'), bb = lpxEl('lpk-board-btn'), t0 = tb.onclick, b0 = bb.onclick;
  tb.onclick = function () { lpdSet(false); if (t0) t0(); };
  bb.onclick = function () { lpdSet(false); if (b0) b0(); };
  lpxEl('lpd-btn').onclick = function () { lpdSet(true); };
  // "Lead list" (the demo's dlLeads): the existing Excel export, on the leads received in the dashboard's dates
  var ll = lpxEl('lpd-list');
  if (ll) ll.onclick = function () {
    var d = LPX.dash.data; if (!d) return;
    var ids = lpxRows().filter(function (r) { return !r.test && lpxInRange(r.createdDay, { from: d.range.from, to: d.range.to }); }).map(function (r) { return String(r.id); });
    lpxExport(ids);
  };
  lpxEl('lpd-full').onclick = function () {
    var d = LPX.dash.data; if (!d) return;
    lpdDownload(W.DB_FILE_FULL + ' ' + lpdStamp(d.range) + '.csv', lpdCsv(lpdFullRows(d, W, LPX.CAT)));
  };
}

const PURE = [lpdPct, lpdNum, lpdRangeName, lpdRangeLabel, lpdBucketLabel, lpdTabsOf, lpdTables, lpdCell, lpdCsv, lpdStamp, lpdFullRows, lpdDelta];
const RUNTIME = [lpdKey, lpdTile, lpdTiles, lpdTrend, lpdFunnel, lpdSources, lpdQual, lpdReports, lpdDateBar, lpdRender, lpdDownload, lpdLoad, lpdGo, lpdSet, lpdStart];
const LPD_FUNCTIONS = PURE.concat(RUNTIME);

/** The dashboard script (after the lpx and lpk scripts: it uses LPX, their helpers and lpkSetMode). */
function buildLpdScript() {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return 'var LPD_CH_C=' + json(LPD_CH_C) + ', LPD_Q_C=' + json(LPD_Q_C) + ', LPD_TILE=' + json(LPD_TILE) + ', LPD_TABS=' + json(LPD_TABS) + ';\n'
    + LPD_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}

/** The view's box (after the list view); e = the page's HTML escaper. The header holds the demo's two buttons. */
function lpdHtml(e, W) {
  return `<section id="lpd" class="lpd" style="display:none" aria-label="${e(W.DB_VIEW)}">
    <div class="lpd-title"><div><h2>${e(W.DB_VIEW)}</h2><p class="lpx-lede">${e(W.DB_LEDE)}</p></div>
      <span class="lpx-acts">${W.DX_LEAD_LIST ? `<button type="button" class="lpx-btn" id="lpd-list" title="${e(W.EXPORT_LIMIT)}">${e(W.DX_LEAD_LIST)}</button>` : ''}<button type="button" class="lpx-btn primary" id="lpd-full">${e(W.DB_FULL)}</button></span></div>
    <div id="lpd-msg" class="lpx-msg" role="status" aria-live="polite"></div>
    <div id="lpd-body"></div>
  </section>`;
}

// The demo's dashboard look (app.css .dkpi / .dgrid / .trend / .funnel / .donut / .legend / .qstack / .reports), on this page only.
const LPD_CSS = `
  .lpd-title { display:flex; align-items:flex-end; gap:16px; flex-wrap:wrap; margin:4px 0 14px; }
  .lpd-title h2 { font-size:22px; font-weight:700; }
  .lpd-title .lpx-acts { margin-left:auto; }
  .lpd-datebar { display:flex; flex-wrap:wrap; gap:10px 14px; align-items:flex-end; background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:12px; padding:12px 14px; margin-bottom:14px; }
  .lpd-sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
  .lpd-kpis { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:12px; margin-bottom:6px; }
  .lpd-kpi { all:unset; box-sizing:border-box; cursor:pointer; background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:12px; padding:14px 16px; display:grid; grid-template-columns:auto 1fr; grid-template-areas:"ic l" "v v" "s s"; gap:4px 10px; align-items:center; border-top:4px solid var(--c); transition:transform .12s, box-shadow .12s; color:var(--lpx-ink); }
  .lpd-kpi:hover { transform:translateY(-2px); box-shadow:0 8px 20px rgba(0,0,0,.08); }
  .lpd-kpi:focus-visible { outline:3px solid var(--lpx-gold); outline-offset:2px; }
  .lpd-ic { grid-area:ic; width:28px; height:28px; border-radius:8px; display:grid; place-items:center; font-weight:700; font-size:13px; background:color-mix(in srgb, var(--c) 15%, transparent); color:var(--c); }
  .lpd-l { grid-area:l; font-weight:600; font-size:13.5px; color:var(--lpx-ink2); }
  .lpd-v { grid-area:v; font-size:32px; font-weight:700; line-height:1.1; font-variant-numeric:tabular-nums; margin-top:4px; }
  .lpd-s { grid-area:s; font-size:12.5px; color:var(--lpx-muted); }
  .lpd-s .up { color:#067647; font-weight:600; } .lpd-s .dn { color:#b42318; font-weight:600; }
  .lpd-note { margin:0 0 14px; }
  .lpd-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; margin-bottom:14px; }
  .lpd-card { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:10px; padding:16px 18px; min-width:0; }
  .lpd-head { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  .lpd-card h2 { font-size:17px; }
  .lpd-trend { width:100%; height:auto; margin-top:10px; }
  .lpd-trend .lpd-gl { stroke:var(--lpx-line2); stroke-width:1; }
  .lpd-ax { font-size:11px; fill:var(--lpx-muted); }
  .lpd-tb { fill:#3b6fe0; cursor:pointer; transition:fill .12s; } .lpd-tb:hover { fill:#b8862b; }
  details.lpd-dt { margin-top:6px; } details.lpd-dt summary { cursor:pointer; font-size:13px; font-weight:600; color:#1d4ed8; padding:4px 0; }
  .lpd-tw { overflow:auto; }
  details.lpd-dt .lpd-tw { max-height:220px; margin-top:6px; border:1px solid var(--lpx-line); border-radius:10px; }
  .lpd-tw table { width:100%; border-collapse:separate; border-spacing:0; font-size:14px; }
  .lpd-tw th { position:sticky; top:0; background:var(--lpx-panel2); text-align:left; font-size:11.5px; font-weight:600; text-transform:uppercase; letter-spacing:.06em; color:var(--lpx-muted); padding:10px 12px; border-bottom:1px solid var(--lpx-line); white-space:nowrap; }
  .lpd-tw td, .lpd-tw tbody th { padding:9px 12px; border-bottom:1px solid var(--lpx-line2); }
  .lpd-tw tbody th { position:static; background:none; text-transform:none; letter-spacing:0; font-size:14px; color:var(--lpx-ink); font-weight:600; }
  .lpd-tw .num { text-align:right; font-variant-numeric:tabular-nums; }
  .lpd-funnel, .lpd-qlist, .lpd-legend { list-style:none; margin:10px 0 0; padding:0; display:flex; flex-direction:column; gap:3px; }
  .lpd-funnel button, .lpd-funnel a { all:unset; box-sizing:border-box; cursor:pointer; width:100%; display:grid; grid-template-columns:150px 1fr 34px 44px; gap:10px; align-items:center; padding:6px 8px; border-radius:8px; font-size:14px; color:var(--lpx-ink); }
  .lpd-funnel button:hover, .lpd-funnel a:hover, .lpd-qlist button:hover, .lpd-legend button:hover { background:var(--lpx-panel2); }
  .lpd-funnel button:focus-visible, .lpd-funnel a:focus-visible, .lpd-qlist button:focus-visible, .lpd-legend button:focus-visible { outline:3px solid var(--lpx-gold); }
  .lpd-fl { font-weight:600; } .lpd-ft { height:12px; border-radius:6px; background:var(--lpx-line2); overflow:hidden; } .lpd-ft span { display:block; height:100%; background:var(--sc); border-radius:6px; }
  .lpd-funnel b, .lpd-qlist b, .lpd-legend b { text-align:right; font-variant-numeric:tabular-nums; } .lpd-fp { text-align:right; color:var(--lpx-muted); font-size:13px; }
  .lpd-src { border-top:3px solid var(--lpx-gold); }
  .lpd-donut { flex:none; overflow:visible; }
  .lpd-slice { cursor:pointer; transition:stroke-width .15s, opacity .15s; }
  .lpd-donut:hover .lpd-slice { opacity:.55; } .lpd-donut .lpd-slice:hover, .lpd-donut .lpd-slice:focus { opacity:1; stroke-width:7; outline:none; }
  .lpd-dv { font-size:8px; font-weight:700; fill:var(--lpx-ink); } .lpd-dl { font-size:3px; font-weight:500; fill:var(--lpx-muted); text-transform:uppercase; letter-spacing:.15em; }
  .lpd-dwrap { display:flex; gap:28px; align-items:center; flex-wrap:wrap; margin-top:6px; }
  .lpd-legend { flex:1 1 320px; margin:0; gap:2px; }
  .lpd-legend button { all:unset; box-sizing:border-box; cursor:pointer; width:100%; display:grid; grid-template-columns:12px minmax(120px,1.2fr) minmax(60px,1fr) 34px 44px; gap:10px; align-items:center; padding:7px 8px; border-radius:8px; font-size:14px; color:var(--lpx-ink); }
  .lpd-sw { width:12px; height:12px; border-radius:4px; display:inline-block; flex:none; }
  .lpd-ln { font-weight:600; display:flex; flex-direction:column; line-height:1.25; } .lpd-ln small { font-weight:400; color:var(--lpx-muted); font-size:12px; }
  .lpd-lb { height:8px; border-radius:6px; background:var(--lpx-line2); overflow:hidden; } .lpd-lb span { display:block; height:100%; border-radius:6px; }
  .lpd-lp { text-align:right; color:var(--lpx-muted); font-variant-numeric:tabular-nums; font-size:13px; }
  .lpd-qstack { display:flex; height:16px; border-radius:8px; overflow:hidden; gap:2px; margin:12px 0 4px; background:var(--lpx-line2); }
  .lpd-qlist button { all:unset; box-sizing:border-box; cursor:pointer; width:100%; display:grid; grid-template-columns:12px 1fr 34px 40px; gap:10px; align-items:center; padding:6px 8px; border-radius:8px; }
  .lpd-qlist .lpx-pill { justify-self:start; }
  .lpd-reports { padding:0; margin-top:4px; }
  .lpd-rhead { display:flex; justify-content:space-between; align-items:flex-end; gap:12px; flex-wrap:wrap; padding:16px 18px 6px; }
  .lpd-rhead .lpx-sub { margin:2px 0 0; }
  .lpd-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .lpd-tabs { display:flex; gap:2px; border-bottom:1px solid var(--lpx-line); overflow-x:auto; padding:0 12px; }
  .lpd-tabs button { border:0; background:none; padding:10px 14px; font:inherit; font-weight:600; color:var(--lpx-muted); border-bottom:2px solid transparent; cursor:pointer; white-space:nowrap; font-size:14px; min-height:42px; }
  .lpd-tabs button.on { color:var(--lpx-ink); border-bottom-color:var(--lpx-gold); }
  .lpd-reports .lpd-tw th:first-child, .lpd-reports .lpd-tw td:first-child, .lpd-reports .lpd-tw tbody th { padding-left:18px; }
  @media print { .nav, .lpx-title, .lpd-title .lpx-acts, .lpd-datebar .lpx-seg, .lpd-datebar .lpx-dbf, .lpd-row, .lpx-banner { display:none !important; } .lpd-kpi { break-inside:avoid; } }
  /* the demo's own breakpoints (app.css:387-389): 3 tiles a row at 1240px, cards one a row at 1000px, phone at 860px */
  @media (max-width: 1240px) { .lpd-kpis { grid-template-columns:repeat(3,minmax(0,1fr)); } }
  @media (max-width: 1000px) { .lpd-grid { grid-template-columns:minmax(0,1fr); } }
  @media (max-width: 860px) {
    .lpd-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .lpd-datebar { display:block; padding:8px 10px; }
    .lpd-datebar > * { margin:4px 0; }
    .lpd-funnel button, .lpd-funnel a { grid-template-columns:110px 1fr 30px 40px; }
    .lpd-legend button { grid-template-columns:12px minmax(0,1fr) 34px 44px; } .lpd-lb { display:none; }
  }
`;

module.exports = { lpdTabsOf, buildLpdScript, LPD_FUNCTIONS, PURE, RUNTIME, LPD_CSS, lpdHtml, LPD_TABS, LPD_CH_C, LPD_Q_C, lpdPct, lpdNum, lpdRangeName, lpdBucketLabel, lpdTables, lpdCell, lpdCsv, lpdFullRows };
