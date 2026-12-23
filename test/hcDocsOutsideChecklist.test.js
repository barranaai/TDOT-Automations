'use strict';

// H & C, Faran 2026-12-24: "H & C" has NO document checklist in the app on purpose —
// staff email the client a OneDrive folder link and the checklist by hand. At
// Document Collection Started the app seeds nothing and posts ONE staff note; the
// staff Re-seed refuses with a clear reason. Every other case type is unchanged.

const test   = require('node:test');
const assert = require('node:assert/strict');

const mondayApi         = require('../src/services/mondayApi');
const templateService   = require('../src/services/templateService');
const executionService  = require('../src/services/executionService');
const oneDriveService   = require('../src/services/oneDriveService');
const caseSchemaService = require('../src/services/caseSchemaService');
const htmlQ             = require('../src/services/htmlQuestionnaireService');
const { isDocsOutsideApp } = require('../config/caseTypes');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

const NOTE = '⚠️ <b>This case type has no checklist in the app.</b> Share the client\'s OneDrive folder link and send the checklist by email. The app does not track these documents. Move the stage by hand when ready.';

// Load checklistService fresh AFTER the stubs (it destructures some imports at load).
function harness({ templateItems = [] } = {}) {
  const calls = { template: 0, lookup: 0, folders: 0, exec: 0 };
  const restores = [
    stub(templateService, 'getTemplateItemsByCaseType', async () => { calls.template++; return templateItems; }),
    stub(caseSchemaService, 'lookup', () => { calls.lookup++; return null; }),
    stub(oneDriveService, 'createClientFolders', async () => { calls.folders++; return {}; }),
    stub(executionService, 'createMissingExecutionItems', async () => { calls.exec++; return { created: templateItems.length, skipped: 0 }; }),
    stub(htmlQ, 'seedQuestionnairePrefill', async () => {}),
  ];
  delete require.cache[require.resolve('../src/services/checklistService')];
  const svc = require('../src/services/checklistService');
  return { svc, calls, restore: () => { restores.forEach((r) => r()); delete require.cache[require.resolve('../src/services/checklistService')]; } };
}

function mondayStub({ type, notes, applied, existingBodies = [] }) {
  return async (q, vars) => {
    if (/query getItem/.test(q)) {
      const ids = [...q.matchAll(/"([a-z_0-9]+)"/g)].map((m) => m[1]);
      const [refId, typeId, subId, appliedId] = ids;
      return { items: [{ id: '777', name: 'Test Client', column_values: [
        { id: refId, text: '2026-HC-001' }, { id: typeId, text: type },
        { id: subId, text: '' }, { id: appliedId, text: 'No' },
      ] }] };
    }
    if (/items_page_by_column_values/.test(q)) {
      const ids = [...q.matchAll(/"([a-z_0-9]+)"/g)].map((m) => m[1]);
      const [typeId, subId] = ids;
      return { items_page_by_column_values: { items: [{ id: '777', name: 'Test Client', column_values: [
        { id: typeId, text: type }, { id: subId, text: '' },
      ] }] } };
    }
    if (/updates\(limit:30\)/.test(q)) return { items: [{ updates: existingBodies.map((b) => ({ body: b })) }] };
    if (/create_update/.test(q)) { notes.push(vars.body); existingBodies.unshift(vars.body); return { create_update: { id: 'u' } }; }
    if (/change_multiple_column_values/.test(q)) { applied.push(vars.colValues); return { change_multiple_column_values: { id: '777' } }; }
    return {};
  };
}

test('the helper: H & C is outside the app, Appeal is not', () => {
  assert.equal(isDocsOutsideApp('H & C'), true);
  assert.equal(isDocsOutsideApp('Appeal'), false);
});

test('H & C at DCS: one note, nothing seeded, Applied untouched, no template lookup; a re-fire stays quiet', async () => {
  const { svc, calls, restore } = harness({ templateItems: [{ documentCategory: 'Identity', caseSubType: '' }] });
  const notes = [], applied = [];
  const restoreM = stub(mondayApi, 'query', mondayStub({ type: 'H & C', notes, applied }));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(notes.length, 1);
    assert.ok(notes[0].startsWith(NOTE), notes[0]);
    assert.match(notes[0], /<span style="display:none">checklist-docs-outside-app<\/span>/);
    assert.doesNotMatch(notes[0], /info@tdotimm\.com|checklist-blocked-no-list/);
    assert.equal(applied.length, 0, 'Checklist Template Applied is not marked');
    assert.deepEqual(calls, { template: 0, lookup: 0, folders: 0, exec: 0 });
  } finally { restoreM(); restore(); }
});

test('H & C with the note already on the case posts nothing', async () => {
  const { svc, restore } = harness();
  const notes = [], applied = [];
  const restoreM = stub(mondayApi, 'query', mondayStub({ type: ' h & c ', notes, applied,
    existingBodies: ['older <span style="display:none">checklist-docs-outside-app</span>'] }));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(notes.length, 0);
    assert.equal(applied.length, 0);
  } finally { restoreM(); restore(); }
});

test('a normal case type still seeds from the Template Board and marks Applied (unchanged)', async () => {
  const { svc, calls, restore } = harness({ templateItems: [{ documentCategory: 'Identity', caseSubType: '' }] });
  const notes = [], applied = [];
  const restoreM = stub(mondayApi, 'query', mondayStub({ type: 'Appeal', notes, applied }));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(calls.template, 1);
    assert.equal(calls.folders, 1);
    assert.equal(calls.exec, 1);
    assert.ok(applied.some((v) => /"label":"Yes"/.test(v)), 'Applied → Yes');
    assert.equal(notes.filter((n) => n.includes('checklist-docs-outside-app')).length, 0);
  } finally { restoreM(); restore(); }
});

test('Re-seed refuses H & C with a clear staff reason (not NO_SCHEMA), before any schema lookup', async () => {
  const { svc, calls, restore } = harness();
  const notes = [], applied = [];
  const restoreM = stub(mondayApi, 'query', mondayStub({ type: 'H & C', notes, applied }));
  try {
    await assert.rejects(svc.reseedByCaseRef('2026-HC-001'), (err) => {
      assert.equal(err.code, 'DOCS_OUTSIDE_APP');
      assert.match(err.message, /has no checklist in the app/);
      assert.match(err.message, /OneDrive folder link/);
      return true;
    });
    assert.equal(calls.lookup, 0);
    assert.equal(applied.length, 0);
  } finally { restoreM(); restore(); }
});

test('Re-seed of another type with no schema still fails NO_SCHEMA (unchanged)', async () => {
  const { svc, restore } = harness();
  const notes = [], applied = [];
  const restoreM = stub(mondayApi, 'query', mondayStub({ type: 'Appeal', notes, applied }));
  try {
    await assert.rejects(svc.reseedByCaseRef('2026-HC-001'), (err) => err.code === 'NO_SCHEMA');
  } finally { restoreM(); restore(); }
});
