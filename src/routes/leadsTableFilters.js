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

/** The Leads spec with the "at a glance" filters, as page source text (for listTableScript). */
const LEADS_GLANCE_SPEC_SRC = '(function leadsTableGlanceSpec(ctx) { return (' + leadsGlanceFlags.toString() + ')((' + leadsTableSpec.toString() + ')(ctx), ctx); })';

/** The pure part for the Leads list (unit-tested in Node): the shared engine with the Leads spec.
    ctx.glance: with the "at a glance" filters (the switch LEADS_GLANCE on); ctx.now: the clock for them (tests). */
function leadsTableCore(ctx) {
  var spec = ctx && ctx.glance ? leadsGlanceFlags(leadsTableSpec(), ctx) : leadsTableSpec(), LT = listCore(spec);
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
  return opts && opts.glance ? listTableScript(LEADS_GLANCE_SPEC_SRC, LEADS_GLANCE_OPTS_SRC, LEADS_GLANCE_CTX) : listTableScript(leadsTableSpec, leadsTableOpts);
}

module.exports = { leadsTableCore, leadsTableSpec, leadsGlanceFlags, leadsGlanceOpts, LEADS_GLANCE_SPEC_SRC, LEADS_GLANCE_OPTS_SRC, LEADS_GLANCE_CTX, leadsTableOpts, leadsTableScript, LEADS_TABLE_CSS };
