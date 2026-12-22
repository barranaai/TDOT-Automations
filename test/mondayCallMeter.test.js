'use strict';

// The Monday call meter (ops-admin workspace plan v2, step 1 — 2026-12-11). MONDAY_CALL_METER off (the default)
// = nothing at all happens and the shared caller sends and logs exactly as the live one (1bf4213). count = every
// attempt (first send and each retry) counted per Monday day (UTC), per job / route label, per outcome; numbers
// and labels only; kept across restarts in one OneDrive file through a fake io here. No network: axios is a
// scripted stand-in (test/helpers/mondayFake.js), the file is a fake drive.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const meter = require('../src/services/mondayCallMeter');
const api = require('../src/services/mondayApi');
const F = require('./helpers/mondayFake');

const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-11T15:00:00.000Z');
const clone = (v) => JSON.parse(JSON.stringify(v));
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** A stand-in for the OneDrive JSON helper: read → { data, etag } | null; write with the same two conditions. */
function fakeDrive(initial) {
  const d = { file: initial ? { data: clone(initial), etag: 'e1' } : null, n: 1, reads: 0, writes: 0, failRead: null, failWrite: null, beforeWrite: null };
  d.read = async () => { d.reads++; if (d.failRead) throw d.failRead(); return d.file ? { data: clone(d.file.data), etag: d.file.etag } : null; };
  d.write = async (data, etag) => {
    d.writes++;
    if (d.beforeWrite) { const f = d.beforeWrite; d.beforeWrite = null; f(); }
    if (d.failWrite) throw d.failWrite();
    if (d.file ? etag !== d.file.etag : !!etag) { const e = new Error('changed meanwhile'); e.conflict = true; throw e; }
    d.file = { data: clone(data), etag: `e${++d.n}` };
    return { etag: d.file.etag, created: d.n === 2 };
  };
  return d;
}

/** Fresh meter state + fake io for one test; returns the handles and puts the real io back after. */
function setup(t, { drive = fakeDrive(), now = T0 } = {}) {
  meter._reset();
  const saved = { ...meter.io };
  const clock = { now };
  const timers = [];
  const logs = [];
  const stops = [];
  Object.assign(meter.io, {
    now: () => clock.now,
    read: () => drive.read(),
    write: (data, etag) => drive.write(data, etag),
    setTimer: (fn, ms) => { const h = { fn, ms, live: true }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.live = false; },
    onStop: (fn) => stops.push(fn),
    randomId: (() => { let i = 0; return () => ['aaaaaaa1', 'bbbbbbb2', 'ccccccc3', 'ddddddd4'][i++ % 4]; })(),
    log: (m) => logs.push(m),
    warn: (m) => logs.push(m),
  });
  const prev = process.env.MONDAY_CALL_METER;
  process.env.MONDAY_CALL_METER = 'count';
  t.after(() => {
    meter._reset();
    Object.assign(meter.io, saved);
    if (prev === undefined) delete process.env.MONDAY_CALL_METER; else process.env.MONDAY_CALL_METER = prev;
  });
  const fire = async () => { const h = timers.filter((x) => x.live).pop(); assert.ok(h, 'a timer is set'); h.live = false; h.fn(); await tick(10); return h; };
  return { drive, clock, timers, logs, stops, fire };
}

const dayOf = (snap, day) => snap.days.find((d) => d.day === day);
const rowOf = (snap, day, label) => (dayOf(snap, day) || { labels: [] }).labels.find((l) => l.label === label);

// ─── OFF: nothing at all happens ───────────────────────────────────────────

const SCENARIOS = {
  'ok': [F.answer({ data: { items: [] } })],
  'graphql error (hopeless)': [F.answer({ errors: [{ message: 'Column not found', extensions: { code: 'InvalidColumnIdException' } }] })],
  'graphql rate limit, then ok': [F.answer({ errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATE_LIMIT' } }] }), F.answer({ data: { ok: 1 } })],
  'graphql rate limit, always': [F.answer({ errors: [{ message: 'Rate limit exceeded' }] })],
  'graphql complexity': [F.answer({ errors: [{ message: 'Complexity budget exhausted, reset in 20 seconds', extensions: { code: 'COMPLEXITY_BUDGET_EXHAUSTED' } }] })],
  'graphql daily limit': [F.answer({ errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })],
  'graphql error without message': [F.answer({ errors: [{}] })],
  'http 500 then ok': [F.httpError(500), F.answer({ data: { ok: 2 } })],
  'http 500 always': [F.httpError(502)],
  'http 429': [F.httpError(429, { errors: [{ message: 'Rate Limit Exceeded', extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] })],
  'http 429 daily limit': [F.httpError(429, { errors: [{ message: 'Daily limit exceeded', extensions: { code: 'DAILY_LIMIT_EXCEEDED' } }] })],
  'http 400': [F.httpError(400, { errors: [{ message: 'Parse error on "}"' }] })],
  'http 401': [F.httpError(401)],
  'network reset': [F.netError('ECONNRESET')],
  'network timeout': [F.netError('ECONNABORTED')],
  'answer with no body': [F.answer(null)],
};

/** The same, compared: what was sent (config byte for byte, header order), the waits, the log lines, the outcome. */
function sameRun(a, b, name) {
  assert.deepEqual(a.sent, b.sent, `${name}: the sends`);
  assert.deepEqual(a.delays, b.delays, `${name}: the waits`);
  assert.deepEqual(a.warns, b.warns, `${name}: the log lines`);
  assert.deepEqual(a.result, b.result, `${name}: the answer`);
  assert.equal(!!a.error, !!b.error, `${name}: thrown or not`);
  if (a.error) {
    assert.equal(a.error.message, b.error.message, `${name}: the message`);
    assert.equal(a.error.constructor, b.error.constructor, `${name}: the kind`);
    assert.deepEqual(Object.keys(a.error), Object.keys(b.error), `${name}: the error's own fields`);
  }
}

/** Every io function throws, and the meter's AsyncLocalStorage is watched: off must touch none of them. */
function tripwires(t) {
  meter._reset();
  const saved = { ...meter.io };
  const touched = [];
  for (const k of Object.keys(meter.io)) meter.io[k] = () => { touched.push(k); throw new Error(`io.${k} touched while off`); };
  const realRun = AsyncLocalStorage.prototype.run, realGet = AsyncLocalStorage.prototype.getStore;
  AsyncLocalStorage.prototype.run = function (...a) { if (this === meter._als) touched.push('als.run'); return realRun.apply(this, a); };
  AsyncLocalStorage.prototype.getStore = function (...a) { if (this === meter._als) touched.push('als.getStore'); return realGet.apply(this, a); };
  t.after(() => { Object.assign(meter.io, saved); AsyncLocalStorage.prototype.run = realRun; AsyncLocalStorage.prototype.getStore = realGet; meter._reset(); });
  return touched;
}

test('OFF (unset, "", "off", "on", "1", "yes", "counting"): mode is off — only "count" counts', async () => {
  for (const v of [undefined, '', 'off', 'on', '1', 'yes', 'counting', 'count-ish']) {
    await F.withEnv({ MONDAY_CALL_METER: v }, async () => assert.equal(meter.mode(), 'off', String(v)));
  }
  for (const v of ['count', 'COUNT', ' count ']) await F.withEnv({ MONDAY_CALL_METER: v }, async () => assert.equal(meter.mode(), 'count', v));
});

test('OFF: query() sends, waits, logs, answers and throws exactly as the live caller (1bf4213), in every scenario — and the meter touches nothing', async (t) => {
  const touched = tripwires(t);
  const live = F.loadLiveCaller();
  await F.withEnv({ MONDAY_CALL_METER: undefined, MONDAY_RETRY_FIX: undefined, MONDAY_API_VERSION: undefined }, async () => {
    for (const [name, script] of Object.entries(SCENARIOS)) {
      const a = await F.run(api, script);
      const b = await F.run(live, script);
      sameRun(a, b, name);
      const a0 = await F.run(api, script, { retries: 0 });
      const b0 = await F.run(live, script, { retries: 0 });
      sameRun(a0, b0, `${name} (retries 0)`);
    }
  });
  assert.deepEqual(touched, [], 'no file, no timer, no log, no label, no store');
});

test('OFF: the live caller and the new one agree on the request itself — same url, same body, the same two headers in the same order, the same timeout', async () => {
  const r = await F.run(api, SCENARIOS.ok);
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.sent[0].headerKeys, ['Authorization', 'Content-Type']);
  assert.match(r.sent[0].config, /^\{"headers":\{"Authorization":.*,"Content-Type":"application\/json"\},"timeout":30000\}$/);
  assert.equal(r.sent[0].url, 'https://api.monday.com/v2');
  assert.equal(r.sent[0].body, JSON.stringify({ query: F.GQL, variables: F.VARS }));
});

test('OFF: a job wrapper calls the job straight through (same arguments, same answer, same throw); the middleware only calls next(); start() does nothing', async (t) => {
  const touched = tripwires(t);
  await F.withEnv({ MONDAY_CALL_METER: undefined }, async () => {
    const seen = [];
    const job = function (...a) { seen.push([this, ...a]); return 'answer'; };
    assert.equal(meter.jobFn(job, '*/5 * * * *')('x', 2), 'answer');
    assert.deepEqual(seen, [[undefined, 'x', 2]]);
    const boom = new Error('job failed');
    assert.throws(() => meter.jobFn(() => { throw boom; })(), (e) => e === boom);
    const p = Promise.reject(boom); p.catch(() => {});
    assert.equal(meter.jobFn(() => p, '0 * * * *')(), p, 'the very same promise');
    let nexted = 0;
    const res = { once: () => touched.push('res.once') };
    const r = meter.middleware({ method: 'GET', url: '/admin/lead/1' }, res, () => { nexted++; return 'n'; });
    assert.equal(nexted, 1);
    assert.equal(r, 'n');
    meter.start();
    meter.countAttempt(0, 'ok');
  });
  assert.deepEqual(touched, []);
});

test('the suite runs with the three switches forced off (test/helpers/noNetwork.js)', () => {
  const src = read('test/helpers/noNetwork.js');
  for (const k of ['MONDAY_CALL_METER', 'MONDAY_RETRY_FIX', 'MONDAY_API_VERSION']) assert.match(src, new RegExp(`process\\.env\\.${k} = '';`));
});

// ─── COUNT ─────────────────────────────────────────────────────────────────

test('COUNT: every attempt is counted — the first send and each retry — per outcome, the retries apart', async (t) => {
  const h = setup(t);
  const day = '2026-12-11';
  const cases = [
    ['ok', SCENARIOS.ok, { ok: 1 }, 0],
    ['hopeless', SCENARIOS['graphql error (hopeless)'], { 'graphql-error': 4 }, 3],
    ['rate then ok', SCENARIOS['graphql rate limit, then ok'], { 'rate-limited': 1, ok: 1 }, 1],
    ['complexity', SCENARIOS['graphql complexity'], { 'rate-limited': 4 }, 3],
    ['daily', SCENARIOS['graphql daily limit'], { 'daily-limit': 4 }, 3],
    ['500 then ok', SCENARIOS['http 500 then ok'], { 'http-error': 1, ok: 1 }, 1],
    ['429', SCENARIOS['http 429'], { 'rate-limited': 4 }, 3],
    ['429 daily', SCENARIOS['http 429 daily limit'], { 'daily-limit': 4 }, 3],
    ['400', SCENARIOS['http 400'], { 'http-error': 1 }, 0],
    ['reset', SCENARIOS['network reset'], { 'network-error': 4 }, 3],
    ['timeout', SCENARIOS['network timeout'], { 'network-error': 4 }, 3],
    ['no body', SCENARIOS['answer with no body'], { 'http-error': 4 }, 3],
  ];
  for (const [name, script, want, retries] of cases) {
    const label = `GET /case-${name.replace(/[^a-z0-9]+/g, '-')}`;
    const r = await F.run(api, script, { around: (call) => meter._als.run({ label }, call) });
    const row = rowOf(meter.snapshot(), day, label);
    const expect = { label, total: 0, retries };
    for (const o of meter.OUTCOMES) { expect[o] = want[o] || 0; expect.total += expect[o]; }
    assert.deepEqual(row, expect, name);
    assert.equal(r.sent.length, expect.total, `${name}: counted = sent`);
  }
  const d = dayOf(meter.snapshot(), day);
  assert.equal(d.total, cases.reduce((s, c) => s + Object.values(c[2]).reduce((a, b) => a + b, 0), 0));
  assert.equal(h.drive.writes + h.drive.reads, 0, 'nothing is written before the 10 minutes');
});

test('COUNT: counted under the scheduled job, the boot warm-up, or "other" — the label travels with the work', async (t) => {
  setup(t);
  const day = '2026-12-11';
  const job = () => api.query(F.GQL, F.VARS);
  await F.run(api, SCENARIOS.ok, { around: () => meter.jobFn(job, '7,22,37,52 * * * *')() });
  await F.run(api, SCENARIOS.ok, { around: () => meter.jobFn(job)() });
  await F.run(api, SCENARIOS.ok);
  // work a job leaves running after it returned still counts under the job
  let later;
  await F.run(api, [F.answer({ data: {} })], { around: () => { meter.jobFn(() => { later = new Promise((r) => setImmediate(r)).then(() => api.query('q', {})); }, '*/3 * * * *')(); return later; } });
  const labels = dayOf(meter.snapshot(), day).labels.map((l) => [l.label, l.total]).sort();
  assert.deepEqual(labels, [
    ['boot api.query', 1],
    ['job api.query @*/3 * * * *', 1],
    ['job api.query @7,22,37,52 * * * *', 1],
    ['other', 1],
  ]);
});

test('COUNT: the day rolls at 00:00 UTC (Monday\'s day) — even between a send and its retry', async (t) => {
  const h = setup(t, { now: Date.parse('2026-12-11T23:59:59.999Z') });
  await F.run(api, SCENARIOS.ok);
  await F.run(api, [F.httpError(503), { ...F.answer({ data: {} }), before: () => { h.clock.now = Date.parse('2026-12-12T00:00:00.000Z'); } }], { around: (call) => { h.clock.now = Date.parse('2026-12-11T23:59:59.999Z'); return call(); } });
  const s = meter.snapshot();
  assert.deepEqual(s.days.map((d) => [d.day, d.total, d.retries, d.ok, d['http-error']]), [
    ['2026-12-12', 1, 1, 1, 0],
    ['2026-12-11', 2, 0, 1, 1],
  ]);
  // 19:00 Toronto (EST) is 00:00 UTC
  assert.equal(meter.dayKey(Date.parse('2026-12-11T19:00:00-05:00')), '2026-12-12');
  assert.equal(meter.dayKey(Date.parse('2026-12-11T18:59:59-05:00')), '2026-12-11');
});

test('COUNT: numbers and labels only — no board id, item id, name, email, query text, variable, error text or token reaches the counts, the page data or the file', async (t) => {
  const h = setup(t);
  const gql = 'query { boards(ids: [987654321]) { items_page { items { id name column_values(ids: ["email_mkx"]) { text } } } } }';
  const vars = { itemId: '5550001', name: 'Janet Q. Example', email: 'janet.example@example.org' };
  const leak = [{ message: 'Item 5550001 of board 987654321 (janet.example@example.org) not found', extensions: { code: 'ResourceNotFoundException', item: '5550001' } }];
  const req = { method: 'POST', url: '/admin/lead/5550001?email=janet.example@example.org', path: '/admin/lead/5550001', baseUrl: '/admin', route: { path: '/lead/:id' } };
  await new Promise((resolve) => meter.middleware(req, { once: () => {} }, () => {
    F.run(api, [F.answer({ errors: leak })], { gql, vars }).then(() => F.run(api, [F.httpError(500, { error_message: 'janet.example@example.org' })], { gql, vars })).then(resolve);
  }));
  const before = { method: 'GET', url: '/client/2026-EE-025?k=987654321', path: '/client/2026-EE-025' };
  await new Promise((resolve) => meter.middleware(before, { once: () => {} }, () => F.run(api, SCENARIOS.ok, { gql, vars }).then(resolve)));
  const viaBase = { method: 'GET', url: '/client/2026-EE-025/', baseUrl: '/client/2026-EE-025', route: { path: '/' } };
  await new Promise((resolve) => meter.middleware(viaBase, { once: () => {} }, () => F.run(api, SCENARIOS.ok, { gql, vars }).then(resolve)));
  await meter.save();
  const snap = meter.snapshot();
  const out = [JSON.stringify(snap), JSON.stringify(h.drive.file.data), h.logs.join('\n')].join('\n');
  for (const bad of ['987654321', '5550001', 'Janet', 'janet', 'example.org', 'EE-025', '2026-EE', 'boards(', 'items_page', 'email_mkx', 'not found', 'ResourceNotFound', 'made-up-token', 'Bearer', '?']) {
    assert.ok(!out.includes(bad), `"${bad}" must not appear`);
  }
  assert.deepEqual(dayOf(snap, '2026-12-11').labels.map((l) => l.label).sort(), ['GET /* (before a route)', 'GET /client/:x/', 'POST /admin/lead/:id']);
  // the file holds only counts: every value a positive whole number, every key a fixed word, a day or a clean label
  for (const [day, labels] of Object.entries(h.drive.file.data.days)) {
    assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
    for (const [label, c] of Object.entries(labels)) {
      assert.equal(meter.cleanLabel(label), label);
      for (const [k, n] of Object.entries(c)) { assert.ok([...meter.OUTCOMES, 'retries'].includes(k), k); assert.ok(Number.isSafeInteger(n) && n > 0); }
    }
  }
  assert.deepEqual(Object.keys(h.drive.file.data).sort(), ['about', 'days', 'runs', 'savedAt', 'version']);
});

test('labels: a route is its PATTERN (method + mount + route), never the address; before a route only the mount (from code); anything else is cleaned', () => {
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '/admin', route: { path: '/lead/:id' }, url: '/admin/lead/123?x=1' }), 'GET /admin/lead/:id');
  assert.equal(meter.routeLabel({ method: 'POST', baseUrl: '', route: { path: '/webhook/square' } }), 'POST /webhook/square');
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '', route: { path: ['/admin/client-master', '/admin/client-master/'] } }), 'GET /admin/client-master,/admin/client-master/');
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '', route: { path: /^\/x\/(\d+)$/ } }), 'GET (pattern)');
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '/client/abc123token', route: { path: '/' } }), 'GET /client/:x/');
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '/q', url: '/tok?x=1', originalUrl: '/q/tok?x=1' }), 'GET /q/* (before a route)');
  assert.equal(meter.routeLabel({ method: 'GET', url: '/2026-EE-025/x' }), 'GET /* (before a route)');
  assert.equal(meter.routeLabel({ method: 'GET', baseUrl: '/admin/early', url: '/janet/1', originalUrl: '/admin/early/janet/1' }), 'GET /admin/early/* (before a route)', 'the mount, never a piece of the address');
  assert.equal(meter.routeLabel({ method: 'GET', url: '/janet', originalUrl: '/janet' }), 'GET /* (before a route)');
  assert.equal(meter.routeLabel({ method: 'get<script>', url: '/' }), 'REQ /* (before a route)');
  assert.equal(meter.cleanLabel('job x@y.com <b>"\'${a}`\\'), 'job x@y.com ba');
  assert.equal(meter.cleanLabel(''), 'other');
  assert.equal(meter.cleanLabel('x'.repeat(500)).length, 120);
});

test('labels: a job is named from its own source — the scheduler\'s call shapes', () => {
  const cases = [
    [() => require('./consultationService').send24hReminders().catch((err) => console.error('x', err.message)), '0 * * * *', 'job consultationService.send24hReminders @0 * * * *'],
    [() => withTimeout('Client ID check', () => require('./clientIdHealer').tick()), '43 * * * *', 'job clientIdHealer.tick @43 * * * *'],
    [() => { const na = require('./needsAttentionService'); if (!na.isTorontoHour(7)) return; na.refresh({}); }, '0 * * * *', 'job needsAttentionService @0 * * * *'],
    // eslint-disable-next-line no-undef
    [() => leadSnapshot.warm(), '*/3 * * * *', 'job leadSnapshot.warm @*/3 * * * *'],
    // eslint-disable-next-line no-undef
    [async () => { if (_running) { console.warn('x'); return; } const s = Date.now(); await withTimeout('A', () => caseReadinessService.runDailyReadinessCheck()); await withTimeout('B', () => slaRiskEngine.runDailyCheck()); console.log((Date.now() - s).toFixed(1)); }, '0 7 * * *', 'job caseReadinessService.runDailyReadinessCheck +1 @0 7 * * *'],
    [function namedOne() { return 1; }, '1 * * * *', 'job namedOne @1 * * * *'],
    [() => 1, '2 * * * *', 'job unnamed @2 * * * *'],
  ];
  for (const [fn, expr, want] of cases) assert.equal(meter.jobLabel(fn, expr), want);
  assert.equal(meter.jobLabel(() => leadStatus.refresh()), 'boot leadStatus.refresh'); // eslint-disable-line no-undef
  // a comment inside the job is not read as a call
  assert.equal(meter.jobLabel(() => { /* old.thing() */ // gone.call()
    return require('./x').y(); }, '5 * * * *'), 'job x.y @5 * * * *');
});

test('labels: every job of the real scheduler gets its own stable label (31 cron jobs + 3 boot warm-ups, none shared)', async (t) => {
  const seen = [];
  const cronId = require.resolve('node-cron');
  const priceId = require.resolve('../src/services/consultPriceService');
  const schedId = require.resolve('../src/services/scheduler');
  const keep = { cron: require.cache[cronId], price: require.cache[priceId], sched: require.cache[schedId] };
  require.cache[cronId] = { id: cronId, filename: cronId, loaded: true, exports: { schedule: () => ({ stop() {} }) } };
  require.cache[priceId] = { id: priceId, filename: priceId, loaded: true, exports: { refresh: async () => {} } };
  delete require.cache[schedId];
  const realJobFn = meter.jobFn;
  meter.jobFn = (fn, expr) => { seen.push({ fn, expr }); return () => {}; };   // no job ever runs here
  const realST = global.setTimeout, realLog = console.log;
  global.setTimeout = (f) => { f(); return { unref() {} }; };                  // the boot warm-ups hand their job over at once
  console.log = () => {};
  t.after(() => {
    meter.jobFn = realJobFn; global.setTimeout = realST; console.log = realLog;
    for (const [id, v] of [[cronId, keep.cron], [priceId, keep.price], [schedId, keep.sched]]) { if (v) require.cache[id] = v; else delete require.cache[id]; }
  });
  require('../src/services/scheduler').startScheduler();
  global.setTimeout = realST; console.log = realLog;
  const labels = seen.map(({ fn, expr }) => meter.jobLabel(fn, expr));
  assert.equal(seen.filter((s) => s.expr).length, 31);   // 29 since 2026-12-14: the consultation auto-cancel job (every 15 minutes); 30 since 2026-12-15: its hourly refund check; 31: the bulk records' 3 a.m. clean-up (new Leads page step 3)
  assert.equal(seen.filter((s) => !s.expr).length, 3);
  assert.equal(new Set(labels).size, labels.length, `no two jobs share a label:\n${labels.join('\n')}`);
  for (const l of labels) { assert.equal(meter.cleanLabel(l), l); assert.ok(!/unnamed/.test(l), l); }
  assert.ok(labels.includes('job caseReadinessService.runDailyReadinessCheck +4 @0 7 * * *'));
  assert.ok(labels.includes('job bookingRemindersService.runOnce @19 * * * *'));
  assert.ok(labels.includes('job consultAutoCancelService.runOnce @8,23,38,53 * * * *'));
  assert.ok(labels.includes('job consultRefundService.runOnce @16 * * * *'));
  assert.ok(labels.includes('boot leadSnapshot.warm'));
  assert.ok(labels.includes('job leadStatus.refresh @4-59/10 * * * *'));
});

test('COUNT: a store entered for a request settles its label when the answer goes out, and lets go of the request', async (t) => {
  setup(t);
  const listeners = {};
  const res = { once: (ev, fn) => { listeners[ev] = fn; } };
  const req = { method: 'GET', path: '/admin/leads', baseUrl: '' };
  let store;
  meter.middleware(req, res, () => { store = meter._als.getStore(); });
  assert.equal(meter.currentLabel.call(null), 'other', 'outside the request: other');
  assert.equal(store.req, req);
  req.route = { path: '/admin/leads' };
  listeners.finish();
  assert.equal(store.req, null, 'the request is let go');
  assert.equal(store.label, 'GET /admin/leads');
});

test('COUNT: no more than 300 labels a day — the rest are counted under "other (label limit)"', (t) => {
  setup(t);
  for (let i = 0; i < 305; i++) meter._als.run({ label: `job j${i}` }, () => meter.countAttempt(0, 'ok'));
  const d = meter.snapshot().days[0];
  assert.equal(d.labels.length, 301);
  assert.equal(d.total, 305);
  assert.equal(d.labels.find((l) => l.label === 'other (label limit)').total, 5);
});

// ─── Kept across restarts ──────────────────────────────────────────────────

test('COUNT: the first count sets ONE timer for 10 minutes; firing it saves; afterwards the timer is set again', async (t) => {
  const h = setup(t);
  meter.countAttempt(0, 'ok');
  meter.countAttempt(1, 'ok');
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 10 * MIN);
  h.clock.now += 10 * MIN;
  await h.fire();
  assert.equal(h.drive.writes, 1);
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { other: { ok: 2, retries: 1 } });
  assert.equal(h.timers.filter((x) => x.live).length, 1, 'set again');
  // nothing new and saved less than 30 minutes ago: the next tick writes nothing
  h.clock.now += 10 * MIN;
  await h.fire();
  assert.equal(h.drive.writes, 1);
  h.clock.now += 25 * MIN;
  await h.fire();
  assert.equal(h.drive.writes, 2, 'the counting span is still written every 30 minutes');
});

test('COUNT: kept across a restart — read back at boot and added to; the time the process was down is a GAP, never counts', async (t) => {
  const h = setup(t);
  // process A: up at 15:00, counts 3, saves at 15:10, dies at 15:12 (its last 2 minutes are lost — never invented)
  meter.start();
  await tick();
  assert.equal(h.drive.reads, 1, 'read back at boot');
  assert.equal(h.stops.length, 1, 'told to save when stopped');
  for (const o of ['ok', 'ok', 'graphql-error']) meter._als.run({ label: 'job a.b @*/5 * * * *' }, () => meter.countAttempt(0, o));
  h.clock.now = T0 + 10 * MIN;
  await meter.save();
  h.clock.now = T0 + 12 * MIN;
  meter._als.run({ label: 'job a.b @*/5 * * * *' }, () => meter.countAttempt(0, 'ok'));
  // process B: up at 17:00
  meter._reset();
  h.clock.now = T0 + 2 * HOUR;
  meter.start();
  await tick();
  meter._als.run({ label: 'GET /admin/leads' }, () => meter.countAttempt(0, 'ok'));
  let s = meter.snapshot();
  assert.equal(s.loadedFromFile, true);
  assert.equal(rowOf(s, '2026-12-11', 'job a.b @*/5 * * * *').total, 3, 'A\'s saved counts, read back');
  assert.equal(rowOf(s, '2026-12-11', 'GET /admin/leads').total, 1);
  assert.deepEqual(s.gaps, [
    { from: '2026-12-11T00:00:00.000Z', to: '2026-12-11T15:00:00.000Z', minutes: 900 },
    { from: '2026-12-11T15:10:00.000Z', to: '2026-12-11T17:00:00.000Z', minutes: 110 },
  ]);
  assert.equal(dayOf(s, '2026-12-11').gapMinutes, 1010);
  h.clock.now = T0 + 2 * HOUR + 10 * MIN;
  await meter.save();
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { 'job a.b @*/5 * * * *': { ok: 2, 'graphql-error': 1 }, 'GET /admin/leads': { ok: 1 } });
  assert.deepEqual(h.drive.file.data.runs.map((r) => [r.id, r.from.slice(11, 16), r.to.slice(11, 16)]), [['aaaaaaa1', '15:00', '15:10'], ['bbbbbbb2', '17:00', '17:10']]);
  assert.equal(h.drive.file.data.savedAt, '2026-12-11T17:10:00.000Z');
  s = meter.snapshot();
  assert.equal(s.savedAt, '2026-12-11T17:10:00.000Z');
});

test('COUNT: two processes alive at once (a deploy) never overwrite each other — every save reads, adds and writes over that version', async (t) => {
  const h = setup(t);
  meter._als.run({ label: 'job a.b @1 * * * *' }, () => meter.countAttempt(0, 'ok'));
  await meter.save();
  // the other process adds its counts to the file
  const other = h.drive.file.data;
  other.days['2026-12-11']['job a.b @1 * * * *'].ok += 10;
  other.runs.push({ id: 'ffffffff', from: '2026-12-11T14:00:00.000Z', to: '2026-12-11T15:05:00.000Z' });
  h.drive.file = { data: other, etag: 'other-1' };
  meter._als.run({ label: 'job a.b @1 * * * *' }, () => meter.countAttempt(0, 'ok'));
  // …and writes again between this process's read and write: a clash — nothing lost, tried again later
  h.drive.beforeWrite = () => { const d = clone(h.drive.file.data); d.days['2026-12-11']['job a.b @1 * * * *'].ok += 100; h.drive.file = { data: d, etag: 'other-2' }; };
  await meter.save();
  assert.equal(h.drive.file.etag, 'other-2');
  assert.match(h.logs.join('\n'), /\[CallMeter\] counts not saved \(changed meanwhile\) — kept in memory, tried again in 10 minutes/);
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', 'job a.b @1 * * * *').total, 1 + 10 + 1, 'shown: the file as last read + this process\'s unsaved count');
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11']['job a.b @1 * * * *'].ok, 1 + 10 + 100 + 1);
  assert.deepEqual(h.drive.file.data.runs.map((r) => r.id).sort(), ['aaaaaaa1', 'ffffffff']);
});

test('COUNT: a failing file write never breaks or slows query() — counts stay in memory, the log line names a status only, the next save carries everything', async (t) => {
  const h = setup(t);
  h.drive.failWrite = () => Object.assign(new Error(`Request failed: ${F.SECRET}`), { response: { status: 503, data: {} }, config: { headers: { Authorization: F.SECRET } } });
  meter.countAttempt(0, 'ok');
  h.clock.now += 10 * MIN;
  const saving = h.fire();
  const r = await F.run(api, SCENARIOS.ok);                 // a call while the save fails
  await saving;
  assert.deepEqual(r.result, { items: [] });
  assert.equal(r.sent.length, 1);
  assert.equal(h.drive.writes, 1);
  const log = h.logs.join('\n');
  assert.match(log, /counts not saved \(status 503\)/);
  assert.ok(!log.includes('made-up-token') && !log.includes('Bearer'), 'no token in the log');
  assert.equal(meter.snapshot().saveFailing, true);
  assert.equal(meter.snapshot().days[0].total, 2, 'still shown');
  // the read failing too
  // the read failing too: still kept; the warning is not repeated every 10 minutes (the 1st, then every 6th)
  h.drive.failRead = () => Object.assign(new Error('x'), { code: 'ETIMEDOUT' });
  h.clock.now += 10 * MIN;
  await h.fire();
  assert.equal(h.logs.filter((l) => /counts not saved/.test(l)).length, 1);
  assert.equal(meter.snapshot().days[0].total, 2);
  h.drive.failRead = null; h.drive.failWrite = null;
  h.clock.now += 10 * MIN;
  await h.fire();
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { other: { ok: 2 } });
  assert.equal(meter.snapshot().saveFailing, false);
  assert.match(h.logs.join('\n'), /\[CallMeter\] counts saved again/);
  // the counting itself cannot throw, whatever the io does
  meter.io.now = () => { throw new Error('clock broke'); };
  assert.doesNotThrow(() => meter.countAttempt(0, 'ok'));
});

test('COUNT: a counts file that cannot be read at boot — counting goes on; one that is not counts is begun again; junk inside is dropped', async (t) => {
  const h = setup(t);
  h.drive.failRead = () => Object.assign(new Error('gone'), { response: { status: 500 } });
  meter.start();
  await tick();
  assert.match(h.logs.join('\n'), /the counts file could not be read \(status 500\)/);
  meter.countAttempt(0, 'ok');
  assert.equal(meter.snapshot().days[0].total, 1);
  // corrupt: written over that version, fresh
  h.drive.failRead = () => Object.assign(new Error('not a JSON object'), { corrupt: true, etag: 'bad-1' });
  h.drive.file = { data: '[]', etag: 'bad-1' };
  await meter.save();
  assert.equal(h.drive.writes, 1);
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { other: { ok: 1 } });
  assert.match(h.logs.join('\n'), /not readable as counts — it is started again/);
  // junk in a readable file is never kept
  h.drive.failRead = null;
  const d = clone(h.drive.file.data);
  d.days['2026-12-11']['jane@x.org <b>'] = { ok: 5 };
  d.days['2026-12-11'].other.ok = -3;
  d.days['2026-12-11'].other.retries = 1.5;
  d.days['2026-12-11'].other['secret-key'] = 7;
  d.days['not-a-day'] = { other: { ok: 1 } };
  d.runs.push({ id: 'XYZ', from: 'yesterday', to: 'now' });
  d.extra = { token: 'abc' };
  h.drive.file = { data: d, etag: h.drive.file.etag };
  meter.countAttempt(0, 'ok');
  await meter.save();
  assert.deepEqual(h.drive.file.data.days, { '2026-12-11': { other: { ok: 1 } } });
  assert.equal(h.drive.file.data.extra, undefined);
  assert.deepEqual(h.drive.file.data.runs.map((r) => r.id), ['aaaaaaa1']);
});

test('COUNT: only the last 14 Monday days are kept (today and the 13 before it)', async (t) => {
  const old = { days: { '2026-11-27': { other: { ok: 9 } }, '2026-11-28': { other: { ok: 8 } }, '2026-12-10': { other: { ok: 7 } } },
    runs: [{ id: '11111111', from: '2026-11-27T01:00:00.000Z', to: '2026-11-27T02:00:00.000Z' }, { id: '22222222', from: '2026-11-28T01:00:00.000Z', to: '2026-12-10T23:00:00.000Z' }] };
  const h = setup(t, { drive: fakeDrive(old) });
  meter.countAttempt(0, 'ok');
  await meter.save();
  assert.deepEqual(Object.keys(h.drive.file.data.days).sort(), ['2026-11-28', '2026-12-10', '2026-12-11']);
  assert.deepEqual(h.drive.file.data.runs.map((r) => r.id), ['22222222', 'aaaaaaa1']);
  const s = meter.snapshot();
  assert.deepEqual(s.days.map((d) => d.day), ['2026-12-11', '2026-12-10', '2026-11-28']);
  assert.deepEqual(s.gaps.map((g) => [g.from, g.to]), [
    ['2026-11-28T00:00:00.000Z', '2026-11-28T01:00:00.000Z'],
    ['2026-12-10T23:00:00.000Z', '2026-12-11T15:00:00.000Z'],
  ]);
});

test('COUNT: told to stop (SIGTERM), the counts are saved — and a save that hangs is given up after 3 s', async (t) => {
  const h = setup(t);
  meter.start();
  await tick();
  meter.countAttempt(0, 'daily-limit');
  await h.stops[0]();
  assert.equal(h.drive.writes, 1);
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { other: { 'daily-limit': 1 } });
  // hanging write: the stop gives up when its 3-second timer fires
  h.drive.write = () => new Promise(() => {});
  meter.countAttempt(0, 'ok');
  let done = false;
  const p = h.stops[0]().then(() => { done = true; });
  await tick();
  assert.equal(done, false);
  const stopTimer = h.timers.filter((x) => x.live && x.ms === 3000).pop();
  assert.ok(stopTimer, 'a 3-second limit');
  stopTimer.fn();
  await p;
  assert.equal(done, true);
});

test('COUNT: a write that landed but whose answer was lost (a timeout) is not added twice; one that did not land is added at the next save', async (t) => {
  const h = setup(t);
  const L = 'job a.b @1 * * * *';
  const count = (n) => { for (let i = 0; i < n; i++) meter._als.run({ label: L }, () => meter.countAttempt(0, 'ok')); };
  count(1);
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11'][L].ok, 1);
  const realWrite = h.drive.write;
  const timeout = () => Object.assign(new Error(`timeout of 60000ms exceeded ${F.SECRET}`), { code: 'ECONNABORTED' });
  // it lands, then the answer is lost
  h.drive.write = async (data, etag) => { await realWrite(data, etag); throw timeout(); };
  count(2);
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11'][L].ok, 3, 'it landed');
  assert.match(h.logs.join('\n'), /counts not saved \(ECONNABORTED\)/);
  assert.ok(!h.logs.join('\n').includes('made-up-token'));
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', L).total, 3, 'shown once while it is not known');
  h.drive.write = realWrite;
  count(1);
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11'][L].ok, 4, 'not added twice');
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', L).total, 4);
  // it does not land (the answer is lost before it is written)
  h.drive.write = async () => { throw timeout(); };
  count(2);
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11'][L].ok, 4);
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', L).total, 6);
  // …and the read fails at the next try: still kept aside, nothing lost
  h.drive.write = realWrite;
  h.drive.failRead = () => Object.assign(new Error('x'), { code: 'ETIMEDOUT' });
  count(1);
  await meter.save();
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', L).total, 7);
  h.drive.failRead = null;
  await meter.save();
  assert.equal(h.drive.file.data.days['2026-12-11'][L].ok, 7, 'added once it is known it did not land');
  assert.equal(rowOf(meter.snapshot(), '2026-12-11', L).total, 7);
  // the span ends differ from save to save even when the clock stands still
  const tos = new Set();
  for (let i = 0; i < 3; i++) { await meter.save(); tos.add(h.drive.file.data.runs.find((r) => r.id === 'aaaaaaa1').to); }
  assert.equal(tos.size, 3);
});

test('COUNT: the server\'s SIGTERM handler (the questionnaire flush, which ends the process at once) saves the counts after its flush — its own Monday writes included; the meter\'s hook stands down', async (t) => {
  const h = setup(t);
  const svc = require('../src/services/htmlQuestionnaireService');
  const realWrite = svc.writeProgressToMonday;
  svc._resetProgressSync();
  t.after(() => { svc.writeProgressToMonday = realWrite; svc._resetProgressSync(); });
  // the flush's write is a Monday call
  svc.writeProgressToMonday = async () => { meter._als.run({ label: 'POST /q/:token/save' }, () => meter.countAttempt(0, 'ok')); };
  meter.shareStop();
  meter.start();
  await tick();
  meter.countAttempt(0, 'daily-limit');
  assert.equal(h.stops.length, 1);
  assert.equal(h.stops[0](), null, 'the meter\'s own hook does nothing');
  assert.equal(h.drive.writes, 0);
  await svc.syncProgressToMonday({ itemId: '9901', caseRef: 'Z', pct: 10 });   // a coalesced write waiting
  const n = await svc._shutdownFlush();
  assert.equal(n, 1);
  // saved before the handler's process.exit — with the flush's own write in it
  assert.equal(h.drive.writes, 1);
  assert.deepEqual(h.drive.file.data.days['2026-12-11'], { other: { 'daily-limit': 1 }, 'POST /q/:token/save': { ok: 1 } });
  // a save that hangs: given up after 3 s (the handler's own 4 s still bounds both)
  h.drive.write = () => new Promise(() => {});
  meter.countAttempt(0, 'ok');
  let done = false;
  const p = svc._shutdownFlush().then((v) => { done = v; });
  await tick();
  assert.equal(done, false);
  h.timers.filter((x) => x.live && x.ms === 3000).pop().fn();
  await p;
  assert.equal(done, 0);
  // the wiring: only when running as the server, before its handler; the handler uses the shared path
  const src = read('src/services/htmlQuestionnaireService.js');
  assert.match(src, /if \(require\.main && [^\n]*server[^\n]*\) \{\n  require\('\.\/mondayCallMeter'\)\.shareStop\(\);\n  process\.once\('SIGTERM', async \(\) => \{\n    const n = await _shutdownFlush\(\);\n    console\.log\(`\[HtmlQ\] SIGTERM — progress sync flush: \$\{n === 'timeout' \? 'timed out' : `\$\{n\} write\(s\)`\}`\);\n    process\.exit\(0\);/);
  assert.match(src, /return Promise\.race\(\[flushProgressSync\(\)\.then\(meterSaved\), new Promise\(\(r\) => setTimeout\(r, 4000, 'timeout'\)\)\]\);/);
});

test('OFF: the server\'s SIGTERM flush answers as before — the meter part touches nothing', async (t) => {
  meter._reset();
  const saved = { ...meter.io };
  const prev = process.env.MONDAY_CALL_METER;
  delete process.env.MONDAY_CALL_METER;
  const svc = require('../src/services/htmlQuestionnaireService');
  const realWrite = svc.writeProgressToMonday;
  const calls = [];
  for (const k of Object.keys(meter.io)) meter.io[k] = () => { throw new Error(`io.${k} used while off`); };
  t.after(() => { Object.assign(meter.io, saved); meter._reset(); svc.writeProgressToMonday = realWrite; svc._resetProgressSync(); if (prev === undefined) delete process.env.MONDAY_CALL_METER; else process.env.MONDAY_CALL_METER = prev; });
  svc._resetProgressSync();
  svc.writeProgressToMonday = async (p) => { calls.push(p.itemId); };
  meter.shareStop();
  meter.start();
  await svc.syncProgressToMonday({ itemId: '9902', caseRef: 'Z', pct: 10 });
  await svc.syncProgressToMonday({ itemId: '9903', caseRef: 'Y', pct: 20 });
  assert.equal(await svc._shutdownFlush(), 2);
  assert.deepEqual(calls.sort(), ['9902', '9903']);
  assert.equal(await svc._shutdownFlush(), 0);
  await meter.saveOnStop();
  Object.assign(meter.io, saved);
  assert.equal(meter.snapshot().days.length, 0, 'nothing counted');
});

test('the real stop hook: registered only through start() with the switch on; it never ends a process another SIGTERM handler owns', () => {
  const src = read('src/services/mondayCallMeter.js');
  assert.match(src, /process\.on\('SIGTERM', h\)/);
  assert.match(src, /process\.removeListener\('SIGTERM', h\);\s*if \(process\.listenerCount\('SIGTERM'\) === 0\) process\.kill\(process\.pid, 'SIGTERM'\);/);
  assert.equal((src.match(/process\.(on|once)\(/g) || []).length, 1, 'one place only');
  assert.match(src, /function start\(\) \{\s*if \(!isCounting\(\) \|\| _started\) return;/);
});

test('COUNT: the meter\'s own file calls are not Monday calls and cannot be counted (they go through the OneDrive helper, never mondayApi)', async (t) => {
  const src = read('src/services/mondayCallMeter.js');
  assert.ok(!/require\(['"]\.\/mondayApi['"]\)/.test(src), 'the meter never loads the Monday caller');
  assert.match(src, /read: \(\) => require\('\.\/oneDriveService'\)\.readJsonFile\(FILE_PATH\)/);
  assert.match(src, /write: \(data, etag\) => require\('\.\/oneDriveService'\)\.writeJsonFile\(FILE_PATH, data, \{ etag \}\)/);
  assert.equal(meter.FILE_PATH, 'TDOT System/monday-call-meter.json');
  const h = setup(t);
  meter.countAttempt(0, 'ok');
  await meter.save();
  await meter.save();
  assert.equal(meter.snapshot().days[0].total, 1, 'saving counted nothing');
  assert.ok(h.drive.writes >= 2);
});

// ─── The wiring ────────────────────────────────────────────────────────────

test('wiring: one counted line in query() (after the send and in the catch), the scheduler\'s two wrappers, one middleware and start() in server.js', () => {
  const apiSrc = read('src/services/mondayApi.js');
  assert.match(apiSrc, /if \(metered\) \{ counted = true; callMeter\.countAttempt\(attempt, callMeter\.outcomeOfData\(response\.data\)\); \}/);
  assert.match(apiSrc, /if \(metered && !counted\) callMeter\.countAttempt\(attempt, callMeter\.outcomeOfError\(err\)\);/);
  const sched = read('src/services/scheduler.js');
  assert.match(sched, /const cron = \{ schedule: \(expr, fn, opts\) => nodeCron\.schedule\(expr, \(\.\.\.a\) => runInBackground\(\(\) => fn\(\.\.\.a\)\), opts\) \};/, 'the pinned wrapper line is unchanged');
  // the System page's last-run record (2026-12-22) sits OUTSIDE the meter's wrapper: the meter still wraps every job
  assert.match(sched, /cron\.schedule = \(expr, fn, opts\) => scheduleJob\(expr, jobRuns\.track\(callMeter\.jobFn\(fn, expr\), \(\) => callMeter\.jobLabel\(fn, expr\)\.replace\(\/\^job \/, ''\)\), opts\);/);
  assert.match(sched, /const bootDelay = \(fn, ms\) => setTimeout\(\(\) => runInBackground\(callMeter\.jobFn\(fn\)\), ms\);/);
  const server = read('src/server.js');
  assert.match(server, /app\.use\(cookieParser\(\)\);\n(\/\/.*\n)+app\.use\(require\('\.\/services\/mondayCallMeter'\)\.middleware\);/);
  assert.match(server, /startScheduler\(\);\n  require\('\.\/services\/mondayCallMeter'\)\.start\(\);/);
});
