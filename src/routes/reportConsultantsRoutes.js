'use strict';

/**
 * GET /admin/reports/consultants — the per-consultant table (round 3 step 6; switch REPORT_CONSULTANTS).
 * server.js registers it OUTSIDE /api and hands in its own helpers, so tests run the handler with fakes.
 *
 * WHO: a Monday sign-in whose email is on REPORT_VIEWERS, or a named admin (config/reportViewers). The
 * shared team key is never looked at here: a request that carries only the key is refused (401) like one
 * that carries nothing, and a signed-in person who is not listed is refused (403). The numbers per person
 * are for the listed viewers only — that is why this is not part of /api/kpis.
 *
 * SWITCH OFF: the request is passed on untouched (next()), so it gets exactly the "no such page" answer it
 * got before this file existed — and nothing is read.
 *
 *   ?month=YYYY-MM          one month; nothing = all time. Any other month text is refused (400) — a table
 *                           for some other period than the one asked for is never sent.
 *   ?from=YYYY-MM-DD&to=…   a from–to period (the weeks of the Period box) — ONLY with REPORTS part "periods"
 *                           on, checked exactly as /api/kpis checks it; with that part off it is refused (400).
 *
 * The answer carries ONLY the table (and which period it is for): { month, period?, consultants }. No revenue,
 * no other figure, no record. Private, no-store. It is counted from the same shared Lead Board copy as the
 * cards — no read of its own, nothing written.
 */

const reportParts = require('../../config/reportParts');
const reportViewers = require('../../config/reportViewers');

const given = (v) => v !== undefined;

async function consultants(req, res, next, deps) {
  if (!reportViewers.on()) return next();
  res.set('Cache-Control', 'private, no-store');
  const who = reportViewers.viewerCheck(deps.staff(req), deps.isAdminEmail);
  if (!who.ok) return res.status(who.status).json({ error: who.error, ...(who.loginUrl ? { loginUrl: who.loginUrl } : {}) });
  try {
    const service = (deps && deps.service) || require('../services/kpiService');
    const q = req.query || {};
    const monthGiven = given(q.month) && String(q.month) !== '';
    let month = '', period = null;
    if (given(q.from) || given(q.to)) {
      if (!reportParts.on('periods')) return res.status(400).json({ error: 'A from–to period is not switched on. Ask for a month, or for all time.' });
      if (monthGiven) return res.status(400).json({ error: 'Ask for a month, or for from and to — not both.' });
      period = service.readPeriod(q.from, q.to);
      if (period.error) return res.status(400).json({ error: period.error });
    } else if (monthGiven) {
      if (typeof q.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) return res.status(400).json({ error: 'month must be written YYYY-MM.' });
      month = q.month;
    }
    const k = await service.getKpis(month, period, { consultants: true });
    if (!k || !k.consultants || typeof k.consultants !== 'object') return res.status(500).json({ error: 'The per-consultant table could not be counted.' });
    res.status(200).json({ month: k.month, ...(k.period ? { period: k.period } : {}), consultants: k.consultants });
  } catch (err) {
    // The reason stays on the server: an error text may hold anything.
    console.error('[Reports] per-consultant table failed:', err && err.message);
    res.status(500).json({ error: 'The per-consultant table could not be read.' });
  }
}

module.exports = { consultants };
