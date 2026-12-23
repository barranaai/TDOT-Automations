'use strict';

// H & C, Faran 2026-12-24: the case type has no document checklist and no questionnaire in the
// app. The client portal shows one plain sentence in the Documents card, no questionnaire card
// and no questionnaire / upload nudges. Every other case type renders exactly as before.

const test   = require('node:test');
const assert = require('node:assert/strict');

const svc       = require('../src/services/clientPortalService');
const mondayApi = require('../src/services/mondayApi');
const cockpit   = require('../src/services/caseCockpitService');
const htmlQ     = require('../src/services/htmlQuestionnaireService');
const docSvc    = require('../src/services/documentFormService');
const { clientStage, toClientTimeline, buildPortalPage } = svc;

const SENTENCE = 'Your case team will email you a OneDrive folder link and your document checklist. Please upload your documents to that folder.';

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

function snap(extra) {
  return Object.assign({
    clientName: 'Test Client', caseRef: '2026-HC-001', caseType: 'H & C', caseSubType: null,
    caseStage: 'Document Collection Started', accessToken: 'tok',
    qReadinessPct: 0, qSubmitted: false, qLabel: 'Not Started',
    docCounts: { total: 0, received: 0, reviewed: 0, rework: 0, missing: 0, na: 0, optionalOpen: 0 },
    docItems: [], totalMembers: 2, submittedMembers: 0,
    journey: clientStage('Document Collection Started'),
    timeline: toClientTimeline([{ date: '2026-06-01', title: 'Inquiry received', detail: '', kind: 'lead' }]),
    payments: null,
  }, extra || {});
}

function assertOutside(html) {
  assert.ok(html.includes(SENTENCE), 'the OneDrive sentence is shown');
  assert.ok(!html.includes('% uploaded'), 'no upload %');
  assert.ok(!/\d+ of \d+ ready/.test(html), 'no "X of Y ready" count');
  assert.ok(!html.includes('No documents have been requested yet'), 'no empty-checklist text');
  assert.ok(!html.includes('📝 Questionnaire'), 'no questionnaire card');
  assert.ok(!html.includes('Questionnaire is'), 'no questionnaire pending line');
  assert.ok(!html.includes('Start Questionnaire'), 'no questionnaire button');
  assert.ok(!html.includes('their questionnaire submitted'), 'no family questionnaire nudge');
  assert.ok(!html.includes('family members submitted'), 'no family submitted count');
  assert.ok(!html.includes('<strong>Applicants:</strong>'), 'no applicants-submitted meta');
  assert.ok(!html.includes('data-item='), 'no upload controls');
  assert.ok(!html.includes('class="progress-fill"'), 'no progress bars');
  assert.ok(html.includes('class="journey"'), 'journey stepper stays');
}

test('H & C snapshot flag: client page shows the sentence, no doc %, no questionnaire card', () => {
  const html = buildPortalPage(snap({ docsOutsideApp: true }), { mode: 'client' });
  assertOutside(html);
  assert.ok(html.includes('Nothing pending right now'), 'pending falls back to the nothing-pending line');
});

test('H & C: stray old checklist rows (rework / received) still show no counts or upload rows', () => {
  const html = buildPortalPage(snap({
    docsOutsideApp: true,
    docCounts: { total: 2, received: 1, reviewed: 0, rework: 1, missing: 0, na: 0, optionalOpen: 0 },
    docItems: [
      { id: '9', name: 'Passport', status: 'Rework Required', category: 'Identity', applicantType: 'Principal Applicant', reviewNotes: 'blurry' },
      { id: '10', name: 'Photo', status: 'Received', category: 'Identity', applicantType: 'Principal Applicant' },
    ],
  }), { mode: 'client' });
  assertOutside(html);
  assert.ok(!html.includes('re-upload'), 'no rework nudge');
});

test('H & C: staff view also drops the questionnaire card and doc counts', () => {
  const html = buildPortalPage(snap({ docsOutsideApp: true }), { mode: 'staff', staffName: 'Staff' });
  assertOutside(html);
  assert.ok(!html.includes('Open Document Review'), 'no review button for an untracked checklist');
  assert.ok(html.includes('Client access'), 'the staff resend card stays');
});

test('normal case type: page unchanged (questionnaire card, doc %, no OneDrive sentence)', () => {
  const s = snap({ caseType: 'Study Permit', qReadinessPct: 40, qLabel: 'In Progress', totalMembers: 2, submittedMembers: 1,
    docCounts: { total: 0, received: 0, reviewed: 0, rework: 0, missing: 0, na: 0, optionalOpen: 0 } });
  for (const flag of [undefined, false]) {
    const html = buildPortalPage(Object.assign({}, s, { docsOutsideApp: flag }), { mode: 'client' });
    assert.ok(!html.includes(SENTENCE));
    assert.ok(html.includes('📝 Questionnaire'));
    assert.ok(html.includes('Questionnaire is 40% complete'));
    assert.ok(html.includes('0% uploaded'));
    assert.ok(html.includes('No documents have been requested yet'));
    assert.ok(html.includes('<strong>Applicants:</strong>'));
  }
});

async function runSnapshot(caseType) {
  const restore = [
    stub(mondayApi, 'query', async () => ({ items: [{ column_values: [{ id: 'color_mm0x8faa', text: 'Document Collection Started' }] }] })),
    stub(docSvc, 'getCaseSummary', async () => ({ items: [] })),
    stub(htmlQ, 'loadMembers', async () => [{ label: 'Principal Applicant', submittedAt: '' }]),
    stub(htmlQ, 'getMemberStatuses', async ({ members }) => members.map((m) => ({ ...m, hasData: false, completionPct: 0 }))),
    stub(cockpit, 'getLeadExtras', async () => ({ lead: null, payments: null })),
  ];
  try {
    return await svc.getPortalSnapshot({
      caseRef: '2026-HC-001',
      validatedCase: { itemId: '1', clientName: 'Seam Client', caseType, caseSubType: null, accessToken: 'tok' },
    });
  } finally { restore.forEach((r) => r()); }
}

test('getPortalSnapshot sets docsOutsideApp server-side from the case type (helper only)', async () => {
  const hc = await runSnapshot('H & C');
  assert.equal(hc.docsOutsideApp, true);
  assertOutside(buildPortalPage(hc, { mode: 'client' }));
  assert.equal((await runSnapshot('  h & c ')).docsOutsideApp, true, 'trimmed, case-insensitive via isDocsOutsideApp');

  const sp = await runSnapshot('Study Permit');
  assert.equal(sp.docsOutsideApp, false);
  const html = buildPortalPage(sp, { mode: 'client' });
  assert.ok(!html.includes(SENTENCE));
  assert.ok(html.includes('📝 Questionnaire') && html.includes('0% uploaded'));
});

test('H & C: the journey step reads "Your documents", never "questionnaire"; other types unchanged', () => {
  const cs = svc.clientStage;
  const h = cs('Document Collection Started', { docsOutsideApp: true });
  assert.equal(h.label, 'Your documents');
  assert.ok(!h.steps.join(' ').toLowerCase().includes('questionnaire'));
  assert.equal(cs('Document Collection Started').label, 'Your questionnaire & documents');
});
