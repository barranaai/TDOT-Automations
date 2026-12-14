'use strict';

// Automatic cancel of consultations that are not ready — the RULES (pure).
// services/consultAutoCancelRules.js: the time math (Toronto, DST), who may be warned or
// cancelled at all, the decision, the note markers, the notes and the two DRAFT emails.
// Nothing here reaches Monday, Square, Graph, Documenso or email.

const test   = require('node:test');
const assert = require('node:assert/strict');

const R = require('../src/services/consultAutoCancelRules');

const H = 3600000, MIN = 60000;
const SLOT = '2026-12-20 14:00';                 // a Sunday, Toronto winter time (UTC-5)
const SLOT_MS = Date.parse('2026-12-20T19:00:00Z');
const at = (hoursBefore) => SLOT_MS - hoursBefore * H;

/** A lead the app MAY warn and cancel: booked + paid on the booking page, package sent, nothing done yet. */
function lead(over = {}) {
  return {
    id: '101', name: 'Asha Verma', fullName: 'Asha Verma', email: 'asha@example.com',
    bookingStatus: 'Booked', bookedSlot: SLOT, assignedConsultant: 'Shafoli',
    squareConsultTxnId: 'pay_1', squareBookingId: 'bk_1',
    consultOption: JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900 }),
    meetingType: 'Virtual', meetingLink: 'https://teams.example/join/1', zoomMeetingId: 'evt_1',
    consultAgreementSent: '2026-12-15', consultAgreementSigned: '', preConsultSubmitted: '',
    consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1' }),
    outcome: '', conversionStatus: 'Booked',
    ...over,
  };
}
const note = (id, text, atMs) => ({ id: String(id), text, at: atMs });
const SQ_OK = { state: 'ok' };
const PENDING = { state: 'pending' };
const sentNote = (reasons, sentAt, id = 2) => note(id, R.warnSentNote({ slot: SLOT, sentAtMs: sentAt, reasons, cutoffMs: at(24) }), sentAt);
const warned = (reasons = ['form', 'agreement'], sentAt = at(40)) => R.readMarkers([note(1, R.warnClaimNote({ slot: SLOT, email: 'a@b.c' }), sentAt - 1000), sentNote(reasons, sentAt)], SLOT);
/** decide with everything a fresh run would have. */
function dec(over = {}) {
  const m = over.markers || { warn: null, warnTries: 0, cancel: {} };
  return R.decide({ lead: lead(), now: at(40), fresh: true, notes: [], warn: m.warn, warnTries: m.warnTries, cancel: m.cancel, square: SQ_OK, docStatus: PENDING, ...over });
}

// ─── 1. Time math ────────────────────────────────────────────────────────────

test('time: the four marks are elapsed hours from the slot; the converter agrees with the two the app already has', () => {
  const t = R.timesOf(SLOT);
  assert.equal(t.slotMs, SLOT_MS);
  assert.equal(t.warnFromMs, SLOT_MS - 48 * H);
  assert.equal(t.cutoffMs, SLOT_MS - 24 * H);
  assert.equal(t.warnUntilMs, SLOT_MS - 30 * H);
  assert.equal(t.cancelUntilMs, SLOT_MS - 20 * H);
  assert.equal(R.formatToronto(SLOT_MS), SLOT);
  const post = require('../src/services/postConsultService').torontoSlotToUTC;
  for (const s of [SLOT, '2026-07-01 09:30', '2027-03-14 15:00', '2027-11-07 10:00', '2027-11-07 01:30', '2026-12-31 23:45', '2027-01-01 00:00']) {
    assert.equal(R.torontoSlotToUTC(s), post(s), s);
  }
});

test('time: a slot on the day the clocks change — the cutoff is exactly 24 elapsed hours, and its words show the right Toronto clock time', () => {
  // Spring forward: 2027-03-14 02:00 → 03:00. The slot is 15:00 EDT (19:00Z); 24 elapsed hours before is 14:00 EST the day before.
  const spring = R.timesOf('2027-03-14 15:00');
  assert.equal(spring.slotMs, Date.parse('2027-03-14T19:00:00Z'));
  assert.equal(spring.slotMs - spring.cutoffMs, 24 * H);
  assert.equal(R.formatToronto(spring.cutoffMs), '2027-03-13 14:00');
  assert.equal(R.timeWords(spring.cutoffMs), '2:00 p.m.');
  assert.equal(R.dayWords(spring.cutoffMs), 'Saturday, March 13');
  // Fall back: 2027-11-07 02:00 → 01:00. The slot is 10:00 EST (15:00Z); 24 elapsed hours before is 11:00 EDT the day before.
  const fall = R.timesOf('2027-11-07 10:00');
  assert.equal(fall.slotMs, Date.parse('2027-11-07T15:00:00Z'));
  assert.equal(fall.slotMs - fall.cutoffMs, 24 * H);
  assert.equal(R.formatToronto(fall.cutoffMs), '2027-11-06 11:00');
  assert.equal(R.timeWords(fall.cutoffMs), '11:00 a.m.');
  assert.equal(R.shortWhen(fall.cutoffMs), 'Sat, Nov 6 at 11:00 a.m.');
  // the warning email prints the cutoff from cutoffMs — never "the same time the day before"
  const mail = R.warningEmail({ lead: lead({ bookedSlot: '2027-03-14 15:00' }), reasons: ['agreement'], times: spring });
  assert.match(mail.html, /Saturday, March 13 at 2:00 p\.m\./);
  assert.match(mail.html, /Sunday, March 14 at 3:00 p\.m\./);
});

test('time: a time that does not exist (inside the skipped hour), a wrong shape or a non-date is never a slot', () => {
  assert.equal(R.timesOf('2027-03-14 02:30'), null, 'the hour the clocks skip does not round-trip');
  for (const bad of ['', null, undefined, '2026-12-20', '2026-12-20 14:00:00', '2026-12-20T14:00', '20/12/2026 14:00', '2026-13-45 14:00', '2026-12-20 25:00', 'tomorrow']) {
    assert.equal(R.timesOf(bad), null, JSON.stringify(bad));
  }
  assert.equal(R.eligibility(lead({ bookedSlot: '2027-03-14 02:30' }), { now: at(40) }).code, 'bad-slot');
  // The app's converter is an hour out in the first hours after the change (03:00-06:59 that morning): such a slot
  // does not round-trip, so it is "cannot be read" — never cancelled. From 07:00 on that day it is a real time again.
  assert.equal(R.timesOf('2027-03-14 03:30'), null);
  assert.ok(R.timesOf('2027-03-14 09:00'));
  assert.equal(R.timesOf('2027-03-14 09:00').slotMs, Date.parse('2027-03-14T13:00:00Z'));
});

// ─── 2. Phases ───────────────────────────────────────────────────────────────

test('phases: early / warn / wait / cancel / late at every boundary (±1 minute)', () => {
  const t = R.timesOf(SLOT);
  const ph = (h, plusMin = 0) => R.phaseOf(t, at(h) + plusMin * MIN);
  assert.equal(ph(48, -1), 'early');
  assert.equal(ph(48), 'warn');
  assert.equal(ph(48, 1), 'warn');
  assert.equal(ph(30, -1), 'warn');
  assert.equal(ph(30), 'warn', 'a warning sent exactly 6 hours before the cutoff still counts');
  assert.equal(ph(30, 1), 'wait');
  assert.equal(ph(24, -1), 'wait');
  assert.equal(ph(24), 'cancel');
  assert.equal(ph(24, 1), 'cancel');
  assert.equal(ph(20, -1), 'cancel');
  assert.equal(ph(20), 'cancel');
  assert.equal(ph(20, 1), 'late');
  assert.equal(ph(1), 'late');
});

// ─── 3. Eligibility ──────────────────────────────────────────────────────────

test('eligibility: the fixture lead passes every row (list copy, fresh read, and with Square asked)', () => {
  assert.deepEqual(R.eligibility(lead(), { now: at(40) }).reasons, ['form', 'agreement']);
  assert.equal(R.eligibility(lead(), { now: at(40) }).ok, true);
  assert.equal(R.eligibility(lead(), { now: at(40), fresh: true, notes: [] }).ok, true);
  assert.equal(R.eligibility(lead(), { now: at(40), fresh: true, notes: [], square: SQ_OK }).ok, true);
  assert.deepEqual(R.reasonsOf(lead({ preConsultSubmitted: 'Yes' })), ['agreement']);
  assert.deepEqual(R.reasonsOf(lead({ consultAgreementSigned: '2026-12-16' })), ['form']);
});

test('eligibility: one lead per row that fails ONLY that row', () => {
  const opt = (o) => JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, ...o });
  const cases = [
    ['not-booked',            { bookingStatus: 'Slot Held' }],
    ['not-booked',            { bookingStatus: 'Cancelled' }],
    ['not-booked',            { bookingStatus: '' }],
    ['test',                  { fullName: 'Test Client Seven', name: 'Test Client Seven' }],
    ['test',                  { name: 'E2E run 4' }],
    ['direct-client',         { directClient: 'Yes' }],
    ['direct-client',         { sourceChannel: 'Direct Retainer' }],
    ['direct-consult',        { directConsult: 'New' }],
    ['direct-consult',        { consultOption: opt({ directConsult: { kind: 'New', inSquare: true } }) }],
    ['direct-consult',        { consultOption: '{"directConsult": {"kind": "New"' }],   // unreadable, names the marker: fail closed
    ['moved-on',              { outcome: 'Follow-Up' }],
    ['moved-on',              { webinar: 'Yes' }],
    ['moved-on',              { retainerSent: '2026-12-16' }],
    ['moved-on',              { retainerSigned: '2026-12-16' }],
    ['moved-on',              { retainerPaid: '2026-12-16' }],
    ['moved-on',              { clientMasterItemId: '555' }],
    ['moved-on',              { conversionStatus: 'Retained' }],
    ['not-app-paid',          { squareConsultTxnId: '' }],
    ['not-app-paid',          { squareConsultTxnId: 'free-config' }],
    ['not-app-paid',          { squareConsultTxnId: '', consultPayment: JSON.stringify({ kind: 'waived', note: 'family friend of the office', by: 'Melanie', on: '2026-12-15' }) }],
    ['not-app-paid',          { squareConsultTxnId: '', consultPayment: JSON.stringify({ kind: 'cash', amountCents: 33900, by: 'Melanie', on: '2026-12-15' }) }],
    ['staff-recorded',        { consultPayment: JSON.stringify({ kind: 'cash', amountCents: 33900, by: 'Melanie', on: '2026-12-15' }) }],
    ['staff-recorded',        { consultOption: opt({ bookedByStaff: true }) }],
    ['staff-recorded',        { consultOption: '{"bookedByStaff": true, "x"' }],
    ['no-square-booking',     { squareBookingId: '  ' }],
    ['time-changed-by-hand',  { consultOption: opt({ meetingFor: { slot: '2026-12-19 10:00', consultant: 'Shafoli' } }) }],
    ['time-changed-by-hand',  { consultOption: opt({ meetingFor: { slot: SLOT, consultant: 'Shermin' } }) }],
    ['bad-slot',              { bookedSlot: 'next Tuesday' }],
    ['bad-slot',              { bookedSlot: '' }],
    ['past',                  { bookedSlot: '2026-12-18 10:00' }],
    ['no-meeting-link',       { meetingLink: '' }],
    ['ready',                 { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' }],
    ['package-not-sent',      { consultAgreementSent: '' }],
  ];
  for (const [code, over] of cases) {
    const r = R.eligibility(lead(over), { now: at(40) });
    assert.equal(r.ok, false, code);
    assert.equal(r.code, code, `${code}: ${JSON.stringify(over)}`);
    assert.ok(r.why && !/undefined/.test(r.why), `${code} has plain words`);
  }
  // a matching meetingFor (same slot, same consultant) is fine; in person needs no link
  assert.equal(R.eligibility(lead({ consultOption: opt({ meetingFor: { slot: SLOT, consultant: 'Shafoli' } }) }), { now: at(40) }).ok, true);
  assert.equal(R.eligibility(lead({ meetingType: 'In-person', meetingLink: '' }), { now: at(40) }).ok, true);
  assert.equal(R.eligibility(lead({ meetingType: 'Phone Call', meetingLink: '' }), { now: at(40) }).ok, true);
  assert.equal(R.eligibility(null, { now: at(40) }).code, 'not-booked');
});

test('eligibility: the rows that need the fresh lead and its notes (11b, 12, 12b, 12c, 13) — never checked on the list copy', () => {
  const fresh = (over, notes = []) => R.eligibility(lead(over), { now: at(40), fresh: true, notes });
  assert.equal(fresh({ consultCountersign: '' }).code, 'no-envelope');
  assert.equal(fresh({ consultCountersign: 'not json' }).code, 'no-envelope');
  assert.equal(fresh({ consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1', packageHeld: 'blank-address' }) }).code, 'package-held');
  assert.equal(fresh({ consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1', packagePending: '2026-12-15T10:00:00Z' }) }).code, 'package-held');
  assert.equal(fresh({ consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1', packageStalled: '2026-12-15T10:00:00Z' }) }).code, 'package-held');
  assert.equal(fresh({ consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1', packageEmailedAt: new Date(at(23)).toISOString() }) }).code, 'package-late');
  assert.equal(fresh({ consultCountersign: JSON.stringify({ clientEnvelopeId: 'env_1', packageEmailedAt: new Date(at(60)).toISOString() }) }).ok, true);
  assert.equal(fresh({}, [note(1, '⚠ <b>Consultation package email FAILED</b> — boom. The e-signature request DID reach the client.', at(60))]).code, 'package-email-failed');
  assert.equal(fresh({}, [note(1, '⚠ <b>Consultation package NOT sent automatically</b> (2 attempts) — boom.', at(60))]).code, 'package-email-failed');
  assert.equal(fresh({}, [note(1, '🚨 <b>Two clients are booked for the same time</b> — 2026-12-20 14:00 with Shafoli', at(60))]).code, 'time-in-doubt');
  assert.equal(fresh({}, [note(1, '💳 <b>Paid after the slot hold had expired</b> — the time was released', at(60))]).code, 'time-in-doubt');
  assert.equal(fresh({ email: ' ' }).code, 'no-email');
  // none of them is looked at on the list copy
  assert.equal(R.eligibility(lead({ consultCountersign: '', email: '' }), { now: at(40) }).ok, true);
});

test('eligibility 11b: the form note is the truth when the "submitted" flag was never written', () => {
  const formNote = note(5, '📝 <b>Pre-Consultation Form submitted</b><br>Country: India', at(50));
  const both = R.eligibility(lead(), { now: at(40), fresh: true, notes: [formNote] });
  assert.equal(both.ok, true);
  assert.deepEqual(both.reasons, ['agreement'], 'both missing + the form note → only the agreement is missing');
  const formOnly = R.eligibility(lead({ consultAgreementSigned: '2026-12-16' }), { now: at(40), fresh: true, notes: [formNote] });
  assert.equal(formOnly.ok, false);
  assert.equal(formOnly.code, 'form-in-notes');
  const d = R.decide({ lead: lead({ consultAgreementSigned: '2026-12-16' }), now: at(24), fresh: true, notes: [formNote], warn: warned(['form']).warn, warnTries: 1, cancel: {}, square: SQ_OK });
  assert.equal(d.action, 'none', 'never a cancel for the form while that note exists');
  assert.equal(d.code, 'form-in-notes');
});

test('eligibility 14: what Square says — missing, cancelled (both names), another time, could not be asked', () => {
  const iso = new Date(SLOT_MS).toISOString();
  assert.deepEqual(R.squareStateOf({ status: 'ACCEPTED', start_at: iso }, SLOT_MS), { state: 'ok' });
  assert.deepEqual(R.squareStateOf({ status: 'ACCEPTED', start_at: new Date(SLOT_MS + 30000).toISOString() }, SLOT_MS), { state: 'ok' }, '60 seconds of slack');
  assert.deepEqual(R.squareStateOf(null, SLOT_MS), { state: 'missing' });
  for (const st of ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW', 'cancelled_by_customer']) {
    assert.deepEqual(R.squareStateOf({ status: st, start_at: iso }, SLOT_MS), { state: 'cancelled' }, st);
  }
  assert.deepEqual(R.squareStateOf({ status: 'ACCEPTED', start_at: new Date(SLOT_MS + H).toISOString() }, SLOT_MS), { state: 'differs' });
  assert.deepEqual(R.squareStateOf({ status: 'ACCEPTED' }, SLOT_MS), { state: 'differs' }, 'no start time = not proven the same');
  const e = (square) => R.eligibility(lead(), { now: at(40), fresh: true, notes: [], square }).code;
  assert.equal(e({ state: 'missing' }), 'square-missing');
  assert.equal(e({ state: 'cancelled' }), 'square-already-cancelled');
  assert.equal(e({ state: 'differs' }), 'square-time-differs');
  assert.equal(e({ state: 'unknown' }), 'square-unchecked', 'the GET threw');
  assert.equal(e(null), 'square-unchecked');
  assert.equal(R.whyOf('square-time-differs'), 'The time in Square is not the time on the lead. Nothing was done.');
  // the same list as the Square service, and the same test-name rule as the reports
  assert.deepEqual([...R.SQUARE_TERMINAL], [...require('../src/services/squareBookingsService').TERMINAL_BOOKING_STATUSES]);
  assert.equal(R.TEST_NAME_RE.source, require('../src/services/kpiService').TEST_NAME_RE.source);
  assert.equal(R.TEST_NAME_RE.flags, require('../src/services/kpiService').TEST_NAME_RE.flags);
});

test('Documenso answer: completed = signed, ONLY "pending" = pending, a draft / cancelled / declined / deleted one = not signable, nothing readable = unknown', () => {
  assert.deepEqual(R.docStateOf({ status: 'COMPLETED', createdAt: '2026-12-15T10:00:00Z' }), { state: 'signed', createdAtMs: Date.parse('2026-12-15T10:00:00Z') });
  assert.deepEqual(R.docStateOf({ status: 'PENDING' }), { state: 'pending' });
  for (const status of ['REJECTED', 'CANCELLED', 'DRAFT', 'SOMETHING_NEW']) assert.deepEqual(R.docStateOf({ status }), { state: 'not-signable' }, status);
  assert.deepEqual(R.docStateOf({ status: 'PENDING', deletedAt: '2026-12-16T10:00:00Z' }), { state: 'not-signable' });
  // the status may sit under `document` (the same two places consultAgreementService reads)
  assert.deepEqual(R.docStateOf({ document: { status: 'COMPLETED' } }), { state: 'signed' });
  assert.deepEqual(R.docStateOf({ document: { status: 'pending', createdAt: '2026-12-15T10:00:00Z' } }), { state: 'pending', createdAtMs: Date.parse('2026-12-15T10:00:00Z') });
  assert.deepEqual(R.docStateOf({ document: { status: 'CANCELLED' } }), { state: 'not-signable' });
  assert.deepEqual(R.docStateOf(null), { state: 'unknown' });
  assert.deepEqual(R.docStateOf({}), { state: 'unknown' });
});

// ─── 4. decide ───────────────────────────────────────────────────────────────

test('decide: what each read still owes — the list copy is never enough, then Square, then Documenso', () => {
  const snap = R.decide({ lead: lead(), now: at(40), fresh: false, warn: null, warnTries: 0, cancel: {} });
  assert.equal(snap.action, 'none'); assert.equal(snap.needs, 'fresh');
  const noSq = dec({ square: undefined });
  assert.equal(noSq.action, 'none'); assert.equal(noSq.needs, 'square');
  const noDoc = dec({ docStatus: undefined });
  assert.equal(noDoc.action, 'none'); assert.equal(noDoc.needs, 'doc');
  // the agreement is not a reason → Documenso is never asked
  const formOnly = dec({ lead: lead({ consultAgreementSigned: '2026-12-16' }), docStatus: undefined });
  assert.equal(formOnly.action, 'warn'); assert.deepEqual(formOnly.reasons, ['form']);
  // a cancel-phase snapshot lead also needs the fresh read
  assert.equal(R.decide({ lead: lead(), now: at(24), fresh: false, warn: null, warnTries: 0, cancel: {} }).needs, 'fresh');
  // early / late / ready / ineligible never ask for a read
  for (const d of [
    R.decide({ lead: lead(), now: at(50), fresh: false }),
    R.decide({ lead: lead(), now: at(10), fresh: false }),
    R.decide({ lead: lead({ preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' }), now: at(40), fresh: false }),
    R.decide({ lead: lead({ directConsult: 'New' }), now: at(40), fresh: false }),
  ]) assert.equal(d.needs, undefined, d.code);
});

test('decide: the warning — in the window, once, at most two tries, never on a guess', () => {
  const w = dec();
  assert.equal(w.action, 'warn'); assert.deepEqual(w.reasons, ['form', 'agreement']); assert.equal(w.phase, 'warn');
  assert.equal(w.times.cutoffMs, at(24));
  // booked 40 hours ahead → warned at once; booked 29 hours ahead → never
  assert.equal(dec({ now: at(40) }).action, 'warn');
  const late = dec({ now: at(29) });
  assert.equal(late.action, 'none'); assert.equal(late.code, 'not-warned-in-time');
  assert.equal(dec({ now: at(49) }).code, 'early');
  // already warned
  const again = dec({ markers: warned(), now: at(36) });
  assert.equal(again.action, 'none'); assert.equal(again.code, 'warned');
  assert.equal(R.decide({ lead: lead(), now: at(36), fresh: false, warn: warned().warn, warnTries: 1, cancel: {} }).code, 'warned', 'a remembered warning needs no read');
  // one failed try → tried again; two → gave up
  const claim = (id, t) => note(id, R.warnClaimNote({ slot: SLOT, email: 'a@b.c' }), t);
  const fail = (id, t) => note(id, R.warnFailedNote({ slot: SLOT, error: new Error('mail down') }), t);
  const one = R.readMarkers([claim(1, at(45)), fail(2, at(45) + 1000)], SLOT);
  assert.equal(dec({ markers: one }).action, 'warn');
  const two = R.readMarkers([claim(1, at(45)), fail(2, at(45) + 1000), claim(3, at(44)), fail(4, at(44) + 1000)], SLOT);
  const gaveUp = dec({ markers: two });
  assert.equal(gaveUp.action, 'skip'); assert.equal(gaveUp.code, 'warn-gave-up');
  // a claim with no "sent" and no "did not go out": no second email, and never a cancel
  const unc = R.readMarkers([claim(1, at(45))], SLOT);
  assert.equal(unc.warn.unconfirmed, true);
  const u1 = dec({ markers: unc });
  assert.equal(u1.action, 'skip'); assert.equal(u1.code, 'warn-unconfirmed');
  const u2 = dec({ markers: unc, now: at(24) });
  assert.equal(u2.action, 'skip'); assert.equal(u2.code, 'warn-unconfirmed');
  assert.equal(dec({ markers: unc, now: at(27) }).action, 'none');
  // Documenso could not be asked → nothing on a guess
  const unk = dec({ docStatus: { state: 'unknown' } });
  assert.equal(unk.action, 'skip'); assert.equal(unk.code, 'agreement-unchecked');
  assert.match(unk.why, /checked again at the next run/);
  // ready → nothing
  const ready = dec({ lead: lead({ preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' }) });
  assert.equal(ready.action, 'none'); assert.equal(ready.code, 'ready');
});

test('decide: not warned in time — no sent note, sent later than 30 hours before, a failed note, or a claim only', () => {
  const claim = note(1, R.warnClaimNote({ slot: SLOT, email: 'a@b.c' }), at(45));
  const fail = note(2, R.warnFailedNote({ slot: SLOT, error: 'x' }), at(45) + 1000);
  const cases = [
    ['no note at all', { warn: null, warnTries: 0, cancel: {} }, 'not-warned-in-time'],
    ['sent 29h before', warned(['form', 'agreement'], at(29)), 'not-warned-in-time'],
    ['failed note', R.readMarkers([claim, fail], SLOT), 'not-warned-in-time'],
    ['claim only', R.readMarkers([claim], SLOT), 'warn-unconfirmed'],
  ];
  for (const [name, markers, code] of cases) {
    const d = dec({ markers, now: at(24) });
    assert.equal(d.action, 'skip', name);
    assert.equal(d.code, code, name);
    const w = dec({ markers, now: at(26) });
    assert.equal(w.action, 'none', `${name} (waiting)`);
  }
  assert.match(R.whyOf('not-warned-in-time'), /at least 6 hours before the 24-hour mark/);
  // warned exactly 30h before counts; the wait phase then says "waiting"
  assert.equal(dec({ markers: warned(['form', 'agreement'], at(30)), now: at(24) }).action, 'cancel');
  assert.equal(dec({ markers: warned(), now: at(26) }).code, 'waiting');
  // past the window: never started
  const gone = dec({ markers: warned(), now: at(20) + MIN });
  assert.equal(gone.action, 'none'); assert.equal(gone.code, 'window-passed');
});

test('decide: the cancel — a proven warning, only for what the warning named, never for an agreement sent again', () => {
  const c = dec({ markers: warned(), now: at(24) });
  assert.equal(c.action, 'cancel'); assert.deepEqual(c.reasons, ['form', 'agreement']); assert.equal(c.phase, 'cancel');
  assert.equal(dec({ markers: warned(), now: at(20) }).action, 'cancel', 'the last minute of the window');
  // Square and Documenso are asked again before a cancel
  assert.equal(dec({ markers: warned(), now: at(24), square: undefined }).needs, 'square');
  assert.equal(dec({ markers: warned(), now: at(24), docStatus: undefined }).needs, 'doc');
  assert.equal(dec({ markers: warned(), now: at(24), square: { state: 'differs' } }).code, 'square-time-differs');
  assert.equal(dec({ markers: warned(), now: at(24), docStatus: { state: 'unknown' } }).code, 'agreement-unchecked');
  // warned for the form; now only the agreement is missing
  const other = dec({ markers: warned(['form']), now: at(24), lead: lead({ preConsultSubmitted: 'Yes' }) });
  assert.equal(other.action, 'skip'); assert.equal(other.code, 'not-warned-for-this');
  // warned for both; the form came in → cancelled for the agreement only
  const part = dec({ markers: warned(), now: at(24), lead: lead({ preConsultSubmitted: 'Yes' }) });
  assert.equal(part.action, 'cancel'); assert.deepEqual(part.reasons, ['agreement']);
  // warned for the form only, both missing now → cancelled for the form only
  const formOnly = dec({ markers: warned(['form']), now: at(24) });
  assert.equal(formOnly.action, 'cancel'); assert.deepEqual(formOnly.reasons, ['form']);

  // the agreement was sent again after the warning: three ways to know
  const onlyAgreement = lead({ preConsultSubmitted: 'Yes' });
  const newer = dec({ markers: warned(), now: at(24), lead: onlyAgreement, docStatus: { state: 'pending', createdAtMs: at(35) } });
  assert.equal(newer.action, 'skip'); assert.equal(newer.code, 'agreement-sent-again');
  const older = dec({ markers: warned(), now: at(24), lead: onlyAgreement, docStatus: { state: 'pending', createdAtMs: at(100) } });
  assert.equal(older.action, 'cancel');
  const otherEnv = dec({ markers: warned(), now: at(24), lead: onlyAgreement, envelopeAtWarn: 'env_0' });
  assert.equal(otherEnv.code, 'agreement-sent-again');
  assert.equal(dec({ markers: warned(), now: at(24), lead: onlyAgreement, envelopeAtWarn: 'env_1' }).action, 'cancel');
  const laterDay = dec({ markers: warned(), now: at(24), lead: lead({ preConsultSubmitted: 'Yes', consultAgreementSent: '2026-12-19' }) });
  assert.equal(laterDay.code, 'agreement-sent-again', 'warned on 12-18 (Toronto), sent again on 12-19');
  // with the form also missing, the cancel goes on for the form alone
  const both = dec({ markers: warned(), now: at(24), docStatus: { state: 'pending', createdAtMs: at(35) } });
  assert.equal(both.action, 'cancel'); assert.deepEqual(both.reasons, ['form']);
});

test('decide: Documenso says signed — the agreement is never a reason (both → form only; agreement only → nothing)', () => {
  const signed = { state: 'signed' };
  const w = dec({ docStatus: signed });
  assert.equal(w.action, 'warn'); assert.deepEqual(w.reasons, ['form']); assert.equal(w.signedLive, true);
  const none = dec({ docStatus: signed, lead: lead({ preConsultSubmitted: 'Yes' }) });
  assert.equal(none.action, 'none'); assert.equal(none.code, 'signed-live'); assert.equal(none.signedLive, true);
  const c = dec({ markers: warned(), now: at(24), docStatus: signed });
  assert.equal(c.action, 'cancel'); assert.deepEqual(c.reasons, ['form']); assert.equal(c.signedLive, true);
  const c2 = dec({ markers: warned(), now: at(24), docStatus: signed, lead: lead({ preConsultSubmitted: 'Yes' }) });
  assert.equal(c2.action, 'none'); assert.equal(c2.code, 'signed-live');
});

test('decide: a cancel that already started — resume while the lead is still Booked; left alone once it is done', () => {
  const claimed = { claimed: true, emailed: false, done: false, recorded: false };
  const snap = R.decide({ lead: lead(), now: at(23), fresh: false, cancel: claimed });
  assert.equal(snap.needs, 'fresh');
  const r = R.decide({ lead: lead(), now: at(23), fresh: true, notes: [], cancel: claimed });
  assert.equal(r.action, 'resume'); assert.equal(r.code, 'resume');
  // also after the window (a cancel the client may already know about is finished, not dropped) …
  assert.equal(R.decide({ lead: lead(), now: at(5), fresh: true, notes: [], cancel: { ...claimed, emailed: true } }).action, 'resume');
  // … and for a lead that is no longer eligible on paper (Square id cleared by the half-done cancel)
  assert.equal(R.decide({ lead: lead({ squareBookingId: '' }), now: at(23), fresh: true, notes: [], cancel: claimed }).action, 'resume');
  // the done note without "Booking Status set" (the Monday write failed) → still to finish
  assert.equal(R.decide({ lead: lead(), now: at(23), fresh: true, notes: [], cancel: { claimed: true, emailed: true, done: true, recorded: false } }).action, 'resume');
  // no longer Booked
  const done = R.decide({ lead: lead({ bookingStatus: 'Cancelled' }), now: at(23), fresh: true, notes: [], cancel: { claimed: true, emailed: true, done: true, recorded: true } });
  assert.equal(done.action, 'none'); assert.equal(done.code, 'done');
  const moved = R.decide({ lead: lead({ bookingStatus: '' }), now: at(23), fresh: true, notes: [], cancel: claimed });
  assert.equal(moved.action, 'none'); assert.equal(moved.code, 'already-claimed');
  // cancelled, recorded, then put back to Booked by hand → the app leaves it alone for this slot
  const back = R.decide({ lead: lead(), now: at(23), fresh: true, notes: [], cancel: { claimed: true, emailed: true, done: true, recorded: true } });
  assert.equal(back.action, 'none'); assert.equal(back.code, 'done');
  // the slot has passed → nothing to resume
  assert.equal(R.decide({ lead: lead(), now: SLOT_MS + H, fresh: true, notes: [], cancel: claimed }).code, 'past');
});

// ─── 5 + 6. Markers ──────────────────────────────────────────────────────────

test('readMarkers: only a "was sent" note proves a warning — with its reasons and the send time written in it', () => {
  const sentAt = Date.parse('2026-12-18T19:10:00Z');   // 14:10 Toronto
  const body = R.warnSentNote({ slot: SLOT, sentAtMs: sentAt, reasons: ['form', 'agreement'], cutoffMs: at(24) });
  assert.equal(body, '✅ <b>Not-ready warning was sent for 2026-12-20 14:00</b> (sent 2026-12-18 14:10, Toronto time). Still missing: the pre-consultation form and the signed consultation agreement. The client was told to finish by Sat, Dec 19 at 2:00 p.m. — after that the app cancels the consultation.');
  // the note itself was posted hours later (a retry): the written time wins
  const m = R.readMarkers([note(9, body, sentAt + 5 * H)], SLOT);
  assert.deepEqual(m.warn, { at: sentAt, ok: true, reasons: ['form', 'agreement'] });
  assert.deepEqual(R.readMarkers([note(9, R.warnSentNote({ slot: SLOT, sentAtMs: sentAt, reasons: ['agreement'], cutoffMs: at(24) }), sentAt)], SLOT).warn.reasons, ['agreement']);
  assert.deepEqual(R.readMarkers([note(9, R.warnSentNote({ slot: SLOT, sentAtMs: sentAt, reasons: ['form'], cutoffMs: at(24) }), sentAt)], SLOT).warn.reasons, ['form']);
  // Monday's text_body (tags gone) reads the same
  assert.deepEqual(R.readMarkers([note(9, body.replace(/<[^>]+>/g, ''), sentAt)], SLOT).warn, m.warn);

  const claim = (id, t) => note(id, R.warnClaimNote({ slot: SLOT, email: 'a@b.c' }), t);
  const fail = (id, t) => note(id, R.warnFailedNote({ slot: SLOT, error: 'x' }), t);
  const only = R.readMarkers([claim(1, at(45))], SLOT);
  assert.equal(only.warn.ok, false); assert.equal(only.warn.unconfirmed, true); assert.equal(only.warnTries, 1);
  assert.deepEqual(only.warnClaimIds, ['1']);
  const mixed = R.readMarkers([claim(3, at(44)), fail(2, at(45) + 1000), claim(1, at(45))], SLOT);
  assert.equal(mixed.warn.ok, false, 'two claims + one failure and no sent note = NOT warned');
  assert.equal(mixed.warnTries, 2);
  assert.equal(mixed.warn.unconfirmed, true, 'the second claim has no answer');
  const failed = R.readMarkers([claim(1, at(45)), fail(2, at(45) + 1000)], SLOT);
  assert.equal(failed.warn.ok, false); assert.equal(failed.warn.unconfirmed, undefined);
  assert.equal(R.readMarkers([], SLOT).warn, null);
  assert.equal(R.readMarkers(null, SLOT).warnTries, 0);
  assert.equal(R.readMarkers([claim(1, at(45))], 'junk').warn, null);
});

test('readMarkers: a slot changed after the warning — the notes for the old slot do not count', () => {
  const old = [
    note(1, R.warnClaimNote({ slot: SLOT, email: 'a@b.c' }), at(45)),
    sentNote(['form', 'agreement'], at(45) + 1000),
    note(3, R.cancelClaimNote({ slot: SLOT }), at(24)),
    note(4, R.cancelEmailNote({ slot: SLOT, email: 'a@b.c' }), at(24) + 1000),
    note(5, R.cancelDoneNote({ slot: SLOT, reasons: ['form'], steps: { monday: { ok: true } } }), at(24) + 2000),
  ];
  const here = R.readMarkers(old, SLOT);
  assert.equal(here.warn.ok, true);
  assert.deepEqual(here.cancel, { claimed: true, emailed: true, done: true, recorded: true });
  assert.deepEqual(here.cancelClaimIds, ['3']);
  const moved = R.readMarkers(old, '2026-12-22 14:00');
  assert.equal(moved.warn, null); assert.equal(moved.warnTries, 0);
  assert.deepEqual(moved.cancel, { claimed: false, emailed: false, done: false, recorded: false });
  // a done note whose Monday step failed is "done" but not "recorded"
  const half = R.readMarkers([note(5, R.cancelDoneNote({ slot: SLOT, reasons: ['form'], steps: { square: { ok: true, did: 'cancelled' }, monday: { ok: false, text: 'limit' } } }), at(24))], SLOT);
  assert.deepEqual(half.cancel, { claimed: false, emailed: false, done: true, recorded: false });
});

test('markers: no marker contains another, and none reads as any other note the app looks for', () => {
  const marks = Object.entries(R.MARKS).map(([name, fn]) => [name, fn(SLOT)]);
  assert.equal(marks.length, 6);
  assert.deepEqual(marks.map(([, t]) => t), [
    'Not-ready warning is being emailed for 2026-12-20 14:00',
    'Not-ready warning was sent for 2026-12-20 14:00',
    'Not-ready warning did not go out for 2026-12-20 14:00',
    'Automatic cancel started for 2026-12-20 14:00',
    'Cancel email is being sent for 2026-12-20 14:00',
    'Consultation cancelled by the app for 2026-12-20 14:00',
  ]);
  for (const [a, ta] of marks) for (const [b, tb] of marks) if (a !== b) assert.ok(!ta.includes(tb), `${a} contains ${b}`);

  const bodies = {
    warnClaim: R.warnClaimNote({ slot: SLOT, email: 'asha@example.com' }),
    warnSent: R.warnSentNote({ slot: SLOT, sentAtMs: at(40), reasons: ['form', 'agreement'], cutoffMs: at(24) }),
    warnFailed: R.warnFailedNote({ slot: SLOT, error: new Error('Graph 503') }),
    cancelClaim: R.cancelClaimNote({ slot: SLOT }),
    cancelEmail: R.cancelEmailNote({ slot: SLOT, email: 'asha@example.com' }),
    cancelDone: R.cancelDoneNote({ slot: SLOT, consultant: 'Shafoli', reasons: ['form', 'agreement'], warnedAtMs: at(40), paidCents: 33900,
      steps: { square: { ok: false, text: 'boom' }, meeting: { ok: false, text: 'boom' }, monday: { ok: false, text: 'boom' } } }),
    cancelDoneOk: R.cancelDoneNote({ slot: SLOT, consultant: 'Shafoli', reasons: ['form'], warnedAtMs: at(40), paidCents: 33900,
      steps: { square: { ok: true, did: 'cancelled' }, meeting: { ok: true }, monday: { ok: true } } }),
    cancelEmailFailed: R.cancelEmailFailedNote({ slot: SLOT, error: 'x' }),
    cancelStopped: R.cancelStoppedNote({ slot: SLOT }),
  };
  // each note carries its own marker and no other
  const own = { warnClaim: 'WARN_CLAIM_MARK', warnSent: 'WARN_SENT_MARK', warnFailed: 'WARN_FAIL_MARK', cancelClaim: 'CANCEL_CLAIM_MARK', cancelEmail: 'CANCEL_EMAIL_MARK', cancelDone: 'CANCEL_DONE_MARK', cancelDoneOk: 'CANCEL_DONE_MARK' };
  for (const [name, body] of Object.entries(bodies)) {
    const text = body.replace(/<[^>]+>/g, '');
    for (const [mark, t] of marks) assert.equal(text.includes(t), own[name] === mark, `${name} / ${mark}`);
  }

  const NA = require('../src/services/needsAttentionService');
  const resume = require('../src/services/onboardingResumeService');
  const LS = require('../src/services/leadStatusService');
  const BR = require('../src/services/bookingRemindersService');
  const INVITE_RE = /Booking invite emailed|Booking invite email WAS DELIVERED/i;
  const now = new Date(at(24)).toISOString();
  for (const [name, body] of Object.entries(bodies)) {
    const text = body.replace(/<[^>]+>/g, '');
    for (const [k, re] of Object.entries(NA.NOTE)) assert.ok(!re.test(text) && !re.test(body), `${name} must not read as "${k}"`);
    const r = resume.readNotes([{ created_at: now, text_body: text, body }]);
    assert.equal(r.heldAt, 0, name); assert.equal(r.resumedAt, 0, name); assert.deepEqual(r.evidence, [], name);
    assert.equal(NA.newestPaymentNote(NA.caseNotes([{ id: 'y', created_at: now, text_body: text }])), null, name);
    assert.ok(!INVITE_RE.test(text), name);
    for (const n of [1, 2, 3]) for (const f of [BR.claimText, BR.failText, BR.copyText]) assert.ok(!text.includes(f(n)), name);
    assert.ok(!/⏰ 24h reminder sent|⏰ 1h reminder sent|📋 pre-consult chase sent|post-consult-nudge|checklist-blocked|tdot-onb-report/.test(body), name);
    assert.ok(![R.FORM_NOTE_TEXT, ...R.PACKAGE_FAIL_TEXTS, ...R.TIME_IN_DOUBT_TEXTS].some((w) => text.includes(w)), `${name} must not read as a form / package / time note`);
    if (typeof LS.classify === 'function') assert.equal(LS.classify(text).kind, '', name);
  }
});

test('clientToldCancelled: the cancel-email marker or the done marker for THIS slot — a claim alone says nothing to the client', () => {
  assert.equal(R.clientToldCancelled(R.cancelEmailNote({ slot: SLOT, email: 'a@b.c' }), SLOT), true);
  assert.equal(R.clientToldCancelled(R.cancelDoneNote({ slot: SLOT, reasons: ['form'], steps: {} }), SLOT), true);
  assert.equal(R.clientToldCancelled(R.cancelClaimNote({ slot: SLOT }), SLOT), false);
  assert.equal(R.clientToldCancelled(R.warnSentNote({ slot: SLOT, sentAtMs: at(40), reasons: ['form'], cutoffMs: at(24) }), SLOT), false);
  assert.equal(R.clientToldCancelled(R.cancelEmailNote({ slot: SLOT, email: 'a@b.c' }), '2026-12-22 14:00'), false, 'another slot');
  assert.equal(R.clientToldCancelled(R.cancelStoppedNote({ slot: SLOT }), SLOT), false);
  assert.equal(R.clientToldCancelled('', SLOT), false);
  assert.equal(R.clientToldCancelled(null, ''), false);
});

// ─── 7. Words ────────────────────────────────────────────────────────────────

test('words: the reasons, in every place they are said', () => {
  assert.equal(R.reasonWords(['form']), 'the pre-consultation form was not filled in');
  assert.equal(R.reasonWords(['agreement']), 'the consultation agreement was not signed');
  assert.equal(R.reasonWords(['agreement', 'form']), 'the pre-consultation form was not filled in, and the consultation agreement was not signed');
  assert.equal(R.missingWords(['form', 'agreement']), 'the pre-consultation form and the signed consultation agreement');
  assert.equal(R.reasonWords(['junk']), '');
  assert.equal(R.rebookWords({ directOn: true }), 'To book again: book the time in Square, then add it with "＋ Direct consultation" (leave "Use this lead" off; for payment choose the Square one if the first payment is kept).');
  assert.equal(R.rebookWords({ directOn: false }), 'To book again: book the new time in Square and tell the admin — the app cannot add it yet.');
  assert.equal(R.rebookWords(), R.rebookWords({ directOn: true }));
  assert.equal(R.cancelReasonText({ reasons: ['form', 'agreement'], atMs: Date.parse('2026-12-19T19:08:00Z'), steps: {} }),
    'Not ready 24 hours before: form not filled in; agreement not signed. Cancelled by the app on 2026-12-19 14:08.');
  assert.equal(R.cancelReasonText({ reasons: ['agreement'], atMs: Date.parse('2026-12-19T19:08:00Z'), steps: { square: { ok: false, text: 'x' }, meeting: { ok: false, text: 'y' }, monday: { ok: true } } }),
    'Not ready 24 hours before: agreement not signed. Cancelled by the app on 2026-12-19 14:08. To do by hand: Square, Teams.');
  assert.ok(R.cancelReasonText({ reasons: ['form', 'agreement'], atMs: at(24), steps: { square: { ok: false }, meeting: { ok: false } } }).length <= 250);
  for (const [code, why] of Object.entries(R.WHY)) { assert.ok(why && /[.]$/.test(why), code); assert.ok(!/credit/i.test(why), code); }
});

test('the warning email (DRAFT): what is missing, the cutoff as a Toronto time, one or two things, every value escaped', () => {
  const times = R.timesOf(SLOT);
  const url = 'https://app.example/consult/101?t=abc&x=1';
  const both = R.warningEmail({ lead: lead({ fullName: '<b>Asha</b> Verma' }), reasons: ['form', 'agreement'], times, formUrl: url });
  assert.equal(both.to, 'asha@example.com');
  assert.equal(both.subject, 'Please finish before your TDOT consultation on Sunday, December 20');
  assert.equal(both.replyTo, 'info@tdotimm.com');
  assert.deepEqual(both.tag, { leadId: '101', kind: 'consult-cancel-warning' });
  assert.match(both.html, /^<p>Hi &lt;b&gt;Asha&lt;\/b&gt;,<\/p>/);
  assert.ok(!both.html.includes('<b>Asha'));
  assert.match(both.html, /is on <b>Sunday, December 20 at 2:00 p\.m\.<\/b> \(Toronto time\)/);
  assert.match(both.html, /we still need these two things from you:/);
  assert.match(both.html, /<b>Your pre-consultation form\.<\/b> <a href="https:\/\/app\.example\/consult\/101\?t=abc&amp;x=1">Complete the form<\/a>/);
  assert.match(both.html, /<b>Your signed consultation agreement\.<\/b> We emailed it to you for signature\. Please look for that email in your inbox \(and your spam folder\) and sign it\./);
  assert.match(both.html, /Please finish by <b>Saturday, December 19 at 2:00 p\.m\.<\/b> \(Toronto time\)\. That is 24 hours before your consultation\. If they are not done by then, your consultation will be cancelled\./);
  assert.match(both.html, /If you need any help, just reply to this email\./);

  const form = R.warningEmail({ lead: lead(), reasons: ['form'], times, formUrl: url });
  assert.match(form.html, /we still need this from you:/);
  assert.match(form.html, /If it is not done by then/);
  assert.ok(!/signed consultation agreement/.test(form.html));
  const agr = R.warningEmail({ lead: lead(), reasons: ['agreement'], times });
  assert.ok(!/pre-consultation form/.test(agr.html));
  assert.ok(!/Complete the form/.test(agr.html));
  assert.equal(R.warningEmail({ lead: lead({ fullName: '', name: '' }), reasons: ['agreement'], times }).html.startsWith('<p>Hi there,</p>'), true);

  // never a dead link, never an email about nothing
  assert.throws(() => R.warningEmail({ lead: lead(), reasons: ['form'], times }), /no link/);
  assert.throws(() => R.warningEmail({ lead: lead(), reasons: [], times }), /nothing is missing/);
  assert.throws(() => R.warningEmail({ lead: lead(), reasons: ['form'], times: null, formUrl: url }), /time/);
});

test('the cancel email (DRAFT): cancelled, what was missing, contact info@ — nothing about money or how to book again', () => {
  const times = R.timesOf(SLOT);
  const both = R.cancelEmail({ lead: lead({ fullName: 'Asha <i>V</i>' }), reasons: ['form', 'agreement'], times });
  assert.equal(both.to, 'asha@example.com');
  assert.equal(both.subject, 'Your TDOT consultation on Sunday, December 20 was cancelled');
  assert.equal(both.replyTo, 'info@tdotimm.com');
  assert.deepEqual(both.tag, { leadId: '101', kind: 'consult-cancelled' });
  assert.match(both.html, /We are sorry to tell you that your consultation on <b>Sunday, December 20 at 2:00 p\.m\.<\/b> \(Toronto time\) was cancelled\./);
  assert.match(both.html, /We did not receive your pre-consultation form and your signed consultation agreement by 24 hours before the consultation\./);
  assert.match(both.html, /please contact us at <a href="mailto:info@tdotimm\.com">info@tdotimm\.com<\/a> and we will be glad to help\./);
  assert.match(R.cancelEmail({ lead: lead(), reasons: ['form'], times }).html, /We did not receive your pre-consultation form by 24 hours/);
  assert.match(R.cancelEmail({ lead: lead(), reasons: ['agreement'], times }).html, /We did not receive your signed consultation agreement by 24 hours/);
  assert.throws(() => R.cancelEmail({ lead: lead(), reasons: [], times }), /no reason/);

  const notice = require('../src/utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' });
  const mails = [both, R.warningEmail({ lead: lead(), reasons: ['form', 'agreement'], times, formUrl: 'https://x.example/f' })];
  for (const m of mails) {
    assert.ok(m.html.endsWith(`<p>Thank you,<br>TDOT Immigration</p>${notice}`), 'signed "TDOT Immigration", then the house reply notice');
    const text = m.html.replace(/<[^>]+>/g, ' ');
    assert.ok(!/refund|\$|fee\b|paid|payment|policy|rebook|book again|Square|Direct consultation/i.test(text), m.subject);
    assert.ok(!/credit/i.test(text));
    assert.ok(!m.html.includes('`') && !m.html.includes('${') && !/undefined|NaN|null/.test(m.html), m.subject);
    assert.ok(!/env_1|bk_1|pay_1|evt_1/.test(m.html), 'no ids');
  }
});

test('the cancel note is built from what really happened — nothing is a fixed line', () => {
  const base = { slot: SLOT, consultant: 'Shafoli', reasons: ['form', 'agreement'], warnedAtMs: Date.parse('2026-12-18T19:10:00Z'), paidCents: 33900 };
  const all = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'cancelled' }, meeting: { ok: true }, monday: { ok: true } } });
  assert.deepEqual(all.split('<br>'), [
    '🚫 <b>Consultation cancelled by the app for 2026-12-20 14:00</b> (Toronto time) with Shafoli.',
    'It was not ready 24 hours before: the pre-consultation form was not filled in, and the consultation agreement was not signed.',
    'The client was warned by email on Fri, Dec 18 at 2:10 p.m.',
    'Done: Square appointment cancelled · Teams meeting deleted · Booking Status set to Cancelled.',
    'The client is being emailed that it is cancelled.',
    'No refund was made. The client paid $339.00 (incl. HST) online — decide: refund in Square, or book them again.',
    'The email to the client does not mention the fee.',
    'The client&#39;s booking link is closed. To book again: book the time in Square, then add it with &quot;＋ Direct consultation&quot; (leave &quot;Use this lead&quot; off; for payment choose the Square one if the first payment is kept).'.replace('The client&#39;s', 'The client\'s'),
    'If the client signs the agreement later, the consultant may get a countersign request — ignore it unless the client is booked again.',
  ]);
  assert.ok(!/To do by hand/.test(all));

  // in person / phone: no Teams words anywhere
  const inPerson = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'cancelled' }, monday: { ok: true } } });
  assert.ok(!/Teams|meeting/i.test(inPerson));
  // Square had nothing to free
  const already = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'already' }, monday: { ok: true } } });
  assert.match(already, /Done: Square appointment was already cancelled or not found · Booking Status set to Cancelled\./);
  assert.ok(!/Square appointment cancelled/.test(already));
  // Monday failed: no "Booking Status set", the client told only if Square was really cancelled, the link is not called closed
  const noMonday = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'cancelled' }, meeting: { ok: true }, monday: { ok: false, text: 'Daily limit <reached>' } } });
  assert.ok(!noMonday.includes('Booking Status set to Cancelled'));
  assert.match(noMonday, /· Set Booking Status to "Cancelled" in Monday \(Daily limit &lt;reached&gt;\) — the app keeps trying\./);
  assert.match(noMonday, /The client is being emailed that it is cancelled\./);
  assert.match(noMonday, /booking link closes once Booking Status is "Cancelled"/);
  const nothing = R.cancelDoneNote({ ...base, steps: { square: { ok: false, text: 'UNAUTHORIZED: bad token' }, monday: { ok: false, text: 'x' } } });
  assert.match(nothing, /The client has NOT been told yet — the app sends the email once the cancel is recorded\./);
  assert.match(nothing, /To do by hand:<br>· Cancel the appointment in Square \(UNAUTHORIZED: bad token\)\.<br>· Set Booking Status/);
  assert.ok(!/Done:/.test(nothing));
  const sqAlreadyNoMonday = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'already' }, monday: { ok: false, text: 'x' } } });
  assert.match(sqAlreadyNoMonday, /The client has NOT been told yet/);
  assert.match(R.cancelDoneNote({ ...base, told: 'already', steps: { monday: { ok: true } } }), /The client has already been emailed that it is cancelled\./);
  // Teams: every way it can be "not deleted" lands in the to-do line with its own words
  for (const text of ['the meeting was not found on the organiser\'s calendar', 'the meeting was not made in Teams', 'no meeting id on the lead', 'Graph 503']) {
    const n = R.cancelDoneNote({ ...base, steps: { square: { ok: true, did: 'cancelled' }, meeting: { ok: false, text }, monday: { ok: true } } });
    assert.ok(n.includes(`· Check the calendar and delete the Teams meeting by hand if it is still there (${text.replace(/'/g, '&#39;')}).`), text);
    assert.ok(!n.includes('Teams meeting deleted'));
  }
  // the amount is not on record; no warning time; no consultant; the Direct consultation switch is off
  const bare = R.cancelDoneNote({ slot: SLOT, reasons: ['agreement'], paidCents: null, directOn: false, steps: { monday: { ok: true } } });
  assert.match(bare, /^🚫 <b>Consultation cancelled by the app for 2026-12-20 14:00<\/b> \(Toronto time\)\.<br>It was not ready 24 hours before: the consultation agreement was not signed\.<br>Done:/);
  assert.ok(!/was warned by email/.test(bare));
  assert.match(bare, /No refund was made\. The client paid online \(amount: see Square\) — decide/);
  assert.match(bare, /tell the admin — the app cannot add it yet\./);
  // every value escaped; a long error is cut; no ids
  const nasty = R.cancelDoneNote({ ...base, consultant: '<img src=x>', steps: { square: { ok: false, text: `<script>${'x'.repeat(400)}` }, monday: { ok: true } } });
  assert.ok(!nasty.includes('<img') && !nasty.includes('<script>'));
  assert.ok(nasty.length < 1600);
  for (const n of [all, noMonday, nothing, bare]) {
    assert.ok(!/undefined|NaN|\bnull\b/.test(n));
    assert.ok(!/credit/i.test(n));
    assert.ok(!/env_1|bk_1|pay_1|evt_1|\bt=/.test(n), 'no ids, no link codes');
  }
});

test('the small notes: exact words, escaped, an error cut to 160 characters', () => {
  assert.equal(R.warnClaimNote({ slot: SLOT, email: 'a<b>@example.com' }), '⏳ <b>Not-ready warning is being emailed for 2026-12-20 14:00</b> (Toronto time) to a&lt;b&gt;@example.com.');
  assert.equal(R.warnFailedNote({ slot: SLOT, error: new Error('Graph said <no>') }), '⚠ <b>Not-ready warning did not go out for 2026-12-20 14:00</b> — Graph said &lt;no&gt;. The app tries once more.');
  assert.ok(R.warnFailedNote({ slot: SLOT, error: 'y'.repeat(500) }).length < 260);
  assert.equal(R.cancelClaimNote({ slot: SLOT }), '🚫 <b>Automatic cancel started for 2026-12-20 14:00</b> — the steps are in the next note.');
  assert.equal(R.cancelEmailNote({ slot: SLOT, email: 'asha@example.com' }), '✉ <b>Cancel email is being sent for 2026-12-20 14:00</b> to asha@example.com.');
  assert.equal(R.cancelEmailFailedNote({ slot: SLOT, error: 'mailbox full' }), '⚠ <b>The cancel email did not reach the client</b> (mailbox full). The client has NOT been told. Please tell them the consultation on 2026-12-20 14:00 is cancelled.');
  assert.equal(R.cancelStoppedNote({ slot: SLOT }), '⚠ <b>Automatic cancel for 2026-12-20 14:00 was stopped</b> — nothing was cancelled and the client was not told. The consultation goes ahead.');
  assert.equal(R.paidWords(33900), 'The client paid $339.00 (incl. HST) online');
  assert.equal(R.paidWords(null), 'The client paid online (amount: see Square)');
  assert.equal(R.paidWords(0), 'The client paid online (amount: see Square)');
});

// ─── 8. Gates and constants ──────────────────────────────────────────────────

test('gates: both email texts are NOT approved in this version; the numbers are the agreed ones', () => {
  assert.equal(R.WARN_TEXT_APPROVED, false);
  assert.equal(R.CANCEL_TEXT_APPROVED, false);
  assert.deepEqual([R.WARN_LEAD_H, R.CUTOFF_H, R.MIN_NOTICE_H, R.CANCEL_WINDOW_H], [48, 24, 6, 4]);
  assert.deepEqual([R.MAX_CANCELS_PER_RUN, R.MAX_CANCELS_PER_DAY, R.MAX_CANCEL_READS_PER_RUN, R.MAX_WARNS_PER_RUN, R.WARN_MAX_TRIES], [5, 8, 12, 10, 2]);
  assert.equal(R.COPY_MAX_AGE_MS, 20 * MIN);
  assert.equal(R.REMINDER_HOLD_MS, 20 * MIN);
});

test('the rules file is pure: it loads no Monday, Square, Graph, Documenso or mail code', () => {
  const src = require('fs').readFileSync(require.resolve('../src/services/consultAutoCancelRules'), 'utf8');
  const required = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(required, ['../utils/clientContact', '../utils/consultReady', '../utils/directClient', '../utils/directConsult', './consultPaymentService']);
  assert.ok(!/process\.env/.test(src));
});
