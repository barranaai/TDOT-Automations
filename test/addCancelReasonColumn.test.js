'use strict';

// scripts/add-cancel-reason-column.js (2026-12-14): the one-off that makes the "Cancel reason" text column on the
// Lead Board for the automatic cancel. Dry run by default; --apply creates it and saves its id. It is never run by
// a test (and never by the build): only its pure plan and its shape are checked here.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

const SCRIPT = path.join(__dirname, '../scripts/add-cancel-reason-column.js');

test('add-cancel-reason-column: dry run by default, a text column titled "Cancel reason", requiring it runs nothing', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /argv\.includes\('--apply'\)/);
  assert.match(src, /if \(!apply\) \{ console\.log\('\(Dry run\. Re-run with --apply to create it\.\)'\); return; \}/);
  assert.match(src, /key: 'cancelReason', title: 'Cancel reason', type: 'text'/);
  assert.match(src, /if \(require\.main === module\)/, 'requiring it (tests) runs nothing');
  assert.match(src, /src', 'data', 'newLeadsBoard\.json'/, 'the id is saved in the Lead Board config');
  // the dry run stops before the only write, and that write is the create_column call
  assert.ok(src.indexOf("if (!apply)") < src.indexOf('create_column('), 'the dry-run stop comes before the create');
  assert.equal((src.match(/mutation\(/g) || []).length, 1, 'one write only');
  const { COL } = require(SCRIPT);
  assert.deepEqual(COL, { key: 'cancelReason', title: 'Cancel reason', type: 'text' });
});

test('add-cancel-reason-column planFor: create / refuses a second "Cancel reason" and prints its id / nothing to do once wired', () => {
  const { planFor } = require(SCRIPT);
  const cfg = { columns: { cancelReason: '' } };
  const create = planFor(cfg, [{ id: 'a', title: 'Name' }, { id: 'b', title: 'Cancel reason note' }]);
  assert.equal(create.action, 'create');
  assert.match(create.message, /"Cancel reason" \[text\] → "cancelReason"/);
  const ex = planFor(cfg, [{ id: 'text_x1', title: '  cancel   REASON ', type: 'text' }]);
  assert.equal(ex.action, 'exists');
  assert.equal(ex.id, 'text_x1');
  assert.match(ex.message, /text_x1/);
  assert.match(ex.message, /Refusing/);
  const wired = planFor({ columns: { cancelReason: 'text_y' } }, [{ id: 'text_x1', title: 'Cancel reason' }]);
  assert.equal(wired.action, 'wired');
  assert.equal(wired.id, 'text_y');
  // a config with no columns at all, or no board columns read, still plans a create (never throws)
  assert.equal(planFor({}, []).action, 'create');
  assert.equal(planFor(null, null).action, 'create');
});

test('the shipped Lead Board config: the column is made and its id is saved, so the script has nothing left to do', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/newLeadsBoard.json'), 'utf8'));
  assert.equal(cfg.columns.cancelReason, 'text_mma1mdh9');
  const plan = require(SCRIPT).planFor(cfg, []);
  assert.equal(plan.action, 'wired');
  assert.equal(plan.id, 'text_mma1mdh9');
});
