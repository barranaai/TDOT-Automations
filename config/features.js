'use strict';

/**
 * Feature flags — env-driven, default OFF. Two separate flags for the client
 * accounts rollout so registry stamping can stay on even if the multi-case
 * behavior change has to be rolled back:
 *
 *   clientAccountsEnabled  — handoff + direct-client creation find-or-create a
 *                            Clients-board row and stamp clientAccountId on the
 *                            lead + Client Master case. Pure bookkeeping; no
 *                            user-visible behavior changes.
 *   clientMultiCaseEnabled — the repeat-client fix: a returning client's new
 *                            application creates a NEW Client Master case
 *                            (decideCaseReuse) instead of silently reusing and
 *                            overwriting the old one. Off = byte-for-byte
 *                            legacy handoff behavior.
 *
 * And one three-way switch for the readable Client ID ("CL-2026-00042"):
 *
 *   CLIENT_IDS = off | report | on   (anything else, or unset, is off)
 *     off    — nothing new happens: no number is made, nothing is written.
 *              A page may still SHOW an ID a person already has.
 *     report — the healer / audit work out and log what they WOULD do;
 *              nothing is written.
 *     on     — new people get a number (and the healer writes).
 *   Read on every call (not at load), so a Render env change and the tests
 *   both take effect without a reload.
 *
 * And the switch for changing the Case Stage from the Client Master page
 * (caseStageService, 2026-11-26):
 *
 *   STAGE_EDIT = off | on   (anything else, or unset, is off)
 *     off — staff see nothing new: no Change… button by the stage, and the
 *           two stage endpoints answer 404 "not switched on".
 *     on  — the button shows for the people who may Assign on that row.
 *   Read on every call, like CLIENT_IDS.
 *
 * And the switch for the day written on four date stamps of the consultation
 * record — Retainer Sent, Retainer Signed, Retainer Paid and Consultation
 * Agreement Signed (utils/torontoTime stampDay, 2026-12-05):
 *
 *   DATE_STAMPS_TORONTO = off | on   (anything else, or unset, is off)
 *     off — the stamp is the UTC day, as it always was: an agreement signed
 *           at 8 pm Toronto is dated the NEXT day.
 *     on  — the stamp is the Toronto day. Only stamps written from then on;
 *           dates already on a record are never rewritten.
 *   The same switch also decides (owner's follow-up answers, 2026-12-05): the
 *   date PRINTED on the retainer agreement; the case's Payment Confirmation
 *   Date and Stage Start Date written when a case turns Paid (the document
 *   reminders and the deadline columns count from them); the four sent /
 *   signed days in the retainer countersign record; and every other "today"
 *   written to a case's Stage Start Date (a held case started later, a case
 *   moved to Document Collection Started by hand, a late Case Type, and the
 *   moves to Internal Review / Submission Preparation), so every case gets the
 *   same day rule however it starts. The full list is on stampDay in
 *   utils/torontoTime.
 *   Read on every call, like CLIENT_IDS.
 *
 * And the switch for the checklist line on the consultation record
 * (services/consultantPortalService consultChecklist for the facts,
 * routes/consultChecklistLine for the line, 2026-12-06):
 *
 *   CONSULT_CHECKLIST = off | on   (anything else, or unset, is off)
 *     off — the record page, its answer from the server and the lead page are
 *           exactly as before.
 *     on  — the consultation record shows one line under the header (a Ready
 *           pill, an Agreement chip and a Payment chip), and the card
 *           "AI triage notes" is called "AI briefing" on the consultation
 *           record and on the lead page.
 *   Read on every call, like CLIENT_IDS.
 *
 * And the switch for the Leads page "at a glance" work (2026-12-08):
 *
 *   LEADS_GLANCE = off | on   (anything else, or unset, is off)
 *     off — the Leads list and the lead page are exactly as before: a lead is
 *           URGENT on a removal order, a CBSA / IRCC letter or ANY deadline date.
 *     on  — the tighter urgent rule (services/leadUrgency): a removal order, a
 *           CBSA / IRCC letter, or a deadline from 14 days ago up to 30 days
 *           ahead (Toronto days) — for the pill, the "Urgent only" filter and
 *           the lead page's URGENT chip and banner; and the "at a glance"
 *           numbers above the Leads list (services/leadsGlanceService): GET
 *           /api/leads answers { leads, glance } instead of { leads }.
 *           Engine Controls shows one line saying the switch is on.
 *   Read on every call, like CLIENT_IDS.
 *
 * And the two switches for the Lead plan (Round 2, 2026-12-08):
 *
 *   LEAD_QUALIFY = off | panel | on   (anything else, or unset, is off)
 *     off   — the lead page and the Leads list are exactly as before.
 *     panel — Part A: the lead page shows the Lead plan box (urgency,
 *             readiness, next step, who does it, by when). The Leads list is
 *             not changed.
 *     on    — Part A, and Part B on the Leads list.
 *   LEAD_CLOSE = on | anything else (off) — closing a lead in the Lead plan.
 *     Counts only while LEAD_QUALIFY is on.
 *   Both do nothing at all while the Lead Board has no "Lead plan" column id
 *   in src/data/newLeadsBoard.json (services/leadPlanGate). Engine Controls
 *   shows one line while LEAD_QUALIFY is not off.
 *   Read on every call, like CLIENT_IDS.
 *
 * And the switch for the old never-invited leads on the Leads list (2026-12-14,
 * owner's option B — screen only, nothing is changed on any lead):
 *
 *   LEADS_OLDER_GROUP = off | on   (anything else, or unset, is off)
 *     off — every page, answer, export and email exactly as before.
 *     on  — only while LEAD_QUALIFY=on (and the Lead plan column is made):
 *           on the Leads list the leads that leadPlanRules.oldUntouched picks
 *           (received before TRIAGE_FROM_DAY, 1 Dec 2026, never invited, an
 *           empty Lead plan cell — the rule that already keeps them off Needs
 *           triage) are shown in their own group "Older, never invited",
 *           directly under the New group, closed until opened. The rows of GET
 *           /api/leads carry older: true for them. Card numbers, the at-a-glance
 *           boxes, the filters and each lead's category are unchanged; nothing
 *           is written to Monday. Engine Controls shows one line while it is on.
 *   Read on every call, like CLIENT_IDS.
 *
 * And three switches on the shared Monday caller (ops-admin workspace plan
 * v2, step 1, 2026-12-11). They live with the code they switch — read there,
 * not here — and all three are read on every call:
 *
 *   MONDAY_CALL_METER = off | count   (anything else, or unset, is off)
 *     off   — nothing at all happens (services/mondayCallMeter.js).
 *     count — every Monday call attempt is counted per Monday day, per job
 *             or route, per outcome; numbers and labels only, kept in
 *             "TDOT System/monday-call-meter.json". Named admins read them at
 *             /admin/monday-calls (404 while off).
 *   MONDAY_RETRY_FIX = off | on   (anything else, or unset, is off)
 *     on — an error that cannot succeed is not sent to Monday again; a
 *          "daily limit exceeded" never is (services/mondayApi.js).
 *   MONDAY_API_VERSION = unset | YYYY-MM
 *     set — the shared caller sends "API-Version: <value>"; unset, empty or
 *           not a YYYY-MM = no header, as before (services/mondayApi.js).
 *
 * And the trims of the app's own background reading (plan v2, step 2) — one
 * switch per trim, read at every run, off = exactly as before:
 *
 *   MONDAY_TRIM_STATUS_SYNC = off | on   (anything else, or unset, is off)
 *     on — the 15-minute retainer status sync lists the Lead Board 500 rows a
 *          page with only the 6 lead columns it reads, and reads the case rows
 *          100 ids a call (a failed call is re-read as the two 50-id calls of
 *          before). Same repairs, same result — fewer calls
 *          (services/retainerStatusReconciler.js).
 *   MONDAY_TRIM_LEADS_WARM = off | on   (anything else, or unset, is off)
 *     on — a scheduler job's read of the shared Lead Board copy (the Not
 *          Wanted sweep, the consultation copy, the booking reminders, the
 *          needs-attention check, the Otter reader…) no longer counts as
 *          someone looking, so the 3-minute warm-up stops re-reading all
 *          night. Each job still gets data at most 3 minutes old (it waits
 *          for a read when the copy is older). People's views are as before
 *          (services/leadSnapshot.js).
 *   MONDAY_TRIM_NEEDS_ATTENTION = off | on   (anything else, or unset, is off)
 *     on — the daily "Needs attention" check reads the Cases board 100 rows a
 *          page (not 25) and asks its per-case questions (checklist there?
 *          family members, checklist member types, newest checklist row,
 *          balance owed) 25 cases to a request. A request that fails, or a
 *          case it did not answer, is asked again on its own as before. Same
 *          list, same "could not be checked" lines, in far fewer calls (about
 *          565 a run before) (services/needsAttentionService.js). Read once
 *          at the start of each check.
 *   MONDAY_TRIM_READINESS = off | on   (anything else, or unset, is off)
 *     on — the daily readiness check takes the cases 25 at a time (same
 *          order): one request reads the document checklists of the 25,
 *          one reads the four current document numbers of its later-stage
 *          cases, and a Template board item already read that run is not
 *          read again. A request that fails, or a case it did not answer,
 *          is read on its own as before (one log line a run). Same writes,
 *          same stage gates, same lines — in far fewer calls (about 1,100 a
 *          run before) (services/caseReadinessService.js). Read once at the
 *          start of each run; the other callers (uploads, reviews, the
 *          admin numbers refresh) read as before.
 *
 * And one kill switch that is ON unless turned off (Faran chose A, 2026-12-14):
 *
 *   SUBTYPE_CHANGE_NOTE = on | off   (unset or anything but 0 / off / false / no is on)
 *     on  — when the Case Sub Type really changes on a case whose document
 *           checklist is already built for ANOTHER Sub Type, one note goes on
 *           the Client Master item telling staff to set Re-seed Checklist to
 *           Run (services/subtypeChangeNoteService.js). Nothing else is
 *           written; nothing changes for the client.
 *     off — no note and no extra Monday read: exactly as before.
 *
 * And one three-way switch (Gauri's list of what must be done before a
 * consultation; Faran's answers 2026-12-14). Default OFF:
 *
 *   CONSULT_AUTO_CANCEL = off | report | on   (anything else, or unset, is off)
 *     off    — nothing: the 15-minute job returns at once (no read, no write,
 *              no Monday call), no line on Engine Controls, no admin route.
 *     report — a test run: reads only. It lists who WOULD get the warning
 *              email and who WOULD be cancelled, and why. Nothing is emailed,
 *              cancelled or changed.
 *     on     — a client who booked and paid on the booking page and has not
 *              filled in the pre-consultation form or signed the consultation
 *              agreement gets ONE warning email about 48 hours before, and
 *              the consultation is cancelled 24 hours before if it is still
 *              not done (services/consultAutoCancelRules.js has the rules).
 *              "on" still only reports until ALL of these are true: the two
 *              email texts are approved in the code (WARN_TEXT_APPROVED /
 *              CANCEL_TEXT_APPROVED), the "Cancel reason" column is made on
 *              the Lead Board (scripts/add-cancel-reason-column.js), and
 *              Direct consultation is switched on for somebody (that is how
 *              staff book a cancelled client again).
 */

const on = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());

/** 'off' | 'report' | 'on' — the CLIENT_IDS switch; anything else is off. */
function clientIdsMode() {
  const v = String(process.env.CLIENT_IDS == null ? '' : process.env.CLIENT_IDS).trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'report' ? 'report' : 'off';
}

/** 'off' | 'report' | 'on' — the CONSULT_AUTO_CANCEL switch; anything else is off. */
function consultAutoCancelMode() {
  const v = String(process.env.CONSULT_AUTO_CANCEL == null ? '' : process.env.CONSULT_AUTO_CANCEL).trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'report' ? 'report' : 'off';
}

/** 'off' | 'on' — the STAGE_EDIT switch; anything else is off. */
function stageEditMode() {
  const v = String(process.env.STAGE_EDIT == null ? '' : process.env.STAGE_EDIT).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'off' | 'on' — the DATE_STAMPS_TORONTO switch; anything else is off. */
function dateStampsTorontoMode() {
  const v = String(process.env.DATE_STAMPS_TORONTO == null ? '' : process.env.DATE_STAMPS_TORONTO).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'off' | 'on' — the CONSULT_STATUS_EDIT switch ("✎ Edit" on the consultation record's Case status card); anything else is off. */
function consultStatusEditMode() {
  const v = String(process.env.CONSULT_STATUS_EDIT == null ? '' : process.env.CONSULT_STATUS_EDIT).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'off' | 'on' — the CONSULT_CHECKLIST switch; anything else is off. */
function consultChecklistMode() {
  const v = String(process.env.CONSULT_CHECKLIST == null ? '' : process.env.CONSULT_CHECKLIST).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'off' | 'on' — the LEADS_GLANCE switch; anything else is off. */
function leadsGlanceMode() {
  const v = String(process.env.LEADS_GLANCE == null ? '' : process.env.LEADS_GLANCE).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'off' | 'panel' | 'on' — the LEAD_QUALIFY switch; anything else is off. */
function leadQualifyMode() {
  const v = String(process.env.LEAD_QUALIFY == null ? '' : process.env.LEAD_QUALIFY).trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'panel' ? 'panel' : 'off';
}

/** The LEAD_CLOSE switch: true only with LEAD_QUALIFY=on and LEAD_CLOSE 1 / true / on / yes. */
function leadCloseEnabled() {
  return leadQualifyMode() === 'on' && on(process.env.LEAD_CLOSE);
}

/** 'off' | 'on' — the LEADS_OLDER_GROUP switch (2026-12-14); anything else is off. */
function leadsOlderGroupMode() {
  const v = String(process.env.LEADS_OLDER_GROUP == null ? '' : process.env.LEADS_OLDER_GROUP).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** The SUBTYPE_CHANGE_NOTE kill switch (2026-12-14): ON unless 0 / off / false / no. */
function subtypeChangeNoteOn() {
  return !/^(0|off|false|no)$/i.test(String(process.env.SUBTYPE_CHANGE_NOTE == null ? '' : process.env.SUBTYPE_CHANGE_NOTE).trim());
}

/** 'off' | 'on' — the BOOKING_REMINDER_3 switch (PB4-Q7 = B, 2026-12-09); anything else is off. */
function bookingReminder3Mode() {
  const v = String(process.env.BOOKING_REMINDER_3 == null ? '' : process.env.BOOKING_REMINDER_3).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

/** 'YYYY-MM-DD' when v is a real calendar day; '' otherwise (the same check as leadPlanRules.realDay — features.js
 *  requires no service). */
function realCalendarDay(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v == null ? '' : v));
  if (!m) return '';
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.getUTCFullYear() === Number(m[1]) && t.getUTCMonth() === Number(m[2]) - 1 && t.getUTCDate() === Number(m[3]) ? m[0] : '';
}

/** The first Toronto day whose invite rounds get the 3rd reminder ('' = not set or not a day → the 3rd reminder is off).
 *  Lenient: trimmed, and 'YYYY-MM-DDT…' keeps its first 10 characters. */
function bookingReminder3From() {
  const v = String(process.env.BOOKING_REMINDER_3_FROM == null ? '' : process.env.BOOKING_REMINDER_3_FROM).trim().slice(0, 10);
  return realCalendarDay(v) ? v : '';
}

/**
 * 'off' | 'preview' | 'on' — the LEADS_NEW_LOOK switch (the new Leads page, 2026-12-19). Unset or any other word is off.
 * Read on every call. Works only while LEAD_QUALIFY=on and the Lead plan column is made (services/leadsNewLook.ready()).
 * LEADS_NEW_LOOK_VIEWERS: the Monday sign-in emails that see the page in preview (a list, not a second switch).
 */
function leadsNewLookMode() {
  const v = String(process.env.LEADS_NEW_LOOK == null ? '' : process.env.LEADS_NEW_LOOK).trim().toLowerCase();
  return v === 'on' ? 'on' : v === 'preview' ? 'preview' : 'off';
}

/**
 * 'off' | 'on' — the SYSTEM_PAGE switch (the read-only System page, owner 2026-12-22 "approve all ★"). Unset or any
 * other word is off. Read on every call. Off: /admin/system answers "not found" and the new Leads page's Settings
 * item links to Engine Controls as before. On: the page answers for NAMED admins only and Settings links to it.
 */
function systemPageMode() {
  const v = String(process.env.SYSTEM_PAGE == null ? '' : process.env.SYSTEM_PAGE).trim().toLowerCase();
  return v === 'on' ? 'on' : 'off';
}

module.exports = {
  // Default ON (user decision 2026-08-04: accounts accrete from future
  // applications; no backfill). Set CLIENT_ACCOUNTS_ENABLED=false to kill.
  clientAccountsEnabled:  process.env.CLIENT_ACCOUNTS_ENABLED === undefined
    ? true
    : on(process.env.CLIENT_ACCOUNTS_ENABLED),
  // Default ON (user approved the flip 2026-08-04 after the flag-off deploy):
  // a returning client's new application creates a NEW case instead of
  // overwriting their old one. CLIENT_MULTI_CASE_ENABLED=false to kill.
  clientMultiCaseEnabled: process.env.CLIENT_MULTI_CASE_ENABLED === undefined
    ? true
    : on(process.env.CLIENT_MULTI_CASE_ENABLED),
  // Client IDs (2026-11-25). Default OFF.
  clientIdsMode,
  /** 'on': new people get a number and the healer writes. */
  clientIdsOn:     () => clientIdsMode() === 'on',
  /** 'report' or 'on': the healer / audit work out what to do ('report' only logs it). */
  clientIdsActive: () => clientIdsMode() !== 'off',
  // Automatic cancel of consultations that are not ready (2026-12-14). Default OFF. Read on every call.
  consultAutoCancelMode,
  /** 'on': the switch itself (the service still only reports until the texts, the column and the rebook way are there). */
  consultAutoCancelOn:     () => consultAutoCancelMode() === 'on',
  /** 'report' or 'on': the job runs and the admin routes answer. */
  consultAutoCancelActive: () => consultAutoCancelMode() !== 'off',
  // Change the Case Stage from the Client Master page (2026-11-26). Default OFF.
  stageEditMode,
  stageEditOn: () => stageEditMode() === 'on',
  // The Toronto day on the four retainer / agreement date stamps — and on the printed
  // agreement date, the case's payment date at Paid, every "today" written to a case's
  // Stage Start Date and the countersign days (2026-12-05; the list is on stampDay in
  // utils/torontoTime). Default OFF.
  dateStampsTorontoMode,
  dateStampsTorontoOn: () => dateStampsTorontoMode() === 'on',
  // The checklist line on the consultation record, and the name "AI briefing" (2026-12-06). Default OFF.
  consultChecklistMode,
  consultStatusEditMode,
  consultStatusEditOn: () => consultStatusEditMode() === 'on',
  consultChecklistOn: () => consultChecklistMode() === 'on',
  // The Leads page "at a glance" work: the tighter urgent rule and the numbers above the list (2026-12-08). Default OFF.
  leadsGlanceMode,
  leadsGlanceOn: () => leadsGlanceMode() === 'on',
  // The Lead plan (Round 2, 2026-12-08). Default OFF. Inert without the column id: ask services/leadPlanGate.
  leadQualifyMode,
  leadCloseEnabled,
  // The 3rd booking reminder (PB4-Q7 = B, 2026-12-09). Default OFF; also off without a real start day.
  // Read by nobody yet (step 9 of Round 2 Part B).
  bookingReminder3Mode,
  bookingReminder3From,
  bookingReminder3On: () => bookingReminder3Mode() === 'on' && !!bookingReminder3From(),
  // The old never-invited leads in their own closed group on the Leads list (2026-12-14). Default OFF. Counts only with
  // LEAD_QUALIFY=on: ask services/leadPlanGate.olderGroupOn().
  leadsOlderGroupMode,
  leadsOlderGroupOn: () => leadsOlderGroupMode() === 'on',
  // The note on a Case Sub Type change after the checklist was built (2026-SOWP-025, Faran chose A 2026-12-14).
  // Default ON; SUBTYPE_CHANGE_NOTE=off turns it off.
  subtypeChangeNoteOn,
  // The new Leads page (2026-12-19). Default OFF. Ask services/leadsNewLook, never this alone.
  leadsNewLookMode,
  // The read-only System page (2026-12-22). Default OFF.
  systemPageMode,
  systemPageOn: () => systemPageMode() === 'on',
};
