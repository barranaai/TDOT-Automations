'use strict';

/**
 * Inline-script regression guard — the repo's documented outage class.
 *
 * Admin/client pages emit their client JS from Node template literals.
 * `node --check` can NOT see that JS (it's a string), and a stray `\n`
 * inside a quoted string becomes a REAL newline in the emitted script —
 * a SyntaxError that kills the whole page's JS (live outage 2026-06-30:
 * "Loading consultation…" forever).
 *
 * This test extracts every emitted <script> block from every exported page
 * builder and vm-parses it, so a template-literal slip breaks the suite
 * instead of production.
 */

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

function assertScriptsParse(html, page, { min = 1 } = {}) {
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m, n = 0;
  while ((m = re.exec(html))) {
    n++;
    try {
      new vm.Script(m[1]);
    } catch (err) {
      assert.fail(`${page}: emitted <script> #${n} does not parse — ${err.message}`);
    }
  }
  assert.ok(n >= min, `${page}: expected at least ${min} <script> block(s), found ${n}`);
}

test('adminCase buildCockpitHTML: emitted scripts parse (incl. hostile caseRef staying inert)', () => {
  const { buildCockpitHTML } = require('../src/routes/adminCase');
  assertScriptsParse(buildCockpitHTML('2026-XX-000'), 'cockpit');
  // The XSS regression: a </script> in caseRef must NOT terminate the block.
  const hostile = buildCockpitHTML('</script><img src=x onerror=alert(1)>');
  assertScriptsParse(hostile, 'cockpit(hostile)');
  assert.ok(!hostile.includes('<img src=x'), 'hostile caseRef never lands raw in the HTML');
});

// The sponsor / inviter card (2026-09-24): its JS is emitted from the same
// template literal, so it lives under the same rules — single quotes +
// concatenation, no backtick, no ${, no backslash escape.
test('adminCase buildCockpitHTML: the sponsor card script posts to the sponsor route and stays inside the inline-JS rules', () => {
  const { buildCockpitHTML } = require('../src/routes/adminCase');
  const html = buildCockpitHTML('2026-SOWP-017');
  const script = (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
  assert.ok(script.includes("'/sponsor'"), 'the emitted script posts to /admin/case-action/:caseRef/sponsor');
  const a = script.indexOf('function renderSponsor'), b = script.indexOf('function renderQTab');
  assert.ok(a !== -1 && b > a, 'renderSponsor is emitted before the questionnaire tab');
  const block = script.slice(a, b);
  assert.ok(!block.includes('`'), 'no backtick inside the renderSponsor block');
  assert.ok(!block.includes('${'), 'no ${ inside the renderSponsor block');
  assert.ok(!block.includes('\\'), 'no backslash escape inside the renderSponsor block (the lost-backslash trap)');
  assert.ok(html.includes('id="sp-card"') && html.includes('id="sp-body"') && html.includes('id="sp-msg"'), 'the card markup is emitted');
});

test('adminLeads queue + detail: emitted scripts parse', () => {
  const { buildLeadsQueueHTML, buildLeadDetailHTML } = require('../src/routes/adminLeads');
  assertScriptsParse(buildLeadsQueueHTML(), 'leads queue');
  assertScriptsParse(buildLeadDetailHTML('12345'), 'lead detail');
});

// The Leads "at a glance" strip (2026-12-08): its parts are only on the page while LEADS_GLANCE is on.
test('adminLeads queue with LEADS_GLANCE on: emitted scripts parse, no mangled regex, the strip script is on the page', () => {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEADS_GLANCE'), old = process.env.LEADS_GLANCE;
  process.env.LEADS_GLANCE = 'on';
  try {
    const html = require('../src/routes/adminLeads').buildLeadsQueueHTML();
    assertScriptsParse(html, 'leads queue (glance on)', { min: 3 });
    assertNoMangledRegexes(html, 'leads queue (glance on)');
    assert.ok(html.includes('win.LeadsGlance = api'), 'the strip script is emitted');
    // the Consultations page reads the box's link (?list=booked&when=week) only while the switch is on
    const cq = require('../src/routes/adminConsultation').buildQueueHTML();
    assertScriptsParse(cq, 'consultation queue (glance on)');
    assertNoMangledRegexes(cq, 'consultation queue (glance on)');
    assert.ok(cq.includes('function consultInitial(st)') && cq.includes('initial: consultInitial'), 'the link reading is emitted');
    assert.ok(cq.includes('var TEST = /\\btest client\\b|\\be2e\\b/i;'), 'the "Test records hidden" filter keeps its regex whole');
    assert.ok(html.includes('glanceWindow: function () {'), 'the Leads list reads the boxes\' own 7 days');
  } finally { if (had) process.env.LEADS_GLANCE = old; else delete process.env.LEADS_GLANCE; }
});

// The Lead plan box (Round 2 Part A, 2026-12-08): only on the lead page while LEAD_QUALIFY is panel / on and the column is made.
test('adminLeads detail with the Lead plan on: emitted scripts parse, no mangled regex, the Lead plan script is on the page', () => {
  const board = require('../src/data/newLeadsBoard.json');
  const keepCol = board.columns.leadPlan, had = Object.prototype.hasOwnProperty.call(process.env, 'LEAD_QUALIFY'), old = process.env.LEAD_QUALIFY;
  board.columns.leadPlan = 'long_text_inline_test';
  try {
    for (const mode of ['panel', 'on']) {
      process.env.LEAD_QUALIFY = mode;
      const html = require('../src/routes/adminLeads').buildLeadDetailHTML('12345');
      assertScriptsParse(html, `lead detail (lead plan ${mode})`);
      assertNoMangledRegexes(html, `lead detail (lead plan ${mode})`);
      const { LEAD_PLAN_JS, leadPlanJs } = require('../src/routes/leadPlanUi');
      // panel: the box script exactly as on 101eec0; on: the Part B build of it (closing swaps, closing off at page build)
      const js = mode === 'panel' ? LEAD_PLAN_JS : leadPlanJs({ on: true, close: false });
      assert.ok(html.includes(js) && html.includes('function tdotLeadPlan(o)'), 'the Lead plan script is emitted');
      for (const s of [js, leadPlanJs({ on: true, close: true })]) assert.ok(!s.includes('`') && !s.includes('${') && !s.includes('\\'), 'inside the inline-JS rules');
    }
  } finally {
    board.columns.leadPlan = keepCol;
    if (had) process.env.LEAD_QUALIFY = old; else delete process.env.LEAD_QUALIFY;
  }
});

// "✎ Edit" on the Case status card (2026-12-23): its box script is only on the record page while CONSULT_STATUS_EDIT is on.
test('adminConsultation detail with CONSULT_STATUS_EDIT on: emitted scripts parse, no mangled regex, the edit box is on the page', () => {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CONSULT_STATUS_EDIT'), old = process.env.CONSULT_STATUS_EDIT;
  process.env.CONSULT_STATUS_EDIT = 'on';
  try {
    const html = require('../src/routes/adminConsultation').buildDetailHTML('12345');
    assertScriptsParse(html, 'consultation detail (status edit on)');
    assertNoMangledRegexes(html, 'consultation detail (status edit on)');
    const { CONSULT_STATUS_EDIT_JS } = require('../src/routes/consultStatusEditBox');
    assert.ok(html.includes(CONSULT_STATUS_EDIT_JS) && html.includes('id="btn-cs-edit"'), 'the edit box script and button are emitted');
    assert.ok(!CONSULT_STATUS_EDIT_JS.includes('`') && !CONSULT_STATUS_EDIT_JS.includes('${') && !CONSULT_STATUS_EDIT_JS.includes('\\'), 'inside the inline-JS rules');
  } finally { if (had) process.env.CONSULT_STATUS_EDIT = old; else delete process.env.CONSULT_STATUS_EDIT; }
});

test('adminConsultation queue + detail: emitted scripts parse', () => {
  const { buildQueueHTML, buildDetailHTML } = require('../src/routes/adminConsultation');
  assertScriptsParse(buildQueueHTML(), 'consultation queue');
  assertScriptsParse(require('../src/routes/adminConsultation').buildRetainersHTML(), 'retainers page');
  assertScriptsParse(buildDetailHTML('12345'), 'consultation detail');
});

test('clientPortalService buildPortalPage: the upload script parses, hostile values stay inert', () => {
  const { buildPortalPage, clientStage } = require('../src/services/clientPortalService');
  const snap = {
    clientName: 'X</script><script>alert(1)</script>', caseRef: 'R</script>', caseType: 'T', caseSubType: null,
    caseStage: 'Document Collection Started', accessToken: 't</script>',
    qReadinessPct: 10, docCounts: { total: 1, received: 0, reviewed: 0, rework: 0, missing: 1 },
    docItems: [{ id: '1', name: 'Doc `with` "quotes"\n and newline', status: 'Missing', category: 'C', applicantType: 'Principal Applicant', reviewNotes: '', clientInstructions: '', lastUpload: '' }],
    totalMembers: 1, submittedMembers: 0, journey: clientStage('Document Collection Started'),
    timeline: [], payments: null,
  };
  const html = buildPortalPage(snap);
  assertScriptsParse(html, 'client portal');
  const scripts = html.match(/<script>[\s\S]*?<\/script>/g) || [];
  assert.equal(scripts.length, 1, 'hostile </script> in embedded values must not split the script block');
});

// ─── lost-backslash guard (live bug 2026-08-15) ──────────────────────────────
// Inside a Node template literal, `\s` silently emits `s` — the co-signer
// email regex became /^[^s@]+@…/ and rejected every address containing an
// "s"; the month filter's \d{4}-\d{2} became unmatchable. vm-parsing can't
// catch this (the mangled regex is valid JS), so scan every emitted regex
// literal for the tell-tale mangled atoms.
function assertNoMangledRegexes(html, page) {
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    for (const rx of m[1].match(/\/(?:[^\/\\\n]|\\.)+\/[gimuy]*/g) || []) {
      assert.ok(!/\[\^s@\]|\[\^@s\]|\(d\{|[^\\]d\{\d|\[\^s\]/.test(rx),
        `${page}: regex literal looks like it lost a backslash in the template: ${rx}`);
    }
  }
}

// The Client ID backfill page (2026-11-25): its script sits in a template literal too.
test('clientIdBackfillPage: the emitted script parses, carries no mangled regex, and keeps the inline-JS rules', () => {
  const page = require('../src/routes/clientIdBackfillPage');
  const html = page.buildBackfillHTML();
  assertScriptsParse(html, 'client id backfill');
  assertNoMangledRegexes(html, 'client id backfill');
  assert.ok(!page.PAGE_JS.includes('`'), 'no backtick in the page script');
  assert.ok(!page.PAGE_JS.includes('${'), 'no ${ in the page script');
  assert.ok(!page.PAGE_JS.includes('\\'), 'no backslash in the page script (the lost-backslash trap)');
  const denied = page.buildDeniedHTML('</p><script>alert(1)</script>', '/q/auth/monday?returnTo=%2Fx');
  assert.ok(!denied.includes('<script>alert(1)'), 'a message stays inert');
});

const queue0 = () => require('../src/routes/adminConsultation').buildQueueHTML();
test('emitted page scripts carry no backslash-mangled regex literals', async () => {
  const consult = require('../src/routes/adminConsultation');
  assertNoMangledRegexes(consult.buildQueueHTML(), 'consultation queue');
  assertNoMangledRegexes(consult.buildRetainersHTML(), 'retainers page');
  assertNoMangledRegexes(consult.buildDetailHTML('1'), 'consultation detail');
  const leads = require('../src/routes/adminLeads');
  assertNoMangledRegexes(leads.buildLeadsQueueHTML(), 'leads queue');
  assertNoMangledRegexes(leads.buildLeadDetailHTML('1'), 'lead detail');
  const { buildCockpitHTML } = require('../src/routes/adminCase');
  assertNoMangledRegexes(buildCockpitHTML('2026-XX-000'), 'cockpit');
  // the Cases and Summary pages (2026-11-05: the Cases list's filters are the shared engine's, injected with toString)
  const dash = require('../src/routes/adminDashboard');
  for (const path of ['/', '/summary']) {
    const layer = dash.stack.find((l) => l.route && l.route.path === path);
    const html = await new Promise((resolve) => layer.route.stack[0].handle({ query: {} }, { type: () => ({ send: resolve }) }));
    assertNoMangledRegexes(html, 'dashboard ' + path);
  }
  // the shared list engine's date check keeps its real \d once it is on a page
  assert.ok(queue0().includes("function okDay(v) { v = s(v); return /^\\d{4}-\\d{2}-\\d{2}$/.test(v) ? v : ''; }"), 'the list engine emits with real \\d');
  assert.ok(queue0().includes("if (!/^\\d{2}:\\d{2}$/.test(t)) return 'none';"), 'the Consultations time-of-day check emits with real \\d');
  // the two repaired regexes, pinned exactly as EMITTED
  const detail = consult.buildDetailHTML('1');
  assert.ok(detail.includes('[^\\s@]+@[^\\s@]+\\.[^\\s@]+'), 'co-signer email regex emits with real \\s');
  const queue = consult.buildQueueHTML();
  assert.ok(queue.includes('(\\d{4})-(\\d{2})-(\\d{2})'), 'the date helper emits with real \\d');
});

// ─── questionnaire engines (coverage hole found 2026-08-21) ─────────────────
// buildFormPage/buildReviewFormPage were NEVER parsed here — a raw `\n`
// inside an alert string (single backslash in the template literal) shipped
// to production and killed the ENTIRE client questionnaire engine (no
// prefill, no save, no submit) while every HTTP probe still returned 200.
// Parse the emitted engine for EVERY form file, single- and multi-member,
// plus the staff review engine.

test('questionnaire client engine: emitted scripts parse for every form (single + multi-member)', () => {
  const fs   = require('node:fs');
  const path = require('node:path');
  const { FORMS_DIR } = require('../config/questionnaireFormMap');
  const svc  = require('../src/services/htmlQuestionnaireService');

  const forms = fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith('.html'));
  assert.ok(forms.length >= 15, `expected the full form library, found ${forms.length}`);

  const members = [
    { key: 'primary', label: "O'Hara `x` \"q\"", type: 'Principal Applicant' },
    { key: 'member-2', label: 'Spouse </script>', type: 'Spouse' },
  ];
  // The sponsor's own section (sponsor onboarding, 2026-09-24): its label is
  // the inviter name typed on the lead — hostile here, as any client value.
  const withSponsor = [...members, { key: 'sponsor', type: 'Sponsor', label: '</script>' }];
  for (const formFile of forms) {
    const single = svc.buildFormPage({ formFile, caseRef: '2026-XX-000', token: 'TDOT-x', formKey: 'primary', members: [] });
    assertScriptsParse(single, `client engine [${formFile}]`);
    assertNoMangledRegexes(single, `client engine [${formFile}]`);

    const multi = svc.buildFormPage({ formFile, caseRef: '2026-XX-000', token: 'TDOT-x', formKey: 'primary', members, allowedMemberTypes: ['Spouse', 'Dependent Child'] });
    assertScriptsParse(multi, `client engine multi [${formFile}]`);

    const sponsor = svc.buildFormPage({ formFile, caseRef: '2026-XX-000', token: 'TDOT-x', formKey: 'primary', members: withSponsor, allowedMemberTypes: ['Worker Spouse', 'Dependent Child'] });
    assertScriptsParse(sponsor, `client engine sponsor [${formFile}]`);
    assert.ok((sponsor.match(/<script>[\s\S]*?<\/script>/g) || []).length === (multi.match(/<script>[\s\S]*?<\/script>/g) || []).length,
      `client engine sponsor [${formFile}]: a </script> in the sponsor's label must not split a script block`);
  }
});

test('questionnaire review engine + overview: emitted scripts parse', () => {
  const fs   = require('node:fs');
  const { FORMS_DIR } = require('../config/questionnaireFormMap');
  const svc  = require('../src/services/htmlQuestionnaireService');
  const formFile = fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith('.html'))[0];

  const savedFields = [{ section: 'S', label: "L `x` \"q\"\n", key: 'k', value: "v with 'quotes' and </script>" }];
  const review = svc.buildReviewFormPage({
    formFile, caseRef: '2026-XX-000', formKey: 'primary', staffName: "O'Brien",
    savedFields, savedFlags: { k: { note: 'fix </script>' } },
    members: [{ key: 'primary', label: 'PA', type: 'Principal Applicant', fields: savedFields, flags: {} }],
    formKeySuffix: '',
  });
  assertScriptsParse(review, 'review engine');
  assertNoMangledRegexes(review, 'review engine');

  const overview = svc.buildOverviewPage({
    caseRef: '2026-XX-000', token: 'TDOT-x',
    members: [{ key: 'primary', label: 'PA', type: 'Principal Applicant', status: 'In Progress', completionPct: 10 }],
    formFiles: { primary: formFile }, allowedMemberTypes: ['Spouse'],
  });
  assertScriptsParse(overview, 'overview page');
});

// ─── documentReviewFormService (coverage gap found 2026-08-21 staff review) ──
// The /d/:caseRef/review "Full review page" builder emits a client script from
// a template literal but was the only staff builder NOT parse-guarded here — a
// lost backslash or a </script> in a client-supplied filename/note could ship
// silently. Parse it with hostile item data.
test('documentReviewFormService buildReviewPage: emitted script parses, hostile item data stays inert', () => {
  const svc = require('../src/services/documentReviewFormService');
  const items = [{
    id: '1', name: 'Passport </script><img src=x onerror=alert(1)>',
    category: 'Identity', applicantType: 'Principal Applicant',
    applicantLabel: 'PA `x` "q" </script>', status: 'Received',
    reviewNotes: "rework: fix </script> and 'quote'", clientInstructions: '',
    clientReply: 'client said </script>', lastUpload: '2026-08-01',
  }];
  const html = svc.buildReviewPage({
    caseRef: '2026-XX-000', clientName: "O'Hara </script><script>alert(1)</script>",
    staffName: "O'Brien", items, folderLinks: { '1': 'https://x/</script>' },
  });
  assertScriptsParse(html, 'doc review page');
  assertNoMangledRegexes(html, 'doc review page');
  const scripts = html.match(/<script>[\s\S]*?<\/script>/g) || [];
  scripts.forEach((block, i) => {
    const inner = block.replace(/^<script>/, '').replace(/<\/script>$/, '');
    assert.ok(!/<\/script/i.test(inner), `doc review page: block ${i} — a </script> in client data must not terminate the script`);
  });
});

test('questionnaire pages are full-width on BOTH engines (client + review); print page untouched', () => {
  const fs = require('node:fs');
  const { FORMS_DIR } = require('../config/questionnaireFormMap');
  const svc = require('../src/services/htmlQuestionnaireService');
  const formFile = fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith('.html'))[0];
  const client = svc.buildFormPage({ formFile, caseRef: '2026-XX-000', token: 't', formKey: 'primary', members: [] });
  const review = svc.buildReviewFormPage({ formFile, caseRef: '2026-XX-000', formKey: 'primary', staffName: 'S', savedFields: [], savedFlags: {}, members: [], formKeySuffix: '' });
  const rule = /\.container \{ max-width: none !important;[^}]*padding: 0 10px 60px !important; \}/;
  assert.match(client, rule, 'client questionnaire is full-width with minimal side padding');
  assert.match(review, rule, 'consultant review is full-width with minimal side padding');
  // The override must come AFTER the form's own 960px rule so it wins on cascade too, not just !important.
  assert.ok(client.indexOf('max-width: 960px') < client.indexOf('max-width: none !important'), 'override injected after the authored CSS');
  assert.equal(typeof svc.buildPrintPage, 'undefined', 'the HTML print page is gone — Export PDF serves a real PDF (questionnairePdfService.exportCasePdf)');
});

test('table cells wrap on BOTH engines: text inputs → auto-growing textareas; collectors widened', () => {
  const fs = require('node:fs');
  const { FORMS_DIR } = require('../config/questionnaireFormMap');
  const svc = require('../src/services/htmlQuestionnaireService');
  const src = fs.readFileSync(require.resolve('../src/services/htmlQuestionnaireService'), 'utf8');
  const formFile = fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith('.html'))[0];
  const client = svc.buildFormPage({ formFile, caseRef: '2026-XX-000', token: 't', formKey: 'primary', members: [] });
  const review = svc.buildReviewFormPage({ formFile, caseRef: '2026-XX-000', formKey: 'primary', staffName: 'S', savedFields: [], savedFlags: {}, members: [], formKeySuffix: '' });
  for (const [name, html] of [['client', client], ['review', review]]) {
    assert.match(html, /function convertTableCellInputs\(root\)/, `${name}: conversion function emitted`);
    assert.match(html, /textarea\.tdot-wrap-cell \{[^}]*white-space:pre-wrap/, `${name}: wrapping CSS emitted`);
    assert.match(html, /convertTableCellInputs\(document\);\s*\n\s*watchTableCells\(\);/, `${name}: conversion + row-watcher run at init`);
  }
  // Every dynamic-table collector must see textareas, or converted cells would silently drop from saves/review.
  assert.equal((src.match(/row\.querySelectorAll\('input, select'\)/g) || []).length, 0, 'no collector left on the narrow selector');
  assert.equal((src.match(/row\.querySelectorAll\('input, select, textarea'\)/g) || []).length, 2, 'both table collectors widened');
});

// Round 2 Part B step 3 (2026-12-09): the Leads list with the Lead plan (LEAD_QUALIFY=on), glance on / off, odd owner names.
// Since 2026-12-10 it is the list by category (the cards, the stage groups): closing on / off too, and every page
// function of leadsPlanListUi.js (LQL_ROW_FUNCTIONS + lqlStart) inside the inline-JS rules, each parsing alone — with the
// "Due today" toggle, each group heading's own Export, and the "at a glance" boxes' click (leadsGlanceUi.js lqlGlanceShow).
test('adminLeads list with LEAD_QUALIFY=on: every script parses, no mangled regex, the page pieces inside the inline-JS rules', () => {
  const board = require('../src/data/newLeadsBoard.json');
  const LQL = require('../src/routes/leadsPlanListUi');
  const LF = require('../src/routes/leadsTableFilters');
  const GUI = require('../src/routes/leadsGlanceUi');
  const keys = ['LEAD_QUALIFY', 'LEADS_GLANCE', 'LEAD_SHEET_OWNERS', 'LEAD_CLOSE'];
  const keep = keys.map((k) => [k, Object.prototype.hasOwnProperty.call(process.env, k), process.env[k]]);
  const keepCol = board.columns.leadPlan;
  board.columns.leadPlan = keepCol || 'long_text_inline_test';
  try {
    process.env.LEAD_QUALIFY = 'on';
    for (const g of ['', 'on']) for (const cl of ['', 'on']) for (const ow of ['', 'urgent-ready=Melanie', 'no-fit=<\/script>`${x}\\y; future=Zoë O’Neil']) {
      if (g) process.env.LEADS_GLANCE = g; else delete process.env.LEADS_GLANCE;
      if (cl) process.env.LEAD_CLOSE = cl; else delete process.env.LEAD_CLOSE;
      if (ow) process.env.LEAD_SHEET_OWNERS = ow; else delete process.env.LEAD_SHEET_OWNERS;
      const html = require('../src/routes/adminLeads').buildLeadsQueueHTML();
      const what = `leads queue (by category, glance ${g || 'off'}, closing ${cl || 'off'})`;
      assert.ok(html.includes('id="q-cat"') && html.includes('"close":' + (cl ? 'true' : 'false') + ','), `${what}: the category page, built with closing ${cl || 'off'}`);
      assertScriptsParse(html, what, { min: g ? 4 : 3 });
      assertNoMangledRegexes(html, what);
      // each new page function is on the page as written (the trip through the template literal changed nothing)
      for (const f of [LQL.lqlDueToggle, LQL.lqlExportGroup, LQL.lqlGrpExport]) assert.equal(html.split(f.toString()).length, 2, `${what}: ${f.name} once, unchanged`);
      assert.equal(html.split(GUI.lqlGlanceShow.toString()).length, g ? 2 : 1, `${what}: the glance boxes' click only with the strip`);
      assert.ok(html.includes('id="btn-due"'), `${what}: the Due today button`);
    }
    assert.ok(LQL.LQL_ROW_FUNCTIONS.length >= 40 && LQL.LQL_ROW_FUNCTIONS.includes(LQL.lqlRenderRows) && LQL.LQL_ROW_FUNCTIONS.includes(LQL.lqlDrawGroups), 'the page functions of the category list');
    for (const f of [LQL.lqlDueToggle, LQL.lqlExportGroup, LQL.lqlGrpExport]) assert.ok(LQL.LQL_ROW_FUNCTIONS.includes(f), `${f.name} is one of the page functions`);
    for (const f of LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart, LF.leadsPlanAddOn, LF.leadsPlanOpts, GUI.lqlGlanceShow])) {
      const s = f.toString();
      assert.ok(!s.includes('`') && !s.includes('${') && !s.includes('\\'), `${f.name}: inside the inline-JS rules`);
      assert.doesNotThrow(() => new vm.Script('(' + s + ')'), `${f.name}: parses alone`);
    }
  } finally {
    board.columns.leadPlan = keepCol;
    for (const [k, had, v] of keep) { if (had) process.env[k] = v; else delete process.env[k]; }
  }
});

// Round 2 Part B step 9b (2026-12-09): the 3rd booking reminder live (approval stubbed through BR.io) — the Leads page and
// the lead page still parse, with the plain list, the glance strip and the Lead plan sheets.
test('adminLeads with the 3rd booking reminder live: every script parses, no mangled regex', () => {
  const BR = require('../src/services/bookingRemindersService');
  const keys = ['BOOKING_REMINDER_3', 'BOOKING_REMINDER_3_FROM', 'LEADS_GLANCE', 'LEAD_QUALIFY', 'LEAD_CLOSE'];
  const keep = keys.map((k) => [k, Object.prototype.hasOwnProperty.call(process.env, k), process.env[k]]);
  const keepOk = BR.io.r3TextApproved;
  try {
    BR.io.r3TextApproved = () => true;
    process.env.BOOKING_REMINDER_3 = 'on'; process.env.BOOKING_REMINDER_3_FROM = '2026-12-15';
    for (const lq of ['', 'on']) for (const g of ['', 'on']) for (const cl of (lq ? ['', 'on'] : [''])) {
      if (lq) process.env.LEAD_QUALIFY = lq; else delete process.env.LEAD_QUALIFY;
      if (g) process.env.LEADS_GLANCE = g; else delete process.env.LEADS_GLANCE;
      if (cl) process.env.LEAD_CLOSE = cl; else delete process.env.LEAD_CLOSE;
      const html = require('../src/routes/adminLeads').buildLeadsQueueHTML();
      assert.ok(html.includes('reminder3'), 'the 3rd reminder is on the page');
      assertScriptsParse(html, `leads queue (3rd reminder, lq ${lq || 'unset'}, glance ${g || 'off'}, closing ${cl || 'off'})`);
      assertNoMangledRegexes(html, `leads queue (3rd reminder, lq ${lq || 'unset'}, glance ${g || 'off'}, closing ${cl || 'off'})`);
      assertScriptsParse(require('../src/routes/adminLeads').buildLeadDetailHTML('501'), 'lead detail (3rd reminder)');
    }
  } finally {
    BR.io.r3TextApproved = keepOk;
    for (const [k, had, v] of keep) { if (had) process.env[k] = v; else delete process.env[k]; }
  }
});

// The new Leads page (LEADS_NEW_LOOK, 2026-12-19): its scripts parse in preview and on.
test('leadsPortalPage buildLeadsPortalHTML: emitted scripts parse (preview and on)', () => {
  const keep = { a: process.env.LEADS_NEW_LOOK, b: process.env.LEAD_QUALIFY };
  try {
    process.env.LEAD_QUALIFY = 'on';
    for (const v of ['preview', 'on']) {
      process.env.LEADS_NEW_LOOK = v;
      assertScriptsParse(require('../src/routes/leadsPortalPage').buildLeadsPortalHTML(), 'new leads page ' + v);
    }
  } finally {
    process.env.LEADS_NEW_LOOK = keep.a == null ? '' : keep.a;
    if (keep.b == null) delete process.env.LEAD_QUALIFY; else process.env.LEAD_QUALIFY = keep.b;
  }
});

test('adminConsultation queue with LEADS_NEW_LOOK on (with and without LEADS_GLANCE): emitted scripts parse', () => {
  const keep = { n: process.env.LEADS_NEW_LOOK, g: process.env.LEADS_GLANCE };
  try {
    process.env.LEADS_NEW_LOOK = 'on';
    for (const g of [undefined, 'on']) {
      if (g) process.env.LEADS_GLANCE = g; else delete process.env.LEADS_GLANCE;
      const cq = require('../src/routes/adminConsultation').buildQueueHTML();
      assertScriptsParse(cq, 'consultation queue (new look ' + (g || 'glance off') + ')');
      assertNoMangledRegexes(cq, 'consultation queue (new look)');
      assert.ok(cq.includes('function consultFromLeads(st)'));
    }
  } finally {
    if (keep.n === undefined) delete process.env.LEADS_NEW_LOOK; else process.env.LEADS_NEW_LOOK = keep.n;
    if (keep.g === undefined) delete process.env.LEADS_GLANCE; else process.env.LEADS_GLANCE = keep.g;
  }
});
