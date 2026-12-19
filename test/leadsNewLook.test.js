'use strict';
/** The new Leads page (LEADS_NEW_LOOK): step 0b gate, 0c pure rules and words, 0d the Lead plan's q part. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { withEnv } = require('./helpers/leadListBoard');
const G = require('../src/services/leadsNewLook');

test('0b mode(): off | preview | on; unset or any other word is off', () => {
  const table = [[null, 'off'], ['', 'off'], ['off', 'off'], ['preview', 'preview'], [' Preview ', 'preview'], ['ON', 'on'], ['yes', 'off'], ['true', 'off'], ['1', 'off']];
  for (const [v, want] of table) withEnv({ LEADS_NEW_LOOK: v }, () => assert.equal(G.mode(), want, String(v)));
});

test('0b viewerEmails(): split on comma, semicolon, space and line end; one @; lower case; no doubles; at most 50', () => {
  withEnv({ LEADS_NEW_LOOK_VIEWERS: ' A@x.com, b@x.com;c@x.com\nd@x.com a@X.COM bad @y.com z@ two@@x.com ' }, () => {
    assert.deepEqual(G.viewerEmails(), ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com']);
  });
  withEnv({ LEADS_NEW_LOOK_VIEWERS: Array.from({ length: 60 }, (_, i) => `p${i}@x.com`).join(',') }, () => assert.equal(G.viewerEmails().length, 50));
  withEnv({ LEADS_NEW_LOOK_VIEWERS: null }, () => assert.deepEqual(G.viewerEmails(), []));
});

test('0b pick(): the truth table, first match wins', () => {
  const me = { name: 'Faran', email: 'Faran@Example.com ' };
  const other = { name: 'Faran', email: 'other@example.com' };
  const noMail = { name: 'Faran', email: '' };
  const rows = [
    [{ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, me, false, 'old', 'off'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: null }, me, false, 'old', 'not-ready'],
    [{ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'panel' }, me, false, 'old', 'not-ready'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, me, true, 'old', 'classic'],
    [{ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' }, null, false, 'new', 'on'],
    [{ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' }, null, true, 'old', 'classic'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, me, false, 'new', 'viewer'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, other, false, 'old', 'not-listed'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, noMail, false, 'old', 'no-sign-in'],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, null, false, 'old', 'no-sign-in'],
  ];
  for (const [env, staff, classic, look, why] of rows) {
    withEnv({ ...env, LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, () => {
      assert.deepEqual(G.pick({ staff, classic }), { look, why }, JSON.stringify([env, staff, classic]));
    });
  }
});

test('0b apiAllowed(): on + ready; or preview + ready + a listed non-empty email. A name never counts', () => {
  withEnv({ LEADS_NEW_LOOK_VIEWERS: 'faran@example.com', LEAD_QUALIFY: 'on' }, () => {
    withEnv({ LEADS_NEW_LOOK: 'on' }, () => { assert.equal(G.apiAllowed(null), true); });
    withEnv({ LEADS_NEW_LOOK: 'preview' }, () => {
      assert.equal(G.apiAllowed({ email: 'faran@example.com' }), true);
      assert.equal(G.apiAllowed({ name: 'faran@example.com', email: '' }), false);
      assert.equal(G.apiAllowed(null), false);
      assert.equal(G.apiAllowed({ email: 'x@example.com' }), false);
    });
    withEnv({ LEADS_NEW_LOOK: 'off' }, () => assert.equal(G.apiAllowed({ email: 'faran@example.com' }), false));
  });
  withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, () => assert.equal(G.apiAllowed(null), false));
});

test('0b extraBoardColumns(): [] unless the page can show; statusLine() "" while off and never an email', () => {
  withEnv({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, () => { assert.deepEqual(G.extraBoardColumns(), []); assert.equal(G.statusLine(), ''); });
  withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: null }, () => assert.deepEqual(G.extraBoardColumns(), []));
  withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'a@x.com,b@x.com' }, () => {
    assert.deepEqual(G.extraBoardColumns(), ['text_mm44nc3t', 'color_mm47sncc']);
    assert.equal(G.statusLine(), "New Leads page: preview (LEADS_NEW_LOOK=preview). 2 listed people see it; everyone else sees today's Leads page.");
    assert.ok(!G.statusLine().includes('@'));
  });
  withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: '' }, () => assert.match(G.statusLine(), /nobody is listed/));
  withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' }, () => assert.equal(G.statusLine(), 'New Leads page: on for everyone (LEADS_NEW_LOOK=on).'));
  withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, () => assert.match(G.statusLine(), /so everyone sees today's Leads page/));
});

test('0b source scan: the gate never imports Monday or leadService and never reads a cookie', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/leadsNewLook.js'), 'utf8');
  assert.ok(!/mondayApi|leadService|cookies|tryStaffAuth/.test(src));
});

// ── 0c ──
const R = require('../src/services/leadClassifyRules');
test('0c leadClassifyRules: FORM per decision 33; next WORKING day (owner 12-19); reason 5-200', () => {
  assert.deepEqual(R.TARGETS, ['none', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'getting-info']);
  assert.equal(R.FORM['urgent-ready'].n, 'consultation');
  assert.equal(R.FORM['no-fit'].outcome, 'Newsletter');
  assert.equal(R.defaultDue('urgent-ready', '2026-12-18'), '2026-12-18');
  assert.equal(R.defaultDue('standard-ready', '2026-12-18'), '2026-12-21', 'Friday -> Monday');
  assert.equal(R.defaultDue('future', '2026-12-19'), '2026-12-21', 'Saturday -> Monday');
  assert.equal(R.defaultDue('getting-info', '2026-12-14'), '2026-12-15');
  assert.equal(R.defaultDue('getting-info', '2026-03-06'), '2026-03-09', 'across the March clock change');
  assert.equal(R.defaultDue('getting-info', '2026-10-30'), '2026-11-02', 'across the November clock change');
  assert.equal(R.defaultDue('no-fit', '2026-12-14'), '');
  assert.equal(R.validateReason('abcd').ok, false);
  assert.deepEqual(R.validateReason('  a   b  '), { ok: false, code: 'too-short' });
  assert.deepEqual(R.validateReason(' hello  world '), { ok: true, text: 'hello world' });
  assert.equal(R.validateReason('x'.repeat(201)).code, 'too-long');
  assert.equal(R.validateReason('"'.repeat(150)).code, 'too-long', 'over 250 once JSON-escaped');
});

const M = require('../src/services/leadsPortalMatches');
test('0c leadsPortalMatches: keys, self and test left out, numbers only', () => {
  assert.deepEqual(M.keysOf(' A B@X.com ', '+1 (416) 555-0101'), ['e:ab@x.com', 'p:4165550101']);
  assert.deepEqual(M.keysOf('', '123456'), []);
  assert.deepEqual(M.keysOf('', '22 416 555 0101'), ['p:224165550101'], 'a 1 is dropped from exactly 11 digits only');
  const idx = M.buildIndex([
    { id: '1', email: 'a@x.com', phone: '4165550101' }, { id: '2', email: 'A@X.COM' }, { id: '3', phone: '1-416-555-0101' },
    { id: '4', email: 'a@x.com', test: true },
  ]);
  assert.equal(M.countFor(idx, { id: '1', email: 'a@x.com', phone: '4165550101' }), 2);
  assert.deepEqual(M.matchesFor(idx, { id: '2', email: 'a@x.com' }), [{ id: '1', by: ['email'] }]);
  assert.equal(M.countFor(idx, { id: '4', email: 'a@x.com', test: true }), 0);
});

const CW = require('../config/leadCategoryWords');
test('0c leadCategoryWords: today read from leadPlanRules, the demo table, spelling() demo only at on + ready', () => {
  const rules = require('../src/services/leadPlanRules');
  for (const id of CW.ORDER) assert.equal(CW.TODAY[id], rules.HOME_WORDS[id]);
  assert.equal(CW.DEMO.none, 'New & unreviewed');
  assert.equal(CW.DEMO['urgent-ready'], 'Urgent and Ready');
  withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, () => assert.equal(CW.spelling(), 'today'));
  withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, () => assert.equal(CW.spelling(), 'today'));
  withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' }, () => assert.equal(CW.spelling(), 'demo'));
  for (const w of Object.values(CW.DEMO)) assert.ok(!/[`\\<>"]|\$\{/.test(w), w);
});

// ── 0d ──
test('0d the Lead plan cell reads a q part, written last; unknown field / cat / non-string = could not read', () => {
  const rules = require('../src/services/leadPlanRules');
  const cell = JSON.stringify({ v: 1, rev: 3, u: { val: 'urgent' }, q: { cat: 'urgent-ready', why: 'Removal order on file', by: 'Melanie', at: '2026-12-19T10:00:00Z' } });
  const p = rules.parse(cell);
  assert.equal(p.ok, true);
  assert.deepEqual(p.plan.q, { cat: 'urgent-ready', why: 'Removal order on file', by: 'Melanie', at: '2026-12-19T10:00:00Z' });
  assert.equal(rules.serialize(p.plan), cell.replace(',"q"', ',"q"'));
  assert.ok(rules.serialize(p.plan).endsWith('"at":"2026-12-19T10:00:00Z"}}'), 'q last');
  assert.equal(rules.parse(JSON.stringify({ v: 1, rev: 1, q: { cat: 'urgent-ready', extra: 'x' } })).ok, false);
  assert.equal(rules.parse(JSON.stringify({ v: 1, rev: 1, q: { cat: 'red' } })).ok, false);
  assert.equal(rules.parse(JSON.stringify({ v: 1, rev: 1, q: { cat: 'future', why: 5 } })).ok, false);
  // the merges keep q
  const kept = rules.mergeReopen(p.plan, 'Gauri', '2026-12-20T10:00:00Z');
  assert.deepEqual((kept.plan || kept).q, p.plan.q);
  const lastStamp = require('../src/services/leadPlanService').lastStamp;
  if (typeof lastStamp === 'function') assert.equal(lastStamp(p.plan).by, 'Melanie');
});
