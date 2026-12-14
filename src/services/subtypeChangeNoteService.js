'use strict';

/**
 * Case Sub Type changed AFTER the document checklist was built (2026-SOWP-025,
 * Faran chose option A 2026-12-14).
 *
 * The Case Sub Type webhook's checklist resume acts only on the stranded state
 * (Paid + Document Collection Started + applied 'No'); on a case whose checklist
 * is already built it does nothing — rightly, a re-seed there is a staff choice
 * — but it said nothing either, so the client kept the old Sub Type's list and
 * nobody knew. This posts ONE note on the Client Master item telling staff how
 * to update it (Re-seed Checklist → Run). It never re-seeds and writes nothing
 * else.
 *
 * Notes only when ALL hold:
 *   - SUBTYPE_CHANGE_NOTE is on (default on) — off: not a single Monday call;
 *   - a real, non-blank change (the webhook's own guard; checked again here);
 *   - Checklist Template Applied = Yes (not built: the resume path owns it);
 *   - the case still says the new Sub Type (a later change has its own event);
 *   - the checklist's schema rows were built for ANOTHER Sub Type of the SAME
 *     Case Type (familyMemberService.checklistVariantMismatch — the same read the
 *     family add uses). Rows that match (a re-seed already ran, a change back),
 *     a Template-board checklist, or rows of another Case Type (a different,
 *     existing message) give no note.
 * A read that fails gives no note (a warning in the log). One change gives one
 * note: a duplicate webhook delivery for the same item and Sub Type within
 * RECENT_MS is skipped before any read.
 *
 * Monday cost: only on a real Sub Type change — 1 read of the case, 1 read of
 * its checklist rows (only when the checklist is built), 1 note when it applies.
 */

const RECENT_MS = 10 * 60 * 1000;
const _recent = new Map();   // `${itemId}|${sub}` → time first seen (one key per item: a different Sub Type replaces it)
const RESEED_COL = 'color_mm47h11c';   // Client Master "Re-seed Checklist" (reseedButtonService)

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ─── I/O seam (tests stub this) ──────────────────────────────────────────────
const io = {
  enabled: () => require('../../config/features').subtypeChangeNoteOn(),
  /** { applied, caseType, subType, caseRef, reseed } of the Client Master item; throws when it cannot be read. */
  caseState: async (itemId) => {
    const d = await require('./mondayApi').query(
      `query($ids:[ID!]){ items(ids:$ids, limit:1){ column_values(ids:["color_mm0xs7kp","dropdown_mm0xd1qn","dropdown_mm0x4t91","text_mm142s49","${RESEED_COL}"]){ id text } } }`,
      { ids: [String(itemId)] });
    const item = d && d.items && d.items[0];
    if (!item) throw new Error('case not returned');
    const cv = Object.fromEntries((item.column_values || []).map((c) => [c.id, String(c.text || '').trim()]));
    return { applied: cv.color_mm0xs7kp || '', caseType: cv.dropdown_mm0xd1qn || '', subType: cv.dropdown_mm0x4t91 || '', caseRef: cv.text_mm142s49 || '', reseed: cv[RESEED_COL] || '' };
  },
  /** The case's checklist rows, as the family add reads them. */
  checklistShape: (caseRef) => require('./familyMemberService').io.checklistShape(caseRef),
  mismatch: (shape, state) => require('./familyMemberService').checklistVariantMismatch(shape, state),
  migrateOn: () => require('./executionSeederService').variantMigrateEnabled(),
  postNote: async (itemId, body) => {
    await require('./mondayApi').query('mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }', { i: String(itemId), b: body });
  },
  now: () => Date.now(),
};

/**
 * PURE: the note's text. from = the Sub Type(s) the checklist was built for; to = the case's Sub Type now.
 * With the move on, only an uploaded document that is ALSO on the new list moves
 * over (executionSeederService.reconcileExecutionRows); the others stay and are
 * listed in the re-seed's "Checklist moved" note — the words say exactly that.
 */
function noteText({ from, to, noSchema, migrate }) {
  const head = `⚠️ <b>Case Sub Type changed after the document checklist was built.</b> The document checklist was built for "${esc(from)}"; the case now says "${esc(to)}". Nothing has changed for the client yet.`;
  const run = `set <b>Re-seed Checklist</b> to <b>Run</b> on this case's Client Master row`;
  const kept = migrate
    ? 'documents already uploaded are kept; the ones also on the new list are moved over, and any others are listed in a "Checklist moved" note to check.'
    : 'documents already uploaded are kept.';
  return noSchema
    // a re-seed on a Sub Type with no checklist fails (NO_SCHEMA): no dead-end "then Run" when the Sub Type is right
    ? `${head} The new Case Sub Type "${esc(to)}" has no automatic checklist. If it is wrong, correct it, then ${run} — ${kept} If it is right, tell an admin: the checklist cannot be updated automatically for this Sub Type.`
    : `${head} To update it, ${run} — ${kept}`;
}

async function noteSubTypeChange({ itemId, newSub, prevSub } = {}) {
  if (!io.enabled()) return { skipped: 'switch off' };
  const id = String(itemId || '').trim();
  const sub = String(newSub || '').trim();
  if (!id) return { skipped: 'no item id' };
  if (!sub || norm(sub) === norm(prevSub)) return { skipped: 'not a real change' };

  const now = io.now();
  for (const [k, t] of _recent) if (now - t > RECENT_MS) _recent.delete(k);
  const key = `${id}|${norm(sub)}`;
  if (_recent.has(key)) return { skipped: 'duplicate delivery' };
  // a different Sub Type on this item is a NEW change, not a duplicate: drop the
  // item's older key so A→B, B→A, A→B within RECENT_MS still notes each time
  for (const k of [..._recent.keys()]) if (k.startsWith(`${id}|`)) _recent.delete(k);
  _recent.set(key, now);
  // a read or write that failed leaves no key: Monday's retry of the event may still note it
  const failed = (what, err) => {
    _recent.delete(key);
    console.warn(`[SubTypeNote] ${what} failed for item ${id}: ${err.message}`);
    return { skipped: `${what} failed: ${err.message}` };
  };

  let state;
  try { state = await io.caseState(id); } catch (err) { return failed('case read', err); }
  if (norm(state.applied) !== 'yes') return { skipped: 'checklist not built' };
  if (norm(state.subType) !== norm(sub)) return { skipped: 'Sub Type changed again since' };
  if (!state.caseRef) return { skipped: 'no case ref' };
  // staff already set Re-seed → Run: the rows may be read mid-re-seed, and the note would be stale
  if (norm(state.reseed) === 'run') return { skipped: 're-seed already running' };

  let shape;
  try { shape = await io.checklistShape(state.caseRef); } catch (err) { return failed('checklist read', err); }
  if (!shape || !(shape.schema || []).length) return { skipped: shape && shape.templateRows ? 'Template-board checklist' : 'no checklist rows' };
  const mm = io.mismatch(shape, state);
  if (!mm) return { skipped: 'rows match the Sub Type' };
  if (mm.manual !== 'subtype') return { skipped: mm.manual === 'casetype' ? 'built for another Case Type' : `not a Sub Type change (${mm.manual})` };

  const body = noteText({ from: mm.from, to: state.subType, noSchema: !!mm.noSchema, migrate: io.migrateOn() });
  try { await io.postNote(id, body); } catch (err) { return failed('note', err); }
  console.log(`[SubTypeNote] ${state.caseRef}: Sub Type "${state.subType}" set on a checklist built for "${mm.from}" — staff note posted`);
  return { noted: true, from: mm.from, to: state.subType, noSchema: !!mm.noSchema };
}

/**
 * The webhook's call: waits for the checklist resume (resumeSeedingAfterSubType)
 * to settle, and notes only when it did NOT seed (a case it seeded has the new
 * Sub Type's list). Fire-and-forget: never throws, never rejects.
 */
function afterResume(resumePromise, change) {
  return Promise.resolve(resumePromise)
    .then((r) => ((r && r.resumed) ? { skipped: 'the resume seeded it' } : noteSubTypeChange(change)))
    .catch((err) => { console.error('[SubTypeNote] Sub-type change note failed:', err.message); return { skipped: `error: ${err.message}` }; });
}

module.exports = { noteSubTypeChange, afterResume, noteText, io, _recent, RECENT_MS };
