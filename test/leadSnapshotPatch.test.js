'use strict';

// leadSnapshot.patchLead (Round 2 Part A step 2, 2026-12-08): after a confirmed Lead plan save the shared Lead
// Board copy gets the saved values on its row — no blocking re-read, the row shows the change. Made-up data.

const test = require('node:test');
const assert = require('node:assert/strict');

const snap = require('../src/services/leadSnapshot');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const board = require('../src/data/newLeadsBoard.json');

function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }

async function withCopy(rows, fn) {
  snap._reset();
  const r = stub(snap.io, 'fetchLeads', async () => rows.map((x) => {
    const l = { ...x };
    Object.defineProperty(l, snap.CONTACT, { value: { phone: '4165550000', email: 'a@example.com' }, enumerable: false });
    return l;
  }));
  try { await snap.leads(); return await fn(); } finally { r(); snap._reset(); }
}

test('patchLead puts the saved values on the row; never marks the copy invalid; no row / no copy → nothing', async () => {
  await withCopy([{ id: '1', fullName: 'A', leadOwner: '' }, { id: '2', fullName: 'B' }], async () => {
    const before = snap._state();
    assert.equal(snap.patchLead('1', { leadPlan: '{"v":1,"rev":1}', leadOwner: 'Melanie' }), true);
    assert.deepEqual(snap._state(), before, 'no generation change, no invalidation, no read started');
    const row = (await snap.leads()).find((l) => l.id === '1');
    assert.equal(row.leadPlan, '{"v":1,"rev":1}');
    assert.equal(row.leadOwner, 'Melanie');
    assert.equal(snap.patchLead('999', { leadPlan: 'x' }), false);
    // the contact details and the server-only records never land on a row
    snap.patchLead('2', { phone: '1', email: 'x@y.z', clientId: 'CL-1', retainerCountersign: '{}', milestonePayments: '{}', leadOwner: 'Arpit' });
    const r2 = (await snap.leads()).find((l) => l.id === '2');
    for (const k of ['phone', 'email', 'clientId', 'retainerCountersign', 'milestonePayments']) assert.ok(!(k in r2), k);
    assert.equal(r2.leadOwner, 'Arpit');
  });
  snap._reset();
  assert.equal(snap.patchLead('1', { leadPlan: 'x' }), false, 'no copy yet');
});

test('updateLead with snapshot "patch": the copy is patched, not invalidated — the next list load does not wait', async () => {
  const keepCol = board.columns.leadPlan; board.columns.leadPlan = 'long_text_lptest';
  const cell = '{"v":1,"rev":1}';
  const r = stub(mondayApi, 'query', async () => ({ change_multiple_column_values: { id: '1', column_values: [{ id: 'long_text_lptest', text: cell }] } }));
  try {
    await withCopy([{ id: '1', fullName: 'A' }], async () => {
      const before = snap._state();
      await leadService.updateLead('1', { leadPlan: cell }, { readBack: ['leadPlan'], snapshot: 'patch' });
      assert.equal(snap._state().invalidatedAt, before.invalidatedAt, '_invalidatedAt unchanged');
      assert.equal(snap._state().gen, before.gen);
      assert.equal((await snap.leads()).find((l) => l.id === '1').leadPlan, cell, 'the patched row is visible at once');
      // without the option every write still invalidates, as before
      await leadService.updateLead('1', { leadOwner: 'Melanie' });
      assert.ok(snap._state().invalidatedAt > 0);
    });
  } finally { r(); board.columns.leadPlan = keepCol; }
});
