'use strict';

// Round 2 Part B step 7 (B-close side effects): the booking reminders stop on a closed lead (PB-Q3 = A: closureKept,
// so they stay stopped after closing is switched off), the at-a-glance boxes, the weekly email's expired line and
// its footnote, and Reporting's "Lead deadlines" leave closed leads out — and with closing off every output is
// exactly as before. Made-up records only; no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const gate = require('../src/services/leadPlanGate');
const { planCell } = require('./helpers/leadListBoard');
const BR = require('../src/services/bookingRemindersService');
const G = require('../src/services/leadsGlanceService');
const GU = require('../src/routes/leadsGlanceUi');
const RE = require('../src/services/reportEmailService');
const K = require('../src/services/kpiService');
const RB = require('../src/routes/reportBreakdownsUi');

const CLOSED = planCell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close', by: 'Melanie', at: '2026-12-05T15:00:00Z' },
  c: { reason: 'not-viable', by: 'Melanie', at: '2026-12-05T15:00:00Z' } });
const OPEN = planCell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: '2026-12-10' } });

/** Stub gate functions for fn (sync or async) only; CLOSE_BUILT may be false or true. */
function withGate(o, fn) {
  const keep = {};
  for (const k of Object.keys(o)) { keep[k] = gate[k]; gate[k] = () => o[k]; }
  const back = () => { for (const k of Object.keys(keep)) gate[k] = keep[k]; };
  let r;
  try { r = fn(); } catch (e) { back(); throw e; }
  if (r && typeof r.then === 'function') return r.then((v) => { back(); return v; }, (e) => { back(); throw e; });
  back(); return r;
}

/* ── booking reminders (FQ10, PB-Q3 = A) ── */

test('reminders: a closed lead stops them ("the lead was closed") while closures are kept; never before; reasons above come first', () => {
  const now = Date.parse('2026-12-07T15:00:00Z');
  const lead = { id: '1', bookingInvite: 'Sent', email: 'a@example.test', leadToken: 't', leadPlan: CLOSED };
  withGate({ closureKept: false }, () => {
    assert.equal(BR.progressReason(lead, now), '');
    assert.equal(BR.stopReason(lead, now), '');
  });
  withGate({ closureKept: true, closeOn: false }, () => {   // closing switched off: still stopped (PB-Q3 = A)
    assert.equal(BR.progressReason(lead, now), 'the lead was closed');
    assert.equal(BR.stopReason(lead, now), 'the lead was closed');
    assert.equal(BR.isCandidate({ ...lead, inviteSentAt: '2026-12-05T15:00:00Z' }, now), false);
    assert.equal(BR.progressReason({ ...lead, leadPlan: OPEN }, now), '', 'an open plan stops nothing');
    assert.equal(BR.progressReason({ ...lead, leadPlan: '{bad' }, now), '', 'an unread cell stops nothing');
    assert.equal(BR.progressReason({ ...lead, outcome: 'Newsletter' }, now), 'the Outcome is set (Newsletter)', 'a real reason is named first');
  });
  assert.equal(gate.closureKept(), gate.CLOSE_BUILT && require('../src/services/leadPlanGate').leadPlanLive());
});

/* ── the at-a-glance numbers ── */

test('glance: closed rows leave A\'s line, B and C; closedOut only when asked; off = the old answer exactly', () => {
  const NOW = Date.parse('2026-12-07T15:30:00Z');
  const ago = (d) => new Date(NOW - d * 864e5).toISOString();
  const day = (d) => new Date(NOW - d * 864e5 - 5 * 3600e3).toISOString().slice(0, 10);
  const row = (o) => ({ urgent: true, phase: 'new', status: { key: 'new' }, createdAt: ago(1), createdDay: day(1), ...o });
  const rows = [row({}), row({ closed: true }), row({ phase: 'expired', expiredDay: day(1), urgent: false }), row({ phase: 'expired', expiredDay: day(1), urgent: false, closed: true })];
  const deps = { notesState: () => ({ at: NOW - 60e3, needsFull: false, capped: false }) };
  const off = G.computeGlance([], rows.map(({ closed, ...r }) => r).filter((r, i) => i !== 1 && i !== 3), NOW, deps);
  const on = G.computeGlance([], rows, NOW, { ...deps, closedOut: true });
  assert.equal(on.closedOut, true);
  assert.equal(on.stillWaiting, off.stillWaiting);
  assert.equal(on.urgentNoInvite, 1);
  assert.equal(on.expiredAll, 1);
  const { closedOut, ...rest } = on; void closedOut;
  assert.deepEqual(rest, off);
  assert.ok(!('closedOut' in G.computeGlance([], rows, NOW, deps)));
});

test('glance page script: closing off = the Part B script exactly; on = Box A says "still open" only when the numbers say so', () => {
  const plain = GU.leadsGlanceScript({ lq: true });
  assert.equal(GU.leadsGlanceScript({ lq: true, close: false }), plain);
  assert.equal(GU.leadsGlanceScript({ lq: false, close: true }), GU.leadsGlanceScript({ lq: false }), 'panel: never swapped');
  const on = GU.leadsGlanceScript({ lq: true, close: true });
  assert.equal(on.split(GU.STILL_CLOSE).length, 3, 'both places swapped');
  assert.equal(on.split(GU.STILL_LIVE).length, 3, 'the old words only inside the swap');
  for (const bad of ['`', '${', '\\']) assert.ok(!GU.STILL_CLOSE.includes(bad));
  // run the core with the swap and check the words
  const core = GU.leadsGlanceCore.toString().split(GU.STILL_LIVE).join(GU.STILL_CLOSE);
  const C = (new Function('return (' + core + ')()'))();
  const g = { newLeads: 3, stillWaiting: 2, topSources: [] };
  assert.deepEqual(C.boxes({ ...g, closedOut: true })[0].lines, ['2 still open on the Leads list']);
  assert.deepEqual(C.boxes(g)[0].lines, ['2 still on the Leads list']);
});

/* ── the weekly email ── */

test('weekly email: closed leads out of "Invites expired" and named in its footnote, only while closing is on', () => {
  const MON_8 = Date.parse('2026-12-07T13:00:00Z');
  const inv = MON_8 - 12 * 864e5;
  const L = (id, o) => ({ id: String(id), fullName: `Made Up ${id}`, createdAt: '2026-11-10T15:00:00Z', bookingStatus: 'Not Yet', sourceChannel: 'Phone', bookingInvite: 'Sent', inviteSentAt: new Date(inv).toISOString(), email: `m${id}@example.test`, ...o });
  const board = [L(1, {}), L(2, { leadPlan: CLOSED }), L(3, { leadPlan: OPEN })];
  const act = { invites: [inv], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null };
  const deps = { checkFacts: null, notesState: () => ({ at: MON_8 - 60e3, needsFull: false, capped: false }), activityFor: () => act, isLeadRow: () => true };
  const off = withGate({ closeOn: false }, () => RE.figures(board, MON_8, { ...deps, isClosedRow: RE.io.isClosedRow }));
  const old = RE.figures(board, MON_8, deps);
  assert.deepEqual(off, old, 'closing off: the figures are the old ones exactly');
  assert.equal(off.expired, 3);
  assert.ok(!('expiredClosedOut' in off));
  const on = withGate({ closeOn: true }, () => RE.figures(board, MON_8, { ...deps, isClosedRow: RE.io.isClosedRow }));
  assert.equal(on.expired, 2);
  assert.equal(on.expiredClosedOut, true);
  const foot = (F) => RE.buildEmail(F, { asOf: MON_8 }).text.split('\n').find((x) => x.includes('Invites expired: the Leads list'));
  assert.match(foot(on), /minus the records that have an outcome or were closed in the Lead plan\. One person/);
  assert.match(foot(off), /minus the records that have an outcome\. One person/);
});

/* ── Reporting: Lead deadlines ── */

test('Reporting "Lead deadlines": closed leads out only with closedOut; the note says so only then; off = the old page code', async () => {
  const NOW = Date.parse('2026-12-05T17:00:00Z');
  const lead = (o) => ({ fullName: 'Made Up Person', createdAt: '2026-09-01T15:00:00Z', sourceChannel: 'Website', deadlineDate: '2026-12-20', ...o });
  const leads = [lead({}), lead({ leadPlan: CLOSED }), lead({ leadPlan: OPEN })];
  const plain = K.computeKpis(leads, '', { now: NOW, breakdowns: true }).breakdowns.deadlines;
  assert.equal(plain.count, 3);
  assert.ok(!('closedOut' in plain));
  const out = K.computeKpis(leads, '', { now: NOW, breakdowns: true, closedOut: true }).breakdowns.deadlines;
  assert.equal(out.count, 2);
  assert.equal(out.closedOut, true);
  // the route asks only while closing is on
  const routes = require('../src/routes/kpiRoutes');
  const parts = require('../config/reportParts');
  const keepOn = parts.on;
  parts.on = (p) => p === 'breakdowns';
  try {
    for (const c of [false, true]) {
      let got = null;
      const res = { json: () => {}, status() { return this; } };
      await withGate({ closeOn: c }, () => routes.kpis({ query: {} }, res, { service: { getKpis: async (...a) => { got = a; return {}; }, readPeriod: K.readPeriod } }));
      assert.deepEqual(got[got.length - 1], c ? { breakdowns: true, closedOut: true } : { breakdowns: true }, String(c));
    }
  } finally { parts.on = keepOn; }
  // the page code: off = the function's own source; on = the note follows the answer
  assert.equal(RB.reportBreakdownsSrc({ close: false }), RB.reportBreakdownsUi.toString());
  const on = RB.reportBreakdownsSrc({ close: true });
  assert.ok(on.includes(RB.DL_NOTE_CLOSE));
  for (const bad of ['`', '${', '\\']) assert.ok(!RB.DL_NOTE_CLOSE.includes(bad));
});
