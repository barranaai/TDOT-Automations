'use strict';

/**
 * The new Leads page's side panel (lpp*) and single classify pop-up (lc*) — LEADS_NEW_LOOK, build step 2.
 * Browser code written as real functions and sent with Function.prototype.toString (the same rules as leadsPortalUi:
 * no backtick, no dollar-brace, no backslash; no addEventListener('change'), no width read, no matchMedia). The phone
 * layout (full screen with Back) is CSS only.
 *
 * Every change goes to /api/leads-portal/... which checks the Monday sign-in. Nothing is stored in the browser.
 * The panel's contact details are held in memory only while the panel is open.
 */

// ── Pure helpers (also run in Node by the tests) ─────────────────────────────

/** The held sentence (approved 12-19): "Held for a safety review (<reasons>). Review it on the lead's own page. Nothing was changed." */
function lcHeldText(codes, W) {
  var words = (codes || []).map(function (c) { return lpxHeldWord(c, W); }).filter(Boolean);
  return W.HELD_A + words.join(', ') + W.HELD_B;
}
/** The line shown after a classify answer. */
function lcResultText(j, W, CAT, NEXT) {
  var code = j && j.code;
  if (code === 'changed') {
    var t = W.CL_DONE_A + (CAT[j.target] || '') + W.CL_DONE_B;
    var b = j.before || {};
    if (b.next || b.due) t += ' ' + W.CL_WAS + ' ' + [NEXT[b.next] || b.next || '', b.due ? W.CL_DUE + ' ' + lpxDayWords(b.due) : ''].filter(Boolean).join(', ') + '.';
    return t;
  }
  if (code === 'already') return W.ALREADY_A + (CAT[j.home] || CAT[j.target] || '') + W.ALREADY_B;
  if (code === 'held') return lcHeldText(j.heldWhy, W);
  if (code === 'outcome') return W.CL_OUTCOME_A + (CAT[j.home] || '') + W.CL_OUTCOME_B;
  var map = { closed: W.CL_CLOSED, 'not-open': W.CL_NOT_OPEN, stale: W.CL_STALE, busy: W.CL_BUSY, unread: W.CL_UNREAD, 'too-long': W.CL_TOO_LONG,
    unconfirmed: W.CL_UNCONFIRMED, gone: W.CL_GONE, 'too-short': W.CL_REASON_SHORT, blocked: W.BD_BLOCKED };
  return map[code] || (j && j.error) || W.CL_FAILED;
}
/** The reason as it will be stored: runs of white space as one space, trimmed. */
function lcReasonClean(t) {
  var x = String(t == null ? '' : t);
  [9, 10, 11, 12, 13].forEach(function (c) { x = x.split(String.fromCharCode(c)).join(' '); });
  return x.replace(/[ ]+/g, ' ').trim();
}
/** Can the pop-up save this row? '' = yes, else the sentence that stops it (shown instead of Save). */
function lcBlock(row, W, CAT) {
  if (row.home === 'closed') return W.CL_CLOSED;
  if (row.home === 'not-wanted') return W.CL_NOT_OPEN;
  if (row.heldBy === 'review') return lcHeldText(row.heldWhy, W);
  if (row.heldBy === 'outcome') return W.CL_OUTCOME_A + (CAT[row.home] || '') + W.CL_OUTCOME_B;
  if (row.heldBy === 'unread') return W.CL_UNREAD;
  return '';
}
/** The match line's words. */
function lppMatchWords(m, W) {
  return (W.MATCH_TYPES[m.type] || '') + ' · ' + (W.MATCH_BY[m.by] || '');
}

// ── The page at run time (browser only) ──────────────────────────────────────

/* global document, window, fetch, getKey, LPX */
function lppEl(id) { return document.getElementById(id); }
function lppCan() { var me = LPX.data && LPX.data.me; return !!(me && me.signedIn); }
function lppRowOf(id) { var rows = (LPX.data && LPX.data.leads) || []; for (var i = 0; i < rows.length; i++) if (String(rows[i].id) === String(id)) return rows[i]; return null; }
function lppFetch(url, body) {
  var key = getKey();
  var o = { credentials: 'same-origin', headers: { 'X-Api-Key': key } };
  if (body) { o.method = 'POST'; o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  return fetch(url, o).then(function (r) {
    if (r.status === 404) { lpxLapsed(); return { status: 404, j: {} }; }
    return r.json().then(function (j) { return { status: r.status, j: j || {} }; }, function () { return { status: r.status, j: {} }; });
  });
}
function lppOpen(id) {
  var W = LPX.W;
  if (LPX.panelId !== String(id)) LPX.panelTab = 'overview';   // a new lead opens on its first tab; a redraw after a save keeps the tab
  LPX.panelId = String(id); LPX.panel = null;
  var box = lppEl('lpp');
  box.style.display = '';
  box.className = 'lpp open';
  var sc = lppEl('lpp-scrim'); if (sc) { sc.style.display = ''; sc.onclick = lppClose; }
  lppEl('lpp-body').innerHTML = '<div class="lpx-msg">' + lpxEsc(W.LOADING) + '</div>';
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(id)).then(function (a) {
    if (LPX.panelId !== String(id)) return;
    if (a.status === 404) { lppClose(); return; }
    if (a.status !== 200) { lppEl('lpp-body').innerHTML = '<div class="lpx-msg">' + lpxEsc(a.status === 409 ? W.PANEL_GONE : W.PANEL_FAILED) + '</div>' + lppHeadButtons(); lppBind(); return; }
    LPX.panel = a.j; if (a.j.lead && a.j.lead.contact) { var C0 = a.j.lead.contact; LPX.panel.was = { fullName: C0.fullName, email: C0.email, phone: C0.phone, sourceChannel: C0.sourceChannel, caseTypeInterest: C0.caseTypeInterest, referredBy: C0.referredBy, preferredContact: C0.preferredContact }; } lppDraw();
  }).catch(function () { lppEl('lpp-body').innerHTML = '<div class="lpx-msg">' + lpxEsc(W.PANEL_FAILED) + '</div>' + lppHeadButtons(); lppBind(); });
}
function lppClose() {
  LPX.panelId = ''; LPX.panel = null;
  var box = lppEl('lpp'); box.style.display = 'none'; box.className = 'lpp';
  var sc = lppEl('lpp-scrim'); if (sc) sc.style.display = 'none';
  lppEl('lpp-body').innerHTML = '';
}
function lppHeadButtons() {
  var W = LPX.W;
  return '<div class="lpp-top"><button type="button" class="lpx-btn sm lpp-close" id="lpp-close" aria-label="' + lpxEsc(W.CLOSE_PANEL) + '"><span class="lpp-x">' + lpxEsc(W.DM_CLOSE_X) + '</span><span class="lpp-back">‹ ' + lpxEsc(W.PANEL_BACK) + '</span></button></div>';
}
function lppKv(label, value) { return value ? '<div class="lpp-kv"><span>' + lpxEsc(label) + '</span><b>' + lpxEsc(value) + '</b></div>' : ''; }
function lppSec(title, inner) { return inner ? '<section class="lpp-sec"><h3>' + lpxEsc(title) + '</h3>' + inner + '</section>' : ''; }
function lppDay(d) { return d && d !== '?' ? lpxDayWords(d) : (d === '?' ? '—' : ''); }
/** The demo's dur(): minutes, hours (one decimal) under 48 h, else days (one decimal). PURE. */
function lppDur(ms, W) {
  if (ms == null || !(ms >= 0)) return '—';
  var h = ms / 3600000;
  if (h < 1) return Math.max(1, Math.round(ms / 60000)) + ' ' + W.DX_DUR.min;
  if (h < 48) return (Math.round(h * 10) / 10) + ' ' + W.DX_DUR.h;
  return (Math.round(h / 24 * 10) / 10) + ' ' + W.DX_DUR.days;
}
/** The demo's header line: email · phone · country (in/outside Canada) · prefers X · contact since <day>. PURE. */
function lppHeadLine(L, W) {
  var C = L.contact, F = L.facts || {}, X = L.demo || {}, line = [];
  if (C) { line.push(C.email || W.DM_NO_EMAIL); line.push(C.phone || W.DM_NO_PHONE); }
  var where = X.inCanada === 'yes' ? W.DX_IN_CANADA : X.inCanada === 'no' ? W.DX_OUTSIDE : '';
  if (F.country || where) line.push([F.country, where].filter(Boolean).join(' '));
  if (X.preferred) line.push(W.DX_PREFERS + ' ' + X.preferred);
  if (L.createdDay) line.push(W.DX_SINCE + ' ' + lpxDayWords(L.createdDay));
  return line.join(' · ');
}
/** The demo's five journey steps (Enquiry, Team assessment, Consultation, Follow-up, Signed retainer). PURE. */
function lppSteps(X, W, catWord) {
  return (X.steps || []).map(function (s) {
    var sub = '';
    if (s.key === 'enquiry') sub = (s.source || W.DX_SOURCE_NONE) + (s.day ? ' · ' + lpxDayWords(s.day) : '');
    else if (s.key === 'assessment') sub = s.done ? [catWord(s.cat), s.day ? lpxDayWords(s.day) : ''].filter(Boolean).join(' · ') : W.DX_NOT_REVIEWED;
    else if (s.key === 'consultation') sub = s.state === 'held' ? W.DX_ATTENDED + (s.day ? ' · ' + lpxDayWords(s.day) : '') : s.state === 'booked' ? W.DX_BOOKED_NOT_ATT : W.DX_NONE_YET;
    else if (s.key === 'followup') sub = s.outcome || '—';
    else if (s.key === 'retainer') sub = s.state === 'signed' ? (s.day ? lpxDayWords(s.day) : W.DX_SIGNED) : s.state === 'sent' ? W.DX_SENT_SIG : '—';
    return { key: s.key, done: !!s.done, title: W.DX_STEPS[s.key], sub: sub };
  });
}
/** The demo's badge (.b .t-tone). */
function lppB(text, tone) { return '<span class="lpp-b t-' + (tone || 'muted') + '">' + lpxEsc(text) + '</span>'; }
function lppTh(cols) { return '<thead><tr>' + cols.map(function (c) { return '<th scope="col">' + lpxEsc(c) + '</th>'; }).join('') + '</tr></thead>'; }
function lppSecT(title) { return '<div class="lpp-sect"><h2>' + lpxEsc(title) + '</h2></div>'; }
function lppEmpty(t) { return '<p class="lpx-muted lpp-small">' + lpxEsc(t) + '</p>'; }
function lppTabs() {
  var W = LPX.W, on = LPX.panelTab || 'overview';
  return '<div class="lpp-tabs" role="tablist">' + ['overview', 'history', 'appts', 'comms', 'consent'].map(function (k) {
    return '<button type="button" role="tab" aria-selected="' + (on === k ? 'true' : 'false') + '" tabindex="' + (on === k ? '0' : '-1') + '" class="' + (on === k ? 'on' : '') + '" data-ptab="' + k + '">' + lpxEsc(W.DX_TABS[k]) + '</button>';
  }).join('') + '</div>';
}
function lppDl(pairs) {
  var h = pairs.filter(function (p) { return p && p[1]; }).map(function (p) { return '<dt>' + lpxEsc(p[0]) + '</dt><dd>' + p[1] + '</dd>'; }).join('');
  return h ? '<dl class="lpp-dl">' + h + '</dl>' : '';
}
/** Group 1b: one qualification-history value in words (the server sends the Lead plan's words; the category is a code). */
/** A same-site staff path only: '/admin/' then a letter, no '..', no '//' (else ''). PURE. */
function lppAdminPath(p) {
  var x = String(p || '');
  if (x.indexOf('/admin/') !== 0 || x.indexOf('..') >= 0 || x.indexOf('//') >= 0) return '';
  var c = x.charAt(7);
  return c >= 'a' && c <= 'z' ? x : '';
}
function lppQhVal(h, W) { return h.k === 'qualified' ? (h.v ? lpxCatWord(h.v) : '') : (h.v || ''); }
/** An event's day and time in words ('' when none). PURE apart from the page's helpers. */
function lppWhen(at) { var d = String(at || '').slice(0, 10); return lpxDayWords(d) + (lpxTimeWords(at) ? ' ' + lpxTimeWords(at) : ''); }
/** The activity timeline: the panel's events + the notes once loaded, newest first. Gold = a person, grey = automatic. */
function lppTrailHtml(X, notes, W) {
  var ev = (X.trail || []).slice();
  (notes || []).forEach(function (n) { if (n && n.at) ev.push({ k: 'note', at: String(n.at), by: n.by || '', v: '', why: n.body || '', auto: false }); });
  ev.sort(function (a, b) { return a.at < b.at ? 1 : a.at > b.at ? -1 : 0; });
  if (!ev.length) return lppEmpty(W.DX_NONE_YET);
  return '<ul class="lpp-tl" id="lpp-trail">' + ev.map(function (e) {
    var label = W.DX_QH[e.k] || W.DX_TL[e.k] || W.DATES[e.k] || W.INV[e.k] || e.k;
    var val = W.DX_QH[e.k] ? lppQhVal(e, W) : e.v;
    var d = String(e.at).slice(0, 10), tm = lpxTimeWords(e.at);
    return '<li><span class="lpp-when">' + lpxEsc(lpxDayWords(d)) + (tm ? '<br>' + lpxEsc(tm) : '') + '</span><span class="lpp-dot' + (e.auto ? ' a' : '') + '"></span><div><b>' + lpxEsc(label) + '</b>'
      + (val ? ' — ' + lpxEsc(val) : '') + (e.why ? '<div class="lpp-remark lpp-small">' + lpxEsc(e.why) + '</div>' : '')
      + (e.by ? '<div class="lpx-sub">' + lpxEsc(W.DX_TL.by + ' ' + e.by) + '</div>' : '') + '</div></li>';
  }).join('') + '</ul>';
}
/** The Communications tab: the app's emails to this lead (kind, day, direction — never a text), then the case link. */
function lppCommsHtml(L, X, W, sent) {
  var I = L.invites || {}, rows = [];
  [['invite', I.invite], ['r1', I.r1], ['r2', I.r2], ['r3', I.r3]].forEach(function (x) { if (x[1] && x[1] !== '?') rows.push([W.INV[x[0]], x[1]]); else if (x[1] === '?') rows.push([W.INV[x[0]], '']); });
  if (sent) rows.push([W.DX_COMMS_WEBINAR, sent]);
  if (L.dates && L.dates.retainerSent) rows.push([W.DX_COMMS_RETAINER, L.dates.retainerSent]);
  rows.sort(function (a, b) { return a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0; });
  var link = lppAdminPath(X.caseLink);
  return '<p class="lpp-small lpx-muted">' + lpxEsc(W.DX_COMMS_INTRO) + '</p>'
    + (rows.length ? '<div class="lpp-tw"><table class="lpp-t">' + lppTh(W.DX_COMMS_HEAD) + '<tbody>' + rows.map(function (r) {
      return '<tr><td>' + lpxEsc(r[0]) + '</td><td>' + lpxEsc(r[1] ? lpxDayWords(r[1]) : '—') + '</td><td>' + lppB(W.DX_COMMS_OUT, 'muted') + '</td></tr>';
    }).join('') + '</tbody></table></div>' : lppEmpty(W.DX_NO_COMMS))
    + '<p class="lpp-small">' + (link ? '<a href="' + lpxEsc(link) + '" target="_blank" rel="noopener">' + lpxEsc(W.DX_COMMS_CASE) + ' ↗</a>' : lpxEsc(W.DX_COMMS_NOCASE)) + '</p>';
}
function lppDraw() {
  var W = LPX.W, P = LPX.panel, L = P.lead, can = lppCan(), edit = can && L.open && !L.closed, tab = LPX.panelTab || 'overview';
  var row = lppRowOf(L.id) || L, C = L.contact, F = L.facts, X = L.demo || { steps: [], suggestion: {}, consent: {} };
  var sent = (LPX.panelSent && LPX.panelSent[String(L.id)]) || '';
  var h = [];
  // the white header band (the demo's .dh): name, the contact line, Close; the journey; the five tabs
  var line = lppHeadLine(L, W);
  h.push('<div class="lpp-dh"><div class="lpp-dhrow"><div class="lpp-head"><h2>' + lpxEsc(L.name || '—') + '</h2>'
    + (line ? '<div class="lpx-msg lpp-cline">' + lpxEsc(line) + '</div>' : '') + '</div>'
    + lppHeadButtons() + '</div>'
    + '<div class="lpp-journey" aria-label="' + lpxEsc(W.SEC.journey) + '">' + lppSteps(X, W, lpxCatWord).map(function (s) {
      return '<div class="lpp-js ' + (s.done ? 'done' : 'na') + '"><b>' + (s.done ? '✓ ' : '') + lpxEsc(s.title) + '</b>' + lpxEsc(s.sub) + '</div>';
    }).join('') + '</div>' + lppTabs() + '</div>');
  var b = [];
  if (L.closed) b.push('<div class="lpp-note">' + lpxEsc(W.CLOSED_RO) + '</div>');
  else if (!can) b.push('<div class="lpp-note"><a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a></div>');
  if (L.heldBy === 'review') b.push('<div class="lpp-note red">' + lpxEsc(lcHeldText(L.heldWhy, W)) + '</div>');
  if (tab === 'overview') {
    // possible duplicates first (the demo's warn notes): a link to the other record, never joined
    var msAll = L.matches || [], ms = msAll.slice(0, 10), msMore = msAll.length - ms.length;   // owner 12-20: first 10, then 'and N more'
    ms.forEach(function (m) {
      var link = lppAdminPath(m.link);
      b.push('<div class="lpp-warn">' + lpxEsc(W.DX_DUP + ': ' + (m.name || '—') + ' — ' + lppMatchWords(m, W) + '.') + (m.caseMissing ? ' ' + lpxPill('grey', W.CASE_NOT_FOUND) : '')
        + (link ? ' <a class="lpx-btn sm" href="' + lpxEsc(link) + '" target="_blank" rel="noopener">' + lpxEsc(W.DX_REVIEW) + '</a>' : '') + '</div>');
    });
    if (ms.length) b.push('<div class="lpx-sub lpp-mnote">' + lpxEsc((msMore > 0 ? W.MATCHES_MORE_A + msMore + W.MATCHES_MORE_B + ' ' : '') + W.MATCHES_NOTE) + '</div>');
    // action buttons in a row (demo), then the two cards side by side
    b.push('<div class="lpp-acts"><button type="button" class="lpx-btn" id="lpp-cat2">' + lpxEsc(W.CHANGE_CAT) + '</button>'
      + (edit ? '<button type="button" class="lpx-btn" id="lpp-note-go">' + lpxEsc(W.DM_ADD_NOTE) + '</button>' : '')
      + (typeof lpaPanelButtons === 'function' ? lpaPanelButtons(L, row, edit) : '')
      + '<a class="lpx-btn" href="/admin/lead/' + encodeURIComponent(L.id) + '" target="_blank" rel="noopener">' + lpxEsc(W.OPEN_LEAD) + ' ↗</a>'
      + (typeof lpaPanelButtons === 'function' ? ' <span id="lpa-msg" class="lpx-msg" role="status"></span>' : '') + '</div>'
      + (typeof lpaPanelButtons === 'function' ? '<div id="lpa-box"></div>' : ''));
    var tm = lpxTimeWords(row.createdAt), E = W.DX_ENQ;
    var enq = lppDl([
      [E.received, L.createdDay ? lpxEsc(lpxDayWords(L.createdDay) + (tm ? ' · ' + tm : '')) : '—'],
      [E.service, lpxEsc(F.service || '—')],
      [E.source, F.source ? lpxSrcChip(F.source, W) : lppB(W.DX_NOT_RECORDED, 'warn')],
      [E.referredBy, lpxEsc(F.referredBy || '—')],
      [E.asked, lpxEsc(X.asked || '—')],
      [E.status, X.currentStatus ? lpxEsc(X.currentStatus + (X.statusExpiry ? ' · ' + E.expires + ' ' + lpxDayWords(X.statusExpiry) : '')) : ''],
      [E.deadline, L.dates.deadline ? lpxEsc(lpxDayWords(L.dates.deadline)) : '—'],
    ]);
    var pl = L.plan, rs = pl.reason, Q = W.DX_Q, sg = X.suggestion || {};
    var sugg = '';
    if (sg.urgency || sg.ai) {
      sugg = (sg.urgency ? lppB(W.DX_SUGG_A + sg.label + W.DX_FROM_PRIORITY, sg.urgency === 'urgent' ? 'bad' : 'muted') + ' <span class="lpp-tiny">— ' + lpxEsc(W.DX_NOT_APPLIED) + '</span>' : '')
        + (sg.reasons ? '<div class="lpp-small lpx-muted">' + lpxEsc(sg.reasons) + '</div>' : '')
        + (sg.ai ? '<div class="lpp-small"><b>' + lpxEsc(W.DX_AI_VIEW) + '</b> ' + lpxEsc(sg.ai) + '</div>' : '')
        + (row.home === 'none' && !L.closed ? '<button type="button" class="lpx-btn sm lpp-sugg" id="lpp-sugg" data-pick="' + lpxEsc(sg.pick || '') + '">' + lpxEsc(W.DX_REVIEW_SUGG) + '</button>' : '');
    }
    var fa = X.firstAction;
    var qual = lppDl([
      [Q.qual, lpxCatBtn(L.home, ' data-lppcat="1"') + (rs ? '<div class="lpx-sub">' + lpxEsc([rs.by ? Q.by + ' ' + rs.by : '', rs.at ? lpxDayWords(new Date(rs.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div>' + (rs.why ? '<div class="lpp-why">“' + lpxEsc(rs.why) + '”</div>' : '') : '')],
      [Q.suggestion, sugg],
      [Q.stage, lpxEsc(lpxStageWord(lpxStageOf(L)))],
      [Q.owner, '<span class="lpx-own">' + lpxAvatar(L.owner, 'sm') + lpxEsc(L.owner || W.NO_OWNER) + '</span>'],
      [Q.next, lpxEsc(LPX.NEXT[pl.next] || pl.next || '—')],
      [Q.due, pl.due ? '<span class="' + (L.overdue ? 'lpx-due-over' : '') + '">' + lpxEsc(lpxDayWords(pl.due)) + '</span>' : '—'],
      [Q.first, (fa ? lpxEsc(lpxDayWords(fa.day) + (lpxTimeWords(fa.at) ? ' ' + lpxTimeWords(fa.at) : '') + (fa.ms != null ? ' · ' + lppDur(fa.ms, W) + ' ' + W.DX_AFTER : '')) : lppB(W.DX_NONE_YET, 'warn')) + '<div class="lpp-tiny">' + lpxEsc(W.DX_AUTO_ACK) + '</div>'],
      [Q.webinar, X.webinar ? lppB(W.DX_WEBINAR_SINCE + (X.webinar.since ? lpxDayWords(X.webinar.since) : '—'), 'info') + (sent ? ' · ' + lpxEsc(W.DX_WEBINAR_SENT + lpxDayWords(sent)) : '') : lpxEsc(W.DX_NOT_REFERRED)],
      [W.DX_CLOSURE, X.closure ? lpxEsc([X.closure.reason, X.closure.day ? lpxDayWords(X.closure.day) : '', X.closure.by ? Q.by + ' ' + X.closure.by : ''].filter(Boolean).join(' · ')) + (X.closure.text ? '<div class="lpp-why">“' + lpxEsc(X.closure.text) + '”</div>' : '') : ''],
    ]);
    var QH = X.qualHist || [];
    if (QH.length) qual += '<details class="lpp-qh"><summary class="lpp-small">' + lpxEsc(W.DX_QUAL_HIST + ' (' + QH.length + ')') + '</summary><ul class="lpp-small">' + QH.map(function (x) {
      var v = lppQhVal(x, W);
      return '<li>' + lpxEsc(lppWhen(x.at) + (x.by ? ' · ' + x.by : '') + ': ' + W.DX_QH[x.k] + (v ? ' — ' + v : '')) + (x.why ? ' — “' + lpxEsc(x.why) + '”' : '') + '</li>';
    }).join('') + '</ul><div class="lpp-tiny">' + lpxEsc(W.DX_QH_NOTE) + '</div></details>';
    if (edit && pl.ok) {
      var owners = ['<option value="">' + lpxEsc(W.OWNER_PICK) + '</option>'].concat(P.options.owners.map(function (o) { return '<option' + (o === L.owner ? ' selected' : '') + '>' + lpxEsc(o) + '</option>'; }));
      if (L.owner && P.options.owners.indexOf(L.owner) < 0) owners.push('<option selected>' + lpxEsc(L.owner) + '</option>');
      var nexts = ['<option value="">' + lpxEsc(W.NEXT_PICK) + '</option>'].concat(pl.nextChoices.map(function (k) { return '<option value="' + lpxEsc(k) + '"' + (k === pl.next ? ' selected' : '') + '>' + lpxEsc(LPX.NEXT[k] || k) + '</option>'; }));
      qual += '<div class="lpp-form lpp-planform"><label>' + lpxEsc(Q.owner) + ' <select id="lpp-owner">' + owners.join('') + '</select></label>'
        + '<label>' + lpxEsc(Q.next) + ' <select id="lpp-next">' + nexts.join('') + '</select></label>'
        + '<label>' + lpxEsc(Q.due) + ' <input type="date" id="lpp-due" min="' + lpxEsc(LPX.data.today) + '" value="' + lpxEsc(pl.due || '') + '"></label>'
        + '<div><button type="button" class="lpx-btn" id="lpp-plan-save">' + lpxEsc(W.SAVE_PLAN) + '</button> <span id="lpp-plan-msg" class="lpx-msg" role="status"></span></div></div>';
    }
    b.push('<div class="lpp-grid2"><div class="lpp-card"><h3>' + lpxEsc(E.title + ' ' + L.id) + '</h3>' + enq + '</div><div class="lpp-card"><h3>' + lpxEsc(Q.title) + '</h3>' + qual + '</div></div>');
    // Tasks = the Lead plan's next step and date (choice 6A; nothing else is stored)
    b.push(lppSecT(W.DX_TASKS));
    var hasTask = pl.next && pl.next !== 'none' && !L.closed;
    b.push(hasTask ? '<div class="lpp-tw"><table class="lpp-t">' + lppTh(W.DX_TASK_HEAD) + '<tbody><tr><td>' + lpxEsc(LPX.NEXT[pl.next] || pl.next) + '</td><td>' + lpxEsc(L.owner || W.NO_OWNER) + '</td><td class="' + (L.overdue ? 'lpx-due-over' : '') + '">' + lpxEsc(pl.due ? lpxDayWords(pl.due) : '—') + '</td><td>' + lppB(W.DX_TASK_OPEN, 'warn') + '</td></tr></tbody></table></div>' : lppEmpty(W.DX_NO_TASKS));
    // Invitations: the app's one booking invite and its reminders
    b.push(lppSecT(W.DX_INVITATIONS));
    var I = L.invites || {};
    if (I.invite) {
      var ist = row.bookingStatus === 'Booked' ? 'booked' : I.expired ? 'expired' : 'sent';
      var fu = [['r1', I.r1], ['r2', I.r2], ['r3', I.r3]].filter(function (x) { return x[1]; }).map(function (x) { return W.INV[x[0]] + ' ' + lppDay(x[1]); });
      b.push('<div class="lpp-card lpp-inv"><div class="lpp-row"><b>' + lpxEsc(W.DX_INV_TITLE) + '</b>' + lppB(W.DX_INV_STATUS[ist], ist === 'expired' ? 'warn' : ist === 'booked' ? 'ok' : 'info')
        + '<span class="lpp-small lpx-muted">' + lpxEsc(W.DX_PREPARED + ' ' + lppDay(I.invite)) + '</span></div>'
        + '<div class="lpp-small">' + lpxEsc(W.DX_FOLLOWUPS + ' ' + (fu.length ? fu.join(' · ') : '—') + (I.expired ? ' · ' + W.INV.expired + ' ' + lppDay(I.expired) : '')) + (X.invStop && W.DX_STOP[X.invStop] ? ' · <b>' + lpxEsc(W.DX_STOPPED) + '</b> ' + lpxEsc(W.DX_STOP[X.invStop]) : '') + '</div>'
        + (!X.invStop && !L.closed ? '<div class="lpp-tiny"><a href="/admin/lead/' + encodeURIComponent(L.id) + '" target="_blank" rel="noopener">' + lpxEsc(W.DX_STOP_LINK) + ' ↗</a></div>' : '') + '</div>');
    } else b.push(lppEmpty(W.DX_NO_INV));
    // add a note (a remark)
    if (edit) {
      var pre = ['<option value="">' + lpxEsc(W.NOTE_PRESET) + '</option>'].concat(P.options.remarks.map(function (r) { return '<option value="' + lpxEsc(r.key) + '">' + lpxEsc(r.label) + '</option>'; }));
      b.push(lppSec(W.SEC.note, '<div class="lpp-form" id="lpp-noteform"><select id="lpp-note-preset">' + pre.join('') + '</select><textarea id="lpp-note-text" maxlength="2000" rows="3" placeholder="' + lpxEsc(W.NOTE_TEXT_PH) + '"></textarea>'
        + '<div><button type="button" class="lpx-btn" id="lpp-note-save">' + lpxEsc(W.NOTE_POST) + '</button> <span id="lpp-note-msg" class="lpx-msg" role="status"></span></div></div>'));
    }
    // contact details (Monday sign-in only; fetched with the panel, never in the list rows)
    if (C) {
      var CL = W.CONTACT_LABELS, ro = function (k) { return C.locks[k] || !edit ? ' readonly' : ''; };
      var srcs = P.options.sources.slice(); if (C.sourceChannel && srcs.indexOf(C.sourceChannel) < 0) srcs.push(C.sourceChannel);
      var ref = P.options.referral || { employees: [], clients: [] };
      var refHtml = '';
      if (C.sourceChannel === ref.employee) {
        var emps = ref.employees.slice(); if (C.referredBy && emps.indexOf(C.referredBy) < 0) emps.push(C.referredBy);
        refHtml = '<label>' + lpxEsc(W.COLS.referredBy) + ' <select id="lpp-c-ref"' + (edit ? '' : ' disabled') + '><option value=""></option>' + emps.map(function (n) { return '<option' + (n === C.referredBy ? ' selected' : '') + '>' + lpxEsc(n) + '</option>'; }).join('') + '</select></label>';
      } else refHtml = '<label>' + lpxEsc(W.COLS.referredBy) + ' <input id="lpp-c-ref" maxlength="120" value="' + lpxEsc(C.referredBy) + '"' + (edit ? '' : ' readonly') + '></label>';
      b.push(lppSec(W.SEC.contact, '<div class="lpp-form lpp-cform">'
        + '<label>' + lpxEsc(CL.fullName) + ' <input id="lpp-c-name" maxlength="120" value="' + lpxEsc(C.fullName) + '"' + ro('fullName') + '></label>'
        + '<label>' + lpxEsc(CL.email) + ' <input id="lpp-c-email" type="email" maxlength="200" value="' + lpxEsc(C.email) + '"' + ro('email') + '></label>'
        + '<label>' + lpxEsc(CL.phone) + ' <input id="lpp-c-phone" type="tel" maxlength="40" value="' + lpxEsc(C.phone) + '"' + ro('phone') + '></label>'
        + '<label>' + lpxEsc(CL.sourceChannel) + ' <select id="lpp-c-source"' + (edit ? '' : ' disabled') + '>' + srcs.map(function (x) { return '<option' + (x === C.sourceChannel ? ' selected' : '') + '>' + lpxEsc(x) + '</option>'; }).join('') + '</select></label>'
        + refHtml
        + '<label>' + lpxEsc(CL.caseTypeInterest) + ' <select id="lpp-c-type"' + (edit ? '' : ' disabled') + '><option value="">' + lpxEsc(W.NOT_SURE) + '</option>' + (C.caseTypeInterest ? '<option selected>' + lpxEsc(C.caseTypeInterest) + '</option>' : '') + '</select></label>'
        + (C.preferredContact != null ? '<label>' + lpxEsc(CL.preferredContact) + ' <select id="lpp-c-pref"' + (edit ? '' : ' disabled') + '><option value="">' + lpxEsc(W.PREF_NOT_SET) + '</option>' + lppPrefOpts(C.preferredContact) + '</select></label>' : '')
        + (C.locks.fullName ? '<div class="lpx-sub">' + lpxEsc(W.CONTACT_LOCK) + '</div>' : '')
        + (edit ? '<div><button type="button" class="lpx-btn" id="lpp-c-save">' + lpxEsc(W.SAVE_DETAILS) + '</button> <span id="lpp-c-msg" class="lpx-msg" role="status"></span></div>' : '') + '</div>'));
    }
  } else if (tab === 'history') {
    // key dates as the demo's timeline, newest first; the last remark in full; the notes (one Monday call, only when pressed)
    var D = L.dates, ev = [];
    if (X.trail) b.push('<p class="lpp-small lpx-muted">' + lpxEsc(W.DX_TL_INTRO) + '</p>' + lppTrailHtml(X, (LPX.panelNotes || {})[String(L.id)], W));
    else {
      ['created', 'invite', 'slot', 'held', 'retainerSent', 'retainerSigned', 'deadline'].forEach(function (k) { if (D[k]) ev.push({ k: k, d: D[k] }); });
      ev.sort(function (x, y) { return x.d < y.d ? 1 : x.d > y.d ? -1 : 0; });
      b.push(lppSec(W.SEC.dates, ev.length ? '<ul class="lpp-tl">' + ev.map(function (e) {
        return '<li><span class="lpp-when">' + lpxEsc(lpxDayWords(e.d)) + '</span><span class="lpp-dot"></span><div><b>' + lpxEsc(W.DATES[e.k]) + '</b></div></li>';
      }).join('') + '</ul>' : ''));
      var rm = L.lastRemark;
      if (rm) b.push(lppSec(W.SEC.remark, '<div class="lpp-remark">' + lpxEsc(rm.text || rm.label) + '</div><div class="lpx-sub">' + lpxEsc([rm.by, rm.at ? lpxDayWords(new Date(rm.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div>'));
    }
    b.push(lppSec(W.SEC.notes, '<button type="button" class="lpx-btn" id="lpp-notes-btn">' + lpxEsc(W.LOAD_NOTES) + '</button><div id="lpp-notes"></div>'));
  } else if (tab === 'appts') {
    // Appointments (the one consultation the lead carries), Payments (its kind and day only), Retainers (sent / signed)
    var B = L.booking || {}, pay = X.payment;
    b.push(lppSecT(W.DX_APPTS));
    b.push(B.status || B.slot ? '<div class="lpp-tw"><table class="lpp-t">' + lppTh(W.DX_APPT_HEAD) + '<tbody><tr>' + [B.slot || '—', B.type || '—', B.consultant || '—', B.status || '—', B.outcome || '—', pay ? pay.label : '—'].map(function (v) { return '<td>' + lpxEsc(v) + '</td>'; }).join('') + '</tr></tbody></table></div>' : lppEmpty(W.DX_NO_APPTS));
    b.push(lppSecT(W.DX_PAYMENTS));
    var refund = typeof lpaRefundLink === 'function' ? lpaRefundLink(W, L.id, pay) : '';   // step 7: a link to the lead's own page
    b.push(pay ? '<div class="lpp-tw"><table class="lpp-t">' + lppTh(W.DX_PAY_HEAD) + '<tbody><tr><td>' + lpxEsc(pay.day ? lpxDayWords(pay.day) : '—') + '</td><td>' + lppB(pay.label, pay.kind === 'waived' ? 'muted' : 'ok') + '</td>' + (refund ? '<td>' + refund + '</td>' : '') + '</tr></tbody></table></div>' : lppEmpty(W.DX_NO_PAYMENTS));
    b.push(lppSecT(W.DX_RETAINERS));
    var rSent = L.dates.retainerSent, rSig = L.dates.retainerSigned;
    b.push(rSent || rSig ? '<div class="lpp-card lpp-inv"><div class="lpp-row"><b>' + lpxEsc(F.service || '—') + '</b>' + lppB(rSig ? W.DX_SIGNED : W.DX_SENT_SIG, rSig ? 'ok' : 'info') + '</div>'
      + '<div class="lpp-small lpx-muted">' + lpxEsc([rSent ? W.DATES.retainerSent + ' ' + lpxDayWords(rSent) : '', rSig ? W.DATES.retainerSigned + ' ' + lpxDayWords(rSig) : ''].filter(Boolean).join(' · ')) + '</div>'
      + (typeof lpaRetainerLinks === 'function' ? lpaRetainerLinks(W, L.id, rSent, rSig) : '') + '</div>' : lppEmpty(W.DX_NO_RETAINERS));
  } else if (tab === 'comms') {
    var IC = L.invites;
    if (X.trail) b.push(lppCommsHtml(L, X, W, sent));
    else b.push(IC && IC.invite ? '<div class="lpp-card"><h3>' + lpxEsc(W.SEC.invites) + '</h3>' + lppDl([[W.INV.invite, lpxEsc(lppDay(IC.invite))], [W.INV.r1, lpxEsc(lppDay(IC.r1))], [W.INV.r2, lpxEsc(lppDay(IC.r2))], [W.INV.r3, lpxEsc(lppDay(IC.r3))], [W.INV.expired, lpxEsc(lppDay(IC.expired))]]) + '</div>' : lppEmpty(W.DX_NO_COMMS));
  } else {
    // Consent & preferences (choice 6A): the website-form consent column, the Not Wanted list; the Marketing card reads the
    // Marketing consent column (group 3 items 2+3), no longer the Newsletter outcome
    var K = X.consent || {};
    b.push('<div class="lpp-grid2"><div class="lpp-card"><h3>' + lpxEsc(W.DX_ENQ_HANDLING) + '</h3><p class="lpp-small">' + lpxEsc(W.DX_PERMISSION) + ' <b>' + lpxEsc(K.website || W.DX_NOT_RECORDED) + '</b></p>'
      + '<p class="lpp-tiny">' + lpxEsc(W.DX_CONSENT_SRC) + '</p>' + (K.notWanted ? '<p class="lpp-small">' + lppB(W.DX_NOT_WANTED_LINE, 'bad') + '</p>' : '') + '</div>'
      + lppMkCard(K, W, edit) + '</div>');
  }
  h.push('<div class="lpp-dbody">' + b.join('') + '</div>');
  lppEl('lpp-body').innerHTML = h.join('');
  lppBind();
  if (LPX.panelMsg) { var pm = lppEl(LPX.panelMsg.id); if (pm) pm.textContent = LPX.panelMsg.text; LPX.panelMsg = null; }
  if (C && edit && tab === 'overview') lppCaseTypes(C.caseTypeInterest);
}
function lppBind() {
  var c = lppEl('lpp-close'); if (c) c.onclick = lppClose;
  var cat = lppEl('lpp-cat'); if (cat) cat.onclick = function () { lcOpen(LPX.panel.lead.id); };
  var cat2 = lppEl('lpp-cat2'); if (cat2) cat2.onclick = function () { lcOpen(LPX.panel.lead.id); };
  var sg = lppEl('lpp-sugg'); if (sg) sg.onclick = function () { lcOpen(LPX.panel.lead.id, sg.getAttribute('data-pick') || ''); };
  Array.prototype.forEach.call(document.querySelectorAll('[data-lppcat]'), function (x) { x.onclick = function () { lcOpen(LPX.panel.lead.id); }; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-ptab]'), function (t) {
    t.onclick = function () { if (LPX.panel) { if (LPX.panelTab === 'overview' && LPX.panel.lead.contact) lppKeepContact(); LPX.panelTab = t.getAttribute('data-ptab'); lppDraw(); } };
  });
  var ng = lppEl('lpp-note-go'); if (ng) ng.onclick = function () { var f = lppEl('lpp-note-text'); if (f) { if (f.scrollIntoView) f.scrollIntoView({ block: 'center' }); if (f.focus) f.focus(); } };
  var ps = lppEl('lpp-plan-save'); if (ps) ps.onclick = lppSavePlan;
  var ns = lppEl('lpp-note-save'); if (ns) ns.onclick = lppSaveNote;
  var cs = lppEl('lpp-c-save'); if (cs) cs.onclick = lppSaveContact;
  var nb = lppEl('lpp-notes-btn'); if (nb) nb.onclick = lppLoadNotes;
  var mg = lppEl('lpp-mk-go'); if (mg) mg.onclick = lppMkOpen;
  var mh = lppEl('lpp-mk-hist'); if (mh) mh.onclick = lppMkHist;
  if (typeof lpaBind === 'function') lpaBind();   // exact-demo step 6: the four buttons
  var src = lppEl('lpp-c-source'); if (src) src.onchange = function () { if (LPX.panel && LPX.panel.lead.contact) { LPX.panel.lead.contact.sourceChannel = src.value; lppKeepContact(); lppDraw(); } };
}
/** Keep what was typed in the contact boxes across a redraw (the source picker redraws the referral box). */
function lppKeepContact() {
  var C = LPX.panel.lead.contact;
  var v = function (id) { var e = lppEl(id); return e ? e.value : null; };
  if (v('lpp-c-name') != null) C.fullName = v('lpp-c-name');
  if (v('lpp-c-email') != null) C.email = v('lpp-c-email');
  if (v('lpp-c-phone') != null) C.phone = v('lpp-c-phone');
  if (v('lpp-c-type') != null) C.caseTypeInterest = v('lpp-c-type');
  if (v('lpp-c-ref') != null) C.referredBy = v('lpp-c-ref');
  if (v('lpp-c-pref') != null) C.preferredContact = v('lpp-c-pref');
}
/** Preferred contact's choices (the board's three labels), the current one picked; an old other label kept as it is. */
function lppPrefOpts(cur) {
  var list = ['Email', 'Phone', 'WhatsApp']; if (cur && list.indexOf(cur) < 0) list.push(cur);
  return list.map(function (x) { return '<option' + (x === cur ? ' selected' : '') + '>' + lpxEsc(x) + '</option>'; }).join('');
}
/** The case-type list: today's address of the lead page's Basic details box (fetched once per page). */
function lppCaseTypes(keep) {
  var fill = function () {
    var sel = lppEl('lpp-c-type'); if (!sel || !LPX.caseTypes) return;
    var list = LPX.caseTypes.slice(); if (keep && list.indexOf(keep) < 0) list.push(keep);
    sel.innerHTML = '<option value="">' + lpxEsc(LPX.W.NOT_SURE) + '</option>' + list.map(function (x) { return '<option' + (x === keep ? ' selected' : '') + '>' + lpxEsc(x) + '</option>'; }).join('');
  };
  if (LPX.caseTypes) { fill(); return; }
  if (LPX.caseTypesBusy) return;
  LPX.caseTypesBusy = true;
  fetch('/api/consultation/direct-client/options', { headers: { 'X-Api-Key': getKey() } }).then(function (r) { return r.json(); })
    .then(function (o) { LPX.caseTypes = (o && o.caseTypes) || []; LPX.caseTypesBusy = false; fill(); })
    .catch(function () { LPX.caseTypesBusy = false; });
}
/** After a save: the list is read again and the panel redrawn from memory (0 Monday calls). */
function lppAfterSave(msgId, text) {
  var id = LPX.panelId;
  LPX.panelMsg = { id: msgId, text: text };
  lpxLoad();
  lppOpen(id);
}
function lppAnswer(msgId, a, okText) {
  var W = LPX.W, m = lppEl(msgId);
  if (a.status === 404) return false;
  if (a.status === 401) { if (m) m.innerHTML = '<a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a>'; return false; }
  if (a.status !== 200 || !a.j.ok) { if (m) m.textContent = a.j.error || W.CL_FAILED; return false; }
  lppAfterSave(msgId, a.j.message || okText);
  return true;
}
function lppBusy(btn, msgId) { var W = LPX.W; if (btn) btn.disabled = true; var m = lppEl(msgId); if (m) m.textContent = W.SAVING; }
function lppSavePlan() {
  var L = LPX.panel.lead, b = lppEl('lpp-plan-save');
  var body = { rev: L.planRev, person: lppEl('lpp-owner').value, ownerWas: L.owner || '' };
  var nx = lppEl('lpp-next').value, due = lppEl('lpp-due').value;
  if (nx) body.next = nx;
  if (nx || due !== (L.plan.due || '')) body.due = due;
  lppBusy(b, 'lpp-plan-msg');
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/plan', body)
    .then(function (a) { if (b) b.disabled = false; lppAnswer('lpp-plan-msg', a, LPX.W.SAVED); })
    .catch(function () { if (b) b.disabled = false; lppEl('lpp-plan-msg').textContent = LPX.W.CL_FAILED; });
}
function lppSaveNote() {
  var L = LPX.panel.lead, b = lppEl('lpp-note-save');
  var body = { preset: lppEl('lpp-note-preset').value, text: lppEl('lpp-note-text').value };
  lppBusy(b, 'lpp-note-msg');
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/note', body)
    .then(function (a) { if (b) b.disabled = false; lppAnswer('lpp-note-msg', a, LPX.W.SAVED); })
    .catch(function () { if (b) b.disabled = false; lppEl('lpp-note-msg').textContent = LPX.W.CL_FAILED; });
}
function lppSaveContact() {
  var L = LPX.panel.lead, b = lppEl('lpp-c-save');
  var body = { fullName: lppEl('lpp-c-name').value, email: lppEl('lpp-c-email').value, phone: lppEl('lpp-c-phone').value,
    sourceChannel: lppEl('lpp-c-source').value, caseTypeInterest: lppEl('lpp-c-type').value };
  var ref = LPX.panel.options.referral || { clients: [] }, rk = lppEl('lpp-c-ref');
  if (rk && (body.sourceChannel === ref.employee || (ref.clients || []).indexOf(body.sourceChannel) >= 0)) { body.referredBy = rk.value; body.referredFrom = body.sourceChannel === ref.employee ? 'list' : 'typed'; }
  // Preferred contact: sent only when changed (absent = unchanged; '' = cleared).
  var pf = lppEl('lpp-c-pref'), pw = LPX.panel.was ? LPX.panel.was.preferredContact : null;
  if (pf && pw != null && pf.value !== pw) body.preferredContact = pf.value;
  body.was = LPX.panel.was || null;
  lppBusy(b, 'lpp-c-msg');
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/contact', body)
    .then(function (a) { if (b) b.disabled = false; lppAnswer('lpp-c-msg', a, LPX.W.SAVED); })
    .catch(function () { if (b) b.disabled = false; lppEl('lpp-c-msg').textContent = LPX.W.CL_FAILED; });
}
function lppLoadNotes() {
  var W = LPX.W, L = LPX.panel.lead, box = lppEl('lpp-notes'), b = lppEl('lpp-notes-btn');
  if (b) b.disabled = true;
  box.textContent = W.LOADING_NOTES;
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/notes').then(function (a) {
    if (b) b.disabled = false;
    if (a.status !== 200) { box.textContent = (a.j && a.j.error) || W.NOTES_FAILED; return; }
    var list = a.j.notes || [];
    // group 1b: the notes join the activity timeline (newest first) — no other call
    var tl = lppEl('lpp-trail');
    if (tl && LPX.panel.lead.demo && LPX.panel.lead.demo.trail) { LPX.panelNotes = LPX.panelNotes || {}; LPX.panelNotes[String(L.id)] = list; }
    // "Webinar sent <day>" (plan note 5): only from these notes, shown in the Webinar pipeline row; none found = nothing said
    if (a.j.webinarSent) { LPX.panelSent = LPX.panelSent || {}; LPX.panelSent[String(L.id)] = a.j.webinarSent; }
    if (tl && LPX.panelNotes && LPX.panelNotes[String(L.id)] === list) {
      tl.outerHTML = lppTrailHtml(LPX.panel.lead.demo, list, W);
      box.innerHTML = (a.j.webinarSent ? '<div class="lpp-small">' + lpxEsc(W.DX_WEBINAR_SENT + lpxDayWords(a.j.webinarSent)) + '</div>' : '') + '<div class="lpx-sub">' + lpxEsc(list.length ? W.DX_NOTES_IN_TL_A + list.length + W.DX_NOTES_IN_TL_B : W.NO_NOTES) + '</div>';
      return;
    }
    box.innerHTML = (a.j.webinarSent ? '<div class="lpp-small">' + lpxEsc(W.DX_WEBINAR_SENT + lpxDayWords(a.j.webinarSent)) + '</div>' : '') + (list.length ? list.map(function (n) {
      return '<div class="lpp-n"><div class="lpx-sub">' + lpxEsc([n.by, n.at ? lpxDayWords(String(n.at).slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div><div class="lpp-remark">' + lpxEsc(n.body) + '</div></div>';
    }).join('') : '<div class="lpx-sub">' + lpxEsc(W.NO_NOTES) + '</div>');
  }).catch(function () { if (b) b.disabled = false; box.textContent = W.NOTES_FAILED; });
}

// ── The classify pop-up ──
/** Keyboard inside a pop-up (owner 12-20, the same for the classify and bulk pop-ups): Escape closes; Tab and
 *  Shift+Tab go round the pop-up's own controls only, never out to the page behind. */
function lcTrap(ev, box, close) {
  if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
  if (ev.key !== 'Tab') return;
  var all = Array.prototype.filter.call(box.querySelectorAll('a[href], button, input, select, textarea'), function (e) { return !e.disabled; });
  if (!all.length) { ev.preventDefault(); return; }
  var first = all[0], last = all[all.length - 1], at = document.activeElement;
  if (ev.shiftKey && (at === first || !box.contains(at))) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && (at === last || !box.contains(at))) { ev.preventDefault(); first.focus(); }
}
function lcOpen(id, pick) {
  var W = LPX.W, row = lppRowOf(id);
  if (!row) return;
  // "Review using this suggestion" (choice 7A): pre-picked only for Urgent and Unclear; nothing is saved until Save
  pick = pick === 'urgent-unclear' && LPX.CATORDER.indexOf(pick) >= 0 ? pick : '';
  LPX.lc = { id: String(id), row: row, pick: '', opener: document.activeElement };
  var block = lcBlock(row, W, LPX.CAT), can = lppCan();
  var opts = LPX.CATORDER.map(function (k) {
    return '<label class="lc-opt cat-' + lpxEsc(k) + '"><input type="radio" name="lc-cat" value="' + lpxEsc(k) + '"> ' + lpxEsc(LPX.CAT[k]) + '</label>';
  }).join('');
  var h = '<div class="lc-box" role="dialog" aria-modal="true" aria-labelledby="lc-title"><h3 id="lc-title">' + lpxEsc(W.CL_TITLE + (W.CL_TITLE_NAME ? (row.name || '—') : '')) + '</h3>'
    + '<div class="lpx-name">' + lpxEsc(row.name || '—') + '</div><div class="lpx-sub">' + lpxEsc(W.CL_NOW + ' ' + lpxCatWord(row.home)) + '</div>';
  if (block) h += '<div class="lpp-note red" id="lc-block">' + lpxEsc(block) + '</div><div class="lc-acts"><a class="lpx-link" href="/admin/lead/' + encodeURIComponent(row.id) + '" target="_blank" rel="noopener">' + lpxEsc(W.OPEN_LEAD) + '</a> <button type="button" class="lpx-btn" id="lc-cancel">' + lpxEsc(W.CL_CANCEL) + '</button></div>';
  else {
    h += '<div class="lc-opts">' + opts + '</div><div id="lc-warn" class="lpx-sub"></div>'
      + '<label class="lc-l">' + lpxEsc(W.CL_REASON) + ' <textarea id="lc-reason" maxlength="200" rows="3"></textarea></label><div class="lpx-sub" id="lc-count">0 / 200</div>'
      + '<div id="lc-msg" class="lpx-msg" role="status"></div>'
      + '<div class="lc-acts">' + (can ? '' : '<a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a> ')
      + '<button type="button" class="lpx-btn primary" id="lc-save"' + (can ? '' : ' disabled title="' + lpxEsc(W.SIGN_IN_CHANGE) + '"') + '>' + lpxEsc(W.CL_SAVE) + '</button> <button type="button" class="lpx-btn" id="lc-cancel">' + lpxEsc(W.CL_CANCEL) + '</button></div>';
  }
  h += '</div>';
  var box = lppEl('lc');
  box.innerHTML = h; box.style.display = '';
  box.onkeydown = function (ev) { lcTrap(ev, box, lcClose); };
  lppEl('lc-cancel').onclick = lcClose;
  if (block) { var cb = lppEl('lc-cancel'); if (cb && cb.focus) cb.focus(); return; }
  Array.prototype.forEach.call(document.querySelectorAll('[name=lc-cat]'), function (r) { r.onclick = function () { LPX.lc.pick = r.value; lcWarn(); }; });
  var ta = lppEl('lc-reason');
  ta.oninput = function () { lppEl('lc-count').textContent = lcReasonClean(ta.value).length + ' / 200'; };
  if (can) lppEl('lc-save').onclick = lcSubmit;
  var first = document.querySelectorAll('[name=lc-cat]')[0];
  if (pick) Array.prototype.forEach.call(document.querySelectorAll('[name=lc-cat]'), function (r) { if (r.value === pick) { r.checked = true; LPX.lc.pick = pick; first = r; } });
  if (LPX.lc.pick) lcWarn();
  if (first && first.focus) first.focus();
}
function lcWarn() {
  var W = LPX.W, k = LPX.lc.pick, row = LPX.lc.row, t = [];
  if (k === 'no-fit') t.push(W.CL_NCSF_WARN);
  else if (k === 'none') t.push(W.CL_NONE_WARN);
  else if (k) t.push(W.CL_REPLACES);
  if (k && k !== 'none' && !row.owner && LPX.data && LPX.data.me && LPX.data.me.onRoster) t.push(W.CL_OWNER);   // only someone on the roster becomes the owner
  lppEl('lc-warn').textContent = t.join(' ');
}
function lcClose() {
  var box = lppEl('lc'); box.style.display = 'none'; box.innerHTML = ''; box.onkeydown = null;
  var o = LPX.lc && LPX.lc.opener; LPX.lc = null;
  if (o && o.focus && document.body.contains(o)) o.focus();   // back to the button that opened it
}
function lcSubmit() {
  var W = LPX.W, lc = LPX.lc, msg = lppEl('lc-msg'), b = lppEl('lc-save');
  if (!lc.pick) { msg.textContent = W.CL_PICK; return; }
  var reason = lcReasonClean(lppEl('lc-reason').value);
  if (reason.length < 5) { msg.textContent = W.CL_REASON_SHORT; return; }
  if (reason.length > 200) { msg.textContent = W.CL_REASON_LONG; return; }
  b.disabled = true; msg.textContent = W.SAVING;
  lppFetch('/api/leads-portal/classify', { target: lc.pick, reason: reason, leads: [{ id: lc.id, seen: lc.row.planRev }], via: lc.via || (LPX.panelId === lc.id ? 'panel' : 'label') })
    .then(function (a) {
      if (a.status === 404) return;
      b.disabled = false;
      if (a.status === 401) { msg.innerHTML = '<a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a>'; return; }
      msg.textContent = lcResultText(a.j, W, LPX.CAT, LPX.NEXT);
      if (a.j.code === 'changed') {
        LPX.ticks = {};   // ticks are cleared after a classify is saved (decision 23)
        b.disabled = true;
        lpxLoad();
        if (LPX.panelId === lc.id) lppOpen(lc.id);
      }
    })
    .catch(function () { b.disabled = false; msg.textContent = W.CL_FAILED; });
}

/**
 * Group 3 items 2+3: the Marketing card — the Marketing consent column (status, channel, source, when; Not asked when
 * blank), the "Change permission" button (LEADS_MARKETING_EDIT on, signed in, lead open) and the "Preference changes"
 * list read on demand from the lead's notes (the same address as Load notes).
 */
function lppMkCard(K, W, edit) {
  var M = K.marketing || { status: W.MK_NOT_ASKED, known: false };
  var tone = M.status === 'Opted in' ? 'ok' : (M.status === 'Declined' || M.status === 'Unsubscribed') ? 'bad' : 'muted';
  var h = '<div class="lpp-card"><h3>' + lpxEsc(W.DX_MKT) + '</h3><p class="lpp-small">' + lpxEsc(W.DX_STATUS) + ' ' + lppB(M.known ? M.status : W.MK_NOT_ASKED, tone) + '</p>';
  if (M.known) h += lppDl([[W.MK_CHANNEL, lpxEsc(M.channel || '—')], [W.MK_SOURCE, lpxEsc(M.source || '—')], [W.MK_WHEN, lpxEsc(M.at || '—')]]);
  else h += '<p class="lpp-small">' + lpxEsc(W.DX_NO_MKT) + '</p>';
  if (K.canChange) {
    h += '<div class="lpp-acts">' + (edit ? '<button type="button" class="lpx-btn" id="lpp-mk-go">' + lpxEsc(W.MK_CHANGE) + '</button>' : '')
      + '<button type="button" class="lpx-btn" id="lpp-mk-hist">' + lpxEsc(W.MK_HIST_LOAD) + '</button> <span id="lpp-mk-msg" class="lpx-msg" role="status"></span></div>'
      + '<div id="lpp-mk-box"></div><div id="lpp-mk-list"></div>';
  }
  return h + '</div>';
}
function lppMkOpen() {
  var W = LPX.W, box = lppEl('lpp-mk-box');
  if (!box) return;
  box.innerHTML = '<div class="lpp-card"><label>' + lpxEsc(W.MK_NEW_STATUS) + ' <select id="lpp-mk-status"><option value="">' + lpxEsc(W.MK_CHOOSE) + '</option>'
    + ['Opted in', 'Declined', 'Unsubscribed'].map(function (x) { return '<option>' + lpxEsc(x) + '</option>'; }).join('') + '</select></label>'
    + '<label>' + lpxEsc(W.MK_WHERE) + ' <input type="text" id="lpp-mk-src" maxlength="200" placeholder="' + lpxEsc(W.MK_WHERE_HINT) + '"></label>'
    + '<div><button type="button" class="lpx-btn primary" id="lpp-mk-save">' + lpxEsc(W.MK_SAVE) + '</button> <button type="button" class="lpx-btn" id="lpp-mk-cancel">' + lpxEsc(W.CL_CANCEL) + '</button></div></div>';
  lppEl('lpp-mk-save').onclick = lppMkSave;
  lppEl('lpp-mk-cancel').onclick = function () { box.innerHTML = ''; };
}
function lppMkSave() {
  var W = LPX.W, L = LPX.panel.lead, b = lppEl('lpp-mk-save'), m = lppEl('lpp-mk-msg');
  var st = lppEl('lpp-mk-status').value, src = String(lppEl('lpp-mk-src').value || '').replace(/[ ]+/g, ' ').trim();
  if (['Opted in', 'Declined', 'Unsubscribed'].indexOf(st) < 0) { m.textContent = W.MK_BAD_STATUS; return; }
  if (!src) { m.textContent = W.MK_NEED_SOURCE; return; }
  if (src.length > 200) { m.textContent = W.MK_TOO_LONG; return; }
  if (!window.confirm(W.MK_SURE_A + st + W.MK_SURE_B + ' ' + W.DX_SURE)) return;
  lppBusy(b, 'lpp-mk-msg');
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/marketing', { status: st, source: src })
    .then(function (a) {
      if (b) b.disabled = false;
      if (a.status === 404) return;
      if (a.status === 401) { m.innerHTML = '<a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a>'; return; }
      if (a.status !== 200 || !a.j.ok) { m.textContent = a.j.error || W.CL_FAILED; return; }
      // the copy is re-read after the write: show the saved value now, from the answer
      if (L.demo && L.demo.consent && a.j.consent) L.demo.consent.marketing = a.j.consent;
      LPX.panelMsg = { id: 'lpp-mk-msg', text: a.j.noted ? W.MK_SAVED : W.MK_SAVED_NO_NOTE };
      lppDraw();
    })
    .catch(function () { if (b) b.disabled = false; m.textContent = W.CL_FAILED; });
}
function lppMkHist() {
  var W = LPX.W, L = LPX.panel.lead, box = lppEl('lpp-mk-list'), b = lppEl('lpp-mk-hist');
  if (b) b.disabled = true;
  box.textContent = W.LOADING_NOTES;
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(L.id) + '/notes').then(function (a) {
    if (b) b.disabled = false;
    if (a.status !== 200) { box.textContent = (a.j && a.j.error) || W.NOTES_FAILED; return; }
    var list = a.j.marketing || [];
    box.innerHTML = '<h3>' + lpxEsc(W.MK_HIST) + '</h3>' + (list.length ? '<ul class="lpp-small">' + list.map(function (x) {
      return '<li>' + lpxEsc((x.at ? lpxDayWords(String(x.at).slice(0, 10)) + ' — ' : '') + x.text) + '</li>';
    }).join('') + '</ul>' : lppEmpty(W.MK_HIST_NONE));
  }).catch(function () { if (b) b.disabled = false; box.textContent = W.NOTES_FAILED; });
}

const PURE = [lcHeldText, lcResultText, lcReasonClean, lcBlock, lppMatchWords, lppDur, lppHeadLine, lppSteps];
const RUNTIME = [lppAdminPath, lppQhVal, lppWhen, lppTrailHtml, lppCommsHtml, lppEl, lppCan, lppRowOf, lppFetch, lppOpen, lppClose, lppHeadButtons, lppKv, lppSec, lppDay, lppB, lppTh, lppSecT, lppEmpty, lppTabs, lppDl, lppDraw, lppBind, lppKeepContact, lppPrefOpts,
  lppCaseTypes, lppAfterSave, lppAnswer, lppBusy, lppSavePlan, lppSaveNote, lppSaveContact, lppLoadNotes, lppMkCard, lppMkOpen, lppMkSave, lppMkHist, lcTrap, lcOpen, lcWarn, lcClose, lcSubmit];
const LPP_FUNCTIONS = PURE.concat(RUNTIME);

/** The panel + pop-up script (after buildLpxScript: it uses LPX and the lpx* helpers). */
function buildLppScript() { return LPP_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n'; }

/** The panel and pop-up containers (empty; drawn by the script). */
const LPP_HTML = '<div id="lpp-scrim" class="lpp-scrim" style="display:none"></div><aside id="lpp" class="lpp" style="display:none" aria-label="Lead"><div id="lpp-body"></div></aside>\n<div id="lc" class="lc" style="display:none"></div>';

// Phone: the panel is full screen with Back (decision 46) — CSS only, its own one 760px block.
const LPP_CSS = `
  .lpp-scrim { position:fixed; inset:0; background:rgba(15,18,24,.35); z-index:305; }
  .lpp { position:fixed; top:0; right:0; bottom:0; width:min(940px, 96vw); background:var(--lpx-bg,#f5f4f0); box-shadow:-10px 0 40px rgba(0,0,0,.18); z-index:310; display:flex; flex-direction:column; font-size:14px; line-height:1.5; color:var(--lpx-ink); }
  .lpp.open { animation:lppin .18s ease-out; }
  @keyframes lppin { from { transform:translateX(30px); opacity:.4; } to { transform:none; opacity:1; } }
  #lpp-body { display:flex; flex-direction:column; min-height:0; flex:1; }
  #lpp-body > .lpx-msg { padding:18px 22px; }
  .lpp-dh { background:#fff; border-bottom:1px solid var(--lpx-line); padding:16px 22px 0; }
  .lpp-dhrow { display:flex; align-items:flex-start; gap:12px; }
  .lpp-head { flex:1; }
  .lpp-head h2 { font-size:19px; line-height:1.15; margin:0; }
  .lpp-cline { margin-top:4px; font-size:13px; }
  .lpp-labels { margin-top:8px; display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
  .lpp-top { margin-left:auto; }
  .lpp-back { display:none; }
  .lpp-journey { display:flex; flex-wrap:wrap; align-items:stretch; margin:12px 0 6px; }
  .lpp-js { flex:1 1 130px; border:1px solid var(--lpx-line); background:#fff; padding:8px 10px; font-size:12.5px; color:var(--lpx-ink2); }
  .lpp-js + .lpp-js { border-left:0; }
  .lpp-js:first-child { border-radius:8px 0 0 8px; } .lpp-js:last-child { border-radius:0 8px 8px 0; }
  .lpp-js b { display:block; font-size:13px; color:var(--lpx-ink); }
  .lpp-js.done { background:#e7f6ee; } .lpp-js.done b { color:#067647; }
  .lpp-js.na { color:var(--lpx-muted); }
  .lpp-tabs { display:flex; gap:2px; overflow-x:auto; margin-top:6px; }
  .lpp-tabs button { border:0; background:none; padding:10px 14px; font:inherit; font-weight:600; font-size:14px; color:var(--lpx-muted); border-bottom:2px solid transparent; cursor:pointer; white-space:nowrap; min-height:42px; }
  .lpp-tabs button.on { color:var(--lpx-ink); border-bottom-color:var(--lpx-gold); }
  .lpp-dbody { overflow-y:auto; padding:18px 22px 40px; flex:1; }
  .lpp-acts { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
  .lpp-acts a.lpx-btn { text-decoration:none; }
  .lpp-grid2 { display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:14px; }
  .lpp-card { background:#fff; border:1px solid var(--lpx-line); border-radius:10px; padding:16px 18px; }
  .lpp-card h3 { font-size:16px; margin:0 0 10px; }
  .lpp-dl { display:grid; grid-template-columns:150px minmax(0, 1fr); gap:6px 14px; font-size:14px; margin:0; }
  .lpp-dl dt { color:var(--lpx-muted); } .lpp-dl dd { margin:0; }
  .lpp-why { font-size:13px; margin-top:2px; }
  .lpp-planform { margin-top:12px; padding-top:12px; border-top:1px solid var(--lpx-line2); }
  .lpp-catbtn { border:0; cursor:pointer; font:inherit; }
  .lpp-sec { margin-top:22px; }
  .lpp-sec h3 { font-size:17px; margin:0 0 10px; }
  .lpp-kv { display:flex; justify-content:space-between; gap:12px; font-size:14px; padding:2px 0; }
  .lpp-kv span { color:var(--lpx-muted); } .lpp-kv b { font-weight:600; text-align:right; }
  .lpp-form { display:flex; flex-direction:column; gap:10px; font-size:14px; }
  .lpp-form label { display:flex; flex-direction:column; gap:5px; color:var(--lpx-ink2); font-size:13px; font-weight:600; }
  .lpp-form input, .lpp-form select, .lpp-form textarea { min-height:38px; border:1px solid var(--lpx-line); background:#fff; border-radius:8px; padding:7px 10px; font:inherit; font-size:14px; font-weight:400; }
  .lpp-form textarea { min-height:80px; resize:vertical; }
  .lpp-form input[readonly] { background:#f3f4f6; }
  .lpp-cform { display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:12px 14px; background:#fff; border:1px solid var(--lpx-line); border-radius:10px; padding:16px 18px; }
  .lpp-cform > div { grid-column:1 / -1; }
  #lpp-noteform { background:#fff; border:1px solid var(--lpx-line); border-radius:10px; padding:16px 18px; }
  .lpp-note { border-left:3px solid var(--lpx-gold); background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); border-radius:0 8px 8px 0; padding:10px 14px; font-size:13.5px; margin-bottom:12px; }
  .lpp-note.red { border-left-color:#b42318; background:#fdeceb; color:#b42318; }
  .lpp-remark { white-space:pre-wrap; font-size:14px; }
  .lpp-n { border-bottom:1px solid var(--lpx-line2); padding:8px 0; }
  .lpp-matches { padding-left:18px; margin:0 0 6px; font-size:14px; }
  .lpp-tl { list-style:none; margin:0; padding:0; }
  .lpp-tl li { display:grid; grid-template-columns:120px 16px minmax(0, 1fr); gap:10px; padding:8px 0; font-size:14px; }
  .lpp-when { color:var(--lpx-muted); font-size:12.5px; text-align:right; }
  .lpp-dot { width:10px; height:10px; border-radius:50%; background:var(--lpx-gold); margin-top:5px; justify-self:center; box-shadow:0 0 0 3px var(--lpx-bg,#f5f4f0); }
  .lpp-dot.a { background:#9ca3af; }
  .lpp-qh { margin-top:10px; } .lpp-qh ul { padding-left:18px; margin:6px 0; }
  .lpp-warn { border-left:3px solid #b54708; background:#fff1e5; color:#b54708; padding:10px 14px; border-radius:0 8px 8px 0; font-size:13.5px; margin-bottom:12px; }
  .lpp-warn .lpx-btn { margin-left:6px; text-decoration:none; }
  .lpp-mnote { margin:-6px 0 12px; }
  .lpp-sect { display:flex; align-items:center; gap:10px; margin:22px 0 10px; }
  .lpp-sect h2 { font-size:17px; margin:0; }
  .lpp-b { display:inline-flex; align-items:center; gap:5px; border-radius:20px; padding:2px 10px; font-size:12.5px; font-weight:600; white-space:nowrap; line-height:1.5; }
  .lpp-b.t-ok { background:#e7f6ee; color:#067647; } .lpp-b.t-warn { background:#fff1e5; color:#b54708; } .lpp-b.t-bad { background:#fdeceb; color:#b42318; }
  .lpp-b.t-muted { background:#eeeff1; color:#4b5563; } .lpp-b.t-info { background:#e9effd; color:#1d4ed8; }
  .lpp-small { font-size:13px; margin:4px 0 0; } .lpp-tiny { font-size:12px; color:var(--lpx-muted); margin:2px 0 0; }
  .lpp-sugg { margin-top:6px; }
  .lpp-tw { background:#fff; border:1px solid var(--lpx-line); border-radius:10px; overflow-x:auto; }
  .lpp-t { width:100%; border-collapse:collapse; font-size:14px; }
  .lpp-t th { text-align:left; font-size:12.5px; color:var(--lpx-muted); font-weight:600; padding:9px 12px; border-bottom:1px solid var(--lpx-line); background:var(--lpx-panel2,#faf9f6); }
  .lpp-t td { padding:9px 12px; border-bottom:1px solid var(--lpx-line2); vertical-align:top; }
  .lpp-t tr:last-child td { border-bottom:0; }
  .lpp-inv { margin-bottom:8px; } .lpp-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .lc { position:fixed; inset:0; background:rgba(15,18,24,.4); z-index:320; display:flex; align-items:center; justify-content:center; padding:20px; }
  .lc-box { background:#fff; border-radius:14px; padding:18px 20px; width:min(620px, 100%); max-height:calc(100vh - 40px); overflow:auto; box-shadow:0 20px 60px rgba(0,0,0,.25); font-size:14px; }
  .lc-box h3 { margin:0 0 6px; font-size:17px; }
  .lc-box select { min-height:38px; border:1px solid var(--lpx-line); border-radius:8px; padding:7px 10px; font:inherit; font-size:14px; width:100%; margin-top:8px; }
  .lc-opts { display:flex; flex-direction:column; gap:6px; margin:10px 0; font-size:14px; }
  .lc-l { display:flex; flex-direction:column; gap:5px; font-size:13px; font-weight:600; color:var(--lpx-ink2); margin-top:8px; }
  .lc-l textarea { border:1px solid var(--lpx-line); border-radius:8px; padding:7px 10px; font:inherit; font-size:14px; font-weight:400; min-height:80px; }
  .lc-acts { display:flex; gap:8px; justify-content:flex-end; align-items:center; margin-top:12px; flex-wrap:wrap; }
  button.lpx-pill.cat { cursor:pointer; font-family:inherit; }
  @media (max-width: 760px) {
    .lpp { width:100%; }
    .lpp-dh { padding:10px 14px 0; }
    .lpp-dbody { padding:14px 14px 60px; }
    .lpp-dhrow { flex-direction:column-reverse; }
    .lpp-top { margin-left:0; }
    .lpp-x { display:none; } .lpp-back { display:inline; }
    .lpp-grid2, .lpp-cform { grid-template-columns:minmax(0, 1fr); }
    .lpp-dl { grid-template-columns:minmax(0, 1fr); } .lpp-dl dt { margin-top:6px; }
    .lpp-tl li { grid-template-columns:86px 12px minmax(0, 1fr); }
    .lpp-form input, .lpp-form select, .lpp-form textarea { font-size:16px; }
  }
`;

module.exports = { buildLppScript, LPP_FUNCTIONS, PURE, RUNTIME, LPP_HTML, LPP_CSS, lcHeldText, lcResultText, lcReasonClean, lcBlock, lppMatchWords };
