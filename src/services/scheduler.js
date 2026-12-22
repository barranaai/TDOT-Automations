const nodeCron                  = require('node-cron');
// Every scheduled job runs as a BACKGROUND job: its lead writes mark the Lead Board copy stale
// instead of making the next page load wait for a ~27 s board read (decision 7, 2026-11-09).
const { runInBackground }       = require('./leadSnapshot');
const cron = { schedule: (expr, fn, opts) => nodeCron.schedule(expr, (...a) => runInBackground(() => fn(...a)), opts) };
// The Monday call meter (MONDAY_CALL_METER, plan v2 step 1): while it counts, each job runs under its own label
// ("job <service.method> @<cron>", "boot <service.method>" — worked out from the job itself, so no call site
// below changes). Off: the job is called straight through, nothing else happens. The line above is left as it is.
const callMeter = require('./mondayCallMeter');
const scheduleJob = cron.schedule;
// The System page's "last run" record (2026-12-22): in memory only, it watches each scheduled job's start, end and
// result and hands the job's own return value straight back (node-cron already awaits and catches it). The name is
// the meter's own job name, worked out once from the job itself. Start-up warm-ups (bootDelay) are not recorded.
const jobRuns = require('./jobRuns');
cron.schedule = (expr, fn, opts) => scheduleJob(expr, jobRuns.track(callMeter.jobFn(fn, expr), () => callMeter.jobLabel(fn, expr).replace(/^job /, '')), opts);
const bootDelay = (fn, ms) => setTimeout(() => runInBackground(callMeter.jobFn(fn)), ms);
const caseReadinessService      = require('./caseReadinessService');
const slaRiskEngine             = require('./slaRiskEngine');
const expiryRiskEngine          = require('./expiryRiskEngine');
const caseHealthEngine          = require('./caseHealthEngine');
const escalationRoutingService  = require('./escalationRoutingService');

const ENGINE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes max per engine

/**
 * Run a job with a timeout — prevents a stalled engine from blocking the entire sequence.
 *
 * @param {string}   label    - Engine name for logging
 * @param {Function} fn       - Async function to execute
 * @param {number}   timeout  - Max duration in ms (default 5 min)
 */
function withTimeout(label, fn, timeout = ENGINE_TIMEOUT_MS) {
  return Promise.race([
    fn(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${timeout / 1000}s`)), timeout)
    ),
  ]);
}

/**
 * Schedules all recurring background jobs.
 * Called once from server.js on startup.
 *
 * Daily sequence at 07:00:
 *   1. Case Readiness Engine — Q+Doc readiness, writes to master,
 *                              triggers stage gates (Internal Review / Submission Prep)
 *   2. SLA & Risk Engine     — Risk Band, Days Elapsed, Expiry Flag.
 *                              Forces Risk Band to Orange/Red when expiry is close.
 *   3. Expiry Risk Engine    — detects new/escalating expiry flags,
 *                              sets Escalation Required, emails supervisor
 *   4. Case Health Engine    — synthesises all signals into Case Health Status,
 *                              Client Delay Level, Client Responsiveness Score,
 *                              and Client-Blocked Status
 *   5. Escalation Routing    — matches each case to Escalation Routing Matrix rules,
 *                              notifies supervisors/directors, applies stage/SLA actions
 *   (6. Chasing Loop — RETIRED 2026-11; the document reminders below replace it)
 */
let _running = false;

/** The 15-minute automatic-cancel job. Switched off: returns at once, and the sweep's file is not even loaded. */
function consultAutoCancelJob() {
  if (!require('../../config/features').consultAutoCancelActive()) return undefined;
  return require('./consultAutoCancelService').runOnce().catch((err) =>
    console.error('[Scheduler] Consultation auto-cancel failed:', err.message));
}

/**
 * The hourly refund check of cancelled consultations that were paid on the booking page (Faran 2026-12-15): it asks
 * Square, read only, whether the payment was refunded. Same switch as the automatic cancel. Switched off: returns at
 * once, and the check's file is not even loaded — Square is never asked.
 */
function consultRefundJob() {
  if (!require('../../config/features').consultAutoCancelActive()) return undefined;
  return require('./consultRefundService').runOnce().catch((err) =>
    console.error('[Scheduler] Consultation refund check failed:', err.message));
}

function startScheduler() {
  cron.schedule('0 7 * * *', async () => {
    if (_running) {
      console.warn('[Scheduler] Previous daily run still in progress — skipping this cycle');
      return;
    }
    _running = true;
    console.log('[Scheduler] ── Daily jobs starting ──');
    const start = Date.now();

    // Step 1 — Case Readiness Engine (must run first, feeds SLA engine)
    try {
      await withTimeout('Case Readiness Engine', () => caseReadinessService.runDailyReadinessCheck());
    } catch (err) {
      console.error('[Scheduler] Case Readiness Engine failed:', err.message);
    }

    // Step 2 — SLA & Risk Engine (sets risk band, factors in expiry)
    try {
      await withTimeout('SLA & Risk Engine', () => slaRiskEngine.runDailyCheck());
    } catch (err) {
      console.error('[Scheduler] SLA & Risk Engine failed:', err.message);
    }

    // Step 3 — Expiry Risk Engine (escalation + notifications for new expiry flags)
    try {
      await withTimeout('Expiry Risk Engine', () => expiryRiskEngine.runExpiryCheck());
    } catch (err) {
      console.error('[Scheduler] Expiry Risk Engine failed:', err.message);
    }

    // Step 4 — Case Health Engine (full health synthesis across all signals)
    try {
      await withTimeout('Case Health Engine', () => caseHealthEngine.runHealthCheck());
    } catch (err) {
      console.error('[Scheduler] Case Health Engine failed:', err.message);
    }

    // Step 5 — Escalation Routing Engine (applies matrix rules to Orange/Red cases)
    try {
      await withTimeout('Escalation Routing Engine', () => escalationRoutingService.runEscalationRouting());
    } catch (err) {
      console.error('[Scheduler] Escalation Routing Engine failed:', err.message);
    }

    // (Step 6, the client chasing loop, was retired 2026-11 — replaced by the
    // document reminders below. It never sent an email: see chasingLoopService.)

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`[Scheduler] ── Daily jobs complete (${elapsed}s) ──`);
    _running = false;
  });

  console.log('[Scheduler] Jobs registered — Readiness → SLA → Expiry → Health → Escalation at 07:00 (the chasing loop is retired)');

  // ── Phase 2 — release expired consultation slot holds every 5 minutes ──
  cron.schedule('*/5 * * * *', async () => {
    try {
      await require('./bookingService').releaseExpiredSlots();
    } catch (err) {
      console.error('[Scheduler] Phase 2 slot expiration failed:', err.message);
    }
  });
  console.log('[Scheduler] Phase 2 job registered — slot expiration every 5 min');

  // ── Phase 2 — consultation reminders ──
  cron.schedule('0 * * * *', () =>            // 24h reminder — hourly, catches 23-25h out
    require('./consultationService').send24hReminders().catch((err) =>
      console.error('[Scheduler] Phase 2 24h reminder failed:', err.message)));
  cron.schedule('*/15 * * * *', () =>         // 1h reminder — every 15 min
    require('./consultationService').send1hReminders().catch((err) =>
      console.error('[Scheduler] Phase 2 1h reminder failed:', err.message)));
  cron.schedule('0 */2 * * *', () =>          // pre-consult chase — every 2h
    require('./consultationService').sendPreConsultReminders().catch((err) =>
      console.error('[Scheduler] Phase 2 pre-consult chase failed:', err.message)));
  console.log('[Scheduler] Phase 2 jobs registered — 24h / 1h / pre-consult reminders');

  // ── Phase 2 — payment reconciler: safety net under the Square webhook ──
  // Recovers COMPLETED payments the webhook missed (signature misconfig,
  // outage, lost delivery). Idempotent — harmless alongside healthy webhooks.
  cron.schedule('*/5 * * * *', () =>
    require('./paymentReconciler').reconcilePayments().catch((err) =>
      console.error('[Scheduler] Phase 2 payment reconciler failed:', err.message)));
  console.log('[Scheduler] Phase 2 job registered — payment reconciler every 5 min');

  // ── Retainer status sync: keep Client Master "Payment Status" and the lead's
  // retainer dates telling the same story. The payment reconciler above recovers
  // payments Square never delivered; this one recovers the board writes that
  // failed AFTER the payment was recorded — the case that says "Signed (Unpaid)"
  // while the lead says paid, and never onboards because no retry path exists.
  // Non-destructive: it upgrades toward Paid and back-stamps leads, never the
  // reverse. Offset from :00 so it doesn't collide with the 5-minute reconciler.
  cron.schedule('7,22,37,52 * * * *', () =>
    require('./retainerStatusReconciler').sweepRetainerStatus().catch((err) =>
      console.error('[Scheduler] Retainer status sync failed:', err.message)));
  // Consultation package safety net (point 08): finishes a send a restart cut
  // short and releases a hold whose address was typed straight into Monday.
  // No-op while CONSULT_PACKAGE_AUTO_SEND is off. Offset from the others.
  cron.schedule('9,24,39,54 * * * *', () =>
    require('./consultationService').sweepConsultPackages().catch((err) =>
      console.error('[Scheduler] Consultation package sweep failed:', err.message)));
  // The board-wide "parked without payment" scan is a REPORT, not a repair, and
  // it costs a full pass of the case board — hourly is plenty, and it keeps the
  // 15-minute repair job cheap.
  cron.schedule('12 * * * *', () =>
    require('./retainerStatusReconciler').findStalledCases()
      .then((rows) => { if (rows.length) console.warn(`[StatusSync] ${rows.length} case(s) are in document collection without Payment Status "Paid" — ` +
        'no document reminders are going out for them: ' + rows.map((r) => r.caseRef || r.cmId).join(', ')); })
      .catch((err) => console.error('[Scheduler] Stalled-case scan failed:', err.message)));
  console.log('[Scheduler] Jobs registered — retainer/payment status sync every 15 min, stalled-case report hourly');
  // The staff Client Portal link column comes back when a row loses it (moved to
  // another board and back, or cleared by hand) — never a new access code.
  cron.schedule('27 * * * *', () =>
    require('./portalLinkHealService').healMissingPortalLinks()
      .catch((err) => console.error('[Scheduler] Client Portal link heal failed:', err.message)));
  console.log('[Scheduler] Job registered — Client Portal link self-heal hourly');
  // The shared Lead Board snapshot behind the Leads / Consultations / Retainers
  // tabs, the KPIs and the booking page's taken-times check: warm at boot, then
  // refreshed every 3 minutes so a page view never pays for the board read.
  const leadSnapshot = require('./leadSnapshot');
  bootDelay(() => leadSnapshot.warm(), 5000);
  cron.schedule('*/3 * * * *', () => leadSnapshot.warm());   // re-reads only while the lists are looked at (or the copy nears HARD_MAX)
  console.log('[Scheduler] Lead Board snapshot — warmed at boot, refreshed every 3 min while in use');
  // The "Which client?" search on Add lead (Source / Reference = Existing Client / Client Referral,
  // 2026-11-04): a read-only copy of the OLD Consultations board, warmed at boot, refreshed hourly.
  const oldClientDirectory = require('./oldClientDirectory');
  bootDelay(() => oldClientDirectory.warm(), 20000);
  cron.schedule('13 * * * *', () => oldClientDirectory.warm());
  console.log('[Scheduler] Old Consultations client list — warmed at boot, refreshed hourly');

  // ── Case-type canon guard: the Client Master board's Primary Case Type list
  // is the approved standard. Daily, sync followers (Lead Board dropdown) and
  // alert staff about anything needing a human (e.g. a new type with no
  // case-reference abbreviation). Runs at 06:45, before the daily engine.
  cron.schedule('45 6 * * *', () =>
    require('./caseTypeRegistryService').dailyDriftCheck().catch((err) =>
      console.error('[Scheduler] Case-type drift check failed:', err.message)));
  console.log('[Scheduler] Job registered — case-type canon drift check daily 06:45');

  // ── Consultation prices from Square (Faran 2026-11-05): read at boot and every
  // 15 minutes; every page that quotes or charges also refreshes a stale reading
  // itself (bounded). A failed read keeps the last reading / the app's own list.
  const consultPrices = require('./consultPriceService');
  consultPrices.refresh({ reason: 'boot' }).catch(() => {});
  cron.schedule('*/15 * * * *', () => consultPrices.refresh({ reason: 'scheduled', force: true }).catch(() => {}));
  console.log('[Scheduler] Job registered — consultation prices from Square at boot, then every 15 min');

  // ── Post-consultation (provider-agnostic; replaces Zoom-webhook reliance for Teams) ──
  cron.schedule('*/15 * * * *', () =>      // "set the Outcome" nudge once the slot has passed
    require('./postConsultService').sendPostConsultNudges().catch((err) =>
      console.error('[Scheduler] Post-consult nudge failed:', err.message)));
  cron.schedule('3,18,33,48 * * * *', () => // Not Wanted list backstop (point 5): every Not Wanted lead has an entry
    require('./blacklistService').sweep().catch((err) =>
      console.error('[Scheduler] Not Wanted list sweep failed:', err.message)));
  cron.schedule('*/30 * * * *', () =>      // Teams recording discovery in the recorder's OneDrive
    require('./postConsultService').findTeamsRecordings().catch((err) =>
      console.error('[Scheduler] Teams recording discovery failed:', err.message)));
  cron.schedule('10,40 * * * *', () =>     // Teams transcript fetch (Graph onlineMeetings/transcripts)
    require('./teamsTranscriptService').findTeamsTranscripts().catch((err) =>
      console.error('[Scheduler] Teams transcript fetch failed:', err.message)));
  console.log('[Scheduler] Post-consult jobs registered — nudge (15 min) + Teams recordings (30 min) + transcripts (30 min)');

  // ── Email → lead (Faran 2026-10-27): new email to the office inbox becomes a
  // lead, or a note on the person's case / lead. Every 5 minutes, off the
  // minutes the payment reconciler uses. Does nothing until Microsoft allows the
  // app to read the mailbox (docs/email-leads-setup.md); EMAIL_LEADS=off stops it.
  cron.schedule('2-59/5 * * * *', () =>
    require('./emailLeadsService').runOnce().catch((err) =>
      console.error('[Scheduler] Email → lead run failed:', err.message)));
  console.log('[Scheduler] Job registered — email → lead every 5 min');

  // ── Booking-invite reminders (Faran 2026-10-28): a lead invited to book who
  // has not booked gets a reminder 48 hours and 5 days after the first invite (and a 3rd at 7 days for rounds on/after
  // BOOKING_REMINDER_3_FROM while BOOKING_REMINDER_3 is on — bookingRemindersService).
  // Hourly, at :19 (no other job runs at :19). BOOKING_REMINDERS=off stops it.
  cron.schedule('19 * * * *', () =>
    require('./bookingRemindersService').runOnce().catch((err) =>
      console.error('[Scheduler] Booking reminders failed:', err.message)));
  console.log('[Scheduler] Job registered — booking-invite reminders hourly (:19)');

  // ── Automatic cancel of consultations that are not ready (Faran 2026-12-14): one warning email about 48 hours
  // before, the cancel 24 hours before. Every 15 minutes at :08 :23 :38 :53 (no other job runs then).
  // CONSULT_AUTO_CANCEL unset / off: the job returns at once — nothing is loaded, nothing is read.
  cron.schedule('8,23,38,53 * * * *', consultAutoCancelJob);
  console.log('[Scheduler] Job registered — consultation auto-cancel every 15 min (:08) — CONSULT_AUTO_CANCEL off = nothing');

  // ── Was a cancelled consultation's payment refunded in Square? (Faran 2026-12-15) Looked at hourly at :16 (no other
  // job runs then); one record is asked at most every 6 hours, later once a day, then once a week. Read only at Square.
  // CONSULT_AUTO_CANCEL unset / off: the job returns at once — nothing is loaded, nothing is read, Square is not asked.
  cron.schedule('16 * * * *', consultRefundJob);

  // ── Otter recordings (Faran 2026-11-14): the Zap's files in "Otter Recordings" file themselves on the
  // consultation they belong to; the ones that cannot be placed wait on the Consultations page. Every 10
  // minutes (:01, :11, …) — and ONLY when OTTER_READER=on (unset/off: nothing; report: the admin preview only).
  // A run still going when the next tick comes answers "already running" (the service's own lock).
  cron.schedule('1-59/10 * * * *', () =>
    require('./otterReaderService').tick().catch(() =>
      console.error('[Scheduler] Otter recordings run failed')));
  console.log('[Scheduler] Job registered — Otter recordings every 10 min (only when OTTER_READER=on)');

  // ── The consultation copy on Client Master (team meeting point 8, 2026-11-05): cases opened since then carry a
  // copy of their consultation; hourly at :46 (no other job runs at :46) it is brought up to date from the lead —
  // a recording or a fee recorded later. Only rows that already carry a copy. CONSULT_COPY=off stops it.
  cron.schedule('46 * * * *', () =>
    require('./consultCopyService').sweep().catch((err) =>
      console.error('[Scheduler] Consultation copy refresh failed:', err.message)));
  console.log('[Scheduler] Job registered — Client Master consultation copy refresh hourly (:46)');

  // ── Client IDs (2026-11-25): the hourly check at :43 (no other job runs at :43). CLIENT_IDS=off (the
  // default): nothing is read. report: it works out and logs what it would fix. on: it gives missing IDs
  // (only to records made since CLIENT_IDS_HEAL_SINCE), fixes the Client Master / Lead Board copies, and
  // lists for staff what a person must decide (the same person twice, an ID typed wrong). Never joins or renumbers.
  cron.schedule('43 * * * *', () =>
    withTimeout('Client ID check', () => require('./clientIdHealer').tick())
      .catch((err) => console.error('[Scheduler] Client ID check failed:', err.message)));
  console.log('[Scheduler] Job registered — Client ID check hourly (:43, only when CLIENT_IDS is report or on)');

  // ── The Leads list's "Current status" (Faran 2026-10-28): a copy of the Lead
  // Board's recent notes (invite, reminders, remarks). Read back 45 days at boot,
  // then the new notes every 10 minutes (a full re-read every 6 hours). Read-only.
  const leadStatus = require('./leadStatusService');
  bootDelay(() => leadStatus.refresh(), 30 * 1000);
  cron.schedule('4-59/10 * * * *', () => leadStatus.refresh());
  console.log('[Scheduler] Lead status notes copy — at boot, then every 10 min');

  // ── Lead history recorder (Round 3 step 3, 2026-12-05): once an hour, at :29 (an odd minute no other job
  // uses; the notes copy was read at :24), it writes down what it newly sees on the two copies the app already
  // holds — lead ids and times only, one file in OneDrive. No Monday read, no Monday write. LEAD_HISTORY=record
  // switches it on; unset / off (the default): the tick returns at once — nothing is read, nothing is written.
  cron.schedule('29 * * * *', () => {
    const lh = require('./leadHistoryService');
    if (lh.mode() !== 'record') return;
    lh.tick().catch(() => console.error('[Scheduler] Lead history check failed'));
  });
  // Said at boot only while the switch is on: with it off the boot log is what it was. (The idle timer above stays —
  // the switch is read at each tick, so turning it on needs no code change.)
  if (require('./leadHistoryService').mode() === 'record') console.log('[Scheduler] Job registered — lead history recorder hourly (:29)');

  // ── "Needs attention" on the Summary page: fresh before the team starts,
  // 07:00 TORONTO (the server's clock is UTC). An hourly tick that acts only in
  // Toronto's 7 o'clock hour — node-cron 4's own timezone option skips the run
  // on the days the clocks change. Read-only on the boards.
  cron.schedule('0 * * * *', () => {
    const na = require('./needsAttentionService');
    if (!na.isTorontoHour(7)) return;
    na.refresh({ reason: 'daily 07:00' }).catch((err) =>
      console.error('[Scheduler] Needs-attention check failed:', err.message));
  });
  console.log('[Scheduler] Job registered — needs-attention list daily 07:00 Toronto');

  // ── Bulk changes' records (new Leads page step 3, design v4 §9): run files are moved to the OneDrive recycle bin 30
  // days after their run ended, at ~3 a.m. TORONTO (the same hourly tick + Toronto-hour check). Runs whatever
  // LEADS_NEW_LOOK says (owner 12-19). OneDrive only: 0 Monday calls, never an email. No folder = nothing to do.
  cron.schedule('0 * * * *', () => {
    const bulk = require('./leadBulkJobs');
    bulk.cleanup().catch(() => console.error('[Scheduler] Bulk records clean-up failed'));
  });

  // ── Document reminders (team meeting 2026-11-05, block 2): the automatic
  // "these documents are still missing" email, once a day at DOC_REMINDERS_HOUR
  // Toronto (default 9) — the same hourly tick + Toronto-hour check as the
  // needs-attention list (never node-cron's timezone option). OFF unless
  // DOC_REMINDERS_AUTO=1, and OFF means no read at all. A missed hour is
  // skipped, never sent late; the service's own guard refuses an overlapping run.
  cron.schedule('0 * * * *', () => {
    const dr = require('./docReminderService');
    if (!dr.isAutoEnabled()) return;
    if (!dr.isTorontoHour(dr.autoHour())) return;
    withTimeout('Document reminders', () => dr.runDocReminders({ reason: 'daily tick' }))
      .catch((err) => console.error('[Scheduler] Document reminders failed:', err.message));
  });
  console.log('[Scheduler] Job registered — document reminders daily at DOC_REMINDERS_HOUR Toronto (switch DOC_REMINDERS_AUTO)');

  // ── Weekly report email (Round 3 step 8, 2026-12-07): one email about the week just ended, on Monday from
  // 08:00 Toronto. The same hourly tick as the two jobs above; the service's own Toronto weekday-and-hour test
  // decides (Monday 08:00–16:59 — never node-cron's timezone option), and outside those hours it reads nothing.
  // At most one send a week (its send-once file in OneDrive). REPORT_EMAIL=preview|on switches it on; unset /
  // off (the default): the tick returns at once — nothing is read, nothing is written, nothing is sent.
  cron.schedule('0 * * * *', () => {
    const re = require('./reportEmailService');
    if (re.mode() === 'off') return;
    re.tick().catch(() => console.error('[Scheduler] Weekly report email check failed'));
  });
  // Said at boot only while the switch is on: with it off the boot log is what it was.
  if (require('./reportEmailService').mode() !== 'off') console.log('[Scheduler] Job registered — weekly report email, Monday from 08:00 Toronto (hourly check)');
}

module.exports = { startScheduler, _consultAutoCancelJob: consultAutoCancelJob, _consultRefundJob: consultRefundJob };
