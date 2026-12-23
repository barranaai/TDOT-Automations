'use strict';

// H & C, Faran 2026-12-24: the case type has NO checklist and NO questionnaire in
// the app. Staff email the client a OneDrive folder link and the checklist by hand.
// The "Your case is ready" email must not tell an H & C client to complete a
// questionnaire or upload documents in the portal; every other type is unchanged.
// The stage pop-up's DCS line says the same for staff.

const test   = require('node:test');
const assert = require('node:assert/strict');

const mondayApi = require('../src/services/mondayApi');
const mail      = require('../src/services/microsoftMailService');
const emailSvc  = require('../src/services/emailService');
const stageSvc  = require('../src/services/caseStageService');
const { isDocsOutsideApp } = require('../config/caseTypes');

const OUTSIDE = 'Your case team will email you a OneDrive folder link and your document checklist shortly. You can follow your case in your portal.';

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
const CM_ROW = (type) => ({ items: [{ name: 'Test Person', column_values: [
  { id: 'text_mm0xw6bp', text: 'test.person@example.com' },
  { id: 'text_mm142s49', text: '2026-HC-001' },
  { id: 'dropdown_mm0xd1qn', text: type },
  { id: 'text_mm0x6haq', text: 'TDOT-abc' },
  { id: 'color_mm0x8faa', text: 'Document Collection Started' },
  { id: 'color_mm0x9fnn', text: 'Paid' },
] }] });

async function send(type, opts) {
  const sent = [];
  const restore = [stub(mondayApi, 'query', async () => CM_ROW(type)), stub(mail, 'sendEmail', async (m) => { sent.push(m); })];
  try {
    const r = await emailSvc.sendIntakeEmail('999', opts);
    assert.equal(r.sent, true);
    assert.equal(sent.length, 1);
    return sent[0];
  } finally { restore.reverse().forEach((f) => f()); }
}

const OLD_LINES = [
  /complete your\s+questionnaire, upload documents, and track everything/,
  /From the portal you can complete your questionnaire, upload requested documents,/,
  /Documents should be uploaded through your secure portal link/,
];

test('the helper is the only decider: H & C is outside the app, other types are not', () => {
  assert.equal(isDocsOutsideApp('H & C'), true);
  assert.equal(isDocsOutsideApp('OINP'), false);
});

test('H & C intake email: no questionnaire/upload lines, the OneDrive text, portal button kept', async () => {
  const m = await send('H & C');
  assert.equal(m.subject, 'Action Required — Your H & C Case Is Ready — 2026-HC-001 · Document Collection Started');
  assert.ok(m.html.includes(OUTSIDE), 'the exact OneDrive sentence');
  assert.ok(!/questionnaire/i.test(m.html), 'no questionnaire wording');
  assert.ok(!/upload/i.test(m.html), 'no upload wording');
  for (const re of OLD_LINES) assert.ok(!re.test(m.html), String(re));
  assert.ok(m.html.includes('/client/2026-HC-001?t=TDOT-abc'), 'portal link kept');
  assert.match(m.html, /Open Your Portal →/);
  assert.match(m.html, /Case Type<\/td>/);
  assert.match(m.html, /Access Token<\/td>/);
});

test('H & C resend variant: same OneDrive text, no "continue your questionnaire"', async () => {
  const m = await send(' h & c ', { resend: true });
  assert.ok(m.html.includes(OUTSIDE));
  assert.ok(!/questionnaire/i.test(m.html) && !/upload/i.test(m.html));
  assert.ok(!/Here is your Client Portal link again/.test(m.html));
  assert.ok(m.html.includes('/client/2026-HC-001?t=TDOT-abc'));
});

test('a normal type keeps the old lines (unchanged email)', async () => {
  const m = await send('OINP');
  for (const re of OLD_LINES) assert.match(m.html, re);
  assert.ok(!m.html.includes('OneDrive'));
  const r = await send('OINP', { resend: true });
  assert.match(r.html, /Here is your Client Portal link again\. From the portal you can continue your questionnaire,/);
  assert.match(r.html, /From the portal you can complete your questionnaire, upload requested documents,/);
  assert.ok(!r.html.includes('OneDrive'));
});

test('stage pop-up: DCS line for H & C says the team emails the folder link + checklist; others unchanged', () => {
  const T = stageSvc.TEXTS;
  const dcs = { index: 1, label: 'Document Collection Started' };
  const facts = (o) => ({ current: { index: 0, label: 'Pre-Onboarding' }, locked: false, paid: true, onboarded: false, stageStart: '', signatures: { state: 'complete', missing: [] }, held: false, ...o });
  const fx = (o) => stageSvc.effectsOf(dcs, facts(o), { backward: false, locks: false, unlocks: false });
  assert.deepEqual(fx({}), [T.dcsEmail]);
  assert.deepEqual(fx({ caseType: 'OINP' }), [T.dcsEmail]);
  assert.deepEqual(fx({ caseType: 'H & C' }), [T.dcsEmailOutside]);
  assert.match(T.dcsEmailOutside, /OneDrive folder link/);
  assert.ok(stageSvc.isWarnLine(T.dcsEmailOutside), 'it emails the client: a warning line');
  assert.equal(T.dcsEmail, 'The client is emailed “Your case is ready” now, and the document checklist is set up.');
  // factsOf reads the Case Type cell
  const f = stageSvc.factsOf({ column_values: [{ id: 'dropdown_mm0xd1qn', text: 'H & C', value: null }] }, []);
  assert.equal(f.caseType, 'H & C');
});

test('H & C intake email says the portal sentence only once', async () => {
  const m = await send('H & C');
  const html = String(m.html || m.body || m.htmlBody || JSON.stringify(m));
  assert.equal(html.split('You can follow your case in your portal.').length - 1, 1);
});
