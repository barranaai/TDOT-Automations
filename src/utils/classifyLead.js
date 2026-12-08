'use strict';

/**
 * Where a Lead Board row belongs (Gauri point 4, 2026-10-15): ONE rule for every
 * tab, so a row lands on exactly one of Leads / Consultations / Retainers — or
 * on none ('gone': retained, so a case on the Cases page). PURE.
 *   retainer     — a direct-retainer client, or a retainer sent/signed/paid, or
 *                  the consultant's outcome is Retain (the retainer team's turn)
 *   consultation — booked, still at the consultation stage
 *   lead         — everything before a booking (Not Yet / Slot Held / Abandoned)
 *
 * Moved here unchanged from consultantPortalService (Round 2, 2026-12-08) so the
 * pure Lead plan rules (services/leadPlanRules) can ask the same rule without
 * loading the portal service. consultantPortalService.classifyLead is this
 * very function.
 */

const { isDirectClient } = require('./directClient');

function classifyLead(l) {
  const s = (v) => String(v == null ? '' : v).trim();
  if (s(l.conversionStatus) === 'Retained') return 'gone';
  if (isDirectClient(l) || s(l.retainerSent) || s(l.retainerSigned) || s(l.retainerPaid) || s(l.outcome) === 'Retain') return 'retainer';
  if (s(l.bookingStatus) === 'Booked') return 'consultation';
  return 'lead';
}

module.exports = { classifyLead };
