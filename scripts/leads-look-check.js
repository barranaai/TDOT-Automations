#!/usr/bin/env node
'use strict';

/**
 * The offline look check of the Leads list by category (LEAD_QUALIFY=on) — build spec leads-category-tabs-build-spec-v1,
 * sections 9 and 11.1. NOT part of the app and NOT part of `npm test` (it is not under test/).
 *
 *   node scripts/leads-look-check.js <output folder> [--no-measure] [--chrome <path to a local Chrome>] [--web-font]
 *
 * Run it where the app's packages can be found: in a checkout that has node_modules, or with NODE_PATH pointing at one
 * (a bare git worktree has none — without it the first line you see is "Cannot find module 'axios'").
 *
 * What it does
 *   1. Makes a made-up Lead Board in memory (no real person, no real id) and runs the app's OWN row builder on it
 *      (consultantPortalService.getLeadsQueueAndGlance), so every row is shaped exactly as GET /api/leads sends it.
 *      Two boards: "day one" in the numbers of the real list on the day the switch goes on (1,122 leads: Urgent +
 *      unclear 289, Future potential 40, Getting information 1, Not classified yet 792, three empty cards), and "later"
 *      (some weeks in, closing on: every card has leads, a Closed tab, owners, Not Wanted and Follow-Up leads).
 *   2. Builds the REAL Leads page with the switch on (adminLeads.buildLeadsQueueHTML), takes out everything that would
 *      load from another place, and puts the made-up rows in the page with a stand-in for fetch.
 *   3. Writes self-contained files into the output folder: for each board one page for a desk screen and one page that
 *      shows the same page in two phone-wide frames (390 and 320).
 *   4. When a local Chrome is found (and --no-measure is not given): opens the pages from file:// with every host
 *      unresolvable and a proxy that does not exist, measures them at 1440, 1024, 761, 600, 390 and 320 wide — and the
 *      "at a glance" strip alone at 800, 700 and 601 too — and writes look-check-result.json.
 *      Colours are measured on the cards AND under the panel (the stage buttons, the lines, the group headings, the
 *      words of an empty list — on every tab and with a search that matches nothing), and a stage button's keyboard
 *      ring is checked to be whole (added after the review of 2026-12-10).
 *      The "at a glance" boxes, quieter (answer A2 = B, 2026-12-10): each box's label and number on one line where
 *      the label keeps its least width (8em, or its longest word) beside the number — else the number under the label,
 *      on the left, as on the live strip — the number's size, no overlap, nothing cut off, the box heights, the
 *      keyboard ring and the pressed look whole. The same with other numbers put in through the strip's own setData,
 *      so the app's own code words them (a wait of "1.5 hours" and of "23.9 hours", big numbers, small numbers with
 *      "None"): a label beside its number is 3 lines at most, and on a phone 340 wide and under the four half-width
 *      boxes all have the number under the label (an even row). Each width is also measured WITHOUT the quieter rules
 *      (the constant GLANCE_QUIET_CSS taken out of the page — the page as it was at 482d643), with every set of
 *      numbers: the strip is never taller than without the rules, and the script prints how many px shorter the strip
 *      is and how much higher the first lead sits. (Added after the look review of 2026-12-10: the label's least
 *      width, the sets, 600 wide, the strip-only widths.)
 *
 * What it never does: it never reaches the network (http, https, sockets, DNS and fetch are refused in this process,
 * and the browser is started with every host unresolvable), never reads a .env file (dotenv is replaced by a stand-in
 * before any app module loads), never starts src/server.js (loading it is refused), never writes outside the output
 * folder, never reads or changes a real lead.
 *
 * Not possible offline — look at these on the real page: Safari / iOS, Firefox, a real screen reader, and the web font
 * (the page loads Inter from Google Fonts; these files show the fallback font unless --web-font is given, which keeps
 * the page's own font line so a browser that is online shows Inter).
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

// ── 1. The guards — before any module of the app loads ─────────────────────────────────────────────────────────
const realLoad = Module._load;
Module._load = function guardedLoad(request, parent) {
  if (request === 'dotenv' || String(request).indexOf('dotenv/') === 0) return { config() { return { parsed: {} }; } };   // no .env is ever read
  let file = '';
  try { file = Module._resolveFilename(request, parent); } catch (e) { file = ''; }
  if (file === SERVER) throw new Error('leads-look-check: this script never starts the server');
  return realLoad.apply(this, arguments);
};
function noNet(what) { return function refused() { throw new Error('leads-look-check: no network here — refused ' + what); }; }
for (const m of ['http', 'https', 'http2']) { const x = require(m); for (const k of ['request', 'get', 'connect']) if (typeof x[k] === 'function') x[k] = noNet(m + '.' + k); }
{
  const net = require('net'), tls = require('tls'), dns = require('dns');
  net.connect = net.createConnection = noNet('net.connect');
  net.Socket.prototype.connect = noNet('a socket');
  tls.connect = noNet('tls.connect');
  for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6']) { dns[k] = noNet('dns.' + k); if (dns.promises) dns.promises[k] = noNet('dns.' + k); }
  globalThis.fetch = function refusedFetch() { return Promise.reject(new Error('leads-look-check: no network here — refused fetch')); };
}

// ── 2. The command line ───────────────────────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const valueOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const OUT_ARG = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--chrome');
if (!OUT_ARG) {
  console.error('Usage: node scripts/leads-look-check.js <output folder> [--no-measure] [--chrome <path>] [--web-font]');
  process.exit(2);
}
const OUT = path.resolve(OUT_ARG);

// ── 3. Made-up settings: every value the app's config asks for is a stand-in (nothing here is a real key or id) ──
Object.assign(process.env, {
  MONDAY_API_KEY: 'look-check-made-up', MONDAY_CLIENT_MASTER_BOARD_ID: '1', MONDAY_TEMPLATE_BOARD_ID: '2', MONDAY_EXECUTION_BOARD_ID: '3',
  MONDAY_QUESTIONNAIRE_TEMPLATE_BOARD_ID: '4', MONDAY_QUESTIONNAIRE_EXECUTION_BOARD_ID: '5', MONDAY_LEAD_BOARD_ID: '6',
});
for (const k of ['BOOKING_REMINDER_3', 'BOOKING_REMINDER_3_FROM', 'LEAD_SHEET_OWNERS', 'LEAD_CLOSE']) delete process.env[k];
process.env.LEAD_QUALIFY = 'on';
process.env.LEADS_GLANCE = 'on';

/** Run fn with the app's start-up chatter (settings that are not set here) kept off the screen. */
function quiet(fn) {
  const keep = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = function () {};
  const back = () => Object.assign(console, keep);
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.then((v) => { back(); return v; }, (e) => { back(); throw e; });
  back();
  return out;
}

// ── 4. The made-up boards ─────────────────────────────────────────────────────────────────────────────────────
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const dayOf = (daysAgo) => iso(daysAgo).slice(0, 10);
const SOURCES = ['Website', 'Website', 'Website', 'Google', 'Client Referral', 'Instagram', 'Walk-in', 'Facebook'];
const STAFF = ['Staff One', 'Staff Two', 'Staff Three'];
const SERVICES = ['Express Entry', 'Study Permit', 'Visitor Visa', 'Spousal Sponsorship', 'Work Permit', 'Super Visa'];
const cell = (o) => JSON.stringify({ v: 1, rev: 1, ...o });
const PLAN = {
  red: () => cell({ u: { val: 'urgent', by: STAFF[0], at: iso(2) }, r: { val: 'ready' }, n: { val: 'consultation', due: dayOf(-2) } }),
  redDue: () => cell({ u: { val: 'urgent', by: STAFF[0], at: iso(4) }, r: { val: 'ready' }, n: { val: 'direct', due: dayOf(1) } }),
  green: () => cell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: dayOf(-5) } }),
  greenDue: () => cell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: dayOf(0) } }),
  blue: () => cell({ u: { val: 'standard' }, r: { val: 'future' }, n: { val: 'nurture', due: dayOf(-20) } }),
  info: () => cell({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: dayOf(-3) } }),
  picked: () => cell({ u: { val: 'review', by: STAFF[1], at: iso(3) }, r: { val: 'info' }, n: { val: 'assess', due: dayOf(-6) } }),
  closed: (reason) => cell({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close', by: STAFF[1], at: iso(3) }, c: { reason, text: '', by: STAFF[1], at: iso(3) } }),
};

/** Other numbers for the "at a glance" boxes. They are put in through the strip's own setData, so the app's own code
    words them (leadsGlanceUi: a wait is "1.5 hours" / "12.5 days", a count is String(n) — "1234", never "1,234", and no
    urgent lead waiting is "None"). `shows` = what the box must then show. */
const HOUR = 60 * 60 * 1000;
const GLANCE_SETS = [
  { name: 'a wait of "1.5 hours"', set: { firstInviteMedianMs: 1.5 * HOUR }, shows: { E: '1.5 hours' } },
  { name: 'a wait of "23.9 hours"', set: { firstInviteMedianMs: 23.9 * HOUR }, shows: { E: '23.9 hours' } },
  { name: 'big numbers', set: { newLeads: 1234, urgentNoInvite: 128, expiredRecent: 416, consultsWeek: 12, firstInviteMedianMs: 12.5 * DAY }, shows: { A: '1234', B: '128', C: '416', D: '12', E: '12.5 days' } },
  { name: 'small numbers', set: { newLeads: 5, urgentNoInvite: 0, expiredRecent: 0, consultsWeek: 0 }, shows: { A: '5', B: 'None', C: '0', D: '0' } },
];
const OWN_NUMBERS = 'the board\'s own numbers';

/** One board: { leads, acts }. add(n, stage, fields) makes n made-up leads at that booking stage. */
function makeBoard(fill) {
  const leads = [], acts = {};
  let n = 0;
  const act = (invites, r1, r2) => ({ invites, webinars: [], rem: { 1: { claims: r1 || [], fails: [], copies: [] }, 2: { claims: r2 || [], fails: [], copies: [] } }, remark: null });
  function add(count, stage, fields) {
    for (let i = 0; i < count; i++) {
      n++;
      const id = String(9000000 + n);
      const more = typeof fields === 'function' ? fields(i) : (fields || {});
      const lead = { id, fullName: 'Made-up Lead ' + n, createdAt: iso(1 + (n % 9) + (i % 4) / 4), bookingStatus: 'Not Yet', bookingInvite: '', sourceChannel: SOURCES[n % SOURCES.length],
        leadOwner: STAFF[n % STAFF.length], hasEmail: n % 23 !== 0, hasPhone: true, priority: 'Medium', caseTypeInterest: SERVICES[n % SERVICES.length], leadPlan: '' };
      if (stage !== 'new') {
        // the invite went out this many days ago: Invite sent 1, 1st reminder 3, 2nd reminder 6, Expired 8 to 47
        const ago = stage === 'invite' ? 1 : stage === 'reminder1' ? 3 : stage === 'reminder2' ? 6 : 8 + (i % 40);
        lead.createdAt = iso(ago + 1 + (n % 5));
        lead.bookingInvite = 'Sent';
        lead.inviteSentAt = dayOf(ago);
        acts[id] = act([NOW - ago * DAY], stage === 'reminder1' || stage === 'reminder2' ? [NOW - (ago - 2) * DAY] : [], stage === 'reminder2' ? [NOW - 1 * DAY] : []);
      }
      leads.push(Object.assign(lead, more));
    }
  }
  fill(add);
  return { leads, acts };
}

/** An automatic review is open (a deadline date, a removal order): with nothing saved the lead is under Urgent + unclear. */
const review = (i) => (i % 7 === 3 ? { removalOrder: 'Yes' } : { deadlineDate: dayOf(-(5 + (i % 20))) });

const BOARDS = {
  // The list on the day the switch goes on (build spec 2.3 and 11.1): nothing classified yet.
  'day-one': {
    words: 'Day one — the real list\'s numbers on the day the switch goes on (nothing classified yet)',
    env: { LEAD_CLOSE: null, LEAD_SHEET_OWNERS: null },
    board: () => makeBoard((add) => {
      add(193, 'new', review); add(6, 'invite', review); add(90, 'expired', review);                    // Urgent + unclear 289
      add(40, 'new', (i) => ({ outcome: 'Webinar', webinar: 'Yes', webinarAt: iso(3 + (i % 5)) }));        // Future potential 40
      add(1, 'new', { leadPlan: PLAN.info() });                                                           // Getting information 1
      add(403, 'new'); add(18, 'invite'); add(2, 'reminder2'); add(369, 'expired');                       // Not classified yet 792
    }),
    want: { 'urgent-ready': 0, 'urgent-unclear': 289, 'standard-ready': 0, future: 40, 'no-fit': 0, none: 792, 'getting-info': 1, '': 1122 },
    wantStages: { new: 637, invite: 24, reminder1: 0, reminder2: 2, expired: 459 },
  },
  // Some weeks in, closing on: every card has leads; a Closed tab; owners; Not Wanted and Follow-Up leads.
  later: {
    words: 'Later — some weeks in, closing on: every card has leads, Closed after All, owners set',
    env: { LEAD_CLOSE: 'on', LEAD_SHEET_OWNERS: 'urgent-ready=Staff One; urgent-unclear=Staff One, Staff Two; standard-ready=Staff Two; future=Staff Three; no-fit=Staff Three' },
    board: () => makeBoard((add) => {
      add(7, 'new', { leadPlan: PLAN.red() }); add(3, 'invite', { leadPlan: PLAN.redDue() }); add(2, 'reminder1', { leadPlan: PLAN.red() });
      add(20, 'new', review); add(6, 'new', { leadPlan: PLAN.picked() }); add(5, 'invite', review); add(4, 'expired', review);
      add(22, 'new', { leadPlan: PLAN.green() }); add(9, 'invite', { leadPlan: PLAN.greenDue() }); add(6, 'reminder2', { leadPlan: PLAN.green() }); add(11, 'expired', { leadPlan: PLAN.green() });
      add(30, 'new', { leadPlan: PLAN.blue() }); add(12, 'new', (i) => ({ outcome: 'Webinar', webinar: 'Yes', webinarAt: iso(2 + (i % 6)) })); add(18, 'expired', { leadPlan: PLAN.blue() });
      add(14, 'new', { outcome: 'Newsletter' }); add(11, 'expired', { outcome: 'Newsletter' });
      add(14, 'new', { leadPlan: PLAN.info() }); add(6, 'invite', { leadPlan: PLAN.info() });
      add(180, 'new'); add(14, 'invite'); add(5, 'reminder1'); add(3, 'reminder2'); add(92, 'expired');
      add(6, 'new', { outcome: 'Follow-Up' });                                    // no card of its own: under Not classified yet with no plan
      add(4, 'new', { outcome: 'Not Wanted' }); add(1, 'expired', { outcome: 'Not Wanted' });             // under All only
      add(2, 'new', { leadPlan: PLAN.closed('not-viable') }); add(3, 'expired', { leadPlan: PLAN.closed('other') }); add(2, 'expired', { leadPlan: PLAN.closed('not-viable') });
    }),
  },
};

/** GET /api/leads for a made-up board, by the app's own row builder (the route only wraps this call). */
async function apiAnswer(b) {
  const portal = require(path.join(ROOT, 'src/services/consultantPortalService'));
  const snap = require(path.join(ROOT, 'src/services/leadSnapshot'));
  const LS = require(path.join(ROOT, 'src/services/leadStatusService'));
  const mondayApi = require(path.join(ROOT, 'src/services/mondayApi'));
  const keep = { leads: snap.leads, copyState: LS.copyState, activityFor: LS.activityFor, query: mondayApi.query };
  snap.leads = async () => b.leads;
  LS.copyState = () => ({ at: NOW - 2 * 60 * 1000, needsFull: false, capped: false });
  LS.activityFor = (id) => b.acts[String(id)] || null;
  mondayApi.query = async () => { throw new Error('leads-look-check: no Monday call may be made'); };
  try {
    portal.invalidateLeadsQueue();
    const { rows, glance } = await portal.getLeadsQueueAndGlance();
    return { leads: rows, glance: glance || null, leadQualify: 'on' };
  } finally {
    Object.assign(snap, { leads: keep.leads }); LS.copyState = keep.copyState; LS.activityFor = keep.activityFor; mondayApi.query = keep.query;
    if (typeof snap._reset === 'function') snap._reset();
    portal.invalidateLeadsQueue();
  }
}

/** The numbers the page must show: per category (All = every lead not kept apart) and per stage under All. */
function countsOf(leads) {
  const homes = {}, stages = {};
  let all = 0;
  for (const r of leads) {
    homes[r.home] = (homes[r.home] || 0) + 1;
    if (r.home !== 'closed') { all++; stages[r.phase] = (stages[r.phase] || 0) + 1; }
  }
  return { homes, stages, all };
}

// ── 5. The page, made to stand alone ──────────────────────────────────────────────────────────────────────────
const inScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => (c.charCodeAt(0) === 0x2028 ? '\\u2028' : '\\u2029'));

/** The stand-in the page gets instead of the network: the made-up rows for /api/leads; Export says what it would send;
    every other request simply never answers. The sign-in value is a made-up word, only so the page does not leave. */
function standIn(data, label) {
  return '<script>/* leads-look-check: made-up data, no network */\n'
    + 'window.LOOK_ERRORS=[]; window.addEventListener("error",function(e){ window.LOOK_ERRORS.push(String(e.message)+" @"+e.lineno+":"+e.colno); });\n'
    + '(function(){ var mem={}; try{ sessionStorage.setItem("tdot_admin_key","look-check"); }catch(e){ var st={ getItem:function(k){ return Object.prototype.hasOwnProperty.call(mem,k)?mem[k]:null; }, setItem:function(k,v){ mem[k]=String(v); }, removeItem:function(k){ delete mem[k]; } };'
    + ' st.setItem("tdot_admin_key","look-check"); try{ Object.defineProperty(window,"sessionStorage",{ value:st }); Object.defineProperty(window,"localStorage",{ value:st }); }catch(e2){} } })();\n'
    + 'var LOOK_DATA=' + inScript(data) + ';\n'
    + 'window.fetch=function(u,o){ u=String(u);\n'
    + '  if(u==="/api/leads") return new Promise(function(ok){ setTimeout(function(){ ok({ ok:true, status:200, json:function(){ return Promise.resolve(LOOK_DATA); } }); }, 60); });\n'
    + '  if(u==="/api/leads/export"){ var b={}; try{ b=JSON.parse(o.body); }catch(e){} window.LOOK_EXPORT=b; return Promise.reject(new Error("Look check: no file is made here. The real page would send "+(b.ids||[]).length+" leads, named \\""+String(b.tab||"")+"\\".")); }\n'
    + '  return new Promise(function(){}); };\n'
    + '</script>\n'
    + '<style>#look-check-tag{position:fixed;right:8px;bottom:8px;z-index:99999;background:#111827;color:#fff;font:11px/1.3 system-ui,sans-serif;padding:4px 8px;border-radius:6px;opacity:.85;pointer-events:none;max-width:70vw}@media print{#look-check-tag{display:none}}</style>';
}

function standAlone(html, data, label, keepFont) {
  let out = html.replace(/<link\b[^>]*>/gi, '').replace(/<img\b[^>]*\bsrc="https?:[^"]*"[^>]*>/gi, '').replace(/<script\b[^>]*\bsrc="[^"]*"[^>]*><\/script>/gi, '');
  if (!keepFont) out = out.replace(/@import\s+url\([^)]*\)\s*;/g, '');
  if (!out.includes('<head>') || !out.includes('</body>')) throw new Error('leads-look-check: the page has no <head> or </body>');
  out = out.replace('<head>', () => '<head>' + standIn(data, label));
  out = out.replace('</body>', () => '<div id="look-check-tag">Look check · made-up leads, nobody real · ' + label + (keepFont ? '' : ' · fallback font') + ' · links and Export do not work here</div></body>');
  return out;
}

/** One page that shows `page` in frames of the given sizes (a media query inside a frame follows the frame's width). */
function framesPage(page, title, frames, probe) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + '</title>'
    + '<style>body{margin:0;padding:16px;background:#e5e7eb;font:14px/1.4 system-ui,sans-serif;color:#111827}h1{font-size:16px;margin:0 0 4px}p{margin:0 0 14px;color:#374151}'
    + '.frames{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}figure{margin:0}figcaption{font-weight:700;margin:0 0 6px}iframe{border:1px solid #9ca3af;background:#fff;display:block}</style></head><body>'
    + '<h1>' + title + '</h1><p>The same page in phone-wide frames. Made-up leads, nobody real. Scroll inside a frame.</p><div class="frames">'
    + frames.map((f) => '<figure><figcaption>' + f.w + ' wide</figcaption><iframe data-w="' + f.w + '" width="' + f.w + '" height="' + f.h + '" title="The Leads page, ' + f.w + ' wide"></iframe></figure>').join('')
    + '</div><script>var PAGE=' + inScript(page + (probe || '')) + '; Array.prototype.forEach.call(document.querySelectorAll("iframe"),function(f){ f.srcdoc=PAGE; });</script></body></html>';
}

// ── 6. The measurements (run inside the page, in a local headless Chrome with every host unresolvable) ─────────
/* eslint-disable no-var */
/** Runs INSIDE the page. Writes what it measured into the parent page as <pre id="look-result">. Plain old JavaScript. */
function probe(want, mode, sets) {
  var R = { w: window.innerWidth, h: window.innerHeight, checks: [], notes: {} };
  function $(s) { return document.querySelector(s); }
  function $$(s) { return Array.prototype.slice.call(document.querySelectorAll(s)); }
  function rect(el) { var r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; }
  function wait(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
  function txt(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }
  function tab(q) { return $$('#q-cat button').filter(function (x) { return x.getAttribute('data-quick') === q; })[0]; }
  function tabN(q) { return Number(txt(tab(q).querySelector('.lt-tab-n'))); }
  function check(name, ok, got) { R.checks.push({ name: name, ok: !!ok, got: got }); }
  function rgb(c) { var m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return null; var p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; }
  function over(f, b) { return { r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 }; }
  function lum(c) { var v = [c.r, c.g, c.b].map(function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; }
  function ratio(f, b) { var a = lum(f), c = lum(b); return (Math.max(a, c) + 0.05) / (Math.min(a, c) + 0.05); }
  function bgOf(el) { var out = { r: 255, g: 255, b: 255, a: 1 }, chain = []; for (var e = el; e; e = e.parentElement) chain.unshift(e); chain.forEach(function (e) { var c = rgb(getComputedStyle(e).backgroundColor); if (c && c.a > 0) out = over(c, out); }); return out; }
  function done() { var pre = parent.document.createElement('pre'); pre.id = 'look-result'; pre.textContent = JSON.stringify(R); parent.document.body.appendChild(pre); }
  function r1(v) { return Math.round(v * 10) / 10; }
  /** The "at a glance" strip as it is drawn now: its height, each box's height, where the label and the number sit. */
  function glanceLook() {
    var strip = $('#lg-strip'), grid = $('#lg-strip .lg-grid');
    if (!strip || strip.hidden || !grid) return null;
    /* the strip's height as it is SEEN: from its top to the bottom of its lowest box. (The strip's own box is no measure:
       without the quieter rules its grid ends 10px under the last row and takes them back with a margin of -10px.) */
    var stop = strip.getBoundingClientRect().top, low = $$('#lg-strip .lg-box').reduce(function (m, b) { return Math.max(m, b.getBoundingClientRect().bottom); }, stop);
    var out = { strip: r1(low - stop), boxes: [] };
    $$('#lg-strip .lg-box').forEach(function (b) {
      var l = b.querySelector('.lg-l'), n = b.querySelector('.lg-n'), br = b.getBoundingClientRect(), nr = n.getBoundingClientRect(), ncs = getComputedStyle(n), bcs = getComputedStyle(b);
      var lr = document.createRange(); lr.selectNodeContents(l);
      var words = Array.prototype.slice.call(lr.getClientRects()).filter(function (q) { return q.width > 0; });
      var nrg = document.createRange(); nrg.selectNodeContents(n);
      var numLines = Object.keys(Array.prototype.slice.call(nrg.getClientRects()).reduce(function (m, q) { m[Math.round(q.top)] = 1; return m; }, {})).length;
      var first = words[0];
      /* the narrowest the label can be: its longest word (a copy of the label, out of the flow, measured and taken away) */
      var copy = l.cloneNode(true); copy.style.cssText = 'position:absolute; left:0; top:0; visibility:hidden; width:min-content;'; b.appendChild(copy);
      var word = copy.getBoundingClientRect().width; b.removeChild(copy);
      var room = b.clientWidth - parseFloat(bcs.paddingLeft) - parseFloat(bcs.paddingRight), gap = parseFloat(bcs.columnGap) || 0;
      /* the least width the label keeps beside its number: what the rules give it (flex-basis: 8em; 100% where the number
         always sits under it), or its longest word when that is wider */
      var basis = getComputedStyle(l).flexBasis, least = Math.max(word, basis.slice(-2) === 'px' ? parseFloat(basis) : basis.slice(-1) === '%' ? room * parseFloat(basis) / 100 : 0);
      var inL = br.left + parseFloat(bcs.borderLeftWidth) + parseFloat(bcs.paddingLeft), inR = br.right - parseFloat(bcs.borderRightWidth) - parseFloat(bcs.paddingRight);
      var kids = Array.prototype.slice.call(b.children).map(function (k) { return k.getBoundingClientRect(); });
      out.boxes.push({ id: b.getAttribute('data-lg'), w: r1(br.width), h: r1(br.height), label: txt(l), number: txt(n),
        labelLines: Object.keys(words.reduce(function (m, q) { m[Math.round(q.top)] = 1; return m; }, {})).length,
        numberPx: ncs.fontSize, tabular: /tabular-nums/.test(ncs.fontVariantNumeric), numberLines: numLines, numberW: r1(nr.width),
        /* one line: the number starts at or after the end of the label's first line, and the two share that line's height */
        sameLine: !!first && nr.top < first.bottom && nr.bottom > first.top && nr.left >= first.right - 0.5,
        fits: least + gap + nr.width <= room + 0.5, spare: r1(room - least - gap - nr.width), longestWord: r1(word), least: r1(least), room: r1(room),
        numberFromLeft: r1(nr.left - inL), numberFromRight: r1(inR - nr.right),
        overlap: words.some(function (q) { return q.left < nr.right - 0.5 && q.right > nr.left + 0.5 && q.top < nr.bottom - 0.5 && q.bottom > nr.top + 0.5; }),
        cut: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1 || kids.some(function (q) { return q.left < br.left - 0.5 || q.right > br.right + 0.5 || q.top < br.top - 0.5 || q.bottom > br.bottom + 0.5; }),
        pressed: b.classList.contains('on') });
    });
    var row = $('#qbody tr.row'), cat = $('#q-cat');
    out.panelTop = cat ? Math.round(cat.getBoundingClientRect().top + window.scrollY) : null;
    out.stripBottom = Math.round(low + window.scrollY);
    out.firstLead = row ? Math.round(row.getBoundingClientRect().top + window.scrollY) : null;
    out.sideways = [document.documentElement.scrollWidth, window.innerWidth];
    return out;
  }
  (async function () {
    try {
      for (var i = 0; i < 200 && !$$('#qbody tr.lql-grp').length; i++) await wait(50);
      for (var gi = 0; gi < 40 && !$$('#lg-strip .lg-box').length; gi++) await wait(50);
      /* at a glance — measured first, before anything is pressed. mode "strip": only this (the page without the quieter rules) */
      var GL = glanceLook();
      R.notes.glance = GL;
      /* the same with other numbers put in — through the strip's own setData, so the app's own code words them; the
         made-up boards' own numbers are three digits at most and a wait in whole days */
      var LOOKS = [{ name: want.ownNumbers, look: GL }], drawnBad = [];
      if (GL && window.LeadsGlance && window.LOOK_DATA.glance) {
        for (var si = 0; si < sets.length; si++) {
          var g2 = JSON.parse(JSON.stringify(window.LOOK_DATA.glance));
          for (var gk in sets[si].set) g2[gk] = sets[si].set[gk];
          window.LeadsGlance.setData(g2); await wait(30);
          var sl = glanceLook();
          for (var ek in sets[si].shows) { var eb = sl.boxes.filter(function (b) { return b.id === ek; })[0]; if (!eb || eb.number !== sets[si].shows[ek]) drawnBad.push(sets[si].name + ': box ' + ek + ' shows "' + (eb && eb.number) + '", not "' + sets[si].shows[ek] + '"'); }
          LOOKS.push({ name: sets[si].name, look: sl });
        }
        window.LeadsGlance.setData(window.LOOK_DATA.glance); await wait(30);
      }
      R.notes.glanceSets = LOOKS.slice(1);
      if (mode === 'strip') { check('the at-a-glance strip is on the page, with every set of numbers', !!GL && GL.boxes.length === 5 && LOOKS.length === sets.length + 1 && drawnBad.length === 0, [GL && GL.boxes.length, LOOKS.length, drawnBad]); done(); return; }
      check('at a glance: five boxes, above the panel', !!GL && GL.boxes.length === 5 && GL.stripBottom <= GL.panelTop, GL && [GL.boxes.length, GL.stripBottom, GL.panelTop]);
      if (GL) {
        var gbad = function (f) { return GL.boxes.filter(f).map(function (b) { return b.id + ' "' + b.number + '" ' + b.numberPx + ' lines ' + b.numberLines + ' label lines ' + b.labelLines + ' word ' + b.longestWord + ' + number ' + b.numberW + ' in ' + b.room; }); };
        check('at a glance: every number is 17px, in tabular figures and on one line (never split)', gbad(function (b) { return b.numberPx !== '17px' || !b.tabular || b.numberLines !== 1; }).length === 0, GL.boxes.map(function (b) { return [b.id, b.number, b.numberPx, b.tabular, b.numberLines]; }));
        R.notes.glanceNumberOnItsOwnLine = gbad(function (b) { return !b.sameLine; });
        if (R.w >= 360) check('at a glance, 360 wide and more, the board\'s own numbers: boxes A, B, C and D have label and number on one line',
          gbad(function (b) { return b.id !== 'E' && !b.sameLine; }).length === 0, R.notes.glanceNumberOnItsOwnLine);
        check('at a glance: no label overlaps its number; nothing is cut off or outside its box', gbad(function (b) { return b.overlap || b.cut; }).length === 0, gbad(function (b) { return b.overlap || b.cut; }));
        check('at a glance: every box is 44px tall or more', GL.boxes.every(function (b) { return b.h >= 44; }), GL.boxes.map(function (b) { return b.h; }));
        /* with every set of numbers — the board's own, a wait in hours ("1.5 hours", "23.9 hours"), big numbers ("1234",
           "128", "416", "12", "12.5 days") and small ones ("5", "None", "0", "0") */
        var each = function (f) {
          var out = [];
          LOOKS.forEach(function (L) { L.look.boxes.forEach(function (b) { if (f(b)) out.push(L.name + ': ' + b.id + ' "' + b.number + '" ' + (b.sameLine ? 'beside' : 'under') + ' a label of ' + b.labelLines + ' lines — least ' + b.least + ' + number ' + b.numberW + ' in ' + b.room + ', number ' + b.numberFromLeft + ' from the left and ' + b.numberFromRight + ' from the right'); }); });
          return out;
        };
        check('at a glance: the strip drew every set of numbers put in, worded by the app\'s own code', LOOKS.length === sets.length + 1 && drawnBad.length === 0, drawnBad.length ? drawnBad : LOOKS.map(function (L) { return L.name + ': ' + L.look.boxes.map(function (b) { return b.number; }).join(' / '); }));
        var splitBad = each(function (b) { return b.numberLines !== 1 || b.overlap || b.cut || b.longestWord > b.room + 0.5 || b.h < 44; }).concat(LOOKS.filter(function (L) { return L.look.sideways[0] > L.look.sideways[1]; }).map(function (L) { return L.name + ': the page scrolls sideways'; }));
        check('at a glance, with every set of numbers: the number never splits, nothing overlaps, nothing is cut off, every box is 44px tall or more, the page does not scroll sideways', splitBad.length === 0, splitBad);
        var tall = each(function (b) { return b.sameLine && b.labelLines > 3; });
        R.notes.glanceLabelLines = LOOKS.map(function (L) { return L.name + ': ' + L.look.boxes.map(function (b) { return b.id + ' ' + b.labelLines + (b.sameLine ? '' : ' (number under)'); }).join(', '); });
        check('at a glance, with every set of numbers: a label beside its number is 3 lines at most (never a word a line)', tall.length === 0, tall.length ? tall : R.notes.glanceLabelLines);
        /* within 1px of the edge either place is right (a font drawn a hair wider must not fail the check) */
        var place = each(function (b) { return (Math.abs(b.spare) >= 1 && b.sameLine !== b.fits) || (b.sameLine ? Math.abs(b.numberFromRight) > 1 : Math.abs(b.numberFromLeft) > 1); });
        check('at a glance, with every set of numbers: label and number share the first line — the number at the box\'s right — exactly where the label keeps its least width (8em, or its longest word) beside the number; where it cannot, the number sits under the label, on the left, as on the live strip', place.length === 0, place);
        if (R.w <= 340) {
          var uneven = each(function (b) { return b.id === 'E' ? !b.sameLine : b.sameLine; });
          check('at a glance, 340 wide and under, with every set of numbers: the four half-width boxes all have the number under the label (an even row); the full-width box has label and number on one line', uneven.length === 0, uneven);
        }
        if (mode === 'glance') { check('no script error on the page', window.LOOK_ERRORS.length === 0, window.LOOK_ERRORS); done(); return; }
        /* keyboard focus on each box that can be pressed: the whole ring shows — nothing that cuts off is nearer than the
           ring reaches, the window's edge is not nearer, and the ring does not run into the next box */
        var ringBad = [], ringSeen = [], gboxes = $$('#lg-strip .lg-box');
        var gfocus = $$('#lg-strip button.lg-box, #lg-strip a.lg-box');
        for (var fi = 0; fi < gfocus.length; fi++) {
          var gb = gfocus[fi]; gb.focus(); await wait(20);
          var gcs = getComputedStyle(gb), gv = gb.matches(':focus-visible'), reachG = gv && gcs.outlineStyle !== 'none' ? parseFloat(gcs.outlineWidth) + parseFloat(gcs.outlineOffset) : null;
          var gr = gb.getBoundingClientRect(), gid = gb.getAttribute('data-lg'), why = [];
          if (reachG == null || parseFloat(gcs.outlineWidth) < 2) why.push('no ring');
          else {
            for (var anc = gb.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
              var acs = getComputedStyle(anc);
              if (acs.overflowX === 'visible' && acs.overflowY === 'visible') continue;
              var ar = anc.getBoundingClientRect();
              if (gr.left - ar.left < reachG - 0.5 || ar.right - gr.right < reachG - 0.5 || gr.top - ar.top < reachG - 0.5 || ar.bottom - gr.bottom < reachG - 0.5) why.push('cut off by ' + nameOf(anc));
            }
            if (gr.left < reachG - 0.5 || window.innerWidth - gr.right < reachG - 0.5) why.push('cut off by the window\'s edge');
            gboxes.forEach(function (o) {
              if (o === gb) return;
              var q = o.getBoundingClientRect(), dx = Math.max(q.left - gr.right, gr.left - q.right, 0), dy = Math.max(q.top - gr.bottom, gr.top - q.bottom, 0);
              if (Math.max(dx, dy) < reachG - 0.5) why.push('runs into box ' + o.getAttribute('data-lg'));
            });
            var gring = rgb(gcs.outlineColor), gpage = bgOf(gb.parentElement);
            if (gring && ratio(over(gring, gpage), gpage) < 3) why.push('ring colour ' + r1(ratio(over(gring, gpage), gpage)) + ' to 1 on the page');
          }
          ringSeen.push(gid + ': ' + gcs.outlineStyle + ' ' + gcs.outlineWidth + ', offset ' + gcs.outlineOffset + (why.length ? ' — ' + why.join(', ') : ''));
          if (why.length) ringBad.push(gid + ': ' + why.join(', '));
          gb.blur();
        }
        R.notes.glanceFocusRing = ringSeen;
        check('at a glance: keyboard focus on a box shows the whole ring (2px, 2px clear of the box, not cut off, not run into the next box)', gfocus.length >= 1 && ringBad.length === 0, ringBad.length ? ringBad : ringSeen);
      }
      var phone = R.w <= 760, CARDS = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit'], SMALL = ['none', 'getting-info', ''];
      var cards = CARDS.map(tab), small = SMALL.map(tab), panel = rect($('#q-cat'));
      /* the numbers on the cards and the small buttons are the made-up board's own */
      var nums = {}; CARDS.concat(SMALL).forEach(function (q) { nums[q] = tabN(q); });
      check('the card and button numbers are the board\'s', CARDS.concat(SMALL).every(function (q) { return nums[q] === (want.homes[q] || 0) || (q === '' && nums[q] === want.all); }), nums);
      check('All is chosen on a first visit', $$('#q-cat button.active').length === 1 && $$('#q-cat button.active')[0] === tab(''), $$('#q-cat button.active').map(function (b) { return b.getAttribute('data-quick'); }));
      var first = $$('#qbody tr.lql-grp').filter(function (t) { return !t.classList.contains('zero'); })[0];
      check('only the first stage with leads is open', $$('#qbody tr.lql-grp.open').length === 1 && $$('#qbody tr.lql-grp.open')[0] === first, $$('#qbody tr.lql-grp.open').map(function (t) { return t.getAttribute('data-gk'); }));
      R.notes.stageButtons = $$('#q-stage button').map(txt);
      check('the stage buttons carry the stage numbers and end in All stages', R.notes.stageButtons.length >= 6 && /^All stages /.test(R.notes.stageButtons[R.notes.stageButtons.length - 1]), R.notes.stageButtons);
      /* the cards: in a row on a desk, two to a row with the fifth full width on a phone; nothing outside the panel */
      var tops = cards.map(function (c) { return rect(c).t; }), rowsOf = Object.keys(tops.reduce(function (m, t) { m[t] = 1; return m; }, {})).length;
      check(phone ? 'cards two to a row, the fifth full width' : 'five cards in one row', phone ? (rowsOf === 3 && rect(cards[4]).w > rect(cards[0]).w * 1.8) : rowsOf === 1, { tops: tops, widths: cards.map(function (c) { return rect(c).w; }) });
      check('every card and small button is inside the panel', cards.concat(small).every(function (c) { var r = rect(c); return r.l >= panel.l && r.r <= panel.r && r.t >= panel.t && r.b <= panel.b; }), panel);
      check('no card text is cut off', cards.concat(small).every(function (c) { return c.scrollWidth <= c.clientWidth + 1 && c.scrollHeight <= c.clientHeight + 1; }), cards.concat(small).map(function (c) { return [c.scrollWidth, c.clientWidth, c.scrollHeight, c.clientHeight]; }));
      check('the page does not scroll sideways', document.documentElement.scrollWidth <= window.innerWidth, [document.documentElement.scrollWidth, window.innerWidth]);
      if (phone) check('small buttons, stage buttons and group headings that can be pressed are 44px tall or more', small.concat($$('#q-stage button')).concat($$('#qbody .lql-grp-b')).every(function (b) { return b.disabled || rect(b).h >= 44; }),   /* an empty stage's heading cannot be pressed: it may be lower */
        { small: small.map(function (b) { return rect(b).h; }), stage: $$('#q-stage button').map(function (b) { return rect(b).h; }), heads: $$('#qbody .lql-grp-b').map(function (b) { return rect(b).h; }) });
      /* colours: every word on a card against what is behind it (4.5 to 1), the chosen edge against the panel (3 to 1) */
      var low = [];
      function pair(what, fg, bg, need) { var f = rgb(fg); if (!f) return; var r = ratio(over(f, bg), bg); if (r < need) low.push({ what: what, ratio: Math.round(r * 100) / 100, need: need }); }
      function colours(state) {
        pair(state + ': caption', getComputedStyle($('#q-cat'), '::before').color, bgOf($('#q-cat')), 4.5);
        $$('#q-cat .lt-tab').forEach(function (t) {
          var q = (t.getAttribute('data-quick') || 'all') + (t.classList.contains('active') ? ' (chosen)' : ''), bg = bgOf(t), n = t.querySelector('.lt-tab-n'), a = getComputedStyle(t, '::after');
          pair(state + ': ' + q + ' name', getComputedStyle(t).color, bg, 4.5);
          pair(state + ': ' + q + ' number', getComputedStyle(n).color, bgOf(n), 4.5);
          if (a.content && a.content !== 'none' && a.content !== '""') pair(state + ': ' + q + ' chart line', a.color, bg, 4.5);
        });
      }
      colours('All chosen');
      /* the words UNDER the panel — the stage buttons, the lines, the group headings, the words of an empty list: each
         element's own words against what is behind them, 4.5 to 1 (added after review 2026-12-10: the empty-list words
         were 2.56 to 1 and the lines under the stage buttons 4.34 to 1, and nothing here looked outside #q-cat) */
      var UNDER = '#q-stage, #q-cat-stale, #q-cat-owner, #q-cat-from, #q-cat-note, #q-cat-closed, #q-cat-sum, #qbody tr.lql-grp, #qbody tr.lql-none';
      var measuredWords = {};
      function onScreen(el) { return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'; }
      function ownWords(el) { return Array.prototype.some.call(el.childNodes, function (n) { return n.nodeType === 3 && !!n.textContent.trim(); }); }
      function nameOf(el) { return el.id ? '#' + el.id : el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : ''); }
      function wordsUnder(state) {
        $$(UNDER).forEach(function (root) {
          [root].concat($$('*').filter(function (x) { return root !== x && root.contains(x); })).forEach(function (el) {
            if (!onScreen(el) || !ownWords(el)) return;
            var kind = root.id && root.id !== 'q-stage' ? '#' + root.id : nameOf(el).replace(/tone-[a-z]+/, 'tone');
            measuredWords[kind] = (measuredWords[kind] || 0) + 1;
            pair(state + ': ' + nameOf(el) + ' “' + txt(el).slice(0, 36) + '”', getComputedStyle(el).color, bgOf(el), 4.5);
          });
        });
      }
      wordsUnder('All chosen');
      /* keyboard focus on a stage button: the whole ring shows. At 760px and under the row scrolls sideways, and a box
         that scrolls cuts off what is drawn outside it — a ring outside the button was cut off at the top and the left */
      var sb0 = $$('#q-stage button').filter(function (b) { return !b.disabled; })[0];
      if (sb0) {
        sb0.focus(); await wait(30);
        var fcs = getComputedStyle(sb0), fvis = sb0.matches(':focus-visible'), strip = $('#q-stage'), scs = getComputedStyle(strip);
        var reach = fvis && fcs.outlineStyle !== 'none' ? parseFloat(fcs.outlineWidth) + parseFloat(fcs.outlineOffset) : null;
        var fb = sb0.getBoundingClientRect(), fs0 = strip.getBoundingClientRect(), cuts = scs.overflowX !== 'visible' || scs.overflowY !== 'visible';
        R.notes.stageFocusRing = { focusVisible: fvis, outline: fcs.outlineStyle + ' ' + fcs.outlineWidth + ' ' + fcs.outlineColor + ', offset ' + fcs.outlineOffset, rowCutsOff: cuts,
          room: { top: Math.round((fb.top - fs0.top) * 10) / 10, left: Math.round((fb.left - fs0.left) * 10) / 10, bottom: Math.round((fs0.bottom - fb.bottom) * 10) / 10 }, ringReachesOut: reach };
        check('keyboard focus on a stage button: the whole ring shows (the row does not cut it off)',
          reach != null && parseFloat(fcs.outlineWidth) >= 2 && (!cuts || (fb.top - fs0.top >= reach - 0.5 && fb.left - fs0.left >= reach - 0.5 && fs0.bottom - fb.bottom >= reach - 0.5)), R.notes.stageFocusRing);
        var ring = rgb(fcs.outlineColor);
        if (fvis && ring) { var fbg = bgOf(sb0); if (ratio(over(ring, fbg), fbg) < 3) low.push({ what: 'the focus ring on a stage button against the button', ratio: Math.round(ratio(over(ring, fbg), fbg) * 100) / 100, need: 3 }); }
        sb0.blur();
      }
      /* the toolbar */
      var se = rect($('.q-search')), ex = rect($('#btn-export')), du = rect($('#btn-due')), al = rect($('#btn-allcols'));
      R.notes.toolbar = { search: se, exportBtn: ex, due: du, allColumns: al };
      check(phone ? 'the search box is on its own line at full width, the buttons under it' : 'the search box, Export, Due today and All columns are on one line, in that order',
        phone ? (se.b <= ex.t && se.b <= du.t && se.w >= rect($('.q-tools')).w - 2 && ex.l < du.l) : (Math.abs(se.t - ex.t) < 30 && se.r <= ex.l && ex.r <= du.l && du.r <= al.l), R.notes.toolbar);
      check('the toolbar buttons are inside the page', [ex, du, al].every(function (r) { return r.l >= 0 && r.r <= window.innerWidth; }), [ex.r, du.r, al.r, window.innerWidth]);
      /* a heading: its own Export, and the words stay put when the table scrolls sideways */
      check('each heading with leads has its own Export; an empty one has none', $$('#qbody tr.lql-grp').every(function (t) { return !!t.querySelector('.lql-grp-x') === !t.classList.contains('zero'); }), $$('#qbody .lql-grp-x').length);
      var wrap = $('.tbl-wrap'), ht = first.querySelector('.lql-grp-t'), before = rect(ht).l;
      wrap.scrollLeft = 200; await wait(60);
      R.notes.tableScrollsSideways = wrap.scrollWidth > wrap.clientWidth;
      check('heading words stay put while the table scrolls sideways', !R.notes.tableScrollsSideways || Math.abs(rect(ht).l - before) <= 1, [before, rect(ht).l, wrap.scrollLeft]);
      wrap.scrollLeft = 0;
      R.notes.firstLeadFromTop = rect($('#qbody tr.row')).t + Math.round(window.scrollY);
      /* Due today: one press — the chip, the Due column, the number on the button = the rows on screen */
      var dueN = Number(txt($('#due-n')));
      $('#btn-due').click(); await wait(60);
      check('Due today: pressed, its chip, the Due column, and its number of leads on screen', $('#btn-due').getAttribute('aria-pressed') === 'true' && /Due today/.test(txt($('#q-chips'))) && $$('#q-headrow th').some(function (th) { return txt(th) === 'Due'; })
        && $$('#qbody tr.row').length === dueN, { number: dueN, rows: $$('#qbody tr.row').length, chips: txt($('#q-chips')) });
      $('#btn-due').click(); await wait(60);
      check('Due today pressed again: off, no chip', $('#btn-due').getAttribute('aria-pressed') === 'false' && !/Due today/.test(txt($('#q-chips'))), txt($('#q-chips')));
      /* the Stage chip: the card numbers drop, the other stages say there is no match */
      window.LeadsTable.state().sel.phase = ['new']; window.LeadsTable.apply('filter'); await wait(60);
      R.notes.withStageChipNew = { numbers: CARDS.concat(SMALL).map(tabN), emptyStages: $$('#q-stage button.zero').map(function (b) { return b.getAttribute('title'); }) };
      check('with the chip Stage: New, All shows the New leads only', tabN('') === (want.stages['new'] || 0), R.notes.withStageChipNew);
      window.LeadsTable.clearFilters(); await wait(60);
      /* Export of the whole category (what the real page would send) and of one group */
      $('#btn-export').click(); await wait(30);
      check('Export sends every lead of the category on view, named after it', !!window.LOOK_EXPORT && window.LOOK_EXPORT.ids.length === want.all && window.LOOK_EXPORT.tab === 'All', window.LOOK_EXPORT && [window.LOOK_EXPORT.ids.length, window.LOOK_EXPORT.tab]);
      R.notes.exportMessage = txt($('#q-export-msg'));
      await wait(200);
      var lastHead = $$('#qbody tr.lql-grp').filter(function (t) { return !t.classList.contains('zero'); }).pop(), lastN = Number(txt(lastHead.querySelector('.lql-grp-n'))), wasOpen = lastHead.classList.contains('open');
      window.LOOK_EXPORT = null; lastHead.querySelector('.lql-grp-x').click(); await wait(30);
      var again = $$('#qbody tr.lql-grp').filter(function (t) { return t.getAttribute('data-gk') === lastHead.getAttribute('data-gk'); })[0];
      check('a heading\'s Export sends that group only and does not open or close it', !!window.LOOK_EXPORT && window.LOOK_EXPORT.ids.length === lastN && /^All - /.test(window.LOOK_EXPORT.tab) && again.classList.contains('open') === wasOpen,
        window.LOOK_EXPORT && [window.LOOK_EXPORT.ids.length, lastN, window.LOOK_EXPORT.tab]);
      await wait(200);
      /* every tab once (the cards, the small buttons, Closed when it is there): the words under the panel on each — the
         lines differ from tab to tab, and an empty card shows its words; then a search that matches nothing */
      var everyTab = $$('#q-cat button').map(function (b) { return b.getAttribute('data-quick') || ''; });
      for (var ti = 0; ti < everyTab.length; ti++) { tab(everyTab[ti]).click(); await wait(60); wordsUnder((everyTab[ti] || 'All') + ' chosen'); }
      window.LeadsTable.state().q = 'zzzz no such lead'; window.LeadsTable.apply('filter'); await wait(60);
      check('a search that matches nothing: the words say so', !!$('.lql-none-t') && $$('#qbody tr.row').length === 0, txt($('#qbody')));
      wordsUnder('a search with no match');
      window.LeadsTable.clearFilters(); await wait(60);
      tab('').click(); await wait(60);
      R.notes.wordsMeasuredUnderThePanel = measuredWords;
      check('the words under the panel were measured: stage buttons, the grey line, group headings and the words of an empty list',
        measuredWords['#q-cat-sum'] > 0 && measuredWords['span.lql-none-t'] > 0 && Object.keys(measuredWords).some(function (k) { return /^button\.lql-st/.test(k); }) && Object.keys(measuredWords).some(function (k) { return /^(b|span\.lql-grp-h)$/.test(k); }), measuredWords);
      /* a card with leads: the chosen edge; an empty card: its words and the way on */
      var withLeads = CARDS.filter(function (q) { return tabN(q) > 0; }), empty = CARDS.filter(function (q) { return tabN(q) === 0; });
      if (withLeads.length) {
        tab(withLeads[0]).click(); await wait(60);
        colours(withLeads[0] + ' chosen');
        var e = rgb(getComputedStyle(tab(withLeads[0])).borderTopColor), pb = bgOf($('#q-cat'));
        if (e && ratio(over(e, pb), pb) < 3) low.push({ what: 'the chosen card\'s edge against the panel', ratio: Math.round(ratio(over(e, pb), pb) * 100) / 100, need: 3 });
        check('a card with leads: its groups are drawn and add up to its number', $$('#qbody tr.lql-grp .lql-grp-n').reduce(function (n, x) { return n + Number(txt(x)); }, 0) === tabN(withLeads[0]), withLeads[0]);
        R.notes.linesUnderPanel = ['q-cat-owner', 'q-cat-from', 'q-cat-note', 'q-cat-closed', 'q-cat-sum'].map(function (id) { var el = document.getElementById(id); return el && !el.hidden ? txt(el) : ''; }).filter(Boolean);
      }
      if (empty.length) {
        tab(empty[0]).click(); await wait(60);
        var nb = $('.lql-none-b'), words = $('.lql-none-t');
        check('an empty card: its words are on screen, with the button to Not classified yet', !!words && rect(words).l >= 0 && rect(words).r <= window.innerWidth + 1 && !!nb && (!phone || rect(nb).h >= 44), { words: txt($('#qbody')), rect: words && rect(words) });
        $('#btn-allcols').click(); await wait(60);
        check('an empty card with All columns on: its words are still on screen', !!$('.lql-none-t') && rect($('.lql-none-t')).l >= 0 && rect($('.lql-none-t')).r <= window.innerWidth + 1, $('.lql-none-t') && rect($('.lql-none-t')));
        $('#btn-allcols').click(); await wait(60);
        nb = $('.lql-none-b');
        if (nb) { nb.click(); await wait(60); check('the button lands on Not classified yet, with the focus on it', tab('none').classList.contains('active') && document.activeElement === tab('none'), document.activeElement && document.activeElement.getAttribute('data-quick')); }
      }
      /* at a glance: one press = the box's own list on All; a second press clears */
      var boxes = function () { return $$('#lg-strip button[data-lg]'); }, G = window.LOOK_DATA.glance || {};
      var wantBox = { A: G.stillWaiting, B: G.urgentNoInvite, C: G.expiredRecent };
      for (var bi = 0; bi < 3; bi++) {
        var id = ['A', 'B', 'C'][bi], bx = boxes().filter(function (b) { return b.getAttribute('data-lg') === id; })[0];
        if (!bx || !(wantBox[id] > 0)) continue;
        tab('none').click(); await wait(40);
        bx = boxes().filter(function (b) { return b.getAttribute('data-lg') === id; })[0];   /* the strip is drawn again on every list draw */
        var hBefore = r1(bx.getBoundingClientRect().height);
        bx.click(); await wait(60);
        var listed = tabN(''), nowBox = boxes().filter(function (b) { return b.getAttribute('data-lg') === id; })[0];
        check('at a glance, box ' + id + ': one press from a category = its own list on All, pressed', tab('').classList.contains('active') && listed === wantBox[id] && nowBox.getAttribute('aria-pressed') === 'true', { list: listed, box: wantBox[id], chips: txt($('#q-chips')) });
        /* the pressed look, whole: the tint, the edge in the box's colour all round (the border and the 1px inset line),
           the same height as before the press, and label and number where they were */
        var pcs = getComputedStyle(nowBox), pbg = rgb(pcs.backgroundColor), pGL = glanceLook(), pMe = pGL.boxes.filter(function (b) { return b.id === id; })[0], p0 = GL && GL.boxes.filter(function (b) { return b.id === id; })[0];
        var pLook = { on: nowBox.classList.contains('on'), background: pcs.backgroundColor, shadow: pcs.boxShadow, borderTop: pcs.borderTopColor, borderLeft: pcs.borderLeftColor + ' ' + pcs.borderLeftWidth, h: [hBefore, pMe.h], sameLine: pMe.sameLine, cut: pMe.cut, overlap: pMe.overlap };
        R.notes['glancePressed' + id] = pLook;
        check('at a glance, box ' + id + ' pressed: the pressed look shows whole (tint, edge all round, inset line), the box keeps its height and its label and number stay put',
          pLook.on && !!pbg && !(pbg.r === 255 && pbg.g === 255 && pbg.b === 255) && /inset/.test(pcs.boxShadow) && pcs.borderTopColor === pcs.borderLeftColor && pMe.h === hBefore && !pMe.cut && !pMe.overlap && (!p0 || pMe.sameLine === p0.sameLine), pLook);
        nowBox.click(); await wait(60);
        check('at a glance, box ' + id + ': a second press clears it and stays on All', tab('').classList.contains('active') && !txt($('#q-chips')) && tabN('') === want.all, txt($('#q-chips')));
      }
      R.notes.boxC = boxes().filter(function (b) { return b.getAttribute('data-lg') === 'C'; }).map(txt)[0] || '';
      check('no colour pair is under its need (4.5 to 1 for words — on the cards and under the panel — 3 to 1 for the chosen edge and the focus ring)', low.length === 0, low);
      check('the page did not scroll sideways at any point', document.documentElement.scrollWidth <= window.innerWidth, [document.documentElement.scrollWidth, window.innerWidth]);
      check('no script error on the page', window.LOOK_ERRORS.length === 0, window.LOOK_ERRORS);
    } catch (e) { check('the measurements ran to the end', false, String((e && e.stack) || e)); }
    done();
  })();
}
/* eslint-enable no-var */

/** A local Chrome, or ''. Only looked for on this computer; never downloaded. */
function findChrome() {
  const given = valueOf('--chrome');
  if (given) return fs.existsSync(given) ? given : '';
  const home = process.env.HOME || '', found = [];
  const cache = path.join(home, 'Library', 'Caches', 'ms-playwright');
  try {
    for (const d of fs.readdirSync(cache).filter((x) => /^chromium_headless_shell-/.test(x)).sort().reverse()) {
      for (const sub of fs.readdirSync(path.join(cache, d))) found.push(path.join(cache, d, sub, 'chrome-headless-shell'));
    }
  } catch (e) { /* none there */ }
  found.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  return found.find((f) => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } }) || '';
}

/** Measure one page at one width: the page in a frame of exactly that width, in a headless Chrome that can resolve no host. */
function measure(chrome, page, want, w, h, mode) {   // mode: '' = everything; 'glance' = the at-a-glance strip only; 'strip' = the strip's sizes only (the page without the quieter rules)
  const { execFileSync } = require('child_process');
  const file = path.join(OUT, '.look-measure.html'), profile = path.join(OUT, '.look-chrome-profile');
  const withProbe = '<script>(' + probe.toString() + ')(' + inScript(Object.assign({ ownNumbers: OWN_NUMBERS }, want)) + ',' + inScript(mode || '') + ',' + inScript(GLANCE_SETS) + ');</script>';
  fs.writeFileSync(file, framesPage(page.replace('</body>', () => withProbe + '</body>'), 'measure', [{ w, h }]));
  try {
    // no host resolves and the proxy is a port nothing listens on; Chrome ends by itself once the page is dumped (Node ends it after 2 minutes if not)
    const dom = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:9', '--user-data-dir=' + profile, '--window-size=' + (w + 80) + ',' + (h + 200), '--hide-scrollbars', '--virtual-time-budget=20000', '--dump-dom', 'file://' + file],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28, timeout: 120000 });
    const m = dom.match(/<pre id="look-result">([\s\S]*?)<\/pre>/);
    if (!m) return { w, checks: [{ name: 'the page answered the measurements', ok: false, got: 'no result in ' + dom.length + ' bytes' }], notes: {} };
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  } finally {
    try { fs.unlinkSync(file); } catch (e) { /* gone */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* gone */ }
  }
}

// ── 7. Run ────────────────────────────────────────────────────────────────────────────────────────────────────
(async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const board = require(path.join(ROOT, 'src/data/newLeadsBoard.json'));
  if (!board.columns.leadPlan) board.columns.leadPlan = 'long_text_look_check';   // in memory only: the page needs the column to exist
  const wrote = [], result = { built: new Date().toISOString(), boards: {} };
  const chrome = flag('--no-measure') ? '' : findChrome();
  let failed = 0;
  for (const name of Object.keys(BOARDS)) {
    const B = BOARDS[name];
    for (const k of Object.keys(B.env)) { if (B.env[k] == null) delete process.env[k]; else process.env[k] = B.env[k]; }
    const data = await quiet(() => apiAnswer(B.board()));
    const html = quiet(() => require(path.join(ROOT, 'src/routes/adminLeads')).buildLeadsQueueHTML());
    if (!html.includes('id="q-cat"')) throw new Error('leads-look-check: the page was not built by category (is the Lead plan column made?)');
    const counts = countsOf(data.leads);
    if (B.want) {
      for (const h of Object.keys(B.want)) { const got = h === '' ? counts.all : (counts.homes[h] || 0); if (got !== B.want[h]) throw new Error('leads-look-check: ' + name + ' — ' + (h || 'All') + ' is ' + got + ', not ' + B.want[h] + ' (the rules place the made-up leads differently now)'); }
      for (const s of Object.keys(B.wantStages)) { if ((counts.stages[s] || 0) !== B.wantStages[s]) throw new Error('leads-look-check: ' + name + ' — stage ' + s + ' is ' + (counts.stages[s] || 0) + ', not ' + B.wantStages[s]); }
    }
    const page = standAlone(html, data, name, flag('--web-font'));
    const left = [...page.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((m) => m[1]).concat(flag('--web-font') ? [] : [...page.matchAll(/@import[^;]*;/g)].map((m) => m[0]));
    if (left.length) throw new Error('leads-look-check: the page would still load from another place: ' + left.slice(0, 3).join(', '));
    const desk = path.join(OUT, 'leads-' + name + '-desk.html'), phone = path.join(OUT, 'leads-' + name + '-phone.html');
    fs.writeFileSync(desk, page);
    fs.writeFileSync(phone, framesPage(page, 'Leads by category — ' + name + ' — phone', [{ w: 390, h: 844 }, { w: 320, h: 700 }]));
    wrote.push(desk, phone);
    console.log('\n' + B.words);
    console.log('  leads ' + data.leads.length + ' · by category ' + JSON.stringify(counts.homes) + ' · All ' + counts.all + ' · by stage under All ' + JSON.stringify(counts.stages));
    result.boards[name] = { words: B.words, leads: data.leads.length, byCategory: counts.homes, all: counts.all, byStage: counts.stages, glance: data.glance, widths: {} };
    // The same page WITHOUT the quieter at-a-glance rules: the one constant taken out = the page as it was at 482d643.
    const QUIET = require(path.join(ROOT, 'src/routes/leadsPlanListUi')).GLANCE_QUIET_CSS;
    if (typeof QUIET !== 'string' || page.split(QUIET).length !== 2) throw new Error('leads-look-check: the quieter at-a-glance rules must be on the page exactly once');
    if (page.indexOf(QUIET) < page.indexOf(require(path.join(ROOT, 'src/routes/leadsGlanceUi')).LEADS_GLANCE_CSS)) throw new Error('leads-look-check: the quieter at-a-glance rules must come after the strip\'s own');
    const pageBefore = page.replace(QUIET, () => '');
    if (chrome) {
      // every check at six widths; the at-a-glance strip alone at three more (between a phone and a desk, where a box is
      // narrowest and a wait in hours is widest against it)
      for (const [w, h, mode] of [[1440, 900, ''], [1024, 800, ''], [800, 800, 'glance'], [761, 800, ''], [700, 800, 'glance'], [601, 800, 'glance'], [600, 800, ''], [390, 844, ''], [320, 700, '']]) {
        const r = measure(chrome, page, counts, w, h, mode);
        result.boards[name].widths[w] = r;
        // at a glance, before and after: the strip's height, each box's height, where the first lead sits
        const was = measure(chrome, pageBefore, counts, w, h, 'strip'), g0 = was.notes && was.notes.glance, g1 = r.notes && r.notes.glance;
        for (const c of was.checks.filter((x) => !x.ok)) r.checks.push({ name: 'without the quieter rules: ' + c.name, ok: false, got: c.got });
        r.notes.glanceBefore = g0 || null;
        r.checks.push({ name: 'at a glance: measured with and without the quieter rules', ok: !!(g0 && g1 && g0.firstLead != null && g1.firstLead != null), got: [!!g0, !!g1] });
        if (g0 && g1) {
          r.notes.glanceSaved = { stripPx: Math.round((g0.strip - g1.strip) * 10) / 10, firstLeadPx: g0.firstLead - g1.firstLead, strip: [g0.strip, g1.strip], firstLead: [g0.firstLead, g1.firstLead],
            boxes: g1.boxes.map((b, i) => ({ id: b.id, before: g0.boxes[i] && g0.boxes[i].h, after: b.h })), numberPx: [g0.boxes[0] && g0.boxes[0].numberPx, g1.boxes[0] && g1.boxes[0].numberPx] };
          r.checks.push({ name: 'at a glance: the strip is lower than without the quieter rules, no box is taller, and the first lead sits higher by the same number of px',
            ok: g1.strip < g0.strip && g1.boxes.every((b, i) => g0.boxes[i] && b.h <= g0.boxes[i].h + 0.5) && Math.abs((g0.firstLead - g1.firstLead) - (g0.strip - g1.strip)) <= 1, got: r.notes.glanceSaved });
          // the same with every set of numbers: never taller than without the rules (a label squeezed to a word a line
          // made a box TALLER than the live look — review 2026-12-10); a number under its label = the label at full width
          const with0 = [{ name: OWN_NUMBERS, look: g0 }].concat(was.notes.glanceSets || []), with1 = [{ name: OWN_NUMBERS, look: g1 }].concat(r.notes.glanceSets || []), taller = [];
          r.notes.glanceSetsSaved = with1.map((L, i) => {
            const o = with0[i] && with0[i].look;
            if (!o || with0[i].name !== L.name) { taller.push(L.name + ': not measured without the rules'); return null; }
            if (L.look.strip > o.strip + 0.5) taller.push(L.name + ': the strip ' + o.strip + ' → ' + L.look.strip + 'px');
            L.look.boxes.forEach((b, k) => {
              const ob = o.boxes[k];
              if (!ob || b.h > ob.h + 0.5) taller.push(L.name + ': box ' + b.id + ' ' + (ob && ob.h) + ' → ' + b.h + 'px');
              if (ob && !b.sameLine && b.labelLines > ob.labelLines) taller.push(L.name + ': box ' + b.id + ' has its number under a label of ' + b.labelLines + ' lines (' + ob.labelLines + ' without the rules)');
            });
            return { name: L.name, strip: [o.strip, L.look.strip], under: L.look.boxes.filter((b) => !b.sameLine).map((b) => b.id), labelLines: L.look.boxes.map((b) => b.labelLines) };
          });
          r.checks.push({ name: 'at a glance, with every set of numbers: the strip is no taller than without the quieter rules, no box is taller, and a label whose number sits under it takes no more lines than without the rules',
            ok: with1.length === GLANCE_SETS.length + 1 && with0.length === with1.length && taller.length === 0, got: taller.length ? taller : r.notes.glanceSetsSaved });
        }
        const bad = r.checks.filter((c) => !c.ok);
        failed += bad.length;
        console.log('  ' + w + ' wide' + (mode === 'glance' ? ' (the at-a-glance strip only)' : '') + ': ' + (r.checks.length - bad.length) + ' of ' + r.checks.length + ' checks pass' + (r.notes && r.notes.firstLeadFromTop ? ' · the first lead is ' + r.notes.firstLeadFromTop + 'px down' : ''));
        if (r.notes.glanceSaved) {
          const s = r.notes.glanceSaved, own = r.notes.glanceNumberOnItsOwnLine || [];
          console.log('    at a glance: the strip ' + s.strip[0] + 'px → ' + s.strip[1] + 'px (' + s.stripPx + 'px lower); boxes ' + s.boxes.map((b) => b.id + ' ' + b.before + '→' + b.after).join(', ')
            + '; number ' + s.numberPx[0] + ' → ' + s.numberPx[1] + '; the first lead is ' + s.firstLeadPx + 'px higher than at 482d643, the page without the quieter rules (' + s.firstLead[0] + ' → ' + s.firstLead[1] + 'px down)'
            + (own.length ? '; number under its label: ' + own.map((x) => x.split(' ')[0]).join(', ') : '; every label and number on one line'));
          for (const x of (r.notes.glanceSetsSaved || []).slice(1).filter(Boolean)) {
            console.log('      with ' + x.name + ': the strip ' + x.strip[0] + 'px → ' + x.strip[1] + 'px; label lines ' + x.labelLines.join(' ') + (x.under.length ? '; number under its label: ' + x.under.join(', ') : '; every label and number on one line'));
          }
        }
        for (const c of bad) console.log('    NOT OK: ' + c.name + ' — ' + JSON.stringify(c.got).slice(0, 400));
      }
    }
  }
  if (chrome) {
    const file = path.join(OUT, 'look-check-result.json');
    fs.writeFileSync(file, JSON.stringify(result, null, 1));
    wrote.push(file);
  } else {
    console.log('\nNo measurements: ' + (flag('--no-measure') ? '--no-measure was given.' : 'no local Chrome was found (give one with --chrome <path>).') + ' The pages are written; open them to look.');
  }
  console.log('\nWrote:');
  for (const f of wrote) console.log('  ' + f + '  (' + Math.round(fs.statSync(f).size / 1024) + ' KB)');
  console.log('\nOpen the files in a browser. Not possible offline: Safari / iOS, Firefox, a real screen reader, the web font.');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('leads-look-check failed: ' + ((e && e.stack) || e)); process.exit(1); });
