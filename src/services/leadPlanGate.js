'use strict';

/**
 * Is the Lead plan live? (Round 2, 2026-12-08.)
 *
 * The switches are in config/features (LEAD_QUALIFY, LEAD_CLOSE). They count only
 * once the Lead Board has its "Lead plan" column — its id in
 * src/data/newLeadsBoard.json (key leadPlan). While that id is empty everything
 * is inert, whatever the switches say: the pages, the answers and the actions are
 * exactly as before.
 *
 *   partA() — LEAD_QUALIFY=panel or on: the Lead plan box on the lead page.
 *   partB() — LEAD_QUALIFY=on: the plan on the Leads list too. Pass it to
 *             leadPlanRules.duty / lane as listOn (answer A1 = B, 2026-12-10: a lead
 *             saved as Urgent with no readiness is Urgent + unclear, list and lead page).
 *   closeOn() — LEAD_CLOSE (only with LEAD_QUALIFY=on): closing a lead. Pass it to
 *               leadPlanRules.isClosed / isOpen / duty — the rules never read a switch.
 *
 * Read on every call (never cached), like the switches themselves.
 */

const features = require('../../config/features');

/** The column gate: true once newLeadsBoard.json carries the Lead plan column id. */
function leadPlanLive() {
  return !!String(require('../data/newLeadsBoard.json').columns.leadPlan || '').trim();
}

/** Part A: the Lead plan box on the lead page. */
function partA() { return leadPlanLive() && features.leadQualifyMode() !== 'off'; }

/** Part B: the Lead plan on the Leads list. */
function partB() { return leadPlanLive() && features.leadQualifyMode() === 'on'; }

/**
 * Is closing built in this deploy? Yes since Round 2 Part B step 8: Close lead, Reopen, the closed state, the Closed
 * sheet and the side effects are all in. Closing is still OFF until LEAD_QUALIFY=on AND LEAD_CLOSE=on (closeOn); with
 * LEAD_QUALIFY=panel every page, answer, email and report is as before. closureKept() (the reminder stop) needs only
 * the column — and no lead has a closure on record until closing has been switched on.
 */
const CLOSE_BUILT = true;

/** Closing a lead (B-close): built, LEAD_QUALIFY=on, LEAD_CLOSE on, and the column made. */
function closeOn() { return CLOSE_BUILT && leadPlanLive() && features.leadCloseEnabled(); }

/**
 * Do closures on record keep the booking reminders stopped (PB-Q3 = A, Faran 2026-12-09)? Closing built and the column
 * made — whatever LEAD_QUALIFY / LEAD_CLOSE say — so a closed lead's reminders stay stopped after closing is switched
 * off, until it is reopened or a save leaves Close. Read only by the reminder stop (bookingRemindersService).
 */
function closureKept() { return CLOSE_BUILT && leadPlanLive(); }

/** The old never-invited leads in their own closed group on the Leads list (LEADS_OLDER_GROUP, 2026-12-14): the switch on
 *  AND Part B (LEAD_QUALIFY=on, the column made). Screen only — nothing is ever written for it. */
function olderGroupOn() { return partB() && features.leadsOlderGroupOn(); }

module.exports = { leadPlanLive, partA, partB, closeOn, closureKept, olderGroupOn, CLOSE_BUILT };
