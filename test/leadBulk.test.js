'use strict';

// Bulk changes on the new Leads page (LEADS_NEW_LOOK step 3, design v4 §14). Offline: a fake OneDrive that honours
// If-Match, a fake Monday that records every call in order, a fake clock. 0 real calls (test/helpers/noNetwork.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const R = require('../src/services/leadBulkRules');
const S = require('../src/services/leadBulkStore');
const M = require('../src/services/leadBulkMonday');
const J = require('../src/services/leadBulkJobs');
const W = require('../config/leadsPortalWords');
const COLS = require('../src/data/newLeadsBoard.json').columns;
const rules = require('../src/services/leadPlanRules');

const BOARD = '777';
const T0 = Date.parse('2026-12-21T15:00:00Z');   // a Monday, 10:00 Toronto
const ENV_OK = { MONDAY_CALL_METER: 'count', MONDAY_RETRY_FIX: 'on', LEADS_BULK_STOP_AT_TOTAL: '20000', LEADS_BULK_DAILY_CALLS: '500' };

const realS = { ...S.io }, realM = { ...M.io }, realJ = { ...J.io };
function restore() { Object.assign(S.io, realS); Object.assign(M.io, realM); Object.assign(J.io, realJ); J._reset(); }

// ── Fakes ────────────────────────────────────────────────────────────────────

function fakeDrive() {
  const files = new Map();
  let n = 0;
  const d = { files, log: [], fail: {}, deleted: [] };
  const conflict = () => { const e = new Error('changed'); e.conflict = true; return e; };
  S.io.read = async (p) => { d.log.push(['read', p]); if (d.fail.read && d.fail.read(p)) throw new Error('down'); const f = files.get(p); return f ? { data: JSON.parse(f.body), etag: f.etag } : null; };
  S.io.write = async (p, data, etag) => {
    d.log.push(['write', p, JSON.parse(JSON.stringify(data))]);
    if (d.fail.write && d.fail.write(p, data)) throw new Error('down');
    const f = files.get(p);
    if (etag) { if (!f || f.etag !== etag) throw conflict(); } else if (f) throw conflict();
    const e = '"e' + (++n) + '"';
    files.set(p, { body: JSON.stringify(data), etag: e });
    return { etag: e };
  };
  S.io.etagOf = async (p) => { if (d.fail.etag && d.fail.etag(p)) throw new Error('down'); const f = files.get(p); return f ? f.etag : ''; };
  S.io.list = async () => [...files.keys()].filter((k) => k.startsWith(S.DIR + '/')).map((k) => k.slice(S.DIR.length + 1));
  S.io.del = async (p) => { assert.ok(p.startsWith(S.DIR + '/'), 'only lead-bulk files'); d.deleted.push(p); return files.delete(p); };
  d.run = (id) => JSON.parse(files.get(S.runPath(id)).body);
  d.touch = (p) => { const f = files.get(p); f.etag = '"t' + (++n) + '"'; };
  d.put = (p, obj) => files.set(p, { body: JSON.stringify(obj), etag: '"p' + (++n) + '"' });
  return d;
}

const textOf = (v) => (v === '' || v == null ? '' : typeof v === 'string' ? v : v.label != null ? v.label : v.labels ? v.labels.join(', ') : v.date != null ? v.date : v.email != null ? v.email : v.text != null ? v.text : String(v));
const ID_TO_KEY = Object.fromEntries(Object.entries(COLS).map(([k, v]) => [v, k]));

function fakeMonday(leads) {
  const m = { calls: [], hooks: {} };
  M.io.query = async (gql, vars, retries) => {
    assert.equal(retries, 0, 'every bulk call is ONE send');
    if (gql.includes('create_update')) {
      m.calls.push({ op: 'note', id: vars.id, body: vars.b });
      if (m.hooks.note) { const r = await m.hooks.note(vars); if (r) return r; }
      return { create_update: { id: '9' } };
    }
    if (gql.includes('change_multiple_column_values')) {
      const cols = JSON.parse(vars.cols);
      m.calls.push({ op: 'write', id: vars.itemId, cols });
      if (m.hooks.write) { const r = await m.hooks.write(vars); if (r) return r; }
      const L = leads[vars.itemId];
      const back = [];
      for (const [cid, v] of Object.entries(cols)) { L.cols[ID_TO_KEY[cid]] = textOf(v); back.push({ id: cid, text: textOf(v) }); }
      return { change_multiple_column_values: { id: vars.itemId, column_values: back } };
    }
    m.calls.push({ op: 'read', id: vars.itemId });
    if (m.hooks.read) { const r = await m.hooks.read(vars); if (r) return r; }
    const L = leads[vars.itemId];
    if (!L) return { items: [] };
    return { items: [{ id: vars.itemId, name: L.name, created_at: '2026-12-01T00:00:00Z', board: { id: L.board || BOARD },
      column_values: Object.entries(L.cols).map(([k, t]) => ({ id: COLS[k], text: t, value: t ? '{}' : null })) }] };
  };
  m.writes = () => m.calls.filter((c) => c.op === 'write');
  return m;
}

function lead(id, cols) { return { name: 'Lead ' + id, cols: { fullName: 'Lead ' + id, leadPlan: '', leadOwner: '', outcome: '', followUpDate: '', ...(cols || {}) } }; }

function setup({ leads, env, snap, now } = {}) {
  restore();
  const drive = fakeDrive();
  const mon = fakeMonday(leads || {});
  const clock = { t: now || T0 };
  const out = { drive, mon, clock, logs: [], emails: [], patched: [], env: { ...ENV_OK, ...(env || {}) }, sig: null };
  out.snap = snap || { loadedFromFile: true, saveFailing: false, days: [{ day: R.dayKey(clock.t), total: 100, gapMinutes: 0, 'daily-limit': 0, labels: [] }] };
  Object.assign(J.io, {
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    lock: async (id, ms, fn) => (out.busy && out.busy(id) ? { busy: true } : fn()),
    copy: () => ({ leads: Object.entries(leads || {}).map(([id, l]) => ({ id, fullName: l.cols.fullName, caseTypeInterest: 'Study Permit' })) }),
    patchLead: (id, f) => out.patched.push([id, f]),
    markStale: () => {},
    snapshot: () => out.snap,
    als: () => null,
    runInBackground: (fn) => fn(),
    env: () => out.env,
    newLookOn: () => out.newLook !== false,
    closeOn: () => false,
    followUpRequired: () => false,
    roster: () => ['Melanie', 'Gauri', 'Arpit'],
    rosterNameFor: (n) => String(n || '').split(' ')[0],
    onRoster: (n) => ['Melanie', 'Gauri', 'Arpit'].includes(n),
    leadBoardId: () => BOARD,
    teamEmails: () => ['team@example.com'],
    sendEmail: async (a) => { out.emails.push(a); },
    setInterval: () => ({}),
    clearInterval: () => {},
    onSigterm: (fn) => { out.sig = fn; },
    log: (msg) => out.logs.push(msg),
    warn: (msg) => out.logs.push(msg),
  });
  S.io.now = () => clock.t;
  return out;
}

const MEL = { name: 'Melanie Smith', email: 'mel@example.com' };
const GAURI = { name: 'Gauri K', email: 'gauri@example.com' };
const settle = async () => { for (let i = 0; i < 5; i++) await (J._state().kicked || Promise.resolve()); };

async function startRun(h, request, actor = MEL) {
  await J.boot();
  const r = await J.start({ actor, request });
  await settle();
  return r;
}

// ── Rules ────────────────────────────────────────────────────────────────────

test('gate: each condition alone refuses with the right WORDS 8 code; 500 is exact', () => {
  const now = T0;
  const day = R.dayKey(now);
  const snap = (row) => ({ loadedFromFile: true, saveFailing: false, days: [{ day, total: 100, gapMinutes: 0, 'daily-limit': 0, labels: [], ...row }] });
  const g = (o) => R.gate({ env: ENV_OK, snap: snap({}), stopAllOn: false, filesCallsToday: 0, cost: 2, now, newLookOn: true, ...o });
  assert.equal(g({}), null);
  for (const v of [undefined, '', '0', 'abc', '1.5', '-3']) assert.equal(g({ env: { ...ENV_OK, LEADS_BULK_STOP_AT_TOTAL: v } }), 'not-set', 'STOP_AT ' + v);
  assert.equal(g({ env: { ...ENV_OK, LEADS_BULK_DAILY_CALLS: undefined } }), null, 'DAILY_CALLS unset -> the default 500 (owner 12-20)');
  assert.equal(g({ env: { ...ENV_OK, LEADS_BULK_DAILY_CALLS: '' } }), null, 'blank -> 500');
  assert.equal(g({ env: { ...ENV_OK, LEADS_BULK_DAILY_CALLS: 'abc' } }), 'not-set', 'a bad value still fails closed');
  assert.equal(g({ env: { ...ENV_OK, LEADS_BULK_DAILY_CALLS: undefined, LEADS_BULK_STOP_AT_TOTAL: undefined } }), 'not-set', 'STOP_AT unset still refuses');
  assert.equal(g({ env: { ...ENV_OK, MONDAY_CALL_METER: 'off' } }), 'not-set');
  assert.equal(g({ env: { ...ENV_OK, MONDAY_RETRY_FIX: '' } }), 'not-set');
  assert.equal(g({ snap: { ...snap({}), loadedFromFile: false } }), 'not-set');
  assert.equal(g({ snap: { ...snap({}), saveFailing: true } }), 'not-set');
  assert.equal(g({ snap: null }), 'not-set', 'an unreadable snapshot is refused');
  assert.equal(g({ newLookOn: false }), 'not-set');
  assert.equal(g({ stopAllOn: true }), 'stop-all');
  assert.equal(g({ snap: { loadedFromFile: true, saveFailing: false, days: [] } }), 'limit', 'no row for today');
  assert.equal(g({ snap: snap({ gapMinutes: 31 }) }), 'limit');
  assert.equal(g({ snap: snap({ gapMinutes: 30 }) }), null);
  assert.equal(g({ snap: snap({ 'daily-limit': 1 }) }), 'limit');
  assert.equal(g({ snap: snap({ labels: [{ label: 'leads-bulk', total: 498 }] }) }), null, '498 + 2 = 500 is allowed');
  assert.equal(g({ snap: snap({ labels: [{ label: 'leads-bulk', total: 499 }] }) }), 'limit', '499 + 2 > 500');
  assert.equal(g({ filesCallsToday: 499 }), 'limit', 'the run files sum counts too (max of both)');
  assert.equal(g({ snap: snap({ total: 19998 }) }), null);
  assert.equal(g({ snap: snap({ total: 19999 }) }), 'limit', 'whole-app stop number');
  assert.equal(g({ snap: snap({ total: 19550, gapMinutes: 30 }) }), 'limit', 'gap minutes x 15 are added');
  assert.equal(g({ snap: snap({ total: 19548, gapMinutes: 30 }) }), null);
});

test('undoGate ignores the meter, the retry fix and the budget; holds only on Stop all and Monday\'s daily-limit answer', () => {
  assert.equal(R.undoGate({ stopAllOn: false, mondayLimitDay: '', now: T0 }), null);
  assert.equal(R.undoGate({ stopAllOn: true, mondayLimitDay: '', now: T0 }), 'stop-all');
  assert.equal(R.undoGate({ stopAllOn: false, mondayLimitDay: R.dayKey(T0), now: T0 }), 'monday-limit');
  assert.equal(R.undoGate({ stopAllOn: false, mondayLimitDay: R.dayKey(T0), now: T0 + 86400000 }), null, 'after 00:00 UTC');
  assert.equal(R.undoGate.length, 1, 'takes no env or meter');
});

test('reason length 4/5/200/201, nextWorkingDay, columnsFor stamp rules, validateRequest', () => {
  const v = (reason) => R.validateRequest({ action: 'classify', target: 'future', reason, leads: [{ id: '1', seen: 0 }] }, []);
  assert.equal(v('abcd').code, 'too-short');
  assert.equal(v('abcde').ok, true);
  assert.equal(v('x'.repeat(200)).ok, true);
  assert.equal(v('x'.repeat(201)).code, 'too-long');
  assert.equal(v('abcde').params.reason, undefined, 'the reason is never in params (no file holds it)');
  assert.equal(R.nextWorkingDay('2026-12-18'), '2026-12-21', 'Friday -> Monday');
  assert.equal(R.nextWorkingDay('2026-12-19'), '2026-12-21', 'Saturday -> Monday');
  assert.equal(R.columnsFor('owner').stamp, 'none');
  assert.equal(R.columnsFor('next').stamp, 'none');
  assert.equal(R.columnsFor('classify').stamp, 'written');
  assert.equal(R.columnsFor('unreviewed').note, true);
  assert.deepEqual(R.columnsFor('owner').cols, ['leadOwner']);
  assert.equal(R.validateRequest({ action: 'owner', owner: 'Nobody', leads: [{ id: '1' }] }, ['Melanie']).ok, false, 'owner must be on the roster');
  assert.equal(R.validateRequest({ action: 'next', next: 'close', leads: [{ id: '1' }] }, []).ok, false, 'no bulk close');
  assert.equal(R.validateRequest({ action: 'stage', leads: [{ id: '1' }] }, []).ok, false, 'no bulk stage');
  assert.equal(R.validateRequest({ action: 'owner', owner: 'Melanie', leads: [{ id: 'x' }] }, ['Melanie']).ok, false);
  const ok = R.validateRequest({ action: 'owner', owner: 'Melanie', leads: [{ id: '1', seen: 2, ownerSeen: 'A' }, { id: '1', seen: 2 }] }, ['Melanie']);
  assert.deepEqual(ok.leads, [{ id: '1', seenRev: 2, ownerSeen: 'A' }], 'duplicates dropped');
  assert.equal(R.kindOfTarget('no-fit'), 'ncsf');
  assert.equal(R.costOf('unreviewed'), 3);
  assert.equal(R.costOf('owner'), 2);
});

test('words: the staff lines are byte-equal to the approved WORDS', () => {
  const ctx = { nameOf: (id) => 'Lead ' + id, whenOf: () => '19 Dec 2026, 3:02 pm', catWord: () => 'Future Potential', heldWord: (c) => W.HELD[c] || '', isMine: true, email: 'mel@example.com', now: T0 };
  const run = (st, extra) => ({ id: 'r1', kind: 'owner', status: st, byEmail: 'mel@example.com', endedAt: new Date(T0).toISOString(), leads: [], ...extra });
  const L = (n, s2) => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), st: s2 }));
  assert.deepEqual(R.summarize(run('done', { leads: L(8, 'written') }), ctx).lines, ['Done — 8 leads changed.']);
  assert.deepEqual(R.summarize(run('stopped', { leads: L(3, 'written').concat(L(5, 'todo')) }), ctx).lines[0], 'Stopped — 3 of 8 leads changed. You can undo these for 30 days.');
  assert.deepEqual(R.summarize(run('running', { leads: L(3, 'written').concat(L(5, 'todo')) }), ctx).lines, ['Changing 8 leads… 3 done.']);
  const w = R.summarize(run('waiting', { id: 'r2', leads: L(2, 'todo') }), { ...ctx, head: { id: 'r1', byName: 'Gauri', leads: L(5, 'todo') } });
  assert.deepEqual(w.lines, ['Waiting — yours starts after Gauri\'s change (5 leads left).']);
  const sk = R.summarize(run('done', { leads: L(7, 'written').concat([{ id: '9', st: 'skipped', by: 'Arpit', at: 'x' }]) }), ctx);
  assert.equal(sk.lines.join(' '), 'Done — 7 leads changed. 1 skipped because someone changed it after you ticked it: Lead 9 (changed by Arpit at 19 Dec 2026, 3:02 pm).');
  const bl = R.summarize(run('done', { kind: 'ncsf', leads: [{ id: '1', st: 'blocked' }, { id: '2', st: 'blocked' }, { id: '3', st: 'blocked' }] }), ctx);
  assert.equal(bl.lines[1], '3 leads were not changed because they have a booking or payment: Lead 1, Lead 2, Lead 3. Open each lead to change it.');
  const u = (leads, extra) => R.summarize({ id: 'u1', kind: 'undo', status: 'done', leads, ...extra }, ctx).lines;
  assert.deepEqual(u(L(8, 'restored')), ['Undone — 8 leads are back as they were.']);
  assert.deepEqual(u(L(6, 'restored').concat([{ id: '7', st: 'left' }, { id: '8', st: 'left' }])), ['Undone for 6 leads. 2 were left alone because someone changed them since: Lead 7, Lead 8.']);
  assert.deepEqual(u([], { status: 'paused', stopCode: 'stop-all' }), ['Undo is paused — it will run once bulk is turned back on.']);
  assert.equal(W.BK_UNDO_TOO_OLD, 'This change is more than 30 days old and can\'t be undone.');
  assert.equal(W.BK_REFUSED.limit, 'Bulk changes are done for today — the daily limit is reached. Try again tomorrow, or change leads one at a time.');
  assert.equal(W.BK_REFUSED['stop-all'], 'Bulk changes are paused for now. You can still change leads one at a time.');
  assert.equal(W.BK_REFUSED['not-set'], 'Bulk changes aren\'t switched on yet. You can still change leads one at a time.');
  assert.equal(W.BK_NCSF_Q_A + 8 + W.BK_NCSF_Q_B, 'Mark 8 leads as No Current Service Fit?');
  assert.equal(W.BK_NCSF_GO_A + 8 + W.BK_NCSF_GO_B, 'Mark 8 leads');
  assert.equal(W.BK_UNDO_NOTE_A + 'Mel' + W.BK_UNDO_NOTE_B + '19 Dec 2026' + W.BK_UNDO_NOTE_C, 'Bulk change undone by Mel on 19 Dec 2026 — put back as it was before.');
  const mail = R.ncsfEmail({ byName: 'Melanie', rows: [{ name: 'A B', caseType: 'Study Permit' }], dayText: '19 Dec' });
  assert.equal(mail.subject, '1 leads marked No Current Service Fit');
  assert.equal(mail.text, 'Melanie marked these leads as No Current Service Fit today (19 Dec):\n• A B — Study Permit\nOpen the Leads page to see them or undo the change (Undo works for 30 days).');
  for (const k of W.PENDING_APPROVAL) assert.ok((k.startsWith('BK_') || k.startsWith('BD_') || k.startsWith('DB_') || k.startsWith('DX_')) && W[k] !== undefined, k);   // BD_ = the board (part B), DB_ = the dashboard (12-21), DX_ = the exact-demo round (12-21)
});

// ── T-meter ──────────────────────────────────────────────────────────────────

test('T-meter: one updateLeadOnce raises today\'s leads-bulk label by exactly 1 (also under jobFn); Undo raises leads-bulk-undo only', async (t) => {
  const meter = require('../src/services/mondayCallMeter');
  const axios = require('axios');
  const keepPost = axios.post, keepEnv = process.env.MONDAY_CALL_METER;
  t.after(() => { axios.post = keepPost; if (keepEnv === undefined) delete process.env.MONDAY_CALL_METER; else process.env.MONDAY_CALL_METER = keepEnv; meter._reset(); restore(); });
  restore();
  meter._reset();
  process.env.MONDAY_CALL_METER = 'count';
  axios.post = async (url, body) => ({ data: { data: { change_multiple_column_values: { id: '1', column_values: [{ id: COLS.leadOwner, text: 'Gauri' }] } } } });
  const totalOf = (label) => { const d = meter.snapshot().days.find((x) => x.day === meter.dayKey(Date.now())); return d ? R.labelTotal(d, label) : 0; };
  const a0 = totalOf('leads-bulk');
  await meter._als.run({ label: 'leads-bulk' }, () => M.updateLeadOnce('1', { leadOwner: 'Gauri' }));
  assert.equal(totalOf('leads-bulk') - a0, 1);
  const job = meter.jobFn(() => meter._als.run({ label: 'leads-bulk' }, () => M.updateLeadOnce('1', { leadOwner: 'Gauri' })), '0 * * * *');
  await job();
  assert.equal(totalOf('leads-bulk') - a0, 2, 'the nested label wins over the job label');
  const u0 = totalOf('leads-bulk-undo');
  await meter._als.run({ label: 'leads-bulk-undo' }, () => M.updateLeadOnce('1', { leadOwner: 'Gauri' }));
  assert.equal(totalOf('leads-bulk-undo') - u0, 1);
  assert.equal(totalOf('leads-bulk') - a0, 2, 'Undo is not counted in the bulk 500');
});

// ── Runner ───────────────────────────────────────────────────────────────────

test('runner: assign owner — read, intent saved BEFORE the write, one write of the owner only, no stamp', async (t) => {
  t.after(restore);
  const h = setup({ leads: { 1: lead('1'), 2: lead('2', { leadOwner: 'Gauri' }) } });
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }, { id: '2', seen: 0, ownerSeen: 'Gauri' }] });
  assert.equal(r.status, 202);
  const id = r.body.run.id;
  const run = h.drive.run(id);
  assert.equal(run.status, 'done');
  assert.deepEqual(run.leads.map((l) => l.st), ['written', 'already']);
  assert.deepEqual(h.mon.calls.map((c) => c.op + c.id), ['read1', 'write1', 'read2']);
  assert.deepEqual(Object.keys(h.mon.writes()[0].cols), [COLS.leadOwner]);
  // the run file had the intent (with before / after) before the write went out
  const runWrites = h.drive.log.filter((x) => x[0] === 'write' && x[1] === S.runPath(id)).map((x) => x[2]);
  const intent = runWrites.find((x) => x.leads[0].st === 'intent');
  assert.ok(intent && intent.leads[0].before && intent.leads[0].after.owner === 'Gauri');
  assert.equal(run.calls[R.dayKey(T0)], 3, '2 for the change + 1 for the refused read');
  assert.ok(!JSON.stringify(run).includes('leadPlan'), 'no plan written');
  assert.ok(!h.drive.files.get(S.QUEUE) || JSON.parse(h.drive.files.get(S.QUEUE).body).order.length === 0, 'left the line');
  const st = await J.status({ actor: MEL });
  assert.deepEqual(st.runs[0].lines.slice(0, 1), ['Done — 1 leads changed.']);
  assert.equal(st.runs[0].undo, true);
});

test('runner: intent-save failure -> 0 Monday writes (storage); run-file 412 -> lost-claim, 0 writes', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1') } });
  await J.boot();
  h.drive.fail.write = (p, data) => p.includes('/run-') && data.leads && data.leads.some((l) => l.st === 'intent');
  await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }] } });
  await settle();
  assert.equal(h.mon.writes().length, 0);

  h = setup({ leads: { 1: lead('1') } });
  await J.boot();
  h.drive.fail.write = (p, data) => {
    if (p.includes('/run-') && data.leads && data.leads.some((l) => l.st === 'intent')) { h.drive.touch(p); }   // someone else wrote it meanwhile
    return false;
  };
  await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }] } });
  await settle();
  assert.equal(h.mon.writes().length, 0, 'a lost claim writes nothing');
  assert.ok(h.logs.some((l) => /lost-claim/.test(l)));
});

test('runner: control.json etag change mid-run (Stop all) -> stop, 0 further writes; unreadable control -> stop', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1'), 2: lead('2'), 3: lead('3') } });
  h.mon.hooks.write = async () => { if (h.mon.writes().length === 1) h.drive.put(S.CONTROL, { v: 1, stopAll: { on: true }, savedAt: '' }); };
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2', '3'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  assert.equal(h.mon.writes().length, 1);
  const run = h.drive.run(r.body.run.id);
  assert.equal(run.status, 'stopped'); assert.equal(run.stopCode, 'stop-all');

  h = setup({ leads: { 1: lead('1'), 2: lead('2') } });
  h.mon.hooks.write = async () => { h.drive.fail.etag = (p) => p === S.CONTROL; };
  const r2 = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  assert.equal(h.mon.writes().length, 1);
  assert.equal(h.drive.run(r2.body.run.id).stopCode, 'storage');
});

test('runner: Stop link stops after the lead in hand; SIGTERM between read and write -> no write', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1'), 2: lead('2'), 3: lead('3') } });
  let id;
  h.mon.hooks.read = async () => { if (h.mon.calls.filter((c) => c.op === 'read').length === 1) await J.stop({ actor: MEL, runId: id }); };
  await J.boot();
  const keepKick = J._state();
  // start without running the queue at once: the id is needed by the hook first
  J.io.runInBackground = () => Promise.resolve();
  const r = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: ['1', '2', '3'].map((x) => ({ id: x, seen: 0, ownerSeen: '' })) } });
  id = r.body.run.id;
  J.io.runInBackground = (fn) => fn();
  keepKick.kicked = null;
  await J.kick();
  const run = h.drive.run(id);
  assert.equal(run.status, 'stopped'); assert.equal(run.stopCode, 'user-stop');
  assert.deepEqual(run.leads.map((l) => l.st), ['written', 'todo', 'todo'], 'the lead in hand finishes');
  const st = await J.status({ actor: MEL });
  assert.equal(st.runs[0].lines[0], 'Stopped — 1 of 3 leads changed. You can undo these for 30 days.');

  h = setup({ leads: { 1: lead('1') } });
  h.mon.hooks.read = async () => { h.sig(); };   // SIGTERM arrives while the read is out
  await startRun(h, { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }] });
  assert.equal(h.mon.writes().length, 0);
});

test('runner: 3 failures in a row -> monday-down; daily-limit answer -> monday-limit; busy lead one retry; board mismatch -> gone', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1'), 2: lead('2'), 3: lead('3'), 4: lead('4') } });
  h.mon.hooks.read = async () => { throw new Error('Internal server error'); };
  let r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2', '3', '4'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  let run = h.drive.run(r.body.run.id);
  assert.equal(run.stopCode, 'monday-down');
  assert.deepEqual(run.leads.map((l) => l.st), ['failed', 'failed', 'failed', 'todo']);

  h = setup({ leads: { 1: lead('1'), 2: lead('2') } });
  h.mon.hooks.write = async () => { throw new Error('Daily limit exceeded'); };
  r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  run = h.drive.run(r.body.run.id);
  assert.equal(run.stopCode, 'monday-limit');
  assert.equal(h.mon.writes().length, 1);

  h = setup({ leads: { 1: lead('1'), 2: lead('2') } });
  let tries = 0;
  h.busy = (id) => id === '1' && tries++ < 1;
  r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  run = h.drive.run(r.body.run.id);
  assert.deepEqual(h.mon.calls.filter((c) => c.op === 'write').map((c) => c.id), ['2', '1'], 'the busy lead is tried once more after the last');
  assert.deepEqual(run.leads.map((l) => l.st), ['written', 'written']);

  h = setup({ leads: { 1: { ...lead('1'), board: '999' } } });
  r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }] });
  assert.equal(h.drive.run(r.body.run.id).leads[0].st, 'gone');
  assert.equal(h.mon.writes().length, 0);
});

test('runner: stale -> skipped with name and time; NCSF on a booking -> blocked; held, outcome, already -> no write', async (t) => {
  t.after(restore);
  const staleCell = rules.serialize({ v: 1, rev: 3, u: { val: 'standard', by: 'Arpit', at: '2026-12-21T14:00:00Z' } });
  const h = setup({ leads: {
    1: lead('1', { leadPlan: staleCell }),
    2: lead('2', { bookingStatus: 'Cancelled' }),
    3: lead('3', { removalOrder: 'Yes' }),
    4: lead('4', { outcome: 'Newsletter' }),
    5: lead('5'),
  } });
  const r = await startRun(h, { action: 'classify', target: 'no-fit', reason: 'Not a fit now', leads: [{ id: '1', seen: 1 }, { id: '2', seen: 0 }, { id: '3', seen: 0 }, { id: '4', seen: 0 }, { id: '5', seen: 0 }] });
  const run = h.drive.run(r.body.run.id);
  assert.deepEqual(run.leads.map((l) => l.st), ['skipped', 'blocked', 'held', 'already', 'written']);
  assert.equal(run.leads[0].by, 'Arpit');
  assert.deepEqual(h.mon.writes().map((c) => c.id), ['5']);
  assert.ok(!h.mon.calls.some((c) => c.op === 'note'), 'no per-lead note for bulk NCSF (12-19 B)');
  assert.equal(h.emails.length, 1, 'one team email per run');
  assert.equal(h.emails[0].subject, '1 leads marked No Current Service Fit');
  assert.equal(run.email.state, 'sent');
  assert.ok(!JSON.stringify(run).includes('Not a fit now'), 'the typed reason is not in the run file');
  const st = await J.status({ actor: MEL });
  const lines = st.runs[0].lines;
  assert.equal(lines[0], 'Done — 1 leads changed.');
  assert.ok(lines[1].startsWith('1 skipped because someone changed it after you ticked it: Lead 1 (changed by Arpit at '));
  assert.equal(lines[2], '1 leads were not changed because they have a booking or payment: Lead 2. Open each lead to change it.');
});

test('runner: classify writes category + reason + owner when none, counts as reviewed; set next action keeps a future date, no stamp', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1') } });
  await startRun(h, { action: 'classify', target: 'urgent-ready', reason: 'Has a job offer', leads: [{ id: '1', seen: 0 }] });
  const w = h.mon.writes()[0].cols;
  const plan = JSON.parse(w[COLS.leadPlan].text);
  assert.equal(plan.q.why, 'Has a job offer');
  assert.ok(plan.f, 'classify writes the first-classified stamp');
  assert.equal(w[COLS.leadOwner], 'Melanie', 'the classifier on the roster becomes the owner');

  h = setup({ leads: { 1: lead('1', { leadPlan: rules.serialize({ v: 1, rev: 2, n: { val: 'nurture', due: '2026-12-30', by: 'A', at: 'x' } }) }), 2: lead('2') } });
  await startRun(h, { action: 'next', next: 'consultation', leads: [{ id: '1', seen: 2 }, { id: '2', seen: 0 }] });
  const p1 = JSON.parse(h.mon.writes()[0].cols[COLS.leadPlan].text);
  assert.equal(p1.n.due, '2026-12-30', 'a future date is kept');
  assert.equal(p1.f, undefined, 'no stamp from bulk next action');
  const p2 = JSON.parse(h.mon.writes()[1].cols[COLS.leadPlan].text);
  assert.equal(p2.n.due, '2026-12-22', 'none -> next working day');
  assert.equal(p2.f, undefined);
});

test('runner: bulk classify by someone off the roster still classifies, owner left empty (v4 Q6)', async (t) => {
  t.after(restore);
  const h = setup({ leads: { 1: lead('1') } });
  await startRun(h, { action: 'classify', target: 'future', reason: 'Maybe next year', leads: [{ id: '1', seen: 0 }] }, { name: 'Zed Q', email: 'zed@example.com' });
  const w = h.mon.writes()[0].cols;
  assert.ok(w[COLS.leadPlan]);
  assert.equal(w[COLS.leadOwner], undefined);
});

test('runner: the daily budget stops a run mid-way ("daily-limit") and says the WORDS 8 limit line', async (t) => {
  t.after(restore);
  // 4 a day (a run may hold 2 leads); an earlier run today already used 2 -> room for one lead only
  const h = setup({ leads: { 1: lead('1'), 2: lead('2') }, env: { LEADS_BULK_DAILY_CALLS: '4' } });
  h.drive.put(S.runPath('ffffff-0'), { v: 1, id: 'ffffff-0', kind: 'owner', params: {}, byName: 'Gauri', byEmail: 'gauri@example.com', createdAt: new Date(T0).toISOString(),
    status: 'done', endedAt: new Date(T0).toISOString(), calls: { [R.dayKey(T0)]: 2 }, email: { state: 'none', lines: [] }, leads: [] });
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  const run = h.drive.run(r.body.run.id);
  assert.equal(run.stopCode, 'daily-limit');
  assert.equal(h.mon.writes().length, 1);
  const st = await J.status({ actor: MEL });
  assert.deepEqual(st.runs[0].lines.slice(0, 2), ['Stopped — 1 of 2 leads changed. You can undo these for 30 days.', W.BK_REFUSED.limit]);
});

test('start: the gate refuses first and creates nothing; not ready -> 409', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1') }, env: { LEADS_BULK_STOP_AT_TOTAL: undefined } });
  await J.boot();
  const r = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0 }] } });
  assert.equal(r.status, 409); assert.equal(r.body.error, W.BK_REFUSED['not-set']);
  assert.equal([...h.drive.files.keys()].filter((k) => k.includes('/run-')).length, 0);
  h = setup({});
  const r2 = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0 }] } });
  assert.equal(r2.body.code, 'not-ready');
});

// ── Queue ────────────────────────────────────────────────────────────────────

test('queue: a second person\'s join does NOT stop the running run; same person refused; the next run starts by itself; Undo jumps the line', async (t) => {
  t.after(restore);
  const h = setup({ leads: { 1: lead('1'), 2: lead('2'), 3: lead('3') } });
  await J.boot();
  let second;
  h.mon.hooks.write = async (vars) => {
    if (vars.itemId === '1' && !second) {
      second = await J.start({ actor: GAURI, request: { action: 'owner', owner: 'Arpit', leads: [{ id: '3', seen: 0, ownerSeen: '' }] } });
      const again = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Arpit', leads: [{ id: '3', seen: 0, ownerSeen: '' }] } });
      assert.equal(again.status, 409); assert.equal(again.body.code, 'yours');
      const w = await J.status({ actor: GAURI });
      assert.ok(w.runs[0].lines[0].startsWith('Waiting — yours starts after Melanie\'s change ('));
    }
  };
  const r = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) } });
  await settle();
  assert.equal(h.drive.run(r.body.run.id).status, 'done', 'not lost-claimed by the join');
  assert.equal(h.drive.run(second.body.run.id).status, 'done', 'started by itself after the first');
  assert.deepEqual(h.mon.writes().map((c) => c.id), ['1', '2', '3']);

  // Undo goes in front of a waiting run
  J.io.runInBackground = () => Promise.resolve();
  const third = await J.start({ actor: GAURI, request: { action: 'owner', owner: 'Melanie', leads: [{ id: '2', seen: 0, ownerSeen: 'Gauri' }] } });
  const u = await J.undo({ actor: MEL, runId: r.body.run.id });
  assert.equal(u.status, 202);
  const q = JSON.parse(h.drive.files.get(S.QUEUE).body).order;
  assert.deepEqual(q, [u.body.run.id, third.body.run.id]);
});

// ── Undo ─────────────────────────────────────────────────────────────────────

test('undo: restores, leaves a lead changed since (owner, plan, Outcome, follow-up), idempotent over two presses; one note each', async (t) => {
  t.after(restore);
  const leads = { 1: lead('1'), 2: lead('2'), 3: lead('3'), 4: lead('4') };
  const h = setup({ leads });
  const r = await startRun(h, { action: 'classify', target: 'no-fit', reason: 'Not now at all', leads: ['1', '2', '3', '4'].map((id) => ({ id, seen: 0 })) });
  const runId = r.body.run.id;
  assert.equal(h.mon.writes().length, 4);
  leads['2'].cols.leadOwner = 'Arpit';             // owner changed since
  leads['3'].cols.outcome = 'Follow-Up';           // Outcome changed since
  leads['4'].cols.followUpDate = '2027-01-05';     // follow-up changed since
  const before = h.mon.writes().length;
  const u = await J.undo({ actor: MEL, runId });
  await settle();
  const ur = h.drive.run(u.body.run.id);
  assert.deepEqual(ur.leads.map((l) => l.st), ['restored', 'left', 'left', 'left']);
  assert.equal(h.mon.writes().length - before, 1);
  assert.equal(leads['1'].cols.outcome, '', 'Outcome cleared back');
  assert.equal(leads['1'].cols.leadPlan, '', 'an empty plan is cleared (exact restore of a first classify)');
  const notes = h.mon.calls.filter((c) => c.op === 'note');
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /Bulk change undone by Melanie on 21 Dec 2026 — put back as it was before\./);
  const st = await J.status({ actor: MEL });
  const undoLine = st.runs.find((x) => x.kind === 'undo').lines[0];
  assert.equal(undoLine, 'Undone for 1 leads. 3 were left alone because someone changed them since: Lead 2, Lead 3, Lead 4.');
  // second press: nothing left to settle -> no new writes
  const n = h.mon.calls.length;
  await J.undo({ actor: MEL, runId });
  await settle();
  assert.equal(h.mon.calls.length, n);
  // only the person who made it
  assert.equal((await J.undo({ actor: GAURI, runId })).body.code, 'who');
});

test('undo: not blocked by the meter or retry switches; pauses under Stop all and resumes after Allow; 30 days + 1 s -> Too old', async (t) => {
  t.after(restore);
  const leads = { 1: lead('1'), 2: lead('2') };
  const h = setup({ leads });
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  h.env = {};   // meter off, retry fix off, no numbers
  await J.stopAll({ actor: MEL, on: true });
  const u = await J.undo({ actor: MEL, runId: r.body.run.id });
  await settle();
  assert.equal(h.drive.run(u.body.run.id).status, 'paused');
  const st = await J.status({ actor: MEL });
  assert.equal(st.runs.find((x) => x.kind === 'undo').lines[0], W.BK_UNDO_PAUSED);
  await J.stopAll({ actor: MEL, on: false });
  await settle();
  assert.equal(h.drive.run(u.body.run.id).status, 'done');
  assert.equal(leads['1'].cols.leadOwner, '');
  // too old
  const h2 = setup({ leads: { 1: lead('1') } });
  const r2 = await startRun(h2, { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0, ownerSeen: '' }] });
  h2.clock.t += 30 * 86400000 + 1000;
  const late = await J.undo({ actor: MEL, runId: r2.body.run.id });
  assert.equal(late.body.error, W.BK_UNDO_TOO_OLD);
});

test('undoCheck: exact before / after compare incl. Outcome and follow-up; exact restore of an empty plan and stamp', () => {
  const before = { owner: '', planText: '', outcome: '', followUp: '' };
  const planText = rules.serialize({ v: 1, rev: 1, f: { by: 'M', at: 'x' }, q: { cat: 'future', why: 'abcde', by: 'M', at: 'x' } });
  const after = { owner: 'Melanie', planHash: R.planHash(planText), outcome: '', followUp: '' };
  const e = { before, after };
  assert.equal(R.undoCheck(e, { leadOwner: '', leadPlan: '', outcome: '', followUpDate: '' }), 'restored');
  assert.equal(R.undoCheck(e, { leadOwner: 'Melanie', leadPlan: planText, outcome: '', followUpDate: '' }), 'restore');
  assert.equal(R.undoCheck(e, { leadOwner: 'Melanie', leadPlan: planText, outcome: 'Newsletter', followUpDate: '' }), 'left');
  assert.equal(R.undoCheck(e, { leadOwner: 'Melanie', leadPlan: planText, outcome: '', followUpDate: '2027-01-01' }), 'left');
  const w = R.undoWrite(e, { leadOwner: 'Melanie', leadPlan: planText, outcome: '', followUpDate: '' });
  assert.deepEqual(w, { fields: {}, clearKeys: ['leadOwner', 'leadPlan'] });
});

// ── Boot / restart ───────────────────────────────────────────────────────────

test('boot: 0 Monday calls (switch on and off); a stale running run -> restart, never re-run; a cut-off Undo carries on; waiting runs start on the tick (Q1 = A)', async (t) => {
  t.after(restore);
  for (const newLook of [true, false]) {
    const h = setup({ leads: { 1: lead('1'), 2: lead('2') } });
    h.newLook = newLook;
    const stale = { v: 1, id: 'aaaaaa-1', kind: 'owner', params: { owner: 'Gauri' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0 - 3600e3).toISOString(),
      status: 'running', heartbeatAt: new Date(T0 - 6 * 60e3).toISOString(), calls: {}, email: { state: 'none', lines: [] },
      leads: [{ id: '1', st: 'intent', before: { owner: '', planText: '', outcome: '', followUp: '' }, after: { owner: 'Gauri', planHash: R.planHash(''), outcome: '', followUp: '' } }, { id: '2', st: 'todo' }] };
    h.drive.put(S.runPath(stale.id), stale);
    h.drive.put(S.QUEUE, { v: 1, order: [stale.id], stopAsked: [], savedAt: '' });
    const b = await J.boot();
    assert.equal(b.ready, true);
    assert.equal(h.mon.calls.length, 0, 'boot makes 0 Monday calls');
    const run = h.drive.run(stale.id);
    assert.equal(run.status, 'stopped'); assert.equal(run.stopCode, 'restart');
    assert.deepEqual(run.leads.map((l) => l.st), ['unconfirmed', 'left']);
    await J.tick();
    assert.equal(h.mon.writes().length, 0, 'a change run is never started again by itself');
  }
  // the write landed before the kill: Undo restores via the after-values
  const leads = { 1: lead('1', { leadOwner: 'Gauri' }) };
  const h = setup({ leads });
  h.drive.put(S.runPath('bbbbbb-1'), { v: 1, id: 'bbbbbb-1', kind: 'owner', params: { owner: 'Gauri' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'stopped', stopCode: 'restart', endedAt: new Date(T0).toISOString(), calls: {}, email: { state: 'none', lines: [] },
    leads: [{ id: '1', st: 'unconfirmed', before: { owner: '', planText: '', outcome: '', followUp: '' }, after: { owner: 'Gauri', planHash: R.planHash(''), outcome: '', followUp: '' } }] });
  await J.boot();
  const u = await J.undo({ actor: MEL, runId: 'bbbbbb-1' });
  await settle();
  assert.equal(h.drive.run(u.body.run.id).leads[0].st, 'restored');
  assert.equal(leads['1'].cols.leadOwner, '');
  // a waiting run starts on the first tick after a restart (Q1 = A), every lead re-read
  const h3 = setup({ leads: { 1: lead('1') } });
  h3.drive.put(S.runPath('cccccc-1'), { v: 1, id: 'cccccc-1', kind: 'owner', params: { owner: 'Gauri' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'waiting', calls: {}, email: { state: 'none', lines: [] }, leads: [{ id: '1', seenRev: 0, ownerSeen: '', st: 'todo' }] });
  h3.drive.put(S.QUEUE, { v: 1, order: ['cccccc-1'], stopAsked: [], savedAt: '' });
  await J.boot();
  assert.equal(h3.mon.calls.length, 0);
  await J.tick();
  assert.equal(h3.drive.run('cccccc-1').status, 'done');
  assert.deepEqual(h3.mon.calls.map((c) => c.op), ['read', 'write']);
});

test('daily default 500 and per-run cap floor(daily / cost): 250 at cost 2, 166 at cost 3', async (t) => {
  t.after(restore);
  assert.equal(R.DAILY_DEFAULT, 500);
  assert.equal(R.dailyCalls({}), 500);
  assert.equal(R.dailyCalls({ LEADS_BULK_DAILY_CALLS: '' }), 500);
  assert.equal(R.dailyCalls({ LEADS_BULK_DAILY_CALLS: '800' }), 800);
  assert.equal(R.dailyCalls({ LEADS_BULK_DAILY_CALLS: '0' }), null);
  assert.equal(R.perRunCap({}, 'owner'), 250);
  assert.equal(R.perRunCap({}, 'next'), 250);
  assert.equal(R.perRunCap({}, 'unreviewed'), 166);
  assert.equal(R.perRunCap({ LEADS_BULK_DAILY_CALLS: 'x' }, 'owner'), null);
  // through start(): 251 leads refused with max 250, 250 accepted (DAILY_CALLS unset)
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), seen: 0 }));
  const h = setup({ leads: {}, env: { LEADS_BULK_DAILY_CALLS: undefined } });
  delete h.env.LEADS_BULK_DAILY_CALLS;
  await J.boot();
  const r = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: many(251) } });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'too-many'); assert.equal(r.body.max, 250);
  const ok = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: many(250) } });
  assert.equal(ok.status, 202);
  // STOP_AT_TOTAL unset: refused (fails closed) even with the daily default
  const h2 = setup({ leads: {} });
  delete h2.env.LEADS_BULK_DAILY_CALLS; delete h2.env.LEADS_BULK_STOP_AT_TOTAL;
  await J.boot();
  const r2 = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: many(1) } });
  assert.equal(r2.status, 409); assert.equal(r2.body.why, 'not-set');
});

test('restart: a waiting classify run keeps its reason on file and starts by itself; the reason leaves the file at the end', async (t) => {
  t.after(restore);
  const leads = { 1: lead('1') };
  const h = setup({ leads });
  h.drive.put(S.runPath('ffffff-1'), { v: 1, id: 'ffffff-1', kind: 'classify', params: { target: 'future' }, reason: 'Maybe next year', byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'waiting', calls: {}, email: { state: 'none', lines: [] }, leads: [{ id: '1', seenRev: 0, ownerSeen: '', st: 'todo' }] });
  h.drive.put(S.QUEUE, { v: 1, order: ['ffffff-1'], stopAsked: [], savedAt: '' });
  await J.boot();
  assert.equal(h.mon.calls.length, 0, 'boot itself makes no Monday call');
  await J.tick();
  await settle();
  const run = h.drive.run('ffffff-1');
  assert.equal(run.status, 'done');
  assert.equal(run.leads[0].st, 'written');
  assert.ok(String(leads['1'].cols.leadPlan).includes('Maybe next year'), 'the reason from the file was written');
  assert.equal(run.reason, '', 'blanked when the run ended');
  // a classify run cut off mid-way (stale 'running') is closed, never restarted, even with its reason on file
  const h2 = setup({ leads: { 1: lead('1'), 2: lead('2') } });
  h2.drive.put(S.runPath('ffffff-2'), { v: 1, id: 'ffffff-2', kind: 'classify', params: { target: 'future' }, reason: 'Maybe next year', byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'running', heartbeatAt: new Date(T0 - 6 * 60e3).toISOString(), calls: {}, email: { state: 'none', lines: [] }, leads: [{ id: '1', seenRev: 0, ownerSeen: '', st: 'written' }, { id: '2', seenRev: 0, ownerSeen: '', st: 'todo' }] });
  h2.drive.put(S.QUEUE, { v: 1, order: ['ffffff-2'], stopAsked: [], savedAt: '' });
  await J.boot();
  await J.tick();
  const r2 = h2.drive.run('ffffff-2');
  assert.equal(r2.status, 'stopped'); assert.equal(r2.stopCode, 'restart');
  assert.equal(r2.reason, '');
  assert.equal(h2.mon.writes().length, 0);
});

test('switch off: a waiting Undo still runs to the end; a new bulk start is refused', async (t) => {
  t.after(restore);
  const leads = { 1: lead('1'), 2: lead('2') };
  const h = setup({ leads });
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: [{ id: '1', seen: 0 }, { id: '2', seen: 0 }] });
  assert.equal(leads['1'].cols.leadOwner, 'Gauri');
  // the Undo is waiting behind a run in hand when the switch goes off
  J._state().running = true;
  const u = await J.undo({ actor: MEL, runId: r.body.run.id });
  assert.equal(u.status, 202);
  assert.equal(h.drive.run(u.body.run.id).status, 'waiting');
  J._state().running = false;
  h.newLook = false;
  const refused = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Arpit', leads: [{ id: '1', seen: 0 }] } });
  assert.equal(refused.status, 409); assert.equal(refused.body.why, 'not-set');
  await J.tick();
  await settle();
  const ur = h.drive.run(u.body.run.id);
  assert.equal(ur.status, 'done');
  assert.deepEqual(ur.leads.map((l) => l.st), ['restored', 'restored']);
  assert.equal(leads['1'].cols.leadOwner, ''); assert.equal(leads['2'].cols.leadOwner, '');
});

test('boot: a waiting classify run has no reason after a restart (an old file without one) -> closed, nothing written', async (t) => {
  t.after(restore);
  const h = setup({ leads: { 1: lead('1') } });
  h.drive.put(S.runPath('dddddd-1'), { v: 1, id: 'dddddd-1', kind: 'classify', params: { target: 'future' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'waiting', calls: {}, email: { state: 'none', lines: [] }, leads: [{ id: '1', seenRev: 0, ownerSeen: '', st: 'todo' }] });
  h.drive.put(S.QUEUE, { v: 1, order: ['dddddd-1'], stopAsked: [], savedAt: '' });
  await J.boot();
  await J.tick();
  assert.equal(h.drive.run('dddddd-1').status, 'stopped');
  assert.equal(h.mon.calls.length, 0);
});

test('email: owed -> sent once; not sent while the switch is off or Stop all is on', async (t) => {
  t.after(restore);
  const owed = (id) => ({ v: 1, id, kind: 'ncsf', params: { target: 'no-fit' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'done', endedAt: new Date(T0).toISOString(), calls: {}, email: { state: 'owed', lines: ['1'] }, leads: [{ id: '1', st: 'written' }] });
  let h = setup({ leads: { 1: lead('1') } });
  h.newLook = false;
  h.drive.put(S.runPath('eeeeee-1'), owed('eeeeee-1'));
  await J.boot();
  assert.equal(h.emails.length, 0);
  h = setup({ leads: { 1: lead('1') } });
  h.drive.put(S.runPath('eeeeee-2'), owed('eeeeee-2'));
  h.drive.put(S.CONTROL, { v: 1, stopAll: { on: true }, savedAt: '' });
  await J.boot();
  assert.equal(h.emails.length, 0);
  h = setup({ leads: { 1: lead('1') } });
  h.drive.put(S.runPath('eeeeee-3'), owed('eeeeee-3'));
  await J.boot();
  assert.equal(h.emails.length, 1);
  assert.equal(h.drive.run('eeeeee-3').email.state, 'sent');
  J._reset();
  await J.boot();
  assert.equal(h.emails.length, 1, 'sent once');
});

// ── Clean-up ─────────────────────────────────────────────────────────────────

test('clean-up: 3 a.m. Toronto across both clock changes; deletes only lead-bulk files after 30 days; skips a run with Undo running; never emails; any switch', async (t) => {
  t.after(restore);
  const na = require('../src/services/needsAttentionService');
  assert.equal(na.isTorontoHour(3, Date.parse('2026-07-01T07:30:00Z')), true, 'summer (EDT, UTC-4)');
  assert.equal(na.isTorontoHour(3, Date.parse('2026-12-01T08:30:00Z')), true, 'winter (EST, UTC-5)');
  assert.equal(na.isTorontoHour(3, Date.parse('2026-03-08T07:30:00Z')), true, 'spring-forward day 3:30 EDT');
  assert.equal(na.isTorontoHour(3, Date.parse('2026-11-01T08:30:00Z')), true, 'fall-back day 3:30 EST');
  const h = setup({});
  h.newLook = false;
  J.io.isTorontoHour = (hr, ms) => na.isTorontoHour(hr, ms);
  const end = (days) => new Date(T0 - days * 86400000).toISOString();
  const mk = (id, extra) => ({ v: 1, id, kind: 'owner', byEmail: 'm@x', createdAt: end(40), status: 'done', leads: [], calls: {}, email: { state: 'owed', lines: [] }, ...extra });
  h.drive.put(S.runPath('old111-1'), mk('old111-1', { endedAt: end(31) }));
  h.drive.put(S.runPath('old111-u'), mk('old111-u', { kind: 'undo', undoOf: 'old111-1', endedAt: end(31) }));
  h.drive.put(S.runPath('new222-1'), mk('new222-1', { endedAt: end(29) }));
  h.drive.put(S.runPath('old333-1'), mk('old333-1', { endedAt: end(31) }));
  h.drive.put(S.runPath('old333-u'), mk('old333-u', { kind: 'undo', undoOf: 'old333-1', status: 'running', endedAt: '' }));
  h.drive.put(S.QUEUE, { v: 1, order: [], stopAsked: [], savedAt: '' });
  h.clock.t = Date.parse('2026-12-21T12:00:00Z');   // 7 a.m. Toronto: nothing
  assert.deepEqual(await J.cleanup(), { skipped: 'hour' });
  h.clock.t = T0;   // keep the ages, act as if 3 a.m.
  J.io.isTorontoHour = () => true;
  const out = await J.cleanup();
  assert.deepEqual(out.deleted.sort(), ['old111-1', 'old111-u']);
  assert.ok(h.drive.deleted.every((p) => p.startsWith('TDOT System/lead-bulk/run-')));
  assert.equal(h.emails.length, 0);
  assert.equal(h.mon.calls.length, 0);
  // the next night, 30 days + 1 night later: all ended runs gone
  h.clock.t = T0 + 32 * 86400000;
  h.drive.put(S.runPath('old333-u'), mk('old333-u', { kind: 'undo', undoOf: 'old333-1', status: 'done', endedAt: end(31) }));
  await J.cleanup();
  assert.deepEqual([...h.drive.files.keys()].filter((k) => k.includes('/run-')), []);
});

test('oneDriveService: the bulk helpers refuse any path outside TDOT System/lead-bulk/', async () => {
  const od = require('../src/services/oneDriveService');
  assert.equal(od.leadBulkPathOk('TDOT System/lead-bulk/run-abc123-1.json'), true);
  for (const p of ['TDOT System/consult-notes-index.json', 'TDOT System/lead-bulk/../x.json', 'Client Documents/a.json', 'TDOT System/lead-bulk/sub/x.json', 'TDOT System/lead-bulk/..'])
    assert.equal(od.leadBulkPathOk(p), false, p);
  await assert.rejects(() => od.deleteSystemFile('TDOT System/monday-call-meter.json'), /only a file under/);
  assert.equal(od.leadBulkPathOk('TDOT System/lead-bulk', { folder: true }), true);
});

// ── Logs ─────────────────────────────────────────────────────────────────────

test('logs: run id, lead id and a code only — no names, emails, phones, plan text or reason', async (t) => {
  t.after(restore);
  const h = setup({ leads: { 1: lead('1', { fullName: 'Priya Secretname', email: 'priya@example.com', phone: '4165550000' }) } });
  await startRun(h, { action: 'classify', target: 'future', reason: 'Secret reason text', leads: [{ id: '1', seen: 0 }] });
  const all = h.logs.join('\n');
  for (const bad of ['Secretname', 'priya@', '4165550000', 'Secret reason', 'mel@example.com', 'Melanie']) assert.ok(!all.includes(bad), bad);
  assert.ok(h.logs.length > 0);
});

// ── Routes ───────────────────────────────────────────────────────────────────

function fakeRes() {
  const res = { code: 200, body: null, headers: {} };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  return res;
}

test('routes: switch off / not allowed = unknown path (next); no Monday sign-in -> 401; Stop all named admins only', async () => {
  const LB = require('./helpers/leadListBoard');
  const BR = require('../src/routes/leadsPortalBulkRoutes');
  const calls = [];
  const jobs = { status: async () => ({ ready: true, runs: [] }), start: async (a) => { calls.push(a); return { status: 202, body: {} }; }, stopAll: async () => ({ status: 200, body: {} }) };
  const mw = BR.router({ staff: (req) => req._s, jobs, isAdminEmail: (e) => e === 'admin@example.com' });
  const go = (req) => new Promise((resolve) => {
    const res = fakeRes();
    const done = () => resolve({ next: true, res });
    res.json = (b) => { res.body = b; resolve({ next: false, res }); return res; };
    mw(Object.assign({ method: 'GET', url: '/status', headers: {}, body: undefined }, req), res, done);
  });
  await LB.withEnv({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, async () => {
    const r = await go({ method: 'POST', url: '/', _s: { name: 'M', email: 'm@example.com' } });
    assert.equal(r.next, true, 'off: the bulk addresses are unknown paths');
  });
  await LB.withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: null }, async () => {
    const rs = await go({ method: 'GET', url: '/status', _s: null });
    assert.equal(rs.res.body.canChange, false);
    const r = await go({ method: 'POST', url: '/stop-all', _s: null, body: { on: true }, headers: { 'content-type': 'application/json' } });
    assert.equal(r.res.code, 401); assert.equal(r.res.body.error, W.SIGN_IN_CHANGE);
    const r2 = await go({ method: 'POST', url: '/stop-all', _s: { name: 'M', email: 'm@example.com' }, body: { on: true } });
    assert.equal(r2.res.code, 403);
    const r3 = await go({ method: 'POST', url: '/stop-all', _s: { name: 'A', email: 'admin@example.com' }, body: { on: true } });
    assert.equal(r3.res.code, 200);
  });
  await LB.withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'v@example.com' }, async () => {
    const r = await go({ method: 'GET', url: '/status', _s: { name: 'X', email: 'x@example.com' } });
    assert.equal(r.next, true, 'preview: a person not on the list gets an unknown path');
  });
});

test('load order: each route file alone in a fresh cache, both orders; route files require services only', () => {
  const fs = require('fs');
  const path = require('path');
  const files = ['../src/routes/leadsPortalBulkRoutes.js', '../src/routes/leadsPortalRoutes.js', '../src/routes/leadsPortalBulkUi.js'];
  const clear = () => { for (const k of Object.keys(require.cache)) if (k.includes(path.join('src', 'routes', 'leadsPortal'))) delete require.cache[k]; };
  for (const order of [files, files.slice().reverse()]) { clear(); for (const f of order) assert.ok(require(f)); }
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/leadsPortalBulkRoutes.js'), 'utf8');
  const reqs = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(reqs.every((r) => !r.startsWith('./')), 'no route file requires another route file: ' + reqs.join(', '));
});

test('page UI: bar buttons greyed with the approved sentence; status strip HTML; leads as ticked', () => {
  const B = require('../src/routes/leadsPortalBulkUi');
  global.lpxEsc = require('../src/routes/leadsPortalUi').lpxEsc;
  try {
    const h = B.lpbStatusHtml({ runs: [{ id: 'r1', lines: ['Done — 8 leads changed.', 'x'], undo: true, retry: ['5'] }], admin: true, stopAll: false }, W);
    assert.ok(h.includes('data-lpb-undo="r1"') && h.includes('>Undo<') && h.includes('Try these again') && h.includes(W.BK_STOP_ALL));
    assert.ok(!B.lpbStatusHtml({ runs: [], admin: false }, W));
  } finally { delete global.lpxEsc; }
  assert.deepEqual(B.lpbLeadsOf({ 5: { seen: 2, ownerSeen: 'A' } }), [{ id: '5', seen: 2, ownerSeen: 'A' }]);
  assert.equal(B.lpbBusy({ runs: [{ status: 'running' }] }), true);
  for (const f of B.LPB_FUNCTIONS) {
    const t2 = f.toString();
    assert.ok(!t2.includes('`') && !t2.includes('${'), f.name + ': no template text');
    assert.ok(!/matchMedia|innerWidth/.test(t2), f.name + ': no width tests');
  }
  const html = B.barButtonsHtml((v) => v, W);
  assert.ok(html.includes('Assign owner') && html.includes('Set next action') && html.includes('Classify'));
});

// ── Review fixes ─────────────────────────────────────────────────────────────

test('review: Monday down during an Undo ends it (stopped), and 3 ticks make 0 further Monday calls', async (t) => {
  t.after(restore);
  const leads = { 1: lead('1'), 2: lead('2'), 3: lead('3'), 4: lead('4') };
  const h = setup({ leads });
  const r = await startRun(h, { action: 'owner', owner: 'Gauri', leads: ['1', '2', '3', '4'].map((id) => ({ id, seen: 0, ownerSeen: '' })) });
  h.mon.hooks.read = async () => { throw new Error('Internal server error'); };
  const u = await J.undo({ actor: MEL, runId: r.body.run.id });
  await settle();
  const ur = h.drive.run(u.body.run.id);
  assert.equal(ur.status, 'stopped');
  assert.equal(ur.stopCode, 'monday-down');
  const n = h.mon.calls.length;
  for (let i = 0; i < 3; i++) { h.clock.t += 60000; await J.tick(); await settle(); }
  assert.equal(h.mon.calls.length, n, 'no retry loop outside the budget');
  // pressing Undo again makes a new Undo for the leads still not settled
  h.mon.hooks.read = null;
  const u2 = await J.undo({ actor: MEL, runId: r.body.run.id });
  await settle();
  assert.equal(h.drive.run(u2.body.run.id).status, 'done');
  assert.equal(leads['1'].cols.leadOwner, '');
});

test('review: a classify run closed by a restart says why; too many leads refused; no recipients is not "sent"', async (t) => {
  t.after(restore);
  let h = setup({ leads: { 1: lead('1') } });
  h.drive.put(S.runPath('dddddd-2'), { v: 1, id: 'dddddd-2', kind: 'classify', params: { target: 'future' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'waiting', calls: {}, email: { state: 'none', lines: [] }, leads: [{ id: '1', seenRev: 0, ownerSeen: '', st: 'todo' }] });
  h.drive.put(S.QUEUE, { v: 1, order: ['dddddd-2'], stopAsked: [], savedAt: '' });
  await J.boot(); await J.tick(); await settle();
  const st = await J.status({ actor: MEL });
  assert.ok(st.runs.find((x) => x.id === 'dddddd-2').lines.includes(W.BK_RESTART_CLOSED));

  h = setup({ leads: {}, env: { LEADS_BULK_DAILY_CALLS: '4' } });
  await J.boot();
  const big = await J.start({ actor: MEL, request: { action: 'owner', owner: 'Gauri', leads: ['1', '2', '3'].map((id) => ({ id, seen: 0, ownerSeen: '' })) } });
  assert.equal(big.status, 400);
  assert.equal(big.body.code, 'too-many');
  assert.equal(big.body.error, W.BK_TOO_MANY);
  assert.equal(h.drive.files.size, 0, 'no file made');

  h = setup({ leads: { 1: lead('1') } });
  J.io.teamEmails = () => [];
  h.drive.put(S.runPath('eeeeee-9'), { v: 1, id: 'eeeeee-9', kind: 'ncsf', params: { target: 'no-fit' }, byName: 'Melanie', byEmail: 'mel@example.com', createdAt: new Date(T0).toISOString(),
    status: 'done', endedAt: new Date(T0).toISOString(), calls: {}, email: { state: 'owed', lines: ['1'] }, leads: [{ id: '1', st: 'written' }] });
  await J.boot();
  assert.equal(h.emails.length, 0);
  assert.equal(h.drive.run('eeeeee-9').email.state, 'no-recipients');
});

test('review: boot is not retried by the tick while the switch is off', async (t) => {
  t.after(restore);
  const h = setup({});
  h.drive.fail.read = () => true;
  S.io.list = async () => { h.lists = (h.lists || 0) + 1; throw new Error('down'); };
  await J.boot();
  h.newLook = false;
  await J.tick(); await J.tick();
  assert.equal(h.lists, 1);
});

test('review: UI status strip — stop-all line for everyone, status only on the first line', () => {
  const UI = require('../src/routes/leadsPortalBulkUi');
  global.lpxEsc = (v) => String(v == null ? '' : v).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  try {
    assert.ok(UI.lpbStatusHtml({ runs: [], stopAll: true, admin: false }, W).includes(W.BK_REFUSED['stop-all']));
    assert.ok(!UI.lpbStatusHtml({ runs: [], stopAll: true, admin: false }, W).includes('lpb-stopall'));
    const h = UI.lpbStatusHtml({ runs: [{ id: 'a', lines: ['<img onerror=x>', 'b'], stop: true }] }, W);
    assert.ok(h.includes('<span role="status" aria-live="polite">&lt;img onerror=x&gt;</span>'));
    assert.ok(!UI.LPB_HTML.includes('aria-live'));
  } finally { delete global.lpxEsc; }
});
