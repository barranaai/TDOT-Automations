'use strict';

/**
 * Marketing consent (Leads group 3, items 2 + 3 — owner-approved 12-21, option A): ONE Lead Board text column
 * "Marketing consent" (marketingConsent, text_mma8dv97) holds the latest permission as one line:
 *
 *   "<Status> · <channel> · <source> · <YYYY-MM-DD HH:MM Toronto> · wording v1"
 *
 * Status is Opted in / Declined / Unsubscribed. A blank or unreadable cell is "Not asked" — never "Yes": the leads
 * from before this column have no record. Staff changes say "—" in place of the wording (only an opt-in carries the
 * wording the person agreed to); each change also leaves a Monday update on the lead ("Marketing permission → …"),
 * which is the who-and-when record the app cannot edit.
 *
 * Switches (read on every call; anything but 'on' is off):
 *   MARKETING_OPTIN       on = the website form shows the optional, unticked box and a ticked box is written
 *   LEADS_MARKETING_EDIT  on = the new Leads panel's "Change permission" button and its address
 *
 * "Do not contact" stays the Not Wanted list. Nothing here sends anything; the Webinar email is refused for a lead whose
 * column says Declined or Unsubscribed (webinarEmailService).
 */

/** The exact sentence on the website form (owner-approved 12-21). A change of words = a new version. */
const MARKETING_WORDING_V1 = 'Yes, TDOT Immigration may email me occasional newsletters and webinar or event invitations. I can unsubscribe at any time by replying to any email or writing to info@tdotimm.com.';
const WORDING_VERSION = 'v1';
const WORDING_TAG = 'wording ' + WORDING_VERSION;
const STATUSES = Object.freeze(['Opted in', 'Declined', 'Unsubscribed']);
const NOT_ASKED = 'Not asked';
const SEP = ' · ';
const MAX_SOURCE = 200;
/** Every update a change posts starts with this (the "Preference changes" list filters on it). */
const UPDATE_PREFIX = 'Marketing permission →';

const sw = (name) => String(process.env[name] == null ? '' : process.env[name]).trim().toLowerCase() === 'on';
function formOn() { return sw('MARKETING_OPTIN'); }
function editOn() { return sw('LEADS_MARKETING_EDIT'); }

/** One clean line: no line breaks, no "·" (it is the separator), single spaces. */
function clean(v) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/·/g, '-').replace(/\s+/g, ' ').trim();
}

/** 'YYYY-MM-DD HH:MM' in Toronto for an instant (Date | ms | ISO text). */
function stamp(at) {
  const d = at instanceof Date ? at : new Date(at == null ? Date.now() : at);
  return require('../utils/torontoTime').torontoWallClock(d.toISOString());
}

/** The column's text. PURE apart from the clock when `at` is not given. */
function format({ status, channel, source, at, wording }) {
  if (!STATUSES.includes(status)) throw new Error('marketingConsent.format: unknown status ' + status);
  return [status, clean(channel) || '—', clean(source) || '—', stamp(at), wording === undefined ? WORDING_TAG : (clean(wording) || '—')].join(SEP);
}

/**
 * The column read back. Never throws. Blank / unreadable = { status: 'Not asked', known: false }.
 * @returns {{ status:string, known:boolean, channel:string, source:string, at:string, day:string, wording:string }}
 */
function parse(text) {
  const none = { status: NOT_ASKED, known: false, channel: '', source: '', at: '', day: '', wording: '' };
  const raw = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!raw) return none;
  const parts = raw.split(/\s*·\s*/).map((p) => p.trim());
  const status = STATUSES.find((x) => x.toLowerCase() === String(parts[0] || '').toLowerCase());
  if (!status) return none;
  const rest = parts.slice(1);
  let wording = '';
  if (rest.length && (/^wording\b/i.test(rest[rest.length - 1]) || rest[rest.length - 1] === '—')) wording = rest.pop();
  let at = '';
  const ti = rest.findIndex((p) => /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/.test(p));
  if (ti >= 0) at = rest.splice(ti, 1)[0];
  const channel = rest.length ? rest.shift() : '';
  const source = rest.join(SEP);
  const dash = (v) => (v === '—' ? '' : v);
  return { status, known: true, channel: dash(channel), source: dash(source), at, day: at.slice(0, 10), wording: dash(wording) };
}

/** Marketing email must not go: the column was read AND says Declined or Unsubscribed. Unknown = allowed (as today). */
function blocks(lead) {
  if (!lead || !Object.prototype.hasOwnProperty.call(lead, 'marketingConsent')) return false;
  const st = parse(lead.marketingConsent).status;
  return st === 'Declined' || st === 'Unsubscribed';
}

/** What the website form writes for a ticked box ('' = nothing: switch off or not ticked). */
function formValue(f, at) {
  if (!formOn() || !f) return '';
  const v = f.marketingOptIn;
  if (v !== 'on' && v !== 'true' && v !== '1' && v !== true) return '';
  return format({ status: 'Opted in', channel: 'Email', source: 'Website form', at, wording: WORDING_TAG });
}

/** A staff change checked. @returns {{ok:true, status, source}|{ok:false, code:'status'|'source'|'long'}} */
function validateChange(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.status !== 'string' || !STATUSES.includes(b.status)) return { ok: false, code: 'status' };
  if (typeof b.source !== 'string') return { ok: false, code: 'source' };
  const source = clean(b.source);
  if (!source) return { ok: false, code: 'source' };
  if (source.length > MAX_SOURCE) return { ok: false, code: 'long' };
  return { ok: true, status: b.status, source };
}

/** The update's text: "Marketing permission → <Status> · <source> · by <name>". */
function updateText({ status, source, by }) {
  return `${UPDATE_PREFIX} ${status}${SEP}${clean(source)}${SEP}by ${clean(by) || 'staff'}`;
}

/** The "Preference changes" lines among loaded notes ({ at, by, body }), newest first as given. */
function changesOf(notes) {
  return (notes || []).filter((n) => n && String(n.body || '').trim().startsWith(UPDATE_PREFIX))
    .map((n) => ({ at: String(n.at || ''), text: String(n.body).trim().slice(UPDATE_PREFIX.length).trim() }));
}

const io = {
  write: (leadId, value) => require('./leadService').updateLead(leadId, { marketingConsent: value }),
  post: (leadId, body) => require('./updatesService').postUpdate(leadId, { body }),
  now: () => new Date(),
};

/**
 * A staff change (item 3): writes the column, then posts the update. The column is the record the app reads; the
 * update is the history. A failed update after the write is said, never hidden.
 * @returns {Promise<{ ok:true, value:string, consent:object, noted:boolean }>}
 */
async function changePermission({ leadId, status, source, by }) {
  const v = validateChange({ status, source });
  if (!v.ok) { const e = new Error('Bad request'); e.badRequest = true; e.code = v.code; throw e; }
  const who = clean(by).slice(0, 60) || 'staff';
  const value = format({ status: v.status, channel: 'Email', source: `${v.source} (by ${who})`, at: io.now(), wording: v.status === 'Opted in' ? WORDING_TAG : '—' });
  await io.write(leadId, value);
  let noted = false;
  try { await io.post(leadId, updateText({ status: v.status, source: v.source, by: who })); noted = true; }
  catch (err) { console.warn(`[Marketing] permission saved for lead ${leadId}, but the update failed: ${err.message}`); }
  console.log(`[Marketing] permission → ${v.status} for lead ${leadId} by ${who}`);
  return { ok: true, value, consent: parse(value), noted };
}

module.exports = {
  MARKETING_WORDING_V1, WORDING_VERSION, WORDING_TAG, STATUSES, NOT_ASKED, MAX_SOURCE, UPDATE_PREFIX,
  formOn, editOn, format, parse, blocks, formValue, validateChange, updateText, changesOf, changePermission, io,
};
