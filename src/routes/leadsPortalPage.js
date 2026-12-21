'use strict';

/**
 * The new Leads page (LEADS_NEW_LOOK, step 2b). Served by GET /admin/leads only when leadsNewLook.pick() says 'new'.
 * Step 2: a row click opens the side panel; the category label opens the classify pop-up (leadsPortalPanelUi.js). Step 3:
 * the bulk bar on ticked leads (leadsPortalBulkUi.js) and the Table | Board toggle (leadsPortalBoardUi.js). The top menu is the app's own. Data comes from GET /api/leads-portal (team key + the Monday sign-in cookie).
 */

const W0 = require('../../config/leadsPortalWords');
const SUI = require('./leadsPortalSideUi');
// The demo's words on this page (exact-demo step 2, choice 1A): today's words with the demo's in place.
const W = SUI.demoWords(W0);
const CW = require('../../config/leadCategoryWords');
const { SHARED_CSS_VARS, NAV_CSS, buildNavHeader, SHARED_AUTH_JS, DELETE_UI_CSS, DELETE_UI_JS, BLACKLIST_UI_CSS, BLACKLIST_UI_JS, DIALOG_UI_JS } = require('./adminShared');
const { REFERRAL_CSS } = require('./referralPicker');
const { SEARCH_SELECT_CSS } = require('./searchSelectUi');
const { ATTACH_CSS } = require('./attachUi');
const { DEADLINE_BOX_JS, DEADLINE_BOX_CSS } = require('./deadlineBox');
const UI = require('./leadsPortalUi');
const PUI = require('./leadsPortalPanelUi');
const BUI = require('./leadsPortalBulkUi');
const KUI = require('./leadsPortalBoardUi');
const DUI = require('./leadsPortalDashUi');
const AUI = require('./leadsPortalActUi');
const CUI = require('./leadsPortalCalUi');
const WUI = require('./leadsPortalWebUi');
const NUI = require('./leadsPortalNurUi');

const e = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function buildLeadsPortalHTML() {
  const AL = require('./adminLeads');
  const preview = require('../services/leadsNewLook').mode() === 'preview';
  const script = UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: require('../services/leadPlanRules').NEXT });
  const R = W.RANGES;
  const filters = ['category', 'stage', 'source', 'owner', 'service']
    .map((k) => `<select id="lpx-f-${k}" aria-label="${e(W.FILTERS[k])}"></select>`).join('');
  const groups = Object.keys(W.GROUPS).map((k) => `<option value="${e(k)}">${e(W.GROUPS[k])}</option>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>TDOT — ${e(W.TITLE)}</title><style>
  ${SHARED_CSS_VARS}
  ${NAV_CSS}
  body { background:#f5f4f0; }
  .wrap { max-width:none; margin:0; padding:22px 14px 80px; }
  ${AL.addLeadCss()}
  ${DELETE_UI_CSS}
  ${BLACKLIST_UI_CSS}
  ${REFERRAL_CSS}
  ${SEARCH_SELECT_CSS}
  ${ATTACH_CSS}
  ${DEADLINE_BOX_CSS}
  ${UI.LPX_CSS}
  ${PUI.LPP_CSS}
  ${BUI.LPB_CSS}
  ${KUI.LPK_CSS}
  ${DUI.LPD_CSS}
  ${CUI.LPC_CSS}
  ${WUI.LPW_CSS}
  ${NUI.LPN_CSS}
  ${SUI.LPS_CSS}
  ${AUI.LPA_CSS}
</style></head><body>
${buildNavHeader('leads')}
<main class="wrap lpx"><div class="lps-shell">
  ${SUI.sideHtml(e, W)}
  <div class="lps-main">
  ${preview ? `<div class="lpx-banner" role="note">${e(W.PREVIEW_BANNER)} <a href="/admin/leads?classic=1">${e(W.BACK)}</a></div>` : ''}
  <div id="lpx-lapsed" class="lpx-lapsed" role="alert" style="display:none"></div>
  <div class="lpx-title">
    <div><h1 id="lpx-h1">${e(W.TITLE)}</h1><p class="lpx-lede" id="lpx-lede">${e(W.DM_LEDE)}</p></div>
    <span class="lpx-acts">
      ${SUI.menuButtonHtml(e, W)}
      ${KUI.toggleHtml(e, W)}
      <button class="lpx-btn" id="lpx-export" type="button" title="${e(W.EXPORT_LIMIT)}"><span aria-hidden="true">⤓</span> ${e(W.EXPORT_FILTERED)}</button>
      <button class="lpx-btn primary" id="btn-add-lead" type="button">${e(W.ADD_LEAD)}</button>
    </span>
  </div>
  <div id="lpx-export-msg" class="lpx-msg" role="status" aria-live="polite"></div>
${AL.addLeadHtml()}
  <div id="lpx-loading" class="lpx-msg" style="padding:30px;text-align:center">${e(W.LOADING)}</div>
  <div id="lpx-failed" class="lpx-msg" style="display:none;padding:30px;text-align:center">${e(W.FAILED)} <button type="button" class="lpx-link" id="lpx-retry">${e(W.TRY_AGAIN)}</button></div>
  <div id="lpx-content" style="display:none"><div id="lpx-listview">
    <div id="lpx-datebar" class="lpx-datebar" role="group" aria-label="${e(W.DATE_RANGE)}">
      <button type="button" id="lpx-date-btn" class="lpx-rb">${e(R.all)} ▾</button>
      <div class="lpx-seg" role="group" aria-label="${e(W.DATE_RANGE)}">${['month', 'last', 'last3', 'ytd', 'all'].map((k) => `<button type="button" class="lpx-rb${k === 'all' ? ' on' : ''}" data-range="${k}" aria-pressed="${k === 'all'}">${e(R[k])}</button>`).join('')}</div>
      <label class="lpx-dbf">${e(W.MONTH)} <select id="lpx-month"><option value="">${e(W.PICK_MONTH)}</option></select></label>
      <label class="lpx-dbf">${e(W.START)} <input type="date" id="lpx-start"></label>
      <label class="lpx-dbf">${e(W.END)} <input type="date" id="lpx-end"></label>
      <p id="lpx-count" class="lpx-count" aria-live="polite"></p>
    </div>
    <section class="lpx-stagebar" aria-label="${e(W.BY_STAGE)}">
      <div class="lpx-sbhead"><h2>${e(W.BY_STAGE)}</h2><span class="lpx-msg">${e(W.STAGE_TIP)}</span></div>
      <div id="lpx-strip" class="lpx-strip"></div>
    </section>
    <select id="lpx-tabpick" aria-label="${e(W.VIEW)}"></select>
    <div id="lpx-tabs" class="lpx-tabs" role="tablist"></div>
    <div id="lpx-view-note" class="lpx-msg" role="status"></div>
    <div id="lpx-stale" class="lpx-msg" style="display:none">${e(W.STALE)}</div>
    <div class="lpx-tools">
      <input id="lpx-search" type="search" placeholder="${e(W.SEARCH_PH)}" aria-label="${e(W.SEARCH_LABEL)}" autocomplete="off">
      ${filters}
      <select id="lpx-group" aria-label="${e(W.GROUPS[''])}">${groups}</select>
      ${KUI.byHtml(e, W)}
      <button type="button" class="lpx-btn sm" id="lpx-colbtn">${e(W.COLUMNS)}</button>
      <button type="button" class="lpx-btn sm ghost" id="lpx-saveview" title="${e(W.VIEWS_NOTE)}">${e(W.SAVE_VIEW)}</button>
      <label class="lpx-msg lpx-chk"><input type="checkbox" id="lpx-test"> ${e(W.SHOW_TEST)}</label>
    </div>
    <div id="lpx-search-note" class="lpx-msg"></div>
    <div id="lpx-cols" class="lpx-cols" style="display:none"></div>
    <div id="lpx-chips" class="lpx-chips"></div>
    <div id="lpx-tickline" class="lpx-tickline" aria-live="polite"></div>
    <div id="lpa-rowmsg" class="lpx-msg lpa-rowmsg" role="status" aria-live="polite"></div>
    <div class="lpx-card" id="lpx-tablecard"><table><thead><tr id="lpx-head"></tr></thead><tbody id="lpx-body"></tbody></table></div>
    <div id="lpx-pager" class="lpx-pager"></div>
    ${KUI.LPK_HTML}
    ${BUI.LPB_HTML}
    <div id="lpx-bar" class="lpx-bar" style="display:none" role="region">
      <b id="lpx-bar-n"></b>
      ${BUI.barButtonsHtml(e, W)}
      <button type="button" class="lpx-btn sm" id="lpx-export-sel" title="${e(W.EXPORT_LIMIT)}">${e(W.EXPORT_SELECTED)}</button>
      <button type="button" class="lpx-btn sm" id="lpx-bar-clear">${e(W.CLEAR)}</button>
    </div>
  </div></div>
  ${DUI.lpdHtml(e, W)}
  ${CUI.lpcHtml(e, W)}
  ${WUI.lpwHtml(e, W)}
  ${NUI.lpnHtml(e, W)}
  ${PUI.LPP_HTML}
  </div></div>
</main>
<script>
${SHARED_AUTH_JS}
${DIALOG_UI_JS}
${DEADLINE_BOX_JS}
function escHtml(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function load(){ lpxLoad(); }
${script}
${PUI.buildLppScript()}
${BUI.buildLpbScript()}
${KUI.buildLpkScript()}
${DUI.buildLpdScript()}
${CUI.buildLpcScript()}
${SUI.buildLpsScript()}
${WUI.buildLpwScript()}
${NUI.buildLpnScript()}
${AUI.buildLpaScript(AUI.pageCfg())}${AL.addLeadScript()}${BLACKLIST_UI_JS}
${DELETE_UI_JS}
tdotBindDelete(function(){ lpxLoad(); });
window.addEventListener('pageshow',function(ev){ if(ev.persisted) lpxLoad(); });
startClock(); checkApiStatus(); lpkStart(); lpxStart(); lpbStart(); lpdStart(); lpcStart(); lpwStart(); lpnStart(); lpsStart();
</script></body></html>`;
}

module.exports = { buildLeadsPortalHTML };
