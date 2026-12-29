/**
 * HTML Questionnaire Routes  —  /q
 *
 * ── Client routes ──────────────────────────────────────────────────────────
 * GET  /q/:caseRef              Serve the form (or overview / placeholder)
 * GET  /q/:caseRef/data         Return saved field data as JSON (for pre-fill)
 * POST /q/:caseRef/save         Save form data to OneDrive
 * POST /q/:caseRef/submit       Submit form data and update Monday.com
 * GET  /q/:caseRef/flags        Return active correction flags (for inline display)
 * GET  /q/:caseRef/members      Return member manifest for the case
 * POST /q/:caseRef/add-member   Add a new member (spouse/child/parent/sibling)
 * POST /q/:caseRef/remove-member Remove an unsubmitted member
 *
 * ── Staff OAuth routes (MUST be registered before /:caseRef) ──────────────
 * GET  /q/auth/monday           Start Monday OAuth flow
 * GET  /q/auth/monday/callback  Handle Monday OAuth callback
 *
 * ── Staff review routes (behind requireStaffAuth) ─────────────────────────
 * GET  /q/:caseRef/review       Staff review page
 * GET  /q/:caseRef/export-pdf   Export questionnaire as printable PDF report
 * POST /q/:caseRef/flag         Save/update correction flags
 * POST /q/:caseRef/notify       Send correction email to client
 */

'use strict';

const express  = require('express');
const axios    = require('axios');
const serviceHealth = require('../services/serviceHealth');
const { refForLog } = require('../utils/logSafe');
const router   = express.Router();

const svc    = require('../services/htmlQuestionnaireService');
const review = require('../services/htmlQuestionnaireReviewService');
const { sendMissingFieldsEmail } = require('../services/missingFieldsEmailService');
const { requireStaffAuth, tryStaffAuth, createStaffToken, setStaffCookie, clearStaffCookie } = require('../middleware/staffAuth');
const { FORMS_DIR, resolveMemberTypes, formEmbedsMembers, MEMBER_TYPE } = require('../../config/questionnaireFormMap');

// The case cockpit is gated by the ADMIN_API_KEY (not the Monday-OAuth staff
// cookie). To let the cockpit embed the questionnaire review inline, the read
// routes accept EITHER a valid staff cookie OR the admin key (header or ?key=).
// The key already grants full case access via /api/*, so this adds no new
// exposure. Mutating routes (flag/notify) keep requireStaffAuth only.
const REVIEW_ADMIN_KEY = process.env.ADMIN_API_KEY || '';
function staffOrAdminKey(req, res, next) {
  const staff = tryStaffAuth(req);
  if (staff) { req.staff = staff; return next(); }
  const key = req.headers['x-api-key'] || req.query.key || '';
  if (REVIEW_ADMIN_KEY && key === REVIEW_ADMIN_KEY) { req.staff = { name: 'TDOT Staff' }; req.isAdminKey = true; return next(); }
  return requireStaffAuth(req, res, next); // no cookie, no key → Monday OAuth login
}

// Per-case RBAC — a Monday-authenticated staffer may only touch a case they're
// assigned to (any of the 7 people columns). The admin API key and allowlisted
// admin emails see every case. This mirrors /admin/case-data so a sibling URL
// (/q/:caseRef/review, /d/...) cannot bypass the cockpit's visibility control.
// Returns true when access is allowed; otherwise writes the 403/response and
// returns false. `json` picks JSON vs an HTML error page.
async function enforceCaseAccess(req, res, caseRef, { json = false } = {}) {
  if (req.isAdminKey) return true; // shared admin key = full access
  const caseAccess = require('../services/caseAccessService');
  const viewer = caseAccess.viewerFromStaff(req.staff);
  if (viewer && viewer.isAdmin) return true; // allowlisted admin email
  let assignees;
  try {
    assignees = await review.getCaseAssignees(caseRef);
  } catch (err) {
    console.error(`[/q] assignee read failed for ${caseRef}:`, err.message);
    const status = err.transient ? 503 : 500;
    if (json) res.status(status).json({ error: err.transient ? 'Temporarily unavailable — please try again shortly.' : 'Could not verify case access.' });
    else res.status(status).type('html').send(svc.buildErrorPage('Could not verify your access to this case — please try again shortly.'));
    return false;
  }
  if (caseAccess.viewerCanSee(assignees, viewer)) return true;
  if (json) res.status(403).json({ error: 'not-assigned', message: 'You are not assigned to this case, so you cannot view it.' });
  else res.status(403).type('html').send(svc.buildErrorPage('You are not assigned to this case, so you cannot view it.'));
  return false;
}

// When embedded in the cockpit (?embed=1) strip the standalone-page chrome so
// the review sits cleanly inside the tab.
const EMBED_CSS = '<style>#print-toolbar{display:none!important}body{background:#fff!important}'
  + '.page-wrapper{padding:16px!important;max-width:none!important;margin:0!important;box-shadow:none!important}</style>';
function maybeEmbed(req, html) {
  return req.query.embed ? String(html).replace('</head>', EMBED_CSS + '</head>') : html;
}

// ─── Monday OAuth config ──────────────────────────────────────────────────────

const MONDAY_CLIENT_ID     = process.env.MONDAY_OAUTH_CLIENT_ID     || '';
const MONDAY_CLIENT_SECRET = process.env.MONDAY_OAUTH_CLIENT_SECRET || '';
const STAFF_EMAIL_DOMAIN   = process.env.STAFF_EMAIL_DOMAIN         || 'tdotimm.com';
const BASE_URL             = process.env.RENDER_URL                  || 'https://tdot-automations.onrender.com';
const REDIRECT_URI         = `${BASE_URL}/q/auth/monday/callback`;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sanitiseCaseRef(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 40);
}

function sanitiseFormKey(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 60);
}

// String(x) itself throws for a value whose toString is not a function
// (?formKey[toString]=1) - and a throw in front of a route's try answers nothing.
function safeText(raw) {
  try { return String(raw || ''); } catch (_) { return ''; }
}

// A page saves each answer as plain text: { section, label, key, value }, and
// the completion as a number. The file is written with every level of nesting
// on its own indented line, so a request that puts lists INSIDE lists in an
// answer (or in place of one, or of the completion) is written far larger than
// it came: 1,000 levels around 100,000 zeros — a 200 KB request — became a
// 200 MB file and took 730 MB of memory; 490 KB became 504 MB and 1.3 GB
// (measured 2026-12-29; the whole app waits meanwhile and can run out of
// memory). No form page sends such a thing: the save routes refuse it before
// anything is read or written. What is NOT deep is left alone, answered as it
// always was: an answer whose value is text, a number, true/false or nothing —
// or ONE plain list or object (a value sent as ["x"] or { a: 1 }) — and a
// completion sent as [90]. That much is written at most 5.5 times its size.
const PLAIN_ANSWERS_ERROR = 'fields must be plain answers (text only)';
const isPlain = (v) => v === null || typeof v !== 'object';
const eachOf  = (v, ok) => (Array.isArray(v) ? v.every(ok) : Object.keys(v).every((k) => ok(v[k])));
const isFlat  = (v) => isPlain(v) || eachOf(v, isPlain);          // plain, or one list/object of plain values
const isPlainAnswer = (f) => isPlain(f) || eachOf(f, isFlat);     // an answer: each of its own values is flat
const isPlainSave = (fields, completionPct) => isFlat(completionPct) && fields.every(isPlainAnswer);

// One query value as text. A link that carries a value twice (?t=a&t=a) arrives
// as a list: the first one is used, as the client portal and the documents page
// do. Anything that is not text counts as absent - never .trim() it blind.
function oneText(v) {
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === 'string' ? first : '';
}

// Only allow a SAME-SITE relative path as the post-login redirect target.
// Anything absolute (http://…, //evil.com) or protocol-relative is rejected to
// a safe default — otherwise a crafted /q/auth/monday?returnTo=… link turns
// the trusted login into an open redirect.
function safeReturnTo(raw) {
  let v = '';
  try { v = decodeURIComponent(String(raw || '')); } catch (_) { v = safeText(raw); }
  v = v.trim();
  // Must start with a single '/', not '//' or '/\' (protocol-relative), and
  // carry no scheme. Reject control chars / backslashes.
  if (!/^\/[^/\\]/.test(v) || /[\x00-\x1f\\]/.test(v)) return '/admin/dashboard';
  return v.slice(0, 200);
}

function buildOAuthNotConfiguredPage() {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Setup Required</title>
<style>body{font-family:'Segoe UI',sans-serif;background:#f0f4f8;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.box{background:#fff;border-radius:14px;padding:40px;max-width:540px;box-shadow:0 2px 20px rgba(0,0,0,.09)}
h1{color:#1e3a5f;font-size:20px;margin-bottom:14px}code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:13px}
p{color:#6b7280;font-size:14px;line-height:1.6;margin-bottom:10px}</style></head>
<body><div class="box">
<h1>🔧 Monday OAuth Not Configured</h1>
<p>The staff login requires a Monday OAuth app. Please set the following environment variables on Render:</p>
<ul style="color:#374151;font-size:14px;line-height:2;padding-left:20px">
  <li><code>MONDAY_OAUTH_CLIENT_ID</code></li>
  <li><code>MONDAY_OAUTH_CLIENT_SECRET</code></li>
  <li><code>STAFF_SESSION_SECRET</code></li>
  <li><code>STAFF_EMAIL_DOMAIN</code> (default: tdotimm.com)</li>
</ul>
<p>See the setup instructions in the project README for how to create the Monday app and retrieve these values.</p>
</div></body></html>`;
}

// "Nothing to review yet" notices (Faran 2026-10-30): the app only knows no answers were
// SAVED where it looked, so the wording never claims the client did nothing.
const RESEND_HINT = ' If the client says they did not get their link, open “🏠 Client portal” at the top of the case page and use “Resend portal access email” in the Client access box (needs Monday sign-in).';
const oldFormNote = (n) => ` Note: its ${n} statutory Yes/No rows were not captured by the form before 2026-09-09 — the client must answer them again.`;

// ─── Staff OAuth — /q/auth/monday  (MUST be before /:caseRef) ───────────────

router.get('/auth/monday', (req, res) => {
  if (!MONDAY_CLIENT_ID || !MONDAY_CLIENT_SECRET) {
    return res.status(503).type('html').send(buildOAuthNotConfiguredPage());
  }

  // State = base64(timestamp + returnTo) — simple CSRF protection.
  // returnTo is validated to a same-site relative path (no open redirect).
  const returnTo  = safeReturnTo(req.query.returnTo || '/admin/dashboard');
  const state     = Buffer.from(JSON.stringify({ ts: Date.now(), returnTo })).toString('base64url');

  // Store state in a short-lived cookie for verification on callback
  res.cookie('tdot_oauth_state', state, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge:   5 * 60 * 1000, // 5 minutes
  });

  const url = new URL('https://auth.monday.com/oauth2/authorize');
  url.searchParams.set('client_id',     MONDAY_CLIENT_ID);
  url.searchParams.set('redirect_uri',  REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state',         state);

  return res.redirect(url.toString());
});

// ─── Staff OAuth callback — /q/auth/monday/callback ──────────────────────────

router.get('/auth/monday/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    console.error('[StaffAuth] OAuth error from Monday:', error);
    return res.status(403).type('html').send(
      svc.buildErrorPage('Monday login was cancelled or denied. Please try again.')
    );
  }

  // Verify state cookie to prevent CSRF
  const savedState = req.cookies?.tdot_oauth_state;
  if (!savedState || savedState !== state) {
    return res.status(403).type('html').send(
      svc.buildErrorPage('Invalid login state — please try again.')
    );
  }

  let returnTo = '/';
  try {
    const parsed = JSON.parse(Buffer.from(state, 'base64url').toString());
    returnTo = parsed.returnTo || '/';
  } catch (_) {}

  res.clearCookie('tdot_oauth_state');

  // Exchange code for access token
  let accessToken;
  try {
    const tokenRes = await axios.post(
      'https://auth.monday.com/oauth2/token',
      new URLSearchParams({
        client_id:     MONDAY_CLIENT_ID,
        client_secret: MONDAY_CLIENT_SECRET,
        redirect_uri:  REDIRECT_URI,
        code:          String(code),
        grant_type:    'authorization_code',
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    accessToken = tokenRes.data.access_token;
  } catch (err) {
    try { serviceHealth.note('monday', 'login', false, serviceHealth.codeFromError(err), serviceHealth.statusFromError(err)); } catch (_) {}
    console.error('[StaffAuth] Token exchange failed:', err.response?.data || err.message);
    return res.status(500).type('html').send(
      svc.buildErrorPage('Login failed — could not exchange code for token. Please try again.')
    );
  }

  // Fetch the authenticated Monday user's identity
  let me;
  try {
    const meRes = await axios.post(
      'https://api.monday.com/v2',
      { query: '{ me { id name email teams { id } } }' },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    me = meRes.data?.data?.me;
    try { serviceHealth.note('monday', 'login', true); } catch (_) {}
  } catch (err) {
    try { serviceHealth.note('monday', 'login', false, serviceHealth.codeFromError(err), serviceHealth.statusFromError(err)); } catch (_) {}
    console.error('[StaffAuth] Monday user lookup failed:', err.response?.data || err.message);
    return res.status(500).type('html').send(
      svc.buildErrorPage('Login failed — could not verify your Monday identity.')
    );
  }

  if (!me || !me.email) {
    return res.status(403).type('html').send(
      svc.buildErrorPage('Could not retrieve your Monday account details.')
    );
  }

  // Verify the user is from an allowed organisation.
  // STAFF_EMAIL_DOMAIN may be a comma-separated list, e.g. "tdotimm.com,gmail.com"
  if (STAFF_EMAIL_DOMAIN) {
    const allowedDomains = STAFF_EMAIL_DOMAIN.split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
    const emailLower     = me.email.toLowerCase();
    const allowed        = allowedDomains.some(d => emailLower.endsWith('@' + d));
    if (!allowed) {
      console.warn(`[StaffAuth] Access denied — email ${me.email} not in [${allowedDomains.join(', ')}]`);
      return res.status(403).type('html').send(
        svc.buildErrorPage(`Access is restricted to: ${allowedDomains.join(', ')} accounts.`)
      );
    }
  }

  // Issue the staff session cookie
  const teamIds = Array.isArray(me.teams) ? me.teams.map((t) => String(t.id)) : [];
  const sessionToken = createStaffToken({ id: me.id, name: me.name, email: me.email, teamIds });
  setStaffCookie(res, sessionToken);

  console.log(`[StaffAuth] Staff login — ${me.name} (${me.email})`);
  return res.redirect(safeReturnTo(returnTo));
});

// ─── Staff sign-out — POST /q/auth/logout  (MUST be before /:caseRef) ────────
// Sign Out on every staff page calls this, so the next person at the computer
// is not taken for the last one (2026-10-31). The cookie is httpOnly — only the
// server can clear it. The custom header means another website cannot sign
// staff out with a hidden form (a plain form cannot send it).

router.post('/auth/logout', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.get('X-Tdot-Signout') !== '1') return res.status(400).json({ ok: false, error: 'Sign out from the Sign Out button.' });
  const was = tryStaffAuth(req);
  clearStaffCookie(res);
  if (was) console.log(`[StaffAuth] Staff sign-out — ${was.name} (${was.email})`);
  return res.json({ ok: true });
});

// ─── Staff review page — GET /q/:caseRef/review ──────────────────────────────

router.get('/:caseRef/review', staffOrAdminKey, async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const formKey = sanitiseFormKey(safeText(req.query.formKey || 'primary'));

  try {
    if (!(await enforceCaseAccess(req, res, caseRef))) return;
    const caseDetails = await review.getCaseDetails(caseRef);
    if (!caseDetails) {
      return res.status(404).type('html').send(svc.buildErrorPage('Case not found.'));
    }

    const { clientName, caseType, caseSubType } = caseDetails;

    // Resolve form files and check for multi-member case
    const { resolveForm } = require('../../config/questionnaireFormMap');
    // Era-aware: a case pinned to the April form must be REVIEWED against the
    // April form too — raw resolveForm here rendered legacy answers against
    // the refreshed file (blank-looking fields, mis-keyed flags).
    const formFiles   = (await svc.versionFormFilesForCase({ clientName, caseRef,
      formFiles: resolveForm(caseType, caseSubType) })) || {};
    const memberTypes = resolveMemberTypes(caseType, caseSubType);
    const hasTwo      = Boolean(formFiles?.additional);
    let   isMultiMember = memberTypes.length > 0;
    // Board-aware fallback (mirrors the serve route): review per-member even for a
    // case type with no configured member-types, when the board lists >1 member.
    if (!isMultiMember && !formEmbedsMembers(caseType, caseSubType)) {
      const bm = await svc.loadMembers({ clientName, caseRef }); // cached
      if (bm.length > 1) isMultiMember = true;
    }

    // Determine which form file to review (primary vs additional)
    const isAdditionalReview = (formKey === 'additional' || formKey.endsWith('-additional'));
    const reviewFormFile     = isAdditionalReview ? formFiles.additional : formFiles.primary;
    const formKeySuffix      = isAdditionalReview ? '-additional' : '';

    // ── Multi-member review: show all members in one page ──────────────────
    if (isMultiMember && (formKey === 'primary' || formKey === 'additional' || !req.query.formKey)) {
      const members = await svc.loadMembers({ clientName, caseRef });
      const allMembersData = [];
      for (const member of members) {
        const [mFields, mFlags] = await Promise.all([
          svc.loadFormData({ clientName, caseRef, formKey: member.key + formKeySuffix }),
          review.loadFlags({ clientName, caseRef, formKey: member.key + formKeySuffix }),
        ]);
        const stripped = svc.stripLegacyStatutoryPairs(mFields, { keep: true });
        allMembersData.push({ ...member, fields: stripped.fields, flags: mFlags, notRecorded: stripped.notRecorded.length });
      }

      const anyData = allMembersData.some(m =>
        m.fields.length > 0 && m.fields.some(f => f.value && f.value.trim())
      );
      if (!anyData) {
        const lost = allMembersData.reduce((n, m) => n + (m.notRecorded || 0), 0);
        // An old form whose statutory rows were never captured proves the client had the link,
        // so it gets that note instead of the resend hint.
        return res.type('html').send(maybeEmbed(req, svc.buildErrorPage(
          'No answers have been saved for this questionnaire yet, so there is nothing to review.' + (lost ? oldFormNote(lost) : RESEND_HINT),
          { notice: true, title: 'Nothing to review yet' }
        )));
      }

      const formFile = reviewFormFile || formFiles.primary;
      if (!formFile) {
        return res.status(404).type('html').send(svc.buildErrorPage('Form file not found for this case type.'));
      }

      return res.type('html').send(maybeEmbed(req, svc.buildReviewFormPage({
        formFile,
        caseRef,
        formKey: 'primary' + formKeySuffix,
        staffName:    req.staff.name,
        savedFields:  allMembersData[0].fields,
        savedFlags:   allMembersData[0].flags,
        members:      require('../utils/familyRoleLabels').decorateMembers(caseType, allMembersData, caseSubType),
        formKeySuffix,
      })));
    }

    // ── Single-member review (original logic) ──────────────────────────────
    const [rawFields, flags] = await Promise.all([
      svc.loadFormData({ clientName, caseRef, formKey }),
      review.loadFlags({ clientName, caseRef, formKey }),
    ]);
    // Pre-2026-09-09 statutory placeholder pairs become ONE "not recorded"
    // marker per row (value '', notRecorded:true) — the page shows a note
    // instead of the fake "No" the old engine displayed.
    const { fields, notRecorded } = svc.stripLegacyStatutoryPairs(rawFields, { keep: true });

    const hasData = fields.some(f => f.value && f.value.trim() !== '');

    if (!fields.length || !hasData) {
      return res.type('html').send(maybeEmbed(req, svc.buildErrorPage(
        fields.length
          ? 'The client has opened the questionnaire, but no answers have been saved yet. Please ask them to complete and submit it before reviewing.' + (notRecorded.length ? oldFormNote(notRecorded.length) : '')
          : 'No answers have been saved for this questionnaire yet, so there is nothing to review.' + RESEND_HINT,
        { notice: true, title: fields.length ? 'No answers yet' : 'Nothing to review yet' }
      )));
    }

    const formFile = (formKey === 'additional' || formKey.endsWith('-additional'))
      ? formFiles.additional
      : formFiles.primary;

    if (!formFile) {
      return res.status(404).type('html').send(svc.buildErrorPage('Form file not found for this case type.'));
    }

    const html = svc.buildReviewFormPage({
      formFile,
      caseRef,
      formKey,
      staffName:   req.staff.name,
      savedFields: fields,
      savedFlags:  flags,
    });

    return res.type('html').send(maybeEmbed(req, html));
  } catch (err) {
    console.error(`[/q/review] Error for ${caseRef}:`, err.message);
    return res.status(500).type('html').send(svc.buildErrorPage('An error occurred loading the review page.'));
  }
});

// ─── PDF export — GET /q/:caseRef/export-pdf ─────────────────────────────────
//
// Serves a real PDF (the same consultant-readable layout the saved
// questionnaire PDFs use), built on demand from the saved JSON truth files.
//   ?formKey=<key>  → that one form (the review bar)
//   no formKey      → the whole case: every saved form, primary first (cockpit)
// Staff correction flags are printed beside the answers. Read-only.

router.get('/:caseRef/export-pdf', staffOrAdminKey, async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  // ?formKey present → exactly that stored form (an empty/invalid value is an error, never "the whole case")
  const rawKey  = req.query.formKey;
  const formKey = rawKey === undefined ? null : sanitiseFormKey(safeText(rawKey));
  if (rawKey !== undefined && (!safeText(rawKey).trim() || !formKey)) {
    return res.status(400).type('html').send(svc.buildErrorPage('Unknown form.'));
  }

  try {
    if (!(await enforceCaseAccess(req, res, caseRef))) return;
    const caseDetails = await review.getCaseDetails(caseRef);
    if (!caseDetails) {
      return res.status(404).type('html').send(svc.buildErrorPage('Case not found.'));
    }
    const { clientName, caseType, caseSubType, qCompletionStatus } = caseDetails;
    const formFiles = svc.resolveForm(caseType, caseSubType);

    const result = await require('../services/questionnairePdfService').exportCasePdf({
      clientName, caseRef, formFiles, formKey, caseType, caseSubType,
      caseDone: String(qCompletionStatus || '').trim().toLowerCase() === 'done',
      loadFlags: (k) => review.loadFlags({ clientName, caseRef, formKey: k }),
    });
    if (!result) {
      return res.type('html').send(svc.buildErrorPage(
        'No saved answers were found for this form, so there is nothing to export.',
        { notice: true, title: 'Nothing to export yet' }
      ));
    }
    const filename = `Questionnaire-${caseRef}${formKey ? '-' + formKey : ''}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    console.log(`[/q/export-pdf] ${caseRef}${formKey ? '/' + formKey : ' (all forms)'} → ${result.forms.length} form(s), ${result.buffer.length} bytes, by ${req.staff?.name || 'staff'}`);
    return res.send(result.buffer);
  } catch (err) {
    console.error(`[/q/export-pdf] Error for ${caseRef}:`, err.message);
    if (err.transient) return res.status(503).type('html').send(svc.buildErrorPage('Our document system is temporarily unavailable — please try again in a few minutes.'));
    return res.status(500).type('html').send(svc.buildErrorPage('An error occurred generating the PDF export.'));
  }
});

// ─── Save flags — POST /q/:caseRef/flag ──────────────────────────────────────

router.post('/:caseRef/flag', requireStaffAuth, async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { formKey, flags } = req.body || {};

  if (!flags || typeof flags !== 'object') {
    return res.status(400).json({ error: 'flags must be an object' });
  }

  try {
    if (!(await enforceCaseAccess(req, res, caseRef, { json: true }))) return;
    const caseDetails = await review.getCaseDetails(caseRef);
    if (!caseDetails) return res.status(404).json({ error: 'Case not found' });

    const { clientName } = caseDetails;
    const key = sanitiseFormKey(formKey || 'primary');

    // The client's reply to a flag lives ON the flag object (clientReply /
    // clientRepliedAt). The review page POSTs the whole in-memory flags map,
    // which was seeded WITHOUT those reply fields — saving it wholesale would
    // erase every client reply (and a stale tab would resurrect deleted flags).
    // Preserve the stored reply for each key the staff kept, and keep the save
    // as the authoritative set of flags (so an intentional un-flag still drops).
    const existing = await review.loadFlags({ clientName, caseRef, formKey: key }).catch(() => ({}));
    const enrichedFlags = {};
    for (const [k, flag] of Object.entries(flags)) {
      const prior = existing[k] || {};
      enrichedFlags[k] = {
        ...flag,
        flaggedBy:      req.staff.name,
        flaggedByEmail: req.staff.email,
        flaggedAt:      new Date().toISOString(),
      };
      // Carry the client's reply forward (the client owns it, not the editor).
      if (prior.clientReply    && enrichedFlags[k].clientReply    === undefined) enrichedFlags[k].clientReply    = prior.clientReply;
      if (prior.clientRepliedAt && enrichedFlags[k].clientRepliedAt === undefined) enrichedFlags[k].clientRepliedAt = prior.clientRepliedAt;
    }

    await review.saveFlags({ clientName, caseRef, formKey: key, flags: enrichedFlags });
    return res.json({ ok: true, count: Object.keys(enrichedFlags).length });
  } catch (err) {
    console.error(`[/q/flag] Error for ${caseRef}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Send correction notification — POST /q/:caseRef/notify ──────────────────

router.post('/:caseRef/notify', requireStaffAuth, async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { formKey } = req.body || {};

  try {
    if (!(await enforceCaseAccess(req, res, caseRef, { json: true }))) return;
    const caseDetails = await review.getCaseDetails(caseRef);
    if (!caseDetails) return res.status(404).json({ error: 'Case not found' });

    const { clientName } = caseDetails;
    const key = sanitiseFormKey(formKey || 'primary');

    // the member's name as the review page shows it (a real name, a Super
    // Visa's "Second parent"); without a manifest entry the email names them
    // from the form key, as before
    let memberLabel;
    try {
      const mk = key.replace(/-additional$/, '');
      const member = (await svc.loadMembers({ clientName, caseRef })).find((m) => m && m.key === mk);
      if (member) {
        const shown = require('../utils/familyRoleLabels').decorateMembers(caseDetails.caseType, [member], caseDetails.caseSubType)[0].label || '';
        memberLabel = (mk === 'primary' && shown === String(member.label || '')) ? '' : shown;
      }
    } catch (_) { /* named from the key */ }

    const [flags, formFields] = await Promise.all([
      review.loadFlags({ clientName, caseRef, formKey: key }),
      svc.loadFormData({ clientName, caseRef, formKey: key }),
    ]);

    if (!Object.keys(flags).length) {
      return res.status(400).json({ error: 'No flags to send — flag at least one field first.' });
    }

    await review.sendCorrectionEmail({
      caseRef,
      formKey:    key,
      caseDetails,
      memberLabel,
      flags,
      formFields,
      staffName:  req.staff.name,
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q/notify] Error for ${caseRef}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Send consolidated correction notification — POST /q/:caseRef/notify-all ─
// Sends a SINGLE email with sections for each family member instead of
// separate emails per member.

router.post('/:caseRef/notify-all', requireStaffAuth, async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { memberKeys, formKeySuffix } = req.body || {};

  if (!Array.isArray(memberKeys) || !memberKeys.length) {
    return res.status(400).json({ error: 'memberKeys must be a non-empty array' });
  }

  try {
    if (!(await enforceCaseAccess(req, res, caseRef, { json: true }))) return;
    const caseDetails = await review.getCaseDetails(caseRef);
    if (!caseDetails) return res.status(404).json({ error: 'Case not found' });

    const { clientName } = caseDetails;
    const suffix = sanitiseFormKey(formKeySuffix || '');

    // Load members manifest for labels/types — named for the case (a Super Visa's "Second parent")
    const members = require('../utils/familyRoleLabels').decorateMembers(caseDetails.caseType, await svc.loadMembers({ clientName, caseRef }), caseDetails.caseSubType);
    const memberMap = {};
    for (const m of members) memberMap[m.key] = m;

    // Load flags + form data for each member in parallel
    const memberEntries = await Promise.all(
      memberKeys.map(async (mk) => {
        const fk = sanitiseFormKey(mk) + suffix;
        const [flags, formFields] = await Promise.all([
          review.loadFlags({ clientName, caseRef, formKey: fk }),
          svc.loadFormData({ clientName, caseRef, formKey: fk }),
        ]);
        const member = memberMap[mk] || { key: mk, label: mk, type: 'Principal Applicant' };
        return {
          memberKey: mk,
          formKey:   fk,
          label:     member.label || mk,
          type:      member.type  || 'Principal Applicant',
          flags,
          formFields,
        };
      })
    );

    // Filter to only members with flags
    const withFlags = memberEntries.filter(m => Object.keys(m.flags).length > 0);
    if (!withFlags.length) {
      return res.status(400).json({ error: 'No flags to send — flag at least one field first.' });
    }

    await review.sendConsolidatedCorrectionEmail({
      caseRef,
      memberEntries: withFlags,
      caseDetails,
      staffName: req.staff.name,
    });

    return res.json({ ok: true, memberCount: withFlags.length });
  } catch (err) {
    console.error(`[/q/notify-all] Error for ${caseRef}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Client flags endpoint — GET /q/:caseRef/flags ───────────────────────────
// Used by the injected client-side script to show inline flag notes.

router.get('/:caseRef/flags', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const token   = oneText(req.query.t).trim();
  const formKey = sanitiseFormKey(safeText(req.query.formKey || 'primary'));

  try {
    const { clientName } = await svc.validateAccess(caseRef, token);
    const flags = await review.loadFlags({ clientName, caseRef, formKey });
    // Return comment + client reply per key — don't expose officer email/name to client
    const clientFlags = {};
    for (const [key, flag] of Object.entries(flags)) {
      clientFlags[key] = { comment: flag.comment };
      if (flag.clientReply)    clientFlags[key].clientReply    = flag.clientReply;
      if (flag.clientRepliedAt) clientFlags[key].clientRepliedAt = flag.clientRepliedAt;
    }
    return res.json({ flags: clientFlags });
  } catch (err) {
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    return res.status(403).json({ error: err.message });
  }
});

// ─── Client: POST /q/:caseRef/reply-flag  — Reply to a flagged field ────────

router.post('/:caseRef/reply-flag', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { token, formKey, fieldKey, reply } = req.body || {};

  if (typeof reply !== 'string' || !reply.trim()) {
    return res.status(400).json({ error: 'Reply cannot be empty.' });
  }
  if (!fieldKey) {
    return res.status(400).json({ error: 'fieldKey is required.' });
  }

  try {
    const { clientName } = await svc.validateAccess(caseRef, token);
    const key = sanitiseFormKey(formKey || 'primary');

    // Load existing flags, add the reply, save back
    const flags = await review.loadFlags({ clientName, caseRef, formKey: key });
    const flag = flags[fieldKey];
    // Only a key the flags file itself holds is a flag. A name every object answers to ("__proto__",
    // "constructor", "toString") is not one: writing the reply there would put it on every case.
    if (!flag || !Object.prototype.hasOwnProperty.call(flags, fieldKey)) {
      return res.status(404).json({ error: 'Flag not found for this field.' });
    }

    flag.clientReply     = reply.trim();
    flag.clientRepliedAt = new Date().toISOString();
    await review.saveFlags({ clientName, caseRef, formKey: key, flags });

    console.log(`[/q/reply-flag] Client replied to flag ${fieldKey} for ${caseRef}/${key}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q/reply-flag] Error for ${caseRef}:`, err.message);
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    const is403 = err.message.includes('token') || err.message.includes('not found');
    return res.status(is403 ? 403 : 500).json({ error: err.message });
  }
});

// ─── Client: GET /q/:caseRef/data  — Return saved field data for pre-fill ────

router.get('/:caseRef/data', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const token   = oneText(req.query.t).trim();
  const formKey = sanitiseFormKey(safeText(req.query.formKey || 'primary'));

  let clientName;
  try {
    ({ clientName } = await svc.validateAccess(caseRef, token));
  } catch (err) {
    console.error(`[/q] Data access error for ${caseRef}:`, err.message);
    // validateAccess also resolves the form era from storage — a transient
    // failure there is an outage, not a bad token, and must NOT 403 (the
    // client engine freezes on any non-ok, but the message should be honest).
    if (err.transient) return res.status(503).json({ error: 'Saved answers are temporarily unavailable. Please try again shortly.', retriable: true });
    return res.status(403).json({ error: err.message });
  }
  try {
    // Pre-2026-09-09 statutory placeholder pairs are dropped: the client must
    // answer those rows again rather than have a fake "Yes" restored.
    // refuseUnknownFormFile: a file recorded on a form edition this build does
    // not know (the app was stepped back) is not pre-filled into an older page —
    // the client gets the same "temporarily unavailable" as a storage outage.
    const { fields } = svc.stripLegacyStatutoryPairs(await svc.loadFormData({ clientName, caseRef, formKey, refuseUnknownFormFile: true }));
    return res.json({ fields });
  } catch (err) {
    // Storage failure is NOT "no data" and NOT "access denied" — tell the
    // client engine so it freezes server writes instead of pre-filling blank.
    console.error(`[/q] Data load error for ${caseRef}:`, err.message);
    return res.status(503).json({ error: 'Saved answers are temporarily unavailable. Please try again shortly.', retriable: true });
  }
});

// ─── Client: POST /q/:caseRef/save  — Save questionnaire data ────────────────

router.post('/:caseRef/save', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { token, formKey, fields, completionPct, aggregatePct, manual, manualSync, memberLabel, missingSections, missingByMember, formFile: echoedFormFile } = req.body || {};

  if (!Array.isArray(fields)) {
    return res.status(400).json({ error: 'fields must be an array' });
  }

  try {
    if (!isPlainSave(fields, completionPct)) return res.status(400).json({ error: PLAIN_ANSWERS_ERROR });
    const { itemId, clientName, formFiles } = await svc.validateAccess(caseRef, token);
    const savedKey = sanitiseFormKey(formKey || 'primary');
    // checkForm = the form's name is the request's own: a form this case does not
    // have is refused with 409 and nothing is written (svc.assertFormsOfCase).
    // servedFormFile = the edition the case is served NOW: a save from a page
    // left open on the OTHER edition, over answers typed on this one, is
    // refused with 409 (svc._isStaleEditionSave). What is RECORDED is still
    // only the validated echo.
    await svc.saveFormData({ clientName, caseRef, itemId, formKey: savedKey, fields, completionPct: completionPct || 0,
      checkForm: true,
      // The era the client was actually LOOKING at (validated echo) — never a
      // save-time server guess, which can diverge from the served page.
      formFile: svc.validSaveFormFile(formFiles, savedKey, echoedFormFile),
      servedFormFile: svc.formFileForKey(formFiles, savedKey) });

    // Fire-and-forget: keep the Client Master "Q Readiness" % and "Q Completion
    // Status" current (Working on it) so the board, cockpit and portal show
    // progress before the client ever clicks Submit. The board % is derived
    // server-side from every member file (one formula everywhere); the page's
    // own number (`aggregatePct`, else completionPct) is only the fallback.
    // Never awaited — a Monday hiccup can never fail the save.
    const pagePct = Number((aggregatePct != null && aggregatePct !== '') ? aggregatePct : completionPct);
    // A multi-member manual save posts one request per member; only the LAST
    // carries manualSync so the immediate sync sees every file (older engine
    // payloads have no flag → treated as immediate, as before).
    svc.syncProgressToMonday({
      itemId, caseRef, clientName, formFiles,
      pct: Number.isFinite(pagePct) ? pagePct : 0,
      immediate: manual === true && manualSync !== false,
    });

    // Fire-and-forget: keep ONE current PDF per form alongside the JSON
    // (questionnaire-{caseRef}-{formKey}.pdf, overwritten on every save —
    // user request 2026-08-29). A manual "Save Progress" regenerates now;
    // the 60s autosave is throttled to one PDF per window (latest fields).
    // Never awaited — a PDF failure can never block or fail the save.
    try {
      const usesAdditional = savedKey === 'additional' || savedKey.endsWith('-additional');
      const draftFormFile  = (usesAdditional && formFiles?.additional) ? formFiles.additional : (formFiles?.primary || '');
      const draftFormTitle = draftFormFile.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();
      require('../services/questionnairePdfService').scheduleDraftPdf({
        clientName, caseRef, formKey: savedKey, formLabel: draftFormTitle,
        memberLabel: memberLabel || 'Primary Applicant',
        completionPct: completionPct || 0, fields, savedAt: new Date().toISOString(),
      }, { immediate: manual === true });
    } catch (e) { console.warn(`[/q] draft PDF scheduling failed for ${caseRef}/${savedKey}: ${e.message}`); }

    // Fire-and-forget: missing-fields email (only on manual save, throttled 24h server-side).
    // Multi-member uses `missingByMember` (aggregated, attached to first save call only);
    // single-member uses `missingSections` for the current member.
    let aggregated = null;
    if (Array.isArray(missingByMember) && missingByMember.length) {
      aggregated = missingByMember;
    } else if (Array.isArray(missingSections) && missingSections.length) {
      aggregated = [{ memberLabel: memberLabel || 'Primary Applicant', sections: missingSections }];
    }
    if (aggregated) {
      sendMissingFieldsEmail({
        caseRef,
        isSubmit: false,
        manual:   manual === true,
        missingByMember: aggregated,
      }).catch(err => console.warn(`[/q] Missing-fields email (save) failed for ${caseRef}:`, err.message));
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q] Save error for ${caseRef}:`, err.message);
    if (err.staleEdition) return res.status(409).json({ error: svc.STALE_EDITION_MESSAGE, reload: true });
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    return res.status(err.message.includes('token') ? 403 : 500).json({ error: err.message });
  }
});

// ─── Client: POST /q/:caseRef/submit  — Submit and update Monday.com ─────────

router.post('/:caseRef/submit', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { token, formKey, fields, completionPct, memberLabel, missingSections } = req.body || {};

  if (!Array.isArray(fields)) {
    return res.status(400).json({ error: 'fields must be an array' });
  }

  // Server-side submission gate — defense in depth. The client also gates
  // the submit button at the same threshold; this enforces it for any
  // request that bypassed the UI (devtools, scripted calls, stale cache).
  let pct = 0;
  try { pct = Number(completionPct) || 0; } catch (_) { /* cannot be made a number: counts as 0 */ }
  if (pct < svc.SUBMIT_THRESHOLD_PCT) {
    return res.status(400).json({
      error:     `Submission requires at least ${svc.SUBMIT_THRESHOLD_PCT}% completion (received ${pct}%). Please complete more fields and try again.`,
      threshold: svc.SUBMIT_THRESHOLD_PCT,
      received:  pct,
    });
  }

  try {
    if (!isPlainSave(fields, completionPct)) return res.status(400).json({ error: PLAIN_ANSWERS_ERROR });
    const { itemId, clientName, caseType, caseSubType, formFiles } = await svc.validateAccess(caseRef, token);

    const key       = sanitiseFormKey(formKey || 'primary');
    const formTitle = key === 'additional' && formFiles?.additional
      ? formFiles.additional.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim()
      : (formFiles?.primary || '').replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();

    await svc.saveFormData({ clientName, caseRef, itemId, formKey: key, fields, completionPct: completionPct || 0,
      checkForm: true,
      formFile: svc.validSaveFormFile(formFiles, key, (req.body || {}).formFile),
      servedFormFile: svc.formFileForKey(formFiles, key) });
    await svc.markSubmitted({ itemId, caseRef, caseType, caseSubType, formKey: key, formLabel: formTitle, completionPct: completionPct || 0, clientName, formFiles });

    // Fire-and-forget: on submit, always email if there are missing fields (no throttle)
    if (Array.isArray(missingSections) && missingSections.length) {
      sendMissingFieldsEmail({
        caseRef,
        isSubmit: true,
        manual:   true,
        missingByMember: [{ memberLabel: memberLabel || 'Primary Applicant', sections: missingSections }],
      }).catch(err => console.warn(`[/q] Missing-fields email (submit) failed for ${caseRef}:`, err.message));
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q] Submit error for ${caseRef}:`, err.message);
    if (err.staleEdition) return res.status(409).json({ error: svc.STALE_EDITION_MESSAGE, reload: true });
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    return res.status(err.message.includes('token') ? 403 : 500).json({ error: err.message });
  }
});

// ─── Client: POST /q/:caseRef/submit-all  — Batch submit all members ────────
// Saves each member's data and posts ONE audit comment so the case officer
// gets a single notification instead of one per family member.

router.post('/:caseRef/submit-all', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const { token } = req.body || {};
  let memberSubmissions = (req.body || {}).members;

  if (!Array.isArray(memberSubmissions) || !memberSubmissions.length) {
    return res.status(400).json({ error: 'members must be a non-empty array of { formKey, fields, completionPct }' });
  }

  // Server-side submission gate — aggregate completion across all members.
  // Same threshold as the single-member /submit route. The client computes
  // the same aggregate before allowing the button click; this is a
  // defense-in-depth check for crafted requests.
  //
  // Math: aggregate = sum(filled) / sum(total). This is field-weighted —
  // a Spouse with 200 fields and a Dependent with 50 fields contribute
  // proportionally rather than counting equally. This is the same formula
  // the client uses in getProgress(), so the client gate and the server
  // gate always agree.
  //
  // Falls back to averaging per-member rounded percentages if the client
  // didn't send raw counts (older clients or unusual payloads). The
  // fallback is mathematically less accurate but keeps the gate
  // functional rather than rejecting the request outright.
  const sumCompletion = () => {
    const totalFields  = memberSubmissions.reduce((s, sub) => s + (Number(sub.total)  || 0), 0);
    const filledFields = memberSubmissions.reduce((s, sub) => s + (Number(sub.filled) || 0), 0);
    if (totalFields > 0) {
      return Math.round((filledFields / totalFields) * 100);
    }
    // Fallback path — raw counts missing
    const pcts = memberSubmissions
      .map(s => Number(s.completionPct))
      .filter(n => Number.isFinite(n));
    if (!pcts.length) return 0;
    return Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length);
  };
  // A member the sum cannot read (a null member, a count that cannot be made a
  // number) is a bad members value — the same answer as above, never a throw
  // out here before the try (which would answer nothing).
  let aggregatePct;
  try { aggregatePct = sumCompletion(); } catch (_) {
    return res.status(400).json({ error: 'members must be a non-empty array of { formKey, fields, completionPct }' });
  }
  if (aggregatePct < svc.SUBMIT_THRESHOLD_PCT) {
    return res.status(400).json({
      error:     `Submission requires at least ${svc.SUBMIT_THRESHOLD_PCT}% average completion across all family members (received ${aggregatePct}%). Please complete more fields and try again.`,
      threshold: svc.SUBMIT_THRESHOLD_PCT,
      received:  aggregatePct,
    });
  }

  try {
    // every member's answers are plain (see isPlainSave) — before anything is read or written
    for (const sub of memberSubmissions) {
      // a member without answers would be marked submitted with nothing saved — a page always sends the list
      if (!Array.isArray(sub.fields)) return res.status(400).json({ error: 'members must be a non-empty array of { formKey, fields, completionPct }' });
      if (!isPlainSave(sub.fields, sub.completionPct)) return res.status(400).json({ error: PLAIN_ANSWERS_ERROR });
    }
    // One cleaned name from here on: the submission PDF is named after it too, and
    // a raw "/../" in it reached another client's folder.
    memberSubmissions = memberSubmissions.map((sub) => ({ ...sub, formKey: sanitiseFormKey(sub.formKey) }));
    const { itemId, clientName, caseType, caseSubType, formFiles } = await svc.validateAccess(caseRef, token);

    const formTitle = (formFiles?.primary || '').replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();

    // Decide BEFORE anything is written (review 2026-11-30): a page showing an
    // edition of the form the case is no longer on is refused as a whole. Until
    // now each member was judged as it was saved, so a member whose own file
    // held no answers was written — recording the stale page's edition and
    // moving the case — while the answer was still 409. A refusal here throws
    // err.staleEdition (→ 409 below); a failed read throws err.transient (→ 503).
    const editionChecked = new Set();
    for (const sub of memberSubmissions) {
      if (!Array.isArray(sub.fields)) continue;
      const checkKey = sanitiseFormKey(sub.formKey);
      const echoed   = svc.validSaveFormFile(formFiles, checkKey, sub.formFile || (req.body || {}).formFile);
      const servedNow = svc.formFileForKey(formFiles, checkKey);
      if (editionChecked.has(`${echoed}\n${servedNow}`)) continue;
      editionChecked.add(`${echoed}\n${servedNow}`);
      await svc.assertSaveNotStale({ clientName, caseRef, formKey: checkKey, formFile: echoed, servedFormFile: servedNow });
    }

    // …and one that names a form this case does not have, the same way: 409, nothing written.
    await svc.assertFormsOfCase({ clientName, caseRef, formKeys: memberSubmissions.map((sub) => sub.formKey) });

    // Save each member's form data first — all must succeed before marking submitted
    const saveErrors = [];
    let saveTransient = false;
    let saveStale = false;
    for (const sub of memberSubmissions) {
      if (!Array.isArray(sub.fields)) continue;
      try {
        const subKey = sanitiseFormKey(sub.formKey);
        await svc.saveFormData({
          clientName, caseRef, itemId,
          formKey:       subKey,
          fields:        sub.fields,
          completionPct: sub.completionPct || 0,
          formFile:      svc.validSaveFormFile(formFiles, subKey, sub.formFile || (req.body || {}).formFile),
          servedFormFile: svc.formFileForKey(formFiles, subKey),
        });
      } catch (saveErr) {
        console.error(`[/q] Failed to save member ${sub.formKey}:`, saveErr.message);
        saveErrors.push(sub.formKey);
        if (saveErr && saveErr.transient) saveTransient = true;
        // Another page saved between the check above and this save: stop at
        // once — no later member is written after a refusal.
        if (saveErr && saveErr.staleEdition) { saveStale = true; break; }
      }
    }
    // The page shows an edition of the form the case is no longer on: the
    // client must reload — nothing is marked submitted.
    if (saveErrors.length && saveStale) {
      return res.status(409).json({ error: svc.STALE_EDITION_MESSAGE, reload: true });
    }
    // A storage blip is "try again", not a hard failure — the page keeps the
    // client's answers and the next attempt normally succeeds.
    if (saveErrors.length && saveTransient) {
      return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    }
    if (saveErrors.length) {
      return res.status(500).json({ error: `Failed to save data for: ${saveErrors.join(', ')}. Submission aborted.` });
    }

    // All saves succeeded — do the batch submit (single Monday update + single audit comment)
    await svc.markAllSubmitted({
      itemId, caseRef, caseType, caseSubType, formLabel: formTitle, clientName, formFiles,
      memberSubmissions,
    });

    // Fire-and-forget: aggregate missing fields across members → ONE consolidated email (no throttle on submit)
    const missingByMember = memberSubmissions
      .filter(s => Array.isArray(s.missingSections) && s.missingSections.length)
      .map(s => ({ memberLabel: s.memberLabel || s.formKey, sections: s.missingSections }));
    if (missingByMember.length) {
      sendMissingFieldsEmail({
        caseRef,
        isSubmit: true,
        manual:   true,
        missingByMember,
      }).catch(err => console.warn(`[/q] Missing-fields email (submit-all) failed for ${caseRef}:`, err.message));
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q] Submit-all error for ${caseRef}:`, err.message);
    if (err.staleEdition) return res.status(409).json({ error: svc.STALE_EDITION_MESSAGE, reload: true });
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    return res.status(err.message.includes('token') ? 403 : 500).json({ error: err.message });
  }
});

// ─── Client: GET /q/:caseRef/members — Return member manifest ───────────────

router.get('/:caseRef/members', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const token   = oneText(req.query.t).trim();

  try {
    const { clientName, caseType, caseSubType, formFiles } = await svc.validateAccess(caseRef, token);
    const members       = await svc.loadMembers({ clientName, caseRef });
    const memberTypes   = resolveMemberTypes(caseType, caseSubType);
    const withStatuses  = await svc.getMemberStatuses({ clientName, caseRef, members, formFiles });

    return res.json({
      members:          withStatuses,
      allowedMemberTypes: memberTypes,
    });
  } catch (err) {
    console.error(`[/q/members] Error for ${caseRef}:`, err.message);
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    const is403 = err.message.includes('token') || err.message.includes('not found') || err.message.includes('Missing');
    return res.status(is403 ? 403 : 500).json({ error: err.message });
  }
});

// ─── Client: POST /q/:caseRef/add-member — Add a new member ────────────────

router.post('/:caseRef/add-member', async (req, res) => {
  const caseRef    = sanitiseCaseRef(req.params.caseRef);
  const { token, memberType } = req.body || {};

  if (!memberType) {
    return res.status(400).json({ error: 'memberType is required' });
  }

  try {
    const { clientName, caseType, caseSubType, itemId } = await svc.validateAccess(caseRef, token);

    // Validate that this member type is allowed for this case type
    const allowedTypes = resolveMemberTypes(caseType, caseSubType);
    if (!allowedTypes.includes(memberType)) {
      return res.status(400).json({
        error: `Member type "${memberType}" is not allowed for this case type.`,
        allowedTypes,
      });
    }

    // One path for staff and client (2026-10-07): the questionnaire section,
    // the Family Members row and the document rows — or the checklist never
    // follows. The section is written first; if only the board row fails the
    // client still has the section and the case carries a note to finish it.
    const fam = require('../services/familyMemberService');
    let r;
    try {
      r = await fam.addFamilyMember({ caseRef, cmItemId: itemId, clientName, boardType: fam.PORTAL_TO_BOARD[memberType], source: 'client', reseedMode: 'background', caseType: caseType || '', caseSubType: caseSubType || '',
        forms: require('../../config/questionnaireFormMap').resolveForm(caseType, caseSubType) || null });
    } catch (err) {
      if (err.manifestAdded && err.member) { console.warn(`[/q/add-member] ${caseRef}: section added, row failed: ${err.message}`); return res.json({ ok: true, member: err.member }); }
      throw err;
    }
    return res.json({ ok: true, member: { key: r.key, type: r.portalType, label: r.label || r.portalType.split(' / ')[0] } });
  } catch (err) {
    console.error(`[/q/add-member] Error for ${caseRef}:`, err.message);
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    const status = err.message.includes('token') ? 403
                 : (err.badRequest || err.message.includes('already been added') || err.message.includes('already on this case')) ? 409
                 : 500;
    return res.status(status).json({ error: err.message });
  }
});

// ─── Client: POST /q/:caseRef/remove-member — Remove an unsubmitted member ─

router.post('/:caseRef/remove-member', async (req, res) => {
  const caseRef    = sanitiseCaseRef(req.params.caseRef);
  const { token, memberKey } = req.body || {};

  if (!memberKey) {
    return res.status(400).json({ error: 'memberKey is required' });
  }

  try {
    const { clientName } = await svc.validateAccess(caseRef, token);
    await svc.removeMember({ clientName, caseRef, memberKey });
    return res.json({ ok: true });
  } catch (err) {
    console.error(`[/q/remove-member] Error for ${caseRef}:`, err.message);
    if (err.transient) return res.status(503).json({ error: 'Temporarily unavailable — please try again in a few minutes.', retriable: true });
    const status = err.message.includes('token') ? 403
                 : err.message.includes('cannot be removed') || err.message.includes('Cannot remove') ? 409
                 : err.message.includes('not found') ? 404
                 : 500;
    return res.status(status).json({ error: err.message });
  }
});

// ─── Client: GET /q/:caseRef  — Serve the questionnaire ──────────────────────
// NOTE: This catch-all MUST be the LAST route in this file.

router.get('/:caseRef', async (req, res) => {
  const caseRef = sanitiseCaseRef(req.params.caseRef);
  const token   = oneText(req.query.t).trim();
  const fParam  = oneText(req.query.f).trim();      // member key: 'primary', 'spouse', 'child-1', or legacy '1'/'2'
  const formParam = oneText(req.query.form).trim();  // 'primary' or 'additional' (which form file for dual-form cases)

  try {
    const { clientName, caseType, caseSubType, formFiles } = await svc.validateAccess(caseRef, token);

    if (!formFiles) {
      return res.type('html').send(svc.buildPlaceholderPage(caseRef));
    }

    const hasTwo         = Boolean(formFiles.additional);
    let   memberTypes    = resolveMemberTypes(caseType, caseSubType);
    let   hasMembers     = memberTypes.length > 0;
    // Board-aware fallback: a case type with no configured member-types still gets
    // per-member sections when the Family Members board actually lists accompanying
    // members (spouse/children) — UNLESS the form intentionally embeds them all
    // (spousal F10). Only reads the board on this fallback path, cached.
    let   preloadedMembers = null;
    if (!hasMembers && !formEmbedsMembers(caseType, caseSubType)) {
      preloadedMembers = await svc.loadMembers({ clientName, caseRef });
      if (preloadedMembers.length > 1) { hasMembers = true; memberTypes = [MEMBER_TYPE.SPOUSE, MEMBER_TYPE.CHILD]; }
    }
    const needsOverview  = hasTwo || hasMembers;
    const overviewUrl    = needsOverview
      ? `/q/${encodeURIComponent(caseRef)}?t=${encodeURIComponent(token)}`
      : '';

    // ── No overview needed: single form, single member — serve directly ────
    if (!needsOverview) {
      const formTitle = formFiles.primary.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();
      return res.type('html').send(svc.buildFormPage({
        formFile:          formFiles.primary,
        caseRef, token,
        formKey:           'primary',
        formTitle,
        hasAdditionalForm: false,
        overviewUrl:       '',
      }));
    }

    // ── No f= param ───────────────────────────────────────────────────────
    // Serve the form directly with inline member sections.
    // For dual-form cases, form=additional selects the second form file;
    // default (no form param) serves the primary form with a nav banner.
    if (!fParam) {
      const members      = preloadedMembers || await svc.loadMembers({ clientName, caseRef });
      const withStatuses = await svc.getMemberStatuses({ clientName, caseRef, members, formFiles });

      const isAdditionalView = (formParam === 'additional') && hasTwo;
      const formFile  = isAdditionalView ? formFiles.additional : formFiles.primary;
      const formTitle = formFile.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();
      const formKeySuffix = isAdditionalView ? '-additional' : '';

      // Build cross-links for dual-form navigation banner
      const otherFormUrl = hasTwo
        ? `/q/${encodeURIComponent(caseRef)}?t=${encodeURIComponent(token)}${isAdditionalView ? '' : '&form=additional'}`
        : '';
      const otherFormTitle = hasTwo
        ? (isAdditionalView ? formFiles.primary : formFiles.additional)
            .replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim()
        : '';

      return res.type('html').send(svc.buildFormPage({
        formFile,
        caseRef, token,
        formKey:            'primary' + formKeySuffix,
        formTitle,
        hasAdditionalForm:  hasTwo,
        overviewUrl:        '',
        members:            hasMembers ? require('../utils/familyRoleLabels').decorateMembers(caseType, withStatuses, caseSubType) : undefined,
        allowedMemberTypes: hasMembers ? memberTypes : undefined,
        otherFormUrl,
        otherFormTitle,
        isAdditionalForm:   isAdditionalView,
        formKeySuffix,
      }));
    }

    // ── f= param present: serve the specific form for the member ───────────

    // Legacy support: f=1 → primary, f=2 → additional (old dual-form URLs)
    let memberKey = fParam;
    let whichForm = formParam || 'primary';

    if (fParam === '1') { memberKey = 'primary'; whichForm = 'primary'; }
    if (fParam === '2') { memberKey = 'primary'; whichForm = 'additional'; }

    // Determine which HTML form file to serve
    const isAdditional = (whichForm === 'additional') && hasTwo;
    const formFile     = isAdditional ? formFiles.additional : formFiles.primary;

    // Build the formKey for data storage: combine member key + form type
    // e.g., primary form for spouse → formKey = 'spouse'
    // e.g., additional form for spouse → formKey = 'spouse-additional'
    const formKey = isAdditional ? `${memberKey}-additional` : memberKey;

    const formTitle = formFile.replace(/^\d+\.\s*/, '').replace(/\s*-\s*Questionnaire?.*$/i, '').trim();

    // Load member manifest to get the member's label for display
    const members    = await svc.loadMembers({ clientName, caseRef });
    const member     = members.find(m => m.key === memberKey);
    const memberLabel = member ? (require('../utils/familyRoleLabels').decorateMembers(caseType, [member], caseSubType)[0].label) : 'Primary Applicant';

    return res.type('html').send(svc.buildFormPage({
      formFile, caseRef, token,
      formKey,
      formTitle:          `${formTitle} — ${memberLabel}`,
      hasAdditionalForm:  hasTwo,
      overviewUrl,
      memberLabel,
    }));

  } catch (err) {
    // refForLog: on a link whose "?" was mangled on the way, this piece of the address holds the access code
    console.error(`[/q] Access error for ${refForLog(caseRef)}:`, err.message);
    if (err.transient) {
      return res.status(503).type('html').send(svc.buildErrorPage(
        'Our document system is temporarily unavailable. Nothing is wrong with your link — please try again in a few minutes.'
      ));
    }
    return res.status(403).type('html').send(svc.buildErrorPage(err.message));
  }
});

module.exports = router;
// Exported for tests — the cockpit-embed auth (admin key OR staff cookie) and
// the ?embed chrome-strip are security/behaviour surfaces worth pinning.
module.exports.staffOrAdminKey = staffOrAdminKey;
module.exports.maybeEmbed = maybeEmbed;
