'use strict';

// 2026-HC-001 (12-24): two Client Master rows carried the same case number, and a
// case type with no document list reached Document Collection Started with an
// empty checklist, silently.
//  (Q2) the oldest row (the first holder of the number) is always used, whatever
//       order Monday sends: its client link opens; a later row's link is refused
//       (the portal's reads still go by case number — it would see the first
//       holder's documents); staff get the oldest row plus the shared count.
//  (Q4) when no checklist can be made, staff get one note on the case.

const test   = require('node:test');
const assert = require('node:assert/strict');

const mondayApi = require('../src/services/mondayApi');
const templateService = require('../src/services/templateService');
function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

const htmlQ = require('../src/services/htmlQuestionnaireService');
const { cmColumns: CMC } = require('../config/monday');

// Column ids as lookupCase reads them.
const REF = 'text_mm142s49';
function cmRow(id, name, ref, token, type = 'H & C') {
  return { id: String(id), name, column_values: [
    { id: REF, text: ref },
    { id: CMC && CMC.primaryCaseType ? CMC.primaryCaseType : 'dropdown_mm0xd1qn', text: type },
    { id: 'tokencol', text: token },
  ] };
}

// Read lookupCase's real column ids from its query, so the test never guesses them.
function lookupStub(rows, seen) {
  return async (q, vars) => {
    if (!/items_page_by_column_values/.test(q)) return {};
    seen.query = q; seen.vars = vars;
    const ids = [...q.matchAll(/"([a-z_0-9]+)"/g)].map((m) => m[1]);
    const [refId, typeId, subId, tokenId] = ids;
    const items = rows.map((r) => ({ id: r.id, name: r.name, column_values: [
      { id: refId, text: r.ref }, { id: typeId, text: r.type || 'H & C' }, { id: subId, text: '' }, { id: tokenId, text: r.token },
    ] }));
    return { items_page_by_column_values: { items } };
  };
}

const NEWER = { id: '2002', name: 'Later case', ref: '2026-HC-001', token: 'tok-later' };
const OLDER = { id: '1001', name: 'First holder', ref: '2026-HC-001', token: 'tok-first' };

test('lookupCase reads up to 10 rows, not 1', async () => {
  const seen = {};
  const restore = stub(mondayApi, 'query', lookupStub([OLDER], seen));
  try {
    const e = await htmlQ.lookupCase('2026-HC-001');
    assert.match(seen.query, /limit:\s*10\b/);
    assert.equal(e.itemId, OLDER.id);
    assert.equal(e.sharedCaseRef, 1);
  } finally { restore(); }
});

test('the first holder\'s link opens in either order; a later row\'s link is refused', async () => {
  for (const order of [[OLDER, NEWER], [NEWER, OLDER]]) {
    const restore = stub(mondayApi, 'query', lookupStub(order, {}));
    try {
      const p = await htmlQ.validateAccess('2026-HC-001', 'tok-first', { skipFormVersioning: true });
      assert.equal(p.itemId, OLDER.id); assert.equal(p.clientName, 'First holder');
      await assert.rejects(htmlQ.validateAccess('2026-HC-001', 'tok-later', { skipFormVersioning: true }), /Invalid or expired access token/,
        'never let a later row in: the portal would show it the first holder\'s documents');
      await assert.rejects(htmlQ.validateAccess('2026-HC-001', 'tok-wrong', { skipFormVersioning: true }), /Invalid or expired access token/);
    } finally { restore(); }
  }
});

test('staff (no token) get the oldest row and the shared count, in either order', async () => {
  for (const order of [[OLDER, NEWER], [NEWER, OLDER]]) {
    const restore = stub(mondayApi, 'query', lookupStub(order, {}));
    try {
      const s = await htmlQ.validateAccessForStaff('2026-HC-001', { skipFormVersioning: true });
      assert.equal(s.itemId, OLDER.id);
      assert.equal(s.sharedCaseRef, 2);
    } finally { restore(); }
  }
});

test('rows whose number is not exactly this one are ignored', async () => {
  const restore = stub(mondayApi, 'query', lookupStub([{ id: '5', name: 'Other', ref: '2026-HC-0011', token: 'x' }, OLDER], {}));
  try {
    const s = await htmlQ.lookupCase('2026-HC-001');
    assert.equal(s.itemId, OLDER.id);
    assert.equal(s.sharedCaseRef, 1);
  } finally { restore(); }
});

test('no row → null (Case not found), as before', async () => {
  const restore = stub(mondayApi, 'query', lookupStub([], {}));
  try {
    assert.equal(await htmlQ.lookupCase('2026-HC-999'), null);
    await assert.rejects(htmlQ.validateAccess('2026-HC-999', 't'), /Case not found/);
  } finally { restore(); }
});

test('the case page shows a red "Case number shared" pill only when shared', () => {
  const src = require('fs').readFileSync(require.resolve('../src/routes/adminCase.js'), 'utf8');
  assert.match(src, /Number\(d\.sharedCaseRef\) > 1\) pills \+= '<span class="pill red"/);
  const cockpit = require('fs').readFileSync(require.resolve('../src/services/caseCockpitService.js'), 'utf8');
  assert.match(cockpit, /sharedCaseRef:\s+core\._sharedCaseRef \|\| 1/);
  assert.match(cockpit, /'_sharedCaseRef'\]/, 'kept out of the reminder facts');
});

// ── Q4: the staff note when no checklist can be made ─────────────────────────
// "Appeal" (no list yet) is the example: "H & C" now keeps its documents outside
// the app and gets its own note (H & C, Faran 2026-12-24 — hcDocsOutsideChecklist.test.js).

function freshChecklist(templateFn) {
  const restoreT = stub(templateService, 'getTemplateItemsByCaseType', templateFn);
  delete require.cache[require.resolve('../src/services/checklistService')];
  const svc = require('../src/services/checklistService');
  return { svc, restore: () => { restoreT(); delete require.cache[require.resolve('../src/services/checklistService')]; } };
}

function seedStub(notes, existingBodies = []) {
  return async (q, vars) => {
    if (/query getItem/.test(q)) {
      return { items: [{ id: '777', name: 'First holder', column_values: [
        { id: 'text_mm142s49', text: '2026-HC-001' }, { id: 'dropdown_mm0xd1qn', text: 'Appeal' },
        { id: 'dropdown_mm0x4t91', text: '' }, { id: 'color_mm0xs7kp', text: 'No' },
      ] }] };
    }
    if (/updates\(limit:30\)/.test(q)) return { items: [{ updates: existingBodies.map((b) => ({ body: b })) }] };
    if (/create_update/.test(q)) { notes.push(vars.body); existingBodies.unshift(vars.body); return { create_update: { id: 'u' } }; }
    if (/change_multiple_column_values/.test(q)) throw new Error('must not mark the checklist applied');
    return {};
  };
}

test('empty template group → one staff note, Applied stays No, and a re-fire stays quiet', async () => {
  const { svc, restore } = freshChecklist(async () => []);
  const notes = [];
  const restoreM = stub(mondayApi, 'query', seedStub(notes));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Document checklist NOT created — the app has no document list for “Appeal” yet/);
    assert.match(notes[0], /info@tdotimm\.com/);
    assert.match(notes[0], /Re-seed Checklist → Run/);
    assert.match(notes[0], /checklist-blocked-no-list:appeal:;/);
  } finally { restoreM(); restore(); }
});

test('no template group at all → the same note', async () => {
  const { svc, restore } = freshChecklist(async () => { throw new Error('No template group found for case type "Appeal". Check the board.'); });
  const notes = [];
  const restoreM = stub(mondayApi, 'query', seedStub(notes));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(notes.length, 1);
  } finally { restoreM(); restore(); }
});

test('a Monday blip on the template read posts no note (as before)', async () => {
  const { svc, restore } = freshChecklist(async () => { throw new Error('socket hang up'); });
  const notes = [];
  const restoreM = stub(mondayApi, 'query', seedStub(notes));
  try {
    await svc.onDocumentCollectionStarted({ itemId: '777', boardId: 'b' });
    assert.equal(notes.length, 0);
  } finally { restoreM(); restore(); }
});
