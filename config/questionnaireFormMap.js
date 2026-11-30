/**
 * Questionnaire Form Map
 *
 * Maps canonical Case Type + Case Sub-Type values (from config/caseTypes.js)
 * to the HTML questionnaire files in the "Questionnair Documents/" folder.
 *
 * Rules:
 *  - Always match by full filename string (no number prefix logic).
 *  - Sub-type overrides are checked first; case-type fallback is used if no sub-type match.
 *  - resolveForm() returns null when no form is available (placeholder page is shown).
 *  - Files 15 and 16 are not yet created — affected case types are left unmapped for now.
 */

'use strict';

const path = require('path');

const FORMS_DIR = path.join(__dirname, '..', 'Questionnair Documents');

// ─── Filename constants ───────────────────────────────────────────────────────
// Use exact filenames as they exist on disk (case-sensitive).

// August-2026 refresh (client materials, 2026-08-12): new IRCC background
// battery, 10-year address history, reshaped refusals. The April-2025 files
// STAY on disk — LEGACY_FORM_FILES below maps each refreshed form to its
// predecessor, and htmlQuestionnaireService serves the predecessor to any case
// whose questionnaire data predates the refresh (recorded formFile, or
// unrecorded data = started on the old form). New/untouched cases get these.
//
// THE RULE (case 2026-CEC-EE-077; the older editions and the files of forms
// 19 and 20 are pinned by test/questionnaireLegacyFilesFrozen.test.js — the
// rule covers EVERY served form, pinned or not): NEVER edit a served form in
// place — not a label, not a box, not a column, not a space. A case that has
// answers saved keeps the file it started on, and a save rewrites the whole
// answer file from the boxes on the page: a box removed or renamed in place
// moves that answer out of the form for every such case. To change a form,
// add a NEW dated file beside the old one, point the constant at the new
// file, and add the old name to LEGACY_FORM_FILES below. The old file then
// stays on disk byte for byte, for good.
const F1  = '1. Express Entry - PNP - PR Application -  Questionnaire - August 2026.html';
const F2  = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnaire - August 2026.html';
const F1_LEGACY = '1. Express Entry - PNP - PR Application -  Questionnaire - April 2025.html';
const F2_LEGACY = '2. Work Permit Application Inside Canada (PGWP -SOWP- BOWP -LMIA - EXTENSION  - Questionnair - April 2025.html';
// OINP Workforce Priority Stream (client mapping Excel, 2026-08-12). The
// dependent's questions live INSIDE F19 (one form, per the client's document —
// the Excel's "Additional Questionnaire" column is deliberately blank).
// November-2026 refresh (the firm's documents of 2026-11-19): PNP enrollment
// number, PIN number and its expiry date, a union question; form 20 also asks
// about an OINP account, has one income box and a new order. The August-2026
// files STAY on disk (THE RULE above) and are the older editions below: a
// case with answers typed on them keeps them.
const F19 = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Nov 2026.html';
const F20 = '20. EOI OINP- Existing Client - Questionnaire - Nov 2026.html';
const F19_LEGACY = '19. Express Entry Profile Creation + EOI OINP - Questionnaire - Aug 2026.html';
const F20_LEGACY = '20. EOI OINP- Existing Client - Questionnaire.html';
const LEGACY_FORM_FILES = { [F1]: F1_LEGACY, [F2]: F2_LEGACY, [F19]: F19_LEGACY, [F20]: F20_LEGACY };
// Edition markers (2026-09-16, case 2026-CEC-EE-077): question labels that
// exist on ONE edition of a refreshed form and appear NOWHERE in the other
// (not as a label, header, cell or any other text). A saved file that carries
// no era record — the Submit button never sent one until 2026-09-16 — can be
// placed by its own labels: August markers and no April marker prove the
// answers were typed on the August form. Anything else stays on April (the
// safe default). Derived from the HTML files and pinned by
// test/questionnaireEraRecovery.test.js — a form edit that changes these
// labels fails that test.
const FORM_EDITION_MARKERS = {
  [F1]: {
    current: [
      'City & Country (Address with Postal Code)',
      'City (Address with Postal Code)',
      'Current City & Country of Residence (Address with Postal Code)',
      "Father's Family Name at Birth",
      "Mother's Family Name at Birth",
      'NOC Code (if known)',
    ],
    legacy: ['City & Country', 'Current City & Country of Residence'],
  },
  [F2]: {
    current: ['City (Address with Postal Code)', 'NOC Code (if known)'],
    legacy: ['City'],
  },
  // Forms 19 and 20: "current" = the November-2026 file, "legacy" = the
  // August-2026 file. Form 19 only GAINED questions, so no label proves its
  // older edition — an unrecorded file without a November label stays on the
  // older edition by the safe default.
  [F19]: {
    current: [
      'Are you currently a member of a union that represents your work in the job offer NOC?',
      'Expiry Date of PIN',
      'PIN number',
      'PNP enrollment number',
    ],
    legacy: [],
  },
  [F20]: {
    current: [
      'Are you currently a member of a union that represents your work in the job offer NOC?',
      'Expiry Date of PIN',
      'Have you ever created an OINP account?',
      'OINP account login details',
      'PIN number',
      'PNP enrollment number',
      'What was your total highest pre-tax income as stated on your Canada Revenue Agency Notice of Assessment in any one of the last 5 years? Total income (Line 15000)',
    ],
    legacy: [
      'Total income (Line 15000)',
      'What was your total highest pre-tax income as stated on your Canada Revenue Agency Notice of Assessment in any one of the last 5 years?',
    ],
  },
};
const F3  = '3. Work Permit Outside Canada (SOWP - LMIA )- Questionnaires - April 2025.html';
const F4  = '4. Citizenship - Questionnaires - April 2025.html';
const F5  = '5. Study Permit Extension - Questionnaires - April 2025.html';
const F6  = '6. Express Entry Profile - PNP Profile Creation - Questionnair - July 2025.html';
const F7  = '7. Study Permit - Inside and Outside  - Questionnaires - April 2025.html';
const F8  = '8. VisItor Visa - Outside  - Questionnaires - April 2025.html';
const F9  = '9. Lost PR Card - PR Card Renewal - PR TD   - Questionnair - April 2025.html';
const F10 = '10. Spousal Sponsorship Quetsionaires - Inside and Outside - April 2025.html';
const F11 = '11. Super Visa - Outside  - Questionnaires - April 2025.html';
const F12 = '12. Visitor Visa Extension - Questionnair - April 2025.html';
const F13 = '13. TRV - Questionnair - April 2025.html';
const F14 = 'Indian Passport Surrender Application.html';
const F17 = 'USA Visa  -  Questionnaire - April 2025.html';

// Forms whose editions follow two extra rules in htmlQuestionnaireService
// (_resolveEra), decided by the owner on 2026-11-30 for the Workforce Priority
// forms ONLY — forms 1 and 2 are deliberately not in this list and keep their
// rules exactly:
//   • a questionnaire file that records a known file of a DIFFERENT form (the
//     case was moved from another case type or sub-type) says nothing about
//     which edition of THIS form the case is on;
//   • a case whose files for this form hold NO client answer at all (pre-fill
//     only, nothing submitted, nothing kept aside, every file read) is served
//     the newer edition even though pre-fill recorded the older name.
// The list names the CURRENT file of each form (the constant), so it follows
// the constant when a newer edition is added. A form in this list that has no
// entry in LEGACY_FORM_FILES has one edition only — both rules then do
// nothing at all. Forms 19 and 20 have two editions since the November-2026
// refresh, so both rules are in force for them.
const EDITION_RULES_FORMS = [F19, F20];

// ─── Primary mapping: canonical case type → form file(s) ─────────────────────
// { primary: filename, additional?: filename }
// "additional" is only set for case types that require two forms shown side-by-side.

// ─── Member type constants ───────────────────────────────────────────────────
// Used in memberTypes arrays to define which additional members a client can add.

const SPOUSE    = 'Spouse / Common-Law Partner';
const CHILD     = 'Dependent Child';
const SPONSOR   = 'Sponsor';
const WORKER_SP = 'Worker Spouse';
const PARENT    = 'Parent';
const SIBLING   = 'Sibling';

const FORM_MAP = {

  // ── PNP / Express Entry ─────────────────────────────────────────────────────
  // Two-form cases: Profile Creation form first, then full PR Application form
  'AAIP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'OINP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'NSNP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'BCPNP':                                                         { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'RCIP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'Manitoba PNP':                                                  { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'RNIP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'SNIP':                                                          { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'Canadian Experience Class (EE after ITA)':                      { primary: F1, memberTypes: [SPOUSE, CHILD] },
  'Canadian Experience Class (Profile Recreation+ITA+Submission)': { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'Canadian Experience Class (Profile+ITA+Submission)':            { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  'Federal PR':                                                    { primary: F6, additional: F1, memberTypes: [SPOUSE, CHILD] },
  // File 16 (Addition of Spouse secondary form) not yet created — single form for now
  'Addition of Spouse':                                            { primary: F1, memberTypes: [SPOUSE] },

  // ── Spousal / Family ────────────────────────────────────────────────────────
  // Spousal Sponsorship F10 already covers both members in one form — no memberTypes needed.
  // embedsAllMembers flags this so the board-aware fallback does NOT split it into
  // per-member sections when the sponsored spouse is listed on the Family board.
  'Inland Spousal Sponsorship':                                    { primary: F10, embedsAllMembers: true },
  'Outland Spousal Sponsorship':                                   { primary: F10, embedsAllMembers: true },
  // File 15 (Parents/Grandparents/Children sponsorship) not yet created — unmapped

  // ── Work Permits ─────────────────────────────────────────────────────────────
  'BOWP':                { primary: F2, memberTypes: [SPOUSE, CHILD] },
  'Co-op WP':            { primary: F2, memberTypes: [SPOUSE, CHILD] },
  'Concurrent WP':       { primary: F2, memberTypes: [SPOUSE] },
  'LMIA Exempt WP':      { primary: F2, memberTypes: [SPOUSE, CHILD] },
  'PGWP':                { primary: F2, memberTypes: [SPOUSE, CHILD] },
  'Refugee WP':          { primary: F2 },
  'SCLPC WP':            { primary: F2, memberTypes: [CHILD] },
  'NB WP Extension':     { primary: F2, memberTypes: [WORKER_SP] },
  'Francophone Mobility WP': { primary: F2, memberTypes: [WORKER_SP] },
  // LMIA Based WP and SOWP have sub-type overrides (see FORM_SUBTYPE_MAP below).
  // These entries are the fallback when sub-type is absent or unrecognised.
  'LMIA Based WP':       { primary: F2, memberTypes: [SPOUSE, CHILD] },
  'SOWP':                { primary: F2, memberTypes: [WORKER_SP, CHILD] },

  // ── Visitor / Super Visa / TRV ───────────────────────────────────────────────
  'Supervisa':           { primary: F11, memberTypes: [SPOUSE] },
  'TRV':                 { primary: F13 },
  'Visitor Record / Extension': { primary: F12, memberTypes: [SPOUSE, CHILD] },
  // Visitor Visa has sub-type overrides with different memberTypes per sub-type.
  'Visitor Visa':        { primary: F8, memberTypes: [SPOUSE, CHILD] },

  // ── PR / Citizenship ─────────────────────────────────────────────────────────
  'PR Card Renewal':     { primary: F9, memberTypes: [SPOUSE, CHILD] },
  'PRTD':                { primary: F9, memberTypes: [SPOUSE, CHILD] },
  'Citizenship':         { primary: F4, memberTypes: [SPOUSE, CHILD] },

  // ── Study ─────────────────────────────────────────────────────────────────────
  'Study Permit':           { primary: F7, memberTypes: [SPOUSE, CHILD] },
  'Study Permit Extension': { primary: F5, memberTypes: [SPOUSE, CHILD] },

  // ── Other ─────────────────────────────────────────────────────────────────────
  'USA Visa':              { primary: F17 },
  'OCI / Passport Surrender': { primary: F14 },
};

// ─── Sub-type overrides ───────────────────────────────────────────────────────
// Checked before FORM_MAP when both caseType and caseSubType are set.
// Structure: { [caseType]: { [subType]: { primary, additional? } } }

const FORM_SUBTYPE_MAP = {
  // OINP redesign: ONLY the two Workforce Priority Stream sub-types resolve
  // the new forms. Legacy OINP cases carry the retired stream sub-types (or
  // none), never match these keys, and keep falling through to FORM_MAP's
  // case-type entry (F6 + F1) — their questionnaires are untouched.
  'OINP': {
    'Workforce Priority Stream + CEC Profile (New Client)': { primary: F19, memberTypes: [] },
    'Workforce Priority Stream (Existing Client)':          { primary: F20, memberTypes: [] },
  },
  'LMIA Based WP': {
    'Inside Canada':             { primary: F2, memberTypes: [SPOUSE, CHILD] },
    'Extension (Inside Canada)': { primary: F2, memberTypes: [SPOUSE, CHILD] },
    'Outside Canada':            { primary: F3, memberTypes: [SPOUSE, CHILD] },
  },
  'SOWP': {
    'Inland - Established Relationship':     { primary: F2, memberTypes: [WORKER_SP] },
    'Inland - Non Established Relationship': { primary: F2, memberTypes: [WORKER_SP] },
    'Extension (Spouse or Child)':           { primary: F2, memberTypes: [WORKER_SP, CHILD] },
    'Outland (Spouse or Child)':             { primary: F3, memberTypes: [WORKER_SP, CHILD] },
  },
  'Visitor Visa': {
    'Both Parents':                              { primary: F8, memberTypes: [PARENT] },
    'Single Parent':                             { primary: F8, memberTypes: [PARENT] },
    'Parents & Siblings':                        { primary: F8, memberTypes: [PARENT, SIBLING] },
    '1-2 Members':                               { primary: F8, memberTypes: [SPOUSE] },
    '1-3 Members':                               { primary: F8, memberTypes: [SPOUSE, CHILD] },
    'Spouse':                                    { primary: F8, memberTypes: [SPOUSE] },
    'Spousal Sponsorship in Process':            { primary: F8, memberTypes: [SPOUSE] },
    // Change of Status has no accompanying members — single applicant
    'Change of Status (Student/Worker to Visitor)': { primary: F12 },
  },
};

// ─── Public resolver ──────────────────────────────────────────────────────────

/**
 * Resolve which form file(s) to serve for a given case.
 *
 * @param {string}      caseType - Canonical case type (from config/caseTypes.js)
 * @param {string|null} subType  - Case sub-type value (may be null or empty string)
 * @returns {{ primary: string, additional: string|null, memberTypes: string[]|null } | null}
 *   Returns null when no HTML form is available for this case type.
 *   The caller should show a placeholder page in that case.
 */
function resolveForm(caseType, subType) {
  const type = (caseType || '').trim();
  const sub  = (subType  || '').trim() || null;

  // 1. Sub-type override — most specific, checked first
  if (sub && FORM_SUBTYPE_MAP[type]?.[sub]) {
    const entry = FORM_SUBTYPE_MAP[type][sub];
    return {
      primary:     entry.primary,
      additional:  entry.additional || null,
      memberTypes: entry.memberTypes || null,
    };
  }

  // 2. Case-type fallback
  const entry = FORM_MAP[type];
  if (entry) {
    return {
      primary:     entry.primary,
      additional:  entry.additional || null,
      memberTypes: entry.memberTypes || null,
    };
  }

  // 3. No form available — placeholder page
  return null;
}

/**
 * Resolve which additional member types are allowed for a given case.
 *
 * @param {string}      caseType - Canonical case type
 * @param {string|null} subType  - Case sub-type (optional)
 * @returns {string[]}  Array of allowed member type labels, or empty array if single-member only.
 */
function resolveMemberTypes(caseType, subType) {
  const form = resolveForm(caseType, subType);
  return form?.memberTypes || [];
}

/**
 * Does this case's form intentionally embed ALL members in one form (so it must
 * NOT be split into per-member sections even when the Family Members board lists
 * accompanying members)? True only for the spousal forms (F10 covers both
 * spouses in a single form).
 */
function formEmbedsMembers(caseType, subType) {
  const type = (caseType || '').trim();
  const sub  = (subType  || '').trim() || null;
  const entry = (sub && FORM_SUBTYPE_MAP[type]?.[sub]) || FORM_MAP[type];
  return Boolean(entry && entry.embedsAllMembers);
}

/**
 * Every form file name this build knows: each file a case type or sub-type is
 * mapped to (first or second form), plus every older edition listed in
 * LEGACY_FORM_FILES. Built from the tables on every call, so a form added to
 * the tables is known with no second list to keep in step.
 *
 * Deliberately NOT "any .html file in the folder": a build that has been
 * stepped back to an earlier map must not recognise a newer edition's file
 * just because the file is still on disk.
 */
function knownFormFiles() {
  const known = new Set();
  const add = (f) => { if (f) known.add(String(f)); };
  for (const entry of Object.values(FORM_MAP)) { add(entry.primary); add(entry.additional); }
  for (const subs of Object.values(FORM_SUBTYPE_MAP)) {
    for (const entry of Object.values(subs)) { add(entry.primary); add(entry.additional); }
  }
  for (const [current, legacy] of Object.entries(LEGACY_FORM_FILES)) { add(current); add(legacy); }
  return known;
}

/**
 * Is this a form file name a saved questionnaire file may record? True for ANY
 * name knownFormFiles() holds — of any form, not only the forms of the case at
 * hand — so a file that records another form's valid name (a corrected
 * sub-type, a member file, an older edition) is always known. Only a name that
 * exists nowhere in this build's tables is unknown. An empty name is not a
 * name: callers treat "no record" as before and never ask.
 */
function isKnownFormFile(name) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return false;
  return knownFormFiles().has(n);
}

module.exports = {
  LEGACY_FORM_FILES, FORM_EDITION_MARKERS, EDITION_RULES_FORMS, FORMS_DIR, resolveForm, resolveMemberTypes, formEmbedsMembers,
  knownFormFiles, isKnownFormFile, MEMBER_TYPE: { SPOUSE, CHILD, SPONSOR, WORKER_SP, PARENT, SIBLING } };
