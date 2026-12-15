'use strict';

/**
 * consultRefundService — was a cancelled consultation's booking-page payment refunded in Square?
 * (Faran 2026-12-15)
 *
 * A cancelled consultation that was paid on the booking page keeps its fee in the consultation revenue until
 * Square says the payment was refunded (kpiService: COUNTING RULES). Nobody tells the app about a refund, so this
 * file ASKS Square — read only, GET /v2/payments/{id} — now and then, and writes what it learned on the record:
 * inside the existing booking-choice field, consultOption.refund = { cents, of, at } (refunded so far, the
 * payment's amount — both with HST — and when it was checked). No new Monday column. The reports read that fact
 * from the record; no report ever asks Square.
 *
 * The switch is the automatic cancel's own (CONSULT_AUTO_CANCEL):
 *   off                      nothing: Square is not asked, nothing is read, nothing is written
 *   report, or on with a     Square is asked (reads only); Monday: NO read, NO write, no note — the run lists what
 *   gate still closed        it would record
 *   on                       the same reads; per CHANGED record: one fresh read, one write, one staff note
 *
 * Few Square reads: only records that are Cancelled, paid online (a real payment id — never the free booking's
 * word) and not taken over by a rebook recorded "Paid in Square". A record refunded in full is asked about once a
 * day for 30 more days (Square can still drop a refund — then the fee counts again), then never.
 * Each is asked at most every 6 hours for 14 days after its time, then once a day to 90 days, once a week to 400
 * days, then never; at most MAX_READS_PER_RUN a run. A failed or odd answer means "not refunded yet": nothing is
 * changed, nothing is written and nothing throws.
 *
 * NOT PROVEN BY THE REPO (to be checked live by the owner before the switch is "on"): that GET /v2/payments/{id}
 * answers { payment } with the app's token; that refunded_money.amount is the total refunded so far and is absent
 * when nothing was refunded; that a refunded payment keeps status COMPLETED. If Square's answer has another shape,
 * only refundOf changes.
 */

const kpi = require('./kpiService');
const rules = require('./consultAutoCancelRules');

const HOUR = 3600e3, DAY = 24 * HOUR;
const MAX_READS_PER_RUN = 10;
const MAX_WRITES_PER_RUN = 5;
const MAX_THROWS_IN_A_ROW = 3;
const COPY_MAX_AGE_MS = 24 * HOUR;
const LOCK_WAIT_MS = 10 * 1000;
const WOULD_MAX = 200;
const FULL_RECHECK_DAYS = 30;   // a refund in full is looked at again, once a day, for this long after it was recorded

const s = (v) => String(v == null ? '' : v).trim();
const msg = (err) => s(err && err.message != null ? err.message : err).replace(/\s+/g, ' ').slice(0, 200) || 'no reason given';
const iso = (ms) => new Date(ms).toISOString();
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

// ─── The side effects, behind one seam (tests replace them) ──────────────────

const io = {
  now: () => Date.now(),
  /** → { mode: 'off' | 'report' | 'on', switch, blockedBy } — the automatic cancel's own answer. Off: its file is not loaded. */
  effectiveMode: () => {
    if (require('../../config/features').consultAutoCancelMode() === 'off') return { mode: 'off', switch: 'off', blockedBy: [] };
    return require('./consultAutoCancelService').effectiveMode();
  },
  /** The shared copy of the leads as it is — never a view, never a Monday read. null while there is none. */
  leads: () => require('./leadSnapshot').copyForJobs(),
  /** One Square payment by id, or null. Read only. */
  payment: (id) => require('./squareBookingsService').retrievePayment(id),
  squareErrorText: (err) => require('./squareBookingsService').squareErrorText(err),
  getLead: (id) => require('./leadService').getLead(id),
  updateLead: (id, fields) => require('./leadService').updateLead(id, fields),
  /** Post a note on the lead. THROWS when it was not saved. */
  async postNote(leadId, body) {
    const d = await require('./mondayApi').query(
      'mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }', { i: String(leadId), b: body });
    const id = d && d.create_update && d.create_update.id;
    if (!id) throw new Error('the note was not saved');
    return s(id);
  },
  withLeadLock: (leadId, waitMs, fn) => require('./leadMutex').withLeadLockOrSkip(leadId, waitMs, fn),
  log: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

// ─── Memory (this process only) ──────────────────────────────────────────────

let _running = false;
let _last = null;                 // the last run's result
const _asked = new Map();         // '<leadId>|<payment id>' → { at, changed, acted }
const _would = new Map();         // '<leadId>|<payment id>' → a change found while nothing may be written

// ─── Pure helpers ────────────────────────────────────────────────────────────

/**
 * Square's payment → { state: 'none' | 'part' | 'full' | 'unknown', cents, of } (cents WITH HST). Never throws.
 * 'unknown' = the answer cannot be trusted: the caller changes nothing.
 */
function refundOf(payment, askedId) {
  const unknown = { state: 'unknown', cents: 0, of: 0 };
  try {
    if (!payment || typeof payment !== 'object' || Array.isArray(payment)) return unknown;
    if (!s(askedId) || s(payment.id) !== s(askedId)) return unknown;
    if (payment.status !== 'COMPLETED') return unknown;
    const of = payment.amount_money && payment.amount_money.amount;
    if (!Number.isInteger(of) || of <= 0) return unknown;
    let cents = 0;
    if (payment.refunded_money != null) {
      cents = payment.refunded_money && payment.refunded_money.amount;
      if (!Number.isInteger(cents) || cents < 0) return unknown;
    }
    if (cents >= of) return { state: 'full', cents: of, of };
    return { state: cents > 0 ? 'part' : 'none', cents, of };
  } catch (_) { return unknown; }
}

/** When the refund on the record was written (ms), or NaN. */
function recordedAtMs(lead) {
  try {
    const o = JSON.parse(s(lead && lead.consultOption));
    const at = o && o.refund && typeof o.refund.at === 'string' ? Date.parse(o.refund.at) : NaN;
    return Number.isFinite(at) ? at : NaN;
  } catch (_) { return NaN; }
}

/**
 * Is this record one to ask Square about? → { leadId, txn, name, slot, slotMs, key, full } | null.
 * `kept` = kpiService.cancelledKept of the whole list (who was taken over by a rebook); left out, only the row
 * itself is judged. `full` = the record already holds a refund in full: Square can still drop that refund, so it
 * is asked about for FULL_RECHECK_DAYS after it was recorded (the `at` on the record) — with no readable `at`,
 * or after that, never again.
 */
function candidateOf(lead, kept, now) {
  if (!lead || s(lead.bookingStatus) !== 'Cancelled') return null;
  const leadId = s(lead.id), txn = s(lead.squareConsultTxnId);
  if (!leadId || !txn || txn === kpi.FREE_BOOKING_ID) return null;
  const fact = kpi.refundFactOf(lead);
  const full = !!(fact && fact.cents >= fact.of);
  if (full) {
    const since = (now == null ? io.now() : now) - recordedAtMs(lead);
    if (!(since <= FULL_RECHECK_DAYS * DAY)) return null;         // settled (or no readable time): nothing more to learn
  }
  const k = kept && kept.get(lead);
  if (k && k.takenOver) return null;                              // its money already counts on the new row
  const slot = s(lead.bookedSlot);
  let slotMs = NaN;
  try { if (rules.SLOT_RE.test(slot)) slotMs = rules.torontoSlotToUTC(slot); } catch (_) { /* no readable time */ }
  return { leadId, txn, name: s(lead.fullName || lead.name), slot, slotMs: Number.isFinite(slotMs) ? slotMs : NaN, key: `${leadId}|${txn}`, full };
}

/** How long until this record is asked again, by the age of its booked time. Infinity = never. */
function recheckEveryMs(slotMs, now) {
  if (!Number.isFinite(slotMs)) return DAY;
  const age = now - slotMs;
  if (age <= 14 * DAY) return 6 * HOUR;
  if (age <= 90 * DAY) return DAY;
  if (age <= 400 * DAY) return 7 * DAY;
  return Infinity;
}

/** The staff note for a recorded refund. No payment id, no link. */
function refundNote(state, cents, of) {
  if (state === 'none') return `💵 <b>Square no longer shows a refund on this consultation payment</b> (${money(of)}). The whole fee is counted in consultation revenue again.`;
  return state === 'full'
    ? `💵 <b>Square shows this consultation payment refunded in full</b> (${money(of)}). The fee is no longer counted in consultation revenue.`
    : `💵 <b>Square shows part of this consultation payment refunded</b> (${money(cents)} of ${money(of)}). The rest of the fee is still counted in consultation revenue.`;
}

const rowOf = (c, fact) => ({ leadId: c.leadId, name: c.name, slot: c.slot, state: fact.state, refundedCents: fact.cents, ofCents: fact.of });
const same = (stored, fact) => (stored ? stored.cents === fact.cents && stored.of === fact.of : fact.state === 'none');

// ─── Recording one change (really "on" only) ─────────────────────────────────

/** → { ok: true } | { skip: '<why>' }. Throws when the read or the write failed. */
async function record(c, fact, now) {
  const out = await io.withLeadLock(c.leadId, LOCK_WAIT_MS, async () => {
    const lead = await io.getLead(c.leadId);
    if (!lead || s(lead.bookingStatus) !== 'Cancelled' || s(lead.squareConsultTxnId) !== c.txn) return { skip: 'changed' };
    const raw = s(lead.consultOption);
    let opt = {};
    if (raw) {
      try { opt = JSON.parse(raw); } catch (_) { opt = null; }
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return { skip: 'option-unreadable' };   // never overwritten
    }
    if (same(kpi.refundFactOf(lead), fact)) return { skip: 'already' };   // written meanwhile (another instance)
    await io.updateLead(c.leadId, { consultOption: JSON.stringify({ ...opt, refund: { cents: fact.cents, of: fact.of, at: iso(now) } }) });
    try { await io.postNote(c.leadId, refundNote(fact.state, fact.cents, fact.of)); }
    catch (err) { io.warn(`[ConsultRefund] the refund was recorded on lead ${c.leadId}, but its note could not be posted: ${msg(err)}`); }
    return { ok: true };
  });
  if (out && out.busy) return { skip: 'busy' };
  return out || { skip: 'busy' };
}

// ─── One run ─────────────────────────────────────────────────────────────────

/**
 * One check. NEVER throws. force = "check now" (the wait per record is ignored, the caps are not);
 * dryRun = ask Square but write nothing and remember nothing.
 */
async function runOnce({ dryRun = false, force = false, now } = {}) {
  let em;
  try { em = io.effectiveMode(); } catch (_) { em = { mode: 'off', switch: 'off', blockedBy: [] }; }
  if (!em || (em.mode !== 'on' && em.mode !== 'report')) return { mode: 'off' };   // before anything is read or called
  if (_running) return { status: 'already-running', mode: em.mode };
  _running = true;
  try {
    const at = now == null ? io.now() : now;
    const acting = em.mode === 'on' && !dryRun;
    const R = {
      at: iso(at), mode: em.mode, switch: em.switch, blockedBy: em.blockedBy || [], dryRun: !!dryRun,
      candidates: 0, asked: 0, unchanged: 0, unknown: 0, recorded: [], would: [], skipped: [],
    };
    const done = () => { if (!dryRun) _last = R; return R; };
    let copy = null;
    try { copy = io.leads(); } catch (_) { copy = null; }
    if (!copy || !Array.isArray(copy.leads) || !(copy.ageMs <= COPY_MAX_AGE_MS)) { R.status = 'no-copy'; return done(); }

    let kept = null;
    try { kept = kpi.cancelledKept(copy.leads, undefined, at); } catch (_) { kept = null; }
    const candidates = copy.leads.map((l) => { try { return candidateOf(l, kept, at); } catch (_) { return null; } }).filter(Boolean);
    R.candidates = candidates.length;
    // records that are no candidate any more are forgotten
    const live = new Set(candidates.map((c) => c.key));
    for (const k of _would.keys()) if (!live.has(k)) _would.delete(k);
    for (const k of _asked.keys()) if (!live.has(k)) _asked.delete(k);
    if (!candidates.length) return done();

    const due = [];
    for (const c of candidates) {
      let every = recheckEveryMs(c.slotMs, at);
      if (c.full && every < DAY) every = DAY;                      // a refund in full: the slow look only
      if (!Number.isFinite(every)) continue;                       // too old: never asked
      const a = _asked.get(c.key);
      // a change found while nothing could be written is taken up as soon as the app may write
      if (!a || force || at - a.at >= every || (acting && a.changed && !a.acted)) due.push({ c, last: a ? a.at : -Infinity });
    }
    due.sort((x, y) => x.last - y.last);

    let throws = 0, writes = 0;
    for (const { c } of due.slice(0, MAX_READS_PER_RUN)) {
      if (acting && writes >= MAX_WRITES_PER_RUN) break;           // the rest are still due at the next run
      let fact;
      R.asked++;
      try {
        fact = refundOf(await io.payment(c.txn), c.txn);
        throws = 0;
      } catch (err) {
        throws++;
        let why = msg(err);
        try { why = s(io.squareErrorText(err)).slice(0, 200) || why; } catch (_) { /* the plain message */ }
        io.warn(`[ConsultRefund] Square could not be asked about the payment of lead ${c.leadId}: ${why} — nothing changed`);
        fact = { state: 'unknown', cents: 0, of: 0 };
      }
      const remember = (changed, acted) => { if (!dryRun) _asked.set(c.key, { at, changed, acted }); };
      if (fact.state === 'unknown') {
        R.unknown++;
        remember(false, false);
        if (throws >= MAX_THROWS_IN_A_ROW) { R.stopped = 'Square did not answer three times in a row. The check stopped and tries again at the next run.'; break; }
        continue;
      }
      const lead = copy.leads.find((l) => l && s(l.id) === c.leadId);
      if (same(kpi.refundFactOf(lead), fact)) { R.unchanged++; remember(false, false); _would.delete(c.key); continue; }
      const row = rowOf(c, fact);
      if (!acting) {
        R.would.push(row);
        if (!dryRun) {
          if (!_would.has(c.key) && _would.size >= WOULD_MAX) _would.delete(_would.keys().next().value);
          _would.set(c.key, { ...row, at: iso(at) });
        }
        remember(true, false);
        continue;
      }
      try {
        const out = await record(c, fact, at);
        if (out.ok) { writes++; R.recorded.push(row); _would.delete(c.key); remember(true, true); io.log(`[ConsultRefund] lead ${c.leadId}: Square shows the payment refunded (${fact.state}) — recorded`); }
        else if (out.skip === 'already') { R.unchanged++; remember(false, false); _would.delete(c.key); }
        else { R.skipped.push({ ...row, why: out.skip }); remember(true, true); }
      } catch (err) {
        R.skipped.push({ ...row, why: 'failed' });
        remember(true, true);
        io.warn(`[ConsultRefund] the refund could not be recorded on lead ${c.leadId}: ${msg(err)} — tried again at the next check`);
      }
    }
    return done();
  } catch (err) {
    try { io.warn(`[ConsultRefund] the check failed: ${msg(err)} — nothing changed`); } catch (_) { /* nothing to say it with */ }
    return { mode: em.mode, status: 'failed' };
  } finally { _running = false; }
}

/** What the last check found — memory only: no Square call, no read. */
function lastRun() {
  return { last: _last, would: [..._would.values()] };
}

function _resetForTests() { _running = false; _last = null; _asked.clear(); _would.clear(); }

module.exports = {
  runOnce, lastRun, refundOf, candidateOf, recheckEveryMs, refundNote, io, _resetForTests,
  MAX_READS_PER_RUN, MAX_WRITES_PER_RUN, MAX_THROWS_IN_A_ROW, COPY_MAX_AGE_MS, LOCK_WAIT_MS, FULL_RECHECK_DAYS,
};
