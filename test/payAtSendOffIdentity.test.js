'use strict';
/**
 * Pay-with-agreement (PAYMENT_REQUEST_AT_SEND, 2026-12-16): OFF MUST BE BYTE-IDENTICAL.
 *
 * test/fixtures/payAtSendOffGolden.json was captured on the BASE commit (4168eb6, before this change)
 * by test/helpers/payAtSendCapture.js: every send path (Documenso one and two signers, the plain-email
 * fallback, failures, holds), the payment request email + note, the signing and fee-webhook paths,
 * Void & re-issue, a payment before signing, the record-page messages, the direct-client texts, the
 * milestone rows, the client portal pages, the Needs attention lines, undo-paid and the staff pages.
 * The same capture on this tree must give exactly the same — with the switch unset, with any value
 * that is not "on", and with "on" while the client texts are not approved (the text gate).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { capture } = require('./helpers/payAtSendCapture');
const GOLDEN = require('./fixtures/payAtSendOffGolden.json');
const PAS = require('../src/services/payAtSend');
const ROOT = path.join(__dirname, '..');

function firstDiff(a, b) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x === y) return '';
  let i = 0; while (x[i] === y[i]) i++;
  return `\n golden: …${x.slice(Math.max(0, i - 120), i + 160)}\n now:    …${y.slice(Math.max(0, i - 120), i + 160)}`;
}
async function assertMatchesGolden(label) {
  const now = await capture(ROOT);
  assert.deepEqual(Object.keys(now), Object.keys(GOLDEN), 'the same scenarios');
  for (const k of Object.keys(GOLDEN)) {
    const d = firstDiff(GOLDEN[k], now[k]);
    assert.equal(d, '', `${label}: scenario "${k}" differs from the base commit${d}`);
  }
}

test('switch UNSET: every send path, email, note, Monday write, log line, page and list is exactly as on the base commit', async () => {
  delete process.env.PAYMENT_REQUEST_AT_SEND;
  PAS._setTextApprovedForTests(true);   // even with the texts approved: unset is off
  try { await assertMatchesGolden('unset'); } finally { PAS._setTextApprovedForTests(null); process.env.PAYMENT_REQUEST_AT_SEND = ''; }
});

test('switch set to anything but "on" (off / true / 1 / yes): exactly as on the base commit', async () => {
  PAS._setTextApprovedForTests(true);
  try {
    for (const v of ['off', 'true', '1', 'yes']) {
      process.env.PAYMENT_REQUEST_AT_SEND = v;
      assert.equal(PAS.enabled(), false, v);
    }
    process.env.PAYMENT_REQUEST_AT_SEND = 'true';
    await assertMatchesGolden('"true"');
  } finally { PAS._setTextApprovedForTests(null); process.env.PAYMENT_REQUEST_AT_SEND = ''; }
});

test('THE TEXT GATE: switch "on" while PAY_AT_SEND_TEXT_APPROVED is false behaves exactly like off', async () => {
  assert.equal(PAS.PAY_AT_SEND_TEXT_APPROVED, false, 'ships unapproved: the owner approves the client texts first');
  process.env.PAYMENT_REQUEST_AT_SEND = 'on';
  try {
    assert.equal(PAS.switchOn(), true);
    assert.equal(PAS.enabled(), false);
    await assertMatchesGolden('on, texts not approved');
  } finally { process.env.PAYMENT_REQUEST_AT_SEND = ''; }
});

test('boot line: nothing while the switch is unset; ONE line (and only once) while on but not approved', () => {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    PAS._resetBootLogForTests();
    process.env.PAYMENT_REQUEST_AT_SEND = '';
    PAS.logBootOnce();
    assert.deepEqual(lines, [], 'unset: not a byte');
    PAS._resetBootLogForTests();
    process.env.PAYMENT_REQUEST_AT_SEND = 'on';
    PAS.logBootOnce(); PAS.logBootOnce();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /PAYMENT_REQUEST_AT_SEND is on, but the new client texts are not approved yet/);
    PAS._resetBootLogForTests();
    PAS._setTextApprovedForTests(true);
    PAS.logBootOnce();
    assert.equal(lines.length, 1, 'on + approved: nothing to explain');
  } finally { console.log = orig; process.env.PAYMENT_REQUEST_AT_SEND = ''; PAS._setTextApprovedForTests(null); PAS._resetBootLogForTests(); }
});

test('the suite runs with the switch off (test/helpers/noNetwork.js)', () => {
  assert.equal(String(process.env.PAYMENT_REQUEST_AT_SEND || ''), '');
  assert.equal(PAS.enabled(), false);
});
