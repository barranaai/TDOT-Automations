/**
 * Staff Case Cockpit
 * Served at GET /admin/case/:caseRef
 *
 * One screen per case so staff run a file without opening Monday. The page is
 * static HTML (like the dashboard); all data comes from GET /api/case/:caseRef
 * (behind ADMIN_API_KEY, key carried in sessionStorage). Tabbed shell built
 * out one tab at a time — Overview is live; Documents/Questionnaire route to
 * the existing staff review pages; Payments/Meetings/Timeline are placeholders.
 */

const express = require('express');
const { DEADLINE_CHANGE_CSS, DEADLINE_CHANGE_HTML, DEADLINE_CHANGE_JS } = require('./deadlineChangeUi');   // Change beside the Client deadline pill (2026-11-10)
const { UPDATES_WIDGET_CSS, updatesWidgetHtml, UPDATES_WIDGET_JS } = require('./updatesWidget');
const { CASE_NOTES_CSS, caseNotesHtml, CASE_NOTES_JS } = require('./caseNotesWidget');   // the Consultation notes panel (switch CASE_NOTES_PANEL)
const { CASE_EMAILS_CSS, caseEmailsTabButton, caseEmailsHtml, CASE_EMAILS_JS } = require('./caseEmailsWidget');   // the Emails tab (switch CASE_EMAILS_TAB)
const router  = express.Router();
const { SHARED_CSS_VARS, NAV_CSS, buildNavHeader, SHARED_AUTH_JS, PAYMENT_UI_CSS, PAYMENT_UI_JS, STATUS_TONE_JS } = require('./adminShared');

function escAttr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * @param {string} caseRef
 * @param {{ notesPanel?: boolean, emailsTab?: 'off'|'admins'|'on' }} [opts]  notesPanel: the Consultation notes panel
 *   beside the tabs — by default the CASE_NOTES_PANEL switch. Off = the page is byte-for-byte what it was before the
 *   panel existed. emailsTab: the read-only Emails tab — by default the CASE_EMAILS_TAB switch; 'off' = the page is
 *   byte-for-byte what it was before the tab existed. The page never knows who views it: in 'admins' the tab's own
 *   script asks the route once and removes the tab for anyone else (critique #17).
 */
function buildCockpitHTML(caseRef, opts = {}) {
  const safeRef = escAttr(caseRef);
  const panel = opts.notesPanel === undefined ? require('../services/caseNotesService').enabled() : !!opts.notesPanel;
  const emailsMode = opts.emailsTab === undefined ? require('../services/caseEmailsService').mode() : (['on', 'admins'].includes(opts.emailsTab) ? opts.emailsTab : 'off');
  const emails = emailsMode !== 'off';
  // Pay-with-agreement (switch PAYMENT_REQUEST_AT_SEND, read at page build): "Send e-Transfer details" on a payment
  // row the server marks sendDetails (agreement out, or a payment email that did not go out). Off = not a byte.
  const pasOn = require('../services/payAtSend').enabled();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TDOT — Case ${safeRef}</title>
  <style>
    ${SHARED_CSS_VARS}
    ${NAV_CSS}
    ${PAYMENT_UI_CSS}
    ${DEADLINE_CHANGE_CSS}

    body { background: #f1f5f9; }
    /* Full width, like the listing pages (2026-11-10). */
    .wrap { max-width:none; margin:0; padding:26px var(--page-gutter) 80px; }

    #loading { display:flex; flex-direction:column; align-items:center; justify-content:center; min-height:55vh; gap:18px; }
    .spinner { width:44px; height:44px; border:3px solid #e2e8f0; border-top-color:var(--navy); border-radius:50%; animation:spin .7s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .loading-text { color:var(--muted); font-size:13px; font-weight:600; }
    #error-msg { display:none; background:#fff1f2; border:1px solid #fda4af; color:#dc2626; padding:16px 20px; border-radius:12px; margin:32px auto; max-width:560px; text-align:center; font-size:14px; }
    #content { display:none; animation: fadeUp .4s ease both; }
    @keyframes fadeUp { from { opacity:0; transform:translateY(14px); } to { opacity:1; transform:translateY(0); } }

    .back-lnk { display:inline-flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--muted); text-decoration:none; margin-bottom:16px; }
    .back-lnk:hover { color:var(--navy); }

    /* Case header card */
    .case-hd { background:white; border-radius:var(--r); box-shadow:var(--shadow-sm); border:1px solid #eef2f7; padding:22px 24px; margin-bottom:18px; }
    .case-hd-top { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
    .case-name { font-size:23px; font-weight:800; color:var(--navy); letter-spacing:-.5px; margin:0; }
    .case-sub { font-size:12px; color:var(--light); margin-top:3px; font-weight:600; }
    .case-cid { font-size:12px; color:var(--navy); margin-top:3px; font-weight:700; letter-spacing:.2px; }
    .oc-list { display:flex; flex-direction:column; gap:6px; }
    .oc-row { font-size:13px; }
    .oc-st { display:inline-block; font-size:11px; font-weight:700; padding:1px 8px; border-radius:999px; background:#eef2f7; color:#475569; margin-left:4px; }
    .oc-st.oc-open { background:#e7f6ec; color:#166534; }
    .oc-st.oc-cancelled, .oc-st.oc-lead { background:#fdf2e9; color:#9a3412; }
    .case-actions { display:flex; gap:8px; flex-wrap:wrap; }
    .act-btn { display:inline-flex; align-items:center; gap:6px; padding:8px 14px; border-radius:8px; font-size:12px; font-weight:700; text-decoration:none; border:1px solid var(--border); color:var(--navy); background:white; transition:all .15s; }
    .act-btn:hover { border-color:var(--navy); background:#f0f4f8; }
    .act-btn.primary { background:var(--navy); color:white; border-color:var(--navy); }
    .act-btn.primary:hover { background:var(--navy-light); }
    button.act-btn { font-family:inherit; cursor:pointer; }
    button.act-btn:disabled { opacity:.55; cursor:default; }

    .pill-row { display:flex; gap:8px; flex-wrap:wrap; margin-top:16px; }
    .pill { display:inline-flex; align-items:center; gap:5px; padding:5px 12px; border-radius:20px; font-size:11px; font-weight:700; letter-spacing:.2px; }
    .pill.grey { background:var(--st-grey-bg); color:var(--st-grey-fg); }
    .pill.green { background:var(--st-green-bg); color:var(--st-green-fg); }
    .pill.red { background:var(--st-red-bg); color:var(--st-red-fg); }
    .pill.amber { background:var(--st-amber-bg); color:var(--st-amber-fg); }
    .pill.blue { background:var(--st-blue-bg); color:var(--st-blue-fg); }
    .pill .pk { font-weight:500; opacity:1; }   /* the key word: lighter weight, full colour (a faded word fell under 4.5:1 on the tint) */

    /* Tabs */
    .tabbar { display:flex; gap:2px; border-bottom:1px solid var(--border); margin-bottom:22px; overflow-x:auto; }
    .tab { padding:11px 18px; font-size:13px; font-weight:700; color:var(--muted); background:none; border:none; border-bottom:2px solid transparent; cursor:pointer; font-family:inherit; white-space:nowrap; display:flex; align-items:center; gap:7px; }
    .tab:hover { color:var(--navy); background:var(--head-bg); }
    .tab.active { color:var(--navy); border-bottom-color:var(--navy); }
    .tab .soon { font-size:9px; font-weight:800; text-transform:uppercase; letter-spacing:.5px; color:#94a3b8; background:#f1f5f9; padding:2px 6px; border-radius:10px; }
    ${UPDATES_WIDGET_CSS}
    .tab-panel { display:none; }
    .tab-panel.active { display:block; animation: fadeUp .3s ease both; }

    /* Generic section card */
    .grid { display:grid; gap:16px; }
    .grid-2 { grid-template-columns: 1fr 1fr; }
    .grid-3 { grid-template-columns: repeat(3, 1fr); }
    .card { background:white; border-radius:var(--r); box-shadow:var(--shadow-sm); border:1px solid #eef2f7; padding:18px 20px; }
    .card-title { font-size:13px; font-weight:800; color:var(--navy); margin-bottom:14px; display:flex; align-items:center; gap:8px; padding-bottom:11px; border-bottom:1px solid #f1f5f9; }
    /* a card's heading: a slightly tinted band across the top of the card (only when the heading is the card's first thing) */
    .card > .card-title:first-child { margin:-18px -20px 14px; padding:12px 20px 11px; background:var(--head-bg); border-bottom:1px solid var(--border); border-radius:var(--r) var(--r) 0 0; }
    .card-title .cnt { margin-left:auto; font-size:11px; font-weight:700; color:var(--light); }

    /* Readiness meters */
    .meter { display:flex; align-items:center; gap:12px; }
    .meter-num { font-size:30px; font-weight:800; letter-spacing:-1.5px; min-width:74px; }
    .meter-bar { flex:1; height:8px; background:#f1f5f9; border-radius:4px; overflow:hidden; }
    .meter-fill { height:100%; border-radius:4px; transition:width .8s cubic-bezier(.4,0,.2,1); }

    /* Member rows */
    .mrow { display:flex; align-items:center; gap:10px; padding:9px 0; border-top:1px solid #f6f8fb; font-size:13px; }
    .mrow:first-child { border-top:none; }
    .mrow .mname { font-weight:600; color:var(--navy); }
    .mrow .mtype { font-size:11px; color:var(--light); margin-left:auto; }
    .mrow .mflag { font-size:10px; font-weight:700; color:var(--st-amber-fg); background:var(--st-amber-bg); padding:2px 7px; border-radius:10px; }
    .status-tag { font-size:10px; font-weight:800; text-transform:uppercase; letter-spacing:.4px; padding:3px 9px; border-radius:12px; }
    .status-tag.done { background:var(--st-green-bg); color:var(--st-green-fg); }
    .status-tag.prog { background:var(--st-amber-bg); color:var(--st-amber-fg); }   /* in progress = amber on every page */
    .status-tag.none { background:var(--st-grey-bg); color:var(--st-grey-fg); }

    /* Doc counts strip */
    .doc-strip { display:grid; grid-template-columns:repeat(6,1fr); gap:10px; margin-bottom:6px; }
    .doc-stat { text-align:center; background:#f8fafc; border-radius:8px; padding:12px 6px; }
    .doc-stat .n { font-size:22px; font-weight:800; letter-spacing:-1px; }
    .doc-stat .l { font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.5px; color:var(--th-fg); margin-top:2px; }
    .cat-block { margin-top:14px; }
    .cat-head { font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.6px; color:#64748b; margin-bottom:6px; }
    .member-block { margin-top:18px; padding:12px 14px; border:1px solid #e7ecf3; border-radius:10px; background:#fbfcfe; }
    .member-block:first-child { margin-top:8px; }
    .member-head { font-size:13px; font-weight:800; color:var(--navy); display:flex; align-items:center; gap:8px; }
    .member-head .member-cnt { font-size:11px; font-weight:600; color:#64748b; background:#eef2f8; padding:1px 8px; border-radius:999px; }
    .member-block .cat-block:first-of-type { margin-top:10px; }
    .doc-line { display:flex; align-items:center; gap:8px; padding:6px 0; font-size:12px; border-top:1px solid #f6f8fb; }
    .doc-line:first-child { border-top:none; }
    .doc-line .dn { color:var(--navy); }
    .doc-line .dt { font-size:10px; color:var(--light); margin-left:auto; white-space:nowrap; }
    .dotc { width:8px; height:8px; border-radius:50%; flex-shrink:0; }

    .placeholder { text-align:center; padding:48px 20px; color:var(--muted); }
    .placeholder .pic { font-size:34px; margin-bottom:12px; }
    .placeholder h3 { font-size:16px; color:var(--navy); margin-bottom:6px; }
    .placeholder p { font-size:13px; max-width:420px; margin:0 auto 14px; }
    .muted { color:var(--light); font-size:12px; }

    /* Tab-panel building blocks (Documents / Payments / Meetings / Timeline) */
    .sbtn { display:inline-flex; align-items:center; gap:5px; padding:5px 11px; border-radius:7px; font-size:11.5px; font-weight:700; border:1px solid var(--border); color:var(--navy); background:white; cursor:pointer; font-family:inherit; transition:all .12s; text-decoration:none; }
    .sbtn:hover:not(:disabled) { border-color:var(--navy); background:#f0f4f8; }
    .sbtn:disabled { opacity:.5; cursor:not-allowed; }
    .sbtn.primary { background:var(--navy); color:white; border-color:var(--navy); }
    .sbtn.danger:hover:not(:disabled) { border-color:#dc2626; color:#dc2626; background:#fef2f2; }
    .tab-actions { display:flex; gap:8px; flex-wrap:wrap; }
    .act-msg { display:none; padding:9px 12px; border-radius:8px; font-size:12.5px; margin-top:12px; font-weight:600; }
    .act-msg.info { background:var(--st-blue-bg); color:var(--st-blue-fg); display:block; }
    .act-msg.ok { background:var(--st-green-bg); color:var(--st-green-fg); display:block; }
    .act-msg.err { background:var(--st-red-bg); color:var(--st-red-fg); display:block; }

    .drow { display:flex; align-items:center; gap:9px; padding:9px 0; border-top:1px solid #f6f8fb; font-size:12.5px; flex-wrap:wrap; }
    .drow:first-child { border-top:none; }
    .drow .dn { color:var(--navy); font-weight:600; }
    .drow .dmeta { font-size:11px; color:var(--light); }
    .drow .dacts { margin-left:auto; display:flex; gap:6px; }
    .dnote { flex-basis:100%; font-size:11.5px; color:#b45309; background:#fffbeb; border-radius:7px; padding:6px 10px; margin:2px 0 2px 17px; }

    .pay-strip { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
    .ms-row { display:flex; align-items:center; gap:10px; padding:11px 0; border-top:1px solid #f6f8fb; font-size:13px; flex-wrap:wrap; }
    .ms-row:first-child { border-top:none; }
    .ms-row .ms-label { font-weight:600; color:var(--navy); }
    .ms-row .ms-amt { font-weight:800; color:var(--navy); font-variant-numeric:tabular-nums; }
    .ms-row .ms-meta { font-size:11px; color:var(--light); }
    .ms-row .ms-acts { margin-left:auto; display:flex; gap:6px; }

    .kvline { display:flex; gap:10px; padding:8px 0; border-top:1px solid #f6f8fb; font-size:13px; align-items:center; flex-wrap:wrap; }
    .kvline:first-child { border-top:none; }
    .kvline .k { color:var(--muted); min-width:170px; }
    .kvline .v { color:var(--navy); font-weight:600; }

    /* Sponsor / inviter card */
    .sp-line { font-size:13px; color:var(--navy); padding:4px 0; }
    .sp-line.sp-name { font-weight:700; font-size:14px; }
    .sp-line .sp-dim { color:var(--muted); font-weight:500; }
    .sp-pill { margin:10px 0 12px; }
    .sp-hint { font-size:11.5px; color:var(--light); margin-top:8px; line-height:1.5; }
    .sp-form { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin:10px 0; }
    .sp-form input { padding:8px 10px; border:1px solid var(--border); border-radius:7px; font-size:12.5px; font-family:inherit; }
    ${panel ? '@container casemain (max-width: 820px) { .sp-form { grid-template-columns:1fr; } }' : '@media (max-width: 820px) { .sp-form { grid-template-columns:1fr; } }'}

    /* Document reminders card + dialog (block 2, 2026-11-06) */
    .rem-card { margin-bottom:16px; }
    .rem-msg.info, .rem-msg.ok, .rem-msg.err { margin-top:-4px; margin-bottom:16px; }
    .rem-btns { display:flex; gap:8px; flex-wrap:wrap; }
    .rem-sent { font-size:12.5px; color:var(--navy); margin-top:12px; line-height:1.6; }
    .rem-blocked, .rem-fail { font-size:12px; color:#b45309; background:#fffbeb; border-radius:7px; padding:6px 10px; margin-top:10px; }
    .rem-hint { font-size:11.5px; color:var(--light); margin-top:8px; line-height:1.5; max-width:var(--read-max); }
    .rem-to { font-size:13px; color:var(--navy); margin:4px 0 10px; }
    .rem-to .k { color:var(--muted); margin-right:6px; }
    .rem-warn { font-size:12.5px; color:#92400e; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:7px 10px; margin:0 0 8px; }
    .rem-lbl { display:block; font-size:12px; font-weight:700; color:var(--navy); margin:12px 0 4px; }
    .rem-lbl .muted { font-weight:500; }
    .rem-in { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--border); border-radius:7px; font-size:13px; font-family:inherit; }
    textarea.rem-in { resize:vertical; min-height:150px; line-height:1.5; }
    .rem-missing { background:#fff7ed; border:1px solid #fed7aa; border-radius:8px; padding:10px 12px; font-size:12.5px; max-height:220px; overflow:auto; }
    .rem-member { font-weight:700; color:var(--navy); margin:6px 0 2px; }
    .rem-cat { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.5px; color:#9a3412; margin:8px 0 2px; }
    .rem-list { margin:0; padding-left:18px; }
    .rem-list li { margin:2px 0; }
    .rem-q { background:#eff6ff; border:1px solid #bfdbfe; border-radius:8px; padding:10px 12px; font-size:12.5px; max-height:160px; overflow:auto; }
    .tdlg.rem-dlg { max-width:640px; }
    /* The email as the client will see it (Faran 2026-11-07): beside the edit boxes on a wide screen, behind an "Edit" / "See email" switch on a narrow one. */
    .rem-tabs { display:none; gap:8px; margin:6px 0 10px; }
    .rem-tabs .rem-tab { flex:1 1 0; justify-content:center; min-height:44px; font-size:16px; }
    .rem-tabs .rem-tab.on { background:var(--navy); border-color:var(--navy); color:#fff; }
    .rem-mail-state { font-weight:500; margin-left:6px; }
    .rem-mail-state.rem-mail-fail { color:#b45309; font-weight:600; }
    .rem-prob { font-size:12.5px; color:#991b1b; background:#fef2f2; border:1px solid #fecaca; border-radius:8px; padding:7px 10px; margin:0 0 8px; }
    .rem-frame { display:block; width:100%; height:62vh; min-height:380px; border:1px solid var(--border); border-radius:8px; background:#FAF8F4; }
    .rem-mail-note { font-size:11.5px; color:var(--light); margin-top:6px; line-height:1.5; }
    .rem-mail-subj { font-size:13px; color:var(--navy); margin:0 0 8px; overflow-wrap:anywhere; }
    .rem-mail-subj .k { color:var(--muted); margin-right:6px; }
    /* The pop-up opens at once with a spinner while the email is prepared (Faran 2026-11-07); a small one beside "Updating…". */
    .rem-loading { display:flex; align-items:center; justify-content:center; min-height:220px; font-size:14px; color:var(--navy); text-align:center; }
    .rem-spin { display:inline-block; flex:none; width:16px; height:16px; box-sizing:border-box; border:2px solid #e2e8f0; border-top-color:var(--navy); border-radius:50%; vertical-align:-3px; margin-right:8px; animation:spin .7s linear infinite; }
    .rem-spin[hidden] { display:none; }
    .rem-loading .rem-spin { width:28px; height:28px; border-width:3px; margin-right:12px; }
    .rem-mail-spin { width:12px; height:12px; margin:0 0 0 6px; vertical-align:-2px; }
    .rem-load-err { font-size:13.5px; color:#991b1b; background:#fef2f2; border:1px solid #fecaca; border-radius:8px; padding:12px 14px; margin:14px 0; line-height:1.5; }
    @media (prefers-reduced-motion: reduce) { .rem-spin { display:none; } }
    @media (min-width: 901px) {
      .tdlg.rem-dlg { max-width:1180px; }
      .rem-split { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:20px; align-items:start; }
    }
    @media (max-width: 900px) {
      .rem-tabs { display:flex; }
      .rem-split .rem-mail { display:none; }
      .rem-split.rem-show-mail .rem-edit { display:none; }
      .rem-split.rem-show-mail .rem-mail { display:block; }
    }
    /* Phones: the three buttons stack full width (16px / 44px), the preview is a full-screen sheet, nothing scrolls sideways. */
    @media (max-width: 600px) {
      .rem-btns .sbtn { width:100%; justify-content:center; font-size:16px; min-height:44px; }
      .tdlg-ov.rem-ov { padding:0; align-items:stretch; }
      .tdlg.rem-dlg { max-width:none; width:100%; height:100%; max-height:100vh; max-height:100dvh; border-radius:0; }
      .rem-in { font-size:16px; }
    }

    /* Team on this case (2026-11-24; round 2): the roles that fit the stage or have someone, tinted when they fit; the rest behind "+ Other role" */
    .team-card { margin-bottom:16px; }
    .team-row { display:flex; align-items:center; gap:10px; padding:9px 10px; border-top:1px solid #f6f8fb; flex-wrap:wrap; }
    .team-rows > .team-row:first-child { border-top:none; }
    .team-row.fit { background:var(--st-blue-bg); border-radius:8px; border-top-color:transparent; margin:2px 0; }
    .team-role { min-width:180px; font-size:13px; font-weight:700; color:var(--navy); display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    .team-fit { font-size:11px; font-weight:600; color:var(--st-blue-fg); }
    .team-people { display:flex; gap:6px; flex-wrap:wrap; align-items:center; flex:1; min-width:0; }
    .team-chip { display:inline-flex; align-items:center; gap:2px; background:#fff; border:1px solid var(--border); border-radius:16px; padding:3px 4px 3px 10px; font-size:12.5px; color:var(--navy); font-weight:600; max-width:100%; overflow-wrap:anywhere; }
    .team-chip.team, .team-chip.guess { padding-right:10px; background:#f8fafc; }
    .team-kind { font-size:10px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:.3px; margin-left:4px; }
    .team-x { border:none; background:none; cursor:pointer; color:var(--muted); font-size:13px; line-height:1; padding:0; border-radius:50%; width:26px; height:26px; display:inline-flex; align-items:center; justify-content:center; font-family:inherit; }
    .team-x:hover { color:#dc2626; background:#fef2f2; }
    .team-plus { border:1px solid var(--border); background:#fff; cursor:pointer; color:var(--navy); font-size:15px; font-weight:700; line-height:1; padding:0; border-radius:50%; width:28px; height:28px; display:inline-flex; align-items:center; justify-content:center; font-family:inherit; }
    .team-plus:hover { border-color:var(--navy); background:#f0f4f8; }
    .team-sug { border:1px dashed var(--navy); background:#fff; cursor:pointer; color:var(--navy); font-size:12.5px; font-weight:700; border-radius:16px; padding:4px 12px; font-family:inherit; max-width:100%; overflow-wrap:anywhere; }
    .team-sug:hover:not(:disabled) { background:#f0f4f8; border-style:solid; }
    .team-sug:disabled, .team-plus:disabled { opacity:.5; cursor:not-allowed; }
    .team-none { font-size:12px; color:var(--light); }
    .team-more { border:none; background:none; padding:6px 10px; margin-top:4px; color:var(--navy); font-size:12.5px; font-weight:700; cursor:pointer; font-family:inherit; text-decoration:underline; text-underline-offset:2px; }
    .team-foot { font-size:12px; color:var(--muted); margin-top:10px; line-height:1.5; }
    .team-undo { margin-left:8px; border:1px solid currentColor; background:transparent; color:inherit; font:inherit; font-weight:700; border-radius:6px; padding:2px 10px; cursor:pointer; }
    .team-sel { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--border); border-radius:7px; font-size:16px; font-family:inherit; background:#fff; color:var(--navy); margin-top:6px; }
    .team-also { display:flex; align-items:center; gap:8px; font-size:13px; color:var(--navy); margin-top:10px; cursor:pointer; overflow-wrap:anywhere; }
    .team-also input { width:18px; height:18px; margin:0; flex:none; }
    .team-what { font-size:12px; color:var(--muted); margin-top:10px; line-height:1.5; }
    /* Phones: every button a 44px target, the role above its people */
    @media (max-width: 600px) {
      .team-role { min-width:0; flex-basis:100%; }
      .team-x, .team-plus { width:44px; height:44px; font-size:16px; }
      .team-add, .team-sug, .team-more, .team-undo { min-height:44px; font-size:16px; }
      .team-sel { min-height:44px; }
      .team-also { min-height:44px; font-size:16px; }
      .team-also input { width:22px; height:22px; }
    }

    .tl { position:relative; padding-left:24px; }
    .tl::before { content:""; position:absolute; left:7px; top:6px; bottom:6px; width:2px; background:#e8edf4; border-radius:1px; }
    .tl-ev { position:relative; padding:0 0 16px 8px; }
    .tl-ev:last-child { padding-bottom:2px; }
    .tl-dot { position:absolute; left:-24px; top:3px; width:12px; height:12px; border-radius:50%; border:2.5px solid white; box-shadow:0 0 0 1.5px #e2e8f0; }
    .tl-date { font-size:10.5px; font-weight:700; color:#94a3b8; text-transform:uppercase; letter-spacing:.4px; }
    .tl-title { font-size:13px; font-weight:700; color:var(--navy); margin-top:1px; }
    .tl-detail { font-size:12px; color:var(--muted); margin-top:1px; }

    ${panel ? '@container casemain (max-width: 820px) {' : '@media (max-width: 820px) {'}
      .grid-2, .grid-3 { grid-template-columns:1fr; }
      .doc-strip { grid-template-columns:repeat(3,1fr); }
    }${panel ? '\n    /* the Consultation notes panel (caseNotesWidget.js): the main column narrows, so the rules above follow the main column, not the window */\n    ' + CASE_NOTES_CSS : ''}${emails ? '\n    /* the Emails tab (caseEmailsWidget.js) */\n    ' + CASE_EMAILS_CSS : ''}
  </style>
</head>
<body>

${buildNavHeader('dashboard')}

<main class="wrap">
  <a href="/admin/dashboard" class="back-lnk">← Back to Client Master</a>

  <div id="loading">
    <div class="spinner"></div>
    <div class="loading-text">Loading case ${safeRef}…</div>
  </div>

  <div id="error-msg"></div>

  <div id="content">
    <!-- Case header -->
    <div class="case-hd">
      <div class="case-hd-top">
        <div>
          <h1 class="case-name" id="c-name">—</h1>
          <div class="case-cid" id="c-cid" style="display:none"></div>
          <div class="case-sub" id="c-sub">—</div>
        </div>
        <div class="case-actions" id="c-actions"></div>
      </div>
      <div class="pill-row" id="c-pills"></div>
      <div class="act-msg" id="folder-msg"></div>
    </div>${panel ? '\n\n    <!-- the main column, then the Consultation notes beside every tab (after it in the page; shown as a bar above the tabs under 1100px) -->\n    <div class="case-body" id="case-body">\n    <div class="case-main">' : ''}

    <!-- Tabs -->
    <div class="tabbar" id="tabbar">
      <button class="tab active" data-tab="overview">Overview</button>
      <button class="tab" data-tab="documents">Documents</button>
      <button class="tab" data-tab="questionnaire">Questionnaire</button>
      <button class="tab" data-tab="payments">Payments</button>
      <button class="tab" data-tab="meetings">Meetings</button>
      <button class="tab" data-tab="timeline">Timeline</button>
      <button class="tab" data-tab="updates">Updates</button>${emails ? '\n      ' + caseEmailsTabButton : ''}
    </div>

    <!-- Overview -->
    <div class="tab-panel active" id="panel-overview">
      <div class="grid grid-2" style="margin-bottom:16px">
        <div class="card">
          <div class="card-title">📝 Questionnaire readiness</div>
          <div class="meter">
            <div class="meter-num" id="q-pct">—</div>
            <div class="meter-bar"><div class="meter-fill" id="q-bar" style="width:0%"></div></div>
          </div>
          <div class="muted" id="q-sub" style="margin-top:10px"></div>
        </div>
        <div class="card">
          <div class="card-title">📂 Document readiness</div>
          <div class="meter">
            <div class="meter-num" id="d-pct">—</div>
            <div class="meter-bar"><div class="meter-fill" id="d-bar" style="width:0%"></div></div>
          </div>
          <div class="muted" id="d-sub" style="margin-top:10px"></div>
        </div>
      </div>

      <!-- Team on this case (2026-11-24; round 2: below the readiness meters): who is on the case by role; + / ✕ for a Monday sign-in who may change it -->
      <div class="card team-card" id="team-card" style="display:none"></div>
      <div class="act-msg" id="team-msg" role="status" style="margin:-4px 0 16px"></div>

      <!-- Document reminders (block 2) — the three buttons + the "Sent:" line; hidden with a reason when the case cannot be reminded -->
      <div class="card rem-card" id="rem-ov" style="display:none"></div>
      <div class="act-msg rem-msg" id="rem-msg-ov"></div>

      <div class="grid grid-2">
        <div class="card">
          <div class="card-title">👪 Family on this case <span class="cnt" id="fam-cnt"></span></div>
          <div id="fam-list"></div>
          <div id="fam-add"></div>
          <div class="act-msg" id="fam-msg"></div>
        </div>
        <div class="card">
          <div class="card-title">🧾 Questionnaire members <span class="cnt" id="qm-cnt"></span></div>
          <div id="qm-list"></div>
        </div>
      </div>

      <!-- Other cases of this client (build step 5) — the same Client ID on Client Master; hidden when the client has no ID or no other case -->
      <div class="card" id="oc-card" style="display:none;margin-top:16px"></div>

      <!-- Sponsor / inviter — hidden unless the case type has a sponsor role -->
      <div class="card" id="sp-card" style="display:none;margin-top:16px">
        <div class="card-title">🤝 Sponsor / inviter</div>
        <div id="sp-body"></div>
        <div class="act-msg" id="sp-msg"></div>
      </div>

      <div class="card" style="margin-top:16px">
        <div class="card-title">📑 Documents <span class="cnt" id="doc-total"></span></div>
        <div class="doc-strip" id="doc-strip"></div>
        <div id="doc-cats"></div>
      </div>
    </div>

    <!-- Documents tab — inline review actions -->
    <div class="tab-panel" id="panel-documents">
      <div class="card rem-card" id="rem-doc" style="display:none"></div>
      <div class="act-msg rem-msg" id="rem-msg-doc"></div>
      <div class="card">
        <div class="card-title">📂 Document review
          <span class="cnt"><a class="act-btn" id="doc-review-lnk" target="_blank" rel="noopener" style="font-size:11px;padding:5px 10px">Full review page (uploads &amp; replies) →</a></span>
        </div>
        <div class="muted" style="margin-bottom:10px">Mark a received document reviewed, or send it back with a note — the client is notified automatically.</div>
        <div id="docs-actionable"></div>
        <div id="doc-act-msg" class="act-msg"></div>
      </div>
    </div>

    <!-- Questionnaire tab — member sections + links -->
    <div class="tab-panel" id="panel-questionnaire">
      <div class="card">
        <div class="card-title">📝 Questionnaire
          <span class="cnt" id="qt-cnt"></span>
        </div>
        <div class="tab-actions" id="q-actions"></div>
        <div id="qt-list" style="margin-top:12px"></div>
        <div id="qt-embed" style="margin-top:14px"></div>
      </div>
    </div>

    <!-- Payments tab — retainer + milestone e-Transfers -->
    <div class="tab-panel" id="panel-payments">
      <div class="card">
        <div class="card-title">💳 Retainer &amp; milestone payments <span class="cnt" id="pay-cnt"></span></div>
        <div id="pay-body"></div>
        <div id="pay-act-msg" class="act-msg"></div>
      </div>
    </div>

    <!-- Meetings tab — consultation artifacts from the linked lead -->
    <div class="tab-panel" id="panel-meetings">
      <div class="card">
        <div class="card-title">🎥 Consultation meeting</div>
        <div id="meet-body"></div>
      </div>
    </div>

    <!-- Timeline tab — derived from recorded timestamps -->
    <div class="tab-panel" id="panel-timeline">
      <div class="card">
        <div class="card-title">🕓 Case timeline <span class="cnt" id="tl-cnt"></span></div>
        <div class="muted" style="margin-bottom:12px;max-width:var(--read-max)">Built from the dates the system records — inquiry, invite, consultation, retainer, payments, submissions and document uploads. Times are Toronto (Eastern) time.</div>
        <div id="tl-list"></div>
      </div>
    </div>

    <!-- Updates tab — the Monday "Updates" thread (case row + linked lead rows) -->
    <div class="tab-panel" id="panel-updates">
      <div class="card">
        <div class="card-title">💬 Updates <span class="cnt" id="updw-cnt"></span></div>
        <div class="muted" style="margin-bottom:12px;max-width:var(--read-max)">The same thread Monday shows on this case — system notes and team comments, newest first. Lead-tagged entries are the pre-retainer history. Posting writes to the case's Monday thread.</div>
        ${updatesWidgetHtml('updw')}
      </div>
    </div>${emails ? '\n\n    ' + caseEmailsHtml() : ''}${panel ? '\n    </div><!-- /case-main -->\n' + caseNotesHtml() + '\n    </div><!-- /case-body -->' : ''}

  </div><!-- /content -->
</main>

<script>
var CASE_REF = ${JSON.stringify(caseRef).replace(/</g, '\\u003c')};
${UPDATES_WIDGET_JS}

${SHARED_AUTH_JS}
${STATUS_TONE_JS}
${PAYMENT_UI_JS}
${DEADLINE_CHANGE_JS}
tdotUpdatesMount({ prefix: 'updw', threadUrl: '/api/case-updates/' + encodeURIComponent(CASE_REF) });${panel ? '\n' + CASE_NOTES_JS + '\ntdotCaseNotesMount({ caseRef: CASE_REF });' : ''}${emails ? '\n' + CASE_EMAILS_JS + '\ntdotCaseEmailsMount({ caseRef: CASE_REF, adminsOnly: ' + (emailsMode === 'admins') + ' });' : ''}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function pctColor(p) { return p >= 80 ? 'var(--st-green-solid)' : (p >= 50 ? 'var(--st-amber-solid)' : 'var(--st-red-solid)'); }

var ROLE_LABEL = {
  PrincipalApplicant: 'Principal applicant', Spouse: 'Spouse', DependentChild: 'Dependent child',
  Sponsor: 'Sponsor', WorkerSpouse: 'Worker spouse', Parent: 'Parent', Sibling: 'Sibling'
};
/* On a Super Visa the applicants are the parents: the principal applicant's spouse is the
   SECOND PARENT (the same rule as src/utils/familyRoleLabels.js — keep the two together). */
var CASE_TYPE = '', CASE_SUB_TYPE = '';
function svRole(role) {
  if (!/^super\\s*visa$/i.test(String(CASE_TYPE || '').trim())) return '';
  var n = String(role || '').toLowerCase().replace(/^\\s+|\\s+$/g, '');
  if (/non[\\s-]?accompanying|worker/.test(n)) return '';
  var w = /grandparent/i.test(String(CASE_SUB_TYPE || '')) ? 'grandparent' : 'parent';
  if (/^(dependent\\s+)?spouse\\b/.test(n)) return 'Second ' + w;
  if (/^principal\\s*applicant\\b/.test(n)) return 'First ' + w + ' (principal applicant)';
  return '';
}
function roleName(role) { return svRole(role) || ROLE_LABEL[role] || role; }

function statusTag(s) {
  if (s === 'Submitted') return '<span class="status-tag done">Submitted</span>';
  if (s === 'In Progress') return '<span class="status-tag prog">In progress</span>';
  return '<span class="status-tag none">Not started</span>';
}

/* The shared status colours: reviewed = green, received (to look at) = blue, rework = red, missing / not applicable = grey. */
var DOC_DOT = { Reviewed:'var(--st-green-solid)', Received:'var(--st-blue-solid)', 'Rework Required':'var(--st-red-solid)', Missing:'var(--st-grey-solid)', 'Not Applicable':'var(--st-grey-solid)' };
var NA_ENABLED = false;   // "Not applicable" buttons — set per load from the server's switch

/* The pills under the client's name. Their own function so a saved deadline redraws only them
   (never the whole case: loadCase asks the server for about ten reads). */
var DL_FLASH = null;   // { text, until }: "✓ Deadline saved" beside the pill for a few seconds
function renderPills(d) {
  var healthCls = d.health === 'Red' ? 'red' : (d.health === 'Orange' ? 'amber' : (d.health === 'Green' ? 'green' : 'grey'));
  var pills = '';
  if (d.cmUnavailable) {
    // The Client Master read failed — show honest 'unavailable' pills instead
    // of fabricated 'Not Started / Unpaid' defaults the staffer would act on.
    pills += '<span class="pill grey"><span class="pk">Stage</span> unavailable — reload</span>';
    pills += '<span class="pill grey"><span class="pk">Payment</span> unavailable — reload</span>';
  } else {
    var payCls = d.paymentStatus === 'Paid' ? 'green' : (/unpaid/i.test(d.paymentStatus) ? 'red' : 'amber');
    pills += '<span class="pill ' + stageTone(d.caseStage) + '"><span class="pk">Stage</span> ' + escHtml(d.caseStage) + '</span>';   // the stage's own colour (adminShared stageTone)
    pills += '<span class="pill ' + payCls + '"><span class="pk">Payment</span> ' + escHtml(d.paymentStatus) + '</span>';
  }
  pills += '<span class="pill ' + healthCls + '"><span class="pk">Health</span> ' + escHtml(d.health) + '</span>';
  // Another Client Master row has the same case number (2026-HC-001, 12-24): say so — this page shows the oldest row.
  if (Number(d.sharedCaseRef) > 1) pills += '<span class="pill red" title="' + escHtml((Number(d.sharedCaseRef) - 1) + ' other Client Master row(s) have this same case number. This page shows the oldest one. Ask an admin to give the other case its own number.') + '"><span class="pk">Case number</span> shared with ' + escHtml(String(Number(d.sharedCaseRef) - 1)) + ' other case' + (Number(d.sharedCaseRef) > 2 ? 's' : '') + '</span>';
  pills += '<span class="pill grey"><span class="pk">Manager</span> ' + escHtml(d.manager) + '</span>';
  if (d.clientDeadline && d.clientDeadline !== 'Not set') pills += '<span class="pill ' + (/^Real/.test(d.clientDeadline) ? 'red' : 'purple') + '"><span class="pk">Client deadline</span> ' + escHtml(d.clientDeadline) + '</span>';
  else pills += '<span class="pill grey"><span class="pk">Client deadline</span> Not set</span>';
  // Change (2026-11-10): only where the server says the write is allowed (a Monday sign-in who may see the case)
  if (d.canChangeDeadline && d.itemId) pills += '<button type="button" class="dlc-btn" id="dl-change-btn" title="Change this case’s deadline (a reason is needed; a note is added on the case)">Change…</button>';
  if (DL_FLASH && DL_FLASH.until > Date.now()) pills += '<span class="dlc-ok" id="dl-change-ok" role="status">' + escHtml(DL_FLASH.text) + '</span>';
  if (d.deadline) pills += '<span class="pill amber"><span class="pk">SLA deadline</span> ' + escHtml(d.deadline) + '</span>';
  document.getElementById('c-pills').innerHTML = pills;
  var dcb = document.getElementById('dl-change-btn');
  if (dcb) dcb.onclick = function() { caseDeadlineDlg(); };
}
/* Change the client deadline (2026-11-10): the shared pop-up (deadlineChangeUi.js). After a save only the pills are redrawn. */
function caseDeadlineApply(cur, text) {
  if (!LAST_D || !cur) return;
  LAST_D.clientDeadlineRaw = { type: String(cur.type || ''), actualDeadline: String(cur.actualDeadline || ''), promisedSubmissionDate: String(cur.promisedSubmissionDate || '') };
  LAST_D.clientDeadline = cur.text || text || tdotDeadlineText(LAST_D.clientDeadlineRaw);
  renderPills(LAST_D);
}
function caseDeadlineDlg() {
  var d = LAST_D;
  if (!d || !d.itemId || typeof tdotDeadlineChange !== 'function') return;
  tdotDeadlineChange({
    url: '/admin/case-deadline',
    itemId: String(d.itemId),
    caseLine: (d.caseRef || CASE_REF) + ' · ' + (d.clientName || ''),
    current: d.clientDeadlineRaw || {},
    onSaved: function(dl, j) {
      DL_FLASH = { text: j && j.unchanged && !j.noted ? 'No change needed' : '✓ Deadline saved', until: Date.now() + 6000 };
      setTimeout(function() { var e = document.getElementById('dl-change-ok'); if (e && e.parentNode) e.parentNode.removeChild(e); }, 6100);
      caseDeadlineApply(dl);
    },
    onCurrent: function(cur) { caseDeadlineApply(cur); },
    focusBack: function() { var b = document.getElementById('dl-change-btn'); if (b) b.focus(); }
  });
}

/* ── Team on this case (2026-11-24) ─────────────────────────────────────
   The four roles the app may set (Case Support Officer, Case Manager, Submission Team, Ops Supervisor), the
   role(s) that fit the case's stage first and tinted. "+" adds a person ALONGSIDE who is there; ✕ removes
   that one person (teams are shown, never removed here). The server writes one Monday column and adds a note
   on the case; only the box (and the Manager pill) is redrawn from its answer.
   Round 2 (Faran 2026-11-24): only the roles that fit the stage or have someone are shown, the rest behind
   "+ Other role"; an empty role that fits the stage (or an empty Ops Supervisor) offers the usual person as a
   one-tap chip, with Undo for 30 seconds; the staff list comes with the page; a Case Support Officer handover
   is one step ("Also take <name> off this case"). */
var TEAM_STAFF = null;   // the staff list: sent with the page (team.staff), else read once for this page
var TEAM_LOST = '';      // the server's words when this person took themselves off the case
var TEAM_MORE = false;   // "+ Other role" opened — kept across redraws
var TEAM_BUSY = false;   // a one-tap add or an Undo on its way (one at a time)
var TEAM_UNDO = null;    // { role, id, name, label, until, timer }: the Undo offered after your own one-tap add
var TEAM_UNDO_MS = 30000;
function teamHeaders(json) { var k = peekKey(), h = k ? { 'X-Api-Key': k } : {}; if (json) h['Content-Type'] = 'application/json'; return h; }
function teamRole(role) {
  var t = LAST_D && LAST_D.team, rs = (t && t.roles) || [];
  for (var i = 0; i < rs.length; i++) if (rs[i].role === role) return rs[i];
  return null;
}
function teamArticle(label) { return /^[AEIOU]/.test(String(label || '')) ? 'an ' : 'a '; }
function teamSignIn(j) { return remSignInHtml({ j: j || {} }); }   // the reminders' sign-in link: back to THIS case page
/* The Monday sign-in is gone (401), or only the team key is left (403 key-only): both need the sign-in link. */
function teamNeedsSignIn(res) { return res.status === 401 || !!(res.j && res.j.code === 'key-only'); }
/* ...and the box stops offering + / ✕ (they would keep failing): it shows the sign-in footer instead. */
function teamSignedOut() {
  if (!LAST_D || !LAST_D.team) return;
  LAST_D.team.signedIn = false; LAST_D.team.canAssign = false;
  teamUndoClear();
  renderTeam(LAST_D.team);
}
function teamStaff() { return TEAM_STAFF || (LAST_D && LAST_D.team && LAST_D.team.staff) || null; }
/* Which rows show: the roles that fit the stage or have someone in them; the rest behind "+ Other role".
   An empty role with a one-tap name shows too (the empty Ops Supervisor: its chip must be seen to be used).
   Nothing fits and nobody is set: the Case Support Officer shows, with the fold — decided BEFORE the chip rows,
   so an Ops Supervisor chip never hides it. */
function teamSplit(t) {
  var roles = t.roles || [];
  var base = function(r) { return !!(r.highlight || (r.entries || []).length); };
  var chip = function(r) { return !!(t.canAssign && r.suggest && r.suggest.id); };
  var fallback = null;
  if (roles.length && !roles.some(base)) {
    fallback = roles[0];
    for (var i = 0; i < roles.length; i++) if (roles[i].role === 'officer') { fallback = roles[i]; break; }
  }
  var shown = [], rest = [];
  roles.forEach(function(r) { ((base(r) || chip(r) || r === fallback) ? shown : rest).push(r); });
  return { shown: shown, rest: rest };
}
function teamRowHtml(t, r) {
  var entries = r.entries || [];
  var people = entries.map(function(e) {
    // a person named only by position in Monday's text (e.guess) gets no ✕: the confirm must never name the wrong person
    var x = (t.canAssign && e.kind === 'person' && !e.guess)
      ? '<button type="button" class="team-x" data-team-rm="' + escHtml(r.role) + '" data-uid="' + escHtml(e.id) + '" aria-label="Remove ' + escHtml(e.name) + ' as ' + escHtml(r.label) + '" title="Remove ' + escHtml(e.name) + '">✕</button>'
      : '';
    var cls = e.kind === 'team' ? ' team' : (x ? '' : ' guess');
    return '<span class="team-chip' + cls + '">' + escHtml(e.name) + (e.kind === 'team' ? '<span class="team-kind">team</span>' : '') + x + '</span>';
  }).join('');
  var tail = '';
  if (t.canAssign) {
    if (!entries.length) {
      // one tap adds the usual person (Undo for 30 s); the other button opens the pop-up
      var sug = r.suggest && r.suggest.id ? '<button type="button" class="team-sug" data-team-sug="' + escHtml(r.role) + '" data-uid="' + escHtml(r.suggest.id) + '"' + (TEAM_BUSY ? ' disabled' : '') +
        ' title="Add ' + escHtml(r.suggest.name) + ' as ' + escHtml(r.label) + ' now (Undo for 30 seconds)">+ ' + escHtml(r.suggest.name) + '</button>' : '';
      tail = sug + '<button type="button" class="sbtn team-add" data-team-add="' + escHtml(r.role) + '">' + (sug ? 'Someone else…' : '+ Add ' + escHtml(r.label)) + '</button>';
    } else {
      tail = '<button type="button" class="team-plus" data-team-add="' + escHtml(r.role) + '" aria-label="Add another ' + escHtml(r.label) + '" title="Add another ' + escHtml(r.label) + '">+</button>';
    }
  } else if (!entries.length) {
    people = '<span class="team-none">Nobody</span>';
  }
  return '<div class="team-row' + (r.highlight ? ' fit' : '') + '" data-role="' + escHtml(r.role) + '"><div class="team-role">' + escHtml(r.label) +
    (r.highlight ? ' <span class="team-fit">this stage</span>' : '') + '</div><div class="team-people">' + people + tail + '</div></div>';
}
function renderTeam(t) {
  var card = document.getElementById('team-card');
  if (!card) return;
  if (!t || !t.roles) { card.style.display = 'none'; card.innerHTML = ''; return; }
  if (t.staff && !TEAM_STAFF) TEAM_STAFF = t.staff;
  var h = '<div class="card-title">👥 Team on this case</div>';
  if (!t.available) {
    card.innerHTML = h + '<div class="muted">Who is on this case could not be read just now. Reload the page in a moment.</div>';
    card.style.display = '';
    return;
  }
  var sp = teamSplit(t);
  var rows = TEAM_MORE ? sp.shown.concat(sp.rest) : sp.shown;
  h += '<div class="team-rows">' + rows.map(function(r) { return teamRowHtml(t, r); }).join('') + '</div>';
  if (sp.rest.length && !TEAM_MORE) h += '<button type="button" class="team-more" data-team-more="1" aria-expanded="false">+ Other role</button>';
  if (!t.canAssign) {
    if (TEAM_LOST) h += '<div class="team-foot">' + escHtml(TEAM_LOST) + '</div>';
    else if (!t.signedIn) h += '<div class="team-foot">' + teamSignIn({ error: 'To change who is on this case, sign in with Monday (the note on the case names you).' }) + '</div>';
    else h += '<div class="team-foot">Only staff on this case can change who is on it.</div>';
  }
  card.innerHTML = h;
  card.style.display = '';
}
/* One click handler for the box (the buttons are redrawn after every change). */
function teamClick(e) {
  var b = e.target && e.target.closest ? e.target.closest('[data-team-add],[data-team-rm],[data-team-sug],[data-team-more]') : null;
  if (!b) return;
  if (b.getAttribute('data-team-more')) { TEAM_MORE = true; renderTeam(LAST_D && LAST_D.team); teamFocus('#team-card .team-row:last-child [data-team-add]'); return; }
  if (b.getAttribute('data-team-sug')) { teamQuick(b.getAttribute('data-team-sug'), b.getAttribute('data-uid')); return; }
  if (b.getAttribute('data-team-add')) teamAddDlg(b.getAttribute('data-team-add'));
  else teamRmDlg(b.getAttribute('data-team-rm'), b.getAttribute('data-uid'));
}
/* The answer's cell into the page: the box, and the Manager pill when it was the Case Manager. */
function teamApply(role, cell, canAssign, message) {
  var r = teamRole(role);
  if (!r || !cell) return;
  r.names = (cell.names || []).slice();
  r.personIds = (cell.personIds || []).map(String);
  r.teamIds = (cell.teamIds || []).map(String);
  r.entries = (cell.entries || []).slice();
  if (canAssign === false) { LAST_D.team.canAssign = false; TEAM_LOST = message || 'You can no longer change who is on this case.'; teamUndoClear(); }
  if (role === 'manager') { LAST_D.manager = r.names.length ? r.names.join(', ') : 'Unassigned'; renderPills(LAST_D); }
  renderTeam(LAST_D.team);
}
function teamFocus(sel) { var b = document.querySelector(sel); if (b) { try { b.focus(); } catch (e) {} } }
/* One request to the server: { ok, status, j } (never rejects for an HTTP error; a network failure rejects). */
function teamPost(body) {
  return fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/assign', { method: 'POST', headers: teamHeaders(true), credentials: 'same-origin', body: JSON.stringify(body) })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); });
}
function teamExpected(r) { return { personIds: (r.personIds || []).slice(), teamIds: (r.teamIds || []).slice() }; }
/* The words after a change: what Monday kept, and anything the staffer must know. */
function teamOkText(j, okText) {
  if (j.unchanged) return 'No change needed.';
  var t = okText;
  if (j.removed && j.removed.length) t += ' ' + j.removed.map(function(x) { return x.name; }).join(', ') + ' taken off.';
  if (j.changedMeanwhile) t += ' (It had changed in Monday since the page loaded — the box shows it as it is now.)';
  if (j.noteFailed) t += ' The note may not have been added — check the case’s updates before adding it by hand.';
  if (j.lostAccess) t += ' ' + (j.message || '');
  return t;
}
/* A failed answer under the box (the one-tap add, the Undo, or a pop-up closed after the long wait). */
function teamFailUnder(res) {
  var j = (res && res.j) || {};
  if (res && teamNeedsSignIn(res)) {
    teamSignedOut();
    var m = document.getElementById('team-msg'); if (m) { m.className = 'act-msg err'; m.innerHTML = teamSignIn(j); }
    return;
  }
  actMsg('team-msg', 'err', res ? (j.error || ('Something went wrong (' + res.status + '). The result is unknown — check the case before trying again.')) : 'No answer — the result is unknown. Check the case before trying again.');
}
/* ── Undo (30 s) after your own one-tap add ── */
function teamUndoClear() {
  if (TEAM_UNDO && TEAM_UNDO.timer) clearTimeout(TEAM_UNDO.timer);
  TEAM_UNDO = null;
  var b = document.querySelector('#team-msg [data-team-undo]');
  if (b && b.parentNode) b.parentNode.removeChild(b);
}
function teamUndoOffer(role, id, name, label, text) {
  teamUndoClear();
  var m = document.getElementById('team-msg');
  if (!m) return;
  m.className = 'act-msg ok';
  m.innerHTML = escHtml(text) + ' <button type="button" class="team-undo" data-team-undo="1" aria-label="Undo: take ' + escHtml(name) + ' off as ' + escHtml(label) + '">Undo</button>';
  TEAM_UNDO = { role: role, id: String(id), name: name, label: label, until: Date.now() + TEAM_UNDO_MS };
  TEAM_UNDO.timer = setTimeout(function() { teamUndoClear(); }, TEAM_UNDO_MS);
}
function teamUndoClick(e) {
  var b = e.target && e.target.closest ? e.target.closest('[data-team-undo]') : null;
  if (b) teamUndo();
}
function teamUndo() {
  var u = TEAM_UNDO, r = u && teamRole(u.role);
  if (!u || !r || TEAM_BUSY || u.until < Date.now() || !LAST_D.team.canAssign) { teamUndoClear(); return; }
  teamUndoClear();
  TEAM_BUSY = true;
  actMsg('team-msg', 'info', 'Undoing…');
  // no confirm: it takes off only the person YOU just added (the server checks that too)
  teamPost({ role: u.role, op: 'remove', userId: u.id, undo: true, expected: teamExpected(r) })
    .then(function(res) {
      TEAM_BUSY = false;
      var j = res.j || {};
      if (res.ok) {
        teamApply(u.role, j.cell, j.canAssign, j.message);
        actMsg('team-msg', j.noteFailed ? 'err' : 'ok', teamOkText(j, 'Undone — ' + u.name + ' is no longer ' + u.label + '.'));
        return;
      }
      renderTeam(LAST_D.team);
      teamFailUnder(res);
    })
    .catch(function() { TEAM_BUSY = false; renderTeam(LAST_D.team); teamFailUnder(null); });
}
/* ── The one-tap suggestion: adds at once ── */
function teamQuick(role, uid) {
  var r = teamRole(role);
  if (!r || TEAM_BUSY || !LAST_D.team.canAssign || !r.suggest || String(r.suggest.id) !== String(uid)) return;
  var name = r.suggest.name, label = r.label;
  teamUndoClear();
  TEAM_BUSY = true;
  renderTeam(LAST_D.team);   // the chip shows disabled while it is sent
  actMsg('team-msg', 'info', 'Adding ' + name + ' as ' + label + '…');
  teamPost({ role: role, op: 'add', userId: String(uid), expected: teamExpected(r) })
    .then(function(res) {
      TEAM_BUSY = false;
      var j = res.j || {};
      if (res.ok) {
        teamApply(role, j.cell, j.canAssign, j.message);
        var text = teamOkText(j, '✓ ' + name + ' added as ' + label + '.');
        // Undo only for an add that really happened, by you, just now
        if (!j.unchanged && j.canAssign !== false) teamUndoOffer(role, uid, name, label, text);
        else actMsg('team-msg', j.noteFailed ? 'err' : 'ok', text);
        if (j.noteFailed) { var m = document.getElementById('team-msg'); if (m) m.className = 'act-msg err'; }
        teamFocus('[data-team-add="' + role + '"]');
        return;
      }
      renderTeam(LAST_D.team);
      teamFailUnder(res);
    })
    .catch(function() { TEAM_BUSY = false; renderTeam(LAST_D.team); teamFailUnder(null); });
}
/* Send one change from a pop-up. Answers land in this pop-up only while it is the same opening (c.still). */
function teamSend(c, st, op, userId, okText) {
  var err = c.box.querySelector('#team-err');
  err.textContent = '';
  c.setBusy(true);
  if (st.sel) st.sel.disabled = true;
  var go = c.box.querySelector('#team-go');
  if (go) go.disabled = true;
  var id = c.openId;
  var done = function() { if (!c.still(id)) return false; c.setBusy(false); if (st.sel) st.sel.disabled = false; if (go) go.disabled = st.sel ? !st.sel.value : false; return true; };
  teamUndoClear();
  var body = { role: st.role, op: op, userId: String(userId), expected: st.expected };
  if (st.also && st.also.length) body.alsoRemove = st.also.slice();
  teamPost(body)
    .then(function(res) {
      var j = res.j || {};
      if (res.ok) {
        // the box follows what Monday kept, even when the pop-up was closed after the long wait
        teamApply(st.role, j.cell, j.canAssign, j.message);
        actMsg('team-msg', j.noteFailed ? 'err' : 'ok', teamOkText(j, okText));
        if (!c.still(id)) return;
        c.close(true, 'done');
        teamFocus('[data-team-add="' + st.role + '"]');
        return;
      }
      var signIn = teamNeedsSignIn(res);
      if (signIn) teamSignedOut();
      var said = j.error || ('Something went wrong (' + res.status + '). The result is unknown — check the case before trying again.');
      if (!done()) {
        // the pop-up was closed after the long wait: the answer goes under the box (never dropped)
        if (signIn) { var m = document.getElementById('team-msg'); if (m) { m.className = 'act-msg err'; m.innerHTML = teamSignIn(j); } return; }
        actMsg('team-msg', 'err', said);
        return;
      }
      if (signIn) { err.innerHTML = teamSignIn(j); return; }
      err.textContent = said;
    })
    .catch(function() {
      var said = 'No answer — the result is unknown. Check the case before trying again.';
      if (!done()) { actMsg('team-msg', 'err', said); return; }
      err.textContent = said;
    });
}
/* The picker: "Usually <role>" (who holds it on open cases, fewest open first, with the count), then everyone else A → Z.
   Without counts (a cold cache on the server) it is the plain A → Z list. People already in the role are greyed out. */
function teamOptions(r, staff, onIds) {
  var on = {}, byId = {}, inUsual = {};
  (onIds || []).forEach(function(p) { on[String(p)] = true; });
  (staff || []).forEach(function(u) { byId[String(u.id)] = u; });
  var opt = function(u, open) {
    var already = on[String(u.id)];
    return '<option value="' + escHtml(String(u.id)) + '"' + (already ? ' disabled' : '') + '>' + escHtml(u.name) +
      (open != null ? ' — ' + open + ' open' : '') + (already ? ' — already on' : '') + '</option>';
  };
  var usual = [];
  (r.usual || []).forEach(function(x) { var u = byId[String(x.id)]; if (u && !inUsual[String(u.id)]) { inUsual[String(u.id)] = true; usual.push(opt(u, x.open)); } });
  var rest = (staff || []).filter(function(u) { return !inUsual[String(u.id)]; }).map(function(u) { return opt(u, null); });
  if (!usual.length) return '<option value="">Choose a person…</option>' + rest.join('');
  return '<option value="">Choose a person…</option><optgroup label="Usually ' + escHtml(r.label) + '">' + usual.join('') + '</optgroup>' +
    (rest.length ? '<optgroup label="Everyone else">' + rest.join('') + '</optgroup>' : '');
}
function teamAddDlg(role) {
  var r = teamRole(role);
  if (!r || !LAST_D.team.canAssign || typeof tdotDialogNew !== 'function') return;
  var st = { role: role, expected: teamExpected(r), also: [] };
  // the handover (Case Support Officer only): an unticked box per person there now, named by id (never a guess, never a team)
  var also = role === 'officer' ? (r.entries || []).filter(function(e) { return e.kind === 'person' && !e.guess; }) : [];
  var c = tdotDialogNew({ cls: 'team-dlg', group: 'team', labelledBy: 'team-h' });
  c.box.innerHTML = '<h3 id="team-h">Add ' + teamArticle(r.label) + escHtml(r.label) + '</h3>' +
    '<select id="team-sel" class="team-sel" aria-label="Person to add as ' + escHtml(r.label) + '" disabled><option value="">Loading the staff list…</option></select>' +
    also.map(function(e) { return '<label class="team-also"><input type="checkbox" data-also="' + escHtml(e.id) + '"> Also take ' + escHtml(e.name) + ' off this case</label>'; }).join('') +
    '<div class="team-what">Monday tells them; a note is added on the case.</div>' +
    '<div class="tdlg-err" id="team-err" role="alert"></div>' +
    '<div class="tdlg-actions"><button type="button" class="tdlg-btn" data-x="1" id="team-cancel">Cancel</button><button type="button" class="tdlg-btn primary" id="team-go" disabled>Add</button></div>';
  st.sel = c.box.querySelector('#team-sel');
  c.box.querySelector('#team-cancel').onclick = function() { c.tryClose('cancel'); };
  st.sel.onchange = function() { c.box.querySelector('#team-go').disabled = !!c.busy || !st.sel.value; };
  c.box.querySelector('#team-go').onclick = function() {
    var v = st.sel.value, name = '', staff = teamStaff() || [];
    if (!v) { c.box.querySelector('#team-err').textContent = 'Choose a person first.'; return; }
    for (var i = 0; i < staff.length; i++) if (String(staff[i].id) === v) name = staff[i].name;
    st.also = [];
    var boxes = c.box.querySelectorAll ? c.box.querySelectorAll('input[data-also]') : [];
    for (var k = 0; k < boxes.length; k++) if (boxes[k].checked) st.also.push(boxes[k].getAttribute('data-also'));
    teamSend(c, st, 'add', v, '✓ ' + (name || 'The person') + ' added as ' + r.label + '.');
  };
  var id = c.openId;
  var fill = function() {
    st.sel.innerHTML = teamOptions(r, teamStaff(), st.expected.personIds);
    st.sel.value = '';
    st.sel.disabled = false;
    try { st.sel.focus(); } catch (e) {}
  };
  if (teamStaff()) { fill(); return; }
  // the fallback: the staff list did not come with the page
  fetch('/admin/client-master/assignable-users', { headers: teamHeaders(false), credentials: 'same-origin' })
    .then(function(res) { return res.json().catch(function() { return {}; }).then(function(j) { return { ok: res.ok && j.ok, status: res.status, j: j }; }); })
    .then(function(res) {
      if (!c.still(id)) return;
      if (!res.ok) {
        st.sel.innerHTML = '<option value="">The staff list could not be loaded</option>';
        var e1 = c.box.querySelector('#team-err');
        if (teamNeedsSignIn(res)) { teamSignedOut(); e1.innerHTML = teamSignIn(res.j); } else e1.textContent = (res.j && res.j.error) || 'The staff list could not be loaded. Close this and try again.';
        return;
      }
      TEAM_STAFF = res.j.users || [];
      if (res.j.usual && res.j.usual[role] && !(r.usual && r.usual.length)) r.usual = res.j.usual[role];
      fill();
    })
    .catch(function() {
      if (!c.still(id)) return;
      st.sel.innerHTML = '<option value="">The staff list could not be loaded</option>';
      c.box.querySelector('#team-err').textContent = 'The staff list could not be loaded (no answer). Close this and try again.';
    });
}
function teamRmDlg(role, uid) {
  var r = teamRole(role), e = null;
  if (!r || !LAST_D.team.canAssign || typeof tdotDialogNew !== 'function') return;
  for (var i = 0; i < (r.entries || []).length; i++) if (r.entries[i].kind === 'person' && !r.entries[i].guess && String(r.entries[i].id) === String(uid)) e = r.entries[i];
  if (!e) return;
  var self = LAST_D.team.me && String(uid) === String(LAST_D.team.me);
  var st = { role: role, expected: teamExpected(r) };
  var c = tdotDialogNew({ cls: 'team-dlg', group: 'team', labelledBy: 'team-h' });
  c.box.innerHTML = '<h3 id="team-h">Remove ' + escHtml(e.name) + ' as ' + escHtml(r.label) + '?</h3>' +
    (self ? '<div class="rem-warn" style="margin-top:10px">This is you. If staff see only their own cases, you may no longer be able to open this case afterwards.</div>' : '') +
    '<div class="tdlg-err" id="team-err" role="alert"></div>' +
    '<div class="tdlg-actions"><button type="button" class="tdlg-btn" data-x="1" id="team-cancel">Cancel</button><button type="button" class="tdlg-btn danger" id="team-go">Remove</button></div>';
  c.box.querySelector('#team-cancel').onclick = function() { c.tryClose('cancel'); };
  c.box.querySelector('#team-go').onclick = function() { teamSend(c, st, 'remove', uid, '✓ ' + e.name + ' removed as ' + r.label + '.'); };
  try { c.box.querySelector('#team-cancel').focus(); } catch (x) {}
}

/* The client's Client ID under the name, and "Other cases of this client" (build step 5). No ID = neither shows.
   A Cancelled or Lead-only row is said so — never called an open case. A failed read says so — never "no other cases". */
function renderClientId(d) {
  var cl = (d && d.client) || {}, el = document.getElementById('c-cid');
  if (el) { el.textContent = cl.id ? 'Client ID ' + cl.id : ''; el.style.display = cl.id ? '' : 'none'; }
  var box = document.getElementById('oc-card');
  if (!box) return;
  var list = cl.otherCases || [], hidden = Number(cl.hiddenCases) || 0;
  if (!cl.id || (!cl.otherCasesUnavailable && !list.length && !hidden)) { box.style.display = 'none'; box.innerHTML = ''; return; }
  var rows = list.map(function(c) {
    var ref = c.caseRef ? '<a href="/admin/case/' + encodeURIComponent(c.caseRef) + '">' + escHtml(c.caseRef) + '</a>' : '<span class="muted">No case number yet</span>';
    return '<div class="oc-row">' + ref + (c.caseType ? ' · ' + escHtml(c.caseType) : '') +
      ' <span class="oc-st oc-' + escHtml(c.kind || 'open') + '">' + escHtml(c.standing || '') + '</span></div>';
  });
  box.innerHTML = '<div class="card-title">🗂 Other cases of this client <span class="cnt">' + ((list.length + hidden) ? (list.length + hidden) : '') + '</span></div>' +
    (cl.otherCasesUnavailable ? '<div class="muted">The other cases could not be read just now. Reload the page in a minute.</div>' : '<div class="oc-list">' + rows.join('') + '</div>') +
    (!cl.otherCasesUnavailable && hidden ? '<div class="muted" style="margin-top:6px">' + (list.length ? 'And ' : '') + hidden + ' ' + (hidden === 1 ? 'case' : 'cases') + ' you are not assigned to.</div>' : '') +
    (cl.more ? '<div class="muted" style="margin-top:6px">Only the first ' + list.length + ' are shown.</div>' : '');
  box.style.display = '';
}

function render(d) {
  document.getElementById('c-name').textContent = d.clientName || d.caseRef;
  renderClientId(d);
  document.getElementById('c-sub').textContent =
    d.caseRef + '  ·  ' + (d.caseType || '—') + (d.caseSubType ? ('  ·  ' + d.caseSubType) : '');

  // Action buttons
  var acts = '';
  if (d.portalLink) acts += '<a class="act-btn" href="' + escHtml(d.portalLink) + '" target="_blank" rel="noopener">🏠 Client portal</a>';
  if (d.folderLink) acts += '<a class="act-btn" href="' + escHtml(d.folderLink) + '" target="_blank" rel="noopener">📁 OneDrive</a>';
  // No folder linked on the row: offer the check-then-create action. Most older
  // cases HAVE a folder that is just not linked — the server checks first and
  // says so; it creates only when the case truly has none.
  else if (!d.cmUnavailable) acts += '<button type="button" class="act-btn" id="folder-btn" title="Checks OneDrive for this case’s folder; if it has none, creates it with the four working folders. Nothing is sent to the client.">📁 Case folder…</button>';
  if (d.clientEmail) acts += '<a class="act-btn" href="mailto:' + escHtml(d.clientEmail) + '">✉ Email client</a>';
  // New application for the SAME client — opens the direct-client modal
  // pre-filled from this case's profile (staff review + confirm everything).
  acts += '<a class="act-btn" href="/admin/retainers?newAppFrom=' + encodeURIComponent(CASE_REF) + '" title="Start a new application for this client — identity and family carried over for review; the current case stays untouched">➕ New application</a>';
  document.getElementById('c-actions').innerHTML = acts;
  var fbtn = document.getElementById('folder-btn');
  if (fbtn) fbtn.addEventListener('click', caseFolder);

  // Pills
  renderPills(d);
  // Team on this case (2026-11-24)
  renderTeam(d.team);

  // Readiness meters
  var q = d.qReadinessPct || 0, dd = d.docReadinessPct || 0;
  var qp = document.getElementById('q-pct'); qp.textContent = q + '%'; qp.style.color = pctColor(q);
  var dp = document.getElementById('d-pct'); dp.textContent = dd + '%'; dp.style.color = pctColor(dd);
  var qb = document.getElementById('q-bar'); qb.style.width = q + '%'; qb.style.background = pctColor(q);
  var db = document.getElementById('d-bar'); db.style.width = dd + '%'; db.style.background = pctColor(dd);
  document.getElementById('q-sub').textContent =
    (d.questionnaire.submitted || 0) + ' of ' + (d.questionnaire.total || 0) + ' member section(s) submitted';
  document.getElementById('d-sub').textContent = docSubtitle(d.documents.counts, d.docReviewedPct);
  // No checklist and no questionnaire in the app for this case type: say so, never a red 0 % (H & C, Faran 2026-12-24)
  if (d.docsOutsideApp) {
    qp.textContent = '—'; qp.style.color = '#94a3b8'; qb.style.width = '0%';
    dp.textContent = '—'; dp.style.color = '#94a3b8'; db.style.width = '0%';
    document.getElementById('q-sub').textContent = 'No questionnaire for this case type';
    document.getElementById('d-sub').textContent = 'Not tracked in the app (documents via OneDrive)';
  }

  // Family
  var fam = d.family || [];
  CASE_TYPE = d.caseType || ''; CASE_SUB_TYPE = d.caseSubType || '';
  document.getElementById('fam-cnt').textContent = fam.length + ' member' + (fam.length !== 1 ? 's' : '');
  var famHtml = fam.length ? fam.map(function(m) {
    var flags = (m.flags || []).map(function(f) { return '<span class="mflag">' + escHtml(f) + '</span>'; }).join(' ');
    return '<div class="mrow"><span class="mname">' + escHtml(m.name || roleName(m.role)) + '</span> ' +
      flags + '<span class="mtype">' + escHtml(roleName(m.role)) + '</span></div>';
  }).join('') : '<div class="muted">No family members recorded on the board.</div>';
  document.getElementById('fam-list').innerHTML = famHtml;
  // "Add family member" (2026-10-07): one click adds the board row, the
  // questionnaire section and the document rows. Types from the server.
  var fat = d.familyAddTypes || [];
  document.getElementById('fam-add').innerHTML = fat.length
    ? '<div class="sp-form" style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
      '<select id="fam-type" class="sbtn" style="cursor:pointer">' + fat.map(function(t) { return '<option value="' + escHtml(t) + '">' + escHtml(svRole(t) || t.split(' / ')[0]) + '</option>'; }).join('') + '</select>' +
      '<input id="fam-name" placeholder="Name (optional)" maxlength="80" style="flex:1;min-width:140px">' +
      '<button class="sbtn" id="fam-add-btn" title="Adds the Family Members row, the questionnaire section on the client portal link, and the document rows">➕ Add family member</button></div>'
    : '';
  var fab = document.getElementById('fam-add-btn');
  if (fab) fab.addEventListener('click', famAdd);
  if (fab && (FAM_JOB || FAM_PENDING)) fab.disabled = true;   // an add is on its way or running in the background

  // Questionnaire members
  var qm = d.questionnaire.members || [];
  document.getElementById('qm-cnt').textContent = qm.length + ' section' + (qm.length !== 1 ? 's' : '');
  document.getElementById('qm-list').innerHTML = qm.length ? qm.map(function(m) {
    return '<div class="mrow"><span class="mname">' + escHtml(m.label || m.key) + '</span>' +
      '<span class="mtype" style="margin-right:8px">' + escHtml(m.badge || m.type || '') + '</span>' + statusTag(m.status) + '</div>';
  }).join('') : '<div class="muted">Primary applicant only.</div>';

  // Documents
  var c = d.documents.counts;
  document.getElementById('doc-total').textContent = c.total + ' total' + (c.optionalOpen ? ' · ' + c.optionalOpen + ' optional not sent' : '');
  document.getElementById('doc-strip').innerHTML =
    [['Missing', c.missing - (c.optionalOpen || 0), 'var(--st-grey-solid)'], ['Received', c.received, 'var(--st-blue-solid)'], ['Reviewed', c.reviewed, 'var(--st-green-solid)'],
     ['Rework', c.rework, 'var(--st-red-solid)'], ['N/A', c.na || 0, 'var(--st-grey-solid)'], ['Total', c.total, 'var(--navy)']]
    .map(function(s) { return '<div class="doc-stat"><div class="n" style="color:' + s[2] + '">' + s[1] + '</div><div class="l">' + s[0] + '</div></div>'; }).join('');

  var cats = d.documents.byCategory || [];
  document.getElementById('doc-cats').innerHTML = cats.length ? cats.map(function(cat) {
    var lines = cat.items.map(function(it) {
      return '<div class="doc-line"><span class="dotc" style="background:' + (DOC_DOT[it.status] || 'var(--st-grey-solid)') + '"></span>' +
        '<span class="dn">' + escHtml(it.name) + '</span><span class="dt">' + escHtml(it.applicantLabel || it.applicantType) + ' · ' + escHtml(it.status) + '</span></div>';
    }).join('');
    return '<div class="cat-block"><div class="cat-head">' + escHtml(cat.category) + '</div>' + lines + '</div>';
  }).join('') : '<div class="muted" style="margin-top:10px">No checklist rows seeded yet.</div>';

  // Sponsor / inviter card (hidden when the case type has no sponsor role)
  renderSponsor(d.sponsor, d.cmUnavailable);
  // Document reminders card (block 2) — on the Overview and Documents tabs
  renderReminders(d.reminders);

  // Review-page link + the tab panels
  document.getElementById('doc-review-lnk').href = '/d/' + encodeURIComponent(CASE_REF) + '/review';
  LAST_D = d;
  renderDocsTab(d);
  renderQTab(d);
  renderPaymentsTab(d);
  renderMeetingsTab(d);
  renderTimelineTab(d);
}

var LAST_D = null;
function actMsg(id, cls, txt) { var el = document.getElementById(id); if (!el) return; el.className = 'act-msg ' + cls; el.textContent = txt; }

// ── Documents tab: full checklist with inline review actions ────────────────
// Grouped by family member (Principal Applicant first, then spouse/children) so a
// consultant sees each member's documents together. Single-applicant cases render
// flat (no member header). Inline review actions are preserved per row.
// "Not applicable" documents (2026-10-02) and optional documents not yet sent
// do not count: N of (total − N/A − optional open). Pure — tested on its own.
function docSubtitle(c, reviewedPct) {
  var na = c.na || 0, opt = c.optionalOpen || 0;
  return (c.received + c.reviewed) + ' of ' + (c.total - na - opt) + ' document(s) in' +
    (na ? ' · ' + na + ' not applicable' : '') +
    (opt ? ' · ' + opt + ' optional not sent' : '') +
    (c.reviewed ? ' · ' + c.reviewed + ' reviewed' : (reviewedPct ? ' · ' + reviewedPct + '% reviewed' : ''));
}

function renderDocRow(it) {
  var acts = '';
  // "Files" deep-links to this row on the review page, where the upload trail
  // (every copy the client sent, each with its own OneDrive link) is loaded —
  // no extra Monday read on the cockpit, which is already the heaviest page.
  if (it.id) acts += '<a class="sbtn" href="/d/' + encodeURIComponent(CASE_REF) + '/review#doc-' + encodeURIComponent(it.id) + '" target="_blank" rel="noopener" title="Every copy the client uploaded for this document, newest first, with a link to each file">📎 Files</a>';
  if (it.id && it.status === 'Received') acts += '<button class="sbtn" data-doc-act="reviewed" data-doc-id="' + escHtml(it.id) + '">✓ Mark reviewed</button>';
  if (it.id && (it.status === 'Received' || it.status === 'Reviewed')) acts += '<button class="sbtn danger" data-doc-act="rework" data-doc-id="' + escHtml(it.id) + '" data-doc-name="' + escHtml(it.name) + '">⟲ Request rework</button>';
  // "Doesn't apply" / "Applies again" (2026-10-02): staff only, reason required; behind the switch
  if (it.id && NA_ENABLED) {
    if (it.status === 'Not Applicable') acts += '<button class="sbtn" data-doc-act="applies_again" data-doc-id="' + escHtml(it.id) + '" title="Put this document back on the checklist (no email)">↩ Applies again</button>';
    else if (it.status === 'Missing' || it.status === 'Received') acts += '<button class="sbtn" data-doc-act="not_applicable" data-doc-id="' + escHtml(it.id) + '" data-doc-name="' + escHtml(it.name) + '" title="This document does not exist for this client — a reason is required">⊘ Does not apply</button>';
  }
  var note = (it.status === 'Rework Required' && it.reviewNotes) ? '<div class="dnote">Rework note: ' + escHtml(it.reviewNotes) + '</div>' : '';
  if (it.status === 'Not Applicable') note += '<div class="dnote">Not applicable: ' + escHtml(it.naReason || '(no reason recorded)') + (it.naBy ? ' <span class="muted">— ' + escHtml(it.naBy) + '</span>' : '') + '</div>';
  return '<div class="drow"><span class="dotc" style="background:' + (DOC_DOT[it.status] || 'var(--st-grey-solid)') + '"></span>' +
    '<span class="dn">' + escHtml(it.name) + (it.optional ? ' <span class="muted">(optional)</span>' : '') + '</span>' +
    '<span class="dmeta">' + escHtml(it.status) + (it.lastUpload ? (' · uploaded ' + escHtml(it.lastUpload)) : '') + '</span>' +
    '<span class="dacts">' + acts + '</span>' + note + '</div>';
}
function renderDocCat(cat) {
  return '<div class="cat-block"><div class="cat-head">' + escHtml(cat.category) + '</div>' + cat.items.map(renderDocRow).join('') + '</div>';
}
function famAdd() {
  var typeEl = document.getElementById('fam-type'), nameEl = document.getElementById('fam-name'), btn = document.getElementById('fam-add-btn');
  if (!typeEl || !btn) return;
  var memberType = typeEl.value, name = (nameEl && nameEl.value || '').trim();
  if (!window.confirm('Add ' + (name || svRole(memberType) || memberType.split(' / ')[0]) + ' to this case? This adds the Family Members row, the questionnaire section on the client portal link, and the document rows. No email is sent.')) return;
  btn.disabled = true;
  FAM_PENDING = true;   // re-renders keep the button off until the answer is in
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/family/add', { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify({ memberType: memberType, name: name, background: true }) })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    FAM_PENDING = false;
    // The add runs in the background (it takes about a minute): track it until it ends.
    if (res.status === 202 && res.j && res.j.jobId) return famTrack(res.j.jobId, 'Adding… this usually takes about a minute. You can stay on this page and keep working.', '');
    if (res.status === 409 && res.j && res.j.jobId) {
      // THIS tab's own add, still running (followed here already, or remembered after "lost contact")
      if (res.j.jobId === FAM_JOB) return;
      if (res.j.jobId === famRecalled()) return famTrack(res.j.jobId, 'Your earlier add on this case is still running — its result shows here when it ends.', '');
      // someone else's add: THIS add was not made — follow theirs only to say when to press again
      var asked = name || svRole(memberType) || memberType.split(' / ')[0];
      return famTrack(res.j.jobId, (res.j.error || 'Another add on this case is running.') + ' Your add of ' + asked + ' was NOT made — this says when the other add ends.', asked);
    }
    famFinish(res);
  })
  .catch(function(e) { FAM_PENDING = false; actMsg('fam-msg', 'err', 'Failed: ' + e.message + ' — reload the page and check the Family list before adding again.'); });
}

// The outcome of an add — the same messages the one-request add showed.
function famFinish(res) {
  var btn = document.getElementById('fam-add-btn');
  if (res.ok) {
    var rs = res.j.reseed || {};
    var docs = rs.error ? 'Checklist re-seed failed — set Re-seed Checklist to Run on the Client Master.'
      : rs.unknown ? 'The checklist state could not be read — set Re-seed Checklist to Run on the Client Master if its checklist exists.'
      : rs.manual === 'template' ? 'No document rows added: this checklist was built the old Template way — check that the documents of this member are on it and add any missing ones by hand.'
      : rs.manual === 'subtype' && rs.noSchema ? 'No document rows added: the Case Sub Type is blank or has no automatic checklist — set the correct Sub Type first, then set Re-seed Checklist to Run on the Client Master.'
      : rs.manual === 'subtype' ? 'No document rows added: the Sub Type changed after the checklist was built' + (rs.leftover ? ' and ' + rs.leftover + ' empty row(s) of the old Sub Type could not be moved over automatically' : '') + ' — set Re-seed Checklist to Run on the Client Master.'
      : rs.manual === 'casetype' ? 'No document rows added: the checklist was built for another Case Type — see the note on the case (do not add the member again).'
      : rs.manual === 'no-schema' ? 'No document rows added: this case type has no automatic checklist — add the documents of this member by hand.'
      : rs.deferred ? 'Document rows come with the checklist at Document Collection (the case is at "' + (res.j.stage || 'Not Started') + '").'
      : ((rs.created || 0) + ' document row(s) added.' + (rs.migrated ? ' ' + rs.migrated + ' row(s) moved over from the old Sub Type (uploads kept).' : '') + (rs.toCheck ? ' ' + rs.toCheck + ' document(s) of the old Sub Type need a check — see the Checklist moved note on the case.' : '') + (rs.failed ? ' ' + rs.failed + ' row(s) failed — set Re-seed Checklist to Run on the Client Master.' : ''));
    var cy = res.j.carry || null;
    var carried = cy && cy.written ? ' Copied ' + cy.copied + ' answer(s) the client had typed for this member in their own form into the new section.' : (cy && cy.unmatched) ? ' No answers copied: the child named did not match exactly one child in the client form (see the note).' : (cy && cy.skipped === 'has-answers') ? ' The new section already had answers, so nothing was copied over it.' : '';
    if (cy && cy.crossForm && cy.crossForm.copied) carried += ' Also pre-filled ' + cy.crossForm.copied + ' answer(s) into the application form section - the client must review them.';
    actMsg('fam-msg', 'ok', '✓ Added. ' + docs + (res.j.manifest === 'adopted' ? ' The section the client already had is now complete.' : ' Questionnaire section added.') + carried + (res.j.hint ? ' ' + res.j.hint : ''));
    loadCase();
  } else {
    if (btn) btn.disabled = false;
    actMsg('fam-msg', 'err', res.status === 403 ? 'You are not assigned to this case.' : res.status === 401 ? 'Please sign in again.' : ((res.j && res.j.error) || 'Could not add the member.'));
  }
}

// Background add tracking (2026-10-10). FAM_JOB keeps the Add button disabled
// across re-renders (loadCase rebuilds it); the job id survives a reload in
// sessionStorage. Never retried by itself: an add is not repeatable (a second
// child would be added) — when the outcome cannot be known, staff check first.
var FAM_JOB = '';
var FAM_FOREIGN = '';   // set while following SOMEONE ELSE's add: what this staffer asked for (not made)
var FAM_PENDING = false; // an add request is on its way
var FAM_POLL_MS = 3000, FAM_MAX_MS = 5 * 60 * 1000, FAM_MAX_FAILS = 10;
function famStoreKey() { return 'tdot_fam_job:' + CASE_REF; }
function famRemember(id) { try { if (id) sessionStorage.setItem(famStoreKey(), id); else sessionStorage.removeItem(famStoreKey()); } catch (e) {} }
function famRecalled() { try { return sessionStorage.getItem(famStoreKey()) || ''; } catch (e) { return ''; } }
function famTrack(jobId, msg, foreign) {
  FAM_JOB = jobId; FAM_FOREIGN = foreign || '';
  if (!FAM_FOREIGN) famRemember(jobId);
  var btn = document.getElementById('fam-add-btn'); if (btn) btn.disabled = true;
  actMsg('fam-msg', 'info', msg);
  var started = Date.now();   // the 5-minute limit counts from here, not from the first answer
  setTimeout(function() { famPoll(jobId, started, 0); }, FAM_POLL_MS);
}
// keep: the add may still be running ("lost contact", "still working") — a reload follows it again.
// Someone else's add is never remembered here, so ending it leaves this tab's own remembered add alone.
function famEnd(keep) { var foreign = FAM_FOREIGN; FAM_JOB = ''; FAM_FOREIGN = ''; if (!keep && !foreign) famRemember(''); }
function famPoll(jobId, startedAt, fails) {
  if (FAM_JOB !== jobId) return;
  var key = peekKey();
  var headers = {}; if (key) headers['X-Api-Key'] = key;
  var again = function(n) {
    if (Date.now() - startedAt > FAM_MAX_MS) {
      var asked = FAM_FOREIGN; famEnd(true);
      actMsg('fam-msg', 'err', asked ? 'The other add on this case is still running. Your add of ' + asked + ' was NOT made — reload later and press Add family member once the other add shows in the Family list.'
        : 'Still working after 5 minutes. Reload the page later — the note on the case says when it finished. Do not add the member again until the Family list shows them.');
      return;
    }
    setTimeout(function() { famPoll(jobId, startedAt, n); }, FAM_POLL_MS);
  };
  var lost = function(n) {
    if (n >= FAM_MAX_FAILS) {
      var asked = FAM_FOREIGN; famEnd(true);
      actMsg('fam-msg', 'err', asked ? 'Lost contact with the server. Your add of ' + asked + ' was NOT made — reload the page, check the Family list, then press Add family member if it is still needed.'
        : 'Lost contact with the server. Reload the page and check the Family list and the case notes before adding again.');
      return;
    }
    again(n);
  };
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/family/add/' + encodeURIComponent(jobId), { headers: headers, credentials: 'same-origin', cache: 'no-store' })
  .then(function(r) { return r.json().then(function(j) { return { status: r.status, j: j }; }, function() { return { status: r.status, j: null }; }); })
  .then(function(res) {
    if (FAM_JOB !== jobId) return;
    var j = res.j;
    if (res.status === 200 && j && j.state === 'running') return again(0);
    if (res.status === 200 && j && (j.state === 'done' || j.state === 'failed') && FAM_FOREIGN) {
      var asked = FAM_FOREIGN; famEnd();
      actMsg('fam-msg', 'info', 'The other add on this case (' + (svRole(j.memberType) || String(j.memberType || 'a family member').split(' / ')[0]) + (j.by ? ', started by ' + j.by : '') + ') has ' + (j.state === 'done' ? 'finished' : 'ended') + '. Your add of ' + asked + ' was NOT made — press Add family member again if it is still needed.');
      loadCase(); return;
    }
    if (res.status === 200 && j && j.state === 'done') { famEnd(); return famFinish({ ok: true, status: 200, j: j.result || {} }); }
    if (res.status === 200 && j && j.state === 'failed') { famEnd(); return famFinish({ ok: false, status: j.code, j: { error: j.error } }); }
    if (res.status === 404) { famEnd(); actMsg('fam-msg', 'err', (j && j.error) || 'The server no longer knows this add. Reload the page and check the Family list before adding again.'); loadCase(); return; }
    if (res.status === 401 || res.status === 403) {
      if (FAM_FOREIGN) { famEnd(); return famFinish({ ok: false, status: res.status, j: j || {} }); }
      // THIS tab's add keeps running on the server: keep it remembered and the button off — a reload after signing in shows its result
      famEnd(true);
      actMsg('fam-msg', 'err', res.status === 401 ? 'Please sign in again, then reload this page — the add keeps running and its result shows after the reload. Do not add the member again until the Family list shows them.'
        : 'This add can no longer be followed with your sign-in. Reload the page and check the Family list and the case notes before adding again.');
      return;
    }
    lost(fails + 1);   // a hiccup (a proxy page, a 5xx): keep asking a little longer
  })
  .catch(function() { if (FAM_JOB === jobId) lost(fails + 1); });
}
function famResume() {
  var id = famRecalled();
  if (id && !FAM_JOB) famTrack(id, 'Checking on the family member being added…', '');
}

// Create case folder (2026-10-10): check first (read-only), confirm, then create.
function folderErr(res) {
  return res.status === 403 ? 'You are not assigned to this case.' : res.status === 401 ? 'Please sign in again.' : ((res.j && (res.j.error || res.j.message)) || 'Could not create the folder.');
}
function caseFolder() {
  var btn = document.getElementById('folder-btn');
  if (btn) btn.disabled = true;
  var again = function() { var b = document.getElementById('folder-btn'); if (b) b.disabled = false; };
  actMsg('folder-msg', 'info', 'Checking OneDrive for this case’s folder…');
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  var url = '/admin/case-action/' + encodeURIComponent(CASE_REF) + '/folder';
  var asJson = function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); };
  fetch(url, { headers: headers, credentials: 'same-origin' })
  .then(asJson)
  .then(function(res) {
    if (!res.ok) { again(); actMsg('folder-msg', 'err', folderErr(res)); return null; }
    var j = res.j;
    if (!j.canCreate) { again(); actMsg('folder-msg', 'info', j.message); return null; }
    var q = j.mode === 'finish'
      ? 'Link the folder “Client Documents/' + j.name + '” to this case? It was made a moment ago and is not linked yet.'
      : j.mode === 'link'
      ? 'Add the staff link to this case’s folder “Client Documents/' + j.name + '”? It is recorded on the case but has no link yet.'
      : 'Create the OneDrive folder “Client Documents/' + j.name + '” with the four working folders (' + (j.workFolders || []).join(', ') + ')?';
    if (!window.confirm(q + ' Nothing is sent to the client; the checklist, stage and payment are not changed.')) { again(); actMsg('folder-msg', 'info', 'Nothing was changed.'); return null; }
    actMsg('folder-msg', 'info', j.mode === 'create' ? 'Creating the folder…' : 'Linking the folder…');
    return fetch(url, { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify({ expectName: j.name }) }).then(asJson);
  })
  .then(function(res) {
    if (!res) return;
    if (res.ok) { actMsg('folder-msg', 'ok', res.j.message); loadCase(); }
    else { again(); actMsg('folder-msg', 'err', folderErr(res)); }
  })
  .catch(function(e) { again(); actMsg('folder-msg', 'err', 'Failed: ' + e.message + ' — reload the page and press again; if the folder was made, that links it.'); });
}

function renderDocsTab(d) {
  NA_ENABLED = !!d.documents.notApplicableEnabled;
  var byMember = d.documents.byMember || [];
  var html;
  if (byMember.length <= 1) {
    // Single applicant (or no members) — flat category list, no member header.
    var cats = (byMember[0] && byMember[0].categories) || [];
    html = cats.map(renderDocCat).join('');
  } else {
    html = byMember.map(function(m) {
      var cnt = m.categories.reduce(function(a, c) { return a + c.items.length; }, 0);
      return '<div class="member-block"><div class="member-head">' + escHtml(m.member) +
        '<span class="member-cnt">' + cnt + ' doc' + (cnt === 1 ? '' : 's') + '</span></div>' +
        m.categories.map(renderDocCat).join('') + '</div>';
    }).join('');
  }
  document.getElementById('docs-actionable').innerHTML = html || '<div class="muted">No checklist rows seeded yet — they appear when Document Collection starts.</div>';
  Array.prototype.forEach.call(document.querySelectorAll('#docs-actionable [data-doc-act]'), function(btn) {
    btn.onclick = function() { docAction(btn); };
  });
}
function docAction(btn) {
  var act = btn.getAttribute('data-doc-act'), id = btn.getAttribute('data-doc-id');
  var notes = '', reason = '';
  if (act === 'rework') {
    notes = window.prompt('What needs fixing on "' + (btn.getAttribute('data-doc-name') || 'this document') + '"? The client sees this note.');
    if (notes == null) return;
    if (!notes.trim()) { actMsg('doc-act-msg', 'err', 'A note is required for rework.'); return; }
  } else if (act === 'not_applicable') {
    reason = window.prompt('Why does "' + (btn.getAttribute('data-doc-name') || 'this document') + '" not apply to this client? (e.g. "client is single"). Only for a document that does not exist for the client — a file received by email is uploaded instead.');
    if (reason == null) return;
    if (!reason.trim()) { actMsg('doc-act-msg', 'err', 'A reason is required.'); return; }
  } else if (act === 'applies_again') {
    if (!window.confirm('Put this document back on the checklist? The client will see it as needed again (no email is sent).')) return;
  } else if (!window.confirm('Mark this document as reviewed?')) { return; }
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  btn.disabled = true; actMsg('doc-act-msg', 'info', 'Working…');
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/document/' + encodeURIComponent(id) + '/status', {
    method: 'POST', headers: headers, credentials: 'same-origin',
    body: JSON.stringify({ action: act, notes: notes, reason: reason })
  })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (res.ok) { actMsg('doc-act-msg', 'ok', act === 'reviewed' ? '✓ Marked reviewed.' : act === 'not_applicable' ? '⊘ Marked not applicable.' : act === 'applies_again' ? '↩ Back on the checklist.' : '✓ Rework requested — the client will see your note.'); loadCase(); }
    else if (res.status === 401) {
      btn.disabled = false;
      var em = document.getElementById('doc-act-msg');
      var login = ((res.j && res.j.loginUrl) || '/q/auth/monday').split('?')[0] + '?returnTo=' + encodeURIComponent(location.pathname + location.search);   // come back to this case (the server's own returnTo points at the dashboard)
      if (em) { em.className = 'act-msg err'; em.innerHTML = escHtml((res.j && res.j.error) || 'Please sign in again.') + ' <a href="' + escHtml(login) + '">Sign in with Monday</a>'; }
    }
    else { btn.disabled = false; actMsg('doc-act-msg', 'err', res.status === 403 ? 'You are not assigned to this case.' : ((res.j && res.j.error) || 'Action failed.')); }
  })
  .catch(function(e) { btn.disabled = false; actMsg('doc-act-msg', 'err', 'Failed: ' + e.message); });
}

// ── Sponsor / inviter card: who the in-Canada partner is, whether the portal ──
// email reached them, and the one button that sends it. The server decides
// everything (who the sponsor is, the gates, the once-per-case marker); this
// only shows the state it reports and asks before sending.
var SP_LAST_SEND = 0;   // ms of the last successful send from this page — the button rests for 60 s
// "Emailed …" is printed by payWhen (PAYMENT_UI_JS, embedded above): office
// time (Toronto) with the zone shown, the same rule as the payment tooltips.
function renderSponsor(sp, cmUnavailable) {
  var card = document.getElementById('sp-card'), body = document.getElementById('sp-body');
  if (!sp || sp.available === false || sp.reason === 'not-applicable') { card.style.display = 'none'; return; }
  card.style.display = 'block';
  var resting = (Date.now() - SP_LAST_SEND) < 60000;
  var html = '';
  var hint = '<div class="sp-hint">The sponsor gets their own email: the same portal link as the client, their document list, and which part of the questionnaire is theirs.</div>';

  if (cmUnavailable) {
    html = '<div class="muted">Case data is temporarily unavailable — reload in a moment.</div>';
  } else if (sp.status === 'ok') {
    html += '<div class="sp-line sp-name">' + escHtml(sp.name) + ' <span class="sp-dim">· ' + escHtml(sp.emailMasked) + '</span></div>';
    var place = sp.sectionMode === 'section' ? 'own questionnaire section ("' + escHtml(sp.sectionLabel) + '")'
      : sp.sectionMode === 'shared-form' ? 'shares the questionnaire form with the client'
      : 'documents only (no questionnaire section)';
    html += '<div class="sp-line">' + escHtml(sp.roleLabel) + ' · ' + sp.docCount + ' document' + (sp.docCount === 1 ? '' : 's') + ' · ' + place + '</div>';
    // The same address as the client is a fact about the sponsor, not a state:
    // it is shown under whichever state the case is in.
    var sameLine = sp.reason === 'same-as-client' ? '<div class="sp-line sp-dim">Same email address as the client — the client’s portal email already reached this inbox.</div>' : '';
    // The sponsor was replaced (retainer panel) after a send: the marker’s
    // history is the earlier person’s, and this one has not been emailed.
    var replacedLine = (sp.replacedFrom && !sp.emailedAt) ? '<div class="sp-line sp-dim">The earlier sponsor email went to ' + escHtml(sp.replacedFrom) + ' — ' + escHtml(sp.name) + ' has not been emailed.</div>' : '';
    var pill, btnLabel = '', btnMode = 'send', btnOff = resting;
    if (sp.markerUnavailable) {
      // No marker could be read, so nothing says an email went out: never "Resend" here.
      pill = '<span class="pill amber">Can’t check whether the sponsor was emailed (OneDrive unavailable) — try again in a few minutes</span>';
      btnLabel = 'Send sponsor link'; btnOff = true;
    } else if (sp.lastError) {
      pill = '<span class="pill red">Last attempt failed — ' + escHtml(String(sp.lastError).slice(0, 80)) + '</span>';
      btnLabel = sp.emailedAt ? 'Resend sponsor link' : 'Send sponsor link';
    } else if (sp.emailedAt) {
      pill = '<span class="pill green">Emailed ' + escHtml(payWhen(sp.emailedAt)) + (sp.sentCount > 1 ? ' · sent ' + sp.sentCount + '×' : '') + '</span>';
      btnLabel = 'Resend sponsor link';
    } else if (sp.sendBlockedReason === 'in-progress') {
      pill = '<span class="pill blue">Being sent right now — reload in a moment</span>'; btnOff = true;
      btnLabel = 'Send sponsor link';
    } else if (sp.sendBlockedReason === 'not-started') {
      // Before payment / Document Collection nothing can be emailed from here
      // (a same-address sponsor included — the automatic path never emails
      // that address, so the pill must not promise it). The only thing to do
      // is create the sponsor’s questionnaire section, where the form has one.
      pill = spAutoEmails(sp)
        ? '<span class="pill grey">Emails automatically when Document Collection starts (after payment)</span>'
        : '<span class="pill grey">Not emailed yet — send it from this page once the case is paid and at Document Collection</span>';
      if (sp.sectionMode === 'section' && !(sp.sectionExists && sp.rowExists)) { btnLabel = 'Add sponsor now'; btnMode = 'add'; }
    } else if (sp.reason === 'same-as-client') {
      pill = '<span class="pill amber">Same email address as the client — the client’s portal email already reached this inbox.</span>';
      btnLabel = 'Send sponsor link anyway'; sameLine = '';
    } else {
      pill = '<span class="pill grey">Not emailed yet</span>';
      btnLabel = 'Send sponsor link';
    }
    if (sp.sectionMode === 'section') {
      html += '<div class="sp-line"><span class="sp-dim">Questionnaire section:</span> ' + (sp.sectionExists ? 'created'
        : btnMode === 'add' ? 'not created yet — Add sponsor now creates it (it is also created with the first send)'
        : 'not created yet — it is created with the first send') + '</div>';
    }
    html += sameLine + replacedLine;
    html += '<div class="sp-pill">' + pill + '</div>';
    if (btnLabel) {
      html += '<div class="tab-actions"><button class="sbtn primary" id="sp-btn" data-sp-mode="' + btnMode + '"' + (btnOff ? ' disabled' : '') +
        (resting && !sp.markerUnavailable ? ' title="Sent less than a minute ago"' : '') + '>' + btnLabel + '</button></div>';
      if (btnMode === 'add') html += '<div class="sp-hint">Not yet paid / not at Document Collection: this creates the questionnaire section only. ' + spNextStep(sp, true) + '</div>';
      else html += hint;
    }
  } else if (sp.reason === 'no-inviter') {
    // Before payment / Document Collection a typed sponsor is saved, not
    // emailed — the button and the dialog say so.
    var saveOnly = sp.sendBlockedReason === 'not-started';
    html += '<div class="sp-line">No sponsor on file for this case.</div>';
    html += '<div class="sp-form"><input type="text" id="sp-name" maxlength="80" placeholder="Sponsor / inviter name" autocomplete="off">' +
      '<input type="email" id="sp-email" placeholder="Sponsor / inviter email" autocomplete="off"></div>';
    html += '<div class="tab-actions"><button class="sbtn primary" id="sp-btn" data-sp-mode="save"' + (resting ? ' disabled title="Sent less than a minute ago"' : '') + '>' +
      (saveOnly ? 'Save sponsor' : 'Save sponsor &amp; send link') + '</button></div>';
    html += '<div class="sp-hint">Saved to the client record (the Inviter / Sponsor block in the retainer panel), so both pages show the same person.' +
      (saveOnly ? ' The portal link is sent later, once the case is paid and at Document Collection — ' + spNextStep(sp, false) : '') + '</div>';
  } else if (sp.reason === 'shared-case') {
    html = '<div class="muted">This case is linked to ' + (sp.claimantCount || 2) + ' client records, so the sponsor can’t be identified safely. Fix the duplicate on the Consultations page first.</div>';
  } else if (sp.reason === 'no-lead') {
    html = '<div class="muted">This case has no client record (it was created directly in Monday), so there is nowhere to store a sponsor.</div>';
  } else if (sp.reason === 'sub-type-missing') {
    html = '<div class="muted">Set the Case Sub Type first — which documents the sponsor must provide depends on it.</div>';
  } else if (sp.reason === 'no-schema') {
    html = '<div class="muted">This case type/sub type has no document checklist schema, so the sponsor’s document list can’t be built.</div>';
  } else {
    html = '<div class="muted">The sponsor could not be described for this case — reload in a moment.</div>';
  }
  body.innerHTML = html;
  var btn = document.getElementById('sp-btn');
  if (btn) btn.onclick = function() { spAction(btn, sp); };
}
// Whether the automatic senders would email THIS sponsor: the switch must be
// on, and the address must not be the client’s own (the automatic path skips
// that address — the client’s portal email already reached it).
function spAutoEmails(sp) {
  return !!(sp && sp.autoEnabled && sp.reason !== 'same-as-client');
}
// What happens to the portal email after a save / add before Document
// Collection. The automatic senders ship behind a switch: while it is off (or
// the address is the client’s) the card must not promise an email nobody
// sends — staff press the button instead.
function spNextStep(sp, sentence) {
  if (spAutoEmails(sp)) return sentence ? 'The portal email goes out automatically when Document Collection starts.' : 'the email goes out automatically when Document Collection starts.';
  return sentence ? 'Come back and press Send sponsor link once Document Collection starts.' : 'press Send sponsor link once the case is paid and at Document Collection.';
}
function spAction(btn, sp) {
  var mode = btn.getAttribute('data-sp-mode');
  var payload = {};
  var question;
  if (mode === 'save') {
    var nameEl = document.getElementById('sp-name'), emailEl = document.getElementById('sp-email');
    var name = (nameEl && nameEl.value || '').trim(), email = (emailEl && emailEl.value || '').trim();
    if (!name || !email) { actMsg('sp-msg', 'err', 'Enter both the sponsor’s name and email address.'); return; }
    if (email.indexOf('@') < 1 || email.indexOf('.', email.indexOf('@')) < 0 || email.indexOf(' ') >= 0) { actMsg('sp-msg', 'err', 'That email address doesn’t look right.'); return; }
    payload = { name: name, email: email };
    // A dialog that says "sent later" is kept by the server whatever the case
    // reads by the time staff confirm (createOnly): a colleague may have
    // marked the case Paid since this page loaded.
    if (sp.sendBlockedReason === 'not-started') payload.createOnly = true;
    question = sp.sendBlockedReason === 'not-started'
      ? 'Save ' + name + ' (' + email + ') as the sponsor on the client record for ' + CASE_REF + '? The portal link is sent later, once the case is paid and at Document Collection — ' + spNextStep(sp, false)
      : 'Save ' + name + ' (' + email + ') as the sponsor on the client record and email them the portal link for ' + CASE_REF + '?';
  } else if (mode === 'add') {
    payload = { createOnly: true };
    question = 'Add ' + sp.name + ' to ' + CASE_REF + ' now? ' + spNextStep(sp, true);
  } else {
    question = 'Email ' + sp.name + ' (' + sp.emailMasked + ') the portal link and document list for ' + CASE_REF + '?';
  }
  if (!window.confirm(question)) return;
  spSend(btn, payload, sp);
}
function spSend(btn, payload, sp) {
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  btn.disabled = true; actMsg('sp-msg', 'info', 'Working…');
  // The sponsor is derived server-side from the case’s single client record — no leadId is sent.
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/sponsor', {
    method: 'POST', headers: headers, credentials: 'same-origin',
    body: JSON.stringify(payload)
  })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (res.ok) {
      var j = res.j, made = j.created || {};
      // A 200 without a send says what DID happen — the server refuses the
      // rest (nothing sent, saved or created) with its own sentence.
      if (j.sent) { SP_LAST_SEND = Date.now(); actMsg('sp-msg', 'ok', 'Sent to ' + (j.to || 'the sponsor') + ' — noted on the case.'); }
      else if (made.row || made.member) actMsg('sp-msg', 'ok', 'Sponsor added — ' + spNextStep(sp, false));
      else if (j.inviterSaved) actMsg('sp-msg', 'ok', 'Sponsor saved to the client record — ' + spNextStep(sp, false));
      else actMsg('sp-msg', 'info', 'Nothing to send yet — ' + spNextStep(sp, false));
      loadCase();
    } else {
      btn.disabled = false;
      actMsg('sp-msg', 'err', res.status === 403 ? 'You are not assigned to this case.' : res.status === 401 ? 'Please sign in again.' : ((res.j && res.j.error) || 'Action failed.'));
      // A failure AFTER the sponsor was saved or the section created: the
      // server says so, and the card must show what now exists.
      var partial = (res.j && res.j.created) || {};
      if (partial.row || partial.member || (res.j && res.j.inviterSaved)) loadCase();
    }
  })
  .catch(function(e) { btn.disabled = false; actMsg('sp-msg', 'err', 'Failed: ' + e.message); });
}

// ── Questionnaire tab: member sections + review / export / client link ──────
function renderQTab(d) {
  var qm = d.questionnaire.members || [];
  document.getElementById('qt-cnt').textContent = (d.questionnaire.submitted || 0) + ' of ' + (d.questionnaire.total || 0) + ' submitted';
  var t = encodeURIComponent(CASE_REF);
  // Carry the admin key on the staff review/PDF links so they work in a new tab
  // (that tab's sessionStorage is empty; the review route accepts ?key=).
  var kq = (peekKey() ? ('?key=' + encodeURIComponent(peekKey())) : '');
  var acts = '<button class="sbtn primary" id="q-show-embed">Show questionnaire ▾</button>' +
    '<a class="sbtn" href="/q/' + t + '/review' + kq + '" target="_blank" rel="noopener">Open full page →</a>' +
    '<a class="sbtn" href="/q/' + t + '/export-pdf' + kq + '" target="_blank" rel="noopener">Export PDF</a>';
  if (d.accessToken) acts += '<button class="sbtn" id="q-copy-lnk">Copy client link</button>';
  document.getElementById('q-actions').innerHTML = acts;
  // Inline embed: load the generated questionnaire (sections + answers) right
  // in the cockpit, so staff see it next to the document checklist.
  var embed = document.getElementById('qt-embed');
  var shown = false;
  var showBtn = document.getElementById('q-show-embed');
  if (showBtn) showBtn.onclick = function() {
    shown = !shown;
    showBtn.textContent = shown ? 'Hide questionnaire ▴' : 'Show questionnaire ▾';
    if (shown && !embed.querySelector('iframe')) {
      var src = '/q/' + t + '/review?embed=1' + (peekKey() ? ('&key=' + encodeURIComponent(peekKey())) : '');
      embed.innerHTML = '<iframe title="Questionnaire review" src="' + src + '" ' +
        'style="width:100%;height:70vh;border:1px solid #E2E5EA;border-radius:12px;background:#fff"></iframe>';
    }
    embed.style.display = shown ? 'block' : 'none';
  };
  var copyBtn = document.getElementById('q-copy-lnk');
  if (copyBtn) copyBtn.onclick = function() {
    var url = window.location.origin + '/q/' + t + '?t=' + encodeURIComponent(d.accessToken);
    navigator.clipboard.writeText(url).then(function() {
      copyBtn.textContent = '✓ Copied';
      setTimeout(function() { copyBtn.textContent = 'Copy client link'; }, 2000);
    });
  };
  document.getElementById('qt-list').innerHTML = qm.length ? qm.map(function(m) {
    var sub = m.submittedAt ? ('<span class="dmeta" style="margin-right:8px">submitted ' + escHtml(String(m.submittedAt).slice(0, 10)) + '</span>') : '';
    return '<div class="mrow"><span class="mname">' + escHtml(m.label || m.key) + '</span>' +
      '<span class="mtype" style="margin-right:8px">' + escHtml(m.badge || m.type || '') + '</span>' + sub + statusTag(m.status) + '</div>';
  }).join('') : '<div class="muted">No questionnaire members yet — they appear once the case checklist is provisioned.</div>';
}

// ── Payments tab: retainer state + milestone e-Transfers with actions ───────
function renderPaymentsTab(d) {
  var body = document.getElementById('pay-body');
  var p = d.payments, L = d.lead;
  document.getElementById('pay-cnt').textContent = '';
  if (!L) { body.innerHTML = '<div class="muted">No linked lead record — this case predates the lead pipeline, so payment history lives on the boards.</div>'; return; }
  if (!p) { body.innerHTML = '<div class="muted">Payment details unavailable right now — reload to retry.</div>'; return; }

  var strip = '<span class="pill ' + (L.retainerSigned ? 'green' : 'grey') + '"><span class="pk">Retainer</span> ' + (p.retainerFee ? ('$' + escHtml(p.retainerFee)) : 'fee not set') + '</span>';
  if (L.retainerSent)   strip += '<span class="pill blue"><span class="pk">Sent</span> ' + escHtml(L.retainerSent) + '</span>';
  if (L.retainerSigned) strip += '<span class="pill green"><span class="pk">Signed</span> ' + escHtml(L.retainerSigned) + '</span>';
  if (L.consultPaid)    strip += '<span class="pill green"><span class="pk">Consult fee</span> paid · Square</span>';
  var html = '<div class="pay-strip">' + strip + '</div>';

  var ms = p.milestones || [];
  // Corrections (Undo… / Flag as wrong) depend on who is looking — load that
  // once, then render. The server enforces every rule; this only decides what to offer.
  if (!TDOT_PAY.viewer) { tdotPayViewer(function() { renderPaymentsTab(LAST_D || d); }); }
  var recv = ms.reduce(function(s, m) { return s + payPaidCents(m); }, 0), sched = ms.reduce(function(s, m) { return s + Number(m.totalCents || 0); }, 0);
  document.getElementById('pay-cnt').textContent = ms.length ? (ms.filter(function(m) { return m.status === 'paid'; }).length + ' of ' + ms.length + ' paid' + (recv > 0 && recv < sched ? ' · ' + payDollars(recv) + ' of ' + payDollars(sched) + ' received' : '')) : '';
  if (!ms.length) {
    html += '<div class="muted">No milestone schedule yet — build the retainer plan on the consultation page first.</div>';
  } else {
    html += '<div class="muted" style="margin-bottom:4px">Clients pay by Interac e-Transfer to <b>' + escHtml(p.etransferEmail || '') + '</b> — the reference code ties each transfer to its milestone.</div>';
    html += ms.map(function(m) {
      var amt = '$' + ((m.totalCents || 0) / 100).toFixed(2);
      var st;
      if (m.status === 'paid') st = '<span class="pill green">PAID</span><span class="ms-meta">' + escHtml(m.paidAt || '') + (m.reference ? (' · ref ' + escHtml(m.reference)) : '') + '</span>' + tdotPayAuditHtml(m);
      else if (m.status === 'partial') st = '<span class="pill amber">PART-PAID</span><span class="ms-meta">paid ' + payDollars(m.paidCents) + ' of ' + amt + ' · <b>balance ' + payDollars(m.balanceCents) + '</b>' + (m.reference ? (' · ref ' + escHtml(m.reference)) : '') + '</span>';
      else if (m.status === 'requested') st = '<span class="pill blue">REQUESTED</span><span class="ms-meta">' + (m.reference ? ('ref ' + escHtml(m.reference)) : '') + '</span>';
      else st = '<span class="pill grey">PENDING</span>';
      if (m.status !== 'paid') st += tdotPayAuditHtml(m);   // shows who removed an earlier record, if anyone did
      if (m.due && m.status !== 'paid') st += '<span class="pill amber">DUE</span>';
      var acts = '';
      if (m.status !== 'paid') {
        // Request only when it can actually succeed AND is due (parity with the
        // consultation page): pending+due, or a legacy Square-era row that never
        // got proper e-Transfer details (server allows a deliberate re-issue).
        // Milestone 1 is due at signing even while the case is still Pre-Onboarding
        // (signing sends its request automatically; this is the manual path).
        // Never for a retainer already recorded as paid (the server refuses it too).
        if (((m.status === 'pending' && (m.due || (m.index === 0 && L.retainerSigned))) || m.legacySent${pasOn ? ' || m.sendDetails' : ''}) && !(m.index === 0 && L.retainerPaid)) {
          acts += '<button class="sbtn" data-ms-act="request" data-ms-i="' + m.index + '">' +
                  (m.legacySent ? 'Send e-Transfer details' : ${pasOn ? `m.sendDetails ? escHtml(${JSON.stringify(require('../services/payAtSendTexts').BUTTON_SEND_DETAILS).replace(/</g, '\\u003c')}) : ` : ''}'Send e-Transfer request') + '</button>';
        }
        acts += '<button class="sbtn primary" data-ms-act="paid" data-ms-i="' + m.index + '">' + (m.status === 'partial' ? 'Record balance / part-payment' : 'Record payment') + '</button>';
      }
      if (TDOT_PAY.viewer) acts += tdotPayRowActions(m, { retainerPaid: L.retainerPaid, casePaid: d.paymentStatus === 'Paid' }, 'sbtn');
      return '<div class="ms-row"><span class="ms-label">' + escHtml(m.label || ('Milestone ' + (m.index + 1))) + '</span>' +
        '<span class="ms-amt">' + amt + '</span>' + st +
        (m.trigger ? '<span class="ms-meta">trigger: ' + escHtml(m.trigger) + '</span>' : '') +
        '<span class="ms-acts">' + acts + '</span></div>';
    }).join('');
  }
  body.innerHTML = html;
  Array.prototype.forEach.call(document.querySelectorAll('#pay-body [data-ms-act]'), function(btn) {
    btn.onclick = function() { msAction(btn); };
  });
  tdotPayBind(body, { leadId: L.leadId, clientName: d.clientName || '', rows: ms, reload: loadCase });
}
function msAction(btn) {
  var L = LAST_D && LAST_D.lead; if (!L) return;
  var act = btn.getAttribute('data-ms-act'), i = parseInt(btn.getAttribute('data-ms-i'), 10);
  if (act === 'request') {
    if (!window.confirm('Email the client an e-Transfer request for this milestone?')) return;
    return msSend(btn, { action: 'sendMilestoneEtransferRequest', value: i });
  }
  // Mark paid: a dialog showing WHICH client, the amount, the reference they were
  // asked to use, and a warning when no request was ever sent (2026-09-22).
  var row = ((LAST_D && LAST_D.payments && LAST_D.payments.milestones) || []).filter(function(r) { return r.index === i; })[0] || { index: i };
  tdotOpenMarkPaidModal({ clientName: (LAST_D && LAST_D.clientName) || '', caseRef: CASE_REF, m: row, started: !!(L.retainerPaid && String(L.retainerPaid).trim()), onConfirm: function(ref, by, amountCents, settle) {
    msSend(btn, { action: 'markMilestonePaid', value: JSON.stringify({ index: i, reference: ref, amountCents: amountCents, settle: settle === true }), staffName: by });
  } });
}
function msSend(btn, payload) {
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  btn.disabled = true; actMsg('pay-act-msg', 'info', 'Working…');
  // leadId is derived server-side from the assigned case — don't send it.
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/milestone', {
    method: 'POST', headers: headers, credentials: 'same-origin',
    body: JSON.stringify(payload)
  })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (res.ok) { actMsg('pay-act-msg', 'ok', (res.j && res.j.message) || 'Done.'); loadCase(); }
    else { btn.disabled = false; actMsg('pay-act-msg', 'err', res.status === 403 ? 'You are not assigned to this case.' : res.status === 401 ? 'Please sign in again.' : ((res.j && res.j.error) || 'Action failed.')); }
  })
  .catch(function(e) { btn.disabled = false; actMsg('pay-act-msg', 'err', 'Failed: ' + e.message); });
}

// ── Meetings tab: consultation artifacts from the linked lead ───────────────
function renderMeetingsTab(d) {
  var body = document.getElementById('meet-body'), L = d.lead;
  if (!L) { body.innerHTML = '<div class="muted">No linked lead record — meeting artifacts live on the lead, which this case predates.</div>'; return; }
  var rows = '';
  rows += '<div class="kvline"><span class="k">Consultation slot</span><span class="v">' + escHtml(L.bookedSlot || '—') + (L.meetingType ? (' · ' + escHtml(L.meetingType)) : '') + '</span></div>';
  rows += '<div class="kvline"><span class="k">Consultation held</span><span class="v">' + escHtml(L.consultationHeld || 'Not yet') + '</span></div>';
  if (L.assignedConsultant) rows += '<div class="kvline"><span class="k">Consultant</span><span class="v">' + escHtml(L.assignedConsultant) + '</span></div>';
  var links = '';
  if (L.meetingLink)    links += '<a class="sbtn primary" href="' + escHtml(L.meetingLink) + '" target="_blank" rel="noopener">🎥 Join meeting</a>';
  if (L.preConsultPdf)  links += '<a class="sbtn" href="' + escHtml(L.preConsultPdf) + '" target="_blank" rel="noopener">📄 Pre-consult dossier</a>';
  if (L.recordingLink)  links += '<a class="sbtn" href="' + escHtml(L.recordingLink) + '" target="_blank" rel="noopener">📼 Recording</a>';
  if (L.transcriptLink) links += '<a class="sbtn" href="' + escHtml(L.transcriptLink) + '" target="_blank" rel="noopener">📝 Transcript</a>';
  rows += '<div class="kvline"><span class="k">Artifacts</span><span class="tab-actions">' + (links || '<span class="muted">None captured yet — the recording and transcript appear after the meeting.</span>') + '</span></div>';
  rows += '<div class="kvline"><span class="k">Consultation record</span><span class="v"><a class="sbtn" href="/admin/consultation/' + encodeURIComponent(L.leadId) + '">Open consultation view →</a></span></div>';
  body.innerHTML = rows;
}

// ── Timeline tab: chronological events derived from recorded dates ──────────
var TL_DOT = { lead: 'var(--st-blue-solid)', meeting: 'var(--st-purple-solid)', doc: 'var(--st-grey-solid)', retainer: 'var(--navy)', payment: 'var(--st-green-solid)', questionnaire: 'var(--st-amber-solid)' };
function renderTimelineTab(d) {
  var ev = d.timeline || [];
  document.getElementById('tl-cnt').textContent = ev.length + ' event' + (ev.length !== 1 ? 's' : '');
  document.getElementById('tl-list').innerHTML = ev.length ? ('<div class="tl">' + ev.map(function(e) {
    var dt = String(e.date || '').replace('T', ' ').slice(0, 16);
    return '<div class="tl-ev"><span class="tl-dot" style="background:' + (TL_DOT[e.kind] || 'var(--st-grey-solid)') + '"></span>' +
      '<div class="tl-date">' + escHtml(dt) + '</div>' +
      '<div class="tl-title">' + escHtml(e.title) + '</div>' +
      (e.detail ? '<div class="tl-detail">' + escHtml(e.detail) + '</div>' : '') + '</div>';
  }).join('') + '</div>') : '<div class="muted">No recorded events yet.</div>';
}

// ── Document reminders (block 2, 2026-11-06): three buttons + the "Sent:" line ──
// The record is the case's notes (the server reads them with the case). This
// only shows what the server reports, previews before every send (editable
// subject / text, an optional line, the final's last day) and never redraws
// the card while the dialog is open. Inline-JS rules: single quotes and
// concatenation — no backtick, no dollar-brace, no backslash.
var REM_OPEN = false;      // the dialog is open: a reload must not redraw the card under it
var REM_LAST = null;       // the last facts shown (redrawn when the dialog closes)
var REM_STALE = false;     // the server noted a failed attempt while the dialog was open: closing it reads the case again
function remMsg(cls, txt) {
  Array.prototype.forEach.call(document.querySelectorAll('.rem-msg'), function(el) { el.className = 'act-msg rem-msg ' + cls; el.textContent = txt; });
}
function remSentLine(rm) {
  var parts = [];
  [1, 2, 3].forEach(function(n) {
    var x = rm.sent && rm.sent[n];
    var label = n === 3 ? 'Final' : (n === 1 ? '1st' : '2nd');
    parts.push(label + ' ' + (x ? escHtml(x.label) + (x.by ? ' (' + escHtml(x.by) + ')' : '') + (n === 3 && x.lastDay ? ', last day ' + escHtml(x.lastDay) : '') : '—'));
  });
  // the automatic email goes once a day: the newest day + the count, never every date
  var al = rm.autoLast || (rm.auto && rm.auto[0]) || null;
  var n = Number(rm.autoCount || (rm.auto ? rm.auto.length : 0)) || 1;
  parts.push('Auto: ' + (al ? 'last ' + escHtml(al.label) + ' (' + n + ' so far)' : '—'));
  return parts.join(' · ');
}
function renderReminders(rm) {
  REM_LAST = rm || null;
  if (REM_OPEN) return;
  var cards = document.querySelectorAll('.rem-card');
  if (!rm) { Array.prototype.forEach.call(cards, function(c) { c.style.display = 'none'; }); return; }
  var html = '<div class="card-title">📨 Document reminders</div>';
  if (!rm.available) {
    html += '<div class="muted">' + escHtml(rm.message || 'Reminders are not available for this case.') + '</div>';
  } else {
    var off = rm.canSend ? '' : ' disabled';
    html += '<div class="rem-btns">' +
      '<button type="button" class="sbtn" data-rem-level="1"' + off + '>Send reminder 1 · friendly</button>' +
      '<button type="button" class="sbtn" data-rem-level="2"' + off + '>Send reminder 2 · firm</button>' +
      '<button type="button" class="sbtn danger" data-rem-level="3"' + off + '>Send final reminder</button></div>';
    if (rm.blocked) html += '<div class="rem-blocked">' + escHtml(rm.blocked) + '</div>';
    html += '<div class="rem-sent">' + (rm.recentNotes ? 'Sent (recent notes): ' : 'Sent: ') + remSentLine(rm) + '</div>';
    if (rm.lastFailed && rm.failures && rm.failures[0]) html += '<div class="rem-fail">Last attempt did not go out (' + escHtml(rm.failures[0].label) + ') — the note on the case says when.</div>';
    html += '<div class="rem-hint">Each click opens a preview you can edit before it goes. The app lists the missing documents and, separately, who has not finished the questionnaire; a note on the case is the record' + (rm.recentNotes ? ' — the Sent line reads the newest ' + Number(rm.recentNotes) + ' notes, so an older send may be further down the notes' : '') + '.</div>';
  }
  // the message slot (.rem-msg) sits beside each card, not inside it: the reload after a send redraws the card and must not wipe "Sent to …" or the lost-race line
  Array.prototype.forEach.call(cards, function(c) {
    c.style.display = 'block'; c.innerHTML = html;
    Array.prototype.forEach.call(c.querySelectorAll('[data-rem-level]'), function(b) { b.onclick = function() { remOpen(Number(b.getAttribute('data-rem-level'))); }; });
  });
}
// a 401: sign in again and come back to this case (the server's own returnTo points at the dashboard)
function remSignInHtml(res) {
  var login = ((res.j && res.j.loginUrl) || '/q/auth/monday').split('?')[0] + '?returnTo=' + encodeURIComponent(location.pathname + location.search);
  return escHtml((res.j && res.j.error) || 'Please sign in again.') + ' <a href="' + escHtml(login) + '">Sign in with Monday</a>';
}
function remFail(res, fallback) {
  if (res.status === 401) {
    Array.prototype.forEach.call(document.querySelectorAll('.rem-msg'), function(el) { el.className = 'act-msg rem-msg err'; el.innerHTML = remSignInHtml(res); });
    return;
  }
  remMsg('err', res.status === 403 ? 'You are not assigned to this case.' : ((res.j && res.j.error) || fallback));
}
function remTitle(level) { return level === 3 ? 'Send the final reminder' : 'Send reminder ' + level + (level === 1 ? ' · friendly' : ' · firm'); }
// the three buttons on both cards: off while a pop-up is loading or open (no second one), back on when it closes
function remButtons(off) {
  Array.prototype.forEach.call(document.querySelectorAll('[data-rem-level]'), function(b) { b.disabled = !!off; });
}
// the pop-up before the email is ready: the title, the To line, and what is happening (a spinner + words, or the reason it failed)
function remShell(c, level, to, inner) {
  c.box.innerHTML = '<h3>' + escHtml(remTitle(level)) + '</h3>' +
    '<div class="rem-to"><span class="k">To</span>' + escHtml(to) + '</div>' + inner +
    '<div class="tdlg-actions"><button type="button" class="sbtn" data-x="1" id="rem-cancel">Close</button></div>';
  c.box.querySelector('#rem-cancel').onclick = function() { c.tryClose('cancel'); };
}
// the preview could not be prepared: the reason inside the pop-up (never a silent nothing), with Close
function remDialogFail(c, level, res, fallback) {
  var msg = res.status === 401 ? remSignInHtml(res) : escHtml(res.status === 403 ? 'You are not assigned to this case.' : ((res.j && res.j.error) || fallback));
  remShell(c, level, '…', '<div class="rem-load-err" role="alert">' + msg + '</div>');
}
// a click opens the pop-up AT ONCE with a spinner (reading the case takes a few seconds); the email replaces it when the preview answers
function remOpen(level) {
  if (REM_OPEN) return;   // a pop-up is already loading or open: no second one
  REM_OPEN = true;        // and a reload in the meantime does not redraw the card under it
  remButtons(true);
  remMsg('', '');
  var c = tdotDialogNew({ cls: 'rem-dlg', ovClass: 'rem-ov', group: 'rem', onClosed: function() {
    REM_OPEN = false;
    remButtons(false);   // the buttons work again (a redraw below sets them from the facts)
    if (c && c.remTimer) { clearTimeout(c.remTimer); c.remTimer = null; }   // no email view is asked for after the close
    // a failed attempt was noted on the case while the dialog was open: read the case again so the card shows it (never the facts from before the send)
    if (REM_STALE) { REM_STALE = false; loadCase(); return; }
    if (REM_LAST) renderReminders(REM_LAST);
  } });
  remShell(c, level, '…', '<div class="rem-loading" id="rem-loading" role="status" aria-live="polite"><span class="rem-spin" aria-hidden="true"></span>Preparing the email…</div>');
  var id = c.openId;
  var key = peekKey();
  var headers = key ? { 'X-Api-Key': key } : {};
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/reminder/preview?level=' + encodeURIComponent(level), { headers: headers, credentials: 'same-origin' })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (!c.still(id)) return;   // closed while it loaded: nothing to fill
    if (!res.ok) { remDialogFail(c, level, res, 'The preview could not be prepared.'); return; }
    remDialog(c, level, res.j);
  })
  .catch(function(e) { if (!c.still(id)) return; remDialogFail(c, level, { status: 0, j: { error: 'Failed: ' + e.message } }, ''); });
}
function remMissingHtml(missing) {
  var groups = (missing && missing.groups) || [], list = '';
  groups.forEach(function(g) {
    // the same rule as the email: the member heading when there is more than one member, or the one member is not the principal applicant (a spouse-only list must say whose passport is missing)
    if (groups.length > 1 || (g.type || 'Principal Applicant') !== 'Principal Applicant') list += '<div class="rem-member">' + escHtml(g.member) + '</div>';
    (g.categories || []).forEach(function(cat) {
      list += '<div class="rem-cat">' + escHtml(cat.category) + '</div><ul class="rem-list">' +
        (cat.items || []).map(function(it) { return '<li>' + escHtml(it.name) + (it.instruction ? ' <span class="muted">— ' + escHtml(it.instruction) + '</span>' : '') + '</li>'; }).join('') + '</ul>';
    });
  });
  // a row waiting for a new copy (Rework Required) is said, as the email says it (review round 2 of Gauri's texts [2])
  var rw = Number(missing && missing.rework) || 0;
  if (rw > 0) list += '<div class="muted">' + (list ? '…and ' : 'Documents to upload again: ') + escHtml(String(rw)) + ' document' + (rw === 1 ? ' is' : 's are') + ' waiting for a new copy.</div>';
  return list || '<div class="muted">All documents are in.</div>';
}
// the questionnaire lines the email prints (one per family member who has not submitted) — read-only, escaped
function remQuestionnaireHtml(q) {
  if (!q || q.unavailable) return '';
  if (q.notApplicable) return '<div class="muted">This case type has no questionnaire.</div>';
  if (q.done || !(q.pending && q.pending.length)) return '<div class="muted">The questionnaire is complete.</div>';
  return '<ul class="rem-list">' + q.pending.map(function(m) { return '<li>' + escHtml(m.line || m.label || '') + '</li>'; }).join('') + '</ul>';
}
// the preview's answer fills the pop-up that is already open (remOpen)
function remDialog(c, level, p) {
  var title = remTitle(level);
  c.remHandle = p.prepHandle || '';   // the email view's asks carry it: the server reuses what this preview read (never the send)
  var warn = (p.warnings || []).map(function(w) { return '<div class="rem-warn">⚠ ' + escHtml(w) + '</div>'; }).join('');
  var html = '<h3>' + escHtml(title) + '</h3>' +
    '<div class="rem-to"><span class="k">To</span>' + escHtml(p.to || '') + ' <span class="muted">· ' + escHtml(p.deadlineLine || '') + '</span></div>' +
    warn +
    '<div class="rem-tabs"><button type="button" class="sbtn rem-tab on" id="rem-tab-edit" aria-pressed="true">Edit</button><button type="button" class="sbtn rem-tab" id="rem-tab-mail" aria-pressed="false">See email</button></div>' +
    '<div class="rem-split" id="rem-split"><div class="rem-edit">' +
    '<label class="rem-lbl" for="rem-subject">Subject</label><input class="rem-in" id="rem-subject" maxlength="200">' +
    '<label class="rem-lbl" for="rem-body">Text <span class="muted">— the missing documents go where {MissingList} is, the unfinished questionnaire where {QuestionnaireList} is, the portal link where {PortalLink} is' + (level === 3 ? ', the date below where {LastDay} is' : '') + '</span></label>' +
    '<textarea class="rem-in" id="rem-body" rows="8" maxlength="6000"></textarea>' +
    '<label class="rem-lbl" for="rem-extra">Add a line for the client <span class="muted">(optional — shown right under the lists)</span></label><input class="rem-in" id="rem-extra" maxlength="1000" placeholder="e.g. We are still waiting for the lease agreement.">' +
    (level === 3 ? '<label class="rem-lbl" for="rem-lastday">Last day we will wait</label><input class="rem-in" type="date" id="rem-lastday">' : '') +
    '<div class="rem-lbl">Missing documents <span class="muted">(' + escHtml(String(p.missingCount || 0)) + ' — inserted by the app, read-only)</span></div><div class="rem-missing">' + remMissingHtml(p.missing) + '</div>' +
    (p.questionnaire && !p.questionnaire.unavailable ? '<div class="rem-lbl">Questionnaire still to finish <span class="muted">(inserted by the app, read-only)</span></div><div class="rem-q">' + remQuestionnaireHtml(p.questionnaire) + '</div>' : '') +
    '</div><div class="rem-mail">' +
    '<div class="rem-lbl">The email as the client will see it <span class="rem-spin rem-mail-spin" id="rem-mail-spin" aria-hidden="true"></span><span class="rem-mail-state muted" id="rem-mail-state">Updating…</span></div>' +
    '<div id="rem-mail-prob"></div>' +
    '<div class="rem-mail-subj" id="rem-mail-subj"><span class="k">Subject</span><span id="rem-mail-subj-text"></span></div>' +
    '<iframe class="rem-frame" id="rem-frame" sandbox="" tabindex="-1" title="The email as the client will see it"></iframe>' +
    '<div class="rem-mail-note">Links in this preview are switched off. The client’s email has their working portal and upload links.</div>' +
    '</div></div>' +
    '<div class="tdlg-err" id="rem-err"></div>' +
    '<div class="tdlg-actions"><button type="button" class="sbtn" data-x="1" id="rem-cancel">Cancel</button><button type="button" class="sbtn primary" data-x="1" id="rem-send">Send</button></div>';
  c.box.innerHTML = html;
  var subj = c.box.querySelector('#rem-subject'), body = c.box.querySelector('#rem-body'), extra = c.box.querySelector('#rem-extra'), last = c.box.querySelector('#rem-lastday');
  subj.value = p.subject || ''; body.value = p.body || '';
  if (last) { last.value = p.lastDay || ''; if (p.minLastDay) last.min = p.minLastDay; }
  var read = function() { return { subject: subj.value, body: body.value, extra: extra.value, lastDay: last ? last.value : '' }; };
  c.remRead = read;   // the one quiet retry after a too-often answer asks with the boxes as they are then
  // a click inside the email moves the keyboard into the sandboxed frame, where the pop-up cannot
  // hear Escape or Tab: hand it straight back (scrolling the email still works; copying a line
  // from the email with the keyboard does not — the boxes on the left hold the same text)
  var rf = c.box.querySelector('#rem-frame'), rfId = c.openId;
  rf.addEventListener('focus', function() { setTimeout(function() { if (c.still(rfId)) { try { c.frame.focus(); } catch (e) {} } }, 0); });
  // every edit brings the email view up to date after a short pause in typing
  [subj, body, extra, last].forEach(function(el) { if (el) el.oninput = function() { remRenderSoon(c, level, read); }; });
  if (last) last.onchange = last.oninput;
  c.box.querySelector('#rem-tab-edit').onclick = function() { remPane(c, false); };
  c.box.querySelector('#rem-tab-mail').onclick = function() { remPane(c, true); };
  c.box.querySelector('#rem-cancel').onclick = function() { c.tryClose('cancel'); };
  c.box.querySelector('#rem-send').onclick = function() { remSend(c, level, read()); };
  // the first email view came with the preview (one round trip); an older server without it: ask for it
  if (p.email) remShowMail(c, p.email); else remRenderNow(c, level, read());
  try { subj.focus(); } catch (e) {}
}
// narrow screens: "Edit" or "See email" (wide screens show both side by side — the CSS ignores the switch there)
function remPane(c, mail) {
  c.box.querySelector('#rem-split').className = 'rem-split' + (mail ? ' rem-show-mail' : '');
  var te = c.box.querySelector('#rem-tab-edit'), tm = c.box.querySelector('#rem-tab-mail');
  te.className = 'sbtn rem-tab' + (mail ? '' : ' on'); te.setAttribute('aria-pressed', mail ? 'false' : 'true');
  tm.className = 'sbtn rem-tab' + (mail ? ' on' : ''); tm.setAttribute('aria-pressed', mail ? 'true' : 'false');
}
var REM_RENDER_WAIT = 600;   // ms of no typing before the email view is asked for again
function remMailState(c, cls, txt) {
  var el = c.box.querySelector('#rem-mail-state');
  el.className = 'rem-mail-state ' + cls; el.textContent = txt;
  var spin = c.box.querySelector('#rem-mail-spin');
  if (spin) spin.hidden = txt !== 'Updating…';   // the small spinner only while an update is on its way
}
function remRenderSoon(c, level, read) {
  if (c.remTimer) clearTimeout(c.remTimer);
  c.remSeq = (c.remSeq || 0) + 1;   // an answer still on its way is out of date from the first new key press
  remMailState(c, 'muted', 'Updating…');
  var id = c.openId;
  c.remTimer = setTimeout(function() { c.remTimer = null; if (c.still(id)) remRenderNow(c, level, read()); }, REM_RENDER_WAIT);
}
// the email the send would make from the same boxes, built by the server (links switched off); only the newest ask counts
function remRenderNow(c, level, v) {
  var seq = (c.remSeq || 0) + 1; c.remSeq = seq;
  var id = c.openId;
  remMailState(c, 'muted', 'Updating…');
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  var ask = { level: level, subject: v.subject, body: v.body, extra: v.extra, lastDay: v.lastDay };
  if (c.remHandle) ask.handle = c.remHandle;   // the preview's kept facts: the server builds the email without reading the case again
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/reminder/render', { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify(ask) })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (!c.still(id)) return;   // closed
    // a renewed handle is kept even from an out-of-date answer: it is still good for this same person, case and level, and dropping it
    // would make every next edit (sent with the old, dead one) do the full slow read again
    if (res.ok && res.j && res.j.prepHandle) c.remHandle = res.j.prepHandle;
    if (seq !== c.remSeq) return;   // a newer edit has been asked for since: this email is out of date
    if (!res.ok) {
      remMailState(c, 'rem-mail-fail', 'The preview could not be updated — the text you typed is kept.' + (res.j && res.j.error ? ' ' + res.j.error : ''));
      // too often: ask once more by itself after the wait the server gave (a new key press replaces this, a close drops it)
      var after = res.status === 429 && res.j ? Math.min(Number(res.j.retryAfter) || 0, 60) : 0;
      if (after > 0 && c.remRead) {
        if (c.remTimer) clearTimeout(c.remTimer);
        c.remTimer = setTimeout(function() { c.remTimer = null; if (c.still(id) && seq === c.remSeq) remRenderNow(c, level, c.remRead()); }, after * 1000 + 250);
      }
      return;
    }
    remShowMail(c, res.j);
  })
  .catch(function() { if (!c.still(id) || seq !== c.remSeq) return; remMailState(c, 'rem-mail-fail', 'The preview could not be updated — the text you typed is kept.'); });
}
function remShowMail(c, j) {
  var probs = j.problems || [], warns = j.warnings || [];
  remMailState(c, 'muted', '');
  c.box.querySelector('#rem-mail-prob').innerHTML = probs.map(function(x) { return '<div class="rem-prob">' + escHtml(x) + '</div>'; }).join('') +
    warns.map(function(w) { return '<div class="rem-warn">⚠ ' + escHtml(w) + '</div>'; }).join('');
  var frame = c.box.querySelector('#rem-frame'), subjRow = c.box.querySelector('#rem-mail-subj');
  // the subject as the client gets it ({LastDay} and the other tokens filled in) — as text, never as markup
  c.box.querySelector('#rem-mail-subj-text').textContent = probs.length ? '' : String(j.subject || '');
  // a text that cannot go yet shows its reason, not an email it cannot send
  if (probs.length) { frame.style.display = 'none'; subjRow.style.display = 'none'; return; }
  frame.style.display = ''; subjRow.style.display = '';
  frame.srcdoc = String(j.html || '');   // the DOM property: the email is never pasted into this page's own markup
}
function remSend(c, level, v) {
  var err = c.box.querySelector('#rem-err');
  if (!(v.subject || '').trim()) { err.textContent = 'The subject is empty.'; return; }
  if (!(v.body || '').trim()) { err.textContent = 'The text is empty.'; return; }
  if (level === 3 && !v.lastDay) { err.textContent = 'Enter the last day you will wait for the documents.'; return; }
  err.textContent = ''; c.setBusy(true);
  var id = c.openId;
  var key = peekKey();
  var headers = { 'Content-Type': 'application/json' }; if (key) headers['X-Api-Key'] = key;
  fetch('/admin/case-action/' + encodeURIComponent(CASE_REF) + '/reminder', { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify({ level: level, subject: v.subject, body: v.body, extra: v.extra, lastDay: v.lastDay }) })
  .then(function(r) { return r.json().then(function(j) { return { ok: r.ok && j.ok, status: r.status, j: j }; }); })
  .then(function(res) {
    if (!c.still(id)) { loadCase(); return; }   // closed meanwhile (after the long wait): the answer is on the case — read it again so the card shows it, not the facts from before the send
    c.setBusy(false);
    if (res.ok) { REM_STALE = false; c.close(true, 'sent'); remMsg('ok', 'Sent to ' + (res.j.to || 'the client') + ' — noted on the case.'); loadCase(); return; }
    if (res.status === 401) { c.close(true, 'auth'); remFail(res, ''); return; }
    err.textContent = res.status === 403 ? 'You are not assigned to this case.' : ((res.j && res.j.error) || 'The reminder could not be sent.');
    // the email did not go out (502) or the day's tries are used up (409 max-tries): the server noted it on the case —
    // the dialog stays open with the text, and closing it reads the case again so the card shows the failure line
    if (res.status === 502 || (res.status === 409 && res.j && res.j.reason === 'max-tries')) REM_STALE = true;
    // another send got there first, or the list changed under the dialog: the case reloads
    if (res.status === 409 && res.j && (res.j.reason === 'lost-race' || res.j.reason === 'no-rows')) { REM_STALE = false; c.close(true, 'refused'); remMsg('err', err.textContent); loadCase(); }
  })
  .catch(function(e) { if (!c.still(id)) { loadCase(); return; } c.setBusy(false); err.textContent = 'Failed: ' + e.message; });
}

function loadCase() {
  // Identity-aware: admin key → any case; Monday staff cookie → only if assigned.
  // peekKey (not getKey) so a cookie-only staffer isn't redirected to /admin
  // before the cookie-authenticated fetch below can run.
  var key = peekKey();
  var headers = key ? { 'X-Api-Key': key } : {};
  fetch('/admin/case-data/' + encodeURIComponent(CASE_REF), { headers: headers, credentials: 'same-origin' })
    .then(function(r) {
      if (r.status === 401) {
        return r.json().then(function(j) {
          document.getElementById('loading').style.display = 'none';
          var el = document.getElementById('error-msg');
          el.innerHTML = 'Please sign in. <a href="' + (j.loginUrl || '/q/auth/monday') + '">Sign in with Monday</a> or enter the admin key on the <a href="/admin">sign-in page</a>.';
          el.style.display = 'block';
          throw new Error('Unauthorized');
        });
      }
      if (r.status === 403) {
        document.getElementById('loading').style.display = 'none';
        var el2 = document.getElementById('error-msg');
        el2.textContent = 'You are not assigned to this case, so you cannot view it. Ask an owner or the assigned case manager for access.';
        el2.style.display = 'block';
        throw new Error('Forbidden');
      }
      if (r.status === 404) throw new Error('Case not found: ' + CASE_REF);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function(d) {
      render(d);
      document.getElementById('loading').style.display = 'none';
      document.getElementById('content').style.display = 'block';
    })
    .catch(function(e) {
      if (e.message === 'Unauthorized' || e.message === 'Forbidden') return;
      document.getElementById('loading').style.display = 'none';
      var el = document.getElementById('error-msg');
      el.textContent = 'Failed to load case: ' + e.message;
      el.style.display = 'block';
    });
}

// Team on this case: one handler for the box's buttons
document.getElementById('team-card').addEventListener('click', teamClick);
document.getElementById('team-msg').addEventListener('click', teamUndoClick);   // the Undo after a one-tap add

// Tab switching
document.getElementById('tabbar').addEventListener('click', function(e) {
  var btn = e.target.closest('.tab');
  if (!btn) return;
  var tab = btn.getAttribute('data-tab');
  document.querySelectorAll('.tab').forEach(function(t) { t.classList.toggle('active', t === btn); });
  document.querySelectorAll('.tab-panel').forEach(function(p) { p.classList.toggle('active', p.id === 'panel-' + tab); });
});

startClock();
if (peekKey()) checkApiStatus();  // status pill uses the admin key; skip for cookie-only staff
loadCase();
famResume();   // an add started before a reload is still followed
</script>
${DEADLINE_CHANGE_HTML}
</body>
</html>`;
}

router.get('/:caseRef', (req, res) => {
  const caseRef = (req.params.caseRef || '').trim();
  // Defense in depth: real refs are e.g. "2026-VV-006" — anything outside this
  // charset can only be a probe, so reject before it reaches the HTML.
  if (!/^[A-Za-z0-9\- ]{1,100}$/.test(caseRef)) {
    return res.status(404).type('html').send('Case not found.');
  }
  res.type('html').send(buildCockpitHTML(caseRef));
});

module.exports = router;
module.exports.buildCockpitHTML = buildCockpitHTML; // exported for the render harness / script validation
