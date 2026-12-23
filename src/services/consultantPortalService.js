/**
 * consultantPortalService — read aggregator for the consultant portal.
 *
 * The consultant works the consultation (lead) stage and should never open
 * Monday's frontend. This service gathers everything for that workflow from
 * Monday (New Leads board) + OneDrive (the pre-consult eligibility profile and
 * intake archive) into two reads:
 *
 *   getConsultationQueue()        → the consultant's list of booked consultations
 *   getConsultationDetail(leadId) → one consultation, fully assembled
 *
 * Pure read/glue — writes live in the route layer (Phase B) and go through
 * leadService.updateLead so Monday's existing webhook automations fire exactly
 * as they would for a manual board edit. Each OneDrive read degrades to null on
 * failure rather than breaking the page.
 */

'use strict';

const mondayApi   = require('./mondayApi');
const leadService = require('./leadService');
const oneDrive    = require('./oneDriveService');
const { leadBoardId } = require('../../config/monday');
const { validateMilestones } = require('./retainerPlanService');
const { buildRetainerPlan, overridesFromLead } = require('./retainerPlanBuilder');
const { ANNEXES } = require('../../config/annexCatalogue');
const { feeToCents, centsToMoney } = require('../utils/money');
const { torontoDay, torontoWallClock, stampDay } = require('../utils/torontoTime');
const { statusText } = require('../utils/mondayStatus');
const consultAgreementService = require('./consultAgreementService');

// Curated lifecycle Case Stages offered as milestone payment triggers. These are
// the payment-relevant progression stages on the Client Master "Case Stage"
// column (color_mm0x8faa), in lifecycle order. Side-states (Stuck, Cancelled,
// Ads posted, Task Done, Profile Created/Linked, Reconsideration) are excluded —
// they aren't points at which a fee milestone falls due.
const MILESTONE_TRIGGER_STAGES = [
  'Pre-Onboarding',
  'Retainer Confirmed',
  'Document Collection Started',
  'Internal Review',
  'Submission Preparation',
  'Submission Ready',
  'Application Submitted',
];
const CM_CASE_STAGE_COL = 'color_mm0x8faa';
const CM_CASE_REF_COL   = 'text_mm142s49';

/** Read a case's current Case Stage and case reference from the Client Master
 *  board, in one query. Best-effort: both '' when the lead isn't linked to a
 *  case yet, or on any error (this read must never break the detail page). */
async function readCaseCells(clientMasterItemId) {
  const none = { caseStage: '', caseRef: '' };
  if (!clientMasterItemId) return none;
  try {
    const d = await mondayApi.query(
      `query($i:[ID!]){ items(ids:$i){ column_values(ids:["${CM_CASE_STAGE_COL}","${CM_CASE_REF_COL}"]){ id text } } }`,
      { i: [String(clientMasterItemId)] });
    const cols = (d && d.items && d.items[0] && d.items[0].column_values) || [];
    // Monday returns the cells in board order, so each is picked by id.
    const text = (id) => { const c = cols.find((x) => x && x.id === id); return (c && c.text) || ''; };
    return { caseStage: text(CM_CASE_STAGE_COL), caseRef: text(CM_CASE_REF_COL) };
  } catch (err) {
    console.warn(`[Portal] readCaseCells(${clientMasterItemId}) failed: ${err.message}`);
    return none;
  }
}

/** The retainer-plan payload the portal panel hydrates from — built from a lead
 *  we already hold (so the detail page and the /retainer-plan endpoint share it
 *  instead of each doing its own getLead). `extra.currentCaseStage` is the live
 *  Case Stage (when the lead is already a case) so the panel can flag the
 *  milestone whose trigger that stage has reached as due; `extra.caseRef` is
 *  the case reference, so the Mark-paid dialog can name WHICH client. */
function buildRetainerPlanResponse(lead, extra = {}) {
  return {
    caseRef:         extra.caseRef || '',
    plan:            buildRetainerPlan(lead, overridesFromLead(lead)),
    saved:           !!lead.selectedTemplate,
    feeSet:          feeToCents(lead.retainerFee) != null,
    retainerFee:     lead.retainerFee || '',
    annexOptions:    ANNEXES.map((a) => ({ code: a.code, label: a.label, group: a.group })),
    templateOptions: ['pa', 'pa-inviter', 'employer'],
    familyMembers:   resolveFamilyMembers(lead),
    familyMemberTypes: FAMILY_MEMBER_TYPES,
    milestoneTriggerStages: MILESTONE_TRIGGER_STAGES,
    currentCaseStage: extra.currentCaseStage || '',
    milestonePayments: require('./milestonePaymentService').milestoneStates(lead, extra.currentCaseStage || '', MILESTONE_TRIGGER_STAGES),
  };
}

const C = require('../data/newLeadsBoard.json').columns;

/**
 * List booked consultations for the queue, soonest first.
 * @returns {Promise<Array<{ id, name, bookedSlot, tier, service, preConsultSubmitted, outcome, hasMeeting }>>}
 */
async function getConsultationQueue() {
  const ids = [C.bookedSlot, C.tier, C.serviceRequired, C.confirmedCaseType, C.preConsultSubmitted, C.outcome, C.meetingLink,
    C.assignedConsultant, C.meetingType, C.retainerFee, C.retainerSent, C.retainerSigned, C.retainerPaid, C.followUpDate, C.leadOwner]
    .map((c) => `"${c}"`).join(', ');
  // bookingStatus='Booked' is permanent (never reset at handoff), so this
  // population grows forever — paginate with the cursor or rows beyond the
  // first page silently vanish from BOTH tabs (excluded from Leads by the
  // partition, dropped from Consultations by truncation).
  const rawItems = [];
  const first = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(limit: 200, board_id: $boardId, columns: [{ column_id: $colId, column_values: [$val] }]) {
         cursor
         items { id name column_values(ids: [${ids}]) { id text value } }
       }
     }`,
    { boardId: String(leadBoardId), colId: C.bookingStatus, val: 'Booked' }
  );
  rawItems.push(...(first?.items_page_by_column_values?.items || []));
  let cursor = first?.items_page_by_column_values?.cursor || null;
  let guard = 0;
  while (cursor && ++guard <= 50) { // 50 × 200 = 10k booked leads — far beyond plausible
    const next = await mondayApi.query(
      `query($cursor: String!) {
         next_items_page(limit: 200, cursor: $cursor) {
           cursor
           items { id name column_values(ids: [${ids}]) { id text value } }
         }
       }`,
      { cursor }
    );
    rawItems.push(...(next?.next_items_page?.items || []));
    cursor = next?.next_items_page?.cursor || null;
  }
  if (cursor) console.warn('[Portal] getConsultationQueue hit the pagination guard with pages remaining — list is PARTIAL.');
  const items = rawItems.map((it) => {
    // Status cells: an EMPTY cell reads '' (not the label Monday shows on empty cells — utils/mondayStatus).
    const STATUS_IDS = new Set([C.tier, C.outcome, C.preConsultSubmitted]);
    const cv = {}; it.column_values.forEach((c) => { cv[c.id] = (STATUS_IDS.has(c.id) ? statusText(c) : (c.text || '')).trim(); });
    return {
      id:                 it.id,
      name:               it.name,
      bookedSlot:         cv[C.bookedSlot] || '',
      tier:               cv[C.tier] || '',
      service:            cv[C.confirmedCaseType] || cv[C.serviceRequired] || '',
      preConsultSubmitted: (cv[C.preConsultSubmitted] || '') === 'Yes',
      outcome:            cv[C.outcome] || '',
      hasMeeting:         Boolean((cv[C.meetingLink] || '').trim()),
      consultant:         cv[C.assignedConsultant] || '',
      meetingType:        cv[C.meetingType] || '',
      retainerFee:        cv[C.retainerFee] || '',
      // one derived status from the retainer date columns (most-advanced wins)
      retainerStatus:     cv[C.retainerPaid] ? 'Paid' : cv[C.retainerSigned] ? 'Signed' : cv[C.retainerSent] ? 'Sent' : (cv[C.outcome] === 'Retain' ? 'Retain' : ''),
      followUpDate:       cv[C.followUpDate] || '',
      leadOwner:          cv[C.leadOwner] || '',
    };
  });
  // MOST RECENT slot first (team feedback 2026-08-13 — staff had to scroll to
  // the bottom for this week's consultations); blanks last.
  items.sort((a, b) => (b.bookedSlot || '').localeCompare(a.bookedSlot || ''));
  return items;
}

/**
 * Best-effort read of a OneDrive JSON in the client's Intake folder — the case
 * folder once the case exists, else the pre-rename lead folder (point 12).
 */
async function readLeadJson(lead, filename) {
  const leadId = lead && lead.id;
  try {
    const buf = await require('../utils/clientFolderRefs')
      .readFirst(oneDrive, lead, { subfolder: 'Intake', filename });
    return buf ? JSON.parse(buf.toString('utf8')) : null;
  } catch (err) {
    console.warn(`[Consultant] ${filename} unavailable for lead ${leadId}: ${err.message}`);
    return null;
  }
}

/**
 * Assemble one consultation: lead columns + the pre-consult eligibility profile
 * + the intake archive.
 * @param {string} leadId
 * @returns {Promise<object>} throws only if the lead itself is not found
 */
async function getConsultationDetail(leadId, { actor } = {}) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }

  const [preConsult, intake, caseCells, blacklist] = await Promise.all([
    readLeadJson(lead, 'pre-consult-submission.json'),
    readLeadJson(lead, 'intake-submission.json'),
    readCaseCells(lead.clientMasterItemId),
    require('./blacklistService').check({ email: lead.email, phone: lead.phone }),   // point 5: the staff-only warning (never throws)
  ]);

  const statusEdit = require('./consultStatusEditService').enabled()
    ? { on: true, labels: await require('./consultStatusEditService').liveLabels() } : null;

  const answers = (preConsult && preConsult.answers) || {};
  const eligibility = (preConsult && preConsult.answers) ? {
    submitted:  true,
    submittedAt: preConsult.submittedAt || '',
    personal: {
      age:           answers.pc_age || '',
      inCanada:      answers.pc_inCanada || '',
      entryDate:     answers.pc_entryDate || '',
      entryVisa:     answers.pc_entryVisa || '',
      currentStatus: answers.pc_currentStatus || '',
      permitExpiry:  answers.pc_permitExpiry || '',
      marital:       answers.pc_marital || '',
      children:      answers.pc_hasChildren === 'Yes' ? (answers.pc_childrenCount || 'Yes') : (answers.pc_hasChildren || ''),
      relatives:     answers.pc_relatives === 'Yes' ? (answers.pc_relativeRel || 'Yes') : (answers.pc_relatives || ''),
    },
    highestEducation: answers.pc_highestEducation || '',
    education:  normaliseRows(answers.education),
    teer:       answers.pc_teer || '',
    employment: normaliseRows(answers.employment),
    employerRevenue: answers.pc_employerRevenue || '',
    language: {
      englishTest:  answers.pc_englishTest || '',
      englishType:  answers.pc_englishTestType || '',
      english:      [answers.pc_engListening, answers.pc_engReading, answers.pc_engWriting, answers.pc_engSpeaking],
      frenchTest:   answers.pc_frenchTest || '',
      french:       [answers.pc_frListening, answers.pc_frReading, answers.pc_frWriting, answers.pc_frSpeaking],
    },
    family: {
      hasSpouse:      answers.pc_hasSpouse || '',
      spouseConsider: answers.pc_spouseConsider || '',
      adultChild:     answers.pc_adultChild || '',
    },
    finalNote: answers.pc_finalNote || '',
  } : { submitted: false };

  const intakeFields = (intake && intake.fields) || {};

  return {
    leadId:    lead.id,
    recordingCode: require('../utils/recordingCode').recordingCode(lead.id),   // display only: the Otter recording title (2026-11-14) — the backup since 2026-11-26
    clientId: require('./clientIdDisplay').shownId(lead.clientId),   // the person's Client ID: what staff type in Otter when there is one (Faran 2026-11-26)
    name:      lead.fullName || lead.name,
    email:     lead.email || '',
    phone:     lead.phone || '',
    residentialAddress: lead.residentialAddress || '',   // editable on the page (prints on the agreement)
    country:   lead.country || '',
    tier:      lead.tier || '',
    priority:  lead.priority || '',
    priorityReasons: lead.priorityReasons || '',
    aiTalkingPoints:  lead.aiTalkingPoints || '',
    aiComplianceFlags: lead.aiComplianceFlags || '',

    // Booking / consultation state
    bookingStatus:   lead.bookingStatus || '',
    bookedSlot:      lead.bookedSlot || '',
    consultationHeld: lead.consultationHeld || '',
    preConsultSubmitted: (lead.preConsultSubmitted || '') === 'Yes',
    meetingLink:     lead.meetingLink || '',
    recordingLink:   lead.recordingLink || '',
    transcriptLink:  lead.transcriptLink || '',
    preConsultPdf:   lead.preConsultPdf || '',
    leadToken:       lead.leadToken || '',

    // Intake context
    serviceRequired:  lead.confirmedCaseType || lead.serviceRequired || '',
    situationDescription: lead.situationDescription || intakeFields.situationDescription || '',
    insideCanada:     lead.insideCanada || '',
    currentStatus:    lead.currentStatus || '',
    hasSpouse:        lead.hasSpouse || '',
    childrenCount:    lead.childrenCount || '',

    // Outcome / retainer state (what the consultant acts on)
    outcome:        lead.outcome || '',
    retainerFee:    lead.retainerFee || '',
    retainerSent:   lead.retainerSent || '',
    retainerSigned: lead.retainerSigned || '',
    retainerPaid:   lead.retainerPaid || '',
    // RCIC countersign over the client-signed retainer (mirrors consultAgreement.countersign)
    retainerCountersign: (() => {
      const rc = require('./retainerCountersignService').parseRetainerCountersign(lead);
      return { sentAt: rc.sentAt || '', signedAt: rc.signedAt || '' };
    })(),
    conversionStatus: lead.conversionStatus || '', // 'Retained' once signed AND paid — locks the send button
    clientMasterItemId: lead.clientMasterItemId || '',
    deadline:       deadlineView(lead),   // the client's deadline (2026-11-05): shown and edited on the record page
    onList:         listFor(lead),   // the record page's way back: the list the client is on right now (2026-11-05)
    caseDeleted:    String(lead.clientMasterItemId || '').trim() ? '' : String(lead.caseDeleted || '').trim(),   // its case was deleted, this record kept (point 8)
    // A direct-retainer client with a blank outcome: "Mark retainer signed" works without Retain (2026-12-08).
    directSignNoRetain: isDirectClient(lead) && directSignBlankOutcome(lead),
    // …and what that click will do for THIS client (paid → onboarding; not paid → the $X request), for the confirm.
    directSignPreview: (isDirectClient(lead) && directSignBlankOutcome(lead)) ? (() => { try { return directSignPreview(lead); } catch (_) { return ''; } })() : '',
    // Pay-with-agreement (P9): a walk-in may have paid at the desk — the Retain & send confirm says record it first.
    ...((require('./payAtSend').enabled() && isDirectClient(lead) && !String(lead.retainerPaid || '').trim())
      ? { payAtSendConfirm: require('./payAtSendTexts').CONFIRM_DESK_PAID } : {}),
    onListTab:      retainerTab(lead),   // …and on Retainers & follow-ups, the outcome tab the client is under (point 7)

    // KPI attribution (staff-entered on the detail page)
    followUpDate:      lead.followUpDate || '',
    followUpDateRequired: followUpDateRequired(),   // the switch FOLLOWUP_DATE_REQUIRED, told to the page (2026-11-23): Follow-Up asks for its date
    leadOwner:         lead.leadOwner || '',
    bookedBy:          lead.bookedBy || '',
    paymentReviewedBy: lead.paymentReviewedBy || '',
    // A direct consultation (step 2): { kind, bookedBy, inSquare, followUpOf, caseRef, by } — null for any other row.
    // canChangeTime is for the viewer (actor): the switch and the column decide whether Change time shows.
    direct:            require('./directConsultService').directView(lead, { actor: actor || null }),

    // The Not Wanted list (point 5): { checked, hit, matchedOn, entries[] } — a staff warning, never a block.
    blacklist,

    // "✎ Edit" on the Case status card (switch CONSULT_STATUS_EDIT): the Booking status choices the box may offer
    // (null = could not be read, the edit is refused). Off = no field at all, and no labels read.
    ...(statusEdit ? { statusEdit } : {}),

    // The consultation fee (point 4 part 2): paid 'app' = through the booking link;
    // a kind = recorded by staff (cash / e-transfer / invoice / other / waived); '' =
    // nothing yet. alsoRecorded: a staff record that an app payment then outranked.
    consultPayment: (() => {
      const cp = require('./consultPaymentService');
      const ps = cp.paidState(lead);
      return {
        paid: ps.paid, paidCents: ps.paidCents, on: ps.on, by: ps.by, verified: ps.verified,
        reference: ps.reference, note: ps.note, at: ps.at, feeCents: ps.feeCents,
        alsoRecorded: ps.paid === 'app' && ps.record ? cp.describe(ps.record) : '',
        onRecord: recordPackageView(lead, ps),
        // Money first (switch CONSULT_MONEY_FIRST): the record box asks for "The invoice has been paid". Beside
        // onRecord, not inside it — onRecord is empty while the package switch is off.
        moneyFirst: cp.moneyFirstEnabled(),
      };
    })(),

    // Initial Consultation agreement (consultant-sent). countersign = the RCIC's
    // signature over the client-signed copy: sentAt when the countersign envelope
    // went out, signedAt once fully signed (client + consultant).
    consultAgreement: (() => {
      const cs = consultAgreementService.parseCountersign(lead);
      return {
        sent:     lead.consultAgreementSent || '',
        signed:   lead.consultAgreementSigned || '',
        countersign: { sentAt: cs.sentAt || '', signedAt: cs.signedAt || '' },
        warnings: consultAgreementService.buildConsultAgreementData(lead).warnings,
        // point 08: the automatic package — WHY it is HELD: 'blank-address'
        // (entering the address releases it), 'slot-clash' or 'late-payment'
        // (a person decides; "Review & send").
        held:     cs.packageHeld || '',
        // a pending marker past the stale mark reads as interrupted (never "not sent — use Review & send")
        stalled:  cs.packageStalled || ((cs.packagePending && (Date.now() - Date.parse(cs.packagePending)) >= require('./consultationService').PACKAGE_STALE_MS) ? cs.packagePending : ''),
        emailedAt: cs.packageEmailedAt || '',
        expired:  cs.packageExpired || '',
        attempts: cs.packageAttempts || 0,
        // the server's own verdict (Review & send asks AGAIN on it — an envelope id alone counts)
        alreadySent: require('./consultationService').packageAlreadySent(lead),
        pending: !!(cs.packagePending && !cs.packageStalled && (Date.now() - Date.parse(cs.packagePending)) < require('./consultationService').PACKAGE_STALE_MS),
        heldBy: cs.packageHeldBy || '',
        recordOn: require('./consultationService').packageOnRecordEnabled(lead.id),
        skipped: (() => { const r = require('./consultPaymentService').parseConsultPayment(lead); return r && r.package === 'skip' ? (r.packageNote || 'chosen when the fee was recorded') : ''; })(),
        autoSend: require('./consultationService').consultPackageAutoSendEnabled(),
      };
    })(),

    // Assigned consultant. Routing (case type + CRS → Shafoli/Shermin) is the
    // default, but once a booking persists `assignedConsultant`, that stored name
    // is authoritative — the routing inputs can change afterward, so we show who
    // was actually assigned and flag for verification if live routing now differs.
    assignedConsultant: (() => {
      const routed = require('../../config/consultantRouting').routeConsultant(lead);
      const pinned = (lead.assignedConsultant || '').trim();
      if (!pinned) return routed;
      if (pinned === routed.name) return { ...routed, persisted: true };
      return { ...routed, name: pinned, persisted: true, needsVerify: true,
        reason: `Assigned at booking · live routing now suggests ${routed.name}` };
    })(),

    // Retainer plan — folded in so the detail page hydrates the panel without a
    // second getLead round-trip (built from the lead already in hand).
    retainerPlan: buildRetainerPlanResponse(lead, { currentCaseStage: caseCells.caseStage, caseRef: caseCells.caseRef }),

    eligibility,

    // The checklist line (switch CONSULT_CHECKLIST, 2026-12-06): sent ONLY when the switch is on — off, the answer is
    // exactly the old one. Its being there also tells the page to call the AI card "AI briefing". A slip while working
    // it out sends an empty one: the page then shows no line, and the record still loads.
    ...(require('../../config/features').consultChecklistMode() === 'on'
      ? { checklist: (() => { try { return consultChecklist(lead); } catch (_) { return {}; } })() }
      : {}),
    // Closing a lead (B-close, 2026-12-09): is this lead closed in the Lead plan (the closure in force)? Sent ONLY while
    // closing is on — the page then asks "send anyway?" before a booking invite. From the lead already read: 0 calls.
    ...(require('./leadPlanGate').closeOn()
      ? { leadClosed: require('./leadPlanRules').isClosedCell(lead, lead.leadPlan, true) }
      : {}),
  };
}

// ─── Leads (pre-booking pipeline) ─────────────────────────────────────────────
//
// The Consultations queue shows only bookingStatus='Booked' leads; the Leads
// tab shows the WHOLE Lead Board so staff see fresh intake submissions the
// moment they arrive, before any booking exists.

/** Human labels for the intake form's service-specific (F-block) answer keys. */
const FBLOCK_LABELS = {
  f1_hasProfile: 'Valid Express Entry profile?', f1_crsScore: 'CRS score', f1_hasIta: 'Received an ITA?',
  f1_itaDeadline: 'ITA deadline', f1_program: 'Inviting program / draw',
  f2_hasNomination: 'NOI / nomination / invitation?', f2_deadline: 'Deadline', f2_province: 'Province',
  f2_employerSupport: 'Employer support?',
  f3_permitType: 'Current work permit type', f3_expiry: 'Permit expiry', f3_prSubmitted: 'PR application / AOR?',
  f3_employerDocs: 'Employer documents?',
  f4_intake: 'Target intake', f4_admission: 'Admission received?', f4_need: 'Filing or document review',
  f4_deadline: 'School deadline',
  f5_location: 'Inside / outside Canada', f5_priorRefusal: 'Prior refusal?', f5_purpose: 'Purpose of travel / extension',
  f6_whoSponsors: 'Who is sponsoring whom', f6_sponsorStatus: 'Sponsor status', f6_applicantLocation: 'Applicant location',
  f6_concerns: 'Refusal / marriage-history concerns',
  f7_serviceNeeded: 'Service needed', f7_prDate: 'PR landing date', f7_insideCanada: 'Inside Canada?',
  f8_role: 'Employer or employee', f8_jobTitle: 'Job title', f8_supportType: 'Support type',
  f9_refusalType: 'Application refused', f9_refusalDate: 'Refusal date', f9_deadline: 'Deadline to respond',
  f10_need: 'Document / update needed', f10_deadline: 'Deadline',
};

/** Fallback: f2_someFieldName → "Some field name". */
function prettifyFieldKey(k) {
  const bare = String(k).replace(/^f\d+_/, '');
  const words = bare.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * PURE: intake archive fields (+ lead-column fallbacks) → labelled sections in
 * the intake form's own order, plus the urgency flags. Empty rows are dropped;
 * empty sections are omitted. Mirrors intakeFormService.buildDigest.
 *
 * @param {object} f    archive.fields (may be {})
 * @param {object} lead parsed lead columns (may be {})
 * @param {number} [now] epoch ms for the urgent-deadline window (switch LEADS_GLANCE on); now when left out
 * @returns {{ sections: Array<{title, rows: Array<{label, value}>}>, flags: string[] }}
 */
function buildIntakeSections(f, lead, now) {
  f = f || {}; lead = lead || {};
  // Archive answer first (the full submission), lead column as fallback.
  const A = (k, leadKey) => {
    const v = f[k];
    if (v != null && typeof v !== 'object' && String(v).trim()) return String(v).trim();
    const lv = lead[leadKey || k];
    return (lv != null && typeof lv !== 'object') ? String(lv).trim() : '';
  };
  const sections = [];
  const row = (label, value) => ({ label, value: String(value == null ? '' : value).trim() });
  const push = (title, rows) => { const rs = rows.filter((r) => r.value); if (rs.length) sections.push({ title, rows: rs }); };

  push('Basic information', [
    row('Full legal name', A('fullName') || lead.fullName || ''),
    row('Email', A('email')),
    row('Phone', A('phone')),
    // Column FIRST: the address is editable on the lead page, so a correction
    // must show here too (the archive keeps what the client originally typed).
    row('Residential address', String(lead.residentialAddress || '').trim() || A('residentialAddress')),
    // Column first: staff can correct where the client is on the lead page (it sets the consultation HST).
    row('Inside Canada', String(lead.insideCanada || '').trim() || A('insideCanada')),
    row('Country', String(lead.country || '').trim() || (A('insideCanada') === 'Yes' ? 'Canada' : A('currentCountry', 'country'))),
  ]);

  const kids = A('childrenCount');
  push('Family members', [
    row('Spouse / common-law partner', A('hasSpouse')),
    row('Spouse accompanying', A('hasSpouse') === 'Yes' ? A('spouseAccompanying') : ''),
    row('Dependent children', kids),
    row('Children accompanying', Number(kids) > 0 ? A('childrenAccompanying') : ''),
  ]);

  push('Current immigration status', [
    row('Status', A('currentStatus')),
    row('Status expiry', A('statusExpiry')),
    row('Recent extension / status application', A('recentExtension')),
    row('Extension details', A('recentExtensionDetails')),
  ]);

  push('Relationship with TDOT', [
    row('Relationship', A('relationshipWithTdot')),
    row('Existing file type', A('existingFileType')),
  ]);

  push('Service required', [
    row('Service', A('serviceRequired')),
    row('Wants to', A('whatDoYouWant')),
  ]);

  // Service-specific answers — scoped to the ACTIVE F-block for the selected
  // service, like intakeFormService.buildDigest. The raw archive keeps values
  // typed into F-blocks the client abandoned when switching service (hidden
  // inputs still submit); rendering those would present wrong-service facts as
  // triage data. Unknown/unmapped service ⇒ show everything (better than
  // hiding real answers).
  let activeBlockPrefix = null;
  try {
    const blk = require('./intakeFormService').serviceToFBlock(A('serviceRequired'));
    if (blk) activeBlockPrefix = blk.toLowerCase() + '_';   // 'F1' → 'f1_' ('f1_' never matches 'f10_…')
  } catch (_) { /* keep unscoped */ }
  const labelOrder = Object.keys(FBLOCK_LABELS);
  const fRows = Object.keys(f)
    .filter((k) => /^f\d+_/.test(k) && f[k] != null && typeof f[k] !== 'object' && String(f[k]).trim())
    .filter((k) => !activeBlockPrefix || k.toLowerCase().startsWith(activeBlockPrefix))
    .sort((a, b) => {
      const ka = labelOrder.indexOf(a), kb = labelOrder.indexOf(b);
      return (ka < 0 ? 999 : ka) - (kb < 0 ? 999 : kb);
    })
    .map((k) => row(FBLOCK_LABELS[k] || prettifyFieldKey(k), f[k]));
  if (fRows.length) sections.push({ title: 'Service-specific answers', rows: fRows });

  // The raw archive keeps a deadline the client typed then disowned (toggled
  // urgentDeadline back to "No" — hidden inputs still submit). The lead COLUMN
  // is the properly-gated write, so it is the only date fallback used here.
  const gatedDeadline = String((lead && lead.deadlineDate) || '').trim();
  const urgency = [
    row('Urgent deadline', A('urgentDeadline') === 'Yes'
      ? [A('deadlineDate'), A('deadlineReason')].filter(Boolean).join(' — ') || 'Yes'
      : A('urgentDeadline') || gatedDeadline),
    row('Removal / enforcement order', A('removalOrder')),
    row('CBSA / IRCC letter', A('enforcementLetter')),
    row('Enforcement details', A('enforcementDetails')),
    row('Restoration period', A('restorationPeriod')),
    row('Restoration deadline', A('restorationDeadline')),
    row('Recent refusal', A('recentRefusal') === 'Yes'
      ? [A('refusalType'), A('refusalDate')].filter(Boolean).join(' — ') || 'Yes'
      : A('recentRefusal')),
  ];
  push('Urgency screening', urgency);

  push('Source', [
    row('How they heard about TDOT', A('howHeard')),
    row('Referred by', A('referredBy')),
  ]);

  const flags = [];
  if (require('../../config/features').leadsGlanceOn()) {
    // The tighter urgent rule (switch LEADS_GLANCE on, 2026-12-08) — the SAME rule as the Leads list pill
    // (services/leadUrgency): a deadline counts only from 14 days ago to 30 days ahead. The date judged is the
    // lead column (as on the list), or the client's own date when they said Yes to "urgent deadline".
    const why = require('./leadUrgency').urgentReasons({
      removalOrder: A('removalOrder'), enforcementLetter: A('enforcementLetter'),
      deadlineDate: gatedDeadline || (A('urgentDeadline') === 'Yes' ? A('deadlineDate') : ''),
    }, now == null ? Date.now() : now, { tight: true });
    if (why.includes('removal')) flags.push('Removal / enforcement order');
    if (why.includes('letter')) flags.push('CBSA / IRCC letter received');
    if (why.includes('deadline')) flags.push('Urgent deadline');
    return { sections, flags };
  }
  if (A('removalOrder') === 'Yes') flags.push('Removal / enforcement order');
  if (A('enforcementLetter') === 'Yes') flags.push('CBSA / IRCC letter received');
  if (A('urgentDeadline') === 'Yes' || gatedDeadline) flags.push('Urgent deadline');

  return { sections, flags };
}

/**
 * The pre-booking pipeline as lightweight listing rows, newest first.
 * Booked leads are EXCLUDED — once a consultation is booked the lead "moves"
 * to the Consultations queue (which filters bookingStatus='Booked'); the two
 * tabs partition the Lead Board with no overlap.
 *
 * listAllLeads paginates the ENTIRE board, so the result is cached briefly
 * (same pattern as kpiService); invite sends bust it so the pill is fresh.
 */
const LEADS_QUEUE_CACHE_MS = 20 * 1000;
// glance: the Leads page "at a glance" numbers (switch LEADS_GLANCE on; null when off) — counted in the SAME fill as the
// rows, from the same board read, so the boxes and the list never disagree. glanceOn: the switch when it was filled
// (a flip refills at once instead of waiting out the 20 seconds).
// lqOn / closeOn: the Lead plan gates (leadPlanGate.partB / closeOn) when it was filled — the rows carry the Lead plan
// fields only with Part B (Round 2 Part B, 2026-12-09); a flip refills at once, like glanceOn.
let _leadsQueueCache = { at: 0, rows: null, glance: null, glanceOn: false, lqOn: false, closeOn: false };
/** Drop the funnel-leads queue cache — after a staff create/delete/convert so
    the refreshed list never shows a deleted lead alive or hides a new one.
    The shared board snapshot is marked too: every list reads it. */
function invalidateLeadsQueue() { _leadsQueueCache = { at: 0, rows: null, glance: null, glanceOn: false, lqOn: false, closeOn: false }; require('./leadSnapshot').invalidate(); }
/**
 * Mark the Leads list stale after a Lead plan save (Round 2): only `at` goes to 0 — the same idiom the other
 * writes use — so the cache keeps its shape ({at, rows, glance, glanceOn, lqOn, closeOn}) and the next load refills from the
 * shared copy (already patched by the save). NOT invalidateLeadsQueue: that also makes the next load wait for
 * a whole-board read.
 */
function markLeadsQueueStale() { _leadsQueueCache.at = 0; }
/** For tests only: the cache as it is. */
function _leadsQueueCacheForTests() { return _leadsQueueCache; }

/**
 * Where a Lead Board row belongs (Gauri point 4, 2026-10-15): ONE rule for every
 * tab — 'lead' | 'consultation' | 'retainer' | 'gone'. PURE. It lives in
 * utils/classifyLead (moved there unchanged, Round 2 2026-12-08, so the pure Lead
 * plan rules share it); this is the same function.
 */
const { classifyLead } = require('../utils/classifyLead');

/** The Toronto day the Webinar email last went to this lead ('' = not known / never), from the notes copy. */
function lastWebinarEmailDay(leadId) {
  try {
    const a = require('./leadStatusService').activityFor(leadId);
    const list = (a && a.webinars) || [];
    return list.length ? torontoDay(new Date(Math.max(...list)).toISOString()) : '';
  } catch (_) { return ''; }
}

/** The Leads list rows — a plain array, newest first (the page, Export and the other callers). */
async function getLeadsQueue() {
  return (await loadLeadsQueue()).rows;
}
/** The rows AND the "at a glance" numbers from ONE cache entry (GET /api/leads while LEADS_GLANCE is on). */
async function getLeadsQueueAndGlance() {
  const e = await loadLeadsQueue();
  return { rows: e.rows, glance: e.glance };
}
/** The "at a glance" numbers alone (null while LEADS_GLANCE is off, or when they could not be counted). */
async function getLeadsGlance() {
  return (await loadLeadsQueue()).glance;
}

async function loadLeadsQueue() {
  const glanceOn = require('../../config/features').leadsGlanceOn();
  // The Lead plan on the Leads list (Round 2 Part B, LEAD_QUALIFY=on): the effective gates, not the raw switch —
  // panel and off give the same rows.
  const gate = require('./leadPlanGate');
  const lqOn = gate.partB(), closeOn = gate.closeOn();
  // LEADS_OLDER_GROUP (2026-12-14, screen only): the rows the "Older, never invited" group takes carry older: true.
  const olderOn = lqOn && gate.olderGroupOn();
  if (_leadsQueueCache.rows && (Date.now() - _leadsQueueCache.at) < LEADS_QUEUE_CACHE_MS && _leadsQueueCache.glanceOn === glanceOn
    && _leadsQueueCache.lqOn === lqOn && _leadsQueueCache.closeOn === closeOn && (_leadsQueueCache.olderOn === true) === olderOn) {
    return _leadsQueueCache;
  }
  const leads = await require('./leadSnapshot').leads();
  // The URGENT pill and the "Urgent only" filter: ONE rule (services/leadUrgency). Switch LEADS_GLANCE off = today's
  // rule exactly; on = removal order, CBSA / IRCC letter, or a deadline from 14 days ago to 30 days ahead (2026-12-08).
  const urgentNow = Date.now(), urgentTight = glanceOn;
  const { isUrgentLead } = require('./leadUrgency');
  const LS = require('./leadStatusService');
  // One row, one tab: booked leads are on Consultations, direct-retainer clients
  // and leads with a retainer under way on Retainers, retained clients on Cases.
  // A direct consultation (step 2) is created already Booked, so classifyLead puts it on
  // Consultations — hidden here too, by its own marker, as a second guard.
  const onList = leads.filter((l) => classifyLead(l) === 'lead').filter((l) => !isDirectConsult(l));
  const rows = onList.map((l) => ({
    id:            l.id,
    name:          l.fullName || l.name,
    createdAt:     l.createdAt || '',                     // raw UTC instant — the sort below needs it
    createdDay:    torontoDay(l.createdAt),               // what the page shows: the Toronto day it arrived
    service:       l.confirmedCaseType || l.serviceRequired || l.caseTypeInterest || '',
    source:        (l.sourceChannel || '').trim(),      // how they reached us
    owner:         (l.leadOwner || '').trim(),          // who added / owns it
    referredBy:    String(l.referredBy || '').replace(/\s+/g, ' ').trim(),   // the employee / client who referred them (Source / Reference second answer; the public form's "Referral" too)
    hasEmail:      l.hasEmail !== false,                // the "No email" marker: the booking invite and the retainer go by email (2026-11-04; the snapshot keeps only yes/no)
    tier:          l.tier || '',
    priority:      l.priority || '',
    bookingStatus: l.bookingStatus || 'Not Yet',
    bookedSlot:    l.bookedSlot || '',
    consultant:    (l.assignedConsultant || '').trim(),
    outcome:       l.outcome || '',
    // The Leads list's Webinar column (Faran 2026-11-11): the lead-only outcome, and the Toronto day it was set.
    webinar:       l.webinar === 'Yes',
    webinarDay:    l.webinar === 'Yes' ? torontoDay(l.webinarAt) : '',
    // …and the day the Webinar email last went out, WHEN the notes copy knows it ('' = not known here — never "not sent":
    // the copy starts empty after a restart and looks back 45 days only; the lead page reads the lead's own notes).
    webinarEmailDay: l.webinar === 'Yes' ? lastWebinarEmailDay(l.id) : '',
    wantsTo:       l.whatDoYouWant || '', // non-booking intents get a queue pill + invite warning
    urgent:        isUrgentLead(l, urgentNow, { tight: urgentTight }),
    inviteSent:    (l.bookingInvite || '') === 'Sent',
    inviteSentAt:  l.inviteSentAt || '',  // blank for invites sent before the stamp existed
    // Where the lead is WITH US (Faran 2026-10-28) — invite, reminders, a remark, booked, expired, the Outcome.
    status:        require('./leadStatusService').leadStatus(l, require('./leadStatusService').activityFor(l.id), Date.now()),
    // The Leads list tabs (Faran 2026-11-05): New · Invite sent · 1st reminder · 2nd reminder · Expired — from the same invite facts
    // (· 3rd reminder in a 3-reminder round, PB4-Q7 = B).
    phase:         require('./leadStatusService').leadPhase(l, require('./leadStatusService').activityFor(l.id), Date.now()),
    // Leads "at a glance" (LEADS_GLANCE on only — off, the rows are exactly as before): the Toronto day the lead
    // expired ('' = not on the Expired tab, or not known), and the office's own test records (the boxes leave them out).
    // (Its own leadPhase check runs on the fill's clock; a lead crossing its 7 days in the same millisecond can at
    // worst miss "expired lately" once — it is still counted on the Expired tab, and the next fill puts it right.)
    ...(glanceOn ? {
      expiredDay: LS.expiredDayOf(l, LS.activityFor(l.id), urgentNow),
      test:       require('./leadsGlanceService').isTestLead(l),
    } : {}),
  }));
  // The Lead plan fields (Part B only — off / panel, the rows are exactly as before): the lane, the next step and its
  // date, the gaps, the sheets the row is on (Today, Needs triage, a lane, No service fit …) and the action order —
  // from the same copy (the cell is in it): no new Monday read. Added after every existing key.
  if (lqOn) {
    const rules = require('./leadPlanRules');
    const today = rules.torontoToday(urgentNow);
    for (let i = 0; i < rows.length; i++) {
      const l = onList[i];
      Object.assign(rows[i], rules.listRow(l, rules.parse(l.leadPlan), today, closeOn,
        olderOn ? { phase: rows[i].phase, createdDay: rows[i].createdDay, older: true } : { phase: rows[i].phase, createdDay: rows[i].createdDay }));
    }
  }
  rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || Number(b.id) - Number(a.id));
  // The boxes are counted from the WHOLE board read (booked and signed leads too), before the list drops them.
  // A failure here never costs the list: the boxes are left out (null) and the rows go back as always.
  let glance = null;
  if (glanceOn) {
    try {
      glance = require('./leadsGlanceService').computeGlance(leads, rows, urgentNow, {
        notesState: () => LS.copyState(), activityFor: (id) => LS.activityFor(id), classify: classifyLead,
        upcomingConsults: upcomingConsultRows,   // Box D: the Consultations page's own rows, from this same board read
        ...(closeOn ? { closedOut: true } : {}),   // B-close: closed leads out of A's line, B and C
      });
    } catch (err) { console.warn(`[Leads] the at-a-glance numbers could not be counted: ${err.message}`); glance = null; }
  }
  _leadsQueueCache = olderOn ? { at: Date.now(), rows, glance, glanceOn, lqOn, closeOn, olderOn } : { at: Date.now(), rows, glance, glanceOn, lqOn, closeOn };
  return _leadsQueueCache;
}

/**
 * Assemble one lead: lead columns + the complete intake archive rendered as
 * labelled sections. Works for un-booked leads (the Consultations detail only
 * makes sense once a slot is booked).
 */
/**
 * Why a lead can NOT be converted to a direct retainer client (the warn-and-link "convert" path), or null.
 * One rule for the server refusal and the lead page's greyed-out button (step 3, Faran 2026-11-09, decision 7:
 * the button is always on the lead page — also after booking and after the consultation).
 *  - a case already (Client Master id, or Retained)            → code 'case'
 *  - a retainer already sent, or a retainer plan in progress   → code 'retainer'
 *  - a consultation booked that has NOT happened yet, or a time held → code 'booked'
 *    (NEEDS FARAN: convert anyway / refuse / cancel the appointment? Refused until he decides.)
 * A consultation that already happened (Consultation Held set, or its booked time is in the past) does not stop it:
 * the booking fields are left as they are (the KPIs keep the consultation).
 */
function convertRefusal(lead, nowWall) {
  const t = (v) => String(v == null ? '' : v).trim();
  if (t(lead.clientMasterItemId) || t(lead.conversionStatus) === 'Retained') {
    return { code: 'case', message: 'That lead already has an open case — open the case instead of creating a direct client.' };
  }
  if (t(lead.retainerSent)) {
    return { code: 'retainer', message: 'That lead has already been sent a retainer — open it from the Retainers & follow-ups page instead.' };
  }
  const held = !!t(lead.consultationHeld);
  const slot = t(lead.bookedSlot);
  const now = nowWall || require('./consultPaymentService').torontoNowWall();
  const slotPast = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(slot) && slot.slice(0, 16) <= now;
  const booking = t(lead.bookingStatus);
  // A cancelled consultation keeps its time on the record, but nothing is booked: it does not hold the convert back.
  if (!held && booking !== 'Cancelled' && (booking === 'Slot Held' || (slot && !slotPast) || (booking === 'Booked' && !slot))) {
    return { code: 'booked', message: (slot ? `That lead has a consultation booked for ${slot.slice(0, 16)} — you can convert once that time has passed.` : 'That lead has a consultation booked — you can convert once it has happened.') };
  }
  // An in-progress retainer plan: the old plan's template/annex/milestones would be stale under the new case type.
  if ([lead.retainerMilestones, lead.selectedTemplate, lead.retainerFee].some((v) => t(v))) {
    return { code: 'retainer', message: 'That lead already has a retainer plan in progress — open it from the Retainers & follow-ups page and continue there.' };
  }
  return null;
}

async function getLeadDetail(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Lead not found'); e.notFound = true; throw e; }
  // The consultation fees the page offers (Record payment) are Square's current prices (bounded wait).
  await require('./consultPriceService').ensureFresh({ reason: 'lead page' });

  // Where the booking-invite reminders stand (one line; invited leads only).
  // Started now, read alongside the intake; time-boxed so it never slows the page.
  const remindersP = (lead.bookingInvite || '') === 'Sent'
    ? Promise.race([
      require('./bookingRemindersService').describeForLead(lead),
      new Promise((resolve) => { const t = setTimeout(() => resolve(''), 4000); if (t.unref) t.unref(); }),
    ]).catch(() => '')
    : Promise.resolve('');

  const intake = await readLeadJson(lead, 'intake-submission.json');
  const f = (intake && intake.fields) || {};
  const { sections, flags } = buildIntakeSections(f, lead);

  // Personalized booking-invite draft: AI-generate once from the intake data
  // when nothing is saved yet, then persist so the next load is instant and
  // staff edits stick. Guards:
  //   • only for un-booked leads that have NOT been invited yet — after a send,
  //     a cleared draft stays cleared (no surprise regeneration);
  //   • generation is time-boxed (see generateInviteMessage); AI unavailable ⇒
  //     '' and the email keeps its standard intro;
  //   • before persisting, RE-READ the lead — a draft staff saved during the
  //     generation window must never be overwritten;
  //   • the persist is awaited (screen = saved) but time-boxed so a degraded
  //     Monday API cannot hang the detail page.
  let inviteMessage = (lead.inviteMessage || '').trim();
  // '[cleared]' = staff explicitly deleted the draft (saveInviteMessage) — show
  // an empty textarea but do NOT regenerate: cleared stays cleared.
  const draftCleared = inviteMessage === '[cleared]';
  if (draftCleared) inviteMessage = '';
  const inviteAlreadySent = (lead.bookingInvite || '') === 'Sent';
  if (!inviteMessage && !draftCleared && !inviteAlreadySent && (lead.bookingStatus || '').trim() !== 'Booked') {
    const generated = await leadService.generateInviteMessage(lead);
    if (generated) {
      let current = null;
      try { current = await leadService.getLead(leadId); } catch (_) { /* keep generated */ }
      const saved = current ? (current.inviteMessage || '').trim() : '';
      if (saved) {
        inviteMessage = saved;   // staff won the race — theirs stands
      } else {
        inviteMessage = generated;
        const persist = leadService.updateLead(leadId, { inviteMessage: generated });
        const timeout = new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), 5000); if (t.unref) t.unref(); });
        try {
          if (await Promise.race([persist.then(() => 'ok'), timeout]) === 'timeout') {
            console.warn(`[Leads] AI invite draft persist slow for ${leadId} — returning draft without waiting`);
            persist.catch((err) => console.warn(`[Leads] AI invite draft persist failed for ${leadId}: ${err.message}`));
          }
        } catch (err) { console.warn(`[Leads] Could not persist the AI invite draft for ${leadId}: ${err.message}`); }
      }
    }
  }

  // The Not Wanted list (point 5): a staff-only warning on the page, never a block; never throws.
  const blacklist = await require('./blacklistService').check({ email: lead.email, phone: lead.phone });

  const detail = {
    leadId:   lead.id,
    blacklist,
    name:     lead.fullName || lead.name,
    email:    lead.email || '',
    phone:    lead.phone || '',
    address:  lead.residentialAddress || '', // convert-to-direct-retainer prefill
    createdAt: lead.createdAt || '',
    createdWhen: torontoWallClock(lead.createdAt),   // 'YYYY-MM-DD HH:MM' Toronto — when the lead arrived
    // Pre-invite consultant override (2026-08-17): the auto-routing suggestion
    // + the pickable registry names. `consultant` (below) is the pinned value.
    routedConsultant: (() => {
      try {
        const routing = require('../../config/consultantRouting');
        const r = routing.routeConsultant(lead);
        return (routing.CONSULTANTS[r.key] && routing.CONSULTANTS[r.key].name) || '';
      } catch (_) { return ''; }
    })(),
    consultants: (() => {
      try { return Object.values(require('../../config/consultantRouting').CONSULTANTS).map((c) => c.name); }
      catch (_) { return []; }
    })(),
    tier:     lead.tier || '',
    priority: lead.priority || '',
    service:  lead.confirmedCaseType || lead.serviceRequired || lead.caseTypeInterest || '',
    situationDescription: lead.situationDescription || (typeof f.situationDescription === 'string' ? f.situationDescription : '') || '',
    // Add-lead group (2026-10-15)
    sourceChannel:    (lead.sourceChannel || '').trim(),
    originalChannel:  (lead.originalChannel || '').trim(),
    caseTypeInterest: (lead.caseTypeInterest || '').trim(),
    leadOwner:        (lead.leadOwner || '').trim(),
    staffAdded:       isStaffSource(lead.sourceChannel),
    referredBy:       (lead.referredBy || '').trim(),   // Source / Reference's second answer (2026-11-04)
    preferredContact: (lead.preferredContact || '').trim(),   // a hint, not consent (Lead Portal group 3)
    insideCanada:     (lead.insideCanada || '').trim(),
    country:          (lead.country || '').trim(),
    deadline:         deadlineView(lead),   // the client's deadline (2026-11-05)

    bookingStatus: lead.bookingStatus || 'Not Yet',
    bookedSlot:    lead.bookedSlot || '',
    outcome:       lead.outcome || (lead.webinar === 'Yes' ? OUTCOME_WEBINAR : ''),   // the lead page shows the Webinar mark as its outcome
    // The follow-up date (2026-11-23): shown on the "Lead status" card; the switch tells the page whether Follow-Up asks for it.
    followUpDate:  String(lead.followUpDate == null ? '' : lead.followUpDate).trim(),
    followUpDateRequired: followUpDateRequired(),
    // The client's stated intent ("Book consultation" / "Request quote" / …) —
    // the portal warns before sending a booking invite when it isn't a booking.
    wantsTo:       lead.whatDoYouWant || '',
    // Walk-in/referral entering at the retainer stage — the leads page shows the
    // consultation/retainer link for these even though they never book.
    directRetainer: isDirectClient(lead),
    consultant:    (lead.assignedConsultant || '').trim(),
    preConsultSubmitted: (lead.preConsultSubmitted || '') === 'Yes',
    clientMasterItemId:  lead.clientMasterItemId || '',
    // "Convert to direct retainer" (step 3): why it is greyed out, or null — the server refuses the same.
    convertBlock: (() => { const r = convertRefusal(lead); return r ? { code: r.code, message: r.message } : null; })(),
    // "Record payment / Waived" from the lead page (review 2026-10-16): a client booked by
    // hand is often never set to Booked — the box must be reachable before that.
    paidOnline:   !!String(lead.squareConsultTxnId || '').trim(),
    heldOnline:   (String(lead.bookingStatus || '').trim() === 'Slot Held' && Date.parse(String(lead.slotHeldUntil || '')) > Date.now()),
    // "(and book)" only when the box will really ask for the booking (same test as the dialog)
    recordBooks:  (() => { const cs = require('./consultationService'); return cs.packageOnRecordEnabled(lead.id) && !isDirectConsult(lead) && cs.packageApplicable(lead).ok && !cs.packageAlreadySent(lead); })(),
    // a fee staff already recorded (the booking link would charge again)
    feeRecorded:  (() => { const cp = require('./consultPaymentService'); const ps = cp.paidState(lead); return ps.record && ps.paid !== 'app' ? cp.describe(ps.record) : ''; })(),
    inviteMessage,
    // The Webinar email card (2026-11-12): shown instead of the booking invite while the Outcome is Webinar.
    // sentDay comes from THIS lead's own notes (no time limit): 'YYYY-MM-DD', '' = never, null = could not be checked just now.
    webinarEmail: lead.webinar === 'Yes' ? { standardText: require('./webinarEmailService').STANDARD_TEXT, subject: require('./webinarEmailService').SUBJECT, sentDay: await require('./webinarEmailService').lastSent(lead.id), max: require('./webinarEmailService').MAX_LEN } : null,
    inviteSent: (lead.bookingInvite || '') === 'Sent',
    inviteSentAt: lead.inviteSentAt || '',
    bookingReminders: await remindersP,

    hasIntakeArchive: Boolean(intake),
    intakeSubmittedAt: torontoWallClock(intake && intake.submittedAt),   // shown as a Toronto date
    attachments: ((intake && intake.uploadedFiles) || [])
      .map((u) => (typeof u === 'string' ? u : String((u && (u.filename || u.name)) || ''))).filter(Boolean),
    consentsAt: torontoWallClock(intake && intake.consents && intake.consents.at),

    flags,
    sections,

    aiTalkingPoints:   lead.aiTalkingPoints || '',
    aiComplianceFlags: lead.aiComplianceFlags || '',
    priorityReasons:   lead.priorityReasons || '',
  };
  // The Lead plan (Round 2, switch LEAD_QUALIFY panel / on, and only once its column is made): the box's data, from
  // the lead already read above — no extra Monday call. Off, these keys are absent and the answer is as before.
  if (require('./leadPlanGate').partA()) {
    // A slip here never costs the lead page: the box is left out (the page hides it) and the slip is logged.
    try {
      detail.leadPlan = require('./leadPlanService').planBlock(lead, require('./leadPlanRules').parse(lead.leadPlan), { routedName: detail.routedConsultant });
    } catch (err) { console.warn(`[Leads] the Lead plan box could not be worked out for lead ${lead.id}: ${err.message}`); }
    // The owner on the lead page: the old select on a lead that has moved on (saveLeadOwner's rule), read-only text
    // on an open one. Absent after a slip: the page shows the read-only text (saveLeadOwner would slip the same way).
    try { detail.leadMovedOn = leadMovedOn(lead); } catch (err) { console.warn(`[Leads] could not tell whether lead ${lead.id} has moved on: ${err.message}`); }
    // "Why this priority": the AI's own view, shown when it disagrees with the rules (priorityReasons is above).
    detail.aiTierOpinion = String(lead.aiTierOpinion || '').trim();
    detail.aiDisagrees = String(lead.aiDisagrees || '').trim() === 'Yes';
    // The Webinar email's consent warning (A-Q12), now from the Marketing consent column (group 3 items 2+3): true only
    // for Opted in; null otherwise (the page warns, as before). consentLine (only when there is one) replaces the warning's
    // words: a Declined / Unsubscribed send is refused by the server.
    if (detail.webinarEmail) Object.assign(detail.webinarEmail, webinarConsentOf(lead));
  }
  return detail;
}

/** A repeatable field from the pre-consult JSON may be an array or index-keyed object. */
function normaliseRows(x) {
  if (!x) return [];
  const arr = Array.isArray(x) ? x : Object.values(x);
  return arr.filter((r) => r && typeof r === 'object' && Object.values(r).some((v) => String(v || '').trim()));
}

// ─── Phase B: consultant write actions ───────────────────────────────────────
//
// The portal mirrors a manual Monday edit: it writes a lead column via
// leadService.updateLead, and Monday's existing /webhook/lead automation fires
// exactly once (Retain → retainer email; signed → handoff + payment link; fee →
// payment link; bookingInvite 'Send' → booking email). The portal NEVER calls
// those service functions directly, so there is no double-fire. 'resendLinks'
// is the only direct call (no column triggers it).
//
// Outcome labels are the EXACT strings on the board — writing a near-match
// would mint a junk label via create_labels_if_missing, so they must match
// byte-for-byte. Four since 2026-10-15 (Gauri point 5): config/outcomes.js.
const { OUTCOME_LABELS, LEAD_OUTCOME_LABELS, OUTCOME_NOT_WANTED, OUTCOME_RETAIN, OUTCOME_WEBINAR, canonicalOutcome, consultOutcomeText } = require('../../config/outcomes');
const { OUTCOME_FOLLOW_UP, OUTCOME_NEWSLETTER, followUpDateRequired } = require('../../config/outcomes');   // "Follow-Up needs a date" (2026-11-23)
/** The follow-up date's check — one set of words for the "Follow-up date" box and the Follow-Up outcome. PURE. '' = a real day. */
function followUpDateError(fu) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fu)) return 'Follow-up date must be YYYY-MM-DD.';
  const dt = new Date(`${fu}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== fu) return 'That follow-up date doesn’t exist.';
  return '';
}
/** What the app says when a save is refused over the follow-up date (switch FOLLOWUP_DATE_REQUIRED on). */
const FOLLOW_UP_DATE_NEEDED  = 'Follow-Up needs a follow-up date (the day to call the client back). Choose the date and save again. If you see no date box, reload this page first.';
const FOLLOW_UP_DATE_PAST    = 'The follow-up date cannot be in the past. Choose today or a later day.';
const FOLLOW_UP_DATE_KEPT    = "This client's outcome is Follow-Up, so the follow-up date cannot be removed. Choose a new date, or change the outcome first.";
const NOT_WANTED_REASON_MIN = 3;
// One-click remark presets (consultant note #8) — config/leadRemarks.js
const { REMARK_PRESETS } = require('../../config/leadRemarks');
const escHtmlNote = (str) => String(str == null ? '' : str).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FEE_MAX_CAD = 100000;

const PLAN_TEMPLATES = ['pa', 'pa-inviter', 'employer'];
const SELECTION_STR_FIELDS = [
  'caseType', 'subType', 'annexCode', 'template', 'agreementDate', 'applicationType', 'paymentAnnexNo',
  'inviterName', 'inviterAddress', 'inviterPhone', 'inviterEmail',
  'empRepName', 'empCompanyName', 'empCompanyAddress', 'empCompanyPhone', 'empRepPhone', 'empRepEmail',
];

// Family member types the consultant can set in the retainer panel (these match
// the Family Members board labels; "Principal Applicant" is implicit, never
// listed). Only ACCOMPANYING members are later materialised to the board at
// handoff → per-member document checklist + questionnaire sections.
// Types that map to a real checklist schema role. "Worker Spouse" is deliberately
// excluded: compositionAdapter maps it to role 'WorkerSpouse', which no case schema
// defines, so it would render a questionnaire section but seed zero checklist docs.
// (SOWP schemas model the working partner as a 'Sponsor' role.)
const FAMILY_MEMBER_TYPES = ['Spouse', 'Dependent Child', 'Parent', 'Sibling', 'Sponsor'];

function normalizeFamilyMember(m) {
  return {
    type: String((m && m.type) || '').trim(),
    name: String((m && m.name) || '').trim(),
    dateOfBirth:        String((m && m.dateOfBirth) || '').trim(),
    currentStatus:      String((m && m.currentStatus) || '').trim(),
    countryOfResidence: String((m && m.countryOfResidence) || '').trim(),
    accompanying: !!(m && (m.accompanying === true || m.accompanying === 'Yes' || m.accompanying === 'true' || m.accompanying === 1)),
  };
}

// The family list the retainer panel shows: the consultant's saved list wins;
// otherwise prefill from the intake answers (spouse + N children) so the panel
// opens with a sensible starting point the consultant just refines.
function resolveFamilyMembers(lead) {
  if (lead.retainerFamilyMembers) {
    try {
      const arr = JSON.parse(lead.retainerFamilyMembers);
      if (Array.isArray(arr)) return arr.map(normalizeFamilyMember).filter((m) => FAMILY_MEMBER_TYPES.includes(m.type));
    } catch (_) { /* fall through to the intake prefill */ }
  }
  const out = [];
  // spouseAccompanying is Yes/No/Not sure → '!== No' is meaningful. childrenAccompanying
  // is All/Some/None/Not sure → only 'None' means nobody accompanies (default the rest
  // to accompanying; the consultant confirms per-child in the panel).
  if (lead.hasSpouse === 'Yes') out.push({ type: 'Spouse', name: '', accompanying: lead.spouseAccompanying !== 'No' });
  const n = parseInt(String(lead.childrenCount || '0'), 10);
  for (let i = 1; i <= Math.min(Number.isFinite(n) ? n : 0, 12); i++) {
    out.push({ type: 'Dependent Child', name: '', accompanying: lead.childrenAccompanying !== 'None' });
  }
  return out;
}

/**
 * PURE — whitelist + normalise a retainer-selections payload (JSON string or
 * object) into the override shape buildRetainerPlan consumes. Returns null on
 * malformed/empty input or an unknown template. Shared by the save validation
 * AND the preview so the saved plan and the previewed PDF can never diverge.
 */
function parseSelections(value) {
  let raw = value;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (_) { return null; } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const sel = {};
  for (const k of SELECTION_STR_FIELDS) if (raw[k] != null) sel[k] = String(raw[k]).trim();
  if (raw.feeCents != null) { const c = Math.round(Number(raw.feeCents)); if (Number.isFinite(c) && c >= 0 && c <= FEE_MAX_CAD * 100) sel.feeCents = c; }
  if (raw.govFeeDollars != null) { const d = Number(raw.govFeeDollars); if (Number.isFinite(d) && d >= 0 && d <= FEE_MAX_CAD) sel.govFeeDollars = d; }
  if (raw.adFeeDollars != null) { const d = Number(raw.adFeeDollars); if (Number.isFinite(d) && d >= 0 && d <= FEE_MAX_CAD) sel.adFeeDollars = d; }
  if (raw.hstRate != null) { const r = Number(String(raw.hstRate).replace('%', '')); if (Number.isFinite(r) && r >= 0) sel.hstRate = r; }
  if (raw.withRprf != null) sel.withRprf = (raw.withRprf === true || raw.withRprf === 'Yes' || raw.withRprf === 'true');
  if (Array.isArray(raw.milestones)) {
    sel.milestones = raw.milestones.map((m, i) => ({
      label: String((m && m.label) || '').trim(),
      amountCents: Math.round(Number(m && m.amountCents) || 0),
      trigger: String((m && m.trigger) || '').trim(),
      locked: i === 0,
    }));
  }
  if (Array.isArray(raw.familyMembers)) {
    sel.familyMembers = raw.familyMembers
      .map(normalizeFamilyMember)
      .filter((m) => FAMILY_MEMBER_TYPES.includes(m.type))
      .slice(0, 20);
  }
  if (sel.template && !PLAN_TEMPLATES.includes(sel.template)) return null;
  return Object.keys(sel).length ? sel : null;
}

/** PURE validation of a consultant action. @returns {{ ok, error?, normalized? }} */
function validateAction(action, value) {
  switch (action) {
    case 'saveRetainerSelections': {
      const sel = parseSelections(value);
      if (!sel) return { ok: false, error: 'Provide valid retainer selections.' };
      if (!sel.template || !sel.annexCode) return { ok: false, error: 'Choose a signatory template and a scope annex.' };
      if (sel.feeCents == null || sel.feeCents <= 0) return { ok: false, error: 'Set the retainer fee before saving the plan.' };
      const mc = validateMilestones(sel.milestones || [], sel.feeCents);
      if (!mc.ok) return { ok: false, error: mc.errors[0] };
      return { ok: true, normalized: sel };
    }
    case 'outcome': {
      // A label, or { label, reason }. "Not Wanted" needs the consultant's reason —
      // it goes on the lead's note and on the Not Wanted list (point 5).
      // Follow-Up may carry its follow-up date the same way: { label, followUpDate: 'YYYY-MM-DD' } (2026-11-23).
      let label = value, reason = '', followUp = '';
      if (value && typeof value === 'object') { label = value.label; reason = value.reason; followUp = value.followUpDate; }
      else if (typeof value === 'string' && value.trim().startsWith('{')) {
        try { const o = JSON.parse(value); label = o && o.label; reason = o && o.reason; followUp = o && o.followUpDate; } catch (_) { return { ok: false, error: 'Invalid outcome value.' }; }
      }
      if (!LEAD_OUTCOME_LABELS.includes(label)) return { ok: false, error: 'Invalid outcome value.' };   // the four, and the lead-only Webinar (2026-11-11)
      // The date is checked to be a real day here (the words of the "Follow-up date" box) and handed on as its OWN
      // field, only when one was sent — `normalized` stays the plain label, and a bare label answers as before.
      // Whether a date is NEEDED, and today-or-later, is decided where the lead and the switch are known (applyAction).
      // Any other outcome ignores a date sent.
      followUp = label === OUTCOME_FOLLOW_UP ? String(followUp || '').trim() : '';
      if (followUp) { const bad = followUpDateError(followUp); if (bad) return { ok: false, error: bad }; }
      reason = String(reason == null ? '' : reason).replace(/\s+/g, ' ').trim();
      if (label === OUTCOME_NOT_WANTED) {
        if (reason.length < NOT_WANTED_REASON_MIN) return { ok: false, error: 'Give the reason this person is not wanted — it is recorded on the lead and on the Not Wanted list.' };
        if (reason.length > require('./blacklistService').MAX_REASON) return { ok: false, error: `Keep the reason under ${require('./blacklistService').MAX_REASON} characters.` };
      } else {
        reason = '';
      }
      if (followUp) return { ok: true, normalized: label, reason, followUpDate: followUp };
      return { ok: true, normalized: label, reason };
    }
    case 'remark': {
      // { preset?: key, text?: string } — a preset alone is a one-click remark; text alone is free-form.
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid remark payload.' }; }
      if (!o || typeof o !== 'object') return { ok: false, error: 'Invalid remark payload.' };
      const presetKey = String(o.preset || '').trim();
      const preset = presetKey ? REMARK_PRESETS.find((r) => r.key === presetKey) : null;
      if (presetKey && !preset) return { ok: false, error: 'Unknown remark preset.' };
      const text = String(o.text || '').replace(/\r\n/g, '\n').trim();
      if (text.length > 2000) return { ok: false, error: 'Remarks are limited to 2000 characters.' };
      if (!preset && !text) return { ok: false, error: 'Pick a remark or write one.' };
      return { ok: true, normalized: { preset: preset ? preset.key : '', presetLabel: preset ? preset.label : '', text } };
    }
    case 'sendMilestoneEtransferRequest': {
      const i = parseInt(value, 10);
      if (!Number.isInteger(i) || i < 0 || i > 20) return { ok: false, error: 'Invalid milestone.' };
      return { ok: true, normalized: i };
    }
    case 'markMilestonePaid': {
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid payload.' }; }
      const i = parseInt(o && o.index, 10);
      if (!Number.isInteger(i) || i < 0 || i > 20) return { ok: false, error: 'Invalid milestone.' };
      const reference = String((o && o.reference) || '').trim().slice(0, 120);
      // Part-payments (2026-10-13): the amount received, in cents. Absent = the whole balance (today's Mark paid).
      let amountCents = null;
      if (o && o.amountCents != null && o.amountCents !== '') {
        const a = Number(o.amountCents);
        if (!Number.isInteger(a) || a <= 0 || a > 20000000) return { ok: false, error: 'Enter the amount received, in dollars and cents (up to $200,000).' };
        amountCents = a;
      }
      // settle: "Mark settled" — close a part-paid milestone that the money on file already covers (no amount).
      return { ok: true, normalized: { index: i, reference, amountCents, settle: !!(o && o.settle === true) } };
    }
    case 'saveAttribution': {
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid payload.' }; }
      o = o || {};
      const fu = String(o.followUpDate || '').trim();
      if (fu) { const bad = followUpDateError(fu); if (bad) return { ok: false, error: bad }; }
      const clean = (s) => String(s || '').trim().slice(0, 80);
      // removeFollowUpDate: the page's explicit mark (sent after its "Remove the follow-up date …?" question) — the ONLY
      // way an emptied box removes a saved date. An empty box alone changes nothing: the button can be pressed before
      // the record has loaded, with every box still empty. A date in the box wins over the mark.
      return { ok: true, normalized: { followUpDate: fu, leadOwner: clean(o.leadOwner), bookedBy: clean(o.bookedBy), paymentReviewedBy: clean(o.paymentReviewedBy), removeFollowUpDate: !fu && o.removeFollowUpDate === true } };
    }
    // Residential address on an EXISTING lead (Gauri 2026-09-04, point 07):
    // the Add-lead form has required it since 2026-09-04, but leads created
    // before that (and any typo) had nowhere to be corrected — the consultation
    // agreement and the retainer print this line.
    case 'saveResidentialAddress': {
      // Keep the LINE BREAKS: the agreement/retainer templates render them
      // (docxtemplater linebreaks:true), so a two-line address printed on two
      // lines must stay that way after a typo fix. Only horizontal runs collapse.
      const addr = String(value == null ? '' : value)
        .replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).slice(0, 4).join('\n');
      if (addr.length < 5) return { ok: false, error: 'Enter the client’s full residential address (street, city, province/state, postal code, country).' };
      if (addr.length > 500) return { ok: false, error: 'Address is too long (max 500 characters).' };
      return { ok: true, normalized: addr };
    }
    case 'retainerFee': {
      // Reject loosely-typed inputs (boolean→1, [5]→5, '0x10'→16, '1e9'): require
      // a plain decimal number or numeric string before coercion.
      if (typeof value !== 'number' && typeof value !== 'string') return { ok: false, error: 'Fee must be a number.' };
      const s = String(value).trim();
      if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: 'Fee must be a plain CAD dollar amount.' };
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || n > FEE_MAX_CAD) {
        return { ok: false, error: `Fee must be a positive amount in CAD dollars (max ${FEE_MAX_CAD}).` };
      }
      return { ok: true, normalized: Math.round(n) };
    }
    case 'retainerSigned': {
      // No date typed (the "Mark retainer signed" button) = today: the UTC day as always,
      // or the Toronto day once the switch DATE_STAMPS_TORONTO is on. A typed date is kept as typed.
      const d = (value && String(value).trim()) || stampDay();
      if (!DATE_RE.test(d)) return { ok: false, error: 'Date must be YYYY-MM-DD.' };
      // Structural match isn't enough — reject impossible dates (2026-13-99) by
      // requiring the parsed date to round-trip to the same string.
      const dt = new Date(d + 'T00:00:00Z');
      if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) return { ok: false, error: 'That date doesn’t exist.' };
      return { ok: true, normalized: d };
    }
    case 'bookingInvite': {
      // Optional personalized email body — saved to the lead before the send
      // fires. null = no message provided (leave the saved draft untouched,
      // e.g. the consultations-page button); '' = explicitly cleared. Reject
      // non-strings: String({}) would email the client "[object Object]".
      if (value == null) return { ok: true, normalized: null };
      if (typeof value !== 'string') return { ok: false, error: 'Invite message must be text.' };
      const msg = value.trim();
      if (msg.length > 2000) return { ok: false, error: 'Invite message is too long (max 2000 characters).' };
      return { ok: true, normalized: msg };
    }
    // Add-lead group (2026-10-15): where the client is now (sets the consultation HST); the lead owner.
    case 'saveDeadline': {
      // The deadline (team meeting 2026-11-05): checked as the forms check it; a blank answer clears it
      // (allowed from here — the gates at retain ask again).
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid deadline.' }; }
      const r = require('./deadlineService').validate(o || {}, { required: false });
      return r.ok ? { ok: true, normalized: r } : { ok: false, error: r.error };
    }
    case 'saveLocation': {
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid location.' }; }
      const r = normalizeLeadLocation(o || {});
      return r.ok ? { ok: true, normalized: { insideCanada: r.insideCanada, country: r.country } } : r;
    }
    // Basic details on the lead page (Faran 2026-10-28: "all the basic information should be editable").
    case 'saveBasicInfo': {
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Invalid details.' }; }
      if (!o || typeof o !== 'object') return { ok: false, error: 'Invalid details.' };
      const one = (x, max) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, max);
      const fullName = one(o.fullName, 120), email = one(o.email, 200), phone = one(o.phone, 40);
      const sourceChannel = one(o.sourceChannel, 40), caseTypeInterest = one(o.caseTypeInterest, 120);
      // Source / Reference's second answer (2026-11-04) — checked against the lead's stored values in applyAction.
      // Absent (a page opened before 2026-11-04 sends no such key) = unchanged, never "cleared".
      const referredBy = o.referredBy === undefined ? null : one(o.referredBy, 200), referredFrom = o.referredFrom === 'list' ? 'list' : 'typed';
      // Preferred contact (a hint, not consent): absent = unchanged, '' = clear, else one of the board's labels.
      const preferredContact = o.preferredContact === undefined ? null : one(o.preferredContact, 20);
      if (preferredContact && !PREFERRED_CONTACT.includes(preferredContact)) return { ok: false, error: 'Choose the preferred contact from the list.' };
      if (fullName.length < 2) return { ok: false, error: 'Enter the client’s full name.' };
      // (Email-or-phone: checked in applyAction against the stored values — a save may not CLEAR the last contact,
      // but a lead that never had one, added before 2026-11-04, can still be edited.)
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'That email doesn’t look right — fix it or leave it empty (the booking invite needs one).' };
      const digits = phone.replace(/\D/g, '');
      if (phone && (!/^[\d\s()+.\-]+$/.test(phone) || digits.length < 7 || digits.length > 15)) return { ok: false, error: 'Enter a valid phone number (7 to 15 digits).' };
      return { ok: true, normalized: { fullName, email, phone, sourceChannel, caseTypeInterest, referredBy, referredFrom, ...(preferredContact === null ? {} : { preferredContact }) } };
    }
    case 'saveInquiry': {
      const t = String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
      if (t.length > 5000) return { ok: false, error: 'The inquiry is too long (max 5000 characters).' };
      return { ok: true, normalized: t };
    }
    // The Lead plan (Round 2): the SHAPE only, here (pure). The switch, the sign-in, the lead and the rules are
    // checked by leadPlanService.handle, which applyAction calls before anything else.
    case 'leadPlanSave':
    case 'leadPlanClearReview':
    case 'leadClose':
    case 'leadReopen':
      return require('./leadPlanService').readValue(action, value);
    case 'saveLeadOwner': {
      const n = String(value == null ? '' : value).trim();
      if (n && !require('../../config/portalStaff').onRoster(n)) return { ok: false, error: 'Choose an owner from the list.' };
      return { ok: true, normalized: n };
    }
    // Gauri point 4 part 2: a consultation fee settled outside the booking link (or waived).
    case 'recordConsultPayment': {
      // Money first (switch CONSULT_MONEY_FIRST): handed in, so the validator stays pure. Off = exactly as before.
      const cp = require('./consultPaymentService');
      return cp.validateRecord(value, { moneyFirst: cp.moneyFirstEnabled() });
    }
    case 'webinarEmail': {
      // The Webinar email's body (2026-11-12): text, or empty = the standard text.
      // …or { text, again: true } when the page showed "already sent" and the person chose to send it again.
      let text = value, again = false;
      if (typeof value === 'string' && value.trim().startsWith('{')) { try { const o = JSON.parse(value); if (o && typeof o === 'object' && !Array.isArray(o) && ('text' in o || 'again' in o)) { text = o.text; again = o.again === true; } } catch (_) { /* plain text that starts with a brace */ } }
      else if (value && typeof value === 'object' && !Array.isArray(value)) { text = value.text; again = value.again === true; }
      if (text != null && typeof text !== 'string') return { ok: false, error: 'The Webinar email must be text.' };
      const msg = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
      if (msg.length > require('./webinarEmailService').MAX_LEN) return { ok: false, error: `The Webinar email is too long (max ${require('./webinarEmailService').MAX_LEN} characters).` };
      return { ok: true, normalized: { text: msg, again } };
    }
    case 'saveInviteMessage': {
      if (value != null && typeof value !== 'string') return { ok: false, error: 'Invite message must be text.' };
      const msg = String(value == null ? '' : value).trim();
      if (msg.length > 2000) return { ok: false, error: 'Invite message is too long (max 2000 characters).' };
      return { ok: true, normalized: msg };
    }
    case 'setConsultant': {
      // Pre-invite consultant override (Melanie, 2026-08-17): '' clears the pin
      // (back to auto-routing); otherwise the EXACT registry name only.
      const v = String(value == null ? '' : value).trim();
      if (!v) return { ok: true, normalized: '' };
      const names = Object.values(require('../../config/consultantRouting').CONSULTANTS).map((c) => c.name);
      return names.includes(v)
        ? { ok: true, normalized: v }
        : { ok: false, error: 'Unknown consultant — pick one from the list.' };
    }
    case 'sendConsultationPackage': {
      // { again: true } once the package already went out (2026-10-16: automatic sends from
      // recorded payments make a stale page's click likely — the server decides, not the page).
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { o = null; }
      return { ok: true, normalized: { again: !!(o && typeof o === 'object' && o.again === true) } };
    }
    // "✎ Edit" on the Case status card (switch CONSULT_STATUS_EDIT): the shape only — consultStatusEditService.plan checks the rest.
    case 'editConsultStatus':
      return require('./consultStatusEditService').readValue(value);
    // Direct consultation (step 2): a wrongly typed time on a hand-added consultation — checked in full by directConsultService.
    case 'changeDirectTime': {
      let o = value; try { if (typeof value === 'string') o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Enter the new date and time.' }; }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, error: 'Enter the new date and time.' };
      return { ok: true, normalized: { date: o.date, time: o.time, durationMin: o.durationMin, clashAck: o.clashAck === true } };
    }
    case 'resendLinks':
    case 'sendConsultAgreement':
    case 'consultantSignAgreement':
    case 'consultantSignRetainer':
    case 'retainAndSend':
    case 'reissueRetainer':
      return { ok: true, normalized: null };
    default:
      return { ok: false, error: 'Unknown action.' };
  }
}

/**
 * Post a staff remark on the lead's Monday row (consultant note #8). NOT
 * best-effort: the remark IS the action, so a failure surfaces to the user.
 * Body: 📝 [Remark · <staff>] <Preset label> — <free text>
 */
async function postRemarkNote(leadId, { presetLabel = '', text = '', staffName = '' } = {}) {
  const head = `📝 <b>[Remark${staffName ? ' · ' + escHtmlNote(staffName) : ''}]</b>`;
  const parts = [];
  if (presetLabel) parts.push(`<b>${escHtmlNote(presetLabel)}</b>`);
  if (text) parts.push(escHtmlNote(text).replace(/\n/g, '<br>'));
  await mondayApi.query(
    `mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }`,
    { id: String(leadId), b: `${head} ${parts.join(' — ')}` }
  );
  // The Leads list's Current status shows it at once (the notes copy reads it within 10 minutes anyway).
  require('./leadStatusService').record(leadId, `📝 [Remark${staffName ? ' · ' + staffName : ''}] ${[presetLabel, text].filter(Boolean).join(' — ')}`);
  _leadsQueueCache.at = 0;
}

/**
 * Email the team when a lead's OUTCOME changes (team feedback 2026-08-13:
 * Kamal was reading the board every morning to see what had been decided).
 * Recipients come from STAFF_OUTCOME_NOTIFY_EMAILS (comma-separated);
 * unset = feature off, exactly like STAFF_SIGNATURE_NOTIFY_EMAILS.
 *
 * Only a REAL change is announced — re-clicking the outcome a lead already has
 * sends nothing. Best-effort: a mail failure never breaks the outcome write
 * (the board column and the audit note are the record; this is a nudge).
 */
async function notifyOutcomeChange({ leadId, lead = {}, from = '', to = '', staffName = '' }) {
  try {
    const before = String(from || '').trim(), after = String(to || '').trim();
    if (!after || before === after) return { sent: false, reason: 'unchanged' };
    const list = String(process.env.STAFF_OUTCOME_NOTIFY_EMAILS || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!list.length) return { sent: false, reason: 'no-recipients' };

    const esc = (str) => String(str == null ? '' : str).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    const base = (process.env.RENDER_URL || 'https://app.tdotimm.com').replace(/\/$/, '');
    const who  = String(staffName || '').trim();
    const name = lead.fullName || lead.name || 'A lead';
    const caseType = lead.confirmedCaseType || lead.caseTypeInterest || '';
    await require('./microsoftMailService').sendEmail({
      to: list,
      subject: `🏁 Outcome: ${after} — ${name}${caseType ? ' (' + caseType + ')' : ''}`,
      html: `<div style="font-family:-apple-system,sans-serif;max-width:520px">
        <p><b>${esc(name)}</b> — outcome ${before ? 'changed from <b>' + esc(before) + '</b> to ' : 'set to '}<b>${esc(after)}</b>${who ? ' by ' + esc(who) : ''}.</p>
        <p style="margin:4px 0">Case type: <b>${esc(caseType || '—')}</b><br>
        Consultant: ${esc(lead.assignedConsultant || '—')}<br>
        Fee: ${lead.retainerFee ? '$' + esc(lead.retainerFee) : 'not set'}</p>
        <p><a href="${base}/admin/consultation/${encodeURIComponent(leadId)}">Open the consultation record</a></p>
      </div>`,
    });
    console.log(`[Consultant] outcome notification sent for lead ${leadId}: ${before || '(none)'} → ${after}`);
    return { sent: true, recipients: list.length };
  } catch (err) {
    console.warn(`[Consultant] outcome notification failed for lead ${leadId}: ${err.message}`);
    return { sent: false, reason: 'error', error: err.message };
  }
}

/**
 * The Webinar email card's consent facts (group 3 items 2+3), from the Marketing consent column on the lead read.
 * { consent: true } for Opted in; Declined / Unsubscribed: consent false + a line saying the send is refused; otherwise
 * (Not asked, or the column not read) consent null = the card's standard warning, as before (a line only while
 * MARKETING_OPTIN is on: the approved "Not asked" line).
 */
function webinarConsentOf(lead) {
  const M = require('./marketingConsent');
  if (!lead || !Object.prototype.hasOwnProperty.call(lead, 'marketingConsent')) return { consent: null };
  const m = M.parse(lead.marketingConsent);
  if (m.status === 'Opted in') return { consent: true };
  if (M.blocks(lead)) return { consent: false, consentLine: require('./webinarEmailService').marketingRefusal(lead) };
  return M.formOn() ? { consent: null, consentLine: 'This client has not given marketing permission (Not asked). You can still send the webinar email.' } : { consent: null };
}

/** Post a portal-origin audit note on the lead (best-effort; never blocks the action). → true when it was posted. */
async function postPortalNote(leadId, text) {
  try {
    await mondayApi.query(
      `mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }`,
      { id: String(leadId), b: `🧑‍💼 <b>[Consultant portal]</b> ${text}` }
    );
    return true;
  } catch (err) {
    console.warn(`[Consultant] audit note failed for lead ${leadId}: ${err.message}`);
    return false;
  }
}

/**
 * Apply a consultant action to a lead. Validates, writes the column (or sends),
 * posts an audit note, and returns a human-facing result message.
 * @throws {Error} with .badRequest=true on validation failure, .notFound on missing lead
 */
/**
 * Retain on a direct consultation (step 2). Throws before anything changes:
 *   - a consultant who is not an RCIC (Gauri, a direct-only consultant): refused — the
 *     agreements name the RCIC, and routing would otherwise put another RCIC's name on them;
 *   - a Follow-up or Existing-client row: staff must confirm (confirm: true) — signing would
 *     open a SECOND case from this row with no link to the earlier one.
 */
function directRetainGuard(lead, confirm) {
  const routing = require('../../config/consultantRouting');
  const name = String(lead.assignedConsultant || '').trim();
  // Any lead: a direct-only consultant (as before). A direct row: also any name that is not an RCIC
  // (review round 1) — resolveConsultant would route it to another RCIC's name. Blank stays routed.
  const nonRcic = routing.isNonRcicConsultant(name);
  if (nonRcic || (isDirectConsult(lead) && routing.isUnknownConsultant(name))) {
    const rcics = Object.values(routing.CONSULTANTS).map((c) => c.name).join(' or ');
    const e = new Error(`${name} ${nonRcic ? 'is not an RCIC' : 'is not one of our RCICs (name not recognised)'}, so this client can't be retained with them as the consultant — the agreements name the RCIC. Use "Change consultant" on this page to choose ${rcics} first.`);
    e.badRequest = true; throw e;
  }
  const kind = require('../utils/directConsult').kindOf(lead);
  if ((kind === 'Follow-up' || kind === 'Existing client') && !confirm) {
    const e = new Error(`This consultation was added as “${kind}”. Retain here opens a NEW case from this row, with no link to their earlier file. For a new application from an existing client, use Direct retainer → “new application” instead. Confirm only if you mean to open a new case from this row.`);
    e.needsConfirm = true; throw e;
  }
}

/**
 * Has this lead moved on from the Lead plan (booked, retainer, case, Not Wanted — or closed while closing is on)?
 * A closed lead counts as moved on, so its page shows the old owner select (PB-Q1 = A, 2026-12-09): no code for it,
 * isOpen already says a closed lead is not open.
 * The Lead plan's own rule (leadPlanRules.isOpen), on the lead as read: the lead page shows the old owner select on
 * such a lead (getLeadDetail sends this as leadMovedOn) and saveLeadOwner is allowed there — one rule for both.
 * A plan cell that cannot be read is passed as null, exactly as the box does (planBlock → duty): openness then comes
 * from the lead's own columns, so a booked lead with an unreadable cell has moved on and an open one has not.
 */
function leadMovedOn(lead) {
  const rules = require('./leadPlanRules');
  const parsed = rules.parse(lead && lead.leadPlan);
  return !rules.isOpen(lead, parsed.ok ? parsed.plan : null, require('./leadPlanGate').closeOn());
}

/** The Lead plan's actions (Round 2) — services/leadPlanService answers them all. Close / Reopen are B-close. */
const LEAD_PLAN_ACTIONS = ['leadPlanSave', 'leadPlanClearReview', 'leadClose', 'leadReopen'];
/** How long a lead-owner or Lead plan save waits for the lead's lock before "try again" (leadMutex). */
const LEAD_PLAN_LOCK_WAIT_MS = 20000;

async function applyAction({ leadId, action, value, amend = false, staffName = '', actor = null, confirm = false, now = new Date() }) {
  // The Lead plan (Round 2, switch LEAD_QUALIFY): its own door, BEFORE any Monday read — switched off it answers 503.
  if (LEAD_PLAN_ACTIONS.includes(action)) return require('./leadPlanService').handle({ leadId, action, value, actor, now });
  // "✎ Edit" on the Case status card: switched off it is not there at all — 404 before any Monday read.
  if (action === 'editConsultStatus' && !require('./consultStatusEditService').enabled()) { const e = new Error('Not found'); e.status = 404; throw e; }
  const who = String(staffName || '').trim().slice(0, 60);
  const v = validateAction(action, value);
  if (!v.ok) { const e = new Error(v.error); e.badRequest = true; throw e; }

  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  // While the Lead plan box is on, it is the ONLY place the person is changed on an OPEN lead (FQ4 = A): refused here,
  // after the one read and before any write. A lead that has moved on (booked, retainer, case, Not Wanted — the Lead
  // plan's own isOpen) keeps the old "Save owner" (Faran PA-Q1 = A, 2026-12-08): its box is read-only.
  if (action === 'saveLeadOwner' && require('./leadPlanGate').partA() && !leadMovedOn(lead)) {
    const e = new Error('Change the person in the Lead plan box.'); e.conflict = true; e.code = 'use-plan'; throw e;
  }

  // Once the retainer agreement has been emailed, its contractual terms — the fee
  // and the milestone schedule / plan — are locked: the client may already hold an
  // agreement stating them. Changing them needs a deliberate "Amend" (records a
  // staff note). The send itself never re-fires (retainerService2 guards on
  // retainerSent), so this protects data integrity, not duplicate emails.
  const agreementSent = !!(lead.retainerSent && String(lead.retainerSent).trim());
  if (agreementSent && !amend && (action === 'retainerFee' || action === 'saveRetainerSelections')) {
    const e = new Error('The retainer agreement has already been sent, so the fee and milestones are locked. Use “Amend” if you genuinely need to change them.');
    e.badRequest = true; e.locked = true; throw e;
  }

  const feeSet = require('./retainerService2').feeToCents(lead.retainerFee);

  switch (action) {
    case 'outcome': {
      // Who: the Monday sign-in when there is one (verified), else the typed name.
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      const isNotWanted = v.normalized === OUTCOME_NOT_WANTED;

      // Follow-Up needs a date (2026-11-23, switch FOLLOWUP_DATE_REQUIRED): refused BEFORE anything is read further or
      // written — no date, or a day before today (Toronto). A page left open from before the switch sends the bare
      // label and is told to reload. Switched off, a bare Follow-Up saves as it always did and any real day is taken.
      const fuRequired = followUpDateRequired();
      const fuDate = v.normalized === OUTCOME_FOLLOW_UP ? String(v.followUpDate || '') : '';
      if (fuRequired && v.normalized === OUTCOME_FOLLOW_UP) {
        if (!fuDate) { const e = new Error(FOLLOW_UP_DATE_NEEDED); e.badRequest = true; throw e; }
        if (fuDate < torontoDay(new Date(now).toISOString())) { const e = new Error(FOLLOW_UP_DATE_PAST); e.badRequest = true; throw e; }
      }
      // Follow-Up → Newsletter / Not Wanted / Webinar (switch on): the follow-up date goes in the SAME write — the
      // client is no longer waiting for a call, and a date left behind keeps the row amber under "Due". Retain keeps
      // it. Nothing is cleared when there was no date or the outcome was not Follow-Up (the old label reads as it).
      const fuOld = String(lead.followUpDate == null ? '' : lead.followUpDate).trim();
      const fuCleared = fuRequired && !!fuOld && canonicalOutcome(lead.outcome) === OUTCOME_FOLLOW_UP
        && [OUTCOME_NEWSLETTER, OUTCOME_NOT_WANTED, OUTCOME_WEBINAR].includes(v.normalized);
      const fuNote = `${fuDate ? ` — follow-up date: ${fuDate}` : ''}${fuCleared ? ` — follow-up date ${escHtmlNote(fuOld)} removed` : ''}`;
      const fuMsg = fuCleared ? ` The follow-up date ${fuOld} was removed.` : '';

      // Not Wanted (point 5): the person goes on the Not Wanted list BEFORE the
      // outcome is written — the write echoes back through the Lead Board webhook,
      // which then finds this lead on the list instead of adding a second,
      // reason-less row (review 2026-10-15). A failed add never stops the outcome.
      const bl = require('./blacklistService');
      const listActor = { name: byName, verified: !!(actor && actor.verified) };
      let listResult = null, listError = null;
      const tryList = async () => {
        try { listResult = await bl.addFromLead({ lead, reason: v.reason, actor: listActor, source: 'portal' }); listError = null; }
        catch (err) { listError = err; console.warn(`[Consultant] Not Wanted list add failed for lead ${leadId}: ${err.message}`); }
      };
      if (isNotWanted && bl.enabled()) await tryList();

      // Retain needs the deadline (team meeting 2026-11-05) — the same gate as "Retain & send", BEFORE anything changes.
      if (v.normalized === OUTCOME_RETAIN) {
        directRetainGuard(lead, confirm);   // a direct consultation: an RCIC, and a confirm on a follow-up / existing-client row (step 2)
        const DL = require('./deadlineService');
        if (DL.required() && !DL.isSet(lead)) {
          const e = new Error('Set the deadline first (the Deadline box): a real deadline with its date, or imaginary with the submission date promised to the client — then Save deadline.');
          e.badRequest = true; throw e;
        }
      }
      // ONE write: the outcome with its follow-up date (or with the date's removal) — the write echoes back through the
      // Lead Board webhook and the lists show the client at once, so the board never holds one without the other.
      if (fuDate) await leadService.updateLead(leadId, { outcome: v.normalized, followUpDate: fuDate });
      else if (fuCleared) await leadService.updateLead(leadId, { outcome: v.normalized }, { clearKeys: ['followUpDate'] });
      else await leadService.updateLead(leadId, { outcome: v.normalized });
      await postPortalNote(leadId, `Outcome set to “${v.normalized}”${byName ? ` by ${escHtmlNote(byName)}` : ''}${isNotWanted ? ` — reason: ${escHtmlNote(v.reason)}` : ''}${fuNote}.`);
      await module.exports.notifyOutcomeChange({ leadId, lead, from: lead.outcome, to: v.normalized, staffName: byName });
      if (v.normalized === OUTCOME_RETAIN) {
        return { ok: true, message: feeSet
          ? 'Outcome recorded as Retain — the retainer agreement (stating the fee) is being emailed to the client.'
          : 'Outcome recorded as Retain. The agreement states the fee, so it will be emailed automatically once you set the retainer fee below — no agreement goes out without a fee.' };
      }
      if (!isNotWanted) return { ok: true, message: `Outcome recorded: ${v.normalized}.${fuDate ? ` Follow-up date: ${fuDate}.` : ''}${fuMsg}` };

      // A record only — nothing already in flight is cancelled; the note says what is still live so a person decides.
      const extras = [];
      const live = [];
      if (lead.retainerSent && String(lead.retainerSent).trim() && !(lead.retainerSigned && String(lead.retainerSigned).trim())) {
        live.push(`the retainer agreement sent ${String(lead.retainerSent).trim()} is still live — if the client signs it, the case opens. Void it in Documenso if that is not intended.`);
      }
      const slot = String(lead.bookedSlot || '').trim();
      const slotMs = slot ? require('./postConsultService').torontoSlotToUTC(slot) : NaN;
      if (slot && String(lead.bookingStatus || '').trim() === 'Booked' && Number.isFinite(slotMs) && Date.now() < slotMs) {
        live.push(`the consultation booked for ${slot} still stands and its reminders will still go out — cancel it in Square if that is intended.`);
      }
      if (live.length) {
        await postPortalNote(leadId, `⚠ Not Wanted, but ${live.join(' Also, ')}`);
        extras.push(live.length === 1 ? 'Note: something is still live on this lead — see the note.' : 'Note: a retainer and a booking are still live on this lead — see the notes.');
      }
      let listMsg = '';
      if (!bl.enabled()) listMsg = 'The Not Wanted list is not set up on this server, so nobody will be warned if they come back.';
      else {
        // One retry after the write (a passing Monday hiccup); the add is serialised per lead, so it
        // completes — never duplicates — a row the webhook made in the meantime.
        if (listError && !listError.badRequest) await tryList();
        if (listResult) {
          listMsg = listResult.result === 'created' ? 'They are now on the Not Wanted list — staff will be warned if they come back.'
            : listResult.result === 'merged' ? 'They were already on the Not Wanted list — this lead and any new email or phone were added to their entry.'
            : 'They are on the Not Wanted list.';
        } else {
          listMsg = listError && listError.badRequest ? listError.message : 'They could not be added to the Not Wanted list just now — the list is checked every 15 minutes and will pick this lead up.';
          if (!(listError && listError.badRequest)) await postPortalNote(leadId, `⚠ Not added to the Not Wanted list yet (${escHtmlNote(listError ? listError.message : 'unknown error')}) — the 15-minute check will retry.`);
        }
      }
      return { ok: true, message: `Outcome recorded: ${v.normalized}. ${listMsg}${extras.length ? ` ${extras.join(' ')}` : ''}${fuMsg}` };
    }

    case 'remark': {
      // Not blocked by the plan lock — a remark records what was done, it edits no terms.
      await postRemarkNote(leadId, { ...v.normalized, staffName: who });
      return { ok: true, message: `Remark posted to the lead's Monday updates${v.normalized.presetLabel ? `: ${v.normalized.presetLabel}` : ''}.` };
    }

    case 'retainerFee':
      await leadService.updateLead(leadId, { retainerFee: v.normalized });
      await postPortalNote(leadId, agreementSent
        ? `⚠ <b>Retainer fee AMENDED after the agreement was sent</b> — now $${v.normalized} CAD. The client may hold an agreement stating a different fee; re-issue it if the change is material.`
        : `Retainer fee set to $${v.normalized} CAD.`);
      return { ok: true, message: agreementSent
        ? `Retainer fee amended to $${v.normalized}. A staff note was recorded — the agreement was NOT re-sent.`
        : (String(lead.email || '').trim()
          ? (require('./payAtSend').enabled() ? require('./payAtSendTexts').feeSetMessage(v.normalized)
            : `Retainer fee set to $${v.normalized}. The retainer agreement (once Outcome is Retain) and the payment link (once signed) are emailed automatically.`)
          : `Retainer fee set to $${v.normalized}. There is no client email yet — add it on the lead page, or the agreement and payment link cannot be emailed.`) };

    case 'sendMilestoneEtransferRequest': {
      // Not blocked by the plan lock — this collects a payment, it doesn't edit terms.
      const r = await require('./milestonePaymentService').sendMilestoneEtransferRequest(leadId, v.normalized);
      if (r.emailed === false) {
        return { ok: true, message: `E-transfer request for ${r.label} recorded, but NOT emailed — ${String(lead.email || '').trim() ? 'the email could not be sent just now' : 'there is no client email'}. Give the client the details yourself: e-transfer to ${r.etransferTo || 'our e-transfer address'}, reference ${r.reference}.` };
      }
      return { ok: true, message: `E-transfer request for ${r.label} emailed to the client (ref ${r.reference}).` };
    }

    case 'markMilestonePaid': {
      // Who recorded it — shown on the row's tooltip and in the note.
      const by = actor || (staffName ? { name: staffName, verified: false } : null);
      const r = await require('./milestonePaymentService').markMilestonePaid(leadId, v.normalized.index, { reference: v.normalized.reference, actor: by, amountCents: v.normalized.amountCents, settle: v.normalized.settle });
      if (r.already) return { ok: true, message: `Already recorded as paid (${r.existingOn}) — nothing changed.` };
      const $ = (c) => (Math.round(c) / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
      if (r.settled === false) {
        // Milestone 1: the first part-payment starts the case (team rule 2026-10-13).
        const start = r.caseStart === 'started' ? ' The case has been started on this payment — collect the balance before submission.'
          : r.caseStart === 'held' ? ` The case will start on this payment once the ${(r.missing || []).join(' and ')} ${(r.missing || []).length > 1 ? 'are' : 'is'} in — collect the balance before submission.`
          : r.caseStart === 'no-case' ? ' No case is linked yet — it starts on this payment when the case is opened.'
          : r.caseStart === 'failed' ? ' Starting the case did not finish — check the case’s Payment Status in a few minutes and tell an admin if it is not Paid. Do not record the payment again.'
          : r.caseStart === 'already' ? ' The case has already started — collect the balance before submission.'
          : '';
        return { ok: true, message: `Recorded — ${$(r.amountCents)} toward ${r.label || 'the milestone'} by e-transfer. Paid so far ${$(r.paidCents)} of ${$(r.totalCents)}; balance ${$(r.balanceCents)}. The milestone is not paid until the balance is in.${start}` };
      }
      if (r.settled && r.amountCents === 0) return { ok: true, message: `Recorded — ${r.label || 'milestone'} marked settled: the ${$(r.paidCents)} already on file covers it; no new payment was received.` };
      if (r.settled && r.paidCents > r.amountCents) return { ok: true, message: `Recorded — ${r.label || 'milestone'} marked paid by e-transfer (this ${$(r.amountCents)} settles it; ${$(r.paidCents)} received in total).` };
      return { ok: true, message: `Recorded — ${r.label || 'milestone'} marked paid by e-transfer.` };
    }

    case 'saveAttribution': {
      const n = v.normalized;
      // The follow-up date (2026-11-23). An emptied box removes the saved date ONLY with the page's explicit mark —
      // then through the clear list (an empty value alone is skipped by updateLead, so the old date used to stay on
      // the board while the note said "—"). Without the mark an empty box changes nothing, and the note names the
      // date that stays. While the outcome is Follow-Up (switch on) the date may be changed here, never removed.
      const fuSaved = String(lead.followUpDate == null ? '' : lead.followUpDate).trim();
      const fuRemove = n.removeFollowUpDate === true && !n.followUpDate && !!fuSaved;
      if (fuRemove && followUpDateRequired() && canonicalOutcome(lead.outcome) === OUTCOME_FOLLOW_UP) {
        const e = new Error(FOLLOW_UP_DATE_KEPT); e.badRequest = true; throw e;
      }
      const attribution = { followUpDate: n.followUpDate, leadOwner: n.leadOwner, bookedBy: n.bookedBy, paymentReviewedBy: n.paymentReviewedBy };
      if (fuRemove) await leadService.updateLead(leadId, attribution, { clearKeys: ['followUpDate'] });
      else await leadService.updateLead(leadId, attribution);
      const fuSays = fuRemove ? `removed (was ${escHtmlNote(fuSaved)})` : (n.followUpDate || escHtmlNote(fuSaved) || '—');
      await postPortalNote(leadId, `Attribution saved — owner: ${n.leadOwner || '—'}, booked by: ${n.bookedBy || '—'}, payment reviewed by: ${n.paymentReviewedBy || '—'}, follow-up: ${fuSays}.`);
      return { ok: true, message: fuRemove ? `Attribution saved. The follow-up date ${fuSaved} was removed.` : 'Attribution saved.' };
    }

    case 'saveDeadline': {
      const DL = require('./deadlineService');
      const n = v.normalized;
      const before = DL.fromLead(lead);
      const after = { type: n.type, actualDeadline: n.actualDeadline, promisedSubmissionDate: n.promisedSubmissionDate };
      if (DL.same(before, after)) return { ok: true, message: 'No change.' };
      const { fields, clearKeys } = DL.leadFields(n);
      await leadService.updateLead(leadId, fields, { clearKeys });
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      // The linked case row, in step at once (the team reads it there) — a failure is said, never silent.
      const cmId = String(lead.clientMasterItemId || '').trim();
      const onCase = cmId ? await require('./deadlineCaseSync').writeToCase(cmId, n, { reason: `edited by ${byName || 'staff'}` }) : null;
      await postPortalNote(leadId, `Deadline: ${escHtmlNote(DL.describe(n))} (was ${escHtmlNote(DL.describe(before))})${byName ? ` — set by ${escHtmlNote(byName)}` : ''}.${cmId && onCase === false ? ' ⚠ The case row could not be updated — set it on the case in Monday.' : ''}`);
      // Outcome already "Retain" (set on the board, or before the question existed) and the agreement not out yet:
      // the send the deadline gate held goes now — the same guarded, once-only send the fee webhook drives.
      let released = '';
      if (lead.outcome === 'Retain' && !n.blank && !String(lead.retainerSent || '').trim()) {
        const r = await require('./retainerService2').maybeSendRetainerAgreement(leadId, { notifyIfMissing: true }).catch((err) => ({ status: 'error', error: err.message }));
        if (r && r.status === 'sent') released = ' The retainer agreement is being emailed to the client.';
      }
      return { ok: true, message: `Saved — ${DL.describe(n)}.${cmId ? (onCase ? ' The case row is updated too.' : ' ⚠ The case row could not be updated — set it on the case in Monday.') : ''}${released}` };
    }
    case 'saveLocation': {
      const n = v.normalized;
      const before = { insideCanada: String(lead.insideCanada || '').trim(), country: String(lead.country || '').trim() };
      if (before.insideCanada === n.insideCanada && before.country === n.country) return { ok: true, message: 'No change.' };
      await leadService.updateLead(leadId, { insideCanada: n.insideCanada, country: n.country });
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      const hst = n.insideCanada === 'Yes' ? 'HST applies to the consultation fee' : 'no HST on the consultation fee';
      // What a client may still pay at the OLD price (review 2026-10-15): a held slot's payment
      // page / invoice, or a hand-booked consultation whose app link was never paid. Said first,
      // always, and kept on the note so whoever sees a later payment knows the location changed.
      const paid = require('./consultPaymentService').paidState(lead).paid;
      const status = String(lead.bookingStatus || '').trim();
      let opt = null; try { opt = JSON.parse(lead.consultOption || ''); } catch (_) { /* none */ }
      const openPage = !paid && (status === 'Slot Held' || status === 'Booked'
        || !!String(lead.squareConsultOrderId || '').trim() || !!(opt && opt.invoiceId));
      const lines = [];
      if (paid) lines.push('The amount already paid does not change; any refund is done in Square.');
      if (openPage) lines.push('A payment page or invoice at the OLD price may still be open and payable — cancel it in Square (or let the hold expire) before re-sending.');
      if (!paid && (lead.bookingInvite || '') === 'Sent' && status !== 'Booked') lines.push('The invite email quoted the old price — use "Send booking invite" to re-send it.');
      await postPortalNote(leadId, `Where the client is now: ${n.insideCanada === 'Yes' ? 'in Canada' : `outside Canada (${escHtmlNote(n.country)})`}${byName ? ` — set by ${escHtmlNote(byName)}` : ''}${before.country ? ` (was: ${escHtmlNote(before.country)})` : ''}. ${hst}.${openPage ? ' ⚠ A payment page or invoice at the old price may still be open.' : ''}`);
      return { ok: true, message: `Saved — ${hst}.${lines.length ? ' ' + lines.join(' ') : ''}` };
    }

    case 'saveBasicInfo': {
      const n = v.normalized;
      const st = (x) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim();
      const cur = { fullName: st(lead.fullName || lead.name), email: st(lead.email), phone: st(lead.phone), sourceChannel: st(lead.sourceChannel), caseTypeInterest: st(lead.caseTypeInterest) };
      // A phone typed with or without spaces / dashes / the +1 is the same number.
      const digits = (x) => { const d = String(x || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };
      const same = (k) => (k === 'phone' ? digits(n.phone) === digits(cur.phone) : n[k] === cur[k]);
      const changed = Object.keys(cur).filter((k) => !same(k));
      const refuse = (msg) => { const e = new Error(msg); e.badRequest = true; throw e; };
      // Referred By (Source / Reference's second answer, 2026-11-04). The box only shows for
      // Employee Referral / Existing Client / Client Referral:
      //  - such a source: a NEW answer (or a changed source) must pass the same check as Add lead;
      //  - moving AWAY from such a source clears the staff pick (no stale referrer);
      //  - any other source leaves the column alone (it may hold the public form's "who referred you").
      // Same rule as Add lead (2026-11-04): a save may not clear the LAST usable email / phone. A lead that
      // never had one — or whose only one is unusable junk (e.g. phone "12345") — can still be saved/cleaned.
      const usableEmail = (x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
      const usablePhone = (x) => { const dg = String(x || '').replace(/\D/g, ''); return dg.length >= 7 && dg.length <= 15; };
      if (!n.email && !n.phone && ((changed.includes('email') && usableEmail(cur.email)) || (changed.includes('phone') && usablePhone(cur.phone)))) {
        refuse('Keep an email or a phone number — one of the two is required.');
      }
      cur.referredBy = st(lead.referredBy);
      if (n.referredBy === null) n.referredBy = cur.referredBy;
      const newKind = LEAD_SRC.referralKind(n.sourceChannel), oldKind = LEAD_SRC.referralKind(cur.sourceChannel);
      let refTarget = cur.referredBy;
      if (newKind) {
        if (changed.includes('sourceChannel') || n.referredBy !== cur.referredBy) {
          const r = LEAD_SRC.checkReferral(n.sourceChannel, n.referredBy);
          if (!r.ok) refuse(r.error);
          refTarget = r.referredBy;
        }
      } else if (oldKind && changed.includes('sourceChannel')) {
        refTarget = '';
      }
      n.referredBy = refTarget;
      if (refTarget !== cur.referredBy) changed.push('referredBy');
      // Preferred contact: null = not sent = unchanged; '' = cleared (clearKeys below).
      cur.preferredContact = st(lead.preferredContact);
      if (n.preferredContact === null || n.preferredContact === undefined) n.preferredContact = cur.preferredContact;
      if (n.preferredContact !== cur.preferredContact) changed.push('preferredContact');
      if (!changed.length) return { ok: true, message: 'No change.' };
      // With a case, the name / email / phone are locked — EXCEPT filling one that is still
      // empty (2026-11-04: a phone-only walk-in's email arrives later; the case gets it too).
      const hasCase = !!st(lead.clientMasterItemId);
      const fillsBlank = (k) => (k === 'email' || k === 'phone') && !cur[k] && !!n[k];
      if (hasCase && changed.some((k) => ['fullName', 'email', 'phone'].includes(k) && !fillsBlank(k))) {
        refuse('This lead already has a case — its name, email and phone can no longer be changed here (an empty email or phone can still be added). Ask an admin to correct them on the case in Monday, so the case and its emails use the right details.');
      }
      // The source: an unchanged value (any label, old ones too) passes; a CHANGE must be one
      // of the list (labels the board already has — a typo would mint a new one).
      if (changed.includes('sourceChannel')) {
        if (!BASIC_SOURCES.includes(n.sourceChannel)) refuse('Choose the source / reference from the list.');
      }
      if (changed.includes('caseTypeInterest') && n.caseTypeInterest) {
        const canon = await directCaseTypeLabels();
        if (!canon.caseTypes.includes(n.caseTypeInterest)) refuse(`"${n.caseTypeInterest}" is not a case type from the list.`);
      }
      const fields = {}, clear = [];
      for (const k of changed) { if (n[k]) fields[k] = n[k]; else clear.push(k); }
      // An OLD direct client (Source "Direct Retainer") given a real source keeps being a direct client:
      // the marker column says so from now on (2026-11-04).
      if (changed.includes('sourceChannel') && isDirectClient(lead) && String(lead.directClient || '').trim() !== DIRECT_MARK) fields.directClient = DIRECT_MARK;
      // The row name first: the Full Name column is what the next read compares against, so a
      // rename that failed after the column was written could never be retried.
      if (changed.includes('fullName')) await leadService.renameLead(leadId, n.fullName);
      await leadService.updateLead(leadId, fields, { clearKeys: clear });
      // The unsigned consultation-agreement review copy prints the name and email — rebuild it.
      try { consultAgreementService.evictCache(leadId); } catch (_) { /* best-effort */ }
      _leadsQueueCache.at = 0;
      invalidateLeadsQueue();   // the list's "No email" marker reads the shared snapshot
      // A filled-in email / phone goes onto the case too (its emails read the case's copy).
      const caseCopy = hasCase ? await copyContactToCase(st(lead.clientMasterItemId), {
        email: changed.includes('email') ? n.email : '', phone: changed.includes('phone') ? n.phone : '', leadId,
      }) : null;

      const LABEL = { fullName: 'Name', email: 'Email', phone: 'Phone', sourceChannel: 'Source / reference', caseTypeInterest: 'Case type interest', referredBy: 'Referred by', preferredContact: 'Preferred contact' };
      const show = (x) => (x ? `“${escHtmlNote(x)}”` : '(empty)');
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      const warn = [];
      if (changed.includes('email') && !n.email) {
        warn.push('Without an email the booking invite and its reminders cannot go out.');
      } else if (changed.includes('email') && st(lead.bookingInvite) === 'Sent' && st(lead.bookingStatus) !== 'Booked') {
        warn.push('The booking invite went to the old email address — send it again so the client gets it (the reminders only go to an address an invite went to).');
      }
      if ((changed.includes('fullName') || changed.includes('email')) && (st(lead.consultAgreementSent) || st(lead.retainerSent))) {
        warn.push('An agreement already sent keeps the old details.');
      }
      if (changed.includes('email') || changed.includes('phone')) {
        const probe = { email: changed.includes('email') ? n.email : '', phone: changed.includes('phone') ? n.phone : '' };
        const m = await module.exports.findClientMatches(probe).catch(() => null);
        const others = m ? [...(m.leads || []).filter((x) => String(x.id) !== String(leadId)).map((x) => `lead ${x.id}`), ...(m.cases || []).filter((x) => String(x.id) !== st(lead.clientMasterItemId)).map((x) => `case ${x.caseRef || x.id}`)] : [];
        if (others.length) warn.push(`This ${probe.email && probe.phone ? 'email or phone' : probe.email ? 'email' : 'phone'} is also on ${others.slice(0, 5).join(', ')}${others.length > 5 ? '…' : ''}.`);
        const bl = await require('./blacklistService').check(probe).catch(() => null);
        if (bl && bl.hit) warn.push('This person is on the Not Wanted list.');
      }
      if (caseCopy && caseCopy.problem) warn.push(caseCopy.problem);
      else if (caseCopy && caseCopy.copied.length) warn.push(`Also saved on the case (${caseCopy.copied.join(' and ')}).`);
      await postPortalNote(leadId, `Basic details changed${byName ? ` by ${escHtmlNote(byName)}` : ''}: `
        + changed.map((k) => `${LABEL[k]} ${show(n[k])} (was ${show(cur[k])})`).join('; ') + '.'
        + (warn.length ? ` ${warn.map(escHtmlNote).join(' ')}` : ''));
      return { ok: true, message: `Saved: ${changed.map((k) => LABEL[k].toLowerCase()).join(', ')}.${warn.length ? ` ${warn.join(' ')}` : ''}`, warnings: warn };
    }

    case 'saveInquiry': {
      const before = String(lead.situationDescription || '').trim();
      if (before === v.normalized) return { ok: true, message: 'No change.' };
      await leadService.updateLead(leadId, { situationDescription: v.normalized }, { clearKeys: v.normalized ? [] : ['situationDescription'] });
      _leadsQueueCache.at = 0;
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      const cut = (x) => escHtmlNote(x.length > 400 ? `${x.slice(0, 399)}…` : x);
      await postPortalNote(leadId, `Inquiry ${before ? 'edited' : 'added'}${byName ? ` by ${escHtmlNote(byName)}` : ''}.${before ? ` It was: “${cut(before)}”` : ''}`);
      return { ok: true, message: 'Inquiry saved.' };
    }

    case 'saveLeadOwner': {
      const before = String(lead.leadOwner || '').trim();
      if (before === v.normalized) return { ok: true, message: 'No change.', leadOwner: before };
      // Under the lead's lock (both switch modes), so it never interleaves with a Lead plan save. The other writer
      // of leadOwner — saveAttribution on the consultation record — is NOT locked and is left so: its lead is
      // booked, so it is not open and the Lead plan refuses to save there. It is the one remaining owner writer.
      const locked = await require('./leadMutex').withLeadLockOrSkip(leadId, LEAD_PLAN_LOCK_WAIT_MS,
        () => leadService.updateLead(leadId, { leadOwner: v.normalized }, { clearKeys: v.normalized ? [] : ['leadOwner'] }));
      if (locked && locked.busy) { const e = new Error('Someone is saving this lead — try again in a moment.'); e.conflict = true; e.code = 'busy'; throw e; }
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      await postPortalNote(leadId, `Lead owner ${v.normalized ? `set to ${escHtmlNote(v.normalized)}` : 'cleared'}${before ? ` (was ${escHtmlNote(before)})` : ''}${byName ? ` by ${escHtmlNote(byName)}` : ''}.`);
      return { ok: true, message: v.normalized ? `Lead owner: ${v.normalized}.` : 'Lead owner cleared.', leadOwner: v.normalized };
    }

    // Gauri point 4 part 2 (2026-10-15): the fee was paid by cash / e-transfer / an
    // invoice the team sent / another way, or waived — a RECORD on the lead, so the
    // Consultations list and the KPIs count it. A fee paid through the booking link
    // is recorded by the app itself and cannot be overwritten here.
    //
    // 2026-10-16 (Gauri 2026-10-08, Faran's four choices): with CONSULT_PACKAGE_ON_RECORD
    // on, the record also carries the consultation package choice — a paid kind sends
    // it (or "No — the client already has them", with a reason), waived asks yes / no —
    // and, for a client booked by hand, the booking itself (time, consultant, in person
    // / video / phone, length), which is written to the lead so the package and the
    // agreement can state it. Video creates the Teams meeting the way online bookings
    // do. The package goes through the ONE automatic path (trigger 'recorded'), with
    // every once-only guard it already has. Switch off = exactly the old record.
    case 'recordConsultPayment':
      // One save at a time per lead, each from a FRESH read: a re-save after the page
      // gave up waiting (or two staff at once) must not create a second Teams meeting
      // or act on a stale record (review 2026-10-16).
      return withRecordLock(leadId, () => recordConsultPaymentAction({ leadId, n: v.normalized, who, actor }));

    case 'saveResidentialAddress': {
      const before = String(lead.residentialAddress || '').trim();
      await leadService.updateLead(leadId, { residentialAddress: v.normalized });
      // The unsigned consultation-agreement REVIEW copy is a cache of the lead's
      // data — drop it so the client's review link shows the corrected address.
      // A retainer already sent and any SIGNED copy are documents of record and keep the old one.
      try { consultAgreementService.evictCache(leadId); } catch (_) { /* best-effort */ }
      const line = (s) => escHtmlNote(String(s || '').replace(/\n/g, ', '));
      await postPortalNote(leadId, `Residential address ${before ? 'corrected' : 'added'}${who ? ` by ${escHtmlNote(who)}` : ''}: ${line(v.normalized)}${before ? ` (was: ${line(before)})` : ''}. The consultation agreement and retainer print this line; a retainer already sent and any signed copy keep the old address.`);
      // A package HELD for a blank address (point 08) is released by this very
      // action. autoSend sends only when the hold marker is present — so an
      // address edit on any other lead sends nothing — and gets the new address
      // handed over, since a re-read may not show it yet.
      let released = null;
      if (consultAgreementService.parseCountersign(lead).packageHeld) {
        released = await require('./consultationService')
          .autoSendConsultationPackage(leadId, { trigger: 'address', overrides: { residentialAddress: v.normalized } })
          .catch((err) => ({ status: 'failed', reason: err.message }));
      }
      const message = released && released.status === 'sent'
        ? 'Residential address saved — the consultation package has been emailed to the client.'
        : released && released.status === 'failed'
        ? `Residential address saved, but the held consultation package could not be sent (${released.reason || 'unknown error'}) — use "Review & send".`
        : released && released.status === 'disabled'
        ? 'Residential address saved. Automatic sending is switched off — the held consultation package still needs "Review & send".'
        : released && released.status === 'expired'
        ? 'Residential address saved. The consultation date has already passed, so the held package was not sent — use "Review & send" if it is still needed.'
        : released && released.retired
        ? `Residential address saved. The consultation package that was waiting for it was NOT sent — ${require('./consultationService').RETIRE_WHY[released.reason] || released.reason} (see the note).`
        : 'Residential address saved.';
      return { ok: true, message, residentialAddress: v.normalized, ...(released ? { packageReleased: released.status } : {}) };
    }

    // ONE-CLICK retain: set Outcome=Retain and email the agreement synchronously,
    // reporting the real result (sent / held / missing) instead of relying on the
    // background column-change webhook. The UI gates this button until fee + plan.
    case 'retainAndSend': {
      if (agreementSent) { const e = new Error('The retainer agreement has already been sent to this client.'); e.badRequest = true; e.locked = true; throw e; }
      // Never send a fresh agreement to a client who has already SIGNED / been
      // RETAINED — even if retainerSent was never stamped (manual signing, a
      // failed stamp, or a legacy path). The UI locks the button on this too, but
      // this is the authoritative guard. retainerPaid alone does NOT block:
      // direct/walk-in clients often prepay their first milestone by e-transfer
      // BEFORE the agreement goes out — the send must still happen.
      const alreadyRetained = !!(lead.retainerSigned && String(lead.retainerSigned).trim())
        || String(lead.conversionStatus || '').trim() === 'Retained';
      if (alreadyRetained) {
        const e = new Error('This client has already been retained (signed) — a new retainer agreement should not be sent. Use “Amend” to record a change instead.');
        e.badRequest = true; e.locked = true; throw e;
      }
      directRetainGuard(lead, confirm);   // a direct consultation: an RCIC, and a confirm on a follow-up / existing-client row (step 2)
      if (!feeSet) { const e = new Error('Set the retainer fee before sending the agreement.'); e.badRequest = true; throw e; }
      {
        // No email (a phone-only walk-in) or, on the real templates, no address: refuse
        // BEFORE the Outcome changes, the notice goes out or a PDF is built (2026-11-04).
        const blocker = require('./retainerService2').sendBlocker(lead);
        if (blocker) { const e = new Error(blocker); e.badRequest = true; throw e; }
      }
      {
        // A variant case type MUST carry a sub-type before the retainer goes out —
        // a blank one blocks the document checklist at case-open (the direct-client
        // form enforces the same rule at creation). Legacy non-canonical case
        // types pass — their variants are unknown.
        const canon = await directCaseTypeLabels();
        const ct = (lead.confirmedCaseType || lead.caseTypeInterest || '').trim();
        const subs = canon.caseTypes.includes(ct) ? (canon.subTypesByCase[ct] || []) : [];
        if (subs.length && !String(lead.selectedSubType || '').trim()) {
          const e = new Error(`"${ct}" needs a Sub-type before sending — pick one in the retainer plan (it selects the document checklist).`);
          e.badRequest = true; throw e;
        }
      }
      {
        // The deadline (team meeting 2026-11-05): a client is retained only once it is known whether there is a
        // real deadline (and its date) or an imaginary one (and the date promised). Refused BEFORE anything changes.
        const DL = require('./deadlineService');
        if (DL.required() && !DL.isSet(lead)) {
          const e = new Error('Set the deadline first (the Deadline box above): a real deadline with its date, or imaginary with the submission date promised to the client.');
          e.badRequest = true; throw e;
        }
      }
      await leadService.updateLead(leadId, { outcome: 'Retain' });
      await module.exports.notifyOutcomeChange({ leadId, lead, from: lead.outcome, to: 'Retain', staffName: who });
      const r = (await require('./retainerService2').maybeSendRetainerAgreement(leadId, { notifyIfMissing: true })) || {};
      await postPortalNote(leadId, r.status === 'sent'
        ? 'Outcome set to “Retain” — retainer agreement emailed to the client.'
        : `“Retain & send” attempted, agreement NOT sent (${r.status}).`);
      if (r.status === 'sent' && require('./payAtSend').enabled()) {
        // Pay-with-agreement: say what happened to the first payment email that went with it.
        const PT = require('./payAtSendTexts');
        if (r.firstPayment === 'sent' || r.firstPayment === 'replaced') return { ok: true, message: PT.RETAIN_SENT_WITH_PAYMENT };
        if (r.firstPayment === 'not-emailed' || r.firstPayment === 'error') return { ok: true, message: PT.RETAIN_SENT_PAYMENT_NOT_EMAILED };
        if (r.firstPayment === 'paid') return { ok: true, message: PT.RETAIN_SENT_ALREADY_PAID };
        if (r.firstPayment === 'already') return { ok: true, message: PT.RETAIN_SENT_PAYMENT_EARLIER };
        if (r.firstPayment === 'amount-changed') return { ok: true, message: PT.RETAIN_SENT_AMOUNT_CHANGED };
      }
      switch (r.status) {
        case 'sent':     return { ok: true, message: '✓ Retainer agreement emailed to the client.' };
        case 'held':     return { ok: true, message: `Not sent — the retainer plan isn’t complete: ${(r.warnings || []).join(' · ')}. Fix these, save, and click again.` };
        case 'no-email': return { ok: true, message: 'Not sent — no client email on file. Add the client’s email, then click again.' };
        case 'no-fee':   return { ok: true, message: 'Not sent — set the retainer fee first.' };
        case 'non-rcic': return { ok: true, message: 'Not sent — the consultant is not an RCIC. Use "Change consultant" to choose an RCIC, then click again.' };
        case 'held-cosigner':
          // This agreement is signed by the PA AND the inviter/sponsor/
          // dependent — the send is held until both signers are addressable.
          return { ok: true, message: `Not sent — ${r.reason || 'the Inviter/Sponsor/Dependent signer details are incomplete'} ` +
            'Fix them in the retainer panel, save, and click again — the agreement goes to both signers at once.' };
        case 'failed':   return { ok: true, message: `Not sent — generation/email failed (${r.reason || 'unknown'}). It will retry; check the note on the lead.` };
        default:         return { ok: true, message: 'Outcome set to Retain — the agreement will be emailed shortly.' };
      }
    }

    case 'retainerSigned': {
      // Precondition: signing implies the consultation was retained. Without
      // this, a mis-click on an un-retained lead would still flow through to
      // handoffService and create a spurious Client Master case.
      // A direct-retainer client with a BLANK outcome may be marked signed too
      // (option B, 2026-12-08): its case is already open, and setting Retain
      // first would email a new agreement where a template exists.
      const directBlank = isDirectClient(lead) && directSignBlankOutcome(lead);
      if (lead.outcome !== 'Retain' && !directBlank) {
        const e = new Error(isDirectClient(lead) ? directSignRefusal(lead)
          : 'Set the outcome to “Retain” before marking the retainer signed.');
        e.badRequest = true; throw e;
      }
      // Its case was deleted and this record kept (2026-11-05, point 8): marking signed would open a new case.
      if (String(lead.caseDeleted || '').trim() && !String(lead.clientMasterItemId || '').trim()) {
        const e = new Error(`This client’s case was deleted (${String(lead.caseDeleted).trim()}). The app does not open a new case by itself — clear “Case deleted” on the lead in Monday first.`);
        e.badRequest = true; throw e;
      }
      // Idempotent on a DONE deal: once the case is open (handoff succeeded) or the
      // client is retained, a re-click must NOT re-write the date — that re-fires the
      // signed→handoff→payment-link chain on a completed retention. But a signed lead
      // whose handoff FAILED (retainerSigned stamped, no case yet) must still be
      // re-markable so staff can retry per the failed-handoff recovery note.
      const alreadySigned = !!(lead.retainerSigned && String(lead.retainerSigned).trim());
      const caseOpen      = !!(lead.clientMasterItemId && String(lead.clientMasterItemId).trim());
      const isRetained    = String(lead.conversionStatus || '').trim() === 'Retained';
      if (alreadySigned && (caseOpen || isRetained)) {
        // Never "the case is open" when none is linked (a retained client whose case was deleted, review 2026-11-05).
        return { ok: true, message: caseOpen
          ? `The retainer was already marked signed on ${lead.retainerSigned} and the case is open — no change.`
          : `The retainer was already marked signed on ${lead.retainerSigned} and the client is retained — no change. No case is linked: to open one, clear “Case deleted” on the lead if it is filled in, then in Monday clear the Retainer Signed date and type it again.` };
      }
      // An e-sign agreement the app sent is still waiting for this client's signature:
      // a hand mark would leave it live (no longer voidable here) and a later e-sign
      // would ask the consultant to countersign and could hold onboarding.
      if (directBlank && !alreadySigned) {
        const pending = directPendingEsign(lead);
        if (pending) { const e = new Error(pending); e.badRequest = true; throw e; }
      }
      await leadService.updateLead(leadId, { retainerSigned: v.normalized });
      await postPortalNote(leadId, `Retainer marked signed (${v.normalized}).`);
      if (directBlank) return { ok: true, message: directSignedMessage({ ...lead, retainerSigned: v.normalized }) };
      return { ok: true, message: String(lead.email || '').trim()
        ? 'Retainer marked signed — the case is being created and the payment link emailed to the client.'
        : 'Retainer marked signed — the case is being created. There is no client email, so the payment link is NOT emailed: it is in a note on the lead — share it with the client yourself.' };
    }

    case 'bookingInvite':
      // Fail fast on states where sendBookingInvite would silently skip — the
      // portal must never report "being emailed" for a send that cannot happen.
      if ((lead.bookingStatus || '').trim() === 'Booked') {
        const e = new Error('This lead has already booked a consultation — no booking invite is needed.');
        e.badRequest = true; throw e;
      }
      if ((lead.bookingStatus || '').trim() === 'Cancelled') {
        const e = new Error('This consultation was cancelled, so the client\'s booking link is closed. '
          + require('./consultAutoCancelRules').rebookWords({ directOn: require('../utils/directConsult').usableBySomebody() }));
        e.badRequest = true; throw e;
      }
      if (!String(lead.email || '').trim()) {
        const e = new Error('No client email on file — add an email address to the lead before sending the invite.');
        e.badRequest = true; throw e;
      }
      // Persist the personalized body FIRST, so the webhook-fired email (which
      // re-reads the lead) picks it up. null = no message in the request (the
      // consultations-page button) — leave any saved draft untouched; '' =
      // explicitly cleared — clearKeys forces the empty write through (updateLead
      // otherwise skips empties), so the email falls back to its standard intro.
      if (v.normalized != null) {
        await leadService.updateLead(leadId, { inviteMessage: v.normalized }, { clearKeys: ['inviteMessage'] });
      }
      await leadService.updateLead(leadId, { bookingInvite: 'Send' });
      _leadsQueueCache.at = 0;   // the queue's Invite pill should reflect this promptly
      // The actual email fires async via the Monday webhook and can fail — this
      // note records the TRIGGER only; sendBookingInvite posts the definitive
      // "emailed" / "FAILED" note when the send resolves.
      await postPortalNote(leadId, v.normalized
        ? 'Booking invite triggered from the portal with a personalized message — send in progress.'
        : 'Booking invite triggered from the portal — send in progress.');
      return { ok: true, message: 'The booking invite is being emailed to the client.' };

    case 'webinarEmail': {
      // A lead whose Outcome is "Webinar" (Faran 2026-11-12): the webinar invitation instead of the booking invite.
      // One at a time per lead — a second press while the first is still sending waits, and is then refused unless the
      // person was asked "send it AGAIN?" (the send itself checks this lead's notes inside the lock).
      const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
      const r = await withRecordLock(leadId, async () => {
        const fresh = (await leadService.getLead(leadId)) || lead;   // the outcome and the address as they are now
        return require('./webinarEmailService').send({ leadId, lead: fresh, message: v.normalized.text, again: v.normalized.again, by: byName });
      });
      _leadsQueueCache.at = 0;   // the Leads list's Webinar column shows the send promptly
      return { ok: true, message: r.noted ? `✓ The Webinar email was sent to ${r.to}.` : `✓ The Webinar email was sent to ${r.to} — but the note on the lead could not be saved. Please add an update saying it was sent on ${r.day}.` };
    }

    case 'saveInviteMessage':
      // An explicitly cleared draft persists as the '[cleared]' sentinel — an
      // EMPTY column is indistinguishable from never-drafted, so the AI
      // auto-draft would silently regenerate (and re-persist) text staff just
      // deleted. Hydration maps the sentinel back to '' and sendBookingInvite
      // treats it as "use the standard intro".
      await leadService.updateLead(leadId, { inviteMessage: v.normalized || '[cleared]' });
      return { ok: true, message: '✓ Invite message saved.' };

    case 'resendLinks':
      await require('./consultationService').resendConsultationLinks(leadId);
      await postPortalNote(leadId, 'Meeting + pre-consultation links re-sent to the client.');
      return { ok: true, message: 'The meeting and pre-consultation links have been re-sent to the client.' };

    case 'sendConsultAgreement': {
      const r = await require('./consultAgreementService').sendConsultAgreement(leadId);
      if (r.alreadySigned) {
        return { ok: true, message: 'The consultation agreement is already signed — nothing was re-sent.', url: r.url };
      }
      const viaEsign = r.via === 'documenso';
      await postPortalNote(leadId, viaEsign
        ? 'Initial consultation agreement sent for e-signature (Documenso) — signing auto-records on this lead.'
        : 'Initial consultation agreement emailed to the client.');
      return { ok: true, message: viaEsign
        ? 'The consultation agreement has been sent for e-signature — signing records automatically.'
        : 'The initial consultation agreement has been emailed to the client.', url: r.url };
    }

    case 'sendConsultationPackage': {
      const again = !!(v.normalized && v.normalized.again);
      if (require('./consultationService').packageAlreadySent(lead) && !again) {
        const e = new Error(`This client already received the consultation package${String(lead.consultAgreementSent || '').trim() ? ` on ${String(lead.consultAgreementSent).trim()}` : ' (a signing request was already issued)'}. Reload the page — the button then asks whether to send it AGAIN.`);
        e.badRequest = true; throw e;
      }
      // A "Record payment" save still writing the booking / meeting goes first; then the
      // gate re-checks from a fresh read (an automatic send may be finishing right now).
      const r = await require('./consultationService').sendConsultationPackage(leadId, { again });
      const viaEsign = r.via === 'documenso';
      await postPortalNote(leadId, r.alreadySigned
        ? 'Consultation package re-sent to the client (booking details + pre-consult form + the complete-before-your-consultation note). The consultation agreement is ALREADY SIGNED — no signature was requested; the email includes their signed-copy link.'
        : viaEsign
        ? 'Consultation package emailed to the client (booking details + pre-consult form + agreement + the complete-before-your-consultation note) — the agreement also went out for e-signature (Documenso); signing auto-records on this lead.'
        : 'Consultation package emailed to the client (booking details + pre-consult form + agreement + the complete-before-your-consultation note).');
      const base = r.alreadySigned
        ? 'The consultation email has been re-sent. The agreement is already signed, so no new signature was requested.'
        : viaEsign
        ? 'The consolidated consultation email has been sent — the agreement also went out for e-signature, so signing records automatically.'
        : 'The consolidated consultation email (details, pre-consult form & agreement) has been sent to the client.';
      // Delivered, but Monday refused the record: say so, or the page keeps
      // reading "not sent" and someone sends it again.
      const message = r.stampFailed
        ? `${base} HOWEVER the Sent date could not be saved in Monday (${r.stampFailed}) — please set "Consult Agreement Sent" to today by hand. Do not re-send.`
        : base;
      return { ok: true, message, url: r.url, ...(r.stampFailed ? { stampFailed: r.stampFailed } : {}) };
    }

    case 'consultantSignAgreement': {
      const r = await consultAgreementService.startConsultCountersign(leadId);
      if (r.alreadySigned) {
        return { ok: true, message: 'The consultant has already countersigned this agreement — nothing to do.' };
      }
      if (!r.resumed) {
        await postPortalNote(leadId, 'RCIC countersign envelope issued (Documenso) over the client-signed consultation agreement — completion auto-records and emails the client their fully signed copy.');
      }
      return { ok: true, signUrl: r.signUrl || '', message: r.signUrl
        ? (r.resumed ? 'The countersign envelope was already out — opening the signing page.' : 'Countersign envelope issued — opening the signing page.')
        : (r.resumed ? 'The countersign envelope is already out — the signing link is in the consultant\'s email (Documenso).' : 'Countersign envelope issued — the signing link has been emailed to the consultant (Documenso).') };
    }

    case 'consultantSignRetainer': {
      const r = await require('./retainerCountersignService').startRetainerCountersign(leadId);
      if (r.alreadySigned) {
        return { ok: true, message: 'The consultant has already countersigned this retainer — nothing to do.' };
      }
      if (!r.resumed) {
        await postPortalNote(leadId, 'RCIC countersign envelope issued (Documenso) over the client-signed retainer agreement — completion auto-records and emails the client their fully signed copy.');
      }
      return { ok: true, signUrl: r.signUrl || '', message: r.signUrl
        ? (r.resumed ? 'The countersign envelope was already out — opening the signing page.' : 'Countersign envelope issued — opening the signing page.')
        : (r.resumed ? 'The countersign envelope is already out — the signing link is in the consultant\'s email (Documenso).' : 'Countersign envelope issued — the signing link has been emailed to the consultant (Documenso).') };
    }

    case 'saveRetainerSelections': {
      const s = v.normalized;
      // Canonical case-type / sub-type enforcement: the SAME vocabulary must flow
      // retainer panel → lead → Client Master → checklist/questionnaire seeding
      // (a free-typed sub-type silently matches no checklist variant). The canon
      // is the live Client Master registry with config fallback — the same source
      // the direct-client form and the pickers' options endpoint use.
      // ABSENT ≠ blank: the panel omits these fields when its options never
      // loaded (or a legacy value is displayed) — an omitted field must leave the
      // stored value untouched, never clear it.
      const subTypeProvided = s.subType != null;
      const canon = await directCaseTypeLabels();
      if (s.caseType && !canon.caseTypes.includes(s.caseType)) {
        const e = new Error(`"${s.caseType}" is not a canonical case type — pick one from the list.`);
        e.badRequest = true; throw e;
      }
      // `lead` is already in scope (loaded at the top of applyAction) — the
      // validation input must never come from a second read that can fail.
      const effectiveCaseType = (s.caseType || lead.confirmedCaseType || lead.caseTypeInterest || '').trim();
      // Legacy leads can carry a case type that predates the canon — their
      // stored sub-type passes through untouched until staff confirm a
      // canonical case type; only canonical types get strict sub-type rules.
      const knownCase = canon.caseTypes.includes(effectiveCaseType);
      const subs = canon.subTypesByCase[effectiveCaseType] || [];
      if (subTypeProvided && s.subType && knownCase && subs.length && !subs.includes(s.subType)) {
        const e = new Error(`"${s.subType}" is not a known sub-type of ${effectiveCaseType} — pick one from the list.`);
        e.badRequest = true; throw e;
      }
      if (subTypeProvided && knownCase && !subs.length) s.subType = ''; // no variants — nothing to store
      // Writes ONLY inert columns — NOT retainerFee/outcome/retainerSigned, so
      // saving the plan never re-fires the retainer-agreement / payment
      // automations (confirmedCaseType has no webhook consumers — verified).
      // clearKeys = the fields a consultant may blank/deselect, so clearing them in
      // the UI actually erases the stored value instead of leaving it stale.
      await leadService.updateLead(leadId, {
        ...(s.caseType ? { confirmedCaseType: s.caseType } : {}),
        selectedTemplate:   s.template,
        selectedScopeAnnex: s.annexCode,
        ...(subTypeProvided ? { selectedSubType: s.subType || '' } : {}),
        govFee:             (s.govFeeDollars != null) ? s.govFeeDollars : '',
        advertisementFee:   (s.adFeeDollars != null && s.adFeeDollars > 0) ? s.adFeeDollars : '',
        retainerHstRate:    (s.hstRate != null) ? String(s.hstRate) : '13',
        retainerWithRprf:   s.withRprf ? 'Yes' : 'No',
        retainerMilestones: JSON.stringify(s.milestones || []),
        retainerFamilyMembers: JSON.stringify(s.familyMembers || []),
        inviterName: s.inviterName || '', inviterAddress: s.inviterAddress || '', inviterPhone: s.inviterPhone || '', inviterEmail: s.inviterEmail || '',
        empRepName: s.empRepName || '', empCompanyName: s.empCompanyName || '', empCompanyAddress: s.empCompanyAddress || '',
        empCompanyPhone: s.empCompanyPhone || '', empRepPhone: s.empRepPhone || '', empRepEmail: s.empRepEmail || '',
      }, { clearKeys: [
        ...(subTypeProvided ? ['selectedSubType'] : []),
        'govFee', 'advertisementFee',
        'inviterName', 'inviterAddress', 'inviterPhone', 'inviterEmail',
        'empRepName', 'empCompanyName', 'empCompanyAddress', 'empCompanyPhone', 'empRepPhone', 'empRepEmail',
      ] });
      await postPortalNote(leadId, agreementSent
        ? `⚠ <b>Retainer plan AMENDED after the agreement was sent</b> — template ${s.template}, scope annex ${s.annexCode}, fee $${centsToMoney(s.feeCents)}. The sent agreement may state different terms.`
        : `Retainer plan saved — template ${s.template}, scope annex ${s.annexCode}, fee $${centsToMoney(s.feeCents)}.`);
      // Pay-with-agreement (D2): the first payment changed while the client holds a payment email for another
      // amount — the client is sent nothing; staff get a note to re-issue. (A fee edit gets it from the fee webhook.)
      if (agreementSent && require('./payAtSend').enabled()) {
        try { await require('./payAtSend').noteIfHeldAmountStale(await leadService.getLead(leadId)); }
        catch (err) { console.warn(`[Consultant] held-amount check failed for lead ${leadId}: ${err.message}`); }
      }
      return { ok: true, message: agreementSent ? 'Retainer plan amended — a staff note was recorded.' : 'Retainer plan saved.' };
    }

    case 'setConsultant': {
      // The booking page reads the pin live (resolveConsultant) — but once a
      // slot is BOOKED the consultation sits on a real calendar; changing the
      // pin then would only make the record lie.
      // One exception (step 2): a direct consultation held by a consultant who is not an RCIC may
      // move to an RCIC — Retain needs one, and the app holds no calendar booking for it.
      const directToRcic = isDirectConsult(lead) && !!v.normalized
        && require('../../config/consultantRouting').isUnknownConsultant(lead.assignedConsultant);
      // A cancelled consultation is on nobody's calendar (its time stays on the record): the consultant may change.
      if (!directToRcic && (lead.bookingStatus || '').trim() !== 'Cancelled' && ((lead.bookedSlot || '').trim() || (lead.bookingStatus || '').trim() === 'Booked')) {
        const e = new Error('Already booked — the consultation is on the assigned consultant\'s calendar. Cancel/rebook to change it.');
        e.badRequest = true; throw e;
      }
      if (directToRcic) {
        await leadService.updateLead(leadId, { assignedConsultant: v.normalized });
        const byName = (actor && actor.verified && String(actor.name || '').trim()) ? String(actor.name).trim().slice(0, 60) : who;
        await postPortalNote(leadId, `Consultant changed from ${escHtmlNote(String(lead.assignedConsultant || '').trim())} to ${escHtmlNote(v.normalized)}${byName ? ` by ${escHtmlNote(byName)}` : ''} (direct consultation — Retain needs an RCIC).`);
        invalidateLeadsQueue();
        return { ok: true, message: `✓ Consultant changed to ${v.normalized}.` };
      }
      await leadService.updateLead(leadId, { assignedConsultant: v.normalized }, { clearKeys: ['assignedConsultant'] });
      await postPortalNote(leadId, v.normalized
        ? `Consultant set to ${v.normalized} — the booking link will offer their calendar and fees.`
        : 'Consultant selection cleared — automatic routing applies again.');
      return { ok: true, message: v.normalized ? `✓ Consultation will be with ${v.normalized}.` : '✓ Back to automatic routing.' };
    }

    case 'changeDirectTime':
      return require('./directConsultService').changeTime({ leadId, lead, value: v.normalized, actor, who });

    // "✎ Edit" on the Case status card (2026-12-23): Booking status and the consultation date, one write + a note.
    // Under the Record payment lock, so it never races a payment save, and from a fresh read inside it.
    case 'editConsultStatus':
      return withRecordLock(leadId, () => require('./consultStatusEditService').apply({
        leadId, n: v.normalized, who, actor,
        deps: { leadService, postPortalNote, escHtmlNote, invalidateLeadsQueue: () => module.exports.invalidateLeadsQueue(), consultAgreementService },
      }));

    case 'reissueRetainer': {
      // Void the UN-SIGNED envelope and send a fresh agreement with the
      // CURRENT plan — the designed recovery for a typo'd signer email, a
      // renegotiated fee, or any post-send modification (meeting 2026-08-13).
      if (!agreementSent) {
        const e = new Error('Nothing to re-issue — no agreement has been sent. Use “Retain & send agreement”.');
        e.badRequest = true; throw e;
      }
      {
        // Never void the client's live agreement when the fresh one could not go out (2026-11-04).
        const blocker = require('./retainerService2').sendBlocker(lead);
        if (blocker) { const e = new Error(blocker.replace('Nothing was changed.', 'The agreement already sent was NOT voided.')); e.badRequest = true; throw e; }
      }
      const r = (await require('./retainerService2').voidAndReissueRetainer(leadId)) || {};
      if (r.status === 'not-retain' && !r.reissued) {
        const e = new Error(`Nothing was voided — the outcome is ${r.outcome ? `“${r.outcome}”` : 'not set'}, and a fresh agreement goes out only for “Retain”. If the client is being retained, set the Outcome to Retain on the Lead Board in Monday (no new agreement is sent — one is already on record), then re-issue.`);
        e.badRequest = true; throw e;
      }
      switch (r.status) {
        case 'sent':
          await postPortalNote(leadId, '🔄 Retainer agreement re-issued — the old envelope was voided and a fresh agreement emailed.');
          return { ok: true, message: `✓ Old agreement voided${r.oldEnvelopeActive ? ' (Documenso could not cancel the old links — tell the signers to use the NEW email only)' : ''} — fresh agreement emailed with the current details.` };
        case 'already-signed': {
          const e = new Error('The client has already signed — a signed agreement cannot be voided from here. Record changes with “Amend”.');
          e.badRequest = true; e.locked = true; throw e;
        }
        case 'not-sent': {
          const e = new Error('Nothing to re-issue — no agreement is on record as sent.');
          e.badRequest = true; throw e;
        }
        case 'coalesced':
          return { ok: true, message: 'A re-issue is already running for this client — give it a moment, then refresh.' };
        case 'held':
          return { ok: true, message: `Old agreement voided, but the new one is HELD — the plan isn’t complete: ${(r.warnings || []).join(' · ')}. Fix these, save, and click “Retain & send agreement”.` };
        case 'held-cosigner':
          return { ok: true, message: `Old agreement voided, but the new one is HELD — ${r.reason || 'the co-signer details are incomplete'}. Fix them, save, and click “Retain & send agreement”.` };
        case 'no-email':
          return { ok: true, message: 'Old agreement voided, but the new one was NOT sent — no client email on file. Add it, then click “Retain & send agreement”.' };
        default:
          return { ok: true, message: `Old agreement voided; the new send reported "${r.status || 'unknown'}${r.reason ? ` — ${r.reason}` : ''}". Check the note on the lead, then use “Retain & send agreement” if needed.` };
      }
    }

    default: {
      const e = new Error('Unknown action.'); e.badRequest = true; throw e;
    }
  }
}

/**
 * Assemble the retainer plan for the portal panel: the system's suggestion
 * merged with any saved selections, plus the option lists the UI needs.
 * @throws {Error} .notFound if the lead is missing
 */
async function getRetainerPlan(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  const { caseStage, caseRef } = await readCaseCells(lead.clientMasterItemId);
  return buildRetainerPlanResponse(lead, { currentCaseStage: caseStage, caseRef });
}

/**
 * Render a preview PDF from the consultant's current (unsaved) selections.
 * Costs one CloudConvert conversion. @returns {Promise<{buffer:Buffer, filename:string}>}
 * @throws {Error} .badRequest on malformed selections, .notFound on missing lead
 */
async function previewRetainerPdf(leadId, value) {
  const sel = parseSelections(value);
  if (!sel) { const e = new Error('Provide valid retainer selections.'); e.badRequest = true; throw e; }
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }

  const plan = buildRetainerPlan(lead, sel);
  if (!plan.ready) {
    const e = new Error(plan.warnings.join(' · ') || 'The retainer plan is incomplete — fill it in before previewing.');
    e.badRequest = true; throw e;
  }
  const { milestoneAnnexFromPlan } = require('./retainerPlanBuilder');
  const buffer = await require('./retainerDocService').generate({
    template: plan.template, data: plan.mergeData, annexId: plan.annex.id,
    milestoneAnnex: milestoneAnnexFromPlan(plan),
  });
  return { buffer, filename: `retainer-${leadId}-preview.pdf` };
}

/**
 * Render a preview PDF of the Initial Consultation agreement (read-only).
 * @throws {Error} .notFound on missing lead
 */
async function previewConsultAgreement(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  const buffer = await require('./consultAgreementService').generateConsultAgreementPdf(lead);
  return { buffer, filename: `consult-agreement-${leadId}.pdf` };
}

/**
 * The SIGNED consultation agreement PDF (client-signed; fully signed once the
 * RCIC countersigns — the newest state wins).
 * @throws {Error} .notFound on missing lead / no signed copy retrievable
 */
async function getSignedConsultAgreementPdf(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  const buffer = await require('./consultAgreementService').getSignedConsultPdf(lead);
  if (!buffer) { const e = new Error('No signed copy is available yet — the signed PDF could not be retrieved from OneDrive or Documenso.'); e.notFound = true; throw e; }
  return { buffer, filename: `consult-agreement-SIGNED-${leadId}.pdf` };
}

/** The SIGNED retainer PDF (client-signed; fully signed once the RCIC countersigns). */
async function getSignedRetainerAgreementPdf(leadId) {
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Lead not found'); e.notFound = true; throw e; }
  const buffer = await require('./retainerCountersignService').getSignedRetainerPdf(lead);
  if (!buffer) { const e = new Error('No signed copy is available yet — the signed PDF could not be retrieved from OneDrive or Documenso.'); e.notFound = true; throw e; }
  return { buffer, filename: `retainer-agreement-SIGNED-${leadId}.pdf` };
}

// ─── Direct retainer client (walk-in / referral — no booking, no consultation) ─
//
// The retainer chain has no booking/consultation gate, but a hand-made lead
// misses everything the intake pipeline wires up. This creates a FULLY-wired
// lead in one step: token + OneDrive folder (createLead), pinned consultant
// (agreement signatory + "Retained by"/RBAC), confirmed case type (handoff
// auto-resolves it → case ref + checklist seed at first payment instead of
// silently no-opping), and the "Direct Retainer" source tag that keeps the KPI
// funnel honest and stops the retainer send stamping a false "Consulted".

// The OLD marker (Source / Reference "Direct Retainer", before 2026-11-04). New direct
// clients keep their real source and are marked in their own column — always ask
// isDirectClient(), which knows both.
const { isDirectClient, shownSource: directShownSource, MARK: DIRECT_MARK } = require('../utils/directClient');
const DIRECT_SOURCE = require('../utils/directClient').LEGACY_SOURCE;

// ─── "Mark retainer signed" on a direct-retainer client (option B, 2026-12-08) ─
// The RAW outcome, not canonicalOutcome() (which turns unknown text into '' and
// would unlock it); "Webinar" reads as a blank outcome, so it is checked apart.
function directSignBlankOutcome(lead) {
  return String((lead && lead.outcome) || '').trim() === '' && String((lead && lead.webinar) || '').trim() !== 'Yes';
}
/** PURE — why a direct client with an outcome that is set (not Retain) cannot be marked signed.
 *  The app has no "clear outcome" control (the outcome action takes the labels only), so it says where. */
function directSignRefusal(lead) {
  const webinar = String(lead.webinar || '').trim() === 'Yes';
  const shown = webinar ? 'Webinar' : String(lead.outcome || '').trim();
  const where = webinar
    ? 'clear the Webinar cell on this client’s row in Monday (the app cannot clear it here) and click again. '
    : 'clear the Outcome cell on this client’s row in Monday (the app cannot clear it here) and click again. ';
  const notWanted = !webinar && canonicalOutcome(shown) === OUTCOME_NOT_WANTED
    ? 'They are also on the Not Wanted list — remove them from that list too if they are now a client. ' : '';
  return `This client’s outcome is “${shown}”. If they have signed the retainer, ${where}${notWanted}` +
    'Do not set it to “Retain” for this — that can email them a new agreement.';
}
/** PURE — the refusal text when an app-sent e-sign agreement still waits for the client ('' when none). */
function directPendingEsign(lead) {
  const rc = require('./retainerCountersignService').parseRetainerCountersign(lead);
  if (!String(lead.retainerSent || '').trim() || !String(rc.clientEnvelopeId || '').trim() || rc.clientSignedVia === 'documenso') return '';
  return `An e-sign retainer agreement sent on ${String(lead.retainerSent).trim()} is still waiting for this client’s signature. ` +
    'When they sign it, the app records it by itself — nothing to click. If they signed a paper copy instead, set the outcome to “Retain” ' +
    '(no new agreement goes out, because one was already sent) and click again.';
}
/** PURE — where a direct client stands on payment when marked signed (lead as read, with the signed date). */
function directSignState(lead) {
  const ms = require('./milestonePaymentService');
  const first = (ms.parsePayments(lead) || {})[0] || {};
  const hasEmail = !!String(lead.email || '').trim();
  if (String(lead.retainerPaid || '').trim() || first.status === 'paid') {
    const gate = require('./caseGateService').signatureGateForLead(lead);
    return { kind: gate.missing.includes('RCIC countersignature') ? 'paid-countersign' : 'paid', hasEmail };
  }
  const row = ms.scheduleRows(lead)[0];
  if (!row || !(row.totalCents > 0)) return { kind: 'no-fee', hasEmail };
  if (first.status === 'partial') return { kind: 'partial', hasEmail };
  // Pay-with-agreement (P14): a request whose email did not go out is sent again at signing — say so.
  if (first.status === 'requested' && first.emailed === false && hasEmail && require('./payAtSend').enabled()) return { kind: 'requested-not-emailed', hasEmail };
  if (first.status === 'requested') return { kind: 'requested', hasEmail };
  const dollars = (Math.round(row.totalCents) / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
  return { kind: hasEmail ? 'request' : 'request-no-email', hasEmail, dollars };
}
/** PURE — what really happens after a direct client is marked signed (lead as read at the click, with the new date). */
function directSignedMessage(lead) {
  const st = directSignState(lead);
  switch (st.kind) {
    case 'paid-countersign':
      return 'Retainer marked signed. The payment is already recorded; the case starts as soon as the consultant countersigns.';
    case 'paid':
      return 'Retainer marked signed. The payment is already recorded, so onboarding starts: the case moves to Document Collection and the client gets the “Your case is ready” email (checklist + questionnaire) in a minute or two. No payment request is sent.' +
        (st.hasEmail ? '' : ' There is no client email on this record — check the case has one, or the “Your case is ready” email cannot go out.');
    case 'no-fee':
      return 'Retainer marked signed. No retainer fee is set, so no payment request was sent — enter the “Retainer Fee (CAD)” and the first payment request is emailed to the client automatically. Their case starts once you record that payment.';
    case 'partial':
      return 'Retainer marked signed. Part of the first payment is already recorded, so no payment request is sent — record the balance when it arrives. Their case starts once the first payment is fully recorded.';
    case 'requested':
      return 'Retainer marked signed. The first payment request was already emailed to the client, so no new email goes out. Their case starts once you record that payment.';
    case 'requested-not-emailed':
      return require('./payAtSendTexts').DIRECT_SIGNED_NOT_EMAILED;
    case 'request-no-email':
      return `Retainer marked signed. There is no client email, so the first payment request (${st.dollars} by e-transfer) is NOT emailed — the e-transfer details will be in a note on the lead; give them to the client yourself. Their case starts once you record that payment.`;
    default:
      return `Retainer marked signed. The first payment request (${st.dollars} by e-transfer) is being emailed to the client. Their case starts once you record that payment.`;
  }
}
/** PURE — the same, said BEFORE the click (the record page's confirm): which of the two happens for THIS client. */
function directSignPreview(lead) {
  const st = directSignState({ ...lead, retainerSigned: lead.retainerSigned || 'today' });
  const desk = ' If they already paid (for example at the desk), press Cancel and record the payment first.';
  switch (st.kind) {
    case 'paid-countersign':
      return 'The payment is already recorded; the case starts as soon as the consultant countersigns. No payment request is sent.';
    case 'paid':
      return 'The payment is already recorded, so onboarding starts: the case moves to Document Collection and the client gets the “Your case is ready” email. No payment request is sent.';
    case 'no-fee':
      return 'No payment is recorded and no retainer fee is set, so no payment request is sent now.' + desk;
    case 'partial':
      return 'Part of the first payment is recorded, so no payment request is sent. The case starts once the first payment is fully recorded.';
    case 'requested':
      return 'The first payment request was already emailed, so no new email goes out. The case starts once you record that payment.' + desk;
    case 'requested-not-emailed':
      return require('./payAtSendTexts').DIRECT_PREVIEW_NOT_EMAILED + desk;
    case 'request-no-email':
      return `No payment is recorded. There is no client email, so the first payment request (${st.dollars} by e-transfer) goes in a note on the lead for you to pass on.` + desk;
    default:
      return `No payment is recorded, so the first payment request (${st.dollars} by e-transfer) will be emailed to ${String(lead.email).trim()}.` + desk;
  }
}
const { isDirectConsult } = require('../utils/directConsult');   // a hand-added consultation (step 2) — never on the Leads list

// ─── Staff-entered lead (phone-in — meeting 2026-08-13 "direct leads") ────────
//
// A caller Melanie takes down by hand becomes a NORMAL funnel lead with the
// full intake wiring createLead provides (access token + OneDrive folder) but
// NO case, NO consultant pin, NO retainer intent — the regular booking-invite
// and pre-consultation machinery takes over from the lead's detail page.
// Source options are the EXISTING board labels only (no label minting): the
// "Source / Reference" list in config/leadSources.js (team meeting 2026-11-04 —
// it added Website, the social sites, the referral kinds and three named
// referrers; each one was added as a Monday label first). The three named
// referrers were taken off the list on 2026-11-12 (their labels stay on Monday).
const LEAD_SRC = require('../../config/leadSources');
const STAFF_LEAD_SOURCES = LEAD_SRC.LEAD_SOURCES;
// The same list on the lead page's Edit basics box (Website is in it).
const BASIC_SOURCES = LEAD_SRC.LEAD_SOURCES;
// Lead Board "Preferred contact" dropdown labels (a hint, not consent) — same list as the website form.
const PREFERRED_CONTACT = Object.freeze(['Email', 'Phone', 'WhatsApp']);
// "Added by staff" for the lead page's Intake archive line: every staff choice
// except Website (a website lead with no archive found reads "Not found").
// A source no longer offered (config RETIRED_LEAD_SOURCES) was still a staff choice when it was picked.
const isStaffSource = (src) => { const s = String(src || '').trim(); return s !== 'Website' && (STAFF_LEAD_SOURCES.includes(s) || LEAD_SRC.RETIRED_LEAD_SOURCES.includes(s)); };

/**
 * Where the client is now (Add-lead group, 2026-10-15): it decides the HST on
 * the consultation fee (no HST for a non-blank, non-Canada country). Stored the
 * same way as the public intake form: Yes → country 'Canada'; No → a country
 * from the list. Used by Add lead and the lead page.
 * @returns {{ok:true, insideCanada:'Yes'|'No', country:string} | {ok:false, error:string}}
 */
function normalizeLeadLocation({ inCanada, country } = {}) {
  const yn = String(inCanada == null ? '' : inCanada).trim();
  if (yn !== 'Yes' && yn !== 'No') return { ok: false, error: 'Answer "In Canada now?" — it decides whether HST is charged on the consultation fee. (Reload the page if you don\u2019t see the question.)' };
  if (yn === 'Yes') return { ok: true, insideCanada: 'Yes', country: 'Canada' };
  const c = String(country == null ? '' : country).trim();
  if (!require('../../config/countries').isListedCountry(c)) return { ok: false, error: 'Choose the country the client is in now from the list.' };
  return { ok: true, insideCanada: 'No', country: c };
}

async function createStaffLead(payload = {}, { actor = null } = {}) {
  const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
  const fullName         = clean(payload.fullName, 120);
  const email            = clean(payload.email, 200);
  const phone            = clean(payload.phone, 40);
  const sourceChannel    = clean(payload.sourceChannel, 30);
  const caseTypeInterest = clean(payload.caseTypeInterest, 100);
  const note             = clean(payload.note, 2000);
  const address          = clean(payload.residentialAddress, 500);
  const allowDuplicate   = payload.allowDuplicate === true;

  const bad = (m) => { const e = new Error(m); e.badRequest = true; throw e; };
  // Required (team meeting, Faran 2026-11-04): the full name, an email OR a
  // phone number (one of the two is enough — a screenshot often has only the
  // number), and how they reached us. Everything else — address, where the
  // client is, who added it, the case type, the note — can come later on the
  // lead page. What IS given must make sense. (No email = no booking invite
  // until one is added; no address = the consultation package waits for it;
  // no location = HST.) Until 2026-11-04 only the name was required.
  if (!fullName) bad('Full name is required.');
  if (!email && !phone) bad('Enter an email or a phone number — one of the two is required.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('That email doesn’t look right — fix it or leave it empty.');
  if (phone && phone.replace(/\D/g, '').length < 7) bad('That phone number is too short — fix it or leave it empty.');
  // The source is a REAL choice now (no silent "Phone" default): existing board labels only.
  if (!STAFF_LEAD_SOURCES.includes(sourceChannel)) bad('Choose the source / reference from the list.');
  // Its second answer (2026-11-04): Employee Referral → which employee (from the list);
  // Existing Client / Client Referral → which client (picked from the old Consultations
  // board, or typed). Saved in the lead's "Referred By" column; '' for any other source.
  const ref = LEAD_SRC.checkReferral(sourceChannel, payload.referredBy);
  if (!ref.ok) bad(ref.error);
  const referredBy = ref.referredBy;
  const referredFrom = payload.referredFrom === 'list' ? 'list' : 'typed';
  // Preferred contact (optional hint, not consent): one of the board's labels or nothing.
  const preferredContact = clean(payload.preferredContact, 20);
  if (preferredContact && !PREFERRED_CONTACT.includes(preferredContact)) bad('Choose the preferred contact from the list (or leave it empty).');
  if (caseTypeInterest) {
    const canon = await directCaseTypeLabels();
    if (!canon.caseTypes.includes(caseTypeInterest)) bad(`"${caseTypeInterest}" is not a canonical case type — pick one from the list.`);
  }
  // Where the client is now — it sets the HST on the consultation fee (Melanie's
  // rule, 2026-08-24). Asked before any duplicate / Not Wanted stop, so a missing
  // answer is the first thing staff see.
  const askedLoc = String(payload.inCanada == null ? '' : payload.inCanada).trim() !== '';
  const loc = askedLoc ? normalizeLeadLocation({ inCanada: payload.inCanada, country: payload.currentCountry }) : { ok: true, insideCanada: '', country: '' };
  if (!loc.ok) bad(loc.error);
  // The deadline (team meeting 2026-11-05): optional on this form — it is asked for real when the
  // client is retained (the direct-retainer form, the consultation outcome Retain).
  const DL = require('./deadlineService');
  const dl = DL.validate(payload, { required: false });
  if (!dl.ok) bad(dl.error);
  // Who added it → the Lead Owner (Faran 2026-10-15): the Monday sign-in when
  // there is one (matched to the roster name), else the name picked in the form.
  const roster = require('../../config/portalStaff');
  const signedIn = !!(actor && actor.verified && String(actor.name || '').trim());
  const addedBy = signedIn ? roster.rosterNameFor(actor.name) : clean(payload.addedBy, 60);
  if (!signedIn && addedBy && !roster.onRoster(addedBy)) bad('Choose your name in "Added by" from the list (or leave it empty).');

  // The Not Wanted list (point 5): checked on EVERY submit, including "create
  // anyway" — a warning, never a block. First submit with a hit → 409 so staff
  // see it before the lead exists; the re-submit creates and the lead gets a note.
  const blacklist = await require('./blacklistService').check({ email, phone });

  // Same duplicate contract as the direct-client modal: matches without an
  // explicit staff choice → 409 with the matches payload; "create anyway"
  // re-submits with allowDuplicate.
  if (!allowDuplicate) {
    // Via module.exports — the tests' stub seam for the matcher.
    const matches = await module.exports.findClientMatches({ email, phone }).catch(() => null);
    if ((matches && (matches.leads.length || matches.cases.length || matches.clients.length)) || blacklist.hit) {
      const e = new Error(blacklist.hit ? 'This person is on the Not Wanted list.' : 'This email/phone already exists in the system.');
      e.conflict = true; e.matches = matches || { leads: [], cases: [], clients: [] }; e.blacklist = blacklist; throw e;
    }
  }

  const lead = await leadService.createLead({
    fullName, sourceChannel,
    // AT creation (a text column — no label risk): a follow-up write can fail unseen and lose it.
    ...(referredBy ? { referredBy } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(address ? { residentialAddress: address } : {}),
    ...(loc.country ? { country: loc.country } : {}),   // text column, AT creation: an invite sent at once already prices the HST right
    ...(dl.actualDeadline ? { actualDeadline: dl.actualDeadline } : {}),            // dates AT creation (no label risk)
    ...(dl.promisedSubmissionDate ? { promisedSubmissionDate: dl.promisedSubmissionDate } : {}),
    ...(addedBy ? { leadOwner: addedBy } : {}),
    ...(note ? { situationDescription: note } : {}),
  });
  // The interest dropdown's board vocabulary is the intake's coarse label set —
  // canonical labels do NOT exist there and create_item has no label minting,
  // so a canon pick inside createLead would fail the whole creation. Carry it
  // in a follow-up updateLead instead, whose mutation auto-creates labels —
  // the SAME sanctioned path createDirectClient uses for confirmedCaseType.
  // Status / dropdown values follow via updateLead (create_item mints no labels).
  const follow = { ...(loc.insideCanada ? { insideCanada: loc.insideCanada } : {}), ...(caseTypeInterest ? { caseTypeInterest } : {}), ...(dl.type ? { deadlineType: dl.type } : {}), ...(preferredContact ? { preferredContact } : {}) };
  if (Object.keys(follow).length) {
    await leadService.updateLead(lead.id, follow)
      .catch((err) => console.warn(`[Leads] follow-up write (In Canada / case type) failed for staff lead ${lead.id}: ${err.message} — the lead itself is created`));
  }
  const missing = [];
  if (!email) missing.push('email (the booking invite needs it)');
  if (!phone) missing.push('phone');
  if (!address) missing.push('residential address (the consultation agreement prints it)');
  if (!loc.insideCanada) missing.push('where the client is now (HST is charged on the consultation fee until it is set)');
  if (dl.blank) missing.push('the deadline — real or imaginary, and the date (asked again when the client is retained)');
  await postPortalNote(lead.id,
    `Lead added${addedBy ? ` by ${escHtmlNote(addedBy)}` : ''}${signedIn ? ' (signed in with Monday)' : ''} — source / reference: ${escHtmlNote(sourceChannel)}` +
    `${referredBy ? ` (referred by ${escHtmlNote(referredBy)}${LEAD_SRC.referralKind(sourceChannel) === 'client' ? (referredFrom === 'list' ? ', picked from the old Consultations board' : ', name typed by hand') : ''})` : ''}` +
    `${caseTypeInterest ? ` — interested in ${escHtmlNote(caseTypeInterest)}` : ''}. ` +
    `${loc.insideCanada === 'Yes' ? 'In Canada now — HST applies to the consultation fee. ' : loc.insideCanada === 'No' ? `Outside Canada now (${escHtmlNote(loc.country)}) — no HST on the consultation fee. ` : ''}` +
    `${missing.length ? `Still to add on this page: ${missing.join('; ')}. ` : ''}` +
    'Next: send the booking invite from this page when they are ready.');
  if (blacklist.hit) await require('./blacklistService').noteOnLead(lead.id, blacklist, 'Staff saw the warning and added this lead anyway.');
  invalidateLeadsQueue(); // the new lead must appear on the next queue load
  return { leadId: String(lead.id), blacklist };
}

/** The client's deadline as the pages show it: the stored answer, its wording, and whether the question is mandatory. */
function deadlineView(lead) {
  const DL = require('./deadlineService');
  const a = DL.fromLead(lead);
  return { ...a, text: DL.describe(a), set: DL.isSet(lead), required: DL.required() };
}

/**
 * Case-type labels for the direct-client form + validation. Prefer the LIVE
 * Client Master canon (the same registry the handoff validates against, so a
 * form-accepted type can never be deferred at handoff for label drift); fall
 * back to the static config when the registry is unreachable. Per-case
 * sub-types only exist in the config mapping.
 */
async function directCaseTypeLabels() {
  const cfg = require('../../config/caseTypes');
  try {
    const live = await require('./caseTypeRegistryService').getCaseTypes();
    if (Array.isArray(live) && live.length) {
      const subTypesByCase = {};
      for (const ct of live) subTypesByCase[ct] = cfg.SUB_TYPES_BY_CASE[ct] || [];
      return { caseTypes: live, subTypesByCase };
    }
  } catch (_) { /* registry unreachable — static config below */ }
  return { caseTypes: cfg.CASE_TYPE_LABELS, subTypesByCase: cfg.SUB_TYPES_BY_CASE };
}

/**
 * A lead's newly-filled email / phone onto its case (Client Master) row, which the
 * portal, onboarding and reminder emails read. Only into an EMPTY case email — a case
 * that already holds another address is never overwritten from here (it says so).
 * @returns {Promise<{copied: string[], problem: string}>}
 */
async function copyContactToCase(cmId, { email = '', phone = '', leadId = '' } = {}) {
  const out = { copied: [], problem: '' };
  if (!cmId || (!email && !phone)) return out;
  const handoff = require('./handoffService');
  const CM_EMAIL = 'text_mm0xw6bp', CM_PHONE = 'phone_mm33zr0c';
  const digits = (x) => { const d = String(x || '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };
  try {
    const d = await mondayApi.query(`query($i:[ID!]){ items(ids:$i){ id board{ id } column_values(ids:["${CM_EMAIL}","${CM_PHONE}"]){ id text } } }`, { i: [String(cmId)] });
    const it = d && d.items && d.items[0];
    if (!it) { out.problem = 'The case could not be found — ask an admin to add it on the case in Monday too.'; return out; }
    const have = (id) => String(((it.column_values || []).find((c) => c.id === id) || {}).text || '').trim();
    const differs = [];
    if (email) {
      if (!have(CM_EMAIL)) {
        await mondayApi.query('mutation($b:ID!,$i:ID!,$c:JSON!){ change_multiple_column_values(board_id:$b, item_id:$i, column_values:$c){ id } }',
          { b: String(it.board.id), i: String(cmId), c: JSON.stringify({ [CM_EMAIL]: email }) });
        out.copied.push('email');
      } else if (have(CM_EMAIL).toLowerCase() !== email.toLowerCase()) differs.push(`email (${have(CM_EMAIL)})`);
    }
    if (phone && handoff.phoneColValue(phone)) {
      if (!have(CM_PHONE)) {
        // Our own write (not the best-effort setClientPhone, which swallows errors): a failure must reach the catch below.
        await mondayApi.query('mutation($b:ID!,$i:ID!,$c:JSON!){ change_multiple_column_values(board_id:$b, item_id:$i, column_values:$c){ id } }',
          { b: String(it.board.id), i: String(cmId), c: JSON.stringify({ [CM_PHONE]: handoff.phoneColValue(phone) }) });
        out.copied.push('phone');
      }
      else if (digits(have(CM_PHONE)) !== digits(phone)) differs.push(`phone (${have(CM_PHONE)})`);
    }
    if (differs.length) out.problem = `The case already has a different ${differs.join(' and ')} — it was left as it is. Ask an admin which one is right.`;
  } catch (err) {
    console.warn(`[Consultant] contact copy to case ${cmId} failed: ${err.message}`);
    out.problem = 'Saved on the lead, but the case could not be updated just now — save it again in a minute.';
  }
  try { require('./dashboardService').invalidateCases(); } catch (_) { /* convenience only */ }
  return out;
}

/**
 * The direct-retainer popup's Notes (Faran 2026-10-28): an update on the client's
 * lead row AND on their case (Client Master) in Monday. Never twice — a re-submit
 * (a lost response, a double click) finds it already on the lead. Best-effort:
 * the client is already created, so a failed note only warns.
 */
async function postDirectClientNotes({ leadId, cmId, notes, actor }) {
  const text = String(notes || '').trim();
  if (!text || !leadId) return { posted: [] };
  const by = actor && actor.verified && String(actor.name || '').trim() ? ` · ${escHtmlNote(String(actor.name).trim().slice(0, 60))}` : '';
  const body = `📝 <b>[Note${by}]</b> ${escHtmlNote(text).replace(/\n/g, '<br>')}`;
  const plain = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  try {
    const d = await mondayApi.query('query($i:[ID!]){ items(ids:$i){ updates(limit:30){ text_body } } }', { i: [String(leadId)] });
    const ups = (d && d.items && d.items[0] && d.items[0].updates) || [];
    if (ups.some((u) => /\[Note/.test(u.text_body || '') && plain(u.text_body).includes(plain(text).slice(0, 300)))) return { posted: [], already: true };
  } catch (_) { /* cannot check — post */ }
  const posted = [];
  for (const id of [leadId, cmId].filter(Boolean).map(String)) {
    try {
      await mondayApi.query('mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }', { id, b: body });
      posted.push(id);
    } catch (err) { console.warn(`[Consultant] direct-client note failed on item ${id}: ${err.message}`); }
  }
  return { posted };
}

async function createDirectClient(payload = {}, { actor = null } = {}) {
  const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
  // Notes (REQUIRED since 2026-11-04 — what the client needs + the amount quoted): kept with their line breaks.
  const notes = String(payload.notes == null ? '' : payload.notes).replace(/\r\n?/g, '\n').trim().slice(0, 2000);
  const fullName    = clean(payload.fullName, 120);
  const email       = clean(payload.email, 200);
  const phone       = clean(payload.phone, 40);
  const caseType    = clean(payload.caseType, 100);
  const caseSubType = clean(payload.caseSubType, 120);
  const consultant  = clean(payload.consultant, 80);
  const address     = clean(payload.residentialAddress, 500);
  // Source / Reference (2026-11-04): how the client reached us — the Add lead list (Walk-in,
  // Instagram, Employee Referral …), saved in Source / Reference itself. That they are a DIRECT
  // client is the app's own marker column ("Direct Retainer Client" = Yes), set here.
  const clientSource = clean(payload.sourceChannel, 30);
  const referredFrom = payload.referredFrom === 'list' ? 'list' : 'typed';
  // Warn-and-link choices (duplicate handling) — staff-explicit, from the modal.
  const linkLeadId      = clean(payload.linkLeadId, 30).replace(/\D/g, '');
  const chosenAccountId = clean(payload.clientAccountId, 30).replace(/\D/g, '');
  const allowDuplicate  = payload.allowDuplicate === true;
  // "New application" flow: the previous case this client's profile was
  // carried from (staff-confirmed in the modal). Drives the previousCaseRef
  // stamp + family-roster carry + questionnaire previous-application prefill.
  const profileSourceCaseRef = /^[A-Z0-9-]{4,30}$/i.test(clean(payload.profileSourceCaseRef, 30))
    ? clean(payload.profileSourceCaseRef, 30) : '';

  // Extras shared by BOTH the link path and the create path when a profile
  // source is present. Family carry is best-effort: the roster lands as the
  // retainer panel's editable draft (the consultant confirms it there before
  // anything materializes to the Family Members board at case-ref time).
  const reuseExtras = {};
  if (profileSourceCaseRef) {
    reuseExtras.previousCaseRef = profileSourceCaseRef;
    try {
      const compAdapter = require('./compositionAdapter');
      const ROLE_TO_TYPE = Object.fromEntries(Object.entries(compAdapter._maps.MEMBER_TYPE_TO_ROLE).map(([t, r]) => [r, t]));
      const comp = await compAdapter.readForCase(profileSourceCaseRef);
      const fam = ((comp && comp.members) || [])
        .filter((m) => m.role !== 'PrincipalApplicant')
        .map((m) => ({
          type: ROLE_TO_TYPE[m.role] || '',
          name: m.name || '',
          dateOfBirth: m.dateOfBirth || '',
          currentStatus: m.currentStatus || '',
          countryOfResidence: m.countryOfResidence || '',
          accompanying: (ROLE_TO_TYPE[m.role] || '') !== 'Sponsor', // sponsors are in Canada already
        }))
        .filter((m) => FAMILY_MEMBER_TYPES.includes(m.type));
      if (fam.length) reuseExtras.retainerFamilyMembers = JSON.stringify(fam);
    } catch (err) {
      console.warn(`[Consultant] family carry from ${profileSourceCaseRef} failed: ${err.message}`);
    }
  }

  const bad = (m) => { const e = new Error(m); e.badRequest = true; throw e; };
  if (fullName.length < 2) bad('The client’s full legal name is required.');
  // An email OR a phone (Faran 2026-11-04 — like Add lead). Without an email the case still
  // opens, and staff see a "no email" caution: the retainer agreement waits for one.
  if (!email && !phone) bad('Enter an email or a phone number — one of the two is required.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('That email doesn’t look right — fix it or leave it empty.');
  // Same rule the Client Master write uses (handoffService.phoneColValue), so a
  // phone that passes here is guaranteed to land on the case row.
  if (phone && !require('./handoffService').phoneColValue(phone)) bad('That phone number doesn’t look right — fix it or leave it empty.');
  // The address is optional now; when given it must be a real one (the agreement prints it).
  if (address && address.length < 5) bad('That address looks too short — enter the full address or leave it empty.');
  if (!LEAD_SRC.LEAD_SOURCES.includes(clientSource)) bad('Choose the source / reference from the list.');
  const ref = LEAD_SRC.checkReferral(clientSource, payload.referredBy);
  if (!ref.ok) bad(ref.error);
  const referredBy = ref.referredBy;
  if (notes.length < 3) bad('Add a note — what the client needs and the amount quoted.');
  // The deadline (team meeting 2026-11-05): REQUIRED here — this client is being retained now. A real
  // deadline with its date, or an imaginary one with the date promised to the client. (DEADLINE_REQUIRED=0
  // makes it optional.) It lands on the case row when the case opens a few lines below.
  const DL = require('./deadlineService');
  const dl = DL.validate(payload, { missingMessage: 'Set the deadline: a real deadline with its date, or imaginary with the submission date promised to the client.' });
  if (!dl.ok) bad(dl.error);
  const labels = await directCaseTypeLabels();
  if (!labels.caseTypes.includes(caseType)) bad('Choose a case type — it generates the case reference and the document checklist.');
  {
    const subs = labels.subTypesByCase[caseType] || [];
    if (caseSubType) {
      // ANY supplied sub-type must belong to the chosen case type — a case type
      // with no sub-types accepts none.
      if (!subs.includes(caseSubType)) bad('That sub-type does not belong to the chosen case type.');
    } else if (subs.length) {
      // REQUIRED when the case type has variants: a blank sub-type blocks the
      // document checklist (multi-variant seeding is refused — see the
      // 2026-CEC-PR-002 pile-up), so collect it up front.
      bad('This case type has checklist variants — choose the Case Sub Type (it drives the document checklist).');
    }
  }
  const { CONSULTANTS } = require('../../config/consultantRouting');
  const consultantNames = Object.values(CONSULTANTS).map((c) => c.name);
  if (!consultantNames.includes(consultant)) bad('Choose the consultant retaining this client — they sign the agreement and own the case.');

  // The Not Wanted list (point 5): a direct client is RETAINED at creation (the
  // case opens now), so this is the moment to warn. Checked on every path; a
  // warning only. With no explicit choice yet, a hit answers 409 like a duplicate
  // so the modal shows it; link / "create anyway" proceed and the lead gets a note.
  const blacklist = await require('./blacklistService').check({ email, phone });
  const noteBlacklist = (id, context) => blacklist.hit ? require('./blacklistService').noteOnLead(id, blacklist, context) : Promise.resolve(false);
  // The case opens at creation, so the warning must be SEEN first: a hit needs
  // the modal's explicit "I have read the warning" (blacklistAck) on EVERY path —
  // link, convert, create anyway (review 2026-10-15: a pre-fetched duplicate
  // choice used to skip it). One tick, never a block.
  if (blacklist.hit && payload.blacklistAck !== true) {
    const m = await findClientMatches({ email, phone }).catch(() => ({ leads: [], cases: [], clients: [] }));
    const e = new Error('This person is on the Not Wanted list — read the warning and tick the box if you mean to set them up anyway.');
    e.conflict = true; e.matches = m; e.blacklist = blacklist; throw e;
  }

  // Staff explicitly chose to LINK an existing lead (warn-and-link modal):
  // convert that lead into the direct-retainer client instead of minting a new
  // one. Only an un-retained, case-less lead is linkable — anything further
  // along already has a case to work in.
  if (linkLeadId) {
    const existing = await leadService.getLead(String(linkLeadId));
    if (!existing) bad('The lead you chose to link no longer exists — refresh and try again.');
    const refusal = convertRefusal(existing);
    if (refusal) bad(refusal.message);
    // The chosen lead must actually BE the person staff just typed — a stale
    // match panel (email edited after the radios rendered) or a mispick must
    // never route the new client into someone else's record.
    const handoffSvc = require('./handoffService');
    const sameEmail = !!(email && existing.email && String(existing.email).trim().toLowerCase() === email.toLowerCase());
    const samePhone = String(existing.phone || '').replace(/\D/g, '').slice(-10) === phone.replace(/\D/g, '').slice(-10) && phone.replace(/\D/g, '').length >= 7;
    const sameName  = handoffSvc.normName(existing.fullName) === handoffSvc.normName(fullName);
    if (!sameEmail && !samePhone && !sameName) {
      bad('The chosen lead does not match the name, email or phone you typed — re-check the duplicate panel and try again.');
    }
    // An email box left EMPTY never clears the lead's email (empty values are not written),
    // so the retainer would quietly go to that address — say so instead (review 2026-11-04).
    const keptEmail = String(existing.email || '').trim();
    if (!email && keptEmail) {
      bad(`This lead already has the email ${keptEmail} — keep it in the Email box, or type the client’s new email. To remove it, change it on the lead page first.`);
    }
    const keptAddress = !address ? String(existing.residentialAddress || '').trim() : '';
    const priorChannel = (existing.sourceChannel || '').trim();
    // A referrer already on the lead (picked on Add lead, or the public form's answer) is KEPT
    // (2026-11-04): the walk-in form's "Referred by" box fills it only when it is empty.
    const priorReferredBy = String(existing.referredBy || '').replace(/\s+/g, ' ').trim();
    const keptReferrer = !!(priorReferredBy && referredBy && priorReferredBy !== String(referredBy).replace(/\s+/g, ' ').trim());
    const linkWiring = {
      // The staff-typed identity is the CURRENT one (they just validated it) —
      // it must win over the lead's stored values, or the retainer would go to
      // a stale email under an old name.
      fullName, email, phone,
      sourceChannel:      clientSource,
      directClient:       DIRECT_MARK,
      confirmedCaseType:  caseType,
      selectedSubType:    caseSubType,
      assignedConsultant: consultant,
      residentialAddress: address,   // '' keeps the lead's own address (empty values are never written)
      ...(priorReferredBy ? {} : { referredBy }),
      conversionStatus:   'Qualified',
      // The deadline typed on the form wins over whatever the lead held (the person retaining them knows);
      // the dates it does NOT carry are cleared below (review 2026-11-06: a stale promised date next to a
      // new real deadline — or an old actual date next to "Imaginary" — left the case row with no deadline).
      ...DL.leadFields(dl).fields,
      ...reuseExtras,
    };
    // A blank answer (the switch off) keeps whatever the lead holds; a real answer clears the dates it lacks.
    const linkClearKeys = dl.blank ? [] : DL.leadFields(dl).clearKeys;
    if (chosenAccountId) linkWiring.clientAccountId = chosenAccountId;
    // Keep how they first reached us (Add-lead group, 2026-10-15) in its own column — once,
    // never overwritten: it says this client was a LEAD first (the KPIs still count them as
    // one; the Retainers list shows "converted from").
    // Only a real LEAD was "a lead first" — an existing direct client (old label or new marker) never is.
    const wasLead = !!priorChannel && !isDirectClient(existing);
    if (wasLead && !String(existing.originalChannel || '').trim()) linkWiring.originalChannel = priorChannel;
    await leadService.updateLead(String(linkLeadId), linkWiring, { clearKeys: linkClearKeys });
    _directQueueCache = { at: 0, rows: null };
    invalidateLeadsQueue(); // the lead just left the funnel — drop it from the funnel queue too
    let caseOpened = false, linkCmId = '';
    try {
      linkCmId = await require('./handoffService').openCaseEarly({ leadId: String(linkLeadId) });
      caseOpened = !!linkCmId;
    } catch (err) {
      console.error(`[Consultant] Early case-open failed for linked lead ${linkLeadId}: ${err.message}`);
    }
    await postPortalNote(String(linkLeadId),
      `Linked as a direct retainer client by staff${wasLead ? ` (originally a “${priorChannel}” lead — kept as ONE client instead of a duplicate)` : ''}. ` +
      `Case type: ${caseType}${caseSubType ? ` / ${caseSubType}` : ''} · Consultant: ${consultant} · Source / reference: ${escHtmlNote(clientSource)}.` +
      (keptReferrer ? ` Referred by kept as “${escHtmlNote(priorReferredBy)}” (the form said “${escHtmlNote(referredBy)}”).` : '') +
      (keptAddress ? ` The address box was empty, so the lead’s address was kept: “${escHtmlNote(keptAddress)}” — it prints on the retainer agreement; check it is current.` : '')).catch(() => {});
    console.log(`[Consultant] Direct client LINKED to existing lead ${linkLeadId} (was "${priorChannel}")`);
    await noteBlacklist(String(linkLeadId), 'Staff saw the warning and set this person up as a direct retainer client anyway.');
    const notesSaved = await postDirectClientNotes({ leadId: String(linkLeadId), cmId: linkCmId || existing.clientMasterItemId, notes, actor });
    return { ok: true, leadId: String(linkLeadId), reused: true, linked: true, caseOpened, blacklist, notesSaved: notesSaved.posted.length };
  }

  // Duplicate guard: a lost response / re-submit must not mint a second lead.
  // Reuse an existing direct-tagged lead with this email AND THE SAME PERSON'S
  // NAME AND THE SAME (or unset) CASE TYPE that hasn't been sent a retainer
  // yet. Each check answers a different question:
  //   name  — a shared family email under a different name is a DIFFERENT
  //           person and must never land on their spouse's record;
  //   type  — the same person retaining for a DIFFERENT case type is a NEW
  //           application (user directive 2026-08-04) — only a same-type
  //           re-submit is the double-click this guard exists for.
  // Runs even under allowDuplicate: "create new anyway" answers the
  // different-person/matter question, and skipping the scan there would drop
  // double-submit protection on exactly the retry path staff are on.
  // MUST scan every match — the same email commonly also exists on an older
  // non-direct lead. Best-effort: a read failure falls through to create.
  try {
    const { normName } = require('./handoffService');
    // By email; a phone-only client (2026-11-04) by the phone's digit forms instead —
    // the lead phone column stores the digits as typed.
    const pd = phone.replace(/\D/g, ''), pBare = pd.length === 11 && pd.startsWith('1') ? pd.slice(1) : pd;
    const matches = email
      ? await leadService.findAllByColumnValue('email', email)
      : [...new Map((await Promise.all([...new Set([pd, pBare, `1${pBare}`])].map((v) => leadService.findAllByColumnValue('phone', v))))
        .flat().map((l) => [String(l.id), l])).values()];
    const reusable = (matches || []).filter((l) => {
      const existingType = String(l.confirmedCaseType || '').trim();
      return isDirectClient(l) &&
        normName(l.fullName) === normName(fullName) &&
        (!existingType || existingType === caseType) &&
        !(l.retainerSent && String(l.retainerSent).trim());
    });
    if (reusable.length) {
      // Newest wins if several exist (highest Monday item id).
      const pick = reusable.sort((a, b) => Number(b.id) - Number(a.id))[0];
      console.log(`[Consultant] Direct client ${email ? `for ${email} ` : '(phone only) '}already exists (lead ${pick.id}) — reusing`);
      await noteBlacklist(pick.id, 'Staff saw the warning and set this person up as a direct retainer client anyway.');
      const notesSaved = await postDirectClientNotes({ leadId: pick.id, cmId: pick.clientMasterItemId, notes, actor });
      return { ok: true, leadId: pick.id, reused: true, blacklist, notesSaved: notesSaved.posted.length };
    }
  } catch (_) { /* fall through to create */ }

  // Warn-and-link guard: this person may already exist (another lead, an open
  // case, a client account). Creating blind would mint the duplicate the user
  // asked us to stop — so the caller must EXPLICITLY choose (linkLeadId or
  // allowDuplicate). 409 carries the matches so even a stale UI shows them.
  // Fail-open on lookup errors: blocking creation on a Monday hiccup is worse
  // than a rare duplicate.
  if (!allowDuplicate) {
    try {
      const m = await findClientMatches({ email, phone });
      if (m.leads.length || m.cases.length || m.clients.length) {
        const e = new Error('This client may already exist — choose "link to existing" or "create new anyway".');
        e.conflict = true;
        e.matches = m;
        e.blacklist = blacklist;
        throw e;
      }
    } catch (err) {
      if (err.conflict) throw err;
      console.warn(`[Consultant] duplicate-check failed (${err.message}) — proceeding with create`);
    }
  }

  // createLead wires the token + OneDrive folder; the follow-up update carries
  // the direct-specific fields (its mutation auto-creates the new labels).
  // The engine row lives in the dedicated "Direct retainer clients" group on
  // the Lead Board — these clients are cases, not funnel leads.
  const directGroupId = require('../data/newLeadsBoard.json').directRetainerGroupId || undefined;
  const created = await leadService.createLead({
    fullName, email, phone,
    // Tagged AT creation (not in the follow-up write) — there must be no window
    // where this row exists as an unmarked lead that a refreshing Leads tab could
    // cache and display. The real source, and the direct-client marker.
    sourceChannel: clientSource,
    directClient:  DIRECT_MARK,
    referredBy,
    // The deadline's dates AT creation (the case opens from this row below); the type (a status label) follows in the wiring.
    ...(dl.actualDeadline ? { actualDeadline: dl.actualDeadline } : {}),
    ...(dl.promisedSubmissionDate ? { promisedSubmissionDate: dl.promisedSubmissionDate } : {}),
    situationDescription: `Direct retainer client — entered at the retainer stage, no consultation. Source / reference: ${clientSource}${referredBy ? ` · Referred by: ${referredBy}` : ''}`,
  }, { groupId: directGroupId });
  const leadId = created.id;
  invalidateDirectRetainerQueue(); // the new client must show on the Retainers tab at once (the shared snapshot too)
  const wiring = {
    sourceChannel:      clientSource,
    directClient:       DIRECT_MARK,
    confirmedCaseType:  caseType,
    selectedSubType:    caseSubType,
    assignedConsultant: consultant,
    residentialAddress: address,
    referredBy,
    conversionStatus:   'Qualified', // honest: qualified to retain, never booked/consulted
    ...(dl.type ? { deadlineType: dl.type } : {}),
    ...reuseExtras,
  };
  if (chosenAccountId) wiring.clientAccountId = chosenAccountId; // staff-explicit account link from the modal
  try {
    await leadService.updateLead(leadId, wiring);
  } catch (err) {
    // The lead EXISTS — a thrown error would tell staff "try again", and the
    // retry would mint a duplicate. Retry the wiring once; if it still fails,
    // land staff on the created lead with an explicit manual-fix warning.
    console.warn(`[Consultant] Direct-client wiring failed for lead ${leadId} — retrying once: ${err.message}`);
    try {
      await leadService.updateLead(leadId, wiring);
    } catch (err2) {
      console.error(`[Consultant] Direct-client wiring failed twice for lead ${leadId}: ${err2.message}`);
      await postPortalNote(leadId,
        `⚠ <b>Direct retainer client created, but the wiring write failed</b> (${err2.message}). ` +
        `Please set manually: Confirmed Case Type “${caseType}”${caseSubType ? ` (sub-type ${caseSubType})` : ''}, ` +
        `consultant “${consultant}”, “Direct Retainer Client” = Yes.`);
      return { ok: true, leadId, warning: 'The client was created, but tagging failed — opening the lead; please set the case type and consultant manually (see the note on the lead).' };
    }
  }
  // CASE-FIRST: direct retainer clients enter the case lifecycle at creation —
  // open the Client Master case NOW (neutral labels; the case ref generates off
  // the confirmed case type). Signing later upgrades the same case via
  // ensureSignedState — the handoff is idempotent, so no duplicate is possible.
  let caseOpened = false, cmId = '';
  try {
    cmId = await require('./handoffService').openCaseEarly({ leadId });
    caseOpened = !!cmId;
  } catch (err) {
    console.error(`[Consultant] Early case-open failed for direct client ${leadId}: ${err.message}`);
    // Honest wording (2026-11-04): the old note promised "created automatically when the
    // retainer is signed — no action needed", but a missing detail fails the same way there.
    await postPortalNote(leadId,
      `⚠ <b>The Client Master case could not be opened yet</b> (${escHtmlNote(err.message)}). ` +
      `The app tries again when the retainer is signed. If the reason above names a missing detail, add it on this lead first; ` +
      `if it repeats, tell an admin.`).catch(() => {});
  }
  await postPortalNote(leadId,
    `Direct retainer client created — walk-in/referral entering at the retainer stage (no consultation). ` +
    `Case type: ${caseType}${caseSubType ? ` / ${caseSubType}` : ''} · Consultant: ${consultant} · Source / reference: ${escHtmlNote(clientSource)}` +
    `${referredBy ? ` · Referred by: ${escHtmlNote(referredBy)}${LEAD_SRC.referralKind(clientSource) === 'client' ? (referredFrom === 'list' ? ' (picked from the old Consultations board)' : ' (name typed by hand)') : ''}` : ''}. ` +
    (caseOpened ? `The Client Master case is open (case-first — this client is never a funnel lead). ` : '') +
    (!email ? `⚠ <b>No email address yet</b> — the retainer agreement is sent by email, so add the client’s email on this lead before “Retain &amp; send agreement”. ` : '') +
    (!address ? `No residential address yet — the agreement prints it; add it before sending. ` : '') +
    (dl.blank ? '' : `Deadline: ${escHtmlNote(DL.describe(dl))}. `) +
    `Next: set the retainer fee + plan and click “Retain &amp; send agreement”.`);
  await noteBlacklist(leadId, 'Staff saw the warning and created this direct retainer client anyway.');
  // After the "created" note, so the team reads them in order.
  const notesSaved = await postDirectClientNotes({ leadId, cmId, notes, actor });
  console.log(`[Consultant] Direct retainer client created — lead ${leadId} (${fullName}, ${caseType}, ${consultant}, caseOpened=${caseOpened})`);
  return { ok: true, leadId, caseOpened, blacklist, notesSaved: notesSaved.posted.length };
}

/** HST on a staff-recorded consultation fee, fixed when it is recorded (none when waived or outside Canada). */
/** One "Record payment" save at a time per lead — the lock lives in consultationService,
 *  where every other package trigger waits for it. */
function withRecordLock(leadId, fn) { return require('./consultationService').withRecordSave(leadId, fn); }

/** Two consultations with the same consultant overlap (a claim's length is not known: 30 minutes). PURE. */
function slotsOverlap(aSlot, aMin, bSlot, bMin = 30) {
  const t = (slot) => { const m = String(slot || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : NaN; };
  const a = t(aSlot), b = t(bSlot);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return String(aSlot) === String(bSlot);
  return a < b + bMin && b < a + aMin;
}

/**
 * "Record payment / Waived" (Gauri point 4 part 2, 2026-10-15): the fee was paid by
 * cash / e-transfer / an invoice the team sent / another way, or waived — a RECORD on
 * the lead, so the Consultations list and the KPIs count it. A fee paid through the
 * booking link is recorded by the app itself and cannot be overwritten here.
 *
 * 2026-10-16 (Gauri 2026-10-08, Faran's four choices): with CONSULT_PACKAGE_ON_RECORD
 * on, the record also carries the consultation package choice — "Yes — email them"
 * or "No — don't email them" (a reason required for a paid fee; waived asks every
 * time) — and, for a client booked by hand, the booking itself (time, consultant, in
 * person / video / phone, length), written to the lead so the package and the
 * agreement can state it. Video creates the Teams meeting the way online bookings
 * do. The package goes through the ONE automatic path (trigger 'recorded'), with
 * every once-only guard it already has. Switch off = exactly the old record.
 */
async function recordConsultPaymentAction({ leadId, n, who, actor }) {
  const cp = require('./consultPaymentService');
  const cs = require('./consultationService');
  const s = (x) => String(x == null ? '' : x).trim();
  const bad = (msg) => { const e = new Error(msg); e.badRequest = true; return e; };
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  const verified = !!(actor && actor.verified);
  const name = verified ? s(actor.name).slice(0, 60) : who;
  if (!name) throw bad('Enter your name — it is recorded with the payment.');
  const state = cp.paidState(lead);
  if (state.paid === 'app') {
    throw bad(`This consultation was paid through the booking link${state.paidCents != null ? ` (${(state.paidCents / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' })} incl. HST)` : ''} — there is nothing to record here. A refund is done in Square.`);
  }
  const before = state.record;
  const signed = verified ? '' : ' (name as typed)';
  const onRecord = cs.packageOnRecordEnabled(leadId);
  let rawOpt = {}; try { rawOpt = JSON.parse(s(lead.consultOption)) || {}; } catch (_) { rawOpt = {}; }
  if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) rawOpt = {};

  if (n.kind === 'clear') {
    if (!before) throw bad('No consultation payment is recorded on this lead.');
    await leadService.updateLead(leadId, { consultPayment: '' }, { clearKeys: ['consultPayment'] });
    try { consultAgreementService.evictCache(leadId); } catch (_) { /* best-effort */ }
    // A package this record asked for and that is still waiting (for the address)
    // is retired — inside the per-lead gate, from a fresh read.
    let pkg = null;
    if (onRecord && before.package === 'send') {
      pkg = await cs.autoSendConsultationPackage(leadId, { trigger: 'recorded', overrides: { consultPayment: '' } })
        .catch((err) => ({ status: 'failed', reason: err.message }));
    }
    const lines = [];
    if (pkg && pkg.retired) lines.push('The consultation package that was waiting will not be sent.');
    else if (pkg && pkg.status === 'already' && pkg.reason === 'in-progress') lines.push('A send of the consultation package is in progress or was interrupted — check the notes in a few minutes.');
    else if (onRecord && before.package === 'send' && ((pkg && pkg.status === 'already') || cs.packageAlreadySent(lead))) lines.push('The consultation package already went out — it cannot be recalled.');
    // Removing the record never cancels a booking: the money may simply not have
    // arrived. Say so, so a booking entered by mistake is not left running unnoticed.
    if (onRecord && s(lead.bookingStatus) === 'Booked' && s(lead.bookedSlot)) {
      const virtualMeeting = s(lead.meetingType) === 'Virtual' && s(lead.zoomMeetingId);
      lines.push(`The booking is NOT cancelled: ${s(lead.bookedSlot)}${s(lead.assignedConsultant) ? ` with ${s(lead.assignedConsultant)}` : ''}${s(lead.meetingType) ? ` (${s(lead.meetingType)})` : ''} is still on this lead and the client still gets the booking reminders. If it was a mistake, change Booking Status in Monday${virtualMeeting ? ' and delete the Teams meeting from the organiser’s calendar (the client already has its invite)' : ''}.`);
    }
    await postPortalNote(leadId, `🗑 Consultation fee record removed by ${escHtmlNote(name)}${signed} — was: ${escHtmlNote(cp.describe(before))}.${lines.length ? ' ' + escHtmlNote(lines.join(' ')) : ''}`);
    return { ok: true, message: `The consultation payment record was removed.${lines.length ? ' ' + lines.join(' ') : ''}`, consultPayment: null };
  }

  // ── The package question: asked only with the switch on, for a client the package
  // is for, when none has gone out (an emailed package keeps the time it stated).
  const alreadySent = cs.packageAlreadySent(lead);
  // A direct consultation (step 2 review round 1): this box never books, makes a meeting or asks
  // about the package for it — its time is changed with "Change time", and its package was the
  // pop-up's choice. packageApplicable itself is unchanged (the pop-up's package goes through it).
  const direct = isDirectConsult(lead);
  const applicable = direct ? { ok: false, why: 'direct-consult' } : cs.packageApplicable(lead);
  const pendingNow = (() => { const st = consultAgreementService.parseCountersign(lead); return st.packagePending && !st.packageStalled && (Date.now() - Date.parse(st.packagePending)) < cs.PACKAGE_STALE_MS; })();
  if (onRecord && pendingNow && n.booking) throw bad('The consultation package is being sent right now — nothing was saved. Wait a minute, reload the page and try again.');
  const asks = onRecord && !alreadySent && applicable.ok;
  let pkgChoice = before ? before.package : '', pkgNote = before ? before.packageNote : '';
  // A direct row never inherits "send" from a fee record its own pop-up did not ask for
  // (review round 2: a reused lead's old record) — it is kept as "No". Other leads unchanged.
  const inheritedSendDropped = direct && pkgChoice === 'send' && !require('../utils/directConsult').packageAsked(lead);
  if (inheritedSendDropped) { pkgChoice = 'skip'; pkgNote = 'Direct consultation — booked outside the app'; }
  let booking = null;
  const lines = [];   // what happened after the record, for the reply and the note
  if (asks) {
    if (!n.package) throw bad('Choose whether to email the consultation agreement and pre-consultation form to the client.');
    pkgChoice = n.package; pkgNote = n.packageNote;
    if (pkgChoice === 'skip' && n.kind !== 'waived' && pkgNote.length < 3) throw bad('Say why the client is not being emailed the agreement and form (for example: "given to them in person").');
    if (pkgChoice === 'send' && !n.booking) throw bad('Enter the consultation date and time, the consultant, how it happens and its length — the email and the agreement state them.');
    if (pkgChoice === 'send' && !s(lead.email)) throw bad('There is no email for this client, so the package cannot be emailed. Add the email first, or choose "No".');
    booking = n.booking;
    if (booking && booking.past) {
      // Only with "No" (validateRecord refuses a past time for "send"): the consultation
      // has happened — the lead's booking is left exactly as it is.
      booking = null;
      lines.push('The consultation time entered has already passed, so the booking on the lead was left as it is.');
    }
    // "No" with the booking the lead already has: nothing to write.
    const storedLen = parseInt(rawOpt.durationMin, 10);
    if (booking && pkgChoice === 'skip' && s(lead.bookingStatus) === 'Booked' && s(lead.bookedSlot) === booking.slot
      && s(lead.assignedConsultant) === booking.consultant && s(lead.meetingType) === booking.meetingType
      && storedLen === booking.durationMin
      && (booking.meetingType !== 'Virtual' || s(lead.meetingLink))) booking = null;
  } else if (n.booking) {
    // A page opened before the package went out (or before an outcome was set) still
    // carried a booking: it is NOT written — and staff are told so.
    lines.push(direct && !alreadySent
      ? 'The booking you entered was NOT saved — this is a direct consultation: change its time with "Change time" on this page, or in Monday if that button is not shown.'
      : `The booking you entered was NOT saved — ${alreadySent ? 'the consultation package already went out with the time on the lead' : !onRecord ? 'booking from this box is switched off' : 'this client no longer has a consultation to book'}. Change the booking in Monday if it really moved.`);
  }

  // A Not Wanted person is never emailed automatically — not the package, not a Teams invite.
  let notWanted = false;
  if (pkgChoice === 'send' || (booking && booking.meetingType === 'Virtual')) {
    try { const hit = await require('./blacklistService').check({ email: lead.email, phone: lead.phone }); notWanted = !!(hit && hit.hit); }
    catch (_) { notWanted = false; }
  }

  if (booking) {
    // The client is part-way through booking online: their time is held and a
    // payment page is open — recording now invites a second payment.
    const heldUntil = Date.parse(s(lead.slotHeldUntil));
    if (s(lead.bookingStatus) === 'Slot Held' && Number.isFinite(heldUntil) && heldUntil > Date.now()) {
      throw bad(`The client is booking online right now — their time (${s(lead.bookedSlot)}) is held until ${require('../utils/torontoTime').torontoWallClock(new Date(heldUntil).toISOString())} Toronto time and a payment page is open. Wait until the hold ends (or ask them not to pay online), then record.`);
    }
    // Another client in the app already has this consultant at an overlapping time.
    const bk = require('./bookingService');
    let claims;
    try { claims = await bk.readSlotClaims({ strict: true }); }
    catch (err) { throw bad('Could not check the consultant’s other bookings in the app just now — nothing was saved. Try again in a minute.'); }
    const clash = (claims || []).find((c) => String(c.leadId) !== String(leadId)
      && (!c.consultant || c.consultant === booking.consultant)
      && slotsOverlap(booking.slot, booking.durationMin, c.slot));
    if (clash) {
      if (!clash.consultant) throw bad(`Another client (lead ${clash.leadId}) is booked at ${clash.slot} with no consultant set, which overlaps ${booking.slot} — the app cannot tell whose time it is. Nothing was saved: set that lead's consultant in Monday, or choose another time.`);
      throw bad(`${booking.consultant} already has a consultation at ${clash.slot} (another client in the app${clash.status === 'Slot Held' ? ', time held for online payment' : ''}), which overlaps ${booking.slot}. Nothing was saved — choose another time.`);
    }
  }

  // 1) The record — the core, written first. The HST on top of the fee is fixed NOW
  // from where the client is (none outside Canada) — the consultation agreement prints
  // fee + this; a later location edit never changes it. An edit of the SAME amount
  // keeps the HST fixed when it was first recorded (round-2 review).
  const rec = buildConsultPaymentRecord({ n, lead, before, name, verified, pkgChoice, pkgNote });
  const hstCents = rec.hstCents;
  await leadService.updateLead(leadId, { consultPayment: JSON.stringify(rec) });
  try { consultAgreementService.evictCache(leadId); } catch (_) { /* the agreement's "has paid" line changes — drop the cached copy */ }
  // Paid or waived: the person gets their client account and Client ID (decision 6) —
  // in the background, never holding up or failing the record (CLIENT_IDS off = nothing).
  try { require('./clientAccountService').queueConsultationPaid(leadId, { lead, via: rec.kind === 'waived' ? 'fee waived' : 'payment recorded' }); }
  catch (err) { console.warn(`[ConsultPayment] client account step not started for ${leadId}: ${err.message}`); }
  const money = (c) => (c / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });

  // 2) The booking. From here a failure never undoes the record — the reply says what is left.
  let bookingOverrides = {}, bookingOk = !booking;
  if (booking) {
    try {
      const w = await writeRecordedBooking(leadId, lead, booking, name, lines, { noMeeting: notWanted, ...(direct ? { meeting: 'none' } : {}) });
      bookingOverrides = w.overrides;
      bookingOk = !w.meetingFailed;
    } catch (err) {
      lines.push(`⚠ The booking could not be saved (${err.message}) — the package was NOT emailed. Save the record again to retry.`);
    }
  }

  // 3) The package — only through the one automatic path.
  let pkg = null;
  if (onRecord && !alreadySent && (pkgChoice === 'send' || (before && before.package === 'send' && !inheritedSendDropped))) {
    // Always through the gate (it re-checks the Not Wanted list and retires a package an
    // earlier save left waiting) — a failed booking or meeting is passed in as a block.
    pkg = await cs.autoSendConsultationPackage(leadId, { trigger: 'recorded', ...(pkgChoice === 'send' && !bookingOk ? { block: 'booking-failed' } : {}), overrides: { consultPayment: JSON.stringify(rec), ...bookingOverrides } })
      .catch((err) => ({ status: 'failed', reason: err.message }));
  }
  const futureTime = (slot) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s(slot)) && s(slot) > cp.torontoNowWall();
  // A direct row whose pop-up asked for the package (still waiting for the address) is re-checked
  // through the one gate above; its line then says what that run did, not "direct consultation".
  const pkgLine = packageResultLine(pkg, { pkgChoice, pkgNote, kind: n.kind, alreadySent, applicable: (direct && pkg) ? { ok: true } : applicable, onRecord,
    hasTime: bookingOk && booking ? true : (s(lead.bookingStatus) === 'Booked' && futureTime(lead.bookedSlot)) });
  if (pkgLine) lines.push(pkgLine);

  // A booking-page payment page or Square invoice made for this client earlier may still be payable.
  if (onRecord && !s(lead.squareConsultTxnId) && (s(lead.squareConsultOrderId) || (rawOpt.invoiceId && s(lead.bookingStatus) !== 'Abandoned'))) {
    lines.push('⚠ A booking-page payment link or Square invoice was made for this client earlier — cancel it in Square so they are not charged.');
  }

  const signedAgreement = !!s(lead.consultAgreementSigned);
  const agreementLine = signedAgreement ? ' The signed consultation agreement keeps the earlier amount.'
    : (onRecord ? alreadySent : !!s(lead.consultAgreementSent)) ? ' The consultation agreement already sent for signature keeps the earlier amount; its preview link now shows the new one.' : '';
  const recordOnly = onRecord ? '' : ' A record only — no email or automatic step runs from it.';
  await postPortalNote(leadId, `${rec.kind === 'waived' ? '🆓 Consultation fee waived' : '💳 Consultation fee recorded as paid'} — ${escHtmlNote(cp.describe(rec))}.${before ? ` Replaces: ${escHtmlNote(cp.describe(before))}.` : ''}${recordOnly}${agreementLine}${lines.length ? ' ' + escHtmlNote(lines.join(' ')) : ''}`);
  const head = rec.kind === 'waived'
    ? 'Recorded — the consultation fee is waived.'
    : `Recorded — ${cp.KINDS[rec.kind]} ${money(rec.amountCents)} received ${rec.on}.${before ? ' The earlier record was replaced.' : ''}${hstCents > 0 ? ` The consultation agreement states ${money(rec.amountCents + hstCents)} incl. HST.` : ''}`;
  return {
    ok: true,
    message: `${head}${agreementLine}${lines.length ? ' ' + lines.join(' ') : ''}`,
    consultPayment: rec,
    ...(pkg ? { package: pkg.status } : {}),
  };
}

/**
 * The consultation-fee record as it is stored (the Consultation Payment column's JSON).
 * Shared by "Record payment / Waived" and "＋ Direct consultation" (step 2, split out
 * with no change in behaviour). The HST on top of the fee is fixed NOW from where the
 * client is (none outside Canada); an edit of the SAME amount keeps the HST fixed when
 * it was first recorded. PURE apart from the clock.
 * @param {{ n: {kind, amountCents, on, reference, note}, lead: object, before: ?object, name: string, verified: boolean, pkgChoice?: string, pkgNote?: string }} a
 */
function buildConsultPaymentRecord({ n, lead, before = null, name, verified, pkgChoice = '', pkgNote = '' }) {
  const hstCents = (before && before.amountCents === n.amountCents && Number.isInteger(before.hstCents) && n.kind !== 'waived') ? before.hstCents : rec0HstCents(n, lead);
  return {
    kind: n.kind, amountCents: n.amountCents, hstCents, on: n.on, reference: n.reference, note: n.note, by: name, at: new Date().toISOString(), verified,
    ...(pkgChoice ? { package: pkgChoice } : {}), ...(pkgChoice && pkgNote ? { packageNote: pkgNote } : {}),
  };
}

/**
 * Write the booking staff typed with the fee onto the lead (2026-10-16): Booked,
 * the time, the consultant, in person / video / phone, the length — what the
 * package email and the agreement state. The length's standard fee goes on the
 * consultation option (the agreement's duration line), keeping whatever the
 * booking page stored there (an open invoice id stays findable).
 * Video: the meeting is created the way online bookings create it (the client
 * and the consultant get its invite). It is stamped with what it was made for
 * (time, consultant, length) and reused only for exactly that; any other video
 * meeting on the lead is cleared from it when the booking changes (staff are told
 * to delete it), so a stale or deleted link is never emailed (review 2026-10-16).
 * NO Square appointment: staff keep the Square calendar themselves (the app never
 * sees a booking made in Square), so writing one here would double it.
 * Options: noMeeting — a Not Wanted person (no meeting, and the reply says why);
 *   meeting: 'none' — a direct consultation booked outside the app: no meeting, no line.
 * @returns {Promise<{ overrides: object, meetingFailed?: true }>} the values just written,
 *   handed to the package (a Monday re-read may not show them yet)
 */
async function writeRecordedBooking(leadId, lead, booking, staffName, lines, { noMeeting = false, meeting: meetingMode = '' } = {}) {
  const s = (v) => String(v == null ? '' : v).trim();
  const { CONSULTANTS, consultOptionsFor } = require('../../config/consultantRouting');
  await require('./consultPriceService').ensureFresh({ reason: 'recorded booking' });   // the fee stored is Square's current price
  const reg = Object.values(CONSULTANTS).find((c) => c.name === booking.consultant);
  const opt = (reg ? consultOptionsFor(reg) : []).find((o) => o.durationMin === booking.durationMin) || {};
  let raw = {};
  try { raw = JSON.parse(s(lead.consultOption)); } catch (_) { raw = {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const want = { slot: booking.slot, consultant: booking.consultant, durationMin: booking.durationMin };
  const mf = raw.meetingFor && typeof raw.meetingFor === 'object' ? raw.meetingFor : null;
  const hadMeeting = s(lead.zoomMeetingId), hadLink = s(lead.meetingLink);
  const stampOk = !!mf && mf.slot === want.slot && mf.consultant === want.consultant && Number(mf.durationMin) === want.durationMin;
  // A link with no stamp (pasted into Monday by hand, or made before the stamp existed)
  // counts only for the lead's exact current video booking (review round 2).
  const unstampedCurrent = !mf && s(lead.bookingStatus) === 'Booked' && s(lead.bookedSlot) === want.slot && s(lead.assignedConsultant) === want.consultant;
  const reuse = booking.meetingType === 'Virtual' && !!hadLink && s(lead.meetingType) === 'Virtual' && (stampOk || unstampedCurrent);
  const { meetingFor, ...rawRest } = raw;
  const optFields = {
    ...rawRest, durationMin: booking.durationMin,
    ...(Number.isFinite(opt.feeCents) ? { feeCents: opt.feeCents } : {}),
    ...(opt.variationId ? { variationId: opt.variationId } : {}),
    consultant: booking.consultant, bookedByStaff: true,
    // "Booked on" (2026-12-23): the moment it became Booked — only when it was not Booked already (a time change or
    // a payment record saved again keeps the first moment, which rawRest carries).
    ...(s(lead.bookingStatus) !== 'Booked' ? { bookedAt: new Date().toISOString() } : {}),
    ...(reuse ? { meetingFor: want } : {}),
  };
  const fields = {
    bookingStatus: 'Booked', bookedSlot: booking.slot, meetingType: booking.meetingType,
    assignedConsultant: booking.consultant, consultationHeld: booking.date, consultOption: JSON.stringify(optFields),
    ...(s(lead.bookedBy) ? {} : { bookedBy: staffName }),
  };
  // A video meeting that is not for exactly this booking is taken off the lead in the
  // same write — the reply names it so staff can delete it from the calendar.
  const dropMeeting = !!(hadMeeting || hadLink) && !reuse;
  await leadService.updateLead(leadId, { ...fields, ...(dropMeeting ? { zoomMeetingId: '', meetingLink: '' } : {}) },
    dropMeeting ? { clearKeys: ['zoomMeetingId', 'meetingLink'] } : undefined);
  const overrides = { ...fields, ...(dropMeeting ? { zoomMeetingId: '', meetingLink: '' } : {}) };
  if (dropMeeting) lines.push(`An earlier video meeting (for ${s(lead.bookedSlot) || 'an earlier time'}${hadLink ? `: ${hadLink}` : ''}) is no longer used — delete it from the meeting organiser's calendar so the client is not confused.`);
  if (booking.meetingType !== 'Virtual') return { overrides };
  if (reuse) { overrides.meetingLink = s(lead.meetingLink); overrides.zoomMeetingId = hadMeeting; return { overrides }; }
  // meeting: 'none' (a direct consultation, step 2): booked outside the app — the app makes
  // no meeting and sends no invite, and says nothing about one. (noMeeting is the Not Wanted
  // case only: it says why no meeting was made.)
  if (meetingMode === 'none') return { overrides };
  if (noMeeting) {
    lines.push('No Teams meeting was created: this person is on the Not Wanted list.');
    return { overrides, meetingFailed: true };
  }
  let meeting;
  try {
    meeting = await require('./meetingService').createMeeting({ ...lead, ...fields }, booking.slot, booking.durationMin);
  } catch (err) {
    if (err.eventId) {
      // The calendar event (and its invites) exists — only the Teams link is missing.
      try { await leadService.updateLead(leadId, { zoomMeetingId: String(err.eventId) }); } catch (_) { /* named below */ }
      lines.push(`⚠ A calendar invite went to the client and ${booking.consultant}, but it has no Teams link (${err.message}) — the package was NOT emailed. Delete that event from the meeting organiser's calendar (id ${err.eventId}) BEFORE saving again, or choose in person or phone.`);
    } else {
      lines.push(`⚠ Booked, but the video meeting could not be created (${err.message}) — no invite went out and the package was NOT emailed. Save the record again to retry, or choose in person or phone.`);
    }
    return { overrides, meetingFailed: true };
  }
  // Created: the invites are out. From here the meeting is NEVER reported as missing.
  overrides.meetingLink = meeting.joinUrl; overrides.zoomMeetingId = meeting.meetingId;
  const label = meeting.provider === 'teams' ? 'Microsoft Teams' : 'Zoom';
  const store = { zoomMeetingId: meeting.meetingId, meetingLink: { url: meeting.joinUrl, text: `Join (${label})` },
    consultOption: JSON.stringify({ ...optFields, meetingFor: want }) };
  let stored = false;
  for (let i = 0; i < 2 && !stored; i++) {
    try { await leadService.updateLead(leadId, store); stored = true; }
    catch (err) { if (i === 1) console.warn(`[Consultant] storing the new meeting failed for lead ${leadId}: ${err.message}`); }
  }
  lines.push(`The ${meeting.provider === 'teams' ? 'Teams' : 'video'} meeting was created — the client and ${booking.consultant} get its invite.`);
  if (!stored) lines.push(`⚠ Its link could not be saved on the lead — do NOT save the record again (that would create a second meeting). Put this link in "Meeting Link" in Monday by hand: ${meeting.joinUrl}`);
  return { overrides };
}

/**
 * What the "Record payment" dialog needs to ask about the consultation package
 * (2026-10-16): whether to ask at all, what to pre-fill for the booking, the
 * consultants and their lengths, the HST for the "has paid" preview. PURE apart
 * from the clock.
 */
function recordPackageView(lead, ps) {
  const cs = require('./consultationService');
  if (!cs.packageOnRecordEnabled(lead.id)) return { enabled: false };
  const s = (v) => String(v == null ? '' : v).trim();
  const { CONSULTANTS, consultOptionsFor, routeConsultant } = require('../../config/consultantRouting');
  // A direct consultation (review round 1): no booking section and no package question here.
  const app = isDirectConsult(lead) ? { ok: false, why: 'direct-consult' } : cs.packageApplicable(lead);
  const slot = s(lead.bookedSlot), status = s(lead.bookingStatus);
  // Only a BOOKED time still ahead is offered: a time left from an expired online hold
  // may not be the real one, and a past one cannot be emailed (review 2026-10-16).
  const timeOk = status === 'Booked' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(slot) && slot > require('./consultPaymentService').torontoNowWall();
  const pinned = Object.values(CONSULTANTS).find((c) => c.name === s(lead.assignedConsultant));
  let routed = null; try { routed = routeConsultant(lead); } catch (_) { routed = null; }
  const opt = cs.parseConsultOption(lead);
  const heldUntil = Date.parse(s(lead.slotHeldUntil));
  return {
    enabled: true, applicable: app.ok, why: app.ok ? '' : app.why,
    alreadySent: cs.packageAlreadySent(lead), sentOn: s(lead.consultAgreementSent),
    record: (ps.record && ps.record.package) || '', recordNote: (ps.record && ps.record.packageNote) || '',
    stored: ps.record ? { kind: ps.record.kind, amountCents: ps.record.amountCents, hstCents: ps.record.hstCents } : null,
    hstPct: require('./bookingService').consultHstPctForLead(lead),
    hasEmail: !!s(lead.email), hasAddress: !!s(lead.residentialAddress),
    heldOnline: (status === 'Slot Held' && Number.isFinite(heldUntil) && heldUntil > Date.now()) ? s(lead.slotHeldUntil) : '',
    consultants: Object.values(CONSULTANTS).map((c) => ({ name: c.name, options: consultOptionsFor(c).map((o) => ({ durationMin: o.durationMin, feeCents: o.feeCents })) })),
    prefill: {
      date: timeOk ? slot.slice(0, 10) : '', time: timeOk ? slot.slice(11) : '',
      // Only a consultant actually set on the lead — the routing guess is offered as a hint, never chosen for staff.
      consultant: pinned ? pinned.name : '',
      suggested: pinned ? '' : ((routed && routed.name) || ''),
      meetingType: (timeOk && ['In-person', 'Virtual', 'Phone Call'].includes(s(lead.meetingType))) ? s(lead.meetingType) : '',
      durationMin: opt ? opt.durationMin : null,
    },
  };
}

/** The one line the record's reply and note say about the consultation package. PURE. */
function packageResultLine(pkg, { pkgChoice, pkgNote, kind, alreadySent, applicable, onRecord, hasTime }) {
  if (!onRecord) return '';
  if (pkg && pkg.status === 'already' && pkg.reason === 'in-progress') return 'A send of the consultation package is in progress or was interrupted — check the notes in a few minutes before doing anything.';
  if (alreadySent || (pkg && pkg.status === 'already')) return 'The consultation package already went out to the client — it is not sent again.';
  if (applicable && !applicable.ok) {
    return ({
      outcome: 'No consultation package: an outcome is already set, so the consultation has happened.',
      case: 'No consultation package: this client already has a case.',
      retainer: 'No consultation package: a retainer is already under way.',
      direct: 'No consultation package: a direct retainer client has no consultation.',
      'direct-consult': 'A direct consultation — this box sends no package and makes no meeting; change its time with "Change time" on this page, or in Monday if that button is not shown.',
    })[applicable.why] || '';
  }
  if (pkgChoice === 'skip') {
    return `The agreement and pre-consultation form were NOT emailed — you chose not to${pkgNote ? ` (${pkgNote})` : ''}.`
      + (pkg && pkg.retired ? ' The package that was waiting will not be sent.' : '')
      + (hasTime ? ' The booking reminders still go out.' : '');
  }
  if (!pkg) return '';
  switch (pkg.status) {
    case 'sent': return 'The consultation agreement (for e-signature) and the pre-consultation form have been emailed to the client.';
    case 'held': return pkg.armed === false
      ? 'The package is NOT sent: there is no residential address (the agreement prints it), and the automatic release could not be set up — add the address, then use "Review & send".'
      : 'The package is waiting for the client\'s residential address (the agreement prints it) — add it on this page and it is emailed automatically.';
    case 'too-late': return 'The consultation time has passed, so the package was not emailed.';
    case 'not-ready':
      return pkg.reason === 'booking-failed' ? ''
        : pkg.reason === 'no-email' ? 'The package was not emailed: there is no email for this client.'
        : 'The package was not emailed: the consultation is not booked with a date and time yet.';
    case 'needs-person': return `The package was not emailed — it needs a person first (${pkg.reason || 'see the notes'}). Use "Review & send" on this page.`;
    case 'not-wanted':
      return pkg.reason === 'not-wanted-list' ? 'The package was NOT emailed: this person is on the Not Wanted list. Use "Review & send" only if you are sure.'
        : pkg.retired ? 'The consultation package that was waiting will not be sent.' : '';
    case 'disabled': return 'Automatic sending is switched off — use "Review & send" to email the package.';
    case 'expired': return 'The consultation time has passed, so the package was not emailed.';
    case 'failed': return `The package could not be emailed (${pkg.reason || 'unknown error'}) — use "Review & send" once fixed.`;
    default: return '';
  }
}

function rec0HstCents(n, lead) {
  if (!n || n.kind === 'waived' || !(n.amountCents > 0)) return 0;
  return require('./bookingService').consultTotalWithTaxForLead(n.amountCents, lead) - n.amountCents;
}

/** The 409 body for a create conflict: the duplicates AND the Not Wanted warning travel together. */
function conflictBody(err) {
  return { error: err.message, matches: err.matches || { leads: [], cases: [], clients: [] }, ...(err.blacklist ? { blacklist: err.blacklist } : {}) };
}

/**
 * Everything that already exists for this email/phone — the warn-and-link
 * panel's data. Three buckets: client accounts (registry), open Client Master
 * cases, and leads. Each lookup is independent and best-effort: one source
 * failing must not blind staff to the others.
 */
async function findClientMatches({ email, phone, withLeads = false, strict = false } = {}) {
  const e = String(email || '').trim();
  const p = String(phone || '').trim();
  const out = { clients: [], cases: [], leads: [], matchedOn: { email: !!e, phone: !!p } };
  if (!e && !p) return out;

  const clientMaster = require('./clientMasterService');
  const clientAccounts = require('./clientAccountService');

  const settle = async (fn) => { try { return await fn(); } catch (err) { console.warn(`[Consultant] client-match lookup failed: ${err.message}`); return []; } };
  // strict (Direct consultation, step 2 review round 2): a failed LEAD or CASE look-up throws, so the
  // caller refuses before any write instead of deciding on an empty answer. The client-accounts
  // registry stays best-effort. Every other caller (the warn-and-link panel) keeps settle.
  const must = strict ? (fn) => fn() : settle;

  // Lead phone columns store the digits of whatever was submitted — a
  // formatted or '+'-prefixed staff entry never matches raw, so query the
  // digit variants (bare 10-digit and the NA 1-prefixed form).
  const pDigits = p.replace(/\D/g, '');
  const pBare = pDigits.length === 11 && pDigits.startsWith('1') ? pDigits.slice(1) : pDigits;
  const phoneVariants = pDigits.length >= 7 ? [...new Set([pDigits, pBare, `1${pBare}`])] : [];

  const [leadsByEmail, leadsByPhone, casesByEmail, casesByPhone, clients] = await Promise.all([
    e ? must(() => leadService.findAllByColumnValue('email', e)) : [],
    phoneVariants.length
      ? must(async () => (await Promise.all(phoneVariants.map((v) => leadService.findAllByColumnValue('phone', v)))).flat())
      : [],
    e ? must(() => clientMaster.findCasesByEmail(e)) : [],
    p ? must(() => clientMaster.findCasesByPhone(p)) : [],
    settle(() => clientAccounts.findMatches({ email: e, phone: p })),
  ]);

  const leadMap = new Map();
  for (const l of [...leadsByEmail, ...leadsByPhone]) {
    if (!leadMap.has(String(l.id))) {
      leadMap.set(String(l.id), {
        id: String(l.id),
        name: l.fullName || l.name || `Lead ${l.id}`,
        email: l.email || '',
        phone: l.phone || '',
        sourceChannel: (l.sourceChannel || '').trim(),
        direct: isDirectClient(l),   // the panel says "direct retainer client" — the source alone no longer does (2026-11-04)
        conversionStatus: (l.conversionStatus || '').trim(),
        hasCase: !!(l.clientMasterItemId && String(l.clientMasterItemId).trim()),
        retainerSent: !!(l.retainerSent && String(l.retainerSent).trim()),
        // Mid-funnel state — the modal must show it and must NOT offer linking.
        booked: ['Booked', 'Slot Held'].includes(String(l.bookingStatus || '').trim())
          || !!(l.bookedSlot && String(l.bookedSlot).trim())
          || !!(l.consultationHeld && String(l.consultationHeld).trim()),
        planInProgress: [l.retainerMilestones, l.selectedTemplate, l.retainerFee].some((v) => v && String(v).trim()),
        // For the "＋ Direct consultation" look-up (step 2): where this lead stands — its outcome, its
        // booking, its consultant, and whether it is itself a direct consultation (its kind, or '').
        outcome: String(l.outcome || '').trim(),
        bookingStatus: String(l.bookingStatus || '').trim(),
        bookedSlot: String(l.bookedSlot || '').trim(),
        // the day a consultation was held ('' = none): the pop-up uses the server's own follow-up rule (money first)
        consultationHeld: String(l.consultationHeld || '').trim(),
        consultant: String(l.assignedConsultant || '').trim(),
        directConsult: isDirectConsult(l) ? (require('../utils/directConsult').kindOf(l) || '?') : '',
      });
    }
  }
  const caseMap = new Map();
  for (const c of [...casesByEmail, ...casesByPhone]) if (!caseMap.has(c.id)) caseMap.set(c.id, c);

  out.leads = [...leadMap.values()];
  out.cases = [...caseMap.values()];
  // The page gets the readable Client ID ('' = none) — never the Client Account (Monday item) id (build step 5).
  out.clients = (clients || []).map((c) => ({ clientId: require('./clientIdDisplay').shownId(c.clientIdText), name: c.name, email: c.email, confidence: c.confidence, reasons: c.reasons }));
  // withLeads (Direct consultation, step 2): the matched lead rows as read, for the server's own
  // decisions (follow-up, a live booking, "Use this lead") — never sent to a page.
  if (withLeads) {
    const raw = new Map();
    for (const l of [...leadsByEmail, ...leadsByPhone]) if (!raw.has(String(l.id))) raw.set(String(l.id), l);
    out.rawLeads = [...raw.values()];
  }
  return out;
}

/**
 * In-progress direct retainer clients (created case-first, not yet Retained) —
 * the Consultations page's "Direct retainer clients" section. Retained ones
 * graduate to the normal case views and drop off this list.
 */
let _directQueueCache = { at: 0, rows: null };
/** Drop the direct-retainer queue cache (e.g. after a client is deleted); the shared snapshot too. */
function invalidateDirectRetainerQueue() { _directQueueCache = { at: 0, rows: null }; require('./leadSnapshot').invalidate(); }
async function getDirectRetainerQueue() {
  if (_directQueueCache.rows && (Date.now() - _directQueueCache.at) < 60 * 1000) return _directQueueCache.rows;
  const leads = await require('./leadSnapshot').leads();
  const rows = leads
    .filter((l) => isDirectClient(l)
      && String(l.conversionStatus || '').trim() !== 'Retained')
    .map((l) => ({
      id: l.id,
      name: l.fullName || l.name,
      createdAt: l.createdAt || '',
      caseType: l.confirmedCaseType || '',
      consultant: (l.assignedConsultant || '').trim(),
      retainerStatus: l.retainerPaid ? 'Paid' : l.retainerSigned ? 'Signed'
        : l.retainerSent ? 'Sent' : l.retainerFee ? 'Fee set' : 'New',
      caseOpen: !!(l.clientMasterItemId && String(l.clientMasterItemId).trim()),
      clientMasterItemId: l.clientMasterItemId || '',
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || Number(b.id) - Number(a.id));
  _directQueueCache = { at: Date.now(), rows };
  return rows;
}

/**
 * A booked consultation with an outcome moves to Retainers AS SOON AS the
 * outcome is set (Gauri point 4: "once an outcome is set, the client moves to
 * the Retainers view"; Faran 2026-10-16: no waiting for the next day).
 *   - upcoming (a later day): stays on Consultations, whatever its outcome;
 *   - today: moves once the outcome was set TODAY (Toronto) — nothing clears an
 *     outcome when a client is re-booked, so one set on an earlier day belongs
 *     to an earlier consultation and must not take today's meeting off the
 *     day's list (review 2026-10-16). Unknown when it was set: stays today;
 *   - an earlier day, or no date at all: moves (the outcome says it happened).
 * Retain (or a retainer under way) never gets here: classifyLead sends it to
 * Retainers at once, whatever the date — by design (f09e491).
 *
 * @param {object} l      the lead (snapshot row; outcomeChangedAt = Monday's changed_at)
 * @param {string} today  the Toronto day, 'YYYY-MM-DD'
 */
function consultationDone(l, today) {
  if (!canonicalOutcome(l.outcome)) return false;
  const m = String(l.bookedSlot == null ? '' : l.bookedSlot).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m || m[1] < today) return true;
  if (m[1] > today) return false;
  return torontoDay(l.outcomeChangedAt) === today;
}

/**
 * Which staff list the client is on right now — the consultation record's way back (2026-11-05):
 * 'leads' | 'consultations' | 'retainers' | 'cases'. The one rule the lists use (classifyLead + consultationDone).
 */
function listFor(l, now = new Date()) {
  const kind = classifyLead(l);
  // Retained: the case (on the Cases page) — or, with no case linked (its case was deleted, the consultation
  // record kept; or the case never opened), the Retained tab of Retainers & follow-ups (2026-11-05, point 8).
  if (kind === 'gone') return String(l.clientMasterItemId == null ? '' : l.clientMasterItemId).trim() ? 'cases' : 'retainers';
  if (kind === 'retainer') return 'retainers';
  if (kind === 'consultation') return consultationDone(l, torontoDay(now.toISOString())) ? 'retainers' : 'consultations';
  return 'leads';
}

/**
 * Which tab of the Retainers & follow-ups page a client is under (2026-11-05, points 7 + 8): Retained once retained
 * (signed and paid — the Conversion Status 'Retained'); otherwise the outcome, or Retain when there is none (a direct
 * retainer client, or a retainer under way with the outcome left blank). The page's rows (outcomeGroup) and the
 * consultation record's way back use this one rule. 'Retained' is a TAB, never an outcome: it is not in
 * OUTCOME_LABELS (the outcome write-validator — a Monday label must never be made from it).
 */
const RETAINED_TAB = 'Retained';
const RETAINER_TABS = [...OUTCOME_LABELS, RETAINED_TAB];
function retainerTab(l) {
  if (l && classifyLead(l) === 'gone') return RETAINED_TAB;
  return canonicalOutcome(l && l.outcome) || OUTCOME_RETAIN;
}

/**
 * The Consultations page (Gauri point 4): the Consultations and Retainers tabs,
 * from the shared snapshot, one row per lead by classifyLead — plus a booked
 * consultation that has happened and has an outcome moves to Retainers
 * (consultationDone). Each Retainers row carries its outcome group, which the
 * page's quick filters use. Dates are passed as stored (Toronto
 * 'YYYY-MM-DD[ HH:MM]'); the page does Today/Week/Month in Toronto. Never a
 * client's email or phone — a list, not a record.
 */
async function getConsultationsBoard({ fresh = false, now = new Date(), withRetained = false, withCompleted = false } = {}) {
  const snap = await require('./leadSnapshot').getLeadSnapshot({ fresh });
  const s = (v) => String(v == null ? '' : v).trim();
  const consultations = [], retainers = [], retained = [], completed = [];
  const consultPayment = require('./consultPaymentService');
  const today = torontoDay(now.toISOString());
  for (const l of snap.leads) {
    let kind = classifyLead(l);
    // The Consultations page keeps every consultation (Faran 2026-11-11): the completed ones in month groups.
    // Only when asked for (withCompleted) — then a completed one is NOT also in the upcoming list.
    const doneNow = withCompleted ? completedConsultation(l, today) : null;
    if (doneNow) completed.push({ ...consultRow(l, consultPayment), done: true, now: doneNow.now, nowTone: doneNow.tone, clientMasterItemId: s(l.clientMasterItemId) });
    if (kind === 'consultation' && consultationDone(l, today)) kind = 'retainer';
    if (kind === 'consultation' && doneNow) continue;   // on this page it is in its month group
    if (kind === 'consultation') {
      consultations.push(consultRow(l, consultPayment));
    } else if (kind === 'retainer') {
      retainers.push(retainerRow(l, consultPayment));
    } else if (kind === 'gone' && withRetained) {
      // The Retained tab (2026-11-05, point 8): retained clients stay findable. Only when asked for — the
      // Consultations page never asks, and a Retainers page from before the tab existed would file them under Retain.
      const r = retainerRow(l, consultPayment);
      r.retained = true;
      r.followUpDate = '';   // a date from before the retainer is moot now — never an amber "due" cue
      r.stage = s(l.retainerPaid) ? 'Paid' : s(l.retainerSigned) ? 'Signed' : s(l.retainerSent) ? 'Sent' : '';
      r.retainedOn = [s(l.retainerSigned), s(l.retainerPaid)].filter(Boolean).sort().pop() || '';
      retained.push(r);
    }
  }
  // Consultations: earliest time first (today on top), blanks last.
  consultations.sort((a, b) => (a.bookedSlot && b.bookedSlot) ? a.bookedSlot.localeCompare(b.bookedSlot) : a.bookedSlot ? -1 : b.bookedSlot ? 1 : Number(b.id) - Number(a.id));
  // Retainers: by stage (the ones waiting on us first), then oldest first within a
  // stage; the rows with no retainer under way last, oldest consultation first
  // (one with no date after them).
  const STAGE_ORDER = { Paid: 0, Signed: 1, Sent: 2, 'Fee set': 3, Retain: 4, New: 5, '': 6 };
  const stageDate = (r) => (r.stage === '' ? (r.bookedSlot || '\uffff') : (r.retainerPaid || r.retainerSigned || r.retainerSent || r.createdAt || ''));
  retainers.sort((a, b) => (STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage]) || stageDate(a).localeCompare(stageDate(b)) || Number(a.id) - Number(b.id));
  const out = { consultations, retainers, at: snap.at, ageMs: snap.ageMs, stale: !!snap.stale };
  // The switch FOLLOWUP_DATE_REQUIRED, once per answer (2026-11-23): the lists draw "no follow-up date" on a Follow-Up
  // row only when it is on. Sent ONLY when on — switched off, the answer is key for key what it was.
  if (followUpDateRequired()) out.followUpDateRequired = true;
  if (withCompleted) {
    // Completed: the latest consultation first; the ones with no date last.
    completed.sort((a, b) => (a.bookedSlot && b.bookedSlot) ? b.bookedSlot.localeCompare(a.bookedSlot) : a.bookedSlot ? -1 : b.bookedSlot ? 1 : Number(b.id) - Number(a.id));
    // Case numbers only if the Cases copy is to hand almost at once — this list never waits on the Client Master read
    // (it carries on in the background and is there for the next load).
    await addCaseRefs(completed, COMPLETED_CASE_REFS_WAIT_MS);
    completed.forEach((r) => { if (!r.clientMasterItemId) { delete r.caseRef; delete r.caseFound; } delete r.clientMasterItemId; });
    out.completed = completed;
  }
  if (withRetained) {
    // Retained: the newest first (the later of signed / paid), then the newest lead.
    retained.sort((a, b) => b.retainedOn.localeCompare(a.retainedOn) || String(b.createdAt).localeCompare(String(a.createdAt)) || Number(b.id) - Number(a.id));
    out.casesKnown = await addCaseRefs(retained);
    out.retained = retained;
  }
  return out;
}

/**
 * The Consultations page's not-completed rows (getConsultationsBoard's `consultations` when asked with completed=1 — the
 * page always asks so) for these board rows, on this Toronto day. PURE (no read of its own): the Leads page box
 * "Consultations this week" counts the Booked tab from it, so the box and the list its link opens are the same rows
 * (2026-12-08). The same three tests as that loop, in the same order — test/leadsGlance.test.js checks the two agree.
 */
function upcomingConsultRows(leads, today) {
  const consultPayment = require('./consultPaymentService');
  const out = [];
  for (const l of Array.isArray(leads) ? leads : []) {
    if (!l || classifyLead(l) !== 'consultation' || consultationDone(l, today) || completedConsultation(l, today)) continue;
    out.push(consultRow(l, consultPayment));
  }
  return out;
}

/**
 * Did this lead have a consultation that is now COMPLETED — and where is the client now? (Faran 2026-11-11: every
 * consultation stays on the Consultations page; the completed ones in month groups.) PURE. null = not completed
 * (still upcoming / waiting for an outcome) or never a consultation.
 *   a consultation = Booking Status "Booked", or Consultation Held, or a consultation time on a row that is not a
 *                    held / abandoned booking attempt (their slot text stays behind — review 2026-11-11). A direct
 *                    retainer client had none — unless the lead was converted AFTER a real consultation.
 *   completed      = a retainer is under way or the client is retained or the outcome is Retain — at once, whatever
 *                    the date; any other outcome by the lists' own rule (consultationDone: the day has passed, or it
 *                    is today and the outcome was set today) — so a client who books AGAIN keeps the new meeting on
 *                    the upcoming list although the outcome of the earlier consultation is still on the row, and the
 *                    client is on the Retainers page from the same moment. A direct consultation about an existing
 *                    client's file has no outcome to set: completed once its day has passed.
 * `now` is what the "Now" column says; `tone` its colour.
 */
function completedConsultation(l, today) {
  const s = (v) => String(v == null ? '' : v).trim();
  if (!l) return null;
  const st = s(l.bookingStatus);
  const day = (s(l.bookedSlot).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const real = st === 'Booked' || !!s(l.consultationHeld);
  if (isDirectClient(l) ? !real : !(real || (day && st !== 'Slot Held' && st !== 'Abandoned'))) return null;
  const kind = classifyLead(l);
  if (kind === 'gone') return { now: 'Retained', tone: 'green' };
  if (s(l.retainerPaid)) return { now: 'Retainer paid', tone: 'blue' };
  if (s(l.retainerSigned)) return { now: 'Retainer signed', tone: 'blue' };
  if (s(l.retainerSent)) return { now: 'Retainer sent', tone: 'blue' };
  if (kind === 'retainer') return { now: 'Retainer to send', tone: 'amber' };   // outcome Retain, or converted to a direct retainer client
  // A cancelled consultation: kept in the Completed list with its own red pill — never in Booked or Needs outcome.
  if (st === 'Cancelled') return { now: 'Cancelled', tone: 'red' };
  if (kind !== 'consultation' && !(kind === 'lead' && real)) return null;   // 'lead' + held: the status was never moved on to Booked
  // An outcome and nothing further: what happens next, in words that do not just repeat the Outcome column.
  const oc = canonicalOutcome(l.outcome);
  if (oc && consultationDone(l, today)) return { 'Follow-Up': { now: 'Following up', tone: 'amber' }, Newsletter: { now: 'Newsletter list', tone: 'grey' }, 'Not Wanted': { now: 'Closed', tone: 'grey' } }[oc] || { now: oc, tone: 'grey' };
  if (!oc && kind === 'consultation' && isDirectConsult(l) && require('../utils/directConsult').kindOf(l) === 'Existing client' && day && day < today) return { now: 'Existing client', tone: 'grey' };
  return null;
}

/** One Consultations row. No email or phone — a list, not a record. */
function bookedOnFields(l) {
  const b = require('../utils/consultBookedAt').bookedAtOf(l);
  return { bookedAt: b.at, bookedAtFrom: b.from };
}

function consultRow(l, consultPayment) {
  const s = (v) => String(v == null ? '' : v).trim();
  // paid: 'app' (the booking link's Square payment, paidCents incl. HST) | a kind
  // staff recorded (cash / e-transfer / invoice / other, paidCents before HST;
  // waived = 0) | '' (nothing yet). paidBy/paidOn only for a staff record.
  const ps = consultPayment.paidState(l);
  return {
    id: l.id, name: l.fullName || l.name,
    service: s(l.confirmedCaseType) || s(l.serviceRequired),
    consultant: s(l.assignedConsultant),
    bookedSlot: s(l.bookedSlot),
    meetingType: s(l.meetingType),
    preConsultSubmitted: s(l.preConsultSubmitted) === 'Yes',
    agreementSent: s(l.consultAgreementSent), agreementSigned: s(l.consultAgreementSigned),
    paid: ps.paid, paidCents: ps.paidCents, paidBy: ps.by, paidOn: ps.on, paidVerified: ps.verified,
    // A waived fee: its reason, for the hover text of the "Waived" pill ('' = an older record with none). Only on a waived row.
    ...(ps.paid === 'waived' ? { paidNote: ps.note } : {}),
    outcome: consultOutcomeText(l.outcome), followUpDate: s(l.followUpDate),   // never the lead-only Webinar: the consultation still needs its outcome
    consultationHeld: s(l.consultationHeld), hasMeeting: !!s(l.meetingLink),
    tier: s(l.tier), createdAt: l.createdAt || '',
    // "Booked on" (2026-12-23): when the booking was added, and which clue says so (utils/consultBookedAt) — no Monday call.
    ...bookedOnFields(l),
    recCode: require('../utils/recordingCode').recordingCode(l.id),   // typed as the Otter recording title (2026-11-14); staff pages only
    // the person's Client ID (the Lead Board copy, read with the board): typed in Otter instead of the code when there is one (2026-11-26)
    clientId: require('./clientIdDisplay').shownId((l[require('./leadSnapshot').CONTACT] || {}).clientId || l.clientId),
    // The "Ready" column (2026-11-20): one fixed word — signed agreement + filled form. Display only; no reason text, no link.
    ready: require('../utils/consultReady').consultReady(l),
    ...adminOnlyDelete(l),
    // A direct consultation (step 2): its kind for the "direct" pill and who booked it — only on such a row.
    ...(isDirectConsult(l) ? { direct: require('../utils/directConsult').kindOf(l) || '?', bookedBy: s(l.bookedBy) } : {}),
  };
}

/**
 * The checklist line on the consultation record (2026-12-06, switch CONSULT_CHECKLIST): the facts behind its Ready
 * pill, Agreement chip and Payment chip. PURE — it reads the lead in hand and nothing else; no Monday call, nothing
 * written. Only states, days and a payment method leave here: never a token, a folder id or an account id.
 *
 *   ready     — the Consultations list's own word for this lead: taken from the list's row (consultRow), which
 *               stays the one place that asks the Ready rule — so the record and the list can never disagree
 *   over      — the list's own rule (listSpecs.js readyOf): the consultation's day has passed with no outcome, or it
 *               is completed — the pill then reads "Consultation over", as the list's Ready column does
 *   agreement — signed (+ the Signed day) | sent | notasked (staff chose not to send it) | none
 *   payment   — paid (+ method: app, cash, e-transfer, square, invoice, other) | waived | none.
 *               alert: nothing is recorded on a consultation that has a date and is not completed — the list's own
 *               red "Not paid" rule — but NEVER on a direct consultation: its fee may be saved unpaid on purpose.
 *
 * {} = this lead has no consultation to speak of (the rules completedConsultation uses: no real booking, or a lead
 * still on the Leads list with only a typed time), so the page shows no line. The record shows what the app has NOW, not the state at meeting time.
 */
function consultChecklist(lead, { now = new Date() } = {}) {
  const s = (v) => String(v == null ? '' : v).trim();
  const l = (lead && typeof lead === 'object') ? lead : {};
  const st = s(l.bookingStatus);
  const day = (s(l.bookedSlot).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  const real = st === 'Booked' || !!s(l.consultationHeld);
  if (isDirectClient(l) ? !real : !(real || (day && st !== 'Slot Held' && st !== 'Abandoned'))) return {};
  // A lead that was never booked (it only has a hand-typed time) is on the Leads list, not the Consultations list:
  // no line for it — the same check completedConsultation makes further down.
  if (classifyLead(l) === 'lead' && !real) return {};
  const today = torontoDay(now.toISOString());
  const done = !!completedConsultation(l, today);
  const row = { ...consultRow(l, require('./consultPaymentService')), done };
  // The list's own filter value for this row: 'over' is the list's "Consultation over".
  const over = require('../routes/listSpecs').consultListSpec({ today: () => today }).facets.ready.get(row) === 'over';
  const direct = isDirectConsult(l);
  return {
    ready: row.ready,
    over,
    agreement: row.agreementSigned ? { state: 'signed', date: row.agreementSigned.slice(0, 10) }
      : row.agreementSent ? { state: 'sent' }
        : { state: row.ready === 'notasked' ? 'notasked' : 'none' },
    payment: !row.paid ? { state: 'none', alert: !direct && !done && !!day }
      : row.paid === 'waived' ? { state: 'waived' }
        : { state: 'paid', method: row.paid },
  };
}

/** One Retainers row (the Retained tab adds its own fields on top). No email or phone — a list, not a record. */
function retainerRow(l, consultPayment) {
  const s = (v) => String(v == null ? '' : v).trim();
  const oc = canonicalOutcome(l.outcome);
  const direct = isDirectClient(l);
  // the CONSULTATION fee (not the retainer's): a client who had one keeps its
  // paid state on this tab, so an unrecorded fee is still found (review 2026-10-16).
  // A direct client had no consultation, but a fee staff recorded for one still shows.
  const ps = consultPayment.paidState(l);
  return {
    id: l.id, name: l.fullName || l.name,
    kind: direct ? 'direct' : 'booked',
    originalChannel: s(l.originalChannel),
    directSource: direct ? directShownSource(l) : '',   // a direct client's real source (Walk-in, Instagram …; '' for an old one)
    hasEmail: l.hasEmail !== false,    // "No email": the retainer agreement cannot go out (2026-11-04; the snapshot keeps only yes/no)
    caseType: s(l.confirmedCaseType) || s(l.caseTypeInterest) || s(l.serviceRequired),
    consultant: s(l.assignedConsultant),
    fee: s(l.retainerFee),
    retainerSent: s(l.retainerSent), retainerSigned: s(l.retainerSigned), retainerPaid: s(l.retainerPaid),
    // one stage, most advanced first; '' = no retainer under way (a Follow-Up,
    // Newsletter or Not Wanted client the consultation left here)
    stage: s(l.retainerPaid) ? 'Paid' : s(l.retainerSigned) ? 'Signed' : s(l.retainerSent) ? 'Sent' : s(l.retainerFee) ? 'Fee set'
      : oc === OUTCOME_RETAIN ? 'Retain' : oc ? '' : 'New',
    // the outcome tabs: the outcome, or Retain for a row with none (a direct
    // retainer client, or a retainer under way with the outcome left blank)
    outcomeGroup: retainerTab(l),
    caseOpen: !!s(l.clientMasterItemId), clientMasterItemId: s(l.clientMasterItemId),
    caseDeleted: s(l.clientMasterItemId) ? '' : s(l.caseDeleted),   // its case was deleted, this record kept (point 8)
    bookedSlot: s(l.bookedSlot), outcome: oc || s(l.outcome), followUpDate: s(l.followUpDate), createdAt: l.createdAt || '',
    paid: ps.paid, paidCents: ps.paidCents, paidBy: ps.by, paidOn: ps.on, paidVerified: ps.verified,
    ...(ps.paid === 'waived' ? { paidNote: ps.note } : {}),   // the reason, for the "Waived" pill's hover text — only on a waived row
    ...adminOnlyDelete(l),
  };
}

/** { adminDelete: true } when the lead-only delete would refuse this lead (a case, a retainer, a direct client,
 *  Retained): staff on LEAD_DELETE_EMAILS then get no bin on its row. The server checks again anyway (review 2026-11-09). */
function adminOnlyDelete(l) {
  return require('./deletionService')._internal.leadOnlyRefusal(l || {}) ? { adminDelete: true } : {};
}

/**
 * The Retained tab's Case column: each row's case number, from the Cases page's own short-lived copy of the
 * Client Master rows (dashboardService). Never waits long: if that copy is not to hand within CASE_REFS_WAIT_MS the
 * rows go without (the read carries on and warms the copy for the next load). Never throws.
 * Sets on each row caseRef ('' when unknown) and caseFound (true / false = not on the board / null = not known).
 * Returns true when the Client Master rows were read.
 */
const CASE_REFS_WAIT_MS = 4000;
const COMPLETED_CASE_REFS_WAIT_MS = 600;
async function addCaseRefs(rows, waitMs = CASE_REFS_WAIT_MS) {
  rows.forEach((r) => { r.caseRef = ''; r.caseFound = null; });
  if (!rows.some((r) => r.clientMasterItemId)) return false;
  let items = null;
  try {
    const read = require('./dashboardService').fetchAllItems().catch((e) => { console.warn(`[Consultant] Retained tab: Cases read failed — ${e.message}`); return null; });
    let timer;
    const late = new Promise((res) => { timer = setTimeout(() => res(null), waitMs); });
    items = await Promise.race([read, late]);
    clearTimeout(timer);
  } catch (_) { items = null; }
  if (!Array.isArray(items)) return false;
  const refOf = new Map();
  for (const it of items) {
    if (!it) continue;
    const cv = (it.column_values || []).find((c) => c && c.id === CM_CASE_REF_COL);
    refOf.set(String(it.id), String((cv && cv.text) || '').trim());
  }
  for (const r of rows) {
    if (!r.clientMasterItemId) continue;
    const has = refOf.has(r.clientMasterItemId);
    r.caseFound = has;
    r.caseRef = has ? refOf.get(r.clientMasterItemId) : '';
  }
  return true;
}

/** Option lists for the direct-client form (case types → sub-types, consultants). */
async function getDirectClientOptions() {
  const labels = await directCaseTypeLabels();
  const { CONSULTANTS } = require('../../config/consultantRouting');
  const DL = require('./deadlineService');
  return {
    caseTypes: labels.caseTypes,
    subTypesByCase: labels.subTypesByCase,
    consultants: Object.values(CONSULTANTS).map((c) => c.name),
    deadlineRequired: DL.required(),   // the deadline question (2026-11-05): mandatory at retain unless DEADLINE_REQUIRED=0
    deadlineTypes: DL.TYPES,
  };
}

module.exports = {
  webinarConsentOf,
  REMARK_PRESETS, postRemarkNote, notifyOutcomeChange, LEAD_OUTCOME_LABELS,
  getConsultationQueue, getConsultationDetail, validateAction, applyAction, OUTCOME_LABELS,
  getLeadsQueue, getLeadsQueueAndGlance, getLeadsGlance, getLeadDetail, buildIntakeSections,
  parseSelections, getRetainerPlan, previewRetainerPdf, previewConsultAgreement, getSignedConsultAgreementPdf, getSignedRetainerAgreementPdf,
  resolveFamilyMembers, FAMILY_MEMBER_TYPES, MILESTONE_TRIGGER_STAGES,
  createDirectClient, getDirectClientOptions, getDirectRetainerQueue, invalidateDirectRetainerQueue, findClientMatches, DIRECT_SOURCE,
  createStaffLead, STAFF_LEAD_SOURCES,
  invalidateLeadsQueue, markLeadsQueueStale, _leadsQueueCacheForTests, LEAD_PLAN_ACTIONS, LEAD_PLAN_LOCK_WAIT_MS, leadMovedOn,   // the Lead plan (Round 2)
  classifyLead, consultationDone, completedConsultation, upcomingConsultRows, consultChecklist, listFor, convertRefusal, retainerTab, RETAINED_TAB, RETAINER_TABS, getConsultationsBoard, CASE_REFS_WAIT_MS, addCaseRefs,
  _recordPackageView: recordPackageView, _packageResultLine: packageResultLine,   // test seams
  // Direct consultation (step 2): the shared pieces its service reuses.
  buildConsultPaymentRecord, writeRecordedBooking, slotsOverlap, withRecordLock, postPortalNote, escHtmlNote,
  conflictBody, normalizeLeadLocation,
  followUpDateRequired, FOLLOW_UP_DATE_NEEDED, FOLLOW_UP_DATE_PAST, FOLLOW_UP_DATE_KEPT,   // "Follow-Up needs a date" (2026-11-23)

  directSignBlankOutcome, directSignRefusal, directPendingEsign, directSignedMessage, directSignPreview,   // direct client "Mark retainer signed" (2026-12-08)
};
