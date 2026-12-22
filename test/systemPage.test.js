'use strict';

// The System page (step 1, owner 2026-12-22 "approve all ★"): GET /admin/system, READ ONLY. NAMED admins only — signed
// in with Monday AND on ADMIN_EMAILS; the shared team key opens nothing. Switch SYSTEM_PAGE off = "not found", as if
// the page did not exist, and the new Leads page's Settings item keeps linking to Engine Controls. The page never shows
// a key, token, id or address; every setting the app reads is classified (shown or hidden); every scheduled job has
// plain words; opening the page makes no Monday call and does not ask Square. A small Express app on 127.0.0.1 wired
// as server.js wires it (the same gate function); no Monday, no Square — axios is a stand-in that counts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');

const routes = require('../src/routes/systemPageRoutes');
const reg = require('../config/systemSwitches');
const { JOBS } = require('../config/systemJobs');
const jobRuns = require('../src/services/jobRuns');
const { tryStaffAuth, createStaffToken } = require('../src/middleware/staffAuth');
const caseAccess = require('../src/services/caseAccessService');
const staffIdentity = require('../src/utils/staffIdentity');
const side = require('../src/routes/leadsPortalSideUi');

const ROOT = path.join(__dirname, '..');
const ADMIN = { id: '11', name: 'Zzmarker Admin', email: 'zz.admin@tdotimm.com' };
const STAFF = { id: '12', name: 'Zzmarker Staff', email: 'zz.staff@tdotimm.com' };
const TEAM_KEY = 'zz-made-up-team-key';
const TABS = routes.TABS.map(([k]) => k);

/** server.js's gate, word for word. */
const spDeps = { namedAdminCheck: (req, what) => staffIdentity.namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' }) };

async function withApp(fn) {
  const app = express();
  app.use(cookieParser());
  app.use('/admin/system', routes.router(spDeps));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base); } finally { await new Promise((r) => server.close(r)); }
}

function setEnv(t, vals) {
  const keep = {};
  for (const k of Object.keys(vals)) keep[k] = process.env[k];
  for (const [k, v] of Object.entries(vals)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

/** Every outside call fails the test's count: axios is a stand-in. */
function countCalls(t) {
  const n = { calls: 0 };
  const saved = {};
  for (const m of ['post', 'get', 'request', 'put', 'patch', 'delete']) {
    saved[m] = axios[m];
    axios[m] = async () => { n.calls++; throw new Error('no outside calls in this test'); };
  }
  const realFetch = global.fetch;
  global.fetch = (u, ...r) => { if (!/^http:\/\/127\.0\.0\.1:/.test(String(u))) { n.calls++; return Promise.reject(new Error('no outside calls')); } return realFetch(u, ...r); };
  t.after(() => { Object.assign(axios, saved); global.fetch = realFetch; });
  return n;
}

const cookie = (who) => `tdot_staff=${createStaffToken(who)}`;
const ASKERS = {
  'nobody': {},
  'the team key as a header': { headers: { 'x-api-key': TEAM_KEY, authorization: `Bearer ${TEAM_KEY}` } },
  'the team key as ?key=': { query: `&key=${TEAM_KEY}` },
  'a staff member (not an admin)': { headers: { cookie: cookie(STAFF) } },
  'a staff member with the team key': { headers: { cookie: cookie(STAFF), 'x-api-key': TEAM_KEY }, query: `&key=${TEAM_KEY}` },
  'a named admin': { headers: { cookie: cookie(ADMIN) } },
};
const ask = (base, tab, a, method = 'GET') => fetch(`${base}/admin/system?tab=${tab}${a.query || ''}`, { method, headers: a.headers || {}, redirect: 'manual' });

test('switch OFF (unset, or any word but "on"): every method answers the ordinary 404 for everyone, no header set; Settings links to Engine Controls', async (t) => {
  for (const v of [undefined, '', 'off', 'preview', 'ON please']) {
    setEnv(t, { SYSTEM_PAGE: v, ADMIN_EMAILS: ADMIN.email, ADMIN_API_KEY: TEAM_KEY });
    assert.equal(side.settingsHref(), '/admin/engines', String(v));
    await withApp(async (base) => {
      for (const [who, a] of Object.entries(ASKERS)) {
        for (const method of ['GET', 'OPTIONS', 'HEAD', 'POST']) {
          const r = await ask(base, 'switches', a, method);
          assert.equal(r.status, 404, `${v} ${who} ${method}`);
          assert.equal(r.headers.get('cache-control'), null, `${v} ${who} ${method}: no header`);
          assert.equal(r.headers.get('allow'), null);
        }
      }
    });
  }
});

test('switch ON: 401 without a Monday sign-in (the team key alone is refused), 403 for staff, 200 for a named admin; never cached; Settings links to System', async (t) => {
  setEnv(t, { SYSTEM_PAGE: ' On ', ADMIN_EMAILS: ADMIN.email, ADMIN_API_KEY: TEAM_KEY });
  countCalls(t);
  assert.equal(side.settingsHref(), '/admin/system');
  assert.match(side.sideHtml((s) => String(s), { DX_NAV: {}, DX_RESTRICTED: '' }), /href="\/admin\/system" data-lps="settings"/);
  await withApp(async (base) => {
    for (const [who, a] of Object.entries(ASKERS)) {
      const r = await ask(base, 'switches', a);
      assert.equal(r.headers.get('cache-control'), 'private, no-store', who);
      const html = await r.text();
      if (who === 'a named admin') {
        assert.equal(r.status, 200, who);
        assert.match(html, /<h1>System<\/h1>/);
        assert.doesNotMatch(html, /<script|<form|<button|method="post"/i, 'read only: no script, no form, no button');
      } else if (/staff member/.test(who)) {
        assert.equal(r.status, 403, who);
        assert.doesNotMatch(html, /<h1>System/);
      } else {
        assert.equal(r.status, 401, who);
        assert.match(html, /Sign in with Monday/);
        assert.match(html, /returnTo=%2Fadmin%2Fsystem/);
      }
    }
  });
});

test('every tab opens for a named admin, carries no script / form / button, and an unknown tab falls back to Switches', async (t) => {
  setEnv(t, { SYSTEM_PAGE: 'on', ADMIN_EMAILS: ADMIN.email, MONDAY_REMINDER_TEMPLATES_BOARD_ID: undefined });
  countCalls(t);
  await withApp(async (base) => {
    for (const tab of TABS.concat(['nope', '<x>'])) {
      const r = await ask(base, encodeURIComponent(tab), ASKERS['a named admin']);
      assert.equal(r.status, 200, tab);
      const html = await r.text();
      assert.doesNotMatch(html, /<script|<form|<button/i, tab);
      assert.doesNotMatch(html, /could not be shown/, `${tab}: the section was built`);
      const cur = TABS.includes(tab) ? tab : 'switches';
      assert.match(html, new RegExp(`href="/admin/system\\?tab=${cur}" aria-current="page"`), tab);
    }
  });
});

test('NEVER shown: no hidden setting\'s value (keys, tokens, ids, addresses) appears on any tab, and odd values are masked', async (t) => {
  const vals = { SYSTEM_PAGE: 'on', ADMIN_EMAILS: ADMIN.email, MONDAY_REMINDER_TEMPLATES_BOARD_ID: undefined, MONDAY_CALL_METER: 'count' };
  for (const h of reg.HIDDEN) if (!(h.name in vals)) vals[h.name] = `zzhidden${h.name.toLowerCase().replace(/_/g, '')}9`;
  // a shown switch whose value looks like a secret is masked, a long number too
  vals.LEADS_NEW_LOOK = 'sk-live-abcdefghijklmnopqrstuvwxyz';
  vals.BOOKING_WEEKS_AHEAD = '18402406604';
  vals.LEAD_SHEET_OWNERS = 'zzownerone,zzownertwo';
  setEnv(t, vals);
  countCalls(t);
  await withApp(async (base) => {
    for (const tab of TABS) {
      const html = await (await ask(base, tab, ASKERS['a named admin'])).text();
      for (const h of reg.HIDDEN) {
        if (vals[h.name] && /^zzhidden/.test(vals[h.name])) assert.ok(!html.includes(vals[h.name]), `${tab} shows ${h.name}`);
      }
      for (const bad of ['sk-live-abcdefghijklmnopqrstuvwxyz', '18402406604', 'zzownerone']) assert.ok(!html.includes(bad), `${tab} shows ${bad}`);
      // the hidden NAMES are not listed either (the page says only how many there are)
      for (const h of reg.HIDDEN) assert.ok(!html.includes(`<code>${h.name}</code>`), `${tab} lists ${h.name}`);
    }
    const sw = await (await ask(base, 'switches', ASKERS['a named admin'])).text();
    assert.match(sw, /set \(not shown\)/);
    assert.match(sw, /2 entries/);
    assert.match(sw, new RegExp(`${reg.HIDDEN.length} other settings hold keys, ids or addresses and are never shown`));
  });
});

test('shownValue / listValue: plain short words and numbers only; a list is a count', () => {
  assert.deepEqual(routes.shownValue(undefined), { text: 'not set', set: false });
  assert.deepEqual(routes.shownValue('  '), { text: 'not set (empty)', set: false });
  for (const ok of ['on', 'preview', '9500', '2026-11-30', 'claude-sonnet-5-5', 'v2', '2026-11-25T00:00']) assert.equal(routes.shownValue(ok).text, ok, ok);
  for (const no of ['a@b.com', 'https://x.y', 'x'.repeat(25), '1234567', 'a,b', '<b>', 'a"b', "a'b"]) assert.equal(routes.shownValue(no).text, 'set (not shown)', no);
  assert.deepEqual(routes.listValue('a@x.com, b@x.com ,'), { text: '2 entries', set: true, list: true });
  assert.deepEqual(routes.listValue('one'), { text: '1 entry', set: true, list: true });
  assert.deepEqual(routes.listValue(''), { text: 'not set (empty)', set: false });
});

/** Every setting name the app reads, as it reads them (process.env.X, env.X, e.X, (env || {}).X, a dynamic read's names). */
function namesReadByTheApp() {
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) { if (f.name !== 'staffGuide') walk(p); } else if (f.name.endsWith('.js')) files.push(p);
    }
  };
  walk(path.join(ROOT, 'src'));
  walk(path.join(ROOT, 'config'));
  const names = new Set();
  for (const f of files) {
    const s = fs.readFileSync(f, 'utf8');
    for (const m of s.matchAll(/\b(?:process\.env|env|e)\s*\.\s*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) names.add(m[1]);
    for (const m of s.matchAll(/\(\s*env\s*\|\|\s*\{\s*\}\s*\)\s*\.\s*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) names.add(m[1]);
    for (const m of s.matchAll(/process\.env\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/g)) names.add(m[1]);
    for (const m of s.matchAll(/\bprocess\.env\.(PORT)\b/g)) names.add(m[1]);
    if (/\benv\[[a-z]/.test(s)) for (const m of s.matchAll(/['"]([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)['"]/g)) names.add(m[1]);
    for (const m of s.matchAll(/\bsw\(\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\)/g)) names.add(m[1]);
  }
  return names;
}

test('drift: every setting the app reads is classified — shown (with plain words) or hidden — and none is both', () => {
  const shown = new Set(reg.SHOWN.map((r) => r.name));
  const hidden = new Set(reg.HIDDEN.map((r) => r.name));
  assert.equal(shown.size, reg.SHOWN.length, 'no name twice in SHOWN');
  assert.equal(hidden.size, reg.HIDDEN.length, 'no name twice in HIDDEN');
  for (const n of shown) assert.ok(!hidden.has(n), `${n} is both shown and hidden`);
  const read = namesReadByTheApp();
  assert.ok(read.size > 100, `found ${read.size} names`);
  const missing = [...read].filter((n) => !shown.has(n) && !hidden.has(n)).sort();
  assert.deepEqual(missing, [], `classify these in config/systemSwitches.js: ${missing.join(', ')}`);
  for (const r of reg.SHOWN) {
    assert.ok(['switch', 'setting', 'list'].includes(r.kind), r.name);
    assert.ok(reg.AREAS.includes(r.area), `${r.name}: area ${r.area}`);
    assert.ok(r.meaning && r.meaning.length > 10 && r.meaning.length < 260, `${r.name}: meaning`);
    assert.ok(r.whenUnset, `${r.name}: whenUnset`);
    assert.doesNotMatch(`${r.name} ${r.meaning}`, /(KEY|TOKEN|SECRET|PASSWORD|_ID)\b/, `${r.name} looks like a hidden kind`);
  }
  for (const r of reg.HIDDEN) assert.ok(['secret', 'id', 'address', 'infra', 'unused'].includes(r.kind), r.name);
  // the obvious secrets are hidden
  for (const n of ['MONDAY_API_KEY', 'ADMIN_API_KEY', 'ANTHROPIC_API_KEY', 'SQUARE_ACCESS_TOKEN', 'STAFF_SESSION_SECRET', 'MS_CLIENT_SECRET', 'CLOUDCONVERT_API_KEY', 'OTTER_API_KEY', 'MONDAY_LEAD_BOARD_ID', 'MS_FROM_EMAIL']) assert.ok(hidden.has(n), n);
  assert.ok(shown.has('SYSTEM_PAGE'));
});

/** Schedule every job offline — node-cron and the services are stand-ins, nothing runs — and return each job's
 *  (function, cron) pair as the scheduler hands it to the meter. */
function scheduledJobs() {
  const schedFile = path.join(ROOT, 'src/services/scheduler.js');
  const meter = require('../src/services/mondayCallMeter');
  const pairs = [];
  const scheduled = [];
  const stub = () => new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : (k === 'mode' ? () => 'off' : stub())), apply: () => Promise.resolve([]) });
  const realLoad = Module._load;
  const realST = global.setTimeout;
  const realLog = console.log;
  const realJobFn = meter.jobFn;
  Module._load = function (req, parent) {
    if (req === 'node-cron') return { schedule: (expr, fn) => { scheduled.push({ expr, fn }); return {}; } };
    if (parent && parent.filename === schedFile && (req.startsWith('./') || req.startsWith('../../config')) && !['./mondayCallMeter', './leadSnapshot', './jobRuns'].includes(req)) return stub();
    return realLoad.apply(this, arguments);
  };
  meter.jobFn = (fn, expr) => { if (expr) pairs.push({ fn, expr }); return realJobFn(fn, expr); };
  global.setTimeout = () => ({ unref() {} });
  console.log = () => {};
  try {
    delete require.cache[schedFile];
    require(schedFile).startScheduler();
  } finally {
    Module._load = realLoad; global.setTimeout = realST; console.log = realLog; meter.jobFn = realJobFn;
    delete require.cache[schedFile];
  }
  return { meter, pairs, scheduled };
}

test('jobs: every job the scheduler starts has plain words (and every line names a real job), keyed by the meter\'s own job name', () => {
  const { meter, pairs, scheduled } = scheduledJobs();
  assert.ok(pairs.length >= 30, `${pairs.length} jobs`);
  assert.equal(scheduled.length, pairs.length, 'every scheduled job goes through the meter and the record');
  // the scheduler names each job exactly so (the line in scheduler.js)
  const src = fs.readFileSync(path.join(ROOT, 'src/services/scheduler.js'), 'utf8');
  assert.ok(src.includes("jobRuns.track(callMeter.jobFn(fn, expr), () => callMeter.jobLabel(fn, expr).replace(/^job /, ''))"));
  const keys = pairs.map((p) => meter.jobLabel(p.fn, p.expr).replace(/^job /, '')).sort();
  const listed = JOBS.map((j) => j.key).sort();
  assert.equal(new Set(keys).size, keys.length, 'every job has its own name');
  assert.equal(new Set(listed).size, listed.length, 'no job twice in config/systemJobs.js');
  assert.deepEqual(keys, listed);
  for (const j of JOBS) { assert.ok(j.name && j.when, j.key); if (j.sw) assert.ok(reg.SHOWN.some((r) => r.name === j.sw), `${j.key}: switch ${j.sw} is listed`); }
});

test('jobRuns.track: the job\'s own return value and throw come back unchanged; start, end and result are recorded', async () => {
  jobRuns._reset();
  const p = Promise.resolve(42);
  const a = jobRuns.track(() => p, () => 'a @1');
  assert.equal(a(), p, 'the very same promise');
  await p; await new Promise((r) => setImmediate(r));
  const boom = new Error('mail to x.y@tdotimm.com at https://api.monday.com/v2 token abcdefghijklmnopqrstuvwxyz123 item 18402406604');
  const b = jobRuns.track(() => { throw boom; }, () => 'b @2');
  assert.throws(() => b(), (e) => e === boom);
  let rej;
  const c = jobRuns.track(() => { rej = Promise.reject(new Error('later')); return rej; }, () => 'c @3');
  assert.equal(c(), rej);
  await rej.catch(() => {}); await new Promise((r) => setImmediate(r));
  const d = jobRuns.track(() => undefined, () => { throw new Error('name fails'); });
  assert.equal(d('x'), undefined);
  const snap = Object.fromEntries(jobRuns.snapshot().map((r) => [r.key, r]));
  assert.equal(snap['a @1'].result, 'finished');
  assert.equal(snap['a @1'].runs, 1);
  assert.equal(snap['b @2'].result, 'failed');
  assert.equal(snap['c @3'].result, 'failed');
  assert.equal(snap['c @3'].error, 'later');
  assert.equal(snap.unnamed.result, 'finished');
  const e = snap['b @2'].error;
  for (const bad of ['x.y@tdotimm.com', 'https://', 'abcdefghijklmnopqrstuvwxyz123', '18402406604']) assert.ok(!e.includes(bad), `${bad} in "${e}"`);
  assert.ok(e.length <= 140);
  jobRuns._reset();
});

test('no outside call: opening every tab makes no Monday call and does not ask Square (the price reading is not refreshed)', async (t) => {
  setEnv(t, { SYSTEM_PAGE: 'on', ADMIN_EMAILS: ADMIN.email, MONDAY_REMINDER_TEMPLATES_BOARD_ID: undefined, MONDAY_CALL_METER: 'count' });
  const n = countCalls(t);
  const prices = require('../src/services/consultPriceService');
  const keep = { refresh: prices.refresh, ensureFresh: prices.ensureFresh };
  let refreshed = 0;
  prices.refresh = async () => { refreshed++; };
  prices.ensureFresh = async () => { refreshed++; };
  t.after(() => Object.assign(prices, keep));
  await withApp(async (base) => {
    for (const tab of TABS) assert.equal((await ask(base, tab, ASKERS['a named admin'])).status, 200, tab);
  });
  assert.equal(n.calls, 0);
  assert.equal(refreshed, 0);
});

test('Who can do what: the lists as the app reads them; the shared key is never a person', async (t) => {
  setEnv(t, { ADMIN_EMAILS: ' A@x.com ,b@x.com', LEAD_DELETE_EMAILS: undefined, STAFF_ATTACHMENT_EMAILS: undefined, REPORT_VIEWERS: 'r@x.com', LEADS_NEW_LOOK_VIEWERS: 'v@x.com' });
  const rows = routes.peopleData(process.env);
  const by = Object.fromEntries(rows.map((r) => [r.setting, r.who]));
  assert.deepEqual(by.ADMIN_EMAILS, ['a@x.com', 'b@x.com']);
  assert.deepEqual(by.LEAD_DELETE_EMAILS, []);
  assert.deepEqual(by.STAFF_ATTACHMENT_EMAILS, ['shafoli@tdotimm.com']);
  assert.deepEqual(by.REPORT_VIEWERS, ['r@x.com']);
  assert.deepEqual(by.LEADS_NEW_LOOK_VIEWERS, ['v@x.com']);
  assert.ok(rows.find((r) => r.what === 'Consultants').who.length >= 2);
});

test('Reminder texts: a board problem that names a board id never shows the id', async (t) => {
  const tpl = require('../src/services/docReminderTemplates');
  const keep = { load: tpl.loadTemplates, probs: tpl.boardProblems };
  tpl.loadTemplates = async () => ({});
  tpl.boardProblems = () => ['The Reminder Templates board could not be read (board 18402406604 was not found) — the built-in texts are in use.'];
  t.after(() => { tpl.loadTemplates = keep.load; tpl.boardProblems = keep.probs; });
  const d = await routes.remindersData();
  assert.ok(!d.problem.includes('18402406604'), d.problem);
  assert.match(d.problem, /could not be read/);
});

test('Health tab: its code asks nothing — no Monday, no axios, no file I/O, no getStatus()', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/systemPageRoutes.js'), 'utf8');
  const body = (name) => { const i = src.indexOf(`function ${name}(`); assert.ok(i >= 0, name); const j = src.indexOf('\n}\n', i); return src.slice(i, j); };
  const code = body('healthData') + body('healthHtml');
  for (const bad of [/mondayApi/, /\baxios\b/, /oneDrive/i, /getStatus\s*\(/, /\bfetch\s*\(/, /readState|loadTemplates|refresh/]) assert.doesNotMatch(code, bad, String(bad));
  const sh = fs.readFileSync(path.join(ROOT, 'src/services/serviceHealth.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(sh, /require\(/, 'serviceHealth requires nothing');
  assert.doesNotMatch(sh, /\.message\b|\.config\b|response\.data/, 'serviceHealth never reads error text');
  assert.equal(routes.TABS[1][0], 'health');
});
