'use strict';

// The Lead plan on the Leads list — the server rows and GET /api/leads (Round 2 Part B step 2, 2026-12-09).
// With LEAD_QUALIFY=on (Part B) every row also carries its Lead plan fields, the sheets it is on and — since 2026-12-10 —
// its ONE home (the category tab it is under); the answer says leadQualify:'on'. off / panel (live: panel): the answer is byte for byte what 101eec0 answers (sha256 pins below,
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
const PART_B_KEYS = ['planState', 'lane', 'urgency', 'nextStep', 'due', 'overdue', 'review', 'today', 'triage', 'closed', 'missing', 'basics', 'client', 'actionKey', 'sheets', 'home'];
// GET /api/leads with LEAD_QUALIFY=on on H.board(), recorded on 1bf4213 (git archive 1bf4213, the same helper) — the
// answer BEFORE rows carried `home`. Glance off / on × closing off / on (closing stubbed on through leadPlanGate.closeOn).
const ON_SHA_1BF4213 = {
  'off/off': '9f20f89eefd53973dd500131aa7418404fd8e75e39e0b819ce7c5387d38659f7',
  'off/on': 'e4c8ee84b602d29bfa2c367112842ae6f619cb1ae32c6a46e0988d7b279d7638',
  'on/off': '8270361d6841d48e94d93b9a66896ae4be268825e5d664c3b55751a9bfcb748a',
  'on/on': 'c4bcf4e717810dfdc2fa0f5ea6a8ece4add1e29a33396020da45db334c08c3a4',
};
// The ids a home may be: the seven tabs, Closed (only while closing is on) and Not Wanted (no tab: under All only).
const HOME_IDS = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info', 'closed', 'not-wanted'];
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

test('on: the ONE home of every lead on the board; every row has exactly one; the homes add up to the row count (closing off)', async () => {
  const body = (await H.apiLeads({ LEAD_QUALIFY: 'on' })).body;
  const r = byId(body);
  const home = (id) => r[id].home;
  assert.equal(home('501'), 'none', 'no plan');
  assert.equal(home('502'), 'urgent-ready');
  assert.equal(home('503'), 'standard-ready', 'overdue changes nothing');
  assert.equal(home('504'), 'future');
  assert.equal(home('505'), 'getting-info');
  assert.equal(home('506'), 'urgent-unclear', 'a deadline with no plan: the open review');
  assert.equal(home('507'), 'none', 'a cell that could not be read');
  assert.equal(home('508'), 'urgent-unclear', 'could not read + a removal order: its review comes from the columns');
  assert.equal(home('509'), 'no-fit', 'Newsletter wins over the red lane');
  assert.equal(home('510'), 'future', 'Webinar');
  assert.equal(home('511'), 'future', 'the Webinar mark alone');
  assert.deepEqual([home('512'), r['512'].phase], ['not-wanted', 'new'], 'Not Wanted: no tab of its own, still on its stage');
  assert.equal(home('513'), 'standard-ready', 'closing is off: a closure on record is the lane of what was saved');
  assert.equal(home('514'), 'not-wanted', 'closed then Not Wanted');
  assert.equal(home('515'), 'none', 'old, never invited: off "Plan not finished" (PB4-Q13), but it has a home like every lead');
  assert.equal(r['515'].triage, false);
  assert.equal(home('516'), 'none', 'half a plan (Standard, nothing else)');
  assert.equal(home('517'), 'urgent-unclear', 'old with a deadline');
  for (const id of ['518', '519', '520', '521', '524', '525', '526', '527']) assert.equal(home(id), 'none', id);
  // every row: exactly one home, a known id, never Closed while closing is off
  const count = {};
  for (const row of body.leads) {
    assert.equal(typeof row.home, 'string', row.id);
    assert.ok(HOME_IDS.includes(row.home) && row.home !== 'closed', `${row.id}: ${row.home}`);
    count[row.home] = (count[row.home] || 0) + 1;
  }
  assert.deepEqual(count, { none: 12, 'urgent-ready': 1, 'standard-ready': 2, future: 3, 'getting-info': 1, 'urgent-unclear': 3, 'no-fit': 1, 'not-wanted': 2 });
  assert.equal(Object.values(count).reduce((a, b) => a + b, 0), body.leads.length, 'the homes add up to the rows');
  assert.equal(body.leads.length, 25);
  // an open review always wins (Q2 = A), also over an Outcome — and such a lead is the one case not on the row's own "today"
  for (const row of body.leads) if (row.review && row.home !== 'not-wanted') assert.equal(row.home, 'urgent-unclear', row.id);
});

test('on: `home` sits right after `sheets`; without it the answer is byte for byte what 1bf4213 answered — glance off / on × closing off / on', async () => {
  for (const g of [null, 'on']) for (const close of [false, true]) {
    const back = close ? stub(gate, 'closeOn', () => true) : () => {};
    let on;
    try { on = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g }); } finally { back(); }
    const body = JSON.parse(on.text);
    for (const row of body.leads) {
      const keys = Object.keys(row);
      assert.equal(keys.indexOf('home'), keys.indexOf('sheets') + 1, `${row.id}: right after sheets`);
      assert.equal(keys.filter((k) => k === 'home').length, 1);
      delete row.home;
    }
    assert.equal(sha(JSON.stringify(body)), ON_SHA_1BF4213[`${g ? 'on' : 'off'}/${close ? 'on' : 'off'}`], `glance ${g} / closing ${close}: every other key, value and order as before`);
  }
});

test('on: the "at a glance" numbers do not move when the rows gain `home` (closing off and on)', async () => {
  const rules = require('../src/services/leadPlanRules');
  for (const close of [false, true]) {
    const backClose = close ? stub(gate, 'closeOn', () => true) : () => {};
    try {
      const withHome = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' });
      // the same answer from rows that never had a home (listRow as it was on 1bf4213)
      const real = rules.listRow;
      const backRow = stub(rules, 'listRow', (...a) => { const row = real(...a); delete row.home; return row; });
      let without;
      try { without = await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' }); } finally { backRow(); }
      assert.ok(withHome.body.leads.every((r) => 'home' in r) && without.body.leads.every((r) => !('home' in r)), 'the comparison is real');
      assert.ok(withHome.body.glance && typeof withHome.body.glance === 'object');
      assert.deepEqual(withHome.body.glance, without.body.glance, `closing ${close}`);
    } finally { backClose(); }
  }
  // …and they are the boxes of the page without the Lead plan (closing off)
  const panel = await H.apiLeads({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: 'on' });
  assert.deepEqual((await H.apiLeads({ LEAD_QUALIFY: 'on', LEADS_GLANCE: 'on' })).body.glance, panel.body.glance);
});

test('phase "new" means never invited, across the whole board', async () => {
  for (const lq of ['panel', 'on']) {
    const rows = (await H.apiLeads({ LEAD_QUALIFY: lq })).body.leads;
    assert.ok(rows.some((r) => r.phase === 'new') && rows.some((r) => r.phase !== 'new'));
    for (const r of rows) if (r.phase === 'new') assert.equal(r.inviteSent, false, r.id);
  }
});

test('closing stubbed on: closed → only Closed with reason, who and day; closed then Not Wanted → not closed, its stage, not Today / Needs triage', async () => {
  const off = byId((await H.apiLeads({ LEAD_QUALIFY: 'on' })).body);   // closing off, to compare the homes with
  const back = stub(gate, 'closeOn', () => true);
  try {
    const r = byId((await H.apiLeads({ LEAD_QUALIFY: 'on' })).body);
    assert.deepEqual([r['513'].closed, r['513'].sheets, r['513'].lane], [true, ['closed'], 'grey']);
    assert.deepEqual([r['513'].closeReason, r['513'].closedBy, r['513'].closedAt], ['other', 'Melanie', '2026-12-05']);
    assert.deepEqual([r['514'].closed, r['514'].sheets, r['514'].phase, r['514'].today, r['514'].triage], [false, [], 'new', false, false]);
    for (const id of ['507', '508', '518']) assert.equal(r[id].closed, false, 'an unread cell is never closed');
    // the home: the closure in force is Closed; closed then Not Wanted has no tab (under All only); every other row as with closing off
    assert.deepEqual([r['513'].home, r['514'].home], ['closed', 'not-wanted']);
    for (const id of Object.keys(r)) { assert.ok(HOME_IDS.includes(r[id].home), id); if (id !== '513') assert.equal(r[id].home, off[id].home, id); }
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
