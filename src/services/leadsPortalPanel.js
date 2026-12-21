'use strict';

/**
 * The side panel of the new Leads page (LEADS_NEW_LOOK, build step 2; decisions 39-44). READ side.
 * Opening a panel costs 0 Monday calls: it is drawn from the in-memory Lead Board copy (leadSnapshot.copyForJobs) and
 * the list answer's own row (leadsPortalData). It never calls getLeadDetail (that one reads OneDrive and Square).
 * "Load notes" is its own address: ONE Monday call (updatesService.getUpdatesForItem), only when pressed.
 *
 * What never leaves here: the Case Access Token, the OneDrive Folder Id, the Client Account Id. Email and phone only in
 * `contact`, and only for a person signed in with Monday (the caller passes signedIn).
 */

const s = (v) => String(v == null ? '' : v).trim();
const day = (v) => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(s(v)); return m ? m[1] : ''; };

/** The Toronto day of an instant ('' when none). */
function tDay(v) {
  if (v == null || v === '') return '';
  const ms = typeof v === 'number' ? v : Date.parse(s(v));
  if (!Number.isFinite(ms) || ms <= 0) return day(v);
  return require('../utils/torontoTime').torontoDay(new Date(ms).toISOString());
}

/** The five steps (received, invited, booked, consulted, retained) from what really happened. PURE. */
function journeyOf(l, inv) {
  const kpiOutcome = ['Retain', 'Follow-Up', 'Newsletter'].includes(require('../../config/outcomes').canonicalOutcome(l.outcome));
  const booked = s(l.bookingStatus) === 'Booked' || require('./leadStatusService').bookedByHand(l);
  const consulted = !!s(l.consultationHeld) || kpiOutcome;
  const retained = !!s(l.retainerSigned) || !!s(l.clientMasterItemId) || /retained/i.test(s(l.conversionStatus));
  return [
    { key: 'received', done: true, day: tDay(l.createdAt) },
    { key: 'invited', done: !!(inv && inv.invite) || s(l.bookingInvite) === 'Sent', day: day(l.inviteSentAt) },
    { key: 'booked', done: booked || consulted || retained, day: day(l.bookedSlot) },
    { key: 'consulted', done: consulted || retained, day: day(l.consultationHeld) },
    { key: 'retained', done: retained, day: day(l.retainerSigned) },
  ];
}

/** The type of a matching record (approved words: Lead, Booked consultation, Consultation, Retainer in progress, Case). */
function typeOf(l) {
  const C = require('../utils/classifyLead');
  const kind = C.classifyLead(l);
  if (kind === 'gone') return 'case';
  if (kind === 'retainer') return 'retainer';
  if (kind === 'consultation') return s(l.bookingStatus) === 'Booked' && !s(l.consultationHeld) && !s(l.outcome) ? 'booked' : 'consult';
  return 'lead';
}

/** The case page link of a Client Master item from the Cases copy in memory (0 calls); '' when not known. */
function caseLink(cmId) {
  if (!s(cmId)) return '';
  try {
    const c = require('./dashboardService').peekCachedItems({ anyAge: true });
    const it = c && (c.items || []).find((x) => x && String(x.id) === s(cmId));
    return it && s(it.caseRef) ? '/admin/case/' + encodeURIComponent(s(it.caseRef)) : '';
  } catch (_) { return ''; }
}

/** The "Possible matches" lines (decisions 43, 44): never the other record's email or phone; never "same person". */
function matchLines(all, rec, isTest) {
  const M = require('./leadsPortalMatches');
  const { CONTACT } = require('./leadSnapshot');
  const idx = M.buildIndex(all.map((x) => ({ id: x.id, email: (x[CONTACT] || {}).email, phone: (x[CONTACT] || {}).phone, test: isTest(x) })));
  const byId = new Map(all.map((x) => [String(x.id), x]));
  const lines = M.matchesFor(idx, rec).map((m) => {
    const o = byId.get(String(m.id)) || {};
    const type = typeOf(o);
    let link = '/admin/lead/' + encodeURIComponent(m.id), caseMissing = false;
    if (type === 'booked' || type === 'consult' || type === 'retainer') link = '/admin/consultation/' + encodeURIComponent(m.id);
    if (type === 'case') { const c = caseLink(o.clientMasterItemId); if (c && /^\/admin\//.test(c)) link = c; else caseMissing = true; }
    return { id: String(m.id), name: s(o.fullName || o.name), type, by: m.by.length > 1 ? 'both' : m.by[0], link, caseMissing, created: s(o.createdAt) };
  });
  return lines.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0)).map(({ created, ...x }) => x);   // eslint-disable-line no-unused-vars
}

/**
 * The demo's side-panel sections, read only (exact-demo plan step 4; owner 12-21 'approve all ★'): what the app already
 * knows, in the demo's places. PURE apart from the rules modules. 0 Monday calls. Never a contact detail (those stay in
 * `contact`), a token, a folder id or a client account id; the consultation payment is its kind and day only (no amount,
 * reference, note or staff name).
 *   steps        the demo's five journey steps: enquiry, assessment (= the first Lead plan save), consultation, follow-up
 *                (an Outcome), retainer (signed, else sent)
 *   firstAction  the first Lead plan save { at, ms } (ms = after arrival) or null
 *   suggestion   choice 7A+B: the rules' urgency from Priority ('urgent' | 'standard' | ''), the priority reasons, the AI's
 *                view only when it disagrees; pick = the one category the urgency alone fixes ('urgent-unclear') or ''
 *   webinar      { since } = the Toronto day the Outcome Webinar was set (never the sent day: that needs the notes)
 *   consent      the website-form consent column (Lead Board), Not Wanted list, Newsletter outcome
 */
function demoOf({ row, lead, plan, facts, place }) {
  const l = lead || {}, F = facts || {};
  const rules = require('./leadPlanRules');
  const outcomes = require('../../config/outcomes');
  const LS = require('./leadStatusService');
  const fAt = plan && plan.f && s(plan.f.at);
  const created = Date.parse(s(l.createdAt || row.createdAt));
  const fMs = fAt ? Date.parse(fAt) : NaN;
  const oc = outcomes.canonicalOutcome(l.outcome) || s(l.outcome);
  const booked = s(l.bookingStatus) === 'Booked' || LS.bookedByHand(l);
  const held = s(l.consultationHeld);
  const urg = plan ? rules.prefillUrgency(l, plan) : rules.prefillUrgency(l, {});
  const sugg = urg === 'urgent' || urg === 'standard' ? urg : '';
  const pay = require('./consultPaymentService').parseConsultPayment(l);
  const insideCanada = s(place && place.insideCanada);
  return {
    preferred: s(F.preferredContact),
    inCanada: insideCanada === 'Yes' ? 'yes' : insideCanada === 'No' ? 'no' : '',
    steps: [
      { key: 'enquiry', done: true, source: s(row.source), day: tDay(l.createdAt || row.createdAt) },
      { key: 'assessment', done: !!fAt, cat: fAt ? s(row.home) : '', day: fAt ? tDay(fAt) : '' },
      { key: 'consultation', done: !!held, state: held ? 'held' : booked ? 'booked' : 'none', day: held ? day(held) : day(l.bookedSlot) },
      { key: 'followup', done: !!oc, outcome: oc },
      { key: 'retainer', done: !!s(l.retainerSigned), state: s(l.retainerSigned) ? 'signed' : s(l.retainerSent) ? 'sent' : '', day: day(l.retainerSigned) || day(l.retainerSent) },
    ],
    firstAction: fAt && Number.isFinite(fMs) ? { at: fAt, day: tDay(fAt), ms: Number.isFinite(created) ? Math.max(0, fMs - created) : null } : null,
    suggestion: {
      urgency: sugg, label: sugg ? rules.URGENCY[sugg] : '', priority: s(l.priority), reasons: s(F.priorityReasons),
      ai: s(F.aiDisagrees) === 'Yes' ? s(F.aiTierOpinion) : '',
      pick: sugg === 'urgent' ? 'urgent-unclear' : '',
    },
    webinar: s(l.webinar) === 'Yes' ? { since: tDay(l.webinarAt) } : null,
    consent: { website: s(F.consentsAt), notWanted: row.home === 'not-wanted', newsletter: oc === 'Newsletter' },
    currentStatus: s(l.currentStatus), statusExpiry: day(l.statusExpiry),
    asked: s(l.whatDoYouWant),
    // the consultation payment: its kind (the app's own words) and day — never the amount, reference, note or who
    payment: pay ? { kind: pay.kind, label: require('./consultPaymentService').KINDS[pay.kind] || '', day: pay.on } : null,
  };
}

/** "Webinar sent <day>": the newest Webinar email note among the notes just loaded ('' = none among them — never "not sent"). */
function webinarSentOf(notes) {
  const re = require('./webinarEmailService').SENT_RE;
  let best = '';
  for (const n of notes || []) { const m = re.exec(String((n && n.body) || '')); if (m && m[1] > best) best = m[1]; }
  return best;
}

/**
 * The panel answer for one lead. row = the list answer's row (leadsPortalData.rowsOf copy), lead = the board copy row.
 * @returns {object}
 */
function panelOf({ row, lead, all, signedIn, isTest, now }) {
  const l = lead || {};
  const rules = require('./leadPlanRules');
  const LS = require('./leadStatusService');
  const { CONTACT, PLACE, FACTS } = require('./leadSnapshot');
  const parsed = rules.parse(l.leadPlan);
  const plan = parsed.ok ? parsed.plan : null;
  const act = LS.activityFor(row.id);
  let inv = null;
  try { inv = LS.inviteFacts(l, act, now); } catch (_) { inv = null; }
  const rm = act && act.remark;
  const q = plan && plan.q;
  const c = l[CONTACT] || {};
  const place = l[PLACE] || {};
  const eff = plan ? rules.effectiveUrgency(l, plan) : null;
  const rdy = plan && plan.r ? plan.r.val : null;
  const hasCase = !!s(l.clientMasterItemId);
  const out = {
    id: String(row.id), name: row.name, home: row.home, phase: row.phase, status: row.status, createdDay: row.createdDay,
    planRev: row.planRev, owner: row.owner || '', closed: row.home === 'closed', open: row.home !== 'closed' && row.home !== 'not-wanted',
    heldBy: row.heldBy, heldWhy: row.heldWhy || [], test: !!row.test, matchN: row.matchN || 0, nr24c: !!row.nr24c,
    followUpDay: row.followUpDay || '', overdue: !!row.overdue,
    journey: journeyOf(l, inv),
    facts: { service: row.service || '', source: row.source || '', referredBy: row.referredBy || '', priority: row.priority || '', country: s(place.country) },
    plan: {
      ok: !!plan, next: row.nextStep || '', due: row.due || '', urgency: eff || '', readiness: rdy || '',
      reason: q ? { cat: s(q.cat), why: s(q.why), by: s(q.by), at: s(q.at) } : null,
      nextChoices: plan ? rules.allowedNext(eff, rdy).filter((k) => k !== 'close') : [],
    },
    invites: inv ? {
      invite: inv.invite ? tDay(inv.invite.at) || '?' : '',
      r1: inv.reminders[1] ? tDay(inv.reminders[1].at) : '', r2: inv.reminders[2] ? tDay(inv.reminders[2].at) : '',
      r3: inv.reminders[3] ? tDay(inv.reminders[3].at) : '', expired: inv.expired ? tDay(inv.expired.at) || '?' : '',
    } : null,
    booking: {
      status: s(l.bookingStatus), slot: s(l.bookedSlot), type: s(l.meetingType), consultant: s(l.assignedConsultant),
      outcome: require('../../config/outcomes').canonicalOutcome(l.outcome) || s(l.outcome) || (s(l.webinar) === 'Yes' ? 'Webinar' : ''),
      followUp: day(l.followUpDate),
    },
    dates: {
      created: tDay(l.createdAt), invite: day(l.inviteSentAt), slot: day(l.bookedSlot), held: day(l.consultationHeld),
      retainerSent: day(l.retainerSent), retainerSigned: day(l.retainerSigned), deadline: day(l.deadlineDate),
    },
    lastRemark: rm ? { label: s(rm.label), by: s(rm.by), at: rm.at || null, text: s(rm.text) } : null,
    matches: matchLines(all, { id: row.id, email: c.email, phone: c.phone, test: !!row.test }, isTest),
    contact: null,
  };
  // The demo's read-only sections (exact-demo step 4): from the same copy, 0 calls.
  try { out.demo = demoOf({ row, lead: l, plan, facts: l[FACTS], place }); } catch (err) { console.warn(`[LeadsPortal] panel sections for lead ${row.id}: ${err.message}`); out.demo = null; }
  if (signedIn) {
    out.contact = {
      fullName: s(l.fullName || row.name), email: s(c.email), phone: s(c.phone), sourceChannel: s(l.sourceChannel),
      caseTypeInterest: s(l.caseTypeInterest), referredBy: s(l.referredBy),
      locks: { fullName: hasCase, email: hasCase && !!s(c.email), phone: hasCase && !!s(c.phone) },
    };
  }
  return out;
}

/**
 * GET /panel/:id. 0 Monday calls (the copy and the list answer already in memory; when there is no copy yet, the list's
 * own fill is awaited once — the same read the list's next load makes).
 * @returns {Promise<{ok:true, lead:object, options:object}|{ok:false, code:'gone'}>}
 */
async function panelRead(id, { signedIn } = {}) {
  const data = require('./leadsPortalData');
  const snap = require('./leadSnapshot');
  const body = await data.listAnswer();
  const row = (body.leads || []).find((r) => String(r.id) === String(id));
  if (!row) return { ok: false, code: 'gone' };
  const copy = snap.copyForJobs();
  const all = (copy && copy.leads) || [];
  const lead = all.find((l) => String(l.id) === String(id)) || {};
  const isTest = require('./leadsGlanceService').isTestLead;
  const P = require('../../config/portalStaff');
  return {
    ok: true,
    asOf: body.at || null,
    lead: panelOf({ row, lead, all, signedIn: !!signedIn, isTest, now: Date.now() }),
    options: {
      owners: P.staffRoster(),
      remarks: require('../../config/leadRemarks').REMARK_PRESETS.map((p) => ({ key: p.key, label: p.label })),
      sources: require('../../config/leadSources').LEAD_SOURCES.slice(),
      referral: (() => { const S = require('../../config/leadSources'); return { employee: S.EMPLOYEE_REFERRAL, clients: S.CLIENT_REFERRAL_SOURCES.slice(), employees: S.REFERRAL_EMPLOYEES.slice() }; })(),
    },
  };
}

/** "Load notes": ONE Monday call. Lines { at, by, body } (body cut to 2000 characters). */
async function notesRead(id) {
  const list = await require('./updatesService').getUpdatesForItem(id, { limit: 25, origin: 'lead' });
  return (list || []).map((u) => ({ at: u.at, by: u.by, body: String(u.body || '').slice(0, 2000) }));
}

module.exports = { panelRead, panelOf, demoOf, webinarSentOf, notesRead, journeyOf, typeOf, matchLines };
