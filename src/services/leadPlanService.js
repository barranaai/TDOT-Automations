'use strict';

/**
 * The Lead plan saves (Round 2, 2026-12-08) — the lead page's Lead plan box.
 *
 * Reached ONLY through POST /api/consultation/:leadId/action → applyAction, which calls handle() before it
 * reads anything. The rules are services/leadPlanRules (pure); this file does the order of things:
 *
 *   1. the switch      — LEAD_QUALIFY off, or the column not made yet → 503 "The lead plan is not switched on yet."
 *   2. who             — signed in with Monday (the shared team key is not enough) → else 401 + the sign-in link
 *   3. the shape       — readValue (pure; validateAction calls the same) → else 400
 *   4. the lead's lock — withLeadLockOrSkip (20 s), never the record lock (that one queues behind package sends)
 *   5. inside the lock — ONE fresh read, then: the cell could not be read → refused (never taken as empty);
 *                        the lead is not open → refused; the page's rev is old → refused; the rules; the merge;
 *                        ONE write (the cell, plus the Lead Owner only when it changed), confirmed from the
 *                        write's own answer; the Leads list marked stale
 *   6. after the lock  — the review clear posts ONE note (a plain save posts none)
 *
 * Monday load: a save is 2 calls (the read + the write) and 1 automation action (+1 when the owner changed).
 * Opening the lead page costs nothing extra: planBlock works from the lead getLeadDetail already read.
 *
 * The lock is in-process (leadMutex): ONE Render instance is assumed (not verified).
 *
 * Close / Reopen (B-close, 2026-12-09): answered only while closing is on (leadPlanGate.closeOn — LEAD_QUALIFY=on,
 * LEAD_CLOSE, the column, and CLOSE_BUILT); otherwise 503 like the switch off. The same read → check → ONE write
 * ({leadPlan} only — never the owner, the Conversion Status or the Outcome, never an email) → markStale path, and ONE
 * note after the lock. An open deadline review does not block a close (PB-Q2 = A): the note records it.
 */

const rules = require('./leadPlanRules');
const gate = require('./leadPlanGate');
const features = require('../../config/features');
const { staffRoster, rosterNameFor } = require('../../config/portalStaff');
const { torontoWallClock, torontoTime, torontoDay } = require('../utils/torontoTime');

const LOCK_WAIT_MS = 20000;
const NOT_ON = 'The lead plan is not switched on yet.';
const SIGN_IN = 'Sign in with Monday to save the lead plan.';
const LOGIN_URL = '/q/auth/monday';
const BUSY = 'Someone is saving this lead — try again in a moment.';
const UNREAD = "This lead's plan could not be read. Nothing was changed.";
const NOT_OPEN = 'This lead is not open (booked, retainer, case, or Not Wanted). Nothing was changed.';
const RELOAD = 'Reload the page and try again.';
const REASONS_CHANGED = 'The reasons to review changed just now. Nothing was saved.';
const OWNER_CHANGED = 'The owner was changed by someone else just now. Nothing was saved.';
const RETAINED = 'A retainer is under way for this lead, so it cannot be closed here. Nothing was changed.';
const NOT_CLOSED = 'This lead is not closed. Reload the page.';
/** A closed lead (closure in force): "This lead was closed by X on <Toronto day>. Reopen it first. Nothing was changed." */
const closedWords = (c) => {
  const day = dayWords(c && c.at);
  return `This lead was closed${s(c && c.by) ? ` by ${s(c.by)}` : ''}${day ? ` on ${day}` : ''}. Reopen it first. Nothing was changed.`;
};
// Typed "Other" text that looks like an app marker (an invite, a reminder, a webinar note) is left out of the note:
// INVITE_RE has no anchor, so such text could move a lead's tab (spec v3 §0.21).
const MARKER_LIKE = [/Booking invite emailed|Booking invite email WAS DELIVERED/i, /Booking reminder\s*\d/i, /Webinar email sent to/i];
const OTHER_HIDDEN = 'Other (the reason is in the Lead plan)';

/** The side effects behind one seam (tests replace them). Monday is reached only through these. */
const io = {
  getLead: (id) => require('./leadService').getLead(id),
  updateLead: (id, fields, opts) => require('./leadService').updateLead(id, fields, opts),
  lock: (id, waitMs, fn) => require('./leadMutex').withLeadLockOrSkip(id, waitMs, fn),
  postNote: (id, text) => require('./consultantPortalService').postPortalNote(id, text),
  markStale: () => require('./consultantPortalService').markLeadsQueueStale(),
  /** The shared Lead Board copy AS IT IS — never a read started, never a wait (the "Possible match" link). */
  copy: () => require('./leadSnapshot').copyForJobs(),
  now: () => Date.now(),
};

const s = (v) => String(v == null ? '' : v).trim();
const esc = (v) => String(v == null ? '' : v).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

function fail(props, message) { const e = new Error(message); Object.assign(e, props); return e; }
/** The ONLY way to a 409: the route maps err.conflict (with code / clash), never err.status = 409. */
function conflict(code, message, extra) { return fail({ conflict: true, code, ...(extra || {}) }, message); }
const badRequest = (message, field) => fail({ badRequest: true, ...(field ? { field } : {}) }, message);

// ── The shape (pure) ─────────────────────────────────────────────────────────

/**
 * Read what the page sent. PURE — validateAction calls this too.
 *   leadPlanSave:        { rev, urgency?, readiness?, next?, due?, person?, ownerWas? }
 *   leadPlanClearReview: { rev, to: 'urgent' | 'standard', sig }   sig = the reasons the person was shown
 *   leadClose:           { rev, reason: 'not-viable' | 'resolved' | 'other', text }   text only for Other (3–200 characters)
 *   leadReopen:          { rev }
 * ownerWas = the owner the box was filled from (sent with person): someone else's owner change is refused, not undone.
 * A JSON string or an object. A part left out (or '') for urgency / readiness / next is "not in this save" —
 * a save never un-chooses them. due '' clears the date; person '' clears the person.
 * @returns {{ok:true, normalized:object}|{ok:false, error:string}}
 */
function readValue(action, value) {
  let o = value;
  if (typeof o === 'string') {
    if (!o.trim().startsWith('{')) return { ok: false, error: RELOAD };
    try { o = JSON.parse(o); } catch (_) { return { ok: false, error: RELOAD }; }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, error: RELOAD };
  if (!Number.isInteger(o.rev) || o.rev < 0) return { ok: false, error: RELOAD };
  if (action === 'leadClose') {
    const c = rules.validateClose({ reason: o.reason, text: o.text });
    if (!c.ok) return { ok: false, error: c.error };
    return { ok: true, normalized: { rev: o.rev, reason: c.reason, text: c.text } };
  }
  if (action === 'leadReopen') return { ok: true, normalized: { rev: o.rev } };
  if (action === 'leadPlanClearReview') {
    if (o.to !== 'urgent' && o.to !== 'standard') return { ok: false, error: 'Choose Urgent or Standard.' };
    if (typeof o.sig !== 'string') return { ok: false, error: RELOAD };
    return { ok: true, normalized: { rev: o.rev, to: o.to, sig: o.sig } };
  }
  if (action !== 'leadPlanSave') return { ok: false, error: 'Unknown action.' };
  const change = {};
  for (const k of ['urgency', 'readiness', 'next', 'due', 'person']) {
    if (o[k] === undefined || o[k] === null) continue;
    if (typeof o[k] !== 'string') return { ok: false, error: RELOAD };
    const v = o[k].trim();
    if (v === '' && (k === 'urgency' || k === 'readiness' || k === 'next')) continue;
    change[k] = v;
  }
  if (o.ownerWas !== undefined && o.ownerWas !== null && typeof o.ownerWas !== 'string') return { ok: false, error: RELOAD };
  const ownerWas = typeof o.ownerWas === 'string' ? { ownerWas: o.ownerWas.trim() } : {};
  return { ok: true, normalized: { rev: o.rev, change, ...ownerWas } };
}

// ── What the lead page shows ─────────────────────────────────────────────────

/** The consultant the lead routes to (the same routing getLeadDetail shows as routedConsultant). */
function routedNameFor(lead) {
  try {
    const routing = require('../../config/consultantRouting');
    const r = routing.routeConsultant(lead);
    return (routing.CONSULTANTS[r.key] && routing.CONSULTANTS[r.key].name) || '';
  } catch (_) { return ''; }
}

/** The newest stamp in the plan: { by, at } (at = the raw instant), or null. */
function lastStamp(plan) {
  let best = null;
  for (const k of ['f', 'u', 'r', 'n', 'h', 'c', 'ro', 'q']) {
    const p = plan && plan[k];
    if (p && p.at && (!best || String(p.at) > String(best.at))) best = { by: s(p.by), at: s(p.at) };
  }
  return best;
}

/** "4 Dec 2026" — the Toronto day of an instant; '' when it is not a time. */
function dayWords(iso) {
  const ms = Date.parse(s(iso));
  if (Number.isNaN(ms)) return '';
  const t = torontoTime(ms);
  const i = t.indexOf(', ');
  return i < 0 ? '' : t.slice(0, i);
}

/** "at 3:02 pm" today, "on 4 Dec 2026 at 3:02 pm" another day — Toronto. '' when it is not a time. */
function whenWords(iso, nowMs) {
  const ms = Date.parse(s(iso));
  if (Number.isNaN(ms)) return '';
  const t = torontoTime(ms);   // "4 Dec 2026, 3:02 pm"
  const i = t.indexOf(', ');
  if (i < 0) return '';
  return torontoDay(new Date(ms).toISOString()) === rules.torontoToday(nowMs) ? `at ${t.slice(i + 2)}` : `on ${t.slice(0, i)} at ${t.slice(i + 2)}`;
}

/**
 * A previous client's old file, from what the app ALREADY holds — never a Monday call (owner answer NQ1 = A,
 * "intelligently", 2026-12-08):
 *   - the lead names the earlier case it carries from (previousCaseRef, staff-confirmed) → "Open their old file"
 *   - else another Lead Board row in the shared copy with the same email or phone that became a client
 *     (a case, Retained, or a signed retainer) → "Possible match" — never called certain (spouses share a
 *     phone or an email)
 *   - else nothing: the page shows the look-up words alone.
 * The Client Account id is never used here (never shown on a page).
 * @returns {{oldFileHref?:string, matchHref?:string}}
 */
function knownLinks(lead) {
  const l = lead || {};
  if (rules.clientKind(l) !== 'previous') return {};
  const ref = s(l.previousCaseRef);
  if (ref) return { oldFileHref: `/admin/case/${encodeURIComponent(ref)}` };
  const id = possibleMatchId(l);
  return id ? { matchHref: `/admin/lead/${encodeURIComponent(id)}` } : {};
}

const phoneKey = (v) => { const d = String(v == null ? '' : v).replace(/\D/g, ''); const k = d.length > 10 ? d.slice(-10) : d; return k.length >= 7 ? k : ''; };
const emailKey = (v) => { const e = s(v).toLowerCase(); return /^[^@\s]+@[^@\s]+$/.test(e) ? e : ''; };

/** Another row in the shared copy (as it is — no read) with the same email or phone, that became a client. Newest first. */
function possibleMatchId(lead) {
  const em = emailKey(lead.email), ph = phoneKey(lead.phone);
  if (!em && !ph) return '';
  let snap = null;
  try { snap = io.copy(); } catch (_) { snap = null; }
  if (!snap || !Array.isArray(snap.leads)) return '';
  const { CONTACT } = require('./leadSnapshot');
  const hits = snap.leads.filter((r) => {
    if (!r || String(r.id) === String(lead.id)) return false;
    const wasClient = !!s(r.clientMasterItemId) || /retained/i.test(s(r.conversionStatus)) || !!s(r.retainerSigned);
    if (!wasClient) return false;
    const c = r[CONTACT] || {};
    return (em && emailKey(c.email) === em) || (ph && phoneKey(c.phone) === ph);
  });
  hits.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.id) - Number(a.id));
  return hits.length ? String(hits[0].id) : '';
}

const URG_KEYS = ['urgent', 'standard', 'review', ''];
const RDY_KEYS = ['ready', 'future', 'info', ''];

/**
 * The Lead plan box's data — the SAME block on the lead page (getLeadDetail) and in every save answer, so the
 * page redraws from the answer without reloading. Shown dates are Toronto.
 * @param {object} lead     the lead as read (getLead)
 * @param {{ok:boolean, plan?:object}} parsed  leadPlanRules.parse(lead.leadPlan)
 * @param {{routedName?:string, now?:number}} [opts]
 */
function planBlock(lead, parsed, opts) {
  const o = opts || {};
  const nowMs = o.now != null ? Number(o.now) : io.now();
  const today = rules.torontoToday(nowMs);
  const closeOn = gate.closeOn();
  // The Leads list by category is on (LEAD_QUALIFY=on): the lane of a lead saved as Urgent with no readiness is then
  // Urgent + unclear, here as on the list (answer A1 = B, 2026-12-10 — leadPlanRules.lane). Panel: false, as before.
  const listOn = gate.partB();
  const roster = staffRoster();
  const routed = o.routedName !== undefined ? s(o.routedName) : routedNameFor(lead);
  const risk = rules.riskSignals(lead, today);
  // Close is offered only while closing is switched on (B-close).
  const nextFor = (u, r) => rules.allowedNext(u, r).filter((k) => closeOn || k !== 'close');
  const allowedNextByCombo = {}, prefillNextByCombo = {};
  for (const u of URG_KEYS) for (const r of RDY_KEYS) {
    allowedNextByCombo[`${u}|${r}`] = nextFor(u, r);
    prefillNextByCombo[`${u}|${r}`] = rules.prefillNext(u, r);
  }
  const base = {
    mode: features.leadQualifyMode(),
    closeEnabled: closeOn,
    roster,
    leadOwner: s(lead && lead.leadOwner),
    allowedNextByCombo,
    prefillNextByCombo,
  };
  if (!parsed || !parsed.ok) {
    // "Could not read" is NEVER "not classified": the box is read-only and every save is refused.
    return {
      ...base, rev: null, state: 'unread', plan: null, effectiveUrgency: null,
      review: { open: risk.codes.length > 0, why: risk.why, sig: risk.codes.join('|'), clearedBy: '', clearedAt: '' },
      prefill: { urgency: null, next: null },
      lane: '', duty: rules.duty(lead, null, today, closeOn, listOn), suggested: null, lastSaved: null,
    };
  }
  const plan = parsed.plan;
  const known = knownLinks(lead);
  // "Who does it" follows the choices in the box before Save: the suggestion for every urgency | readiness | next step
  // the page can show, worked out here with the same rule (shown only; nothing is saved by it). Listed once each,
  // by number; a choice with no suggestion is left out.
  const suggestions = [], suggestedByChoice = {};
  for (const u of URG_KEYS) for (const r of RDY_KEYS) for (const n of ['', ...Object.keys(rules.NEXT)]) {
    const p = { ...plan, ...(u ? { u: { val: u } } : {}), ...(r ? { r: { val: r } } : {}), ...(n ? { n: { val: n } } : {}) };
    if (!u) delete p.u; if (!r) delete p.r; if (!n) delete p.n;
    const sg = rules.suggestPerson(lead, p, routed, { roster, known });
    if (!sg || sg.kind === 'none') continue;
    const key = JSON.stringify(sg);
    let i = suggestions.findIndex((x) => JSON.stringify(x) === key);
    if (i < 0) { suggestions.push(sg); i = suggestions.length - 1; }
    suggestedByChoice[`${u}|${r}|${n}`] = i;
  }
  const eff = rules.effectiveUrgency(lead, plan);
  const pu = rules.prefillUrgency(lead, plan);
  const rdy = (plan.r && plan.r.val) || '';
  const h = plan.h || null;
  const last = lastStamp(plan);
  const duty = rules.duty(lead, plan, today, closeOn, listOn);
  // B-close: the closure on record (sent under panel too, so the box can draw it read-only — spec v3 §5.3), the last
  // reopen, and NQ2's Follow-Up line (only while closing is on). Each key only when there is something to send, so a
  // plan with no closure answers exactly as before.
  const extra = {};
  if (plan.c) {
    const ci = rules.closedInfo(plan);
    extra.closure = { reason: ci.reason, words: ci.words, text: ci.text, by: ci.by, at: torontoWallClock(ci.at), inForce: duty.closed };
  }
  if (plan.ro) extra.reopened = { by: s(plan.ro.by), at: torontoWallClock(plan.ro.at) };
  if (closeOn) extra.followUpStays = rules.followUpStays(lead);
  return {
    ...base,
    rev: plan.rev,
    state: 'ok',
    plan,
    effectiveUrgency: eff,
    review: {
      open: rules.reviewOpen(lead, plan),
      why: risk.why,
      // the reasons shown, as a fingerprint: "I have reviewed it" sends it back, so a reason added after the page
      // loaded is never marked reviewed unseen (a lead's own columns do not move the plan's rev)
      sig: rules.riskSig(lead),
      clearedBy: h ? s(h.by) : '',
      clearedAt: h ? torontoWallClock(h.at) : '',
    },
    // Suggestions (a grey "suggested" tag on the page; nothing is saved until Save) — only where nothing is saved yet.
    prefill: {
      urgency: plan.u ? null : pu,
      next: plan.n ? null : (rdy ? rules.prefillNext(eff || pu || '', rdy) : null),
    },
    lane: duty.lane,
    duty,
    suggested: rules.suggestPerson(lead, plan, routed, { roster, known }),
    suggestions,
    suggestedByChoice,
    lastSaved: last ? { by: last.by, at: torontoWallClock(last.at) } : null,
    ...extra,
  };
}

// ── The save ─────────────────────────────────────────────────────────────────

/** Did the save change any part of the plan? (the person is checked apart: it is the Lead Owner column) */
function planChanges(plan, change) {
  const cur = (k, f) => (plan[k] && plan[k][f]) || '';
  return (change.urgency !== undefined && change.urgency !== cur('u', 'val'))
    || (change.readiness !== undefined && change.readiness !== cur('r', 'val'))
    || (change.next !== undefined && change.next !== cur('n', 'val'))
    || (change.due !== undefined && change.due !== cur('n', 'due'));
}

/**
 * One Lead plan action. Throws with .status 503 / 401, .badRequest, .notFound, .conflict (+ .code, .clash),
 * or .unconfirmed (from the write) — the action route maps each.
 * @param {{leadId:string, action:string, value:*, actor:?{name:string,email:string,verified:boolean}, now?:Date}} a
 * @returns {Promise<{ok:true, message:string, leadPlan:object, leadOwner:string, noted:boolean}>}
 */
async function handle({ leadId, action, value, actor } = {}) {
  // 1. The switch (and the column). Close / Reopen need closing switched on (B-close); the rest need the box (Part A).
  const closing = action === 'leadClose' || action === 'leadReopen';
  if (closing ? !gate.closeOn() : !gate.partA()) throw fail({ status: 503 }, NOT_ON);
  // 2. Who: a Monday sign-in. The shared team key alone does not say who did it.
  if (!actor || !actor.verified) throw fail({ status: 401, loginUrl: LOGIN_URL }, SIGN_IN);
  // 3. The shape.
  const v = readValue(action, value);
  if (!v.ok) throw badRequest(v.error);
  const id = s(leadId);
  const by = rosterNameFor(actor.name) || s(actor.name);   // a name not on the roster is stored as Monday gives it

  // 4–5. Under the lead's lock: read, check, write — nothing else.
  const r = await io.lock(id, LOCK_WAIT_MS, async () => {
    const lead = await io.getLead(id);
    if (!lead) throw fail({ notFound: true }, 'Lead not found');
    const parsed = rules.parse(lead.leadPlan);
    if (!parsed.ok) throw conflict('unread', UNREAD);
    const plan = parsed.plan;
    const closeOn = gate.closeOn();
    const stale = () => {
      const last = lastStamp(plan) || { by: '', at: '' };
      const when = whenWords(last.at, io.now());
      return conflict('stale', `Changed${last.by ? ` by ${last.by}` : ''}${when ? ` ${when}` : ''} — reload to see it. Nothing was saved.`,
        { clash: { by: last.by, at: torontoWallClock(last.at) } });
    };
    // A closed lead (the closure in force): only Reopen. A page that is behind reloads and shows the closure.
    if (action !== 'leadReopen' && rules.closedInForce(lead, plan, closeOn)) {
      if (v.normalized.rev !== plan.rev) throw stale();
      throw conflict('not-open', closedWords(plan.c));
    }
    if (action === 'leadReopen') {
      if (!rules.isClosed(plan, closeOn)) {
        if (v.normalized.rev !== plan.rev) throw stale();
        throw badRequest(NOT_CLOSED);
      }
      // A closure on record but not in force (booked, signed or Not Wanted since): it cannot be reopened.
      if (!rules.canReopen(lead, plan, closeOn)) throw conflict('not-open', NOT_OPEN);
    } else {
      // A lead booked (or signed, or Not Wanted) after the page loaded is refused here.
      if (!rules.isOpen(lead, plan, closeOn)) throw conflict('not-open', NOT_OPEN);
      if (action === 'leadClose' && !rules.canClose(lead, plan, closeOn)) throw conflict('not-open', RETAINED);
    }
    if (v.normalized.rev !== plan.rev) throw stale();
    const nowMs = io.now();
    const at = new Date(nowMs).toISOString();
    const today = rules.torontoToday(nowMs);
    const ownerBefore = s(lead.leadOwner);
    let merged, ownerAfter = ownerBefore, message, note = '';

    if (action === 'leadClose') {
      const { reason, text } = v.normalized;
      const reviewWasOpen = rules.reviewOpen(lead, plan);
      merged = rules.mergeClose(plan, reason, text, by, at);
      message = 'Lead closed.';
      const typed = reason === 'other' && !MARKER_LIKE.some((re) => re.test(text)) ? `Other: ${esc(text)}` : (reason === 'other' ? OTHER_HIDDEN : esc(rules.REASONS[reason]));
      note = `Lead plan: closed by ${esc(by)} — ${typed}.`;
      // PB-Q2 = A: a lead may be closed with a deadline warning open; the note records it.
      if (reviewWasOpen) note += ` A deadline warning was open: ${esc(rules.riskSignals(lead, today).why.join('; '))}.`;
    } else if (action === 'leadReopen') {
      const ci = rules.closedInfo(plan) || {};
      merged = rules.mergeReopen(plan, by, at);
      message = 'Lead reopened. Choose a next step and a date.';
      const day = dayWords(ci.at);
      note = `Lead plan: reopened by ${esc(by)} (closed${ci.by ? ` by ${esc(ci.by)}` : ''}${day ? ` on ${esc(day)}` : ''}: ${esc(ci.words)}).`;
    } else if (action === 'leadPlanClearReview') {
      if (rules.riskSig(lead) !== v.normalized.sig) throw conflict('stale', REASONS_CHANGED);
      if (!rules.reviewOpen(lead, plan)) throw badRequest('There is no review to clear on this lead now. Reload the page.');
      merged = rules.mergeClearReview(plan, lead, v.normalized.to, by, at);   // h AND u, in the one write
      message = `Review done. Urgency set to ${rules.URGENCY[v.normalized.to]}.`;
      note = `Lead plan: review done by ${esc(by)} (${esc(rules.riskSignals(lead, today).why.join('; '))}). Urgency set to ${esc(rules.URGENCY[v.normalized.to])}.`;
    } else {
      const change = { ...v.normalized.change };
      // The person sent unchanged is not a change (and an owner not on the roster may stay as they are).
      if (change.person !== undefined && change.person === ownerBefore) delete change.person;
      // The owner changed since the box was filled (in Monday, or on the consultation page): refused, never undone.
      if (change.person !== undefined && v.normalized.ownerWas !== undefined && v.normalized.ownerWas !== ownerBefore) {
        throw conflict('stale', OWNER_CHANGED);
      }
      const ok = rules.validateChange(plan, change, lead, staffRoster(), today);
      if (!ok.ok) throw badRequest(ok.error, ok.field);
      const ownerChanged = change.person !== undefined;
      const planChange = { ...change };
      delete planChange.person;   // the person is NOT in the cell — it is the Lead Owner column (FQ4 = A)
      if (!ownerChanged && !planChanges(plan, planChange)) return { lead, plan, wrote: false, message: 'No change.' };
      merged = rules.mergeChange(plan, planChange, by, at);
      if (ownerChanged) ownerAfter = change.person;
      message = 'Lead plan saved.';
    }

    const text = rules.serialize(merged);
    if (text.length > rules.MAX_CELL_CHARS) throw badRequest('The lead plan is too long to save. Nothing was saved.');
    const fields = { leadPlan: text };
    if (ownerAfter !== ownerBefore) fields.leadOwner = ownerAfter;   // each changed column costs one automation action
    try {
      await io.updateLead(id, fields, {
        readBack: ['leadPlan'], snapshot: 'patch',
        clearKeys: (ownerAfter !== ownerBefore && !ownerAfter) ? ['leadOwner'] : [],
      });
    } catch (err) {
      if (err && err.unconfirmed) io.markStale();   // it may have saved: the list must not keep the old copy
      throw err;
    }
    io.markStale();
    return { lead: { ...lead, leadPlan: text, leadOwner: ownerAfter }, plan: merged, wrote: true, message, note };
  });
  if (r && r.busy) throw conflict('busy', BUSY);

  // 6. After the lock: the review clear, Close and Reopen post ONE note (a failed note is logged; the save stands).
  // Plain saves post none.
  let noted = false;
  if (r.wrote && r.note) noted = (await io.postNote(id, r.note)) === true;
  const out = {
    ok: true,
    message: r.message,
    leadPlan: planBlock(r.lead, { ok: true, plan: r.plan }),
    leadOwner: s(r.lead.leadOwner),
    noted,
  };
  // While closing is on, the answer says whether the lead has moved on (closed counts — PB-Q1 = A), so the page swaps
  // the owner area without a reload. Closing off: the answer is exactly as before.
  const closeNow = gate.closeOn();
  if (closeNow) out.leadMovedOn = !rules.isOpen(r.lead, r.plan, closeNow);
  return out;
}

module.exports = {
  handle, readValue, planBlock, knownLinks, routedNameFor, whenWords, lastStamp, io,
  LOCK_WAIT_MS, NOT_ON, SIGN_IN, LOGIN_URL, BUSY, UNREAD, NOT_OPEN, REASONS_CHANGED, OWNER_CHANGED,
  RETAINED, NOT_CLOSED, OTHER_HIDDEN, closedWords, dayWords,
};
