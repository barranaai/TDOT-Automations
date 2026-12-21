'use strict';

/**
 * The bulk bar of the new Leads page (LEADS_NEW_LOOK, build step 3; design v4 §12, decisions 22-30). Browser functions
 * (lpb*) are sent with toString(), like lpx / lpp: single quotes, no template text, no width tests or media listeners in
 * a function (the phone look is CSS only). Every word comes from config/leadsPortalWords.js (LPX.W).
 *   On the bar (ticked leads):  Assign owner · Set next action · Classify (one reason) — greyed with the approved
 *                               sentence for anyone not signed in with Monday · Export selected (step 1) · Clear
 *   Above the bar:              this person's status lines (WORDS 7-10, 13, v4 Q5), Stop for the starter, Undo, Try these
 *                               again; Stop all / Allow for named admins
 */

// ── Pure (tested in Node) ────────────────────────────────────────────────────

/** The status strip's HTML for the /bulk/status answer. */
function lpbStatusHtml(j, W) {
  var h = '';
  var runs = (j && j.runs) || [];
  runs.forEach(function (r) {
    var lines = (r.lines || []).map(function (t) { return lpxEsc(t); });
    var acts = '';
    if (r.stop) acts += ' <button type="button" class="lpx-link" data-lpb-stop="' + lpxEsc(r.id) + '">' + lpxEsc(W.BK_STOP) + '</button>';
    if (r.undo) acts += ' <button type="button" class="lpx-btn" data-lpb-undo="' + lpxEsc(r.id) + '">' + lpxEsc(W.BK_UNDO) + '</button>';
    if (r.retry && r.retry.length) acts += ' <button type="button" class="lpx-link" data-lpb-retry="' + lpxEsc(r.id) + '">' + lpxEsc(W.BK_TRY_AGAIN) + '</button>';
    if (lines.length) h += '<div class="lpb-run" data-run="' + lpxEsc(r.id) + '"><span role="status" aria-live="polite">' + lines[0] + '</span>' + acts + (lines.length > 1 ? '<div class="lpb-more">' + lines.slice(1).join('<br>') + '</div>' : '') + '</div>';
  });
  if (j && j.stopAll && !j.admin) h += '<div class="lpb-admin">' + lpxEsc(W.BK_REFUSED['stop-all']) + '</div>';
  if (j && j.admin) {
    h += '<div class="lpb-admin">' + (j.stopAll ? lpxEsc(W.BK_REFUSED['stop-all']) + ' ' : '')
      + '<button type="button" class="lpx-btn" id="lpb-stopall" data-on="' + (j.stopAll ? '0' : '1') + '">' + lpxEsc(j.stopAll ? W.BK_ALLOW_ALL : W.BK_STOP_ALL) + '</button></div>';
  }
  return h;
}
/** The ticked leads as the start request sends them (the plan rev and owner at the tick, decision 23 / 12-19 stale). */
function lpbLeadsOf(ticks) {
  return Object.keys(ticks || {}).map(function (id) { var t = ticks[id] || {}; return { id: id, seen: t.seen == null ? null : t.seen, ownerSeen: t.ownerSeen || '' }; });
}
/** Does any run still move (poll every 5 s then)? */
function lpbBusy(j) {
  return ((j && j.runs) || []).some(function (r) { return r.status === 'waiting' || r.status === 'running' || r.status === 'paused'; });
}

// ── The page at run time (browser only) ──────────────────────────────────────

/* global document, window, fetch, getKey, LPX, setTimeout, clearTimeout, lpxTable, lpxLoad, lpxTick, lpxEsc, lppRowOf, lcReasonClean, lcTrap */
function lpbEl(id) { return document.getElementById(id); }
function lpbFetch(url, body) {
  var key = getKey(); if (!key) return Promise.reject(new Error('x'));
  var o = { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: { 'X-Api-Key': key } };
  if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  return fetch(url, o).then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }, function () { return { status: r.status, j: {} }; }); });
}
function lpbCan() { var me = LPX.data && LPX.data.me; return LPX.lpb && LPX.lpb.can != null ? LPX.lpb.can : !!(me && me.signedIn); }
function lpbButtons() {
  var W = LPX.W, can = lpbCan();
  ['lpb-owner', 'lpb-next', 'lpb-classify'].forEach(function (id) {
    var b = lpbEl(id); if (!b) return;
    b.disabled = !can;
    b.title = can ? '' : W.SIGN_IN_CHANGE;
  });
  // the demo's two pickers on the bar: a pick opens the same Start pop-up with that choice made
  var o = lpbEl('lpb-owner'), roster = (LPX.data && LPX.data.roster) || [];
  var rkey = roster.join('|');
  if (o && o.getAttribute && o.getAttribute('data-n') !== rkey) {
    o.innerHTML = '<option value="">' + lpxEsc(W.DM_BULK_OWNER) + '</option>' + roster.map(function (x) { return '<option value="' + lpxEsc(x) + '">' + lpxEsc(x) + '</option>'; }).join('');
    if (o.setAttribute) o.setAttribute('data-n', rkey);
  }
  var nx = lpbEl('lpb-next');
  if (nx && nx.getAttribute && nx.getAttribute('data-n') !== '1') {
    nx.innerHTML = '<option value="">' + lpxEsc(W.DM_BULK_NEXT) + '</option>' + Object.keys(LPX.NEXT).filter(function (k) { return k !== 'close'; }).map(function (k) { return '<option value="' + lpxEsc(k) + '">' + lpxEsc(LPX.NEXT[k]) + '</option>'; }).join('');
    if (nx.setAttribute) nx.setAttribute('data-n', '1');
  }
}
function lpbOpen(kind, preset) {
  var W = LPX.W, n = Object.keys(LPX.ticks || {}).length;
  if (!n || !lpbCan()) return;
  LPX.lpb.kind = kind; LPX.lpb.pick = '';
  var h = '<div class="lc-box" role="dialog" aria-modal="true" aria-labelledby="lpb-title">';
  if (kind === 'owner') {
    var opts = '<option value="">' + lpxEsc(W.BK_OWNER_PICK) + '</option>' + ((LPX.data && LPX.data.roster) || []).map(function (p) { return '<option value="' + lpxEsc(p) + '">' + lpxEsc(p) + '</option>'; }).join('');
    h += '<h3 id="lpb-title">' + lpxEsc(W.BK_OWNER_TITLE) + ' (' + n + ')</h3><select id="lpb-val" aria-label="' + lpxEsc(W.BK_OWNER) + '">' + opts + '</select>';
  } else if (kind === 'next') {
    var nx = '<option value="">' + lpxEsc(W.NEXT_PICK) + '</option>' + Object.keys(LPX.NEXT).filter(function (k) { return k !== 'close'; }).map(function (k) { return '<option value="' + lpxEsc(k) + '">' + lpxEsc(LPX.NEXT[k]) + '</option>'; }).join('');
    h += '<h3 id="lpb-title">' + lpxEsc(W.BK_NEXT_TITLE) + ' (' + n + ')</h3><select id="lpb-val" aria-label="' + lpxEsc(W.BK_NEXT) + '">' + nx + '</select><div class="lpx-sub">' + lpxEsc(W.BK_NEXT_DATE_NOTE) + '</div>';
  } else {
    var cats = LPX.CATORDER.map(function (k) { return '<label class="lc-opt cat-' + lpxEsc(k) + '"><input type="radio" name="lpb-cat" value="' + lpxEsc(k) + '"> ' + lpxEsc(LPX.CAT[k]) + '</label>'; }).join('');
    h += '<h3 id="lpb-title">' + lpxEsc(W.BK_CL_TITLE) + ' (' + n + ')</h3><div class="lc-opts">' + cats + '</div><div id="lpb-warn" class="lpx-sub"></div>'
      + '<label class="lc-l">' + lpxEsc(W.CL_REASON) + ' <textarea id="lpb-reason" maxlength="200" rows="3"></textarea></label><div class="lpx-sub" id="lpb-count">0 / 200</div>';
  }
  h += '<div id="lpb-msg" class="lpx-msg" role="status"></div><div class="lc-acts"><button type="button" class="lpx-btn primary" id="lpb-go">' + lpxEsc(W.BK_START) + '</button> <button type="button" class="lpx-btn" id="lpb-cancel">' + lpxEsc(W.CANCEL) + '</button></div></div>';
  var box = lpbEl('lpb-dlg');
  LPX.lpb.opener = document.activeElement;
  box.innerHTML = h; box.style.display = '';
  box.onkeydown = function (ev) { lcTrap(ev, box, lpbClose); };   // Escape closes, Tab stays inside (shared with classify)
  lpbEl('lpb-cancel').onclick = lpbClose;
  lpbEl('lpb-go').onclick = lpbSubmit;
  if (kind === 'classify') {
    Array.prototype.forEach.call(document.querySelectorAll('[name=lpb-cat]'), function (r) {
      r.onclick = function () { LPX.lpb.pick = r.value; lpbEl('lpb-warn').textContent = r.value === 'none' ? W.CL_NONE_WARN : r.value === 'no-fit' ? '' : W.CL_REPLACES; };
    });
    var ta = lpbEl('lpb-reason');
    ta.oninput = function () { lpbEl('lpb-count').textContent = lcReasonClean(ta.value).length + ' / 200'; };
  }
  var val = lpbEl('lpb-val');
  if (val && preset) val.value = preset;
  var first = val || document.querySelector('[name=lpb-cat]');
  if (first && first.focus) first.focus();
}
function lpbClose() {
  var box = lpbEl('lpb-dlg'); box.style.display = 'none'; box.innerHTML = ''; box.onkeydown = null;
  var o = LPX.lpb && LPX.lpb.opener; if (LPX.lpb) LPX.lpb.opener = null;
  if (o && o.focus && document.body.contains(o)) o.focus();
}
function lpbSubmit() {
  var W = LPX.W, kind = LPX.lpb.kind, msg = lpbEl('lpb-msg'), body = { action: kind, leads: lpbLeadsOf(LPX.ticks) };
  if (kind === 'owner' || kind === 'next') {
    var v = lpbEl('lpb-val').value;
    if (!v) { msg.textContent = W.CL_PICK; return; }
    body[kind] = v;
  } else {
    if (!LPX.lpb.pick) { msg.textContent = W.CL_PICK; return; }
    var reason = lcReasonClean(lpbEl('lpb-reason').value);
    if (reason.length < 5) { msg.textContent = W.CL_REASON_SHORT; return; }
    if (reason.length > 200) { msg.textContent = W.CL_REASON_LONG; return; }
    body.target = LPX.lpb.pick; body.reason = reason;
    if (body.target === 'no-fit' && !LPX.lpb.ncsfOk) {
      // leads with a booking or payment (row.bp) are counted out of the question; the server refuses them again
      var canN = lpbNcsfCount(body.leads, lppRowOf);
      if (!canN) { msg.textContent = W.BD_BLOCKED; return; }
      lpbNcsf(canN); return;
    }
  }
  LPX.lpb.ncsfOk = false;
  var go = lpbEl('lpb-go'); go.disabled = true; msg.textContent = W.SAVING;
  lpbFetch('/api/leads-portal/bulk', body).then(function (a) {
    go.disabled = false;
    if (a.status === 404) return;
    if (a.status === 401) { msg.innerHTML = '<a href="/q/auth/monday">' + lpxEsc(W.SIGN_IN_CHANGE) + '</a>'; return; }
    if (a.status === 202) {
      lpbClose();
      if (kind === 'classify') { LPX.ticks = {}; lpxTable(); }   // ticks are cleared after a classify (decision 23)
      lpbPoll(true);
      return;
    }
    if (a.j && a.j.run) { msg.textContent = (a.j.run.lines || []).join(' '); return; }
    msg.textContent = (a.j && a.j.error) || W.BK_START_FAILED;
  }).catch(function () { go.disabled = false; msg.textContent = W.BK_START_FAILED; });
}
/** PURE. How many of these leads may be marked No Current Service Fit: those with no booking or payment marker. */
function lpbNcsfCount(leads, rowOf) {
  var n = 0;
  for (var i = 0; i < (leads || []).length; i++) { var r = rowOf(leads[i].id); if (!(r && r.bp)) n++; }
  return n;
}
/** WORDS 3: the NCSF pop-up before a bulk No Current Service Fit. */
function lpbNcsf(n) {
  var W = LPX.W, msg = lpbEl('lpb-msg');
  msg.innerHTML = '<div class="lpb-ncsf"><b>' + lpxEsc(W.BK_NCSF_Q_A + n + W.BK_NCSF_Q_B) + '</b><div>' + lpxEsc(W.BK_NCSF_BODY) + '</div>'
    + '<button type="button" class="lpx-btn primary" id="lpb-ncsf-go">' + lpxEsc(W.BK_NCSF_GO_A + n + W.BK_NCSF_GO_B) + '</button> <button type="button" class="lpx-btn" id="lpb-ncsf-no">' + lpxEsc(W.CANCEL) + '</button></div>';
  lpbEl('lpb-ncsf-go').onclick = function () { LPX.lpb.ncsfOk = true; lpbSubmit(); };
  lpbEl('lpb-ncsf-no').onclick = lpbClose;
  lpbEl('lpb-ncsf-go').focus();
}
function lpbDraw(j) {
  LPX.lpb.last = j;
  if (j && j.canChange != null) LPX.lpb.can = !!j.canChange;
  lpbButtons();
  var box = lpbEl('lpb-status'), html = lpbStatusHtml(j, LPX.W);
  if (html === LPX.lpb.html) return;   // nothing new: the buttons (and keyboard focus) stay as they are
  var fa = document.activeElement, fk = '';
  if (fa && box.contains(fa)) ['data-lpb-stop', 'data-lpb-undo', 'data-lpb-retry'].forEach(function (k) { if (fa.getAttribute(k)) fk = '[' + k + '="' + fa.getAttribute(k) + '"]'; });
  if (fa && fa.id === 'lpb-stopall' && box.contains(fa)) fk = '#lpb-stopall';
  LPX.lpb.html = html;
  box.innerHTML = html;
  box.style.display = html ? '' : 'none';
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpb-stop]'), function (b) { b.onclick = function () { b.disabled = true; lpbFetch('/api/leads-portal/bulk/' + encodeURIComponent(b.getAttribute('data-lpb-stop')) + '/stop', {}).then(function () { lpbPoll(true); }); }; });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpb-undo]'), function (b) { b.onclick = function () { b.disabled = true; lpbFetch('/api/leads-portal/bulk/' + encodeURIComponent(b.getAttribute('data-lpb-undo')) + '/undo', {}).then(function (a) { if (a.j && a.j.error) b.parentNode.appendChild(document.createTextNode(' ' + a.j.error)); lpbPoll(true); }); }; });
  Array.prototype.forEach.call(box.querySelectorAll('[data-lpb-retry]'), function (b) {
    b.onclick = function () {
      var id = b.getAttribute('data-lpb-retry'), run = ((LPX.lpb.last && LPX.lpb.last.runs) || []).filter(function (r) { return r.id === id; })[0];
      ((run && run.retry) || []).forEach(function (lid) { var row = lppRowOf(lid); if (row) LPX.ticks = lpxTick(LPX.ticks, row, true); });
      lpxTable();
    };
  });
  var sa = lpbEl('lpb-stopall');
  if (sa) sa.onclick = function () { sa.disabled = true; lpbFetch('/api/leads-portal/bulk/stop-all', { on: sa.getAttribute('data-on') === '1' }).then(function () { lpbPoll(true); }); };
  if (fk) { var back = box.querySelector(fk); if (back && back.focus) back.focus(); }
}
function lpbPoll(soon) {
  if (LPX.lpb.timer) { clearTimeout(LPX.lpb.timer); LPX.lpb.timer = null; }
  if (LPX.lapsed) return;
  var next = function (j) { LPX.lpb.timer = setTimeout(function () { lpbPoll(false); }, lpbBusy(j) ? 5000 : 60000); };
  var run = function () {
    lpbFetch('/api/leads-portal/bulk/status').then(function (a) {
      if (a.status === 404) return;
      if (a.status !== 200) { next(LPX.lpb.last); return; }
      var was = lpbBusy(LPX.lpb.last);
      lpbDraw(a.j);
      if (was && !lpbBusy(a.j)) lpxLoad();   // a run just ended: the list shows the changes
      next(a.j);
    }).catch(function () { next(LPX.lpb.last); });
  };
  if (soon) LPX.lpb.timer = setTimeout(run, 600); else run();
}
function lpbStart() {
  LPX.lpb = { can: null, kind: '', pick: '', timer: null, last: null, ncsfOk: false };
  var pickTo = function (id, kind) { var el = lpbEl(id); el.onchange = function () { var v = el.value; el.value = ''; if (v) lpbOpen(kind, v); }; };
  pickTo('lpb-owner', 'owner');
  pickTo('lpb-next', 'next');
  lpbEl('lpb-classify').onclick = function () { lpbOpen('classify'); };
  lpbButtons();
  lpbPoll(false);
}

const PURE = [lpbStatusHtml, lpbLeadsOf, lpbBusy, lpbNcsfCount];
const RUNTIME = [lpbEl, lpbFetch, lpbCan, lpbButtons, lpbOpen, lpbClose, lpbSubmit, lpbNcsf, lpbDraw, lpbPoll, lpbStart];
const LPB_FUNCTIONS = PURE.concat(RUNTIME);

function buildLpbScript() { return LPB_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n'; }

/** The three change buttons, put on the existing bar before Export selected (e = the page's HTML escaper). */
function barButtonsHtml(e, W) {
  return `<select id="lpb-owner" aria-label="${e(W.BK_OWNER)}"><option value="">${e(W.DM_BULK_OWNER)}</option></select>
      <select id="lpb-next" aria-label="${e(W.BK_NEXT)}"><option value="">${e(W.DM_BULK_NEXT)}</option></select>
      <button type="button" class="lpx-btn sm" id="lpb-classify">${e(W.DM_BULK_CLASSIFY)}</button>`;
}
const LPB_HTML = '<div id="lpb-status" class="lpb-status" style="display:none"></div>\n  <div id="lpb-dlg" class="lc" style="display:none"></div>';

const LPB_CSS = `
  .lpb-status { position:sticky; bottom:62px; background:#fff8e6; border:1px solid #f0d58a; color:#4a3b10; border-radius:10px; padding:8px 12px; margin-top:10px; font-size:13px; }
  .lpb-run + .lpb-run { margin-top:6px; padding-top:6px; border-top:1px solid #f0d58a; }
  .lpb-more { margin-top:3px; color:#5c4a14; }
  .lpb-admin { margin-top:6px; }
  .lpb-ncsf { background:#fdeceb; border-radius:8px; padding:8px 10px; margin-top:6px; color:#7a1d14; }
  .lpb-ncsf div { margin:4px 0 8px; }
  .lpx-bar .lpx-btn[disabled], .lpx-bar select[disabled] { opacity:.45; cursor:not-allowed; }
  @media (max-width: 760px) {
    .lpb-status { position:fixed; left:8px; right:8px; bottom:64px; z-index:5; }
    .lpx-bar { flex-wrap:wrap; }
  }
`;

module.exports = { buildLpbScript, LPB_FUNCTIONS, PURE, RUNTIME, LPB_HTML, LPB_CSS, barButtonsHtml, lpbStatusHtml, lpbLeadsOf, lpbBusy, lpbNcsfCount };
