'use strict';

// "Cancelled" everywhere in the app (automatic cancel of consultations that are not ready, 2026-12-14).
// Chunk 1: Square. The lists, pages, reminders and reports are added with the part that teaches them the status.

const test   = require('node:test');
const assert = require('node:assert/strict');

const sq = require('../src/services/squareBookingsService');

test('Square: a booking the client cancelled is terminal under BOTH names (the repo does not prove which one Square sends)', () => {
  const now = Date.parse('2026-12-18T15:00:00Z');
  const future = '2026-12-20T19:00:00Z';
  assert.deepEqual([...sq.TERMINAL_BOOKING_STATUSES], ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']);
  assert.ok(Object.isFrozen(sq.TERMINAL_BOOKING_STATUSES));
  for (const status of ['CANCELLED_BY_BUYER', 'CANCELLED_BY_CUSTOMER', 'cancelled_by_customer']) {
    const v = sq.classifyBookingForCancel({ status, start_at: future, version: 3 }, now);
    assert.equal(v.act, 'skip', status);
    assert.match(v.reason, /^already cancelled by (buyer|customer)$/);
  }
  // unchanged: the seller's cancel, a declined and a no-show are skipped; a live or unknown future booking is cancelled; the past is left
  for (const status of ['CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']) assert.equal(sq.classifyBookingForCancel({ status, start_at: future }, now).act, 'skip');
  assert.deepEqual(sq.classifyBookingForCancel({ status: 'ACCEPTED', start_at: future }, now), { act: 'cancel', reason: 'status ACCEPTED' });
  assert.equal(sq.classifyBookingForCancel({ status: 'PENDING', start_at: future }, now).act, 'cancel');
  assert.equal(sq.classifyBookingForCancel({ start_at: future }, now).act, 'cancel');
  assert.equal(sq.classifyBookingForCancel({ status: 'ACCEPTED', start_at: '2026-12-18T14:00:00Z' }, now).act, 'skip');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Part 2 — the app understands "Cancelled" (nothing can set it yet). Every list, page, report,
// reminder and payment path, on four cancelled records: one the app would cancel (booked and paid
// on the booking page, package sent), and three set to "Cancelled" by hand in Monday (a lead that
// never paid, a booking staff recorded, a direct consultation row). No live service is reached.
// ═════════════════════════════════════════════════════════════════════════════════════════════════

const fs   = require('fs');
const path = require('path');
const fx   = require('./helpers/consultCancelFixture');

const kpi          = require('../src/services/kpiService');
const LS           = require('../src/services/leadStatusService');
const LH           = require('../src/services/leadHistoryService');
const BR           = require('../src/services/bookingRemindersService');
const NA           = require('../src/services/needsAttentionService');
const portal       = require('../src/services/consultantPortalService');
const snap         = require('../src/services/leadSnapshot');
const leadExport   = require('../src/services/leadExport');
const leadService  = require('../src/services/leadService');
const leadTokens   = require('../src/services/leadTokenService');
const mondayApi    = require('../src/services/mondayApi');
const mail         = require('../src/services/microsoftMailService');
const booking      = require('../src/services/bookingService');
const consultation = require('../src/services/consultationService');
const reconciler   = require('../src/services/paymentReconciler');
const dcs          = require('../src/services/directConsultService');
const deletion     = require('../src/services/deletionService');
const oneDrive     = require('../src/services/oneDriveService');
const rules        = require('../src/services/consultAutoCancelRules');
const planRules    = require('../src/services/leadPlanRules');
const glance       = require('../src/services/leadsGlanceService');
const reportEmail  = require('../src/services/reportEmailService');
const phase2       = require('../src/routes/phase2');
const { consultListSpec } = require('../src/routes/listSpecs');
const C            = require('../src/data/newLeadsBoard.json').columns;

const { NOW, TODAY } = fx;                 // Friday 2026-12-18, 12:00 in Toronto
const HOUR = 3600e3, DAY = 24 * HOUR;
const SLOT = '2026-12-19 10:00';           // 22 hours ahead: its 24-hour mark passed two hours ago
const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
const quiet = () => { const o = { log: console.log, warn: console.warn, error: console.error }; console.log = console.warn = console.error = () => {}; return () => Object.assign(console, o); };
const pick = (id) => fx.leads().find((l) => l.id === String(id));
const mk = (from, id, name, over = {}) => ({ ...pick(from), id: String(id), name, fullName: name, email: `c${id}@example.com`, bookingStatus: 'Cancelled', ...over });
/** The four cancelled records. New objects on every call. */
const four = () => ({
  // what the app leaves behind: the time, the payment and the package facts stay; the Square appointment, the meeting and "held" are cleared
  app:    mk(10, 510, 'Cancelled By App', { bookedSlot: SLOT, squareBookingId: '', meetingLink: '', zoomMeetingId: '', consultationHeld: '' }),
  hand:   mk(3, 511, 'Cancelled By Hand Never Paid'),
  staff:  mk(21, 512, 'Cancelled Staff Recorded', { bookedSlot: SLOT }),
  direct: mk(23, 513, 'Cancelled Direct Row', { bookedSlot: SLOT }),
});
const each = (fn) => { for (const [which, lead] of Object.entries(four())) fn(lead, which); };
const withEnv = async (vars, fn) => {
  const before = {};
  for (const [k, v] of Object.entries(vars)) { before[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const REBOOK_ON  = 'To book again: book the time in Square, then add it with "＋ Direct consultation" (leave "Use this lead" off; for payment choose the Square one if the first payment is kept).';
const REBOOK_OFF = 'To book again: book the new time in Square and tell the admin — the app cannot add it yet.';

/* ── 22. the numbers ── */

test('22. reports: a cancelled consultation is no booking, no hold, no abandoned hold and no consultation — and its fee stays in the revenue until it is refunded', () => {
  each((l, which) => assert.equal(kpi.bookingKind(l, NOW), 'cancelled', which));
  // an Abandoned / Slot Held row is judged as before (the new line is only for "Cancelled")
  assert.equal(kpi.bookingKind({ bookingStatus: 'Abandoned' }, NOW), 'abandoned');
  assert.equal(kpi.bookingKind({ bookingStatus: 'Booked' }, NOW), 'booked');
  for (const month of ['', '2026-12']) {
    const K = kpi.computeKpis(Object.values(four()), month, { now: NOW });
    assert.equal(K.totalLeads, 4, 'they are still leads');
    for (const k of ['booked', 'held', 'upcoming', 'abandonedHolds', 'holdsInProgress', 'paidByStaff', 'waived', 'virtual', 'inPerson', 'phone', 'newClients', 'existingClients']) {
      assert.equal(K.consultations[k], 0, `consultations.${k} (${month || 'all'})`);
    }
    // the money (Faran 2026-12-15): the one paid on the booking page keeps its fee — $300 before HST — in the period of its
    // booked time; the staff-recorded and the direct cancelled rows add nothing, the never-paid one has nothing to add
    assert.equal(K.consultations.revenue, 300, `consultations.revenue (${month || 'all'})`);
    assert.deepEqual(K.consultations.byConsultant, {}); assert.deepEqual(K.consultations.byLeadOwner, {});
    assert.equal(K.funnel.booked, 0); assert.equal(K.funnel.consulted, 0);
    assert.ok(!('cancelled' in K.consultations) && !JSON.stringify(K).includes('ancelled'), 'no new number in the answer');
  }
  assert.equal(kpi.computeKpis(Object.values(four()), '2026-11', { now: NOW }).consultations.revenue, 0, 'not in another month');
  // refunded in full in Square (the fact the refund check writes on the record) → the fee is out
  const refunded = Object.values(four()).map((l) => (l.id === '510' ? { ...l, consultOption: JSON.stringify({ ...JSON.parse(l.consultOption), refund: { cents: 33900, of: 33900, at: '2026-12-18T16:00:00.000Z' } }) } : l));
  assert.equal(kpi.computeKpis(refunded, '2026-12', { now: NOW }).consultations.revenue, 0);
  // the same four while still Booked DO count — so the zeros above come from the status alone
  const booked = Object.values(four()).map((l) => ({ ...l, bookingStatus: 'Booked' }));
  const B = kpi.computeKpis(booked, '2026-12', { now: NOW });
  assert.equal(B.consultations.booked, 3, 'three of them have a time (the never-paid lead has none)');
  assert.ok(B.consultations.revenue >= 339, 'and the booking-page fee is revenue while it is booked');
  // the trend and the weekly email work the same list out without a throw, and agree
  const T = kpi.computeTrend(Object.values(four()), { now: NOW });
  assert.ok(Array.isArray(T.months) && T.trend);
  const F = reportEmail.figures(Object.values(four()), NOW + 4 * DAY, {});   // the edition that covers this week
  assert.equal(F.booked, 0); assert.equal(F.bookedNext, 0);
  assert.equal(F.fees, 300, 'the weekly email counts the kept fee too');
  assert.equal(JSON.stringify(F), JSON.stringify(reportEmail.figures(Object.values(four()), NOW + 4 * DAY, {})), 'the same answer twice');
});

/* ── 23. the Leads list ── */

test('23. Leads list: status "Consultation cancelled" (red) — the key is the same words, so the filter, the pill and the export agree; an Outcome still wins; the tab is Invite sent', () => {
  each((l, which) => {
    assert.equal(LS.bookedByHand(l), false, `${which}: the leftover time / payment / package facts are not a booking`);
    assert.deepEqual(LS.leadStatus(l, undefined, NOW), { key: 'Consultation cancelled', label: 'Consultation cancelled', at: null, tone: 'red', slot: l.bookedSlot || '' }, which);
    assert.equal(LS.leadPhase(l, undefined, NOW), 'invite', which);
    assert.equal(leadExport.statusText(LS.leadStatus(l, undefined, NOW)), l.bookedSlot ? `Consultation cancelled · ${l.bookedSlot}` : 'Consultation cancelled', which);
    const withOutcome = LS.leadStatus({ ...l, outcome: 'Follow-Up', outcomeChangedAt: '2026-12-18T15:00:00Z' }, undefined, NOW);
    assert.equal(withOutcome.key, 'outcome', `${which}: an Outcome wins`);
    assert.equal(withOutcome.label, 'Outcome: Follow-Up');
    assert.equal(portal.classifyLead(l), 'lead', `${which}: back on the Leads list`);
  });
  // the same record while Booked reads Booked (the new lines are only for "Cancelled")
  assert.equal(LS.leadStatus({ ...four().app, bookingStatus: 'Booked' }, undefined, NOW).key, 'booked');
  assert.equal(LS.bookedByHand({ ...four().app, bookingStatus: '' }), true);
  // the Leads filter prints a key it does not know as it is — no page script was changed for this
  const filters = fs.readFileSync(require.resolve('../src/routes/leadsTableFilters.js'), 'utf8');
  assert.ok(!/ancelled/.test(filters), 'the filter script is untouched');
});

/* ── 24. the booking-invite reminders ── */

function reminderWorld({ now, leads, notes }) {
  const emails = [];
  let seq = 5000;
  const orig = { ...BR.io };
  Object.assign(BR.io, {
    now: () => now,
    snapshot: async () => Object.values(leads).map((l) => ({ ...l, email: undefined })),
    rowsByEmail: async (email) => Object.values(leads).filter((l) => String(l.email || '').toLowerCase() === String(email).toLowerCase()).map((l) => ({ ...l })),
    getLead: async (id) => (leads[id] ? { ...leads[id] } : null),
    readNotes: async (id) => (leads[id] ? (notes[id] || []).slice().reverse().map((n) => ({ ...n })) : null),
    postNote: async (id, body) => { const n = { id: String(++seq), at: now, text: String(body).replace(/<[^>]*>/g, '') }; (notes[id] = notes[id] || []).push(n); return n.id; },
    deleteNote: async () => {},
    blacklistCheck: async () => ({ checked: true, hit: false }),
    sendEmail: async (m) => { emails.push(m); },
    log: () => {}, warn: () => {},
  });
  return { emails, restore: () => Object.assign(BR.io, orig) };
}

test('24. booking reminders: a cancelled row is never reminded; it stops the person while recent — and a new enquiry a month later is reminded as usual', async () => {
  each((l, which) => assert.equal(BR.progressReason(l, NOW), 'the consultation was cancelled', which));
  assert.equal(BR.progressReason({ bookingStatus: 'Booked' }, NOW), 'booked', 'as before');

  const T0 = Date.parse('2026-12-15T15:00:00Z');                      // the invite, Tuesday 10:00 in Toronto
  const now = T0 + 49 * HOUR;                                         // reminder 1 is due
  const inviteNote = (at) => ({ id: String(at), at, text: `📧 Booking invite emailed to asha@example.com on ${new Date(at).toISOString().slice(0, 10)}.` });
  const open = { id: 'L1', fullName: 'Asha Rao', email: 'asha@example.com', leadToken: 'tok-1', bookingInvite: 'Sent', bookingStatus: 'Not Yet', inviteSentAt: '2026-12-15', country: 'Canada', insideCanada: 'Yes' };
  const cancelledRow = (slot) => ({ ...four().app, id: 'L2', email: 'asha@example.com', bookedSlot: slot, bookingInvite: 'Sent', inviteSentAt: '2026-11-01' });
  const oldInvite = inviteNote(Date.parse('2026-11-01T15:00:00Z'));

  // (a) the cancelled row alone: no reminder for it
  let w = reminderWorld({ now, leads: { L2: { ...cancelledRow('2026-12-19 10:00'), inviteSentAt: '2026-12-15' } }, notes: { L2: [inviteNote(T0)] } });
  try {
    const r = await BR.remindPerson(['L2'], { dryRun: true });
    assert.notEqual(r.result, 'sent'); assert.match(JSON.stringify(r), /the consultation was cancelled/);
    assert.equal(w.emails.length, 0);
  } finally { w.restore(); }

  // (b) another row of the same person cancelled this week: the person is left alone
  w = reminderWorld({ now, leads: { L1: open, L2: cancelledRow('2026-12-19 10:00') }, notes: { L1: [inviteNote(T0)], L2: [oldInvite] } });
  try {
    const r = await BR.remindPerson(['L1', 'L2']);
    assert.notEqual(r.result, 'sent'); assert.match(JSON.stringify(r), /the consultation was cancelled \(lead L2\)/);
    assert.equal(w.emails.length, 0);
  } finally { w.restore(); }

  // (c) the other row was cancelled 30 days ago: the new enquiry gets its reminder
  w = reminderWorld({ now, leads: { L1: open, L2: cancelledRow('2026-11-17 10:00') }, notes: { L1: [inviteNote(T0)], L2: [oldInvite] } });
  try {
    const r = await BR.remindPerson(['L1', 'L2']);
    assert.equal(r.result, 'sent', JSON.stringify(r));
    assert.equal(w.emails.length, 1); assert.equal(w.emails[0].to, 'asha@example.com');
  } finally { w.restore(); }
});

/* ── 25. the Consultations page and friends ── */

test('25. Consultations page: a cancelled consultation is in Completed with a red "Cancelled" pill — never in Booked or Needs outcome; no checklist line; the time is free', async () => {
  const f = four();
  for (const which of ['app', 'staff', 'direct']) {
    assert.deepEqual(portal.completedConsultation(f[which], TODAY), { now: 'Cancelled', tone: 'red' }, which);
    assert.deepEqual(portal.completedConsultation({ ...f[which], outcome: 'Follow-Up' }, TODAY), { now: 'Cancelled', tone: 'red' }, `${which}: "Cancelled" wins over "Following up"`);
  }
  assert.equal(portal.completedConsultation(f.hand, TODAY), null, 'a lead that never had a time was never a consultation');
  assert.deepEqual(portal.completedConsultation({ ...f.app, outcome: 'Retain' }, TODAY), { now: 'Retainer to send', tone: 'amber' }, 'a retainer step still comes first');
  each((l, which) => {
    assert.deepEqual(portal.consultChecklist(l, { now: new Date(NOW) }), {}, `${which}: no "consultation over" line`);
    assert.equal(consultation.hasBookedTime(l), false, which);
  });
  assert.deepEqual(portal.upcomingConsultRows(Object.values(four()), TODAY), [], 'none is upcoming');

  // the page's own lists, over a Lead Board copy holding today's leads plus the four
  const restore = [quiet()];
  snap._reset(); LS._reset(); portal.invalidateLeadsQueue();
  restore.push(stub(snap.io, 'now', () => NOW), stub(snap.io, 'fetchLeads', async () => [...fx.leads(), ...Object.values(four())]), stub(LS.io, 'fetchPage', async () => []));
  let board;
  try { board = await portal.getConsultationsBoard({ now: new Date(NOW), withRetained: true, withCompleted: true }); }
  finally { restore.reverse().forEach((r) => r()); snap._reset(); LS._reset(); portal.invalidateLeadsQueue(); }
  const ids = (list) => list.map((r) => String(r.id));
  for (const id of ['510', '512', '513']) {
    assert.ok(ids(board.completed).includes(id), `${id} is in Completed`);
    assert.ok(!ids(board.consultations).includes(id), `${id} is not in the upcoming list`);
    const row = board.completed.find((r) => String(r.id) === id);
    assert.equal(row.now, 'Cancelled'); assert.equal(row.nowTone, 'red'); assert.equal(row.done, true);
    // the page's own tab and Ready rules for that row
    const spec = consultListSpec({ today: () => TODAY });
    assert.equal(spec.facets.tab.get(row), 'done', 'tab: Completed');
    assert.equal(spec.facets.ready.get(row), 'over', 'Ready: a dash');
    assert.ok(!spec.facets.now.order.includes('Cancelled'), '"Cancelled" is not one of the known values: it sorts after them');
  }
  for (const list of [board.consultations, board.completed, board.retainers || [], board.retained || []]) assert.ok(!ids(list).includes('511'), 'the never-booked lead is on no consultation list');

  // the time is free for another client the moment the status changes
  const rowOf = (l) => ({ id: l.id, name: l.name, column_values: [{ id: C.bookingStatus, text: l.bookingStatus }, { id: C.bookedSlot, text: l.bookedSlot || '' }, { id: C.slotHeldUntil, text: '' }, { id: C.assignedConsultant, text: l.assignedConsultant || '' }] });
  const r = stub(mondayApi, 'query', async (q) => (/items_page\(limit: 500/.test(q)
    ? { boards: [{ items_page: { cursor: null, items: [rowOf(four().app), rowOf({ ...four().app, id: '77', bookingStatus: 'Booked' })] } }] } : {}));
  try { assert.deepEqual((await booking.readSlotClaims({ strict: true })).map((c) => c.leadId), ['77'], 'only the Booked one holds the time'); } finally { r(); }
});

test('25b. Lead plan, the glance strip and the weekly email: a cancelled lead is an open lead again — not urgent, not expired, not a consultation this week', () => {
  const f = four();
  for (const which of ['app', 'hand', 'staff']) {
    assert.equal(planRules.isOpen(f[which], null, false), true, which);
    const row = planRules.listRow(f[which], planRules.parse(f[which].leadPlan || ''), TODAY, false, {});
    assert.equal(typeof row.home, 'string'); assert.ok(Array.isArray(row.sheets), which);
    // the same category as the same record while it was Booked had... is not asked: a booked lead is not open. Its own plan decides.
    const withPlan = { ...f[which], leadPlan: planRules.serialize({ v: 1, rev: 1, urgency: 'soon', next: 'call', due: '2026-12-10' }) };
    assert.doesNotThrow(() => planRules.listRow(withPlan, planRules.parse(withPlan.leadPlan), TODAY, false, {}), which);
  }
  assert.equal(planRules.isOpen(f.direct, null, false), false, 'a direct consultation row is never on the Leads list');
  const leads = Object.values(f);
  const rows = leads.map((l) => ({ id: l.id, name: l.name, urgent: true, phase: LS.leadPhase(l, undefined, NOW), status: LS.leadStatus(l, undefined, NOW), createdAt: l.createdAt, createdDay: '2026-12-01', hasEmail: true }));
  const g = glance.computeGlance(leads, rows, NOW, { notesState: () => ({ at: NOW - 60e3, needsFull: false, capped: false }), activityFor: () => null,
    classify: portal.classifyLead, upcomingConsults: portal.upcomingConsultRows });
  const flat = JSON.stringify(g);
  assert.ok(flat.length > 2);
  const num = (k) => { const m = new RegExp(`"${k}":(\\d+|null)`).exec(flat); return m ? m[1] : undefined; };
  assert.equal(num('consultsWeek'), '0'); assert.equal(num('consultsToday'), '0');
  assert.equal(num('urgentNoInvite'), '0', 'every row was handed in as urgent — none is in the urgent box');
  assert.ok(['0', 'null'].includes(num('expiredAll')), 'not expired'); assert.ok(rows.every((r) => r.phase !== 'expired' && r.phase !== 'new'));
});

/* ── 26. the booking link ── */

function bookRoute(method) {
  const layer = phase2.stack.find((l) => l.route && l.route.path === '/book/:leadId' && l.route.methods[method]);
  const handle = layer.route.stack[layer.route.stack.length - 1].handle;
  return (leadId, { token = 'tok', body = {} } = {}) => new Promise((resolve, reject) => {
    const out = { status: 200, type: '', headers: {} };
    const res = {
      status(c) { out.status = c; return res; }, type(t) { out.type = t; return res; }, set(k, v) { out.headers[k] = v; return res; },
      send(b) { out.body = String(b); resolve(out); }, redirect(...a) { out.redirect = a; resolve(out); },
    };
    Promise.resolve(handle({ params: { leadId }, query: { t: token }, body, headers: {}, get: () => '' }, res, reject)).catch(reject);
  });
}

test('26. /book: a cancelled consultation shows one fixed page on GET and on POST — nothing is held, nothing is charged; a wrong link is still refused', async () => {
  const page = phase2.buildBookingCancelledHtml();
  assert.match(page, /<h1[^>]*>This consultation was cancelled<\/h1>/);
  assert.match(page.replace(/<[^>]*>/g, ''), /This consultation was cancelled\. Please contact us at info@tdotimm\.com to book again\./);
  assert.ok(!/refund|fee|\$|Square|rebook|book online/i.test(page.replace(/<[^>]*>/g, '')), 'no money and no procedure');
  const touched = [];
  const boom = (name) => async () => { touched.push(name); throw new Error(`${name} must not be reached`); };
  for (const [which, lead] of Object.entries(four())) {
    const restore = [quiet(),
      stub(leadTokens, 'validateToken', async (id, t) => t === 'tok'),
      stub(leadService, 'getLead', async () => ({ ...lead })),
      stub(leadService, 'updateLead', boom('updateLead')),
      stub(booking, 'holdSlotIfFree', boom('holdSlotIfFree')), stub(booking, 'holdSlot', boom('holdSlot')),
      stub(booking, 'createCheckout', boom('createCheckout')), stub(booking, 'createConsultInvoiceCheckout', boom('createConsultInvoiceCheckout')),
      stub(booking, 'getSquareAvailableSlots', boom('getSquareAvailableSlots')), stub(booking, 'getStaticAvailableSlots', boom('getStaticAvailableSlots')),
      stub(mondayApi, 'query', boom('mondayApi.query')),
    ];
    try {
      const get = await bookRoute('get')(lead.id);
      assert.equal(get.status, 200); assert.equal(get.body, page, `${which}: GET`);
      const post = await bookRoute('post')(lead.id, { body: { slotDate: '2026-12-22', slotTime: '10:00', meetingType: 'Virtual' } });
      assert.equal(post.status, 200); assert.equal(post.body, page, `${which}: POST`);
      assert.ok(!page.includes(lead.id) && !page.includes(String(lead.leadToken)), 'nothing of the lead is on the page');
      const bad = await bookRoute('get')(lead.id, { token: 'wrong' });
      assert.equal(bad.status, 403); assert.ok(!/cancelled/i.test(bad.body), 'a wrong link learns nothing');
      assert.equal((await bookRoute('post')(lead.id, { token: 'wrong', body: {} })).status, 403);
    } finally { restore.reverse().forEach((r) => r()); }
  }
  assert.deepEqual(touched, []);
  // a Booked lead still gets its confirmation page (the cancelled test comes first and only reads the status)
  const restore = [quiet(), stub(leadTokens, 'validateToken', async () => true), stub(leadService, 'getLead', async () => ({ ...pick(10) }))];
  try { const r = await bookRoute('get')('10'); assert.equal(r.body, phase2.buildBookingDoneHtml(pick(10), '2026-12-19', '12:00')); } finally { restore.reverse().forEach((r) => r()); }
});

/* ── 27. a payment can never book it again ── */

function confirmWorld(lead) {
  let current = { ...lead };
  const writes = [], notes = [], slotCalls = [];
  let failNote = 0;
  const restore = [quiet(),
    stub(leadService, 'getLead', async () => ({ ...current })),
    stub(leadService, 'updateLead', async (id, f) => { writes.push({ id, f }); current = { ...current, ...f }; }),
    stub(mondayApi, 'query', async (q, v) => {
      if (/create_update/.test(q)) { if (failNote > 0) { failNote--; throw new Error('Monday is over its limit'); } notes.push({ item: String(v.i || v.id || v.itemId), body: v.b || v.body }); return { create_update: { id: '1' } }; }
      if (/items_page/.test(q)) return { boards: [{ items_page: { cursor: null, items: [] } }] };
      return {};
    }),
    stub(consultation, 'onSlotConfirmed', async (...a) => { slotCalls.push(a); }),
  ];
  return { writes, notes, slotCalls, set: (f) => { current = { ...current, ...f }; }, failNextNote: () => { failNote = 1; }, restore: () => restore.reverse().forEach((r) => r()) };
}

test('27. a payment on a cancelled consultation: its own payment replayed = nothing; a new payment = one staff note and NO booking', async () => {
  await withEnv({ DIRECT_CONSULTATION: '1' }, async () => {
    const lead = four().app;                                    // squareConsultTxnId 'pay_10'
    const w = confirmWorld(lead);
    try {
      await booking.confirmSlot(lead.id, 'pay_10', undefined, 33900);
      await booking.confirmSlot(lead.id, 'free-config');
      assert.deepEqual([w.writes, w.notes, w.slotCalls], [[], [], []], 'the payment it was booked with: nothing is written, nothing is said');

      await booking.confirmSlot(lead.id, 'pay_NEW', undefined, 33900);
      assert.deepEqual(w.writes, [], 'never "Booked" again'); assert.deepEqual(w.slotCalls, [], 'no meeting, no appointment, no package');
      assert.equal(w.notes.length, 1);
      assert.equal(w.notes[0].item, lead.id);
      assert.match(w.notes[0].body, /^🚨 <b>Payment received on a cancelled consultation<\/b> — a new payment of \$339\.00 arrived after this consultation was cancelled\. The booking was NOT made again\. Refund it in Square, or book the client again by hand\. /);
      assert.ok(w.notes[0].body.endsWith(REBOOK_ON.replace(/"/g, '&quot;')), 'how to book again, in the shared words');
      assert.ok(!w.notes[0].body.includes('pay_NEW') && !w.notes[0].body.includes('pay_10'), 'no payment id in the note');
      assert.equal(booking.cancelledPaymentNoted('pay_NEW'), true);
      for (let i = 0; i < 5; i++) await booking.confirmSlot(lead.id, 'pay_NEW', undefined, 33900);
      assert.equal(w.notes.length, 1, 'the same payment again and again: still one note');

      // a note that could not be posted is tried again at the next delivery
      w.failNextNote();
      await booking.confirmSlot(lead.id, 'pay_OTHER', undefined, 33900);
      assert.equal(w.notes.length, 1); assert.equal(booking.cancelledPaymentNoted('pay_OTHER'), false);
      await booking.confirmSlot(lead.id, 'pay_OTHER', undefined, 33900);
      assert.equal(w.notes.length, 2); assert.deepEqual(w.writes, []);
    } finally { w.restore(); }

    // the payment the app confirmed minutes ago, replayed while Monday does not show its id yet
    const fresh = { ...pick(5), id: '520', bookingStatus: 'Slot Held', squareConsultTxnId: '' };
    const w2 = confirmWorld(fresh);
    try {
      await booking.confirmSlot('520', 'pay_520', undefined, 33900);
      assert.equal(w2.writes.filter((x) => x.f.bookingStatus === 'Booked').length, 1, 'the first delivery books it');
      w2.set({ bookingStatus: 'Cancelled', squareConsultTxnId: '' });
      const before = w2.writes.length, notesBefore = w2.notes.length;
      await booking.confirmSlot('520', 'pay_520', undefined, 33900);
      assert.equal(w2.writes.length, before, 'no write'); assert.equal(w2.notes.length, notesBefore, 'no note');
    } finally { w2.restore(); }
  });
  // with Direct consultation off the note says so
  await withEnv({ DIRECT_CONSULTATION: undefined }, async () => {
    const w = confirmWorld({ ...four().app, id: '530' });
    try { await booking.confirmSlot('530', 'pay_X530', undefined, 20000); assert.ok(w.notes[0].body.includes('tell the admin')); } finally { w.restore(); }
  });
});

test('27. the payment sweep: a just-cancelled lead is never booked again by its own payment (paid 30h05m before, cancelled at 24h, swept at 23h59m); a new payment is said once', async () => {
  const axios = require('axios');
  const slotMs = rules.torontoSlotToUTC(SLOT);
  const sweepAt = slotMs - (24 * HOUR - 60e3);                              // 23h59m before the time
  const paidAt = new Date(slotMs - (30 * HOUR + 5 * 60e3)).toISOString();   // inside the sweep's 6-hour look-back
  assert.ok(sweepAt - Date.parse(paidAt) < 6 * HOUR + 10 * 60e3 && sweepAt - Date.parse(paidAt) > 6 * HOUR, 'the look-back edge: the payment may or may not be listed');
  const lead = { ...four().app, id: '540', squareConsultTxnId: 'pay_540' };
  const w = confirmWorld(lead);
  const payments = [{ id: 'pay_540', status: 'COMPLETED', note: 'lead-540', created_at: paidAt, amount_money: { amount: 33900 } }];
  const restore = [stub(axios, 'get', async () => ({ data: { payments } }))];
  const RealNow = Date.now; Date.now = () => sweepAt;
  try {
    await withEnv({ SQUARE_ACCESS_TOKEN: 'test-token', DIRECT_CONSULTATION: '1' }, async () => {
      assert.equal(await reconciler.reconcilePayments(), 0);
      assert.deepEqual([w.writes, w.notes, w.slotCalls], [[], [], []], 'its own payment: skipped before confirmSlot — no write at all');
      payments.push({ id: 'pay_540_second', status: 'COMPLETED', note: 'lead-540', created_at: new Date(sweepAt - 60e3).toISOString(), amount_money: { amount: 33900 } });
      for (let i = 0; i < 6; i++) await reconciler.reconcilePayments();   // half an hour of sweeps
      assert.equal(w.notes.length, 1, 'the new payment is said ONCE, not at every sweep');
      assert.match(w.notes[0].body, /Payment received on a cancelled consultation/);
      assert.deepEqual(w.writes, [], 'and nothing is booked');
    });
  } finally { Date.now = RealNow; restore.forEach((r) => r()); w.restore(); }
  // (after a restart the "said" memory is empty: the note can be posted once more — accepted, it names no payment id)
  const src = fs.readFileSync(require.resolve('../src/services/paymentReconciler.js'), 'utf8');
  assert.match(src, /String\(lead\.squareConsultTxnId \|\| ''\)\.trim\(\) === String\(payment\.id\)/);
});

/* ── 28. staff actions ── */

test('28. staff: no booking invite on a cancelled consultation (the board switch and the button); the consultant may change; converting is not held back; "Use this lead" is refused with its own words', async () => {
  await withEnv({ DIRECT_CONSULTATION: '1' }, async () => {
    for (const [which, lead] of Object.entries(four())) {
      const notes = [], emails = [], writes = [];
      const restore = [quiet(),
        stub(leadService, 'getLead', async () => ({ ...lead })),
        stub(leadService, 'updateLead', async (id, f, o) => { writes.push({ f, o }); }),
        stub(mail, 'sendEmail', async (m) => { emails.push(m); }),
        stub(mondayApi, 'query', async (q, v) => { if (/create_update/.test(q)) notes.push(v.b || v.body); return { create_update: { id: '1' } }; }),
      ];
      try {
        await booking.sendBookingInvite(lead.id, { force: true });
        assert.equal(emails.length, 0, `${which}: no invite email`);
        assert.equal(notes.length, 1);
        assert.equal(notes[0], `⚠️ <b>Booking invite NOT sent</b> — this consultation was cancelled and the client's booking link is closed. ${REBOOK_ON.replace(/"/g, '&quot;')}`);
        await assert.rejects(portal.applyAction({ leadId: lead.id, action: 'bookingInvite' }),
          (e) => e.badRequest === true && e.message === `This consultation was cancelled, so the client's booking link is closed. ${REBOOK_ON}`);
        assert.equal(emails.length, 0); assert.deepEqual(writes, [], 'nothing written by the refused button');
        // change consultant: allowed (a cancelled consultation is on nobody's calendar)
        if (which !== 'hand') {
          const r = await portal.applyAction({ leadId: lead.id, action: 'setConsultant', value: 'Shermin Teymouri Mofrad' });
          assert.equal(r.ok, true, which);
          assert.equal(writes[writes.length - 1].f.assignedConsultant, 'Shermin Teymouri Mofrad');
        }
      } finally { restore.reverse().forEach((r) => r()); }
      // the same record while Booked is still refused the change
      if (which === 'app') {
        const r2 = [quiet(), stub(leadService, 'getLead', async () => ({ ...lead, bookingStatus: 'Booked' })), stub(leadService, 'updateLead', async () => {}), stub(mondayApi, 'query', async () => ({}))];
        try { await assert.rejects(portal.applyAction({ leadId: lead.id, action: 'setConsultant', value: 'Shermin Teymouri Mofrad' }), /Already booked/); } finally { r2.reverse().forEach((r) => r()); }
      }
    }
  });
  await withEnv({ DIRECT_CONSULTATION: undefined }, async () => {
    const restore = [quiet(), stub(leadService, 'getLead', async () => ({ ...four().app }))];
    try { await assert.rejects(portal.applyAction({ leadId: '510', action: 'bookingInvite' }), (e) => e.badRequest && e.message.endsWith(REBOOK_OFF)); } finally { restore.reverse().forEach((r) => r()); }
  });

  // convert to a direct retainer client: the time still ahead does not hold it back (a Booked one is held back)
  const ahead = { id: '9', fullName: 'A B', bookingStatus: 'Cancelled', bookedSlot: '2026-12-19 10:00' };
  const blocked = portal.convertRefusal({ ...ahead, bookingStatus: 'Booked' }, '2026-12-18 12:00');
  assert.equal(blocked && blocked.code, 'booked');
  const free = portal.convertRefusal(ahead, '2026-12-18 12:00');
  assert.ok(!free || free.code !== 'booked', 'not refused for "booked"');

  // "＋ Direct consultation" → "Use this lead" on the cancelled lead
  const n = { fullName: four().app.fullName, email: four().app.email, phone: '' };
  assert.equal(dcs.reuseRefusal(four().app, n, NOW), 'That lead can’t be used: its consultation was cancelled — add this as a new row instead (leave "Use this lead" off).');
  assert.match(dcs.reuseRefusal({ ...four().app, bookingStatus: 'Booked' }, n, NOW), /paid through the booking link/, 'as before for a booked one');
  assert.match(dcs.reuseRefusal({ ...four().app, outcome: 'Follow-Up' }, n, NOW), /already has an outcome/, 'an earlier refusal still comes first');
});

test('28. "＋ Direct consultation" for a cancelled client: a NEW row is made — no "same consultation" stop, kind New', async () => {
  const blacklist = require('../src/services/blacklistService');
  const prices = require('../src/services/consultPriceService');
  const meeting = require('../src/services/meetingService');
  const FARAN = { name: 'Faran Test', email: 'faran@example.com', verified: true };
  const cancelledLead = { ...four().app, email: 'asha@example.com', fullName: 'Asha Example', name: 'Asha Example' };
  const col = C.directConsult; C.directConsult = 'text_test_directc'; dcs._resetForTests();
  const creates = [], updates = [];
  const restore = [quiet(),
    stub(mondayApi, 'query', async (q, v = {}) => {
      if (/create_item/.test(q)) { creates.push(JSON.parse(v.cols)); return { create_item: { id: '900' } }; }
      if (/items_page\(limit:1\)/.test(q)) return { boards: [{ groups: [{ items_page: { items: [] } }] }] };
      if (/change_multiple_column_values/.test(q)) { updates.push({ id: String(v.itemId), cols: JSON.parse(v.cols) }); return { change_multiple_column_values: { id: v.itemId } }; }
      if (/create_update/.test(q)) return { create_update: { id: 'u1' } };
      return {};
    }),
    stub(portal, 'findClientMatches', async () => ({ leads: [], cases: [], clients: [], rawLeads: [{ ...cancelledLead }] })),
    stub(snap, 'leads', async () => [{ ...cancelledLead }]),
    stub(blacklist, 'check', async () => ({ checked: true, hit: false })), stub(blacklist, 'noteOnLead', async () => true),
    stub(booking, 'readSlotClaims', async () => []), stub(prices, 'ensureFresh', async () => {}),
    stub(consultation, 'autoSendConsultationPackage', async () => ({ status: 'sent' })),
    stub(meeting, 'createMeeting', async () => { throw new Error('no meeting may be made'); }),
    stub(leadTokens, 'ensureToken', async () => 'tok'), stub(oneDrive, 'ensureLeadFolder', async () => ({ id: 'f', url: 'u' })),
    stub(portal, 'getDirectClientOptions', async () => ({ caseTypes: ['Study Permit'] })),
    stub(leadService, 'getLead', async (id) => (String(id) === cancelledLead.id ? { ...cancelledLead } : null)),
  ];
  const entry = (over = {}) => ({ choice: 'new', fullName: 'Asha Example', email: 'asha@example.com', phone: '416 555 0101', consultant: 'Shafoli Kapur', meetingType: 'In-person',
    date: '2026-12-21', time: '11:00', durationMin: 30, payment: { kind: 'square', amountCents: 30000 }, about: 'Booked again after a cancel', bookedBy: 'Melanie', sourceChannel: 'Phone', inSquare: true, ...over });
  const RealDate = global.Date;
  class Frozen extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } }
  global.Date = Frozen;
  try {
    await withEnv({ DIRECT_CONSULTATION: '1', CONSULT_MONEY_FIRST: undefined }, async () => {
      const r = await dcs.createDirectConsult(entry(), { actor: FARAN });
      assert.equal(r.ok, true); assert.equal(r.leadId, '900'); assert.equal(r.kind, 'New', 'not a "Follow-up": no consultation was held');
      assert.equal(creates.length, 1, 'one new row');
      assert.deepEqual(creates[0][C.bookingStatus], { label: 'Booked' });
      assert.ok(!updates.some((u) => u.id === cancelledLead.id), 'the cancelled row is not touched');
      await assert.rejects(dcs.createDirectConsult(entry({ useLeadId: cancelledLead.id, time: '12:00' }), { actor: FARAN }),
        (e) => /its consultation was cancelled — add this as a new row instead/.test(e.message));
      assert.equal(creates.length, 1, 'nothing more made');
    });
  } finally { global.Date = RealDate; restore.reverse().forEach((r) => r()); C.directConsult = col; dcs._resetForTests(); }
});

/* ── 29. the client reminders (the parts that read the status and the notes) ── */

function reminderRun({ leads, notes = {}, freshOver = {}, at = NOW }) {
  const sends = [], marks = [];
  const byId = new Map(leads.map((l) => [l.id, l]));
  const restore = [quiet(),
    stub(leadService, 'readBookedLeadItems', async () => leads.filter((l) => l.bookingStatus === 'Booked').map((l) => ({
      id: l.id, name: l.name,
      column_values: ['bookedSlot', 'preConsultSubmitted', 'consultPayment', 'consultOption', 'directConsult'].filter((k) => C[k]).map((k) => ({ id: C[k], text: l[k] || '' })),
      updates: (notes[l.id] || []).map((body) => ({ body })),
    }))),
    stub(leadService, 'getLead', async (id) => ({ ...byId.get(String(id)), ...(freshOver[String(id)] || {}) })),
    stub(mail, 'sendEmail', async (m) => { sends.push({ to: m.to, kind: m.tag && m.tag.kind }); }),
    stub(mondayApi, 'query', async (q, v) => { marks.push({ item: String(v && v.itemId), body: String(v && v.body) }); return { create_update: { id: '1' } }; }),
  ];
  const RealDate = global.Date;
  class Frozen extends RealDate { constructor(...a) { if (a.length) super(...a); else super(at); } static now() { return at; } }
  global.Date = Frozen;
  return { sends, marks, restore: () => { global.Date = RealDate; restore.reverse().forEach((r) => r()); } };
}
const all3 = async () => { await consultation.send24hReminders(); await consultation.send1hReminders(); await consultation.sendPreConsultReminders(); };

test('29. client reminders: cancelled since the list was read → no reminder and no form chase; told "cancelled" while the status still says Booked → none either; a cancel that only STARTED changes nothing', async () => {
  const day = { ...pick(10), id: '610', email: 'c610@example.com', bookedSlot: '2026-12-19 11:30' };   // 23.5 hours ahead — the 24-hour reminder and the form chase
  const hour = { ...pick(11), id: '611', email: 'c611@example.com', preConsultSubmitted: '' };          // in one hour — the 1-hour reminder and the form chase
  const kinds = (w) => w.sends.map((s) => `${s.to}|${s.kind}`).sort();
  const expected = ['c610@example.com|consult-reminder', 'c610@example.com|preconsult-chase', 'c611@example.com|consult-reminder', 'c611@example.com|preconsult-chase'];

  // as today: all four go
  let w = reminderRun({ leads: [day, hour] });
  try { await all3(); assert.deepEqual(kinds(w), expected); assert.equal(w.marks.length, 4); } finally { w.restore(); }

  // the fresh read says "Cancelled" (the cancel landed between the list read and the send)
  w = reminderRun({ leads: [day, hour], freshOver: { 610: { bookingStatus: 'Cancelled' }, 611: { bookingStatus: 'Cancelled' } } });
  try { await all3(); assert.deepEqual(kinds(w), []); assert.deepEqual(w.marks, [], 'and no "sent" marker is left'); } finally { w.restore(); }

  // the client was emailed "cancelled" (or the cancel is noted as done) for THIS time, and the status write failed
  for (const note of [rules.cancelEmailNote({ slot: day.bookedSlot, email: day.email }), `<p>${rules.CANCEL_DONE_MARK(day.bookedSlot)} (Toronto time) with Shafoli.</p>`]) {
    assert.ok(rules.clientToldCancelled(note, day.bookedSlot), 'the note is one the reader knows');
    w = reminderRun({ leads: [day, hour], notes: { 610: ['an older note', note] } });
    try { await all3(); assert.deepEqual(kinds(w), expected.filter((k) => k.startsWith('c611')), 'only the other client'); assert.ok(w.marks.every((m) => m.item === '611')); } finally { w.restore(); }
  }
  // the 1-hour one too
  w = reminderRun({ leads: [day, hour], notes: { 611: [rules.cancelEmailNote({ slot: hour.bookedSlot, email: hour.email })] } });
  try { await all3(); assert.deepEqual(kinds(w), expected.filter((k) => k.startsWith('c610'))); } finally { w.restore(); }

  // a cancel that only started (the claim), a warning, or a "cancelled" note for ANOTHER time: the client was told nothing — reminders as usual
  const others = [rules.cancelClaimNote({ slot: day.bookedSlot }), rules.warnSentNote({ slot: day.bookedSlot, sentAtMs: NOW - 20 * HOUR, reasons: ['form'], cutoffMs: NOW }),
    rules.cancelEmailNote({ slot: '2026-12-01 10:00', email: day.email })];
  w = reminderRun({ leads: [day, hour], notes: { 610: others } });
  try { await all3(); assert.deepEqual(kinds(w), expected); } finally { w.restore(); }
});

/** The automatic cancel really ON (switch on, texts approved, column made, Direct consultation on) for the length of fn. */
async function cancelActing(fn, { mode = 'on', gates = {} } = {}) {
  const svc = require('../src/services/consultAutoCancelService');
  const restore = [stub(svc.io, 'warnTextApproved', () => gates.texts !== false), stub(svc.io, 'cancelTextApproved', () => gates.texts !== false),
    stub(svc.io, 'columnLive', () => true), stub(svc.io, 'rebookOpen', () => true)];
  try { return await withEnv({ CONSULT_AUTO_CANCEL: mode }, fn); } finally { restore.reverse().forEach((r) => r()); }
}

test('29. the 24-hour reminder and the automatic cancel: a WARNED client who is still not ready gets the reminder held back until the cancel is decided — never lost; off or a test run = exactly as today', async () => {
  const slot = '2026-12-19 12:00';                                         // exactly 24.0 hours after NOW
  const lead = { ...pick(10), id: '620', email: 'c620@example.com', bookedSlot: slot };   // package sent, nothing done
  const warnNote = rules.warnSentNote({ slot, sentAtMs: NOW - 16 * HOUR, reasons: ['form', 'agreement'], cutoffMs: NOW });
  const run24 = async (o) => { const w = reminderRun(o); try { await consultation.send24hReminders(); return { sends: w.sends.map((s) => s.to), marks: w.marks }; } finally { w.restore(); } };
  const SENT = { sends: ['c620@example.com'], marks: [{ item: '620', body: '⏰ 24h reminder sent' }] };
  const HELD = { sends: [], marks: [] };

  // as today (switch off): sent at 24.0h, whatever the notes say; and the window is 23-25 hours
  assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] } }), SENT);
  assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] }, at: NOW + 1.1 * HOUR }), HELD, '22.9 hours out: outside today\'s window');
  // a test run, or "on" that is not allowed to act yet: exactly as today too
  await cancelActing(async () => {
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] } }), SENT);
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] }, at: NOW + 1.1 * HOUR }), HELD);
  }, { mode: 'report' });
  await cancelActing(async () => { assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] } }), SENT); }, { gates: { texts: false } });

  await cancelActing(async () => {
    // really on, warned, not ready, at the 24-hour mark: held — no email and NO marker, so the next hourly run looks again
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] } }), HELD);
    // the same lead still Booked half an hour later (it was not cancelled): the reminder goes
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] }, at: NOW + 0.5 * HOUR }), SENT);
    // …and is not sent twice
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote, '⏰ 24h reminder sent'] }, at: NOW + 0.5 * HOUR }), HELD);
    // cancelled in the meantime: nothing
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] }, at: NOW + 0.5 * HOUR, freshOver: { 620: { bookingStatus: 'Cancelled' } } }), HELD);
    // ready (the fresh read says so): sent at 24 hours as always
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [warnNote] }, freshOver: { 620: { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-18' } } }), SENT);
    // never warned: not held, and the window is today's
    assert.deepEqual(await run24({ leads: [lead] }), SENT);
    assert.deepEqual(await run24({ leads: [lead], at: NOW + 1.1 * HOUR }), HELD);
    // a warning for ANOTHER time does not count
    assert.deepEqual(await run24({ leads: [lead], notes: { 620: [rules.warnSentNote({ slot: '2026-12-01 10:00', sentAtMs: NOW, reasons: ['form'], cutoffMs: NOW })] } }), SENT);

    // a consultation at :55 — the hourly reminder job runs at :00, the cancel is decided at :08
    const odd = { ...lead, bookedSlot: '2026-12-19 11:55' };               // its 24-hour mark is 5 minutes before NOW
    const oddNote = rules.warnSentNote({ slot: odd.bookedSlot, sentAtMs: NOW - 16 * HOUR, reasons: ['form'], cutoffMs: NOW - 5 * 60e3 });
    assert.deepEqual(await run24({ leads: [odd], notes: { 620: [oddNote] }, at: NOW - HOUR }), HELD, '24.9 hours out: held');
    assert.deepEqual(await run24({ leads: [odd], notes: { 620: [oddNote] } }), HELD, '23.9 hours out, 5 minutes after the mark: still held (the cancel is not decided yet)');
    assert.deepEqual(await run24({ leads: [odd], notes: { 620: [oddNote] }, at: NOW + HOUR }), SENT, '22.9 hours out: sent — a warned client\'s window reaches down to 22 hours');
    assert.deepEqual(await run24({ leads: [odd], notes: { 620: [oddNote] }, at: NOW + 2 * HOUR }), HELD, '21.9 hours out: outside');
  });
});

/* ── 30. the lead history ── */

test('30. lead history: Booked → Cancelled records no new booking and no "seen" stamp', () => {
  const act = { invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null };
  const bookedPast = { ...pick(10), bookedSlot: '2026-12-17 10:00' };   // its time has passed
  const was = LH.factsOf(bookedPast, act, NOW);
  assert.deepEqual(was.bk, { slot: '2026-12-17 10:00' }); assert.ok(was.at, 'a booked one whose time passed gets its stamp');
  for (const l of [...Object.values(four()), { ...bookedPast, bookingStatus: 'Cancelled' }, { ...bookedPast, bookingStatus: 'Cancelled', squareBookingId: '', consultationHeld: '' }]) {
    const f = LH.factsOf(l, act, NOW);
    assert.equal(f.bk, null, `${l.name}: no booking`); assert.equal(f.at, null, `${l.name}: no stamp`);
  }
  // across two checks of the recorder's own file: the booking seen while Booked stays as it was written, nothing is added for the cancel
  const data = LH.freshFile(NOW - 3 * HOUR);
  const lead = { ...pick(10), id: '710' };
  LH.applyCheck(data, [lead], () => act, NOW - 2 * HOUR);
  const before = JSON.stringify(data.leads || data);
  const second = LH.applyCheck(data, [{ ...lead, bookingStatus: 'Cancelled', squareBookingId: '', meetingLink: '', zoomMeetingId: '' }], () => act, NOW);
  assert.equal(second.added, 0, 'nothing new is written for the cancelled lead');
  assert.equal(JSON.stringify(data.leads || data).replace(/"checkedAt":"[^"]*"/g, ''), before.replace(/"checkedAt":"[^"]*"/g, ''));
});

/* ── 31. Needs attention ── */

const naRun = (leads, extra = {}) => NA.detect({ cases: [], leads, now: NOW, followUpNeedsDate: false, ...extra }).filter((e) => NA.CONSULT_CANCEL_KINDS[e.kind]);

test('31. Needs attention: one "Consultation cancelled — decide refund or rebook" line per cancelled open lead, in words that are true for who cancelled it', async () => {
  await withEnv({ DIRECT_CONSULTATION: '1' }, async () => {
    const f = four();
    // the app cancelled it (a reason is on the record)
    let out = naRun([f.app], { cancelReasons: new Map([['510', 'Not ready 24 hours before: form not filled in. Cancelled by the app on 2026-12-18 10:08.']]) });
    assert.equal(out.length, 1);
    const e = out[0];
    assert.equal(e.kind, 'consult-cancelled'); assert.match(e.key, /^NA-/);
    assert.equal(e.client, 'Cancelled By App'); assert.equal(e.leadId, '510'); assert.equal(e.link, '/admin/consultation/510'); assert.equal(e.linkLabel, 'Client record');
    assert.deepEqual([e.rows, e.itemIds, e.caseRef], [[], [], '']);
    assert.equal(e.since, new Date(rules.torontoSlotToUTC(SLOT) - 24 * HOUR).toISOString(), 'since = the 24-hour mark');
    assert.equal(e.why, `The consultation on ${SLOT} was cancelled because the client was not ready 24 hours before. The client paid $339.00 (incl. HST) online.`);
    assert.equal(e.todo, `Decide: refund in Square, or book the client again. ${REBOOK_ON} The reason is in the note on the client's record. Then mark this handled.`);
    // the reason on the lead itself (a full read) says the same
    assert.equal(naRun([{ ...f.app, cancelReason: 'Not ready 24 hours before: agreement not signed.' }])[0].why, e.why);

    // set by hand on a lead that never paid: said so, and no money words
    out = naRun([f.hand], { cancelReasons: new Map([['511', '']]) });
    assert.equal(out.length, 1);
    assert.equal(out[0].why, 'Booking Status was set to Cancelled by hand. The client was not told by the app.');
    assert.ok(!/paid|refund/i.test(out[0].why + out[0].todo), 'nothing about money');
    assert.equal(out[0].todo, `Check that the client was told. ${REBOOK_ON} Then mark this handled.`);
    // set by hand on a lead that DID pay on the booking page: the money is named
    out = naRun([f.app], { cancelReasons: new Map([['510', '']]) });
    assert.equal(out[0].why, 'Booking Status was set to Cancelled by hand. The client was not told by the app. The client paid $339.00 (incl. HST) online.');
    assert.match(out[0].todo, /^Check that the client was told\. Decide: refund in Square, or book the client again\. /);
    // a staff-recorded fee is not "paid online"
    out = naRun([f.staff], { cancelReasons: new Map([['512', '']]) });
    assert.ok(!/online/.test(out[0].why));
    // the reason could not be read: nothing is claimed about who cancelled
    out = naRun([f.app]);
    assert.equal(out[0].why, `The consultation on ${SLOT} is marked Cancelled. The app could not read why just now. The client paid $339.00 (incl. HST) online.`);
    assert.equal(out[0].key, e.key, 'the same item whatever the words (a handled mark keeps counting)');
    // a different time = a different item
    assert.notEqual(naRun([{ ...f.app, bookedSlot: '2026-12-22 10:00' }])[0].key, e.key);

    // it leaves by itself: an Outcome, a retainer, a case; never a test record
    assert.deepEqual(naRun([{ ...f.app, outcome: 'Follow-Up', followUpDate: '2026-12-30' }]), []);
    assert.deepEqual(naRun([{ ...f.app, outcome: 'Retain' }]), []);
    assert.deepEqual(naRun([{ ...f.app, retainerSent: '2026-12-18' }]), []);
    assert.deepEqual(naRun([{ ...f.app, clientMasterItemId: '9001', conversionStatus: 'Retained' }]), []);
    assert.deepEqual(naRun([{ ...f.app, name: 'Test Client Asha', fullName: 'Test Client Asha' }]), []);
    assert.deepEqual(naRun([{ ...f.app, bookingStatus: 'Booked' }]), [], 'only the status "Cancelled"');
    assert.deepEqual(naRun(fx.leads()), [], 'none of today\'s leads');
  });
  await withEnv({ DIRECT_CONSULTATION: undefined }, async () => assert.ok(naRun([four().app])[0].todo.includes(REBOOK_OFF)));
});

test('31. Needs attention: the four kinds are known; the handled note reads as none of the app\'s notes; who sees them; Mark handled leaves its note on the client\'s record', async () => {
  assert.deepEqual(Object.keys(NA.CONSULT_CANCEL_KINDS), ['consult-cancelled', 'consult-cancel-stopped', 'consult-cancel-due', 'consult-cancel-report']);
  for (const [kind, info] of Object.entries(NA.CONSULT_CANCEL_KINDS)) {
    assert.equal(NA.kindInfo(kind), info); assert.ok(info.label && info.severity && Number.isFinite(info.order));
    assert.ok(!NA.KINDS[kind] && !NA.CLIENT_KINDS[kind] && !NA.CLIENT_ID_KINDS[kind], 'its own table: the staff guide is not asked for it');
  }
  assert.equal(NA.CONSULT_CANCEL_KINDS['consult-cancelled'].label, 'Consultation cancelled — decide refund or rebook');
  assert.deepEqual(Object.entries(NA.CONSULT_CANCEL_KINDS).filter(([, v]) => v.adminOnly).map(([k]) => k), ['consult-cancel-report']);

  // the handled note for each kind, against every note reader (as test/needsAttention.test.js does for KINDS)
  const resume = require('../src/services/onboardingResumeService');
  for (const kind of Object.keys(NA.CONSULT_CANCEL_KINDS)) {
    const t = NA.handledNoteBody({ key: 'NA-0123456789', kind, caseRef: '', slot: SLOT, itemIds: [] }, 'Staff');
    const plain = t.replace(/<[^>]+>/g, '');
    assert.match(plain, new RegExp(`Item: .*\\(${SLOT}\\)\\. `), 'the time it covers');
    for (const [name, re] of Object.entries(NA.NOTE)) if (name !== 'handled') assert.ok(!re.test(plain) && !re.test(t), `${kind}: must not read as "${name}"`);
    const r = resume.readNotes([{ created_at: new Date(NOW).toISOString(), text_body: plain, body: t }]);
    assert.equal(r.heldAt, 0); assert.equal(r.resumedAt, 0); assert.deepEqual(r.evidence, []);
    assert.equal(NA.newestPaymentNote(NA.caseNotes([{ id: 'y', created_at: new Date(NOW).toISOString(), text_body: plain }])), null);
    assert.deepEqual([...NA.handledKeys(NA.caseNotes([{ id: 'x', created_at: new Date(NOW).toISOString(), text_body: plain }]))], ['NA-0123456789']);
    for (const mark of Object.values(rules.MARKS)) assert.ok(!plain.includes(typeof mark === 'function' ? mark(SLOT) : String(mark)), 'nor as one of the cancel markers');
    assert.equal(rules.clientToldCancelled(t, SLOT), false);
  }

  // a full check, over the shared lead list
  NA._resetForTests();
  const notes = [], asked = [];
  let deep = new Map();
  Object.assign(NA.io, {
    now: () => NOW, readCases: async () => [], listRootFolders: async () => [], workFoldersPresent: async () => true, hasChecklist: async () => false,
    readDeepNotes: async (ids) => ({ notes: new Map([...deep].filter(([id]) => ids.includes(id))), failed: [] }),
    newestChecklistRowAt: async () => 0, postNote: async (itemId, body) => { notes.push({ itemId, body }); },
    reminderTemplateProblems: async () => [], clientIdProblems: async () => [], leadBalances: async () => [],
    leads: async () => [...fx.leads(), four().app, four().hand], leadsOldCopyAt: () => 0,
    cancelReasons: async (ids) => { asked.push(ids); return new Map([['510', 'Not ready 24 hours before: form not filled in.'], ['511', '']]); },
  });
  const restoreQuiet = quiet();
  try {
    await NA.refresh();
    assert.deepEqual(asked, [['510', '511']], 'the reason is read for the cancelled records only — one call');
    const admin = { isAdmin: true, scope: 'all' }, everyCase = { userId: '7', teamIds: [], isAdmin: false, scope: 'all' }, own = { userId: '1', teamIds: [], isAdmin: false, scope: 'assigned' };
    const mine = (v) => NA.view(v).entries.filter((e) => e.kind === 'consult-cancelled');
    assert.equal(mine(admin).length, 2); assert.equal(mine(everyCase).length, 2, 'staff who see every case');
    assert.equal(mine(own).length, 0, 'not a viewer limited to their own cases');
    assert.equal(NA.view(admin).kinds['consult-cancelled'].label, 'Consultation cancelled — decide refund or rebook', 'the group has its label');
    const shown = mine(admin).find((e) => e.leadId === '510');
    assert.ok(!('rows' in shown) && !JSON.stringify(shown).includes('@'), 'no email on the line');
    // Mark handled: refused for the limited viewer, a note on the lead for an admin, off the list at once
    await assert.rejects(NA.markHandled({ key: shown.key, viewer: own, actor: 'x' }), (e) => e.status === 404);
    assert.deepEqual(await NA.markHandled({ key: shown.key, viewer: admin, actor: 'Melanie' }), { ok: true });
    assert.equal(notes.length, 1); assert.equal(notes[0].itemId, '510');
    assert.match(notes[0].body, new RegExp(`Item: Consultation cancelled — decide refund or rebook \\(${SLOT}\\)\\.[\\s\\S]*Ref ${shown.key}$`));
    assert.equal(mine(admin).length, 1);
    // …and it stays off after the next check, read back from the note on the lead
    deep = new Map([['510', [{ id: 'h', created_at: new Date(NOW).toISOString(), text_body: notes[0].body.replace(/<[^>]+>/g, '') }]]]);
    NA._resetForTests();
    await NA.refresh();
    assert.deepEqual(mine(admin).map((e) => e.leadId), ['511']);

    // the reason read fails: the line is still there, in the careful words, and the page is told
    NA._resetForTests(); deep = new Map();
    NA.io.cancelReasons = async () => { throw new Error('Monday 429'); };
    await NA.refresh();
    assert.match(mine(admin).find((e) => e.leadId === '510').why, /could not read why just now/);
    assert.match(NA.view(admin).partial.join(' '), /Why 2 consultations were cancelled could not be read \(Monday 429\)/);

    // no cancelled record: the reason is never asked, and the answer has no new group
    NA._resetForTests(); asked.length = 0;
    NA.io.leads = async () => fx.leads();
    NA.io.cancelReasons = async (ids) => { asked.push(ids); return new Map(); };
    await NA.refresh();
    assert.deepEqual(asked, [], 'no call at all');
    assert.ok(!Object.keys(NA.view(admin).kinds).some((k) => NA.CONSULT_CANCEL_KINDS[k]), 'the kinds list is as it always was');
  } finally { restoreQuiet(); NA._resetForTests(); }
});

test('31. Needs attention: who sees each kind — the test-run kind is for admins only, the others for admins and staff who see every case', () => {
  const line = (kind) => ({ key: 'NA-line000001', kind, itemIds: [], caseRef: '', client: 'Someone', stage: '', payment: '', manager: '', rows: [], leadId: '510', link: '/admin/consultation/510', since: '', why: 'w', todo: 't' });
  const admin = { isAdmin: true, scope: 'all' }, everyCase = { userId: '7', teamIds: [], isAdmin: false, scope: 'all' }, own = { userId: '1', teamIds: [], isAdmin: false, scope: 'assigned' };
  for (const kind of Object.keys(NA.CONSULT_CANCEL_KINDS)) {
    assert.ok(NA.shapeFor(line(kind), admin), `${kind}: an admin`);
    assert.equal(NA.shapeFor(line(kind), own), null, `${kind}: never a viewer limited to their own cases`);
    assert.equal(NA.shapeFor(line(kind), null), null);
    assert.equal(!!NA.shapeFor(line(kind), everyCase), kind !== 'consult-cancel-report', `${kind}: staff who see every case`);
  }
  // a kind without the mark is shaped exactly as before
  assert.ok(NA.shapeFor(line('reminder-template-invalid'), everyCase));
});

test('31. Needs attention: the automatic cancel\'s own lines — stopped, did not finish (told / not told), check by hand, will be cancelled soon, and the test-run lines', () => {
  const row = (id, over = {}) => ({ leadId: String(id), name: `Client ${id}`, slot: SLOT, consultant: 'Shafoli', reasons: ['form', 'agreement'], reasonWords: 'x', code: 'c', why: '', cutoffAt: '2026-12-18T15:00:00.000Z', ...over });
  const run = (consultCancel) => naRun([], { consultCancel });
  // nothing handed in (switched off, or no run yet): no line
  assert.deepEqual(run(null), []);
  assert.deepEqual(naRun([]), []);
  assert.deepEqual(run({ mode: 'on' }), []);

  // a run in "on"
  const on = run({ mode: 'on',
    capHits: [row(701, { at: '2026-12-18T15:08:00.000Z' })],
    attention: [row(702, { type: 'interrupted', told: 'yes', at: '2026-12-18T15:08:00.000Z' }), row(703, { type: 'interrupted', told: 'no' }), row(706, { type: 'interrupted', told: 'no', stopped: true }),
      row(704, { type: 'check', told: 'no', code: 'square-time-differs', why: 'The time in Square is not the time on the lead. Nothing was done.' })],
    dueSoon: [row(705, { warnedAt: '2026-12-17T01:00:00.000Z' }), row(707, { reasons: ['form'] }), row(708, { reasons: ['agreement'] })],
    reported: [row(799, { would: 'cancel' })] });
  const by = (id) => on.filter((e) => e.leadId === String(id));
  assert.deepEqual(on.map((e) => e.kind).sort(), ['consult-cancel-due', 'consult-cancel-due', 'consult-cancel-due', 'consult-cancel-stopped', 'consult-cancel-stopped', 'consult-cancel-stopped', 'consult-cancel-stopped', 'consult-cancel-stopped']);
  assert.deepEqual(by(799), [], 'test-run lines only come from a test run');
  for (const e of on) {
    assert.match(e.key, /^NA-/); assert.deepEqual([e.rows, e.itemIds, e.caseRef], [[], [], '']);
    assert.equal(e.link, `/admin/consultation/${e.leadId}`); assert.equal(e.linkLabel, 'Client record'); assert.equal(e.slot, SLOT);
    assert.ok(NA.kindInfo(e.kind));
  }
  assert.equal(new Set(on.map((e) => e.key)).size, on.length);
  assert.equal(by(701)[0].why, 'The app stopped: more than 5 consultations were due to be cancelled at once. None was cancelled.');
  assert.equal(by(701)[0].todo, 'Check why so many are not ready, then tell the admin. Only a named admin can let the app carry on.');
  assert.equal(by(701)[0].since, '2026-12-18T15:08:00.000Z');
  assert.equal(by(702)[0].why, 'The automatic cancel started and did not finish. The client HAS been emailed that it is cancelled.');
  assert.equal(by(702)[0].todo, 'Read the notes on the record and finish by hand: Square, Teams, Booking Status.');
  assert.equal(by(703)[0].why, 'The automatic cancel started and did not finish. The client has NOT been told.');
  assert.equal(by(703)[0].todo, 'Do not cancel by hand without telling the client. Read the notes on the record first.');
  assert.equal(by(706)[0].why, 'The automatic cancel started and was stopped before anything was cancelled. The consultation goes ahead. The client has NOT been told.');
  assert.equal(by(704)[0].why, 'The time in Square is not the time on the lead. Nothing was done. Check by hand.');
  assert.equal(by(705)[0].why, 'Will be cancelled on Fri, Dec 18 at 10:00 a.m. unless the form is filled in and the agreement is signed. The client got one warning email.');
  assert.equal(by(705)[0].todo, 'A call helps — the warning email may not have been seen.');
  assert.equal(by(705)[0].since, '2026-12-17T01:00:00.000Z');
  assert.match(by(707)[0].why, /unless the form is filled in\. The client got/); assert.match(by(708)[0].why, /unless the agreement is signed\. The client got/);
  // the "check by hand" words never double up
  assert.equal(rules.sweepItemWords('check', { why: 'The package email failed once on this lead. Check by hand.' }).why, 'The package email failed once on this lead. Check by hand.');
  // "cannot tell whether the warning went out": an email MAY have gone, so never "Nothing was done."
  assert.equal(rules.sweepItemWords('check', { code: 'warn-unconfirmed', why: rules.whyOf('warn-unconfirmed') }).why,
    'The app cannot tell whether the warning email went out, so this consultation is not cancelled. Check by hand: ask the client whether the warning email arrived.');
  assert.equal(rules.sweepItemWords('check', { code: 'agreement-not-signable', why: rules.whyOf('agreement-not-signable') }).why,
    'The agreement cannot be signed as it is in Documenso (it is a draft, or it was cancelled or declined). That is not the client\'s fault. Nothing was done. Check by hand.');
  // a stopped run says WHICH limit, in words that are true for it
  assert.equal(rules.sweepItemWords('cap', { heldWhy: 'day' }).why, 'The app stopped: more than 8 consultations would be cancelled in one day. This one was not cancelled.');
  assert.equal(rules.sweepItemWords('cap', { heldWhy: 'reads' }).why, 'The app stopped: too many consultations reached the 24-hour mark at once. None was cancelled.');
  assert.deepEqual(rules.sweepItemWords('cap', { heldWhy: 'next' }), { why: 'Held for the next run: the app cancels at most 5 at a time.', todo: 'Nothing to do. The app looks at this one again at its next run (every 15 minutes).' });
  assert.equal(rules.sweepItemWords('cap', { heldWhy: 'run' }).why, rules.sweepItemWords('cap', {}).why);
  assert.equal(NA.kindInfo('consult-cancel-stopped').label, 'Automatic cancel — check by hand', 'one label that is true for stopped, unfinished and check-by-hand lines');

  // a test run: what it would have done — and no "will be cancelled soon" line (nothing will be)
  const rep = run({ mode: 'report', dueSoon: [row(705)],
    reported: [row(711, { would: 'warn', firstSeenAt: '2026-12-17T01:00:00.000Z' }), row(711, { would: 'cancel' }), row(712, { would: 'none', reasons: ['form'] })] });
  assert.deepEqual(rep.map((e) => e.kind), ['consult-cancel-report', 'consult-cancel-report', 'consult-cancel-report']);
  assert.equal(new Set(rep.map((e) => e.key)).size, 3, 'the warning line and the cancel line of one lead are two lines');
  assert.equal(rep[0].why, 'Test run, nothing was done. The app would have emailed a warning. Missing: the pre-consultation form was not filled in, and the consultation agreement was not signed.');
  assert.equal(rep[1].why, 'Test run, nothing was done. The app would have cancelled this consultation. Missing: the pre-consultation form was not filled in, and the consultation agreement was not signed.');
  assert.equal(rep[2].why, 'Test run, nothing was done. The app would have left this alone: no warning in time. Missing: the pre-consultation form was not filled in.');
  assert.equal(rep[0].todo, 'Nothing to do. This shows what switching on would do.');
  assert.equal(rep[0].since, '2026-12-17T01:00:00.000Z');
  // who sees them: the test-run lines admins only; the others admins and staff who see every case
  const admin = { isAdmin: true, scope: 'all' }, everyCase = { userId: '7', teamIds: [], isAdmin: false, scope: 'all' }, own = { userId: '1', teamIds: [], isAdmin: false, scope: 'assigned' };
  for (const e of rep) { assert.ok(NA.shapeFor(e, admin)); assert.equal(NA.shapeFor(e, everyCase), null); assert.equal(NA.shapeFor(e, own), null); }
  for (const e of on) { assert.ok(NA.shapeFor(e, admin)); assert.ok(NA.shapeFor(e, everyCase)); assert.equal(NA.shapeFor(e, own), null); }
  // no id but the lead's, no address, nothing about "credits"
  for (const e of on.concat(rep)) assert.ok(!/@|bk_|evt_|env_|credit/i.test(e.why + e.todo));
  // rubbish handed in never throws
  assert.deepEqual(run({ mode: 'on', capHits: 'x', attention: [null, {}], dueSoon: null }), []);
});

test('31. Needs attention: the check reads the automatic cancel\'s memory only while it is report or on — a real run\'s lines reach the list', async () => {
  const svc = require('../src/services/consultAutoCancelService');
  // off: null, nothing asked of the sweep
  assert.equal(NA.io.consultCancelRun(), null);
  await withEnv({ CONSULT_AUTO_CANCEL: 'report' }, async () => {
    svc._resetForTests();
    assert.equal(NA.io.consultCancelRun(), null, 'no run yet');
    const lead = { ...pick(10), id: '630', name: 'Would Be Warned', fullName: 'Would Be Warned', bookedSlot: '2026-12-20 10:00', leadToken: 'tok630', email: 'c630@example.com' };   // 46 hours ahead
    const restore = [stub(svc.io, 'now', () => NOW), stub(svc.io, 'leads', async () => ({ leads: [lead], ageMs: 0, from: 'copy' })),
      stub(svc.io, 'readLead', async () => ({ lead, notes: [], notesFull: false })),
      stub(svc.io, 'squareBooking', async () => ({ status: 'ACCEPTED', start_at: new Date(rules.torontoSlotToUTC(lead.bookedSlot)).toISOString() })),
      stub(svc.io, 'docStatus', async () => ({ state: 'pending' })), stub(svc.io, 'log', () => {}), stub(svc.io, 'warn', () => {}), stub(svc.io, 'error', () => {})];
    try {
      const r = await svc.runOnce();
      assert.deepEqual(r.wouldWarn.map((x) => x.leadId), ['630']);
      const got = NA.io.consultCancelRun();
      assert.equal(got.mode, 'report'); assert.deepEqual(got.reported.map((x) => [x.leadId, x.would]), [['630', 'warn']]);
      const out = naRun([], { consultCancel: got });
      assert.deepEqual(out.map((e) => [e.kind, e.client, e.leadId]), [['consult-cancel-report', 'Would Be Warned', '630']]);
    } finally { restore.reverse().forEach((x) => x()); svc._resetForTests(); }
  });
  assert.equal(NA.io.consultCancelRun(), null, 'off again: null');
});

/* ── 32. careful delete ── */

test('32. careful delete of a cancelled lead whose Square appointment id was kept (that step had failed): the appointment is asked once, and the delete goes through', async () => {
  const sq = require('../src/services/squareBookingsService');
  const LEAD_BOARD = require('../config/monday').leadBoardId;
  const asked = [], deletedRows = [];
  const restore = [quiet(),
    stub(mondayApi, 'query', async (q, vars) => {
      if (/delete_item/.test(q)) { const ids = vars && vars.id ? [String(vars.id)] : [...q.matchAll(/delete_item\(item_id:\s*(\d+)\)/g)].map((m) => m[1]); deletedRows.push(...ids); return vars && vars.id ? { delete_item: { id: vars.id } } : {}; }
      if (/items\(ids/.test(q)) return { items: [{ id: String(vars.id), board: { id: LEAD_BOARD } }] };
      return {};
    }),
    stub(leadService, 'getLead', async (id) => ({ ...four().app, id: String(id), clientMasterItemId: '', oneDriveFolderId: '', squareBookingId: 'BKG-KEPT' })),
    stub(oneDrive, 'getDriveItemById', async () => null), stub(oneDrive, 'getClientFolderByName', async () => null), stub(oneDrive, 'deleteDriveItem', async () => {}),
    stub(sq, 'cancelBookingIfActive', async (id) => { asked.push(id); return { cancelled: false, reason: 'already cancelled by seller' }; }),
  ];
  try {
    const out = await deletion.executeDeletion({ leadId: '705', confirmText: 'DELETE', expectedKind: 'lead' });
    assert.equal(out.ok, true);
    assert.deepEqual(asked, ['BKG-KEPT'], 'asked once'); assert.ok(deletedRows.includes('705'));
  } finally { restore.reverse().forEach((r) => r()); }
});

/* ── the words and the wiring ── */

test('the words staff read are the same everywhere, plain, and carry no id; the page scripts were not edited', () => {
  assert.equal(rules.rebookWords({ directOn: true }), REBOOK_ON); assert.equal(rules.rebookWords({ directOn: false }), REBOOK_OFF);
  const w = rules.cancelledItemWords({ lead: four().app, paid: { paid: 'app', paidCents: null }, reason: 'x', directOn: true });
  assert.match(w.why, /The client paid online \(amount: see Square\)\./, 'no amount on record: said so');
  assert.equal(rules.cancelledItemWords({ lead: { bookingStatus: 'Cancelled' }, reasonKnown: true }).sinceMs, 0);
  assert.equal(rules.cancelledItemWords({ lead: { ...four().app, squareConsultTxnId: 'free-config' }, paid: { paid: 'app', paidCents: 0 }, reason: 'x' }).why.includes('paid'), false, 'a free booking: no money words');
  // nothing about "credits" anywhere in the new words
  for (const f of ['src/services/consultAutoCancelRules.js', 'src/routes/phase2.js']) assert.ok(!/\bcredits?\b/i.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split('\n').filter((l) => /cancel/i.test(l)).join('\n')));
  // the embedded page scripts are as on origin/main: none of them names the status
  for (const f of ['adminLeads.js', 'leadsTableFilters.js', 'listSpecs.js', 'listFilters.js', 'directConsultUi.js', 'leadsPlanListUi.js']) {
    assert.ok(!/Consultation cancelled|'Cancelled'/.test(fs.readFileSync(path.join(__dirname, '../src/routes', f), 'utf8')), `${f} was not edited for this`);
  }
});
