/**
 * Lead Service
 *
 * Handles /lead/new form submission, Lead Board CRUD, and AI qualification.
 * Writes ONLY to the Lead Board (never to Client Master — that's handoffService).
 *
 *   createLead(formData)  → creates a Lead Board item + assigns a lead token
 *   qualifyLead(id, data) → Claude API assigns Tier, score, talking points, flags
 *   getLead(id)           → reads a lead back from the Lead Board
 *   updateLead(id, fields)→ writes camelCase fields to the right columns
 */

'use strict';

const { statusText } = require('../utils/mondayStatus');
const mondayApi        = require('./mondayApi');
const leadTokenService = require('./leadTokenService');
const { leadBoardId }  = require('../../config/monday');
const boardCfg         = require('../data/newLeadsBoard.json');

const COLS = boardCfg.columns; // camelCase key → Monday column ID

// Per-column write format. (Status = { label }, Dropdown = { labels: [] }, etc.)
const COL_TYPE = {
  fullName: 'text', email: 'email', phone: 'phone', country: 'text',
  preferredContact: 'dropdown', sourceChannel: 'dropdown', caseTypeInterest: 'dropdown', confirmedCaseType: 'dropdown',
  utmSource: 'text', utmMedium: 'text', utmCampaign: 'text',
  situationDescription: 'long_text', howHeard: 'text',
  tier: 'status', aiScore: 'numbers', aiTalkingPoints: 'long_text', aiComplianceFlags: 'long_text',
  bookingStatus: 'status', preConsultSubmitted: 'status', outcome: 'status', conversionStatus: 'status',
  slotHeldUntil: 'text', bookedSlot: 'text', assignedConsultant: 'text', consultationHeld: 'date',
  meetingType: 'text', squareBookingId: 'text', // in-person/virtual choice + the created Square appointment id
  followUpDate: 'date', leadOwner: 'text', bookedBy: 'text', paymentReviewedBy: 'text', // KPI attribution (consultant portal)
  retainerSent: 'date', retainerSigned: 'date', retainerPaid: 'date', retainerFee: 'numbers',
  squareConsultTxnId: 'text', squareConsultOrderId: 'text', zoomMeetingId: 'text',
  adobeSignAgreementId: 'text', squareRetainerTxnId: 'text', squareRetainerOrderId: 'text',
  clientMasterItemId: 'text', leadToken: 'text',
  oneDriveFolderId: 'text', oneDriveFolderLink: 'link',
  // V2 intake form (TDOT brief sections A–G)
  relationshipWithTdot: 'status', serviceRequired: 'dropdown', whatDoYouWant: 'dropdown',
  insideCanada: 'status', residentialAddress: 'long_text', currentStatus: 'dropdown',
  statusExpiry: 'date', deadlineDate: 'date', deadlineReason: 'dropdown',
  removalOrder: 'status', enforcementLetter: 'status',
  restorationPeriod: 'status', restorationDeadline: 'date',
  recentRefusal: 'status', refusalType: 'dropdown', refusalDate: 'date',
  crsScore: 'numbers', itaDeadline: 'date',
  referredBy: 'text', existingFileType: 'text', consentsAt: 'text',
  // V2 priority engine (rules own tier/priority; AI is second opinion)
  priority: 'status', priorityReasons: 'long_text', aiTierOpinion: 'text', aiDisagrees: 'status',
  bookingInvite: 'status', // "Send" (staff trigger — portal or board) → system emails the booking link → "Sent"
  inviteMessage: 'long_text', // personalized booking-invite body (AI-drafted, staff-edited in the portal)
  inviteSentAt: 'date',    // stamped when the booking-invite email actually goes out
  preConsultPdf: 'link',   // org-share link to the generated pre-consultation PDF in OneDrive
  recordingLink: 'link',   // Zoom cloud-recording / Teams recording share link
  transcriptLink: 'link',  // Teams meeting transcript (Graph → stored in the lead's OneDrive folder)
  meetingLink: 'link',     // consultation join URL (Zoom or Teams — provider-agnostic)
  // V2 family composition (intake) — auto-creates Family Members rows at case-ref time
  hasSpouse: 'status', spouseAccompanying: 'status', childrenCount: 'numbers', childrenAccompanying: 'status',
  // Retainer plan (consultant portal P2) — all INERT (no webhook branches on these)
  selectedTemplate: 'text', selectedScopeAnnex: 'text', selectedSubType: 'text',
  govFee: 'numbers', retainerWithRprf: 'text', retainerHstRate: 'text', retainerMilestones: 'long_text',
  advertisementFee: 'numbers', // LMIA recruitment/advertising disbursement (Annex B line; feedback 2026-08-13)
  milestonePayments: 'long_text', // per-milestone payment state (JSON keyed by index; parallel to retainerMilestones)
  retainerFamilyMembers: 'long_text',
  inviterName: 'text', inviterAddress: 'text', inviterPhone: 'text', inviterEmail: 'text',
  empRepName: 'text', empCompanyName: 'text', empCompanyAddress: 'text',
  empCompanyPhone: 'text', empRepPhone: 'text', empRepEmail: 'text',
  consultAgreementSent: 'date', consultAgreementSigned: 'date',
  consultOption: 'text', // JSON: the booking-page choice {durationMin, feeCents, variationId, consultant}
  // The client's deadline, asked at retain (team meeting 2026-11-05): Deadline / Imaginary, the real date, the promised date
  deadlineType: 'status', actualDeadline: 'date', promisedSubmissionDate: 'date',
  directConsult: 'text',   // New / Follow-up / Existing client = a consultation staff added with "Direct consultation" (step 2, 2026-11-09); the app alone writes it — see src/utils/directConsult.js
  directClient: 'text',    // "Yes" = a direct retainer (walk-in) client — set by the app's Direct retainer form (2026-11-04); see src/utils/directClient.js
  originalChannel: 'text', // how a lead first reached us — kept when it is converted to a direct-retainer client (it still counts as a lead in the KPIs)
  consultPayment: 'text', // JSON: a consultation fee settled outside the booking link (cash / e-transfer / invoice / waived), who recorded it — consultPaymentService alone writes it
  consultCountersign: 'text', // JSON: consult e-sign envelope state {clientEnvelopeId, clientItemId, envelopeId, itemId, signUrl, sentAt, signedAt}
  retainerCountersign: 'text', // JSON: retainer e-sign envelope state (same shape as consultCountersign)
  clientAccountId: 'text',     // Clients-board item id — the person this lead belongs to
  previousCaseRef: 'text',     // reuse seam: the prior application this one carries profile data from
  marketingConsent: 'text', // "<Status> · <channel> · <source> · <YYYY-MM-DD HH:MM> · wording v1" — services/marketingConsent.js (group 3 items 2+3)
  caseDeleted: 'text',         // "date · case number · who" — set when the case was deleted and this consultation record KEPT (2026-11-05, point 8); while set, no new case opens by itself
  leadPlan: 'long_text',       // the Lead plan (Round 2): JSON {v,rev,f,u,r,n,h,c,ro} — services/leadPlanRules alone reads and writes its shape. Its id stays '' until the column is made (scripts/create-lead-plan-column.js)
  cancelReason: 'text',        // why the app cancelled a consultation that was not ready (services/consultAutoCancelRules). Its id stays '' until the column is made (scripts/add-cancel-reason-column.js)
};

const ID_TO_KEY = Object.fromEntries(Object.entries(COLS).map(([k, id]) => [id, k]));

/**
 * Strip INVISIBLE Unicode (zero-width spaces/joiners, direction marks, BOM) —
 * the WhatsApp/iMessage copy-paste artifacts that made an inviter's email
 * undeliverable (U+2060 prefix, Evelyn Valdez 2026-08-26: Documenso emailed
 * "\u2060valdez…@gmail.com" and the co-signer never received the retainer).
 * They pass trim() and every \s-based validator, so they must be stripped at
 * the WRITE layer, not caught by validation.
 */
function stripInvisibles(s) {
  return String(s == null ? '' : s).replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '');
}

function formatValue(type, value) {
  switch (type) {
    case 'email':     { const e = stripInvisibles(value).trim(); return { email: e, text: e }; }
    case 'phone':     return { phone: String(value).replace(/\D/g, ''), countryShortName: 'CA' };
    case 'dropdown':  return { labels: Array.isArray(value) ? value : [String(value)] };
    case 'status':    return { label: String(value) };
    case 'long_text': return { text: String(value) };
    case 'date':      return (value && typeof value === 'object') ? value : { date: String(value) };
    case 'link':      return (value && typeof value === 'object') ? { url: String(value.url), text: String(value.text || value.url) } : { url: String(value), text: String(value) };
    case 'numbers':   return String(value);
    default:          return stripInvisibles(value); // text — invisible chars break signature anchors, email delivery, matching
  }
}

/**
 * Build a column_values object from a {camelCaseKey: value} map.
 * Empty values (undefined/null/'') are skipped — a partial update never blanks a
 * column — UNLESS the key is listed in `clearKeys`, in which case an explicit
 * empty value is written so the column is actually cleared (used by the portal
 * to erase a deselected sub-type / government fee).
 */
function buildCols(fields, clearKeys = []) {
  const clear = new Set(clearKeys);
  const cols = {};
  // A key listed in clearKeys is cleared even when the caller left it out of `fields` (live-found 2026-11-06:
  // the deadline's clears listed the keys without carrying them, so a cleared date stayed on the lead).
  const entries = Object.entries(fields);
  for (const key of clear) if (!(key in fields)) entries.push([key, '']);
  for (const [key, value] of entries) {
    const isEmpty = (value === undefined || value === null || value === '');
    if (isEmpty && !clear.has(key)) continue;
    const colId = COLS[key];
    if (!colId) {
      // Skip safely, but LOUDLY — a silently-dropped key hid the retainer
      // envelope-id write (adobeSignAgreementId) for weeks.
      console.warn(`[Lead] updateLead: no column mapping for key "${key}" — value dropped`);
      continue;
    }
    // Monday's universal clear for change_multiple_column_values is the empty
    // string — typed empties like {date:''} are NOT documented to clear and
    // must never be emitted (first hit: the reissue clearing Retainer Sent).
    cols[colId] = isEmpty ? '' : formatValue(COL_TYPE[key] || 'text', value);
  }
  return cols;
}

/**
 * Create a new Lead Board item from the public form payload, then assign a
 * lead access token. Returns { id, ...formData }.
 */
async function createLead(formData, { groupId, createRetries, skipFolder = false } = {}) {
  const name = (formData.fullName || '').trim() || 'Unnamed Lead';
  // A direct consultation (step 2, 2026-11-09) is created already BOOKED, with its
  // marker — so the row is never a "New" lead on the Leads list, even for a moment.
  // Without the marker column (not made yet) it must not be created at all: a booked
  // row with no marker would get the client reminders (fails closed, 503).
  const direct = String(formData.directConsult == null ? '' : formData.directConsult).trim();
  if (direct) require('../utils/directConsult').assertSetUp();
  console.log(`[Lead] Creating lead for ${formData.email || '(no email)'}${groupId ? ` (group ${groupId})` : ''}`);

  // Phone is set in a follow-up update so a bad phone format can't block creation.
  const createFields = {
    fullName:             formData.fullName,
    email:                formData.email,
    country:              formData.country,
    preferredContact:     formData.preferredContact,
    // a dropdown: create_item cannot add a missing label, so on the direct path it is never sent here (updateLead adds it)
    caseTypeInterest:     direct ? undefined : formData.caseTypeInterest,
    situationDescription: formData.situationDescription,
    residentialAddress:   formData.residentialAddress,
    howHeard:             formData.howHeard,
    referredBy:           formData.referredBy,   // Add lead's Source / Reference second answer (2026-11-04); a text column, skipped when empty
    sourceChannel:        formData.sourceChannel || 'Website',
    directClient:         formData.directClient,   // "Yes" for a Direct retainer form client — AT creation, so the row is never a funnel lead (2026-11-04)
    leadOwner:            formData.leadOwner,   // staff-added leads: who added it (Add-lead group, 2026-10-15)
    // The client's deadline dates (2026-11-05): date columns, AT creation — the direct retainer's case opens from
    // this row at once. (Review 2026-11-06: the keys were handed in but this whitelist dropped them.)
    actualDeadline:          formData.actualDeadline,
    promisedSubmissionDate:  formData.promisedSubmissionDate,
    // Direct consultation only: the booking AT creation. All text / date columns, or
    // status labels that already exist (Booked) — create_item cannot fail on a label.
    // (caseTypeInterest is a dropdown: the direct path writes it with updateLead, which adds labels.)
    ...(direct ? {
      directConsult:      direct,
      bookingStatus:      'Booked',
      bookedSlot:         formData.bookedSlot,
      consultationHeld:   formData.consultationHeld,
      assignedConsultant: formData.assignedConsultant,
      meetingType:        formData.meetingType,
      bookedBy:           formData.bookedBy,
    } : {}),
    conversionStatus:     direct ? 'Booked' : 'New',
  };

  // ALWAYS name the target group. create_item without group_id drops the item
  // into the board's TOP group — which since the "Direct retainer clients"
  // group was added (2026-07-30) meant every website/staff lead was filed
  // among the walk-in retainer clients (found live 2026-08-17; it is what
  // Melanie was looking at when she reported the leads board). Funnel leads
  // belong in the funnel group; only an explicit groupId overrides it.
  const targetGroup = String(groupId || boardCfg.funnelGroupId || '').trim();

  // NEWEST FIRST on the board: Monday appends new items to the BOTTOM of a
  // group, so staff had to scroll past months of old leads to find today's
  // (staff request 2026-08-18 — the admin Leads page was already newest-first,
  // the Monday board was not). Placing the row BEFORE the group's current
  // first item puts it on top. Best-effort: if the anchor read fails the
  // create still runs, it just lands at the bottom as before.
  let anchorId = '';
  if (targetGroup) {
    try {
      const head = await mondayApi.query(
        `query($b:[ID!], $g:[String!]){ boards(ids:$b){ groups(ids:$g){ items_page(limit:1){ items{ id } } } } }`,
        { b: [String(leadBoardId)], g: [targetGroup] }
      );
      anchorId = String(head?.boards?.[0]?.groups?.[0]?.items_page?.items?.[0]?.id || '');
    } catch (err) {
      console.warn(`[Lead] top-of-group anchor read failed (${err.message}) — the new lead will land at the bottom`);
    }
  }

  const result = targetGroup
    ? await mondayApi.query(
        anchorId
          ? `mutation($boardId: ID!, $groupId: String!, $name: String!, $cols: JSON!, $rel: ID!) {
               create_item(board_id: $boardId, group_id: $groupId, item_name: $name, column_values: $cols,
                           position_relative_method: before_at, relative_to: $rel) { id }
             }`
          : `mutation($boardId: ID!, $groupId: String!, $name: String!, $cols: JSON!) {
               create_item(board_id: $boardId, group_id: $groupId, item_name: $name, column_values: $cols) { id }
             }`,
        { boardId: String(leadBoardId), groupId: targetGroup, name, cols: JSON.stringify(buildCols(createFields)),
          ...(anchorId ? { rel: anchorId } : {}) },
        createRetries   // undefined = Monday's usual re-sends; 0 for a caller that must never create twice (email → lead)
      )
    : await mondayApi.query(
        `mutation($boardId: ID!, $name: String!, $cols: JSON!) {
           create_item(board_id: $boardId, item_name: $name, column_values: $cols) { id }
         }`,
        { boardId: String(leadBoardId), name, cols: JSON.stringify(buildCols(createFields)) },
        createRetries
      );

  const id = result?.create_item?.id;
  if (!id) throw new Error('Lead create_item returned no ID');
  _snapshotChanged();   // the Leads page's next load must show the new lead

  // Best-effort phone write (non-fatal).
  if (formData.phone) {
    try {
      await updateLead(id, { phone: formData.phone });
    } catch (err) {
      console.warn(`[Lead] Phone write failed for ${id}: ${err.message}`);
    }
  }

  // Assign a lead token so booking/consult links work later.
  try {
    await leadTokenService.ensureToken(id);
  } catch (err) {
    console.warn(`[Lead] Token assignment failed for ${id}: ${err.message}`);
  }

  // Create the client's OneDrive folder now (named "{Name} - LEAD-{id}") so
  // intake uploads have a home; it gets renamed to "{Name} - {CaseRef}" when
  // the case reference is generated. Fire-and-forget: an OneDrive outage must
  // never block lead creation.
  // skipFolder (direct consultation, step 2): a follow-up or an existing client's
  // consultation is not a new client — no empty "{Name} - LEAD-{id}" folder for it.
  if (skipFolder) {
    console.log(`[Lead] Created lead ${id} (${name}) — no OneDrive folder (not a new client)`);
    return { id, ...formData };
  }
  try {
    const oneDrive = require('./oneDriveService');
    oneDrive.ensureLeadFolder({ fullName: name, leadId: id })
      .then((folder) => updateLead(id, {
        oneDriveFolderId:   folder.id,
        oneDriveFolderLink: { url: folder.url, text: 'Open client folder' },
      }))
      .then(() => console.log(`[Lead] OneDrive folder linked for lead ${id}`))
      .catch((err) => console.warn(`[Lead] OneDrive folder creation failed for ${id} (non-fatal): ${err.message}`));
  } catch (err) {
    console.warn(`[Lead] OneDrive service unavailable (non-fatal): ${err.message}`);
  }

  console.log(`[Lead] Created lead ${id} (${name})`);
  return { id, ...formData };
}

/**
 * Update a lead with a {camelCaseKey: value} map of fields.
 * create_labels_if_missing lets status/dropdown labels auto-create on first
 * use — REQUIRED for the V2 intake columns (created empty). All public-form
 * values are whitelist-validated in intakeFormService before reaching here,
 * so the public cannot mint junk labels.
 */
/*
 * Two opt-in extras (the Lead plan save, Round 2 — every other caller is unchanged):
 *  opts.readBack: ['key', …] — the mutation's OWN answer carries those columns as Monday saved them (no extra
 *    call); each is compared with what was sent (JSON deep-equal when it is JSON, since Monday may re-space it;
 *    else the trimmed text). A mismatch throws err.unconfirmed = true — logged, never retried.
 *  opts.snapshot: 'patch' — after a CONFIRMED write the shared list copy gets the sent values on its row
 *    (leadSnapshot.patchLead) instead of invalidate(), so the next list load does not wait for a whole-board read.
 *    An unconfirmed write invalidates as always.
 */
async function updateLead(leadId, fields, opts = {}) {
  const cols = buildCols(fields, opts.clearKeys || []);
  if (!Object.keys(cols).length) return;
  const backKeys = Array.isArray(opts.readBack) ? opts.readBack.filter((k) => COLS[k] && cols[COLS[k]] !== undefined) : [];
  const answer = backKeys.length
    ? `{ id column_values(ids: [${backKeys.map((k) => JSON.stringify(COLS[k])).join(', ')}]) { id text } }`
    : '{ id }';
  const data = await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $cols: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $cols, create_labels_if_missing: true) ${answer}
     }`,
    { boardId: String(leadBoardId), itemId: String(leadId), cols: JSON.stringify(cols) }
  );
  if (backKeys.length) {
    const got = ((data && data.change_multiple_column_values && data.change_multiple_column_values.column_values) || []);
    for (const k of backKeys) {
      const cell = got.find((c) => c && c.id === COLS[k]);
      if (!readBackMatches(fields[k], cell ? cell.text : undefined)) {
        console.warn(`[Lead] updateLead(${leadId}): the saved "${k}" could not be confirmed from Monday's answer — not retried`);
        _snapshotChanged();
        const e = new Error('Saved, but the saved copy could not be confirmed — reload.');
        e.unconfirmed = true;
        throw e;
      }
    }
  }
  if (opts.snapshot === 'patch') {
    try { require('./leadSnapshot').patchLead(leadId, fields); } catch (_) { _snapshotChanged(); }
    return;
  }
  // The list pages read a shared copy of the board (leadSnapshot): after any lead
  // write their next load waits for data read after it — an outcome just set, a
  // retainer just sent, a consultant just pinned must not read as before.
  _snapshotChanged();
}
function _snapshotChanged() { try { require('./leadSnapshot').invalidate(); } catch (_) { /* the copy is a convenience */ } }

/** Does Monday's saved text match what was sent? JSON → deep-equal (Monday may re-space it); else the trimmed text. */
function readBackMatches(sent, savedText) {
  if (savedText == null) return false;
  const a = String(sent == null ? '' : sent).trim(), b = String(savedText).trim();
  if (a === b) return true;
  let x, y;
  try { x = JSON.parse(a); y = JSON.parse(b); } catch (_) { return false; }
  return require('util').isDeepStrictEqual(x, y);
}

/** The lead's row name on the Lead Board (the item name — the Full Name column is written by updateLead). */
async function renameLead(leadId, name) {
  const n = stripInvisibles(String(name || '')).replace(/\s+/g, ' ').trim();
  if (!n) throw new Error('A lead needs a name');
  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $v: String!) { change_simple_column_value(board_id: $boardId, item_id: $itemId, column_id: "name", value: $v) { id } }`,
    { boardId: String(leadBoardId), itemId: String(leadId), v: n });
  _snapshotChanged();
}

/**
 * Find a lead by the value of one of its columns (e.g. a Square order id).
 * @param {string} key  camelCase column key (must exist in COLS)
 * @returns {Promise<object|null>} the lead (camelCase), or null
 */
async function findByColumnValue(key, value) {
  const colId = COLS[key];
  if (!colId || !value) return null;
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(limit: 1, board_id: $boardId, columns: [{ column_id: $colId, column_values: [$val] }]) {
         items { id }
       }
     }`,
    { boardId: String(leadBoardId), colId, val: String(value) }
  );
  const id = data?.items_page_by_column_values?.items?.[0]?.id;
  return id ? getLead(id) : null;
}

/**
 * Every lead whose column matches — findByColumnValue stops at the FIRST hit,
 * which silently hides duplicates (e.g. one email across several leads). Callers
 * that must reason about all of them (duplicate guards) need the full set.
 * @returns {Promise<object[]>} matching leads (camelCase), newest-id last
 */
async function findAllByColumnValue(key, value, { limit = 50, allPages = false } = {}) {
  const colId = COLS[key];
  if (!colId || !value) return [];
  // Every matching row, page after page (the Booked population only grows — 123 on 2026-11-09).
  if (allPages) return (await pageItemsByColumnValue(key, value)).map(parseItem);
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!, $limit: Int!) {
       ${findAllPart('$val')}
     }`,
    { boardId: String(leadBoardId), colId, val: String(value), limit }
  );
  const items = data?.items_page_by_column_values?.items || [];
  return items.map(parseItem);
}

/** One findAllByColumnValue read, for the value in variable `v` — the same text alone or as part of a batch. */
const findAllPart = (v) => `items_page_by_column_values(limit: $limit, board_id: $boardId, columns: [{ column_id: $colId, column_values: [${v}] }]) {
         items { id name created_at column_values { id text value } }
       }`;

/**
 * findAllByColumnValue for many values in ONE request (the needs-attention check, switch
 * MONDAY_TRIM_NEEDS_ATTENTION): each value is its own part (a0, a1…) with the very same read
 * and limit. Returns value → leads (parsed as findAllByColumnValue does) for each value the
 * answer carries; a value whose part is missing or null is left out (ask it again on its own).
 * Throws when the request fails. Keep it to 25 values a call.
 */
async function findAllByColumnValueMany(key, values, { limit = 50 } = {}) {
  const colId = COLS[key];
  const out = new Map();
  const ask = [];
  for (const value of values) {
    if (!colId || !value) out.set(value, []);       // as findAllByColumnValue: nothing to ask
    else ask.push(value);
  }
  if (!ask.length) return out;
  const vars = { boardId: String(leadBoardId), colId, limit };
  ask.forEach((value, i) => { vars[`v${i}`] = String(value); });
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $limit: Int!, ${ask.map((_, i) => `$v${i}: String!`).join(', ')}) {
       ${ask.map((_, i) => `a${i}: ${findAllPart(`$v${i}`)}`).join('\n       ')}
     }`,
    vars
  );
  ask.forEach((value, i) => {
    const page = data && data[`a${i}`];
    if (page) out.set(value, (page.items || []).map(parseItem));
  });
  return out;
}

/**
 * THE paged reader for rows matched on one column (step 2, 2026-11-09): pages of
 * 100 with the cursor followed, so no row past the first page is ever missed — the
 * four Booked-lead jobs (reminders, the form chase, the post-consultation nudge and
 * recordings, transcripts, the package sweep) each read only the first 200 before.
 * Raw items ({ id, name, created_at, column_values[{id,text,value}], updates? }).
 *   columnIds — only these columns (empty ids dropped); null = every column
 *   updates   — also the item's latest notes, updates(limit: 25) { body }
 * A missing first page reads as no rows (as before); a page cap left with rows
 * remaining is said LOUDLY — the result is then partial.
 */
const PAGED_SIZE = 100;
const PAGED_MAX_PAGES = 100;   // 10,000 rows — far beyond plausible
async function pageItemsByColumnValue(key, value, { columnIds = null, updates = false, pageSize = PAGED_SIZE, maxPages = PAGED_MAX_PAGES } = {}) {
  const colId = COLS[key];
  if (!colId) throw new Error(`pageItemsByColumnValue: no column mapping for key "${key}"`);
  const ids = Array.isArray(columnIds) ? [...new Set(columnIds.map((c) => String(c == null ? '' : c).trim()).filter(Boolean))] : null;
  const cols = ids ? `column_values(ids: [${ids.map((c) => JSON.stringify(c)).join(', ')}])` : 'column_values';
  const fields = `cursor items { id name created_at${updates ? ' updates(limit: 25) { body }' : ''} ${cols} { id text value } }`;
  const first = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(limit: ${pageSize}, board_id: $boardId, columns: [{ column_id: $colId, column_values: [$val] }]) { ${fields} }
     }`,
    { boardId: String(leadBoardId), colId, val: String(value) }
  );
  const out = [...(first?.items_page_by_column_values?.items || [])];
  let cursor = first?.items_page_by_column_values?.cursor || null;
  let pages = 1;
  while (cursor && pages < maxPages) {
    const next = await mondayApi.query(
      `query($cursor: String!) { next_items_page(limit: ${pageSize}, cursor: $cursor) { ${fields} } }`, { cursor });
    pages++;
    const page = next?.next_items_page;
    if (!page) throw new Error(`the Lead Board stopped answering after ${out.length} "${value}" rows (page ${pages})`);
    out.push(...(page.items || []));
    cursor = page.cursor || null;
  }
  if (cursor) console.warn(`[Lead] ${key}="${value}": the ${maxPages}-page cap was reached with rows remaining — the list is PARTIAL (${out.length} rows read)`);
  return out;
}

/** Every Booked lead, raw (the reminder / nudge / transcript jobs pick their columns). */
function readBookedLeadItems(opts = {}) { return pageItemsByColumnValue('bookingStatus', 'Booked', opts); }

/** Parse a raw Monday item ({id,name,created_at?,column_values[{id,text,value}]})
 *  into a camelCase lead object, using the board's column map. Shared by getLead
 *  (single) and listAllLeads (bulk) so the parsing lives in ONE place. */
function parseItem(item) {
  if (!item) return null;
  const lead = { id: item.id, name: item.name, fullName: item.name };
  if (item.created_at) lead.createdAt = item.created_at;
  for (const cv of item.column_values || []) {
    const key = ID_TO_KEY[cv.id];
    if (!key) continue;
    if (COL_TYPE[key] === 'link') {
      // Link columns: .text is "display text - url" mashed together — read the
      // bare URL from the JSON value instead.
      let url = '';
      try { url = JSON.parse(cv.value || '{}').url || ''; }
      catch (err) { console.warn(`[Lead] Link column parse failed for item ${item.id} col ${cv.id}: ${err.message}`); }
      lead[key] = url;
    } else if (COL_TYPE[key] === 'status') {
      // An EMPTY status cell reads '' — never the label Monday shows on empty cells (utils/mondayStatus).
      lead[key] = statusText(cv);
    } else {
      lead[key] = cv.text || '';
    }
  }
  // The person's readable Client ID ("CL-2026-00042"): the Lead Board "Client ID" copy — a plain text column the
  // app writes (clientAccountService) and the hourly healer keeps right. Set ONLY when this read carried that
  // column (a read without it never makes a blank); a stored ID only (clientIdDisplay.shownId), else ''. Staff
  // type it as the Otter recording title (Faran 2026-11-26) — the consultation record shows it.
  const cidCol = require('./clientIdDisplay').columns().lead;
  if (cidCol) {
    const cv = (item.column_values || []).find((c) => c && c.id === cidCol);
    if (cv) lead.clientId = require('./clientIdDisplay').shownId(cv.text);
  }
  // Column may be empty on staff-created rows — fall back to the item name,
  // but never to the "Unnamed Lead" placeholder (handoff should fail loudly
  // for those rather than create a junk-named case + folder).
  if (!lead.fullName && item.name !== 'Unnamed Lead') lead.fullName = item.name;
  // When the Outcome was last set — Monday's changed_at on the status value. The lists tell today's
  // outcome from one left by an earlier consultation with it, and so does the consultation record
  // (its way back to the right list, 2026-11-05) — one place, so a lead read anywhere carries it.
  const oc = (item.column_values || []).find((cv) => cv.id === COLS.outcome);
  let outcomeAt = '';
  try { outcomeAt = String((oc && oc.value && JSON.parse(oc.value).changed_at) || ''); } catch (_) { /* unreadable value — unknown */ }
  lead.outcomeChangedAt = outcomeAt;
  // When the Booking Status was last set — the same changed_at, read the same way (the Consultations list's "Booked on"
  // falls back to it while the status is Booked; utils/consultBookedAt). Set ONLY when this read carried that column
  // (a trimmed read without it keeps the lead's shape as it was); '' when the value has no time.
  const bs = (item.column_values || []).find((cv) => cv && cv.id === COLS.bookingStatus);
  if (bs) {
    let bookingAt = '';
    try { bookingAt = String((bs.value && JSON.parse(bs.value).changed_at) || ''); } catch (_) { /* unreadable value — unknown */ }
    lead.bookingStatusChangedAt = bookingAt;
  }
  // "Webinar" (Faran 2026-11-11) sits on the Outcome column but is a mark on a LEAD, not a consultation outcome.
  // It is taken off `outcome` HERE — the one place every lead is read — so no reader anywhere (the consultation
  // package, the "set the outcome" nudge, the direct-consultation checks, the retainer hold, the lists) can take it
  // for "the consultation has been decided" (review 2026-11-11). The lead page and the Leads list read `webinar`.
  if (require('../../config/outcomes').isWebinar(lead.outcome)) {
    lead.webinar = 'Yes'; lead.webinarAt = outcomeAt;
    lead.outcome = ''; lead.outcomeChangedAt = '';
  }
  return lead;
}

/** Read a lead back from the Lead Board as a camelCase object. */
async function getLead(leadId) {
  const data = await mondayApi.query(
    `query($itemId: ID!) {
       items(ids: [$itemId]) { id name created_at column_values { id text value } }
     }`,
    { itemId: String(leadId) }
  );
  return parseItem(data?.items?.[0]);
}

/**
 * Paginate the ENTIRE Lead Board into parsed lead objects (each incl. createdAt) —
 * for aggregate reporting/KPIs. Cursor-based; capped to avoid a runaway. Heavy, so
 * callers should cache the result for a short window rather than call it per request.
 *
 * Called with no `keys` it reads every column, 100 rows a page — exactly as always (the
 * scripts need every column). `keys` (lead field names) asks Monday for those columns only,
 * and `pageSize` (at most 500, Monday's items_page maximum) reads more rows per call — for a
 * job that reads a few fields of every lead (the status sync, switch MONDAY_TRIM_STATUS_SYNC).
 * Each field is parsed from its own column, so the fields asked for read exactly as in a full read.
 */
async function listAllLeads({ max = 100000, keys = null, pageSize = 100 } = {}) {
  let cvSel = 'column_values { id text value }';
  if (keys) {
    const unknown = keys.filter((k) => !COLS[k]);
    if (unknown.length) throw new Error(`listAllLeads: unknown lead field(s) ${unknown.join(', ')}`);
    cvSel = `column_values(ids: [${keys.map((k) => JSON.stringify(COLS[k])).join(', ')}]) { id text value }`;
  }
  const limit = Math.min(500, Math.max(1, Math.floor(Number(pageSize)) || 100));
  const out = [];
  let cursor = null;
  do {
    const data = await mondayApi.query(
      `query($boardId: ID!, $cursor: String) {
         boards(ids: [$boardId]) {
           items_page(limit: ${limit}, cursor: $cursor) {
             cursor
             items { id name created_at ${cvSel} }
           }
         }
       }`,
      { boardId: String(leadBoardId), cursor }
    );
    const page = data?.boards?.[0]?.items_page;
    for (const it of (page?.items || [])) out.push(parseItem(it));
    cursor = page?.cursor || null;
  } while (cursor && out.length < max);
  // Never silently truncate an aggregate (KPIs) — a hit cap means partial data.
  if (cursor) console.warn(`[Lead] listAllLeads hit the ${max}-item safety cap with more pages remaining — aggregates are PARTIAL. Raise the cap.`);
  return out;
}

// ─── AI qualification ─────────────────────────────────────────────────────────

const Anthropic = require('@anthropic-ai/sdk');
// Claude Sonnet 4.5 was retired on the API on 2026-11-30 (every call failed with
// not_found_error); the owner chose Claude Sonnet 5.5 (2026-12-08). Exact id, no date suffix.
const DEFAULT_QUALIFY_MODEL = 'claude-sonnet-5-5';
// Model ids the API no longer serves. An ANTHROPIC_MODEL left pointing at one of these
// (e.g. an old 'claude-sonnet-4-5' left in the host's env) would keep every call failing, so it
// is ignored with a warning. Prefix match — keep entries specific so live ids
// (claude-opus-4-8, claude-sonnet-4-6, ...) never match.
const RETIRED_MODEL_PREFIXES = [
  'claude-sonnet-4-5', 'claude-3-', 'claude-2', 'claude-instant', 'claude-1',
  'claude-sonnet-4-0', 'claude-sonnet-4-20250514', 'claude-opus-4-0', 'claude-opus-4-1', 'claude-opus-4-20250514',
];

/**
 * The model qualifyLead asks, read at CALL time (so a changed env is seen without a
 * restart, and a test can set it). ANTHROPIC_MODEL overrides the default unless it
 * names a retired model — then one warning and the default.
 * @returns {string}
 */
function resolveQualifyModel() {
  const fromEnv = String(process.env.ANTHROPIC_MODEL || '').trim();
  if (!fromEnv) return DEFAULT_QUALIFY_MODEL;
  if (RETIRED_MODEL_PREFIXES.some((p) => fromEnv.startsWith(p))) {
    console.warn(`[Lead] ANTHROPIC_MODEL "${fromEnv}" is a retired model — ignored; using ${DEFAULT_QUALIFY_MODEL}`);
    return DEFAULT_QUALIFY_MODEL;
  }
  return fromEnv;
}

let _anthropic = null;
let _anthropicOverride = null;   // tests only — see _setAnthropicClientForTest
function getAnthropic() {
  if (_anthropicOverride) return _anthropicOverride;
  if (_anthropic) return _anthropic;
  const Ctor = Anthropic.default || Anthropic;
  _anthropic = new Ctor({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}
/** Tests only: put a fake Anthropic client in place (null puts the real one back). Refuses outside the node test runner. */
function _setAnthropicClientForTest(client) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error('the Anthropic client can only be replaced inside the test runner');
  _anthropicOverride = client || null;
}

const QUALIFY_SYSTEM_PROMPT = `You are an immigration lead qualifier for TDOT Immigration (a Toronto-based RCIC firm).
Given a prospective client's situation, assign:
1. Tier — one of: T0 (emergency, same-day), T1 (urgent, 24-48h), T2 (standard new client), T3 (referral, lower-priority), T4 (quick consultation only), Newsletter (ineligible but interested), Decline (not a fit)
2. AI Eligibility Score — an integer 0-100 for likelihood of becoming a paying client
3. Talking Points — 3-5 short bullet points the consultant should cover
4. Compliance Flags — any RCIC ethical concerns (e.g. unrealistic expectations, unauthorized representation); empty array if none

Return ONLY valid JSON, no markdown, in exactly this shape:
{ "tier": "T2", "score": 75, "talkingPoints": ["..."], "complianceFlags": ["..."] }`;

function parseJsonLoose(text) {
  const cleaned = String(text).replace(/```json\s*|\s*```/g, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  return JSON.parse(match ? match[0] : cleaned);
}

/**
 * Qualify a lead with Claude → write Tier, score, talking points, flags, and
 * set Conversion Status = Qualified. Fire-and-forget from the route.
 * @param {string} leadId
 * @param {object} [data] optional in-memory lead data (avoids a board re-read race)
 */
async function qualifyLead(leadId, data) {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('[Lead] ANTHROPIC_API_KEY not set — skipping qualification');
    return null;
  }
  const lead = data || (await getLead(leadId)) || {};

  const opt = (label, v) => (String(v || '').trim() ? `\n${label}: ${v}` : '');
  const userPrompt = `Lead details:
Name: ${lead.fullName || ''}
Country: ${lead.country || ''}
Case Type Interest: ${lead.caseTypeInterest || ''}
Situation: ${lead.situationDescription || 'Not provided'}
Source: ${lead.sourceChannel || 'Website'}`
    + opt('Specific service requested', lead.serviceRequired)
    + opt('Inside Canada', lead.insideCanada)
    + opt('Current status', lead.currentStatus)
    + opt('Status expiry', lead.statusExpiry)
    + opt('Urgent deadline', lead.deadlineDate ? `${lead.deadlineDate} (${lead.deadlineReason || 'reason not given'})` : '')
    + opt('Removal/enforcement order', lead.removalOrder)
    + opt('CBSA/IRCC letter received', lead.enforcementLetter)
    + opt('In restoration period', lead.restorationPeriod)
    + opt('Recent refusal', lead.recentRefusal === 'Yes' ? `${lead.refusalType || ''} ${lead.refusalDate || ''}`.trim() : '')
    + opt('CRS score', lead.crsScore);

  // Claude Sonnet 5.5: thinking is on (adaptive) by default and counts toward
  // max_tokens, hence 16000 (still non-streaming: under the SDK's 10-minute rule).
  // effort 'low' — this is a classification. No thinking / temperature params
  // (both rejected on this model).
  const aiNote = (ok, code, status) => { try { require('./serviceHealth').note('ai', 'lead-opinion', ok, code, status); } catch (_) { /* watch only */ } };
  let response;
  try {
    response = await getAnthropic().messages.create({
      model: resolveQualifyModel(),
      max_tokens: 16000,
      output_config: { effort: 'low' },
      system: QUALIFY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userPrompt }],
    });
  } catch (err) {
    try {
      const sh = require('./serviceHealth');
      const st = sh.statusFromError(err);
      aiNote(false, st === 402 ? 'not-available' : sh.codeFromError(err), st);
    } catch (_) { /* watch only */ }
    throw err;
  }

  // Nothing is written to the lead unless the answer is complete and usable.
  const stop = response && response.stop_reason;
  if (stop === 'refusal') {
    const category = (response.stop_details && response.stop_details.category) || 'none given';
    aiNote(false, 'unusable-answer');
    console.warn(`[Lead] AI opinion for ${leadId}: the model declined (refusal, category ${category}) — nothing written`);
    return null;
  }
  if (stop === 'max_tokens') {
    aiNote(false, 'unusable-answer');
    console.warn(`[Lead] AI opinion for ${leadId}: the answer was cut off (max_tokens) — nothing written`);
    return null;
  }
  // The answer can START with a thinking block (empty text by default) — read the text blocks, never content[0].
  const text = (Array.isArray(response && response.content) ? response.content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
  if (!text.trim()) {
    aiNote(false, 'unusable-answer');
    console.warn(`[Lead] AI opinion for ${leadId}: no text in the answer (stop_reason ${stop || 'none'}) — nothing written`);
    return null;
  }
  let result;
  try {
    result = parseJsonLoose(text);
  } catch (e) {
    aiNote(false, 'unusable-answer');
    console.warn(`[Lead] AI opinion for ${leadId}: the answer was not valid JSON (${e && e.name ? e.name : 'error'}) — nothing written`);
    return null;
  }
  if (!result || typeof result.tier !== 'string' || !result.tier.trim()) {
    aiNote(false, 'unusable-answer');
    console.warn(`[Lead] AI opinion for ${leadId}: the answer had no tier — nothing written`);
    return null;
  }

  aiNote(true);

  // The AI is a SECOND OPINION: the deterministic rules engine
  // (leadPriorityService) owns the Tier/Priority columns. The AI writes its
  // own view to "AI Tier Opinion" and we flag when it is MORE alarmed than
  // the rules (or thinks the lead is no fit at all) so staff take a look.
  const update = {
    aiTierOpinion:     result.tier,
    aiScore:           result.score,
    aiTalkingPoints:   Array.isArray(result.talkingPoints) ? result.talkingPoints.join('\n') : (result.talkingPoints || ''),
    aiComplianceFlags: Array.isArray(result.complianceFlags) ? result.complianceFlags.join('\n') : (result.complianceFlags || ''),
    conversionStatus:  'Qualified',
  };
  let disagrees = false;
  const rulesPriority = lead.rulesPriority || lead.priority || '';
  if (rulesPriority) {
    const { aiDisagreement } = require('./leadPriorityService');
    disagrees = aiDisagreement(rulesPriority, result.tier);
    update.aiDisagrees = disagrees ? 'Yes' : 'No';
  }
  // Legacy fallback: if no rules priority exists (lead created outside the V2
  // intake flow), the AI tier remains the only signal — keep writing it.
  if (!rulesPriority) update.tier = result.tier;

  await updateLead(leadId, update);

  if (disagrees) {
    try {
      await mondayApi.query(
        `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
        { itemId: String(leadId),
          body: `🤖 AI second opinion DISAGREES with the rules engine: rules say "${rulesPriority}", AI suggests "${result.tier}". ` +
                `The AI may have picked something up from the free-text situation — please review before actioning.` }
      );
    } catch (_) { /* note is best-effort */ }
  }

  console.log(`[Lead] AI opinion for ${leadId}: ${result.tier} (score ${result.score})${rulesPriority ? ` · rules=${rulesPriority} · disagrees=${disagrees}` : ' · legacy tier write'}`);
  return result;
}

/**
 * The booking-invite body — a FIXED, compliance-safe paragraph (user directive
 * 2026-07-31): the invite must say NOTHING about the client's case condition,
 * eligibility, or prospects — no summaries of their situation, no hopeful
 * thoughts, no promises. Personalization is limited to the greeting (added by
 * the email template) and the service name below. Deterministic on purpose —
 * this used to be AI-drafted, and a generative draft can always improvise a
 * case-condition remark; a template cannot.
 */
function inviteServicePhrase(lead) {
  let s = String(lead.confirmedCaseType || lead.serviceRequired || lead.caseTypeInterest || '').trim();
  // Light normalization so the sentence reads naturally.
  if (/^express entry/i.test(s)) s = 'Express Entry';
  return s || 'immigration';
}

async function generateInviteMessage(lead) {
  return `A paid consultation will let us review your specific situation in detail, assess your eligibility factors, and map out the right strategy for your ${inviteServicePhrase(lead)} journey. To book your consultation with one of our Regulated Canadian Immigration Consultants, please use the button below.`;
}

module.exports = {
  stripInvisibles, createLead, qualifyLead, generateInviteMessage, getLead, updateLead, readBackMatches, buildCols, renameLead, findByColumnValue, findAllByColumnValue, findAllByColumnValueMany, listAllLeads, parseItem,
  pageItemsByColumnValue, readBookedLeadItems, PAGED_SIZE,
  resolveQualifyModel, DEFAULT_QUALIFY_MODEL,
  _setAnthropicClientForTest,   // tests only: swap in a fake Anthropic client — refuses outside the node test runner
};
