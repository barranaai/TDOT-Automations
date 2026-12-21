'use strict';
/**
 * Group 1b (owner 12-21 'approve all ★'): the side panel's Closure, Qualification history, the reminders' stop state,
 * the Activity timeline (notes join after "Load notes") and the Communications tab. Offline (test/helpers/noNetwork.js):
 * the panel answer is built from in-memory objects only — 0 Monday / Graph calls.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const W0 = require('../config/leadsPortalWords');
const UI = require('../src/routes/leadsPortalUi');
const PUI = require('../src/routes/leadsPortalPanelUi');
const SUI = require('../src/routes/leadsPortalSideUi');
const Panel = require('../src/services/leadsPortalPanel');
const CW = require('../config/leadCategoryWords');

const W = SUI.demoWords(W0);

const PLAN = {
  v: 1, rev: 5,
  f: { by: 'Melanie', at: '2026-12-02T15:00:00.000Z' },
  u: { val: 'urgent', by: 'Melanie', at: '2026-12-02T15:00:00.000Z' },
  r: { val: 'ready', by: 'Melanie', at: '2026-12-03T15:00:00.000Z' },
  q: { cat: 'urgent-ready', why: 'Permit <ends> soon', by: 'Prajwal', at: '2026-12-04T16:00:00.000Z' },
  c: { reason: 'not-viable', text: 'Not eligible <b>', by: 'Gauri', at: '2026-12-05T17:00:00.000Z' },
};

function more(o) {
  return Panel.moreOf({
    l: { createdAt: '2026-12-01T14:00:00Z', bookingStatus: '', outcome: '', webinar: '', bookedSlot: '', consultationHeld: '', retainerSent: '', retainerSigned: '', clientMasterItemId: '' },
    plan: PLAN, inv: { invite: { at: Date.parse('2026-12-02T18:00:00Z') }, reminders: { 1: { at: Date.parse('2026-12-04T18:00:00Z') }, 2: null }, expired: null },
    rm: { label: 'Called', by: 'Melanie', at: Date.parse('2026-12-03T12:00:00Z'), text: 'Left a message' },
    row: { createdAt: '2026-12-01T14:00:00Z' }, pay: null, closedNow: true, ...o,
  });
}

test('moreOf: closure, qualification history newest first, timeline merged newest first — the plan words, never a code', () => {
  const m = more();
  assert.deepEqual(m.closure, { reason: 'Not eligible or not viable at this time', day: '2026-12-05', by: 'Gauri', text: 'Not eligible <b>' });
  assert.deepEqual(m.qualHist.map((h) => h.k), ['closed', 'qualified', 'readiness', 'assessed', 'urgency'].slice(0, 3).concat(m.qualHist.slice(3).map((h) => h.k)));
  assert.equal(m.qualHist[0].v, 'Not eligible or not viable at this time');
  assert.equal(m.qualHist[1].v, 'urgent-ready'); assert.equal(m.qualHist[1].why, 'Permit <ends> soon');
  assert.ok(m.qualHist.some((h) => h.k === 'urgency' && h.v === 'Urgent'));
  assert.ok(m.qualHist.some((h) => h.k === 'readiness' && h.v === 'Ready now'));
  for (let i = 1; i < m.trail.length; i++) assert.ok(m.trail[i - 1].at >= m.trail[i].at, 'newest first');
  const ks = m.trail.map((e) => e.k);
  for (const k of ['created', 'invite', 'r1', 'remark', 'qualified', 'closed']) assert.ok(ks.includes(k), k);
  assert.ok(m.trail.find((e) => e.k === 'invite').auto && !m.trail.find((e) => e.k === 'remark').auto);
  assert.equal(m.invStop, 'closed');
  assert.equal(m.caseLink, '');
  // no closure while the lead is not closed (a closure left on record but not in force)
  assert.equal(more({ closedNow: false }).closure, null);
  assert.equal(more({ plan: null, closedNow: false }).qualHist.length, 0);
});

test('moreOf: the reminders stop — booked, an Outcome (or Webinar), closed, expired; nothing without an invite', () => {
  const l = (x) => ({ createdAt: '2026-12-01T14:00:00Z', ...x });
  assert.equal(more({ l: l({ bookingStatus: 'Booked' }) }).invStop, 'booked');
  assert.equal(more({ l: l({ outcome: 'Follow-Up' }), closedNow: false }).invStop, 'outcome');
  assert.equal(more({ l: l({ webinar: 'Yes' }), closedNow: false }).invStop, 'outcome');
  assert.equal(more({ l: l({}), closedNow: false, inv: { invite: { at: 1 }, reminders: {}, expired: { at: 2 } } }).invStop, 'expired');
  assert.equal(more({ l: l({}), closedNow: false }).invStop, '');
  assert.equal(more({ l: l({ bookingStatus: 'Booked' }), inv: { invite: null, reminders: {} } }).invStop, '');
});

test('moreOf / panelOf: no secret ever leaves — token, folder id, account id, booking link, amount, reference', () => {
  const lead = { id: '9', createdAt: '2026-12-01T14:00:00Z', caseAccessToken: 'TOKSECRET', oneDriveFolderId: 'FOLDSECRET', clientAccountId: 'ACCSECRET',
    bookingLink: 'https://book.example/LINKSECRET', consultPayment: 'cash|2026-12-12|$450|REFSECRET', leadPlan: JSON.stringify(PLAN) };
  const out = Panel.panelOf({ row: { id: '9', name: 'X', home: 'closed', createdAt: lead.createdAt }, lead, all: [lead], signedIn: false, isTest: () => false, now: Date.parse('2026-12-21T12:00:00Z') });
  const j = JSON.stringify(out);
  for (const bad of ['TOKSECRET', 'FOLDSECRET', 'ACCSECRET', 'LINKSECRET', 'REFSECRET', '$450']) assert.ok(!j.includes(bad), bad);
  assert.ok(Array.isArray(out.demo.trail) && Array.isArray(out.demo.qualHist));
});

function panelWorld(lead, opts) {
  const els = {};
  const mk = (id) => ({ id, style: {}, innerHTML: '', textContent: '', outerHTML: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } });
  const document = { getElementById: (id) => (id === 'lpp-body' || (opts && opts.ids && opts.ids.includes(id)) ? (els[id] = els[id] || mk(id)) : null), querySelectorAll: () => [], activeElement: null };
  const ctx = { document, window: {}, Date, JSON, Object, Array, String, Number, Math, encodeURIComponent, RegExp, Intl, getKey: () => 'k' };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: require('../src/services/leadPlanRules').NEXT }), ctx);
  vm.runInContext(PUI.buildLppScript(), ctx);
  ctx.LPX.data = { today: '2026-12-21', me: { signedIn: false }, leads: [{ id: lead.id, home: lead.home }] };
  ctx.LPX.panel = { lead, options: { owners: [], remarks: [], sources: [] } };
  ctx.LPX.panelTab = (opts && opts.tab) || 'overview';
  if (opts && opts.sent) ctx.LPX.panelSent = { [lead.id]: opts.sent };
  vm.runInContext('lppDraw()', ctx);
  return { html: els['lpp-body'].innerHTML, ctx, els };
}
const sample = (o) => ({
  id: '7', name: 'Asha', home: 'closed', open: false, closed: true, createdDay: '2026-12-01', createdAt: '2026-12-01T14:00:00Z', owner: '', overdue: false,
  facts: { service: 'Work Permit', source: 'Website' }, contact: null, plan: { ok: true, next: '', due: '', reason: null, nextChoices: [] },
  invites: { invite: '2026-12-02', r1: '2026-12-04' }, booking: {}, dates: { created: '2026-12-01', retainerSent: '2026-12-08' }, lastRemark: null, matches: [], journey: [], heldBy: '', heldWhy: [],
  demo: { steps: [], suggestion: {}, consent: {}, ...more() }, ...o,
});

test('panel look: Closure and Qualification history in the qualification card; Stopped on the invitation; all escaped', () => {
  const { html } = panelWorld(sample());
  for (const w of ['Closure', 'Not eligible or not viable at this time', '5 Dec 2026', 'by Gauri', 'Qualification history (5)', 'First assessed', 'Qualification set', W0.DX_QH_NOTE, 'Stopped:', 'the lead was closed'])
    assert.ok(html.includes(w), w);
  assert.ok(html.includes('Not eligible &lt;b&gt;') && html.includes('Permit &lt;ends&gt; soon') && !html.includes('<b>>') && !html.includes('<ends>'));
  // an open lead with a running invitation: the link to the lead page (how reminders stop), no Stopped
  const open = sample({ closed: false, open: true, home: 'none', demo: { steps: [], suggestion: {}, consent: {}, ...more({ closedNow: false }) } });
  const h2 = panelWorld(open).html;
  assert.ok(h2.includes(W0.DX_STOP_LINK) && h2.includes('href="/admin/lead/7"') && !h2.includes('Stopped:'));
  assert.ok(!h2.includes('>Closure<'));
});

test('activity timeline: newest first, gold = a person, grey = automatic; notes join after Load notes (no other call)', () => {
  const { html, ctx } = panelWorld(sample(), { tab: 'history' });
  assert.ok(html.includes(W0.DX_TL_INTRO) && html.includes('id="lpp-trail"') && html.includes('lpp-dot a') && html.includes('Left a message'));
  assert.ok(html.indexOf('Closed') < html.indexOf('Received'), 'newest first');
  assert.ok(html.includes('id="lpp-notes-btn"'), 'Load notes stays');
  // the notes merge: newest first, escaped
  const t = ctx.lppTrailHtml(ctx.LPX.panel.lead.demo, [{ at: '2026-12-20T10:00:00Z', by: 'Arpit', body: 'called <again>' }], W);
  assert.ok(t.indexOf('called &lt;again&gt;') > 0 && t.indexOf('called') < t.indexOf('Closed') && t.includes('by Arpit'));
  // a panel answer without the new sections keeps the old Key dates
  const old = panelWorld(sample({ demo: { steps: [], suggestion: {}, consent: {} } }), { tab: 'history' }).html;
  assert.ok(old.includes(W0.SEC.dates) && !old.includes('id="lpp-trail"'));
});

test('Communications: the app\'s emails (kind, day, direction, never a text); the case link only to an /admin/ page', () => {
  const c = panelWorld(sample(), { tab: 'comms', sent: '2026-12-10' }).html;
  for (const w of ['Email', 'Direction', 'Booking invite sent', '1st reminder sent', 'Webinar email', '10 Dec 2026', 'Retainer sent for signature', 'Sent by the app', W0.DX_COMMS_NOCASE]) assert.ok(c.includes(w), w);
  assert.ok(c.indexOf('Webinar email') < c.indexOf('Booking invite sent'), 'newest first');
  const withCase = sample(); withCase.demo = { ...withCase.demo, caseLink: '/admin/case/2026-WP-001' };
  assert.ok(panelWorld(withCase, { tab: 'comms' }).html.includes('href="/admin/case/2026-WP-001"'));
  const bad = sample(); bad.demo = { ...bad.demo, caseLink: 'javascript:alert(1)' };
  assert.ok(!panelWorld(bad, { tab: 'comms' }).html.includes('javascript:'));
  const none = sample({ invites: {}, dates: { created: '2026-12-01' } });
  assert.ok(panelWorld(none, { tab: 'comms' }).html.includes('No communications.'));
});

test('words: the demo\'s three verbatim, the builder words wait in PENDING_APPROVAL', () => {
  assert.equal(W0.DX_CLOSURE, 'Closure'); assert.equal(W0.DX_QUAL_HIST, 'Qualification history'); assert.equal(W0.DX_STOPPED, 'Stopped:');
  for (const k of ['DX_CLOSURE', 'DX_QUAL_HIST', 'DX_STOPPED']) assert.ok(!W0.PENDING_APPROVAL.includes(k), k);
  for (const k of ['DX_QH_NOTE', 'DX_QH', 'DX_STOP', 'DX_STOP_LINK', 'DX_TL_INTRO', 'DX_TL', 'DX_COMMS_INTRO', 'DX_COMMS_HEAD', 'DX_COMMS_OUT', 'DX_COMMS_CASE', 'DX_COMMS_NOCASE']) assert.ok(!W0.PENDING_APPROVAL.includes(k) && W0[k] !== undefined, k);
});

test('inline-script rules hold for the new functions; the panel script and the whole page (switch on) parse', () => {
  for (const f of PUI.LPP_FUNCTIONS) { const t = f.toString(); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f.name + ' has ' + bad); }
  const LB = { withEnv(env, fn) { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; } try { return fn(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } } };
  for (const mode of ['preview', 'on']) {
    const html = LB.withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      n++;
      assert.doesNotThrow(() => new vm.Script(m[1]), mode + ' script ' + n);
      const f = path.join(os.tmpdir(), 'lpp-1b-' + process.pid + '-' + n + '.js');
      fs.writeFileSync(f, m[1]);
      try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
    }
    assert.ok(n > 0);
    if (html.includes('function lppDraw')) assert.ok(html.includes('function lppTrailHtml') && html.includes('function lppCommsHtml'), mode);
  }
});
