require('dotenv').config();
const path       = require('path');
const express    = require('express');
const cookieParser = require('cookie-parser');
const { errorText } = require('./utils/logSafe');
const mondayWebhookRouter       = require('./routes/mondayWebhook');
const questionnaireFormRouter    = require('./routes/questionnaireForm');
const documentUploadRouter       = require('./routes/documentUploadForm');
const htmlQuestionnaireRouter    = require('./routes/htmlQuestionnaireForm');
const documentReviewRouter       = require('./routes/documentReviewForm');
const clientPortalRouter         = require('./routes/clientPortal');
const adminLoginRouter           = require('./routes/adminLogin');
const adminDashboardRouter       = require('./routes/adminDashboard');
const adminEnginesRouter         = require('./routes/adminEngines');
const adminCaseRouter            = require('./routes/adminCase');
const adminConsultationRouter    = require('./routes/adminConsultation');
const adminLeadsRouter           = require('./routes/adminLeads');
const mondayApi = require('./services/mondayApi');
const dashboardService           = require('./services/dashboardService');
const caseCockpitService         = require('./services/caseCockpitService');
const consultantPortalService    = require('./services/consultantPortalService');
const consultationFormService    = require('./services/consultationFormService');
const clientMasterService = require('./services/clientMasterService');
const boardService = require('./services/boardService');
const webhookManager  = require('./services/webhookManager');
const { startScheduler } = require('./services/scheduler');
// When two folders carry one case reference, the one the case's Monday row links wins (2026-10-01).
require('./services/oneDriveService').setCaseFolderLinkLookup(require('./services/caseFolderLinkService').linkedFolderIds);
const caseReadinessService = require('./services/caseReadinessService');
const caseAccess = require('./services/caseAccessService');
const { tryStaffAuth } = require('./middleware/staffAuth');
const slaRiskEngine        = require('./services/slaRiskEngine');
const expiryRiskEngine     = require('./services/expiryRiskEngine');
const caseHealthEngine     = require('./services/caseHealthEngine');
const chasingLoopService          = require('./services/chasingLoopService');
const escalationRoutingService    = require('./services/escalationRoutingService');
const emailService                = require('./services/emailService');
const checklistService            = require('./services/checklistService');
const docCodeGenerator            = require('./scripts/generateDocumentCodes');
const { templateBoardId, executionBoardId, clientMasterBoardId } = require('../config/monday');

const app = express();
const PORT = process.env.PORT || 5050;

// Capture the RAW request bytes alongside JSON parsing: webhook signature
// verification (Square, Zoom) must HMAC the exact bytes Square/Zoom sent.
// Route-level express.raw() never runs once this global parser has consumed
// the body — without this hook, handlers end up hashing "[object Object]".
// limit: the default is 100kb, and a filled long-form questionnaire (368
// fields on the spousal form, case 2026-ISS-010) crosses it — every save and
// submit then died as a bare 500 (found live 2026-08-20). 2mb is ~20x the
// largest real payload seen; multipart uploads go through multer separately.
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(cookieParser());
// The Monday call meter (MONDAY_CALL_METER = off | count, plan v2 step 1): while it counts, the Monday calls a
// request causes are counted under "<METHOD> <route pattern>". Off: next() and nothing else.
app.use(require('./services/mondayCallMeter').middleware);
// Health tab (System page): watch-only note of Square calls on the default axios — never changes a response or error.
require('./services/squareHealthWatch').install();

// ── Canonical host ───────────────────────────────────────────────────────────
// The service answers on BOTH its Render hostname and the branded domain, but
// the Monday OAuth callback is registered on the branded one only. Starting a
// staff login from a Render-host link therefore set the CSRF state cookie on
// one domain and returned to the other — the cookie never arrived and the
// login died with "Invalid login state" (reported live 2026-08-18 from the
// board's Client Portal links, 315 of which still carry the old host).
//
// Redirecting page GETs to the canonical host makes every stale link — board
// columns, old emails, bookmarks — work permanently. Deliberately NOT applied
// to webhooks (senders don't follow redirects), the API, or the health check.
const CANONICAL_HOST = (() => {
  try { return new URL(process.env.RENDER_URL || '').host; } catch (_) { return ''; }
})();
const NO_REDIRECT = /^\/(webhook|api|phase2\/health)\b/;
app.use((req, res, next) => {
  if (!CANONICAL_HOST) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (NO_REDIRECT.test(req.path)) return next();
  const host = String(req.headers.host || '');
  if (!host || host === CANONICAL_HOST) return next();
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https';
  // The log gets the page, never what opens it. A private no-sign-in link carries its token in the path: it
  // is logged as /share/… (routing here ignores letter case — /Share/… is served too — so this test must as
  // well). On every other page the code travels after "?" (a client's or a lead's ?t=, the staff ?key=, also
  // wrapped inside returnTo= and state=), so only the path is logged: cut at the first character a plain path
  // does not have (a mangled link carries its code after %3F, ";" or "&"), and with anything shaped like a
  // code, or any unbroken run of 20 or more letters, digits, dashes and underscores, shown as "…".
  // The visitor is still sent on with the whole address (the redirect below).
  const shown = /^[/.\\]*share(\/|$)/i.test(req.path) ? '/share/…'
    : req.path.split(/[^\w\-./~]/)[0].replace(/(TDOT|LEAD)-[\w-]*/gi, '$1-…').replace(/[\w-]{20,}/g, '…');
  console.log(`[Canonical] ${host}${shown} → ${CANONICAL_HOST}`);
  return res.redirect(302, `${proto}://${CANONICAL_HOST}${req.originalUrl}`);
});

app.use('/webhook/monday', mondayWebhookRouter);
app.use('/questionnaire',  questionnaireFormRouter);
app.use('/documents',      documentUploadRouter);
app.use('/q',              htmlQuestionnaireRouter);
app.use('/d',              documentReviewRouter);   // staff document review page
app.use('/client',         clientPortalRouter);     // unified client landing page
// Admin routes — order matters (most specific first)
// The page is called Client Master since block 3: its new address opens it (query kept); a plain app.get, never a router.
app.get(['/admin/client-master', '/admin/client-master/'], adminDashboardRouter.clientMasterAlias);
app.use('/admin/dashboard', adminDashboardRouter);  // landing page after login (the Client Master page)
app.use('/admin/engines',   adminEnginesRouter);    // engine control panel
app.use('/admin/case',      adminCaseRouter);        // per-case staff cockpit
app.use('/admin',           adminConsultationRouter); // consultant portal (/admin/consultations, /admin/consultation/:id)
app.use('/admin',           adminLeadsRouter);        // leads tab (/admin/leads, /admin/lead/:id)
app.use('/admin',           adminLoginRouter);       // TDOT-branded login + auto-redirect

app.use('/docs', express.static(path.join(__dirname, '..', 'docs')));
// Self-hosted static assets (brand logo, etc.). Self-hosting the logo means it no
// longer 404s when the marketing site rebuilds/moves its image URLs, and it works
// in emails (unlike data URIs, which Gmail/Outlook block). Long cache — it rarely changes.
app.use('/assets', express.static(path.join(__dirname, '..', 'public'), { maxAge: '30d' }));

// Phase 2 routes — all in one router (lead capture, booking, consult, retainer, webhooks)
const phase2Router = require('./routes/phase2');
app.use('/', phase2Router);

app.get('/', (_req, res) => res.json({ status: 'ok' }));
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// Standalone public consultation form (independent of the lead/intake pipeline).
app.get('/consultation', (_req, res) => res.type('html').send(consultationFormService.buildFormHtml()));
app.post('/consultation/submit', express.urlencoded({ extended: true, limit: '256kb' }), async (req, res) => {
  try {
    await consultationFormService.processSubmission(req.body || {});
    res.type('html').send(consultationFormService.buildThanksHtml());
  } catch (err) {
    if (err.badRequest) return res.status(400).type('html').send(consultationFormService.buildErrorHtml(err.errors || [err.message]));
    console.error('[ConsultForm] submit failed:', err.stack || err.message);
    res.status(500).type('html').send(consultationFormService.buildErrorHtml(['Something went wrong on our end — please try again shortly.']));
  }
});

// ─── API key middleware for manual trigger endpoints ─────────────────────────
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';

function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!ADMIN_API_KEY) {
    console.warn('[Auth] ADMIN_API_KEY not set — all /api/* requests are blocked');
    return res.status(503).json({ error: 'API key not configured on server' });
  }
  if (!key || key !== ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Invalid or missing API key' });
  }
  next();
}

app.use('/api', requireApiKey);
// The new Leads page's own addresses (LEADS_NEW_LOOK, 2026-12-19): reads, plus the panel / classify saves (Monday sign-in only). Off / not allowed = an unknown /api path.
app.use('/api/leads-portal', require('./routes/leadsPortalRoutes').router({ staff: tryStaffAuth }));
// Bulk changes on the new Leads page (LEADS_NEW_LOOK step 3, design v4): Monday sign-in only. Off / not allowed = an unknown /api path.
app.use('/api/leads-portal/bulk', require('./routes/leadsPortalBulkRoutes').router({ staff: tryStaffAuth }));

// ── Staff guide ("How TDOT works") ───────────────────────────────────────────
// The page carries no guide content; it fetches /admin/guide/data, which only
// answers to the team key or a Monday staff sign-in. Built from the app's code
// by the staff-guide pipeline (src/staffGuide/README.md).
const staffGuide = require('./services/staffGuideService');
app.get('/admin/guide', (_req, res) => {
  res.set('Cache-Control', 'no-cache').type('html').send(staffGuide.page());
});
app.get('/admin/guide/data', (req, res) => {
  const key = req.headers['x-api-key'] || '';
  const keyOk = !!ADMIN_API_KEY && key === ADMIN_API_KEY;
  if (!keyOk && !tryStaffAuth(req)) return res.status(401).json({ error: 'Sign in to read the staff guide.' });
  res.set('Cache-Control', 'private, no-store').type('json').send(staffGuide.data());
});

// ── Automation checklist, shared by a private link (no sign-in) ─────────────
// For the TDOT management team (Faran 2026-11-19). Never linked from any page;
// a wrong token is a plain 404. See src/services/shareChecklistService.js.
app.get('/share/checklist/:token', (req, res, next) => require('./services/shareChecklistService').serve(req, res, next));

// ── Gauri's 24 questions, answered at a private link (no sign-in) ───────────
// (Faran 2026-11-19.) The form, and its two answer calls under the same token. Never linked from any page;
// a wrong token is a plain 404 on all three. Validation, write limits and the OneDrive file are in
// src/services/shareQuestionsService.js. The named-admin read of the answers is further down, by the client-mail checks.
app.get('/share/questions/:token', (req, res, next) => require('./services/shareQuestionsService').serve(req, res, next));
app.get('/share/questions/:token/answers', (req, res, next) => require('./services/shareQuestionsService').getAnswers(req, res, next));
app.put('/share/questions/:token/answers/:qid', (req, res, next) => require('./services/shareQuestionsService').putAnswer(req, res, next));

// ── Updates thread (the Monday "Updates" section, in the platform) ───────────
// GET one item's thread (lead/consultation pages), the merged case thread
// (cockpit), and POST a staff update. All behind the /api admin-key gate.
app.get('/api/updates/:itemId', async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.itemId)) return res.status(400).json({ error: 'numeric item id required' });
    // ?kind=consultNotes: only the saved "Consultation notes" entries (the box on the consultation record)
    if (req.query.kind === 'consultNotes') return res.json({ notes: await require('./services/updatesService').getConsultNotes(req.params.itemId) });
    res.json({ updates: await require('./services/updatesService').getUpdatesForItem(req.params.itemId) });
  } catch (err) {
    console.error('[Updates] read failed:', err.message);
    res.status(500).json({ error: 'Could not load the updates thread.' });
  }
});

app.get('/api/case-updates/:caseRef', async (req, res) => {
  try {
    res.json(await require('./services/updatesService').getCaseThread(req.params.caseRef));
  } catch (err) {
    if (/not found/i.test(err.message || '')) return res.status(404).json({ error: 'Case not found.' });
    console.error('[Updates] case thread failed:', err.message);
    res.status(500).json({ error: 'Could not load the updates thread.' });
  }
});

app.post('/api/updates/:itemId', express.json(), async (req, res) => {
  try {
    res.json(await require('./services/updatesService').postUpdate(req.params.itemId, req.body || {}));
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[Updates] post failed:', err.message);
    res.status(500).json({ error: 'Could not post the update.' });
  }
});

// Manual trigger — resend intake email for a specific Client Master item ID
// Usage: POST /api/resend-intake/<itemId>
// Useful when a token was missing or an email was sent with a broken link.
// ?variant=resend sends the "here is your portal link again" variant (the same
// email the staff button on /client/:caseRef sends). The result is awaited and
// reported honestly — no more "triggered" before anything happened.
app.post('/api/resend-intake/:itemId', async (req, res) => {
  const { itemId } = req.params;
  if (!itemId || !/^\d+$/.test(itemId)) {
    return res.status(400).json({ error: 'itemId must be a numeric Monday item ID' });
  }
  const variant = Array.isArray(req.query.variant) ? '' : String(req.query.variant || 'onboarding');
  if (variant !== 'resend' && variant !== 'onboarding') {
    return res.status(400).json({ error: 'variant must be "resend" or "onboarding"' });
  }
  const resend = variant === 'resend';
  try {
    const r = await emailService.sendIntakeEmail(itemId, { resend });
    const to = r && r.to ? require('./services/clientPortalService').maskEmail(r.to) : '';
    if (!r || !r.sent) {
      const reason = (r && r.reason) || 'not sent';
      return res.status(400).json({ status: 'skipped', sent: false, to, reason, error: reason });
    }
    // A trace on the case. The onboarding variant leaves no other sign it went,
    // and the held-onboarding start (onboardingResumeService) reads this note as
    // "the intake email already went" — so a case a person emailed by hand is
    // never emailed "Your case is ready" a second time automatically.
    const postTrace = () => require('./services/mondayApi').query(
      `mutation($i: ID!, $b: String!){ create_update(item_id: $i, body: $b){ id } }`,
      { i: String(itemId), b: resend
        ? `📬 Portal link email re-sent from the admin tools to ${to}.`
        : `📬 <b>Intake email sent</b> ("Your case is ready") from the admin tools to ${to}.` }
    );
    const noteRecorded = await postTrace()
      .catch(() => new Promise((r) => setTimeout(r, 1500)).then(postTrace))
      .then(() => true, (err) => { console.error(`[ResendIntake] Case note NOT recorded for item ${itemId}: ${err.message}`); return false; });
    res.json({ status: 'sent', sent: true, to, caseRef: r.caseRef, variant, noteRecorded,
      ...(noteRecorded ? {} : { warning: 'The email went, but the note on the case could not be added — please add a note that the intake email was sent.' }) });
  } catch (err) {
    console.error(`[ResendIntake] Failed for item ${itemId}:`, err.message);   // full detail stays in the log
    res.status(502).json({ status: 'failed', sent: false, error: 'The email could not be sent — see the server log.' });
  }
});

// Manual re-seed — schema-driven checklist seeding for one case, with NO intake
// email and NO stage change. Use after populating/correcting the Family Members
// board, or to safely verify schema seeding without the webhook cascade.
// Idempotent (only adds missing rows). Schema-driven case types only.
// Usage: POST /api/checklist/reseed/<caseRef>
app.post('/api/checklist/reseed/:caseRef', async (req, res) => {
  const { caseRef } = req.params;
  try {
    const result = await checklistService.reseedByCaseRef(caseRef);
    res.json({ status: 'ok', ...result });
  } catch (err) {
    const map = { BAD_REQUEST: 400, NOT_FOUND: 404, NO_SCHEMA: 422, DOCS_OUTSIDE_APP: 422 };   // H & C, Faran 2026-12-24
    const status = map[err.code] || 500;
    console.error(`[Reseed] ${caseRef}: ${err.message}`);
    res.status(status).json({ status: 'error', code: err.code || 'ERROR', error: err.message });
  }
});

// Put back missing staff Client Portal links (2026-10-20, case 2026-CEC-PS-080):
// rows with a current-format case number + an access code + no link. Never
// creates an access code. The same sweep runs hourly; this runs it now.
// Usage: POST /api/portal-links/heal        (?dry=1 → only list what it would do)
app.post('/api/portal-links/heal', async (req, res) => {
  try {
    const dryRun = String(req.query.dry || '') === '1';
    const result = await require('./services/portalLinkHealService').healMissingPortalLinks({ dryRun, now: true });
    res.json({ status: 'ok', ...result });
  } catch (err) {
    console.error(`[PortalLink] heal failed: ${err.message}`);
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// Teams migration preflight — proves organizer + Calendars.ReadWrite + Teams
// license in one shot with zero client impact (throwaway event, no attendees,
// auto-deleted). Run BEFORE flipping MEETING_PROVIDER=teams.
// Usage: POST /api/meeting-preflight
app.post('/api/meeting-preflight', async (req, res) => {
  try {
    const result = await require('./services/meetingService').preflightTeams();
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Verify the Teams TRANSCRIPT setup (Graph permission + application access
// policy) without needing a real transcribed meeting.
// Usage: POST /api/transcript-preflight
app.post('/api/transcript-preflight', async (req, res) => {
  try {
    const result = await require('./services/teamsTranscriptService').preflightTranscripts();
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Readiness of the Square appointment WRITE-BACK — shows the seller-level-writes
// plan flag + the rest of the config. ready=true → bookings create Square
// appointments automatically. Usage: POST /api/square-booking-preflight
app.post('/api/square-booking-preflight', async (req, res) => {
  try {
    const result = await require('./services/squareBookingsService').preflightSquareBooking();
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Send a diagnostic email through the SAME Microsoft Graph path the retainer /
// consultation emails use, to isolate mailbox-delivery vs recipient-filtering.
// Usage: POST /api/test-email  { "to": "someone@example.com" }
// With "client": true (Stage 1, Faran 2026-11-19): the CLIENT-email path — from CLIENT_MAIL_FROM when it is
// set, else from the office mailbox (this route only, so it can be proven with the switch still off), with
// the client emails' Reply-To and the stamp { kind: 'test' }. Answers { sendId, via, stamped }; then
// GET /admin/client-mail/check?sendId=… shows whether Microsoft kept the copy and the stamp.
// The handler lives in routes/clientMailRoutes.js (tests run it with the mail service stubbed).
app.post('/api/test-email', express.json(), (req, res) => require('./routes/clientMailRoutes').testEmail(req, res));

// Reporting/KPIs for the consultations dashboard — aggregates the Lead Board for a
// given month (?month=YYYY-MM; omit for all-time). Admin-gated like the other /api/*.
// With REPORTS part "periods" on it also takes ?from=&to= (a week on the page); off, the answers are as before.
// The handler lives in routes/kpiRoutes.js (tests run it with a fake service).
app.get('/api/kpis', (req, res) => require('./routes/kpiRoutes').kpis(req, res));

// The reporting charts (Summary → Reporting): the last 12 months + one month's breakdowns. Same gate as
// /api/kpis (the /api admin key), same shared lead snapshot — no board read per request, never Square.
app.get('/api/kpis/trend', async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : '';
    res.json(await require('./services/kpiService').getTrend(month));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Every admin page pings this on load (the status pill): one Monday call per
// minute is plenty — a page view must not add a round trip to Monday.
let _mondayTestCache = { at: 0, body: null };
app.get('/api/monday-test', async (req, res) => {
  try {
    if (_mondayTestCache.body && (Date.now() - _mondayTestCache.at) < 60 * 1000) return res.json(_mondayTestCache.body);
    const data = await mondayApi.query('query { me { id name email } }');
    _mondayTestCache = { at: Date.now(), body: { connected: true, account: data.me } };
    res.json(_mondayTestCache.body);
  } catch (err) {
    res.status(500).json({
      connected: false,
      error: err.response?.data?.errors?.[0]?.message || err.message,
    });
  }
});

app.get('/api/client-master/document-collection-started', async (req, res) => {
  try {
    const items = await clientMasterService.getDocumentCollectionStartedItems();
    res.json({ count: items.length, items });
  } catch (err) {
    const message = err.response?.data?.errors?.[0]?.message || err.message;
    console.error('Error fetching document collection started items:', message);
    res.status(500).json({ error: message });
  }
});

// Board discovery endpoints (Step 1 — read-only)
app.get('/api/boards/template', async (req, res) => {
  try {
    const board = await boardService.getBoardStructure(templateBoardId);
    res.json(board);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/boards/execution', async (req, res) => {
  try {
    const board = await boardService.getBoardStructure(executionBoardId);
    res.json(board);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Manual trigger — run Case Readiness Engine immediately
app.post('/api/readiness/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'Case Readiness Engine running in background…' });
  caseReadinessService.runDailyReadinessCheck().catch((err) =>
    console.error('[Readiness] Manual run failed:', err.message)
  );
});

// Manual trigger — run SLA & Risk Engine immediately
app.post('/api/sla/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'SLA & Risk Engine running in background…' });
  slaRiskEngine.runDailyCheck().catch((err) =>
    console.error('[SLAEngine] Manual run failed:', err.message)
  );
});

// Manual trigger — run Case Health Engine immediately
app.post('/api/health/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'Case Health Engine running in background…' });
  caseHealthEngine.runHealthCheck().catch((err) =>
    console.error('[HealthEngine] Manual run failed:', err.message)
  );
});

// Manual trigger — run Expiry Risk Engine immediately
app.post('/api/expiry/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'Expiry Risk Engine running in background…' });
  expiryRiskEngine.runExpiryCheck().catch((err) =>
    console.error('[ExpiryEngine] Manual run failed:', err.message)
  );
});

// Manual trigger — run Escalation Routing Engine immediately
app.post('/api/escalation/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'Escalation Routing Engine running in background…' });
  escalationRoutingService.runEscalationRouting().catch((err) =>
    console.error('[EscRouting] Manual run failed:', err.message)
  );
});

// Client Chasing Loop — RETIRED 2026-11 (replaced by the document reminders). The
// route stays so an old button gets a plain answer; nothing is read or sent.
app.post('/api/chasing/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the overnight checks by hand')) return;   // named admins only (2026-10-31)
  res.json({ status: 'retired', ...(await chasingLoopService.runChasingLoop()), message: 'Retired — replaced by Document reminders' });
});

// Document reminders (team meeting 2026-11-05, block 2) — named admins only:
// preview = every Document Collection row's decision and reason, nothing sent,
// nothing written (also while the switch is off); run = one run now (sends what
// is due; answers { off: true } while DOC_REMINDERS_AUTO is off).
app.get('/api/doc-reminders/preview', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'preview the document reminders')) return;
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await require('./services/docReminderService').runDocReminders({ dryRun: true, reason: 'preview by hand' }));
  } catch (err) {
    console.error('[DocReminders] Preview failed:', err.message);
    res.status(500).json({ error: 'The preview could not be completed — please try again in a moment.' });
  }
});
app.post('/api/doc-reminders/run', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the document reminders by hand')) return;
  try {
    res.json(await require('./services/docReminderService').runDocReminders({ reason: 'run by hand' }));
  } catch (err) {
    console.error('[DocReminders] Manual run failed:', err.message);
    res.status(500).json({ error: 'The run could not be completed — please try again in a moment.' });
  }
});

// Document Code Generator — preview (dry run, returns counts + sample)
app.get('/api/utils/doc-codes/preview', async (req, res) => {
  try {
    const result = await docCodeGenerator.previewCodes();
    res.json(result);
  } catch (err) {
    console.error('[DocCodes] Preview failed:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Document Code Generator — write (fire-and-forget, generates missing codes)
app.post('/api/utils/doc-codes/generate', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the Document Code Generator')) return;   // named admins only (2026-10-31)
  res.json({ status: 'triggered', message: 'Document Code Generator running in background…' });
  docCodeGenerator.generateCodes().catch((err) =>
    console.error('[DocCodes] Generate failed:', err.message)
  );
});

// Documenso e-sign self-test (admin-key gated via /api). Creates a DRAFT
// envelope from a tiny test PDF to verify the token + request shape WITHOUT
// emailing anyone. Pass ?distribute=1&email=you@x.com to also send a real test
// signature request. Used once during live calibration; safe to leave in place.
app.post('/api/documenso/selftest', express.json(), async (req, res) => {
  try {
    const documenso = require('./services/documensoService');
    const cfg = documenso._cfg();
    const email = (req.query.email || req.body?.email || 'signer@example.com').toString();
    const distribute = /^(1|true)$/i.test(String(req.query.distribute || ''));
    // externalId lets a controlled test target a real (disposable) lead, e.g.
    // "retainer-<leadId>" — signing it exercises the real capture → case-open.
    const externalId = (req.query.externalId || 'selftest').toString();

    // tiny 1-page PDF
    const PDFDocument = require('pdfkit');
    const pdfBuffer = await new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'LETTER', margin: 72 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
      doc.fontSize(18).text('TDOT Immigration — e-signature self-test', { align: 'left' });
      doc.moveDown().fontSize(11).text('This is a throwaway test document to calibrate the Documenso integration. Signature field is placed near the bottom of this page.');
      doc.moveDown(10).text('Signature: ______________________________');
      doc.end();
    });

    const env = await documenso.createEnvelope({
      pdfBuffer, title: 'TDOT e-sign self-test', externalId,
      signer: { email, name: 'Self Test' },
      subject: 'TDOT e-sign self-test', message: 'Calibration only — safe to ignore or delete.',
    });
    let distributed = false;
    if (distribute) { await documenso.distributeEnvelope(env.envelopeId); distributed = true; }

    // Fetch the created envelope so we can see its item id, recipients, and the
    // placed signature field (the create response is just { id }).
    let envelope = null;
    try { envelope = await documenso.getEnvelope(env.envelopeId); } catch (e) { envelope = { fetchError: e.message }; }

    res.json({
      ok: true,
      config: { baseUrl: cfg.baseUrl, tokenSet: Boolean(cfg.token), secretSet: Boolean(cfg.secret), enabled: cfg.enabled },
      envelopeId: env.envelopeId, envelopeItemId: env.envelopeItemId, distributed,
      envelope,
    });
  } catch (err) {
    res.status(err.status && err.status < 500 ? 400 : 502).json({
      ok: false, error: err.message,
      hint: 'Check DOCUMENSO_API_TOKEN / DOCUMENSO_BASE_URL, and that the create request shape matches the v2 API.',
    });
  }
});

// Documenso: the most recent inbound webhook (for live-calibration confirmation).
app.get('/api/documenso/last-webhook', (req, res) => {
  res.json({ last: require('./services/documensoService').lastWebhook() });
});

// Documenso: READ-ONLY envelope search (diagnostics — the API token lives only in
// this environment). Lists recent envelopes, optionally filtered by externalId
// substring (e.g. ?externalId=retainer-12641191022). Creates/changes nothing.
app.get('/api/documenso/envelopes', async (req, res) => {
  try {
    const documenso = require('./services/documensoService');
    const cfg = documenso._cfg();
    if (!cfg.token) return res.status(503).json({ ok: false, error: 'DOCUMENSO_API_TOKEN not set' });
    const wanted = String(req.query.externalId || '').trim();
    const perPage = Math.min(parseInt(req.query.perPage, 10) || 50, 100);
    const headers = { Authorization: cfg.token };
    // The v2 API's list shape has varied — try the known read endpoints in order.
    const attempts = [
      `${cfg.baseUrl}/envelope/find?page=1&perPage=${perPage}`,
      `${cfg.baseUrl}/envelope?page=1&perPage=${perPage}`,
      `${cfg.baseUrl.replace(/\/v2$/, '/v1')}/documents?page=1&perPage=${perPage}`,
    ];
    let list = null, used = null, lastErr = null;
    for (const url of attempts) {
      try {
        const r = await fetch(url, { headers });
        if (!r.ok) { lastErr = `${url} → ${r.status}`; continue; }
        const j = await r.json();
        list = j.envelopes || j.documents || j.data || (Array.isArray(j) ? j : null);
        if (list) { used = url; break; }
        lastErr = `${url} → unrecognized shape: ${JSON.stringify(j).slice(0, 200)}`;
      } catch (e) { lastErr = `${url} → ${e.message}`; }
    }
    if (!list) return res.status(502).json({ ok: false, error: `no list endpoint worked; last: ${lastErr}` });
    const compact = list.map((d) => ({
      id: d.id, envelopeId: d.envelopeId || d.id, externalId: d.externalId || null,
      title: d.title, status: d.status, createdAt: d.createdAt,
      recipients: (d.recipients || []).map((x) => ({ email: x.email, signingStatus: x.signingStatus || x.status || null, sendStatus: x.sendStatus || null })),
    })).filter((d) => !wanted || String(d.externalId || '').includes(wanted));
    res.json({ ok: true, endpoint: used, count: compact.length, envelopes: compact });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Generate the REAL agreement PDF (server-side, so v2 templates apply) and stream
// it — used to calibrate the signature-field placement against the actual doc.
app.get('/api/documenso/preview-agreement', async (req, res) => {
  try {
    const type = String(req.query.type || 'retainer');
    const leadId = String(req.query.leadId || '').trim();
    if (!leadId) return res.status(400).json({ error: 'leadId required' });
    const leadService = require('./services/leadService');
    const lead = await leadService.getLead(leadId);
    if (!lead) return res.status(404).json({ error: 'lead not found' });
    let pdf;
    if (type === 'consult') pdf = await require('./services/consultAgreementService').getConsultAgreementDocument(lead);
    else                    pdf = await require('./services/retainerService2').getRetainerDocument(lead);
    res.type('application/pdf').send(pdf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Documenso: re-run capture for an already-completed envelope (calibration only).
// Idempotent — captureCompleted won't re-open a case whose Retainer Signed is
// already set; this validates the signed-PDF download + OneDrive store.
app.post('/api/documenso/recapture', express.json(), async (req, res) => {
  try {
    const documenso = require('./services/documensoService');
    const envelopeId = (req.query.envelopeId || req.body?.envelopeId || '').toString();
    if (!envelopeId) return res.status(400).json({ ok: false, error: 'envelopeId required' });
    const result = await documenso.captureCompleted({ event: 'DOCUMENT_COMPLETED', payload: { envelopeId } });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/boards/client-master', async (req, res) => {
  try {
    const board = await boardService.getBoardStructure(clientMasterBoardId);
    res.json(board);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Owner dashboard stats — fetches and aggregates all Client Master cases
app.get('/api/dashboard/stats', async (req, res) => {
  try {
    const stats = await dashboardService.getDashboardStats();
    res.json(stats);
  } catch (err) {
    console.error('[Dashboard] Stats failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Resolve who is asking: the shared admin key → see all; otherwise a Monday
// staff login → see only their assigned cases (unless their email is an admin).
// Deliberately NOT under app.use('/api', requireApiKey) so the staff cookie
// works without the shared key — and so staff-cookie access is scoped to THIS
// endpoint, not the whole /api surface.
/** The request carries the shared admin key (header, or ?key= as the pages have always allowed). */
function hasAdminKey(req) {
  const key = req.headers['x-api-key'] || req.query.key || '';
  return !!(ADMIN_API_KEY && key === ADMIN_API_KEY);
}
function resolveViewer(req) {
  if (hasAdminKey(req)) {
    return { isAdmin: true, scope: 'all', name: 'Admin', email: '' };
  }
  const staff = tryStaffAuth(req);
  if (staff) {
    const v = caseAccess.viewerFromStaff(staff);
    v.scope = (v.isAdmin || caseAccess.caseVisibilityPolicy() === 'all') ? 'all' : 'assigned';
    return v;
  }
  return null;
}

/**
 * "Waiting for" on the Pre-Onboarding rows of the Client Master page (2026-11-10). Read-only: the rows are
 * joined in memory to the lead copy AS IT IS — peek() never waits, so the Lead Board cannot slow the page;
 * no copy yet = every such row says "Not checked yet". Returns when the lead copy was read (ISO) or null.
 * Only here (the page's route), never inside getDashboardStats: /api/dashboard/stats stays as it was.
 */
function markWaiting(cases) {
  const at = require('./services/preOnboardingWaiting').mark(cases, require('./services/leadSnapshot').peek());
  return at ? new Date(at).toISOString() : null;
}

// Identity-aware dashboard stats — filtered to the viewer's assigned cases.
// ?contact=1 — the client's email, phone and portal link ride on the rows this viewer may see (the Client
// Master view tabs' columns, 2026-11-12). Only the Client Master list's own load asks for them (the Summary page
// and the quiet "waiting" re-fetch do not, so they never receive them); they are never logged.
// Never kept by the browser: the answer can carry the clients' portal links (private, no-store on every answer).
// The To-do tab (stage 1, read-only; switch TODO_TAB — todoListService): who may have the lists, and who "me" is, come
// from the Monday sign-in alone (tryStaffAuth) — never from `viewer`: with the team key resolveViewer says "Admin" for
// everybody. Only for such a viewer do the rows keep managerIds, the open rows get 'todo' in views, and the answer `todo`.
app.get('/admin/dashboard-stats', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const viewer = resolveViewer(req);
  if (!viewer) {
    return res.status(401).json({ error: 'Sign in required', loginUrl: '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard' });
  }
  try {
    const todoList = require('./services/todoListService');
    const staff = tryStaffAuth(req); const todoOk = todoList.allowed(staff, caseAccess.isAdminEmail);
    // ?fresh=1 = the page's Refresh: Monday is asked again only when the copy is older than 30 s
    const stats = await dashboardService.getDashboardStats(viewer.scope === 'all' ? undefined : viewer, { fresh: req.query.fresh === '1', contact: req.query.contact === '1', todo: todoOk });
    // Assign… (block 3): only for a Monday sign-in, and per row only where the write would be allowed — the
    // write's access check uses the Monday identity and ignores the shared key (a page convenience; the route re-checks).
    const canAssign = require('./services/caseAssignService').markAssignable(stats.cases, tryStaffAuth(req));
    // Change… on the Deadlines tab (2026-11-10): the same people and the same per-row rule as Assign
    // (a Monday sign-in who may see the case); the route re-checks on a fresh read.
    for (const c of stats.cases || []) c.canChangeDeadline = !!c.canAssign;
    require('./services/caseStageService').markChangeable(stats.cases);   // Change… by the stage (STAGE_EDIT)
    const waitingAt = markWaiting(stats.cases);
    const todo = todoList.forAnswer(stats.cases, staff, caseAccess.isAdminEmail);   // null = not for this viewer
    res.json({ ...stats, waitingAt, viewer: { name: viewer.name, email: viewer.email, scope: viewer.scope, isAdmin: viewer.isAdmin, canAssign }, ...(todo ? { todo } : {}) });
  } catch (err) {
    console.error('[Dashboard] Identity stats failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// "Needs attention" — the list at the top of the Summary page (worked out at
// 07:00 Toronto and on "Check now"; see needsAttentionService). Same viewers as
// the dashboard: a staffer limited to their own cases sees only those items —
// and the follow-up lines (a follow-up date passed / not set), which everybody
// who is signed in sees (the owner's decision, 2026-11-23).
const SUMMARY_LOGIN_URL = '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard%2Fsummary';
app.get('/admin/needs-attention', (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: SUMMARY_LOGIN_URL });
  // opensRecords: the client's record page opens with the team key only — a follow-up line carries its link for such a tab, and for no other
  res.json(require('./services/needsAttentionService').view(viewer, { ensure: true, opensRecords: hasAdminKey(req) }));
});

app.post('/admin/needs-attention/refresh', (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: SUMMARY_LOGIN_URL });
  res.json(require('./services/needsAttentionService').requestRefresh());
});

// "Mark handled": a note on the case (the lasting record), and off the list.
// The item is looked up in the server's own list by its key — nothing the page
// sends is written to Monday except that key.
app.post('/admin/needs-attention/handled', express.json(), async (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: SUMMARY_LOGIN_URL });
  const key = String((req.body && req.body.key) || '').trim();
  if (!/^NA-[0-9a-f]{10}$/.test(key)) return res.status(400).json({ error: 'Unknown item.' });
  try {
    const actor = viewer.name || (viewer.isAdmin ? 'an admin (team key)' : 'staff');
    res.json(await require('./services/needsAttentionService').markHandled({ key, viewer, actor }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[NeedsAttention] Mark handled failed:', err.stack || err.message);
    res.status(502).json({ error: 'The note could not be saved on the case in Monday. Please try again.' });
  }
});

// Retainer/payment status audit — does every case's Payment Status agree with
// its lead's retainer dates? Read-only by default; ?repair=1 applies the same
// non-destructive fixes the 15-minute sync job makes, on demand.
app.get('/admin/status-audit', async (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer || !viewer.isAdmin) return res.status(403).json({ error: 'Admins only' });
  try {
    const repair = req.query.repair === '1' || req.query.repair === 'true';
    const result = await require('./services/retainerStatusReconciler')
      .sweepRetainerStatus({ dryRun: !repair, includeStalled: true });
    res.json({ mode: repair ? 'repair' : 'report', ...result });
  } catch (err) {
    console.error('[StatusSync] Audit failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Post-hoc co-signature: send the Inviter/Sponsor/Dependent their signature
// request over the CURRENT signed retainer — for pa-inviter agreements that
// were executed before parallel co-signing existed and went to the PA only.
// Admin-gated; idempotent (an already-issued envelope resumes, a captured
// co-signature refuses).
app.post('/admin/retainer/:leadId/send-inviter-signature', async (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer || !viewer.isAdmin) return res.status(403).json({ error: 'Admins only' });
  try {
    const result = await require('./services/retainerCountersignService')
      .sendInviterSignatureRequest(String(req.params.leadId || '').trim(),
        { reissue: req.query.reissue === '1' || req.query.reissue === 'true' });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[RetainerCountersign] inviter send failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Staff case cockpit — unified single-case snapshot for /admin/case/:caseRef
app.get('/api/case/:caseRef', async (req, res) => {
  try {
    const overview = await caseCockpitService.getCaseOverview((req.params.caseRef || '').trim());
    caseCockpitService.otherCasesForViewer(overview.client, null);   // the admin key sees every case; the internal assignees are taken off
    res.json(overview);
  } catch (err) {
    const notFound = /not found/i.test(err.message || '');
    if (!notFound) console.error('[Cockpit] Overview failed:', err.stack || err.message);
    res.status(notFound ? 404 : 500).json({ error: err.message });
  }
});

// Identity-aware cockpit data — a Monday-logged-in staffer may only open a case
// they're assigned to (any people column); the admin key / allowlisted email
// sees any case. Not under /api so the staff cookie works without the key.
app.get('/admin/case-data/:caseRef', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');   // one case's details: never kept by the browser
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard' });
  // the "Team on this case" staff list is made ready BESIDE the case read, not after it (round 2, B1): cached an hour,
  // a Monday sign-in only, a short wait at most, never throws — so each person is named by id and the Add pop-up opens ready
  const teamWarm = require('./services/caseAssignService').warmUsersForPage(tryStaffAuth(req));
  try {
    const overview = await caseCockpitService.getCaseOverview((req.params.caseRef || '').trim(), { team: true });
    // If the Client Master read failed, `assignees` is empty — do NOT run the
    // RBAC check against it (an assigned staffer would get a misleading
    // 'not-assigned'). Surface the outage as 503 so the page shows a retry.
    if (overview.cmUnavailable && !viewer.isAdmin) {
      return res.status(503).json({ error: 'temporarily-unavailable', message: 'Case data is temporarily unavailable. Please reload in a moment.' });
    }
    if (!viewer.isAdmin && !caseAccess.viewerCanSee(overview.assignees, viewer)) {
      return res.status(403).json({ error: 'not-assigned', message: 'You are not assigned to this case, so you cannot view it.' });
    }
    // "Other cases of this client": only the ones this viewer may open (the rest as a count, no case number)
    caseCockpitService.otherCasesForViewer(overview.client, viewer);
    // "Not applicable" needs a NAME on the decision: the buttons show only to
    // Monday-signed-in staff (the shared admin key would get a 401 on the click).
    if (overview.documents) {
      const staff = tryStaffAuth(req);
      overview.documents.notApplicableEnabled = !!(overview.documents.notApplicableEnabled && staff && (staff.name || staff.email));
    }
    // "Change" beside the Client deadline pill (2026-11-10): a Monday sign-in who may see the case
    // (the shared key never counts — the note must name a person); the route re-checks on a fresh read.
    overview.canChangeDeadline = !overview.cmUnavailable && require('./services/caseDeadlineService').canChange(tryStaffAuth(req), overview.assignees);
    // "Team on this case" (2026-11-24): the four roles the page may set, the stage's highlight, and whether THIS person
    // may change them (a Monday sign-in who may see the case — the shared key never counts); the route re-checks on a fresh read.
    // the staff list started above, beside the case read (it never throws, never waits more than a short while)
    await teamWarm;
    overview.team = require('./services/caseAssignService').describeForCase({ cells: overview.teamCells, stage: overview.caseStage, staff: tryStaffAuth(req), assignees: overview.assignees, cmUnavailable: overview.cmUnavailable });
    delete overview.teamCells;
    res.json(overview);
  } catch (err) {
    const notFound = /not found/i.test(err.message || '');
    if (!notFound) console.error('[Cockpit] Identity overview failed:', err.stack || err.message);
    res.status(notFound ? 404 : 500).json({ error: err.message });
  }
});

// Consultation notes on the case page (switch CASE_NOTES_PANEL; off = 404). The lead's own "📝 Consultation
// notes" entries: read with the light access check, added only with a Monday sign-in (routes/caseNotesRoutes.js).
// Not under /api, so staff signed in only with Monday can use them.
app.get('/admin/case-notes/:caseRef', (req, res) => require('./routes/caseNotesRoutes').get(req, res, { resolveViewer, staffActor }));
app.post('/admin/case-notes/:caseRef', express.json(), (req, res) => require('./routes/caseNotesRoutes').post(req, res, { resolveViewer, staffActor }));

// The case page's Emails tab (switch CASE_EMAILS_TAB = off | admins | on; off = 404). READ-ONLY, live from
// Microsoft: the office mailbox + the old no-reply inbox (client senders only). A Monday sign-in is required —
// the shared key alone gets 401 (routes/caseEmailsRoutes.js). Not under /api.
app.get('/admin/case-emails/:caseRef/message', (req, res) => require('./routes/caseEmailsRoutes').message(req, res, { staff: tryStaffAuth }));
app.get('/admin/case-emails/:caseRef/attachment', (req, res) => require('./routes/caseEmailsRoutes').attachment(req, res, { staff: tryStaffAuth }));
app.get('/admin/case-emails/:caseRef', (req, res) => require('./routes/caseEmailsRoutes').list(req, res, { staff: tryStaffAuth }));

// Shared gate for cockpit WRITE actions: resolve the viewer + confirm they're
// assigned to (or admin for) this case, returning the case overview so callers
// can derive the linked lead server-side (never trust a client-supplied leadId).
// `read` (optional): a narrower FRESH case read for a caller that needs less than the
// whole overview — the reminder pop-up's preview and email view pass
// caseCockpitService.getReminderFacts (the same gate facts, assignees included, without
// the family / lead / sponsor reads). The sign-in and assignment checks are the same.
async function resolveCaseForWrite(req, res, caseRef, { read } = {}) {
  const viewer = resolveViewer(req);
  if (!viewer) { res.status(401).json({ ok: false, error: 'Sign in required', loginUrl: '/q/auth/monday?returnTo=%2Fadmin%2Fdashboard' }); return null; }
  let overview;
  try { overview = await (read || caseCockpitService.getCaseOverview)(caseRef); }
  catch (err) { res.status(/not found/i.test(err.message || '') ? 404 : 500).json({ ok: false, error: err.message }); return null; }
  if (!viewer.isAdmin && !caseAccess.viewerCanSee(overview.assignees, viewer)) {
    res.status(403).json({ ok: false, error: 'You are not assigned to this case.' }); return null;
  }
  return { viewer, overview };
}

// ─── Careful delete (ADMIN ONLY) ─────────────────────────────────────────────
// Cascading removal of a lead/case across Monday boards + OneDrive. Preview
// first, then execute with a typed confirmation. Lives on the resolveViewer
// surface (NOT /api) because only viewer.isAdmin distinguishes admins from
// regular staff — possession of the page is not authorisation to delete.
function resolveAdminOrReject(req, res, message = 'Only an admin can delete records.') {
  const viewer = resolveViewer(req);
  if (!viewer) { res.status(401).json({ error: 'Sign in required', loginUrl: '/q/auth/monday' }); return null; }
  if (!viewer.isAdmin) { res.status(403).json({ error: 'admin-only', message }); return null; }
  return viewer;
}

// ─── Consultation prices from Square (Faran 2026-11-05): what is in use now ──
// Read-only — openable in the browser by an admin: per option the price in the
// app's own list, the price Square gives, the one in use and where it came from.
app.get('/admin/consult-prices', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see the consultation prices.')) return;
  const prices = require('./services/consultPriceService');
  const refresh = req.query.refresh === '1' ? await prices.refresh({ reason: 'admin', force: true }) : null;   // an explicit read ignores the failed-read cool-down
  res.json({ ...prices.status(), ...(refresh ? { refresh } : {}) });
});

// ─── Email → lead (Faran 2026-10-27): admin status, access check, run now ────
// The office inbox (EMAIL_LEADS_MAILBOX, default info@tdotimm.com) is read every
// 5 minutes by the scheduler; these let an admin see what it did, check that
// Microsoft allows the app to read the mailbox, and run it once on demand.
app.get('/admin/email-leads/status', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see the email → lead status.')) return;
  try { res.json(await require('./services/emailLeadsService').getStatus()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/admin/email-leads/check', async (req, res) => {   // read-only — openable in the browser
  if (!resolveAdminOrReject(req, res, 'Only an admin can check the inbox access.')) return;
  const r = await require('./services/emailLeadsService').checkAccess();
  res.status(r.ok ? 200 : 422).json(r);
});
app.post('/admin/email-leads/run', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can run the email → lead check.')) return;
  res.json(await require('./services/emailLeadsService').runOnce({ reason: 'admin' }));
});

// ─── Client emails from the office mailbox (Stage 1, Faran 2026-11-19): READ-ONLY check ─────────
// NAMED admins only (the shared key alone is refused). Counts and booleans only: is the switch
// (CLIENT_MAIL_FROM) on, can the app read that mailbox's Sent Items, and — with ?sendId= from a
// POST /api/test-email {"client": true} — was the copy kept, and which stamp fields came back.
app.get('/admin/client-mail/check', (req, res) => require('./routes/clientMailRoutes').check(req, res, { staff: tryStaffAuth, isAdminEmail: caseAccess.isAdminEmail }));
// The per-consultant table on Summary → Reporting (round 3 step 6; switch REPORT_CONSULTANTS). OUTSIDE /api on purpose:
// a Monday sign-in on REPORT_VIEWERS (or a named admin) only — the shared team key alone is refused. Read-only, counted
// from the shared lead copy. Switch off = the request is passed on and gets the same "no such page" answer as before.
app.get('/admin/reports/consultants', (req, res, next) => require('./routes/reportConsultantsRoutes').consultants(req, res, next, { staff: tryStaffAuth, isAdminEmail: caseAccess.isAdminEmail }));
// Old no-reply replies (Faran 2026-11-19, "start with #1"): ONE read-only list of the cases and leads who wrote to the
// old no-reply inbox, and whether info@ answered after. NAMED admins only; JSON, or ?format=csv as a download.
app.get('/admin/client-mail/old-replies', (req, res) => require('./routes/clientMailRoutes').oldReplies(req, res, { staff: tryStaffAuth, isAdminEmail: caseAccess.isAdminEmail }));
// Gauri's answers to the 24 questions (19 of 2026-11-19 + 5 follow-ups of 2026-11-23): NAMED admins only, read-only, private no-store.
// Each question's title with the chosen option in plain words, plus counts; ?format=text → the same as a plain list.
app.get('/admin/share/questions/answers', (req, res) => require('./services/shareQuestionsService').adminAnswers(req, res, { staff: tryStaffAuth, isAdminEmail: caseAccess.isAdminEmail }));

// ─── Otter notes in OneDrive: READ-ONLY look (Faran 2026-10-28) ────────────────
// Where Otter saves meeting notes (noreply@tdotimm.com's OneDrive) and what the files
// look like — names, folders, types, sizes, dates. Never opens or changes a file.
app.get('/admin/otter/files', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can look at the Otter files.')) return;
  const svc = require('./services/otterFilesService');
  res.json(req.query.deep ? await svc.recent({ days: Math.min(14, Math.max(1, parseInt(req.query.days, 10) || 2)) }) : await svc.look());
});

// ─── Otter recordings from the Zap: READ-ONLY check (Faran 2026-11-14) ──────────
// Opens the newest files in the "Otter Recordings" folder and answers, per file, which of the
// labelled parts are filled — lengths and counts only, never a name, an email or any text.
app.get('/admin/otter/recordings-check', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!resolveAdminOrReject(req, res, 'Only an admin can check the Otter recordings.')) return;
  try { res.json(await require('./services/otterFilesService').checkRecordings({ max: parseInt(req.query.max, 10) || 5 })); }
  catch (err) { res.status(500).json({ error: 'The Otter recordings check could not run.' }); }
});

// ─── Otter recordings file themselves on the consultation (Faran 2026-11-14) ────
// otterReaderService. OTTER_READER: unset/off = nothing runs; report = this preview only; on = every 10 min.
// preview: what a run WOULD do with the files in the folder — files nothing, writes nothing. Per file only the
// created time, the decision, how it was matched, the reason, counts and lengths — never a title, a name, an
// email, a link or any text of a recording.
app.get('/admin/otter/reader/preview', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!resolveAdminOrReject(req, res, 'Only an admin can preview the Otter recordings.')) return;
  try { res.json(await require('./services/otterReaderService').runOnce({ mode: require('./services/otterReaderService').mode() === 'off' ? 'off' : 'report' })); }
  catch (_) { res.status(500).json({ error: 'The Otter recordings preview could not run.' }); }
});
// A recording marked "Not a consultation" comes back to the list (or one given up on is read again). Admin only.
app.post('/admin/otter/reader/restore/:otterId', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!resolveAdminOrReject(req, res, 'Only an admin can bring an Otter recording back.')) return;
  try { res.json(await require('./services/otterReaderService').restore({ otterId: req.params.otterId })); }
  catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'The recording could not be brought back.' }); }
});

// The "Otter recordings to match" strip on the Consultations page. Behind the /api gate, like the
// Consultations data itself (the page shows every consultation to everyone who can open it). The list
// carries what staff need to recognise the client (the typed title, the first words of the summary).
app.get('/api/otter/needs-matching', async (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { res.json(await require('./services/otterReaderService').needsList()); }
  catch (_) { res.status(500).json({ error: 'The Otter recordings could not be loaded.' }); }
});
// Saving a recording to a client, or marking it "not a consultation": a NAMED staff member (signed in with
// Monday) — the shared key alone does not say who did it. Idempotent: a second press adds nothing.
function otterNamedStaffOrReject(req, res, what) {
  const actor = staffActor(req, '');
  if (!actor.verified) { res.status(401).json({ error: `Sign in with Monday to ${what} — the shared admin key does not say who you are.`, loginUrl: '/q/auth/monday' }); return null; }
  return actor;
}
app.post('/api/otter/needs-matching/:otterId/assign', express.json(), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const actor = otterNamedStaffOrReject(req, res, 'save an Otter recording to a client');
  if (!actor) return;
  try { res.json(await require('./services/otterReaderService').assign({ otterId: req.params.otterId, leadId: (req.body || {}).leadId, actor })); }
  catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'The recording could not be saved to the client.' }); }
});
app.post('/api/otter/needs-matching/:otterId/dismiss', express.json(), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const actor = otterNamedStaffOrReject(req, res, 'take an Otter recording off the list');
  if (!actor) return;
  try { res.json(await require('./services/otterReaderService').dismiss({ otterId: req.params.otterId, why: (req.body || {}).why, actor })); }
  catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'The recording could not be taken off the list.' }); }
});

// ─── Otter API key: READ-ONLY check (Faran 2026-11-12) ─────────────────────────
// Asks Otter a few GET questions with the key in the environment and answers only the
// status and the SHAPE of each reply (field names, types, counts) — never meeting content,
// never the key. Nothing is stored, logged or written to Otter.
app.get('/admin/otter/api-check', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!resolveAdminOrReject(req, res, 'Only an admin can check the Otter key.')) return;
  try { res.json(await require('./services/otterApiService').check()); }
  catch (err) { res.status(500).json({ error: 'The Otter check could not run.' }); }
});

// ─── Document numbers on later-stage cases (Faran 2026-10-28, 2026-CEC-EE-110) ──
// Recount the four document numbers of every open case outside the four
// collection/review stages. dryRun (default) reports; { dryRun: false } writes —
// only numbers that differ; never a status column, never a stage move.
app.post('/admin/readiness/refresh-numbers', express.json(), async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can refresh the document numbers.')) return;
  try { res.json(await require('./services/caseReadinessService').refreshAllDocNumbers({ dryRun: (req.body || {}).dryRun !== false })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Booking-invite reminders (Faran 2026-10-28) ──────────────────────────────
// preview = who would get a reminder right now and why the others would not
// (read-only — openable in the browser); run = one run now (sends what is due).
app.get('/admin/booking-reminders/preview', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see the booking reminders.')) return;
  res.json(await require('./services/bookingRemindersService').runOnce({ dryRun: true }));
});
app.post('/admin/booking-reminders/run', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can run the booking reminders.')) return;
  res.json(await require('./services/bookingRemindersService').runOnce());
});

// ─── Was a cancelled consultation's payment refunded in Square? (Faran 2026-12-15) ───
// refunds = what the last check found (memory only: no Square call, no read — admins); refunds/run = check now
// ("I just refunded it" — NAMED admins; Square is only read, and a record is changed only when the automatic cancel
// is really on). While CONSULT_AUTO_CANCEL is off both fall through: they answer as if they did not exist.
app.get('/admin/consult-auto-cancel/refunds', (req, res, next) => {
  if (!require('../config/features').consultAutoCancelActive()) return next();
  if (!resolveAdminOrReject(req, res, 'Only an admin can see the refund check.')) return;
  res.set('Cache-Control', 'private, no-store');
  res.json(require('./services/consultRefundService').lastRun());
});
app.post('/admin/consult-auto-cancel/refunds/run', async (req, res, next) => {
  if (!require('../config/features').consultAutoCancelActive()) return next();
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the refund check')) return;
  res.json(await require('./services/consultRefundService').runOnce({ force: true }));
});

// ─── Automatic cancel of consultations that are not ready (Faran 2026-12-14) ───
// preview = who would be warned / cancelled right now and why the others would not (reads only — openable in
// the browser, admins); run = one run now (it can cancel, so NAMED admins only; body { "release": true } lets a
// stopped run carry on). While CONSULT_AUTO_CANCEL is off both fall through: they answer as if they did not exist.
app.get('/admin/consult-auto-cancel/preview', async (req, res, next) => {
  if (!require('../config/features').consultAutoCancelActive()) return next();
  if (!resolveAdminOrReject(req, res, 'Only an admin can see the automatic cancel list.')) return;
  res.set('Cache-Control', 'private, no-store');
  res.json(await require('./services/consultAutoCancelService').runOnce({ dryRun: true }));
});
app.post('/admin/consult-auto-cancel/run', async (req, res, next) => {
  if (!require('../config/features').consultAutoCancelActive()) return next();
  if (!resolveNamedAdminViewerOrReject(req, res, 'run the automatic cancel')) return;
  res.json(await require('./services/consultAutoCancelService').runOnce({ release: !!(req.body && req.body.release === true) }));
});

// Deleting is for NAMED admins only (2026-10-31): the shared key no longer counts. Staff on LEAD_DELETE_EMAILS
// (Monday sign-in) may delete LEADS with no case — never a case (step 3, Faran 2026-11-09).
function resolveDeleterOrReject(req, res) {
  const r = require('./utils/staffIdentity').deleterCheck(tryStaffAuth(req), caseAccess.isAdminEmail, require('../config/leadDelete').canDeleteLeads);
  if (!r.ok) { res.status(r.status).json({ error: r.error, message: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) }); return null; }
  return r;
}
const ONLY_ADMINS_CASES = 'Only admins can delete cases. Nothing was deleted.';

app.get('/admin/delete/preview', async (req, res) => {
  const who = resolveDeleterOrReject(req, res);
  if (!who) return;
  const leadOnly = who.scope === 'lead-only';
  const caseRef = (req.query.caseRef || '').trim() || undefined;
  if (leadOnly && (caseRef || req.query.recordOnly === '1')) return res.status(403).json({ error: ONLY_ADMINS_CASES, message: ONLY_ADMINS_CASES });
  try {
    const preview = await require('./services/deletionService').previewDeletion({
      leadId: (req.query.leadId || '').trim() || undefined,
      caseRef,
      recordOnly: req.query.recordOnly === '1',   // the Retained tab's bin: a record only, never a case
      leadOnly,
    });
    res.json(preview);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[Deletion] Preview failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/admin/delete/execute', express.json(), async (req, res) => {
  const who = resolveDeleterOrReject(req, res);
  if (!who) return;
  const actor = who.actor, leadOnly = who.scope === 'lead-only';
  const { leadId, caseRef, confirmText, kind, recordOnly } = req.body || {};
  if (leadOnly && (String(caseRef || '').trim() || recordOnly === true)) return res.status(403).json({ error: ONLY_ADMINS_CASES, message: ONLY_ADMINS_CASES });
  try {
    const result = await require('./services/deletionService').executeDeletion({
      leadId: String(leadId || '').trim() || undefined,
      caseRef: String(caseRef || '').trim() || undefined,
      confirmText,
      expectedKind: kind === 'case' || kind === 'lead' ? kind : undefined,
      actor: actor.email || actor.name,
      recordOnly: recordOnly === true,
      leadOnly,
    });
    consultantPortalService.invalidateDirectRetainerQueue(); // deleted clients must drop off the Direct section immediately
    consultantPortalService.invalidateLeadsQueue();          // …and off the funnel-leads queue (was showing deleted leads as alive)
    dashboardService.invalidateCases();                      // …and off the Cases page (its 60 s copy must not list a deleted case)
    res.json(result);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[Deletion] Execute failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Payment corrections: who did it, "Undo mark paid", "Flag as wrong" ─────
//
// Everyone signs into the admin pages with ONE shared key, so the key says
// nothing about who is at the keyboard. A Monday sign-in (the staff cookie)
// does. Undo is limited to NAMED admins — signed in with Monday AND listed in
// ADMIN_EMAILS — and deliberately ignores the shared key. Recording who
// marked a payment takes the Monday identity when there is one, else the
// name the page sends (labelled as typed).

/** Who is acting: the Monday sign-in when present (verified), else a typed name. */
function staffActor(req, typedName) {
  return require('./utils/staffIdentity').actorFromStaff(tryStaffAuth(req), typedName);
}

/** A named admin, or an answer explaining exactly what's missing. */
function resolveNamedAdminOrReject(req, res) {
  const r = require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail);
  if (!r.ok) { res.status(r.status).json({ error: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) }); return null; }
  return r.actor;
}

// The same NAMED-admin rule for the other destructive tools (Faran 2026-10-31):
// deleting records and running the overnight engines by hand. The shared key
// used to count as an admin for these — anyone holding it could delete a
// client. `what` is the plain action name for the refusal ("delete records").
// The answer carries both `error` and `message`, so every dialog shows it.
function resolveNamedAdminViewerOrReject(req, res, what) {
  const r = require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' });
  if (!r.ok) { res.status(r.status).json({ error: r.error, message: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) }); return null; }
  return r.actor;
}

// What the payment rows should offer this person (UI convenience only — every
// route below enforces its own gate).
app.get('/admin/payments/viewer', (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: '/q/auth/monday' });
  const staff = tryStaffAuth(req);
  const adminsConfigured = String(process.env.ADMIN_EMAILS || '').split(',').some((e) => e.trim());
  res.json({
    signedIn: !!(staff && staff.email),
    name: (staff && staff.name) || '',
    canUndo: !!(staff && staff.email && caseAccess.isAdminEmail(staff.email)),
    // Attachments on a new client (2026-11-04): only the listed staff, signed in with Monday.
    canAttach: require('../config/staffAttachments').canAttach(staff),
    // Lead-only delete (step 3, 2026-11-09): UI only — the delete routes decide.
    canDeleteLeads: require('../config/leadDelete').canDeleteLeads(staff),
    adminsConfigured,
    signInUrl: '/q/auth/monday',
  });
});

// The Not Wanted list (Gauri point 5): only a NAMED admin removes someone; the
// entry is kept as Removed with who/when/why. Adding happens through the
// outcome "Not Wanted" (any staff member, with a reason), never here.
app.post('/admin/blacklist/:entryId/remove', express.json(), async (req, res) => {
  const r = require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail,
    { what: 'remove someone from the Not Wanted list', hint: 'Ask an admin to do it.' });
  if (!r.ok) return res.status(r.status).json({ error: r.error, ...(r.loginUrl ? { loginUrl: r.loginUrl } : {}) });
  try {
    const out = await require('./services/blacklistService').remove({ entryId: req.params.entryId, reason: (req.body || {}).reason, actor: r.actor });
    res.json({ ok: true, entryId: out.entryId, name: out.name, message: `${out.name || 'This person'} was removed from the Not Wanted list.` });
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    if (err.dormant)    return res.status(503).json({ error: err.message });
    console.error('[Blacklist] remove failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const _msParams = (req) => ({ leadId: String(req.params.leadId || '').trim(), index: Number(req.params.index) });

app.get('/admin/retainer/:leadId/milestone/:index/undo-preview', async (req, res) => {
  const actor = resolveNamedAdminOrReject(req, res);
  if (!actor) return;
  const { leadId, index } = _msParams(req);
  if (!/^\d{3,20}$/.test(leadId)) return res.status(400).json({ error: 'Unknown client.' });
  try {
    const r = await require('./services/paymentUndoService').previewMilestonePaidReversal({ leadId, index, actor });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, code: r.code });
    res.json(r);
  } catch (err) {
    console.error('[PaymentUndo] preview failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/admin/retainer/:leadId/milestone/:index/undo', express.json(), async (req, res) => {
  const actor = resolveNamedAdminOrReject(req, res);
  if (!actor) return;
  const { leadId, index } = _msParams(req);
  const { confirmText, reason, expect } = req.body || {};
  try {
    const r = await require('./services/paymentUndoService').executeMilestonePaidReversal({ leadId, index, confirmText, reason, expect, actor });
    console.log(`[PaymentUndo] lead ${leadId}#${index} by ${actor.email}: ${r.ok ? (r.already ? 'already removed' : 'removed') : r.code}`);
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, code: r.code, refusal: r.refusal });
    res.json(r);
  } catch (err) {
    console.error('[PaymentUndo] execute failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error — check the client’s record before retrying.' });
  }
});

// "Correct amount" (2026-10-13): a named admin fixes the AMOUNT of a milestone's
// latest payment (it happened, for a different amount) — nothing else changes.
app.get('/admin/retainer/:leadId/milestone/:index/correct-preview', async (req, res) => {
  const actor = resolveNamedAdminOrReject(req, res);
  if (!actor) return;
  const { leadId, index } = _msParams(req);
  if (!/^\d{3,20}$/.test(leadId)) return res.status(400).json({ error: 'Unknown client.' });
  const amountCents = Number(req.query.amountCents);
  try {
    const r = await require('./services/paymentCorrectService').previewAmountCorrection({ leadId, index, amountCents, actor });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, code: r.code });
    res.json(r);
  } catch (err) {
    console.error('[PaymentCorrect] preview failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/admin/retainer/:leadId/milestone/:index/correct', express.json(), async (req, res) => {
  const actor = resolveNamedAdminOrReject(req, res);
  if (!actor) return;
  const { leadId, index } = _msParams(req);
  const { amountCents, confirmText, reason, expect } = req.body || {};
  try {
    const r = await require('./services/paymentCorrectService').executeAmountCorrection({ leadId, index, amountCents, confirmText, reason, expect, actor });
    console.log(`[PaymentCorrect] lead ${leadId}#${index} by ${actor.email}: ${r.ok ? (r.already ? 'already corrected' : `corrected ${r.corrected.from}→${r.corrected.to}`) : r.code}`);
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error, code: r.code, refusal: r.refusal });
    res.json(r);
  } catch (err) {
    console.error('[PaymentCorrect] execute failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error — check the client’s record before retrying.' });
  }
});

// Any signed-in staffer (key or Monday) can FLAG a payment as wrong — it writes
// nothing to payment state; it posts a note and alerts the admins and the RCIC.
app.post('/admin/retainer/:leadId/milestone/:index/flag-error', express.json(), async (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ error: 'Sign in required', loginUrl: '/q/auth/monday' });
  const { leadId, index } = _msParams(req);
  const { note, staffName } = req.body || {};
  try {
    const r = await require('./services/paymentUndoService').flagPaymentError({ leadId, index, note, actor: staffActor(req, staffName), viewer });
    if (!r.ok) return res.status(r.status || 500).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error('[PaymentFlag] failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Identity-gated document action (mark reviewed / request rework).
app.post('/admin/case-action/:caseRef/document/:itemId/status', express.json(), async (req, res) => {
  const ctx = await resolveCaseForWrite(req, res, (req.params.caseRef || '').trim());
  if (!ctx) return;
  const itemId = String(req.params.itemId || '').replace(/\D/g, '');
  const { action, notes, reason } = req.body || {};
  const caseRef = (req.params.caseRef || '').trim();
  if (!itemId) return res.status(400).json({ ok: false, error: 'Invalid item id' });
  const ACTIONS = ['reviewed', 'rework', 'not_applicable', 'applies_again'];
  if (!ACTIONS.includes(action)) return res.status(400).json({ ok: false, error: 'action must be one of ' + ACTIONS.map((a) => `"${a}"`).join(', ') });
  if (action === 'rework' && !(typeof notes === 'string' && notes.trim())) return res.status(400).json({ ok: false, error: 'notes are required for rework' });
  // "Not applicable" (2026-10-02): a decision that must carry a NAME — the
  // shared admin key does not say who you are, so these two need a Monday sign-in.
  let actor = null;
  if (action === 'not_applicable' || action === 'applies_again') {
    if (!require('./services/documentNotApplicable').isReady()) return res.status(400).json({ ok: false, error: '"Not applicable" is switched off.' });
    const staff = tryStaffAuth(req);
    if (!staff || !(staff.name || staff.email)) return res.status(401).json({ ok: false, error: 'Sign in with Monday to mark a document not applicable — the shared admin key does not say who you are.', loginUrl: '/q/auth/monday' });
    actor = require('./utils/staffIdentity').actorFromStaff(staff).name;
    if (action === 'not_applicable' && !(typeof reason === 'string' && reason.trim())) return res.status(400).json({ ok: false, error: 'A reason is required to mark a document not applicable.' });
  }
  try {
    const reviewFormSvc = require('./services/documentReviewFormService');
    let result = { ok: true };
    if (action === 'reviewed') await reviewFormSvc.markReviewed(itemId, caseRef);
    else if (action === 'rework') await reviewFormSvc.requestRework(itemId, notes.trim(), caseRef);
    else if (action === 'not_applicable') await reviewFormSvc.markNotApplicable(itemId, reason, actor, caseRef);
    else result = { ok: true, ...(await reviewFormSvc.clearNotApplicable(itemId, actor, caseRef)) };
    console.log(`[Cockpit] doc ${itemId} (${caseRef}) ${action} by ${actor || ctx.viewer.email || 'admin'}`);
    res.json(result);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ ok: false, error: err.message });
    console.error('[Cockpit] identity doc action failed:', err.message);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Identity-gated milestone action — leadId is DERIVED from the assigned case,
// and only the two milestone actions are permitted (never arbitrary lead ops).
const COCKPIT_MS_ACTIONS = ['sendMilestoneEtransferRequest', 'markMilestonePaid'];
app.post('/admin/case-action/:caseRef/milestone', express.json(), async (req, res) => {
  const ctx = await resolveCaseForWrite(req, res, (req.params.caseRef || '').trim());
  if (!ctx) return;
  // The cockpit's lead object (caseCockpitService.pickLeadFields) carries
  // `leadId`, not `id` — reading `.id` here answered "No linked lead for this
  // case" to every click on the cockpit's Payments tab.
  const L = ctx.overview.lead || {};
  const leadId = L.leadId || L.id;
  if (!leadId) return res.status(400).json({ error: 'No linked lead for this case.' });
  const { action, value, staffName } = req.body || {};
  if (!COCKPIT_MS_ACTIONS.includes(action)) return res.status(400).json({ error: 'Unsupported action.' });
  // The cockpit shows the FIRST client record linked to this case. When two
  // records share the case, that may be the wrong person — a payment recorded
  // here could land on someone else's file (how 2026-OINP-059 went wrong).
  // Fail closed: send staff to the client's own record instead.
  let claimants;
  try { claimants = await require('./services/leadService').findAllByColumnValue('clientMasterItemId', String(ctx.overview.itemId)); }
  catch (err) { return res.status(503).json({ error: 'Couldn’t confirm which client this case belongs to — nothing was changed. Try again in a minute.' }); }
  if ((claimants || []).length > 1) {
    return res.status(409).json({ error: `This case is linked to ${claimants.length} client records, so it isn’t safe to record payments from here. Open the client from Consultations and record it on their own record.` });
  }
  try {
    const result = await consultantPortalService.applyAction({ leadId: String(leadId), action, value, actor: staffActor(req, staffName) });
    res.json(result);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound) return res.status(404).json({ error: err.message });
    console.error('[Cockpit] identity milestone action failed:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Identity-gated sponsor / inviter action — the cockpit's "Send sponsor link".
// The sponsor is the SINGLE claiming lead's Inviter / Sponsor (derived
// server-side, never a client-supplied leadId); the service creates the
// questionnaire section where the form has one and emails the same portal
// link the client received. Optional { name, email } saves a sponsor the
// case has none for (both together, validated here AND in the service).
// One send per case per minute from here, so a double-click cannot email twice.
const SPONSOR_SEND_COOLDOWN = new Map(); // caseRef → ms of the last staff send
const SPONSOR_MESSAGES = {
  'no-lead':          'This case has no client record (it was created directly in Monday), so there is nowhere to store a sponsor.',
  'no-inviter':       'No sponsor on file for this case. Enter the sponsor / inviter name and email first.',
  'sub-type-missing': 'Set the Case Sub Type first — which documents the sponsor must provide depends on it.',
  'no-schema':        'This case type/sub type has no document checklist schema, so the sponsor’s document list can’t be built.',
  'not-applicable':   'This case type has no sponsor or inviter role, so there is nobody to email.',
  'no-case':          'Case not found.',
  'no-case-ref':      'This case has no case reference yet — set the Case Type first.',
  'in-flight':        'The sponsor email is being sent for this case right now — reload in a moment.',
};
/** What a pass that could not finish DID write — '' when nothing. */
function sponsorPartialSentence(r) {
  const c = r.created || {};
  const parts = [];
  if (r.inviterSaved) parts.push('The sponsor was saved to the client record');
  if (c.row || c.member) parts.push(parts.length ? 'the questionnaire section was created' : 'The questionnaire section was created');
  return parts.join(' and ');
}
// ─── Add a family member (2026-10-07) ───────────────────────────────────────
// One click: Family Members row + the questionnaire section + the checklist
// re-seed, so the three never disagree. Types come from the questionnaire's
// own allowed list for this case type; the name is optional.
// Runs in the BACKGROUND (2026-10-10, familyAddJobs): an add takes ~60-90 s,
// longer than an answer survives the way back to the browser — three adds that
// worked showed staff an error. The route answers 202 + a job id at once; the
// page asks GET …/family/add/:jobId for the outcome. One running add per case.
app.post('/admin/case-action/:caseRef/family/add', express.json(), async (req, res) => {
  const caseRef = (req.params.caseRef || '').trim();
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  const { resolveMemberTypes } = require('../config/questionnaireFormMap');
  const fam = require('./services/familyMemberService');
  const body = req.body || {};
  // A case page loaded before the background add went live would read the 202
  // as a finished add ("✓ Added", the button back on): it is told to reload.
  if (body.background !== true) return res.status(409).json({ ok: false, reason: 'stale-page', error: 'This page is out of date — reload it, then add the member.' });
  const memberType = String(body.memberType || '').trim();
  const allowed = resolveMemberTypes(ctx.overview.caseType, ctx.overview.caseSubType);
  if (!allowed.includes(memberType)) {
    return res.status(400).json({ ok: false, error: allowed.length ? `Choose one of: ${allowed.join(', ')}.` : 'This case type has no separate family sections.' });
  }
  if (String(body.name == null ? '' : body.name).trim().length > fam.NAME_MAX) return res.status(400).json({ ok: false, error: `The name is too long (max ${fam.NAME_MAX} characters).` });
  // The service reads the case's own state (stage, Checklist Template
  // Applied) live — the overview's copy is a placeholder when the Client
  // Master read failed, and a wrong "no checklist yet" would defer the rows.
  const actor = staffActor(req);
  const args = {
    caseRef: ctx.overview.caseRef || caseRef, cmItemId: ctx.overview.itemId, clientName: ctx.overview.clientName,
    boardType: fam.PORTAL_TO_BOARD[memberType], name: fam.cleanName(body.name), source: 'staff', actor,
    caseType: ctx.overview.caseType || '', caseSubType: ctx.overview.caseSubType || '',
    forms: require('../config/questionnaireFormMap').resolveForm(ctx.overview.caseType, ctx.overview.caseSubType) || null,
  };
  const r = require('./services/familyAddJobs').start({ caseRef: args.caseRef, assignees: ctx.overview.assignees, by: actor.name, memberType, run: () => fam.addFamilyMember(args) });
  if (!r.started) {
    return res.status(409).json({ ok: false, jobId: r.job.id, reason: 'in-progress', memberType: r.job.memberType, by: r.job.by, error: `A family member is being added to this case right now (started by ${r.job.by || 'staff'}) — wait for it to finish.` });
  }
  res.status(202).json({ ok: true, jobId: r.job.id, state: 'running' });
});
// The outcome of a background add. Cheap on purpose (polled every few seconds):
// no case read — the job carries its case and the assignees it started with.
app.get('/admin/case-action/:caseRef/family/add/:jobId', (req, res) => {
  const viewer = resolveViewer(req);
  if (!viewer) return res.status(401).json({ ok: false, error: 'Sign in required', loginUrl: '/q/auth/monday' });
  const jobs = require('./services/familyAddJobs');
  const job = jobs.get(req.params.jobId, (req.params.caseRef || '').trim());
  res.set('Cache-Control', 'no-store');
  if (!job) return res.status(404).json({ ok: false, reason: 'unknown-job', error: 'The server no longer knows this add (it may have restarted). Reload the page and check the Family list and the case notes before adding again.' });
  if (!viewer.isAdmin && !caseAccess.viewerCanSee(job.assignees, viewer)) return res.status(403).json({ ok: false, error: 'You are not assigned to this case.' });
  res.json(jobs.view(job));
});

app.post('/admin/case-action/:caseRef/sponsor', express.json(), async (req, res) => {
  const caseRef = (req.params.caseRef || '').trim();
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  const sponsorOnboarding = require('./services/sponsorOnboardingService');
  const body = req.body || {};
  // Monday's case-reference match is not case-sensitive, so the cool-down is
  // keyed on the reference as the service keys itself — one slot per case.
  const cooldownKey = caseRef.toUpperCase();
  const name  = require('./services/leadService').stripInvisibles(String(body.name  == null ? '' : body.name)).trim();
  const email = require('./services/leadService').stripInvisibles(String(body.email == null ? '' : body.email)).trim();
  // "Add sponsor now" / "Save sponsor": the page promised no email when staff
  // confirmed. The case may have been paid since the page loaded — the
  // service keeps that promise whatever the case reads now.
  const createOnly = body.createOnly === true;
  // name/email only TOGETHER: a name alone or an address alone is a half-entry, not a sponsor.
  if ((name && !email) || (!name && email)) return res.status(400).json({ ok: false, error: 'Enter both the sponsor’s name and email address.' });
  if (email && !sponsorOnboarding.EMAIL_RE.test(email)) return res.status(400).json({ ok: false, error: 'That email address doesn’t look right.' });
  if (name.length > sponsorOnboarding.NAME_MAX) return res.status(400).json({ ok: false, error: `The sponsor’s name is too long (max ${sponsorOnboarding.NAME_MAX} characters).` });
  const last = SPONSOR_SEND_COOLDOWN.get(cooldownKey) || 0;
  const wait = sponsorOnboarding.STAFF_COOLDOWN_MS - (Date.now() - last);
  if (wait > 0) {
    return res.status(429).json({ ok: false, error: `The sponsor email was sent for this case less than a minute ago — try again in ${Math.ceil(wait / 1000)}s.` });
  }
  let r;
  try {
    // Who clicked: the Monday sign-in, else the shared-key placeholder. The
    // page sends no typed name, so none is accepted — a name in the body
    // could otherwise put anyone's name on the note and the marker.
    r = await sponsorOnboarding.ensureSponsor({
      itemId: ctx.overview.itemId, caseRef, mode: 'staff',
      actor: staffActor(req), trigger: 'staff',
      override: (name && email) ? { name, email } : undefined,
      createOnly,
    });
  } catch (err) {
    // A send failure: the service already wrote its 'failed' marker (the card shows "Last attempt failed").
    console.error(`[Sponsor] staff send failed for ${caseRef}:`, err.message);
    return res.status(502).json({ ok: false, error: 'The email could not be sent — please try again in a moment.' });
  }
  if (!r.done) {
    if (r.reason === 'shared-case') {
      return res.status(409).json({ ok: false, error: `This case is linked to ${r.claimantCount || 2} client records, so the sponsor can’t be identified safely. Fix the duplicate on the Consultations page first.` });
    }
    if (r.reason === 'inviter-exists') {
      const cur = r.current || {};
      return res.status(409).json({ ok: false, error: `This case already has a sponsor on file (${cur.name || 'unnamed'}, ${cur.emailMasked || 'no address'}) — change it in the retainer panel’s Inviter / Sponsor block first.`, reason: r.reason });
    }
    if (r.reason === 'transient') {
      // A failure AFTER the lead or the row was written: say what DID happen —
      // the card reloads on it — never "nothing was changed".
      const done = sponsorPartialSentence(r);
      if (done) return res.status(503).json({ ok: false, error: `${done}, but the case could not be finished — nothing was emailed. Try again in a minute.`, reason: r.reason, created: r.created || { row: false, member: false }, inviterSaved: !!r.inviterSaved });
      return res.status(503).json({ ok: false, error: 'Couldn’t read the case just now — nothing was changed. Try again in a minute.' });
    }
    if (r.reason === 'no-case') return res.status(404).json({ ok: false, error: SPONSOR_MESSAGES['no-case'] });
    return res.status(400).json({ ok: false, error: SPONSOR_MESSAGES[r.reason] || 'The sponsor email could not be prepared.', reason: r.reason });
  }
  const created = r.created || { row: false, member: false };
  // A "done" pass that sent nothing is a success only when it saved or created
  // something; otherwise the card would read it as "Sponsor added".
  if (!r.sent) {
    if (r.reason === 'no-token') {
      const done = sponsorPartialSentence(r);
      return res.status(502).json({ ok: false, error: `${done ? `${done}, but no` : 'No'} portal link could be made for this case just now — nothing was emailed. Try again in a minute.`, reason: r.reason, created, inviterSaved: !!r.inviterSaved });
    }
    if (r.reason === 'in-progress') return res.status(409).json({ ok: false, error: SPONSOR_MESSAGES['in-flight'], reason: r.reason });
    if (!(created.row || created.member) && !r.inviterSaved) {
      if (r.reason === 'create-only') return res.status(409).json({ ok: false, error: 'Nothing to add — the sponsor is already on this case. Reload the page.', reason: r.reason });
      return res.status(409).json({ ok: false, error: 'Nothing was sent — this case is not yet Paid and at Document Collection. Reload the page.', reason: r.reason || null });
    }
  }
  if (r.sent) SPONSOR_SEND_COOLDOWN.set(cooldownKey, Date.now());
  console.log(`[Sponsor] ${caseRef}: ${r.sent ? `${r.variant} email sent to ${r.to}` : `not sent (${r.reason})`} by ${ctx.viewer.email || 'admin'}`);
  res.json({ ok: true, sent: !!r.sent, to: r.to || '', emailedAt: r.emailedAt || null, variant: r.variant || null, created, inviterSaved: !!r.inviterSaved, sectionLabel: r.sectionLabel || '', reason: r.sent ? null : (r.reason || null) });
});

// ─── Document reminders (block 2, 2026-11-06): the three cockpit buttons ─────
// Preview (read-only) and send, for any staffer who may write the case
// (resolveCaseForWrite: sign-in + assigned-or-admin; 401 carries loginUrl).
// The handlers live in routes/docReminderRoutes.js so tests run them with
// fakes; who clicked is the Monday sign-in (staffActor), never a typed name.
const docReminderRoutes = require('./routes/docReminderRoutes');
app.get('/admin/case-action/:caseRef/reminder/preview', (req, res) => docReminderRoutes.preview(req, res, { resolveCaseForWrite, staffActor }));
app.post('/admin/case-action/:caseRef/reminder', express.json(), (req, res) => docReminderRoutes.send(req, res, { resolveCaseForWrite, staffActor }));
// the pop-up's live view of the email (Faran 2026-11-07): read-only, limited per person per case. The
// size cap (64 KB) is checked in the handler — the app-wide JSON parser has read the body before any
// route-level parser could. resolveViewer: a stranger hears 401 before the per-person limit is looked at.
app.post('/admin/case-action/:caseRef/reminder/render', (req, res) => docReminderRoutes.render(req, res, { resolveCaseForWrite, staffActor, resolveViewer }));

// ─── Create case folder (2026-10-10) ────────────────────────────────────────
// For a case that has NO OneDrive folder (an old client added after the ITA,
// never a lead): the folder + the four working folders, linked on the case row,
// one note. Nothing else. GET checks (read-only); POST creates after a confirm.
// Deliberately NOT through resolveCaseForWrite: its case overview can create
// the folder itself (the members-file seed) — unrecorded — before this checks.
function caseFolderViewer(req, res) {
  const viewer = resolveViewer(req);
  if (!viewer) { res.status(401).json({ ok: false, error: 'Sign in required', loginUrl: '/q/auth/monday' }); return null; }
  return { viewer, canSee: (assignees) => viewer.isAdmin || caseAccess.viewerCanSee(assignees, viewer) };
}
function caseFolderError(res, caseRef, err) {
  if (err.badRequest) return res.status(400).json({ ok: false, error: err.message });
  if (err.forbidden)  return res.status(403).json({ ok: false, error: err.message });
  if (err.refused)    return res.status(err.reason === 'not-found' ? 404 : 409).json({ ok: false, reason: err.reason, error: err.message });
  if (err.partial)    return res.status(502).json({ ok: false, partial: true, reason: err.reason, error: err.message });
  if (err.transient)  return res.status(503).json({ ok: false, error: err.message });
  if (err.createFailed) return res.status(502).json({ ok: false, error: err.message });
  console.error(`[CaseFolder] ${caseRef} failed:`, err.message);
  return res.status(500).json({ ok: false, error: 'Internal server error' });
}
app.get('/admin/case-action/:caseRef/folder', async (req, res) => {
  const caseRef = (req.params.caseRef || '').trim();
  const who = caseFolderViewer(req, res);
  if (!who) return;
  const svc = require('./services/caseFolderCreateService');
  try {
    const f = await svc.check({ caseRef, canSee: who.canSee });
    if (f.state === 'not-found') return res.status(404).json({ ok: false, reason: f.state, error: f.message });
    res.json(svc.publicView(f));
  } catch (err) { caseFolderError(res, caseRef, err); }
});
app.post('/admin/case-action/:caseRef/folder', express.json(), async (req, res) => {
  const caseRef = (req.params.caseRef || '').trim();
  const who = caseFolderViewer(req, res);
  if (!who) return;
  const body = req.body || {};
  const expectName = String(body.expectName == null ? '' : body.expectName).trim();
  if (!expectName || expectName.length > 300) return res.status(400).json({ ok: false, error: 'Check the folder first (reload the page).' });
  try {
    const r = await require('./services/caseFolderCreateService').createCaseFolder({ caseRef, expectName, actor: staffActor(req), canSee: who.canSee });
    res.json(r);
  } catch (err) { caseFolderError(res, caseRef, err); }
});

// ─── Assign people to a case: the Client Master page (block 3) and the case page (2026-11-24) ────
// Monday sign-in only (the note names the person; the shared key alone is refused). Writes ONE of the four
// role columns (Case Support Officer / Case Manager / Submission Team / Ops Supervisor), ADDING the person
// alongside who is there (or, on the case page, removing one person), then a note — see caseAssignService.
function assignWho(req) { return { staff: tryStaffAuth(req), hasKey: hasAdminKey(req) }; }
app.get('/admin/client-master/assignable-users', async (req, res) => {
  const svc = require('./services/caseAssignService');
  const { staff, hasKey } = assignWho(req);
  const g = svc.gate(staff, hasKey);
  if (!g.ok) return res.status(g.status).json({ ok: false, error: g.error, ...(g.loginUrl ? { loginUrl: g.loginUrl } : { code: g.code }) });
  try {
    const u = await svc.assignableUsers();
    res.set('Cache-Control', 'no-store');
    // usual: per role, who holds it on open cases with a count (the cached Cases rows only; null on a cold cache = the plain list)
    res.json({ ok: true, users: u.list.map((x) => ({ id: x.id, name: x.name })), usual: svc.pickerHints(u.list) });
  } catch (err) {
    console.warn('[Assign] staff list read failed:', err.message);
    res.status(502).json({ ok: false, error: 'The staff list could not be read from Monday. Please try again.' });
  }
});
app.post('/admin/client-master/assign', express.json(), async (req, res) => {
  const { staff, hasKey } = assignWho(req);
  try {
    res.json(await require('./services/caseAssignService').assign({ staff, hasKey, body: req.body }));
  } catch (err) {
    if (err.status && err.body) return res.status(err.status).json(err.body);
    console.error('[Assign] failed:', err.stack || err.message);
    res.status(500).json({ ok: false, error: 'The result is unknown — check the case in Monday before trying again.' });
  }
});
// The case page's "Team on this case" box: { role, op: 'add'|'remove', userId, expected }. The case is found from the
// case number in the URL (never from an item id in the body); the role is a key of the service's whitelist.
app.post('/admin/case-action/:caseRef/assign', express.json(), async (req, res) => {
  const { staff, hasKey } = assignWho(req);
  const caseRef = (req.params.caseRef || '').trim();
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await require('./services/caseAssignService').assignOnCase({ staff, hasKey, caseRef, body: req.body }));
  } catch (err) {
    if (err.status && err.body) return res.status(err.status).json(err.body);
    console.error(`[Assign] ${caseRef} failed:`, err.stack || err.message);
    res.status(500).json({ ok: false, error: 'The result is unknown — check the case in Monday before trying again.' });
  }
});

// ─── Change the client deadline from the case page / the Client Master page (2026-11-10) ───
// Monday sign-in only (the note names the person; the shared key alone is refused). Writes the case's
// three deadline cells and every linked lead, then one note on the case — see caseDeadlineService.
// The source (which page) is set HERE, never read from the body.
function deadlineChangeRoute(source) {
  return async (req, res) => {
    const { staff, hasKey } = assignWho(req);
    try {
      res.set('Cache-Control', 'no-store');
      res.json(await require('./services/caseDeadlineService').change({ staff, hasKey, body: req.body, source }));
    } catch (err) {
      if (err.status && err.body) return res.status(err.status).json(err.body);
      console.error('[DeadlineChange] failed:', err.stack || err.message);
      res.status(500).json({ ok: false, error: 'The result is unknown — check the case in Monday before trying again.' });
    }
  };
}
app.post('/admin/client-master/deadline', express.json(), deadlineChangeRoute('client-master'));
app.post('/admin/case-deadline', express.json(), deadlineChangeRoute('case'));

// ─── Change the Case Stage from the Client Master page (2026-11-26, switch STAGE_EDIT, default off) ───
// Monday sign-in only (the note names the person; the shared key alone is refused). The pop-up first asks what each
// stage would do (a fresh read: payment, signatures, lock, held onboarding), then the POST writes the stage — and, when a
// locked case goes back to a working stage, Automation Lock = No in the same mutation — and one note. See caseStageService.
// Switch off: both answer 404 "not switched on". The source (which page) is set HERE, never read from the body.
app.get('/admin/client-master/stage-options', async (req, res) => {
  const { staff, hasKey } = assignWho(req);
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await require('./services/caseStageService').preview({ staff, hasKey, itemId: req.query.itemId, expected: req.query.expected }));
  } catch (err) {
    if (err.status && err.body) return res.status(err.status).json(err.body);
    console.error('[StageChange] preview failed:', err.stack || err.message);
    res.status(500).json({ ok: false, error: 'What each stage would do could not be worked out just now. Nothing was changed — please try again.' });
  }
});
function stageChangeRoute(source) {
  return async (req, res) => {
    const { staff, hasKey } = assignWho(req);
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await require('./services/caseStageService').change({ staff, hasKey, body: req.body, source }));
    } catch (err) {
      if (err.status && err.body) return res.status(err.status).json(err.body);
      console.error('[StageChange] failed:', err.stack || err.message);
      res.status(500).json({ ok: false, error: 'The result is unknown — check the case in Monday before trying again.' });
    }
  };
}
app.post('/admin/client-master/stage', express.json(), stageChangeRoute('client-master'));

// Cockpit Documents tab — inline mark-reviewed / request-rework. Same service
// functions the /d/:caseRef/review page uses, but behind the cockpit's
// ADMIN_API_KEY (the /d page uses the separate Monday-OAuth staff cookie).
app.post('/api/case/:caseRef/document/:itemId/status', async (req, res) => {
  const itemId = String(req.params.itemId || '').replace(/\D/g, '');
  const { action, notes } = req.body || {};
  if (!itemId) return res.status(400).json({ ok: false, error: 'Invalid item id' });
  if (action !== 'reviewed' && action !== 'rework') {
    return res.status(400).json({ ok: false, error: 'action must be "reviewed" or "rework"' });
  }
  if (action === 'rework' && !(typeof notes === 'string' && notes.trim())) {
    return res.status(400).json({ ok: false, error: 'notes are required for rework' });
  }
  try {
    const reviewFormSvc = require('./services/documentReviewFormService');
    const caseRef = (req.params.caseRef || '').trim();
    if (action === 'reviewed') await reviewFormSvc.markReviewed(itemId, caseRef);
    else await reviewFormSvc.requestRework(itemId, notes.trim(), caseRef);
    console.log(`[Cockpit] document ${itemId} (${caseRef}): ${action}`);
    res.json({ ok: true });
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ ok: false, error: err.message });
    console.error(`[Cockpit] document action ${action} failed for ${itemId}:`, err.message);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Leads tab — the whole Lead Board, newest first (pre-booking pipeline)
// Staff-entered phone-in lead ("direct leads", meeting 2026-08-13). Same
// duplicate contract as the direct-client modal: 409 + matches until staff
// explicitly re-submit with allowDuplicate.
// ── Questionnaire version recovery (admin) ───────────────────────────────────
// A saved questionnaire is one JSON file per member; any overwrite (a bad
// client save, an operator mistake — one happened 2026-08-19) replaces it.
// OneDrive keeps version history, so these expose list + restore.
// A form key becomes part of the OneDrive filename — allow only the shape the
// app actually generates (primary / <member-key> / …-additional). Anything
// else is a path-injection attempt, not a real key.
function sanitiseFormKeyParam(s) {
  return String(s || 'primary').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60) || 'primary';
}

app.get('/admin/questionnaire/:caseRef/versions', async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  // Reading a client's questionnaire history (answers metadata, editor names,
  // timestamps) is case-scoped: only an assigned staffer or an admin may see it.
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const oneDrive = require('./services/oneDriveService');
    const formKey = sanitiseFormKeyParam(req.query.formKey);
    const { clientName } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const versions = await oneDrive.listFileVersions({
      clientName, caseRef, subfolder: 'Questionnaire',
      filename: `questionnaire-${caseRef}-${formKey}.json`,
    });
    res.json({ caseRef, formKey, clientName, versions: versions.map((v) => ({
      id: v.id, size: v.size, lastModified: v.lastModifiedDateTime,
      by: (v.lastModifiedBy && v.lastModifiedBy.user && v.lastModifiedBy.user.displayName) || '',
    })) });
  } catch (err) {
    console.error('[QVersions] list failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Read ONE historical version's parsed content — the diagnostic half of the
// recovery toolkit (list tells you WHEN, this tells you WHAT, restore/repair
// fix it). Same gate as the list: assigned staff or admin.
app.get('/admin/questionnaire/:caseRef/versions/:versionId/content', async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const oneDrive = require('./services/oneDriveService');
    const formKey = sanitiseFormKeyParam(req.query.formKey);
    const versionId = String(req.params.versionId || '').trim();
    if (!/^[0-9.]{1,20}$/.test(versionId)) return res.status(400).json({ error: 'invalid versionId' });
    const { clientName } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const buf = await oneDrive.readFileVersion({
      clientName, caseRef, subfolder: 'Questionnaire',
      filename: `questionnaire-${caseRef}-${formKey}.json`, versionId,
    });
    if (!buf) return res.status(404).json({ error: 'that version could not be read' });
    let parsed = null;
    try { parsed = JSON.parse(buf.toString('utf8')); } catch (_) { return res.status(422).json({ error: 'version content is not valid JSON' }); }
    const fields = Array.isArray(parsed) ? parsed : (parsed.fields || []);
    // The recorded form edition and any kept-aside answers (answers a later
    // save had no box for) — staff need both to diagnose and repair a file.
    res.json({ caseRef, formKey, versionId, savedAt: (parsed && parsed.savedAt) || null,
      formFile: (parsed && !Array.isArray(parsed) && parsed.formFile) || null,
      setAside: (parsed && !Array.isArray(parsed) && Array.isArray(parsed.setAside)) ? parsed.setAside : [],
      fields });
  } catch (err) {
    console.error('[QVersions] content read failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Case-level questionnaire progress as the portal/cockpit derive it — from the
// saved answers, with the Monday columns alongside (read-only diagnostic; the
// reconcile script uses it to stamp dormant rows). Admin-only: a lightweight
// gate, so the sweep does not pay for a full cockpit overview per row.
app.get('/admin/questionnaire/:caseRef/progress', async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  if (!resolveAdminOrReject(req, res, 'Only an admin can read questionnaire progress diagnostics.')) return;
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const mondayApi = require('./services/mondayApi');
    const v = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const [members, cm] = await Promise.all([
      svc.loadMembers({ clientName: v.clientName, caseRef }),
      mondayApi.query(
        `query($itemId: ID!) { items(ids: [$itemId]) { column_values(ids: ["numeric_mm0x9dea", "color_mm0x9s08"]) { id text } } }`,
        { itemId: String(v.itemId) }
      ),
    ]);
    const cols = cm?.items?.[0]?.column_values || [];
    const txt  = (id) => (cols.find((c) => c.id === id)?.text || '').trim();
    const qMembers = await svc.getMemberStatuses({ clientName: v.clientName, caseRef, members, formFiles: v.formFiles });
    const mondayPct = txt('numeric_mm0x9dea') === '' ? null : Number(txt('numeric_mm0x9dea'));
    const derived = svc.deriveQuestionnaireProgress({ members: qMembers, mondayPct: mondayPct || 0 });
    res.json({
      caseRef, itemId: String(v.itemId),
      monday: { pct: mondayPct, status: txt('color_mm0x9s08') },
      members: qMembers.map((m) => ({ key: m.key, label: m.label, status: m.status, hasData: !!m.hasData, hasAdditionalData: !!m.hasAdditionalData, completionPct: m.completionPct || 0, submittedAt: m.submittedAt || '' })),
      pct: derived.pct, label: derived.label, submitted: derived.submitted, anyData: derived.anyData,
    });
  } catch (err) {
    console.error('[QProgress] read failed:', err.message);
    const notFound = /not found|no case/i.test(err.message || '');
    res.status(err.transient ? 503 : (notFound ? 404 : 500)).json({ error: err.message });
  }
});

// Read-only era audit of ONE case (step 2 of the 2026-CEC-EE-077 work): which
// edition each questionnaire file RECORDS, which edition its own labels prove,
// how many client answers it holds, how many answers sit in `setAside`, and
// which edition the client would be served right now. Admin-only and strictly
// read-only: it reads the manifest file directly rather than calling
// loadMembers (which SEEDS a manifest when none exists) and never writes.
app.get('/admin/questionnaire/:caseRef/era-audit', async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  if (!resolveAdminOrReject(req, res, 'Only an admin can read the questionnaire era audit.')) return;
  if (!/^[A-Za-z0-9-]{3,40}$/.test(caseRef)) return res.status(400).json({ error: 'bad caseRef' });
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const oneDrive = require('./services/oneDriveService');
    const { LEGACY_FORM_FILES } = require('../config/questionnaireFormMap');
    const v = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const forms = svc.resolveForm(v.caseType, v.caseSubType);
    if (!forms) return res.json({ caseRef, caseType: v.caseType, caseSubType: v.caseSubType, forms: null, versioned: false, slots: [] });

    const readJson = async (filename) => {
      const buf = await oneDrive.readFile({ clientName: v.clientName, caseRef, subfolder: 'Questionnaire', filename });
      if (!buf) return null;
      try { return JSON.parse(buf.toString('utf8')); } catch (_) { return { unreadable: true }; }
    };
    const manifest = await readJson(`questionnaire-members-${caseRef}.json`);
    const memberKeys = (manifest && Array.isArray(manifest.members) ? manifest.members : [])
      .map((m) => m && m.key).filter((k) => k && k !== 'primary').slice(0, 8);
    // The slots are gathered the way the edition resolver gathers them
    // (review 2026-11-30): with no members list file — and always for a form
    // under the extra edition rules — the member files found in the folder are
    // shown too, so the file that explains the served edition is in the list.
    const gathered = await svc.eraAuditSlotKeys({ clientName: v.clientName, caseRef, forms, memberKeys,
      membersListExists: !!manifest });
    const slotKeys = gathered.slotKeys;

    const slots = [];
    for (const formKey of slotKeys) {
      const file = await readJson(`questionnaire-${caseRef}-${formKey}.json`);
      if (!file) continue;
      const fields = Array.isArray(file) ? file : (Array.isArray(file.fields) ? file.fields : []);
      const recorded = (!Array.isArray(file) && file.formFile) ? String(file.formFile) : '';
      const setAside = (!Array.isArray(file) && Array.isArray(file.setAside)) ? file.setAside : [];
      const formFile = svc.formFileForKey(forms, formKey);
      slots.push({
        formKey, formFile: formFile || null, recorded: recorded || null,
        verdict: formFile && LEGACY_FORM_FILES[formFile] ? svc.editionFromLabels(fields, formFile) : 'n/a',
        fields: fields.length,
        clientAnswers: fields.filter((f) => f && f.value && String(f.value).trim() && f.source !== 'prefill').length,
        keptAside: setAside.length,
        keptAsideLabels: setAside.slice(0, 5).map((e) => e && e.label),
        savedAt: (!Array.isArray(file) && file.savedAt) || null,
        unreadable: !!(file && file.unreadable),
        ...(gathered.notInMembersList.includes(formKey) ? { notInMembersList: true } : {}),
      });
    }
    // What the client would be served right now (era resolution is read-only).
    let resolved = forms, resolveError = null;
    try { resolved = await svc.versionFormFilesForCase({ clientName: v.clientName, caseRef, formFiles: forms }); }
    catch (err) { resolveError = err.message; }
    res.json({ caseRef, caseType: v.caseType, caseSubType: v.caseSubType, forms, resolved, resolveError,
      versioned: Boolean(LEGACY_FORM_FILES[forms.primary] || (forms.additional && LEGACY_FORM_FILES[forms.additional])),
      slots, filesNeverRead: gathered.oddFiles, listError: gathered.listError,
      ...svc.eraAuditFlags({ forms, resolved, slots }) });
  } catch (err) {
    console.error(`[QEraAudit] failed for ${caseRef}:`, err.message);
    const notFound = /not found|no case/i.test(err.message || '');
    res.status(err.transient ? 503 : (notFound ? 404 : 500)).json({ error: err.message, transient: !!err.transient });
  }
});

// Surgical field-level repair — patch INDIVIDUAL answers (by section+label)
// without touching the rest of the file. Built for the table-key smear class:
// a wholesale restore would discard everything typed since the smear, while
// only ~a dozen values are actually wrong. Admin-only, dryRun default; the
// pre-repair state stays recoverable in OneDrive version history.
app.post('/admin/questionnaire/:caseRef/repair', express.json(), async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  if (!ctx.viewer.isAdmin) return res.status(403).json({ error: 'Admins only — repair rewrites the client’s saved answers.' });
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const oneDrive = require('./services/oneDriveService');
    const { patches, dryRun = true } = req.body || {};
    const formKey = sanitiseFormKeyParam((req.body || {}).formKey);
    if (!Array.isArray(patches) || !patches.length) return res.status(400).json({ error: 'patches must be a non-empty array of { section, label, value, expect? }' });
    if (patches.length > 100) return res.status(400).json({ error: 'too many patches (max 100)' });
    const { clientName } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const filename = `questionnaire-${caseRef}-${formKey}.json`;
    const buf = await oneDrive.readFile({ clientName, caseRef, subfolder: 'Questionnaire', filename });
    if (!buf) return res.status(404).json({ error: 'no saved questionnaire file for this formKey' });
    let parsed = null;
    try { parsed = JSON.parse(buf.toString('utf8')); } catch (_) { return res.status(422).json({ error: 'current file is not valid JSON — use restore, not repair' });
    }
    const current = Array.isArray(parsed) ? { fields: parsed } : parsed;
    const { fields, applied, errors } = svc.applyFieldPatches(current.fields || [], patches);
    if (errors.length) return res.status(409).json({ error: 'some patches could not be applied — nothing was written', applied: [], errors, dryRun });
    if (dryRun) return res.json({ dryRun: true, caseRef, formKey, wouldApply: applied });
    const content = JSON.stringify({ ...current, fields, repairedAt: new Date().toISOString(), repairedBy: ctx.viewer.email || ctx.viewer.name || 'admin' }, null, 2);
    await oneDrive.uploadFile({ clientName, caseRef, category: 'Questionnaire', filename, buffer: Buffer.from(content, 'utf8'), mimeType: 'application/json' });
    console.log(`[QRepair] ${caseRef}/${formKey}: ${applied.length} field(s) repaired by ${ctx.viewer.email || 'admin'}`);
    res.json({ ok: true, caseRef, formKey, applied });
  } catch (err) {
    console.error('[QRepair] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// One-time PDF layout refresh (ADMIN ONLY, dry-run by default): regenerate
// each saved form's questionnaire-{caseRef}-{formKey}.pdf from its JSON truth
// file. Only the PDFs are (over)written; JSON / manifest / Monday untouched.
// Driven per case by scripts/regenerate-questionnaire-pdfs.js.
app.post('/admin/questionnaire/:caseRef/regenerate-pdfs', express.json(), async (req, res) => {
  const viewer = resolveAdminOrReject(req, res);
  if (!viewer) return;
  const caseRef = String(req.params.caseRef || '').trim();
  if (!/^[A-Za-z0-9-]{3,40}$/.test(caseRef)) return res.status(400).json({ error: 'bad caseRef' });
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const { dryRun = true, qCompletionStatus = '', updates = null, updatesTruncated = false, skipKeys = [], createMissing = false, editedAfterSubmission = 'skip' } = req.body || {};
    // skipFormVersioning: the recorded formFile wins for the label; the era resolver's extra reads are not needed here.
    const { clientName, formFiles, caseType, caseSubType } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const result = await require('./services/questionnairePdfService').regenerateCasePdfs({
      clientName, caseRef, formFiles, caseType: caseType || '', caseSubType: caseSubType || '', qCompletionStatus: String(qCompletionStatus || ''),
      updates: Array.isArray(updates) ? updates.slice(0, 200) : null,
      updatesTruncated: updatesTruncated === true,
      skipKeys: Array.isArray(skipKeys) ? skipKeys.slice(0, 50).map(String) : [],
      dryRun: dryRun !== false, createMissing: createMissing === true,
      editedAfterSubmission: editedAfterSubmission === 'render' ? 'render' : 'skip',
    });
    if (!result.dryRun) console.log(`[QPdf] regenerate ${caseRef}: ${result.forms.filter((f) => f.action === 'regenerated').length} PDF(s) rewritten, ${result.failed} failed, by ${viewer.email || 'admin-key'}`);
    // Partial transient failure → 503 WITH the per-form results; the driver records what was done and
    // retries the case passing skipKeys for the forms already regenerated.
    if (result.transientFailures) return res.status(503).json({ ...result, error: 'some forms failed transiently', transient: true });
    res.json(result);
  } catch (err) {
    console.error(`[QPdf] regenerate failed for ${caseRef}:`, err.message);
    const status = err.transient ? 503 : (/not found/i.test(err.message || '') ? 404 : 500);
    res.status(status).json({ error: err.message, transient: !!err.transient });
  }
});

// Read-only OneDrive listing of one case sub-folder (ADMIN ONLY) — for audits
// such as "where did the client's uploads land". Never writes.
app.get('/admin/onedrive/list', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can list case folders.')) return;   // send the key as x-api-key, not ?key=
  const caseRef   = String(req.query.caseRef || '').trim();
  const subfolder = String(req.query.subfolder || '').trim();
  const wholeTree = subfolder === '*';       // every sub-folder of the case, with its files
  const findMode  = req.query.find === '1';  // just report where this case's folder actually is
  if (!/^[A-Za-z0-9-]{3,40}$/.test(caseRef) || (!wholeTree && !findMode && !/^[A-Za-z0-9 _&()-]{1,60}$/.test(subfolder))) {
    return res.status(400).json({ error: 'caseRef and subfolder required' });
  }
  try {
    const oneDrive = require('./services/oneDriveService');
    const { clientName } = await require('./services/htmlQuestionnaireService').validateAccessForStaff(caseRef, { skipFormVersioning: true });
    if (findMode) {
      // Diagnosis: what is this case's folder called, and does the expected name still match?
      const expected = oneDrive.caseFolderName({ clientName, caseRef });
      const [byName, byRef] = await Promise.all([
        oneDrive.getClientFolderByName(expected).catch((e) => ({ error: e.message })),
        oneDrive.findCaseFolderByRef(caseRef).catch((e) => ({ error: e.message })),
      ]);
      return res.json({ caseRef, clientName, expected, foundByName: byName || null, foundByRef: byRef || null,
        renamed: Boolean(byRef && byRef.name && byRef.name !== expected) });
    }
    if (wholeTree) {
      const kids = await oneDrive.listChildren({ clientName, caseRef, subfolder: '' });
      const folders = [];
      for (const f of kids.filter((k) => k.isFolder)) {
        folders.push({ folder: f.name, files: await oneDrive.listFiles({ clientName, caseRef, subfolder: f.name }) });
      }
      const rootFiles = kids.filter((k) => !k.isFolder).map((k) => ({ name: k.name, size: k.size, lastModifiedDateTime: k.lastModifiedDateTime }));
      return res.json({ caseRef, clientName, tree: folders, rootFiles, count: folders.reduce((n, f) => n + f.files.length, 0) + rootFiles.length });
    }
    const files = await oneDrive.listFiles({ clientName, caseRef, subfolder });
    res.json({ caseRef, clientName, subfolder, count: files.length, files });
  } catch (err) {
    console.error(`[OneDriveList] failed for ${caseRef}/${subfolder}:`, err.message);
    res.status(err.transient ? 503 : (/not found/i.test(err.message || '') ? 404 : 500)).json({ error: err.transient ? 'OneDrive temporarily unavailable' : err.message });
  }
});

// READ-ONLY: case numbers — per case type, the highest number on the Cases
// board and in OneDrive folder names, the next number now (it never reuses one
// a leftover folder still holds), and any number carried by two rows.
app.get('/admin/case-refs/audit', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see this.')) return;
  try {
    res.json(await require('./services/caseRefAllocator').audit());
  } catch (err) {
    console.error('[CaseRefAudit] failed:', err.message);
    res.status(err.transient ? 503 : 500).json({ error: err.transient ? 'Temporarily unavailable' : err.message });
  }
});

// Prove on production that OneDrive honours the two write conditions the
// used-numbers record relies on (create-only; only over this version) — on a
// scratch file beside the record, never the record itself. Admin only.
app.post('/admin/case-refs/probe-record', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can run this.')) return;
  try {
    res.json(await require('./services/caseRefAllocator').probeRecordWrites());
  } catch (err) {
    console.error('[CaseRefProbe] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// READ-ONLY: Client IDs ("CL-2026-00042") — the counter, the highest number given,
// IDs typed wrong or on two records, the same person twice, records and cases without
// an ID, copies out of step, and what the hourly check would do. Writes nothing, in
// every CLIENT_IDS mode. Names and Client IDs only (never a record's Monday id).
app.get('/admin/client-ids/audit', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see this.')) return;
  try {
    res.json(await require('./services/clientIdHealer').audit());
  } catch (err) {
    console.error('[ClientIdAudit] failed:', err.message);
    res.status(err.transient ? 503 : 500).json({ error: err.transient ? 'Temporarily unavailable' : err.message });
  }
});

// The lead history recorder's ONE status line on Engine Controls (Round 3 step 3, 2026-12-05): recording
// since, leads tracked, last good check, any stop reason. Named admins only. LEAD_HISTORY off (the default):
// this address is not there — the request goes on to whatever answered it before (the app's own "not found"),
// with no header set and nothing read. On: one read of the history file — never a write, never Monday.
// Times, a count and fixed reasons only (never a lead id).
app.get('/admin/lead-history/status', async (req, res, next) => {
  const lh = require('./services/leadHistoryService');
  if (lh.mode() !== 'record') return next();
  res.set('Cache-Control', 'private, no-store');
  if (!resolveNamedAdminViewerOrReject(req, res, 'see the lead history recorder')) return;
  try { res.json(await lh.status()); }
  catch (_) { res.status(500).json({ error: 'The lead history status could not be read.' }); }
});

// The weekly report email (Round 3 step 8, 2026-12-07; switch REPORT_EMAIL off | preview | on). Four addresses,
// OUTSIDE /api, NAMED admins only (the shared team key alone is refused), never cached. The preview answers in
// every mode — it is what "off" offers: the email on screen, built from the Lead Board copy the app already
// holds; it sends nothing, writes nothing and starts no read. With the switch off the other three pass the
// request on untouched: the same "not found" answer as before, no header set, nothing read. See routes/reportEmailRoutes.js.
{
  const reportEmail = () => require('./routes/reportEmailRoutes');
  const reDeps = { namedAdmin: (req, res, what) => resolveNamedAdminViewerOrReject(req, res, what) };
  app.get('/admin/report-email/preview', (req, res, next) => reportEmail().preview(req, res, next, reDeps));
  app.get('/admin/report-email/status', (req, res, next) => reportEmail().status(req, res, next, reDeps));
  app.post('/admin/report-email/send-test', express.json(), (req, res, next) => reportEmail().sendTest(req, res, next, reDeps));
  app.post('/admin/report-email/send-now', express.json(), (req, res, next) => reportEmail().sendNow(req, res, next, reDeps));
}

// The Monday call meter's numbers (plan v2 step 1; switch MONDAY_CALL_METER off | count). OUTSIDE /api, NAMED
// admins only (signed in with Monday AND on ADMIN_EMAILS — the shared team key alone is refused, as a header or
// as ?key=), never cached. With the switch off both pass the request on untouched: the ordinary "not found".
// Counts and labels only — see services/mondayCallMeter.js and routes/mondayCallsRoutes.js.
{
  const mondayCalls = () => require('./routes/mondayCallsRoutes');
  const mcDeps = {
    namedAdmin: (req, res, what) => resolveNamedAdminViewerOrReject(req, res, what),
    namedAdminCheck: (req, what) => require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' }),
  };
  // GET /admin/monday-calls (the table) and /admin/monday-calls/data (JSON). Off: the router is never entered, so
  // every method — OPTIONS included — gets the ordinary 404.
  app.use('/admin/monday-calls', mondayCalls().router(mcDeps));
}

// The System page (2026-12-22, switch SYSTEM_PAGE off | on): see the switches, the scheduled jobs' last runs, Monday
// usage, the prices in use and who can do what — READ ONLY. OUTSIDE /api, NAMED admins only (signed in with Monday AND
// on ADMIN_EMAILS — the shared team key alone is refused), never cached. Off: the router is never entered — the
// ordinary "not found" for every method. See routes/systemPageRoutes.js.
{
  const systemPage = () => require('./routes/systemPageRoutes');
  const spDeps = {
    namedAdminCheck: (req, what) => require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' }),
  };
  app.use('/admin/system', systemPage().router(spDeps));
}

// Prove on production that OneDrive honours the two write conditions the Client ID
// counter relies on (create-only; only over this version) — on a scratch file beside
// the counter, never the counter itself, which is only read. Named admins only (it writes a file).
app.post('/admin/client-ids/probe-record', async (req, res) => {
  if (!resolveNamedAdminViewerOrReject(req, res, 'check the Client ID counter file')) return;
  try {
    res.json(await require('./services/clientIdAllocator').probeCounterWrites());
  } catch (err) {
    console.error('[ClientIdProbe] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// The Client ID backfill, run on the server (Faran 2026-11-25): the laptop has no Microsoft
// keys, so the apply (counter file, lock, checkpoint, log — all on OneDrive under "TDOT
// System/client-id-backfill/") runs here, in the background. The page and every write: a
// NAMED admin; the two read-only answers: the normal admin gate. See routes/clientIdBackfillPage.js.
{
  const bfPage = require('./routes/clientIdBackfillPage');
  const bfDeps = {
    namedAdminCheck: (req, what) => require('./utils/staffIdentity').namedAdminCheck(tryStaffAuth(req), caseAccess.isAdminEmail, { what, hint: '' }),
    namedAdmin: (req, res, what) => resolveNamedAdminViewerOrReject(req, res, what),
    resolveAdmin: (req, res, message) => resolveAdminOrReject(req, res, message),
  };
  const bfUpload = require('./utils/flatFormFields').flatFormFields(require('multer')({
    storage: require('multer').memoryStorage(),
    limits: { fileSize: require('./services/clientIdBackfillJobs').MAX_SHEET_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, /\.xlsx$/i.test(String(file.originalname || ''))),
  }).single('sheet'));
  app.get('/admin/client-ids/backfill', (req, res) => bfPage.page(req, res, bfDeps));
  app.get('/admin/client-ids/backfill/state', (req, res) => bfPage.state(req, res, bfDeps));
  app.get('/admin/client-ids/backfill/job', (req, res) => bfPage.job(req, res, bfDeps));
  app.post('/admin/client-ids/backfill/upload', (req, res, next) => bfPage.uploadGate(req, res, next, bfDeps),
    require('./utils/uploadLimits').uploadSlot,
    (req, res, next) => bfUpload(req, res, (err) => {
      if (!err) return next();
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      res.status(tooBig ? 413 : 400).json({ ok: false, error: tooBig ? 'That file is too big — the limit is 5 MB.' : 'There was a problem with that upload — please try again.' });
    }),
    (req, res) => bfPage.upload(req, res, bfDeps));
  app.post('/admin/client-ids/backfill/start', express.json(), (req, res) => bfPage.start(req, res, bfDeps));
  app.post('/admin/client-ids/backfill/unlock', express.json(), (req, res) => bfPage.unlock(req, res, bfDeps));
}

// READ-ONLY: one root folder under "Client Documents" by its EXACT name, with
// every file (who/when) in it and its sub-folders — for looking into a folder
// the app does not resolve a case to (see oneDriveService.listRootFolderTree).
app.get('/admin/onedrive/folder-tree', async (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can list a folder.')) return;
  const name = String(req.query.name || '').trim();
  if (!name || name.length > 200 || /[/\\]/.test(name)) return res.status(400).json({ error: 'name required (the exact folder name, no slashes)' });
  try {
    const tree = await require('./services/oneDriveService').listRootFolderTree(name);
    if (!tree) return res.status(404).json({ error: 'no folder with that name', name });
    res.json(tree);
  } catch (err) {
    console.error(`[OneDriveTree] failed for "${name}":`, err.message);
    res.status(err.transient ? 503 : 500).json({ error: err.transient ? 'OneDrive temporarily unavailable' : err.message });
  }
});

// Repair: a case whose reference sits on a leftover test folder AND the
// client's real folder (see caseFolderMergeService). Admin only; a preview
// unless { dryRun: false, confirm: "MOVE-CASE-FILES" }. Moves files, renames
// the emptied folder; never deletes.
app.post('/admin/onedrive/merge-case-folders', express.json(), async (req, res) => {
  const viewer = resolveAdminOrReject(req, res, 'Only an admin can move a client\'s files.');
  if (!viewer) return;
  const b = req.body || {};
  try {
    const report = await require('./services/caseFolderMergeService').mergeCaseFolders({
      from: b.from, to: b.to, keep: b.keep === undefined ? [] : b.keep, renameFromTo: b.renameFromTo,
      dryRun: b.dryRun !== false, confirm: String(b.confirm || ''), by: viewer.email || 'admin-key', note: b.note !== false,
      finish: b.finish === true, copy: b.copy === true,
    });
    res.json(report);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[FolderMerge] failed:', err.stack || err.message);
    res.status(err.transient ? 503 : 500).json({ error: err.transient ? 'OneDrive temporarily unavailable' : err.message });
  }
});

// Re-file a case's "General" uploads into their category folders (ADMIN ONLY,
// dry-run by default). Only OneDrive moves — never deletes, never Monday.
// One-off: add the four staff working folders (1-Coordinator-Working …
// 4-Submitted-IRCC) to every EXISTING case folder (see
// workFoldersBackfillService). Admin only. POST starts a job in the background
// — a preview unless { dryRun: false, confirm: "ADD-WORK-FOLDERS" } — and
// answers at once; GET reports progress and the result (?full=1 for every row
// and every skipped case); POST …/abort stops it after the folder it is on.
app.post('/admin/onedrive/work-folders-backfill', express.json(), (req, res) => {
  const viewer = resolveAdminOrReject(req, res, 'Only an admin can add folders to every case.');
  if (!viewer) return;
  const body = req.body || {};
  const r = require('./services/workFoldersBackfillService').startBackfill({
    dryRun: body.dryRun !== false, confirm: String(body.confirm || ''), by: viewer.email || 'admin-key',
  });
  res.status(r.started ? 202 : 409).json(r);
});
app.get('/admin/onedrive/work-folders-backfill', (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can see this.')) return;
  const status = require('./services/workFoldersBackfillService').statusOf({ full: req.query.full === '1' });
  res.json(status || { state: 'idle', message: 'No backfill has run since the server started.' });
});
app.post('/admin/onedrive/work-folders-backfill/abort', (req, res) => {
  if (!resolveAdminOrReject(req, res, 'Only an admin can stop this.')) return;
  res.json(require('./services/workFoldersBackfillService').abortBackfill());
});

// See documentRefileService; driven per case by scripts/refile-general-uploads.js.
app.post('/admin/onedrive/refile-general', express.json(), async (req, res) => {
  const viewer = resolveAdminOrReject(req, res, 'Only an admin can re-file case documents.');
  if (!viewer) return;
  const caseRef = String((req.body || {}).caseRef || '').trim();
  const dryRun  = (req.body || {}).dryRun !== false;
  if (!/^[A-Za-z0-9-]{3,40}$/.test(caseRef)) return res.status(400).json({ error: 'bad caseRef' });
  try {
    const { clientName } = await require('./services/htmlQuestionnaireService').validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const result = await require('./services/documentRefileService').refileGeneralUploads({ caseRef, clientName, dryRun });
    if (!dryRun) console.log(`[Refile] ${caseRef}: ${result.moved.length} moved, ${result.failed.length} failed, by ${viewer.email || 'admin-key'}`);
    const transient = result.failed.some((f) => f.transient);
    res.status(transient ? 503 : 200).json(transient ? { ...result, error: 'some moves failed transiently', transient: true } : result);
  } catch (err) {
    console.error(`[Refile] failed for ${caseRef}:`, err.message);
    res.status(err.transient ? 503 : (/not found/i.test(err.message || '') ? 404 : 500)).json({ error: err.message, transient: !!err.transient });
  }
});

// Carry-over of the answers a client typed for a spouse / child INSIDE their
// own single-member form into that member's own section (see
// questionnaireCarryOverService). Add family member runs it by itself, before
// the member joins the questionnaire list. This route is a DRY RUN only — what
// the add would copy: a copy written while a page already shows the member's
// section could be overwritten by that page. Admin only.
app.post('/admin/questionnaire/:caseRef/carry-over', express.json(), async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  if (!resolveAdminOrReject(req, res, 'Only an admin can run the carry-over.')) return;
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const carry = require('./services/questionnaireCarryOverService');
    const body = req.body || {};
    if (body.dryRun === false) return res.status(400).json({ error: 'This route only previews. The copy happens when staff use Add family member on the case page.' });
    const dryRun = true;
    const memberKey = sanitiseFormKeyParam(body.memberKey);
    if (!memberKey || memberKey === 'primary') return res.status(400).json({ error: 'memberKey is required (e.g. "spouse", "child-1")' });
    const { clientName, itemId, caseType, caseSubType } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const manifest = await svc.readMembersManifest({ clientName, caseRef });
    const member = (manifest || []).find((m) => m && m.key === memberKey) || null;
    const memberType = member ? member.type : String(body.memberType || '').trim();
    if (!carry.EMBEDDED[memberType]) return res.status(400).json({ error: `memberType must be one of ${Object.keys(carry.EMBEDDED).map((t) => `"${t}"`).join(', ')}${member ? '' : ' (the member is not on the questionnaire list yet, so pass memberType)'}` });
    const r = await carry.carryEmbeddedAnswers({ clientName, caseRef, itemId, memberKey, memberType, memberName: String(body.memberName || (member && member.label) || '').trim(), forms: svc.resolveForm(caseType, caseSubType) || null, dryRun });
    res.json({ caseRef, memberKey, memberType, dryRun, ...r });
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.transient) return res.status(503).json({ error: err.message });
    console.error(`[CarryOver] ${caseRef}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/questionnaire/:caseRef/restore', express.json(), async (req, res) => {
  const caseRef = String(req.params.caseRef || '').trim();
  // Restore OVERWRITES the live questionnaire file — a destructive write, so
  // admin-only (matches the delete cascade). resolveCaseForWrite proves a
  // signed-in identity; the extra isAdmin check restricts the overwrite itself.
  const ctx = await resolveCaseForWrite(req, res, caseRef);
  if (!ctx) return;
  if (!ctx.viewer.isAdmin) return res.status(403).json({ error: 'Admins only — restore overwrites the client’s saved answers.' });
  try {
    const svc = require('./services/htmlQuestionnaireService');
    const oneDrive = require('./services/oneDriveService');
    const { versionId, dryRun = true } = req.body || {};
    const formKey = sanitiseFormKeyParam((req.body || {}).formKey);
    if (!versionId) return res.status(400).json({ error: 'versionId is required' });
    const { clientName, itemId } = await svc.validateAccessForStaff(caseRef, { skipFormVersioning: true });
    const filename = `questionnaire-${caseRef}-${formKey}.json`;
    const buf = await oneDrive.readFileVersion({ clientName, caseRef, subfolder: 'Questionnaire', filename, versionId });
    if (!buf) return res.status(404).json({ error: 'that version could not be read' });
    let parsed = null;
    try { parsed = JSON.parse(buf.toString('utf8')); } catch (_) { return res.status(422).json({ error: 'version content is not valid JSON' }); }
    const fields = Array.isArray(parsed) ? parsed : (parsed.fields || []);
    const filled = fields.filter((f) => f && String(f.value || '').trim()).length;
    // Carry the current file's kept-aside answers — and any current answer the
    // old version has no box for — into the restored file (buildRestoreContent).
    // If the current file cannot be read, restore nothing rather than drop them.
    let currentText = null;
    try {
      const curBuf = await oneDrive.readFile({ clientName, caseRef, subfolder: 'Questionnaire', filename });
      currentText = curBuf ? curBuf.toString('utf8') : null;
    } catch (readErr) {
      return res.status(503).json({ error: `the current file could not be read, so nothing was restored (${readErr.message})`, retriable: true });
    }
    const plan = svc.buildRestoreContent({ versionText: buf.toString('utf8'), currentText });
    if (dryRun) return res.json({ dryRun: true, caseRef, formKey, versionId, wouldRestore: { fields: fields.length, filled, keptAside: plan.keptAside } });
    // The write and its bookkeeping live in one helper (writeRestoredFile): a
    // restore can change which form edition the case is on (the old version
    // carries its own form record, or none), so the case's cached edition is
    // forgotten — also when the write reports a failure, since it may have
    // landed — and a changed record is logged (case reference and form file
    // names only).
    await svc.writeRestoredFile({
      clientName, caseRef, formKey, filename, currentText,
      buffer: plan.rewritten ? Buffer.from(plan.text, 'utf8') : buf,
    });
    console.log(`[QVersions] RESTORED ${caseRef}/${formKey} from version ${versionId} (${fields.length} fields, ${plan.keptAside} kept aside)`);
    res.json({ ok: true, caseRef, formKey, versionId, restored: { fields: fields.length, filled, keptAside: plan.keptAside }, itemId });
  } catch (err) {
    console.error('[QVersions] restore failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/leads/create', express.json(), async (req, res) => {
  try {
    // Who added it: the Monday sign-in when there is one, else the name picked in the form (Add-lead group, 2026-10-15).
    res.json(await consultantPortalService.createStaffLead(req.body || {}, { actor: staffActor(req, (req.body || {}).addedBy) }));
  } catch (err) {
    if (err.conflict)   return res.status(409).json(consultantPortalService.conflictBody(err));
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[Leads] Staff lead create failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// "Which client?" on Add lead / Edit basics (Source / Reference = Existing Client or Client Referral,
// 2026-11-04): search the OLD Consultations board's people. POST so typed names / phone digits never sit
// in a URL or an access log; the search text is never logged; never cached; behind the team key (/api).
// Answers names + the last 3 phone digits only — never a full phone or email.
app.post('/api/old-clients/search', express.json(), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const q = String((req.body && req.body.q) || '');
    const r = await require('./services/oldClientDirectory').search(q);
    if (!r.ok) return res.status(503).json(r);
    res.json(r);
  } catch (err) {
    console.error('[OldClients] search failed:', err.message);
    res.status(500).json({ ok: false, error: 'The client search failed — try again, or type the name.' });
  }
});

// Leads / Consultations / Retainers search by name, phone or email (step 3, Faran 2026-11-09). Same team
// key as /api/leads (/api). POST so a phone or email never sits in a URL or access log; the search text is
// never logged; never cached; rate-limited per IP. Answers ONLY lead ids — never a phone or email.
app.post('/api/leads/search', express.json({ limit: '2kb' }), require('./services/leadSearch').httpHandler());

// Leads "Export" (Faran 2026-11-11): the leads the page is SHOWING, as an Excel file with their email and
// phone. Same team key as /api/leads; POST (ids in the body), never cached, per-IP limit, 5000 leads at most
// (checked in the handler); the log line says how many rows and who — never a name, phone or email. Only rows
// of the Leads list can be exported.
app.post('/api/leads/export', require('./services/leadExport').httpHandler({ actorOf: (req) => staffActor(req).name }));

// Leads "at a glance" (switch LEADS_GLANCE, 2026-12-08): while it is on the answer carries `glance` beside the rows —
// numbers, Toronto days and source labels only (never a name, an id or an email), counted in the same 20-second cache
// fill as the rows. Off (the default): exactly { leads } as before.
// The Lead plan on the Leads list (Round 2 Part B, LEAD_QUALIFY=on): the answer also carries leadQualify:'on' (the rows
// then carry the plan fields). panel / off: not a byte more.
app.get('/api/leads', async (_req, res) => {
  try {
    const lq = require('./services/leadPlanGate').partB() ? { leadQualify: 'on' } : {};
    if (require('../config/features').leadsGlanceOn()) {
      const { rows, glance } = await consultantPortalService.getLeadsQueueAndGlance();
      return res.json({ leads: rows, glance: glance || null, ...lq });
    }
    const leads = await consultantPortalService.getLeadsQueue();
    res.json({ leads, ...lq });
  } catch (err) {
    console.error('[Leads] Queue failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Leads tab — one lead with the complete intake submission
app.get('/api/lead/:leadId', async (req, res) => {
  try {
    const detail = await consultantPortalService.getLeadDetail((req.params.leadId || '').trim());
    res.json(detail);
  } catch (err) {
    if (err.notFound) return res.status(404).json({ error: err.message });
    console.error('[Leads] Detail failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The lead page's "Attachments" (Faran 2026-11-27): the client's letters from the intake form + the files a
// staff member attached, listed and opened inside the app. READ-ONLY. Same team key as the lead page (/api) —
// no second sign-in; the Monday sign-in, when present, only names the staff member in the log line. A file is
// named by a key, never by its name (routes/leadFilesRoutes.js, services/leadFilesService.js).
app.get('/api/leads/:leadId/files', (req, res) => require('./routes/leadFilesRoutes').list(req, res, { staff: tryStaffAuth }));
app.get('/api/leads/:leadId/files/:key', (req, res) => require('./routes/leadFilesRoutes').file(req, res, { staff: tryStaffAuth }));

// Consultant portal — direct retainer client (walk-in/referral, no consultation):
// option lists for the form + creation. Creation is validated in the service
// (badRequest on missing name/email/case type/consultant).
app.get('/api/consultation/direct-client/options', async (_req, res) => {
  try {
    res.json(await consultantPortalService.getDirectClientOptions());
  } catch (err) {
    console.error('[Consultant] Direct client options failed:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — in-progress direct retainer clients (case-first; not yet Retained)
app.get('/api/direct-retainers', async (_req, res) => {
  try {
    res.json({ clients: await consultantPortalService.getDirectRetainerQueue() });
  } catch (err) {
    console.error('[Consultant] Direct queue failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/consultation/direct-client', express.json(), async (req, res) => {
  try {
    const result = await consultantPortalService.createDirectClient(req.body || {}, { actor: staffActor(req, '') });
    res.json(result);
  } catch (err) {
    if (err.conflict) return res.status(409).json(consultantPortalService.conflictBody(err));
    if (err.badRequest) return res.status(400).json({ error: err.message });
    console.error('[Consultant] Direct client create failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// "＋ Direct consultation" (step 2, 2026-11-09): a consultation booked OUTSIDE the app (Melanie
// books most in Square) added by hand — one Lead Board row, already Booked. The switch
// DIRECT_CONSULTATION (unset = off → 404) and the marker column (not made → 503) are checked
// in the service, which also says who may use it (a comma list = those Monday sign-ins only).
// Registered before /api/consultation/:leadId so "direct-consult" is never read as a lead id.
function directConsultError(res, err, what) {
  if (err.conflict) return res.status(409).json({ error: err.message, code: err.code || '', ...['matches', 'blacklist', 'liveBooking', 'clash', 'leadId', 'link'].reduce((o, k) => (err[k] !== undefined ? { ...o, [k]: err[k] } : o), {}) });
  if (err.badRequest) return res.status(400).json({ error: err.message });
  if (err.status === 404) return res.status(404).json({ error: 'Not found' });
  if (err.status === 401 || err.status === 503) return res.status(err.status).json({ error: err.message, ...(err.loginUrl ? { loginUrl: err.loginUrl } : {}) });
  console.error(`[DirectConsult] ${what} failed:`, err.stack || err.message);
  return res.status(500).json({ error: 'Internal server error' });
}
app.get('/api/consultation/direct-consult/options', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { res.json(await require('./services/directConsultService').getOptions({ actor: staffActor(req, '') })); }
  catch (err) { directConsultError(res, err, 'options'); }
});
app.post('/api/consultation/direct-consult', express.json(), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { res.json(await require('./services/directConsultService').createDirectConsult(req.body || {}, { actor: staffActor(req, '') })); }
  catch (err) { directConsultError(res, err, 'create'); }
});

// Staff attachments on a client (Faran 2026-11-04): a picture / screenshot / PDF of the
// client's details — Shafoli only, signed in with Monday (the shared key alone is never
// enough). One file per request; the page sends them one by one after the client exists.
// The gate runs BEFORE the upload slot and multer, so a refused upload is never buffered.
{
  const attachRules = require('../config/staffAttachments');
  const attachUpload = require('./utils/flatFormFields').flatFormFields(require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: attachRules.MAX_FILE_BYTES, files: 1 } }).single('file'));
  const upl = require('./utils/uploadLimits');
  app.post('/api/leads/:leadId/attachments', (req, res, next) => {
    if (!/^\d{5,20}$/.test(String(req.params.leadId || ''))) return res.status(400).json({ error: 'Which client? (bad lead id)' });
    const staff = tryStaffAuth(req);
    if (!staff || !staff.email) return res.status(401).json({ error: 'Sign in with Monday to attach files.', loginUrl: '/q/auth/monday' });
    if (!attachRules.canAttach(staff)) return res.status(403).json({ error: 'Attaching files is not switched on for your account.' });
    req.attachStaff = staff;
    next();
  }, upl.uploadSlot, (req, res, next) => attachUpload(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? `That file is too big — the limit is ${Math.round(attachRules.MAX_FILE_BYTES / 1048576)} MB.` : 'There was a problem with that upload — please try again.' });
  }), async (req, res) => {
    try {
      const r = await require('./services/leadAttachmentService').attach({ leadId: req.params.leadId, file: req.file, staff: req.attachStaff });
      res.json(r);
    } catch (err) {
      if (err.forbidden) return res.status(403).json({ error: err.message });
      if (err.badRequest) return res.status(400).json({ error: err.message });
      if (err.notFound) return res.status(404).json({ error: err.message });
      if (err.retry) return res.status(409).json({ error: err.message, retry: true });
      if (err.noFolder) return res.status(409).json({ error: err.message });
      console.error('[Attach] failed:', err.stack || err.message);
      res.status(502).json({ error: 'The file could not be saved just now — try again in a minute.' });
    }
  });
}

// "New application": the reusable profile of a client's previous case —
// identity + slow-circumstance candidates (staff-confirmed in the modal),
// family roster, and read-only prior facts. Volatile fields never appear.
app.get('/api/consultation/client-profile', async (req, res) => {
  try {
    const profile = await require('./services/clientProfileService').gatherReusableProfile({
      sourceCaseRef: (req.query.caseRef || '').trim(),
    });
    if (!profile) return res.status(404).json({ error: 'No case found with that reference.' });
    res.json(profile);
  } catch (err) {
    console.error('[Consultant] client-profile failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Warn-and-link: everything that already exists for this email/phone (client
// accounts, open cases, leads) — feeds the duplicate panel in the modal.
app.get('/api/consultation/client-matches', async (req, res) => {
  try {
    const email = (req.query.email || '').trim(), phone = (req.query.phone || '').trim();
    const [matches, blacklist] = await Promise.all([
      consultantPortalService.findClientMatches({ email, phone }),
      require('./services/blacklistService').check({ email, phone }),   // point 5: shown in the modal BEFORE the case opens
    ]);
    res.json({ ...matches, blacklist });
  } catch (err) {
    console.error('[Consultant] client-matches failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// The Consultations page's tabs (Gauri point 4): Consultations + Retainers, from
// the shared board snapshot — one read for both, a few minutes old at most.
app.get('/api/consultations-board', async (req, res) => {
  try {
    // ?retained=1: also the retained clients (the Retainers page's Retained tab, 2026-11-05) — never for the Consultations page
    res.json(await consultantPortalService.getConsultationsBoard({ fresh: String(req.query.fresh || '') === '1', withRetained: String(req.query.retained || '') === '1',
      // ?completed=1: also the completed consultations (the Consultations page's month groups, 2026-11-11)
      withCompleted: String(req.query.completed || '') === '1' }));
  } catch (err) {
    console.error('[Consultant] Board failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — booked-consultation queue
app.get('/api/consultations', async (_req, res) => {
  try {
    const consultations = await consultantPortalService.getConsultationQueue();
    res.json({ consultations });
  } catch (err) {
    console.error('[Consultant] Queue failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — one consultation, fully assembled
app.get('/api/consultation/:leadId', async (req, res) => {
  try {
    // the viewer: whether the record page offers "Change time" on a direct consultation (step 2)
    const detail = await consultantPortalService.getConsultationDetail((req.params.leadId || '').trim(), { actor: staffActor(req, '') });
    res.json(detail);
  } catch (err) {
    if (err.notFound) return res.status(404).json({ error: err.message });
    console.error('[Consultant] Detail failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — write actions (outcome / fee / signed / invite / resend).
// Writes the lead column so Monday's existing webhook automation fires once —
// the consultant never touches the Monday frontend.
app.post('/api/consultation/:leadId/action', express.json(), async (req, res) => {
  try {
    const { action, value, amend, confirm } = req.body || {};
    // Who did it: every /api call carries the shared admin key (requireApiKey), so the
    // person is not identifiable server-side — the page sends the name they typed
    // (the same "Your name" the Updates box uses). Self-reported, shown on the note.
    const rawName = (req.body || {}).staffName;
    const staffName = typeof rawName === 'string' ? rawName.trim().slice(0, 60) : '';
    const result = await consultantPortalService.applyAction({
      // confirm: Retain on a direct follow-up / existing-client consultation asks first (step 2)
      leadId: (req.params.leadId || '').trim(), action, value, amend: amend === true, confirm: confirm === true, staffName,
      actor: staffActor(req, staffName),
    });
    res.json(result);
  } catch (err) {
    if (err.needsConfirm) return res.status(409).json({ error: err.message, needsConfirm: true });
    if (err.conflict) return res.status(409).json({ error: err.message, code: err.code || '', ...(err.clash ? { clash: err.clash } : {}) });
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    if (err.sendFailed) return res.status(502).json({ error: err.message });   // an email that could not go out (the Webinar email): said plainly, never "Internal server error"
    if (err.status === 404 || err.status === 401 || err.status === 503) return res.status(err.status).json({ error: err.status === 404 ? 'Not found' : err.message, ...(err.loginUrl ? { loginUrl: err.loginUrl } : {}) });
    if (err.unconfirmed) return res.status(502).json({ error: err.message });   // the Lead plan: written, but Monday's answer did not show it — "reload", never retried
    console.error('[Consultant] Action failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — retainer plan (read): system suggestion merged with saved
// selections + the option lists, for the retainer panel to hydrate.
app.get('/api/consultation/:leadId/retainer-plan', async (req, res) => {
  try {
    const r = await consultantPortalService.getRetainerPlan((req.params.leadId || '').trim());
    res.json(r);
  } catch (err) {
    if (err.notFound) return res.status(404).json({ error: err.message });
    console.error('[Consultant] Retainer plan failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — retainer PDF preview (read-only, non-mutating): renders the
// assembled retainer from the consultant's current selections. One CloudConvert
// conversion per call. Returns binary PDF (NOT json).
app.post('/api/consultation/:leadId/retainer-preview', express.json(), async (req, res) => {
  try {
    const value = (req.body && req.body.value !== undefined) ? req.body.value : req.body;
    const { buffer, filename } = await consultantPortalService.previewRetainerPdf((req.params.leadId || '').trim(), value);
    res.type('application/pdf').set('Content-Disposition', `inline; filename="${filename}"`).send(buffer);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    console.error('[Consultant] Retainer preview failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — Initial Consultation agreement PDF preview (read-only).
app.post('/api/consultation/:leadId/consult-agreement-preview', async (req, res) => {
  try {
    const { buffer, filename } = await consultantPortalService.previewConsultAgreement((req.params.leadId || '').trim());
    res.type('application/pdf').set('Content-Disposition', `inline; filename="${filename}"`).send(buffer);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    console.error('[Consultant] Consult-agreement preview failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — the SIGNED consultation agreement PDF (client-signed, or
// fully signed once the RCIC countersigns — newest state wins).
app.post('/api/consultation/:leadId/consult-agreement-signed', async (req, res) => {
  try {
    const { buffer, filename } = await consultantPortalService.getSignedConsultAgreementPdf((req.params.leadId || '').trim());
    res.type('application/pdf').set('Content-Disposition', `inline; filename="${filename}"`).send(buffer);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    console.error('[Consultant] Signed consult-agreement fetch failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Consultant portal — the SIGNED retainer agreement PDF (same semantics).
app.post('/api/consultation/:leadId/retainer-agreement-signed', async (req, res) => {
  try {
    const { buffer, filename } = await consultantPortalService.getSignedRetainerAgreementPdf((req.params.leadId || '').trim());
    res.type('application/pdf').set('Content-Disposition', `inline; filename="${filename}"`).send(buffer);
  } catch (err) {
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound)   return res.status(404).json({ error: err.message });
    console.error('[Consultant] Signed retainer fetch failed:', err.stack || err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Body-parser failures (oversized/malformed JSON) must return an honest
// status + message, not the default bare 500 the questionnaire surfaced.
app.use((err, req, res, next) => {
  // Keep this ABOVE the global error handler: that one answers every error it is handed, so a handler
  // registered after it never runs (this one sat below it from 2026-08-21 and never took effect).
  // Only the body reader's own "too large" errors: any other error that merely carries a 413 (an outside
  // service refusing a file) is a real fault — it goes on to be logged and answered below.
  if (err && (err.type === 'entity.too.large' || err.type === 'parameters.too.many')) {
    // The log gets the page, never what opens it — the same rule, letter for letter, as the [Canonical] line
    // above: a private link carries its token in the path, a mangled link the client's access code.
    const shown = /^[/.\\]*share(\/|$)/i.test(req.path) ? '/share/…'
      : req.path.split(/[^\w\-./~]/)[0].replace(/(TDOT|LEAD)-[\w-]*/gi, '$1-…').replace(/[\w-]{20,}/g, '…');
    console.warn(`[Body] ${req.method} ${shown}: payload too large (${err.length || '?'} bytes)`);
    return res.status(413).json({ error: 'The form data is too large to save in one request — please contact your consultant.' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed request body.' });
  }
  return next(err);
});

// ─── Global error handler — catch unhandled route errors gracefully ──────────
app.use((err, _req, res, next) => {
  // A broken percent-escape in the address (…%E2%80, a lone %): Express could not decode a route's path piece
  // and its message repeats that piece — on a private no-sign-in link, the token. So it is neither logged nor
  // answered 500: it falls through to the ordinary 404, as the same address gets where no route reads a piece.
  if (err instanceof URIError && err.status === 400) return next();
  console.error('[Server] Unhandled error:', errorText(err));
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Catch unhandled promise rejections — prevent silent crashes ──────────────
// Only the error's own words are logged (utils/logSafe), never the error object: a failed request's error
// carries the request itself — the Monday key in its header, and in its body whatever was being written (a
// client's access code). The route error handler above follows the same rule.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Server] Unhandled promise rejection:', errorText(reason));
});
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', errorText(err));
  process.exit(1);
});

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  webhookManager.ensureWebhookRegistered().catch(err =>
    console.error('[Server] Webhook registration failed:', err.message)
  );
  startScheduler();
  require('./services/mondayCallMeter').start();   // MONDAY_CALL_METER=count: read the counts back; off: nothing
  require('./services/leadBulkJobs').boot().catch(() => {});   // bulk changes: reads its OneDrive files only (0 Monday calls); nothing when the folder is missing
  require('./services/payAtSend').logBootOnce();   // pay-with-agreement: the client texts are approved (2026-12-16), so this prints nothing in this version (the line is only for a version whose texts are not approved)
  try { require('./services/consultNotesIndex').start(); } catch (_) { /* the consultation-notes record: read back at the next notes read instead */ }   // which leads have consultation notes, and when (ids and times only; no switch)
});
// A client document may be 50 MB on a slow phone connection: allow the request
// 15 minutes to arrive (Node's default is 5). The 60-second limit on receiving
// the HEADERS — the guard against idle connections — is left as it is.
server.requestTimeout = require('./utils/uploadLimits').UPLOAD_REQUEST_TIMEOUT_MS;
