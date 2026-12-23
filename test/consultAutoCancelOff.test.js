'use strict';

// Automatic cancel of consultations that are not ready — the proof that OFF changes nothing.
// (Chunk 1: the switch itself and the plumbing. The page / list / job checks are added with the parts they guard.)

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const path   = require('path');

const features = require('../config/features');

function withSwitch(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CONSULT_AUTO_CANCEL');
  const old = process.env.CONSULT_AUTO_CANCEL;
  if (value === undefined) delete process.env.CONSULT_AUTO_CANCEL; else process.env.CONSULT_AUTO_CANCEL = value;
  try { return fn(); } finally { if (had) process.env.CONSULT_AUTO_CANCEL = old; else delete process.env.CONSULT_AUTO_CANCEL; }
}

test('CONSULT_AUTO_CANCEL: off unless it says exactly report or on — read on every call', () => {
  for (const v of [undefined, '', ' ', 'off', 'OFF', '0', 'false', 'no', 'yes', 'true', '1', 'enabled', 'reports', 'on!', 'dry']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'off', JSON.stringify(v));
      assert.equal(features.consultAutoCancelOn(), false);
      assert.equal(features.consultAutoCancelActive(), false);
    });
  }
  for (const v of ['report', ' Report ', 'REPORT']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'report');
      assert.equal(features.consultAutoCancelOn(), false);
      assert.equal(features.consultAutoCancelActive(), true);
    });
  }
  for (const v of ['on', ' ON ']) {
    withSwitch(v, () => {
      assert.equal(features.consultAutoCancelMode(), 'on');
      assert.equal(features.consultAutoCancelOn(), true);
      assert.equal(features.consultAutoCancelActive(), true);
    });
  }
  assert.equal(features.consultAutoCancelMode(), 'off', 'the suite runs with it off (test/helpers/noNetwork.js)');
});

test('the "Cancel reason" column is made: its id is in the Lead Board config, no key is empty, and the reason is written under that id', async () => {
  const cfg = require('../src/data/newLeadsBoard.json');
  assert.equal(cfg.columns.cancelReason, 'text_mma1mdh9');
  // every other id in the file is as it was: the new key is the last one, and no key is empty any more
  const empty = Object.entries(cfg.columns).filter(([, id]) => !String(id || '').trim()).map(([k]) => k);
  assert.deepEqual(empty, []);
  // group 3 (12-21) added Marketing consent after it: cancelReason is the key just before that one
  assert.deepEqual(Object.keys(cfg.columns).slice(-2), ['cancelReason', 'marketingConsent']);
  assert.equal(Object.values(cfg.columns).filter((id) => id === cfg.columns.cancelReason).length, 1, 'no other key shares the id');
  // the lead writer sends the reason as plain text under the new id
  const leadService = require('../src/services/leadService');
  const mondayApi = require('../src/services/mondayApi');
  const realQuery = mondayApi.query, warn = console.warn;
  const sent = [], said = [];
  mondayApi.query = async (q, v) => { sent.push({ q, v }); return { change_multiple_column_values: { id: '1' } }; };
  console.warn = (m) => said.push(String(m));
  try {
    await leadService.updateLead('1', { bookedBy: 'x', cancelReason: 'Not ready 24 hours before: form not filled in.' });
    assert.equal(sent.length, 1);
    const cols = JSON.parse(sent[0].v.cols);
    assert.deepEqual(Object.keys(cols).sort(), [cfg.columns.bookedBy, cfg.columns.cancelReason].sort());
    assert.equal(cols[cfg.columns.cancelReason], 'Not ready 24 hours before: form not filled in.');
  } finally { mondayApi.query = realQuery; console.warn = warn; }
  assert.ok(!said.some((m) => /no column mapping for key "cancelReason"/.test(m)));
});

test('the shared Leads copy reads the same columns as before (no new column in the list read)', () => {
  const snap = require('../src/services/leadSnapshot');
  assert.ok(!snap.SNAPSHOT_KEYS.includes('cancelReason'));
  assert.ok(!snap.SERVER_ONLY_KEYS.includes('cancelReason'));
  assert.equal(snap.SNAPSHOT_KEYS.length, 52, 'as on origin/main cbbe11b');
  const sum = require('crypto').createHash('sha256').update(snap.SNAPSHOT_KEYS.join(',')).digest('hex').slice(0, 16);
  assert.equal(sum, 'f4c108b36333689b', 'the same keys, in the same order, as on origin/main cbbe11b');
  assert.ok(!snap.SNAPSHOT_IDS.includes(''), 'never an empty column id in a read');
  assert.ok(!snap.FETCH_IDS.includes(''));
});

test('only the files that are meant to name the automatic cancel do — no page script, list or report file among them', () => {
  const ROOT = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const users = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js'))
    .filter((f) => /consultAutoCancel|CONSULT_AUTO_CANCEL/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f)).sort();
  // The list grows on purpose as the next parts are built (the sweep, the scheduler job, the admin routes, the Engine line).
  const allowed = new Set([
    'src/services/consultAutoCancelRules.js', 'src/services/consultAutoCancelService.js',
    'src/services/consultRefundService.js',   // the refund check of a cancelled consultation's payment: the same switch
    'src/services/leadService.js',   // a comment on the new column's write format only
    'src/services/scheduler.js', 'src/server.js', 'src/routes/adminEngines.js', 'src/services/needsAttentionService.js',
    'src/services/consultationService.js', 'src/services/bookingService.js', 'src/services/consultantPortalService.js', 'src/routes/phase2.js',
  ]);
  for (const f of users) assert.ok(allowed.has(f), `${f} names the automatic cancel — is that meant?`);
  assert.ok(users.includes('src/services/consultAutoCancelRules.js'));
});

test('today\'s leads: every status, tab, list, report number, export row, Needs-attention line and reminder is as on origin/main cbbe11b', async () => {
  // The golden file was made ONCE from the untouched base tree (the builder's render check, 2026-12-14) with the same
  // fixture and the same function. No lead in it is "Cancelled": this is the proof that nothing changes for leads as
  // they are today. If this fails, a change reached a lead that is not cancelled — do not re-make the file to pass.
  const fx = require('./helpers/consultCancelFixture');
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/consultAutoCancelBase.json'), 'utf8'));
  const got = await fx.compute(path.join(__dirname, '..'));
  // "Booked on" (approved 2026-12-23) added two keys to every Consultations row: bookedAt + bookedAtFrom. They are a
  // new column, not a change to anything the golden file holds — taken off here (both strings, both '' or both set),
  // so every other value is still compared with the untouched base.
  const dropBookedOn = (v) => {
    if (Array.isArray(v)) { v.forEach(dropBookedOn); return; }
    if (!v || typeof v !== 'object') return;
    if ('bookedAtFrom' in v) {
      assert.ok(typeof v.bookedAt === 'string' && typeof v.bookedAtFrom === 'string' && (v.bookedAt === '') === (v.bookedAtFrom === ''), 'Booked on: ' + v.bookedAt + ' / ' + v.bookedAtFrom);
      delete v.bookedAt; delete v.bookedAtFrom;
    }
    Object.values(v).forEach(dropBookedOn);
  };
  dropBookedOn(got);
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const k of Object.keys(golden)) assert.deepEqual(got[k], golden[k], k);
  // the fixture really covers the states: no lead is Cancelled, and the lists are not empty
  assert.ok(fx.leads().every((l) => l.bookingStatus !== 'Cancelled'));
  assert.ok(golden.perLead.length >= 28 && golden.queue.length >= 8 && golden.board.consultations.length >= 8 && golden.board.completed.length >= 5);
  assert.ok(golden.reminders.sends.length >= 4 && golden.attention.length >= 1 && golden.exportRows.length >= 8);
  assert.ok(golden.kpis.consultations.booked > 0 && golden.kpis.consultations.revenue > 0);
});

/* ── 33. the sweep's wiring: with the switch off none of it is there ── */

const SVC_PATH = require.resolve('../src/services/consultAutoCancelService');
const E = () => require('../src/routes/adminEngines');

test('33. Engine Controls: switch off = not a byte; report / on = ONE fixed line, with the words for what is still missing', () => {
  const { consultCancelLine, CC_WORDS, CC_LINE_START } = E()._ccParts;
  const off = withSwitch(undefined, () => E().buildEnginesHTML());
  for (const v of [undefined, '', 'off', 'yes', 'true']) {
    withSwitch(v, () => {
      assert.equal(consultCancelLine(), '', JSON.stringify(v));
      assert.equal(E().buildEnginesHTML(), off);
    });
  }
  assert.ok(!off.includes('consult-auto-cancel') && !off.includes('Automatic cancel'));
  const lineOf = (w) => CC_LINE_START + w + '</div>';
  // report
  const rep = withSwitch('report', () => E().buildEnginesHTML());
  assert.equal(rep.replace(lineOf(CC_WORDS.report), ''), off, 'the page plus one line');
  assert.equal(rep.split('id="consult-auto-cancel-line"').length, 2);
  // on, in THIS version: both texts are approved (Faran 2026-12-15) and the column is made, so the only thing that can
  // still be missing is Direct consultation — the real gates never say "texts" or "column" any more
  const svc = require(SVC_PATH);
  const orig = { ...svc.io };
  const realOn = (rebook) => { svc.io.rebookOpen = () => rebook; try { return withSwitch('on', () => [consultCancelLine(), E().buildEnginesHTML()]); } finally { Object.assign(svc.io, orig); } };
  assert.equal(realOn(false)[0], lineOf(CC_WORDS.rebook));
  assert.equal(realOn(false)[1].replace(lineOf(CC_WORDS.rebook), ''), off);
  assert.equal(realOn(true)[0], lineOf(CC_WORDS.on));
  assert.equal(realOn(true)[1].replace(lineOf(CC_WORDS.on), ''), off);
  // which words win: texts, then the column, then Direct consultation, then "on"
  const line = (texts, column, rebook) => { Object.assign(svc.io, { warnTextApproved: () => texts, cancelTextApproved: () => texts, columnLive: () => column, rebookOpen: () => rebook }); try { return withSwitch('on', () => consultCancelLine()); } finally { Object.assign(svc.io, orig); } };
  assert.equal(line(false, false, false), lineOf(CC_WORDS.texts));
  assert.equal(line(true, false, false), lineOf(CC_WORDS.column));
  assert.equal(line(true, true, false), lineOf(CC_WORDS.rebook));
  assert.equal(line(true, true, true), lineOf(CC_WORDS.on));
  assert.equal(CC_WORDS.report, 'Automatic cancel of consultations that are not ready: test run (CONSULT_AUTO_CANCEL=report). Nothing is emailed, cancelled or changed. The list of who would be warned or cancelled is in Needs attention (admins) and at /admin/consult-auto-cancel/preview.');
  assert.equal(CC_WORDS.texts, 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but the warning and cancel emails are not approved in this version yet, so it only lists what it would do. Nothing is emailed, cancelled or changed.');
  assert.equal(CC_WORDS.column, 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but the "Cancel reason" column is not made on the Lead Board yet, so it only lists what it would do.');
  assert.equal(CC_WORDS.rebook, 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on), but staff cannot book a cancelled client again in the app while Direct consultation is switched off, so it only lists what it would do.');
  assert.equal(CC_WORDS.on, 'Automatic cancel: switched on (CONSULT_AUTO_CANCEL=on). A client who has not filled in the form or signed the agreement gets one warning email about 48 hours before, and the consultation is cancelled 24 hours before if it is still not done. A client who booked later than 30 hours before is not warned and not cancelled. No refund is made by the app.');
  for (const w of Object.values(CC_WORDS)) { for (const bad of ['`', '${', '\\']) assert.ok(!w.includes(bad)); assert.ok(!/credit/i.test(w)); }
  // the line sits outside the page's own script (fixed words in the page body)
  assert.ok(rep.indexOf('consult-auto-cancel-line') > 0);
});

test('33. the 15-minute job: switch off → it returns at once — no Monday call, and the sweep\'s file is not even loaded', async () => {
  const src = fs.readFileSync(require.resolve('../src/services/scheduler'), 'utf8');
  assert.ok(src.includes("cron.schedule('8,23,38,53 * * * *', consultAutoCancelJob);"), 'every 15 minutes at :08 :23 :38 :53');
  for (const m of src.matchAll(/cron\.schedule\('([^']+)'/g)) {
    if (m[1] === '8,23,38,53 * * * *') continue;
    const minute = m[1].split(' ')[0];
    for (const mine of ['8', '23', '38', '53']) assert.ok(!minute.split(',').includes(mine), `no other job is set for minute ${mine}: ${m[1]}`);
  }
  const mondayApi = require('../src/services/mondayApi');
  const job = require('../src/services/scheduler')._consultAutoCancelJob;
  const real = mondayApi.query;
  let calls = 0;
  mondayApi.query = async () => { calls++; throw new Error('Monday was called'); };
  const kept = require.cache[SVC_PATH];
  delete require.cache[SVC_PATH];
  try {
    for (const v of [undefined, '', 'off', 'yes']) {
      assert.equal(withSwitch(v, () => job()), undefined);
      assert.equal(require.cache[SVC_PATH], undefined, 'not loaded');
    }
    assert.equal(calls, 0);
    // report: it runs the sweep (here: with a list that has nobody in it) — still no Monday call of its own
    const svc = require(SVC_PATH);
    const orig = { ...svc.io };
    Object.assign(svc.io, { leads: async () => ({ leads: [], ageMs: 0, from: 'copy' }), log: () => {}, warn: () => {}, error: () => {} });
    try {
      const r = await withSwitch('report', () => job());
      assert.equal(r.mode, 'report'); assert.equal(r.counts.looked, 0);
      assert.equal(calls, 0);
    } finally { Object.assign(svc.io, orig); svc._resetForTests(); }
  } finally { mondayApi.query = real; if (kept) require.cache[SVC_PATH] = kept; }
});

test('33. the two admin routes: switch off → both fall through (the app answers as if they did not exist); on / report → admins see the preview, only NAMED admins run', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const from = src.indexOf("app.get('/admin/consult-auto-cancel/preview'");
  const to = src.indexOf('// Deleting is for NAMED admins only', from);
  assert.ok(from > 0 && to > from);
  const routes = {};
  const app = { get: (p, h) => { routes[`GET ${p}`] = h; }, post: (p, h) => { routes[`POST ${p}`] = h; } };
  const ran = [];
  const fakeSvc = { runOnce: async (o) => { ran.push(o); return { ok: true, o }; } };
  let admin = true, named = true;
  const asked = [];
  const req = (rel) => (rel === '../config/features' ? features : rel === './services/consultAutoCancelService' ? fakeSvc : (() => { throw new Error(`unexpected require ${rel}`); })());
  new Function('app', 'require', 'resolveAdminOrReject', 'resolveNamedAdminViewerOrReject', src.slice(from, to))(app, req,
    (rq, rs, m) => { asked.push(['admin', m]); if (!admin) rs.status(403).json({ error: m }); return admin; },
    (rq, rs, what) => { asked.push(['named', what]); if (!named) rs.status(403).json({ error: what }); return named ? { email: 'a@x' } : null; });
  assert.deepEqual(Object.keys(routes).sort(), ['GET /admin/consult-auto-cancel/preview', 'POST /admin/consult-auto-cancel/run']);
  const call = async (key, body) => {
    const out = { next: 0, json: undefined, status: 200, headers: {} };
    const res = { set: (k, v) => { out.headers[k] = v; }, status: (c) => { out.status = c; return res; }, json: (j) => { out.json = j; } };
    await routes[key]({ body }, res, () => { out.next++; });
    return out;
  };
  // off: next(), nobody is asked who they are, nothing runs
  for (const v of [undefined, '', 'off', 'yes']) {
    for (const key of Object.keys(routes)) {
      const out = await withSwitch(v, () => call(key, { release: true }));
      assert.deepEqual([out.next, out.json], [1, undefined], `${key} ${JSON.stringify(v)}`);
    }
  }
  assert.deepEqual(asked, []); assert.deepEqual(ran, []);
  // report / on
  for (const v of ['report', 'on']) {
    asked.length = 0; ran.length = 0;
    let out = await withSwitch(v, () => call('GET /admin/consult-auto-cancel/preview'));
    assert.deepEqual([out.next, out.headers['Cache-Control']], [0, 'private, no-store']);
    assert.deepEqual(ran, [{ dryRun: true }], 'the preview never does anything');
    out = await withSwitch(v, () => call('POST /admin/consult-auto-cancel/run', {}));
    assert.deepEqual(ran[1], { release: false });
    out = await withSwitch(v, () => call('POST /admin/consult-auto-cancel/run', { release: true }));
    assert.deepEqual(ran[2], { release: true });
    out = await withSwitch(v, () => call('POST /admin/consult-auto-cancel/run', { release: 'true' }));
    assert.deepEqual(ran[3], { release: false }, 'only a real true releases');
    assert.deepEqual(asked, [['admin', 'Only an admin can see the automatic cancel list.'], ['named', 'run the automatic cancel'], ['named', 'run the automatic cancel'], ['named', 'run the automatic cancel']]);
  }
  // not an admin / not a named admin: refused, nothing runs
  ran.length = 0; admin = false; named = false;
  let out = await withSwitch('on', () => call('GET /admin/consult-auto-cancel/preview'));
  assert.deepEqual([out.status, out.next], [403, 0]);
  out = await withSwitch('on', () => call('POST /admin/consult-auto-cancel/run', { release: true }));
  assert.deepEqual([out.status, out.next], [403, 0]);
  assert.deepEqual(ran, []);
});

test('33. Needs attention and the 24-hour reminder: switch off → neither loads the sweep', () => {
  const kept = require.cache[SVC_PATH];
  delete require.cache[SVC_PATH];
  try {
    const NA = require('../src/services/needsAttentionService');
    assert.equal(withSwitch(undefined, () => NA.io.consultCancelRun()), null);
    assert.equal(require.cache[SVC_PATH], undefined, 'not loaded by the Needs-attention check');
    // detect() with nothing handed in is detect() as it was (the golden test above covers every line of it)
    assert.deepEqual(NA.detect({ cases: [], leads: [], now: Date.now(), followUpNeedsDate: false, consultCancel: null }), NA.detect({ cases: [], leads: [], now: Date.now(), followUpNeedsDate: false }));
    // the reminder asks the switch first: off → the sweep is never required
    const src = fs.readFileSync(require.resolve('../src/services/consultationService'), 'utf8');
    const fn = src.slice(src.indexOf('function autoCancelActing()'), src.indexOf('function warnedNotReady('));
    assert.ok(fn.indexOf('consultAutoCancelOn()) return false') > 0 && fn.indexOf('consultAutoCancelOn()) return false') < fn.indexOf("require('./consultAutoCancelService')"));
    assert.equal(require.cache[SVC_PATH], undefined);
  } finally { if (kept) require.cache[SVC_PATH] = kept; }
});
