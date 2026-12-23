'use strict';

/**
 * "Needs attention" — the list at the top of the Summary page: every case a
 * person has to act on because a step was missed (2026-10-01, after the scan of
 * 106 paused cases found 62 stuck on a missed step nobody saw).
 *
 * What it finds, per case on the Cases board (TEST rows left out):
 *   - a case number on two cases, or no case number;
 *   - a leftover test folder carrying the case's number, or two folders for one case;
 *   - a staff note saying the payment came in while Payment Status is not "Paid";
 *   - a client record (Lead Board) with a Retainer Paid date but no Retainer Signed
 *     date (2026-11-10) — read from the shared lead list, never its own board read;
 *   - a client whose outcome is Follow-Up and whose follow-up date has passed — and, while
 *     "Follow-Up needs a date" is switched on, one with no follow-up date at all (2026-11-23);
 *     from the same shared lead list, and shown to EVERY signed-in staff member (CLIENT_KINDS);
 *   - paid, but no document checklist (Sub Type needed, set-up failed, onboarding
 *     on hold, or simply never started);
 *   - the app's own warning notes that nothing has answered yet (intake email
 *     not confirmed, sponsor email not sent, payment flagged, nobody assigned…).
 *
 * Every rule checks that the problem STILL holds (the board, the document
 * checklist, OneDrive, or a later note that settles it) — an old warning on a
 * case that was fixed never shows.
 *
 * READ-ONLY on every board and folder, with one exception: "Mark handled" posts
 * a note on the case. That note is the record — the next check reads it and
 * leaves the item off the list until the problem itself changes (a new warning,
 * a new duplicate row, a new folder gives a new item).
 *
 * The list is worked out at 07:00 Toronto every day (scheduler) and on "Check
 * now"; it is kept in memory, and a restart works it out again on the next view.
 */

const crypto = require('crypto');
const mondayApi = require('./mondayApi');
const { clientMasterBoardId, executionBoardId } = require('../../config/monday');
const caseAccess = require('./caseAccessService');
const { torontoTime, torontoYear } = require('../utils/torontoTime');
const outcomes = require('../../config/outcomes');   // the outcome Follow-Up (and the old label that reads as it); the switch "Follow-Up needs a date"

// ─── Columns (Cases board) ───────────────────────────────────────────────────
const COL = {
  ref:            'text_mm142s49',
  caseType:       'dropdown_mm0xd1qn',
  subType:        'dropdown_mm0x4t91',
  stage:          'color_mm0x8faa',
  payment:        'color_mm0x9fnn',
  paidDate:       'date_mm0xgk76',
  manager:        'multiple_person_mm0xhmgk',
  submissionTeam: 'multiple_person_mm2nhsx1',
  deadlineType:   'color_mm6w7cdd',   // the client's deadline (2026-11-05): Deadline / Imaginary
  actualDeadline: 'date_mm33sj6t',    // …its date (the document reminders' "deadline close" rule)
  docUploaded:    'numeric_mm2njqk1', // Documents Uploaded % — the automatic reminder's 50 % line
  lastActivity:   'date_mm1amqyr',    // Last Client Activity (uploads only)
  promised:       'date_mm3t66pa',    // an imaginary deadline's promised submission date (blank = not set, review 2026-11-07 [3])
  qStatus:        'color_mm0x9s08',   // questionnaire status — Done = submitted (a final sent for the questionnaire alone is judged on it); read only
};
// Cases opened from this day on are expected to carry a deadline (the question is asked at retain since then).
const DEADLINE_SINCE = Date.parse(process.env.DEADLINE_ASKED_SINCE || '2026-11-07T05:00:00Z');   // 2026-11-07 00:00 Toronto (EST)
const FETCH_COLS = [...new Set([...Object.values(COL), ...caseAccess.PEOPLE_COLUMNS])];
const EXEC_REF_COL = 'text_mm0z2cck';            // Documents board: the case reference
// Board groups that are not live cases — the one list shared with the document
// reminders (src/utils/caseGroups.js), so both ignore the same rows.
const { TEST_GROUP_ID, NOT_CASE_GROUPS, isTestGroup } = require('../utils/caseGroups');
// The document reminders' record on a case (block 2): the claim / failure notes and their hidden markers.
const docReminders = require('./docReminderService');
// The Reminder Templates board's state (block 2, §3b): a row the reminders could not use is listed here (review 2026-11-07 [23]).
const reminderTemplates = require('./docReminderTemplates');
// A case type whose documents are collected outside the app (H & C, Faran 2026-12-24): no checklist,
// no Doc Uploaded %, no document reminders — so nothing document-related is ever listed for it.
const { isDocsOutsideApp } = require('../../config/caseTypes');
// Clients retained before the app ran (staff-managed): only the case-number and
// folder checks apply — the app never set them up, so "no checklist", "no case
// number" or "payment not marked" says nothing about them.
const LEGACY_GROUPS = [{ id: 'group_mm3t4kda', title: /before may 2026/i }];   // Retainers before May 2026
const inGroups = (c, list) => list.some((g) => c.groupId === g.id || g.title.test(c.groupTitle || ''));
// A Case Sub Type that says the family comes along ("CEC Accompanying Spouse &
// Child") — not "Non-Accompanying Spouse". The checklist and questionnaire are
// built per family member, so such a case with no spouse/child on the Family
// Members board covers the main applicant only (2026-10-07, 2026-CEC-EE-070).
const ACCOMPANYING_RE = /\baccompanying\b/i, NON_ACCOMPANYING_RE = /\bnon[\s-]?accompanying\b/i;   // "Non Accompanying Spouse" (space) on the board
const saysAccompanying = (subType) => ACCOMPANYING_RE.test(String(subType || '')) && !NON_ACCOMPANYING_RE.test(String(subType || ''));
const ACCOMPANYING_TYPES = ['Spouse', 'Dependent Child'];
// A checklist row's / questionnaire member's type, normalised the way the
// client's document list matches them (documentFormService.normApplicantType):
// "Spouse / Common-Law Partner" → spouse, "Dependent Child 2" → dependent child.
// Exact — "Non Accompanying Spouse", "Worker Spouse" and "Sponsor" are not the
// accompanying family.
const normMemberType = (t) => String(t || '').toLowerCase().replace(/\s*\/.*$/, '').replace(/\s+\d+$/, '').trim();
const isAccompanyingType = (t) => ['spouse', 'common-law partner', 'dependent child'].includes(normMemberType(t));
const NOTES_LIMIT = 50;                          // notes read per case (newest first)
const DEEP_NOTES_LIMIT = 200;                    // for a case whose window may hide a "handled" note
const LEAD_NOTES_PARALLEL = 3;                   // the notes of the listed client records: this many queries (10 records each) at a time

const DCS = 'Document Collection Started';
// Before onboarding: a paid case here should get its checklist at DCS.
const BEFORE_DOCS = ['', 'Not Started', 'Pre-Onboarding', 'Retainer Confirmed', DCS];
// Finished cases: nothing on them is "stuck" any more (folder and number problems still count).
const CLOSED_STAGES = ['Application Submitted', 'Submitted', 'Approved', 'Refused', 'Closed',
  'Withdrawn', 'Cancelled', 'Archived', 'Task Done'];
// A part-paid milestone is collected before submission (team rule, 2026-10-13: a
// part-payment on milestone 1 starts the case). From Submission Preparation on, any
// balance still owed is listed — on a submitted case too, until it is paid. The
// board's own labels (census 2026-10-12): an LMIA case goes to "LMIA Submitted"; a
// submitted case can move on to "ADR" or "Reconsideration". ("Submitted" kept as an alias.)
const BALANCE_STAGES = ['Submission Preparation', 'Submission Ready', 'Application Submitted', 'LMIA Submitted', 'ADR', 'Reconsideration', 'Submitted'];
const needsBalanceCheck = (c) => !isTestCase(c) && BALANCE_STAGES.includes(c.stage);

const GRACE_NEW_CASE_MS = 30 * 60 * 1000;        // a brand-new case is still being set up
const GRACE_NO_TYPE_MS = 2 * 24 * 3600 * 1000;   // a case without a type yet, before it counts
const GRACE_SETUP_MS = 2 * 3600 * 1000;          // paid just now: the checklist is being built
const GRACE_PAID_DAY_MS = 24 * 3600 * 1000;      // the payment date column holds a DAY (read as its midday), not a time
// A walk-in often pays at the desk before signing, and a part-payment can land first (the app
// then holds the case start until the signature is in): that in-between is normal for a couple
// of days. Counted in WORKING days (Mon–Fri) on the Toronto calendar, so a Friday payment with a
// Monday signing is never listed over the weekend or before the office opens (review 2026-11-10):
// the item appears on the morning after two full working days have passed since the paid day.
const PAID_UNSIGNED_WORKING_DAYS = 2;
/** The last day ('YYYY-MM-DD') a paid-but-unsigned record is still left alone, from its paid day. PURE. */
function paidUnsignedGraceEnd(paidDay) {
  let d = Date.parse(`${paidDay}T12:00:00Z`), left = PAID_UNSIGNED_WORKING_DAYS;
  while (left > 0) { d += 24 * 3600 * 1000; const wd = new Date(d).getUTCDay(); if (wd !== 0 && wd !== 6) left--; }
  return new Date(d).toISOString().slice(0, 10);
}
const GRACE_RETRY_MS = 10 * 60 * 1000;           // the sponsor send retries by itself in ~90 s
const SAME_RUN_MS = 5 * 60 * 1000;               // notes this close after a warning are from the same checklist run

// ─── The groups, in the order the page shows them ────────────────────────────
// severity: high = a client is (or will be) affected; medium = a step is waiting
// on staff; low = worth a look.
const KINDS = {
  'ref-duplicate': { order: 10, severity: 'high',   label: 'Case number on two cases' },
  'ref-missing':   { order: 11, severity: 'high',   label: 'No case number' },
  'folder-test':   { order: 20, severity: 'high',   label: 'A leftover test folder has this case number' },
  'payment-noted': { order: 30, severity: 'high',   label: 'Payment noted, but not marked Paid' },
  'balance-owed':  { order: 31, severity: 'high',   label: 'Balance owed before submission' },
  'paid-not-signed': { order: 32, severity: 'high', label: 'Paid, but no signed date on the client\'s record' },   // a Lead Board row (2026-11-10)
  'subtype':       { order: 40, severity: 'high',   label: 'Case Sub Type needed for the checklist' },
  'no-checklist':  { order: 41, severity: 'high',   label: 'Paid, but no document checklist' },
  'not-started':   { order: 42, severity: 'high',   label: 'Signed and paid, but onboarding did not start' },
  'family-missing':{ order: 43, severity: 'high',   label: 'Accompanying family not recorded' },
  'sv-second-parent':{ order: 44, severity: 'high', label: 'Super Visa: second parent not on the case' },
  // Document reminders (block 2, 2026-11-06): what the automatic email leaves to a person.
  'deadline-close-under-50': { order: 45, severity: 'high', label: 'Deadline close, documents under 50 %' },
  'final-last-day-passed':   { order: 46, severity: 'high', label: 'Final reminder: last day passed, nothing uploaded since' },
  'dcs-no-checklist-rows':   { order: 47, severity: 'high', label: 'Collecting documents, but no checklist rows' },
  'on-hold':       { order: 50, severity: 'medium', label: 'Paid, onboarding waiting for signatures' },
  'intake-email':  { order: 60, severity: 'medium', label: '"Your case is ready" email not confirmed' },
  'sponsor-email': { order: 61, severity: 'medium', label: 'Sponsor email not sent' },
  'payment-flag':  { order: 62, severity: 'medium', label: 'Payment flagged for an admin' },
  'assign':        { order: 63, severity: 'medium', label: 'Ready for the next step, nobody assigned' },
  'no-deadline':   { order: 64, severity: 'medium', label: 'Deadline not set (real or imaginary)' },
  'auto-reminder-failed': { order: 65, severity: 'medium', label: 'Automatic document reminder did not go out' },
  'reminder-template-invalid': { order: 66, severity: 'medium', label: 'Reminder template on the Monday board cannot be used' },   // not a case: admins / everyone-sees-all viewers
  'folder-split':  { order: 70, severity: 'medium', label: 'Two folders for one case' },
  'other-warning': { order: 80, severity: 'low',    label: 'Other app warnings' },
};

// ─── Lines about a CLIENT RECORD that every signed-in staff member sees ──────
// Follow-up dates (Gauri's answer H4, 2026-11-23: the consultant sets the date, the person doing retainers
// calls on that day). The owner's decision: ALL staff see these lines, not only admins — so they are their
// own table, and this table IS the rule: a kind listed here (and no other kind) is shown to a viewer who is
// limited to their own cases. Such an item is about a client record (a Lead Board row), never a case row, and
// carries the client's name and the date only — no case, no stage, no payment, nothing else of the record.
// Kept apart from KINDS on purpose: every KINDS label is pinned to an entry in the staff guide
// (test/needsAttention.test.js); the guide gets these two with its next rebuild.
const CLIENT_KINDS = {
  'followup-due':     { order: 67, severity: 'medium', label: 'Follow-up date passed' },
  'followup-no-date': { order: 68, severity: 'medium', label: 'Follow-Up with no follow-up date' },   // listed only while FOLLOWUP_DATE_REQUIRED is on
};
// ─── Lines about the Client IDs (2026-11-25) — from the hourly Client ID check ──
// About a client record on the Clients board (or a case not joined to one): admins and staff who see every
// case only (they name other clients). Never joined or renumbered by the app — a person decides. "Mark handled"
// leaves its note on the client record (or the case). Only while CLIENT_IDS is report or on. Kept apart from
// KINDS like CLIENT_KINDS: the staff guide gets these with its Client ID line (build step 9).
const CLIENT_ID_KINDS = {
  'client-id-twins': { order: 90, severity: 'medium', label: 'Same person twice on the Clients board' },
  'client-id-bad':   { order: 91, severity: 'medium', label: 'Client ID that needs checking' },
  'client-id-case':  { order: 92, severity: 'medium', label: 'Case not joined to a client record' },
};
// ─── Lines about a CANCELLED consultation (2026-12-14) ───────────────────────
// A consultation that was cancelled because the client was not ready 24 hours before (the automatic
// cancel, services/consultAutoCancelRules), or whose Booking Status staff set to "Cancelled" by hand.
// Each is about a client record (a Lead Board row, never a case row): admins and staff who see every
// case; "Mark handled" leaves its note on the client's record. `adminOnly` = admins only (the test-run
// lines: no staff member should act on "would be cancelled"). Kept apart from KINDS like the tables
// above: the staff guide gets these labels before the automatic cancel is switched on.
//   consult-cancelled       worked out from Booking Status alone — NOT behind the switch
//   the other three         come from the automatic cancel's own run (only while that is report or on)
const CONSULT_CANCEL_KINDS = {
  'consult-cancelled':      { order: 69,   severity: 'high',   label: 'Consultation cancelled — decide refund or rebook' },
  'consult-cancel-stopped': { order: 69.5, severity: 'high',   label: 'Automatic cancel — check by hand' },
  'consult-cancel-due':     { order: 69.7, severity: 'medium', label: 'Consultation will be cancelled soon — the client is not ready' },
  'consult-cancel-report':  { order: 93,   severity: 'low',    label: 'Automatic cancel, test run: what it would do', adminOnly: true },
};
// ─── Pay-with-agreement (switch PAYMENT_REQUEST_AT_SEND, 2026-12-16, decision D4) ─────────
// The first payment email went out with the agreement, the client has not paid or signed, and the outcome is
// no longer Retain: a person tells the client not to pay (or sets Retain again). About a client record (a Lead
// Board row): admins and staff who see every case. Listed only while the switch is on. Kept apart from KINDS like
// the tables above: the staff guide gets this label before the switch is turned on.
const PAY_AT_SEND_KINDS = {
  'pay-out-not-retain': { order: 33, severity: 'high', label: require('./payAtSendTexts').NA_OUT_NOT_RETAIN_LABEL },
};
const kindInfo = (kind) => KINDS[kind] || CLIENT_KINDS[kind] || CLIENT_ID_KINDS[kind] || CONSULT_CANCEL_KINDS[kind] || PAY_AT_SEND_KINDS[kind] || null;
/** An item every signed-in staff member sees (a CLIENT_KINDS item about a client record — it has no case row). */
const isForAllStaff = (entry) => !!(entry && CLIENT_KINDS[entry.kind] && !entry.rows.length);
/** Admins, the team key, and staff who see every case. */
const seesEveryCase = (viewer) => !!(viewer && (viewer.isAdmin || viewer.scope === 'all'));
/**
 * "What to do" on a follow-up line for a viewer who CANNOT open the client's record. The record page
 * (/admin/consultation/…) opens with the team key only, so a Monday sign-in alone — limited to their own
 * cases or not — would be sent to the sign-in page by the link, and told to change a date on a page they
 * cannot reach (review 2026-11-23). They get no link and these words; the name and the date stay.
 */
function followUpTodoWithoutRecord(entry) {
  const who = s(entry.client) || 'the client';
  const then = 'on the client\'s record; the line leaves this list at the next check after that (07:00, or Check now).';
  return entry.kind === 'followup-no-date'
    ? `Tell the person who does the retainers, or the consultant. They choose the day to call ${who} back, or change the outcome, ${then}`
    : `Tell the person who does the retainers. They call ${who} back, then set a new follow-up date or change the outcome ${then}`;
}

// ─── The notes it reads (Monday text_body: tags stripped) ────────────────────
// Matched on the stable bold heads the services write, never on whole sentences.
const NOTE = {
  importedHistory:  /Conversation history imported from the lead record/i,
  handled:          /Marked as handled\b[\s\S]*?\b(NA-[0-9a-f]{10})\b/i,
  // the document checklist and onboarding
  seedFailed:       /Document checklist auto-seed FAILED/i,
  subtypeMissing:   /Document checklist NOT created yet\s*\W+\s*Case Sub Type required/i,
  subtypeWrong:     /Document checklist NOT created\s*\W+\s*the Case Sub Type doesn.t match/i,
  reseedFailed:     /Re-seed failed:/i,
  checklistOk:      /Document checklist created\b|Checklist re-seed complete/i,
  stateUnreadable:  /Payment recorded, but the case state could not be read/i,
  hold:             /Payment marked, but onboarding is on hold|Onboarding deferred:\s*missing\b/i,
  paymentUnverified:/Onboarding NOT started:\s*the payment status could not be verified/i,
  paidPastDocs:     /Payment marked while the case is at/i,          // retainerService stage guard (2026-10-02)
  started:          /Onboarding started automatically/i,
  actionReport:     /Fully signed and paid, but onboarding did not start automatically/i,
  finalReport:      /Held onboarding not restarted automatically/i,
  // the client's intake email
  unconfirmed:      /automatic onboarding may not have finished/i,
  intakeFailed:     /The client.s intake email did not go out/i,
  intakeSent:       /Intake email sent\b|Intake email resent\b|Portal access email re-sent|Portal link email re-sent/i,
  // sponsor
  sponsorNotSent:   /Sponsor portal email (?:not sent automatically|could not be sent)/i,
  sponsorSent:      /Sponsor portal email (?:sent|re-sent) (?:by|automatically)\b/i,
  // payment corrections
  paymentFlagged:   /Payment flagged as recorded in error/i,
  undoAlarm:        /Undo raced with onboarding|Undo incomplete/i,
  paymentRemoved:   /Payment record removed|Retainer Paid date removed/i,
  // stage gates
  readyInternal:    /Case Ready for Internal Review/i,
  readySubmission:  /Case Ready for Submission Preparation/i,
  // other warnings
  familyNotCovered: /Family members not covered by this checklist/i,
  workFoldersFailed:/Could not create the working folders?\b/i,
  renameFailed:     /Could not rename this client.s OneDrive intake folder/i,
  filesMoved:       /Files (?:moved|copied) into this client.s own folder/i,
  filesNotCopied:   /file\(s\) could NOT be (?:moved|copied)/i,
  recordUnreachable:/could not be (?:saved to|checked against) the record of numbers already used/i,
  assignedUnchecked:/was assigned while OneDrive could not be checked/i,
};
// A STAFF note saying the client paid ("Payment Received @Kamalpreet…").
const PAID_NOTE = /payment (?:has been |was |is )?received|received (?:the )?payment|paid in full|e-?transfer received|payment (?:is )?done|has paid|payment confirmed|client paid/i;
const NEGATED_BEFORE = /\b(?:no|not|never|awaiting|waiting|pending|yet|without)\b/i;
// A note a person typed (the app's notes all open with a symbol; the cockpit
// prefixes "[Name]").
const STAFF_NOTE_START = /^[\s"'(\[]*[A-Za-z0-9@]/;

const s = (v) => String(v == null ? '' : v).trim();
const norm = (v) => s(v).toLowerCase().replace(/\s+/g, ' ');
const tms = (iso) => { const t = Date.parse(s(iso)); return Number.isFinite(t) ? t : 0; };
const iso = (ms) => (ms ? new Date(ms).toISOString() : '');
const oneLine = (t, max = 140) => { const x = s(t).replace(/\s+/g, ' '); return x.length > max ? `${x.slice(0, max - 1).trimEnd()}…` : x; };
// "12 Sep" (with the year when it is not this year).
const dateWord = (ms) => {
  if (!ms) return '';
  const full = torontoTime(ms).replace(/,.*$/, '');                 // "12 Sep 2026"
  return full.endsWith(` ${torontoYear(io.now())}`) ? full.replace(/ \d{4}$/, '') : full;   // this year in TORONTO (on 31 Dec evening the UTC year is already the next one)
};
const keyOf = (fingerprint) => `NA-${crypto.createHash('sha1').update(fingerprint).digest('hex').slice(0, 10)}`;
const isClosed = (c) => CLOSED_STAGES.includes(c.stage);
const TEST_NAME_RE = /\btest client\b|\be2e\b/i;           // the office's own test records, by name
const isTestCase = (c) => inGroups(c, NOT_CASE_GROUPS) || TEST_NAME_RE.test(c.name);
const isLegacy = (c) => inGroups(c, LEGACY_GROUPS);
const isPaid = (c) => c.payment === 'Paid';
// The document reminders' numbers: a stored Uploaded % ('' = never computed), Toronto days.
const pctOf = (v) => (s(v) === '' ? null : Number(s(v)));
const under50 = (v) => pctOf(v) != null && Number.isFinite(pctOf(v)) && pctOf(v) < 50;
const isDayText = (v) => /^\d{4}-\d{2}-\d{2}$/.test(s(v));
/** A typed deadline whose date is blank (review 2026-11-07 [3]): { tag, why, todo } or null. */
function deadlineBlank(c) {
  if (c.deadlineType === 'Deadline' && !isDayText(c.actualDeadline)) {
    return { tag: 'deadline-date-blank', why: 'Deadline Type is Deadline but the date is blank — set the Actual Deadline on the case.',
      todo: 'Open the client\'s record (Retainers → the client) and type the deadline date in the Deadline box; it lands on the case row too.' };
  }
  if (c.deadlineType === 'Imaginary' && !isDayText(c.promised)) {
    return { tag: 'promised-date-blank', why: 'Deadline Type is Imaginary but the promised submission date is blank — set the promised date on the case.',
      todo: 'Open the client\'s record (Retainers → the client) and type the promised submission date in the Deadline box; it lands on the case row too.' };
  }
  return null;
}
const torontoDayOf = (ms) => require('../utils/torontoTime').torontoDay(new Date(ms).toISOString());
const daysUntil = (day, today) => Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / (24 * 3600 * 1000));

/** The case's notes, newest first: [{ id, at, text }] (the imported lead history left out). */
function caseNotes(updates) {
  return (updates || [])
    .map((u) => ({ id: s(u.id), at: tms(u.created_at), text: s(u.text_body) }))
    .filter((n) => n.text && !NOTE.importedHistory.test(n.text))
    .sort((a, b) => b.at - a.at);
}
/** The newest note matching `re`, or null. */
const newest = (notes, re) => notes.find((n) => re.test(n.text)) || null;
/** Is there a note matching `re` posted after `ms`? */
const after = (notes, re, ms) => notes.some((n) => n.at > ms && re.test(n.text));

/** The newest staff note saying the payment came in, or null. */
function newestPaymentNote(notes) {
  for (const n of notes) {
    if (!STAFF_NOTE_START.test(n.text)) continue;
    const m = PAID_NOTE.exec(n.text);
    if (!m) continue;
    if (NEGATED_BEFORE.test(n.text.slice(Math.max(0, m.index - 25), m.index))) continue;   // "no payment received yet"
    return n;
  }
  return null;
}

/** "client signature and RCIC countersignature" from a hold note. */
function heldFor(text) {
  const m = /missing:?\s+(.+?)\.(?:\s|$)/i.exec(s(text));
  return m ? m[1].trim() : '';
}

function todoForHold(missing) {
  const m = s(missing).toLowerCase();
  const steps = [];
  if (/client signature/.test(m)) steps.push('remind the client to sign the retainer agreement');
  if (/countersign/.test(m)) steps.push('the consultant countersigns it (Retainers & follow-ups page → open the client → Sign retainer as consultant; a retained client: case page → Open consultation view)');
  if (!steps.length) return 'Onboarding starts by itself once the agreement is fully signed and paid. If it already is, tell an admin.';
  const joined = steps.join(', and ');
  return `${joined[0].toUpperCase()}${joined.slice(1)}. Onboarding then starts by itself.`;
}

function todoForActionReport(text) {
  const t = s(text);
  if (/the Case Stage is/i.test(t)) return 'Set the Case Stage to Document Collection Started — the intake email, checklist and questionnaire then start by themselves.';
  if (/no Case Reference/i.test(t)) return 'Set the Primary Case Type — the case number is given and onboarding then starts by itself.';
  if (/no Client Email/i.test(t)) return "Add the client's email on the case — onboarding then starts by itself.";
  if (/switched off/i.test(t)) return 'Set the Case Stage to Pre-Onboarding and then back to Document Collection Started. Please don\'t switch the Payment Status off and on.';
  return 'Read the app\'s note on the case in Monday, or tell an admin.';
}

/**
 * PURE — every problem on the board, before "handled" notes are applied.
 *
 * @param {object}   p
 * @param {object[]} p.cases         parsed Cases rows (see parseCase)
 * @param {Map<string, boolean|null>} p.checklist  case ref → has rows on the Documents board (null = could not check)
 * @param {object[]|null} p.folders  every folder under "Client Documents" ({ id, name, childCount, createdAt }); null = not checked
 * @param {Map<string, boolean|null>} [p.workFolders]  case ref → the four working folders are there (null = could not check)
 * @param {Map<string, number|null>} [p.checklistNewest]  case ref → when its newest checklist row was made (asked only
 *   for a re-seed failure on a case that has rows)
 * @param {number}   p.now
 * @returns {object[]} entries { key, kind, itemIds, caseRef, client, stage, payment, manager, rows, since, why, todo }
 *   rows = [{ id, name, manager, assignees }] — who may see the item is decided per row (see view)
 */
/** A live case whose sub type says the family comes along — the board must show a spouse or child. */
// Before Document Collection the checklist and questionnaire do not exist yet
// (the lead bridge and the retainer panel still have their turn).
const BEFORE_CHECKLIST = ['', 'Not Started', 'Pre-Onboarding', 'Retainer Confirmed'];
function needsFamilyCheck(c) {
  return !!c.ref && !isTestCase(c) && !isClosed(c) && !isLegacy(c) && isPaid(c) && !BEFORE_CHECKLIST.includes(c.stage) && saysAccompanying(c.subType);
}
/* A Super Visa usually brings BOTH parents, but the second one is on the case
   only when someone added them (the retainer panel's family list, or ➕ Add
   family member) — as Spouse. On 2026-10-23 none of the 21 Super Visa cases had
   one, and a case named for two people (2026-SV-021 "Udhav Raj Sharma & Meena
   Sharma") had one questionnaire and one parent's documents. The name is the
   only sign of a second person the app has; a one-parent case named that way
   is closed with Mark handled. Legacy cases count too (2026-SV-017 sits in that
   group with an app-built checklist). */
const isSuperVisa = (t) => /^super\s*visa$/i.test(String(t || '').trim());
const TWO_PEOPLE_RE = /\s&\s|\sand\s|\/|\s\+\s/i;
function needsSecondParentCheck(c) {
  return !!c.ref && !isTestCase(c) && !isClosed(c) && isPaid(c) && !BEFORE_CHECKLIST.includes(c.stage) && isSuperVisa(c.caseType) && TWO_PEOPLE_RE.test(String(c.name || ''));
}

function detect({ cases, checklist = new Map(), folders = null, workFolders = new Map(), checklistNewest = new Map(), family = new Map(), checklistFamily = new Map(), manifestFamily = new Map(), balances = new Map(), templateProblems = [], leads = [],
  cancelReasons = null,   // Map(lead id → the "Cancel reason" text, '' = none) for the leads at "Cancelled"; a lead not in it = could not be read
  consultCancel = null,   // the automatic cancel's last run (its sticky lists); null = switched off, or no run yet → no line from it
  followUpNeedsDate = outcomes.followUpDateRequired(),   // the switch FOLLOWUP_DATE_REQUIRED, read when the check runs (never cached)
  now }) {
  const out = [];
  const live = cases.filter((c) => !isTestCase(c));
  const PAS = require('./payAtSend'), pasOn = PAS.enabled();   // pay-with-agreement (switch PAYMENT_REQUEST_AT_SEND): read once per check
  const add = (kind, rowsIn, fingerprint, { since = 0, why, todo }) => {
    const list = [].concat(rowsIn);
    out.push({
      key: keyOf(`${kind}|${fingerprint}`), kind,
      itemIds: list.map((r) => r.id),
      caseRef: list[0].ref, client: list.map((r) => r.name).filter(Boolean).join(' / '),
      stage: list[0].stage, payment: list[0].payment,
      manager: [...new Set(list.map((r) => r.manager).filter(Boolean))].join(', '),
      rows: list.map((r) => ({ id: r.id, name: r.name, manager: r.manager, stage: r.stage, payment: r.payment, created: r.created, assignees: r.assignees })),
      since: iso(since), why, todo,
    });
  };

  // ── 1. Case numbers ──────────────────────────────────────────────────────
  const byRef = new Map();
  for (const c of live) if (c.ref) { const k = c.ref.toUpperCase(); if (!byRef.has(k)) byRef.set(k, []); byRef.get(k).push(c); }
  for (const rows of byRef.values()) {
    if (rows.length < 2) continue;
    const sorted = rows.slice().sort((a, b) => a.created - b.created);
    add('ref-duplicate', sorted, `${sorted[0].ref}|${sorted.map((r) => r.id).sort().join(',')}`, {
      since: sorted[sorted.length - 1].created,
      why: `Case number ${sorted[0].ref} is on ${rows.length} cases: ${sorted.map((r) => `"${r.name}" (added ${dateWord(r.created)})`).join(', ')}. The portal and the case folder can mix them up.`,
      todo: 'Tell an admin — the admin gives one of them a new case number.',
    });
  }
  for (const c of live) {
    if (c.ref || isClosed(c) || isLegacy(c)) continue;
    const age = now - c.created;
    if (c.caseType ? age < GRACE_NEW_CASE_MS : age < GRACE_NO_TYPE_MS) continue;
    add('ref-missing', c, c.id, c.caseType ? {
      since: c.created,
      why: `The Primary Case Type is "${c.caseType}", but no case number was given.`,
      todo: 'Clear the Primary Case Type and select it again — the number is then given automatically. If it stays blank, tell an admin.',
    } : {
      since: c.created,
      why: 'No Primary Case Type is set, so the case has no case number (and no portal or folder yet).',
      todo: 'Set the Primary Case Type on the Cases board — the case number is then created automatically.',
    });
  }

  // ── 1c. Super Visa named for two people, no second parent on the board ───
  for (const c of live) {
    if (!needsSecondParentCheck(c)) continue;
    if (c.paidDate ? now - c.paidDate < GRACE_PAID_DAY_MS : now - c.created < GRACE_SETUP_MS) continue;
    const types = family.get(c.ref);
    if (!(types instanceof Set)) continue;                         // not read (an outage) — no claim
    if (types.has('Spouse')) continue;
    const w = require('../utils/familyRoleLabels').who(c.subType);     // "parent" / "grandparent"
    if (types.has('Parent')) {
      // the second parent was entered as "Parent": a Super Visa has no documents
      // for that type — adding them again as Spouse would list the person twice
      add('sv-second-parent', c, `${c.id}|sv-parent-type`, {
        since: c.paidDate || c.created,
        why: `The case is named for two people ("${c.name}") and the second ${w} is on the Family Members board as "Parent" — a Super Visa has no documents for that type, and their questionnaire section is the short one.`,
        todo: `Tell an admin: the member must be changed from "Parent" to the second ${w} (the Spouse row — their Family Members row and their questionnaire section), then flip Re-seed Checklist → Run so their documents are added — adding them again with ➕ Add family member would list the same person twice. If only one ${w} is applying, press Mark handled.`,
      });
      continue;
    }
    add('sv-second-parent', c, `${c.id}|sv-second-parent`, {
      since: c.paidDate || c.created,
      why: `The case is named for two people ("${c.name}"), but the Family Members board has no second ${w} — so only one ${w} has a questionnaire, and a checklist the app built lists one ${w}'s documents.`,
      todo: `On the case page, Family card → "➕ Add family member" → "Second ${w}", with their full name — it adds their questionnaire section on the client's existing link and their documents (an older checklist that already lists them is left as it is). If only one ${w} is applying, press Mark handled.`,
    });
  }

  // ── 1b. Accompanying family not on the board ─────────────────────────────
  for (const c of live) {
    // Only once the family matters: a paid case (the checklist and questionnaire
    // are built at Document Collection); the lead bridge and the retainer
    // panel have until then. Grace from the paid day, like "no checklist".
    if (!needsFamilyCheck(c) || !isPaid(c)) continue;
    if (c.paidDate ? now - c.paidDate < GRACE_PAID_DAY_MS : now - c.created < GRACE_SETUP_MS) continue;
    const types = family.get(c.ref);
    if (!(types instanceof Set)) continue;                         // not read (an outage) — no claim
    if (ACCOMPANYING_TYPES.some((t) => types.has(t))) continue;
    // the checklist (an old Template-board checklist lists spouse/child rows
    // whatever the board says); unread → no claim
    const clTypes = checklistFamily.get(c.ref);
    if (!(clTypes instanceof Set)) continue;
    const mTypes = manifestFamily.get(c.ref);                      // the questionnaire's member types; not a Set = unread
    const qHasFamily = mTypes instanceof Set && [...mTypes].some(isAccompanyingType);
    if ([...clTypes].some(isAccompanyingType)) {
      // …then it is the questionnaire list that decides: with no spouse/child
      // section there, the client's page shows neither their questions nor
      // their document rows (the document list follows the questionnaire list)
      if (!(mTypes instanceof Set)) continue;                    // unread → no claim
      if (qHasFamily) continue;
      // its own key: a "handled" note on the other wording never hides this one
      add('family-missing', c, `${c.id}|${norm(c.subType)}|unseen`, {
        since: c.paidDate || c.created,
        why: `The Case Sub Type is "${c.subType}" and the document checklist lists spouse/child documents, but neither the Family Members board nor the questionnaire has a spouse or child — so the client sees neither the family's questions nor their documents.`,
        todo: 'On the case page, use "➕ Add family member" (Family card) for each accompanying spouse or child — it adds the questionnaire section; the documents already on the checklist then show to the client (the checklist is left as it is). If the client is in fact applying alone, correct the Case Sub Type.',
      });
      continue;
    }
    add('family-missing', c, `${c.id}|${norm(c.subType)}`, {
      since: c.paidDate || c.created,
      why: qHasFamily
        ? `The Case Sub Type is "${c.subType}" and the questionnaire has a spouse/child section, but the Family Members board and the document checklist have no spouse or child — so the client answers the family's questions but sees none of their documents.`
        : `The Case Sub Type is "${c.subType}" — the family comes along — but the Family Members board has no spouse or child for this case, so ${mTypes instanceof Set ? 'the questionnaire and the document checklist cover' : 'the document checklist covers'} the main applicant only.`,
      todo: qHasFamily
        ? 'On the case page, use "➕ Add family member" (Family card) for each spouse or child the questionnaire already has — it matches their section and adds their document rows. If the client is in fact applying alone, correct the Case Sub Type and then flip Re-seed Checklist → Run so the document list matches it.'
        : 'On the case page, use "➕ Add family member" (Family card) for each accompanying spouse or child — it adds the questionnaire section and the document rows. If the client is in fact applying alone, correct the Case Sub Type and then flip Re-seed Checklist → Run so the document list matches it.',
    });
  }

  // ── 2. Folders ───────────────────────────────────────────────────────────
  if (folders) {
    const refRows = new Map();
    for (const c of live) if (c.ref && !refRows.has(c.ref)) refRows.set(c.ref, live.filter((x) => x.ref === c.ref));
    const foldersOf = new Map();
    for (const f of folders) {
      const m = / - ([^ ]+)$/.exec(s(f.name));
      if (!m || !refRows.has(m[1])) continue;
      if (!foldersOf.has(m[1])) foldersOf.set(m[1], []);
      foldersOf.get(m[1]).push(f);
    }
    for (const [ref, list] of foldersOf) {
      const rows = refRows.get(ref);
      const looksTest = (f) => /\btest\b|\be2e\b|^zz/i.test(s(f.name).slice(0, -(ref.length + 3)));
      const tests = list.filter(looksTest);
      const describe = (f) => `"${f.name}" (${Number(f.childCount) || 0} item${Number(f.childCount) === 1 ? '' : 's'})`;
      if (tests.length) {
        add('folder-test', rows, `${ref}|${tests.map((f) => f.id).sort().join(',')}`, {
          since: Math.max(...tests.map((f) => tms(f.createdAt))),
          why: `${tests.length === 1 ? 'The OneDrive folder' : 'The OneDrive folders'} ${tests.map(describe).join(' and ')} ${tests.length === 1 ? 'looks' : 'look'} like a leftover test folder but ${tests.length === 1 ? 'ends' : 'end'} with this case's number, so the client's files could be saved there.`,
          todo: 'Tell an admin — the admin renames the test folder. The app then makes the client\'s own folder when it is needed.',
        });
      } else if (list.length > 1 && rows.some((r) => !isClosed(r))) {
        add('folder-split', rows, `${ref}|${list.map((f) => f.id).sort().join(',')}`, {
          since: Math.max(...list.map((f) => tms(f.createdAt))),
          why: `${list.length} OneDrive folders end with ${ref}: ${list.map(describe).join(', ')}. The client's files can end up split between them.`,
          todo: 'Ask an admin to merge them into one folder.',
        });
      }
    }
  }

  // ── 2b. A balance still owed at submission (part-paid milestones) ────────
  // balances: case id → [{ leadId, index, label, paidCents, totalCents, balanceCents, lastPaidAt }]
  // (null = could not be read — reported as a partial check, never as "nothing owed").
  const money = (c) => (Math.round(Number(c) || 0) / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
  for (const c of live) {
    if (!needsBalanceCheck(c)) continue;
    const owed = balances.get(c.id);
    if (!Array.isArray(owed)) continue;
    for (const b of owed) {
      // Keyed on what is on file: a new part-payment shows it again (a "handled" mark covers one state).
      add('balance-owed', c, `${c.id}|balance|${b.leadId}|${b.index}|${b.paidCents}`, {
        since: b.lastPaidAt ? tms(`${String(b.lastPaidAt).slice(0, 10)}T12:00:00Z`) : 0,
        why: `${b.label}: ${money(b.paidCents)} of ${money(b.totalCents)} received — ${money(b.balanceCents)} is still owed, and the case is at ${c.stage}.`,
        todo: 'Collect the balance from the client before the application is submitted, then record it on the case page (Payments → Record balance / part-payment). If it was agreed otherwise, mark this handled.',
      });
    }
  }

  // ── 3–6. Per case: payment, checklist, onboarding, the app's warnings ────
  for (const c of live) {
    if (isClosed(c)) {
      // A flagged payment still matters on a finished case.
      paymentFlag(c);
      continue;
    }
    const notes = c.notes;
    const rows = c.ref ? checklist.get(c.ref) : undefined;   // true / false / null (unknown) / undefined (not asked)

    // 3. A staff note says the client paid, but Payment Status says otherwise.
    if (!isLegacy(c) && BEFORE_DOCS.includes(c.stage) && !isPaid(c) && c.payment !== 'Pro Bono') {
      const n = newestPaymentNote(notes);
      if (n) {
        add('payment-noted', c, `${c.id}|${n.id}`, {
          since: n.at,
          why: `A note on ${dateWord(n.at)} says "${oneLine(n.text, 90)}", but Payment Status is "${c.payment || 'blank'}".`,
          todo: 'If the client has paid, set Payment Status to Paid — the document checklist and the client\'s "Your case is ready" email then start by themselves. If not, mark this handled.',
        });
      }
    }

    // Documents collected outside the app (H & C, Faran 2026-12-24): no checklist, no reminders, no Doc % rules.
    const docsOut = isDocsOutsideApp(c.caseType);

    // 4. The document checklist (one item per case at most).
    const before = out.length;
    if (rows === false && !docsOut) checklistProblem(c, notes);
    const checklistListed = out.length > before;   // the case is on the list under some kind (no checklist / Sub Type / on hold)

    // 5. The client's intake email.
    // 4b. Document reminders (block 2): what the automatic email leaves to a person.
    if (!docsOut) reminderRules(c, notes, rows, checklistListed);

    const unconf = newest(notes, NOTE.unconfirmed);
    if (unconf && !after(notes, NOTE.intakeSent, unconf.at) && !after(notes, NOTE.intakeFailed, unconf.at)) {
      add('intake-email', c, `${c.id}|${unconf.id}`, {
        since: unconf.at,
        why: `Onboarding was started automatically on ${dateWord(unconf.at)}, but there is no record that the "Your case is ready" email went out.`,
        todo: 'If the client never received it, use Resend portal access on the case page. If the document checklist is missing, flip Re-seed Checklist → Run.',
      });
    }
    const failed = newest(notes, NOTE.intakeFailed);
    if (failed && !after(notes, NOTE.intakeSent, failed.at)) {
      add('intake-email', c, `${c.id}|${failed.id}`, {
        since: failed.at,
        why: `The client's "Your case is ready" email did not go out on ${dateWord(failed.at)}.`,
        todo: 'Use Resend portal access on the case page to send the client their link.',
      });
    }

    // 6. Sponsor email.
    const sp = newest(notes, NOTE.sponsorNotSent);
    if (sp && now - sp.at >= GRACE_RETRY_MS && !after(notes, NOTE.sponsorSent, sp.at)) {
      add('sponsor-email', c, `${c.id}|${sp.id}`, {
        since: sp.at,
        why: `The sponsor's portal email was not sent on ${dateWord(sp.at)}: "${oneLine(sp.text.replace(/^\W+/, ''), 110)}"`,
        todo: 'Open the case page → Sponsor / inviter card → add the sponsor\'s email if it is missing, then press Send sponsor link.',
      });
    }

    paymentFlag(c);

    // 7. Stage gates waiting for someone to be assigned.
    const ri = newest(notes, NOTE.readyInternal);
    if (ri && !c.managerSet) {
      add('assign', c, `${c.id}|internal|${ri.id}`, {
        since: ri.at,
        why: `Ready for internal review since ${dateWord(ri.at)}, but no Case Manager is assigned.`,
        todo: 'The Ops Supervisor assigns a Case Manager on the Cases board.',
      });
    }
    const rs = newest(notes, NOTE.readySubmission);
    if (rs && !c.submissionSet) {
      add('assign', c, `${c.id}|submission|${rs.id}`, {
        since: rs.at,
        why: `Ready for submission preparation since ${dateWord(rs.at)}, but no Submission Team is assigned.`,
        todo: 'The Ops Supervisor assigns the Submission Team on the Cases board.',
      });
    }

    // 8. Other app warnings nothing has answered.
    // Settled only by a LATER checklist run under a DIFFERENT Sub Type: the same
    // run's own success note follows this warning within seconds, and a re-run
    // under the same Sub Type adds nothing (so it posts no new warning either).
    const fam = newest(notes, NOTE.familyNotCovered);
    const famSubRaw = fam ? (/current Case Sub Type\s*"([^"]*)"/i.exec(fam.text) || [])[1] : undefined;
    const famSub = famSubRaw === '(none)' ? '' : famSubRaw;          // a case type with no Sub Types
    const famSettled = fam && famSub !== undefined && norm(c.subType) !== norm(famSub)
      && after(notes, NOTE.checklistOk, fam.at + SAME_RUN_MS);
    if (fam && !famSettled && !docsOut) {
      other(c, fam, 'Some family members on the Family Members board have no documents on this case\'s checklist (the Case Sub Type has no role for them).',
        'If they are accompanying this application, change the Case Sub Type to the accompanying variant and flip Re-seed Checklist → Run.');
    }
    const rf = newest(notes, NOTE.reseedFailed);
    const builtSince = rf && (checklistNewest.get(c.ref) || 0) > rf.at;   // the normal DCS build posts no note
    if (rf && rows !== false && !docsOut && !builtSince && !after(notes, NOTE.checklistOk, rf.at)) {
      other(c, rf, `A checklist re-seed failed on ${dateWord(rf.at)}: "${oneLine(rf.text.replace(/^\W+/, ''), 110)}"`,
        'Fix what the note names, then flip Re-seed Checklist → Run again. If it keeps failing, tell an admin.');
    }
    const wf = newest(notes, NOTE.workFoldersFailed);
    if (wf && c.ref && workFolders.get(c.ref) !== true) {
      other(c, wf, `The four staff working folders could not be made in this client's OneDrive folder (${dateWord(wf.at)}).`,
        'Add them by hand (1-Coordinator-Working, 2-Case-Manager-Draft, 3-AW-Analyst-Final-RCIC, 4-Submitted-IRCC), or tell an admin.');
    }
    const rn = newest(notes, NOTE.renameFailed);
    if (rn && !after(notes, NOTE.filesMoved, rn.at)) {
      other(c, rn, `The client's OneDrive intake folder could not be renamed to its case number (${dateWord(rn.at)}), so early documents may sit in a folder named "… - LEAD-…".`,
        'Move those documents into the case folder by hand, or tell an admin.');
    }
    const lastMerge = newest(notes, NOTE.filesMoved);           // a later clean "finish" run settles it
    const nc = lastMerge && NOTE.filesNotCopied.test(lastMerge.text) ? lastMerge : null;
    if (nc) {
      other(c, nc, `Some files could not be moved into this client's own folder (${dateWord(nc.at)}); they are still only in the old folder.`,
        'Tell an admin — the note on the case lists the files.');
    }
    const ru = newest(notes, NOTE.recordUnreachable);
    if (ru) {
      other(c, ru, `When this case got its number (${dateWord(ru.at)}), the record of numbers already used could not be saved.`,
        'Tell an admin, so they can check the record of case numbers.');
    }
    const au = newest(notes, NOTE.assignedUnchecked);
    if (au && !folders) {
      other(c, au, `The case number was given while OneDrive could not be checked (${dateWord(au.at)}).`,
        'Tell an admin, so they can check no other client\'s folder ends with this number.');
    }
    // 9. The client's deadline (team meeting 2026-11-05): every case opened since the question is asked must
    //    say whether there is a real deadline or an imaginary one — the reminders and the Deadlines view read it.
    //    A typed deadline with a blank date counts as not set (review 2026-11-07 [3]): the automatic
    //    reminder skips such a case every morning, so somebody has to be told.
    const blank = deadlineBlank(c);
    if (!isLegacy(c) && c.created >= DEADLINE_SINCE && !CLOSED_STAGES.includes(c.stage) && (!s(c.deadlineType) || blank)) {
      add('no-deadline', c, `${c.id}|${blank ? blank.tag : 'deadline'}`, blank ? {
        since: c.created,
        why: `${blank.why} The automatic document reminder cannot run for this client until it is set.`,
        todo: blank.todo,
      } : {
        since: c.created,
        why: 'No deadline is set for this client — neither a real deadline nor an imaginary one with a promised submission date.',
        todo: 'Open the client\'s record (Retainers → the client) and set the Deadline box; it lands on the case row too.',
      });
    } else if (!docsOut && !isLegacy(c) && c.created < DEADLINE_SINCE && c.stage === DCS && isPaid(c) && (!s(c.deadlineType) || blank) && under50(c.docUploaded)) {
      // An older case still collecting documents under 50 %: the automatic reminder
      // (block 2) runs only with a recorded deadline — a softer nudge than the rule above.
      add('no-deadline', c, `${c.id}|${blank ? blank.tag : 'deadline-old'}`, {
        since: c.created,
        why: `${blank ? blank.why : 'Deadline not recorded —'} ${blank ? 'The' : 'the'} automatic document reminder cannot run for this client (${pctOf(c.docUploaded)} % of the documents uploaded).`,
        todo: blank ? `${blank.todo} If the client is being chased by hand, mark this handled.`
          : 'Open the client\'s record (Retainers → the client) and set the Deadline box (a real deadline, or an imaginary one with a promised submission date); it lands on the case row too. If the client is being chased by hand, mark this handled.',
      });
    }
  }

  // ── 9b. Paid, but no signed date on the client's record (2026-11-10) ──────
  // The Lead Board row says the retainer was paid, and has no Retainer Signed date.
  // Everything keyed on "signed" then misses this client: the reports do not count
  // them as retained, "Retained" is never set, and the app holds the case's automatic
  // start (paymentService defers it; caseGateService: "missing: client signature").
  // The two rows that started this were signed on paper and marked Paid on the case
  // by hand — the signed date was typed on the Cases board, never on the client's record.
  // Listed on the client's case row when it has one (the case link, its assignees, the
  // "handled" note there); otherwise an item about the client record alone (leadId).
  const caseById = new Map(cases.map((c) => [c.id, c]));
  for (const lead of leads || []) {
    if (!lead) continue;
    const paidDay = s(lead.retainerPaid).slice(0, 10);
    if (!isDayText(paidDay) || s(lead.retainerSigned)) continue;
    if (s(lead.caseDeleted)) continue;                                   // the case was deleted and the record kept: nothing to start or count
    const name = s(lead.fullName || lead.name);
    if (/\btest client\b|\be2e\b/i.test(name)) continue;
    const paidAt = tms(`${paidDay}T12:00:00Z`);
    if (!paidAt || torontoDayOf(now) <= paidUnsignedGraceEnd(paidDay)) continue;   // paid first, signing in the next two working days: normal
    // Pay-with-agreement (D5, switch on only): a client who paid first while the e-sign agreement waits for them is
    // normal inside the 7-day sign window — not listed; after it, listed as "paid first, still not signed".
    const paidFirst = pasOn && isDayText(s(lead.retainerSent).slice(0, 10)) && PAS.payFactsOf(lead).clientEnvelopePending;
    if (paidFirst && torontoDayOf(now) <= PAS.signWindowEnd(s(lead.retainerSent).slice(0, 10))) continue;
    const c = caseById.get(s(lead.clientMasterItemId)) || null;
    if (c && isTestCase(c)) continue;
    const sent = isDayText(s(lead.retainerSent).slice(0, 10)) ? tms(`${s(lead.retainerSent).slice(0, 10)}T12:00:00Z`) : 0;
    const why = paidFirst ? require('./payAtSendTexts').naPaidFirstWhy(dateWord(paidAt), dateWord(sent))
      + (c ? '' : (s(lead.clientMasterItemId) ? ' The case linked to this record was not found among the live cases.' : ' No case is linked to this record.'))
      : `The client's record has a Retainer Paid date (${dateWord(paidAt)}) but no Retainer Signed date${sent ? ` — the agreement was sent on ${dateWord(sent)}` : ''}. `
      + 'Until the signed date is there, the client is not counted as retained in the reports, and their case may not have started (the welcome email and the document checklist wait for the signature).'
      + (c ? '' : (s(lead.clientMasterItemId) ? ' The case linked to this record was not found among the live cases.' : ' No case is linked to this record.'));
    const todo = paidFirst ? require('./payAtSendTexts').NA_PAID_FIRST_TODO : `Check the signed agreement. If the client has signed (on paper, or a scanned copy by email): open the client's record (Retainers → ${name || 'the client'}) and press "Mark retainer signed" — or set the Retainer Signed date on the client's row on the Lead Board in Monday. `
      + 'A case still waiting at Document Collection Started then starts by itself; a case already moved on by hand is not restarted. '
      + (sent
        ? 'If the agreement was never signed, use "Void & re-issue" on the same page to send a fresh one. '
        : 'The app has no record of the agreement being sent. If the client has not signed one at all, send it from the retainer panel on the same page (set the fee, save the plan, then "Retain & send agreement"). ')
      + 'A signed date typed only on the Cases board does not count — it has to be on the client\'s record.';
    const fingerprint = `${s(lead.id)}|${paidDay}`;
    const link = `/admin/consultation/${encodeURIComponent(s(lead.id))}?from=retainers`;
    if (c) {
      add('paid-not-signed', c, fingerprint, { since: paidAt, why, todo });
      Object.assign(out[out.length - 1], { leadId: s(lead.id), link });
    } else {
      out.push({
        key: keyOf(`paid-not-signed|${fingerprint}`), kind: 'paid-not-signed',
        itemIds: [], caseRef: '', client: name, stage: '', payment: '', manager: '', rows: [],
        since: iso(paidAt), why, todo, leadId: s(lead.id), link,
        linkedCaseId: s(lead.clientMasterItemId),   // a case that is not among the live cases (moved off the board): a handled note may still be on it
      });
    }
  }

  // ── 9b2. Pay-with-agreement (D4, switch on only): payment details out, outcome not Retain ───
  // The first payment email went with the agreement; the client has not signed or paid; the outcome is now
  // Follow-Up / Newsletter / Not Wanted / … A person tells the client not to pay, or sets Retain again.
  if (pasOn) {
    for (const lead of leads || []) {
      if (!lead) continue;
      const outcome = s(lead.outcome);
      if (s(lead.caseDeleted)) continue;
      // Not Retain, unsigned, unpaid, the payment email out (a cleared outcome counts once the agreement went out).
      if (!PAS.leftRetainWithRequestOut(lead, PAS.payFactsOf(lead).m1Requested)) continue;
      const name = s(lead.fullName || lead.name);
      if (/\btest client\b|\be2e\b/i.test(name)) continue;
      const fingerprint = `${s(lead.id)}|${outcome}`;
      out.push({
        key: keyOf(`pay-out-not-retain|${fingerprint}`), kind: 'pay-out-not-retain',
        itemIds: [], caseRef: '', client: name, stage: '', payment: '', manager: '', rows: [],
        since: iso(tms(s(lead.outcomeChangedAt)) || (isDayText(s(lead.retainerSent).slice(0, 10)) ? tms(`${s(lead.retainerSent).slice(0, 10)}T12:00:00Z`) : now)),
        why: require('./payAtSendTexts').naOutNotRetainWhy(outcome || require('./payAtSendTexts').OUTCOME_BLANK_WORD), todo: require('./payAtSendTexts').NA_OUT_NOT_RETAIN_TODO,
        leadId: s(lead.id), link: `/admin/consultation/${encodeURIComponent(s(lead.id))}?from=retainers`,
        linkedCaseId: s(lead.clientMasterItemId),
      });
    }
  }

  // ── 9c. Follow-up dates (Gauri's answer H4, 2026-11-23) ───────────────────
  // The consultant sets a follow-up date with the outcome Follow-Up; the person doing retainers calls
  // the client back on that day. Two lines, both about the client record alone (never a case row —
  // every signed-in staff member sees them, see CLIENT_KINDS):
  //   followup-due      the date is BEFORE today (Toronto day). Today's date is today's work, not a
  //                     missed step — the list is worked out at 07:00. Always on (no switch).
  //   followup-no-date  no date at all — listed only while "Follow-Up needs a date" is switched on
  //                     (switched off, nobody is asked for dates yet).
  // Only the outcome Follow-Up (or the old label that reads as it): a date left on a Newsletter or
  // Not Wanted client is nobody's call to make. Never a retained client (the Retained tab's own rule),
  // never a test record — but a client whose case row is in the Cancel or Leads group IS listed. ONE item per client record, keyed on the record and the date (or "none"):
  // a new date or a changed outcome drops the old item at the next check, and a "handled" mark covers
  // that one date — a later date that is missed is a new item.
  const today = torontoDayOf(now);
  const followUpSeen = new Set();
  let classifyLead = null;                                               // the lists' one rule (loaded only when a Follow-Up client is met)
  for (const lead of leads || []) {
    if (!lead || !s(lead.id)) continue;
    if (outcomes.canonicalOutcome(lead.outcome) !== outcomes.OUTCOME_FOLLOW_UP) continue;
    if (!classifyLead) classifyLead = require('./consultantPortalService').classifyLead;
    if (classifyLead(lead) === 'gone') continue;                         // retained: a date from before the retainer is moot (the Retained tab's rule)
    const name = s(lead.fullName || lead.name);
    if (TEST_NAME_RE.test(name)) continue;
    const c = caseById.get(s(lead.clientMasterItemId)) || null;
    // A TEST record only (its case sits in the TEST group, or is named as one). NOT the rule of 9b: a client whose
    // case row was moved to "Cancel / Did not retained" or kept in "Leads" is a real person, still on the Follow-Up
    // tab of Retainers & follow-ups, and exactly who is to be called back (review 2026-11-23).
    if (c && (isTestGroup({ id: c.groupId, title: c.groupTitle }) || TEST_NAME_RE.test(c.name))) continue;
    const id = s(lead.id);
    if (followUpSeen.has(id)) continue;                                  // one item per client record
    const raw = s(lead.followUpDate), day = raw.slice(0, 10);
    const who = name || 'the client';
    const record = { itemIds: [], caseRef: '', client: name, stage: '', payment: '', manager: '', rows: [],
      leadId: id, link: `/admin/consultation/${encodeURIComponent(id)}?from=retainers`, linkLabel: 'Client record' };
    const leaves = 'The line then leaves this list at the next check (07:00, or Check now).';
    if (isDayText(day)) {
      if (!(day < today)) continue;                                      // today or later: not passed
      // A client who has booked a NEW consultation (a booked time today or later, Toronto day) is being seen
      // again: no missed call-back to list (Faran 2026-11-23). An old, past consultation changes nothing.
      if (s(lead.bookingStatus) === 'Booked' && isDayText(s(lead.bookedSlot).slice(0, 10)) && s(lead.bookedSlot).slice(0, 10) >= today) continue;
      const dayAt = tms(`${day}T12:00:00Z`);
      if (!dayAt || new Date(dayAt).toISOString().slice(0, 10) !== day) continue;   // not a real day (a 31 February): no claim
      followUpSeen.add(id);
      out.push({
        key: keyOf(`followup-due|${id}|${day}`), kind: 'followup-due', ...record,
        since: iso(dayAt), followUpDate: day,
        why: `Follow-up date passed (${dateWord(dayAt)}): ${who} was to be called back on that day. The outcome is still Follow-Up.`,
        todo: `Call ${who} back, then set a new follow-up date or change the outcome: open the client's record — "Follow-up date" is under Attribution & follow-up (press "Save attribution"), the outcome is under "Record outcome". ${leaves}`,
      });
    } else if (!raw && followUpNeedsDate) {
      followUpSeen.add(id);
      out.push({
        key: keyOf(`followup-no-date|${id}|none`), kind: 'followup-no-date', ...record,
        since: iso(tms(lead.outcomeChangedAt)),                          // when the outcome was set, when Monday says
        why: `Follow-Up with no follow-up date: ${who} has the outcome Follow-Up, but no day is set to call them back.`,
        todo: `Choose the day to call ${who} back: open the client's record, type it in "Follow-up date" under Attribution & follow-up and press "Save attribution". If no call is planned, change the outcome under "Record outcome". ${leaves}`,
      });
    }
  }

  // ── 9d. A consultation that was cancelled (2026-12-14) ────────────────────
  // Booking Status "Cancelled" on a client record that is still an open lead: someone decides the money
  // (refund it, or keep it for a new time) and whether the client is booked again. NOT behind the
  // automatic-cancel switch — it reads the status, whoever set it. It leaves the list by itself once the
  // record has an Outcome, a retainer or a case; never a test record. ONE item per record and booked time.
  // Who cancelled: the app writes its reason in the "Cancel reason" column when it cancels, so a reason on
  // the record = the app did it and emailed the client; no reason = set by hand, and nobody told the client.
  // (The shared lead list does not carry that column: the check reads it for these few records only.)
  for (const lead of leads || []) {
    if (!lead || !s(lead.id) || s(lead.bookingStatus) !== 'Cancelled') continue;
    const name = s(lead.fullName || lead.name);
    if (TEST_NAME_RE.test(name)) continue;
    if (s(lead.outcome)) continue;                                        // an Outcome was recorded: the record moved on
    if (!classifyLead) classifyLead = require('./consultantPortalService').classifyLead;
    if (classifyLead(lead) !== 'lead') continue;                          // a retainer or a case: moved on
    const id = s(lead.id);
    const ownReason = Object.prototype.hasOwnProperty.call(lead, 'cancelReason');
    let paid = null;
    try { paid = require('./consultPaymentService').paidState(lead); } catch (_) { /* unreadable: nothing is said about money */ }
    const w = require('./consultAutoCancelRules').cancelledItemWords({
      lead, paid,
      reasonKnown: ownReason || (cancelReasons instanceof Map && cancelReasons.has(id)),
      reason: (ownReason && s(lead.cancelReason)) || (cancelReasons instanceof Map && s(cancelReasons.get(id))) || '',
      directOn: require('../utils/directConsult').usableBySomebody(),
    });
    out.push({
      key: keyOf(`consult-cancelled|${id}|${w.slot}`), kind: 'consult-cancelled',
      itemIds: [], caseRef: '', client: name, stage: '', payment: '', manager: '', rows: [],
      leadId: id, link: `/admin/consultation/${encodeURIComponent(id)}`, linkLabel: 'Client record',
      since: iso(w.sinceMs), slot: w.slot, why: w.why, todo: w.todo,
    });
  }

  // ── 9e. The automatic cancel's own run (2026-12-14) ───────────────────────
  // Only while that feature is report or on (the caller hands in null otherwise): a run the app stopped,
  // a cancel that did not finish, a consultation to check by hand, one that will be cancelled soon (on),
  // and what a test run would have done (report; admins only). Each is about a client record. The lists
  // are the run's own memory — nothing is read here.
  if (consultCancel && typeof consultCancel === 'object') {
    const words = require('./consultAutoCancelRules').sweepItemWords;
    const line = (kind, r, suffix, type, since) => {
      const id = s(r && r.leadId), slot = s(r && r.slot);
      if (!id) return;
      const w = words(type, r);
      out.push({
        key: keyOf(`${kind}|${id}|${slot}|${suffix}`), kind,
        itemIds: [], caseRef: '', client: s(r.name), stage: '', payment: '', manager: '', rows: [],
        leadId: id, link: `/admin/consultation/${encodeURIComponent(id)}`, linkLabel: 'Client record',
        since: s(since), slot, why: w.why, todo: w.todo,
      });
    };
    const list = (v) => (Array.isArray(v) ? v : []);
    for (const r of list(consultCancel.capHits)) line('consult-cancel-stopped', r, 'cap', 'cap', r.at);
    for (const r of list(consultCancel.attention)) {
      if (r && r.type === 'check') line('consult-cancel-stopped', r, 'check', 'check', r.at);
      else line('consult-cancel-stopped', r, 'interrupted', 'interrupted', r && r.at);
    }
    if (consultCancel.mode === 'on') for (const r of list(consultCancel.dueSoon)) line('consult-cancel-due', r, 'due', 'due', r.warnedAt);
    if (consultCancel.mode === 'report') for (const r of list(consultCancel.reported)) line('consult-cancel-report', r, s(r && r.would) || 'none', 'report', r.firstSeenAt);
  }

  // ── 10. The Reminder Templates board (block 2, §3b) ───────────────────────
  // A row the reminders could not use: the built-in text is used instead, and nobody
  // would know (review 2026-11-07 [23]). Not a case — no row, no case number, no
  // "handled" note; it leaves the list at the next check once the board row is fixed.
  // A board-level problem (not found, unreadable, no Subject/Body column) is ONE item,
  // never four "fix that row" items the rows cannot answer (review round 2 [4]).
  const boardProblem = templateProblems.find((t) => t && t.board);
  if (boardProblem) {
    out.push({
      key: keyOf('reminder-template-invalid|template|board'), kind: 'reminder-template-invalid',
      itemIds: [], caseRef: '', client: 'Reminder Templates board', stage: '', payment: '', manager: '', rows: [],
      since: '',
      why: `The Reminder Templates board could not be read (${oneLine(reminderTemplates.boardCause(boardProblem.reason), 160) || 'no reason given'}) — the built-in texts are in use.`,
      todo: 'A one-off read problem clears itself. If it stays: an admin checks that the board id in the app settings (MONDAY_REMINDER_TEMPLATES_BOARD_ID) is the Reminder Templates board and that the board has a Subject column and a Body column. It leaves the list at the next check (07:00, or Check now once the board has been re-read — a few minutes after the fix).',
    });
  }
  for (const t of templateProblems) {
    const row = s(t && t.row);
    if (!row || (t && t.board)) continue;
    out.push({
      key: keyOf(`reminder-template-invalid|template|${row}`), kind: 'reminder-template-invalid',
      itemIds: [], caseRef: '', client: `Reminder Templates board — the "${row}" row`, stage: '', payment: '', manager: '', rows: [],
      since: '',
      why: `The ${row} text on the Monday Reminder Templates board cannot be used (${oneLine(t.reason, 160) || 'the row does not pass the checks'}). The reminders use the built-in text instead.`,
      todo: 'Fix that row on the Reminder Templates board: plain text, and the body must contain {MissingList}. It leaves the list at the next check (07:00, or Check now once the board has been re-read — up to half an hour after the fix).',
    });
  }

  return out;

  /**
   * Document reminders (block 2, 2026-11-06). The automatic email never sends when the
   * deadline is 3 days away or past, when the checklist has no rows, or after a failed
   * send; and the app does nothing after the final reminder's last day — each of those
   * is a person's call, so it is listed here.
   */
  function reminderRules(c, notes, rows, checklistListed = false) {
    if (c.stage !== DCS) return;                                   // only while documents are being collected
    const today = torontoDayOf(now);
    const pct = pctOf(c.docUploaded);
    // a. A real deadline 3 days away or past, with the documents under 50 %: a phone call, not an email.
    if (isPaid(c) && c.deadlineType === 'Deadline' && /^\d{4}-\d{2}-\d{2}$/.test(c.actualDeadline) && (pct == null || under50(c.docUploaded))) {
      const n = daysUntil(c.actualDeadline, today);
      if (Number.isFinite(n) && n <= 3) {
        const when = n < 0 ? `passed on ${dateWord(tms(`${c.actualDeadline}T12:00:00Z`))}` : n === 0 ? 'is today' : `is in ${n} day${n === 1 ? '' : 's'} (${dateWord(tms(`${c.actualDeadline}T12:00:00Z`))})`;
        const figure = pct == null ? 'no upload figure has been computed yet' : `only ${pct} % of the documents are uploaded`;
        add('deadline-close-under-50', c, `${c.id}|deadline-close|${c.actualDeadline}`, {
          since: tms(`${c.actualDeadline}T12:00:00Z`) - 3 * 24 * 3600 * 1000,
          why: `The client's deadline ${when} and ${figure}. The automatic reminder does not email this close to a deadline.`,
          todo: 'Call the client about the missing documents today (the case page lists them under Document reminders). If the deadline has moved, update it on the client\'s record; if the file is going to Stuck, set the Case Stage by hand.',
        });
      }
    } else if (isPaid(c) && c.deadlineType === 'Imaginary' && isDayText(c.promised) && (pct == null || under50(c.docUploaded))) {
      // a'. An imaginary deadline whose promised submission date is 3 days away or past, with the documents
      //     under 50 %: the automatic email would tell the client "we plan to submit by <a date that has gone>"
      //     every 3rd day — so it never does; a person updates the promised date or calls (review round 2 [3]).
      const n = daysUntil(c.promised, today);
      if (Number.isFinite(n) && n <= 3) {
        const when = n < 0 ? `passed on ${dateWord(tms(`${c.promised}T12:00:00Z`))}` : n === 0 ? 'is today' : `is in ${n} day${n === 1 ? '' : 's'} (${dateWord(tms(`${c.promised}T12:00:00Z`))})`;
        const figure = pct == null ? 'no upload figure has been computed yet' : `only ${pct} % of the documents are uploaded`;
        add('deadline-close-under-50', c, `${c.id}|promised-close|${c.promised}`, {
          since: tms(`${c.promised}T12:00:00Z`) - 3 * 24 * 3600 * 1000,
          why: `The submission date promised to the client ${when} and ${figure}. The automatic reminder does not email about a promised date this close or passed.`,
          todo: 'Update the promised submission date on the client\'s record (Retainers → the client, the Deadline box) to the next window, or call the client about the missing documents today (the case page lists them under Document reminders).',
        });
      }
    }
    // b. The final reminder's last day has passed and the client has not uploaded since it went.
    const h = docReminders.readReminderHistory(notes);
    const fin = h.latest[3];
    //    Last Client Activity is a DAY, not a time: an upload on the final's own day counts as "since"
    //    (review 2026-11-07 [31]) — a same-day upload must never read as "nothing uploaded".
    //    A final sent for the questionnaire ALONE (its note: 0 documents missing, questionnaire not
    //    finished) is judged on the questionnaire — Last Client Activity counts uploads only, so a client
    //    who finished it would otherwise be listed (review round 1 of Gauri's texts [3]).
    const qOnly = Boolean(fin && fin.docsMissing === 0 && fin.questionnaire);
    if (fin && fin.lastDayIso && fin.lastDayIso <= today && (qOnly ? c.qStatus !== 'Done' : !(c.lastActivity && c.lastActivity >= fin.day))) {
      add('final-last-day-passed', c, `${c.id}|final-last-day|${fin.id}`, {
        since: tms(`${fin.lastDayIso}T12:00:00Z`),
        why: qOnly
          ? `The final reminder went on ${dateWord(fin.at)} naming ${dateWord(tms(`${fin.lastDayIso}T12:00:00Z`))} as the last day — every document was in, it was about the questionnaire — and the questionnaire is still not finished. The app moves nothing by itself.`
          : `The final reminder went on ${dateWord(fin.at)} naming ${dateWord(tms(`${fin.lastDayIso}T12:00:00Z`))} as the last day, and no upload is recorded on or after the day it went. The app moves nothing by itself.`,
        todo: 'Decide with the consultant: wait longer, move the file to Stuck (set the Case Stage on the Cases board — never move the row to another group), or arrange the refund outside the app. Then mark this handled.',
      });
    }
    // c. The automatic reminder did not go out (today or yesterday) and no automatic send followed.
    const fail = h.failures.find((f) => f.level === 'auto' && (f.day === today || f.day === torontoDayOf(now - 24 * 3600 * 1000)));
    if (fail && !h.sends.some((x) => x.level === 'auto' && Number(x.id) > Number(fail.id))) {
      add('auto-reminder-failed', c, `${c.id}|auto-failed|${fail.id}`, {
        since: fail.at,
        why: `The automatic document reminder did not go out on ${dateWord(fail.at)}${fail.reason ? ` (${oneLine(fail.reason, 90)})` : ''}. It is tried again on the next morning's run.`,
        todo: 'If it keeps failing, send reminder 1 from the case page (Document reminders card) or email the client by hand, and tell an admin.',
      });
    }
    // d. No checklist rows at Document Collection on a case the generic "no checklist" rule leaves alone
    //    (a client retained before the app, set up for the reminders by a typed deadline): nothing to list,
    //    so no email can go. Any other Paid case with a typed deadline the generic rule did not list — and
    //    that is not in its set-up grace (just paid, just started) — lands here too, so no such case falls
    //    between the two kinds (review 2026-11-07 [19]). A legacy case already explained by a hold /
    //    Sub Type / seed item is not listed a second time (review round 2 [6]); a note-less legacy case
    //    is listed whatever its set-up grace.
    const startedNote = newest(notes, NOTE.started);
    const settling = (c.paidDate && now - c.paidDate < GRACE_PAID_DAY_MS) || now - c.created < GRACE_SETUP_MS || (startedNote && now - startedNote.at < GRACE_SETUP_MS);
    if (rows === false && isPaid(c) && s(c.deadlineType) && !checklistListed && (isLegacy(c) || !settling)) {
      add('dcs-no-checklist-rows', c, `${c.id}|dcs-no-rows`, {
        since: c.paidDate || c.created,
        why: 'The case is collecting documents with a deadline recorded, but it has no document checklist rows — the reminders (automatic or from the case page) have nothing to list.',
        todo: 'Set the Case Sub Type if it is blank, then flip Re-seed Checklist → Run on the Client Master. If this client is handled outside the app, mark this handled.',
      });
    }
  }

  function paymentFlag(c) {
    const pf = newest(c.notes, NOTE.paymentFlagged);
    if (pf && !after(c.notes, NOTE.paymentRemoved, pf.at)) {
      add('payment-flag', c, `${c.id}|${pf.id}`, {
        since: pf.at,
        why: `A payment on this case was flagged as recorded in error on ${dateWord(pf.at)}.`,
        todo: 'An admin checks the payment and uses Undo on the payment row if it is wrong.',
      });
    }
    const ua = newest(c.notes, NOTE.undoAlarm);
    if (ua && !after(c.notes, NOTE.paymentRemoved, ua.at)) {
      add('payment-flag', c, `${c.id}|${ua.id}`, {
        since: ua.at,
        why: `A payment undo did not finish cleanly on ${dateWord(ua.at)}: "${oneLine(ua.text.replace(/^\W+/, ''), 110)}"`,
        todo: 'An admin checks the client\'s Retainer Paid date and payment row now.',
      });
    }
  }

  function other(c, n, why, todo) {
    add('other-warning', c, `${c.id}|${n.id}`, { since: n.at, why, todo });
  }

  /** The case has no document checklist: say why, once. */
  function checklistProblem(c, notes) {
    const family = [NOTE.hold, NOTE.started, NOTE.finalReport, NOTE.actionReport, NOTE.subtypeMissing, NOTE.subtypeWrong,
      NOTE.seedFailed, NOTE.reseedFailed, NOTE.stateUnreadable, NOTE.paymentUnverified, NOTE.checklistOk, NOTE.paidPastDocs];
    let latest = notes.find((n) => family.some((re) => re.test(n.text))) || null;
    // A re-seed that failed for want of a usable Sub Type ("No code schema
    // registered"): the Sub Type note still says what to do (and keeps its key).
    // Any other failure is a new problem with its own item.
    if (latest && NOTE.reseedFailed.test(latest.text) && /No code schema registered/i.test(latest.text)) {
      const sub = notes.find((n) => n.at <= latest.at && (NOTE.subtypeMissing.test(n.text) || NOTE.subtypeWrong.test(n.text)));
      if (sub && !after(notes, NOTE.checklistOk, sub.at)) latest = sub;
    }
    const t = latest ? latest.text : '';
    const fp = (tag) => `${c.id}|${tag}|${latest ? latest.id : ''}`;

    if (latest && NOTE.paidPastDocs.test(t)) {
      // Marked Paid after staff moved the case past Document Collection: the
      // app never onboarded it (by design — it is staff's), and it has no checklist.
      if (!isPaid(c)) return;
      add('no-checklist', c, fp('paid-past-docs'), {
        since: latest.at,
        why: `Marked Paid on ${dateWord(latest.at)} while the case was already at "${c.stage}" — the app did not start onboarding, and the case has no document checklist.`,
        todo: 'If the agreement is fully signed and the client still has documents to send, flip Re-seed Checklist → Run, and use Resend portal access on the case page if they never got "Your case is ready". Otherwise mark this handled.',
      });
      return;
    }
    if (latest && NOTE.hold.test(t)) {
      if (!isPaid(c)) return;                                  // no longer paid: nothing waits on signatures
      const missing = heldFor(t) || 'the signatures';
      add('on-hold', c, fp('hold'), BEFORE_DOCS.includes(c.stage) ? {
        since: latest.at,
        why: `Marked Paid, but onboarding has been on hold since ${dateWord(latest.at)}, waiting for: ${missing}.`,
        todo: todoForHold(missing),
      } : {
        // Staff moved the case on by hand; the app never restarts onboarding from here.
        since: latest.at,
        why: `Onboarding was put on hold on ${dateWord(latest.at)} (waiting for: ${missing}), and the case has since moved on to "${c.stage}" without it — there is no document checklist.`,
        todo: 'If the agreement is fully signed now and the client still has documents to send, flip Re-seed Checklist → Run, and use Resend portal access on the case page if they never got "Your case is ready". Otherwise mark this handled.',
      });
      return;
    }
    if (latest && (NOTE.subtypeMissing.test(t) || NOTE.subtypeWrong.test(t))) {
      // Worded from the case as it is NOW: staff may have set the Sub Type since
      // (it builds by itself only at Document Collection Started).
      const quoted = NOTE.subtypeWrong.test(t) ? s((/[“"]([^”"]+)[”"] is not a Sub Type of|selected \([“"]([^”"]+)[”"]\)/.exec(t) || []).slice(1).find(Boolean)) : '';
      const fixedSince = c.subType && (NOTE.subtypeMissing.test(t) || (quoted && norm(quoted) !== norm(c.subType)));
      add('subtype', c, fp('subtype'), fixedSince ? {
        since: latest.at,
        why: `The Case Sub Type is now "${c.subType}", but the document checklist has not been built.`,
        todo: 'Flip Re-seed Checklist → Run on the Client Master. If it fails, tell an admin.',
      } : {
        since: latest.at,
        why: !c.subType
          ? `The Case Sub Type is blank, and ${c.caseType || 'this case type'} has more than one checklist, so the document checklist was not made.`
          : `The Case Sub Type "${c.subType}" does not fit ${c.caseType || 'this case type'}, so the document checklist was not made.`,
        todo: 'Set the correct Case Sub Type on this case. At Document Collection Started the checklist then builds by itself; otherwise flip Re-seed Checklist → Run.',
      });
      return;
    }
    if (latest && (NOTE.seedFailed.test(t) || NOTE.reseedFailed.test(t))) {
      add('no-checklist', c, fp('seed'), {
        since: latest.at,
        why: `Making the document checklist failed on ${dateWord(latest.at)}.`,
        todo: 'Flip Re-seed Checklist → Run on the Client Master. If it fails again, tell an admin.',
      });
      return;
    }
    if (latest && NOTE.actionReport.test(t)) {
      add('not-started', c, fp('action'), {
        since: latest.at,
        why: `The app could not start onboarding on ${dateWord(latest.at)}: "${oneLine(t.replace(/^[\s\S]*?automatically\W*/i, ''), 110)}"`,
        todo: todoForActionReport(t),
      });
      return;
    }
    if (latest && NOTE.started.test(t) && now - latest.at < GRACE_SETUP_MS) return;   // being built right now
    const recentlyPaid = (c.paidDate && now - c.paidDate < GRACE_PAID_DAY_MS) || now - c.created < GRACE_SETUP_MS;
    const explained = latest && (NOTE.finalReport.test(t) || NOTE.stateUnreadable.test(t) || NOTE.paymentUnverified.test(t) || NOTE.started.test(t));
    if (isPaid(c) && BEFORE_DOCS.includes(c.stage) && !recentlyPaid && !isLegacy(c)) {
      add('no-checklist', c, fp('paid'), {
        since: c.paidDate || c.created,
        why: `Payment Status is Paid and the stage is ${c.stage ? `"${c.stage}"` : 'blank'}, but the case has no document checklist${explained ? ` (the app noted on ${dateWord(latest.at)}: "${oneLine(t.replace(/^\W+/, ''), 90)}")` : ''}.`,
        todo: c.stage === DCS
          ? 'Flip Re-seed Checklist → Run to build the checklist, and check the client received "Your case is ready" (Resend portal access on the case page).'
          : 'Set the Case Stage to Document Collection Started — the intake email, checklist and questionnaire then start by themselves.',
      });
      return;
    }
    if (explained && NOTE.finalReport.test(t)) {
      add('no-checklist', c, fp('final'), {
        since: latest.at,
        why: `The app did not restart onboarding on ${dateWord(latest.at)} and the case has no document checklist: "${oneLine(t.replace(/^[\s\S]*?automatically\W*/i, ''), 110)}"`,
        todo: 'If the client needs to upload documents, flip Re-seed Checklist → Run, and use Resend portal access on the case page if they never got "Your case is ready".',
      });
    }
  }
}

/** Which refs need a Documents-board check (the rest are never asked). */
function refsNeedingChecklist(cases) {
  const family = [NOTE.hold, NOTE.finalReport, NOTE.actionReport, NOTE.subtypeMissing, NOTE.subtypeWrong,
    NOTE.seedFailed, NOTE.reseedFailed, NOTE.stateUnreadable, NOTE.paymentUnverified, NOTE.started, NOTE.paidPastDocs];
  const refs = new Set();
  for (const c of cases) {
    if (!c.ref || isTestCase(c) || isClosed(c)) continue;
    if (isDocsOutsideApp(c.caseType)) continue;   // H & C, Faran 2026-12-24: no checklist in the app — never asked
    if ((isPaid(c) && BEFORE_DOCS.includes(c.stage) && !isLegacy(c)) || c.notes.some((n) => family.some((re) => re.test(n.text)))) refs.add(c.ref);
    // a legacy case set up for the document reminders (a typed deadline): its rows matter too
    else if (isPaid(c) && c.stage === DCS && isLegacy(c) && s(c.deadlineType)) refs.add(c.ref);
  }
  return [...refs];
}

/** Which refs need their working folders checked (a "could not create" note), with the one folder each. */
function refsNeedingWorkFolders(cases, folders) {
  if (!folders) return [];
  const out = [];
  for (const c of cases) {
    if (!c.ref || isTestCase(c) || isClosed(c) || !c.notes.some((n) => NOTE.workFoldersFailed.test(n.text))) continue;
    const hits = folders.filter((f) => s(f.name).endsWith(` - ${c.ref}`));
    if (hits.length === 1 && !out.some((x) => x.ref === c.ref)) out.push({ ref: c.ref, folderId: hits[0].id });
  }
  return out;
}

/** "handled" notes on a case → the item keys they cover. */
function handledKeys(notes) {
  const keys = new Set();
  for (const n of notes) { const m = NOTE.handled.exec(n.text); if (m) keys.add(m[1]); }
  return keys;
}

/** One Cases-board item from Monday → the fields the rules read. */
function parseCase(item) {
  const cv = {}, raw = {};
  for (const c of item.column_values || []) { cv[c.id] = s(c.text); raw[c.id] = c.value; }
  const paid = cv[COL.paidDate] ? tms(`${cv[COL.paidDate].slice(0, 10)}T12:00:00Z`) : 0;
  return {
    id: s(item.id), name: s(item.name), groupId: s(item.group && item.group.id), groupTitle: s(item.group && item.group.title),
    created: tms(item.created_at),
    ref: cv[COL.ref], caseType: cv[COL.caseType], subType: cv[COL.subType],
    stage: cv[COL.stage], payment: cv[COL.payment], paidDate: paid, deadlineType: cv[COL.deadlineType],
    actualDeadline: s(cv[COL.actualDeadline]).slice(0, 10), docUploaded: s(cv[COL.docUploaded]), lastActivity: s(cv[COL.lastActivity]).slice(0, 10),
    promised: s(cv[COL.promised]).slice(0, 10), qStatus: cv[COL.qStatus],
    manager: cv[COL.manager], managerSet: !!cv[COL.manager], submissionSet: !!cv[COL.submissionTeam],
    assignees: caseAccess.assigneesFromColumnValues(raw),
    notes: caseNotes(item.updates),
    notesFull: (item.updates || []).length >= NOTES_LIMIT,     // the window may hide older notes
  };
}

// ─── I/O (one seam, so tests never reach Monday or OneDrive) ─────────────────
/**
 * Switch MONDAY_TRIM_NEEDS_ATTENTION = off | on (anything else, or unset, is off), read once at the
 * start of each check (buildSnapshot) — one check never mixes the two ways.
 * on — the same reads in fewer Monday calls: the Cases board 100 rows a page (not 25), and the
 *      per-case look-ups (checklist there? family members, checklist member types, newest checklist
 *      row, balances owed) 25 to a request. A request that fails, or a case it did not answer, is
 *      asked again on its own, exactly as before — so every answer, and every "could not be
 *      checked" count, is the same. Same list, same lines.
 * off — exactly as before.
 */
function trimOn() { return String(process.env.MONDAY_TRIM_NEEDS_ATTENTION || '').trim().toLowerCase() === 'on'; }
const BATCH_SIZE = 25;                           // look-ups in one request (switch on)
// One look-up of a board's rows for one case number (the text before and after is the same
// for the single read and for each part of a batched read, so they can never drift apart).
const byRefQuery = (limit, col, select, v) =>
  'items_page_by_column_values(limit:' + limit + ', board_id:$b, columns:[{column_id:"' + col + '", column_values:[' + v + ']}]){ items{ ' + select + ' } }';
const CHECKLIST_ONE = [1, EXEC_REF_COL, 'id'];                                    // hasChecklist
const CHECKLIST_NEWEST = [500, EXEC_REF_COL, 'created_at'];                       // newestChecklistRowAt
const CHECKLIST_TYPES = [500, EXEC_REF_COL, 'column_values(ids:["text_mm26jcv7"]){ text }'];   // checklistMemberTypes
const familyLookup = () => {
  const fm = require('../data/familyMembersBoard.json');
  return { boardId: fm.boardId, spec: [100, fm.columns.caseReference, 'column_values(ids:["' + fm.columns.memberType + '"]){ text }'] };
};
/** The single read (today's): the rows, [] when none. */
async function readByRef(boardId, [limit, col, select], ref) {
  const d = await mondayApi.query('query($b:ID!,$v:String!){ ' + byRefQuery(limit, col, select, '$v') + ' }', { b: String(boardId), v: ref });
  return (d && d.items_page_by_column_values && d.items_page_by_column_values.items) || [];
}
/**
 * The same read for up to BATCH_SIZE refs in one request (switch on): ref → rows, for each ref the
 * answer carries. A ref whose part is missing or null is left out (it is asked again on its own).
 * A failed request throws (mondayApi.query throws on any GraphQL error, partial data or not).
 */
async function readByRefMany(boardId, [limit, col, select], refs) {
  const vars = { b: String(boardId) };
  refs.forEach((ref, i) => { vars[`v${i}`] = ref; });
  const d = await mondayApi.query(
    'query($b:ID!,' + refs.map((_, i) => `$v${i}:String!`).join(',') + '){ ' + refs.map((_, i) => `a${i}: ` + byRefQuery(limit, col, select, `$v${i}`)).join(' ') + ' }', vars);
  const out = new Map();
  refs.forEach((ref, i) => { const page = d && d[`a${i}`]; if (page) out.set(ref, page.items || []); });
  return out;
}
const mapValues = (m, fn) => new Map([...m].map(([k, v]) => [k, fn(v)]));
// What a read's rows mean (shared by the single and the batched read).
const hasRows = (rows) => rows.length > 0;
const newestAt = (rows) => rows.reduce((m, r) => Math.max(m, tms(r.created_at)), 0);
const firstTexts = (rows) => new Set(rows.map((r) => s(r.column_values && r.column_values[0] && r.column_values[0].text)).filter(Boolean));
/** Part-paid milestones with a balance, on these leads. */
function balancesOf(leads) {
  const ms = require('./milestonePaymentService');
  const out = [];
  for (const lead of leads) {
    for (const m of ms.milestoneStates(lead, '', [])) {
      if (m.status !== 'partial' || !(m.balanceCents > 0)) continue;
      const last = (m.payments || [])[(m.payments || []).length - 1];
      out.push({ leadId: s(lead.id), index: m.index, label: m.label || `Milestone ${m.index + 1}`, paidCents: m.paidCents, totalCents: m.totalCents, balanceCents: m.balanceCents, lastPaidAt: last ? last.paidAt : '' });
    }
  }
  return out;
}

const io = {
  now: () => Date.now(),
  /** Every Cases board row. `pageSize` 25 (as always) or 100 (switch on); the same rows, in the same order. */
  async readCases({ pageSize = 25 } = {}) {
    const ITEMS = `cursor items{ id name created_at group{ id title } column_values(ids:${JSON.stringify(FETCH_COLS)}){ id text value } updates(limit:${NOTES_LIMIT}){ id created_at text_body } }`;
    const maxPages = 5000 / pageSize;              // 200 pages of 25 = 50 of 100: the same 5,000-row stop
    const all = []; let cursor = null; let pages = 0;
    do {
      const d = cursor
        ? await mondayApi.query(`query($c:String!){ boards(ids:["${clientMasterBoardId}"]){ items_page(limit:${pageSize}, cursor:$c){ ${ITEMS} } } }`, { c: cursor })
        : await mondayApi.query(`{ boards(ids:["${clientMasterBoardId}"]){ items_page(limit:${pageSize}){ ${ITEMS} } } }`);
      const page = d && d.boards && d.boards[0] && d.boards[0].items_page;
      if (!page) throw new Error('the Cases board could not be read');
      all.push(...(page.items || []));
      cursor = page.cursor || null;
      if (++pages > maxPages) throw new Error('the Cases board listing did not end');
    } while (cursor);
    return all;
  },
  /**
   * Up to DEEP_NOTES_LIMIT notes per case, 10 cases a query; a failed batch costs only its own cases.
   * `parallel`: how many of those queries run at a time (1 = one after another, as it always was).
   */
  async readDeepNotes(itemIds, { parallel = 1 } = {}) {
    const notes = new Map(), failed = [];
    const batches = [];
    for (let i = 0; i < itemIds.length; i += 10) batches.push(itemIds.slice(i, i + 10));
    await eachLimited(batches, Math.max(1, Number(parallel) || 1), async (ids) => {
      try {
        const d = await mondayApi.query(`query($ids:[ID!]){ items(ids:$ids, limit:${ids.length}){ id updates(limit:${DEEP_NOTES_LIMIT}){ id created_at text_body } } }`, { ids });
        for (const it of (d && d.items) || []) notes.set(s(it.id), it.updates || []);
      } catch (_) { failed.push(...ids); }
    });
    return { notes, failed };
  },
  /** When the case's newest checklist row was made (ms), or 0 when it has none. */
  async newestChecklistRowAt(ref) {
    return newestAt(await readByRef(executionBoardId, CHECKLIST_NEWEST, ref));
  },
  async newestChecklistRowAtMany(refs) { return mapValues(await readByRefMany(executionBoardId, CHECKLIST_NEWEST, refs), newestAt); },
  /** The Member Types on the Family Members board for a case (a Set; empty when none). */
  async familyTypes(ref) {
    const { boardId, spec } = familyLookup();
    return firstTexts(await readByRef(boardId, spec, ref));
  },
  async familyTypesMany(refs) { const { boardId, spec } = familyLookup(); return mapValues(await readByRefMany(boardId, spec, refs), firstTexts); },
  /**
   * The member types on the case's questionnaire list (a Set; EMPTY when the
   * case has no list yet — the questionnaire then shows the board's members,
   * and this is only asked for a case whose board has no spouse/child). READ
   * only: never seeds or saves a list. A failed read throws.
   */
  async manifestMemberTypes(ref, clientName) {
    const members = await require('./htmlQuestionnaireService').readMembersManifest({ clientName, caseRef: ref });
    return new Set((members || []).filter((m) => m && m.key !== 'primary').map((m) => s(m.type)).filter(Boolean));
  },
  /** The member types on the case's document checklist (Applicant Type of each row) — a Set; empty when it has none. */
  async checklistMemberTypes(ref) {
    return firstTexts(await readByRef(executionBoardId, CHECKLIST_TYPES, ref));
  },
  async checklistMemberTypesMany(refs) { return mapValues(await readByRefMany(executionBoardId, CHECKLIST_TYPES, refs), firstTexts); },
  /** Part-paid milestones with a balance on the leads linked to a case (READ only). */
  async leadBalances(itemId) {
    return balancesOf(await require('./leadService').findAllByColumnValue('clientMasterItemId', String(itemId)));
  },
  /** The same for up to 25 cases in one request (switch on): case id → balances, for each case the answer carries. */
  async leadBalancesMany(itemIds) {
    const leads = await require('./leadService').findAllByColumnValueMany('clientMasterItemId', itemIds.map(String));
    const out = new Map();
    for (const id of itemIds) if (leads.has(String(id))) out.set(id, balancesOf(leads.get(String(id))));
    return out;
  },
  async hasChecklist(ref) {
    return hasRows(await readByRef(executionBoardId, CHECKLIST_ONE, ref));
  },
  async hasChecklistMany(refs) { return mapValues(await readByRefMany(executionBoardId, CHECKLIST_ONE, refs), hasRows); },
  listRootFolders: () => require('./oneDriveService').listCaseFoldersInRoot(),
  /** The client records (Lead Board) — the shared, cached list the pages use (leadSnapshot); never a board read of its own. */
  leads: () => require('./leadSnapshot').leads(),
  /** When the list io.leads() just gave was read (ms), if it is an OLDER copy handed out because the Lead Board could not be re-read; 0 = current. */
  leadsOldCopyAt: (list) => require('./leadSnapshot').servedStale(list),
  /**
   * The "Cancel reason" text of these client records: Map(id → text, '' = none). Asked ONLY for records whose
   * Booking Status is "Cancelled" (none on a normal day → no call). The column not made yet → every one is ''
   * with no call (the app has never cancelled anything). A failed read throws.
   */
  async cancelReasons(ids) {
    const out = new Map();
    const col = s(require('../data/newLeadsBoard.json').columns.cancelReason);
    if (!col) { for (const id of ids) out.set(s(id), ''); return out; }
    for (let i = 0; i < ids.length; i += 25) {
      const chunk = ids.slice(i, i + 25).map(String);
      const d = await mondayApi.query(`query($ids:[ID!]){ items(ids:$ids, limit:${chunk.length}){ id column_values(ids:${JSON.stringify([col])}){ id text } } }`, { ids: chunk });
      for (const it of (d && d.items) || []) out.set(s(it.id), s(((it.column_values || [])[0] || {}).text));
    }
    return out;
  },
  /**
   * The automatic cancel's last run, with its lists of what is unfinished / due / would be done — while that
   * feature is report or on. Switched off: null, and its file is not even loaded. Nothing is read: it is memory.
   */
  consultCancelRun: () => (require('../../config/features').consultAutoCancelActive() ? require('./consultAutoCancelService').lastRun() : null),
  /** The Reminder Templates board's problems: [{ row, reason, board }] — board: true = the board itself (not found / unreadable / no Subject or Body column), row = '' then. No read at all when the board env is unset; otherwise the templates' own cached load (half an hour; a few minutes after a read failure). */
  async reminderTemplateProblems() {
    if (!s(process.env.MONDAY_REMINDER_TEMPLATES_BOARD_ID)) return [];
    await reminderTemplates.loadTemplates();
    return reminderTemplates.diagnostics().map((d) => ({ row: d.row, reason: d.reason || (d.problems || []).join('; '), board: !!d.board }));
  },
  async workFoldersPresent(folderId) {
    const r = await require('./oneDriveService').ensureCaseWorkFolders({ folderId, dryRun: true });   // list only
    return !(r.wouldCreate || []).length;
  },
  async postNote(itemId, body) {
    await mondayApi.query('mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }', { i: String(itemId), b: body });
  },
  /** The Client ID check's lines (clientIdHealer) — [] while CLIENT_IDS is off (no read at all then). */
  clientIdProblems: () => require('./clientIdHealer').problemsForNeedsAttention(),
};

/** Run fn over items, `n` at a time; each result or the error is kept per item. */
async function eachLimited(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { results[i] = { ok: true, value: await fn(items[i]) }; } catch (err) { results[i] = { ok: false, error: err }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return results;
}

/**
 * The same answers as eachLimited(keys, parallel, one), in fewer requests (switch on): `many(chunk)`
 * asks BATCH_SIZE keys in one request (`parallel` requests at a time) and gives a Map key → answer.
 * A request that throws, or a key its Map leaves out, is asked again with `one(key)` (`parallel` at a
 * time) — today's single read, so it ends answered, or failed, exactly as it would have. Keys are unique.
 */
async function lookupBatched(keys, parallel, many, one, label = 'look-up') {
  const chunks = [];
  for (let i = 0; i < keys.length; i += BATCH_SIZE) chunks.push(keys.slice(i, i + BATCH_SIZE));
  const got = new Map();
  const batchAnswers = await eachLimited(chunks, parallel, async (chunk) => {
    const m = await many(chunk);
    for (const k of chunk) if (m && m.has(k)) got.set(k, m.get(k));
  });
  // one line per kind when a batch failed, so a batch that breaks every day is seen in the logs
  const failed = batchAnswers.filter((a) => !a.ok);
  if (failed.length) {
    console.warn(`[NeedsAttention] ${label}: ${failed.length} of ${chunks.length} batch request(s) failed, asked one by one instead: ${s(failed[0].error && failed[0].error.message)}`);
  }
  const rest = keys.filter((k) => !got.has(k));
  const restAnswers = await eachLimited(rest, parallel, one);
  const restByKey = new Map(rest.map((k, i) => [k, restAnswers[i]]));
  return keys.map((k) => (got.has(k) ? { ok: true, value: got.get(k) } : restByKey.get(k)));
}

/** Work the whole list out (no caching here). */
/**
 * The Client ID check's lines as list items. PURE. They carry no case row (admins and
 * staff who see every case only); a line about a case names its case number, and its
 * "handled" note goes on the case; a line about a client record carries the record only
 * as noteItemId (stripped before any page sees it).
 */
function clientIdEntries(lines) {
  const out = [];
  for (const p of lines || []) {
    if (!p || !CLIENT_ID_KINDS[p.kind] || !s(p.fingerprint)) continue;
    const cm = s(p.cmItemId);
    out.push({
      key: keyOf(s(p.fingerprint)), kind: p.kind,
      itemIds: cm ? [cm] : [], caseRef: s(p.caseRef), client: s(p.client), stage: '', payment: '', manager: '', rows: [],
      since: tms(p.since) ? iso(tms(p.since)) : '',
      why: s(p.why), todo: s(p.todo),
      ...(s(p.caseRef) ? {} : { linkLabel: s(p.label) || 'Clients board' }),
      // where "Mark handled" writes its note, in words (ux review #6): a case with no number → its Client Master row;
      // a client record → its Clients board row (never "the client's record", which elsewhere means the consultation record)
      ...(s(p.caseRef) ? {} : { noteOn: cm ? 'the case row on Client Master' : "the client's row on the Clients board" }),
      noteItemId: cm || s(p.accountItemId),
    });
  }
  return out;
}

async function buildSnapshot() {
  const startedAt = io.now();
  const partial = [];
  // Switch MONDAY_TRIM_NEEDS_ATTENTION, read once here: on → the same reads in fewer Monday calls.
  const trim = trimOn();
  // off: each look-up on its own, `n` at a time (as always); on: 25 to a request, then on its own for what is left.
  const lookup = (keys, n, one, many, label) => (trim ? lookupBatched(keys, n, many, one, label) : eachLimited(keys, n, one));
  const cases = (await (trim ? io.readCases({ pageSize: 100 }) : io.readCases())).map(parseCase);

  // A live case with more notes than the first read holds: read further back,
  // so an older warning (or "handled" note) still counts.
  const deepDone = new Set();
  const deepFailed = new Set();
  const needDeep = cases.filter((c) => c.notesFull && !isTestCase(c) && !isClosed(c)).map((c) => c.id);
  if (needDeep.length) {
    const { notes: more, failed } = await io.readDeepNotes(needDeep);
    for (const c of cases) if (more.has(c.id)) { c.notes = caseNotes(more.get(c.id)); deepDone.add(c.id); }
    for (const id of failed) deepFailed.add(id);
  }

  let folders = null;
  try { folders = await io.listRootFolders(); }
  catch (err) { partial.push(`OneDrive folders could not be checked (${oneLine(err.message, 120)}).`); }

  const checklist = new Map();
  const refs = refsNeedingChecklist(cases);
  const answers = await lookup(refs, 4, (ref) => io.hasChecklist(ref), (chunk) => io.hasChecklistMany(chunk), 'checklist check');
  let unknown = 0;
  refs.forEach((ref, i) => { checklist.set(ref, answers[i].ok ? answers[i].value : null); if (!answers[i].ok) unknown++; });
  if (unknown) partial.push(`${unknown} case${unknown === 1 ? '' : 's'} could not be checked for a document checklist.`);

  const workFolders = new Map();
  const wfTargets = refsNeedingWorkFolders(cases, folders);
  const wfAnswers = await eachLimited(wfTargets, 3, (t) => io.workFoldersPresent(t.folderId));
  wfTargets.forEach((t, i) => workFolders.set(t.ref, wfAnswers[i].ok ? wfAnswers[i].value : null));

  // Accompanying-family sub types: who is on the Family Members board?
  const family = new Map();
  const famCheckRefs = new Set(cases.filter((c) => needsFamilyCheck(c)).map((c) => c.ref));
  // …and the Super Visa cases named for two people (the board read only — no checklist/questionnaire read)
  const famRefs = [...new Set([...famCheckRefs, ...cases.filter((c) => needsSecondParentCheck(c)).map((c) => c.ref)])];
  const famAnswers = await lookup(famRefs, 4, (ref) => io.familyTypes(ref), (chunk) => io.familyTypesMany(chunk), 'family members');
  let famUnknown = 0;
  famRefs.forEach((ref, i) => { family.set(ref, famAnswers[i].ok ? famAnswers[i].value : null); if (!famAnswers[i].ok) famUnknown++; });
  // …and for those with no spouse/child on the board, does the CHECKLIST have
  // them anyway? (A checklist built the old Template-board way lists every
  // member type whatever the board says — those cases are not missing family.)
  const checklistFamily = new Map();
  const noFamRefs = famRefs.filter((ref) => famCheckRefs.has(ref) && family.get(ref) instanceof Set && !ACCOMPANYING_TYPES.some((t) => family.get(ref).has(t)));
  const clAnswers = await lookup(noFamRefs, 4, (ref) => io.checklistMemberTypes(ref), (chunk) => io.checklistMemberTypesMany(chunk), 'checklist member types');
  noFamRefs.forEach((ref, i) => { checklistFamily.set(ref, clAnswers[i].ok ? clAnswers[i].value : null); if (!clAnswers[i].ok) famUnknown++; });
  // …and does the questionnaire? (it decides the wording, and whether a
  // checklist that lists the family is seen by the client at all)
  const manifestFamily = new Map();
  const mfRefs = noFamRefs.filter((ref) => checklistFamily.get(ref) instanceof Set);
  const nameOf = (ref) => { const c = cases.find((x) => x.ref === ref && !isTestCase(x)); return c ? c.name : ''; };
  const mfAnswers = await eachLimited(mfRefs, 3, (ref) => io.manifestMemberTypes(ref, nameOf(ref)));
  mfRefs.forEach((ref, i) => { manifestFamily.set(ref, mfAnswers[i].ok ? mfAnswers[i].value : null); if (!mfAnswers[i].ok) famUnknown++; });
  if (famUnknown) partial.push(`${famUnknown} case${famUnknown === 1 ? '' : 's'} could not be checked for family members.`);

  // A re-seed failure on a case that has a checklist: was the checklist built after it?
  const checklistNewest = new Map();
  const rfRefs = [...new Set(cases.filter((c) => c.ref && !isTestCase(c) && !isClosed(c) && checklist.get(c.ref) === true && (() => {
    const rf = newest(c.notes, NOTE.reseedFailed);
    return rf && !after(c.notes, NOTE.checklistOk, rf.at);
  })()).map((c) => c.ref))];
  const rfAnswers = await lookup(rfRefs, 3, (ref) => io.newestChecklistRowAt(ref), (chunk) => io.newestChecklistRowAtMany(chunk), 'newest checklist row');
  rfRefs.forEach((ref, i) => checklistNewest.set(ref, rfAnswers[i].ok ? rfAnswers[i].value : null));

  // Balances still owed at submission: the leads of cases from Submission Preparation on (few).
  const balances = new Map();
  const balTargets = cases.filter(needsBalanceCheck);
  const balAnswers = await lookup(balTargets.map((c) => c.id), 4, (id) => io.leadBalances(id), (chunk) => io.leadBalancesMany(chunk), 'balance');
  let balUnknown = 0;
  balTargets.forEach((c, i) => { balances.set(c.id, balAnswers[i].ok ? balAnswers[i].value : null); if (!balAnswers[i].ok) balUnknown++; });
  if (balUnknown) partial.push(`${balUnknown} case${balUnknown === 1 ? '' : 's'} at submission could not be checked for a balance still owed.`);

  // The Reminder Templates board (block 2): rows the reminders could not use (nothing is read when the board is not set up).
  let templateProblems = [];
  try { templateProblems = await io.reminderTemplateProblems(); }
  catch (err) { partial.push(`The Reminder Templates board could not be checked (${oneLine(err.message, 120)}).`); }

  // The client records (the shared lead list): paid, but no signed date.
  // …and a follow-up date that has passed (or is missing). One read, two rules: when it fails neither
  // was checked. The first line says so in the words it always had; the follow-up half is said in a
  // line of its own (partialAlso — the page shows both), so no item is silently missing.
  let leads = [];
  const partialAlso = [];
  try {
    leads = (await io.leads()) || [];
    // The Lead Board could not be re-read and an older copy was handed out (the shared list does that
    // rather than fail): the two rules run on it — an old list is better than none — and the page is
    // told, instead of a list that reads as checked (review 2026-11-23).
    const oldCopyAt = io.leadsOldCopyAt(leads);
    if (oldCopyAt) partial.push(`The client records could not be read just now, so an older copy (from ${torontoTime(oldCopyAt)}) was used: a payment without a signed date or a follow-up date changed since then may be missing, or still listed.`);
  } catch (err) {
    partial.push(`The client records could not be checked for a payment without a signed date (${oneLine(err.message, 120)}).`);
    partialAlso.push('Follow-up dates could not be checked either, so a missed follow-up may be missing from the list.');
  }

  // A cancelled consultation: who cancelled it is read off the record's "Cancel reason" — for those records only.
  let cancelReasons = null;
  const cancelledIds = leads.filter((l) => l && s(l.bookingStatus) === 'Cancelled' && s(l.id)).map((l) => s(l.id));
  if (cancelledIds.length) {
    try { cancelReasons = await io.cancelReasons(cancelledIds); }
    catch (err) { partial.push(`Why ${cancelledIds.length === 1 ? 'a consultation was' : `${cancelledIds.length} consultations were`} cancelled could not be read (${oneLine(err.message, 120)}); the line${cancelledIds.length === 1 ? '' : 's'} say so.`); }
  }

  // The automatic cancel's own lines (null while it is switched off — nothing is loaded or read).
  let consultCancel = null;
  try { consultCancel = io.consultCancelRun(); }
  catch (err) { partial.push(`The automatic cancel's list could not be read (${oneLine(err.message, 120)}).`); }

  const entries = detect({ cases, checklist, folders, workFolders, checklistNewest, family, checklistFamily, manifestFamily, balances, templateProblems, leads, cancelReasons, consultCancel, now: io.now() });

  // The Client ID check (2026-11-25): its lines, while CLIENT_IDS is report or on.
  try { entries.push(...clientIdEntries(await io.clientIdProblems())); }
  catch (err) { partial.push(`Client IDs could not be checked (${oneLine(err.message, 120)}).`); }

  // "Handled" notes: from the notes read, plus a deeper read for an item on a
  // case whose notes were not read far back yet (an older handled note must count).
  const handled = new Set();
  const byId = new Map(cases.map((c) => [c.id, c]));
  for (const c of cases) for (const k of handledKeys(c.notes)) handled.add(k);
  const deep = [...new Set(entries.filter((e) => !handled.has(e.key)).flatMap((e) => e.itemIds))]
    .filter((id) => byId.get(id) && byId.get(id).notesFull && !deepDone.has(id));
  if (deep.length) {
    const { notes: more, failed } = await io.readDeepNotes(deep);
    for (const [id, ups] of more) { deepFailed.delete(id); for (const k of handledKeys(caseNotes(ups))) handled.add(k); }
    for (const id of failed) deepFailed.add(id);
  }
  // An item about a client record: its "handled" note is on the record itself — whether or not the
  // record has a case row today (the key is the same either way, so a note left while it had no case
  // must still count once a case is linked, and the other way round — review 2026-11-10). A record
  // whose linked case is not among the live cases is read there too (handled on the case, case moved off the board).
  const stillOpen = entries.filter((e) => e.leadId && !handled.has(e.key));
  const leadOnly = [...new Set(stillOpen.map((e) => e.leadId))];
  const movedCases = [...new Set(stillOpen.map((e) => (!e.rows.length && e.linkedCaseId) || '').filter(Boolean))];
  if (leadOnly.length) {
    // Every follow-up line is such an item and stays for days, so this read grows with the list (one query
    // per 10 records, at every check): the queries run LEAD_NOTES_PARALLEL at a time, not one after another
    // (review 2026-11-23). The notes are still read as far back as for a case — a "handled" note must be
    // found however many notes followed it.
    const { notes: more, failed } = await io.readDeepNotes(leadOnly, { parallel: LEAD_NOTES_PARALLEL });
    for (const [, ups] of more) for (const k of handledKeys(caseNotes(ups))) handled.add(k);
    if (movedCases.length) {
      // best-effort: the case may be deleted (nothing comes back) — never a warning of its own
      try { const r = await io.readDeepNotes(movedCases); for (const [, ups] of r.notes) for (const k of handledKeys(caseNotes(ups))) handled.add(k); } catch (_) { /* the record's own notes were read */ }
    }
    if (failed.length) partial.push(`Notes on ${failed.length} client record${failed.length === 1 ? '' : 's'} could not be read, so an item marked handled may show again.`);
  }
  // A Client ID line about a client record (no case): its "handled" note is on that record.
  const onRecords = [...new Set(entries.filter((e) => e.noteItemId && !e.itemIds.length && !handled.has(e.key)).map((e) => e.noteItemId))];
  if (onRecords.length) {
    const { notes: more, failed } = await io.readDeepNotes(onRecords);
    for (const [, ups] of more) for (const k of handledKeys(caseNotes(ups))) handled.add(k);
    if (failed.length) partial.push(`Notes on ${failed.length} client record${failed.length === 1 ? '' : 's'} on the Clients board could not be read, so a Client ID item marked handled may show again.`);
  }
  const nf = deepFailed.size;
  if (nf) partial.push(`Older notes on ${nf} case${nf === 1 ? '' : 's'} could not be read, so an older warning may be missing, or an item marked handled long ago may show again.`);

  const finishedAt = io.now();
  return {
    startedAt: iso(startedAt), checkedAt: iso(finishedAt), tookMs: finishedAt - startedAt,
    casesChecked: cases.filter((c) => !isTestCase(c)).length,
    entries: entries.filter((e) => !handled.has(e.key)),
    handledCount: entries.filter((e) => handled.has(e.key)).length,
    partial,
    partialAlso,   // what the same failed read left unchecked besides (follow-up dates) — shown after `partial`
  };
}

// ─── The snapshot ────────────────────────────────────────────────────────────
let _snap = null;                 // the last good list
let _running = null;              // the check in progress (one at a time)
let _lastStart = 0;
let _lastError = null;            // { at, message } of the last failed check
const _handledHere = new Map();   // key → ms marked by this process (until a newer check has read the note)
const _marking = new Set();       // keys being marked right now
const REFRESH_GAP_MS = 2 * 60 * 1000;            // between checks
const RETRY_GAP_MS = 20 * 1000;                  // after a check that FAILED
/** How long until another check may start (0 = now). */
function waitMs() {
  if (!_lastStart) return 0;
  return Math.max(0, (_lastError ? RETRY_GAP_MS : REFRESH_GAP_MS) - (io.now() - _lastStart));
}

/** Start a check (or join the one running). Resolves to the new snapshot; rejects if it failed. */
function refresh({ reason = '' } = {}) {
  if (_running) return _running;
  _lastStart = io.now();
  const started = _lastStart;
  _running = (async () => {
    try {
      const snap = await buildSnapshot();
      _snap = snap;
      _lastError = null;
      for (const [k, at] of _handledHere) if (at < started) _handledHere.delete(k);   // the new check read that note
      console.log(`[NeedsAttention] ${reason || 'check'}: ${snap.entries.length} item(s) across ${snap.casesChecked} case(s) in ${Math.round(snap.tookMs / 1000)}s${snap.partial.length ? ` — ${snap.partial.concat(snap.partialAlso || []).join(' ')}` : ''}`);
      return snap;
    } catch (err) {
      _lastError = { at: iso(io.now()), message: oneLine(err.message, 200) };
      console.error(`[NeedsAttention] ${reason || 'check'} failed:`, err.message);
      throw err;
    } finally {
      _running = null;
    }
  })();
  return _running;
}

/** Start a check in the background, never throwing. */
function kick(reason) { refresh({ reason }).catch(() => {}); }

/** The rows of an item this viewer may see (the Cases page's rule, per case row). */
function visibleRows(entry, viewer) {
  if (!viewer) return [];
  if (viewer.isAdmin || viewer.scope === 'all') return entry.rows;
  return entry.rows.filter((r) => caseAccess.viewerCanSee(r.assignees, viewer));
}

/**
 * The item as this viewer may see it, or null. An item spanning several cases
 * (one number on two cases, a folder) shown to someone who may see only some of
 * them names only those — never the other client.
 */
function shapeFor(entry, viewer, { opensRecords = false } = {}) {
  const { rows: _all, noteItemId: _note, ...out } = entry;   // noteItemId: a Clients record's Monday id — never sent to a page
  // A follow-up line (CLIENT_KINDS): every signed-in staff member — the owner's decision (2026-11-23).
  // It carries the client's name and the date, nothing else. A viewer limited to their own cases gets
  // it without "Mark handled" (noHandle: they cannot open the record to check, and a mark hides the
  // line from everybody; it leaves the list by itself once the date or the outcome is changed).
  // The link to the client's record, and the words that send the reader there, go ONLY to a viewer whose
  // tab opens that page (opensRecords: the request came with the team key — the route says so). Everyone
  // else gets the line with its label, no link, and what they can do: tell the person who does the retainers.
  if (isForAllStaff(entry)) {
    if (!viewer) return null;
    const shaped = seesEveryCase(viewer) ? out : { ...out, noHandle: true };
    if (opensRecords) return shaped;
    const { link: _link, ...noLink } = shaped;
    return { ...noLink, todo: followUpTodoWithoutRecord(entry) };
  }
  // A line only admins see (the automatic cancel's test-run lines).
  if ((CONSULT_CANCEL_KINDS[entry.kind] || {}).adminOnly && !(viewer && viewer.isAdmin)) return null;
  // An item about no case (a Reminder Templates board row): admins and viewers who see every case.
  if (!entry.rows.length) return viewer && (viewer.isAdmin || viewer.scope === 'all') ? out : null;
  const rows = visibleRows(entry, viewer);
  if (!rows.length) return null;
  if (rows.length === entry.rows.length) return out;
  return {
    ...out,
    itemIds: rows.map((r) => r.id),
    client: rows.map((r) => r.name).filter(Boolean).join(' / '),
    manager: [...new Set(rows.map((r) => r.manager).filter(Boolean))].join(', '),
    stage: rows[0].stage, payment: rows[0].payment,
    since: entry.kind === 'ref-duplicate' ? iso(Math.max(...rows.map((r) => r.created || 0))) : entry.since,
    why: entry.kind === 'ref-duplicate'
      ? `Case number ${entry.caseRef} is also on another case that is not assigned to you. The portal and the case folder can mix them up.`
      : `This case's OneDrive folder needs an admin's attention (it involves another case that is not assigned to you).`,
  };
}

/**
 * What the page shows this viewer. With `ensure`, a first view after a restart
 * starts the check (the page then polls). `opensRecords`: this viewer's tab can open
 * a client's record page (it holds the team key) — only then a follow-up line carries its link.
 */
function view(viewer, { ensure = false, opensRecords = false } = {}) {
  if (ensure && !_snap && !_running && !waitMs()) kick('first view');
  const entries = _snap
    ? _snap.entries.filter((e) => !_handledHere.has(e.key)).map((e) => shapeFor(e, viewer, { opensRecords })).filter(Boolean)
    : [];
  return {
    running: !!_running,
    checkedAt: _snap ? _snap.checkedAt : '',
    casesChecked: _snap ? _snap.casesChecked : 0,
    partial: _snap ? _snap.partial.concat(_snap.partialAlso || []) : [],
    error: _lastError,
    // The Client ID groups only while that check is on (report / on) or the list holds one of its lines.
    kinds: { ...KINDS, ...CLIENT_KINDS, ...((require('../../config/features').clientIdsActive() || entries.some((e) => CLIENT_ID_KINDS[e.kind])) ? CLIENT_ID_KINDS : {}),
      // The cancelled-consultation groups only when the list holds one of their lines (none = the answer is as it always was).
      ...(entries.some((e) => CONSULT_CANCEL_KINDS[e.kind]) ? CONSULT_CANCEL_KINDS : {}),
      // The pay-with-agreement group only when the list holds one of its lines.
      ...(entries.some((e) => PAY_AT_SEND_KINDS[e.kind]) ? PAY_AT_SEND_KINDS : {}) },
    entries,
  };
}

/**
 * How many follow-up lines the LAST check left on the list — for the "Process checks" card of Reporting
 * (round 3 step 7). It only looks at the list in memory: it never starts a check, reads nothing and waits
 * for nothing. Numbers and the check's time only — never a name, a key or a record id.
 *   checkedAt  when that check finished ('' = no check yet since the app started: nothing is known)
 *   due        lines "Follow-up date passed"
 *   noDate     lines "Follow-Up with no follow-up date" (the check lists them only while FOLLOWUP_DATE_REQUIRED is on)
 *   unchecked  true when that check could not read the client records at all, so it could not look at
 *              follow-up dates: the two numbers are then not a count of anything
 * A line marked handled here since the check is left out, exactly as on the list.
 */
function followUpCounts() {
  if (!_snap) return { checkedAt: '', due: 0, noDate: 0, unchecked: false };
  let due = 0, noDate = 0;
  for (const e of _snap.entries) {
    if (_handledHere.has(e.key)) continue;
    if (e.kind === 'followup-due') due++;
    else if (e.kind === 'followup-no-date') noDate++;
  }
  return { checkedAt: _snap.checkedAt, due, noDate, unchecked: !!(_snap.partialAlso && _snap.partialAlso.length) };
}

/**
 * "Check now". One check at a time; not again within two minutes of the last
 * one (20 seconds when the last one failed).
 */
function requestRefresh() {
  if (_running) return { started: false, running: true };
  const wait = waitMs();
  if (wait > 0) return { started: false, running: false, retryInSec: Math.ceil(wait / 1000), lastFailed: !!_lastError };
  kick('check now');
  return { started: true, running: true };
}

const escHtml = (t) => s(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The note "Mark handled" leaves on the case. Deliberately plain: it must never
 * read as one of the app's own notes (onboarding, checklist, payment, intake email)
 * — test/needsAttention.test.js checks it against every note scanner.
 */
function handledNoteBody(entry, actor) {
  const label = (kindInfo(entry.kind) || {}).label || entry.kind;
  const about = entry.caseRef || (CLIENT_KINDS[entry.kind] && entry.followUpDate) || (CONSULT_CANCEL_KINDS[entry.kind] && entry.slot) || '';   // the case number — or, for a follow-up line, the date it covers; for a cancelled consultation, its time
  return `✔ <b>Marked as handled</b> on the Summary page by ${escHtml(actor)} — ${escHtml(torontoTime(io.now()))} (Toronto). `
    + `Item: ${escHtml(label)}${about ? ` (${escHtml(about)})` : ''}. `
    + `It stays off the "Needs attention" list unless the problem comes back. Ref ${entry.key}`;
}

/**
 * Mark an item handled: a note on the case (the lasting record), and off the
 * list straight away.
 * @returns {Promise<{ ok: true, already?: boolean }>}
 * @throws err.status 404 (not on the list / not visible), 409 (being marked), 503 (no list yet)
 */
async function markHandled({ key, viewer, actor }) {
  const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };
  if (!_snap) {
    // A restart cleared the list: start working it out again (the page polls).
    if (!_running && !waitMs()) kick('mark handled after a restart');
    throw fail(503, 'The list is being worked out again after a server restart. It shows in about a minute and a half; then try again.');
  }
  const k = s(key);
  const entry = _snap.entries.find((e) => e.key === k);
  // An item about a client record with no case row: the note goes on the client's record (those who see every case).
  const onLead = !!(entry && !entry.rows.length && entry.leadId);
  // A Client ID item: the note goes on the client record (or the case) it is about (those who see every case).
  const onItem = !!(entry && !entry.rows.length && !onLead && entry.noteItemId);
  if (entry && !entry.rows.length && !onLead && !onItem) throw fail(409, 'This item is about no case, so there is nowhere to note it. It leaves the list by itself once the row on the Reminder Templates board is fixed.');
  const rows = entry ? visibleRows(entry, viewer) : [];
  // A follow-up line is shown to every signed-in staff member, but only those who see every case may mark it
  // handled: the mark is a note on the client's record and hides the line from everybody (see shapeFor).
  if (isForAllStaff(entry) && viewer && !seesEveryCase(viewer)) throw fail(403, 'Only an admin, or staff who see every case, can mark this handled. It leaves the list by itself once a new follow-up date is set or the outcome is changed.');
  if ((onLead || onItem) ? !(viewer && (viewer.isAdmin || viewer.scope === 'all')) : !rows.length) throw fail(404, 'This item is no longer on the list. Press Check now to see the current list.');
  if (_handledHere.has(k)) return { ok: true, already: true };
  if (_marking.has(k)) throw fail(409, 'Someone is marking this item right now.');
  _marking.add(k);
  try {
    // On a case this viewer may see (the note names only that case's item).
    await io.postNote(onLead ? entry.leadId : onItem ? entry.noteItemId : rows[0].id, handledNoteBody(entry, s(actor) || 'staff'));
    // An item about a client record that is on a case: the same note on the record too, so it stays
    // handled if the case is later unlinked, moved off the board or deleted. Best-effort — the case note is the record.
    if (!onLead && entry.leadId) {
      try { await io.postNote(entry.leadId, handledNoteBody(entry, s(actor) || 'staff')); }
      catch (err) { console.warn(`[NeedsAttention] handled note not copied to the client record ${entry.leadId}: ${err.message}`); }
    }
    _handledHere.set(k, io.now());
    return { ok: true };
  } finally {
    _marking.delete(k);
  }
}

/** Is it this hour in Toronto now? (the daily check runs from an hourly tick — see scheduler.js) */
function isTorontoHour(hour, ms = io.now()) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', hour: 'numeric', hourCycle: 'h23' }).format(new Date(ms)));
  return h === hour;
}

function _resetForTests() {
  _snap = null; _running = null; _lastStart = 0; _lastError = null; _handledHere.clear(); _marking.clear();
}

module.exports = {
  refresh, view, followUpCounts, requestRefresh, markHandled, isTorontoHour,
  detect, parseCase, caseNotes, newestPaymentNote, heldFor, handledKeys, handledNoteBody,   // pure
  refsNeedingChecklist, refsNeedingWorkFolders, buildSnapshot, trimOn, lookupBatched,
  io, KINDS, CLIENT_KINDS, CLIENT_ID_KINDS, CONSULT_CANCEL_KINDS, PAY_AT_SEND_KINDS, kindInfo, shapeFor, clientIdEntries, NOTE, COL, CLOSED_STAGES, BEFORE_DOCS, NOT_CASE_GROUPS, DEADLINE_SINCE, PAID_UNSIGNED_WORKING_DAYS, paidUnsignedGraceEnd, _resetForTests,
};
