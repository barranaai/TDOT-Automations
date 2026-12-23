'use strict';

// "Booked on" on the Consultations list (approved 2026-12-23, decisions B1-B4): when the booking was added.
//   B1 the app saves consultOption.bookedAt in the same write that sets Booked (no new Monday column); older rows fall
//      back to the direct-consultation stamp, then Booking Status's last change (only while Booked), then the online
//      hold worked back; otherwise "Not known". No Monday call of any kind.
//   B2 it filters (Today / 1 to 6 days ago / 7 to 29 days ago / 30 days ago or more / Not known, Toronto days) and sorts (blanks last).
//   B3 the column sits right after Time.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('vm');

const bookingService      = require('../src/services/bookingService');
const consultationService = require('../src/services/consultationService');
const leadService         = require('../src/services/leadService');
const mondayApi           = require('../src/services/mondayApi');
const portal              = require('../src/services/consultantPortalService');
const B                   = require('../src/utils/consultBookedAt');
const C = require('../src/data/newLeadsBoard.json').columns;

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
const H = 3600 * 1000;

/* ── B1: stamped by the app ── */

function confirmWorld(lead) {
  let current = { ...lead };
  const writes = [], slotCalls = [], queries = [];
  const restore = [
    stub(leadService, 'getLead', async () => ({ ...current })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push({ id, f }); current = { ...current, ...f }; }),
    stub(mondayApi, 'query', async (q) => { queries.push(q); return { create_update: { id: '1' }, boards: [{ items_page: { cursor: null, items: [] } }] }; }),
    stub(consultationService, 'onSlotConfirmed', async (id, mt, extra) => { slotCalls.push({ id, mt, extra }); }),
  ];
  return { writes, slotCalls, queries, current: () => current, restore: () => restore.reverse().forEach((r) => r()) };
}

test('_confirmSlot: bookedAt goes in the SAME write that sets Booked, and every key of the stored option stays (invoice id, meeting stamp, paid amount)', async () => {
  const stored = { durationMin: 30, feeCents: 20000, variationId: 'V30', consultant: 'Shafoli Kapur', invoiceId: 'INV-1', meetingFor: { slot: 'x' } };
  const w = confirmWorld({ id: '9101', fullName: 'T', bookingStatus: 'Slot Held', bookedSlot: '', consultOption: JSON.stringify(stored) });
  const before = Date.now();
  try {
    await bookingService.confirmSlot('9101', 'SQ-B1', undefined, bookingService.consultTotalWithTax(20000));
    const booked = w.writes.filter((x) => x.f.bookingStatus === 'Booked');
    assert.equal(booked.length, 1, 'one Booked write');
    assert.ok(booked[0].f.consultOption, 'the option rides in that write');
    const o = JSON.parse(booked[0].f.consultOption);
    assert.deepEqual({ ...o, bookedAt: 'X' }, { ...stored, paidCents: bookingService.consultTotalWithTax(20000), bookedAt: 'X' }, 'nothing dropped');
    assert.ok(Date.parse(o.bookedAt) >= before - 1000 && Date.parse(o.bookedAt) <= Date.now() + 1000, 'the moment of the booking');
    assert.equal(JSON.parse(w.slotCalls[0].extra.consultOption).bookedAt, o.bookedAt, 'the option handed on is the one written');
    assert.ok(!w.queries.some((q) => /activity_logs/.test(q)), 'no activity-log read');
  } finally { w.restore(); }
});

test('_confirmSlot: no amount (free) and no stored option — still stamped; a stored option that is not JSON is never replaced', async () => {
  let w = confirmWorld({ id: '9102', bookingStatus: 'Slot Held', bookedSlot: '', consultOption: '' });
  try {
    await bookingService.confirmSlot('9102', 'free-config', undefined, undefined);
    const f = w.writes.find((x) => x.f.bookingStatus === 'Booked').f;
    assert.deepEqual(Object.keys(JSON.parse(f.consultOption)), ['bookedAt']);
  } finally { w.restore(); }
  w = confirmWorld({ id: '9103', bookingStatus: 'Slot Held', bookedSlot: '', consultOption: 'legacy text' });
  try {
    await bookingService.confirmSlot('9103', 'free-config', undefined, undefined);
    const f = w.writes.find((x) => x.f.bookingStatus === 'Booked').f;
    assert.equal('consultOption' in f, false, 'the legacy value is left alone');
  } finally { w.restore(); }
});

test('withBookedAt: the stored value spread first, the reconciled one over it — a key the reconcile left out (invoiceId) is kept', () => {
  const now = new Date('2026-12-23T15:00:00Z');
  const out = JSON.parse(bookingService.withBookedAt(JSON.stringify({ invoiceId: 'INV-9', durationMin: 45, feeCents: 30000 }), JSON.stringify({ durationMin: 30, feeCents: 20000, paidCents: 22600 }), now));
  assert.deepEqual(out, { invoiceId: 'INV-9', durationMin: 30, feeCents: 20000, paidCents: 22600, bookedAt: '2026-12-23T15:00:00.000Z' });
  assert.equal(bookingService.withBookedAt('not json', '', now), '');
  assert.equal(bookingService.withBookedAt('[1]', '', now), '');
  assert.deepEqual(JSON.parse(bookingService.withBookedAt('not json', '{"a":1}', now)), { a: 1, bookedAt: '2026-12-23T15:00:00.000Z' });
});

function recordWorld(lead) {
  const writes = [];
  const restore = [
    stub(leadService, 'updateLead', async (id, f) => { writes.push(f); }),
    stub(require('../src/services/consultPriceService'), 'ensureFresh', async () => {}),
  ];
  return { writes, restore: () => restore.reverse().forEach((r) => r()), lead };
}
const BOOKING = { slot: '2027-01-05 10:00', date: '2027-01-05', consultant: 'Shafoli Kapur', durationMin: 30, meetingType: 'In-person' };

test('writeRecordedBooking: stamps bookedAt only when the status was not already Booked; a later save keeps the first moment', async () => {
  let w = recordWorld();
  try {
    await portal.writeRecordedBooking('1', { id: '1', bookingStatus: 'Not Yet', consultOption: JSON.stringify({ invoiceId: 'INV-2' }) }, BOOKING, 'Staff', []);
    const o = JSON.parse(w.writes[0].consultOption);
    assert.ok(!Number.isNaN(Date.parse(o.bookedAt)), 'stamped');
    assert.equal(o.invoiceId, 'INV-2', 'kept');
    assert.equal(w.writes[0].bookingStatus, 'Booked');
  } finally { w.restore(); }
  w = recordWorld();
  try {
    await portal.writeRecordedBooking('1', { id: '1', bookingStatus: 'Booked', consultOption: JSON.stringify({ bookedAt: '2026-12-01T10:00:00.000Z' }) }, BOOKING, 'Staff', []);
    assert.equal(JSON.parse(w.writes[0].consultOption).bookedAt, '2026-12-01T10:00:00.000Z', 'already Booked: the first moment stays');
  } finally { w.restore(); }
  w = recordWorld();
  try {
    await portal.writeRecordedBooking('1', { id: '1', bookingStatus: 'Booked', consultOption: '' }, BOOKING, 'Staff', []);
    assert.equal('bookedAt' in JSON.parse(w.writes[0].consultOption), false, 'already Booked with no stamp: none made up');
  } finally { w.restore(); }
});

/* ── B1: the fallback order ── */

test('leadService.parseItem: Booking Status last-changed time read from the value the board read already carries', () => {
  const item = { id: '5', name: 'X', created_at: '2026-01-01T00:00:00Z', column_values: [
    { id: C.bookingStatus, text: 'Booked', value: JSON.stringify({ index: 1, changed_at: '2026-12-20T14:05:00.123Z' }) }] };
  assert.equal(leadService.parseItem(item).bookingStatusChangedAt, '2026-12-20T14:05:00.123Z');
  assert.equal(leadService.parseItem({ ...item, column_values: [{ id: C.bookingStatus, text: 'Booked', value: 'not json' }] }).bookingStatusChangedAt, '');
  assert.equal('bookingStatusChangedAt' in leadService.parseItem({ ...item, column_values: [] }), false, 'a read without the column: no key');
});

test('bookedAtOf: app stamp → direct stamp → status change (only while Booked) → hold worked back → not known', () => {
  const opt = (o) => JSON.stringify(o);
  const st = '2026-12-20T14:05:00.000Z';
  const full = { bookingStatus: 'Booked', bookingStatusChangedAt: st, consultOption: opt({ bookedAt: '2026-12-01T10:00:00Z', directConsult: { at: '2026-11-30T09:00:00Z' } }) };
  assert.deepEqual(B.bookedAtOf(full), { at: '2026-12-01T10:00:00.000Z', from: 'app' });
  assert.deepEqual(B.bookedAtOf({ ...full, consultOption: opt({ directConsult: { kind: 'New client', at: '2026-11-30T09:00:00Z' } }) }), { at: '2026-11-30T09:00:00.000Z', from: 'direct' });
  assert.deepEqual(B.bookedAtOf({ ...full, consultOption: '' }), { at: st, from: 'status' });
  // the status rule: not Booked → no status clue
  for (const s of ['Cancelled', 'Abandoned', 'Slot Held', 'Not Yet', '']) assert.deepEqual(B.bookedAtOf({ ...full, bookingStatus: s, consultOption: '' }), { at: '', from: '' }, s);
  // hold worked back (a Cancelled booking that was made online)
  const held = { bookingStatus: 'Cancelled', bookingStatusChangedAt: st, bookedSlot: '2027-03-10 10:00', slotHeldUntil: '2026-12-10T12:00:00.000Z', consultOption: '' };
  assert.equal(B.bookedAtOf(held).from, 'hold');
  // never for a booking staff typed, nor a direct consultation without its stamp
  assert.deepEqual(B.bookedAtOf({ ...held, consultOption: opt({ bookedByStaff: true }) }), { at: '', from: '' });
  assert.deepEqual(B.bookedAtOf({ ...held, consultOption: opt({ directConsult: { kind: 'x' } }) }), { at: '', from: '' });
  // junk is not a time
  assert.deepEqual(B.bookedAtOf({ bookingStatus: 'Booked', bookingStatusChangedAt: 'soon', consultOption: opt({ bookedAt: 'never' }) }), { at: '', from: '' });
  assert.deepEqual(B.bookedAtOf(null), { at: '', from: '' });
});

test('holdStartedAt: slotHeldUntil minus the hold length the booking page would have given at that moment', () => {
  const slot = '2027-03-10 10:00', slotMs = new Date('2027-03-10T00:00:00').getTime();
  for (const [daysBefore, h] of [[60, 168], [20, 72], [3, 24], [0.5, 0.25]]) {
    const pickedMs = slotMs - daysBefore * 24 * H;
    assert.equal(B.holdHoursFor(slotMs, pickedMs), h, 'the rule: ' + daysBefore + ' days out');
    const until = new Date(pickedMs + h * H).toISOString();
    assert.equal(B.holdStartedAt(until, slot), new Date(pickedMs).toISOString(), daysBefore + ' days out');
  }
  assert.equal(B.holdStartedAt('', slot), '');
  assert.equal(B.holdStartedAt('2027-01-01T00:00:00Z', ''), '');
  assert.equal(B.holdStartedAt('2027-01-01T00:00:00Z', 'soon'), '');
  // the booking page asks the same rule
  const src = require('fs').readFileSync(require.resolve('../src/services/bookingService'), 'utf8');
  assert.match(src, /function getExpirationHours\(slotDate\) \{\n\s+return require\('\.\.\/utils\/consultBookedAt'\)\.holdHoursFor\(slotDate\.getTime\(\), Date\.now\(\)\);/);
});

test('consultRow (the board answer): bookedAt + bookedAtFrom on every Consultations row', async () => {
  const snap = require('../src/services/leadSnapshot');
  snap._reset();
  const L = (id, over) => ({ id: String(id), name: 'Lead ' + id, fullName: 'Lead ' + id, createdAt: '2026-10-01T12:00:00Z', ...over });
  const rows = [
    L(1, { bookingStatus: 'Booked', bookedSlot: '2027-01-05 10:00', bookingStatusChangedAt: '2026-12-20T14:05:00Z' }),
    L(2, { bookingStatus: 'Booked', bookedSlot: '2027-01-06 10:00', consultOption: JSON.stringify({ bookedAt: '2026-12-22T16:00:00Z' }) }),
    L(3, { bookingStatus: 'Booked', bookedSlot: '2027-01-07 10:00' }),
  ];
  const restore = [stub(snap.io, 'fetchLeads', async () => rows)];
  try {
    const b = await portal.getConsultationsBoard({ now: new Date('2026-12-23T17:00:00Z') });
    assert.deepEqual(b.consultations.map((r) => [r.id, r.bookedAt, r.bookedAtFrom]),
      [['1', '2026-12-20T14:05:00.000Z', 'status'], ['2', '2026-12-22T16:00:00.000Z', 'app'], ['3', '', '']]);
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

/* ── B2: filter and sort ── */

test('the Booked on filter: Today / 1 to 6 days ago / 7 to 29 days ago / 30 days ago or more / Not known, in Toronto days; the sort newest or oldest first, blanks last', () => {
  const { listCore } = require('../src/routes/listFilters'), S = require('../src/routes/listSpecs');
  const LT = listCore(S.consultListSpec({ today: () => '2026-12-23' }));
  const at = (iso) => LT.valuesOf('bookedOn', { bookedAt: iso })[0];
  assert.equal(at('2026-12-23T15:00:00Z'), 'today');
  assert.equal(at('2026-12-24T04:30:00Z'), 'today', '23:30 Toronto on the 23rd');
  assert.equal(at('2026-12-23T04:30:00Z'), '7d', '23:30 Toronto on the 22nd: yesterday');
  assert.equal(at('2026-12-17T15:00:00Z'), '7d', '6 days ago');
  assert.equal(at('2026-12-16T15:00:00Z'), '30d', '7 days ago');
  assert.equal(at('2026-11-24T15:00:00Z'), '30d', '29 days ago');
  assert.equal(at('2026-11-23T15:00:00Z'), 'older', '30 days ago');
  assert.equal(at('2027-01-01T15:00:00Z'), 'today', 'a clock a little ahead');
  assert.equal(at(''), LT.NONE);
  assert.equal(at('soon'), LT.NONE);
  const rows = [{ id: 'a', bookedAt: '2026-12-23T15:00:00Z' }, { id: 'b', bookedAt: '' }, { id: 'c', bookedAt: '2026-11-01T15:00:00Z' }, { id: 'd', bookedAt: '2026-12-20T15:00:00Z' }];
  assert.deepEqual(LT.facetCounts(rows, LT.emptyState(), 'bookedOn').map((x) => [x.label, x.count]),
    [['Today', 1], ['1 to 6 days ago', 1], ['7 to 29 days ago', 0], ['30 days ago or more', 1], ['Not known', 1]], 'all five, always, in this order');
  const ids = (rs) => rs.map((r) => r.id).join();
  assert.equal(ids(LT.sortRows(rows, { key: 'bookedOn', dir: 'desc' })), 'a,d,c,b', 'newest first, not known last');
  assert.equal(ids(LT.sortRows(rows, { key: 'bookedOn', dir: 'asc' })), 'c,d,a,b', 'oldest first, not known last');
  const col = S.consultListOpts({}).cols.find((c) => c.id === 'bookedOn');
  assert.deepEqual([col.label, col.facets, col.sort, col.sortText, col.sortDirs], ['Booked on', ['bookedOn'], 'bookedOn', ['Newest first', 'Oldest first'], ['desc', 'asc']]);
});

/* ── B3: the cell ── */

test('the Booked on cell: the Toronto day and time; the hover says which clue was used, in plain words; nothing known = "Not known"', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  assert.ok(html.includes('<th>Time</th><th>Booked on</th><th>Client</th>'), 'right after Time');
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const ctx = { escHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), todayStr: () => '2026-12-23', Intl };
  vm.createContext(ctx);
  vm.runInContext(['dParts', 'dLabel', 'bookedOnCell'].map(pick).join('\n'), ctx);
  const cell = (c) => ctx.bookedOnCell(c);
  assert.equal(cell({ bookedAt: '2026-12-22T21:05:00.000Z', bookedAtFrom: 'app' }), '<span class="time" title="Saved by the app when the booking was made">Tue, Dec 22 16:05</span>');
  assert.equal(cell({ bookedAt: '2025-12-22T21:05:00.000Z', bookedAtFrom: 'direct' }), '<span class="time" title="When staff added this direct consultation">Mon, Dec 22, 2025 16:05</span>', 'another year: the year shows');
  assert.match(cell({ bookedAt: '2026-12-22T21:05:00.000Z', bookedAtFrom: 'status' }), /title="Last change of Booking status in Monday \(best guess\)"/);
  assert.match(cell({ bookedAt: '2026-12-22T21:05:00.000Z', bookedAtFrom: 'hold' }), /title="When the client picked a time online \(best guess\)"/);
  assert.match(cell({ bookedAt: '2026-12-22T21:05:00.000Z', bookedAtFrom: '<x>' }), /title="When the booking was added"/);
  assert.match(cell({ bookedAt: '2026-12-23T04:30:00.000Z', bookedAtFrom: 'app' }), />Tue, Dec 22 23:30</, 'the Toronto day, not the UTC day');
  for (const v of ['', null, undefined, 'soon']) assert.equal(cell({ bookedAt: v }), '<span class="muted" title="There is no record of when this booking was added">Not known</span>');
  const src = pick('bookedOnCell');
  assert.ok(!src.includes('`') && !src.includes('${') && !src.includes('\\'), 'single quotes and concatenation only');
});
