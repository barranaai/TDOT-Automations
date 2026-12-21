'use strict';

/**
 * The new Leads page gate (LEADS_NEW_LOOK = off | preview | on, 2026-12-19). PURE apart from the switches, which are
 * read on every call. Never reads a cookie (the caller passes the staff it already has) and never calls Monday.
 *
 *   mode()            'off' | 'preview' | 'on'
 *   viewerEmails()    LEADS_NEW_LOOK_VIEWERS as a clean list (lower case, at most 50)
 *   ready()           the Lead plan on the Leads list is live (leadPlanGate.partB: LEAD_QUALIFY=on + the column made)
 *   pick({staff, classic}) -> { look:'new'|'old', why }   first match wins
 *   apiAllowed(staff) the new page's own addresses answer for this person
 *   extraBoardColumns() the two Lead Board columns the new page adds to the board copy ([] while off / not ready)
 *   extraFactColumns()  the five Lead Board columns the side panel reads (exact-demo step 1), kept server-only on the copy
 *                       ([] while off / not ready, so the board read is today's query text exactly)
 */

const features = require('../../config/features');

const MAX_VIEWERS = 50;

function mode() { return features.leadsNewLookMode(); }

function ready() {
  try { return require('./leadPlanGate').partB() === true; } catch (_) { return false; }
}

function viewerEmails() {
  const raw = String(process.env.LEADS_NEW_LOOK_VIEWERS == null ? '' : process.env.LEADS_NEW_LOOK_VIEWERS);
  const out = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const e = part.trim().toLowerCase();
    if (!e || /\s/.test(e)) continue;
    if ((e.match(/@/g) || []).length !== 1 || e.startsWith('@') || e.endsWith('@')) continue;
    if (out.includes(e)) continue;
    out.push(e);
    if (out.length >= MAX_VIEWERS) break;
  }
  return out;
}

/** The person's sign-in email, trimmed and lower-cased ('' = none). The name is never used. */
function emailOf(staff) {
  return staff && typeof staff.email === 'string' ? staff.email.trim().toLowerCase() : '';
}

function pick({ staff, classic } = {}) {
  const m = mode();
  if (m === 'off') return { look: 'old', why: 'off' };
  if (!ready()) return { look: 'old', why: 'not-ready' };
  if (classic) return { look: 'old', why: 'classic' };
  if (m === 'on') return { look: 'new', why: 'on' };
  const e = emailOf(staff);
  if (!e) return { look: 'old', why: 'no-sign-in' };
  return viewerEmails().includes(e) ? { look: 'new', why: 'viewer' } : { look: 'old', why: 'not-listed' };
}

function apiAllowed(staff) {
  const m = mode();
  if (m === 'off' || !ready()) return false;
  if (m === 'on') return true;
  const e = emailOf(staff);
  return !!e && viewerEmails().includes(e);
}

/** Country (text) and "In Canada now?" on the Lead Board — only while the new page can show. */
function extraBoardColumns() {
  if (mode() === 'off' || !ready()) return [];
  const cols = require('../data/newLeadsBoard.json').columns || {};
  return [cols.country, cols.insideCanada].map((v) => String(v || '').trim()).filter(Boolean);
}

/**
 * The side panel's facts (exact-demo plan step 1, owner 12-21 'approve all ★'): preferred contact, the website-form consent
 * date column, the AI's tier opinion (with whether it disagrees) and the priority reasons. Read with the board copy only while
 * the new page can show, and kept off the row's own keys (leadSnapshot FACTS) — no other page's answer changes.
 */
// + marketingConsent (group 3 items 2+3): the panel's Marketing card reads it from the copy, 0 extra calls
const FACT_KEYS = Object.freeze(['preferredContact', 'consentsAt', 'aiTierOpinion', 'aiDisagrees', 'priorityReasons', 'marketingConsent']);
function extraFactColumns() {
  if (mode() === 'off' || !ready()) return [];
  const cols = require('../data/newLeadsBoard.json').columns || {};
  return FACT_KEYS.map((k) => String(cols[k] || '').trim()).filter(Boolean);
}

/** The Engine Controls line ('' while off): the approved words (design v3 new words) — a count of people, never an email. */
function statusLine() {
  const m = mode();
  if (m === 'off') return '';
  if (!ready()) return "New Leads page: switched on (LEADS_NEW_LOOK), but the Lead plan list is not on (LEAD_QUALIFY), so everyone sees today's Leads page.";
  if (m === 'on') return 'New Leads page: on for everyone (LEADS_NEW_LOOK=on).';
  const n = viewerEmails().length;
  if (!n) return 'New Leads page: preview (LEADS_NEW_LOOK=preview), but nobody is listed in LEADS_NEW_LOOK_VIEWERS, so nobody sees it.';
  return `New Leads page: preview (LEADS_NEW_LOOK=preview). ${n} listed people see it; everyone else sees today's Leads page.`;
}

module.exports = { mode, ready, viewerEmails, pick, apiAllowed, extraBoardColumns, extraFactColumns, FACT_KEYS, statusLine, MAX_VIEWERS };
