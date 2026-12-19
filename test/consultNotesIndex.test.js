'use strict';

// The consultation-notes record (2026-12-19): which leads have consultation notes in the app, and when —
// typed notes or an Otter summary, from 10 November 2026 (Toronto). Item ids and times only, kept in one
// small OneDrive file. No network here: the file and the notes pages are fakes behind each module's io.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const CNI = require('../src/services/consultNotesIndex');
const LS = require('../src/services/leadStatusService');
const U = require('../src/services/updatesService');
const mondayApi = require('../src/services/mondayApi');

const HOUR = 3600e3, DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-19T15:00:00Z');          // the 45-day horizon is 4 November: before 10 November
const SINCE = Date.parse('2026-11-10T05:00:00Z');        // 10 November 2026, 00:00 in Toronto
const iso = (ms) => new Date(ms).toISOString();

// A note that holds a name, a phone number and an email: none of it may reach the file.
const NAME = 'Jane Roe-Example', PHONE = '416-555-0199', EMAIL = 'jane.roe@example.com';
const TYPED = `[Shafoli] 📝 Consultation notes\nSpoke to ${NAME} (${PHONE}, ${EMAIL}) about a work permit.`;
const TYPED_UPDATED = `[Shafoli] 📝 Consultation notes (updated)\n${NAME} will send the passport.`;
const OTTER = `🎙 Consultation summary (Otter)\n${NAME} asked about Express Entry. Call back on ${PHONE}.`;
const INVITE = `📧 Booking invite emailed to ${EMAIL} on 2026-11-20.`;
const REMARK = '📝 [Remark · Gauri] No answer / voicemail — tried twice';

const realCni = { ...CNI.io }, realLs = { ...LS.io }, realSee = CNI.see, realSaveSoon = CNI.saveSoon, realQuery = mondayApi.query;

/** A fresh world: a fake file, fake notes pages, quiet logs. */
function world({ file = null, now = NOW } = {}) {
  CNI._reset(); LS._reset(); U._resetConsultNotesGuard({ retryMs: 0 });
  const w = { file, ver: file ? 1 : 0, reads: 0, writes: [], logs: [], warns: [], pages: [], failRead: 0, failWrite: 0, failBackup: 0, backups: [], onWrite: null, now };
  Object.assign(CNI.io, realCni, {
    now: () => w.now,
    readFile: async () => {
      w.reads++;
      if (w.failRead > 0) { w.failRead--; throw new Error('OneDrive JSON read failed'); }
      return w.file ? { data: JSON.parse(JSON.stringify(w.file)), etag: `v${w.ver}` } : null;
    },
    writeFile: async (data, etag) => {
      if (w.failWrite > 0) { w.failWrite--; throw new Error('OneDrive JSON write failed'); }
      if (w.onWrite) { const f = w.onWrite; w.onWrite = null; f(); }
      if ((etag || '') !== (w.file ? `v${w.ver}` : '')) { const e = new Error('changed meanwhile'); e.conflict = true; throw e; }
      w.file = JSON.parse(JSON.stringify(data)); w.ver++; w.writes.push(w.file);
      return { etag: `v${w.ver}`, created: w.ver === 1 };
    },
    writeBackup: async (raw, stamp) => {
      if (w.failBackup > 0) { w.failBackup--; throw new Error('OneDrive JSON write failed'); }
      w.backups.push({ raw, stamp, fileThen: JSON.stringify(w.file) });
      return { etag: 'b1', created: true };
    },
    log: (m) => w.logs.push(m), warn: (m) => w.warns.push(m),
  });
  Object.assign(LS.io, realLs, {
    now: () => w.now,
    fetchPage: async (page) => w.pages[page - 1] || [],
    warn: (m) => w.warns.push(m), log: () => {},
  });
  CNI.see = realSee; CNI.saveSoon = realSaveSoon; mondayApi.query = realQuery;
  return w;
}
test.afterEach(() => {
  Object.assign(CNI.io, realCni); Object.assign(LS.io, realLs);
  CNI.see = realSee; CNI.saveSoon = realSaveSoon; mondayApi.query = realQuery;
  CNI._reset(); LS._reset(); U._resetConsultNotesGuard({ retryMs: 1500 });
});

let _n = 0;
const note = (item, at, text) => ({ id: String(++_n + 1000), item_id: String(item), created_at: iso(at), text_body: text });
/** One notes read, then wait for the save it started. */
async function read(w, opts) { const r = await LS.refresh(opts); await CNI._idle(); return r; }

test('the start of the count is 10 November 2026, 00:00 in Toronto (05:00 UTC — standard time)', () => {
  assert.equal(CNI.SINCE_MS, SINCE);
  assert.equal(CNI.SINCE_DAY, '2026-11-10');
  const toronto = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(CNI.SINCE_MS));
  assert.match(toronto, /^2026-11-10,? 00:00$/);
  assert.equal(CNI.FILE_PATH, 'TDOT System/consult-notes-index.json');
});

test('typed notes and an Otter summary count; an invite note and a remark do not', async () => {
  const w = world();
  const t1 = NOW - 5 * DAY, t2 = NOW - 3 * DAY, t3 = NOW - 2 * DAY;
  w.pages = [[note(11, t3, TYPED_UPDATED), note(22, t2, OTTER), note(11, t1, TYPED), note(33, t2, INVITE), note(44, t2, REMARK), note(55, t2, 'Called, left a message about the consultation notes'), note(66, t2, null)]];
  await CNI.start();
  assert.equal((await read(w)).ok, true);
  assert.deepEqual(CNI.timesFor('11'), [t1, t3], 'the first and the latest entry');
  assert.deepEqual(CNI.timesFor(22), [t2, t2], 'the Otter summary');
  for (const id of ['33', '44', '55', '66']) { assert.equal(CNI.has(id), false, id); assert.equal(CNI.timesFor(id), null); }
  assert.equal(LS.activityFor('33').invites.length, 1, 'the notes copy itself is as before');
  assert.equal(LS.activityFor('44').remark.label, 'No answer / voicemail');
  assert.equal(CNI.state().leads, 2);
});

test('an entry dated 9 November (Toronto) is ignored; one at 10 November 00:00 Toronto counts', async () => {
  const w = world();
  w.pages = [[note(1, SINCE, TYPED), note(2, SINCE - 1000, TYPED), note(3, SINCE - 1, OTTER), note(4, SINCE + 1, OTTER)]];
  await read(w);
  assert.deepEqual(CNI.timesFor(1), [SINCE, SINCE]);
  assert.equal(CNI.has(2), false, '23:59:59 on 9 November');
  assert.equal(CNI.has(3), false);
  assert.equal(CNI.has(4), true);
  // the direct taps keep the same line
  assert.equal(CNI.seeEntry('9', SINCE - 1), false);
  assert.equal(CNI.see('9', SINCE - 1, TYPED), false);
  assert.equal(CNI.has(9), false);
  assert.equal(CNI.see('9', NaN, TYPED), false);
  assert.equal(CNI.seeEntry('not-an-id', NOW), false);
  assert.equal(CNI.state().leads, 2);
});

test('a real notes save and a real Otter post are added at once; the "already saved" answers add nothing and move nothing', async () => {
  world();
  const OLD = '2026-11-01T15:00:00Z';   // before 10 November
  let updates = [{ id: '1', created_at: OLD, text_body: '[Shafoli] 📝 Consultation notes\nsame words', body: '' }];
  const sent = [];
  mondayApi.query = async (q, v) => { if (/mutation/.test(q)) { sent.push(v); return { create_update: { id: '9' } }; } return { items: [{ updates }] }; };

  // 1. the same words are already on the lead (an old entry): nothing posted, nothing recorded
  assert.deepEqual(await U.postConsultNotes('501', { body: 'same words', staffName: 'Shafoli' }), { ok: true, already: true });
  assert.equal(sent.length, 0);
  assert.equal(CNI.has('501'), false, 'an old note is never made to look new');
  // 2. again within the moment (the remembered-save answer): still nothing
  assert.deepEqual(await U.postConsultNotes('501', { body: 'same words', staffName: 'Shafoli' }), { ok: true, already: true });
  assert.equal(CNI.has('501'), false);

  // 3. a lead already in the record: an "already saved" answer does not move its latest time
  const first = SINCE + DAY, last = SINCE + 2 * DAY;
  CNI.seeEntry('502', first); CNI.seeEntry('502', last);
  assert.deepEqual(await U.postConsultNotes('502', { body: 'same words' }), { ok: true, already: true });
  assert.deepEqual(CNI.timesFor('502'), [first, last]);

  // 4. a real save: recorded now
  updates = [];
  const before = Date.now();
  const r = await U.postConsultNotes('503', { body: 'new words', staffName: 'Shermin' });
  assert.equal(r.ok, true); assert.equal(r.already, undefined);
  assert.equal(sent.length, 1);
  const t = CNI.timesFor('503');
  assert.ok(t && t[0] >= before && t[0] <= Date.now() && t[0] === t[1]);
  // two saves of the same words at once: the second waits and answers "already" — one entry, one time
  U._resetConsultNotesGuard({ retryMs: 0 });
  const [a, b] = await Promise.all([U.postConsultNotes('504', { body: 'twice' }), U.postConsultNotes('504', { body: 'twice' })]);
  assert.equal([a, b].filter((x) => x.already).length, 1);
  assert.equal(sent.length, 2);
  const t504 = CNI.timesFor('504');
  assert.ok(t504 && t504[0] === t504[1], 'one entry, one time');

  // 5. the Otter summary (pasted, and filed by the app); a normal update is not a consultation entry
  await U.postUpdate('601', { body: 'A summary', staffName: 'Gauri', kind: 'otter' });
  assert.equal(CNI.has('601'), true);
  await U.postOtterEntry('602', `${U.OTTER_HEADER}<br>Summary<br>Otter recording ref: abc123`);
  assert.equal(CNI.has('602'), true);
  await U.postUpdate('603', { body: 'Called the client', staffName: 'Gauri' });
  assert.equal(CNI.has('603'), false);
  // a post that failed records nothing
  mondayApi.query = async () => { const e = new Error('Bad request'); e.response = { status: 400 }; throw e; };
  await assert.rejects(U.postOtterEntry('604', `${U.OTTER_HEADER}<br>x`));
  await assert.rejects(U.postUpdate('605', { body: 'x', kind: 'otter' }));
  U._resetConsultNotesGuard({ retryMs: 0 });
  await assert.rejects(U.postConsultNotes('606', { body: 'x' }));
  for (const id of ['604', '605', '606']) assert.equal(CNI.has(id), false, id);
});

test('a throw inside the record never stops the notes copy, a notes save or an Otter post', async () => {
  const w = world();
  w.pages = [[note(7, NOW - DAY, INVITE), note(8, NOW - DAY, TYPED)]];
  CNI.see = () => { throw new Error('boom'); };
  CNI.saveSoon = () => { throw new Error('boom'); };
  const realFailed = CNI.readFailed;
  CNI.readFailed = () => { throw new Error('boom'); };
  LS.io.fetchPage = async () => { throw new Error('Monday is away'); };
  assert.deepEqual(await LS.refresh(), { ok: false, error: 'Monday is away' });
  await new Promise((r) => setImmediate(r));          // the failed-read tap has run (and thrown) by now
  CNI.readFailed = realFailed;
  w.warns.length = 0;
  LS.io.fetchPage = async (page) => w.pages[page - 1] || [];
  const r = await LS.refresh();
  assert.deepEqual(r, { ok: true, full: true, pages: 2, leads: 1 });
  assert.equal(LS.activityFor('7').invites.length, 1);
  assert.equal(LS.ready(), true);
  assert.deepEqual(w.warns, []);
  // the module's own guard: a broken test of the text is swallowed too
  CNI.see = realSee;
  CNI.io.isEntry = () => { throw new Error('boom'); };
  assert.equal(CNI.see('8', NOW, TYPED), false);
  // the save taps
  const realSeeEntry = CNI.seeEntry;
  CNI.seeEntry = () => { throw new Error('boom'); };
  try {
    mondayApi.query = async (q) => (/mutation/.test(q) ? {} : { items: [{ updates: [] }] });
    assert.deepEqual(await U.postConsultNotes('701', { body: 'words' }), { ok: true, updated: false });
    assert.deepEqual(await U.postUpdate('702', { body: 'words', kind: 'otter' }), { ok: true });
    assert.deepEqual(await U.postOtterEntry('703', `${U.OTTER_HEADER}<br>x`), { ok: true });
  } finally { CNI.seeEntry = realSeeEntry; }
});

test('nothing touches the file until start(); then one save per notes read, and only when something changed', async () => {
  const w = world();
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w);
  assert.equal(w.reads, 0); assert.equal(w.writes.length, 0, 'not started: memory only');
  assert.equal(CNI.has(11), true);
  assert.equal(CNI.state().coveredFrom, '2026-11-10');

  await CNI.start();
  assert.equal(w.reads, 1); assert.equal(w.writes.length, 0, 'start only reads');
  await CNI.start();
  assert.equal(w.reads, 1, 'start is once');
  w.now += 10 * 60e3;
  await read(w);
  assert.equal(w.writes.length, 1);
  assert.deepEqual(w.file, { v: 1, since: '2026-11-10', savedAt: iso(w.now), coveredFrom: '2026-11-10', leads: { 11: [NOW - DAY, NOW - DAY] } });
  assert.deepEqual(w.logs, ['[ConsultNotesIndex] saved: 1 leads, covered from 2026-11-10, full read capped: no']);

  // nothing new: nothing written — step reads and a full re-read of the same notes alike
  w.now += 10 * 60e3; await read(w);
  w.now += 7 * HOUR; assert.equal((await read(w)).full, true);
  assert.equal(w.writes.length, 1);
  assert.equal(w.reads, 1);
  assert.equal(CNI.state().changed, false);

  // one more entry: one more write
  w.pages = [[note(12, w.now - HOUR, OTTER)], ...w.pages];
  w.pages = [w.pages.flat()];
  w.now += 10 * 60e3; await read(w);
  assert.equal(w.writes.length, 2);
  assert.deepEqual(Object.keys(w.file.leads), ['11', '12']);
  assert.equal(w.logs[1], '[ConsultNotesIndex] saved: 2 leads, covered from 2026-11-10, full read capped: no');
});

test('an absent file and an empty record: nothing is written', async () => {
  const w = world();
  await CNI.start();
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(w.reads, 1);
  assert.equal(w.writes.length, 0);
  assert.equal(CNI.state().changed, false);
});

test('the record is read back at start and merged: earliest first, latest last', async () => {
  const a = SINCE + DAY, b = SINCE + 5 * DAY, c = SINCE + 9 * DAY;
  const w = world({ file: { v: 1, since: '2026-11-10', savedAt: iso(NOW - 2 * HOUR), coveredFrom: '2026-11-10', leads: { 11: [a, b], 12: [b, b], bad: [a, b], 13: [b, a], 14: ['x', b], 15: [SINCE - 5, b] } } });
  CNI.seeEntry('11', c);            // seen before the file was read
  CNI.seeEntry('12', a);
  await CNI.start();
  assert.deepEqual(CNI.timesFor('11'), [a, c]);
  assert.deepEqual(CNI.timesFor('12'), [a, b]);
  for (const id of ['bad', '13', '14', '15']) assert.equal(CNI.has(id), false, id);
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  await read(w);
  assert.equal(w.writes.length, 1);
  assert.deepEqual(w.file.leads, { 11: [a, c], 12: [a, b] });
});

test('a write that meets a newer file reads it again, merges and writes once more', async () => {
  const a = SINCE + DAY, b = SINCE + 5 * DAY, c = SINCE + 9 * DAY;
  const w = world({ file: { v: 1, since: '2026-11-10', savedAt: iso(NOW - 3 * HOUR), coveredFrom: '2026-11-12', leads: { 11: [b, b] } } });
  await CNI.start();
  CNI.seeEntry('11', c); CNI.seeEntry('20', b);
  // another writer gets in first
  w.onWrite = () => { w.file = { v: 1, since: '2026-11-10', savedAt: iso(NOW - 2 * HOUR), coveredFrom: '2026-11-10', leads: { 11: [a, b], 30: [a, a] } }; w.ver++; };
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(w.reads, 2);
  assert.equal(w.writes.length, 1);
  assert.deepEqual(w.file.leads, { 11: [a, c], 20: [b, b], 30: [a, a] });
  assert.equal(w.file.coveredFrom, '2026-11-10', 'covered-from only ever moves earlier');
  assert.equal(CNI.state().changed, false);

  // a second clash in the same save: given up for now, kept, tried again at the next read
  CNI.seeEntry('40', c);
  let n = 0;
  const realWrite = CNI.io.writeFile;
  CNI.io.writeFile = async () => { n++; const e = new Error('changed meanwhile'); e.conflict = true; throw e; };
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(n, 2);
  assert.equal(CNI.has('40'), true);
  assert.equal(CNI.state().changed, true);
  CNI.io.writeFile = realWrite;
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.deepEqual(w.file.leads[40], [c, c]);
});

test('a failed write keeps the data and is tried again at the next read; a failed read too — and it never throws', async () => {
  const w = world();
  w.failRead = 1;
  await CNI.start();
  assert.equal(CNI.state().loaded, false);
  assert.equal(w.warns.length, 1);
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  w.failWrite = 1;
  await read(w);                                  // reads the file (absent), then the write fails
  assert.equal(CNI.state().loaded, true);
  assert.equal(w.writes.length, 0);
  assert.equal(CNI.has(11), true);
  assert.equal(CNI.state().changed, true);
  assert.match(w.warns[1], /^\[ConsultNotesIndex\] the record could not be saved/);
  w.now += 10 * 60e3;
  await read(w);
  assert.equal(w.writes.length, 1);
  assert.deepEqual(w.file.leads, { 11: [NOW - DAY, NOW - DAY] });
  assert.equal(CNI.state().changed, false);
  for (const m of [...w.warns, ...w.logs]) { assert.doesNotMatch(m, new RegExp(`${NAME}|${EMAIL}`)); assert.ok(!m.includes(PHONE)); }
});

test('known(): false until the file is read AND a full notes read ended AND the record vouches from 10 November', async () => {
  const w = world();
  assert.equal(CNI.known(), false);
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w);                                   // a full, uncapped read — but the file was never read
  assert.equal(CNI.state().fullRead, true);
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  assert.equal(CNI.known(), false, 'no file yet');

  const w2 = world();
  await CNI.start();
  assert.equal(CNI.known(), false, 'file read, no notes read yet');
  w2.failRead = 0;
  w2.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w2);
  assert.equal(CNI.known(), true);
  assert.equal(CNI.state().known, true);

  // a process that starts late: its 45-day read cannot vouch for 10 November by itself…
  const late = Date.parse('2027-01-20T15:00:00Z');             // horizon 6 December, 10:00 Toronto
  const w3 = world({ now: late });
  await CNI.start();
  w3.pages = [[note(11, late - DAY, TYPED)]];
  await read(w3);
  assert.equal(CNI.state().coveredFrom, '2026-12-07', 'the first whole day after the horizon');
  assert.equal(CNI.known(), false);
  assert.equal(w3.file.coveredFrom, '2026-12-07');
  // …but with the kept file from an earlier process it can
  const w4 = world({ now: late, file: w2.file });
  await CNI.start();
  assert.equal(CNI.known(), false, 'not before this process has read the notes');
  w4.pages = [[note(12, late - DAY, OTTER)]];
  await read(w4);
  assert.equal(CNI.known(), true);
  assert.equal(w4.file.coveredFrom, '2026-11-10');
  assert.deepEqual(Object.keys(w4.file.leads), ['11', '12']);
});

test('a full read that stopped at its page cap: not known, covered-from not set; the next whole read sets it', async () => {
  const w = world();
  await CNI.start();
  const one = (p) => [note(100 + p, NOW - p * 60e3, p === 3 ? TYPED : 'a note')];
  const fetch = LS.io.fetchPage;
  LS.io.fetchPage = async (page) => one(page);                 // never ends, never reaches the horizon
  const r = await read(w);
  assert.equal(r.pages, 70);
  assert.equal(LS.copyState().capped, true);
  assert.equal(CNI.has(103), true, 'what was read is still recorded');
  assert.equal(CNI.state().coveredFrom, '');
  assert.equal(CNI.known(), false);
  assert.equal(w.file.coveredFrom, '');
  assert.equal(w.logs[0], '[ConsultNotesIndex] saved: 1 leads, covered from not known yet, full read capped: yes');

  LS.io.fetchPage = fetch;
  w.pages = [[note(103, NOW - 3 * 60e3, TYPED)]];
  w.now += 7 * HOUR;
  assert.equal((await read(w)).full, true);
  assert.equal(CNI.known(), true);
  assert.equal(w.file.coveredFrom, '2026-11-10');
  assert.match(w.logs[1], /covered from 2026-11-10, full read capped: no$/);

  // a later full read that stops at its cap does not undo that: it still joins up with what was read before
  for (let h = 0; h < 6; h++) { w.now += HOUR; assert.equal((await read(w)).full, false); }
  assert.equal(CNI.known(), true);
  w.now += 61 * 60e3;                                           // the 6-hourly full read, 61 minutes after the last step
  LS.io.fetchPage = async (page) => [note(9000 + page, w.now - page * 60e3, 'a note')];
  const again = await read(w);
  assert.equal(again.full, true); assert.equal(again.pages, 70);
  assert.equal(CNI.state().capped, true);
  assert.equal(CNI.known(), true);
  assert.equal(w.file.coveredFrom, '2026-11-10');

  // a step read that cannot catch up: not known until the next whole read
  LS.io.fetchPage = async (page) => one(page + 500);
  w.now += 10 * 60e3;
  assert.equal((await read(w)).full, false);
  assert.equal(LS.copyState().needsFull, true);
  assert.equal(CNI.known(), false);
  LS.io.fetchPage = fetch;
  w.now += 10 * 60e3;
  assert.equal((await read(w)).full, true);
  assert.equal(CNI.known(), true);
});

test('the saved file holds digit ids and numbers only — never a name, a phone, an email or a note\'s words', async () => {
  const w = world();
  await CNI.start();
  w.pages = [[note(11, NOW - DAY, TYPED), note(12, NOW - 2 * DAY, OTTER), note(11, NOW - HOUR, TYPED_UPDATED), note(13, NOW - DAY, INVITE)]];
  await read(w);
  const mem = Date.now();
  mondayApi.query = async (q) => (/mutation/.test(q) ? {} : { items: [{ updates: [] }] });
  await U.postConsultNotes('14', { body: `${NAME} ${PHONE} ${EMAIL}`, staffName: NAME });
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(w.writes.length, 2);
  for (const f of w.writes) {
    assert.deepEqual(Object.keys(f), ['v', 'since', 'savedAt', 'coveredFrom', 'leads']);
    assert.equal(f.v, 1); assert.equal(f.since, '2026-11-10');
    assert.match(f.savedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(f.coveredFrom, /^(\d{4}-\d{2}-\d{2})?$/);
    for (const [id, v] of Object.entries(f.leads)) {
      assert.match(id, /^\d+$/);
      assert.ok(Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number' && Number.isFinite(x)), id);
      assert.ok(v[0] <= v[1] && v[0] >= SINCE);
    }
    const text = JSON.stringify(f);
    for (const bad of [NAME, 'Jane', 'Roe', PHONE, '555', EMAIL, '@', 'Shafoli', 'Consultation', 'Otter', 'passport', 'work permit']) assert.ok(!text.includes(bad), bad);
    // a deep scan: every value is a digit-id key, one of the four header values, or a number
    const walk = (x, key) => {
      if (Array.isArray(x)) return x.forEach((y) => walk(y, key));
      if (x && typeof x === 'object') return Object.entries(x).forEach(([k, y]) => walk(y, k));
      if (typeof x === 'number') return undefined;
      assert.ok(['since', 'savedAt', 'coveredFrom'].includes(key) && typeof x === 'string' && /^[0-9TZ:.\-]*$/.test(x), `${key}: ${x}`);
      return undefined;
    };
    walk(f, '');
  }
  assert.deepEqual(Object.keys(w.file.leads), ['11', '12', '14']);
  assert.ok(w.file.leads[14][0] >= mem);
  for (const m of w.logs) assert.match(m, /^\[ConsultNotesIndex\] saved: \d+ leads, covered from \d{4}-\d{2}-\d{2}, full read capped: (yes|no)$/);
  assert.deepEqual(Object.keys(CNI.state()), ['started', 'loaded', 'leads', 'coveredFrom', 'fullRead', 'capped', 'changed', 'known', 'behind', 'dropped', 'damaged']);
  for (const v of Object.values(CNI.state())) assert.ok(['boolean', 'number'].includes(typeof v) || /^(\d{4}-\d{2}-\d{2})?$/.test(v));
});

test('past 20,000 leads the ones with the oldest notes are dropped, with a log line', async () => {
  const w = world();
  await CNI.start();
  for (let i = 0; i < CNI.MAX_LEADS + 3; i++) CNI.seeEntry(String(100000 + i), SINCE + i * 1000);
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(CNI.state().leads, CNI.MAX_LEADS);
  assert.equal(Object.keys(w.file.leads).length, CNI.MAX_LEADS);
  for (const id of ['100000', '100001', '100002']) assert.equal(CNI.has(id), false);
  assert.equal(CNI.has('100003'), true);
  assert.deepEqual(w.warns, ['[ConsultNotesIndex] over 20000 leads: 3 with the oldest notes were dropped from the record']);
  // from then on "not in the record" proves nothing — in this process, and in the next one that reads the full file
  await read(w);
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  assert.equal(CNI.state().dropped, true);
  assert.equal(CNI.known(), false);
  const w2 = world({ file: w.file });
  await CNI.start();
  await read(w2);
  assert.equal(CNI.state().dropped, true);
  assert.equal(CNI.known(), false);
});

test('the wiring: one line each, the notes copy shows a note BEFORE it reads it, and no Monday call or switch in the record', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const ls = src('src/services/leadStatusService.js').split('\n');
  const i = ls.findIndex((l) => l.includes("require('./consultNotesIndex').see(u.item_id, at, u.text_body)"));
  assert.ok(i > 0);
  assert.equal(ls[i - 1].trim(), 'seen.add(id);');
  assert.equal(ls[i + 1].trim(), 'const c = classify(u.text_body);');
  const j = ls.findIndex((l) => l.includes("require('./consultNotesIndex').saveSoon("));
  assert.equal(ls[j - 1].trim(), '_at = now;');
  assert.match(ls[j], /saveSoon\(\{ full: doFull, capped: _fullCapped, horizon, end: reachedEnd, behind: _fullAt === 0 \}\)/);
  // a read that failed is told to the record on one added line, after the read's own catch and before the return
  const f = ls.findIndex((l) => l.includes("require('./consultNotesIndex').readFailed()"));
  assert.equal(ls[f].trim(), "_inFlight.then((r) => { try { if (r && r.ok === false) require('./consultNotesIndex').readFailed(); } catch (_) { /* the consultation-notes record never stops the notes copy */ } });");
  assert.equal(ls[f - 1].trim(), '.finally(() => { _inFlight = null; });');
  assert.equal(ls[f + 1].trim(), 'return _inFlight;');
  assert.equal(ls.filter((l) => l.includes('consultNotesIndex')).length, 3);
  for (const l of [ls[i], ls[j]]) assert.match(l.trim(), /^try \{ .* \} catch \(_\) \{ \/\* .* \*\/ \}$/);
  const record = ls.slice(ls.findIndex((l) => l.startsWith('function record(')), ls.findIndex((l) => l.startsWith('const activityFor')));
  assert.ok(!record.join('\n').includes('consultNotesIndex'), 'no tap in record()');

  const up = src('src/services/updatesService.js');
  assert.equal(up.split('\n').filter((l) => l.includes("require('./consultNotesIndex')")).length, 3);
  assert.equal((up.match(/consultNotesIndex'\)\.seeEntry\(/g) || []).length, 3);

  const server = src('src/server.js').split('\n');
  const k = server.findIndex((l) => l.includes("require('./services/consultNotesIndex').start()"));
  assert.ok(k > server.findIndex((l) => l.includes('const server = app.listen(PORT')));
  // inside the listen callback, last, after the start-up lines that were there
  assert.ok(server[k - 1].includes("require('./services/payAtSend').logBootOnce();"));
  assert.equal(server[k + 1], '});');
  assert.equal(server.filter((l) => l.includes('consultNotesIndex')).length, 1);
  assert.match(server[k].trim(), /^try \{ require\('\.\/services\/consultNotesIndex'\)\.start\(\); \} catch/);
  assert.ok(!/await/.test(server[k]));

  const me = src('src/services/consultNotesIndex.js');
  assert.doesNotMatch(me, /mondayApi|process\.env|LEADS_NEW_LOOK/);
  assert.match(me, /const SINCE_MS = Date\.parse\('2026-11-10T05:00:00Z'\);/);
});

// ─── The review's fixes (2026-12-19) ─────────────────────────────────────────

test('a damaged file: a copy is kept BEFORE it is written again, what can be read out of it is kept, and never before a full notes read', async () => {
  const a = SINCE + DAY, b = SINCE + 2 * DAY;
  // cut off in the middle of lead 13: leads 11 and 12 can still be read
  const RAW = `{\n "v": 1,\n "since": "2026-11-10",\n "savedAt": "${iso(NOW - DAY)}",\n "coveredFrom": "2026-11-10",\n "leads": {\n  "11": [\n   ${a},\n   ${b}\n  ],\n  "12": [${b},${b}],\n  "13": [\n   ${a}`;
  const w = world({ file: { damaged: true } });
  let reads = 0;
  CNI.io.readFile = async () => { reads++; const e = new Error('not a JSON object'); e.corrupt = true; e.etag = 'v1'; e.raw = RAW; throw e; };
  await CNI.start();
  assert.equal(reads, 2, 'read once more before calling it damaged');
  assert.equal(CNI.state().loaded, true); assert.equal(CNI.state().damaged, true);
  assert.deepEqual(CNI.timesFor('11'), [a, b]); assert.deepEqual(CNI.timesFor('12'), [b, b]);
  assert.equal(CNI.has('13'), false);
  assert.equal(CNI.state().coveredFrom, '', 'a damaged file vouches for nothing');
  assert.match(w.warns[0], /^\[ConsultNotesIndex\] the record file could not be understood — 2 leads could still be read out of it/);

  // before a full notes read has ended: nothing is written over it
  CNI.seeEntry('20', b);
  CNI.saveSoon({ full: false });
  await CNI._idle();
  assert.equal(w.writes.length, 0); assert.equal(w.backups.length, 0);

  // the copy cannot be kept: the damaged file is left as it is
  w.pages = [[note(21, NOW - DAY, TYPED)]];
  w.failBackup = 1;
  await read(w);
  assert.equal(w.writes.length, 0); assert.equal(w.backups.length, 0);
  assert.match(w.warns[w.warns.length - 1], /a copy of the damaged record could not be kept, so it is left as it is/);
  assert.equal(CNI.known(), false);

  // next run: the copy first, then the record
  w.now += 10 * 60e3;
  await read(w);
  assert.equal(w.backups.length, 1);
  assert.equal(w.backups[0].raw, RAW);
  assert.match(w.backups[0].stamp, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  assert.equal(w.backups[0].fileThen, JSON.stringify({ damaged: true }), 'the copy was written before the file was');
  assert.equal(w.writes.length, 1);
  assert.deepEqual(w.file.leads, { 11: [a, b], 12: [b, b], 20: [b, b], 21: [NOW - DAY, NOW - DAY] });
  assert.equal(CNI.state().damaged, false);
  // one copy only, and no more reads of the file
  CNI.seeEntry('22', b);
  w.now += 10 * 60e3; await read(w);
  assert.equal(w.backups.length, 1); assert.equal(w.writes.length, 2); assert.equal(reads, 2);
});

test('one bad read of a good file is not damage: the second read is used, nothing is copied or lost', async () => {
  const a = SINCE + DAY;
  const w = world({ file: { v: 1, since: '2026-11-10', savedAt: iso(NOW - 2 * HOUR), coveredFrom: '2026-11-10', leads: { 11: [a, a] } } });
  const good = CNI.io.readFile;
  let n = 0;
  CNI.io.readFile = async () => { if (!n++) { const e = new Error('not a JSON object'); e.corrupt = true; e.etag = 'v1'; e.raw = ''; throw e; } return good(); };
  await CNI.start();
  assert.equal(CNI.state().damaged, false);
  assert.deepEqual(CNI.timesFor('11'), [a, a]);
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  await read(w);
  assert.equal(w.backups.length, 0); assert.equal(w.writes.length, 0);
  assert.equal(CNI.known(), true);
  assert.deepEqual(w.warns, []);
});

test('known() holds through a clash and a write that gives no version back (the file stays "read")', async () => {
  const w = world();
  await CNI.start();
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w);
  assert.equal(CNI.known(), true);
  // two clashes in one save: given up for now — still known, and the file is read again before the next write
  CNI.seeEntry('12', NOW - HOUR);
  const realWrite = CNI.io.writeFile;
  CNI.io.writeFile = async () => { const e = new Error('changed meanwhile'); e.conflict = true; throw e; };
  CNI.saveSoon({ full: false }); await CNI._idle();
  assert.equal(CNI.state().loaded, true); assert.equal(CNI.known(), true);
  CNI.io.writeFile = realWrite;
  const reads = w.reads;
  CNI.saveSoon({ full: false }); await CNI._idle();
  assert.equal(w.reads, reads + 1);
  assert.deepEqual(Object.keys(w.file.leads), ['11', '12']);

  // a write that returns no version: still known; the next changed save reads once, then writes over the real version
  CNI.io.writeFile = async (data, etag) => { await realWrite(data, etag); return { etag: '' }; };
  CNI.seeEntry('13', NOW - HOUR);
  CNI.saveSoon({ full: false }); await CNI._idle();
  assert.equal(CNI.state().loaded, true); assert.equal(CNI.known(), true);
  let tries = 0;
  CNI.io.writeFile = async (data, etag) => { tries++; return realWrite(data, etag); };
  const reads2 = w.reads, writes2 = w.writes.length, warns2 = w.warns.length;
  CNI.seeEntry('14', NOW - HOUR);
  CNI.saveSoon({ full: false }); await CNI._idle();
  CNI.io.writeFile = realWrite;
  assert.equal(tries, 1, 'written once, over the real version — no clash first');
  assert.equal(w.reads, reads2 + 1, 'one read');
  assert.equal(w.writes.length, writes2 + 1, 'one write');
  assert.equal(w.warns.length, warns2, 'no clash');
  assert.deepEqual(Object.keys(w.file.leads), ['11', '12', '13', '14']);
  assert.equal(CNI.known(), true);
});

test('joining up with the file: a first read that reaches back to where the file stops is enough — even one that stopped at its cap', async () => {
  const a = SINCE + DAY;
  const late = Date.parse('2027-03-01T15:00:00Z');
  const fileAt = late - 3 * HOUR;
  const mk = () => ({ v: 1, since: '2026-11-10', savedAt: iso(fileAt), coveredFrom: '2026-11-10', leads: { 11: [a, a] } });
  // capped, but its oldest note is older than the file's savedAt: joined
  const w = world({ now: late, file: mk() });
  await CNI.start();
  LS.io.fetchPage = async (page) => [note(5000 + page, late - page * 5 * 60e3, page === 2 ? OTTER : 'a note')];   // 70 pages = 350 minutes back
  assert.equal((await read(w)).pages, 70);
  assert.equal(LS.copyState().capped, true);
  assert.equal(CNI.known(), true);
  assert.equal(w.file.coveredFrom, '2026-11-10');
  assert.equal(w.file.savedAt, iso(late));

  // capped, and its oldest note is NEWER than the file's savedAt: a hole — not known, and the file's savedAt is kept
  const w2 = world({ now: late, file: mk() });
  await CNI.start();
  LS.io.fetchPage = async (page) => [note(6000 + page, late - page * 60e3, page === 2 ? OTTER : 'a note')];       // 70 minutes back
  await read(w2);
  assert.equal(CNI.known(), false);
  assert.equal(w2.writes.length, 1);
  assert.equal(w2.file.coveredFrom, '2026-11-10', 'covered-from never moves later');
  assert.equal(w2.file.savedAt, iso(fileAt), 'the hole is not papered over for the next process');
  assert.ok(w2.file.leads[6002]);
  // …until a full read that does reach back over the hole: then the record is whole again
  w2.now += 7 * HOUR;
  LS.io.fetchPage = async (page) => (page === 1 ? [note(6500, w2.now - HOUR, TYPED)] : []);
  await read(w2);
  assert.equal(CNI.known(), true);
  assert.equal(w2.file.savedAt, iso(w2.now));

  // the app was away longer than a read reaches back (file saved 60 days ago): never made good by itself
  const w3 = world({ now: late, file: { ...mk(), savedAt: iso(late - 60 * DAY) } });
  await CNI.start();
  w3.pages = [[note(7001, late - DAY, TYPED)]];
  await read(w3);
  assert.equal(CNI.known(), false);
  assert.equal(w3.file.savedAt, iso(late - 60 * DAY));
  assert.equal(w3.file.coveredFrom, '2026-11-10');
  w3.now += 7 * HOUR;
  w3.pages = [[note(7002, w3.now - HOUR, OTTER), ...w3.pages[0]]];
  assert.equal((await read(w3)).full, true);
  assert.equal(CNI.known(), false);
  assert.equal(w3.file.savedAt, iso(late - 60 * DAY));
  assert.ok(w3.file.leads[7002]);

  // a file whose savedAt cannot be read vouches for nothing
  const w4 = world({ now: late, file: { ...mk(), savedAt: 'x' } });
  await CNI.start();
  assert.equal(CNI.state().coveredFrom, '');
  assert.deepEqual(CNI.timesFor('11'), [a, a]);
  // a covered-from day before 10 November is not believed either
  world({ now: late, file: { ...mk(), coveredFrom: '2026-11-01' } });
  await CNI.start();
  assert.equal(CNI.state().coveredFrom, '');
});

test('covered-from only moves earlier at load too: a full read that ended before the file was read keeps its earlier day', async () => {
  const w = world({ file: { v: 1, since: '2026-11-10', savedAt: iso(NOW - 2 * HOUR), coveredFrom: '2026-12-07', leads: {} } });
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w);                                   // before start(): memory vouches from 10 November
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  await CNI.start();
  assert.equal(CNI.state().coveredFrom, '2026-11-10');
  w.now += 10 * 60e3;
  await read(w);
  assert.equal(w.writes.length, 1);
  assert.equal(w.file.coveredFrom, '2026-11-10');
  assert.equal(CNI.known(), true);
});

test('the boot order: start() not awaited, a note and a save arrive while the file is still being read — one read, one write, merged', async () => {
  const a = SINCE + DAY;
  const w = world({ file: { v: 1, since: '2026-11-10', savedAt: iso(NOW - 2 * HOUR), coveredFrom: '2026-11-10', leads: { 11: [a, a] } } });
  const fakeRead = CNI.io.readFile;
  let release;
  const latch = new Promise((r) => { release = r; });
  CNI.io.readFile = async () => { await latch; return fakeRead(); };
  CNI.start();                                                    // not awaited
  CNI.see('12', NOW - DAY, TYPED);
  CNI.saveSoon({ full: true, capped: false, end: true, horizon: NOW - 45 * DAY });
  CNI.seeEntry('13', NOW - HOUR);
  CNI.saveSoon({ full: false });                                  // a second save right behind the first
  await new Promise((r) => setImmediate(r));
  assert.equal(w.reads, 0); assert.equal(w.writes.length, 0, 'the save waits for the file');
  release();
  await CNI._idle();
  assert.equal(w.reads, 1);
  assert.equal(w.writes.length, 1, 'the second save found nothing left to write');
  assert.deepEqual(w.file.leads, { 11: [a, a], 12: [NOW - DAY, NOW - DAY], 13: [NOW - HOUR, NOW - HOUR] });
  assert.equal(CNI.known(), true);
});

test('the real file calls: the path under "TDOT System" and the version are passed as OneDrive expects', async () => {
  world();
  const OD = require('../src/services/oneDriveService');
  const real = { r: OD.readJsonFile, w: OD.writeJsonFile };
  const calls = [];
  OD.readJsonFile = async (...a) => { calls.push(['read', ...a]); return null; };
  OD.writeJsonFile = async (...a) => { calls.push(['write', ...a]); return { etag: 'e2', created: false }; };
  try {
    assert.equal(await realCni.readFile(), null);
    assert.deepEqual(await realCni.writeFile({ v: 1 }, 'e1'), { etag: 'e2', created: false });
    await realCni.writeFile({ v: 1 });
    await realCni.writeBackup('raw text', '2026-12-19T15-00-00-000Z');
  } finally { OD.readJsonFile = real.r; OD.writeJsonFile = real.w; }
  assert.deepEqual(calls, [
    ['read', 'TDOT System/consult-notes-index.json'],
    ['write', 'TDOT System/consult-notes-index.json', { v: 1 }, { etag: 'e1' }],
    ['write', 'TDOT System/consult-notes-index.json', { v: 1 }, { etag: '' }],
    ['write', 'TDOT System/consult-notes-index.corrupt-2026-12-19T15-00-00-000Z.json', { raw: 'raw text' }],
  ]);
});

test('covered-from at the edges: a read back to 10 November 00:00 Toronto vouches from that day; one millisecond later, from the 11th', async () => {
  const day = (horizon) => { world({ now: horizon + 45 * DAY }); CNI.saveSoon({ full: true, capped: false, end: true, horizon }); return CNI.state().coveredFrom; };
  assert.equal(day(SINCE), '2026-11-10');
  assert.equal(day(SINCE - 1), '2026-11-10');
  assert.equal(day(SINCE - 30 * DAY), '2026-11-10');
  assert.equal(day(SINCE + 1), '2026-11-11');
  assert.equal(day(Date.parse('2026-12-01T02:00:00Z')), '2026-12-01', '02:00 UTC is still 30 November in Toronto: the first whole day is 1 December');
  assert.equal(day(Date.parse('2026-12-01T05:00:00Z')), '2026-12-02');
  // the notes copy's own horizon: the last start that still reaches 10 November is 25 December 00:00 Toronto
  assert.equal(day(Date.parse('2026-12-25T05:00:00Z') - 45 * DAY), '2026-11-10');
  assert.equal(day(Date.parse('2026-12-25T05:00:01Z') - 45 * DAY), '2026-11-11');
  // a full read that did not say how far it went (no notes shown, the board did not end) vouches for nothing
  world(); CNI.saveSoon({ full: true, capped: false, horizon: NOW - 45 * DAY });
  assert.equal(CNI.state().coveredFrom, '');
  assert.equal(CNI.state().behind, true);
});

test('a full read cut short by one stray old note vouches only from the oldest note it really read', async () => {
  const w = world();
  await CNI.start();
  // page 1 holds a note from 60 days ago (out of order): the read stops there, far from its 45-day horizon
  w.pages = [[note(11, NOW - HOUR, TYPED), note(12, NOW - 60 * DAY, 'an old note'), note(13, NOW - 3 * DAY, 'a note')], [note(14, NOW - 20 * DAY, OTTER)]];
  const r = await read(w);
  assert.equal(r.pages, 1);
  assert.equal(LS.copyState().capped, false, 'the notes copy itself calls this read whole');
  assert.equal(CNI.state().coveredFrom, '2026-12-17', 'the day after the oldest note read (16 December)');
  assert.equal(CNI.known(), false);
  assert.equal(CNI.has(14), false);
});

test('a notes read that fails part-way: not known until the next full read (the step reads after it may skip notes)', async () => {
  const w = world();
  await CNI.start();
  w.pages = [[note(11, NOW - DAY, TYPED)]];
  await read(w);
  assert.equal(CNI.known(), true);
  // a step read: page 1 is new notes, page 2 fails
  w.now += 10 * 60e3;
  const fresh = [note(12, w.now - 60e3, 'a note')];
  LS.io.fetchPage = async (page) => { if (page === 1) return fresh; throw new Error('Monday is away'); };
  assert.equal((await LS.refresh()).ok, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(CNI.state().behind, true);
  assert.equal(CNI.known(), false);
  // the next step read stops at the notes the failed one already saw — still not known, and savedAt does not move on
  LS.io.fetchPage = async (page) => (page === 1 ? [...fresh, ...w.pages[0]] : []);
  w.now += 10 * 60e3;
  CNI.seeEntry('13', w.now - 1000);
  const r = await read(w);
  assert.equal(r.ok, true); assert.equal(r.full, false);
  assert.equal(CNI.known(), false);
  assert.equal(w.file.savedAt, iso(NOW), 'the record vouches only up to the last read that joined up');
  // the next full read makes it good
  w.now += 7 * HOUR;
  assert.equal((await read(w)).full, true);
  assert.equal(CNI.state().behind, false);
  assert.equal(CNI.known(), true);
  CNI.seeEntry('14', w.now - 1000);
  w.now += 10 * 60e3; await read(w);
  assert.equal(w.file.savedAt, iso(w.now));
});
