'use strict';

// A made-up Lead Board and one GET /api/leads, run the way the server runs it (Round 2 Part B, 2026-12-09).
// The route's own text is cut out of src/server.js and run with a fake `app`, so the test answers what the
// server answers — without loading the server. Fixed clock, stubbed board read and notes copy: 0 Monday calls.
// `root` lets a check run the same thing on another copy of the code (the 101eec0 byte pins).

const fs = require('fs');
const path = require('path');
const Module = require('module');

const DAY = 24 * 60 * 60 * 1000, MIN = 60 * 1000;
// Mon 7 Dec 2026, 10:30 am Toronto (EST, UTC−5).
const NOW = Date.parse('2026-12-07T15:30:00Z');
const daysAgo = (n, hour = 10) => new Date(NOW - n * DAY + (hour - 10) * 60 * MIN).toISOString();
const day = (n) => daysAgo(n).slice(0, 10);

const planCell = (o) => JSON.stringify({ v: 1, rev: 1, ...o });
const RED = { u: { val: 'urgent', by: 'Zelda Marker', at: '2026-12-01T15:00:00Z' }, r: { val: 'ready' }, n: { val: 'consultation', due: '2026-12-09' } };
const GREEN = { u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: '2026-12-04' } };
const BLUE = { u: { val: 'standard' }, r: { val: 'future' }, n: { val: 'nurture', due: '2026-12-20' } };
const INFO = { u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: '2026-12-10' } };
const CLOSED = { u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close', by: 'Melanie', at: '2026-12-05T15:00:00Z' },
  c: { reason: 'other', text: 'SECRET CLOSE TEXT', by: 'Melanie', at: '2026-12-05T15:00:00Z' } };

/** The board: every kind of row the list meets. Ids are fixed; nothing here is a real person. */
function board() {
  const L = (id, o) => ({
    id: String(id), fullName: `Person ${id}`, createdAt: daysAgo(2), bookingStatus: 'Not Yet', bookingInvite: '',
    sourceChannel: 'Website', leadOwner: 'Melanie', hasEmail: true, hasPhone: true, priority: 'Medium', leadPlan: '', ...o,
  });
  return [
    L(501, {}),                                                                   // new, not classified
    L(502, { leadPlan: planCell(RED) }),                                          // red
    L(503, { leadPlan: planCell(GREEN), bookingInvite: 'Sent', inviteSentAt: day(3) }),   // green, overdue, invited
    L(504, { leadPlan: planCell(BLUE), bookingInvite: 'Sent', inviteSentAt: day(9) }),    // blue, expired
    L(505, { leadPlan: planCell(INFO) }),                                         // getting information
    L(506, { deadlineDate: '2027-01-02', leadPlan: '' }),                          // forced review, no plan
    L(507, { leadPlan: '{not json' }),                                            // could not read
    L(508, { removalOrder: 'Yes', leadPlan: '{"v":2}' }),                         // could not read + review
    L(509, { outcome: 'Newsletter', leadPlan: planCell(RED) }),                    // No service fit
    L(510, { outcome: 'Webinar', webinar: 'Yes', webinarAt: daysAgo(4) }),        // Future potential
    L(511, { webinar: 'Yes', webinarAt: daysAgo(5) }),                            // the Webinar mark alone
    L(512, { outcome: 'Not Wanted', leadPlan: planCell(RED) }),                    // only under All
    L(513, { leadPlan: planCell(CLOSED) }),                                       // closed (closing is off: open)
    L(514, { outcome: 'Not Wanted', leadPlan: planCell(CLOSED) }),                 // closed then Not Wanted
    L(515, { createdAt: '2026-11-20T15:00:00Z' }),                                // old, never invited, empty cell
    L(516, { createdAt: '2026-11-20T15:00:00Z', leadPlan: planCell({ u: { val: 'standard' } }) }),   // old with a saved plan
    L(517, { createdAt: '2026-11-20T15:00:00Z', deadlineDate: '2026-12-20' }),    // old with a deadline
    L(518, { createdAt: '2026-11-20T15:00:00Z', leadPlan: '{bad' }),              // old, unread cell
    L(519, { createdAt: '2026-11-20T15:00:00Z', bookingInvite: 'Sent', inviteSentAt: '2026-11-21' }),  // old, invited (expired)
    L(520, { createdAt: '2026-12-03T15:00:00Z' }),                                // received after the day
    L(521, { priority: 'Existing Client' }),                                      // an existing client
    L(522, { bookingStatus: 'Booked', bookedSlot: '2026-12-09 10:00' }),          // booked: on Consultations
    L(523, { directConsult: 'New', bookingStatus: 'Booked' }),                    // a direct consultation
    L(524, { fullName: 'Test Lead', createdAt: daysAgo(1) }),                     // an office test record
    L(525, { bookingInvite: 'Sent', inviteSentAt: '', createdAt: daysAgo(20) }),  // undated "Sent"
    L(526, { bookingInvite: 'Invite failed' }),                                   // invite failed: still New
    L(527, { leadOwner: '', priority: '', sourceChannel: '', hasPhone: false, hasEmail: false, fullName: '', name: 'Name Only' }),
  ];
}

/** The notes copy for the board (invites and one reminder). */
function acts() {
  const a = (invites, rem1) => ({ invites, webinars: [], rem: { 1: { claims: rem1 || [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null });
  return {
    503: a([NOW - 3 * DAY], [NOW - 1 * DAY]),
    504: a([NOW - 9 * DAY]),
  };
}

function withEnv(vars, fn) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  const back = () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}

/** The GET /api/leads handler, cut out of <root>/src/server.js and bound to that copy's modules. */
function routeHandler(root) {
  const file = path.join(root, 'src/server.js');
  const src = fs.readFileSync(file, 'utf8');
  const at = src.indexOf("app.get('/api/leads', async");
  if (at < 0) throw new Error('route not found');
  const end = src.indexOf('\n});', at);
  const block = src.slice(at, end + 4);
  const req = Module.createRequire(file);
  let handler = null;
  const app = { get: (p, h) => { if (p === '/api/leads') handler = h; } };
  // eslint-disable-next-line no-new-func
  new Function('app', 'require', 'consultantPortalService', block)(app, req, req('./services/consultantPortalService'));
  return handler;
}

/**
 * One GET /api/leads on the board.
 * @param {object} env   LEAD_QUALIFY / LEADS_GLANCE / LEAD_CLOSE ... (null = unset)
 * @param {{root?:string, list?:object[], acts?:object, onQuery?:Function}} [o]
 * @returns {Promise<{status:number, body:object, text:string, reads:number}>}
 */
async function apiLeads(env, o = {}) {
  const root = o.root || path.join(__dirname, '../..');
  const req = Module.createRequire(path.join(root, 'src/server.js'));
  const portal = req('./services/consultantPortalService');
  const snap = req('./services/leadSnapshot');
  const LS = req('./services/leadStatusService');
  const mondayApi = req('./services/mondayApi');
  const list = o.list || board();
  const A = o.acts || acts();
  return withEnv({ LEAD_QUALIFY: null, LEADS_GLANCE: null, LEAD_CLOSE: null, ...env }, async () => {
    const keep = { leads: snap.leads, copyState: LS.copyState, activityFor: LS.activityFor, now: Date.now, query: mondayApi.query };
    let reads = 0;
    snap.leads = async () => { reads++; return list; };
    LS.copyState = () => ({ at: NOW - 2 * MIN, needsFull: false, capped: false });
    LS.activityFor = (id) => A[String(id)] || null;
    Date.now = () => NOW;
    mondayApi.query = o.onQuery || (async () => { throw new Error('no Monday call may be made'); });
    try {
      portal.invalidateLeadsQueue();
      const handler = routeHandler(root);
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await handler({}, res);
      return { status: res.statusCode, body: res.body, text: JSON.stringify(res.body), reads };
    } finally {
      snap.leads = keep.leads; LS.copyState = keep.copyState; LS.activityFor = keep.activityFor; Date.now = keep.now; mondayApi.query = keep.query;
      if (typeof snap._reset === 'function') snap._reset();
      portal.invalidateLeadsQueue();
    }
  });
}

module.exports = { NOW, DAY, board, acts, apiLeads, routeHandler, withEnv, planCell };
