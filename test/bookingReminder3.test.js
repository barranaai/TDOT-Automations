'use strict';

// The 3rd booking reminder — rules and server (Round 2 Part B step 9a, PB4-Q7 = B, 2026-12-09).
// A round whose FIRST invite is on/after BOOKING_REMINDER_3_FROM gets a last reminder 7 days after it, lasts 8 days and
// shows Expired after 9 days — only with BOOKING_REMINDER_3=on AND the reminder's text approved (R3_TEXT_APPROVED,
// read through BR.io.r3TextApproved; TRUE since Faran approved the text as written, 2026-12-16). Every other round
// keeps today's rules exactly — and so does every round while the switch is unset / off or has no valid start day.
// No network: io stubs (test/helpers/noNetwork.js).

const test = require('node:test');
const assert = require('node:assert/strict');

const BR = require('../src/services/bookingRemindersService');
const LS = require('../src/services/leadStatusService');
const LH = require('../src/services/leadHistoryService');

const HOUR = 3600e3, DAY = 24 * HOUR, MIN = 60e3;
const iso = (ms) => new Date(ms).toISOString();
const strip = (h) => String(h).replace(/<[^>]*>/g, '');
const torontoDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

const T0 = Date.parse('2026-10-20T15:00:00Z');   // an OLD round: 11:00 Toronto, long before any start day used here
const D = '2026-12-15';                           // the start day of the 3-reminder tests
const TD = Date.parse('2026-12-15T15:00:00Z');   // 10:00 Toronto on D

function withEnv(vars, fn) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  const restore = () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore(); return out;
}
/** The approval stubbed (as the spec says: through BR.io, restored after). */
function approval(value, fn) {
  const keep = BR.io.r3TextApproved;
  BR.io.r3TextApproved = () => value;
  let out;
  try { out = fn(); } catch (e) { BR.io.r3TextApproved = keep; throw e; }
  if (out && typeof out.then === 'function') return out.finally(() => { BR.io.r3TextApproved = keep; });
  BR.io.r3TextApproved = keep; return out;
}
const approved = (fn) => approval(true, fn);
/** The gate: a version whose 3rd reminder text is NOT approved. */
const notApproved = (fn) => approval(false, fn);
const NOTHING_SET = { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null };
const live = (from, fn) => approved(() => withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: from }, fn));

const act = (o = {}) => ({ invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null, ...o });
const lead = (o = {}) => ({ id: '1001', fullName: 'Made-up Lead', bookingInvite: 'Sent', inviteSentAt: torontoDay(T0), bookingStatus: 'Not Yet', createdAt: iso(T0 - DAY), ...o });
const inviteNote = (at, id = 'x') => ({ id, at, text: `📧 Booking invite emailed to asha@example.com on ${torontoDay(at)}.` });

/** A fake Lead Board + notes + mail (the bookingReminders.test.js world), counting every Monday read. */
function world({ now = T0, lead: extra = {}, invites = [T0] } = {}) {
  let noteSeq = 1000;
  const w = {
    now, emails: [], reads: 0,
    leads: { L1: { id: 'L1', fullName: 'Asha Rao', email: 'asha@example.com', phone: '4165550101', leadToken: 'tok-1',
      bookingInvite: 'Sent', bookingStatus: 'Not Yet', inviteSentAt: torontoDay(invites[invites.length - 1] || T0), country: 'Canada', insideCanada: 'Yes', ...extra } },
    notes: { L1: invites.map((at) => ({ id: String(++noteSeq), at, text: `📧 Booking invite emailed to asha@example.com on ${torontoDay(at)}.` })) },
  };
  w.addNote = (leadId, text, at = w.now) => { const n = { id: String(++noteSeq), at, text: strip(text) }; (w.notes[leadId] = w.notes[leadId] || []).push(n); return n.id; };
  Object.assign(BR.io, {
    now: () => w.now,
    snapshot: async () => Object.values(w.leads).map((l) => ({ ...l, email: undefined, leadToken: undefined })),
    rowsByEmail: async (email) => { w.reads++; return Object.values(w.leads).filter((l) => String(l.email || '').toLowerCase() === email.toLowerCase()).map((l) => ({ ...l })); },
    getLead: async (id) => { w.reads++; return w.leads[id] ? { ...w.leads[id] } : null; },
    readNotes: async (id) => { w.reads++; return w.leads[id] ? (w.notes[id] || []).slice().reverse().map((n) => ({ ...n })) : null; },
    postNote: async (id, body) => w.addNote(id, body),
    deleteNote: async () => {},
    blacklistCheck: async () => ({ checked: true, hit: false }),
    sendEmail: async (m) => { w.emails.push(m); },
    record: () => {}, log: () => {}, warn: () => {},
  });
  return w;
}
const runAt = (w, ms) => { w.now = ms; return BR.runOnce(); };
// runOnce (not a dry run) refreshes the consultation price first — stubbed (no network).
require('../src/services/consultPriceService').ensureFresh = async () => {};

// ─── The old-round fixture matrix: every output the 3rd reminder could touch ────────────────────────────────────────

const NOWS = [1, 2.5, 5.5, 6.5, 7.2, 7.5, 8.2, 8.5, 9.2, 9.5, 12].map((d) => T0 + d * DAY);
function fixtures(base) {
  const c = (at) => [at];
  const r = (o) => { const a = act(); for (const n of [1, 2]) Object.assign(a.rem[n], (o && o[n]) || {}); return a; };
  return [
    { name: 'no invite', l: lead({ bookingInvite: '', inviteSentAt: '' }), a: act() },
    { name: 'one invite', l: lead(), a: act({ invites: [base] }) },
    { name: 'resend inside the round', l: lead({ inviteSentAt: torontoDay(base + 3 * DAY) }), a: act({ invites: [base, base + 3 * DAY] }) },
    { name: 'resend after the round', l: lead({ inviteSentAt: torontoDay(base + 6.5 * DAY) }), a: act({ invites: [base, base + 6.5 * DAY] }) },
    { name: 'reminders 1 and 2 sent', l: lead(), a: Object.assign(r({ 1: { claims: c(base + 2 * DAY) }, 2: { claims: c(base + 5 * DAY) } }), { invites: [base] }) },
    { name: 'reminder 2 failed', l: lead(), a: Object.assign(r({ 1: { claims: c(base + 2 * DAY) }, 2: { claims: c(base + 5 * DAY), fails: c(base + 5 * DAY + MIN) } }), { invites: [base] }) },
    { name: 'reminder 1 copied', l: lead(), a: Object.assign(r({ 1: { copies: c(base + 2 * DAY) } }), { invites: [base] }) },
    { name: 'booked', l: lead({ bookingStatus: 'Booked', bookedSlot: '2026-10-30 10:00' }), a: act({ invites: [base] }) },
    { name: 'outcome', l: lead({ outcome: 'Newsletter', outcomeChangedAt: iso(base + DAY) }), a: act({ invites: [base] }) },
    { name: 'undated Sent', l: lead({ inviteSentAt: '' }), a: null },
    { name: 'from the column only', l: lead(), a: null },
  ];
}
const notesOf = (a) => (a ? [
  ...a.invites.map((at, i) => inviteNote(at, `i${i}`)),
  ...[1, 2].flatMap((n) => [
    ...a.rem[n].claims.map((at) => ({ id: `c${n}${at}`, at, text: BR.claimText(n) })),
    ...a.rem[n].fails.map((at) => ({ id: `f${n}${at}`, at, text: BR.failText(n) })),
    ...a.rem[n].copies.map((at) => ({ id: `p${n}${at}`, at, text: BR.copyText(n) })),
  ]),
] : []);

async function oldRoundOutputs() {
  const out = {};
  for (const fx of fixtures(T0)) {
    const notes = notesOf(fx.a);
    const ep = BR.episodeOf(notes, fx.l.bookingInvite === 'Sent' ? fx.l.inviteSentAt : '');
    const rows = NOWS.map((now) => ({
      plan: BR.planFor(notes, now, ep),
      facts: LS.inviteFacts(fx.l, fx.a, now),
      status: LS.leadStatus(fx.l, fx.a, now),
      phase: LS.leadPhase(fx.l, fx.a, now),
      expiredDay: LS.expiredDayOf(fx.l, fx.a, now),
      history: LH.factsOf({ ...fx.l, id: '1001' }, fx.a, now),
      candidate: BR.isCandidate(fx.l, now),
    }));
    const data = LH.freshFile(T0 - DAY);
    const checks = NOWS.map((now) => LH.applyCheck(data, [{ ...fx.l, id: '1001' }], () => fx.a, now));
    out[fx.name] = { ep, rows, checks, data };
  }
  // The async consumers, on the fake board: the hourly run (dry and real) and the lead page line, with their reads.
  const runs = [];
  for (const d of [1, 2, 4, 5, 6, 6.9, 7.2, 7.9, 8.2, 9, 9.5]) {
    const w = world({ invites: [T0] });
    const dry = await (async () => { w.now = T0 + d * DAY; return BR.runOnce({ dryRun: true }); })();
    const readsDry = w.reads;
    const line = await BR.describeForLead({ ...w.leads.L1 });
    runs.push({ d, dry, readsDry, line, readsLine: w.reads - readsDry });
  }
  // A whole old round sent for real (reminders 1 and 2), then every hour to day 10.
  const w = world({ invites: [T0] });
  for (let t = T0; t <= T0 + 10 * DAY; t += 6 * HOUR) await runAt(w, t);
  // personRows order: two rows of one person, one invited 8 days ago.
  const w2 = world({ invites: [T0] });
  w2.leads.L2 = { ...w2.leads.L1, id: 'L2', inviteSentAt: torontoDay(T0 - 8 * DAY), createdAt: iso(T0 + DAY) };
  w2.leads.L1.createdAt = iso(T0 - 20 * DAY);
  const order = (await BR.personRows('L9', 'asha@example.com', T0 + 1.5 * DAY)).ids;
  return { out, runs, sent: w.emails.map((m) => m.subject), notes: w.notes.L1.map((n) => n.text), order };
}

/** The switches that must leave everything as it is (nothing stubbed): unset / off / not "on", or no valid start day. */
const NOT_LIVE_ENVS = [
  { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: '2026-01-01' },    // a start day alone switches nothing on
  { BOOKING_REMINDER_3: 'off', BOOKING_REMINDER_3_FROM: '2026-01-01' },
  { BOOKING_REMINDER_3: '', BOOKING_REMINDER_3_FROM: '2026-01-01' },
  { BOOKING_REMINDER_3: 'maybe', BOOKING_REMINDER_3_FROM: '2026-01-01' },
  { BOOKING_REMINDER_3: 'true', BOOKING_REMINDER_3_FROM: '2026-01-01' },
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: null },            // on, no start day
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '' },
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-02-30' },    // on, not a real day
  { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: 'soon' },
];

test('the approval flag: R3_TEXT_APPROVED is true (approved as written 2026-12-16) and io.r3TextApproved() returns it; the switch still decides', () => {
  assert.equal(BR.R3_TEXT_APPROVED, true);
  assert.equal(BR.io.r3TextApproved(), BR.R3_TEXT_APPROVED);
  // Nothing stubbed. The switch unset / off / not "on", or no valid start day: not live (production today).
  for (const env of [NOTHING_SET, ...NOT_LIVE_ENVS]) withEnv(env, () => {
    assert.equal(BR.r3Live(), false, JSON.stringify(env));
    assert.equal(BR.threeRound(TD), false, JSON.stringify(env));
    assert.equal(BR.maxAgeDaysFor(D), 7, JSON.stringify(env));
    assert.equal(BR.r3StartWords(true), '', JSON.stringify(env));
  });
  // The switch on + a start day: live, for rounds on/after that day only.
  withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: D }, () => {
    assert.equal(BR.r3Live(), true, 'switch on + a start day, the text approved: live');
    assert.equal(BR.threeRound(TD), true); assert.equal(BR.threeRound(TD - DAY), false);
    assert.equal(BR.maxAgeDaysFor(D), 8); assert.equal(BR.maxAgeDaysFor('2026-12-14'), 7);
  });
});

test('the gate: a version whose text is NOT approved (io.r3TextApproved stubbed false) — switch on + a start day changes nothing', async () => {
  notApproved(() => withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-01-01' }, () => {
    assert.equal(BR.r3Live(), false, 'switch on + a start day, text not approved: nothing changes');
    assert.equal(BR.threeRound(TD), false);
    assert.equal(BR.maxAgeDaysFor(D), 7);
    assert.equal(BR.r3StartWords(true), '');
  }));
  // Only an exact true opens the gate.
  for (const v of [undefined, null, 0, 1, 'true', 'on']) approval(v, () => withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-01-01' }, () => assert.equal(BR.r3Live(), false, String(v))));
  const base = await withEnv(NOTHING_SET, oldRoundOutputs);
  for (const env of [
    { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2027-01-01' },   // a future start day
    { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-01-01' },   // a past start day (before every round here)
  ]) assert.deepEqual(await notApproved(() => withEnv(env, oldRoundOutputs)), base, JSON.stringify(env));
  assert.equal(BR.io.r3TextApproved(), BR.R3_TEXT_APPROVED, 'the stub is put back');
});

// THE PRODUCTION-SAFETY PROOF (nothing stubbed: the text IS approved). Production has neither switch set.
test('switch unset / off / not "on", or no valid start day — with the text approved: every output is the same as with nothing set', async () => {
  const base = await withEnv(NOTHING_SET, oldRoundOutputs);
  for (const env of NOT_LIVE_ENVS) {
    withEnv(env, () => assert.equal(BR.r3Live(), false, JSON.stringify(env)));
    assert.deepEqual(await withEnv(env, oldRoundOutputs), base, JSON.stringify(env));
  }
  // The pins the matrix stands on: today's rules.
  assert.equal(base.out['one invite'].rows[5].phase, 'expired', 'day 7.5: Expired');
  assert.equal(base.out['one invite'].ep.three, undefined, 'no new key on a round');
  assert.equal(Object.prototype.hasOwnProperty.call(base.out['from the column only'].ep, 'three'), false);
  assert.deepEqual(Object.keys(base.out['one invite'].rows[0].facts.reminders), ['1', '2']);
  assert.deepEqual(base.sent, ['Reminder: book your consultation with TDOT Immigration', 'Your TDOT Immigration consultation link is still open']);
});

test('old rounds are unchanged while the 3rd reminder IS live (start day after every old anchor)', async () => {
  const off = await withEnv({ BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null }, oldRoundOutputs);
  const on = await live('2026-12-01', () => { assert.equal(BR.r3Live(), true); return oldRoundOutputs(); });
  assert.deepEqual(on, off);
  // The same with nothing stubbed (the text is approved): the switch on + a FUTURE start day is live, and every round
  // that began before that day keeps today's rules exactly.
  for (const from of ['2026-12-01', '2027-01-01']) {
    const real = await withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: from }, () => { assert.equal(BR.r3Live(), true, from); return oldRoundOutputs(); });
    assert.deepEqual(real, off, from);
  }
  // An old-round lead 10 days after its invite (past its 9-day window): no lead-page line and not one read.
  const w = world({ invites: [T0] });
  w.now = T0 + 10.5 * DAY;
  const line = await live('2026-12-01', () => BR.describeForLead({ ...w.leads.L1 }));
  assert.equal(line, '');
  assert.equal(w.reads, 0);
});

// Before 2026-12-16 this case ("on" + a past start day) changed nothing, ONLY because the text was not approved (now the
// gate test above, with the approval stubbed false). With the text approved it is the real three-reminder behaviour.
test('nothing stubbed — the switch on + a start day on/before the invites: those rounds ARE 3-reminder rounds (last reminder at 7 days, Expired after 9); rows without a dated invite stay as they are', async () => {
  const base = await withEnv(NOTHING_SET, oldRoundOutputs);
  const on = await withEnv({ BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-01-01' }, () => { assert.equal(BR.r3Live(), true); return oldRoundOutputs(); });
  const at = (d) => NOWS.indexOf(T0 + d * DAY);
  // No dated invite: no round, so nothing to change.
  for (const k of ['no invite', 'undated Sent']) assert.deepEqual(on.out[k], base.out[k], k);
  // Every round with a dated invite is a 3-reminder round.
  const rounds = Object.keys(on.out).filter((k) => k !== 'no invite' && k !== 'undated Sent');
  assert.equal(rounds.length, 9);
  for (const k of rounds) {
    assert.equal(on.out[k].ep.three, true, k);
    assert.equal(base.out[k].ep.three, undefined, k);
    assert.deepEqual(Object.keys(on.out[k].rows[0].facts.reminders), ['1', '2', '3'], k);
    assert.deepEqual(Object.keys(base.out[k].rows[0].facts.reminders), ['1', '2'], k);
  }
  // One invite, no reminder note: the plan, the tab, the Expired day, the history stamp, the candidate day.
  const one = on.out['one invite'].rows, was = base.out['one invite'].rows;
  const seen = (r) => ({ state: r.plan.state, n: r.plan.n, status: r.status, phase: r.phase, expiredDay: r.expiredDay, history: r.history, candidate: r.candidate });
  assert.deepEqual(one.slice(0, at(6.5)).map(seen), was.slice(0, at(6.5)).map(seen), 'the first 5.5 days: the same plan, status, tab and history');
  assert.deepEqual([one[at(6.5)].plan.state, one[at(6.5)].plan.n], ['waiting', 3]);
  for (const d of [7.2, 7.5]) assert.deepEqual([one[at(d)].plan.state, one[at(d)].plan.n], ['due', 3], 'reminder 3 is due at day ' + d);
  assert.equal(one[at(8.2)].plan.state, 'finished', 'more than a day late: skipped');
  assert.equal(was[at(7.2)].plan.state, 'finished', 'today: nothing after reminder 2');
  for (const d of [7.2, 7.5, 8.2, 8.5]) { assert.equal(one[at(d)].phase, 'invite', 'not Expired at day ' + d); assert.equal(was[at(d)].phase, 'expired'); assert.equal(one[at(d)].expiredDay, ''); }
  for (const d of [9.2, 9.5, 12]) { assert.equal(one[at(d)].phase, 'expired', 'Expired at day ' + d); assert.equal(one[at(d)].expiredDay, torontoDay(T0 + 9 * DAY)); }
  assert.equal(was[at(9.2)].expiredDay, torontoDay(T0 + 7 * DAY));
  assert.deepEqual(one[at(9.2)].history.exp, { at: T0 + 9 * DAY, round: BR.EPISODE_3_MS });
  assert.deepEqual(was[at(9.2)].history.exp, { at: T0 + 7 * DAY });
  assert.deepEqual(one.map((r) => r.candidate), NOWS.map((n) => n <= T0 + 8.5 * DAY), 'a candidate one Toronto day longer');
  assert.deepEqual(was.map((r) => r.candidate), NOWS.map((n) => n <= T0 + 7.5 * DAY));
  // Reminders 1 and 2 sent: "2nd reminder" until day 9, reminder 3 due from day 7.
  const two = on.out['reminders 1 and 2 sent'].rows;
  for (const d of [7.2, 7.5, 8.2, 8.5]) assert.equal(two[at(d)].phase, 'reminder2', 'day ' + d);
  assert.equal(two[at(9.2)].phase, 'expired');
  assert.deepEqual([two[at(7.2)].plan.state, two[at(7.2)].plan.n], ['due', 3]);
  // A booked lead never expires, in either world.
  assert.deepEqual(on.out.booked.rows.map((r) => [r.phase, r.expiredDay]), base.out.booked.rows.map((r) => [r.phase, r.expiredDay]));
  // The hourly run on the fake board, for real: reminders 1, 2 and the last one — once each — with the approved words.
  assert.deepEqual(on.sent, [...base.sent, 'A last reminder: book your consultation with TDOT Immigration']);
  assert.deepEqual(on.notes.slice(0, base.notes.length), base.notes, 'the invite and reminders 1 / 2 notes are the same');
  assert.deepEqual(on.notes.slice(base.notes.length), ['⏰ Booking reminder 3 (the last) emailed to asha@example.com — 7 days after the booking invite; they have not booked yet. Setting an Outcome on this lead stops the reminders.']);
  // The lead page line names the 3rd reminder; the order of a person's rows does not change.
  assert.equal(on.runs.find((r) => r.d === 7.2).line, '1st and 2nd not sent (too late) · 3rd going out within the hour');
  assert.equal(base.runs.find((r) => r.d === 7.2).line, '1st and 2nd not sent (too late)');
  assert.deepEqual(on.order, base.order);
});

test('a round with no invite note (from the Booking Invite date) gets three: true on/after the start day, and none before', () => live(D, () => {
  assert.deepEqual(BR.episodeOf([], D), { anchor: BR.torontoNine(D), lastInvite: BR.torontoNine(D), fromColumn: true, three: true });
  assert.deepEqual(BR.episodeOf([], '2026-12-14'), { anchor: BR.torontoNine('2026-12-14'), lastInvite: BR.torontoNine('2026-12-14'), fromColumn: true });
  assert.equal(BR.episodeOf([inviteNote(TD)], D).three, true);
  assert.equal(Object.prototype.hasOwnProperty.call(BR.episodeOf([inviteNote(TD - DAY)], '2026-12-14'), 'three'), false);
}));

test('the Current status labels the reminders by number: "1st reminder sent" / "2nd reminder sent" (and "3rd" only in a 3-reminder round)', () => {
  const a = act({ invites: [T0] }); a.rem[1].claims.push(T0 + 2 * DAY);
  assert.deepEqual(LS.leadStatus(lead(), a, T0 + 3 * DAY), { key: 'reminder1', label: '1st reminder sent', at: T0 + 2 * DAY, tone: 'amber' });
  a.rem[2].claims.push(T0 + 5 * DAY);
  assert.deepEqual(LS.leadStatus(lead(), a, T0 + 6 * DAY), { key: 'reminder2', label: '2nd reminder sent', at: T0 + 5 * DAY, tone: 'amber' });
  // A reminder-3 note in the copy is ignored while the round is not a 3-reminder round.
  a.rem[3] = { claims: [T0 + 7 * DAY], fails: [], copies: [] };
  assert.equal(LS.leadStatus(lead(), a, T0 + 7.2 * DAY).key, 'expired');
  const b = act({ invites: [TD] }); b.rem[1].claims.push(TD + 2 * DAY); b.rem[2].claims.push(TD + 5 * DAY); b.rem[3] = { claims: [TD + 7 * DAY], fails: [], copies: [] };
  live(D, () => assert.deepEqual(LS.leadStatus(lead({ inviteSentAt: D }), b, TD + 7.2 * DAY), { key: 'reminder3', label: '3rd reminder sent', at: TD + 7 * DAY, tone: 'amber' }));
});

test('a 3-reminder round: reminder 3 at 7 days ("A last reminder"), skipped after 8; Expired at 9 days; a resend at 7.5 days stays in the round, at 8.5 starts a new one', async () => {
  await live(D, async () => {
    const w = world({ now: TD, invites: [TD] });
    await runAt(w, TD + 48 * HOUR); await runAt(w, TD + 5 * DAY);
    await runAt(w, TD + 7 * DAY - MIN); assert.equal(w.emails.length, 2, 'not before 7 days');
    await runAt(w, TD + 7 * DAY);
    assert.equal(w.emails.length, 3);
    assert.equal(w.emails[2].subject, 'A last reminder: book your consultation with TDOT Immigration');
    assert.match(w.emails[2].html, /This is our last reminder about your consultation with TDOT Immigration/);
    assert.doesNotMatch(w.emails[2].html, /expire/i, 'it never says the link expires');
    assert.equal(w.emails[2].replyTo, 'info@tdotimm.com');
    assert.deepEqual(w.emails[2].tag, { leadId: 'L1', kind: 'booking-reminder' });
    const note = w.notes.L1[w.notes.L1.length - 1].text;
    assert.equal(note, '⏰ Booking reminder 3 (the last) emailed to asha@example.com — 7 days after the booking invite; they have not booked yet. Setting an Outcome on this lead stops the reminders.');
    await runAt(w, TD + 7.5 * DAY); await runAt(w, TD + 9 * DAY);
    assert.equal(w.emails.length, 3, 'once');

    // skipped when more than a day late
    const notes = [inviteNote(TD)];
    const ep = BR.episodeOf(notes, D);
    assert.equal(BR.planFor(notes, TD + 7 * DAY, ep).n, 3);
    assert.equal(BR.planFor(notes, TD + 7 * DAY, ep).state, 'due');
    const late = BR.planFor(notes, TD + 8 * DAY + MIN, ep);
    assert.equal(late.state, 'finished'); assert.deepEqual(late.skipped, [1, 2, 3]);
    // resends
    assert.equal(BR.episodeOf([inviteNote(TD), inviteNote(TD + 7.5 * DAY)], D).anchor, TD, 'inside the 8-day round');
    assert.equal(BR.episodeOf([inviteNote(TD), inviteNote(TD + 8.5 * DAY)], D).anchor, TD + 8.5 * DAY, 'a new round');

    // the tab / Current status / expired day
    const a = act({ invites: [TD] }); a.rem[1].claims.push(TD + 2 * DAY); a.rem[2].claims.push(TD + 5 * DAY); a.rem[3] = { claims: [TD + 7 * DAY], fails: [], copies: [] };
    const l = lead({ inviteSentAt: D });
    assert.equal(LS.leadPhase(l, a, TD + 8.9 * DAY), 'reminder3');
    assert.equal(LS.leadPhase(l, a, TD + 9 * DAY), 'expired');
    assert.equal(LS.leadStatus(l, a, TD + 9 * DAY).label, 'Expired');
    assert.equal(LS.expiredDayOf(l, a, TD + 9.5 * DAY), '2026-12-24');
    assert.equal(LS.expiredDayOf(l, a, TD + 8.5 * DAY), '');
    // a skipped / failed reminder 3 still expires on day 9 (the rule is the round's start day)
    const b = act({ invites: [TD] }); b.rem[1].claims.push(TD + 2 * DAY); b.rem[2].claims.push(TD + 5 * DAY);
    assert.equal(LS.leadPhase(l, b, TD + 8.5 * DAY), 'reminder2');
    assert.equal(LS.leadPhase(l, b, TD + 9 * DAY), 'expired');
  });
});

test('a round anchored the day before the start day keeps today\'s rules (2 reminders, Expired at 7 days)', () => live(D, async () => {
  const T = TD - DAY;
  const notes = [inviteNote(T)];
  const ep = BR.episodeOf(notes, '2026-12-14');
  assert.equal(ep.three, undefined);
  assert.equal(BR.planFor(notes, T + 7 * DAY, ep).state, 'finished');
  assert.equal(LS.leadPhase(lead({ inviteSentAt: '2026-12-14' }), act({ invites: [T] }), T + 7 * DAY), 'expired');
  const w = world({ now: T, invites: [T] });
  for (let t = T; t <= T + 10 * DAY; t += 6 * HOUR) await runAt(w, t);
  assert.equal(w.emails.length, 2);
}));

test('isCandidate keeps an invite 8 Toronto days old only if its day is on/after the start day', () => live(D, () => {
  const now = TD + 8 * DAY + 2 * HOUR;
  assert.equal(BR.isCandidate(lead({ inviteSentAt: D }), now), true);
  assert.equal(BR.isCandidate(lead({ inviteSentAt: '2026-12-14' }), TD - DAY + 8 * DAY + 2 * HOUR), false);
  assert.equal(BR.isCandidate(lead({ inviteSentAt: D }), TD + 9 * DAY + 2 * HOUR), false, 'never 9 days');
  assert.equal(BR.maxAgeDaysFor(D), 8); assert.equal(BR.maxAgeDaysFor('2026-12-14'), 7); assert.equal(BR.maxAgeDaysFor(''), 7);
}));

test('the reminder-3 notes never match a reminder 1 / 2 marker (nor each other), and the notes copy reads them', () => {
  const texts = [];
  for (const n of [1, 2, 3]) texts.push(['claim', n, BR.claimText(n)], ['fail', n, BR.failText(n)], ['copy', n, BR.copyText(n)]);
  for (const [k, n, t] of texts) for (const [k2, n2, t2] of texts) if (k !== k2 || n !== n2) assert.equal(t.includes(t2), false, `${k}${n} holds ${k2}${n2}`);
  assert.equal(BR.claimText(1), 'Booking reminder 1 of 2 emailed', 'reminders 1 and 2 keep their words in every round');
  assert.equal(BR.failText(2), 'Booking reminder 2 of 2 did not go out');
  assert.deepEqual(LS.classify(`⏰ ${BR.claimText(3)} to a@b.c — 7 days after the booking invite`), { kind: 'claim', n: 3 });
  assert.deepEqual(LS.classify(`⚠️ ${BR.failText(3)} — the email could not be sent`), { kind: 'fail', n: 3 });
  assert.deepEqual(LS.classify(`⏰ ${BR.copyText(3)} 123 to a@b.c (the same person)`), { kind: 'copy', n: 3 });
  // apply makes rem[3] when it is first needed (it would have thrown before)
  LS._reset();
  LS.record('5005', `⏰ ${BR.claimText(3)} to a@b.c`, TD);
  assert.deepEqual(LS.activityFor('5005').rem[3], { claims: [TD], fails: [], copies: [] });
  assert.deepEqual(Object.keys(LS.activityFor('5005').rem), ['1', '2', '3']);
  LS.record('5006', `⏰ ${BR.claimText(1)} to a@b.c`, TD);
  assert.deepEqual(Object.keys(LS.activityFor('5006').rem), ['1', '2'], 'old entries keep their shape');
  LS._reset();
});

test('lead history: a 3-reminder round is stamped Expired once (the round is 8 days); old rounds keep { at }', () => live(D, () => {
  const l = lead({ id: '1001', inviteSentAt: D });
  const own = TD, mondays = TD + 2 * MIN;
  assert.deepEqual(LH.factsOf(l, act({ invites: [own] }), TD + 9.1 * DAY).exp, { at: TD + 9 * DAY, round: BR.EPISODE_3_MS });
  assert.equal(BR.EPISODE_3_MS, 8 * DAY);
  const data = LH.freshFile(TD - DAY);
  LH.applyCheck(data, [l], () => act({ invites: [own, mondays] }), TD + 9 * DAY + 10 * MIN);
  LH.applyCheck(data, [l], () => act({ invites: [mondays] }), TD + 9 * DAY + 2 * HOUR);
  LH.applyCheck(data, [l], () => act({ invites: [mondays] }), TD + 12 * DAY);
  assert.equal(data.leads['1001'].exp.length, 1);
  assert.deepEqual(Object.keys(data.leads['1001'].exp[0]).sort(), ['at', 'how', 'prev', 'seen'], 'the stamp shape is unchanged (round is never written)');
  assert.deepEqual(LH.factsOf(lead({ id: '1001' }), act({ invites: [T0] }), T0 + 7.1 * DAY).exp, { at: T0 + 7 * DAY });
}));

test('switching off after a 3-reminder round: today\'s rules again — Expired after 7 days, and reminders 1 / 2 are never sent again', async () => {
  const w = world({ now: TD, invites: [TD] });
  await live(D, async () => { for (const d of [2, 5, 7]) await runAt(w, TD + d * DAY); });
  assert.equal(w.emails.length, 3);
  for (let t = TD + 7 * DAY; t <= TD + 12 * DAY; t += 3 * HOUR) await runAt(w, t);
  assert.equal(w.emails.length, 3, 'no email is sent twice for the same round');
  const a = act({ invites: [TD] }); a.rem[1].claims.push(TD + 2 * DAY); a.rem[2].claims.push(TD + 5 * DAY); a.rem[3] = { claims: [TD + 7 * DAY], fails: [], copies: [] };
  assert.equal(LS.leadPhase(lead({ inviteSentAt: D }), a, TD + 7.5 * DAY), 'expired', 'the reminder-3 note is ignored');
});

test('a resend at day 7 with the switch on, then the switch off: the resend starts a new round with its own reminders 1 and 2 (as 101eec0 does with that resend)', async () => {
  const w = world({ now: TD, invites: [TD] });
  await live(D, async () => {
    for (const d of [2, 5]) await runAt(w, TD + d * DAY);
    w.addNote('L1', `📧 Booking invite emailed to asha@example.com on ${torontoDay(TD + 7 * DAY)}.`, TD + 7 * DAY);
    w.leads.L1.inviteSentAt = torontoDay(TD + 7 * DAY);
    const notes = w.notes.L1;
    assert.equal(BR.episodeOf(notes, w.leads.L1.inviteSentAt).anchor, TD, 'on: the resend is inside the 8-day round');
  });
  assert.equal(BR.episodeOf(w.notes.L1, w.leads.L1.inviteSentAt).anchor, TD + 7 * DAY, 'off: a new round');
  await runAt(w, TD + 9 * DAY);
  assert.equal(w.emails.length, 3);
  assert.equal(w.emails[2].subject, 'Reminder: book your consultation with TDOT Immigration', 'reminder 1 of the new round');
});

test('a start day of today or in the past (operator\'s responsibility, Engine Controls warns): rounds already invited since then change at once', () => {
  const now = TD + 7.5 * DAY;
  const a = act({ invites: [TD] }); a.rem[1].claims.push(TD + 2 * DAY); a.rem[2].claims.push(TD + 5 * DAY);
  const l = lead({ inviteSentAt: D });
  const notes = [inviteNote(TD), { id: 'c1', at: TD + 2 * DAY, text: BR.claimText(1) }, { id: 'c2', at: TD + 5 * DAY, text: BR.claimText(2) }];
  // the switch off: Expired, nothing due
  assert.equal(LS.leadPhase(l, a, now), 'expired');
  assert.equal(BR.planFor(notes, now, BR.episodeOf(notes, D)).state, 'finished');
  // FROM = today: a round from 7.5 days ago is before it — unchanged
  live(torontoDay(now), () => {
    assert.equal(LS.leadPhase(l, a, now), 'expired');
    assert.equal(BR.planFor(notes, now, BR.episodeOf(notes, D)).state, 'finished');
  });
  // FROM in the past (on/before the anchor): reminder 3 due at day 7.5, and the lead leaves Expired for "2nd reminder"
  live('2026-12-01', () => {
    const p = BR.planFor(notes, now, BR.episodeOf(notes, D));
    assert.equal(p.state, 'due'); assert.equal(p.n, 3);
    assert.equal(LS.leadPhase(l, a, now), 'reminder2');
  });
});

test('a bare row (no notes copy of the person): two rows of one person across the start day — row B alone looks like a 3-reminder round, the sender follows A\'s round', () => live(D, () => {
  const tA = TD - DAY, tB = TD + DAY + HOUR;   // A invited the day before the start day; B the day after, inside A's round
  const merged = [inviteNote(tA, 'a'), inviteNote(tB, 'b'), { id: 'c1', at: tA + 2 * DAY, text: BR.claimText(1) }, { id: 'c2', at: tA + 5 * DAY, text: BR.claimText(2) }];
  const ep = BR.episodeOf(merged, torontoDay(tB));
  assert.equal(ep.anchor, tA); assert.equal(ep.three, undefined);
  assert.equal(BR.planFor(merged, tA + 8 * DAY, ep).state, 'finished', 'the sender never sends reminder 3');
  const bAct = act({ invites: [tB] }); bAct.rem[2].claims.push(tA + 5 * DAY);
  const b = lead({ inviteSentAt: torontoDay(tB) });
  assert.equal(LS.inviteFacts(b, bAct, tA + 8 * DAY).ep.three, true);
  assert.equal(LS.leadPhase(b, bAct, tA + 8 * DAY), 'reminder2', 'row B stays on "2nd reminder" until its own day 9');
  assert.equal(LS.leadPhase(b, bAct, tB + 9 * DAY), 'expired');
  const aAct = act({ invites: [tA] }); aAct.rem[1].claims.push(tA + 2 * DAY); aAct.rem[2].copies.push(tA + 5 * DAY);
  assert.equal(LS.leadPhase(lead({ inviteSentAt: torontoDay(tA) }), aAct, tA + 8 * DAY), 'expired', 'row A: today\'s rules');
}));

test('two rows of one person across the start day, with the notes copy: row B follows the person\'s round (2 reminders, Expired at its own day 7), as the sender does (review 2026-12-10)', () => live(D, () => {
  const tA = TD - DAY + 2 * HOUR, tB = TD + DAY + 5 * HOUR;   // A invited the day before the start day; B after it, inside A's round
  LS._reset();
  try {
    LS.record('7001', `📧 Booking invite emailed to asha@example.com on ${torontoDay(tA)}.`, tA);
    LS.record('7001', `⏰ ${BR.claimText(1)} to asha@example.com`, tA + 2 * DAY);
    LS.record('7002', `📧 Booking invite emailed to Asha@Example.com on ${torontoDay(tB)}.`, tB);
    LS.record('7001', `⏰ ${BR.claimText(2)} to asha@example.com`, tA + 5 * DAY);
    LS.record('7002', `⏰ ${BR.copyText(2)} 7001 to asha@example.com (the same person)`, tA + 5 * DAY);
    const merged = [inviteNote(tA, 'a'), inviteNote(tB, 'b'), { id: 'c1', at: tA + 2 * DAY, text: BR.claimText(1) }, { id: 'c2', at: tA + 5 * DAY, text: BR.claimText(2) }];
    const ep = BR.episodeOf(merged, torontoDay(tB));
    assert.equal(ep.three, undefined, 'the person\'s round began before the start day');
    assert.equal(BR.planFor(merged, tA + 7.2 * DAY, ep).state, 'finished', 'the sender never sends reminder 3');
    // row B: no email on the list row (the list carries none) — found by the address its own invite note names
    const b = lead({ id: '7002', inviteSentAt: torontoDay(tB) });
    delete b.email;
    const f = LS.inviteFacts(b, LS.activityFor('7002'), tA + 7.2 * DAY);
    assert.equal(f.ep.three, undefined); assert.equal(f.ep.anchor, tB, 'the row keeps its own first invite (as with the switch off)');
    assert.deepEqual(Object.keys(f.reminders), ['1', '2']);
    assert.equal(LS.leadPhase(b, LS.activityFor('7002'), tB + 7 * DAY - MIN), 'reminder2');
    assert.equal(LS.leadPhase(b, LS.activityFor('7002'), tB + 7 * DAY + MIN), 'expired', 'Expired at its day 7, not 9');
    // the same with the switch off: byte for byte the same facts
    const offFacts = withEnv({ BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null }, () => LS.inviteFacts(b, LS.activityFor('7002'), tA + 7.2 * DAY));
    assert.deepEqual(f, offFacts);
    // found by the row's email too
    const b2 = lead({ id: '7003', email: 'ASHA@example.com', inviteSentAt: torontoDay(tB) });
    assert.equal(LS.inviteFacts(b2, { ...LS.activityFor('7002') }, tA + 7.2 * DAY).ep.three, undefined);
    // another person (a different address) invited the day before is not this person's round
    LS.record('7004', `📧 Booking invite emailed to other@example.com on ${torontoDay(tA)}.`, tA);
    LS.record('7005', `📧 Booking invite emailed to ravi@example.com on ${torontoDay(tB)}.`, tB);
    assert.equal(LS.inviteFacts(lead({ id: '7005', inviteSentAt: torontoDay(tB) }), LS.activityFor('7005'), tA + 7.2 * DAY).ep.three, true);
    // both rows on/after the start day: the person's round is a 3-reminder round, and so is each row's
    const tC = TD + 2 * HOUR, tE = TD + DAY + 2 * HOUR;
    LS.record('7006', `📧 Booking invite emailed to mei@example.com on ${torontoDay(tC)}.`, tC);
    LS.record('7007', `📧 Booking invite emailed to mei@example.com on ${torontoDay(tE)}.`, tE);
    assert.equal(LS.inviteFacts(lead({ id: '7007', inviteSentAt: torontoDay(tE) }), LS.activityFor('7007'), tC + 7.2 * DAY).ep.three, true);
    // the person's earlier round was over before row B's invite (more than its 6 days): row B starts its own round
    const tF = TD - 7 * DAY, tG = TD + 2 * HOUR;
    LS.record('7008', `📧 Booking invite emailed to lin@example.com on ${torontoDay(tF)}.`, tF);
    LS.record('7009', `📧 Booking invite emailed to lin@example.com on ${torontoDay(tG)}.`, tG);
    assert.equal(LS.inviteFacts(lead({ id: '7009', inviteSentAt: torontoDay(tG) }), LS.activityFor('7009'), tG + DAY).ep.three, true);
  } finally { LS._reset(); }
}));

test('the notes copy reads the person\'s invites from a board read too (refresh), not only from the app\'s own writes', () => live(D, async () => {
  const tA = TD - DAY + 2 * HOUR, tB = TD + DAY + 5 * HOUR;
  const keep = { fetchPage: LS.io.fetchPage, now: LS.io.now };
  LS._reset();
  try {
    LS.io.now = () => tA + 7.2 * DAY;
    LS.io.fetchPage = async (page) => (page === 1 ? [
      { id: 'n2', item_id: '7102', created_at: iso(tB), text_body: `📧 Booking invite emailed to asha@example.com on ${torontoDay(tB)}.` },
      { id: 'n1', item_id: '7101', created_at: iso(tA), text_body: `📧 Booking invite emailed to asha@example.com on ${torontoDay(tA)}.` },
    ] : []);
    await LS.refresh({ full: true });
    assert.equal(LS.inviteFacts(lead({ id: '7102', inviteSentAt: torontoDay(tB) }), LS.activityFor('7102'), tA + 7.2 * DAY).ep.three, undefined);
  } finally { Object.assign(LS.io, keep); LS._reset(); }
}));

test('Monday reads in a dry run: one more candidate day, only for rounds on/after the start day', async () => {
  const day8 = (T) => T + 8 * DAY + 2 * HOUR;
  const reads = async (T, on) => {
    const w = world({ now: day8(T), invites: [T] });
    const run = () => BR.runOnce({ dryRun: true });
    const r = on ? await live(D, run) : await run();
    return { reads: w.reads, candidates: r.candidates };
  };
  assert.deepEqual(await reads(TD, false), { reads: 0, candidates: 0 });
  const on = await reads(TD, true);
  assert.equal(on.candidates, 1); assert.ok(on.reads > 0);
  assert.deepEqual(await reads(TD - DAY, true), { reads: 0, candidates: 0 }, 'a round before the start day: no new reads');
  // the lead page: day 10 after an invite on/after the start day pays the reads one day longer
  const w = world({ now: TD + 10.5 * DAY, invites: [TD] });
  assert.equal(await BR.describeForLead({ ...w.leads.L1 }), '');
  assert.equal(w.reads, 0);
  const line = await live(D, () => BR.describeForLead({ ...w.leads.L1 }));
  assert.ok(w.reads > 0);
  assert.match(line, /3rd not sent \(too late\)/);
});
