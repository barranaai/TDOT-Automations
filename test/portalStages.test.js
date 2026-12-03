'use strict';
// Client portal journey (owner, 2026-12-03): every Case Stage on the board has an explicit client step, so a
// late stage never falls back to "We prepare your application" again; ADR and Reconsideration read
// "Application submitted" with a short note.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { clientStage } = require('../src/services/clientPortalService');

// The Client Master "Case Stage" labels (board census 2026-10-12 / label ids read 2026-11-08), index 5 is the empty label.
const BOARD_STAGES = [
  'Document Collection Started', 'Internal Review', 'Stuck', 'Retainer Confirmed', 'Submission Preparation',
  'Application Submitted', 'Submission Ready', 'Cancelled', 'Profile Created', 'Task Done', 'Ads posted',
  'Pre-Onboarding', 'Profile Linked', 'Reconsideration', 'LMIA Submitted', 'ADR', 'Profile Reviewed', 'Profile Updated',
];

test('every board stage is mapped on purpose (none falls through to the default)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'clientPortalService.js'), 'utf8');
  const block = src.slice(src.indexOf('const STAGE_TO_STEP = {'), src.indexOf('};', src.indexOf('const STAGE_TO_STEP = {')));
  const missing = BOARD_STAGES.filter((s) => !block.includes(`'${s.toLowerCase()}':`));
  assert.deepStrictEqual(missing, []);
});

test('stages after submission show "Application submitted", with a note for ADR and Reconsideration', () => {
  assert.deepStrictEqual(
    ['LMIA Submitted', 'Application Submitted', 'ADR', 'Reconsideration'].map((s) => [clientStage(s).step, clientStage(s).label]),
    [
      [3, 'Application submitted'],
      [3, 'Application submitted'],
      [3, 'Application submitted · more documents requested'],
      [3, 'Application submitted · reconsideration requested'],
    ]);
  for (const s of ['LMIA Submitted', 'ADR', 'Reconsideration']) assert.strictEqual(clientStage(s).tone, 'good');
});

test('profile stages read as "we are working on it", like Profile Created', () => {
  for (const s of ['Profile Reviewed', 'Profile Updated']) {
    assert.strictEqual(clientStage(s).step, clientStage('Profile Created').step);
    assert.strictEqual(clientStage(s).label, 'We prepare your application');
  }
});

test('earlier stages are unchanged', () => {
  assert.strictEqual(clientStage('Pre-Onboarding').step, 0);
  assert.strictEqual(clientStage('Document Collection Started').step, 1);
  assert.strictEqual(clientStage('Internal Review').label, 'We prepare your application');
  assert.strictEqual(clientStage('Cancelled').label, 'Case cancelled');
});
