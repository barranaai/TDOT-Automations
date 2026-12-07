'use strict';

// The outcome bar on Summary → Reporting (round 3 step 2; switch REPORTS part "outcomes").
// "Consultation analytics" above the cards; under them the "Consultation outcomes" bar and "signed so far".
//
// Pinned here:
//   - the switch: unset / unknown = off, read at call time, on its own or together with "periods";
//   - OFF = today: the same answers, the same keys, the same service calls, the same page;
//   - the base (a real booking, time passed, consultation day in the period) and what is left out of it;
//   - six groups, the first that fits wins, always adding up to the base; Webinar is never an outcome;
//   - the rate only on a base of 5 or more;
//   - a month, a week and all time; a hand-booked row with no held date; a row booked again;
//   - where the bar differs from the Consultations page's "Needs outcome" tab;
//   - the page's own code, run here against a fake page, and the bar's words (readable without colour).
// Offline: nothing here reads Monday, Square or Graph. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const vm     = require('node:vm');

const K = require('../src/services/kpiService');
const { computeKpis, outcomeGroup } = K;
const reportParts = require('../config/reportParts');
const { kpis } = require('../src/routes/kpiRoutes');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const dash = require('../src/routes/adminDashboard');
const listSpecs = require('../src/routes/listSpecs');
const { classifyLead } = require('../src/services/consultantPortalService');   // the Consultations page's own rule; loads offline

const NOW = Date.parse('2026-12-05T17:00:00Z');   // Sat 5 Dec 2026, 12:00 in Toronto
const GROUP_KEYS = ['signed', 'retain', 'followUp', 'newsletter', 'notWanted', 'none'];

/** Run fn with REPORTS set to `value` (undefined = not set at all), then put the setting back. */
async function withReports(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'REPORTS');
  const old = process.env.REPORTS;
  if (value === undefined) delete process.env.REPORTS; else process.env.REPORTS = value;
  try { return await fn(); } finally { if (had) process.env.REPORTS = old; else delete process.env.REPORTS; }
}

/** A booked consultation on `day` at 10:00 that was held, plus whatever else is given. */
const consult = (day, more = {}) => ({ fullName: 'Made Up Person', createdAt: `${day}T15:00:00Z`, bookingStatus: 'Booked', bookedSlot: `${day} 10:00`, consultationHeld: day, meetingType: 'Virtual', ...more });
const bar = (leads, month = '', opts = {}) => computeKpis(leads, month, { now: NOW, outcomes: true, ...opts }).outcomes;
const sum = (o) => GROUP_KEYS.reduce((n, k) => n + o.groups[k], 0);

// One consultation per group, all in November 2026.
const ONE_EACH = [
  consult('2026-11-02', { outcome: 'Retain', retainerSent: '2026-11-03', retainerSigned: '2026-11-05', retainerPaid: '2026-11-06' }),   // signed (and paid)
  consult('2026-11-03', { outcome: 'Retain' }),                                                                                       // retain, not signed yet
  consult('2026-11-04', { outcome: 'Follow-Up' }),
  consult('2026-11-05', { outcome: 'Newsletter' }),
  consult('2026-11-06', { outcome: 'Not Wanted' }),
  consult('2026-11-09'),                                                                                                               // no outcome yet
];

/* ── the switch ── */

test('REPORTS part "outcomes": unset, empty or an unknown word = off; in the list = on, with or without "periods"', () => {
  for (const v of [undefined, '', ' ', 'off', 'on', 'true', '1', 'yes', 'all', 'outcome', 'outcomesx', 'periods', 'periods outcomes', 'bar', 'breakdowns,followups']) {
    const env = v === undefined ? {} : { REPORTS: v };
    assert.equal(reportParts.on('outcomes', env), false, `REPORTS=${JSON.stringify(v)} is off`);
  }
  for (const v of ['outcomes', 'OUTCOMES', ' Outcomes ', 'outcomes,outcomes', 'nonsense,outcomes', 'followups, outcomes ,weekly']) {
    assert.equal(reportParts.on('outcomes', { REPORTS: v }), true, `REPORTS=${JSON.stringify(v)} is on`);
    assert.equal(reportParts.on('periods', { REPORTS: v }), false, 'and it does not turn the weeks on');
    assert.deepEqual(reportParts.parts({ REPORTS: v }), ['outcomes']);
  }
  for (const v of ['periods,outcomes', 'outcomes, periods']) assert.deepEqual(reportParts.parts({ REPORTS: v }), ['periods', 'outcomes'], 'both, each once');
  assert.deepEqual(reportParts.parts({ REPORTS: 'periods' }), ['periods'], '"periods" alone does not turn the bar on');
  assert.deepEqual(reportParts.BUILT.slice(0, 2), ['periods', 'outcomes']);   // later steps add their own words after these (their own tests pin them)
});

test('REPORTS is read at call time from the real setting', async () => {
  await withReports(undefined, () => assert.equal(reportParts.on('outcomes'), false));
  await withReports('outcomes', () => assert.equal(reportParts.on('outcomes'), true));
  await withReports('off', () => assert.equal(reportParts.on('outcomes'), false));
});

/* ── off = as before; the bar is only added ── */

test('computeKpis without { outcomes: true } has no "outcomes" key; with it every other figure is the same', () => {
  for (const [month, opts] of [['2026-11', {}], ['', {}], ['', { from: '2026-11-02', to: '2026-11-08' }]]) {
    const off = computeKpis(ONE_EACH, month, { now: NOW, ...opts });
    assert.ok(!('outcomes' in off));
    for (const v of [false, 'true', 1, 'on', null, undefined]) assert.ok(!('outcomes' in computeKpis(ONE_EACH, month, { now: NOW, ...opts, outcomes: v })), `outcomes: ${String(v)} is not a yes`);
    const on = computeKpis(ONE_EACH, month, { now: NOW, ...opts, outcomes: true });
    const { outcomes, ...rest } = on;
    assert.deepEqual(rest, off);
    assert.equal(typeof outcomes, 'object');
  }
  assert.deepEqual(Object.keys(computeKpis(ONE_EACH, '2026-11', { now: NOW })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel']);
  assert.ok(!('outcomes' in K.computeTrend(ONE_EACH, { now: NOW }).breakdown), 'the charts are not touched');
});

test('computeKpis stays pure with the bar: the leads are not changed and the same question gives the same answer', () => {
  const frozen = ONE_EACH.map((l) => Object.freeze({ ...l }));
  Object.freeze(frozen);
  const a = computeKpis(frozen, '2026-11', { now: NOW, outcomes: true });
  const b = computeKpis(frozen, '2026-11', { now: NOW, outcomes: true });
  assert.deepEqual(a, b);
  assert.deepEqual(frozen, ONE_EACH);
});

/* ── the groups ── */

test('one fixture per group: each lands in its own group, and the groups add up to the base', () => {
  const o = bar(ONE_EACH, '2026-11');
  assert.deepEqual(o.groups, { signed: 1, retain: 1, followUp: 1, newsletter: 1, notWanted: 1, none: 1 });
  assert.equal(o.base, 6);
  assert.equal(sum(o), o.base);
  assert.equal(o.signed, 1);
  assert.equal(o.signedPaid, 1);
  assert.deepEqual(Object.keys(o), ['base', 'groups', 'signed', 'signedPaid', 'signedRate', 'existingClient', 'noHeldDate', 'testNamed']);
  assert.deepEqual(Object.keys(o.groups), GROUP_KEYS, 'six groups, no other');
  assert.deepEqual(ONE_EACH.map(outcomeGroup), GROUP_KEYS);
});

test('the first group that fits wins', () => {
  const g = (more) => outcomeGroup(consult('2026-11-10', more));
  // Signed wins over every outcome and over a sent date
  for (const outcome of ['', 'Retain', 'Follow-Up', 'Newsletter', 'Not Wanted']) assert.equal(g({ outcome, retainerSent: '2026-11-11', retainerSigned: '2026-11-12' }), 'signed', outcome);
  assert.equal(g({ outcome: 'Not Wanted', directClient: 'Yes', retainerSigned: '2026-11-12' }), 'signed');
  // "Retain, not signed yet": outcome Retain, or a Retainer Sent date, or a direct retainer client — each alone, and over a later outcome
  assert.equal(g({ outcome: 'Retain' }), 'retain');
  assert.equal(g({ retainerSent: '2026-11-11' }), 'retain');
  assert.equal(g({ directClient: 'Yes' }), 'retain');
  assert.equal(g({ sourceChannel: 'Direct Retainer' }), 'retain', 'the old marker of a direct retainer client');
  for (const outcome of ['Follow-Up', 'Newsletter', 'Not Wanted']) {
    assert.equal(g({ outcome, retainerSent: '2026-11-11' }), 'retain', `${outcome} + sent`);
    assert.equal(g({ outcome, directClient: 'Yes' }), 'retain', `${outcome} + direct retainer client`);
  }
  // the outcomes themselves
  assert.equal(g({ outcome: 'Follow-Up' }), 'followUp');
  assert.equal(g({ outcome: 'Newsletter' }), 'newsletter');
  assert.equal(g({ outcome: 'Not Wanted' }), 'notWanted');
  // the two old labels read as their new meaning
  assert.equal(g({ outcome: 'Don’t Retain — Ineligible' }), 'followUp');
  assert.equal(g({ outcome: 'Don’t Retain — Not Wanted' }), 'notWanted');
  // nothing, or a text that is not an outcome
  for (const outcome of ['', ' ', undefined, null, 'retain', 'Something else']) assert.equal(g({ outcome }), 'none', String(outcome));
  // a date that cannot be read is not a date
  assert.equal(g({ retainerSigned: 'soon' }), 'none');
  assert.equal(g({ retainerSent: 'x' }), 'none');
});

test('Webinar is never an outcome: such a consultation is "No outcome yet", and there is no Webinar group', () => {
  assert.equal(outcomeGroup(consult('2026-11-10', { outcome: 'Webinar' })), 'none', 'even if the word reached the outcome');
  assert.equal(outcomeGroup(consult('2026-11-10', { outcome: '', webinar: 'Yes', webinarAt: '2026-11-11T15:00:00Z' })), 'none', 'as the lead is read: the mark is off the outcome');
  const o = bar([consult('2026-11-10', { outcome: 'Webinar' }), consult('2026-11-11', { webinar: 'Yes' })], '2026-11');
  assert.deepEqual(o.groups, { signed: 0, retain: 0, followUp: 0, newsletter: 0, notWanted: 0, none: 2 });
  assert.ok(!JSON.stringify(o).toLowerCase().includes('webinar'));
  assert.ok(!reportOutcomesUi().GROUPS.some((x) => /webinar/i.test(x.label + x.key)));
});

test('the groups always add up to the base — a mixed board, by month, by week and for all time', () => {
  const outcomesList = ['', 'Retain', 'Follow-Up', 'Newsletter', 'Not Wanted', 'Webinar', 'Don’t Retain — Ineligible', 'junk'];
  const leads = [];
  for (let i = 0; i < 120; i++) {
    const day = `2026-${String(9 + (i % 4)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
    leads.push(consult(day, {
      outcome: outcomesList[i % outcomesList.length],
      bookingStatus: ['Booked', '', 'Abandoned', 'Slot Held'][i % 4],
      consultationHeld: i % 3 ? day : '',
      retainerSent: i % 5 === 0 ? day : '',
      retainerSigned: i % 7 === 0 ? day : '',
      retainerPaid: i % 14 === 0 ? day : '',
      directClient: i % 11 === 0 ? 'Yes' : '',
      directConsult: i % 13 === 0 ? 'Existing client' : '',
      fullName: i % 17 === 0 ? 'Test Client Nine' : 'Made Up Person',
    }));
  }
  let seen = 0;
  for (const [month, opts] of [['', {}], ['2026-09', {}], ['2026-10', {}], ['2026-11', {}], ['2026-12', {}], ['', { from: '2026-11-02', to: '2026-11-08' }], ['', { from: '2026-09-01', to: '2026-12-31' }]]) {
    const o = bar(leads, month, opts);
    assert.equal(sum(o), o.base, `${month} ${JSON.stringify(opts)}`);
    assert.equal(o.signed, o.groups.signed);
    assert.ok(o.signedPaid <= o.signed && o.noHeldDate <= o.base);
    seen += o.base;
  }
  assert.ok(seen > 50, 'the fixture really fills the bar');
});

/* ── the rate ── */

test('the rate is shown only on a base of 5 or more', () => {
  assert.equal(K.OUTCOME_RATE_MIN, 5);
  const signed = (day) => consult(day, { retainerSigned: day });
  const four = [signed('2026-11-02'), consult('2026-11-03'), consult('2026-11-04'), consult('2026-11-05')];
  assert.equal(bar(four, '2026-11').base, 4);
  assert.equal(bar(four, '2026-11').signed, 1);
  assert.equal(bar(four, '2026-11').signedRate, null, 'a base of 4: no rate');
  const five = [...four, signed('2026-11-06')];
  assert.equal(bar(five, '2026-11').signedRate, 40, '2 of 5');
  assert.equal(bar([...five, consult('2026-11-09')], '2026-11').signedRate, 33.3, '2 of 6, one decimal like the other rates');
  assert.equal(bar([], '2026-11').signedRate, null);
  assert.equal(bar(five.map((l) => ({ ...l, retainerSigned: '' })), '2026-11').signedRate, 0, 'none signed on a base of 5 is a real 0%');
});

test('"have a first payment" counts only the signed ones with a Retainer Paid date', () => {
  const o = bar([
    consult('2026-11-02', { retainerSigned: '2026-11-03', retainerPaid: '2026-11-04' }),
    consult('2026-11-03', { retainerSigned: '2026-11-04' }),
    consult('2026-11-04', { retainerSent: '2026-11-05', retainerPaid: '2026-11-06' }),   // paid before signing: not a signed one
    consult('2026-11-05', { retainerSigned: '2026-12-01', retainerPaid: '2026-12-02' }), // signed in a LATER month: still "signed so far" for November's consultation
  ], '2026-11');
  assert.equal(o.signed, 3);
  assert.equal(o.signedPaid, 2);
  assert.equal(o.groups.retain, 1);
});

/* ── the base ── */

test('the base: a real booking whose time has passed — not a future one, not a hold, not a lead with no booking', () => {
  const leads = [
    consult('2026-12-01'),                                                                  // passed
    consult('2026-12-05', { bookedSlot: '2026-12-05 11:59', consultationHeld: '' }),        // today, one minute ago
    consult('2026-12-05', { bookedSlot: '2026-12-05 12:01', consultationHeld: '2026-12-05' }), // today, in one minute: not yet
    consult('2026-12-15', { consultationHeld: '' }),                                        // upcoming
    { fullName: 'Made Up Lead', createdAt: '2026-12-01T15:00:00Z' },                         // never booked
    { fullName: 'Made Up Lead', createdAt: '2026-12-01T15:00:00Z', outcome: 'Follow-Up' },   // an outcome set on a lead with no consultation
    consult('2026-12-02', { bookingStatus: 'Abandoned', consultationHeld: '' }),            // a hold that ran out unpaid
    consult('2026-12-03', { bookingStatus: 'Slot Held', consultationHeld: '', slotHeldUntil: '2026-12-01T00:00:00Z' }),   // a dead hold
  ];
  const o = bar(leads, '2026-12');
  assert.equal(o.base, 2);
  assert.deepEqual(o.groups, { signed: 0, retain: 0, followUp: 0, newsletter: 0, notWanted: 0, none: 2 });
  assert.equal(bar(leads).base, 2, 'all time: the same two');
  // one minute later the 12:01 one has passed too
  assert.equal(bar(leads, '2026-12', { now: NOW + 2 * 60000 }).base, 3);
});

test('a hand-booked row with no held date is in the bar (the "Consultations held" card does not count it — said as noHeldDate)', () => {
  const byHand = { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', bookingStatus: '', bookedSlot: '2026-11-12 14:00', outcome: 'Follow-Up' };   // typed by hand: no status, no held date
  const usual = consult('2026-11-13', { outcome: 'Retain' });
  const k = computeKpis([byHand, usual], '2026-11', { now: NOW, outcomes: true });
  assert.equal(k.outcomes.base, 2);
  assert.equal(k.outcomes.groups.followUp, 1, 'the hand-booked one is counted, under its outcome');
  assert.equal(k.outcomes.noHeldDate, 1);
  assert.equal(k.consultations.held, 1, 'the card needs a held date: it counts one');
  assert.equal(k.consultations.booked, 2);
  // with a held date and no booked time at all: counted on the held date
  const heldOnly = { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', consultationHeld: '2026-11-20' };
  const o = bar([heldOnly], '2026-11');
  assert.equal(o.base, 1);
  assert.equal(o.noHeldDate, 0);
  assert.equal(bar([heldOnly], '2026-10').base, 0);
  // a booked time that cannot be read at all: the held date places it
  assert.equal(bar([{ ...heldOnly, bookedSlot: 'to be confirmed' }], '2026-11').base, 1);
});

test('a row booked again keeps its old held date, but lands in its NEW time\'s period', () => {
  // first consultation 20 Oct (held date stamped then); booked again for 18 Nov — the held date stays 20 Oct
  const again = consult('2026-11-18', { consultationHeld: '2026-10-20', outcome: 'Follow-Up' });
  assert.equal(bar([again], '2026-11').base, 1, 'November: where the new time is');
  assert.equal(bar([again], '2026-10').base, 0, 'not October, where the old held date is');
  assert.equal(bar([again], '', { from: '2026-11-16', to: '2026-11-22' }).base, 1, 'the week of the new time');
  assert.equal(bar([again], '', { from: '2026-10-19', to: '2026-10-25' }).base, 0, 'not the week of the old held date');
  assert.equal(bar([again], '2026-11').noHeldDate, 0, 'it has a held date');
  // the "Consultations held" card goes by the held date — the difference the side note is about
  assert.equal(computeKpis([again], '2026-11', { now: NOW }).consultations.held, 0);
  assert.equal(computeKpis([again], '2026-10', { now: NOW }).consultations.held, 1);
  // booked again for a time still ahead: not in the bar anywhere, though the old held date has passed
  const ahead = consult('2026-12-20', { consultationHeld: '2026-10-20' });
  assert.equal(bar([ahead]).base, 0);
});

test('booked again with the new time typed by hand (no readable hour): not counted until that day has come, whatever the old held date says', () => {
  const WEEKS = [{ from: '2026-12-14', to: '2026-12-20' }, { from: '2026-10-19', to: '2026-10-25' }];
  for (const slot of ['2026-12-20', '2026-12-20 9:00', '2026-12-20 2pm', '2027-01']) {
    const l = consult('2026-12-20', { bookedSlot: slot, consultationHeld: '2026-10-20', outcome: 'Follow-Up' });
    for (const m of ['', '2026-10', '2026-12', '2027-01']) assert.equal(bar([l], m).base, 0, `${slot} · ${m || 'all time'}`);
    for (const w of WEEKS) assert.equal(bar([l], '', w).base, 0, `${slot} · the week from ${w.from}`);
  }
  // once the day has come it is counted, in the new day's period (today itself counts: the hour cannot be read)
  for (const slot of ['2026-12-05', '2026-12-03 9:00']) {
    const l = consult('2026-12-03', { bookedSlot: slot, consultationHeld: '2026-10-20' });
    assert.equal(bar([l], '2026-12').base, 1, slot);
    assert.equal(bar([l], '2026-10').base, 0, slot);
    assert.equal(bar([l], '', { from: '2026-11-30', to: '2026-12-06' }).base, 1, slot);
  }
  // the cards are not touched by this: they still go by the held date
  const l = consult('2026-12-20', { bookedSlot: '2026-12-20', consultationHeld: '2026-10-20' });
  assert.deepEqual(computeKpis([l], '2026-10', { now: NOW, outcomes: true }).consultations, computeKpis([l], '2026-10', { now: NOW }).consultations);
  assert.equal(computeKpis([l], '2026-10', { now: NOW }).consultations.held, 1);
});

test('a booked time with a month but no readable day: a month counts it under that month; a week places it by the held date, like the held card', () => {
  const l = consult('2026-11-03', { bookedSlot: '2026-11', consultationHeld: '2026-11-03', outcome: 'Newsletter' });
  assert.equal(bar([l], '2026-11').base, 1);
  const week = computeKpis([l], '', { now: NOW, outcomes: true, from: '2026-11-02', to: '2026-11-08' });
  assert.equal(week.outcomes.base, 1, 'the bar');
  assert.equal(week.consultations.held, 1, 'the card: the same one');
  assert.equal(week.period.unreadable, 1, 'and it is still said under the week as a record with an unreadable date');
  assert.equal(week.outcomes.groups.newsletter, 1);
  assert.equal(bar([l], '', { from: '2026-11-09', to: '2026-11-15' }).base, 0, 'not another week of the same month');
  // no held date either: no day to place it on — left out of the week (it is in the "unreadable date" count)
  const noHeld = { ...l, consultationHeld: '', squareConsultTxnId: 'made-up-txn' };
  const w2 = computeKpis([noHeld], '', { now: NOW, outcomes: true, from: '2026-11-02', to: '2026-11-08' });
  assert.equal(w2.outcomes.base, 0);
  assert.equal(w2.period.unreadable, 1);
});

/* ── the period ── */

test('a month, a week and all time: the consultation day decides, both week ends in', () => {
  const leads = [
    consult('2026-10-30', { outcome: 'Newsletter' }),
    consult('2026-11-01', { outcome: 'Follow-Up' }),                                        // Sunday
    consult('2026-11-02', { outcome: 'Retain' }),                                           // Monday
    consult('2026-11-08', { bookedSlot: '2026-11-08 23:30', outcome: 'Not Wanted' }),       // Sunday 23:30: that Sunday
    consult('2026-11-09'),                                                                   // the next Monday
    consult('2026-11-30', { retainerSigned: '2026-12-02' }),
  ];
  assert.equal(bar(leads).base, 6, 'all time');
  assert.equal(bar(leads, '2026-10').base, 1);
  assert.deepEqual(bar(leads, '2026-11').groups, { signed: 1, retain: 1, followUp: 1, newsletter: 0, notWanted: 1, none: 1 });
  const wk = bar(leads, '', { from: '2026-11-02', to: '2026-11-08' });
  assert.deepEqual(wk.groups, { signed: 0, retain: 1, followUp: 0, newsletter: 0, notWanted: 1, none: 0 }, 'Mon 2 – Sun 8 Nov: both ends in');
  assert.equal(wk.base, 2);
  assert.equal(bar(leads, '', { from: '2026-10-26', to: '2026-11-01' }).base, 2, 'the week before, across the month end and the clock change');
  // a month by its key = the same month by from–to
  assert.deepEqual(bar(leads, '', { from: '2026-11-01', to: '2026-11-30' }), bar(leads, '2026-11'));
  // the answer for a period still carries the period
  assert.deepEqual(computeKpis(leads, '', { now: NOW, outcomes: true, from: '2026-11-02', to: '2026-11-08' }).period, { from: '2026-11-02', to: '2026-11-08', unreadable: 0 });
});

/* ── left out of the bar ── */

test('direct "Existing client" consultations are left out of the bar and counted beside it; New and Follow-up ones are in', () => {
  const dc = (kind, more = {}) => consult('2026-11-10', { directConsult: kind, ...more });
  const leads = [dc('Existing client'), dc('Existing client', { outcome: 'Retain', retainerSigned: '2026-11-12' }), dc('New', { outcome: 'Follow-Up' }), dc('Follow-up'), consult('2026-11-11')];
  const o = bar(leads, '2026-11');
  assert.equal(o.existingClient, 2);
  assert.equal(o.base, 3);
  assert.deepEqual(o.groups, { signed: 0, retain: 0, followUp: 1, newsletter: 0, notWanted: 0, none: 2 });
  // the marker kept in consultOption counts the same
  const viaOption = consult('2026-11-10', { consultOption: JSON.stringify({ directConsult: { kind: 'Existing client' } }) });
  assert.equal(bar([viaOption], '2026-11').existingClient, 1);
  assert.equal(bar([viaOption], '2026-11').base, 0);
  // only those in the period and already passed are counted beside the bar
  assert.equal(bar(leads, '2026-10').existingClient, 0);
  assert.equal(bar([consult('2026-12-20', { directConsult: 'Existing client', consultationHeld: '' })]).existingClient, 0);
  // an "existing" relationship label on an ordinary booking is NOT this: it stays in the bar
  assert.equal(bar([consult('2026-11-10', { relationshipWithTdot: 'Existing client' })], '2026-11').base, 1);
});

test('test-named records are left out of the bar (the attention list\'s own name rule); the older cards still count them', () => {
  const names = ['Test Client', 'test client three', 'Anna TEST CLIENT', 'E2E Booking Check', 'run e2e 14'];
  for (const fullName of names) {
    const k = computeKpis([consult('2026-11-10', { fullName, outcome: 'Retain', retainerSigned: '2026-11-11' })], '2026-11', { now: NOW, outcomes: true });
    assert.equal(k.outcomes.base, 0, fullName);
    assert.equal(k.outcomes.testNamed, 1, fullName);
    assert.equal(k.outcomes.existingClient, 0);
    assert.equal(k.consultations.booked, 1, 'the older card is not changed');
    assert.equal(k.retainers.signed, 1);
  }
  // a row whose name is only in `name`
  assert.equal(bar([consult('2026-11-10', { fullName: '', name: 'Test Client' })], '2026-11').base, 0);
  // a test-named existing-client row is a test record first
  const both = bar([consult('2026-11-10', { fullName: 'Test Client', directConsult: 'Existing client' })], '2026-11');
  assert.deepEqual([both.testNamed, both.existingClient, both.base], [1, 0, 0]);
  // names that only look alike stay in
  for (const fullName of ['Tester Clientele', 'Contest Client', 'Latest Clients Ltd', 'Made Up Person', '']) assert.equal(bar([consult('2026-11-10', { fullName })], '2026-11').base, 1, fullName);
  // the same words as the attention list's rule
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'needsAttentionService.js'), 'utf8');
  const m = /const TEST_NAME_RE = (\/.+\/[a-z]*);/.exec(src);
  assert.ok(m, 'the attention list still has its name rule');
  assert.equal(String(K.TEST_NAME_RE), m[1]);
});

/* ── where the bar differs from the Consultations page's "Needs outcome" tab ── */

test('differences from the "Needs outcome" tab: today\'s rows, blank-status rows and rescued holds', () => {
  const TODAY = '2026-12-05';
  const tabOf = listSpecs.consultListSpec({ today: () => TODAY }).facets.tab.get;
  // 1. TODAY's consultation whose time has passed, no outcome: the tab waits for the day to be over; the bar counts it now
  const today = consult(TODAY, { bookedSlot: `${TODAY} 09:00`, consultationHeld: TODAY });
  assert.equal(tabOf({ bookedSlot: today.bookedSlot, outcome: '' }), 'booked', 'the tab: still under Booked today');
  assert.equal(bar([today], '2026-12').groups.none, 1, 'the bar: "No outcome yet" as soon as the time has passed');
  // yesterday's is on both
  assert.equal(tabOf({ bookedSlot: '2026-12-04 09:00', outcome: '' }), 'needs');
  assert.equal(bar([consult('2026-12-04')], '2026-12').groups.none, 1);
  // the tab shows only rows with NO outcome; the bar keeps every consultation, under its outcome
  assert.equal(tabOf({ bookedSlot: '2026-12-04 09:00', outcome: 'Follow-Up' }), 'booked');
  assert.equal(bar([consult('2026-12-04', { outcome: 'Follow-Up' })], '2026-12').groups.followUp, 1);
  // 2. a BLANK-status row (the time typed by hand, status never set): a booking by the reporting rule, in the bar
  const blank = { fullName: 'Made Up Person', createdAt: '2026-11-30T15:00:00Z', bookingStatus: '', bookedSlot: '2026-12-02 15:00' };
  assert.equal(K.bookingKind(blank, NOW), 'booked');
  assert.equal(bar([blank], '2026-12').groups.none, 1);
  assert.notEqual(classifyLead(blank), 'consultation', 'the Consultations page (so its Needs outcome tab) does not list it');
  // 3. RESCUED holds: a hold the status still calls Abandoned / Slot Held, but paid or held — a real booking, in the bar
  const rescued = [
    consult('2026-12-01', { bookingStatus: 'Abandoned', consultationHeld: '', squareConsultTxnId: 'made-up-txn' }),   // paid after the hold ran out
    consult('2026-12-02', { bookingStatus: 'Slot Held', consultationHeld: '', squareConsultTxnId: 'made-up-txn' }),   // the confirmation never arrived
    consult('2026-12-03', { bookingStatus: 'Abandoned', consultationHeld: '', consultPayment: JSON.stringify({ v: 1, kind: 'cash', amountCents: 15000, on: '2026-12-03', by: 'Staff One', at: '2026-12-03T15:00:00Z' }) }),   // paid in cash, recorded by staff
    consult('2026-12-04', { bookingStatus: 'Abandoned' }),                                                             // held date present
  ];
  for (const l of rescued) assert.equal(K.bookingKind(l, NOW), 'booked');
  for (const l of rescued) assert.notEqual(classifyLead(l), 'consultation', 'the Consultations page goes by the status word: not listed there');
  assert.equal(classifyLead(consult('2026-12-04')), 'consultation', 'a usual booked row is listed there');
  assert.equal(bar(rescued, '2026-12').base, 4);
  // a hold nobody rescued is not a consultation: not in the bar
  const dead = consult('2026-12-01', { bookingStatus: 'Abandoned', consultationHeld: '' });
  assert.equal(bar([dead], '2026-12').base, 0);
  // an "Existing client" direct consultation: on neither (the tab has no outcome to ask for; the bar counts it beside)
  assert.equal(tabOf({ bookedSlot: '2026-12-04 09:00', outcome: '', direct: 'Existing client' }), 'booked');
  assert.equal(bar([consult('2026-12-04', { directConsult: 'Existing client' })], '2026-12').base, 0);
});

/* ── getKpis and the route ── */

test('getKpis: the bar only when asked, from the same one read of the shared lead copy', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  let calls = 0;
  snap.leads = async () => { calls++; return ONE_EACH; };
  try {
    const plain = await K.getKpis('2026-11');
    assert.deepEqual(Object.keys(plain), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel', 'months']);
    for (const more of [undefined, null, {}, { outcomes: false }, { outcomes: 'true' }, 'outcomes', true]) assert.ok(!('outcomes' in await K.getKpis('2026-11', null, more)), String(more));
    calls = 0;
    const withBar = await K.getKpis('2026-11', null, { outcomes: true });
    assert.equal(calls, 1, 'the bar costs no extra read');
    assert.equal(withBar.outcomes.base, 6);
    assert.equal(withBar.month, '2026-11');
    assert.ok(Array.isArray(withBar.months));
    const all = await K.getKpis('', null, { outcomes: true });
    assert.equal(all.month, 'all');
    assert.equal(all.outcomes.base, 6);
    const wk = await K.getKpis('', { from: '2026-11-02', to: '2026-11-08' }, { outcomes: true });
    assert.equal(wk.month, 'period');
    assert.equal(wk.outcomes.base, 5);
    assert.deepEqual(wk.period, { from: '2026-11-02', to: '2026-11-08', unreadable: 0 });
    assert.ok(!('outcomes' in await K.getKpis('', { from: '2026-11-02', to: '2026-11-08' })));
  } finally { snap.leads = orig; }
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

test('route, "outcomes" OFF: the service is called exactly as before, whatever "periods" says', async () => {
  for (const setting of [undefined, '', 'off', 'on', 'outcome', 'followups']) {
    await withReports(setting, async () => {
      for (const [query, args] of [[{}, ['']], [{ month: '2026-11' }, ['2026-11']], [{ month: 'nonsense' }, ['']], [{ ...WEEK }, ['']], [{ outcomes: '1' }, ['']]]) {
        const svc = fakeService();
        assert.equal((await ask(query, svc)).status, 200);
        assert.deepEqual(svc.calls.getKpis, [args], `REPORTS=${JSON.stringify(setting)} ${JSON.stringify(query)}`);
        assert.equal(svc.calls.getKpis[0].length, 1, 'one argument, as it always was');
      }
    });
  }
  await withReports('periods', async () => {
    for (const [query, args] of [[{}, ['']], [{ month: '2026-11' }, ['2026-11']], [{ ...WEEK }, ['', WEEK]]]) {
      const svc = fakeService();
      await ask(query, svc);
      assert.deepEqual(svc.calls.getKpis, [args], JSON.stringify(query));
    }
  });
});

test('route, "outcomes" ON with "periods" OFF: a month and all time ask for the bar; from/to are still ignored', async () => {
  await withReports('outcomes', async () => {
    for (const [query, args] of [
      [{}, ['', null, { outcomes: true }]],
      [{ month: '2026-11' }, ['2026-11', null, { outcomes: true }]],
      [{ month: 'nonsense' }, ['', null, { outcomes: true }]],
      [{ ...WEEK }, ['', null, { outcomes: true }]],                         // not read: all time, as with both parts off
      [{ from: 'x' }, ['', null, { outcomes: true }]],
      [{ month: '2026-11', ...WEEK }, ['2026-11', null, { outcomes: true }]],
    ]) {
      const svc = fakeService();
      assert.equal((await ask(query, svc)).status, 200, JSON.stringify(query));
      assert.deepEqual(svc.calls.getKpis, [args], JSON.stringify(query));
      assert.equal(svc.calls.readPeriod.length, 0);
    }
  });
});

test('route, both parts ON: a week asks for the bar too; a wrong period is still refused', async () => {
  await withReports('periods,outcomes', async () => {
    let svc = fakeService();
    await ask({ ...WEEK }, svc);
    assert.deepEqual(svc.calls.getKpis, [['', WEEK, { outcomes: true }]]);
    svc = fakeService();
    await ask({ month: '2026-11' }, svc);
    assert.deepEqual(svc.calls.getKpis, [['2026-11', null, { outcomes: true }]]);
    svc = fakeService();
    const bad = await ask({ from: '2026-12-06', to: '2026-11-30' }, svc);
    assert.equal(bad.status, 400);
    assert.equal(svc.calls.getKpis.length, 0);
    svc = fakeService(new Error('the board could not be read'));
    const failed = await ask({}, svc);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: 'the board could not be read' });
  });
});

test('route, end to end with the real figures: the answer carries the bar only with the part on', async () => {
  const snap = require('../src/services/leadSnapshot');
  const orig = snap.leads;
  snap.leads = async () => ONE_EACH;
  try {
    const off = await withReports(undefined, () => ask({ month: '2026-11' }));
    assert.equal(off.status, 200);
    assert.ok(!('outcomes' in off.body));
    const on = await withReports('outcomes', () => ask({ month: '2026-11' }));
    assert.equal(on.body.outcomes.base, 6);
    assert.equal(on.body.outcomes.signedRate, 16.7);
    const { outcomes, ...rest } = on.body;
    assert.deepEqual(rest, off.body, 'everything else in the answer is the same');
    const wk = await withReports('outcomes,periods', () => ask({ from: '2026-11-02', to: '2026-11-08' }));
    assert.equal(wk.body.outcomes.base, 5);
    assert.equal(wk.body.period.from, '2026-11-02');
  } finally { snap.leads = orig; }
});

/* ── the page helper ── */

const RPO = reportOutcomesUi();
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const answerOf = (leads, month = '2026-11', opts = {}) => JSON.parse(JSON.stringify(computeKpis(leads, month, { now: NOW, outcomes: true, ...opts })));

test('page helper: the sub-heading, the bar\'s title, the six groups in words with their counts, and the "signed so far" line', () => {
  assert.equal(text(RPO.heading()), 'Consultation analytics');
  const five = [...ONE_EACH.slice(0, 5)];
  const h = RPO.bar(answerOf(five));
  const t = text(h);
  assert.ok(t.startsWith('Consultation outcomes — 5 consultations whose time has passed in this period'), t);
  // readable without colour: every group is written with its count, in the order they are matched …
  assert.ok(t.includes('Signed 1 Retain, not signed yet 1 Follow-Up 1 Newsletter 1 Not Wanted 1 No outcome yet 0'), t);
  assert.deepEqual(RPO.GROUPS.map((g) => g.label), ['Signed', 'Retain, not signed yet', 'Follow-Up', 'Newsletter', 'Not Wanted', 'No outcome yet']);
  assert.deepEqual(RPO.GROUPS.map((g) => g.key), GROUP_KEYS, 'the names the server sends');
  // … and the bar itself says the same to a screen reader
  assert.ok(h.includes('role="img" aria-label="Signed 1, Retain, not signed yet 1, Follow-Up 1, Newsletter 1, Not Wanted 1, No outcome yet 0"'));
  // the bar: one piece per group that has any, widths adding up to the whole
  const widths = [...h.matchAll(/width:([\d.]+)%/g)].map((m) => Number(m[1]));
  assert.deepEqual(widths, [20, 20, 20, 20, 20]);
  assert.equal(new Set(RPO.GROUPS.map((g) => g.color)).size, 6, 'six different colours — and never colour alone');
  assert.ok(t.includes('1 of 5 signed so far (20%) · 1 of those have a first payment'), t);
  // the footnotes, word for word (reworded as full sentences 2026-12-07 — the same five, the same meaning: "time passed", "so far")
  const NOTES = [
    "'Time passed' does not mean the client came: a no-show is counted too.",
    "'Signed so far' is low for a recent period and goes up as more clients sign.",
    'The bar counts consultations, not people.',
    "'Signed' in the bar is not the 'Retainers signed' card or the 'Signed' step of the Leads → Paid row: those count every retainer signed in the period.",
    'An outcome left from an earlier consultation on the same record counts for the later one.',
  ];
  for (const line of NOTES) assert.ok(t.includes(line), line);
  assert.deepEqual(RPO.FOOTNOTES.map((f) => f.replace(/&#39;/g, "'")), NOTES, 'the five notes, in this order');
  // one note per line: each in its own line of the notes block, none joined to the next
  assert.ok(h.endsWith('<div class="rp-notes"><div>' + RPO.FOOTNOTES.join('</div><div>') + '</div></div></div>'));
  assert.equal(h.split('<div class="rp-notes">').length, 2);
  assert.ok(!t.includes('No consultation time has passed in this period'), 'there is a bar: that line is only for a period with nothing in it');
  // no side line when there is nothing to say
  assert.ok(!t.includes('not in the bar') && !t.includes('no Consultation Held date'));
  // the words the new part must never use
  assert.ok(!/completed|retained/i.test(t));
});

test('page helper: the rate is hidden under a base of 5 — the server sends none and none is worked out here', () => {
  const four = ONE_EACH.slice(0, 4);
  const t = text(RPO.bar(answerOf(four)));
  assert.ok(t.includes('1 of 4 signed so far · 1 of those have a first payment'), t);
  assert.ok(!t.includes('%'));
  // even if the counts would allow one, no rate in the answer = no rate on the page
  const a = answerOf(ONE_EACH); a.outcomes.signedRate = null;
  assert.ok(!text(RPO.bar(a)).includes('%'));
  assert.ok(text(RPO.bar(answerOf(ONE_EACH))).includes('1 of 6 signed so far (16.7%) · 1 of those have a first payment'));
  const zero = answerOf(ONE_EACH.slice(1));
  assert.ok(text(RPO.bar(zero)).includes('0 of 5 signed so far (0%) · 0 of those have a first payment'), 'a real 0% on a base of 5 is shown');
});

test('page helper: the two side lines, only when there is something to say', () => {
  const leads = [...ONE_EACH,
    consult('2026-11-10', { directConsult: 'Existing client' }), consult('2026-11-11', { directConsult: 'Existing client' }),
    { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', bookedSlot: '2026-11-12 14:00' },
    { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', bookedSlot: '2026-11-13 14:00' },
    { fullName: 'Made Up Person', createdAt: '2026-11-01T15:00:00Z', bookedSlot: '2026-11-16 14:00' }];
  const t = text(RPO.bar(answerOf(leads)));
  assert.ok(t.includes('2 existing-client consultations, not in the bar'), t);
  assert.ok(t.includes("3 of the 9 have no Consultation Held date on the record, so the 'Consultations held' card does not count them"), t);
  const one = text(RPO.bar(answerOf([...ONE_EACH, consult('2026-11-10', { directConsult: 'Existing client' })])));
  assert.ok(one.includes('1 existing-client consultation, not in the bar'));
  // an empty period: the title says 0, no bar and no "0 of 0" line — but an existing-client count is still said
  const empty = RPO.bar(answerOf([consult('2026-11-10', { directConsult: 'Existing client' })]));
  assert.ok(text(empty).startsWith('Consultation outcomes — 0 consultations whose time has passed in this period'));
  assert.ok(!empty.includes('role="img"') && !text(empty).includes('signed so far (') && !text(empty).includes('0 of 0'));
  assert.ok(text(empty).includes('1 existing-client consultation, not in the bar'));
  // a consultation's time HAS passed there (it is only left out of the bar): the page does not say that none has, and the notes stay
  assert.ok(!text(empty).includes('No consultation time has passed in this period') && empty.includes('<div class="rp-notes">'));
  assert.ok(text(RPO.bar(answerOf([consult('2026-11-10')]))).startsWith('Consultation outcomes — 1 consultation whose time has passed in this period'));
});

test('page helper: a period in which no consultation time has passed says so in one line — and only then are the notes about the bar left out', () => {
  // nothing booked at all, and a consultation that is still ahead
  for (const leads of [[], [consult('2026-11-28')]]) {
    const a = answerOf(leads, '2026-11', { now: Date.parse('2026-11-20T17:00:00Z') });
    assert.deepEqual([a.outcomes.base, a.outcomes.existingClient, a.outcomes.testNamed], [0, 0, 0]);
    const h = RPO.bar(a);
    assert.equal(text(h), 'Consultation outcomes — 0 consultations whose time has passed in this period No consultation time has passed in this period.');
    assert.ok(h.includes('<div class="rp-muted" style="margin:0">No consultation time has passed in this period.</div>'), 'no blank band under the line');
    assert.ok(!h.includes('rp-notes') && !h.includes('role="img"'), 'no bar, so no notes about one');
  }
  // A period that is over (a past month with a lead and no booking): the line is as true there as in a period still
  // under way — it never says "yet", which would promise something a finished period cannot bring.
  const over = answerOf([{ id: '9001', name: 'Made Up Lead', fullName: 'Made Up Lead', createdAt: '2026-08-05T15:00:00Z', bookingStatus: 'Not Yet' }], '2026-08');
  assert.deepEqual([over.outcomes.base, over.outcomes.existingClient, over.outcomes.testNamed], [0, 0, 0]);
  assert.equal(text(RPO.bar(over)), 'Consultation outcomes — 0 consultations whose time has passed in this period No consultation time has passed in this period.');
  for (const a of [over, answerOf([], '2026-11', { now: Date.parse('2026-11-20T17:00:00Z') })]) assert.doesNotMatch(text(RPO.bar(a)), /\byet\b/);
  // only a test record's time has passed: the server left it out of the bar, so "no time has passed" would not be true — the notes stay as they were
  const t = answerOf([consult('2026-11-10', { fullName: 'Test Client One' })]);
  assert.deepEqual([t.outcomes.base, t.outcomes.testNamed], [0, 1]);
  assert.ok(!text(RPO.bar(t)).includes('No consultation time has passed in this period') && RPO.bar(t).includes('<div class="rp-notes">'));
  // and with anything in the bar the line is never drawn
  assert.ok(!text(RPO.bar(answerOf(ONE_EACH))).includes('No consultation time has passed in this period'));
});

test('page helper: an answer with no outcomes block draws nothing; odd values never reach the page as text', () => {
  for (const d of [undefined, null, {}, { outcomes: null }, { outcomes: 'x' }, { consultations: {} }]) assert.equal(RPO.bar(d), '');
  const odd = RPO.bar({ outcomes: { base: '<b>3</b>', groups: { signed: '<img src=x>', retain: -4, followUp: 2.9, none: 'NaN' }, signed: '<i>', signedPaid: {}, signedRate: '<script>', existingClient: '<u>1</u>', noHeldDate: [] } });
  assert.ok(!/<b>3|<img|<i>|<script|<u>/.test(odd));
  assert.ok(text(odd).startsWith('Consultation outcomes — 0 consultations'));
  const part = RPO.bar({ outcomes: { base: 2, groups: { followUp: 2.9 }, signed: 0, signedPaid: 0, signedRate: 'abc' } });
  assert.ok(text(part).includes('Follow-Up 2') && text(part).includes('0 of 2 signed so far ·'));
});

test('page helper: it refers to nothing outside itself (it is injected with toString)', () => {
  const ctx = vm.createContext({});
  const R = vm.runInContext('(' + reportOutcomesUi.toString() + ')()', ctx);
  assert.equal(R.heading(), RPO.heading());
  const a = answerOf(ONE_EACH);
  assert.equal(vm.runInContext('(' + reportOutcomesUi.toString() + ')().bar(' + JSON.stringify(a) + ')', ctx), RPO.bar(a));
  const src = reportOutcomesUi.toString();
  assert.ok(!src.includes('`') && !src.includes('${'), 'no template text: it lands inside a page script');
  assert.ok(!/<\/script/i.test(src));
});

/* ── the page ── */

function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const ON_ONLY = ['RPO', 'reportOutcomesUi', 'Consultation analytics', 'Consultation outcomes', 'signed so far', 'first payment', 'not in the bar', 'no held date', 'no Consultation Held date', 'No outcome yet', 'not signed yet', 'not attendance', 'does not mean the client came', 'No consultation time has passed', 'rp-oc'];
const HELPER = '\n/* The outcome bar (REPORTS part "outcomes"): the sub-heading above the cards and the bar under them. */\nvar RPO = (' + reportOutcomesUi.toString() + ')();';

test('page, "outcomes" OFF (unset, an unknown word, or only "periods"): none of the bar\'s code or words', async () => {
  const base = await withReports(undefined, () => renderRoute('/summary'));
  for (const setting of ['', 'off', 'on', 'outcome', 'followups', 'bar']) {
    const html = await withReports(setting, () => renderRoute('/summary'));
    assert.equal(html, base, `REPORTS=${JSON.stringify(setting)}: the same page, to the letter`);
  }
  for (const word of ON_ONLY) assert.ok(!base.includes(word), `off: no "${word}"`);
  assert.ok(base.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + mini;"), 'the cards are drawn as today');
  const weeks = await withReports('periods', () => renderRoute('/summary'));
  for (const word of ON_ONLY) assert.ok(!weeks.includes(word), `periods only: no "${word}"`);
  assert.ok(weeks.includes("document.getElementById('kpi-body').innerHTML = '<div class=\"rp-grid\">'+cards+'</div>' + funnel + split + RPP.note(d) + mini;"));
});

test('page: the Client Master page is the same page with the part on or off (the bar is on the Summary only)', async () => {
  const off = await withReports(undefined, () => renderRoute('/'));
  const on = await withReports('periods,outcomes', () => renderRoute('/'));
  assert.equal(on, off);
  for (const word of ON_ONLY) assert.ok(!on.includes(word), `no "${word}"`);
});

test('page, "outcomes" ON: the scripts parse; the helper is on the page as written; three places are the whole difference', async () => {
  for (const [offSetting, onSetting] of [[undefined, ' Outcomes '], ['periods', 'periods,outcomes']]) {
    const off = await withReports(offSetting, () => renderRoute('/summary'));
    const html = await withReports(onSetting, () => renderRoute('/summary'));
    assert.notEqual(html, off);
    const scripts = scriptsOf(html);
    assert.ok(scripts.length >= 1);
    for (const s of scripts) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(html), 'no un-interpolated placeholder');
    assert.ok(html.includes(HELPER), 'the tested function, to the letter');
    assert.equal(html.split('var RPO = ').length, 2, 'once');
    assert.ok(html.indexOf('var RPO = ') < html.indexOf('function renderKpis('), 'before the code that uses it');
    assert.ok(html.includes("innerHTML = RPO.heading() + '<div class=\"rp-grid\">'+cards+'</div>' + RPO.bar(d) + funnel + split + "), 'the sub-heading above the cards, the bar right under them');
    // the cards and everything else are untouched: take the three pieces out and the two pages are equal
    const back = html.replace(HELPER, '').replace("innerHTML = RPO.heading() + '<div", "innerHTML = '<div").replace("+ RPO.bar(d) + funnel", '+ funnel');
    assert.equal(back, off, `${onSetting}: these three places are the whole difference`);
    // the first four cards are the four of the analytics picture, in this order
    const cards = html.slice(html.indexOf("var cards = kpiCard("), html.indexOf("kpiCard('New / existing'"));
    const order = ["kpiCard('Consultations booked'", "kpiCard('Consultations held'", "kpiCard('Consultation fees'", "kpiCard('Retainers signed'"].map((c) => cards.indexOf(c));
    assert.ok(order.every((i) => i >= 0) && order.join() === order.slice().sort((a, b) => a - b).join());
  }
});

/* Run the page's own Reporting code against a small fake page and a fake fetch. */
async function pageHarness({ setting = 'outcomes', answers = [] } = {}) {
  const html = await withReports(setting, () => renderRoute('/summary'));
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helpers = (src.includes('var RPP = ') ? 'var RPP = (' + reportPeriodsUi.toString() + ')();\n' : '') + (src.includes('var RPO = ') ? 'var RPO = (' + reportOutcomesUi.toString() + ')();\n' : '');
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
      // hold: true = the answer waits until the test lets it go (fetched[i].go()), so answers can arrive out of order
      if (a.hold) return new Promise((go) => fetched.push({ url, opts, go: () => go(res) }));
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
const MONTHS = ['2026-11', '2026-10'];

test('page code, "outcomes" ON and "periods" OFF: a month and All time draw the sub-heading, the cards, then the bar', async () => {
  const month = { ...answerOf(ONE_EACH, '2026-11'), months: MONTHS };
  const all = { ...answerOf(ONE_EACH.slice(0, 4), ''), months: MONTHS };
  const h = await pageHarness({ setting: 'outcomes', answers: [{ status: 200, body: month }, { status: 200, body: all }] });
  h.sandbox.loadKpis('2026-11');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?month=2026-11', 'asked exactly as before');
  let body = h.els['kpi-body'].innerHTML;
  assert.ok(body.startsWith(RPO.heading() + '<div class="rp-grid">'), 'the sub-heading sits above the card row');
  assert.ok(body.includes(RPO.bar(month)));
  const at = (w) => body.indexOf(w);
  assert.ok(at('Consultation analytics') < at('Consultations booked') && at('New / existing') < at('Consultation outcomes') && at('Consultation outcomes') < at('rp-funnel'), 'heading · cards · bar · the funnel row');
  assert.ok(text(body).includes('Consultation outcomes — 6 consultations whose time has passed in this period'));
  assert.ok(text(body).includes('1 of 6 signed so far (16.7%) · 1 of those have a first payment'));
  assert.ok(body.includes("kpiCard") === false && body.includes('Paid this month'), 'the cards read as today (no week wording without "periods")');
  // the Period box has no week choices without "periods"
  const box = h.els['kpi-month'];
  assert.equal(box.innerHTML, '<option value="">All time</option><option value="2026-11">Nov 2026</option><option value="2026-10">Oct 2026</option>');
  // All time
  box.value = ''; box.onchange();
  await h.settle();
  assert.equal(h.fetched[1].url, '/api/kpis');
  body = h.els['kpi-body'].innerHTML;
  assert.ok(text(body).includes('Consultation outcomes — 4 consultations whose time has passed in this period'));
  assert.ok(text(body).includes('1 of 4 signed so far · 1 of those have a first payment'), 'under 5: no rate');
});

test('page code, both parts ON: a week draws the bar for that week, with the week\'s own lines still there', async () => {
  const week = { ...answerOf(ONE_EACH, '', { from: '2026-11-30', to: '2026-12-06' }), months: MONTHS };
  week.outcomes = answerOf(ONE_EACH, '2026-11').outcomes;   // some figures to draw (the page draws what the answer says)
  const h = await pageHarness({ setting: 'periods,outcomes', answers: [{ status: 200, body: week }] });
  h.sandbox.loadKpis('this-week');
  await h.settle();
  assert.equal(h.fetched[0].url, '/api/kpis?from=2026-11-30&to=2026-12-06');
  const body = h.els['kpi-body'].innerHTML;
  assert.ok(body.startsWith(RPO.heading() + '<div class="rp-grid">'));
  assert.ok(body.includes(RPO.bar(week)));
  assert.ok(body.includes('Paid in this period'));
  assert.ok(body.includes('The leads, bookings and signings of one week are not always the same clients.'));
  assert.ok(body.indexOf('Consultation outcomes') < body.indexOf('rp-funnel') && body.indexOf('rp-funnel') < body.indexOf('of one week are not always the same clients'));
});

test('page code, ON: an answer without the block (the part off on the server, an older server in a deploy) still draws the figures — just no bar', async () => {
  const plain = JSON.parse(JSON.stringify({ ...computeKpis(ONE_EACH, '2026-11', { now: NOW }), months: MONTHS }));
  const h = await pageHarness({ setting: 'outcomes', answers: [{ status: 200, body: plain }, { status: 500, body: { error: 'the board could not be read' } }] });
  h.sandbox.loadKpis('2026-11');
  await h.settle();
  let body = h.els['kpi-body'].innerHTML;
  assert.ok(body.includes('Consultations booked') && body.includes('rp-funnel'));
  assert.ok(!body.includes('Consultation outcomes'), 'no empty bar that would read as "no consultations"');
  // a failed read is said as today — never a bar
  h.sandbox.loadKpis('2026-10');
  await h.settle();
  body = h.els['kpi-body'].innerHTML;
  assert.ok(body.includes('The figures could not be read: the board could not be read'));
  assert.ok(!body.includes('Consultation outcomes'));
});

test('page code, both parts ON: the last Period choice wins the bar too; a failed read after a drawn bar leaves no bar', async () => {
  const first = { ...answerOf(ONE_EACH, '2026-11'), months: MONTHS };                 // 6
  const last = { ...answerOf(ONE_EACH.slice(0, 3), '2026-11'), months: MONTHS };      // 3
  const h = await pageHarness({ setting: 'periods,outcomes', answers: [
    { status: 200, body: first, hold: true }, { status: 200, body: last, hold: true },
    { status: 500, body: { error: 'the board could not be read' }, hold: true }, { status: 200, body: last, hold: true },
    { status: 500, body: { error: 'the board could not be read' } },
  ] });
  // two choices, answered in reverse order: the earlier answer arrives last and is dropped
  h.sandbox.loadKpis('2026-11'); h.sandbox.loadKpis('2026-10');
  h.fetched[1].go(); await h.settle();
  h.fetched[0].go(); await h.settle();
  let body = h.els['kpi-body'].innerHTML;
  assert.ok(text(body).includes('Consultation outcomes — 3 consultations whose time has passed in this period'), 'the last choice');
  assert.ok(!text(body).includes('Consultation outcomes — 6 consultations'), 'not the earlier one');
  // a late ERROR for an earlier choice is dropped too: the bar of the last choice stays
  h.sandbox.loadKpis('2026-11'); h.sandbox.loadKpis('2026-10');
  h.fetched[3].go(); await h.settle();
  h.fetched[2].go(); await h.settle();
  body = h.els['kpi-body'].innerHTML;
  assert.ok(text(body).includes('Consultation outcomes — 3 consultations') && !body.includes('could not be read'));
  // a failed read of the CURRENT choice replaces the drawn bar with the words — no bar left over
  h.sandbox.loadKpis('2026-11'); await h.settle();
  body = h.els['kpi-body'].innerHTML;
  assert.ok(body.includes('The figures could not be read: the board could not be read'));
  assert.ok(!body.includes('Consultation outcomes') && !body.includes('Consultation analytics'));
});

test('page code, "outcomes" ON alone: a drawn bar is cleared by a failed read', async () => {
  const month = { ...answerOf(ONE_EACH, '2026-11'), months: MONTHS };
  const h = await pageHarness({ setting: 'outcomes', answers: [{ status: 200, body: month }, { status: 500, body: { error: 'the board could not be read' } }] });
  h.sandbox.loadKpis('2026-11'); await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes('Consultation outcomes'));
  h.sandbox.loadKpis('2026-10'); await h.settle();
  assert.ok(h.els['kpi-body'].innerHTML.includes('The figures could not be read'));
  assert.ok(!h.els['kpi-body'].innerHTML.includes('Consultation outcomes'));
});

test('page code, OFF: an answer that carries the block anyway is drawn exactly as today (the bar\'s code is not on the page)', async () => {
  const withBlock = { ...answerOf(ONE_EACH, '2026-11'), months: MONTHS };
  const { outcomes, ...plain } = withBlock;
  const a = await pageHarness({ setting: '', answers: [{ status: 200, body: withBlock }] });
  const b = await pageHarness({ setting: '', answers: [{ status: 200, body: plain }] });
  a.sandbox.loadKpis('2026-11'); b.sandbox.loadKpis('2026-11');
  await a.settle(); await b.settle();
  assert.equal(a.els['kpi-body'].innerHTML, b.els['kpi-body'].innerHTML);
  assert.ok(a.els['kpi-body'].innerHTML.startsWith('<div class="rp-grid">'));
  assert.ok(typeof outcomes === 'object');
});
