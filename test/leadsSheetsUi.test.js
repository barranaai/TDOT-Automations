'use strict';

// The Leads page's proof that LEAD_QUALIFY off / panel (live) is byte for byte 101eec0 (sha256 pins recorded from 101eec0),
// and the checks of the page with LEAD_QUALIFY=on that need no DOM: every script parses, the glance strip's script.
// The on-page tests of the page with LEAD_QUALIFY=on — the category cards, the stage groups, the lines, the slim table —
// are in test/leadsTabsUi.test.js since 2026-12-10 (the Lead plan sheet row this file was named after is gone: the five
// chart categories are the tabs, the booking stages are groups). The pins and the file hashes below were NOT edited.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const H = require('./helpers/leadListBoard');
const LQL = require('../src/routes/leadsPlanListUi');
const LF = require('../src/routes/leadsTableFilters');
const GUI = require('../src/routes/leadsGlanceUi');
const R = require('../src/services/leadPlanRules');

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ROOT = path.join(__dirname, '..');
const OWNERS = 'urgent-ready=Melanie; standard-ready=Melanie; no-fit=Prajawal; future=Arpit/Zoë';

// ── 101eec0 pins (recorded with git archive 101eec0, the dummy env and the shipped Lead plan column id) ──
const BASE = {
  leadsTableScriptGlance: 'c34ffe5a4b8ac1cab878197f46b8b40713451094d1ef59aeae085494343a12b0',
  leadsTableScriptPlain: '27fa0b1742ebd66c6c8373dd78652dbae40860a4cdeada757f3e9e4c1a988fe5',
  leadsGlanceScript: '2ea76bdcbe2902f74586f57d0f2a56761bdf5950aa6d3bcce5d529610c996ea6',
  leadsPage: { off: 'a1478215a434712a5a58980de1504ff865e35ce927611e492c87f5c64fc86f6a', on: 'f022a7484dc49b4c0b30b92da588d97bbca9c74a671c1c0a9b4d29142fd523a0' },
  leadPage: { unset: 'a8c44d47069f042c7b4aea5559efc076fd0a5b02af75e61d96c444a35c854aae', panel: '5b1019ef794fe252848fb50ea55a536084c1d5994675e9b25125164e2a704d34' },
  consultPage: '8bde552efddebb06bf024d504790ddb14f1b1925638d1871823c9d4808ddef74',
  engines: { off: '719c10826b03b1737c5dfe33dfd0d82fda26842a4b2073232c851603ef6c0c60', on: 'd2002a72563b35f1a77f8a6a54677aabbc2567a6335c89b41af5852fdf3cf5b0' },
};
const FILE_PINS = {
  'src/routes/listFilters.js': 'fca5983143b6f720988ba2c02085450e7cc8b94dd2cea50e66122520c80c4c6f',
  'src/routes/listSpecs.js': 'd323279e17d3b5126a234b054d4766677009e20f4cd8042de6367899d007b3aa',   // + the Consultations "Booked on" column (2026-12-23, not the Lead plan)
  'src/routes/todoPage.js': 'cdea512e1350b833e1995ea20b0921d528d1ba420e19c7772424b883ad88d3e3',
  'src/routes/todoUi.js': '1776de24cdf4a3234039f7c2586fb9f98126b1354b6e3072456613461edab7eb',
  'src/routes/clientMasterUi.js': 'f92da57202589a793202a20c8e9c0bcc7c89a22508925265f05131cf0ff7ba30',
  'src/routes/clientMasterColumnsUi.js': '9b9f08f5c1ba485dd987326b3ba4bbcbad637b032266ac521e4d7de9379e4acc',
};

const withEnv = H.withEnv;
const leadsHtml = (env) => withEnv({ LEAD_CLOSE: null, LEAD_SHEET_OWNERS: null, ...env }, () => require('../src/routes/adminLeads').buildLeadsQueueHTML());

const scriptsOf = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

// ══ Byte identity: LEAD_QUALIFY off / panel (live) = 101eec0 ══════════════════════════════════════════════════

test('101eec0 pins: the Leads page under LEAD_QUALIFY unset / off / panel × LEADS_GLANCE off / on × LEAD_SHEET_OWNERS unset / set', () => {
  for (const lq of [null, 'off', 'panel']) for (const g of [null, 'on']) for (const ow of [null, OWNERS]) {
    const html = leadsHtml({ LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_SHEET_OWNERS: ow, LEAD_CLOSE: 'on' });
    assert.equal(sha(html), BASE.leadsPage[g ? 'on' : 'off'], `${lq} / ${g} / ${ow ? 'owners' : 'no owners'}`);
  }
});

test('101eec0 pins: the lead page and the consultation page under LEAD_QUALIFY unset / panel × LEADS_GLANCE off / on; Engine Controls under panel', () => {
  const L = require('../src/routes/adminLeads'), C = require('../src/routes/adminConsultation'), E = require('../src/routes/adminEngines');
  for (const lq of [null, 'panel']) for (const g of [null, 'on']) for (const ow of [null, OWNERS]) {
    const env = { LEAD_QUALIFY: lq, LEADS_GLANCE: g, LEAD_CLOSE: null, LEAD_SHEET_OWNERS: ow };
    assert.equal(withEnv(env, () => sha(L.buildLeadDetailHTML('501'))), BASE.leadPage[lq ? 'panel' : 'unset'], `lead page ${lq} / ${g}`);
    assert.equal(withEnv(env, () => sha(C.buildDetailHTML('12345', {}))), BASE.consultPage, `consultation page ${lq} / ${g}`);
  }
  for (const g of [null, 'on']) {
    assert.equal(withEnv({ LEAD_QUALIFY: 'panel', LEADS_GLANCE: g, LEAD_CLOSE: null, LEAD_SHEET_OWNERS: OWNERS }, () => sha(E.buildEnginesHTML())), BASE.engines[g ? 'on' : 'off'], `Engine Controls panel / ${g}`);
  }
});

test('101eec0 pins: the list scripts without the Lead plan, and the six shared list files are not changed at all', () => {
  assert.equal(sha(LF.leadsTableScript({ glance: true })), BASE.leadsTableScriptGlance);
  assert.equal(sha(LF.leadsTableScript({ glance: false })), BASE.leadsTableScriptPlain);
  assert.equal(sha(LF.leadsTableScript({ glance: true, lq: false, close: true })), BASE.leadsTableScriptGlance);
  assert.equal(sha(LF.leadsTableScript()), BASE.leadsTableScriptPlain);
  assert.equal(sha(GUI.leadsGlanceScript()), BASE.leadsGlanceScript);
  assert.equal(sha(GUI.leadsGlanceScript({ lq: false })), BASE.leadsGlanceScript);
  for (const [f, h] of Object.entries(FILE_PINS)) assert.equal(sha(fs.readFileSync(path.join(ROOT, f))), h, f);
});

test('every other list page is the same with every new switch on: Consultations, Retainers, the dashboard (Client Master, To-do)', async () => {
  const C = require('../src/routes/adminConsultation');
  const router = require('../src/routes/adminDashboard');
  const route = (p) => { const layer = router.stack.find((l) => l.route && l.route.path === p); return new Promise((resolve) => layer.route.stack[0].handle({ query: {} }, { type: () => ({ send: resolve }) })); };
  const allOn = { LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on', BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-15', LEAD_SHEET_OWNERS: OWNERS };
  const live = { LEAD_QUALIFY: 'panel', LEAD_CLOSE: null, BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null, LEAD_SHEET_OWNERS: null };
  for (const g of [null, 'on']) {
    for (const build of [() => C.buildQueueHTML(), () => C.buildRetainersHTML()]) {
      assert.equal(withEnv({ ...allOn, LEADS_GLANCE: g }, build), withEnv({ ...live, LEADS_GLANCE: g }, build));
    }
    for (const p of ['/', '/summary']) {
      const a = await withEnv({ ...allOn, LEADS_GLANCE: g }, () => route(p));
      const b = await withEnv({ ...live, LEADS_GLANCE: g }, () => route(p));
      assert.equal(a, b, p);
    }
  }
});

// ══ The page with LEAD_QUALIFY=on ════════════════════════════════════════════════════════════════════════════

test('on: the page pieces stay inside the inline-script rules and every script parses (glance on / off, odd owner names)', () => {
  for (const f of LQL.LQL_ROW_FUNCTIONS.concat([LQL.lqlStart, LF.leadsPlanAddOn, LF.leadsPlanOpts])) {
    const src = f.toString();
    assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), `${f.name}: inside the inline-script rules`);
  }
  for (const g of [null, 'on']) for (const ow of [null, OWNERS, 'urgent-ready=<script>`x${y}\\z</script>; no-fit=Zoë O’Neil']) {
    const html = leadsHtml({ LEAD_QUALIFY: 'on', LEADS_GLANCE: g, LEAD_SHEET_OWNERS: ow });
    const js = scriptsOf(html);
    assert.equal(js.length, g ? 4 : 3);
    for (const s of js) new vm.Script(s);
    for (const w of ['LEAD_QUALIFY', 'LEAD_CLOSE', 'LEAD_SHEET_OWNERS', 'switched on', 'switched off']) assert.ok(!html.includes(w), w);
    assert.equal(html.split("var SHOWN=[], SHOWN_TAB='';").length, 2, 'the Export globals line once');
    assert.ok(!html.includes('<td colspan="12"'), 'the old 12-column empty row is not on the sheet page');
    assert.ok(!/<script>[^<]*<\/script>/.test(html.replace(/<script>[\s\S]*?<\/script>/g, '')));
  }
  const odd = leadsHtml({ LEAD_QUALIFY: 'on', LEAD_SHEET_OWNERS: 'urgent-ready=<script>`x${y}\\z</script>' });
  assert.ok(odd.includes('"owners":{"urgent-ready":["scriptxyz","script"]}'), 'the name is cleaned before it reaches the page (a "/" splits names)');
  // the off text keeps its own literal 12 (pinned elsewhere): untouched
  assert.ok(leadsHtml({ LEAD_QUALIFY: 'panel' }).includes('<td colspan="12" class="empty">'));
});

test('the glance strip with lq: "Review needed only" is a box filter, and the click tests the drawn box (the literal swapped once)', () => {
  const ui = GUI.leadsGlanceUi.toString();
  assert.equal(ui.split(GUI.PRESSED_LIVE).length, 2, 'the live-state test occurs exactly once');
  assert.ok(!ui.includes(GUI.PRESSED_DRAWN));
  const on = GUI.leadsGlanceScript({ lq: true });
  assert.ok(on.includes('C.FLAG_KEYS.push("review");'));
  assert.ok(on.includes(GUI.PRESSED_DRAWN) && !on.includes(GUI.PRESSED_LIVE));
  const off = GUI.leadsGlanceScript();
  assert.ok(!off.includes('review') && off.includes(GUI.PRESSED_LIVE));
  new vm.Script(on);
});

// ── the suggested person is never fed by the owners (PB4-Q4 = A; PB4-Q6 held) ──

test('suggestPerson: the same answer with LEAD_SHEET_OWNERS set, under panel and on', () => {
  const leads = H.board();
  const cells = ['', H.planCell({ u: { val: 'urgent' }, r: { val: 'ready' } }), H.planCell({ u: { val: 'standard' }, r: { val: 'future' } }), H.planCell({ u: { val: 'urgent' }, r: { val: 'info' } })];
  for (const mode of ['panel', 'on']) {
    for (const l of leads) for (const c of cells) {
      const parsed = R.parse(c);
      const plan = parsed.ok ? parsed.plan : { v: 1, rev: 0 };
      const a = withEnv({ LEAD_QUALIFY: mode, LEAD_SHEET_OWNERS: null }, () => R.suggestPerson(l, plan, 'Shafoli', { roster: ['Melanie', 'Prajawal', 'Arpit', 'Shafoli'] }));
      const b = withEnv({ LEAD_QUALIFY: mode, LEAD_SHEET_OWNERS: 'urgent-unclear=Arpit; urgent-ready=Prajawal; future=Melanie' }, () => R.suggestPerson(l, plan, 'Shafoli', { roster: ['Melanie', 'Prajawal', 'Arpit', 'Shafoli'] }));
      assert.deepEqual(b, a, `${mode} ${l.id}`);
    }
  }
  // the routed consultant stays the suggestion on Urgent + unclear (PB4-Q6 held)
  const orange = R.suggestPerson({ id: '1', deadlineDate: '2026-12-20' }, { v: 1, rev: 1, u: { val: 'urgent' }, r: { val: 'info' } }, 'Shermin', {});
  assert.deepEqual(orange.names, ['Shermin']);
  const svc = fs.readFileSync(path.join(ROOT, 'src/services/leadPlanRules.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'src/services/leadPlanService.js'), 'utf8');
  assert.ok(!svc.includes('LEAD_SHEET_OWNERS') && !svc.includes('leadSheetOwners'), 'the rules and the box never read the owners');
});
