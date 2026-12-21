'use strict';

/**
 * Every visible word of the new Leads page (LEADS_NEW_LOOK) that is not a category name (those are in
 * config/leadCategoryWords.js). Sources: decisions-final.md (WORDS 1-15, approved 12-19, win) and the design v3 new
 * words. Plain text only: no backtick, no dollar-brace, no backslash (the page script is built from these).
 */

const STAGES = Object.freeze({
  new: 'New', invite: 'Invite sent', reminder1: '1st reminder', reminder2: '2nd reminder', reminder3: '3rd reminder', expired: 'Expired',
});

module.exports = Object.freeze({
  TITLE: 'Leads',
  EXPORT_FILTERED: 'Export filtered',
  ADD_LEAD: '+ Add lead',
  // WORDS 15 (preview banner)
  PREVIEW_BANNER: 'Preview of the new Leads page — only people on the preview list see it.',
  BACK: 'Back to the current Leads page',
  // Date bar (owner 12-19: all the demo's buttons)
  DATE_RANGE: 'Date range',
  RANGES: Object.freeze({ all: 'All time', month: 'This month', last: 'Last month', last3: 'Last 3 months', ytd: 'Year to date' }),
  MONTH: 'Month', PICK_MONTH: 'Pick a month…', START: 'Start', END: 'End',
  // WORDS 1 (count line). Every date part below approved by the owner 12-19 ('approve all').
  COUNT_ONE: 'open lead', COUNT_MANY: 'open leads',
  WHEN: Object.freeze({ all: 'all dates', month: 'added this month', last: 'added last month', last3: 'added in the last 3 months', ytd: 'added this year' }),
  WHEN_MONTH: 'added in', WHEN_RANGE: 'added from', WHEN_FROM: 'added from', WHEN_TO: 'added up to', WHEN_TO_WORD: 'to',
  // Stage strip
  BY_STAGE: 'Leads by stage',
  STAGES,
  OTHER_STAGE: 'Other stage',
  STAGE_TIP: 'Pick a stage to filter the list. Pick it again to clear.',
  BOOKED: 'Booked', CONSULTED: 'Consulted',
  // WORDS 4 (hovers)
  BOOKED_TIP: 'Everyone with a consultation booked since 10 Nov 2026, including people who later became clients. Cancelled bookings and Not Wanted leads are left out.',
  CONSULTED_TIP: 'Everyone whose consultation has notes, an Otter summary or an Outcome since 10 Nov 2026. Not Wanted leads are left out.',
  NOT_COUNTED_TIP: 'Not counted yet. The record of consultation notes is still being read.',
  // View tabs (decision 9; WORDS 2: the tab is 'Consultation booked')
  ALL: 'All leads', MY: 'My leads', NO_RESPONSE: 'No response', OVERDUE: 'Overdue actions', REVIEW: 'Needs review',
  BOOKED_TAB: 'Consultation booked', CLOSED: 'Closed', NOT_WANTED: 'Not Wanted',
  // WORDS 11
  MY_SIGN_IN: 'Sign in with Monday to see the leads assigned to you.',
  MY_NOT_ROSTER: 'Your name is not on the staff list, so no lead shows as yours.',
  VIEW: 'View',
  // Toolbar
  SEARCH_PH: 'Search by name, phone or email…', SEARCH_LABEL: 'Search leads by name, phone or email',
  SEARCH_NAMES_ONLY: 'Phone, email and Client ID search is not available right now — searching names only.',
  FILTERS: Object.freeze({ category: 'Category', stage: 'Stage', source: 'Source', owner: 'Owner', service: 'Service' }),
  ANY: Object.freeze({ category: 'Any category', stage: 'Any stage', source: 'Any source', owner: 'Any owner', service: 'Any service' }),
  NO_OWNER: 'No owner', NO_SOURCE: 'No source', NOT_SET: 'Not set',
  GROUPS: Object.freeze({ '': 'No grouping', owner: 'Group by owner', source: 'Group by source', category: 'Group by category', stage: 'Group by stage' }),
  COLUMNS: 'Columns', CHOOSE_COLUMNS: 'Choose columns', APPLY: 'Apply', RESET_COLUMNS: 'Reset to defaults',
  SHOW_TEST: 'Show test records', TEST: 'Test',
  CLEAR_FILTERS: 'Clear filters',
  // Columns (decision 16)
  COLS: Object.freeze({
    lead: 'Lead', category: 'Category', stage: 'Stage', service: 'Service', source: 'Source', owner: 'Owner', next: 'Next step',
    due: 'Due date', received: 'Received', status: 'Current status', referredBy: 'Referred by', priority: 'Priority',
    country: 'Country', remark: 'Last remark', email: 'Email', phone: 'Phone',
  }),
  CONTACT_SIGN_IN: 'Sign in with Monday to see email and phone',
  TOO_MANY: 'Too many requests. Wait a moment and try again.',
  // Row labels (decision 18)
  NR24: 'Not reviewed in 24 h', MATCH: 'Possible match', FU_TODAY: 'Follow-up today', FU_PASSED: 'Follow-up date passed',
  CANCELLED: 'Consultation cancelled', REVIEW_NEEDED: 'Review needed:',
  // Owner 12-19 (approved words for the held reasons)
  HELD: Object.freeze({ ro: 'Removal order', el: 'CBSA/IRCC letter', dl: 'Deadline date', crit: 'Priority Critical' }),
  NOT_KNOWN: 'Not known', REMARK: 'Remark',
  // Saved views (WORDS 14)
  SAVE_VIEW: 'Save this view', VIEW_NAME: 'View name', SAVE: 'Save', CANCEL: 'Cancel', DELETE: 'Delete',
  VIEWS_FULL: 'You have 12 saved views — delete one to save a new one.',
  VIEW_DELETE_Q: 'Delete the view', VIEWS_NOTE: 'Saved on this browser only.',
  VIEW_NAME_NEEDED: 'Give the view a name.', VIEW_NAME_LONG: 'A view name can have up to 40 characters.',
  VIEW_DROPPED: 'Some filters of this saved view no longer exist and were left out.',
  // Ticks and export
  SELECT_ALL: 'Select all', IN_VIEW: 'in this view', TICK_PAGE: 'Tick every lead on this page', TICK: 'Tick',
  ALL_WORD: 'All', TICKED_PAGE: 'leads on this page are ticked.', TICKED_VIEW: 'leads in this view are ticked.',
  NO_EXPORT: 'No leads to export — the list is empty.',
  SELECTED: 'selected', CLEAR: 'Clear', EXPORT_SELECTED: 'Export selected',
  TICKED_GONE_ONE: '1 ticked lead is no longer on this list.', TICKED_GONE_MANY: 'ticked leads are no longer on this list.',
  EXPORT_LIMIT: 'An Excel file holds up to 5,000 leads.', MAKING_FILE: 'Making the file…', FILE_FAILED: 'The file could not be made. Try again.',
  // Pager, empty, loading
  SHOWING: 'Showing', OF: 'of', PREV: '‹ Prev', NEXT: 'Next ›', PAGE: 'Page',
  // WORDS 12
  EMPTY: 'No open leads match these filters.', EMPTY_SINCE: 'These buttons count from 10 Nov 2026 only.',
  LOADING: 'Loading leads…', FAILED: 'The leads could not be loaded.', TRY_AGAIN: 'Try again',
  STALE: 'This list could not be refreshed just now. It shows the last copy.',
  SIGNED_OUT: 'Your Monday sign-in has ended. Sign in with Monday to keep using this page.', SIGN_IN: 'Sign in with Monday',
  // The two sentences of the change / contact addresses (design v3 names)
  SIGN_IN_CONTACTS: 'Sign in with Monday to see email and phone',
  SIGN_IN_CHANGE: 'Sign in with Monday to change leads',
  // ── Step 2: side panel + classify ──
  // Approved (decisions-final.md, quoted there): the held sentence (12-19), 'Already under <category>.' (12-19), the
  // possible-match type words (12-19), 'Case not found' (v3), the single NCSF Monday note (WORDS 6), 'Back' (decision 46),
  // 'Possible matches' (decisions 43, 18).
  HELD_A: 'Held for a safety review (', HELD_B: "). Review it on the lead's own page. Nothing was changed.",
  ALREADY_A: 'Already under ', ALREADY_B: '.',
  MATCH_TYPES: Object.freeze({ lead: 'Lead', booked: 'Booked consultation', consult: 'Consultation', retainer: 'Retainer in progress', case: 'Case' }),
  CASE_NOT_FOUND: 'Case not found',
  NCSF_NOTE_A: 'Marked No Current Service Fit by ', NCSF_NOTE_ON: ' on ', NCSF_NOTE_REASON: '. Reason: ',
  PANEL_BACK: 'Back',
  MATCHES: 'Possible matches',
  // Today's words, reused as they are (the lead page's Basic details box, adminLeads.js; the remark box).
  CONTACT_LABELS: Object.freeze({ fullName: 'Full name', email: 'Email', phone: 'Phone', sourceChannel: 'Source / Reference', caseTypeInterest: 'Case type interest' }),
  SAVE_DETAILS: 'Save details', NOT_SURE: '— not sure yet —',
  // New words (step 2) — all approved by the owner 12-20 ('all approved').
  MATCHES_MORE_A: 'and ', MATCHES_MORE_B: ' more',
  OPEN_LEAD: 'Open lead page',
  CLOSE_PANEL: 'Close',
  PANEL_FAILED: 'This lead could not be shown. Try again.',
  PANEL_GONE: 'This lead is no longer on the Leads list.',
  JOURNEY: Object.freeze({ received: 'Received', invited: 'Invited', booked: 'Booked', consulted: 'Consulted', retained: 'Retained' }),
  SEC: Object.freeze({ journey: 'Journey', facts: 'Facts', plan: 'Lead plan', invites: 'Invitations', booking: 'Booking', dates: 'Key dates', remark: 'Last remark', notes: 'Notes', contact: 'Contact details', note: 'Add a note', matches: 'Possible matches' }),
  FACT: Object.freeze({ service: 'Service', source: 'Source', referredBy: 'Referred by', priority: 'Priority', country: 'Country', owner: 'Owner', stage: 'Stage', status: 'Current status' }),
  PLAN: Object.freeze({ category: 'Category', why: 'Why', by: 'By', at: 'At', next: 'Next step', due: 'Due date', none: 'No reason saved yet' }),
  INV: Object.freeze({ invite: 'Booking invite sent', r1: '1st reminder sent', r2: '2nd reminder sent', r3: '3rd reminder sent', expired: 'Expired', none: 'No booking invite sent yet' }),
  BOOK: Object.freeze({ status: 'Booking status', slot: 'Consultation time', type: 'Meeting type', consultant: 'Consultant', outcome: 'Outcome', followUp: 'Follow-up date', none: 'No consultation booked' }),
  DATES: Object.freeze({ created: 'Received', invite: 'Invite sent', slot: 'Consultation', held: 'Consultation held', retainerSent: 'Retainer sent', retainerSigned: 'Retainer signed', deadline: 'Deadline date' }),
  LOAD_NOTES: 'Load notes', LOADING_NOTES: 'Loading notes…', NO_NOTES: 'No notes on this lead.', NOTES_FAILED: 'The notes could not be read. Try again.',
  MATCH_BY: Object.freeze({ email: 'Same email', phone: 'Same phone', both: 'Same email and phone' }),
  MATCHES_NOTE: 'Shares an email or phone with this lead. It may or may not be the same person.',
  NO_MATCHES: 'No other record shares this email or phone.',
  CLOSED_RO: 'This lead is closed. Open the lead page to reopen it.',
  CHANGE_CAT: 'Change the category',
  SAVE_PLAN: 'Save', OWNER_PICK: '— no owner —', NEXT_PICK: '— no next step —',
  NOTE_PRESET: '— pick a ready-made line —', NOTE_TEXT_PH: 'Or write a note…', NOTE_POST: 'Add note',
  CONTACT_LOCK: 'This lead has a case — its name, email and phone can no longer be changed here (an empty email or phone can still be added).',
  SAVING: 'Saving…', SAVED: 'Saved.',
  // Classify pop-up
  CL_TITLE: 'Classify lead', CL_NOW: 'Now:', CL_REASON: 'Reason (required)', CL_SAVE: 'Save', CL_CANCEL: 'Cancel',
  CL_REASON_SHORT: 'Give a reason of at least 5 characters.', CL_REASON_LONG: 'Keep the reason to 200 characters.',
  CL_PICK: 'Pick a category.',
  CL_REPLACES: 'The next step and due date will be replaced with this category’s own.',
  CL_OWNER: 'You will become the owner (this lead has none).',
  CL_NCSF_WARN: 'This sets the Outcome to Newsletter: booking reminders stop and the team is emailed. It cannot be undone here.',
  CL_NONE_WARN: 'This removes the saved urgency, readiness and next step. A note on the lead says who did it.',
  CL_OUTCOME_A: 'This lead sits under ', CL_OUTCOME_B: ' because of its Outcome. Change the Outcome on the lead’s own page. Nothing was changed.',
  CL_CLOSED: 'This lead is closed. Nothing was changed.',
  CL_NOT_OPEN: 'This lead is not open (booked, retainer, case, or Not Wanted). Nothing was changed.',
  CL_STALE: 'This lead was changed by someone else just now — reload to see it. Nothing was saved.',
  CL_BUSY: 'Someone is saving this lead — try again in a moment.',
  CL_UNREAD: "This lead's plan could not be read. Nothing was changed.",
  CL_TOO_LONG: 'The lead plan is too long to save. Nothing was saved.',
  CL_UNCONFIRMED: 'Saved, but Monday did not confirm it — reload to check.',
  CL_FAILED: 'It could not be saved. Nothing was changed. Try again.',
  CL_GONE: 'This lead is no longer on the Lead Board copy. Reload the page.',
  CL_DONE_A: 'Moved to ', CL_DONE_B: '.', CL_WAS: 'Was:', CL_DUE: 'due',
  NONE_NOTE_A: 'Put back to New & unreviewed by ', NONE_NOTE_B: ': urgency, readiness and next step removed.',
  // ── Step 3: bulk changes (design v4) ──
  // Approved, verbatim (decisions-final.md): WORDS 3 (NCSF pop-up), WORDS 5 (team email), WORDS 7 (status bar), WORDS 8
  // (refused), WORDS 9 + v4 Q5 plural (skipped), WORDS 10 (Undo), WORDS 13 bulk (blocked), v4 Q7 (Undo note),
  // decision 27 ('Try these again').
  BK_NCSF_Q_A: 'Mark ', BK_NCSF_Q_B: ' leads as No Current Service Fit?',
  BK_NCSF_BODY: "The team gets one email listing them. You can undo this for 30 days, but the email can't be taken back.",
  BK_NCSF_GO_A: 'Mark ', BK_NCSF_GO_B: ' leads',
  BK_WAIT_A: 'Waiting — yours starts after ', BK_WAIT_B: "'s change (", BK_WAIT_C: ' leads left).',
  BK_RUN_A: 'Changing ', BK_RUN_B: ' leads… ', BK_RUN_C: ' done.', BK_STOP: 'Stop',
  BK_STOPPED_A: 'Stopped — ', BK_STOPPED_B: ' of ', BK_STOPPED_C: ' leads changed. You can undo these for 30 days.',
  BK_DONE_A: 'Done — ', BK_DONE_B: ' leads changed.', BK_UNDO: 'Undo',
  BK_REFUSED: Object.freeze({
    limit: 'Bulk changes are done for today — the daily limit is reached. Try again tomorrow, or change leads one at a time.',
    'stop-all': 'Bulk changes are paused for now. You can still change leads one at a time.',
    'not-set': "Bulk changes aren't switched on yet. You can still change leads one at a time.",
  }),
  BK_SKIP_ONE: ' skipped because someone changed it after you ticked it: ',
  BK_SKIP_MANY: ' skipped because someone changed them after you ticked them: ',
  BK_SKIP_BY: ' (changed by ', BK_SKIP_AT: ' at ', BK_SKIP_END: ')',
  BK_BLOCKED_A: ' leads were not changed because they have a booking or payment: ', BK_BLOCKED_B: '. Open each lead to change it.',
  BK_UNDONE_A: 'Undone — ', BK_UNDONE_B: ' leads are back as they were.',
  BK_UNDO_PART_A: 'Undone for ', BK_UNDO_PART_B: ' leads. ', BK_UNDO_PART_C: ' were left alone because someone changed them since: ',
  BK_UNDO_PAUSED: 'Undo is paused — it will run once bulk is turned back on.',
  BK_UNDO_TOO_OLD: "This change is more than 30 days old and can't be undone.",
  BK_UNDO_NOTE_A: 'Bulk change undone by ', BK_UNDO_NOTE_B: ' on ', BK_UNDO_NOTE_C: ' — put back as it was before.',
  BK_EMAIL_SUBJ_B: ' leads marked No Current Service Fit',
  BK_EMAIL_BODY_A: ' marked these leads as No Current Service Fit today (', BK_EMAIL_BODY_B: '):',
  BK_EMAIL_FOOT: 'Open the Leads page to see them or undo the change (Undo works for 30 days).',
  BK_TRY_AGAIN: 'Try these again',
  // New words of step 3 (builder-written; approved by the owner 2026-12-20).
  BK_OWNER: 'Assign owner', BK_NEXT: 'Set next action', BK_CLASSIFY: 'Classify',
  BK_OWNER_TITLE: 'Assign an owner to the ticked leads', BK_NEXT_TITLE: 'Set the next action for the ticked leads', BK_CL_TITLE: 'Classify the ticked leads',
  BK_OWNER_PICK: '— pick a person —', BK_START: 'Start',
  BK_NEXT_DATE_NOTE: 'Each lead keeps its due date when it is today or later; otherwise it gets the next working day.',
  BK_HELD_MANY_A: ' leads were not changed — held for a safety review: ', BK_HELD_MANY_B: ". Review each on the lead's own page.",
  BK_OUTCOME_MANY_A: ' leads were not changed because of their Outcome: ', BK_OUTCOME_MANY_B: ". Change the Outcome on the lead's own page.",
  BK_ALREADY_MANY: ' already had this, so nothing was changed: ',
  BK_NOT_CHANGED: ' not changed: ',
  BK_UNCONFIRMED: ' may have been changed — Monday did not confirm: ',
  BK_UNDOING_A: 'Undoing ',
  BK_UNDO_PAUSED_LIMIT: "Undo is paused — Monday's daily limit is reached. It carries on by itself after midnight (UTC).",
  BK_NOT_READY: 'Bulk changes are starting up — try again in a minute.',
  BK_START_FAILED: 'The change could not be started. Try again.',
  BK_TOO_MANY: 'Too many leads are ticked for one bulk change. Tick fewer and try again.',
  BK_RESTART_CLOSED: 'Stopped by a restart of the app. Nothing more will change; start it again if you still need it.',
  BK_STOP_ALL: 'Stop all bulk changes', BK_ALLOW_ALL: 'Allow bulk changes again',
  // Board (step 3 part B). From the owner's decisions, verbatim: BD_MOVE (decision 37), BD_MORE (decision 38),
  // BD_OFF_B (v2 Q51, counted approved with WORDS 11), BD_BLOCKED (WORDS 13, drag). The rest are builder-written (approved 2026-12-20).
  BD_MOVE: 'Move to…', BD_MORE: 'Show 60 more', BD_OFF_B: ' closed leads are in the table view',
  BD_BLOCKED: 'This lead has a booking or payment — open the lead to change it.',
  BD_TABLE: 'Table', BD_BOARD: 'Board', BD_COLUMNS: 'Board columns', BD_BY_CATEGORY: 'By category', BD_BY_STAGE: 'By stage',
  BD_PICK: 'Column to show',
  BD_STAGE_NOTE: 'Stage columns are for looking only. To move a lead, use Move to… or the By category board.',
  // ── Demo-match round (owner 12-21 'approve all ★, build it'): every word below is the demo's own, taken verbatim
  // from TDOT Lead Portal Demo (pages-leads.js / ui.js), so none waits for approval.
  DM_LEDE: 'Every enquiry, its qualification, its stage and who owns the next action.',   // pages-leads.js:48 (first sentence)
  DM_REMOVE_FILTER: 'Remove filter',                                                        // pages-leads.js:44 (chip ×)
  DM_EMPTY_HINT: 'Try another saved view or clear filters.',                                // pages-leads.js:110
  DM_BULK_OWNER: 'Assign owner…', DM_BULK_NEXT: 'Set next action…', DM_BULK_CLASSIFY: 'Classify…',   // pages-leads.js:106-108
  DM_TABS: Object.freeze({ overview: 'Enquiry & actions', history: 'Activity timeline', appts: 'Appointments & payments', comms: 'Communications' }),   // pages-leads.js:218
  DM_ENQUIRY: 'Enquiry', DM_QUAL_OWN: 'Qualification & ownership',                         // pages-leads.js:255, 267
  DM_ADD_NOTE: 'Add note',                                                                  // pages-leads.js:247
  DM_NO_EMAIL: 'No email', DM_NO_PHONE: 'No phone',                                         // pages-leads.js:221
  DM_CLOSE_X: '✕ Close',                                                                    // pages-leads.js:222
  // ── The Leads dashboard (owner 12-21, the third view). Every DB_ word is the demo's own, verbatim from
  // TDOT Lead Portal Demo pages-dash.js / viz.js / pages-leads.js, except DB_STAGE_NOTE (says what the code does) and the three
  // builder words at the end (all approved by the owner 2026-12-21).
  DB_VIEW: 'Dashboard',                                                                      // pages-dash.js:76 (h1)
  DB_LEDE: 'Lead counts, stages and reports for the dates you choose. Every number comes straight from the lead board and opens the matching leads.',   // pages-dash.js:76
  DB_PRINT: '⎙ Print / save PDF', DB_FULL: '⤓ Download full report', DB_TABLE_CSV: '⤓ This table (CSV)',   // pages-dash.js:77, 135
  DB_RECEIVED_ONE: 'lead received', DB_RECEIVED_MANY: 'leads received',                      // pages-dash.js:42
  DB_CUSTOM: 'Custom range',                                                                 // pages-dash.js:22
  DB_SWAPPED: 'Start was after end, so the dates were swapped',                              // pages-dash.js:48
  DB_KEY: 'Key figures',                                                                     // pages-dash.js:79
  DB_TILES: Object.freeze({ newLeads: 'New leads', review: 'Need review', urgent: 'Urgent', booked: 'Booked', consulted: 'Consulted', rate: 'Booking rate' }),   // pages-dash.js:69-74
  DB_VS_PREV: 'vs previous', DB_DAYS: 'days',                                                // pages-dash.js:69
  DB_SUB_REVIEW: 'Not yet classified', DB_SUB_URGENT: 'Urgent and Ready + Unclear',          // pages-dash.js:70-71
  DB_SUB_BOOKED: 'Stage = Booked', DB_SUB_CONSULTED: 'Stage = Consulted',                    // pages-dash.js:72-73
  DB_OF: 'of', DB_LEADS: 'leads',                                                            // pages-dash.js:74 ('X of N leads')
  DB_TIP_NEW: 'Enquiries received in the selected dates.',                                   // pages-dash.js:69
  DB_TIP_REVIEW: 'Qualification is still Unreviewed.',                                       // pages-dash.js:70
  DB_TIP_URGENT: 'Open leads qualified Urgent and Ready or Urgent and Unclear.',              // pages-dash.js:71
  DB_OPEN_THESE: 'Open these leads.',                                                        // pages-dash.js:80
  DB_TREND: 'Leads over time', DB_PER: 'Per', DB_PEAK: 'peak',                               // pages-dash.js:99
  DB_UNITS: Object.freeze({ day: 'day', week: 'week', month: 'month' }),                     // pages-dash.js:99
  DB_UNIT_HEAD: Object.freeze({ day: 'Day', week: 'Week starting', month: 'Month' }),        // pages-dash.js:104
  DB_SHOW_TABLE: 'Show as data table', DB_RECEIVED: 'Received',                              // pages-dash.js:104, 102
  DB_STAGE: 'Current stage', DB_WHERE: 'Where the', DB_ARE_NOW: 'leads are now',             // pages-dash.js:108
  DB_STAGE_NOTE: 'Stage buttons open the list filtered by that stage for the same dates.',   // pages-dash.js:110, 'board' -> 'list' (a stage opens the table; owner 12-21)
  DB_SOURCES: 'Where leads came from', DB_TOP: 'Top channel:', DB_REFERRALS: 'Referrals',    // pages-dash.js:90, viz.js:76
  DB_NO_LEADS: 'No leads in this view.', DB_SOURCE: 'Source:',                               // viz.js:78, 80
  // the demo's channel names (viz.js CHANNELS; 'Referral' is the demo's own source word, seed.js); 'Other' is our own
  // Source / Reference value (config/leadSources.js)
  DB_CH: Object.freeze({ referral: 'Referral', website: 'Website', phone: 'Phone calls', social: 'Social media', whatsapp: 'WhatsApp', email: 'Email', webinar: 'Webinar', walkin: 'Walk-in', other: 'Other', none: 'Not recorded' }),
  DB_QUAL: 'Qualification', DB_QUAL_NOTE: 'Human-reviewed category',                         // pages-dash.js:114
  DB_REPORTS: 'Detailed reports',                                                            // pages-dash.js:134
  DB_TABS: Object.freeze({ stages: 'Stages', qual: 'Qualification', services: 'Services', team: 'Team' }),   // pages-dash.js:120
  DB_TITLES: Object.freeze({ stages: 'Current stage', qual: 'Qualification', services: 'Services requested', team: 'Team workload' }),   // pages-dash.js:125-129
  DB_HEADS: Object.freeze({
    stages: Object.freeze(['Stage', 'Leads', '% of leads', 'Overdue next action']),
    qual: Object.freeze(['Qualification', 'Leads', '% of leads', 'Still open', 'Closed']),
    services: Object.freeze(['Service', 'Leads', '% of leads', 'Urgent', 'Booked or consulted']),
    team: Object.freeze(['Owner', 'Leads', 'Need review', 'Overdue', 'Booked or consulted']),
  }),                                                                                        // pages-dash.js:125-129
  DB_NO_DATA: 'No data for these dates.',                                                    // pages-dash.js:137
  DB_FILE: 'TDOT', DB_FILE_FULL: 'TDOT lead report',                                     // pages-dash.js:144-146 (file names)
  DB_DATES: 'Dates', DB_LEADS_RECEIVED: 'Leads received',                                    // pages-dash.js:145
  DB_DRILL: 'Drill-down:', DB_DRILL_X: 'Remove drill-down filter',                           // pages-leads.js:45
  // builder-written (approved by the owner 2026-12-21): the rate's hover, the counting note under the tiles, the report file's first line
  DB_RATE_TIP: 'Booked (consulted included), divided by the new leads in these dates plus the booked leads that have left the Leads list.',
  DB_COUNT_NOTE: 'Booked and Consulted are counted as on the Leads page: everyone since 10 Nov 2026, Not Wanted left out. The Reporting page counts consultations differently, so its numbers can differ.',
  DB_REPORT_HEAD: 'TDOT Immigration lead report',
  // Builder-written texts waiting for the owner's approval (a test lists them so they cannot ship unnoticed).
  // Every step-3 word approved by the owner (Faran, 2026-12-20); the dashboard's three builder words approved 2026-12-21.
  PENDING_APPROVAL: Object.freeze([]),
});
