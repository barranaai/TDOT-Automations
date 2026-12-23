'use strict';

const test   = require('node:test');
const assert = require('node:assert/strict');

const { buildTimeline, summariseDocuments, pickLeadFields } = require('../src/services/caseCockpitService');

// ─── buildTimeline ────────────────────────────────────────────────────────────

test('buildTimeline: assembles the full journey in chronological order', () => {
  const ev = buildTimeline({
    lead: {
      createdAt: '2026-06-01T10:00:00Z', inviteSentAt: '2026-06-02',
      bookedSlot: '2026-06-10 15:00', meetingType: 'Virtual',
      consultationHeld: '2026-06-10', assignedConsultant: 'Shermin Teymouri Mofrad',
      consultAgreementSent: '2026-06-05', consultAgreementSigned: '2026-06-06',
      retainerSent: '2026-06-12', retainerSigned: '2026-06-15', retainerPaid: '2026-06-16',
    },
    milestones: [
      { index: 0, label: 'Milestone 1', requestedAt: '2026-06-15T18:00:00Z', paidAt: '2026-06-16', reference: 'CA1ETRF' },
      { index: 1, label: 'Milestone 2', requestedAt: '', paidAt: '' },
    ],
    qMembers: [ { key: 'primary', label: 'Principal Applicant', submittedAt: '2026-06-20T12:00:00Z' }, { key: 'spouse', label: 'Spouse' } ],
    docItems: [ { name: 'Passport', lastUpload: '2026-06-18', applicantType: 'Principal Applicant' }, { name: 'IELTS', lastUpload: '' } ],
  });

  const titles = ev.map((e) => e.title);
  assert.deepEqual(titles, [
    'Inquiry received',                            // Jun 1
    'Booking invite sent',                         // Jun 2
    'Consultation agreement sent',                 // Jun 5
    'Consultation agreement signed',               // Jun 6
    'Consultation scheduled',                      // Jun 10 15:00
    'Consultation held',                           // Jun 10 (date-only → end of day, after the slot)
    'Retainer agreement sent',                     // Jun 12
    'e-Transfer requested — Milestone 1',          // Jun 15 18:00Z
    'Retainer signed — case opened',               // Jun 15 (date-only → end of day)
    'First retainer payment recorded',             // Jun 16 (insertion order on tie)
    'Paid — Milestone 1',                          // Jun 16
    'Document received — Passport',                // Jun 18
    'Questionnaire submitted — Principal Applicant', // Jun 20
  ]);
  // dateless sources are skipped: milestone 2, spouse questionnaire, IELTS doc
  assert.ok(!titles.some((t) => t.includes('Milestone 2') || t.includes('Spouse') || t.includes('IELTS')));
});

test('buildTimeline: same-day ordering works across "YYYY-MM-DD HH:mm" and ISO formats', () => {
  const ev = buildTimeline({
    lead: { createdAt: '2026-06-10T09:00:00Z', bookedSlot: '2026-06-10 15:00' },
  });
  assert.deepEqual(ev.map((e) => e.title), ['Inquiry received', 'Consultation scheduled']);
});

test('buildTimeline: no lead → events still assemble from the other sources', () => {
  const ev = buildTimeline({
    lead: null,
    docItems: [ { name: 'Passport', lastUpload: '2026-06-18', applicantType: 'Spouse' } ],
    qMembers: [ { key: 'primary', label: 'PA', submittedAt: '2026-06-20' } ],
  });
  assert.equal(ev.length, 2);
  assert.equal(ev[0].title, 'Document received — Passport');
  assert.equal(ev[0].detail, 'Spouse');
});

test('buildTimeline: empty input → empty timeline', () => {
  assert.deepEqual(buildTimeline({}), []);
});

// ─── summariseDocuments: inline-action fields pass through ────────────────────

test('summariseDocuments: byCategory items carry id / lastUpload / reviewNotes for inline actions', () => {
  const out = summariseDocuments([
    { id: '111', name: 'Passport', status: 'Received', category: 'Identity', applicantType: 'Principal Applicant', lastUpload: '2026-06-18', reviewNotes: '' },
    { id: '222', name: 'Bank letter', status: 'Rework Required', category: 'Financial', applicantType: 'Principal Applicant', reviewNotes: 'Statement must show 6 months' },
  ]);
  const identity = out.byCategory.find((c) => c.category === 'Identity');
  assert.equal(identity.items[0].id, '111');
  assert.equal(identity.items[0].lastUpload, '2026-06-18');
  const fin = out.byCategory.find((c) => c.category === 'Financial');
  assert.equal(fin.items[0].reviewNotes, 'Statement must show 6 months');
  assert.equal(out.counts.received, 1);
  assert.equal(out.counts.rework, 1);
});

// ─── The sponsor / inviter card (overview.sponsor) ────────────────────────────
// describeFromInputs is the pure half of sponsorOnboardingService.describe —
// what the cockpit renders for the '🤝 Sponsor / inviter' card.

const S = require('../src/services/sponsorOnboardingService');
const SP_LEAD = (over = {}) => ({ id: '9001', fullName: 'Aisha Khan', clientMasterItemId: '4001', inviterName: 'Faheem Khan', inviterEmail: 'faheem@example.com', retainerSigned: '2026-09-01', retainerPaid: '2026-09-02', ...over });
const SP_BASE = { caseType: 'SOWP', caseSubType: 'Outland (Spouse or Child)', clientEmail: 'aisha@example.com', caseStage: 'Document Collection Started', paymentStatus: 'Paid', composition: { members: [] }, qMembers: [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant' }], now: Date.parse('2026-09-24T15:00:00Z') };

test('sponsor card: a shared case (two client records) fails closed — nothing to send to', () => {
  const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD(), SP_LEAD({ id: '9002' })] });
  assert.equal(r.available, true);
  assert.equal(r.status, 'none');
  assert.equal(r.reason, 'shared-case');
  assert.equal(r.canSend, false);
  assert.equal(r.sendBlockedReason, 'shared-case');
  assert.equal(r.claimantCount, 2);
});

test('sponsor card: single claimant + marker sent → ok, emailed, resend allowed, section label = the sponsor', () => {
  const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD()], marker: { status: 'sent', sentAt: '2026-09-12T18:03:00Z', sendCount: 1 } });
  assert.equal(r.status, 'ok');
  assert.equal(r.name, 'Faheem Khan');
  assert.equal(r.roleLabel, 'Worker Spouse');
  assert.equal(r.docCount, 5);
  assert.equal(r.sectionMode, 'section');
  assert.equal(r.sectionLabel, 'Faheem Khan');
  assert.equal(r.emailedAt, '2026-09-12T18:03:00Z');
  assert.equal(r.sentCount, 1);
  assert.equal(r.canSend, true);
  assert.equal(r.sendBlockedReason, null);
});

test('sponsor card: before Document Collection the button cannot send (not-started)', () => {
  const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD()], caseStage: 'Retainer Signed' });
  assert.equal(r.status, 'ok');
  assert.equal(r.canSend, false);
  assert.equal(r.sendBlockedReason, 'not-started');
  assert.equal(r.emailedAt, null);
});

test('sponsor card: a marker read failure disables the button rather than guessing', () => {
  const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD()], markerUnavailable: true });
  assert.equal(r.markerUnavailable, true);
  assert.equal(r.canSend, false);
  assert.equal(r.sendBlockedReason, 'marker-unavailable');
});

test('sponsor card: a CEC case has no sponsor role → not-applicable (the card is hidden)', () => {
  const r = S.describeFromInputs({ ...SP_BASE, caseType: 'Canadian Experience Class (EE after ITA)', caseSubType: 'CEC Single Applicant', claimants: [SP_LEAD()] });
  assert.equal(r.status, 'none');
  assert.equal(r.reason, 'not-applicable');
});

test('sponsor card: the masked address never carries the local part', () => {
  for (const email of ['faheem@example.com', 'fk@example.com', 'faheem.khan+sowp@sub.example.co.uk']) {
    const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD({ inviterEmail: email })] });
    assert.equal(r.status, 'ok');
    assert.ok(!r.emailMasked.includes(email.split('@')[0]), `${email} → ${r.emailMasked}`);
    assert.ok(r.emailMasked.includes('@'), 'still recognisably an address');
  }
});

/** The cockpit fan-out, fully stubbed (no Monday, no OneDrive). */
function cockpitStubs({ sponsorDescribe } = {}) {
  const cockpit     = require('../src/services/caseCockpitService');
  const mondayApi   = require('../src/services/mondayApi');
  const htmlQ       = require('../src/services/htmlQuestionnaireService');
  const docSvc      = require('../src/services/documentFormService');
  const composition = require('../src/services/compositionAdapter');
  const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
  return [
    stub(htmlQ, 'validateAccessForStaff', async () => ({ itemId: '4001', clientName: 'Aisha Khan', caseType: 'SOWP', caseSubType: 'Outland (Spouse or Child)', accessToken: 't', formFiles: { primary: 'f.html' } })),
    stub(mondayApi, 'query', async () => ({ items: [{ column_values: [{ id: 'color_mm0x8faa', text: 'Document Collection Started' }, { id: 'color_mm0x9fnn', text: 'Paid' }, { id: 'text_mm0xw6bp', text: 'aisha@example.com' }] }] })),
    stub(docSvc, 'getCaseSummary', async () => ({ items: [] })),
    stub(composition, 'readForCase', async () => ({ members: [] })),
    stub(htmlQ, 'loadMembers', async () => [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '' }]),
    stub(htmlQ, 'getMemberStatuses', async ({ members }) => members.map((m) => ({ ...m, status: 'In Progress', hasData: true, completionPct: 40 }))),
    stub(cockpit, 'getLeadExtras', async () => ({ lead: null, payments: null })),
    stub(S.io, 'findClaimants', async () => [SP_LEAD()]),
    stub(S.io, 'readMarker', async () => null),
    ...(sponsorDescribe ? [stub(S, 'describe', sponsorDescribe)] : []),
  ];
}

const OVERVIEW_KEYS = [
  'caseRef', 'itemId', 'clientName', 'caseType', 'caseSubType',
  'familyAddTypes',   // the member types the case page may add (2026-10-07)
  'accessToken', 'sharedCaseRef', 'cmUnavailable', 'clientEmail', 'manager', 'assignees',
  'paymentStatus', 'caseStage', 'health', 'slaRisk', 'deadline', 'clientDeadline',
  // document reminders (block 2, 2026-11-06): the stored deadline answer, the board group, the lock, Manual Override
  // (the send gate, review 2026-11-07) and the escalation engine's stamp (a preview warning only), and the Reminders card's facts
  'clientDeadlineRaw', 'group', 'automationLock', 'manualOverride', 'escalationLastNotified', 'reminders',
  'qReadinessPct', 'docReadinessPct', 'docReviewedPct', 'portalLink', 'folderLink', 'docsOutsideApp',
  'family', 'questionnaire', 'documents', 'lead', 'payments', 'timeline',
];

test('getCaseOverview: keys unchanged apart from the new sponsor key, which the real describe fills from the case reads', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const restore = cockpitStubs();
  try {
    const o = await cockpit.getCaseOverview('2026-SOWP-017');
    assert.deepEqual(o.familyAddTypes, require('../config/questionnaireFormMap').resolveMemberTypes(o.caseType, o.caseSubType), 'the Family card offers exactly the questionnaire\'s member types for this case');
    const keys = Object.keys(o);
    assert.ok(keys.includes('sponsor'));
    // `client` (Client ID, 2026-11-25): last, and only once the Client Master "Client ID" column is in the config (it is since
    // 2026-11-25). It holds the readable ID and the other cases only — never a token, a folder id or the client account's item id.
    const cidMade = !!require('../src/services/clientIdDisplay').columns().cm;
    assert.deepEqual(keys.filter((k) => k !== 'sponsor'), OVERVIEW_KEYS.concat(cidMade ? ['client'] : []), 'no other key changes (the client portal and the cockpit page read these)');
    if (cidMade) {
      assert.deepEqual(Object.keys(o.client), ['id', 'otherCases', 'otherCasesUnavailable', 'more']);
      assert.ok(o.client.id === '' || /^CL-\d{4}-\d{5,}$/.test(o.client.id));
      assert.ok(!/accessToken|folderId|clientAccountId|text_mm0x6haq|text_mm47y540|text_mm5xmeka/i.test(JSON.stringify(o.client)));
    }
    assert.equal(o.sponsor.available, true);
    assert.equal(o.sponsor.status, 'ok');
    assert.equal(o.sponsor.name, 'Faheem Khan');
    assert.equal(o.sponsor.canSend, true);
    assert.equal(o.sponsor.emailedAt, null);
    assert.ok(!JSON.stringify(o.sponsor).includes('faheem@'), 'the overview never carries the raw sponsor address');
  } finally { restore.reverse().forEach((r) => r()); }
});

test('getCaseOverview: a failed sponsor read hides the card and never fails the page', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const restore = cockpitStubs({ sponsorDescribe: async () => { throw new Error('boom'); } });
  try {
    const o = await cockpit.getCaseOverview('2026-SOWP-017');
    assert.deepEqual(o.sponsor, { available: false });
    assert.equal(o.caseRef, '2026-SOWP-017');
  } finally { restore.reverse().forEach((r) => r()); }
});

test('getCaseOverview: the describe call carries what the marker read and the gates need', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  let seen = null;
  const restore = cockpitStubs({ sponsorDescribe: async (args) => { seen = args; return { available: true, status: 'none', reason: 'no-inviter' }; } });
  try {
    const o = await cockpit.getCaseOverview('2026-SOWP-017');
    assert.equal(o.sponsor.reason, 'no-inviter');
    assert.equal(seen.itemId, '4001');
    assert.equal(seen.caseRef, '2026-SOWP-017');
    assert.equal(seen.clientName, 'Aisha Khan', 'OneDrive resolves the case folder by client name + case ref');
    assert.equal(seen.caseType, 'SOWP');
    assert.equal(seen.caseSubType, 'Outland (Spouse or Child)');
    assert.equal(seen.clientEmail, 'aisha@example.com');
    assert.equal(seen.cmUnavailable, false);
    assert.equal(seen.caseStage, 'Document Collection Started');
    assert.equal(seen.paymentStatus, 'Paid');
    assert.deepEqual(seen.composition, { members: [] });
    assert.equal(seen.qMembers.length, 1);
  } finally { restore.reverse().forEach((r) => r()); }
});

// ─── pickLeadFields ───────────────────────────────────────────────────────────

test('pickLeadFields: null-safe and maps the cockpit fields', () => {
  assert.equal(pickLeadFields(null), null);
  const f = pickLeadFields({
    id: '77', bookedSlot: '2026-06-10 15:00', meetingType: 'Virtual', meetingLink: 'https://x',
    retainerSigned: '2026-06-15', squareConsultTxnId: 'TX1', assignedConsultant: ' Shafoli Kapur ',
  });
  assert.equal(f.leadId, '77');
  assert.equal(f.meetingLink, 'https://x');
  assert.equal(f.retainerSigned, '2026-06-15');
  assert.equal(f.consultPaid, true);
  assert.equal(f.assignedConsultant, 'Shafoli Kapur');
});

test('sponsor card: the sponsor replaced after a send is NOT emailed — the card names whom the earlier email went to, and a first send needs Paid + Document Collection', () => {
  const sentToFaheem = { status: 'sent', sentAt: '2026-09-12T18:03:00Z', sendCount: 1, sponsor: { name: 'Faheem Khan', emailMasked: 'f***@example.com', emailKey: S.emailKeyOf('faheem@example.com') } };
  const r = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD({ inviterName: 'Rahim Ali', inviterEmail: 'rahim@example.com' })], marker: sentToFaheem });
  assert.equal(r.status, 'ok'); assert.equal(r.name, 'Rahim Ali');
  assert.equal(r.emailedAt, null); assert.equal(r.sentCount, 0); assert.equal(r.lastError, null);
  assert.equal(r.replacedFrom, 'f***@example.com');
  assert.equal(r.canSend, true);
  const early = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD({ inviterName: 'Rahim Ali', inviterEmail: 'rahim@example.com' })], marker: sentToFaheem, caseStage: 'Retainer Signed' });
  assert.equal(early.canSend, false); assert.equal(early.sendBlockedReason, 'not-started');
  const same = S.describeFromInputs({ ...SP_BASE, claimants: [SP_LEAD()], marker: sentToFaheem });
  assert.equal(same.replacedFrom, null); assert.equal(same.emailedAt, '2026-09-12T18:03:00Z'); assert.equal(same.sentCount, 1);
  assert.ok(!JSON.stringify(r).includes('faheem@') && !JSON.stringify(r).includes('rahim@'));
});


// ─── Document reminders (block 2, 2026-11-06): the overview facts + the case page's card ───

const vm = require('vm');
const { parseHtml } = require('./helpers/fakeDom');
const docRem = require('../src/services/docReminderService');
const T_REM = Date.parse('2026-11-07T15:14:00Z');   // 7 Nov 2026, 10:14 am Toronto

/** The cockpit fan-out with the Client Master read answering group + columns + notes (the one read the card uses). */
function reminderStubs({ cmFail = false, docsFail = false, updates = [], items = [{ id: '1', name: 'Passport', status: 'Missing', category: 'Identity', applicantType: 'Principal Applicant', applicantLabel: 'Principal Applicant', optional: false }], lock = 'No', override = '', stage = 'Document Collection Started', payment = 'Paid', group = { id: 'group_sv', title: 'Super Visa' },
  qMembers = null, membersFail = false, qFail = false, qDoneText = '', access = {} } = {}) {
  const cockpit     = require('../src/services/caseCockpitService');
  const mondayApi   = require('../src/services/mondayApi');
  const htmlQ       = require('../src/services/htmlQuestionnaireService');
  const docSvc      = require('../src/services/documentFormService');
  const composition = require('../src/services/compositionAdapter');
  const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
  return [
    stub(htmlQ, 'validateAccessForStaff', async () => ({ itemId: '4001', clientName: 'Aisha Khan', caseType: 'Super Visa', caseSubType: 'Parent', accessToken: 'tok-1', formFiles: { primary: 'f.html' }, ...access })),
    stub(mondayApi, 'query', async (q) => {
      if (cmFail) throw new Error('monday down');
      assert.match(q, /items\(ids: \[\$itemId\], limit: 1\)/, 'the Client Master read carries an explicit limit');
      assert.match(q, /"color_mm0x975e"/, 'Manual Override rides on the same read (the send gate, review 2026-11-07)');
      assert.match(q, /updates\(limit: 100\) \{ id created_at text_body body \}/, "the newest 100 notes (Monday's maximum) ride on the same read — review 2026-11-07 [2]/[16]/[24]");
      return { items: [{ group, updates, column_values: [
        { id: 'color_mm0x8faa', text: stage }, { id: 'color_mm0x9fnn', text: payment }, { id: 'text_mm0xw6bp', text: 'aisha@example.com' },
        { id: 'color_mm6w7cdd', text: 'Deadline', value: '{"index":1}' }, { id: 'date_mm33sj6t', text: '2026-12-16' }, { id: 'color_mm0x3x1x', text: lock }, { id: 'color_mm0x975e', text: override }, { id: 'date_mm1gqbd', text: '2026-11-06' },
        { id: 'color_mm0x9s08', text: qDoneText },
      ] }] };
    }),
    stub(docSvc, 'getCaseSummary', async () => { if (docsFail) throw new Error('monday timeout'); return { items }; }),
    stub(composition, 'readForCase', async () => ({ members: [] })),
    stub(htmlQ, 'loadMembers', async () => { if (membersFail) { const e = new Error('graph timeout'); e.transient = true; throw e; } return qMembers ? qMembers.map(({ status, hasData, completionPct, ...m }) => m) : [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '' }]; }),
    stub(htmlQ, 'getMemberStatuses', async ({ members }) => { if (qFail) { const e = new Error('graph 503'); e.transient = true; throw e; } return qMembers || members.map((m) => ({ ...m, status: 'In Progress', hasData: true, completionPct: 40 })); }),
    stub(cockpit, 'getLeadExtras', async () => ({ lead: null, payments: null })),
    stub(S, 'describe', async () => ({ available: false })),
  ];
}

test('getCaseOverview: the reminders card facts come from the SAME Client Master read (group, lock, escalation date, the newest notes) — the Sent line, the stored deadline, no second read', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const claim = docRem.claimNote({ level: 1, to: 'a***@example.com', actor: 'Mahesh Sharma', count: 3, now: T_REM - 4 * 86400e3 });
  const restore = reminderStubs({ updates: [{ id: '77', created_at: new Date(T_REM - 4 * 86400e3).toISOString(), text_body: claim.replace(/<[^>]*>/g, ''), body: claim }] });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.deepEqual(o.clientDeadlineRaw, { type: 'Deadline', actualDeadline: '2026-12-16', promisedSubmissionDate: '' });
    assert.deepEqual(o.group, { id: 'group_sv', title: 'Super Visa' });
    assert.equal(o.automationLock, 'No');
    assert.equal(o.manualOverride, '');
    assert.equal(o.escalationLastNotified, '2026-11-06');
    assert.equal(o.clientDeadline, 'Real deadline Dec 16, 2026', 'the pill is unchanged');
    assert.deepEqual([o.reminders.available, o.reminders.canSend, o.reminders.reason, o.reminders.missingCount], [true, true, '', 1]);
    assert.deepEqual([o.reminders.sent[1].label, o.reminders.sent[1].by, o.reminders.sent[2], o.reminders.auto], ['3 Nov 2026', 'Mahesh Sharma', null, []]);
    assert.equal(o.reminders.recentNotes, 100, 'the card says its facts come from the newest 100 notes (review 2026-11-07 [2]/[16]/[24])');
    assert.ok(!JSON.stringify(o.reminders).includes('aisha@'), 'the card facts never carry the client address');
  } finally { restore.reverse().forEach((r) => r()); }
  // the 100th note still counts: a claim behind 99 newer notes is on the Sent line
  const old1 = docRem.claimNote({ level: 2, to: 'a***@example.com', actor: 'Deeksha Sharma', count: 2, now: T_REM - 9 * 86400e3 });
  const filler = Array.from({ length: 99 }, (_, i) => ({ id: String(900 - i), created_at: new Date(T_REM - (i + 1) * 3600e3).toISOString(), text_body: 'Upload ' + i, body: '<p>📎 Upload ' + i + '</p>' }));
  const busy = reminderStubs({ updates: [...filler, { id: '70', created_at: new Date(T_REM - 9 * 86400e3).toISOString(), text_body: old1.replace(/<[^>]*>/g, ''), body: old1 }] });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.deepEqual([o.reminders.sent[2].label, o.reminders.sent[2].by, o.reminders.recentNotes], ['29 Oct 2026', 'Deeksha Sharma', 100]);
  } finally { busy.reverse().forEach((r) => r()); }
  // review [4]: a failed checklist read is named — never "No checklist rows yet" as fact
  const docsDown = reminderStubs({ docsFail: true });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.deepEqual([o.reminders.available, o.reminders.reason, o.reminders.canSend, o.reminders.message], [false, 'docs-unavailable', false, 'The checklist could not be read just now — reload in a moment.']);
    assert.doesNotMatch(o.reminders.message, /No checklist rows/);
    assert.equal(o.cmUnavailable, false, 'the case read itself was fine');
  } finally { docsDown.reverse().forEach((r) => r()); }
  const locked = reminderStubs({ lock: 'Yes', group: { id: 'group_mm3b9tap', title: 'Cancel / Did not retained' } });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.deepEqual([o.reminders.available, o.reminders.canSend], [true, false]);
    assert.match(o.reminders.blocked, /not a live case/, 'the group refusal is named first');
  } finally { locked.reverse().forEach((r) => r()); }
  const noRows = reminderStubs({ items: [] });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.deepEqual([o.reminders.available, o.reminders.reason], [false, 'no-rows']);
  } finally { noRows.reverse().forEach((r) => r()); }
  // plan §3b conditions 2–4 (review 2026-11-07): not Paid, not at Document Collection, Manual Override = Yes → the card shows the line, the buttons are off
  for (const [over, re] of [[{ payment: 'Unpaid' }, /Payment Status is Unpaid, not Paid/], [{ stage: 'Internal Review' }, /at Internal Review, not Document Collection/], [{ override: 'Yes' }, /Manual Override is on/]]) {
    const r = reminderStubs(over);
    try {
      const o = await cockpit.getCaseOverview('2026-SV-021');
      assert.deepEqual([o.reminders.available, o.reminders.canSend], [true, false], JSON.stringify(over));
      assert.match(o.reminders.blocked, re);
      if (over.override) assert.equal(o.manualOverride, 'Yes');
    } finally { r.reverse().forEach((x) => x()); }
  }
});

test('getCaseOverview (Gauri\'s texts, 2026-11-07): the questionnaire facts ride inside overview.questionnaire (completion %, unavailable, the board\'s Done) — the buttons work when only the questionnaire is unfinished, are off only when both are complete, and a blip is named, never a nudge', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const ALL_IN = [{ id: '1', name: 'Passport', status: 'Received', category: 'Identity', applicantType: 'Principal Applicant', applicantLabel: 'Principal Applicant', optional: false }];
  const run = async (opts) => { const r = reminderStubs(opts); try { return await cockpit.getCaseOverview('2026-SV-021'); } finally { r.reverse().forEach((x) => x()); } };
  // documents missing, questionnaire 40 %: the facts the reminders read, no new top-level key
  let o = await run({});
  assert.deepEqual([o.questionnaire.unavailable, o.questionnaire.mondayDone, o.questionnaire.members[0].completionPct], [false, false, 40]);
  assert.deepEqual(o.reminders.questionnaire, { done: false, unavailable: false, notApplicable: false, pct: 40, pending: 1 });
  // every document in, the questionnaire unfinished: the buttons stay
  o = await run({ items: ALL_IN });
  assert.deepEqual([o.reminders.available, o.reminders.canSend, o.reminders.missingCount, o.reminders.reason], [true, true, 0, '']);
  // both complete: the card says so
  const SUBMITTED = [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '2026-11-01T15:00:00Z', status: 'Submitted', hasData: true, completionPct: 92 }];
  o = await run({ items: ALL_IN, qMembers: SUBMITTED });
  assert.deepEqual([o.reminders.available, o.reminders.reason, o.reminders.message], [false, 'no-rows', 'Every document is in and the questionnaire is complete — there is nothing to remind the client about.']);
  // a legacy case: no submission stamps, the board says Done — complete (the portal's rule)
  o = await run({ items: ALL_IN, qMembers: [{ ...SUBMITTED[0], submittedAt: '', status: 'In Progress', completionPct: 0, hasData: false }], qDoneText: 'Done' });
  assert.equal(o.questionnaire.mondayDone, true);
  assert.deepEqual([o.reminders.available, o.reminders.reason], [false, 'no-rows']);
  // a blip on the member files or the member list: flagged unavailable — the card names it when the documents are all in
  for (const blip of [{ qFail: true }, { membersFail: true }]) {
    o = await run({ items: ALL_IN, ...blip });
    assert.equal(o.questionnaire.unavailable, true, JSON.stringify(blip));
    assert.deepEqual([o.reminders.available, o.reminders.reason, o.reminders.canSend], [false, 'q-unavailable', false], JSON.stringify(blip));
    assert.match(o.reminders.message, /questionnaire progress could not be read just now — reload in a moment/);
    // with documents missing the buttons stay (the email will leave the questionnaire out — the preview says so)
    const withDocs = await run(blip);
    assert.deepEqual([withDocs.reminders.available, withDocs.reminders.canSend, withDocs.reminders.questionnaire.unavailable], [true, true, true], JSON.stringify(blip));
  }
});

test('getCaseOverview (review r1 of Gauri\'s texts): a case type with no questionnaire form is "not applicable" (no block, buttons off once the documents are in); a spousal F10 case is judged on the principal alone; hasAdditionalData rides along', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const ALL_IN = [{ id: '1', name: 'Passport', status: 'Received', category: 'Identity', applicantType: 'Principal Applicant', applicantLabel: 'Principal Applicant', optional: false }];
  const run = async (opts) => { const r = reminderStubs(opts); try { return await cockpit.getCaseOverview('2026-SV-021'); } finally { r.reverse().forEach((x) => x()); } };
  // [0] no form (CEC): the default primary member is built, but nothing is chased
  const noForm = { access: { caseType: 'CEC', caseSubType: '', formFiles: null }, qMembers: [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '', status: 'Not Started', hasData: false, completionPct: 0 }] };
  let o = await run({ ...noForm, items: ALL_IN });
  assert.equal(o.questionnaire.notApplicable, true);
  assert.deepEqual([o.reminders.available, o.reminders.reason, o.reminders.message], [false, 'no-rows', 'Every document is in, and this case type has no questionnaire — there is nothing to remind the client about.']);
  o = await run(noForm);
  assert.deepEqual([o.reminders.available, o.reminders.canSend, o.reminders.questionnaire.notApplicable, o.reminders.questionnaire.pending, o.reminders.questionnaire.unavailable], [true, true, true, 0, false]);
  assert.equal(docRem.questionnaireFromMembers(o.questionnaire).pending.length, 0, 'no "Your questionnaire — not started yet" line');
  // [1] Inland Spousal Sponsorship (F10 embeds every member): principal submitted, the Sponsor row never had a form of its own
  const f10 = { access: { caseType: 'Inland Spousal Sponsorship', caseSubType: '', formFiles: { primary: 'f10.html' } }, items: ALL_IN, qMembers: [
    { key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '2026-11-01T15:00:00Z', status: 'Submitted', hasData: true, completionPct: 95 },
    { key: 'sponsor', type: 'Sponsor', label: 'Raj Kumar', submittedAt: '', status: 'Not Started', hasData: false, completionPct: 0 }] };
  o = await run(f10);
  assert.equal(o.questionnaire.embedsAllMembers, true);
  assert.equal(o.questionnaire.members.length, 2, 'the page still shows every member (the flag, not a filter)');
  assert.deepEqual([o.reminders.available, o.reminders.message], [false, 'Every document is in and the questionnaire is complete — there is nothing to remind the client about.']);
  // [2] answers only in the second form, 0 % stored: carried through → "started", never "not started yet"
  o = await run({ qMembers: [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '', status: 'In Progress', hasData: false, hasAdditionalData: true, completionPct: 0 }] });
  assert.equal(o.questionnaire.members[0].hasAdditionalData, true);
  assert.equal(docRem.questionnaireFromMembers(o.questionnaire).pending[0].line, 'Your questionnaire — started, not submitted yet');
  o = await run({ qFail: true });
  assert.equal(o.questionnaire.members[0].hasAdditionalData, false, 'the degraded branch sets it too');
});

test('getCaseOverview: a failed Client Master read hides the Reminders card with its reason (no fabricated card) and blanks the gate facts', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const restore = reminderStubs({ cmFail: true });
  try {
    const o = await cockpit.getCaseOverview('2026-SV-021');
    assert.equal(o.cmUnavailable, true);
    assert.deepEqual([o.reminders.available, o.reminders.reason, o.reminders.canSend], [false, 'cm-unavailable', false]);
    assert.match(o.reminders.message, /temporarily unavailable/);
    assert.deepEqual([o.group, o.automationLock, o.manualOverride, o.escalationLastNotified], [{ id: '', title: '' }, '', '', '']);
  } finally { restore.reverse().forEach((r) => r()); }
});

// ── the page: the card in both tabs, the inline-JS rules, the emitted script ──

const PAGE_REF = '2026-SV-021';
function pageJs() {
  const html = require('../src/routes/adminCase').buildCockpitHTML(PAGE_REF);
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);   // every emitted script parses
  const js = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  return { html, js };
}

test('case page: the Reminders card markup sits under the Document readiness meter (Overview) and above the review card (Documents); render() draws it; phone CSS stacks the buttons and makes the dialog a full-screen sheet', () => {
  const { html, js } = pageJs();
  const ov = html.indexOf('id="panel-overview"'), meters = html.indexOf('id="d-sub"', ov), remOv = html.indexOf('id="rem-ov"'), famCard = html.indexOf('👪 Family on this case');
  assert.ok(ov < meters && meters < remOv && remOv < famCard, 'Overview: meters → Reminders card → the family card');
  const docs = html.indexOf('id="panel-documents"'), remDoc = html.indexOf('id="rem-doc"'), review = html.indexOf('📂 Document review');
  assert.ok(docs < remDoc && remDoc < review, 'Documents tab: the card before the review card');
  assert.equal((html.match(/class="card rem-card"/g) || []).length, 2);
  assert.match(html, /<div class="card rem-card" id="rem-ov" style="display:none"><\/div>/, 'hidden until the server reports the facts');
  // review round 2 [8]: the message slot is a static sibling of each card (like #doc-act-msg), never part of the redrawn card
  assert.match(html, /<div class="card rem-card" id="rem-ov" style="display:none"><\/div>\n\s+<div class="act-msg rem-msg" id="rem-msg-ov"><\/div>/);
  assert.match(html, /<div class="card rem-card" id="rem-doc" style="display:none"><\/div>\n\s+<div class="act-msg rem-msg" id="rem-msg-doc"><\/div>/);
  assert.equal((html.match(/class="act-msg rem-msg"/g) || []).length, 2);
  assert.match(js, /renderSponsor\(d\.sponsor, d\.cmUnavailable\);\n  \/\/ Document reminders card \(block 2\)[^\n]*\n  renderReminders\(d\.reminders\);/, 'render() draws the card right after the sponsor card');
  assert.match(html, /@media \(max-width: 600px\) \{\n\s+\.rem-btns \.sbtn \{ width:100%; justify-content:center; font-size:16px; min-height:44px; \}/, 'phones: full-width 16px / 44px buttons');
  assert.match(html, /\.tdlg\.rem-dlg \{ max-width:none; width:100%; height:100%; max-height:100vh; max-height:100dvh; border-radius:0; \}/, 'phones: a full-screen sheet');
  assert.match(html, /textarea\.rem-in \{ resize:vertical; min-height:150px;/);
  // the inline-JS rules on the whole reminders block (template-literal traps)
  const a = js.indexOf('// ── Document reminders (block 2'), b = js.indexOf('function loadCase()');
  assert.ok(a > 0 && b > a, 'the block is emitted before loadCase');
  const block = js.slice(a, b);
  assert.ok(!block.includes('`'), 'no backtick inside the reminders block');
  assert.ok(!block.includes('${'), 'no ${ inside the reminders block');
  assert.ok(!block.includes('\\'), 'no backslash inside the reminders block (the lost-backslash trap)');
  for (const fn of ['function renderReminders(', 'function remOpen(', 'function remDialog(', 'function remSend(', 'function remFail(']) assert.ok(block.includes(fn), fn);
  assert.ok(block.includes("'/reminder/preview?level='") && block.includes("'/reminder'"), 'the two routes');
  assert.ok(block.includes("tdotDialogNew({ cls: 'rem-dlg', ovClass: 'rem-ov', group: 'rem'"), 'the shared pop-up');
});

/** The email view's answer as the render route gives it (links already switched off server-side). */
const RENDERED = (over = {}) => ({ ok: true, html: '<!DOCTYPE html><html><body><p>Hello Aisha Khan,</p><a data-link-note="switched off in this preview">Open your portal</a></body></html>', subject: 'Documents still needed — 2026-SV-021', warnings: [], problems: [], ...over });

/**
 * The reminders block run in a sandbox: two card slots, a message list, a fake pop-up, scripted fetch answers.
 * The email view's asks (POST …/reminder/render) are kept apart in `renders` and answered by `renderAnswer`
 * (default: a fine email at once), so the preview/send scripts above them read as before. Timers are fake: `tick()`.
 */
function remSandbox({ responses = [], renderAnswer = () => ({ status: 200, body: RENDERED() }) } = {}) {
  const { js } = pageJs();
  const helpers = js.slice(js.indexOf('function escHtml('), js.indexOf('function pctColor('));
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  const cardEl = () => { const c = { style: {}, innerHTML: '', querySelectorAll(sel) { const dom = parseHtml('<body>' + c.innerHTML + '</body>'); return dom.body.querySelectorAll(sel); } }; return c; };
  const cards = [cardEl(), cardEl()];
  const msgs = [{ className: '', textContent: '', innerHTML: '' }, { className: '', textContent: '', innerHTML: '' }];
  const fetches = [], queue = responses.slice(), renders = [], timers = [];
  // the card buttons as document.querySelectorAll('[data-rem-level]') finds them (the pop-up turns them off while it loads / is open)
  const remBtns = [1, 2, 3].map((n) => ({ level: n, disabled: false }));
  let timerId = 0;
  let loads = 0;
  const dialogs = [];
  const ctx = {
    CASE_REF: PAGE_REF, JSON, encodeURIComponent, String, Number, Array, Boolean,
    location: { pathname: '/admin/case/' + PAGE_REF, search: '' },
    document: { querySelectorAll: (sel) => (sel === '.rem-card' ? cards : sel === '.rem-msg' ? msgs : sel === '[data-rem-level]' ? remBtns : []) },
    peekKey: () => '', loadCase: () => { loads++; },
    tdotDialogNew(opts) {
      const els = {};
      const el = (id) => els[id] || (els[id] = { id, value: '', min: '', textContent: '', className: '', innerHTML: '', style: {}, attrs: {}, listeners: {}, onclick: null, oninput: null, focus() { this.focused = true; }, setAttribute(k, v) { this.attrs[k] = String(v); }, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } });
      const c = { opts, openId: 1, closed: [], busy: [], frame: { focusCalls: 0, focus() { this.focusCalls++; } }, box: { innerHTML: '', querySelector: (sel) => el(sel.slice(1)) },
        tryClose(how) { c.close(true, how); }, close(force, how) { c.closed.push(how); if (opts.onClosed) opts.onClosed(how, c.busy.length > 0 && c.busy[c.busy.length - 1] === true); },
        setBusy(on) { c.busy.push(on); }, still(id) { return id === c.openId && !c.closed.length; }, els };
      dialogs.push(c); return c;
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: ++timerId }); return timerId; },
    clearTimeout: (tid) => { const i = timers.findIndex((t) => t.id === tid); if (i >= 0) timers.splice(i, 1); },
    fetch: (url, opts) => {
      if (/\/reminder\/render$/.test(url)) {
        renders.push([url, opts && opts.method, JSON.parse(opts.body), opts.headers]);
        const a = renderAnswer(renders.length, JSON.parse(opts.body));
        if (a === 'network') return Promise.reject(new TypeError('Failed to fetch'));
        const p = Promise.resolve({ ok: a.status < 300, status: a.status, json: () => Promise.resolve(a.body) });
        return a.gate ? a.gate.then(() => p) : p;
      }
      fetches.push([url, (opts && opts.method) || 'GET', opts && opts.body ? JSON.parse(opts.body) : null]);
      const next = queue.shift();
      if (!next) return Promise.reject(new Error('no scripted answer'));
      if (next === 'network') return Promise.reject(new TypeError('Failed to fetch'));
      const answer = Promise.resolve({ ok: next.status < 300, status: next.status, json: () => Promise.resolve(next.body) });
      return next.gate ? next.gate.then(() => answer) : answer;   // gate: the answer is held back until the test lets it go
    },
  };
  vm.createContext(ctx);
  vm.runInContext(helpers + '\n' + block, ctx);
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
  const tick = () => { const due = timers.splice(0); due.forEach((t) => t.fn()); return due.map((t) => t.ms); };
  return { ctx, cards, msgs, fetches, renders, timers, tick, dialogs, remBtns, loads: () => loads, flush, buttons: (i = 0) => cards[i].querySelectorAll('[data-rem-level]') };
}
const FACTS = (over = {}) => ({ available: true, reason: '', message: '', canSend: true, blocked: '', recentNotes: 100, missingCount: 4, sent: { 1: { day: '2026-11-03', label: '3 Nov 2026', by: 'Mahesh Sharma', at: '', lastDay: '' }, 2: null, 3: null }, auto: [{ day: '2026-11-06', label: '6 Nov 2026' }], autoLast: { day: '2026-11-06', label: '6 Nov 2026' }, autoCount: 1, failures: [], lastFailed: false, ...over });
const PREVIEW = (over = {}) => ({ ok: true, level: 1, to: 'a***@example.com', subject: 'Documents still needed — 2026-SV-021', body: 'Dear Aisha Khan,\n\n{MissingList}\n\n{PortalLink}', tokensLeft: ['{MissingList}', '{PortalLink}'],
  missing: { groups: [{ member: 'Principal Applicant', categories: [{ category: 'Identity', items: [{ name: 'Passport <all pages>', instruction: 'Colour scan & all pages.' }] }] }], count: 1 }, missingList: '  - Passport', missingCount: 1,
  deadlineLine: 'Deadline 16 Dec 2026', lastDay: '', minLastDay: '2026-11-07', warnings: ['Reminder 1 already went on 3 Nov 2026 (Mahesh Sharma)'], template: { name: 'Reminder 1', source: 'default' }, history: {}, ...over });

test('case page (sandbox): renderReminders draws the three buttons and the Sent line into BOTH slots, disables them when blocked, hides with the reason, and never redraws over an open dialog', async () => {
  const s = remSandbox();
  s.ctx.renderReminders(FACTS());
  for (const i of [0, 1]) {
    assert.equal(s.cards[i].style.display, 'block');
    const btns = s.buttons(i);
    assert.deepEqual(btns.map((b) => [b.getAttribute('data-rem-level'), b.textContent.trim(), b.hasAttribute('disabled')]), [['1', 'Send reminder 1 · friendly', false], ['2', 'Send reminder 2 · firm', false], ['3', 'Send final reminder', false]]);
    assert.match(s.cards[i].innerHTML, /Sent \(recent notes\): 1st 3 Nov 2026 \(Mahesh Sharma\) · 2nd — · Final — · Auto: last 6 Nov 2026 \(1 so far\)</);
    assert.match(s.cards[i].innerHTML, /The app lists the missing documents and, separately, who has not finished the questionnaire/);
    assert.match(s.cards[i].innerHTML, /the Sent line reads the newest 100 notes, so an older send may be further down the notes\.<\/div>/, 'the card says where its facts come from (review [2]/[16]/[24])');
    assert.doesNotMatch(s.cards[i].innerHTML, /rem-msg/, 'the message slot is NOT part of the card — it sits beside it, so the reload after a send cannot wipe the message (review round 2 [8])');
  }
  s.ctx.renderReminders(FACTS({ canSend: false, blocked: 'Automation Lock is on for this case — reminders are off until it is cleared in Monday.' }));
  assert.ok(s.buttons(0).every((b) => b.hasAttribute('disabled')));
  assert.match(s.cards[0].innerHTML, /<div class="rem-blocked">Automation Lock is on/);
  // plan §3b conditions 2–4 (review 2026-11-07 [1]/[5]/[11]): the same line and off buttons for Manual Override, the stage and Paid
  for (const blocked of ['Manual Override is on for this case — reminders are off until it is cleared in Monday.', 'This case is at Internal Review, not Document Collection — reminders are for cases collecting documents.', 'Payment Status is Unpaid, not Paid — no reminder until the case is paid.']) {
    s.ctx.renderReminders(FACTS({ canSend: false, blocked }));
    assert.ok(s.buttons(0).every((b) => b.hasAttribute('disabled')), blocked);
    assert.ok(s.cards[1].innerHTML.includes('<div class="rem-blocked">' + blocked + '</div>'), blocked);
  }
  // the automatic days: the newest + the count, never the whole list (review [29]); none = "—"; 0 recentNotes = the plain "Sent:" label
  s.ctx.renderReminders(FACTS({ auto: [], autoLast: { day: '2026-11-20', label: '20 Nov 2026' }, autoCount: 14, recentNotes: 0 }));
  assert.match(s.cards[0].innerHTML, /<div class="rem-sent">Sent: 1st 3 Nov 2026 \(Mahesh Sharma\) · 2nd — · Final — · Auto: last 20 Nov 2026 \(14 so far\)<\/div>/);
  assert.doesNotMatch(s.cards[0].innerHTML, /recent notes|newest 100/);
  s.ctx.renderReminders(FACTS({ sent: { 1: null, 2: null, 3: { day: '2026-11-07', label: '7 Nov 2026', by: 'Deeksha Sharma', at: '', lastDay: '14 Nov 2026' } }, auto: [], autoLast: null, autoCount: 0, lastFailed: true, failures: [{ day: '2026-11-07', label: '7 Nov 2026', reason: 'x', at: '' }] }));
  assert.match(s.cards[1].innerHTML, /Sent \(recent notes\): 1st — · 2nd — · Final 7 Nov 2026 \(Deeksha Sharma\), last day 14 Nov 2026 · Auto: —/);
  assert.match(s.cards[1].innerHTML, /<div class="rem-fail">Last attempt did not go out \(7 Nov 2026\)/);
  s.ctx.renderReminders({ available: false, reason: 'no-token', message: 'No access code on the case <x>', canSend: false });
  assert.equal(s.buttons(0).length, 0);
  assert.match(s.cards[0].innerHTML, /<div class="muted">No access code on the case &lt;x&gt;<\/div>/, 'the reason, escaped, no buttons');
  s.ctx.renderReminders(null);
  assert.equal(s.cards[0].style.display, 'none');
  // an open dialog: a reload keeps the card as it is; the facts are kept and drawn when it closes
  s.ctx.renderReminders(FACTS());
  const before = s.cards[0].innerHTML;
  s.ctx.REM_OPEN = true;
  s.ctx.renderReminders(FACTS({ sent: { 1: null, 2: null, 3: null }, auto: [], autoLast: null, autoCount: 0 }));
  assert.equal(s.cards[0].innerHTML, before, 'no redraw under the dialog');
  s.ctx.REM_OPEN = false;
  s.ctx.renderReminders(s.ctx.REM_LAST);
  assert.match(s.cards[0].innerHTML, /Sent \(recent notes\): 1st — · 2nd — · Final — · Auto: —/);
});

test('case page (sandbox): a click previews first (GET), the dialog carries To / subject / text / extra line / the read-only list / amber warnings, the final adds the last-day box; a 401 preview shows the sign-in link', async () => {
  const SPOUSE = { member: 'Spouse / Common-Law Partner', type: 'Spouse / Common-Law Partner', categories: [{ category: 'Identity', items: [{ name: 'Passport', instruction: '' }] }] };
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }, { status: 200, body: PREVIEW({ level: 3, lastDay: '2026-11-14', warnings: [] }) }, { status: 401, body: { ok: false, error: 'Sign in required', loginUrl: '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard' } },
    { status: 200, body: PREVIEW({ missing: { groups: [SPOUSE], count: 1 }, missingCount: 1 }) },
    { status: 200, body: PREVIEW({ missing: { groups: [{ member: 'Principal Applicant', type: 'Principal Applicant', categories: [{ category: 'Identity', items: [{ name: 'Passport', instruction: '' }] }] }, SPOUSE], count: 2 }, missingCount: 2 }) }] });   // the real server shape (server.js resolveCaseForWrite): its returnTo points at the dashboard
  s.ctx.renderReminders(FACTS());
  // the real page binds onclick on the card's buttons (parsed nodes here are copies) — call remOpen as the binding does
  s.ctx.remOpen(1); await s.flush();
  assert.equal(s.fetches[0][0], '/admin/case-action/2026-SV-021/reminder/preview?level=1');
  assert.equal(s.fetches[0][1], 'GET');
  const d = s.dialogs[0];
  assert.equal(s.ctx.REM_OPEN, true);
  const dom = parseHtml('<body>' + d.box.innerHTML + '</body>').body;
  assert.equal(dom.querySelector('h3').textContent, 'Send reminder 1 · friendly');
  assert.match(d.box.innerHTML, /<span class="k">To<\/span>a\*\*\*@example\.com <span class="muted">· Deadline 16 Dec 2026<\/span>/);
  assert.match(d.box.innerHTML, /<div class="rem-warn">⚠ Reminder 1 already went on 3 Nov 2026 \(Mahesh Sharma\)<\/div>/);
  assert.match(d.box.innerHTML, /<textarea class="rem-in" id="rem-body" rows="8" maxlength="6000">/);
  assert.match(d.box.innerHTML, /the missing documents go where \{MissingList\} is, the unfinished questionnaire where \{QuestionnaireList\} is, the portal link where \{PortalLink\} is<\/span>/);
  assert.doesNotMatch(d.box.innerHTML, /rem-q/, 'no questionnaire facts in the preview: no questionnaire block');
  assert.match(d.box.innerHTML, /<li>Passport &lt;all pages&gt; <span class="muted">— Colour scan &amp; all pages\.<\/span><\/li>/, 'the list is read-only, escaped');
  assert.doesNotMatch(d.box.innerHTML, /rem-lastday/, 'no last-day box on reminder 1');
  assert.doesNotMatch(d.box.innerHTML, /rem-member/, 'a lone principal-applicant group (no type = principal): no member heading');
  assert.equal(d.els['rem-subject'].value, 'Documents still needed — 2026-SV-021');
  assert.equal(d.els['rem-body'].value, 'Dear Aisha Khan,\n\n{MissingList}\n\n{PortalLink}');
  assert.equal(d.els['rem-subject'].focused, true);
  assert.ok(d.els['rem-send'].onclick && d.els['rem-cancel'].onclick);
  d.els['rem-cancel'].onclick();
  assert.deepEqual(d.closed, ['cancel']);
  assert.equal(s.ctx.REM_OPEN, false, 'closing frees the card');
  s.ctx.remOpen(3); await s.flush();
  const f = s.dialogs[1];
  assert.match(f.box.innerHTML, /<h3>Send the final reminder<\/h3>/);
  assert.match(f.box.innerHTML, /<input class="rem-in" type="date" id="rem-lastday">/);
  assert.match(f.box.innerHTML, /the date below where \{LastDay\} is/);
  assert.deepEqual([f.els['rem-lastday'].value, f.els['rem-lastday'].min], ['2026-11-14', '2026-11-07']);
  f.els['rem-cancel'].onclick();
  s.ctx.remOpen(2); await s.flush();
  // 2026-11-07 (the loader): the pop-up is already open when the preview answers — a 401 shows the sign-in INSIDE it, with Close
  assert.equal(s.dialogs.length, 3, 'the pop-up opened at the click');
  const signIn = s.dialogs[2];
  assert.match(signIn.box.innerHTML, /<div class="rem-load-err" role="alert">Sign in required <a href="\/q\/auth\/monday\?returnTo=%2Fadmin%2Fcase%2F2026-SV-021">Sign in with Monday<\/a><\/div>/, 'the sign-in comes back to THIS case, not the dashboard the server named (review 2026-11-07 [26])');
  assert.match(signIn.box.innerHTML, /<button type="button" class="sbtn" data-x="1" id="rem-cancel">Close<\/button>/);
  assert.equal(s.msgs[1].className, 'act-msg rem-msg ', 'nothing on the card: the reason is in the pop-up');
  signIn.els['rem-cancel'].onclick();
  assert.equal(s.ctx.REM_OPEN, false);
  // review round 2 [2]: the read-only list names the member under the same rule as the email — a spouse-only list says whose passport is missing
  s.ctx.remOpen(1); await s.flush();
  const sp = s.dialogs[3];
  assert.match(sp.box.innerHTML, /<div class="rem-missing"><div class="rem-member">Spouse \/ Common-Law Partner<\/div><div class="rem-cat">Identity<\/div><ul class="rem-list"><li>Passport<\/li><\/ul><\/div>/, 'the lone non-principal member is named');
  sp.els['rem-cancel'].onclick();
  s.ctx.remOpen(1); await s.flush();
  const two = s.dialogs[4];
  assert.equal((two.box.innerHTML.match(/<div class="rem-member">/g) || []).length, 2, 'two members: both headings');
  assert.match(two.box.innerHTML, /<div class="rem-member">Principal Applicant<\/div>/);
  two.els['rem-cancel'].onclick();
  // the same rule on the document-action handler earlier in the page (the pre-existing sibling)
  const { js: pageSrc } = pageJs();
  assert.equal((pageSrc.match(/\.split\('\?'\)\[0\] \+ '\?returnTo=' \+ encodeURIComponent\(location\.pathname \+ location\.search\)/g) || []).length, 3, 'the 401 handlers (document action, reminders, and the change-deadline pop-up added 2026-11-10) replace the server\'s returnTo with this page');
});

test('case page (sandbox): Send posts the edited text (level, subject, body, extra, lastDay), goes busy, closes on success and reloads; a 502 stays open with the server\'s neutral words; a lost race closes and reloads; an empty box never posts', async () => {
  const s = remSandbox({ responses: [
    { status: 200, body: PREVIEW({ level: 3, lastDay: '2026-11-14' }) },
    { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 3, day: '2026-11-07' } },
    { status: 200, body: PREVIEW() },
    { status: 502, body: { ok: false, reason: 'send-failed', error: 'The email could not be sent — please try again in a moment.' } },
    { status: 200, body: PREVIEW() },
    { status: 409, body: { ok: false, reason: 'lost-race', error: 'A document reminder is going to this client right now (someone else, or the automatic run) — nothing was sent twice. Reload the page in a moment.' } },
    { status: 200, body: PREVIEW() },
    { status: 409, body: { ok: false, reason: 'max-tries', error: 'This reminder did not go out 3 times today — the email system is having a temporary problem. Please try again tomorrow, or email the client by hand.' } },
  ] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(3); await s.flush();
  const d = s.dialogs[0];
  d.els['rem-lastday'].value = '';
  d.els['rem-send'].onclick(); await s.flush();
  assert.equal(d.els['rem-err'].textContent, 'Enter the last day you will wait for the documents.');
  assert.equal(s.fetches.length, 1, 'nothing posted');
  d.els['rem-lastday'].value = '2026-11-21'; d.els['rem-subject'].value = 'Final — 2026-SV-021'; d.els['rem-body'].value = 'Last call.\n{MissingList}'; d.els['rem-extra'].value = 'We still need the lease.';
  d.els['rem-send'].onclick(); await s.flush();
  assert.deepEqual(s.fetches[1], ['/admin/case-action/2026-SV-021/reminder', 'POST', { level: 3, subject: 'Final — 2026-SV-021', body: 'Last call.\n{MissingList}', extra: 'We still need the lease.', lastDay: '2026-11-21' }]);
  assert.deepEqual(d.busy, [true, false]);
  assert.deepEqual(d.closed, ['sent']);
  assert.equal(s.loads(), 1, 'the case reloads: the Sent line comes from the notes');
  assert.deepEqual([s.msgs[0].className, s.msgs[0].textContent], ['act-msg rem-msg ok', 'Sent to a***@example.com — noted on the case.']);
  assert.equal(s.ctx.REM_OPEN, false);
  // a failed send: the dialog stays open with the neutral wording (the text is not lost)
  s.ctx.remOpen(1); await s.flush();
  const e = s.dialogs[1];
  e.els['rem-send'].onclick(); await s.flush();
  assert.equal(e.els['rem-err'].textContent, 'The email could not be sent — please try again in a moment.');
  assert.deepEqual(e.closed, [], 'still open');
  assert.equal(s.loads(), 1, 'no reload under the open dialog');
  assert.equal(s.ctx.REM_STALE, true, 'the server noted the failed attempt on the case');
  // review 2026-11-07 [32]: Cancel after the failure reads the case again (the "did not go out" line comes from the notes), never the facts from before the send
  const beforeCancel = s.cards[0].innerHTML;
  e.els['rem-cancel'].onclick();
  assert.deepEqual(e.closed, ['cancel']);
  assert.equal(s.loads(), 2, 'closing the failed dialog reloads the case');
  assert.equal(s.ctx.REM_STALE, false);
  assert.equal(s.cards[0].innerHTML, beforeCancel, 'no redraw from the stale facts — the reload draws the card');
  s.ctx.remOpen(1); await s.flush();
  const g = s.dialogs[2];
  g.els['rem-send'].onclick(); await s.flush();   // the lost race
  assert.deepEqual(g.closed, ['refused']);
  assert.equal(s.loads(), 3, 'one reload, not two');
  assert.match(s.msgs[1].textContent, /nothing was sent twice/);
  // the day's tries used up (409 max-tries): the dialog stays open with the words, Cancel reloads
  s.ctx.remOpen(1); await s.flush();
  const h = s.dialogs[3];
  h.els['rem-send'].onclick(); await s.flush();
  assert.match(h.els['rem-err'].textContent, /did not go out 3 times today/);
  assert.deepEqual([h.closed, s.loads(), s.ctx.REM_STALE], [[], 3, true]);
  h.els['rem-cancel'].onclick();
  assert.equal(s.loads(), 4);
});

test('case page (sandbox): the "Sent to …" and lost-race messages survive the reload that redraws the card; a send answered after the dialog was closed (slow wait) still reads the case again', async () => {
  const s = remSandbox({ responses: [
    { status: 200, body: PREVIEW() },
    { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 1, day: '2026-11-07' } },
    { status: 200, body: PREVIEW() },
    { status: 409, body: { ok: false, reason: 'lost-race', error: 'A document reminder is going to this client right now (someone else, or the automatic run) — nothing was sent twice. Reload the page in a moment.' } },
    { status: 200, body: PREVIEW() },
    { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 1, day: '2026-11-07' } },
    { status: 200, body: PREVIEW() },
    { status: 502, body: { ok: false, reason: 'send-failed', error: 'The email could not be sent — please try again in a moment.' } },
    { status: 200, body: PREVIEW() },
    'network',
  ] });
  // the real loadCase re-renders the card from the server's answer (render → renderReminders)
  let reloads = 0;
  const AFTER = FACTS({ sent: { 1: { day: '2026-11-07', label: '7 Nov 2026', by: 'Mahesh Sharma', at: '', lastDay: '' }, 2: null, 3: null } });
  s.ctx.loadCase = function() { reloads++; s.ctx.renderReminders(AFTER); };
  s.ctx.renderReminders(FACTS());
  // review round 2 [8]: the confirmation is still there after the reload redrew the card
  s.ctx.remOpen(1); await s.flush();
  s.dialogs[0].els['rem-send'].onclick(); await s.flush();
  assert.deepEqual([s.dialogs[0].closed, reloads], [['sent'], 1]);
  assert.match(s.cards[0].innerHTML, /1st 7 Nov 2026 \(Mahesh Sharma\)/, 'the card was redrawn from the reload');
  assert.doesNotMatch(s.cards[0].innerHTML, /rem-msg/, 'the redrawn card carries no message slot');
  for (const m of s.msgs) assert.deepEqual([m.className, m.textContent], ['act-msg rem-msg ok', 'Sent to a***@example.com — noted on the case.'], 'the message outlives the redraw');
  // the lost-race line — the one a staffer most needs to read — likewise
  s.ctx.remOpen(1); await s.flush();
  assert.deepEqual([s.msgs[0].className, s.msgs[0].textContent], ['act-msg rem-msg ', ''], 'the next attempt clears the old line');
  s.dialogs[1].els['rem-send'].onclick(); await s.flush();
  assert.deepEqual([s.dialogs[1].closed, reloads], [['refused'], 2]);
  assert.match(s.msgs[1].textContent, /nothing was sent twice/);
  assert.equal(s.msgs[1].className, 'act-msg rem-msg err');
  // review round 2 [7]: closed during the slow wait, the answer lands later → the case is read again (the card never keeps the pre-send facts)
  s.ctx.remOpen(1); await s.flush();
  const late = s.dialogs[2];
  late.els['rem-send'].onclick();            // the POST is pending
  late.tryClose('cancel');                   // closed after the grace time, while the request still runs
  assert.deepEqual([late.closed, late.busy, s.ctx.REM_OPEN], [['cancel'], [true], false]);
  assert.equal(reloads, 2, 'closing a busy dialog did not reload by itself');
  await s.flush();                           // the 200 answer lands after the close
  assert.equal(reloads, 3, 'the late answer reads the case again');
  assert.deepEqual(late.busy, [true], 'the closed dialog is not touched');
  assert.deepEqual([s.msgs[0].className, s.msgs[0].textContent], ['act-msg rem-msg ', ''], 'no "Sent to" line for an answer nobody is watching — the reloaded card shows it');
  // the same for an error answer after the close (502): the failure note is on the case, read it again
  s.ctx.remOpen(1); await s.flush();
  const lateErr = s.dialogs[3];
  lateErr.els['rem-send'].onclick(); lateErr.tryClose('cancel'); await s.flush();
  assert.deepEqual([reloads, lateErr.busy, lateErr.els['rem-err'].textContent, s.ctx.REM_STALE], [4, [true], '', false]);
  // and for a network failure after the close
  s.ctx.remOpen(1); await s.flush();
  const lateNet = s.dialogs[4];
  lateNet.els['rem-send'].onclick(); lateNet.tryClose('cancel'); await s.flush();
  assert.deepEqual([reloads, lateNet.busy, lateNet.els['rem-err'].textContent], [5, [true], '']);
  // the open-dialog path is unchanged: an answer that lands while the dialog is still open does NOT reload twice
  assert.equal(s.fetches.filter((f) => f[1] === 'POST').length, 5);
});

test('case page (sandbox, Gauri\'s texts 2026-11-07): the dialog shows the unfinished questionnaire read-only under the documents (escaped), "complete" when done, nothing when it could not be read (the amber warning says so); an empty documents list reads "All documents are in."', async () => {
  const Q = { unavailable: false, done: false, pct: 40, pending: [{ label: 'Meena <Shah> (Second parent)', line: 'Meena <Shah> (Second parent) — 40% complete, not submitted yet' }] };
  const s = remSandbox({ responses: [
    { status: 200, body: PREVIEW({ questionnaire: Q, questionnaireList: 'Questionnaire still to finish:' }) },
    { status: 200, body: PREVIEW({ missing: { groups: [], count: 0 }, missingCount: 0, questionnaire: Q }) },
    { status: 200, body: PREVIEW({ questionnaire: { unavailable: false, done: true, pct: 100, pending: [] } }) },
    { status: 200, body: PREVIEW({ questionnaire: { unavailable: true, done: false, pct: null, pending: [] }, warnings: ['The questionnaire progress could not be read — the email will not mention it.'] }) },
  ] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  assert.match(d.box.innerHTML, /<div class="rem-lbl">Questionnaire still to finish <span class="muted">\(inserted by the app, read-only\)<\/span><\/div><div class="rem-q"><ul class="rem-list"><li>Meena &lt;Shah&gt; \(Second parent\) — 40% complete, not submitted yet<\/li><\/ul><\/div>/);
  assert.ok(d.box.innerHTML.indexOf('class="rem-missing"') < d.box.innerHTML.indexOf('class="rem-q"'), 'under the documents list');
  d.els['rem-cancel'].onclick();
  s.ctx.remOpen(1); await s.flush();
  const docsIn = s.dialogs[1];
  assert.match(docsIn.box.innerHTML, /<div class="rem-missing"><div class="muted">All documents are in\.<\/div><\/div>/);
  assert.match(docsIn.box.innerHTML, /class="rem-q"/);
  docsIn.els['rem-cancel'].onclick();
  s.ctx.remOpen(1); await s.flush();
  assert.match(s.dialogs[2].box.innerHTML, /<div class="rem-q"><div class="muted">The questionnaire is complete\.<\/div><\/div>/);
  s.dialogs[2].els['rem-cancel'].onclick();
  s.ctx.remOpen(1); await s.flush();
  const blip = s.dialogs[3];
  assert.doesNotMatch(blip.box.innerHTML, /rem-q/, 'progress that could not be read: no list at all');
  assert.match(blip.box.innerHTML, /<div class="rem-warn">⚠ The questionnaire progress could not be read — the email will not mention it\.<\/div>/);
  // the emitted block still obeys the inline-JS rules and parses
  const { js } = pageJs();
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  assert.ok(block.includes('function remQuestionnaireHtml('));
  assert.ok(!block.includes('`') && !block.includes('${') && !block.includes('\\'));
  assert.doesNotThrow(() => new vm.Script(js), 'the emitted page script parses');
});

// ── The email as the client will see it, in the pop-up (Faran 2026-11-07) ──

test('case page (sandbox, email view): a click inside the email gives the keyboard back to the pop-up (Escape and Tab keep working) — and never after the pop-up has closed (review round 2)', async () => {
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  const fl = d.els['rem-frame'].listeners.focus || [];
  assert.equal(fl.length, 1, 'one focus listener on the frame');
  s.timers.splice(0);   // nothing else due
  fl[0]();
  assert.equal(d.frame.focusCalls, 0, 'handed back after the click has landed, not inside it');
  assert.deepEqual(s.tick(), [0]);
  assert.equal(d.frame.focusCalls, 1, 'the pop-up has the keyboard again');
  // closed meanwhile: the page is left alone
  d.tryClose('cancel');
  fl[0](); s.tick();
  assert.equal(d.frame.focusCalls, 1, 'no focus grab once the pop-up is closed');
  // the source pin: the hand-back waits a tick and checks this opening is still the one open
  const { js } = pageJs();
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  assert.ok(block.includes("rf.addEventListener('focus', function() { setTimeout(function() { if (c.still(rfId)) { try { c.frame.focus(); } catch (e) {} } }, 0); });"));
});

test('case page (sandbox, email view): opening asks for the email ONCE with the boxes as they are; the answer goes into a sandboxed iframe through the srcdoc PROPERTY; the links-off line sits under it', async () => {
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  assert.equal(s.renders.length, 1, 'one ask on open');
  assert.deepEqual(s.renders[0].slice(0, 3), ['/admin/case-action/2026-SV-021/reminder/render', 'POST', { level: 1, subject: 'Documents still needed — 2026-SV-021', body: 'Dear Aisha Khan,\n\n{MissingList}\n\n{PortalLink}', extra: '', lastDay: '' }]);
  assert.equal(s.renders[0][3]['Content-Type'], 'application/json');
  assert.equal(d.els['rem-frame'].srcdoc, RENDERED().html, 'the email html, set on the property');
  assert.deepEqual([d.els['rem-mail-state'].className, d.els['rem-mail-state'].textContent], ['rem-mail-state muted', ''], 'no "Updating…" once it has arrived');
  assert.equal(s.fetches.length, 1, 'the preview GET only — the email view never posts to the send route');
  // the frame: sandbox="" (no scripts, no same-origin, no top navigation), no srcdoc attribute in the markup
  // tabindex="-1": Tab never goes into the frame; a mouse click into it is handed back by the focus
  // listener (the test 'a click inside the email gives the keyboard back to the pop-up')
  assert.match(d.box.innerHTML, /<span class="rem-mail-state muted" id="rem-mail-state">Updating…<\/span><\/div><div id="rem-mail-prob"><\/div><div class="rem-mail-subj" id="rem-mail-subj"><span class="k">Subject<\/span><span id="rem-mail-subj-text"><\/span><\/div><iframe class="rem-frame" id="rem-frame" sandbox="" tabindex="-1" title="The email as the client will see it"><\/iframe>/);
  // the subject the client gets, above the email
  assert.equal(d.els['rem-mail-subj-text'].textContent, 'Documents still needed — 2026-SV-021');
  assert.equal(d.els['rem-mail-subj'].style.display, '');
  assert.doesNotMatch(d.box.innerHTML, /allow-|srcdoc/);
  assert.match(d.box.innerHTML, /<\/iframe><div class="rem-mail-note">Links in this preview are switched off\. The client’s email has their working portal and upload links\.<\/div>/);
  // the order: To at the top, then the warnings, the switch, the edit boxes (with the read-only lists), then the email
  const h = d.box.innerHTML;
  const at = (x) => h.indexOf(x);
  assert.ok(at('class="rem-to"') < at('class="rem-warn"') && at('class="rem-warn"') < at('class="rem-tabs"') && at('class="rem-tabs"') < at('id="rem-subject"') && at('id="rem-subject"') < at('class="rem-missing"') && at('class="rem-missing"') < at('class="rem-mail"') && at('class="rem-mail"') < at('id="rem-send"'));
  // the page never pastes the email into its own markup
  const { js } = pageJs();
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  assert.ok(block.includes("frame.srcdoc = String(j.html || '');"));
  assert.doesNotMatch(block, /innerHTML[^;]*j\.html/);
  assert.doesNotMatch(block, /srcdoc=/);
});

test('case page (sandbox, email view): typing waits 600 ms after the last key (one ask, not one per key), says "Updating…" meanwhile, and asks with what is in the boxes then; a closed dialog asks nothing more', async () => {
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW({ level: 3, lastDay: '2026-11-14' }) }, { status: 200, body: PREVIEW() }] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(3); await s.flush();
  const d = s.dialogs[0];
  assert.equal(s.renders.length, 1);
  d.els['rem-subject'].value = 'Final — 2026-SV-021'; d.els['rem-subject'].oninput();
  d.els['rem-body'].value = 'Last call.\n{MissingList}'; d.els['rem-body'].oninput();
  d.els['rem-extra'].value = 'We still need the lease.'; d.els['rem-extra'].oninput();
  assert.equal(s.timers.length, 1, 'each key press restarts the one wait');
  assert.equal(s.timers[0].ms, 600);
  assert.equal(s.renders.length, 1, 'nothing asked while typing');
  assert.equal(d.els['rem-mail-state'].textContent, 'Updating…');
  s.tick(); await s.flush();
  assert.equal(s.renders.length, 2);
  assert.deepEqual(s.renders[1][2], { level: 3, subject: 'Final — 2026-SV-021', body: 'Last call.\n{MissingList}', extra: 'We still need the lease.', lastDay: '2026-11-14' });
  assert.equal(d.els['rem-mail-state'].textContent, '');
  // the final's date box: a change asks too
  assert.equal(d.els['rem-lastday'].onchange, d.els['rem-lastday'].oninput);
  d.els['rem-lastday'].value = '2026-11-21'; d.els['rem-lastday'].onchange();
  s.tick(); await s.flush();
  assert.equal(s.renders[2][2].lastDay, '2026-11-21');
  // closing with a wait pending: the wait is dropped, nothing is asked
  d.els['rem-body'].oninput();
  assert.equal(s.timers.length, 1);
  d.els['rem-cancel'].onclick();
  assert.equal(s.timers.length, 0, 'the close cleared the wait');
  assert.equal(s.renders.length, 3);
});

test('case page (sandbox, email view): only the newest ask counts — an older answer that lands late never replaces a newer email; a failure keeps the text and the last email and says so; a text problem shows instead of the email; Send still posts the same body', async () => {
  let release2;
  const slow2 = new Promise((r) => { release2 = r; });
  const answers = {
    1: { status: 200, body: RENDERED({ html: '<p>first</p>' }) },
    2: { status: 200, body: RENDERED({ html: '<p>older</p>' }), gate: slow2 },
    3: { status: 200, body: RENDERED({ html: '<p>newer</p>' }) },
    4: { status: 500, body: { ok: false, error: 'Internal server error' } },
    5: 'network',
    6: { status: 429, body: { ok: false, reason: 'too-many', error: 'The email view was updated too often — it updates again in 12s. Nothing you typed is lost.' } },
    7: { status: 200, body: RENDERED({ html: '', subject: '', problems: ['The reminder text cannot be sent: the subject tells the client to <reply>.'], warnings: ['the edited text had no {MissingList}'] }) },
    8: { status: 200, body: RENDERED({ html: '<p>fixed</p>' }) },
  };
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }, { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 1, day: '2026-11-07' } }], renderAnswer: (n) => answers[n] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0], frame = d.els['rem-frame'], state = d.els['rem-mail-state'];
  assert.equal(frame.srcdoc, '<p>first</p>');
  d.els['rem-body'].value = 'v2 {MissingList}'; d.els['rem-body'].oninput(); s.tick();        // ask 2 — its answer is held back
  d.els['rem-body'].value = 'v3 {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();   // ask 3 answers first
  assert.equal(frame.srcdoc, '<p>newer</p>');
  release2(); await s.flush();
  assert.equal(frame.srcdoc, '<p>newer</p>', 'the late older answer is ignored');
  assert.equal(state.textContent, '');
  // failures: the line, the last email stays, the boxes untouched
  for (const want of [/^The preview could not be updated — the text you typed is kept\. Internal server error$/, /^The preview could not be updated — the text you typed is kept\.$/, /^The preview could not be updated — the text you typed is kept\. The email view was updated too often — it updates again in 12s\. Nothing you typed is lost\.$/]) {
    d.els['rem-body'].oninput(); s.tick(); await s.flush();
    assert.match(state.textContent, want);
    assert.equal(state.className, 'rem-mail-state rem-mail-fail');
    assert.equal(frame.srcdoc, '<p>newer</p>');
    assert.equal(d.els['rem-body'].value, 'v3 {MissingList}');
  }
  // a text problem (200 + problems): the reason, escaped, instead of the email; the warning beside it
  d.els['rem-subject'].value = 'Reply to this'; d.els['rem-subject'].oninput(); s.tick(); await s.flush();
  assert.equal(frame.style.display, 'none');
  assert.equal(d.els['rem-mail-prob'].innerHTML, '<div class="rem-prob">The reminder text cannot be sent: the subject tells the client to &lt;reply&gt;.</div><div class="rem-warn">⚠ the edited text had no {MissingList}</div>');
  d.els['rem-subject'].value = 'Documents'; d.els['rem-subject'].oninput(); s.tick(); await s.flush();
  assert.deepEqual([frame.style.display, frame.srcdoc, d.els['rem-mail-prob'].innerHTML], ['', '<p>fixed</p>', '']);
  // Send is unchanged: the same POST, the same body, whatever the email view did
  d.els['rem-send'].onclick(); await s.flush();
  assert.deepEqual(s.fetches[1], ['/admin/case-action/2026-SV-021/reminder', 'POST', { level: 1, subject: 'Documents', body: 'v3 {MissingList}', extra: '', lastDay: '' }]);
  assert.deepEqual(d.closed, ['sent']);
  assert.equal(s.renders.length, 8, 'the send asked for no email view');
});

test('case page (sandbox, email view): the narrow-screen switch — "Edit" / "See email" swap the pane (class + aria-pressed); a failed email view never blocks Send', async () => {
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }, { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 1, day: '2026-11-07' } }], renderAnswer: () => 'network' });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  assert.match(d.box.innerHTML, /<div class="rem-tabs"><button type="button" class="sbtn rem-tab on" id="rem-tab-edit" aria-pressed="true">Edit<\/button><button type="button" class="sbtn rem-tab" id="rem-tab-mail" aria-pressed="false">See email<\/button><\/div><div class="rem-split" id="rem-split"><div class="rem-edit">/);
  d.els['rem-tab-mail'].onclick();
  assert.deepEqual([d.els['rem-split'].className, d.els['rem-tab-mail'].className, d.els['rem-tab-mail'].attrs['aria-pressed'], d.els['rem-tab-edit'].className, d.els['rem-tab-edit'].attrs['aria-pressed']], ['rem-split rem-show-mail', 'sbtn rem-tab on', 'true', 'sbtn rem-tab', 'false']);
  d.els['rem-tab-edit'].onclick();
  assert.deepEqual([d.els['rem-split'].className, d.els['rem-tab-edit'].className, d.els['rem-tab-edit'].attrs['aria-pressed'], d.els['rem-tab-mail'].attrs['aria-pressed']], ['rem-split', 'sbtn rem-tab on', 'true', 'false']);
  assert.match(d.els['rem-mail-state'].textContent, /could not be updated/);
  // Send still goes out with what is in the boxes, though the view failed
  d.els['rem-subject'].value = 'Documents'; d.els['rem-body'].value = 'v {MissingList}';
  assert.equal(d.els['rem-mail-state'].className, 'rem-mail-state rem-mail-fail', 'the view had failed when Send was clicked');
  d.els['rem-send'].onclick(); await s.flush();
  assert.deepEqual(s.fetches[1], ['/admin/case-action/2026-SV-021/reminder', 'POST', { level: 1, subject: 'Documents', body: 'v {MissingList}', extra: '', lastDay: '' }]);
  assert.deepEqual(d.closed, ['sent']);
});

test('case page (sandbox, email view): an answer still on its way when a new key is pressed is out of date at once — it never shows, never clears "Updating…"; the same for a failure; the newer ask then shows', async () => {
  for (const late of ['ok', 'fail']) {
    let release;
    const held = new Promise((r) => { release = r; });
    const answers = {
      1: { status: 200, body: RENDERED({ html: '<p>first</p>' }) },
      2: late === 'ok' ? { status: 200, body: RENDERED({ html: '<p>stale</p>' }), gate: held } : { status: 500, body: { ok: false, error: 'Internal server error' }, gate: held },
      3: { status: 200, body: RENDERED({ html: '<p>latest</p>', subject: 'Latest' }) },
    };
    const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }], renderAnswer: (n) => answers[n] });
    s.ctx.renderReminders(FACTS());
    s.ctx.remOpen(1); await s.flush();
    const d = s.dialogs[0], frame = d.els['rem-frame'], state = d.els['rem-mail-state'];
    d.els['rem-body'].value = 'a {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();   // ask 2 is out, its answer held
    d.els['rem-body'].value = 'ab {MissingList}'; d.els['rem-body'].oninput();                                // a new key during the round trip
    release(); await s.flush();
    assert.equal(frame.srcdoc, '<p>first</p>', late + ': the older answer is not shown');
    assert.deepEqual([state.className, state.textContent], ['rem-mail-state muted', 'Updating…'], late + ': still waiting for the newer one');
    s.tick(); await s.flush();
    assert.equal(s.renders[2][2].body, 'ab {MissingList}');
    assert.deepEqual([frame.srcdoc, state.textContent, d.els['rem-mail-subj-text'].textContent], ['<p>latest</p>', '', 'Latest']);
  }
});

test('case page (sandbox, email view): "too often" (429) asks once more by itself after the wait the server gave, with the boxes as they are then; a newer key press or a close drops that ask', async () => {
  const run = async (between) => {
    const answers = { 1: { status: 200, body: RENDERED({ html: '<p>first</p>' }) }, 2: { status: 429, body: { ok: false, reason: 'too-many', retryAfter: 12, error: 'The email view was updated too often — it updates again in 12s. Nothing you typed is lost.' } } };
    const s = remSandbox({ responses: [{ status: 200, body: PREVIEW() }], renderAnswer: (n) => answers[n] || { status: 200, body: RENDERED({ html: '<p>again ' + n + '</p>' }) } });
    s.ctx.renderReminders(FACTS());
    s.ctx.remOpen(1); await s.flush();
    const d = s.dialogs[0];
    d.els['rem-body'].value = 'x {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();
    assert.match(d.els['rem-mail-state'].textContent, /updates again in 12s/);
    assert.deepEqual(s.timers.map((t) => t.ms), [12250], 'one quiet retry, after the wait');
    await between(s, d);
    return { s, d };
  };
  // nothing typed: the retry asks with the boxes as they are now and shows the email
  let { s, d } = await run(async (s2, d2) => { d2.els['rem-subject'].value = 'Later subject'; });
  s.tick(); await s.flush();
  assert.equal(s.renders.length, 3);
  assert.equal(s.renders[2][2].subject, 'Later subject');
  assert.deepEqual([d.els['rem-frame'].srcdoc, d.els['rem-mail-state'].textContent], ['<p>again 3</p>', '']);
  assert.equal(s.timers.length, 0, 'only once');
  // a key press first: it replaces the retry with its own 600 ms wait
  ({ s, d } = await run(async (s2, d2) => { d2.els['rem-body'].value = 'y {MissingList}'; d2.els['rem-body'].oninput(); }));
  assert.deepEqual(s.timers.map((t) => t.ms), [600]);
  s.tick(); await s.flush();
  assert.equal(s.renders.length, 3);
  assert.equal(s.renders[2][2].body, 'y {MissingList}');
  // closed: nothing more is asked
  ({ s, d } = await run(async (s2, d2) => { d2.els['rem-cancel'].onclick(); }));
  assert.equal(s.timers.length, 0);
  assert.equal(s.renders.length, 2);
});

test('case page (sandbox, email view): the Subject line above the email is the server\'s finished subject ({LastDay} filled in), set as TEXT; hidden with the email when the text has a problem', async () => {
  const answers = {
    1: { status: 200, body: RENDERED({ subject: 'Final reminder: documents needed by 21 Nov 2026 <b>now</b>' }) },
    2: { status: 200, body: RENDERED({ html: '', subject: '', problems: ['Enter the last day you will wait for the documents.'] }) },
  };
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW({ level: 3, subject: 'Final reminder: documents needed by {LastDay}', lastDay: '2026-11-21' }) }], renderAnswer: (n) => answers[n] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(3); await s.flush();
  const d = s.dialogs[0], subj = d.els['rem-mail-subj-text'];
  assert.equal(d.els['rem-subject'].value, 'Final reminder: documents needed by {LastDay}', 'the box keeps the token');
  assert.equal(subj.textContent, 'Final reminder: documents needed by 21 Nov 2026 <b>now</b>', 'the line shows the filled subject, as text');
  assert.equal(subj.innerHTML, '', 'never as markup');
  d.els['rem-lastday'].value = ''; d.els['rem-lastday'].oninput(); s.tick(); await s.flush();
  assert.deepEqual([subj.textContent, d.els['rem-mail-subj'].style.display, d.els['rem-frame'].style.display], ['', 'none', 'none']);
  const { js } = pageJs();
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  assert.doesNotMatch(block, /innerHTML[^;]*j\.subject/);
});

test('case page: the email view CSS — side by side from 901 px (the dialog widens), the switch only at 900 px and under with 44 px / 16 px buttons; the phone sheet is unchanged', () => {
  const { html } = pageJs();
  assert.match(html, /\.rem-tabs \{ display:none; gap:8px; margin:6px 0 10px; \}/, 'no switch on a wide screen');
  assert.match(html, /\.rem-tabs \.rem-tab \{ flex:1 1 0; justify-content:center; min-height:44px; font-size:16px; \}/);
  assert.match(html, /@media \(min-width: 901px\) \{\n\s+\.tdlg\.rem-dlg \{ max-width:1180px; \}\n\s+\.rem-split \{ display:grid; grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\); gap:20px; align-items:start; \}/);
  assert.match(html, /@media \(max-width: 900px\) \{\n\s+\.rem-tabs \{ display:flex; \}\n\s+\.rem-split \.rem-mail \{ display:none; \}\n\s+\.rem-split\.rem-show-mail \.rem-edit \{ display:none; \}\n\s+\.rem-split\.rem-show-mail \.rem-mail \{ display:block; \}/);
  assert.match(html, /\.rem-frame \{ display:block; width:100%; height:62vh; min-height:380px;/);
  assert.ok(html.indexOf('.tdlg.rem-dlg { max-width:640px; }') < html.indexOf('@media (min-width: 901px)'), 'the wide rule comes after the base width');
  assert.ok(html.indexOf('@media (min-width: 901px)') < html.indexOf('.tdlg.rem-dlg { max-width:none; width:100%; height:100%;'), 'the phone sheet still wins on a phone');
});

// ── The pop-up opens at once with a loader, shows the email in one trip, reuses the preview's facts (Faran 2026-11-07) ──

test('case page (sandbox, loader): the click opens the pop-up AT ONCE — title, "To …", a spinner + "Preparing the email…" (role=status) and Close — before the preview answers; the card buttons are off, a second click opens nothing; the answer fills the SAME pop-up; closing turns the buttons back on', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW(), gate: held }] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1);
  assert.equal(s.dialogs.length, 1, 'open before the answer');
  const d = s.dialogs[0];
  assert.equal(d.box.innerHTML, '<h3>Send reminder 1 · friendly</h3><div class="rem-to"><span class="k">To</span>…</div><div class="rem-loading" id="rem-loading" role="status" aria-live="polite"><span class="rem-spin" aria-hidden="true"></span>Preparing the email…</div><div class="tdlg-actions"><button type="button" class="sbtn" data-x="1" id="rem-cancel">Close</button></div>');
  assert.deepEqual(d.busy, [], 'not busy: it can always be closed while it loads');
  assert.deepEqual(s.remBtns.map((b) => b.disabled), [true, true, true], 'the card buttons are off while it loads');
  assert.equal(s.ctx.REM_OPEN, true, 'a reload meanwhile does not redraw the card under it');
  assert.deepEqual([s.msgs[0].className, s.msgs[0].textContent], ['act-msg rem-msg ', ''], 'no "Preparing the preview…" line on the card any more');
  s.ctx.remOpen(2); s.ctx.remOpen(1);
  assert.deepEqual([s.dialogs.length, s.fetches.length], [1, 1], 'a second click while loading opens nothing and asks nothing');
  release(); await s.flush();
  assert.equal(s.dialogs.length, 1, 'the answer fills the pop-up that is open — no second one');
  assert.match(d.box.innerHTML, /<span class="k">To<\/span>a\*\*\*@example\.com/);
  assert.doesNotMatch(d.box.innerHTML, /rem-loading|Preparing the email/);
  assert.equal(d.els['rem-subject'].value, 'Documents still needed — 2026-SV-021');
  assert.deepEqual(s.remBtns.map((b) => b.disabled), [true, true, true], 'still off while the pop-up is open');
  d.els['rem-cancel'].onclick();
  assert.deepEqual(s.remBtns.map((b) => b.disabled), [false, false, false], 'back on after the close');
  assert.equal(s.ctx.REM_OPEN, false);
  assert.ok(s.buttons(0).every((b) => !b.hasAttribute('disabled')), 'the card is redrawn from the last facts');
  // no facts kept (REM_LAST empty): the buttons still come back on
  const t = remSandbox({ responses: [{ status: 409, body: { ok: false, reason: 'locked', error: 'Automation Lock is on for this case — reminders are off until it is cleared in Monday.' } }] });
  t.ctx.remOpen(1); await t.flush();
  t.dialogs[0].els['rem-cancel'].onclick();
  assert.deepEqual(t.remBtns.map((b) => b.disabled), [false, false, false]);
});

test('case page (sandbox, loader): a preview that fails shows its reason INSIDE the pop-up with Close — 401 the sign-in link back to this case, 403 not assigned, 409 the gate\'s reason, 502 / 500 the server words, a network failure — escaped; never a silent nothing; closed while loading = the late answer is ignored', async () => {
  const cases = [
    [{ status: 401, body: { ok: false, error: 'Sign in required', loginUrl: '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard' } }, 'Sign in required <a href="/q/auth/monday?returnTo=%2Fadmin%2Fcase%2F2026-SV-021">Sign in with Monday</a>'],
    [{ status: 403, body: { ok: false, error: 'You are not assigned to this case.' } }, 'You are not assigned to this case.'],
    [{ status: 409, body: { ok: false, reason: 'not-dcs', error: 'This case is at Internal Review, not Document Collection — reminders are for cases <collecting> documents.' } }, 'This case is at Internal Review, not Document Collection — reminders are for cases &lt;collecting&gt; documents.'],
    [{ status: 502, body: { ok: false, error: 'Case data is temporarily unavailable — reload in a moment.' } }, 'Case data is temporarily unavailable — reload in a moment.'],
    [{ status: 500, body: { ok: false } }, 'The preview could not be prepared.'],
    ['network', 'Failed: Failed to fetch'],
  ];
  for (const [answer, want] of cases) {
    const s = remSandbox({ responses: [answer] });
    s.ctx.renderReminders(FACTS());
    s.ctx.remOpen(2); await s.flush();
    const d = s.dialogs[0];
    assert.equal(d.box.innerHTML, '<h3>Send reminder 2 · firm</h3><div class="rem-to"><span class="k">To</span>…</div><div class="rem-load-err" role="alert">' + want + '</div><div class="tdlg-actions"><button type="button" class="sbtn" data-x="1" id="rem-cancel">Close</button></div>', JSON.stringify(answer).slice(0, 60));
    assert.equal(s.renders.length, 0, 'no email view is asked for');
    assert.deepEqual([s.msgs[0].textContent, s.msgs[1].textContent], ['', ''], 'the reason is in the pop-up, not on the card');
    d.els['rem-cancel'].onclick();
    assert.deepEqual([d.closed, s.ctx.REM_OPEN, s.remBtns.every((b) => !b.disabled)], [['cancel'], false, true]);
  }
  // closed while it loads: the answer that lands later touches nothing
  let release;
  const held = new Promise((r) => { release = r; });
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW({ email: RENDERED() }), gate: held }] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1);
  const d = s.dialogs[0], loading = d.box.innerHTML;
  d.els['rem-cancel'].onclick();
  assert.equal(s.ctx.REM_OPEN, false);
  release(); await s.flush();
  assert.equal(d.box.innerHTML, loading, 'never filled after the close');
  assert.equal(s.renders.length, 0);
  // and a new click after the close opens a new pop-up
  s.ctx.remOpen(1);
  assert.equal(s.dialogs.length, 2);
});

test('case page (sandbox, one trip — review round 1): a renewed handle in an OUT-OF-DATE answer is still kept, so the next edit carries it (no dead handle, no full read on every pause); a closed pop-up keeps nothing', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const A = 'a'.repeat(32), B = 'b'.repeat(32);
  const answers = {
    1: { status: 200, body: RENDERED({ html: '<p>stale</p>', prepHandle: B }), gate: held },   // sent with A (run out): the server read again, kept it under B
    2: { status: 200, body: RENDERED({ html: '<p>second</p>' }) },
    3: { status: 200, body: RENDERED({ html: '<p>third</p>' }) },
  };
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW({ email: RENDERED(), prepHandle: A }) }], renderAnswer: (n) => answers[n] });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  d.els['rem-body'].value = 'a {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();   // render 1 out with A, its answer held
  assert.equal(s.renders[0][2].handle, A);
  d.els['rem-body'].value = 'ab {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();  // render 2 out (still A) before 1 answers
  assert.equal(s.renders[1][2].handle, A);
  release(); await s.flush();                                                                              // 1 comes back out of date, carrying B
  assert.equal(d.els['rem-frame'].srcdoc, '<p>second</p>', 'the out-of-date email is still not shown');
  d.els['rem-body'].value = 'abc {MissingList}'; d.els['rem-body'].oninput(); s.tick(); await s.flush();
  assert.equal(s.renders[2][2].handle, B, 'the next ask carries the renewed handle from the out-of-date answer');
  assert.equal(d.els['rem-frame'].srcdoc, '<p>third</p>');
  // a failed answer never replaces the handle; an answer that lands after a close changes nothing
  let rel2;
  const held2 = new Promise((r) => { rel2 = r; });
  const t = remSandbox({ responses: [{ status: 200, body: PREVIEW({ email: RENDERED(), prepHandle: A }) }],
    renderAnswer: (n) => (n === 1 ? { status: 500, body: { ok: false, error: 'x', prepHandle: B } } : n === 2 ? { status: 200, body: RENDERED({ prepHandle: B }), gate: held2 } : { status: 200, body: RENDERED() }) });
  t.ctx.renderReminders(FACTS());
  t.ctx.remOpen(1); await t.flush();
  const e = t.dialogs[0];
  e.els['rem-body'].oninput(); t.tick(); await t.flush();
  e.els['rem-body'].oninput(); t.tick(); await t.flush();
  assert.equal(t.renders[1][2].handle, A, 'a failed answer leaves the handle as it was');
  e.close(true, 'cancel'); rel2(); await t.flush();
  assert.equal(e.remHandle, A, 'closed: the late answer keeps nothing');
});

test('case page (sandbox, one trip): a preview that carries the email shows it at once — no second ask on open; the edits then carry the preview\'s handle (and a renewed one from the server); the send never does', async () => {
  const s = remSandbox({ responses: [{ status: 200, body: PREVIEW({ email: RENDERED({ html: '<p>from the preview</p>', subject: 'Filled subject' }), prepHandle: 'a'.repeat(32) }) }, { status: 200, body: { ok: true, noted: true, to: 'a***@example.com', level: 1, day: '2026-11-07' } }],
    renderAnswer: (n) => ({ status: 200, body: RENDERED({ html: '<p>view ' + n + '</p>', ...(n === 1 ? { prepHandle: 'b'.repeat(32) } : {}) }) }) });
  s.ctx.renderReminders(FACTS());
  s.ctx.remOpen(1); await s.flush();
  const d = s.dialogs[0];
  assert.equal(s.renders.length, 0, 'no render request on open');
  assert.equal(d.els['rem-frame'].srcdoc, '<p>from the preview</p>', 'the preview\'s email, through the srcdoc property');
  assert.equal(d.els['rem-mail-subj-text'].textContent, 'Filled subject');
  assert.deepEqual([d.els['rem-mail-state'].textContent, d.els['rem-mail-spin'].hidden], ['', true], 'no "Updating…", no spinner');
  // an edit: the ask carries the handle
  d.els['rem-body'].value = 'v2 {MissingList}'; d.els['rem-body'].oninput();
  assert.deepEqual([d.els['rem-mail-state'].textContent, d.els['rem-mail-spin'].hidden], ['Updating…', false], 'the small spinner beside "Updating…"');
  s.tick(); await s.flush();
  assert.deepEqual(s.renders[0][2], { level: 1, subject: 'Documents still needed — 2026-SV-021', body: 'v2 {MissingList}', extra: '', lastDay: '', handle: 'a'.repeat(32) });
  assert.deepEqual([d.els['rem-frame'].srcdoc, d.els['rem-mail-spin'].hidden], ['<p>view 1</p>', true]);
  // the server read the case again and kept it under a new handle: the next ask carries that one
  d.els['rem-body'].oninput(); s.tick(); await s.flush();
  assert.equal(s.renders[1][2].handle, 'b'.repeat(32));
  // the send: no handle in its body
  d.els['rem-send'].onclick(); await s.flush();
  assert.deepEqual(s.fetches[1], ['/admin/case-action/2026-SV-021/reminder', 'POST', { level: 1, subject: 'Documents still needed — 2026-SV-021', body: 'v2 {MissingList}', extra: '', lastDay: '' }]);
  assert.ok(!('handle' in s.fetches[1][2]), 'the send never carries the handle');
  // a preview with no handle: the asks carry none (the old shape)
  const t = remSandbox({ responses: [{ status: 200, body: PREVIEW() }] });
  t.ctx.renderReminders(FACTS());
  t.ctx.remOpen(1); await t.flush();
  assert.equal(t.renders.length, 1, 'no email in the preview: asked for once, as before');
  assert.ok(!('handle' in t.renders[0][2]));
  // a failed update hides the spinner and says so
  const u = remSandbox({ responses: [{ status: 200, body: PREVIEW({ email: RENDERED() }) }], renderAnswer: () => 'network' });
  u.ctx.renderReminders(FACTS());
  u.ctx.remOpen(1); await u.flush();
  u.dialogs[0].els['rem-body'].oninput(); u.tick(); await u.flush();
  assert.deepEqual([u.dialogs[0].els['rem-mail-state'].className, u.dialogs[0].els['rem-mail-spin'].hidden], ['rem-mail-state rem-mail-fail', true]);
});

test('case page: the loader CSS — the spinner reuses the page\'s spin animation, is hidden with the [hidden] attribute, and does not move for prefers-reduced-motion (the words stay); the email view markup carries the small spinner before "Updating…"; the block keeps the inline-JS rules and the emitted script parses', () => {
  const { html, js } = pageJs();
  assert.match(html, /\.rem-loading \{ display:flex; align-items:center; justify-content:center; min-height:220px;/);
  assert.match(html, /\.rem-spin \{ display:inline-block;[^}]*border-top-color:var\(--navy\); border-radius:50%;[^}]*animation:spin \.7s linear infinite; \}/);
  assert.match(html, /\.rem-spin\[hidden\] \{ display:none; \}/, 'display:inline-block would otherwise beat the hidden attribute');
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{ \.rem-spin \{ display:none; \} \}/, 'reduced motion: text only, no spinning');
  assert.match(html, /@keyframes spin \{ to \{ transform: rotate\(360deg\); \} \}/, 'the shared animation is there');
  const block = js.slice(js.indexOf('// ── Document reminders (block 2'), js.indexOf('function loadCase()'));
  assert.ok(block.includes("<span class=\"rem-spin rem-mail-spin\" id=\"rem-mail-spin\" aria-hidden=\"true\"></span><span class=\"rem-mail-state muted\" id=\"rem-mail-state\">Updating…</span>"));
  assert.ok(block.includes("if (spin) spin.hidden = txt !== 'Updating…';"));
  assert.ok(block.includes("if (p.email) remShowMail(c, p.email); else remRenderNow(c, level, read());"));
  assert.ok(block.includes('if (REM_OPEN) return;'), 'no double open');
  assert.ok(!block.includes('`') && !block.includes('${') && !block.includes('\\'), 'no backtick, no dollar-brace, no backslash');
  assert.doesNotThrow(() => new vm.Script(js), 'the emitted page script parses');
});

test('getReminderFacts (the pop-up\'s case read): every field it gives equals the same field of getCaseOverview under the same reads; it carries the raw checklist rows + newest notes for reuse, and never the family / lead / sponsor reads', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const S2 = require('../src/services/sponsorOnboardingService');
  const updates = [{ id: '7', created_at: '2026-11-03T15:00:00Z', text_body: 'a note', body: '' }];
  const run = async (fn, opts) => { const r = reminderStubs(opts); const calls = { lead: 0, family: 0, sponsor: 0 };
    const composition = require('../src/services/compositionAdapter');
    const kf = composition.readForCase; composition.readForCase = async () => { calls.family++; return { members: [] }; };
    const ks = S2.describe; S2.describe = async () => { calls.sponsor++; return { available: false }; };
    const leadSvc = require('../src/services/leadService');
    const kl = leadSvc.findByColumnValue; leadSvc.findByColumnValue = async () => { calls.lead++; return null; };
    try { return { o: await fn(), calls }; } finally { composition.readForCase = kf; S2.describe = ks; leadSvc.findByColumnValue = kl; r.reverse().forEach((x) => x()); } };
  for (const opts of [{ updates }, { cmFail: true }, { docsFail: true }, { qFail: true }, { lock: 'Yes', stage: 'Internal Review' }]) {
    const { o: full, calls: fullCalls } = await run(() => cockpit.getCaseOverview('2026-SV-021'), opts);
    assert.deepEqual(fullCalls, { lead: 1, family: 1, sponsor: 1 }, 'the counters see the full overview\'s reads');
    const { o: facts, calls } = await run(() => cockpit.getReminderFacts('2026-SV-021'), opts);
    const raw = ['docItems', 'docsUnavailable', 'notes', 'notesLimit'];
    for (const k of Object.keys(facts).filter((x) => !raw.includes(x))) assert.deepEqual(facts[k], full[k], `${k} (${JSON.stringify(opts).slice(0, 40)})`);
    assert.deepEqual(Object.keys(facts).sort(), ['accessToken', 'assignees', 'caseRef', 'caseStage', 'caseSubType', 'caseType', 'clientDeadlineRaw', 'clientEmail', 'clientName', 'cmUnavailable', 'docItems', 'docsUnavailable', 'escalationLastNotified', 'group', 'itemId', 'manualOverride', 'automationLock', 'notes', 'notesLimit', 'paymentStatus', 'questionnaire'].sort());
    assert.equal(facts.notesLimit, 100);
    assert.equal(facts.docsUnavailable, opts.docsFail === true);
    assert.deepEqual(calls, { lead: 0, family: 0, sponsor: 0 }, 'no family, lead or sponsor read');
    for (const k of raw) assert.ok(!(k in full), `${k} never rides on the full overview (the page JSON is unchanged)`);
  }
  const { o } = await run(() => cockpit.getReminderFacts('2026-SV-021'), { updates });
  assert.deepEqual(o.notes.map((n) => n.id), ['7']);
  assert.deepEqual(o.docItems.map((it) => it.name), ['Passport']);
});

test('getCaseOverview / getReminderFacts: the reads that do not wait for each other run together — the checklist starts beside the case lookup; the Client Master row and the questionnaire files run side by side; the family board beside everything', async () => {
  const cockpit = require('../src/services/caseCockpitService');
  const mondayApi   = require('../src/services/mondayApi');
  const htmlQ       = require('../src/services/htmlQuestionnaireService');
  const docSvc      = require('../src/services/documentFormService');
  const composition = require('../src/services/compositionAdapter');
  const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
  const started = [];
  const gates = {};   // name → the resolvers still waiting
  let free = false;   // once set, every read answers at once
  const wait = (name) => { started.push(name); if (free) return Promise.resolve(); return new Promise((r) => { (gates[name] = gates[name] || []).push(r); }); };
  const open = (name) => { (gates[name] || []).splice(0).forEach((r) => r()); };
  const restore = [
    stub(htmlQ, 'validateAccessForStaff', async () => { await wait('lookup'); return { itemId: '4001', clientName: 'Aisha Khan', caseType: 'Super Visa', caseSubType: 'Parent', accessToken: 'tok-1', formFiles: { primary: 'f.html' } }; }),
    stub(mondayApi, 'query', async () => { await wait('cm'); return { items: [{ column_values: [] }] }; }),
    stub(docSvc, 'getCaseSummary', async () => { await wait('docs'); return { items: [] }; }),
    stub(composition, 'readForCase', async () => { await wait('family'); return { members: [] }; }),
    stub(htmlQ, 'loadMembers', async () => { await wait('members'); return [{ key: 'primary', type: 'Principal Applicant', label: 'Primary Applicant', submittedAt: '' }]; }),
    stub(htmlQ, 'getMemberStatuses', async ({ members }) => { await wait('files'); return members.map((m) => ({ ...m, status: 'In Progress', hasData: true, completionPct: 40 })); }),
    stub(require('../src/services/sponsorOnboardingService'), 'describe', async () => ({ available: false })),
  ];
  const tickN = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  try {
    const p = cockpit.getReminderFacts('2026-SV-021');
    await tickN();
    assert.deepEqual(started.slice().sort(), ['docs', 'lookup'], 'the checklist does not wait for the lookup');
    open('lookup'); await tickN();
    assert.deepEqual(started.slice().sort(), ['cm', 'docs', 'lookup', 'members'], 'the row and the member list start together');
    open('members'); await tickN();
    assert.ok(started.includes('files'), 'the member files start while the row is still out');
    assert.ok(!started.includes('family'), 'the pop-up never reads the family board');
    open('cm'); open('docs'); open('files');
    const facts = await p;
    assert.equal(facts.questionnaire.members.length, 1);
    started.length = 0;
    const q = cockpit.getCaseOverview('2026-SV-021');
    await tickN();
    assert.deepEqual(started.slice().sort(), ['docs', 'family', 'lookup'], 'the full overview starts the family board at once too');
    open('lookup'); await tickN();
    assert.ok(started.filter((x) => x === 'cm').length >= 2, 'the lead read starts beside the Client Master row, as soon as the case is found');
    free = true; Object.keys(gates).forEach(open);
    const o = await q;
    assert.equal(o.caseRef, '2026-SV-021');
  } finally { restore.reverse().forEach((r) => r()); }
});
