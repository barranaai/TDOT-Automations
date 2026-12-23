'use strict';

// H & C has no checklist and no questionnaire in the app (H & C, Faran 2026-12-24): the staff case page
// says so on both meters, and the Reminders card names the reason instead of "No checklist rows yet".
// Every other case type is unchanged. Everything is stubbed (no Monday, no OneDrive).

const test   = require('node:test');
const assert = require('node:assert/strict');

const svc = require('../src/services/docReminderService');

const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };

/** The cockpit fan-out stubbed for one case type (as test/caseCockpit.test.js does). */
function overviewStubs(caseType, { formFiles = null, items = [] } = {}) {
  const cockpit     = require('../src/services/caseCockpitService');
  const mondayApi   = require('../src/services/mondayApi');
  const htmlQ       = require('../src/services/htmlQuestionnaireService');
  const docSvc      = require('../src/services/documentFormService');
  const composition = require('../src/services/compositionAdapter');
  const S           = require('../src/services/sponsorOnboardingService');
  return [
    stub(htmlQ, 'validateAccessForStaff', async () => ({ itemId: '4001', clientName: 'Test Client', caseType, caseSubType: null, accessToken: 't', formFiles })),
    stub(mondayApi, 'query', async () => ({ items: [{ column_values: [{ id: 'color_mm0x8faa', text: 'Document Collection Started' }, { id: 'color_mm0x9fnn', text: 'Paid' }, { id: 'text_mm0xw6bp', text: 'client@example.com' }] }] })),
    stub(docSvc, 'getCaseSummary', async () => ({ items })),
    stub(composition, 'readForCase', async () => ({ members: [] })),
    stub(htmlQ, 'loadMembers', async () => []),
    stub(htmlQ, 'getMemberStatuses', async ({ members }) => members),
    stub(cockpit, 'getLeadExtras', async () => ({ lead: null, payments: null })),
    stub(S, 'describe', async () => ({ available: false })),
  ];
}

async function overviewFor(caseType, opts) {
  const cockpit = require('../src/services/caseCockpitService');
  const restore = overviewStubs(caseType, opts);
  try { return await cockpit.getCaseOverview('2026-TEST-001'); } finally { restore.reverse().forEach((r) => r()); }
}

test('getCaseOverview: docsOutsideApp is true for H & C (the helper decides), false for other case types', async () => {
  const hc = await overviewFor('H & C');
  assert.equal(hc.docsOutsideApp, true);
  assert.equal(hc.reminders.available, false);
  assert.equal(hc.reminders.reason, 'docs-outside-app');
  assert.equal(hc.reminders.canSend, false);
  assert.equal(hc.reminders.message, 'Documents for this case type are collected outside the app — no reminders.');

  const other = await overviewFor('Super Visa', { formFiles: { primary: 'f.html' } });
  assert.equal(other.docsOutsideApp, false);
  assert.equal(other.reminders.reason, 'no-rows', 'no rows on another case type: the reason as before');
  assert.match(other.reminders.message, /^No checklist rows yet/);
});

test('getReminderFacts: docsOutsideApp stays off the pop-up read (the held-equal key list)', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const restore = overviewStubs('H & C');
  try {
    const facts = await cockpit.getReminderFacts('2026-TEST-001');
    assert.ok(!('docsOutsideApp' in facts));
  } finally { restore.reverse().forEach((r) => r()); }
});

const OV = (over = {}) => ({
  clientEmail: 'client@example.com', accessToken: 'tok', cmUnavailable: false, group: { id: 'g', title: 'Super Visa' },
  automationLock: 'No', manualOverride: '', caseStage: 'Document Collection Started', paymentStatus: 'Paid', ...over,
});

test('describeForCase: a docsOutsideApp case gives the outside-the-app reason with Send off — even with leftover rows or no email', () => {
  const row = { id: '1', name: 'Passport', status: 'Missing', category: 'Identity', applicantType: 'Principal Applicant', applicantLabel: 'Principal Applicant', optional: false };
  for (const extra of [{ items: [] }, { items: [row] }, { items: [], overview: OV({ docsOutsideApp: true, clientEmail: '' }) }]) {
    const r = svc.describeForCase({ overview: OV({ docsOutsideApp: true }), notes: [], ...extra });
    assert.equal(r.available, false);
    assert.equal(r.canSend, false);
    assert.equal(r.reason, 'docs-outside-app');
    assert.equal(r.message, 'Documents for this case type are collected outside the app — no reminders.');
  }
  // the CM-read failure still wins (the facts above could be stale)
  assert.equal(svc.describeForCase({ overview: OV({ docsOutsideApp: true, cmUnavailable: true }), items: [], notes: [] }).reason, 'cm-unavailable');
  // other case types: as before
  assert.equal(svc.describeForCase({ overview: OV(), items: [], notes: [] }).reason, 'no-rows');
  assert.equal(svc.describeForCase({ overview: OV({ docsOutsideApp: false }), items: [row], notes: [] }).available, true);
});

test('adminCase page: both meters say "not tracked" for a docsOutsideApp case, behind the flag only', () => {
  const { buildCockpitHTML } = require('../src/routes/adminCase');
  const html = buildCockpitHTML('2026-TEST-001');
  assert.ok(html.includes("if (d.docsOutsideApp) {"));
  assert.ok(html.includes("'Not tracked in the app (documents via OneDrive)'"));
  assert.ok(html.includes("'No questionnaire for this case type'"));
  // the inline script still parses
  const vm = require('vm');
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m, n = 0;
  while ((m = re.exec(html))) { if (m[1].trim()) { new vm.Script(m[1]); n++; } }
  assert.ok(n >= 1);
});
