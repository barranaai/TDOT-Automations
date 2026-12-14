/**
 * Case Readiness Calculation Service
 *
 * Calculates document readiness percentages and blocking counts for a case,
 * then writes the results back to the Client Master Board. Also fires stage
 * gates when the case crosses the readiness threshold.
 *
 * Q Readiness is written by htmlQuestionnaireService — on every client SAVE
 * (progress sync, since 2026-09-08) and on Submit. This service preserves
 * that stored value — never overwrites it. Because the % now moves BEFORE
 * submission, the stage gates below also require Q Completion Status = Done
 * (the questionnaire was submitted); a high in-progress % never advances a case.
 *
 * Called from:
 *  - htmlQuestionnaireService (after client submits form)
 *  - documentFormService      (after client uploads a file)
 *  - documentReviewService    (after staff marks reviewed / requests rework)
 *  - scheduler                (daily, before SLA & Risk Engine runs)
 */

const mondayApi        = require('./mondayApi');
const stageGateService = require('./stageGateService');
const { clientMasterBoardId, templateBoardId } = require('../../config/monday');

const D_BOARD_ID   = process.env.MONDAY_EXECUTION_BOARD_ID   || '18401875593';
const SLA_BOARD_ID = process.env.MONDAY_SLA_CONFIG_BOARD_ID  || '18402401449';

// ─── Column IDs — Document Execution Board ────────────────────────────────────
const D_COLS = {
  caseRef:            'text_mm0z2cck',
  countsTowardReady:  'lookup_mm0zhkkd',   // mirror → "Yes" / "No"  (broken — see T_COLS fallback)
  documentStatus:     'color_mm0zwgvr',    // text: Reviewed / Received / Missing / etc.
  blockingDoc:        'lookup_mm0zb0p6',   // mirror → "Yes" / "No"  (broken — see T_COLS fallback)
  requiredType:       'lookup_mm0z1chx',   // mirror → "Mandatory" / "Conditional" / "Optional"  (broken)
  intakeItemId:       'text_mm0zfsp1',     // stores the template item ID (used for direct lookup)
};

// ─── Column IDs — Document Checklist Template Board (source of truth) ────────
// The mirror columns on the Execution Board depend on a board_relation that the
// Monday.com API cannot reliably set.  As a workaround, the readiness engine
// fetches these values directly from the Template Board using the intakeItemId
// stored on each execution item.
const T_COLS = {
  countsTowardReady:  'color_mm0x78rc',    // status: "Yes" / "No"
  blockingFlag:       'color_mm0xmrw',     // status: "Yes" / "No"
  requiredType:       'dropdown_mm0x9v5q', // dropdown: "Mandatory" / "Conditional" / "Optional"
};

// Map: template column ID → execution mirror column ID (for enrichment)
const TMPL_TO_EXEC_MAP = {
  [T_COLS.countsTowardReady]: D_COLS.countsTowardReady,
  [T_COLS.blockingFlag]:      D_COLS.blockingDoc,
  [T_COLS.requiredType]:      D_COLS.requiredType,
};

// ─── Column IDs — Client Master Board ────────────────────────────────────────
const CM = {
  caseRef:             'text_mm142s49',
  caseType:            'dropdown_mm0xd1qn',
  caseStage:           'color_mm0x8faa',
  automationLock:      'color_mm0x3x1x',
  qReadiness:          'numeric_mm0x9dea',
  docReadiness:        'numeric_mm0x5g9x',
  docUploaded:         'numeric_mm2njqk1',   // % of countable docs the client has uploaded (in pipeline)
  blockingQCount:      'numeric_mm0xbpn1',
  blockingDocCount:    'numeric_mm0xje6p',
  missingRequired:     'numeric_mm0x6qy4',
  qCompletionStatus:   'color_mm0x9s08',    // labels: Done / Working on it
  docThresholdMet:     'color_mm0xvxq2',    // labels: Yes / No
  readyForReview:      'color_mm0xh2fh',    // labels: Done / Working on it
  caseManager:         'multiple_person_mm0xhmgk',
  opsSupervisor:       'multiple_person_mm0xp0sq',
  accessToken:         'text_mm0x6haq',
  chasingStage:        'color_mm1abve4',
};

// ─── Column IDs — SLA Config Board ───────────────────────────────────────────
const SLA_MIN_THRESHOLD_COL = 'numeric_mm13t15j';
const SLA_ACTIVE_COL        = 'color_mm1361s8';

// Full lock requires 100% on both boards with zero blocking items
const FULL_LOCK_THRESHOLD = 100;

// ─── Load minimum readiness thresholds per case type ─────────────────────────

let _thresholdCache    = null;
let _thresholdCacheAge = 0;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

async function loadThresholds() {
  if (_thresholdCache && Date.now() - _thresholdCacheAge < CACHE_TTL_MS) {
    return _thresholdCache;
  }
  const data = await mondayApi.query(
    `query($boardId: ID!) {
       boards(ids: [$boardId]) {
         items_page(limit: 100) {
           items {
             name
             column_values(ids: ["${SLA_MIN_THRESHOLD_COL}", "${SLA_ACTIVE_COL}"]) { id text }
           }
         }
       }
     }`,
    { boardId: SLA_BOARD_ID }
  );
  const map = {};
  for (const item of data.boards[0].items_page.items) {
    const col = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
    if (col(SLA_ACTIVE_COL) !== 'Yes') continue;
    map[item.name] = parseFloat(col(SLA_MIN_THRESHOLD_COL)) || 80;
  }
  _thresholdCache    = map;
  _thresholdCacheAge = Date.now();
  return map;
}

// ─── Query execution board items for a case ──────────────────────────────────

// One checklist read for the case ref in variable `v` — the very same text alone (fetchExecutionItems)
// and as each part of a batched read (fetchExecutionItemsMany), so the two can never drift apart.
const execItemsPart = (fetchColIds, v) => `items_page_by_column_values(
         limit: 500,
         board_id: $boardId,
         columns: [{ column_id: $colId, column_values: [${v}] }]
       ) {
         items {
           id
           column_values(ids: ${JSON.stringify(fetchColIds)}) { id text }
         }
       }`;

async function fetchExecutionItems(boardId, caseRefColId, fetchColIds, caseRef) {
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       ${execItemsPart(fetchColIds, '$val')}
     }`,
    { boardId: boardId, colId: caseRefColId, val: caseRef }
  );
  return data?.items_page_by_column_values?.items || [];
}

/**
 * fetchExecutionItems for many case refs in ONE request (the daily check, switch
 * MONDAY_TRIM_READINESS): each ref is its own part (a0, a1…) with the very same read, so
 * each part answers exactly what the single read would. Returns ref → rows for each ref
 * the answer carries; a ref whose part is missing or null is left out (read it again on
 * its own). Throws when the request fails. Keep it to 25 refs a call. `retries` goes to
 * mondayApi.query (the daily check sends BATCH_RETRIES: a failed batch falls back to the
 * single reads, so it is not sent again and again first).
 */
async function fetchExecutionItemsMany(boardId, caseRefColId, fetchColIds, caseRefs, retries) {
  const vars = { boardId: boardId, colId: caseRefColId };
  caseRefs.forEach((ref, i) => { vars[`v${i}`] = ref; });
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, ${caseRefs.map((_, i) => `$v${i}: String!`).join(', ')}) {
       ${caseRefs.map((_, i) => `a${i}: ${execItemsPart(fetchColIds, `$v${i}`)}`).join('\n       ')}
     }`,
    vars,
    ...(retries === undefined ? [] : [retries])
  );
  const out = new Map();
  caseRefs.forEach((ref, i) => {
    const page = data && data[`a${i}`];
    if (page) out.set(ref, page.items || []);
  });
  return out;
}

// ─── Enrich doc execution items with template data (bypasses broken mirrors) ─

/**
 * The mirror columns on the Document Execution Board depend on a board_relation
 * link to the Template Board.  The Monday.com API cannot reliably write that
 * relation (the mutation returns success but nothing persists), so the mirrors
 * always return null.
 *
 * This function fetches the source values directly from the Template Board items
 * (using the intakeItemId stored on each execution item) and injects them into
 * the execution item's column_values array so calcDocMetrics works correctly.
 */
/**
 * Schema-seeded rows (intakeItemId = "code:<documentCode>") have NO Template
 * Board link, so their mirror columns are blank forever and no template fetch
 * can fill them. Until 2026-08-10 they fell straight through this function,
 * which made calcDocMetrics count ZERO documents on every schema-seeded case —
 * both readiness percentages sat at 0 no matter how much the client uploaded.
 *
 * The schema definitions carry no per-document counts/blocking/required flags:
 * every document in a schema exists because the client must provide it. So the
 * faithful values are: counts toward readiness = Yes, blocking = No (schemas
 * have no blocking concept), required = Mandatory.
 */
function applySchemaDefaults(dItems) {
  let applied = 0;
  // Optional documents (cut 2, 2026-10-02): with DOC_OPTIONAL on, a schema
  // document flagged `optional: true` resolves to Required Type "Optional"
  // (recovered from its code at read time — no board column, no reseed); an
  // unresolvable code stays Mandatory, as today. OFF: every row Mandatory.
  const optional = require('./documentOptional');
  const optionalRule = optional.isEnabled();
  for (const item of dItems) {
    const intakeId = item.column_values.find((c) => c.id === D_COLS.intakeItemId)?.text?.trim() || '';
    if (!intakeId.startsWith('code:')) continue;
    const required = (optionalRule && optional.isOptionalCode(intakeId.slice(5))) ? 'Optional' : 'Mandatory';
    const DEFAULTS = { [D_COLS.countsTowardReady]: 'Yes', [D_COLS.blockingDoc]: 'No', [D_COLS.requiredType]: required };
    for (const [colId, dflt] of Object.entries(DEFAULTS)) {
      const cv = item.column_values.find((c) => c.id === colId);
      if (cv && (!cv.text || cv.text === 'null' || cv.text.trim() === '')) { cv.text = dflt; applied++; }
    }
  }
  return applied;
}

/**
 * `tmplCache` (the daily check with MONDAY_TRIM_READINESS on only; one Map per run): template
 * ids already asked for in this run — with the values Monday gave, or null when Monday did not
 * return that id — are not asked for again; the values injected are the same. Without it: as always.
 */
async function enrichDocItemsWithTemplateData(dItems, tmplCache = null) {
  applySchemaDefaults(dItems);

  // Collect template item IDs from execution items (legacy template-linked rows)
  const templateIds = new Set();
  for (const item of dItems) {
    const intakeId = item.column_values.find((c) => c.id === D_COLS.intakeItemId)?.text?.trim();
    if (intakeId && /^\d+$/.test(intakeId)) templateIds.add(intakeId);
  }
  if (!templateIds.size) return;

  // Batch-fetch template items (Monday API accepts up to ~100 IDs at once)
  const allIds    = [...templateIds];
  const tmplMap   = {};  // templateItemId → { colId: textValue, ... }
  const fetchCols = Object.values(T_COLS);
  const BATCH     = 100;

  const askIds    = tmplCache ? allIds.filter((id) => !tmplCache.has(id)) : allIds;

  for (let i = 0; i < askIds.length; i += BATCH) {
    const batch = askIds.slice(i, i + BATCH);
    const data  = await mondayApi.query(
      `query($ids: [ID!]!, $lim: Int!) {
         items(ids: $ids, limit: $lim) {
           id
           column_values(ids: ${JSON.stringify(fetchCols)}) { id text }
         }
       }`,
      { ids: batch, lim: batch.length }
    );
    for (const tmplItem of (data?.items || [])) {
      const vals = {};
      for (const cv of tmplItem.column_values) {
        vals[cv.id] = cv.text?.trim() || '';
      }
      tmplMap[tmplItem.id] = vals;
    }
    if (tmplCache) for (const id of batch) tmplCache.set(id, Object.prototype.hasOwnProperty.call(tmplMap, id) ? tmplMap[id] : null);
  }
  if (tmplCache) for (const id of allIds) { const vals = tmplCache.get(id); if (vals) tmplMap[id] = vals; }

  // Inject template values where execution mirrors are null / empty
  let enriched = 0;
  for (const item of dItems) {
    const intakeId = item.column_values.find((c) => c.id === D_COLS.intakeItemId)?.text?.trim();
    const tmplVals = tmplMap[intakeId];
    if (!tmplVals) continue;

    for (const [tmplCol, execCol] of Object.entries(TMPL_TO_EXEC_MAP)) {
      const execCv = item.column_values.find((c) => c.id === execCol);
      if (execCv && (!execCv.text || execCv.text === 'null' || execCv.text.trim() === '')) {
        execCv.text = tmplVals[tmplCol] || '';
        enriched++;
      }
    }
  }

  if (enriched > 0) {
    console.log(`[Readiness] Enriched ${enriched} mirror values from template board (${templateIds.size} template items)`);
  }
}

// ─── Calculate questionnaire readiness metrics ────────────────────────────────

function calcQMetrics() {
  // Q Readiness is owned by htmlQuestionnaireService.markSubmitted().
  // This service never recalculates or overwrites it.
  return { blockingCount: 0, totalCountable: 0, htmlFormMode: true };
}

// ─── Calculate document readiness metrics ────────────────────────────────────

function calcDocMetrics(items, { optionalCountsWhenPresent = require('./documentOptional').isEnabled() } = {}) {
  let countable       = 0;
  let reviewed        = 0;
  let inPipelineCount = 0;
  let blocking        = 0;
  let missingRequired = 0;

  // "In pipeline" = client has uploaded at least once (any of these statuses).
  // Used for the Documents Uploaded % column — the supervisor-facing
  // "how much has the client done" metric, distinct from "how much has been
  // reviewed" which is what readinessPct measures.
  const inPipeline = new Set(['Reviewed', 'Received', 'Under Review', 'Rework Required']);

  for (const item of items) {
    const col        = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
    const counts     = col(D_COLS.countsTowardReady).toLowerCase();
    const status     = col(D_COLS.documentStatus);
    const isBlocking = col(D_COLS.blockingDoc).toLowerCase() === 'yes';
    const required   = col(D_COLS.requiredType);

    // A document staff marked "Not Applicable" (2026-10-02) does not exist for
    // this client: it is out of every count — not countable, not reviewed, not
    // uploaded, not missing, and (Faran, 2026-10-02) not blocking either: a
    // document that does not exist cannot hold the case at a stage gate.
    // (Always on: a row marked before any switch flip must never count again.)
    const notApplicable = status === 'Not Applicable';
    const present       = inPipeline.has(status);
    // In the % denominator? (cut 2, 2026-10-02)
    //   - Not Applicable: never.
    //   - Optional / Conditional with DOC_OPTIONAL on: once the client has
    //     uploaded it, whatever Counts Toward Readiness says ("counts when
    //     present" — the Template board's Counts = No on soft-named items was
    //     the old way of saying "optional").
    //   - otherwise: Counts = Yes, as today. OFF keeps today's denominator.
    const optionalRow = required === 'Optional' || required === 'Conditional';
    const counted = !notApplicable && ((optionalCountsWhenPresent && optionalRow) ? present : counts === 'yes');

    if (counted) {
      countable++;
      if (status === 'Reviewed') reviewed++;
      if (present) inPipelineCount++;
    }
    if (isBlocking && status !== 'Reviewed' && !notApplicable) blocking++;

    // "Missing Required Documents" = Mandatory docs that count toward readiness
    // AND haven't entered the pipeline at all (no upload from the client yet).
    // "Rework Required" is excluded: the client did upload, it's in review cycle.
    // Mandatory only — an Optional / Conditional document is never "missing
    // required" (the switch and the Template-board tool are one change; the
    // rollback is both the switch OFF and the tool's --undo).
    if (required === 'Mandatory' && counts === 'yes' && !notApplicable && !present) missingRequired++;
  }

  const readinessPct = countable > 0 ? Math.round((reviewed / countable) * 100) : 0;
  const uploadedPct  = countable > 0 ? Math.round((inPipelineCount / countable) * 100) : 0;
  return { readinessPct, uploadedPct, blockingCount: blocking, missingRequired, totalCountable: countable };
}

// ─── Write calculated metrics to Client Master Board ─────────────────────────

/**
 * @param {number|null} storedQReadiness  For HTML-form cases: the Q readiness
 *   already stored on the master board by the last form submission.  Pass null
 *   if unknown — gates will be skipped safely for that run.
 */
async function writeToCaseMaster(masterItemId, qMetrics, docMetrics, minThreshold, storedQReadiness = null, qSubmitted = false, currentReadyForReview = '') {
  const docReady = docMetrics.readinessPct;

  // blockingQCount is always 0 — no blocking questions in the HTML-form workflow.
  const colValues = {
    [CM.docReadiness]:     docReady,
    [CM.docUploaded]:      docMetrics.uploadedPct,
    [CM.blockingDocCount]: docMetrics.blockingCount,
    [CM.missingRequired]:  docMetrics.missingRequired,
    [CM.blockingQCount]:   0,
  };

  let thresholdMet  = false;
  let fullyComplete = false;
  let qReady        = 0;

  if (storedQReadiness !== null) {
    // Q readiness is written by htmlQuestionnaireService (save + submit) — never overwrite it.
    // Use the stored value only for threshold/gate logic and visibility columns.
    // Since progress sync (2026-09-08) the % moves while the client is still
    // typing, so a gate ALSO needs the questionnaire submitted (Q Completion
    // Status = Done) — an 85% draft plus a complete checklist must not advance
    // a case on its own.
    qReady = storedQReadiness;
    const totalBlocking = docMetrics.blockingCount;
    const pctMet  = qReady >= minThreshold && docReady >= minThreshold && totalBlocking === 0;
    thresholdMet  = qSubmitted === true && pctMet;
    fullyComplete = qSubmitted === true && qReady >= FULL_LOCK_THRESHOLD && docReady >= FULL_LOCK_THRESHOLD && totalBlocking === 0;

    // The visibility columns follow the gate — except for one transition: a
    // row that ALREADY reads Ready for Review = Done, meets the % thresholds,
    // and only lacks the submission mark. That is a questionnaire submitted
    // before the status column caught up (the reconcile fixes those); it must
    // not flip from Done/Yes to Working/No in the meantime. Every other
    // not-submitted row above threshold is written No / Working on it as the
    // rule says.
    const lagging = !qSubmitted && pctMet && currentReadyForReview === 'Done';
    if (!lagging) {
      colValues[CM.docThresholdMet] = { label: thresholdMet ? 'Yes' : 'No' };
      colValues[CM.readyForReview]  = { label: thresholdMet ? 'Done' : 'Working on it' };
    }
  }
  // storedQReadiness === null: write only doc columns, gates skip safely this run.

  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $colValues: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $colValues) { id }
     }`,
    {
      boardId:   String(clientMasterBoardId),
      itemId:    String(masterItemId),
      colValues: JSON.stringify(colValues),
    }
  );

  return { qReady, docReady, totalBlocking: qMetrics.blockingCount + docMetrics.blockingCount, thresholdMet, fullyComplete };
}

// ─── Core: calculate for one case ────────────────────────────────────────────

/**
 * @param {string}      masterItemId     - Client Master Board item ID
 * @param {string}      caseRef          - Case Reference Number (e.g. 2026-SP-001)
 * @param {string}      caseType         - Primary Case Type (e.g. "Study Permit")
 * @param {string}      caseStage        - Current Case Stage (skip if not eligible)
 * @param {boolean}     checkLock        - Whether to check and trigger automation lock
 * @param {number|null} storedQReadiness - For HTML-form cases: Q readiness already on
 *   the master board (set by the last form submission).  When provided, the daily scan
 *   can still fire stage gates even though the Q board has no items.
 */
// The stages the FULL calculation runs in: the four document numbers, Doc Threshold
// Met / Ready for Review, and the stage gates.
const FULL_STAGES = new Set([
  'Document Collection Started',
  'Internal Review',
  'Submission Preparation',
  'Stuck',
]);

/**
 * What a case's stage allows (Faran 2026-10-28, case 2026-CEC-EE-110: moved to
 * "Profile Created" the day before the client uploaded everything, the column kept
 * reading 0%):
 *   'full'    — the four stages above (and a blank stage, as before);
 *   'numbers' — every other OPEN stage: the four document numbers only, kept true
 *               to the checklist — never the status columns, never a stage move;
 *   'none'    — a closed stage (stageGateService.TERMINAL_STAGES): left as it is.
 */
function stagePath(caseStage) {
  const st = String(caseStage || '').trim();
  if (!st || FULL_STAGES.has(st)) return 'full';
  if (stageGateService.TERMINAL_STAGES.has(st)) return 'none';
  return 'numbers';
}

const DOC_NUMBER_COLS = () => [CM.docReadiness, CM.docUploaded, CM.blockingDocCount, CM.missingRequired];
// The checklist columns the readiness count reads.
const EXEC_FETCH_COLS = () => [D_COLS.countsTowardReady, D_COLS.documentStatus, D_COLS.blockingDoc, D_COLS.requiredType, D_COLS.intakeItemId];

/**
 * The four document numbers of many Client Master rows in ONE request (the daily check,
 * switch MONDAY_TRIM_READINESS) — the same columns as refreshDocNumbers' own read. Returns
 * item id → column_values for each row the answer carries. `limit` is always sent: items(ids:)
 * silently stops at 25 rows without it. Throws when the request fails. `retries`: as fetchExecutionItemsMany.
 */
async function readDocNumbersMany(itemIds, retries) {
  const ids = itemIds.map(String);
  const data = await mondayApi.query(
    `query($ids:[ID!], $lim:Int!){ items(ids:$ids, limit:$lim){ id column_values(ids:${JSON.stringify(DOC_NUMBER_COLS())}) { id text } } }`, { ids, lim: ids.length },
    ...(retries === undefined ? [] : [retries]));
  const out = new Map();
  for (const it of ((data && data.items) || [])) if (it && ids.includes(String(it.id))) out.set(String(it.id), it.column_values || []);
  return out;
}

/**
 * The 'numbers' path: recount the checklist and write the four document numbers
 * — only when one of them differs from what the board shows. Nothing else is
 * written or triggered. `dryRun` only reports.
 */
/*
 * `pre` (the daily check with MONDAY_TRIM_READINESS on only): { dItems, current, tmplCache } —
 * the checklist rows and the four current numbers already read for this case in a batched
 * read, and the run's template cache. Each part that is absent is read here as always.
 */
async function refreshDocNumbers({ masterItemId, caseRef, dryRun = false, pre = null }) {
  if (!caseRef || !masterItemId) return null;
  const dItems = (pre && pre.dItems) ? pre.dItems : await fetchExecutionItems(D_BOARD_ID, D_COLS.caseRef,
    EXEC_FETCH_COLS(), caseRef);
  if (dItems.length === 0) return null;
  await enrichDocItemsWithTemplateData(dItems, (pre && pre.tmplCache) || null);
  const m = calcDocMetrics(dItems);
  const next = { [CM.docReadiness]: m.readinessPct, [CM.docUploaded]: m.uploadedPct, [CM.blockingDocCount]: m.blockingCount, [CM.missingRequired]: m.missingRequired };
  let curCols;
  if (pre && pre.current) curCols = pre.current;
  else {
    const cur = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ id column_values(ids:${JSON.stringify(DOC_NUMBER_COLS())}) { id text } } }`, { ids: [String(masterItemId)] });
    curCols = (cur && cur.items && cur.items[0] && cur.items[0].column_values) || [];
  }
  const before = {};
  for (const c of curCols) before[c.id] = String(c.text == null ? '' : c.text).trim();
  const changed = DOC_NUMBER_COLS().filter((id) => String(before[id] == null ? '' : before[id]) !== String(next[id]));
  if (changed.length && !dryRun) {
    await mondayApi.query(
      `mutation($boardId: ID!, $itemId: ID!, $colValues: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $colValues) { id }
       }`,
      { boardId: String(clientMasterBoardId), itemId: String(masterItemId), colValues: JSON.stringify(next) });
  }
  const pick = (o) => ({ uploadedPct: o[CM.docUploaded], readinessPct: o[CM.docReadiness], blocking: o[CM.blockingDocCount], missingRequired: o[CM.missingRequired] });
  if (changed.length) console.log(`[Readiness] ${caseRef} | numbers only${dryRun ? ' (dry run)' : ''}: ${JSON.stringify(pick(before))} → ${JSON.stringify(pick(next))}`);
  return { numbersOnly: true, caseRef, changed: changed.length > 0, written: changed.length > 0 && !dryRun, before: pick(before), after: pick(next) };
}

// `pre`: only from the daily check with MONDAY_TRIM_READINESS on (see refreshDocNumbers); absent = as always.
async function calculateForCase({ masterItemId, caseRef, caseType, caseStage, checkLock = true, storedQReadiness = null, qSubmitted = false, currentReadyForReview = '', pre = null }) {
  if (!caseRef || !masterItemId) return null;

  const path = stagePath(caseStage);
  if (path === 'none') return null;
  if (path === 'numbers') return pre ? refreshDocNumbers({ masterItemId, caseRef, pre }) : refreshDocNumbers({ masterItemId, caseRef });

  const [thresholds, dItems] = await Promise.all([
    loadThresholds(),
    (pre && pre.dItems) ? pre.dItems : fetchExecutionItems(D_BOARD_ID, D_COLS.caseRef,
      EXEC_FETCH_COLS(), caseRef),
  ]);

  if (dItems.length === 0) return null;

  // Enrich doc items with template data (mirrors are broken due to unfixable board_relation)
  if (dItems.length > 0) {
    await enrichDocItemsWithTemplateData(dItems, (pre && pre.tmplCache) || null);
  }

  const minThreshold = thresholds[caseType] || 80;
  const qMetrics     = calcQMetrics();
  const docMetrics   = calcDocMetrics(dItems);
  const result       = await writeToCaseMaster(masterItemId, qMetrics, docMetrics, minThreshold, storedQReadiness, qSubmitted, currentReadyForReview);

  console.log(
    `[Readiness] ${caseRef} | Q:(html-form, stored=${storedQReadiness ?? 'unknown'}%)` +
    ` Doc:${result.docReady}% Blocking:${result.totalBlocking} Threshold:${minThreshold}%` +
    (result.fullyComplete ? ' → FULLY COMPLETE' : result.thresholdMet ? ' → threshold met' : '')
  );

  if (!checkLock) return result;

  // storedQReadiness not fetched — cannot evaluate gates accurately, skip safely.
  if (storedQReadiness === null) return result;

  // Gate 1: threshold met → Internal Review (from Document Collection Started only)
  if (result.thresholdMet && !result.fullyComplete && caseStage === 'Document Collection Started') {
    stageGateService.onThresholdMet({ masterItemId, caseRef, caseType })
      .catch((err) => console.error(`[Readiness] Threshold gate failed for ${caseRef}:`, err.message));
  }

  // Gate 2: 100% complete → Submission Preparation (from Internal Review only)
  if (result.fullyComplete && caseStage === 'Internal Review') {
    stageGateService.onFullyComplete({ masterItemId, caseRef, caseType })
      .catch((err) => console.error(`[Readiness] Submission prep gate failed for ${caseRef}:`, err.message));
  }

  return result;
}

// ─── Daily scan: calculate readiness for all active cases ────────────────────

/**
 * Switch MONDAY_TRIM_READINESS = off | on (anything else, or unset, is off), read once at the
 * start of each daily run — one run never mixes the two ways.
 * on — the same reads in fewer Monday calls: the cases are taken 25 at a time (in the same
 *      order); just before a group is worked, ONE request reads the checklists of every case
 *      in it that needs one (each part the very same read as a case's own), and ONE request
 *      reads the four current numbers of its 'numbers' cases that have a checklist. Template
 *      board ids already read in this run are not read again. A request that fails, or a case
 *      it did not answer, is read on its own at its turn, exactly as before (one warning line
 *      a run per kind of failed request). Then every case is worked as before: same writes,
 *      same gates, same lines, same pause.
 * off — exactly as before.
 */
function trimOn() { return String(process.env.MONDAY_TRIM_READINESS || '').trim().toLowerCase() === 'on'; }
const TRIM_CHUNK = 25;
// A batched read is sent at most twice (mondayApi.query's default is 4 times, with 1+2+4 s waits, or up to
// 4 x 30 s on timeouts): its cases have their own reads to fall back on. And after BATCH_GIVE_UP batches of
// one kind fail in a row, that kind is not asked again in the run — its cases are read one by one, as off —
// so a batch Monday keeps refusing (or keeps timing out) costs a few calls a run, not 4 per group of 25.
const BATCH_RETRIES = 1;
const BATCH_GIVE_UP = 2;

/** A list row's fields the daily run reads. */
function dailyRowOf(item) {
  const col = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
  return { col, caseRef: col(CM.caseRef), caseStage: col(CM.caseStage) };
}

/** Does this list row reach a checklist read in the daily run (has a ref, not locked, an open stage)? */
function dailyNeedsRead(item) {
  const { col, caseRef, caseStage } = dailyRowOf(item);
  return !!caseRef && col(CM.automationLock) !== 'Yes' && stagePath(caseStage) !== 'none';
}

/**
 * Switch on: read ahead, for the next TRIM_CHUNK cases from `from` that need a checklist read,
 * their checklists (one request) and the current numbers of their 'numbers' cases with rows (one
 * request). Fills run.pre (item id → { dItems?, current? }). Never throws: a failed request
 * leaves its cases to their own reads, counted in run.failed for the one warning line.
 */
async function readAheadChunk(items, from, run) {
  const chunk = [];
  for (let j = from; j < items.length && chunk.length < TRIM_CHUNK; j++) {
    if (!run.pre.has(items[j].id) && dailyNeedsRead(items[j])) chunk.push(items[j]);
  }
  for (const it of chunk) run.pre.set(it.id, {});
  if (!chunk.length) return;

  if (run.streak.checklist >= BATCH_GIVE_UP) return;   // this run: checklists one by one from here on
  const refs = [...new Set(chunk.map((it) => dailyRowOf(it).caseRef))];
  run.asked.checklist++;
  let rowsByRef = null;
  try { rowsByRef = await fetchExecutionItemsMany(D_BOARD_ID, D_COLS.caseRef, EXEC_FETCH_COLS(), refs, BATCH_RETRIES); run.streak.checklist = 0; }
  catch (err) { run.failed.checklist.push(err); run.streak.checklist++; }
  if (rowsByRef) {
    for (const it of chunk) {
      const ref = dailyRowOf(it).caseRef;
      // each case its own copy: the count writes into the rows (template values, schema defaults)
      if (rowsByRef.has(ref)) run.pre.get(it.id).dItems = JSON.parse(JSON.stringify(rowsByRef.get(ref)));
    }
  }

  const numberIds = chunk.filter((it) => stagePath(dailyRowOf(it).caseStage) === 'numbers'
    && run.pre.get(it.id).dItems && run.pre.get(it.id).dItems.length > 0).map((it) => String(it.id));
  if (!numberIds.length || run.streak.numbers >= BATCH_GIVE_UP) return;
  run.asked.numbers++;
  let cur = null;
  try { cur = await readDocNumbersMany(numberIds, BATCH_RETRIES); run.streak.numbers = 0; }
  catch (err) { run.failed.numbers.push(err); run.streak.numbers++; }
  if (cur) for (const id of numberIds) if (cur.has(id)) run.pre.get(id).current = cur.get(id);
}

async function runDailyReadinessCheck() {
  // Switch MONDAY_TRIM_READINESS, read once here: on → the same reads in fewer Monday calls.
  const trim = trimOn();
  console.log('[Readiness] Starting daily readiness calculation…');
  const start = Date.now();

  // qReadiness is fetched so HTML-form cases can still fire stage gates when
  // doc readiness crosses the threshold after the initial form submission.
  const FETCH_IDS = [CM.caseRef, CM.caseType, CM.caseStage, CM.automationLock, CM.qReadiness, CM.qCompletionStatus, CM.readyForReview];
  let items = [];
  let cursor = null;

  do {
    let data;
    if (cursor) {
      data = await mondayApi.query(
        `query($cursor: String!) {
           boards(ids: ["${clientMasterBoardId}"]) {
             items_page(limit: 200, cursor: $cursor) {
               cursor
               items { id column_values(ids: ${JSON.stringify(FETCH_IDS)}) { id text } }
             }
           }
         }`,
        { cursor }
      );
    } else {
      data = await mondayApi.query(
        `{
           boards(ids: ["${clientMasterBoardId}"]) {
             items_page(limit: 200) {
               cursor
               items { id column_values(ids: ${JSON.stringify(FETCH_IDS)}) { id text } }
             }
           }
         }`
      );
    }
    const page = data.boards[0].items_page;
    items  = items.concat(page.items);
    cursor = page.cursor || null;
  } while (cursor);

  let processed = 0;
  let skipped   = 0;
  let errors    = 0;

  // switch on only: the read-ahead (item id → pre-read data), the run's template cache, the failed batch requests
  const run = trim ? { pre: new Map(), tmplCache: new Map(), asked: { checklist: 0, numbers: 0 }, failed: { checklist: [], numbers: [] }, streak: { checklist: 0, numbers: 0 } } : null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const col       = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
    const caseRef   = col(CM.caseRef);
    const caseStage = col(CM.caseStage);

    if (!caseRef) { skipped++; continue; }
    // Skip already locked or non-active stages (daily scan only targets collection/review)
    if (col(CM.automationLock) === 'Yes') { skipped++; continue; }

    // Parse the stored Q readiness (non-null so HTML-form gate checks fire correctly)
    const rawQ           = col(CM.qReadiness);
    const storedQReadiness = rawQ !== '' ? parseFloat(rawQ) : null;
    const qSubmitted       = col(CM.qCompletionStatus) === 'Done';

    let pre = null;
    if (run) {
      if (!run.pre.has(item.id) && dailyNeedsRead(item)) await readAheadChunk(items, i, run);
      pre = { ...(run.pre.get(item.id) || {}), tmplCache: run.tmplCache };
      run.pre.delete(item.id);
    }

    try {
      const result = await calculateForCase({
        masterItemId: item.id,
        caseRef,
        caseType:  col(CM.caseType),
        caseStage,
        storedQReadiness,
        qSubmitted,
        currentReadyForReview: col(CM.readyForReview),
        ...(pre ? { pre } : {}),
      });
      if (result) processed++;
      else skipped++;
      await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      errors++;
      console.error(`[Readiness] Error for item ${item.id} (${caseRef}):`, err.message);
    }
  }

  // one line a run per kind of batched read that failed (its cases were read one by one), so a batch that breaks every day is seen
  if (run) {
    for (const [kind, label] of [['checklist', 'checklist read'], ['numbers', 'current numbers read']]) {
      const f = run.failed[kind];
      if (f.length) console.warn(`[Readiness] ${label}: ${f.length} of ${run.asked[kind]} batch request(s) failed, read one by one instead: ${String((f[0] && f[0].message) || '')}`
        + (run.streak[kind] >= BATCH_GIVE_UP ? ` (${BATCH_GIVE_UP} in a row: not batched again this run)` : ''));
    }
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`[Readiness] Done in ${elapsed}s — ${processed} updated, ${skipped} skipped, ${errors} errors`);
}

// ─── One-off / admin: refresh the document numbers of every open later-stage case ──

/**
 * Every case whose stage takes the 'numbers' path (open, outside the four full
 * stages), not locked: recount and write the four document numbers where they
 * differ. `dryRun` reports only. Never moves a stage, never writes a status.
 */
async function refreshAllDocNumbers({ dryRun = true } = {}) {
  const FETCH_IDS = [CM.caseRef, CM.caseStage, CM.automationLock];
  let items = [], cursor = null;
  do {
    const data = await mondayApi.query(
      `query($b:[ID!], $c:String){ boards(ids:$b){ items_page(limit:200, cursor:$c){ cursor items { id column_values(ids:${JSON.stringify(FETCH_IDS)}) { id text } } } } }`,
      { b: [String(clientMasterBoardId)], c: cursor });
    const page = data.boards[0].items_page;
    items = items.concat(page.items); cursor = page.cursor || null;
  } while (cursor);
  const out = { dryRun, looked: 0, noChecklist: 0, unchanged: 0, changed: [], errors: [] };
  for (const item of items) {
    const col = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
    const caseRef = col(CM.caseRef);
    if (!caseRef || col(CM.automationLock) === 'Yes' || stagePath(col(CM.caseStage)) !== 'numbers') continue;
    out.looked++;
    try {
      const r = await refreshDocNumbers({ masterItemId: item.id, caseRef, dryRun });
      if (!r) out.noChecklist++;
      else if (!r.changed) out.unchanged++;
      else out.changed.push({ caseRef, stage: col(CM.caseStage), before: r.before, after: r.after, written: r.written });
    } catch (err) { out.errors.push({ caseRef, error: err.message }); }
    if (!dryRun) await new Promise((res) => setTimeout(res, 200));
  }
  return out;
}

// ─── Convenience wrapper — call with just a caseRef ──────────────────────────

/**
 * Look up the master item by case ref and trigger readiness calculation.
 * Safe to call fire-and-forget (.catch(()=>{})) from route handlers.
 */
async function calculateForCaseRef(caseRef) {
  if (!caseRef) return;

  const LOOKUP_IDS = [CM.caseRef, CM.caseType, CM.caseStage, CM.automationLock, CM.qReadiness, CM.qCompletionStatus, CM.readyForReview];
  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(
         limit: 1,
         board_id: $boardId,
         columns: [{ column_id: $colId, column_values: [$val] }]
       ) {
         items { id column_values(ids: ${JSON.stringify(LOOKUP_IDS)}) { id text } }
       }
     }`,
    {
      boardId: String(clientMasterBoardId),
      colId:   CM.caseRef,
      val:     caseRef,
    }
  );

  const item = data?.items_page_by_column_values?.items?.[0];
  if (!item) return;

  const col = (id) => item.column_values.find((c) => c.id === id)?.text?.trim() || '';
  if (col(CM.automationLock) === 'Yes') return; // already locked

  const rawQ           = col(CM.qReadiness);
  const storedQReadiness = rawQ !== '' ? parseFloat(rawQ) : null;
  const qSubmitted       = col(CM.qCompletionStatus) === 'Done';

  await calculateForCase({
    masterItemId: item.id,
    caseRef,
    caseType:  col(CM.caseType),
    caseStage: col(CM.caseStage),
    storedQReadiness,
    qSubmitted,
    currentReadyForReview: col(CM.readyForReview),
  });
}

module.exports = { calculateForCase, calculateForCaseRef, runDailyReadinessCheck, loadThresholds, refreshAllDocNumbers, stagePath, trimOn,
  _internal: { calcDocMetrics, applySchemaDefaults, enrichDocItemsWithTemplateData, writeToCaseMaster, refreshDocNumbers,
    fetchExecutionItems, fetchExecutionItemsMany, readDocNumbersMany, TRIM_CHUNK, BATCH_RETRIES, BATCH_GIVE_UP } };
