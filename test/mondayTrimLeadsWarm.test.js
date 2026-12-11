'use strict';

// Switch MONDAY_TRIM_LEADS_WARM (ops-admin plan v2, Faran 2026-12-11 "go with A"): the Leads warm-up trim.
//   off (unset / anything but "on") — the very same reads, timing and logs as before (c24004a).
//   on  — a read of the shared Lead Board copy made INSIDE a scheduler job (runInBackground) is a job read:
//         it does not count as someone looking (no _lastViewAt), so warm() stops re-reading every 3 minutes
//         all night; the job is handed data at most TTL_MS old (it waits for a read when the copy is older or
//         behind an own write; behind a job's write only, the copy at once with a re-read behind it, as today;
//         a failed read hands the copy as it is, as a view gets it). People's views: as before.
// Everything runs on a fake clock against a fake board read through the module's own seam (io.fetchLeads).

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const snap   = require('../src/services/leadSnapshot');

const SRC_PATH = require.resolve('../src/services/leadSnapshot');
const MIN = 60 * 1000, HOUR = 60 * MIN;
const tick = () => new Promise((r) => setImmediate(r));
const L = (id, extra) => ({ id: String(id), name: `Lead ${id}`, fullName: `Lead ${id}`, ...(extra || {}) });
const ids = (leads) => leads.map((l) => l.id);

function withSwitch(value, fn) {
  const saved = process.env.MONDAY_TRIM_LEADS_WARM;
  if (value === undefined) delete process.env.MONDAY_TRIM_LEADS_WARM; else process.env.MONDAY_TRIM_LEADS_WARM = value;
  const restore = () => { if (saved === undefined) delete process.env.MONDAY_TRIM_LEADS_WARM; else process.env.MONDAY_TRIM_LEADS_WARM = saved; };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}

/**
 * The unchanged code path (c24004a): this very file with the ONE dispatch line taken out, loaded as a module
 * of its own (its own copy, its own clock). With that line gone getLeadSnapshot is the one of c24004a.
 */
const DISPATCH = '  if (warmTrimOn() && _background.getStore()) return _jobRead({ fresh });\n';
function baselineModule() {
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(src.split(DISPATCH).length - 1, 1, 'the dispatch line is there, once');
  const m = new Module(SRC_PATH, module);
  m.filename = SRC_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  m._compile(src.replace(DISPATCH, ''), SRC_PATH);
  return m.exports;
}

/** A fake board on module S: reads land on the next turn (or when released, `manual`), on a fake clock. */
function fakeBoard(S, { manual = false } = {}) {
  const b = { now: Date.UTC(2026, 11, 10, 0, 0, 0), reads: [], rows: [L(1)], pending: [], fail: false, landedAt: new WeakMap() };
  const saved = { now: S.io.now, fetchLeads: S.io.fetchLeads };
  S.io.now = () => b.now;
  S.io.fetchLeads = () => {
    b.reads.push(b.now);
    const fail = b.fail;
    return new Promise((res, rej) => {
      const land = () => {
        if (fail) return rej(new Error('Monday said no'));
        const rows = b.rows.map((r) => ({ ...r }));
        b.landedAt.set(rows, b.now);
        res(rows);
      };
      if (manual) b.pending.push(land); else setImmediate(land);
    });
  };
  b.release = async () => { while (b.pending.length) b.pending.shift()(); await tick(); await tick(); };
  b.done = () => { S.io.now = saved.now; S.io.fetchLeads = saved.fetchLeads; S._reset(); };
  return b;
}

/** Console lines while fn runs (log + warn), in order. */
async function capture(fn) {
  const lines = [], orig = { log: console.log, warn: console.warn };
  console.log = (...a) => lines.push(['log', a.join(' ')]);
  console.warn = (...a) => lines.push(['warn', a.join(' ')]);
  try { await fn(); } finally { console.log = orig.log; console.warn = orig.warn; }
  return lines;
}

/**
 * The real job schedule (src/services/scheduler.js), registration order, each as a scheduler job
 * (runInBackground) reading the copy the way the real job does:
 *   warm                 every 3 minutes       leadSnapshot.warm()
 *   Not Wanted sweep      3,18,33,48 * * * *    blacklistService.sweep → leads()
 *   booking reminders     19 * * * *            bookingRemindersService.runOnce → getLeadSnapshot()
 *   Otter reader          :01, :11, … :51       (OTTER_READER=on only) getConsultationsBoard → getLeadSnapshot() + getLeadSnapshot()
 *   consultation copy     46 * * * *            consultCopyService.sweep → leads()
 *   needs attention       0 * * * * (07:00 Toronto = 12:00 UTC in December)  needsAttentionService.refresh → leads()
 */
function jobsAt(minuteOfDay, { otter = false } = {}) {
  const h = Math.floor(minuteOfDay / 60), m = minuteOfDay % 60, out = [];
  if (m % 3 === 0) out.push('warm');
  if ([3, 18, 33, 48].includes(m)) out.push('notWantedSweep');
  if (m === 19) out.push('bookingReminders');
  if (otter && m % 10 === 1) out.push('otter');
  if (m === 46) out.push('consultCopy');
  if (m === 0 && h === 12) out.push('needsAttention');
  return out;
}

/**
 * 24 h of ticks, one minute at a time, plus people's views (`views(minuteOfDay)` → how many views that
 * minute, made outside any job like a request). Returns every read, every hand-over (job, minute, age) and the logs.
 */
async function simulate(S, { views = () => 0, otter = false, hours = 24, failMinutes = new Set() } = {}) {
  const b = fakeBoard(S);
  const handed = [], served = [];
  const ageOf = (leads) => b.now - b.landedAt.get(leads);
  const job = {
    warm: () => S.warm(),
    notWantedSweep: async () => { const l = await S.leads(); handed.push({ job: 'notWantedSweep', t: b.now, age: ageOf(l) }); },
    bookingReminders: async () => { const s = await S.getLeadSnapshot(); handed.push({ job: 'bookingReminders', t: b.now, age: ageOf(s.leads), stale: !!s.stale }); },
    otter: async () => {
      const [a, c] = await Promise.all([S.getLeadSnapshot(), S.getLeadSnapshot()]);
      handed.push({ job: 'otter', t: b.now, age: Math.max(ageOf(a.leads), ageOf(c.leads)), stale: !!(a.stale || c.stale) });
    },
    consultCopy: async () => { const l = await S.leads(); handed.push({ job: 'consultCopy', t: b.now, age: ageOf(l) }); },
    needsAttention: async () => { const l = await S.leads(); handed.push({ job: 'needsAttention', t: b.now, age: ageOf(l), oldCopyAt: S.servedStale(l) }); },
  };
  const start = b.now;
  let logs;
  try {
    logs = await capture(async () => {
      // Boot: the warm-up 5 s after start (bootDelay → runInBackground).
      b.now = start + 5000;
      await S.runInBackground(() => S.warm());
      for (let i = 0; i < hours * 60; i++) {
        b.now = start + i * MIN;
        b.fail = failMinutes.has(i);
        const running = [];
        for (const name of jobsAt(i, { otter })) running.push(S.runInBackground(() => job[name]()).catch(() => {}));
        for (let v = 0; v < views(i); v++) running.push(S.leads().then((l) => served.push({ t: b.now, age: ageOf(l) })).catch(() => {}));
        await Promise.all(running);
        for (let k = 0; k < 4 && S._state().inFlight; k++) await tick();   // reads started behind a served copy
        await tick(); await tick();
        assert.equal(S._state().inFlight, false, `minute ${i}: every read landed within its minute`);
      }
    });
  } finally { b.done(); }
  return { reads: b.reads.map((t) => t - start), handed: handed.map((h) => ({ ...h, t: h.t - start })), served: served.map((s) => ({ ...s, t: s.t - start })), logs };
}

const readsInHour = (reads, h) => reads.filter((t) => t >= h * HOUR && t < (h + 1) * HOUR).length;
const NIGHT = [3, 4, 5, 6, 7, 8, 9, 10];   // UTC hours with nobody looking in the simulated day below (22:00-05:59 Toronto)
const DAY_VIEWS = (i) => { const h = Math.floor(i / 60); return (h >= 13 && h < 23 && i % 5 === 2) ? 1 : 0; };   // someone opens a list every 5 min, 08:00-18:00 Toronto

/* ── the switch ─────────────────────────────────────────────────────────── */

test('the switch reads "on" only (any case, spaces); unset, off and anything else are off', () => {
  for (const v of ['on', 'ON', ' On ']) withSwitch(v, () => assert.equal(snap.warmTrimOn(), true, v));
  for (const v of ['', 'off', 'yes', 'true', '1', 'count']) withSwitch(v, () => assert.equal(snap.warmTrimOn(), false, v));
  withSwitch(undefined, () => assert.equal(snap.warmTrimOn(), false));
});

test('the suite runs with the switch forced off, and the switch is listed with the others', () => {
  assert.equal(process.env.MONDAY_TRIM_LEADS_WARM, '');
  assert.match(fs.readFileSync(require.resolve('../config/features.js'), 'utf8'), /MONDAY_TRIM_LEADS_WARM = off \| on/);
});

/* ── off = c24004a, byte for byte ───────────────────────────────────────── */

test('off: 24 simulated hours of the real job schedule (+ people looking by day) read, hand over and log exactly as the unchanged code', async () => {
  const base = baselineModule();
  for (const otter of [false, true]) {
    for (const value of [undefined, '', 'off', 'yes']) {
      const now = await withSwitch(value, () => simulate(snap, { views: DAY_VIEWS, otter }));
      const was = await simulate(base, { views: DAY_VIEWS, otter });
      assert.deepEqual(now.reads, was.reads, `same reads at the same moments (switch ${JSON.stringify(value)}, otter ${otter})`);
      assert.deepEqual(now.handed, was.handed, 'every job handed the same copy');
      assert.deepEqual(now.served, was.served, 'every person served the same copy');
      assert.deepEqual(now.logs, was.logs, 'the same log lines');
    }
  }
});

test('off: a job read still counts as a view and is served an aged copy at once (today)', async () => {
  const b = fakeBoard(snap);
  try {
    await snap.leads();                                    // a copy
    b.now += snap.TTL_MS + MIN; const t = b.now;
    const got = await snap.runInBackground(() => snap.getLeadSnapshot());
    assert.equal(got.ageMs, snap.TTL_MS + MIN, 'the aged copy, at once');
    assert.equal(snap._state().lastViewAt, t, 'counted as a view');
    assert.equal(b.reads.length, 2, 'a read behind it');
  } finally { b.done(); }
});

/* ── on: (1) the quiet night ────────────────────────────────────────────── */

test('on (1): a quiet night — warm stops re-reading between job runs: about 4 reads an idle hour instead of 20', () => withSwitch('on', async () => {
  const off = await withSwitch('off', () => simulate(snap, { views: DAY_VIEWS }));
  const on = await simulate(snap, { views: DAY_VIEWS });
  const offIdle = NIGHT.map((h) => readsInHour(off.reads, h));
  const onIdle = NIGHT.map((h) => readsInHour(on.reads, h));
  assert.deepEqual(offIdle, NIGHT.map(() => 20), 'today: every 3-minute tick re-reads, all night');
  for (const n of onIdle) assert.ok(n >= 3 && n <= 5, `on: ${n} reads in an idle hour`);
  assert.equal(onIdle.reduce((a, n) => a + n, 0), 4 * NIGHT.length, 'on: 4 reads an idle hour');
  // Every night read happens on a minute a job ran (the 15-minute sweep, the hourly copy refresh) — none from warm alone between them.
  const jobMinutes = new Set([3, 18, 33, 46]);
  for (const t of on.reads.filter((t) => NIGHT.includes(Math.floor(t / HOUR)))) assert.ok(jobMinutes.has(Math.floor(t / MIN) % 60), `read at minute ${Math.floor(t / MIN) % 60}`);
  // While people look, the lists are kept warm as today: every 3-minute tick re-reads.
  for (const h of [14, 15, 16, 17, 18, 19, 20, 21]) assert.equal(readsInHour(on.reads, h), 20, `hour ${h}: in use, kept warm`);
  // The whole day: what it saves (pages per read × this).
  assert.ok(off.reads.length - on.reads.length >= 16 * NIGHT.length, `${off.reads.length} reads off, ${on.reads.length} on`);
}));

test('on (1): with the Otter reader on as well, jobs still never keep warm going on their own', () => withSwitch('on', async () => {
  const off = await withSwitch('off', () => simulate(snap, { otter: true }));
  const on = await simulate(snap, { otter: true });
  for (const h of NIGHT) {
    assert.equal(readsInHour(off.reads, h), 20);
    assert.ok(readsInHour(on.reads, h) < 20, `hour ${h}: ${readsInHour(on.reads, h)} reads`);
  }
  for (const x of on.handed) assert.ok(x.age <= snap.TTL_MS, `${x.job} at ${x.t / MIN} min handed a copy ${x.age / 1000} s old`);
}));

/* ── on: (2) every job's data at least as fresh as today ───────────────── */

test('on (2): in every simulated run each job is handed data no older than 3 minutes — and never older than today', () => withSwitch('on', async () => {
  for (const otter of [false, true]) {
    for (const views of [() => 0, DAY_VIEWS, (i) => (i % 7 === 4 ? 2 : 0)]) {
      const off = await withSwitch('off', () => simulate(snap, { views, otter }));
      const on = await simulate(snap, { views, otter });
      assert.equal(on.handed.length, off.handed.length, 'every job ran');
      on.handed.forEach((x, i) => {
        assert.ok(x.age <= snap.TTL_MS, `${x.job} at minute ${x.t / MIN}: ${x.age / 1000} s old`);
        assert.equal(x.job, off.handed[i].job);
        assert.ok(x.age <= off.handed[i].age, `${x.job} at minute ${x.t / MIN}: ${x.age / 1000} s on vs ${off.handed[i].age / 1000} s today`);
        assert.ok(!x.stale && !x.oldCopyAt);
      });
    }
  }
}));

test('on (2): an aged copy — the job WAITS for a read, then gets the new rows', () => withSwitch('on', async () => {
  const b = fakeBoard(snap, { manual: true });
  try {
    const first = snap.leads(); await b.release(); await first;
    b.now += snap.TTL_MS + 1;
    b.rows = [L(1), L(2)];
    let got = null;
    const job = snap.runInBackground(() => snap.leads()).then((l) => { got = l; });
    await tick();
    assert.equal(got, null, 'waits — the 3-minute-old copy is not handed over');
    assert.equal(b.reads.length, 2);
    await b.release(); await job;
    assert.deepEqual(ids(got), ['1', '2']);
    // A copy within 3 minutes: handed over at once, no read.
    b.now += snap.TTL_MS;
    const again = await snap.runInBackground(() => snap.getLeadSnapshot());
    assert.equal(again.ageMs, snap.TTL_MS);
    assert.equal(b.reads.length, 2);
    // No copy at all: it reads (as today).
    snap._reset(); b.rows = [L(5)];
    const cold = snap.runInBackground(() => snap.leads());
    await tick(); await b.release();
    assert.deepEqual(ids(await cold), ['5']);
    assert.equal(b.reads.length, 3);
  } finally { b.done(); }
}));

/* ── on: (3) a failed read ─────────────────────────────────────────────── */

test('on (3): a failed fresh read hands the job the copy as it is, flagged stale, as a view gets it today; no copy → the error', () => withSwitch('on', async () => {
  const b = fakeBoard(snap);
  try {
    const first = await snap.leads();
    const at = b.now;
    b.now += 10 * MIN; b.fail = true;
    let got;
    const lines = await capture(async () => { got = await snap.runInBackground(() => snap.getLeadSnapshot()); });
    assert.equal(got.leads, first, 'the copy as it is');
    assert.equal(got.stale, true);
    assert.equal(got.ageMs, 10 * MIN);
    assert.equal(snap.servedStale(got.leads), at, 'the needs-attention check can say it is an older copy');
    assert.deepEqual(lines, [['warn', '[LeadSnapshot] refresh failed, serving the copy from 600 s ago: Monday said no']], "today's warning, word for word");
    // Today's code, a view that has to wait (after an own write) and whose read fails: the same answer and the same line.
    const base = baselineModule(); const bb = fakeBoard(base);
    try {
      const f2 = await base.leads(); bb.now += 10 * MIN; bb.fail = true; base.invalidate();
      let v; const l2 = await capture(async () => { v = await base.getLeadSnapshot(); });
      assert.deepEqual({ ...v, leads: null }, { ...got, leads: null });
      assert.equal(v.leads, f2);
      assert.deepEqual(l2, lines);
    } finally { bb.done(); }
    // No copy: the error.
    snap._reset();
    await assert.rejects(() => snap.runInBackground(() => snap.leads()), /Monday said no/);
  } finally { b.done(); }
}));

/* ── on: (4) people's views ────────────────────────────────────────────── */

test("on (4): people's views stamp and keep today's rules, step for step the same as the unchanged code", () => withSwitch('on', async () => {
  // One script of requests (outside any job), run on this module (on) and on the unchanged code.
  async function script(S) {
    const b = fakeBoard(S, { manual: true }), out = [];
    try {
      const rec = async (label, p) => { await tick(); out.push([label, b.reads.length, S._state().lastViewAt]); await b.release(); const r = await p; out.push([label, ids(r.leads || r), r.ageMs, !!r.stale]); };
      await rec('cold', S.getLeadSnapshot());
      b.now += MIN; await rec('young', S.getLeadSnapshot());
      b.now += snap.TTL_MS; b.rows = [L(1), L(2)]; await rec('aged: served at once, read behind', S.getLeadSnapshot());
      b.now += MIN; await rec('after it', S.getLeadSnapshot());
      b.rows = [L(3)]; S.invalidate(); await rec('own write: waits', S.getLeadSnapshot());
      b.now += 5 * MIN; out.push(['peek', ids(S.peek().leads), S._state().lastViewAt, b.reads.length]); await b.release();
      b.now += 25 * MIN; b.rows = [L(4)]; await rec('past HARD_MAX: waits', S.getLeadSnapshot());
      b.now += 10 * 1000; await rec('Refresh button', S.getLeadSnapshot({ fresh: true }));
      const idx = await (async () => { const p = S.contactIndex(); await tick(); await b.release(); return p; })();
      out.push(['search', idx.index.length, S._state().lastViewAt]);
      b.now += 2 * MIN; S.runInBackground(() => S.invalidate()); await rec('after a job write: served at once', S.getLeadSnapshot());
    } finally { b.done(); }
    return out;
  }
  const on = await script(snap);
  const was = await script(baselineModule());
  assert.deepEqual(on, was);
  const aged = on.filter((r) => r[0] === 'aged: served at once, read behind');
  assert.deepEqual(aged[1], ['aged: served at once, read behind', ['1'], snap.TTL_MS + MIN, false], 'the aged copy at once (the read runs behind it)');
}));

test('on (4): a view stamps the copy as looked at — and warm then keeps it warm as today', () => withSwitch('on', async () => {
  const b = fakeBoard(snap);
  try {
    await snap.runInBackground(() => snap.leads());          // a job: the first copy
    assert.equal(snap._state().lastViewAt, 0, 'a job is not a view');
    b.now += 3 * MIN; await snap.warm(); assert.equal(b.reads.length, 1, 'nobody looked: warm does not read');
    const t = b.now; await snap.leads();
    assert.equal(snap._state().lastViewAt, t, 'a person looked');
    b.now += 3 * MIN; await snap.warm(); await tick();
    assert.equal(b.reads.length, 2, 'warm keeps it warm while in use');
    snap.peek(); assert.equal(snap._state().lastViewAt, b.now, 'peek counts as a view, as today');
  } finally { b.done(); }
}));

/* ── on: (5) writes ────────────────────────────────────────────────────── */

test("on (5): after a job's write a job read is handed what today hands it — the copy at once (under 3 min), re-read behind it; the next read has the change", () => withSwitch('on', async () => {
  // The same script on this module (on) and on the unchanged code: same hand-overs, same reads.
  async function script(S) {
    const b = fakeBoard(S, { manual: true }), out = [];
    try {
      const first = S.leads(); await b.release(); await first;
      b.now += MIN; b.rows = [L(1), L(8)];
      // e.g. the payment reconciler confirms a slot (a lead write) and then reads the copy for the same-time check
      let got = null;
      const job = S.runInBackground(async () => { S.invalidate(); return S.leads(); }).then((l) => { got = l; });
      await tick(); await tick();
      out.push(['job after its own write', got && ids(got), b.reads.length]);
      await b.release(); await job;
      out.push(['next job read', ids(await S.runInBackground(() => S.leads())), b.reads.length]);
      // A person's view after a job's write: as today — the copy at once, the read behind it (one read).
      b.rows = [L(9)];
      await S.runInBackground(async () => { S.invalidate(); });
      out.push(['view', ids(await S.leads()), b.reads.length]);
      await b.release();
      out.push(['job then', ids(await S.runInBackground(() => S.leads())), b.reads.length]);
    } finally { b.done(); }
    return out;
  }
  const on = await script(snap);
  const was = await script(baselineModule());
  assert.deepEqual(on, was);
  assert.deepEqual(on, [
    ['job after its own write', ['1'], 2],   // at once, not held up by a whole-board read; the re-read runs behind it
    ['next job read', ['1', '8'], 2],         // the change, no other read
    ['view', ['1', '8'], 3],
    ['job then', ['9'], 3],
  ]);
}));

test("on (5): a staff member's own write (outside any job) makes a job read wait for a read begun after it, even with a young copy", () => withSwitch('on', async () => {
  async function script(S, inJob) {
    const b = fakeBoard(S, { manual: true }), out = [];
    try {
      const first = S.leads(); await b.release(); await first;
      b.now += MIN;                                          // the copy is still under TTL_MS
      b.rows = [L(5)]; S.invalidate();                       // a person's write, outside any job
      let got = null;
      const p = (inJob ? S.runInBackground(() => S.leads()) : S.leads()).then((l) => { got = l; });
      await tick();
      out.push(['before the read lands', got, b.reads.length]);
      await b.release(); await p;
      out.push(['after', ids(got), b.reads.length]);
    } finally { b.done(); }
    return out;
  }
  const on = await script(snap, true);
  assert.deepEqual(on, [['before the read lands', null, 2], ['after', ['5'], 2]], 'waits; never the pre-write copy');
  // Today that job read is a view and must wait the same way: the same rows, the same reads.
  assert.deepEqual(on, await script(baselineModule(), true));
}));

test("on (5): a staff member's own write makes a job read wait too, and a read begun before the write is never enough", () => withSwitch('on', async () => {
  const b = fakeBoard(snap, { manual: true });
  try {
    const first = snap.leads(); await b.release(); await first;
    b.now += snap.TTL_MS + 1;
    await snap.leads();                                      // a view: a read starts behind the aged copy (OLD rows)
    assert.equal(b.reads.length, 2);
    b.rows = [L(6)]; snap.invalidate();                      // own write while it runs
    const job = snap.runInBackground(() => snap.leads());
    await b.release(); await tick(); await b.release();
    assert.deepEqual(ids(await job), ['6']);
    assert.equal(b.reads.length, 3);
    // and the warm tick after a job write re-reads as today (copy behind the change → a fresh read)
    b.rows = [L(7)]; await snap.leads();
    await snap.runInBackground(async () => { snap.invalidate(); });
    const w = snap.warm(); await tick(); await b.release(); await w;
    assert.deepEqual(ids(await snap.runInBackground(() => snap.leads())), ['7']);
  } finally { b.done(); }
}));

/* ── on: (6) one read for everyone ─────────────────────────────────────── */

test('on (6): a job and a person reading at the same moment share ONE read (either order); two jobs too', () => withSwitch('on', async () => {
  for (const order of ['person first', 'job first', 'two jobs']) {
    const b = fakeBoard(snap, { manual: true });
    try {
      const first = snap.leads(); await b.release(); await first;
      b.now += snap.TTL_MS + MIN; b.rows = [L(1), L(2)];
      const a = order === 'person first' ? snap.leads() : snap.runInBackground(() => snap.leads());
      const c = order === 'two jobs' || order === 'person first' ? snap.runInBackground(() => snap.leads()) : snap.leads();
      await tick();
      assert.equal(b.reads.length, 2, `${order}: one read`);
      await b.release();
      const [ra, rc] = await Promise.all([a, c]);
      if (order === 'person first') { assert.deepEqual(ids(ra), ['1'], 'the person: the copy at once, as today'); assert.deepEqual(ids(rc), ['1', '2']); }
      if (order === 'job first') { assert.deepEqual(ids(ra), ['1', '2']); assert.deepEqual(ids(rc), ['1'], 'the person: the copy at once, as today'); }
      if (order === 'two jobs') { assert.deepEqual(ids(ra), ['1', '2']); assert.equal(ra, rc, 'the very same read'); }
      assert.equal(b.reads.length, 2);
    } finally { b.done(); }
  }
  // No copy yet: a job and a person both wait on one read.
  const b = fakeBoard(snap, { manual: true });
  try {
    const a = snap.runInBackground(() => snap.leads()), c = snap.leads();
    await tick(); assert.equal(b.reads.length, 1); await b.release();
    assert.equal(await a, await c);
  } finally { b.done(); }
}));

test('on: the Refresh rule (fresh: true) inside a job is kept — only the view mark goes', () => withSwitch('on', async () => {
  {
    const b = fakeBoard(snap, { manual: true });
    try {
      const first = snap.leads(); await b.release(); await first;
      const viewed = snap._state().lastViewAt;
      b.now += MIN; b.rows = [L(2)];
      const r = snap.runInBackground(() => snap.getLeadSnapshot({ fresh: true }));
      await tick(); assert.equal(b.reads.length, 2, 'a fresh read even though the copy is 1 minute old');
      await b.release();
      assert.deepEqual(ids((await r).leads), ['2']);
      assert.equal(snap._state().lastViewAt, viewed, 'not a view');
    } finally { b.done(); }
  }
  // A read in flight that began more than JOIN_MS ago is NOT enough for the Refresh rule: a newer read is waited for
  // (the weekly report email must never get data begun over 30 s before it asked) — the same as the unchanged code.
  async function script(S, inJob) {
    const b = fakeBoard(S, { manual: true }), out = [];
    try {
      const first = S.leads(); await b.release(); await first;
      b.now += S.TTL_MS + MIN; b.rows = [L(3)];
      await S.leads();                                       // a view: the aged copy at once, a read starts behind it
      out.push(['read behind', b.reads.length]);
      const viewed = S._state().lastViewAt;
      b.now += S.JOIN_MS + 1000; b.rows = [L(4)];
      let got = null;
      const call = () => S.getLeadSnapshot({ fresh: true });
      const r = (inJob ? S.runInBackground(call) : call()).then((v) => { got = v; });
      await tick();
      out.push(['waiting on the old read', got, b.reads.length]);
      while (b.pending.length) b.pending.shift()();          // only the old read lands
      for (let i = 0; i < 6; i++) await tick();
      out.push(['old read landed', got, b.reads.length]);
      await b.release(); await r;
      out.push(['handed', ids(got.leads), b.reads.length]);
      out.push(['view mark', S._state().lastViewAt === viewed]);
    } finally { b.done(); }
    return out;
  }
  const on = await script(snap, true);
  assert.deepEqual(on, [
    ['read behind', 2],
    ['waiting on the old read', null, 2],
    ['old read landed', null, 3],                            // a new read was started
    ['handed', ['4'], 3],                                    // the rows of that newer read
    ['view mark', true],                                     // not a view
  ]);
  const was = await script(baselineModule(), true);
  assert.deepEqual(was.slice(0, 4), on.slice(0, 4), 'the same reads and rows as the unchanged code');
}));

/* ── on: (7) the real jobs — a view only from a person's request ────────── */

/** Runs fn as the scheduler does (job) and as a request does (route); → whether each stamped a view. */
async function stampedFrom(fn) {
  const out = {};
  for (const [where, run] of [['job', (f) => snap.runInBackground(f)], ['route', (f) => f()]]) {
    const b = fakeBoard(snap);
    try {
      await snap.runInBackground(() => snap.leads());       // a copy, made by a job: no view yet
      assert.equal(snap._state().lastViewAt, 0);
      b.now += 30 * 1000;
      await run(fn);
      out[where] = snap._state().lastViewAt;
    } finally { b.done(); }
  }
  return out;
}

test('on (7): each job that reads the copy is a view only when a person runs it (Not Wanted sweep, consultation copy, booking reminders, needs attention, Otter reader)', () => withSwitch('on', async () => {
  const t = Date.UTC(2026, 11, 10, 0, 0, 30);
  // The Not Wanted sweep (scheduler only): discovery through leads(); no Not Wanted lead → nothing else is read.
  const blacklist = require('../src/services/blacklistService');
  assert.equal(blacklist.enabled(), true, 'the Not Wanted list is set up (src/data/blacklistBoard.json), so the sweep runs');
  assert.deepEqual(await stampedFrom(() => blacklist.sweep()), { job: 0, route: t }, 'Not Wanted sweep');
  // The consultation copy (scheduler only): its seam to the copy.
  const cc = require('../src/services/consultCopyService');
  assert.deepEqual(await stampedFrom(() => cc.io.leads()), { job: 0, route: t }, 'consultation copy');
  // The booking reminders: the hourly job, and the admin "preview" / "run now" routes (server.js) — the real runOnce.
  const br = require('../src/services/bookingRemindersService');
  assert.deepEqual(await stampedFrom(() => br.runOnce({ dryRun: true })), { job: 0, route: t }, 'booking reminders (runOnce)');
  assert.deepEqual(await stampedFrom(() => br.io.snapshot()), { job: 0, route: t }, 'booking reminders (seam)');
  // The needs-attention check: the 07:00 job, and "Check now" / the first view of the Summary page (routes).
  const na = require('../src/services/needsAttentionService');
  assert.deepEqual(await stampedFrom(() => na.io.leads()), { job: 0, route: t }, 'needs attention');
  // The Otter reader: its consultations read (the Consultations board + the copy) — the 10-minute job, and the admin preview.
  const otter = require('../src/services/otterReaderService');
  assert.deepEqual(await stampedFrom(() => otter.io.consultations()), { job: 0, route: t }, 'Otter reader');
  // The Consultations board itself, from a page: a view, as today.
  const cps = require('../src/services/consultantPortalService');
  assert.deepEqual(await stampedFrom(() => cps.getConsultationsBoard({})), { job: 0, route: t }, 'Consultations board: a view from the page only');
}));

test('the job read is chosen by where the call runs (a scheduler job), so no job call site changed', () => {
  for (const f of ['blacklistService', 'consultCopyService', 'bookingRemindersService', 'needsAttentionService', 'otterReaderService']) {
    const src = fs.readFileSync(require.resolve(`../src/services/${f}`), 'utf8');
    assert.ok(!src.includes('MONDAY_TRIM_LEADS_WARM') && !src.includes('_jobRead'), f);
  }
  const sched = fs.readFileSync(require.resolve('../src/services/scheduler'), 'utf8');
  assert.match(sched, /cron\.schedule\('\*\/3 \* \* \* \*', \(\) => leadSnapshot\.warm\(\)\);/, 'the warm-up line is unchanged');
});
