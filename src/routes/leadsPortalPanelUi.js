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
  LPX.panelId = String(id); LPX.panel = null;
  var box = lppEl('lpp');
  box.style.display = '';
  box.className = 'lpp open';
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
  lppEl('lpp-body').innerHTML = '';
}
function lppHeadButtons() {
  var W = LPX.W;
  return '<div class="lpp-top"><button type="button" class="lpx-btn lpp-close" id="lpp-close" aria-label="' + lpxEsc(W.CLOSE_PANEL) + '"><span class="lpp-x">×</span><span class="lpp-back">‹ ' + lpxEsc(W.PANEL_BACK) + '</span></button></div>';
}
function lppKv(label, value) { return value ? '<div class="lpp-kv"><span>' + lpxEsc(label) + '</span><b>' + lpxEsc(value) + '</b></div>' : ''; }
function lppSec(title, inner) { return inner ? '<section class="lpp-sec"><h3>' + lpxEsc(title) + '</h3>' + inner + '</section>' : ''; }
function lppDay(d) { return d && d !== '?' ? lpxDayWords(d) : (d === '?' ? '—' : ''); }
function lppDraw() {
  var W = LPX.W, P = LPX.panel, L = P.lead, can = lppCan(), edit = can && L.open && !L.closed;
  var h = [lppHeadButtons()];
  var badges = lpxBadges(lppRowOf(L.id) || L, LPX.data.today, Date.now(), W).map(function (x) { return ' ' + lpxPill(x.cls, x.text); }).join('');
  h.push('<div class="lpp-head"><h2>' + lpxEsc(L.name || '—') + '</h2><div>'
    + '<button type="button" class="lpx-pill cat cat-' + lpxEsc(L.home || 'none') + ' lpp-catbtn" id="lpp-cat" title="' + lpxEsc(W.CHANGE_CAT) + '">' + lpxEsc(lpxCatWord(L.home)) + '</button> '
    + lpxPill('stg st-' + lpxEsc(lpxStageOf(L)), lpxStageWord(lpxStageOf(L))) + badges + '</div>'
    + (L.status && L.status.label ? '<div class="lpx-sub">' + lpxEsc(W.FACT.status + ': ' + L.status.label) + '</div>' : '')
    + '<div><a class="lpx-link" href="/admin/lead/' + encodeURIComponent(L.id) + '" target="_blank" rel="noopener">' + lpxEsc(W.OPEN_LEAD) + ' ↗</a></div></div>');
  if (L.closed) h.push('<div class="lpp-note">' + lpxEsc(W.CLOSED_RO) + '</div>');
  else if (!can) h.push('<div class="lpp-note"><a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a></div>');
  if (L.heldBy === 'review') h.push('<div class="lpp-note red">' + lpxEsc(lcHeldText(L.heldWhy, W)) + '</div>');
  // journey
  h.push(lppSec(W.SEC.journey, '<ol class="lpp-journey">' + L.journey.map(function (s) {
    return '<li class="' + (s.done ? 'done' : '') + '"><b>' + lpxEsc(W.JOURNEY[s.key]) + '</b><span>' + lpxEsc(s.done && s.day ? lpxDayWords(s.day) : '') + '</span></li>';
  }).join('') + '</ol>'));
  // the Lead plan
  var pl = L.plan, rs = pl.reason;
  var planHtml = lppKv(W.PLAN.category, lpxCatWord(L.home))
    + (rs ? lppKv(W.PLAN.why, rs.why) + lppKv(W.PLAN.by, rs.by) + lppKv(W.PLAN.at, rs.at ? lpxDayWords(new Date(rs.at).toISOString().slice(0, 10)) : '') : '<div class="lpx-sub">' + lpxEsc(W.PLAN.none) + '</div>')
    + lppKv(W.FACT.owner, L.owner || W.NO_OWNER) + lppKv(W.PLAN.next, LPX.NEXT[pl.next] || pl.next || '—') + lppKv(W.PLAN.due, pl.due ? lpxDayWords(pl.due) : '—');
  if (edit && pl.ok) {
    var owners = ['<option value="">' + lpxEsc(W.OWNER_PICK) + '</option>'].concat(P.options.owners.map(function (o) { return '<option' + (o === L.owner ? ' selected' : '') + '>' + lpxEsc(o) + '</option>'; }));
    if (L.owner && P.options.owners.indexOf(L.owner) < 0) owners.push('<option selected>' + lpxEsc(L.owner) + '</option>');
    var nexts = ['<option value="">' + lpxEsc(W.NEXT_PICK) + '</option>'].concat(pl.nextChoices.map(function (k) { return '<option value="' + lpxEsc(k) + '"' + (k === pl.next ? ' selected' : '') + '>' + lpxEsc(LPX.NEXT[k] || k) + '</option>'; }));
    planHtml += '<div class="lpp-form"><label>' + lpxEsc(W.FACT.owner) + ' <select id="lpp-owner">' + owners.join('') + '</select></label>'
      + '<label>' + lpxEsc(W.PLAN.next) + ' <select id="lpp-next">' + nexts.join('') + '</select></label>'
      + '<label>' + lpxEsc(W.PLAN.due) + ' <input type="date" id="lpp-due" min="' + lpxEsc(LPX.data.today) + '" value="' + lpxEsc(pl.due || '') + '"></label>'
      + '<button type="button" class="lpx-btn" id="lpp-plan-save">' + lpxEsc(W.SAVE_PLAN) + '</button> <span id="lpp-plan-msg" class="lpx-msg" role="status"></span></div>';
  }
  h.push(lppSec(W.SEC.plan, planHtml));
  // facts
  var F = L.facts;
  h.push(lppSec(W.SEC.facts, lppKv(W.FACT.service, F.service) + lppKv(W.FACT.source, F.source) + lppKv(W.FACT.referredBy, F.referredBy) + lppKv(W.FACT.priority, F.priority) + lppKv(W.FACT.country, F.country)));
  // invitations
  var I = L.invites;
  var invHtml = I && I.invite ? lppKv(W.INV.invite, lppDay(I.invite)) + lppKv(W.INV.r1, lppDay(I.r1)) + lppKv(W.INV.r2, lppDay(I.r2)) + lppKv(W.INV.r3, lppDay(I.r3)) + lppKv(W.INV.expired, lppDay(I.expired)) : '<div class="lpx-sub">' + lpxEsc(W.INV.none) + '</div>';
  h.push(lppSec(W.SEC.invites, invHtml));
  // booking
  var B = L.booking;
  var bookHtml = lppKv(W.BOOK.status, B.status) + lppKv(W.BOOK.slot, B.slot) + lppKv(W.BOOK.type, B.type) + lppKv(W.BOOK.consultant, B.consultant) + lppKv(W.BOOK.outcome, B.outcome) + lppKv(W.BOOK.followUp, B.followUp ? lpxDayWords(B.followUp) : '');
  h.push(lppSec(W.SEC.booking, bookHtml || '<div class="lpx-sub">' + lpxEsc(W.BOOK.none) + '</div>'));
  // key dates
  var D = L.dates, dh = '';
  ['created', 'invite', 'slot', 'held', 'retainerSent', 'retainerSigned', 'deadline'].forEach(function (k) { if (D[k]) dh += lppKv(W.DATES[k], lpxDayWords(D[k])); });
  h.push(lppSec(W.SEC.dates, dh));
  // the last remark, in full
  var rm = L.lastRemark;
  if (rm) h.push(lppSec(W.SEC.remark, '<div class="lpp-remark">' + lpxEsc(rm.text || rm.label) + '</div><div class="lpx-sub">' + lpxEsc([rm.by, rm.at ? lpxDayWords(new Date(rm.at).toISOString().slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</div>'));
  // add a note (a remark)
  if (edit) {
    var pre = ['<option value="">' + lpxEsc(W.NOTE_PRESET) + '</option>'].concat(P.options.remarks.map(function (r) { return '<option value="' + lpxEsc(r.key) + '">' + lpxEsc(r.label) + '</option>'; }));
    h.push(lppSec(W.SEC.note, '<div class="lpp-form"><select id="lpp-note-preset">' + pre.join('') + '</select><textarea id="lpp-note-text" maxlength="2000" rows="3" placeholder="' + lpxEsc(W.NOTE_TEXT_PH) + '"></textarea>'
      + '<button type="button" class="lpx-btn" id="lpp-note-save">' + lpxEsc(W.NOTE_POST) + '</button> <span id="lpp-note-msg" class="lpx-msg" role="status"></span></div>'));
  }
  // contact details (Monday sign-in only; fetched with the panel, never in the list rows)
  if (L.contact) {
    var C = L.contact, CL = W.CONTACT_LABELS, ro = function (k) { return C.locks[k] || !edit ? ' readonly' : ''; };
    var srcs = P.options.sources.slice(); if (C.sourceChannel && srcs.indexOf(C.sourceChannel) < 0) srcs.push(C.sourceChannel);
    var ref = P.options.referral || { employees: [], clients: [] };
    var refHtml = '';
    if (C.sourceChannel === ref.employee) {
      var emps = ref.employees.slice(); if (C.referredBy && emps.indexOf(C.referredBy) < 0) emps.push(C.referredBy);
      refHtml = '<label>' + lpxEsc(W.COLS.referredBy) + ' <select id="lpp-c-ref"' + (edit ? '' : ' disabled') + '><option value=""></option>' + emps.map(function (n) { return '<option' + (n === C.referredBy ? ' selected' : '') + '>' + lpxEsc(n) + '</option>'; }).join('') + '</select></label>';
    } else refHtml = '<label>' + lpxEsc(W.COLS.referredBy) + ' <input id="lpp-c-ref" maxlength="120" value="' + lpxEsc(C.referredBy) + '"' + (edit ? '' : ' readonly') + '></label>';
    h.push(lppSec(W.SEC.contact, '<div class="lpp-form">'
      + '<label>' + lpxEsc(CL.fullName) + ' <input id="lpp-c-name" maxlength="120" value="' + lpxEsc(C.fullName) + '"' + ro('fullName') + '></label>'
      + '<label>' + lpxEsc(CL.email) + ' <input id="lpp-c-email" type="email" maxlength="200" value="' + lpxEsc(C.email) + '"' + ro('email') + '></label>'
      + '<label>' + lpxEsc(CL.phone) + ' <input id="lpp-c-phone" type="tel" maxlength="40" value="' + lpxEsc(C.phone) + '"' + ro('phone') + '></label>'
      + '<label>' + lpxEsc(CL.sourceChannel) + ' <select id="lpp-c-source"' + (edit ? '' : ' disabled') + '>' + srcs.map(function (x) { return '<option' + (x === C.sourceChannel ? ' selected' : '') + '>' + lpxEsc(x) + '</option>'; }).join('') + '</select></label>'
      + refHtml
      + '<label>' + lpxEsc(CL.caseTypeInterest) + ' <select id="lpp-c-type"' + (edit ? '' : ' disabled') + '><option value="">' + lpxEsc(W.NOT_SURE) + '</option>' + (C.caseTypeInterest ? '<option selected>' + lpxEsc(C.caseTypeInterest) + '</option>' : '') + '</select></label>'
      + (C.locks.fullName ? '<div class="lpx-sub">' + lpxEsc(W.CONTACT_LOCK) + '</div>' : '')
      + (edit ? '<button type="button" class="lpx-btn" id="lpp-c-save">' + lpxEsc(W.SAVE_DETAILS) + '</button> <span id="lpp-c-msg" class="lpx-msg" role="status"></span>' : '') + '</div>'));
  }
  // possible matches
  var msAll = L.matches || [], ms = msAll.slice(0, 10), msMore = msAll.length - ms.length;   // owner 12-20: first 10, then 'and N more'
  h.push(lppSec(W.SEC.matches, ms.length ? '<ul class="lpp-matches">' + ms.map(function (m) {
    return '<li><a href="' + lpxEsc(String(m.link || '').indexOf('/admin/') === 0 ? m.link : '#') + '" target="_blank" rel="noopener">' + lpxEsc(m.name || '—') + '</a> <span class="lpx-sub">' + lpxEsc(lppMatchWords(m, W)) + '</span>'
      + (m.caseMissing ? ' ' + lpxPill('grey', W.CASE_NOT_FOUND) : '') + '</li>';
  }).join('') + (msMore > 0 ? '<li class="lpx-sub">' + lpxEsc(W.MATCHES_MORE_A + msMore + W.MATCHES_MORE_B) + '</li>' : '') + '</ul><div class="lpx-sub">' + lpxEsc(W.MATCHES_NOTE) + '</div>' : '<div class="lpx-sub">' + lpxEsc(W.NO_MATCHES) + '</div>'));
  // notes: one Monday call, only when pressed
  h.push(lppSec(W.SEC.notes, '<button type="button" class="lpx-btn" id="lpp-notes-btn">' + lpxEsc(W.LOAD_NOTES) + '</button><div id="lpp-notes"></div>'));
  lppEl('lpp-body').innerHTML = h.join('');
  lppBind();
  if (LPX.panelMsg) { var pm = lppEl(LPX.panelMsg.id); if (pm) pm.textContent = LPX.panelMsg.text; LPX.panelMsg = null; }
  if (L.contact && edit) lppCaseTypes(L.contact.caseTypeInterest);
}
function lppBind() {
  var c = lppEl('lpp-close'); if (c) c.onclick = lppClose;
  var cat = lppEl('lpp-cat'); if (cat) cat.onclick = function () { lcOpen(LPX.panel.lead.id); };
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
const RUNTIME = [lppEl, lppCan, lppRowOf, lppFetch, lppOpen, lppClose, lppHeadButtons, lppKv, lppSec, lppDay, lppDraw, lppBind, lppKeepContact,
  lppCaseTypes, lppAfterSave, lppAnswer, lppBusy, lppSavePlan, lppSaveNote, lppSaveContact, lppLoadNotes, lcTrap, lcOpen, lcWarn, lcClose, lcSubmit];
const LPP_FUNCTIONS = PURE.concat(RUNTIME);

/** The panel + pop-up script (after buildLpxScript: it uses LPX and the lpx* helpers). */
function buildLppScript() { return LPP_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n'; }

/** The panel and pop-up containers (empty; drawn by the script). */
const LPP_HTML = '<aside id="lpp" class="lpp" style="display:none" aria-label="Lead"><div id="lpp-body"></div></aside>\n<div id="lc" class="lc" style="display:none"></div>';

// Phone: the panel is full screen with Back (decision 46) — CSS only, its own one 760px block.
const LPP_CSS = `
  .lpp { position:fixed; top:0; right:0; bottom:0; width:min(480px, 100%); background:#fff; border-left:1px solid var(--lpx-line); box-shadow:-12px 0 32px rgba(15,23,42,.12); z-index:60; overflow:auto; padding:14px 18px 40px; }
  .lpp-top { display:flex; justify-content:flex-end; }
  .lpp-back { display:none; }
  .lpp-head h2 { font-size:19px; margin:4px 0 6px; }
  .lpp-catbtn { border:0; cursor:pointer; font:inherit; font-size:10.5px; font-weight:700; }
  .lpp-sec { border-top:1px solid var(--lpx-line2); margin-top:12px; padding-top:10px; }
  .lpp-sec h3 { font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--lpx-muted); margin:0 0 6px; }
  .lpp-kv { display:flex; justify-content:space-between; gap:12px; font-size:13px; padding:2px 0; }
  .lpp-kv span { color:var(--lpx-muted); } .lpp-kv b { font-weight:600; text-align:right; }
  .lpp-journey { display:flex; gap:4px; list-style:none; padding:0; margin:0; }
  .lpp-journey li { flex:1; border-top:4px solid var(--lpx-line); padding-top:4px; font-size:11.5px; color:var(--lpx-muted); display:flex; flex-direction:column; }
  .lpp-journey li.done { border-top-color:var(--lpx-gold); color:var(--lpx-ink); }
  .lpp-form { display:flex; flex-direction:column; gap:6px; font-size:13px; }
  .lpp-form label { display:flex; flex-direction:column; gap:2px; color:var(--lpx-ink2); }
  .lpp-form input, .lpp-form select, .lpp-form textarea { border:1px solid var(--lpx-line); border-radius:8px; padding:6px 8px; font:inherit; }
  .lpp-form input[readonly] { background:#f3f4f6; }
  .lpp-note { background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); border-radius:8px; padding:7px 10px; font-size:12.5px; margin-top:8px; }
  .lpp-note.red { background:#fdeceb; color:#b42318; }
  .lpp-remark { white-space:pre-wrap; font-size:13px; }
  .lpp-n { border-bottom:1px solid var(--lpx-line2); padding:6px 0; }
  .lpp-matches { padding-left:18px; margin:0; font-size:13px; }
  .lc { position:fixed; inset:0; background:rgba(15,23,42,.35); z-index:70; display:flex; align-items:center; justify-content:center; }
  .lc-box { background:#fff; border-radius:14px; padding:18px 20px; width:min(460px, 94%); max-height:92vh; overflow:auto; }
  .lc-box h3 { margin:0 0 6px; font-size:17px; }
  .lc-opts { display:flex; flex-direction:column; gap:4px; margin:10px 0; font-size:13.5px; }
  .lc-l { display:flex; flex-direction:column; gap:4px; font-size:13px; margin-top:8px; }
  .lc-l textarea { border:1px solid var(--lpx-line); border-radius:8px; padding:6px 8px; font:inherit; }
  .lc-acts { display:flex; gap:8px; justify-content:flex-end; align-items:center; margin-top:12px; flex-wrap:wrap; }
  button.lpx-pill.cat { border:0; cursor:pointer; font-family:inherit; }
  @media (max-width: 760px) {
    .lpp { width:100%; border-left:0; padding:10px 14px 60px; }
    .lpp-top { justify-content:flex-start; }
    .lpp-x { display:none; } .lpp-back { display:inline; }
    .lpp-form input, .lpp-form select, .lpp-form textarea { font-size:16px; }
  }
`;

module.exports = { buildLppScript, LPP_FUNCTIONS, PURE, RUNTIME, LPP_HTML, LPP_CSS, lcHeldText, lcResultText, lcReasonClean, lcBlock, lppMatchWords };
