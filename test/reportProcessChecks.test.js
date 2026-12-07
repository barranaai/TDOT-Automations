'use strict';

// The "Process checks" card on Summary → Reporting (round 3 step 7; switch REPORTS part "checks").
// Open-now counts, no names: waiting for an outcome, follow-up date passed, Follow-Up with no date,
// and the package of the last 7 days' consultations.
//
// Pinned here:
//   - the switch: unset / unknown = off, read at call time, alone or with any mix of the other parts;
//   - OFF = today: the same answers, the same keys, the same service calls, the same page;
//   - waiting for an outcome: the 2-working-day edge over a weekend; existing-client rows, rows with an
//     outcome, rows past the consultation stage and test records are left out;
//   - the follow-up counts equal the attention snapshot they are read from, carry its time, and reading
//     them never starts a check; no check yet / an unreadable check is never shown as 0;
//   - the no-date count is absent when FOLLOWUP_DATE_REQUIRED is off;
//   - the package: the 7-day window's edges, the two counts, payment is not part of it, the recorder's
//     meeting-time stamp when there is one (read from memory only), else the record as it is now;
//   - the block is the same for a month, a week and all time; no name and no record id in it;
//   - the page's own code, run here against a fake page.
// Offline: nothing here reads Monday, Square or Graph. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const K = require('../src/services/kpiService');
const { computeKpis } = K;
const reportParts = require('../config/reportParts');
const { kpis } = require('../src/routes/kpiRoutes');
const { reportChecksUi } = require('../src/routes/reportChecksUi');
const { reportBreakdownsUi } = require('../src/routes/reportBreakdownsUi');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const dash = require('../src/routes/adminDashboard');
const NA = require('../src/services/needsAttentionService');
const LH = require('../src/services/leadHistoryService');
const consultReady = require('../src/utils/consultReady');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-09T17:00:00Z');   // Wed 9 Dec 2026, 12:00 in Toronto
const at = (day, hhmm = '12:00') => Date.parse(`${day}T${hhmm}:00-05:00`);   // a Toronto wall time in December (UTC-5)

/** Run fn with one setting set to `value` (undefined = not set at all), then put it back. */
async function withEnv(name, value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, name);
  const old = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally { if (had) process.env[name] = old; else delete process.env[name]; }
}
const withReports = (value, fn) => withEnv('REPORTS', value, fn);

let seq = 70000;
/** A booked consultation on `day` at 10:00, plus whatever else is given. */
const consult = (day, more = {}) => ({ id: String(++seq), fullName: 'Made Up Person', createdAt: `${day}T15:00:00Z`, bookingStatus: 'Booked', bookedSlot: `${day} 10:00`, consultationHeld: day, meetingType: 'Virtual', ...more });
const ck = (leads, opts = {}) => computeKpis(leads, '', { now: NOW, checks: true, ...opts }).checks;
const waiting = (leads, now = NOW) => computeKpis(leads, '', { now, checks: true }).checks.waiting.count;
const SIGNED = { consultAgreementSent: '2026-12-01', consultAgreementSigned: '2026-12-02' };
const READY = { ...SIGNED, preConsultSubmitted: 'Yes' };

/* ── the switch ── */

test('REPORTS part "checks": unset, empty or an unknown word = off; in the list = on, with any mix of the other parts', () => {
  for (const v of [undefined, '', ' ', 'off', 'on', 'true', '1', 'yes', 'all', 'check', 'checksx', 'process', 'periods', 'outcomes', 'breakdowns', 'periods,outcomes,breakdowns', 'periods checks', 'followups']) {
    const env = v === undefined ? {} : { REPORTS: v };
    assert.equal(reportParts.on('checks', env), false, `REPORTS=${JSON.stringify(v)} is off`);
  }
  for (const v of ['checks', 'CHECKS', ' Checks ', 'checks,checks', 'nonsense,checks', 'followups, checks ']) {
    assert.equal(reportParts.on('checks', { REPORTS: v }), true, `REPORTS=${JSON.stringify(v)} is on`);
    for (const other of ['periods', 'outcomes', 'breakdowns']) assert.equal(reportParts.on(other, { REPORTS: v }), false, `and it does not turn "${other}" on`);
    assert.deepEqual(reportParts.parts({ REPORTS: v }), ['checks']);
  }
  assert.deepEqual(reportParts.parts({ REPORTS: 'checks,periods' }), ['periods', 'checks']);
  assert.deepEqual(reportParts.parts({ REPORTS: 'checks, breakdowns ,outcomes,periods' }), ['periods', 'outcomes', 'breakdowns', 'checks']);
  assert.deepEqual(reportParts.BUILT.slice(0, 4), ['periods', 'outcomes', 'breakdowns', 'checks']);
  assert.equal(reportParts.on('followups', { REPORTS: 'followups,checks' }), false, 'a part that is not built is never on');
});

test('REPORTS is read at call time from the real setting', async () => {
  await withReports(undefined, () => assert.equal(reportParts.on('checks'), false));
  await withReports('checks', () => assert.equal(reportParts.on('checks'), true));
  await withReports('off', () => assert.equal(reportParts.on('checks'), false));
});

/* ── off = as before; the block is only added ── */

const BOARD = [
  consult('2026-12-01'),                                             // waiting for an outcome
  consult('2026-12-03', { ...READY, outcome: 'Follow-Up' }),
  consult('2026-12-04', { consultAgreementSent: '2026-12-02' }),     // waiting; the client had not finished
  consult('2026-12-08', { squareConsultTxnId: 'pay_1' }),            // paid, nothing sent
  consult('2026-11-10', { outcome: 'Retain', retainerSent: '2026-11-12', retainerSigned: '2026-11-15' }),
];

test('computeKpis without { checks: true } has no "checks" key; with it every other figure is the same', () => {
  for (const [month, opts] of [['2026-12', {}], ['', {}], ['', { from: '2026-11-30', to: '2026-12-06' }], ['2026-12', { outcomes: true }], ['', { breakdowns: true }], ['2026-11', { outcomes: true, breakdowns: true }]]) {
    const off = computeKpis(BOARD, month, { now: NOW, ...opts });
    assert.ok(!('checks' in off));
    for (const v of [false, 'true', 1, 'on', null, undefined, {}]) assert.ok(!('checks' in computeKpis(BOARD, month, { now: NOW, ...opts, checks: v })), `checks: ${String(v)} is not a yes`);
    assert.ok(!('checks' in computeKpis(BOARD, month, { now: NOW, ...opts, checkFacts: { followUpNeedsDate: true } })), 'the facts alone do not ask for the block');
    const { checks, ...rest } = computeKpis(BOARD, month, { now: NOW, ...opts, checks: true });
    assert.deepEqual(rest, off);
    assert.equal(typeof checks, 'object');
  }
  assert.deepEqual(Object.keys(computeKpis(BOARD, '2026-12', { now: NOW })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel']);
  assert.deepEqual(Object.keys(computeKpis(BOARD, '2026-12', { now: NOW, outcomes: true, breakdowns: true, checks: true })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'outcomes', 'breakdowns', 'checks']);
  assert.ok(!('checks' in K.computeTrend(BOARD, { now: NOW })), 'the charts are not touched');
});

test('computeKpis stays pure with the checks: the leads are not changed, the same question gives the same answer, no name and no record id in the block', () => {
  const frozen = BOARD.map((l) => Object.freeze({ ...l }));
  Object.freeze(frozen);
  const facts = Object.freeze({ followUps: Object.freeze({ checkedAt: '2026-12-09T12:00:00.000Z', due: 2, noDate: 1, unchecked: false }), followUpNeedsDate: true,
    meeting: Object.freeze({ loadedAt: '2026-12-09T16:29:00.000Z', stamps: new Map([[`${BOARD[3].id}|2026-12-08 10:00`, 'both']]) }) });
  const a = computeKpis(frozen, '', { now: NOW, checks: true, checkFacts: facts });
  const b = computeKpis(frozen, '', { now: NOW, checks: true, checkFacts: facts });
  assert.deepEqual(a, b);
  assert.deepEqual(frozen, BOARD);
  assert.equal(facts.meeting.stamps.size, 1, 'the stamps are only read');
  const txt = JSON.stringify(a.checks);
  assert.equal(txt.includes('Made Up Person'), false, 'no name in the block');
  for (const l of BOARD) assert.equal(txt.includes(l.id), false, 'no record id in the block');
  assert.deepEqual(Object.keys(a.checks), ['today', 'waiting', 'followUps', 'followUpNoDate', 'package']);
});

test('the block is counted from NOW: a month, a week and all time carry the very same checks', () => {
  const all = ck(BOARD);
  assert.deepEqual(computeKpis(BOARD, '2026-11', { now: NOW, checks: true }).checks, all);
  assert.deepEqual(computeKpis(BOARD, '2026-10', { now: NOW, checks: true }).checks, all, 'a month with nothing in it too');
  assert.deepEqual(computeKpis(BOARD, '', { now: NOW, checks: true, from: '2026-11-30', to: '2026-12-06' }).checks, all);
  assert.equal(all.today, '2026-12-09');
  assert.equal(all.waiting.count, 2);
});

/* ── waiting for an outcome ── */

test('working days: the same counting as the attention list (Mon–Fri), over every day of five weeks', () => {
  assert.equal(K.WAITING_WORKING_DAYS, NA.PAID_UNSIGNED_WORKING_DAYS);
  for (let i = 0; i < 35; i++) {
    const day = new Date(Date.parse('2026-11-23T12:00:00Z') + i * 24 * HOUR).toISOString().slice(0, 10);
    assert.equal(K.addWorkingDays(day, K.WAITING_WORKING_DAYS), NA.paidUnsignedGraceEnd(day), day);
  }
  assert.equal(K.addWorkingDays('2026-12-04', 2), '2026-12-08', 'Friday + 2 working days = Tuesday');
  assert.equal(K.addWorkingDays('2026-12-05', 2), '2026-12-08', 'Saturday too');
  assert.equal(K.addWorkingDays('2026-12-07', 2), '2026-12-09');
  assert.equal(K.addWorkingDays('2026-12-07', 0), '2026-12-07');
});

test('waiting for an outcome: the edge over a weekend — a Friday consultation counts from Wednesday, not on the weekend, Monday or Tuesday', () => {
  const fri = [consult('2026-12-04')];
  for (const day of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08']) assert.equal(waiting(fri, at(day)), 0, `${day}: not yet`);
  assert.equal(waiting(fri, at('2026-12-08', '23:30')), 0, 'Tuesday 23:30 in Toronto is still Tuesday');
  assert.equal(waiting(fri, at('2026-12-09', '00:10')), 1, 'Wednesday, from the first minute');
  assert.equal(waiting(fri, at('2026-12-15')), 1, 'and it stays until an outcome is recorded');
  // Monday → Thursday; Thursday → the next Tuesday; Saturday → Wednesday
  const mon = [consult('2026-12-07')], thu = [consult('2026-12-03')], sat = [consult('2026-12-05')];
  assert.equal(waiting(mon, at('2026-12-09')), 0);
  assert.equal(waiting(mon, at('2026-12-10')), 1);
  assert.equal(waiting(thu, at('2026-12-07')), 0);
  assert.equal(waiting(thu, at('2026-12-08')), 1);
  assert.equal(waiting(sat, at('2026-12-08')), 0);
  assert.equal(waiting(sat, at('2026-12-09')), 1);
  assert.equal(ck(fri).waiting.workingDays, 2);
});

test('waiting for an outcome: the card\'s sentence is the rule the number is counted by — a Monday consultation is counted from Thursday', () => {
  const mon = [consult('2026-12-07')];
  const cardOn = (day) => text(reportChecksUi().card({ checks: computeKpis(mon, '', { now: at(day), checks: true }).checks }));
  const wed = cardOn('2026-12-09'), thu = cardOn('2026-12-10');
  const words = 'Consultations with no outcome recorded 2 full working days after the consultation day (a Monday consultation is counted from Thursday), and still at the consultation stage.';
  assert.ok(wed.includes('Waiting for an outcome 0 ' + words), wed);
  assert.ok(thu.includes('Waiting for an outcome 1 ' + words), thu);
  assert.ok(!/working days ago/.test(wed), 'not the words that would mean Wednesday');
  // the Monday example belongs to 2 working days only
  const three = text(reportChecksUi().card({ checks: { waiting: { count: 0, workingDays: 3 } } }));
  assert.ok(three.includes('Consultations with no outcome recorded 3 full working days after the consultation day, and still at the consultation stage.'), three);
  assert.ok(!three.includes('Monday consultation'));
});

test('waiting for an outcome: a label typed by hand in Monday is an outcome, as on the Needs outcome tab the count links to', () => {
  const { consultListSpec } = require('../src/routes/listSpecs');
  const outcomes = require('../config/outcomes');
  const tab = consultListSpec({ today: () => '2026-12-09' }).facets.tab.get;
  for (const [outcome, n, where] of [['Some New Label', 0, 'booked'], ['  ', 1, 'needs'], ['', 1, 'needs'], ['Webinar', 1, 'needs']]) {
    const l = consult('2026-12-01', { outcome });
    assert.equal(waiting([l]), n, JSON.stringify(outcome));
    assert.equal(tab({ bookedSlot: l.bookedSlot, outcome: outcomes.consultOutcomeText(l.outcome), direct: '' }), where, JSON.stringify(outcome));
  }
});

test('waiting for an outcome: only a booked row with no outcome that is still at the consultation stage', () => {
  const day = '2026-12-01';
  assert.equal(waiting([consult(day)]), 1);
  assert.equal(waiting([consult(day, { webinar: 'Yes' }), consult(day, { outcome: 'Webinar' })]), 2, 'Webinar is a mark on a lead, never an outcome');
  const out = {
    'outcome Follow-Up': { outcome: 'Follow-Up' }, 'outcome Newsletter': { outcome: 'Newsletter' }, 'outcome Not Wanted': { outcome: 'Not Wanted' }, 'outcome Retain': { outcome: 'Retain' },
    'an old outcome label': { outcome: 'Don’t Retain — Ineligible' },
    'a retainer sent': { retainerSent: '2026-12-02' }, 'a retainer signed': { retainerSigned: '2026-12-02' }, 'a retainer paid': { retainerPaid: '2026-12-02' },
    'Conversion Status Retained': { conversionStatus: 'Retained' },
    'a direct retainer client': { directClient: 'Yes', sourceChannel: 'Direct Retainer' },
    'a direct consultation about an existing client\'s file': { directConsult: 'Existing client' },
    'a time recorded by hand, never marked Booked': { bookingStatus: '' },
    'a hold still running': { bookingStatus: 'Slot Held', consultationHeld: '', slotHeldUntil: '2027-01-01T00:00:00Z' },
    'an abandoned hold': { bookingStatus: 'Abandoned', consultationHeld: '' },
    'a test record': { fullName: 'Test Client Seven' },
    'an e2e record': { fullName: 'E2E run 12' },
    'a booked time with no readable day': { bookedSlot: '2026-12' },
    'no booked time': { bookedSlot: '' },
    'a consultation still to come': { bookedSlot: '2026-12-20 10:00' },
  };
  for (const [what, more] of Object.entries(out)) assert.equal(waiting([consult(day, more)]), 0, what);
  // a direct consultation that is New or a Follow-up has an outcome to set: it counts
  assert.equal(waiting([consult(day, { directConsult: 'New' }), consult(day, { directConsult: 'Follow-up' })]), 2);
});

test('waiting for an outcome: "still at the consultation stage" is the lists\' own rule, and every counted row is one the Needs outcome tab shows', () => {
  const { classifyLead } = require('../src/services/consultantPortalService');
  const { consultListSpec } = require('../src/routes/listSpecs');
  const tab = consultListSpec({ today: () => '2026-12-09' }).facets.tab.get;
  const outcomes = require('../config/outcomes');
  const directConsult = require('../src/utils/directConsult');
  const rows = [];
  for (const bookingStatus of ['Booked', '', 'Not Yet', 'Slot Held', 'Abandoned']) for (const conversionStatus of ['', 'Retained', 'Lead']) for (const outcome of ['', 'Retain', 'Follow-Up', 'Not Wanted', 'Webinar', 'Some New Label'])
    for (const extra of [{}, { retainerSent: '2026-12-02' }, { retainerSigned: '2026-12-02' }, { retainerPaid: '2026-12-02' }, { directClient: 'Yes' }, { sourceChannel: 'Direct Retainer' }, { directConsult: 'Existing client' }, { directConsult: 'New' }])
      rows.push(consult('2026-12-01', { bookingStatus, conversionStatus, outcome, ...extra }));
  let counted = 0;
  for (const l of rows) {
    assert.equal(K.atConsultationStage(l), classifyLead(l) === 'consultation', JSON.stringify(l));
    if (waiting([l]) !== 1) continue;
    counted++;
    // what the Consultations page is sent for this row (consultRow: the outcome without the Webinar mark, the direct kind)
    const row = { bookedSlot: l.bookedSlot, outcome: outcomes.consultOutcomeText(l.outcome), direct: directConsult.isDirectConsult(l) ? directConsult.kindOf(l) : '' };
    assert.equal(tab(row), 'needs', JSON.stringify(l));
  }
  // and the other way: an unknown label is never counted (the tab does not show it either)
  assert.equal(waiting(rows.filter((l) => l.outcome === 'Some New Label')), 0);
  assert.ok(counted >= 2 && counted < rows.length);
});

/* ── follow-up date passed / Follow-Up with no date: read from the attention list ── */

const NA_ORIG = { ...NA.io };
/** The attention list's world, faked: no cases, these client records. */
function attentionWorld(leads) {
  const calls = { readCases: 0, leads: 0 };
  Object.assign(NA.io, {
    now: () => NOW,
    readCases: async () => { calls.readCases++; return []; },
    hasChecklist: async () => false, listRootFolders: async () => [], workFoldersPresent: async () => true,
    readDeepNotes: async () => ({ notes: new Map(), failed: [] }), newestChecklistRowAt: async () => 0, postNote: async () => {},
    reminderTemplateProblems: async () => [], clientIdProblems: async () => [], leadBalances: async () => [],
    leads: async () => { calls.leads++; if (leads instanceof Error) throw leads; return leads; },
    leadsOldCopyAt: () => 0,
  });
  NA._resetForTests();
  return calls;
}
const attentionBack = () => { Object.assign(NA.io, NA_ORIG); NA._resetForTests(); };
const followUp = (date, more = {}) => ({ id: String(++seq), fullName: 'Made Up Caller', outcome: 'Follow-Up', followUpDate: date, bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00', ...more });
const ADMIN = { isAdmin: true, scope: 'all', email: 'someone@example.test' };

test('follow-up counts: before any check they say "not checked" — and asking never starts a check or reads anything', async () => {
  const calls = attentionWorld([followUp('2026-12-01')]);
  try {
    assert.deepEqual(NA.followUpCounts(), { checkedAt: '', due: 0, noDate: 0, unchecked: false });
    const facts = K.checkFacts();
    assert.deepEqual(facts.followUps, { checkedAt: '', due: 0, noDate: 0, unchecked: false });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, { readCases: 0, leads: 0 }, 'no check was started');
    assert.equal(NA.view(ADMIN).running, false);
    assert.equal(NA.view(ADMIN).checkedAt, '');
    const c = ck([], { checkFacts: facts });
    assert.deepEqual(c.followUps, { checked: false, checkedAt: '', unchecked: false, due: null }, 'never a 0 that would read as "none"');
    assert.deepEqual(ck([]).followUps, c.followUps, 'no facts at all reads the same');
    for (const bad of [null, 'x', 7, { followUps: 'x' }, { followUps: { checkedAt: 'not a time', due: 4 } }, { followUps: { due: 4 } }]) assert.equal(ck([], { checkFacts: bad }).followUps.due, null, JSON.stringify(bad));
  } finally { attentionBack(); }
});

test('follow-up counts equal the attention snapshot they are read from, with its own check time', async () => {
  const leads = [
    followUp('2026-12-01'), followUp('2026-12-08'), followUp('2026-11-15'),   // passed
    followUp('2026-12-09'), followUp('2026-12-20'),                           // today / later: not passed
    followUp(''), followUp(''),                                               // no date
    followUp('2026-12-01', { fullName: 'Test Client Nine' }),                 // a test record: not listed
    followUp('2026-12-01', { outcome: 'Newsletter' }),                        // not a Follow-Up
  ];
  for (const [setting, noDate] of [[undefined, 0], ['on', 2]]) {
    await withEnv('FOLLOWUP_DATE_REQUIRED', setting, async () => {
      const calls = attentionWorld(leads);
      try {
        await NA.refresh();
        const seen = NA.view(ADMIN);
        const byKind = (k) => seen.entries.filter((e) => e.kind === k).length;
        assert.equal(byKind('followup-due'), 3);
        assert.equal(byKind('followup-no-date'), noDate);
        const before = { ...calls };
        const counts = NA.followUpCounts();
        assert.deepEqual(counts, { checkedAt: seen.checkedAt, due: byKind('followup-due'), noDate: byKind('followup-no-date'), unchecked: false });
        const facts = K.checkFacts();
        assert.deepEqual(facts.followUps, counts);
        assert.equal(facts.followUpNeedsDate, setting === 'on');
        assert.deepEqual(calls, before, 'reading the counts read nothing and started nothing');
        const c = ck([], { checkFacts: facts });
        assert.deepEqual(c.followUps, { checked: true, checkedAt: seen.checkedAt, unchecked: false, due: 3 });
        // the no-date count: only while "Follow-Up needs a date" is switched on — off, the key is not there
        if (setting === 'on') assert.equal(c.followUpNoDate, 2);
        else assert.ok(!('followUpNoDate' in c), 'absent when its switch is off');
        assert.equal(JSON.stringify(c).includes('Made Up Caller'), false);
      } finally { attentionBack(); }
    });
  }
});

test('follow-up counts: the no-date count is absent when its switch is off, whatever the snapshot holds; on, it is the snapshot\'s number', () => {
  const followUps = { checkedAt: '2026-12-09T12:00:00.000Z', due: 4, noDate: 3, unchecked: false };
  for (const off of [undefined, false, 'true', 1, 'on', null]) assert.ok(!('followUpNoDate' in ck([], { checkFacts: { followUps, followUpNeedsDate: off } })), String(off));
  const on = ck([], { checkFacts: { followUps, followUpNeedsDate: true } });
  assert.equal(on.followUpNoDate, 3);
  assert.equal(on.followUps.due, 4);
  assert.equal(ck([], { checkFacts: { followUpNeedsDate: true } }).followUpNoDate, null, 'on, but no check yet: not known — never 0');
  for (const odd of [-2, 'x', null, 2.9, Infinity]) {
    const c = ck([], { checkFacts: { followUps: { ...followUps, due: odd, noDate: odd }, followUpNeedsDate: true } });
    assert.ok(Number.isInteger(c.followUps.due) && c.followUps.due >= 0 && Number.isInteger(c.followUpNoDate) && c.followUpNoDate >= 0, String(odd));
  }
});

test('follow-up counts: a check that could not read the client records is said so — the numbers are not shown as counts', async () => {
  const calls = attentionWorld(new Error('the board could not be read'));
  try {
    await NA.refresh();
    assert.equal(calls.leads, 1);
    const counts = NA.followUpCounts();
    assert.equal(counts.unchecked, true);
    assert.ok(counts.checkedAt);
    await withEnv('FOLLOWUP_DATE_REQUIRED', 'on', () => {
      const c = ck([], { checkFacts: K.checkFacts() });
      assert.deepEqual(c.followUps, { checked: true, checkedAt: counts.checkedAt, unchecked: true, due: null });
      assert.equal(c.followUpNoDate, null);
    });
  } finally { attentionBack(); }
});

test('checkFacts: three things from memory, each on its own — one that cannot be had is simply not known', async () => {
  const boom = () => { throw new Error('not there'); };
  assert.deepEqual(K.checkFacts({ attention: { followUpCounts: boom }, outcomes: { followUpDateRequired: boom }, history: { meetingStamps: boom } }), { followUps: null, followUpNeedsDate: false, meeting: null });
  const stamps = new Map();
  const got = K.checkFacts({ attention: { followUpCounts: () => ({ checkedAt: 'x', due: 1, noDate: 0, unchecked: false }) }, outcomes: { followUpDateRequired: () => true }, history: { meetingStamps: () => ({ loadedAt: 'y', stamps }) } });
  assert.equal(got.followUps.due, 1);
  assert.equal(got.followUpNeedsDate, true);
  assert.equal(got.meeting.stamps, stamps);
  assert.equal(K.checkFacts({ outcomes: { followUpDateRequired: () => 'yes' } }).followUpNeedsDate, false, 'only a plain true');
  await withEnv('FOLLOWUP_DATE_REQUIRED', undefined, () => assert.equal(K.checkFacts().followUpNeedsDate, false));
  await withEnv('FOLLOWUP_DATE_REQUIRED', 'on', () => assert.equal(K.checkFacts().followUpNeedsDate, true));
});

/* ── package not complete, consultations of the last 7 days ── */

test('package: the two counts by the Ready rule (agreement + form) — payment is not part of it', () => {
  const day = '2026-12-07';
  const leads = [
    consult(day, READY),                                                         // ready, not paid: still ready
    consult(day, { ...READY, squareConsultTxnId: 'pay_2' }),                     // ready and paid
    consult(day, SIGNED),                                                        // signed, the form not in
    consult(day, { consultAgreementSent: '2026-12-05', preConsultSubmitted: 'Yes' }),   // sent, not signed, form in
    consult(day, { consultAgreementSent: '2026-12-05' }),                        // sent, neither
    consult(day),                                                                // never sent
    consult(day, { squareConsultTxnId: 'pay_3' }),                               // paid, never sent: "not sent" all the same
    consult(day, { directConsult: 'Existing client' }),                          // a direct consultation whose pop-up did not ask for the package
    consult(day, { ...READY, fullName: 'Test Client Three' }),                   // a test record: left out
  ];
  for (const l of leads.slice(0, 8)) assert.ok(consultReady.WORDS.includes(consultReady.consultReady(l)));
  const p = ck(leads).package;
  assert.deepEqual(p, { days: 7, from: '2026-12-03', to: '2026-12-09', base: 8, notFinished: 3, notSent: 2, ready: 2, notAsked: 1, atMeeting: 0, asNow: 8, history: false });
  assert.equal(p.notFinished + p.notSent + p.ready + p.notAsked, p.base, 'the four always add up to the base');
  assert.equal(p.atMeeting + p.asNow, p.base);
  assert.equal(K.PACKAGE_DAYS, 7);
});

test('package: the window — the last 7 days are 7 calendar days (today and the 6 before it), both ends in, and only once the consultation time has passed', () => {
  const base = (leads, now = NOW) => computeKpis(leads, '', { now, checks: true }).checks.package.base;
  assert.equal(base([consult('2026-12-03')]), 1, '6 days ago, the first of the 7 days: in');
  assert.equal(base([consult('2026-12-02')]), 0, 'the same weekday a week ago is an 8th day: out');
  assert.equal(base([consult('2026-12-01')]), 0);
  // the from–to the card prints is the window that was counted: exactly `days` calendar days
  const pk = ck([]).package;
  assert.deepEqual([pk.days, pk.from, pk.to], [7, '2026-12-03', '2026-12-09']);
  assert.equal((Date.parse(`${pk.to}T00:00:00Z`) - Date.parse(`${pk.from}T00:00:00Z`)) / 86400000 + 1, pk.days);
  // one consultation on each of the last 9 days, at 10:00: seven are in — never two of the same weekday
  const nine = ['01', '02', '03', '04', '05', '06', '07', '08', '09'].map((d) => consult(`2026-12-${d}`));
  assert.equal(base(nine), 7);
  assert.equal(base([consult('2026-12-09')]), 1, 'today 10:00, now 12:00: its time has passed');
  assert.equal(base([consult('2026-12-09', { bookedSlot: '2026-12-09 12:00' })]), 1, 'this very minute');
  assert.equal(base([consult('2026-12-09', { bookedSlot: '2026-12-09 15:00' })]), 0, 'later today: not yet');
  assert.equal(base([consult('2026-12-10')]), 0, 'tomorrow');
  assert.equal(base([consult('2026-12-09', { bookedSlot: '2026-12-09' })]), 0, 'a time with no hour: only once its day is over');
  assert.equal(base([consult('2026-12-08', { bookedSlot: '2026-12-08' })]), 1);
  assert.equal(base([consult('2026-12-08', { bookedSlot: '2026-12' })]), 0, 'no readable day');
  assert.equal(base([consult('2026-12-08', { bookedSlot: '' })]), 0);
  assert.equal(base([consult('2026-12-08', { bookingStatus: 'Abandoned', consultationHeld: '' })]), 0, 'an abandoned hold is not a consultation');
  assert.equal(base([consult('2026-12-08', { bookingStatus: '', consultationHeld: '' })]), 1, 'a time recorded by hand is a booking, as on the "Consultations booked" card');
  // "today" is the Toronto day: at 23:30 in Toronto on the 9th the window still starts on the 3rd
  assert.equal(base([consult('2026-12-03')], at('2026-12-09', '23:30')), 1);
  assert.equal(base([consult('2026-12-03')], at('2026-12-10', '00:30')), 0);
});

test('package: the recorder\'s meeting-time stamp is used when there is one for that very slot — else the record as it is now', () => {
  const a = consult('2026-12-07', READY), b = consult('2026-12-07'), c = consult('2026-12-08', READY), d = consult('2026-12-08', { consultAgreementSent: '2026-12-05' });
  const leads = [a, b, c, d];
  const asNow = ck(leads).package;
  assert.deepEqual([asNow.ready, asNow.notSent, asNow.notFinished, asNow.atMeeting, asNow.asNow, asNow.history], [2, 1, 1, 0, 4, false]);
  const stamps = new Map([
    [`${a.id}|2026-12-07 10:00`, 'both'],        // ready now, but at the meeting the client had not finished
    [`${b.id}|2026-12-07 10:00`, 'notsent'],     // the same then as now
    [`${c.id}|2026-12-01 10:00`, 'notsent'],     // an EARLIER consultation of the same record: not this slot
    ['99999|2026-12-08 10:00', 'notsent'],       // another record
    [`${d.id}|2026-12-08 10:00`, 'someword'],    // not one of the fixed words: not used
  ]);
  const p = ck(leads, { checkFacts: { meeting: { loadedAt: '2026-12-09T16:29:00.000Z', stamps } } }).package;
  assert.deepEqual([p.ready, p.notSent, p.notFinished, p.notAsked], [1, 1, 2, 0]);
  assert.deepEqual([p.atMeeting, p.asNow, p.history, p.base], [2, 2, true, 4]);
  // an empty set of stamps: history is there, nothing matched
  const none = ck(leads, { checkFacts: { meeting: { loadedAt: 'x', stamps: new Map() } } }).package;
  assert.deepEqual({ ...none, history: false }, asNow);
  assert.equal(none.history, true);
  // nothing usable handed in = as it is now
  for (const meeting of [null, undefined, {}, { stamps: {} }, { stamps: [['x', 'both']] }, 'x']) assert.deepEqual(ck(leads, { checkFacts: { meeting } }).package, asNow, JSON.stringify(meeting));
});

/* ── the recorder's stamps: memory only ── */

/** The recorder's world, faked (the two copies and the OneDrive file), as in test/leadHistory.test.js. */
function historyWorld(o = {}) {
  const w = { now: 0, leads: [], text: null, ver: 0, reads: 0, writes: 0, writeError: null, ...o };
  const orig = { ...LH.io };
  Object.assign(LH.io, {
    now: () => w.now,
    leadCopy: () => ({ leads: w.leads, at: w.now - 2 * MIN, ageMs: 2 * MIN }),
    notesState: () => ({ at: w.now - 5 * MIN, needsFull: false, capped: false }),
    activityFor: () => null,
    read: async () => { w.reads++; return w.text == null ? null : { data: JSON.parse(w.text), etag: `v${w.ver}` }; },
    write: async (data) => { if (w.writeError) throw w.writeError; w.text = JSON.stringify(data); w.ver++; w.writes++; return { etag: `v${w.ver}` }; },
    log: () => {}, warn: () => {},
  });
  w.done = () => { Object.assign(LH.io, orig); LH._reset(); };
  LH._reset();
  return w;
}

test('meeting-time stamps: off or nothing loaded = none; after a good check they are in memory — and reading them reads no file', async () => {
  const T = at('2026-12-07', '10:00');
  const seen = consult('2026-12-07', { bookedSlot: '2026-12-07 10:30', consultAgreementSent: '2026-12-05' });   // its time passes between the two checks
  const old = consult('2026-12-01', { bookedSlot: '2026-12-01 10:00' });                                        // already over when recording began: a baseline, not a meeting-time state
  const late = consult('2026-12-07', { bookedSlot: '2026-12-07 08:00' });                                       // first seen booked 3 hours after its time: late
  const w = historyWorld({ now: T, leads: [seen, old] });
  try {
    await withEnv('LEAD_HISTORY', undefined, async () => {
      assert.equal(LH.meetingStamps(), null, 'switched off');
      assert.deepEqual(await LH.runOnce(), { ok: true, outcome: 'off' });
      assert.equal(LH.meetingStamps(), null);
    });
    await withEnv('LEAD_HISTORY', 'record', async () => {
      assert.equal(LH.meetingStamps(), null, 'on, but no check has run here yet');
      assert.equal(K.checkFacts().meeting, null);
      assert.equal(w.reads, 0, 'asking read nothing');
      assert.equal((await LH.runOnce()).outcome, 'ok');   // the first check: the baseline
      assert.equal(LH.meetingStamps().stamps.size, 0, 'a baseline stamp is not a meeting-time state');
      w.now = T + HOUR; w.leads = [seen, old, late];
      const r = await LH.runOnce();
      assert.equal(r.outcome, 'ok'); assert.equal(r.wrote, true);
      const file = JSON.parse(w.text);
      assert.equal(file.leads[seen.id].at[0].ready, 'both');
      assert.equal(file.leads[old.id].at[0].how, 'baseline');
      assert.equal(file.leads[late.id].at[0].late, true);
      const reads = w.reads, writes = w.writes;
      const m = LH.meetingStamps();
      assert.deepEqual([...m.stamps], [[`${seen.id}|2026-12-07 10:30`, 'both']], 'only the stamp taken at the meeting time: not the baseline, not the late one');
      assert.equal(m.loadedAt, new Date(T + HOUR).toISOString());
      assert.deepEqual(K.checkFacts().meeting, m);
      assert.deepEqual([w.reads, w.writes], [reads, writes], 'reading the stamps read and wrote nothing');
      assert.equal(JSON.stringify([...m.stamps]).includes('Made Up'), false);

      // the client signs and fills the form AFTER the meeting: the card still counts the meeting-time state
      const now = at('2026-12-09');
      const today = [{ ...seen, ...READY }];
      assert.equal(consultReady.consultReady(today[0]), 'ready');
      const p = computeKpis(today, '', { now, checks: true, checkFacts: K.checkFacts() }).checks.package;
      assert.deepEqual([p.notFinished, p.ready, p.atMeeting, p.asNow, p.history], [1, 0, 1, 0, true]);
      // switched off again: the stamps are no longer handed out, and the card reads the record as it is now
      await withEnv('LEAD_HISTORY', 'off', () => {
        assert.equal(LH.meetingStamps(), null);
        const q = computeKpis(today, '', { now, checks: true, checkFacts: K.checkFacts() }).checks.package;
        assert.deepEqual([q.notFinished, q.ready, q.atMeeting, q.asNow, q.history], [0, 1, 0, 1, false]);
      });
    });
  } finally { w.done(); }
});

test('meeting-time stamps: a check whose write failed leaves nothing new in memory', async () => {
  const T = at('2026-12-07', '10:00');
  const seen = consult('2026-12-07', { bookedSlot: '2026-12-07 10:30' });
  const w = historyWorld({ now: T, leads: [seen] });
  try {
    await withEnv('LEAD_HISTORY', 'record', async () => {
      await LH.runOnce();
      w.now = T + HOUR; w.writeError = new Error('the write failed');
      assert.equal((await LH.runOnce()).outcome, 'failed');
      assert.equal(LH.meetingStamps().stamps.size, 0, 'what was never written is not handed out');
    });
  } finally { w.done(); }
  assert.equal(LH.meetingStamps(), null, 'and a reset clears it');
});

/* ── getKpis and the route ── */

test('getKpis: the block only when asked, from the same one read of the shared lead copy — the facts are asked for only then', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads, origCounts = NA.followUpCounts, origStamps = LH.meetingStamps;
  let reads = 0, countAsks = 0, stampAsks = 0;
  snap.leads = async () => { reads++; return BOARD; };
  NA.followUpCounts = () => { countAsks++; return { checkedAt: '2026-12-09T12:00:00.000Z', due: 5, noDate: 0, unchecked: false }; };
  LH.meetingStamps = () => { stampAsks++; return null; };
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const plain = await K.getKpis('2026-12');
    assert.deepEqual(Object.keys(plain), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'months']);
    for (const more of [undefined, null, {}, { checks: false }, { checks: 'true' }, 'checks', true, { outcomes: true }, { breakdowns: true }]) assert.ok(!('checks' in await K.getKpis('2026-12', null, more)), String(more));
    assert.deepEqual([countAsks, stampAsks], [0, 0], 'off: the attention list and the recorder are not even asked');
    reads = 0;
    const one = await K.getKpis('2026-12', null, { checks: true });
    assert.equal(reads, 1, 'the block costs no extra read');
    assert.deepEqual([countAsks, stampAsks], [1, 1]);
    assert.equal(one.checks.waiting.count, 2);
    assert.equal(one.checks.followUps.due, 5);
    assert.ok(!('outcomes' in one) && !('breakdowns' in one));
    const all = await K.getKpis('', null, { outcomes: true, breakdowns: true, checks: true });
    assert.equal(typeof all.outcomes.base, 'number');
    assert.equal(typeof all.breakdowns.booked, 'number');
    assert.deepEqual(all.checks, one.checks);
    const wk = await K.getKpis('', { from: '2026-11-30', to: '2026-12-06' }, { checks: true });
    assert.equal(wk.month, 'period');
    assert.deepEqual(wk.checks, one.checks);
    assert.ok(!('checks' in await K.getKpis('', { from: '2026-11-30', to: '2026-12-06' })));
  } finally { snap.leads = orig; NA.followUpCounts = origCounts; LH.meetingStamps = origStamps; Date.now = realNow; }
});

function fakeService(answer) {
  const calls = { getKpis: [], readPeriod: [] };
  return {
    calls,
    readPeriod(f, t) { calls.readPeriod.push([f, t]); return K.readPeriod(f, t); },
    async getKpis(...args) { calls.getKpis.push(args); if (answer instanceof Error) throw answer; return answer || { ok: true, args }; },
  };
}
async function ask(query, service) {
  const out = { status: 200, body: undefined };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
  await kpis({ query }, res, { service });
  return out;
}
const WEEK = { from: '2026-11-30', to: '2026-12-06' };

test('route, "checks" OFF: the service is called exactly as it is today, whatever the other parts say', async () => {
  for (const setting of [undefined, '', 'off', 'on', 'check', 'followups']) {
    await withReports(setting, async () => {
      for (const [query, args] of [[{}, ['']], [{ month: '2026-11' }, ['2026-11']], [{ month: 'nonsense' }, ['']], [{ ...WEEK }, ['']], [{ checks: '1' }, ['']]]) {
        const svc = fakeService();
        assert.equal((await ask(query, svc)).status, 200);
        assert.deepEqual(svc.calls.getKpis, [args], `REPORTS=${JSON.stringify(setting)} ${JSON.stringify(query)}`);
        assert.equal(svc.calls.getKpis[0].length, 1, 'one argument, as it always was');
      }
    });
  }
  for (const [setting, query, args] of [
    ['periods', { ...WEEK }, ['', WEEK]],
    ['outcomes', { month: '2026-11' }, ['2026-11', null, { outcomes: true }]],
    ['breakdowns', {}, ['', null, { breakdowns: true }]],
    ['periods,outcomes,breakdowns', { ...WEEK }, ['', WEEK, { outcomes: true, breakdowns: true }]],
  ]) {
    await withReports(setting, async () => {
      const svc = fakeService();
      await ask(query, svc);
      assert.deepEqual(svc.calls.getKpis, [args], `${setting}: nothing about the checks is handed over`);
    });
  }
});

test('route, "checks" ON: every mix of parts asks for exactly the parts that are on', async () => {
  await withReports('checks', async () => {
    for (const [query, args] of [
      [{}, ['', null, { checks: true }]],
      [{ month: '2026-11' }, ['2026-11', null, { checks: true }]],
      [{ ...WEEK }, ['', null, { checks: true }]],                       // "periods" off: from/to not read, as today
    ]) {
      const svc = fakeService();
      assert.equal((await ask(query, svc)).status, 200, JSON.stringify(query));
      assert.deepEqual(svc.calls.getKpis, [args], JSON.stringify(query));
      assert.equal(svc.calls.readPeriod.length, 0);
    }
  });
  for (const [setting, query, args] of [
    ['outcomes,checks', { month: '2026-11' }, ['2026-11', null, { outcomes: true, checks: true }]],
    ['checks,breakdowns', {}, ['', null, { breakdowns: true, checks: true }]],
    ['checks,periods', { ...WEEK }, ['', WEEK, { checks: true }]],
    ['checks,periods,outcomes,breakdowns', { ...WEEK }, ['', WEEK, { outcomes: true, breakdowns: true, checks: true }]],
  ]) {
    await withReports(setting, async () => {
      const svc = fakeService();
      await ask(query, svc);
      assert.deepEqual(svc.calls.getKpis, [args], setting);
    });
  }
  await withReports('checks,periods', async () => {
    const svc = fakeService();
    const bad = await ask({ from: '2026-12-06', to: '2026-11-30' }, svc);
    assert.equal(bad.status, 400);
    assert.equal(svc.calls.getKpis.length, 0);
    const failed = await ask({}, fakeService(new Error('the board could not be read')));
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: 'the board could not be read' });
  });
});

test('route, end to end with the real figures: part off = the answer exactly as now; part on = the same answer plus the block', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  snap.leads = async () => BOARD;
  const realNow = Date.now;
  Date.now = () => NOW;
  attentionWorld([]);
  try {
    const expected = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-12', { now: NOW }), months: K.distinctMonths(BOARD, NOW) }));
    for (const setting of [undefined, '', 'check', 'followups']) {
      const off = await withReports(setting, () => ask({ month: '2026-12' }));
      assert.equal(off.status, 200);
      assert.deepEqual(JSON.parse(JSON.stringify(off.body)), expected, `REPORTS=${JSON.stringify(setting)}: today's answer`);
      assert.ok(!('checks' in off.body));
    }
    // beside the other parts: with "checks" off their answer is exactly what it is without this piece
    for (const [setting, opts] of [['outcomes', { outcomes: true }], ['breakdowns', { breakdowns: true }], ['outcomes,breakdowns', { outcomes: true, breakdowns: true }]]) {
      const want = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-12', { now: NOW, ...opts }), months: K.distinctMonths(BOARD, NOW) }));
      const off = await withReports(setting, () => ask({ month: '2026-12' }));
      assert.deepEqual(JSON.parse(JSON.stringify(off.body)), want, setting);
      const on = JSON.parse(JSON.stringify((await withReports(`${setting},checks`, () => ask({ month: '2026-12' }))).body));
      assert.equal(typeof on.checks, 'object');
      delete on.checks;
      assert.deepEqual(on, want, `${setting} + checks: the block is the whole difference`);
    }
    const on = await withReports('checks', () => ask({ month: '2026-12' }));
    assert.equal(on.body.checks.waiting.count, 2);
    assert.deepEqual(on.body.checks.followUps, { checked: false, checkedAt: '', unchecked: false, due: null }, 'no check has run: not checked yet');
    assert.ok(!('followUpNoDate' in on.body.checks));
    assert.equal(on.body.checks.package.history, false, 'LEAD_HISTORY is off: as it is now');
    const rest = JSON.parse(JSON.stringify(on.body));
    delete rest.checks;
    assert.deepEqual(rest, expected, 'the block is the whole difference');
    const wk = await withReports('outcomes,periods,breakdowns,checks', () => ask({ from: '2026-11-30', to: '2026-12-06' }));
    assert.equal(wk.body.period.from, '2026-11-30');
    assert.deepEqual(wk.body.checks, on.body.checks);
    assert.equal(NA.view(ADMIN).running, false, 'asking for the figures never started the attention check');
  } finally { snap.leads = orig; Date.now = realNow; attentionBack(); }
});

/* ── the page helper ── */

const RPC = reportChecksUi();
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const CHECKED = { followUps: { checkedAt: '2026-12-09T12:00:00.000Z', due: 4, noDate: 2, unchecked: false } };   // 07:00 in Toronto
const answerOf = (leads, checkFacts) => JSON.parse(JSON.stringify(computeKpis(leads, '2026-12', { now: NOW, checks: true, checkFacts })));

test('page helper: the card with its counts, the "as of" time, the links and the footnotes — and no word the cards must not say', () => {
  const a = answerOf(BOARD, CHECKED);
  const html = RPC.card(a), t = text(html);
  // polish 2026-12-07: the same notes as full sentences, one per line; days and the time written as on the rest of the page and in the weekly email
  assert.ok(t.startsWith('Process checks Open now — counted as of today; the Period box does not change these numbers. No names here: the link under each count opens the list.'), t);
  assert.ok(t.includes('Waiting for an outcome 2 Consultations with no outcome recorded 2 full working days after the consultation day (a Monday consultation is counted from Thursday), and still at the consultation stage. The Needs outcome tab counts from the next day, so its number is higher. → Consultations list , Needs outcome tab'), t);
  assert.ok(t.includes('Follow-up date passed 4 From the Needs attention list, last checked 9 Dec 2026, 7:00 am (Toronto). → Needs attention , at the top of this page · Follow-Up tab'), t);
  assert.ok(!t.includes('Follow-Up with no date'), 'not in the answer (its switch is off): not on the card');
  assert.ok(t.includes('Package not complete, consultations of the last 7 days (3 Dec – 9 Dec 2026) — 3 consultations whose time has passed'), t);
  assert.ok(html.includes('<div style="font-size:13px;font-weight:600;color:#33425a">Package not complete, consultations of the last 7 days'), 'it reads as the heading of the two rows under it');
  assert.ok(t.includes('Sent, but the client had not signed the agreement or had not sent in the form 1'), t);
  assert.ok(t.includes('Not sent 1'), t);
  assert.ok(t.includes('payment is not part of it. 1 had both done. Read from the record as it is now, not as it was at the meeting time. → Consultations list , All tab (Agreement and Pre-consult columns)'), t);
  // the three notes under the card: the app sees only its own records; public holidays are not skipped (kpiService.addWorkingDays); test records
  assert.deepEqual(RPC.FOOTNOTES, ['These checks see only what is recorded in the app: work done outside the app is counted as not done.',
    'Working days are Monday to Friday; public holidays count as working days.', 'Test records are left out.']);
  assert.ok(html.endsWith('<div class="rp-notes"><div>' + RPC.FOOTNOTES.join('</div><div>') + '</div></div></div></div>'), 'one note per line, last in the box');
  assert.ok(!t.includes('Counts only'), 'said once, in the first line: "No names here: the link under each count opens the list."');
  // one note per line under each count: the sentence(s), then the link on its own line
  const under = (s) => '<div style="font-size:12px;color:#64748b;margin-top:3px">' + s + '</div>';
  assert.ok(html.includes(under('The Needs outcome tab counts from the next day, so its number is higher.') + under('→ ' + RPC.LINKS.needsOutcome)));
  assert.ok(html.includes(under('From the Needs attention list, last checked 9 Dec 2026, 7:00 am (Toronto).') + under('→ ' + RPC.LINKS.attention)));
  assert.ok(html.includes(under('1 had both done.') + under('Read from the record as it is now, not as it was at the meeting time.') + under('→ ' + RPC.LINKS.consultations)));
  // the box itself stays edge to edge like its neighbours (no width of its own); its rows and notes keep a readable width inside it
  assert.ok(html.startsWith('<div class="rp-mini rp-ck" style="margin-bottom:28px"><h4>Process checks</h4><div class="rp-fit">'));
  assert.ok(!/max-width/.test(html), 'the width limit is the page\'s rp-fit rule, on the content only');
  for (const href of ['href="/admin/consultations"', 'href="#na-panel"', 'href="/admin/retainers?outcome=Follow-Up"']) assert.ok(html.includes(href), href);
  assert.ok(!/completed|retained/i.test(t), 'never "completed" or "retained"');
  assert.ok(!t.includes('Made Up'), 'no name');
  for (const l of BOARD) assert.ok(!html.includes(l.id), 'no record id');
});

test('page helper: "not checked yet", "could not be checked", and the no-date row only when the answer carries it', () => {
  let t = text(RPC.card(answerOf(BOARD)));
  assert.ok(t.includes('Follow-up date passed not checked yet The Needs attention list has not been checked since the app last started.'), t);
  assert.ok(!/Follow-up date passed 0/.test(t), 'never a 0 for "not known"');
  t = text(RPC.card(answerOf(BOARD, { followUpNeedsDate: true })));
  assert.ok(t.includes('Follow-Up with no date not checked yet'), t);
  t = text(RPC.card(answerOf(BOARD, { ...CHECKED, followUpNeedsDate: true })));
  assert.ok(t.includes('Follow-up date passed 4 From the Needs attention list, last checked') && t.includes('Follow-Up with no date 2 From the Needs attention list, last checked 9 Dec 2026, 7:00 am (Toronto).'), t);
  t = text(RPC.card(answerOf(BOARD, { followUps: { ...CHECKED.followUps, unchecked: true }, followUpNeedsDate: true })));
  assert.ok(t.includes('Follow-up date passed could not be checked The last check of the Needs attention list (9 Dec 2026, 7:00 am, Toronto) could not read the client records.'), t);
  assert.ok(t.includes('Follow-Up with no date could not be checked'), t);
  // the answer's own flag is not enough without a readable time: nothing is claimed
  const odd = answerOf(BOARD, CHECKED);
  odd.checks.followUps.checkedAt = 'yesterday';
  assert.ok(text(RPC.card(odd)).includes('Follow-up date passed not checked yet'));
  // the time is Toronto's, whatever the season: an afternoon in July (EDT) and a minute past midnight in January (EST)
  const at = (iso) => { const a = answerOf(BOARD, { followUps: { checkedAt: iso, due: 1, noDate: 0, unchecked: false } }); return text(RPC.card(a)); };
  assert.ok(at('2026-07-15T19:05:00.000Z').includes('last checked 15 Jul 2026, 3:05 pm (Toronto).'));
  assert.ok(at('2027-01-01T05:01:00.000Z').includes('last checked 1 Jan 2027, 12:01 am (Toronto).'));
  assert.ok(at('2026-12-31T17:00:00.000Z').includes('last checked 31 Dec 2026, 12:00 pm (Toronto).'));
});

test('page helper: the package days are written "3 Dec – 9 Dec 2026" — the year on both when they differ, nothing when a day cannot be read', () => {
  const pkg = (from, to) => text(RPC.card({ checks: { package: { days: 7, from, to, base: 2 } } }));
  assert.ok(pkg('2026-12-03', '2026-12-09').includes('consultations of the last 7 days (3 Dec – 9 Dec 2026) — 2 consultations whose time has passed'));
  assert.ok(pkg('2026-11-28', '2026-12-04').includes('(28 Nov – 4 Dec 2026)'));
  assert.ok(pkg('2026-12-28', '2027-01-03').includes('(28 Dec 2026 – 3 Jan 2027)'));
  for (const [from, to] of [['', '2026-12-09'], ['2026-12-03', ''], ['3 Dec', '9 Dec'], ['2026-13-03', '2026-12-09'], ['2026-12-03', '2026-00-09'], [null, undefined]]) {
    assert.ok(pkg(from, to).includes('consultations of the last 7 days — 2 consultations whose time has passed'), JSON.stringify([from, to]));
  }
});

test('page helper: the package line says which record was read — at the meeting time for some, as it is now for the rest', () => {
  const a = consult('2026-12-07', READY), b = consult('2026-12-08');
  const some = answerOf([a, b], { meeting: { loadedAt: 'x', stamps: new Map([[`${a.id}|2026-12-07 10:00`, 'agreement']]) } });
  let t = text(RPC.card(some));
  assert.ok(t.includes('2 consultations whose time has passed'), t);
  assert.ok(t.includes('For 1 of them this is the record as it was at the meeting time; for the other 1, the record as it is now.'), t);
  assert.ok(t.includes('0 had both done.'), t);
  const all = answerOf([a], { meeting: { loadedAt: 'x', stamps: new Map([[`${a.id}|2026-12-07 10:00`, 'agreement']]) } });
  t = text(RPC.card(all));
  assert.ok(t.includes('1 consultation whose time has passed') && t.includes('For 1 of them this is the record as it was at the meeting time. →'), t);
  const none = answerOf([a, b], { meeting: { loadedAt: 'x', stamps: new Map() } });
  assert.ok(text(RPC.card(none)).includes('Read from the record as it is now, not as it was at the meeting time.'));
  const asked = answerOf([consult('2026-12-08', { directConsult: 'Existing client' })]);
  // "staff chose not to send it" is its own group: in the consultations counted above, in neither of the two rows (kpiService: notAsked)
  assert.ok(text(RPC.card(asked)).includes('1 consultation whose time has passed') && text(RPC.card(asked)).includes('Sent, but the client had not signed the agreement or had not sent in the form 0 Not sent 0'));
  assert.ok(text(RPC.card(asked)).includes('0 had both done. For 1, staff chose not to send it; those are not counted in the two rows above.'));
  assert.ok(!text(RPC.card(none)).includes('staff chose not to send it'), 'nothing is said when there are none');
});

test('page helper: an answer with no block draws nothing; odd values never reach the page as text', () => {
  for (const d of [undefined, null, {}, { checks: null }, { checks: 'x' }, { checks: 7 }]) assert.equal(RPC.card(d), '', JSON.stringify(d));
  const odd = { checks: { waiting: { count: '<img src=x onerror=1>', workingDays: '<b>' }, followUps: { checked: true, checkedAt: '<script>alert(1)</script>', due: '<i>' }, followUpNoDate: '<u>',
    package: { days: '<s>', from: '<a>', to: '"><x>', base: -4, notFinished: 'x', notSent: 2.9, ready: null, notAsked: '<q>', atMeeting: '<p>', asNow: NaN, history: true } } };
  const html = RPC.card(odd);
  for (const bad of ['<img', 'onerror', '<script', 'alert', '<i>', '<u>', '<s>', '<x>', '<q>', '<p>']) assert.ok(!html.includes(bad), bad);
  const t = text(html);
  assert.ok(t.includes('Waiting for an outcome 0') && t.includes('Not sent 2') && t.includes('consultations of the last 7 days — 0 consultations'), t);
  assert.ok(t.includes('Follow-up date passed not checked yet'), t);
  assert.ok(text(RPC.card({ checks: {} })).includes('Waiting for an outcome 0'), 'an empty block still draws a whole card');
});

test('page helper: it refers to nothing outside itself (it is injected with toString)', () => {
  const ctx = vm.createContext({});
  const a = answerOf(BOARD, { ...CHECKED, followUpNeedsDate: true });
  assert.equal(vm.runInContext('(' + reportChecksUi.toString() + ')().card(' + JSON.stringify(a) + ')', ctx), RPC.card(a));
  const src = reportChecksUi.toString();
  assert.ok(!src.includes('`') && !src.includes('${'), 'no template text: it lands inside a page script');
  assert.ok(!/<\/script/i.test(src));
});

/* ── the page ── */

function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const ON_ONLY = ['RPC', 'reportChecksUi', 'Process checks', 'Waiting for an outcome', 'Follow-up date passed', 'Follow-Up with no date', 'Package not complete', 'had not finished', 'had not signed the agreement', 'full working days',
  'not checked yet', 'outside the app shows as a miss', 'outside the app is counted as not done', 'rp-ck', 'meeting time'];
const HELPER = '\n/* The process checks (REPORTS part "checks"): the "Process checks" card, last in the Reporting figures. */\nvar RPC = (' + reportChecksUi.toString() + ')();';
const OTHER_MIXES = ['periods', 'outcomes', 'breakdowns', 'periods,outcomes', 'outcomes,breakdowns', 'periods,breakdowns', 'periods,outcomes,breakdowns'];

test('page, "checks" OFF: the page is today\'s page to the letter — alone and beside each mix of the other parts', async () => {
  const base = await withReports(undefined, () => renderRoute('/summary'));
  for (const setting of ['', 'off', 'on', 'check', 'followups', 'process']) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    assert.equal(html, base, `REPORTS=${JSON.stringify(setting)}: the same page, to the letter`);
  }
  for (const word of ON_ONLY) assert.ok(!base.includes(word), `off: no "${word}"`);
  assert.ok(base.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + mini;"), 'the figures are drawn as today');
  for (const setting of OTHER_MIXES) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    for (const word of ON_ONLY) assert.ok(!html.includes(word), `${setting}: no "${word}"`);
    assert.ok(/ \+ mini;\n\}/.test(html), `${setting}: the figures end as they did`);
    assert.equal(await withReports(`${setting},check`, () => renderRoute('/summary')), html, `${setting}: an unknown word beside it changes nothing`);
  }
});

test('page: the Client Master page is the same page with the part on or off (the card is on the Summary only)', async () => {
  const off = await withReports(undefined, () => renderRoute('/'));
  const on = await withReports('periods,outcomes,breakdowns,checks', () => renderRoute('/'));
  assert.equal(on, off);
  for (const word of ON_ONLY) assert.ok(!on.includes(word), `no "${word}"`);
});

test('page, "checks" ON: the scripts parse; the helper is on the page as written; two places are the whole difference — with every mix', async () => {
  for (const offSetting of [undefined, ...OTHER_MIXES]) {
    const onSetting = offSetting ? `${offSetting}, Checks ` : ' Checks ';
    const off = await withReports(offSetting, () => renderRoute('/summary'));
    const html = await withReports(onSetting, () => renderRoute('/summary'));
    assert.notEqual(html, off);
    const scripts = scriptsOf(html);
    assert.ok(scripts.length >= 1);
    for (const s of scripts) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
    assert.ok(html.includes(HELPER), 'the tested function, to the letter');
    assert.equal(html.split('var RPC = ').length, 2, 'once');
    assert.ok(html.indexOf('var RPC = ') < html.indexOf('function renderKpis('), 'before the code that uses it');
    assert.ok(html.includes(' + mini + RPC.card(d);\n}'), 'the card is the last of the Reporting figures');
    const back = html.replace(HELPER, '').replace(' + mini + RPC.card(d);\n}', ' + mini;\n}');
    assert.equal(back, off, `${onSetting}: these two places are the whole difference`);
  }
});

/* Run the page's own Reporting code against a small fake page and a fake fetch. */
async function pageHarness({ setting = 'checks', answers = [] } = {}) {
  const html = await withReports(setting, () => renderRoute('/summary'));
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helpers = (src.includes('var RPP = ') ? 'var RPP = (' + reportPeriodsUi.toString() + ')();\n' : '') + (src.includes('var RPO = ') ? 'var RPO = (' + reportOutcomesUi.toString() + ')();\n' : '')
    + (src.includes('var RPB = ') ? 'var RPB = (' + reportBreakdownsUi.toString() + ')();\n' : '') + (src.includes('var RPC = ') ? 'var RPC = (' + reportChecksUi.toString() + ')();\n' : '');
  const code = 'var _charts = {};\n' + helpers
    + src.slice(src.indexOf('/* ── Reporting: the monthly consultation'), src.indexOf('/* ── Render all'));
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false, attrs: {}, onchange: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }, getContext() { return {}; } });
  const tags = [{ textContent: '' }, { textContent: '' }, { textContent: '' }];
  const fetched = [];
  const queue = answers.slice();
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => tags },
    peekKey: () => 'made-up-key',
    escHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fetch: (url, opts) => {
      const a = queue.length ? queue.shift() : { status: 200, body: {} };
      const res = { status: a.status, ok: a.status >= 200 && a.status < 300, json: () => Promise.resolve(a.body) };
      fetched.push({ url, opts });
      return Promise.resolve(res);
    },
    Chart: function () { this.destroy = () => {}; },
  };
  el('rp-intro').textContent = 'Consultations and retainers by month.';
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(NOW) + '; };', sandbox);   // the page's clock, fixed
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, els, el, fetched, settle };
}
const MONTHS = ['2026-12', '2026-11'];

test('page code, "checks" ON alone: a month and All time are asked exactly as before, and the card is drawn last, the same for both', async () => {
  const month = { ...answerOf(BOARD, CHECKED), months: MONTHS };
  const all = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '', { now: NOW, checks: true, checkFacts: CHECKED }), months: MONTHS }));
  const h = await pageHarness({ setting: 'checks', answers: [{ status: 200, body: month }, { status: 200, body: all }] });
  h.sandbox.loadKpis('2026-12');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?month=2026-12', 'asked exactly as before');
  let body = h.els['kpi-body'].innerHTML;
  assert.ok(body.startsWith('<div class="rp-grid">'), 'no heading of its own');
  assert.ok(body.endsWith(RPC.card(month)), 'the card is the last thing drawn');
  const pos = (w) => body.indexOf(w);
  assert.ok(pos('New / existing') < pos('rp-funnel') && pos('Retainers signed by consultant') < pos('Process checks'), 'cards · funnel · the small lists · the card');
  assert.ok(body.includes('Paid this month'), 'the other cards read as today');
  assert.equal(h.els['kpi-month'].innerHTML, '<option value="">All time</option><option value="2026-12">Dec 2026</option><option value="2026-11">Nov 2026</option>');
  h.els['kpi-month'].value = ''; h.els['kpi-month'].onchange();
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis');
  body = h.els['kpi-body'].innerHTML;
  assert.ok(body.endsWith(RPC.card(month)), 'the same card whatever the Period box says');
});

test('page code, all four parts ON: a week draws the heading, the cards, the bar, the lists, the funnel row, the week\'s note — and the card last', async () => {
  const week = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '', { now: NOW, breakdowns: true, outcomes: true, checks: true, checkFacts: { ...CHECKED, followUpNeedsDate: true }, from: '2026-12-07', to: '2026-12-13' }), months: MONTHS }));
  const h = await pageHarness({ setting: 'periods,outcomes,breakdowns,checks', answers: [{ status: 200, body: week }] });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?from=2026-12-07&to=2026-12-13');
  const body = h.els['kpi-body'].innerHTML;
  const pos = (w) => body.indexOf(w);
  assert.ok(pos('Consultation analytics') < pos('Consultations booked') && pos('Consultation outcomes') < pos('By case type') && pos('Lead deadlines') < pos('rp-funnel')
    && pos('rp-funnel') < pos('of one week are not always the same clients') && pos('of one week are not always the same clients') < pos('Process checks'));
  assert.ok(body.endsWith(RPC.card(week)));
  assert.ok(text(body).includes('Follow-Up with no date 2'));
  assert.ok(body.includes('Paid in this period'));
});

test('page code, ON: an answer without the block (the part off on the server, an older server in a deploy) draws today\'s figures — no card; a failed read leaves no card', async () => {
  const plain = JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-12', { now: NOW }), months: MONTHS }));
  const on = await pageHarness({ setting: 'checks', answers: [{ status: 200, body: plain }, { status: 200, body: { ...answerOf(BOARD), months: MONTHS } }, { status: 500, body: { error: 'the board could not be read' } }] });
  const off = await pageHarness({ setting: '', answers: [{ status: 200, body: plain }] });
  on.sandbox.loadKpis('2026-12'); off.sandbox.loadKpis('2026-12');
  await on.settle(); await off.settle();
  assert.equal(on.els['kpi-body'].innerHTML, off.els['kpi-body'].innerHTML, 'exactly what the page draws with the part off');
  on.sandbox.loadKpis('2026-12'); await on.settle();
  assert.ok(on.els['kpi-body'].innerHTML.includes('Process checks'));
  on.sandbox.loadKpis('2026-11'); await on.settle();
  assert.ok(on.els['kpi-body'].innerHTML.includes('The figures could not be read: the board could not be read'));
  assert.ok(!on.els['kpi-body'].innerHTML.includes('Process checks'));
});

test('page code, OFF: an answer that carries the block anyway is drawn exactly as today (the card\'s code is not on the page)', async () => {
  const withBlock = { ...answerOf(BOARD, CHECKED), months: MONTHS };
  const { checks, ...plain } = withBlock;
  for (const setting of ['', 'periods,outcomes,breakdowns']) {
    const full = setting ? JSON.parse(JSON.stringify({ ...computeKpis(BOARD, '2026-12', { now: NOW, outcomes: true, breakdowns: true, checks: true }), months: MONTHS })) : withBlock;
    const { checks: _c, ...bare } = full;
    const a = await pageHarness({ setting, answers: [{ status: 200, body: full }] });
    const b = await pageHarness({ setting, answers: [{ status: 200, body: setting ? bare : plain }] });
    a.sandbox.loadKpis('2026-12'); b.sandbox.loadKpis('2026-12');
    await a.settle(); await b.settle();
    assert.equal(a.els['kpi-body'].innerHTML, b.els['kpi-body'].innerHTML);
    assert.ok(!a.els['kpi-body'].innerHTML.includes('Process checks'));
  }
  assert.ok(typeof checks === 'object');
});
