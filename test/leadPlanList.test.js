'use strict';

// The Lead plan on the Leads list — the server rows and GET /api/leads (Round 2 Part B step 2, 2026-12-09).
// With LEAD_QUALIFY=on (Part B) every row also carries its Lead plan fields and the sheets it is on; the answer says
// leadQualify:'on'. off / panel (live: panel): the answer is byte for byte what 101eec0 answers (sha256 pins below,
// recorded by running this same board through the 101eec0 code). Made-up board, fixed clock, 0 Monday calls.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const H = require('./helpers/leadListBoard');
const portal = require('../src/services/consultantPortalService');
const snap = require('../src/services/leadSnapshot');
const LS = require('../src/services/leadStatusService');
const gate = require('../src/services/leadPlanGate');
const board = require('../src/data/newLeadsBoard.json');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
// GET /api/leads on H.board(), recorded on 101eec0 (git archive 101eec0, the same helper) — glance off / on.
const BASE_SHA = {
  off: 'ae108e3b09b7dfcf713cadfab069c3c47bcf5b6fcd0e9a0a27b399dd719045b0',
  on: '8c3eafdb9364d31c806185ca4196c16ac3f4d3684c6669970f99e01b71240b40',
};
const PART_B_KEYS = ['planState', 'lane', 'urgency', 'nextStep', 'due', 'overdue', 'review', 'today', 'triage', 'closed', 'missing', 'basics', 'client', 'actionKey', 'sheets'];
const byId = (body) => Object.fromEntries(body.leads.map((r) => [r.id, r]));
function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }

test('off / panel (live) × glance off / on: GET /api/leads is byte for byte 101eec0 — no plan field, no leadQualify', async () => {
  for (const lq of [null, 'off', 'panel', 'garbage']) {
    for (const g of [null, 'on']) {
      const r = await H.apiLeads({ LEAD_QUALIFY: lq, LEADS_GLANCE: g });
      assert.equal(r.status, 200);
      assert.equal(sha(r.text), BASE_SHA[g ? 'on' : 'off'], `${lq} / ${g}`);
      assert.equal(r.reads, 1);
      assert.ok(!('leadQualify' in r.body));
      for (const row of r.body.leads) for (const k of [...PART_B_KEYS, 'reviewWhy', 'closeReason']) assert.ok(!(k in row), `${lq}: ${k}`);
    }
  }
});

test('on: every row carries the plan fields after every existing key; the existing keys, their values and the order are as under panel', async () => {
  for (const g of [null, 'on']) {
    const panel = await H.apiLeads({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: g });
    const on = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g });
    assert.equal(on.status, 200);
    assert.equal(on.reads, 1, 'one board read per fill');
    assert.equal(on.body.leadQualify, 'on');
    assert.deepEqual(Object.keys(on.body), g ? ['leads', 'glance', 'leadQualify'] : ['leads', 'leadQualify']);
    assert.deepEqual(on.body.glance, panel.body.glance, 'the boxes are the same');
    assert.deepEqual(on.body.leads.map((r) => r.id), panel.body.leads.map((r) => r.id), 'same rows, same order');
    panel.body.leads.forEach((p, i) => {
      const o = on.body.leads[i];
      const old = Object.keys(p);
      assert.deepEqual(Object.keys(o).slice(0, old.length), old, 'existing keys first, in their order');
      for (const k of old) assert.deepEqual(o[k], p[k], `${p.id}.${k}`);
      const added = Object.keys(o).slice(old.length);
      assert.deepEqual(added.filter((k) => !['reviewWhy', 'closeReason', 'closedBy', 'closedAt'].includes(k)), PART_B_KEYS, p.id);
      assert.ok(Array.isArray(o.sheets));
    });
  }
});

test('on: the sheets of the board (PB4-Q1 / Q3 / Q13, idea 12)', async () => {
  const r = byId((await H.apiLeads({ LEAD_QUALIFY: 'on' })).body);
  const sh = (id) => r[id].sheets;
  assert.deepEqual(sh('501'), ['triage']);
  assert.deepEqual(sh('502'), ['urgent-ready']);
  assert.deepEqual(sh('503'), ['today', 'standard-ready'], 'overdue');
  assert.equal(r['503'].overdue, true);
  assert.deepEqual(sh('504'), ['future']);
  assert.deepEqual(sh('505'), ['today', 'getting-info']);
  assert.deepEqual(sh('506'), ['today', 'triage', 'urgent-unclear'], 'a deadline with no plan');
  assert.deepEqual([r['507'].planState, sh('507')], ['unread', ['triage']]);
  assert.deepEqual([r['508'].planState, sh('508')], ['unread', ['today', 'triage', 'urgent-unclear']]);
  // PB4-Q3: Newsletter → No service fit, Webinar → Future potential; off Today and Needs triage; the Outcome wins.
  assert.deepEqual([sh('509'), r['509'].today, r['509'].triage, r['509'].lane], [['no-fit'], false, false, 'red']);
  assert.deepEqual([sh('510'), r['510'].today, r['510'].triage], [['future'], false, false]);
  assert.deepEqual(sh('511'), ['future'], 'the Webinar mark alone');
  // Idea 12: Not Wanted only under All, still on its stage tab.
  assert.deepEqual([sh('512'), r['512'].phase], [[], 'new']);
  // Closing is off (CLOSE_BUILT false): a closure on record is not in force; Close counts as no step.
  assert.deepEqual([r['513'].closed, sh('513')], [false, ['triage', 'standard-ready']]);
  assert.deepEqual([r['514'].closed, sh('514')], [false, []]);
  // PB4-Q13 = B: old, never invited, empty cell → off Needs triage, still under All and on the New tab.
  assert.deepEqual([sh('515'), r['515'].phase, r['515'].triage], [[], 'new', false]);
  assert.deepEqual(sh('516'), ['triage'], 'a saved plan brings it back');
  assert.deepEqual([sh('517'), r['517'].today, r['517'].triage], [['today', 'urgent-unclear'], true, false], 'a deadline stays on Urgent + unclear and Today');
  assert.deepEqual(sh('518'), ['triage'], 'an unread cell is not "no plan"');
  assert.deepEqual([sh('519'), r['519'].phase], [['triage'], 'expired'], 'invited: stays');
  assert.deepEqual(sh('520'), ['triage'], 'received on/after 2026-12-01');
  assert.deepEqual([sh('521'), r['521'].client, r['521'].actionKey.slice(0, 1)], [['triage'], 'existing', '0']);
  assert.deepEqual(sh('526'), ['triage'], 'an invite that failed is still New');
  assert.deepEqual(r['527'].basics, ['Phone', 'Email', 'Service', 'Source', 'Current status', 'Status expiry'], 'the list copy: hasPhone / hasEmail, the name from name');
  assert.ok(!('522' in r) && !('523' in r), 'booked / direct consultation are not on the list');
  for (const row of Object.values(r)) {
    assert.equal(row.today, row.sheets.includes('today'));
    assert.equal(row.triage, row.sheets.includes('triage'));
    assert.equal(row.closed, false, 'closing is off');
  }
});

test('phase "new" means never invited, across the whole board', async () => {
  for (const lq of ['panel', 'on']) {
    const rows = (await H.apiLeads({ LEAD_QUALIFY: lq })).body.leads;
    assert.ok(rows.some((r) => r.phase === 'new') && rows.some((r) => r.phase !== 'new'));
    for (const r of rows) if (r.phase === 'new') assert.equal(r.inviteSent, false, r.id);
  }
});

test('closing stubbed on: closed → only Closed with reason, who and day; closed then Not Wanted → not closed, its stage, not Today / Needs triage', async () => {
  const back = stub(gate, 'closeOn', () => true);
  try {
    const r = byId((await H.apiLeads({ LEAD_QUALIFY: 'on' })).body);
    assert.deepEqual([r['513'].closed, r['513'].sheets, r['513'].lane], [true, ['closed'], 'grey']);
    assert.deepEqual([r['513'].closeReason, r['513'].closedBy, r['513'].closedAt], ['other', 'Melanie', '2026-12-05']);
    assert.deepEqual([r['514'].closed, r['514'].sheets, r['514'].phase, r['514'].today, r['514'].triage], [false, [], 'new', false, false]);
    for (const id of ['507', '508', '518']) assert.equal(r[id].closed, false, 'an unread cell is never closed');
  } finally { back(); }
});

test('privacy: the typed close text and who saved an open plan never reach the answer (also for a closed row)', async () => {
  const back = stub(gate, 'closeOn', () => true);
  try {
    for (const lq of [null, 'panel', 'on']) for (const g of [null, 'on']) {
      const { text } = await H.apiLeads({ LEAD_QUALIFY: lq, LEADS_GLANCE: g });
      assert.ok(!text.includes('SECRET CLOSE TEXT'), `${lq}/${g}`);
      assert.ok(!text.includes('Zelda Marker'), `${lq}/${g}`);
    }
  } finally { back(); }
});

test('the column gate: LEAD_QUALIFY=on with no Lead plan column id is today\'s answer', async () => {
  const keep = board.columns.leadPlan;
  board.columns.leadPlan = '';
  try {
    for (const g of [null, 'on']) {
      const r = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g });
      assert.equal(sha(r.text), BASE_SHA[g ? 'on' : 'off']);
    }
  } finally { board.columns.leadPlan = keep; }
});

test('0 Monday calls: the plan fields come from the copy already read', async () => {
  let calls = 0;
  const r = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }, { onQuery: async () => { calls++; throw new Error('no call'); } });
  assert.equal(r.status, 200);
  assert.equal(calls, 0);
  assert.equal(r.reads, 1);
});

test('the cache: a LEAD_QUALIFY flip refills at once (still one board read per fill); the same switch reuses the fill', async () => {
  const list = H.board();
  let reads = 0;
  const backs = [stub(snap, 'leads', async () => { reads++; return list; }), stub(LS, 'copyState', () => ({ at: H.NOW, needsFull: false, capped: false })),
    stub(LS, 'activityFor', () => null), stub(Date, 'now', () => H.NOW)];
  try {
    await H.withEnv({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: null }, async () => {
      portal.invalidateLeadsQueue();
      const a = await portal.getLeadsQueue();
      assert.ok(!('sheets' in a[0]));
      assert.deepEqual(Object.keys(portal._leadsQueueCacheForTests()), ['at', 'rows', 'glance', 'glanceOn', 'lqOn', 'closeOn']);
      assert.equal(portal._leadsQueueCacheForTests().lqOn, false);
    });
    assert.equal(reads, 1);
    await H.withEnv({ LEAD_QUALIFY: 'on', LEADS_GLANCE: null }, async () => {
      const b = await portal.getLeadsQueue();
      assert.ok(Array.isArray(b[0].sheets), 'refilled with the plan fields');
      assert.equal(reads, 2);
      await portal.getLeadsQueue();
      assert.equal(reads, 2, 'reused');
      const back = stub(gate, 'closeOn', () => true);
      try { await portal.getLeadsQueue(); } finally { back(); }
      assert.equal(reads, 3, 'a closing flip refills too');
    });
    await H.withEnv({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: null }, async () => {
      const c = await portal.getLeadsQueue();
      assert.ok(!('sheets' in c[0]));
      assert.equal(reads, 4);
    });
  } finally { backs.reverse().forEach((b) => b()); snap._reset(); portal.invalidateLeadsQueue(); }
});
