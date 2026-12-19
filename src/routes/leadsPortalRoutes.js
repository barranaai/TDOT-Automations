'use strict';

/**
 * The new Leads page's own addresses (LEADS_NEW_LOOK, steps 1c and 2d), mounted ONCE at /api/leads-portal (under the
 * team key). READ ONLY — no address here changes a lead.
 *   GET  /          the list answer (services/leadsPortalData)
 *   POST /contacts  { ids } -> { contacts:{ id:{email, phone} } }  Monday sign-in with an email only, at most 20 ids
 *   POST /export    the Excel file (services/leadsPortalExport)
 * Off, not ready, or the person not allowed: the router is left before any handler (next), so the address answers
 * exactly as an unknown /api path. With the switch off the cookie is not read.
 */

const W = require('../../config/leadsPortalWords');

const MAX_CONTACT_IDS = 20;
const CONTACTS_PER_MIN = 30;

function contactsLimiter() {
  const hits = new Map();
  return (who, now = Date.now()) => {
    const list = (hits.get(who) || []).filter((t) => now - t < 60 * 1000);
    if (list.length >= CONTACTS_PER_MIN) { hits.set(who, list); return false; }
    list.push(now); hits.set(who, list);
    return true;
  };
}

function router(deps) {
  const express = require('express');
  const gate = (deps && deps.gate) || require('../services/leadsNewLook');
  const staffOf = deps.staff;
  const data = (deps && deps.data) || require('../services/leadsPortalData');
  const allowContacts = contactsLimiter();
  const exportRoute = require('../services/leadsPortalExport').httpHandler();
  const r = express.Router();

  r.get('/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    try {
      const body = await data.listAnswer();
      const P = require('../../config/portalStaff');
      res.json({ ...body, me: data.meOf(req._lpStaff), roster: P.staffRoster() });
    } catch (err) {
      console.error('[Leads] Queue failed:', err.stack || err.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  r.post('/contacts', express.json({ limit: '4kb' }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const staff = req._lpStaff;
    const email = staff && typeof staff.email === 'string' ? staff.email.trim().toLowerCase() : '';
    if (!email) return res.status(401).json({ error: W.SIGN_IN_CONTACTS, loginUrl: '/q/auth/monday' });
    if (!allowContacts(email)) return res.status(429).json({ error: W.TOO_MANY });
    const ids = (req.body && Array.isArray(req.body.ids)) ? req.body.ids.map((x) => String(x == null ? '' : x).trim()) : null;
    if (!ids || !ids.length || ids.length > MAX_CONTACT_IDS || ids.some((id) => !/^\d{1,20}$/.test(id))) return res.status(400).json({ error: 'Bad request' });
    try {
      const portal = require('../services/consultantPortalService');
      const snap = require('../services/leadSnapshot');
      const onList = new Set((await portal.getLeadsQueue()).map((x) => String(x.id)));
      if (ids.some((id) => !onList.has(id))) return res.status(400).json({ error: 'Bad request' });
      const copy = snap.copyForJobs();
      const byId = new Map(((copy && copy.leads) || []).map((l) => [String(l.id), l]));
      const contacts = {};
      for (const id of ids) {
        const c = (byId.get(id) || {})[snap.CONTACT] || {};
        contacts[id] = { email: String(c.email || ''), phone: String(c.phone || '') };
      }
      console.log(`[LeadsPortal] contacts: ${ids.length} leads by ${String(staff.name || '').trim() || 'staff'}`);
      res.json({ contacts });
    } catch (err) {
      console.error('[LeadsPortal] contacts failed:', err.message);
      res.status(503).json({ error: 'Not available right now' });
    }
  });

  r.post('/export', express.json({ limit: '2mb' }), (req, res) => exportRoute(req, res, req._lpStaff));

  return function leadsPortalGate(req, res, next) {
    if (gate.mode() === 'off' || !gate.ready()) return next();   // the cookie is not read
    const staff = staffOf(req) || null;
    if (!gate.apiAllowed(staff)) return next();
    req._lpStaff = staff;
    return r(req, res, next);
  };
}

module.exports = { router, MAX_CONTACT_IDS, CONTACTS_PER_MIN };
