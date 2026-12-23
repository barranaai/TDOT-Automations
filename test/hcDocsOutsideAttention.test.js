'use strict';

// H & C, Faran 2026-12-24: documents are collected OUTSIDE the app (no checklist,
// no questionnaire, no Doc Uploaded %, no document reminders). The Needs-attention
// list must never flag such a case for anything document-related; every other
// case type behaves exactly as before, and non-document entries stay.

const test = require('node:test');
const assert = require('node:assert/strict');

const NA = require('../src/services/needsAttentionService');
const DR = require('../src/services/docReminderService');
const { isDocsOutsideApp } = require('../config/caseTypes');

const H = 3600 * 1000, D = 24 * H;
const NOW = Date.parse('2026-10-01T15:00:00Z');
const TODAY = '2026-10-01';
const dayN = (n) => DR._internal.dayPlus(TODAY, n);
const DCS = 'Document Collection Started';
const HC = 'H & C';
let seq = 0;
const note = (text, agoMs) => ({ id: `u${++seq}`, created_at: new Date(NOW - agoMs).toISOString(), text_body: text });

/** A Cases-board item as Monday returns it, with the reminder columns. */
function item({ id = String(5000 + (++seq)), name = 'Client One', createdAgo = 30 * D, ref = '2026-HC-001', caseType = HC, subType = '',
  stage = DCS, payment = 'Paid', paidDate = '', deadlineType = '', actualDeadline = '', pct = '', promised = '', updates = [] } = {}) {
  const cv = [
    ['text_mm142s49', ref], ['dropdown_mm0xd1qn', caseType], ['dropdown_mm0x4t91', subType], ['color_mm0x8faa', stage],
    ['color_mm0x9fnn', payment], ['date_mm0xgk76', paidDate], ['multiple_person_mm0xhmgk', ''], ['multiple_person_mm2nhsx1', ''],
    ['color_mm6w7cdd', deadlineType], ['date_mm33sj6t', actualDeadline], ['numeric_mm2njqk1', pct], ['date_mm1amqyr', ''],
    ['date_mm3t66pa', promised], ['color_mm0x9s08', ''],
  ].map(([cid, text]) => ({ id: cid, text, value: null }));
  return { id, name, created_at: new Date(NOW - createdAgo).toISOString(), group: { id: 'group_mm6sykds', title: 'September  2026' }, column_values: cv, updates };
}
const run = (items, checklist = {}) => NA.detect({ cases: items.map(NA.parseCase), checklist: new Map(Object.entries(checklist)), now: NOW });
const kinds = (entries) => entries.map((e) => e.kind).sort();

const DOC_KINDS = ['no-checklist', 'subtype', 'on-hold', 'not-started', 'dcs-no-checklist-rows', 'deadline-close-under-50', 'final-last-day-passed', 'auto-reminder-failed'];

test.beforeEach(() => { NA.io.now = () => NOW; NA._resetForTests(); });

test('the helper: "H & C" is docs-outside-app, other types are not', () => {
  assert.equal(isDocsOutsideApp(HC), true);
  assert.equal(isDocsOutsideApp('Visitor Visa'), false);
});

test('H & C at Document Collection, Paid, no rows, past grace → no "no checklist"; the same case as another type → listed as before', () => {
  const hc = run([item({ ref: 'R-HC' })], { 'R-HC': false });
  assert.deepEqual(kinds(hc), []);
  const vv = run([item({ ref: 'R-VV', caseType: 'Visitor Visa' })], { 'R-VV': false });
  assert.deepEqual(kinds(vv), ['no-checklist']);
});

test('H & C with a real deadline 2 days away and 10 % uploaded, no rows → neither "deadline close" nor "no checklist rows"; another type gets them', () => {
  const base = { deadlineType: 'Deadline', actualDeadline: dayN(2), pct: '10' };
  const hc = run([item({ ...base, ref: 'R-HC' })], { 'R-HC': false });
  assert.deepEqual(kinds(hc).filter((k) => DOC_KINDS.includes(k)), []);
  assert.deepEqual(kinds(hc), []);
  const vv = run([item({ ...base, ref: 'R-VV', caseType: 'Visitor Visa' })], { 'R-VV': false });
  assert.ok(kinds(vv).includes('deadline-close-under-50'), kinds(vv).join(','));
  assert.ok(kinds(vv).includes('no-checklist'), kinds(vv).join(','));
  // with rows present the other type still gets "deadline close" (unchanged)
  assert.deepEqual(kinds(run([item({ ...base, ref: 'R-VV', caseType: 'Visitor Visa' })], { 'R-VV': true })), ['deadline-close-under-50']);
});

test('H & C on a legacy-style "rows false + typed deadline" path: no "dcs-no-checklist-rows"; an imaginary promised date passed: no "deadline close"', () => {
  const imag = { deadlineType: 'Imaginary', promised: dayN(-1), pct: '5' };
  assert.deepEqual(kinds(run([item({ ...imag, ref: 'R-HC' })], { 'R-HC': false })), []);
  const vv = kinds(run([item({ ...imag, ref: 'R-VV', caseType: 'Visitor Visa' })], { 'R-VV': true }));
  assert.deepEqual(vv, ['deadline-close-under-50']);
  // a far deadline with no rows: nothing for H & C
  const far = { deadlineType: 'Deadline', actualDeadline: dayN(40), pct: '0' };
  assert.deepEqual(kinds(run([item({ ...far, ref: 'R-HC' })], { 'R-HC': false })), []);
});

test('an older H & C case under 50 % with no deadline: no softer "deadline not recorded" nudge (it reads Doc Uploaded %); another type still gets it', () => {
  const older = { createdAgo: 60 * D, pct: '20' };
  assert.deepEqual(kinds(run([item({ ...older, ref: 'R-HC' })], { 'R-HC': true })), []);
  assert.deepEqual(kinds(run([item({ ...older, ref: 'R-VV', caseType: 'Visitor Visa' })], { 'R-VV': true })), ['no-deadline']);
});

test('checklist warnings on an H & C case (re-seed failed, family not covered) are not listed; non-document warnings (sponsor email) stay', () => {
  const updates = [
    note('⚠️ Re-seed failed: something broke', 3 * D),
    note('⚠️ Family members not covered by this checklist — current Case Sub Type "(none)"', 3 * D),
    note('🤝 Sponsor portal email not sent automatically — no sponsor / inviter email is on the client record. Add it…', 2 * D),
  ];
  assert.deepEqual(kinds(run([item({ ref: 'R-HC', updates })], { 'R-HC': true })), ['sponsor-email']);
  const vv = kinds(run([item({ ref: 'R-VV', caseType: 'Visitor Visa', updates })], { 'R-VV': true }));
  assert.deepEqual(vv, ['other-warning', 'other-warning', 'sponsor-email']);
});

test('non-document entries stay for H & C: a new case with no deadline still gets "no-deadline"', () => {
  const fresh = { createdAgo: 2 * D, ref: 'R-HC' };
  const c = NA.parseCase(item(fresh));
  // the rule is keyed on created >= DEADLINE_SINCE (2026-11-07); move "now" and the creation past it
  const later = Date.parse('2026-12-01T15:00:00Z');
  c.created = later - 2 * D;
  const out = NA.detect({ cases: [c], checklist: new Map([['R-HC', false]]), now: later });
  assert.deepEqual(kinds(out), ['no-deadline']);
});

test('refsNeedingChecklist never asks the Documents board about an H & C case; other types are asked as before', () => {
  const refs = NA.refsNeedingChecklist([
    item({ ref: 'R-HC', stage: DCS }),
    item({ ref: 'R-HC2', stage: DCS, updates: [note('⚠️ Document checklist auto-seed FAILED for R-HC2 after 2 attempts', D)] }),
    item({ ref: 'R-VV', caseType: 'Visitor Visa', stage: DCS }),
  ].map(NA.parseCase));
  assert.deepEqual(refs, ['R-VV']);
});
