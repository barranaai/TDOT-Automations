'use strict';

// The weekly report email (Round 3 step 8, Faran 2026-12-07; switch REPORT_EMAIL off | preview | on).
//
// Pinned here:
//   - the switch: only "preview" and "on" switch it on, read at call time; off = not one side effect;
//   - when: Monday 08:00–16:59 Toronto from an hourly check, across both clock changes; the week's days;
//   - who: firm addresses only, the preview list and the main list never mixed, Reply-To = the first, no tag;
//   - the numbers: the Reporting page's own (kpiService.computeKpis), test records left out, only today's
//     source labels printed; computeKpis stays pure and the fee note is there only when asked for;
//   - privacy: a fixture of marker names, emails, phones, case numbers, tokens, staff names and the retired
//     source labels — none appears in the email, the send-once file, the log or the status line;
//   - at most once: the claim, two app copies → one send, a claim then a crash → never sent again on its own,
//     one test per kind of failure; an old or failed Lead Board read → no send and no claim;
//   - the send-once file's shape guard; the named-admin addresses; Engine Controls and the other pages
//     byte for byte as they were while the switch is off.
//   - "Send now" on a Monday before 08:00 Toronto is refused ("It goes out at 8:00 am.") with nothing read,
//     claimed, written or sent; from 08:00 to Sunday night it is as before; a test and the preview at any hour.
// Offline: the Lead Board, OneDrive and the mail sender are fakes behind the service's io seam. Every name,
// email, phone and number below is made up (the retired labels and the two consultants are read from config).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RE = require('../src/services/reportEmailService');
const routes = require('../src/routes/reportEmailRoutes');
const kpi = require('../src/services/kpiService');
const { LEAD_SOURCES, RETIRED_LEAD_SOURCES } = require('../config/leadSources');
const routing = require('../config/consultantRouting');

const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;
const MON_8 = Date.parse('2026-12-07T13:00:00Z');   // Monday 7 Dec 2026, 08:00 in Toronto (winter time)
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => JSON.parse(JSON.stringify(v));
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

/** Run fn with some settings set (undefined = not set at all), then put them back. */
function withEnvs(values, fn) {
  const names = Object.keys(values), old = {};
  for (const n of names) { old[n] = Object.prototype.hasOwnProperty.call(process.env, n) ? process.env[n] : undefined; if (values[n] === undefined) delete process.env[n]; else process.env[n] = values[n]; }
  const back = () => { for (const n of names) { if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n]; } };
  let r;
  try { r = fn(); } catch (err) { back(); throw err; }
  if (r && typeof r.then === 'function') return r.then((v) => { back(); return v; }, (err) => { back(); throw err; });
  back(); return r;
}
const TEAM = 'owner@tdotimm.com, manager@tdotimm.com,front.desk@tdotimm.com';
const OWNER = 'owner@tdotimm.com';
const HOST = 'https://app.tdotimm.com';   // where the email's one link points (the dummy settings use a made-up host that the privacy checks would trip on)
const modeOn = (fn, more = {}) => withEnvs({ REPORT_EMAIL: 'on', REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER, RENDER_URL: HOST, ...more }, fn);
const modePreview = (fn, more = {}) => withEnvs({ REPORT_EMAIL: 'preview', REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER, RENDER_URL: HOST, ...more }, fn);

// ─── The made-up board ───────────────────────────────────────────────────────
// Reported week: Mon 30 Nov – Sun 6 Dec 2026. Every record carries markers that must never leave the app.

const RCIC = routing.CONSULTANTS.shafoli.name, RCIC_2 = routing.CONSULTANTS.shermin.name;
let seq = 70000;
const marks = (n) => ({
  id: String(n), name: `Zzmarker Person ${n}`, fullName: `Zzmarker Person ${n}`, email: `zzmarker.${n}@example.test`, phone: `+1 416 555 ${String(n).slice(-4)}`,
  caseRef: `2026-ZZM-${String(n).slice(-3)}`, accessToken: `tokzzmarker${n}`, leadOwner: 'Zzmarker Owner', referredBy: 'Zzmarker Referrer',
});
const lead = (day, source, more = {}) => { const n = ++seq; return { ...marks(n), createdAt: `${day}T15:00:00Z`, bookingStatus: 'Not Yet', sourceChannel: source, ...more }; };
const consult = (day, more = {}) => { const n = ++seq; return { ...marks(n), createdAt: '2026-11-20T15:00:00Z', sourceChannel: 'Website', bookingStatus: 'Booked', bookedSlot: `${day} 10:00`, consultationHeld: day, meetingType: 'Virtual', assignedConsultant: n % 2 ? RCIC : RCIC_2, ...more }; };
const act = (o = {}) => ({ invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null, ...o });
const INVITED_AT = MON_8 - 12 * DAY;
const expiredLead = (more = {}) => lead('2026-11-10', 'Phone', { bookingInvite: 'Sent', inviteSentAt: iso(INVITED_AT), ...more });

const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const NEW_LEADS = [
  ...many(6, () => lead('2026-12-01', 'Website')),
  ...many(3, () => lead('2026-12-02', 'Instagram')),
  ...many(2, () => lead('2026-12-03', 'Phone')),
  ...many(2, () => lead('2026-12-03', RETIRED_LEAD_SOURCES[0])),      // an old label that is a person's name
  lead('2026-12-04', RETIRED_LEAD_SOURCES[1]),
  lead('2026-12-04', 'Other'),
  lead('2026-12-04', ''),                                              // no source recorded
  lead('2026-12-05', 'Zzmarker Typed Source'),                         // typed by hand in Monday
  lead('2026-12-05', 'Email'), lead('2026-12-05', 'Facebook'), lead('2026-12-06', 'TikTok'),
];
const CONSULTS = [
  consult('2026-12-01', { squareConsultTxnId: 'pay_zz1', consultOption: JSON.stringify({ feeCents: 30000 }) }),                         // no outcome: waiting
  consult('2026-12-02', { squareConsultTxnId: 'pay_zz2', consultOption: JSON.stringify({ feeCents: 30000 }), outcome: 'Follow-Up' }),
  consult('2026-12-02', { squareConsultTxnId: 'pay_zz3', outcome: 'Newsletter' }),                                                       // no fee on the record: the flat estimate
  consult('2026-12-03', { squareConsultTxnId: 'pay_zz4', consultOption: JSON.stringify({ feeCents: 12345 }), outcome: 'Retain', retainerSent: '2026-12-03', retainerSigned: '2026-12-04', retainerPaid: '2026-12-05' }),
  consult('2026-12-03', { outcome: 'Retain', retainerSent: '2026-12-04', retainerSigned: '2026-12-05' }),
  consult('2026-12-04'),                                                                                                                 // no outcome, Friday: not yet 2 working days
  consult('2026-11-25', { outcome: 'Retain', retainerSent: '2026-12-02' }),                                                              // an earlier consultation, sent in the week
];
const NEXT_WEEK = [consult('2026-12-08'), consult('2026-12-09'), consult('2026-12-11'), consult('2026-12-10', { bookingStatus: 'Slot Held', slotHeldUntil: iso(MON_8 + HOUR), consultationHeld: '' })];
const TEST_ROWS = [
  lead('2026-12-02', 'Website', { fullName: 'Test Client Zzmarker', name: 'Test Client Zzmarker' }),
  consult('2026-12-02', { fullName: 'E2E Zzmarker', name: 'E2E Zzmarker', squareConsultTxnId: 'pay_zz9', outcome: 'Retain', retainerSent: '2026-12-02', retainerSigned: '2026-12-03', retainerPaid: '2026-12-03' }),
];
const EXPIRED = [expiredLead(), expiredLead(), expiredLead({ outcome: 'Newsletter' }), expiredLead({ fullName: 'Test Client Zzmarker Two', name: 'Test Client Zzmarker Two' })];
const BEFORE = [lead('2026-11-27', 'Website'), lead('2026-11-29', 'LinkedIn')];
const BOARD = [...NEW_LEADS, ...CONSULTS, ...NEXT_WEEK, ...TEST_ROWS, ...EXPIRED, ...BEFORE];
const NOTES = new Map(EXPIRED.map((l) => [l.id, act({ invites: [INVITED_AT] })]));
const FACTS = { followUps: { checkedAt: iso(MON_8 - HOUR), due: 4, noDate: 0, unchecked: false }, followUpNeedsDate: false, meeting: null };
const isLeadRow = (l) => RE.io.isLeadRow(l);   // the real rule (the Leads list's own)
const DEPS = { checkFacts: FACTS, notesState: () => ({ at: MON_8 - 4 * MIN, needsFull: false, capped: false }), activityFor: (id) => NOTES.get(String(id)) || null, isLeadRow };

/** Everything that must never be seen outside the app. */
const FORBIDDEN = [/zzmarker/i, /example\.test/i, /555/, /ZZM/, /pay_zz/, new RegExp(RCIC.split(' ')[0], 'i'), new RegExp(RCIC_2.split(' ')[0], 'i'), ...RETIRED_LEAD_SOURCES.map((x) => new RegExp(x.split(' ')[0], 'i'))];
const assertClean = (text, what) => { for (const re of FORBIDDEN) assert.doesNotMatch(String(text), re, `${what}: ${re}`); };

// ─── A fake world: the board, the notes, the send-once file, the mail sender ─

/**
 * The file is kept as TEXT with a version number for its eTag, and the fake write refuses exactly as
 * writeJsonFile does (no etag = only when there is no file; an etag = only over that version).
 * sendPlan: what each send does, in order — nothing/'ok' = accepted, an Error = thrown, 'hang' = never answers.
 * signInPlan: what each mail sign-in does, in order — nothing = good, an Error = thrown.
 */
function world(o = {}) {
  return {
    now: MON_8, leads: BOARD, notes: NOTES, notesAt: null, facts: FACTS, leadAt: null, leadError: null, leadStale: false, heldAt: null, noHeld: false,
    text: null, ver: 0, reads: 0, writes: [], leadReads: 0, sent: [], attempts: 0, sendPlan: [], signIns: 0, signInPlan: [], waits: [], signInDrops: 0, logs: [], warns: [], touched: [],
    readError: null, writeError: null, beforeWrite: null, ...o,
  };
}
function attach(mod, w) {
  const orig = { ...mod.io };
  let ids = 0;
  const hit = (k) => w.touched.push(k);
  Object.assign(mod.io, {
    now: () => w.now,
    readLeads: async () => {
      hit('readLeads'); w.leadReads++;
      await Promise.resolve();
      if (w.leadError) throw w.leadError;
      return { leads: w.leads, at: w.leadAt == null ? w.now : w.leadAt, stale: w.leadStale };
    },
    heldLeads: () => { hit('heldLeads'); return w.noHeld ? null : { leads: w.leads, at: w.heldAt == null ? w.now - 2 * MIN : w.heldAt, ageMs: 2 * MIN }; },
    checkFacts: () => { hit('checkFacts'); return w.facts; },
    notesState: () => { hit('notesState'); return { at: w.notesAt == null ? w.now - 4 * MIN : w.notesAt, needsFull: false, capped: false }; },
    activityFor: (id) => w.notes.get(String(id)) || null,
    isLeadRow: orig.isLeadRow,
    readState: async () => {
      hit('readState'); w.reads++;
      if (w.readError) throw w.readError;
      if (w.text == null) return null;
      let data; try { data = JSON.parse(w.text); } catch (_) { data = undefined; }
      if (!data || typeof data !== 'object' || Array.isArray(data)) { const e = new Error('not a JSON object'); e.corrupt = true; throw e; }
      return { data, etag: `v${w.ver}` };
    },
    writeState: async (data, etag) => {
      hit('writeState');
      if (w.beforeWrite) { const f = w.beforeWrite; w.beforeWrite = null; f(); }
      if (w.writeError) { const e = w.writeError; if (w.writeErrorOnce) { w.writeError = null; } throw e; }
      const ok = etag ? (w.text != null && etag === `v${w.ver}`) : w.text == null;
      if (!ok) { const e = new Error('changed meanwhile'); e.conflict = true; throw e; }
      w.text = JSON.stringify(data); w.ver++; w.writes.push({ etag, data: clone(data) });
      return { etag: `v${w.ver}` };
    },
    sendEmail: async (msg) => {
      hit('sendEmail'); w.attempts++;
      const step = w.sendPlan.shift();
      if (step === 'hang') return new Promise(() => {});
      if (step instanceof Error) throw step;
      w.sent.push(msg);
      return { sendId: null, via: 'default', stamped: false };
    },
    mailSignIn: async () => { hit('mailSignIn'); w.signIns++; const step = w.signInPlan.shift(); if (step instanceof Error) throw step; },
    dropMailSignIn: () => { hit('dropMailSignIn'); w.signInDrops++; },
    wait: async (ms) => { w.waits.push(ms); },
    claimId: () => `claim-${++ids}-${w.sent.length}`,
    log: (m) => w.logs.push(m), warn: (m) => w.warns.push(m),
  });
  w.file = () => JSON.parse(w.text);
  return () => { Object.assign(mod.io, orig); mod._reset(); };
}
/** One world on the service under test; done() puts everything back. */
function one(o = {}) { const w = world(o); w.done = attach(RE, w); return w; }
/** A second, separate copy of the service (as a second app copy during a deploy holds its own). */
function secondCopy() {
  const p = require.resolve('../src/services/reportEmailService');
  const first = require.cache[p];
  delete require.cache[p];
  const B = require(p);
  require.cache[p] = first;
  return B;
}
const mailFail = (status, detail = '{"error":{"message":"zzmarker.leak@example.test is not allowed"}}') => new Error(`sendMail failed (${status}): ${detail}`);
const said = (w) => [...w.logs, ...w.warns, w.text || ''].join('\n');

// ─── The switch ──────────────────────────────────────────────────────────────

test('the switch: only "preview" and "on" switch it on — unset, off and anything unknown are off; read at call time', () => {
  for (const v of [undefined, '', ' ', 'off', 'OFF', '1', 'true', 'yes', 'send', 'on,preview', 'previews', 'test', 'record']) withEnvs({ REPORT_EMAIL: v }, () => assert.equal(RE.mode(), 'off', JSON.stringify(v)));
  for (const v of ['on', ' On ', 'ON']) withEnvs({ REPORT_EMAIL: v }, () => assert.equal(RE.mode(), 'on', JSON.stringify(v)));
  for (const v of ['preview', ' Preview ', 'PREVIEW']) withEnvs({ REPORT_EMAIL: v }, () => assert.equal(RE.mode(), 'preview', JSON.stringify(v)));
});

test('switch off: the hourly check, "Send now", "Send test to me" and the status line touch NOTHING — no board read, no file, no mail, not even the clock', async () => {
  const orig = { ...RE.io };
  const touched = [];
  for (const k of Object.keys(RE.io)) RE.io[k] = (...a) => { touched.push(k); return orig[k](...a); };
  try {
    for (const v of [undefined, 'off', 'yes', 'send']) {
      await withEnvs({ REPORT_EMAIL: v, REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER }, async () => {
        assert.deepEqual(await RE.tick(), { ok: true, outcome: 'off' });
        assert.deepEqual(await RE.runEdition({ by: 'admin', again: true }), { ok: true, outcome: 'off' });
        assert.deepEqual(await RE.sendNow({ again: true }), { ok: true, outcome: 'off' });
        const t = await RE.sendTest({ email: OWNER });
        assert.equal(t.ok, false); assert.equal(t.outcome, 'off');
        const st = await RE.status();
        assert.equal(st.mode, 'off');
        assert.equal(st.line, 'Weekly report email: switched off (REPORT_EMAIL). Nothing is sent, read or written.');
      });
    }
    assert.deepEqual(touched, [], 'no side effect of any kind while off');
  } finally { Object.assign(RE.io, orig); RE._reset(); }
});

test('switch off: the on-screen preview looks only at what the app already holds — never a board read, the file or the mail sender', async () => {
  const w = one();
  try {
    await withEnvs({ REPORT_EMAIL: undefined, REPORT_EMAIL_TO: TEAM }, async () => {
      const p = RE.preview();
      assert.equal(p.ok, true);
      assert.equal(p.subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026', 'no [Preview] while off: it is the email as it would read');
      assert.match(p.text, /this preview shows the copy the app already holds; the real email reads the Lead Board again first\)/);
      assert.match(p.text, /Figures as of 7 Dec 2026, 7:58 am \(Toronto\)/, 'the held copy\'s own time');
    });
    for (const k of ['readLeads', 'readState', 'writeState', 'sendEmail', 'dropMailSignIn']) assert.ok(!w.touched.includes(k), `never ${k}`);
    assert.deepEqual([...new Set(w.touched)].sort(), ['checkFacts', 'heldLeads', 'notesState']);
    assert.equal(w.sent.length, 0); assert.equal(w.text, null);
    w.noHeld = true;
    const none = RE.preview();
    assert.equal(none.ok, false);
    assert.match(none.reason, /holds no Lead Board copy yet/);
  } finally { w.done(); }
});

// ─── When: Monday 08:00–16:59 Toronto, across both clock changes ─────────────

test('the hour test: a Monday from 08:00 to 16:59 in Toronto — in winter time and in summer time', () => {
  const at = (z) => RE.inSendWindow(Date.parse(z));
  // Winter (UTC-5): 08:00 = 13:00Z.
  assert.equal(at('2026-12-07T12:59:59Z'), false, 'Monday 07:59');
  assert.equal(at('2026-12-07T13:00:00Z'), true, 'Monday 08:00');
  assert.equal(at('2026-12-07T21:59:59Z'), true, 'Monday 16:59');
  assert.equal(at('2026-12-07T22:00:00Z'), false, 'Monday 17:00');
  assert.equal(at('2026-12-08T13:00:00Z'), false, 'Tuesday 08:00');
  assert.equal(at('2026-12-06T13:00:00Z'), false, 'Sunday 08:00');
  assert.equal(at('2026-12-08T02:00:00Z'), false, 'Monday 21:00 (already Tuesday in UTC)');
  // Summer (UTC-4): 08:00 = 12:00Z.
  assert.equal(at('2026-07-06T11:59:59Z'), false);
  assert.equal(at('2026-07-06T12:00:00Z'), true);
  assert.equal(at('2026-07-06T20:59:59Z'), true);
  assert.equal(at('2026-07-06T21:00:00Z'), false);
  assert.deepEqual(RE.torontoWeekdayHour(Date.parse('2026-12-07T05:00:00Z')), { weekday: 'Mon', hour: 0 }, 'midnight reads 0, never 24');
});

test('across both clock changes: an hourly check hits the same nine hours (08–16) on every Monday and no other day', () => {
  // The clocks go forward on Sun 8 Mar 2026 and back on Sun 1 Nov 2026.
  for (const [from, to, mondays] of [['2026-02-28', '2026-03-17', ['2026-03-02', '2026-03-09', '2026-03-16']], ['2026-10-24', '2026-11-10', ['2026-10-26', '2026-11-02', '2026-11-09']]]) {
    const hits = {};
    for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${to}T00:00:00Z`); t += HOUR) {
      if (!RE.inSendWindow(t)) continue;
      const day = new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
      (hits[day] = hits[day] || []).push(RE.torontoWeekdayHour(t).hour);
    }
    assert.deepEqual(Object.keys(hits), mondays, 'only the Mondays');
    for (const d of mondays) assert.deepEqual(hits[d], [8, 9, 10, 11, 12, 13, 14, 15, 16], `${d}: nine checks, 08 to 16`);
  }
  // The first check of the Monday after each change is at a different UTC hour — and it is 08:00 in Toronto both times.
  assert.equal(RE.inSendWindow(Date.parse('2026-03-09T12:00:00Z')), true, 'Mon 9 Mar, summer time: 08:00 = 12:00Z');
  assert.equal(RE.inSendWindow(Date.parse('2026-03-02T12:00:00Z')), false, 'Mon 2 Mar, winter time: 12:00Z is 07:00');
  assert.equal(RE.inSendWindow(Date.parse('2026-11-02T12:00:00Z')), false, 'Mon 2 Nov, winter time again: 12:00Z is 07:00');
  assert.equal(RE.inSendWindow(Date.parse('2026-11-02T13:00:00Z')), true);
  assert.equal(RE.inSendWindow(Date.parse('2026-10-26T12:00:00Z')), true, 'Mon 26 Oct, still summer time');
});

test('the week: the Monday–Sunday before the Toronto day, by the Reporting page\'s own rule — also over the clock-change weeks and late on a Sunday', () => {
  const ui = require('../src/routes/reportPeriodsUi').reportPeriodsUi();
  const W = RE.weeks(MON_8);
  assert.deepEqual(W, { key: '2026-11-30', last: { from: '2026-11-30', to: '2026-12-06', label: '30 Nov – 6 Dec 2026' }, next: { from: '2026-12-07', to: '2026-12-13', label: '7 Dec – 13 Dec 2026' } });
  for (const now of [MON_8, Date.parse('2026-03-09T12:00:00Z'), Date.parse('2026-11-02T13:00:00Z'), Date.parse('2027-01-04T13:00:00Z')]) {
    const w = RE.weeks(now), page = ui.ask('last-week', now), cur = ui.ask('this-week', now);
    assert.deepEqual([w.last.from, w.last.to, w.next.from, w.next.to], [page.from, page.to, cur.from, cur.to], 'the page\'s "Last week" and "This week"');
  }
  assert.equal(RE.weeks(Date.parse('2026-03-09T12:00:00Z')).last.from, '2026-03-02');
  assert.equal(RE.weeks(Date.parse('2026-03-09T12:00:00Z')).last.to, '2026-03-08', 'the week the clocks went forward');
  assert.equal(RE.weeks(Date.parse('2026-11-02T13:00:00Z')).last.from, '2026-10-26');
  assert.equal(RE.weeks(Date.parse('2026-11-02T13:00:00Z')).last.to, '2026-11-01', 'the week the clocks went back');
  // Sunday 22:30 in Toronto is already Monday in UTC: the week is still the Toronto one.
  assert.equal(RE.weeks(Date.parse('2026-12-07T03:30:00Z')).key, '2026-11-23');
  assert.equal(RE.weeks(Date.parse('2027-01-04T13:00:00Z')).last.label, '28 Dec 2026 – 3 Jan 2027', 'over the new year');
});

test('the scheduler: one hourly job, the switch checked before anything else, no cron time zone, and no boot line while off', () => {
  const src = read('src/services/scheduler.js');
  assert.match(src, /cron\.schedule\('0 \* \* \* \*', \(\) => \{\s*const re = require\('\.\/reportEmailService'\);\s*if \(re\.mode\(\) === 'off'\) return;\s*re\.tick\(\)\.catch\(/);
  assert.equal((src.match(/re\.tick\(/g) || []).length, 1, 'one job only');
  assert.equal((src.match(/reportEmailService/g) || []).length, 2, 'named twice: the job, and the boot line printed only while on');
  assert.doesNotMatch(src, /timezone\s*:/, 'never node-cron\'s own time zone (it skips a run when the clocks change)');
  const logs = src.split('\n').filter((ln) => /console\.log\(/.test(ln) && /weekly report email/i.test(ln));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\s*if \(require\('\.\/reportEmailService'\)\.mode\(\) !== 'off'\) console\.log\(/);
});

// ─── Who gets it ─────────────────────────────────────────────────────────────

test('a firm address is exactly …@tdotimm.com — nothing that only looks like it', () => {
  for (const ok of ['owner@tdotimm.com', ' Owner@TDOTIMM.com ', 'front.desk+reports@tdotimm.com', 'a_b-c@tdotimm.com']) assert.equal(RE.firmAddress(ok), ok.trim().toLowerCase(), ok);
  for (const bad of ['', null, undefined, 'owner', 'owner@', '@tdotimm.com', 'owner@gmail.com', 'owner@mail.tdotimm.com', 'owner@tdotimm.com.evil.example', 'owner@tdotimm.co', 'owner@xtdotimm.com',
    'Owner <owner@tdotimm.com>', 'owner@tdotimm.com>', 'a@b@tdotimm.com', 'owner@tdotimm.com, x@example.test', 'owner @tdotimm.com', 'owner@tdotimm.com\nBcc: x@example.test', '.owner@tdotimm.com', 'owner@tdotimm.com.',
    'owner.@tdotimm.com', 'front..desk@tdotimm.com', 'a...b@tdotimm.com', 'a.b.@tdotimm.com']) {
    assert.equal(RE.firmAddress(bad), '', JSON.stringify(bad));
  }
});

test('the list: the main list for "on", the preview list for "preview" — never both; outside addresses are dropped and only counted', () => {
  const env = { REPORT_EMAIL_TO: ' Owner@tdotimm.com, manager@tdotimm.com ; zzmarker.friend@example.test, owner@tdotimm.com,, someone@mail.tdotimm.com', REPORT_EMAIL_PREVIEW_TO: 'owner@tdotimm.com, zzmarker.other@example.test' };
  assert.deepEqual(RE.recipients('on', env), { to: ['owner@tdotimm.com', 'manager@tdotimm.com'], dropped: 2, setting: 'REPORT_EMAIL_TO' });
  assert.deepEqual(RE.recipients('preview', env), { to: ['owner@tdotimm.com'], dropped: 1, setting: 'REPORT_EMAIL_PREVIEW_TO' });
  assert.deepEqual(RE.recipients('off', env), { to: [], dropped: 0, setting: '' });
  assert.deepEqual(RE.recipients('on', {}), { to: [], dropped: 0, setting: 'REPORT_EMAIL_TO' });
  assert.deepEqual(RE.recipients('preview', { REPORT_EMAIL_TO: TEAM }), { to: [], dropped: 0, setting: 'REPORT_EMAIL_PREVIEW_TO' }, 'preview with no preview list never falls back to the main list');
});

// ─── The numbers ─────────────────────────────────────────────────────────────

test('every number is the Reporting page\'s own (computeKpis on the week), with the test records left out', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const list = BOARD.filter((l) => !kpi.TEST_NAME_RE.test(l.fullName));
  const K = kpi.computeKpis(list, '', { now: MON_8, from: '2026-11-30', to: '2026-12-06', outcomes: true, consultants: true, checks: true, checkFacts: FACTS, feeNotes: true });
  const N = kpi.computeKpis(list, '', { now: MON_8, from: '2026-12-07', to: '2026-12-13', consultants: true });
  assert.equal(F.key, '2026-11-30');
  assert.equal(F.leads, 20); assert.equal(F.leads, K.funnel.leads);
  assert.equal(F.booked, 6); assert.equal(F.booked, K.consultants.totals.booked);
  assert.equal(F.timePassed, 6); assert.equal(F.timePassed, K.outcomes.base); assert.equal(F.timePassed, K.consultants.totals.timePassed);
  assert.equal(F.outcomeRecorded, 4); assert.equal(F.outcomeRecorded, K.outcomes.base - K.outcomes.groups.none); assert.equal(F.outcomeRecorded, K.consultants.totals.outcomeRecorded);
  assert.equal(F.signedSoFar, 2); assert.equal(F.signedSoFar, K.outcomes.signed);
  assert.equal(F.signedRate, 33.3); assert.equal(F.signedRate, K.outcomes.signedRate);
  assert.equal(F.bookedNext, 3); assert.equal(F.bookedNext, N.consultants.totals.booked);
  assert.deepEqual([F.sent, F.signed, F.paid], [3, 2, 1]);
  assert.deepEqual([F.sent, F.signed, F.paid], [K.retainers.sent, K.retainers.signed, K.retainers.paid]);
  assert.equal(F.flatEstimate, 1); assert.equal(F.flatEstimate, K.feeNotes.flatEstimate);
  assert.equal(F.fees, Math.round(K.consultations.revenue / 10) * 10);
  assert.equal(F.fees % 10, 0, 'rounded to $10');
  assert.equal(F.waiting, 1); assert.equal(F.waiting, K.checks.waiting.count);
  assert.equal(F.followUpsDue, 4); assert.equal(F.followUpsCheckedAt, FACTS.followUps.checkedAt);
  assert.equal(F.expired, 2, 'the Expired tab minus the one with an outcome; the test record is left out');
  assert.ok(F.booked >= F.timePassed && F.timePassed >= F.outcomeRecorded && F.timePassed >= F.signedSoFar, 'the consultation numbers sit inside one another');
  // The test records really would have changed the numbers.
  const withTests = kpi.computeKpis(BOARD, '', { now: MON_8, from: '2026-11-30', to: '2026-12-06' });
  assert.equal(withTests.funnel.leads, 21); assert.equal(withTests.retainers.signed, 3);
});

test('leads by source: only today\'s labels are named; "Other", a retired label, typed text and "no source" are ONE count, said last and never ranked; everything adds up', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  assert.deepEqual(F.sources, [{ label: 'Website', count: 6 }, { label: 'Instagram', count: 3 }, { label: 'Phone', count: 2 }, { label: 'Email', count: 1 }, { label: 'Facebook', count: 1 }]);
  assert.equal(F.sourcesRest, 1, 'TikTok: a tie goes by the list\'s own order (Email, Facebook, then TikTok)');
  assert.equal(F.sourcesOther, 6, 'the one marked Other, three with an old label, one typed by hand, one with no source');
  assert.equal(F.sources.reduce((n, x) => n + x.count, 0) + F.sourcesRest + F.sourcesOther, F.leads);
  for (const x of F.sources) { assert.ok(LEAD_SOURCES.includes(x.label), `${x.label} is on today's list`); assert.notEqual(x.label, 'Other', '"Other" is never in the ranking'); }
  // "Other" stays out of the ranking even when it is the biggest count — and there is one "other" on the line, not two.
  const mostly = RE.figures([...many(5, () => lead('2026-12-01', 'Other')), lead('2026-12-01', 'Phone')], MON_8, DEPS);
  assert.deepEqual([mostly.sources, mostly.sourcesRest, mostly.sourcesOther], [[{ label: 'Phone', count: 1 }], 0, 5]);
  const line = RE.buildEmail(mostly, { asOf: MON_8 }).text.split('\n').find((x) => x.startsWith('- By source'));
  assert.equal(line, '- By source: Phone 1 · “Other”, an old label or no source 5');
  assert.equal(RE.buildEmail(RE.figures([lead('2026-12-01', '')], MON_8, DEPS), { asOf: MON_8 }).text.split('\n').find((x) => x.startsWith('- By source')), '- By source: “Other”, an old label or no source 1');
  for (const old of RETIRED_LEAD_SOURCES) assert.ok(!LEAD_SOURCES.includes(old), 'a retired label is not on today\'s list');
});

test('a percentage only on a base of 5 or more; "not checked" and "not counted" are said, never shown as 0', () => {
  const small = CONSULTS.slice(0, 4);
  const F = RE.figures(small, MON_8, { ...DEPS, checkFacts: { followUps: { checkedAt: '', due: 0, noDate: 0, unchecked: false } } });
  assert.equal(F.timePassed, 4); assert.equal(F.signedSoFar, 1); assert.equal(F.signedRate, null);
  assert.equal(F.followUpsDue, null, 'no check since the app started: not a 0');
  const t = RE.buildEmail(F, { asOf: MON_8 }).text;
  assert.match(t, /- Signed so far: 1 of 4 \(no percentage on fewer than 5\)\n/);
  assert.doesNotMatch(t, /%/);
  assert.match(t, /- Follow-up date passed: not checked \(the Needs attention list has not been checked since the app restarted\)\n/);
  const unread = RE.figures(small, MON_8, { ...DEPS, checkFacts: { followUps: { checkedAt: iso(MON_8 - HOUR), due: 7, noDate: 0, unchecked: true } } });
  assert.equal(unread.followUpsDue, null);
  assert.match(RE.buildEmail(unread, { asOf: MON_8 }).text, /- Follow-up date passed: not checked \(the Needs attention list’s last check could not read the client records\)\n/);
  // The notes copy: not read yet, too old, or waiting for a full re-read → the line is skipped. The figures keep the
  // exact reason; the email says all three in the same plain words (never "22 minutes" or "a full re-read").
  for (const [state, why] of [[{ at: 0 }, 'the notes copy was not ready'], [{ at: MON_8 - 23 * MIN }, 'the notes copy was more than 22 minutes old'], [{ at: MON_8 - MIN, needsFull: true }, 'the notes copy was waiting for a full re-read'], [null, 'the notes copy was not ready']]) {
    const g = RE.figures(BOARD, MON_8, { ...DEPS, notesState: () => state });
    assert.equal(g.expired, null); assert.equal(g.expiredWhy, why);
    const m = RE.buildEmail(g, { asOf: MON_8 });
    assert.ok(m.text.includes('- Invites expired, no booking and no outcome: not counted this time (the app’s copy of the notes was not ready)\n'));
    assert.ok(m.html.includes('<li style="margin:0 0 4px">Invites expired, no booking and no outcome: not counted this time (the app’s copy of the notes was not ready)</li>'), 'no number, so nothing bold');
    for (const part of [m.text, m.html]) assert.doesNotMatch(part, /22 minutes|full re-read|the notes copy was/);
  }
  // A count that broke for another reason is not put down to the notes copy: its own words stay.
  const broke = RE.figures(BOARD, MON_8, { ...DEPS, notesState: () => { throw new Error('made-up failure'); } });
  assert.equal(broke.expired, null); assert.equal(broke.expiredWhy, 'it could not be counted');
  assert.ok(RE.buildEmail(broke, { asOf: MON_8 }).text.includes('- Invites expired, no booking and no outcome: not counted this time (it could not be counted)\n'));
  // No reason handed in at all reads as "not ready" (as before).
  assert.ok(RE.buildEmail({ ...broke, expiredWhy: '' }, { asOf: MON_8 }).text.includes('not counted this time (the app’s copy of the notes was not ready)\n'));
  assert.equal(RE.figures(BOARD, MON_8, {}).expired, null, 'nothing handed in: skipped, never a guess');
});

test('the numbers do not depend on which REPORTS parts are switched on for the page', async () => {
  const base = await withEnvs({ REPORTS: undefined, REPORT_CONSULTANTS: undefined }, () => RE.figures(BOARD, MON_8, DEPS));
  for (const reports of ['', 'periods', 'outcomes,checks', 'periods,outcomes,breakdowns,checks', 'nonsense']) {
    assert.deepEqual(await withEnvs({ REPORTS: reports, REPORT_CONSULTANTS: 'on' }, () => RE.figures(BOARD, MON_8, DEPS)), base, `REPORTS=${reports}`);
  }
  const src = read('src/services/reportEmailService.js');
  assert.doesNotMatch(src, /reportParts|reportViewers|getKpis\(|getTrend\(|\.leads\(\)/, 'no page switch is asked, and never the shared-copy shortcuts that drop the copy\'s time');
  assert.doesNotMatch(read('config/reportParts.js'), /email/i, 'the email is not a REPORTS part: it has its own switch');
});

test('computeKpis stays pure: the list and its records are not changed, the same question gives the same answer', () => {
  const frozen = BOARD.map((l) => Object.freeze({ ...l }));
  Object.freeze(frozen);
  const before = JSON.stringify(frozen);
  const a = RE.figures(frozen, MON_8, DEPS), b = RE.figures(frozen, MON_8, DEPS);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(frozen), before);
  assert.deepEqual(RE.buildEmail(a, { asOf: MON_8 }), RE.buildEmail(b, { asOf: MON_8 }));
});

test('the fee note ("at the flat estimate") is in computeKpis\' answer only when asked for — otherwise the same keys and numbers as before', () => {
  for (const [month, opts] of [['2026-12', {}], ['', {}], ['', { from: '2026-11-30', to: '2026-12-06' }], ['2026-12', { outcomes: true, breakdowns: true, checks: true, consultants: true }]]) {
    const off = kpi.computeKpis(BOARD, month, { now: MON_8, ...opts });
    assert.ok(!('feeNotes' in off));
    for (const v of [false, 'true', 1, 'on', null, undefined, {}]) assert.ok(!('feeNotes' in kpi.computeKpis(BOARD, month, { now: MON_8, ...opts, feeNotes: v })), `feeNotes: ${String(v)} is not a yes`);
    const { feeNotes, ...rest } = kpi.computeKpis(BOARD, month, { now: MON_8, ...opts, feeNotes: true });
    assert.deepEqual(rest, off, 'every other figure is the same');
    assert.deepEqual(Object.keys(feeNotes), ['flatEstimate']);
  }
  assert.deepEqual(Object.keys(kpi.computeKpis(BOARD, '2026-12', { now: MON_8 })), ['month', 'totalLeads', 'consultations', 'retainers', 'funnel']);
  // The flat estimate is the very branch the revenue takes: a paid booking with no fee on the record.
  const paid = (more) => consult('2026-12-02', { squareConsultTxnId: 'pay_x', ...more });
  const flat = kpi.computeKpis([paid({})], '2026-12', { now: MON_8, feeNotes: true });
  const count = (rows) => kpi.computeKpis(rows, '2026-12', { now: MON_8, feeNotes: true }).feeNotes.flatEstimate;
  assert.equal(flat.feeNotes.flatEstimate, 1);
  assert.ok(flat.consultations.revenue > 0, 'counted at the flat fee');
  assert.equal(count([paid({ consultOption: JSON.stringify({ feeCents: 45000 }) })]), 0);
  assert.equal(count([paid({ consultOption: 'not json' }), paid({ consultOption: JSON.stringify({ minutes: 30 }) }), paid({ consultOption: JSON.stringify({ feeCents: 0 }) })]), 2, 'unreadable or no fee = flat; a fee of 0 is a fee');
  assert.equal(count([consult('2026-12-02', {})]), 0, 'not paid through the booking link: not in the revenue line, so not here');
  assert.ok(!('feeNotes' in kpi.computeTrend(BOARD, { now: MON_8 })), 'the charts are not touched');
});

// ─── The email ───────────────────────────────────────────────────────────────

test('the email: subject, the lines, the footer with how each number is counted, "figures as of" and the link to Reporting', async () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const m = await withEnvs({ RENDER_URL: 'https://app.example.test/' }, () => RE.buildEmail(F, { asOf: MON_8 - 30 * 1000 }));
  assert.equal(m.subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026');
  const lines = m.text.split('\n');
  // The first line is the week at a glance — the body no longer repeats the subject as a heading.
  assert.equal(lines[0], 'Last week: 20 new leads · 6 consultations booked · 2 retainers signed · 1 first payment');
  assert.equal(lines[1], 'Week of 30 Nov – 6 Dec 2026, Monday to Sunday, Toronto time. Counts only — no client is named.');
  for (const part of [m.text, m.html]) assert.doesNotMatch(part, /TDOT weekly report/, 'the subject\'s words are in the subject only');
  for (const want of [
    'New leads',
    '- Added in the week: 20',
    '- By source (top five): Website 6 · Instagram 3 · Phone 2 · Email 1 · Facebook 1 · other listed sources 1 · “Other”, an old label or no source 6',
    'Consultations with their day in the week',
    '- Booked: 6',
    '- Time passed: 6 of 6',
    '- Outcome recorded: 4 of 6',
    '- Signed so far: 2 of 6 (33.3%)',
    '- Booked for the week now starting (7 Dec – 13 Dec 2026): 3',
    'Retainers — each step dated in the week (can be other clients)',
    '- Sent: 3', '- Signed: 2', '- First payment: 1',
    'Consultation fees',
    `- Before HST. Refunds are not deducted, except for cancelled consultations: about $${F.fees} — 1 of them counted at the standard fee (no fee on the record)`,
    'Open now — from any week, counted today',
    '- Waiting for an outcome: 1',
    '- Follow-up date passed: 4 — Needs attention list, checked 7 Dec 2026, 7:00 am (Toronto)',
    '- Invites expired, no booking and no outcome: 2 records',
    'Open the Reporting page (sign-in needed): https://app.example.test/admin/dashboard/summary#reporting',
    'How each number is counted',
    'Figures as of 7 Dec 2026, 7:59 am (Toronto) — the Lead Board as it was read then. A later edit to a record changes past weeks.',
    'Reporting (sign-in needed): https://app.example.test/admin/dashboard/summary#reporting',
  ]) assert.ok(lines.includes(want), `the email says: ${want}`);
  // The old wording is gone from both parts.
  for (const part of [m.text, m.html]) assert.doesNotMatch(part, /flat estimate|counted today, not for last week|records, not people|the attention list’s check of|the rest of today’s sources|consultation day in the week\)/);
  // The HTML says the same words, escaped, and nothing else is in it. (A bold figure and the worded link sit inside
  // their line, so those two tags are taken out before the lines are cut at the others.)
  const words = (html) => html.replace(/<\/?b>|<a [^>]*>|<\/a>/g, '').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');   // a no-break space (the headline's) is a space
  const fromHtml = words(m.html).split('\n').map((x) => x.trim()).filter(Boolean);
  const linkOnly = (ln) => ln.startsWith('Reporting (sign-in needed):') || ln.startsWith('Open the Reporting page (sign-in needed):');
  for (const ln of lines.map((x) => x.replace(/^- /, '').trim()).filter(Boolean)) {
    if (linkOnly(ln)) continue;
    assert.ok(fromHtml.includes(ln), `in the HTML too: ${ln}`);
  }
  // … and the other way round: every line of the HTML is a line of the plain text (the two link lines carry the address there).
  const fromText = lines.map((x) => x.replace(/^- /, '').trim()).filter(Boolean);
  for (const ln of fromHtml) {
    if (ln === 'Open the Reporting page (sign-in needed)' || linkOnly(ln)) continue;
    assert.ok(fromText.includes(ln), `in the plain text too: ${ln}`);
  }
  assert.ok(fromHtml.includes('Open the Reporting page (sign-in needed)'));
  // The two links: the worded one right after the numbers (normal size), and the plain address once, in the small print.
  const A = '<a href="https://app.example.test/admin/dashboard/summary#reporting">';
  assert.equal(m.html.split(A).length - 1, 2);
  assert.ok(m.html.includes(`</ul><p style="margin:16px 0 0">${A}Open the Reporting page</a> (sign-in needed)</p><hr `), 'after the last numbers, before the small print');
  assert.ok(m.html.includes(`<p style="margin:0">Reporting (sign-in needed): ${A}https://app.example.test/admin/dashboard/summary#reporting</a></p>`));
  assert.equal(m.html.split('>https://app.example.test/admin/dashboard/summary#reporting<').length - 1, 1, 'the plain address is shown once');
  assert.equal(m.text.split('https://app.example.test/admin/dashboard/summary#reporting').length - 1, 2);
  assert.match(m.html, /<a href="https:\/\/app\.example\.test\/admin\/dashboard\/summary#reporting">/);
  // The footer says why "Booked" is not the page's "Consultations booked" card, and what the last source count holds.
  assert.ok(m.text.includes('- “Booked” here, and “consultations booked” in the first line, are not the “Consultations booked” card on the Reporting page. That card also counts consultations about an existing client’s current file, and it goes by the booked time only.\n'));
  assert.ok(m.text.includes('- The last source count holds the leads marked “Other”, every older label and the leads with no source recorded.\n'));
  assert.doesNotMatch(m.html, /<script|<img|<form|javascript:/i);
  // Money over a thousand reads with a comma; an unreadable date is said only when there is one.
  assert.match(RE.buildEmail({ ...F, fees: 12340 }, { asOf: MON_8 }).text, /- Before HST. Refunds are not deducted, except for cancelled consultations: about \$12,340 — 1 of them counted at the standard fee \(no fee on the record\)\n/);
  assert.doesNotMatch(m.text, /no readable day/);
  assert.match(RE.buildEmail({ ...F, unreadable: 2 }, { asOf: MON_8 }).text, /- 2 records have a date with no readable day: counted under the month on the Reporting page, not in this week\./);
  assert.match(await withEnvs({ RENDER_URL: undefined }, () => RE.buildEmail(F, { asOf: MON_8 }).text), /https:\/\/app\.tdotimm\.com\/admin\/dashboard\/summary#reporting$/);
});

test('the words: never "completed" or "retained" — time passed, outcome recorded, signed, first payment', () => {
  const m = RE.buildEmail(RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8, prefix: '[Preview]' });
  for (const part of [m.subject, m.text, m.html]) assert.doesNotMatch(part, /completed|retained/i);
  for (const word of ['Time passed', 'Outcome recorded', 'Signed so far', 'First payment']) assert.ok(m.text.includes(word));
  for (const st of [{ mode: 'on', setting: 'REPORT_EMAIL_TO', to: 3, state: 'sent', entry: { sentAt: iso(MON_8), to: 3 } }, { mode: 'preview', setting: 'REPORT_EMAIL_PREVIEW_TO', to: 0, state: 'unknown' }, null]) {
    assert.doesNotMatch(RE.statusLine(st), /completed|retained/i);
  }
});

test('the first line: the week at a glance — four counts, one or many said rightly, bold in the HTML, always "Last week"', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const first = (G, now = MON_8) => RE.buildEmail(G, { asOf: now }).text.split('\n')[0];
  // The four numbers are the ones of the lines below — nothing is counted for the headline.
  assert.equal(first(F), `Last week: ${F.leads} new leads · ${F.booked} consultations booked · ${F.signed} retainers signed · ${F.paid} first payment`);
  assert.equal(first({ ...F, leads: 1, booked: 1, signed: 1, paid: 1 }), 'Last week: 1 new lead · 1 consultation booked · 1 retainer signed · 1 first payment');
  assert.equal(first({ ...F, leads: 0, booked: 0, signed: 0, paid: 0 }), 'Last week: 0 new leads · 0 consultations booked · 0 retainers signed · 0 first payments');
  assert.equal(first({ ...F, leads: 37, booked: 15, signed: 4, paid: 2 }), 'Last week: 37 new leads · 15 consultations booked · 4 retainers signed · 2 first payments');
  // "Send now", a test or the preview on a Wednesday is still about the week that ended last Sunday.
  const WED = Date.parse('2026-12-09T19:30:00Z');
  const wed = RE.figures(BOARD, WED, DEPS);
  assert.equal(wed.week.label, '30 Nov – 6 Dec 2026'); assert.match(first(wed, WED), /^Last week: /);
  // In the HTML it is the first thing in the body, bold, in place of a heading; the grey line stays under it.
  const m = RE.buildEmail(F, { asOf: MON_8, prefix: '[Preview]' });
  // Each of the four parts is held together by no-break spaces, so a column narrower than the line breaks it after a
  // " ·" and never leaves one word alone on the next line. The words are the text part's, space for space.
  const held = (line) => line.split(' · ').map((p) => p.replace(/ /g, '&nbsp;')).join('&nbsp;· ');
  assert.equal(held('Last week: 37 new leads · 15 consultations booked'), 'Last&nbsp;week:&nbsp;37&nbsp;new&nbsp;leads&nbsp;· 15&nbsp;consultations&nbsp;booked');
  const headHtml = /^<p style="font-size:16px;line-height:24px;margin:0 0 4px"><b>(.*?)<\/b><\/p>/.exec(m.html.split('<td ')[1].replace(/^[^>]*>/, ''))[1];
  assert.equal(headHtml, held(first(F)));
  assert.equal(headHtml.replace(/&nbsp;/g, ' '), first(F), 'the same words as the text part');
  assert.equal(headHtml.split(' ').length, 4, 'the only places the line may break: after each of the three dots');
  assert.ok(m.html.includes(`<p style="font-size:16px;line-height:24px;margin:0 0 4px"><b>${held(first(F))}</b></p><p style="margin:0 0 14px;color:#4b5563">Week of 30 Nov – 6 Dec 2026, Monday to Sunday, Toronto time. Counts only — no client is named.</p>`));
  assert.doesNotMatch(m.html, /<h1|<h2/);
  // The subject is what it was: fixed words, the dates, the prefix of the mode.
  assert.equal(m.subject, '[Preview] TDOT weekly report — 30 Nov – 6 Dec 2026');
  assert.doesNotMatch(first(F), /%/, 'counts only');
});

test('every figure is bold in the HTML — label, then the number — and the plain text is the same words', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const m = RE.buildEmail(F, { asOf: MON_8 });
  const li = (x) => `<li style="margin:0 0 4px">${x}</li>`;
  for (const want of [
    'Added in the week: <b>20</b>',
    'By source (top five): Website <b>6</b> · Instagram <b>3</b> · Phone <b>2</b> · Email <b>1</b> · Facebook <b>1</b> · other listed sources <b>1</b> · “Other”, an old label or no source <b>6</b>',
    'Booked: <b>6</b>',
    'Time passed: <b>6 of 6</b>',
    'Outcome recorded: <b>4 of 6</b>',
    'Signed so far: <b>2 of 6 (33.3%)</b>',
    'Booked for the week now starting (7 Dec – 13 Dec 2026): <b>3</b>',
    'Sent: <b>3</b>', 'Signed: <b>2</b>', 'First payment: <b>1</b>',
    `Before HST. Refunds are not deducted, except for cancelled consultations: <b>about $${F.fees}</b> — <b>1</b> of them counted at the standard fee (no fee on the record)`,
    'Waiting for an outcome: <b>1</b>',
    'Follow-up date passed: <b>4</b> — Needs attention list, checked 7 Dec 2026, 7:00 am (Toronto)',
    'Invites expired, no booking and no outcome: <b>2</b> records',
  ]) assert.ok(m.html.includes(li(want)), `in the HTML: ${want}`);
  // Every line of the five blocks has its figure in bold; the small print has none (its one bold is its title).
  const [numbers, small] = m.html.split('<hr ');
  const items = numbers.match(/<li [^>]*>.*?<\/li>/g);
  assert.equal(items.length, 14);
  for (const item of items) assert.match(item, /<b>[^<]*\d[^<]*<\/b>/, item);
  assert.deepEqual(small.match(/<b>.*?<\/b>/g), ['<b>How each number is counted</b>']);
  // A reason with no percentage is a note beside the count — not bold. "Time passed" is said of "Booked".
  const few = RE.buildEmail(RE.figures(CONSULTS.slice(0, 4), MON_8, DEPS), { asOf: MON_8 });
  assert.ok(few.html.includes(li('Signed so far: <b>1 of 4</b> (no percentage on fewer than 5)')));
  const part = RE.buildEmail({ ...F, booked: 9, timePassed: 6 }, { asOf: MON_8 });
  assert.ok(part.text.includes('- Booked: 9\n- Time passed: 6 of 9\n- Outcome recorded: 4 of 6\n'));
  // One record is "1 record"; a number typed into a label is escaped like any other word.
  assert.ok(RE.buildEmail({ ...F, expired: 1 }, { asOf: MON_8 }).text.includes('- Invites expired, no booking and no outcome: 1 record\n'));
  assert.ok(RE.buildEmail({ ...F, expired: 0 }, { asOf: MON_8 }).text.includes('- Invites expired, no booking and no outcome: 0 records\n'));
  const odd = RE.buildEmail({ ...F, sources: [{ label: 'A <b> & "Co"', count: 2 }], sourcesRest: 0, sourcesOther: 0 }, { asOf: MON_8 });
  assert.ok(odd.html.includes(li('By source: A &lt;b&gt; &amp; &quot;Co&quot; <b>2</b>')));
  assert.ok(odd.text.includes('- By source: A <b> & "Co" 2\n'));
});

test('the fee line: no "0 at the flat estimate" — the standard-fee count is said only when there is one; the small print names the label the line uses', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  assert.equal(F.flatEstimate, 1);
  const zero = RE.buildEmail({ ...F, flatEstimate: 0, fees: 2210 }, { asOf: MON_8 });
  assert.ok(zero.text.split('\n').includes('- Before HST. Refunds are not deducted, except for cancelled consultations: about $2,210'));
  assert.ok(zero.html.includes('<li style="margin:0 0 4px">Before HST. Refunds are not deducted, except for cancelled consultations: <b>about $2,210</b></li>'));
  const numbersOf = (m) => m.text.split('How each number is counted')[0];
  assert.doesNotMatch(numbersOf(zero), /standard fee|no fee on the record/);
  const two = RE.buildEmail({ ...F, flatEstimate: 2, fees: 2210 }, { asOf: MON_8 });
  assert.ok(two.text.split('\n').includes('- Before HST. Refunds are not deducted, except for cancelled consultations: about $2,210 — 2 of them counted at the standard fee (no fee on the record)'));
  // The block keeps its title, so the small print's "Consultation fees:" still points at it; only the quoted label moved.
  for (const m of [zero, two]) {
    assert.ok(m.text.split('\n').includes('Consultation fees'));
    assert.ok(m.text.includes('- Consultation fees: the fee of each paid consultation whose day is in the week, rounded to $10.\n- These are fees charged, not money received.\n- Counted at the standard fee: bookings paid through the booking link with no fee on the record.\n'));
    for (const part of [m.text, m.html]) assert.doesNotMatch(part, /flat estimate/i);
  }
  // The number itself is untouched: still kept beside sentAt in the send-once file.
  assert.equal(RE.totalsOf(F).flatEstimate, 1); assert.equal(RE.totalsOf({ ...F, flatEstimate: 0 }).flatEstimate, 0);
});

test('a week with no consultations: one plain line instead of "0 of 0" three times — the other blocks and next week\'s count stay', () => {
  const F = RE.figures([lead('2026-12-01', 'Website'), ...NEXT_WEEK], MON_8, DEPS);
  assert.deepEqual([F.booked, F.timePassed, F.outcomeRecorded, F.signedSoFar], [0, 0, 0, 0]); assert.equal(F.bookedNext, 3);
  const m = RE.buildEmail(F, { asOf: MON_8 });
  const lines = m.text.split('\n'), at = lines.indexOf('Consultations with their day in the week');
  assert.deepEqual(lines.slice(at, at + 4), ['Consultations with their day in the week', '- No consultations counted here had their day in the week of 30 Nov – 6 Dec 2026.', '- Booked for the week now starting (7 Dec – 13 Dec 2026): 3', '']);
  assert.ok(m.html.includes('<li style="margin:0 0 4px">No consultations counted here had their day in the week of 30 Nov – 6 Dec 2026.</li><li style="margin:0 0 4px">Booked for the week now starting (7 Dec – 13 Dec 2026): <b>3</b></li>'));
  // Above the small print (which still explains the four words, as in every week) none of the four lines is left.
  const numbers = m.text.split('How each number is counted')[0], numbersHtml = m.html.split('<hr ')[0].replace(/<[^>]+>/g, '\n');
  for (const part of [numbers, numbersHtml]) assert.doesNotMatch(part, /0 of 0|Booked: |Time passed: |Outcome recorded: |Signed so far: |%/);
  for (const part of [m.text, m.html.replace(/<[^>]+>/g, ' ')]) assert.doesNotMatch(part, /0 of 0|%/);
  assert.equal(lines[0], 'Last week: 1 new lead · 0 consultations booked · 0 retainers signed · 0 first payments');
  // The small print is the same as in every other week — nothing is taken out of it.
  const foot = (x) => x.text.split('How each number is counted')[1].split('\nFigures as of')[0];
  assert.equal(foot(m), foot(RE.buildEmail(RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8 })));
  // One booking is enough for the four lines to come back.
  const one = RE.buildEmail(RE.figures([consult('2026-12-02', {})], MON_8, DEPS), { asOf: MON_8 });
  assert.ok(one.text.includes('- Booked: 1\n- Time passed: 1 of 1\n- Outcome recorded: 0 of 1\n- Signed so far: 0 of 1 (no percentage on fewer than 5)\n'));
  assert.doesNotMatch(one.text, /No consultations (counted here )?had their day/);
});

test('the small print ("How each number is counted") keeps every rule, one rule per bullet (Faran 2026-12-07, item 11 = keep, tidied)', () => {
  const m = RE.buildEmail(RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8 });
  const foot = m.text.split('How each number is counted\n')[1].split('\n\nFigures as of')[0].split('\n');
  assert.deepEqual(foot, [
    '- New leads: records added to the Lead Board in the week.',
    '- Not a new lead: a walk-in retainer client, or a follow-up or existing-client consultation added by hand.',
    '- Sources: only the sources on today’s list are named, the ones with the most leads first.',
    '- The last source count holds the leads marked “Other”, every older label and the leads with no source recorded.',
    '- Booked: bookings whose consultation day is in the week. A time that is only reserved (not paid yet) is not a booking.',
    '- Time passed: of the booked ones, those whose consultation time has passed. It does not say the client came.',
    '- Outcome recorded: of those, the ones that now have an outcome or a retainer step on the record.',
    '- Signed so far: of the ones whose time has passed, those that now have a Retainer Signed date, whenever it was signed.',
    '- Consultations about an existing client’s current file are left out of these four numbers.',
    '- Booked for the week now starting: the same “Booked”, for 7 Dec – 13 Dec 2026, as the board stood when it was read.',
    '- Retainers sent, signed, first payment: records whose date for that step (Retainer Sent, Retainer Signed, Retainer Paid) is in the week.',
    '- The leads, bookings and signings of one week are not always the same clients.',
    '- A retainer sent, signed or paid in the evening may be counted one day late.',
    '- Consultation fees: the fee of each paid consultation whose day is in the week, rounded to $10.',
    '- These are fees charged, not money received.',
    '- Counted at the standard fee: bookings paid through the booking link with no fee on the record.',
    '- Waiting for an outcome: still on the Consultations list with no outcome, 2 full working days after the consultation day.',
    '- Follow-up date passed: the “Needs attention” list’s own count from its last check.',
    '- Invites expired: the Leads list’s Expired tab (no booking 7 days after the invite) minus the records that have an outcome. One person can have more than one record.',
    '- Test records are left out of every number here, so a number can be lower than the same card on the Reporting page.',
    '- “Booked” here, and “consultations booked” in the first line, are not the “Consultations booked” card on the Reporting page. That card also counts consultations about an existing client’s current file, and it goes by the booked time only.',
    '- Bookings made only in Square are not counted.',
    '- A percentage is shown only on 5 or more consultations whose time has passed. None is shown for a week in which only one consultant had consultations: it would be one person’s number.',
  ]);
  // Every label a bullet opens with is still a label or a block title of the numbers above it.
  const numbers = m.text.split('How each number is counted')[0];
  for (const label of ['New leads', 'By source', 'Booked: ', 'Time passed: ', 'Outcome recorded: ', 'Signed so far: ', 'Booked for the week now starting', 'Sent: ', 'Signed: ', 'First payment: ', 'Consultation fees', 'counted at the standard fee', 'Waiting for an outcome: ', 'Follow-up date passed: ', 'Invites expired']) assert.ok(numbers.includes(label), label);
});

test('the layout is safe for the older Outlook on Windows: a table holds the width, the lists are indented by margin, line heights are in pixels', () => {
  const m = RE.buildEmail(RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8 });
  const OPEN = '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;border-collapse:collapse" lang="en"><tr><td style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#1f2937">';
  const MSO_OPEN = '<!--[if mso]><table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->';
  const MSO_CLOSE = '<!--[if mso]></td></tr></table><![endif]-->';
  // Outlook takes no max-width: the width is a table's own — and, for Outlook alone, a fixed 640 table around it.
  assert.ok(m.html.startsWith(`${MSO_OPEN}${OPEN}<p `));
  assert.ok(m.html.endsWith(`</div></td></tr></table>${MSO_CLOSE}`));
  assert.equal(m.html.split('<table').length - 1, 2); assert.equal(m.html.split('</table>').length - 1, 2);
  assert.equal(m.html.split('<!--').length - 1, 2, 'the two "if mso" lines are the only comments');
  assert.doesNotMatch(m.html, /<div style="[^"]*max-width/, 'no width left on a div');
  // Outlook places bullets by the margin and takes no padding.
  const lists = m.html.match(/<ul [^>]*>/g);
  assert.deepEqual(lists, [...many(5, () => '<ul style="margin:0 0 0 24px;padding:0">'), '<ul style="margin:0 0 0 22px;padding:0">']);
  assert.doesNotMatch(m.html, /padding-left/);
  // No line height as a bare number (Word reads it its own way), no picture, no script, no style sheet, no class.
  assert.doesNotMatch(m.html, /line-height:\s*[\d.]+\s*[;"]/);
  assert.doesNotMatch(m.html, /<script|<img|<form|<style|<link|javascript:|class=|@media|font-face/i);
  assert.doesNotMatch(m.html, /font-family:(?!Arial,Helvetica,sans-serif)/, 'no new font');
  // The same wrapper in every kind of week, and on the on-screen preview's copy.
  for (const rows of [[], [lead('2026-12-01', 'Website')], weekOf(many(6, () => SOLO), 3)]) {
    const x = RE.buildEmail(RE.figures(rows, MON_8, DEPS), { asOf: MON_8, heldCopy: true }).html;
    assert.ok(x.startsWith(`${MSO_OPEN}${OPEN}`)); assert.ok(x.endsWith(MSO_CLOSE));
  }
});

test('PRIVACY: no name, email, phone, case number, token, staff name or retired source label — in the email, the file, the log or the status line', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      const F = RE.figures(BOARD, MON_8, DEPS);
      const m = RE.buildEmail(F, { asOf: MON_8 });
      for (const [part, what] of [[m.subject, 'subject'], [m.text, 'text'], [m.html, 'html'], [JSON.stringify(F), 'the figures'], [JSON.stringify(RE.totalsOf(F)), 'the totals']]) assertClean(part, what);
      // No number about one person: the two consultants' names are not in it, and the per-consultant rows are never read.
      assert.doesNotMatch(read('src/services/reportEmailService.js'), /consultants\.rows|byConsultant|byLeadOwner|CONTACT|GATE/);
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent');
      assertClean(w.sent[0].subject, 'the sent subject'); assertClean(w.sent[0].html, 'the sent email');
      assertClean(w.text, 'the send-once file'); assertClean(said(w), 'the log');
      const st = await RE.status();
      assertClean(JSON.stringify(st), 'the status answer');
      // Nor an address of the people it went to: counts only.
      for (const part of [w.text, said(w), JSON.stringify(st), w.sent[0].html]) assert.doesNotMatch(part, /@tdotimm\.com/);
      assert.deepEqual(Object.values(w.file().weeks['2026-11-30'].totals).filter((v) => v !== null && typeof v !== 'number'), [], 'the file keeps numbers only');
      const p = RE.preview();
      assertClean(p.html, 'the on-screen preview'); assertClean(p.subject, 'its subject');
    });
  } finally { w.done(); }
});

// ─── One edition ─────────────────────────────────────────────────────────────

test('Monday 08:00, switched on: one fresh read, the claim, ONE email to the list — Reply-To the first address, no tag — then sentAt and the totals', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: true, outcome: 'sent', to: 3, week: '30 Nov – 6 Dec 2026', reason: '' });
      assert.equal(w.leadReads, 1, 'one Lead Board read');
      assert.equal(w.sent.length, 1);
      const msg = w.sent[0];
      assert.deepEqual(Object.keys(msg), ['to', 'subject', 'html', 'replyTo'], 'to, subject, html, replyTo — nothing else (no tag: it is not a client email)');
      assert.deepEqual(msg.to, ['owner@tdotimm.com', 'manager@tdotimm.com', 'front.desk@tdotimm.com']);
      assert.equal(msg.replyTo, 'owner@tdotimm.com');
      assert.equal(typeof msg.replyTo, 'string', 'one address, as the mail sender takes it');
      assert.equal(msg.subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026');
      assert.match(msg.html, /Figures as of 7 Dec 2026, 8:00 am \(Toronto\)/, 'the read\'s own time');
      // The order: the file is read, the board is read, the claim is written BEFORE the mail, the result after.
      const order = w.touched.filter((k) => ['readState', 'readLeads', 'writeState', 'sendEmail'].includes(k));
      assert.deepEqual(order, ['readState', 'readLeads', 'writeState', 'sendEmail', 'readState', 'writeState']);
      assert.equal(w.writes.length, 2);
      assert.equal(w.writes[0].etag, '', 'no file yet: created only if there is still none');
      const claim = w.writes[0].data.weeks['2026-11-30'];
      assert.equal(claim.sentAt, ''); assert.equal(claim.result, ''); assert.equal(claim.by, 'schedule'); assert.equal(claim.mode, 'on');
      const done = w.file();
      assert.deepEqual(Object.keys(done), ['version', 'weeks']); assert.equal(done.version, 1);
      const e = done.weeks['2026-11-30'];
      assert.equal(e.sentAt, iso(MON_8)); assert.equal(e.result, 'sent'); assert.equal(e.tries, 1); assert.equal(e.to, 3);
      assert.deepEqual(e.totals, RE.totalsOf(RE.figures(BOARD, MON_8, { ...DEPS, notesState: RE.io.notesState, activityFor: RE.io.activityFor })));
      assert.equal(e.totals.leads, 20);

      // The next hourly checks of the same Monday: the file says "sent" — no board read, no mail, no write.
      for (const h of [1, 2, 8]) {
        w.now = MON_8 + h * HOUR;
        const again = await RE.tick();
        assert.equal(again.outcome, 'left'); assert.match(again.reason, /already sent/);
      }
      assert.equal(w.sent.length, 1); assert.equal(w.leadReads, 1); assert.equal(w.writes.length, 2);
      const st = await RE.status();
      assert.equal(st.line, 'Weekly report email: switched on · send list: 3 tdotimm.com addresses (setting REPORT_EMAIL_TO) · the edition for 30 Nov – 6 Dec 2026 was sent 7 Dec 2026, 8:00 am (Toronto) to 3 addresses.');
    });
  } finally { w.done(); }
});

test('outside Monday 08:00–16:59 the hourly check reads NOTHING; after the window the edition is not sent and the status line says why', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      for (const z of ['2026-12-07T12:00:00Z', '2026-12-07T22:00:00Z', '2026-12-08T13:00:00Z', '2026-12-06T13:00:00Z', '2026-12-12T15:00:00Z']) {
        w.now = Date.parse(z);
        assert.deepEqual(await RE.tick(), { ok: true, outcome: 'outside' }, z);
      }
      assert.deepEqual(w.touched, [], 'not the file, not the board, not the mail sender');
      w.now = Date.parse('2026-12-07T12:00:00Z');
      assert.match((await RE.status()).line, /the edition for 30 Nov – 6 Dec 2026 goes out today from 8:00 am \(Toronto\)\.$/);
      w.now = Date.parse('2026-12-07T15:00:00Z');
      assert.match((await RE.status()).line, /is not sent yet — the next hourly check sends it\.$/);
      for (const z of ['2026-12-07T22:00:00Z', '2026-12-09T15:00:00Z']) {
        w.now = Date.parse(z);
        assert.match((await RE.status()).line, /the edition for 30 Nov – 6 Dec 2026 was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm \(Toronto\)\. A named admin can press Send now; the next edition goes out next Monday\.$/);
      }
      assert.equal(w.sent.length, 0); assert.equal(w.writes.length, 0);
    });
  } finally { w.done(); }
});

test('PREVIEW mode: only the preview list, subject "[Preview] …" — the main list is never reached; no preview address = nothing at all', async () => {
  const w = one();
  try {
    await modePreview(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent'); assert.equal(r.to, 1);
      assert.deepEqual(w.sent[0].to, ['owner@tdotimm.com']);
      assert.equal(w.sent[0].replyTo, 'owner@tdotimm.com');
      assert.equal(w.sent[0].subject, '[Preview] TDOT weekly report — 30 Nov – 6 Dec 2026');
      assert.ok(!JSON.stringify(w.sent).includes('manager@') && !JSON.stringify(w.sent).includes('front.desk@'), 'nobody on the main list');
      assert.equal(w.file().weeks['2026-11-30'].mode, 'preview');
      assert.match((await RE.status()).line, /^Weekly report email: PREVIEW mode — it goes only to the preview list · preview list: 1 tdotimm\.com address \(setting REPORT_EMAIL_PREVIEW_TO\) · the edition for 30 Nov – 6 Dec 2026 was sent 7 Dec 2026, 8:00 am \(Toronto\) to 1 address \(as a preview\)\.$/);
    });
    // A mode change applies from the next edition: this week was claimed as a preview, so "on" does not send it again.
    await modeOn(async () => {
      w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'left');
      assert.equal((await RE.sendNow({ again: true })).outcome, 'left');
      assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
  // Preview with no preview address (or only an outside one): nothing is read, written or sent — whatever the main list says.
  for (const previewTo of [undefined, '', ' , ', 'zzmarker.friend@example.test']) {
    const v = one();
    try {
      await modePreview(async () => {
        const r = await RE.tick();
        assert.equal(r.outcome, 'skipped'); assert.equal(r.reason, 'the preview list holds no tdotimm.com address');
        assert.deepEqual(v.touched, []);
        assert.equal((await RE.sendNow()).outcome, 'skipped');
        assert.equal(v.sent.length, 0); assert.equal(v.writes.length, 0); assert.equal(v.leadReads, 0);
        assertClean(said(v), 'the log');
      }, { REPORT_EMAIL_PREVIEW_TO: previewTo });
    } finally { v.done(); }
  }
});

test('the main list unset = nothing is sent; an outside address is dropped, the rest still get it, and the log says how many — never which', async () => {
  const none = one();
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'skipped'); assert.equal(r.reason, 'the send list holds no tdotimm.com address');
      assert.deepEqual(none.touched, []);
      assert.match((await RE.status()).line, /^Weekly report email: switched on · send list: no tdotimm\.com address — nothing will be sent \(setting REPORT_EMAIL_TO\) · the edition for 30 Nov – 6 Dec 2026 cannot go out until an address is on the list · last check here: the send list holds no tdotimm\.com address\.$/);
    }, { REPORT_EMAIL_TO: undefined });
  } finally { none.done(); }
  const w = one();
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent'); assert.equal(r.to, 2);
      assert.deepEqual(w.sent[0].to, ['manager@tdotimm.com', 'owner@tdotimm.com']);
      assert.equal(w.sent[0].replyTo, 'manager@tdotimm.com', 'the first address that is KEPT');
      assert.deepEqual(w.warns, ['[ReportEmail] 2 entries on REPORT_EMAIL_TO left out: not a firm address']);
      assertClean(said(w), 'the log');
      assert.match((await RE.status()).line, /send list: 2 tdotimm\.com addresses \(setting REPORT_EMAIL_TO\), 2 entries left out \(not plain tdotimm\.com addresses\) · /);
    }, { REPORT_EMAIL_TO: 'zzmarker.friend@example.test, manager@tdotimm.com, Owner@TDOTIMM.com, owner@mail.tdotimm.com' });
  } finally { w.done(); }
});

test('an old or failed Lead Board read = no send and NO claim; the next hourly check tries again', async () => {
  const cases = [
    [{ leadError: Object.assign(new Error('the Lead Board could not be read zzmarker'), { code: 'ETIMEDOUT' }) }, 'the Lead Board could not be read'],
    [{ leadStale: true }, 'the Lead Board read handed back an older copy'],
    [{ leadAt: MON_8 - 10 * MIN }, 'the Lead Board read handed back an older copy'],
    [{ leadAt: MON_8 - 2 * MIN }, 'the Lead Board read handed back an older copy'],   // read before the ask: not THIS edition's read, however recent
    [{ leadAt: MON_8 - 61 * 1000 }, 'the Lead Board read handed back an older copy'],
    [{ leadAt: NaN }, 'the Lead Board read handed back an older copy'],
    [{ leads: [] }, 'the Lead Board read came back empty'],
    [{ leads: null }, 'the Lead Board read handed back an older copy'],
  ];
  for (const [o, why] of cases) {
    const w = one(o);
    try {
      await modeOn(async () => {
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'failed', reason: why });
        assert.equal(w.sent.length, 0); assert.equal(w.writes.length, 0, 'no claim is left behind'); assert.equal(w.text, null);
        assertClean(said(w), 'the log');
        assert.match((await RE.status()).line, new RegExp(`is not sent yet — the next hourly check sends it · last check here: ${why}\\.$`));
        // An hour later the board reads fine: the edition goes out, once.
        Object.assign(w, { now: MON_8 + HOUR, leadError: null, leadStale: false, leadAt: null, leads: BOARD });
        assert.equal((await RE.tick()).outcome, 'sent');
        assert.equal(w.sent.length, 1);
      });
    } finally { w.done(); }
  }
  // A read that took long: the copy's time is judged when it comes back.
  const slow = one();
  try {
    await modeOn(async () => {
      const io = RE.io, readLeads = io.readLeads;
      io.readLeads = async () => { const r = await readLeads(); slow.now = MON_8 + 9 * MIN; return { ...r, at: MON_8 + MIN }; };
      assert.equal((await RE.tick()).reason, 'the Lead Board read handed back an older copy');
      assert.equal(slow.sent.length, 0);
    });
  } finally { slow.done(); }
  assert.match(read('src/services/reportEmailService.js'), /getLeadSnapshot\(\{ fresh: true \}\)/, 'the real read asks for a fresh one (a failed fresh read throws — no old copy instead)');
});

test('TWO app copies at the same hour → ONE email: the second loses the claim and stops there', async () => {
  const B = secondCopy();
  assert.notEqual(B, RE); assert.notEqual(B.io, RE.io);
  const w = world();
  const doneA = attach(RE, w), doneB = attach(B, w);
  try {
    await modeOn(async () => {
      const [a, b] = await Promise.all([RE.tick(), B.tick()]);
      assert.deepEqual([a.outcome, b.outcome].sort(), ['left', 'sent']);
      const loser = a.outcome === 'left' ? a : b;
      assert.equal(loser.reason, 'another app copy has this week’s edition');
      assert.equal(w.sent.length, 1, 'one email');
      assert.equal(w.attempts, 1, 'the second copy never reached the mail sender');
      assert.equal(w.leadReads, 2, 'each read the board before trying the claim');
      assert.equal(w.file().weeks['2026-11-30'].result, 'sent');
      // One after the other, as a deploy overlapping the hour: the second sees "sent" at once.
      w.now = MON_8 + HOUR;
      assert.equal((await B.tick()).outcome, 'left'); assert.equal((await RE.tick()).outcome, 'left');
      assert.equal(w.sent.length, 1);
    });
  } finally { doneA(); doneB(); }
  // The same when the file already exists (an earlier week in it): the claim is written only over the version read.
  const w2 = world({ text: JSON.stringify({ version: 1, weeks: { '2026-11-23': { claimId: 'old', claimedAt: iso(MON_8 - 7 * DAY), sentAt: iso(MON_8 - 7 * DAY), result: 'sent', to: 3 } } }), ver: 4 });
  const doneA2 = attach(RE, w2), doneB2 = attach(B, w2);
  try {
    await modeOn(async () => {
      const out = await Promise.all([RE.tick(), B.tick()]);
      assert.deepEqual(out.map((r) => r.outcome).sort(), ['left', 'sent']);
      assert.equal(w2.sent.length, 1);
      assert.equal(w2.writes[0].etag, 'v4', 'If-Match on the version that was read');
      assert.equal(w2.file().weeks['2026-11-23'].claimId, 'old', 'the earlier week is kept as it was');
    });
  } finally { doneA2(); doneB2(); }
});

test('ANY clash on the claim = stop, no second read and no second claim — even when the week itself did not change; the next hourly check sends it, once', async () => {
  const w = one({ text: JSON.stringify({ version: 1, weeks: {} }), ver: 1 });
  try {
    await modeOn(async () => {
      w.beforeWrite = () => { w.text = JSON.stringify({ version: 1, weeks: { '2026-11-23': { claimId: 'old', claimedAt: iso(MON_8 - 7 * DAY), sentAt: iso(MON_8 - 7 * DAY), result: 'sent' } } }); w.ver++; };
      const r = await RE.tick();
      assert.deepEqual(r, { ok: true, outcome: 'left', reason: 'another app copy has this week’s edition' });
      assert.equal(w.attempts, 0); assert.equal(w.writes.length, 0, 'nothing was written');
      assert.equal(w.reads, 1, 'the file is not read a second time in this run');
      assert.deepEqual(Object.keys(w.file().weeks), ['2026-11-23'], 'the other change is kept');
      // An hour later the file reads cleanly: the edition goes out, once, and the other change is still there.
      w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'sent'); assert.equal(w.sent.length, 1);
      assert.deepEqual(Object.keys(w.file().weeks).sort(), ['2026-11-23', '2026-11-30']);
    });
  } finally { w.done(); }
});

test('a read that lags behind the other copy\'s write (the new version number, the old text) never leads to a second email', async () => {
  const w = one({ text: JSON.stringify({ version: 1, weeks: {} }), ver: 1 });
  try {
    await modeOn(async () => {
      // Another app copy claims this very week between our read and our claim write …
      const theirs = { claimId: 'other-copy', claimedAt: iso(MON_8), by: 'schedule', mode: 'on', tries: 0, result: '', status: '', sentAt: '', to: 3 };
      w.beforeWrite = () => { w.text = JSON.stringify({ version: 1, weeks: { '2026-11-30': theirs } }); w.ver++; };
      // … and every later read of ours hands back the file's NEW version number with its OLD text (no claim in it).
      const realRead = RE.io.readState;
      let reads = 0;
      RE.io.readState = async () => { const r = await realRead(); return ++reads === 1 ? r : { data: { version: 1, weeks: {} }, etag: r.etag }; };
      const r = await RE.tick();
      assert.equal(r.outcome, 'left'); assert.equal(r.reason, 'another app copy has this week’s edition');
      assert.equal(w.attempts, 0, 'our copy never reaches the mail sender'); assert.equal(w.sent.length, 0);
      assert.deepEqual(w.file().weeks['2026-11-30'], theirs, 'the other copy\'s claim is not written over');
      RE.io.readState = realRead;
    });
  } finally { w.done(); }
});

test('claim, then the app stops mid-send: the next check does NOT send again — "sending" for 15 minutes, then "unknown, may have been sent"', async () => {
  const w = one({ sendPlan: ['hang'] });
  try {
    await modeOn(async () => {
      RE.tick();   // never answers: the app copy "dies" with the mail in flight
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(w.attempts, 1); assert.equal(w.writes.length, 1, 'the claim was written first');
      const claim = w.file().weeks['2026-11-30'];
      assert.equal(claim.sentAt, ''); assert.equal(claim.result, '');
      RE._reset();   // a new app copy
      w.now = MON_8 + 5 * MIN;
      assert.equal(RE.editionState(claim, w.now), 'sending');
      const soon = await RE.runEdition({ by: 'schedule' });
      assert.equal(soon.outcome, 'left'); assert.match(soon.reason, /being sent right now/);
      assert.equal((await RE.sendNow({ again: true })).outcome, 'left', 'not even "Send now" while a send is under way');
      for (const h of [1, 2, 8]) {
        w.now = MON_8 + h * HOUR;
        const r = await RE.tick();
        assert.equal(r.outcome, 'left'); assert.equal(r.reason, 'this week’s edition may already have been sent — it is never sent again on its own');
      }
      assert.equal(w.attempts, 1, 'no second send, ever, on its own'); assert.equal(w.leadReads, 1); assert.equal(w.writes.length, 1);
      assert.match((await RE.status()).line, /the edition for 30 Nov – 6 Dec 2026: UNKNOWN — it may have been sent \(no clear answer from the mail service, or the app stopped mid-send\)\. It is never sent again on its own; a named admin can press Send now/);
      // A named admin decides: first asked to confirm, then it goes.
      const ask = await RE.sendNow();
      assert.deepEqual(ask, { ok: false, outcome: 'confirm', needsConfirm: true, week: '30 Nov – 6 Dec 2026', reason: 'The edition for 30 Nov – 6 Dec 2026 may already have gone out (the mail service gave no clear answer, or the app stopped mid-send). Send it again?' });
      assert.equal(w.attempts, 1); assert.equal(w.leadReads, 1);
      const go = await RE.sendNow({ again: true });
      assert.equal(go.outcome, 'sent'); assert.equal(w.sent.length, 1);
      assert.equal(w.file().weeks['2026-11-30'].by, 'admin');
      assert.equal((await RE.sendNow({ again: true })).outcome, 'left', 'and then it is sent: not again');
    });
  } finally { w.done(); }
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: iso(MON_8 - 14 * MIN) }, MON_8), 'sending');
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: iso(MON_8 - 15 * MIN) }, MON_8), 'unknown');
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: 'not a time' }, MON_8), 'unknown');
  assert.equal(RE.editionState('sent', MON_8), 'bad'); assert.equal(RE.editionState([], MON_8), 'bad');
  assert.equal(RE.editionState(undefined, MON_8), 'none');
  assert.equal(RE.editionState(null, MON_8), 'bad', 'an entry emptied by hand is not "never sent"');
  // A claim stamped by a clock that runs ahead (another app copy's): judged by the distance, either way.
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: iso(MON_8 + 10 * MIN) }, MON_8), 'sending');
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: iso(MON_8 + 15 * MIN) }, MON_8), 'unknown');
  assert.equal(RE.editionState({ claimId: 'x', claimedAt: iso(MON_8 + 20 * MIN) }, MON_8), 'unknown');
});

// ─── Each kind of failure ────────────────────────────────────────────────────

test('what a failed send means: only what is positively known is "not sent" — a 4xx (not 429), or the sender\'s own set-up error; every other wording = may have been sent', () => {
  const c = (m) => RE.classifySendError(new Error(m));
  for (const st of [400, 401, 403, 404, 413, 422]) assert.deepEqual(c(`sendMail failed (${st}): {"error":{}}`), { kind: 'refused', status: st });
  for (const st of [429, 500, 502, 503, 504]) assert.deepEqual(c(`sendMail failed (${st}): {"error":{}}`), { kind: 'unknown', status: st });
  assert.deepEqual(c('sendMail failed (undefined): timeout of 30000ms exceeded'), { kind: 'unknown', status: 'no answer' });
  assert.deepEqual(c('sendMail failed (undefined): socket hang up'), { kind: 'unknown', status: 'no answer' });
  assert.deepEqual(c('sendMail failed (302): moved'), { kind: 'unknown', status: 302 }, 'anything that is not a clear refusal is "unknown"');
  // Never handed over: the sender's own set-up errors, thrown before anything is posted.
  for (const m of ['Microsoft Mail: MS_FROM_EMAIL must be set in .env', 'Microsoft Mail: no recipients provided', 'Microsoft Mail: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET must all be set in .env']) assert.deepEqual(c(m), { kind: 'before', status: 'before' }, m);
  // Any other wording: nobody knows — the safe side. (A failed sign-in is told apart by asking for the sign-in by itself.)
  for (const m of ['Request failed with status code 401', 'Request failed with status code 503', 'socket hang up', 'timeout of 30000ms exceeded', 'getaddrinfo ENOTFOUND', 'sendMail failed', 'it said: sendMail failed (400)', 'microsoft mail: lower case', '']) assert.deepEqual(c(m), { kind: 'unknown', status: 'unclear' }, m);
  assert.deepEqual(RE.classifySendError(null), { kind: 'unknown', status: 'unclear' });
  assert.deepEqual(RE.classifySendError({}), { kind: 'unknown', status: 'unclear' });
  // The mail sender really words its errors this way.
  const mailSrc = read('src/services/microsoftMailService.js');
  assert.match(mailSrc, /return new Error\(`sendMail failed \(\$\{err\.response\?\.status\}\): \$\{detail\}`\);/);
  assert.match(mailSrc, /throw new Error\('Microsoft Mail: MS_FROM_EMAIL must be set in \.env'\);/);
  assert.match(mailSrc, /throw new Error\('Microsoft Mail: no recipients provided'\);/);
  assert.match(read('src/services/reportEmailService.js'), /mailSignIn: async \(\) => \{ await require\('\.\/microsoftMailService'\)\.getAccessToken\(\); \},/, 'the sign-in is the mail sender\'s own; nothing of it is handed back');
});

test('Microsoft answers 4xx: tried again, 3 tries at most, then closed as "not sent" — never tried again on its own', async () => {
  const w = one({ sendPlan: [mailFail(403), mailFail(403), mailFail(403)] });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: false, outcome: 'refused', reason: 'the mail service answered 403 (3 tries)' });
      assert.equal(w.attempts, 3); assert.equal(w.sent.length, 0); assert.deepEqual(w.waits, [3000, 3000]);
      const e = w.file().weeks['2026-11-30'];
      assert.equal(e.result, 'refused'); assert.equal(e.status, 403); assert.equal(e.tries, 3); assert.equal(e.sentAt, '');
      assertClean(said(w), 'the log and the file — the error\'s own text is never repeated');
      for (const h of [1, 2]) { w.now = MON_8 + h * HOUR; const again = await RE.tick(); assert.equal(again.outcome, 'left'); assert.match(again.reason, /refused by the mail service — it is not tried again on its own/); }
      assert.equal(w.attempts, 3, 'no fourth try'); assert.equal(w.leadReads, 1);
      const st = await RE.status();
      assert.match(st.line, /was NOT sent — the mail service answered 403, 3 tries\. It is not tried again on its own; a named admin can press Send now/);
      assertClean(JSON.stringify(st), 'the status answer');
      // A named admin presses Send now: certainly not sent, so no confirmation is asked.
      const go = await RE.sendNow();
      assert.equal(go.outcome, 'sent'); assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
});

test('a 4xx that clears: the second try sends it — once; after a 401 the remembered mail sign-in is dropped first', async () => {
  const w = one({ sendPlan: [mailFail(401), 'ok'] });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent');
      assert.equal(w.attempts, 2); assert.equal(w.sent.length, 1); assert.equal(w.signInDrops, 1); assert.deepEqual(w.waits, [3000]);
      assert.equal(w.file().weeks['2026-11-30'].tries, 2);
    });
  } finally { w.done(); }
  const v = one({ sendPlan: [mailFail(400), mailFail(404), 'ok'] });
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'sent');
      assert.equal(v.attempts, 3); assert.equal(v.sent.length, 1); assert.equal(v.signInDrops, 0, 'only a 401 drops the sign-in');
    });
  } finally { v.done(); }
});

for (const [name, err, words] of [
  ['429 (too many requests)', mailFail(429), 'the mail service answered 429'],
  ['500', mailFail(500), 'the mail service answered 500'],
  ['503', mailFail(503), 'the mail service answered 503'],
  ['a timeout', new Error('sendMail failed (undefined): timeout of 30000ms exceeded'), 'no answer from the mail service'],
  ['a network error', new Error('sendMail failed (undefined): socket hang up'), 'no answer from the mail service'],
]) {
  test(`${name}: ONE try, then "unknown, may have been sent" — never sent again on its own`, async () => {
    const w = one({ sendPlan: [err] });
    try {
      await modeOn(async () => {
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'unknown', reason: `it may have been sent: ${words}` });
        assert.equal(w.attempts, 1, 'no retry'); assert.deepEqual(w.waits, []); assert.equal(w.signInDrops, 0);
        const e = w.file().weeks['2026-11-30'];
        assert.equal(e.result, 'unknown'); assert.equal(e.sentAt, ''); assert.equal(e.tries, 1);
        assertClean(said(w), 'the log and the file');
        for (const h of [1, 3, 8]) { w.now = MON_8 + h * HOUR; assert.equal((await RE.tick()).outcome, 'left'); }
        assert.equal(w.attempts, 1); assert.equal(w.leadReads, 1);
        assert.match((await RE.status()).line, /UNKNOWN — it may have been sent/);
        assert.equal((await RE.sendNow()).needsConfirm, true, 'a named admin is asked before it goes a second time');
        assert.equal(w.attempts, 1);
      });
    } finally { w.done(); }
  });
}

test('the mail could not be handed over (the sender\'s own set-up error): ONE try, the claim is taken back, and the next hourly check tries again', async () => {
  const w = one({ sendPlan: [new Error('Microsoft Mail: MS_FROM_EMAIL must be set in .env')] });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the mail could not be handed over (mail sign-in or set-up)' });
      assert.equal(w.attempts, 1, 'no retry in the same run'); assert.deepEqual(w.waits, []);
      assert.equal(w.writes.length, 2, 'the claim, then the claim taken back');
      assert.deepEqual(w.file(), { version: 1, weeks: {} }, 'no claim is left behind');
      assertClean(said(w), 'the log and the file');
      assert.match((await RE.status()).line, /is not sent yet — the next hourly check sends it · last check here: the mail could not be handed over \(mail sign-in or set-up\)\.$/);
      w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'sent'); assert.equal(w.sent.length, 1); assert.equal(w.attempts, 2);
    });
  } finally { w.done(); }
});

test('the mail sign-in fails at 08:00 and works at 09:00 → ONE send: a failed sign-in costs no board read, leaves no claim and closes nothing', async () => {
  for (const err of [
    Object.assign(new Error('Request failed with status code 503 zzmarker'), { response: { status: 503 } }),
    Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }),
    Object.assign(new Error('getaddrinfo ENOTFOUND zzmarker.example.test'), { code: 'ENOTFOUND' }),
  ]) {
    const w = one({ signInPlan: [err] });
    try {
      await modeOn(async () => {
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the mail sign-in failed' });
        assert.equal(w.attempts, 0); assert.equal(w.leadReads, 0, 'the board is not read'); assert.equal(w.writes.length, 0); assert.equal(w.text, null, 'no claim');
        assertClean(said(w), 'the log');
        assert.match((await RE.status()).line, /is not sent yet — the next hourly check sends it · last check here: the mail sign-in failed\.$/);
        w.now = MON_8 + HOUR;
        assert.equal((await RE.tick()).outcome, 'sent');
        assert.equal(w.sent.length, 1); assert.equal(w.attempts, 1);
      });
    } finally { w.done(); }
  }
  // Down the whole Monday: nine checks, nothing sent, nothing claimed — and after 17:00 the status line says why.
  const down = one();
  try {
    await modeOn(async () => {
      for (let h = 0; h < 9; h++) {
        down.now = MON_8 + h * HOUR; down.signInPlan = [new Error('Request failed with status code 503')];
        assert.equal((await RE.tick()).reason, 'the mail sign-in failed');
      }
      assert.equal(down.attempts, 0); assert.equal(down.text, null); assert.equal(down.leadReads, 0);
      down.now = MON_8 + 9 * HOUR;
      assert.match((await RE.status()).line, /was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm \(Toronto\)\. A named admin can press Send now; the next edition goes out next Monday · last check here: the mail sign-in failed\.$/);
    });
  } finally { down.done(); }
});

test('a 401, then the new sign-in fails: nothing was handed over — the claim is taken back and the next hourly check sends it, once', async () => {
  const w = one({ sendPlan: [mailFail(401)], signInPlan: [undefined, undefined, new Error('Request failed with status code 503')] });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the mail could not be handed over (mail sign-in or set-up)' });
      assert.equal(w.attempts, 1); assert.equal(w.signInDrops, 1); assert.equal(w.signIns, 3, 'before the claim, before the first try, before the second');
      assert.deepEqual(w.file().weeks, {});
      w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'sent'); assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
});

test('taking the claim back puts the week\'s entry back AS IT WAS: an edition that "may have been sent" is not opened for the hourly check by a failed "Send now"', async () => {
  const old = { claimId: 'old', claimedAt: iso(MON_8 - 30 * MIN), by: 'schedule', mode: 'on', tries: 1, result: 'unknown', status: 503, sentAt: '', to: 3 };
  const w = one({ now: MON_8 + HOUR, text: JSON.stringify({ version: 1, weeks: { '2026-11-30': old } }), ver: 2, sendPlan: [new Error('Microsoft Mail: MS_FROM_EMAIL must be set in .env')] });
  try {
    await modeOn(async () => {
      const r = await RE.sendNow({ again: true });
      assert.equal(r.ok, false); assert.equal(r.outcome, 'failed');
      assert.deepEqual(w.file().weeks['2026-11-30'], old, 'the earlier entry, to the letter');
      w.now = MON_8 + 2 * HOUR;
      const t = await RE.tick();
      assert.equal(t.outcome, 'left'); assert.match(t.reason, /may already have been sent/);
      assert.equal(w.attempts, 1); assert.equal(w.sent.length, 0);
    });
  } finally { w.done(); }
  // The claim cannot be taken back (OneDrive fails just then): it stays — never a second send on its own.
  const v = one({ sendPlan: [new Error('Microsoft Mail: MS_FROM_EMAIL must be set in .env')] });
  try {
    await modeOn(async () => {
      let n = 0;
      const write = RE.io.writeState;
      RE.io.writeState = async (data, etag) => { if (++n > 1) { const e = new Error('upload failed'); e.response = { status: 503 }; throw e; } return write(data, etag); };
      const r = await RE.tick();
      assert.equal(r.outcome, 'failed'); assert.match(r.reason, /the claim could not be taken back, so the status line will say it may have been sent$/);
      RE.io.writeState = write;
      v.now = MON_8 + HOUR;
      const t = await RE.tick();
      assert.equal(t.outcome, 'left'); assert.match(t.reason, /may already have been sent/);
      assert.equal(v.attempts, 1);
    });
  } finally { v.done(); }
});

test('an error in a wording nobody planned for: ONE try, "may have been sent" — never three sends', async () => {
  for (const m of ['socket hang up', 'timeout of 30000ms exceeded', 'Request failed with status code 503', 'zzmarker secret detail', '']) {
    const w = one({ sendPlan: [new Error(m), new Error(m), new Error(m)] });
    try {
      await modeOn(async () => {
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'unknown', reason: 'it may have been sent: no clear answer from the mail service' }, m);
        assert.equal(w.attempts, 1, 'one try only'); assert.deepEqual(w.waits, []);
        const e = w.file().weeks['2026-11-30'];
        assert.equal(e.result, 'unknown'); assert.equal(e.status, 'unclear'); assert.equal(e.tries, 1);
        assertClean(said(w), 'the log and the file');
        w.now = MON_8 + HOUR;
        assert.equal((await RE.tick()).outcome, 'left'); assert.equal(w.attempts, 1);
        assert.equal((await RE.sendNow()).needsConfirm, true);
      });
    } finally { w.done(); }
  }
});

test('sent, but the result could not be written: the claim stays — it reads "may have been sent" and is never sent again on its own', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      let n = 0;
      const write = RE.io.writeState;
      RE.io.writeState = async (data, etag) => { if (++n > 1) { const e = new Error('upload failed zzmarker'); e.response = { status: 503 }; throw e; } return write(data, etag); };
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent'); assert.match(r.reason, /the send-once file could not be updated/);
      assert.equal(w.sent.length, 1);
      assert.equal(w.file().weeks['2026-11-30'].sentAt, '');
      RE.io.writeState = write;
      for (const h of [1, 2]) { w.now = MON_8 + h * HOUR; assert.equal((await RE.tick()).outcome, 'left'); }
      assert.equal(w.sent.length, 1, 'one email, whatever the file says');
      assertClean(said(w), 'the log');
    });
  } finally { w.done(); }
});

test('the claim cannot be written (OneDrive is down): NO send — and the next hourly check tries again', async () => {
  const w = one({ writeError: Object.assign(new Error('OneDrive JSON write failed zzmarker'), { response: { status: 503 } }) });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the send-once file could not be written' });
      assert.equal(w.attempts, 0, 'no claim, no mail');
      assert.deepEqual(w.warns, ['[ReportEmail] not sent: the send-once file could not be written (status 503)']);
      w.writeError = null; w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'sent'); assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
  // The file cannot be READ for a moment: the same — nothing sent, tried again next hour. Not called "damaged".
  const v = one({ readError: Object.assign(new Error('OneDrive JSON read failed'), { transient: true, response: { status: 503 } }) });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the send-once file could not be read' });
      assert.equal(v.leadReads, 0, 'the board is not even read'); assert.equal(v.attempts, 0);
      assert.match((await RE.status()).line, /the send-once file could not be read just now/);
      v.readError = null; v.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'sent');
    });
  } finally { v.done(); }
});

// ─── The send-once file's shape guard ────────────────────────────────────────

test('the shape guard: no file = start one; not a JSON object, another version (higher too) or no "weeks" = write NOTHING, send nothing, say why', async () => {
  assert.equal(RE.shapeProblem(null), '');
  assert.equal(RE.shapeProblem({ data: RE.freshFile(), etag: 'v1' }), '');
  assert.deepEqual(RE.freshFile(), { version: 1, weeks: {} });
  assert.equal(RE.FILE_PATH, 'TDOT System/report-email-state.json');
  const cases = [
    ['[1,2]', 'the send-once file is not a JSON object'],
    ['not json at all zzmarker', 'the send-once file is not a JSON object'],
    ['{"version":2,"weeks":{}}', 'the send-once file is version 2, not 1'],
    ['{"version":0,"weeks":{}}', 'the send-once file is version 0, not 1'],
    ['{"version":"zzmarker.x@example.test","weeks":{}}', 'the send-once file has an unknown version'],
    ['{"weeks":{}}', 'the send-once file has an unknown version'],
    ['{"version":1}', 'the send-once file has no "weeks" list'],
    ['{"version":1,"weeks":[]}', 'the send-once file has no "weeks" list'],
    ['{"version":1,"leads":{}}', 'the send-once file has no "weeks" list'],
  ];
  for (const [text, why] of cases) {
    const w = one({ text, ver: 3 });
    try {
      await modeOn(async () => {
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'stopped', reason: why }, text);
        assert.equal(w.text, text, 'the file is not touched'); assert.equal(w.writes.length, 0);
        assert.equal(w.leadReads, 0); assert.equal(w.attempts, 0, 'and nothing is sent');
        const now = await RE.sendNow({ again: true });
        assert.equal(now.outcome, 'stopped'); assert.equal(w.attempts, 0, 'not by "Send now" either');
        const st = await RE.status();
        assert.ok(st.line.includes(`STOPPED — ${why}. Nothing is sent until the file is put right`), st.line);
        assertClean(JSON.stringify(st) + [...w.logs, ...w.warns].join('\n'), 'neither the log nor the status line repeats the file');
      });
    } finally { w.done(); }
  }
  // An entry for the week that this build did not write: treated as "may have been sent" — never sent over on its own.
  const odd = one({ text: JSON.stringify({ version: 1, weeks: { '2026-11-30': 'zzmarker' } }), ver: 1 });
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'left'); assert.equal(odd.attempts, 0);
      assert.equal((await RE.sendNow()).needsConfirm, true);
      assertClean(JSON.stringify(await RE.status()), 'the status answer');
    });
  } finally { odd.done(); }
});

// ─── "Send now" and "Send test to me" ────────────────────────────────────────

test('"Send now": any day and hour but a Monday before 08:00, this week\'s edition to the list of the mode, through the same claim — and only once', async () => {
  const w = one({ now: Date.parse('2026-12-09T19:30:00Z') });   // Wednesday afternoon: the Monday window passed
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'outside');
      const r = await RE.sendNow();
      assert.equal(r.outcome, 'sent'); assert.equal(r.to, 3);
      assert.equal(w.sent[0].subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026', 'still the week that ended on Sunday');
      assert.deepEqual(w.sent[0].to, ['owner@tdotimm.com', 'manager@tdotimm.com', 'front.desk@tdotimm.com']);
      assert.equal(w.leadReads, 1, 'one fresh read');
      assert.equal(w.file().weeks['2026-11-30'].by, 'admin');
      const again = await RE.sendNow({ again: true });
      assert.equal(again.ok, false); assert.equal(again.outcome, 'left'); assert.match(again.reason, /already sent/);
      assert.equal(w.sent.length, 1);
    });
    await modePreview(async () => {
      w.now = Date.parse('2026-12-16T19:30:00Z');   // the next week, in preview mode
      const r = await RE.sendNow();
      assert.equal(r.outcome, 'sent');
      assert.deepEqual(w.sent[1].to, ['owner@tdotimm.com']);
      assert.equal(w.sent[1].subject, '[Preview] TDOT weekly report — 7 Dec – 13 Dec 2026');
    });
  } finally { w.done(); }
});

test('"Send test to me": needs preview or on; ONE copy to the admin\'s own firm address, subject "[Test] …" — the send-once file is neither read nor written', async () => {
  const w = one({ now: Date.parse('2026-12-10T15:00:00Z') });
  try {
    await modePreview(async () => {
      const r = await RE.sendTest({ email: 'Manager@tdotimm.com', name: 'Zzmarker Admin' });
      assert.deepEqual(r, { ok: true, outcome: 'sent', to: 1 });
      assert.deepEqual(Object.keys(w.sent[0]), ['to', 'subject', 'html', 'replyTo']);
      assert.deepEqual(w.sent[0].to, ['manager@tdotimm.com'], 'the admin alone — not the preview list, not the main list');
      assert.equal(w.sent[0].replyTo, 'manager@tdotimm.com');
      assert.equal(w.sent[0].subject, '[Test] TDOT weekly report — 30 Nov – 6 Dec 2026');
      assert.equal(w.leadReads, 1);
      assert.equal(w.reads, 0); assert.equal(w.writes.length, 0); assert.equal(w.text, null, 'the week is not claimed by a test');
      assertClean(said(w), 'the log');
      // Not a firm address: nothing is read, nothing is sent.
      for (const email of ['zzmarker.admin@example.test', '', undefined, 'boss@mail.tdotimm.com']) {
        const no = await RE.sendTest({ email });
        assert.equal(no.ok, false); assert.equal(no.reason, 'your sign-in address is not a tdotimm.com address');
      }
      assert.equal(w.sent.length, 1); assert.equal(w.leadReads, 1);
      // A failed read or a failed send: said, no retry, nothing written.
      w.leadStale = true;
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'failed', reason: 'not sent: the Lead Board read handed back an older copy' });
      w.leadStale = false; w.sendPlan = [mailFail(403)];
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'refused', reason: 'not sent: the mail service answered 403' });
      w.sendPlan = [mailFail(503)];
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'unknown', reason: 'it may have been sent: the mail service answered 503' });
      assert.equal(w.attempts, 3, 'one try each'); assert.equal(w.writes.length, 0);
      assertClean(said(w), 'the log');
    });
    // The test did not use up the week: the real edition still goes on Monday.
    await modeOn(async () => { w.now = MON_8; assert.equal((await RE.tick()).outcome, 'sent'); });
  } finally { w.done(); }
});

// ─── The send sites in the source ────────────────────────────────────────────

test('the source: the mail goes through the app\'s own sender with to, subject, html and replyTo — never a tag, never a spread, the result never kept', () => {
  const src = read('src/services/reportEmailService.js');
  const calls = [...src.matchAll(/await io\.sendEmail\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(calls, ['{ to: rc.to, subject: mail.subject, html: mail.html, replyTo: rc.to[0] }', '{ to: [to], subject: mail.subject, html: mail.html, replyTo: to }']);
  for (const c of calls) assert.doesNotMatch(c, /\btag\b|\.\.\.|testClientFrom|attachments/);
  assert.match(src, /sendEmail: \(msg\) => require\('\.\/microsoftMailService'\)\.sendEmail\(msg\),/);
  assert.doesNotMatch(src, /=\s*await\s+[\w.()'/\s]*sendEmail\(/);
  assert.doesNotMatch(src, /CLIENT_REPLY_TO|EMAIL_REPLY_TO|MS_FROM_EMAIL\s*=|saveToSentItems|STAFF_EMAIL_DOMAIN/, 'no client Reply-To, no change to the sender address, no Sent-copy look-up');
  assert.doesNotMatch(src, /mondayApi|createUpdate|change_column|changeColumn/, 'no Monday call of its own');
  // The mail service, the Lead Board copy and the notes copy are not edited by this piece.
  for (const f of ['src/services/microsoftMailService.js', 'src/services/leadSnapshot.js', 'src/services/leadStatusService.js', 'src/services/needsAttentionService.js', 'config/reportParts.js', 'src/routes/kpiRoutes.js']) {
    assert.doesNotMatch(read(f), /reportEmail|REPORT_EMAIL/, `${f} does not know about the email`);
  }
});

test('the Leads-list test the expired count uses is the list\'s own (classifyLead + not a direct consultation)', () => {
  const portal = require('../src/services/consultantPortalService');
  const rows = [lead('2026-12-01', 'Phone'), consult('2026-12-01'), consult('2026-12-01', { outcome: 'Retain' }), lead('2026-12-01', 'Phone', { conversionStatus: 'Retained' }), lead('2026-12-01', 'Phone', { directConsult: 'New' })];
  const { isDirectConsult } = require('../src/utils/directConsult');
  for (const l of rows) assert.equal(RE.io.isLeadRow(l), portal.classifyLead(l) === 'lead' && !isDirectConsult(l));
  assert.deepEqual(rows.map((l) => RE.io.isLeadRow(l)), [true, false, false, false, false]);
  assert.match(read('src/services/consultantPortalService.js'), /leads\.filter\(\(l\) => classifyLead\(l\) === 'lead'\)\.filter\(\(l\) => !isDirectConsult\(l\)\)/, 'the Leads list still filters this way');
});

// ─── The four addresses (named admins only) ──────────────────────────────────

const { namedAdminCheck } = require('../src/utils/staffIdentity');
const ADMIN = { id: '1', name: 'Zzmarker Boss', email: 'boss@tdotimm.com' };
const STAFF = { id: '2', name: 'Zzmarker Staff', email: 'staff@tdotimm.com' };
/** Run a handler as server.js does: the gate is the app's own rule (staffIdentity.namedAdminCheck) on a made-up sign-in. */
async function call(handler, { staff = null, body, service } = {}) {
  const out = { status: 200, headers: {}, body: undefined, kind: '', nexted: false, asked: [] };
  const res = {
    set: (k, v) => { out.headers[k] = v; return res; }, status: (c) => { out.status = c; return res; },
    json: (b) => { out.body = b; out.kind = 'json'; return res; }, type: (t) => { out.kind = t; return res; }, send: (b) => { out.body = b; return res; },
  };
  const deps = {
    service,
    namedAdmin: (req, rs, what) => {
      out.asked.push(what);
      const r = namedAdminCheck(staff, (e) => e === ADMIN.email, { what, hint: '' });
      if (!r.ok) { rs.status(r.status).json({ error: r.error, message: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) }); return null; }
      return r.actor;
    },
  };
  await handler({ body, query: {}, headers: { 'x-api-key': 'the-team-key' } }, res, () => { out.nexted = true; }, deps);
  return out;
}
/** A stand-in service that records what a handler asked of it. */
const fakeService = (mode, answers = {}) => {
  const asked = [];
  return {
    asked, mode: () => mode,
    status: async () => { asked.push(['status']); return { mode, line: 'Weekly report email: a made-up line.' }; },
    preview: () => { asked.push(['preview']); return answers.preview || { ok: true, subject: 'TDOT weekly report — <made up>', html: '<p>made-up body</p>', text: 'made-up body' }; },
    sendTest: async (a) => { asked.push(['sendTest', a]); return answers.sendTest || { ok: true, outcome: 'sent', to: 1 }; },
    sendNow: async (o) => { asked.push(['sendNow', o]); return answers.sendNow || { ok: true, outcome: 'sent', to: 3, reason: '' }; },
  };
};

test('switch OFF: status and the two send addresses pass the request on untouched (today\'s "no such page") — no header, no sign-in check, nothing asked', async () => {
  for (const h of [routes.status, routes.sendTest, routes.sendNow]) {
    for (const staff of [null, STAFF, ADMIN]) {
      const svc = fakeService('off');
      const r = await call(h, { staff, service: svc, body: { again: true } });
      assert.equal(r.nexted, true);
      assert.deepEqual(r.headers, {}); assert.equal(r.body, undefined); assert.deepEqual(r.asked, []); assert.deepEqual(svc.asked, []);
    }
  }
  // …and with the real service, switched off, a handler touches nothing at all.
  const w = one();
  try {
    await withEnvs({ REPORT_EMAIL: undefined, REPORT_EMAIL_TO: TEAM }, async () => {
      for (const h of [routes.status, routes.sendTest, routes.sendNow]) assert.equal((await call(h, { staff: ADMIN, body: { again: true } })).nexted, true);
      assert.deepEqual(w.touched, []);
    });
  } finally { w.done(); }
});

test('every address is for a NAMED admin: the team key alone → 401 with the sign-in link, signed in but not on the admin list → 403 — and nothing is read or sent', async () => {
  for (const mode of ['off', 'preview', 'on']) {
    for (const h of [routes.preview, routes.status, routes.sendTest, routes.sendNow]) {
      if (mode === 'off' && h !== routes.preview) continue;
      for (const [staff, status] of [[null, 401], [STAFF, 403], [{ id: '9', name: 'No Email' }, 401]]) {
        const svc = fakeService(mode);
        const r = await call(h, { staff, service: svc, body: { again: true } });
        assert.equal(r.status, status); assert.equal(r.nexted, false); assert.equal(r.kind, 'json');
        assert.equal(r.headers['Cache-Control'], 'private, no-store');
        assert.equal(typeof r.body.error, 'string'); assert.equal(r.body.message, r.body.error);
        if (status === 401) assert.equal(r.body.loginUrl, '/q/auth/monday');
        assert.deepEqual(svc.asked, [], 'the service is not asked anything');
        assert.ok(!JSON.stringify(r.body).includes('made-up'));
      }
    }
  }
});

test('the on-screen preview: answers in EVERY mode (off included) for a named admin — a plain page, no script, sends nothing', async () => {
  for (const mode of ['off', 'preview', 'on']) {
    const svc = fakeService(mode);
    const r = await call(routes.preview, { staff: ADMIN, service: svc });
    assert.equal(r.status, 200); assert.equal(r.kind, 'html'); assert.equal(r.headers['Cache-Control'], 'private, no-store');
    assert.deepEqual(r.asked, ['see the weekly report email']);
    assert.deepEqual(svc.asked, [['status'], ['preview']], 'the status line and the preview — never a send');
    assert.ok(r.body.includes('Weekly report email: a made-up line.'));
    assert.ok(r.body.includes('<p class="subject">TDOT weekly report — &lt;made up&gt;</p>'), 'the subject is shown as text');
    assert.ok(r.body.includes('<div class="mail"><p>made-up body</p></div>'));
    assert.doesNotMatch(r.body, /<script|onclick=|<form|<button/i, 'nothing on the page can send or run');
  }
  const none = await call(routes.preview, { staff: ADMIN, service: fakeService('off', { preview: { ok: false, reason: 'The app holds no Lead Board copy yet <b>.' } }) });
  assert.ok(none.body.includes('<p class="note">The app holds no Lead Board copy yet &lt;b&gt;.</p>'));
  // With the real service, switched off: the page is built from the held copy alone.
  const w = one();
  try {
    await withEnvs({ REPORT_EMAIL: undefined, REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER, RENDER_URL: HOST }, async () => {
      const r = await call(routes.preview, { staff: ADMIN });
      assert.equal(r.status, 200);
      assert.ok(r.body.includes('Weekly report email: switched off (REPORT_EMAIL). Nothing is sent, read or written.'));
      assert.ok(r.body.includes('<p class="subject">TDOT weekly report — 30 Nov – 6 Dec 2026</p>'));
      assert.ok(r.body.includes('Added in the week: <b>20</b>'));
      assertClean(r.body, 'the preview page');
      assert.doesNotMatch(r.body, /@tdotimm\.com/, 'and no address of the people on the lists');
      for (const k of ['readLeads', 'readState', 'writeState', 'sendEmail']) assert.ok(!w.touched.includes(k), `never ${k}`);
    });
  } finally { w.done(); }
});

test('status, "Send test to me" and "Send now" for a named admin: the test goes to the admin\'s OWN sign-in address (never one from the request); "again" only when it is exactly true', async () => {
  const st = await call(routes.status, { staff: ADMIN, service: fakeService('on') });
  assert.equal(st.status, 200); assert.deepEqual(st.body, { mode: 'on', line: 'Weekly report email: a made-up line.' }); assert.equal(st.headers['Cache-Control'], 'private, no-store');

  const svc = fakeService('preview');
  const t = await call(routes.sendTest, { staff: ADMIN, service: svc, body: { email: 'zzmarker.other@example.test', to: 'zzmarker.other@example.test' } });
  assert.equal(t.status, 200); assert.deepEqual(t.body, { ok: true, outcome: 'sent', message: 'A test copy was sent to your own address.' });
  assert.deepEqual(svc.asked, [['sendTest', { email: 'boss@tdotimm.com' }]]);
  assert.deepEqual(t.asked, ['send a test of the weekly report email']);
  const tFail = await call(routes.sendTest, { staff: ADMIN, service: fakeService('on', { sendTest: { ok: false, outcome: 'unknown', reason: 'it may have been sent: the mail service answered 503' } }) });
  assert.equal(tFail.status, 409); assert.deepEqual(tFail.body, { ok: false, outcome: 'unknown', message: 'Test: it may have been sent: the mail service answered 503.' });

  for (const [body, again] of [[undefined, false], [{}, false], [{ again: 'true' }, false], [{ again: 1 }, false], [{ again: true }, true]]) {
    const s2 = fakeService('on');
    const n = await call(routes.sendNow, { staff: ADMIN, service: s2, body });
    assert.equal(n.status, 200); assert.deepEqual(n.body, { ok: true, outcome: 'sent', message: 'This week’s edition was sent to 3 addresses.' });
    assert.deepEqual(s2.asked, [['sendNow', { again }]]);
    assert.deepEqual(n.asked, ['send the weekly report email']);
  }
  const ask = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: { ok: false, outcome: 'confirm', needsConfirm: true, reason: 'This week’s edition may already have gone out. Send it again?' } }) });
  assert.equal(ask.status, 409); assert.deepEqual(ask.body, { ok: false, outcome: 'confirm', needsConfirm: true, message: 'This week’s edition may already have gone out. Send it again?' });
  const left = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: { ok: false, outcome: 'left', reason: 'the edition for 30 Nov – 6 Dec 2026 was already sent' } }) });
  assert.equal(left.status, 409); assert.deepEqual(left.body, { ok: false, outcome: 'left', message: 'Nothing was sent: the edition for 30 Nov – 6 Dec 2026 was already sent.' });
  // One address is "1 address"; and "Nothing was sent:" is said once — the service's reasons do not open with "not sent" themselves.
  const oneTo = await call(routes.sendNow, { staff: ADMIN, service: fakeService('preview', { sendNow: { ok: true, outcome: 'sent', to: 1, week: '30 Nov – 6 Dec 2026', reason: '' } }) });
  assert.deepEqual(oneTo.body, { ok: true, outcome: 'sent', message: 'The edition for 30 Nov – 6 Dec 2026 was sent to 1 address.' });
  const refused = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: { ok: false, outcome: 'refused', reason: 'the mail service answered 403 (3 tries)' } }) });
  assert.equal(refused.status, 409); assert.deepEqual(refused.body, { ok: false, outcome: 'refused', message: 'Nothing was sent: the mail service answered 403 (3 tries).' });
  const noList = await call(routes.sendNow, { staff: ADMIN, service: fakeService('preview', { sendNow: { ok: false, outcome: 'skipped', reason: 'the preview list holds no tdotimm.com address' } }) });
  assert.deepEqual(noList.body, { ok: false, outcome: 'skipped', message: 'Nothing was sent: the preview list holds no tdotimm.com address.' });
  const notOurs = await call(routes.sendTest, { staff: ADMIN, service: fakeService('on', { sendTest: { ok: false, outcome: 'skipped', reason: 'your sign-in address is not a tdotimm.com address' } }) });
  assert.equal(notOurs.status, 409); assert.deepEqual(notOurs.body, { ok: false, outcome: 'skipped', message: 'Nothing was sent: your sign-in address is not a tdotimm.com address.' });
  const unk = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: { ok: false, outcome: 'unknown', reason: 'it may have been sent: no answer from the mail service' } }) });
  assert.deepEqual(unk.body, { ok: false, outcome: 'unknown', message: 'No clear answer — it may have been sent: no answer from the mail service. It is not sent again on its own.' });
  // A handler that throws says a fixed sentence — never the error's own text.
  const boom = fakeService('on'); boom.sendNow = async () => { throw new Error('zzmarker secret'); };
  const b = await call(routes.sendNow, { staff: ADMIN, service: boom });
  assert.equal(b.status, 500); assert.deepEqual(b.body, { error: 'The weekly report email could not be sent.' });
});

test('server.js: the four addresses are OUTSIDE /api, the sends are POST only, and the gate handed in is the named-admin one', () => {
  const server = read('src/server.js');
  const at = server.indexOf("app.get('/admin/report-email/preview'");
  assert.ok(at > 0);
  const block = server.slice(server.lastIndexOf('\n{', at), server.indexOf('\n}', at) + 2);
  assert.match(block, /const reDeps = \{ namedAdmin: \(req, res, what\) => resolveNamedAdminViewerOrReject\(req, res, what\) \};/);
  assert.match(block, /app\.get\('\/admin\/report-email\/preview', \(req, res, next\) => reportEmail\(\)\.preview\(req, res, next, reDeps\)\);/);
  assert.match(block, /app\.get\('\/admin\/report-email\/status', \(req, res, next\) => reportEmail\(\)\.status\(req, res, next, reDeps\)\);/);
  assert.match(block, /app\.post\('\/admin\/report-email\/send-test', express\.json\(\), \(req, res, next\) => reportEmail\(\)\.sendTest\(req, res, next, reDeps\)\);/);
  assert.match(block, /app\.post\('\/admin\/report-email\/send-now', express\.json\(\), \(req, res, next\) => reportEmail\(\)\.sendNow\(req, res, next, reDeps\)\);/);
  assert.equal((server.match(/report-email\//g) || []).length, 4, 'four routes — no other address');
  assert.doesNotMatch(server, /\/api\/report-email|app\.get\('\/admin\/report-email\/send/, 'never under /api (the team key), never a send by GET');
  assert.doesNotMatch(server, /reportEmailService/, 'server.js reaches the service only through the route file');
  // In the route file: off → next() comes before the header, the gate and any work — except on the preview.
  const src = read('src/routes/reportEmailRoutes.js');
  for (const name of ['status', 'sendTest', 'sendNow']) {
    const fn = src.slice(src.indexOf(`async function ${name}(`), src.indexOf('\n}\n', src.indexOf(`async function ${name}(`)));
    assert.match(fn, new RegExp(`^async function ${name}\\(req, res, next, deps\\) \\{\\n  const svc = svcOf\\(deps\\);\\n  if \\(svc\\.mode\\(\\) === 'off'\\) return next\\(\\);\\n  res\\.set\\('Cache-Control', 'private, no-store'\\);`));
    const gate = fn.indexOf('deps.namedAdmin(');
    assert.ok(gate > 0);
    for (const later of ['svc.status()', 'svc.sendTest(', 'svc.sendNow(', 'res.json(']) { const i = fn.indexOf(later); if (i >= 0) assert.ok(i > gate, `${name}: ${later} comes after the gate`); }
  }
  const pv = src.slice(src.indexOf('async function preview('), src.indexOf('\n}\n', src.indexOf('async function preview(')));
  assert.match(pv, /^async function preview\(req, res, _next, deps\) \{\n  res\.set\('Cache-Control', 'private, no-store'\);\n  if \(!deps\.namedAdmin\(req, res, 'see the weekly report email'\)\) return;/);
  assert.doesNotMatch(pv, /sendNow|sendTest|runEdition|tick\(/);
});

// ─── The pages ───────────────────────────────────────────────────────────────

test('Engine Controls: switch off = the page byte for byte as it was (for everybody); preview / on = three pieces, hidden until a named admin, and the script parses', async () => {
  const page = require('../src/routes/adminEngines');
  const { RE_MARKUP, RE_CALL, RE_SCRIPT } = page._reportEmailParts;
  const { LH_MARKUP, LH_CALL, LH_SCRIPT } = page._leadHistoryParts;
  for (const history of [undefined, 'record']) {
    const build = (v) => withEnvs({ REPORT_EMAIL: v, LEAD_HISTORY: history, REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER }, () => page.buildEnginesHTML());
    const off = build(undefined);
    for (const v of ['', 'off', 'yes', '1', 'true', 'send']) assert.equal(build(v), off, `REPORT_EMAIL=${JSON.stringify(v)}: the same page, to the letter`);
    assert.doesNotMatch(off, /report-email|reportEmail|Weekly report|Send test to me|Send now/i, 'off: not a byte of it is sent');
    for (const v of ['preview', 'on', ' ON ']) {
      const on = build(v);
      for (const part of [RE_MARKUP, RE_CALL, RE_SCRIPT]) assert.equal(on.split(part).length, 2, 'each piece is in the page exactly once');
      assert.equal(on.replace(RE_MARKUP, '').replace(RE_CALL, '').replace(RE_SCRIPT, ''), off, 'the page without the three pieces is the page as it was');
      const scripts = [...on.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
      assert.ok(scripts.length >= 1);
      for (const sc of scripts) new vm.Script(sc);   // throws on a syntax error (the inline-script trap)
      assert.doesNotMatch(on, /@tdotimm\.com/, 'no address of the lists is in the page');
    }
    if (history === 'record') {
      const both = build('on');
      assert.equal(both.replace(RE_MARKUP, '').replace(RE_CALL, '').replace(RE_SCRIPT, '').replace(LH_MARKUP, '').replace(LH_CALL, '').replace(LH_SCRIPT, ''), build(undefined).replace(LH_MARKUP, '').replace(LH_CALL, '').replace(LH_SCRIPT, ''), 'the two sets of pieces do not touch each other');
    }
  }
  assert.doesNotMatch(RE_MARKUP + RE_CALL + RE_SCRIPT, /[`\\]|\$\{/, 'the pieces sit in a template literal: no backtick, no backslash, no ${');
  assert.match(RE_MARKUP, /<div id="report-email-box" style="display:none;/, 'hidden until a named admin is recognised');
  assert.match(RE_CALL, /if \(v && v\.canUndo\) loadReportEmailLine\(\);/, 'asked for only for a named admin');
  assert.match(RE_SCRIPT, /el\.textContent = d\.line;/);
  assert.match(RE_SCRIPT, /out\.textContent = \(d && \(d\.message \|\| d\.error\)\) \|\| 'No answer\.';/);
  assert.doesNotMatch(RE_SCRIPT, /innerHTML/, 'server answers are set as text, never as HTML');
  assert.match(RE_SCRIPT, /fetch\(ep, \{ method: 'POST', headers: \{ 'X-Api-Key': key, 'Content-Type': 'application\/json' \}, credentials: 'same-origin', body: JSON\.stringify\(body \|\| \{\}\) \}\)/, 'the sends are POSTs with the sign-in cookie');
  assert.match(RE_SCRIPT, /if \(!confirm\('Send a test copy[^']*'\)\) return;/); assert.match(RE_SCRIPT, /if \(!again && !confirm\('Send the weekly report' \+ \(reportEmailWeek \? ' for ' \+ reportEmailWeek : ''\) \+ ' now to ' \+ \(reportEmailList \|\| 'everyone on the list'\) \+ '\? It can be sent only once for each week\.'\)\) return;/);
  assert.match(RE_SCRIPT, /if \(d\.needsConfirm && confirm\(d\.message\)\) reportEmailSendNow\(true\);/);
  assert.equal((RE_MARKUP.match(/href="\/admin\/report-email\/preview"/g) || []).length, 1);
  // The on-screen link says what it does ("PREVIEW mode" on the line above it means a real email to a short list).
  assert.match(RE_MARKUP, /<a href="\/admin\/report-email\/preview" target="_blank" rel="noopener" style="[^"]*">See the email on screen \(sends nothing\)<\/a>/);
  assert.doesNotMatch(RE_MARKUP, /Open the preview/);
  assert.match(RE_MARKUP, /<div id="report-email-box" style="display:none;margin:18px 0 28px;/, 'a gap under the box, so the next heading does not sit against it');

  // The page's own code, run against a fake page: nothing is shown for a failed answer, the line for a good one.
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: { display: 'none' }, textContent: '', disabled: false });
  const asked = [];
  let answer = { ok: false, status: 401, json: async () => ({ error: 'Sign in' }) };
  const ctx = vm.createContext({
    getKey: () => 'the-team-key', document: { getElementById: el }, confirm: () => true, JSON,
    fetch: async (url, o) => { asked.push([url, (o && o.method) || 'GET', o && o.credentials, o && o.body]); return answer; },
  });
  new vm.Script(RE_SCRIPT).runInContext(ctx);
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
  ctx.loadReportEmailLine(); await settle();
  assert.equal(el('report-email-box').style.display, 'none', 'a refusal shows nothing');
  answer = { ok: true, status: 200, json: async () => ({ line: 'Weekly report email: <b>made up</b>.' }) };
  ctx.loadReportEmailLine(); await settle();
  assert.equal(el('report-email-box').style.display, ''); assert.equal(el('report-email-line').textContent, 'Weekly report email: <b>made up</b>.');
  answer = { ok: true, status: 200, json: async () => ({ ok: true, message: 'A test copy was sent to your own address.', line: 'x' }) };
  ctx.reportEmailTest(); await settle();
  assert.equal(el('report-email-result').textContent, 'A test copy was sent to your own address.');
  assert.deepEqual(asked.filter((a) => a[1] === 'POST'), [['/admin/report-email/send-test', 'POST', 'same-origin', '{}']]);
  // "Send now" on an edition that may have gone: the server asks, the admin confirms, the second ask carries again: true.
  asked.length = 0;
  let n = 0;
  ctx.fetch = async (url, o) => {
    asked.push([url, (o && o.method) || 'GET', o && o.body]);
    if ((o && o.method) !== 'POST') return { ok: true, json: async () => ({ line: 'x' }) };
    return ++n === 1 ? { ok: false, status: 409, json: async () => ({ needsConfirm: true, message: 'May already have gone out. Send it again?' }) } : { ok: true, json: async () => ({ ok: true, message: 'Sent.' }) };
  };
  ctx.reportEmailSendNow(false); await settle();
  assert.deepEqual(asked.filter((a) => a[1] === 'POST'), [['/admin/report-email/send-now', 'POST', '{"again":false}'], ['/admin/report-email/send-now', 'POST', '{"again":true}']]);
  assert.equal(el('report-email-result').textContent, 'Sent.');
});

test('the other pages and /api/kpis do not change with the switch: the Summary page and the figures are the same off, preview and on', async () => {
  const dash = require('../src/routes/adminDashboard');
  const render = (p) => { const layer = dash.stack.find((l) => l.route && l.route.path === p); return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) })); };
  for (const p of ['/summary', '/']) {
    const base = await withEnvs({ REPORT_EMAIL: undefined }, () => render(p));
    for (const v of ['off', 'preview', 'on']) assert.equal(await withEnvs({ REPORT_EMAIL: v, REPORT_EMAIL_TO: TEAM }, () => render(p)), base, `${p} with REPORT_EMAIL=${v}`);
    assert.doesNotMatch(base, /report-email|Weekly report email/i);
  }
  // /api/kpis: the route asks the service exactly as before — the fee note is never asked for by a page.
  const { kpis } = require('../src/routes/kpiRoutes');
  for (const v of [undefined, 'on']) {
    await withEnvs({ REPORT_EMAIL: v, REPORTS: 'periods,outcomes,breakdowns,checks' }, async () => {
      const calls = [];
      const out = { status: 200, body: null };
      const res = { status: (c) => { out.status = c; return res; }, json: (b) => { out.body = b; return res; }, set: () => res };
      await kpis({ query: { month: '2026-12' } }, res, { service: { getKpis: async (...a) => { calls.push(a); return kpi.computeKpis(BOARD, '2026-12', { now: MON_8 }); }, readPeriod: kpi.readPeriod } });
      assert.equal(out.status, 200);
      assert.ok(!JSON.stringify(calls).includes('feeNotes')); assert.ok(!('feeNotes' in out.body));
    });
  }
  assert.doesNotMatch(read('src/routes/kpiRoutes.js') + read('src/routes/adminDashboard.js'), /feeNotes/);
});

// ─── The status line ─────────────────────────────────────────────────────────

test('the status line: plain words, counts and times only', () => {
  const base = { mode: 'on', setting: 'REPORT_EMAIL_TO', to: 5, dropped: 0, weekLabel: '30 Nov – 6 Dec 2026', window: 'in', state: 'none' };
  assert.equal(RE.statusLine(null), 'Weekly report email: switched off (REPORT_EMAIL). Nothing is sent, read or written.');
  assert.equal(RE.statusLine({ mode: 'off' }), 'Weekly report email: switched off (REPORT_EMAIL). Nothing is sent, read or written.');
  assert.equal(RE.statusLine(base), 'Weekly report email: switched on · send list: 5 tdotimm.com addresses (setting REPORT_EMAIL_TO) · the edition for 30 Nov – 6 Dec 2026 is not sent yet — the next hourly check sends it.');
  assert.equal(RE.statusLine({ ...base, to: 1, dropped: 1, state: 'sending' }), 'Weekly report email: switched on · send list: 1 tdotimm.com address (setting REPORT_EMAIL_TO), 1 entry left out (not a plain tdotimm.com address) · the edition for 30 Nov – 6 Dec 2026 is being sent right now.');
  assert.match(RE.statusLine({ ...base, state: 'refused', entry: { status: 403, tries: 3 } }), /was NOT sent — the mail service answered 403, 3 tries\./);
  assert.match(RE.statusLine({ ...base, state: 'bad' }), /UNKNOWN — it may have been sent/);
  assert.match(RE.statusLine({ ...base, stopReason: 'the send-once file is version 2, not 1' }), /· STOPPED — the send-once file is version 2, not 1\. Nothing is sent until the file is put right\.$/);
  assert.match(RE.statusLine({ ...base, lastRun: { outcome: 'failed', reason: 'the Lead Board could not be read' } }), /· last check here: the Lead Board could not be read\.$/);
  assert.doesNotMatch(RE.statusLine({ ...base, state: 'sent', entry: { sentAt: iso(MON_8), to: 5 }, lastRun: { outcome: 'sent', reason: '' } }), /last check here/);
  // The preview list is named the same way; one time style ("8:00 am (Toronto)") in the two lines that say an hour.
  const pre = { ...base, mode: 'preview', setting: 'REPORT_EMAIL_PREVIEW_TO', to: 1 };
  assert.equal(RE.statusLine({ ...pre, window: 'before' }), 'Weekly report email: PREVIEW mode — it goes only to the preview list · preview list: 1 tdotimm.com address (setting REPORT_EMAIL_PREVIEW_TO) · the edition for 30 Nov – 6 Dec 2026 goes out today from 8:00 am (Toronto).');
  assert.equal(RE.statusLine({ ...base, window: 'after' }), 'Weekly report email: switched on · send list: 5 tdotimm.com addresses (setting REPORT_EMAIL_TO) · the edition for 30 Nov – 6 Dec 2026 was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm (Toronto). A named admin can press Send now; the next edition goes out next Monday.');
  // Nobody on the list: the line never says "goes out" or "the next hourly check sends it" after "nothing will be sent".
  for (const window of ['before', 'in']) {
    const line = RE.statusLine({ ...base, to: 0, window });
    assert.equal(line, 'Weekly report email: switched on · send list: no tdotimm.com address — nothing will be sent (setting REPORT_EMAIL_TO) · the edition for 30 Nov – 6 Dec 2026 cannot go out until an address is on the list.');
    assert.doesNotMatch(line, /goes out today|the next hourly check sends it/);
  }
  assert.equal(RE.statusLine({ ...pre, to: 0, dropped: 2, window: 'after' }), 'Weekly report email: PREVIEW mode — it goes only to the preview list · preview list: no tdotimm.com address — nothing will be sent (setting REPORT_EMAIL_PREVIEW_TO), 2 entries left out (not plain tdotimm.com addresses) · the edition for 30 Nov – 6 Dec 2026 was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm (Toronto). It cannot go out until an address is on the list; then a named admin can press Send now.');
  // An empty list changes only the "not sent yet" lines: what the file says about the edition is said as before.
  assert.match(RE.statusLine({ ...base, to: 0, state: 'sent', entry: { sentAt: iso(MON_8), to: 5 } }), /nothing will be sent \(setting REPORT_EMAIL_TO\) · the edition for 30 Nov – 6 Dec 2026 was sent 7 Dec 2026, 8:00 am \(Toronto\) to 5 addresses\.$/);
  for (const st of [base, pre, { ...base, to: 0 }, { ...base, window: 'after' }, { ...pre, dropped: 1 }]) assert.doesNotMatch(RE.statusLine(st), /firm address|08:00|17:00|other entr/);
});

test('Engine Controls: the box is coloured by what the status answer already says — green sent, amber not sent yet, red (and dark red words) for not sent, stopped, unknown or an empty list', async () => {
  const { RE_SCRIPT, RE_MARKUP } = require('../src/routes/adminEngines')._reportEmailParts;
  const els = {};
  const el = (id) => (els[id] = els[id] || { style: {}, textContent: '', disabled: false });
  let answer = {};
  const ctx = vm.createContext({ getKey: () => 'the-team-key', JSON, document: { getElementById: el }, confirm: () => false, fetch: async () => ({ ok: true, json: async () => answer }) });
  new vm.Script(RE_SCRIPT).runInContext(ctx);
  const base = { mode: 'on', setting: 'REPORT_EMAIL_TO', to: 3, dropped: 0, week: '2026-11-30', weekLabel: '30 Nov – 6 Dec 2026', window: 'in', state: 'none', entry: null, stopReason: '', unread: false, lastRun: null };
  const cases = [
    [{ state: 'sent' }, 'green'], [{ mode: 'preview', to: 1, state: 'sent' }, 'green'],
    [{ window: 'before' }, 'amber'], [{ window: 'in' }, 'amber'], [{ state: 'sending' }, 'amber'], [{ unread: true, window: 'after' }, 'amber'],
    [{ window: 'after' }, 'red'], [{ state: 'refused' }, 'red'], [{ state: 'unknown' }, 'red'], [{ state: 'bad' }, 'red'],
    [{ stopReason: 'the send-once file is version 2, not 1' }, 'red'], [{ to: 0 }, 'red'], [{ to: 0, state: 'sent' }, 'red'],
  ];
  for (const [more, tone] of cases) {
    const st = { ...base, ...more };
    answer = { ...st, line: RE.statusLine(st) };
    ctx.loadReportEmailLine(); await settle();
    const what = JSON.stringify(more);
    assert.equal(ctx.reportEmailTone(st), tone, what);
    assert.equal(el('report-email-box').style.boxShadow, `inset 4px 0 0 var(--st-${tone}-solid)`, what);
    assert.equal(el('report-email-line').style.color, tone === 'red' ? 'var(--st-red-fg)' : '', what);
    assert.equal(el('report-email-line').textContent, answer.line, 'the words are the status line, as text');
    // The colour says what the words say: red goes with the line's own capital words or the empty list, green with "was sent".
    assert.equal(/was NOT sent|STOPPED|UNKNOWN|nothing will be sent/.test(answer.line), tone === 'red', `${what}: ${answer.line}`);
    if (tone === 'green') assert.match(answer.line, /was sent /);
  }
  // An answer that says no mode (or an older one) gets no colour, and a colour set before is taken off again.
  answer = { line: 'Weekly report email: a made-up line.' };
  ctx.loadReportEmailLine(); await settle();
  assert.equal(ctx.reportEmailTone(answer), '');
  assert.equal(el('report-email-box').style.boxShadow, ''); assert.equal(el('report-email-line').style.color, '');
  // The colour is a strip inside the box's left edge. The script never writes the box's border or its padding, so taking the
  // colour off cannot take an edge off the box (clearing a border written by the markup's one "border" value would), and
  // the words stay in line with the lead-history line above, which has the same box.
  assert.deepEqual(Object.keys(el('report-email-box').style).sort(), ['boxShadow', 'display']);
  assert.doesNotMatch(RE_SCRIPT, /\.style\.(border|padding)/);
  assert.match(RE_MARKUP, /<div id="report-email-box" style="display:none;margin:18px 0 28px;padding:10px 14px;border:1px solid var\(--border,#e2e8f0\);/);
  // The colours are the shared status colours of every staff page — no new colour is written into the page.
  assert.doesNotMatch(RE_SCRIPT, /#[0-9a-fA-F]{3,6}\b/);
  for (const v of ['--st-green-solid', '--st-amber-solid', '--st-red-solid', '--st-red-fg']) assert.ok(require('../src/routes/adminShared').SHARED_CSS_VARS.includes(`${v}:`), v);
});

// ─── Review fixes (2026-12-07) ───────────────────────────────────────────────

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); };

test('the send-once file is removed after the send (or the week\'s entry is emptied): this app copy still does not send the week again on its own', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'sent');
      w.text = null;   // somebody tidying OneDrive: the file is gone
      for (const h of [1, 2, 8]) {
        w.now = MON_8 + h * HOUR;
        const r = await RE.tick();
        assert.equal(r.outcome, 'left'); assert.equal(r.reason, 'this week’s edition may already have been sent — it is never sent again on its own');
      }
      assert.equal(w.sent.length, 1, 'one email'); assert.equal(w.leadReads, 1); assert.equal(w.text, null, 'and no new file is started');
      assert.match((await RE.status()).line, /the edition for 30 Nov – 6 Dec 2026: UNKNOWN — it may have been sent/);
      // A named admin is asked first, and told why.
      const ask = await RE.sendNow();
      assert.deepEqual(ask, { ok: false, outcome: 'confirm', needsConfirm: true, week: '30 Nov – 6 Dec 2026', reason: 'The edition for 30 Nov – 6 Dec 2026 may already have gone out (this app handed it to the mail service, and the send-once file no longer says so). Send it again?' });
      assert.equal(w.sent.length, 1);
      // The same when the entry alone is gone and the file is still there.
      w.text = JSON.stringify({ version: 1, weeks: {} }); w.ver++;
      assert.equal((await RE.tick()).outcome, 'left'); assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
  // "No clear answer" is remembered the same way.
  const u = one({ sendPlan: [mailFail(503)] });
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'unknown');
      u.text = null; u.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'left'); assert.equal(u.attempts, 1);
    });
  } finally { u.done(); }
  // A clear refusal is NOT remembered as handed over (it certainly was not sent): "Send now" needs no confirmation.
  const x = one({ sendPlan: [mailFail(403), mailFail(403), mailFail(403)] });
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'refused');
      x.text = null;
      assert.equal((await RE.sendNow()).outcome, 'sent');
    });
  } finally { x.done(); }
  // An entry emptied by hand (null) is not "never sent".
  const v = one({ text: JSON.stringify({ version: 1, weeks: { '2026-11-30': null } }), ver: 1 });
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'left'); assert.equal(v.attempts, 0); assert.equal(v.leadReads, 0);
      assert.equal((await RE.sendNow()).needsConfirm, true);
    });
  } finally { v.done(); }
});

test('the claim write gives no answer although OneDrive stored it: the file is looked at once, our own claim is there, and the edition goes out — once', async () => {
  const w = one();
  try {
    await modeOn(async () => {
      const write = RE.io.writeState;
      let n = 0;
      RE.io.writeState = async (data, etag) => { const r = await write(data, etag); if (++n === 1) throw Object.assign(new Error('timeout of 60000ms exceeded zzmarker'), { code: 'ECONNABORTED' }); return r; };
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent'); assert.equal(w.sent.length, 1);
      assert.equal(w.file().weeks['2026-11-30'].result, 'sent');
      assertClean(said(w), 'the log');
      RE.io.writeState = write;
      w.now = MON_8 + HOUR;
      assert.equal((await RE.tick()).outcome, 'left'); assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
  // Stored by ANOTHER copy meanwhile, or the look itself fails: not ours — no send.
  for (const how of ['theirs', 'unread']) {
    const v = one({ text: JSON.stringify({ version: 1, weeks: {} }), ver: 1 });
    try {
      await modeOn(async () => {
        const write = RE.io.writeState;
        RE.io.writeState = async () => {
          if (how === 'theirs') { v.text = JSON.stringify({ version: 1, weeks: { '2026-11-30': { claimId: 'other-copy', claimedAt: iso(MON_8), result: '', sentAt: '' } } }); v.ver++; }
          else v.readError = Object.assign(new Error('OneDrive JSON read failed'), { response: { status: 503 } });
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        };
        const r = await RE.tick();
        assert.deepEqual(r, { ok: false, outcome: 'failed', reason: 'the send-once file could not be written' }, how);
        assert.equal(v.attempts, 0, 'no mail');
        RE.io.writeState = write;
      });
    } finally { v.done(); }
  }
});

test('"Send test to me" under way at the top of the hour does not hold up the edition (its own flag) — also at 16:00, the last check of the day', async () => {
  const w = one({ now: Date.parse('2026-12-07T21:00:00Z'), sendPlan: ['hang'] });   // Monday 16:00 in Toronto
  try {
    await modeOn(async () => {
      RE.sendTest({ email: OWNER });   // waiting on the mail service
      await settle();
      assert.equal(w.attempts, 1, 'the test is in flight');
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent', 'the hourly check goes ahead');
      assert.equal(w.sent.length, 1); assert.equal(w.sent[0].subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026');
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'skipped', reason: 'a test is already being sent' });
    });
  } finally { w.done(); }
  // "Send now" under way when the hourly check comes: the check stands aside (the same edition) — and the status line says so.
  const v = one({ sendPlan: ['hang'] });
  try {
    await modeOn(async () => {
      RE.sendNow();
      await settle();
      assert.equal(v.attempts, 1);
      assert.deepEqual(await RE.tick(), { ok: true, outcome: 'skipped', reason: 'a send is already running' });
      assert.match((await RE.status()).line, /is being sent right now · last check here: a send is already running\.$/);
      assert.equal(v.attempts, 1);
    });
  } finally { v.done(); }
});

test('a test copy: a failed sign-in or a set-up error is "not sent", any other wording is "may have been sent"', async () => {
  const w = one({ now: Date.parse('2026-12-10T15:00:00Z') });
  try {
    await modeOn(async () => {
      w.signInPlan = [new Error('Request failed with status code 503')];
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'failed', reason: 'not sent: the mail could not be handed over (mail sign-in or set-up)' });
      assert.equal(w.attempts, 0);
      w.sendPlan = [new Error('Microsoft Mail: MS_FROM_EMAIL must be set in .env')];
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'failed', reason: 'not sent: the mail could not be handed over (mail sign-in or set-up)' });
      w.sendPlan = [new Error('socket hang up')];
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: false, outcome: 'unknown', reason: 'it may have been sent: no clear answer from the mail service' });
      assert.equal(w.writes.length, 0); assert.equal(w.reads, 0, 'a test never touches the send-once file');
    });
  } finally { w.done(); }
});

// ─── "Send now" on a Monday before 08:00 Toronto: refused (Faran 2026-12-07) ─

const EARLY = 'It goes out at 8:00 am.';
const earlyAnswer = (label) => ({ ok: false, outcome: 'early', week: label, reason: `${EARLY} That is the edition for ${label}.` });
/** Every call through the service's seam except the clock, by name — so "nothing" means nothing at all. */
function watchAll(w) {
  w.all = [];
  for (const k of Object.keys(RE.io)) { if (k === 'now') continue; const f = RE.io[k]; RE.io[k] = (...a) => { w.all.push(k); return f(...a); }; }
  return w;
}
const SENT_ANSWER = { ok: true, outcome: 'sent', to: 3, week: '30 Nov – 6 Dec 2026', reason: '' };

test('"Send now" on a Monday BEFORE 08:00 Toronto is refused — "It goes out at 8:00 am." — nothing is read, claimed, written or sent; the 08:00 check then sends that edition, once', async () => {
  assert.equal(RE.EARLY_WORDS, EARLY);
  for (const run of [modeOn, modePreview]) {
    const w = watchAll(one({ now: Date.parse('2026-12-14T05:00:00Z') }));
    try {
      await run(async () => {
        // Monday 14 Dec in Toronto: 00:00, 04:15, 07:30, 07:59 and the last second before 08:00.
        for (const at of ['2026-12-14T05:00:00Z', '2026-12-14T09:15:00Z', '2026-12-14T12:30:00Z', '2026-12-14T12:59:00Z', '2026-12-14T12:59:59Z']) {
          w.now = Date.parse(at);
          for (const again of [false, true]) {
            assert.deepEqual(await RE.sendNow({ again }), earlyAnswer('7 Dec – 13 Dec 2026'), `${at}, again ${again}`);
            assert.deepEqual(await RE.runEdition({ by: 'admin', again }), earlyAnswer('7 Dec – 13 Dec 2026'));
          }
        }
        assert.deepEqual(w.all, [], 'not one call: no board, no notes, no file, no sign-in, no mail, no log line');
        assert.deepEqual(w.touched, []);
        assert.equal(w.text, null, 'no send-once file was started'); assert.equal(w.ver, 0); assert.equal(w.writes.length, 0);
        assert.equal(w.leadReads, 0); assert.equal(w.reads, 0); assert.equal(w.signIns, 0); assert.equal(w.attempts, 0); assert.equal(w.sent.length, 0);
        // Nothing was kept for the status line either: it reads as if the button had not been pressed.
        const line = (await RE.status()).line;
        assert.match(line, /the edition for 7 Dec – 13 Dec 2026 goes out today from 8:00 am \(Toronto\)\.$/);
        assert.doesNotMatch(line, /last check here/);
        // 08:00: the hourly check sends the edition — the refusals did not use the week up.
        w.now = Date.parse('2026-12-14T13:00:00Z');
        const t = await RE.tick();
        assert.equal(t.outcome, 'sent'); assert.equal(t.week, '7 Dec – 13 Dec 2026');
        assert.deepEqual(Object.keys(w.file().weeks), ['2026-12-07']);
        assert.equal(w.file().weeks['2026-12-07'].by, 'schedule');
        assert.equal(w.sent.length, 1); assert.match(w.sent[0].subject, /TDOT weekly report — 7 Dec – 13 Dec 2026$/);
        // …and from 08:00 "Send now" answers as it always did: this week's edition was already sent.
        const after = await RE.sendNow({ again: true });
        assert.equal(after.outcome, 'left'); assert.match(after.reason, /already sent/);
        assert.equal(w.sent.length, 1);
      });
    } finally { w.done(); }
  }
});

test('the refusal leaves what is already there as it is: before 08:00 an edition that "may have been sent" is neither asked about nor sent again — with "again: true" too; from 08:00 the question and the confirmed send are as before', async () => {
  const sentEntry = { claimId: 'claim-old', claimedAt: '2026-12-07T13:00:01.000Z', by: 'schedule', mode: 'on', tries: 1, result: 'sent', status: '', sentAt: '2026-12-07T13:00:04.000Z', to: 3 };
  // A claim on the NEW week with no result (as a press before 08:00 could leave behind under the older rule).
  const openClaim = { claimId: 'claim-early', claimedAt: '2026-12-14T05:10:00.000Z', by: 'admin', mode: 'on', tries: 0, result: '', status: '', sentAt: '', to: 3 };
  const text = JSON.stringify({ version: 1, weeks: { '2026-11-30': sentEntry, '2026-12-07': openClaim } });
  const w = watchAll(one({ now: Date.parse('2026-12-14T12:30:00Z'), text, ver: 5 }));   // Monday 14 Dec, 07:30 in Toronto
  try {
    await modeOn(async () => {
      for (const again of [false, true, false]) {
        const r = await RE.sendNow({ again });
        assert.deepEqual(r, earlyAnswer('7 Dec – 13 Dec 2026'));
        assert.equal(r.needsConfirm, undefined, 'no question to confirm: there is nothing to confirm before 08:00');
      }
      assert.deepEqual(w.all, []);
      assert.equal(w.text, text, 'the send-once file is the same text'); assert.equal(w.ver, 5); assert.equal(w.sent.length, 0);
      // 08:00 — as before: the hourly check leaves it, "Send now" asks first, and sends only when confirmed.
      w.now = Date.parse('2026-12-14T13:00:00Z');
      const t = await RE.tick();
      assert.equal(t.outcome, 'left'); assert.match(t.reason, /may already have been sent/);
      const ask = await RE.sendNow();
      assert.equal(ask.outcome, 'confirm'); assert.equal(ask.needsConfirm, true); assert.equal(ask.week, '7 Dec – 13 Dec 2026');
      assert.equal(w.sent.length, 0);
      const go = await RE.sendNow({ again: true });
      assert.equal(go.outcome, 'sent'); assert.equal(go.week, '7 Dec – 13 Dec 2026');
      assert.equal(w.sent.length, 1);
      assert.deepEqual(w.file().weeks['2026-11-30'], sentEntry, 'the week before is not touched');
    });
  } finally { w.done(); }
});

test('"Send now" from Monday 08:00 to Sunday night is as it was: 08:00, 16:59, 17:00, Tuesday, Sunday 23:59 → sent through the same claim, only once', async () => {
  const times = [
    ['2026-12-07T13:00:00Z', 'Monday 08:00'], ['2026-12-07T21:59:59Z', 'Monday 16:59'], ['2026-12-07T22:00:00Z', 'Monday 17:00'],
    ['2026-12-08T04:59:59Z', 'Monday 23:59'], ['2026-12-08T05:00:00Z', 'Tuesday 00:00'], ['2026-12-08T12:00:00Z', 'Tuesday 07:00 (before 08:00, but not a Monday)'],
    ['2026-12-10T15:00:00Z', 'Thursday 10:00'], ['2026-12-13T12:00:00Z', 'Sunday 07:00'], ['2026-12-14T04:59:59Z', 'Sunday 23:59'],
  ];
  for (const [at, what] of times) {
    const w = one({ now: Date.parse(at) });
    try {
      await modeOn(async () => {
        assert.equal(RE.beforeSendHour(w.now), false, what);
        assert.deepEqual(await RE.sendNow(), SENT_ANSWER, what);
        assert.equal(w.sent.length, 1, what);
        assert.equal(w.sent[0].subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026');
        assert.deepEqual(w.sent[0].to, ['owner@tdotimm.com', 'manager@tdotimm.com', 'front.desk@tdotimm.com']);
        assert.equal(w.leadReads, 1, 'one fresh read');
        assert.deepEqual(Object.keys(w.file().weeks), ['2026-11-30']);
        assert.equal(w.file().weeks['2026-11-30'].by, 'admin');
        const again = await RE.sendNow({ again: true });
        assert.equal(again.outcome, 'left', what); assert.match(again.reason, /already sent/);
        assert.equal(w.sent.length, 1);
        if (what === 'Sunday 23:59') {
          // One second later it is Monday 00:00: the NEW week's edition, and that one waits for 08:00.
          const text = w.text;
          w.now += 1000; w.touched.length = 0;
          assert.deepEqual(await RE.sendNow(), earlyAnswer('7 Dec – 13 Dec 2026'));
          assert.deepEqual(w.touched, []); assert.equal(w.text, text); assert.equal(w.sent.length, 1);
        }
      });
    } finally { w.done(); }
  }
});

test('the hours "Send now" is refused: Monday 00:00 to 07:59 in Toronto and no other hour — winter time, summer time, and across both clock changes; one Toronto clock in the service', () => {
  const b = (z) => RE.beforeSendHour(Date.parse(z));
  // Winter (UTC-5): Monday 00:00 = 05:00Z, 08:00 = 13:00Z.
  assert.equal(b('2026-12-07T04:59:59Z'), false, 'Sunday 23:59:59');
  assert.equal(b('2026-12-07T05:00:00Z'), true, 'Monday 00:00');
  assert.equal(b('2026-12-07T12:59:59Z'), true, 'Monday 07:59:59');
  assert.equal(b('2026-12-07T13:00:00Z'), false, 'Monday 08:00');
  assert.equal(b('2026-12-07T22:00:00Z'), false, 'Monday 17:00');
  assert.equal(b('2026-12-08T10:00:00Z'), false, 'Tuesday 05:00');
  assert.equal(b('2026-12-06T10:00:00Z'), false, 'Sunday 05:00');
  // Summer (UTC-4): Monday 00:00 = 04:00Z, 08:00 = 12:00Z.
  assert.equal(b('2026-07-06T03:59:59Z'), false);
  assert.equal(b('2026-07-06T04:00:00Z'), true);
  assert.equal(b('2026-07-06T11:59:59Z'), true);
  assert.equal(b('2026-07-06T12:00:00Z'), false);
  // The clocks go forward on Sun 8 Mar 2026 and back on Sun 1 Nov 2026: every hour of the weeks around them.
  for (const [from, to, mondays] of [['2026-02-28', '2026-03-17', ['2026-03-02', '2026-03-09', '2026-03-16']], ['2026-10-24', '2026-11-10', ['2026-10-26', '2026-11-02', '2026-11-09']]]) {
    const hits = {};
    for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${to}T00:00:00Z`); t += HOUR) {
      if (!RE.beforeSendHour(t)) continue;
      assert.equal(RE.inSendWindow(t), false, 'never an hour the hourly check sends in');
      const day = new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
      (hits[day] = hits[day] || []).push(RE.torontoWeekdayHour(t).hour);
    }
    assert.deepEqual(Object.keys(hits), mondays, 'only the Mondays');
    for (const d of mondays) assert.deepEqual(hits[d], [0, 1, 2, 3, 4, 5, 6, 7], `${d}: the eight hours before 08:00`);
  }
  // No second clock: the refusal reads the same Toronto weekday-and-hour helper as the hourly check.
  const src = read('src/services/reportEmailService.js');
  assert.equal((src.match(/Intl\.DateTimeFormat\(/g) || []).length, 1, 'one Toronto clock in the service');
  assert.match(src, /function beforeSendHour\(ms\) \{\s*const c = torontoWeekdayHour\(ms\);\s*return c\.weekday === 'Mon' && c\.hour < SEND_FROM_HOUR;\s*\}/);
  // …and it is asked before anything else an admin's run does: before the "already running" test and before the first file read.
  const fn = src.slice(src.indexOf('async function runEdition('), src.indexOf('/** The scheduler\'s hourly call. */'));
  const early = fn.indexOf('if (beforeSendHour(t))');
  assert.ok(early > 0);
  for (const later of ['if (_running)', '_running = true', 'remember(', 'readStateSafe()', 'io.mailSignIn()', 'readLeadsFresh(', 'io.writeState(', 'io.sendEmail(', 'recipients(m)']) assert.ok(fn.indexOf(later) > early, `${later} comes after the refusal`);
  assert.ok(fn.indexOf('if (m === \'off\') return') < early, 'switched off is still answered first, without the clock');
});

test('the Mondays after the two clock changes, to the second: "Send now" is refused up to 07:59:59 Toronto with nothing touched, and works from 08:00', async () => {
  const cases = [
    // [08:00 Toronto in UTC, the week's key, its dates]
    ['2026-03-09T12:00:00Z', '2026-03-02', '2 Mar – 8 Mar 2026'],      // the day after the clocks went forward (summer time)
    ['2026-11-02T13:00:00Z', '2026-10-26', '26 Oct – 1 Nov 2026'],     // the day after the clocks went back (winter time)
    ['2026-03-02T13:00:00Z', '2026-02-23', '23 Feb – 1 Mar 2026'],     // the Monday before each change, for the other offset
    ['2026-10-26T12:00:00Z', '2026-10-19', '19 Oct – 25 Oct 2026'],
  ];
  for (const [eight, key, label] of cases) {
    const at8 = Date.parse(eight);
    const w = watchAll(one({ now: at8 - 8 * HOUR }));
    try {
      await modeOn(async () => {
        assert.deepEqual(RE.torontoWeekdayHour(w.now), { weekday: 'Mon', hour: 0 }, `${eight} minus 8 hours is Monday 00:00`);
        assert.deepEqual(await RE.sendNow(), earlyAnswer(label), 'Monday 00:00');
        w.now = at8 - 60 * 1000;
        assert.deepEqual(await RE.sendNow(), earlyAnswer(label), 'Monday 07:59');
        w.now = at8 - 1000;
        for (const again of [false, true]) assert.deepEqual(await RE.sendNow({ again }), earlyAnswer(label), 'Monday 07:59:59');
        w.now = at8 - 8 * HOUR - 1000;   // Sunday 23:59:59: still the week before, and not refused for the hour
        assert.equal(RE.beforeSendHour(w.now), false);
        assert.deepEqual(w.all, [], 'nothing touched by the refusals'); assert.equal(w.text, null);
        w.now = at8;
        const r = await RE.sendNow();
        assert.deepEqual(r, { ok: true, outcome: 'sent', to: 3, week: label, reason: '' }, 'Monday 08:00');
        assert.deepEqual(Object.keys(w.file().weeks), [key]);
        assert.equal(w.sent.length, 1); assert.equal(w.sent[0].subject, `TDOT weekly report — ${label}`);
      });
    } finally { w.done(); }
  }
});

test('Monday 07:00: "Send test to me" and the on-screen preview work as at any hour (preview and on) — only "Send now" waits; the hourly check reads nothing until 08:00', async () => {
  for (const [run, prefix] of [[modePreview, '[Preview] '], [modeOn, '']]) {
    const w = one({ now: Date.parse('2026-12-14T12:00:00Z') });   // Monday 14 Dec, 07:00 in Toronto
    try {
      await run(async () => {
        assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: true, outcome: 'sent', to: 1 });
        assert.deepEqual(w.sent[0].to, [OWNER]); assert.equal(w.sent[0].replyTo, OWNER);
        assert.equal(w.sent[0].subject, '[Test] TDOT weekly report — 7 Dec – 13 Dec 2026');
        assert.equal(w.leadReads, 1, 'a test reads the board as it always did');
        assert.equal(w.reads, 0); assert.equal(w.writes.length, 0); assert.equal(w.text, null, 'and never touches the send-once file');
        const p = RE.preview();
        assert.equal(p.ok, true); assert.equal(p.subject, `${prefix}TDOT weekly report — 7 Dec – 13 Dec 2026`);
        // Through the addresses, as a named admin presses them.
        const t = await call(routes.sendTest, { staff: ADMIN });
        assert.equal(t.status, 200); assert.deepEqual(t.body, { ok: true, outcome: 'sent', message: 'A test copy was sent to your own address.' });
        assert.deepEqual(w.sent[1].to, [ADMIN.email]);
        const pv = await call(routes.preview, { staff: ADMIN });
        assert.equal(pv.status, 200); assert.equal(pv.kind, 'html');
        assert.ok(pv.body.includes(`<p class="subject">${prefix}TDOT weekly report — 7 Dec – 13 Dec 2026</p>`));
        assert.equal(w.sent.length, 2, 'the preview sends nothing');
        // The same minute: "Send now" is refused, and the hourly check is outside its hours.
        w.touched.length = 0;
        assert.equal((await RE.sendNow()).outcome, 'early');
        assert.deepEqual(await RE.tick(), { ok: true, outcome: 'outside' });
        assert.deepEqual(w.touched, []); assert.equal(w.sent.length, 2); assert.equal(w.text, null);
        // The tests did not use the week up: at 08:00 the edition goes out.
        w.now = Date.parse('2026-12-14T13:00:00Z');
        assert.equal((await RE.tick()).outcome, 'sent');
        assert.equal(w.sent[2].subject, `${prefix}TDOT weekly report — 7 Dec – 13 Dec 2026`);
      });
    } finally { w.done(); }
  }
});

test('the "Send now" address on a Monday before 08:00: the plain sentence with nothing put before it (409), for a named admin only — and Engine Controls shows it like any other refusal', async () => {
  const message = `${EARLY} That is the edition for 7 Dec – 13 Dec 2026.`;
  const w = watchAll(one({ now: Date.parse('2026-12-14T12:00:00Z') }));   // Monday 14 Dec, 07:00 in Toronto
  try {
    await modeOn(async () => {
      for (const body of [undefined, {}, { again: false }, { again: true }]) {
        const r = await call(routes.sendNow, { staff: ADMIN, body });
        assert.equal(r.status, 409); assert.equal(r.kind, 'json'); assert.equal(r.headers['Cache-Control'], 'private, no-store');
        assert.deepEqual(r.body, { ok: false, outcome: 'early', message });
      }
      // The gate is still first: the team key alone, or a sign-in that is not a named admin's, never gets the sentence.
      for (const [staff, status] of [[null, 401], [STAFF, 403]]) {
        const r = await call(routes.sendNow, { staff, body: { again: true } });
        assert.equal(r.status, status); assert.ok(!JSON.stringify(r.body).includes('8:00'));
      }
      assert.deepEqual(w.all, [], 'the address touched nothing either');
      assert.equal(w.text, null); assert.equal(w.sent.length, 0);
    });
  } finally { w.done(); }
  // What the address makes of the service's answer — with the week's dates, without them, with no words at all.
  for (const [answer, words] of [[earlyAnswer('7 Dec – 13 Dec 2026'), message], [{ ok: false, outcome: 'early', week: '', reason: EARLY }, EARLY], [{ ok: false, outcome: 'early' }, EARLY]]) {
    const r = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: answer }) });
    assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, outcome: 'early', message: words });
    assert.doesNotMatch(r.body.message, /Nothing was sent|No clear answer/, 'the sentence alone');
  }
  // The page: the sentence goes into the result line as text; the button is free again; no second ask.
  const { RE_SCRIPT } = require('../src/routes/adminEngines')._reportEmailParts;
  const els = {}, posts = [], questions = [];
  const el = (id) => (els[id] = els[id] || { style: {}, textContent: '', disabled: false });
  const ctx = vm.createContext({
    getKey: () => 'the-team-key', JSON, document: { getElementById: el },
    confirm: (q) => { questions.push(q); return true; },
    fetch: async (url, o) => {
      if ((o && o.method) !== 'POST') return { ok: true, json: async () => ({ line: 'Weekly report email: a made-up line.', weekLabel: '7 Dec – 13 Dec 2026' }) };
      posts.push([url, o.body]);
      return { ok: false, status: 409, json: async () => ({ ok: false, outcome: 'early', message }) };
    },
  });
  new vm.Script(RE_SCRIPT).runInContext(ctx);
  ctx.loadReportEmailLine(); await settle();
  ctx.reportEmailSendNow(false); await settle();
  assert.equal(el('report-email-result').textContent, message);
  assert.equal(el('btn-report-email-now').disabled, false);
  assert.deepEqual(posts, [['/admin/report-email/send-now', '{"again":false}']], 'one ask — the refusal is not a question to confirm');
  assert.equal(questions.length, 1, 'only the page\'s own question before the press');
});

test('the refusal keeps nothing for the status line: what this app copy remembers of its last check is the same after a "Send now" before 08:00 — nothing is put where there was nothing, and a reason from Sunday night is not wiped', async () => {
  // Nothing remembered before the press: nothing after it.
  const a = watchAll(one({ now: Date.parse('2026-12-14T12:30:00Z') }));   // Monday 14 Dec, 07:30 in Toronto
  try {
    await modeOn(async () => {
      for (const again of [false, true]) assert.equal((await RE.sendNow({ again })).outcome, 'early');
      assert.deepEqual(a.all, []);
      assert.equal((await RE.status()).lastRun, null, 'the refusal is not kept as a "last check"');
    });
  } finally { a.done(); }
  // A "Send now" on Sunday night that failed is remembered; the presses on Monday before 08:00 leave that as it is.
  const w = watchAll(one({ now: Date.parse('2026-12-14T04:59:00Z'), leadError: Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }) }));   // Sunday 13 Dec, 23:59 in Toronto
  try {
    await modeOn(async () => {
      assert.deepEqual(await RE.sendNow(), { ok: false, outcome: 'failed', reason: 'the Lead Board could not be read' });
      const kept = { at: '2026-12-14T04:59:00.000Z', outcome: 'failed', reason: 'the Lead Board could not be read', week: '2026-11-30' };
      assert.deepEqual((await RE.status()).lastRun, kept);
      assert.match((await RE.status()).line, /last check here: the Lead Board could not be read\.$/);
      w.leadError = null; w.all.length = 0;
      for (const at of ['2026-12-14T05:00:00Z', '2026-12-14T12:30:00Z', '2026-12-14T12:59:59Z']) {   // Monday 00:00, 07:30, 07:59:59
        w.now = Date.parse(at);
        for (const again of [false, true]) assert.deepEqual(await RE.sendNow({ again }), earlyAnswer('7 Dec – 13 Dec 2026'), at);
        const r = await call(routes.sendNow, { staff: ADMIN, body: { again: true } });
        assert.equal(r.status, 409); assert.equal(r.body.outcome, 'early');
      }
      assert.deepEqual(w.all, [], 'not one call');
      assert.deepEqual((await RE.status()).lastRun, kept, 'the same memory: the time, the outcome, the reason and the week');
      // Monday's line is about another edition, so it does not say Sunday's reason (as before) …
      assert.doesNotMatch((await RE.status()).line, /last check here/);
      // … and with the clock put back to Sunday night the line reads as it did: the reason was not written over.
      w.now = Date.parse('2026-12-14T04:59:30Z');
      assert.match((await RE.status()).line, /last check here: the Lead Board could not be read\.$/);
    });
  } finally { w.done(); }
});

test('the refusal comes before "a send is already running": with a Sunday-night "Send now" still under way, a press on Monday before 08:00 gets the same sentence — and from 08:00 the "already running" answer is as before', async () => {
  const message = `${EARLY} That is the edition for 7 Dec – 13 Dec 2026.`;
  const w = one({ now: Date.parse('2026-12-14T04:59:00Z'), sendPlan: ['hang'] });   // Sunday 13 Dec, 23:59 in Toronto
  try {
    await modeOn(async () => {
      RE.sendNow();   // waiting on the mail service
      await settle();
      assert.equal(w.attempts, 1, 'Sunday\'s send is in flight');
      const text = w.text;
      assert.equal(w.file().weeks['2026-11-30'].result, '', 'its claim is open');
      watchAll(w);
      for (const at of ['2026-12-14T05:00:00Z', '2026-12-14T12:30:00Z', '2026-12-14T12:59:59Z']) {   // Monday 00:00, 07:30, 07:59:59
        w.now = Date.parse(at);
        for (const again of [false, true]) {
          assert.deepEqual(await RE.sendNow({ again }), earlyAnswer('7 Dec – 13 Dec 2026'), `${at}, again ${again}`);
          const r = await call(routes.sendNow, { staff: ADMIN, body: { again } });
          assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, outcome: 'early', message });
        }
        // The hourly check at the same minute stands aside as it always did — outside its hours it keeps nothing.
        assert.deepEqual(await RE.tick(), { ok: true, outcome: 'skipped', reason: 'a send is already running' });
      }
      assert.deepEqual(w.all, [], 'not one call by the refusals');
      assert.equal(w.text, text, 'the send-once file is the same text'); assert.equal(w.attempts, 1); assert.equal(w.sent.length, 0);
      assert.equal((await RE.status()).lastRun, null, 'nothing kept for the status line');
      // 08:00: the hour no longer refuses, so the answer is the one a run under way always got.
      w.now = Date.parse('2026-12-14T13:00:00Z');
      for (const again of [false, true]) assert.deepEqual(await RE.sendNow({ again }), { ok: false, outcome: 'skipped', reason: 'a send is already running' });
      assert.equal(w.attempts, 1); assert.equal(w.text, text);
    });
  } finally { w.done(); }
});

// A known edge, pinned (no behaviour change): the refusal looks at the clock alone, so its sentence is the same when
// the 08:00 check will not be able to send — no firm address on the list, or a send-once file in the wrong shape.
// The status line (its own read, as before) says the true state beside it; from 08:00 "Send now" says it too.
test('the refusal is the same sentence when the 08:00 check cannot send — no firm address, or a stopped send-once file: still nothing read; the status line says the true state, and from 08:00 so does "Send now"', async () => {
  const bad = JSON.stringify({ version: 2, weeks: {} });
  const cases = [
    [{}, { REPORT_EMAIL_TO: undefined }, /send list: no tdotimm\.com address — nothing will be sent \(setting REPORT_EMAIL_TO\) · the edition for 7 Dec – 13 Dec 2026 cannot go out until an address is on the list\.$/, 'skipped'],
    [{}, { REPORT_EMAIL_TO: 'zzmarker.friend@example.test' }, /send list: no tdotimm\.com address — nothing will be sent \(setting REPORT_EMAIL_TO\), 1 entry left out \(not a plain tdotimm\.com address\) · the edition for 7 Dec – 13 Dec 2026 cannot go out until an address is on the list\.$/, 'skipped'],
    [{ text: bad, ver: 3 }, {}, /STOPPED — .+\. Nothing is sent until the file is put right/, 'stopped'],
  ];
  for (const [start, envs, line, at8] of cases) {
    const w = watchAll(one({ now: Date.parse('2026-12-14T12:30:00Z'), ...start }));   // Monday 14 Dec, 07:30 in Toronto
    try {
      await modeOn(async () => {
        for (const again of [false, true]) assert.deepEqual(await RE.sendNow({ again }), earlyAnswer('7 Dec – 13 Dec 2026'));
        assert.deepEqual(w.all, [], 'not one call — not the file, not a log line about the list');
        assert.equal(w.text, start.text || null); assert.equal(w.writes.length, 0);
        const st = await RE.status();
        assert.match(st.line, line); assert.equal(st.lastRun, null);
        w.now = Date.parse('2026-12-14T13:00:00Z');
        const r = await RE.sendNow();
        assert.equal(r.ok, false); assert.equal(r.outcome, at8);
        assert.equal(w.sent.length, 0); assert.equal(w.text, start.text || null);
      }, envs);
    } finally { w.done(); }
  }
});

test('"Send now" names the week: in its answer, and in the question the page asks before the press', async () => {
  const w = one({ now: Date.parse('2026-12-14T13:00:00Z') });   // Monday 14 Dec, 08:00 in Toronto
  try {
    await modeOn(async () => {
      const st = await RE.status();
      assert.equal(st.weekLabel, '7 Dec – 13 Dec 2026', 'what the page puts in its question');
      const r = await RE.sendNow();
      assert.deepEqual(r, { ok: true, outcome: 'sent', to: 3, week: '7 Dec – 13 Dec 2026', reason: '' });
      assert.equal(w.sent[0].subject, 'TDOT weekly report — 7 Dec – 13 Dec 2026');
      assert.deepEqual(Object.keys(w.file().weeks), ['2026-12-07']);
      w.now = Date.parse('2026-12-14T14:00:00Z');   // 09:00: the hourly check leaves it
      const t = await RE.tick();
      assert.equal(t.outcome, 'left'); assert.match(t.reason, /already sent/);
      assert.equal(w.sent.length, 1);
    });
  } finally { w.done(); }
  // The address's answer says the week; with no week handed back, the older words.
  const named = await call(routes.sendNow, { staff: ADMIN, service: fakeService('on', { sendNow: { ok: true, outcome: 'sent', to: 3, week: '7 Dec – 13 Dec 2026', reason: '' } }) });
  assert.deepEqual(named.body, { ok: true, outcome: 'sent', message: 'The edition for 7 Dec – 13 Dec 2026 was sent to 3 addresses.' });
  // The page: the question before "Send now" carries the dates from the status answer.
  const { RE_SCRIPT } = require('../src/routes/adminEngines')._reportEmailParts;
  const els = {}, asked = [];
  let statusAnswer = { line: 'Weekly report email: a made-up line.', weekLabel: '7 Dec – 13 Dec 2026' };
  const ctx = vm.createContext({
    getKey: () => 'the-team-key', JSON, document: { getElementById: (id) => (els[id] = els[id] || { style: {}, textContent: '', disabled: false }) },
    confirm: (q) => { asked.push(q); return false; },
    fetch: async () => ({ ok: true, json: async () => statusAnswer }),
  });
  new vm.Script(RE_SCRIPT).runInContext(ctx);
  ctx.reportEmailSendNow(false);
  ctx.loadReportEmailLine(); await settle();
  ctx.reportEmailSendNow(false);
  // …and who it would go to: the count and the list of the mode, both from the status answer (never an address).
  for (const more of [{ mode: 'preview', to: 1 }, { mode: 'on', to: 3 }, { mode: 'on', to: 0 }]) {
    statusAnswer = { line: 'Weekly report email: a made-up line.', weekLabel: '7 Dec – 13 Dec 2026', ...more };
    ctx.loadReportEmailLine(); await settle();
    ctx.reportEmailSendNow(false);
  }
  assert.deepEqual(asked, [
    'Send the weekly report now to everyone on the list? It can be sent only once for each week.',
    'Send the weekly report for 7 Dec – 13 Dec 2026 now to everyone on the list? It can be sent only once for each week.',
    'Send the weekly report for 7 Dec – 13 Dec 2026 now to the 1 address on the preview list? It can be sent only once for each week.',
    'Send the weekly report for 7 Dec – 13 Dec 2026 now to the 3 addresses on the send list? It can be sent only once for each week.',
    'Send the weekly report for 7 Dec – 13 Dec 2026 now to the send list? It can be sent only once for each week.',
  ]);
});

test('"last check here" is shown only beside the week it is about: a failure at the 16:00 check is said that week, and is gone on the next Monday\'s line', async () => {
  const w = one({ now: Date.parse('2026-12-07T21:00:00Z'), leadError: Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }) });   // Monday 16:00 in Toronto
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).reason, 'the Lead Board could not be read');
      w.now = Date.parse('2026-12-07T22:00:00Z');   // 17:00: the hours are over
      assert.deepEqual(await RE.tick(), { ok: true, outcome: 'outside' });
      assert.match((await RE.status()).line, /the edition for 30 Nov – 6 Dec 2026 was NOT sent: it did not go out on Monday between 8:00 am and 5:00 pm \(Toronto\)\. A named admin can press Send now; the next edition goes out next Monday · last check here: the Lead Board could not be read\.$/);
      w.now = Date.parse('2026-12-13T20:00:00Z');   // Sunday: still the same week's line
      assert.match((await RE.status()).line, /last check here: the Lead Board could not be read\.$/);
      w.now = Date.parse('2026-12-14T05:30:00Z');   // the next Monday, 00:30 in Toronto: another edition
      const line = (await RE.status()).line;
      assert.match(line, /the edition for 7 Dec – 13 Dec 2026 goes out today from 8:00 am \(Toronto\)\.$/);
      assert.doesNotMatch(line, /last check here/);
    });
  } finally { w.done(); }
  const base = { mode: 'on', setting: 'REPORT_EMAIL_TO', to: 5, dropped: 0, week: '2026-12-07', weekLabel: '7 Dec – 13 Dec 2026', window: 'before', state: 'none' };
  assert.doesNotMatch(RE.statusLine({ ...base, lastRun: { outcome: 'failed', reason: 'the Lead Board could not be read', week: '2026-11-30' } }), /last check here/);
  assert.match(RE.statusLine({ ...base, lastRun: { outcome: 'failed', reason: 'the Lead Board could not be read', week: '2026-12-07' } }), /· last check here: the Lead Board could not be read\.$/);
});

test('the whole check (not only the hour test) on the Mondays after the two clock changes: sent at 08:00 Toronto with that week\'s key, nothing read an hour earlier', async () => {
  for (const [at, key, label] of [['2026-03-09T12:00:00Z', '2026-03-02', '2 Mar – 8 Mar 2026'], ['2026-11-02T13:00:00Z', '2026-10-26', '26 Oct – 1 Nov 2026']]) {
    const w = one({ now: Date.parse(at) - HOUR });
    try {
      await modeOn(async () => {
        assert.deepEqual(await RE.tick(), { ok: true, outcome: 'outside' }, `${at} minus one hour is 07:00`);
        assert.deepEqual(w.touched, []);
        w.now = Date.parse(at);
        const r = await RE.tick();
        assert.equal(r.outcome, 'sent'); assert.equal(r.week, label);
        assert.deepEqual(Object.keys(w.file().weeks), [key]);
        assert.equal(w.sent[0].subject, `TDOT weekly report — ${label}`);
        w.now = Date.parse(at) + HOUR;
        assert.equal((await RE.tick()).outcome, 'left'); assert.equal(w.sent.length, 1);
      });
    } finally { w.done(); }
  }
});

test('a Lead Board copy stamped up to a minute before the ask is this edition\'s read (it joined one just begun); older is not', async () => {
  const w = one({ leadAt: MON_8 - 30 * 1000 });
  try { await modeOn(async () => { assert.equal((await RE.tick()).outcome, 'sent'); }); } finally { w.done(); }
});

test('"Booked for the week now starting" on a Monday; on any other day ("Send now", a test, the preview) it is "Booked for this week"', () => {
  const mon = RE.figures(BOARD, MON_8, DEPS);
  assert.equal(mon.weekStarting, true);
  const monText = RE.buildEmail(mon, { asOf: MON_8 }).text;
  assert.ok(monText.includes('- Booked for the week now starting (7 Dec – 13 Dec 2026): 3\n'));
  assert.ok(monText.includes('- Booked for the week now starting: the same “Booked”, for 7 Dec – 13 Dec 2026, as the board stood when it was read.\n'));
  const WED = Date.parse('2026-12-09T19:30:00Z');
  const wed = RE.figures(BOARD, WED, DEPS);
  assert.equal(wed.weekStarting, false); assert.equal(wed.key, '2026-11-30');
  const m = RE.buildEmail(wed, { asOf: WED });
  assert.ok(m.text.includes(`- Booked for this week (7 Dec – 13 Dec 2026): ${wed.bookedNext}\n`));
  assert.ok(m.text.includes('- Booked for this week: the same “Booked”, for 7 Dec – 13 Dec 2026, as the board stood when it was read.\n'));
  for (const part of [m.text, m.html]) assert.doesNotMatch(part, /now starting/);
  assert.equal(RE.figures(BOARD, Date.parse('2026-12-07T04:30:00Z'), DEPS).weekStarting, false, 'Sunday 23:30 in Toronto is not Monday yet');
});

test('a mistyped firm address (a stray dot) is left out and counted like an outside one — the rest still get the email', async () => {
  assert.deepEqual(RE.recipients('on', { REPORT_EMAIL_TO: 'owner@tdotimm.com, manager.@tdotimm.com, front..desk@tdotimm.com' }), { to: ['owner@tdotimm.com'], dropped: 2, setting: 'REPORT_EMAIL_TO' });
  const w = one();
  try {
    await modeOn(async () => {
      const r = await RE.tick();
      assert.equal(r.outcome, 'sent'); assert.equal(r.to, 2);
      assert.deepEqual(w.sent[0].to, ['owner@tdotimm.com', 'front.desk@tdotimm.com']);
      assert.deepEqual(w.warns, ['[ReportEmail] 1 entry on REPORT_EMAIL_TO left out: not a firm address']);
    }, { REPORT_EMAIL_TO: 'owner@tdotimm.com, manager.@tdotimm.com, front.desk@tdotimm.com' });
  } finally { w.done(); }
});

test('the source counts always add up to New leads — also when a label typed in Monday is a word JavaScript objects already have', () => {
  const rows = [...many(12, () => lead('2026-12-01', 'Website')), lead('2026-12-02', 'constructor'), lead('2026-12-02', '__proto__'), lead('2026-12-02', 'toString'), lead('2026-12-02', 'hasOwnProperty')];
  const F = RE.figures(rows, MON_8, DEPS);
  assert.equal(F.leads, 16);
  assert.deepEqual(F.sources, [{ label: 'Website', count: 12 }]);
  assert.equal(F.sourcesOther, 4);
  assert.equal(F.sources.reduce((n, x) => n + x.count, 0) + F.sourcesRest + F.sourcesOther, F.leads);
  assert.ok(RE.buildEmail(F, { asOf: MON_8 }).text.includes('- By source: Website 12 · “Other”, an old label or no source 4\n'));
});

test('a notes copy whose last full read was cut short: the expired count is printed with that said beside it — never as if the copy were whole', () => {
  const cut = RE.figures(BOARD, MON_8, { ...DEPS, notesState: () => ({ at: MON_8 - 4 * MIN, needsFull: false, capped: true }) });
  assert.equal(cut.expired, 2); assert.equal(cut.expiredCutShort, true);
  assert.ok(RE.buildEmail(cut, { asOf: MON_8 }).text.includes('- Invites expired, no booking and no outcome: 2 records (the notes copy was cut short this time, so the count may be off)\n'));
  const whole = RE.figures(BOARD, MON_8, DEPS);
  assert.equal(whole.expiredCutShort, false);
  assert.ok(RE.buildEmail(whole, { asOf: MON_8 }).text.includes('- Invites expired, no booking and no outcome: 2 records\n'));
  assert.equal(RE.figures(BOARD, MON_8, { ...DEPS, notesState: () => ({ at: 0, capped: true }) }).expiredCutShort, false, 'not counted at all: nothing to add');
  assert.match(read('src/services/leadStatusService.js'), /const copyState = \(\) => \(\{ at: _at, needsFull: _at > 0 && _fullAt === 0, capped: _fullCapped \}\);/, 'the notes copy still says when it was cut short');
});

// ─── One consultant only: the count, never the percentage (Faran 2026-12-07) ─
// When the consultations of the week's base that NAME a consultant all name the same one, "X of N (P%)" would be
// that one person's own rate (or read as it). The count stays, the percentage goes, a plain reason is said — and
// no name, anywhere. Rows that name nobody change nothing beside one name (the owner's answer A, 2026-12-07);
// two or more different names, or no name at all, keep the percentage.

const SOLO = 'Qqsolo Advisor', PAIR = 'Xxpair Helper';   // two made-up names that are not on the routing list
const SOLO_RE = [/qqsolo/i, /xxpair/i];
const SIGNED = { outcome: 'Retain', retainerSent: '2026-12-03', retainerSigned: '2026-12-04' };
/** A week (30 Nov – 6 Dec) of consultations whose time has passed: one per name handed in; the first `signed` are signed. */
const weekOf = (names, signed = 0) => names.map((who, i) => consult(`2026-12-0${1 + (i % 4)}`, { assignedConsultant: who, ...(i < signed ? SIGNED : {}) }));
// The numbers' line only: the small print has its own "Signed so far:" bullet (one rule per bullet since 2026-12-07).
const signedLineOf = (rows, now = MON_8) => RE.buildEmail(RE.figures(rows, now, DEPS), { asOf: now }).text.split('How each number is counted')[0].split('\n').find((x) => x.startsWith('- Signed so far'));
const ONE_REASON = '(no percentage this week: the consultations were with one consultant)';
const askOne = (rows, more = {}) => kpi.computeKpis(rows, '', { now: MON_8, from: '2026-11-30', to: '2026-12-06', outcomes: true, oneConsultant: true, ...more });

test('one consultant only: a week of 6 all with one name → the count, NO percentage, the plain reason — and the name nowhere', () => withEnvs({ RENDER_URL: HOST }, () => {
  for (const who of [SOLO, RCIC, RCIC_2]) {
    const rows = weekOf(many(6, () => who), 3);
    const F = RE.figures(rows, MON_8, DEPS);
    assert.equal(F.timePassed, 6); assert.equal(F.signedSoFar, 3);
    assert.equal(F.oneConsultant, true); assert.equal(F.signedRate, null, 'the rate is not even worked out');
    const m = RE.buildEmail(F, { asOf: MON_8 });
    assert.ok(m.text.split('\n').includes(`- Signed so far: 3 of 6 ${ONE_REASON}`), who === SOLO ? 'a name off the routing list' : 'one of the two consultants');
    assert.ok(m.html.includes(`<li style="margin:0 0 4px">Signed so far: <b>3 of 6</b> ${ONE_REASON}</li>`));
    assert.doesNotMatch(m.text, /%/, 'no percentage anywhere in the email');
    assert.doesNotMatch(m.html.replace(/<[^>]+>/g, ' '), /%/);
    for (const [part, what] of [[m.subject, 'subject'], [m.text, 'text'], [m.html, 'html'], [JSON.stringify(F), 'the figures'], [JSON.stringify(RE.totalsOf(F)), 'the totals']]) {
      assertClean(part, what);
      for (const re of SOLO_RE) assert.doesNotMatch(part, re, `${what}: ${re}`);
    }
    // Only a yes/no is kept — and nothing new goes into the send-once file's totals.
    assert.deepEqual(Object.keys(F).filter((k) => /consultant/i.test(k)), ['oneConsultant']);
    assert.deepEqual(Object.keys(RE.totalsOf(F)), ['leads', 'booked', 'timePassed', 'outcomeRecorded', 'signedSoFar', 'bookedNext', 'sent', 'signed', 'paid', 'fees', 'flatEstimate', 'waiting', 'followUpsDue', 'expired']);
  }
  // Exactly 5 (the smallest base that would have had a percentage) is ruled the same; none signed is still a count.
  assert.equal(signedLineOf(weekOf(many(5, () => SOLO), 2)), `- Signed so far: 2 of 5 ${ONE_REASON}`);
  assert.equal(signedLineOf(weekOf(many(7, () => SOLO), 0)), `- Signed so far: 0 of 7 ${ONE_REASON}`);
  // Even numbers handed in with a rate are never printed with it.
  const forced = RE.buildEmail({ ...RE.figures(weekOf(many(6, () => SOLO), 3), MON_8, DEPS), signedRate: 50 }, { asOf: MON_8 }).text;
  assert.ok(forced.includes(`- Signed so far: 3 of 6 ${ONE_REASON}\n`)); assert.doesNotMatch(forced, /%/);
}));

test('one consultant only: two names, or nobody named at all → the percentage as before', () => {
  // Two names (the two consultants; a consultant and someone else).
  assert.equal(signedLineOf(weekOf([RCIC, RCIC, RCIC, RCIC, RCIC, RCIC_2], 3)), '- Signed so far: 3 of 6 (50%)');
  assert.equal(signedLineOf(weekOf([RCIC, SOLO, RCIC, RCIC, RCIC, RCIC], 2)), '- Signed so far: 2 of 6 (33.3%)');
  // Nobody assigned at all: that is nobody's rate.
  for (const blank of ['', '   ', null, undefined]) {
    const rows = weekOf(many(6, () => blank), 3);
    assert.equal(RE.figures(rows, MON_8, DEPS).oneConsultant, false, JSON.stringify(blank));
    assert.equal(signedLineOf(rows), '- Signed so far: 3 of 6 (50%)');
  }
  // Two names beside blanks: still two people, the blanks change nothing.
  for (const blank of ['', null, kpi.CONSULTANT_BLANK, '-']) {
    const rows = weekOf([SOLO, blank, PAIR, blank, SOLO, blank], 3);
    assert.equal(askOne(rows).oneConsultant, false, JSON.stringify(blank));
    assert.equal(signedLineOf(rows), '- Signed so far: 3 of 6 (50%)', JSON.stringify(blank));
  }
  assert.equal(signedLineOf(weekOf([RCIC, '', '', '', '', RCIC_2], 1)), '- Signed so far: 1 of 6 (16.7%)');
  // The usual board (the two consultants) reads as it always did.
  assert.equal(RE.figures(BOARD, MON_8, DEPS).oneConsultant, false);
  assert.equal(signedLineOf(BOARD), '- Signed so far: 2 of 6 (33.3%)');
});

// The owner's answer A (2026-12-07): the rows that NAME a consultant all name the same one → no percentage, also
// when other rows of the base name nobody. (Before: one name beside a blank printed the percentage.)
test('one consultant only: one name beside rows with nobody → NO percentage, the same plain reason — 5 + 1 blank, 1 + 5 blank, "Unassigned" typed by hand', () => {
  // Every kind of blank 818105a knows: an empty cell, spaces, nothing at all, the page's own word typed by hand, a dash.
  for (const blank of ['', '   ', null, undefined, kpi.CONSULTANT_BLANK, ' unassigned ', 'UNASSIGNED', 'Unassigned.', '(unassigned)', '-', '—', '?', '...', '\u200b']) {
    // 5 with one consultant + 1 with nobody.
    const five = weekOf([SOLO, SOLO, SOLO, SOLO, SOLO, blank], 3);
    assert.equal(askOne(five).oneConsultant, true, `5 + 1: ${JSON.stringify(blank)}`);
    assert.equal(askOne(five).outcomes.base, 6);
    assert.equal(signedLineOf(five), `- Signed so far: 3 of 6 ${ONE_REASON}`, `5 + 1: ${JSON.stringify(blank)}`);
    // 1 with a consultant + 5 with nobody — wherever the one named row sits.
    for (const at of [0, 3, 5]) {
      const one = weekOf(many(6, (i) => (i === at ? SOLO : blank)), 3);
      assert.equal(askOne(one).oneConsultant, true, `1 + 5: ${JSON.stringify(blank)} at ${at}`);
      assert.equal(signedLineOf(one), `- Signed so far: 3 of 6 ${ONE_REASON}`, `1 + 5: ${JSON.stringify(blank)} at ${at}`);
    }
  }
  // One of the two consultants beside a blank is ruled the same as any other name.
  assert.equal(signedLineOf(weekOf([null, RCIC, RCIC, RCIC, RCIC, RCIC], 1)), `- Signed so far: 1 of 6 ${ONE_REASON}`);
  assert.equal(signedLineOf(weekOf(['', '', RCIC_2, '', kpi.CONSULTANT_BLANK, ''], 2)), `- Signed so far: 2 of 6 ${ONE_REASON}`);
  // The same name typed two ways beside blanks is still one name.
  assert.equal(signedLineOf(weekOf([SOLO, 'qqsolo advisor.', '', 'Unassigned', '-', null], 3)), `- Signed so far: 3 of 6 ${ONE_REASON}`);
  // The figures hold a yes/no and no rate; the email has no percentage and no name, and the footer's sentence fits both cases.
  const F = RE.figures(weekOf([SOLO, '', '', '', '', ''], 3), MON_8, DEPS), m = RE.buildEmail(F, { asOf: MON_8 });
  assert.equal(F.oneConsultant, true); assert.equal(F.signedRate, null, 'the rate is not even worked out');
  assert.ok(m.html.includes(`<li style="margin:0 0 4px">Signed so far: <b>3 of 6</b> ${ONE_REASON}</li>`));
  assert.doesNotMatch(m.text, /%/); assert.doesNotMatch(m.html.replace(/<[^>]+>/g, ' '), /%/);
  assert.doesNotMatch(m.text, /every consultation/, '"every consultation was with one consultant" would be untrue beside a blank');
  for (const part of [m.subject, m.text, m.html, JSON.stringify(F), JSON.stringify(RE.totalsOf(F))]) for (const re of SOLO_RE) assert.doesNotMatch(part, re);
  // The base is what counts for "fewer than 5", blanks included: 4 named + 1 blank = 5 → the one-consultant reason;
  // 3 named + 1 blank = 4 → the older rule, said first.
  assert.equal(signedLineOf(weekOf([SOLO, SOLO, SOLO, SOLO, ''], 2)), `- Signed so far: 2 of 5 ${ONE_REASON}`);
  assert.equal(signedLineOf(weekOf([SOLO, SOLO, SOLO, ''], 2)), '- Signed so far: 2 of 4 (no percentage on fewer than 5)');
  assert.equal(signedLineOf(weekOf([SOLO, '', '', ''], 1)), '- Signed so far: 1 of 4 (no percentage on fewer than 5)');
  // A second name brings the percentage back, blanks or not.
  assert.equal(signedLineOf(weekOf([SOLO, SOLO, SOLO, SOLO, PAIR, ''], 3)), '- Signed so far: 3 of 6 (50%)');
});

test('one consultant only: the same name typed with other capitals or spacing is ONE name; two different names that both fall under "Others" are TWO', () => {
  const typed = ['Qqsolo Advisor', 'qqsolo advisor', '  QQSOLO ADVISOR ', 'Qqsolo  Advisor', 'Qqsolo\tAdvisor', 'qQSOLO aDVISOR '];
  const same = weekOf(typed, 3);
  assert.equal(askOne(same).oneConsultant, true);
  assert.equal(signedLineOf(same), `- Signed so far: 3 of 6 ${ONE_REASON}`);
  const rcicTyped = weekOf([RCIC, RCIC.toUpperCase(), ` ${RCIC.toLowerCase()} `, RCIC, RCIC, RCIC], 1);
  assert.equal(signedLineOf(rcicTyped), `- Signed so far: 1 of 6 ${ONE_REASON}`, 'a consultant\'s name typed another way is still that consultant');
  // Two names off the routing list: the table folds both into "Others" — the yes/no does not go by that label.
  const two = weekOf([SOLO, SOLO, SOLO, PAIR, PAIR, PAIR], 3);
  const K = askOne(two, { consultants: true });
  assert.deepEqual(K.consultants.rows.map((r) => [r.name, r.timePassed]), [[kpi.CONSULTANT_OTHERS, 6]], 'one row in the table…');
  assert.equal(K.oneConsultant, false, '…but two people');
  assert.equal(signedLineOf(two), '- Signed so far: 3 of 6 (50%)');
  // Nor is a name that only starts the same the same name.
  assert.equal(signedLineOf(weekOf([SOLO, SOLO, SOLO, SOLO, SOLO, `${SOLO} Jr`], 3)), '- Signed so far: 3 of 6 (50%)');
});

test('one consultant only: a base under 5 keeps "no percentage on fewer than 5"; no consultation at all is said in one line, and a base of 0 keeps the bare count', () => {
  assert.equal(signedLineOf(weekOf(many(4, () => SOLO), 1)), '- Signed so far: 1 of 4 (no percentage on fewer than 5)');
  assert.equal(signedLineOf(weekOf([RCIC, RCIC_2, RCIC, RCIC_2], 1)), '- Signed so far: 1 of 4 (no percentage on fewer than 5)');
  assert.equal(signedLineOf(weekOf([SOLO], 1)), '- Signed so far: 1 of 1 (no percentage on fewer than 5)');
  // A week with no consultation at all: one plain line stands for the four (see the test of that line below) — no
  // "Signed so far" line, no percentage, no reason.
  const none = RE.buildEmail(RE.figures([lead('2026-12-01', 'Website')], MON_8, DEPS), { asOf: MON_8 });
  assert.equal(signedLineOf([lead('2026-12-01', 'Website')]), undefined);
  assert.ok(none.text.includes('- No consultations counted here had their day in the week of 30 Nov – 6 Dec 2026.\n'));
  assert.doesNotMatch(none.text, /%|no percentage (this week|on fewer)/);
  // Booked but none with its time passed yet (numbers handed in): the bare count, nothing beside it.
  const ahead = RE.buildEmail({ ...RE.figures(weekOf([SOLO, PAIR], 0), MON_8, DEPS), timePassed: 0, outcomeRecorded: 0, signedSoFar: 0, signedRate: null, oneConsultant: false }, { asOf: MON_8 });
  assert.ok(ahead.text.split('\n').includes('- Signed so far: 0 of 0'));
  assert.ok(ahead.html.includes('<li style="margin:0 0 4px">Signed so far: <b>0 of 0</b></li>'));
  assert.equal(askOne([lead('2026-12-01', 'Website')]).oneConsultant, false, 'nobody at all is not "one consultant"');
});

test('one consultant only: it goes by the outcome bar\'s own base — a test record, another week\'s booking or a held time with another name does not count', () => {
  const solo = weekOf(many(6, () => SOLO), 3);
  const outside = [
    consult('2026-12-02', { assignedConsultant: PAIR, fullName: 'Test Client Zzmarker', name: 'Test Client Zzmarker' }),            // the office's own test record
    consult('2026-12-09', { assignedConsultant: PAIR }),                                                                              // next week, still ahead
    consult('2026-11-24', { assignedConsultant: PAIR }),                                                                              // the week before
    consult('2026-12-03', { assignedConsultant: PAIR, bookingStatus: 'Slot Held', slotHeldUntil: iso(MON_8 + HOUR), consultationHeld: '' }),   // a time only held
  ];
  const K = askOne([...solo, ...outside]);
  assert.equal(K.outcomes.base, 6); assert.equal(K.oneConsultant, true);
  assert.equal(signedLineOf([...solo, ...outside]), `- Signed so far: 3 of 6 ${ONE_REASON}`);
  // A real seventh consultation of the week with someone else: the percentage is back.
  assert.equal(signedLineOf([...solo, consult('2026-12-04', { assignedConsultant: PAIR })]), '- Signed so far: 3 of 7 (42.9%)');
  // The other way round: the base names nobody, and the only name of the week sits on rows the bar leaves out —
  // that is still "nobody named": the percentage stays.
  const nobody = weekOf(many(6, () => ''), 3);
  const named = outside.map((l) => ({ ...l, assignedConsultant: SOLO }));
  named.push(consult('2026-12-02', { assignedConsultant: SOLO, directConsult: 'Existing client' }));
  assert.equal(askOne([...nobody, ...named]).outcomes.base, 6); assert.equal(askOne([...nobody, ...named]).oneConsultant, false);
  assert.equal(signedLineOf([...nobody, ...named]), '- Signed so far: 3 of 6 (50%)');
});

// Review 2026-12-07 (second round): two kinds of row the bar leaves out, each with ANOTHER name (or none) on it.
test('one consultant only: a consultation about an existing client\'s current file, or a booking of the week whose time has not come, is not in the base — its name (or its blank) decides nothing', () => {
  const solo = weekOf(many(6, () => SOLO), 3);
  // "Existing client" direct consultations: left out of the bar (said beside it), so left out of the yes/no too.
  for (const who of [PAIR, RCIC, '', null]) {
    const rows = [...solo, consult('2026-12-02', { assignedConsultant: who, directConsult: 'Existing client' })];
    const K = askOne(rows);
    assert.equal(K.outcomes.base, 6, JSON.stringify(who)); assert.equal(K.outcomes.existingClient, 1);
    assert.equal(K.oneConsultant, true, `an existing client's consultation with ${JSON.stringify(who)} decides nothing`);
    assert.equal(signedLineOf(rows), `- Signed so far: 3 of 6 ${ONE_REASON}`);
  }
  // The same row as an ordinary consultation IS in the base: the percentage is back (so the rows above are a real test).
  assert.equal(askOne([...solo, consult('2026-12-02', { assignedConsultant: PAIR, directConsult: 'New' })]).oneConsultant, false);
  // Asked on the Saturday of that week: Sunday's booking is in the table's "booked" but its time has not come — not in the base.
  const SAT = Date.parse('2026-12-05T17:00:00Z');
  for (const who of [PAIR, '']) {
    const K = askOne([...solo, consult('2026-12-06', { assignedConsultant: who })], { now: SAT, consultants: true });
    assert.equal(K.consultants.totals.booked, 7); assert.equal(K.outcomes.base, 6);
    assert.equal(K.oneConsultant, true, `a booking still ahead with ${JSON.stringify(who)} decides nothing`);
  }
  // Once its time has passed (the Monday after) it counts.
  assert.equal(askOne([...solo, consult('2026-12-06', { assignedConsultant: PAIR })]).oneConsultant, false);
});

// Review 2026-12-07 (second round): Assigned Consultant is a typed text cell. A name that reads the same must count as the same.
test('one consultant only: the same name typed with a full stop, a comma, a hyphen, an accent or a character that cannot be seen is ONE name — a shorter or longer name is still another name', () => {
  const sameAs = (other) => weekOf([SOLO, SOLO, SOLO, SOLO, SOLO, other], 3);
  const typed = {
    'a full stop at the end': 'Qqsolo Advisor.', 'a comma': 'Qqsolo, Advisor', 'a hyphen for the space': 'Qqsolo-Advisor', 'brackets': '(Qqsolo Advisor)',
    'a zero-width space at the end': 'Qqsolo Advisor​', 'a zero-width space inside': 'Qqs​olo Advisor', 'a byte-order mark in front': '﻿Qqsolo Advisor',
    'a soft hyphen inside': 'Qqso­lo Advisor', 'a non-breaking space': 'Qqsolo Advisor', 'an accent': 'Qqsólo Advisor', 'an accent typed as two characters': 'Qqsólo Advisor',
    'full-width letters': 'Ｑｑｓｏｌｏ Advisor',
  };
  for (const [what, other] of Object.entries(typed)) {
    assert.equal(askOne(sameAs(other)).oneConsultant, true, what);
    assert.equal(signedLineOf(sameAs(other)), `- Signed so far: 3 of 6 ${ONE_REASON}`, what);
  }
  const accented = weekOf(['Zoë Bb', 'Zoe Bb', 'ZOË BB', 'Zoë Bb', 'zoe bb.', 'Zoë  Bb'], 2);
  assert.equal(signedLineOf(accented), `- Signed so far: 2 of 6 ${ONE_REASON}`);
  // Who is meant is never guessed: a first name alone, an initial, or one more word is another name — the percentage stays.
  for (const other of ['Qqsolo', 'Q. Advisor', 'Qqsolo Advisor Jr', 'Qqsolo Advisor 2', 'Qqsola Advisor']) {
    assert.equal(askOne(sameAs(other)).oneConsultant, false, other);
    assert.equal(signedLineOf(sameAs(other)), '- Signed so far: 3 of 6 (50%)', other);
  }
  // Still a yes/no and nothing else: no name, and no made-comparable form of one, in the figures or the email.
  const F = RE.figures(sameAs('Qqsolo Advisor.'), MON_8, DEPS), m = RE.buildEmail(F, { asOf: MON_8 });
  for (const part of [JSON.stringify(F), JSON.stringify(RE.totalsOf(F)), m.subject, m.text, m.html]) {
    for (const re of [...SOLO_RE, /qqsoloadvisor/i]) assert.doesNotMatch(part, re);
  }
  assert.equal(askOne(sameAs('Qqsolo Advisor.')).oneConsultant, true, 'a plain yes');
  assert.doesNotMatch(JSON.stringify(askOne(sameAs('Qqsolo Advisor.'))), /qqsoloadvisor/i, 'the made-comparable form is in no answer');
  assert.ok(!('consultantNameKey' in kpi), 'and nothing outside kpiService can ask for it');
});

test('one consultant only: a cell that names nobody — the page\'s own word "Unassigned" typed by hand, a dash, a question mark — is a blank, not a consultant', () => {
  for (const nobody of [kpi.CONSULTANT_BLANK, ' unassigned ', 'UNASSIGNED', 'Unassigned.', '(unassigned)', '-', '—', '?', '...', '​']) {
    const rows = weekOf(many(6, () => nobody), 3);
    assert.equal(askOne(rows).oneConsultant, false, JSON.stringify(nobody));
    assert.equal(signedLineOf(rows), '- Signed so far: 3 of 6 (50%)', `${JSON.stringify(nobody)}: nobody's rate — the percentage stays, and the "one consultant" reason is not said`);
    // Beside one real name it is a blank, as an empty cell is: no second name, so it is still one consultant's week.
    assert.equal(askOne(weekOf([SOLO, SOLO, SOLO, SOLO, SOLO, nobody], 3)).oneConsultant, true, JSON.stringify(nobody));
    // …and it is not a name of its own: beside two real names there are two, not three and not one.
    assert.equal(askOne(weekOf([SOLO, SOLO, PAIR, PAIR, nobody, nobody], 3)).oneConsultant, false, JSON.stringify(nobody));
  }
  // A real name that only contains the word is a name.
  assert.equal(askOne(weekOf(many(6, () => 'Unassigned Qqsolo'), 3)).oneConsultant, true);
});

// A known edge, kept on purpose (owner, 2026-12-07: a blank keeps its meaning — empty, "Unassigned" typed by hand,
// punctuation alone). Any other word typed in the cell is read as a name, because the app cannot tell a placeholder
// from a person. So 5 with one consultant + 1 whose cell says "N/A" is two names and the percentage is printed.
// The app itself never writes such a word (it writes a consultant's name or nothing); only hand typing in Monday can.
// This test is here so that a change to that rule is a decision, not an accident.
test('one consultant only: a placeholder WORD typed in the cell ("N/A", "TBD", "None") is not a blank — it is read as a name, so beside one consultant the percentage stays', () => {
  for (const word of ['N/A', 'n/a', 'TBD', 'None', 'Not assigned', 'null']) {
    const rows = weekOf([SOLO, SOLO, SOLO, SOLO, SOLO, word], 3);
    assert.equal(askOne(rows).oneConsultant, false, JSON.stringify(word));
    assert.equal(signedLineOf(rows), '- Signed so far: 3 of 6 (50%)', JSON.stringify(word));
    // On every row it is "one name", like any other single word: no percentage.
    assert.equal(askOne(weekOf(many(6, () => word), 3)).oneConsultant, true, JSON.stringify(word));
  }
});

test('one consultant only: computeKpis says a plain yes/no, only when asked with the outcome bar — otherwise the same keys and numbers as before; no page and no /api answer asks', () => {
  const solo = weekOf(many(6, () => SOLO), 3);
  for (const rows of [solo, BOARD]) {
    for (const [month, opts] of [['2026-12', { outcomes: true }], ['', { outcomes: true, from: '2026-11-30', to: '2026-12-06' }], ['2026-12', { outcomes: true, breakdowns: true, checks: true, consultants: true, feeNotes: true }]]) {
      const off = kpi.computeKpis(rows, month, { now: MON_8, ...opts });
      assert.ok(!('oneConsultant' in off));
      for (const v of [false, 'true', 1, 'on', null, undefined, {}]) assert.ok(!('oneConsultant' in kpi.computeKpis(rows, month, { now: MON_8, ...opts, oneConsultant: v })), `oneConsultant: ${String(v)} is not a yes`);
      const { oneConsultant, ...rest } = kpi.computeKpis(rows, month, { now: MON_8, ...opts, oneConsultant: true });
      assert.deepEqual(rest, off, 'every other figure is the same');
      assert.equal(oneConsultant, rows === solo, 'a yes or a no — no name, no count');
    }
    // Without the outcome bar there is no base to speak of: no key at all.
    for (const opts of [{}, { consultants: true }, { checks: true, breakdowns: true }]) assert.ok(!('oneConsultant' in kpi.computeKpis(rows, '2026-12', { now: MON_8, ...opts, oneConsultant: true })));
    assert.equal(typeof askOne(rows).oneConsultant, 'boolean', 'the new key is a yes/no — it holds no name');
  }
  assert.ok(!('oneConsultant' in kpi.computeTrend(solo, { now: MON_8 })), 'the charts are not touched');
  // Pure: frozen records, the same answer twice.
  const frozen = Object.freeze(solo.map((l) => Object.freeze({ ...l })));
  const before = JSON.stringify(frozen);
  assert.deepEqual(askOne(frozen), askOne(frozen)); assert.equal(JSON.stringify(frozen), before);
  // Only the weekly email asks: not the page, not /api/kpis, not the per-consultant table's route, not getKpis.
  for (const f of ['src/routes/kpiRoutes.js', 'src/routes/adminDashboard.js', 'src/routes/reportConsultantsRoutes.js', 'src/routes/reportConsultantsUi.js', 'src/routes/reportOutcomesUi.js']) assert.doesNotMatch(read(f), /oneConsultant/, f);
  assert.doesNotMatch(read('src/services/kpiService.js').split('async function getKpis')[1], /oneConsultant/, 'getKpis never passes it on');
  // And the email reads the yes/no alone — never a row of the per-consultant table, never a name off a record.
  assert.doesNotMatch(read('src/services/reportEmailService.js'), /consultants\.rows|assignedConsultant|byConsultant/);
});

test('one consultant only: the same rule in EVERY mode — the Monday edition, preview mode, "Send now", "Send test to me" and the on-screen preview — and no name in the email, the log, the file or the status line', async () => {
  const solo = [...NEW_LEADS, ...weekOf(many(6, () => SOLO), 3), ...NEXT_WEEK, ...TEST_ROWS, ...EXPIRED];
  const li = `<li style="margin:0 0 4px">Signed so far: <b>3 of 6</b> ${ONE_REASON}</li>`;
  const clean = (part, what) => { assertClean(part, what); for (const re of SOLO_RE) assert.doesNotMatch(String(part), re, `${what}: ${re}`); };
  const noRate = (html, what) => { assert.ok(html.includes(li), `${what}: the count with the reason`); assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), /%/, `${what}: no percentage`); clean(html, what); };
  const fileIsClean = async (w, what) => {
    clean(w.text, `${what}: the send-once file`); clean(said(w), `${what}: the log`);
    assert.doesNotMatch(w.text, /oneConsultant|signedRate|%/, `${what}: the file keeps the counts alone`);
    const totals = w.file().weeks['2026-11-30'].totals;
    assert.equal(totals.signedSoFar, 3); assert.equal(totals.timePassed, 6);
    assert.deepEqual(Object.values(totals).filter((v) => v !== null && typeof v !== 'number'), []);
    const st = await RE.status();
    clean(JSON.stringify(st), `${what}: the status answer`); assert.doesNotMatch(JSON.stringify(st), /%/);
  };

  // The Monday edition, switched on.
  let w = one({ leads: solo });
  try {
    await modeOn(async () => {
      assert.equal((await RE.tick()).outcome, 'sent');
      assert.equal(w.sent[0].subject, 'TDOT weekly report — 30 Nov – 6 Dec 2026'); clean(w.sent[0].subject, 'on: subject');
      noRate(w.sent[0].html, 'on');
      await fileIsClean(w, 'on');
      // The on-screen preview of the same board, as text and as the page a named admin opens.
      const p = RE.preview();
      assert.ok(p.text.includes(`- Signed so far: 3 of 6 ${ONE_REASON}\n`)); assert.doesNotMatch(p.text, /%/);
      noRate(p.html, 'the on-screen preview'); clean(p.subject, 'the on-screen preview: subject'); clean(p.text, 'the on-screen preview: text');
      const page = await call(routes.preview, { staff: ADMIN });
      assert.equal(page.status, 200);
      assert.ok(page.body.includes(`Signed so far: <b>3 of 6</b> ${ONE_REASON}`)); clean(page.body, 'the preview page');
      // What a reader sees (and the page's own style block): the email's wrapper table says width:100% inside a tag,
      // which is a width, not a rate — so the tags are taken out first, as for the email's HTML above.
      assert.doesNotMatch(page.body.replace(/<[^>]+>/g, ' '), /\d\s*%/, 'no percentage on the page');
      assert.deepEqual(page.body.match(/\d+\s*%/g), ['100%'], 'and the only "%" in the markup is that one width');
    });
  } finally { w.done(); }

  // Preview mode: the Monday edition to the preview list.
  w = one({ leads: solo });
  try {
    await modePreview(async () => {
      assert.equal((await RE.tick()).outcome, 'sent');
      assert.equal(w.sent[0].subject, '[Preview] TDOT weekly report — 30 Nov – 6 Dec 2026'); clean(w.sent[0].subject, 'preview mode: subject');
      noRate(w.sent[0].html, 'preview mode');
      await fileIsClean(w, 'preview mode');
    });
  } finally { w.done(); }

  // "Send now" and "Send test to me" on a Wednesday.
  w = one({ leads: solo, now: Date.parse('2026-12-09T19:30:00Z') });
  try {
    await modeOn(async () => {
      assert.deepEqual(await RE.sendTest({ email: OWNER }), { ok: true, outcome: 'sent', to: 1 });
      assert.equal(w.sent[0].subject, '[Test] TDOT weekly report — 30 Nov – 6 Dec 2026');
      noRate(w.sent[0].html, 'a test copy'); clean(said(w), 'a test copy: the log');
      assert.equal((await RE.sendNow()).outcome, 'sent');
      noRate(w.sent[1].html, '"Send now"'); clean(w.sent[1].subject, '"Send now": subject');
      await fileIsClean(w, '"Send now"');
    });
  } finally { w.done(); }

  // Switched off: the on-screen preview (the one thing that answers) says the same, from the held copy.
  w = one({ leads: solo });
  try {
    await withEnvs({ REPORT_EMAIL: undefined, REPORT_EMAIL_TO: TEAM, REPORT_EMAIL_PREVIEW_TO: OWNER, RENDER_URL: HOST }, async () => {
      const p = RE.preview();
      assert.equal(p.ok, true); noRate(p.html, 'off: the on-screen preview');
      const page = await call(routes.preview, { staff: ADMIN });
      assert.ok(page.body.includes(`Signed so far: <b>3 of 6</b> ${ONE_REASON}`)); clean(page.body, 'off: the preview page');
      for (const k of ['readLeads', 'readState', 'writeState', 'sendEmail']) assert.ok(!w.touched.includes(k), `never ${k}`);
      assert.equal(w.sent.length, 0); assert.equal(w.text, null);
    });
  } finally { w.done(); }
});

test('one consultant only: the footer says the rule in one short sentence, in every email', () => {
  const rule = 'A percentage is shown only on 5 or more consultations whose time has passed. None is shown for a week in which only one consultant had consultations: it would be one person’s number.';
  for (const rows of [BOARD, weekOf(many(6, () => SOLO), 3), weekOf([SOLO, '', '', '', '', ''], 3), weekOf(many(2, () => RCIC), 0), []]) {
    const m = RE.buildEmail(RE.figures(rows, MON_8, DEPS), { asOf: MON_8 });
    assert.ok(m.text.includes(rule)); assert.ok(m.html.includes(rule));
    assert.doesNotMatch(m.text, /every consultation was with/, 'the older wording is gone: it is untrue beside a blank');
    const foot = m.text.split('How each number is counted')[1];
    assert.equal(foot.split('one consultant').length - 1, 1, 'said once in the footer');
  }
});

// ─── Review fixes to the polish (2026-12-07) ─────────────────────────────────

test('a week whose only consultation is about an existing client\'s current file: the one line says "counted here" and names the week by its dates — "this week" is only the week under way', () => {
  const TUE = Date.parse('2026-12-08T15:00:00Z');   // "Send now", a test or the on-screen preview on a Tuesday
  const rows = [consult('2026-12-02', { directConsult: 'Existing client', consultPayment: JSON.stringify({ kind: 'cash', amountCents: 20000, on: '2026-12-02' }) }), ...NEXT_WEEK];
  const F = RE.figures(rows, TUE, DEPS);
  // Booked leaves that consultation out (as the outcome bar does); the fee line goes by the card's rule.
  assert.deepEqual([F.booked, F.timePassed, F.fees, F.bookedNext, F.weekStarting], [0, 0, 200, 3, false]);
  const m = RE.buildEmail(F, { asOf: TUE });
  const lines = m.text.split('\n'), at = lines.indexOf('Consultations with their day in the week');
  assert.deepEqual(lines.slice(at, at + 3), ['Consultations with their day in the week', '- No consultations counted here had their day in the week of 30 Nov – 6 Dec 2026.', '- Booked for this week (7 Dec – 13 Dec 2026): 3']);
  assert.ok(lines.includes('- Before HST. Refunds are not deducted, except for cancelled consultations: about $200'), 'a fee is said two lines down: a consultation did have its day in the week');
  for (const part of [m.text, m.html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')]) {
    assert.doesNotMatch(part, /No consultations had their day/, 'never said without "counted here": it would be untrue this week');
    assert.equal(part.split('How each number is counted')[0].split('this week').length - 1, 1, '"this week" above the small print is the week under way, once');
  }
  // On a Monday the next line says "the week now starting": "this week" is then not said above the small print at all.
  const mon = RE.buildEmail(RE.figures(rows, MON_8, DEPS), { asOf: MON_8 }).text.split('How each number is counted')[0];
  assert.ok(mon.includes('- No consultations counted here had their day in the week of 30 Nov – 6 Dec 2026.\n- Booked for the week now starting (7 Dec – 13 Dec 2026): 3\n'));
  assert.doesNotMatch(mon, /this week/);
});

test('an entry that names tdotimm.com but is not a plain address (a name with <…>, a stray dot) is left out — and the status line does not say it is "not a tdotimm.com address"', () => {
  const env = { REPORT_EMAIL_TO: 'Front Desk <desk@tdotimm.com>, owner@tdotimm.com, desk.@tdotimm.com' };
  const rc = RE.recipients('on', env);
  assert.deepEqual(rc.to, ['owner@tdotimm.com']); assert.equal(rc.dropped, 2);
  const base = { mode: 'on', setting: rc.setting, weekLabel: '30 Nov – 6 Dec 2026', window: 'in', state: 'none' };
  const many = RE.statusLine({ ...base, to: rc.to.length, dropped: rc.dropped });
  assert.match(many, /send list: 1 tdotimm\.com address \(setting REPORT_EMAIL_TO\), 2 entries left out \(not plain tdotimm\.com addresses\) · /);
  const single = RE.statusLine({ ...base, to: 1, dropped: 1 });
  assert.match(single, /, 1 entry left out \(not a plain tdotimm\.com address\) · /);
  for (const line of [many, single]) { assert.doesNotMatch(line, /left out \(not (a )?tdotimm/); assert.doesNotMatch(line, /@/, 'never an address'); }
});

test('the fee line and its small print use the same words: "counted at the standard fee" — no quoted label that the email does not print', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  for (const G of [{ ...F, flatEstimate: 0 }, { ...F, flatEstimate: 2 }]) {
    const m = RE.buildEmail(G, { asOf: MON_8 });
    for (const part of [m.text, m.html]) {
      assert.doesNotMatch(part, /“At the standard fee”/);
      assert.ok(part.includes('These are fees charged, not money received.'));
      assert.ok(part.includes('Counted at the standard fee: bookings paid through the booking link with no fee on the record.'));
    }
  }
  assert.ok(RE.buildEmail({ ...F, flatEstimate: 2 }, { asOf: MON_8 }).text.includes(' — 2 of them counted at the standard fee (no fee on the record)\n'));
});

// ─── The small print tidied, every rule kept (Faran 2026-12-07, item 11 = A) ──────────────────────────

test('the tidied small print drops no rule: every rule of the older bullets is still said, once, in the text and in the HTML', () => {
  const unescape = (h) => h.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  for (const [F, o] of [[RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8 }], [{ ...RE.figures(BOARD, MON_8, DEPS), flatEstimate: 0, unreadable: 2 }, { asOf: MON_8, heldCopy: true }]]) {
    const m = RE.buildEmail(F, o);
    const foot = m.text.split('How each number is counted\n')[1];
    const small = unescape(m.html.split('<hr ')[1]);
    // One phrase for each rule the older nine bullets said — the exact words that carry the rule.
    for (const rule of [
      'records added to the Lead Board in the week',
      'a walk-in retainer client', 'a follow-up or existing-client consultation added by hand',
      'only the sources on today’s list are named', 'the ones with the most leads first',
      'the leads marked “Other”, every older label and the leads with no source recorded',
      'bookings whose consultation day is in the week', 'A time that is only reserved (not paid yet) is not a booking',
      'those whose consultation time has passed', 'It does not say the client came',
      'the ones that now have an outcome or a retainer step on the record',
      'those that now have a Retainer Signed date, whenever it was signed',
      'Consultations about an existing client’s current file are left out of these four numbers',
      'as the board stood when it was read',
      'records whose date for that step (Retainer Sent, Retainer Signed, Retainer Paid) is in the week',
      'are not always the same clients',
      'A retainer sent, signed or paid in the evening may be counted one day late',
      'the fee of each paid consultation whose day is in the week, rounded to $10',
      'fees charged, not money received', 'Counted at the standard fee: bookings paid through the booking link with no fee on the record',
      'still on the Consultations list with no outcome, 2 full working days after the consultation day',
      'the “Needs attention” list’s own count from its last check',
      'the Leads list’s Expired tab (no booking 7 days after the invite) minus the records that have an outcome',
      'One person can have more than one record',
      'Test records are left out of every number here, so a number can be lower than the same card on the Reporting page',
      '“Booked” here, and “consultations booked” in the first line, are not the “Consultations booked” card',
      'also counts consultations about an existing client’s current file, and it goes by the booked time only',
      'Bookings made only in Square are not counted',
      'A percentage is shown only on 5 or more',
      'None is shown for a week in which only one consultant had consultations: it would be one person’s number',
    ]) {
      assert.equal(foot.split(rule).length - 1, 1, `the text says it once: ${rule}`);
      assert.equal(small.split(rule).length - 1, 1, `the HTML says it once: ${rule}`);
    }
    // The older wordings are gone from both parts.
    for (const part of [m.text, m.html]) {
      assert.doesNotMatch(part, /are different clients|A week’s leads|edition reads the board anew|left out of all four|— it does not say|card: that card/);
      // and the review's fixes (2026-12-07): a hold is never "held", Booked is never "the outcome bar's count", only booking-link payments stand at the standard fee
      assert.doesNotMatch(part, /only held|client attended|outcome bar’s count|paid bookings with no fee/);
      assert.doesNotMatch(part, /completed|retained/i);
    }
  }
});

test('the tidied small print: the HTML bullets are the text bullets word for word, in the same place, size and colour', () => {
  for (const o of [{ asOf: MON_8 }, { asOf: MON_8, heldCopy: true }]) {
    const m = RE.buildEmail({ ...RE.figures(BOARD, MON_8, DEPS), unreadable: 1 }, o);
    const textBullets = m.text.split('How each number is counted\n')[1].split('\n\nFigures as of')[0].split('\n').map((x) => x.replace(/^- /, ''));
    assert.equal(textBullets.length, 24, 'the 23 rules and the unreadable-date line');
    assert.equal(textBullets[23], '1 record has a date with no readable day: counted under the month on the Reporting page, not in this week.');
    // After the rule line, in the 12px grey block, under its bold title — one <li> per bullet, in the same order.
    const small = m.html.split('<hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0 12px">')[1];
    assert.ok(small.startsWith('<div style="font-size:12px;line-height:18px;color:#6b7280"><p style="margin:0 0 6px"><b>How each number is counted</b></p><ul style="margin:0 0 0 22px;padding:0">'));
    const unescape = (h) => h.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    const htmlBullets = (small.split('</ul>')[0].match(/<li style="margin:0 0 4px">.*?<\/li>/g) || []).map((x) => unescape(x.replace(/^<li [^>]*>|<\/li>$/g, '')));
    assert.deepEqual(htmlBullets, textBullets);
  }
});

test('the preview footer: "the real email reads the Lead Board again first" — only on a preview of the copy the app holds', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const held = RE.buildEmail(F, { asOf: MON_8, heldCopy: true });
  const words = 'Figures as of 7 Dec 2026, 8:00 am (Toronto) — the Lead Board as it was read then (this preview shows the copy the app already holds; the real email reads the Lead Board again first). A later edit to a record changes past weeks.';
  assert.ok(held.text.split('\n').includes(words));
  assert.ok(held.html.includes(`<p style="margin:12px 0 4px">${words}</p>`));
  const real = RE.buildEmail(F, { asOf: MON_8 });
  for (const part of [real.text, real.html]) assert.doesNotMatch(part, /this preview|again first|anew/);
});

// ─── Review fixes on the tidied small print (2026-12-07): the approved words where they are true, and every bullet true ──

test('the small print uses the approved words where they are true: "reserved (not paid yet)", "the client came", "fees charged" — and never "held" for a hold', () => {
  const m = RE.buildEmail(RE.figures(BOARD, MON_8, DEPS), { asOf: MON_8 });
  const foot = m.text.split('How each number is counted\n')[1].split('\n\nFigures as of')[0].split('\n');
  for (const line of [
    '- Booked: bookings whose consultation day is in the week. A time that is only reserved (not paid yet) is not a booking.',
    '- Time passed: of the booked ones, those whose consultation time has passed. It does not say the client came.',
    '- Outcome recorded: of those, the ones that now have an outcome or a retainer step on the record.',
    '- Signed so far: of the ones whose time has passed, those that now have a Retainer Signed date, whenever it was signed.',
    '- Consultation fees: the fee of each paid consultation whose day is in the week, rounded to $10.',
    '- These are fees charged, not money received.',
  ]) assert.ok(foot.includes(line), line);
  // On the Reporting page "Consultations held" means the meeting took place: the small print never calls a hold "held".
  for (const part of [m.text, m.html]) assert.doesNotMatch(part, /only held|client attended/);
  // The page's own words for a hold are "reserved and not yet paid"; kpiService counts such a hold as not a booking.
  const hold = consult('2026-12-02', { bookingStatus: 'Slot Held', slotHeldUntil: iso(MON_8 + HOUR), consultationHeld: '' });
  assert.equal(kpi.bookingKind(hold, MON_8), 'held');
  assert.equal(RE.figures([hold], MON_8, DEPS).booked, 0);
});

test('"Counted at the standard fee" names only payments through the booking link — a staff-recorded payment with no amount is not counted at it (kpiService)', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const m = RE.buildEmail({ ...F, flatEstimate: 2 }, { asOf: MON_8 });
  for (const part of [m.text, m.html]) {
    assert.ok(part.includes('Counted at the standard fee: bookings paid through the booking link with no fee on the record.'));
    assert.doesNotMatch(part, /paid bookings with no fee on the record/);
  }
  // The fee line keeps its own words, which the bullet repeats.
  assert.ok(m.text.includes(' — 2 of them counted at the standard fee (no fee on the record)\n'));
  // Why: an e-transfer recorded by staff with no amount is a paid booking with no fee on the record, yet it adds $0 and is
  // not counted at the standard fee; a booking-link payment with no fee on the record is.
  const staffNoAmount = consult('2026-12-02', { consultPayment: JSON.stringify({ kind: 'e-transfer', on: '2026-12-02' }) });
  const linkNoFee = consult('2026-12-02', { squareConsultTxnId: 'pay_zz9' });
  assert.deepEqual([RE.figures([staffNoAmount], MON_8, DEPS).flatEstimate, RE.figures([staffNoAmount], MON_8, DEPS).fees], [0, 0]);
  assert.equal(RE.figures([linkNoFee], MON_8, DEPS).flatEstimate, 1);
});

test('the “Booked” bullet is true: it is not called the outcome bar’s count (the bar counts the time-passed ones), and it covers the first line’s “consultations booked”', () => {
  const F = RE.figures(BOARD, MON_8, DEPS);
  const m = RE.buildEmail(F, { asOf: MON_8 });
  const words = '“Booked” here, and “consultations booked” in the first line, are not the “Consultations booked” card on the Reporting page. That card also counts consultations about an existing client’s current file, and it goes by the booked time only.';
  assert.ok(m.text.includes(`- ${words}\n`));
  for (const part of [m.text, m.html]) assert.doesNotMatch(part, /outcome bar/);
  // The first line's figure is the same "Booked" the bullet explains.
  assert.ok(m.text.split('\n')[0].includes(`${F.booked} consultations booked`));
  assert.ok(m.text.includes(`- Booked: ${F.booked}\n`));
  // "Booked" is the per-consultant totals' Booked (figures() reads it there); the outcome bar's own count is the
  // time-passed ones. Mid-week, with one booking still ahead, the two differ — so "the outcome bar's count" was untrue.
  const now = Date.parse('2026-12-03T17:00:00Z');   // Thursday 3 Dec 2026, 12:00 in Toronto
  const rows = [consult('2026-12-01'), consult('2026-12-05', { consultationHeld: '' })];
  const K = kpi.computeKpis(rows, '', { now, from: '2026-11-30', to: '2026-12-06', outcomes: true, consultants: true });
  assert.deepEqual([K.consultants.totals.booked, K.outcomes.base], [2, 1]);
});
