'use strict';

// The Leads page "at a glance" numbers (2026-12-08, switch LEADS_GLANCE; Faran's answers 1–10):
//   A new leads · last 7 days · B urgent, no invite yet · C invite sent, no booking after 7 days
//   D consultations this week (+ today) · E typical wait for a first invite (leads 7–37 days old).
// Counted on the server from the WHOLE board read, in the same 20-second cache fill as the Leads list rows.
// Off: GET /api/leads answers exactly { leads }, the rows carry no new field, Engine Controls is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const G = require('../src/services/leadsGlanceService');
const kpi = require('../src/services/kpiService');
const LS = require('../src/services/leadStatusService');
const RE = require('../src/services/reportEmailService');
const portal = require('../src/services/consultantPortalService');
const snap = require('../src/services/leadSnapshot');

const DAY = 24 * 60 * 60 * 1000, MIN = 60 * 1000;
// Mon 7 Dec 2026, 10:30 am Toronto (EST, UTC−5).
const NOW = Date.parse('2026-12-07T15:30:00Z');
const GOOD_NOTES = { at: NOW - 2 * MIN, needsFull: false, capped: false };

function withSwitch(v, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEADS_GLANCE'), old = process.env.LEADS_GLANCE;
  if (v == null) delete process.env.LEADS_GLANCE; else process.env.LEADS_GLANCE = v;
  const back = () => { if (had) process.env.LEADS_GLANCE = old; else delete process.env.LEADS_GLANCE; };
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}

/** A Toronto wall time 'YYYY-MM-DD HH:MM' in December/January/February (EST, UTC−5) as an ISO instant. */
const est = (wall) => new Date(Date.parse(`${wall.replace(' ', 'T')}:00Z`) + 5 * 60 * MIN).toISOString();
const daysAgo = (n, hour = 10) => new Date(NOW - n * DAY + (hour - 10) * 60 * MIN).toISOString();

let nextId = 100;
function lead(extra) {
  nextId++;
  return { id: String(nextId), fullName: `Person ${nextId}`, createdAt: daysAgo(2), bookingStatus: 'Not Yet', bookingInvite: '', sourceChannel: 'Website', ...extra };
}

/**
 * One cache fill, as the server does it, on a fixed clock with a stubbed board read and notes copy.
 * @returns {{ rows, glance, reads }}
 */
async function fill(list, { sw = 'on', now = NOW, notes = GOOD_NOTES, acts = {} } = {}) {
  return withSwitch(sw, async () => {
    const origLeads = snap.leads, origState = LS.copyState, origAct = LS.activityFor, origNow = Date.now;
    let reads = 0;
    snap.leads = async () => { reads++; return list; };
    LS.copyState = () => notes;
    LS.activityFor = (id) => acts[String(id)] || null;
    Date.now = () => now;
    try {
      portal.invalidateLeadsQueue();
      const out = await portal.getLeadsQueueAndGlance();
      return { ...out, reads };
    } finally {
      snap.leads = origLeads; LS.copyState = origState; LS.activityFor = origAct; Date.now = origNow;
      snap._reset(); portal.invalidateLeadsQueue();
    }
  });
}
const act = (invites) => ({ invites, webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null });

// ── The pure helpers moved out of the weekly email ──────────────────────────────────────────────────────────

test('rankSources: today\'s labels only, most first, ties in list order, "Other" and blanks never named; n cuts', () => {
  const by = { Website: 5, 'Client Referral': 3, Facebook: 3, Other: 9, 'Not recorded': 7, 'Old label': 4, Phone: 0 };
  assert.deepEqual(RE.rankSources(by), [{ label: 'Website', count: 5 }, { label: 'Facebook', count: 3 }, { label: 'Client Referral', count: 3 }]);
  assert.deepEqual(RE.rankSources(by, 1), [{ label: 'Website', count: 5 }]);
  assert.deepEqual(RE.rankSources(null), []);
});

test('notesTrust: not read / over 22 minutes / waiting for a full re-read → not trusted with the reason; capped passes through', () => {
  assert.deepEqual(RE.notesTrust(null, NOW), { ok: false, why: 'the notes copy was not ready', capped: false });
  assert.deepEqual(RE.notesTrust({ at: 0 }, NOW), { ok: false, why: 'the notes copy was not ready', capped: false });
  assert.deepEqual(RE.notesTrust({ at: NOW - 23 * MIN }, NOW), { ok: false, why: 'the notes copy was more than 22 minutes old', capped: false });
  assert.equal(RE.notesTrust({ at: NOW - 22 * MIN }, NOW).ok, true, '22 minutes exactly is still recent');
  assert.deepEqual(RE.notesTrust({ at: NOW - MIN, needsFull: true }, NOW), { ok: false, why: 'the notes copy was waiting for a full re-read', capped: false });
  assert.deepEqual(RE.notesTrust({ at: NOW - MIN, capped: true }, NOW), { ok: true, why: '', capped: true });
});

test('countsAsLead agrees with computeKpis funnel.leads (walk-in direct clients and follow-up / existing direct consultations out)', () => {
  const list = [
    lead({}), lead({ directClient: 'Yes' }), lead({ directClient: 'Yes', originalChannel: 'Website' }),
    lead({ sourceChannel: 'Direct Retainer' }), lead({ directConsult: 'Follow-up' }), lead({ directConsult: 'Existing client' }),
    lead({ directConsult: 'New' }), lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-08 10:00' }),
  ];
  const K = kpi.computeKpis(list, '', { now: NOW, from: '2026-12-01', to: '2026-12-07' });
  assert.equal(K.funnel.leads, list.filter(kpi.countsAsLead).length);
  assert.equal(K.funnel.leads, 4);
});

// ── expiredDayOf ────────────────────────────────────────────────────────────────────────────────────────────

test('expiredDayOf: the Toronto day 7 days after the first invite of the pair, only on the Expired tab', () => {
  const sent = { bookingInvite: 'Sent', bookingStatus: 'Not Yet', createdAt: '2026-11-20T15:00:00Z' };
  // Invite at 11:30 pm Toronto on 30 Nov = 04:30 UTC on 1 Dec: the expiry is 7 Dec in Toronto (8 Dec in UTC).
  const late = Date.parse(est('2026-11-30 23:30'));
  const after = Date.parse('2026-12-08T15:30:00Z');
  assert.equal(LS.leadPhase(sent, act([late]), after), 'expired');
  assert.equal(LS.expiredDayOf(sent, act([late]), after), '2026-12-07');
  // Not yet 7 days: not on the Expired tab → ''.
  assert.equal(LS.expiredDayOf(sent, act([late]), Date.parse(est('2026-12-07 23:29'))), '');
  // An undated "Sent" with a column date only: 9:00 Toronto that day + 7 days.
  assert.equal(LS.expiredDayOf({ ...sent, inviteSentAt: '2026-11-20' }, null, NOW), '2026-11-27');
  // An undated "Sent", no note, no column date: the lead's arrival + 7 days.
  assert.equal(LS.expiredDayOf({ ...sent, createdAt: '2026-11-10T15:00:00Z' }, null, NOW), '2026-11-17');
  // An undated "Sent" with no created date: expired, but when is not known → ''.
  const noDate = { bookingInvite: 'Sent', bookingStatus: 'Not Yet', createdAt: '' };
  assert.equal(LS.leadPhase(noDate, null, NOW), 'expired');
  assert.equal(LS.expiredDayOf(noDate, null, NOW), '');
  // A resend after the pair is over starts a new pair: not expired again until 7 days after the resend.
  const first = Date.parse(est('2026-11-01 10:00')), resend = Date.parse(est('2026-12-03 10:00'));
  assert.equal(LS.expiredDayOf(sent, act([first, resend]), NOW), '', 'the new pair is still running');
  assert.equal(LS.expiredDayOf(sent, act([first, resend]), Date.parse(est('2026-12-10 10:01'))), '2026-12-10');
  // Booked: never expired.
  assert.equal(LS.expiredDayOf({ ...sent, bookingStatus: 'Booked' }, act([late]), after), '');
});

// ── Box A ───────────────────────────────────────────────────────────────────────────────────────────────────

test('Box A: last 7 days (today and the 6 before, Toronto days) = the Reporting funnel rule minus tests; still waiting = the list rows', async () => {
  const list = [
    lead({ createdAt: est('2026-12-07 08:00'), sourceChannel: 'Website' }),
    lead({ createdAt: est('2026-12-01 00:05'), sourceChannel: 'Website' }),            // the window's first day
    lead({ createdAt: est('2026-11-30 23:55'), sourceChannel: 'Facebook' }),           // one day before: out
    lead({ createdAt: est('2026-12-06 23:30'), sourceChannel: 'Client Referral' }),    // Sunday 11:30 pm Toronto = Monday in UTC: Sunday
    lead({ createdAt: est('2026-12-03 12:00'), sourceChannel: 'Client Referral', bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' }),   // booked: counted, not on the list
    lead({ createdAt: est('2026-12-02 12:00'), sourceChannel: 'Other', conversionStatus: 'Retained' }),   // retained: counted, "Other" never named
    lead({ createdAt: est('2026-12-04 12:00'), fullName: 'Test client Ana' }),                            // a test record: never counted
    lead({ createdAt: est('2026-12-04 12:00'), directClient: 'Yes' }),                                    // a walk-in direct client: not a lead
  ];
  const { rows, glance } = await fill(list);
  assert.deepEqual(glance.window, { from: '2026-12-01', to: '2026-12-07', label: 'last 7 days' });
  const nonTest = list.filter((l) => !G.isTestLead(l));
  assert.equal(glance.newLeads, kpi.computeKpis(nonTest, '', { now: NOW, from: '2026-12-01', to: '2026-12-07' }).funnel.leads);
  assert.equal(glance.newLeads, 5);
  assert.equal(glance.stillWaiting, 3, 'booked / retained / direct / test leads are not on the list');
  assert.deepEqual(glance.topSources, [{ label: 'Website', count: 2 }, { label: 'Client Referral', count: 2 }], 'a tie: the source list\'s own order');
  assert.equal(glance.testsLeftOut, 1);
  // Click = count: All tab, Received = the window, test records hidden.
  const LT = require('../src/routes/leadsTableFilters').leadsTableCore();
  const st = LT.setDates(LT.emptyState(), glance.window.from, glance.window.to);
  assert.equal(LT.filterRows(rows, st).filter((r) => !r.test).length, glance.stillWaiting);
});

test('Box A: the window is calendar days — the same 7 days across a DST change', () => {
  for (const [now, from, to] of [
    [Date.parse('2026-03-09T15:00:00Z'), '2026-03-03', '2026-03-09'],    // the week of 8 Mar (clocks forward)
    [Date.parse('2026-11-02T15:00:00Z'), '2026-10-27', '2026-11-02'],    // the week of 1 Nov (clocks back)
    [Date.parse('2026-12-08T04:30:00Z'), '2026-12-01', '2026-12-07'],    // 11:30 pm Monday in Toronto, Tuesday in UTC
    [Date.parse('2027-01-02T15:00:00Z'), '2026-12-27', '2027-01-02'],    // across the year end
  ]) {
    const g = G.computeGlance([], [], now, {});
    assert.deepEqual([g.window.from, g.window.to], [from, to], new Date(now).toISOString());
  }
});

// ── Box B ───────────────────────────────────────────────────────────────────────────────────────────────────

test('Box B: urgent rows on the New tab with no outcome; oldest wait within 30 days; older ones and no-email counted inside', async () => {
  const near = '2026-12-20';
  const list = [
    lead({ removalOrder: 'Yes', createdAt: daysAgo(3) }),                                   // in — 3 days
    lead({ deadlineDate: near, createdAt: daysAgo(0, 6), hasEmail: false }),               // in — 4.5 hours, no email
    lead({ enforcementLetter: 'Yes', createdAt: daysAgo(45) }),                             // in — older than 30 days
    lead({ removalOrder: 'Yes', outcome: 'Not Wanted' }),                                   // an outcome: out
    lead({ removalOrder: 'Yes', bookingInvite: 'Sent', inviteSentAt: '2026-12-06' }),       // invited: out
    lead({ deadlineDate: '2027-06-01' }),                                                   // far deadline: not urgent (switch on)
    lead({ removalOrder: 'Yes', fullName: 'e2e person' }),                                  // a test record: out
  ];
  const { rows, glance } = await fill(list);
  assert.equal(glance.urgentNoInvite, 3);
  assert.equal(glance.oldestUrgentMs, 3 * DAY);
  assert.equal(glance.olderUrgent, 1);
  assert.equal(glance.noEmailUrgent, 1);
  assert.equal(glance.urgentAgeLimitDays, 30);
  // Click = count: New tab, "Urgent only", no outcome, tests hidden.
  const LT = require('../src/routes/leadsTableFilters').leadsTableCore();
  const st = Object.assign(LT.emptyState(), { urgent: true });
  st.sel.phase = ['new'];
  const shown = LT.filterRows(rows, st).filter((r) => !r.test && !(r.status && r.status.key === 'outcome'));
  assert.equal(shown.length, glance.urgentNoInvite);
});

test('Box B: none urgent → 0 and no oldest wait (never a made-up age)', () => {
  const g = G.computeGlance([], [{ urgent: false, phase: 'new', status: { key: 'new' }, createdAt: daysAgo(1) }], NOW, {});
  assert.equal(g.urgentNoInvite, 0);
  assert.equal(g.oldestUrgentMs, null);
  assert.equal(g.olderUrgent, 0);
});

// ── Box C ───────────────────────────────────────────────────────────────────────────────────────────────────

test('Box C: expired in the last 7 days (no outcome) and the whole Expired tab = the weekly email\'s own number', async () => {
  const list = [
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12) }),   // expired 4 Dec: recent
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-24', createdAt: daysAgo(15) }),   // expired 1 Dec: recent (first day)
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-23', createdAt: daysAgo(16) }),   // expired 30 Nov: older
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12), outcome: 'Follow-Up' }),   // an outcome: out
    lead({ bookingInvite: 'Sent', createdAt: '' }),                                         // expiry time not known: in the tab, not recent
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-12-04', createdAt: daysAgo(4) }),    // still inside its 7 days: not expired
    lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12), fullName: 'Test client B' }),   // test: out
  ];
  const { rows, glance } = await fill(list);
  assert.equal(glance.expiredRecent, 2);
  assert.equal(glance.expiredAll, 4);
  assert.deepEqual(glance.notes, { ok: true, why: '', capped: false });
  // The weekly email counts the same leads the same way (guards against drift).
  const F = RE.figures(list, NOW, { notesState: () => GOOD_NOTES, activityFor: () => null,
    isLeadRow: (l) => portal.classifyLead(l) === 'lead' && !require('../src/utils/directConsult').isDirectConsult(l) });
  assert.equal(glance.expiredAll, F.expired);
  // Click = count: Expired tab, no outcome, expired in the last 7 days, tests hidden.
  const LT = require('../src/routes/leadsTableFilters').leadsTableCore();
  const st = LT.emptyState(); st.sel.phase = ['expired'];
  const shown = LT.filterRows(rows, st).filter((r) => !r.test && !(r.status && r.status.key === 'outcome')
    && r.expiredDay >= glance.window.from && r.expiredDay <= glance.window.to);
  assert.equal(shown.length, glance.expiredRecent);
});

test('Box C and E: a notes copy that cannot be trusted gives null with the reason — never a 0; capped passes through', async () => {
  const list = [lead({ bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12) })];
  for (const [notes, why] of [
    [{ at: 0, needsFull: false, capped: false }, 'the notes copy was not ready'],
    [{ at: NOW - 23 * MIN, needsFull: false, capped: false }, 'the notes copy was more than 22 minutes old'],
    [{ at: NOW - MIN, needsFull: true, capped: false }, 'the notes copy was waiting for a full re-read'],
  ]) {
    const { glance } = await fill(list, { notes });
    assert.equal(glance.expiredRecent, null); assert.equal(glance.expiredAll, null);
    assert.equal(glance.firstInviteMedianMs, null); assert.equal(glance.firstInviteN, null); assert.equal(glance.neverInvited, null);
    assert.deepEqual(glance.notes, { ok: false, why, capped: false });
    assert.equal(typeof glance.urgentNoInvite, 'number', 'Box B is still counted (it reads the column)');
  }
  const { glance } = await fill(list, { notes: { ...GOOD_NOTES, capped: true } });
  assert.equal(glance.expiredAll, 1);
  assert.equal(glance.notes.capped, true);
});

// ── Box D ───────────────────────────────────────────────────────────────────────────────────────────────────

test('Box D: the Consultations page\'s Booked tab on Monday–Sunday this week, test records hidden — the box = the list its link opens', async () => {
  // Wed 9 Dec 2026, 10:30 am Toronto: Monday and Tuesday are past days of the week.
  const WED = Date.parse('2026-12-09T15:30:00Z');
  const list = [
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-07 10:00' }),                                       // Monday, no outcome: Needs outcome — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-08 10:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-12-08T17:00:00Z' }),   // Tuesday, an outcome: Completed — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-09 14:00' }),                                       // today, still to come — in (today)
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-09 09:00', outcome: 'Not Wanted', outcomeChangedAt: '2026-12-09T14:45:00Z' }),   // today, done: Completed — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-11 09:00' }),                                       // Friday — in
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-13 09:00' }),                                       // Sunday — in
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-14 09:00' }),                                       // next Monday — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-10 09:00', directConsult: 'Existing client' }),     // a direct consultation — in
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-10 11:00', fullName: 'Test client C' }),           // a test record — out (hidden on the list too)
    lead({ bookingStatus: 'Slot Held', bookedSlot: '2026-12-10 13:00', squareConsultTxnId: 'sq1' }),         // paid, still "Slot Held": on no Consultations list — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-10 15:00', conversionStatus: 'Retained' }),         // retained — out
    lead({ bookingStatus: 'Booked', bookedSlot: '2026-12-10 16:00', retainerSent: '2026-12-08' }),           // a retainer under way: Completed — out
  ];
  const { glance } = await fill(list, { now: WED });
  assert.deepEqual(glance.week, { from: '2026-12-07', to: '2026-12-13' });
  assert.equal(glance.consultsWeek, 4);
  assert.equal(glance.consultsToday, 1);
  // Click = count: the page's own answer (/api/consultations-board?completed=1, as the page asks) through the page's own
  // list (the "Test records hidden" filter the switch adds), on the Booked tab with Monday–Sunday — what the link opens.
  const dash = require('../src/services/dashboardService');
  const o1 = snap.io.fetchLeads, o2 = dash.fetchAllItems;
  snap.io.fetchLeads = async () => list; dash.fetchAllItems = async () => [];
  let board;
  try { snap._reset(); board = await portal.getConsultationsBoard({ now: new Date(WED), withCompleted: true }); }
  finally { snap.io.fetchLeads = o1; dash.fetchAllItems = o2; snap._reset(); }
  const byId = (a) => a.slice().sort((x, y) => Number(x.id) - Number(y.id));
  assert.deepEqual(byId(portal.upcomingConsultRows(list, '2026-12-09')), byId(board.consultations), 'the box reads the same rows as the page (the page sorts them)');
  const pageRows = (board.consultations || []).concat(board.completed || []);
  const { listCore } = require('../src/routes/listFilters');
  const S = require('../src/routes/listSpecs');
  const LT = listCore(require('../src/routes/adminConsultation').consultGlanceFlags(S.consultListSpec({ today: () => '2026-12-09' })));
  const shown = (from, to, noTest) => {
    const st = LT.emptyState(); st.sel.tab = ['booked']; st.noTest = noTest; LT.setDates(st, from, to, 'booked');
    return LT.filterRows(pageRows, st).length;
  };
  assert.equal(shown('2026-12-07', '2026-12-13', true), glance.consultsWeek, 'the box = the Booked tab, this week, tests hidden');
  assert.equal(shown('2026-12-09', '2026-12-09', true), glance.consultsToday, '"N today" = the Booked tab, today');
  assert.equal(shown('2026-12-07', '2026-12-13', false), glance.consultsWeek + 1, 'the test record is on the page until hidden');
  // the filter's test is the boxes' own test (kpiService.TEST_NAME_RE)
  assert.ok(require('../src/routes/adminConsultation').consultGlanceFlags.toString().includes('/' + kpi.TEST_NAME_RE.source + '/i'));
});

test('Box D: the week is Monday to Sunday in Toronto, also on a Sunday night and across a DST change', () => {
  assert.deepEqual(G.weekOf('2026-12-13'), { from: '2026-12-07', to: '2026-12-13' });
  assert.deepEqual(G.weekOf('2026-12-14'), { from: '2026-12-14', to: '2026-12-20' });
  assert.deepEqual(G.weekOf('2026-11-01'), { from: '2026-10-26', to: '2026-11-01' });
  assert.deepEqual(G.weekOf('2026-03-08'), { from: '2026-03-02', to: '2026-03-08' });
  assert.deepEqual(G.weekOf('2027-01-01'), { from: '2026-12-28', to: '2027-01-03' });
});

// ── Box E ───────────────────────────────────────────────────────────────────────────────────────────────────

test('median: odd, even (mean of the two middles), none', () => {
  assert.equal(G.median([5, 1, 3]), 3);
  assert.equal(G.median([4, 1, 3, 10]), 4);
  assert.equal(G.median([1, 2]), 2);   // 1.5 rounded
  assert.equal(G.median([]), null);
  assert.equal(G.median([NaN]), null);
});

test('Box E: the median wait to the FIRST invite for leads 7–37 days old; never invited and time-unknown counted apart', async () => {
  const H = 60 * MIN;
  const a = lead({ createdAt: daysAgo(10), bookingInvite: 'Sent' });
  const b = lead({ createdAt: daysAgo(20), bookingInvite: 'Sent' });
  const c = lead({ createdAt: daysAgo(30), bookingInvite: 'Sent' });
  const never = lead({ createdAt: daysAgo(15) });                                   // still a lead, no invite
  const unknown = lead({ createdAt: daysAgo(12), bookingInvite: 'Sent' });          // invited, no note in the copy
  const booked = lead({ createdAt: daysAgo(14), bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' });   // booked with no invite
  const tooNew = lead({ createdAt: daysAgo(3), bookingInvite: 'Sent' });           // under 7 days: out
  const tooOld = lead({ createdAt: daysAgo(40), bookingInvite: 'Sent' });          // over 37 days: out
  const test1 = lead({ createdAt: daysAgo(10), fullName: 'Test client D' });       // a test: out
  const walkIn = lead({ createdAt: daysAgo(10), directClient: 'Yes' });            // not a lead: out
  const acts = {
    [a.id]: act([Date.parse(a.createdAt) + 2 * H, Date.parse(a.createdAt) + 90 * H]),   // the FIRST invite counts: 2 h
    [b.id]: act([Date.parse(b.createdAt) + 30 * H]),
    [c.id]: act([Date.parse(c.createdAt) + 5 * H]),
    [tooNew.id]: act([Date.parse(tooNew.createdAt) + 1 * H]),
    [tooOld.id]: act([Date.parse(tooOld.createdAt) + 1 * H]),
  };
  const { glance } = await fill([a, b, c, never, unknown, booked, tooNew, tooOld, test1, walkIn], { acts });
  assert.deepEqual(glance.waitWindow, { from: '2026-10-31', to: '2026-11-30' });
  assert.equal(glance.firstInviteN, 3);
  assert.equal(glance.firstInviteMedianMs, 5 * H);
  assert.equal(glance.neverInvited, 1);
  assert.equal(glance.firstInviteUnknown, 1);
  assert.equal(glance.bookedNoInvite, 1);
});

// ── The cache, the switch and the answer ────────────────────────────────────────────────────────────────────

test('getLeadsQueue: still a plain array; the glance counts booked and retained leads the rows drop', async () => {
  const list = [
    lead({ createdAt: daysAgo(1) }),
    lead({ createdAt: daysAgo(1), bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' }),
    lead({ createdAt: daysAgo(1), conversionStatus: 'Retained' }),
    lead({ createdAt: daysAgo(1), retainerSigned: '2026-12-05' }),
  ];
  const { rows, glance } = await fill(list);
  assert.equal(rows.length, 1);
  assert.equal(glance.newLeads, 4);
  assert.equal(glance.stillWaiting, 1);
  await withSwitch('on', async () => {
    const orig = snap.leads; snap.leads = async () => list;
    try { portal.invalidateLeadsQueue(); const r = await portal.getLeadsQueue(); assert.ok(Array.isArray(r)); assert.equal(r.length, 1); }
    finally { snap.leads = orig; snap._reset(); portal.invalidateLeadsQueue(); }
  });
});

test('one board read per cache fill: rows and glance share the entry; invalidate clears both; a switch flip refills', async () => {
  const list = [lead({ createdAt: new Date(Date.now() - DAY).toISOString(), removalOrder: 'Yes' })];
  const orig = snap.leads;
  let reads = 0;
  snap.leads = async () => { reads++; return list; };
  try {
    await withSwitch('on', async () => {
      portal.invalidateLeadsQueue();
      const one = await portal.getLeadsQueueAndGlance();
      const rows = await portal.getLeadsQueue();
      const glance = await portal.getLeadsGlance();
      assert.equal(reads, 1, 'the board is read once for the rows AND the numbers');
      assert.equal(rows, one.rows); assert.equal(glance, one.glance);
      portal.invalidateLeadsQueue();
      const two = await portal.getLeadsQueueAndGlance();
      assert.equal(reads, 2, 'invalidate drops both');
      assert.notEqual(two.glance, one.glance);
    });
    await withSwitch('off', async () => {
      const off = await portal.getLeadsQueueAndGlance();
      assert.equal(reads, 3, 'a switch flip refills at once');
      assert.equal(off.glance, null);
      assert.equal(await portal.getLeadsGlance(), null);
    });
  } finally { snap.leads = orig; snap._reset(); portal.invalidateLeadsQueue(); }
});

test('switch off (unset / off / anything else): no glance and the rows carry no new field', async () => {
  const list = [lead({ fullName: 'Test client E', bookingInvite: 'Sent', inviteSentAt: '2026-11-20' }), lead({})];
  for (const v of [null, 'off', 'yes', '']) {
    const { rows, glance } = await fill(list, { sw: v });
    assert.equal(glance, null, `LEADS_GLANCE=${v}`);
    for (const r of rows) { assert.ok(!('expiredDay' in r)); assert.ok(!('test' in r)); }
  }
  const { rows } = await fill(list, { sw: 'on' });
  assert.deepEqual(rows.map((r) => r.test).sort(), [false, true]);
  assert.ok(rows.every((r) => typeof r.expiredDay === 'string'));
});

test('a glance that fails to count never costs the list: rows as always, glance null', async () => {
  const orig = G.computeGlance, warn = console.warn;
  G.computeGlance = () => { throw new Error('boom'); };
  console.warn = () => {};
  try {
    const { rows, glance } = await fill([lead({})]);
    assert.equal(rows.length, 1);
    assert.equal(glance, null);
  } finally { G.computeGlance = orig; console.warn = warn; }
});

test('the glance holds numbers, days, source labels and fixed words only — never a name, an id or an email', async () => {
  const list = [
    lead({ fullName: 'Zelda Quinterro', email: 'zelda@example.com', removalOrder: 'Yes', createdAt: daysAgo(1) }),
    lead({ fullName: 'Yusuf Abernathy', bookingInvite: 'Sent', inviteSentAt: '2026-11-27', createdAt: daysAgo(12) }),
  ];
  const { glance } = await fill(list);
  const text = JSON.stringify(glance);
  for (const l of list) {
    assert.ok(!text.includes(l.fullName)); assert.ok(!text.includes(`"${l.id}"`)); assert.ok(!text.includes(l.id));
  }
  assert.ok(!/@/.test(text));
  assert.ok(!/Case Access Token|OneDrive|Client Account/i.test(text));
});

test('GET /api/leads: off answers exactly { leads }; on answers { leads, glance } from one cache entry', () => {
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const at = server.indexOf("app.get('/api/leads', async");
  assert.ok(at > 0);
  const body = server.slice(at, server.indexOf('\n});', at));
  // Round 2 Part B (2026-12-09): `lq` is {} unless LEAD_QUALIFY=on (leadPlanGate.partB) — off / panel, the same bytes
  // (pinned by sha in test/leadPlanList.test.js).
  assert.match(body, /const lq = require\('\.\/services\/leadPlanGate'\)\.partB\(\) \? \{ leadQualify: 'on' \} : \{\};/);
  assert.match(body, /if \(require\('\.\.\/config\/features'\)\.leadsGlanceOn\(\)\) \{\s*const \{ rows, glance \} = await consultantPortalService\.getLeadsQueueAndGlance\(\);\s*return res\.json\(\{ leads: rows, glance: glance \|\| null, \.\.\.lq \}\);\s*\}/);
  assert.match(body, /const leads = await consultantPortalService\.getLeadsQueue\(\);\s*res\.json\(\{ leads, \.\.\.lq \}\);/);
});

test('Engine Controls: the LEADS_GLANCE line is sent only while the switch is on; the page is otherwise unchanged', () => {
  const page = require('../src/routes/adminEngines');
  const { LG_MARKUP } = page._leadsGlanceParts;
  const offPages = [undefined, 'off', 'yes', ''].map((v) => withSwitch(v, () => page.buildEnginesHTML()));
  for (const html of offPages) {
    assert.equal(html, offPages[0]);
    assert.doesNotMatch(html, /leads-glance-line|LEADS_GLANCE/);
  }
  const on = withSwitch('on', () => page.buildEnginesHTML());
  assert.equal(on.split(LG_MARKUP).length, 2, 'once');
  assert.equal(on.replace(LG_MARKUP, ''), offPages[0], 'the page without the line is the page as it was');
  assert.doesNotMatch(LG_MARKUP, /[`\\]|\$\{/, 'it sits in a template literal: no backtick, no backslash, no ${');
  assert.match(LG_MARKUP, /Leads at a glance: switched on \(LEADS_GLANCE\)\./);
});
