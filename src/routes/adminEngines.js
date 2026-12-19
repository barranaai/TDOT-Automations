/**
 * Admin — Engine Controls
 * Served at GET /admin/engines
 * Requires authentication (redirects to /admin if no key in sessionStorage).
 */

const express = require('express');
const router  = express.Router();
const { SHARED_CSS_VARS, NAV_CSS, buildNavHeader, SHARED_AUTH_JS } = require('./adminShared');

// ── The lead history recorder's status line (Round 3 step 3, 2026-12-05) ──
// Three pieces, put into the page ONLY while LEAD_HISTORY=record (read when the page is built). With the switch
// off none of them is sent and the page is byte for byte what it was. The line itself stays hidden until the
// sign-in is a named admin's (guardNamedAdmin); the server refuses everyone else whatever the page does.
// These sit inside the page's template literal: plain quotes only — no backticks, no backslashes.
const LH_MARKUP = `

  <!-- Lead history recorder: one status line, named admins only (filled by loadLeadHistoryLine) -->
  <div id="lead-history-line" role="status" style="display:none;margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)"></div>`;
const LH_CALL = `
        if (v && v.canUndo) loadLeadHistoryLine();   // the lead history status line: named admins only`;
const LH_SCRIPT = `

  /* ── Lead history recorder: the one status line (named admins; read-only) ── */
  function loadLeadHistoryLine() {
    var key = getKey(); if (!key) return;
    fetch('/admin/lead-history/status', { headers: { 'X-Api-Key': key }, credentials: 'same-origin' })
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(d) {
        var el = document.getElementById('lead-history-line');
        if (!el || !d || !d.line) return;
        el.textContent = d.line;
        el.style.display = '';
      })
      .catch(function() {});
  }`;

// ── The weekly report email's status line and its three controls (Round 3 step 8, 2026-12-07) ──
// Three pieces, put into the page ONLY while REPORT_EMAIL is preview or on (read when the page is built). With
// the switch off none of them is sent and the page is byte for byte what it was (the on-screen preview then has
// its own address, /admin/report-email/preview, which only a named admin can open). The box stays hidden until
// the sign-in is a named admin's (guardNamedAdmin); the server refuses everyone else whatever the page does.
// These sit inside the page's template literal: plain quotes only — no backticks, no backslashes.
const RE_MARKUP = `

  <!-- Weekly report email: status line + controls, named admins only (filled by loadReportEmailLine) -->
  <div id="report-email-box" style="display:none;margin:18px 0 28px;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">
    <div id="report-email-line" role="status"></div>
    <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
      <a href="/admin/report-email/preview" target="_blank" rel="noopener" style="padding:6px 11px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;color:#1e3a5f;font-size:12.5px;font-weight:600;text-decoration:none">See the email on screen (sends nothing)</a>
      <button type="button" id="btn-report-email-test" onclick="reportEmailTest()" style="padding:6px 11px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;color:#1e3a5f;font-size:12.5px;font-weight:600;cursor:pointer">Send test to me</button>
      <button type="button" id="btn-report-email-now" onclick="reportEmailSendNow(false)" style="padding:6px 11px;border:1px solid #fdba74;border-radius:8px;background:#fff7ed;color:#7c2d12;font-size:12.5px;font-weight:600;cursor:pointer">Send now</button>
      <span id="report-email-result" role="status"></span>
    </div>
  </div>`;
const RE_CALL = `
        if (v && v.canUndo) loadReportEmailLine();   // the weekly report email line and controls: named admins only`;
const RE_SCRIPT = `

  /* ── Weekly report email: the status line, "Send test to me" and "Send now" (named admins) ── */
  var reportEmailWeek = '';   /* the dates of the week "Send now" would send, from the status answer */
  var reportEmailList = '';   /* who "Send now" would send to — the count and the list of the mode, from the status answer */
  /* The colour of the box, from what the status answer already says (no new field): red = stopped, nobody on the
     list, not sent, or nobody knows; green = sent; amber = not sent yet. An answer with no mode = no colour.
     The colour is a 4px strip inside the left edge (an inset shadow): the box keeps its own thin edge on all four
     sides whatever is set or taken off here, and its words stay in line with the box above. */
  function reportEmailTone(d) {
    if (d.mode !== 'preview' && d.mode !== 'on') return '';
    if (d.stopReason || !d.to || d.state === 'refused' || d.state === 'unknown' || d.state === 'bad') return 'red';
    if (d.state === 'sent') return 'green';
    if (d.state === 'none' && !d.unread && d.window === 'after') return 'red';
    return 'amber';
  }
  function loadReportEmailLine() {
    var key = getKey(); if (!key) return;
    fetch('/admin/report-email/status', { headers: { 'X-Api-Key': key }, credentials: 'same-origin' })
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(d) {
        var box = document.getElementById('report-email-box'), el = document.getElementById('report-email-line');
        if (!box || !el || !d || !d.line) return;
        el.textContent = d.line;
        reportEmailWeek = d.weekLabel || '';
        var list = d.mode === 'preview' ? 'preview list' : d.mode === 'on' ? 'send list' : '';
        reportEmailList = !list ? '' : d.to === 1 ? 'the 1 address on the ' + list : d.to > 1 ? 'the ' + d.to + ' addresses on the ' + list : 'the ' + list;
        var tone = reportEmailTone(d);
        box.style.boxShadow = tone ? 'inset 4px 0 0 var(--st-' + tone + '-solid)' : '';
        el.style.color = tone === 'red' ? 'var(--st-red-fg)' : '';
        box.style.display = '';
      })
      .catch(function() {});
  }
  function reportEmailPost(ep, body, btn, done) {
    var key = getKey(); if (!key) return;
    var out = document.getElementById('report-email-result');
    if (btn) btn.disabled = true;
    if (out) out.textContent = 'Working…';
    fetch(ep, { method: 'POST', headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body || {}) })
      .then(function(r) { return r.json().catch(function() { return {}; }); })
      .then(function(d) {
        if (btn) btn.disabled = false;
        if (out) out.textContent = (d && (d.message || d.error)) || 'No answer.';
        if (done) done(d || {});
        loadReportEmailLine();
      })
      .catch(function() { if (btn) btn.disabled = false; if (out) out.textContent = 'The request did not get through.'; });
  }
  function reportEmailTest() {
    if (!confirm('Send a test copy of the weekly report to your own sign-in address? Nobody else gets it.')) return;
    reportEmailPost('/admin/report-email/send-test', {}, document.getElementById('btn-report-email-test'));
  }
  function reportEmailSendNow(again) {
    if (!again && !confirm('Send the weekly report' + (reportEmailWeek ? ' for ' + reportEmailWeek : '') + ' now to ' + (reportEmailList || 'everyone on the list') + '? It can be sent only once for each week.')) return;
    reportEmailPost('/admin/report-email/send-now', { again: !!again }, document.getElementById('btn-report-email-now'), function(d) {
      if (d.needsConfirm && confirm(d.message)) reportEmailSendNow(true);
    });
  }`;

// ── Leads "at a glance" (2026-12-08): one fixed line, put into the page ONLY while LEADS_GLANCE is on (read when the
// page is built). Off: not a byte of it is sent and the page is byte for byte what it was. It reads nothing and says
// nothing about any lead — so it needs no sign-in check of its own. Inside the page's template literal: plain quotes
// only — no backticks, no backslashes.
const LG_MARKUP = `

  <!-- Leads at a glance: the switch is on (fixed words, nothing read) -->
  <div id="leads-glance-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">Leads at a glance: switched on (LEADS_GLANCE). The Leads page shows the numbers at the top for the whole office, and a lead is urgent only for a removal order, a CBSA or IRCC letter, or a deadline from 14 days ago to 30 days ahead.</div>`;

// ── The Lead plan (Round 2, 2026-12-08): one fixed line, put into the page ONLY while LEAD_QUALIFY is not off (read
// when the page is built). Off: not a byte of it is sent. Fixed words, chosen from the switches and whether the Lead
// plan column is made yet — nothing about any lead is read. Plain quotes only — no backticks, no backslashes.
const LQ_LINE_START = `

  <!-- Lead plan: the switch is on (fixed words, nothing read) -->
  <div id="lead-plan-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">`;
const LQ_LINE_END = '</div>';
const LQ_WORDS = {
  panel: 'Lead plan: switched on (LEAD_QUALIFY=panel). Each open lead page shows the Lead plan box; a lead that has moved on shows it only if a plan was saved before. The Leads list is not changed.',
  on: 'Lead plan: switched on (LEAD_QUALIFY=on). Each open lead page shows the Lead plan box; a lead that has moved on shows it only if a plan was saved before.',
  // only with LEAD_QUALIFY=on (Round 2 Part B, 2026-12-09; the Leads list by category 2026-12-10): what the Leads list
  // shows, then the category owners. Words approved by Faran 2026-12-10.
  onList: ' The Leads list shows the leads by category in cards at the top (with Not classified yet, Getting information and All beside them), the booking stages as groups that open and close, the Lead plan column, and a slimmer table with an All columns button.',
  ownersNone: ' No category owners are set (LEAD_SHEET_OWNERS).',
  ownersStart: ' Category owners (LEAD_SHEET_OWNERS): ',
  closeOn: ' Closing leads is on (LEAD_CLOSE).',
  closeOff: ' Closing leads is off (LEAD_CLOSE).',
  // the column not made yet: ONE line instead of the words above, so it never says the box shows and does not show
  noColumn: {
    panel: 'Lead plan: switched on (LEAD_QUALIFY=panel), but the Lead plan column is not made on the Lead Board yet, so no lead page shows it.',
    on: 'Lead plan: switched on (LEAD_QUALIFY=on), but the Lead plan column is not made on the Lead Board yet, so no lead page shows it.',
  },
};
/** The category owners sentence (LEAD_SHEET_OWNERS, display only — PB4-Q4 = A): who looks after each category, by the
    name on its card (leadPlanRules.HOME_WORDS), and any key not understood. Names and keys are escaped (they are cleaned
    already: letters, spaces, . ' - only). Only ever shown with LEAD_QUALIFY=on. */
function sheetOwnersSentence() {
  const { owners, ignored } = require('../services/leadSheetOwners').fromEnv();
  const words = require('../services/leadPlanRules').HOME_WORDS;
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const keys = Object.keys(owners);
  let t = keys.length ? LQ_WORDS.ownersStart + keys.map((k) => esc(words[k]) + ': ' + owners[k].map(esc).join(', ')).join(' · ') + '.' : LQ_WORDS.ownersNone;
  if (ignored.length) t += ' Not understood: ' + ignored.map(esc).join(', ') + '.';
  return t;
}

// ── The 3rd booking reminder (PB4-Q7 = B, 2026-12-09): one fixed line, put into the page ONLY while BOOKING_REMINDER_3
// is on (read when the page is built). Off: not a byte of it is sent. Fixed words chosen from the switches, the start
// day and whether the reminder's text is approved in this version (it is, since 2026-12-16; the "not approved" words
// stay for a version where it is not) — nothing about any lead is read. Plain quotes only.
const R3_LINE_START = `

  <!-- The 3rd booking reminder: the switch is on (fixed words, nothing read) -->
  <div id="booking-reminder-3-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">`;
const R3_WORDS = {
  noDay: 'Booking reminders: BOOKING_REMINDER_3 is on, but BOOKING_REMINDER_3_FROM is not a day (YYYY-MM-DD), so nothing changes: every invite keeps 2 reminders.',
  notApproved: "Booking reminders: BOOKING_REMINDER_3 is on, but the 3rd reminder's text is not approved in this version yet, so nothing changes: every invite keeps 2 reminders.",
  on: (day) => 'Booking reminders: a 3rd reminder is switched on (BOOKING_REMINDER_3) for invites first sent on or after ' + day + ' (BOOKING_REMINDER_3_FROM): reminders 48 hours, 5 days and 7 days after the first invite, and Expired after 9 days. Older invites keep 2 reminders and Expired after 7 days.',
  early: (day) => ' <span style="color:#b91c1c;font-weight:600">The start day is today or earlier: invites already sent since ' + day + ' get a 3rd reminder and may leave the Expired tab. Set a later day.</span>',
  remindersOff: ' Booking reminders are switched off (BOOKING_REMINDERS), so no reminder email goes out.',
};
/** The 3rd reminder's line for the switches now; '' while BOOKING_REMINDER_3 is not on. Checked in this order: no / a bad
    start day, then the text not approved, then the "on" line (with the early-day warning and the reminders-off words). */
function r3Line(now = Date.now()) {
  const features = require('../../config/features');
  if (features.bookingReminder3Mode() !== 'on') return '';
  const from = features.bookingReminder3From();
  const BR = require('../services/bookingRemindersService');
  let words;
  if (!from) words = R3_WORDS.noDay;
  else if (BR.io.r3TextApproved() !== true) words = R3_WORDS.notApproved;
  else {
    const day = require('../utils/torontoTime').dayWords(from, true);
    words = R3_WORDS.on(day)
      + (from <= require('../utils/torontoTime').torontoDay(new Date(now).toISOString()) ? R3_WORDS.early(day) : '')
      + (BR.enabled() ? '' : R3_WORDS.remindersOff);
  }
  return R3_LINE_START + words + LQ_LINE_END;
}

// ── Automatic cancel of consultations that are not ready (CONSULT_AUTO_CANCEL, 2026-12-14): one fixed line, put into
// the page ONLY while the switch is report or on (read when the page is built). Off: not a byte of it is sent, and the
// sweep's file is not loaded. Fixed words chosen from the switch and what is still missing before "on" may act —
// nothing about any lead is read. Plain quotes only — no backticks, no backslashes.
const CC_LINE_START = `

  <!-- Automatic cancel of consultations that are not ready: the switch is report or on (fixed words, nothing read) -->
  <div id="consult-auto-cancel-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">`;
const CC_WORDS = {
  report: 'Automatic cancel of consultations that are not ready: test run (CONSULT_AUTO_CANCEL=report). Nothing is emailed, cancelled or changed. The list of who would be warned or cancelled is in Needs attention (admins) and at /admin/consult-auto-cancel/preview.',
  texts: 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but the warning and cancel emails are not approved in this version yet, so it only lists what it would do. Nothing is emailed, cancelled or changed.',
  column: 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but the "Cancel reason" column is not made on the Lead Board yet, so it only lists what it would do.',
  rebook: 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but staff cannot book a cancelled client again in the app while Direct consultation is switched off, so it only lists what it would do.',
  on: 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on). A client who has not filled in the form or signed the agreement gets one warning email about 48 hours before, and the consultation is cancelled 24 hours before if it is still not done. A client who booked later than 30 hours before is not warned and not cancelled. No refund is made by the app.',
};
/** The automatic cancel's line for the switch now; '' while CONSULT_AUTO_CANCEL is off. Checked in this order: the test
    run, then the texts not approved, the column not made, Direct consultation off, then the "on" line. */
function consultCancelLine() {
  if (!require('../../config/features').consultAutoCancelActive()) return '';
  const em = require('../services/consultAutoCancelService').effectiveMode();
  if (em.mode === 'off') return '';
  const words = em.switch === 'report' ? CC_WORDS.report
    : em.blockedBy.includes('texts') ? CC_WORDS.texts
    : em.blockedBy.includes('column') ? CC_WORDS.column
    : em.blockedBy.includes('rebook') ? CC_WORDS.rebook
    : CC_WORDS.on;
  return CC_LINE_START + words + LQ_LINE_END;
}

// ── "Older, never invited" (LEADS_OLDER_GROUP, 2026-12-14): one fixed line, put into the page ONLY while the switch is on
// AND LEAD_QUALIFY=on with the Lead plan column made (read when the page is built). Off: not a byte of it is sent. Fixed
// words — nothing about any lead is read. Plain quotes only — no backticks, no backslashes.
const OLDER_LINE = `

  <!-- Older, never invited: the switch is on (fixed words, nothing read) -->
  <div id="leads-older-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">Older, never invited: switched on (LEADS_OLDER_GROUP). On the Leads list, leads received before 1 Dec 2026 that were never invited and have no Lead plan are shown in their own closed group under New. Nothing is changed on these leads.</div>`;
/** The line while it is on; '' otherwise. */
function olderLine() { return require('../services/leadPlanGate').olderGroupOn() ? OLDER_LINE : ''; }
/** The new Leads page (LEADS_NEW_LOOK, 2026-12-19): one status line, '' while off (not a byte). A count, never an email. */
function newLookLine() {
  const t = require('../services/leadsNewLook').statusLine();
  if (!t) return '';
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '\n\n  <div id="leads-new-look-line" role="status" style="margin:18px 0 0;padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:10px;background:#fff;font-size:13px;line-height:1.5;color:var(--muted,#64748b)">' + esc(t) + '</div>';
}

/** The line for the switches now; '' while LEAD_QUALIFY is off. */
function leadPlanLine() {
  const features = require('../../config/features');
  const mode = features.leadQualifyMode();
  if (mode === 'off') return '';
  const gate = require('../services/leadPlanGate');
  const live = gate.leadPlanLive();
  if (!live) return LQ_LINE_START + LQ_WORDS.noColumn[mode] + LQ_LINE_END;
  return LQ_LINE_START + LQ_WORDS[mode]
    + (mode === 'on' ? LQ_WORDS.onList + sheetOwnersSentence() : '')
    // Closing (LEAD_CLOSE) is spoken of only once it is built (B-close): until then the switch does nothing.
    + (mode === 'on' && gate.CLOSE_BUILT ? (features.leadCloseEnabled() ? LQ_WORDS.closeOn : LQ_WORDS.closeOff) : '')
    + LQ_LINE_END;
}

function buildEnginesHTML() {
  const lhOn = require('../services/leadHistoryService').mode() === 'record';
  const reOn = require('../services/reportEmailService').mode() !== 'off';
  const lgOn = require('../../config/features').leadsGlanceOn();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TDOT — Engine Controls</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&display=swap');
    ${SHARED_CSS_VARS}
    ${NAV_CSS}

    /* ── Page layout ──────────────────────────────── */
    .wrap {
      /* Full width, like the listing pages (2026-11-10). */
      max-width: none;
      margin: 0;
      padding: 32px var(--page-gutter) 72px;
    }

    /* ── Stat strip ───────────────────────────────── */
    .stat-strip {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
      margin-bottom: 28px;
    }

    .stat-card {
      background: var(--card);
      border-radius: var(--r);
      padding: 18px 20px;
      box-shadow: var(--shadow-sm);
      border: 1px solid var(--border);
    }

    .stat-label {
      font-size: 10px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 1px;
      color: var(--light); margin-bottom: 10px;
    }

    .stat-value {
      font-size: 22px; font-weight: 800;
      color: var(--navy); letter-spacing: -.5px;
      line-height: 1;
    }

    .stat-value.green  { color: var(--green); }
    .stat-value.muted  { font-size: 14px; font-weight: 600; color: var(--muted); }

    /* ── Section heading ──────────────────────────── */
    .sec-hd {
      display: flex; align-items: baseline; gap: 10px;
      margin-bottom: 18px;
    }

    .sec-title {
      font-size: 17px; font-weight: 800;
      color: var(--navy); letter-spacing: -.3px;
    }

    .sec-hint { font-size: 12px; color: var(--muted); }

    /* ── Run-all banner ───────────────────────────── */
    .run-all-banner {
      background: linear-gradient(135deg, var(--navy-dark) 0%, var(--navy-light) 100%);
      border-radius: var(--r);
      padding: 20px 24px;
      display: flex; align-items: center; gap: 18px;
      margin-bottom: 28px;
      box-shadow: var(--shadow-md);
    }

    .run-all-icon { font-size: 28px; flex-shrink: 0; }

    .run-all-text { flex: 1; }

    .run-all-title {
      font-size: 15px; font-weight: 800;
      color: white; letter-spacing: -.2px; margin-bottom: 3px;
    }

    .run-all-sub { font-size: 12px; color: rgba(255,255,255,.58); max-width: var(--read-max); }

    .run-all-btn {
      padding: 11px 28px;
      background: var(--orange);
      color: white;
      border: none;
      border-radius: 9px;
      font-size: 14px; font-weight: 800;
      font-family: inherit;
      cursor: pointer;
      transition: background .15s, transform .1s;
      white-space: nowrap;
      letter-spacing: -.1px;
      box-shadow: 0 4px 14px rgba(230,81,0,.38);
    }

    .run-all-btn:hover { background: var(--orange-light); transform: scale(1.02); }
    .run-all-btn:active { transform: scale(.98); }
    .run-all-btn:disabled { opacity: .5; cursor: not-allowed; transform: none; }

    /* ── Engine grid ──────────────────────────────── */
    .engines-grid {
      display: grid;
      /* More cards per row as the screen gets wider (3 at 961px, 4 at 1440px). */
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 16px;
      margin-bottom: 28px;
    }

    .engine-card {
      background: var(--card);
      border-radius: var(--r);
      box-shadow: var(--shadow-sm);
      border: 1px solid var(--border);
      overflow: hidden;
      display: flex; flex-direction: column;
      transition: box-shadow .2s, transform .2s;
    }

    .engine-card:hover {
      box-shadow: var(--shadow-md);
      transform: translateY(-2px);
    }

    .engine-hd {
      padding: 15px 18px 13px;
      border-bottom: 1px solid var(--border);
      display: flex; align-items: flex-start; gap: 12px;
    }

    .engine-icon {
      width: 44px; height: 44px;
      border-radius: 11px;
      display: flex; align-items: center; justify-content: center;
      font-size: 20px; flex-shrink: 0;
    }

    .engine-badge {
      display: inline-flex; align-items: center;
      padding: 2px 8px;
      border-radius: 20px;
      font-size: 9px; font-weight: 800;
      text-transform: uppercase; letter-spacing: .7px;
      background: var(--st-blue-bg); color: var(--st-blue-fg);
      margin-bottom: 4px;
    }

    .engine-name {
      font-size: 13px; font-weight: 700;
      color: var(--navy); line-height: 1.25;
    }

    .engine-body {
      padding: 13px 18px;
      flex: 1;
    }

    .engine-desc {
      font-size: 12px; color: var(--muted);
      line-height: 1.65; margin-bottom: 12px;
    }

    .e-status-row { display: flex; align-items: center; gap: 7px; }

    .e-dot {
      width: 7px; height: 7px;
      border-radius: 50%;
      background: #cbd5e0;
      flex-shrink: 0;
    }

    .e-dot.running { background: var(--orange); animation: dot-pulse 1s infinite; }
    .e-dot.success { background: var(--green); }
    .e-dot.error   { background: var(--red); }

    @keyframes dot-pulse { 0%,100%{opacity:1} 50%{opacity:.3} }

    .e-status-txt {
      font-size: 11px; font-weight: 500;
      color: var(--muted);
    }

    .engine-ft {
      padding: 11px 18px;
      background: #fafbfd;
      border-top: 1px solid var(--border);
    }

    .run-btn {
      width: 100%;
      padding: 9px 14px;
      background: var(--navy);
      color: white;
      border: none;
      border-radius: 7px;
      font-size: 13px; font-weight: 700;
      font-family: inherit;
      cursor: pointer;
      transition: background .15s, opacity .15s;
      display: flex; align-items: center; justify-content: center; gap: 6px;
      letter-spacing: -.1px;
    }

    .run-btn:hover:not(:disabled) { background: var(--navy-light); }
    .run-btn:disabled  { opacity: .45; cursor: not-allowed; }
    /* the document reminders' decision list (one line per case) */
    .docrem-out { margin-top: 10px; max-height: 240px; overflow: auto; font-size: 11px; line-height: 1.5;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; color: var(--navy);
      background: #fafbfd; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
    .run-btn.running   { background: var(--st-amber-solid); }
    .run-btn.success   { background: var(--st-green-solid); }
    .run-btn.error     { background: var(--st-red-solid); }

    /* ── Utilities ────────────────────────────────── */
    .utils-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
      margin-bottom: 28px;
    }

    /* ── Board Utilities ──────────────────────────── */
    .board-utils-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 16px;
      margin-bottom: 28px;
    }

    .butil-card {
      background: var(--card);
      border-radius: var(--r);
      box-shadow: var(--shadow-sm);
      border: 1px solid var(--border);
      overflow: hidden;
    }

    .butil-hd {
      background: var(--head-bg);
      padding: 16px 22px 14px;
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center; gap: 14px;
    }

    .butil-icon {
      width: 42px; height: 42px;
      border-radius: 10px;
      background: #eff6ff;
      display: flex; align-items: center; justify-content: center;
      font-size: 20px; flex-shrink: 0;
    }

    .butil-title {
      font-size: 14px; font-weight: 700;
      color: var(--navy); margin-bottom: 2px;
    }

    .butil-sub {
      font-size: 11px; color: var(--muted); line-height: 1.5;
    }

    .butil-body { padding: 16px 22px 18px; }

    .butil-desc {
      font-size: 12px; color: var(--muted);
      line-height: 1.65; margin-bottom: 16px;
      max-width: var(--read-max);
    }

    .butil-actions {
      display: flex; gap: 10px; align-items: center; flex-wrap: wrap;
    }

    .butil-btn {
      padding: 9px 20px;
      border: none; border-radius: 7px;
      font-size: 13px; font-weight: 700;
      font-family: inherit; cursor: pointer;
      transition: background .15s, opacity .15s;
      display: inline-flex; align-items: center; gap: 6px;
      white-space: nowrap;
    }

    .butil-btn.preview {
      background: #f1f5f9; color: var(--navy);
      border: 1.5px solid var(--border);
    }
    .butil-btn.preview:hover:not(:disabled) { background: #e2e8f0; }

    .butil-btn.write {
      background: var(--navy); color: white;
    }
    .butil-btn.write:hover:not(:disabled) { background: var(--navy-light); }

    .butil-btn:disabled { opacity: .45; cursor: not-allowed; }
    .butil-btn.success  { background: var(--green) !important; color: white; }
    .butil-btn.error    { background: var(--red)   !important; color: white; }

    .butil-result {
      margin-top: 14px;
      padding: 12px 16px;
      border-radius: 8px;
      background: #f8fafc;
      border: 1px solid var(--border);
      font-size: 12px; color: var(--text);
      display: none;
    }

    .butil-result.visible { display: block; }

    .butil-result .res-row {
      display: flex; gap: 20px; flex-wrap: wrap;
      margin-bottom: 10px;
    }

    .butil-result .res-stat {
      display: flex; flex-direction: column; gap: 2px;
    }

    .butil-result .res-num {
      font-size: 18px; font-weight: 800;
      color: var(--navy); line-height: 1;
    }

    .butil-result .res-num.green  { color: var(--green); }
    .butil-result .res-num.amber  { color: var(--amber); }
    .butil-result .res-num.muted  { color: var(--muted); }

    .butil-result .res-lbl {
      font-size: 10px; font-weight: 700;
      text-transform: uppercase; letter-spacing: .7px;
      color: var(--light);
    }

    .butil-result .res-preview {
      margin-top: 8px;
      border-top: 1px solid var(--border);
      padding-top: 8px;
    }

    .butil-result .res-preview-title {
      font-size: 10px; font-weight: 700;
      text-transform: uppercase; letter-spacing: .7px;
      color: var(--light); margin-bottom: 6px;
    }

    .butil-result .res-item {
      display: flex; justify-content: space-between; gap: 12px;
      padding: 3px 0;
      font-size: 11px; border-bottom: 1px solid #f1f5f9;
    }

    .butil-result .res-item:last-child { border-bottom: none; }

    .butil-result .res-item-name {
      color: var(--muted); overflow: hidden;
      text-overflow: ellipsis; white-space: nowrap;
      flex: 1;
    }

    .butil-result .res-item-code {
      font-family: 'Menlo', 'Monaco', monospace;
      font-size: 10px; color: var(--navy);
      font-weight: 600; white-space: nowrap;
    }

    .butil-result .res-warn {
      color: var(--amber); font-size: 10px;
    }

    .util-card {
      background: var(--card);
      border-radius: var(--r);
      box-shadow: var(--shadow-sm);
      border: 1px solid var(--border);
      padding: 22px 22px 20px;
    }

    .util-title {
      font-size: 14px; font-weight: 700;
      color: var(--navy); margin-bottom: 5px;
    }

    .util-desc {
      font-size: 12px; color: var(--muted);
      margin-bottom: 16px; line-height: 1.6;
      max-width: var(--read-max);
    }

    .util-row { display: flex; gap: 8px; align-items: center; }

    .util-input {
      flex: 1;
      padding: 9px 12px;
      border: 2px solid var(--border);
      border-radius: 7px;
      font-size: 13px; font-family: inherit;
      outline: none; background: #fafbfc;
      transition: border-color .15s;
    }

    .util-input:focus { border-color: var(--navy); background: white; }

    .btn-sm {
      padding: 9px 18px;
      background: var(--navy);
      color: white; border: none;
      border-radius: 7px;
      font-size: 13px; font-weight: 700;
      font-family: inherit; cursor: pointer;
      transition: background .15s;
      white-space: nowrap;
    }

    .btn-sm:hover:not(:disabled) { background: var(--navy-light); }
    .btn-sm:disabled { opacity: .5; cursor: not-allowed; }
    .btn-sm.success  { background: var(--green); }
    .btn-sm.error    { background: var(--red); }

    .util-result {
      font-size: 12px; margin-top: 10px;
      color: var(--muted); min-height: 18px;
    }

    /* ── Activity log ─────────────────────────────── */
    .log-card {
      background: var(--card);
      border-radius: var(--r);
      box-shadow: var(--shadow-sm);
      border: 1px solid var(--border);
      overflow: hidden;
    }

    .log-hd {
      padding: 15px 22px;
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between;
    }

    .log-hd-title {
      font-size: 15px; font-weight: 800;
      color: var(--navy); letter-spacing: -.2px;
    }

    .clear-btn {
      background: none;
      border: 1px solid var(--border);
      color: var(--muted);
      padding: 4px 11px; border-radius: 6px;
      font-size: 11px; font-weight: 500;
      cursor: pointer; font-family: inherit;
      transition: all .15s;
    }

    .clear-btn:hover { border-color: var(--red); color: var(--red); }

    .log-body { max-height: 380px; overflow-y: auto; }

    .log-empty {
      padding: 40px 22px;
      text-align: center; color: var(--light); font-size: 13px;
    }

    .log-entry {
      display: flex; align-items: flex-start; gap: 12px;
      padding: 11px 22px;
      border-bottom: 1px solid #f7f8fa;
      animation: fadeIn .2s ease;
    }

    .log-entry:last-child { border-bottom: none; }

    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(-3px); }
      to   { opacity: 1; transform: translateY(0); }
    }

    .log-ts {
      font-size: 10px; font-weight: 600;
      color: var(--light); white-space: nowrap;
      margin-top: 2px; min-width: 42px;
      font-variant-numeric: tabular-nums;
    }

    .log-ico { font-size: 13px; margin-top: 1px; }

    .log-msg { flex: 1; font-size: 13px; color: var(--text); }
    .log-msg.success { color: var(--green); }
    .log-msg.error   { color: var(--red); }
    .log-msg.info    { color: var(--blue); }
    .log-msg.running { color: var(--amber); }

    /* ── Footer ───────────────────────────────────── */
    .site-footer {
      text-align: center; padding: 24px;
      font-size: 11px; color: var(--light);
      border-top: 1px solid var(--border); margin-top: 48px;
    }

    /* ── Responsive ───────────────────────────────── */
    @media (max-width: 960px) {
      .engines-grid { grid-template-columns: 1fr 1fr; }
      .stat-strip   { grid-template-columns: 1fr 1fr; }
    }

    @media (max-width: 600px) {
      .engines-grid, .stat-strip, .utils-grid { grid-template-columns: 1fr; }
      .wrap { padding: 16px 12px 48px; }
    }
  </style>
</head>
<body>

${buildNavHeader('engines')}

<main class="wrap">

  <!-- Stat strip -->
  <div class="stat-strip">
    <div class="stat-card">
      <div class="stat-label">Daily Schedule</div>
      <div class="stat-value" style="font-size:18px;font-weight:700">07:00 daily</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Active Engines</div>
      <div class="stat-value green">6</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Last Manual Trigger</div>
      <div class="stat-value muted" id="stat-last">—</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Monday API</div>
      <div class="stat-value muted" id="stat-monday">—</div>
    </div>
  </div>

  <!-- Run all -->
  <div class="run-all-banner">
    <div class="run-all-icon">⚡</div>
    <div class="run-all-text">
      <div class="run-all-title">Run Full Daily Sequence</div>
      <div class="run-all-sub">Triggers the 5 overnight engines in order: Readiness → SLA → Expiry → Health → Escalation (the chasing loop is retired; the document reminders have their own buttons below)</div>
    </div>
    <button class="run-all-btn" id="run-all-btn" onclick="runAll()">▶ Run All</button>
  </div>

  <!-- Engines section -->
  <div class="sec-hd">
    <h2 class="sec-title">Automation Engines</h2>
    <span class="sec-hint">Engines run sequentially every morning at 07:00 — trigger individually for immediate execution</span>
  </div>

  <div class="engines-grid">

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#eff6ff">📋</div>
        <div>
          <div class="engine-badge">Step 1 of 6</div>
          <div class="engine-name">Case Readiness Engine</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Calculates Q + Doc readiness scores, writes to Client Master Board, and triggers stage gates (Internal Review / Submission Prep).</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-readiness"></div>
          <span class="e-status-txt" id="txt-readiness">Ready</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-readiness" onclick="triggerEngine('/api/readiness/run','Case Readiness Engine','readiness')">▶ Run Now</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#fff7ed">⏱️</div>
        <div>
          <div class="engine-badge">Step 2 of 6</div>
          <div class="engine-name">SLA &amp; Risk Engine</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Sets Risk Band (Green / Orange / Red), Days Elapsed, and Expiry Flag. Forces band to Orange/Red when deadlines or expiry dates are near.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-sla"></div>
          <span class="e-status-txt" id="txt-sla">Ready</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-sla" onclick="triggerEngine('/api/sla/run','SLA \u0026 Risk Engine','sla')">▶ Run Now</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#fef2f2">⚠️</div>
        <div>
          <div class="engine-badge">Step 3 of 6</div>
          <div class="engine-name">Expiry Risk Engine</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Detects new and escalating expiry flags (passport, IELTS, medical). Sets Escalation Required and emails the assigned supervisor.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-expiry"></div>
          <span class="e-status-txt" id="txt-expiry">Ready</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-expiry" onclick="triggerEngine('/api/expiry/run','Expiry Risk Engine','expiry')">▶ Run Now</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#f0fdf4">❤️</div>
        <div>
          <div class="engine-badge">Step 4 of 6</div>
          <div class="engine-name">Case Health Engine</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Synthesises all signals into Case Health Status, Client Delay Level, Client Responsiveness Score, and Client-Blocked Status.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-health"></div>
          <span class="e-status-txt" id="txt-health">Ready</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-health" onclick="triggerEngine('/api/health/run','Case Health Engine','health')">▶ Run Now</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#fdf4ff">🔔</div>
        <div>
          <div class="engine-badge">Step 5 of 6</div>
          <div class="engine-name">Escalation Routing</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Matches Orange/Red cases to Escalation Matrix rules. Notifies supervisors and directors. Applies stage and SLA override actions.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-escalation"></div>
          <span class="e-status-txt" id="txt-escalation">Ready</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-escalation" onclick="triggerEngine('/api/escalation/run','Escalation Routing','escalation')">▶ Run Now</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#f1f5f9">📧</div>
        <div>
          <div class="engine-badge" style="background:var(--st-grey-bg);color:var(--st-grey-fg)">Retired</div>
          <div class="engine-name">Client Chasing Loop</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">Retired — replaced by Document reminders (the case page's Document reminders card and the automatic daily email). Nothing runs here any more; the Chasing Stage column is no longer updated.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-chasing"></div>
          <span class="e-status-txt" id="txt-chasing">Retired — replaced by Document reminders</span>
        </div>
      </div>
      <div class="engine-ft">
        <button class="run-btn" id="btn-chasing" disabled title="Retired — replaced by Document reminders">Retired</button>
      </div>
    </div>

    <div class="engine-card">
      <div class="engine-hd">
        <div class="engine-icon" style="background:#fff7ed">📨</div>
        <div>
          <div class="engine-badge">Daily · Toronto morning</div>
          <div class="engine-name">Document reminders</div>
        </div>
      </div>
      <div class="engine-body">
        <p class="engine-desc">The automatic "these documents are still missing" email: a Paid case at Document Collection Started with a real deadline 4+ days away and documents under 50 % uploaded (no email within 3 days of the deadline — those are listed under Needs attention). Preview lists every row's decision and reason without sending. Run sends what is due now; each send is noted on the case. Nothing goes out while the switch DOC_REMINDERS_AUTO is off.</p>
        <div class="e-status-row">
          <div class="e-dot" id="dot-docrem"></div>
          <span class="e-status-txt" id="txt-docrem">Ready</span>
        </div>
        <div class="docrem-out" id="docrem-out" style="display:none"></div>
      </div>
      <div class="engine-ft" style="display:flex;gap:8px">
        <button class="run-btn" id="btn-docrem-preview" data-label="Preview (no send)" onclick="docRemindersPreview()">Preview (no send)</button>
        <button class="run-btn" id="btn-docrem-run" data-label="▶ Run Now" onclick="docRemindersRun()">▶ Run Now</button>
      </div>
    </div>

  </div><!-- /engines-grid -->

  <!-- Utilities -->
  <div class="sec-hd">
    <h2 class="sec-title">Utilities</h2>
  </div>

  <div class="utils-grid">

    <div class="util-card">
      <div class="util-title">🔗 Monday.com API Connection</div>
      <div class="util-desc">Verify the Monday.com integration is live and confirm which account the automation is authenticated as.</div>
      <div class="util-row">
        <button class="btn-sm" id="btn-api-test" onclick="testMonday()">Test Connection</button>
        <span id="api-test-inline" style="font-size:12px;color:var(--muted);margin-left:8px"></span>
      </div>
      <div class="util-result" id="api-test-result"></div>
    </div>

    <div class="util-card">
      <div class="util-title">📬 Resend Intake Email</div>
      <div class="util-desc">Resend the intake questionnaire email for a specific Client Master item. Use when a token was missing or a link was broken.</div>
      <div class="util-row">
        <input type="text" class="util-input" id="intake-id" placeholder="Monday.com Item ID (e.g. 1234567890)" />
        <button class="btn-sm" id="btn-resend" onclick="resendIntake()">Send</button>
      </div>
      <div class="util-result" id="resend-result"></div>
    </div>

  </div>

  <!-- Board Utilities -->
  <div class="sec-hd">
    <h2 class="sec-title">Board Utilities</h2>
    <span class="sec-hint">One-off data operations for the Template and Execution boards</span>
  </div>

  <div class="board-utils-grid">

    <div class="butil-card">
      <div class="butil-hd">
        <div class="butil-icon">🏷️</div>
        <div>
          <div class="butil-title">Document Code Generator</div>
          <div class="butil-sub">Template Board &nbsp;·&nbsp; Document Checklist</div>
        </div>
      </div>
      <div class="butil-body">
        <p class="butil-desc">
          Generates missing Document Codes on the Template Board using the deterministic formula
          <strong>DOC_INITIALS_CASETYPE_CATEGORY_NUM</strong> (e.g. <code style="font-size:11px;background:#f1f5f9;padding:1px 5px;border-radius:4px">POEL_SP_EMP_001</code>).
          Replaces Monday.com's AI Autofill which was consuming AI credits.
          Items that already have a code are never modified.
        </p>
        <div class="butil-actions">
          <button class="butil-btn preview" id="btn-doccode-preview" onclick="docCodePreview()">
            🔍 Preview
          </button>
          <button class="butil-btn write" id="btn-doccode-generate" onclick="docCodeGenerate()">
            ▶ Generate Missing Codes
          </button>
        </div>
        <div class="butil-result" id="doccode-result"></div>
      </div>
    </div>

    <!-- The Client ID backfill (2026-11-25): named admins only — the card shows when the sign-in is one (guardNamedAdmin). -->
    <div class="butil-card" id="cid-backfill-card" style="display:none">
      <div class="butil-hd">
        <div class="butil-icon">🔢</div>
        <div>
          <div class="butil-title">Client ID backfill</div>
          <div class="butil-sub">Named admins only &nbsp;·&nbsp; Clients · Client Master · Lead Board</div>
        </div>
      </div>
      <div class="butil-body">
        <p class="butil-desc">Gives every past client their Client ID from Gauri's answered check list, on the server, in the background.</p>
        <div class="butil-actions"><a class="butil-btn preview" href="/admin/client-ids/backfill" style="text-decoration:none">Open the backfill page</a></div>
      </div>
    </div>

  </div><!-- /board-utils-grid -->${lhOn ? LH_MARKUP : ''}${reOn ? RE_MARKUP : ''}${lgOn ? LG_MARKUP : ''}${leadPlanLine()}${olderLine()}${newLookLine()}${r3Line()}${consultCancelLine()}

  <!-- Activity Log -->
  <div class="sec-hd">
    <h2 class="sec-title">Activity Log</h2>
    <span class="sec-hint">Session only — clears on sign out</span>
  </div>

  <div class="log-card">
    <div class="log-hd">
      <span class="log-hd-title">Recent Actions</span>
      <button class="clear-btn" onclick="clearLog()">Clear</button>
    </div>
    <div class="log-body" id="log-body">
      <div class="log-empty" id="log-empty">No activity yet — trigger an engine above to get started</div>
    </div>
  </div>

</main>

<footer class="site-footer">
  TDOT Immigration Automation Platform &nbsp;·&nbsp; Engine Controls &nbsp;·&nbsp; v2.0
</footer>

<script>
  var LOG_KEY = 'tdot_admin_log';

  ${SHARED_AUTH_JS}

  /* ── Init ──────────────────────────────────────────────────────── */
  document.addEventListener('DOMContentLoaded', function() {
    if (!getKey()) return;
    startClock();
    checkApiStatus();
    guardNamedAdmin();
    restoreLog();
    updateMondayStatBadge();
    document.getElementById('intake-id').addEventListener('keydown', function(e) {
      if (e.key === 'Enter') resendIntake();
    });
  });

  // Running the checks by hand and the Document Code Generator are for NAMED
  // admins (Monday sign-in + admin list) — 2026-10-31. The server refuses
  // everyone else; this tells the person why the buttons are off.
  function guardNamedAdmin() {
    var key = getKey(); if (!key) return;
    fetch('/admin/payments/viewer', { headers: { 'X-Api-Key': key }, credentials: 'same-origin' })
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(v) {
        if (v && v.canUndo) { var cb = document.getElementById('cid-backfill-card'); if (cb) cb.style.display = ''; }   // the Client ID backfill link: named admins only${lhOn ? LH_CALL : ''}${reOn ? RE_CALL : ''}
        if (!v || v.canUndo) return;
        var bar = document.createElement('div');
        bar.setAttribute('role', 'status');
        bar.style.cssText = 'margin:16px 24px 0;padding:12px 16px;border-radius:10px;background:#fff7ed;border:1px solid #fdba74;color:#7c2d12;font-size:14px;line-height:1.5';
        if (v.signedIn) {
          bar.textContent = 'You are signed in as ' + (v.name || 'a Monday user') + ', but your Monday account is not on the admin list. ' +
            'Running these checks by hand and the Document Code Generator need a named admin \u2014 ask one to run them.';
        } else {
          bar.innerHTML = 'Running these checks by hand and the Document Code Generator need a <b>named admin</b> signed in with Monday. ' +
            '<a href="/q/auth/monday?returnTo=' + encodeURIComponent(location.pathname) + '" style="color:#9a3412;font-weight:700">Sign in with Monday</a>';
        }
        var hdr = document.querySelector('.admin-hdr');
        if (hdr && hdr.parentNode) hdr.parentNode.insertBefore(bar, hdr.nextSibling); else document.body.insertBefore(bar, document.body.firstChild);
        var btns = document.querySelectorAll('.run-btn, #run-all-btn, #btn-doccode-generate');
        for (var i = 0; i < btns.length; i++) { btns[i].disabled = true; btns[i].title = 'Needs a named admin signed in with Monday'; }
      })
      .catch(function() {});
  }${lhOn ? LH_SCRIPT : ''}${reOn ? RE_SCRIPT : ''}

  function updateMondayStatBadge() {
    var key = getKey(); if (!key) return;
    var el = document.getElementById('stat-monday');
    fetch('/api/monday-test', { headers: { 'X-Api-Key': key } })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        if (d.connected) {
          el.textContent = '\u2713 Connected';
          el.style.color = 'var(--green)';
          el.style.fontSize = '14px';
        } else throw new Error();
      })
      .catch(function() {
        el.textContent = '\u2717 Offline';
        el.style.color = 'var(--red)';
        el.style.fontSize = '14px';
      });
  }

  /* ── Engine trigger ─────────────────────────────────────────────── */
  function triggerEngine(endpoint, label, id) {
    var btn = document.getElementById('btn-' + id);
    var dot = document.getElementById('dot-' + id);
    var txt = document.getElementById('txt-' + id);
    var key = getKey(); if (!key) return Promise.resolve();

    btn.disabled = true;
    btn.classList.add('running');
    btn.textContent = '\u27f3 Triggering\u2026';
    dot.classList.add('running');
    txt.textContent = 'Triggering\u2026';
    addLog('running', label + ' \u2014 triggering\u2026');

    return fetch(endpoint, {
      method: 'POST',
      headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }
    })
    .then(function(r) {
      return r.json().then(function(d) {
        if (!r.ok) throw new Error(d.error || 'Failed (' + r.status + ')');
        return d;
      });
    })
    .then(function() {
      btn.classList.remove('running');
      btn.classList.add('success');
      btn.textContent = '\u2713 Triggered';
      dot.classList.remove('running');
      dot.classList.add('success');
      txt.textContent = 'Running in background\u2026';
      addLog('success', label + ' \u2014 triggered successfully.');
      document.getElementById('stat-last').textContent =
        new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      setTimeout(function() {
        btn.classList.remove('success'); btn.disabled = false;
        btn.textContent = '\u25b6 Run Now';
        dot.classList.remove('success');
        txt.textContent = 'Last triggered: ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      }, 4000);
    })
    .catch(function(e) {
      btn.classList.remove('running'); btn.classList.add('error');
      btn.textContent = '\u2717 Failed';
      dot.classList.remove('running'); dot.classList.add('error');
      txt.textContent = 'Error: ' + e.message;
      addLog('error', label + ' \u2014 ' + e.message);
      setTimeout(function() {
        btn.classList.remove('error'); btn.disabled = false;
        btn.textContent = '\u25b6 Run Now';
        dot.classList.remove('error'); txt.textContent = 'Ready';
      }, 5000);
    });
  }

  var ENGINES = [
    { ep: '/api/readiness/run',  label: 'Case Readiness Engine', id: 'readiness'  },
    { ep: '/api/sla/run',        label: 'SLA & Risk Engine',     id: 'sla'        },
    { ep: '/api/expiry/run',     label: 'Expiry Risk Engine',    id: 'expiry'     },
    { ep: '/api/health/run',     label: 'Case Health Engine',    id: 'health'     },
    { ep: '/api/escalation/run', label: 'Escalation Routing',    id: 'escalation' },
    // the client chasing loop is retired (2026-11) — replaced by the document reminders below
  ];

  /* ── Document reminders (block 2): preview (no send) + run now ─────── */
  function escHtml(x) { return String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function docRemindersCall(method, ep, btn, label) {
    var key = getKey(); if (!key) return;
    var dot = document.getElementById('dot-docrem'), txt = document.getElementById('txt-docrem'), out = document.getElementById('docrem-out');
    btn.disabled = true; btn.classList.add('running'); btn.textContent = '⟳ Working…';
    dot.classList.add('running'); txt.textContent = label + '…';
    addLog('running', label + ' — started…');
    fetch(ep, { method: method, headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }, credentials: 'same-origin' })
      .then(function(r) { return r.json().then(function(d) { if (!r.ok) throw new Error(d.error || d.message || 'Failed (' + r.status + ')'); return d; }); })
      .then(function(d) {
        btn.classList.remove('running'); btn.disabled = false; btn.textContent = btn.getAttribute('data-label');
        dot.classList.remove('running'); dot.classList.add('success');
        var list = d.candidates || [];
        var head;
        if (d.off) head = 'Switched off (DOC_REMINDERS_AUTO) — nothing read, nothing sent.';
        else if (d.skipped) head = d.skipped + '.';
        else if (d.ok === false) head = 'Could not run: ' + (d.error || 'unknown problem') + '.';
        else head = (d.checked || 0) + ' row(s) at Document Collection — ' + (d.dryRun ? (d.wouldSend || 0) + ' would be emailed' : (d.sent || 0) + ' emailed') + ', ' + (d.attention || 0) + ' for a person to call, ' + (d.failed || 0) + ' problem(s)' + (d.dryRun && d.enabled === false ? '. The switch is OFF — nothing goes out until DOC_REMINDERS_AUTO is on' : '') + '.';
        txt.textContent = head;
        addLog(d.ok === false ? 'error' : 'success', escHtml(label + ' — ' + head));
        var lines = [];
        // a Reminder Templates board row that could not be used (the built-in text is in use) is said first
        var tp = d.templateProblems || [];
        for (var t = 0; t < tp.length; t++) lines.push('Template: ' + tp[t]);
        for (var i = 0; i < list.length; i++) { var c = list[i]; lines.push((c.caseRef || c.itemId || '?') + '  ' + c.decision + (c.reason ? ' — ' + c.reason : '')); }
        out.textContent = lines.length ? lines.join(String.fromCharCode(10)) : (d.candidates ? 'No rows at Document Collection Started.' : '');
        out.style.display = (lines.length || d.candidates) ? 'block' : 'none';
        setTimeout(function() { dot.classList.remove('success'); }, 4000);
      })
      .catch(function(e) {
        btn.classList.remove('running'); btn.disabled = false; btn.textContent = btn.getAttribute('data-label');
        dot.classList.remove('running'); dot.classList.add('error'); txt.textContent = 'Error: ' + e.message;
        addLog('error', escHtml(label + ' — ' + e.message));
        setTimeout(function() { dot.classList.remove('error'); }, 5000);
      });
  }
  function docRemindersPreview() { docRemindersCall('GET', '/api/doc-reminders/preview', document.getElementById('btn-docrem-preview'), 'Document reminders preview'); }
  function docRemindersRun() {
    if (!confirm('Send the automatic document reminders now? Every case that is due gets its email, with a note on the case. (Nothing goes out while DOC_REMINDERS_AUTO is off.)')) return;
    docRemindersCall('POST', '/api/doc-reminders/run', document.getElementById('btn-docrem-run'), 'Document reminders run');
  }

  function runAll() {
    var btn = document.getElementById('run-all-btn');
    btn.disabled = true;
    btn.textContent = '\u27f3 Running sequence\u2026';
    addLog('info', 'Full daily sequence started \u2014 triggering the 5 overnight engines\u2026');
    var chain = Promise.resolve();
    ENGINES.forEach(function(eng) {
      chain = chain
        .then(function() { return triggerEngine(eng.ep, eng.label, eng.id); })
        .then(function() { return new Promise(function(r) { setTimeout(r, 700); }); });
    });
    chain.then(function() {
      btn.disabled = false; btn.textContent = '\u25b6 Run All';
      addLog('success', 'Full sequence complete \u2014 the 5 overnight engines triggered.');
    }).catch(function() {
      btn.disabled = false; btn.textContent = '\u25b6 Run All';
    });
  }

  /* ── Utilities ──────────────────────────────────────────────────── */
  function testMonday() {
    var btn = document.getElementById('btn-api-test');
    var inl = document.getElementById('api-test-inline');
    var res = document.getElementById('api-test-result');
    var key = getKey(); if (!key) return;
    btn.disabled = true; btn.textContent = '\u27f3 Testing\u2026';
    inl.textContent = ''; res.textContent = ''; res.style.color = 'var(--muted)';
    fetch('/api/monday-test', { headers: { 'X-Api-Key': key } })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        if (!d.connected) throw new Error('Not connected');
        btn.classList.add('success'); btn.textContent = '\u2713 Connected';
        inl.style.color = 'var(--green)';
        inl.textContent = d.account.name + ' \u2014 ' + d.account.email;
        res.style.color = 'var(--green)'; res.textContent = 'Monday API connection is healthy.';
        addLog('success', 'Monday API \u2014 ' + d.account.name + ' (' + d.account.email + ')');
      })
      .catch(function(e) {
        btn.classList.add('error'); btn.textContent = '\u2717 Failed';
        res.style.color = 'var(--red)'; res.textContent = 'Connection failed: ' + e.message;
        addLog('error', 'Monday API test failed \u2014 ' + e.message);
      })
      .finally(function() {
        setTimeout(function() {
          btn.classList.remove('success', 'error'); btn.disabled = false; btn.textContent = 'Test Connection';
        }, 5000);
      });
  }

  function resendIntake() {
    var itemId = document.getElementById('intake-id').value.trim();
    var btn    = document.getElementById('btn-resend');
    var res    = document.getElementById('resend-result');
    var key    = getKey(); if (!key) return;
    res.style.color = 'var(--muted)'; res.textContent = '';
    if (!itemId || !/^[0-9]+$/.test(itemId)) {
      res.style.color = 'var(--red)';
      res.textContent = 'Please enter a valid numeric Monday.com item ID.';
      return;
    }
    btn.disabled = true; btn.textContent = '\u27f3 Sending\u2026';
    fetch('/api/resend-intake/' + itemId, { method: 'POST', headers: { 'X-Api-Key': key } })
      .then(function(r) { return r.json().then(function(d) { if (!r.ok) throw new Error(d.error || d.reason || 'Failed'); return d; }); })
      .then(function(d) {
        btn.classList.add('success'); btn.textContent = '\u2713 Sent';
        res.style.color = 'var(--green)'; res.textContent = 'Intake email sent to ' + (d.to || 'the client') + ' for item ' + itemId + '.';
        addLog('success', 'Resend intake \u2014 item ' + itemId + ' sent to ' + (d.to || 'the client') + '.');
      })
      .catch(function(e) {
        btn.classList.add('error'); btn.textContent = '\u2717 Failed';
        res.style.color = 'var(--red)'; res.textContent = 'Error: ' + e.message;
        addLog('error', 'Resend intake failed \u2014 ' + e.message);
      })
      .finally(function() {
        setTimeout(function() {
          btn.classList.remove('success', 'error'); btn.disabled = false; btn.textContent = 'Send';
        }, 4000);
      });
  }

  /* ── Board Utilities ───────────────────────────────────────────── */
  function docCodePreview() {
    var btn = document.getElementById('btn-doccode-preview');
    var res = document.getElementById('doccode-result');
    var key = getKey(); if (!key) return;

    btn.disabled = true;
    btn.textContent = '\u27f3 Loading\u2026';
    res.classList.remove('visible');

    fetch('/api/utils/doc-codes/preview', { headers: { 'X-Api-Key': key } })
      .then(function(r) {
        return r.json().then(function(d) {
          if (!r.ok) throw new Error(d.error || 'Failed (' + r.status + ')');
          return d;
        });
      })
      .then(function(d) {
        var html = '<div class="res-row">';
        html += '<div class="res-stat"><div class="res-num">' + d.totalItems + '</div><div class="res-lbl">Total Items</div></div>';
        html += '<div class="res-stat"><div class="res-num muted">' + d.alreadyHas + '</div><div class="res-lbl">Already Have Code</div></div>';
        html += '<div class="res-stat"><div class="res-num ' + (d.missing > 0 ? 'amber' : 'green') + '">' + d.missing + '</div><div class="res-lbl">Missing Code</div></div>';
        if (d.warnings) html += '<div class="res-stat"><div class="res-num amber">' + d.warnings + '</div><div class="res-lbl">Warnings</div></div>';
        html += '</div>';

        if (d.missing === 0) {
          html += '<div style="color:var(--green);font-weight:700;font-size:12px">\u2713 All items already have a Document Code \u2014 nothing to generate.</div>';
        } else if (d.preview && d.preview.length) {
          html += '<div class="res-preview">';
          html += '<div class="res-preview-title">Sample of codes to be generated</div>';
          d.preview.forEach(function(item) {
            var warn = item.warn && item.warn.length ? ' <span class="res-warn">\u26a0 ' + item.warn.join(', ') + '</span>' : '';
            var name = item.name.length > 52 ? item.name.slice(0, 51) + '\u2026' : item.name;
            html += '<div class="res-item"><span class="res-item-name">' + name + warn + '</span><span class="res-item-code">' + item.code + '</span></div>';
          });
          if (d.missing > 20) html += '<div style="color:var(--light);font-size:11px;margin-top:4px">\u2026 and ' + (d.missing - 20) + ' more</div>';
          html += '</div>';
        }

        res.innerHTML = html;
        res.classList.add('visible');
        addLog('info', 'Doc Code Preview \u2014 ' + d.missing + ' missing codes found out of ' + d.totalItems + ' items.');
      })
      .catch(function(e) {
        res.innerHTML = '<span style="color:var(--red)">\u2717 Preview failed: ' + e.message + '</span>';
        res.classList.add('visible');
        addLog('error', 'Doc Code Preview failed \u2014 ' + e.message);
      })
      .finally(function() {
        btn.disabled = false;
        btn.textContent = '\ud83d\udd0d Preview';
      });
  }

  function docCodeGenerate() {
    var btn    = document.getElementById('btn-doccode-generate');
    var btnPre = document.getElementById('btn-doccode-preview');
    var res    = document.getElementById('doccode-result');
    var key    = getKey(); if (!key) return;

    if (!confirm('This will write new Document Codes to the Template Board. Items that already have a code will not be changed. Continue?')) return;

    btn.disabled = true;
    btnPre.disabled = true;
    btn.classList.add('running');
    btn.textContent = '\u27f3 Running\u2026';
    res.innerHTML = '<span style="color:var(--amber)">\u27f3 Generating codes in background \u2014 this may take a few minutes. Check the server logs for progress.</span>';
    res.classList.add('visible');
    addLog('running', 'Document Code Generator \u2014 triggered write mode\u2026');

    fetch('/api/utils/doc-codes/generate', {
      method: 'POST',
      headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' }
    })
      .then(function(r) {
        return r.json().then(function(d) {
          if (!r.ok) throw new Error(d.error || 'Failed (' + r.status + ')');
          return d;
        });
      })
      .then(function() {
        btn.classList.remove('running');
        btn.classList.add('success');
        btn.textContent = '\u2713 Triggered';
        addLog('success', 'Document Code Generator \u2014 running in background. Re-run Preview to see updated counts when complete.');
        document.getElementById('stat-last').textContent =
          new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        setTimeout(function() {
          btn.classList.remove('success');
          btn.disabled = false;
          btnPre.disabled = false;
          btn.textContent = '\u25b6 Generate Missing Codes';
        }, 5000);
      })
      .catch(function(e) {
        btn.classList.remove('running');
        btn.classList.add('error');
        btn.textContent = '\u2717 Failed';
        res.innerHTML = '<span style="color:var(--red)">\u2717 ' + e.message + '</span>';
        addLog('error', 'Document Code Generator failed \u2014 ' + e.message);
        setTimeout(function() {
          btn.classList.remove('error');
          btn.disabled = false;
          btnPre.disabled = false;
          btn.textContent = '\u25b6 Generate Missing Codes';
        }, 5000);
      });
  }

  /* ── Activity log ───────────────────────────────────────────────── */
  function addLog(type, msg) {
    var body  = document.getElementById('log-body');
    var empty = document.getElementById('log-empty');
    if (empty) empty.remove();
    var icons = { success: '\u2713', error: '\u2717', info: 'i', running: '\u27f3' };
    var ts    = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    var entry = document.createElement('div');
    entry.className = 'log-entry';
    entry.innerHTML = '<span class="log-ts">' + ts + '</span><span class="log-ico">' + (icons[type] || '\u2022') + '</span><span class="log-msg ' + type + '">' + msg + '</span>';
    body.insertBefore(entry, body.firstChild);
    var stored = JSON.parse(sessionStorage.getItem(LOG_KEY) || '[]');
    stored.unshift({ type: type, msg: msg, ts: ts });
    if (stored.length > 40) stored.length = 40;
    sessionStorage.setItem(LOG_KEY, JSON.stringify(stored));
  }

  function restoreLog() {
    var stored = JSON.parse(sessionStorage.getItem(LOG_KEY) || '[]');
    if (!stored.length) return;
    var body  = document.getElementById('log-body');
    var empty = document.getElementById('log-empty');
    if (empty) empty.remove();
    var icons = { success: '\u2713', error: '\u2717', info: 'i', running: '\u27f3' };
    stored.forEach(function(item) {
      var e = document.createElement('div'); e.className = 'log-entry';
      e.innerHTML = '<span class="log-ts">' + item.ts + '</span><span class="log-ico">' + (icons[item.type] || '\u2022') + '</span><span class="log-msg ' + item.type + '">' + item.msg + '</span>';
      body.appendChild(e);
    });
  }

  function clearLog() {
    sessionStorage.removeItem(LOG_KEY);
    document.getElementById('log-body').innerHTML = '<div class="log-empty" id="log-empty">No activity yet \u2014 trigger an engine above to get started</div>';
  }
</script>

</body>
</html>`;
}

router.get('/', (_req, res) => {
  res.type('html').send(buildEnginesHTML());
});

module.exports = router;
module.exports.buildEnginesHTML = buildEnginesHTML;   // tests parse the emitted <script> (the inline-script trap)
module.exports._leadHistoryParts = { LH_MARKUP, LH_CALL, LH_SCRIPT };   // tests: the page without these is the page as it was
module.exports._reportEmailParts = { RE_MARKUP, RE_CALL, RE_SCRIPT };   // tests: the same for the weekly report email's pieces
module.exports._leadsGlanceParts = { LG_MARKUP };
module.exports._leadsOlderParts = { OLDER_LINE };
module.exports._ccParts = { consultCancelLine, CC_WORDS, CC_LINE_START };   // tests: the automatic cancel's line
module.exports._r3Parts = { r3Line, R3_WORDS, R3_LINE_START };   // tests: the 3rd booking reminder's line   // tests: the same for the Leads "at a glance" line
module.exports._leadPlanParts = { LQ_LINE_START, LQ_LINE_END, LQ_WORDS, leadPlanLine, sheetOwnersSentence };   // tests: the same for the Lead plan line
