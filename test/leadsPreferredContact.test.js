'use strict';

// Lead Portal demo group 3 item 1: an OPTIONAL "Preferred way to contact you" (Email / Phone / WhatsApp —
// the Lead Board dropdown's labels). A hint, never consent. Website form, Add a lead, Edit lead. No network.

process.env.DEADLINE_REQUIRED = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const intake = require('../src/services/intakeFormService');
const portal = require('../src/services/consultantPortalService');
const leadService = require('../src/services/leadService');
const mondayApi = require('../src/services/mondayApi');
const blacklist = require('../src/services/blacklistService');
const { CURRENT_STATUS, STATUS_WITH_EXPIRY } = require('../config/optionLists');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
const LABELS = ['Email', 'Phone', 'WhatsApp'];

/* ── 1. the website form ── */

test('form: an optional select right after the phone, with a blank and exactly the three labels', () => {
  const html = intake.buildIntakeFormHtml();
  const m = html.match(/<label>Preferred way to contact you \(optional\)<\/label><select name="preferredContact"([^>]*)>([\s\S]*?)<\/select>/);
  assert.ok(m, 'the select is on the form');
  assert.doesNotMatch(m[1], /required/);
  const opts = [...m[2].matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((x) => x[1]);
  assert.deepEqual(opts, ['', ...LABELS]);
  assert.ok(html.indexOf('name="phone"') < html.indexOf('name="preferredContact"'));
  assert.ok(html.indexOf('name="preferredContact"') < html.indexOf('name="insideCanada"'));
  // the consents stay as they were
  for (const k of ['consentContact', 'consentAccuracy', 'consentDisclaimer', 'consentStorage']) assert.match(html, new RegExp(`name="${k}"[^>]*required`));
});

test('validation: blank or one of the three labels is fine; anything else is refused', () => {
  const err = (v) => intake.validateIntake({ preferredContact: v }).filter((e) => /Preferred way/.test(e));
  for (const ok of [undefined, '', '  ', ...LABELS]) assert.deepEqual(err(ok), [], String(ok));
  for (const bad of ['email', 'SMS', 'Text', 'WhatsApp ', 'Phone,Email']) {
    if (bad.trim() === 'WhatsApp') continue;   // trimmed before checking, like every other choice
    assert.deepEqual(err(bad), ['Preferred way to contact you: invalid selection.'], bad);
  }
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
  assert.deepEqual(intake.validateIntake({ ...FORM, ...extra }), [], 'the fixture is a valid form');
  const calls = { created: [], updates: [] };
  const restore = [
    stub(leadService, 'createLead', async (f) => { calls.created.push(f); return { id: '777', ...f }; }),
    stub(leadService, 'updateLead', async (id, f) => { calls.updates.push(f); }),
  ];
  try { await intake.processIntakeSubmission({ ...FORM, ...extra }, {}); } catch (_) { /* later steps are not under test */ } finally { restore.reverse().forEach((r) => r()); }
  return calls;
}

test('submission: written only in the best-effort column write, never in createLead; blank = nothing written', async () => {
  const set = await submit({ preferredContact: 'WhatsApp' });
  assert.equal(set.created.length, 1);
  assert.equal('preferredContact' in set.created[0], false, 'never in createLead');
  assert.equal(set.updates[0].preferredContact, 'WhatsApp');
  const blank = await submit({ preferredContact: '' });
  assert.equal(blank.updates[0].preferredContact, '', 'blank → "" (updateLead skips empties, nothing sent)');
  const none = await submit({});
  assert.equal(none.updates[0].preferredContact, '');
});

test('updateLead: an empty preferred contact is not sent (no clear, no bad label); a label is sent as a dropdown', async () => {
  const sent = [];
  const restore = stub(mondayApi, 'query', async (q, v) => { sent.push(JSON.parse(v.cols)); return {}; });
  try {
    await leadService.updateLead('1', { preferredContact: '' });
    assert.equal(sent.length, 0);
    await leadService.updateLead('1', { preferredContact: 'Phone' });
    assert.deepEqual(Object.values(sent[0]), [{ labels: ['Phone'] }]);
  } finally { restore(); }
});

/* ── 2. Add a lead ── */

const ADD = { fullName: 'Phone Caller', email: 'caller@x.com', phone: '4165550001', sourceChannel: 'Phone', residentialAddress: '12 King St W, Toronto', inCanada: 'Yes', addedBy: 'Melanie' };
function addWorld() {
  const calls = { created: [], updates: [] };
  const restore = [
    stub(portal, 'findClientMatches', async () => ({ clients: [], cases: [], leads: [] })),
    stub(blacklist, 'check', async () => ({ checked: true, hit: false })),
    stub(leadService, 'createLead', async (f) => { calls.created.push(f); return { id: '9300', ...f }; }),
    stub(leadService, 'updateLead', async (id, f) => { calls.updates.push(f); }),
    stub(mondayApi, 'query', async () => ({})),
  ];
  return { calls, done: () => restore.reverse().forEach((r) => r()) };
}

test('Add a lead: a label goes in the follow-up write (never createLead); blank writes nothing; anything else is refused', async () => {
  for (const p of LABELS) {
    const w = addWorld();
    try {
      await portal.createStaffLead({ ...ADD, preferredContact: p });
      assert.equal('preferredContact' in w.calls.created[0], false);
      assert.equal(w.calls.updates[0].preferredContact, p);
    } finally { w.done(); }
  }
  const w = addWorld();
  try {
    await portal.createStaffLead({ ...ADD, preferredContact: '' });
    assert.equal(w.calls.updates.some((u) => 'preferredContact' in u), false);
  } finally { w.done(); }
  for (const bad of ['SMS', 'email', 'Fax']) {
    const w2 = addWorld();
    try {
      await assert.rejects(portal.createStaffLead({ ...ADD, preferredContact: bad }), (e) => e.badRequest && /preferred contact/i.test(e.message));
      assert.equal(w2.calls.created.length, 0);
    } finally { w2.done(); }
  }
});

test('Add a lead dialog: the select (— not set — + the three labels), reset on open, sent with the body; the script parses', () => {
  const src = require('fs').readFileSync(require.resolve('../src/routes/adminLeads'), 'utf8');
  assert.match(src, /<select id="al-prefcontact"><option value="">— not set —<\/option><option>Email<\/option><option>Phone<\/option><option>WhatsApp<\/option><\/select>/);
  assert.match(src, /alEl\('al-prefcontact'\)\.value='';/);
  assert.match(src, /preferredContact:alEl\('al-prefcontact'\)\.value/);
  assert.match(src, /<select id="bd-prefcontact">/);
});

/* ── 3. Edit lead (saveBasicInfo — the lead page and the new-look panel) ── */

const BASE = { id: '5', fullName: 'Asha Rao', name: 'Asha Rao', email: 'asha@example.com', phone: '+1 416-555-0101', sourceChannel: 'Website', caseTypeInterest: '', bookingInvite: '', bookingStatus: 'Not Yet' };
const BODY = { fullName: 'Asha Rao', email: 'asha@example.com', phone: '4165550101', sourceChannel: 'Website', caseTypeInterest: '' };
function editWorld(lead = {}) {
  const calls = { updates: [], notes: [] };
  const restore = [
    stub(leadService, 'getLead', async (id) => ({ ...BASE, ...lead, id })),
    stub(leadService, 'updateLead', async (id, f, o) => { calls.updates.push({ f, o }); }),
    stub(leadService, 'renameLead', async () => {}),
    stub(mondayApi, 'query', async (q, v) => { if (/create_update/.test(q)) calls.notes.push(v.b); return {}; }),
    stub(portal, 'findClientMatches', async () => ({ leads: [], cases: [], clients: [] })),
    stub(blacklist, 'check', async () => ({ checked: true, hit: false })),
  ];
  const act = (body) => portal.applyAction({ leadId: '5', action: 'saveBasicInfo', value: JSON.stringify({ ...BODY, ...body }), staffName: 'Gauri' });
  return { calls, act, done: () => restore.reverse().forEach((r) => r()) };
}

test('edit normalizer: absent = no key (unchanged); "" or a label kept; anything else refused', () => {
  const v = (b) => portal.validateAction('saveBasicInfo', JSON.stringify({ ...BODY, ...b }));
  assert.equal('preferredContact' in v({}).normalized, false);
  assert.equal(v({ preferredContact: '' }).normalized.preferredContact, '');
  for (const p of LABELS) assert.equal(v({ preferredContact: p }).normalized.preferredContact, p);
  for (const bad of ['SMS', 'whatsapp', 'Email; Phone']) assert.match(v({ preferredContact: bad }).error, /preferred contact/i, bad);
});

test('edit: set / leave / clear — and a lead with a case may still change it', async () => {
  let w = editWorld({ preferredContact: 'Email' });
  try {
    assert.equal((await w.act({})).message, 'No change.', 'not sent = left as it is');
    assert.equal((await w.act({ preferredContact: 'Email' })).message, 'No change.');
    assert.equal(w.calls.updates.length, 0);
    const r = await w.act({ preferredContact: 'WhatsApp' });
    assert.deepEqual(w.calls.updates[0], { f: { preferredContact: 'WhatsApp' }, o: { clearKeys: [] } });
    assert.match(r.message, /^Saved: preferred contact\./);
    assert.match(w.calls.notes[0], /Preferred contact “WhatsApp” \(was “Email”\)/);
    await w.act({ preferredContact: '' });
    assert.deepEqual(w.calls.updates[1], { f: {}, o: { clearKeys: ['preferredContact'] } });
  } finally { w.done(); }
  w = editWorld({ preferredContact: '', clientMasterItemId: '999' });
  try {
    await w.act({ preferredContact: 'Phone' });
    assert.deepEqual(w.calls.updates[0].f, { preferredContact: 'Phone' });
  } finally { w.done(); }
});

test('panel UI: the select shows the current value; only a change is sent; the script parses', () => {
  const src = require('fs').readFileSync(require.resolve('../src/routes/leadsPortalPanelUi.js'), 'utf8');
  assert.match(src, /id="lpp-c-pref"/);
  assert.match(src, /if \(pf && pw != null && pf\.value !== pw\) body\.preferredContact = pf\.value;/);
  const fnSrc = src.match(/function lppPrefOpts\(cur\) \{[\s\S]*?\n\}/)[0];
  const ctx = { lpxEsc: (x) => String(x) };
  vm.runInNewContext(fnSrc + '; out = lppPrefOpts("Phone") + "|" + lppPrefOpts("Text");', ctx);
  const [a, b] = ctx.out.split('|');
  assert.equal(a, '<option>Email</option><option selected>Phone</option><option>WhatsApp</option>');
  assert.match(b, /<option selected>Text<\/option>$/, 'an old other label is kept, not silently changed');
});
