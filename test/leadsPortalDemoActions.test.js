'use strict';
/**
 * The new Leads page made like the demo, plan steps 5-7 (owner 12-21 'approve all ★', choices 3A, 4A, 5A):
 *   step 5  Owner / Next action / Due changed in the table row, through the panel's Lead plan save (/panel/:id/plan)
 *   step 6  the panel's four buttons: four addresses, each ONE action fixed on the server, through runAction
 *   step 7  Book consultation, Create retainer, Record refund, Mark signed / Cancel, Open booking page as this client: links
 * Offline: a made-up board, a fixed clock, every Monday call refused; applyAction is faked and its calls recorded, so the
 * tests prove WHICH action and value reach it (and that Retain / Not Wanted / any other action cannot).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const LB = require('./helpers/leadListBoard');
const D = require('../src/services/leadsPortalData');
const snap = require('../src/services/leadSnapshot');
const portal = require('../src/services/consultantPortalService');
const LS = require('../src/services/leadStatusService');
const notes = require('../src/services/consultNotesIndex');
const mondayApi = require('../src/services/mondayApi');
const W0 = require('../config/leadsPortalWords');
const CW = require('../config/leadCategoryWords');
const SUI = require('../src/routes/leadsPortalSideUi');
const UI = require('../src/routes/leadsPortalUi');
const PUI = require('../src/routes/leadsPortalPanelUi');
const AUI = require('../src/routes/leadsPortalActUi');
const Routes = require('../src/routes/leadsPortalRoutes');
const { createStaffToken, tryStaffAuth } = require('../src/middleware/staffAuth');

const W = SUI.demoWords(W0);

function boardWith() {
  const list = LB.board().map((l) => ({ ...l }));
  for (const l of list) Object.defineProperty(l, snap.CONTACT, { value: { email: `p${l.id}@mail.com`, phone: '', clientId: '' }, enumerable: false });
  return list;
}

async function withWorld(env, fn) {
  const list = boardWith();
  return LB.withEnv({ LEAD_QUALIFY: 'on', LEADS_GLANCE: null, LEAD_CLOSE: 'on', LEADS_NEW_LOOK: 'preview', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com', ...env }, async () => {
    const keep = { leads: snap.leads, copy: snap.copyForJobs, cs: LS.copyState, act: LS.activityFor, now: Date.now, q: mondayApi.query, known: notes.known, times: notes.timesFor, apply: portal.applyAction };
    let mondayCalls = 0;
    snap.leads = async () => list;
    snap.copyForJobs = () => ({ leads: list, at: LB.NOW - 60000, ageMs: 60000 });
    LS.copyState = () => ({ at: LB.NOW, needsFull: false, capped: false });
    const A = LB.acts();
    LS.activityFor = (id) => A[String(id)] || null;
    Date.now = () => LB.NOW;
    mondayApi.query = async () => { mondayCalls++; throw new Error('no Monday call'); };
    notes.known = () => true;
    notes.timesFor = () => null;
    const applied = [];
    const world = { list, calls: () => mondayCalls, applied, answer: null };
    portal.applyAction = async (a) => { applied.push(a); if (world.answer) return world.answer(a); return { ok: true, message: 'Done (fake).' }; };
    portal.invalidateLeadsQueue(); D._reset();
    await D.listAnswer();
    mondayCalls = 0;
    try { return await fn(world); } finally {
      snap.leads = keep.leads; snap.copyForJobs = keep.copy; LS.copyState = keep.cs; LS.activityFor = keep.act; Date.now = keep.now; mondayApi.query = keep.q;
      notes.known = keep.known; notes.timesFor = keep.times; portal.applyAction = keep.apply; portal.invalidateLeadsQueue(); D._reset();
    }
  });
}

function serve(app) { return new Promise((res) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => res(s)); }); }
async function call(server, method, p, { cookie, body, raw } = {}) {
  const port = server.address().port;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined || raw ? { 'content-type': 'application/json' } : {}) }, body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, text, json };
}
function app(staffGetter) {
  const express = require('express');
  const a = express();
  a.use(require('cookie-parser')());
  a.use('/api/leads-portal', Routes.router({ staff: staffGetter }));
  return a;
}
const cookieFor = (email, name = 'Faran') => 'tdot_staff=' + createStaffToken({ id: '1', name, email });
const FARAN = cookieFor('faran@example.com');
const PRESSES = [['/api/leads-portal/panel/502/invite', {}], ['/api/leads-portal/panel/502/webinar', {}], ['/api/leads-portal/panel/510/webinar-email', {}],
  ['/api/leads-portal/panel/502/close', { rev: 1, reason: 'not-viable' }]];

// ── step 6: the addresses ──

test('step 6 pin: switch off / not ready / not a viewer = the four addresses answer exactly as an unknown path (cookie never read while off); LEAD_CLOSE off = close unknown', async () => {
  const unknown = await (async () => { const s = await serve(app(() => null)); try { return await call(s, 'POST', '/api/nothing-here', { body: {} }); } finally { s.close(); } })();
  const cases = [
    [{ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, () => { throw new Error('cookie read while off'); }],
    [{ LEADS_NEW_LOOK: 'off', LEAD_QUALIFY: 'on' }, () => { throw new Error('cookie read while off'); }],
    [{ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, () => { throw new Error('cookie read while not ready'); }],
    [{ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, () => ({ name: 'X', email: 'x@example.com' })],
  ];
  for (const [env, getter] of cases) {
    await LB.withEnv(env, async () => {
      const s = await serve(app(getter));
      try {
        for (const [p, body] of PRESSES) {
          const r = await call(s, 'POST', p, { body });
          assert.equal(r.status, 404, JSON.stringify(env) + p);
          assert.equal(r.text.replace(p, '/api/nothing-here'), unknown.text);
        }
      } finally { s.close(); }
    });
  }
  await withWorld({ LEAD_CLOSE: null }, async ({ applied }) => {
    const s = await serve(app(tryStaffAuth));
    try {
      const r = await call(s, 'POST', '/api/leads-portal/panel/502/close', { cookie: FARAN, body: { rev: 1, reason: 'not-viable' } });
      assert.equal(r.status, 404, 'closing switched off: the address does not exist');
      assert.equal(applied.length, 0);
    } finally { s.close(); }
  });
});

test('step 6: each address runs its ONE fixed action through applyAction, with the real name and the Monday actor; 0 Monday calls in the route', () => withWorld({}, async ({ applied, calls }) => {
  const s = await serve(app(tryStaffAuth));
  try {
    let r = await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: FARAN, body: {} });
    assert.equal(r.status, 200); assert.equal(r.json.message, 'Done (fake).');
    r = await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: FARAN, body: { message: 'Hello Asha' } });
    r = await call(s, 'POST', '/api/leads-portal/panel/502/webinar', { cookie: FARAN });
    assert.equal(r.status, 200);
    r = await call(s, 'POST', '/api/leads-portal/panel/510/webinar-email', { cookie: FARAN, body: {} });
    r = await call(s, 'POST', '/api/leads-portal/panel/510/webinar-email', { cookie: FARAN, body: { again: true } });
    r = await call(s, 'POST', '/api/leads-portal/panel/503/close', { cookie: FARAN, body: { rev: 1, reason: 'other', text: 'Moved abroad' } });
    assert.deepEqual(applied.map((a) => [a.leadId, a.action, a.value]), [
      ['502', 'bookingInvite', null], ['502', 'bookingInvite', 'Hello Asha'], ['502', 'outcome', 'Webinar'],
      ['510', 'webinarEmail', { text: '', again: false }], ['510', 'webinarEmail', { text: '', again: true }],
      ['503', 'leadClose', { rev: 1, reason: 'other', text: 'Moved abroad' }]]);
    for (const a of applied) { assert.equal(a.staffName, 'Faran'); assert.equal(a.actor.email, 'faran@example.com'); assert.equal(a.actor.verified, true); }
    assert.deepEqual({ ...Routes.PANEL_ACTIONS }, { invite: 'bookingInvite', webinar: 'outcome', 'webinar-email': 'webinarEmail', close: 'leadClose' });
    assert.equal(Routes.WEBINAR_OUTCOME, 'Webinar');
    assert.equal(calls(), 0);
  } finally { s.close(); }
}));

test('step 6: Retain, Not Wanted and every other action or label cannot get through — whatever the page sends', () => withWorld({}, async ({ applied }) => {
  const s = await serve(app(tryStaffAuth));
  const evil = [
    { label: 'Retain' }, { value: 'Retain' }, { outcome: 'Not Wanted', reason: 'spam caller' }, { action: 'retainAndSend' }, { action: 'outcome', value: 'Retain' },
    { label: 'Not Wanted', reason: 'He was rude to the team' }, { value: { label: 'Retain' } }, { text: 'Custom', again: 'yes' }, { message: { label: 'Retain' } },
  ];
  try {
    for (const b of evil) {
      await call(s, 'POST', '/api/leads-portal/panel/502/webinar', { cookie: FARAN, body: b });
      await call(s, 'POST', '/api/leads-portal/panel/510/webinar-email', { cookie: FARAN, body: b });
      await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: FARAN, body: b });
    }
    // the raw text 'Retain' as the body, and a query string
    await call(s, 'POST', '/api/leads-portal/panel/502/webinar?label=Retain&action=retainAndSend', { cookie: FARAN, raw: '"Retain"' });
    // no other action address exists
    for (const p of ['action', 'outcome', 'retain', 'not-wanted', 'retainAndSend', 'retainerSigned', 'recordConsultPayment', 'reopen']) {
      const r = await call(s, 'POST', '/api/leads-portal/panel/502/' + p, { cookie: FARAN, body: { action: 'outcome', value: 'Retain' } });
      assert.equal(r.status, 404, p);
    }
  } finally { s.close(); }
  assert.ok(applied.length > 0);
  for (const a of applied) {
    assert.ok(['bookingInvite', 'outcome', 'webinarEmail'].includes(a.action), a.action);
    if (a.action === 'outcome') assert.equal(a.value, 'Webinar');
    if (a.action === 'webinarEmail') assert.deepEqual(a.value, { text: '', again: false });
    if (a.action === 'bookingInvite') assert.ok(a.value === null || typeof a.value === 'string');
  }
  assert.ok(!JSON.stringify(applied.map((a) => a.value)).includes('Retain'));
  assert.ok(!JSON.stringify(applied.map((a) => a.value)).includes('Not Wanted'));
  // the real check the outcome value meets: 'Webinar' is a valid label and stays 'Webinar'
  const v = portal.validateAction('outcome', Routes.WEBINAR_OUTCOME);
  assert.equal(v.ok, true); assert.equal(v.normalized, 'Webinar'); assert.equal(v.reason, '');
}));

test('step 6: a non-text invite message is refused (400, nothing applied); signed out = 401 and nothing applied; the 11th press in a minute = 429', () => withWorld({ LEADS_NEW_LOOK: 'on' }, async ({ applied }) => {
  const s = await serve(app(tryStaffAuth));
  try {
    let r = await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: FARAN, body: { message: { a: 1 } } });
    assert.equal(r.status, 400); assert.equal(applied.length, 0);
    for (const [p, body] of PRESSES) {
      r = await call(s, 'POST', p, { body });
      assert.equal(r.status, 401, p); assert.equal(r.json.error, W0.SIGN_IN_CHANGE); assert.equal(r.json.loginUrl, '/q/auth/monday');
      r = await call(s, 'POST', p, { cookie: 'tdot_staff=' + createStaffToken({ id: '1', name: 'No Mail' }), body });
      assert.equal(r.status, 401, 'a sign-in without an email cannot press');
    }
    assert.equal(applied.length, 0);
    const who = cookieFor('melanie@example.com', 'Melanie');
    for (let i = 0; i < Routes.ACTIONS_PER_MIN; i++) assert.equal((await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: who, body: {} })).status, 200);
    r = await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: who, body: {} });
    assert.equal(r.status, 429); assert.equal(r.json.error, W0.TOO_MANY);
    assert.equal(applied.length, Routes.ACTIONS_PER_MIN);
  } finally { s.close(); }
}));

test('step 6: the app\'s refusals are passed through word for word; "already sent" carries the day; already referred / closed / gone are refused before applyAction', () => withWorld({}, async (w) => {
  const s = await serve(app(tryStaffAuth));
  const fail = (props, msg) => () => { const e = new Error(msg); Object.assign(e, props); throw e; };
  try {
    w.answer = fail({ badRequest: true }, 'No client email on file — add an email address to the lead before sending the invite.');
    let r = await call(s, 'POST', '/api/leads-portal/panel/502/invite', { cookie: FARAN, body: {} });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'No client email on file — add an email address to the lead before sending the invite.');
    w.answer = fail({ badRequest: true, alreadySent: '2026-12-03' }, 'The Webinar email was already sent to this client on 2026-12-03. Reload the page — it will ask before sending it again.');
    r = await call(s, 'POST', '/api/leads-portal/panel/510/webinar-email', { cookie: FARAN, body: {} });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'already-sent'); assert.equal(r.json.sentDay, '2026-12-03');
    assert.ok(r.json.error.startsWith('The Webinar email was already sent'));
    w.answer = fail({ conflict: true, code: 'stale' }, 'Changed by Gauri 2 minutes ago — reload to see it. Nothing was saved.');
    r = await call(s, 'POST', '/api/leads-portal/panel/502/close', { cookie: FARAN, body: { rev: 0, reason: 'not-viable' } });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'stale'); assert.equal(r.json.error, 'Changed by Gauri 2 minutes ago — reload to see it. Nothing was saved.');
    w.answer = fail({ status: 503 }, 'The Lead plan is switched off.');
    r = await call(s, 'POST', '/api/leads-portal/panel/502/close', { cookie: FARAN, body: { rev: 1, reason: 'not-viable' } });
    assert.equal(r.status, 503);
    w.answer = null;
    const n = w.applied.length;
    r = await call(s, 'POST', '/api/leads-portal/panel/510/webinar', { cookie: FARAN });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'already'); assert.equal(r.json.error, W0.DX_ALREADY_WEBINAR);
    r = await call(s, 'POST', '/api/leads-portal/panel/511/webinar', { cookie: FARAN });
    assert.equal(r.status, 409, 'the Webinar column alone counts as referred');
    r = await call(s, 'POST', '/api/leads-portal/panel/999999/invite', { cookie: FARAN, body: {} });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'gone');
    r = await call(s, 'POST', '/api/leads-portal/panel/abc/close', { cookie: FARAN, body: { rev: 1, reason: 'not-viable' } });
    assert.equal(r.status, 400);
    assert.equal(w.applied.length, n, 'nothing reached applyAction');
  } finally { s.close(); }
}));

test('step 6: a closed lead is refused before any action (the panel\'s own closed rule)', () => withWorld({}, async ({ list, applied }) => {
  assert.ok(list.find((l) => l.id === '513'));
  const s = await serve(app(tryStaffAuth));
  try {
    const row = (await D.listAnswer()).leads.find((x) => x.home === 'closed');
    assert.equal(row.id, '513', 'closing on: lead 513 is closed');
    for (const p of ['invite', 'webinar', 'close']) {
      const r = await call(s, 'POST', `/api/leads-portal/panel/${row.id}/${p}`, { cookie: FARAN, body: { rev: 1, reason: 'not-viable' } });
      assert.equal(r.status, 409, p); assert.equal(r.json.code, 'closed');
    }
    assert.equal(applied.length, 0);
  } finally { s.close(); }
}));

// ── step 5: row quick changes ──

const CFG = AUI.pageCfg ? LB.withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on' }, () => AUI.pageCfg()) : null;

test('step 5: the page facts — the Lead plan switch, the app\'s 3 Close reasons, the next steps (no Close)', () => {
  assert.equal(CFG.qualify, true);
  assert.deepEqual(Object.keys(CFG.reasons), ['not-viable', 'resolved', 'other']);
  assert.deepEqual(CFG.nextAll, ['consultation', 'direct', 'nurture', 'assess']);
  assert.deepEqual(CFG.nextInfo, ['getinfo']);
  assert.equal(LB.withEnv({ LEAD_QUALIFY: null }, () => AUI.pageCfg()).qualify, false);
});

test('step 5: Owner / Next action / Due in the demo\'s in-row look; greyed when signed out; nothing with the switch off or on a closed lead; no stage picker', () => {
  const ctx = (o) => ({ W, CFG, NEXT: { consultation: 'Consultation', direct: 'Direct retainer', nurture: 'Nurture', assess: 'Further assessment', getinfo: 'Get the missing information' }, signed: true, roster: ['Melanie', 'Prajwal'], today: '2026-12-07', ...o });
  const row = { id: '502', name: 'Asha', home: 'urgent-ready', planRev: 3, owner: 'Melanie', nextStep: 'consultation', due: '2026-12-08' };
  const own = AUI.lpaQuick(row, 'owner', ctx());
  assert.ok(own.startsWith('<select class="lpx-inl" data-qc="owner" data-id="502"'));
  assert.ok(own.includes('aria-label="Owner for Asha"') && own.includes('<option selected>Melanie</option>') && own.includes('<option>Prajwal</option>'));
  const nx = AUI.lpaQuick(row, 'next', ctx());
  assert.ok(nx.includes('aria-label="Next action for Asha"') && nx.includes('value="consultation" selected') && !nx.includes('value="close"'));
  const due = AUI.lpaQuick(row, 'due', ctx());
  assert.ok(due.startsWith('<input type="date" class="lpx-inl" data-qc="due"') && due.includes('value="2026-12-08"') && due.includes('min="2026-12-07"') && due.includes('aria-label="Due date"'));
  // signed out: greyed (disabled) with the sign-in sentence
  for (const c of ['owner', 'next', 'due']) assert.ok(AUI.lpaQuick(row, c, ctx({ signed: false })).includes(' disabled title="' + W0.SIGN_IN_CHANGE + '"'), c);
  // the switch off, a closed / Not Wanted lead, an unreadable plan: today's text
  for (const r of [{ ...row, home: 'closed' }, { ...row, home: 'not-wanted' }, { ...row, closed: true }, { ...row, planRev: null }]) assert.equal(AUI.lpaQuick(r, 'owner', ctx()), '');
  assert.equal(AUI.lpaQuick(row, 'owner', ctx({ CFG: { ...CFG, qualify: false } })), '');
  // no stage picker, nor any other column
  for (const c of ['stage', 'category', 'service', 'source', 'received', 'status']) assert.equal(AUI.lpaQuick(row, c, ctx()), '', c);
  // Getting information: get the information only; no next step = no date box
  assert.ok(AUI.lpaQuick({ ...row, home: 'getting-info', nextStep: 'getinfo' }, 'next', ctx()).includes('value="getinfo" selected'));
  assert.ok(!AUI.lpaQuick({ ...row, home: 'getting-info', nextStep: 'getinfo' }, 'next', ctx()).includes('value="consultation"'));
  assert.equal(AUI.lpaQuick({ ...row, nextStep: '' }, 'due', ctx()), '');
  // a name off the roster is kept; no owner offers "No owner"
  assert.ok(AUI.lpaQuick({ ...row, owner: 'Old Staff' }, 'owner', ctx()).includes('<option selected>Old Staff</option>'));
  assert.ok(AUI.lpaQuick({ ...row, owner: '' }, 'owner', ctx()).includes('<option value="" selected>' + W.NO_OWNER + '</option>'));
});

test('step 5: the body is the panel\'s Lead plan save shape; it goes through /panel/:id/plan (leadPlanSave) with the row\'s revision; a conflict is passed through', () => withWorld({ LEADS_NEW_LOOK: 'on' }, async (w) => {
  const row = { id: '502', planRev: 3, owner: 'Melanie', nextStep: 'consultation', due: '2026-12-08' };
  assert.deepEqual(AUI.lpaPlanBody(row, 'owner', 'Prajwal', '2026-12-07'), { rev: 3, person: 'Prajwal', ownerWas: 'Melanie' });
  assert.deepEqual(AUI.lpaPlanBody(row, 'next', 'nurture', '2026-12-07'), { rev: 3, next: 'nurture', due: '2026-12-08' });
  assert.deepEqual(AUI.lpaPlanBody({ ...row, due: '2026-12-01' }, 'next', 'nurture', '2026-12-07'), { rev: 3, next: 'nurture', due: '' }, 'a past date is not sent back');
  assert.deepEqual(AUI.lpaPlanBody(row, 'due', '2026-12-09', '2026-12-07'), { rev: 3, due: '2026-12-09' });
  const s = await serve(app(tryStaffAuth));
  try {
    let r = await call(s, 'POST', '/api/leads-portal/panel/502/plan', { cookie: FARAN, body: AUI.lpaPlanBody(row, 'owner', 'Prajwal', '2026-12-07') });
    assert.equal(r.status, 200);
    assert.deepEqual([w.applied[0].action, w.applied[0].value], ['leadPlanSave', { rev: 3, person: 'Prajwal', ownerWas: 'Melanie' }]);
    w.answer = () => { const e = new Error('Changed by Gauri 1 minute ago — reload to see it. Nothing was saved.'); e.conflict = true; e.code = 'stale'; throw e; };
    r = await call(s, 'POST', '/api/leads-portal/panel/502/plan', { cookie: FARAN, body: AUI.lpaPlanBody(row, 'due', '2026-12-09', '2026-12-07') });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'stale'); assert.ok(r.json.error.startsWith('Changed by Gauri'));
    r = await call(s, 'POST', '/api/leads-portal/panel/502/plan', { body: AUI.lpaPlanBody(row, 'due', '2026-12-09', '2026-12-07') });
    assert.equal(r.status, 401, 'signed out: refused on the server too');
  } finally { s.close(); }
}));

// ── the page in a fake DOM ──

function pageWorld(o) {
  const els = {}, made = [];
  const mk = (id) => ({ id, style: {}, innerHTML: '', textContent: '', value: '', disabled: false, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } });
  const document = { getElementById: (id) => (els[id] = els[id] || mk(id)), querySelectorAll: () => [], activeElement: null };
  const fetched = [], asked = [];
  const ctx = { document, window: { confirm: (t) => { asked.push(t); return o.yes !== false; } }, Date, JSON, Object, Array, String, Number, Math, encodeURIComponent, RegExp, Intl, Promise, getKey: () => 'k' };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: { consultation: 'Consultation', getinfo: 'Get information' } }), ctx);
  vm.runInContext(PUI.buildLppScript(), ctx);
  vm.runInContext(AUI.buildLpaScript(CFG), ctx);
  ctx.lppFetch = (url, body) => { fetched.push([url, body]); return Promise.resolve(o.reply || { status: 200, j: { ok: true, message: 'Done.' } }); };
  ctx.lppAfterSave = (id, text) => { made.push(['after', id, text]); };
  ctx.lpxLoad = () => { made.push(['load']); };
  ctx.LPX.data = { today: '2026-12-07', close: o.close !== false, me: { signedIn: o.signedIn !== false }, roster: ['Melanie'], leads: [o.row] };
  return { ctx, els, fetched, asked, made };
}
const flush = () => new Promise((r) => setImmediate(r));

test('step 5 page: the row cell carries the control; a change posts to the plan address and reads the list again', async () => {
  const row = { id: '502', name: 'Asha', home: 'urgent-ready', planRev: 3, owner: 'Melanie', nextStep: 'consultation', due: '2026-12-08' };
  const P = pageWorld({ row });
  const cell = vm.runInContext('lpxCell(LPX.data.leads[0], "owner")', P.ctx);
  assert.ok(cell.includes('lpx-own') && cell.includes('data-qc="owner"'));
  assert.ok(!vm.runInContext('lpxCell(LPX.data.leads[0], "stage")', P.ctx).includes('data-qc'), 'no stage picker');
  const el = { value: 'Melanie', disabled: false, attrs: { 'data-id': '502', 'data-qc': 'due' }, getAttribute(k) { return this.attrs[k]; } };
  el.value = '2026-12-10';
  P.ctx.__el = el;
  vm.runInContext('lpaQuickSave(__el)', P.ctx);
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(P.fetched)), [['/api/leads-portal/panel/502/plan', { rev: 3, due: '2026-12-10' }]]);
  assert.deepEqual(P.made, [['load']], 'the list and its counts are read again');
  assert.ok(P.els['lpa-rowmsg'].innerHTML.includes('Done.'));
  // signed out: greyed
  const Q = pageWorld({ row, signedIn: false });
  assert.ok(vm.runInContext('lpxCell(LPX.data.leads[0], "next")', Q.ctx).includes(' disabled '));
});

test('step 6 page: the demo\'s buttons by state; every press asks "Are you sure?" naming what happens; no to the question = nothing sent', async () => {
  const B = (o) => AUI.lpaButtons({ W, edit: true, close: true, webinar: false, booked: false, id: '502', consultations: '/admin/consultations', ...o });
  const all = B();
  const order = ['Prepare booking invitation', 'Refer to webinar pipeline', 'Book consultation', 'Record closure', 'Create retainer', 'Open booking page as this client'];
  let at = -1; for (const w of order) { const i = all.indexOf(w); assert.ok(i > at, w); at = i; }
  assert.ok(!all.includes('Send webinar email'));
  const web = B({ webinar: true });
  assert.ok(web.includes('Send webinar email') && !web.includes('Refer to webinar pipeline') && !web.includes('Prepare booking invitation'));
  assert.ok(!B({ close: false }).includes('Record closure'), 'only while LEAD_CLOSE is on');
  assert.ok(!B({ booked: true }).includes('Prepare booking invitation'));
  const ro = B({ edit: false });
  for (const w of ['data-lpa="invite"', 'data-lpa="webinar"', 'data-lpa="close"', 'data-lpa="webemail"']) assert.ok(!ro.includes(w), 'signed out: ' + w);
  assert.ok(ro.includes('Book consultation') && ro.includes('Create retainer'), 'the links stay');
  // what each press says
  assert.equal(AUI.lpaAsk('invite', W), W0.DX_FX_INVITE + ' Are you sure?');
  assert.ok(W0.DX_FX_INVITE.includes('emailed') && W0.DX_FX_INVITE.includes('Reminder emails') && W0.DX_FX_INVITE.includes('Invite sent'));
  assert.ok(W0.DX_FX_REFER.includes('Webinar') && W0.DX_FX_REFER.includes('staff') && W0.DX_FX_REFER.includes('reminders stop') && W0.DX_FX_REFER.includes('No email goes to the client'));
  assert.ok(AUI.lpaAsk('webemail', W).includes('has not given marketing permission (Not asked)'));
  assert.ok(!AUI.lpaAsk('webemail', W, '', 'Opted in').includes('Not asked') && !AUI.lpaAsk('webemail', W, '2026-12-03', 'Opted in').includes('Not asked'));
  assert.equal(AUI.lpaAsk('webemail', W, '2026-12-03'), 'The Webinar email was already sent to this client on 2026-12-03. Send it AGAIN? ' + W0.DX_NO_CONSENT);
  assert.ok(W0.DX_FX_CLOSE.includes('Closed') && W0.DX_FX_CLOSE.includes('No email is sent') && W0.DX_FX_CLOSE.includes('reminders stop'));
  assert.equal(AUI.lpaPath('webinar', '5'), '/api/leads-portal/panel/5/webinar');
  assert.equal(AUI.lpaPath('retain', '5'), '', 'no other address can be built');
  // the close box: the app's 3 reasons
  const box = AUI.lpaBoxHtml('close', W, CFG.reasons);
  for (const w of ['Record closure', 'Reason', 'Choose…', 'Not eligible or not viable at this time', 'Resolved without a consultation', 'Other', 'Close enquiry', 'Cancel']) assert.ok(box.includes(w), w);
  assert.ok(AUI.lpaBoxHtml('webemail', W, {}).includes('lpa-warn'));
  // presses in the fake page
  const lead = { id: '502', planRev: 3, closed: false, demo: {} };
  for (const [kind, url, body] of [['invite', '/api/leads-portal/panel/502/invite', {}], ['webinar', '/api/leads-portal/panel/502/webinar', {}], ['webemail', '/api/leads-portal/panel/502/webinar-email', { again: false }]]) {
    const P = pageWorld({ row: { id: '502' } });
    P.ctx.LPX.panel = { lead };
    vm.runInContext('lpaGo(' + JSON.stringify(kind) + ', false, "")', P.ctx);
    await flush();
    assert.equal(P.asked.length, 1); assert.ok(P.asked[0].endsWith('Are you sure?') || P.asked[0].includes('No marketing consent'));
    assert.deepEqual(JSON.parse(JSON.stringify(P.fetched)), [[url, body]]);
    assert.deepEqual(P.made, [['after', 'lpa-msg', 'Done.']], 'the list, its counts and the panel are read again');
    const N = pageWorld({ row: { id: '502' }, yes: false });
    N.ctx.LPX.panel = { lead };
    vm.runInContext('lpaGo(' + JSON.stringify(kind) + ', false, "")', N.ctx);
    await flush();
    assert.equal(N.fetched.length, 0, 'no to the question = nothing sent');
  }
  // close: reason and text from the box
  const C = pageWorld({ row: { id: '502' } });
  C.ctx.LPX.panel = { lead };
  C.els['lpa-reason'] = { value: 'other' }; C.els['lpa-why'] = { value: 'Moved abroad' };
  vm.runInContext('lpaGo("close", false, "")', C.ctx);
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(C.fetched)), [['/api/leads-portal/panel/502/close', { rev: 3, reason: 'other', text: 'Moved abroad' }]]);
});

test('step 6 page: refusal texts are shown word for word; "already sent" asks "send it AGAIN?" with the day, then sends again:true; a day known from Load notes asks first', async () => {
  const lead = { id: '510', planRev: 1, closed: false, demo: {} };
  const P = pageWorld({ row: { id: '510' }, reply: { status: 400, j: { error: 'No client email on file — add an email address to the lead before sending the Webinar email.' } } });
  P.ctx.LPX.panel = { lead };
  vm.runInContext('lpaGo("webemail", false, "")', P.ctx);
  await flush();
  assert.equal(P.els['lpa-box-msg'].textContent, 'No client email on file — add an email address to the lead before sending the Webinar email.');
  const Q = pageWorld({ row: { id: '510' }, reply: { status: 409, j: { code: 'already-sent', sentDay: '2026-12-03', error: 'x' } } });
  Q.ctx.LPX.panel = { lead };
  vm.runInContext('lpaGo("webemail", false, "")', Q.ctx);
  await flush(); await flush();
  assert.equal(Q.asked.length, 2);
  assert.ok(Q.asked[1].startsWith('The Webinar email was already sent to this client on 2026-12-03. Send it AGAIN?'));
  assert.deepEqual(JSON.parse(JSON.stringify(Q.fetched.map((f) => f[1]))), [{ again: false }, { again: true }]);
  const K = pageWorld({ row: { id: '510' } });
  K.ctx.LPX.panel = { lead }; K.ctx.LPX.panelSent = { 510: '2026-12-02' };
  vm.runInContext('lpaGo("webemail", false, "")', K.ctx);
  await flush();
  assert.ok(K.asked[0].startsWith('The Webinar email was already sent to this client on 2026-12-02. Send it AGAIN?'));
  assert.deepEqual(JSON.parse(JSON.stringify(K.fetched[0][1])), { again: true });
});

// ── step 7: links only ──

test('step 7: the money / contract / booking buttons only open existing pages; the client\'s booking link is never on the page', () => {
  const html = AUI.lpaButtons({ W, edit: true, close: true, webinar: false, booked: false, id: '502', consultations: '/admin/consultations' });
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ['/admin/consultations', '/admin/consultation/502', '/admin/consultations']);
  assert.ok(html.includes(W0.DX_BOOK_TIP) && W0.DX_BOOK_TIP.includes('Direct consultation'));
  assert.ok(html.includes('Open booking page as this client') && html.includes(W0.DX_BOOKING_AS_TIP));
  assert.equal(AUI.lpaRefundLink(W, '502', { kind: 'card', day: '2026-12-01' }).match(/href="([^"]+)"/)[1], '/admin/consultation/502');
  assert.ok(AUI.lpaRefundLink(W, '502', { kind: 'card' }).includes('Record refund'));
  assert.equal(AUI.lpaRefundLink(W, '502', { kind: 'waived' }), '', 'nothing to refund on a waived fee');
  assert.equal(AUI.lpaRefundLink(W, '502', null), '');
  const ret = AUI.lpaRetainerLinks(W, '502', '2026-12-01', '');
  assert.ok(ret.includes('Mark signed') && ret.includes('>Cancel ↗<'));
  assert.deepEqual([...ret.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ['/admin/consultation/502', '/admin/consultation/502']);
  assert.equal(AUI.lpaRetainerLinks(W, '502', '2026-12-01', '2026-12-02'), '', 'signed: nothing to mark');
  assert.equal(AUI.lpaRetainerLinks(W, '502', '', ''), '');
  // no merge, no link-records button: matches stay as listed links
  for (const bad of ['Link records', 'Same person', '/book', 'token']) assert.ok(!html.includes(bad), bad);
  const page = LB.withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
  assert.ok(!/\/book\//.test(page) && !page.includes('/book?'), 'no booking page address on the page');
  assert.ok(!page.includes('caseAccessToken') && !page.includes('bookingToken'));
});

test('steps 5-7: the inline-script rules hold; the page scripts parse (vm.Script and node --check); the words are the demo\'s or wait for approval', () => {
  for (const f of AUI.LPA_FUNCTIONS) {
    const t = f.toString();
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'innerWidth', 'max-width', 'matchMedia', 'fetch(']) assert.ok(!t.includes(bad), f.name + ' has ' + bad);
  }
  const html = LB.withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
  assert.ok(html.includes('var LPA_CFG=') && html.includes('id="lpa-rowmsg"'));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 1);
  for (const sc of scripts) new vm.Script(sc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpa-'));
  try {
    const f = path.join(dir, 'page.js');
    fs.writeFileSync(f, scripts.join('\n;\n'));
    execFileSync(process.execPath, ['--check', f]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // the demo's own words (pages-leads.js:78-80, 247-252, 298, 306, 344) are not waiting; the builder words are
  for (const k of ['DX_QC_OWNER_FOR', 'DX_QC_NEXT_FOR', 'DX_QC_DUE', 'DX_BTN_INVITE', 'DX_BTN_REFER', 'DX_BTN_BOOK', 'DX_BTN_CLOSE', 'DX_BTN_RETAINER', 'DX_BTN_REFUND', 'DX_BTN_SIGNED', 'DX_CANCEL', 'DX_CLOSE_OK', 'DX_REASON', 'DX_CHOOSE']) assert.ok(!W0.PENDING_APPROVAL.includes(k), k);
  for (const k of ['DX_BTN_BOOKING_AS', 'DX_BTN_WEBINAR_EMAIL', 'DX_SEND_INVITE', 'DX_INVITE_MSG', 'DX_FX_INVITE', 'DX_FX_REFER', 'DX_FX_WEBEMAIL', 'DX_NO_CONSENT', 'DX_FX_CLOSE', 'DX_SURE', 'DX_AGAIN_A', 'DX_AGAIN_B', 'DX_ALREADY_WEBINAR', 'DX_SAY_WHY', 'DX_BOOK_TIP', 'DX_LINK_TIP', 'DX_BOOKING_AS_TIP']) assert.ok(!W0.PENDING_APPROVAL.includes(k) && typeof W0[k] === 'string', k);
  assert.equal(W0.DX_BTN_INVITE, 'Prepare booking invitation'); assert.equal(W0.DX_BTN_REFER, 'Refer to webinar pipeline'); assert.equal(W0.DX_BTN_CLOSE, 'Record closure');
  const all = JSON.stringify(Object.fromEntries(Object.entries(W0).filter(([k]) => k.startsWith('DX_')))).toLowerCase();
  for (const bad of ['credit', 'token', 'folder', 'account id']) assert.ok(!all.includes(bad), bad);
});

test('step 6 panel: the buttons sit after "Add note", the box and the message line are drawn; signed out shows only the links', () => {
  const draw = (signedIn, demo) => {
    const els = {};
    const mk = (id) => ({ id, style: {}, innerHTML: '', textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } });
    const document = { getElementById: (id) => (id === 'lpp-body' ? (els[id] = els[id] || mk(id)) : null), querySelectorAll: () => [], activeElement: null };
    const ctx = { document, window: {}, Date, JSON, Object, Array, String, Number, Math, encodeURIComponent, RegExp, Intl, getKey: () => 'k' };
    vm.createContext(ctx);
    vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: {} }), ctx);
    vm.runInContext(PUI.buildLppScript(), ctx);
    vm.runInContext(AUI.buildLpaScript(CFG), ctx);
    const lead = { id: '7', name: 'Asha', home: 'none', open: true, closed: false, createdDay: '2026-12-01', owner: '', facts: {}, contact: null,
      plan: { ok: true, next: '', due: '', reason: null, nextChoices: [] }, invites: {}, booking: {}, dates: { retainerSent: '2026-12-02' }, matches: [], heldBy: '', heldWhy: [], demo };
    ctx.LPX.data = { today: '2026-12-21', close: true, me: { signedIn }, leads: [{ id: '7', home: 'none', bookingStatus: '' }] };
    ctx.LPX.panel = { lead, options: { owners: [], remarks: [], sources: [] } };
    ctx.LPX.panelTab = 'overview';
    vm.runInContext('lppDraw()', ctx);
    const ov = els['lpp-body'].innerHTML;
    ctx.LPX.panelTab = 'appts';
    vm.runInContext('lppDraw()', ctx);
    return [ov, els['lpp-body'].innerHTML];
  };
  const [ov, ap] = draw(true, { steps: [], suggestion: {}, consent: {}, payment: { kind: 'card', label: 'Card', day: '2026-12-01' } });
  assert.ok(ov.indexOf('Add note') < ov.indexOf('Prepare booking invitation'));
  for (const w of ['Prepare booking invitation', 'Refer to webinar pipeline', 'Book consultation', 'Record closure', 'Create retainer', 'Open booking page as this client', 'id="lpa-box"', 'id="lpa-msg"']) assert.ok(ov.includes(w), w);
  for (const w of ['Record refund', 'Mark signed', '>Cancel ↗<']) assert.ok(ap.includes(w), w);
  const [ro] = draw(false, { steps: [], suggestion: {}, consent: {} });
  assert.ok(!ro.includes('data-lpa=') && ro.includes('Book consultation'));
  const [wb] = draw(true, { steps: [], suggestion: {}, consent: {}, webinar: { since: '2026-12-10' } });
  assert.ok(wb.includes('Send webinar email') && !wb.includes('Refer to webinar pipeline'));
});
