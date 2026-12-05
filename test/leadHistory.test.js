'use strict';

// The quiet lead history recorder (Round 3 step 3, Faran 2026-12-05): once an hour it writes down what it newly
// sees on the two copies the app already holds — lead ids and times only — in ONE OneDrive file. LEAD_HISTORY
// off (the default) = nothing at all. No network here: the copies and the file are fakes behind the io seam.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const LH = require('../src/services/leadHistoryService');

const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-07T15:29:00Z');        // a Monday, 10:29 in Toronto — the first check
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => JSON.parse(JSON.stringify(v));

const act = (o = {}) => ({ invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null, ...o });
const lead = (id, o = {}) => ({ id: String(id), name: `Made-up Lead ${id}`, fullName: `Made-up Lead ${id}`, createdAt: iso(T0 - 3 * DAY), bookingStatus: 'Not Yet', ...o });

function withSwitch(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEAD_HISTORY'), old = process.env.LEAD_HISTORY;
  if (value === undefined) delete process.env.LEAD_HISTORY; else process.env.LEAD_HISTORY = value;
  const back = () => { if (had) process.env.LEAD_HISTORY = old; else delete process.env.LEAD_HISTORY; };
  let r;
  try { r = fn(); } catch (err) { back(); throw err; }
  if (r && typeof r.then === 'function') return r.then((v) => { back(); return v; }, (err) => { back(); throw err; });
  back(); return r;
}

/**
 * A fake world: the two copies and the OneDrive file. The file is kept as TEXT with a version number for its
 * eTag, and the fake write refuses exactly as writeJsonFile does (no etag = only when there is no file; an
 * etag = only over that version).
 */
function world(o = {}) {
  const w = {
    now: T0, leads: [], notes: new Map(), notesAt: T0 - 5 * MIN, needsFull: false, capped: false, copyAge: 2 * MIN, noCopy: false,
    text: null, ver: 0, reads: 0, writes: [], logs: [], warns: [], copyAsks: 0, noteAsks: 0, beforeWrite: null, readError: null, writeError: null,
    ...o,
  };
  const orig = { ...LH.io };
  Object.assign(LH.io, {
    now: () => w.now,
    leadCopy: () => { w.copyAsks++; return w.noCopy ? null : { leads: w.leads, at: w.now - w.copyAge, ageMs: w.copyAge }; },
    notesState: () => { w.noteAsks++; return { at: w.notesAt, needsFull: w.needsFull, capped: w.capped }; },
    activityFor: (id) => w.notes.get(String(id)) || null,
    read: async () => {
      w.reads++;
      if (w.readError) throw w.readError;
      if (w.text == null) return null;
      let data; try { data = JSON.parse(w.text); } catch (_) { data = undefined; }
      if (!data || typeof data !== 'object' || Array.isArray(data)) { const e = new Error('not a JSON object'); e.corrupt = true; throw e; }
      return { data, etag: `v${w.ver}` };
    },
    write: async (data, etag) => {
      if (w.beforeWrite) { const f = w.beforeWrite; w.beforeWrite = null; f(); }
      if (w.writeError) throw w.writeError;
      const ok = etag ? (w.text != null && etag === `v${w.ver}`) : w.text == null;
      if (!ok) { const e = new Error('changed meanwhile'); e.conflict = true; throw e; }
      w.text = JSON.stringify(data); w.ver++; w.writes.push({ etag, data: clone(data) });
      return { etag: `v${w.ver}` };
    },
    log: (m) => w.logs.push(m), warn: (m) => w.warns.push(m),
  });
  w.file = () => JSON.parse(w.text);
  w.done = () => { Object.assign(LH.io, orig); LH._reset(); };
  return w;
}
const record = (fn) => withSwitch('record', fn);

// ─── The switch ──────────────────────────────────────────────────────────────

test('the switch: only "record" switches it on — unset, off and anything unknown are off', () => {
  for (const v of [undefined, '', 'off', 'OFF', 'on', '1', 'true', 'yes', 'recording', 'report']) withSwitch(v, () => assert.equal(LH.mode(), 'off', JSON.stringify(v)));
  for (const v of ['record', ' Record ', 'RECORD']) withSwitch(v, () => assert.equal(LH.mode(), 'record', JSON.stringify(v)));
});

test('switch off: a check and the status read NOTHING — not the copies, not the file — and write nothing', async () => {
  const orig = { ...LH.io };
  const touched = [];
  for (const k of Object.keys(LH.io)) LH.io[k] = (...a) => { touched.push(k); return orig[k](...a); };
  try {
    for (const v of [undefined, 'off', 'on']) {
      await withSwitch(v, async () => {
        assert.deepEqual(await LH.runOnce(), { ok: true, outcome: 'off' });
        assert.deepEqual(await LH.tick(), { ok: true, outcome: 'off' });
        const st = await LH.status();
        assert.equal(st.mode, 'off');
        assert.equal(st.line, 'Lead history: switched off (LEAD_HISTORY). Nothing is read or written.');
      });
    }
    assert.deepEqual(touched, [], 'no side effect of any kind while off');
  } finally { Object.assign(LH.io, orig); LH._reset(); }
});

test('the scheduler: one hourly job at an odd minute nobody else uses, and it returns before any work while off', () => {
  const src = fs.readFileSync(require.resolve('../src/services/scheduler.js'), 'utf8');
  const m = /cron\.schedule\('(\d+) \* \* \* \*', \(\) => \{\s*const lh = require\('\.\/leadHistoryService'\);\s*if \(lh\.mode\(\) !== 'record'\) return;\s*lh\.tick\(\)/.exec(src);
  assert.ok(m, 'registered, with the switch checked first');
  const minute = Number(m[1]);
  assert.equal(minute % 2, 1, 'an odd minute');
  assert.equal((src.match(/lh\.tick\(/g) || []).length, 1, 'one job only');
  assert.equal((src.match(/leadHistoryService/g) || []).length, 2, 'named twice: the job, and the boot line that is printed only while on');
  // No other job fires at that minute.
  const fires = (expr) => {
    const f = expr.split(' ')[0];
    return f.split(',').some((part) => {
      const mm = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part); if (!mm) return true;
      const [lo, hi] = mm[1] === '*' ? [0, 59] : mm[1].includes('-') ? mm[1].split('-').map(Number) : [Number(mm[1]), mm[2] ? 59 : Number(mm[1])];
      const step = mm[2] ? Number(mm[2]) : 1;
      return minute >= lo && minute <= hi && (minute - lo) % step === 0;
    });
  };
  const all = [...src.matchAll(/cron\.schedule\('([^']+)'/g)].map((x) => x[1]);
  assert.ok(all.length > 15);
  assert.deepEqual(all.filter(fires), [`${minute} * * * *`], 'the minute is its own');
  assert.match(LH.statusLine({ mode: 'record', exists: false }), new RegExp(`hourly at :${minute}\\)`), 'the status line names the same minute');
});

// ─── When a check is skipped ─────────────────────────────────────────────────

test('a check is skipped — no file read, no write — unless the notes copy is ready and recent and the lead copy is under 20 minutes old', async () => {
  const cases = [
    [{ notesAt: 0 }, 'the notes copy is not ready yet'],
    [{ notesAt: T0 - 25 * MIN }, 'the notes copy was last read more than 22 minutes ago'],     // two 10-minute reads missed
    [{ needsFull: true }, 'the notes copy is waiting for a full re-read'],
    [{ noCopy: true }, 'there is no Lead Board copy yet'],
    [{ copyAge: 20 * MIN }, 'the Lead Board copy is 20 minutes old or more'],
    [{ copyAge: 3 * HOUR }, 'the Lead Board copy is 20 minutes old or more'],
  ];
  for (const [o, why] of cases) {
    const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' })], ...o });
    try {
      const r = await record(() => LH.runOnce());
      assert.deepEqual(r, { ok: true, outcome: 'skipped', reason: why });
      assert.equal(w.reads, 0, `${why}: the file is not even read`);
      assert.equal(w.writes.length, 0, `${why}: nothing written`);
      assert.equal(w.text, null);
      const st = await record(() => LH.status());
      assert.match(st.line, new RegExp(`last check here skipped: ${why}\\.$`));
    } finally { w.done(); }
  }
  // Just inside both limits: it runs.
  const w = world({ notesAt: T0 - 15 * MIN, copyAge: 20 * MIN - 1 });   // one notes read missed: still recent
  try { assert.equal((await record(() => LH.runOnce())).outcome, 'ok'); assert.equal(w.writes.length, 1); } finally { w.done(); }
});

test('a notes copy that stopped at its page cap is logged; the check still runs', async () => {
  const w = world({ capped: true });
  try {
    assert.equal((await record(() => LH.runOnce())).outcome, 'ok');
    assert.equal(w.warns.filter((m) => /stopped at its page cap/.test(m)).length, 1);
  } finally { w.done(); }
});

// ─── The first check is a baseline; later checks are events ──────────────────

test('the first check starts the file and stamps a BASELINE, not events; the next check stamps events with the time of the check before', async () => {
  const w = world();
  w.leads = [
    lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00', consultAgreementSigned: '2026-11-30', preConsultSubmitted: 'Yes', squareConsultTxnId: 'made-up-txn' }),
    lead(1002, { bookingInvite: 'Sent', inviteSentAt: '2026-11-28' }),
    lead(1003, { webinar: 'Yes', webinarAt: '2026-12-02T16:00:00Z' }),
    lead(1004, { outcome: 'Follow-Up', followUpDate: '2026-12-10' }),
    lead(1005),                                               // nothing to say: not listed
  ];
  w.notes.set('1002', act({ invites: [T0 - 9 * DAY] }));
  try {
    const r1 = await record(() => LH.runOnce());
    assert.deepEqual(r1, { ok: true, outcome: 'ok', added: 6, wrote: true });
    assert.equal(w.writes[0].etag, '', 'a new file is written create-only');
    const f1 = w.file();
    assert.equal(f1.version, 1); assert.equal(f1.startedAt, iso(T0)); assert.equal(f1.checkedAt, iso(T0));
    assert.deepEqual(Object.keys(f1.leads).sort(), ['1001', '1002', '1003', '1004']);
    assert.deepEqual(f1.leads['1001'], {
      bk: [{ slot: '2026-12-01 10:00', seen: iso(T0), how: 'baseline', prev: null }],
      at: [{ slot: '2026-12-01 10:00', ready: 'ready', paid: 'app', seen: iso(T0), how: 'baseline', prev: null }],
    });
    assert.deepEqual(f1.leads['1002'], {
      fa: { at: iso(T0 - 9 * DAY), k: 'invite', how: 'baseline', prev: null },
      exp: [{ at: iso(T0 - 2 * DAY), seen: iso(T0), how: 'baseline', prev: null }],
    });
    assert.deepEqual(f1.leads['1003'], { web: [{ at: '2026-12-02T16:00:00.000Z', seen: iso(T0), how: 'baseline', prev: null }] });
    assert.deepEqual(f1.leads['1004'], { fu: [{ due: '2026-12-10', seen: iso(T0), how: 'baseline', prev: null }] });
    for (const e of Object.values(f1.leads)) for (const v of Object.values(e)) for (const st of [].concat(v)) assert.equal(st.how, 'baseline');

    // An hour later: lead 1005 got its first remark and booked; a new lead was invited.
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    w.leads = w.leads.map((l) => (l.id === '1005' ? { ...l, bookingStatus: 'Booked', bookedSlot: '2026-12-15 14:00' } : l)).concat([lead(1006, { bookingInvite: 'Sent', inviteSentAt: '2026-12-07' })]);
    w.notes.set('1005', act({ remark: { label: 'Made-up remark', by: 'Made-up Staff', at: T0 + 20 * MIN, text: 'made-up text' } }));
    w.notes.set('1006', act({ invites: [T0 + 31 * MIN] }));
    const r2 = await record(() => LH.runOnce());
    assert.deepEqual(r2, { ok: true, outcome: 'ok', added: 3, wrote: true });
    assert.equal(w.writes[1].etag, 'v1', 'an existing file is written only over the version that was read');
    const f2 = w.file();
    assert.equal(f2.startedAt, iso(T0), 'recording since never moves'); assert.equal(f2.checkedAt, iso(T0 + HOUR));
    assert.deepEqual(f2.leads['1005'], {
      fa: { at: iso(T0 + 20 * MIN), k: 'remark', how: 'note', prev: iso(T0) },
      bk: [{ slot: '2026-12-15 14:00', seen: iso(T0 + HOUR), how: 'seen', prev: iso(T0) }],
    });
    assert.deepEqual(f2.leads['1006'], { fa: { at: iso(T0 + 31 * MIN), k: 'invite', how: 'note', prev: iso(T0) } });
    for (const id of ['1001', '1002', '1003', '1004']) assert.deepEqual(f2.leads[id], f1.leads[id], 'the baseline is never rewritten');
  } finally { w.done(); }
});

// ─── The edit is safe to apply again ─────────────────────────────────────────

test('the edit is idempotent: applied again to its own result it adds nothing and asks for no write', () => {
  const leads = [
    lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' }),
    lead(1002, { bookingInvite: 'Sent', inviteSentAt: '2026-11-28', outcome: 'Follow-Up', followUpDate: '2026-12-09', webinar: 'Yes', webinarAt: '2026-12-02T16:00:00Z' }),
  ];
  const notes = new Map([['1002', act({ invites: [T0 - 9 * DAY], remark: { label: 'x', by: 'y', at: T0 - DAY, text: 'z' } })]]);
  const af = (id) => notes.get(id) || null;
  const data = LH.freshFile(T0);
  const a = LH.applyCheck(data, leads, af, T0);
  assert.equal(a.changed, true); assert.equal(a.baseline, true); assert.ok(a.added >= 5);
  const once = JSON.stringify(data);
  const b = LH.applyCheck(data, leads, af, T0);
  assert.deepEqual({ changed: b.changed, added: b.added }, { changed: false, added: 0 });
  assert.equal(JSON.stringify(data), once, 'byte for byte the same');
  // The same hour again on a later run (events this time), twice.
  const later = T0 + HOUR;
  leads[0] = { ...leads[0], bookedSlot: '2026-12-20 09:00' };
  LH.applyCheck(data, leads, af, later);
  const twice = JSON.stringify(data);
  assert.deepEqual(LH.applyCheck(data, leads, af, later).changed, false);
  assert.equal(JSON.stringify(data), twice);
  // A check with nothing new still moves "last good check" — unless another check ran moments ago (a second app copy).
  assert.equal(LH.applyCheck(data, leads, af, later + 9 * MIN).changed, false);
  assert.equal(JSON.parse(JSON.stringify(data)).checkedAt, iso(later));
  const c = LH.applyCheck(data, leads, af, later + HOUR);
  assert.deepEqual({ changed: c.changed, added: c.added }, { changed: true, added: 0 });
  assert.equal(data.checkedAt, iso(later + HOUR));
});

test('a change made meanwhile: the file is read again and the edit re-applied — nothing is lost, nothing doubled', async () => {
  const w = world();
  w.leads = [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' }), lead(1002, { webinar: 'Yes', webinarAt: '2026-12-03T16:00:00Z' })];
  try {
    await record(() => LH.runOnce());                        // the baseline
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    w.leads = [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-22 11:00' }), w.leads[1], lead(1003, { bookingStatus: 'Booked', bookedSlot: '2026-12-23 12:00' })];
    // The file changes between this check's read and its write: the same 1001 change is already in it, and lead
    // 1009 that this copy does not hold. Its "last good check" is NOT moved (a check by the other app copy moments
    // ago is the next-but-one test: there this check stands back) — so the edit is applied again to what is there.
    w.beforeWrite = () => {
      const d = w.file();
      d.leads['1001'].bk.push({ slot: '2026-12-22 11:00', seen: iso(w.now), how: 'seen', prev: iso(T0) });
      d.leads['1009'] = { bk: [{ slot: '2026-12-24 09:00', seen: iso(w.now), how: 'seen', prev: iso(T0) }] };
      w.text = JSON.stringify(d); w.ver++;
    };
    const readsBefore = w.reads;
    const r = await record(() => LH.runOnce());
    assert.deepEqual(r, { ok: true, outcome: 'ok', added: 1, wrote: true });
    assert.equal(w.reads - readsBefore, 2, 'read, refused, read again');
    const f = w.file();
    assert.equal(f.leads['1001'].bk.length, 2, 'the change both saw is there once');
    assert.ok(f.leads['1009'], 'the stamp written meanwhile is kept');
    assert.deepEqual(f.leads['1003'].bk.map((x) => x.slot), ['2026-12-23 12:00'], 'this copy\'s own stamp went in on the second try');
  } finally { w.done(); }
});

test('a second check moments after another (the other app copy during a deploy) finds nothing to add and writes nothing', async () => {
  const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' })] });
  try {
    assert.deepEqual(await record(() => LH.runOnce()), { ok: true, outcome: 'ok', added: 1, wrote: true });
    const stored = w.text;
    w.now = T0 + 40 * 1000;                                  // the other copy's :29 tick, seconds later
    assert.deepEqual(await record(() => LH.runOnce()), { ok: true, outcome: 'ok', added: 0, wrote: false });
    assert.equal(w.writes.length, 1); assert.equal(w.text, stored);
    // An hour on with nothing new: one small write, only to move "last good check".
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    assert.deepEqual(await record(() => LH.runOnce()), { ok: true, outcome: 'ok', added: 0, wrote: true });
    assert.equal(w.file().checkedAt, iso(T0 + HOUR));
    assert.deepEqual(w.file().leads, JSON.parse(stored).leads);
  } finally { w.done(); }
});

test('a file that keeps changing: 4 tries, then the check gives up without writing', async () => {
  const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' })] });
  try {
    await record(() => LH.runOnce());
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    const stored = w.text, readsBefore = w.reads;
    w.writeError = Object.assign(new Error('changed meanwhile'), { conflict: true });
    const r = await record(() => LH.runOnce());
    assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the history file could not be written' });
    assert.equal(w.reads - readsBefore, LH.WRITE_TRIES); assert.equal(LH.WRITE_TRIES, 4);
    assert.equal(w.text, stored);
  } finally { w.done(); }
});

// ─── The shape guard ─────────────────────────────────────────────────────────

test('a file that is not ours is left BYTE-IDENTICAL: a wrong-shape object, a version-2 file, no version, no leads, not an object', async () => {
  const good = { fa: { at: iso(T0 - DAY), k: 'invite', how: 'note', prev: null } };
  const cases = [
    [JSON.stringify({ version: 2, startedAt: iso(T0 - 9 * DAY), checkedAt: iso(T0 - HOUR), leads: { 1001: good }, somethingNewer: true }), 'the history file is version 2, not 1'],
    [JSON.stringify({ version: '1', leads: {} }), 'the history file has an unknown version'],
    [JSON.stringify({ leads: { 1001: good } }), 'the history file has an unknown version'],
    [JSON.stringify({ version: 1, startedAt: iso(T0 - DAY) }), 'the history file has no "leads" list'],
    [JSON.stringify({ version: 1, leads: [] }), 'the history file has no "leads" list'],
    [JSON.stringify({ recs: {}, version: 1, savedAt: 'x' }), 'the history file has no "leads" list'],      // another feature's file under our name
    ['[1,2,3]', 'the history file is not a JSON object'],
    ['', 'the history file is not a JSON object'],
    ['{"version":1,"leads":{', 'the history file is not a JSON object'],                                     // cut short
  ];
  for (const [text, why] of cases) {
    const w = world({ text, ver: 7, leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' })] });
    try {
      const r = await record(() => LH.runOnce());
      assert.deepEqual(r, { ok: false, outcome: 'stopped', reason: why });
      assert.equal(w.writes.length, 0, `${why}: nothing written`);
      assert.equal(w.text, text, `${why}: byte-identical`);
      assert.equal(w.ver, 7);
      assert.ok(w.warns.some((m) => m.includes('STOPPED')), 'the log says it stopped');
      const st = await record(() => LH.status());
      assert.equal(st.stopReason, why);
      assert.equal(st.line, `Lead history: STOPPED — ${why}. Nothing is written until the file is put right.`);
      assert.equal(w.text, text, 'the status never writes either');
    } finally { w.done(); }
  }
});

test('a file that cannot be read right now (an outage) is not "no file": nothing is written, the next hour tries again', async () => {
  const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' })] });
  try {
    w.readError = Object.assign(new Error('made-up outage text that must not be logged'), { response: { status: 503 } });
    const r = await record(() => LH.runOnce());
    assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the history file could not be read' });
    assert.equal(w.writes.length, 0); assert.equal(w.text, null);
    assert.ok(w.warns.some((m) => /status 503/.test(m)) && !w.warns.some((m) => /made-up outage/.test(m)), 'the log carries the status, never the message');
    const st = await record(() => LH.status());
    assert.match(st.line, /^Lead history: the history file could not be read just now · last check here did not finish: the history file could not be read\.$/);
    w.readError = null;
    assert.equal((await record(() => LH.runOnce())).outcome, 'ok');
  } finally { w.done(); }
});

test('an entry or a list inside the file that is not what we write is left as it is', () => {
  const data = { version: 1, startedAt: iso(T0 - DAY), checkedAt: iso(T0 - HOUR), leads: { 1001: 'someone typed here', 1002: { bk: 'not a list', fa: null } } };
  const leads = [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' }), lead(1002, { bookingStatus: 'Booked', bookedSlot: '2026-12-21 10:00', webinar: 'Yes', webinarAt: '2026-12-03T16:00:00Z' })];
  LH.applyCheck(data, leads, () => act({ invites: [T0 - 2 * HOUR] }), T0);
  assert.equal(data.leads['1001'], 'someone typed here');
  assert.equal(data.leads['1002'].bk, 'not a list');
  assert.equal(data.leads['1002'].fa, null, 'a first-action slot already there is never overwritten');
  assert.equal(data.leads['1002'].web.length, 1, 'the rest of that lead is still recorded');
});

// ─── Nothing personal is ever written ────────────────────────────────────────

test('no contact field is ever written: ids, times and fixed words only — never a name, an email, a phone, a token or typed text', async () => {
  const MARKS = ['Zzmarker', 'zz.marker@example.test', '+1 555 010 0199', 'TDOT-zzmarkertoken', 'zzfolderid', 'CL-2026-99999', 'zzremark', 'zz-typed-slot', 'zzlink', 'zzowner'];
  const w = world();
  const pii = {
    name: 'Zzmarker Person', fullName: 'Zzmarker Person', email: 'zz.marker@example.test', phone: '+1 555 010 0199', hasEmail: true,
    caseAccessToken: 'TDOT-zzmarkertoken', oneDriveFolderId: 'zzfolderid', clientAccountId: 'zzfolderid', clientId: 'CL-2026-99999',
    meetingLink: 'https://example.test/zzlink', leadOwner: 'zzowner', assignedConsultant: 'zzowner', referredBy: 'Zzmarker Friend',
    squareConsultTxnId: 'zzlink-txn', consultPayment: JSON.stringify({ kind: 'cash', by: 'zzowner', reference: 'zzlink', note: 'zzremark' }),
  };
  w.leads = [
    lead(1001, { ...pii, bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00 zz-typed-slot', bookingInvite: 'Sent', inviteSentAt: '2026-11-20', outcome: 'Follow-Up', followUpDate: '2026-12-03', webinar: 'Yes', webinarAt: '2026-11-25T15:00:00Z' }),
    lead(1002, { ...pii, squareConsultTxnId: '', bookingStatus: 'Booked', bookedSlot: 'call Zzmarker on Tuesday zz-typed-slot' }),
    lead(1003, { ...pii, squareConsultTxnId: '', consultPayment: '', meetingLink: '', bookingInvite: 'Sent', inviteSentAt: '2026-11-20' }),
    { ...lead(1004), id: 'Zzmarker', bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' },             // not a lead id: never a key
  ];
  // The copy's server-only contact record (a symbol on the lead) must not leak either.
  for (const l of w.leads) Object.defineProperty(l, Symbol('leadContact'), { value: { phone: '+1 555 010 0199', email: 'zz.marker@example.test', clientId: 'CL-2026-99999' }, enumerable: false });
  const remark = { label: 'Remark: zzremark', by: 'Zzmarker Staff', at: T0 - DAY, text: 'zzremark about Zzmarker' };
  w.notes.set('1001', act({ invites: [T0 - 12 * DAY], remark }));
  w.notes.set('1003', act({ invites: [T0 - 12 * DAY], remark }));
  try {
    await record(() => LH.runOnce());
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    w.leads[0] = { ...w.leads[0], bookedSlot: '2026-12-09 11:00', outcome: 'Retain' };                       // more stamps: a new booking, the follow-up ends
    await record(() => LH.runOnce());
    assert.equal(w.writes.length, 2);
    const text = w.text, st = await record(() => LH.status());
    for (const m of MARKS) {
      assert.ok(!text.toLowerCase().includes(m.toLowerCase()), `the file never carries "${m}"`);
      assert.ok(!JSON.stringify(st).toLowerCase().includes(m.toLowerCase()), `nor does the status ("${m}")`);
      assert.ok(![...w.logs, ...w.warns].join('\n').toLowerCase().includes(m.toLowerCase()), `nor the log ("${m}")`);
    }
    assert.ok(!/1001|1002|1003/.test(JSON.stringify(st)), 'the status carries no lead id');
    // Every key and every value in the file is one of the few we mean to write.
    const f = w.file();
    assert.deepEqual(Object.keys(f).sort(), ['checkedAt', 'leads', 'startedAt', 'version']);
    const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, SLOT = /^(\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?)?$/;
    const ALLOWED = {
      at: ISO, seen: ISO, prev: ISO, rem: ISO, ended: ISO, endedPrev: ISO, slot: SLOT, due: /^\d{4}-\d{2}-\d{2}$/,
      how: /^(note|seen|baseline)$/, k: /^(invite|remark)$/, by: /^(booked|outcome|moved|cleared)$/,
      ready: /^(ready|form|agreement|both|notsent|notasked)?$/, paid: /^(app|cash|e-transfer|square|invoice|other|waived)?$/,
    };
    let stamps = 0;
    for (const [id, e] of Object.entries(f.leads)) {
      assert.match(id, /^\d{4,20}$/);
      for (const [field, v] of Object.entries(e)) {
        assert.ok(['fa', 'exp', 'bk', 'at', 'web', 'fu'].includes(field), `field ${field}`);
        for (const stamp of [].concat(v)) {
          stamps++;
          for (const [k, val] of Object.entries(stamp)) {
            if (k === 'late') { assert.equal(val, true); continue; }
            assert.ok(ALLOWED[k], `key ${field}.${k}`);
            if (val !== null) assert.match(String(val), ALLOWED[k], `${field}.${k} = ${val}`);
          }
        }
      }
    }
    assert.ok(stamps >= 9, `the fixture exercised every field (${stamps} stamps)`);
    assert.deepEqual(new Set(Object.values(f.leads).flatMap((e) => Object.keys(e))), new Set(['fa', 'exp', 'bk', 'at', 'web', 'fu']));
    assert.deepEqual(f.leads['1002'].bk.map((x) => x.slot), [''], 'a typed slot that is not a date is kept as "booked, slot unreadable"');
    assert.equal(f.leads['1001'].bk[0].slot, '2026-12-01 10:00', 'only the date and hour of a slot are kept');
  } finally { w.done(); }
});

// ─── The fields, one by one ──────────────────────────────────────────────────

test('exp: NEVER from the fallback path (no invite note known) — only when the invite is known from a note', () => {
  const now = T0;
  const noNote = [
    lead(1, { bookingInvite: 'Sent', inviteSentAt: '2026-11-01' }),                       // the invite DAY on the record, no note in the copy
    lead(2, { bookingInvite: 'Sent', inviteSentAt: '', createdAt: iso(T0 - 60 * DAY) }),   // "Sent" with no date at all: expiry guessed from the lead's age
  ];
  const LS = require('../src/services/leadStatusService');
  for (const l of noNote) {
    for (const a of [null, act(), act({ remark: { label: 'x', by: 'y', at: T0 - DAY, text: 'z' } })]) {
      assert.equal(LS.leadPhase(l, a, now), 'expired', 'the list itself calls this lead Expired');
      assert.equal(LH.factsOf(l, a, now).exp, null, 'and the recorder still writes no expiry');
    }
  }
  const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
  LH.applyCheck(data, noNote, () => null, now);
  assert.deepEqual(data.leads, {}, 'nothing at all is stamped for them');
  // The same lead WITH its invite note: the expiry is the note's time + 7 days.
  const inviteAt = T0 - 8 * DAY;
  assert.deepEqual(LH.factsOf(noNote[0], act({ invites: [inviteAt] }), now).exp, { at: inviteAt + 7 * DAY });
  // Not yet 7 days, booked meanwhile, or the invite no longer "Sent": no expiry.
  assert.equal(LH.factsOf(noNote[0], act({ invites: [T0 - 6 * DAY] }), now).exp, null);
  assert.equal(LH.factsOf({ ...noNote[0], bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' }, act({ invites: [inviteAt] }), now).exp, null);
  assert.equal(LH.factsOf({ ...noNote[0], bookingInvite: '' }, act({ invites: [inviteAt] }), now).exp, null);
});

test('two note times within 5 minutes count as one: the app\'s own entry and Monday\'s note of the same invite give ONE expiry', () => {
  const l = lead(1001, { bookingInvite: 'Sent', inviteSentAt: '2026-11-30' });
  const own = T0 - 7 * DAY - 30 * MIN, mondays = own + 2 * MIN;       // the invite expired half an hour before this check
  const data = LH.freshFile(T0 - 2 * HOUR); data.checkedAt = iso(T0 - HOUR);
  LH.applyCheck(data, [l], () => act({ invites: [own, mondays] }), T0);
  assert.deepEqual(data.leads['1001'].exp, [{ at: iso(own + 7 * DAY), seen: iso(T0), how: 'note', prev: iso(T0 - HOUR) }]);
  assert.equal(data.leads['1001'].fa.at, iso(own), 'the first action is the earlier of the two');
  // After the 6-hourly full re-read only Monday's note is left: the anchor moves 2 minutes — still the same expiry.
  LH.applyCheck(data, [l], () => act({ invites: [mondays] }), T0 + HOUR);
  assert.equal(data.leads['1001'].exp.length, 1);
  // A second invite round, weeks later, that expired too: a second stamp.
  const second = own + 20 * DAY;
  LH.applyCheck(data, [l], () => act({ invites: [mondays, second] }), second + 7 * DAY + 10 * MIN);
  assert.deepEqual(data.leads['1001'].exp.map((x) => x.at), [iso(own + 7 * DAY), iso(second + 7 * DAY)]);
  assert.equal(data.leads['1001'].exp[1].late, undefined);
  assert.equal(data.leads['1001'].fa.at, iso(own), 'the first action never moves');
});

test('exp: one stamp per invite round — a note falling out of the 45-day copy moves the date, it never makes a second expiry', () => {
  const l = lead(1001, { bookingInvite: 'Sent', inviteSentAt: '2026-10-28' });
  const first = T0 - 44 * DAY, resend = first + 5 * DAY;              // one round: the resend came 5 days after the invite
  const data = LH.freshFile(T0 - 40 * DAY); data.checkedAt = iso(first + 7 * DAY - HOUR);
  LH.applyCheck(data, [l], () => act({ invites: [first, resend] }), first + 7 * DAY);
  assert.deepEqual(data.leads['1001'].exp.map((x) => x.at), [iso(first + 7 * DAY)]);
  // Two days later the first note is older than 45 days and is gone from the copy: the round now looks 5 days younger.
  const before = JSON.stringify(data.leads['1001']);
  assert.deepEqual(LH.factsOf(l, act({ invites: [resend] }), T0 + 2 * DAY).exp, { at: resend + 7 * DAY }, 'the list would now date the expiry 5 days later');
  LH.applyCheck(data, [l], () => act({ invites: [resend] }), T0 + 2 * DAY);
  assert.equal(JSON.stringify(data.leads['1001']), before, 'nothing is added');
});

test('exp: an expiry whose moment had already passed at the check before is marked late (not seen as it happened)', () => {
  const inviteAt = T0 - 20 * DAY;
  const data = LH.freshFile(T0 - 30 * DAY); data.checkedAt = iso(T0 - HOUR);
  // Booked all along (so never "Expired") — until the booking is taken off again today.
  const booked = lead(1001, { bookingInvite: 'Sent', inviteSentAt: '2026-11-17', bookingStatus: 'Booked', bookedSlot: '2026-12-30 10:00' });
  LH.applyCheck(data, [booked], () => act({ invites: [inviteAt] }), T0);
  assert.equal(data.leads['1001'].exp, undefined);
  LH.applyCheck(data, [{ ...booked, bookingStatus: 'Not Yet', bookedSlot: '' }], () => act({ invites: [inviteAt] }), T0 + HOUR);
  assert.deepEqual(data.leads['1001'].exp, [{ at: iso(inviteAt + 7 * DAY), seen: iso(T0 + HOUR), how: 'note', prev: iso(T0), late: true }]);
});

test('fa: the earliest invite or remark the notes copy knows, written once', () => {
  const l = lead(1001);
  assert.equal(LH.factsOf(l, null, T0).fa, null);
  assert.equal(LH.factsOf(l, act(), T0).fa, null);
  assert.deepEqual(LH.factsOf(l, act({ invites: [T0 - 3 * HOUR, T0 - 5 * HOUR] }), T0).fa, { at: T0 - 5 * HOUR, k: 'invite' });
  assert.deepEqual(LH.factsOf(l, act({ invites: [T0 - 3 * HOUR], remark: { label: 'x', by: 'y', at: T0 - 4 * HOUR, text: '' } }), T0).fa, { at: T0 - 4 * HOUR, k: 'remark' });
  assert.deepEqual(LH.factsOf(l, act({ remark: { label: 'x', by: 'y', at: T0 - HOUR, text: '' } }), T0).fa, { at: T0 - HOUR, k: 'remark' });
});

test('bk and at: a booking is stamped with its slot; the package is stamped at the first check after the slot passed', () => {
  // Toronto wall time: T0 is 2026-12-07 10:29.
  const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
  let l = lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-07 11:00', consultAgreementSent: '2026-12-05' });
  LH.applyCheck(data, [l], () => null, T0);
  assert.deepEqual(data.leads['1001'], { bk: [{ slot: '2026-12-07 11:00', seen: iso(T0), how: 'seen', prev: iso(T0 - HOUR) }] }, 'the slot has not passed: no package stamp yet');
  // 11:29 — the slot passed since the last check: the package as it stands now (agreement sent, not signed, no form, nothing paid).
  LH.applyCheck(data, [l], () => null, T0 + HOUR);
  assert.deepEqual(data.leads['1001'].at, [{ slot: '2026-12-07 11:00', ready: 'both', paid: '', seen: iso(T0 + HOUR), how: 'seen', prev: iso(T0) }]);
  // The client signs and pays AFTER the meeting: the meeting-time stamp is not rewritten.
  l = { ...l, consultAgreementSigned: '2026-12-07', preConsultSubmitted: 'Yes', consultPayment: JSON.stringify({ kind: 'waived' }) };
  LH.applyCheck(data, [l], () => null, T0 + 2 * HOUR);
  assert.equal(data.leads['1001'].at.length, 1); assert.equal(data.leads['1001'].at[0].ready, 'both');
  // Re-booked: a second booking stamp; its package stamp comes when that slot passes.
  l = { ...l, bookedSlot: '2026-12-08 09:00' };
  LH.applyCheck(data, [l], () => null, T0 + 3 * HOUR);
  assert.deepEqual(data.leads['1001'].bk.map((x) => x.slot), ['2026-12-07 11:00', '2026-12-08 09:00']);
  assert.equal(data.leads['1001'].at.length, 1);
  LH.applyCheck(data, [l], () => null, T0 + 23 * HOUR);   // 09:29 the next day
  assert.deepEqual(data.leads['1001'].at[1], { slot: '2026-12-08 09:00', ready: 'ready', paid: 'waived', seen: iso(T0 + 23 * HOUR), how: 'seen', prev: iso(T0 + 3 * HOUR) });
  // A booking typed in for a slot that had ALREADY passed at the check before: stamped, and marked late.
  const d2 = LH.freshFile(T0 - HOUR); d2.checkedAt = iso(T0 - HOUR);
  LH.applyCheck(d2, [lead(1002, { bookingStatus: 'Booked', bookedSlot: '2026-12-04 15:00' })], () => null, T0);
  assert.equal(d2.leads['1002'].at[0].late, true);
  assert.equal(data.leads['1001'].at[0].late, undefined);
  // A hold or an abandoned hold is not a booking; a slot with no hour passes when its day is over.
  for (const st of ['Slot Held', 'Abandoned']) assert.equal(LH.factsOf(lead(1, { bookingStatus: st, bookedSlot: '2026-12-01 10:00' }), null, T0).bk, null);
  assert.equal(LH.factsOf(lead(1, { bookedSlot: '2026-12-07' }), null, T0).at, null);
  assert.equal(LH.factsOf(lead(1, { bookedSlot: '2026-12-06' }), null, T0).at.slot, '2026-12-06');
  assert.equal(LH.cleanSlot('2026-12-07T15:30:00Z'), '2026-12-07 10:30', 'an instant is turned into Toronto time');
  assert.equal(LH.cleanSlot('tomorrow'), ''); assert.equal(LH.cleanSlot(null), '');
});

test('web: a Webinar mark is stamped once; a new mark later is a second stamp', () => {
  const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
  const l = lead(1001, { webinar: 'Yes', webinarAt: '2026-12-07T15:10:00Z' });
  LH.applyCheck(data, [l], () => null, T0);
  LH.applyCheck(data, [l], () => null, T0 + HOUR);
  assert.deepEqual(data.leads['1001'].web, [{ at: '2026-12-07T15:10:00.000Z', seen: iso(T0), how: 'seen', prev: iso(T0 - HOUR) }]);
  // An outcome is set (the mark is wiped from the record) — the stamp stays; marked again a week later.
  LH.applyCheck(data, [lead(1001, { outcome: 'Newsletter' })], () => null, T0 + 2 * HOUR);
  assert.equal(data.leads['1001'].web.length, 1);
  LH.applyCheck(data, [lead(1001, { webinar: 'Yes', webinarAt: '2026-12-14T15:10:00Z' })], () => null, T0 + 7 * DAY);
  assert.equal(data.leads['1001'].web.length, 2);
  // A mark whose time cannot be read is still one stamp, not one per hour.
  const d2 = LH.freshFile(T0 - HOUR); d2.checkedAt = iso(T0 - HOUR);
  for (const t of [T0, T0 + HOUR, T0 + 2 * HOUR]) LH.applyCheck(d2, [lead(1002, { webinar: 'Yes', webinarAt: '' })], () => null, t);
  assert.deepEqual(d2.leads['1002'].web, [{ seen: iso(T0), how: 'seen', prev: iso(T0 - HOUR) }]);
});

test('fu: a follow-up is opened with its due day and closed with how it ended — booked, outcome, moved, cleared', () => {
  const run = (steps) => {
    const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
    steps.forEach(([l, a], i) => LH.applyCheck(data, [l], () => a || null, T0 + i * HOUR));
    return data.leads['1001'];
  };
  const fu = (o = {}) => lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-08', ...o });
  const opened = { due: '2026-12-08', seen: iso(T0), how: 'seen', prev: iso(T0 - HOUR) };
  const ended = { ended: iso(T0 + HOUR), endedPrev: iso(T0) };

  assert.deepEqual(run([[fu()], [fu()]]).fu, [opened], 'still open: nothing more');
  assert.deepEqual(run([[fu()], [lead(1001, { outcome: 'Retain', followUpDate: '2026-12-08' })]]).fu, [{ ...opened, ...ended, by: 'outcome' }]);
  assert.deepEqual(run([[fu()], [lead(1001, { followUpDate: '2026-12-08' })]]).fu, [{ ...opened, ...ended, by: 'outcome' }], 'the outcome was cleared');
  assert.deepEqual(run([[fu()], [fu({ followUpDate: '2026-12-15' })]]).fu,
    [{ ...opened, ...ended, by: 'moved' }, { due: '2026-12-15', seen: iso(T0 + HOUR), how: 'seen', prev: iso(T0) }], 'moved: the old one ends, the new one opens');
  assert.deepEqual(run([[fu()], [fu({ followUpDate: '' })]]).fu, [{ ...opened, ...ended, by: 'cleared' }]);
  const booked = run([[fu()], [fu({ bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' })], [fu({ bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' })]]);
  assert.deepEqual(booked.fu, [{ ...opened, ...ended, by: 'booked' }], 'a booking seen while it was open ends it — and it is not opened again for the same day');
  assert.equal(run([[fu({ bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' })], [fu({ bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' })]]).fu[0].by, undefined, 'the consultation it came from is not "booked again"');
  // The old "Ineligible" label is a follow-up; a Follow-Up with no date opens nothing.
  assert.equal(run([[lead(1001, { outcome: 'Don’t Retain — Ineligible', followUpDate: '2026-12-08' })]]).fu.length, 1);
  assert.equal(run([[fu({ followUpDate: '' })]]), undefined);
  // A remark on or after the due day (Toronto) while it is open is kept once; one from before the due day is not.
  const remark = (at) => act({ remark: { label: 'x', by: 'y', at, text: '' } });
  const dueStart = Date.parse('2026-12-08T05:00:00Z');   // 00:00 Toronto on the due day
  assert.equal(run([[fu(), remark(dueStart - MIN)], [fu(), remark(dueStart - MIN)]]).fu[0].rem, undefined);
  const withRem = run([[fu(), remark(dueStart - MIN)], [fu(), remark(dueStart + 9 * HOUR)], [fu(), remark(dueStart + 30 * HOUR)]]);
  assert.equal(withRem.fu[0].rem, iso(dueStart + 9 * HOUR), 'the first one seen stays');
  assert.equal(withRem.fu[0].ended, undefined);
  // On the baseline run an open follow-up is a baseline; its END later is still a real, dated event.
  const data = LH.freshFile(T0);
  LH.applyCheck(data, [fu()], () => null, T0);
  LH.applyCheck(data, [lead(1001, { outcome: 'Newsletter' })], () => null, T0 + HOUR);
  assert.deepEqual(data.leads['1001'].fu, [{ due: '2026-12-08', seen: iso(T0), how: 'baseline', prev: null, ended: iso(T0 + HOUR), endedPrev: iso(T0), by: 'outcome' }]);
});

test('a list never grows past its cap, and a full list is never rewritten', () => {
  const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
  for (let i = 0; i < LH.MAX_STAMPS + 5; i++) {
    LH.applyCheck(data, [lead(1001, { bookingStatus: 'Booked', bookedSlot: `2027-01-${String(1 + (i % 28)).padStart(2, '0')} ${String(8 + Math.floor(i / 28)).padStart(2, '0')}:00` })], () => null, T0 + i * HOUR);
  }
  assert.equal(data.leads['1001'].bk.length, LH.MAX_STAMPS);
  assert.equal(data.leads['1001'].bk[0].slot, '2027-01-01 08:00', 'the oldest stamps are the ones kept');
});

// ─── The status line ─────────────────────────────────────────────────────────

test('the status line: recording since, leads tracked, last good check — one read of the file, never a write', async () => {
  const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' }), lead(1002, { webinar: 'Yes', webinarAt: '2026-12-03T16:00:00Z' })] });
  try {
    let st = await record(() => LH.status());
    assert.equal(st.line, 'Lead history: switched on — no history file yet (the first good check starts it, hourly at :29).');
    assert.equal(w.reads, 1); assert.equal(w.copyAsks + w.noteAsks, 0, 'the status never looks at the copies');
    await record(() => LH.runOnce());
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    await record(() => LH.runOnce());
    const writes = w.writes.length;
    st = await record(() => LH.status());
    assert.deepEqual({ mode: st.mode, exists: st.exists, recordingSince: st.recordingSince, leadsTracked: st.leadsTracked, lastGoodCheck: st.lastGoodCheck, stopReason: st.stopReason },
      { mode: 'record', exists: true, recordingSince: iso(T0), leadsTracked: 2, lastGoodCheck: iso(T0 + HOUR), stopReason: '' });
    assert.equal(st.line, 'Lead history: recording since 7 Dec 2026, 10:29 am (Toronto) · 2 leads tracked · last good check 7 Dec 2026, 11:29 am (Toronto).');
    assert.equal(w.writes.length, writes);
  } finally { w.done(); }
  assert.equal(LH.statusLine({ mode: 'record', exists: true, recordingSince: iso(T0), leadsTracked: 1, lastGoodCheck: '' }),
    'Lead history: recording since 7 Dec 2026, 10:29 am (Toronto) · 1 lead tracked · last good check not yet.');
  assert.equal(LH.statusLine(null), 'Lead history: switched off (LEAD_HISTORY). Nothing is read or written.');
});

test('Engine Controls: the line is sent only while the switch is on (the page is unchanged while off), shown only to a named admin, and its script parses', () => {
  const vm = require('vm');
  const page = require('../src/routes/adminEngines');
  const { LH_MARKUP, LH_CALL, LH_SCRIPT } = page._leadHistoryParts;
  const offPages = [undefined, 'off', 'on', ''].map((v) => withSwitch(v, () => page.buildEnginesHTML()));
  for (const html of offPages) {
    assert.equal(html, offPages[0]);
    assert.doesNotMatch(html, /lead-history|loadLeadHistoryLine|Lead history/i, 'off: not a byte of it is sent');
  }
  const on = withSwitch('record', () => page.buildEnginesHTML());
  for (const part of [LH_MARKUP, LH_CALL, LH_SCRIPT]) assert.equal(on.split(part).length, 2, 'each piece is in the page exactly once');
  assert.equal(on.replace(LH_MARKUP, '').replace(LH_CALL, '').replace(LH_SCRIPT, ''), offPages[0], 'the page without the three pieces is the page as it was');
  const scripts = [...on.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 1);
  for (const sc of scripts) new vm.Script(sc);   // throws on a syntax error (the inline-script trap)
  assert.match(on, /<div id="lead-history-line" role="status" style="display:none;/, 'hidden until a named admin is recognised');
  assert.match(on, /if \(v && v\.canUndo\) loadLeadHistoryLine\(\);/, 'asked for only for a named admin');
  assert.match(on, /el\.textContent = d\.line;/, 'the text is set as text, never as HTML');
  assert.doesNotMatch(LH_MARKUP + LH_CALL + LH_SCRIPT, /[`\\]|\$\{/, 'the pieces sit in a template literal: no backtick, no backslash, no ${');
  // The route: named admins only (the shared key is not enough), never cached, and nothing but status().
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const at = server.indexOf("app.get('/admin/lead-history/status'");
  assert.ok(at > 0);
  assert.match(server.slice(at, at + 620), /leadHistoryService'\);[\s\S]*no-store[\s\S]*if \(!resolveNamedAdminViewerOrReject\(req, res, 'see the lead history recorder'\)\) return;[\s\S]*lh\.status\(\)/);
  assert.equal((server.match(/leadHistoryService/g) || []).length, 1, 'no other route — nothing on a page or a button writes the file');
});

// ─── The two read-only accessors on the copies ───────────────────────────────

test('leadSnapshot.copyForJobs: the copy as it is — not a view, never a board read, null while there is no copy', async () => {
  const snap = require('../src/services/leadSnapshot');
  const origNow = snap.io.now, origFetch = snap.io.fetchLeads;
  let now = 1_000_000, reads = 0;
  snap._reset();
  snap.io.now = () => now;
  snap.io.fetchLeads = async () => { reads++; return [{ id: '1001' }]; };
  const quiet = console.log; console.log = () => {};
  try {
    assert.equal(snap.copyForJobs(), null, 'no copy yet');
    assert.equal(reads, 0, 'and asking did not start a read');
    await snap.leads();                                       // a page view makes the copy
    assert.equal(reads, 1);
    now += snap.IDLE_MS + MIN;                                // nobody looks for 16 minutes: the view has lapsed…
    await snap.warm();                                        // …and the warmer re-reads once, only because the copy is ageing out
    assert.equal(reads, 2);
    const readAt = now;
    now += 5 * MIN;                                           // the copy is 5 minutes old (past the 3-minute "serve as is" age)
    for (let i = 0; i < 5; i++) {
      const c = snap.copyForJobs();
      assert.deepEqual({ ids: c.leads.map((l) => l.id), at: c.at, ageMs: c.ageMs }, { ids: ['1001'], at: readAt, ageMs: 5 * MIN });
    }
    await new Promise((r) => setImmediate(r));
    assert.equal(reads, 2, 'an aged copy is handed over as it is: no read started');
    await snap.warm();
    assert.equal(reads, 2, 'and the job\'s looks did not count as a view: the warmer leaves the idle board alone');
    // The contrast: a page's peek() at the same copy starts a read at once and counts as a view.
    snap.peek(); await new Promise((r) => setImmediate(r));
    assert.equal(reads, 3);
    now += snap.HARD_MAX_MS + MIN;
    assert.equal(snap.copyForJobs().ageMs, snap.HARD_MAX_MS + MIN, 'even a copy too old for a page is reported with its age — the caller decides');
    assert.equal(reads, 3);
  } finally { snap.io.now = origNow; snap.io.fetchLeads = origFetch; snap._reset(); console.log = quiet; }
});

test('leadStatusService.copyState: when the notes were last read, whether a full re-read is owed, whether the full read hit its cap', async () => {
  const LS = require('../src/services/leadStatusService');
  const orig = { ...LS.io };
  LS._reset();
  let now = Date.parse('2026-12-07T15:00:00Z'), pages = [], asked = 0;
  LS.io.now = () => now; LS.io.warn = () => {}; LS.io.log = () => {};
  LS.io.fetchPage = async (p) => { asked++; return typeof pages === 'function' ? pages(p) : (pages[p - 1] || []); };
  const note = (id, at) => ({ id: String(id), item_id: '1001', created_at: iso(at), text_body: 'made-up note' });
  try {
    assert.deepEqual(LS.copyState(), { at: 0, needsFull: false, capped: false });
    // A failed read: still not ready.
    pages = () => { throw new Error('made-up failure'); };
    await LS.refresh();
    assert.equal(LS.copyState().at, 0);
    // A full read that reaches the end of the board's notes.
    pages = [[note(3, now - HOUR), note(2, now - 2 * HOUR)], []];
    await LS.refresh();
    assert.deepEqual(LS.copyState(), { at: now, needsFull: false, capped: false });
    // A step read that finds nothing but new notes on every page it may read: a full re-read is owed.
    const firstAt = now; now += 10 * MIN; let n = 1000;
    pages = () => Array.from({ length: 3 }, () => note(n++, now - MIN));
    await LS.refresh();
    assert.deepEqual(LS.copyState(), { at: now, needsFull: true, capped: false });
    assert.ok(now > firstAt);
    // The full re-read that follows runs into its page cap before it reaches the 45-day horizon.
    now += 10 * MIN; asked = 0;
    await LS.refresh();
    assert.equal(asked, 70, 'the full read stopped at its cap');
    assert.deepEqual(LS.copyState(), { at: now, needsFull: false, capped: true });
    // A later full read that reaches the horizon clears the flag.
    now += 7 * HOUR;
    pages = [[note(5000, now - HOUR), note(4999, now - 50 * DAY)]];
    await LS.refresh();
    assert.deepEqual(LS.copyState(), { at: now, needsFull: false, capped: false });
  } finally { Object.assign(LS.io, orig); LS._reset(); }
});

// ─── After the two reviews (2026-12-05): each of these failed before its fix ──

/** A file that already has a check behind it, so the next one stamps events (not a baseline). */
const started = (checkedAt, leads = {}) => JSON.stringify({ version: 1, startedAt: iso(T0 - 9 * DAY), checkedAt: iso(checkedAt), leads });

test('fu.rem: a remark OLDER than the follow-up itself is not its remark — the real, later one is kept', () => {
  const remark = (at) => act({ remark: { label: 'x', by: 'y', at, text: '' } });
  const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
  // 11:05 Toronto: "no answer". About 14:10: outcome Follow-Up, due today. The 14:29 check opens the entry.
  const morning = Date.parse('2026-12-07T16:05:00Z');
  const fu = lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-07' });
  LH.applyCheck(data, [lead(1001)], () => remark(morning), T0 + HOUR);
  LH.applyCheck(data, [fu], () => remark(morning), T0 + 4 * HOUR);
  LH.applyCheck(data, [fu], () => remark(morning), T0 + 5 * HOUR);
  assert.deepEqual(data.leads['1001'].fu, [{ due: '2026-12-07', seen: iso(T0 + 4 * HOUR), how: 'seen', prev: iso(T0 + HOUR) }], 'the morning remark is on the due day but older than the follow-up: not taken');
  // The next day staff really follow up.
  const real = Date.parse('2026-12-08T15:00:00Z');
  LH.applyCheck(data, [fu], () => remark(real), T0 + DAY);
  assert.equal(data.leads['1001'].fu[0].rem, iso(real), 'the real one is kept');
  // A baseline entry has no check before it: the due-day rule alone still applies.
  const d2 = LH.freshFile(T0);
  LH.applyCheck(d2, [fu], () => remark(morning), T0);
  LH.applyCheck(d2, [fu], () => remark(morning), T0 + HOUR);
  assert.equal(d2.leads['1001'].fu[0].rem, iso(morning));
});

test('fu: a follow-up that ended and comes back with the SAME due day is open again — a second entry', () => {
  const run = (steps) => {
    const data = LH.freshFile(T0 - HOUR); data.checkedAt = iso(T0 - HOUR);
    steps.forEach((l, i) => LH.applyCheck(data, [l], () => null, T0 + i * HOUR));
    return data.leads['1001'].fu;
  };
  const fu = lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-20' });
  const reopened = { due: '2026-12-20', seen: iso(T0 + 2 * HOUR), how: 'seen', prev: iso(T0 + HOUR) };
  // The outcome is taken off across one check (or a Webinar mark lands on the same cell) and is put back.
  const a = run([fu, lead(1001, { followUpDate: '2026-12-20' }), fu, fu]);
  assert.equal(a.length, 2); assert.equal(a[0].by, 'outcome'); assert.deepEqual(a[1], reopened);
  // The date is removed and typed in again.
  const b = run([fu, lead(1001, { outcome: 'Follow-Up', followUpDate: '' }), fu, fu]);
  assert.equal(b.length, 2); assert.equal(b[0].by, 'cleared'); assert.deepEqual(b[1], reopened);
  // Ended by a booking while the lead simply still shows Follow-Up with that date: NOT a new follow-up.
  const booked = lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-20', bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' });
  const c = run([fu, booked, booked, booked]);
  assert.equal(c.length, 1); assert.equal(c[0].by, 'booked');
});

test('bk and at: a time that is only HELD (or a hold that ran out) is never a booking, whatever other signs the row carries', () => {
  // A returning client: an earlier consultation left its signs on the row. They pick a new time and never pay.
  const signs = { consultAgreementSent: '2026-11-08', consultAgreementSigned: '2026-11-09', preConsultSubmitted: 'Yes', meetingLink: 'https://example.test/made-up', squareBookingId: 'made-up-booking' };
  const LS = require('../src/services/leadStatusService');
  for (const st of ['Slot Held', 'Abandoned']) {
    const l = lead(1001, { ...signs, bookingStatus: st, bookedSlot: '2026-12-09 14:00', slotHeldUntil: iso(T0 + 2 * HOUR) });
    assert.equal(LS.bookedByHand(l), true, 'the list itself calls this row booked');
    assert.equal(LH.factsOf(l, null, T0).bk, null, `${st}: no booking`);
    assert.equal(LH.factsOf(l, null, Date.parse('2026-12-09T19:29:00Z')).at, null, `${st}: and no package stamp when the never-booked time passes`);
  }
  const data = JSON.parse(started(T0 - HOUR));
  const before = lead(1001, { ...signs, bookingStatus: 'Booked', bookedSlot: '2026-12-07 11:00' });
  LH.applyCheck(data, [before], () => null, T0);
  LH.applyCheck(data, [{ ...before, bookingStatus: 'Slot Held', bookedSlot: '2026-12-09 14:00', slotHeldUntil: iso(T0 + 3 * HOUR) }], () => null, T0 + 2 * HOUR);
  LH.applyCheck(data, [{ ...before, bookingStatus: 'Abandoned', bookedSlot: '2026-12-09 14:00', slotHeldUntil: iso(T0 + 3 * HOUR) }], () => null, Date.parse('2026-12-09T19:29:00Z'));
  assert.deepEqual(data.leads['1001'].bk.map((x) => x.slot), ['2026-12-07 11:00'], 'only the real booking');
  assert.equal(data.leads['1001'].at, undefined, 'the real slot passed while the row was on hold; the held time is never "attended"');
  // Once the hold becomes a real booking it is stamped.
  LH.applyCheck(data, [{ ...before, bookedSlot: '2026-12-15 14:00' }], () => null, Date.parse('2026-12-09T20:29:00Z'));
  assert.deepEqual(data.leads['1001'].bk.map((x) => x.slot), ['2026-12-07 11:00', '2026-12-15 14:00']);
});

test('exp: never from a Lead Board copy read BEFORE the 7-day mark — it waits for a copy read after it', async () => {
  const inviteAt = T0 - 7 * DAY - 5 * MIN;                  // the 7-day mark was 5 minutes before this check…
  const notBooked = lead(1001, { bookingInvite: 'Sent', inviteSentAt: '2026-11-30' });
  for (const bookedMeanwhile of [true, false]) {
    // …and the copy was read 15 minutes ago: it cannot know whether the client booked in the last minutes before the mark.
    const w = world({ text: started(T0 - HOUR), ver: 1, copyAge: 15 * MIN, leads: [notBooked] });
    w.notes.set('1001', act({ invites: [inviteAt] }));
    try {
      await record(() => LH.runOnce());
      assert.deepEqual(Object.keys(w.file().leads['1001']), ['fa'], 'no expiry yet — only the invite');
      w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN; w.copyAge = 2 * MIN;
      if (bookedMeanwhile) w.leads = [{ ...notBooked, bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' }];   // booked 10 minutes before the first check
      await record(() => LH.runOnce());
      const e = w.file().leads['1001'];
      if (bookedMeanwhile) { assert.equal(e.exp, undefined, 'a lead that booked before its 7-day mark never expired'); assert.equal(e.bk.length, 1); }
      else assert.deepEqual(e.exp, [{ at: iso(inviteAt + 7 * DAY), seen: iso(T0 + HOUR), how: 'note', prev: iso(T0) }], 'still not booked: stamped an hour on, and that is not "late"');
    } finally { w.done(); }
  }
  // A copy read after the mark stamps it at once.
  assert.equal(LH.factsOf(notBooked, act({ invites: [inviteAt] }), T0, T0 - 15 * MIN).exp, null);
  assert.deepEqual(LH.factsOf(notBooked, act({ invites: [inviteAt] }), T0, T0 - 4 * MIN).exp, { at: inviteAt + 7 * DAY });
});

test('at: never from a Lead Board copy read BEFORE the slot — a signature in the last minutes is not missed', async () => {
  // 10:29 Toronto. The slot is 10:25; the copy was read at 10:20 (agreement sent, not signed). The client signed at 10:22.
  const l = lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-07 10:25', consultAgreementSent: '2026-12-05', preConsultSubmitted: 'Yes' });
  const w = world({ text: started(T0 - HOUR), ver: 1, copyAge: 9 * MIN, leads: [l] });
  try {
    await record(() => LH.runOnce());
    assert.deepEqual(Object.keys(w.file().leads['1001']), ['bk'], 'the booking is stamped; the package waits for a copy read after the slot');
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN; w.copyAge = 2 * MIN;
    w.leads = [{ ...l, consultAgreementSigned: '2026-12-07' }];
    await record(() => LH.runOnce());
    assert.deepEqual(w.file().leads['1001'].at, [{ slot: '2026-12-07 10:25', ready: 'ready', paid: '', seen: iso(T0 + HOUR), how: 'seen', prev: iso(T0) }], 'an hour on — and not marked late: no check could have seen it sooner');
  } finally { w.done(); }
});

test('at: marked late when the check comes long after the slot (a missed check, the switch off for a while)', () => {
  const at = (slot, checks) => {
    const data = JSON.parse(started(checks[0] - HOUR));
    for (const t of checks) LH.applyCheck(data, [lead(1001, { bookingStatus: 'Booked', bookedSlot: slot, consultAgreementSent: '2026-12-05' })], () => null, t);
    return data.leads['1001'].at[0];
  };
  // T0 = 7 Dec 10:29 Toronto. Slot 8 Dec 10:00; the next good check is 10 Dec 10:29.
  assert.equal(at('2026-12-08 10:00', [T0, T0 + 3 * DAY]).late, true, 'two days after the slot: not the meeting-time state');
  // One missed check: slot 10:00, checks at 09:29 and 11:29 (89 minutes after).
  assert.equal(at('2026-12-08 10:00', [T0 + 23 * HOUR, T0 + 25 * HOUR]).late, true);
  // Every check ran: 29 and 59 minutes after the slot are the meeting-time state.
  assert.equal(at('2026-12-08 10:00', [T0 + 23 * HOUR, T0 + 24 * HOUR]).late, undefined);
  assert.equal(at('2026-12-08 10:30', [T0 + 24 * HOUR, T0 + 25 * HOUR]).late, undefined);
  assert.ok(LH.AT_LATE_MS > 80 * MIN && LH.AT_LATE_MS < 89 * MIN, 'above the longest normal wait (80 minutes), below one missed check (89)');
  // A booking typed in AFTER its slot while every check ran (slot 10:05, first seen at 11:29 — 84 minutes on): the
  // check before held a copy read after the slot and would have stamped it, so this is not the meeting-time state.
  const d = JSON.parse(started(T0 - HOUR));
  LH.applyCheck(d, [lead(1002)], () => null, T0);
  LH.applyCheck(d, [lead(1002, { bookingStatus: 'Booked', bookedSlot: '2026-12-07 10:05' })], () => null, T0 + HOUR);
  assert.equal(d.leads['1002'].at[0].late, true);
});

test('two app copies at the same :29 — the file was checked moments ago: this check adds nothing and writes nothing', async () => {
  // A follow-up date is moved at 12:20. Copy B (a Lead Board copy read after the move) checks first.
  const old = lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-10' });
  const moved = lead(1001, { outcome: 'Follow-Up', followUpDate: '2026-12-17' });
  const w = world({ leads: [old] });
  try {
    await record(() => LH.runOnce());                                   // the baseline
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN; w.leads = [moved];
    await record(() => LH.runOnce());                                   // copy B: 'moved', the new date opened
    const afterB = w.text;
    assert.deepEqual(w.file().leads['1001'].fu.map((x) => [x.due, x.by || '']), [['2026-12-10', 'moved'], ['2026-12-17', '']]);
    // Copy A still holds the older Lead Board copy (the old date); its own :29 comes a second later — or, its clock a little behind, a second "before".
    for (const skew of [1000, -1000]) {
      w.now = T0 + HOUR + skew; w.leads = [old];
      const reads = w.reads;
      assert.deepEqual(await record(() => LH.runOnce()), { ok: true, outcome: 'ok', added: 0, wrote: false });
      assert.equal(w.reads - reads, 1);
      assert.equal(w.text, afterB, 'the older copy does not undo what the newer one just wrote');
    }
  } finally { w.done(); }
  // The same meeting in the write itself: A read the file first, B wrote meanwhile → A reads again and leaves it alone.
  const w2 = world({ leads: [old] });
  try {
    await record(() => LH.runOnce());
    w2.now = T0 + HOUR; w2.notesAt = w2.now - 5 * MIN;
    let afterB = null;
    w2.beforeWrite = () => {
      const d = w2.file();
      LH.applyCheck(d, [moved], () => null, w2.now);
      w2.text = afterB = JSON.stringify(d); w2.ver++;
    };
    const reads = w2.reads;
    assert.deepEqual(await record(() => LH.runOnce()), { ok: true, outcome: 'ok', added: 0, wrote: false });
    assert.equal(w2.reads - reads, 2, 'read, refused, read again');
    assert.equal(w2.text, afterB);
    assert.equal(w2.writes.length, 1, 'only the baseline was ever written by this copy');
  } finally { w2.done(); }
});

test('a check that is still running: a second one is skipped at once and touches nothing', async () => {
  const w = world({ leads: [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' })] });
  let release; const gate = new Promise((r) => { release = r; });
  const read = LH.io.read;
  LH.io.read = async () => { await gate; return read(); };
  try {
    await record(async () => {
      const first = LH.runOnce();                               // waits on its read of the file
      const asks = w.copyAsks + w.noteAsks;
      assert.deepEqual(await LH.runOnce(), { ok: true, outcome: 'skipped', reason: 'a check is already running' });
      assert.equal(w.copyAsks + w.noteAsks, asks, 'the second one did not even look at the copies');
      release();
      assert.deepEqual(await first, { ok: true, outcome: 'ok', added: 1, wrote: true });
    });
    assert.equal(w.writes.length, 1);
    w.now = T0 + HOUR; w.notesAt = w.now - 5 * MIN;
    assert.equal((await record(() => LH.runOnce())).outcome, 'ok', 'and the next hour runs again');
  } finally { w.done(); }
});

test('"last good check" never moves backwards: a file checked at a later time than this app copy\'s clock keeps it', () => {
  const ahead = iso(T0 + 2 * HOUR);
  const data = { version: 1, startedAt: iso(T0 - DAY), checkedAt: ahead, leads: {} };
  const r = LH.applyCheck(data, [lead(1001, { bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' })], () => null, T0);
  assert.equal(r.added, 1);
  assert.equal(data.checkedAt, ahead);
});

test('the stop reason never repeats text from a file that is not ours: only a whole version number is named', async () => {
  assert.equal(LH.shapeProblem({ data: { version: 2, leads: {} } }), 'the history file is version 2, not 1');
  for (const v of ['ab.cd@example.test', 'Zzmarker Person', 1.5, null, undefined, true, [2], { n: 2 }, '2']) {
    assert.equal(LH.shapeProblem({ data: { version: v, leads: {} } }), 'the history file has an unknown version', JSON.stringify(v));
  }
  const w = world({ text: JSON.stringify({ version: 'ab.cd@example.test', leads: {} }), ver: 3 });
  try {
    const r = await record(() => LH.runOnce());
    const st = await record(() => LH.status());
    assert.equal(r.outcome, 'stopped'); assert.equal(w.writes.length, 0);
    assert.ok(![JSON.stringify(r), JSON.stringify(st), ...w.logs, ...w.warns].join('\n').includes('example.test'), 'neither the log nor the status line carries it');
    assert.equal(st.line, 'Lead history: STOPPED — the history file has an unknown version. Nothing is written until the file is put right.');
  } finally { w.done(); }
});

test('switch off: the status address is not there (it falls through to the app\'s own "not found"), and the boot log is unchanged', () => {
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const at = server.indexOf("app.get('/admin/lead-history/status'");
  const route = server.slice(at, server.indexOf('\n});', at));
  // The first thing the handler does: off → next(). Before any header, before the sign-in check, before any read.
  assert.match(route, /^app\.get\('\/admin\/lead-history\/status', async \(req, res, next\) => \{\n  const lh = require\('\.\/services\/leadHistoryService'\);\n  if \(lh\.mode\(\) !== 'record'\) return next\(\);/);
  const off = route.indexOf('return next();');
  for (const later of ['res.set(', 'resolveNamedAdminViewerOrReject(', 'lh.status()', 'res.json(', 'res.status(']) assert.ok(route.indexOf(later) > off, `${later} comes after the switch`);
  // The scheduler says nothing new at boot while off.
  const sched = fs.readFileSync(require.resolve('../src/services/scheduler.js'), 'utf8');
  const logs = sched.split('\n').filter((ln) => /console\.log\(/.test(ln) && /lead history/i.test(ln));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\s*if \(require\('\.\/leadHistoryService'\)\.mode\(\) === 'record'\) console\.log\(/, 'the boot line is printed only while the switch is on');
});
