'use strict';

/**
 * "✎ Edit" on the consultation record's Case status card (switch CONSULT_STATUS_EDIT, off|on, default off).
 *
 * Staff correct TWO fields by hand: Booking status and Consultation held (the consultation date). The retainer rows
 * stay read-only. Faran's approved decisions (2026-12-23):
 *  - who: the same staff who can use Record payment / Remove record (the shared POST /api/consultation/:id/action,
 *    same name handling: the Monday sign-in name, else the typed name marked "(name as typed)"; no name = refused);
 *  - Booking status: ONLY Not Yet / Booked / Cancelled, and only those of the three that are live labels on the board
 *    column today (updateLead creates a missing label, so nothing outside that list is ever written). The labels are
 *    read from the column's settings while the switch is on, cached about an hour; unreadable = the edit is refused;
 *  - Consultation held: changed only, never cleared; a real YYYY-MM-DD;
 *  - one updateLead write + one note on the lead; "No change." when nothing changed; bookedSlot is never touched
 *    (the Square booking, the list's time and the reminders stay as they are — the box and the note say so).
 *
 * The checks (labelsFromSettings, allowedLabels, readValue, plan) are pure. apply() takes its writers from the caller
 * (consultantPortalService), so this file needs no Monday client except for the one labels read.
 */

const features = require('../../config/features');
const board    = require('../data/newLeadsBoard.json');

/** The only labels staff may choose, in this order (Slot Held / Abandoned are set by the booking flow, never by hand). */
const ALLOWED = Object.freeze(['Not Yet', 'Booked', 'Cancelled']);
const LABELS_TTL_MS      = 60 * 60 * 1000;   // a good read is kept about an hour (the app is over Monday's daily limit)
const LABELS_FAIL_TTL_MS = 5 * 60 * 1000;    // a failed read is not tried again for 5 minutes
const EMPTY_INDEX = 5;                       // Monday's blank status label

const NO_LABELS_MSG = 'The booking status choices could not be read from Monday just now, so nothing was changed. Try again in a few minutes.';
const SQUARE_LINE   = 'The Square booking was NOT changed — change or cancel it in Square too.';

const s = (x) => String(x == null ? '' : x).trim();
const bad = (msg) => { const e = new Error(msg); e.badRequest = true; return e; };

function enabled() { return features.consultStatusEditOn(); }

/** settings_str of the Booking status column → the active label names (no blank, no deactivated, no empty). PURE. */
function labelsFromSettings(settingsStr) {
  let st;
  try { st = JSON.parse(settingsStr || ''); } catch (_) { return null; }
  if (!st || typeof st !== 'object' || !st.labels || typeof st.labels !== 'object') return null;
  const off = new Set((Array.isArray(st.deactivated_labels) ? st.deactivated_labels : []).map(Number));
  const out = [];
  for (const [k, v] of Object.entries(st.labels)) {
    if (!/^\d+$/.test(k)) continue;
    const i = Number(k);
    if (i === EMPTY_INDEX || off.has(i) || !s(v)) continue;
    out.push(s(v));
  }
  return out;
}

/** The live label names → the choices staff get: ALLOWED ∩ live, in ALLOWED order. PURE. */
function allowedLabels(live) {
  if (!Array.isArray(live)) return null;
  return ALLOWED.filter((l) => live.includes(l));
}

// ── The labels read (cached). io is the tests' seam. ──
const io = {
  readSettings: async () => {
    const col = board.columns.bookingStatus;
    const d = await require('./mondayApi').query(
      'query($b: [ID!]) { boards(ids: $b, limit: 1) { columns(ids: ["' + col + '"]) { id settings_str } } }',
      { b: [String(board.boardId)] });
    const c = d && d.boards && d.boards[0] && (d.boards[0].columns || []).find((x) => x && x.id === col);
    return c ? String(c.settings_str || '') : null;
  },
};
let _cache = { at: 0, labels: null, ok: false };
function resetCache() { _cache = { at: 0, labels: null, ok: false }; }

/** The choices for this board right now: an array (maybe empty), or null when they cannot be read. Read only while on. */
async function liveLabels({ now = Date.now() } = {}) {
  if (!enabled()) return null;
  const age = now - _cache.at;
  if (_cache.at && ((_cache.ok && age < LABELS_TTL_MS) || (!_cache.ok && age < LABELS_FAIL_TTL_MS))) return _cache.labels;
  let labels = null;
  try { labels = allowedLabels(labelsFromSettings(await io.readSettings())); }
  catch (err) { console.warn(`[StatusEdit] booking status labels read failed: ${err.message}`); labels = null; }
  _cache = { at: now, labels, ok: !!labels };
  return labels;
}

/** The posted value → { bookingStatus?, consultationHeld? } (shape only; the real checks are in plan). PURE. */
function readValue(value) {
  let o = value;
  if (typeof value === 'string') { try { o = JSON.parse(value); } catch (_) { return { ok: false, error: 'Nothing to save.' }; } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, error: 'Nothing to save.' };
  const n = {};
  for (const k of ['bookingStatus', 'consultationHeld']) {
    if (o[k] == null) continue;
    if (typeof o[k] !== 'string') return { ok: false, error: 'Nothing to save.' };
    n[k] = o[k].trim();
  }
  return { ok: true, normalized: n };
}

/** A real calendar day written YYYY-MM-DD. PURE. */
function isRealDay(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/**
 * What to write, or a refusal (thrown, badRequest) — nothing is written before this passes. PURE.
 * An empty Booking status on the board reads as "Not Yet" everywhere in the app, so choosing "Not Yet" for it is no change.
 * @returns {{ fields: object, changes: Array<{ field: string, label: string, from: string, to: string }> }}
 */
function plan({ lead, n, labels }) {
  if (!Array.isArray(labels)) { const e = new Error(NO_LABELS_MSG); e.status = 503; throw e; }
  const fields = {}, changes = [];
  if (n.bookingStatus != null && n.bookingStatus !== '') {
    if (!ALLOWED.includes(n.bookingStatus) || !labels.includes(n.bookingStatus)) {
      throw bad(labels.length ? `Choose a booking status from the list (${labels.join(', ')}).` : 'There is no booking status that can be chosen here.');
    }
    const raw = s(lead.bookingStatus), from = raw || 'Not Yet';
    if (n.bookingStatus !== from) { fields.bookingStatus = n.bookingStatus; changes.push({ field: 'bookingStatus', label: 'Booking status', from: raw || 'Not Yet', to: n.bookingStatus }); }
  }
  if (n.consultationHeld != null) {
    if (n.consultationHeld === '') throw bad('The consultation date can be changed but not cleared.');
    if (!isRealDay(n.consultationHeld)) throw bad('Enter the consultation date as a real day (YYYY-MM-DD).');
    const from = s(lead.consultationHeld);
    if (n.consultationHeld !== from) { fields.consultationHeld = n.consultationHeld; changes.push({ field: 'consultationHeld', label: 'Consultation held', from: from || 'not set', to: n.consultationHeld }); }
  }
  if (!changes.length) throw bad('No change.');
  return { fields, changes };
}

/** The new date's day differs from the booked time's day (bookedSlot 'YYYY-MM-DD HH:MM'). PURE. */
function differsFromSlot(lead, day) {
  const slotDay = s(lead && lead.bookedSlot).split(' ')[0];
  return !!(slotDay && day && slotDay !== day);
}

/**
 * Save an edit. Runs inside the caller's per-lead lock, from a FRESH read.
 * deps: { leadService, postPortalNote, escHtmlNote, invalidateLeadsQueue, consultAgreementService }
 */
async function apply({ leadId, n, who, actor, deps }) {
  const { leadService, postPortalNote, escHtmlNote, invalidateLeadsQueue, consultAgreementService } = deps;
  const lead = await leadService.getLead(leadId);
  if (!lead) { const e = new Error('Consultation not found'); e.notFound = true; throw e; }
  const verified = !!(actor && actor.verified);
  const name = verified ? s(actor.name).slice(0, 60) : s(who).slice(0, 60);
  if (!name) throw bad('Enter your name — it is recorded with the change.');
  const signed = verified ? '' : ' (name as typed)';
  const labels = await liveLabels();
  const p = plan({ lead, n, labels });   // every refusal happens here, before the one write

  await leadService.updateLead(leadId, p.fields);
  try { consultAgreementService.evictCache(leadId); } catch (_) { /* best-effort */ }
  try { invalidateLeadsQueue(); } catch (_) { /* best-effort */ }

  const parts = p.changes.map((c) => `${c.label} "${escHtmlNote(c.from)}" → "${escHtmlNote(c.to)}"`);
  await postPortalNote(leadId, `✎ Case status edited by ${escHtmlNote(name)}${signed}: ${parts.join('; ')}. ${SQUARE_LINE}`);

  const slotLine = (p.fields.consultationHeld && differsFromSlot(lead, p.fields.consultationHeld))
    ? ' The Consultations list, reminders and calendar still use the booked time — move the booked time as well if the consultation moved.' : '';
  return { ok: true, message: `✓ Case status saved. ${SQUARE_LINE}${slotLine}` };
}

module.exports = {
  ALLOWED, NO_LABELS_MSG,
  enabled, labelsFromSettings, allowedLabels, liveLabels, readValue, isRealDay, plan, differsFromSlot, apply,
  _io: io, _resetCache: resetCache,
};
