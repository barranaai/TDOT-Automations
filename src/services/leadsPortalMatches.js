'use strict';

/**
 * "Possible match (N)" on the new Leads page (decisions 18, 43, 44; step 0c). PURE.
 * Same person = same email (no capitals, no white space) or same phone (digits only, a leading 1 dropped from exactly
 * 11 digits, fewer than 7 digits = no key). A hint only: never merges, never changes a lead. Its own key rule (not
 * kpiService.contactKeys, not leadPlanService.phoneKey). The Lead Board copy only; a record never matches itself;
 * test records are left out. The page gets a NUMBER only — never the other record's email or phone.
 */

function keysOf(email, phone) {
  const out = [];
  const e = String(email == null ? '' : email).replace(/\s+/g, '').toLowerCase();
  if (e && e.includes('@')) out.push('e:' + e);
  let p = String(phone == null ? '' : phone).replace(/\D/g, '');
  if (p.length === 11 && p[0] === '1') p = p.slice(1);
  if (p.length >= 7) out.push('p:' + p);
  return out;
}

/**
 * @param {Array<{id:string, email?:string, phone?:string, test?:boolean}>} recs  every Lead Board record (server side)
 * @returns {Map<string, Set<string>>} key -> ids
 */
function buildIndex(recs) {
  const idx = new Map();
  for (const r of recs || []) {
    if (!r || r.test) continue;
    const id = String(r.id);
    for (const k of keysOf(r.email, r.phone)) {
      if (!idx.has(k)) idx.set(k, new Set());
      idx.get(k).add(id);
    }
  }
  return idx;
}

/** The OTHER records sharing a key with this one, with which kinds matched: [{ id, by:['email'|'phone'] }]. */
function matchesFor(idx, rec) {
  if (!rec || rec.test) return [];
  const self = String(rec.id);
  const hit = new Map();
  for (const k of keysOf(rec.email, rec.phone)) {
    for (const id of (idx.get(k) || [])) {
      if (id === self) continue;
      if (!hit.has(id)) hit.set(id, []);
      const by = k[0] === 'e' ? 'email' : 'phone';
      if (!hit.get(id).includes(by)) hit.get(id).push(by);
    }
  }
  return [...hit.entries()].map(([id, by]) => ({ id, by }));
}

function countFor(idx, rec) { return matchesFor(idx, rec).length; }

module.exports = { keysOf, buildIndex, matchesFor, countFor };
