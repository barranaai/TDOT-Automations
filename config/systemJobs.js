'use strict';

/**
 * The scheduled jobs in plain words, for the System page (step 1, owner 2026-12-22). Read only.
 *
 * KEY = the Monday call meter's own job name for the job as services/scheduler.js schedules it
 * ("<service.method> @<cron>", the meter's jobLabel without "job "). test/systemPage.test.js schedules every job
 * offline and fails when a job has no line here (or a line here has no job) — so a new job cannot be missed.
 *
 *   name   what the job does, in plain words
 *   when   how often, in Toronto words where the job itself checks the Toronto hour (the server clock is UTC)
 *   sw     the switch that decides whether it does anything ('' = always runs)
 */

const JOBS = Object.freeze([
  { key: 'caseReadinessService.runDailyReadinessCheck +4 @0 7 * * *', name: 'Daily case checks: readiness, deadlines and risk, expiry, case health, escalations', when: 'Daily at 07:00 server time (UTC)', sw: '' },
  { key: 'bookingService.releaseExpiredSlots @*/5 * * * *', name: 'Frees consultation times held on the booking page but not paid', when: 'Every 5 minutes', sw: '' },
  { key: 'consultationService.send24hReminders @0 * * * *', name: 'Consultation reminder email, about 24 hours before', when: 'Hourly', sw: '' },
  { key: 'consultationService.send1hReminders @*/15 * * * *', name: 'Consultation reminder email, about 1 hour before', when: 'Every 15 minutes', sw: '' },
  { key: 'consultationService.sendPreConsultReminders @0 */2 * * *', name: 'Reminder to fill in the pre-consultation form', when: 'Every 2 hours', sw: '' },
  { key: 'paymentReconciler.reconcilePayments @*/5 * * * *', name: 'Finds Square payments the app missed and records them', when: 'Every 5 minutes', sw: '' },
  { key: 'retainerStatusReconciler.sweepRetainerStatus @7,22,37,52 * * * *', name: 'Keeps Payment Status on Client Master in step with the lead', when: 'Every 15 minutes', sw: '' },
  { key: 'consultationService.sweepConsultPackages @9,24,39,54 * * * *', name: 'Finishes consultation packages a restart cut short', when: 'Every 15 minutes', sw: 'CONSULT_PACKAGE_AUTO_SEND' },
  { key: 'retainerStatusReconciler.findStalledCases @12 * * * *', name: 'Lists cases collecting documents without Payment Status "Paid" (log only)', when: 'Hourly', sw: '' },
  { key: 'portalLinkHealService.healMissingPortalLinks @27 * * * *', name: 'Puts back a missing Client Portal link on a case', when: 'Hourly', sw: 'PORTAL_LINK_HEAL' },
  { key: 'leadSnapshot.warm @*/3 * * * *', name: "Refreshes the app's copy of the Lead Board (only while the lists are in use)", when: 'Every 3 minutes', sw: '' },
  { key: 'oldClientDirectory.warm @13 * * * *', name: 'Refreshes the "Which client?" list from the old Consultations board', when: 'Hourly', sw: '' },
  { key: 'caseTypeRegistryService.dailyDriftCheck @45 6 * * *', name: 'Checks the case type lists still match Client Master', when: 'Daily at 06:45 server time (UTC)', sw: '' },
  { key: 'consultPrices.refresh @*/15 * * * *', name: 'Reads the consultation prices from Square', when: 'Every 15 minutes', sw: 'CONSULT_PRICES_FROM_SQUARE' },
  { key: 'postConsultService.sendPostConsultNudges @*/15 * * * *', name: 'Reminds the consultant to set the Outcome after a consultation', when: 'Every 15 minutes', sw: '' },
  { key: 'blacklistService.sweep @3,18,33,48 * * * *', name: 'Makes sure every Not Wanted lead is on the Not Wanted list', when: 'Every 15 minutes', sw: '' },
  { key: 'postConsultService.findTeamsRecordings @*/30 * * * *', name: 'Finds Teams consultation recordings in OneDrive', when: 'Every 30 minutes', sw: '' },
  { key: 'teamsTranscriptService.findTeamsTranscripts @10,40 * * * *', name: 'Fetches Teams consultation transcripts', when: 'Every 30 minutes', sw: '' },
  { key: 'emailLeadsService.runOnce @2-59/5 * * * *', name: 'Reads new email to info@ and turns it into a lead or a note', when: 'Every 5 minutes', sw: 'EMAIL_LEADS' },
  { key: 'bookingRemindersService.runOnce @19 * * * *', name: 'Booking-invite reminders to leads who have not booked', when: 'Hourly', sw: 'BOOKING_REMINDERS' },
  { key: 'consultAutoCancelService.runOnce @8,23,38,53 * * * *', name: 'Automatic cancel of consultations that are not ready', when: 'Every 15 minutes', sw: 'CONSULT_AUTO_CANCEL' },
  { key: 'consultRefundService.runOnce @16 * * * *', name: 'Asks Square whether a cancelled consultation was refunded', when: 'Hourly', sw: 'CONSULT_AUTO_CANCEL' },
  { key: 'otterReaderService.tick @1-59/10 * * * *', name: 'Files Otter recordings on their consultation', when: 'Every 10 minutes', sw: 'OTTER_READER' },
  { key: 'consultCopyService.sweep @46 * * * *', name: 'Updates the consultation copy on Client Master', when: 'Hourly', sw: 'CONSULT_COPY' },
  { key: 'clientIdHealer.tick @43 * * * *', name: 'Client ID check', when: 'Hourly', sw: 'CLIENT_IDS' },
  { key: 'leadStatus.refresh @4-59/10 * * * *', name: 'Refreshes the copy of recent lead notes ("Current status")', when: 'Every 10 minutes', sw: '' },
  { key: 'leadHistoryService @29 * * * *', name: 'Lead history recorder', when: 'Hourly', sw: 'LEAD_HISTORY' },
  { key: 'needsAttentionService @0 * * * *', name: 'The Needs attention list on the Summary page', when: 'Daily at 07:00 Toronto (checked hourly)', sw: '' },
  { key: 'leadBulkJobs @0 * * * *', name: 'Clears bulk-change records older than 30 days', when: 'Hourly', sw: '' },
  { key: 'docReminderService @0 * * * *', name: 'Missing-documents reminder emails', when: 'Daily at DOC_REMINDERS_HOUR Toronto (checked hourly)', sw: 'DOC_REMINDERS_AUTO' },
  { key: 'reportEmailService @0 * * * *', name: 'Weekly report email', when: 'Monday from 08:00 Toronto (checked hourly)', sw: 'REPORT_EMAIL' },
]);

module.exports = { JOBS };
