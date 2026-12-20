'use strict';

/**
 * Bulk changes on the new Leads page (LEADS_NEW_LOOK, build step 3; design v4). Mounted ONCE at /api/leads-portal/bulk
 * (under the team key), after the page's own addresses. Requires services only (never another route file).
 *   GET  /status          this person's runs as staff lines (0 Monday calls) + Stop all + who may
 *   POST /                start a run: { action:'owner'|'next'|'classify', owner|next|target+reason, leads:[{id,seen,ownerSeen}] }
 *   POST /:id/stop        the Stop link (the run's own person)
 *   POST /:id/undo        Undo (the run's own person, 30 days)
 *   POST /stop-all        { on } — named admins only (Monday sign-in + ADMIN_EMAILS)
 * Every change needs a Monday sign-in with an email (401 'Sign in with Monday to change leads' otherwise).
 * Off, not ready, or the person not allowed: next() before any handler — the address answers exactly as an unknown
 * /api path. With the switch off the cookie is not read.
 */

const W = require('../../config/leadsPortalWords');

const START_PER_MIN = 10;

function rateLimiter(perMin) {
  const hits = new Map();
  return (who, now = Date.now()) => {
    if (hits.size > 200) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] >= 60 * 1000) hits.delete(k);
    const list = (hits.get(who) || []).filter((t) => now - t < 60 * 1000);
    if (list.length >= perMin) { hits.set(who, list); return false; }
    list.push(now); hits.set(who, list);
    return true;
  };
}

function router(deps) {
  const express = require('express');
  const gate = (deps && deps.gate) || require('../services/leadsNewLook');
  const staffOf = deps.staff;
  const jobs = () => (deps && deps.jobs) || require('../services/leadBulkJobs');
  const isAdminEmail = (e) => ((deps && deps.isAdminEmail) || require('../services/caseAccessService').isAdminEmail)(e);
  const allowStart = rateLimiter(START_PER_MIN);
  const r = express.Router();
  const idOk = (id) => /^[A-Za-z0-9-]{6,64}$/.test(String(id || ''));
  const emailOf = (staff) => (staff && typeof staff.email === 'string' ? staff.email.trim().toLowerCase() : '');
  const signedActor = (staff) => (emailOf(staff) ? require('../utils/staffIdentity').actorFromStaff(staff) : null);
  const needSignIn = (res) => res.status(401).json({ error: W.SIGN_IN_CHANGE, loginUrl: '/q/auth/monday' });
  const send = (res, out) => res.status(out.status).json(out.body);
  const fail = (res, err) => { console.error('[LeadBulk] route failed:', err && err.message); res.status(503).json({ error: W.BK_START_FAILED }); };

  r.get('/status', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const staff = req._lpStaff;
      const out = await jobs().status({ actor: signedActor(staff) || {} });
      res.json({ ...out, canChange: !!signedActor(staff), admin: !!(emailOf(staff) && isAdminEmail(emailOf(staff))) });
    } catch (err) { fail(res, err); }
  });

  r.post('/', express.json({ limit: '1mb' }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    if (!allowStart(actor.email.toLowerCase())) return res.status(429).json({ error: W.TOO_MANY });
    try { send(res, await jobs().start({ actor, request: req.body || {} })); } catch (err) { fail(res, err); }
  });

  r.post('/stop-all', express.json({ limit: '1kb' }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    if (!isAdminEmail(actor.email)) return res.status(403).json({ code: 'forbidden', error: W.BK_START_FAILED });
    const on = req.body && req.body.on;
    if (typeof on !== 'boolean') return res.status(400).json({ code: 'bad', error: W.BK_START_FAILED });
    try { send(res, await jobs().stopAll({ actor, on })); } catch (err) { fail(res, err); }
  });

  r.post('/:id/stop', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    if (!idOk(req.params.id)) return res.status(400).json({ code: 'bad', error: W.BK_START_FAILED });
    try { send(res, await jobs().stop({ actor, runId: req.params.id })); } catch (err) { fail(res, err); }
  });

  r.post('/:id/undo', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    if (!idOk(req.params.id)) return res.status(400).json({ code: 'bad', error: W.BK_START_FAILED });
    try { send(res, await jobs().undo({ actor, runId: req.params.id })); } catch (err) { fail(res, err); }
  });

  return function leadsPortalBulkGate(req, res, next) {
    if (gate.mode() === 'off' || !gate.ready()) return next();   // the cookie is not read
    const staff = staffOf(req) || null;
    if (!gate.apiAllowed(staff)) return next();
    req._lpStaff = staff;
    return r(req, res, next);
  };
}

module.exports = { router, START_PER_MIN };
