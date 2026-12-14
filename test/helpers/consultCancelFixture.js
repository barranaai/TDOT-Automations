'use strict';

/**
 * Leads in every state that exists TODAY (no "Cancelled" among them), and one function that works out what the
 * app says about them: statuses, tabs, reports, lists, the export, Needs attention and who the reminders email.
 *
 * Used twice (automatic cancel of consultations that are not ready, 2026-12-14):
 *  - test/consultAutoCancelOff.test.js compares compute() of THIS tree with test/fixtures/consultAutoCancelBase.json,
 *    which was made once from the untouched origin/main cbbe11b — the proof that nothing changed for today's leads;
 *  - the builder's render check runs the same compute() on both trees (it takes the tree's root folder).
 *
 * Nothing here reaches a live service: the Lead Board copy, the notes copy, the Booked-leads read, the lead read,
 * the email send and the Monday write are all replaced for the length of the call, and put back after it.
 */

const path = require('path');

const NOW = Date.parse('2026-12-18T17:00:00Z');   // Friday 12:00 in Toronto
const TODAY = '2026-12-18';

const opt = (o = {}) => JSON.stringify({ durationMin: 30, feeCents: 30000, consultant: 'Shafoli', paidCents: 33900, ...o });
const base = (id, name, over = {}) => ({
  id: String(id), name, fullName: name, createdAt: '2026-12-01T15:00:00Z', email: `lead${id}@example.com`, hasEmail: true,
  sourceChannel: 'Website', leadToken: `tok${id}`, bookingStatus: '', outcome: '', outcomeChangedAt: '', ...over,
});
const appBooked = (id, name, slot, over = {}) => base(id, name, {
  bookingStatus: 'Booked', bookedSlot: slot, assignedConsultant: 'Shafoli', squareConsultTxnId: `pay_${id}`, squareBookingId: `bk_${id}`,
  consultOption: opt(), meetingType: 'Virtual', meetingLink: `https://teams.example/join/${id}`, zoomMeetingId: `evt_${id}`,
  consultAgreementSent: '2026-12-15', consultCountersign: JSON.stringify({ clientEnvelopeId: `env_${id}` }), conversionStatus: 'Booked',
  bookingInvite: 'Sent', inviteSentAt: '2026-12-10', ...over,
});

/** The leads. A new array of new objects on every call. */
function leads() {
  return [
    base(1, 'Blank Status'),
    base(2, 'Not Yet Invited', { bookingStatus: 'Not Yet' }),
    base(3, 'Invite Sent', { bookingStatus: 'Not Yet', bookingInvite: 'Sent', inviteSentAt: '2026-12-16' }),
    base(4, 'Invite Failed', { bookingInvite: 'Failed' }),
    base(5, 'Hold Live', { bookingStatus: 'Slot Held', slotHeldUntil: '2026-12-18T17:10:00Z', bookedSlot: '2026-12-22 10:00', assignedConsultant: 'Shermin' }),
    base(6, 'Hold Expired', { bookingStatus: 'Slot Held', slotHeldUntil: '2026-12-17T17:10:00Z', bookedSlot: '2026-12-22 11:00', assignedConsultant: 'Shermin' }),
    base(7, 'Abandoned Booking', { bookingStatus: 'Abandoned', bookedSlot: '2026-12-22 12:00' }),
    base(8, 'Paid No Time', { squareConsultTxnId: 'pay_8', consultOption: opt() }),
    // booked on the booking page — the three reminder windows (24 hours, 1 hour, the form chase) and one far ahead
    appBooked(10, 'App Booked Tomorrow Noon', '2026-12-19 12:00'),
    appBooked(11, 'App Booked In One Hour', '2026-12-18 13:00', { preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-16' }),
    appBooked(12, 'App Booked Tomorrow Morning', '2026-12-19 08:00', { meetingType: 'In-person', meetingLink: '', zoomMeetingId: '' }),
    appBooked(13, 'App Booked Next Week', '2026-12-23 14:00', { preConsultSubmitted: 'Yes' }),
    appBooked(14, 'App Booked Last Week', '2026-12-10 14:00', { consultationHeld: '2026-12-10', preConsultSubmitted: 'Yes', consultAgreementSigned: '2026-12-09' }),
    // booked by hand in Monday (the status never set), recorded by staff, a free one, and a direct consultation
    base(20, 'Booked By Hand', { bookedSlot: '2026-12-21 10:00', assignedConsultant: 'Shermin' }),
    base(21, 'Staff Recorded', { bookingStatus: 'Booked', bookedSlot: '2026-12-21 15:00', assignedConsultant: 'Shermin', meetingType: 'In-person',
      consultOption: opt({ consultant: 'Shermin', bookedByStaff: true, paidCents: undefined }),
      consultPayment: JSON.stringify({ kind: 'cash', amountCents: 33900, on: '2026-12-16', by: 'Melanie', verified: true, package: 'send', at: '2026-12-16T15:00:00Z' }),
      consultAgreementSent: '2026-12-16' }),
    base(22, 'Fee Waived', { bookingStatus: 'Booked', bookedSlot: '2026-12-22 15:00', assignedConsultant: 'Shafoli', meetingType: 'Phone Call',
      consultPayment: JSON.stringify({ kind: 'waived', note: 'returning family, waived by management', on: '2026-12-16', by: 'Melanie', verified: true, package: 'skip', at: '2026-12-16T15:00:00Z' }) }),
    base(23, 'Direct Consultation', { bookingStatus: 'Booked', bookedSlot: '2026-12-19 12:00', assignedConsultant: 'Shafoli', directConsult: 'New',
      consultOption: opt({ directConsult: { kind: 'New', inSquare: true, package: false, by: 'Melanie' } }) }),
    base(24, 'Direct Not In Square', { bookingStatus: 'Booked', bookedSlot: '2026-12-19 12:00', assignedConsultant: 'Shermin', directConsult: 'New',
      consultOption: opt({ consultant: 'Shermin', directConsult: { kind: 'New', inSquare: false, package: true, by: 'Melanie' } }) }),
    base(25, 'Test Client Booked', { bookingStatus: 'Booked', bookedSlot: '2026-12-22 09:00', squareConsultTxnId: 'pay_25', consultOption: opt() }),
    // outcomes
    appBooked(30, 'Outcome Retain', '2026-12-11 10:00', { consultationHeld: '2026-12-11', outcome: 'Retain', outcomeChangedAt: '2026-12-11T16:00:00Z', consultAgreementSigned: '2026-12-10', preConsultSubmitted: 'Yes' }),
    appBooked(31, 'Outcome Follow Up', '2026-12-11 11:00', { consultationHeld: '2026-12-11', outcome: 'Follow-Up', outcomeChangedAt: '2026-12-11T17:00:00Z', followUpDate: '2026-12-20', consultAgreementSigned: '2026-12-10', preConsultSubmitted: 'Yes' }),
    appBooked(32, 'Outcome Newsletter', '2026-12-11 12:00', { consultationHeld: '2026-12-11', outcome: 'Newsletter', outcomeChangedAt: '2026-12-11T18:00:00Z' }),
    appBooked(33, 'Outcome Not Wanted', '2026-12-11 13:00', { consultationHeld: '2026-12-11', outcome: 'Not Wanted', outcomeChangedAt: '2026-12-11T19:00:00Z' }),
    appBooked(35, 'Outcome Follow Up No Date', '2026-12-09 13:00', { consultationHeld: '2026-12-09', outcome: 'Follow-Up', outcomeChangedAt: '2026-12-09T19:00:00Z' }),
    base(34, 'Webinar Lead', { webinar: 'Yes', webinarAt: '2026-12-12T15:00:00Z' }),
    // retainers and retained
    appBooked(40, 'Retainer Sent', '2026-12-08 10:00', { consultationHeld: '2026-12-08', outcome: 'Retain', outcomeChangedAt: '2026-12-08T16:00:00Z', retainerSent: '2026-12-09', retainerFee: '2500' }),
    appBooked(41, 'Retainer Signed', '2026-12-08 11:00', { consultationHeld: '2026-12-08', outcome: 'Retain', outcomeChangedAt: '2026-12-08T17:00:00Z', retainerSent: '2026-12-09', retainerSigned: '2026-12-10', retainerFee: '2500' }),
    appBooked(42, 'Retained Client', '2026-12-05 10:00', { consultationHeld: '2026-12-05', outcome: 'Retain', outcomeChangedAt: '2026-12-05T16:00:00Z', retainerSent: '2026-12-06', retainerSigned: '2026-12-07', retainerPaid: '2026-12-08', conversionStatus: 'Retained', clientMasterItemId: '9001', retainerFee: '3000' }),
    base(43, 'Walk In Client', { directClient: 'Yes', sourceChannel: 'Walk-in', retainerSent: '2026-12-15', retainerFee: '1800' }),
  ];
}

class FrozenDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}

/**
 * What the app at `root` says about the leads. Every value is plain JSON.
 * @param {string} root  the tree's root folder (this repo, or a copy of another commit)
 */
async function compute(root) {
  const req = (p) => require(path.join(root, p));
  const LS = req('src/services/leadStatusService');
  const kpi = req('src/services/kpiService');
  const portal = req('src/services/consultantPortalService');
  const BR = req('src/services/bookingRemindersService');
  const NA = req('src/services/needsAttentionService');
  const snap = req('src/services/leadSnapshot');
  const leadExport = req('src/services/leadExport');
  const leadService = req('src/services/leadService');
  const consultation = req('src/services/consultationService');
  const mail = req('src/services/microsoftMailService');
  const mondayApi = req('src/services/mondayApi');
  const { consultReady } = req('src/utils/consultReady');
  const C = req('src/data/newLeadsBoard.json').columns;

  const RealDate = global.Date;
  const undo = [];
  const stub = (obj, key, fn) => { const orig = obj[key]; obj[key] = fn; undo.push(() => { obj[key] = orig; }); };
  const quiet = ['log', 'warn'].map((k) => { const orig = console[k]; console[k] = () => {}; return () => { console[k] = orig; }; });
  const out = {};
  try {
    global.Date = FrozenDate;
    const all = leads();

    out.perLead = all.map((l) => ({
      id: l.id, name: l.name,
      status: LS.leadStatus(l, undefined, NOW),
      phase: LS.leadPhase(l, undefined, NOW),
      bookedByHand: LS.bookedByHand(l),
      bookingKind: kpi.bookingKind(l, NOW),
      completed: portal.completedConsultation(l, TODAY),
      progress: BR.progressReason(l, NOW),
      kind: portal.classifyLead(l),
      ready: consultReady(l),
      hasBookedTime: consultation.hasBookedTime(l),
    }));
    out.kpis = kpi.computeKpis(leads(), '', { now: NOW });
    out.kpisMonth = kpi.computeKpis(leads(), '2026-12', { now: NOW });
    out.upcoming = portal.upcomingConsultRows(leads(), TODAY);

    // the lists, the export and Needs attention — over a Lead Board copy that holds these leads
    snap._reset(); LS._reset(); portal.invalidateLeadsQueue();
    stub(snap.io, 'now', () => NOW);
    stub(snap.io, 'fetchLeads', async () => leads());
    stub(LS.io, 'fetchPage', async () => []);
    out.board = await portal.getConsultationsBoard({ now: new Date(NOW), withRetained: true, withCompleted: true });
    out.queue = await portal.getLeadsQueue();
    out.exportRows = await leadExport.buildRows(all.map((l) => l.id));
    out.attention = NA.detect({ cases: [], leads: leads(), now: NOW, followUpNeedsDate: true });

    // who the client reminders email (24 hours, 1 hour, the form chase)
    const sends = [], marks = [];
    const byId = new Map(all.map((l) => [l.id, l]));
    stub(leadService, 'readBookedLeadItems', async () => all.filter((l) => l.bookingStatus === 'Booked').map((l) => ({
      id: l.id, name: l.name,
      column_values: ['bookedSlot', 'preConsultSubmitted', 'consultPayment', 'consultOption', 'directConsult'].filter((k) => C[k]).map((k) => ({ id: C[k], text: l[k] || '' })),
      updates: [],
    })));
    stub(leadService, 'getLead', async (id) => ({ ...byId.get(String(id)) }));
    stub(mail, 'sendEmail', async (m) => { sends.push({ to: m.to, subject: m.subject, kind: m.tag && m.tag.kind, replyTo: m.replyTo }); });
    stub(mondayApi, 'query', async (q, v) => { marks.push({ item: String(v && v.itemId), body: String(v && v.body) }); return { create_update: { id: '1' } }; });
    await consultation.send24hReminders();
    await consultation.send1hReminders();
    await consultation.sendPreConsultReminders();
    out.reminders = { sends, marks };
  } finally {
    global.Date = RealDate;
    undo.reverse().forEach((f) => f());
    quiet.forEach((f) => f());
    try { snap._reset(); LS._reset(); portal.invalidateLeadsQueue(); } catch (_) { /* nothing to clear */ }
  }
  return JSON.parse(JSON.stringify(out));
}

module.exports = { NOW, TODAY, leads, compute };
