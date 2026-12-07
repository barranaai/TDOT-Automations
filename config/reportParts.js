'use strict';

/**
 * The REPORTS switch (round 3) — ONE setting that names the report parts that are on:
 *
 *   REPORTS = periods,outcomes   (a comma list; spaces and capitals do not matter)
 *
 * Unset or empty = every part off. A word that is not a part built in the code is
 * ignored, so a typing mistake can never turn something on. Read on every call (not
 * at load), so a Render env change and the tests take effect without a restart.
 *
 * Parts built so far:
 *   periods — Summary → Reporting: "This week" / "Last week" in the Period box and
 *             /api/kpis?from=&to= (round 3 step 1). Off = the page and the answers
 *             are today's, to the letter.
 *   outcomes — Summary → Reporting: the sub-heading "Consultation analytics" and, under the
 *             cards, the "Consultation outcomes" bar with "signed so far" (round 3 step 2);
 *             /api/kpis then carries an "outcomes" block. Works with "periods" on or off.
 *             Off = the page and the answers are today's, to the letter.
 *   breakdowns — Summary → Reporting: small lists under the cards (round 3 step 5) — booked consultations
 *             by case type and by how they were booked, the "Retainer sent" line and the website-form
 *             lead deadlines; /api/kpis then carries a "breakdowns" block. ONLY with this part on, the
 *             "New / existing" card also counts a "Previous client…" as existing, with a dated note on
 *             the card. Works with any mix of the other parts. Off = the page and the answers are
 *             today's, to the letter (the card too).
 *   checks — Summary → Reporting: the "Process checks" card (round 3 step 7) — open-now counts, no names:
 *             waiting for an outcome, follow-up date passed (read from the attention list's last check),
 *             Follow-Up with no date (only while FOLLOWUP_DATE_REQUIRED is on) and the package of the last
 *             7 days' consultations; /api/kpis then carries a "checks" block. Works with any mix of the
 *             other parts. Off = the page and the answers are today's, to the letter.
 * A later step adds its own word to BUILT when its code exists — not before.
 */

const BUILT = ['periods', 'outcomes', 'breakdowns', 'checks'];

/** The parts that are on right now: the known words of REPORTS, each once. */
function parts(env = process.env) {
  const raw = String(env.REPORTS == null ? '' : env.REPORTS).toLowerCase();
  const asked = raw.split(',').map((w) => w.trim());
  return BUILT.filter((p) => asked.includes(p));
}

/** Is this part on? Anything not built is never on. */
function on(part, env = process.env) {
  return parts(env).includes(String(part || '').trim().toLowerCase());
}

module.exports = { BUILT, parts, on };
