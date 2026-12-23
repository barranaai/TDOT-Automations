'use strict';

// Gauri point 4, part 1 (2026-10-15): one shared Lead Board snapshot behind every
// list (speed), and the Consultations page split into Leads | Consultations |
// Retainers | Reporting with a Today / week / month control. Faran's decisions:
// past consultations with no outcome stay on Consultations ("Needs outcome");
// hand-booked rows with no date sit in a "No date" list; a booked client moves
// to Retainers once a retainer is sent; retained clients drop off both.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const vm     = require('vm');

const snap   = require('../src/services/leadSnapshot');
const portal = require('../src/services/consultantPortalService');
const booking = require('../src/services/bookingService');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
const L = (id, over = {}) => ({ id: String(id), name: `Lead ${id}`, fullName: `Lead ${id}`, createdAt: '2026-10-01T12:00:00Z', ...over });

/* ── the snapshot ── */

test('snapshot: one read shared by every caller; served as is while fresh; refreshed in the background once it ages; a failed background refresh keeps the copy', async () => {
  snap._reset();
  let now = 1_000_000, reads = 0, fail = false;
  const restore = [stub(snap.io, 'now', () => now), stub(snap.io, 'fetchLeads', async () => { reads++; if (fail) throw new Error('Monday 503'); await new Promise((r) => setTimeout(r, 5)); return [L(1), L(2)]; })];
  try {
    const [a, b, c] = await Promise.all([snap.leads(), snap.leads(), portal.getLeadsQueue()]);
    assert.equal(reads, 1, 'three callers, one read');
    assert.equal(a.length, 2); assert.equal(b, a);
    now += snap.TTL_MS - 1000;
    await snap.leads();
    assert.equal(reads, 1, 'still fresh: no read');
    now += 5000;                                             // past the TTL
    fail = true;
    const s1 = await snap.getLeadSnapshot();
    assert.equal(s1.leads.length, 2, 'the copy is served at once…');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reads, 2, '…and a refresh ran in the background');
    fail = false;
    const s2 = await snap.getLeadSnapshot();
    assert.ok(!s2.stale && s2.leads.length === 2, 'the old copy survived the failed refresh');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

test('snapshot: invalidate() makes the next read wait for fresh data (a deleted lead must not linger); fresh:true always reads; a failed FORCED read throws, a failed plain read serves the copy', async () => {
  snap._reset();
  let reads = 0, rows = [L(1)], fail = false, now = 5_000_000;
  const restore = [stub(snap.io, 'now', () => now), stub(snap.io, 'fetchLeads', async () => { reads++; if (fail) throw new Error('Monday 503'); return rows.slice(); })];
  try {
    assert.equal((await snap.leads()).length, 1);
    rows = [L(1), L(9)];
    assert.equal((await snap.leads()).length, 1, 'cached');
    snap.invalidate();
    assert.equal((await snap.leads()).length, 2, 'after invalidate: fresh');
    rows = [L(1)];
    assert.equal((await snap.leads({ fresh: true })).length, 1);
    assert.equal(reads, 3);
    fail = true;
    now += snap.HARD_MAX_MS + 1;                              // too old to show without a read — and the read fails
    const s = await snap.getLeadSnapshot();
    assert.deepEqual([s.stale, s.leads.length], [true, 1], 'a failed plain read: the copy, flagged stale');
    snap.invalidate();
    const s2 = await snap.getLeadSnapshot();
    assert.deepEqual([s2.stale, s2.leads.length], [true, 1], 'invalidated + failed: still the copy, flagged stale (the page says Monday could not be read)');
    await assert.rejects(snap.leads({ fresh: true }), /Monday 503/, 'only a caller that insists on fresh data gets the error');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

test('snapshot: reads only the columns the lists use, 500 a page, every page, parsed like getLead', async () => {
  snap._reset();
  const mondayApi = require('../src/services/mondayApi');
  const C = require('../src/data/newLeadsBoard.json').columns;
  const calls = [];
  const restore = [stub(mondayApi, 'query', async (q, v) => {
    calls.push({ q, v });
    const page = v.cursor ? 1 : 0;
    const oc = page === 0 ? [{ id: C.outcome, text: 'Follow-Up', value: '{"index":9,"changed_at":"2026-10-16T03:30:00.123Z"}' }] : [{ id: C.outcome, text: '', value: '{not json' }];
    return { boards: [{ items_page: { cursor: page === 0 ? 'c1' : null, items: [{ id: String(100 + page), name: `N${page}`, created_at: '2026-10-01T00:00:00Z', column_values: [{ id: C.bookingStatus, text: 'Booked', value: '{"index":3}' }, { id: C.bookedSlot, text: '2026-10-20 11:00', value: null }, ...oc] }] } }] };
  })];
  try {
    const leads = await snap.leads();
    assert.equal(calls.length, 2, 'two pages');
    assert.match(calls[0].q, /items_page\(limit: 500, cursor: \$cursor\)/);
    assert.ok(calls[0].q.includes(`"${C.consultAgreementSent}"`) && calls[0].q.includes(`"${C.squareConsultTxnId}"`), 'the list columns');
    // 2026-11-04: the email column is read ONLY to know whether there is one — the copy keeps yes/no, never the address.
    assert.ok(leads.every((l) => !('email' in l) && l.hasEmail === false), 'no address kept; these rows have no email');
    assert.equal(calls[1].v.cursor, 'c1');
    assert.deepEqual(leads.map((l) => [l.id, l.fullName, l.bookingStatus, l.bookedSlot]), [['100', 'N0', 'Booked', '2026-10-20 11:00'], ['101', 'N1', 'Booked', '2026-10-20 11:00']]);
    assert.deepEqual(leads.map((l) => [l.outcome, l.outcomeChangedAt]), [['Follow-Up', '2026-10-16T03:30:00.123Z'], ['', '']], 'when the Outcome was last set (Monday\'s changed_at); an unreadable value is unknown, never a throw');
    assert.ok(snap.SNAPSHOT_KEYS.every((k) => C[k]), 'every snapshot key is a real column');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

/* ── the classifier: one row, one tab ── */

test('classifyLead: every Lead Board row lands on exactly one of Leads / Consultations / Retainers — or is gone (retained)', () => {
  const c = portal.classifyLead;
  assert.equal(c(L(1)), 'lead');
  assert.equal(c(L(1, { bookingStatus: 'Slot Held' })), 'lead');
  assert.equal(c(L(1, { bookingStatus: 'Abandoned', bookedSlot: '2026-10-16 15:00' })), 'lead');
  assert.equal(c(L(1, { bookingStatus: 'Booked', bookedSlot: '2026-10-16 15:00' })), 'consultation');
  assert.equal(c(L(1, { bookingStatus: 'Booked' })), 'consultation', 'hand-booked, no date: still a consultation (the No date list)');
  assert.equal(c(L(1, { bookingStatus: 'Booked', outcome: 'Follow-Up' })), 'consultation');
  assert.equal(c(L(1, { bookingStatus: 'Booked', outcome: 'Retain' })), 'retainer', 'the consultant chose Retain: the retainer team\'s turn');
  assert.equal(c(L(1, { bookingStatus: 'Booked', retainerSent: '2026-10-10' })), 'retainer');
  assert.equal(c(L(1, { retainerSent: '2026-10-10' })), 'retainer', 'a retainer sent by hand to an unbooked lead');
  assert.equal(c(L(1, { sourceChannel: 'Direct Retainer' })), 'retainer');
  assert.equal(c(L(1, { sourceChannel: 'Direct Retainer', clientMasterItemId: '555' })), 'retainer', 'a direct client has a case from day one — still at the retainer stage');
  assert.equal(c(L(1, { bookingStatus: 'Booked', retainerPaid: '2026-10-12', conversionStatus: 'Retained' })), 'gone');
  assert.equal(c(L(1, { conversionStatus: 'Retained — Awaiting Payment', retainerSigned: '2026-10-12' })), 'retainer', 'only the exact Retained label is gone');
  // a partition: no row in two places
  const kinds = ['lead', 'consultation', 'retainer', 'gone'];
  for (const l of [L(1), L(2, { bookingStatus: 'Booked', outcome: 'Retain', retainerSent: '2026-10-10' }), L(3, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained' })]) assert.ok(kinds.includes(c(l)));
  // the Leads queue uses the same rule
  const src = fs.readFileSync(require.resolve('../src/services/consultantPortalService'), 'utf8');
  assert.match(src, /leads\.filter\(\(l\) => classifyLead\(l\) === 'lead'\)/);
});

test('getConsultationsBoard: the two tabs from one snapshot — consultation rows earliest first with the wanted columns, retainer rows by stage; no email or phone', async () => {
  snap._reset();
  const rows = [
    L(1, { bookingStatus: 'Booked', bookedSlot: '2026-10-20 11:00', assignedConsultant: 'Shafoli Kapur', meetingType: 'In-person', consultAgreementSent: '2026-10-14', consultAgreementSigned: '2026-10-15', preConsultSubmitted: 'Yes', squareConsultTxnId: 'SQ1', consultOption: JSON.stringify({ durationMin: 30, feeCents: 20000, paidCents: 22600 }), confirmedCaseType: 'Study permit', email: 'x@y.co', phone: '416-555-0142' }),
    L(2, { bookingStatus: 'Booked', bookedSlot: '2026-10-16 15:00', serviceRequired: 'Visitor visa', outcome: 'Follow-Up' }),
    L(3, { bookingStatus: 'Booked' }),
    L(4, { sourceChannel: 'Direct Retainer', retainerFee: '2000', retainerSent: '2026-10-01', clientMasterItemId: '9', confirmedCaseType: 'OINP', createdAt: '2026-10-01T00:00:00Z' }),
    L(5, { bookingStatus: 'Booked', outcome: 'Retain', bookedSlot: '2026-10-09 10:00', createdAt: '2026-09-20T00:00:00Z' }),
    L(6, { sourceChannel: 'Direct Retainer', retainerSent: '2026-10-05', retainerSigned: '2026-10-06', retainerPaid: '2026-10-07', createdAt: '2026-10-05T00:00:00Z' }),
    L(7, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained' }),
    L(8),
  ];
  const restore = [stub(snap.io, 'fetchLeads', async () => rows)];
  try {
    const b = await portal.getConsultationsBoard({ now: new Date('2026-10-15T16:00:00Z') });   // noon in Toronto, the day before row 2's time
    assert.deepEqual(b.consultations.map((r) => r.id), ['2', '1', '3'], 'earliest first, no date last');
    const r1 = b.consultations[1];
    assert.deepEqual(r1, { id: '1', name: 'Lead 1', service: 'Study permit', consultant: 'Shafoli Kapur', bookedSlot: '2026-10-20 11:00', meetingType: 'In-person', preConsultSubmitted: true, agreementSent: '2026-10-14', agreementSigned: '2026-10-15', paid: 'app', paidCents: 22600, paidBy: '', paidOn: '', paidVerified: true, outcome: '', followUpDate: '', consultationHeld: '', hasMeeting: false, tier: '', createdAt: '2026-10-01T12:00:00Z', bookedAt: '', bookedAtFrom: '', recCode: 'TD-00001', clientId: '', ready: 'ready' });   // + the recording code (2026-11-14): made from the id, display only; + the Ready word (2026-11-20): signed + form in; + the Client ID (2026-11-26, '' = none: the code is typed in Otter)
    // the Ready column (2026-11-20): one fixed word on every Consultations row — never a reason, a note or a link
    assert.deepEqual(b.consultations.map((r) => [r.id, r.ready]), [['2', 'notsent'], ['1', 'ready'], ['3', 'notsent']]);
    for (const r of b.consultations) assert.ok(require('../src/utils/consultReady').WORDS.includes(r.ready), 'one of the six words: ' + r.ready);
    for (const r of b.retainers) assert.equal('ready' in r, false, 'a Retainers row has no Ready word');
    assert.ok(!JSON.stringify(b).includes('x@y.co') && !JSON.stringify(b).includes('555-0142'), 'a list, not a record');   // (not just '416': the clock's own digits made that fail for 17 minutes on 2026-11-11)
    assert.deepEqual(b.retainers.map((r) => [r.id, r.stage, r.kind]), [['6', 'Paid', 'direct'], ['4', 'Sent', 'direct'], ['5', 'Retain', 'booked']], 'by stage, then oldest first; the retained client is gone');
    assert.equal(b.retainers[1].caseOpen, true);
    assert.ok(Number.isFinite(b.at) && Number.isFinite(b.ageMs));
    // the Leads queue sees only 8 (its own 20 s memo dropped first)
    portal.invalidateLeadsQueue();
    assert.deepEqual((await portal.getLeadsQueue()).map((r) => r.id), ['8']);
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

test('point 8 (2026-11-05): the Retained tab — retained clients come only when asked (?retained=1), kept apart, newest first, with their case number; every lead is on exactly one list; no email or phone', async () => {
  snap._reset();
  const dash = require('../src/services/dashboardService');
  const rows = [
    L(11, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained', retainerSigned: '2026-09-01', retainerPaid: '2026-09-03', clientMasterItemId: '701', followUpDate: '2026-08-01', outcome: 'Retain', email: 'ret@x.co', phone: '9055550000' }),
    L(12, { bookingStatus: 'Booked', bookedSlot: '2026-08-01 10:00', outcome: 'Follow-Up', conversionStatus: 'Retained', retainerSigned: '2026-10-02', retainerPaid: '2026-10-01', clientMasterItemId: '702', createdAt: '2026-07-01T00:00:00Z' }),
    L(13, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained', retainerSigned: '2026-10-02', clientMasterItemId: '799', createdAt: '2026-09-01T00:00:00Z' }),   // its case row is gone from the board
    L(14, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained' }),   // retained by hand, no dates, no case
    L(15, { sourceChannel: 'Direct Retainer', retainerSent: '2026-10-05' }),     // still being worked
    L(16, { bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00' }),          // a consultation
    L(17),                                                                         // a lead
  ];
  const cm = [{ id: '701', name: 'A', column_values: [{ id: 'text_mm142s49', text: '2026-SP-001' }] }, { id: '702', name: 'B', column_values: [{ id: 'text_mm142s49', text: '2026-VV-002' }] }];
  const restore = [stub(snap.io, 'fetchLeads', async () => rows), stub(dash, 'fetchAllItems', async () => cm)];
  try {
    const now = new Date('2026-11-05T16:00:00Z');
    const plain = await portal.getConsultationsBoard({ now });
    assert.equal(plain.retained, undefined, 'not asked: no retained rows (the Consultations page, and a Retainers page from before the tab)');
    assert.ok(!plain.retainers.some((r) => r.retained), 'never mixed into the working rows');
    const b = await portal.getConsultationsBoard({ now, withRetained: true });
    assert.deepEqual(b.retained.map((r) => [r.id, r.outcomeGroup, r.retainedOn, r.stage]), [['13', 'Retained', '2026-10-02', 'Signed'], ['12', 'Retained', '2026-10-02', 'Paid'], ['11', 'Retained', '2026-09-03', 'Paid'], ['14', 'Retained', '', '']],
      'newest first (the later of signed / paid; a tie: the newer lead); stage from the dates only');
    assert.ok(b.retained.every((r) => r.retained === true && r.followUpDate === ''), 'flagged; an old follow-up date never shows as due');
    assert.deepEqual(b.retained.map((r) => [r.id, r.caseRef, r.caseFound]), [['13', '', false], ['12', '2026-VV-002', true], ['11', '2026-SP-001', true], ['14', '', null]], 'the case number from the Cases copy; a case row not on the board = not found; no case = unknown');
    assert.equal(b.casesKnown, true);
    assert.ok(!JSON.stringify(b).includes('ret@x.co') && !JSON.stringify(b).includes('9055550000'), 'a list, not a record');
    portal.invalidateLeadsQueue();
    const lists = [(await portal.getLeadsQueue()).map((r) => r.id), b.consultations.map((r) => r.id), b.retainers.map((r) => r.id), b.retained.map((r) => r.id)];
    const all = lists.flat().sort();
    assert.deepEqual(all, rows.map((r) => String(r.id)).sort(), 'every lead on exactly one list');
    // the Cases copy is slow: the rows go without case numbers, never an error, never a long wait
    let release; const slow = new Promise((res) => { release = res; });
    const restore2 = stub(dash, 'fetchAllItems', () => slow);
    try {
      const t0 = Date.now();
      const r2 = [{ clientMasterItemId: '701' }];
      assert.equal(await portal.addCaseRefs(r2, 50), false);
      assert.ok(Date.now() - t0 < 1000);
      assert.deepEqual([r2[0].caseRef, r2[0].caseFound], ['', null]);
    } finally { restore2(); release([]); }
    const restore3 = stub(dash, 'fetchAllItems', async () => { throw new Error('Monday down'); });
    try { const r3 = [{ clientMasterItemId: '701' }]; assert.equal(await portal.addCaseRefs(r3, 50), false); assert.equal(r3[0].caseFound, null); } finally { restore3(); }
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

/* ── the booking page reads the snapshot; the hold step reads Monday ── */

test('booking page: taken times come from the snapshot plus this process\'s recent holds — no board read per view; the hold step still reads Monday strictly', async () => {
  snap._reset();
  const mondayApi = require('../src/services/mondayApi');
  const C = require('../src/data/newLeadsBoard.json').columns;
  const leadService = require('../src/services/leadService');
  let boardReads = 0;
  const restore = [
    stub(snap.io, 'fetchLeads', async () => [L(1, { bookingStatus: 'Booked', bookedSlot: '2026-10-16 15:00', assignedConsultant: 'Shermin Teymouri Mofrad' })]),
    stub(mondayApi, 'query', async (q, v) => { if (/items_page\(limit: 500/.test(q)) { boardReads++; return { boards: [{ items_page: { cursor: null, items: [{ id: '1', name: 'A', column_values: [{ id: C.bookingStatus, text: 'Booked' }, { id: C.bookedSlot, text: '2026-10-16 15:00' }, { id: C.slotHeldUntil, text: '' }, { id: C.assignedConsultant, text: 'Shermin Teymouri Mofrad' }] }] } }] }; } return {}; }),
    stub(leadService, 'updateLead', async () => {}),
  ];
  try {
    const view = await booking.readSlotClaims();
    assert.deepEqual(view.map((c) => [c.leadId, c.slot, c.status]), [['1', '2026-10-16 15:00', 'Booked']]);
    assert.equal(boardReads, 0, 'the page view read the snapshot');
    const held = await booking.holdSlotIfFree('77', '2026-10-23', '15:00', 'Shermin Teymouri Mofrad');
    assert.equal(held.ok, true);
    assert.equal(boardReads, 1, 'the hold read Monday');
    const view2 = await booking.readSlotClaims();
    assert.ok(view2.some((c) => c.leadId === '77' && c.slot === '2026-10-23 15:00' && c.status === 'Slot Held'), 'the hold just made shows on the next page view even before the snapshot refreshes');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

/* ── the page ── */

function pageFns() {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const a = js.indexOf('function dParts('), b = js.indexOf('/* A consultation added by hand with');
  const head = js.slice(a, b);
  return new Function('todayStr', 'escHtml', `${head}; return { dParts, dAdd, dDow, dMonthAdd, dLabel, dateCell, timeCell };`);
}

test('page (2026-11-11): the Date and Time cells — calendar maths on Toronto days, no local Date; Today / Tomorrow are marked; the range buttons are gone', () => {
  const f = pageFns()(() => '2026-10-15', (s) => String(s));
  assert.equal(f.dAdd('2026-12-31', 1), '2027-01-01');
  assert.equal(f.dMonthAdd('2026-01-31', 1), '2026-02-01');
  assert.equal(f.dDow('2026-10-12'), 1);
  assert.equal(f.dateCell({ bookedSlot: '2026-10-15 09:00' }), '<span class="time">Thu, Oct 15</span> <span class="pill blue">Today</span>');
  assert.equal(f.dateCell({ bookedSlot: '2026-10-16 09:00' }), '<span class="time">Fri, Oct 16</span> <span class="pill blue">Tomorrow</span>');
  assert.equal(f.dateCell({ bookedSlot: '2027-01-04 09:00' }), '<span class="time">Mon, Jan 4, 2027</span>');
  assert.equal(f.dateCell({ bookedSlot: '' }), '<span class="pill grey">no date</span>');
  assert.equal(f.timeCell({ bookedSlot: '2026-10-15 09:00' }), '<span class="time">09:00</span>');
  assert.equal(f.timeCell({ bookedSlot: '' }), '<span class="muted">—</span>');
  const q = require('../src/routes/adminConsultation').buildQueueHTML();
  for (const gone of ['data-range=', 'data-nav=', 'id="range"', 'id="range-label"', 'function setRange(', 'function shiftRange(', 'function inRange(', 'RANGE', 'ANCHOR', 'consultCountable', "ssSet('tdot_list_consult_range'"])
    assert.ok(!q.includes(gone), 'gone: ' + gone);
});

test('pages (2026-11-05): Consultations shows consultations only; Retainers & follow-ups is its own page with the direct-retainer pop-up; every script parses; the old tabs and the old mixed section are gone', () => {
  const ac = require('../src/routes/adminConsultation');
  const q = ac.buildQueueHTML(), r = ac.buildRetainersHTML();
  for (const html of [q, r]) for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(m[1]);
  for (const s of [
    'id="cq-tabs"', 'id="cq-month"', 'id="cq-table"', '<th>Date</th><th>Time</th><th>Booked on</th><th>Client</th><th>Service</th><th>Consultant</th><th>Mode</th><th>Ready</th><th>Agreement</th><th>Pre-consult</th><th>Paid</th><th>Outcome</th><th>Now</th><th></th></tr>', 'colspan="14"',
    'id="cq-headrow"', 'id="cq-search"', 'id="cq-chips"', 'id="cq-count"', "api: 'ConsultTable'",
    "consultant: { label: 'Consultant', get: function (r) { return s(r.consultant); }, none: 'Unassigned' },",
    "fetch('/api/consultations-board?completed=1'+(force?'&fresh=1':'')", 'id="cq-tabs"', '<a href="/admin/retainers">Retainers &amp; follow-ups</a>', 'id="snap-age"']) assert.ok(q.includes(s), 'consultations: ' + s);
  for (const gone of ['data-tab=', 'role="tablist" aria-label="Views"', 'id="tn-consult"', 'id="tn-ret"', 'id="rq-headrow"', "api: 'RetainerTable'", 'id="btn-direct-client"', 'id="dc-overlay"', 'function setTab(', 'loadKpis', 'KPIS_LOADED', "lsGet('tdot_consult_tab')", 'function lsGet(', 'loadDirectRetainers'])
    assert.ok(!q.includes(gone), 'consultations, gone: ' + gone);
  for (const page of [q, r]) assert.ok(page.includes("['tdot_consult_tab','tdot_consult_range','tdot_ret_outcomes'].forEach(function(k){ localStorage.removeItem(k); })"), 'the old one-page keys are tidied away');
  for (const s of ['id="rq-headrow"', 'id="rq-search"', 'id="rq-chips"', 'id="r-count"', 'id="r-quick"', "api: 'RetainerTable'", 'id="btn-direct-client"', '<div id="dc-overlay" class="tdlg-ov" hidden>',
    "fetch('/api/consultations-board?retained=1'+(force?'&fresh=1':'')", 'id="snap-age"', 'RetainerTable.setRows(RETAINERS); showAge(d);', "RETAINERS=(d.retainers||[]).concat(d.retained||[]);"]) assert.ok(r.includes(s), 'retainers: ' + s);
  for (const gone of ['data-tab=', 'id="cq-headrow"', "api: 'ConsultTable'", 'id="range"', 'id="needs-outcome"', 'function setTab(', 'loadKpis', "lsGet('tdot_consult_tab')"])
    assert.ok(!r.includes(gone), 'retainers, gone: ' + gone);
  assert.ok(q.includes("function dParts(d){") && r.includes("function dParts(d){"), 'both pages read calendar days the TZ-safe way');
  const src = fs.readFileSync(require.resolve('../src/server'), 'utf8');
  assert.match(src, /app\.get\('\/api\/consultations-board', async \(req, res\) => \{\s*try \{\s*(\/\/[^\n]*\n\s*)?res\.json\(await consultantPortalService\.getConsultationsBoard\(\{ fresh: String\(req\.query\.fresh \|\| ''\) === '1', withRetained: String\(req\.query\.retained \|\| ''\) === '1',\s*(\/\/[^\n]*\n\s*)?withCompleted: String\(req\.query\.completed \|\| ''\) === '1' \}\)\);/);
});

test('routes (2026-11-05): /admin/retainers serves the Retainers page; the old one-page links are redirected — ?tab=retainers / ?outcome= / ?convertLead= / ?newAppFrom= to the Retainers page, ?tab=reporting to the Summary page', () => {
  const router = require('../src/routes/adminConsultation');
  const route = (path) => router.stack.find((l) => l.route && l.route.path === path);
  assert.ok(route('/retainers') && route('/consultations'));
  const run = (path, query) => {
    const out = {};
    const res = { redirect: (code, to) => { out.redirect = [code, to]; }, type: () => ({ send: (html) => { out.html = html; } }) };
    route(path).route.stack[0].handle({ query }, res);
    return out;
  };
  assert.ok(run('/retainers', {}).html.includes('id="rq-headrow"'));
  assert.ok(run('/consultations', {}).html.includes('id="cq-headrow"') && !run('/consultations', {}).redirect);
  assert.ok(run('/consultations', { tab: 'consultations' }).html, 'the old consultations tab link just opens the page');
  assert.deepEqual(run('/consultations', { tab: 'retainers' }).redirect, [302, '/admin/retainers']);
  assert.deepEqual(run('/consultations', { tab: 'retainers', outcome: 'Follow-Up,Newsletter' }).redirect, [302, '/admin/retainers?outcome=Follow-Up%2CNewsletter']);
  assert.deepEqual(run('/consultations', { outcome: 'Follow-Up' }).redirect, [302, '/admin/retainers?outcome=Follow-Up'], 'an ?outcome= link opened Retainers before, and still does');
  assert.deepEqual(run('/consultations', { outcome: '' }).redirect, [302, '/admin/retainers?outcome='], 'an empty ?outcome= still opens Retainers (on All)');
  assert.deepEqual(run('/consultations', { convertLead: '12641191022' }).redirect, [302, '/admin/retainers?convertLead=12641191022'], 'the lead page\'s old Convert link');
  assert.deepEqual(run('/consultations', { newAppFrom: '2026-OSS-005' }).redirect, [302, '/admin/retainers?newAppFrom=2026-OSS-005'], 'the case page\'s old New application link');
  assert.deepEqual(run('/consultations', { tab: ['retainers', 'x'] }).redirect, [302, '/admin/retainers'], 'a repeated parameter: the first one counts');
  assert.deepEqual(run('/consultations', { tab: 'reporting' }).redirect, [302, '/admin/dashboard/summary#reporting']);
  // the pages that link in point at the new page already
  assert.ok(require('../src/routes/adminLeads').buildLeadDetailHTML('7').includes("href='/admin/retainers?convertLead='"));
  assert.ok(require('../src/routes/adminCase').buildCockpitHTML('2026-TEST-001').includes("href=\"/admin/retainers?newAppFrom="));
  // the consultation record goes back to the list the client is on (review 2026-11-05)
  const detail = require('../src/routes/adminConsultation').buildDetailHTML;
  const plain = detail('555'), fromRet = detail('555', { from: 'retainers' });
  assert.ok(plain.includes('<a href="/admin/consultations" class="back-lnk" id="back-lnk">') && plain.includes('<span id="back-lnk-txt">All consultations</span>'));
  assert.ok(fromRet.includes('<a href="/admin/retainers" class="back-lnk" id="back-lnk">') && fromRet.includes('<span id="back-lnk-txt">Retainers &amp; follow-ups</span>'));
  assert.ok(fromRet.includes('<a href="/admin/retainers" class="nav-lnk active"') && plain.includes('<a href="/admin/consultations" class="nav-lnk active"'), 'the top bar follows');
  assert.ok(plain.includes("var list=String(d.onList||''), href='', label='', nav='';") && plain.includes('  pointBackAtList(d);'), 'opened any other way: the SERVER says which list the client is on');
  const svc = fs.readFileSync(require.resolve('../src/services/consultantPortalService'), 'utf8');
  assert.ok(svc.includes("    onList:         listFor(lead),"), 'the record payload carries it');
  // point 7 (tabs): opened from elsewhere, the way back opens the client's own outcome tab — the rows' rule (retainerTab)
  assert.ok(svc.includes("    onListTab:      retainerTab(lead),") && svc.includes('    outcomeGroup: retainerTab(l),'), 'one rule for the row and the way back');
  assert.ok(plain.includes("if(list==='retainers'){ href='/admin/retainers?outcome='+encodeURIComponent(d.onListTab||'All');"), 'the client\'s tab');
  assert.ok(plain.indexOf("if(!bl||/[?&]from=(retainers|consultations)(&|$)/.test(window.location.search)) return;") < plain.indexOf("href='/admin/retainers?outcome='"), 'from the Retainers page: the plain link — the tab the person was on');
  const { retainerTab } = require('../src/services/consultantPortalService');
  const { canonicalOutcome } = require('../config/outcomes');
  assert.deepEqual([{ outcome: ' Follow-Up ' }, { outcome: 'Newsletter' }, { outcome: 'Not Wanted' }, { outcome: 'Retain' }, { outcome: '' }, {}, { outcome: 'Junk' }].map(retainerTab),
    ['Follow-Up', 'Newsletter', 'Not Wanted', 'Retain', 'Retain', 'Retain', 'Retain'], 'the outcome, or Retain when there is none');
  for (const old of Object.keys(require('../config/outcomes').LEGACY_OUTCOMES || {})) assert.equal(retainerTab({ outcome: old }), canonicalOutcome(old) || 'Retain', 'an old label: the tab of the outcome it now means');
  // the back link, run in a page-like context: Retainers + the client's tab; from=retainers leaves the plain link
  const pbSrc = plain.slice(plain.indexOf('function pointBackAtList(d){'), plain.indexOf('function render(d){'));
  const pb = (search, d) => {
    const bl = { href: '/admin/consultations' }, txt = { textContent: '' };
    new Function('window', 'document', pbSrc + '; pointBackAtList(' + JSON.stringify(d) + ');')({ location: { search } }, { getElementById: (id) => (id === 'back-lnk' ? bl : id === 'back-lnk-txt' ? txt : null), querySelectorAll: () => [] });
    return [bl.href, txt.textContent];
  };
  assert.deepEqual(pb('', { onList: 'retainers', onListTab: 'Not Wanted' }), ['/admin/retainers?outcome=Not%20Wanted', 'Retainers & follow-ups']);
  assert.deepEqual(pb('', { onList: 'retainers' }), ['/admin/retainers?outcome=All', 'Retainers & follow-ups'], 'an older payload with no tab: All, where everyone is');
  assert.deepEqual(pb('?from=retainers', { onList: 'retainers', onListTab: 'Follow-Up' }), ['/admin/consultations', ''], 'from the Retainers page: untouched here (the page drew the plain /admin/retainers link)');
  // the one rule the lists use (classifyLead + consultationDone), for every kind of client
  const { listFor } = require('../src/services/consultantPortalService');
  const now = new Date('2026-11-05T15:00:00Z');   // 10:00 Toronto
  assert.equal(listFor({ directClient: 'Yes', sourceChannel: 'Walk-in', conversionStatus: 'Qualified' }, now), 'retainers', 'a direct client with nothing sent yet');
  assert.equal(listFor({ retainerSent: '2026-11-01', bookingStatus: 'Booked' }, now), 'retainers');
  assert.equal(listFor({ outcome: 'Retain', bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00' }, now), 'retainers');
  assert.equal(listFor({ conversionStatus: 'Retained', retainerSigned: '2026-10-01', retainerPaid: '2026-10-02', clientMasterItemId: '9001' }, now), 'cases', 'retained with a case: the case');
  assert.equal(listFor({ conversionStatus: 'Retained', retainerSigned: '2026-10-01', retainerPaid: '2026-10-02' }, now), 'retainers', 'retained with no case linked (its case deleted, the record kept): the Retained tab (point 8)');
  assert.equal(require('../src/services/consultantPortalService').retainerTab({ conversionStatus: 'Retained', outcome: 'Follow-Up' }), 'Retained', 'retained: the Retained tab, whatever the outcome');
  assert.equal(listFor({ bookingStatus: 'Booked', bookedSlot: '2026-11-20 10:00' }, now), 'consultations', 'booked for a later day');
  assert.equal(listFor({ bookingStatus: 'Booked', bookedSlot: '2026-11-03 10:00', outcome: 'Follow-Up' }, now), 'retainers', 'a consultation that happened, Follow-Up set');
  assert.equal(listFor({ bookingStatus: 'Booked', bookedSlot: '2026-11-03 10:00' }, now), 'consultations', 'happened, no outcome yet (Needs outcome)');
  assert.equal(listFor({ bookingStatus: 'Not Yet', bookingInvite: 'Sent' }, now), 'leads', 'not booked: the lead page');
  // the day-of flow: consultation today, outcome set today → on Retainers at once (the board's rule) — the record read carries the time too
  assert.equal(listFor({ bookingStatus: 'Booked', bookedSlot: '2026-11-05 09:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-11-05T14:30:00Z' }, now), 'retainers');
  assert.equal(listFor({ bookingStatus: 'Booked', bookedSlot: '2026-11-05 09:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-11-04T14:30:00Z' }, now), 'consultations', 'an outcome left from an earlier day: still today\'s list');
  const { parseItem } = require('../src/services/leadService');
  const OC = require('../src/data/newLeadsBoard.json').columns.outcome;
  assert.equal(parseItem({ id: '1', name: 'X', column_values: [{ id: OC, text: 'Follow-Up', value: JSON.stringify({ index: 2, changed_at: '2026-11-05T14:30:00.000Z' }) }] }).outcomeChangedAt, '2026-11-05T14:30:00.000Z', 'every lead read carries when the Outcome was set');
  assert.equal(parseItem({ id: '1', name: 'X', column_values: [{ id: OC, text: '', value: null }] }).outcomeChangedAt, '');
  assert.equal(parseItem({ id: '1', name: 'X', column_values: [{ id: OC, text: 'Retain', value: '{not json' }] }).outcomeChangedAt, '', 'an unreadable value: unknown');
  const svcSrc = fs.readFileSync(require.resolve('../src/services/leadSnapshot'), 'utf8');
  assert.ok(!svcSrc.includes('JSON.parse(oc.value).changed_at'), 'one place: parseItem');
  const retPage = require('../src/routes/adminConsultation').buildRetainersHTML();
  assert.ok(retPage.includes("bindRowClicks(tb,'?from=retainers');") && retPage.includes("+encodeURIComponent(res.j.leadId)+'?from=retainers'; };"), 'the Retainers rows and the new-client pop-up say where they came from');
  assert.ok(!require('../src/routes/adminConsultation').buildQueueHTML().includes("'?from=retainers'"), 'the Consultations rows do not');
  const dr = route('/consultation/:leadId'); const outs = {};
  dr.route.stack[0].handle({ params: { leadId: '555' }, query: { from: 'retainers' } }, { type: () => ({ send: (h) => { outs.ret = h; } }) });
  dr.route.stack[0].handle({ params: { leadId: '555' }, query: { from: 'junk' } }, { type: () => ({ send: (h) => { outs.junk = h; } }) });
  assert.ok(outs.ret.includes('<span id="back-lnk-txt">Retainers &amp; follow-ups</span>') && outs.junk.includes('<span id="back-lnk-txt">All consultations</span>'));
  // the top bar has the new page
  const nav = require('../src/routes/adminShared').buildNavHeader('retainers');
  assert.ok(nav.includes('<a href="/admin/retainers" class="nav-lnk active" title="Retainers &amp; follow-ups" aria-current="page">'));
  assert.ok(nav.indexOf('/admin/consultations') < nav.indexOf('/admin/retainers') && nav.indexOf('/admin/retainers') < nav.indexOf('/admin/dashboard"'), 'Leads · Consultations · Retainers · Cases · Summary · Guide');
});

/* ── Cases: batched parallel fetch with a short raw cache ── */

test('cases board: ids listed cheaply, rows fetched in parallel batches of 100 WITH a limit (the 25-row trap), cached briefly; only raw rows are cached', async () => {
  const dash = require('../src/services/dashboardService');
  const mondayApi = require('../src/services/mondayApi');
  const calls = [];
  const restore = [stub(mondayApi, 'query', async (q, v) => {
    calls.push({ q, v });
    if (/items_page\(limit: 500/.test(q)) return { boards: [{ items_page: { cursor: null, items: Array.from({ length: 230 }, (_, i) => ({ id: String(i + 1) })) } }] };
    if (/\{ groups \{ id title position \}/.test(q)) return { boards: [{ groups: [], columns: [] }] };   // the board meta (block 3)
    assert.match(q, /items\(ids: \$ids, limit: 100\)/);
    return { items: v.ids.map((id) => ({ id, name: `C${id}`, created_at: '', column_values: [] })) };
  })];
  try {
    dash.invalidateCases();
    const items = await dash.fetchAllItems({ fresh: true });
    assert.equal(items.length, 230);
    assert.match(calls[0].q, /items_page\(limit: 500/, 'the id listing is still the first call');
    // calls picked by what they are (the meta read runs beside the batches), not by position
    const batchCalls = calls.filter((c) => /items\(ids: \$ids, limit: 100\)/.test(c.q));
    assert.deepEqual(batchCalls.map((c) => c.v.ids.length), [100, 100, 30]);
    assert.equal(calls.filter((c) => /\{ groups \{ id title position \}/.test(c.q)).length, 1, 'one meta read per fresh read');
    assert.equal(calls.length, 1 + 3 + 1);
    assert.equal(items[0].id, '1'); assert.equal(items[229].id, '230');
    const n = calls.length;
    await dash.fetchAllItems();
    assert.equal(calls.length, n, 'served from the cache');
    dash.invalidateCases();
    await dash.fetchAllItems();
    assert.ok(calls.length > n, 'invalidated: read again');
  } finally { restore.forEach((r) => r()); dash.invalidateCases(); }
});

/* ── review of f09e491 ── */

test('REVIEW: an invalidation during an in-flight read is never lost — the reload after a delete waits for a read that began AFTER the delete (even when a background refresh was running)', async () => {
  snap._reset();
  let now = 9_000_000, rows = [L(1), L(2)], reads = 0;
  const pending = [];                                  // deferred reads: resolved by the test
  const restore = [stub(snap.io, 'now', () => now), stub(snap.io, 'fetchLeads', () => { reads++; const snapshotRows = rows.slice(); return new Promise((res) => pending.push(() => res(snapshotRows))); })];
  try {
    const first = snap.leads(); pending.shift()(); assert.equal((await first).length, 2);
    now += snap.TTL_MS + 1000;                         // the copy ages: the next view starts a background refresh of the OLD rows
    const view = await snap.getLeadSnapshot();
    assert.equal(view.leads.length, 2); assert.equal(reads, 2, 'background read #2 in flight (pre-delete rows captured)');
    rows = [L(1)];                                     // the delete lands
    snap.invalidate();
    const reload = snap.getLeadSnapshot({ fresh: true });
    pending.shift()();                                 // read #2 completes with the pre-delete rows
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(reads, 3, 'the reload started a third read after the delete');
    pending.shift()();
    const got = await reload;
    assert.deepEqual(got.leads.map((l) => l.id), ['1'], 'the deleted lead is gone on the reload');
    assert.deepEqual((await snap.leads()).map((l) => l.id), ['1'], 'and on the next plain read');
    assert.equal(reads, 3);
    // the scheduler's warm() in flight + a staff create: same rule
    const warm = snap.warm();
    rows = [L(1), L(5)]; snap.invalidate();
    const after = snap.leads();
    pending.shift()();                                 // the warm read completes (pre-create rows)
    await new Promise((r) => setTimeout(r, 5)); pending.shift()();
    await warm;
    assert.deepEqual((await after).map((l) => l.id), ['1', '5'], 'the created lead is on the list that loads right after');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

test('REVIEW: every lead write marks the snapshot (updateLead / createLead), a new direct client marks it, the Cases copy is marked on a case created or deleted', async () => {
  const leadService = require('../src/services/leadService');
  const mondayApi = require('../src/services/mondayApi');
  snap._reset();
  const restore = [stub(mondayApi, 'query', async () => ({ change_multiple_column_values: { id: '1' } })), stub(snap.io, 'fetchLeads', async () => [L(1)])];
  try {
    await snap.leads();
    const before = snap._state();
    await leadService.updateLead('1', { outcome: 'Retain' });
    assert.ok(snap._state().invalidatedAt > before.invalidatedAt, 'updateLead marked the snapshot');
    await leadService.updateLead('1', {});
    assert.equal(snap._state().invalidatedAt, snap._state().invalidatedAt, 'a no-op write is fine');
  } finally { restore.forEach((r) => r()); snap._reset(); }
  const ls = fs.readFileSync(require.resolve('../src/services/leadService'), 'utf8');
  assert.ok((ls.match(/_snapshotChanged\(\);/g) || []).length >= 2, 'updateLead and createLead both mark it');
  const cps = fs.readFileSync(require.resolve('../src/services/consultantPortalService'), 'utf8');
  assert.match(cps, /const leadId = created\.id;\n  invalidateDirectRetainerQueue\(\);/);
  const server = fs.readFileSync(require.resolve('../src/server'), 'utf8');
  assert.match(server, /consultantPortalService\.invalidateLeadsQueue\(\);[^\n]*\n\s*dashboardService\.invalidateCases\(\);/);
  const ho = fs.readFileSync(require.resolve('../src/services/handoffService'), 'utf8');
  assert.match(ho, /create_item returned no id for lead \$\{leadId\}`\);\n  try \{ require\('\.\/dashboardService'\)\.invalidateCases\(\); \}/);
});

test('REVIEW: the Cases copy — a delete during an in-flight refresh is not lost either', async () => {
  const dash = require('../src/services/dashboardService');
  const mondayApi = require('../src/services/mondayApi');
  let ids = ['1', '2'];
  const pending = [];
  const restore = [stub(mondayApi, 'query', (q, v) => {
    if (/items_page\(limit: 500/.test(q)) { const snapshotIds = ids.slice(); return new Promise((res) => pending.push(() => res({ boards: [{ items_page: { cursor: null, items: snapshotIds.map((id) => ({ id })) } }] }))); }
    if (/\{ groups \{ id title position \}/.test(q)) return Promise.resolve({ boards: [{ groups: [], columns: [] }] });   // the board meta (block 3)
    assert.match(q, /items\(ids: \$ids, limit: 100\)/);
    return Promise.resolve({ items: v.ids.map((id) => ({ id, name: 'C' + id, created_at: '', column_values: [] })) });
  })];
  try {
    dash.invalidateCases();
    const first = dash.fetchAllItems(); pending.shift()(); assert.equal((await first).length, 2);
    const bg = dash.fetchAllItems({ fresh: true });  // a read in flight (old ids captured)
    ids = ['1']; dash.invalidateCases();              // the case is deleted meanwhile
    const reload = dash.fetchAllItems();
    pending.shift()(); await new Promise((r) => setTimeout(r, 5)); pending.shift()();
    await bg;
    assert.deepEqual((await reload).map((c) => c.id), ['1'], 'the reload after the delete does not list the deleted case');
  } finally { restore.forEach((r) => r()); dash.invalidateCases(); }
});

test('REVIEW: the page — the warning header keeps its colour; a due follow-up is a cue on the row and a filter; a failed read is said, not shown as an empty list', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const ret = require('../src/routes/adminConsultation').buildRetainersHTML();   // the follow-up filter and the outcome tabs are on the Retainers page (2026-11-05)
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  // 2026-11-12: the folds are tabs now — no fold look left on the page
  assert.ok(!css.includes('.fold') && !html.includes('id="needs-outcome"') && !html.includes('id="nodate"') && !html.includes('id="done-groups"'));
  assert.ok(ret.includes("followUp: { label: 'Follow-up'") && ret.includes("due: 'Due (today or earlier)'") && ret.includes("{ id: 'outcome', label: 'Outcome', title: 'The outcome tabs are above the table; here: the follow-up date', menu: 'facet', facets: ['followUp'] }"),
    'the follow-up filter is on Retainers (its Outcome column), where a follow-up sits once its consultation day has passed');
  assert.ok(!html.includes('id="f-followup"') && !html.includes("facets: ['followUp']"), 'and not on Consultations (it would find almost nothing there)');
  for (const page of [html, ret]) assert.ok(page.includes("if(c.followUpDate) h+=' '+qpill(c.followUpDate<=todayStr()?'amber':'grey','follow-up '+c.followUpDate);"), 'the outcome cell is the same on both pages');
  assert.ok(html.includes('var oc=outcomeCell(c);') && ret.includes("'<td>'+outcomeCell(c)+'</td>'"), 'the Consultations row and the Retainers row show the outcome the same way');
  assert.ok(ret.includes("var d = s(r.followUpDate); return !d ? 'none' : d <= ctx.today() ? 'due' : 'later';"), 'due = today or earlier, Toronto today');
  assert.ok(ret.includes('today: todayStr'), 'the page hands its Toronto today to the list');
  for (const page of [html, ret]) assert.ok(page.includes("if(!r.ok){ return r.json().catch(function(){ return {}; }).then(function(j){ throw new Error(j.error||('HTTP '+r.status)); }); }"));
  for (const page of [html, ret]) for (const m of page.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(m[1]);
});

/* ── Retainers quick filters (Faran 2026-10-16, in place of grouping by outcome) ── */

test('consultationDone: a booked consultation moves to Retainers as soon as its outcome is set — an upcoming one stays; today, an outcome left from an earlier consultation keeps the client on the day\'s list', () => {
  const done = portal.consultationDone, today = '2026-10-16';
  const B = (over) => ({ bookingStatus: 'Booked', ...over });
  const setToday = '2026-10-16T15:05:00.000Z', setEarlier = '2026-09-20T15:00:00.000Z';
  assert.equal(done(B({ bookedSlot: '2026-10-15 10:00' }), today), false, 'no outcome: stays (the Needs outcome list)');
  assert.equal(done(B({ bookedSlot: '2026-10-15 10:00', outcome: 'Follow-Up', outcomeChangedAt: setEarlier }), today), true, 'an earlier day: moves');
  assert.equal(done(B({ bookedSlot: '2026-10-16 09:00', outcome: 'Newsletter', outcomeChangedAt: setToday }), today), true, 'today, the outcome set today: moves at once (Faran 2026-10-16)');
  assert.equal(done(B({ bookedSlot: '2026-10-16 15:00', outcome: 'Follow-Up', outcomeChangedAt: setToday }), today), true, 'set today before the meeting time: moves too — staff chose it today');
  assert.equal(done(B({ bookedSlot: '2026-10-16 15:00', outcome: 'Follow-Up', outcomeChangedAt: setEarlier }), today), false, 'a re-booked client whose outcome is from an earlier consultation stays on today\'s list (review 2026-10-16)');
  assert.equal(done(B({ bookedSlot: '2026-10-16 15:00', outcome: 'Follow-Up' }), today), false, 'today, not known when it was set: stays');
  assert.equal(done(B({ bookedSlot: '2026-10-16 15:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-10-17T02:30:00Z' }), today), true, '10:30 pm Toronto is still today (UTC says tomorrow)');
  assert.equal(done(B({ bookedSlot: '2026-10-16 15:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-10-16T02:30:00Z' }), today), false, '10:30 pm Toronto the day BEFORE (UTC says today)');
  assert.equal(done(B({ bookedSlot: '2026-10-20 09:00', outcome: 'Follow-Up', outcomeChangedAt: setToday }), today), false, 'an upcoming consultation stays whatever its outcome');
  assert.equal(done(B({ bookedSlot: '2026-10-16', outcome: 'Not Wanted', outcomeChangedAt: setToday }), today), true, 'today with no time, set today: moves');
  assert.equal(done(B({ bookedSlot: '', outcome: 'Not Wanted' }), today), true, 'no date at all: the outcome says it happened');
  assert.equal(done(B({ bookedSlot: '2026-10-15 10:00', outcome: 'Don’t Retain — Ineligible' }), today), true, 'an old label reads as its new meaning');
  assert.equal(done(B({ bookedSlot: '2026-10-15 10:00', outcome: 'Something else' }), today), false, 'text that is not an outcome moves nothing');
});

test('getConsultationsBoard: Follow-Up / Newsletter / Not Wanted consultations sit on Retainers once the outcome is set with their outcome group and their consultation fee; today\'s and upcoming ones stay; every Retainers row has a group', async () => {
  snap._reset();
  const rows = [
    L(1, { bookingStatus: 'Booked', bookedSlot: '2026-10-14 10:00', outcome: 'Follow-Up', followUpDate: '2026-10-20', assignedConsultant: 'Shermin Teymouri Mofrad',
      consultPayment: JSON.stringify({ kind: 'cash', amountCents: 20000, on: '2026-10-14', by: 'Melanie', verified: false }) }),
    L(2, { bookingStatus: 'Booked', bookedSlot: '2026-10-20 10:00', outcome: 'Follow-Up' }),
    L(3, { bookingStatus: 'Booked', outcome: 'Newsletter' }),
    L(4, { bookingStatus: 'Booked', bookedSlot: '2026-10-10 10:00', outcome: 'Not Wanted' }),
    L(5, { sourceChannel: 'Direct Retainer', createdAt: '2026-10-02T00:00:00Z', consultPayment: JSON.stringify({ kind: 'cash', amountCents: 100, on: '2026-10-02' }) }),
    L(6, { bookingStatus: 'Booked', bookedSlot: '2026-10-09 10:00', outcome: 'Retain', retainerSent: '2026-10-11', squareConsultTxnId: 'SQ6', consultOption: JSON.stringify({ feeCents: 20000, paidCents: 22600 }) }),
    L(7, { bookingStatus: 'Booked', bookedSlot: '2026-10-14 15:00' }),
    L(8, { bookingStatus: 'Booked', bookedSlot: '2026-10-08 10:00', outcome: 'Follow-Up', retainerFee: '2500' }),
    L(9, { bookingStatus: 'Booked', bookedSlot: '2026-10-15 09:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-09-30T14:00:00Z' }),
    L(10, { bookingStatus: 'Booked', bookedSlot: '2026-10-15 10:00', outcome: 'Newsletter', outcomeChangedAt: '2026-10-15T14:45:00Z' }),
  ];
  const restore = [stub(snap.io, 'fetchLeads', async () => rows)];
  try {
    const b = await portal.getConsultationsBoard({ now: new Date('2026-10-15T16:00:00Z') });   // noon in Toronto
    assert.deepEqual(b.consultations.map((r) => r.id), ['7', '9', '2'], 'no outcome yet, today with an outcome from an earlier consultation, or upcoming');
    assert.deepEqual(b.retainers.map((r) => [r.id, r.stage, r.outcomeGroup]),
      [['6', 'Sent', 'Retain'], ['8', 'Fee set', 'Follow-Up'], ['5', 'New', 'Retain'], ['4', '', 'Not Wanted'], ['1', '', 'Follow-Up'], ['10', '', 'Newsletter'], ['3', '', 'Newsletter']],
      'by stage; no retainer under way last, oldest consultation first (no date last)');
    const r1 = b.retainers.find((r) => r.id === '1');
    assert.equal(r1.outcome, 'Follow-Up'); assert.equal(r1.followUpDate, '2026-10-20'); assert.equal(r1.kind, 'booked'); assert.equal(r1.consultant, 'Shermin Teymouri Mofrad');
    assert.deepEqual([r1.paid, r1.paidCents, r1.paidBy, r1.paidOn, r1.paidVerified], ['cash', 20000, 'Melanie', '2026-10-14', false], 'the consultation fee travels with the row');
    const r6 = b.retainers.find((r) => r.id === '6');
    assert.deepEqual([r6.paid, r6.paidCents], ['app', 22600]);
    const r5 = b.retainers.find((r) => r.id === '5');
    assert.deepEqual([r5.paid, r5.paidCents], ['cash', 100], 'a fee staff recorded for a direct client still shows (the page says n/a only when there is none)');
    const r4 = b.retainers.find((r) => r.id === '4');
    assert.deepEqual([r4.paid, r4.paidCents], ['', null], 'nothing recorded yet');
    const ids = [...b.consultations, ...b.retainers].map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, 'one row, one tab');
    assert.equal(ids.length, 10, 'and every row on one');
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

function quickFns() {
  const html = require('../src/routes/adminConsultation').buildRetainersHTML();   // the Retainers page (2026-11-05)
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const outs = js.match(/var RET_TABS=(\[[^\]]*\])/)[1], apart = js.match(/var RET_APART=(\[[^\]]*\])/)[1];
  const a = js.indexOf('function cleanOutcomes('), b = js.indexOf('function renderRetainerList(');
  const loc = { search: '' };
  const fns = new Function('window', 'history', `var RET_TABS=${outs}, RET_APART=${apart}; ${js.slice(a, b)}; return { cleanOutcomes, retInitial, retOnChange, retCase: typeof retCase === 'function' ? retCase : null, RET_TABS, RET_APART };`)({ location: loc }, { replaceState() {} });
  // the outcome group of a row is the list spec's (listSpecs.js) — the "quick" facet behind the tabs
  const LT = require('../src/routes/listFilters').listCore(require('../src/routes/listSpecs').retainerListSpec({ outcomes: fns.RET_TABS, apart: fns.RET_APART, today: () => '' }));
  fns.LT = LT;
  fns.retGroup = (r) => LT.valuesOf('outcome', r)[0];
  fns.loc = loc;
  return fns;
}

test('page: the Retainers outcome tabs (like the Leads page, 2026-11-05 point 7) — one per outcome plus All last, counts from the other filters; opens on Retain; the tab is kept until the browser tab closes; a link opens a tab; an Outcome column; a follow-up filter', () => {
  const html = require('../src/routes/adminConsultation').buildRetainersHTML();   // its own page since 2026-11-05
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(m[1]);
  const f = quickFns();
  assert.deepEqual(f.RET_TABS, [...require('../config/outcomes').OUTCOME_LABELS, 'Retained'], 'the tabs are the four outcomes, from config, then Retained (point 8)');
  assert.deepEqual(f.RET_APART, ['Retained'], 'Retained is kept apart from All');
  assert.equal(f.RET_TABS[0], 'Retain', 'Retain is the first tab — the one a new browser tab opens on');
  assert.ok(!require('../config/outcomes').OUTCOME_LABELS.includes('Retained'), 'Retained is a tab, never an outcome (the outcome write-validator)');
  assert.deepEqual(f.cleanOutcomes(['Follow-Up', 'Newsletter', 'Follow-Up', 'junk', '', ' Not Wanted ']), ['Follow-Up', 'Newsletter', 'Not Wanted'], 'only real outcomes, once each');
  assert.deepEqual(f.cleanOutcomes(''.split(',')), []);
  assert.equal(f.retGroup({ outcomeGroup: 'Newsletter' }), 'Newsletter');
  assert.equal(f.retGroup({}), 'Retain', 'a row without a group counts under Retain');
  // 2026-11-05: the tabs are the shared list engine's "quick" facet in tabs mode (listFilters.js renderQuick: one per
  // outcome then All, role=tab, counts from the other filters) — the same engine and look as the Leads page tabs.
  for (const s of ['<div class="lt-tabs" id="r-quick" role="tablist" aria-label="Retainers &amp; follow-ups by outcome"></div>', '<div class="q-head r-tools">',
    '<th>Consultant</th><th>Outcome</th><th>Consult fee</th><th>Retainer fee</th>',
    "((c.kind==='direct' && !c.paid)?'<span class=\"pill grey\" title=\"Direct retainer client — no consultation\">n/a</span>':paidPill(c))",
    "u.searchParams.set('outcome',l.length?l[0]:'All');", "retOnChange(RetainerTable.state());", "function retInitial(st){ var p=new URLSearchParams(window.location.search).get('outcome'); if(p===null) return false;",
    "quick: { facet: 'outcome', box: 'r-quick', tabs: true, allLast: true, all: 'All', storeKey: 'tdot_list_retainers_tab', default: (ctx.outcomes || [])[0],",
    "initial: retInitial, onChange: retOnChange", "{ outcomes: RET_TABS, apart: RET_APART, today: todayStr, hints: RET_HINTS, initial: retInitial, onChange: retOnChange }",
    "role=\"tab\" class=\"lt-tab'", "key: 'tdot_list_retainers'",
    '.pill.red {', 'colspan="12"']) assert.ok(html.includes(s), s);
  for (const gone of ['class="quick"', '.quick button', 'aria-label="Show by outcome"', "label: 'Show'", "lsSet('tdot_ret_outcomes'", 'function setRout(', 'function paidMatch(', "['rf-search',", "u.searchParams.set('tab'", 'function setTab(']) assert.ok(!html.includes(gone), 'gone: ' + gone);
  assert.ok(html.indexOf('initial: retInitial') < html.indexOf('<script>load();'), 'the link\'s choice is read before the first render');
  // a link opens a tab (true = a link chose it, so the engine does not put the kept tab over it); a bare ?outcome= opens All
  const st = { sel: {} }; f.loc.search = '?outcome=Follow-Up,junk'; assert.equal(f.retInitial(st), true); assert.deepEqual(st.sel.outcome, ['Follow-Up']);
  const st1 = { sel: {} }; f.loc.search = '?outcome=Newsletter,Follow-Up'; assert.equal(f.retInitial(st1), true); assert.deepEqual(st1.sel.outcome, ['Newsletter'], 'an old link naming several opens the first');
  const st2 = { sel: { outcome: ['Retain'] } }; f.loc.search = '?outcome='; assert.equal(f.retInitial(st2), true); assert.equal(st2.sel.outcome, undefined, 'a bare ?outcome= opens All');
  const st3 = { sel: { outcome: ['Retain'] } }; f.loc.search = ''; assert.equal(f.retInitial(st3), false); assert.deepEqual(st3.sel.outcome, ['Retain'], 'no link: the kept tab is used');
  const st4 = { sel: { outcome: ['Retain'] } }; f.loc.search = '?outcome=Follow%20Up'; assert.equal(f.retInitial(st4), false, 'a link naming no outcome we know is not a link: the kept tab is used'); assert.deepEqual(st4.sel.outcome, ['Retain']);
  const st5 = { sel: { outcome: ['Retain'] } }; f.loc.search = '?outcome=All'; assert.equal(f.retInitial(st5), true); assert.equal(st5.sel.outcome, undefined, '?outcome=All opens All');
  // the address always names the tab shown, All too — so the address and the tab never disagree
  assert.ok(html.indexOf('retOnChange(RetainerTable.state());') > html.indexOf("api: 'RetainerTable'"), 'named once the list is set up');
});

test('page: one consultation-fee rule for both tabs (the Paid / Consult fee header filters)', () => {
  // 2026-11-05: each row has ONE fee value; "Paid (any way)" = app + staff ticked together (test/listSpecs.test.js).
  const { listCore } = require('../src/routes/listFilters'), S = require('../src/routes/listSpecs');
  const C = listCore(S.consultListSpec({})), R = listCore(S.retainerListSpec({ outcomes: [], today: () => '' }));
  const row = (paid) => ({ paid, kind: 'booked' });
  assert.deepEqual(['app', 'cash', 'e-transfer', 'waived', ''].map((p) => C.valuesOf('paid', row(p))[0]), ['app', 'staff', 'staff', 'waived', 'none']);
  assert.deepEqual(['app', 'cash', 'e-transfer', 'waived', ''].map((p) => R.valuesOf('paid', row(p))[0]), ['app', 'staff', 'staff', 'waived', 'none'], 'the same on Retainers');
});

test('page: it is "Retainers & follow-ups" — a Follow-Up client is someone the team calls back, never shown as retained (Faran 2026-10-16); its own page since 2026-11-05', () => {
  const html = require('../src/routes/adminConsultation').buildRetainersHTML();
  assert.ok(html.includes('<span class="nav-txt">Retainers</span>') && html.includes('title="Retainers &amp; follow-ups"'), 'the top bar');
  assert.ok(html.includes('<h1 class="page-h" style="margin:0">Retainers &amp; follow-ups <span id="r-count"'));
  assert.ok(html.includes('<b>Follow-Up</b>: call the client back (not retained)'));
  assert.ok(html.includes("'Follow-Up':'The team calls the client back — not retained'"));
  assert.ok(!html.includes('No clients at the retainer stage') && !html.includes('No retainer clients match'));
});

// Every consultation stays on the Consultations page (Faran 2026-11-11): the completed ones in month groups.
test('completedConsultation: an outcome (at once), a retainer under way or a retained client = completed, with where the client is now; never a direct retainer client or an unbooked lead', () => {
  const cc = (l) => portal.completedConsultation(l, '2026-11-11');
  const B = { bookingStatus: 'Booked', bookedSlot: '2026-11-05 10:00' };
  assert.equal(cc({ ...B }), null, 'no outcome yet: still to be decided');
  assert.equal(cc({ bookingStatus: 'Not Yet', outcome: 'Follow-Up' }), null, 'never booked: not a consultation');
  assert.equal(cc({ sourceChannel: 'Direct Retainer', conversionStatus: 'Retained', retainerPaid: '2026-11-01' }), null, 'a direct retainer client had no consultation');
  assert.deepEqual(cc({ ...B, outcome: 'Follow-Up' }), { now: 'Following up', tone: 'amber' });
  assert.deepEqual(cc({ ...B, outcome: 'Newsletter' }), { now: 'Newsletter list', tone: 'grey' });
  assert.deepEqual(cc({ ...B, outcome: 'Not Wanted' }), { now: 'Closed', tone: 'grey' });
  assert.deepEqual(cc({ ...B, outcome: 'Retain' }), { now: 'Retainer to send', tone: 'amber' });
  assert.deepEqual(cc({ ...B, bookedSlot: '2026-11-20 10:00', outcome: 'Retain' }), { now: 'Retainer to send', tone: 'amber' }, 'Retain before the day: completed at once');
  assert.deepEqual(cc({ ...B, bookedSlot: '2026-11-11 10:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-11-11T16:00:00Z' }), { now: 'Following up', tone: 'amber' }, 'today, the outcome set today: at once');
  // review 2026-11-11: a client who books AGAIN keeps the new meeting on the upcoming list — the old outcome is still on the row
  assert.equal(cc({ ...B, bookedSlot: '2026-11-11 14:00', outcome: 'Follow-Up', outcomeChangedAt: '2026-10-02T16:00:00Z' }), null, 'today, the outcome from an earlier consultation');
  assert.equal(cc({ ...B, bookedSlot: '2026-11-20 10:00', outcome: 'Not Wanted', outcomeChangedAt: '2026-10-02T16:00:00Z' }), null, 'a later day: upcoming until then (as on the Retainers page)');
  // review 2026-11-11: a held or abandoned booking attempt is not a consultation (its slot text stays behind)
  assert.equal(cc({ bookingStatus: 'Abandoned', bookedSlot: '2026-11-05 10:00', outcome: 'Not Wanted' }), null);
  assert.equal(cc({ bookingStatus: 'Slot Held', bookedSlot: '2026-11-05 10:00', conversionStatus: 'Retained' }), null);
  assert.deepEqual(cc({ bookingStatus: 'Abandoned', bookedSlot: '2026-11-05 10:00', consultationHeld: '2026-11-05', outcome: 'Not Wanted' }), { now: 'Closed', tone: 'grey' }, '…unless it was held');
  // review 2026-11-11: a lead converted to a direct retainer client AFTER its consultation keeps the consultation
  assert.deepEqual(cc({ ...B, consultationHeld: '2026-11-05', directClient: 'Yes' }), { now: 'Retainer to send', tone: 'amber' });
  assert.deepEqual(cc({ ...B, directClient: 'Yes', conversionStatus: 'Retained' }), { now: 'Retained', tone: 'green' });
  assert.deepEqual(cc({ ...B, outcome: 'Retain', retainerSent: '2026-11-06' }), { now: 'Retainer sent', tone: 'blue' });
  assert.deepEqual(cc({ ...B, retainerSent: '2026-11-06', retainerSigned: '2026-11-07' }), { now: 'Retainer signed', tone: 'blue' }, 'a retainer under way with the outcome left blank');
  assert.deepEqual(cc({ ...B, outcome: 'Retain', retainerSigned: '2026-11-07', retainerPaid: '2026-11-08' }), { now: 'Retainer paid', tone: 'blue' });
  assert.deepEqual(cc({ ...B, outcome: 'Retain', conversionStatus: 'Retained', clientMasterItemId: '9' }), { now: 'Retained', tone: 'green' });
  assert.deepEqual(cc({ bookingStatus: 'Booked', outcome: 'Follow-Up' }), { now: 'Following up', tone: 'amber' }, 'booked by hand with no time');
  assert.deepEqual(cc({ bookingStatus: '', bookedSlot: '2026-10-01 09:00', conversionStatus: 'Retained' }), { now: 'Retained', tone: 'green' }, 'a consultation time is enough');
});

test('getConsultationsBoard withCompleted: each consultation is in exactly one of upcoming / completed; latest first; the case number where there is a case; no email or phone; the other pages are as before', async () => {
  snap._reset();
  const rows = [
    L(1, { bookingStatus: 'Booked', bookedSlot: '2026-10-20 11:00' }),                                          // upcoming
    L(2, { bookingStatus: 'Booked', bookedSlot: '2026-10-14 15:00', outcome: 'Follow-Up' }),                    // yesterday, an outcome
    L(3, { bookingStatus: 'Booked', bookedSlot: '2026-10-09 10:00', outcome: 'Retain', retainerSent: '2026-10-10' }),
    L(4, { bookingStatus: 'Booked', bookedSlot: '2026-09-02 10:00', outcome: 'Retain', conversionStatus: 'Retained', clientMasterItemId: '77' }),
    L(5, { sourceChannel: 'Direct Retainer', conversionStatus: 'Retained', clientMasterItemId: '78' }),          // no consultation
    L(6, { bookingStatus: 'Booked', outcome: 'Not Wanted' }),                                                    // no time
    L(7),                                                                                                        // a lead
  ];
  const dash = require('../src/services/dashboardService');
  const restore = [stub(snap.io, 'fetchLeads', async () => rows), stub(dash, 'fetchAllItems', async () => [{ id: '77', column_values: [{ id: 'text_mm142s49', text: '2026-EE-004' }] }])];
  try {
    const now = new Date('2026-10-15T16:00:00Z');
    const b = await portal.getConsultationsBoard({ now, withCompleted: true });
    assert.deepEqual(b.consultations.map((r) => r.id), ['1']);
    for (const l of rows) assert.ok(b.consultations.filter((r) => r.id === l.id).length + b.completed.filter((r) => r.id === l.id).length <= 1, 'never in both');
    assert.deepEqual(b.completed.map((r) => [r.id, r.now]), [['2', 'Following up'], ['3', 'Retainer sent'], ['4', 'Retained'], ['6', 'Closed']], 'the latest consultation first, no time last');
    assert.ok(b.completed.every((r) => r.done === true && !('clientMasterItemId' in r)));
    assert.equal(b.completed[2].caseRef, '2026-EE-004');
    assert.ok(!('caseRef' in b.completed[0]), 'a case number only where there is a case');
    assert.ok(!JSON.stringify(b).includes('x@y.co') && !JSON.stringify(b).includes('555-0142'), 'a list, not a record');
    // without the flag: exactly as before — the early Follow-Up is still upcoming, nothing completed is sent
    const plain = await portal.getConsultationsBoard({ now });
    assert.equal(plain.completed, undefined);
    assert.deepEqual(plain.consultations.map((r) => r.id), ['1']);
    assert.deepEqual(plain.retainers.map((r) => r.id).sort(), ['2', '3', '6']);
  } finally { restore.forEach((r) => r()); snap._reset(); }
});

// Faran 2026-11-12: four fixed tabs (Booked · Needs outcome · Completed · No date) over one table, with a month chooser on Completed.
test('page: four tabs over one table — each consultation under exactly one tab; the Date filter is kept per tab; Now has its own column and filter', () => {
  const { listCore } = require('../src/routes/listFilters'), S = require('../src/routes/listSpecs');
  const q = require('../src/routes/adminConsultation').buildQueueHTML();
  for (const s of ["bindRowClicks(tb, (tab==='done'||tab==='all')?'?from=consultations':'')", "rows=latestFirst(rows);", "if(st&&st.sort&&st.sort.key&&window.ConsultTable) rows=ConsultTable.core.sortRows(rows,st.sort);", 'id="cq-tabs"', 'id="cq-month"', 'function renderMonthBar(', "MONTH_KEY={ done:'tdot_list_consult_month', all:'tdot_list_consult_month_all' }", "ALLROWS=(d.consultations||[]).concat(d.completed||[]);", '<th>Now</th>',
    // 14 columns since Booked on (2026-12-23, the 3rd): Now is the 13th, the delete button the 14th; Ready (the 8th) is hidden on the two past tabs
    '#cq-table:not(.tab-done):not(.tab-all) th:nth-child(13), #cq-table:not(.tab-done):not(.tab-all) td.c-now { display:none; }', '#cq-table.tab-done th:nth-child(14), #cq-table.tab-done td.c-del { display:none; }',
    '#cq-table.tab-needs th:nth-child(8), #cq-table.tab-needs td.c-ready, #cq-table.tab-done th:nth-child(8), #cq-table.tab-done td.c-ready { display:none; }',
    // a little less side space, so the All tab still fits a 1280px-wide window (measured in a real browser, 2026-11-20)
    '#cq-table th, #cq-table td { padding-left:10px; padding-right:10px; }']) assert.ok(q.includes(s), s);
  assert.ok(!require('../src/routes/adminConsultation').buildRetainersHTML().includes('#cq-table'), 'the Retainers page has none of the Consultations table rules');
  for (const gone of ['th:nth-child(11)', 'th:nth-child(12)', 'th:nth-child(7)', 'colspan="12"', 'colspan="13"']) assert.ok(!q.includes(gone), 'gone: ' + gone);
  // the positions in the CSS are the positions of the columns the engine draws, and of the header the page starts with
  const colIds = S.consultListOpts({}).cols.map((c) => c.id);
  assert.deepEqual([colIds.indexOf('bookedOn') + 1, colIds.indexOf('ready') + 1, colIds.indexOf('now') + 1, colIds.indexOf('del') + 1, colIds.length], [3, 8, 13, 14, 14]);
  const staticHead = (q.match(/<tr id="cq-headrow">([\s\S]*?)<\/tr>/)[1].match(/<th>[^<]*<\/th>/g) || []).map((x) => x.replace(/<\/?th>/g, ''));
  assert.deepEqual(staticHead, S.consultListOpts({}).cols.map((c) => c.label), 'the header before the script runs = the columns the engine draws');
  for (const gone of ['function renderDone(', 'id="done-groups"', 'show / hide', 'function consultBucket(']) assert.ok(!q.includes(gone), 'gone: ' + gone);
  const spec = S.consultListSpec({ today: () => '2026-11-11' }), LT = listCore(spec), o = S.consultListOpts({});
  const rows = [
    { id: 'a', bookedSlot: '2026-11-11 10:00' }, { id: 'c', bookedSlot: '2026-11-13 10:00' },
    { id: 'n', bookedSlot: '2026-11-03 10:00' }, { id: 'x', bookedSlot: '2026-11-03 10:00', direct: 'Existing client' },
    { id: 'b', bookedSlot: '2026-09-02 10:00', outcome: 'Retain', done: true, now: 'Retained' }, { id: 'd', bookedSlot: '', done: true, now: 'Closed' },
    { id: 'z', bookedSlot: '' },
  ];
  assert.deepEqual(rows.map((r) => LT.valuesOf('tab', r)[0]), ['booked', 'booked', 'needs', 'booked', 'done', 'done', 'nodate']);
  const on = (tab, from) => { const st = LT.emptyState(); st.sel.tab = [tab]; if (from) LT.setDates(st, from, from); return st; };
  assert.deepEqual(LT.filterRows(rows, on('booked', '2026-11-11')).map((r) => r.id), ['a']);
  assert.deepEqual(LT.filterRows(rows, on('booked')).map((r) => r.id), ['a', 'c', 'x']);
  // every tab but No date has a date filter of its own (2026-11-12)
  assert.deepEqual(LT.filterRows(rows, on('needs', '2026-11-03')).map((r) => r.id), ['n']);
  assert.deepEqual(LT.filterRows(rows, on('needs', '2026-11-11')).map((r) => r.id), []);
  assert.deepEqual(LT.filterRows(rows, on('done', '2026-09-02')).map((r) => r.id), ['b'], 'a completed consultation with no date is hidden while a range is on');
  assert.deepEqual(LT.filterRows(rows, on('done')).map((r) => r.id), ['b', 'd']);
  assert.deepEqual(LT.filterRows(rows, on('nodate', '2026-11-11')).map((r) => r.id), ['z'], 'No date: no date filter');
  assert.deepEqual(LT.chips(on('nodate', '2026-11-11')), []);
  // a range on one tab never changes another tab's number
  assert.deepEqual(LT.facetCounts(rows, on('booked', '2026-11-11'), 'tab').map((x) => [x.label, x.count]), [['Booked', 1], ['Needs outcome', 1], ['Completed', 2], ['No date', 1]]);
  assert.deepEqual(LT.chips(on('done')), [], 'the tab is not a chip');
  assert.deepEqual(LT.clearAll(on('done')).sel, { tab: ['done'] }, 'Clear filters keeps the tab');
  const st = on('done'); st.sel.now = ['Retained'];
  assert.deepEqual(LT.filterRows(rows, st).map((r) => r.id), ['b']);
  assert.deepEqual([o.quick.facet, o.quick.box, o.quick.tabs, o.quick.allLast, o.quick.all, o.quick.default, o.quick.values.join()], ['tab', 'cq-tabs', true, true, 'All', 'booked', 'booked,needs,done,nodate']);
  // All (no tab chosen) = the four lists together, with its OWN date range: it narrows every row (no date = hidden while it is on)
  const all = LT.emptyState(); LT.setDates(all, '2026-11-03', '2026-11-11');
  assert.deepEqual(LT.filterRows(rows, all).map((r) => r.id), ['a', 'n', 'x']);
  assert.equal(rows.filter((r) => LT.passesAll(r, all, 'tab')).length, 3, 'the All tab\'s number = the rows it shows');
  assert.deepEqual(LT.facetCounts(rows, all, 'tab').map((x) => x.count), [3, 1, 2, 1], 'All\'s range leaves the four tabs\' numbers alone');
  assert.equal(LT.filterRows(rows, LT.emptyState()).length, rows.length, 'no date chosen: every consultation');
  assert.ok(o.quick.storeKey.indexOf('tdot_list_') === 0, 'Sign Out forgets the kept tab');
  assert.deepEqual(o.cols.slice(-3).map((c) => [c.id, (c.facets || []).join()]), [['outcome', 'outcome'], ['now', 'now'], ['del', '']]);
});

test('listTableUi, Consultations tabs: a new browser tab opens on Booked; All is the last tab and is kept when chosen; an unknown kept tab falls back to Booked', () => {
  const { listTableUi, listCore } = require('../src/routes/listFilters'), S = require('../src/routes/listSpecs');
  const el = () => ({ innerHTML: '', setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, classList: { add() {}, remove() {}, contains() { return false; } }, appendChild() {}, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, contains() { return false; }, style: {} });
  const open = (store) => {
    const seen = [], box = el();
    const win = { document: { getElementById: (id) => (id === 'cq-tabs' ? box : null), createElement: el, body: el(), addEventListener() {}, activeElement: null, documentElement: el() },
      sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } }, addEventListener() {}, location: { search: '' },
      renderConsultList: (rows, why, st) => { seen.push(((st.sel.tab || ['(all)'])).join()); return null; } };
    const o = Object.assign({}, S.consultListOpts({}), { serverSearch: null });
    const api = listTableUi(listCore(S.consultListSpec({})), o, win) || win[o.api];
    api.setRows([]);
    return { seen, api, box, store };
  };
  const r = open({});
  assert.deepEqual(r.seen, ['booked']);
  const labels = (r.box.innerHTML.match(/data-quick="[^"]*"/g) || []);
  assert.deepEqual(labels, ['data-quick="booked"', 'data-quick="needs"', 'data-quick="done"', 'data-quick="nodate"', 'data-quick=""'], 'four tabs, then All');
  assert.ok(r.api.core && typeof r.api.core.valuesOf === 'function', 'the page can ask which tab a row is under');
  assert.deepEqual(open({ tdot_list_consult_tab4: 'done' }).seen, ['done']);
  assert.deepEqual(open({ tdot_list_consult_tab4: '' }).seen, ['(all)'], 'All was chosen: kept');
  assert.deepEqual(open({ tdot_list_consult_tab4: 'gone' }).seen, ['booked']);
});

// 2026-11-12: the row markup, run for real — a doubled quote once broke the delete button's lead id without any test noticing.
test('page row: 14 cells (Booked on is the third, Ready the eighth); the delete button carries the lead id; a completed row has the Now cell and no delete button', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const ctx = { escHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), todayStr: () => '2026-11-12', TDOT_DEL_SVG: '<svg/>', Intl };
  vm.createContext(ctx);
  vm.runInContext(['qpill', 'paidPill', 'outcomeCell', 'dParts', 'dAdd', 'dLabel', 'dateCell', 'timeCell', 'bookedOnCell', 'directPill', 'nowCell', 'readyPill', 'rowHtml'].map(pick).join('\n'), ctx);
  const up = ctx.rowHtml({ id: '77', name: 'A "B"', bookedSlot: '2026-11-12 10:00', adminDelete: true });
  assert.equal((up.match(/<td/g) || []).length, 14);
  const cellsOf = (h) => h.split('<td').slice(1).map((x) => '<td' + x.replace(/<\/tr>$/, ''));
  assert.equal(cellsOf(up)[7], '<td class="c-ready"><span class="pill grey">—</span></td>', 'the eighth cell; a row with no Ready word: a dash, no error');
  assert.equal(cellsOf(up)[6], '<td>—</td>', 'Mode is the seventh');
  assert.ok(cellsOf(up)[8].startsWith('<td><span class="pill grey">—</span></td>'), 'Agreement is now the ninth');
  assert.equal(cellsOf(up)[2], '<td class="c-booked"><span class="muted" title="There is no record of when this booking was added">Not known</span></td>', 'Booked on, the third: not known');
  assert.match(up, /<td class="c-now"><\/td><td class="c-del"><button class="del-btn" type="button" data-del-lead="77" data-del-admin-only="1" title="/);
  const done = ctx.rowHtml({ id: '78', name: 'C', bookedSlot: '2026-10-02 10:00', outcome: 'Retain', done: true, now: 'Retained', nowTone: 'green', caseRef: '2026-EE-004' });
  assert.equal((done.match(/<td/g) || []).length, 14);
  assert.match(done, /<td class="c-now"><span class="pill green">Retained<\/span> <a class="case-lnk" href="\/admin\/case\/2026-EE-004"/);
  assert.match(done, /<td class="c-del"><\/td><\/tr>$/);
  assert.ok(!done.includes('data-del-lead'));
  // The Ready pill (2026-11-20): the six words, each with its colour and its hover line; the second argument is the row's
  // Ready filter value from the list engine — 'over' (the consultation day has passed) is always a dash.
  const cell = (row, v) => cellsOf(ctx.rowHtml({ id: '1', name: 'N', bookedSlot: '2026-11-13 10:00', ...row }, v))[7];
  const pill = (cls, tip, word) => `<td class="c-ready"><span class="pill ${cls}" title="${tip}">${word}</span></td>`;
  assert.equal(cell({ ready: 'ready', agreementSent: '2026-11-01', agreementSigned: '2026-11-02', preConsultSubmitted: true }, 'ready'), pill('green', 'Agreement signed 2026-11-02. Pre-consultation form submitted.', 'Ready'));
  assert.equal(cell({ ready: 'agreement', agreementSent: '2026-11-01', preConsultSubmitted: true }, 'notready'), pill('amber', 'The agreement was sent 2026-11-01 and is not signed yet. The form is in.', 'Missing agreement'));
  assert.equal(cell({ ready: 'form', agreementSent: '2026-11-01', agreementSigned: '2026-11-02' }, 'notready'), pill('amber', 'The agreement is signed (2026-11-02). The pre-consultation form is not filled in yet.', 'Missing form'));
  assert.equal(cell({ ready: 'both', agreementSent: '2026-11-01' }, 'notready'), pill('red', 'Sent 2026-11-01. The agreement is not signed and the form is not filled in.', 'Missing both'));
  assert.equal(cell({ ready: 'notsent' }, 'notready'), pill('amber', 'The consultation agreement has not been sent to this client. Open the record — it says why.', 'Not sent yet'));
  assert.equal(cell({ ready: 'notasked' }, 'notasked'), pill('grey', 'The consultation agreement was not sent — staff chose not to, or it is a direct consultation added without it.', 'Not asked'));
  // neither "never sent" hover says the form was not sent: the form reminder and "Re-send links" email the form link by themselves
  for (const w of ['notsent', 'notasked']) assert.ok(!/form/i.test(cell({ ready: w, preConsultSubmitted: true }, w === 'notsent' ? 'notready' : 'notasked')), 'no word about the form — ' + w);
  const dash = '<td class="c-ready"><span class="pill grey">—</span></td>';
  for (const w of ['ready', 'agreement', 'form', 'both', 'notsent', 'notasked']) assert.equal(cell({ ready: w, agreementSent: '2026-11-01' }, 'over'), dash, 'a past consultation: a dash whatever the word — ' + w);
  for (const w of [undefined, null, '', 'constructor', '__proto__', 'READY', 7, {}]) assert.equal(cell({ ready: w }, '__none__'), dash, 'a word the page does not know: a dash, no error — ' + String(w));
  assert.equal(cell({ ready: 'both', agreementSent: '"><b>x' }, 'notready'), pill('red', 'Sent &quot;&gt;&lt;b&gt;x. The agreement is not signed and the form is not filled in.', 'Missing both'), 'a date typed by hand in Monday is escaped');
  // the other pills did not move or change: Agreement, Pre-consult, Paid, Outcome follow, as before
  const full = cellsOf(ctx.rowHtml({ id: '1', name: 'N', bookedSlot: '2026-11-13 10:00', meetingType: 'Virtual', ready: 'form', agreementSent: '2026-11-01', agreementSigned: '2026-11-02', paid: 'app', paidCents: 22600, outcome: 'Retain' }, 'notready'));
  assert.deepEqual(full.slice(6, 12), ['<td>Virtual</td>', pill('amber', 'The agreement is signed (2026-11-02). The pre-consultation form is not filled in yet.', 'Missing form'),
    '<td><span class="pill green">Signed 2026-11-02</span></td>', '<td><span class="pill amber">Pending</span></td>', '<td><span class="pill green">Paid (app) $226</span></td>', '<td><span class="pill green">Retain</span></td>']);
});

// review 2026-11-12: Now belongs to Completed / All — off those tabs the column is not on view, so it must not act unseen.
// (The Date filter needs no such care since each tab has its own range: the old put-back, KEPT_DATE, is gone.)
test('page: leaving Completed takes a Now choice (and a Now sort) off; opening Needs outcome or Completed takes a Ready choice (and a Ready sort) off; the Date put-back and its CSS are gone', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const applied = [];
  const ctx = { window: { ConsultTable: { apply: (w) => applied.push(w) } }, TAB_TEXT: { booked: 1, needs: 1, done: 1, nodate: 1, all: 1 } };
  ctx.ConsultTable = ctx.window.ConsultTable;   // in a page, window's properties are globals
  vm.createContext(ctx);
  vm.runInContext(pick('consultTab') + '\n' + pick('consultOnChange'), ctx);
  const st = { dates: { booked: { from: '2026-11-12', to: '2026-11-12' } }, sel: { tab: ['booked'] }, sort: null };
  ctx.consultOnChange(st); assert.deepEqual(applied, []);
  st.sel.tab = ['done']; st.sel.now = ['Retained']; st.sort = { key: 'now', dir: 'asc' }; ctx.consultOnChange(st);
  assert.deepEqual([st.sel.now.join(), st.sort.key, applied.length], ['Retained', 'now', 0], 'Now stays on Completed');
  st.sel.tab = ['needs']; ctx.consultOnChange(st);
  assert.deepEqual([st.sel.now, st.sort, applied.join()], [undefined, null, 'data'], 'Now is taken off when leaving for a tab without the column — the filter and the sort');
  assert.deepEqual(st.dates, { booked: { from: '2026-11-12', to: '2026-11-12' } }, 'the dates are never touched here');
  delete st.sel.tab; st.sel.now = ['Closed']; st.sort = { key: 'now', dir: 'desc' }; ctx.consultOnChange(st);   // All: the column is on view
  assert.deepEqual([st.sel.now.join(), st.sort.key, applied.length], ['Closed', 'now', 1]);
  st.sel.tab = ['booked']; delete st.sel.now; st.sort = { key: 'paid', dir: 'asc' }; ctx.consultOnChange(st);
  assert.deepEqual([st.sort.key, applied.length], ['paid', 1], 'any other sort is shared by every tab');
  // Ready (2026-11-20) is the column of the tabs still to happen: opening Needs outcome or Completed takes its filter and its sort off
  for (const [tab, kept] of [['booked', true], ['nodate', true], [null, true], ['needs', false], ['done', false]]) {
    const n = applied.length, s2 = { sel: { ready: ['notready'], consultant: ['S'] }, sort: { key: 'ready', dir: 'asc' } };
    if (tab) s2.sel.tab = [tab];
    ctx.consultOnChange(s2);
    assert.deepEqual([s2.sel.ready, s2.sort, applied.length - n], kept ? [['notready'], { key: 'ready', dir: 'asc' }, 0] : [undefined, null, 1], 'Ready on ' + (tab || 'All'));
    assert.deepEqual(s2.sel.consultant, ['S'], 'no other filter is touched');
  }
  // …the filter alone, or the sort alone; and Now is still handled as before beside it
  const s3 = { sel: { tab: ['needs'], ready: ['notready'] }, sort: { key: 'paid', dir: 'asc' } }; ctx.consultOnChange(s3);
  assert.deepEqual([s3.sel.ready, s3.sort.key], [undefined, 'paid']);
  const s4 = { sel: { tab: ['done'], now: ['Retained'] }, sort: { key: 'ready', dir: 'desc' } }; ctx.consultOnChange(s4);
  assert.deepEqual([s4.sel.now, s4.sort], [['Retained'], null], 'Completed: Now stays, the Ready sort goes');
  const s5 = { sel: { tab: ['needs'], now: ['Retained'], ready: ['ready'] }, sort: { key: 'now', dir: 'desc' } }, n5 = applied.length; ctx.consultOnChange(s5);
  assert.deepEqual([s5.sel.now, s5.sel.ready, s5.sort, applied.length - n5], [undefined, undefined, null, 1], 'Needs outcome: both go, one redraw');
  assert.ok(html.includes("listCore((") && html.includes("{ onChange: consultOnChange }"));
  for (const gone of ['KEPT_DATE', ':has([data-chip="date"])', '#cq-headrow th:first-child .th-f { display:none; }']) assert.ok(!html.includes(gone), 'gone: ' + gone);
});

// Faran 2026-11-12: the month chooser on Completed (one month, opening on the current one) and on All ("All months" first).
test('page month chooser: Completed opens on the current month (else the newest); All opens on every month; each tab keeps its own choice; a month that has gone falls back', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const store = {}, applied = [];
  const ctx = { todayStr: () => '2026-11-12', ssGet: (k) => store[k] || '', ssSet: (k, v) => { store[k] = v; }, window: {}, ConsultTable: { apply: (w) => applied.push(w) },
    ALLROWS: [{ id: 'a', bookedSlot: '2026-11-12 10:00' }, { id: 'b', bookedSlot: '2026-12-02 10:00' }, { id: 'c', bookedSlot: '2026-09-02 10:00', done: true }, { id: 'd', bookedSlot: '2026-07-01 10:00', done: true }, { id: 'e', bookedSlot: '', done: true }, { id: 'f', bookedSlot: '' }] };
  ctx.window.ConsultTable = ctx.ConsultTable;
  vm.createContext(ctx);
  vm.runInContext("var MONTH_PICK={ done:'', all:'' }, MONTH_KEY={ done:'tdot_list_consult_month', all:'tdot_list_consult_month_all' };\n" + ['dParts', 'monthOf', 'tabMonths', 'pickMonth', 'setMonth'].map(pick).join('\n'), ctx);
  const run = (code) => vm.runInContext(code, ctx);
  assert.equal(run("tabMonths('done').join()"), '2026-09,2026-07,none');
  assert.equal(run("tabMonths('all').join()"), '2026-12,2026-11,2026-09,2026-07,none');
  assert.equal(run("pickMonth('done', tabMonths('done'))"), '2026-09', 'no completed consultation this month: the newest month that has one');
  assert.equal(run("pickMonth('all', tabMonths('all'))"), 'all');
  run("setMonth('all','2026-09')");
  assert.deepEqual([run("pickMonth('all', tabMonths('all'))"), run("pickMonth('done', tabMonths('done'))"), store.tdot_list_consult_month_all, applied.length], ['2026-09', '2026-09', '2026-09', 1]);
  run("setMonth('done','2026-07'); setMonth('all','all')");
  assert.deepEqual([run("pickMonth('done', tabMonths('done'))"), run("pickMonth('all', tabMonths('all'))")], ['2026-07', 'all'], 'each tab keeps its own');
  run("MONTH_PICK.done='2025-01'; MONTH_PICK.all='2025-01'");
  assert.deepEqual([run("pickMonth('done', tabMonths('done'))"), run("pickMonth('all', tabMonths('all'))")], ['2026-09', 'all'], 'a month with nothing in it any more');
  run("setMonth('booked','2026-07')"); assert.equal(applied.length, 3, 'only the two tabs have a month');
  assert.ok(html.includes("<option value=\"all\"'+(month==='all'?' selected':'')+'>All months ('+total+')</option>"));
});

// Faran 2026-11-12: the numbers inside a column's filter panel count the month on view (Completed, and All with a month chosen).
test('filter panel counts: only the month the table is showing — the tabs above still count every month', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext("var SHOWN_MONTH='';\n" + ['dParts', 'monthOf', 'consultPanelRow'].map(pick).join('\n'), ctx);
  const run = (code) => vm.runInContext(code, ctx);
  const rows = "[{bookedSlot:'2026-11-03 10:00'},{bookedSlot:'2026-10-20 09:00'},{bookedSlot:''}]";
  assert.equal(run(`${rows}.filter(consultPanelRow).length`), 3, 'no month on view (Booked, Needs outcome, No date, All months): every row counts');
  run("SHOWN_MONTH='2026-10'"); assert.equal(run(`${rows}.filter(consultPanelRow).length`), 1);
  run("SHOWN_MONTH='none'"); assert.equal(run(`${rows}.filter(consultPanelRow).length`), 1, 'the "No date" month');
  // the table sets it at every redraw, before the month bar — '' off the two month tabs and on "All months"
  assert.ok(js.includes("SHOWN_MONTH=(month&&month!=='all')?month:'';"));
  assert.equal(require('../src/routes/listSpecs').consultListOpts({}).panelCountable, 'consultPanelRow');

  // the engine: the panel hook narrows the panel's counts only — the tabs (renderQuick) and h.without keep countRows()
  const { listTableUi } = require('../src/routes/listFilters');
  const src = (listTableUi || require('../src/routes/listFilters').listTableScript(() => ({}), () => ({}))).toString();
  assert.ok(src.includes('LT.facetCounts(panelRows(), state, f)') && src.includes("panelRows().filter(function (r) { return LT.FLAGS[k].test(r)"), 'the panel counts');
  assert.ok(src.includes('var CR = countRows();') && src.includes('without: function (f) { return countRows().filter('), 'the tabs and the empty-list reason are unchanged');
  assert.ok(src.includes("o.panelCountable && typeof win[o.panelCountable] === 'function' ? rows.filter("), 'a page without the hook counts as before');
});

// Faran 2026-11-12: filters and sorting on every column, on every tab — and the Date filter kept per tab.
// The REAL page code: the emitted list functions and the emitted engine script, run together in one sandbox with a
// stand-in document. What is read back is what a person would see: the rows, the numbers on the tabs, the words.
// realRows (2026-11-20): draw the rows with the page's own rowHtml and pills in place of the '[id]' stand-in.
function consultPage(rows, store, nowIso, realRows) {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const pickVar = (name) => { const i = js.indexOf(`var ${name}={`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1) + ';'; };
  const engine = html.match(/<script>(\(function\(\)\{ var listCore = [\s\S]*?)<\/script>/)[1];
  const els = {};
  const el = (id) => ({ id, innerHTML: '', textContent: '', className: '', value: '', style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    classList: { add() {}, remove() {}, contains() { return false; } }, appendChild() {}, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, contains() { return false; }, focus() {} });
  const ctx = { console, Intl, sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    document: { getElementById: (id) => (els[id] = els[id] || el(id)), createElement: () => el(''), body: el('body'), addEventListener() {}, activeElement: null },
    addEventListener() {}, location: { search: '' }, setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  // the clock: one fixed moment for "new Date()" and Date.now() alike (the page and the engine both ask for the Toronto day)
  vm.runInContext(`var __NOW=${Date.parse(nowIso)}; var __D=Date; Date=class extends __D { constructor(...a){ if(a.length) super(...a); else super(__NOW); } static now(){ return __NOW; } };`, ctx);
  vm.runInContext(`var ALLROWS=[]; var SHOWN_MONTH='';
    function escHtml(s){ return String(s==null?'':s); }
    function todayStr(){ return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Toronto'}).format(new Date()); }
    function ssGet(k){ return sessionStorage.getItem(k)||''; } function ssSet(k,v){ sessionStorage.setItem(k,v); }
    ${realRows ? "var TDOT_DEL_SVG='<svg/>';\n" + pickVar('PAID_LABELS') + '\n' + ['qpill', 'paidPill', 'outcomeCell', 'dAdd', 'dLabel', 'dateCell', 'timeCell', 'bookedOnCell', 'directPill', 'nowCell', 'readyPill', 'rowHtml'].map(pick).join('\n') : "function rowHtml(c){ return '['+c.id+']'; }"} function bindRowClicks(){}
    var MONTH_PICK={ done:'', all:'' }, MONTH_KEY={ done:'tdot_list_consult_month', all:'tdot_list_consult_month_all' };
    ${pickVar('TAB_TEXT')}
    ${['dParts', 'consultTab', 'monthOf', 'monthLabel', 'tabMonths', 'pickMonth', 'setMonth', 'consultPanelRow', 'renderMonthBar', 'consultOnChange', 'latestFirst', 'consultEmptyMsg', 'renderConsultList'].map(pick).join('\n')}`, ctx);
  vm.runInContext(engine, ctx);
  const run = (code) => vm.runInContext(code, ctx);
  ctx.__rows = rows;
  run('ALLROWS=JSON.parse(JSON.stringify(__rows)); ConsultTable.setRows(ALLROWS);');
  const api = {
    run, els, store,
    go: (tab) => { run(`(function(){ var st=ConsultTable.state(); ${tab === 'all' ? 'delete st.sel.tab;' : `st.sel.tab=['${tab}'];`} ConsultTable.apply('filter'); })()`); return api; },
    dates: (from, to) => { run(`ConsultTable.core.setDates(ConsultTable.state(),'${from}','${to}'); ConsultTable.apply('filter');`); return api; },
    set: (code) => { run(`(function(st){ ${code} })(ConsultTable.state()); ConsultTable.apply('filter');`); return api; },
    body: () => els.qbody.innerHTML.replace(/<[^>]+>/g, ''),
    ids: () => (els.qbody.innerHTML.match(/\[([^\]]+)\]/g) || []).map((x) => x.slice(1, -1)).join(),
    nums: () => { const out = {}; els['cq-tabs'].innerHTML.replace(/data-quick="([^"]*)"[^>]*>[^<]*<span class="lt-tab-n">(\d+)<\/span>/g, (m, k, n) => { out[k || 'all'] = Number(n); }); return out; },
    count: () => els['cq-count'].textContent, title: () => els['cq-title'].textContent, chips: () => (els['cq-chips'].innerHTML.match(/<span class="q-chip[^"]*">([^<]*)</g) || []).map((x) => x.replace(/^.*>/, '').replace(/<$/, '')).join(' | '),
    months: () => (els['cq-month'].innerHTML.match(/<option [^>]*>[^<]*</g) || []).map((x) => (/ selected/.test(x) ? '*' : '') + x.replace(/^.*>/, '').replace(/<$/, '')).join(' | '),
    panel: (facet) => run(`JSON.stringify(ConsultTable.core.facetCounts(ALLROWS.filter(consultPanelRow), ConsultTable.state(), '${facet}').filter(function(x){ return x.count; }).map(function(x){ return x.label+' '+x.count; }))`),
    // with realRows: each row as "id:the words of cell n" (n counted from 1), and the table's tab class (the CSS hides columns by it)
    cells: (n) => els.qbody.innerHTML.split('</tr>').filter(Boolean).map((tr) => (tr.match(/data-id="([^"]*)"/) || [])[1] + ':' + ('<td' + tr.split('<td')[n]).replace(/<[^>]+>/g, '')).join(' | '),
    tabClass: () => els['cq-table'].className,
  };
  return api;
}
const CONSULT_SAMPLE = [
  { id: 'b1', name: 'Asha', bookedSlot: '2026-11-12 09:00', consultant: 'S', paid: 'app' }, { id: 'b2', name: 'Bo', bookedSlot: '2026-11-13 14:00', consultant: 'T' }, { id: 'b3', name: 'Chen', bookedSlot: '2026-11-20 18:00', consultant: 'S', paid: 'cash' },
  { id: 'n1', name: 'Dev', bookedSlot: '2026-11-03 10:00', consultant: 'S' }, { id: 'n2', name: 'Eli', bookedSlot: '2026-11-10 11:00', consultant: 'T', paid: 'app' }, { id: 'n3', name: 'Fay', bookedSlot: '2026-10-28 16:59', consultant: 'S' },
  { id: 'd1', name: 'Gia', bookedSlot: '2026-11-05 10:00', done: true, outcome: 'Retain', now: 'Retained', consultant: 'S', paid: 'app' }, { id: 'd2', name: 'Hal', bookedSlot: '2026-10-15 13:00', done: true, outcome: 'Follow-Up', now: 'Following up', consultant: 'T' },
  { id: 'd5', name: 'Lou', bookedSlot: '2026-10-20 09:00', done: true, outcome: 'Retain', now: 'Retainer sent', consultant: 'S', paid: 'waived' },
  { id: 'd3', name: 'Ida', bookedSlot: '2026-09-02 09:00', done: true, outcome: 'Not Wanted', now: 'Closed', consultant: 'S' }, { id: 'd4', name: 'Jo', bookedSlot: '', done: true, outcome: 'Retain', now: 'Retained', consultant: 'S' },
  { id: 'z1', name: 'Kai', bookedSlot: '', consultant: 'T' },
];

test('page, run for real: every tab has its own Date range; the number on each tab = the rows it shows; Booked opens on today; No date has no Date filter', () => {
  const p = consultPage(CONSULT_SAMPLE, {}, '2026-11-12T17:00:00Z');
  // a new browser tab: Booked, on today
  assert.deepEqual([p.ids(), p.title(), p.count(), p.chips()], ['b1', 'Booked consultations', '(1 of 3)', 'Date Nov 12']);
  assert.deepEqual(p.nums(), { booked: 1, needs: 3, done: 5, nodate: 1, all: 12 });
  // the other tabs open on every date — latest first on the tabs that look back
  assert.deepEqual([p.go('needs').ids(), p.chips(), p.count()], ['n2,n1,n3', '', '(3)']);
  assert.deepEqual([p.go('all').ids(), p.chips()], ['b3,b2,b1,n2,d1,n1,n3,d5,d2,d3,d4,z1', '']);
  assert.deepEqual([p.go('nodate').ids(), p.chips()], ['z1', '']);
  // a different range on every tab
  p.go('needs').dates('2026-11-01', '2026-11-05');
  p.go('done').dates('2026-10-01', '2026-10-31');
  p.go('all').dates('2026-11-01', '2026-11-30');
  const want = { booked: 'b1', needs: 'n1', done: 'd5,d2', nodate: 'z1', all: 'b3,b2,b1,n2,d1,n1' };
  const numbers = { booked: 1, needs: 1, done: 2, nodate: 1, all: 6 };
  for (const tab of Object.keys(want)) {
    assert.equal(p.go(tab).ids(), want[tab], tab + ' shows');
    assert.deepEqual(p.nums(), numbers, 'the tab numbers, seen from ' + tab);
    assert.equal(p.nums()[tab], want[tab].split(',').length, tab + ': its number is the rows on screen (every month)');
  }
  assert.deepEqual([p.go('needs').chips(), p.go('done').chips(), p.go('all').chips(), p.go('booked').chips(), p.go('nodate').chips()],
    ['Date Nov 1 – Nov 5', 'Date Oct 1 – Oct 31', 'Date Nov 1 – Nov 30', 'Date Nov 12', ''], 'each tab shows its own range');
  // the shared filters and the search go on top, on every tab; the numbers still equal the rows shown
  p.go('booked').set("st.sel.consultant=['S'];");
  const withS = { booked: 'b1', needs: 'n1', done: 'd5', nodate: '', all: 'b3,b1,d1,n1' };
  for (const tab of Object.keys(withS)) {
    assert.equal(p.go(tab).ids(), withS[tab], tab + ' with a consultant ticked');
    assert.equal(p.nums()[tab], withS[tab] ? withS[tab].split(',').length : 0, tab + ' number');
    assert.match(p.chips(), /Consultant: S/, 'the consultant filter is shared by every tab');
  }
  // "Clear filters" on Needs outcome: the consultant and THIS tab's dates go — the other tabs keep their dates
  p.go('needs'); p.run('ConsultTable.clearFilters()');
  assert.deepEqual([p.ids(), p.chips()], ['n2,n1,n3', '']);
  assert.deepEqual([p.go('done').chips(), p.go('all').chips(), p.go('booked').chips()], ['Date Oct 1 – Oct 31', 'Date Nov 1 – Nov 30', 'Date Nov 12']);
  assert.deepEqual(p.nums(), { booked: 1, needs: 3, done: 2, nodate: 1, all: 6 });
  // kept for the browser tab
  assert.deepEqual(JSON.parse(p.store.tdot_list_consultations).dates, { booked: { from: '2026-11-12', to: '2026-11-12' }, done: { from: '2026-10-01', to: '2026-10-31' }, all: { from: '2026-11-01', to: '2026-11-30' } });
  const again = consultPage(CONSULT_SAMPLE, p.store, '2026-11-12T18:00:00Z');
  assert.deepEqual([again.ids(), again.nums()], ['b1', { booked: 1, needs: 3, done: 2, nodate: 1, all: 6 }]);
  // No date: a range can not be put on it
  p.go('nodate').dates('2026-11-12', '2026-11-12');
  assert.deepEqual([p.ids(), p.chips(), p.nums().nodate], ['z1', '', 1]);
});

test('page, run for real: the Date range works with the Month chooser — it narrows inside the month on view; nothing in that month but a match in another → the newest month that has one', () => {
  const p = consultPage(CONSULT_SAMPLE, {}, '2026-11-12T17:00:00Z');
  p.go('done');
  assert.deepEqual([p.title(), p.ids(), p.count()], ['Completed consultations — November 2026', 'd1', '(1)']);
  assert.match(p.months(), /^\*November 2026 \(1\) \| October 2026 \(2\) \| September 2026 \(1\) \| No date \(1\)$/);
  // a range inside the month on view
  p.run("setMonth('done','2026-10')");
  p.dates('2026-10-16', '2026-10-31');
  assert.deepEqual([p.title(), p.ids(), p.count(), p.nums().done], ['Completed consultations — October 2026', 'd5', '(1 of 2)', 1]);
  assert.equal(p.panel('consultant'), '["S 1"]', 'a filter panel counts the month on view AND the tab\'s dates');
  // the range matches nothing in the month on view, but something in another month: that month is shown (the choice is kept)
  p.dates('2026-09-01', '2026-09-30');
  assert.deepEqual([p.title(), p.ids(), p.nums().done, p.store.tdot_list_consult_month], ['Completed consultations — September 2026', 'd3', 1, '2026-10']);
  // …and with a filter on top; the newest month that has a match
  p.dates('2026-09-01', '2026-11-30').set("st.sel.outcome=['Retain'];");
  assert.deepEqual([p.title(), p.ids(), p.nums().done], ['Completed consultations — October 2026', 'd5', 2]);
  p.run("setMonth('done','2026-09')");
  assert.deepEqual([p.title(), p.ids()], ['Completed consultations — November 2026', 'd1'], 'September has no Retain: the newest month with one');
  // nothing anywhere on these dates: said truthfully
  p.set('delete st.sel.outcome;').dates('2027-01-01', '2027-01-31');
  assert.deepEqual([p.ids(), p.body(), p.nums().done], ['', 'No consultations on these dates.', 0]);
  // All: "All months" first; the range narrows every row (a row with no date is hidden); a month chosen narrows inside it
  p.go('all');
  assert.deepEqual([p.title(), p.ids().split(',').length, p.chips()], ['All consultations', 12, '']);
  p.dates('2026-10-01', '2026-11-05');
  assert.deepEqual([p.ids(), p.nums().all, p.count()], ['d1,n1,n3,d5,d2', 5, '(5 of 12)']);
  p.run("setMonth('all','2026-11')");
  assert.deepEqual([p.title(), p.ids(), p.nums().all, p.count()], ['All consultations — November 2026', 'd1,n1', 5, '(2 of 6)'], 'the tab number counts every month');
  p.dates('2026-10-01', '2026-10-31');
  assert.deepEqual([p.title(), p.ids()], ['All consultations — October 2026', 'n3,d5,d2'], 'the fall-back on All too');
  // Completed kept its own range all along
  assert.equal(p.go('done').chips(), 'Date Jan 1 – Jan 31');
});

test('page, run for real: an empty list says why, truthfully for the tab on view', () => {
  const p = consultPage(CONSULT_SAMPLE, {}, '2026-11-12T17:00:00Z');
  p.go('needs').dates('2026-11-06', '2026-11-08');
  assert.equal(p.body(), 'No consultations on these dates.', 'not "Nothing is waiting for an outcome."');
  p.set("st.sel.consultant=['T'];");
  assert.equal(p.body(), 'No consultations on these dates match your filters.');
  p.dates('', '').set("st.sel.paid=['waived'];");
  assert.equal(p.body(), 'Nothing here matches your filters.');
  p.run('ConsultTable.clearFilters()');
  p.go('booked');
  assert.equal(p.ids(), 'b1');
  p.set("st.sel.consultant=['T'];");
  assert.equal(p.body(), 'No consultations today match — the Date filter is on Today. Remove it (the × on the Date chip above) to see every date.');
  p.set('delete st.sel.consultant;').dates('2026-11-14', '2026-11-15');
  assert.equal(p.body(), 'No consultations on these dates.');
  p.go('all').dates('2027-02-01', '2027-02-01');
  assert.equal(p.body(), 'No consultations on these dates.');
  p.go('done').set("st.q='zzz';");
  assert.equal(p.body(), 'No completed consultations in November 2026 match your filters.');
  // a tab with nothing in it at all keeps its own words — also with a range on
  const few = consultPage(CONSULT_SAMPLE.filter((r) => /^b/.test(r.id)), {}, '2026-11-12T17:00:00Z');
  assert.equal(few.go('needs').dates('2026-11-01', '2026-11-05').body(), 'Nothing is waiting for an outcome.');
  assert.equal(few.go('nodate').body(), 'No consultation is without a time.');
  assert.equal(few.go('done').body(), 'No completed consultations yet.');
  const none = consultPage([], {}, '2026-11-12T17:00:00Z');
  assert.equal(none.body(), 'No booked consultations right now.');
  // a quiet day on Booked: today has none
  const quiet = consultPage(CONSULT_SAMPLE.filter((r) => r.id !== 'b1'), {}, '2026-11-12T17:00:00Z');
  assert.equal(quiet.body(), 'No consultations today. Remove the Date filter (the × on the Date chip above) to see every date.');
});

test('page, run for real: a column sort on a tab that looks back keeps equal rows latest first; Now (filter and sort) leaves with its column; the rest is shared', () => {
  const p = consultPage(CONSULT_SAMPLE, {}, '2026-11-12T17:00:00Z');
  p.go('all').set("st.sort={ key:'paid', dir:'asc' };");
  assert.equal(p.ids(), 'b1,n2,d1,b3,d5,b2,n1,n3,d2,d3,d4,z1', 'Paid (app) · recorded by staff · Waived · Not paid — each group latest first, no time last');
  p.set("st.sort={ key:'now', dir:'asc' }; st.sel.now=['Retained','Closed'];");
  assert.equal(p.ids(), 'd1,d4,d3');
  assert.match(p.chips(), /^Sorted: Now \(Retained first\) \| Now: Retained, Closed$/);
  p.go('booked');
  assert.deepEqual([p.ids(), p.chips()], ['b1', 'Date Nov 12'], 'on Booked the Now column is not on view: its filter and its sort are off');
  p.set("st.sort={ key:'time', dir:'desc' }; st.sel.time=['morning','evening'];").dates('', '');
  assert.equal(p.ids(), 'b3,b1');
  assert.equal(p.go('needs').ids(), 'n2,n1', 'the Time filter and the sort are shared: mornings, latest in the day first');
  assert.match(p.chips(), /^Sorted: Time \(Latest in the day first\) \| Time: Morning \(before 12:00\), Evening \(17:00 and later\)$/);
  assert.equal(p.go('nodate').ids(), '', 'No date: the other columns filter there too');
  p.set("st.sel.time=['none'];");
  assert.equal(p.ids(), 'z1');
});

// 2026-11-20: the Ready column, on the page as emitted — the engine's filter value and the cell are one rule.
const READY_SAMPLE = [
  { id: 'b1', name: 'Asha', bookedSlot: '2026-11-12 09:00', ready: 'ready', agreementSent: '2026-11-01', agreementSigned: '2026-11-02', preConsultSubmitted: true, paid: 'app' },
  { id: 'b2', name: 'Bo', bookedSlot: '2026-11-13 14:00', ready: 'both', agreementSent: '2026-11-10' }, { id: 'b3', name: 'Chen', bookedSlot: '2026-11-13 16:00', ready: 'agreement', agreementSent: '2026-11-10', preConsultSubmitted: true },
  { id: 'b4', name: 'Dev', bookedSlot: '2026-11-13 17:00', ready: 'notasked', direct: 'New' }, { id: 'b5', name: 'Eli', bookedSlot: '2026-11-20 10:00', ready: 'form', agreementSigned: '2026-11-11' },
  { id: 'b6', name: 'Fay', bookedSlot: '2026-11-13 09:00', ready: 'notsent' }, { id: 'b7', name: 'Gus', bookedSlot: '2026-11-14 09:00' },
  { id: 'n1', name: 'Hal', bookedSlot: '2026-11-03 10:00', ready: 'both', agreementSent: '2026-11-01' }, { id: 'n2', name: 'Ida', bookedSlot: '2026-11-10 11:00', ready: 'ready', agreementSigned: '2026-11-08', preConsultSubmitted: true },
  { id: 'd1', name: 'Jo', bookedSlot: '2026-11-05 10:00', done: true, outcome: 'Retain', now: 'Retained', ready: 'notsent' }, { id: 'd2', name: 'Kai', bookedSlot: '2026-11-06 13:00', done: true, outcome: 'Follow-Up', now: 'Following up', ready: 'ready' },
  { id: 'z1', name: 'Lea', bookedSlot: '', ready: 'notsent' }, { id: 'z2', name: 'Max', bookedSlot: '', ready: 'notasked' },
];

test('page, run for real — Ready: the pill on Booked / No date / All, a dash for a past row on All; "Not ready" narrows Booked, No date and All and never the two past tabs; opening a past tab takes the choice and the sort off', () => {
  const p = consultPage(READY_SAMPLE, {}, '2026-11-12T17:00:00Z', true);
  p.go('booked').run("ConsultTable.core.setDates(ConsultTable.state(),'',''); ConsultTable.apply('filter');");   // every date
  assert.equal(p.tabClass(), 'tab-booked');
  assert.equal(p.cells(8), 'b1:Ready | b2:Missing both | b3:Missing agreement | b4:Not asked | b5:Missing form | b6:Not sent yet | b7:—', 'the eighth cell, in the order the server sent; a row with no word: a dash');
  assert.equal(p.cells(7), 'b1:— | b2:— | b3:— | b4:— | b5:— | b6:— | b7:—', 'Mode is the seventh');
  assert.equal(p.cells(9), 'b1:Signed 2026-11-02 | b2:Sent 2026-11-10 | b3:Sent 2026-11-10 | b4:— | b5:Signed 2026-11-11 | b6:— | b7:—', 'Agreement, now the ninth, says what it said');
  assert.deepEqual(p.nums(), { booked: 7, needs: 2, done: 2, nodate: 2, all: 13 });
  assert.equal(p.panel('ready'), '["Not ready 4","Ready 1","Not asked 1","Not known 1"]');
  // one tick on "Not ready"
  p.set("st.sel.ready=['notready'];");
  assert.deepEqual([p.cells(8), p.chips(), p.count()], ['b2:Missing both | b3:Missing agreement | b5:Missing form | b6:Not sent yet', 'Ready: Not ready', '(4 of 7)']);
  assert.deepEqual(p.nums(), { booked: 4, needs: 2, done: 2, nodate: 1, all: 5 }, 'Needs outcome and Completed keep their numbers');
  // the day-before check: Date "Tomorrow" on top
  p.dates('2026-11-13', '2026-11-13');
  assert.deepEqual([p.cells(8), p.chips()], ['b2:Missing both | b3:Missing agreement | b6:Not sent yet', 'Date Nov 13 | Ready: Not ready']);
  // No date and All keep the choice; All shows only consultations still to happen
  assert.deepEqual([p.go('nodate').cells(8), p.chips(), p.tabClass()], ['z1:Not sent yet', 'Ready: Not ready', 'tab-nodate']);
  assert.deepEqual([p.go('all').cells(8), p.chips(), p.tabClass()], ['b5:Missing form | b3:Missing agreement | b2:Missing both | b6:Not sent yet | z1:Not sent yet', 'Ready: Not ready', 'tab-all']);
  // opening Needs outcome: the choice comes off (the column is not on view there) — the tab shows what its number said
  assert.deepEqual([p.go('needs').cells(4), p.chips(), p.tabClass(), p.count()], ['n2:Ida | n1:Hal', '', 'tab-needs', '(2)']);
  assert.equal(JSON.parse(p.store.tdot_list_consultations).sel.ready, undefined, 'and it is not kept');
  assert.deepEqual(p.nums(), { booked: 4, needs: 2, done: 2, nodate: 2, all: 13 });
  assert.equal(p.go('booked').chips(), 'Date Nov 13', 'back on Booked it must be ticked again; the date stayed');
  // …and Completed, with the Ready sort
  p.set("st.sel.ready=['ready']; st.sort={ key:'ready', dir:'asc' };");
  assert.match(p.chips(), /Sorted: Ready \(Not ready first\).*Ready: Ready/);
  assert.deepEqual([p.go('done').cells(4), p.chips(), p.tabClass()], ['d2:Kai | d1:Jo', '', 'tab-done']);
  assert.equal(p.run('JSON.stringify(ConsultTable.state().sort)'), 'null');
  // All with no filter: every row; a past consultation (Needs outcome, Completed) has a dash whatever its word
  p.go('all');
  assert.equal(p.cells(8), 'b5:Missing form | b7:— | b4:Not asked | b3:Missing agreement | b2:Missing both | b6:Not sent yet | b1:Ready | n2:— | d2:— | d1:— | n1:— | z1:Not sent yet | z2:Not asked');
  assert.equal(p.panel('ready'), '["Not ready 5","Ready 1","Not asked 2","Consultation over 4","Not known 1"]');
  p.set("st.sel.ready=['over'];");
  assert.deepEqual([p.cells(8), p.chips()], ['n2:— | d2:— | d1:— | n1:—', 'Ready: Consultation over']);
  // sorted on All: Not ready first; the dashes last — and last the other way too
  p.set("delete st.sel.ready; st.sort={ key:'ready', dir:'asc' };");
  assert.equal(p.cells(8).replace(/\w+:/g, ''), 'Missing form | Missing agreement | Missing both | Not sent yet | Not sent yet | Ready | Not asked | Not asked | — | — | — | — | —');
  p.set("st.sort={ key:'ready', dir:'desc' };");
  assert.equal(p.cells(8).replace(/\w+:/g, ''), 'Not asked | Not asked | Ready | Missing form | Missing agreement | Missing both | Not sent yet | Not sent yet | — | — | — | — | —');
  // an empty list still spans the whole table
  p.go('booked').set("st.sort=null; st.sel.consultant=['Nobody'];");
  assert.match(p.els.qbody.innerHTML, /^<tr><td colspan="14" class="empty">/);
});

// Gauri B4 ("only after it is received, everywhere"), Faran 2026-11-20: a plain red "Not paid" in the Paid cell of a
// consultation that has a date, is not completed and has no payment of any kind. It only shows what is already true.
const NOT_PAID = '<td><span class="pill red" title="No payment is recorded and the consultation is not marked free. Open it and use “Record payment / Waived”.">Not paid</span></td>';
const PAID_DASH = '<td><span class="pill grey">—</span></td>';

test('page row — Not paid: red for a consultation still to happen and for a past one waiting for an outcome; a completed consultation and one with no date keep the grey dash; Waived stays grey; a paid row stays green', () => {
  const html = require('../src/routes/adminConsultation').buildQueueHTML();
  const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
  const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  const ctx = { escHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), todayStr: () => '2026-11-12', TDOT_DEL_SVG: '<svg/>', Intl };
  vm.createContext(ctx);
  vm.runInContext(js.match(/var PAID_LABELS=\{[^}]*\};/)[0] + '\n' + ['qpill', 'paidPill', 'outcomeCell', 'dParts', 'dAdd', 'dLabel', 'dateCell', 'timeCell', 'bookedOnCell', 'directPill', 'nowCell', 'readyPill', 'rowHtml'].map(pick).join('\n'), ctx);
  const cells = (row) => { const h = ctx.rowHtml({ id: '1', name: 'N', ...row }, ''); const c = h.split('<td').slice(1).map((x) => '<td' + x.replace(/<\/tr>$/, '')); assert.equal(c.length, 14); return c; };
  const paid = (row) => cells(row)[10];   // the eleventh cell: Date, Time, Booked on, Client, Service, Consultant, Mode, Ready, Agreement, Pre-consult, Paid
  // still to happen: today, tomorrow, next year — no payment of any kind
  for (const slot of ['2026-11-12 10:00', '2026-11-13 09:00', '2027-01-04 09:00', '2026-11-12']) assert.equal(paid({ bookedSlot: slot }), NOT_PAID, 'still to happen: ' + slot);
  for (const v of ['', null, undefined]) assert.equal(paid({ bookedSlot: '2026-11-13 09:00', paid: v, paidCents: null }), NOT_PAID, 'nothing recorded: ' + String(v));
  // past, waiting for an outcome (the Needs outcome tab) — also with an agreement signed and the form in: the money is its own fact
  assert.equal(paid({ bookedSlot: '2026-11-03 10:00' }), NOT_PAID);
  assert.equal(paid({ bookedSlot: '2026-11-03 10:00', agreementSigned: '2026-11-01', preConsultSubmitted: true, ready: 'ready' }), NOT_PAID);
  // an existing client or a follow-up added with "Not paid yet" is red too while it is ahead — red says "no money recorded and not free"
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', direct: 'Existing client', bookedBy: 'Staff One' }), NOT_PAID);
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', direct: 'Follow-up' }), NOT_PAID);
  // an outcome set but the row not completed yet (a client who booked again): still red
  assert.equal(paid({ bookedSlot: '2026-11-20 09:00', outcome: 'Follow-Up' }), NOT_PAID);
  // completed: the grey dash, whatever the date — the old months do not turn red
  for (const row of [{ bookedSlot: '2026-10-02 10:00', outcome: 'Retain', done: true, now: 'Retained' }, { bookedSlot: '2026-11-25 10:00', outcome: 'Retain', done: true, now: 'Retainer to send' }, { bookedSlot: '', done: true, now: 'Closed' }, { bookedSlot: '2026-11-03 10:00', direct: 'Existing client', done: true, now: 'Existing client' }])
    assert.equal(paid(row), PAID_DASH, 'completed: ' + JSON.stringify(row));
  // no date (the No date tab): the grey dash
  for (const slot of ['', null, undefined, 'not a date', '10:00', '2026-1-3 10:00']) {
    assert.equal(paid({ bookedSlot: slot }), PAID_DASH, 'no date: ' + String(slot));
    assert.equal(cells({ bookedSlot: slot })[0], '<td><span class="pill grey">no date</span></td>', 'and the Date cell says so — one rule for both');
  }
  // any payment: exactly what the shared pill says (the red mark does not touch it). Waived: the hover text ends with the reason (2026-11-20)
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', paid: 'waived', paidCents: 0, paidBy: 'Staff Two', paidOn: '2026-11-10', paidVerified: true, paidNote: 'family of a client' }), '<td><span class="pill grey" title="Waived · recorded by Staff Two on 2026-11-10 · reason: family of a client">Waived</span></td>');
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', paid: 'waived', paidCents: 0, paidBy: 'Staff Two', paidOn: '2026-11-10', paidVerified: true }), '<td><span class="pill grey" title="Waived · recorded by Staff Two on 2026-11-10 · no reason recorded">Waived</span></td>', 'a waiver from before the reason was required');
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', paid: 'app', paidCents: 22600 }), '<td><span class="pill green">Paid (app) $226</span></td>');
  assert.equal(paid({ bookedSlot: '2026-11-13 09:00', paid: 'app', paidCents: null }), '<td><span class="pill green">Paid (app)</span></td>', 'the whole-firm free setting marks the row paid by the app — never red');
  assert.equal(paid({ bookedSlot: '2026-11-03 10:00', paid: 'cash', paidCents: 20000, paidBy: 'Staff One' }), '<td><span class="pill green" title="Cash · recorded by Staff One (name as typed)">Cash $200</span></td>');
  for (const kind of ['e-transfer', 'square', 'invoice', 'other']) assert.match(paid({ bookedSlot: '2026-11-13 09:00', paid: kind, paidCents: 20000 }), /^<td><span class="pill green" title="[^"]+">[^<]+ \$200<\/span><\/td>$/, kind);
  for (const row of [{ paid: 'waived' }, { paid: 'app' }, { paid: 'cash' }, { paid: 'somethingNew' }]) assert.ok(!paid({ bookedSlot: '2026-11-13 09:00', ...row }).includes('Not paid'), JSON.stringify(row));
  // the mark is one fixed pill: nothing about the client is in it, and no other cell changed
  const a = cells({ bookedSlot: '2026-11-13 09:00', name: 'A "B" <c>', service: 'Study permit' }), b = cells({ bookedSlot: '2026-11-13 09:00', name: 'A "B" <c>', service: 'Study permit', done: true });
  assert.equal(a[10], NOT_PAID);
  assert.deepEqual(a.filter((x, i) => ![10, 12, 13].includes(i)), b.filter((x, i) => ![10, 12, 13].includes(i)), 'the same row completed differs only in Paid, Now and the bin');
  // where it lives: once, in the Consultations row — the shared pill and the Retainers page do not have it
  assert.equal(html.split('No payment is recorded and the consultation is not marked free').length - 1, 1);
  assert.ok(pick('rowHtml').includes('var unpaid=!c.paid&&!c.done&&!!dParts(String(c.bookedSlot||\'\').slice(0,10));'));
  assert.ok(!pick('paidPill').includes('Not paid') && !pick('paidPill').includes('red'), 'the red mark is not in paidPill');
  assert.ok(pick('paidPill').includes("if(!c.paid) return '<span class=\"pill grey\">—</span>';"));
  const r = require('../src/routes/adminConsultation').buildRetainersHTML();
  assert.ok(!r.includes('No payment is recorded') && !r.includes('var unpaid='), 'not on the Retainers & follow-ups page');
  assert.ok(r.includes("((c.kind==='direct' && !c.paid)?'<span class=\"pill grey\" title=\"Direct retainer client — no consultation\">n/a</span>':paidPill(c))"), 'its Consult fee cell is as before: n/a for a direct retainer client, else the shared pill');
});

const PAID_SAMPLE = [
  { id: 'b1', name: 'Asha', bookedSlot: '2026-11-12 09:00', paid: 'app', paidCents: 22600 }, { id: 'b2', name: 'Bo', bookedSlot: '2026-11-13 14:00' },
  { id: 'b3', name: 'Chen', bookedSlot: '2026-11-20 18:00', paid: 'waived', paidCents: 0 }, { id: 'b4', name: 'Dev', bookedSlot: '2026-11-21 10:00', direct: 'Existing client' },
  { id: 'n1', name: 'Eli', bookedSlot: '2026-11-03 10:00' }, { id: 'n2', name: 'Fay', bookedSlot: '2026-11-10 11:00', paid: 'cash', paidCents: 20000 },
  { id: 'd1', name: 'Gia', bookedSlot: '2026-11-05 10:00', done: true, outcome: 'Retain', now: 'Retained' }, { id: 'd2', name: 'Hal', bookedSlot: '2026-11-06 13:00', done: true, outcome: 'Follow-Up', now: 'Following up', paid: 'app', paidCents: 22600 },
  { id: 'z1', name: 'Ida', bookedSlot: '' }, { id: 'z2', name: 'Jo', bookedSlot: '', paid: 'e-transfer', paidCents: 20000 },
];

test('page, run for real — Not paid: red on Booked, Needs outcome and All; never on Completed or No date; the Paid filter and every tab number are as before', () => {
  const p = consultPage(PAID_SAMPLE, {}, '2026-11-12T17:00:00Z', true);
  p.go('booked').run("ConsultTable.core.setDates(ConsultTable.state(),'',''); ConsultTable.apply('filter');");   // every date
  assert.equal(p.cells(11), 'b1:Paid (app) $226 | b2:Not paid | b3:Waived | b4:Not paid');
  assert.equal(p.go('needs').cells(11), 'n2:Cash $200 | n1:Not paid');
  assert.equal(p.go('done').cells(11), 'd2:Paid (app) $226 | d1:—', 'a completed consultation with no payment keeps the dash');
  assert.equal(p.go('nodate').cells(11), 'z1:— | z2:E-transfer $200', 'no date: the dash');
  assert.equal(p.go('all').cells(11), 'b4:Not paid | b3:Waived | b2:Not paid | b1:Paid (app) $226 | n2:Cash $200 | d2:Paid (app) $226 | d1:— | n1:Not paid | z1:— | z2:E-transfer $200');
  // red = exactly the rows with a date, not completed, nothing recorded
  const red = (p.els.qbody.innerHTML.split('</tr>').filter((tr) => tr.includes('<span class="pill red" title="No payment is recorded')).map((tr) => tr.match(/data-id="([^"]*)"/)[1])).sort().join();
  assert.equal(red, PAID_SAMPLE.filter((r) => !r.paid && !r.done && r.bookedSlot).map((r) => r.id).sort().join());
  assert.equal(red, 'b2,b4,n1');
  // display only: the numbers on the tabs and the Paid filter did not move
  assert.deepEqual(p.nums(), { booked: 4, needs: 2, done: 2, nodate: 2, all: 10 });
  assert.equal(p.panel('paid'), '["Paid (app) 2","Paid — recorded by staff 2","Waived 1","Not paid 5"]', 'the filter\'s "Not paid" still counts every row with nothing recorded — the completed and no-date ones too');
  p.set("st.sel.paid=['none'];");
  assert.deepEqual([p.cells(11), p.chips()], ['b4:Not paid | b2:Not paid | d1:— | n1:Not paid | z1:—', 'Paid: Not paid']);
  assert.equal(p.go('booked').cells(11), 'b2:Not paid | b4:Not paid', 'Booked + the Paid filter "Not paid" = the red rows still to happen');
  p.set("delete st.sel.paid; st.sort={ key:'paid', dir:'desc' };");
  assert.equal(p.go('all').cells(11).replace(/\w+:/g, ''), 'Not paid | Not paid | — | Not paid | — | Waived | Cash $200 | E-transfer $200 | Paid (app) $226 | Paid (app) $226', '"Not paid first" sorts as before');
});

test('Not paid, from the board to the page: a row paid through the booking link — also the whole-firm free setting — is never red; a waived or staff-recorded fee is never red; nothing recorded is', async () => {
  snap._reset();
  const rows = [
    L(1, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 11:00', squareConsultTxnId: 'free-config' }),
    L(2, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 12:00', squareConsultTxnId: 'SQ2', consultOption: JSON.stringify({ durationMin: 30, feeCents: 20000, paidCents: 22600 }) }),
    L(3, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 13:00', consultPayment: JSON.stringify({ kind: 'waived', on: '2026-11-19', by: 'Staff One' }) }),
    L(4, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 14:00', consultPayment: JSON.stringify({ kind: 'invoice', amountCents: 30000, on: '2026-11-19', by: 'Staff One' }) }),
    L(5, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 15:00' }),                                  // marked Booked by hand in Monday, with a time
    L(6, { bookingStatus: 'Booked', bookedSlot: '2026-11-10 10:00' }),                                  // past, no outcome
    L(7, { bookingStatus: 'Booked' }),                                                                 // no time
    L(8, { bookingStatus: 'Booked', bookedSlot: '2026-11-05 10:00', outcome: 'Not Wanted' }),            // completed, nothing recorded
    L(9, { bookingStatus: 'Booked', bookedSlot: '2026-11-24 16:00', consultPayment: '{ not json' }),    // a record that cannot be read = nothing recorded
  ];
  const restore = [stub(snap.io, 'fetchLeads', async () => rows)];
  try {
    const b = await portal.getConsultationsBoard({ now: new Date('2026-11-20T17:00:00Z'), withCompleted: true });
    const all = JSON.parse(JSON.stringify(b.consultations.concat(b.completed)));
    assert.deepEqual(Object.fromEntries(all.map((r) => [r.id, r.paid])), { 1: 'app', 2: 'app', 3: 'waived', 4: 'invoice', 5: '', 6: '', 7: '', 8: '', 9: '' });
    const html = require('../src/routes/adminConsultation').buildQueueHTML();
    const js = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i)[1];
    const pick = (name) => { const i = js.indexOf(`function ${name}(`); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
    const ctx = { escHtml: (s) => String(s == null ? '' : s), todayStr: () => '2026-11-20', TDOT_DEL_SVG: '<svg/>', Intl };
    vm.createContext(ctx);
    vm.runInContext(js.match(/var PAID_LABELS=\{[^}]*\};/)[0] + '\n' + ['qpill', 'paidPill', 'outcomeCell', 'dParts', 'dAdd', 'dLabel', 'dateCell', 'timeCell', 'bookedOnCell', 'directPill', 'nowCell', 'readyPill', 'rowHtml'].map(pick).join('\n'), ctx);
    const paidWords = Object.fromEntries(all.map((r) => [r.id, ('<td' + ctx.rowHtml(r, '').split('<td')[11]).replace(/<[^>]+>/g, '')]));
    assert.deepEqual(paidWords, { 1: 'Paid (app)', 2: 'Paid (app) $226', 3: 'Waived', 4: 'Invoice $300', 5: 'Not paid', 6: 'Not paid', 7: '—', 8: '—', 9: 'Not paid' });
  } finally { restore.forEach((r) => r()); snap._reset(); }
});
