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
  // Builder-written texts waiting for the owner's approval (a test lists them so they cannot ship unnoticed).
  PENDING_APPROVAL: Object.freeze(['NOT_COUNTED_TIP']),
});
