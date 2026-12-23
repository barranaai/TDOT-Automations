/**
 * caseCockpitService — single-case aggregator for the staff admin cockpit.
 *
 * The staff cockpit (/admin/case/:caseRef) shows everything about ONE case on
 * one screen, so staff run a file without opening Monday. This service is the
 * read seam: it orchestrates the existing single-client read functions (which
 * each serve a specific flow today) into one unified snapshot.
 *
 * Pure glue — no new Monday schema, no writes. Each sub-read is wrapped so one
 * slow/failed source (e.g. OneDrive hiccup) degrades that section to empty
 * rather than failing the whole page.
 *
 *   getCaseOverview(caseRef) → {
 *     caseRef, itemId, clientName, caseType, caseSubType,
 *     clientEmail, manager, paymentStatus, caseStage, health, slaRisk,
 *     deadline, qReadinessPct, docReadinessPct, portalLink, folderLink,
 *     accessToken,
 *     family:        [{ role, name, memberKey, flags }],
 *     questionnaire: { members:[{ key, type, badge, label, status, hasData, hasAdditionalData, completionPct, submittedAt }],
 *                      submitted, total, unavailable, mondayDone, notApplicable, embedsAllMembers },
 *     documents:     { counts:{ total, received, reviewed, rework, missing },
 *                      byCategory:[{ category, items:[...] }], rework:[...] },
 *     sponsor:       sponsorOnboardingService.describe() — the inviter / sponsor
 *                    card ({ available:false } when it could not be read),
 *   }
 */

'use strict';

const mondayApi          = require('./mondayApi');
const htmlQ              = require('./htmlQuestionnaireService');
const documentFormSvc    = require('./documentFormService');
const compositionAdapter = require('./compositionAdapter');
const { clientMasterBoardId } = require('../../config/monday');
const { torontoWallClock } = require('../utils/torontoTime');

// Client Master columns this aggregator reads. IDs verified against the live
// readers in chasingLoopService / dashboardService / config (single source).
const CM = {
  caseRef:        'text_mm142s49',
  clientEmail:    'text_mm0xw6bp',
  caseStage:      'color_mm0x8faa',
  paymentStatus:  'color_mm0x9fnn',
  qReadiness:     'numeric_mm0x9dea',
  docReadiness:   'numeric_mm0x5g9x',   // % staff-Reviewed (a status rarely set)
  docUploaded:    'numeric_mm2njqk1',   // % the client has uploaded — the progress number
  caseHealth:     'color_mm0xf5ry',
  slaRiskBand:    'color_mm0xszmm',
  caseManager:    'multiple_person_mm0xhmgk',
  hardDeadline:   'date_mm0x5pqd',
  deadlineType:   'color_mm6w7cdd',   // the client's deadline (2026-11-05): Deadline / Imaginary
  actualDeadline: 'date_mm33sj6t',
  internalDeadline: 'date_mm3t66pa',  // the promised submission date
  portalLink:     'link_mm2vta5',
  folderLink:     'link_mm47dng8',
  automationLock: 'color_mm0x3x1x',   // the document reminders' gate (block 2): Yes = no reminder from here
  manualOverride: 'color_mm0x975e',   // the same gate (plan §3b condition 4): Yes = no reminder from here
  escalationLastNotified: 'date_mm1gqbd',   // the escalation engine's last rule-match stamp (any rule, not only a client email) — a preview warning on the buttons, never a block
  qCompletionStatus: 'color_mm0x9s08',      // questionnaire status — Done = submitted; the reminders' fallback when the manifest has no stamps (the portal's rule). Read only.
};
// Document reminders (block 2): the case's newest notes ride on the same Client
// Master read — the "Sent:" line is read from them, never a second expensive read.
// 100 is Monday's maximum for updates on an item read (review 2026-11-07: 50 lost
// an older reminder on a busy case); the card says its facts come from the
// recent notes, since a case can hold more.
const CM_NOTES_LIMIT = 100;

function clampPct(raw) {
  if (raw === '' || raw == null) return 0;
  const n = Number(raw);
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Link columns return "text - url" mashed in .text; the URL lives in .value JSON. */
function linkUrl(colValue) {
  try {
    const parsed = JSON.parse(colValue || 'null');
    return (parsed && parsed.url) ? parsed.url : '';
  } catch {
    return '';
  }
}

const caseAccess = require('./caseAccessService');

async function readClientMaster(itemId) {
  // Fetch our columns PLUS every people column (for the access check), deduped.
  // … and the Client ID copy once that column is made (build step 5) — the readable ID only.
  const cidCol = require('./clientIdDisplay').columns().cm;
  const fetchIds = [...new Set([...Object.values(CM), ...caseAccess.PEOPLE_COLUMNS, ...(cidCol ? [cidCol] : [])])];
  const ids = fetchIds.map((c) => `"${c}"`).join(', ');
  const data = await mondayApi.query(
    `query($itemId: ID!) {
       items(ids: [$itemId], limit: 1) {
         group { id title }
         column_values(ids: [${ids}]) { id text value }
         updates(limit: ${CM_NOTES_LIMIT}) { id created_at text_body body }
       }
     }`,
    { itemId: String(itemId) }
  );
  const item = data?.items?.[0] || {};
  const cols = item.column_values || [];
  const by = {};
  for (const c of cols) by[c.id] = c;
  const txt = (id) => (by[id]?.text || '').trim();
  const valueByColId = {};
  for (const c of cols) valueByColId[c.id] = c.value;

  return {
    clientEmail:     txt(CM.clientEmail),
    caseStage:       txt(CM.caseStage) || 'Not Started',
    paymentStatus:   txt(CM.paymentStatus) || 'Unpaid',
    qReadinessPct:   clampPct(txt(CM.qReadiness)),
    docReadinessPct: clampPct(txt(CM.docUploaded)),
    docReviewedPct:  clampPct(txt(CM.docReadiness)),
    health:          txt(CM.caseHealth) || '—',
    slaRisk:         txt(CM.slaRiskBand) || '—',
    manager:         txt(CM.caseManager) || 'Unassigned',
    deadline:        txt(CM.hardDeadline) || '',
    clientDeadline:  require('./deadlineService').describe({ ok: true, type: txt(CM.deadlineType), actualDeadline: txt(CM.actualDeadline), promisedSubmissionDate: txt(CM.internalDeadline) }),
    // the same answer as stored (the reminders fill {Deadline} / {PromisedDate} from it)
    clientDeadlineRaw: require('./deadlineService').fromLead({ deadlineType: txt(CM.deadlineType), actualDeadline: txt(CM.actualDeadline), promisedSubmissionDate: txt(CM.internalDeadline) }),
    portalLink:      linkUrl(by[CM.portalLink]?.value) || txt(CM.portalLink),
    folderLink:      linkUrl(by[CM.folderLink]?.value) || txt(CM.folderLink),
    assignees:       caseAccess.assigneesFromColumnValues(valueByColId), // { personIds, teamIds }
    // the people cells as read ({ [colId]: { text, value } }) — the case page's "Team on this case" box (getCaseOverview { team: true })
    peopleCells:     Object.fromEntries(caseAccess.PEOPLE_COLUMNS.map((c) => [c, { text: by[c]?.text || '', value: by[c]?.value ?? null }])),
    group:           { id: (item.group && item.group.id) || '', title: (item.group && item.group.title) || '' },
    automationLock:  txt(CM.automationLock),
    manualOverride:  txt(CM.manualOverride),
    escalationLastNotified: txt(CM.escalationLastNotified).slice(0, 10),
    qDone:           txt(CM.qCompletionStatus) === 'Done',
    clientId:        cidCol ? require('./clientIdDisplay').shownId(txt(cidCol)) : '',   // '' = no ID (or not made yet)
    notes:           require('./docReminderService').rawNotes(item.updates),   // newest CM_NOTES_LIMIT, for the reminders record
  };
}

function summariseDocuments(items) {
  const na = require('./documentNotApplicable');
  const counts = { total: items.length, received: 0, reviewed: 0, rework: 0, missing: 0, na: 0, optionalOpen: 0 };
  const rework = [];
  const catMap = new Map();
  const memMap = new Map(); // applicantType (member) → (category → items[])

  for (const it of items) {
    const s = it.status || 'Missing';
    if (it.optional === true && s === 'Missing') counts.optionalOpen++;   // optional, not sent: not asked of the client (cut 2)
    if (s === 'Received')             counts.received++;
    else if (s === 'Reviewed')        counts.reviewed++;
    else if (s === 'Rework Required') { counts.rework++; rework.push(it); }
    else if (s === 'Not Applicable')  counts.na++;
    else                              counts.missing++;

    const cat = it.category || 'Other';
    const member = it.applicantType || 'Principal Applicant';
    const memberLabel = it.applicantLabel || member;         // what pages SHOW (a Super Visa's "Second parent")
    // id + notes + upload date power the Documents tab's INLINE actions
    // (mark reviewed / request rework) — not just the read-only summary.
    const row = {
      id:            it.id,
      name:          it.name,
      status:        s,
      applicantType: member,
      applicantLabel: memberLabel,
      lastUpload:    it.lastUpload || '',
      reviewNotes:   it.reviewNotes || '',
      // the reason split server-side: the cockpit script may carry no backslash
      optional:      it.optional === true,   // "Optional" tag (cut 2)
      naReason:      na.reasonOnly(it.naReason),
      naBy:          na.reasonBy(it.naReason),
    };
    if (!catMap.has(cat)) catMap.set(cat, []);
    catMap.get(cat).push(row);

    if (!memMap.has(member)) memMap.set(member, { label: memberLabel, cats: new Map() });
    const cm = memMap.get(member).cats;
    if (!cm.has(cat)) cm.set(cat, []);
    cm.get(cat).push(row);
  }

  const byCategory = [...catMap.entries()].map(([category, list]) => ({ category, items: list }));
  // Per-member view (applicantType → category → items), Principal Applicant first,
  // then spouse/children alphabetically — mirrors the standalone /d review page so
  // a consultant sees each member's documents grouped together inside the cockpit.
  const memberRank = (m) => (/principal applicant/i.test(m) ? 0 : 1);
  const byMember = [...memMap.entries()]
    .sort((a, b) => memberRank(a[0]) - memberRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([member, cm]) => ({ member: cm.label, applicantType: member, categories: [...cm.cats.entries()].map(([category, list]) => ({ category, items: list })) }));
  return { counts, byCategory, byMember, rework: rework.map((r) => ({ name: r.name, applicantType: r.applicantType, applicantLabel: r.applicantLabel || r.applicantType })),
    notApplicableEnabled: na.isReady() };
}

// ─── Lead link + derived timeline ────────────────────────────────────────────
//
// The case's LEAD record (pre-handoff pipeline) carries the consultation
// meeting artifacts and the retainer/milestone payment state. The link is
// one-directional (the lead stores clientMasterItemId), so we reverse-resolve.

/** The lead fields the cockpit tabs consume (null when no lead is linked). */
function pickLeadFields(lead) {
  if (!lead) return null;
  return {
    leadId:              lead.id,
    createdAt:           lead.createdAt || '',
    bookedSlot:          lead.bookedSlot || '',
    meetingType:         lead.meetingType || '',
    meetingLink:         lead.meetingLink || '',
    recordingLink:       lead.recordingLink || '',
    transcriptLink:      lead.transcriptLink || '',
    preConsultPdf:       lead.preConsultPdf || '',
    consultationHeld:    lead.consultationHeld || '',
    consultAgreementSent:   lead.consultAgreementSent || '',
    consultAgreementSigned: lead.consultAgreementSigned || '',
    inviteSentAt:        lead.inviteSentAt || '',
    assignedConsultant:  (lead.assignedConsultant || '').trim(),
    retainerFee:         lead.retainerFee || '',
    retainerSent:        lead.retainerSent || '',
    retainerSigned:      lead.retainerSigned || '',
    retainerPaid:        lead.retainerPaid || '',
    consultPaid:         Boolean((lead.squareConsultTxnId || '').trim()),
  };
}

/**
 * PURE: derive a chronological case timeline from the timestamps the system
 * already records — no new capture infrastructure. Events sort ascending;
 * dates are the raw stored strings (ISO or YYYY-MM-DD), display-truncated
 * client-side.
 *
 * @param {{ lead?: object|null, milestones?: Array, qMembers?: Array, docItems?: Array }} src
 * @returns {Array<{ date, title, detail, kind }>}
 */
function buildTimeline({ lead, milestones = [], qMembers = [], docItems = [] } = {}) {
  const ev = [];
  // Instants (the lead's arrival, a questionnaire submit) become Toronto wall-clock,
  // like every other date here, so the timeline shows Toronto time and sorts right.
  const push = (date, title, detail, kind) => {
    const d = torontoWallClock(date);
    if (d) ev.push({ date: d, title, detail: detail || '', kind });
  };
  const L = lead || {};

  push(L.createdAt,            'Inquiry received',            'Intake form submitted', 'lead');
  push(L.inviteSentAt,         'Booking invite sent',         '', 'lead');
  push(L.bookedSlot,           'Consultation scheduled',      L.meetingType ? `${L.meetingType} meeting` : '', 'meeting');
  push(L.consultationHeld,     'Consultation held',           L.assignedConsultant ? `with ${L.assignedConsultant}` : '', 'meeting');
  push(L.consultAgreementSent,   'Consultation agreement sent',   '', 'doc');
  push(L.consultAgreementSigned, 'Consultation agreement signed', '', 'doc');
  push(L.retainerSent,         'Retainer agreement sent',     '', 'retainer');
  push(L.retainerSigned,       'Retainer signed — case opened', '', 'retainer');
  push(L.retainerPaid,         'First retainer payment recorded', '', 'payment');

  for (const m of milestones) {
    const label = m.label || `Milestone ${Number(m.index) + 1}`;
    push(m.requestedAt, `e-Transfer requested — ${label}`, m.reference ? `ref ${m.reference}` : '', 'payment');
    // Part-payments on file (the one that settled the milestone is the "Paid" event below;
    // a row Square marked paid over part-payments has none — every entry shows).
    const parts = Array.isArray(m.payments) ? m.payments : [];
    const settlingAt = (m.settlingIndex != null) ? Number(m.settlingIndex) : (m.status === 'paid' ? parts.length - 1 : -1);
    parts.forEach((x, n) => {
      if (n === settlingAt) return;
      push(x.paidAt, `Part-payment — ${label}`, `$${(Math.round(x.amountCents || 0) / 100).toFixed(2)}${x.reference ? ` · ref ${x.reference}` : ''}`, 'payment');
    });
    push(m.paidAt,      `Paid — ${label}`,                 m.reference ? `ref ${m.reference}` : '', 'payment');
  }
  for (const q of qMembers) {
    push(q.submittedAt, `Questionnaire submitted — ${q.label || q.key || 'member'}`, '', 'questionnaire');
  }
  for (const doc of docItems) {
    push(doc.lastUpload, `Document received — ${doc.name}`, doc.applicantType || '', 'doc');
  }

  // Normalise "YYYY-MM-DD HH:mm" vs ISO 'T' separators so same-day events
  // sort by time regardless of stored format. Date-ONLY events (no time
  // component) sort at END of day — "by the end of that day this had
  // happened" — so e.g. "Consultation held" (a date column) never renders
  // before that same day's 15:00 scheduled slot. Ties keep insertion order
  // (Array.prototype.sort is stable), which follows the journey sequence.
  const sortKey = (d) => (/[T ]/.test(d) ? d.replace(' ', 'T') : d + 'T23:59');
  ev.sort((a, b) => sortKey(a.date).localeCompare(sortKey(b.date)));
  return ev;
}

/**
 * Best-effort lead link + payment state for a case. The lead is the
 * pre-handoff record (it stores clientMasterItemId, so we reverse-resolve);
 * legacy cases may have none. Shared by the staff cockpit AND the client
 * portal so both read the same shapes.
 *
 * @param {string} itemId  Client Master item id
 * @param {string} caseRef for log context only
 * @returns {Promise<{ lead: object|null, payments: object|null }>}
 */
async function getLeadExtras(itemId, caseRef) {
  let lead = null;
  try {
    lead = await require('./leadService').findByColumnValue('clientMasterItemId', String(itemId));
  } catch (e) {
    console.warn(`[Cockpit] lead lookup failed for ${caseRef}: ${e.message}`);
  }

  let payments = null;
  if (lead) {
    try {
      const rp = await require('./consultantPortalService').getRetainerPlan(lead.id);
      payments = {
        retainerFee:     rp.retainerFee || '',
        feeSet:          !!rp.feeSet,
        planSaved:       !!rp.saved,
        etransferEmail:  require('./milestonePaymentService').ETRANSFER_EMAIL,
        milestones:      rp.milestonePayments || [],
        currentCaseStage: rp.currentCaseStage || '',
        // Pay-with-agreement (switch PAYMENT_REQUEST_AT_SEND): whether the client has signed — the portal's first
        // payment reads "pay now or after you sign" before signing. Off = the object is exactly as before.
        ...(require('./payAtSend').enabled() ? { signed: !!String(lead.retainerSigned || '').trim() } : {}),
      };
    } catch (e) {
      console.warn(`[Cockpit] payments read failed for ${caseRef}: ${e.message}`);
    }
  }
  return { lead, payments };
}

/**
 * The part of the case read the reminder pop-up needs (the gate, the email, the card's
 * facts) — and the first half of getCaseOverview, so the two can never drift apart.
 *
 * The reads that do not wait for each other run together (2026-11-07, the pop-up took
 * ~10 s per ask): the checklist summary needs only the case ref, so it starts at once,
 * beside the case lookup; after the lookup the Client Master row (with its notes) and
 * the questionnaire (the member list, then the member files) run side by side. The SAME
 * reads as before, only no longer one after the other.
 *
 * `afterLookup(validated)` (optional) is called once the case is found, so the full
 * overview can start its own extra reads (the lead) at the same moment.
 *
 * Besides the overview fields it hands back the raw inputs the reminders reuse inside the
 * same request (never a second read): docItems / docsUnavailable (the checklist rows) and
 * notes / notesLimit (the newest CM_NOTES_LIMIT notes) — plus the Client Master row, the
 * member list and the member statuses for getCaseOverview (the _ fields). getReminderFacts strips those back off.
 */
async function readReminderCore(caseRef, { afterLookup } = {}) {
  // _unavailable: the Reminders card says "could not be read", never "no rows" (review 2026-11-07)
  const docP = documentFormSvc.getCaseSummary(caseRef).catch((e) => { console.warn(`[Cockpit] doc read failed for ${caseRef}: ${e.message}`); return { items: [], _unavailable: true }; });
  const validated = await htmlQ.validateAccessForStaff(caseRef); // throws if case not found
  const { itemId, clientName, caseType, caseSubType, accessToken, formFiles } = validated;
  if (afterLookup) afterLookup(validated);
  let qUnavailable = false;   // set by the questionnaire reads below

  // Questionnaire member statuses (needs the member list + form files).
  // qUnavailable: the member list or a member file could not be read — the
  // reminders then leave the questionnaire out (never a nudge on a blip — the
  // portal's qUnavailable rule); the page still shows the degraded statuses.
  const membersP = htmlQ.loadMembers({ clientName, caseRef }).catch((e) => { console.warn(`[Cockpit] members read failed for ${caseRef}: ${e.message}`); qUnavailable = true; return []; });
  const qP = membersP.then(async (members) => {
    try {
      return await htmlQ.getMemberStatuses({ clientName, caseRef, members, formFiles });
    } catch (e) {
      console.warn(`[Cockpit] q-status read failed for ${caseRef}: ${e.message}`);
      qUnavailable = true;
      return members.map((m) => ({ ...m, status: m.submittedAt ? 'Submitted' : 'Not Started', hasData: false, hasAdditionalData: false, completionPct: 0 }));
    }
  });
  // Fan out the independent reads; degrade each section to empty on failure.
  const [cm, docSummary, members, qMembers] = await Promise.all([
    readClientMaster(itemId).catch((e) => { console.warn(`[Cockpit] CM read failed for ${caseRef}: ${e.message}`); return { _unavailable: true }; }),
    docP, membersP, qP,
  ]);

  const questionnaire = {
    members:   require('../utils/familyRoleLabels').decorateMembers(caseType, qMembers, caseSubType).map((m) => ({ key: m.key, type: m.type, badge: m.badge || '', label: m.label, status: m.status, hasData: !!m.hasData, hasAdditionalData: !!m.hasAdditionalData, completionPct: Number(m.completionPct) || 0, submittedAt: torontoWallClock(m.submittedAt) })),
    submitted: qMembers.filter((m) => m.status === 'Submitted').length,
    total:     qMembers.length,
    unavailable: qUnavailable,                          // the reminders' "could not be read" (an empty list is unknown too)
    mondayDone:  cm._unavailable ? false : cm.qDone === true,   // the board's questionnaire status reads Done
    notApplicable: !formFiles,                          // no questionnaire form for this case type: the reminders never chase one (review round 1 of Gauri's texts [0])
    embedsAllMembers: require('../../config/questionnaireFormMap').formEmbedsMembers(caseType, caseSubType),   // spousal F10: one form for everyone — the principal's submission is the questionnaire [1]
  };

  const unavailable = cm._unavailable === true;
  return {
    caseRef,
    itemId,
    clientName,
    caseType:    caseType || '—',
    caseSubType: caseSubType || null,
    accessToken,
    cmUnavailable:   unavailable,
    clientEmail:     cm.clientEmail || '',
    assignees:       cm.assignees || { personIds: [], teamIds: [] }, // for per-user access control
    group:           cm.group || { id: '', title: '' },
    automationLock:  unavailable ? '' : (cm.automationLock || ''),
    manualOverride:  unavailable ? '' : (cm.manualOverride || ''),
    caseStage:       unavailable ? '' : (cm.caseStage || 'Not Started'),
    paymentStatus:   unavailable ? '' : (cm.paymentStatus || 'Unpaid'),
    clientDeadlineRaw: cm.clientDeadlineRaw || { type: '', actualDeadline: '', promisedSubmissionDate: '' },
    escalationLastNotified: unavailable ? '' : (cm.escalationLastNotified || ''),
    questionnaire,
    // the raw inputs (reused inside the same request, never sent to the page)
    docItems:        docSummary.items || [],
    docsUnavailable: docSummary._unavailable === true,
    notes:           cm.notes || [],
    notesLimit:      CM_NOTES_LIMIT,
    _cm: cm, _members: members, _qMembers: qMembers, _rawCaseType: caseType, _rawCaseSubType: caseSubType,
    _sharedCaseRef: Number(validated.sharedCaseRef) || 1,   // rows carrying this case number (2026-HC-001)
  };
}

/** The fields readReminderCore adds for its callers only — never part of an answer. */
const CORE_ONLY = ['_cm', '_members', '_qMembers', '_rawCaseType', '_rawCaseSubType', '_sharedCaseRef'];

/**
 * The reminder pop-up's case read (preview and the email view): the gate facts, the email
 * fields, the questionnaire, and the raw checklist rows + newest notes — without the
 * family, lead, payments, sponsor and timeline reads the pop-up never uses (those were
 * six Monday/OneDrive reads in a row, ~40% of each ask). The same values as the same
 * fields of getCaseOverview (a test holds them equal). The SEND keeps getCaseOverview.
 */
async function getReminderFacts(caseRef) {
  const core = await readReminderCore(caseRef);
  for (const k of CORE_ONLY) delete core[k];
  return core;
}

/**
 * Aggregate one case into a single overview snapshot for the staff cockpit.
 * @param {string} caseRef
 * @param {{ team?: boolean }} [opts]  team: also hand back `teamCells` — the case's people cells as read
 *   ({ [colId]: { text, value } }, null when the row could not be read) for the case page's "Team on this
 *   case" box (the /admin/case-data route turns them into `team` and drops them). Off = the keys as before.
 * @returns {Promise<object>} the unified snapshot (throws only if the case itself can't be resolved)
 */
async function getCaseOverview(caseRef, opts = {}) {
  // the family board read needs only the case ref: it runs beside everything else
  const compositionP = compositionAdapter.readForCase(caseRef).catch((e) => { console.warn(`[Cockpit] family read failed for ${caseRef}: ${e.message}`); return { members: [] }; });
  // ── Lead link → meetings, payments, timeline (all best-effort) ────────────
  // The lead is the pre-handoff record; legacy cases may have none, and each
  // section degrades to null/empty rather than failing the page. It needs only
  // the Client Master id, so it starts as soon as the case is found.
  let leadP = null;
  const core = await readReminderCore(caseRef, { afterLookup: (v) => { leadP = getLeadExtras(v.itemId, caseRef); } });
  const { itemId, clientName, accessToken, questionnaire, group, automationLock, manualOverride, caseStage, paymentStatus, clientDeadlineRaw } = core;
  const cm = core._cm, members = core._members, qMembers = core._qMembers;
  const caseType = core._rawCaseType, caseSubType = core._rawCaseSubType;
  const docSummary = { items: core.docItems, _unavailable: core.docsUnavailable };
  // The person's other cases (build step 5): from the Client Master Client ID copy, beside the reads below.
  const otherCasesP = otherCasesOfClient(cm._unavailable ? '' : cm.clientId, itemId);
  const composition = await compositionP;

  const documents = summariseDocuments(docSummary.items || []);
  // No checklist and no questionnaire in the app for this case type: documents go through a OneDrive folder link
  // staff send by hand, so the page shows "not tracked" instead of 0 % (H & C, Faran 2026-12-24)
  const docsOutsideApp = require('../../config/caseTypes').isDocsOutsideApp(caseType);

  const { lead, payments } = await leadP;

  // ── Sponsor / inviter (best-effort) ───────────────────────────────────────
  // Who the in-Canada partner is, whether their portal email went out, and
  // whether the button may send. Reads the claiming leads + the OneDrive
  // marker; any failure degrades to { available:false } (card hidden).
  const sponsor = await require('./sponsorOnboardingService').describe({
    itemId, caseRef, clientName, caseType, caseSubType,
    clientEmail:   cm._unavailable ? null : cm.clientEmail,
    cmUnavailable: cm._unavailable === true,
    caseStage:     cm._unavailable ? '' : (cm.caseStage || 'Not Started'),
    paymentStatus: cm._unavailable ? '' : (cm.paymentStatus || 'Unpaid'),
    composition, qMembers,
  }).catch((e) => { console.warn(`[Cockpit] sponsor read failed for ${caseRef}: ${e.message}`); return { available: false }; });

  const timeline = buildTimeline({
    lead,
    milestones: (payments && payments.milestones) || [],
    qMembers:   members || [],
    docItems:   docSummary.items || [],
  });

  // ── Document reminders (block 2): the card's facts from the reads above ───
  // The three buttons + the "Sent:" line; the record is the case's notes (read
  // with the Client Master columns). Hidden with its reason when the case has
  // no email / no access code / no checklist rows, or the CM read failed.
  const reminders = require('./docReminderService').describeForCase({
    overview: { cmUnavailable: cm._unavailable === true, clientEmail: cm.clientEmail || '', accessToken, group, automationLock, manualOverride, caseStage, paymentStatus, docsOutsideApp },
    items: docSummary.items || [],
    docsUnavailable: docSummary._unavailable === true,
    notes: cm.notes || [],
    notesLimit: CM_NOTES_LIMIT,   // the card says "Sent (recent notes)": the facts come from the newest 100, never a second read
    questionnaire,                // the buttons also work when only the questionnaire is unfinished (Gauri's texts, 2026-11-07)
  });

  const overview = {
    caseRef,
    itemId,
    clientName,
    caseType:    caseType || '—',
    caseSubType: caseSubType || null,
    // the member types the "Add family member" form may offer (the questionnaire's own list)
    familyAddTypes: require('../../config/questionnaireFormMap').resolveMemberTypes(caseType, caseSubType),
    accessToken,
    // more than 1 = other Client Master rows carry the same case number: the page warns (2026-HC-001, 12-24)
    sharedCaseRef:   core._sharedCaseRef || 1,
    // When the Client Master read transiently failed, do NOT present fabricated
    // 'Unpaid / Not Started' defaults as if authoritative — flag it so the
    // cockpit renders an explicit 'unavailable — reload' state for these pills.
    cmUnavailable:   cm._unavailable === true,
    clientEmail:     cm.clientEmail || '',
    manager:         cm.manager || 'Unassigned',
    assignees:       core.assignees, // for per-user access control
    paymentStatus,
    caseStage,
    health:          cm.health || '—',
    slaRisk:         cm.slaRisk || '—',
    deadline:        cm.deadline || '',
    clientDeadline:  cm._unavailable ? '' : (cm.clientDeadline || 'Not set'),   // the client's own deadline (block 1) — the case page pill (review 2026-11-06: it was read but never passed on)
    clientDeadlineRaw,          // { type, actualDeadline, promisedSubmissionDate } as stored (the reminders' merge fields)
    group,                      // the board group ({ id, title }) — a reminder goes only from a live case group
    automationLock,             // 'Yes' = the reminders refuse (the ladder's own gate)
    manualOverride,             // 'Yes' = the reminders refuse (plan §3b condition 4)
    escalationLastNotified: core.escalationLastNotified,   // the escalation engine's rule-match stamp — a preview warning on the buttons only
    reminders,                  // the Reminders card: { available, reason, message, canSend, blocked, sent, auto, failures }
    // Questionnaire % from the SAVED ANSWERS when they could be read (the
    // Monday number used to be written only at Submit); Monday is the fallback.
    qReadinessPct:   htmlQ.deriveQuestionnaireProgress({ members: qMembers, mondayPct: cm.qReadinessPct || 0 }).pct,
    // Document progress = client uploads; the rarely-set staff-Reviewed % is
    // its own field so the cockpit can show both honestly.
    docReadinessPct: cm.docReadinessPct || 0,
    docReviewedPct:  cm.docReviewedPct || 0,
    portalLink:      cm.portalLink || '',
    folderLink:      cm.folderLink || '',
    docsOutsideApp,             // true = documents/questionnaire handled outside the app (H & C, Faran 2026-12-24)
    family: (composition.members || []).map((m) => ({
      role:      m.role,
      name:      m.name || '',
      memberKey: m.memberKey || '',
      flags:     Object.keys(m.flags || {}),
    })),
    questionnaire,
    documents,
    lead: pickLeadFields(lead),
    payments,
    timeline,
    sponsor,
  };
  // The client's Client ID and their other cases (build step 5): { id: '' | 'CL-…', otherCases, otherCasesUnavailable, more }.
  // Only once the Client Master copy column is made: until then the overview has exactly the keys it had.
  const otherCases = await otherCasesP;
  if (require('./clientIdDisplay').columns().cm) overview.client = { id: cm._unavailable ? '' : (cm.clientId || ''), ...otherCases };
  if (opts && opts.team) overview.teamCells = cm._unavailable ? null : (cm.peopleCells || null);
  return overview;
}

const OTHER_CASES_LIMIT = 50;
/**
 * "Other cases of this client" (build step 5): every Client Master row carrying the SAME Client ID copy, this case
 * left out, each with where it stands (clientIdDisplay.caseStanding: a Cancelled or Lead-only row is never called
 * open — review #10). The TEST group is left out. One read by the copy column — no link read, never items(ids:).
 * No ID (or the column not made yet) = no read and an empty list. A failed read = otherCasesUnavailable (the box says
 * so), never "no other cases".
 * @returns {Promise<{ otherCases: Array<{ caseRef, caseType, caseStage, standing, kind }>, otherCasesUnavailable: boolean, more: boolean }>}
 */
async function otherCasesOfClient(clientId, itemId) {
  const D = require('./clientIdDisplay');
  const id = D.shownId(clientId), col = D.columns().cm;
  if (!id || !col) return { otherCases: [], otherCasesUnavailable: false, more: false };
  try {
    const data = await mondayApi.query(
      `query($b:ID!,$v:String!){ items_page_by_column_values(limit:${OTHER_CASES_LIMIT}, board_id:$b, columns:[{column_id:"${col}", column_values:[$v]}]){ items{ id group{ id title } column_values(ids:${JSON.stringify([CM.caseRef, 'dropdown_mm0xd1qn', CM.caseStage, col, ...caseAccess.PEOPLE_COLUMNS])}){ id text value } } } }`,
      { b: String(clientMasterBoardId), v: id });
    const items = (data && data.items_page_by_column_values && data.items_page_by_column_values.items) || [];
    const txt = (it, c) => String(((it.column_values || []).find((x) => x && x.id === c) || {}).text || '').trim();
    const rows = items
      .filter((it) => it && String(it.id) !== String(itemId))
      .filter((it) => D.shownId(txt(it, col)) === id)   // the exact ID only (the board's match is on the cell text)
      .map((it) => {
        const st = D.caseStanding({ group: it.group || {}, caseStage: txt(it, CM.caseStage) });
        const people = Object.fromEntries((it.column_values || []).filter((x) => x && caseAccess.PEOPLE_COLUMNS.includes(x.id)).map((x) => [x.id, x.value]));
        // `assignees` is for the route's visibility check only (otherCasesForViewer) — it never goes to a page
        return { caseRef: txt(it, CM.caseRef), caseType: txt(it, 'dropdown_mm0xd1qn'), caseStage: txt(it, CM.caseStage), standing: st.label, kind: st.kind, assignees: caseAccess.assigneesFromColumnValues(people) };
      })
      .filter((r) => r.kind !== 'test');
    const order = { open: 0, closed: 1, cancelled: 2, lead: 3 };
    rows.sort((a, b) => (order[a.kind] - order[b.kind]) || b.caseRef.localeCompare(a.caseRef));
    return { otherCases: rows, otherCasesUnavailable: false, more: items.length >= OTHER_CASES_LIMIT };
  } catch (e) {
    console.warn(`[Cockpit] other-cases read failed: ${e.message}`);
    return { otherCases: [], otherCasesUnavailable: true, more: false };
  }
}

/**
 * The "Other cases" list as THIS viewer may see it (review 2026-11-25): a Monday-signed-in staffer
 * who sees only the cases they are assigned to gets only those (as links); the rest are a count,
 * never a case number. Admins and "everyone sees every case" get them all. `assignees` is always
 * taken off. Changes `client` in place and returns it. PURE (apart from the policy setting).
 * @param {{ otherCases?: object[] }|undefined} client  overview.client
 * @param {object|null} viewer  resolveViewer()'s viewer; null = the admin key (/api)
 */
function otherCasesForViewer(client, viewer) {
  if (!client || !Array.isArray(client.otherCases)) return client;
  const everything = !viewer || viewer.isAdmin || caseAccess.caseVisibilityPolicy() === 'all';
  const shown = [];
  let hidden = 0;
  for (const c of client.otherCases) {
    const { assignees, ...row } = c || {};
    if (everything || caseAccess.viewerCanSee(assignees, viewer)) shown.push(row);
    else hidden++;
  }
  client.otherCases = shown;
  client.hiddenCases = hidden;
  return client;
}

module.exports = { otherCasesForViewer, getCaseOverview, getReminderFacts, readReminderCore, getLeadExtras, buildTimeline, summariseDocuments, pickLeadFields, readClientMaster, otherCasesOfClient, OTHER_CASES_LIMIT, _CM: CM };
