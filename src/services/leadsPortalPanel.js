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
 *   consent      the website-form consent column (Lead Board), Not Wanted list, Newsletter outcome, the Marketing consent
 *                column ({ status, known, channel, source, at, day }; Not asked when blank) and canChange (LEADS_MARKETING_EDIT)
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
    consent: {
      website: s(F.consentsAt), notWanted: row.home === 'not-wanted', newsletter: oc === 'Newsletter',
      // the Marketing consent column (group 3 items 2+3): status, channel, source, when — blank / unreadable = Not asked
      marketing: (() => { const M = require('./marketingConsent'); const m = M.parse(F.marketingConsent); return { status: m.status, known: m.known, channel: m.channel, source: m.source, at: m.at, day: m.day }; })(),
      canChange: require('./marketingConsent').editOn(),
    },
    currentStatus: s(l.currentStatus), statusExpiry: day(l.statusExpiry),
    asked: s(l.whatDoYouWant),
    // the consultation payment: its kind (the app's own words) and day — never the amount, reference, note or who
    payment: pay ? { kind: pay.kind, label: require('./consultPaymentService').KINDS[pay.kind] || '', day: pay.on } : null,
  };
}

/** An instant (ISO text or epoch ms) as ISO text; '' when it is not a time (0 = "when is unknown" → ''). */
function isoOf(v) {
  if (v == null || v === '' || v === 0) return '';
  const ms = typeof v === 'number' ? v : Date.parse(s(v));
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/**
 * Group 1b (owner 12-21 'approve all ★'): the closure, the qualification history, the invitation's stop state and the
 * activity timeline — all from what the panel already holds (the board copy row, its Lead plan cell, the notes copy's
 * invite facts and last remark). PURE. 0 Monday calls. The Lead plan keeps the LATEST of each decision (f u r n h c ro q),
 * so the history is those stamps, newest first — the page says so; notes join the timeline only after "Load notes".
 * Never a contact detail, a token, a folder id, an account id, a booking link, an amount or a payment reference.
 *   closure   { reason (its words), day, by, text } from the closure on record (leadPlanRules.closedInfo) — null when none
 *   qualHist  [{ k, at, by, v, why }]  k: assessed | urgency | readiness | review | qualified | closed | reopened
 *   invStop   '' | 'booked' | 'outcome' | 'closed' | 'expired' — why the booking reminders stopped (only with an invite)
 *   trail     [{ k, at, by, v, why, auto }] newest first; `at` is ISO text or a 'YYYY-MM-DD' day
 *   caseLink  the case page of a lead that is a client (its Emails tab lists the emails) — '' when none / not known
 */
function moreOf({ l, plan, inv, rm, row, pay, closedNow }) {
  const rules = require('./leadPlanRules');
  const P = plan || {};
  const st = (part) => (part && (s(part.at) || s(part.by)) ? { at: isoOf(part.at) || s(part.at), by: s(part.by) } : null);
  const hist = [];
  const add = (k, part, v, why) => { const x = st(part); if (x && x.at) hist.push({ k, at: x.at, by: x.by, v: s(v), why: s(why) }); };
  add('assessed', P.f);
  const w = (map, k) => (k && map[k]) || s(k);   // the Lead plan's own words (the category stays a code: the page has its words)
  add('urgency', P.u, P.u && w(rules.URGENCY, P.u.val));
  add('readiness', P.r, P.r && w(rules.READINESS, P.r.val));
  add('review', P.h, P.h && w(rules.URGENCY, P.h.to));
  add('qualified', P.q, P.q && P.q.cat, P.q && P.q.why);
  add('closed', P.c, P.c && w(rules.REASONS, P.c.reason));
  add('reopened', P.ro);
  const byNewest = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);
  hist.sort(byNewest);
  const ci = plan ? rules.closedInfo(plan) : null;
  const closure = ci && closedNow ? { reason: ci.words || ci.reason, day: tDay(ci.at), by: ci.by, text: ci.text } : null;
  let invStop = '';
  if (inv && inv.invite) {
    const oc = require('../../config/outcomes').canonicalOutcome(l.outcome) || s(l.outcome);
    if (s(l.bookingStatus) === 'Booked') invStop = 'booked';
    else if (oc || s(l.webinar) === 'Yes') invStop = 'outcome';
    else if (closedNow) invStop = 'closed';
    else if (inv.expired) invStop = 'expired';
  }
  const trail = hist.map((h) => ({ ...h, auto: false }));
  const ev = (k, at, extra) => { if (at) trail.push({ k, at, by: '', v: '', why: '', auto: true, ...(extra || {}) }); };
  ev('created', isoOf(l.createdAt) || day(row.createdAt));
  if (inv) {
    ev('invite', inv.invite ? isoOf(inv.invite.at) : '');
    for (const n of [1, 2, 3]) ev('r' + n, inv.reminders && inv.reminders[n] ? isoOf(inv.reminders[n].at) : '');
    ev('expired', inv.expired ? isoOf(inv.expired.at) : '');
  }
  if (s(l.webinar) === 'Yes') ev('webinar', isoOf(l.webinarAt), { auto: false });
  ev('slot', day(l.bookedSlot));
  ev('held', day(l.consultationHeld), { auto: false });
  ev('retainerSent', day(l.retainerSent));
  ev('retainerSigned', day(l.retainerSigned));
  if (pay && pay.day) ev('payment', day(pay.day), { v: pay.label || '', auto: false });
  if (rm && (rm.at || rm.label)) ev('remark', isoOf(rm.at), { by: s(rm.by), v: s(rm.label), why: s(rm.text), auto: false });
  trail.sort(byNewest);
  return { closure, qualHist: hist, invStop, trail, caseLink: caseLink(l.clientMasterItemId) };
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
  // Group 1b: closure, qualification history, the reminders' stop, the activity timeline, the case link — same copy, 0 calls.
  if (out.demo) {
    try { Object.assign(out.demo, moreOf({ l, plan, inv, rm, row, pay: out.demo.payment, closedNow: out.closed })); }
    catch (err) { console.warn(`[LeadsPortal] panel history for lead ${row.id}: ${err.message}`); }
  }
  if (signedIn) {
    out.contact = {
      fullName: s(l.fullName || row.name), email: s(c.email), phone: s(c.phone), sourceChannel: s(l.sourceChannel),
      caseTypeInterest: s(l.caseTypeInterest), referredBy: s(l.referredBy),
      // Preferred contact (a hint, not consent): only when the copy read that column (null = not known — no box shown).
      preferredContact: l[FACTS] ? s(l[FACTS].preferredContact) : null,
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

module.exports = { panelRead, panelOf, demoOf, moreOf, webinarSentOf, notesRead, journeyOf, typeOf, matchLines };
