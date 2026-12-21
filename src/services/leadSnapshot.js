'use strict';

/**
 * leadSnapshot — ONE shared, cached copy of the Lead Board for the list pages.
 *
 * Before (2026-10-15 review of Gauri point 4): the Leads page, the direct-retainer
 * section and the KPIs each paged the WHOLE board on their own (685 rows × 110
 * columns, 100 per page, ~28 s cold), and the booking page's taken-times check
 * read it again. Now every list reads this snapshot: the columns the lists use
 * (SNAPSHOT_KEYS), 500 rows per page, one in-flight read shared by all callers,
 * served while a refresh runs in the background (stale-while-revalidate), kept
 * warm by the scheduler.
 *
 * What it is NOT: a source for writes or for per-lead decisions. Anything that
 * writes to a lead, pays, signs, holds a time or reconciles reads Monday fresh
 * (leadService.getLead / listAllLeads) — a list may be a few minutes behind.
 *
 * Freshness: a copy younger than TTL_MS is served as is; older, it is served AND
 * refreshed in the background. invalidate() — every lead write goes through
 * leadService.updateLead / createLead, which call it — makes the next read wait
 * for data read AFTER the write: an invalidation is stamped with a generation,
 * and a read that began before it never satisfies it (review 2026-10-15: a
 * deleted lead was served alive by the page's own reload while a background
 * refresh that began before the delete was in flight).
 *
 * Switch MONDAY_TRIM_LEADS_WARM = off | on (anything else, or unset, is off; read at every call;
 * ops-admin plan v2, Faran 2026-12-11 "go with A"). on — a read made INSIDE a scheduler job
 * (runInBackground) is a job read, not a view: it does not keep warm() re-reading every 3 minutes,
 * and it is handed data at least as fresh as before — the copy when it is at most TTL_MS old and
 * behind no own write (behind a job's write only: at once, re-read behind it, as today), otherwise it
 * WAITS for a read (joining one in flight); a failed read hands the
 * copy as it is, flagged stale, exactly as a view gets it. A person's request (a page, the booking
 * page, a search, an admin "run now") is a view exactly as before. off — exactly as before.
 */

const leadService = require('./leadService');
const mondayApi   = require('./mondayApi');
const { leadBoardId } = require('../../config/monday');
const COLS = require('../data/newLeadsBoard.json').columns;
const { AsyncLocalStorage } = require('async_hooks');

const TTL_MS      = 3 * 60 * 1000;    // served as is below this age
const HARD_MAX_MS = 20 * 60 * 1000;   // older than this: wait for a refresh (the copy is too old to show)
const PAGE        = 500;              // Monday's items_page maximum
const MAX_PAGES   = 40;               // 20,000 leads — far beyond plausible
const JOIN_MS     = 30 * 1000;        // the Refresh button joins a read that began less than this ago (decision 7, 2026-11-09)
const IDLE_MS     = 15 * 60 * 1000;   // warm() keeps re-reading only while the lists were looked at this recently

/** The lead fields the list pages, the KPIs and the booking-page slot check read. */
const SNAPSHOT_KEYS = [
  'fullName', 'sourceChannel', 'caseTypeInterest', 'tier', 'priority',
  'bookingStatus', 'slotHeldUntil', 'bookedSlot', 'squareConsultTxnId', 'squareBookingId',
  'preConsultSubmitted', 'consultationHeld', 'zoomMeetingId', 'meetingLink', 'meetingType',
  'outcome', 'followUpDate', 'consultAgreementSent', 'consultAgreementSigned', 'consultOption',
  'retainerSent', 'retainerSigned', 'retainerPaid', 'retainerFee', 'clientMasterItemId', 'conversionStatus', 'consultPayment', 'originalChannel',
  'confirmedCaseType', 'serviceRequired', 'whatDoYouWant', 'deadlineDate', 'removalOrder', 'enforcementLetter',
  'relationshipWithTdot', 'existingFileType', 'assignedConsultant', 'leadOwner', 'bookingInvite', 'inviteSentAt',
  'referredBy',   // the Leads list's "Referred By" column (2026-11-04)
  'email',        // ONLY to know whether there is one: kept as hasEmail, the address itself is dropped (2026-11-04)
  'phone',        // with the email: ONLY for the server-side search (leadSearch.js) — never on a lead the lists send (2026-11-09)
  'directClient', // "Yes" = a direct retainer client (the Leads / Retainers split, the KPIs; 2026-11-04)
  'caseDeleted',  // the case was deleted and this record kept (2026-11-05) — the Retainers rows say "Case deleted"
  'recordingLink', 'preConsultPdf',   // the Client Master consultation copy's hourly refresh compares against these (point 8)
  'bookedBy',     // who booked it — the "direct" pill's tooltip (step 2, 2026-11-09)
  // The Direct Consultation marker (step 2): the "direct" pill; the Leads list hides these rows. Only once its
  // column is made — while the id is empty the consultOption marker (above) is what the lists read.
  ...(COLS.directConsult ? ['directConsult'] : []),
  // The Lead plan (Round 2): only once its column is made — while the id is empty the copy is exactly as before.
  // currentStatus and statusExpiry are two of the 7 basics the plan lists as missing. NOT crsScore.
  ...(COLS.leadPlan ? ['leadPlan', 'currentStatus', 'statusExpiry'] : []),
];
const SNAPSHOT_IDS = SNAPSHOT_KEYS.map((k) => COLS[k]).filter(Boolean);
/**
 * Read with the snapshot but NEVER kept on a lead as they are (2026-11-10, the Client Master
 * "Waiting for" label): the countersign record carries a live signing link and the payments record
 * carries bank references and staff names. fetchLeads reduces them to the few facts the case gate
 * needs (GATE, below) and deletes the raw values.
 */
const SERVER_ONLY_KEYS = ['retainerCountersign', 'milestonePayments'];
const FETCH_IDS = [...new Set([...SNAPSHOT_IDS, ...SERVER_ONLY_KEYS.map((k) => COLS[k]).filter(Boolean)])];

/** Where a snapshot lead keeps its phone + email (server only — see fetchLeads). */
const CONTACT = Symbol('leadContact');
/** Where a snapshot lead keeps its Country / In Canada now (the new Leads page only, LEADS_NEW_LOOK). */
const PLACE = Symbol('leadPlace');
/**
 * Where a snapshot lead keeps the new Leads page side panel's facts (LEADS_NEW_LOOK, exact-demo step 1, server only like
 * CONTACT): { preferredContact, consentsAt, aiTierOpinion, aiDisagrees, priorityReasons }. Only filled while those
 * columns are read (leadsNewLook.extraFactColumns) — off, the copy and the query are exactly as before.
 */
const FACTS = Symbol('leadFacts');
/**
 * Where a snapshot lead keeps the case-gate facts (server only, like CONTACT):
 * { clientSignedVia, hasEnvelope, signedAt, m1Partial } — m1Partial: true / false, or null when the
 * payments record could not be read (no claim is made from it).
 */
const GATE = Symbol('leadGate');
/** Where a snapshot lead keeps the pay-with-agreement facts (server only): { m1Requested, clientEnvelopePending }. */
const PAY = Symbol('leadPay');

/** PURE. The gate facts out of the two raw column values — nothing else of them is kept. */
function gateFactsOf(lead) {
  let rc = {};
  try { const v = JSON.parse(String((lead && lead.retainerCountersign) || '')); if (v && typeof v === 'object' && !Array.isArray(v)) rc = v; } catch (_) { /* empty or unreadable: no countersign chain known */ }
  let m1Partial = false;
  const raw = String((lead && lead.milestonePayments) || '').trim();
  if (raw) {
    try {
      const pay = JSON.parse(raw);
      if (pay && typeof pay === 'object' && !Array.isArray(pay)) m1Partial = !!(pay['0'] && pay['0'].status === 'partial');
      else m1Partial = null;
    } catch (_) { m1Partial = null; }
  }
  return {
    clientSignedVia: rc.clientSignedVia === 'documenso' ? 'documenso' : '',
    hasEnvelope: !!String(rc.envelopeId || '').trim(),
    signedAt: String(rc.signedAt || '').trim() ? '1' : '',   // whether, not when
    m1Partial,
  };
}
/** The search index per copy (rebuilt when the copy changes). */
const _indexFor = new WeakMap();

let _copy = null;          // { leads, at, gen }  gen: the invalidation generation the read began at
let _inFlight = null;      // { promise, gen }
let _gen = 0;              // bumped by every invalidate()
let _invalidatedAt = 0;    // the generation of the latest invalidation (0 = none outstanding)
let _staleGen = 0;         // the generation of the latest BACKGROUND change (a soft mark: serve the copy, refresh behind it)
let _lastViewAt = 0;       // when getLeadSnapshot was last called (warm() skips while nobody looks)
// Lead plan saves put on the copy (patchLead): { id, fields, at }. A board read that BEGAN before a patch gets it
// again when it lands (it was read before the write); the first read that began after it drops it.
let _patches = [];
const MAX_PATCHES = 500;
/** A list handed out although the board could NOT be re-read → when that copy was read (ms). See servedStale(). */
const _servedStale = new WeakMap();
/** Marks work started by the scheduler: its lead writes only mark the copy stale (decision 7). */
const _background = new AsyncLocalStorage();

/** The side effects behind one seam (tests replace fetchLeads). */
const io = {
  /** Page the board, SNAPSHOT_KEYS only, parsed as leadService.parseItem does. */
  async fetchLeads() {
    const out = [];
    let cursor = null, pages = 0;
    // … and the Lead Board "Client ID" copy once that column is made (build step 5): for the search only, kept like the phone.
    const cidCol = require('./clientIdDisplay').columns().lead;
    // The new Leads page (LEADS_NEW_LOOK, step 1a): Country and "In Canada now?" after the existing ids, only while that
    // page can show (none while off = today's query text exactly).
    const extra = require('./leadsNewLook').extraBoardColumns();
    // … and the side panel's five facts (exact-demo step 1): after those, only while that page can show.
    const factIds = require('./leadsNewLook').extraFactColumns();
    const factKeys = factIds.length ? require('./leadsNewLook').FACT_KEYS : [];
    const base = cidCol && !FETCH_IDS.includes(cidCol) ? [...FETCH_IDS, cidCol] : FETCH_IDS;
    const withPlace = extra.length ? [...base, ...extra.filter((id) => !base.includes(id))] : base;
    const ids = (factIds.length ? [...withPlace, ...factIds.filter((id) => !withPlace.includes(id))] : withPlace).map((id) => `"${id}"`).join(', ');
    do {
      const data = await mondayApi.query(
        `query($boardId: ID!, $cursor: String) {
           boards(ids: [$boardId]) {
             items_page(limit: ${PAGE}, cursor: $cursor) {
               cursor
               items { id name created_at column_values(ids: [${ids}]) { id text value } }
             }
           }
         }`,
        { boardId: String(leadBoardId), cursor }
      );
      const page = data?.boards?.[0]?.items_page;
      if (!page) throw new Error('the Lead Board could not be read');
      for (const it of page.items || []) {
        const lead = leadService.parseItem(it);   // incl. outcomeChangedAt (when the Outcome was last set — the lists' "today" rule)
        // The lists are lists, not records: the copy keeps whether the client HAS an email
        // (the "No email" markers, 2026-11-04) — never the address.
        lead.hasEmail = !!String(lead.email || '').trim();
        // The Lead plan's "Phone" basic (Round 2): yes/no only, never the number — and only once the plan's column
        // exists, so the rows every other reader gets stay exactly as they were until then.
        if (COLS.leadPlan) lead.hasPhone = !!String(lead.phone || '').trim();
        // The phone and email stay on the SERVER for the Leads search (step 3, 2026-11-09): a
        // non-enumerable symbol, so JSON, Object.keys and {...lead} never carry them to a page.
        const cidCell = cidCol ? (it.column_values || []).find((c) => c && c.id === cidCol) : null;
        Object.defineProperty(lead, CONTACT, { value: { phone: String(lead.phone || ''), email: String(lead.email || ''), clientId: require('./clientIdDisplay').shownId(cidCell && cidCell.text) }, enumerable: false });
        delete lead.email;
        delete lead.phone;
        delete lead.clientId;   // kept in CONTACT (above) — the copy's shape is what it was before
        // The case-gate facts (the Client Master "Waiting for" label): reduced here, server only;
        // the signing link, envelope ids, bank references and staff names never stay on the copy.
        Object.defineProperty(lead, GATE, { value: Object.freeze(gateFactsOf(lead)), enumerable: false });
        // The pay-with-agreement facts for Needs attention (payAtSend.payFactsOf): whether, never what.
        Object.defineProperty(lead, PAY, { value: Object.freeze(require('./payAtSend').payFactsFromRaw(lead)), enumerable: false });
        for (const k of SERVER_ONLY_KEYS) delete lead[k];
        // The new Leads page's Country (step 1a): kept off the row's own keys (a symbol), so every other reader gets the
        // same row shape as before. Only filled while the extra columns are read.
        if (extra.length) {
          Object.defineProperty(lead, PLACE, { value: Object.freeze({ country: String(lead.country || '').trim(), insideCanada: String(lead.insideCanada || '').trim() }), enumerable: false });
          if (!SNAPSHOT_KEYS.includes('country')) delete lead.country;
          if (!SNAPSHOT_KEYS.includes('insideCanada')) delete lead.insideCanada;
        }
        // The side panel's facts (exact-demo step 1): a symbol, like PLACE — every other reader gets today's row shape.
        if (factKeys.length) {
          const f = {};
          for (const k of factKeys) { f[k] = String(lead[k] == null ? '' : lead[k]).trim(); if (!SNAPSHOT_KEYS.includes(k)) delete lead[k]; }
          Object.defineProperty(lead, FACTS, { value: Object.freeze(f), enumerable: false });
        }
        out.push(lead);
      }
      cursor = page.cursor || null;
      if (++pages > MAX_PAGES) throw new Error('the Lead Board listing did not end');
    } while (cursor);
    return out;
  },
  now: () => Date.now(),
};

/** Start a read (or join the one in flight). The read is stamped with the generation it began at. */
function _refresh() {
  if (_inFlight) return _inFlight.promise;
  const gen = _gen, started = io.now();
  const promise = io.fetchLeads()
    .then((leads) => {
      _copy = { leads, at: io.now(), gen };
      _reapplyPatches(leads, started);
      // Only a read that began at (or after) the latest invalidation satisfies it.
      if (_invalidatedAt <= gen) _invalidatedAt = 0;
      console.log(`[LeadSnapshot] ${leads.length} leads in ${io.now() - started} ms`);
      return _copy;
    })
    .finally(() => { if (_inFlight && _inFlight.promise === promise) _inFlight = null; });
  _inFlight = { promise, gen, startedAt: started };
  return promise;
}

/** A read that began after the current generation — waits out an older in-flight read first. */
async function _freshRead() {
  while (_inFlight && _inFlight.gen < _gen) await _inFlight.promise.catch(() => {});
  return _refresh();
}

/** In the background: refresh once the copy is behind a soft (background) change. Single-flight. */
function _refreshBehind() {
  _freshRead().catch((err) => console.warn(`[LeadSnapshot] background refresh failed: ${err.message}`));
}

/**
 * The Refresh button (fresh: true): a read that began after the latest OWN write and at most
 * JOIN_MS ago. A read in flight that qualifies is joined (no second ~27 s read queued behind it).
 */
function _refreshRead() {
  const now = io.now();
  if (_inFlight && _inFlight.gen >= _invalidatedAt && now - _inFlight.startedAt <= JOIN_MS) return _inFlight.promise;
  _gen++;
  return _freshRead();
}

/**
 * The snapshot. `fresh: true` (the Refresh button) waits for a read that began at most ~30 s
 * before the call and after any own write. Stale-while-revalidate otherwise:
 *  - an own write (invalidate() outside the scheduler): the next read WAITS for data read after it;
 *  - a background change (invalidate() inside a scheduler job): the copy is served at once and
 *    re-read behind it (decision 7: up to ~30 s behind after a background change is fine);
 *  - an aged copy: served, re-read behind it; older than HARD_MAX_MS: wait.
 * Inside a scheduler job, while MONDAY_TRIM_LEADS_WARM is on: a job read instead (_jobRead) — not a view.
 * @returns {Promise<{ leads: object[], at: number, ageMs: number, stale?: true }>}
 */
async function getLeadSnapshot({ fresh = false } = {}) {
  if (warmTrimOn() && _background.getStore()) return _jobRead({ fresh });
  _lastViewAt = io.now();
  const age = _copy ? io.now() - _copy.at : Infinity;
  const outstanding = _invalidatedAt > 0 && !(_copy && _copy.gen >= _invalidatedAt);
  const mustWait = fresh || outstanding || !_copy || age > HARD_MAX_MS;
  if (mustWait) {
    try { const c = await (fresh ? _refreshRead() : _freshRead()); return { leads: c.leads, at: c.at, ageMs: io.now() - c.at }; }
    catch (err) {
      // A read that fails: an old copy, flagged stale (the page says Monday could
      // not be read), is better than no page — even after a write, where the copy
      // may still show the old state. Only a caller that insisted on fresh data,
      // or no copy at all, gets the error.
      if (_copy && !fresh) { console.warn(`[LeadSnapshot] refresh failed, serving the copy from ${Math.round(age / 1000)} s ago: ${err.message}`); _servedStale.set(_copy.leads, _copy.at); return { leads: _copy.leads, at: _copy.at, ageMs: age, stale: true }; }
      throw err;
    }
  }
  if (_copy.gen < _staleGen) _refreshBehind();
  else if (age > TTL_MS) _refresh().catch((err) => console.warn(`[LeadSnapshot] background refresh failed: ${err.message}`));
  return { leads: _copy.leads, at: _copy.at, ageMs: age };
}

/**
 * Switch MONDAY_TRIM_LEADS_WARM = off | on (anything else, or unset, is off). Read at every call.
 * on — reads made by scheduler jobs are job reads (_jobRead), not views. off — exactly as before.
 */
function warmTrimOn() { return String(process.env.MONDAY_TRIM_LEADS_WARM || '').trim().toLowerCase() === 'on'; }

/**
 * A scheduler job's read (MONDAY_TRIM_LEADS_WARM on). NOT a view: _lastViewAt is left alone, so a job
 * running every 15 minutes no longer keeps warm() re-reading the board every 3 minutes all night.
 * The job is handed data at least as fresh as a view would have given it:
 *  - the copy, when it is at most TTL_MS old and behind no own write (a staff member's write). Behind a
 *    job's write only: the copy at once and a re-read behind it — exactly what a view is handed today,
 *    so a job that writes a lead and then reads the copy is not held up by a whole-board read;
 *  - otherwise it WAITS for a read that began after the latest change (_freshRead: joins the read
 *    in flight when that one qualifies — single-flight, never a second read beside it);
 *  - a read that fails: the copy as it is, flagged stale (servedStale), exactly as getLeadSnapshot;
 *    no copy at all: the error.
 * `fresh: true` (the weekly report email) keeps the Refresh rule (_refreshRead) — only the view mark goes.
 */
async function _jobRead({ fresh = false } = {}) {
  const age = _copy ? io.now() - _copy.at : Infinity;
  const outstanding = _invalidatedAt > 0 && !(_copy && _copy.gen >= _invalidatedAt);
  const behind = !!_copy && _copy.gen < _staleGen;
  if (!fresh && _copy && !outstanding && age <= TTL_MS) {
    // Behind a job's write only: as a view today — the copy at once, re-read behind it (never a wait here).
    if (behind) _refreshBehind();
    return { leads: _copy.leads, at: _copy.at, ageMs: age };
  }
  try { const c = await (fresh ? _refreshRead() : _freshRead()); return { leads: c.leads, at: c.at, ageMs: io.now() - c.at }; }
  catch (err) {
    // As getLeadSnapshot: an old copy, flagged stale, is better than nothing — unless fresh data was insisted on.
    if (_copy && !fresh) { console.warn(`[LeadSnapshot] refresh failed, serving the copy from ${Math.round(age / 1000)} s ago: ${err.message}`); _servedStale.set(_copy.leads, _copy.at); return { leads: _copy.leads, at: _copy.at, ageMs: age, stale: true }; }
    throw err;
  }
}

/**
 * The copy AS IT IS, at once — never a wait (the Client Master page joins it to its rows and must
 * not be slowed by the Lead Board). Returns { leads, at, ageMs } or null when there is no copy yet
 * or it is too old to show (HARD_MAX_MS). Whenever the copy is missing, aged or behind a change, a
 * read is started in the background, so a later call has it. Counts as a view (warm() keeps the
 * copy fresh while the page is being looked at). After an own lead write the copy is still handed
 * out (a few minutes behind, like any list) while the re-read runs.
 */
function peek() {
  const now = io.now();
  _lastViewAt = now;
  const age = _copy ? now - _copy.at : Infinity;
  const outstanding = _invalidatedAt > 0 && !(_copy && _copy.gen >= _invalidatedAt);
  if (!_copy || outstanding || age > TTL_MS || _copy.gen < _staleGen) _refreshBehind();
  if (!_copy || age > HARD_MAX_MS) return null;
  return { leads: _copy.leads, at: _copy.at, ageMs: age };
}

/**
 * For BACKGROUND jobs that only look (the lead history recorder, 2026-12-05): the copy AS IT IS. Read-only.
 * Never a wait, never a board read started, and NOT a view — leads(), getLeadSnapshot() and peek() all count
 * as one, and a view makes warm() re-read the board every 3 minutes for the next 15. (While MONDAY_TRIM_LEADS_WARM
 * is on, leads() and getLeadSnapshot() inside a scheduler job are job reads — not views either; see _jobRead.) → { leads, at, ageMs },
 * or null while there is no copy yet. The caller decides how old a copy it accepts and must not change the list.
 */
function copyForJobs() {
  if (!_copy) return null;
  return { leads: _copy.leads, at: _copy.at, ageMs: io.now() - _copy.at };
}

/** Just the leads (the common call). */
async function leads(opts) { return (await getLeadSnapshot(opts)).leads; }

/**
 * For a caller that takes just the list (leads()) and still has to say so when it is an OLDER copy
 * (the Summary page's "Needs attention" check, review 2026-11-23): when THIS list was read (ms) if it was
 * handed out because the Lead Board could not be re-read — the `stale: true` of getLeadSnapshot — else 0.
 * A list once handed out that way is never handed out as current again: every good read makes a new list.
 */
function servedStale(list) { return (list && typeof list === 'object' && _servedStale.get(list)) || 0; }

/**
 * After a lead write. A staff member's own write (a request): the next read waits for data read
 * after this moment. A scheduler job's write (inside runInBackground): only marks the copy stale —
 * the next view is served at once and starts the re-read (decision 7, 2026-11-09).
 */
function invalidate() {
  _gen++;
  if (_background.getStore()) { _staleGen = _gen; return; }
  _invalidatedAt = _gen;
}

/**
 * After a CONFIRMED Lead plan save (Round 2): put the saved values on the copy's own row at once, instead of
 * invalidate() — the next list load does not wait for a whole-board read (~27 s), and does not read as before
 * either, because the copy now has the change. Raw fields only; nothing else is re-derived (the plan is read
 * by the Leads list fill). No row, or no copy yet → nothing. Never marks the copy invalid. The 3-minute
 * refresh catches up with everything else. The phone, the email and the server-only records are never put
 * on a row (the copy keeps only yes/no for them).
 * @param {string|number} leadId
 * @param {object} fields  e.g. { leadPlan, leadOwner }
 * @returns {boolean} whether a row was patched
 */
function patchLead(leadId, fields) {
  if (!_copy || !Array.isArray(_copy.leads) || !fields || typeof fields !== 'object') return false;
  const row = _copy.leads.find((l) => l && String(l.id) === String(leadId));
  if (!row) return false;
  const safe = {};
  const never = new Set(['email', 'phone', 'clientId', ...SERVER_ONLY_KEYS]);
  for (const [k, v] of Object.entries(fields)) {
    if (never.has(k)) continue;
    row[k] = v;
    safe[k] = v;
  }
  // A read in flight began before this write: when it lands it would put the old values back — kept to re-apply.
  _patches.push({ id: String(leadId), fields: safe, at: io.now() });
  if (_patches.length > MAX_PATCHES) _patches = _patches.slice(-MAX_PATCHES);
  return true;
}

/** A read just landed (it began at `started`): re-apply the patches made after it began; drop the ones it already has. */
function _reapplyPatches(leads, started) {
  if (!_patches.length) return;
  _patches = _patches.filter((p) => p.at >= started);
  for (const p of _patches) {
    const row = Array.isArray(leads) ? leads.find((l) => l && String(l.id) === p.id) : null;
    if (row) Object.assign(row, p.fields);
  }
}

/** Run a scheduler job: lead writes inside it are background changes (see invalidate). */
function runInBackground(fn) { return _background.run(true, fn); }

/**
 * Scheduler: keep it warm — a refresh in the background, never a throw. Only while the lists are
 * being looked at (IDLE_MS), or when the copy is about to become too old to show at once — so an
 * idle board is not re-read every 3 minutes all night.
 */
async function warm({ force = false } = {}) {
  const now = io.now();
  const viewed = _lastViewAt > 0 && now - _lastViewAt <= IDLE_MS;
  const ageingOut = !_copy || now - _copy.at >= HARD_MAX_MS - 5 * 60 * 1000;
  if (!force && !viewed && !ageingOut) return;
  try { await (_copy && _copy.gen < _staleGen ? _freshRead() : _refresh()); } catch (err) { console.warn(`[LeadSnapshot] warm-up failed: ${err.message}`); }
}

/**
 * SERVER ONLY. The current copy as search entries — one per lead row: { id, name, phone, email } turned
 * into oldClientDirectory's matcher shape. Never sent to a page (leadSearch returns ids only).
 */
async function contactIndex(opts) {
  const snap = await getLeadSnapshot(opts);
  let idx = _indexFor.get(snap.leads);
  if (!idx) {
    const { buildIndexEntry } = require('./oldClientDirectory');
    idx = snap.leads.map((l) => {
      const c = l[CONTACT] || {};
      return buildIndexEntry({ id: l.id, name: l.fullName || l.name || '', phone: c.phone, email: c.email, clientId: c.clientId });
    });
    _indexFor.set(snap.leads, idx);
  }
  return { index: idx, stale: !!snap.stale };
}

/** For tests only. */
function _reset() { _copy = null; _inFlight = null; _gen = 0; _invalidatedAt = 0; _staleGen = 0; _lastViewAt = 0; _patches = []; }
function _state() { return { gen: _gen, invalidatedAt: _invalidatedAt, copyGen: _copy ? _copy.gen : null, inFlight: !!_inFlight, staleGen: _staleGen, lastViewAt: _lastViewAt }; }

module.exports = { getLeadSnapshot, leads, warmTrimOn, servedStale, peek, copyForJobs, contactIndex, invalidate, patchLead, runInBackground, warm, io, CONTACT, PLACE, FACTS, GATE, PAY, gateFactsOf, SERVER_ONLY_KEYS, FETCH_IDS, SNAPSHOT_KEYS, SNAPSHOT_IDS, TTL_MS, HARD_MAX_MS, JOIN_MS, IDLE_MS, _reset, _state };
