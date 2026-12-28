'use strict';

/**
 * Text that is safe to write to the server log.
 *
 * The server log is kept by the hosting company. Nothing that opens a door
 * belongs in it: a client's or a lead's access code, the staff key, the
 * Monday key.
 */

// A case access code (TDOT- and 32 hex characters; the old style is
// TDOT-<row id>-<month and day>) or a lead code (LEAD- and 32 hex characters).
// It is caught wherever it stands — also glued to what is around it, as in a
// percent-encoded link (…%3Ft%3DTDOT-…%26staff%3D1) — and when it is cut short
// (8 or more of its 32 characters). The rule errs on the safe side: a lead's
// folder label "LEAD-<row id>", which is no secret, is shown as "LEAD-…" too.
const CODE = /(TDOT|LEAD)-(?:\d{4,}-\d{4}|[0-9a-f]{8,})/gi;
// Whatever follows "?" in a full web address (http://… or https://…), up to
// the next space or quote: that is where a code or a key travels.
const QUERY = /(\bhttps?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi;
// No log line needs more text than this. The cut also keeps the two rules
// above quick on any one text: on a very long unbroken text full of addresses
// the second one takes seconds, and these lines are written while visitors
// are being answered.
const MAX = 8000;

function scrub(text, max = MAX) {
  let t = text;
  if (t.length > max) {
    // A code lying across the cut is hidden whole, not left as a piece (no code is longer than these 64).
    const end = t.slice(max - 64, max).replace(/(TDOT|LEAD)-[\w-]*$/i, '$1-…');
    t = `${t.slice(0, max - 64)}${end}… (cut; ${text.length} characters in all)`;
  }
  return t.replace(CODE, '$1-…').replace(QUERY, '$1?…');
}

/**
 * The text of an error, for the log.
 *
 * Never log a caught error OBJECT whole. The error of a failed web request
 * carries the request itself: for a Monday call that is the API key (the
 * Authorization header) and the whole request body — which, when a client's
 * or a lead's access code was being written, is that code. `console.error(err)`
 * prints all of it.
 *
 * This returns the error's own words only: its message and where it happened,
 * then — when it has them — its short code (capitals, like ECONNRESET), the
 * status of the answer a failed request got, and the words of its cause (two
 * causes deep). Anything in those words shaped like an access code, and
 * whatever follows "?" in a full web address, is replaced by "…"; a very long
 * text is cut (the lines that say where it happened are kept). A value that is
 * not an error and has no words of its own (no text in `stack` or `message`)
 * is described by its field names, never their values. It never throws.
 *
 * What it cannot know: a secret with no shape of its own (the staff key, the
 * Monday key) written into an error's own words. Nothing in this app builds
 * an error's words from a link, a code or a key — keep it that way.
 *
 * @param {*} e  whatever was thrown or rejected
 * @returns {string}
 */
function errorText(e, depth = 0) {
  if (!e || (typeof e !== 'object' && typeof e !== 'function')) {
    try { return scrub(String(e)); } catch (_) { return '(a value that cannot be shown)'; }
  }
  let text = '';
  try { text = [e.stack, e.message].find((t) => typeof t === 'string' && t) || ''; } catch (_) { text = ''; }
  if (!text) {
    let isError = false;
    try { isError = e instanceof Error; } catch (_) { isError = false; }
    if (!isError) {
      let keys = [];
      try { keys = Object.keys(e); } catch (_) { keys = []; }
      return `(not an error object; fields: ${keys.slice(0, 12).map((k) => scrub(String(k), 200).slice(0, 40)).join(', ') || 'none'})`;
    }
    try { text = typeof e.name === 'string' && e.name ? e.name : 'Error'; } catch (_) { text = 'Error'; }
  }
  const extras = [];
  try { if (typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(e.code)) extras.push(`code ${e.code}`); } catch (_) {}
  try { if (e.response && Number.isInteger(e.response.status)) extras.push(`status ${e.response.status}`); } catch (_) {}
  // A very long message must not cost the lines that say where it happened. They end the text, each on a line of
  // its own; they are set aside first, so the cut falls on the message. (A line break ends a code and an address
  // alike, so parting the text there changes nothing either rule finds.)
  let where = '';
  if (text.length > MAX) {
    const m = /(?:\n[ \t]+at [^\n]*)+$/.exec(text.slice(-4000));
    if (m) { where = m[0]; text = text.slice(0, text.length - where.length); }
  }
  let out = scrub(text) + scrub(where) + (extras.length ? `\n  (${extras.join(', ')})` : '');
  try {
    if (e.cause !== undefined && e.cause !== null && depth < 2) out += `\n  caused by: ${errorText(e.cause, depth + 1)}`;
  } catch (_) {}
  return out;
}

/**
 * A case number taken from a web address, for a log line.
 *
 * The piece of the address where the case number sits is whatever the visitor
 * sent. A link whose "?" was mangled on the way (…%3Ft=<code>) carries the
 * client's access code there. So it is shown only when it is short and plain
 * as a case number is (letters, digits, spaces, dots, dashes, underscores — 30
 * at most), does not hold "TDOT-" or "LEAD-", and has no 16 hex characters in
 * a row; anything else is logged as "(not a case number)". It never throws.
 *
 * @param {*} ref
 * @returns {string}
 */
function refForLog(ref) {
  let s = '';
  try { s = String(ref === undefined || ref === null ? '' : ref); } catch (_) { return '(not a case number)'; }
  if (/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,29}$/.test(s) && !/(TDOT|LEAD)-/i.test(s) && !/[0-9a-f]{16,}/i.test(s)) return s;
  return '(not a case number)';
}

module.exports = { errorText, refForLog };
