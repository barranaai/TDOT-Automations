'use strict';

// The Lead plan on the lead page's data (Round 2 Part A step 2, 2026-12-08): GET /api/lead/:id
// (consultantPortalService.getLeadDetail). Switched off — or the column not made — the answer is exactly
// today's; on (panel), the Lead plan block is added from the lead already read (no extra Monday call).
// Made-up data; Monday, Square and the Not Wanted list are stubbed.

const test = require('node:test');
const assert = require('node:assert/strict');

const portal = require('../src/services/consultantPortalService');
const LP = require('../src/services/leadPlanService');
const R = require('../src/services/leadPlanRules');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const snap = require('../src/services/leadSnapshot');
const board = require('../src/data/newLeadsBoard.json');

const COL = 'long_text_lptest';
const PREVIOUS = 'Previous client with completed or inactive application';

function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }
async function withSetup({ mode, col, glance, checklist }, fn) {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = col;
  const vars = { LEAD_QUALIFY: mode, LEADS_GLANCE: glance, CONSULT_CHECKLIST: checklist };
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    board.columns.leadPlan = keepCol;
  }
}
function world(lead) {
  const calls = { reads: 0, monday: 0 };
  const restore = [
    stub(leadService, 'getLead', async () => { calls.reads++; return { ...lead }; }),
    stub(mondayApi, 'query', async () => { calls.monday++; return {}; }),
    stub(require('../src/services/consultPriceService'), 'ensureFresh', async () => {}),
    stub(require('../src/services/blacklistService'), 'check', async () => ({ checked: false, hit: false, matchedOn: [], entries: [] })),
    stub(LP.io, 'copy', () => null),
  ];
  return { calls, done: () => restore.reverse().forEach((r) => r()) };
}
const LEAD = {
  id: '501', fullName: 'Test Person', email: 'test.person@example.com', phone: '4165550101', bookingStatus: 'Not Yet',
  inviteMessage: 'x', priority: 'High', priorityReasons: 'High: a deadline', aiTierOpinion: 'Medium', aiDisagrees: 'Yes',
  deadlineDate: '2026-05-01', serviceRequired: 'Study Permit', sourceChannel: 'Website', leadOwner: 'Melanie',
};

test('switched off, or the column not made: the lead detail is EXACTLY today\'s (no leadPlan, no AI opinion keys)', async () => {
  for (const glance of ['', 'on']) for (const checklist of ['', 'on']) {
    const w = world({ ...LEAD, leadPlan: '{"v":1,"rev":3}' });
    try {
      const base = await withSetup({ mode: null, col: '', glance, checklist }, () => portal.getLeadDetail('501'));
      for (const k of ['leadPlan', 'aiTierOpinion', 'aiDisagrees']) assert.ok(!(k in base), k);
      for (const [mode, col] of [['off', COL], ['nonsense', COL], ['panel', ''], ['on', '']]) {
        const d = await withSetup({ mode, col, glance, checklist }, () => portal.getLeadDetail('501'));
        assert.equal(JSON.stringify(d), JSON.stringify(base), `${mode} / column ${col ? 'made' : 'not made'} / glance ${glance} / checklist ${checklist}`);
      }
      assert.equal(w.calls.monday, 0);
    } finally { w.done(); }
  }
});

test('panel: the Lead plan block from the lead already read — no extra Monday call; the review named with its date', async () => {
  const w = world({ ...LEAD, leadPlan: '' });
  try {
    const d = await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'));
    assert.equal(w.calls.reads, 1, 'getLead once, as before');
    assert.equal(w.calls.monday, 0);
    const p = d.leadPlan;
    assert.equal(p.mode, 'panel'); assert.equal(p.state, 'ok'); assert.equal(p.rev, 0);
    assert.deepEqual(p.plan, { v: 1, rev: 0 });
    assert.equal(p.review.open, true);
    assert.match(p.review.why[0], /^Deadline date 2026-05-01 \((passed|today|in \d+ days?)\)$/);
    assert.equal(p.effectiveUrgency, 'review');
    assert.deepEqual(p.prefill, { urgency: 'review', next: null });
    assert.equal(p.lane, 'orange');
    assert.equal(p.leadOwner, 'Melanie');
    assert.equal(p.closeEnabled, false);
    assert.deepEqual(p.allowedNextByCombo['standard|info'], ['getinfo'], 'Close is not offered while closing is off');
    assert.deepEqual(p.allowedNextByCombo['urgent|ready'], ['consultation', 'direct', 'nurture', 'assess']);
    assert.equal(p.prefillNextByCombo['standard|future'], 'nurture');
    assert.equal(p.duty.open, true);
    assert.equal(p.suggested.kind, 'routed', 'orange → the routed consultant');
    assert.deepEqual(p.suggested.names, [d.routedConsultant]);
    assert.ok(p.roster.includes('Melanie'));
    assert.equal(d.aiTierOpinion, 'Medium'); assert.equal(d.aiDisagrees, true);
    assert.equal(d.priorityReasons, 'High: a deadline');
  } finally { w.done(); }
});

test('a cell that could not be read: state "unread", no plan, no suggestion — never shown as "not classified"', async () => {
  const w = world({ ...LEAD, leadPlan: '{broken' });
  try {
    const p = (await withSetup({ mode: 'on', col: COL }, () => portal.getLeadDetail('501'))).leadPlan;
    assert.equal(p.state, 'unread'); assert.equal(p.rev, null); assert.equal(p.plan, null); assert.equal(p.suggested, null);
    assert.equal(p.review.open, true, 'the risk is still named');
    assert.equal(p.duty.unread, true);
  } finally { w.done(); }
});

test('a saved plan: no suggestion tags over saved choices, review cleared shows who and when (Toronto), last saved', async () => {
  const at = '2026-12-07T20:02:00Z';
  const cell = R.serialize({ v: 1, rev: 2, f: { by: 'Melanie', at }, u: { val: 'urgent', by: 'Melanie', at }, h: { sig: 'dl:2026-05-01', to: 'urgent', by: 'Melanie', at }, r: { val: 'ready', by: 'Melanie', at } });
  const w = world({ ...LEAD, leadPlan: cell });
  try {
    const p = (await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'))).leadPlan;
    assert.equal(p.review.open, false);
    assert.equal(p.review.clearedBy, 'Melanie'); assert.equal(p.review.clearedAt, '2026-12-07 15:02');
    assert.deepEqual(p.prefill, { urgency: null, next: 'consultation' });
    assert.equal(p.lane, 'red');
    assert.deepEqual(p.lastSaved, { by: 'Melanie', at: '2026-12-07 15:02' });
    assert.equal(p.suggested.kind, 'person'); assert.deepEqual(p.suggested.names, ['Melanie']);
  } finally { w.done(); }
});

// ── NQ1 = A: previous clients, "intelligently" ───────────────────────────────

test('a previous client: the look-up words; "Open their old file" from the case they carry from; never the Client Account id', async () => {
  const prev = { ...LEAD, deadlineDate: '', relationshipWithTdot: PREVIOUS, clientAccountId: '9988776655' };
  let w = world(prev);
  try {
    const d = await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'));
    assert.deepEqual(d.leadPlan.suggested, { kind: 'previous', names: [], text: 'A previous client — look up their old file on Client Master' });
    assert.equal(d.leadPlan.duty.existing, true);
    assert.ok(!JSON.stringify(d.leadPlan).includes('9988776655'), 'the Client Account id is never in the block');
  } finally { w.done(); }
  w = world({ ...prev, previousCaseRef: '2025-SP-014' });
  try {
    const s = (await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'))).leadPlan.suggested;
    assert.deepEqual(s.link, { href: '/admin/case/2025-SP-014', label: 'Open their old file' });
  } finally { w.done(); }
});

test('a previous client: "Possible match" only from the copy already held (same email or phone, became a client) — never a read', async () => {
  const prev = { ...LEAD, deadlineDate: '', relationshipWithTdot: PREVIOUS };
  const row = (id, contact, extra) => { const l = { id, fullName: 'Someone', createdAt: `2025-0${id.length}-01T00:00:00Z`, ...extra }; Object.defineProperty(l, snap.CONTACT, { value: contact, enumerable: false }); return l; };
  const rows = [
    row('501', { email: 'test.person@example.com', phone: '4165550101' }, { clientMasterItemId: '1' }),   // itself: never
    row('600', { email: 'TEST.PERSON@example.com', phone: '' }, {}),                                       // same email, never a client
    row('601', { email: 'other@example.com', phone: '+1 (416) 555-0101' }, { conversionStatus: 'Retained' }),   // same phone, retained
  ];
  let started = 0;
  const w = world(prev);
  LP.io.copy = () => ({ leads: rows, at: 0, ageMs: 0 });
  const r = stub(snap, 'getLeadSnapshot', async () => { started++; throw new Error('no read'); });
  try {
    const s = (await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'))).leadPlan.suggested;
    assert.deepEqual(s.link, { href: '/admin/lead/601', label: 'Possible match' });
    assert.equal(started, 0, 'the copy is read as it is — no read started');
    // nothing in the copy → no link at all
    LP.io.copy = () => ({ leads: rows.slice(0, 2), at: 0, ageMs: 0 });
    const s2 = (await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'))).leadPlan.suggested;
    assert.ok(!('link' in s2));
    // the real seam is the copy as it is (copyForJobs), never a view that starts a read
    w.done();
    assert.match(LP.io.copy.toString(), /copyForJobs\(\)/);
  } finally { r(); w.done(); }
});

test('an existing client with an open case keeps "Their case officer — open the case"', async () => {
  const w = world({ ...LEAD, deadlineDate: '', relationshipWithTdot: 'Existing client with an active application' });
  try {
    const s = (await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'))).leadPlan.suggested;
    assert.deepEqual(s, { kind: 'officer', names: [], text: 'Their case officer — open the case' });
  } finally { w.done(); }
});

test('a slip working out the box never costs the lead page: the box is left out, the rest of the detail is as before', async () => {
  const w = world({ ...LEAD, leadPlan: '' });
  const r = stub(LP, 'planBlock', () => { throw new Error('boom'); });
  const warn = stub(console, 'warn', () => {});
  try {
    const d = await withSetup({ mode: 'panel', col: COL }, () => portal.getLeadDetail('501'));
    assert.ok(!('leadPlan' in d));
    assert.equal(d.leadId, '501');
    assert.equal(d.aiTierOpinion, 'Medium');
  } finally { warn(); r(); w.done(); }
});

test('privacy: once the column exists the raw cell is in the shared copy — its names and close words never reach Reporting or the weekly email', () => {
  const kpi = require('../src/services/kpiService');
  const reportEmail = require('../src/services/reportEmailService');
  const at = '2026-12-01T15:00:00Z';
  const cell = R.serialize({ v: 1, rev: 2, f: { by: 'Zelda Marker', at }, u: { val: 'urgent', by: 'Zelda Marker', at },
    c: { reason: 'other', text: 'SECRET CLOSE TEXT', by: 'Zelda Marker', at } });
  const now = Date.parse('2026-12-08T17:00:00Z');
  const leads = [
    { id: '1', fullName: 'A', createdAt: '2026-12-02T15:00:00Z', leadPlan: cell, sourceChannel: 'Website', deadlineDate: '2026-12-20', bookingStatus: 'Not Yet' },
    { id: '2', fullName: 'B', createdAt: '2026-11-02T15:00:00Z', leadPlan: cell, bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' },
  ];
  const kpis = JSON.stringify(kpi.computeKpis(leads, '', { now, outcomes: true, breakdowns: true }));
  const email = JSON.stringify(reportEmail.buildEmail(reportEmail.figures(leads, now, {}), {}));
  for (const out of [kpis, email]) { assert.ok(!out.includes('Zelda')); assert.ok(!out.includes('SECRET')); }
});

test('LEAD_QUALIFY=on: the box offers Close only with LEAD_CLOSE=on (closing built, Round 2 Part B step 8); panel never', async () => {
  const keep = process.env.LEAD_CLOSE;
  try {
    for (const [mode, close, want] of [['on', 'on', true], ['on', 'off', false], ['on', undefined, false], ['panel', 'on', false]]) {
      const w = world({ ...LEAD, leadPlan: '' });
      try {
        if (close === undefined) delete process.env.LEAD_CLOSE; else process.env.LEAD_CLOSE = close;
        const p = (await withSetup({ mode, col: COL }, () => portal.getLeadDetail('501'))).leadPlan;
        assert.equal(p.closeEnabled, want, `${mode}/${close}`);
        assert.equal(Object.values(p.allowedNextByCombo).some((steps) => steps.includes('close')), want, `${mode}/${close}`);
      } finally { w.done(); }
    }
  } finally { if (keep === undefined) delete process.env.LEAD_CLOSE; else process.env.LEAD_CLOSE = keep; }
});
