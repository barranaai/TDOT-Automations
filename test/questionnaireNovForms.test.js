'use strict';

// Forms 19 and 20 (OINP Workforce Priority Stream) — the November 2026
// editions, 2026-11-30.
//
// The firm updated both questionnaires on 19 Nov 2026. The app got two NEW
// files beside the August ones (never an edit in place — case 2026-CEC-EE-077):
//   19 … - Nov 2026.html   PNP enrollment number, PIN number, Expiry Date of
//                          PIN, a union question; hints under Job Offer ID.
//   20 … - Nov 2026.html   the same, plus an OINP account question with a
//                          login box that opens on Yes, ONE income box, a new
//                          order and a closing note.
// Who gets which (owner's decisions, 2026-11-30):
//   • a client who typed ANY answer on the August form keeps the August form;
//   • a client who typed nothing (pre-fill only) and every new case gets the
//     November form;
//   • a case MOVED onto the other Workforce Priority type gets the November
//     form of that type — the answers typed on the other form are untouched;
//   • any doubt → August; a failed read throws, it never guesses.
//
// Everything here runs on the REAL edition tables (no test-only table swap),
// the REAL form files and the real page code, through the offline DOM in
// test/helpers/fakeDom.js. Storage is an in-memory map; no live service is
// called. All case references, names, numbers and logins are made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const svc         = require('../src/services/htmlQuestionnaireService');
const oneDrive    = require('../src/services/oneDriveService');
const composition = require('../src/services/compositionAdapter');
const formMap     = require('../config/questionnaireFormMap');
const prefillMap  = require('../config/questionnairePrefillMap');
const cross       = require('../src/services/questionnaireCrossFormPrefill');
const carryOver   = require('../src/services/questionnaireCarryOverService');
const profile     = require('../src/services/clientProfileService');
const pdf         = require('../src/services/questionnairePdfService');
const { parseHtml } = require('./helpers/fakeDom');
const { resolveForm, LEGACY_FORM_FILES, FORM_EDITION_MARKERS, EDITION_RULES_FORMS, FORMS_DIR } = formMap;

const NOV19 = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Nov 2026.html';
const AUG19 = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Aug 2026.html';
const NOV20 = '20. EOI OINP- Existing Client - Questionnaire - Nov 2026.html';
const AUG20 = '20. EOI OINP- Existing Client - Questionnaire.html';
const AUG1  = '1. Express Entry - PNP - PR Application -  Questionnaire - August 2026.html';
const APR1  = '1. Express Entry - PNP - PR Application -  Questionnaire - April 2025.html';
const F6    = '6. Express Entry Profile - PNP Profile Creation - Questionnair - July 2025.html';
const NEW_CLIENT = 'Workforce Priority Stream + CEC Profile (New Client)';
const EXISTING   = 'Workforce Priority Stream (Existing Client)';
// The two forms, each with "the other Workforce Priority form" beside it.
const FORMS = [
  { n: 19, nov: NOV19, aug: AUG19, sub: NEW_CLIENT, otherNov: NOV20, otherAug: AUG20 },
  { n: 20, nov: NOV20, aug: AUG20, sub: EXISTING,   otherNov: NOV19, otherAug: AUG19 },
];
const setOf = (f) => ({ primary: f.nov, additional: null, memberTypes: [] });

// The agreed labels (owner, 2026-11-30) — short labels, the same wording on both forms.
const L_JOB = 'Job Offer ID', L_PNP = 'PNP enrollment number', L_PIN = 'PIN number', L_EXP = 'Expiry Date of PIN';
const L_UNION = 'Are you currently a member of a union that represents your work in the job offer NOC?';
const L_ACCOUNT = 'Have you ever created an OINP account?', L_LOGIN = 'OINP account login details';
const L_INCOME_AUG = 'What was your total highest pre-tax income as stated on your Canada Revenue Agency Notice of Assessment in any one of the last 5 years?';
const L_INCOME_NOV = L_INCOME_AUG + ' Total income (Line 15000)';
const L_LINE = 'Total income (Line 15000)';
const NOT_RECEIVED = 'If you have not received it yet, write: Not received';
const SENSITIVE = [L_PIN, L_EXP, L_PNP, L_LOGIN];
// Obviously made-up values for the sensitive boxes.
const FAKE = { [L_PIN]: '0000-made-up', [L_EXP]: '2099/12/31', [L_PNP]: 'pnp-made-up-000', [L_LOGIN]: 'made-up-login / not-a-real-password' };

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
let N = 0;
const freshRef = () => `2026-NV-${String(++N).padStart(3, '0')}`;   // unique per test — the era cache is per case
const qFile = (caseRef, key) => `questionnaire-${caseRef}-${key}.json`;
const membersFile = (caseRef) => `questionnaire-members-${caseRef}.json`;
const ANSWER  = { section: 'Main Applicant › Section 1 — Profile Details', label: 'SIN number', key: 'main-applicant-section-1-profile-details-sin-number', value: '000-000-000' };
const PREFILL = { section: 'Pre-filled from intake', label: 'Given Name', key: 'prefill__given-name', value: 'Made Up', source: 'prefill' };
const file = (formFile, fields, more = {}) => JSON.stringify({ fields, completionPct: 0, savedAt: '2026-11-01T00:00:00.000Z', ...(formFile ? { formFile } : {}), ...more });
const members = (list) => JSON.stringify({ members: [{ key: 'primary', type: 'Principal Applicant', label: 'Principal Applicant' }, ...list] });
const SPOUSE = { key: 'spouse', type: 'Spouse / Common-Law Partner', label: 'Made-Up Spouse' };

// In-memory storage. store[filename] = text. log = every storage call, in order.
function storage(initial = {}, { failRead = () => false, failList = false } = {}) {
  const store = { ...initial };
  const log = [];
  const state = { failList };
  const restores = [
    stub(oneDrive, 'readFile', async (a) => {
      log.push(`read ${a.filename}`);
      if (failRead(a.filename)) throw new Error('made-up storage failure');
      return store[a.filename] != null ? Buffer.from(store[a.filename]) : null;
    }),
    stub(oneDrive, 'listFiles', async (a) => {
      log.push(`list ${a.subfolder}`);
      if (state.failList) throw new Error('made-up listing failure');
      return Object.keys(store).map((name) => ({ name, size: store[name].length, lastModifiedDateTime: '2026-11-01T00:00:00Z' }));
    }),
    stub(oneDrive, 'uploadFile', async (a) => { log.push(`upload ${a.filename}`); store[a.filename] = a.buffer.toString('utf8'); }),
    stub(oneDrive, 'ensureClientFolder', async () => { log.push('ensureFolder'); }),
  ];
  return { store, log, state, writes: () => log.filter((l) => l.startsWith('upload')), restore: () => restores.forEach((r) => r()) };
}
async function quiet(fn) {
  const lines = [];
  const restores = ['log', 'warn', 'error'].map((k) => stub(console, k, (...a) => { lines.push(a.map(String).join(' ')); }));
  try { await fn(lines); } finally { restores.forEach((r) => r()); }
  return lines;
}
const resolve = (caseRef, formFiles) => svc.versionFormFilesForCase({ clientName: 'T', caseRef, formFiles });
/** One case, one stored state, one question → the form file it is served. `files`: slot key → text ('members' = the members list). */
async function served(files, formFiles, opts) {
  const caseRef = freshRef();
  const built = {};
  for (const [k, v] of Object.entries(files)) built[k === 'members' ? membersFile(caseRef) : (k.startsWith('raw:') ? k.slice(4).replace('{ref}', caseRef) : qFile(caseRef, k))] = v;
  const s = storage(built, opts);
  let out;
  try { await quiet(async () => { out = await resolve(caseRef, formFiles); }); } finally { s.restore(); }
  return out.primary;
}

// ─── The page code, run against a real form file ─────────────────────────────

const SRC = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService.js'), 'utf8');
const REVIEW_AT = SRC.indexOf('function buildReviewInjectionScript');
const readForm = (f) => fs.readFileSync(path.join(FORMS_DIR, f), 'utf8');
/** A piece of the client page's script, cut out of its template literal and evaluated with real template semantics. */
function slice(startMarker, endMarker, from = 0) {
  const start = SRC.indexOf(startMarker, from);
  const end = SRC.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, `page code located: ${startMarker.trim()}`);
  const raw = SRC.slice(start, end);
  assert.ok(!raw.includes('`') && !raw.includes('${'), 'the slice is plain template text');
  return new Function('return `' + raw + '`')();
}
const ENGINE = [
  'var IS_MULTI = false, _fieldCache = null, _cacheStale = true;',
  slice('  function slugify(s) {', '\n  function isVisible(el) {'),
  slice('  var CONDITIONAL_CLASSES =', '\n  /* ── Dirty-tracking'),
  svc.STATIC_TABLE_COLLECTOR_JS, svc.STAT_Q_COLLECTOR_JS, svc.RESTORE_MATCH_JS,
  slice('  function collectFields() {', '\n  function updateProgressUI() {'),
  ';({ collectFields, getProgress, getSerializableFields, planRestoreValues, isExcludedFromProgress, findOptionalSections, slugify,',
  '   fresh: function () { _cacheStale = true; } })',
].join('\n');

/**
 * A form file opened as a page: the real page code (collect, keys, progress,
 * restore matching) plus the form file's OWN script (toggleConditional …).
 *   box(label, nth)  the nth box with that label (0 = first);
 *   set(label, v)    type / choose a value and fire the box's own onchange;
 *   boxes()          [{ section, label, key, value }] exactly as a save sends them.
 */
function openPage(formFile) {
  const html = readForm(formFile);
  const dom = parseHtml(html);
  const eng = vm.runInNewContext(ENGINE, { document: dom.document, window: dom.window, console });
  const own = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(own, `${formFile} has its own script`);
  const ctx = vm.createContext({ document: dom.document, Array, console });
  vm.runInContext(own[1], ctx);
  const fire = (el) => {
    const oc = el.getAttribute('onchange');
    if (!oc) return;
    ctx.__el = el;
    vm.runInContext('(function () { ' + oc + ' }).call(__el)', ctx);
  };
  const page = {
    formFile, dom, eng, ctx, fire,
    fields: () => { eng.fresh(); return [...eng.collectFields()]; },
    boxes: () => { eng.fresh(); return [...eng.getSerializableFields()].map((f) => ({ ...f })); },
    box: (label, nth = 0) => {
      const hit = page.fields().filter((f) => f.label === label)[nth];
      assert.ok(hit, `${formFile}: a box labelled "${label}"`);
      return hit.el;
    },
    set: (label, value, nth = 0) => { const el = page.box(label, nth); el.value = value; fire(el); return el; },
    progress: () => { eng.fresh(); const p = eng.getProgress(); return { total: p.total, filled: p.filled, pct: p.pct }; },
    /** Put a saved file's answers into the page the way a page load does (the shared restore matcher, then each box's onchange). */
    load: (saved) => {
      const fields = page.fields();
      const planned = eng.planRestoreValues(fields.map((f) => ({ section: f.section, label: f.label, key: f.key })), saved, (s) => String(s || '').replace(/[‘’ʼ]/g, "'").trim().toLowerCase());
      let placed = 0;
      fields.forEach((f, i) => { if (planned[i]) { f.el.value = planned[i]; fire(f.el); placed++; } });
      return placed;
    },
  };
  return page;
}
/** A page with EVERY box answered with a made-up value that names its own box (so a moved answer is recognisable). */
function answeredPage(formFile) {
  const page = openPage(formFile);
  // open every follow-up block first, so its boxes can hold an answer
  for (const f of page.fields()) {
    if (f.el.tag === 'select' && /toggleConditional/.test(f.el.getAttribute('onchange') || '')) {
      const id = /toggleConditional\(this,\s*'([^']+)'\)/.exec(f.el.getAttribute('onchange'))[1];
      f.el.value = (id.includes('exp') || id.includes('foreign')) ? 'no' : 'yes';
      page.fire(f.el);
    }
  }
  page.fields().forEach((f, i) => { if (!f.el.value) f.el.value = FAKE[f.label] || `made-up answer ${i + 1}`; });
  return page;
}
const norm = (t) => String(t).replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
const sig = (f) => `${f.section} | ${f.label} | ${f.key}`;

// ═══ 1. The map ══════════════════════════════════════════════════════════════

test('map: new Workforce Priority cases are pointed at the November files; the August files are their older editions; nothing else moved', () => {
  assert.deepEqual(resolveForm('OINP', NEW_CLIENT), { primary: NOV19, additional: null, memberTypes: [] });
  assert.deepEqual(resolveForm('OINP', EXISTING),   { primary: NOV20, additional: null, memberTypes: [] });
  assert.equal(LEGACY_FORM_FILES[NOV19], AUG19);
  assert.equal(LEGACY_FORM_FILES[NOV20], AUG20);
  assert.deepEqual([...EDITION_RULES_FORMS], [NOV19, NOV20], 'the extra edition rules name the two November files — and only them');
  for (const f of [NOV19, AUG19, NOV20, AUG20]) {
    assert.equal(formMap.isKnownFormFile(f), true, `${f} is a form this build knows`);
    assert.ok(fs.existsSync(path.join(FORMS_DIR, f)), `${f} is on disk`);
  }
  // every other OINP sub-type and the blank one keep forms 6 + 1
  for (const sub of ['', null, 'Employer Job Offer: Foreign Worker Stream', 'Masters Graduate Stream']) {
    const r = resolveForm('OINP', sub);
    assert.equal(r.primary, F6); assert.equal(r.additional, AUG1);
  }
});

test('file names: the same page title and PDF title as before, the cross-form copy still recognises form 19, the page is built with the November name', () => {
  const title = (f) => f.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();   // the routes' and the PDF's own rule
  assert.equal(title(NOV19), title(AUG19)); assert.equal(title(NOV19), 'Express Entry Profile Creation + EOI OINP');
  assert.equal(title(NOV20), title(AUG20)); assert.equal(title(NOV20), 'EOI OINP- Existing Client');
  assert.match(NOV19, /^19\. Express Entry Profile Creation \+ EOI OINP/);
  assert.match(NOV20, /^20\. EOI OINP- Existing Client/);
  assert.equal(cross.isProfileToApplication({ primary: NOV19, additional: AUG1 }), true);
  assert.equal(cross.isProfileToApplication({ primary: NOV20, additional: AUG1 }), false);
  for (const f of [NOV19, NOV20]) {
    const html = readForm(f);
    assert.ok(html.includes('</body>'), `${f} has </body> (the page script is put in front of it)`);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new vm.Script(scripts[0][1]), `${f}: its own script parses`);
    const page = svc.buildFormPage({ formFile: f, caseRef: '2026-NV-PAGE', token: 'made-up', formKey: 'primary', formTitle: title(f), hasAdditionalForm: false,
      overviewUrl: '/q', memberLabel: 'PA', members: [{ key: 'primary', type: 'Principal Applicant', label: 'PA' }], allowedMemberTypes: [], otherFormUrl: null, otherFormTitle: null, isAdditionalForm: false, formKeySuffix: '' });
    assert.ok(page.includes(JSON.stringify(f)), 'the page carries its own file name — every save echoes it');
    for (const m of page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(m[1]), `${f}: every script of the built page parses`);
  }
});

// ═══ 2. Who is served which edition (real tables, both forms) ════════════════

for (const f of FORMS) {
  const set = () => setOf(f);

  test(`form ${f.n}: a new case — no questionnaire file at all — gets the November form`, async () => {
    assert.equal(await served({}, set()), f.nov);
    assert.equal(await served({ members: members([]) }, set()), f.nov, 'with an (empty) members list too');
    assert.equal(await served({ members: members([SPOUSE]) }, set()), f.nov, 'and with a spouse on the list who has no file yet');
  });

  test(`form ${f.n}: pre-fill recorded the August name and the client typed NOTHING → the November form`, async () => {
    assert.equal(await served({ primary: file(f.aug, [PREFILL]) }, set()), f.nov, 'single applicant, no members list');
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), members: members([]) }, set()), f.nov);
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.nov, 'main + spouse pre-fill files');
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), spouse: file(f.aug, [PREFILL]) }, set()), f.nov, 'the same before the members list exists');
    assert.equal(await served({ primary: file(f.aug, [PREFILL, { ...ANSWER, value: '' }]) }, set()), f.nov, 'empty boxes are not answers');
    assert.equal(await served({ primary: file(f.nov, [PREFILL]) }, set()), f.nov, 'pre-fill written after go-live records the November name');
    assert.equal(await served({ primary: file('', [PREFILL]) }, set()), f.nov, 'a pre-fill file with no record at all');
  });

  test(`form ${f.n}: ANY answer typed on the August form keeps the August form — for good`, async () => {
    assert.equal(await served({ primary: file(f.aug, [ANSWER]) }, set()), f.aug);
    assert.equal(await served({ primary: file(f.aug, [PREFILL, ANSWER]) }, set()), f.aug, 'one answer beside the pre-fill');
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), spouse: file(f.aug, [ANSWER]), members: members([SPOUSE]) }, set()), f.aug, 'the answer is in a family member\'s file — it pins the whole case');
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), spouse: file(f.aug, [ANSWER]) }, set()), f.aug, 'the same before the members list exists (file found in the folder)');
    assert.equal(await served({ primary: file(f.nov, [ANSWER]), spouse: file(f.aug, [ANSWER]), members: members([SPOUSE]) }, set()), f.aug, 'August answers win over November answers elsewhere — the safe side');
  });

  test(`form ${f.n}: answers typed on the November form keep the November form — also beside a family member's August pre-fill file`, async () => {
    assert.equal(await served({ primary: file(f.nov, [ANSWER]) }, set()), f.nov);
    assert.equal(await served({ primary: file(f.nov, [ANSWER]), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.nov);
  });

  test(`form ${f.n}: answers with NO recorded form name → August, unless their own labels prove November`, async () => {
    assert.equal(await served({ primary: file('', [ANSWER]) }, set()), f.aug, 'a label both editions have proves nothing → August');
    assert.equal(await served({ primary: JSON.stringify([ANSWER]) }, set()), f.aug, 'an old bare-list file');
    assert.equal(await served({ primary: file('', [{ ...ANSWER, label: L_PIN, key: 'k-pin', value: FAKE[L_PIN] }]) }, set()), f.nov, 'a November-only label with an answer');
    if (f.n === 20) {
      assert.equal(await served({ primary: file('', [{ ...ANSWER, label: L_LINE, key: 'k-line', value: 'CAD 1' }]) }, set()), f.aug, 'an August-only label');
      assert.equal(await served({ primary: file('', [{ ...ANSWER, label: L_LINE, key: 'k-line', value: 'CAD 1' }, { ...ANSWER, label: L_PIN, key: 'k-pin', value: FAKE[L_PIN] }]) }, set()), f.aug, 'labels of both editions → August');
    }
  });

  test(`form ${f.n}: every doubt keeps the August form`, async () => {
    const pre = file(f.aug, [PREFILL]);
    assert.equal(await served({ primary: pre, members: JSON.stringify({ members: [{ key: 'primary', submittedAt: '2026-11-02T00:00:00Z' }] }) }, set()), f.aug, 'marked submitted');
    assert.equal(await served({ primary: file(f.aug, [PREFILL], { setAside: [{ ...ANSWER, fromFormFile: f.aug }] }) }, set()), f.aug, 'an answer kept aside from the August form');
    assert.equal(await served({ primary: file(f.aug, [PREFILL], { setAside: [{ ...ANSWER, fromFormFile: f.otherAug }] }) }, set()), f.aug, 'an answer kept aside from another form');
    assert.equal(await served({ primary: pre, spouse: '{ not json', members: members([SPOUSE]) }, set()), f.aug, 'a family member\'s file that cannot be understood');
    assert.equal(await served({ primary: pre, members: '{ not json' }, set()), f.aug, 'a members list that cannot be understood');
    assert.equal(await served({ primary: pre, 'child-1': file(f.aug, [PREFILL]), members: members([]) }, set()), f.aug, 'a member file the members list does not name');
    assert.equal(await served({ primary: pre, 'raw:questionnaire-{ref}-primary - Copy.json': file(f.aug, [ANSWER]), members: members([]) }, set()), f.aug, 'a hand-made copy in the folder');
    assert.equal(await served({ primary: file('20. A Form This Build Does Not Know - Questionnaire - 2098.html', [ANSWER]) }, set()), f.aug, 'answers recorded under a name this build does not know');
  });

  test(`form ${f.n}: a failed read THROWS "temporarily unavailable" — it never guesses an edition`, async () => {
    const attempt = async (files, opts) => { await assert.rejects(() => served(files, set(), opts), (e) => e.transient === true && /temporarily unavailable|made-up/.test(e.message)); };
    await attempt({ primary: file(f.aug, [PREFILL]) }, { failRead: (n) => /-primary\.json$/.test(n) });                       // the main file
    await attempt({ primary: file(f.aug, [PREFILL]) }, { failRead: (n) => /questionnaire-members-/.test(n) });                  // the members list
    await attempt({ primary: file(f.aug, [PREFILL]) }, { failList: true });                                                     // no members list → the folder listing
    await attempt({ primary: file(f.aug, [PREFILL]), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, { failRead: (n) => /-spouse\.json$/.test(n) });
    await attempt({ primary: file(f.aug, [PREFILL]), members: members([]) }, { failList: true });                               // the listing of the doubt check
    await attempt({}, { failRead: () => true });                                                                               // nothing readable at all
    // …but an answer typed on the August form in a file that CAN be read still pins August
    assert.equal(await served({ primary: file(f.aug, [ANSWER]), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set(), { failRead: (n) => /-spouse\.json$/.test(n) }), f.aug);
  });

  test(`form ${f.n}: the save records only the slot's two editions — never another form's name`, () => {
    for (const servedNow of [f.nov, f.aug]) {
      const files = { primary: servedNow, additional: null };
      for (const key of ['primary', 'spouse', 'child-1']) {
        assert.equal(svc.validSaveFormFile(files, key, f.nov), f.nov);
        assert.equal(svc.validSaveFormFile(files, key, f.aug), f.aug);
        for (const bad of [f.otherNov, f.otherAug, AUG1, APR1, F6, '', null, 'made-up.html', f.nov.replace('Nov 2026', 'Dec 2026'), ` ${f.nov}x`]) {
          assert.equal(svc.validSaveFormFile(files, key, bad), '', `${JSON.stringify(bad)} is not recorded`);
        }
      }
    }
  });

  test(`form ${f.n}: a new case's pre-fill records the NOVEMBER name, and the case is served the November form`, async () => {
    const caseRef = freshRef();
    const s = storage({});
    const restoreComp = stub(composition, 'readForCase', async () => ({ members: [] }));
    const restoreRead = stub(oneDrive, 'readFile', async ({ subfolder, filename }) => {
      if (subfolder === 'Intake' && filename === 'intake-submission.json') return Buffer.from(JSON.stringify({ fields: { fullName: 'Made Up Person', email: 'made.up@example.test', phone: '000-000-0000' } }));
      return s.store[filename] != null ? Buffer.from(s.store[filename]) : null;
    });
    try {
      await quiet(async () => {
        const r = await svc.seedQuestionnairePrefill({ clientName: 'T', caseRef, caseType: 'OINP', caseSubType: f.sub, clientMasterItemId: null });
        assert.equal(r.ok, true); assert.ok(r.seeded > 0);
        const written = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(written.formFile, f.nov, 'the seed records the November file');
        assert.ok(written.fields.length > 0 && written.fields.every((x) => x.source === 'prefill'));
        assert.deepEqual(await resolve(caseRef, set()), set());
      });
    } finally { restoreRead(); restoreComp(); s.restore(); }
  });

  test(`form ${f.n}: the first save from the November page on a pre-filled case records November and keeps the pre-fill out of the kept-aside list; the case stays on November`, async () => {
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(f.aug, [PREFILL]), [qFile(caseRef, 'spouse')]: file(f.aug, [PREFILL]), [membersFile(caseRef)]: members([SPOUSE]) });
    try {
      await quiet(async () => {
        assert.equal((await resolve(caseRef, set())).primary, f.nov);
        const page = openPage(f.nov);
        page.load(JSON.parse(s.store[qFile(caseRef, 'primary')]).fields);
        page.set(L_PIN, FAKE[L_PIN]);
        await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: page.boxes(), completionPct: 10, formFile: f.nov, servedFormFile: f.nov });
        const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(saved.formFile, f.nov);
        assert.equal(saved.setAside, undefined, 'nothing kept aside — pre-fill is ours, not an answer');
        assert.equal((await resolve(caseRef, set())).primary, f.nov, 'asked again at once: still November (the spouse\'s August pre-fill file does not pull it back)');
      });
    } finally { s.restore(); }
  });

  test(`form ${f.n}: a save whose page sent no form name keeps the August record of August answers`, async () => {
    const caseRef = freshRef();
    const aug = answeredPage(f.aug);
    const s = storage({ [qFile(caseRef, 'primary')]: file(f.aug, aug.boxes()) });
    try {
      await quiet(async () => {
        await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: aug.boxes(), completionPct: 90 });   // no formFile
        assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, f.aug);
        assert.equal((await resolve(caseRef, set())).primary, f.aug);
      });
    } finally { s.restore(); }
  });

  test(`form ${f.n}: a page of the OTHER edition left open cannot save over answers — refused with the agreed words, nothing written (both directions)`, async () => {
    for (const [onFile, stalePage] of [[f.nov, f.aug], [f.aug, f.nov]]) {
      const caseRef = freshRef();
      const s = storage({ [qFile(caseRef, 'primary')]: file(onFile, [ANSWER]) });
      try {
        await quiet(async () => {
          const now = (await resolve(caseRef, set())).primary;
          assert.equal(now, onFile);
          const before = s.store[qFile(caseRef, 'primary')];
          await assert.rejects(() => svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: openPage(stalePage).boxes(), completionPct: 0,
            formFile: svc.validSaveFormFile({ primary: now }, 'primary', stalePage), servedFormFile: now }),
            (e) => e.staleEdition === true && e.message === svc.STALE_EDITION_MESSAGE);
          assert.equal(s.store[qFile(caseRef, 'primary')], before, 'the file is untouched');
          assert.deepEqual(s.writes(), []);
        });
      } finally { s.restore(); }
    }
  });
}

// ═══ 3. A case MOVED onto a Workforce Priority form ══════════════════════════
// The outcome table of the build report, row by row.

for (const f of FORMS) {
  const set = () => setOf(f);
  const otherAnswers = (name) => file(name, [ANSWER]);   // the client's answers, typed on the form the case was on before

  test(`form ${f.n}, moved case: the other form's answered file alone → November`, async () => {
    assert.equal(await served({ primary: otherAnswers(f.otherAug) }, set()), f.nov);
    assert.equal(await served({ primary: otherAnswers(f.otherNov) }, set()), f.nov);
    assert.equal(await served({ primary: otherAnswers(F6), 'primary-additional': file(APR1, [ANSWER]) }, set()), f.nov, 'moved from an older OINP stream (forms 6 + 1)');
  });

  test(`form ${f.n}, moved case: the other form's answers + a PRE-FILL-ONLY file under this form's August name → November (was August)`, async () => {
    for (const other of [f.otherAug, f.otherNov, F6]) {
      assert.equal(await served({ primary: otherAnswers(other), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.nov, `answers recorded under "${other}"`);
      assert.equal(await served({ primary: otherAnswers(other), spouse: file(f.aug, [PREFILL]) }, set()), f.nov, 'the same before the members list exists');
    }
    // the member's file is the moved one, the main file the pre-fill
    assert.equal(await served({ primary: file(f.aug, [PREFILL]), spouse: otherAnswers(f.otherAug), members: members([SPOUSE]) }, set()), f.nov);
  });

  test(`form ${f.n}, moved case: an answer typed on THIS form's August page still keeps August`, async () => {
    assert.equal(await served({ primary: otherAnswers(f.otherAug), spouse: file(f.aug, [ANSWER]), members: members([SPOUSE]) }, set()), f.aug, 'in a family member\'s file');
    assert.equal(await served({ primary: otherAnswers(f.otherAug), spouse: file(f.aug, [PREFILL], { setAside: [{ ...ANSWER, fromFormFile: f.aug }] }), members: members([SPOUSE]) }, set()), f.aug, 'kept aside from this form\'s August edition (moved there and back)');
    assert.equal(await served({ primary: file(f.otherAug, [ANSWER], { setAside: [{ ...ANSWER, fromFormFile: f.aug }] }) }, set()), f.aug, 'kept aside inside the other form\'s file');
    assert.equal(await served({ primary: otherAnswers(f.otherAug), spouse: file('', [ANSWER]), members: members([SPOUSE]) }, set()), f.aug, 'answers with no recorded name beside it');
  });

  test(`form ${f.n}, moved case: every doubt beside the pre-fill file keeps August; a failed read throws`, async () => {
    const base = { primary: otherAnswers(f.otherAug), spouse: file(f.aug, [PREFILL]) };
    assert.equal(await served({ ...base, members: JSON.stringify({ members: [{ key: 'primary', submittedAt: '2026-11-02T00:00:00Z' }, SPOUSE] }) }, set()), f.aug, 'a questionnaire of the case is marked submitted');
    assert.equal(await served({ primary: file(f.otherAug, [ANSWER], { setAside: [{ ...ANSWER, fromFormFile: f.otherAug }] }), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.aug, 'something is kept aside in the other form\'s file');
    assert.equal(await served({ ...base, 'child-1': '{ not json', members: members([SPOUSE, { key: 'child-1', type: 'Dependent Child', label: 'Made-Up Child' }]) }, set()), f.aug, 'a file that cannot be understood');
    assert.equal(await served({ ...base, 'child-1': file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.aug, 'a file the members list does not name');
    assert.equal(await served({ ...base, 'raw:questionnaire-{ref}-spouse 1.json': file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.aug, 'a copy in the folder');
    assert.equal(await served({ primary: file('20. A Form This Build Does Not Know - Questionnaire - 2098.html', [ANSWER]), spouse: file(f.aug, [PREFILL]), members: members([SPOUSE]) }, set()), f.aug, 'answers under a name this build does not know are NOT "another form"');
    await assert.rejects(() => served({ ...base, members: members([SPOUSE]) }, set(), { failRead: (n) => /-spouse\.json$/.test(n) }), (e) => e.transient === true);
    await assert.rejects(() => served({ ...base, members: members([SPOUSE]) }, set(), { failRead: (n) => /-primary\.json$/.test(n) }), (e) => e.transient === true);
    await assert.rejects(() => served({ ...base, members: members([SPOUSE]) }, set(), { failList: true }), (e) => e.transient === true);
  });

  test(`form ${f.n}, moved case: the first save from the November page keeps the other form's answers — shown where a box matches, kept aside where none does — and the case stays on November`, async () => {
    const caseRef = freshRef();
    const other = answeredPage(f.otherAug);
    const otherFields = other.boxes();
    const s = storage({ [qFile(caseRef, 'primary')]: file(f.otherAug, otherFields), [qFile(caseRef, 'spouse')]: file(f.aug, [PREFILL]), [membersFile(caseRef)]: members([SPOUSE]) });
    try {
      await quiet(async () => {
        assert.equal((await resolve(caseRef, set())).primary, f.nov);
        const page = openPage(f.nov);
        page.load(otherFields);
        await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: page.boxes(), completionPct: 20, formFile: f.nov, servedFormFile: f.nov });
        const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(saved.formFile, f.nov);
        const kept = new Set([...saved.fields, ...(saved.setAside || [])].map((x) => String(x.value || '').trim()).filter(Boolean));
        for (const a of otherFields) if (String(a.value).trim()) assert.ok(kept.has(String(a.value).trim()), `the answer to "${a.label}" is still in the file`);
        for (const e of saved.setAside || []) assert.equal(e.fromFormFile, f.otherAug, 'each kept-aside answer says which form it was typed on');
        assert.equal((await resolve(caseRef, set())).primary, f.nov, 'asked again at once: still November');
      });
    } finally { s.restore(); }
  });
}

test('moved case: forms 1 and 2 are NOT under this rule — another form\'s answered file still holds them on April', async () => {
  const set1 = { primary: F6, additional: AUG1, memberTypes: [] };
  assert.equal((await (async () => { const caseRef = freshRef(); const s = storage({ [qFile(caseRef, 'primary-additional')]: file(NOV19, [ANSWER]) });
    try { let o; await quiet(async () => { o = await resolve(caseRef, set1); }); return o; } finally { s.restore(); } })()).additional, APR1);
});

// ═══ 4. The two November files against the August files ══════════════════════

test('form 19 November file: every August box is there unchanged — same section, label, key and order; exactly four boxes were added', () => {
  const aug = openPage(AUG19).boxes(), nov = openPage(NOV19).boxes();
  const augSigs = aug.map(sig), novSigs = nov.map(sig);
  assert.deepEqual(novSigs.filter((s) => augSigs.includes(s)), augSigs, 'every August box, in the August order');
  const added = nov.filter((x) => !augSigs.includes(sig(x)));
  assert.deepEqual(added.map((x) => [x.section, x.label]), [
    ['Main Applicant › Section 1 — Profile Details', L_PNP],
    ['Main Applicant › Section 1 — Profile Details', L_PIN],
    ['Main Applicant › Section 1 — Profile Details', L_EXP],
    ['Main Applicant › Section 2 — Education and Employment', L_UNION],
  ]);
  assert.equal(nov.length, aug.length + 4);
  // the order the firm wrote: Job Offer ID, PNP, OINP email, PIN, PIN expiry, SIN
  const s1 = nov.filter((x) => x.section === 'Main Applicant › Section 1 — Profile Details').map((x) => x.label);
  const at = s1.indexOf(L_JOB);
  assert.deepEqual(s1.slice(at, at + 6), [L_JOB, L_PNP, 'Email id associated with OINP', L_PIN, L_EXP, 'SIN number']);
  // the union question sits right after the certificate question, before "Express Entry number?"
  const s2 = nov.filter((x) => x.section === 'Main Applicant › Section 2 — Education and Employment').map((x) => x.label);
  const u = s2.indexOf(L_UNION);
  assert.match(s2[u - 1], /^Do you have a certificate, training or other credential/);
  assert.match(s2[u + 1], /^Express Entry number\?/);
  // nothing in the Dependent part changed, and form 19 does NOT ask about an OINP account
  const dep = (list) => list.filter((x) => /^Dependent \(If Accompanying\)/.test(x.section)).map(sig);
  assert.deepEqual(dep(nov), dep(aug));
  assert.ok(!nov.some((x) => /OINP account/i.test(x.label)));
  // the words the page code depends on are still there
  assert.match(readForm(NOV19), /Dependent \(If Accompanying\)/);
  assert.ok(nov.some((x) => x.label === 'Accompanying the application? (If yes, please provide details in dependent section)'));
});

test('form 20 November file: the firm\'s new order, one income box, the OINP account question — and every August answer that still has a box keeps its key', () => {
  const aug = openPage(AUG20).boxes(), nov = openPage(NOV20).boxes();
  assert.deepEqual(nov.map((x) => x.label), [
    L_JOB, 'SIN number', 'Email id associated with OINP', L_PIN, L_EXP, L_PNP, L_ACCOUNT, L_LOGIN, L_INCOME_NOV, 'Please specify the tax year',
    'Do you have a certificate, training or other credential related to your employment in this occupation (NOC)?', L_UNION,
  ]);
  assert.ok(nov.every((x) => x.section === 'Main Applicant › Section 1 — EOI Details'), 'the section heading is unchanged (it is part of every key)');
  const augByLabel = Object.fromEntries(aug.map((x) => [x.label, x]));
  const novByLabel = Object.fromEntries(nov.map((x) => [x.label, x]));
  // unchanged labels: identical key
  const same = aug.filter((x) => novByLabel[x.label]);
  assert.deepEqual(same.map((x) => x.label).sort(), ['Do you have a certificate, training or other credential related to your employment in this occupation (NOC)?', 'Email id associated with OINP', L_JOB, 'Please specify the tax year', 'SIN number'].sort());
  for (const x of same) assert.equal(novByLabel[x.label].key, x.key, `"${x.label}" keeps its key`);
  // the income question: new words, the SAME key — an August answer lands in the November box
  assert.equal(novByLabel[L_INCOME_NOV].key, augByLabel[L_INCOME_AUG].key);
  // exactly one August box has no November box
  assert.deepEqual(aug.filter((x) => !nov.some((y) => y.key === x.key)).map((x) => x.label), [L_LINE]);
  // the closing note is on the page, as text — not a box
  assert.match(readForm(NOV20), /<div class="important-note">Please ensure you provide us with the most recent updated documents for your passport, permits, education history and work history\.<\/div>/);
  assert.ok(!nov.some((x) => /most recent updated documents/.test(x.label)));
});

test('both November files: no new box needs the "-2" counter and no existing key moved because of it', () => {
  for (const [novF, augF] of [[NOV19, AUG19], [NOV20, AUG20]]) {
    const novPage = openPage(novF), augPage = openPage(augF);
    const nov = novPage.boxes(), aug = augPage.boxes();
    assert.equal(new Set(nov.map((x) => x.key)).size, nov.length, `${novF}: every key is distinct`);
    const base = (x) => novPage.eng.slugify(x.section + '__' + x.label);
    const counted = (list) => list.filter((x) => !/ › Table$/.test(x.section) && x.key !== base(x)).map(sig);
    assert.deepEqual(counted(nov), counted(aug), `${novF}: the boxes that carry a counter are exactly the ones that carried it in August`);
    if (novF === NOV20) assert.deepEqual(counted(nov), [], 'form 20: no counter at all');
    // a new label never repeats a label of its own section
    const augSigs = new Set(aug.map(sig));
    for (const x of nov.filter((y) => !augSigs.has(sig(y)))) {
      assert.equal(nov.filter((y) => y.section === x.section && base(y) === base(x)).length, 1, `"${x.label}" is the only box with that key stem in its section`);
    }
  }
});

test('both November files: one question = one label holding plain text + one box; the sensitive boxes are plain text boxes with the agreed hints', () => {
  for (const f of [NOV19, NOV20]) {
    const html = readForm(f);
    const dom = parseHtml(html);
    for (const g of dom.body.querySelectorAll('.form-group')) {
      const labels = g.querySelectorAll('label'), controls = g.querySelectorAll('input, select, textarea');
      assert.equal(labels.length, 1, `${f}: one label per question`);
      assert.equal(controls.length, 1, `${f}: one box per question ("${labels[0].textContent}")`);
      assert.equal(labels[0].children.length, 0, 'the label is plain text');
    }
    assert.ok(!/\srequired\b/.test(html.replace(/<style[\s\S]*?<\/style>/, '')), 'no "required" box');
    assert.ok(!/type="(date|number|password)"/.test(html), 'no date picker, no number box');
    const page = openPage(f);
    const hints = (label) => page.box(label).parentElement.querySelectorAll('.hint').map((h) => h.textContent);
    assert.equal(page.box(L_JOB).type, 'text');
    assert.deepEqual(hints(L_JOB), ['Received by email from OINP, e.g. JO-OWPH- 123456']);
    assert.deepEqual(hints(L_PNP), ['Received by email from OINP, e.g. pnp1234567973', NOT_RECEIVED]);
    assert.deepEqual(hints(L_PIN), ['4 digits, received by email from OINP', NOT_RECEIVED]);
    assert.deepEqual(hints(L_EXP), ['yyyy/mm/dd', NOT_RECEIVED]);
    for (const l of [L_PNP, L_PIN, L_EXP]) {
      const el = page.box(l);
      assert.equal(el.tag, 'input'); assert.equal(el.type, 'text', `${l}: a text box`);
      for (const limit of ['maxlength', 'pattern', 'inputmode', 'min', 'max']) assert.equal(el.getAttribute(limit), null, `${l}: no ${limit} — "Not received" must fit`);
    }
    assert.equal(page.box(L_EXP).getAttribute('placeholder'), 'yyyy/mm/dd');
    // the union question: a plain Yes/No list, no follow-up
    const union = page.box(L_UNION);
    assert.equal(union.tag, 'select');
    assert.deepEqual(union.querySelectorAll('option').map((o) => o.textContent), ['-- Select --', 'No', 'Yes']);
    assert.equal(union.getAttribute('onchange'), null);
  }
});

test('both forms: every label the August file has that pre-fill can fill is on the November file too — and a pre-fill file fills the same boxes on both', () => {
  const emitted = new Set();
  for (const rule of [...prefillMap._internal.PRIMARY_RULES, ...prefillMap._internal.MEMBER_RULES]) for (const l of rule.labels) emitted.add(l);
  for (const list of Object.values(prefillMap.REUSE_EMIT_LABELS)) for (const l of list) emitted.add(l);
  for (const [novF, augF] of [[NOV19, AUG19], [NOV20, AUG20]]) {
    const augLabels = new Set(openPage(augF).boxes().map((x) => norm(x.label)));
    const novLabels = new Set(openPage(novF).boxes().map((x) => norm(x.label)));
    const onAug = [...emitted].filter((l) => augLabels.has(norm(l)));
    for (const l of onAug) assert.ok(novLabels.has(norm(l)), `${novF}: "${l}" (pre-fill) is still a box`);
    if (novF === NOV19) assert.ok(onAug.length >= 8, 'form 19 takes real pre-fill (names, contact, status, marital status, spouse)');
    // a pre-fill file with every label pre-fill can write: the same boxes are filled on both editions
    const seed = [...emitted].map((label, i) => ({ section: 'Pre-filled from intake', label, key: 'prefill__' + i, value: `seed ${i}`, source: 'prefill' }));
    const filled = (f) => { const p = openPage(f); p.load(seed); return p.boxes().filter((x) => x.value).map((x) => `${sig(x)} = ${x.value}`); };
    assert.deepEqual(filled(novF), filled(augF), `${novF}: pre-fill lands in the same boxes as on the August page`);
  }
});

test('edition markers: derived from the files; form 19 has November markers only, form 20 keeps at least one August marker; no November text equals an August marker', () => {
  assert.deepEqual(FORM_EDITION_MARKERS[NOV19], { current: [L_UNION, L_EXP, L_PIN, L_PNP], legacy: [] });
  assert.deepEqual(FORM_EDITION_MARKERS[NOV20], { current: [L_UNION, L_EXP, L_ACCOUNT, L_LOGIN, L_PIN, L_PNP, L_INCOME_NOV], legacy: [L_LINE, L_INCOME_AUG] });
  assert.ok(FORM_EDITION_MARKERS[NOV20].legacy.length >= 1, 'form 20 has at least one older-edition marker');
  for (const [novF, augF] of [[NOV19, AUG19], [NOV20, AUG20]]) {
    const nov = openPage(novF).boxes(), aug = openPage(augF).boxes();
    const m = FORM_EDITION_MARKERS[novF];
    // a file saved by a page carries every label of that page (empty boxes too): the page's own labels place it
    const place = (list) => { const cur = list.some((x) => m.current.map(norm).includes(norm(x.label))), leg = list.some((x) => m.legacy.map(norm).includes(norm(x.label))); return cur && !leg ? 'november' : leg && !cur ? 'august' : 'unclear'; };
    assert.equal(place(nov), 'november');
    assert.equal(place(aug), novF === NOV20 ? 'august' : 'unclear');
    // no visible text of the November file (label, hint, note, option) reads exactly like an August marker
    const texts = new Set(readForm(novF).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').split(/<[^>]+>/).map(norm));
    for (const l of m.legacy) assert.ok(!texts.has(norm(l)), `${novF}: no text equal to the August marker "${l}"`);
  }
});

// ═══ 5. Form 20 — the OINP account question and its login box ════════════════

test('form 20: the login box opens on Yes and only on Yes; its block id avoids the "exp" / "foreign" trap; option values are lower-case', () => {
  const page = openPage(NOV20);
  const select = page.box(L_ACCOUNT), login = page.box(L_LOGIN);
  assert.equal(select.tag, 'select');
  assert.deepEqual(select.querySelectorAll('option').map((o) => [o.getAttribute('value'), o.textContent]), [['', '-- Select --'], ['no', 'No'], ['yes', 'Yes']]);
  const id = /^toggleConditional\(this, '([^']+)'\)$/.exec(select.getAttribute('onchange'))[1];
  assert.equal(id, 'ma-oinp-account');
  assert.ok(!id.includes('exp') && !id.includes('foreign'), 'an id with "exp" or "foreign" would open on No');
  const block = page.dom.document.getElementById(id);
  assert.ok(block.classList.contains('conditional') && block.contains(login) && !block.contains(select));
  assert.equal(login.tag, 'textarea', 'a text box (never a password box — the firm reads it)');
  const shown = () => page.dom.window.getComputedStyle(block).display !== 'none';
  assert.equal(shown(), false, 'closed on a fresh page');
  page.set(L_ACCOUNT, 'yes'); assert.equal(shown(), true);
  page.set(L_ACCOUNT, 'no');  assert.equal(shown(), false);
  page.set(L_ACCOUNT, 'yes'); assert.equal(shown(), true);
  page.set(L_ACCOUNT, '');    assert.equal(shown(), false, 'back on "-- Select --" it closes again');
  assert.ok(!openPage(NOV19).boxes().some((x) => x.label === L_ACCOUNT || x.label === L_LOGIN), 'form 19 has no such question');
});

test('form 20: the login box is EMPTIED the moment it is hidden — a hidden box is otherwise saved with its text', () => {
  for (const hideWith of ['no', '']) {
    const page = openPage(NOV20);
    page.set(L_ACCOUNT, 'yes');
    page.set(L_LOGIN, FAKE[L_LOGIN]);
    assert.equal(page.boxes().find((x) => x.label === L_LOGIN).value, FAKE[L_LOGIN], 'shown: the save carries it');
    page.set(L_ACCOUNT, hideWith);
    const sent = page.boxes();
    assert.equal(sent.find((x) => x.label === L_LOGIN).value, '', `hidden by ${JSON.stringify(hideWith)}: the save carries an empty box`);
    assert.ok(!JSON.stringify(sent).includes('not-a-real-password'), 'the login text is nowhere in what the page sends');
    page.set(L_ACCOUNT, 'yes');
    assert.equal(page.box(L_LOGIN).value, '', 'opened again: empty, not the old text');
  }
});

test('form 20: a saved login put back into the page while the question says No (or nothing) is emptied too — and through a real save it never reaches the file', async () => {
  // a file that holds a login although the question is "no" (such a file can only come from outside the page)
  const odd = answeredPage(NOV20).boxes().map((x) => x.label === L_ACCOUNT ? { ...x, value: 'no' } : x);
  assert.equal(odd.find((x) => x.label === L_LOGIN).value, FAKE[L_LOGIN]);
  for (const account of ['no', '']) {
    const page = openPage(NOV20);
    page.load(odd.map((x) => x.label === L_ACCOUNT ? { ...x, value: account } : x));
    assert.equal(page.box(L_LOGIN).value, '', `question = ${JSON.stringify(account)}: the box is empty after the load`);
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(NOV20, odd) });
    try {
      await quiet(async () => { await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: page.boxes(), completionPct: 90, formFile: NOV20, servedFormFile: NOV20 }); });
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.equal(saved.fields.find((x) => x.label === L_LOGIN).value, '');
      assert.ok(!JSON.stringify(saved).includes('not-a-real-password'), 'not in the boxes and not kept aside either — the box is on the page, the client emptied it');
    } finally { s.restore(); }
  }
  // …while a login saved with "yes" comes back as typed
  const page = openPage(NOV20);
  page.load(answeredPage(NOV20).boxes());
  assert.equal(page.box(L_LOGIN).value, FAKE[L_LOGIN]);
});

test('form 20 Submit arithmetic, from the file\'s own boxes: the hidden login box does not count; three "not yet" boxes left blank block Submit, "Not received" unlocks it', () => {
  const html = readForm(NOV20);
  const dom = parseHtml(html);
  const all = dom.body.querySelectorAll('.form-group').length;
  const hidden = dom.body.querySelectorAll('.conditional .form-group').length;
  assert.equal(hidden, 1, 'one follow-up box');
  const page = openPage(NOV20);
  assert.deepEqual(page.progress(), { total: all - hidden, filled: 0, pct: 0 });
  assert.equal(page.boxes().length, all, 'the save still sends every box, the hidden one included (empty)');
  // everything answered except PIN, its expiry and the PNP number; the account question = No
  const fillAll = (p, account) => { for (const x of p.boxes()) { if (x.label === L_ACCOUNT) p.set(L_ACCOUNT, account); else if (x.label !== L_LOGIN) p.set(x.label, x.label === L_UNION ? 'No' : 'made-up'); } };
  fillAll(page, 'no');
  const applicable = all - hidden;
  assert.deepEqual(page.progress(), { total: applicable, filled: applicable, pct: 100 });
  for (const l of [L_PIN, L_EXP, L_PNP]) page.set(l, '');
  let p = page.progress();
  assert.deepEqual([p.total, p.filled], [applicable, applicable - 3]);
  assert.equal(p.pct, Math.round((applicable - 3) / applicable * 100));
  assert.ok(p.pct < svc.SUBMIT_THRESHOLD_PCT, `three blanks = ${p.pct}% — Submit stays locked`);
  page.set(L_PIN, 'Not received');
  p = page.progress();
  assert.ok(p.pct >= svc.SUBMIT_THRESHOLD_PCT, `two blanks = ${p.pct}% — Submit opens`);
  page.set(L_EXP, 'Not received'); page.set(L_PNP, 'Not received');
  assert.equal(page.progress().pct, 100);
  // "Yes" opens the login box: it now counts, and counts as missing until typed
  page.set(L_ACCOUNT, 'yes');
  assert.deepEqual(page.progress(), { total: all, filled: all - 1, pct: Math.round((all - 1) / all * 100) });
  page.set(L_LOGIN, FAKE[L_LOGIN]);
  assert.deepEqual(page.progress(), { total: all, filled: all, pct: 100 });
  // back to No: the box is gone from the count AND empty — the percentage is not inflated by a hidden answer
  page.set(L_ACCOUNT, 'no');
  assert.deepEqual(page.progress(), { total: applicable, filled: applicable, pct: 100 });
  assert.equal(page.box(L_LOGIN).value, '');
});

test('form 20 with a second person on the case: each person has an own account question and login box; hiding one empties only that one', () => {
  const html = readForm(NOV20);
  const dom = parseHtml(html);
  const code = slice('  function getHeadingText(el) {', '\n  function isVisible(el) {')
    + '\n' + slice('  /* ── Multi-member DOM setup ── */', '\n  function createAddMemberArea(')
    + '\n' + slice('  function getMemberKeyForEl(el) {', '\n  function getSerializableFieldsForMember(');
  const people = [{ key: 'primary', type: 'Principal Applicant', label: 'Principal Applicant' }, SPOUSE];
  const eng = vm.runInNewContext(code + '\n;({ setupMultiMemberDOM })', { document: dom.document, window: dom.window, Event: dom.Event, console, MEMBERS: people, ALLOWED_TYPES: [], MEMBER_EDITING_LOCKED: true, IS_MULTI: true, FORM_KEY: 'primary' });
  eng.setupMultiMemberDOM();
  const ctx = vm.createContext({ document: dom.document, Array, console });
  vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], ctx);
  const fire = (el) => { ctx.__el = el; vm.runInContext('(function () { ' + el.getAttribute('onchange') + ' }).call(__el)', ctx); };
  const wraps = dom.document.querySelectorAll('[data-member-key]');
  assert.deepEqual([...wraps.map((w) => w.getAttribute('data-member-key'))], ['primary', 'spouse']);
  const parts = wraps.map((w) => {
    const select = w.querySelectorAll('select').find((s) => /toggleConditional/.test(s.getAttribute('onchange') || ''));
    const block = w.querySelector('.conditional');
    return { select, block, login: block.querySelector('textarea') };
  });
  assert.equal(parts[0].block.id, 'ma-oinp-account');
  assert.equal(parts[1].block.id, 'spouse-ma-oinp-account', 'the spouse\'s block has its own id');
  assert.match(parts[1].select.getAttribute('onchange'), /toggleConditional\(this,'spouse-ma-oinp-account'\)/, 'and her question opens HER block');
  for (const p of parts) { p.select.value = 'yes'; fire(p.select); p.login.value = FAKE[L_LOGIN]; }
  parts[1].select.value = 'no'; fire(parts[1].select);
  assert.equal(parts[1].login.value, '', 'the spouse\'s hidden box is emptied');
  assert.equal(parts[0].login.value, FAKE[L_LOGIN], 'the principal\'s, still shown, is untouched');
  assert.equal(dom.window.getComputedStyle(parts[1].block).display, 'none');
  assert.notEqual(dom.window.getComputedStyle(parts[0].block).display, 'none');
});

// ═══ 6. An August file on the November page, and the reverse ═════════════════

for (const f of FORMS) {
  test(`form ${f.n}: August answers opened on the November page — every answer lands in its box or is kept aside on the save; nothing vanishes`, async () => {
    const augFields = answeredPage(f.aug).boxes();
    const page = openPage(f.nov);
    page.load(augFields);
    const shown = new Set(page.boxes().map((x) => x.value).filter(Boolean));
    const noBox = augFields.filter((a) => a.value && !shown.has(a.value)).map((a) => a.label);
    assert.deepEqual(noBox, f.n === 20 ? [L_LINE] : [], 'the only August answer with no November box');
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(f.aug, augFields) });
    try {
      await quiet(async () => { await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: page.boxes(), completionPct: 80, formFile: f.nov }); });
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.deepEqual((saved.setAside || []).map((e) => [e.label, e.fromFormFile]), noBox.map((l) => [l, f.aug]));
      const kept = new Set([...saved.fields, ...(saved.setAside || [])].map((x) => x.value).filter(Boolean));
      for (const a of augFields) if (a.value) assert.ok(kept.has(a.value), `"${a.label}" is still in the file`);
      // the saved file opened on the August page again: every answer that has a box there is back, the kept-aside one stays kept
      const back = openPage(f.aug);
      back.load(saved.fields);
      const backShown = new Set(back.boxes().map((x) => x.value).filter(Boolean));
      for (const a of augFields) if (a.value && !noBox.includes(a.label)) assert.ok(backShown.has(a.value), `"${a.label}" shows again on the August page`);
    } finally { s.restore(); }
  });

  test(`form ${f.n}: November answers opened on the August page — the new boxes' answers are kept aside on the save, with the form they came from; nothing vanishes`, async () => {
    const novFields = answeredPage(f.nov).boxes();
    const page = openPage(f.aug);
    page.load(novFields);
    const shown = new Set(page.boxes().map((x) => x.value).filter(Boolean));
    const noBox = novFields.filter((a) => a.value && !shown.has(a.value)).map((a) => a.label);
    assert.deepEqual(noBox, f.n === 19 ? [L_PNP, L_PIN, L_EXP, L_UNION] : [L_PIN, L_EXP, L_PNP, L_ACCOUNT, L_LOGIN, L_UNION], 'exactly the boxes only the November form has');
    const caseRef = freshRef();
    const s = storage({ [qFile(caseRef, 'primary')]: file(f.nov, novFields) });
    try {
      await quiet(async () => { await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: page.boxes(), completionPct: 80, formFile: f.aug }); });
      const saved = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.deepEqual(saved.setAside.map((e) => e.label), noBox);
      assert.ok(saved.setAside.every((e) => e.fromFormFile === f.nov));
      const kept = new Set([...saved.fields, ...saved.setAside].map((x) => x.value).filter(Boolean));
      for (const a of novFields) if (a.value) assert.ok(kept.has(a.value), `"${a.label}" is still in the file`);
      // typed back on the November page, a later save takes each answer out of the kept-aside list again
      const back = openPage(f.nov);
      back.load(novFields);
      await quiet(async () => { await svc.saveFormData({ clientName: 'T', caseRef, itemId: '1', formKey: 'primary', fields: back.boxes(), completionPct: 100, formFile: f.nov }); });
      const again = JSON.parse(s.store[qFile(caseRef, 'primary')]);
      assert.equal(again.setAside, undefined, 'every answer is back in its box');
      assert.deepEqual(again.fields.map((x) => [x.key, x.value]), novFields.map((x) => [x.key, x.value]));
    } finally { s.restore(); }
  });
}

// ═══ 7. The sensitive boxes are never copied anywhere ════════════════════════

test('PIN, its expiry, the PNP number and the login details: no pre-fill rule, no "reuse from a previous application" label and no cross-form copy names them', () => {
  const named = [];
  for (const rule of [...prefillMap._internal.PRIMARY_RULES, ...prefillMap._internal.MEMBER_RULES]) named.push(...rule.labels);
  for (const list of [...Object.values(prefillMap.REUSE_LABELS), ...Object.values(prefillMap.REUSE_EMIT_LABELS)]) named.push(...list);
  for (const [from, to] of cross.MAP_BOXES) named.push(from[1], to[1]);
  for (const pair of cross.MAP_SIBLINGS.from) named.push(pair[1]);
  named.push(cross.MAP_SIBLINGS.to[1]);
  for (const [from, to] of cross.MAP_MARITAL) named.push(from, to[1]);
  for (const t of cross.MAP_TABLES) for (const col of t.columns) named.push(...[].concat(col[0]), col[1]);
  named.push(...cross.NO_TARGET, ...Object.keys(carryOver.CHILD_LABEL_MAP || {}), ...Object.values(carryOver.CHILD_LABEL_MAP || {}).map(String));
  assert.ok(named.length > 60, 'the lists were really read');
  // ("PNP" alone is a word of an old, unrelated question — "…Visitor Visa, PNP, etc." — so the number is matched by its own name)
  const bad = /\bpin\b|pnp enrol|enrollment number|login|password|credential|oinp account|\bsin\b|job offer id/i;
  assert.deepEqual(named.filter((l) => bad.test(String(l))), []);
  for (const l of [...SENSITIVE, L_ACCOUNT, 'SIN number', L_JOB]) assert.ok(!named.map(norm).includes(norm(l)), `"${l}" is named by no copy rule`);
});

test('the same, by running the copies: a fully answered November file gives none of the sensitive answers to the reusable profile, the family carry-over or the cross-form copy', () => {
  for (const f of [NOV19, NOV20]) {
    const fields = answeredPage(f).boxes();
    const secret = fields.filter((x) => SENSITIVE.includes(x.label) || x.label === 'SIN number' || x.label === L_JOB).map((x) => x.value);
    assert.ok(secret.length >= 5 && secret.every(Boolean));
    const outputs = [
      profile.mineQuestionnaireProfile(fields),
      carryOver.planCarryOver({ sourceFields: fields, memberType: 'Spouse / Common-Law Partner', memberKey: 'spouse', memberName: 'Made-Up Spouse' }),
      carryOver.planCarryOver({ sourceFields: fields, memberType: 'Dependent Child', memberIndex: 1, memberKey: 'child-1' }),
      cross.planCrossFormPrefill({ memberFields: fields.map((x) => ({ ...x, section: x.section.replace(/^[^›]+› /, '') })), principalFields: fields, memberKey: 'spouse' }),
      cross.planCrossFormPrefill({ memberFields: fields, principalFields: fields, memberKey: 'primary' }),
    ];
    const text = JSON.stringify(outputs);
    for (const v of secret) assert.ok(!text.includes(v), `${f}: "${v}" is copied nowhere`);
  }
});

// ═══ 8. The PDF and the staff review page, both editions ═════════════════════

for (const formFile of [NOV19, AUG19, NOV20, AUG20]) {
  test(`PDF and staff review page render ${formFile} with made-up answers — every answer has its place`, async () => {
    const fields = answeredPage(formFile).boxes();
    // the PDF: every answered box is in the layout, and a real PDF comes out
    const printed = JSON.stringify(pdf.buildLayoutModel(fields));
    const inPdf = (x) => printed.includes(JSON.stringify(x.value));
    for (const x of fields.filter((y) => !/ › Table$/.test(y.section))) assert.ok(inPdf(x), `the PDF layout holds the answer to "${x.label}"`);
    // Table cells: until 2026-12-01 form 19's three tables of one section printed as ONE table in the PDF, and a cell
    // of a later table took the place of the same column + row of an earlier one (found 2026-11-30; fixed in the PDF
    // layout 2026-12-01 — test/questionnairePdfTableSplit.test.js). This test pins that the November file prints its
    // tables EXACTLY as the August file does, and now that no table cell of either is lost.
    const lostCells = (list) => list.filter((y) => / › Table$/.test(y.section) && !printed.includes(JSON.stringify(y.value))).map((y) => `${y.section} | ${y.label} | ${y.key}`);
    const augFile = LEGACY_FORM_FILES[formFile] || formFile;
    if (augFile !== formFile) {
      const augFields = answeredPage(augFile).boxes();
      const augPrinted = JSON.stringify(pdf.buildLayoutModel(augFields));
      const augLost = augFields.filter((y) => / › Table$/.test(y.section) && !augPrinted.includes(JSON.stringify(y.value))).map((y) => `${y.section} | ${y.label} | ${y.key}`);
      assert.deepEqual(lostCells(fields), augLost, 'the same table cells print (or do not) as on the August file');
      assert.deepEqual(augLost, [], 'every table cell of the August file prints');
    }
    if (formFile === NOV20 || formFile === AUG20) assert.deepEqual(lostCells(fields), [], 'form 20 has no table: every answer prints');
    const buf = await pdf.buildPdfBuffer({ clientName: 'Made Up', caseRef: '2026-NV-PDF', formLabel: 'Made-up form', memberLabel: 'Primary Applicant', completionPct: 100, submittedAt: '2026-11-30T10:00:00.000Z', fields, submitted: true });
    assert.equal(buf.slice(0, 4).toString(), '%PDF');
    assert.ok(buf.length > 2000);
    // the staff review page: built from the same file, its scripts parse, and its own matcher gives every box its answer
    const html = svc.buildReviewFormPage({ formFile, caseRef: '2026-NV-REV', formKey: 'primary', staffName: 'Made-Up Staff', savedFields: fields, savedFlags: {}, members: null, formKeySuffix: '' });
    assert.ok(html.includes('</body>'));
    for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(m[1]), 'every script of the review page parses');
    for (const x of fields.filter((y) => SENSITIVE.includes(y.label))) assert.ok(html.includes(JSON.stringify(x.value).slice(1, -1)), 'the review page is given the answer (staff read these)');
    const review = openPage(formFile);
    const boxes = review.fields().map((b) => ({ section: b.section, label: b.label, key: b.key }));
    const planned = [...review.eng.planRestoreValues(boxes, fields, (s) => String(s || '').trim().toLowerCase())];
    assert.deepEqual(planned, fields.map((x) => x.value), 'box by box: its own answer');
    assert.ok(REVIEW_AT > 0 && SRC.indexOf('planRestoreValues(fields, SAVED_DATA', REVIEW_AT) > 0, 'the review page uses the same matcher');
  });
}

test('a November file shown on the August review page (a case held on August by another file): the answers with no August box are not shown there — they stay in the file', () => {
  for (const f of FORMS) {
    const novFields = answeredPage(f.nov).boxes();
    const review = openPage(f.aug);
    const boxes = review.fields().map((b) => ({ section: b.section, label: b.label, key: b.key }));
    const planned = [...review.eng.planRestoreValues(boxes, novFields, (s) => String(s || '').trim().toLowerCase())].filter(Boolean);
    for (const l of SENSITIVE) { const v = (novFields.find((x) => x.label === l) || {}).value; if (v) assert.ok(!planned.includes(v), `${l}: no box on the August page`); }
  }
});

// ─── Review fixes, 2026-11-30 ────────────────────────────────────────────────
//
// edition-1: a client who has typed on the November form is not moved to the
//            August page by a file in the folder that no page reads;
// edition-2: forms 19 and 20 read every listed family member, not only five;
// tests-1:   a file with NO recorded form name (or an unknown one) is not
//            "another form".

const CHILD = { key: 'child-1', type: 'Dependent Child', label: 'Made-Up Child' };
const NOV_ANSWER = { ...ANSWER, label: L_PIN, key: 'main-applicant-section-1-profile-details-pin-number', value: FAKE[L_PIN] };

for (const f of FORMS) {
  const set = () => setOf(f);
  const proof = () => file(f.nov, [ANSWER, NOV_ANSWER]);
  const soft  = () => file(f.aug, [PREFILL]);

  test(`form ${f.n}: answers typed on the November form + a family member's August pre-fill file + a file in the folder that NO page reads → still November`, async () => {
    const base = () => ({ primary: proof(), spouse: soft(), members: members([SPOUSE]) });
    assert.equal(await served(base(), set()), f.nov, 'control: no doubt');
    assert.equal(await served({ ...base(), 'child-1': soft() }, set()), f.nov, 'a removed member\'s pre-fill file (the list no longer names it)');
    assert.equal(await served({ ...base(), 'child-1': file(f.nov, [PREFILL]) }, set()), f.nov, 'the same, recorded under the November name');
    assert.equal(await served({ ...base(), 'raw:questionnaire-{ref}-primary - Copy.json': proof() }, set()), f.nov, 'a hand-made copy in the folder');
    assert.equal(await served({ ...base(), 'raw:questionnaire-{ref}-primary 1.json': soft() }, set()), f.nov, 'a sync conflict copy');
    // …the folder listing is still asked for, and a listing that FAILS still throws — never a guess
    await assert.rejects(() => served(base(), set(), { failList: true }), (e) => e.transient === true);
  });

  test(`form ${f.n}: beside November answers every OTHER doubt still keeps August — and without November answers the folder check does too`, async () => {
    const base = () => ({ primary: proof(), spouse: soft(), members: members([SPOUSE, CHILD]) });
    assert.equal(await served({ ...base(), 'child-1': '{ not json' }, set()), f.aug, 'a listed file that cannot be understood');
    assert.equal(await served({ ...base(), 'child-1': file('', [], { setAside: [{ ...ANSWER, fromFormFile: F6 }] }) }, set()), f.aug, 'something kept aside in a file that does not prove November');
    assert.equal(await served({ primary: proof(), additional: soft(), members: '{ not json' }, set()), f.aug, 'a members list that cannot be understood');
    assert.equal(await served({ ...base(), 'child-1': file(f.aug, [ANSWER]) }, set()), f.aug, 'an answer typed on the August form in a listed file');
    // no proof: the folder check keeps August, as before
    assert.equal(await served({ primary: soft(), spouse: soft(), 'child-1': soft(), members: members([SPOUSE]) }, set()), f.aug, 'nothing typed + a file the list does not name');
    assert.equal(await served({ primary: soft(), 'raw:questionnaire-{ref}-primary - Copy.json': proof(), members: members([]) }, set()), f.aug, 'nothing typed in a file a page reads + a hand-made copy');
  });

  test(`form ${f.n}: every listed family member is read — an August answer in the SIXTH member's file keeps August (it was never read before)`, async () => {
    const kids = Array.from({ length: 6 }, (_, i) => ({ key: `child-${i + 1}`, type: 'Dependent Child', label: `Made-Up Child ${i + 1}` }));
    assert.equal(await served({ 'child-6': file(f.aug, [ANSWER]), members: members(kids) }, set()), f.aug, 'the only answer of the case is in the sixth member\'s file');
    assert.equal(await served({ primary: file('', []), 'child-6': file(f.aug, [ANSWER]), members: members(kids) }, set()), f.aug, 'the same beside an empty main file');
    assert.equal(await served({ 'child-6': file(f.aug, [ANSWER]) }, set()), f.aug, 'the same before the members list exists');
    const zero = { primary: soft() };
    for (const k of kids) zero[k.key] = soft();
    assert.equal(await served({ ...zero, members: members(kids) }, set()), f.nov, 'a family of seven that typed nothing gets the November form');
    assert.equal(await served({ ...zero, 'child-6': file(f.nov, [ANSWER, NOV_ANSWER]), members: members(kids) }, set()), f.nov, 'the sixth member\'s November answers are proof like anyone\'s');
  });

  test(`form ${f.n}: a file with NO recorded form name, or an unknown one, is not "another form" — its answers still keep August beside a pre-fill file`, async () => {
    // The spouse file is found ONLY by the folder listing (no members list yet), so its November-only label cannot
    // prove November; what keeps August is that it holds answers. Counting such a file as "answers typed on another
    // form" (the moved-case rule) would serve November over answers of unknown origin.
    const pre = file(f.aug, [PREFILL]);
    const pinOnly = [{ ...ANSWER, label: L_PIN, key: 'k-pin', value: FAKE[L_PIN] }];
    assert.equal(await served({ primary: pre, spouse: file('', pinOnly) }, set()), f.aug, 'no recorded name');
    assert.equal(await served({ primary: pre, spouse: file('20. A Form This Build Does Not Know - Questionnaire - 2098.html', pinOnly) }, set()), f.aug, 'a name this build does not know');
    assert.equal(await served({ primary: pre, spouse: file('', [ANSWER]) }, set()), f.aug, 'no recorded name, a label both editions have');
    // control: the SAME spouse file recorded under a KNOWN file of another form is the moved case → November
    assert.equal(await served({ primary: pre, spouse: file(f.otherAug, pinOnly) }, set()), f.nov, 'control: recorded under the other Workforce Priority form');
  });

  test(`form ${f.n}, through the routes: the client saves on the November page, then removes a family member — the case stays on the November form`, async () => {
    const router = require('../src/routes/htmlQuestionnaireForm');
    const handler = (method, routePath) => {
      const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
      assert.ok(layer, `route ${method} ${routePath}`);
      return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const call = async (method, routePath, caseRef, body) => {
      const out = { status: 200, body: null };
      const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; }, send(b) { out.body = b; return res; }, set() { return res; }, setHeader() {} };
      await handler(method, routePath)({ params: { caseRef }, body, query: {}, headers: {}, get() { return ''; } }, res);
      return out;
    };
    const caseRef = freshRef();
    // a case set up before go-live: three pre-fill files that record the August name, nothing typed
    const s = storage({
      [membersFile(caseRef)]: members([SPOUSE, CHILD]),
      [qFile(caseRef, 'primary')]: file(f.aug, [PREFILL]), [qFile(caseRef, 'spouse')]: file(f.aug, [PREFILL]), [qFile(caseRef, 'child-1')]: file(f.aug, [PREFILL]),
    });
    // the case lookup is the only thing replaced: the edition is worked out by the real code, as validateAccess does
    const access = async () => ({ itemId: '1', clientName: 'T', caseRef,
      formFiles: await svc.versionFormFilesForCase({ clientName: 'T', caseRef, formFiles: resolveForm('OINP', f.sub) }) });
    const restores = [
      stub(svc, 'validateAccess', access),
      stub(svc, 'syncProgressToMonday', () => {}),
      stub(pdf, 'scheduleDraftPdf', () => {}),
    ];
    try {
      await quiet(async () => {
        assert.equal((await access()).formFiles.primary, f.nov, 'nothing typed → the November page');
        const saved = await call('post', '/:caseRef/save', caseRef, { token: 't', formKey: 'primary', fields: [ANSWER, NOV_ANSWER], completionPct: 10, formFile: f.nov });
        assert.deepEqual([saved.status, saved.body], [200, { ok: true }]);
        assert.equal(JSON.parse(s.store[qFile(caseRef, 'primary')]).formFile, f.nov);
        const removed = await call('post', '/:caseRef/remove-member', caseRef, { token: 't', memberKey: 'child-1' });
        assert.deepEqual([removed.status, removed.body], [200, { ok: true }]);
        assert.ok(!JSON.parse(s.store[membersFile(caseRef)]).members.some((m) => m.key === 'child-1'), 'the child is off the list');
        assert.ok(s.store[qFile(caseRef, 'child-1')], 'the child\'s file is still in the folder — that is what the app does');
        svc.clearEraCache(caseRef);   // the remembered edition lasts a minute; ask afresh
        assert.equal((await access()).formFiles.primary, f.nov, 'still the November page (before the fix: August, which has no box for the PIN)');
        // and the next save from the November page is accepted and keeps the November answer in its box
        const again = await call('post', '/:caseRef/save', caseRef, { token: 't', formKey: 'primary', fields: [ANSWER, NOV_ANSWER], completionPct: 10, formFile: f.nov });
        assert.equal(again.status, 200);
        const file2 = JSON.parse(s.store[qFile(caseRef, 'primary')]);
        assert.equal(file2.formFile, f.nov);
        assert.equal(file2.fields.find((x) => x.label === L_PIN).value, FAKE[L_PIN]);
        assert.ok(!(file2.setAside || []).length, 'nothing kept aside');
      });
    } finally { restores.forEach((r) => r()); s.restore(); }
  });
}

// ─── Review fixes: the login box and the device's own copies (sensitive-1) ───
//
// The page keeps a backup of every box in the browser, and when the page opens
// a backup that holds MORE answers than the saved file replaces it. A backup
// that still said "Yes" + login therefore put a removed login back by itself.
// The login box is marked data-no-backup: it lives in the saved file only.

/** The client page's own backup + restore code around the REAL November form 20 file. */
function devicePage({ serverFields, local = {} }) {
  const html = readForm(NOV20);
  const dom = parseHtml(html);
  const pageHtml = svc.buildFormPage({ formFile: NOV20, caseRef: '2026-NV-PAGE', token: 'tok', formKey: 'primary', formTitle: 'Made Up', hasAdditionalForm: false, overviewUrl: '' });
  const engine = [...pageHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((t) => t.includes('async function doSave(silent)'));
  assert.ok(engine, 'the client engine script is in the page');
  const cut = (from, to) => { const a = engine.indexOf(from); const b = engine.indexOf(to, a); assert.ok(a >= 0 && b > a, `engine part "${from.trim().slice(0, 40)}"`); return engine.slice(a, b); };
  const keptPart    = cut('  function keepRefusedCopies() {', '  /* The server answered 409');
  const backupPart  = cut('  function backupToLocal() {', '  /* Read back from localStorage.');
  const restorePart = cut('  async function prefillMemberSection(memberKey, sectionEl) {', '  /* ── Multi-member DOM setup ── */');
  // the form file's own script, and each box's inline onchange run when the page code fires "change" at it
  const own = vm.createContext({ document: dom.document, Array, console });
  vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], own);
  for (const el of dom.document.querySelectorAll('input, select, textarea')) {
    if (el.tag === 'select') el.options = el.querySelectorAll('option').map((o) => ({ value: o.getAttribute('value') != null ? o.getAttribute('value') : o.textContent }));
    el.dispatchEvent = (ev) => {
      const oc = el.getAttribute('onchange');
      if (ev && ev.type === 'change' && oc) { own.__el = el; vm.runInContext('(function () { ' + oc + ' }).call(__el)', own); }
      return true;
    };
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, Event: dom.Event, encodeURIComponent, JSON, Math, Array, Date, String,
    document: dom.document, window: dom.window,
    localStorage: { setItem: (k, v) => { local[k] = String(v); }, getItem: (k) => (k in local ? local[k] : null), removeItem: (k) => { delete local[k]; } },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ fields: JSON.parse(JSON.stringify(serverFields)) }) }),
  };
  const prelude = `
    var CASE_REF = '2026-NV-PAGE', TOKEN = 'tok', FORM_KEY = 'primary', FORM_KEY_SUFFIX = '', FORM_FILE = ${JSON.stringify(NOV20)};
    var _LS_KEY = 'tdot_form_' + CASE_REF + '_' + FORM_KEY;
    var _hydrating = false, _serverLoadSettled = false, _serverLoadFailed = false, _localNewerThanServer = false, _prefillSeen = false, _isDirty = false;
    function markDirty() { if (_hydrating) return; _isDirty = true; }
    function invalidateCache() { _cacheStale = true; }
    async function expandTableRows() {}
    function showServerLoadFailedBanner() {}
    function showPrefillBanner() {}
    function updateProgressUI() {}
    function getMemberKeyForEl() { return 'primary'; }
    function getActiveMemberKeys() { return ['primary']; }
  `;
  vm.createContext(sandbox);
  vm.runInContext(prelude + ENGINE.slice(0, ENGINE.lastIndexOf(';({ collectFields')) + svc.LEGACY_STRIP_JS + svc.STALE_EDITION_JS + keptPart + backupPart + restorePart
    + '\n;this.__api = { load: loadAndPrefill, backup: backupToLocal, keep: keepRefusedCopies, payload: getSerializableFields, dirty: function () { return _isDirty; } };', sandbox);
  const api = sandbox.__api;
  const value = (label) => api.payload().find((x) => x.label === label).value;
  const type = (label, v) => { const el = [...dom.document.querySelectorAll('.form-group')].find((g) => g.querySelector('label').textContent.trim() === label).querySelector('input, select, textarea'); el.value = v; el.dispatchEvent({ type: 'change' }); };
  return { local, api, value, type };
}
const LS = 'tdot_form_2026-NV-PAGE_primary', LS_KEPT = 'tdot_form_kept_2026-NV-PAGE_primary';
const asSaved = (boxes, changes = {}) => boxes.map((x) => ({ section: x.section, label: x.label, key: x.key, value: Object.prototype.hasOwnProperty.call(changes, x.label) ? changes[x.label] : x.value }));

test('form 20: a login that was REMOVED does not come back from an old copy on the device — the box stays empty and nothing is saved', async () => {
  const full = answeredPage(NOV20).boxes();                       // every box answered, question = yes, login typed
  assert.equal(full.find((x) => x.label === L_LOGIN).value, FAKE[L_LOGIN]);
  // the saved file: the question was changed to No on another device (or by the firm) — the login is gone
  const server = asSaved(full, { [L_ACCOUNT]: 'no', [L_LOGIN]: '' });
  // this device still holds the old copy: Yes + the login — ONE more answer than the saved file
  for (const backup of [{ ts: 1, formFile: NOV20, fields: asSaved(full) }, { ts: 1, fields: asSaved(full) }]) {
    const h = devicePage({ serverFields: server, local: { [LS]: JSON.stringify(backup) } });
    await h.api.load();
    assert.equal(h.value(L_ACCOUNT), 'no', 'the question shows what the saved file says');
    assert.equal(h.value(L_LOGIN), '', 'the login box is empty');
    assert.ok(!JSON.stringify(h.api.payload()).includes('not-a-real-password'), 'the login is nowhere in what the page would send');
    assert.equal(h.api.dirty(), false, 'the page is not marked changed — no autosave follows');
  }
  // the same old copy under ANOTHER box id (a label match): ignored too
  const moved = asSaved(full).map((x) => x.label === L_LOGIN ? { ...x, key: 'some-older-box-id' } : x);
  const h2 = devicePage({ serverFields: server, local: { [LS]: JSON.stringify({ ts: 1, formFile: NOV20, fields: moved }) } });
  await h2.api.load();
  assert.equal(h2.value(L_LOGIN), '');
  assert.equal(h2.api.dirty(), false);
});

test('form 20: the device\'s own copies never hold the login — the backup and the copy made at a refused save store the box empty', () => {
  const h = devicePage({ serverFields: [] });
  h.type(L_ACCOUNT, 'yes');
  h.type(L_LOGIN, FAKE[L_LOGIN]);
  h.type('SIN number', '000-000-000');
  assert.equal(h.value(L_LOGIN), FAKE[L_LOGIN], 'the save itself carries the login — the saved file is where it lives');
  h.api.backup();
  h.api.keep();
  for (const k of [LS, LS_KEPT]) {
    assert.ok(h.local[k], `${k} was written`);
    assert.ok(!h.local[k].includes('not-a-real-password') && !h.local[k].includes('made-up-login'), `${k}: no login text`);
    const fields = JSON.parse(h.local[k]).fields;
    assert.equal(fields.find((x) => x.label === L_LOGIN).value, '', 'the box is there, empty');
    assert.equal(fields.find((x) => x.label === L_ACCOUNT).value, 'yes', 'every other answer is kept as before');
    assert.equal(fields.find((x) => x.label === 'SIN number').value, '000-000-000');
  }
});

test('form 20: when the device copy wins (it holds more answers), the login box still shows what the SAVED FILE holds', async () => {
  const full = answeredPage(NOV20).boxes();
  // saved file: Yes + login, three other answers missing; device copy (written by this build: login empty): everything else
  const server = asSaved(full, { 'SIN number': '', [L_PIN]: '', [L_PNP]: '' });
  const device = asSaved(full, { [L_LOGIN]: '' });
  const h = devicePage({ serverFields: server, local: { [LS]: JSON.stringify({ ts: 1, formFile: NOV20, fields: device }) } });
  await h.api.load();
  assert.equal(h.value('SIN number'), full.find((x) => x.label === 'SIN number').value, 'the device copy\'s answers are back');
  assert.equal(h.value(L_ACCOUNT), 'yes');
  assert.equal(h.value(L_LOGIN), FAKE[L_LOGIN], 'the login comes from the saved file — it is not blanked by the device copy');
  assert.equal(h.api.dirty(), true, 'the recovered answers are saved, as before');
  // …and when the winning device copy says No, the saved file's login goes into a hidden box and is emptied
  const h2 = devicePage({ serverFields: server, local: { [LS]: JSON.stringify({ ts: 1, formFile: NOV20, fields: asSaved(full, { [L_ACCOUNT]: 'no', [L_LOGIN]: '' }) }) } });
  await h2.api.load();
  assert.equal(h2.value(L_ACCOUNT), 'no');
  assert.equal(h2.value(L_LOGIN), '');
  // the login does not count in the contest: a saved file whose only extra answer is the login does not "win" or "lose" by it
  const h3 = devicePage({ serverFields: asSaved(full), local: { [LS]: JSON.stringify({ ts: 1, formFile: NOV20, fields: device }) } });
  await h3.api.load();
  assert.equal(h3.value(L_LOGIN), FAKE[L_LOGIN]);
  assert.equal(h3.api.dirty(), false, 'same answers on both sides → the saved file is shown, nothing to sync');
});

test('only form 20\'s login box is kept out of the device copies — no other form file marks a box that way', () => {
  const marked = fs.readdirSync(FORMS_DIR).filter((n) => /\.html$/i.test(n) && readForm(n).includes('data-no-backup'));
  assert.deepEqual(marked, [NOV20]);
  assert.equal(readForm(NOV20).split('data-no-backup').length - 1, 1);
  assert.equal(openPage(NOV20).box(L_LOGIN).getAttribute('data-no-backup'), '1');
});

// ─── Review fixes: what a browser or a phone keyboard does to the new boxes (sensitive-2, page-2) ──

test('both November files: the code boxes and the login box switch off the phone keyboard\'s capital letter, auto-correct and spell check', () => {
  for (const f of [NOV19, NOV20]) {
    const page = openPage(f);
    for (const l of [L_JOB, L_PNP, L_PIN, ...(f === NOV20 ? [L_LOGIN] : [])]) {
      const el = page.box(l);
      assert.deepEqual([el.getAttribute('autocapitalize'), el.getAttribute('autocorrect'), el.getAttribute('spellcheck')], ['none', 'off', 'false'], `${f}: ${l}`);
    }
    // nothing else gained such a switch (the August boxes are as they were)
    const html = readForm(f);
    assert.equal(html.split('autocapitalize="none" autocorrect="off" spellcheck="false"').length - 1, f === NOV20 ? 4 : 3);
    assert.equal(html.split('autocapitalize').length - 1, f === NOV20 ? 4 : 3);
  }
});

test('form 20: the browser is told not to put the account answer and the login back by itself, and after a page is shown every follow-up block follows its question', () => {
  const html = readForm(NOV20);
  const dom = parseHtml(html);
  const handlers = {};
  const ctx = vm.createContext({ document: dom.document, Array, console, setTimeout: (fn) => fn(),
    window: { addEventListener: (type, fn) => { handlers[type] = fn; } } });
  vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], ctx);
  const group = (label) => [...dom.document.querySelectorAll('.form-group')].find((g) => g.querySelector('label').textContent.trim() === label);
  const select = group(L_ACCOUNT).querySelector('select'), login = group(L_LOGIN).querySelector('textarea');
  assert.equal(select.getAttribute('autocomplete'), 'off');
  assert.equal(login.getAttribute('autocomplete'), 'off');
  assert.equal(html.split('autocomplete=').length - 1, 2, 'only these two boxes');
  assert.equal(typeof handlers.pageshow, 'function', 'the form listens for "the page is shown"');
  const block = dom.document.getElementById('ma-oinp-account');
  const shown = () => dom.window.getComputedStyle(block).display !== 'none';
  // Back / Forward, or a tab the phone restored: the browser puts Yes and the text back and tells nobody
  select.value = 'yes'; login.value = FAKE[L_LOGIN];
  assert.equal(shown(), false, 'before: the box holds a login and is hidden');
  handlers.pageshow();
  assert.equal(shown(), true, 'the block is open again — the client sees what would be saved');
  assert.equal(login.value, FAKE[L_LOGIN]);
  // the text came back but the answer did not: the hidden box is emptied
  select.value = ''; block.classList.remove('visible'); block.style.display = ''; login.value = FAKE[L_LOGIN];
  handlers.pageshow();
  assert.equal(shown(), false);
  assert.equal(login.value, '');
  // the same with No
  select.value = 'no'; login.value = FAKE[L_LOGIN];
  handlers.pageshow();
  assert.equal(login.value, '');
  // a fresh page: nothing to do, nothing opened
  const fresh = parseHtml(html); const h2 = {};
  vm.runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)[1], vm.createContext({ document: fresh.document, Array, console, setTimeout: (fn) => fn(), window: { addEventListener: (t, fn) => { h2[t] = fn; } } }));
  h2.pageshow();
  assert.equal(fresh.window.getComputedStyle(fresh.document.getElementById('ma-oinp-account')).display, 'none');
  // form 19 has no such listener (its script is the August one, untouched)
  assert.ok(!readForm(NOV19).includes('pageshow'));
});

// ─── Review fixes: the November files are the August files + ONLY the agreed changes (tests-2, tests-3) ──
//
// The byte-for-byte pin proves "not edited since"; this proves "built as
// decided": every agreed change is written out here, and taking them back out
// of the November file must give the August file exactly — style, the top
// notice, headings, hints, placeholders, box types and the form's own script
// included. Anything else that differs turns this red.

const KB = ' autocapitalize="none" autocorrect="off" spellcheck="false"';
const hintDiv = (t) => `<div class="hint">${t}</div>`;
const H_JOB = 'Received by email from OINP, e.g. JO-OWPH- 123456', H_PNP = 'Received by email from OINP, e.g. pnp1234567973', H_PIN = '4 digits, received by email from OINP';
const G_JOB_AUG = '<div class="form-group"><label>Job Offer ID</label><input type="text"></div>';
const G_EML = '<div class="form-group"><label>Email id associated with OINP</label><input type="email"></div>';
const G_SIN = '<div class="form-group"><label>SIN number</label><input type="text"></div>';
const G_JOB = `<div class="form-group"><label>Job Offer ID</label><input type="text"${KB}>${hintDiv(H_JOB)}</div>`;
const G_PNP = `<div class="form-group"><label>PNP enrollment number</label><input type="text"${KB}>${hintDiv(H_PNP)}${hintDiv(NOT_RECEIVED)}</div>`;
const G_PIN = `<div class="form-group"><label>PIN number</label><input type="text"${KB}>${hintDiv(H_PIN)}${hintDiv(NOT_RECEIVED)}</div>`;
const G_EXP = `<div class="form-group"><label>Expiry Date of PIN</label><input type="text" placeholder="yyyy/mm/dd">${hintDiv('yyyy/mm/dd')}${hintDiv(NOT_RECEIVED)}</div>`;
const CERT = 'Do you have a certificate, training or other credential related to your employment in this occupation (NOC)?';
const CLOSING_NOTE = 'Please ensure you provide us with the most recent updated documents for your passport, permits, education history and work history.';
const rows = (indent, ...pairs) => pairs.map((p) => `${indent}<div class="form-row">\n${p.map((g) => `${indent}  ${g}\n`).join('')}${indent}</div>\n`).join('');
const yesNo = (indent, label) => `${indent}<div class="form-row">\n${indent}  <div class="form-group full">\n${indent}    <label>${label}</label>\n${indent}    <select><option value="">-- Select --</option><option>No</option><option>Yes</option></select>\n${indent}  </div>\n${indent}</div>\n`;
/** Take each agreed change back out: [what the November file holds, what the August file holds there]. Each must be found exactly once. */
function undoAgreedChanges(novText, changes) {
  let text = novText;
  for (const [nov, aug, what] of changes) {
    assert.equal(text.split(nov).length - 1, 1, `agreed change found exactly once: ${what}`);
    text = text.replace(nov, () => aug);
  }
  return text;
}

test('form 19 November file = the August file + exactly the agreed changes — nothing else differs, byte for byte', () => {
  const I = '        ';
  const changes = [
    [rows(I, [G_JOB, G_PNP], [G_EML, G_PIN], [G_EXP, G_SIN]), rows(I, [G_JOB_AUG, G_EML], [G_SIN]), 'the OINP rows: hint under Job Offer ID, PNP number, PIN, PIN expiry, in the firm\'s order'],
    [yesNo('          ', CERT) + yesNo('          ', L_UNION), yesNo('          ', CERT), 'the union question, after the certificate question'],
    ['Ensure all dates are in DD/MM/YYYY format, except the Expiry Date of PIN (yyyy/mm/dd).', 'Ensure all dates are in DD/MM/YYYY format.', 'the top notice names the one date that is written year first (owner, 2026-11-30)'],
  ];
  const back = undoAgreedChanges(readForm(NOV19), changes);
  assert.ok(back === readForm(AUG19), 'with the agreed changes taken out, the November file is the August file');
  // said once more in plain checks, so a failure names the part
  const part = (html, re) => re.exec(html)[0];
  assert.equal(part(readForm(NOV19), /<style>[\s\S]*?<\/style>/), part(readForm(AUG19), /<style>[\s\S]*?<\/style>/), 'the stylesheet');
  assert.equal(part(readForm(NOV19), /<script>[\s\S]*?<\/script>/), part(readForm(AUG19), /<script>[\s\S]*?<\/script>/), 'the form\'s own script');
  assert.ok(!readForm(NOV19).includes(CLOSING_NOTE), 'form 19 has no closing note');
});

test('form 20 November file = the August file + exactly the agreed changes — rows, the closing note and four additions to its script; nothing else differs', () => {
  const I = '        ';
  const incomeAug = `${I}<div class="form-row">\n${I}  <div class="form-group full">\n${I}    <label>${L_INCOME_AUG}</label>\n${I}    <input type="text" placeholder="e.g. CAD 65,000">\n${I}  </div>\n${I}</div>\n`;
  const incomeNov = incomeAug.replace(L_INCOME_AUG, L_INCOME_NOV);
  const G_YEAR = '<div class="form-group"><label>Please specify the tax year</label><input type="text" placeholder="e.g. 2024"></div>';
  const G_LINE = `<div class="form-group"><label>${L_LINE}</label><input type="text"></div>`;
  const account =
      `${I}<div class="form-row">\n${I}  <div class="form-group full">\n${I}    <label>${L_ACCOUNT}</label>\n`
    + `${I}    <select autocomplete="off" onchange="toggleConditional(this, 'ma-oinp-account')">\n`
    + `${I}      <option value="">-- Select --</option>\n${I}      <option value="no">No</option>\n${I}      <option value="yes">Yes</option>\n${I}    </select>\n${I}  </div>\n${I}</div>\n`
    + `${I}<div id="ma-oinp-account" class="conditional">\n${I}  <div class="form-row">\n`
    + `${I}    <div class="form-group full"><label>${L_LOGIN}</label><textarea rows="2" autocomplete="off"${KB} data-no-backup="1" onchange="emptyIfHidden(this)"></textarea></div>\n`
    + `${I}  </div>\n${I}</div>\n`;
  const noteLine = `${I}<div class="important-note">${CLOSING_NOTE}</div>\n`;
  const augRows = rows(I, [G_JOB_AUG, G_EML], [G_SIN]) + incomeAug + rows(I, [G_YEAR, G_LINE]) + yesNo(I, CERT);
  const novRows = rows(I, [G_JOB, G_SIN], [G_EML, G_PIN], [G_EXP, G_PNP]) + account + incomeNov + rows(I, [G_YEAR]) + yesNo(I, CERT) + yesNo(I, L_UNION) + '\n' + noteLine;
  // the form's own script
  const S_HIDE = `        target.classList.remove('visible');\n        target.style.display = 'none';\n`;
  const scriptAug = `${S_HIDE}      }\n    }\n  }\n}\n`;
  const scriptNov = `${S_HIDE}        emptyBoxesIn(target);\n      }\n    }\n`
    + `  } else if (!(targetId.includes('exp') || targetId.includes('foreign'))) {\n`
    + `    // Back on "-- Select --": the follow-up is hidden again, like on "No"\n`
    + `    target.classList.remove('visible');\n    target.style.display = 'none';\n    emptyBoxesIn(target);\n  }\n}\n`
    + `// A follow-up box that is hidden must not keep its text: the page saves every\n// box it holds, shown or not. So a hidden follow-up block is emptied.\n`
    + `function emptyBoxesIn(block) {\n  const boxes = block.querySelectorAll('input, select, textarea');\n  for (let i = 0; i < boxes.length; i++) boxes[i].value = '';\n}\n`
    + `// The same for a box that receives a value while its block is hidden (a saved\n// answer put back into the page after the question was changed to "No").\n`
    + `function emptyIfHidden(box) {\n  const block = box.closest('.conditional');\n  if (block && !block.classList.contains('visible')) box.value = '';\n}\n`
    + `// A browser can put a chosen answer back by itself (Back / Forward, a tab the\n// phone restored) without telling the page. Every follow-up block then follows\n`
    + `// its question again: a box that holds text is never left hidden, and a hidden\n// box never holds text.\n`
    + `function syncFollowUps() {\n  const selects = document.querySelectorAll('select');\n  for (let i = 0; i < selects.length; i++) {\n`
    + `    const hit = /toggleConditional\\(this,\\s*'([^']+)'\\)/.exec(selects[i].getAttribute('onchange') || '');\n`
    + `    if (hit) toggleConditional(selects[i], hit[1]);\n  }\n}\n`
    + `if (typeof window !== 'undefined' && window.addEventListener) {\n  window.addEventListener('pageshow', function () { setTimeout(syncFollowUps, 0); });\n}\n`;
  const nov = readForm(NOV20), aug = readForm(AUG20);
  const back = undoAgreedChanges(nov, [
    [novRows, augRows, 'the rows: new order, PIN / expiry / PNP, the account question + login box, one income box, the union question, the closing note'],
    [scriptNov, scriptAug, 'the script: a hidden follow-up is emptied, "-- Select --" hides it, a box filled while hidden is emptied, blocks follow their question when the page is shown'],
  ]);
  assert.ok(back === aug, 'with the agreed changes taken out, the November file is the August file');
  const part = (html, re) => re.exec(html)[0];
  assert.equal(part(nov, /<style>[\s\S]*?<\/style>/), part(aug, /<style>[\s\S]*?<\/style>/), 'the stylesheet');
  assert.ok(nov.includes('  .conditional { display: none; }\n  .conditional.visible { display: block; }\n'), 'the stylesheet hides a follow-up block until it is opened (the test page models this rule; here it is read from the file)');
  // the closing note: once, the last thing in the section, after the union question — and not on form 19
  assert.equal(nov.split(CLOSING_NOTE).length - 1, 1, 'the closing note is there exactly once');
  assert.equal(nov.split('class="important-note"').length - 1, aug.split('class="important-note"').length - 1 + 1, 'one note more than the August file');
  assert.ok(nov.indexOf(noteLine) > nov.indexOf(`<label>${L_UNION}</label>`), 'after the union question');
  const dom = parseHtml(nov);
  const note = dom.body.querySelectorAll('.important-note').find((n) => n.textContent.trim() === CLOSING_NOTE);
  const siblings = note.parentElement.children;
  assert.equal(siblings[siblings.length - 1], note, 'the last thing in the section');
  const before = siblings[siblings.length - 2];
  assert.ok(before.classList.contains('form-row') && before.querySelector('label').textContent.trim() === L_UNION, 'right after the union question\'s row');
  assert.ok(!note.querySelector('input, select, textarea'), 'it is text, not a box');
});
