'use strict';

/**
 * Leads list — filters and sorting IN THE COLUMN HEADERS (Faran 2026-10-28:
 * "all the filters are so scattered … integrate the filters in the respective
 * header of the column professionally and intelligently").
 *
 * Every column header has a small filter button; it opens a panel for THAT
 * column: tick boxes with how many leads each choice would show (counted with
 * the other filters applied), a search box when the list is long, sorting where
 * it makes sense, quick date ranges on Received. Active filters show as chips
 * above the table with "Clear all". Choices are remembered while the tab is open
 * (going to a lead and back keeps them).
 *
 * Since 2026-11-05 every list uses this engine (listFilters.js — one filter look for
 * every list). This file is the Leads list's part: its spec (values, sorts, search,
 * dates) and its options (ids, columns). Both are plain browser JavaScript injected
 * with Function#toString (no template-literal escaping — the inline-script trap).
 * The page keeps its own renderRows(rows) (the row HTML); the UI calls it.
 */

const { listCore, listTableScript, LIST_TABLE_CSS } = require('./listFilters');   // the shared list engine (2026-11-05)

/* eslint-disable no-var */
/** The Leads list: what each lead's values are, how it sorts, what the search and the dates read. */
function leadsTableSpec() {
  var CST_ORDER = ['new', 'invite-sending', 'invite-failed', 'invite', 'reminder1', 'reminder2', 'remark', 'abandoned', 'holding', 'paid', 'booked', 'expired', 'outcome'];
  var STATUS_TEXT = { 'new': 'New', 'invite-sending': 'Invite sending', 'invite-failed': 'Invite failed', 'invite': 'Invite sent', 'reminder1': '1st reminder sent',
    'reminder2': '2nd reminder sent', 'remark': 'A remark', 'abandoned': 'Booking not finished', 'holding': 'Booking in progress', 'paid': 'Paid / fee recorded',
    'booked': 'Booked', 'expired': 'Expired' };
  function s(v) { return String(v == null ? '' : v).trim(); }
  function cstKey(r) { var st = r.status || {}; if (!st.key) return ''; return st.key === 'outcome' ? 'outcome:' + s(st.label) : st.key; }
  function cstText(key) { return key.indexOf('outcome:') === 0 ? key.slice(8) : (STATUS_TEXT[key] || key); }
  var PRI = { Critical: 0, High: 1, Medium: 2, Low: 3 };
  return {
    // The tick-box filters: what each lead's value is ('' = the "none" choice).
    facets: {
      service:  { label: 'Service', get: function (r) { return s(r.service); }, none: 'Not set' },
      source:   { label: 'Source / Reference', get: function (r) { return s(r.source); }, none: 'No source' },
      referredBy: { label: 'Referred By', get: function (r) { return s(r.referredBy); }, none: 'Not set' },
      owner:    { label: 'Owner', get: function (r) { return s(r.owner); }, none: 'No owner' },
      tier:     { label: 'Tier', get: function (r) { return s(r.tier); }, none: 'No tier' },
      priority: { label: 'Priority', get: function (r) { return s(r.priority); }, none: 'No priority', order: ['Critical', 'High', 'Medium', 'Low'] },
      booking:  { label: 'Booking', get: function (r) { return s(r.bookingStatus) || 'Not Yet'; }, order: ['Not Yet', 'Slot Held', 'Abandoned'] },
      invite:   { label: 'Invite', get: function (r) { return r.inviteSent ? 'Sent' : 'Not sent'; }, order: ['Sent', 'Not sent'] },
      status:   { label: 'Current status', get: cstKey, text: cstText, order: CST_ORDER, none: 'No status' },
      // The Webinar column (Faran 2026-11-11): the lead-only outcome "Webinar".
      webinar:  { label: 'Webinar', get: function (r) { return r.webinar ? 'yes' : 'no'; }, text: function (v) { return v === 'yes' ? 'Webinar' : 'Not webinar'; }, order: ['yes', 'no'], fixed: true },
      // The tabs above the table (Faran 2026-11-05): how far the booking invite has gone — worked out on the server (leadStatusService.leadPhase).
      phase:    { label: 'Stage', quick: true, get: function (r) { return s(r.phase); }, order: ['new', 'invite', 'reminder1', 'reminder2', 'expired'],
        text: function (v) { return ({ new: 'New', invite: 'Invite sent', reminder1: '1st reminder', reminder2: '2nd reminder', expired: 'Expired' })[v] || v; } },
    },
    sorts: {
      received: function (r) { return s(r.createdAt) || s(r.createdDay); },
      name:     function (r) { return s(r.name).toLowerCase(); },
      status:   function (r) { return (r.status && r.status.at) || 0; },
      priority: function (r) { var p = PRI[s(r.priority)]; return p == null ? 9 : p; },
      tier:     function (r) { return s(r.tier) || '~'; },
    },
    defaultSort: { key: 'received', dir: 'desc' },
    search: { chip: 'Search', text: function (r) { return r.name; }, id: function (r) { return r.id; } },
    flags: { urgent: { chip: 'Urgent only', test: function (r) { return !!r.urgent; } } },
    // The Received filter compares the server-made Toronto day.
    date: { key: 'received', chip: 'Received', get: function (r) { return s(r.createdDay); } },
    CST_ORDER: CST_ORDER, cstKey: cstKey,
  };
}

/** The "at a glance" filters (switch LEADS_GLANCE on, 2026-12-08): three more filters the boxes above the list turn on.
    They have no column; each shows as its chip above the table (× or "Clear filters" takes it off). An add-on to the spec,
    so with the switch off the page carries leadsTableSpec exactly as it was. ctx.now() = the clock (tests);
    ctx.glanceWindow() = the boxes' own 7 days from the last load ({ from, to }, or null before the first): box C counts
    with those days, so its click uses them too — on a page left open past midnight the click still equals the box.
    Plain browser JavaScript (injected with toString). Returns the spec, its flags added to. */
function leadsGlanceFlags(spec, ctx) {
  function s(v) { return String(v == null ? '' : v).trim(); }
  /* The last 7 days in Toronto days (today and the 6 days before) — the boxes' own window. */
  function torontoDay(ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }); }
  function addDays(day, n) { var p = day.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)).toISOString().slice(0, 10); }
  var win = { at: -1, from: '', to: '' };   // worked out again at most once a minute (the test runs for every row, many times a draw)
  var flags = spec.flags = Object.assign({}, spec.flags);
  flags.noOutcome = { chip: 'No outcome yet', test: function (r) { return !(r.status && r.status.key === 'outcome'); } };
  flags.expiredRecent = { chip: 'Expired in the last 7 days', test: function (r) {
    var d = s(r.expiredDay); if (!d) return false;
    var gw = null; try { gw = ctx && ctx.glanceWindow ? ctx.glanceWindow() : null; } catch (e) { gw = null; }
    if (gw && gw.from && gw.to) return d >= gw.from && d <= gw.to;
    var now = ctx && ctx.now ? ctx.now() : Date.now();
    if (win.at < 0 || Math.abs(now - win.at) > 60000) { var t = torontoDay(now); win = { at: now, from: addDays(t, -6), to: t }; }
    return d >= win.from && d <= win.to;
  } };
  flags.noTest = { chip: 'Test records hidden', test: function (r) { return !r.test; } };
  return spec;
}

/** The Leads list's options while the switch is on: the Received column's panel says that urgent leads come first under
    the normal order ("Newest first" there is the normal order — the split sits on top of it). An add-on, so with the switch
    off the page carries leadsTableOpts exactly as it was. Plain browser JavaScript (injected with toString). */
function leadsGlanceOpts(o) {
  (o.cols || []).forEach(function (c) { if (c.id === 'received') c.note = 'While no other sort is picked, urgent leads are shown first, then newest first. Pick "Oldest first" (or a sort on another column) to see every lead by date only.'; });
  return o;
}
const LEADS_GLANCE_OPTS_SRC = '(function leadsTableGlanceOpts(ctx) { return (' + leadsGlanceOpts.toString() + ')((' + leadsTableOpts.toString() + ')(ctx)); })';
/* The page's ctx while the switch is on: the boxes' 7 days, read when the filter runs (the strip's script comes after the list's). */
const LEADS_GLANCE_CTX = '{ glanceWindow: function () { return window.LeadsGlance && window.LeadsGlance.window ? window.LeadsGlance.window() : null; } }';

/** The Lead plan on the Leads list (Round 2 Part B, LEAD_QUALIFY=on, 2026-12-09): the "Lead plan" column's two filters
    (the lane — urgency and readiness — and the next step), "Review needed only" (a forced or a hand-picked review) and
    the sort by lane.
    Since 2026-12-10 (Faran: the five chart categories are the top-level tabs, the booking stages are groups under each):
    the CATEGORY is the engine's one tab row — the facet "home" (each lead's one home, worked out on the server:
    leadPlanRules.homeOf) — and the STAGE is an ordinary filter (the page draws the stages as groups). Two more filters
    with no column of their own: "Due today" and "Plan not finished".
    An add-on to the spec, so with the switch not on the page carries the spec exactly as it was. The words come in
    through ctx.words (LEADS_PLAN_WORDS: leadPlanRules and LEADS_PLAN_SAY, never copied). Plain browser JavaScript
    (injected with toString). */
function leadsPlanAddOn(spec, ctx) {
  function s(v) { return String(v == null ? '' : v).trim(); }
  var W = (ctx && ctx.words) || {}, LANES = W.lanes || {}, NEXT = W.next || {}, ORDER = W.laneOrder || [], SAY = W.say || {};
  var HOMES = W.homes || {}, HOME_ORDER = (W.homeOrder || []).concat(ctx && ctx.close ? ['closed'] : []);
  var facets = spec.facets = Object.assign({}, spec.facets);
  function laneOf(r) { return r.planState === 'unread' ? 'unread' : s(r.lane); }
  facets.lane = { label: 'Lead plan', get: laneOf, none: LANES[''] || 'Not classified',
    order: ['red', 'orange', 'green', 'blue', 'info'].concat(ctx && ctx.close ? ['grey'] : []).concat(['unread']),
    text: function (v) { return v === 'unread' ? (W.unread || v) : (LANES[v] || v); } };
  facets.nextStep = { label: 'Next step', get: function (r) { return s(r.nextStep); }, none: 'No next step', order: W.nextOrder || [],
    text: function (v) { return NEXT[v] || v; } };
  /* The stage is no longer the tab row: an ordinary filter (a removable "Stage: New" chip; "Clear filters" takes it off).
     A COPY: the order and the words stay the stage's own. */
  facets.phase = Object.assign({}, facets.phase, { quick: false });
  /* The category tabs (the engine's one tab row). Closed is kept apart (after All, never counted in All) and is a tab
     only while closing is on. Not Wanted has no tab value: under All only. A missing or unknown home = Not classified
     yet, so no row can fall out of the tabs. */
  facets.home = { label: SAY.category, quick: true, order: HOME_ORDER, apart: ctx && ctx.close ? ['closed'] : [],
    get: function (r) { var h = s(r.home); if (h === 'not-wanted') return ''; return HOME_ORDER.indexOf(h) >= 0 ? h : 'none'; },
    text: function (v) { return HOMES[v] || v; } };
  var flags = spec.flags = Object.assign({}, spec.flags);
  flags.review = { chip: 'Review needed only', test: function (r) { return r.urgency === 'review'; } };
  /* Due today: the row's own "today", or an open automatic review under Urgent + unclear — a lead with an open review
     AND an Outcome is never on the row's "today" (leadPlanRules.sheetsOf), but it is due. */
  flags.dueToday = { chip: SAY.dueToday, test: function (r) { return !!r.today || (r.home === 'urgent-unclear' && !!r.review); } };
  flags.unfinished = { chip: SAY.unfinished, test: function (r) { return !!r.triage; } };
  var sorts = spec.sorts = Object.assign({}, spec.sorts);
  /* a cell that could not be read sorts with "Not classified" */
  sorts.lane = function (r) { var k = r.planState === 'unread' ? '' : s(r.lane), i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i; };
  return spec;
}

/** The Leads list's options with the Lead plan (LEAD_QUALIFY=on): the category tab row (o.quick: the facet "home" in the
    box #q-cat, All last, its own kept tab, NO default — a new browser tab opens on All; Closed after All only while
    closing is on; the engine counts the tabs itself), the page's own kept state (o.key — the old page's keys are never
    read and never written), the page picks the columns to draw (o.pickCols: the slim table, "All columns", Due / Missing /
    Closed), the "Lead plan" column after Priority, then Due, Missing and Closed (no menu, no sort).
    Plain browser JavaScript (injected with toString). */
function leadsPlanOpts(o, ctx) {
  var W = (ctx && ctx.words) || {}, SAY = W.say || {}, REC = SAY.receivedNote || { start: '', glance: '', end: '' };
  o.key = 'tdot_list_leads_plan_v1';   /* its own kept state: the old page's keys are never read and never written */
  o.pickCols = 'lqlPickCols';
  o.quick = { facet: 'home', box: 'q-cat', tabs: true, allLast: true, all: (W.homes || {})[''] || 'All', storeKey: 'tdot_list_leads_cat',
    values: (W.homeOrder || []).concat(ctx && ctx.close ? ['closed'] : []), hints: W.homeTips || {} };   /* NO default: a new browser tab opens on All */
  var cols = [];
  (o.cols || []).forEach(function (c) {
    if (c.id === 'received') c.note = REC.start + (ctx && ctx.glance ? REC.glance : '') + REC.end;
    cols.push(c);
    if (c.id === 'priority') {
      cols.push({ id: 'leadPlan', label: 'Lead plan', title: 'The Lead plan: urgency and readiness, then the next step and its date', menu: 'facet', facets: ['lane', 'nextStep'], flags: ['review', 'unfinished'],
        note: SAY.planNote,
        sort: 'lane', sortText: ['Most urgent first', 'Least urgent first'], sortDirs: ['asc', 'desc'] });
      cols.push({ id: 'due', label: 'Due' }, { id: 'missing', label: 'Missing' }, { id: 'closed', label: 'Closed' });
    }
  });
  o.cols = cols;
  return o;
}

/** The 3rd booking reminder on the Leads list (PB4-Q7 = B, 2026-12-09) — only while it is live (bookingRemindersService
    r3Live, read when the page is built): the "3rd reminder" stage tab after "2nd reminder", and "3rd reminder sent" in
    the Current status filter. An add-on, so with it not live the page carries the spec exactly as it was.
    Plain browser JavaScript (injected with toString). */
function leadsR3Spec(spec) {
  var facets = spec.facets = Object.assign({}, spec.facets);
  var ph = facets.phase, st = facets.status, phText = ph.text, stText = st.text;
  facets.phase = Object.assign({}, ph, { order: ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'],
    text: function (v) { return v === 'reminder3' ? '3rd reminder' : phText(v); } });
  var order = st.order.slice();
  order.splice(order.indexOf('reminder2') + 1, 0, 'reminder3');
  facets.status = Object.assign({}, st, { order: order, text: function (v) { return v === 'reminder3' ? '3rd reminder sent' : stText(v); } });
  spec.CST_ORDER = order;
  return spec;
}

/** The Leads list's options while the 3rd reminder is live: the "3rd reminder" tab and its hint, and the Expired hint with
    the start day (ctx.r3.from, "Dec 15, 2026" — put in when the page is built). The rule is the round's start day, not
    whether reminder 3 went out. Plain browser JavaScript (injected with toString). */
function leadsR3Opts(o, ctx) {
  var q = o.quick, from = (ctx && ctx.r3 && ctx.r3.from) || '';
  var vals = q.values.slice();
  vals.splice(vals.indexOf('reminder2') + 1, 0, 'reminder3');
  q.values = vals;
  q.hints = Object.assign({}, q.hints, { reminder3: 'The third reminder went out (7 days after the invite)',
    expired: 'No booking 7 days after the first invite (9 days for invites first sent on or after ' + from + ')' });
  return o;
}

/** The Leads spec with the "at a glance" filters, as page source text (for listTableScript). */
const LEADS_GLANCE_SPEC_SRC = '(function leadsTableGlanceSpec(ctx) { return (' + leadsGlanceFlags.toString() + ')((' + leadsTableSpec.toString() + ')(ctx), ctx); })';

/** The pure part for the Leads list (unit-tested in Node): the shared engine with the Leads spec.
    ctx.glance: with the "at a glance" filters (the switch LEADS_GLANCE on); ctx.now: the clock for them (tests). */
function leadsTableCore(ctx) {
  var spec = ctx && ctx.glance ? leadsGlanceFlags(leadsTableSpec(), ctx) : leadsTableSpec();
  if (ctx && ctx.lq) spec = leadsPlanAddOn(spec, ctx);   // the Lead plan (LEAD_QUALIFY=on): ctx.words = LEADS_PLAN_WORDS
  if (ctx && ctx.r3) spec = leadsR3Spec(spec, ctx);       // the 3rd booking reminder (only while it is live)
  var LT = listCore(spec);
  LT.CST_ORDER = spec.CST_ORDER; LT.cstKey = spec.cstKey;
  return LT;
}

/** The Leads list on the page: the ids, the remembered state, and one entry per column, in table order. */
function leadsTableOpts() {
  return {
    key: 'tdot_leads_table_v1',
    ids: { head: 'q-headrow', chips: 'q-chips', count: 'q-count', search: 'q-search', pop: 'q-pop' },
    serverSearch: '/api/leads/search',   // name, phone or email (step 3, 2026-11-09)
    render: 'renderRows', api: 'LeadsTable',
    // Tabs by stage (Faran 2026-11-05): two reminders; booking in progress sits under Invite sent; a new browser tab opens on New.
    quick: { facet: 'phase', box: 'q-phase', tabs: true, allLast: true, all: 'All', storeKey: 'tdot_list_leads_tab', default: 'new',
      values: ['new', 'invite', 'reminder1', 'reminder2', 'expired'],
      hints: { 'new': 'No booking invite sent yet (or it did not go out)',
        invite: 'Invite sent, no reminder yet — also clients booking right now, who did not finish booking, or paid with no time yet',
        reminder1: 'The first reminder went out (48 hours after the invite)', reminder2: 'The second reminder went out (5 days after the invite)',
        expired: 'No booking 7 days after the first invite', '': 'Every lead on this list' } },
    // menu: what the header's panel offers.
    cols: [
      { id: 'lead', label: 'Lead', menu: 'lead', flags: ['urgent'], note: 'Search by name, phone or email in the box above the table.', sort: 'name', sortText: ['A → Z', 'Z → A'], sortDirs: ['asc', 'desc'] },
      { id: 'service', label: 'Service', menu: 'facet', facets: ['service'] },
      { id: 'source', label: 'Source / Reference', title: 'How they reached us · the lead owner underneath', menu: 'facet', facets: ['source', 'owner'] },
      { id: 'referred', label: 'Referred By', title: 'Who referred them: the employee or client chosen by staff, or the answer the client gave on the website form', menu: 'facet', facets: ['referredBy'] },
      { id: 'received', label: 'Received', title: 'The day the lead arrived, Toronto time', menu: 'date', date: true, sort: 'received', sortText: ['Newest first', 'Oldest first'], sortDirs: ['desc', 'asc'] },
      { id: 'tier', label: 'Tier', menu: 'facet', facets: ['tier'], sort: 'tier', sortText: ['A → Z', 'Z → A'], sortDirs: ['asc', 'desc'] },
      { id: 'priority', label: 'Priority', menu: 'facet', facets: ['priority'], sort: 'priority', sortText: ['Most urgent first', 'Least urgent first'], sortDirs: ['asc', 'desc'] },
      { id: 'booking', label: 'Booking', menu: 'facet', facets: ['booking'] },
      { id: 'invite', label: 'Invite', menu: 'facet', facets: ['invite'] },
      { id: 'status', label: 'Current status', title: 'Where the lead is with us: invite, reminders, the latest remark, booked, expired, or the Outcome', menu: 'facet', facets: ['status'], sort: 'status', sortText: ['Latest first', 'Oldest first'], sortDirs: ['desc', 'asc'] },
      { id: 'webinar', label: 'Webinar', title: 'Leads given the outcome “Webinar” on their lead page, and the day it was set', menu: 'facet', facets: ['webinar'] },
      { id: 'del', label: '' },
    ],
  };
}

const LEADS_TABLE_CSS = LIST_TABLE_CSS + `
  .tbl-wrap table { min-width:1190px; }
  td.ref-by { max-width:200px; overflow-wrap:anywhere; }
`;

/** The browser script: the core, then the UI wired to the page. opts.glance: with the "at a glance" filters (LEADS_GLANCE
    on); without it the script is exactly what it was. */
function leadsTableScript(opts) {
  if (opts && opts.r3) return leadsR3TableScript(opts);
  if (opts && opts.lq) return leadsPlanTableScript(opts);
  return opts && opts.glance ? listTableScript(LEADS_GLANCE_SPEC_SRC, LEADS_GLANCE_OPTS_SRC, LEADS_GLANCE_CTX) : listTableScript(leadsTableSpec, leadsTableOpts);
}

/** The NEW words the list's own add-on puts on screen with the category tabs (2026-12-10) — every one of them, in this
    one place. DRAFTS until Faran approves them (build spec §13 A6 / A7); the switch stays off until then. They reach the
    page functions through ctx.words.say. (The tab labels, their hover hints and the "All" word are leadPlanRules'
    HOME_WORDS / HOME_TIPS.)
    WHEN CHANGING A WORD here or in HOME_WORDS / HOME_TIPS: no straight double quote ("), no <, no backslash, no
    backtick — the words go into a page script. Use the curly quotes “ ” instead. A word that breaks this stops only
    the Leads page with LEAD_QUALIFY=on (leadsPlanWordsJson below) and fails npm test; it can never stop the app. */
const LEADS_PLAN_SAY = {
  category: 'Category',                       // the tab row's name as a filter
  dueToday: 'Due today',                      // the chip of the "Due today" filter
  unfinished: 'Plan not finished',            // the chip and the tick box in the Lead plan column's panel
  // the note in the Received column's panel: start + (with the "at a glance" switch on: glance) + end
  receivedNote: {
    start: 'While no other sort is picked: ',
    glance: 'urgent leads first, then ',
    end: 'newest first, inside each stage group. With “Due today” or “Plan not finished” on: existing and previous clients first, then reviews, overdue (oldest first), lane, newest.',
  },
  // the note in the Lead plan column's panel: a card counts homes, a line in this panel counts the saved lane
  planNote: 'These lines count what is saved in each Lead plan. The cards at the top also use open reviews and Outcomes, so a card and a line here with the same name can show different numbers.',
};

/** The Lead plan words the list needs (leadPlanRules, never copied; the list's own new words: LEADS_PLAN_SAY), plain
    text for a page script. homes / homeOrder / homeTips: the category tabs, their order (Closed is appended by the
    add-on, only while closing is on) and their hover hints. */
const LEADS_PLAN_WORDS = (() => {
  const R = require('../services/leadPlanRules');
  return { lanes: R.LANES, unread: R.LANE_UNREAD, next: R.NEXT, laneOrder: R.LANE_ORDER,
    nextOrder: ['consultation', 'direct', 'nurture', 'assess', 'getinfo', 'close'].filter((k) => Object.prototype.hasOwnProperty.call(R.NEXT, k)),
    homes: R.HOME_WORDS, homeOrder: R.HOME_ORDER, homeTips: R.HOME_TIPS, say: LEADS_PLAN_SAY };
})();
/** What words written into a page script as JSON may never carry: a tag, a backslash (JSON writes a straight double
    quote and a line break with one), a backtick, a dollar-brace. */
const NOT_PLAIN_TEXT = /[<\\`]|\$\{/;
/** The keys of LEADS_PLAN_WORDS the page carried before the category tabs: the Lead plan's own fixed lane and next-step
    words. Checked when this file loads, exactly as before (adminLeads requires this file at the app's start, whatever
    LEAD_QUALIFY says). The NEW words — homes, homeTips, say: the DRAFT sentences Faran may still change — are NOT checked
    here: a slip in one of them must never stop the app while the switch is off or on panel (review 2026-12-10). */
const WORDS_BEFORE_TABS = ['lanes', 'unread', 'next', 'laneOrder', 'nextOrder'];
if (NOT_PLAIN_TEXT.test(JSON.stringify(WORDS_BEFORE_TABS.map((k) => LEADS_PLAN_WORDS[k])))) throw new Error('leadsTableFilters: the Lead plan words must be plain text');
/** ALL the words as the page script's JSON, checked to be plain text. Called only when the list script WITH the Lead
    plan is built (leadsPlanParts: LEAD_QUALIFY=on), on every build — so a word that is not plain text stops that one
    page, and only with the switch on. */
function leadsPlanWordsJson() {
  const json = JSON.stringify(LEADS_PLAN_WORDS);
  if (NOT_PLAIN_TEXT.test(json)) throw new Error('leadsTableFilters: the Lead plan words must be plain text (no straight double quote, no <, no backslash, no backtick)');
  return json;
}

/** The list script with the Lead plan (LEAD_QUALIFY=on), as page source text in the house pattern: the add-ons wrap the
    spec and the options the page carries now (with or without the "at a glance" filters). ONE ctx for both. */
function leadsPlanTableScript(opts) {
  const p = leadsPlanParts(opts);
  return listTableScript(p.spec, p.opts, p.ctx);
}
function leadsPlanParts(opts) {
  const glance = !!(opts && opts.glance), close = !!(opts && opts.close);
  const specSrc = '(function leadsTablePlanSpec(ctx) { return (' + leadsPlanAddOn.toString() + ')((' + (glance ? LEADS_GLANCE_SPEC_SRC : leadsTableSpec.toString()) + ')(ctx), ctx); })';
  const optsSrc = '(function leadsTablePlanOpts(ctx) { return (' + leadsPlanOpts.toString() + ')((' + (glance ? LEADS_GLANCE_OPTS_SRC : leadsTableOpts.toString()) + ')(ctx), ctx); })';
  const ctx = '{ ' + (glance ? 'glanceWindow: function () { return window.LeadsGlance && window.LeadsGlance.window ? window.LeadsGlance.window() : null; }, ' : '')
    + 'glance: ' + glance + ', lq: true, close: ' + close + ', words: ' + leadsPlanWordsJson() + ' }';
  return { spec: specSrc, opts: optsSrc, ctx };
}

/** The list script with the 3rd booking reminder (opts.r3 = its start day in words, only while it is live): the add-ons
    wrap whichever spec and options the page carries now (plain, "at a glance", the Lead plan). ONE ctx, with r3 added.
    With the Lead plan (opts.lq) the options are NOT wrapped: there the tab row is the categories, and leadsR3Opts would
    put a "reminder3" tab first in it. The spec is still wrapped — the stage order gains "3rd reminder" (a group between
    2nd reminder and Expired, never a tab). */
function leadsR3TableScript(opts) {
  const from = String(opts.r3);
  if (/['"<>\\`]|\$\{/.test(from)) throw new Error('leadsTableFilters: the 3rd reminder start day must be plain words');
  const base = opts.lq ? leadsPlanParts(opts)
    : opts.glance ? { spec: LEADS_GLANCE_SPEC_SRC, opts: LEADS_GLANCE_OPTS_SRC, ctx: LEADS_GLANCE_CTX }
      : { spec: leadsTableSpec.toString(), opts: leadsTableOpts.toString(), ctx: '{}' };
  const specSrc = '(function leadsTableR3Spec(ctx) { return (' + leadsR3Spec.toString() + ')((' + base.spec + ')(ctx), ctx); })';
  const optsSrc = opts.lq ? base.opts
    : '(function leadsTableR3Opts(ctx) { return (' + leadsR3Opts.toString() + ')((' + base.opts + ')(ctx), ctx); })';
  const ctx = '{ r3: ' + JSON.stringify({ from }) + ', ' + base.ctx.slice(1).trim();
  return listTableScript(specSrc, optsSrc, ctx);
}

module.exports = { leadsTableCore, leadsTableSpec, leadsGlanceFlags, leadsGlanceOpts, LEADS_GLANCE_SPEC_SRC, LEADS_GLANCE_OPTS_SRC, LEADS_GLANCE_CTX, leadsTableOpts, leadsTableScript, LEADS_TABLE_CSS,
  leadsPlanAddOn, leadsPlanOpts, leadsPlanTableScript, LEADS_PLAN_WORDS, LEADS_PLAN_SAY, leadsPlanWordsJson, leadsR3Spec, leadsR3Opts, leadsR3TableScript };
