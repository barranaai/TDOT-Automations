'use strict';

/**
 * GET /api/kpis — the Reporting figures (Summary → Reporting). server.js registers it behind the
 * /api team key and hands the request here, so tests run the handler with a fake service.
 *
 *   ?month=YYYY-MM          one month; anything else (or nothing) = all time. As it always was.
 *   ?from=YYYY-MM-DD&to=…   a from–to period (round 3 step 1: "This week" / "Last week" on the page).
 *                           ONLY with the switch REPORTS part "periods" on. Both are needed, real days,
 *                           from on or before to, at most 366 days — anything else is refused with 400
 *                           and the reason, never answered as some other period. month together with
 *                           from/to is refused too: one period per question.
 *
 * The part "outcomes" (round 3 step 2: the "Consultation outcomes" bar) only ASKS the service for one more
 * block in the same answer — for a month, a from–to period or all time alike. With it off the service is
 * called exactly as before, so the answer is the one it always was.
 *
 * The part "breakdowns" (round 3 step 5: the small lists under the cards) asks the same way for its own block,
 * alone or together with "outcomes". Off, nothing about it is handed to the service.
 *
 * The part "checks" (round 3 step 7: the "Process checks" card) asks the same way for its own block, with any
 * mix of the others. Off, nothing about it is handed to the service.
 *
 * With "periods" off, from and to are not read at all: they are ignored like any unknown query, so every
 * request gets exactly the answer it got before this file existed. (The page protects itself: it only
 * draws a week from an answer that carries that same week.)
 */

const reportParts = require('../../config/reportParts');

const given = (v) => v !== undefined;

async function kpis(req, res, deps) {
  try {
    const service = (deps && deps.service) || require('../services/kpiService');
    const q = req.query || {};
    // A part on: one more thing handed to the service (only the parts that are on are named in it). All off: nothing more,
    // the calls below are the old ones.
    const want = {};
    if (reportParts.on('outcomes')) want.outcomes = true;
    if (reportParts.on('breakdowns')) want.breakdowns = true;
    // B-close (NQ3 = A): closed leads out of "Lead deadlines" — only while closing is on.
    if (want.breakdowns && require('../services/leadPlanGate').closeOn()) want.closedOut = true;
    if (reportParts.on('checks')) want.checks = true;
    const more = Object.keys(want).length ? [want] : [];
    if ((given(q.from) || given(q.to)) && reportParts.on('periods')) {
      if (given(q.month) && String(q.month) !== '') return res.status(400).json({ error: 'Ask for a month, or for from and to — not both.' });
      const period = service.readPeriod(q.from, q.to);
      if (period.error) return res.status(400).json({ error: period.error });
      return res.json(await service.getKpis('', period, ...more));
    }
    const month = /^\d{4}-\d{2}$/.test(String(q.month || '')) ? String(q.month) : '';
    res.json(more.length ? await service.getKpis(month, null, ...more) : await service.getKpis(month));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

module.exports = { kpis };
