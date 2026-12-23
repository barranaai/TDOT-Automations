/**
 * Booking Service (Phase 2 — WS3)
 *
 * Lead picks a consultation slot → pays the consultation fee via Square →
 * booking is confirmed. Writes ONLY to the Lead Board.
 *
 *   getAvailableSlots(tier, weeksAhead) → tier-filtered open slots
 *   bookingWeeksAhead()                 → how far ahead the page offers times (env)
 *   holdSlot(leadId, date, time)        → tentatively reserve a slot
 *   releaseExpiredSlots()               → cron: free slots past their hold expiry
 *   createCheckout({...})               → Square payment link (stores order id)
 *   handleSquarePaymentWebhook(event)   → entry for POST /webhook/square
 *   confirmSlot(leadId, txnId)          → mark Booked after payment
 *
 * BUSINESS VALUES TO CONFIRM (safe defaults from the Build Brief):
 *   - Consultation fee: env SQUARE_CONSULT_FEE_CENTS (default 20000 = $200 CAD)
 *   - Slot schedule: SLOT_TEMPLATE below (Shafoli's pattern)
 */

'use strict';

const crypto      = require('crypto');
const axios       = require('axios');
const leadService = require('./leadService');

const SQUARE_API_BASE = process.env.SQUARE_ENVIRONMENT === 'production'
  ? 'https://connect.squareup.com'
  : 'https://connect.squareupsandbox.com';
const SQUARE_VERSION = '2025-01-23';
// $200 CAD default. An EXPLICIT 0 is honored (free consults for everyone —
// deliberate config escape hatch); unset/invalid falls back to the default.
const _feeEnv = parseInt(process.env.SQUARE_CONSULT_FEE_CENTS, 10);
const CONSULT_FEE_CENTS = (Number.isFinite(_feeEnv) && _feeEnv >= 0) ? _feeEnv : 20000;

// Consultation checkouts charge HST ON TOP of the fee (meeting decision
// 2026-08-13: the checkout collected a flat $200 while the team expected
// $226). Percentage; an explicit 0 disables the tax line. Ontario HST default.
const _hstEnv = Number(process.env.SQUARE_CONSULT_HST_PCT);
const CONSULT_HST_PCT = (Number.isFinite(_hstEnv) && _hstEnv >= 0) ? _hstEnv : 13;
/** The all-in amount a client pays for a consult option's fee (HST included). */
const consultTotalWithTax = (feeCents) => Math.round(Number(feeCents || 0) * (1 + CONSULT_HST_PCT / 100));

// ── HST exemption for clients OUTSIDE Canada (Melanie, 2026-08-24) ───────────
// The lead's `country` is authoritative: intake sets it to exactly 'Canada'
// when the client answered "inside Canada = Yes", otherwise to the foreign
// country they typed. So a NON-BLANK, non-Canada country means the consultation
// is HST-exempt. A BLANK/unknown country falls through to HST — under-charging
// tax is a compliance risk, so the exemption fires only on a POSITIVE foreign
// signal, never on a guess.
const _CANADA_ALIASES = new Set(['canada', 'ca', 'can', 'canadian']);
function isConsultHstExemptCountry(country) {
  const c = String(country == null ? '' : country).trim().toLowerCase();
  if (!c) return false;                 // unknown → HST applies (safe default)
  return !_CANADA_ALIASES.has(c);       // any explicit non-Canada country → exempt
}
/** The consult HST % that applies to THIS lead (0 when outside Canada). */
function consultHstPctForLead(lead) {
  return isConsultHstExemptCountry(lead && lead.country) ? 0 : CONSULT_HST_PCT;
}
/** The all-in consult total for THIS lead (fee only when HST-exempt). */
function consultTotalWithTaxForLead(feeCents, lead) {
  return Math.round(Number(feeCents || 0) * (1 + consultHstPctForLead(lead) / 100));
}

// Weekly availability (times are Toronto local). Empty day = no slots.
const SLOT_TEMPLATE = {
  1: { newClient: ['10:45', '11:15', '11:45'], urgency: ['13:00', '13:15', '13:30', '13:45'] }, // Mon
  2: { newClient: ['10:45', '11:15', '11:45'], urgency: ['13:00', '13:15', '13:30', '13:45'] }, // Tue
  3: {},                                                                                          // Wed — off
  4: { newClient: ['10:45', '11:15', '11:45'], urgency: ['13:00', '13:15', '13:30', '13:45'] }, // Thu
  5: {},                                                                                          // Fri — spillover only
};

const TIER_TO_POOLS = {
  T0: ['urgency'],
  T1: ['urgency', 'newClient'],
  T2: ['newClient'],
  T3: ['newClient'],
  T4: ['newClient'],
};

// 15 min under a day away, 24 h under a week, 72 h under 30 days, else 7 days. The one rule lives in
// utils/consultBookedAt (the Consultations list's "Booked on" works a hold's start back from it).
function getExpirationHours(slotDate) {
  return require('../utils/consultBookedAt').holdHoursFor(slotDate.getTime(), Date.now());
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * How far ahead the booking page offers times, in weeks. Owner's floor is 12
 * (2026-09-28: clients must be able to book "at least the next 12 weeks").
 * Env BOOKING_WEEKS_AHEAD overrides it, clamped to 1..26 — a value outside the
 * range is pulled to the nearest edge, a non-number is ignored (default 12).
 * Read on every call so a Render env change needs no restart of state.
 */
const BOOKING_WEEKS_DEFAULT = 12;
const BOOKING_WEEKS_MIN = 1;
const BOOKING_WEEKS_MAX = 26;
function bookingWeeksAhead() {
  const n = parseInt(process.env.BOOKING_WEEKS_AHEAD, 10);
  if (!Number.isFinite(n)) return BOOKING_WEEKS_DEFAULT;
  return Math.min(BOOKING_WEEKS_MAX, Math.max(BOOKING_WEEKS_MIN, n));
}

/**
 * Split [startMs, endMs) into contiguous, non-overlapping [startIso, endIso]
 * chunks of at most `maxDays` each (the last one shorter). Square allows one
 * availability search to span at most 32 days and one bookings list at most
 * 31 ("Max query range is 32 days" / "Time range can be at most 31 days in
 * length", both verified live), so a 12-week span is walked in 28-day steps:
 * the span is a whole number of weeks minus the 25h lead-in, and 28 divides
 * 7-day multiples, so the tail chunk is always ≥143h — never under the 24h
 * minimum a search must span (31-day steps left BOOKING_WEEKS_AHEAD=18 with
 * a 23h tail). PURE — exported for tests.
 */
const SQUARE_MAX_WINDOW_DAYS = 28;
function availabilityWindows(startMs, endMs, maxDays = SQUARE_MAX_WINDOW_DAYS) {
  const step = maxDays * 24 * 3600 * 1000;
  const out = [];
  for (let s = startMs; s < endMs; s += step) {
    const e = Math.min(s + step, endMs);
    out.push([new Date(s).toISOString(), new Date(e).toISOString()]);
  }
  return out;
}

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving order.
 * Rejects on the first failure (like Promise.all) — a partial calendar must
 * never be shown as if it were the whole one — and once one item has failed
 * no further item is started (the result is discarded anyway; during a
 * Square outage the remaining chunks would only add to the load).
 */
async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try { results[i] = await fn(items[i], i); } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Level 1 is active when the flag is on AND a consult service variation is configured. */
function squareCalendarEnabled() {
  return (process.env.USE_SQUARE_CALENDAR === '1' || process.env.USE_SQUARE_CALENDAR === 'true')
    && !!process.env.SQUARE_CONSULT_SERVICE_VARIATION_ID;
}

/**
 * Generate open consult slots. When the live-calendar flag is on, slots come
 * straight from the seller's real Square Appointments availability (Level 1);
 * otherwise from the static SLOT_TEMPLATE. Any Square error falls back to the
 * template so the booking page never goes dark.
 */
async function getAvailableSlots(tier, weeksAhead = bookingWeeksAhead(), teamMemberId, serviceVariationId) {
  if (squareCalendarEnabled()) {
    try {
      return await getSquareAvailableSlots(weeksAhead, teamMemberId, serviceVariationId);
    } catch (err) {
      console.warn(`[Booking] Square availability failed — falling back to static template: ${err.message}`);
    }
  }
  return getStaticAvailableSlots(tier, weeksAhead);
}

/**
 * Belt-and-braces buffer enforcement. Square's availability search SHOULD
 * already exclude booked time + the service's transition (buffer) time — but a
 * live probe (2026-07-29) caught it offering slots that overlap staff-created
 * ACCEPTED appointments (e.g. a slot at the exact start of an existing booking).
 * So we re-check every offered slot against the real Square booking list and
 * drop any that would collide with a same-team booking + its buffer.
 *
 * Occupancy model (matches Square's engine): an existing booking occupies
 * [start, start + duration + its transition_time); a new slot needs
 * [slotStart, slotStart + slotDuration + DEFAULT_TRANSITION_MIN) clear.
 * PURE — exported for tests.
 */
const DEFAULT_TRANSITION_MIN = 10; // the consult services' configured transition_time
const INACTIVE_BOOKING_STATUSES = new Set(['CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SELLER', 'DECLINED', 'NO_SHOW']);

// 30s micro-cache for the conflict re-check's booking list — one page view runs
// an availability search per duration option, all against the same calendar.
// Keyed by the view's full set of chunk windows (a 12-week span is three
// ≤28-day chunks, see availabilityWindows) and cached as ONE merged list, so
// a view's bookings are always a single coherent snapshot: chunk windows are
// cut from the requester's clock, and mixing one view's cached chunk with a
// later view's fresh neighbour would leave a seconds-wide seam between them
// that a booking could hide in. Bounded so a slow trickle of page views can't
// grow it. The in-flight promise is what's cached, so the per-duration
// searches of one page view (they run concurrently) share a single fetch; a
// failed fetch is evicted at once so the next view retries instead of
// skipping the re-check for 30s.
const _bookingsCache = new Map(); // key → { at, promise }
const BOOKINGS_CACHE_MS = 30 * 1000;
const BOOKINGS_CACHE_MAX = 12;
function listBookingsCached(squareBookings, windows) {
  const key = windows.map(([s, e]) => `${s.slice(0, 15)}|${e.slice(0, 15)}`).join(';'); // same request windows (minute granularity)
  const hit = _bookingsCache.get(key);
  if (hit && (Date.now() - hit.at) < BOOKINGS_CACHE_MS) return hit.promise;
  const promise = mapLimited(windows, 3, ([startAtIso, endAtIso]) => squareBookings.listBookings({ startAtIso, endAtIso }))
    .then((lists) => lists.flat());
  promise.catch(() => { if (_bookingsCache.get(key)?.promise === promise) _bookingsCache.delete(key); });
  _bookingsCache.delete(key);
  _bookingsCache.set(key, { at: Date.now(), promise });
  while (_bookingsCache.size > BOOKINGS_CACHE_MAX) _bookingsCache.delete(_bookingsCache.keys().next().value);
  return promise;
}

function dropBufferConflicts(slots, bookings) {
  const occupied = []; // { teamMemberId, startMs, endMs (incl. transition) }
  for (const b of bookings || []) {
    if (INACTIVE_BOOKING_STATUSES.has(b.status)) continue;
    const seg = (b.appointment_segments || [])[0] || {};
    const startMs = Date.parse(b.start_at);
    if (!Number.isFinite(startMs)) continue;
    const durMin   = seg.duration_minutes ?? 30;
    const transMin = b.transition_time_minutes ?? DEFAULT_TRANSITION_MIN;
    occupied.push({ teamMemberId: seg.team_member_id, startMs, endMs: startMs + (durMin + transMin) * 60000 });
  }
  if (!occupied.length) return { slots, dropped: 0 };

  const kept = [];
  let dropped = 0;
  for (const s of slots) {
    const sStart = Date.parse(s.startAt);
    const sEnd   = sStart + ((s.durationMinutes ?? 30) + DEFAULT_TRANSITION_MIN) * 60000;
    const clash = occupied.some((o) =>
      o.teamMemberId && s.teamMemberId && o.teamMemberId === s.teamMemberId &&
      sStart < o.endMs && sEnd > o.startMs);
    if (clash) { dropped++; continue; }
    kept.push(s);
  }
  return { slots: kept, dropped };
}

/**
 * Level 1: pull real open times from Square for the configured consult service.
 * Square already excludes conflicts on the real calendar; we additionally
 * (a) re-verify against the real booking list (see dropBufferConflicts) and
 * (b) subtract OUR own in-flight holds/bookings so two leads can't grab the
 * same time during the pay window (which Level 1 doesn't yet write back to Square).
 */
async function getSquareAvailableSlots(weeksAhead = bookingWeeksAhead(), teamMemberId, serviceVariationId, { excludeLeadId = '' } = {}) {
  const squareBookings = require('./squareBookingsService');
  const now = Date.now();
  const startAt = new Date(now + 25 * 3600 * 1000);                        // Square requires ≥24h
  const endAt = new Date(now + weeksAhead * 7 * 24 * 3600 * 1000);
  // Square caps one search at 32 days, so the span is walked in 28-day
  // chunks — at most 3 in flight per call (the route runs one call per
  // duration option, so a two-duration view has up to 6 searches out),
  // all-or-nothing: one failed chunk fails the search (the route then falls
  // back to the static template as a whole).
  const windows = availabilityWindows(startAt.getTime(), endAt.getTime());
  const chunks = await mapLimited(windows, 3, ([startAtIso, endAtIso]) => squareBookings.searchAvailability({
    // Per-duration variation (the client's booking-page choice) or the legacy env default.
    serviceVariationId: serviceVariationId || process.env.SQUARE_CONSULT_SERVICE_VARIATION_ID,
    // The assigned consultant (from routing) scopes the calendar; falls back to
    // the env default, then to any bookable staff on the service.
    teamMemberId: teamMemberId || process.env.SQUARE_CONSULT_TEAM_MEMBER_ID || undefined,
    startAtIso,
    endAtIso,
    pool: 'consult',
  }));
  // Merge in chunk order; a time offered on a chunk boundary by both sides
  // appears once; the page relies on date+time order. The staff member is
  // part of the key: with no team member pinned Square offers the same minute
  // once per bookable staff, and each must face the buffer filter on its own
  // (collapsing them would let staff A's booking hide staff B's free time).
  const slotKey = (s) => `${s.date} ${s.time} ${s.teamMemberId || ''}`;
  const seen = new Set();
  let slots = [];
  for (const s of chunks.flat()) {
    if (seen.has(slotKey(s))) continue;
    seen.add(slotKey(s));
    slots.push(s);
  }
  slots.sort((a, b) => slotKey(a).localeCompare(slotKey(b)));

  // Best-effort conflict re-check — a listBookings failure must never take the
  // booking page down; we just fall back to trusting Square's availability.
  // Micro-cached (30s): a page view now runs one search PER duration option,
  // and the booking list is identical across them. Listed per chunk (Square's
  // bookings list caps at 31 days too), merged into one snapshot per view,
  // then checked as one calendar.
  try {
    const bookings = await listBookingsCached(squareBookings, windows);
    const res = dropBufferConflicts(slots, bookings);
    if (res.dropped) console.warn(`[Booking] Dropped ${res.dropped} Square-offered slot(s) that collide with existing bookings + buffer`);
    slots = res.slots;
  } catch (err) {
    console.warn(`[Booking] Conflict re-check skipped (listBookings failed): ${err.message}`);
  }

  // Our own holds and bookings for THIS consultant (another consultant's hold
  // at the same minute does not take this one's time); the client's own hold
  // stays visible to them.
  const routing = require('../../config/consultantRouting');
  const cName = (Object.values(routing.CONSULTANTS || {}).find((c) => c.teamMemberId && c.teamMemberId === teamMemberId) || {}).name || '';
  const taken = takenSlotKeys(await readSlotClaims(), { consultant: cName, excludeLeadId });
  return slots.filter((s) => !taken.has(`${s.date} ${s.time}`));
}

/**
 * Static fallback: open slots from SLOT_TEMPLATE for the next `weeksAhead`
 * weeks, filtered to the lead's tier pools, excluding slots already held
 * (unexpired) or booked by any lead.
 */
async function getStaticAvailableSlots(tier, weeksAhead = bookingWeeksAhead(), { excludeLeadId = '' } = {}) {
  const pools = TIER_TO_POOLS[tier] || ['newClient'];
  const taken = takenSlotKeys(await readSlotClaims(), { excludeLeadId });   // one template for everyone: any claim blocks

  const slots = [];
  const today = new Date();
  const end = new Date(); end.setDate(end.getDate() + weeksAhead * 7);

  for (let d = new Date(today); d <= end; d.setDate(d.getDate() + 1)) {
    if (d <= today) continue;                 // future days only (skip today — TZ-safe for v1)
    const dayTemplate = SLOT_TEMPLATE[d.getDay()];
    if (!dayTemplate) continue;
    const dateStr = ymd(d);
    for (const pool of pools) {
      for (const time of (dayTemplate[pool] || [])) {
        const key = `${dateStr} ${time}`;
        if (taken.has(key)) continue;
        slots.push({ date: dateStr, time, pool });
      }
    }
  }
  return slots;
}

/** Collect slot keys ("YYYY-MM-DD HH:MM") already booked or held (unexpired). */
/**
 * Every lead that holds (unexpired) or has booked a consultation time — read
 * from the WHOLE Lead Board, page by page. (2026-10-14: the old read took only
 * the first 200 of ~680 rows and skipped the filter when it failed; two clients
 * got Fri 16 Oct 15:00 with Shermin because the first hold sat beyond row 200.)
 * @param {{ strict?: boolean }} [opts]  strict: a failed read THROWS — the hold
 *   step must never guess that a time is free. Otherwise the failure is logged
 *   and what was read is returned, so the booking page stays up (the hold step
 *   re-checks strictly).
 * @returns {Promise<Array<{ leadId: string, name: string, slot: string, consultant: string, status: 'Booked'|'Slot Held' }>>}
 */
async function readSlotClaims({ strict = false } = {}) {
  const C = require('../data/newLeadsBoard.json').columns;
  const { leadBoardId } = require('../../config/monday');
  const mondayApi = require('./mondayApi');
  const claims = [];
  // The booking page (not strict) reads the shared board snapshot — a whole-board
  // read per page view cost ~5 s — plus the holds this process made in the last
  // minutes (the snapshot may be a few minutes behind). The hold step itself is
  // strict: a fresh read of every row, at that moment.
  if (!strict) {
    try {
      const leads = await require('./leadSnapshot').leads();
      for (const l of leads) {
        const status = String(l.bookingStatus || '').trim();
        const slot = String(l.bookedSlot || '').trim();
        if (!slot) continue;
        const live = status === 'Booked' || (status === 'Slot Held' && l.slotHeldUntil && Date.parse(l.slotHeldUntil) > Date.now());
        if (live) claims.push({ leadId: String(l.id), name: String(l.fullName || l.name || ''), slot, consultant: String(l.assignedConsultant || '').trim(), status });
      }
      for (const [key, v] of _recentHolds) {
        if ((Date.now() - v.at) >= RECENT_HOLD_MS || claims.some((c) => c.leadId === v.leadId && c.slot === key.slice(key.indexOf('|') + 1))) continue;
        claims.push({ leadId: v.leadId, name: '', slot: key.slice(key.indexOf('|') + 1), consultant: key.slice(0, key.indexOf('|')), status: 'Slot Held' });
      }
      return claims;
    } catch (err) {
      console.warn(`[Booking] Reading held/booked times from the snapshot failed — showing times without our own holds filtered (the hold step re-checks): ${err.message}`);
      return claims;
    }
  }
  try {
    let cursor = null, pages = 0;
    do {
      const data = await mondayApi.query(
        `query($boardId: ID!, $cursor: String) {
           boards(ids: [$boardId]) {
             items_page(limit: 500, cursor: $cursor) {
               cursor
               items { id name column_values(ids: ["${C.bookedSlot}", "${C.slotHeldUntil}", "${C.bookingStatus}", "${C.assignedConsultant}"]) { id text } }
             }
           }
         }`,
        { boardId: String(leadBoardId), cursor }
      );
      const page = data?.boards?.[0]?.items_page;
      if (!page) throw new Error('the Lead Board could not be read');
      for (const it of page.items || []) {
        const cv = {}; (it.column_values || []).forEach((c) => { cv[c.id] = c.text || ''; });
        const status = cv[C.bookingStatus];
        const slot = String(cv[C.bookedSlot] || '').trim();          // "YYYY-MM-DD HH:MM" (or a hand-typed date)
        if (!slot) continue;
        const heldUntil = cv[C.slotHeldUntil];
        const live = status === 'Booked' || (status === 'Slot Held' && heldUntil && Date.parse(heldUntil) > Date.now());
        if (live) claims.push({ leadId: String(it.id), name: String(it.name || ''), slot, consultant: String(cv[C.assignedConsultant] || '').trim(), status });
      }
      cursor = page.cursor || null;
      if (++pages > 50) throw new Error('the Lead Board listing did not end');
    } while (cursor);
  } catch (err) {
    if (strict) throw err;
    console.warn(`[Booking] Reading held/booked times failed — showing times without our own holds filtered (the hold step re-checks): ${err.message}`);
  }
  return claims;
}

/**
 * The claims that take `slot` away from a client of `consultant`: another lead's
 * hold or booking at that minute for the same consultant. A claim with no
 * consultant recorded (a hand entry) blocks everyone, and so does every claim
 * when no consultant is asked (the one-template fallback). PURE.
 */
function claimsOnSlot(claims, slot, { consultant = '', excludeLeadId = '' } = {}) {
  const want = String(slot || '').trim();
  const me = String(excludeLeadId || '');
  return (claims || []).filter((c) => c.slot === want && (!me || c.leadId !== me)
    && (!consultant || !c.consultant || c.consultant === consultant));
}

/** The "YYYY-MM-DD HH:MM" times taken away from a client of `consultant`. PURE. */
function takenSlotKeys(claims, { consultant = '', excludeLeadId = '' } = {}) {
  const me = String(excludeLeadId || '');
  const out = new Set();
  for (const c of claims || []) {
    if (me && c.leadId === me) continue;
    if (consultant && c.consultant && c.consultant !== consultant) continue;
    out.add(c.slot);
  }
  return out;
}

// One check-and-hold at a time per consultant + time in this process, and the
// holds made in the last minutes remembered here — a Monday read straight after
// a write can lag, and two clients clicking the same time together must not
// both pass the check.
const _slotHoldLocks = new Map();     // key → Promise
const _recentHolds   = new Map();     // key → { leadId, at }
const RECENT_HOLD_MS = 5 * 60 * 1000;

/**
 * Hold a time ONLY if no other lead holds or has booked it for the same
 * consultant — checked against the whole board, strictly (a failed read
 * refuses: the client is asked to try again, never booked on a guess).
 * @returns {Promise<{ ok: true } | { ok: false, reason: 'taken'|'unverified', claim?: object }>}
 */
async function holdSlotIfFree(leadId, slotDate, slotTime, consultantName = '') {
  const slot = `${slotDate} ${slotTime}`;
  const consultant = String(consultantName || '').trim();
  const key = `${consultant}|${slot}`;
  while (_slotHoldLocks.has(key)) await _slotHoldLocks.get(key).catch(() => {});
  const run = (async () => {
    const recent = _recentHolds.get(key);
    if (recent && recent.leadId !== String(leadId) && (Date.now() - recent.at) < RECENT_HOLD_MS) {
      return { ok: false, reason: 'taken', claim: { leadId: recent.leadId, slot, consultant } };
    }
    let claims;
    try { claims = await readSlotClaims({ strict: true }); }
    catch (err) {
      console.warn(`[Booking] Could not confirm ${slot} is free for lead ${leadId} — refused, the client is asked to try again: ${err.message}`);
      return { ok: false, reason: 'unverified' };
    }
    const other = claimsOnSlot(claims, slot, { consultant, excludeLeadId: leadId });
    if (other.length) {
      console.warn(`[Booking] ${slot}${consultant ? ` (${consultant})` : ''} is already ${other[0].status === 'Booked' ? 'booked' : 'held'} by lead ${other[0].leadId} — lead ${leadId} asked to pick another time`);
      return { ok: false, reason: 'taken', claim: other[0] };
    }
    await holdSlot(leadId, slotDate, slotTime, consultant);
    // A lead holds one time at a time (holdSlot overwrites bookedSlot): the time
    // this client held before is free again — forget it, or the next client would
    // be refused a time the page offers them.
    for (const [k, v] of _recentHolds) if (v.leadId === String(leadId) && k !== key) _recentHolds.delete(k);
    _recentHolds.set(key, { leadId: String(leadId), at: Date.now() });
    return { ok: true };
  })();
  _slotHoldLocks.set(key, run);
  try { return await run; } finally { if (_slotHoldLocks.get(key) === run) _slotHoldLocks.delete(key); }
}

/** Tentatively reserve a slot with an expiry based on how far out it is.
 *  consultantName (optional) is written in the SAME write, so a hold never exists
 *  without its consultant — a hold with none blocks every consultant's clients. */
async function holdSlot(leadId, slotDate, slotTime, consultantName = '') {
  const dt = new Date(`${slotDate}T00:00:00`);
  const expHours = getExpirationHours(dt);
  const heldUntil = new Date(Date.now() + expHours * 3600 * 1000);

  // Stored as plain text (timezone-proof): bookedSlot = "YYYY-MM-DD HH:MM",
  // slotHeldUntil = ISO timestamp. Both round-trip exactly for matching/expiry.
  await leadService.updateLead(leadId, {
    bookingStatus: 'Slot Held',
    bookedSlot:    `${slotDate} ${slotTime}`,
    slotHeldUntil: heldUntil.toISOString(),
    ...(String(consultantName || '').trim() ? { assignedConsultant: String(consultantName).trim() } : {}),
  });
  require('./leadSnapshot').invalidate();
  console.log(`[Booking] Held ${slotDate} ${slotTime} for lead ${leadId} (expires in ${expHours}h)`);
}

/** Cron: release holds whose Slot Held Until has passed. */
async function releaseExpiredSlots() {
  const C = require('../data/newLeadsBoard.json').columns;
  const { leadBoardId } = require('../../config/monday');
  const mondayApi = require('./mondayApi');

  const data = await mondayApi.query(
    `query($boardId: ID!, $colId: String!, $val: String!) {
       items_page_by_column_values(limit: 200, board_id: $boardId, columns: [{ column_id: $colId, column_values: [$val] }]) {
         items { id column_values(ids: ["${C.slotHeldUntil}"]) { text } }
       }
     }`,
    { boardId: String(leadBoardId), colId: C.bookingStatus, val: 'Slot Held' }
  );
  const items = data?.items_page_by_column_values?.items || [];
  let released = 0;
  for (const it of items) {
    const heldUntil = it.column_values?.[0]?.text;
    if (heldUntil && new Date(heldUntil).getTime() < Date.now()) {
      // The list was read a moment ago: staff may have booked this client since
      // (the fee recorded with a booking — 2026-10-16). Never turn a Booked lead
      // back into Abandoned.
      const now = await leadService.getLead(it.id).catch(() => null);
      if (now && String(now.bookingStatus || '').trim() !== 'Slot Held') continue;
      // the client may have held a new time since the list was read
      if (now && now.slotHeldUntil && new Date(now.slotHeldUntil).getTime() >= Date.now()) continue;
      // Retire any outstanding INVOICE first — unlike a stale payment link
      // (inert), an unpaid invoice is a visible document the client could
      // still pay for a slot that no longer exists. Ordered BEFORE the status
      // flip because the next sweep only sees 'Slot Held' rows: flipping
      // first would make a failed cancel permanently unretryable. A cancel
      // failure still releases the slot (freeing it wins) but posts a LOUD
      // staff note carrying the invoice id, so it's fixable by hand.
      try {
        const l = now || await leadService.getLead(it.id);
        const opt = JSON.parse(l.consultOption || '{}');
        if (opt.invoiceId) {
          const r = await require('./squareInvoicesService').cancelInvoice(opt.invoiceId);
          console.log(`[SquareInv] Expired hold → invoice ${opt.invoiceId} ${r.status} (lead ${it.id})`);
        }
      } catch (e) {
        console.warn(`[SquareInv] invoice cleanup failed for expired lead ${it.id}: ${e.message}`);
        try {
          const l2 = await leadService.getLead(it.id).catch(() => null);
          const invId = l2 ? (JSON.parse(l2.consultOption || '{}').invoiceId || '') : '';
          await require('./mondayApi').query(
            `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
            { i: String(it.id), b: `⚠️ <b>Outstanding consultation invoice could not be auto-cancelled</b> when this slot hold expired${invId ? ` (invoice <code>${invId}</code>)` : ''}. Please cancel it in Square → Invoices so the client cannot pay for a released slot.` }
          );
        } catch (_) { /* the note is best-effort too */ }
      }
      // Re-checked right before the write: the invoice step above takes seconds.
      const last = await leadService.getLead(it.id).catch(() => null);
      if (last && String(last.bookingStatus || '').trim() !== 'Slot Held') continue;
      if (last && last.slotHeldUntil && new Date(last.slotHeldUntil).getTime() >= Date.now()) continue;
      await leadService.updateLead(it.id, { bookingStatus: 'Abandoned' });
      released++;
      require('./leadSnapshot').invalidate();
    }
  }
  if (released) console.log(`[Booking] Released ${released} expired slot hold(s)`);
}

/**
 * Create a Square payment link. Returns { url, orderId }.
 *  - `reference` overrides the payment note (default "<type>-<leadId>"); the
 *    webhook routes by it. Milestones pass "milestone-<leadId>-<index>".
 *  - `storeOrderId` (default true) writes the order id to the consult/retainer
 *    column; milestones pass false and store the id in their own JSON instead.
 */
/** Consultation payments as Square INVOICES (team request 2026-08-25) — gated
 * so the payment-link path stays one env change away as the fallback. */
function consultInvoicesEnabled() {
  return String(process.env.SQUARE_CONSULT_INVOICES || '') === '1';
}

/**
 * Invoice-based consultation checkout. Same contract as createCheckout —
 * returns { url } to redirect the paying client to — but the artifact is a
 * real Square Invoice (SHARE_MANUALLY + public payment page), so it appears
 * under the team's Invoices tab.
 *
 * Reuse/supersede: the deterministic bookingKey (lead+slot+duration+fee+tax)
 * identifies the checkout. A re-submit with the SAME key returns the same
 * invoice's URL; a CHANGED key (new slot/duration/tax) cancels the previous
 * unpaid invoice before issuing the new one — unlike a stale payment link,
 * a canceled invoice can never be paid, so the stale-tab double-pay class
 * dies here rather than in after-the-fact reconciliation.
 *
 * Any failure THROWS — the route falls back to the payment link so a client
 * can always pay.
 */
async function createConsultInvoiceCheckout({ lead, leadId, option, consultantName, slotDate, slotTime, taxPct, description }) {
  const sqInv = require('./squareInvoicesService');
  const bookingKey = `lead-${leadId}-${slotDate}-${slotTime}-${option.durationMin}-${option.feeCents}-t${taxPct}`.replace(/[^A-Za-z0-9_-]/g, '');

  // Stored on the lead inside consultOption (no new board column; the
  // reconciler's {...stored} spreads preserve extra keys).
  let stored = null;
  try { stored = JSON.parse(lead.consultOption || ''); } catch (_) { /* legacy */ }

  if (stored && stored.invoiceId) {
    // retrieveInvoice returns null ONLY for a true 404; every other failure
    // throws. Do NOT flatten errors here: minting a new invoice while the old
    // one's state is unknown is the double-charge path — a throw sends the
    // client to the payment-link fallback instead (they can still pay, and no
    // second invoice exists).
    const existing = await sqInv.retrieveInvoice(stored.invoiceId);
    if (existing) {
      if (existing.status === 'PAID') {
        // Webhook race: paid moments ago — the confirm path owns it; send the
        // client to their booking rather than a second payable artifact.
        const err = new Error('invoice already paid — booking confirm in flight');
        err.alreadyPaid = true;
        throw err;
      }
      if (['UNPAID', 'SCHEDULED', 'DRAFT'].includes(existing.status)) {
        if (stored.invoiceBookingKey === bookingKey && existing.public_url) {
          // Reuse — and RE-PERSIST the invoice identity: the route's option
          // persist a few lines earlier rewrote consultOption WITHOUT it, and
          // losing invoiceId kills the supersede/expiry/delete lifecycle.
          await leadService.updateLead(leadId, {
            consultOption: JSON.stringify({
              durationMin: option.durationMin, feeCents: option.feeCents, variationId: option.variationId,
              ...(consultantName ? { consultant: consultantName } : {}),
              invoiceId: existing.id, invoiceBookingKey: bookingKey,
            }),
          }).catch((e) => console.warn(`[SquareInv] reuse persist failed for ${leadId}: ${e.message}`));
          return { url: existing.public_url, invoiceId: existing.id, reused: true };
        }
        // Slot/duration/tax changed — retire the old artifact BEFORE minting
        // the new one, so no payable stale invoice survives. The cancel result
        // is AUTHORITATIVE: 'PAID' means the client paid while we looked —
        // stop, never mint a second payable invoice for a paid consultation.
        const cancelled = await sqInv.cancelInvoice(existing.id);
        if (['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(cancelled.status)) {
          const err = new Error('previous invoice was paid during re-submit — booking confirm in flight');
          err.alreadyPaid = true;
          throw err;
        }
        console.log(`[SquareInv] Superseded invoice ${existing.id} for lead ${leadId} (booking changed, ${cancelled.status})`);
      }
    }
  }

  const { invoiceId, orderId, publicUrl } = await sqInv.createConsultInvoice({
    leadId,
    amount: option.feeCents,
    taxPct,
    description,
    bookingKey,
    customer: {
      email: lead.email || undefined,
      fullName: lead.fullName || lead.name || undefined,
      phoneE164: lead.phone ? require('./squareBookingsService').toE164(lead.phone) : undefined,
    },
  });

  // Same column the webhook matches on for payment links — invoice payments
  // carry this order id too, so confirmation routing is unchanged.
  await leadService.updateLead(leadId, {
    squareConsultOrderId: orderId,
    consultOption: JSON.stringify({
      durationMin: option.durationMin, feeCents: option.feeCents, variationId: option.variationId,
      ...(consultantName ? { consultant: consultantName } : {}),
      invoiceId, invoiceBookingKey: bookingKey,
    }),
  }).catch((e) => console.error(`[SquareInv] order/invoice persist FAILED for ${leadId} (webhook falls back to order metadata): ${e.message}`));

  return { url: publicUrl, invoiceId };
}

async function createCheckout({ leadId, amount, description, type = 'lead', idempotencyKey, reference, storeOrderId = true, taxPct = 0 }) {
  const referenceId = reference || `${type}-${leadId}`;
  // A deterministic key (e.g. per lead+slot) makes Square return the SAME
  // payment link on a duplicate submit instead of minting a second payable
  // link; callers that don't pass one get a fresh random key, as before.
  const idemKey = String(idempotencyKey || `${referenceId}-${crypto.randomBytes(6).toString('hex')}`).slice(0, 45);
  const payload = { idempotency_key: idemKey, payment_note: referenceId };
  if (taxPct > 0) {
    // An order with an ADDITIVE order-scope tax: the checkout itemizes
    // "fee + HST (13%) = total" instead of quick_pay's flat single amount.
    payload.order = {
      location_id: process.env.SQUARE_LOCATION_ID,
      line_items: [{ name: description, quantity: '1', base_price_money: { amount, currency: 'CAD' } }],
      taxes: [{ uid: 'hst', name: `HST (${taxPct}%)`, type: 'ADDITIVE', percentage: String(taxPct), scope: 'ORDER' }],
    };
  } else {
    payload.quick_pay = {
      name: description,
      price_money: { amount, currency: 'CAD' },
      location_id: process.env.SQUARE_LOCATION_ID,
    };
  }
  const res = await axios.post(
    `${SQUARE_API_BASE}/v2/online-checkout/payment-links`,
    payload,
    { headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, 'Square-Version': SQUARE_VERSION, 'Content-Type': 'application/json' } }
  );

  const link = res.data.payment_link;
  const orderId = link.order_id;
  if (orderId && storeOrderId) {
    await leadService.updateLead(leadId, type === 'lead' ? { squareConsultOrderId: orderId } : { squareRetainerOrderId: orderId });
  }
  return { url: link.url, orderId: orderId || null };
}

/** Verify Square webhook HMAC signature (fail-closed, constant-time). */
/**
 * PURE — every public origin this app answers on, rendered as Square
 * notification URLs.
 *
 * Square signs (notificationUrl + body) with the EXACT URL configured on the
 * SUBSCRIPTION, which is independent of RENDER_URL. The app is reachable on
 * both the custom domain and the permanent .onrender.com one, so the webhook
 * accepts a signature computed over ANY of ours: otherwise pointing RENDER_URL
 * at the custom domain silently rejects every payment webhook until someone
 * also edits the Square subscription. The shared secret still gates the
 * request — this widens the URL, never the authentication.
 *
 * @param {object} env  defaults to process.env (injectable for tests)
 * @returns {string[]} de-duplicated candidate URLs, trailing slashes normalized
 */
function squareNotificationUrls(env = process.env) {
  return [...new Set(
    [env.SQUARE_NOTIFICATION_URL, env.RENDER_URL, 'https://tdot-automations.onrender.com']
      .filter(Boolean)
      .map((b) => `${String(b).replace(/\/+$/, '')}/webhook/square`)
  )];
}

function verifySquareSignature(rawBody, signature, notificationUrl) {
  const secret = process.env.SQUARE_WEBHOOK_SECRET;
  if (!secret) {
    // Fail CLOSED: an unset secret used to accept everything, turning this into
    // an unauthenticated "confirm any lead as Booked" endpoint. Reject instead;
    // the paymentReconciler poll is the backstop if the secret is ever missing.
    console.error('[Square] SQUARE_WEBHOOK_SECRET is not set — rejecting webhook (fail closed). Set it to accept Square payment webhooks.');
    return false;
  }
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(notificationUrl + rawBody).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  // Constant-time compare; unequal lengths can't match (and would throw).
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Entry point for POST /webhook/square. */
// Order ids proven foreign (no lead_id metadata) — skip re-probing per webhook.
const _webhookForeignOrders = new Set();

async function handleSquarePaymentWebhook(event) {
  if (event.type !== 'payment.created' && event.type !== 'payment.updated') return;
  const payment = event.data?.object?.payment;
  if (!payment || payment.status !== 'COMPLETED') return;

  const orderId = payment.order_id;
  const txnId   = payment.id;
  if (!orderId) { console.warn(`[Square] Payment ${txnId} has no order_id`); return; }

  // (Retainer + milestones are now collected by e-transfer, not Square, so there
  // is no milestone-note branch here anymore — those are reconciled manually.)

  // The amount actually charged — with per-duration pricing this is the MONEY
  // truth the recorded option must match (see reconcileConsultOptionWithPayment).
  const amountCents = Number(payment.amount_money && payment.amount_money.amount);

  // Route by which lead+column holds this order id.
  const C = require('../data/newLeadsBoard.json').columns;
  const consultLead  = await leadService.findByColumnValue('squareConsultOrderId', orderId);
  if (consultLead) return confirmSlot(consultLead.id, txnId, undefined, amountCents);

  const retainerLead = await leadService.findByColumnValue('squareRetainerOrderId', orderId);
  if (retainerLead) return require('./paymentService').onSquareRetainerPaymentReceived(event);

  // Fallback: the stored order id can be lost/overwritten (e.g. two links
  // issued by racing instances during a deploy, or a client paying a STALE
  // per-duration link after re-submitting with a different duration). Our
  // checkout sets the Square payment note to the reference id ("lead-<id>" /
  // "retainer-<id>") — route by it so a real payment is never dropped.
  const ref = String(payment.note || '').match(/^(lead|retainer)-(\d+)$/);
  if (ref) {
    console.warn(`[Square] Order ${orderId} not matched by order id — routing via payment note "${payment.note}"`);
    if (ref[1] === 'lead') return confirmSlot(ref[2], txnId, undefined, amountCents);
    return require('./paymentService').onSquareRetainerPaymentReceived(event, { fallbackLeadId: ref[2] });
  }

  // Last resort — invoice payments carry Square's own note (not "lead-<id>"),
  // so their net is the lead_id we stamp on the ORDER's metadata at creation.
  // Foreign orders (POS sales, the team's manual invoices) are remembered so
  // each costs ONE lookup per process; transient errors are NOT cached (the
  // webhook retry / reconciler gets another chance).
  if (!_webhookForeignOrders.has(orderId)) {
    try {
      const metaLeadId = await require('./squareInvoicesService').retrieveOrderLeadMeta(orderId);
      if (metaLeadId) {
        console.warn(`[Square] Order ${orderId} routed via order metadata → lead ${metaLeadId}`);
        return confirmSlot(metaLeadId, txnId, undefined, amountCents);
      }
      if (_webhookForeignOrders.size > 5000) _webhookForeignOrders.clear();
      _webhookForeignOrders.add(orderId);
    } catch (_) { /* transient — retried on the webhook retry / reconciler sweep */ }
  }

  console.warn(`[Square] Order ${orderId} (txn ${txnId}) not matched to any lead`);
}

/**
 * MONEY invariant: the option recorded on the lead (and everything downstream —
 * the Square appointment's variation/duration, the Teams meeting length, the
 * consult agreement's "amount paid", KPI revenue) must reflect what the client
 * ACTUALLY paid. A client can pay a STALE payment link (submit 45-min → back →
 * submit 30-min → pay the still-open 45-min tab), so the paid amount is the
 * source of truth: when it maps to a different option of the routed consultant,
 * the stored option is corrected before the booking confirms. A paid amount
 * matching NO option (legacy flat-fee links) keeps the stored/env behavior but
 * posts a loud staff note to verify the duration with the client.
 */
async function reconcileConsultOptionWithPayment(lead, paidCents) {
  let stored = null;
  try { stored = JSON.parse(lead.consultOption || ''); } catch (_) { /* legacy */ }
  // A payment matches an option at its pre-tax fee (links issued before HST,
  // 2026-08-14) OR at fee + HST (links issued after) — both eras stay valid.
  const matchesFee = (feeCents) => paidCents === Number(feeCents) || paidCents === consultTotalWithTax(feeCents);
  if (stored && matchesFee(stored.feeCents)) {
    // Recorded option is right — just remember the ACTUAL total collected
    // (the consult agreement states the amount paid; $226 must not print $200).
    const next = JSON.stringify({ ...stored, paidCents });
    if (Number(stored.paidCents) !== paidCents) {
      await leadService.updateLead(lead.id, { consultOption: next });
    }
    return next;
  }

  const routing = require('../../config/consultantRouting');
  const prices = require('./consultPriceService');
  const consultant = routing.resolveConsultant(lead);   // pinned override wins (2026-08-17)
  // A payment at the live price, the listed price, a price read earlier (it changed in Square
  // between the quote and the payment), or a FORMER rate — only for a lead that existed
  // while that rate could still be quoted — names its option (2026-11-05). The fee recorded
  // is the fee the client PAID (pre-tax), never today's price.
  // The lead's creation day in TORONTO (Monday's created_at is UTC; `until` is a Toronto date).
  const leadDay = lead.createdAt ? require('../utils/torontoTime').torontoDay(lead.createdAt) : '';
  const formerFor = (o) => (o.formerRates || []).filter((r) => !leadDay || leadDay <= String(r.until || '')).map((r) => r.cents);
  const candidates = routing.consultOptionsFor(consultant)
    .map((o) => ({ option: o, feeCents: prices.knownFeesFor(o.variationId, o.listFeeCents || o.feeCents, formerFor(o)).find(matchesFee) }))
    .filter((c) => c.feeCents != null);
  const $ = (c) => `$${(c / 100).toFixed(2)}`;
  const write = async (next) => { await leadService.updateLead(lead.id, { consultOption: next }); return next; };
  if (candidates.length === 1) {
    const { option: paidOption, feeCents } = candidates[0];
    console.warn(`[Booking] Lead ${lead.id}: paid ${paidCents}c = the ${paidOption.durationMin}-min option at ${feeCents}c — recorded option corrected (was ${stored ? `${stored.durationMin}min/${stored.feeCents}c` : 'none'})`);
    return write(JSON.stringify({ durationMin: paidOption.durationMin, feeCents, variationId: paidOption.variationId, consultant: consultant.name, paidCents }));
  } else if (candidates.length > 1) {
    // The amount names more than one option (the old 45-min rate equals today's 30-min rate).
    // The length is never guessed: the client's recorded choice stays when it is one of them;
    // without a recorded choice the consultant's default is recorded PROVISIONALLY; either way
    // staff are asked. The fee paid is certain when every candidate matched the same figure.
    const fees = [...new Set(candidates.map((c) => c.feeCents))];
    const names = candidates.map((c) => `${c.option.durationMin} minutes (${$(c.feeCents)} + HST)`).join(' or ');
    const mine = stored && candidates.find((c) => String(c.option.variationId) === String(stored.variationId) || c.option.durationMin === Number(stored.durationMin));
    let next = null, recordedAs = '';
    if (stored) {
      const fee = mine ? mine.feeCents : (fees.length === 1 ? fees[0] : Number(stored.feeCents));
      next = JSON.stringify({ ...stored, feeCents: fee, paidCents });
      recordedAs = `the recorded booking choice, <b>${stored.durationMin} minutes</b>, is kept${Number(stored.feeCents) !== fee ? ` (fee recorded as ${$(fee)}, the one paid)` : ''}`;
    } else if (fees.length === 1) {
      const pick = candidates.find((c) => c.option.default) || candidates[0];
      next = JSON.stringify({ durationMin: pick.option.durationMin, feeCents: fees[0], variationId: pick.option.variationId, consultant: consultant.name, paidCents, provisional: true });
      recordedAs = `no booking choice was recorded, so it is recorded as <b>${pick.option.durationMin} minutes</b> for now`;
    } else {
      recordedAs = 'no booking choice was recorded';
    }
    console.warn(`[Booking] Lead ${lead.id}: paid ${paidCents}c could be ${names} — ${recordedAs.replace(/<\/?b>/g, '')}, flagging staff`);
    await postInviteNote(lead.id,
      `⚠️ <b>Consultation length needs a look:</b> the client paid <b>${$(paidCents)}</b>, which could be ${names} — ${recordedAs}. ` +
      'Please confirm the intended length with the client and adjust the Square appointment and the agreement if needed.').catch(() => {});
    if (next && next !== JSON.stringify(stored)) return write(next);
    return next || undefined;
  } else if (stored) {
    console.warn(`[Booking] Lead ${lead.id}: paid ${paidCents}c matches NO option (stored ${stored.durationMin}min/${stored.feeCents}c) — keeping stored, flagging staff`);
    await postInviteNote(lead.id,
      `⚠️ <b>Consultation payment amount needs a look:</b> the client paid <b>$${(paidCents / 100).toFixed(2)}</b>, ` +
      `but the recorded booking choice is <b>${stored.durationMin} minutes ($${(Number(stored.feeCents) / 100).toFixed(2)} + HST)</b>. ` +
      `Please confirm the intended duration with the client and adjust the Square appointment if needed.`).catch(() => {});
  }
}

// One confirmation at a time per lead in this process, and the ones done in the
// last minutes remembered: two Square deliveries for one payment (or the 5-min
// reconciler overlapping the webhook) must not both get past the "Booked" check
// while a Monday read still lags the write — that made two Teams meetings.
const _confirmInFlight = new Map();   // leadId → Promise
const _recentConfirm   = new Map();   // leadId → { txnId, at }
const RECENT_CONFIRM_MS = 15 * 60 * 1000;

/** Best-effort note on a lead (never blocks the booking flow). */
async function postBookingNote(leadId, body) {
  try {
    await require('./mondayApi').query(
      `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
      { i: String(leadId), b: body });
  } catch (e) { console.error(`[Booking] staff note failed for ${leadId}: ${e.message}`); }
}
const escNote = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// A payment that arrived on a CANCELLED consultation, already said in a staff note: payment id → true.
// In memory only (the note names no payment id, so it cannot be found again): the note is posted once per
// payment while the app runs, and at most once more after a restart. The payment sweep asks this too.
const _cancelledPaymentNoted = new Set();
const cancelledPaymentNoted = (txnId) => _cancelledPaymentNoted.has(String(txnId || ''));
/** How staff book a cancelled client again — the same words everywhere (consultAutoCancelRules.rebookWords). */
const rebookWords = () => require('./consultAutoCancelRules').rebookWords({ directOn: require('../utils/directConsult').usableBySomebody() });

/**
 * The consultation is paid (online, by invoice, or free by config): the person gets
 * their client account and Client ID (decision 6). In the background — the booking
 * never waits for it or sees it fail; CLIENT_IDS off = nothing happens.
 */
function paidConsultationAccount(leadId, lead) {
  try { require('./clientAccountService').queueConsultationPaid(leadId, { lead: lead || null, via: 'paid online' }); }
  catch (err) { console.warn(`[Booking] client account step not started for ${leadId}: ${err.message}`); }
}

/**
 * The consultation option with bookedAt (now) added: the stored value spread first, the reconciled one (if any) over
 * it, so no key is ever dropped. '' when there is nothing safe to write: a stored option that is not a JSON object
 * (and no reconciled one) is never replaced.
 */
function withBookedAt(storedRaw, reconciledRaw, now = new Date()) {
  const parse = (raw) => {
    const t = String(raw == null ? '' : raw).trim();
    if (!t) return {};
    try { const o = JSON.parse(t); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : null; } catch (_) { return null; }
  };
  const stored = parse(storedRaw), rec = parse(reconciledRaw);
  if (rec === null || (stored === null && !String(reconciledRaw || '').trim())) return '';
  return JSON.stringify({ ...(stored || {}), ...(rec || {}), bookedAt: now.toISOString() });
}

/** Mark a booking confirmed after the consultation fee is paid. */
async function confirmSlot(leadId, txnId, meetingType, amountCents) {
  const key = String(leadId);
  while (_confirmInFlight.has(key)) await _confirmInFlight.get(key).catch(() => {});
  const p = _confirmSlot(key, txnId, meetingType, amountCents);
  _confirmInFlight.set(key, p);
  try { return await p; } finally { if (_confirmInFlight.get(key) === p) _confirmInFlight.delete(key); }
}

async function _confirmSlot(leadId, txnId, meetingType, amountCents) {
  const lead = await leadService.getLead(leadId);
  // A CANCELLED consultation is never booked again by a payment. The payment it was booked with, replayed
  // (a webhook retry, the payment sweep) = nothing to do. A DIFFERENT payment (an old pay link, a second
  // tab) is money for a consultation that does not exist: staff are told once, and nothing is booked.
  if (lead && String(lead.bookingStatus || '').trim() === 'Cancelled') {
    const mine = String(txnId || '');
    const was = _recentConfirm.get(leadId);
    if (!mine || mine === 'free-config' || mine === String(lead.squareConsultTxnId || '').trim() || (was && mine === String(was.txnId || ''))) {
      console.log(`[Booking] Payment replay on cancelled consultation — lead ${leadId} left as it is`);
      return;
    }
    if (_cancelledPaymentNoted.has(mine)) return;
    const paid = Number.isFinite(amountCents) && amountCents > 0 ? ` of $${(amountCents / 100).toFixed(2)}` : '';
    console.warn(`[Booking] Payment${paid} on CANCELLED consultation — lead ${leadId}; not booked again, telling staff`);
    try {
      await require('./mondayApi').query(
        `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
        { i: String(leadId), b: `🚨 <b>Payment received on a cancelled consultation</b> — a new payment${paid} arrived after this consultation was cancelled. The booking was NOT made again. Refund it in Square, or book the client again by hand. ${escNote(rebookWords())}` });
      if (_cancelledPaymentNoted.size > 2000) _cancelledPaymentNoted.clear();   // bounded
      _cancelledPaymentNoted.add(mine);   // said: not again for this payment (a failed note is tried again at the next sweep)
    } catch (e) { console.error(`[Booking] cancelled-consultation payment note failed for ${leadId}: ${e.message}`); }
    return;
  }
  const recent = _recentConfirm.get(leadId);
  const recentTxn = (recent && (Date.now() - recent.at) < RECENT_CONFIRM_MS) ? recent.txnId : '';
  if ((lead && lead.bookingStatus === 'Booked') || recentTxn) {
    // Same txn replayed (webhook retries) = benign. A DIFFERENT completed
    // payment on an already-booked lead is a probable DOUBLE PAYMENT — the
    // stale-tab / outstanding-invoice class. Never absorb it silently: the
    // client's money deserves a loud staff note ('verify and refund').
    const knownTxn = String((lead && lead.squareConsultTxnId) || '').trim() || recentTxn;
    const paid = Number.isFinite(amountCents) ? ` for $${(amountCents / 100).toFixed(2)}` : '';
    if (txnId && knownTxn && txnId !== knownTxn && txnId !== 'free-config') {
      console.warn(`[Booking] SECOND payment ${txnId}${paid} on already-booked lead ${leadId} (first: ${knownTxn}) — flagging for staff`);
      try {
        await require('./mondayApi').query(
          `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
          { i: String(leadId), b: `🚨 <b>Possible DOUBLE PAYMENT on the consultation</b> — a second completed Square payment (<code>${txnId}</code>${paid}) arrived for a booking already paid by <code>${knownTxn}</code>. Please verify in Square and refund the duplicate if confirmed.` }
        );
      } catch (e) { console.error(`[Booking] double-payment staff note failed for ${leadId}: ${e.message}`); }
    } else if (txnId && !knownTxn && txnId !== 'free-config') {
      // The booking was set to "Booked" BY HAND while the app's payment link was
      // still open, and the client has now paid it (2026-10-14: about half of all
      // bookings are set by hand). Record the payment and say so. The automatic
      // steps (meeting link, Square appointment, package) are NOT run now — a
      // hand booking may already have its own, and a second one would confuse
      // the client.
      if (Number.isFinite(amountCents) && amountCents > 0) {
        try { await reconcileConsultOptionWithPayment(lead, amountCents); }
        catch (err) { console.warn(`[Booking] consultOption reconcile failed for ${leadId}: ${err.message}`); }
      }
      await leadService.updateLead(leadId, { squareConsultTxnId: txnId });
      _recentConfirm.set(leadId, { txnId: String(txnId), at: Date.now() });
      paidConsultationAccount(leadId, lead);
      console.warn(`[Booking] Payment ${txnId}${paid} on lead ${leadId}, which was set to Booked by hand — recorded, staff told`);
      const slot = String(lead.bookedSlot || '').trim();
      // Staff had already recorded this fee (cash / e-transfer / waived): the client
      // may have paid twice. Nothing automatic runs here either.
      const staffRec = require('./consultPaymentService').parseConsultPayment(lead);
      if (staffRec) {
        const sentPkg = staffRec.package === 'send' && require('./consultationService').packageAlreadySent(lead);
        await postBookingNote(leadId,
          `🚨 <b>Possible DOUBLE PAYMENT on the consultation</b> — a Square payment <code>${escNote(txnId)}</code>${escNote(paid)} arrived online, but staff had already recorded this fee: ${escNote(require('./consultPaymentService').describe(staffRec))}. ` +
          `If both were paid, refund one in Square (the staff record stays as the history). The booking${slot ? ` (${escNote(slot)})` : ''} is unchanged.` +
          (sentPkg ? '' : ' If the client has not had the consultation package, use "Review &amp; send" on the consultation page.'));
        return;
      }
      await postBookingNote(leadId,
        `💳 <b>Consultation payment received on a booking set to "Booked" by hand</b>${escNote(paid)} — Square payment <code>${escNote(txnId)}</code>. ` +
        `Because the booking was set by hand, the app's automatic steps did NOT run for it: no meeting link, no Square appointment and no consultation package were created. ` +
        `Please check the time${slot ? ` (${escNote(slot)})` : ''} and the Square calendar, and use "Review &amp; send" on the consultation page if the client has not had the package.`);
    } else {
      console.log(`[Booking] Lead ${leadId} already booked — skipping (idempotent)`);
      // The same payment again (a webhook retry, the reconciler): the client account
      // step is run again too — it reuses what the first run made, and finishes what
      // a failure there left undone.
      if (txnId && txnId === knownTxn) paidConsultationAccount(leadId, lead);
    }
    return;
  }
  // Staff had already recorded this fee another way (cash / e-transfer / waived)
  // and the client has now paid online as well: flag it (the booking goes ahead).
  const staffRecOnline = lead ? require('./consultPaymentService').parseConsultPayment(lead) : null;
  if (staffRecOnline && txnId && txnId !== 'free-config') {
    await postBookingNote(leadId,
      `🚨 <b>Possible DOUBLE PAYMENT on the consultation</b> — the client paid online (Square payment <code>${escNote(txnId)}</code>), but staff had already recorded this fee: ${escNote(require('./consultPaymentService').describe(staffRecOnline))}. If both were paid, refund one in Square.`)
      .catch(() => {});
  }
  // The hold had run out (Abandoned) and the client paid an old link anyway:
  // the time was released and may have been given to someone else.
  const wasAbandoned = !!lead && lead.bookingStatus === 'Abandoned';
  // Align the recorded option with the amount actually paid BEFORE anything
  // downstream reads it — and hand it on, since a re-read may not show it yet.
  // Best-effort — a reconcile failure must not lose a real payment.
  let consultOption = '';
  if (lead && Number.isFinite(amountCents) && amountCents > 0) {
    try { consultOption = (await reconcileConsultOptionWithPayment(lead, amountCents)) || ''; }
    catch (err) { console.warn(`[Booking] consultOption reconcile failed for ${leadId}: ${err.message}`); }
  }
  // "Booked on" (2026-12-23): the exact booking moment, kept in the consultation option in the SAME write that sets
  // Booked — no new Monday column. Every key already there stays (the open invoice id, the meeting stamp …): the
  // value read is spread first and the reconciled one over it. A stored option that is not JSON is left as it is.
  const bookedOption = withBookedAt(lead && lead.consultOption, consultOption);
  if (bookedOption) consultOption = bookedOption;
  await leadService.updateLead(leadId, {
    bookingStatus:      'Booked',
    squareConsultTxnId: txnId,
    conversionStatus:   'Booked',
    ...(bookedOption ? { consultOption: bookedOption } : {}),
  });
  _recentConfirm.set(leadId, { txnId: String(txnId || ''), at: Date.now() });
  require('./leadSnapshot').invalidate();   // the Consultations tab must show the booking on its next load
  console.log(`[Booking] Confirmed booking for lead ${leadId} (txn ${txnId})`);
  paidConsultationAccount(leadId, lead);

  // Two clients booked for the same time with the same consultant? The hold
  // check makes it rare; a hand booking or a late payment can still collide.
  // Said on BOTH leads, whatever the package switch says.
  let slotClash = [];
  const slot = String((lead && lead.bookedSlot) || '').trim();
  if (slot) {
    // The same consultant the hold step judged by: the saved one, else the routing
    // (a blank cell must not make every consultant's client at that minute a clash).
    let consultant = String(lead.assignedConsultant || '').trim();
    if (!consultant) { try { consultant = String(require('../../config/consultantRouting').resolveConsultant(lead).name || ''); } catch (_) { /* none */ } }
    try {
      slotClash = claimsOnSlot(await readSlotClaims(), slot, { consultant, excludeLeadId: leadId }).filter((c) => c.status === 'Booked');
    } catch (err) { console.warn(`[Booking] same-time check failed for ${leadId}: ${err.message}`); }
    if (slotClash.length) {
      const who = consultant || 'the consultant';
      const others = slotClash.map((c) => `${escNote(c.name || 'a client')} (lead ${escNote(c.leadId)})`).join(', ');
      console.warn(`[Booking] Lead ${leadId} paid for ${slot} (${who}) — already booked by ${slotClash.map((c) => c.leadId).join(', ')}`);
      await postBookingNote(leadId,
        `🚨 <b>Two clients are booked for the same time</b> — ${escNote(slot)} with ${escNote(who)}: this client has just paid, and ${others} ${slotClash.length > 1 ? 'are' : 'is'} already booked. Please contact one of them to move the time.`);
      for (const c of slotClash) {
        await postBookingNote(c.leadId,
          `🚨 <b>Two clients are booked for the same time</b> — ${escNote(slot)} with ${escNote(who)}: ${escNote((lead && lead.fullName) || 'another client')} (lead ${escNote(leadId)}) has just paid for the same time. Please contact one of them to move the time.`);
      }
    }
  }
  if (wasAbandoned) {
    await postBookingNote(leadId,
      `💳 <b>Paid after the slot hold had expired</b> — the time${slot ? ` (${escNote(slot)})` : ''} was released when the hold ran out, and the client paid afterwards. Please confirm the time with the client before the consultation.`);
  }

  // Hook for WS4 (Zoom + invite). Safe no-op until consultationService exists.
  try {
    const consultationService = require('./consultationService');
    if (consultationService.onSlotConfirmed) {
      await consultationService.onSlotConfirmed(leadId, meetingType, {
        consultOption, wasAbandoned, slotClash: slotClash.map((c) => c.leadId),
      });
    }
  } catch (_) { /* WS4 not built yet */ }
}

/**
 * Email the client their personal booking link. Staff-triggered only: the
 * portal (Leads / Consultations detail) or the board's "Booking Invite"
 * column flips to "Send" → the Monday webhook calls this with force:true
 * (a deliberate flip IS the intent, so re-sends are allowed). There is no
 * auto-send at intake — the intake submission gets an acknowledgment email
 * instead, and staff personalize this invite's body (lead.inviteMessage)
 * before sending.
 * The already-Sent guard below only applies to force:false callers (none
 * today) — a redelivered "Send" webhook still carries force:true, so exact
 * webhook redelivery can duplicate the email; acceptable for a staff action.
 *
 * @param {string} leadId
 * @param {{ force?: boolean }} [opts]  force skips the already-Sent guard.
 */
/** Best-effort staff-visible note on the lead (never blocks the send flow). */
async function postInviteNote(leadId, body) {
  try {
    await require('./mondayApi').query(
      `mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }`,
      { id: String(leadId), b: body }
    );
  } catch (err) { console.warn(`[Booking] invite note failed for ${leadId}: ${err.message}`); }
}

/**
 * The client's personal booking link — the booking invite and its two
 * reminders (bookingRemindersService) send the same one.
 */
function bookingUrl(leadId, token) {
  const base = String(process.env.RENDER_URL || 'https://tdot-automations.onrender.com').replace(/\/+$/, '');
  return `${base}/book/${leadId}?t=${encodeURIComponent(token)}`;
}

/**
 * The fee sentence of the booking emails: the ROUTED consultant's real pricing
 * (per-duration options), not the flat env fee — the booking page will offer
 * exactly these. '' when nothing is priced.
 */
function inviteFeeLine(lead) {
  let feeLine = '';
  try {
    const routing = require('../../config/consultantRouting');
    const opts = routing.consultOptionsFor(routing.resolveConsultant(lead));   // invite quotes the PINNED consultant's fees
    const cad = (c) => (c / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' });
    const priced = opts.filter((o) => o.feeCents > 0);
    // Totals shown WITH HST (team feedback 2026-08-13: a client charged $226
    // must never have been told "$200" with no mention of tax) — EXCEPT for
    // clients outside Canada, who are HST-exempt (Melanie, 2026-08-24).
    const leadPct = consultHstPctForLead(lead);
    const hst = leadPct > 0 ? ' (incl. HST)' : '';
    if (priced.length > 1) {
      feeLine = `The consultation fee is ${priced.map((o) => `<b>${cad(consultTotalWithTaxForLead(o.feeCents, lead))}</b>${hst} for ${o.durationMin} minutes`).join(' or ')}, payable securely online when you book.`;
    } else if (priced.length === 1) {
      feeLine = `The consultation fee is <b>${cad(consultTotalWithTaxForLead(priced[0].feeCents, lead))}</b>${hst}, payable securely online when you book.`;
    }
  } catch (_) {
    if (CONSULT_FEE_CENTS > 0) feeLine = `The consultation fee is <b>${(consultTotalWithTaxForLead(CONSULT_FEE_CENTS, lead) / 100).toLocaleString('en-CA', { style: 'currency', currency: 'CAD' })}</b>${consultHstPctForLead(lead) > 0 ? ' (incl. HST)' : ''}, payable securely online when you book.`;
  }
  return feeLine;
}

/**
 * The booking emails' layout (invite + reminders). `first` is already escaped;
 * `bodyHtml` is ready HTML; `heading` is plain text.
 */
function bookingEmailHtml({ heading, first, bodyHtml, url, feeLine }) {
  const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');
  return `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
        <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
          <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">${escNote(heading)}</h1></div>
        <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
          <p>Hi ${first},</p>
          ${bodyHtml}
          <p><a href="${url}" style="display:inline-block;background:${BRAND.primary};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none">Choose your consultation time</a></p>
          <p>You'll see our real-time availability and can pick whatever works for you. ${feeLine}</p>
          <p style="color:${BRAND.mutedOnLight};font-size:13px;margin-top:24px">This link is personal to you — please don't share it.</p>
          ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '16px 0 0' })}
        </div></div>`;
}

async function sendBookingInvite(leadId, { force = false } = {}) {
  const lead = await leadService.getLead(leadId);
  if (!lead) return;
  if (!lead.email) {
    console.warn(`[Booking] Invite skipped for ${leadId}: no email`);
    // The board-column path can reach this with no portal feedback — tell staff.
    await postInviteNote(leadId, '⚠️ <b>Booking invite NOT sent</b> — this lead has no email address on file. Add one, then flip Booking Invite to "Send" again.');
    return;
  }
  if (lead.bookingStatus === 'Booked') {
    console.log(`[Booking] Invite skipped for ${leadId}: already booked`);
    return;
  }
  if (String(lead.bookingStatus || '').trim() === 'Cancelled') {
    // The booking link of a cancelled consultation is closed (/book): an invite would send the client to a dead end.
    console.log(`[Booking] Invite skipped for ${leadId}: the consultation was cancelled`);
    await postInviteNote(leadId, `⚠️ <b>Booking invite NOT sent</b> — this consultation was cancelled and the client's booking link is closed. ${escNote(rebookWords())}`);
    return;
  }
  if (!force && lead.bookingInvite === 'Sent') {
    console.log(`[Booking] Invite skipped for ${leadId}: already sent`);
    return;
  }

  const leadTokenService = require('./leadTokenService');
  const token = lead.leadToken || await leadTokenService.ensureToken(leadId);
  const url = bookingUrl(leadId, token);

  const microsoftMail = require('./microsoftMailService');
  const esc = escNote;
  const first = esc(String(lead.fullName || 'there').split(' ')[0]);
  await require('./consultPriceService').ensureFresh({ reason: 'booking invite' });   // the fee quoted is Square's current price
  const feeLine = inviteFeeLine(lead);

  // Body: the saved draft (the standard compliance-safe paragraph, possibly
  // staff-edited on the portal Leads tab) when set; otherwise the SAME standard
  // paragraph built fresh — per the 2026-07-31 directive the invite carries NO
  // case-condition commentary, hopeful thoughts, or promises in either path.
  // '[cleared]' is the staff-cleared sentinel (consultantPortalService
  // .saveInviteMessage) — it means "use the standard paragraph".
  const rawMsg = String(lead.inviteMessage || '').trim();
  const custom = rawMsg === '[cleared]' ? '' : rawMsg;
  const standardBody = await leadService.generateInviteMessage(lead);
  const bodyHtml = (custom || standardBody)
    .split(/\n\s*\n/).map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');

  // Send FIRST, stamp after — the Leads UI treats "Sent + date" as authoritative,
  // so it must never assert a send that failed. (The old mark-Sent-first ordering
  // existed for a webhook-redelivery dedup that force:true made unreachable.)
  try {
    await microsoftMail.sendEmail({
      to: lead.email,
      subject: 'Book your consultation with TDOT Immigration',
      html: bookingEmailHtml({ heading: 'Book your consultation', first, bodyHtml, url, feeLine }),
      replyTo: require('../utils/clientContact').CLIENT_REPLY_TO,
      tag: { leadId, kind: 'booking-invite' },
    });
  } catch (err) {
    console.error(`[Booking] Invite email FAILED for ${leadId}: ${err.message}`);
    // Mark the column 'Failed' — a retry then writes 'Send' as a REAL label
    // transition, which reliably re-fires the Monday webhook (a same-value
    // 'Send'→'Send' write may not). Best-effort: the loud note is the backstop.
    await leadService.updateLead(leadId, { bookingInvite: 'Failed' }).catch((e) =>
      console.error(`[Booking] Could not mark invite Failed for ${leadId}: ${e.message}`));
    await postInviteNote(leadId, `⚠️ <b>Booking invite email FAILED to send</b> — please retry from the portal (or set Booking Invite to "Send" on the board). Error: ${String(err.message || err).slice(0, 200)}`);
    return;
  }

  // Stamp Sent + WHEN (Toronto date, matching how the portal displays lead
  // times). The email IS out at this point — if the stamp write fails, the
  // board would say "not sent" while the client already has the email, and the
  // natural staff reaction (resend) double-emails them. So: retry once, and on
  // persistent failure warn loudly instead of staying silent.
  const sentDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  try {
    await leadService.updateLead(leadId, { bookingInvite: 'Sent', inviteSentAt: sentDate });
  } catch (err) {
    console.error(`[Booking] Sent-stamp failed for ${leadId} (retrying once): ${err.message}`);
    try {
      await leadService.updateLead(leadId, { bookingInvite: 'Sent', inviteSentAt: sentDate });
    } catch (err2) {
      console.error(`[Booking] Sent-stamp retry failed for ${leadId}: ${err2.message}`);
      await postInviteNote(leadId, `⚠️ <b>Booking invite email WAS DELIVERED to the client</b>, but stamping it "Sent" on this lead failed twice. <b>Do NOT resend.</b> Please set Booking Invite to "Sent" manually.`).catch(() => {});
      return;
    }
  }
  await postInviteNote(leadId, `📧 <b>Booking invite emailed</b> to ${lead.email} on ${sentDate}.`).catch(() => {});
  try { require('./leadStatusService').record(leadId, 'Booking invite emailed'); } catch (_) { /* display only */ }
  console.log(`[Booking] Invite emailed to ${lead.email} for lead ${leadId}`);
}

module.exports = {
  getAvailableSlots, getSquareAvailableSlots, getStaticAvailableSlots, squareCalendarEnabled,
  bookingWeeksAhead, availabilityWindows,
  holdSlot, holdSlotIfFree, readSlotClaims, claimsOnSlot, takenSlotKeys, releaseExpiredSlots, createCheckout,
  handleSquarePaymentWebhook, confirmSlot, cancelledPaymentNoted, verifySquareSignature, squareNotificationUrls, sendBookingInvite,
  bookingUrl, inviteFeeLine, bookingEmailHtml,
  dropBufferConflicts, reconcileConsultOptionWithPayment, withBookedAt,
  CONSULT_FEE_CENTS, CONSULT_HST_PCT, consultTotalWithTax,
  isConsultHstExemptCountry, consultHstPctForLead, consultTotalWithTaxForLead,
  consultInvoicesEnabled, createConsultInvoiceCheckout,
};
