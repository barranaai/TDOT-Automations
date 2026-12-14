'use strict';

// Case Sub Type changed after the document checklist was built (2026-SOWP-025,
// Faran chose A 2026-12-14): ONE staff note on the Client Master item saying to
// set Re-seed Checklist to Run — no re-seed, no other write. Driven through the
// real Monday reads (mondayApi.query stubbed) and the real variant check the
// family add uses (familyMemberService.checklistVariantMismatch).

const test   = require('node:test');
const assert = require('node:assert/strict');

const mondayApi = require('../src/services/mondayApi');
const svc       = require('../src/services/subtypeChangeNoteService');
const { slugUpper } = require('../src/services/seedPlanner')._internal;

const CEC_EE = 'Canadian Experience Class (EE after ITA)';
const ACC = 'CEC Accompanying Spouse & Child', SINGLE = 'CEC Single Applicant';
const rowsOf = (caseType, subType, n, status = '') => Array.from({ length: n }, (_, i) => ({
  intake: `code:${slugUpper(caseType)}-${slugUpper(subType)}-PRINCIPAL-APPLICANT-DOC${i}-001`, subType, status }));

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

function harness({ applied = 'Yes', caseType = CEC_EE, subType = ACC, caseRef = '2026-CEC-EE-900', rows = rowsOf(CEC_EE, SINGLE, 11),
  failCase = false, failShape = false, failNote = false, env = undefined, migrate = undefined, reseed = '' } = {}) {
  const cur = { applied, caseType, subType, caseRef, rows, reseed };   // h.set({...}) changes what Monday returns next
  const calls = { reads: 0, caseReads: 0, shapeReads: 0, notes: [], writes: [] };
  const fn = async (q, vars) => {
    if (/mutation/.test(q)) {
      calls.writes.push(q);
      if (/create_update/.test(q)) { if (failNote) throw new Error('note refused'); calls.notes.push(vars); return { create_update: { id: '1' } }; }
      return {};
    }
    calls.reads++;
    if (/items_page_by_column_values/.test(q)) {
      calls.shapeReads++;
      if (failShape) throw new Error('monday down');
      return { items_page_by_column_values: { items: cur.rows.map((r) => ({ column_values: [
        { id: 'text_mm0zfsp1', text: r.intake }, { id: 'text_mm17zdy7', text: r.subType }, { id: 'color_mm0zwgvr', text: r.status }] })) } };
    }
    calls.caseReads++;
    if (failCase) throw new Error('monday down');
    return { items: [{ column_values: [
      { id: 'color_mm0xs7kp', text: cur.applied }, { id: 'dropdown_mm0xd1qn', text: cur.caseType },
      { id: 'dropdown_mm0x4t91', text: cur.subType }, { id: 'text_mm142s49', text: cur.caseRef },
      { id: 'color_mm47h11c', text: cur.reseed }] }] };
  };
  const saved = { SUBTYPE_CHANGE_NOTE: process.env.SUBTYPE_CHANGE_NOTE, CHECKLIST_VARIANT_MIGRATE: process.env.CHECKLIST_VARIANT_MIGRATE };
  if (env === undefined) delete process.env.SUBTYPE_CHANGE_NOTE; else process.env.SUBTYPE_CHANGE_NOTE = env;
  if (migrate === undefined) delete process.env.CHECKLIST_VARIANT_MIGRATE; else process.env.CHECKLIST_VARIANT_MIGRATE = migrate;
  svc._recent.clear();
  const warn = console.warn, log = console.log;
  console.warn = () => {}; console.log = () => {};
  const undo = stub(mondayApi, 'query', fn);
  return { calls, set: (o) => Object.assign(cur, o), restore: () => {
    undo(); console.warn = warn; console.log = log; svc._recent.clear();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  } };
}

const CHANGE = { itemId: '555', newSub: ACC, prevSub: SINGLE };

test('Sub Type changed on a checklist built for another Sub Type: ONE note, nothing else written', async () => {
  const h = harness();
  try {
    const r = await svc.noteSubTypeChange(CHANGE);
    assert.deepEqual(r, { noted: true, from: SINGLE, to: ACC, noSchema: false });
    assert.equal(h.calls.notes.length, 1);
    assert.equal(h.calls.writes.length, 1, 'the note is the only write — no re-seed, no column change');
    assert.equal(h.calls.reads, 2, 'one case read + one checklist read');
    assert.equal(h.calls.notes[0].i, '555');
    assert.equal(h.calls.notes[0].b,
      '⚠️ <b>Case Sub Type changed after the document checklist was built.</b> The document checklist was built for "CEC Single Applicant"; the case now says "CEC Accompanying Spouse &amp; Child". Nothing has changed for the client yet. To update it, set <b>Re-seed Checklist</b> to <b>Run</b> on this case\'s Client Master row — documents already uploaded are kept; the ones also on the new list are moved over, and any others are listed in a "Checklist moved" note to check.');
  } finally { h.restore(); }
});

test('the move switched off (CHECKLIST_VARIANT_MIGRATE=0): the note never promises a move', async () => {
  const h = harness({ migrate: '0' });
  try {
    await svc.noteSubTypeChange(CHANGE);
    assert.match(h.calls.notes[0].b, /documents already uploaded are kept\.$/);
    assert.doesNotMatch(h.calls.notes[0].b, /moved over/);
  } finally { h.restore(); }
});

test('the new Sub Type has no automatic checklist: correct it if wrong, tell an admin if right (a re-seed would fail)', async () => {
  const h = harness({ subType: 'Not A Real Sub Type' });
  try {
    const r = await svc.noteSubTypeChange({ itemId: '555', newSub: 'Not A Real Sub Type', prevSub: SINGLE });
    assert.equal(r.noSchema, true);
    assert.match(h.calls.notes[0].b, /The new Case Sub Type "Not A Real Sub Type" has no automatic checklist\. If it is wrong, correct it, then set <b>Re-seed Checklist<\/b> to <b>Run<\/b> on this case's Client Master row — documents already uploaded are kept; the ones also on the new list are moved over/);
    assert.match(h.calls.notes[0].b, /If it is right, tell an admin: the checklist cannot be updated automatically for this Sub Type\.$/);
    assert.doesNotMatch(h.calls.notes[0].b, /on this row|Once it is/);
  } finally { h.restore(); }
});

test('rows already match the new Sub Type (a re-seed ran, or a change back): no note', async () => {
  const h = harness({ rows: rowsOf(CEC_EE, ACC, 11) });
  try {
    const r = await svc.noteSubTypeChange(CHANGE);
    assert.equal(r.skipped, 'rows match the Sub Type'); assert.equal(h.calls.notes.length, 0);
  } finally { h.restore(); }
  // leftover old rows the client uploaded to, beside the current list: harmless, no note
  const left = harness({ rows: [...rowsOf(CEC_EE, ACC, 11), ...rowsOf(CEC_EE, SINGLE, 2, 'Received')] });
  try { const r = await svc.noteSubTypeChange(CHANGE); assert.equal(r.skipped, 'rows match the Sub Type'); assert.equal(left.calls.notes.length, 0); } finally { left.restore(); }
});

test('checklist not built (applied No / blank): no note and no checklist read — the resume path owns it', async () => {
  for (const applied of ['No', '']) {
    const h = harness({ applied });
    try {
      const r = await svc.noteSubTypeChange(CHANGE);
      assert.equal(r.skipped, 'checklist not built');
      assert.equal(h.calls.notes.length, 0); assert.equal(h.calls.shapeReads, 0);
    } finally { h.restore(); }
  }
});

test('no checklist rows / a Template-board checklist: no note', async () => {
  const none = harness({ rows: [] });
  try { const r = await svc.noteSubTypeChange(CHANGE); assert.equal(r.skipped, 'no checklist rows'); assert.equal(none.calls.notes.length, 0); } finally { none.restore(); }
  const tmpl = harness({ rows: [{ intake: '123456', subType: SINGLE, status: '' }, ...rowsOf(CEC_EE, SINGLE, 3)] });
  try { const r = await svc.noteSubTypeChange(CHANGE); assert.match(r.skipped, /template/); assert.equal(tmpl.calls.notes.length, 0); } finally { tmpl.restore(); }
});

test('a read that fails gives no note (fail quiet), and Monday\'s retry may still note it', async () => {
  const c = harness({ failCase: true });
  try {
    const r = await svc.noteSubTypeChange(CHANGE);
    assert.match(r.skipped, /case read failed/); assert.equal(c.calls.notes.length, 0); assert.equal(c.calls.shapeReads, 0);
  } finally { c.restore(); }
  const s = harness({ failShape: true });
  try {
    const r = await svc.noteSubTypeChange(CHANGE);
    assert.match(r.skipped, /checklist read failed/); assert.equal(s.calls.notes.length, 0);
    assert.equal(svc._recent.size, 0, 'a failed read leaves no duplicate key');
  } finally { s.restore(); }
});

test('duplicate webhook deliveries of one change give ONE note (the second makes no Monday call)', async () => {
  const h = harness();
  try {
    const [a, b] = await Promise.all([svc.noteSubTypeChange(CHANGE), svc.noteSubTypeChange(CHANGE)]);
    const c = await svc.noteSubTypeChange({ ...CHANGE, newSub: ` ${ACC.toUpperCase()} ` });
    assert.equal(h.calls.notes.length, 1);
    assert.deepEqual([a.noted, b.skipped, c.skipped], [true, 'duplicate delivery', 'duplicate delivery']);
    assert.equal(h.calls.reads, 2);
  } finally { h.restore(); }
});

test('A→B, B→A, A→B within the window: each is a new change, not a duplicate (re-seeded in between)', async () => {
  const h = harness();   // rows built for SINGLE, case says ACC
  try {
    assert.equal((await svc.noteSubTypeChange(CHANGE)).noted, true);                 // A→B
    h.set({ rows: rowsOf(CEC_EE, ACC, 11), subType: SINGLE });                      // re-seeded to B, then B→A
    assert.equal((await svc.noteSubTypeChange({ itemId: '555', newSub: SINGLE, prevSub: ACC })).noted, true);
    h.set({ rows: rowsOf(CEC_EE, SINGLE, 11), subType: ACC });                      // re-seeded to A, then A→B again
    assert.equal((await svc.noteSubTypeChange(CHANGE)).noted, true);
    assert.equal(h.calls.notes.length, 3);
    assert.equal(svc._recent.size, 1, 'one key per item');
  } finally { h.restore(); }
});

test('staff already set Re-seed Checklist to Run: no note (the rows may be mid-re-seed), no extra read', async () => {
  const h = harness({ reseed: 'Run' });
  try {
    const r = await svc.noteSubTypeChange(CHANGE);
    assert.equal(r.skipped, 're-seed already running');
    assert.equal(h.calls.notes.length, 0); assert.equal(h.calls.reads, 1, 'the Re-seed column comes in the same case read');
  } finally { h.restore(); }
  for (const reseed of ['Done ✓', 'Failed ⚠', '']) {
    const d = harness({ reseed });
    try { assert.equal((await svc.noteSubTypeChange(CHANGE)).noted, true, `"${reseed}"`); } finally { d.restore(); }
  }
});

test('the key expires: the same change much later is checked again', async () => {
  const h = harness();
  const now = stub(svc.io, 'now', () => 1_000_000);
  try {
    await svc.noteSubTypeChange(CHANGE);
    svc.io.now = () => 1_000_000 + svc.RECENT_MS + 1;
    await svc.noteSubTypeChange(CHANGE);
    assert.equal(h.calls.notes.length, 2);
  } finally { now(); h.restore(); }
});

test('switch off (SUBTYPE_CHANGE_NOTE=off): no note and not a single Monday call', async () => {
  for (const env of ['off', '0', 'false', 'no', ' OFF ']) {
    const h = harness({ env });
    try {
      const r = await svc.noteSubTypeChange(CHANGE);
      assert.equal(r.skipped, 'switch off');
      assert.equal(h.calls.reads + h.calls.writes.length, 0, `"${env}"`);
    } finally { h.restore(); }
  }
  // unset / on = on (default ON)
  for (const env of [undefined, 'on', '1', '']) {
    const h = harness({ env });
    try { assert.equal((await svc.noteSubTypeChange(CHANGE)).noted, true, `"${env}"`); } finally { h.restore(); }
  }
});

test('the Case Type itself changed (rows of another Case Type): no note — never called a Sub Type change', async () => {
  const h = harness({ caseType: 'PGWP', subType: 'Single Applicant', rows: rowsOf(CEC_EE, ACC, 11) });
  try {
    const r = await svc.noteSubTypeChange({ itemId: '555', newSub: 'Single Applicant', prevSub: ACC });
    assert.equal(r.skipped, 'built for another Case Type');
    assert.equal(h.calls.notes.length, 0);
  } finally { h.restore(); }
});

test('not a real change, or the case moved on to yet another Sub Type: no note', async () => {
  const h = harness();
  try {
    assert.equal((await svc.noteSubTypeChange({ itemId: '555', newSub: '', prevSub: SINGLE })).skipped, 'not a real change');
    assert.equal((await svc.noteSubTypeChange({ itemId: '555', newSub: SINGLE, prevSub: ` ${SINGLE} ` })).skipped, 'not a real change');
    assert.equal(h.calls.reads, 0);
    assert.equal((await svc.noteSubTypeChange({ itemId: '555', newSub: 'CEC Something Else', prevSub: SINGLE })).skipped, 'Sub Type changed again since');
    assert.equal(h.calls.notes.length, 0);
  } finally { h.restore(); }
});

test('Sub Type names are HTML-escaped in the note', () => {
  const b = svc.noteText({ from: '<script>x</script> & "A"', to: "O'Brien <b>", noSchema: true, migrate: true });
  assert.doesNotMatch(b, /<script>|O'Brien <b>/);
  assert.match(b, /"&lt;script&gt;x&lt;\/script&gt; &amp; &quot;A&quot;"/);
  assert.match(b, /"O&#39;Brien &lt;b&gt;"/);
});

test('the webhook: the note runs after the resume settles (afterResume), inside the real-change guard, after the sponsor call', () => {
  const src = require('fs').readFileSync(require.resolve('../src/routes/mondayWebhook'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const i = code.indexOf('CASE_SUB_TYPE_COL_ID) {');
  const branch = code.slice(i, code.indexOf('CASE_TYPE_COL_ID) {', i));
  const guard = branch.indexOf('newSub && newSub !== prevSub');
  const resume = branch.indexOf("const subResume = require('../services/checklistService').resumeSeedingAfterSubType");
  const note = branch.indexOf("require('../services/subtypeChangeNoteService').afterResume(subResume, { itemId: pulseId, newSub, prevSub });");
  const close = branch.indexOf('\n      }', note);
  assert.ok(guard !== -1 && resume > guard && note > resume && close > note, 'guard → resume → note, inside the if block');
});

test('afterResume: skips a case the resume seeded; notes otherwise; never rejects', async () => {
  const calls = [];
  const h = harness();
  try {
    assert.equal((await svc.afterResume(Promise.resolve({ resumed: true, seeded: true }), CHANGE)).skipped, 'the resume seeded it');
    assert.equal(h.calls.reads, 0);
    assert.equal((await svc.afterResume(Promise.resolve({ skipped: 'checklist already applied' }), CHANGE)).noted, true);
    assert.equal((await svc.afterResume(Promise.resolve(undefined), { ...CHANGE, newSub: 'x' })).skipped, 'Sub Type changed again since');
  } finally { h.restore(); }
  const bad = harness();
  const err = console.error; console.error = (...a) => calls.push(a);
  const st = stub(svc.io, 'enabled', () => { throw new Error('boom'); });
  try { assert.match((await svc.afterResume(Promise.resolve({}), CHANGE)).skipped, /error: boom/); assert.equal(calls.length, 1); }
  finally { st(); console.error = err; bad.restore(); }
});

test('the shared variant check is the family add\'s own (one read of the rows, one rule)', () => {
  const fam = require('../src/services/familyMemberService');
  assert.equal(typeof fam.checklistVariantMismatch, 'function');
  const shape = (rows) => ({ templateRows: 0, schema: rows.map((r) => ({ code: r.intake.slice(5), subType: r.subType, status: r.status })) });
  assert.equal(fam.checklistVariantMismatch(shape(rowsOf(CEC_EE, ACC, 3)), { caseType: CEC_EE, subType: ACC }), null);
  assert.deepEqual(fam.checklistVariantMismatch(shape(rowsOf(CEC_EE, SINGLE, 3)), { caseType: CEC_EE, subType: ACC }), { manual: 'subtype', from: SINGLE, to: ACC });
  assert.deepEqual(fam.checklistVariantMismatch({ templateRows: 2, schema: [] }, { caseType: CEC_EE, subType: ACC }), { manual: 'template' });
});
