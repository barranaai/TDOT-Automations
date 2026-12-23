const mondayApi = require('./mondayApi');
const { clientMasterBoardId } = require('../../config/monday');
const { getTemplateItemsByCaseType } = require('./templateService');
const { createMissingExecutionItems } = require('./executionService');
const { createClientFolders } = require('./oneDriveService');

// Schema-driven seeding (the new spine). Consulted only when enabled; otherwise
// the Template Board flow below runs exactly as before.
const caseSchemaService     = require('./caseSchemaService');
const compositionAdapter    = require('./compositionAdapter');
const { seedPlan, findOrphanMembers } = require('./seedPlanner');
const { reconcileExecutionRows } = require('./executionSeederService');

// Client Master column IDs
const CM_COLS = {
  caseReferenceNumber:     'text_mm142s49',
  primaryCaseType:         'dropdown_mm0xd1qn',
  caseSubType:             'dropdown_mm0x4t91',
  checklistTemplateApplied:'color_mm0xs7kp',
  questionnaireApplied:    'color_mm0x3tpw',  // "Questionnaire Template Applied" — set Yes when a Q form is assigned
};

/**
 * Is schema-driven seeding enabled for this (caseType, subType)?
 *
 *   SCHEMA_DRIVEN_SEEDING   — master switch. Unless "true"/"1", schema-driven
 *                             seeding is OFF and everything uses the Template
 *                             Board (deploy = zero behaviour change).
 *   SCHEMA_DRIVEN_ALLOWLIST — optional comma-separated "CaseType:SubType" pairs.
 *                             When set, ONLY those pairs go schema-driven (even
 *                             if other schemas are registered). When unset, any
 *                             registered schema is eligible once the master
 *                             switch is on.
 */
function isSchemaDrivenEnabled(caseType, subType) {
  const master = String(process.env.SCHEMA_DRIVEN_SEEDING || '').toLowerCase();
  if (master !== 'true' && master !== '1') return false;

  const allowlist = (process.env.SCHEMA_DRIVEN_ALLOWLIST || '').trim();
  if (!allowlist) return true;

  const wanted = `${String(caseType).trim().toLowerCase()}:${String(subType).trim().toLowerCase()}`;
  return allowlist.split(',').map((s) => s.trim().toLowerCase()).includes(wanted);
}

// Re-seed Checklist column (shared with reseedButtonService) — used to surface
// a failed auto-seed as "Failed ⚠" so staff see it needs a one-click re-seed
// instead of the failure being silently swallowed.
const RESEED_COL = (require('../../config/monday').cmColumns || {}).reseedChecklist || 'color_mm47h11c';

async function flagSeedFailed(itemId, caseRef, err) {
  const msg = String((err && err.message) || err || 'unknown error').slice(0, 300);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Visible status marker on the case.
  await mondayApi.query(
    `mutation($b: ID!, $i: ID!, $c: JSON!) {
       change_multiple_column_values(board_id: $b, item_id: $i, column_values: $c, create_labels_if_missing: true) { id }
     }`,
    { b: String(clientMasterBoardId), i: String(itemId), c: JSON.stringify({ [RESEED_COL]: { label: 'Failed ⚠' } }) }
  );
  // Audit note telling staff exactly what to do.
  await mondayApi.query(
    `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
    { i: String(itemId), body: `⚠️ <b>Document checklist auto-seed FAILED</b> for ${esc(caseRef)} after 2 attempts — the case has no checklist yet. Flip <b>Re-seed Checklist → Run</b> to build it (safe, additive). Error: ${esc(msg)}` }
  ).catch(() => {});
  console.error(`[ChecklistService] Flagged seed failure on Client Master for ${caseRef}`);
}

/** Does this case type have sub-type variants (schema registry OR config catalogue)? */
function caseTypeHasSubTypeVariants(caseType) {
  const norm = (s) => String(s || '').trim().toLowerCase();
  const want = norm(caseType);
  try {
    if (caseSchemaService.listRegistered().some((r) => norm(r.caseType) === want && norm(r.subType) !== '')) return true;
  } catch (_) { /* registry unavailable — fall through to config */ }
  try {
    const { SUB_TYPES_BY_CASE } = require('../../config/caseTypes');
    const key = Object.keys(SUB_TYPES_BY_CASE).find((k) => norm(k) === want);
    return !!(key && (SUB_TYPES_BY_CASE[key] || []).length);
  } catch (_) { return false; }
}

// One "choose the Sub Type" note per case — the DCS triggers can fire several
// times in one onboarding burst; a marker in the note body dedups via the item's
// updates feed (same pattern as the handoff's history-import guard).
const SUBTYPE_NOTE_MARKER = 'checklist-blocked-no-subtype';
async function postSubTypeNeededNote(itemId, caseRef, caseType) {
  try {
    const d = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ updates(limit:30){ body } } }`, { ids: [String(itemId)] });
    const updates = (d?.items?.[0]?.updates) || [];
    if (updates.some((u) => String(u.body || '').includes(SUBTYPE_NOTE_MARKER))) return;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(itemId),
        body: `⚠️ <b>Document checklist NOT created yet — Case Sub Type required.</b> ` +
          `“${esc(caseType)}” has more than one checklist variant, so seeding without a Sub Type would create every variant's documents at once (duplicates). ` +
          `Set the <b>Case Sub Type</b> on this case — the checklist then builds automatically (or flip <b>Re-seed Checklist → Run</b>). ` +
          `<span style="display:none">${SUBTYPE_NOTE_MARKER}</span>` }
    );
  } catch (err) { console.warn(`[ChecklistService] sub-type-needed note failed for ${caseRef}: ${err.message}`); }
}

// ─── WRONG Case Sub Type ──────────────────────────────────────────────────────
// The Case Sub Type dropdown is shared across ALL case types, so staff can pick
// a label that belongs to another one. Live 2026-CEC-EE-080 (2026-09-14):
// "Single Applicant" (a PGWP / Study Permit label) on a CEC case matched no
// schema and no template variant, and the checklist silently never built — the
// client saw an empty document list. Where a Template-Board group does exist,
// the same mistake keeps only the variant-less rows: a PARTIAL checklist, also
// silently. So a sub-type nobody knows is refused up front, with a staff note.

// EXACTLY the seeder's own matching (caseSchemaService.keyOf, templateService's
// sub-type filter): trim + lowercase, nothing more. A looser rule would let a
// value through that the seeder then cannot match — the silent failure again.
const normSub = (s) => String(s == null ? '' : s).trim().toLowerCase();

/** The code catalogues' Sub Types for a case type (schema registry ∪ config), display labels. */
function knownSubTypeLabels(caseType) {
  const want = normSub(caseType);
  const out = new Map();
  try {
    for (const r of caseSchemaService.listRegistered()) {
      if (normSub(r.caseType) === want && normSub(r.subType)) out.set(normSub(r.subType), String(r.subType).trim());
    }
  } catch (_) { /* registry unavailable — config below */ }
  try {
    const { SUB_TYPES_BY_CASE } = require('../../config/caseTypes');
    const key = Object.keys(SUB_TYPES_BY_CASE).find((k) => normSub(k) === want);
    for (const l of (key && SUB_TYPES_BY_CASE[key]) || []) if (normSub(l)) out.set(normSub(l), String(l).trim());
  } catch (_) { /* config unavailable */ }
  return [...out.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * Is this Sub Type a real variant of this case type?
 *
 * Refuses only when NOTHING knows it — the schema registry, the config
 * catalogue AND the case type's Template-Board group — so a legacy
 * template-only variant still seeds. A Template-Board read that fails for a
 * transient reason FAILS OPEN (behaviour as before this gate): a Monday blip
 * must never block a case that would have seeded.
 * @returns {Promise<{ known: boolean, valid: string[] }>}
 */
async function checkSubTypeKnown(caseType, subType) {
  const valid = knownSubTypeLabels(caseType);
  const want = normSub(subType);
  if (!want || !valid.length) return { known: true, valid };          // nothing to judge against
  if (valid.some((l) => normSub(l) === want)) return { known: true, valid };
  try {
    const items = await require('./templateService').getTemplateItemsByCaseType(caseType, null);
    if ((items || []).some((t) => normSub(t.caseSubType) === want)) return { known: true, valid };
  } catch (err) {
    if (!/No template group found/i.test(String(err && err.message))) {
      console.warn(`[ChecklistService] sub-type check could not read the Template Board (${err.message}) — not blocking`);
      return { known: true, valid };
    }
    // No template group for this case type: the catalogues are the whole truth.
  }
  return { known: false, valid };
}

/** What the note SHOWS staff: the config catalogue (today's options) when it has any —
 *  the registry also carries retired variants (e.g. legacy OINP streams). */
function displayedSubTypeLabels(caseType, valid) {
  try {
    const { SUB_TYPES_BY_CASE } = require('../../config/caseTypes');
    const key = Object.keys(SUB_TYPES_BY_CASE).find((k) => normSub(k) === normSub(caseType));
    const cfg = [...new Set(((key && SUB_TYPES_BY_CASE[key]) || []).map((l) => String(l).trim()).filter(Boolean))];
    if (cfg.length) return cfg.sort((a, b) => a.localeCompare(b));
  } catch (_) { /* config unavailable — show everything known */ }
  return valid;
}

// The same (case type, wrong value) re-fired by several triggers stays quiet;
// anything else gets a note. The marker is closed with ";" so one value's slug
// can never match inside another's ("CEC" vs "CEC Single Applicant"), and only
// the NEWEST wrong-sub-type note counts, so switching A → B → A notes again.
const WRONG_SUBTYPE_MARKER = 'checklist-blocked-wrong-subtype';
const subTypeSlug = (s) => normSub(s).replace(/[^a-z0-9]+/g, '-');
async function postWrongSubTypeNote(itemId, caseRef, caseType, subType, valid) {
  const marker = `${WRONG_SUBTYPE_MARKER}:${subTypeSlug(caseType)}:${subTypeSlug(subType)};`;
  try {
    const d = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ updates(limit:30){ body } } }`, { ids: [String(itemId)] });
    const updates = (d?.items?.[0]?.updates) || [];            // newest first
    const latest = updates.find((u) => String(u.body || '').includes(`${WRONG_SUBTYPE_MARKER}:`));
    if (latest && String(latest.body || '').includes(marker)) return;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const several = /,/.test(String(subType)) && String(subType).split(',').every((part) => valid.some((l) => normSub(l) === normSub(part)));
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(itemId),
        body: `⚠️ <b>Document checklist NOT created — the Case Sub Type doesn't match this case type.</b> ` +
          (several
            ? `More than one Sub Type is selected (“${esc(subType)}”) — choose exactly one. `
            : `“${esc(subType)}” is not a Sub Type of “${esc(caseType)}” (the Sub Type list is shared across case types, so another case type's label can be picked). `) +
          `Valid Sub Types: ${displayedSubTypeLabels(caseType, valid).map((l) => `<b>${esc(l)}</b>`).join(', ')}. ` +
          `Set the correct <b>Case Sub Type</b> on this case. While the case is at <b>Document Collection Started</b> the checklist then builds automatically; otherwise flip <b>Re-seed Checklist → Run</b>. ` +
          `<span style="display:none">${marker}</span>` }
    );
  } catch (err) { console.warn(`[ChecklistService] wrong-sub-type note failed for ${caseRef}: ${err.message}`); }
}

// ─── NO document list for this case type ─────────────────────────────────────
// Live 2026-HC-001 (12-24): "H & C" has no code schema and an empty Template-Board
// group, so the case reached Document Collection Started with NO checklist rows —
// silently. The client's portal then had nothing to upload to. Now staff get a
// note. One note per (case type, sub type): the DCS triggers fire several times
// in one burst; the newest such note decides, so a change of type notes again.
const NO_LIST_MARKER = 'checklist-blocked-no-list';
async function postNoChecklistNote(itemId, caseRef, caseType, subType) {
  const marker = `${NO_LIST_MARKER}:${subTypeSlug(caseType)}:${subTypeSlug(subType || '')};`;
  try {
    const d = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ updates(limit:30){ body } } }`, { ids: [String(itemId)] });
    const updates = (d?.items?.[0]?.updates) || [];            // newest first
    const latest = updates.find((u) => String(u.body || '').includes(`${NO_LIST_MARKER}:`));
    if (latest && String(latest.body || '').includes(marker)) return;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const what = subType ? `“${esc(caseType)}” / “${esc(subType)}”` : `“${esc(caseType)}”`;
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(itemId),
        body: `⚠️ <b>Document checklist NOT created — the app has no document list for ${what} yet.</b> ` +
          `The client's portal has nothing to upload to until there is one. ` +
          `For now, ask the client to email their documents to info@tdotimm.com. ` +
          `Tell an admin which documents this case type needs; once the list is added, flip <b>Re-seed Checklist → Run</b> on this case (no email goes to the client). ` +
          `<span style="display:none">${marker}</span>` }
    );
  } catch (err) { console.warn(`[ChecklistService] no-list note failed for ${caseRef}: ${err.message}`); }
}

// ─── Documents collected OUTSIDE the app (H & C, Faran 2026-12-24) ───────────
// Some case types have no checklist in the app on purpose: staff email the client
// a OneDrive folder link and the checklist by hand, and move the stage by hand.
// One note per case — the DCS triggers fire several times in one burst.
const DOCS_OUTSIDE_MARKER = 'checklist-docs-outside-app';
async function postDocsOutsideAppNote(itemId, caseRef) {
  try {
    const d = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ updates(limit:30){ body } } }`, { ids: [String(itemId)] });
    const updates = (d?.items?.[0]?.updates) || [];
    if (updates.some((u) => String(u.body || '').includes(DOCS_OUTSIDE_MARKER))) return;
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(itemId),
        body: `⚠️ <b>This case type has no checklist in the app.</b> ` +
          `Share the client's OneDrive folder link and send the checklist by email. ` +
          `The app does not track these documents. Move the stage by hand when ready. ` +
          `<span style="display:none">${DOCS_OUTSIDE_MARKER}</span>` }
    );
  } catch (err) { console.warn(`[ChecklistService] docs-outside-app note failed for ${caseRef}: ${err.message}`); }
}

async function markChecklistApplied(itemId) {
  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $colValues: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $colValues) { id }
     }`,
    {
      boardId:   String(clientMasterBoardId),
      itemId:    String(itemId),
      colValues: JSON.stringify({ [CM_COLS.checklistTemplateApplied]: { label: 'Yes' } }),
    }
  );
}

/**
 * Schema-driven seed path. Reads family composition from the Family Members
 * board, computes the exact doc list from the schema, creates OneDrive folders,
 * and reconciles the Execution Board (idempotent — adds missing rows only).
 */
async function seedFromSchema({ schema, caseRef, clientName, clientMasterItemId, prune = true, composition: compositionIn = null, staleOpen = 'keep' }) {
  // A caller that just wrote a Family Members row passes the composition it
  // holds: Monday's search can lag a create by seconds and would plan without
  // that member (familyMemberService, 2026-10-07).
  const composition = compositionIn || await compositionAdapter.readForCase(caseRef);
  console.log(
    `[ChecklistService] SCHEMA path for ${caseRef} (${schema.caseType}/${schema.subType}) — ` +
    `${composition.members.length} member(s): ${composition.members.map((m) => m.role).join(', ') || 'none on board'}`
  );

  const plan = seedPlan({ schema, composition });

  // Guardrail: a family member on the board whose role the SELECTED schema can't
  // seed (e.g. children on the board + a single-applicant Sub Type) would be
  // silently dropped — no rows, no error. Surface it so staff can correct the
  // Sub Type instead of the case quietly missing that member's documents.
  const orphans = findOrphanMembers({ schema, composition });

  // OneDrive folders per category (same as the Template Board path).
  const categories = [...new Set(plan.map((r) => r.category).filter(Boolean))];
  let categoryLinks = {};
  if (categories.length) {
    try {
      categoryLinks = await createClientFolders({ clientName, caseRef, categories, onWorkFoldersFailed: (err) => noteWorkFoldersFailed(clientMasterItemId, err) });
    } catch (err) {
      console.warn(`[ChecklistService] OneDrive folder creation failed (schema path) — continuing: ${err.message}`);
    }
  }

  const result = await reconcileExecutionRows({
    prune,
    staleOpen,
    caseRef,
    caseType:           schema.caseType,   // rows of another Sub Type of this Case Type are moved, not duplicated
    caseSubType:        schema.subType,
    clientMasterItemId: String(clientMasterItemId),
    plan,
    categoryLinks,
  });
  console.log(`[ChecklistService] SCHEMA seed done for ${caseRef} — created ${result.created}, skipped ${result.skipped}, failed ${result.failed}`);

  // Post the orphan-members warning AFTER a successful seed (best-effort; never
  // fails the seed). Gated on the run having written rows (created, or moved
  // over from another Sub Type) so a retry (or an idempotent re-seed that does
  // nothing) can't double-post the note within one DCS event.
  if (orphans.length && clientMasterItemId && (result.created > 0 || (result.migrated || 0) > 0)) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const who = orphans.map((o) => `${o.count} ${esc(o.label)}${o.count > 1 ? 's' : ''}`).join(', ');
    console.warn(`[ChecklistService] ${caseRef}: family on board not covered by Sub Type "${schema.subType}" — orphaned: ${who}`);
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(clientMasterItemId),
        body: `⚠️ <b>Family members not covered by this checklist.</b> ${esc(who)} on the Family Members board, but the current Case Sub Type <b>"${esc(schema.subType) || '(none)'}"</b> has no matching document role — <b>their documents were NOT seeded.</b> If they are accompanying this application, change the Case Sub Type to the accompanying variant and flip <b>Re-seed Checklist → Run</b>.` }
    ).catch((e) => console.warn(`[ChecklistService] orphan note failed for ${caseRef}: ${e.message}`));
  }

  // What the move left for a person to check — posted here, so every path
  // (Re-seed button, family add, Document Collection, the late Sub Type
  // resume) tells staff. Only on the run that does it: the next run finds the
  // rows in place and lists nothing.
  const changed = result.changed || [], naCleared = result.naCleared || [], naCarried = result.naCarried || [];
  if (clientMasterItemId && (changed.length || naCleared.length || naCarried.length)) {
    await mondayApi.query(
      `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
      { i: String(clientMasterItemId), body: variantCheckNote({ caseRef, subType: schema.subType, migrated: result.migrated || 0, migratedFrom: result.migratedFrom || [], changed, naCleared, naCarried }) }
    ).catch((e) => console.warn(`[ChecklistService] Sub Type check note failed for ${caseRef}: ${e.message}`));
  }
  return result;
}

/** PURE. The staff note for what the Sub Type move left for a person to check. */
function variantCheckNote({ caseRef, subType, migrated = 0, migratedFrom = [], changed = [], naCleared = [], naCarried = [] }) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const who = (p) => (p ? ` (${esc(p)})` : '');
  const was = (r) => { let t = r || ''; try { t = require('./documentNotApplicable').reasonOnly(t); } catch (_) { /* as stored */ } return t ? ` — earlier reason: "${esc(t)}"` : ''; };
  const from = migratedFrom.length ? `"${esc(migratedFrom.join(', '))}"` : 'the old Sub Type';
  const n = changed.length + naCleared.length + naCarried.length;
  const parts = [`🔎 <b>Checklist moved to Sub Type "${esc(subType)}" — ${n} document(s) to check</b> (${esc(caseRef)}).${migrated ? ` ${migrated} row(s) of ${from} were moved over to the new Sub Type's documents (uploads and notes kept${naCleared.length ? '; the Not Applicable decisions listed below were cleared' : ''}).` : ''} Please check:`];
  if (changed.length) {
    parts.push(`<br><b>Asked for differently now</b> — the client's upload stays on its old row and a new row asks for the new version. If the upload already covers it, mark the new row Not Applicable with a note saying so; otherwise the client uploads the new version: ` +
      changed.map((c) => `"${esc(c.from || c.name)}" → "${esc(c.to)}"${who(c.person)}`).join('; ') + '.');
  }
  if (naCleared.length) {
    parts.push(`<br><b>Not Applicable cleared</b> — the new Sub Type asks for these ${naCleared.some((c) => c.why === 'role') ? 'of a person in a different capacity (e.g. accompanying instead of non-accompanying) or ' : ''}in different words or as required instead of optional, so they are on the checklist again. Mark one Not Applicable again if it still does not apply: ` +
      naCleared.map((c) => `"${esc(c.to)}"${who(c.person)}${was(c.reason)}`).join('; ') + '.');
  }
  if (naCarried.length) {
    parts.push(`<br><b>Still Not Applicable</b> — the same document for the same person, so the decision was kept; check it still holds under the new Sub Type: ` +
      naCarried.map((c) => `"${esc(c.to)}"${who(c.person)}`).join('; ') + '.');
  }
  return parts.join('');
}

/**
 * Triggered automatically when an item's Case Stage changes to
 * "Document Collection Started" on the Client Master board.
 *
 * @param {{ itemId: string|number, boardId: string|number }} param
 */
// Collapse concurrent seed triggers for the SAME case. THREE paths call this in
// one onboarding burst — the DCS webhook (mondayWebhook), retainerService.onRetainerPaid,
// and caseRefService.resumeOnboardingIfStuck. The checklistApplied guard below is a
// racy read-then-write: without this collapse they all read "No" before any writes
// "Yes", so each seeds — and because the Case Sub Type can still be settling, each
// can seed a DIFFERENT sub-type, which is the actual cause of the duplicate-checklist
// pile-up (rows under 2-3 sub-types, seeded seconds apart). Collapsing to ONE
// in-flight run per item means exactly one seed happens; later re-fires hit the guard.
const _dcsInFlight = new Map(); // itemId → Promise
async function onDocumentCollectionStarted(args) {
  const key = String((args && args.itemId) || '');
  if (key && _dcsInFlight.has(key)) return _dcsInFlight.get(key);
  const p = _doOnDocumentCollectionStarted(args);
  if (key) { _dcsInFlight.set(key, p); }
  try { return await p; } finally { if (key) _dcsInFlight.delete(key); }
}

async function _doOnDocumentCollectionStarted({ itemId, boardId }) {
  console.log(`[ChecklistService] Triggered for item ${itemId} on board ${boardId}`);

  // 1. Fetch the Client Master item
  const data = await mondayApi.query(
    `query getItem($itemId: ID!) {
      items(ids: [$itemId]) {
        id
        name
        column_values(ids: [
          "${CM_COLS.caseReferenceNumber}",
          "${CM_COLS.primaryCaseType}",
          "${CM_COLS.caseSubType}",
          "${CM_COLS.checklistTemplateApplied}"
        ]) {
          id
          text
        }
      }
    }`,
    { itemId: String(itemId) }
  );

  const item = data?.items?.[0];
  if (!item) {
    console.warn(`[ChecklistService] Item ${itemId} not found`);
    return;
  }

  // 2. Extract key fields
  const colMap = {};
  for (const col of item.column_values) {
    colMap[col.id] = col.text;
  }

  const caseRef           = (colMap[CM_COLS.caseReferenceNumber] || '').replace(/\s+/g, ' ').trim();
  const caseType          = (colMap[CM_COLS.primaryCaseType] || '').trim();
  const caseSubType       = (colMap[CM_COLS.caseSubType] || '').trim() || null;
  const checklistApplied  = (colMap[CM_COLS.checklistTemplateApplied] || '').trim();

  console.log(`[ChecklistService] Item: "${item.name}" | Ref: ${caseRef} | Type: ${caseType} | SubType: ${caseSubType} | Checklist Applied: ${checklistApplied}`);

  // Guard: skip if checklist was already applied
  if (checklistApplied.toLowerCase() === 'yes') {
    console.log(`[ChecklistService] Checklist already applied for ${caseRef}. Skipping.`);
    return;
  }

  if (!caseRef) {
    console.warn(`[ChecklistService] No Case Reference Number found for item ${itemId}. Skipping.`);
    return;
  }

  if (!caseType) {
    console.warn(`[ChecklistService] No Primary Case Type found for item ${itemId}. Skipping.`);
    return;
  }

  // Documents collected outside the app (H & C, Faran 2026-12-24): seed nothing
  // (no schema, no template, no folders), leave Applied as is, tell staff once.
  if (require('../../config/caseTypes').isDocsOutsideApp(caseType)) {
    console.log(`[ChecklistService] ${caseRef}: "${caseType}" keeps its documents outside the app — no checklist seeded`);
    await postDocsOutsideAppNote(itemId, caseRef);
    return;
  }

  // HARD GATE — a MULTI-VARIANT case type must NEVER seed with a blank Sub Type.
  // Live incident 2026-CEC-PR-002 (2026-07-29): blank Sub Type → no schema match
  // → the Template-Board fallback applies NO sub-type filter and seeded the
  // ENTIRE 62-item group across all three variants (the "triplicate" checklist).
  // Single-variant case types (no registered sub-types anywhere) seed as before.
  if (!caseSubType && caseTypeHasSubTypeVariants(caseType)) {
    console.warn(`[ChecklistService] ${caseRef}: Case Sub Type is blank but "${caseType}" has sub-type variants — checklist NOT seeded until staff choose one`);
    await postSubTypeNeededNote(itemId, caseRef, caseType);
    return;
  }

  // WRONG sub-type gate — a label no catalogue or template knows for this case
  // type would seed nothing, or only the variant-less rows, with no warning.
  if (caseSubType && caseTypeHasSubTypeVariants(caseType)) {
    const { known, valid } = await checkSubTypeKnown(caseType, caseSubType);
    if (!known) {
      console.warn(`[ChecklistService] ${caseRef}: Case Sub Type "${caseSubType}" is not a variant of "${caseType}" — checklist NOT seeded (valid: ${valid.join(' | ')})`);
      await postWrongSubTypeNote(itemId, caseRef, caseType, caseSubType, valid);
      return;
    }
  }

  // ── Schema-driven seeding (gated) ──
  // If enabled AND a code schema is registered for this (caseType, subType),
  // seed from the schema + Family Members composition instead of the Template
  // Board, then stop. Otherwise fall through to the Template Board flow below,
  // which is byte-for-byte the original behaviour.
  if (isSchemaDrivenEnabled(caseType, caseSubType)) {
    const schema = caseSchemaService.lookup(caseType, caseSubType);
    if (schema) {
      // The DCS webhook fires ONCE per stage transition — a single failure here
      // strands the case with an empty checklist forever. seedFromSchema's
      // reconcile is additive/idempotent, so one bounded retry is safe and
      // recovers the common case (a transient Monday hiccup that outlasted
      // mondayApi's own inner retries). On final failure we do NOT set
      // checklistApplied (keeps the case re-seedable) and, critically, make the
      // failure VISIBLE to staff instead of swallowing it silently.
      let lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await seedFromSchema({ schema, caseRef, clientName: item.name, clientMasterItemId: itemId });
          await markChecklistApplied(itemId);
          await seedQuestionnairePrefillSafe({ caseRef, caseType, caseSubType, clientName: item.name, itemId });
          console.log(`[ChecklistService] Checklist Template Applied → Yes for ${caseRef} (schema path${attempt > 1 ? `, attempt ${attempt}` : ''})`);
          return;
        } catch (err) {
          lastErr = err;
          console.error(`[ChecklistService] Schema seeding attempt ${attempt} failed for ${caseRef}: ${err.message}`);
          if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
        }
      }
      // Both attempts failed — flag it loudly so staff can one-click re-seed.
      await flagSeedFailed(itemId, caseRef, lastErr).catch((e) =>
        console.error(`[ChecklistService] Could not flag seed failure for ${caseRef}: ${e.message}`));
      return;
    }
    console.log(`[ChecklistService] Schema-driven enabled but no schema for "${caseType}/${caseSubType}" — using Template Board.`);
  }

  // 3. Fetch matching template items
  let templateItems;
  try {
    templateItems = await getTemplateItemsByCaseType(caseType, caseSubType);
    console.log(`[ChecklistService] Found ${templateItems.length} template items for "${caseType}"`);
  } catch (err) {
    console.error(`[ChecklistService] Template lookup failed: ${err.message}`);
    // No Template-Board group at all for this case type: tell staff (2026-HC-001).
    // Any other failure (a Monday blip) stays as before.
    if (/No template group found/i.test(String(err && err.message))) await postNoChecklistNote(itemId, caseRef, caseType, caseSubType);
    return;
  }

  if (!templateItems.length) {
    console.warn(`[ChecklistService] No template items found for case type "${caseType}". Nothing to create.`);
    await postNoChecklistNote(itemId, caseRef, caseType, caseSubType);
    return;
  }

  // Belt-and-braces variant guard for the template path: with a blank Sub Type
  // the fetch above is UNFILTERED — if the group actually contains multiple
  // sub-type variants, refuse to seed them all (the PR-002 pile-up) even when
  // the registry/config gate above didn't know this case type had variants.
  if (!caseSubType) {
    const variantTags = [...new Set(templateItems.map((t) => String(t.caseSubType || '').trim()).filter(Boolean))];
    if (variantTags.length > 1) {
      console.warn(`[ChecklistService] ${caseRef}: blank Sub Type but the template group has ${variantTags.length} variants (${variantTags.join(' | ')}) — checklist NOT seeded`);
      await postSubTypeNeededNote(itemId, caseRef, caseType);
      return;
    }
  }

  // 4. Create OneDrive category folders and get sharing links
  const uniqueCategories = [...new Set(
    templateItems.map(t => t.documentCategory).filter(Boolean)
  )];

  let categoryLinks = {};
  if (uniqueCategories.length) {
    try {
      categoryLinks = await createClientFolders({
        clientName: item.name,
        caseRef,
        categories: uniqueCategories,
        onWorkFoldersFailed: (err) => noteWorkFoldersFailed(itemId, err),
      });
      console.log(`[ChecklistService] OneDrive folders created for ${Object.keys(categoryLinks).length} categories`);
    } catch (err) {
      console.warn(`[ChecklistService] OneDrive folder creation failed — continuing without folder links:`, err.message);
    }
  }

  // 5. Create missing execution items (with duplicate prevention)
  const { created, skipped } = await createMissingExecutionItems({
    caseRef,
    clientMasterItemId: String(itemId),
    templateItems,
    categoryLinks,
  });

  console.log(`[ChecklistService] Done — created: ${created}, skipped (already existed): ${skipped}`);

  // Mark checklist template as applied so this cannot run again for the same case
  await mondayApi.query(
    `mutation($boardId: ID!, $itemId: ID!, $colValues: JSON!) {
       change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $colValues) { id }
     }`,
    {
      boardId:   String(clientMasterBoardId),
      itemId:    String(itemId),
      colValues: JSON.stringify({ [CM_COLS.checklistTemplateApplied]: { label: 'Yes' } }),
    }
  );
  console.log(`[ChecklistService] Checklist Template Applied → Yes for ${caseRef}`);

  await seedQuestionnairePrefillSafe({ caseRef, caseType, caseSubType, clientName: item.name, itemId });
}

/**
 * Best-effort questionnaire pre-fill: seed the client's questionnaire answers
 * from the intake + pre-consult data we already hold. Never throws — a failure
 * here must not affect checklist seeding.
 */
async function seedQuestionnairePrefillSafe({ caseRef, caseType, caseSubType, clientName, itemId }) {
  try {
    await require('./htmlQuestionnaireService').seedQuestionnairePrefill({
      caseRef, caseType, caseSubType, clientName, clientMasterItemId: itemId,
    });
  } catch (err) {
    console.warn(`[ChecklistService] questionnaire pre-fill failed for ${caseRef} (non-fatal): ${err.message}`);
  }
  // Mirror "Checklist Template Applied": mark the questionnaire as assigned so the
  // Client Master column reflects it. Only when this case type actually HAS a
  // questionnaire form (case types with none legitimately stay "No"). Best-effort.
  await markQuestionnaireApplied({ itemId, caseType, caseSubType });
}

/**
 * Set "Questionnaire Template Applied" (color_mm0x3tpw) → Yes when a questionnaire
 * form is assigned for the case. Symmetric with markChecklistApplied. Best-effort:
 * a failure here must never affect seeding. No-op when the case type has no form.
 */
async function markQuestionnaireApplied({ itemId, caseType, caseSubType }) {
  try {
    const { resolveForm } = require('../../config/questionnaireFormMap');
    if (!resolveForm(caseType, caseSubType)) return; // no questionnaire for this case type
    await mondayApi.query(
      `mutation($boardId: ID!, $itemId: ID!, $colValues: JSON!) {
         change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $colValues, create_labels_if_missing: true) { id }
       }`,
      { boardId: String(clientMasterBoardId), itemId: String(itemId),
        colValues: JSON.stringify({ [CM_COLS.questionnaireApplied]: { label: 'Yes' } }) }
    );
    console.log(`[ChecklistService] Questionnaire Template Applied → Yes for item ${itemId}`);
  } catch (err) {
    console.warn(`[ChecklistService] Could not set Questionnaire Template Applied for ${itemId}: ${err.message}`);
  }
}

/**
 * Manual re-seed for a single case — schema path only, NO intake email and NO
 * stage change. Used by the admin re-seed endpoint to:
 *   - add rows after the Family Members board is populated/corrected late, and
 *   - safely verify schema seeding on Render without the webhook cascade.
 *
 * Idempotent (the reconciler only adds missing rows). Independent of the
 * SCHEMA_DRIVEN_SEEDING flag because it is a deliberate, explicit admin action;
 * it only requires that a schema is registered for the case's (type, subType).
 *
 * @returns {Promise<{ ok, caseRef, caseType, subType, members, created, skipped, failed }>}
 * @throws  {Error} with .code 'NOT_FOUND' | 'NO_SCHEMA' for clean HTTP mapping.
 */
async function reseedByCaseRef(caseRef, { prune = true, composition: compositionIn = null, staleOpen = 'keep' } = {}) {
  const ref = String(caseRef || '').trim();
  if (!ref) { const e = new Error('caseRef required'); e.code = 'BAD_REQUEST'; throw e; }

  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(limit: 1, board_id: $boardId,
         columns: [{ column_id: $colId, column_values: [$val] }]) {
         items {
           id name
           column_values(ids: ["${CM_COLS.primaryCaseType}", "${CM_COLS.caseSubType}"]) { id text }
         }
       }
     }`,
    { boardId: String(clientMasterBoardId), colId: CM_COLS.caseReferenceNumber, val: ref }
  );
  const item = data?.items_page_by_column_values?.items?.[0];
  if (!item) { const e = new Error(`No Client Master case found for "${ref}"`); e.code = 'NOT_FOUND'; throw e; }

  const cv = {};
  for (const c of item.column_values) cv[c.id] = c.text;
  const caseType = (cv[CM_COLS.primaryCaseType] || '').trim();
  const subType  = (cv[CM_COLS.caseSubType] || '').trim() || null;

  // H & C, Faran 2026-12-24: documents are collected outside the app — nothing to re-seed.
  if (require('../../config/caseTypes').isDocsOutsideApp(caseType)) {
    const e = new Error(`“${caseType}” has no checklist in the app — staff share the client's OneDrive folder link and send the checklist by email, so there is nothing to re-seed`);
    e.code = 'DOCS_OUTSIDE_APP';
    throw e;
  }

  const schema = caseSchemaService.lookup(caseType, subType);
  if (!schema) {
    const e = new Error(`No code schema registered for "${caseType} / ${subType}" — re-seed only supports schema-driven case types`);
    e.code = 'NO_SCHEMA';
    throw e;
  }

  // Share the per-item in-flight collapse with the automatic seeding paths:
  // the old "set the Sub Type, then flip Re-seed → Run" staff instruction now
  // races the sub-type webhook's automatic resume, and two concurrent
  // reconciles each read "no existing rows" before either writes — a fully
  // duplicated checklist. Waiting out any in-flight run first makes this
  // reconcile see its rows (additive → no-op), and registering our own run
  // makes a concurrent automatic seed join US instead of racing.
  const flightKey = String(item.id);
  if (_dcsInFlight.has(flightKey)) {
    console.log(`[ChecklistService] reseed ${ref}: an automatic seed is in flight — waiting for it before reconciling`);
    try { await _dcsInFlight.get(flightKey); } catch (_) { /* its failure is its own report */ }
  }
  const run = (async () => {
    const composition = compositionIn || await compositionAdapter.readForCase(ref);
    const result = await seedFromSchema({ schema, caseRef: ref, clientName: item.name, clientMasterItemId: item.id, prune, composition, staleOpen });
    await markChecklistApplied(item.id);
    // Recovery must restore the questionnaire prefill too, not just the documents —
    // a case that failed its original auto-seed also missed its prefill, so a
    // reseed that only rebuilt docs would leave a blank, un-prefilled questionnaire.
    await seedQuestionnairePrefillSafe({ caseRef: ref, caseType, caseSubType: subType, clientName: item.name, itemId: item.id });
    return { composition, result };
  })();
  _dcsInFlight.set(flightKey, run);
  let composition, result;
  try { ({ composition, result } = await run); }
  finally { _dcsInFlight.delete(flightKey); }

  return {
    ok: true,
    caseRef: ref,
    caseType, subType,
    members: composition.members.map((m) => m.role),
    created: result.created, skipped: result.skipped, failed: result.failed, pruned: result.pruned || 0,
    migrated: result.migrated || 0, migratedFrom: result.migratedFrom || [], changed: result.changed || [], naCleared: result.naCleared || [], naCarried: result.naCarried || [],
    ...(result.refused ? { refused: result.refused, leftover: result.leftover || [] } : {}),
  };
}

// ─── Late sub-type resume ────────────────────────────────────────────────────
// The DCS/payment trigger fires ONCE. When the Case Sub Type was still blank at
// that moment, the multi-variant hard gate above correctly refused to seed — but
// nothing ever re-ran seeding when the sub-type arrived later, so the case sat
// paid, in document collection, with NO checklist and nothing chasing (live:
// 2026-CEC-PS-064, paid Aug 6, sub-type set Aug 7, discovered empty Aug 11).
// The Case Sub Type webhook now calls this.
//
// Deliberately NARROW: it only acts on the exact stranded state — Paid, in
// Document Collection Started, checklist not applied. A sub-type EDIT on an
// already-seeded case is a deliberate staff change that goes through the manual
// "Re-seed Checklist → Run" flow (which prunes stale-sub-type rows); auto-
// seeding there would pile a second variant on top of the first.
//
// No intake email here: every path that reaches Paid + DCS has already sent it
// (the stage webhook or retainerService's deferred resume) — re-sending would
// double-email the client. Seeding is the only thing that was left undone.

// Seam so tests can drive the guards without the real seeding I/O.
const resumeDeps = {
  seed: (args) => onDocumentCollectionStarted(args),
  // A case HELD for signatures (Payment Status set to Paid by hand before the
  // agreement was fully signed) never had its onboarding — seeding it here would
  // half-onboard it behind the hold. The held-onboarding service owns it: it
  // starts the whole onboarding once the agreement is complete.
  held: (args) => require('./onboardingResumeService').resumeIfOwed({ ...args, trigger: 'sub-type' }),
  enabled: () => require('./onboardingResumeService').isEnabled(),
};

async function resumeSeedingAfterSubType({ itemId }) {
  const id = String(itemId || '').trim();
  if (!id) return { skipped: 'no item id' };

  let cv;
  try {
    const d = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ column_values(ids:["color_mm0x9fnn","color_mm0x8faa","${CM_COLS.checklistTemplateApplied}","${CM_COLS.caseReferenceNumber}"]){ id text } } }`,
      { ids: [id] });
    cv = {};
    for (const c of (d?.items?.[0]?.column_values) || []) cv[c.id] = (c.text || '').trim();
    if (!d?.items?.[0]) return { skipped: 'item not found' };
  } catch (err) {
    // Fail closed — an unreadable case tells us nothing; the manual re-seed
    // button remains the fallback.
    console.warn(`[ChecklistService] sub-type resume read failed for item ${id}: ${err.message}`);
    return { skipped: `read failed: ${err.message}` };
  }

  const pay = cv['color_mm0x9fnn'] || '';
  const stage = cv['color_mm0x8faa'] || '';
  const applied = (cv[CM_COLS.checklistTemplateApplied] || '').toLowerCase();
  const caseRef = cv[CM_COLS.caseReferenceNumber] || '';
  if (pay !== 'Paid') return { skipped: `not paid (${pay || 'blank'})` };
  if (stage !== 'Document Collection Started') return { skipped: `stage "${stage || 'blank'}"` };
  // A blank case ref means the Case Type was set moments ago and
  // caseRefService's sequenced chain (folder rename → FAMILY ROWS → resume
  // incl. the intake email) is still running — seeding from here would race it,
  // seed before the family rows exist, and flip the applied flag that chain's
  // email is gated behind. That strand is the chain's to finish, not ours.
  if (!caseRef) return { skipped: 'no case ref yet — the case-type chain owns onboarding' };
  // The EXPLICIT 'No' that retainerService writes on first payment (same rule
  // as caseRefService.resumeOnboardingIfStuck): a blank value is a manually-
  // managed legacy case that never went through the payment flow — a sub-type
  // EDIT there must not conjure a checklist out of nowhere.
  if (applied !== 'no') return { skipped: applied === 'yes' ? 'checklist already applied' : `applied flag "${applied || 'blank'}" — not a payment-flow case` };
  // Held for signatures: not the late-sub-type strand but a case whose
  // onboarding never started (the payment path held it back). Anything the
  // held check can't place — not held, no linked lead, already started, a read
  // error — is today's strand and seeds as before.
  // Seeding sends no email, so it goes ahead whenever onboarding is NOT owed:
  // never held, no linked lead, already started, or it already ran another way
  // (a "not restarted" verdict). It waits when the case is held and its
  // onboarding still owed — seeding then would make the case look onboarded and
  // the intake email would never go — or when the check couldn't settle (the
  // 15-minute sync retries those). (ONBOARDING_RESUME off = the old behaviour.)
  const held = resumeDeps.enabled() ? await resumeDeps.held({ itemId: id, caseRef }) : { action: 'none', code: 'disabled' };
  const seedOk = ['disabled', 'not-held', 'no-lead', 'already-resumed', 'reported', 'error'].includes(held.code)
    || (held.action === 'report' && ['evidence', 'changed', 'moved-on', 'unconfirmed'].includes(held.code))
    || (held.code === 'waiting' && held.evidence);
  if (held.action === 'resumed') return { skipped: 'held onboarding started' };
  if (!seedOk) return { skipped: `held for signatures (${held.code})` };

  console.log(`[ChecklistService] ${caseRef}: Case Sub Type arrived after the payment trigger — resuming checklist seeding`);
  const appliedNow = async () => {
    const check = await mondayApi.query(
      `query($ids:[ID!]){ items(ids:$ids){ column_values(ids:["${CM_COLS.checklistTemplateApplied}","${CM_COLS.caseSubType}"]){ id text } } }`, { ids: [id] });
    const c = {}; for (const x of (check?.items?.[0]?.column_values) || []) c[x.id] = (x.text || '').trim();
    return { ok: (c[CM_COLS.checklistTemplateApplied] || '').toLowerCase() === 'yes', subType: c[CM_COLS.caseSubType] || '' };
  };

  try {
    await resumeDeps.seed({ itemId: id, boardId: clientMasterBoardId });
    let state = await appliedNow();
    if (!state.ok) {
      // The call may have JOINED an in-flight run that read the PRE-sub-type
      // state (payment marked and sub-type set within the same seconds) and
      // was cleanly blocked by the multi-variant gate. That's not a failure,
      // so nothing flagged it — run once more against the settled state.
      await resumeDeps.seed({ itemId: id, boardId: clientMasterBoardId });
      state = await appliedNow();
    }
    if (state.ok) {
      await mondayApi.query(
        `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
        { i: id, b: `✅ <b>Document checklist created</b> (variant: ${String(state.subType || 'per Case Sub Type').replace(/[<>&"]/g, '')}). ` +
          `The Case Sub Type was set after payment, so seeding resumed automatically. ` +
          `If that is not the intended variant, correct the Case Sub Type and flip <b>Re-seed Checklist → Run</b>. ` +
          `If the client hasn't received their document link, resend the intake email.` });
    }
    return { resumed: true, seeded: state.ok };
  } catch (err) {
    console.error(`[ChecklistService] sub-type resume seed failed for ${caseRef}: ${err.message}`);
    return { resumed: true, seeded: false, error: err.message };
  }
}

/**
 * A new case folder's staff working folders could not be created while the
 * checklist was being built — tell staff on the case (best effort), the same
 * plain-word note the case-reference step posts.
 */
async function noteWorkFoldersFailed(itemId, err) {
  if (!itemId) return;
  await mondayApi.query(
    `mutation($i: ID!, $body: String!){ create_update(item_id: $i, body: $body){ id } }`,
    { i: String(itemId), body: require('./oneDriveService').workFoldersFailedNoteText(err) }
  ).catch((e) => console.warn(`[ChecklistService] working-folders note failed for item ${itemId}: ${e.message}`));
}

module.exports = { onDocumentCollectionStarted, reseedByCaseRef, resumeSeedingAfterSubType,
  _internal: { variantCheckNote, isSchemaDrivenEnabled, markQuestionnaireApplied, caseTypeHasSubTypeVariants, resumeDeps, knownSubTypeLabels, checkSubTypeKnown, displayedSubTypeLabels, postNoChecklistNote, postDocsOutsideAppNote } };
