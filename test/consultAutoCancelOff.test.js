'use strict';

// Automatic cancel of consultations that are not ready — the proof that OFF changes nothing.
// (Chunk 1: the switch itself and the plumbing. The page / list / job checks are added with the parts they guard.)

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

const features = require('../config/features');

function withSwitch(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CONSULT_AUTO_CANCEL');
  const old = process.env.CONSULT_AUTO_CANCEL;
  if (value === undefined) delete process.env.CONSULT_AUTO_CANCEL; else process.env.CONSULT_AUTO_CANCEL = value;
  try { return fn(); } finally { if (had) process.env.CONSULT_AUTO_CANCEL = old; else delete process.env.CONSULT_AUTO_CANCEL; }
}

test('CONSULT_AUTO_CANCEL: off unless it says exactly report or on — read on every call', () => {
  for (const v of [undefined, '', ' ', 'off', 'OFF', '0', 'false', 'no', 'yes', 'true', '1', 'enabled', 'reports', 'on!', 'dry']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'off', JSON.stringify(v));
      assert.equal(features.consultAutoCancelOn(), false);
      assert.equal(features.consultAutoCancelActive(), false);
    });
  }
  for (const v of ['report', ' Report ', 'REPORT']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'report');
      assert.equal(features.consultAutoCancelOn(), false);
      assert.equal(features.consultAutoCancelActive(), true);
    });
  }
  for (const v of ['on', ' ON ']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'on');
      assert.equal(features.consultAutoCancelOn(), true);
      assert.equal(features.consultAutoCancelActive(), true);
    });
  }
  assert.equal(features.consultAutoCancelMode(), 'off', 'the suite runs with it off (test/helpers/noNetwork.js)');
});

test('the "Cancel reason" column is not made yet: the key is in the Lead Board config and empty, and nothing can be written to it', async () => {
  const cfg = require('../src/data/newLeadsBoard.json');
  assert.equal(cfg.columns.cancelReason, '');
  // every other id in the file is as it was: the new key is the last one and the only empty one besides none
  const empty = Object.entries(cfg.columns).filter(([, id]) => !String(id || '').trim()).map(([k]) => k);
  assert.deepEqual(empty, ['cancelReason']);
  assert.equal(Object.keys(cfg.columns).pop(), 'cancelReason');
  // the lead writer drops the key (loudly) while the id is empty — nothing is sent to Monday for it
  const leadService = require('../src/services/leadService');
  const mondayApi = require('../src/services/mondayApi');
  const realQuery = mondayApi.query, warn = console.warn;
  const sent = [], said = [];
  mondayApi.query = async (q, v) => { sent.push({ q, v }); return { change_multiple_column_values: { id: '1' } }; };
  console.warn = (m) => said.push(String(m));
  try {
    await leadService.updateLead('1', { cancelReason: 'Not ready 24 hours before: form not filled in.' });
    assert.equal(sent.length, 0, 'a write of the reason alone sends nothing');
    await leadService.updateLead('1', { bookedBy: 'x', cancelReason: 'Not ready 24 hours before: form not filled in.' });
    assert.equal(sent.length, 1);
    const cols = JSON.parse(sent[0].v.cols);
    assert.deepEqual(Object.keys(cols), [cfg.columns.bookedBy]);
    assert.ok(!Object.prototype.hasOwnProperty.call(cols, ''), 'never a value under an empty column id');
  } finally { mondayApi.query = realQuery; console.warn = warn; }
  assert.ok(said.some((m) => /no column mapping for key "cancelReason"/.test(m)));
});

test('the shared Leads copy reads the same columns as before (no new column in the list read)', () => {
  const snap = require('../src/services/leadSnapshot');
  assert.ok(!snap.SNAPSHOT_KEYS.includes('cancelReason'));
  assert.ok(!snap.SERVER_ONLY_KEYS.includes('cancelReason'));
  assert.equal(snap.SNAPSHOT_KEYS.length, 52, 'as on origin/main cbbe11b');
  const sum = require('crypto').createHash('sha256').update(snap.SNAPSHOT_KEYS.join(',')).digest('hex').slice(0, 16);
  assert.equal(sum, 'f4c108b36333689b', 'the same keys, in the same order, as on origin/main cbbe11b');
  assert.ok(!snap.SNAPSHOT_IDS.includes(''), 'never an empty column id in a read');
  assert.ok(!snap.FETCH_IDS.includes(''));
});

test('chunk 1 wires nothing: no page, route, job or list file names the new rules or the switch', () => {
  const ROOT = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const users = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js'))
    .filter((f) => /consultAutoCancel|CONSULT_AUTO_CANCEL/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f)).sort();
  // The list grows on purpose as the next parts are built (the sweep, the scheduler job, the admin routes, the Engine line).
  const allowed = new Set([
    'src/services/consultAutoCancelRules.js', 'src/services/consultAutoCancelService.js',
    'src/services/leadService.js',   // a comment on the new column's write format only
    'src/services/scheduler.js', 'src/server.js', 'src/routes/adminEngines.js', 'src/services/needsAttentionService.js',
    'src/services/consultationService.js', 'src/services/bookingService.js', 'src/services/consultantPortalService.js', 'src/routes/phase2.js',
  ]);
  for (const f of users) assert.ok(allowed.has(f), `${f} names the automatic cancel — is that meant?`);
  assert.ok(users.includes('src/services/consultAutoCancelRules.js'));
});

test('today\'s leads: every status, tab, list, report number, export row, Needs-attention line and reminder is as on origin/main cbbe11b', async () => {
  // The golden file was made ONCE from the untouched base tree (the builder's render check, 2026-12-14) with the same
  // fixture and the same function. No lead in it is "Cancelled": this is the proof that nothing changes for leads as
  // they are today. If this fails, a change reached a lead that is not cancelled — do not re-make the file to pass.
  const fx = require('./helpers/consultCancelFixture');
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/consultAutoCancelBase.json'), 'utf8'));
  const got = await fx.compute(path.join(__dirname, '..'));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const k of Object.keys(golden)) assert.deepEqual(got[k], golden[k], k);
  // the fixture really covers the states: no lead is Cancelled, and the lists are not empty
  assert.ok(fx.leads().every((l) => l.bookingStatus !== 'Cancelled'));
  assert.ok(golden.perLead.length >= 28 && golden.queue.length >= 8 && golden.board.consultations.length >= 8 && golden.board.completed.length >= 5);
  assert.ok(golden.reminders.sends.length >= 4 && golden.attention.length >= 1 && golden.exportRows.length >= 8);
  assert.ok(golden.kpis.consultations.booked > 0 && golden.kpis.consultations.revenue > 0);
});
