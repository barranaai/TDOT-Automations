'use strict';

// The Monday call meter's numbers (plan v2 step 1): GET /admin/monday-calls and /admin/monday-calls/data. NAMED
// admins only — signed in with Monday AND on ADMIN_EMAILS; the shared team key opens nothing, as a header or as
// ?key=. Switch off = "not found", as if the routes did not exist. And the request labels, through real Express
// routing: the route PATTERN, never the address. A small Express app on 127.0.0.1 wired as server.js wires these
// (the same gate functions); no Monday, no OneDrive — axios and the meter's io are stand-ins.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const axios = require('axios');
const multer = require('multer');

const meter = require('../src/services/mondayCallMeter');
const api = require('../src/services/mondayApi');
const routes = require('../src/routes/mondayCallsRoutes');
const { tryStaffAuth, createStaffToken } = require('../src/middleware/staffAuth');
const caseAccess = require('../src/services/caseAccessService');
const staffIdentity = require('../src/utils/staffIdentity');
const F = require('./helpers/mondayFake');

const ADMIN = { id: '11', name: 'Zzmarker Admin', email: 'zz.admin@tdotimm.com' };
const STAFF = { id: '12', name: 'Zzmarker Staff', email: 'zz.staff@tdotimm.com' };
const TEAM_KEY = 'zz-made-up-team-key';
const T0 = Date.parse('2026-12-11T15:00:00.000Z');

/** server.js's two gates, word for word (resolveNamedAdminViewerOrReject and the page's namedAdminCheck). */
function resolveNamedAdminViewerOrReject(req, res, what) {
  const r = staffIdentity.namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' });
  if (!r.ok) { res.status(r.status).json({ error: r.error, message: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) }); return null; }
  return r.actor;
}
const mcDeps = {
  namedAdmin: (req, res, what) => resolveNamedAdminViewerOrReject(req, res, what),
  namedAdminCheck: (req, what) => staffIdentity.namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' }),
};

async function withApp(t, fn) {
  const app = express();
  app.use(cookieParser());
  app.use(meter.middleware);
  // a call made BEFORE any route matched (a gate in front of the admin routers)
  app.use('/admin/early', (req, _res, next) => { api.query('q', { id: '5550001' }).then(() => next(), next); });
  const admin = express.Router();
  admin.get('/lead/:id', async (req, res) => {
    await api.query('query { items(ids: [5550001]) { id } }', { id: req.params.id });
    res.json({ ok: true });
    // work left running after the answer is still the route's
    setImmediate(() => { api.query('q', {}).then(() => { req.app.locals.late = true; }); });
  });
  app.use('/admin', admin);
  app.get('/client/:caseRef/status', async (req, res) => { await api.query('q', { ref: req.params.caseRef }); res.json({ ok: true }); });
  // an upload route: multer calls next() from the request stream's own events
  const upload = multer({ storage: multer.memoryStorage() });
  app.post('/client/:caseRef/upload', upload.single('file'), async (req, res) => { await api.query('q', { ref: req.params.caseRef }); res.json({ ok: true, size: req.file && req.file.size }); });
  app.post('/client/:caseRef/form', express.urlencoded({ extended: false }), async (req, res) => { await api.query('q', {}); res.json({ ok: true }); });
  app.use('/admin/monday-calls', routes.router(mcDeps));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn(base, app); } finally { await new Promise((r) => server.close(r)); }
}

function setupMeter(t, mode) {
  meter._reset();
  const saved = { ...meter.io };
  Object.assign(meter.io, { now: () => T0, setTimer: () => ({}), clearTimer: () => {}, read: async () => null, write: async () => ({ etag: 'e' }), warn: () => {}, log: () => {}, onStop: () => {} });
  const keep = { meter: process.env.MONDAY_CALL_METER, admins: process.env.ADMIN_EMAILS, key: process.env.ADMIN_API_KEY };
  if (mode === undefined) delete process.env.MONDAY_CALL_METER; else process.env.MONDAY_CALL_METER = mode;
  process.env.ADMIN_EMAILS = ADMIN.email;
  process.env.ADMIN_API_KEY = TEAM_KEY;
  const realPost = axios.post;
  axios.post = async () => ({ status: 200, data: { data: { ok: 1 } } });
  t.after(() => {
    axios.post = realPost;
    meter._reset(); Object.assign(meter.io, saved);
    for (const [k, v] of [['MONDAY_CALL_METER', keep.meter], ['ADMIN_EMAILS', keep.admins], ['ADMIN_API_KEY', keep.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

const cookie = (who) => `tdot_staff=${createStaffToken(who)}`;
const ASKERS = {
  'nobody': {},
  'the team key as a header': { headers: { 'x-api-key': TEAM_KEY, authorization: `Bearer ${TEAM_KEY}` } },
  'the team key as ?key=': { query: `?key=${TEAM_KEY}` },
  'a staff member (not an admin)': { headers: { cookie: cookie(STAFF) } },
  'a staff member with the team key': { headers: { cookie: cookie(STAFF), 'x-api-key': TEAM_KEY }, query: `?key=${TEAM_KEY}` },
  'a named admin': { headers: { cookie: cookie(ADMIN) } },
};
const ask = (base, p, a) => fetch(`${base}${p}${a.query || ''}`, { headers: a.headers || {}, redirect: 'manual' });

test('switch OFF: both addresses answer the ordinary 404, for everyone — no header set, no sign-in asked, nothing read', async (t) => {
  setupMeter(t, undefined);
  const snap = meter.snapshot; let snapped = 0;
  meter.snapshot = (...a) => { snapped++; return snap(...a); };
  t.after(() => { meter.snapshot = snap; });
  await withApp(t, async (base) => {
    for (const [who, a] of Object.entries(ASKERS)) {
      for (const p of ['/admin/monday-calls', '/admin/monday-calls/data']) {
        const res = await ask(base, p, a);
        assert.equal(res.status, 404, `${who} ${p}`);
        assert.match(await res.text(), /Cannot GET \/admin\/monday-calls/);
        assert.equal(res.headers.get('cache-control'), null, `${who} ${p}: no header`);
        // every method: OPTIONS too gets the ordinary 404 (not Express's "GET,HEAD" for a known route), HEAD and POST as well
        for (const method of ['OPTIONS', 'HEAD', 'POST']) {
          const r = await fetch(`${base}${p}${a.query || ''}`, { method, headers: a.headers || {}, redirect: 'manual' });
          assert.equal(r.status, 404, `${who} ${method} ${p}`);
          assert.equal(r.headers.get('allow'), null, `${who} ${method} ${p}: no Allow`);
          if (method !== 'HEAD') assert.equal(await r.text(), await (await fetch(`${base}/admin/not-a-route-zz${a.query || ''}`, { method, headers: a.headers || {} })).text().then((x) => x.replace('/admin/not-a-route-zz', p)), `${who} ${method} ${p}: the same as an address that does not exist`);
        }
      }
    }
  });
  assert.equal(snapped, 0);
});

test('switch COUNT: OPTIONS shows the addresses (as for any route); the sign-in gate is unchanged', async (t) => {
  setupMeter(t, 'count');
  await withApp(t, async (base) => {
    const r = await fetch(`${base}/admin/monday-calls/data`, { method: 'OPTIONS' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('allow'), 'GET,HEAD');
    assert.equal((await fetch(`${base}/admin/monday-calls`, { method: 'HEAD' })).status, 401);
  });
});

test('switch COUNT: the data — 401 without a Monday sign-in (the team key alone, as a header or ?key=, is refused), 403 for staff, 200 for a named admin; never cached', async (t) => {
  setupMeter(t, 'count');
  await withApp(t, async (base) => {
    for (const [who, a] of Object.entries(ASKERS)) {
      const res = await ask(base, '/admin/monday-calls/data', a);
      assert.equal(res.headers.get('cache-control'), 'private, no-store', who);
      const body = await res.json();
      if (who === 'a named admin') {
        assert.equal(res.status, 200, who);
        assert.equal(body.mode, 'count');
        assert.deepEqual(body.outcomes, ['ok', 'graphql-error', 'rate-limited', 'http-error', 'network-error', 'daily-limit']);
        assert.ok(Array.isArray(body.days) && Array.isArray(body.gaps));
        assert.ok('savedAt' in body);
      } else if (who.startsWith('a staff member')) {
        assert.equal(res.status, 403, who);
        assert.equal(body.error, 'Only admins can see the Monday call numbers.');
      } else {
        assert.equal(res.status, 401, who);
        assert.equal(body.loginUrl, '/q/auth/monday');
        assert.match(body.error, /^Sign in with Monday to see the Monday call numbers — the shared admin key doesn’t say who you are\.$/);
      }
    }
  });
});

test('switch COUNT: the page — the same gate (an HTML refusal with a sign-in link), and for a named admin a plain table with no script', async (t) => {
  setupMeter(t, 'count');
  await withApp(t, async (base) => {
    await fetch(`${base}/admin/lead/5550001?email=janet.example@example.org`);
    for (const [who, a] of Object.entries(ASKERS)) {
      const res = await ask(base, '/admin/monday-calls', a);
      const html = await res.text();
      assert.equal(res.headers.get('cache-control'), 'private, no-store', who);
      if (who === 'a named admin') {
        assert.equal(res.status, 200);
        assert.match(html, /<h1>Monday calls the app sent<\/h1>/);
        assert.match(html, /<td>GET \/admin\/lead\/:id<\/td><td class="n b">[12]<\/td>/);
        assert.match(html, /2026-12-11 <small>\(Monday's day, 00:00–24:00 UTC\)<\/small>/);
        assert.ok(!/<script/i.test(html), 'no script');
        assert.ok(!/5550001|janet|example\.org/.test(html), 'no id, no email');
      } else {
        assert.equal(res.status, who.startsWith('a staff member') ? 403 : 401, who);
        assert.ok(!/<table/.test(html), who);
        if (res.status === 401) assert.match(html, /href="\/q\/auth\/monday\?returnTo=%2Fadmin%2Fmonday-calls"/);
      }
    }
  });
});

test('COUNT through real Express routing: the label is the route PATTERN with its mount; a call before any route is "(before a route)"; work left running after the answer keeps the route', async (t) => {
  setupMeter(t, 'count');
  await withApp(t, async (base, app) => {
    assert.equal((await fetch(`${base}/admin/lead/5550001?email=janet.example@example.org`)).status, 200);
    for (let i = 0; i < 20 && !app.locals.late; i++) await new Promise((r) => setImmediate(r));
    assert.equal(app.locals.late, true);
    await fetch(`${base}/client/2026-EE-025/status`);
    await fetch(`${base}/admin/early/anything/5550001`);   // no route matches after the gate: 404, the call was made
    // a multipart upload (multer): the route keeps its label — not "other"
    const fd = new FormData();
    fd.append('note', 'x');
    fd.append('file', new Blob([Buffer.alloc(200000, 7)]), 'passport-janet.pdf');
    const up = await fetch(`${base}/client/2026-EE-025/upload`, { method: 'POST', body: fd });
    assert.deepEqual(await up.json(), { ok: true, size: 200000 });
    // and a form post (urlencoded)
    assert.equal((await fetch(`${base}/client/2026-EE-025/form`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' })).status, 200);
    const labels = meter.snapshot().days[0].labels.map((l) => [l.label, l.total]).sort();
    assert.deepEqual(labels, [
      ['GET /admin/early/* (before a route)', 1],
      ['GET /admin/lead/:id', 2],
      ['GET /client/:caseRef/status', 1],
      ['POST /client/:caseRef/form', 1],
      ['POST /client/:caseRef/upload', 1],
    ]);
    // the numbers page itself makes no Monday call
    await ask(base, '/admin/monday-calls/data', ASKERS['a named admin']);
    assert.equal(meter.snapshot().days[0].total, 6);
  });
});

test('server.js wires the two addresses with the app\'s own named-admin gates, outside /api', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const block = src.slice(src.indexOf("const mondayCalls = () => require('./routes/mondayCallsRoutes');"), src.indexOf("app.use('/admin/monday-calls', mondayCalls().router(mcDeps));"));
  assert.ok(block.length > 0);
  assert.match(block, /namedAdmin: \(req, res, what\) => resolveNamedAdminViewerOrReject\(req, res, what\),/);
  assert.match(block, /namedAdminCheck: \(req, what\) => require\('\.\/utils\/staffIdentity'\)\.namedAdminCheck\(tryStaffAuth\(req\), caseAccess\.isAdminEmail, \{ what, hint: '' \}\),/);
  assert.match(src, /\n  app\.use\('\/admin\/monday-calls', mondayCalls\(\)\.router\(mcDeps\)\);\n/);
  assert.ok(!/monday-calls'.*app\.get|app\.get\('\/admin\/monday-calls/.test(src), 'no GET route of its own (it would answer OPTIONS while off)');
  assert.match(src, /function resolveNamedAdminViewerOrReject\(req, res, what\) \{\s*const r = require\('\.\/utils\/staffIdentity'\)\.namedAdminCheck\(tryStaffAuth\(req\), caseAccess\.isAdminEmail, \{ what, hint: '' \}\);/);
  // the page carries no inline script at all
  assert.ok(!/<script/i.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'mondayCallsRoutes.js'), 'utf8')));
});

test('the page shows a gap and a failing save in plain words; labels are escaped', () => {
  const html = routes.buildPage({
    mode: 'count', now: '2026-12-11T15:00:00.000Z', savedAt: null, loadedFromFile: false, saveFailing: true, countingSince: '2026-12-11T14:00:00.000Z',
    outcomes: ['ok', 'graphql-error', 'rate-limited', 'http-error', 'network-error', 'daily-limit'],
    days: [{ day: '2026-12-11', total: 3, retries: 1, ok: 2, 'graphql-error': 1, 'rate-limited': 0, 'http-error': 0, 'network-error': 0, 'daily-limit': 0, gapMinutes: 840,
      labels: [{ label: 'job a<b>.c @0 * * * *', total: 3, retries: 1, ok: 2, 'graphql-error': 1, 'rate-limited': 0, 'http-error': 0, 'network-error': 0, 'daily-limit': 0 }] }],
    gaps: [{ from: '2026-12-11T00:00:00.000Z', to: '2026-12-11T14:00:00.000Z', minutes: 840 }],
  });
  assert.match(html, /not counted for 840 min of this day/);
  assert.match(html, /<li>2026-12-11 00:00 UTC to 2026-12-11 14:00 UTC — 840 min<\/li>/);
  assert.match(html, /the last save failed/);
  assert.match(html, /counts file last saved not yet/);
  assert.match(html, /job a&lt;b&gt;\.c @0 \* \* \* \*/);
});
