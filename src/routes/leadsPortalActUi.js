'use strict';

/**
 * The new Leads page, exact-demo steps 5-7 (LEADS_NEW_LOOK only; owner 12-21 'approve all ★', choices 3A, 4A, 5A).
 *
 * Step 5 (3A): Owner / Next action / Due change straight in the table row, in the demo's in-row select look
 *   (pages-leads.js:78-80, app.css select.inl). Each change goes through the SAME address and checks as the panel's
 *   Lead plan save (POST /api/leads-portal/panel/:id/plan: the Lead plan revision, "changed by someone else", the Monday
 *   sign-in, LEAD_QUALIFY). Signed out: greyed. No stage picker.
 * Step 6 (4A): the panel's four buttons — Prepare booking invitation, Refer to webinar pipeline, Send webinar email,
 *   Record closure — each opens a small box that says what will happen, and every press asks "Are you sure?" again.
 *   The four addresses each run ONE action fixed on the server (leadsPortalRoutes PANEL_ACTIONS).
 * Step 7 (5A): Book consultation, Create retainer, Record refund, Mark signed, Cancel and Open booking page as this
 *   client only OPEN the right existing page. The client's own booking link is never put on this page.
 *
 * Browser code written as real functions and sent with Function.prototype.toString (the same rules as leadsPortalUi:
 * no backtick, no dollar-brace, no backslash; no addEventListener('change'); pickers use el.onchange / el.onclick).
 */

// ── Pure helpers (also run in Node by the tests) ─────────────────────────────

function lpaEsc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
/** Is this row's Lead plan open to a quick change? (the switch, an open lead, a plan the app can read) */
function lpaRowOpen(row, CFG) {
  return !!(CFG && CFG.qualify && row && row.home !== 'closed' && row.home !== 'not-wanted' && !row.closed && row.planRev != null);
}
/** The next steps a row may pick (the panel's rule: Getting information = get the information; otherwise the chart's four). */
function lpaChoices(row, CFG) { return row && row.home === 'getting-info' ? CFG.nextInfo.slice() : CFG.nextAll.slice(); }
/**
 * The in-row control for Owner / Next action / Due, or '' (then the cell is today's text).
 * ctx: { W, CFG, NEXT, signed, roster, today }
 */
function lpaQuick(row, col, ctx) {
  if ((col !== 'owner' && col !== 'next' && col !== 'due') || !lpaRowOpen(row, ctx.CFG)) return '';
  var W = ctx.W, id = lpaEsc(String(row.id)), name = String(row.name || '');
  var off = ctx.signed ? '' : ' disabled title="' + lpaEsc(W.SIGN_IN_CHANGE) + '"';
  var base = ' class="lpx-inl" data-qc="' + col + '" data-id="' + id + '"' + off;
  if (col === 'owner') {
    var names = (ctx.roster || []).slice();
    if (row.owner && names.indexOf(row.owner) < 0) names.push(row.owner);
    var o = (row.owner ? '' : '<option value="" selected>' + lpaEsc(W.NO_OWNER) + '</option>') + names.map(function (n) {
      return '<option' + (n === row.owner ? ' selected' : '') + '>' + lpaEsc(n) + '</option>';
    }).join('');
    return '<select' + base + ' aria-label="' + lpaEsc(W.DX_QC_OWNER_FOR + name) + '">' + o + '</select>';
  }
  if (col === 'next') {
    var keys = lpaChoices(row, ctx.CFG), cur = String(row.nextStep || '');
    var n = (keys.indexOf(cur) < 0 ? '<option value="" selected>' + lpaEsc(cur ? (ctx.NEXT[cur] || cur) : W.NEXT_PICK) + '</option>' : '') + keys.map(function (k) {
      return '<option value="' + lpaEsc(k) + '"' + (k === cur ? ' selected' : '') + '>' + lpaEsc(ctx.NEXT[k] || k) + '</option>';
    }).join('');
    return '<select' + base + ' aria-label="' + lpaEsc(W.DX_QC_NEXT_FOR + name) + '">' + n + '</select>';
  }
  // Due: only with a next step to date (the demo shows a dash for "None"); Close has no date
  if (!row.nextStep || row.nextStep === 'close' || row.nextStep === 'none') return '';
  return '<input type="date"' + base.replace('class="lpx-inl"', 'class="lpx-inl' + (row.overdue ? ' lpx-due-over' : '') + '"') + ' min="' + lpaEsc(ctx.today || '') + '" value="' + lpaEsc(row.due || '') + '" aria-label="' + lpaEsc(W.DX_QC_DUE) + '">';
}
/** The body for /panel/:id/plan from one row change — the same shape the panel's Lead plan save sends. */
function lpaPlanBody(row, col, value, today) {
  var b = { rev: row.planRev };
  if (col === 'owner') { b.person = String(value || ''); b.ownerWas = row.owner || ''; }
  else if (col === 'next') { b.next = String(value || ''); b.due = row.due && (!today || row.due >= today) ? row.due : ''; }
  else if (col === 'due') b.due = String(value || '');
  return b;
}
/** The words of the box and of the "Are you sure?" for a press: what happens (emails, reminders, stage). */
/** mk = the lead's marketing permission status; the 'Not asked' line only when it is not known to be recorded. */
function lpaNoConsent(mk) { return !mk || mk === 'Not asked'; }
function lpaFx(kind, W, mk) {
  if (kind === 'invite') return [W.DX_FX_INVITE];
  if (kind === 'webinar') return [W.DX_FX_REFER];
  if (kind === 'webemail') return lpaNoConsent(mk) ? [W.DX_FX_WEBEMAIL, W.DX_NO_CONSENT] : [W.DX_FX_WEBEMAIL];
  if (kind === 'close') return [W.DX_FX_CLOSE];
  return [];
}
function lpaAsk(kind, W, sentDay, mk) {
  if (kind === 'webemail' && sentDay) return W.DX_AGAIN_A + sentDay + W.DX_AGAIN_B + (lpaNoConsent(mk) ? ' ' + W.DX_NO_CONSENT : '');
  return lpaFx(kind, W, mk).join(' ') + ' ' + W.DX_SURE;
}
/** The four addresses (fixed; the page never names an action). */
function lpaPath(kind, id) {
  var tail = { invite: 'invite', webinar: 'webinar', webemail: 'webinar-email', close: 'close' }[kind];
  return tail ? '/api/leads-portal/panel/' + encodeURIComponent(String(id)) + '/' + tail : '';
}
/** The lead's own consultation page (retainer, refund, signed / cancel live there). */
function lpaLeadPage(id) { return '/admin/consultation/' + encodeURIComponent(String(id)); }
/**
 * The panel's demo button row after "Add note" (pages-leads.js:247-252), in the demo's order.
 * ctx: { W, edit, close, webinar, booked, id }
 */
function lpaButtons(ctx) {
  var W = ctx.W, h = [];
  var btn = function (k, label) { return '<button type="button" class="lpx-btn" data-lpa="' + k + '">' + lpaEsc(label) + '</button>'; };
  var link = function (href, label, tip) { return '<a class="lpx-btn" href="' + lpaEsc(href) + '" target="_blank" rel="noopener" title="' + lpaEsc(tip) + '">' + lpaEsc(label) + ' ↗</a>'; };
  if (ctx.edit && !ctx.webinar && !ctx.booked) h.push(btn('invite', W.DX_BTN_INVITE));
  if (ctx.edit && !ctx.webinar) h.push(btn('webinar', W.DX_BTN_REFER));
  if (ctx.edit && ctx.webinar) h.push(btn('webemail', W.DX_BTN_WEBINAR_EMAIL));
  h.push(link(ctx.consultations, W.DX_BTN_BOOK, W.DX_BOOK_TIP));
  if (ctx.edit && ctx.close) h.push(btn('close', W.DX_BTN_CLOSE));
  h.push(link(lpaLeadPage(ctx.id), W.DX_BTN_RETAINER, W.DX_LINK_TIP));
  h.push('<a class="lpx-btn ghost" href="' + lpaEsc(ctx.consultations) + '" target="_blank" rel="noopener" title="' + lpaEsc(W.DX_BOOKING_AS_TIP) + '">' + lpaEsc(W.DX_BTN_BOOKING_AS) + ' ↗</a>');
  return h.join('');
}
/** The box a press opens: what happens, the optional message / the reason, Cancel and the main button. */
function lpaBoxHtml(kind, W, reasons, mk) {
  var title = { invite: W.DX_BTN_INVITE, webinar: W.DX_BTN_REFER, webemail: W.DX_BTN_WEBINAR_EMAIL, close: W.DX_BTN_CLOSE }[kind];
  var ok = { invite: W.DX_SEND_INVITE, webinar: W.DX_BTN_REFER, webemail: W.DX_BTN_WEBINAR_EMAIL, close: W.DX_CLOSE_OK }[kind];
  if (!title) return '';
  var h = '<div class="lpp-card lpa-box" role="group" aria-label="' + lpaEsc(title) + '"><h3>' + lpaEsc(title) + '</h3>';
  if (kind === 'close') {
    h += '<label class="lpa-f">' + lpaEsc(W.DX_REASON) + ' <select id="lpa-reason"><option value="">' + lpaEsc(W.DX_CHOOSE) + '</option>'
      + Object.keys(reasons || {}).map(function (k) { return '<option value="' + lpaEsc(k) + '">' + lpaEsc(reasons[k]) + '</option>'; }).join('') + '</select></label>'
      + '<label class="lpa-f" id="lpa-why-l" style="display:none">' + lpaEsc(W.DX_SAY_WHY) + ' <textarea id="lpa-why" rows="2" maxlength="200"></textarea></label>';
  }
  if (kind === 'invite') h += '<label class="lpa-f">' + lpaEsc(W.DX_INVITE_MSG) + ' <textarea id="lpa-text" rows="4" maxlength="2000"></textarea></label>';
  h += lpaFx(kind, W, mk).map(function (t, i) { return '<p class="lpp-small' + (kind === 'webemail' && i === 1 ? ' lpa-warn' : '') + '">' + lpaEsc(t) + '</p>'; }).join('');
  h += '<div class="lpa-row"><button type="button" class="lpx-btn" id="lpa-x">' + lpaEsc(W.DX_CANCEL) + '</button><button type="button" class="lpx-btn primary" id="lpa-go" data-kind="' + lpaEsc(kind) + '">' + lpaEsc(ok) + '</button> <span id="lpa-box-msg" class="lpx-msg" role="status"></span></div></div>';
  return h;
}
/** Appointments & payments: Record refund (a paid consultation fee), Mark signed / Cancel (a retainer sent, not signed) — links. */
function lpaRefundLink(W, id, pay) {
  return pay && pay.kind !== 'waived' ? '<a class="lpx-btn sm" href="' + lpaEsc(lpaLeadPage(id)) + '" target="_blank" rel="noopener" title="' + lpaEsc(W.DX_LINK_TIP) + '">' + lpaEsc(W.DX_BTN_REFUND) + ' ↗</a>' : '';
}
function lpaRetainerLinks(W, id, sent, signed) {
  if (!sent || signed) return '';
  var a = function (label, cls) { return '<a class="lpx-btn sm' + cls + '" href="' + lpaEsc(lpaLeadPage(id)) + '" target="_blank" rel="noopener" title="' + lpaEsc(W.DX_LINK_TIP) + '">' + lpaEsc(label) + ' ↗</a>'; };
  return '<div class="lpa-row">' + a(W.DX_BTN_SIGNED, ' primary') + a(W.DX_CANCEL, '') + '</div>';
}

// ── The page at run time (browser only) ──────────────────────────────────────

/* global document, window, LPX, LPA_CFG, lppFetch, lppAfterSave, lpxLoad, lpxEl */
/** lpxCell's hook: the in-row control, or '' for today's text. */
function lpaCell(row, col) {
  var me = (LPX.data && LPX.data.me) || {};
  return lpaQuick(row, col, { W: LPX.W, CFG: LPA_CFG, NEXT: LPX.NEXT, signed: !!me.signedIn, roster: (LPX.data && LPX.data.roster) || [], today: LPX.data ? LPX.data.today : '' });
}
/** lpxTable's hook: one save per change, through the panel's Lead plan address. */
function lpaBindRows() {
  Array.prototype.forEach.call(document.querySelectorAll('[data-qc]'), function (el) {
    el.onclick = function (e) { if (e && e.stopPropagation) e.stopPropagation(); };
    el.onchange = function () { lpaQuickSave(el); };
  });
}
function lpaRowMsg(html) { var m = lpxEl('lpa-rowmsg'); if (m) m.innerHTML = html; }
function lpaQuickSave(el) {
  var W = LPX.W, id = el.getAttribute('data-id'), col = el.getAttribute('data-qc');
  var row = null, rows = (LPX.data && LPX.data.leads) || [];
  for (var i = 0; i < rows.length; i++) if (String(rows[i].id) === String(id)) row = rows[i];
  if (!row) return;
  el.disabled = true;
  lpaRowMsg(lpaEsc(W.SAVING));
  lppFetch('/api/leads-portal/panel/' + encodeURIComponent(id) + '/plan', lpaPlanBody(row, col, el.value, LPX.data.today)).then(function (a) {
    if (a.status === 404) { el.disabled = false; lpaRowMsg(''); return; }
    if (a.status === 401) { lpaRowMsg('<a href="/q/auth/monday">' + lpaEsc(W.SIGN_IN_CHANGE) + '</a>'); lpxLoad(); return; }
    lpaRowMsg(lpaEsc((row.name ? row.name + ': ' : '') + ((a.status === 200 && a.j.ok) ? (a.j.message || W.SAVED) : (a.j.error || W.CL_FAILED))));
    lpxLoad();   // the list (and the counts) read again; a refused change shows the saved value again
  }).catch(function () { el.disabled = false; lpaRowMsg(lpaEsc(W.CL_FAILED)); });
}
/** lppDraw's hook (Overview): the demo's buttons. */
function lpaPanelButtons(L, row, edit) {
  var X = L.demo || {};
  return lpaButtons({ W: LPX.W, edit: !!edit, close: !!(LPX.data && LPX.data.close) && !L.closed, webinar: !!X.webinar || row.webinar === true,
    booked: row.bookingStatus === 'Booked' || row.bookingStatus === 'Cancelled', id: L.id, consultations: LPA_CFG.consultations });
}
/** lppBind's hook. */
function lpaBind() {
  Array.prototype.forEach.call(document.querySelectorAll('[data-lpa]'), function (b) { b.onclick = function () { lpaOpenBox(b.getAttribute('data-lpa')); }; });
}
/** The open lead's marketing permission status from the panel data ('' when not read). */
function lpaMk() {
  var L = LPX.panel && LPX.panel.lead, c = L && L.demo && L.demo.consent, m = c && c.marketing;
  return (m && m.status) || '';
}
function lpaOpenBox(kind) {
  var box = lpxEl('lpa-box'); if (!box) return;
  box.innerHTML = lpaBoxHtml(kind, LPX.W, LPA_CFG.reasons, lpaMk());
  var x = lpxEl('lpa-x'); if (x) x.onclick = function () { box.innerHTML = ''; };
  var go = lpxEl('lpa-go'); if (go) go.onclick = function () { lpaGo(kind, false, ''); };
  var rs = lpxEl('lpa-reason'); if (rs) rs.onchange = function () { var l = lpxEl('lpa-why-l'); if (l) l.style.display = rs.value === 'other' ? '' : 'none'; };
  if (box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
}
function lpaGo(kind, again, sentDay) {
  var W = LPX.W, P = LPX.panel; if (!P) return;
  var L = P.lead, go = lpxEl('lpa-go'), m = lpxEl('lpa-box-msg'), body = {};
  var known = (LPX.panelSent && LPX.panelSent[String(L.id)]) || '';
  if (kind === 'webemail' && !again && known) { again = true; sentDay = known; }
  if (kind === 'close') {
    var r = lpxEl('lpa-reason'), t = lpxEl('lpa-why');
    body = { rev: L.planRev, reason: r ? r.value : '', text: r && r.value === 'other' && t ? t.value : '' };
  }
  if (kind === 'invite') { var tx = lpxEl('lpa-text'); var v = tx ? String(tx.value || '').trim() : ''; if (v) body.message = v; }
  if (kind === 'webemail') body.again = !!again;
  if (!window.confirm(lpaAsk(kind, W, again ? sentDay : '', lpaMk()))) return;
  if (go) go.disabled = true;
  if (m) m.textContent = W.SAVING;
  lppFetch(lpaPath(kind, L.id), body).then(function (a) {
    if (go) go.disabled = false;
    if (a.status === 404) return;
    if (a.status === 401) { if (m) m.innerHTML = '<a href="/q/auth/monday">' + lpaEsc(W.SIGN_IN_CHANGE) + '</a>'; return; }
    if (kind === 'webemail' && a.status === 409 && a.j.code === 'already-sent' && !again) { lpaGo(kind, true, a.j.sentDay || ''); return; }
    if (a.status !== 200 || !a.j.ok) { if (m) m.textContent = a.j.error || W.CL_FAILED; return; }
    lppAfterSave('lpa-msg', a.j.message || W.SAVED);   // the list and its counts read again, the panel redrawn
  }).catch(function () { if (go) go.disabled = false; if (m) m.textContent = W.CL_FAILED; });
}

const PURE = [lpaNoConsent, lpaEsc, lpaRowOpen, lpaChoices, lpaQuick, lpaPlanBody, lpaFx, lpaAsk, lpaPath, lpaLeadPage, lpaButtons, lpaBoxHtml, lpaRefundLink, lpaRetainerLinks];
const RUNTIME = [lpaMk, lpaCell, lpaBindRows, lpaRowMsg, lpaQuickSave, lpaPanelButtons, lpaBind, lpaOpenBox, lpaGo];
const LPA_FUNCTIONS = PURE.concat(RUNTIME);

/**
 * The script: the page's facts (read when the page is built) and the functions.
 * cfg: { qualify (LEAD_QUALIFY Lead plan box on), reasons (the app's Close reasons, closing on), nextAll, nextInfo, consultations }
 */
function buildLpaScript(cfg) {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return 'var LPA_CFG=' + json({ qualify: !!cfg.qualify, reasons: cfg.reasons || {}, nextAll: cfg.nextAll || [], nextInfo: cfg.nextInfo || [], consultations: cfg.consultations || '/admin/consultations' }) + ';\n'
    + LPA_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n';
}
/** The page's facts, now (the Lead plan switch, the Close reasons, the next steps). */
function pageCfg() {
  const gate = require('../services/leadPlanGate');
  const rules = require('../services/leadPlanRules');
  return {
    qualify: gate.partA(),
    reasons: rules.reasonWords(gate.closeOn()),
    nextAll: rules.allowedNext('urgent', 'ready').filter((k) => k !== 'close'),
    nextInfo: rules.allowedNext('standard', 'info').filter((k) => k !== 'close'),
    consultations: '/admin/consultations',
  };
}

// The demo's in-row select (app.css:62-63) and the press box.
const LPA_CSS = `
  .lpx select.lpx-inl, .lpx input.lpx-inl { min-height:32px; padding:4px 6px; font:inherit; font-size:13.5px; border:1px solid transparent; border-radius:6px; background:transparent; width:auto; max-width:178px; cursor:pointer; color:inherit; }
  .lpx select.lpx-inl:hover, .lpx input.lpx-inl:hover { border-color:var(--lpx-line); background:var(--lpx-panel); }
  .lpx select.lpx-inl:disabled, .lpx input.lpx-inl:disabled { cursor:not-allowed; opacity:.55; }
  .lpx td.c-owner .lpx-own { display:inline-flex; align-items:center; gap:6px; }
  .lpa-rowmsg { min-height:18px; }
  .lpa-box { margin:0 0 14px; }
  .lpa-box h3 { font-size:15px; margin:0 0 8px; }
  .lpa-f { display:block; font-size:13px; font-weight:600; margin:0 0 8px; }
  .lpa-f select, .lpa-f textarea { display:block; width:100%; margin-top:4px; font:inherit; font-weight:400; padding:6px 8px; border:1px solid var(--lpx-line); border-radius:6px; box-sizing:border-box; }
  .lpa-warn { background:#fdf3e1; border:1px solid #ecd9a8; border-radius:6px; padding:6px 10px; }
  .lpa-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px; }
`;

module.exports = { buildLpaScript, pageCfg, LPA_FUNCTIONS, PURE, RUNTIME, LPA_CSS, lpaEsc, lpaRowOpen, lpaChoices, lpaQuick, lpaPlanBody, lpaFx, lpaAsk, lpaPath, lpaLeadPage, lpaButtons, lpaBoxHtml, lpaRefundLink, lpaRetainerLinks };
