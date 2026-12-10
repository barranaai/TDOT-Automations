'use strict';

/**
 * The sheet owner line on the Leads list (Round 2 Part B, PB4-Q4 = A, 2026-12-09).
 *
 * ONE Render setting, LEAD_SHEET_OWNERS, names who looks after each Lead plan sheet, e.g.
 *   urgent-ready=Melanie; standard-ready=Melanie; no-fit=Prajawal
 * The Leads page shows "Owner: …" under the sheet row (only with LEAD_QUALIFY=on); Engine Controls repeats it.
 * DISPLAY ONLY: it never feeds the suggested person, never fills Lead owner, makes no call and writes nothing.
 * Today, Needs triage, All and Closed take no owner.
 *
 * Format:
 *   - entries split on ';', a new line or '|'; empty entries are ignored;
 *   - each entry: the sheet and the names split on the first '=' or ':';
 *   - the sheet is read loosely (lower case; '+' and '&' are spaces; anything not a–z / 0–9 is '-'), with aliases;
 *     anything else is "not understood" (listed on Engine Controls only);
 *   - names split on ',' or '/'; each keeps only letters, spaces, '.', apostrophes and '-'; at most 40 characters;
 *     at most 5 names per sheet; duplicates dropped. So a name can never hold '<', a backslash, a backtick or '${'.
 *   - a later entry for the same sheet replaces the earlier one.
 *
 * Pure apart from fromEnv(), which reads the setting on every call. No require.
 */

/** The sheets that may have an owner, in the order of the sheet row. */
const SHEET_OWNER_KEYS = ['urgent-ready', 'standard-ready', 'urgent-unclear', 'getting-info', 'future', 'no-fit'];

const ALIASES = {
  'urgent-ready': 'urgent-ready',
  'standard-ready': 'standard-ready',
  'urgent-unclear': 'urgent-unclear',
  'getting-info': 'getting-info', 'getting-information': 'getting-info', info: 'getting-info',
  future: 'future', 'future-potential': 'future',
  'no-fit': 'no-fit', 'no-service-fit': 'no-fit', nofit: 'no-fit',
  'no-current-service-fit': 'no-fit',   // the name on the card (the Leads list by category, 2026-12-10)
};

const MAX_NAME_CHARS = 40;
const MAX_NAMES = 5;

/** The sheet key as written, read loosely: 'Urgent + Ready' → 'urgent-ready'. */
function normKey(k) {
  return String(k == null ? '' : k).toLowerCase().replace(/[+&]/g, ' ').replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-').replace(/^-|-$/g, '');
}

/** One name with only letters, spaces, '.', apostrophes and '-'; spaces collapsed; at most 40 characters. */
function cleanName(n) {
  return String(n == null ? '' : n).replace(/[^\p{L} .'’-]/gu, '').replace(/\s+/g, ' ').trim()
    .slice(0, MAX_NAME_CHARS).trim();
}

/**
 * @param {*} text  the setting
 * @returns {{owners: Object<string,string[]>, ignored: string[]}}
 */
function parse(text) {
  const found = {};
  const ignored = [];
  for (const raw of String(text == null ? '' : text).split(/[;\n|]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const m = /[=:]/.exec(entry);
    const keyText = m ? entry.slice(0, m.index) : entry;
    const nameText = m ? entry.slice(m.index + 1) : '';
    const key = normKey(keyText);
    const sheet = ALIASES[key];
    if (!sheet) {
      if (key && !ignored.includes(key)) ignored.push(key);
      continue;
    }
    const names = [];
    const seen = new Set();
    for (const part of nameText.split(/[,/]/)) {
      const n = cleanName(part);
      if (!n || seen.has(n.toLowerCase())) continue;
      seen.add(n.toLowerCase());
      names.push(n);
      if (names.length >= MAX_NAMES) break;
    }
    if (names.length) found[sheet] = names;
    else delete found[sheet];
  }
  const owners = {};
  for (const k of SHEET_OWNER_KEYS) if (found[k]) owners[k] = found[k];
  return { owners, ignored };
}

/** The setting as it is now (read on every call). */
function fromEnv() { return parse(process.env.LEAD_SHEET_OWNERS); }

module.exports = { parse, fromEnv, SHEET_OWNER_KEYS };
