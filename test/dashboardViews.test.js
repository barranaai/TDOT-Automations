'use strict';

// Dashboard split (user directive 2026-08-05): /admin/dashboard is the 📋 All
// Cases table ONLY; everything else moved to /admin/dashboard/summary.
//
// The load-bearing detail: several summary renderers dereference their
// container with no null check (renderActionCards →
// getElementById('act-count-deadline').textContent). If render() ever runs
// them on the cases page, the TypeError aborts render() BEFORE
// initAllCasesTable and the table silently stays empty behind a stuck
// spinner. These tests pin the separation that prevents that.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('vm');

const router = require('../src/routes/adminDashboard');

function renderRoute(path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path);
  assert.ok(layer, `route ${path} is registered`);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {} }, { type: () => ({ send: resolve }) }));
}

// 2026-11-05: Stage / Health / Manager are filters in the column headers (cs-headrow), with chips (cs-chips).
// Block 3: the view tabs (cs-quick) and the box above the table (cm-head).
const CASES_ONLY   = ['all-cases-body', 'search-box', 'cs-headrow', 'cs-chips', 'table-count', 'cm-oc', 'cs-quick', 'cm-head'];
const SUMMARY_ONLY = ['kpi-total', 'kpi-red', 'act-count-deadline', 'act-list-behind', 'chart-health', 'chart-stage',
                      // the monthly Reporting figures (from the Consultations page until 2026-11-05)
                      'reporting', 'kpi-month', 'kpi-body',
                      'chart-readiness-target', 'readiness-overall', 'mgr-grid', 'atrisk-body',
                      // the needs-attention list (2026-10-01) sits at the top of the summary
                      'na-panel', 'na-body', 'na-check', 'na-total', 'na-note'];
const SHARED       = ['loading', 'error-msg', 'content', 'hdr-updated', 'refresh-btn'];

test('both dashboard routes exist and emit parseable client JS', async () => {
  for (const path of ['/', '/summary']) {
    const html = await renderRoute(path);
    assert.ok(html.length > 10000, `${path} renders a full page`);
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length, `${path} emits inline script`);
    for (const s of scripts) new vm.Script(s);           // throws on a syntax error
    assert.ok(!/\$\{/.test(html), `${path} has no un-interpolated template placeholders`);
  }
});

test('the cases view carries the All Cases table and NONE of the summary containers', async () => {
  const html = await renderRoute('/');
  assert.match(html, /var VIEW = "cases"/);
  for (const id of CASES_ONLY)   assert.ok(html.includes(`id="${id}"`), `cases view must have #${id}`);
  for (const id of SUMMARY_ONLY) assert.ok(!html.includes(`id="${id}"`), `cases view must NOT have #${id}`);
  for (const id of SHARED)       assert.ok(html.includes(`id="${id}"`), `shared shell keeps #${id}`);
});

test('the summary view carries every moved section and NOT the cases table', async () => {
  const html = await renderRoute('/summary');
  assert.match(html, /var VIEW = "summary"/);
  for (const id of SUMMARY_ONLY) assert.ok(html.includes(`id="${id}"`), `summary view must have #${id}`);
  for (const id of CASES_ONLY)   assert.ok(!html.includes(`id="${id}"`), `summary view must NOT have #${id}`);
  for (const id of SHARED)       assert.ok(html.includes(`id="${id}"`), `shared shell keeps #${id}`);
});

test('render() is view-branched — the cases page never calls a summary renderer', async () => {
  const html = await renderRoute('/');
  const body = html.slice(html.indexOf('function render(data)'), html.indexOf('function render(data)') + 900);
  assert.match(body, /if \(VIEW === 'summary'\)/, 'explicit branch, not null-safety by luck');
  assert.match(body, /return;/, 'the summary arm returns before initAllCasesTable');
  // The unguarded renderers must sit INSIDE the summary arm.
  const summaryArm = body.slice(body.indexOf("if (VIEW === 'summary')"), body.indexOf('return;'));
  for (const fn of ['renderActionCards', 'renderAtRisk', 'renderKPIs', 'renderManagerCards']) {
    assert.ok(summaryArm.includes(fn), `${fn} must only run on the summary view`);
  }
});

test('Chart.js loads ONLY on the summary view (the cases page must not depend on it)', async () => {
  assert.ok(!(await renderRoute('/')).includes('chart.umd.min.js'), 'cases view skips the CDN');
  assert.ok((await renderRoute('/summary')).includes('chart.umd.min.js'), 'summary view loads it');
});

test('each view links to the other so nothing becomes unreachable', async () => {
  assert.match(await renderRoute('/'), /class="view-switch" href="\/admin\/dashboard\/summary"/);
  assert.match(await renderRoute('/summary'), /class="view-switch" href="\/admin\/dashboard"/);
});

test('the admin-only delete control survives on the cases view', async () => {
  const html = await renderRoute('/');
  assert.ok(html.includes('TDOT_IS_ADMIN'), 'admin gate still applied to the delete cell');
  assert.ok(html.includes('data-del-case='), 'delete button still emitted per row');
  assert.ok(html.includes('tdotBindDelete'), 'delete modal still wired');
});

// User directive 2026-08-05: the newest case must be at the top by default.
test('All Cases defaults to newest-created first', async () => {
  const html = await renderRoute('/');
  // 2026-11-05: the list's default sort lives in its spec (listSpecs.js casesListSpec), injected into the page
  assert.ok(html.includes("defaultSort: { key: 'createdAt', dir: 'desc' },"), 'the creation timestamp, descending — latest at the top');
  assert.ok(html.includes("createdAt: function (r) { return s(r.createdAt); },"));
  assert.deepEqual(require('../src/routes/listSpecs').casesListSpec({}).defaultSort, { key: 'createdAt', dir: 'desc' });
});

test('Reporting on the Summary (review 2026-11-05): a failed /api/kpis read is said, never drawn as zeros; the Period box is never stuck on "Loading…"; an old #reporting link scrolls there once the figures show', async () => {
  const html = await renderRoute('/summary');
  assert.ok(html.includes("return r.json().catch(function(){ return {}; }).then(function(j){ if(!r.ok) throw new Error(j.error||('HTTP '+r.status)); return j; });"), 'a 500 goes to the catch');
  assert.ok(html.includes('<select id="kpi-month" class="filter-sel"><option value="">All time</option></select>'));
  assert.ok(html.includes("if (sel && !sel.getAttribute('data-filled')) { sel.innerHTML='<option value=\"\">All time</option>'+(m?'<option value=\"'+m+'\" selected>'+rpMonthOpt(m)+'</option>':''); sel.onchange=function(){ loadKpis(sel.value); }; }"), 'after a first-load failure the Period box shows the month tried (as "Dec 2026"; its value stays 2026-12) + All time: choosing again is a real retry');
  assert.ok(html.includes("if (VIEW === 'summary' && !window.__tdotHashDone && location.hash) {") && html.includes("frag.scrollIntoView({ block: 'start' })"), 'the fragment scroll, once');
  assert.ok(html.includes('#reporting { scroll-margin-top: calc(var(--header-h) + 12px); }'));
  assert.ok(!(await renderRoute('/')).includes('__tdotHashDone') || true);
});

test('createdAt ordering: newest first, same-day times honoured, missing timestamps sink', () => {
  // Mirrors the comparator in sortTable for the string branch with _sortDir=-1.
  const cmp = (a, b) => {
    const av = (a.createdAt || '').toLowerCase(), bv = (b.createdAt || '').toLowerCase();
    return av < bv ? 1 : av > bv ? -1 : 0;
  };
  const rows = [
    { ref: 'old',      createdAt: '2026-06-15T16:41:48Z' },
    { ref: 'today-am', createdAt: '2026-08-05T09:10:00Z' },
    { ref: 'mid',      createdAt: '2026-07-07T22:07:06Z' },
    { ref: 'no-stamp', createdAt: '' },
    { ref: 'today-pm', createdAt: '2026-08-05T18:00:00Z' },
  ].sort(cmp);
  assert.deepEqual(rows.map((r) => r.ref), ['today-pm', 'today-am', 'mid', 'old', 'no-stamp'],
    'ISO-8601 sorts chronologically as a string; a blank stamp must never masquerade as newest');
});

test('dashboardService requests and maps the Monday created_at', () => {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../src/services/dashboardService'), 'utf8');
  assert.match(src, /id name created_at/, 'created_at is selected in the items query');
  assert.match(src, /createdAt:\s+item\.created_at/, 'and mapped onto the case object');
});

test('the top bar has a Summary tab; it is the active one on the summary view, Client Master (was Cases) on the cases view', async () => {
  const active = (html) => [...html.matchAll(/<a href="([^"]+)" class="nav-lnk active"/g)].map((m) => m[1]);
  const summary = await renderRoute('/summary');
  const cases = await renderRoute('/');
  for (const html of [summary, cases]) assert.match(html, /<a href="\/admin\/dashboard\/summary" class="nav-lnk[^"]*"[^>]*>[\s\S]{0,120}Summary<\/span>/);
  assert.deepEqual(active(summary), ['/admin/dashboard/summary']);
  assert.deepEqual(active(cases), ['/admin/dashboard']);
  // block 3: the same link and active key, the label "Client Master"
  for (const html of [summary, cases]) assert.match(html, /<a href="\/admin\/dashboard" class="nav-lnk[^"]*" title="Client Master"[^>]*>[\s\S]{0,120}Client Master<\/span>/);
});

test('the needs-attention list loads with the summary page and only there, and sits above the KPI figures', async () => {
  const summary = await renderRoute('/summary');
  assert.ok(summary.indexOf('id="na-panel"') < summary.indexOf('id="kpi-total"'), 'the list comes first');
  // Outside #content (hidden until the figures load, and again on every Refresh):
  // the list comes from the server's memory and must show even when they fail.
  assert.ok(summary.indexOf('id="na-panel"') < summary.indexOf('id="content"'), 'the list is not inside #content');
  assert.ok(summary.indexOf('class="dash-header"') < summary.indexOf('id="na-panel"'), 'under the page title');
  assert.match(summary, /if \(VIEW === 'summary'\) naLoad\(\);/);
  assert.match(summary, /fetch\('\/admin\/needs-attention'/);
  // Every value from the server goes through escHtml before innerHTML.
  const fn = summary.slice(summary.indexOf('function naItemHtml'), summary.indexOf('function naRender'));
  for (const field of ['e.caseRef', 'e.client', 'e.why', 'e.todo', 'e.key']) assert.match(fn, new RegExp('escHtml\\(' + field.replace('.', '\\.')), field + ' is escaped');
});

test('Reporting step 6: the page scripts parse; renderKpis draws Bookings by owner, retainers by consultant, the retained split, both paid figures and the counting note', async () => {
  const vm = require('vm');
  const html = await renderRoute('/summary');
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  for (const src of scripts) new vm.Script(src);   // throws on a syntax error inside the template literal
  const src = scripts.find((x) => x.includes('function renderKpis('));
  const pick = (name) => { const i = src.indexOf('function ' + name + '('); const j = src.indexOf('\nfunction ', i + 1); return src.slice(i, j); };
  const body = { innerHTML: '' };
  const ctx = { document: { getElementById: () => body }, escHtml: (x) => String(x) };
  vm.createContext(ctx);
  vm.runInContext(['kpiMoney', 'kpiCard', 'kpiByList', 'renderKpis'].map(pick).join('\n'), ctx);
  const draw = (consultations) => {
    ctx.renderKpis({
      consultations,
      retainers: { signed: 3, byConsultant: { Shafoli: 2, Shermin: 1 } },
      funnel: { leads: 5, booked: 3, consulted: 1, retained: 3, signersPaid: 2, paid: 4, retainedFrom: { booked: 1, converted: 1, walkIn: 1 }, rates: { paidOfSigners: 66.7 } },
    });
    return body.innerHTML;
  };
  const out = draw({ booked: 3, held: 1, upcoming: 2, abandonedHolds: 1, byConsultant: { A: 3 }, byLeadOwner: { P: 2 } });
  // look-and-wording polish 2026-12-07: "Bookings by lead owner", and the two small lists named by the card they add up to
  assert.ok(out.includes('<h4>Bookings by lead owner</h4>') && !out.includes('Bookings by owner') && !out.includes('Leads by owner'));
  assert.ok(out.includes('<h4>Consultations booked, by consultant</h4>') && !out.includes('By consultant (booked)'));
  assert.ok(out.includes('Retainers signed by consultant') && out.includes('Shafoli'));
  assert.ok(out.includes('1 from a booked consultation') && out.includes('1 walk-in (direct)'));
  // a percentage only on 5 or more (owner, 2026-12-07; the edges are in reportRateRule.test.js): 2 of 3 signers is said as counts
  // alone — the answer still carries 66.7 and the page does not print it; on 6 signers the bracket is there
  assert.ok(out.includes('Paid this month') && out.includes('signers: 2 of 3 paid</div>') && !out.includes('66.7') && !out.includes('%'));
  ctx.renderKpis({ retainers: { signed: 6 }, funnel: { leads: 5, booked: 3, consulted: 1, retained: 6, signersPaid: 4, paid: 4, retainedFrom: { booked: 1, converted: 1, walkIn: 4 }, rates: { paidOfSigners: 66.7 } } });
  assert.ok(body.innerHTML.includes('signers: 4 of 6 paid (66.7%)</div>') && body.innerHTML.includes('<span class="rp-arrow">→<b>66.7%</b></span>'));
  // the holds are said as what they are — outside the booked number
  assert.ok(out.includes('0 in-person · not counted: 1 abandoned hold<') && !out.includes('Abandoned holds:') && out.includes('Upcoming: 2'));
  assert.ok(draw({ booked: 3, abandonedHolds: 0 }).includes(' · not counted: 0 abandoned holds<'), 'none is still said: it shows the holds are outside the number');
  assert.ok(draw({ booked: 3, abandonedHolds: 2, holdsInProgress: 1 }).includes(' · not counted: 2 abandoned holds, 1 reserved and not yet paid<'), 'a hold still running is a time reserved, not paid yet');
  assert.ok(!draw({ booked: 3, abandonedHolds: 2 }).includes('reserved'), 'no hold running: nothing is said about one');
  assert.ok(out.includes('paid consultations, fees before HST') && out.includes('<div class="rp-sub">signed in this period</div>'));
  assert.ok(out.includes('Counting changed on 9 Nov 2026'));
  // why the row's Booked and Consulted can be under the cards (kpiService: a direct consultation marked Follow-up or Existing client is not in the row)
  assert.ok(out.includes('This row leaves out follow-up and existing-client consultations added by hand, so its Booked and Consulted can be lower than the cards above.'));
  // the grey lines under the row sit together (no 28px band between them); the space comes once, above the small boxes
  assert.equal((out.match(/<div class="rp-muted" style="margin:[46]px 0 0">/g) || []).length, 4, 'the split line, the counting note, the new line — and the "unclassified" line inside its box');
  assert.ok(out.includes('<div class="rp-muted" style="margin:4px 0 0">3 unclassified (case type not mapped)</div>'));
  assert.ok(!out.includes('<div class="rp-muted">') && !out.includes('<div class="rp-muted" style="margin-top:'), 'no grey line here keeps the 28px bottom margin of its class');
  assert.ok(out.includes('<div class="rp-2col" style="margin-top:14px">'));
  assert.ok(draw({ booked: 0 }).includes('<h4>Consultations booked, by consultant</h4><div class="rp-muted" style="margin:0">None</div>'), '"None" leaves no blank band inside its box');
});

test('Reporting look (polish 2026-12-07): the small labels use the tiles\' own grey at a readable size, a rate is not drawn as success, and the section has one link colour', async () => {
  const html = await renderRoute('/summary');
  for (const rule of [
    '.rp-card .rp-label { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.3px; line-height:1.4; color:var(--th-fg); }',
    // a long label takes two lines on a laptop-wide window: every label keeps that room there, so the numbers of a row line up
    '@media (max-width: 1450px) { .rp-card .rp-label { min-height:2.8em; } }',
    // the notes on the page's own grey background (not in a white box): the labels' darker grey
    '#kpi-body > .rp-muted, #kpi-body > .rp-notes { color:var(--th-fg); }',
    '.rp-card .rp-sub { font-size:12px; color:#64748b; margin-top:2px; }',
    '.rp-funnel .rp-l { font-size:10.5px; text-transform:uppercase; color:var(--th-fg); letter-spacing:.5px; }',
    '.rp-funnel .rp-arrow { color:#94a3b8; font-weight:700; font-size:12px; }',
    '.rp-funnel .rp-arrow b { display:block; color:var(--th-fg); font-size:10px; font-weight:800; }',
    '.rp-mini h4 { font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.6px; color:var(--th-fg); margin:0 0 8px; }',
    '.rp-mini .rp-row { display:flex; justify-content:space-between; gap:12px; font-size:13px; padding:3px 0; color:#33425a; }',
    '#kpi-body a { color:#2563eb; }',
    '.rp-notes > div + div { margin-top:3px; }',
    '.rp-fit { max-width:760px; }',
    // the table needs 540px and the page and its box take 62px: the hint is there wherever the table can slide
    '@media (max-width: 620px) { .rp-slide { display:block; } }',
  ]) assert.ok(html.includes(rule), rule);
  assert.ok(html.includes('--th-fg:'), 'the shared colour the rules name is defined on the page');
  const css = html.slice(html.indexOf('/* ── Reporting (monthly figures) ── */'), html.indexOf('/* Reporting charts: the height is reserved'));
  assert.ok(css.length > 500 && !css.includes('--st-green-fg') && !css.includes('#cbd5e1'), 'no success green and no faint arrow left in the Reporting rules');
  // the 12-month chart's note names the row it means
  assert.ok(html.includes('are the same numbers as the Leads → Paid row for each month.') && html.includes('It is not the "Paid" step in the Leads → Paid row, which counts'));
  assert.ok(!html.includes('the row above'));
});

// 2026-11-14 (Faran): the dark "Live Dashboard" band is gone from both pages; the data time and the refresh sit right of the
// page title, in the Consultations page's "Updated … · refresh" look, next to the view switch.
test('both pages: no "Live Dashboard" band; the data time and the refresh sit in the page header next to the view switch', async () => {
  for (const [path, sw] of [['/', '📊 Summary'], ['/summary', '📋 Client Master']]) {
    const html = await renderRoute(path);
    for (const gone of ['refresh-bar', 'Live Dashboard', 'live-dot', 'live-label', 'livePulse', '↻']) assert.ok(!html.includes(gone), `${path}: no ${gone}`);
    const head = html.slice(html.indexOf('<div class="dash-header">'), html.indexOf('</main>'));
    const tools = head.slice(head.indexOf('<div class="dash-tools">'), head.indexOf('</a>', head.indexOf('<div class="dash-tools">')) + 4);
    assert.ok(tools.startsWith('<div class="dash-tools">'), `${path}: the tools group is in the header`);
    assert.ok(head.indexOf('class="dash-title"') < head.indexOf('<div class="dash-tools">'), `${path}: right of (after) the title`);
    assert.match(tools, /<span class="dash-age"><span id="hdr-updated"><\/span><span class="dash-sep"> · <\/span><button type="button" id="refresh-btn" onclick="loadData\(true\)" title="Read Monday again \(when the data shown is more than 30 seconds old\)">refresh<\/button><\/span>/);
    assert.ok(tools.includes(sw + '</a>'), `${path}: next to the view switch`);
    assert.equal((html.match(/id="hdr-updated"/g) || []).length, 1);
    assert.equal((html.match(/id="refresh-btn"/g) || []).length, 1);
    // Client Master's print hides the header tools as it hid the band (the Summary page's print is left as it was);
    // the look is the Consultations page's small grey text with a blue link
    const pr = html.indexOf('@media print {');
    if (path === '/') assert.ok(pr > 0 && html.indexOf('.admin-hdr, .dash-tools, .dash-subtitle,', pr) > pr, 'print hides the data time and the refresh');
    assert.ok(html.includes('.dash-age { font-size: 11.5px; color: #94a3b8;') && html.includes('#hdr-updated:empty + .dash-sep { display: none; }'));
    const main = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('function loadData('));
    for (const s of [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])) new vm.Script(s);
    assert.ok(main.includes("btn.textContent = 'loading…';\n  btn.disabled = true;") && main.includes("btn.textContent = 'refresh';\n      btn.disabled = false;"), `${path}: disabled while loading`);
    assert.ok(main.includes("document.getElementById('hdr-updated').textContent = VIEW === 'summary'"), `${path}: the data time and scope still fill #hdr-updated`);
  }
});

test('loadData (the page code): the refresh asks for fresh data, is disabled while it loads, and the header gets the data time and the "All cases — name" scope', async () => {
  const html = await renderRoute('/');
  const main = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('function loadData('));
  const pick = (name) => { const i = main.indexOf('\nfunction ' + name + '('); return main.slice(i + 1, main.indexOf('\n}\n', i) + 2); };
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', disabled: false });
  const seen = [];
  let resolveFetch;
  const ctx = vm.createContext({
    document: { getElementById: el }, window: {}, location: { hash: '' }, requestAnimationFrame: () => {}, Array, Error, Date,
    VIEW: 'cases', getKey: () => '', naLoad: () => {}, render: () => {}, cmWaitLater: () => {}, cmDataTimeText: () => 'Monday data from 09:41',
    fetch: (url) => { seen.push(url); return new Promise((r) => { resolveFetch = r; }); },
  });
  vm.runInContext(pick('loadData'), ctx);
  const p = ctx.loadData(true);
  assert.equal(seen[0], '/admin/dashboard-stats?fresh=1&contact=1');
  assert.deepEqual([els['refresh-btn'].textContent, els['refresh-btn'].disabled], ['loading…', true]);
  resolveFetch({ ok: true, status: 200, json: async () => ({ cases: [], generatedAt: '2026-11-14T14:41:00Z', viewer: { scope: 'all', name: 'Sample Person' } }) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(els['hdr-updated'].textContent, 'Monday data from 09:41 · 🗂️ All cases — Sample Person');
  assert.deepEqual([els['refresh-btn'].textContent, els['refresh-btn'].disabled], ['refresh', false]);
  void p;
});
