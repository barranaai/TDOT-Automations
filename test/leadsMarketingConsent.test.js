'use strict';
/**
 * Leads group 3 items 2+3 (owner-approved 12-21, option A): the Lead Board "Marketing consent" text column
 * (text_mma8dv97), the website form's optional unticked box (MARKETING_OPTIN), the panel's Marketing card, "Change
 * permission" (LEADS_MARKETING_EDIT) and the Webinar email refused for Declined / Unsubscribed. Offline: every Monday
 * call is stubbed or refused.
 */
process.env.DEADLINE_REQUIRED = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const LB = require('./helpers/leadListBoard');
const M = require('../src/services/marketingConsent');
const intake = require('../src/services/intakeFormService');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const Panel = require('../src/services/leadsPortalPanel');
const Web = require('../src/services/webinarEmailService');
const D = require('../src/services/leadsPortalData');
const snap = require('../src/services/leadSnapshot');
const portal = require('../src/services/consultantPortalService');
const LS = require('../src/services/leadStatusService');
const notesIdx = require('../src/services/consultNotesIndex');
const Routes = require('../src/routes/leadsPortalRoutes');
const W0 = require('../config/leadsPortalWords');
const LQ = require('../src/routes/leadPlanUi');
const { createStaffToken, tryStaffAuth } = require('../src/middleware/staffAuth');
const { CURRENT_STATUS, STATUS_WITH_EXPIRY } = require('../config/optionLists');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
const WORDING = 'Yes, TDOT Immigration may email me occasional newsletters and webinar or event invitations. I can unsubscribe at any time by replying to any email or writing to info@tdotimm.com.';

/* ── the column ── */

test('column: Marketing consent is text_mma8dv97, written as text', () => {
  assert.equal(require('../src/data/newLeadsBoard.json').columns.marketingConsent, 'text_mma8dv97');
  assert.ok(require('../src/services/leadSnapshot') && require('../src/services/leadsNewLook').FACT_KEYS.includes('marketingConsent'));
});

test('updateLead: the value goes to text_mma8dv97 as plain text; blank sends nothing', async () => {
  const sent = [];
  const restore = stub(mondayApi, 'query', async (q, v) => { sent.push(JSON.parse(v.cols)); return {}; });
  try {
    await leadService.updateLead('1', { marketingConsent: '' });
    assert.equal(sent.length, 0);
    await leadService.updateLead('1', { marketingConsent: 'Declined · Email · x · 2026-12-21 10:00 · —' });
    assert.deepEqual(sent[0], { text_mma8dv97: 'Declined · Email · x · 2026-12-21 10:00 · —' });
  } finally { restore(); }
});

/* ── format / parse ── */

test('format: one line, Toronto time, wording v1 by default; the wording is kept in code with its version', () => {
  assert.equal(M.MARKETING_WORDING_V1, WORDING);
  assert.equal(M.WORDING_VERSION, 'v1');
  const at = new Date('2026-12-21T19:05:00Z');   // 14:05 Toronto
  assert.equal(M.format({ status: 'Opted in', channel: 'Email', source: 'Website form', at }), 'Opted in · Email · Website form · 2026-12-21 14:05 · wording v1');
  assert.equal(M.format({ status: 'Unsubscribed', channel: 'Email', source: 'said so · on\nphone', at, wording: '—' }), 'Unsubscribed · Email · said so - on phone · 2026-12-21 14:05 · —');
  assert.throws(() => M.format({ status: 'Yes', at }));
});

test('parse: robust; blank / unreadable = Not asked (never Yes); round trip', () => {
  for (const bad of [undefined, null, '', '   ', 'Yes', 'yes · email', 'garbage text', '2026-12-01 · Opted in']) {
    const p = M.parse(bad);
    assert.equal(p.status, 'Not asked', String(bad)); assert.equal(p.known, false);
  }
  const p = M.parse('Opted in · Email · Website form · 2026-12-21 14:05 · wording v1');
  assert.deepEqual(p, { status: 'Opted in', known: true, channel: 'Email', source: 'Website form', at: '2026-12-21 14:05', day: '2026-12-21', wording: 'wording v1' });
  const q = M.parse('  unsubscribed ·Email· client email 12-21 (by Gauri) · 2026-12-21 09:00 · — ');
  assert.equal(q.status, 'Unsubscribed'); assert.equal(q.source, 'client email 12-21 (by Gauri)'); assert.equal(q.wording, ''); assert.equal(q.day, '2026-12-21');
  assert.equal(M.parse('Declined').status, 'Declined', 'a short hand-typed status still reads');
  const at = new Date('2026-12-21T15:00:00Z');
  for (const st of M.STATUSES) assert.equal(M.parse(M.format({ status: st, channel: 'Email', source: 'x', at })).status, st);
});

test('blocks: only a READ column saying Declined / Unsubscribed; missing key or Not asked or Opted in = allowed', () => {
  assert.equal(M.blocks({}), false, 'column not read');
  assert.equal(M.blocks({ marketingConsent: '' }), false);
  assert.equal(M.blocks({ marketingConsent: 'Opted in · Email · x · 2026-12-01 10:00 · wording v1' }), false);
  assert.equal(M.blocks({ marketingConsent: 'Declined · Email · x · 2026-12-01 10:00 · —' }), true);
  assert.equal(M.blocks({ marketingConsent: 'Unsubscribed · Email · x · 2026-12-01 10:00 · —' }), true);
});

/* ── the website form ── */

test('form: switch off = no box (the page as before); on = ONE optional, unticked box after the four required consents, approved words', () => {
  LB.withEnv({ MARKETING_OPTIN: null }, () => assert.ok(!intake.buildIntakeFormHtml().includes('marketingOptIn')));
  LB.withEnv({ MARKETING_OPTIN: 'off' }, () => assert.ok(!intake.buildIntakeFormHtml().includes('marketingOptIn')));
  LB.withEnv({ MARKETING_OPTIN: 'on' }, () => {
    const html = intake.buildIntakeFormHtml();
    const m = html.match(/<input type="checkbox" name="marketingOptIn"([^>]*)>/);
    assert.ok(m, 'the box is there');
    assert.doesNotMatch(m[1], /required|checked/);
    assert.ok(html.includes(WORDING), 'the exact approved words');
    assert.ok(html.indexOf('name="consentStorage"') < html.indexOf('name="marketingOptIn"'));
    assert.equal(html.split('name="marketingOptIn"').length, 2);
    for (const k of ['consentContact', 'consentAccuracy', 'consentDisclaimer', 'consentStorage']) assert.match(html, new RegExp(`name="${k}"[^>]*required`));
    assert.deepEqual(intake.validateIntake({ ...FORM }), [], 'not ticked = no error');
  });
});

const STATUS = CURRENT_STATUS.find((s) => !STATUS_WITH_EXPIRY.includes(s));
const FORM = {
  fullName: 'Asha Rao', email: 'asha@example.com', phone: '+1 416 555 0101', residentialAddress: '1 King St, Toronto',
  insideCanada: 'Yes', relationshipWithTdot: 'New inquiry', serviceRequired: intake.ALL_SERVICES[0],
  situationDescription: 'Help', whatDoYouWant: 'Book consultation', currentStatus: STATUS, urgentDeadline: 'No',
  removalOrder: 'No', enforcementLetter: 'No', restorationPeriod: 'No', recentRefusal: 'No', hasSpouse: 'No',
  childrenCount: '0', howHeard: 'Google', consentContact: 'on', consentAccuracy: 'on', consentDisclaimer: 'on', consentStorage: 'on',
};
async function submit(extra) {
  const calls = { created: [], updates: [] };
  const restore = [
    stub(leadService, 'createLead', async (f) => { calls.created.push(f); return { id: '777', ...f }; }),
    stub(leadService, 'updateLead', async (id, f) => { calls.updates.push(f); }),
    stub(mondayApi, 'query', async () => { throw new Error('no Monday call'); }),
  ];
  try { await intake.processIntakeSubmission({ ...FORM, ...extra }, {}); } catch (_) { /* later steps are not under test */ } finally { restore.reverse().forEach((r) => r()); }
  return calls;
}

test('submission: ticked + on = "Opted in · Email · Website form · <time> · wording v1" in the best-effort write, never createLead', async () => {
  await LB.withEnv({ MARKETING_OPTIN: 'on' }, async () => {
    const t = await submit({ marketingOptIn: 'on' });
    assert.equal('marketingConsent' in t.created[0], false, 'never in createLead');
    assert.match(t.updates[0].marketingConsent, /^Opted in · Email · Website form · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · wording v1$/);
    const u = await submit({});
    assert.equal(u.updates[0].marketingConsent, '', 'unticked = nothing written (updateLead skips blanks)');
  });
  await LB.withEnv({ MARKETING_OPTIN: null }, async () => {
    const t = await submit({ marketingOptIn: 'on' });
    assert.equal(t.updates[0].marketingConsent, '', 'switch off = nothing written even if posted');
  });
});

/* ── the panel ── */

test('panel: the Marketing card reads the column (status, channel, source, when); blank = Not asked; canChange follows the switch', () => {
  const row = { id: '7', home: 'none', source: 'Website', createdAt: '2026-12-01T14:00:00Z' };
  const lead = { id: '7', createdAt: '2026-12-01T14:00:00Z', outcome: 'Newsletter', leadPlan: '' };
  const on = LB.withEnv({ LEADS_MARKETING_EDIT: 'on' }, () => Panel.demoOf({ row, lead, plan: null, facts: { marketingConsent: 'Unsubscribed · Email · client email 12-21 (by Gauri) · 2026-12-21 09:00 · —' }, place: {} }));
  assert.deepEqual(on.consent.marketing, { status: 'Unsubscribed', known: true, channel: 'Email', source: 'client email 12-21 (by Gauri)', at: '2026-12-21 09:00', day: '2026-12-21' });
  assert.equal(on.consent.canChange, true);
  const off = LB.withEnv({ LEADS_MARKETING_EDIT: null }, () => Panel.demoOf({ row, lead, plan: null, facts: {}, place: {} }));
  assert.equal(off.consent.marketing.status, 'Not asked', 'the Newsletter outcome is NOT consent');
  assert.equal(off.consent.marketing.known, false);
  assert.equal(off.consent.canChange, false);
});

test('panel UI: the card shows the column; the button and the list only with canChange; no backtick / dollar-brace / backslash', () => {
  const PUI = require('../src/routes/leadsPortalPanelUi');
  for (const n of ['lppMkCard', 'lppMkOpen', 'lppMkSave', 'lppMkHist']) {
    const f = PUI.LPP_FUNCTIONS.find((x) => x.name === n);
    assert.ok(f, n);
    for (const bad of ['`', '${', '\\']) assert.ok(!f.toString().includes(bad), n + ' has ' + bad);
  }
  const vm = require('node:vm');
  const ctx = { lpxEsc: (x) => String(x), lppB: (t, tone) => '[' + tone + ':' + t + ']', lppDl: (p) => p.filter((x) => x[1]).map((x) => x[0] + '=' + x[1]).join(';') };
  vm.createContext(ctx);
  vm.runInContext(PUI.LPP_FUNCTIONS.find((x) => x.name === 'lppMkCard').toString(), ctx);
  ctx.W = W0;
  ctx.K1 = { marketing: { status: 'Opted in', known: true, channel: 'Email', source: 'Website form', at: '2026-12-21 14:05' }, canChange: false };
  const a = vm.runInContext('lppMkCard(K1, W, true)', ctx);
  assert.ok(a.includes('[ok:Opted in]') && a.includes('Website form') && a.includes('2026-12-21 14:05'));
  assert.ok(!a.includes('lpp-mk-go') && !a.includes('lpp-mk-hist'), 'switch off: nothing to change');
  ctx.K2 = { marketing: { status: 'Not asked', known: false }, canChange: true };
  const b = vm.runInContext('lppMkCard(K2, W, true)', ctx);
  assert.ok(b.includes('[muted:Not asked]') && b.includes(W0.DX_NO_MKT) && b.includes('lpp-mk-go') && b.includes('lpp-mk-hist'));
  assert.ok(!vm.runInContext('lppMkCard(K2, W, false)', ctx).includes('lpp-mk-go'), 'not signed in / closed: no button');
});

/* ── item 3: Change permission ── */

test('validateChange: a known status and a REQUIRED source of at most 200 characters', () => {
  assert.deepEqual(M.validateChange({ status: 'Opted in', source: '  said yes on a call  ' }), { ok: true, status: 'Opted in', source: 'said yes on a call' });
  assert.equal(M.validateChange({ status: 'Yes', source: 'x' }).code, 'status');
  assert.equal(M.validateChange({ status: 'opted in', source: 'x' }).code, 'status');
  assert.equal(M.validateChange({ status: 'Declined' }).code, 'source');
  assert.equal(M.validateChange({ status: 'Declined', source: '   ' }).code, 'source');
  assert.equal(M.validateChange({ status: 'Declined', source: 5 }).code, 'source');
  assert.equal(M.validateChange({ status: 'Declined', source: 'x'.repeat(201) }).code, 'long');
  assert.equal(M.validateChange(null).code, 'status');
});

test('changePermission: writes the column (Email, source + by, wording only for Opted in) and posts the update text', async () => {
  const w = [], p = [];
  const keep = { ...M.io };
  M.io.write = async (id, v) => { w.push([id, v]); };
  M.io.post = async (id, b) => { p.push([id, b]); };
  M.io.now = () => new Date('2026-12-21T19:05:00Z');
  try {
    const r = await M.changePermission({ leadId: '9', status: 'Unsubscribed', source: 'client email 12-21', by: 'Gauri' });
    assert.deepEqual(w[0], ['9', 'Unsubscribed · Email · client email 12-21 (by Gauri) · 2026-12-21 14:05 · —']);
    assert.deepEqual(p[0], ['9', 'Marketing permission → Unsubscribed · client email 12-21 · by Gauri']);
    assert.equal(r.noted, true); assert.equal(r.consent.status, 'Unsubscribed');
    await M.changePermission({ leadId: '9', status: 'Opted in', source: 'said yes on a call', by: 'Gauri' });
    assert.match(w[1][1], / · wording v1$/);
    M.io.post = async () => { throw new Error('down'); };
    const r2 = await M.changePermission({ leadId: '9', status: 'Declined', source: 'x', by: 'Gauri' });
    assert.equal(r2.noted, false, 'a failed update is said, not hidden');
    await assert.rejects(M.changePermission({ leadId: '9', status: 'Declined', source: '', by: 'G' }), (e) => e.badRequest);
    assert.equal(w.length, 3, 'a refused change writes nothing');
  } finally { Object.assign(M.io, keep); }
});

test('updatesService.postUpdate is the helper used: the body starts with the prefix (no [Name] before it)', async () => {
  const sent = [];
  const restore = stub(mondayApi, 'query', async (q, v) => { sent.push(v.b); return {}; });
  try {
    await M.io.post('9', M.updateText({ status: 'Declined', source: 'a', by: 'B' }));
    assert.equal(sent[0], 'Marketing permission → Declined · a · by B');
  } finally { restore(); }
});

test('changesOf: only the "Marketing permission →" lines among loaded notes', () => {
  assert.deepEqual(M.changesOf([
    { at: '2026-12-21T10:00:00Z', by: 'x', body: 'Marketing permission → Unsubscribed · client email · by Gauri' },
    { at: '2026-12-20T10:00:00Z', by: 'x', body: 'Booking invite emailed' },
    { at: '2026-12-19T10:00:00Z', by: 'x', body: 'See: Marketing permission → x' },
  ]), [{ at: '2026-12-21T10:00:00Z', text: 'Unsubscribed · client email · by Gauri' }]);
});

/* ── the route ── */

function boardWith() {
  const list = LB.board().map((l) => ({ ...l }));
  for (const l of list) Object.defineProperty(l, snap.CONTACT, { value: { email: `p${l.id}@mail.com`, phone: '', clientId: '' }, enumerable: false });
  return list;
}
async function withWorld(env, fn) {
  const list = boardWith();
  return LB.withEnv({ LEAD_QUALIFY: 'on', LEADS_GLANCE: null, LEAD_CLOSE: 'on', LEADS_NEW_LOOK: 'preview', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com', ...env }, async () => {
    const keep = { leads: snap.leads, copy: snap.copyForJobs, cs: LS.copyState, act: LS.activityFor, now: Date.now, q: mondayApi.query, known: notesIdx.known, times: notesIdx.timesFor, io: { ...M.io }, nr: Panel.notesRead };
    snap.leads = async () => list;
    snap.copyForJobs = () => ({ leads: list, at: LB.NOW - 60000, ageMs: 60000 });
    LS.copyState = () => ({ at: LB.NOW, needsFull: false, capped: false });
    const A = LB.acts();
    LS.activityFor = (id) => A[String(id)] || null;
    Date.now = () => LB.NOW;
    mondayApi.query = async () => { throw new Error('no Monday call'); };
    notesIdx.known = () => true;
    notesIdx.timesFor = () => null;
    const world = { writes: [], posts: [] };
    M.io.write = async (id, v) => { world.writes.push([id, v]); };
    M.io.post = async (id, b) => { world.posts.push([id, b]); };
    Panel.notesRead = async () => [{ at: '2026-12-21T10:00:00Z', by: 'G', body: 'Marketing permission → Declined · call · by Gauri' }, { at: '2026-12-20T10:00:00Z', by: 'G', body: 'hello' }];
    portal.invalidateLeadsQueue(); D._reset();
    await D.listAnswer();
    try { return await fn(world); } finally {
      snap.leads = keep.leads; snap.copyForJobs = keep.copy; LS.copyState = keep.cs; LS.activityFor = keep.act; Date.now = keep.now; mondayApi.query = keep.q;
      notesIdx.known = keep.known; notesIdx.timesFor = keep.times; Object.assign(M.io, keep.io); Panel.notesRead = keep.nr; portal.invalidateLeadsQueue(); D._reset();
    }
  });
}
function serve(app) { return new Promise((res) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => res(s)); }); }
async function call(server, method, p, { cookie, body } = {}) {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, text, json };
}
function app() {
  const a = require('express')();
  a.use(require('cookie-parser')());
  a.use('/api/leads-portal', Routes.router({ staff: tryStaffAuth }));
  return a;
}
const FARAN = 'tdot_staff=' + createStaffToken({ id: '1', name: 'Faran', email: 'faran@example.com' });
const URL_502 = '/api/leads-portal/panel/502/marketing';

test('route: LEADS_MARKETING_EDIT off = unknown path (404), nothing written; notes answer unchanged (no marketing key)', () => withWorld({ LEADS_MARKETING_EDIT: null }, async (world) => {
  const s = await serve(app());
  try {
    const r = await call(s, 'POST', URL_502, { cookie: FARAN, body: { status: 'Declined', source: 'x' } });
    assert.equal(r.status, 404);
    assert.equal(world.writes.length, 0);
    const n = await call(s, 'GET', '/api/leads-portal/panel/502/notes', { cookie: FARAN });
    assert.equal(n.status, 200);
    assert.equal('marketing' in n.json, false);
  } finally { s.close(); }
}));

test('route on: sign-in required; bad status / missing or long source refused; a good change writes + posts; notes carry the changes', () => withWorld({ LEADS_MARKETING_EDIT: 'on' }, async (world) => {
  const s = await serve(app());
  try {
    let r = await call(s, 'POST', URL_502, { body: { status: 'Declined', source: 'x' } });
    assert.equal(r.status, 404, 'no sign-in: not a preview viewer, the page gate answers as an unknown path');
    r = await call(s, 'POST', URL_502, { cookie: FARAN, body: { status: 'Yes', source: 'x' } });
    assert.equal(r.status, 400); assert.equal(r.json.error, W0.MK_BAD_STATUS);
    r = await call(s, 'POST', URL_502, { cookie: FARAN, body: { status: 'Declined', source: '  ' } });
    assert.equal(r.status, 400); assert.equal(r.json.error, W0.MK_NEED_SOURCE);
    r = await call(s, 'POST', URL_502, { cookie: FARAN, body: { status: 'Declined', source: 'y'.repeat(201) } });
    assert.equal(r.status, 400); assert.equal(r.json.error, W0.MK_TOO_LONG);
    assert.equal(world.writes.length, 0);
    r = await call(s, 'POST', '/api/leads-portal/panel/999999/marketing', { cookie: FARAN, body: { status: 'Declined', source: 'x' } });
    assert.equal(r.status, 409, 'not on the list');
    r = await call(s, 'POST', URL_502, { cookie: FARAN, body: { status: 'Unsubscribed', source: 'client email 12-21' } });
    assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.consent.status, 'Unsubscribed'); assert.equal(r.json.noted, true);
    assert.equal(world.writes[0][0], '502');
    assert.match(world.writes[0][1], /^Unsubscribed · Email · client email 12-21 \(by Faran\) · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · —$/);
    assert.deepEqual(world.posts[0], ['502', 'Marketing permission → Unsubscribed · client email 12-21 · by Faran']);
    const n = await call(s, 'GET', '/api/leads-portal/panel/502/notes', { cookie: FARAN });
    assert.deepEqual(n.json.marketing, [{ at: '2026-12-21T10:00:00Z', text: 'Declined · call · by Gauri' }]);
  } finally { s.close(); }
}));

/* ── the Webinar email ── */

test('webinar: Declined / Unsubscribed in the read column = refused (409-style conflict), nothing sent; column not read or Not asked = sends as today', async () => {
  const keep = { ...Web.io };
  const sent = [];
  Web.io.sendEmail = async (m) => { sent.push(m); };
  Web.io.note = async () => {};
  Web.io.leadNotes = async () => [];
  try {
    const base = { webinar: 'Yes', email: 'a@x.com', fullName: 'Asha Rao' };
    for (const st of ['Declined', 'Unsubscribed']) {
      await assert.rejects(Web.send({ leadId: '5', lead: { ...base, marketingConsent: `${st} · Email · x · 2026-12-21 09:00 · —` } }),
        (e) => e.conflict === true && e.code === 'no-marketing' && e.message.includes(st) && !e.badRequest);
    }
    await assert.rejects(Web.send({ leadId: '5', again: true, lead: { ...base, marketingConsent: 'Unsubscribed · Email · x · 2026-12-21 09:00 · —' } }), (e) => e.conflict);
    assert.equal(sent.length, 0);
    await Web.send({ leadId: '5', lead: { ...base } });
    await Web.send({ leadId: '5', lead: { ...base, marketingConsent: '' } });
    await Web.send({ leadId: '5', lead: { ...base, marketingConsent: 'Opted in · Email · Website form · 2026-12-21 09:00 · wording v1' } });
    assert.equal(sent.length, 3);
  } finally { Object.assign(Web.io, keep); }
});

test('webinar route answers: a conflict is a 409 with the message (the panel route and the consultation action route)', () => {
  const src = require('fs').readFileSync(require.resolve('../src/routes/leadsPortalRoutes'), 'utf8');
  assert.match(src, /if \(err\.conflict\) return res\.status\(409\)/);
  const srv = require('fs').readFileSync(require.resolve('../src/server'), 'utf8');
  assert.match(srv, /if \(err\.conflict\) return res\.status\(409\)/);
});

test('lead page warning: the render reads WEBINAR.consent / consentLine; with nothing new it is the old warning exactly', () => {
  assert.ok(LQ.WEB_CONSENT_HTML.includes('No marketing consent is recorded for this client — the website form does not ask for it yet. You can still send the webinar email.'));
  for (const bad of ['`', '${']) assert.ok(!LQ.WEB_CONSENT_RENDER_JS.includes(bad));
  const vm = require('node:vm');
  const div = { style: {}, firstChild: { textContent: 'old' } };
  const run = (WEBINAR) => { div.style = {}; div.firstChild.textContent = 'old'; vm.runInNewContext(LQ.WEB_CONSENT_RENDER_JS, { WEBINAR, document: { getElementById: () => div } }); return { show: div.style.display, text: div.firstChild.textContent }; };
  assert.deepEqual(run({ consent: false, consentLine: null }), { show: '', text: 'old' });
  assert.deepEqual(run({}), { show: '', text: 'old' }, 'as before when the server sends nothing new');
  assert.deepEqual(run({ consent: true }), { show: 'none', text: 'old' });
  assert.deepEqual(run({ consent: false, consentLine: 'refused' }), { show: '', text: 'refused' });
});

test('lead page facts (webinarConsentOf): column not read / Not asked = consent null as before; Opted in = true; Declined = false + the refusal line', () => {
  const { webinarConsentOf } = require('../src/services/consultantPortalService');
  LB.withEnv({ MARKETING_OPTIN: null }, () => {
    assert.deepEqual(webinarConsentOf({}), { consent: null });
    assert.deepEqual(webinarConsentOf({ marketingConsent: '' }), { consent: null });
    assert.deepEqual(webinarConsentOf({ marketingConsent: 'Opted in · Email · Website form · 2026-12-21 09:00 · wording v1' }), { consent: true });
    const d = webinarConsentOf({ marketingConsent: 'Declined · Email · call · 2026-12-21 09:00 · —' });
    assert.equal(d.consent, false); assert.match(d.consentLine, /Declined \(since 2026-12-21\).*cannot be sent/);
  });
  LB.withEnv({ MARKETING_OPTIN: 'on' }, () => assert.equal(webinarConsentOf({ marketingConsent: '' }).consentLine, 'No marketing consent is recorded for this client. You can still send the webinar email.'));
});
