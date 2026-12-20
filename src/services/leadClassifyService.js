'use strict';

/**
 * The single classify write of the new Leads page (LEADS_NEW_LOOK, build step 2; decisions 31-35 and the 12-19 answers).
 * ONE lead per call. The rules are leadClassifyRules.decide (pure); this file does the order of things, the same way
 * leadPlanService.handle does for today's Lead plan save:
 *
 *   0. the lead must be in the Lead Board copy (0 calls)            -> 'gone'
 *   1. the lead's lock (leadMutex.withLeadLockOrSkip, 20 s)         -> 'busy'
 *   2. inside the lock: ONE fresh read (leadService.getLead); the cell must parse ('unread'); decide(); ONE write
 *      (leadPlan [+ leadOwner] [+ outcome Newsletter, + the follow-up date cleared as today's Outcome save does]),
 *      confirmed from the write's own answer (readBack leadPlan)
 *   3. after the lock: New & unreviewed posts ONE note (who did it); No Current Service Fit posts the approved note
 *      (WORDS 6, single lead only) and today's staff email (notifyOutcomeChange)
 *
 * Never: a bulk run, an undo, a timer, a stored file, OneDrive, getLeadDetail. The reason is kept in the Lead plan
 * part q only (decision 32).
 */

const R = require('./leadClassifyRules');
const W = require('../../config/leadsPortalWords');
const CW = require('../../config/leadCategoryWords');

const LOCK_WAIT_MS = 20000;
const s = (v) => String(v == null ? '' : v).trim();
const esc = (v) => String(v == null ? '' : v).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

/** The side effects behind one seam (tests replace them). Monday is reached only through these. */
const io = {
  copy: () => require('./leadSnapshot').copyForJobs(),
  getLead: (id) => require('./leadService').getLead(id),
  updateLead: (id, fields, opts) => require('./leadService').updateLead(id, fields, opts),
  lock: (id, waitMs, fn) => require('./leadMutex').withLeadLockOrSkip(id, waitMs, fn),
  postNote: (id, text) => require('./consultantPortalService').postPortalNote(id, text),
  notifyOutcome: (a) => require('./consultantPortalService').notifyOutcomeChange(a),
  markStale: () => require('./consultantPortalService').markLeadsQueueStale(),
  closeOn: () => require('./leadPlanGate').closeOn(),
  followUpRequired: () => require('../../config/outcomes').followUpDateRequired(),
  now: () => Date.now(),
};

/** Is this lead id a row of the Lead Board copy? (null copy = not known: the caller's list load fills it.) */
function inCopy(id) {
  const c = io.copy();
  if (!c || !Array.isArray(c.leads)) return false;
  return c.leads.some((l) => l && String(l.id) === String(id));
}

/**
 * @param {{leadId:string, target:string, reason:string, seen:number, actor:{name:string,email:string,verified:boolean}}} a
 * @returns {Promise<{code:string, ...}>}  code: changed | already | held | outcome | closed | not-open | unread | gone |
 *   stale | too-long | busy | unconfirmed | failed | too-short | bad | blocked (via 'board' only)
 */
async function classifyOne({ leadId, target, reason, seen, actor, via }) {
  const P = require('../../config/portalStaff');
  const rules = require('./leadPlanRules');
  const id = s(leadId);
  const by = P.rosterNameFor(actor && actor.name) || s(actor && actor.name);
  const byOnRoster = P.onRoster(by);
  if (!inCopy(id)) return { code: 'gone', id };
  let r;
  try {
    r = await io.lock(id, LOCK_WAIT_MS, async () => {
      const lead = await io.getLead(id);
      if (!lead) return { code: 'gone' };
      const parsed = rules.parse(lead.leadPlan);
      if (!parsed.ok) return { code: 'unread' };
      const nowMs = io.now();
      const at = new Date(nowMs).toISOString();
      const today = rules.torontoToday(nowMs);
      const followUpClear = io.followUpRequired() && !!s(lead.followUpDate)
        && require('../../config/outcomes').canonicalOutcome(lead.outcome) === 'Follow-Up';
      const d = R.decide({ lead, plan: parsed.plan, target, reason, seen, by, byOnRoster, at, today, closeOn: io.closeOn(), followUpClear });
      if (!d.ok) return { code: d.code, home: d.home, heldWhy: d.heldWhy, plan: parsed.plan };
      // a board drag never marks No Current Service Fit on a lead with a booking or payment (owner 12-19 B, WORDS 13);
      // checked after the step-2 rules so held / Outcome / closed / stale / already keep their own messages
      if (via === 'board' && target === 'no-fit' && require('./leadBulkRules').hasBookingOrPayment(lead)) return { code: 'blocked' };
      try {
        await io.updateLead(id, d.fields, {
          readBack: ['leadPlan'],
          // the Outcome / a cleared date are not patched into the copy: the copy is read again instead
          ...(target === 'no-fit' ? {} : { snapshot: 'patch' }),
          clearKeys: d.clearKeys,
        });
      } catch (err) {
        if (err && err.unconfirmed) { io.markStale(); return { code: 'unconfirmed' }; }
        console.warn(`[LeadsPortal] classify write failed for lead ${id}: ${err && err.message}`);
        return { code: 'failed' };
      }
      io.markStale();
      return { code: 'changed', lead, plan: d.plan, before: d.before, owner: d.fields.leadOwner || s(lead.leadOwner), reason: d.reason, due: d.due, at };
    });
  } catch (err) {
    console.warn(`[LeadsPortal] classify failed for lead ${id}: ${err && err.message}`);
    return { code: 'failed', id };
  }
  if (r && r.busy) return { code: 'busy', id };
  const out = { code: r.code, id, target };
  if (r.code === 'held') out.heldWhy = r.heldWhy || [];
  if (r.code === 'outcome' || r.code === 'already') out.home = r.home || '';
  if (r.code !== 'changed') return out;

  // After the lock: the notes and the staff email (a failed note is logged; the save stands — never sent again).
  let noted = true, email = 'none';
  const day = require('./leadPlanService').dayWords(r.at);
  if (target === 'none') {
    noted = (await io.postNote(id, esc(W.NONE_NOTE_A + by + (day ? W.NCSF_NOTE_ON + day : '') + W.NONE_NOTE_B))) === true;
  } else if (target === 'no-fit') {
    noted = (await io.postNote(id, esc(W.NCSF_NOTE_A + by + (day ? W.NCSF_NOTE_ON + day : '') + W.NCSF_NOTE_REASON + r.reason))) === true;
    try {
      const m = await io.notifyOutcome({ leadId: id, lead: r.lead, from: r.lead.outcome, to: 'Newsletter', staffName: by });
      email = m && m.sent ? 'sent' : 'none';
    } catch (_) { email = 'failed'; }
  }
  console.log(`[LeadsPortal] classify: lead ${id} -> ${target} by ${by || 'staff'} (noted ${noted})`);
  return {
    ...out, planRev: r.plan.rev, owner: r.owner,
    next: (r.plan.n && r.plan.n.val) || '', due: (r.plan.n && r.plan.n.due) || '',
    before: r.before, noted, email, words: CW.DEMO[target],
  };
}

module.exports = { classifyOne, io, LOCK_WAIT_MS };
