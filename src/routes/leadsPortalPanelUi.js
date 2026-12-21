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
    LPX.panel = a.j; if (a.j.lead && a.j.lead.contact) { var C0 = a.j.lead.contact; LPX.panel.was = { fullName: C0.fullName, email: C0.email, phone: C0.phone, sourceChannel: C0.sourceChannel, caseTypeInterest: C0.caseTypeInterest, referredBy: C0.referredBy }; } lppDraw();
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
function lppTabs() {
  var W = LPX.W, on = LPX.panelTab || 'overview';
  return '<div class="lpp-tabs" role="tablist">' + ['overview', 'history', 'appts', 'comms'].map(function (k) {
    return '<button type="button" role="tab" aria-selected="' + (on === k ? 'true' : 'false') + '" class="' + (on === k ? 'on' : '') + '" data-ptab="' + k + '">' + lpxEsc(W.DM_TABS[k]) + '</button>';
  }).join('') + '</div>';
}
function lppDl(pairs) {
  var h = pairs.filter(function (p) { return p && p[1]; }).map(function (p) { return '<dt>' + lpxEsc(p[0]) + '</dt><dd>' + p[1] + '</dd>'; }).join('');
  return h ? '<dl class="lpp-dl">' + h + '</dl>' : '';
}
function lppDraw() {
  var W = LPX.W, P = LPX.panel, L = P.lead, can = lppCan(), edit = can && L.open && !L.closed, tab = LPX.panelTab || 'overview';
  var row = lppRowOf(L.id) || L, C = L.contact, F = L.facts;
  var h = [];
  // the white header band: name, contact line, labels, Close; the journey; the tabs
  var badges = lpxBadges(row, LPX.data.today, Date.now(), W).map(function (x) { return ' ' + lpxPill(x.cls, x.text); }).join('');
  var line = [];
  if (C) { line.push(C.email || W.DM_NO_EMAIL); line.push(C.phone || W.DM_NO_PHONE); }
  if (F.country) line.push(F.country);
  if (L.createdDay) line.push(W.COLS.received + ' ' + lpxDayWords(L.createdDay));
  h.push('<div class="lpp-dh"><div class="lpp-dhrow"><div class="lpp-head"><h2>' + lpxEsc(L.name || '—') + '</h2>'
    + (line.length ? '<div class="lpx-msg lpp-cline">' + lpxEsc(line.join(' · ')) + '</div>' : '')
    + '<div class="lpp-labels">' + lpxCatBtn(L.home, ' id="lpp-cat" title="' + lpxEsc(W.CHANGE_CAT) + '"') + ' '
    + lpxPill('stg st-' + lpxEsc(lpxStageOf(L)), lpxStageWord(lpxStageOf(L))) + badges + '</div></div>'
    + lppHeadButtons() + '</div>'
    + '<div class="lpp-journey" aria-label="' + lpxEsc(W.SEC.journey) + '">' + L.journey.map(function (s) {
      return '<div class="lpp-js ' + (s.done ? 'done' : 'na') + '"><b>' + (s.done ? '✓ ' : '') + lpxEsc(W.JOURNEY[s.key]) + '</b>' + lpxEsc(s.done && s.day ? lpxDayWords(s.day) : '') + '</div>';
    }).join('') + '</div>' + lppTabs() + '</div>');
  var b = [];
  if (L.closed) b.push('<div class="lpp-note">' + lpxEsc(W.CLOSED_RO) + '</div>');
  else if (!can) b.push('<div class="lpp-note"><a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a></div>');
  if (L.heldBy === 'review') b.push('<div class="lpp-note red">' + lpxEsc(lcHeldText(L.heldWhy, W)) + '</div>');
  if (tab === 'overview') {
    // action buttons in a row (demo), then the two cards side by side
    b.push('<div class="lpp-acts"><button type="button" class="lpx-btn" id="lpp-cat2">' + lpxEsc(W.CHANGE_CAT) + '</button>'
      + (edit ? '<button type="button" class="lpx-btn" id="lpp-note-go">' + lpxEsc(W.DM_ADD_NOTE) + '</button>' : '')
      + '<a class="lpx-btn" href="/admin/lead/' + encodeURIComponent(L.id) + '" target="_blank" rel="noopener">' + lpxEsc(W.OPEN_LEAD) + ' ↗</a></div>');
    var tm = lpxTimeWords(row.createdAt);
    var enq = lppDl([
      [W.COLS.received, L.createdDay ? lpxEsc(lpxDayWords(L.createdDay) + (tm ? ' · ' + tm : '')) : ''],
      [W.FACT.service, lpxEsc(F.service)],
      [W.FACT.source, F.source ? lpxSrcChip(F.source, W) : ''],
      [W.FACT.referredBy, lpxEsc(F.referredBy)],
      [W.FACT.priority, lpxEsc(F.priority)],
      [W.FACT.country, lpxEsc(F.country)],
      [W.FACT.status, L.status && L.status.label ? lpxEsc(L.status.label) : ''],
      [W.DATES.deadline, L.dates.deadline ? lpxEsc(lpxDayWords(L.dates.deadline)) : ''],
    ]);
    var pl = L.plan, rs = pl.reason;
    var qual = lppDl([
      [W.PLAN.category, lpxCatBtn(L.home, ' data-lppcat="1"') + (rs ? '<div class="lpx-sub">' + lpxEsc([rs.by, rs.at ? lpxDayWords(new Date(rs.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div>' + (rs.why ? '<div class="lpp-why">“' + lpxEsc(rs.why) + '”</div>' : '') : '<div class="lpx-sub">' + lpxEsc(W.PLAN.none) + '</div>')],
      [W.FACT.stage, lpxEsc(lpxStageWord(lpxStageOf(L)))],
      [W.FACT.owner, '<span class="lpx-own">' + lpxAvatar(L.owner, 'sm') + lpxEsc(L.owner || W.NO_OWNER) + '</span>'],
      [W.PLAN.next, lpxEsc(LPX.NEXT[pl.next] || pl.next || '—')],
      [W.PLAN.due, pl.due ? '<span class="' + (L.overdue ? 'lpx-due-over' : '') + '">' + lpxEsc(lpxDayWords(pl.due)) + '</span>' : '—'],
    ]);
    if (edit && pl.ok) {
      var owners = ['<option value="">' + lpxEsc(W.OWNER_PICK) + '</option>'].concat(P.options.owners.map(function (o) { return '<option' + (o === L.owner ? ' selected' : '') + '>' + lpxEsc(o) + '</option>'; }));
      if (L.owner && P.options.owners.indexOf(L.owner) < 0) owners.push('<option selected>' + lpxEsc(L.owner) + '</option>');
      var nexts = ['<option value="">' + lpxEsc(W.NEXT_PICK) + '</option>'].concat(pl.nextChoices.map(function (k) { return '<option value="' + lpxEsc(k) + '"' + (k === pl.next ? ' selected' : '') + '>' + lpxEsc(LPX.NEXT[k] || k) + '</option>'; }));
      qual += '<div class="lpp-form lpp-planform"><label>' + lpxEsc(W.FACT.owner) + ' <select id="lpp-owner">' + owners.join('') + '</select></label>'
        + '<label>' + lpxEsc(W.PLAN.next) + ' <select id="lpp-next">' + nexts.join('') + '</select></label>'
        + '<label>' + lpxEsc(W.PLAN.due) + ' <input type="date" id="lpp-due" min="' + lpxEsc(LPX.data.today) + '" value="' + lpxEsc(pl.due || '') + '"></label>'
        + '<div><button type="button" class="lpx-btn" id="lpp-plan-save">' + lpxEsc(W.SAVE_PLAN) + '</button> <span id="lpp-plan-msg" class="lpx-msg" role="status"></span></div></div>';
    }
    b.push('<div class="lpp-grid2"><div class="lpp-card"><h3>' + lpxEsc(W.DM_ENQUIRY) + '</h3>' + enq + '</div><div class="lpp-card"><h3>' + lpxEsc(W.DM_QUAL_OWN) + '</h3>' + qual + '</div></div>');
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
        + (C.locks.fullName ? '<div class="lpx-sub">' + lpxEsc(W.CONTACT_LOCK) + '</div>' : '')
        + (edit ? '<div><button type="button" class="lpx-btn" id="lpp-c-save">' + lpxEsc(W.SAVE_DETAILS) + '</button> <span id="lpp-c-msg" class="lpx-msg" role="status"></span></div>' : '') + '</div>'));
    }
    // possible matches
    var msAll = L.matches || [], ms = msAll.slice(0, 10), msMore = msAll.length - ms.length;   // owner 12-20: first 10, then 'and N more'
    b.push(lppSec(W.SEC.matches, ms.length ? '<ul class="lpp-matches">' + ms.map(function (m) {
      return '<li><a href="' + lpxEsc(String(m.link || '').indexOf('/admin/') === 0 ? m.link : '#') + '" target="_blank" rel="noopener">' + lpxEsc(m.name || '—') + '</a> <span class="lpx-sub">' + lpxEsc(lppMatchWords(m, W)) + '</span>'
        + (m.caseMissing ? ' ' + lpxPill('grey', W.CASE_NOT_FOUND) : '') + '</li>';
    }).join('') + (msMore > 0 ? '<li class="lpx-sub">' + lpxEsc(W.MATCHES_MORE_A + msMore + W.MATCHES_MORE_B) + '</li>' : '') + '</ul><div class="lpx-sub">' + lpxEsc(W.MATCHES_NOTE) + '</div>' : '<div class="lpx-sub">' + lpxEsc(W.NO_MATCHES) + '</div>'));
  } else if (tab === 'history') {
    // key dates as the demo's timeline, newest first; the last remark in full; the notes (one Monday call, only when pressed)
    var D = L.dates, ev = [];
    ['created', 'invite', 'slot', 'held', 'retainerSent', 'retainerSigned', 'deadline'].forEach(function (k) { if (D[k]) ev.push({ k: k, d: D[k] }); });
    ev.sort(function (x, y) { return x.d < y.d ? 1 : x.d > y.d ? -1 : 0; });
    b.push(lppSec(W.SEC.dates, ev.length ? '<ul class="lpp-tl">' + ev.map(function (e) {
      return '<li><span class="lpp-when">' + lpxEsc(lpxDayWords(e.d)) + '</span><span class="lpp-dot"></span><div><b>' + lpxEsc(W.DATES[e.k]) + '</b></div></li>';
    }).join('') + '</ul>' : ''));
    var rm = L.lastRemark;
    if (rm) b.push(lppSec(W.SEC.remark, '<div class="lpp-remark">' + lpxEsc(rm.text || rm.label) + '</div><div class="lpx-sub">' + lpxEsc([rm.by, rm.at ? lpxDayWords(new Date(rm.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div>'));
    b.push(lppSec(W.SEC.notes, '<button type="button" class="lpx-btn" id="lpp-notes-btn">' + lpxEsc(W.LOAD_NOTES) + '</button><div id="lpp-notes"></div>'));
  } else if (tab === 'appts') {
    var B = L.booking;
    var bookHtml = lppDl([[W.BOOK.status, lpxEsc(B.status)], [W.BOOK.slot, lpxEsc(B.slot)], [W.BOOK.type, lpxEsc(B.type)], [W.BOOK.consultant, lpxEsc(B.consultant)], [W.BOOK.outcome, lpxEsc(B.outcome)], [W.BOOK.followUp, B.followUp ? lpxEsc(lpxDayWords(B.followUp)) : '']]);
    b.push('<div class="lpp-card"><h3>' + lpxEsc(W.SEC.booking) + '</h3>' + (bookHtml || '<div class="lpx-sub">' + lpxEsc(W.BOOK.none) + '</div>') + '</div>');
  } else {
    var I = L.invites;
    var invHtml = I && I.invite ? lppDl([[W.INV.invite, lpxEsc(lppDay(I.invite))], [W.INV.r1, lpxEsc(lppDay(I.r1))], [W.INV.r2, lpxEsc(lppDay(I.r2))], [W.INV.r3, lpxEsc(lppDay(I.r3))], [W.INV.expired, lpxEsc(lppDay(I.expired))]]) : '<div class="lpx-sub">' + lpxEsc(W.INV.none) + '</div>';
    b.push('<div class="lpp-card"><h3>' + lpxEsc(W.SEC.invites) + '</h3>' + invHtml + '</div>');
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
  Array.prototype.forEach.call(document.querySelectorAll('[data-lppcat]'), function (x) { x.onclick = function () { lcOpen(LPX.panel.lead.id); }; });
  Array.prototype.forEach.call(document.querySelectorAll('[data-ptab]'), function (t) {
    t.onclick = function () { if (LPX.panel) { if (LPX.panelTab === 'overview' && LPX.panel.lead.contact) lppKeepContact(); LPX.panelTab = t.getAttribute('data-ptab'); lppDraw(); } };
  });
  var ng = lppEl('lpp-note-go'); if (ng) ng.onclick = function () { var f = lppEl('lpp-note-text'); if (f) { if (f.scrollIntoView) f.scrollIntoView({ block: 'center' }); if (f.focus) f.focus(); } };
  var ps = lppEl('lpp-plan-save'); if (ps) ps.onclick = lppSavePlan;
  var ns = lppEl('lpp-note-save'); if (ns) ns.onclick = lppSaveNote;
  var cs = lppEl('lpp-c-save'); if (cs) cs.onclick = lppSaveContact;
  var nb = lppEl('lpp-notes-btn'); if (nb) nb.onclick = lppLoadNotes;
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
    box.innerHTML = list.length ? list.map(function (n) {
      return '<div class="lpp-n"><div class="lpx-sub">' + lpxEsc([n.by, n.at ? lpxDayWords(String(n.at).slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div><div class="lpp-remark">' + lpxEsc(n.body) + '</div></div>';
    }).join('') : '<div class="lpx-sub">' + lpxEsc(W.NO_NOTES) + '</div>';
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
function lcOpen(id) {
  var W = LPX.W, row = lppRowOf(id);
  if (!row) return;
  LPX.lc = { id: String(id), row: row, pick: '', opener: document.activeElement };
  var block = lcBlock(row, W, LPX.CAT), can = lppCan();
  var opts = LPX.CATORDER.map(function (k) {
    return '<label class="lc-opt cat-' + lpxEsc(k) + '"><input type="radio" name="lc-cat" value="' + lpxEsc(k) + '"> ' + lpxEsc(LPX.CAT[k]) + '</label>';
  }).join('');
  var h = '<div class="lc-box" role="dialog" aria-modal="true" aria-labelledby="lc-title"><h3 id="lc-title">' + lpxEsc(W.CL_TITLE) + '</h3>'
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

const PURE = [lcHeldText, lcResultText, lcReasonClean, lcBlock, lppMatchWords];
const RUNTIME = [lppEl, lppCan, lppRowOf, lppFetch, lppOpen, lppClose, lppHeadButtons, lppKv, lppSec, lppDay, lppTabs, lppDl, lppDraw, lppBind, lppKeepContact,
  lppCaseTypes, lppAfterSave, lppAnswer, lppBusy, lppSavePlan, lppSaveNote, lppSaveContact, lppLoadNotes, lcTrap, lcOpen, lcWarn, lcClose, lcSubmit];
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
