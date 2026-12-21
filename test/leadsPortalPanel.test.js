'use strict';
/**
 * The new Leads page, build step 2: the side panel (services/leadsPortalPanel) and the change addresses of
 * routes/leadsPortalRoutes (panel, notes, plan, note, contact, classify). Offline: a made-up board, a fixed clock,
 * every Monday call refused; the saves are checked to go through today's applyAction with the right action.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const LB = require('./helpers/leadListBoard');
const D = require('../src/services/leadsPortalData');
const Panel = require('../src/services/leadsPortalPanel');
const snap = require('../src/services/leadSnapshot');
const portal = require('../src/services/consultantPortalService');
const LS = require('../src/services/leadStatusService');
const notes = require('../src/services/consultNotesIndex');
const mondayApi = require('../src/services/mondayApi');
const W = require('../config/leadsPortalWords');
const { createStaffToken, tryStaffAuth } = require('../src/middleware/staffAuth');

const SECRET = 'call 416-555-0199 or secret@mail.com';
function boardWithContacts() {
  const list = LB.board().map((l) => ({ ...l }));
  list.push({ ...list[0], id: '701', fullName: 'Test Client Person' });
  list.push({ ...list[0], id: '801', fullName: 'Booked Twin', bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' });
  list.push({ ...list[0], id: '802', fullName: 'Case Twin', clientMasterItemId: '9999', retainerSigned: '2026-11-01', conversionStatus: 'Retained' });
  for (const l of list) {
    const email = ['501', '502', '801', '802', '701'].includes(l.id) ? 'Same@Mail.com' : `p${l.id}@mail.com`;
    Object.defineProperty(l, snap.CONTACT, { value: { email, phone: l.id === '503' ? '+1 (416) 555-0100' : '', clientId: '' }, enumerable: false });
    l.caseAccessToken = 'TOKEN-SECRET'; l.oneDriveFolderId = 'FOLDER-SECRET'; l.clientAccountId = 'ACCOUNT-SECRET';
  }
  return list;
}

async function withWorld(env, fn) {
  const list = boardWithContacts();
  return LB.withEnv({ LEAD_QUALIFY: 'on', LEADS_GLANCE: null, LEAD_CLOSE: null, LEADS_NEW_LOOK: 'preview', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com', ...env }, async () => {
    const keep = { leads: snap.leads, copy: snap.copyForJobs, cs: LS.copyState, act: LS.activityFor, now: Date.now, q: mondayApi.query, known: notes.known, times: notes.timesFor, apply: portal.applyAction };
    let mondayCalls = 0;
    snap.leads = async () => list;
    snap.copyForJobs = () => ({ leads: list, at: LB.NOW - 60000, ageMs: 60000 });
    LS.copyState = () => ({ at: LB.NOW, needsFull: false, capped: false });
    const A = LB.acts();
    A['502'] = { invites: [], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: { label: 'Remark: x', by: 'Melanie', at: LB.NOW - 1000, text: SECRET } };
    LS.activityFor = (id) => A[String(id)] || null;
    Date.now = () => LB.NOW;
    mondayApi.query = async () => { mondayCalls++; throw new Error('no Monday call'); };
    notes.known = () => true;
    notes.timesFor = () => null;
    const applied = [];
    portal.applyAction = async (a) => { applied.push(a); return { ok: true, message: 'Done (fake).' }; };
    portal.invalidateLeadsQueue(); D._reset();
    // the page has loaded its list (the panel saves read only the list kept in memory)
    if (!env.noList) await D.listAnswer();
    mondayCalls = 0;
    try { return await fn({ list, calls: () => mondayCalls, applied }); } finally {
      snap.leads = keep.leads; snap.copyForJobs = keep.copy; LS.copyState = keep.cs; LS.activityFor = keep.act; Date.now = keep.now; mondayApi.query = keep.q;
      notes.known = keep.known; notes.timesFor = keep.times; portal.applyAction = keep.apply; portal.invalidateLeadsQueue(); D._reset();
    }
  });
}

function serve(app) { return new Promise((res) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => res(s)); }); }
async function call(server, method, p, { cookie, body } = {}) {
  const port = server.address().port;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, text, json, headers: r.headers };
}
function app(staffGetter, deps) {
  const express = require('express');
  const a = express();
  a.use(require('cookie-parser')());
  a.use('/api/leads-portal', require('../src/routes/leadsPortalRoutes').router({ staff: staffGetter, ...(deps || {}) }));
  return a;
}
const cookieFor = (email, name = 'Faran') => 'tdot_staff=' + createStaffToken({ id: '1', name, email });
const FARAN = cookieFor('faran@example.com');

const NEW_ADDRESSES = [['GET', '/api/leads-portal/panel/501'], ['GET', '/api/leads-portal/panel/501/notes'], ['POST', '/api/leads-portal/panel/501/plan'],
  ['POST', '/api/leads-portal/panel/501/note'], ['POST', '/api/leads-portal/panel/501/contact'], ['POST', '/api/leads-portal/classify']];

test('pin: switch off / not ready / not a viewer = every new address answers exactly as an unknown path (cookie never read while off)', async () => {
  const unknown = await (async () => { const s = await serve(app(() => null)); try { return await call(s, 'GET', '/api/nothing-here'); } finally { s.close(); } })();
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
        for (const [m, p] of NEW_ADDRESSES) {
          const r = await call(s, m, p, m === 'POST' ? { body: { x: 1 } } : {});
          assert.equal(r.status, 404, JSON.stringify(env) + m + p);
          if (m === 'GET') assert.equal(r.text.replace(p, '/api/nothing-here'), unknown.text);
        }
      } finally { s.close(); }
    });
  }
});

test('panel: 0 Monday calls; no secret ids; email/phone only for a Monday sign-in; the full last remark; matches with type, link and no contact', () => withWorld({}, async ({ calls }) => {
  const anon = await Panel.panelRead('502', { signedIn: false });
  assert.equal(anon.ok, true);
  assert.equal(calls(), 0);
  const t = JSON.stringify(anon);
  for (const bad of ['TOKEN-SECRET', 'FOLDER-SECRET', 'ACCOUNT-SECRET', 'Same@Mail', 'same@mail', '555-0100']) assert.ok(!t.includes(bad), bad);
  assert.equal(anon.lead.contact, null);
  assert.equal(anon.lead.lastRemark.text, SECRET, 'the remark in full (it is the remark, not a contact field)');
  const types = Object.fromEntries(anon.lead.matches.map((m) => [m.id, m]));
  assert.deepEqual(Object.keys(types).sort(), ['501', '801', '802'], 'test records and the lead itself left out');
  assert.equal(types['501'].type, 'lead'); assert.equal(types['501'].link, '/admin/lead/501'); assert.equal(types['501'].by, 'email');
  assert.equal(types['801'].type, 'booked'); assert.equal(types['801'].link, '/admin/consultation/801');
  assert.equal(types['802'].type, 'case'); assert.equal(types['802'].caseMissing, true, 'the case is not in the Cases copy');
  assert.equal(anon.lead.matches.length, (await D.listAnswer()).leads.find((r) => r.id === '502').matchN, 'the row badge and the list agree');
  assert.deepEqual(anon.lead.journey.map((s) => s.key), ['received', 'invited', 'booked', 'consulted', 'retained']);
  assert.equal(anon.lead.plan.reason, null);
  assert.ok(!anon.lead.plan.nextChoices.includes('close'));
  const signed = await Panel.panelRead('503', { signedIn: true });
  assert.deepEqual(signed.lead.contact.locks, { fullName: false, email: false, phone: false });
  assert.equal(signed.lead.contact.phone, '+1 (416) 555-0100');
  assert.equal(signed.lead.invites.invite, '2026-12-04');
  assert.equal((await Panel.panelRead('522', { signedIn: true })).ok, false, 'a booked lead is not on the Leads list');
  assert.equal(calls(), 0);
}));

test('panel: the Lead plan reason (part q) is shown', () => withWorld({}, async ({ list }) => {
  list.find((l) => l.id === '505').leadPlan = LB.planCell({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: '2026-12-10' }, q: { cat: 'getting-info', why: 'Needs passport', by: 'Gauri', at: '2026-12-06T15:00:00Z' } });
  const p = await Panel.panelRead('505', { signedIn: false });
  assert.deepEqual(p.lead.plan.reason, { cat: 'getting-info', why: 'Needs passport', by: 'Gauri', at: '2026-12-06T15:00:00Z' });
  assert.deepEqual(p.lead.plan.nextChoices, ['getinfo']);
}));

test('routes: GET panel (no-store), contact details only with a sign-in; 409 gone for a lead off the list', () => withWorld({}, async () => {
  const s = await serve(app(tryStaffAuth));
  try {
    await LB.withEnv({ LEADS_NEW_LOOK: 'on' }, async () => {
      const anon = await call(s, 'GET', '/api/leads-portal/panel/503');
      assert.equal(anon.status, 200); assert.equal(anon.json.lead.contact, null);
      assert.equal(anon.headers.get('cache-control'), 'private, no-store');
    });
    const me = await call(s, 'GET', '/api/leads-portal/panel/503', { cookie: FARAN });
    assert.equal(me.json.lead.contact.email, 'p503@mail.com');
    const gone = await call(s, 'GET', '/api/leads-portal/panel/522', { cookie: FARAN });
    assert.equal(gone.status, 409); assert.equal(gone.json.code, 'gone');
  } finally { s.close(); }
}));

test('routes: every change needs a Monday sign-in WITH an email (401, the approved sentence, nothing applied)', () => withWorld({ LEADS_NEW_LOOK: 'on' }, async ({ applied }) => {
  for (const getter of [() => null, () => ({ name: 'Typed Name', email: '' })]) {
    const s = await serve(app(getter));
    try {
      for (const [m, p] of NEW_ADDRESSES.filter(([m]) => m === 'POST')) {
        const r = await call(s, m, p, { body: { rev: 1, target: 'future', reason: 'Some reason', leads: [{ id: '501', seen: 0 }] } });
        assert.equal(r.status, 401, p);
        assert.deepEqual(r.json, { error: 'Sign in with Monday to change leads', loginUrl: '/q/auth/monday' });
      }
    } finally { s.close(); }
  }
  assert.equal(applied.length, 0);
}));

test('routes: plan / note / contact go through today\'s applyAction with the right action, the real name and the Monday actor', () => withWorld({}, async ({ applied }) => {
  const s = await serve(app(tryStaffAuth));
  const keepLog = console.log; const logs = []; console.log = (x) => logs.push(String(x));
  try {
    const mel = cookieFor('mel@example.com', 'Melanie');
    await LB.withEnv({ LEADS_NEW_LOOK: 'on' }, async () => {
      const a = await call(s, 'POST', '/api/leads-portal/panel/501/plan', { cookie: mel, body: { rev: 0, person: 'Melanie', ownerWas: 'Melanie', next: 'consultation', due: '2026-12-09', junk: 'x' } });
      assert.equal(a.status, 200); assert.equal(a.json.message, 'Done (fake).');
      const b = await call(s, 'POST', '/api/leads-portal/panel/501/note', { cookie: mel, body: { preset: 'no-answer', text: 'Left a voicemail' } });
      assert.equal(b.status, 200);
      const c = await call(s, 'POST', '/api/leads-portal/panel/501/contact', { cookie: mel, body: { fullName: 'Person 501', email: 'new@mail.com', phone: '', sourceChannel: 'Website', caseTypeInterest: '' } });
      assert.equal(c.status, 200);
    });
    assert.deepEqual(applied.map((x) => x.action), ['leadPlanSave', 'remark', 'saveBasicInfo']);
    assert.deepEqual(applied[0].value, { rev: 0, person: 'Melanie', ownerWas: 'Melanie', next: 'consultation', due: '2026-12-09' });
    for (const x of applied) { assert.equal(x.leadId, '501'); assert.equal(x.staffName, 'Melanie'); assert.equal(x.actor.verified, true); assert.equal(x.actor.email, 'mel@example.com'); }
    assert.deepEqual(applied[1].value, { preset: 'no-answer', text: 'Left a voicemail' });
    assert.ok(!logs.join(' ').includes('new@mail.com'), 'no contact detail in a log line');
  } finally { console.log = keepLog; s.close(); }
}));

test('routes: today\'s refusals are passed on (409 stale, 400, 401 -> the approved sentence); a closed or gone lead is refused before any save', () => withWorld({ LEAD_CLOSE: 'on' }, async ({ applied }) => {
  const s = await serve(app(tryStaffAuth));
  const portalApply = portal.applyAction;
  try {
    portal.applyAction = async () => { throw Object.assign(new Error('Changed by Gauri — reload to see it. Nothing was saved.'), { conflict: true, code: 'stale' }); };
    let r = await call(s, 'POST', '/api/leads-portal/panel/501/plan', { cookie: FARAN, body: { rev: 0 } });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'stale');
    portal.applyAction = async () => { throw Object.assign(new Error('Pick a remark or write one.'), { badRequest: true }); };
    r = await call(s, 'POST', '/api/leads-portal/panel/501/note', { cookie: FARAN, body: {} });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'Pick a remark or write one.');
    portal.applyAction = async () => { throw Object.assign(new Error('Sign in with Monday to save the lead plan.'), { status: 401 }); };
    r = await call(s, 'POST', '/api/leads-portal/panel/501/plan', { cookie: FARAN, body: { rev: 0 } });
    assert.equal(r.status, 401); assert.equal(r.json.error, W.SIGN_IN_CHANGE);
    portal.applyAction = portalApply;
    r = await call(s, 'POST', '/api/leads-portal/panel/522/note', { cookie: FARAN, body: { text: 'x' } });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'gone');
    const a = await D.listAnswer();
    const closed = a.leads.find((x) => x.home === 'closed');
    if (closed) {
      r = await call(s, 'POST', `/api/leads-portal/panel/${closed.id}/contact`, { cookie: FARAN, body: { fullName: 'x' } });
      assert.equal(r.status, 409); assert.equal(r.json.code, 'closed');
    }
    assert.equal(applied.length, 0);
  } finally { portal.applyAction = portalApply; s.close(); }
}));

test('routes: classify — shape 400 with 0 calls, one lead only, reason 5-200, answer codes and statuses; 31st in a minute -> 429', () => withWorld({}, async () => {
  const seen = [];
  const fake = { classifyOne: async (a) => { seen.push(a); return { code: a.target === 'future' ? 'changed' : a.target === 'none' ? 'held' : 'failed', id: a.leadId }; } };
  const s = await serve(app(tryStaffAuth, { classify: fake }));
  const keepLog = console.log; console.log = () => {};
  try {
    const post = (body) => call(s, 'POST', '/api/leads-portal/classify', { cookie: FARAN, body });
    assert.equal((await post({ target: 'nope', reason: 'Some reason', leads: [{ id: '501', seen: 0 }] })).status, 400);
    assert.equal((await post({ target: 'future', reason: 'Some reason', leads: [{ id: '501', seen: 0 }, { id: '502', seen: 1 }] })).status, 400);
    assert.equal((await post({ target: 'future', reason: 'Some reason', leads: [{ id: '501' }] })).status, 400);
    const short = await post({ target: 'future', reason: ' abc ', leads: [{ id: '501', seen: 0 }] });
    assert.equal(short.status, 400); assert.equal(short.json.error, W.CL_REASON_SHORT);
    assert.equal(seen.length, 0);
    const ok = await post({ target: 'future', reason: '  Wants   to wait ', leads: [{ id: '501', seen: 0 }] });
    assert.equal(ok.status, 200); assert.equal(seen[0].reason, 'Wants to wait'); assert.equal(seen[0].actor.email, 'faran@example.com');
    assert.equal(seen[0].via, '', 'no via = not the board');
    await post({ target: 'future', reason: 'Some reason', via: 'board', leads: [{ id: '501', seen: 0 }] });
    await post({ target: 'future', reason: 'Some reason', via: 'panel<x>', leads: [{ id: '501', seen: 0 }] });
    assert.equal(seen[1].via, 'board', 'a board drag is passed on'); assert.equal(seen[2].via, '', 'anything else is not the board');
    assert.equal((await post({ target: 'none', reason: 'Some reason', leads: [{ id: '501', seen: 0 }] })).status, 409);
    assert.equal((await post({ target: 'urgent-ready', reason: 'Some reason', leads: [{ id: '501', seen: 0 }] })).status, 502);
    let last = 0;
    for (let i = 0; i < 30; i++) last = (await post({ target: 'future', reason: 'Some reason', leads: [{ id: '501', seen: 0 }] })).status;
    assert.equal(last, 429);
  } finally { console.log = keepLog; s.close(); }
}));

test('routes: Load notes = ONE Monday call through updatesService, only when asked', () => withWorld({}, async () => {
  const U = require('../src/services/updatesService');
  const keep = U.getUpdatesForItem;
  let n = 0;
  U.getUpdatesForItem = async (id) => { n++; return [{ id: '1', body: 'A note', at: '2026-12-01T10:00:00Z', by: 'Melanie' }]; };
  const s = await serve(app(tryStaffAuth));
  try {
    await call(s, 'GET', '/api/leads-portal/panel/501', { cookie: FARAN });
    assert.equal(n, 0, 'opening the panel reads no notes');
    const r = await call(s, 'GET', '/api/leads-portal/panel/501/notes', { cookie: FARAN });
    assert.equal(r.status, 200); assert.deepEqual(r.json.notes, [{ at: '2026-12-01T10:00:00Z', by: 'Melanie', body: 'A note' }]);
    assert.equal(n, 1);
  } finally { U.getUpdatesForItem = keep; s.close(); }
}));

test('the panel files never require getLeadDetail, OneDrive or Square', () => {
  const fs = require('fs');
  for (const f of ['src/services/leadsPortalPanel.js', 'src/services/leadClassifyService.js', 'src/routes/leadsPortalPanelUi.js']) {
    const t = fs.readFileSync(require('path').join(__dirname, '..', f), 'utf8');
    assert.ok(!/getLeadDetail\(/.test(t), f + ' calls getLeadDetail');
    assert.ok(!/require\([^)]*(oneDrive|consultPrice|square)/i.test(t), f + ' requires OneDrive / Square');
  }
});

test('panel UI: browser functions follow the page rules; the pure helpers give the approved / pending words', () => {
  const PUI = require('../src/routes/leadsPortalPanelUi');
  for (const f of PUI.LPP_FUNCTIONS) {
    const t = f.toString();
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'innerWidth', 'max-width', 'matchMedia']) assert.ok(!t.includes(bad), f.name + ' has ' + bad);
  }
  assert.equal((PUI.LPP_CSS.match(/@media \(max-width: 760px\)/g) || []).length, 1);
  global.lpxHeldWord = (c) => ({ ro: 'Removal order' })[c] || '';
  try {
    assert.equal(PUI.lcHeldText(['ro'], W), "Held for a safety review (Removal order). Review it on the lead's own page. Nothing was changed.");
    assert.equal(PUI.lcBlock({ home: 'urgent-unclear', heldBy: 'review', heldWhy: ['ro'] }, W, {}), PUI.lcHeldText(['ro'], W));
  } finally { delete global.lpxHeldWord; }
  assert.equal(PUI.lcResultText({ code: 'already', target: 'future' }, W, { future: 'Future Potential' }, {}), 'Already under Future Potential.');
  assert.equal(PUI.lcResultText({ code: 'stale' }, W, {}, {}), W.CL_STALE);
  assert.equal(PUI.lcReasonClean('  a\n\tb   c '), 'a b c');
  assert.equal(PUI.lcBlock({ home: 'future', heldBy: '' }, W, {}), '');
});

test('routes: contact save with the opened values — refused as stale when the lead changed since; no list in memory = gone, 0 Monday calls', () => withWorld({}, async ({ applied, list, calls }) => {
  const s = await serve(app(tryStaffAuth));
  const keepLog = console.log; console.log = () => {};
  try {
    const opened = (await call(s, 'GET', '/api/leads-portal/panel/501', { cookie: FARAN })).json.lead.contact;
    const was = { fullName: opened.fullName, email: opened.email, phone: opened.phone, sourceChannel: opened.sourceChannel, caseTypeInterest: opened.caseTypeInterest, referredBy: opened.referredBy };
    let r = await call(s, 'POST', '/api/leads-portal/panel/501/contact', { cookie: FARAN, body: { fullName: 'X', was } });
    assert.equal(r.status, 200);
    r = await call(s, 'POST', '/api/leads-portal/panel/501/contact', { cookie: FARAN, body: { fullName: 'X', was: { ...was, phone: was.phone + '9' } } });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'stale'); assert.equal(r.json.error, W.CL_STALE);
    assert.equal(applied.length, 1);
    assert.ok(list.length > 0);
    D._reset();
    r = await call(s, 'POST', '/api/leads-portal/panel/501/note', { cookie: FARAN, body: { text: 'x' } });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'gone');
    assert.equal(calls(), 0);
  } finally { console.log = keepLog; s.close(); }
}));

test('panel UI: possible matches show the first 10, then "and N more" (owner 12-20)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/leadsPortalPanelUi.js'), 'utf8');
  assert.ok(/msAll\.slice\(0, 10\)/.test(src), 'cap at 10');
  const W = require('../config/leadsPortalWords');
  assert.equal(W.MATCHES_MORE_A + 3 + W.MATCHES_MORE_B, 'and 3 more');
  assert.ok([...W.PENDING_APPROVAL].every((k) => k.startsWith('BK_') || k.startsWith('BD_') || k.startsWith('DB_') || k.startsWith('DX_')), 'every step-2 word approved (only later bulk / board / dashboard / exact-demo words wait)');
});
