'use strict';

// Automatic cancel of consultations that are not ready — the parts that reach outside, with fakes.
// Chunk 1: deleting the Teams meeting (meetingService.deleteTeamsEvent). The sweep's own tests are added with the sweep.
// No test here reaches Graph: `http` and `getToken` are handed in.

const test   = require('node:test');
const assert = require('node:assert/strict');

const meetingService = require('../src/services/meetingService');

function withOrganizer(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'MEETING_ORGANIZER_EMAIL');
  const old = process.env.MEETING_ORGANIZER_EMAIL;
  if (value === undefined) delete process.env.MEETING_ORGANIZER_EMAIL; else process.env.MEETING_ORGANIZER_EMAIL = value;
  return Promise.resolve().then(fn).finally(() => { if (had) process.env.MEETING_ORGANIZER_EMAIL = old; else delete process.env.MEETING_ORGANIZER_EMAIL; });
}
function fakeHttp(answer) {
  const calls = [];
  return {
    calls,
    async delete(url, opts) {
      calls.push({ url, opts });
      if (answer.status >= 400) { const err = new Error(`Request failed with status code ${answer.status}`); err.response = { status: answer.status }; throw err; }
      if (answer.throws) throw answer.throws;
      return { status: answer.status };
    },
  };
}
const getToken = async () => 'tok';

test('deleteTeamsEvent: 204 → ok; the event is deleted on the organizer\'s calendar, ids safely encoded', async () => {
  await withOrganizer('organizer@office.example', async () => {
    const http = fakeHttp({ status: 204 });
    assert.deepEqual(await meetingService.deleteTeamsEvent('AAMk/evt+1=', { http, getToken }), { ok: true });
    assert.equal(http.calls.length, 1);
    assert.equal(http.calls[0].url, 'https://graph.microsoft.com/v1.0/users/organizer%40office.example/events/AAMk%2Fevt%2B1%3D');
    assert.deepEqual(http.calls[0].opts, { headers: { Authorization: 'Bearer tok' }, timeout: 20000 }, 'a hung Graph call can never freeze the sweep');
  });
});

test('deleteTeamsEvent: 404 is NOT "deleted" — the meeting may sit on another calendar', async () => {
  await withOrganizer('organizer@office.example', async () => {
    assert.deepEqual(await meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 404 }), getToken }), { ok: false, notFound: true });
  });
});

test('deleteTeamsEvent: any other failure throws (the caller writes it in the note); so does a network error', async () => {
  await withOrganizer('organizer@office.example', async () => {
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 500 }), getToken }), /status code 500/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 403 }), getToken }), /status code 403/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ throws: new Error('socket hang up') }), getToken }), /socket hang up/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 204 }), getToken: async () => { throw new Error('no token'); } }), /no token/);
  });
});

test('deleteTeamsEvent: no organizer mailbox, or no meeting id → throws before any call', async () => {
  const http = fakeHttp({ status: 204 });
  await withOrganizer(undefined, () => assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http, getToken }), /MEETING_ORGANIZER_EMAIL not set/));
  await withOrganizer('  ', () => assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http, getToken }), /MEETING_ORGANIZER_EMAIL not set/));
  await withOrganizer('organizer@office.example', async () => {
    await assert.rejects(() => meetingService.deleteTeamsEvent('', { http, getToken }), /No meeting id/);
    await assert.rejects(() => meetingService.deleteTeamsEvent(null, { http, getToken }), /No meeting id/);
  });
  assert.equal(http.calls.length, 0);
});

test('deleteTeamsEvent: the mailbox is read when it is called, not when the app started', async () => {
  const http = fakeHttp({ status: 204 });
  await withOrganizer('first@office.example', () => meetingService.deleteTeamsEvent('evt_1', { http, getToken }));
  await withOrganizer('second@office.example', () => meetingService.deleteTeamsEvent('evt_1', { http, getToken }));
  assert.match(http.calls[0].url, /users\/first%40office\.example\/events\/evt_1$/);
  assert.match(http.calls[1].url, /users\/second%40office\.example\/events\/evt_1$/);
});

/* ════════════════════════════════════════════════════════════════════════════
   The sweep (consultAutoCancelService) — every side effect is a fake handed in
   through `io`. Nothing here reaches Monday, Square, Graph, Documenso or email.
   ════════════════════════════════════════════════════════════════════════════ */

const svc   = require('../src/services/consultAutoCancelService');
const rules = require('../src/services/consultAutoCancelRules');
const REAL_IO = { ...svc.io };

const HOUR = 3600e3, MIN = 60e3;
const SLOT = '2026-12-20 14:00';
const SLOT_MS = Date.parse('2026-12-20T19:00:00Z');
const SLOT2 = '2026-12-21 14:00';
const before = (h, slotMs = SLOT_MS) => slotMs - h * HOUR;      // "h hours before the consultation"

const opt = (o = {}) => JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, ...o });
/** A consultation booked and paid on the booking page, package sent, nothing done by the client yet. */
const mkLead = (id, over = {}) => ({
  id: String(id), name: `Client ${id}`, fullName: `Client ${id}`, email: `c${id}@example.com`, leadToken: `tok${id}`,
  bookingStatus: 'Booked', bookedSlot: SLOT, assignedConsultant: 'Shafoli', squareConsultTxnId: `pay_${id}`, squareBookingId: `bk_${id}`,
  consultOption: opt(), meetingType: 'Virtual', meetingLink: `https://teams.example/join/${id}`, zoomMeetingId: `evt_${id}`,
  consultAgreementSent: '2026-12-15', consultCountersign: JSON.stringify({ clientEnvelopeId: `env_${id}` }), conversionStatus: 'Booked',
  outcome: '', preConsultSubmitted: '', consultAgreementSigned: '', ...over,
});

/**
 * A whole fake world. `w.calls` is every side effect in order; `w.fail` makes one throw
 * ({ name: n } = the next n calls, { name: fn } = when fn(args) is true).
 */
function world({ leads = [], now = before(40), mode = 'on', gates = {} } = {}) {
  svc._resetForTests();
  const w = {
    now, calls: [], emails: [], logs: [], errors: [], lock: [], fail: {}, refreshed: [],
    leads: new Map(leads.map((l) => [l.id, l])), notes: new Map(), square: new Map(), docs: new Map(),
    copy: null, copyAge: 60e3, noteSeq: 1000, provider: 'teams', busy: new Set(), meetingAnswer: { ok: true },
  };
  for (const l of leads) {
    const t = rules.timesOf(l.bookedSlot);
    if (l.squareBookingId) w.square.set(l.squareBookingId, { status: 'ACCEPTED', start_at: new Date(t ? t.slotMs : 0).toISOString(), version: 1 });
  }
  const boom = (name, args) => {
    const f = w.fail[name];
    if (typeof f === 'function') { if (f(...args)) throw new Error(`${name} failed (test)`); return; }
    if (f > 0) { w.fail[name] = f - 1; throw new Error(`${name} failed (test)`); }
  };
  const rec = (name, ...args) => { w.calls.push([name, ...args]); boom(name, args); };
  w.addNote = (id, text, at = w.now) => {
    const n = { id: String(w.noteSeq++), text: String(text).replace(/<[^>]*>/g, ''), at };
    if (!w.notes.has(String(id))) w.notes.set(String(id), []);
    w.notes.get(String(id)).push(n);
    return n.id;
  };
  w.names = (...only) => w.calls.map((c) => c[0]).filter((n) => !only.length || only.includes(n));
  w.count = (name) => w.calls.filter((c) => c[0] === name).length;
  w.posted = (id) => (w.notes.get(String(id)) || []).map((n) => n.text);
  w.run = (o = {}) => svc.runOnce({ now: w.now, ...o });
  w.at = (ms) => { w.now = ms; return w; };
  Object.assign(svc.io, {
    now: () => w.now,
    mode: () => mode,
    warnTextApproved: () => gates.warn !== false,
    cancelTextApproved: () => gates.cancel !== false,
    columnLive: () => gates.column !== false,
    rebookOpen: () => gates.rebook !== false,
    baseUrl: () => 'https://app.example',
    sleep: async () => {},
    leads: async (o) => { rec('leads', o); return { leads: (w.copy || [...w.leads.values()]).map((l) => ({ ...l })), ageMs: w.copyAge, from: 'copy' }; },
    readLead: async (id) => {
      rec('readLead', String(id));
      const lead = w.leads.get(String(id));
      const notes = (w.notes.get(String(id)) || []).map((n) => ({ ...n }));
      return { lead: lead ? { ...lead } : null, notes, notesFull: notes.length >= 50 };
    },
    squareBooking: async (id) => { rec('squareBooking', id); const b = w.square.get(id); return b ? { ...b } : null; },
    squareErrorText: (err) => err.message,
    docStatus: async (env) => { rec('docStatus', env); return w.docs.get(env) || { state: 'pending' }; },
    recordSigned: async (env) => { rec('recordSigned', env); for (const l of w.leads.values()) if (l.consultCountersign.includes(env)) l.consultAgreementSigned = '2026-12-19'; },
    postNote: async (id, body) => { rec('postNote', String(id), body); return w.addNote(id, body); },
    deleteNote: async (noteId) => { rec('deleteNote', String(noteId)); for (const list of w.notes.values()) { const i = list.findIndex((n) => n.id === String(noteId)); if (i >= 0) list.splice(i, 1); } },
    withLeadLock: async (id, waitMs, fn) => {
      if (w.busy.has(String(id))) return { busy: true };
      w.lock.push(`in:${id}`); w.calls.push(['lock-in', String(id)]);
      try { return await fn(); } finally { w.lock.push(`out:${id}`); w.calls.push(['lock-out', String(id)]); }
    },
    cancelSquare: async (id) => {
      rec('cancelSquare', id);
      const b = w.square.get(id);
      if (!b) return { cancelled: false, reason: 'not found in Square — nothing to free' };
      if (/CANCEL/.test(b.status)) return { cancelled: false, reason: 'already cancelled' };
      b.status = 'CANCELLED_BY_SELLER';
      return { cancelled: true, reason: 'cancelled' };
    },
    deleteMeeting: async (id) => { rec('deleteMeeting', id); return w.meetingAnswer; },
    meetingProvider: () => w.provider,
    updateLead: async (id, fields, opts = {}) => {
      rec('updateLead', String(id), fields, opts);
      const l = w.leads.get(String(id));
      Object.assign(l, fields);
      for (const k of opts.clearKeys || []) l[k] = '';
    },
    ensureToken: async (id) => { rec('ensureToken', String(id)); return 'madecode'; },
    sendEmail: async (m) => { rec('sendEmail', m.to, m.tag && m.tag.kind); w.emails.push(m); },
    refreshAttention: async (reason) => { w.refreshed.push(reason); },
    log: (m) => w.logs.push(String(m)), warn: (m) => w.logs.push(String(m)), error: (m) => w.errors.push(String(m)),
  });
  return w;
}
test.afterEach(() => { Object.assign(svc.io, REAL_IO); svc._resetForTests(); });

/** A proven warning on the lead: the "was sent" note, written `h` hours before the consultation. */
const warned = (w, id, h = 40, reasons = ['form', 'agreement'], slot = SLOT) => {
  const t = rules.timesOf(slot);
  return w.addNote(id, rules.warnSentNote({ slot, sentAtMs: t.slotMs - h * HOUR, reasons, cutoffMs: t.cutoffMs }), t.slotMs - h * HOUR);
};
const WRITES = ['postNote', 'deleteNote', 'updateLead', 'sendEmail', 'cancelSquare', 'deleteMeeting', 'recordSigned', 'ensureToken'];
const ids = (rows) => rows.map((r) => r.leadId).sort();

/* ── 9. off ── */

test('9. the switch off: runOnce touches nothing at all — not even the list of leads', async () => {
  for (const mode of ['off', '', 'yes', 'true']) {
    world({ leads: [mkLead(1)], mode });
    for (const k of Object.keys(svc.io)) if (k !== 'mode') svc.io[k] = () => { throw new Error(`${k} was touched while off`); };
    assert.deepEqual(await svc.runOnce(), { mode: 'off' });
    assert.deepEqual(await svc.runOnce({ dryRun: true }), { mode: 'off' });
    assert.deepEqual(await svc.runOnce({ release: true }), { mode: 'off' });
    assert.deepEqual(svc.effectiveMode(), { mode: 'off', switch: 'off', blockedBy: [] });
    assert.equal(svc.lastRun(), null);
  }
});

/* ── 10-11. the test run ── */

test('10. report: reads only — nothing is written, emailed, cancelled or deleted; it lists who WOULD be warned and cancelled, and remembers it', async () => {
  const w = world({ leads: [mkLead(1), mkLead(2, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' })], mode: 'report', now: before(40) });
  let r = await w.run();
  assert.equal(r.mode, 'report'); assert.equal(r.switch, 'report'); assert.equal(r.dryRun, false);
  assert.deepEqual(ids(r.wouldWarn), ['1']);
  assert.deepEqual(r.wouldWarn[0].reasons, ['form', 'agreement']);
  assert.equal(r.wouldWarn[0].reasonWords, 'the pre-consultation form was not filled in, and the consultation agreement was not signed');
  assert.equal(r.skipped.ready, 1, 'the ready client is only counted — never read');
  assert.deepEqual(w.names('readLead'), ['readLead'], 'one read, for the candidate only');
  assert.deepEqual(w.names(...WRITES), [], 'no write of any kind');
  assert.equal(w.refreshed.length, 0);
  assert.equal(r.words, 'Test run: nothing is sent or changed.');
  assert.match(r.watchingSince, /^Watching since 2026-12-18 22:00 \(Toronto time\)\. The test-run list starts again when the app restarts\.$/);
  for (const row of r.wouldWarn) assert.deepEqual(Object.keys(row).sort(), ['code', 'consultant', 'cutoffAt', 'leadId', 'name', 'reasonWords', 'reasons', 'slot', 'why'], 'no email, phone, code or outside id in a row');

  // the next runs remember the warning it would have sent: no second read while waiting
  r = await w.at(before(35)).run(); assert.deepEqual(ids(r.dueSoon), ['1']);
  r = await w.at(before(26)).run(); assert.deepEqual(ids(r.dueSoon), ['1']);
  assert.equal(w.count('readLead'), 1);
  // at the 24-hour mark: would cancel
  r = await w.at(before(23.9)).run();
  assert.deepEqual(ids(r.wouldCancel), ['1']);
  assert.equal(r.wouldCancel[0].code, 'cancel');
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.wouldCancel), ['1'], 'still listed at the next run');
  assert.equal(w.count('readLead'), 2, '…without reading the lead again');
  assert.deepEqual(w.names(...WRITES), []);
  assert.deepEqual(w.leads.get('1').bookingStatus, 'Booked');
  // the sticky list keeps both lines, runs later
  await w.at(before(22)).run(); await w.at(before(21)).run(); r = await w.at(before(19)).run();
  assert.deepEqual(r.reported.map((x) => `${x.leadId}|${x.would}`).sort(), ['1|cancel', '1|warn']);
  assert.ok(r.reported.every((x) => x.firstSeenAt && !('slotMs' in x)));
  assert.deepEqual(svc.lastRun().reported.length, 2);
  assert.deepEqual(ids(r.windowPassed), ['1']);
});

test('10. report after a restart: a lead first seen too late reads "not warned in time (test run…)", unless its package went out a day before — then "would have been warned"', async () => {
  // first seen 26 hours before; the package went out the day before the consultation's warning window closed → cannot say
  let w = world({ leads: [mkLead(1, { consultAgreementSent: '2026-12-19' })], mode: 'report', now: before(26) });
  let r = await w.run();
  assert.deepEqual(ids(r.notWarnedInTime), ['1']);
  assert.equal(r.notWarnedInTime[0].simulated, true);
  assert.match(r.notWarnedInTime[0].why, /\(test run: the app was not watching early enough to say\)$/);
  assert.equal(w.count('readLead'), 0);
  r = await w.at(before(23.9)).run();
  assert.deepEqual(ids(r.notWarnedInTime), ['1']); assert.deepEqual(r.wouldCancel, []);

  // the same, with the package out two days earlier → it would have been warned → waiting, then would cancel
  w = world({ leads: [mkLead(1, { consultAgreementSent: '2026-12-17' })], mode: 'report', now: before(26) });
  r = await w.run();
  assert.deepEqual(ids(r.dueSoon), ['1']); assert.equal(r.dueSoon[0].simulated, true);
  r = await w.at(before(23.9)).run();
  assert.deepEqual(ids(r.wouldCancel), ['1']); assert.equal(r.wouldCancel[0].simulated, true);
  assert.deepEqual(w.names(...WRITES), []);
});

test('11. switched on but not everything is in place: it behaves exactly as the test run and says what is missing', async () => {
  const cases = [
    [{ warn: false }, ['texts'], 'Switched on, but the email texts are not approved yet, so nothing is sent or changed.'],
    [{ cancel: false }, ['texts'], 'Switched on, but the email texts are not approved yet, so nothing is sent or changed.'],
    [{ column: false }, ['column'], 'Switched on, but the Cancel reason column is not made on the Lead Board yet, so nothing is sent or changed.'],
    [{ rebook: false }, ['rebook'], 'Switched on, but staff cannot book a cancelled client again in the app while Direct consultation is switched off, so nothing is sent or changed.'],
  ];
  for (const [gates, blockedBy, words] of cases) {
    const w = world({ leads: [mkLead(1)], gates, now: before(40) });
    assert.deepEqual(svc.effectiveMode(), { mode: 'report', switch: 'on', blockedBy });
    let r = await w.run();
    assert.equal(r.mode, 'report'); assert.equal(r.switch, 'on'); assert.deepEqual(r.blockedBy, blockedBy); assert.equal(r.words, words);
    assert.deepEqual(ids(r.wouldWarn), ['1']); assert.deepEqual(r.warned, []);
    r = await w.at(before(23.9)).run();
    assert.deepEqual(ids(r.wouldCancel), ['1']); assert.deepEqual(r.cancelled, []);
    assert.deepEqual(w.names(...WRITES), [], JSON.stringify(gates));
  }
  // in THIS version both texts are approved (Faran 2026-12-15), so the real text gates no longer hold "on" back
  world({ leads: [] });
  svc.io.warnTextApproved = REAL_IO.warnTextApproved; svc.io.cancelTextApproved = REAL_IO.cancelTextApproved;
  assert.equal(svc.io.warnTextApproved(), true); assert.equal(svc.io.cancelTextApproved(), true);
  assert.deepEqual(svc.effectiveMode(), { mode: 'on', switch: 'on', blockedBy: [] });
  // everything in place
  world({ leads: [] });
  assert.deepEqual(svc.effectiveMode(), { mode: 'on', switch: 'on', blockedBy: [] });
  assert.equal(svc.stateWords(svc.effectiveMode(), null), 'Switched on.');
  assert.match(svc.stateWords(svc.effectiveMode(), { at: 'x' }), /^Switched on\. Stopped: too many consultations were due to be cancelled\. Nothing more is cancelled until a named admin lets the app carry on\.$/);
});

/* ── 12. the warning ── */

test('12. on, warning: the claim note, then the email, then the "was sent" note — and the lead is not read again while it waits', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  let r = await w.run();
  assert.deepEqual(w.names(), ['leads', 'readLead', 'squareBooking', 'docStatus', 'postNote', 'readLead', 'sendEmail', 'postNote']);
  assert.deepEqual(ids(r.warned), ['1']); assert.ok(r.warned[0].warnedAt);
  const notes = w.posted(1);
  assert.match(notes[0], /^⏳ Not-ready warning is being emailed for 2026-12-20 14:00 \(Toronto time\) to c1@example\.com\.$/);
  assert.match(notes[1], /^✅ Not-ready warning was sent for 2026-12-20 14:00 \(sent 2026-12-18 22:00, Toronto time\)\. Still missing: the pre-consultation form and the signed consultation agreement\. The client was told to finish by Sat, Dec 19 at 2:00 p\.m\. — after that the app cancels the consultation\.$/);
  const m = w.emails[0];
  assert.equal(m.to, 'c1@example.com');
  assert.equal(m.replyTo, require('../src/utils/clientContact').CLIENT_REPLY_TO);
  assert.deepEqual(m.tag, { leadId: '1', kind: 'consult-cancel-warning' });
  assert.ok(m.html.includes('https://app.example/consult/1?t=tok1'), 'the form link uses the code already on the lead');
  assert.equal(w.count('ensureToken'), 0);
  const marks = rules.readMarkers(w.notes.get('1'), SLOT);
  assert.equal(marks.warn.ok, true); assert.deepEqual(marks.warn.reasons, ['form', 'agreement']);

  // 10 more runs through the warning window and the wait: listed as "will be cancelled soon", never read again, never emailed again
  for (let h = 39.75; h > 24.2; h -= 1.5) { r = await w.at(before(h)).run(); assert.deepEqual(ids(r.dueSoon), ['1'], `at ${h}h`); }
  assert.equal(w.count('readLead'), 2); assert.equal(w.emails.length, 1); assert.equal(w.count('postNote'), 2);
  assert.equal(r.mode, 'on'); assert.equal(r.words, 'Switched on.');
});

test('12. on, warning: no link code on the lead → one is made, AFTER the claim; no code can be made → no email, a failure note', async () => {
  let w = world({ leads: [mkLead(1, { leadToken: '' })], now: before(40) });
  await w.run();
  assert.deepEqual(w.names('postNote', 'ensureToken', 'sendEmail'), ['postNote', 'ensureToken', 'sendEmail', 'postNote']);
  assert.ok(w.emails[0].html.includes('https://app.example/consult/1?t=madecode'));

  // the agreement alone is missing: no link is needed, no code is made
  w = world({ leads: [mkLead(1, { leadToken: '', preConsultSubmitted: 'Yes' })], now: before(40) });
  await w.run();
  assert.equal(w.count('ensureToken'), 0); assert.equal(w.emails.length, 1); assert.ok(!w.emails[0].html.includes('/consult/'));

  w = world({ leads: [mkLead(1, { leadToken: '' })], now: before(40) });
  svc.io.ensureToken = async () => '';
  const r = await w.run();
  assert.equal(w.emails.length, 0);
  assert.match(w.posted(1)[1], /^⚠ Not-ready warning did not go out for 2026-12-20 14:00 — no link code could be made for the form\. The app tries once more\.$/);
  assert.deepEqual(r.warned, []);
});

test('12. on, warning: a failed send leaves a failure note, is tried once more, then given up — never warned means never cancelled', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  w.fail.sendEmail = 2;
  let r = await w.run();
  assert.deepEqual(r.warned, []); assert.equal(r.unchecked[0].code, 'warn-failed');
  assert.match(w.posted(1)[1], /Not-ready warning did not go out for 2026-12-20 14:00 — sendEmail failed \(test\)\. The app tries once more\./);
  r = await w.at(before(39.75)).run();
  assert.equal(w.count('sendEmail'), 2, 'tried once more');
  // the SECOND failure note does not promise another try
  const fails = w.posted(1).filter((n) => n.includes('Not-ready warning did not go out'));
  assert.equal(fails.length, 2);
  assert.ok(fails[1].endsWith('The app does not try again. The client was not warned, so this consultation will not be cancelled.'));
  assert.ok(!fails[1].includes('tries once more'));
  assert.match(r.unchecked[0].why, /The app does not try again/);
  r = await w.at(before(39.5)).run();
  assert.equal(w.count('sendEmail'), 2, 'given up after two tries');
  assert.deepEqual(ids(r.notWarnedInTime), ['1']); assert.equal(r.notWarnedInTime[0].code, 'warn-gave-up');
  const reads = w.count('readLead');
  r = await w.at(before(23.9)).run();
  assert.deepEqual(r.cancelled, []); assert.deepEqual(ids(r.notWarnedInTime), ['1']);
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.emails.length, 0);
  assert.ok(w.count('readLead') <= reads + 1);
});

test('12. on, warning: two app instances claim at once — only the earliest sends, and the other takes its own claim back', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  const post = svc.io.postNote;
  // the other instance's claim lands just before ours (a lower note id)
  svc.io.postNote = async (id, body) => { if (body.includes('is being emailed')) w.addNote(id, rules.warnClaimNote({ slot: SLOT, email: 'c1@example.com' })); return post(id, body); };
  const r = await w.run();
  assert.equal(w.emails.length, 0, 'the later claim does not send');
  assert.equal(w.count('deleteNote'), 1);
  assert.equal(w.posted(1).length, 1, 'only the other instance\'s claim is left');
  assert.equal(r.skipped['warn-claimed-elsewhere'], 1);
  // ours is the earliest: it sends
  const w2 = world({ leads: [mkLead(1)], now: before(40) });
  const post2 = svc.io.postNote;
  svc.io.postNote = async (id, body) => { const mine = await post2(id, body); if (body.includes('is being emailed')) w2.addNote(id, rules.warnClaimNote({ slot: SLOT, email: 'c1@example.com' })); return mine; };
  await w2.run();
  assert.equal(w2.emails.length, 1); assert.equal(w2.count('deleteNote'), 0);
});

test('12. on, warning: at most 10 warning emails in one run — the rest go at the next run', async () => {
  const w = world({ leads: Array.from({ length: 13 }, (_, i) => mkLead(100 + i)), now: before(40) });
  let r = await w.run();
  assert.equal(r.warned.length, 10); assert.equal(w.emails.length, 10); assert.equal(r.skipped['warn-next-run'], 3);
  r = await w.at(before(39.75)).run();
  assert.equal(r.warned.length, 3); assert.equal(w.emails.length, 13);
  assert.equal(new Set(w.emails.map((m) => m.to)).size, 13, 'one each');
});

test('12. on, warning: a crash after the claim (no "sent" and no "failed" note) → the app cannot tell → no second email and NEVER a cancel', async () => {
  const w = world({ leads: [mkLead(1)], now: before(39) });
  w.addNote(1, rules.warnClaimNote({ slot: SLOT, email: 'c1@example.com' }), before(40));
  let r = await w.run();
  assert.equal(w.emails.length, 0); assert.deepEqual(r.warned, []);
  assert.equal(r.needsCheck[0].code, 'warn-unconfirmed');
  assert.equal(r.needsCheck[0].why, 'The app cannot tell whether the warning email went out, so this consultation is not cancelled.');
  assert.deepEqual(r.attention.map((a) => [a.leadId, a.type, a.told]), [['1', 'check', 'no']]);
  r = await w.at(before(23.9)).run();
  assert.deepEqual(r.cancelled, []); assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  assert.equal(r.needsCheck[0].code, 'warn-unconfirmed');
});

test('12. on, warning: the email went but its "was sent" note could not be posted (twice) → it does not count until the note is on the lead', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  w.fail.postNote = (id, body) => body.includes('warning was sent');
  let r = await w.run();
  assert.equal(w.emails.length, 1);
  assert.equal(w.calls.filter((c) => c[0] === 'postNote' && c[2].includes('warning was sent')).length, 2, 'one retry');
  assert.deepEqual(r.warned, []); assert.equal(r.needsCheck[0].code, 'warn-unconfirmed');
  assert.equal(rules.readMarkers(w.notes.get('1'), SLOT).warn.ok, false);
  // still failing at the next run: tried again, still not warned, no second email
  r = await w.at(before(39.75)).run();
  assert.equal(w.emails.length, 1); assert.equal(r.needsCheck[0].code, 'warn-unconfirmed');
  // Monday answers again: the note is posted with the time the email really went, and the warning counts
  w.fail.postNote = 0;
  r = await w.at(before(39.5)).run();
  assert.deepEqual(ids(r.dueSoon), ['1']);
  const marks = rules.readMarkers(w.notes.get('1'), SLOT);
  assert.equal(marks.warn.ok, true); assert.equal(marks.warn.at, before(40));
  assert.deepEqual(r.attention, []);
  assert.equal(w.emails.length, 1);
  r = await w.at(before(23.9)).run();
  assert.deepEqual(ids(r.cancelled), ['1'], 'and then the cancel may happen');
});

test('12. booked late: 40 hours ahead → warned at once; 29 hours ahead → never warned and never cancelled', async () => {
  const w = world({ leads: [mkLead(1)], now: before(29) });
  let r = await w.run();
  assert.equal(w.emails.length, 0); assert.deepEqual(ids(r.notWarnedInTime), ['1']);
  assert.equal(r.notWarnedInTime[0].why, 'No warning went out at least 6 hours before the 24-hour mark, so this consultation is not cancelled.');
  assert.equal(w.count('readLead'), 0, 'no read is spent on it while it waits');
  r = await w.at(before(23.9)).run();
  assert.deepEqual(r.cancelled, []); assert.deepEqual(ids(r.notWarnedInTime), ['1']); assert.deepEqual(w.names(...WRITES), []);
  r = await w.at(before(23.6)).run(); r = await w.at(before(23.3)).run();
  assert.equal(w.count('readLead'), 1, 'read once at the 24-hour mark, remembered after');
});

/* ── 13-14. the cancel ── */

const DONE_CALLS = ['leads', 'readLead', 'squareBooking', 'docStatus', 'lock-in', 'postNote', 'readLead', 'squareBooking', 'docStatus',
  'cancelSquare', 'deleteMeeting', 'updateLead', 'postNote', 'postNote', 'readLead', 'sendEmail', 'lock-out'];   // the read before the email: two app instances never both send

test('13. on, cancel: claim → read again → Square → Teams → Monday → the note → the email marker → the email, all inside the lead\'s lock', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  const r = await w.run();
  assert.deepEqual(w.names(), DONE_CALLS);
  assert.deepEqual(w.lock, ['in:1', 'out:1']);
  assert.deepEqual(ids(r.cancelled), ['1']);
  const row = r.cancelled[0];
  assert.deepEqual(row.steps, { square: { ok: true, did: 'cancelled' }, meeting: { ok: true }, monday: { ok: true }, email: { ok: true } });
  assert.equal(row.told, 'yes'); assert.equal(row.paid, 'The client paid $339.00 (incl. HST) online'); assert.ok(row.warnedAt);
  // Monday: one write
  const up = w.calls.find((c) => c[0] === 'updateLead');
  assert.deepEqual(up[2], { bookingStatus: 'Cancelled', cancelReason: 'Not ready 24 hours before: form not filled in; agreement not signed. Cancelled by the app on 2026-12-19 14:06.' });
  assert.deepEqual(up[3], { clearKeys: ['consultationHeld', 'squareBookingId', 'zoomMeetingId', 'meetingLink'] });
  const lead = w.leads.get('1');
  assert.equal(lead.bookingStatus, 'Cancelled');
  for (const kept of ['bookedSlot', 'squareConsultTxnId', 'consultOption', 'consultAgreementSent', 'conversionStatus', 'leadToken']) assert.ok(lead[kept], `${kept} stays`);
  assert.equal(w.square.get('bk_1').status, 'CANCELLED_BY_SELLER');
  // the notes
  const [, claim, done, mark] = w.posted(1);
  assert.equal(claim, '🚫 Automatic cancel started for 2026-12-20 14:00 — the steps are in the next note.');
  assert.match(done, /^🚫 Consultation cancelled by the app for 2026-12-20 14:00 \(Toronto time\) with Shafoli\.It was not ready 24 hours before: the pre-consultation form was not filled in, and the consultation agreement was not signed\.The client was warned by email on Fri, Dec 18 at 10:00 p\.m\.Done: Square appointment cancelled · Teams meeting deleted · Booking Status set to Cancelled\.The client is being emailed that it is cancelled\.No refund was made\. The client paid \$339\.00 \(incl\. HST\) online — decide: refund in Square, or book them again\./);
  assert.ok(!done.includes('To do by hand'));
  assert.equal(mark, '✉ Cancel email is being sent for 2026-12-20 14:00 to c1@example.com.');
  for (const n of w.posted(1)) assert.ok(!/bk_1|evt_1|env_1|tok1|pay_1/.test(n), 'no id or code in a note');
  // the email
  assert.equal(w.emails.length, 1);
  assert.deepEqual(w.emails[0].tag, { leadId: '1', kind: 'consult-cancelled' });
  assert.match(w.emails[0].subject, /^Your TDOT consultation on Sunday, December 20 was cancelled$/);
  assert.ok(!/refund|\$/i.test(w.emails[0].html));
  assert.equal(w.refreshed.length, 0, 'a clean cancel does not ask Needs attention to re-read the boards');

  // afterwards: nothing more, whatever the list copy says (it may still read Booked for a few minutes)
  w.copy = [mkLead(1)];
  const n = w.calls.length;
  const r2 = await w.at(before(23.6)).run();
  assert.deepEqual(w.names().slice(n), ['leads']);
  assert.deepEqual(r2.cancelled, []); assert.equal(r2.skipped.done, 1);
});

test('13. on, cancel: the lead is busy with other work (an e-signature being recorded) → nothing is done; next run', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.busy.add('1');
  let r = await w.run();
  assert.deepEqual(w.names(...WRITES), []); assert.equal(r.unchecked[0].code, 'lead-busy'); assert.deepEqual(r.cancelled, []);
  w.busy.clear();
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.cancelled), ['1']);
});

test('13. on, cancel: only for what the warning named — and never for an agreement that was sent again after it', async () => {
  // warned for the form only; now the form is in and the agreement is what is missing → not cancelled
  let w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1, 40, ['form']);
  let r = await w.run();
  assert.deepEqual(r.cancelled, []); assert.equal(r.skipped['not-warned-for-this'], 1); assert.deepEqual(w.names(...WRITES), []);
  // warned for both, the form came in → cancelled for the agreement alone
  w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1);
  r = await w.run();
  assert.deepEqual(r.cancelled[0].reasons, ['agreement']);
  assert.match(w.calls.find((c) => c[0] === 'updateLead')[2].cancelReason, /^Not ready 24 hours before: agreement not signed\./);
  // a new envelope made after the warning → the agreement does not count
  w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1);
  w.docs.set('env_1', { state: 'pending', createdAtMs: before(30) });
  r = await w.run();
  assert.deepEqual(r.cancelled, []); assert.equal(r.skipped['agreement-sent-again'], 1);
});

test('14. on, cancel: each step failing alone — the others still run, the note says what is left, and a failed step keeps its id on the lead', async () => {
  const run = async (prep) => { const w = world({ leads: [mkLead(1)], now: before(23.9) }); warned(w, 1); prep(w); const r = await w.run(); return { w, r, up: w.calls.find((c) => c[0] === 'updateLead'), done: w.posted(1).find((n) => n.includes('cancelled by the app')) }; };

  // Square throws
  let x = await run((w) => { w.fail.cancelSquare = 1; });
  assert.deepEqual(ids(x.r.cancelled), ['1']);
  assert.deepEqual(x.up[3].clearKeys, ['consultationHeld', 'zoomMeetingId', 'meetingLink'], 'the Square id stays');
  assert.match(x.up[2].cancelReason, / To do by hand: Square\.$/);
  assert.match(x.done, /Done: Teams meeting deleted · Booking Status set to Cancelled\./);
  assert.match(x.done, /To do by hand:· Cancel the appointment in Square \(cancelSquare failed \(test\)\)\./);
  assert.equal(x.w.emails.length, 1, 'the status was set, so the client is told');

  // Teams throws
  x = await run((w) => { w.fail.deleteMeeting = 1; });
  assert.deepEqual(x.up[3].clearKeys, ['consultationHeld', 'squareBookingId'], 'the meeting id and link stay');
  assert.match(x.done, /Check the calendar and delete the Teams meeting by hand if it is still there \(deleteMeeting failed \(test\)\)\./);
  assert.match(x.up[2].cancelReason, / To do by hand: Teams\.$/);
  assert.equal(x.w.emails.length, 1);

  // Teams says "not found" — NOT deleted
  x = await run((w) => { w.meetingAnswer = { ok: false, notFound: true }; });
  assert.deepEqual(x.up[3].clearKeys, ['consultationHeld', 'squareBookingId']);
  assert.match(x.done, /\(the meeting was not found on the organiser&#39;s calendar\)|\(the meeting was not found on the organiser's calendar\)/);
  assert.ok(!x.done.includes('Teams meeting deleted'));

  // Monday throws twice (the one retry too), Square was really cancelled → the client IS told; the lead is "unfinished"
  x = await run((w) => { w.fail.updateLead = 2; });
  assert.equal(x.w.count('updateLead'), 2);
  assert.deepEqual(x.r.cancelled, []); assert.deepEqual(ids(x.r.interrupted), ['1']);
  assert.equal(x.r.interrupted[0].told, 'yes');
  assert.ok(!x.done.includes('Booking Status set to Cancelled'));
  assert.match(x.done, /Set Booking Status to "Cancelled" in Monday \(updateLead failed \(test\)\) — the app keeps trying\./);
  assert.match(x.done, /The client's booking link closes once Booking Status is "Cancelled"\./);
  assert.equal(x.w.emails.length, 1);
  assert.deepEqual(x.r.attention.map((a) => [a.leadId, a.type, a.told]), [['1', 'interrupted', 'yes']]);
  assert.deepEqual(x.w.refreshed, ['consult auto-cancel did not finish']);
  assert.equal(x.w.leads.get('1').bookingStatus, 'Booked');

  // Monday failed AND Square was not cancelled → NO client email
  x = await run((w) => { w.fail.updateLead = 2; w.fail.cancelSquare = 1; });
  assert.equal(x.w.emails.length, 0);
  assert.equal(x.r.interrupted[0].told, 'no');
  assert.match(x.done, /The client has NOT been told yet — the app sends the email once the cancel is recorded\./);
  assert.ok(!x.w.posted(1).some((n) => n.includes('Cancel email is being sent')));

  // the done note cannot be posted → the email still goes
  x = await run((w) => { w.fail.postNote = (id, body) => body.includes('cancelled by the app'); });
  assert.equal(x.w.emails.length, 1); assert.deepEqual(ids(x.r.cancelled), ['1']);
  assert.ok(x.w.errors.some((e) => /the cancel note could not be posted/.test(e)));

  // the email marker cannot be posted → no email in this run
  x = await run((w) => { w.fail.postNote = (id, body) => body.includes('Cancel email is being sent'); });
  assert.equal(x.w.emails.length, 0); assert.equal(x.r.cancelled[0].told, 'no');

  // the email throws → a note says the client has NOT been told
  x = await run((w) => { w.fail.sendEmail = 1; });
  assert.equal(x.r.cancelled[0].told, 'no');
  assert.match(x.w.posted(1).pop(), /^⚠ The cancel email did not reach the client \(sendEmail failed \(test\)\)\. The client has NOT been told\. Please tell them the consultation on 2026-12-20 14:00 is cancelled\.$/);

  // the claim cannot be posted → nothing else is called
  x = await run((w) => { w.fail.postNote = 1; });
  assert.deepEqual(x.w.names().slice(4), ['lock-in', 'postNote', 'lock-out']);
  assert.equal(x.r.unchecked[0].code, 'cancel-claim-failed');
  assert.equal(x.w.leads.get('1').bookingStatus, 'Booked');
});

/* ── 15. Documenso ── */

test('15. the agreement is signed in Documenso although the lead does not say so: it is recorded the normal way and never cancelled for it', async () => {
  // agreement only → nothing is cancelled
  let w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1);
  w.docs.set('env_1', { state: 'signed' });
  let r = await w.run();
  assert.deepEqual(w.names('recordSigned'), ['recordSigned']);
  assert.deepEqual(r.cancelled, []); assert.deepEqual(ids(r.signedLive), ['1']); assert.equal(r.signedLive[0].code, 'signed-live');
  assert.equal(w.count('cancelSquare'), 0);
  // form missing too → cancelled for the form only
  w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.docs.set('env_1', { state: 'signed' });
  svc.io.recordSigned = async (env) => { w.calls.push(['recordSigned', env]); };   // (the lead's own field is not changed, so the claim re-read asks again)
  r = await w.run();
  assert.deepEqual(r.cancelled[0].reasons, ['form']);
  assert.match(w.calls.find((c) => c[0] === 'updateLead')[2].cancelReason, /^Not ready 24 hours before: form not filled in\. Cancelled/);
  assert.equal(w.count('recordSigned'), 1, 'recorded once');
  // recording fails → said, and still no cancel for the agreement
  w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1);
  w.docs.set('env_1', { state: 'signed' });
  w.fail.recordSigned = 5;
  r = await w.run();
  assert.equal(r.signedLive[0].code, 'signed-live-not-recorded'); assert.deepEqual(r.cancelled, []); assert.equal(w.count('cancelSquare'), 0);
});

test('15. Documenso cannot be asked → nothing is done, and it is asked again at the next run', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.fail.docStatus = 1;
  let r = await w.run();
  assert.deepEqual(w.names(...WRITES), []); assert.equal(r.unchecked[0].code, 'agreement-unchecked');
  assert.equal(r.unchecked[0].why, 'The agreement could not be checked in Documenso just now. Nothing was done; it is checked again at the next run.');
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.cancelled), ['1']);
  // …and before a warning too
  const w2 = world({ leads: [mkLead(1)], now: before(40) });
  w2.fail.docStatus = 1;
  r = await w2.run();
  assert.equal(w2.emails.length, 0); assert.equal(r.unchecked[0].code, 'agreement-unchecked');
  r = await w2.at(before(39.75)).run();
  assert.deepEqual(ids(r.warned), ['1']);
});

test('15. the client signs between the decision and the claim: the re-read sees it → the claim is taken back, nothing is cancelled', async () => {
  const w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w, 1);
  const post = svc.io.postNote;
  svc.io.postNote = async (id, body) => { const mine = await post(id, body); if (body.includes('Automatic cancel started')) w.leads.get('1').consultAgreementSigned = '2026-12-19'; return mine; };
  let r = await w.run();
  assert.deepEqual(r.cancelled, []); assert.deepEqual(ids(r.readyAtCutoff), ['1']);
  assert.equal(r.readyAtCutoff[0].code, 'ready-at-cutoff');
  assert.equal(w.count('deleteNote'), 1); assert.ok(!w.posted(1).some((n) => n.includes('Automatic cancel started')));
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  // the same when Documenso says "signed" only at the re-read
  const w2 = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes' })], now: before(23.9) });
  warned(w2, 1);
  const post2 = svc.io.postNote;
  svc.io.postNote = async (id, body) => { const mine = await post2(id, body); if (body.includes('Automatic cancel started')) w2.docs.set('env_1', { state: 'signed' }); return mine; };
  r = await w2.run();
  assert.deepEqual(r.cancelled, []); assert.deepEqual(ids(r.readyAtCutoff), ['1']); assert.equal(w2.count('recordSigned'), 1);
  assert.equal(w2.count('cancelSquare'), 0); assert.equal(w2.count('deleteNote'), 1);
});

test('15. the re-read after the claim fails → the claim is taken back, nothing is done, tried again at the next run', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  let n = 0;
  w.fail.readLead = () => ++n === 2;
  let r = await w.run();
  assert.equal(w.count('deleteNote'), 1); assert.equal(w.count('cancelSquare'), 0); assert.equal(r.unchecked[0].code, 'lead-unread');
  assert.ok(!w.posted(1).some((x) => x.includes('Automatic cancel started')));
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.cancelled), ['1']);
});

/* ── 16. the breaker ── */

test('16. the breaker: 7 due at once → NONE is cancelled, it says so loudly and stops until a named admin lets it carry on (then at most 5)', async () => {
  const w = world({ leads: Array.from({ length: 7 }, (_, i) => mkLead(200 + i)).concat(mkLead(300, { bookedSlot: SLOT2 })), now: before(23.9) });
  for (let i = 0; i < 7; i++) warned(w, 200 + i);
  let r = await w.run();
  assert.deepEqual(r.cancelled, []); assert.equal(r.heldByCap.length, 7); assert.equal(r.capHit, true);
  assert.deepEqual(r.tripped, { at: new Date(w.now).toISOString(), due: 7, why: 'run' });
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0);
  assert.ok(!w.calls.some((c) => c[0] === 'postNote' && c[2].includes('Automatic cancel started')), 'not even a claim');
  assert.equal(w.errors.filter((e) => /^\[ConsultCancel\] BREAKER — 7 consultations due to be cancelled at once; none was cancelled\./.test(e)).length, 1);
  assert.deepEqual(w.refreshed, ['consult auto-cancel stopped']);
  assert.equal(r.capHits.length, 7); assert.match(r.words, /Stopped: too many consultations were due to be cancelled\. Nothing more is cancelled until a named admin lets the app carry on\.$/);
  assert.ok(r.heldByCap.every((x) => x.heldWhy === 'run' && x.why === 'The app stopped: more than 5 consultations were due to be cancelled at once. None was cancelled.'));
  // warnings keep going while it is stopped
  assert.deepEqual(ids(r.warned), ['300']);

  // the next run: still nothing, no second shout, no second refresh
  r = await w.at(before(23.6)).run();
  assert.deepEqual(r.cancelled, []); assert.equal(r.heldByCap.length, 7); assert.equal(w.count('cancelSquare'), 0);
  assert.equal(w.errors.filter((e) => /BREAKER/.test(e)).length, 1); assert.equal(w.refreshed.length, 1);
  assert.ok(svc.lastRun().tripped);

  // a named admin lets it carry on: at most 5, each read again first
  const reads = w.count('readLead');
  r = await w.at(before(23.3)).run({ release: true });
  assert.equal(r.cancelled.length, 5); assert.equal(r.heldByCap.length, 2); assert.equal(r.tripped, null);
  assert.ok(r.heldByCap.every((x) => x.heldWhy === 'next' && x.why === 'Held for the next run: the app cancels at most 5 at a time.'), 'never "none was cancelled" after five just were');
  assert.deepEqual(r.capHits, [], 'a release clears the stopped lines; the two held ones are not a staff to-do');
  assert.ok(w.count('readLead') >= reads + 7 + 5, 'every one read again, and once more after its claim');
  // and the rest at the next ordinary run
  r = await w.at(before(23)).run();
  assert.equal(r.cancelled.length, 2); assert.deepEqual(r.capHits, []);
  assert.equal([...w.leads.values()].filter((l) => l.bookingStatus === 'Cancelled').length, 7);
});

test('16. the breaker: at most 8 cancels in one Toronto day; and never more than 12 leads read for a cancel in one run', async () => {
  let w = world({ leads: Array.from({ length: 5 }, (_, i) => mkLead(200 + i)), now: before(23.9) });
  for (let i = 0; i < 5; i++) warned(w, 200 + i);
  let r = await w.run();
  assert.equal(r.cancelled.length, 5); assert.equal(r.tripped, null);
  for (let i = 0; i < 4; i++) { const l = mkLead(400 + i); w.leads.set(l.id, l); w.square.set(l.squareBookingId, { status: 'ACCEPTED', start_at: new Date(SLOT_MS).toISOString() }); warned(w, l.id); }
  r = await w.at(before(23.6)).run();
  assert.deepEqual(r.cancelled, []); assert.equal(r.heldByCap.length, 4); assert.equal(r.tripped.why, 'day');
  assert.ok(r.capHits.length === 4 && r.capHits.every((x) => x.heldWhy === 'day' && x.why === 'The app stopped: more than 8 consultations would be cancelled in one day. This one was not cancelled.'), 'the day limit has its own true words');
  assert.match(w.errors.find((e) => /BREAKER/.test(e)), /4 consultations due to be cancelled at once \(over the limit for one day\); none was cancelled/);

  // 13 at the 24-hour mark: the 13th is not even read
  w = world({ leads: Array.from({ length: 13 }, (_, i) => mkLead(500 + i)), now: before(23.9) });
  for (let i = 0; i < 13; i++) warned(w, 500 + i);
  r = await w.run();
  assert.equal(w.count('readLead'), 12); assert.equal(r.counts.read, 12);
  assert.deepEqual(r.cancelled, []); assert.equal(r.heldByCap.length, 13); assert.equal(r.tripped.why, 'reads'); assert.equal(r.tripped.due, 13);
  assert.ok(r.capHits.every((x) => x.heldWhy === 'reads' && x.why === 'The app stopped: too many consultations reached the 24-hour mark at once. None was cancelled.'));
  assert.equal(w.count('cancelSquare'), 0);
});

/* ── 17. a cancel that started and did not finish ── */

test('17. resume (a): only the claim is on the lead, still inside the window, still not ready → the cancel is done, once', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23) });
  warned(w, 1);
  w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  const r = await w.run();
  assert.deepEqual(ids(r.resumed), ['1']); assert.deepEqual(r.cancelled, []);
  assert.equal(w.count('cancelSquare'), 1); assert.equal(w.count('updateLead'), 1); assert.equal(w.emails.length, 1);
  assert.equal(w.posted(1).filter((n) => n.includes('Automatic cancel started')).length, 1, 'no second claim');
  assert.deepEqual(w.lock, ['in:1', 'out:1']);
});

test('17. resume (b): only the claim, and the client got ready in the meantime → the claim is taken back, nothing is cancelled', async () => {
  const w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(23) });
  w.copy = [mkLead(1)];                       // the list copy is a few minutes behind
  warned(w, 1);
  const claim = w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  const r = await w.run();
  assert.deepEqual(w.calls.filter((c) => c[0] === 'deleteNote'), [['deleteNote', claim]]);
  assert.deepEqual(ids(r.readyAtCutoff), ['1']); assert.deepEqual(r.resumed, []);
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
});

test('17. resume (c): only the claim and the window has passed → the claim is taken back, NOTHING is cancelled, the consultation goes ahead', async () => {
  const w = world({ leads: [mkLead(1)], now: before(19) });
  warned(w, 1);
  const claim = w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  let r = await w.run();
  assert.deepEqual(w.calls.filter((c) => c[0] === 'deleteNote'), [['deleteNote', claim]]);
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  assert.deepEqual(r.interrupted.map((x) => [x.leadId, x.code, x.told]), [['1', 'cancel-stopped', 'no']]);
  assert.deepEqual(r.attention.map((a) => [a.type, a.told, a.stopped]), [['interrupted', 'no', true]]);
  // the claim could not be deleted → a note says it was stopped
  const w2 = world({ leads: [mkLead(1)], now: before(19) });
  warned(w2, 1);
  w2.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  w2.fail.deleteNote = 1;
  await w2.run();
  assert.equal(w2.posted(1).pop(), '⚠ Automatic cancel for 2026-12-20 14:00 was stopped — nothing was cancelled and the client was not told. The consultation goes ahead.');
  // after the window a lead is read ONCE to look for such a claim, then left alone
  r = await w.at(before(18)).run(); r = await w.at(before(17)).run();
  assert.equal(w.count('readLead'), 1);
});

test('17. resume (d): Square is cancelled and the client was told, but the status still says Booked (after a restart) → the status write is tried at every run until it works; the email goes exactly once', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.fail.updateLead = () => true;
  let r = await w.run();
  assert.equal(w.emails.length, 1); assert.deepEqual(ids(r.interrupted), ['1']);
  // "restart": the process forgets everything; the notes and Square remember
  svc._resetForTests();
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.interrupted), ['1']); assert.equal(r.interrupted[0].told, 'yes');
  assert.equal(w.emails.length, 1, 'never a second email');
  assert.equal(w.count('cancelSquare'), 1, 'Square says it is already cancelled: not asked to cancel again');
  const doneNotes = () => w.posted(1).filter((n) => n.includes('cancelled by the app')).length;
  assert.equal(doneNotes(), 1, 'no second note while it is still unfinished');
  // late, after the window, still before the consultation: Monday answers → finished
  w.fail.updateLead = 0;
  r = await w.at(before(10)).run();
  assert.deepEqual(ids(r.resumed), ['1']); assert.deepEqual(r.interrupted, []);
  assert.equal(w.leads.get('1').bookingStatus, 'Cancelled');
  assert.equal(w.emails.length, 1);
  assert.equal(doneNotes(), 2, 'one more note, now saying the status is set');
  assert.match(w.posted(1).pop(), /Done: Square appointment was already cancelled or not found · Teams meeting deleted · Booking Status set to Cancelled\.The client has already been emailed that it is cancelled\./);
  assert.deepEqual(r.attention, []);
  const n = w.calls.length;
  await w.at(before(9)).run();
  assert.deepEqual(w.names().slice(n), ['leads'], 'a lead that is no longer Booked: nothing is called');
});

test('17. resume (e): the email marker is on the lead → the client is never emailed again', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23) });
  warned(w, 1);
  w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  w.addNote(1, rules.cancelEmailNote({ slot: SLOT, email: 'c1@example.com' }), before(23.9));
  const r = await w.run();
  assert.deepEqual(ids(r.resumed), ['1']); assert.equal(r.resumed[0].told, 'yes');
  assert.equal(w.emails.length, 0); assert.equal(w.count('cancelSquare'), 1); assert.equal(w.leads.get('1').bookingStatus, 'Cancelled');
});

test('17. resume (f): 50 newer notes hide every trace of the cancel while the app remembers it started → it is finished, but no email is sent', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.fail.updateLead = () => true; w.fail.cancelSquare = 1;
  let r = await w.run();
  assert.equal(w.emails.length, 0); assert.deepEqual(ids(r.interrupted), ['1']);
  w.notes.set('1', Array.from({ length: 50 }, (_, i) => ({ id: String(5000 + i), text: `a staff note ${i}`, at: w.now })));
  w.fail.updateLead = 0;
  r = await w.at(before(23.6)).run();
  assert.deepEqual(ids(r.resumed), ['1']);
  assert.equal(w.leads.get('1').bookingStatus, 'Cancelled');
  assert.equal(w.emails.length, 0, 'the marker cannot be seen → no email');
  assert.equal(r.resumed[0].told, 'unknown');
  // staff are told the truth: no "the app sends the email" promise, and a line that STAYS although the lead is no longer Booked
  const note = w.posted(1).find((n) => n.includes('Consultation cancelled by the app'));
  assert.ok(note.includes('The app cannot tell whether the client was emailed. Please tell the client the consultation is cancelled.'));
  assert.ok(!note.includes('the app sends the email'));
  assert.equal(r.attention.length, 1); assert.equal(r.attention[0].told, 'unknown'); assert.equal(r.attention[0].type, 'interrupted');
  r = await w.at(before(23.3)).run();
  assert.equal(r.attention.length, 1, 'still there at the next run');
  assert.deepEqual(rules.sweepItemWords('interrupted', r.attention[0]), {
    why: 'The consultation was cancelled, but the app cannot tell whether the client was emailed.',
    todo: 'Please tell the client the consultation is cancelled. Read the notes on the record first.' });
});

/* ── 18. the meeting ── */

test('18. the meeting: in person / phone → no Teams call and no Teams words; made in Zoom or no meeting id → not attempted, staff delete it by hand', async () => {
  const run = async (over, prep = () => {}) => { const w = world({ leads: [mkLead(1, over)], now: before(23.9) }); warned(w, 1); prep(w); const r = await w.run(); return { w, r, up: w.calls.find((c) => c[0] === 'updateLead'), done: w.posted(1).find((n) => n.includes('cancelled by the app')) }; };
  for (const meetingType of ['In-person', 'Phone Call']) {
    const x = await run({ meetingType, meetingLink: '', zoomMeetingId: '' });
    assert.equal(x.w.count('deleteMeeting'), 0);
    assert.ok(!/Teams|meeting/i.test(x.done), meetingType);
    assert.deepEqual(x.up[3].clearKeys, ['consultationHeld', 'squareBookingId']);
    assert.ok(!('meeting' in x.r.cancelled[0].steps));
  }
  let x = await run({}, (w) => { w.provider = 'zoom'; });
  assert.equal(x.w.count('deleteMeeting'), 0);
  assert.match(x.done, /delete the Teams meeting by hand if it is still there \(the meeting was not made in Teams\)/);
  assert.deepEqual(x.up[3].clearKeys, ['consultationHeld', 'squareBookingId']);
  x = await run({ zoomMeetingId: '' });
  assert.equal(x.w.count('deleteMeeting'), 0);
  assert.match(x.done, /\(no meeting id on the lead\)/);
  assert.deepEqual(ids(x.r.cancelled), ['1']);
});

/* ── 19. the read budget ── */

test('19. Monday reads: a ready or not-eligible lead is never read; a lead the fresh read rules out is read once in its phase; far-off leads are not even looked at', async () => {
  const w = world({ now: before(40), leads: [
    mkLead(1, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' }),                       // ready
    mkLead(2, { squareConsultTxnId: '', consultPayment: JSON.stringify({ kind: 'cash', amountCents: 33900, on: '2026-12-16', by: 'Melanie', verified: true, package: 'send', at: '2026-12-16T15:00:00Z' }) }),   // staff-recorded
    mkLead(3, { outcome: 'Retain' }),                                                                      // moved on
    mkLead(4, { bookedSlot: '2026-12-25 10:00' }),                                                         // far ahead
    mkLead(5, { fullName: 'Test Client Five', name: 'Test Client Five' }),
    mkLead(6, { consultCountersign: '' }),                                                                 // no e-signature envelope: only a fresh read can tell
    mkLead(7, { consultAgreementSent: '' }),                                                               // package never sent
  ] });
  let r;
  for (let i = 0; i < 10; i++) r = await w.at(before(40 - i * 0.25)).run();
  assert.deepEqual(w.calls.filter((c) => c[0] === 'readLead').map((c) => c[1]), ['6'], 'one read in ten runs');
  assert.equal(r.counts.looked, 6, 'the far-off one is not a candidate');
  assert.deepEqual(r.skipped, { ready: 1, 'not-app-paid': 1, 'moved-on': 1, test: 1, 'no-envelope': 1, 'package-not-sent': 1 });
  assert.deepEqual(w.names(...WRITES), []);
  assert.equal(w.count('squareBooking'), 0); assert.equal(w.count('docStatus'), 0);
  assert.equal(w.count('leads'), 10);
  assert.ok(w.calls.filter((c) => c[0] === 'leads').every((c) => c[1].person === false), 'a scheduled run never asks as a person');
});

test('19b. the list of leads: the shared copy as it is while it is at most 20 minutes old — never a view, never a board read; older or missing → ONE read of the Booked leads', async () => {
  const snap = require('../src/services/leadSnapshot');
  const leadService = require('../src/services/leadService');
  const orig = { copyForJobs: snap.copyForJobs, getLeadSnapshot: snap.getLeadSnapshot, leads: snap.leads, peek: snap.peek, read: leadService.readBookedLeadItems };
  let copy = null, reads = [];
  snap.copyForJobs = () => copy;
  snap.getLeadSnapshot = async () => { throw new Error('a view from a scheduled run'); };
  snap.leads = async () => { throw new Error('a view from a scheduled run'); };
  snap.peek = () => { throw new Error('a view from a scheduled run'); };
  leadService.readBookedLeadItems = async (o) => { reads.push(o); return [{ id: '9', name: 'Read Fresh', column_values: [] }]; };
  try {
    const viewBefore = snap._state().lastViewAt;
    copy = { leads: [{ id: '1' }], at: 0, ageMs: 5 * MIN };
    for (let i = 0; i < 10; i++) assert.deepEqual(await REAL_IO.leads(), { leads: [{ id: '1' }], ageMs: 5 * MIN, from: 'copy' });
    assert.equal(reads.length, 0);
    copy = { leads: [{ id: '1' }], at: 0, ageMs: 20 * MIN };
    assert.equal((await REAL_IO.leads()).from, 'copy', 'exactly 20 minutes is still accepted');
    copy = { leads: [{ id: '1' }], at: 0, ageMs: 25 * MIN };
    let got = await REAL_IO.leads();
    assert.equal(got.from, 'read'); assert.equal(got.ageMs, 0); assert.deepEqual(got.leads.map((l) => l.id), ['9']);
    copy = null;
    got = await REAL_IO.leads();
    assert.equal(got.from, 'read');
    assert.equal(reads.length, 2, 'exactly one read each time');
    assert.deepEqual(reads[0], { columnIds: snap.SNAPSHOT_IDS, updates: false }, 'the list columns only, no notes');
    assert.equal(snap._state().lastViewAt, viewBefore, 'nobody "looked"');
  } finally { Object.assign(snap, { copyForJobs: orig.copyForJobs, getLeadSnapshot: orig.getLeadSnapshot, leads: orig.leads, peek: orig.peek }); leadService.readBookedLeadItems = orig.read; }
  // through a whole run: the run says where its list came from
  const w = world({ leads: [mkLead(1)], now: before(40), mode: 'report' });
  w.copyAge = 7 * MIN;
  const r = await w.run();
  assert.deepEqual(r.copy, { ageMs: 7 * MIN, from: 'copy' }); assert.equal(r.copyAge, 'The list of leads is 7 minutes old.');
});

/* ── 20. never throws; the locks; the preview ── */

test('20. runOnce never throws: the list cannot be read → a result with the error; one lead blowing up does not stop the others', async () => {
  let w = world({ leads: [mkLead(1)], now: before(40) });
  w.fail.leads = 1;
  let r = await w.run();
  assert.equal(r.error, 'leads failed (test)'); assert.equal(r.mode, 'on'); assert.deepEqual(r.warned, []);
  assert.ok(w.errors.some((e) => /the run failed/.test(e)));
  assert.equal(svc.lastRun().error, 'leads failed (test)');
  // one lead cannot be read: listed, the other is still warned
  w = world({ leads: [mkLead(1), mkLead(2)], now: before(40) });
  w.fail.readLead = (id) => id === '1';
  r = await w.run();
  assert.deepEqual(r.unchecked.map((x) => [x.leadId, x.code]), [['1', 'lead-unread']]); assert.deepEqual(ids(r.warned), ['2']);
  // every outside call throwing at once
  w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  for (const k of ['squareBooking', 'docStatus', 'postNote', 'updateLead', 'sendEmail', 'cancelSquare', 'deleteMeeting', 'deleteNote']) w.fail[k] = () => true;
  r = await w.run();
  assert.ok(r && r.mode === 'on'); assert.deepEqual(r.cancelled, []);
});

test('20. one real run at a time; a preview has its own lock — it never makes a real run skip, and a real run never blocks it', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40), mode: 'report' });
  let open; const gate = new Promise((res) => { open = res; });
  const leads = svc.io.leads;
  let first = true;
  svc.io.leads = async (o) => { if (first) { first = false; await gate; } return leads(o); };
  const real = w.run();                                    // held at the list read
  assert.deepEqual(await w.run(), { status: 'already-running', mode: 'report' });
  const preview = await w.run({ dryRun: true });           // not blocked by the real run
  assert.equal(preview.dryRun, true); assert.deepEqual(ids(preview.wouldWarn), ['1']);
  open();
  assert.deepEqual(ids((await real).wouldWarn), ['1']);
  // the other way round: a preview in flight does not make the real run skip
  let open2; const gate2 = new Promise((res) => { open2 = res; });
  first = true;
  svc.io.leads = async (o) => { if (first) { first = false; await gate2; } return leads(o); };
  const p = w.run({ dryRun: true });
  assert.deepEqual(await w.run({ dryRun: true }), { status: 'already-running', mode: 'report' });
  const r = await w.run();
  assert.equal(r.dryRun, false); assert.equal(r.mode, 'report');
  open2(); await p;
});

test('20. the preview does the same reads, does nothing and remembers nothing: the real run after it still reads the lead and sends', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  let r = await w.run({ dryRun: true });
  assert.equal(r.dryRun, true); assert.equal(r.mode, 'on');
  assert.deepEqual(ids(r.wouldWarn), ['1']); assert.deepEqual(r.warned, []);
  assert.deepEqual(w.names(...WRITES), []);
  assert.deepEqual(w.calls[0], ['leads', { person: true }], 'a person looking may use the shared list as a page does');
  assert.equal(svc.lastRun(), null, 'a preview is not "the last run"');
  assert.equal(svc._state().seen.size, 0);
  const reads = w.count('readLead');
  r = await w.run();
  assert.ok(w.count('readLead') > reads); assert.deepEqual(ids(r.warned), ['1']);
  // a preview at the 24-hour mark lists the cancel and leaves everything as it is
  r = await w.at(before(23.9)).run({ dryRun: true });
  assert.deepEqual(ids(r.wouldCancel), ['1']);
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.leads.get('1').bookingStatus, 'Booked'); assert.equal(w.emails.length, 1);
  r = await w.run();
  assert.deepEqual(ids(r.cancelled), ['1']);
});

/* ── 21b. Square and the notes that mean "check by hand" ── */

test('21b. Square: a time that differs, a missing or already-cancelled appointment → nothing is done, staff check by hand; Square down → asked again next run', async () => {
  const at = async (prep, now = before(40)) => { const w = world({ leads: [mkLead(1)], now }); prep(w); const r = await w.run(); return { w, r }; };
  let x = await at((w) => { w.square.get('bk_1').start_at = new Date(SLOT_MS + HOUR).toISOString(); });
  assert.deepEqual(x.r.needsCheck.map((n) => [n.code, n.why]), [['square-time-differs', 'The time in Square is not the time on the lead. Nothing was done.']]);
  assert.deepEqual(x.w.names(...WRITES), []);
  assert.deepEqual(x.r.attention.map((a) => [a.type, a.code]), [['check', 'square-time-differs']]);
  x = await at((w) => { w.square.delete('bk_1'); });
  assert.equal(x.r.needsCheck[0].code, 'square-missing'); assert.deepEqual(x.w.names(...WRITES), []);
  for (const status of ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER']) {
    x = await at((w) => { w.square.get('bk_1').status = status; });
    assert.equal(x.r.needsCheck[0].code, 'square-already-cancelled', status); assert.deepEqual(x.w.names(...WRITES), []);
  }
  x = await at((w) => { w.fail.squareBooking = 1; });
  assert.equal(x.r.unchecked[0].code, 'square-unchecked'); assert.deepEqual(x.w.names(...WRITES), []); assert.deepEqual(x.r.attention, []);
  const r = await x.w.at(before(39.75)).run();
  assert.deepEqual(ids(r.warned), ['1']);
  // a time moved in Square after the warning: no cancel
  x = await at((w) => { warned(w, 1); w.square.get('bk_1').start_at = new Date(SLOT_MS + 24 * HOUR).toISOString(); }, before(23.9));
  assert.equal(x.r.needsCheck[0].code, 'square-time-differs'); assert.deepEqual(x.r.cancelled, []); assert.equal(x.w.count('cancelSquare'), 0);
  // …and it leaves the "check by hand" list once the lead is no longer Booked
  x.w.leads.get('1').bookingStatus = 'Cancelled';
  assert.deepEqual((await x.w.at(before(23.6)).run()).attention, []);
});

test('21b. notes: "package email failed" and "the time needs a look" → never warned, never cancelled, listed for staff; the form\'s own note counts as the form', async () => {
  const cases = [
    ['⚠ Consultation package email FAILED — see the log', 'package-email-failed', 'The package email failed once on this lead. Check by hand.'],
    ['Consultation package NOT sent automatically: no fee on record', 'package-email-failed', 'The package email failed once on this lead. Check by hand.'],
    ['🚨 Two clients are booked for the same time — move one', 'time-in-doubt', 'A note on this lead says the booked time needs a look. Nothing was done.'],
    ['Paid after the slot hold had expired', 'time-in-doubt', 'A note on this lead says the booked time needs a look. Nothing was done.'],
  ];
  for (const [note, code, why] of cases) {
    const w = world({ leads: [mkLead(1)], now: before(40) });
    w.addNote(1, note, before(60));
    let r = await w.run();
    assert.deepEqual(r.needsCheck.map((n) => [n.code, n.why]), [[code, why]], note);
    assert.deepEqual(w.names(...WRITES), []);
    r = await w.at(before(23.9)).run();
    assert.deepEqual(r.cancelled, []); assert.equal(r.needsCheck[0].code, code); assert.deepEqual(w.names(...WRITES), []);
  }
  // the form was sent in (its note is there) but its flag never got set: not warned for the form — and the flag is set now
  const w = world({ leads: [mkLead(1)], now: before(40) });
  w.addNote(1, '📋 Pre-Consultation Form submitted', before(50));
  const r = await w.run();
  assert.deepEqual(r.warned[0].reasons, ['agreement']);
  assert.ok(!w.emails[0].html.includes('/consult/'));
  assert.deepEqual(w.calls.filter((c) => c[0] === 'updateLead').map((c) => [c[1], c[2]]), [['1', { preConsultSubmitted: 'Yes' }]]);
  // in a test run the flag is NOT written
  const w2 = world({ leads: [mkLead(1, { consultAgreementSigned: '2026-12-16' })], now: before(40), mode: 'report' });
  w2.addNote(1, '📋 Pre-Consultation Form submitted', before(50));
  const r2 = await w2.run();
  assert.deepEqual(r2.wouldWarn, []); assert.equal(r2.skipped['form-in-notes'], 1); assert.deepEqual(w2.names(...WRITES), []);
});


/* ════════════════════════════════════════════════════════════════════════════
   Review fixes (2026-12-15)
   ════════════════════════════════════════════════════════════════════════════ */

test('R1. two app instances: a cancel claim only minutes old that this process did not post is LEFT ALONE; it is taken over at the next run', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), w.now - 20e3);          // the other instance, 20 seconds ago
  let r = await w.run();
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  assert.deepEqual(w.names(...WRITES), [], 'nothing at all is written');
  assert.deepEqual(r.unchecked.map((x) => [x.leadId, x.code]), [['1', 'cancel-in-progress']]);
  assert.deepEqual(r.attention, [], 'not a "check by hand" line');
  // 15 minutes later nobody finished it (that instance died): now it is taken over, once
  r = await w.at(before(23.65)).run();
  assert.deepEqual(ids(r.resumed), ['1']); assert.equal(w.count('cancelSquare'), 1); assert.equal(w.emails.length, 1);
});

test('R1. two app instances: the cancel email goes ONCE — an earlier email marker of the other instance wins', async () => {
  const w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  const real = svc.io.updateLead;
  // the other instance posts its email marker while this one is still writing to Monday
  svc.io.updateLead = async (...a) => { w.addNote(1, rules.cancelEmailNote({ slot: SLOT, email: 'c1@example.com' })); return real(...a); };
  const r = await w.run();
  assert.equal(w.emails.length, 0, 'this instance does not send');
  assert.deepEqual(r.cancelled[0].steps.email, { ok: true, did: 'elsewhere' }); assert.equal(r.cancelled[0].told, 'yes');
  assert.equal(w.leads.get('1').bookingStatus, 'Cancelled');
  // the notes cannot be read back → the email still goes (our marker is on the lead)
  const w2 = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w2, 1);
  let n = 0;
  w2.fail.readLead = () => ++n === 3;                                          // the 3rd read is the one before the email
  await w2.run();
  assert.equal(w2.emails.length, 1);
});

test('R2. after a restart: Square cancelled + client told + status write lost, and the client got READY since → the lead is still found (one read) and the cancel is finished', async () => {
  const w = world({ leads: [mkLead(1), mkLead(2, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(23.9) });
  warned(w, 1);
  w.fail.updateLead = () => true;
  let r = await w.run();
  assert.equal(w.emails.length, 1); assert.deepEqual(ids(r.interrupted), ['1']);
  assert.equal(w.square.get('bk_1').status, 'CANCELLED_BY_SELLER');
  // restart; the client fills in the form and signs (both links stay open)
  svc._resetForTests();
  Object.assign(w.leads.get('1'), { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' });
  w.fail.updateLead = 0;
  const reads = w.count('readLead');
  r = await w.at(before(23.5)).run();
  assert.deepEqual(ids(r.resumed), ['1']);
  assert.equal(w.leads.get('1').bookingStatus, 'Cancelled', 'no longer "Booked" for ever');
  assert.equal(w.emails.length, 1, 'the client is not emailed twice');
  assert.equal(w.leads.get('2').bookingStatus, 'Booked', 'a ready lead with no trace of a cancel is only read');
  // each ready lead inside 24 hours is read ONCE per process (lead 1: + the read before... no email → none)
  assert.equal(w.count('readLead'), reads + 2);
  r = await w.at(before(23.25)).run(); r = await w.at(before(19)).run(); r = await w.at(before(10)).run();
  assert.equal(w.count('readLead'), reads + 2, 'never again');
  // not in a test run, and not before the 24-hour mark
  const w3 = world({ leads: [mkLead(3, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(23.9), mode: 'report' });
  await w3.run(); assert.equal(w3.count('readLead'), 0);
  const w4 = world({ leads: [mkLead(4, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(30) });
  await w4.run(); assert.equal(w4.count('readLead'), 0);
  // a burst after a restart is spread out: at most 6 such reads in one run, and never a tripped breaker
  const w5 = world({ leads: Array.from({ length: 9 }, (_, i) => mkLead(600 + i, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })), now: before(23.9) });
  r = await w5.run(); assert.equal(w5.count('readLead'), 6); assert.equal(r.tripped, null);
  r = await w5.at(before(23.65)).run(); assert.equal(w5.count('readLead'), 9); assert.equal(r.tripped, null);
});

test('R2. after a restart: only the claim is left and the client got ready → the claim is taken back, nothing is cancelled', async () => {
  const w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(23) });
  warned(w, 1);
  const claim = w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  const r = await w.run();
  assert.deepEqual(w.calls.filter((c) => c[0] === 'deleteNote'), [['deleteNote', claim]]);
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  assert.deepEqual(ids(r.readyAtCutoff), ['1']);
});

test('R3. Square cancelled by somebody, a leftover claim, and nothing is missing any more → the cancel is recorded but NO "you were not ready" email; staff are told to tell the client', async () => {
  const w = world({ leads: [mkLead(1, { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-19' })], now: before(22) });
  warned(w, 1);
  w.addNote(1, rules.cancelClaimNote({ slot: SLOT }), before(23.9));
  w.square.get('bk_1').status = 'CANCELLED_BY_SELLER';
  const r = await w.run();
  assert.deepEqual(ids(r.resumed), ['1']); assert.equal(w.leads.get('1').bookingStatus, 'Cancelled');
  assert.equal(w.emails.length, 0); assert.equal(r.resumed[0].told, 'unknown');
  assert.ok(w.posted(1).some((n) => n.includes('Please tell the client the consultation is cancelled.')));
  assert.equal(r.attention.length, 1);
});

test('R4. an agreement the client cannot sign (draft / cancelled / declined in Documenso) → never warned, never cancelled; listed to check by hand', async () => {
  let w = world({ leads: [mkLead(1)], now: before(40) });
  w.docs.set('env_1', rules.docStateOf({ status: 'CANCELLED' }));
  let r = await w.run();
  assert.equal(w.emails.length, 0); assert.deepEqual(r.warned, []);
  assert.deepEqual(r.needsCheck.map((x) => [x.leadId, x.code]), [['1', 'agreement-not-signable']]);
  assert.deepEqual(w.names(...WRITES), []);
  // warned while it could be signed, voided afterwards → not cancelled
  w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  w.docs.set('env_1', rules.docStateOf({ document: { status: 'REJECTED' } }));
  r = await w.run();
  assert.deepEqual(r.cancelled, []); assert.equal(w.count('cancelSquare'), 0); assert.equal(w.emails.length, 0);
  assert.deepEqual(r.needsCheck.map((x) => x.code), ['agreement-not-signable']);
  assert.equal(r.attention[0].type, 'check');
});

test('R5. nothing could be cancelled (Square refused, Monday refused, no meeting to delete) → NO "cancelled by the app" note: the reminders keep going, and after the window the consultation goes ahead', async () => {
  const w = world({ leads: [mkLead(1, { meetingType: 'In Person', meetingLink: '', zoomMeetingId: '' })], now: before(23.9) });
  warned(w, 1);
  w.fail.cancelSquare = () => true; w.fail.updateLead = () => true;
  let r = await w.run();
  assert.deepEqual(r.interrupted.map((x) => [x.leadId, x.code, x.told]), [['1', 'cancel-unfinished', 'no']]);
  assert.match(r.interrupted[0].why, /nothing could be cancelled yet\. The consultation is still booked/);
  assert.equal(w.emails.length, 0);
  const all = () => w.posted(1).join('\n');
  assert.ok(!all().includes('Consultation cancelled by the app'), 'no done note while nothing happened');
  assert.equal(rules.clientToldCancelled(all(), SLOT), false, 'the 24-hour and 1-hour reminders and the form chase are not stopped');
  assert.ok(all().includes('Automatic cancel started'), 'only the claim is on the lead');
  // still failing through the whole window …
  r = await w.at(before(22)).run(); r = await w.at(before(20.5)).run();
  assert.ok(!all().includes('Consultation cancelled by the app'));
  // … then the window passes: the claim is taken back, the consultation goes ahead
  r = await w.at(before(19)).run();
  assert.deepEqual(r.interrupted.map((x) => x.code), ['cancel-stopped']);
  assert.ok(!all().includes('Automatic cancel started')); assert.ok(!all().includes('Consultation cancelled by the app'));
  assert.equal(rules.clientToldCancelled(all(), SLOT), false);
  assert.equal(w.leads.get('1').bookingStatus, 'Booked'); assert.equal(w.emails.length, 0);
  // Square refused but the Teams meeting WAS deleted: that is something real → the note is posted
  const w2 = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w2, 1);
  w2.fail.cancelSquare = () => true; w2.fail.updateLead = () => true;
  await w2.run();
  assert.ok(w2.posted(1).some((n) => n.includes('Consultation cancelled by the app') && n.includes('Teams meeting deleted')));
});

test('R6. our own claim is not in what Monday reads back → nothing is sent and nothing is cancelled (fail closed), the claim is taken back', async () => {
  // the warning
  let w = world({ leads: [mkLead(1)], now: before(40) });
  let real = svc.io.readLead;
  svc.io.readLead = async (id) => { const got = await real(id); return { ...got, notes: got.notes.filter((n) => !n.text.includes('is being emailed')) }; };
  let r = await w.run();
  assert.equal(w.emails.length, 0); assert.deepEqual(r.warned, []); assert.equal(r.unchecked[0].code, 'lead-unread');
  assert.equal(w.posted(1).length, 0, 'the claim was taken back');
  // the cancel
  w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  real = svc.io.readLead;
  svc.io.readLead = async (id) => { const got = await real(id); return { ...got, notes: got.notes.filter((n) => !n.text.includes('Automatic cancel started')) }; };
  r = await w.run();
  assert.equal(w.count('cancelSquare'), 0); assert.equal(w.count('updateLead'), 0); assert.equal(w.emails.length, 0);
  assert.equal(r.unchecked[0].code, 'lead-unread'); assert.deepEqual(r.cancelled, []);
  assert.ok(!w.posted(1).some((n) => n.includes('Automatic cancel started')));
});

test('R7. a "check by hand" line leaves once a later look says the consultation is fine', async () => {
  const w = world({ leads: [mkLead(1)], now: before(40) });
  w.square.get('bk_1').start_at = new Date(SLOT_MS + HOUR).toISOString();
  let r = await w.run();
  assert.deepEqual(r.needsCheck.map((x) => x.code), ['square-time-differs']); assert.equal(r.attention.length, 1);
  r = await w.at(before(39.75)).run();
  assert.equal(r.attention.length, 1, 'still there while nothing changed');
  Object.assign(w.leads.get('1'), { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-18' });
  r = await w.at(before(39.5)).run();
  assert.deepEqual(r.attention, [], 'the client is ready: the line is gone');
});

test('R8. Monday keeps failing: a lead is not read for ever — at most 16 tries in one phase; a post-claim check that keeps failing posts at most 3 claims', async () => {
  let w = world({ leads: [mkLead(1)], now: before(47) });
  w.fail.readLead = () => true;
  for (let i = 0; i < 20; i++) await w.at(before(47) + i * 15 * MIN).run();
  assert.equal(w.count('readLead'), 16);
  // the claim is posted, then Square cannot be checked on the read after it
  w = world({ leads: [mkLead(1)], now: before(23.9) });
  warned(w, 1);
  let n = 0;
  w.fail.squareBooking = () => (++n % 2 === 0);                                // every second Square check (the one after the claim) fails
  for (let i = 0; i < 6; i++) await w.at(before(23.9) + i * 15 * MIN).run();
  assert.equal(w.posted(1).filter((x) => x.includes('Automatic cancel started')).length, 0, 'every claim was taken back');
  assert.equal(w.calls.filter((c) => c[0] === 'postNote' && c[2].includes('Automatic cancel started')).length, 3);
  assert.equal(w.count('cancelSquare'), 0);
});

test('R9. a warning\'s time read back from its note is never EARLIER than it was — the morning the clocks go back', () => {
  const slot = '2027-11-08 14:00';
  const read = (sentAtMs, noteAt = sentAtMs + 4000) => rules.readMarkers(
    [{ id: '1', at: noteAt, text: rules.warnSentNote({ slot, sentAtMs, reasons: ['form'], cutoffMs: sentAtMs + 30 * HOUR }).replace(/<[^>]*>/g, '') }], slot).warn;
  const floorMin = (ms) => Math.floor(ms / MIN) * MIN;
  for (const isoAt of ['2027-11-07T09:40:30Z' /* 04:40 EST */, '2027-11-07T07:10:00Z' /* 02:10 EST */, '2027-11-07T12:00:00Z', '2027-11-06T20:00:00Z', '2027-03-14T08:30:00Z' /* 04:30 EDT, spring */]) {
    const at = Date.parse(isoAt);
    const got = read(at);
    assert.equal(got.ok, true, isoAt); assert.ok(got.at >= floorMin(at), `${isoAt}: read back as ${new Date(got.at).toISOString()}`);
    assert.ok(got.at - at <= HOUR, isoAt);
  }
  // 01:30 happens twice that morning: the LATER one counts
  assert.equal(read(Date.parse('2027-11-07T05:30:00Z')).at, Date.parse('2027-11-07T06:30:00Z'));
  // an ordinary day: exactly the written minute, whatever the note's own time
  assert.equal(read(Date.parse('2026-12-18T19:10:00Z'), Date.parse('2026-12-18T19:40:00Z')).at, Date.parse('2026-12-18T19:10:00Z'));
});

test('R10. "Direct consultation is on for somebody" reads the switch exactly as its own gate does (off / 0 / no / a list with no email = off)', () => {
  const dc = require('../src/utils/directConsult');
  const gate = require('../src/services/directConsultService').gate;
  const had = Object.prototype.hasOwnProperty.call(process.env, 'DIRECT_CONSULTATION'), old = process.env.DIRECT_CONSULTATION;
  try {
    for (const [v, want] of [['', false], ['off', false], ['OFF', false], ['0', false], ['false', false], ['no', false], ['junk', false], ['a,b', false],
      ['1', true], ['on', true], ['true', true], ['yes', true], ['shafoli@office.example', true], ['x, melanie@office.example', true]]) {
      assert.equal(dc.usableBySomebody(v), want, `"${v}"`);
      process.env.DIRECT_CONSULTATION = v;
      assert.equal(dc.usableBySomebody(), want, `env "${v}"`);
      // the same answer as the real gate, asked as a signed-in person on the list (or anybody when it is on for all)
      const email = (v.split(',').map((x) => x.trim()).find((x) => x.includes('@'))) || 'anybody@office.example';
      assert.equal(gate({ email, verified: true }).ok, want, `gate "${v}"`);
      assert.equal(REAL_IO.rebookOpen(), want, `the sweep's own test, "${v}"`);
    }
    delete process.env.DIRECT_CONSULTATION;
    assert.equal(dc.usableBySomebody(), false); assert.equal(REAL_IO.rebookOpen(), false);
    // switched "off" in words: the automatic cancel only reports, and says why
    process.env.DIRECT_CONSULTATION = 'off';
    world({ leads: [] }); svc.io.rebookOpen = REAL_IO.rebookOpen;
    assert.deepEqual(svc.effectiveMode(), { mode: 'report', switch: 'on', blockedBy: ['rebook'] });
    assert.equal(rules.rebookWords({ directOn: dc.usableBySomebody() }), 'To book again: book the new time in Square and tell the admin — the app cannot add it yet.');
  } finally { if (had) process.env.DIRECT_CONSULTATION = old; else delete process.env.DIRECT_CONSULTATION; }
});
