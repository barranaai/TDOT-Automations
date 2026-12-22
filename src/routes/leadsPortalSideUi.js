'use strict';
/**
 * The new Leads page's left menu and the demo's words (exact-demo plan step 2, choice 1A; owner 12-21 'approve all ★').
 *
 * The demo's left menu (TDOT Lead Portal Demo ui.js shell) INSIDE the Leads page only — the app's top menu stays above it:
 *   Dashboard         the page's own Dashboard view (lpdSet)
 *   Leads             the table (red count = open leads in "New & unreviewed")
 *   Calendar          the page's own read-only Calendar view (lpcSet, group 2a); the link stays for a new tab
 *   Webinar Pipeline  the page's own read-only Webinar Pipeline view (lpwSet, group 2b): derived stages, Table / Kanban
 *   Nurturing         the page's own read-only Nurturing view (lpnSet, group 2c): three audiences, In / Excluded
 *   Campaigns         greyed out, "coming later" (nothing behind it)
 *   Settings          Engine Controls — a link for admins only (me.bin, the same rule as the delete button); others see it
 *                     greyed with the demo's "· restricted"
 *   Public pages      the website form only (/lead/new). The client's own booking link is never on this page.
 *
 * demoWords(W) is the page's word set: today's words with the demo's in place (DX_ keys, config/leadsPortalWords.js). Only
 * this page uses it — services, emails and Monday notes keep today's words.
 *
 * Browser functions follow the page rules: real functions sent with toString; no backtick, dollar-brace or backslash; no
 * change listener, width read or matchMedia (the phone look is CSS only, one 860px block as in the demo).
 */

const UI = require('./leadsPortalUi');

/** Today's words with the demo's in their place (this page only). */
function demoWords(W) {
  const out = { ...W };
  out.COLS = Object.freeze({ ...W.COLS, ...W.DX_COLS, status: W.DX_LATEST_NOTE });
  out.FILTERS = Object.freeze({ ...W.FILTERS, ...W.DX_FILTERS });
  out.ANY = Object.freeze({ ...W.ANY, ...W.DX_ANY });
  out.GROUPS = Object.freeze({ ...W.GROUPS, ...W.DX_GROUPS });
  out.ENQ_N = true;                                      // group 1a: the demo's "N enquiries" label (pages-leads.js:72)
  out.MATCH = W.DX_DUP; out.MATCH_NO_N = true;          // the demo's badge carries no number
  out.NR24 = W.DX_DEADLINE; out.NR24_TIP = W.DX_DEADLINE_TIP;
  out.SAVE_VIEW = W.DX_SAVE_VIEW; out.BOOKED_TAB = W.DX_BOOKED_TAB;
  out.SEARCH_PH = W.DX_SEARCH_PH; out.SEARCH_LABEL = W.DX_SEARCH_LABEL;
  out.CL_TITLE = W.DX_CL_TITLE; out.CL_TITLE_NAME = true;   // "Qualification — <name>"
  out.CL_SAVE = W.DX_CL_SAVE; out.CL_REASON = W.DX_CL_REASON; out.CHANGE_CAT = W.DX_CHANGE_QUAL;
  return Object.freeze(out);
}

/** Where Settings goes: the System page while SYSTEM_PAGE is on (2026-12-22), else Engine Controls as before. */
function settingsHref() {
  let on = false;
  try { on = require('../../config/features').systemPageOn() === true; } catch (_) { on = false; }
  return on ? '/admin/system' : '/admin/engines';
}

/** The menu (server side; the counts, the current item and Settings are set by lpsDraw once the list is in). */
function sideHtml(e, W) {
  const N = W.DX_NAV;
  const item = (k, ic, label, extra) => `<a href="#" data-lps="${k}"><span class="ic" aria-hidden="true">${ic}</span>${e(label)}${extra || ''}</a>`;
  return `<aside class="lps-side" id="lps-side" aria-label="${e(W.DX_NAV_LABEL)}">
    <div class="lps-brand"><div class="lps-mark" aria-hidden="true">TD</div><div><b>${e(W.DX_BRAND)}</b><small>${e(W.DX_BRAND_SUB)}</small></div></div>
    <nav class="lps-nav">
      ${item('dashboard', '◧', N.dashboard)}
      ${item('leads', '☰', N.leads, '<span class="cnt hot" id="lps-un" style="display:none"></span>')}
      <a href="${e(UI.CONSULT_LINK + 'booked')}" data-lps="calendar"><span class="ic" aria-hidden="true">▦</span>${e(N.calendar)}</a>
      <div class="grp" role="presentation">${e(N.marketing)}</div>
      ${item('webinar', '↗', N.webinar, '<span class="cnt" id="lps-web" style="display:none"></span>')}
      ${item('nurture', '◎', N.nurture)}
      <span class="lps-off" aria-disabled="true"><span class="ic" aria-hidden="true">✉</span>${e(N.campaigns)} <span class="tiny">${e(W.DX_COMING_LATER)}</span></span>
      <div class="grp" role="presentation">&nbsp;</div>
      <a href="${e(settingsHref())}" data-lps="settings" id="lps-settings" class="locked" aria-disabled="true"><span class="ic" aria-hidden="true">⚙</span>${e(N.settings)} <span class="tiny" id="lps-restricted">${e(W.DX_RESTRICTED)}</span></a>
    </nav>
    <div class="lps-foot">${e(W.DX_PUBLIC)}<br><a href="/lead/new" target="_blank" rel="noopener">${e(W.DX_WEBSITE_FORM)}</a></div>
  </aside>
  <div class="lps-scrim" id="lps-scrim" style="display:none"></div>`;
}
/** The phone menu button (the demo's "☰ Menu"; shown at 860px and below only). */
function menuButtonHtml(e, W) {
  return `<button type="button" class="lpx-btn sm lps-menu" id="lps-menu" aria-controls="lps-side" aria-expanded="false">${e(W.DX_MENU)}</button>`;
}

// ── browser functions ──
/** The page header for a menu item: the item's name and its one-line description (Leads keeps the page's own). PURE. */
function lpsHead(cur, W) {
  var D = W.DX_DESC || {};
  if ((cur === 'webinar' || cur === 'nurture' || cur === 'calendar') && D[cur]) return { title: W.DX_NAV[cur], lede: D[cur] };
  return { title: W.TITLE, lede: W.DM_LEDE };
}
/** The current menu item: Calendar / Dashboard / Webinar Pipeline / Nurturing / Leads. PURE. */
function lpsCurrent(dashOn, drill, tab, calOn, webOn, nurOn) {
  if (nurOn) return 'nurture';
  if (webOn) return 'webinar';
  if (calOn) return 'calendar';
  if (dashOn) return 'dashboard';
  if (drill && drill.lps === 'webinar') return 'webinar';
  return 'leads';
}
/** A Webinar lead: the list row's Webinar mark (true; the board's 'Yes' read the same) or the outcome Webinar. PURE. */
function lpsIsWebinar(r) { return !!r && (r.webinar === true || r.webinar === 'Yes' || r.outcome === 'Webinar'); }
/** The two counts: open "New & unreviewed" leads, and open Webinar leads. PURE (test records left out). */
function lpsCounts(rows, me) {
  var un = 0, web = 0;
  (rows || []).forEach(function (r) {
    if (r.test) return;
    if (lpxInTab(r, 'none', me)) un++;
    if (lpsIsWebinar(r) && r.home !== 'closed') web++;
  });
  return { un: un, web: web };
}
function lpsDraw() {
  var W = LPX.W, d = LPX.data;
  if (!d || !lpxEl('lps-side')) return;
  var me = d.me || {}, c = lpsCounts(d.leads, me);
  var cur = lpsCurrent(!!(LPX.dash && LPX.dash.on), LPX.drill, LPX.st && LPX.st.tab, !!(LPX.cal && LPX.cal.on), !!(LPX.web && LPX.web.on), !!(LPX.nur && LPX.nur.on));
  Array.prototype.forEach.call(document.querySelectorAll('[data-lps]'), function (a) {
    var k = a.getAttribute('data-lps'), on = k === cur;
    if (k === 'settings') return;
    a.className = on ? 'on' : '';
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  var hd = lpsHead(cur, W), h1 = lpxEl('lpx-h1'), le = lpxEl('lpx-lede');
  if (h1) h1.textContent = hd.title;
  if (le) le.textContent = hd.lede;
  var un = lpxEl('lps-un'), web = lpxEl('lps-web');
  un.style.display = c.un ? '' : 'none';
  un.innerHTML = c.un ? String(c.un) + '<span class="sr"> ' + lpxEsc(W.DX_UNREVIEWED) + '</span>' : '';
  un.title = c.un ? c.un + ' ' + W.DX_UNREVIEWED : '';
  web.style.display = c.web ? '' : 'none';
  web.innerHTML = c.web ? String(c.web) + '<span class="sr"> ' + lpxEsc(W.DX_OPEN_N) + '</span>' : '';
  var st = lpxEl('lps-settings');
  st.className = me.bin ? '' : 'locked';
  if (me.bin) st.removeAttribute('aria-disabled'); else st.setAttribute('aria-disabled', 'true');
  lpxEl('lps-restricted').style.display = me.bin ? 'none' : '';
  if (LPX.web && LPX.web.on && typeof lpwRender === 'function') lpwRender();   // a reload redraws the open Webinar Pipeline
  if (LPX.nur && LPX.nur.on && typeof lpnRender === 'function') lpnRender();   // ... and the open Nurturing view
}
function lpsGo(k) {
  if (!LPX.data) return;
  if (k === 'nurture') { lpnSet(true); lpsDraw(); return; }
  if (LPX.nur && LPX.nur.on) lpnSet(false);
  if (k === 'webinar') { lpwSet(true); lpsDraw(); return; }
  if (LPX.web && LPX.web.on) lpwSet(false);
  if (k === 'calendar') { lpcSet(true); lpsDraw(); return; }
  if (LPX.cal && LPX.cal.on) lpcSet(false);
  if (k === 'dashboard') { lpdSet(true); lpsDraw(); return; }
  if (LPX.dash && LPX.dash.on) lpdSet(false);
  lpkSetMode(false, true);
  if (LPX.drill && LPX.drill.lps) LPX.drill = null;
  lpxRender();
  lpsDraw();
}
function lpsOpen(on) {
  var side = lpxEl('lps-side'), scrim = lpxEl('lps-scrim'), b = lpxEl('lps-menu');
  side.className = 'lps-side' + (on ? ' open' : '');
  scrim.style.display = on ? '' : 'none';
  if (b) b.setAttribute('aria-expanded', on ? 'true' : 'false');
}
function lpsStart() {
  if (!lpxEl('lps-side')) return;
  Array.prototype.forEach.call(document.querySelectorAll('[data-lps]'), function (a) {
    var k = a.getAttribute('data-lps');
    a.onclick = function (ev) {
      if (k === 'settings') { var me = LPX.data && LPX.data.me; if (me && me.bin) return true; if (ev && ev.preventDefault) ev.preventDefault(); return false; }
      if (ev && ev.preventDefault) ev.preventDefault();
      lpsOpen(false);
      lpsGo(k);
      return false;
    };
  });
  var b = lpxEl('lps-menu'); if (b) b.onclick = function () { lpsOpen(lpxEl('lps-side').className.indexOf('open') < 0); };
  lpxEl('lps-scrim').onclick = function () { lpsOpen(false); };
}

const LPS_FUNCTIONS = [lpsHead, lpsCurrent, lpsIsWebinar, lpsCounts, lpsDraw, lpsGo, lpsOpen, lpsStart];
function buildLpsScript() { return LPS_FUNCTIONS.map((f) => f.toString()).join('\n') + '\n'; }

// ── The demo's menu look (app.css .shell/.side/.brand/.mark/.nav/.side-foot). Phone: the demo's one 860px block. ──
const LPS_CSS = `
  .lps-shell { display:grid; grid-template-columns:248px minmax(0,1fr); gap:0; align-items:start; }
  .lps-shell > .lps-main { min-width:0; padding-left:22px; }
  .lps-side { background:var(--lpx-panel); border:1px solid var(--lpx-line); border-radius:12px; position:sticky; top:12px; max-height:calc(100vh - 24px); overflow-y:auto; display:flex; flex-direction:column; }
  .lps-brand { display:flex; gap:10px; align-items:center; padding:18px 18px 14px; border-bottom:1px solid var(--lpx-line2); }
  .lps-mark { width:34px; height:34px; border-radius:8px; background:var(--lpx-primary); color:var(--lpx-gold-bg); display:grid; place-items:center; font-weight:700; font-size:13px; letter-spacing:.02em; }
  .lps-brand b { display:block; font-weight:600; font-size:15px; } .lps-brand small { color:var(--lpx-muted); font-size:12px; }
  .lps-nav { padding:10px; display:flex; flex-direction:column; gap:2px; }
  .lps-nav a, .lps-nav .grp, .lps-nav .lps-off { display:flex; align-items:center; gap:10px; padding:9px 12px; border-radius:8px; color:var(--lpx-ink2); text-decoration:none; font-weight:500; min-height:40px; }
  .lps-nav a:hover { background:var(--lpx-panel2); color:var(--lpx-ink); }
  .lps-nav a.on { background:var(--lpx-gold-bg); color:var(--lpx-gold-ink); font-weight:600; box-shadow:inset 3px 0 0 var(--lpx-gold); }
  .lps-nav .grp { color:var(--lpx-muted); font-size:12.5px; font-weight:600; min-height:32px; margin-top:6px; }
  .lps-nav a.locked, .lps-nav .lps-off { opacity:.55; cursor:default; }
  .lps-nav .ic { width:18px; text-align:center; font-size:14px; opacity:.85; }
  .lps-nav .tiny { font-size:12px; color:var(--lpx-muted); }
  .lps-nav .cnt { margin-left:auto; font-size:12px; background:#eeeef0; color:var(--lpx-ink2); border-radius:20px; padding:0 8px; font-weight:600; }
  .lps-nav .cnt.hot { background:#fdecec; color:#b42318; }
  .lps-nav .sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
  .lps-foot { margin-top:auto; padding:14px 16px; border-top:1px solid var(--lpx-line2); font-size:12.5px; color:var(--lpx-muted); }
  .lps-foot a { color:var(--lpx-gold-ink); }
  .lps-menu { display:none; }
  .lps-scrim { position:fixed; inset:0; background:rgb(15 18 24 / .35); z-index:40; }
  @media (max-width: 860px) { .lps-shell { grid-template-columns:minmax(0,1fr); } .lps-shell > .lps-main { padding-left:0; } .lps-side { position:fixed; left:0; top:0; z-index:50; width:260px; max-height:none; height:100vh; border-radius:0; transform:translateX(-100%); transition:transform .2s; } .lps-side.open { transform:none; box-shadow:0 8px 30px rgb(15 18 24 / .18); } .lps-menu { display:inline-flex; } }
`;

module.exports = { demoWords, sideHtml, settingsHref, menuButtonHtml, buildLpsScript, LPS_FUNCTIONS, LPS_CSS, lpsHead, lpsCurrent, lpsIsWebinar, lpsCounts };
