'use strict';

/**
 * The Leads dashboard (LEADS_NEW_LOOK, the third view of the new Leads page; owner 12-21 'approve all ★, build it').
 * READ ONLY and 0 Monday calls: every number is counted here, server-side, by PURE functions over data the Leads page
 * has already loaded — the list answer (leadsPortalData.listAnswer, 20-second cache), the shared board copy
 * (leadSnapshot.copyForJobs) and the consultation notes record held in memory (consultNotesIndex).
 *
 * The rules (owner 12-21):
 *   - Every number counts leads RECEIVED (their Toronto arrival day) inside the dates; test records never count.
 *   - New leads / Need review / Urgent / the chart, stage, source and category numbers count leads ON the Leads list,
 *     so a click opens the Leads table on exactly those leads (their ids are in the answer).
 *   - Booked / Consulted: the SAME rule as the Leads page strip (leadsPortalData.offListOf — everyone since 10 Nov 2026,
 *     Not Wanted and Cancelled left out, Booked includes consulted). They open the Consultations page, as the strip does.
 *   - Booking rate = Booked ÷ (New leads + the booked leads that have left the Leads list), so it can never pass 100%:
 *     a booked lead leaves the list, and is then no longer one of the New leads.
 *   - The demo's webinar pipeline table and its employee-vs-client referral split are left out (no data / decision 7).
 *   - Lead sources (exact-demo step 3): unique people by the "Possible match" rule, server side — only counts leave here.
 * Never sends a name, an email, a phone, a remark, a token, a folder id or a client account id: only ids and counts.
 */

const DAY_MS = 24 * 3600 * 1000;
const PRESETS = ['month', 'last', 'last3', 'ytd', 'all', 'pick', 'custom'];
const STAGE_ORDER = ['new', 'invite', 'reminder1', 'reminder2', 'reminder3', 'expired'];
const CATS = ['none', 'urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'getting-info'];
const URGENT = ['urgent-ready', 'urgent-unclear'];
// The demo's channels (viz.js CHANNELS), keyed by our Source / Reference values. Referrals are ONE channel (the demo's
// employee-vs-client split is left out, owner 12-21); the three retired named referrers were referrals.
const CHANNEL_OF = {
  'Client Referral': 'referral', 'Employee Referral': 'referral', 'Existing Client': 'referral',
  'Nasir Khan': 'referral', 'Aman Galhotra': 'referral', 'Shafoli Friend': 'referral',
  Website: 'website', Phone: 'phone', Instagram: 'social', Facebook: 'social', TikTok: 'social', LinkedIn: 'social', YouTube: 'social',
  WhatsApp: 'whatsapp', Email: 'email', Webinar: 'webinar', 'Walk-in': 'walkin',
};
const CHANNEL_ORDER = ['referral', 'website', 'phone', 'social', 'whatsapp', 'email', 'webinar', 'walkin', 'other', 'none'];

const s = (v) => String(v == null ? '' : v).trim();
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(s(d));
const pad = (n) => (n < 10 ? '0' : '') + n;
const dayMs = (d) => Date.parse(d + 'T12:00:00Z');
const addDays = (d, n) => new Date(dayMs(d) + n * DAY_MS).toISOString().slice(0, 10);
const inRange = (day, from, to) => !!day && day >= from && day <= to;
const isOpen = (row) => row.home !== 'closed' && row.home !== 'not-wanted';
const stageOf = (row) => (STAGE_ORDER.includes(row.phase) ? row.phase : 'other');
const channelOf = (source) => { const v = s(source); return v ? (CHANNEL_OF[v] || 'other') : 'none'; };

/**
 * The dates of a date-bar choice, on Toronto days (the same presets as the Leads page's lpxRange). An open start is the
 * first arrival day known (or today); an open end is today; a start after the end is swapped.
 * @returns {{p, from, to, days, prevFrom, prevTo, swapped}}
 */
function rangeOf(q, today, firstDay) {
  const p = PRESETS.includes(q && q.p) ? q.p : 'last3';
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const first = (yy, mm) => yy + '-' + pad(mm) + '-01';
  const last = (yy, mm) => { const d = new Date(Date.UTC(yy, mm, 0)); return yy + '-' + pad(mm) + '-' + pad(d.getUTCDate()); };
  let from = '', to = today, swapped = false;
  if (p === 'month') from = first(y, m);
  else if (p === 'last') { const ly = m === 1 ? y - 1 : y, lm = m === 1 ? 12 : m - 1; from = first(ly, lm); to = last(ly, lm); }
  else if (p === 'last3') { let ty = y, tm = m - 2; if (tm < 1) { tm += 12; ty -= 1; } from = first(ty, tm); }
  else if (p === 'ytd') from = y + '-01-01';
  else if (p === 'pick') {
    const mo = s(q.month);
    if (/^\d{4}-\d{2}$/.test(mo)) { from = mo + '-01'; to = last(Number(mo.slice(0, 4)), Number(mo.slice(5, 7))); }
  } else if (p === 'custom') {
    from = isDay(q.start) ? s(q.start) : '';
    to = isDay(q.end) ? s(q.end) : today;
  }
  if (!from) from = isDay(firstDay) && firstDay <= to ? firstDay : (to < today ? to : today);
  if (from > to) { const t = from; from = to; to = t; swapped = true; }
  const days = Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;
  return { p, from, to, days, prevFrom: addDays(from, -days), prevTo: addDays(from, -1), swapped };
}

/**
 * The booked leads, one entry each, by the strip's own rule: leadsPortalData.offListOf run on ONE lead at a time (so
 * the count is the strip's count, lead by lead). Only while the notes record is known (else null = "not counted yet").
 * @returns {null | {id, day, kind:'b'|'c', onList:boolean, service, owner}[]}
 */
function bookedOf(copyLeads, listRows, known, deps) {
  if (!known) return null;
  const D = require('./leadsPortalData');
  const onIds = new Set((listRows || []).map((r) => String(r.id)));
  const closedIds = new Set((listRows || []).filter((r) => !isOpen(r)).map((r) => String(r.id)));
  const d = { ...deps, closedIds };
  const out = [];
  for (const l of copyLeads || []) {
    if (!l) continue;
    const one = D.offListOf([l], onIds, d);
    if (!one.length) continue;
    out.push({
      id: String(l.id), day: one[0][0], kind: one[0][1], onList: onIds.has(String(l.id)),
      service: s(l.confirmedCaseType || l.serviceRequired || l.caseTypeInterest), owner: s(l.leadOwner),
      source: s(l.sourceChannel),   // the Lead sources table's "Booked or consulted" per channel (exact-demo step 3)
    });
  }
  return out;
}

/**
 * One person per lead id, by the "Possible match" rule (same email or same phone, leadsPortalMatches.keysOf), joined
 * through shared keys (a lead sharing an email with one and a phone with another is one person). Server only: the
 * answer carries counts, never a key. Test records and leads with no key count as their own person.
 * @param {{id, email?, phone?, test?}[]} recs
 * @returns {Map<string,string>} id -> person key (an id)
 */
function peopleOf(recs) {
  const M = require('./leadsPortalMatches');
  const parent = new Map();
  const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); let y = x; while (parent.get(y) !== r) { const n = parent.get(y); parent.set(y, r); y = n; } return r; };
  const join = (a, b) => { const x = find(a), y = find(b); if (x !== y) parent.set(x < y ? y : x, x < y ? x : y); };
  const byKey = new Map();
  for (const r of recs || []) {
    if (!r) continue;
    const id = String(r.id);
    if (!parent.has(id)) parent.set(id, id);
    if (r.test) continue;
    for (const k of M.keysOf(r.email, r.phone)) { if (byKey.has(k)) join(byKey.get(k), id); else byKey.set(k, id); }
  }
  const out = new Map();
  for (const id of parent.keys()) out.set(id, find(id));
  return out;
}

/** Bucket starts for the chart: per day up to 45 days, per week (Monday) up to 190, else per month (the demo's rule). */
function bucketsOf(from, to, days) {
  const unit = days <= 45 ? 'day' : days <= 190 ? 'week' : 'month';
  const out = [];
  let cur = from;
  if (unit === 'week') { const dow = new Date(dayMs(from)).getUTCDay(); cur = addDays(from, -((dow + 6) % 7)); }
  if (unit === 'month') cur = from.slice(0, 8) + '01';
  while (cur <= to) {
    let next;
    if (unit === 'day') next = addDays(cur, 1);
    else if (unit === 'week') next = addDays(cur, 7);
    else { const y = Number(cur.slice(0, 4)), m = Number(cur.slice(5, 7)); next = (m === 12 ? y + 1 : y) + '-' + pad(m === 12 ? 1 : m + 1) + '-01'; }
    out.push({ start: cur, next });
    cur = next;
  }
  return { unit, buckets: out };
}

const ids = (list) => list.map((r) => String(r.id));
const count = (list, f) => list.reduce((n, x) => n + (f(x) ? 1 : 0), 0);
/** Group by a key, keeping first-seen order; returns [{key, rows}]. */
function groupBy(list, keyOf) {
  const map = new Map();
  for (const x of list) { const k = keyOf(x); if (!map.has(k)) map.set(k, []); map.get(k).push(x); }
  return [...map].map(([key, rows]) => ({ key, rows }));
}

/**
 * The whole dashboard (PURE).
 * @param {{rows:object[], booked:null|object[], range:object, r3:boolean, since:string}} input
 *   rows   = the Leads list rows (leadsPortalData rows: id, createdDay, home, phase, overdue, source, service, owner, test)
 *   booked = bookedOf(...) or null while the notes record is not known
 */
function dashOf(input) {
  const R = input.range;
  const all = (input.rows || []).filter((r) => r && !r.test);
  const rows = all.filter((r) => inRange(r.createdDay, R.from, R.to));
  const prevN = count(all, (r) => inRange(r.createdDay, R.prevFrom, R.prevTo));
  const known = Array.isArray(input.booked);
  const bk = known ? input.booked.filter((b) => inRange(b.day, R.from, R.to)) : [];
  const nB = known ? bk.length : null;                                  // Booked includes consulted (owner 12-19)
  const nC = known ? count(bk, (b) => b.kind === 'c') : null;
  const leftList = known ? count(bk, (b) => !b.onList) : 0;
  const den = rows.length + leftList;
  const review = rows.filter((r) => r.home === 'none');
  const urgent = rows.filter((r) => URGENT.includes(r.home));
  const tiles = {
    newLeads: { n: rows.length, ids: ids(rows), prev: prevN, delta: rows.length - prevN },
    review: { n: review.length, ids: ids(review) },
    urgent: { n: urgent.length, ids: ids(urgent) },
    booked: { n: nB },
    consulted: { n: nC },
    rate: known ? { pct: den ? Math.round((nB / den) * 100) : null, num: nB, den } : { pct: null, num: null, den },
  };
  // Leads over time
  const B = bucketsOf(R.from, R.to, R.days);
  const trend = B.buckets.map((b) => { const list = rows.filter((r) => r.createdDay >= b.start && r.createdDay < b.next); return { start: b.start, n: list.length, ids: ids(list) }; });
  let peak = trend[0] || null;
  for (const t of trend) if (t.n > peak.n) peak = t;
  // Current stage: the strip's stages (open leads only), then Booked and Consulted
  const open = rows.filter(isOpen);
  const stages = STAGE_ORDER.concat(['other']).map((k) => { const list = open.filter((r) => stageOf(r) === k); return { key: k, n: list.length, ids: ids(list), overdue: count(list, (r) => !!r.overdue) }; })
    .filter((x) => (x.key === 'reminder3' ? input.r3 || x.n > 0 : x.key === 'other' ? x.n > 0 : true));
  // Where leads came from (biggest first; ties in the channel order)
  const src = groupBy(rows, (r) => channelOf(r.source)).map((g) => {
    const sub = {};
    if (g.key === 'social') for (const r of g.rows) sub[s(r.source)] = (sub[s(r.source)] || 0) + 1;
    return { key: g.key, n: g.rows.length, ids: ids(g.rows), sub };
  }).sort((a, b) => b.n - a.n || CHANNEL_ORDER.indexOf(a.key) - CHANNEL_ORDER.indexOf(b.key));
  const referrals = count(rows, (r) => channelOf(r.source) === 'referral');
  // Qualification: the page's Category (every category, even 0), then Closed and Not Wanted when they have leads
  const qual = CATS.concat(['closed', 'not-wanted']).map((k) => {
    const list = rows.filter((r) => (r.home || 'none') === k);
    return { key: k, n: list.length, ids: ids(list), open: count(list, isOpen), closed: count(list, (r) => r.home === 'closed') };
  }).filter((x) => CATS.includes(x.key) || x.n > 0);
  // Report tables (raw values; the page puts the words on)
  const bookedBy = (keyOf, k) => (known ? count(bk, (b) => keyOf(b) === k) : null);
  const svcKeys = [...new Set(rows.map((r) => s(r.service)).concat(bk.map((b) => b.service)))];
  const services = svcKeys.map((k) => {
    const list = rows.filter((r) => s(r.service) === k);
    return { key: k, n: list.length, urgent: count(list, (r) => URGENT.includes(r.home)), booked: bookedBy((b) => b.service, k) };
  }).sort((a, b) => b.n - a.n || (b.booked || 0) - (a.booked || 0) || (!a.key - !b.key) || a.key.localeCompare(b.key));
  const ownKeys = [...new Set(rows.map((r) => s(r.owner)).concat(bk.map((b) => b.owner)))];
  const team = ownKeys.map((k) => {
    const list = rows.filter((r) => s(r.owner) === k);
    return { key: k, n: list.length, review: count(list, (r) => r.home === 'none'), overdue: count(list, (r) => isOpen(r) && !!r.overdue), booked: bookedBy((b) => b.owner, k) };
  }).sort((a, b) => b.n - a.n || (b.booked || 0) - (a.booked || 0) || (!a.key - !b.key) || a.key.localeCompare(b.key));
  // Lead sources (the demo's report tab, exact-demo step 3): per channel, its leads, % of leads, unique people (same email
  // or phone, server side), booked or consulted (the strip's rule, by booking day) and the booking rate on the tiles' rule.
  const people = input.people instanceof Map ? input.people : null;
  const chKeys = [...new Set(rows.map((r) => channelOf(r.source)).concat(bk.map((b) => channelOf(b.source))))];
  const srcTable = chKeys.map((k) => {
    const list = rows.filter((r) => channelOf(r.source) === k);
    const who = new Set(list.map((r) => (people && people.get(String(r.id))) || String(r.id)));
    const b = known ? bk.filter((x) => channelOf(x.source) === k) : null;
    const den = list.length + (b ? count(b, (x) => !x.onList) : 0);
    return { key: k, n: list.length, people: who.size, booked: b ? b.length : null, rate: b ? (den ? Math.round((b.length / den) * 100) : null) : null };
  }).sort((a, b) => b.n - a.n || (b.booked || 0) - (a.booked || 0) || CHANNEL_ORDER.indexOf(a.key) - CHANNEL_ORDER.indexOf(b.key));
  return {
    v: 1, range: R, since: input.since || '', known,
    tiles,
    trend: { unit: B.unit, buckets: trend, peak: peak ? { start: peak.start, n: peak.n } : null },
    stages: { open: open.length, rows: stages, booked: nB, consulted: nC },
    sources: { rows: src, top: src[0] ? src[0].key : '', referrals },
    qual,
    tables: { services, team, sources: srcTable },
  };
}

/** The dashboard from the loaded data (the route). q = { p, month, start, end }. Never reads Monday itself. */
async function dashAnswer(q, { now } = {}) {
  const data = require('./leadsPortalData');
  const rules = require('./leadPlanRules');
  const snap = require('./leadSnapshot');
  const body = await data.listAnswer({ now });
  const today = rules.torontoToday(now == null ? Date.now() : now);
  const rows = body.leads || [];
  const copy = snap.copyForJobs();
  const booked = bookedOf((copy && copy.leads) || [], rows, !!(body.offList && body.offList.known), {
    isTest: require('./leadsGlanceService').isTestLead, countsAsLead: require('./kpiService').countsAsLead,
    notesTimes: (id) => require('./consultNotesIndex').timesFor(id),
  });
  let firstDay = '';
  for (const r of rows) if (!r.test && isDay(r.createdDay) && (!firstDay || r.createdDay < firstDay)) firstDay = r.createdDay;
  for (const b of booked || []) if (isDay(b.day) && (!firstDay || b.day < firstDay)) firstDay = b.day;
  const range = rangeOf(q || {}, today, firstDay);
  const { CONTACT } = snap;
  const isTest = require('./leadsGlanceService').isTestLead;
  const people = peopleOf(((copy && copy.leads) || []).map((l) => ({ id: l.id, email: (l[CONTACT] || {}).email, phone: (l[CONTACT] || {}).phone, test: isTest(l) })));
  return { ...dashOf({ rows, booked, range, people, r3: !!body.r3, since: (body.offList && body.offList.since) || data.SINCE_DAY }), today, at: body.at };
}

/** A query is fine: a known preset, a month YYYY-MM, days YYYY-MM-DD (each may be empty). */
function queryOk(q) {
  const o = q || {};
  if (o.p !== undefined && !PRESETS.includes(o.p)) return false;
  if (o.month && !/^\d{4}-\d{2}$/.test(String(o.month))) return false;
  for (const k of ['start', 'end']) if (o[k] && !isDay(o[k])) return false;
  return true;
}

module.exports = { dashAnswer, dashOf, rangeOf, bookedOf, peopleOf, bucketsOf, channelOf, queryOk, CHANNEL_ORDER, CATS, PRESETS };
