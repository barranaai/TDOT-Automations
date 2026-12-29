'use strict';

// A client save names the form it is for, and that name comes from the request. Until 2026-12-29 any name was
// taken: a made-up one left a stray answers file in the client's folder, "primary-flags" replaced the officer's
// notes, and the answers of every waiting draft PDF were held in memory. Everything here is made up and in memory.

const test   = require('node:test');
const assert = require('node:assert/strict');

process.env.DRAFT_PDF_THROTTLE_MS = '40';
const oneDrive = require('../src/services/oneDriveService');
const svc      = require('../src/services/htmlQuestionnaireService');
const pdfSvc   = require('../src/services/questionnairePdfService');
const router   = require('../src/routes/htmlQuestionnaireForm');

const REF    = '2026-TEST-901';
const file   = (key, ext = 'json') => `questionnaire-${REF}-${key}.${ext}`;
const LIST   = `questionnaire-members-${REF}.json`;
const FIELDS = [{ section: 'Part One', label: 'Full name', key: 'a1', value: 'Made Up Person' }];
const saved  = (value) => Buffer.from(JSON.stringify({ fields: [{ ...FIELDS[0], value }], formFile: '' }));

/** Runs `fn` over made-up storage; `down(filename)` = reading that file fails. */
async function world({ files = {}, members = null, down = () => false }, fn) {
  const store = new Map(Object.entries(files));
  if (members) store.set(LIST, Buffer.from(JSON.stringify({ members: members.map((key) => ({ key, type: 'x', label: key })) })));
  const reads = [], writes = [], pdfs = [], marked = [];
  const undo = [];
  const stub = (o, k, v) => { const was = o[k]; o[k] = v; undo.push(() => { o[k] = was; }); };
  stub(oneDrive, 'readFile', async ({ filename }) => { reads.push(filename); if (down(filename)) throw new Error('made-up outage'); return store.get(filename) || null; });
  stub(oneDrive, 'uploadFile', async ({ filename, buffer }) => { writes.push(filename); store.set(filename, buffer); return { id: 'x' }; });
  stub(oneDrive, 'ensureClientFolder', async () => ({ id: 'f' }));
  stub(oneDrive, 'listFiles', async () => []);
  stub(svc, 'validateAccess', async () => ({ itemId: '9001', clientName: 'Made Up Person', caseType: 'X', caseSubType: '', formFiles: { primary: '99. Made Up.html', additional: '98. Made Up.html' } }));
  stub(svc, 'syncProgressToMonday', () => {});
  stub(svc, 'markSubmitted', async () => { marked.push('one'); });
  stub(svc, 'markAllSubmitted', async () => { marked.push('all'); });
  stub(pdfSvc, 'scheduleDraftPdf', (p) => { pdfs.push(p.formKey); });
  for (const k of ['log', 'warn', 'error']) stub(console, k, () => {});
  const post = async (name, body) => {
    const layer = router.stack.find((l) => l.route && l.route.path === `/:caseRef/${name}` && l.route.methods.post);
    const out = { status: 200, body: null };
    const res = { status(c) { out.status = c; return res; }, json(j) { out.body = j; return res; } };
    await layer.route.stack.at(-1).handle({ params: { caseRef: REF }, body: { token: 't', ...body }, query: {}, headers: {}, cookies: {} }, res);
    return out;
  };
  try { return await fn({ store, reads, writes, pdfs, marked, post,
    save:   (formKey) => post('save',   { formKey, completionPct: 40, fields: FIELDS }),
    submit: (formKey) => post('submit', { formKey, completionPct: 90, fields: FIELDS }),
    all:    (...keys) => post('submit-all', { members: keys.map((formKey) => ({ formKey, completionPct: 90, total: 10, filled: 9, fields: FIELDS })) }) }); }
  finally { undo.reverse().forEach((u) => u()); }
}
const REFUSED = { status: 409, body: { error: svc.STALE_EDITION_MESSAGE, reload: true } };

test('a made-up form name is refused on every save route, and nothing is written, scheduled or marked submitted', async () => {
  for (const members of [null, ['primary', 'spouse']]) {
    for (const name of ['nope', 'child-9', 'nope-additional', 'constructor', '__proto__', 'members']) {
      await world({ members }, async (w) => {
        assert.deepEqual(await w.save(name), REFUSED, `save ${name}`);
        assert.deepEqual(await w.submit(name), REFUSED, `submit ${name}`);
        assert.deepEqual(await w.all('primary', name), REFUSED, `submit-all ${name}: refused before the first member is saved`);
        assert.deepEqual([w.writes, w.pdfs, w.marked], [[], [], []], name);
      });
    }
  }
});

test('a save can never reach the officer\'s notes file, nor a real file under another spelling', async () => {
  for (const name of ['primary-flags', 'spouse-flags', 'primary-FLAGS', 'Primary', 'SPOUSE']) {
    const files = { [file(name)]: Buffer.from('{"a1":{"comment":"officer note"}}') };
    // …even when a person of that very name were on the list, and when the list cannot be read
    for (const more of [{ members: ['primary', 'spouse'] }, { members: ['primary', name] }, { down: (f) => f === LIST }]) {
      await world({ files, ...more }, async (w) => {
        assert.deepEqual(await w.save(name), REFUSED, name);
        assert.deepEqual(await w.submit(name), REFUSED, name);
        assert.deepEqual(await w.all(name), REFUSED, name);
        assert.deepEqual(w.writes, [], name);
      });
    }
  }
});

test('every form the page shows is saved: the principal\'s own, and each listed person\'s, with or without the second form', async () => {
  await world({}, async (w) => {   // no members list at all
    for (const name of ['primary', 'primary-additional', 'additional']) assert.equal((await w.save(name)).status, 200, name);
    assert.ok(!w.reads.includes(LIST), 'the principal\'s own forms cost no look at the list');
  });
  const people = ['spouse', 'worker-spouse', 'sponsor', 'child-1', 'child-12', 'parent-2', 'sibling-1', 'a-name-staff-chose'];
  await world({ members: ['primary', ...people] }, async (w) => {
    for (const p of people) for (const name of [p, `${p}-additional`]) {
      assert.equal((await w.save(name)).status, 200, name);
      assert.ok(w.writes.includes(file(name)), name);
      assert.equal((await w.submit(name)).status, 200, name);
    }
    assert.equal((await w.all('primary', ...people)).status, 200);
    assert.equal(w.marked.filter((m) => m === 'all').length, 1);
  });
  // the list is looked at for the first save of a person's form only
  await world({ members: ['primary', 'spouse'] }, async (w) => {
    await w.save('spouse'); await w.save('spouse'); await w.save('spouse');
    assert.equal(w.reads.filter((f) => f === LIST).length, 1);
  });
});

test('a person taken off the case who already has answers can still be saved — also when only the old CSV file holds them', async () => {
  for (const files of [{ [file('child-3')]: saved('before') }, { [file('child-3', 'csv')]: Buffer.from('Section,Label,Key,Value\n') }]) {
    await world({ files, members: ['primary'] }, async (w) => {
      assert.equal((await w.save('child-3')).status, 200);
      assert.equal((await w.all('primary', 'child-3')).status, 200);
    });
  }
});

test('submit-all: a member without answers is refused, and no raw name goes on to the submission (nor to its PDF)', async () => {
  const good = { formKey: 'primary', completionPct: 90, total: 10, filled: 9, fields: FIELDS };
  await world({ members: ['primary', 'spouse'] }, async (w) => {
    for (const fields of [undefined, null, 'x', {}]) {
      for (const formKey of ['spouse', 'primary-flags', '/../../../Another Person - 2026-TEST-777/Questionnaire/questionnaire-2026-TEST-777-primary']) {
        const out = await w.post('submit-all', { members: [good, { ...good, formKey, fields }] });
        assert.deepEqual(out, { status: 400, body: { error: 'members must be a non-empty array of { formKey, fields, completionPct }' } });
      }
    }
    assert.deepEqual(await w.all('primary', '/../../x/primary'), REFUSED);
    assert.deepEqual([w.writes, w.marked], [[], []]);
    let handed; const was = svc.markAllSubmitted; svc.markAllSubmitted = async (a) => { handed = a.memberSubmissions; };
    try { assert.equal((await w.all('primary', '/spo/use')).status, 200); } finally { svc.markAllSubmitted = was; }
    assert.deepEqual(handed.map((m) => m.formKey), ['primary', 'spouse']);
    assert.deepEqual(handed[0], good, 'everything else is handed on as it was sent');
  });
});

test('a storage failure never refuses a client: an unreadable list lets the save through, an unreadable answers file says try again', async () => {
  await world({ down: (f) => f === LIST }, async (w) => {
    assert.equal((await w.save('spouse')).status, 200);
    assert.equal((await w.all('primary', 'child-1')).status, 200);
  });
  await world({ members: ['primary'], down: (f) => f === file('spouse', 'csv') }, async (w) => {
    assert.equal((await w.save('spouse')).status, 503);
    assert.equal((await w.all('spouse')).status, 503);
    assert.deepEqual(w.writes, []);
  });
});

test('a submitted PDF is never replaced by a draft: a waiting one is dropped, one being made finishes first', async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const p = { caseRef: REF, clientName: 'Made Up Person', formLabel: 'F', memberLabel: 'x', completionPct: 90, fields: FIELDS, savedAt: new Date().toISOString() };
  const schedule = pdfSvc.scheduleDraftPdf;   // the real one: world() replaces it
  const covers = [];
  await world({ files: { [file('primary')]: saved('x'), [file('spouse')]: saved('x') } }, async (w) => {
    const upload = oneDrive.uploadFile;
    let slow = 0;
    const log = console.log; console.log = (m) => { const k = /Saved (submission|draft) PDF → questionnaire-2026-TEST-901-(\w+)/.exec(String(m)); if (k) covers.push(`${k[1]} ${k[2]}`); };
    oneDrive.uploadFile = async (a) => { if (slow) { const ms = slow; slow = 0; await wait(ms); } return upload(a); };
    try {
      // autosave, then submit: the waiting draft never comes; another person's own draft still does
      schedule({ ...p, formKey: 'primary' }); schedule({ ...p, formKey: 'spouse' });
      await pdfSvc.generateAndSaveSubmissionPdf({ ...p, formKey: 'primary' });
      await wait(150);
      assert.deepEqual(covers.splice(0), ['submission primary', 'draft spouse']);
      // Save Progress, then submit while its draft is still being stored: the submission is stored last
      slow = 60;
      schedule({ ...p, formKey: 'primary' }, { immediate: true });
      await pdfSvc.generateAndSaveSubmissionPdf({ ...p, formKey: 'primary' });
      assert.deepEqual(covers.splice(0), ['draft primary', 'submission primary']);
      // a save after the submission makes its draft as before
      schedule({ ...p, formKey: 'primary' }); await wait(150);
      assert.deepEqual(covers.splice(0), ['draft primary']);
    } finally { console.log = log; oneDrive.uploadFile = upload; }
  });
});

test('the answers are not held while a draft PDF waits: it is made from the saved file, with the latest details', async () => {
  const made = [];
  const was = pdfSvc.generateAndSaveSubmissionPdf;
  pdfSvc.generateAndSaveSubmissionPdf = async (p) => { made.push(p); };
  try {
    const p = { caseRef: REF, formKey: 'primary', clientName: 'Made Up Person', completionPct: 10, fields: FIELDS, savedAt: 't1' };
    pdfSvc.scheduleDraftPdf(p);
    pdfSvc.scheduleDraftPdf({ ...p, completionPct: 20, savedAt: 't2' });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(made.length, 1);
    assert.deepEqual([made[0].fields, made[0].completionPct, made[0].submittedAt, made[0].submitted], [undefined, 20, 't2', false]);
    assert.equal(p.fields, FIELDS, 'the caller\'s own object is left alone');
  } finally { pdfSvc.generateAndSaveSubmissionPdf = was; }

  // and the generator, given no answers, prints those in the file
  await world({ files: { [file('primary')]: saved('From the file') } }, async (w) => {
    await pdfSvc.generateAndSaveSubmissionPdf({ clientName: 'Made Up Person', caseRef: REF, formKey: 'primary', formLabel: 'F', memberLabel: 'Primary Applicant', completionPct: 20, submitted: false });
    assert.deepEqual([w.reads, w.writes], [[file('primary')], [file('primary', 'pdf')]]);
  });
  // one failed read does not lose it
  let failed = 0;
  await world({ files: { [file('primary')]: saved('x') }, down: () => failed++ === 0 }, async (w) => {
    await pdfSvc.generateAndSaveSubmissionPdf({ clientName: 'Made Up Person', caseRef: REF, formKey: 'primary', completionPct: 20, submitted: false });
    assert.deepEqual(w.writes, [file('primary', 'pdf')]);
  });
});
