'use strict';

/**
 * The new Leads page's own addresses (LEADS_NEW_LOOK, steps 1c and 2d), mounted ONCE at /api/leads-portal (under the
 * team key). The step-1 addresses are read only; the step-2 change addresses are listed below.
 *   GET  /          the list answer (services/leadsPortalData)
 *   POST /contacts  { ids } -> { contacts:{ id:{email, phone} } }  Monday sign-in with an email only, at most 20 ids
 *   POST /export    the Excel file (services/leadsPortalExport)
 *   GET  /dash      the Leads dashboard (services/leadsPortalDash): ?p=&month=&start=&end= — counted from memory, 0 Monday calls
 * Step 2 (the side panel and the single classify):
 *   GET  /panel/:id          the panel, from memory (0 Monday calls); contact details only for a Monday sign-in
 *   GET  /panel/:id/notes    "Load notes": ONE Monday call (+ webinarSent: the Webinar email day found in those notes)
 *   POST /panel/:id/plan     owner / next step / due date — today's Lead plan save (applyAction 'leadPlanSave'), unchanged
 *   POST /panel/:id/note     a remark — today's remark save (applyAction 'remark'), the person's real name
 *   POST /panel/:id/contact  contact details — today's "Save details" (applyAction 'saveBasicInfo'), same checks and locks
 *   POST /classify           ONE lead: { target, reason, leads:[{ id, seen }] } (services/leadClassifyService)
 * Exact-demo step 6 (choice 4A): four panel buttons. Each address runs ONE action fixed here in the route code, never
 * read from the page, through the same runAction (sign-in, list, closed and applyAction's own checks):
 *   POST /panel/:id/invite         'bookingInvite' — { message } optional text only (the app's one invite)
 *   POST /panel/:id/webinar        'outcome' fixed to 'Webinar' — the body is never read (Retain / Not Wanted cannot pass)
 *   POST /panel/:id/webinar-email  'webinarEmail' — the standard text; { again:true } only after "send it AGAIN?"
 *   POST /panel/:id/close          'leadClose' — { rev, reason, text }, the app's reasons; only while LEAD_CLOSE is on
 *                                  (off = answered as an unknown path)
 *   POST /panel/:id/marketing      group 3 item 3: { status, source } — only while LEADS_MARKETING_EDIT is on (off = unknown path)
 * Step 5's row quick changes (owner / next step / due) use POST /panel/:id/plan above, unchanged.
 * Every change needs a Monday sign-in with an email (401 'Sign in with Monday to change leads' otherwise).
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

const CLASSIFY_PER_MIN = 30;
const NOTES_PER_MIN = 30;
const ACTIONS_PER_MIN = 10;   // the four panel buttons (step 6), per Monday sign-in
/** The ONE action each step-6 address runs (fixed here; a test proves nothing else gets through). */
const PANEL_ACTIONS = Object.freeze({ invite: 'bookingInvite', webinar: 'outcome', 'webinar-email': 'webinarEmail', close: 'leadClose' });
/** The only outcome the webinar address can set. */
const WEBINAR_OUTCOME = 'Webinar';

function rateLimiter(perMin) {
  const hits = new Map();
  return (who, now = Date.now()) => {
    // old keys are dropped once the map grows, so it never keeps every caller for ever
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

  // The Leads dashboard (owner 12-21): counted from the loaded list, board copy and notes record — 0 Monday calls.
  const dash = (deps && deps.dash) || require('../services/leadsPortalDash');
  r.get('/dash', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    const q = {};
    for (const k of ['p', 'month', 'start', 'end']) if (typeof req.query[k] === 'string' && req.query[k] !== '') q[k] = req.query[k];
    if (!dash.queryOk(q)) return res.status(400).json({ error: 'Bad request' });
    try {
      res.json(await dash.dashAnswer(q));
    } catch (err) {
      console.error('[LeadsPortal] dashboard failed:', err.message);
      res.status(503).json({ error: 'Not available right now' });
    }
  });

  // The Calendar view (group 2a): bookings from the board copy in memory — 0 Monday calls, read only.
  const cal = (deps && deps.cal) || require('../services/leadsPortalCal');
  r.get('/cal', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    const q = { from: typeof req.query.from === 'string' ? req.query.from : '', to: typeof req.query.to === 'string' ? req.query.to : '' };
    if (!cal.queryOk(q)) return res.status(400).json({ error: 'Bad request' });
    try {
      res.json(cal.calAnswer(q));
    } catch (err) {
      console.error('[LeadsPortal] calendar failed:', err.message);
      res.status(503).json({ error: 'Not available right now' });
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

  // ── Step 2: the side panel and the single classify ──
  const panel = (deps && deps.panel) || require('../services/leadsPortalPanel');
  const portalSvc = () => (deps && deps.portal) || require('../services/consultantPortalService');
  const classify = (deps && deps.classify) || require('../services/leadClassifyService');
  const allowClassify = rateLimiter(CLASSIFY_PER_MIN);
  const allowNotes = rateLimiter(NOTES_PER_MIN);
  const idOk = (id) => /^\d{1,20}$/.test(String(id || ''));
  const signedActor = (staff) => {
    const email = staff && typeof staff.email === 'string' ? staff.email.trim().toLowerCase() : '';
    if (!email) return null;
    return require('../utils/staffIdentity').actorFromStaff(staff);
  };
  const needSignIn = (res) => res.status(401).json({ error: W.SIGN_IN_CHANGE, loginUrl: '/q/auth/monday' });
  /** The lead's row on the Leads list now, or null (not on the list = 'gone'). */
  // The in-memory list only (never a list refill = no Monday read on a save or before Load notes); none loaded = 'gone'.
  const rowOf = async (id) => {
    const body = require('../services/leadsPortalData').lastAnswer();
    return ((body && body.leads) || []).find((x) => String(x.id) === String(id)) || null;
  };
  /** The lead in the in-memory copy (or null). */
  const copyLead = (id) => {
    const copy = require('../services/leadSnapshot').copyForJobs();
    return ((copy && copy.leads) || []).find((l) => String(l.id) === String(id)) || null;
  };
  /** The same closed rule as classify (leadClassifyRules.decide): in force, or a closure on record while LEAD_CLOSE is off. */
  const closedNow = (row, lead) => {
    if (row.home === 'closed') return true;
    if (!lead) return false;
    const rules = require('../services/leadPlanRules');
    const parsed = rules.parse(lead.leadPlan);
    if (!parsed.ok) return false;
    const plan = parsed.plan;
    return !!(rules.closedInForce(lead, plan, require('../services/leadPlanGate').closeOn()) || (plan.c && plan.n && plan.n.val === 'close'));
  };
  const CONTACT_KEYS = ['fullName', 'email', 'phone', 'sourceChannel', 'caseTypeInterest', 'referredBy', 'preferredContact'];
  /** Has the lead's contact changed since the panel was opened (was = the opened values)? */
  const contactMoved = (lead, row, was) => {
    if (!lead || !was || typeof was !== 'object') return false;
    const c = lead[require('../services/leadSnapshot').CONTACT] || {};
    const f = lead[require('../services/leadSnapshot').FACTS];
    const now = { fullName: lead.fullName || row.name, email: c.email, phone: c.phone, sourceChannel: lead.sourceChannel, caseTypeInterest: lead.caseTypeInterest, referredBy: lead.referredBy, preferredContact: f ? f.preferredContact : undefined };
    const t = (v) => String(v == null ? '' : v).trim();
    // preferredContact is compared only when the copy read it (was null / no facts = not checked).
    return CONTACT_KEYS.some((k) => was[k] !== undefined && !(k === 'preferredContact' && (was[k] === null || !f)) && t(was[k]) !== t(now[k]));
  };
  /** Today's action route's answers, word for word (server.js /api/consultation/:leadId/action). */
  const actionError = (res, err) => {
    if (err.conflict) return res.status(409).json({ error: err.message, code: err.code || '' });
    // The Webinar email already went (step 6): the page then asks "send it AGAIN?" with the day (only webinarEmail sets it).
    if (err.alreadySent) return res.status(409).json({ error: err.message, code: 'already-sent', sentDay: String(err.alreadySent) });
    if (err.badRequest) return res.status(400).json({ error: err.message });
    if (err.notFound) return res.status(404).json({ error: err.message });
    if (err.status === 401) return needSignIn(res);
    if (err.status === 503 || err.status === 404) return res.status(err.status).json({ error: err.status === 404 ? 'Not found' : err.message });
    if (err.unconfirmed) return res.status(502).json({ error: err.message });
    console.error('[LeadsPortal] panel save failed:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  };
  const runAction = async (req, res, action, value, was) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    const id = String(req.params.id || '');
    if (!idOk(id)) return res.status(400).json({ error: 'Bad request' });
    try {
      const row = await rowOf(id);
      if (!row) return res.status(409).json({ error: W.PANEL_GONE, code: 'gone' });
      const lead = copyLead(id);
      if (closedNow(row, lead)) return res.status(409).json({ error: W.CL_CLOSED, code: 'closed' });
      if (was !== undefined && contactMoved(lead, row, was)) return res.status(409).json({ error: W.CL_STALE, code: 'stale' });
      const by = require('../../config/portalStaff').rosterNameFor(actor.name) || actor.name;
      const out = await portalSvc().applyAction({ leadId: id, action, value, staffName: by, actor });
      console.log(`[LeadsPortal] panel ${action}: lead ${id} by ${by}`);
      return res.json(out);
    } catch (err) { return actionError(res, err); }
  };

  r.get('/panel/:id', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    const id = String(req.params.id || '');
    if (!idOk(id)) return res.status(409).json({ error: W.PANEL_GONE, code: 'gone' });
    try {
      const out = await panel.panelRead(id, { signedIn: !!signedActor(req._lpStaff) });
      if (!out.ok) return res.status(409).json({ error: W.PANEL_GONE, code: 'gone' });
      res.json(out);
    } catch (err) {
      console.error('[LeadsPortal] panel failed:', err.message);
      res.status(503).json({ error: W.PANEL_FAILED });
    }
  });

  r.get('/panel/:id/notes', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const id = String(req.params.id || '');
    if (!idOk(id)) return res.status(400).json({ error: 'Bad request' });
    // a person signed in with Monday by their email; anyone else per lead (behind a proxy every caller has the same address)
    const who = (req._lpStaff && req._lpStaff.email) || ('lead:' + id);
    if (!allowNotes(String(who))) return res.status(429).json({ error: W.TOO_MANY });
    try {
      if (!(await rowOf(id))) return res.status(409).json({ error: W.PANEL_GONE, code: 'gone' });
      const notes = await panel.notesRead(id);
      // "Webinar sent <day>" (exact-demo step 4): from these same notes, no other call; '' = none among them.
      const body = { notes, webinarSent: typeof panel.webinarSentOf === 'function' ? panel.webinarSentOf(notes) : '' };
      // group 3 item 3: the "Preference changes" lines among these same notes (only while LEADS_MARKETING_EDIT is on)
      const M = (deps && deps.marketing) || require('../services/marketingConsent');
      if (M.editOn()) body.marketing = M.changesOf(notes);
      res.json(body);
    } catch (err) {
      console.error('[LeadsPortal] notes failed:', err.message);
      res.status(503).json({ error: W.NOTES_FAILED });
    }
  });

  r.post('/panel/:id/plan', express.json({ limit: '4kb' }), (req, res) => {
    const b = req.body || {};
    const value = { rev: b.rev };
    for (const k of ['person', 'ownerWas', 'next', 'due']) if (b[k] !== undefined) value[k] = b[k];
    return runAction(req, res, 'leadPlanSave', value);
  });

  r.post('/panel/:id/note', express.json({ limit: '8kb' }), (req, res) => {
    const b = req.body || {};
    return runAction(req, res, 'remark', { preset: b.preset, text: b.text });
  });

  r.post('/panel/:id/contact', express.json({ limit: '8kb' }), (req, res) => {
    const b = req.body || {};
    const value = {};
    for (const k of ['fullName', 'email', 'phone', 'sourceChannel', 'caseTypeInterest', 'referredBy', 'referredFrom', 'preferredContact']) if (b[k] !== undefined) value[k] = b[k];
    return runAction(req, res, 'saveBasicInfo', value, b.was && typeof b.was === 'object' ? b.was : undefined);
  });

  // ── Exact-demo step 6: the four panel buttons (choice 4A). Every press is confirmed on the page first. ──
  const allowAct = rateLimiter(ACTIONS_PER_MIN);
  /** Signed in with Monday, then at most ACTIONS_PER_MIN presses a minute, then the press. */
  const pressed = (req, res, go) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    if (!allowAct(actor.email.toLowerCase())) return res.status(429).json({ error: W.TOO_MANY });
    return go();
  };

  r.post('/panel/:id/invite', express.json({ limit: '8kb' }), (req, res) => pressed(req, res, () => {
    const b = req.body || {};
    // no message = the app's standard invite (as the Consultations page button sends it); any other type is refused
    const message = b.message === undefined || b.message === null ? null : b.message;
    if (message !== null && typeof message !== 'string') return res.status(400).json({ error: 'Bad request' });
    return runAction(req, res, PANEL_ACTIONS.invite, message);
  }));

  // No body parser: nothing the page sends is read. The value is fixed to 'Webinar'.
  r.post('/panel/:id/webinar', (req, res) => pressed(req, res, async () => {
    const id = String(req.params.id || '');
    const row = idOk(id) ? await rowOf(id) : null;
    // already referred: a second press would only email the staff list again
    if (row && (row.webinar === true || row.outcome === WEBINAR_OUTCOME)) return res.status(409).json({ error: W.DX_ALREADY_WEBINAR, code: 'already' });
    return runAction(req, res, PANEL_ACTIONS.webinar, WEBINAR_OUTCOME);
  }));

  r.post('/panel/:id/webinar-email', express.json({ limit: '1kb' }), (req, res) => pressed(req, res, () => {
    const b = req.body || {};
    // the standard text ('' = the standard text); again only when the page asked "send it AGAIN?"
    return runAction(req, res, PANEL_ACTIONS['webinar-email'], { text: '', again: b.again === true });
  }));

  r.post('/panel/:id/close', express.json({ limit: '2kb' }), (req, res, next) => {
    if (!require('../services/leadPlanGate').closeOn()) return next();   // LEAD_CLOSE off: as an unknown path
    return pressed(req, res, () => {
      const b = req.body || {};
      return runAction(req, res, PANEL_ACTIONS.close, { rev: b.rev, reason: b.reason, text: b.text });
    });
  });

  // Group 3 item 3 (LEADS_MARKETING_EDIT): "Change permission" — { status, source }; the column is written and an update is
  // posted on the lead (services/marketingConsent). Off = answered as an unknown path. Signed in, rate-limited like the
  // panel buttons, confirmed on the page first.
  const marketing = (deps && deps.marketing) || require('../services/marketingConsent');
  r.post('/panel/:id/marketing', express.json({ limit: '2kb' }), (req, res, next) => {
    if (!marketing.editOn()) return next();
    return pressed(req, res, async () => {
      const id = String(req.params.id || '');
      if (!idOk(id)) return res.status(400).json({ error: 'Bad request' });
      const v = marketing.validateChange(req.body);
      if (!v.ok) return res.status(400).json({ error: v.code === 'source' ? W.MK_NEED_SOURCE : v.code === 'long' ? W.MK_TOO_LONG : W.MK_BAD_STATUS, code: v.code });
      try {
        if (!(await rowOf(id))) return res.status(409).json({ error: W.PANEL_GONE, code: 'gone' });
        const actor = signedActor(req._lpStaff);
        const by = require('../../config/portalStaff').rosterNameFor(actor.name) || actor.name;
        const out = await marketing.changePermission({ leadId: id, status: v.status, source: v.source, by });
        return res.json({ ok: true, consent: out.consent, noted: out.noted });
      } catch (err) {
        if (err.badRequest) return res.status(400).json({ error: W.MK_BAD_STATUS });
        console.error('[LeadsPortal] marketing permission failed:', err.message);
        return res.status(502).json({ error: W.CL_FAILED });
      }
    });
  });

  r.post('/classify', express.json({ limit: '4kb' }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actor = signedActor(req._lpStaff);
    if (!actor) return needSignIn(res);
    const b = req.body || {};
    const R = require('../services/leadClassifyRules');
    const leads = Array.isArray(b.leads) ? b.leads : null;
    if (!leads || leads.length !== 1 || !R.TARGETS.includes(b.target)) return res.status(400).json({ error: 'Bad request' });
    const one = leads[0] || {};
    if (!idOk(one.id) || !Number.isInteger(one.seen) || one.seen < 0) return res.status(400).json({ error: 'Bad request' });
    const v = R.validateReason(b.reason);
    if (!v.ok) return res.status(400).json({ error: v.code === 'too-short' ? W.CL_REASON_SHORT : W.CL_REASON_LONG, code: v.code });
    if (!allowClassify(actor.email.toLowerCase())) return res.status(429).json({ error: W.TOO_MANY });
    try {
      const out = await classify.classifyOne({ leadId: String(one.id), target: b.target, reason: v.text, seen: one.seen, actor, via: b.via === 'board' ? 'board' : '' });
      const status = out.code === 'changed' || out.code === 'already' ? 200 : (out.code === 'unconfirmed' || out.code === 'failed') ? 502 : 409;
      res.status(status).json(out);
    } catch (err) {
      console.error('[LeadsPortal] classify failed:', err.message);
      res.status(502).json({ code: 'failed' });
    }
  });

  return function leadsPortalGate(req, res, next) {
    if (gate.mode() === 'off' || !gate.ready()) return next();   // the cookie is not read
    const staff = staffOf(req) || null;
    if (!gate.apiAllowed(staff)) return next();
    req._lpStaff = staff;
    return r(req, res, next);
  };
}

module.exports = { router, MAX_CONTACT_IDS, CONTACTS_PER_MIN, CLASSIFY_PER_MIN, NOTES_PER_MIN, ACTIONS_PER_MIN, PANEL_ACTIONS, WEBINAR_OUTCOME };
