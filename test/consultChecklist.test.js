'use strict';

// The checklist line on the consultation record + the name "AI briefing" (Round 3 step 4, 2026-12-06) — ONE switch,
// CONSULT_CHECKLIST (off | on, unset or anything else = off, read on every call).
//   - the facts the server sends (consultantPortalService.consultChecklist): each chip state, the list's own Ready
//     word, "Consultation over" by the list's own rule, nothing private;
//   - the line's HTML and the page step that fills it (routes/consultChecklistLine.js): the exact words, anything
//     missing = no line, a slip never touches the rest of the record, an old answer leaves the old page;
//   - switched off: the two pages and the record's answer are exactly what they were;
//   - the emitted page scripts parse (the inline-script rule).
// Made-up people only. Nothing here reaches Monday, OneDrive or mail: the lead read is stubbed and the no-network
// guard backs it.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const features    = require('../config/features');
const leadService = require('../src/services/leadService');
const portal      = require('../src/services/consultantPortalService');
const { consultReady, WORDS } = require('../src/utils/consultReady');
const { consultListSpec } = require('../src/routes/listSpecs');
const line = require('../src/routes/consultChecklistLine');
const C    = require('../src/routes/adminConsultation');
const L    = require('../src/routes/adminLeads');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
async function withSwitch(value, fn) {
  const before = process.env.CONSULT_CHECKLIST;
  if (value === undefined) delete process.env.CONSULT_CHECKLIST; else process.env.CONSULT_CHECKLIST = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env.CONSULT_CHECKLIST; else process.env.CONSULT_CHECKLIST = before; }
}
delete process.env.CONSULT_CHECKLIST;

const NOW = new Date('2026-12-06T17:00:00Z');   // Toronto: 2026-12-06, midday
const TODAY = '2026-12-06', LATER = '2026-12-09 10:00', EARLIER = '2026-12-01 10:00';
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fee = (over = {}) => JSON.stringify({ kind: 'cash', amountCents: 20000, on: '2026-12-01', by: 'Staff One', verified: true, ...over });
const directCols = (kind) => ({ directConsult: kind, consultOption: JSON.stringify({ durationMin: 30, feeCents: 20000, directConsult: { kind, inSquare: true, by: 'Staff Two' } }) });
const booked = (over = {}) => ({ id: '501', fullName: 'Test Person', bookingStatus: 'Booked', bookedSlot: LATER, ...over });
const facts = (lead) => portal.consultChecklist(lead, { now: NOW });
const html = (k) => line.consultChecklistHtml(k, esc);
const text = (h) => h.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');

/* ── the switch ── */

test('the switch: CONSULT_CHECKLIST unset = off; only "on" turns it on; read on every call', async () => {
  await withSwitch(undefined, () => { assert.equal(features.consultChecklistMode(), 'off'); assert.equal(features.consultChecklistOn(), false); });
  for (const v of ['', ' ', '0', '1', 'true', 'yes', 'off', 'report', 'onn', 'on,off']) await withSwitch(v, () => assert.equal(features.consultChecklistMode(), 'off', JSON.stringify(v)));
  for (const v of ['on', ' ON ', 'On']) await withSwitch(v, () => assert.equal(features.consultChecklistMode(), 'on', JSON.stringify(v)));
});

/* ── the facts ── */

test('Ready: the same function and the same lead give the same word as the list — all six words', () => {
  const leads = {
    ready:     booked({ consultAgreementSent: '2026-12-01', consultAgreementSigned: '2026-12-02', preConsultSubmitted: 'Yes' }),
    form:      booked({ consultAgreementSent: '2026-12-01', consultAgreementSigned: '2026-12-02' }),
    agreement: booked({ consultAgreementSent: '2026-12-01', preConsultSubmitted: 'Yes' }),
    both:      booked({ consultAgreementSent: '2026-12-01' }),
    notsent:   booked({}),
    notasked:  booked({ consultPayment: fee({ package: 'skip' }) }),
  };
  assert.deepEqual(Object.keys(leads), WORDS, 'every word the list knows');
  const WORDS_SHOWN = { ready: 'Ready', agreement: 'Agreement not signed', form: 'Form not in', both: 'Agreement and form missing', notsent: 'Not sent', notasked: 'Not asked' };
  for (const [word, lead] of Object.entries(leads)) {
    const k = facts(lead);
    assert.equal(consultReady(lead), word, 'the list\'s function: ' + word);
    assert.equal(k.ready, word, 'the record carries the list\'s word: ' + word);
    assert.equal(k.over, false, 'still to happen: ' + word);
    assert.equal(text(html(k)).split('|')[1], WORDS_SHOWN[word], 'the pill\'s words: ' + word);
  }
});

test('Ready: once the consultation day has passed it reads "Consultation over", as the list does', () => {
  const spec = consultListSpec({ today: () => TODAY });
  const cases = [
    ['day passed, no outcome (the list: Needs outcome)', booked({ bookedSlot: EARLIER, consultAgreementSigned: '2026-11-30', preConsultSubmitted: 'Yes' }), true],
    ['day passed, outcome Follow-Up (the list: Completed)', booked({ bookedSlot: EARLIER, outcome: 'Follow-Up' }), true],
    ['outcome Retain before the day (the list: Completed at once)', booked({ outcome: 'Retain' }), true],
    ['today, no outcome', booked({ bookedSlot: TODAY + ' 15:00' }), false],
    ['a later day', booked({}), false],
    ['booked by hand with no time (the list: No date)', booked({ bookedSlot: '' }), false],
  ];
  for (const [what, lead, over] of cases) {
    const k = facts(lead);
    // the list's own answer for the same lead: its row's Ready filter value
    const done = !!portal.completedConsultation(lead, TODAY);
    const listSays = spec.facets.ready.get({ bookedSlot: lead.bookedSlot, outcome: lead.outcome || '', ready: consultReady(lead), done });
    assert.equal(listSays === 'over', over, 'the list: ' + what);
    assert.equal(k.over, over, 'the record: ' + what);
    assert.equal(text(html(k)).split('|')[1] === 'Consultation over', over, 'the pill: ' + what);
    assert.equal(spec.facets.ready.text('over'), 'Consultation over', 'the list\'s own words');
  }
});

test('Agreement chip: Signed + date / Sent, not signed / No agreement on record / Not asked', () => {
  const cases = [
    [booked({ consultAgreementSent: '2026-12-01', consultAgreementSigned: '2026-12-02' }), { state: 'signed', date: '2026-12-02' }, 'Signed 2026-12-02', 'green'],
    [booked({ consultAgreementSigned: '2026-12-02' }), { state: 'signed', date: '2026-12-02' }, 'Signed 2026-12-02', 'green'],
    [booked({ consultAgreementSent: '2026-12-01' }), { state: 'sent' }, 'Sent, not signed', 'blue'],
    [booked({}), { state: 'none' }, 'No agreement on record', 'grey'],
    [booked({ consultPayment: fee({ package: 'skip' }) }), { state: 'notasked' }, 'Not asked', 'grey'],
    [booked({ ...directCols('New') }), { state: 'notasked' }, 'Not asked', 'grey'],
  ];
  for (const [lead, want, words, tone] of cases) {
    const k = facts(lead);
    assert.deepEqual(k.agreement, want);
    assert.ok(html(k).includes('<span class="chip ' + tone + '"><span class="pk">Agreement</span> ' + words + '</span>'), words + ' — ' + html(k));
  }
});

test('Payment chip: Paid + method / Waived / No payment recorded — grey, never red, on a direct consultation', () => {
  const paid = (lead, method, words) => {
    const k = facts(lead);
    assert.deepEqual(k.payment, { state: 'paid', method });
    assert.ok(html(k).includes('<span class="chip green"><span class="pk">Payment</span> ' + words + '</span>'), words + ' — ' + html(k));
  };
  paid(booked({ squareConsultTxnId: 'made-up-1', consultOption: JSON.stringify({ feeCents: 20000, paidCents: 22600 }) }), 'app', 'Paid · Online (app)');
  paid(booked({ consultPayment: fee() }), 'cash', 'Paid · Cash');
  paid(booked({ consultPayment: fee({ kind: 'e-transfer' }) }), 'e-transfer', 'Paid · E-transfer');
  paid(booked({ consultPayment: fee({ kind: 'square' }) }), 'square', 'Paid · Square');
  paid(booked({ consultPayment: fee({ kind: 'invoice' }) }), 'invoice', 'Paid · Invoice');
  paid(booked({ consultPayment: fee({ kind: 'other' }) }), 'other', 'Paid · Other');

  const waived = facts(booked({ consultPayment: JSON.stringify({ kind: 'waived', on: '2026-12-01', by: 'Staff One', note: 'a made-up reason' }) }));
  assert.deepEqual(waived.payment, { state: 'waived' });
  assert.ok(html(waived).includes('<span class="chip grey"><span class="pk">Payment</span> Waived</span>'));

  // nothing recorded: red where the list's "Not paid" is red (it has a date and is not completed) …
  const none = facts(booked({}));
  assert.deepEqual(none.payment, { state: 'none', alert: true });
  assert.ok(html(none).includes('<span class="chip red"><span class="pk">Payment</span> No payment recorded</span>'));
  const needs = facts(booked({ bookedSlot: EARLIER }));
  assert.deepEqual(needs.payment, { state: 'none', alert: true }, 'past and waiting for an outcome: still red, as on the list');
  // … grey once completed, and with no date
  for (const lead of [booked({ bookedSlot: EARLIER, outcome: 'Newsletter' }), booked({ bookedSlot: '' })]) {
    const k = facts(lead);
    assert.deepEqual(k.payment, { state: 'none', alert: false });
    assert.ok(html(k).includes('<span class="chip grey"><span class="pk">Payment</span> No payment recorded</span>'));
  }
  // … and NEVER red on a direct consultation, whatever its date
  for (const kind of ['New', 'Follow-up', 'Existing client']) for (const slot of [LATER, EARLIER, TODAY + ' 09:00']) {
    const k = facts(booked({ bookedSlot: slot, ...directCols(kind) }));
    assert.deepEqual(k.payment, { state: 'none', alert: false }, kind + ' ' + slot);
    assert.ok(!html(k).includes('chip red"><span class="pk">Payment'), kind + ' ' + slot);
  }
});

test('the facts: no consultation = nothing to show; nothing private ever leaves', () => {
  for (const lead of [null, undefined, {}, { id: '9', bookingStatus: 'New' }, { bookingStatus: 'Slot Held', bookedSlot: LATER }, { bookingStatus: 'Abandoned', bookedSlot: EARLIER }]) {
    assert.deepEqual(facts(lead), {}, JSON.stringify(lead));
    assert.equal(portal.completedConsultation(lead || {}, TODAY), null, 'the list has no consultation for it either');
    assert.equal(html(facts(lead)), '', 'no line');
  }
  assert.ok(Object.keys(facts({ consultationHeld: '2026-11-30' })).length, 'a held consultation counts');
  const secret = booked({ leadToken: 'TOKEN-made-up', caseAccessToken: 'CASE-TOKEN-made-up', onedriveFolderId: 'FOLDER-made-up', clientAccountId: 'ACCOUNT-made-up',
    email: 'person@example.test', phone: '555-0100', squareConsultTxnId: 'TXN-made-up', consultPayment: fee({ reference: 'REF-made-up', note: 'NOTE-made-up' }) });
  const k = facts(secret), out = JSON.stringify(k) + html(k);
  assert.deepEqual(Object.keys(k), ['ready', 'over', 'agreement', 'payment'], 'four facts and nothing else');
  for (const bad of ['made-up', 'example.test', '555-0100', 'Staff One', 'Test Person', '501']) assert.ok(!out.includes(bad), bad);
});

test('the facts: a lead that was never booked (only a typed time) is on the Leads list — no line, no red chip', () => {
  for (const st of ['Not Yet', '', 'New']) for (const slot of [EARLIER, LATER]) {
    const lead = { id: '503', fullName: 'Third Person', bookingStatus: st, bookedSlot: slot };
    assert.equal(portal.classifyLead(lead), 'lead', 'the Leads list holds it');
    assert.deepEqual(facts(lead), {}, JSON.stringify([st, slot]));
    assert.equal(html(facts(lead)), '');
  }
  // … but one whose consultation was held, or whose retainer has gone out, still has its line
  assert.ok(html(facts({ bookingStatus: 'Not Yet', bookedSlot: EARLIER, consultationHeld: '2026-12-01' })));
  assert.ok(html(facts({ bookingStatus: 'Not Yet', bookedSlot: EARLIER, retainerSent: '2026-12-02' })));
});

test('the facts: "day passed" is the Toronto day — an evening consultation is not over at 7 pm Toronto time just because the UTC day has turned', () => {
  const evening = new Date('2026-12-07T02:00:00Z');   // Toronto: still 6 December, 9 pm
  const k = portal.consultChecklist(booked({ bookedSlot: TODAY + ' 20:00' }), { now: evening });
  assert.equal(k.over, false);
  assert.deepEqual(k.payment, { state: 'none', alert: true });
  assert.ok(text(html(k)).split('|')[1] === 'Not sent');
  // the next Toronto day it is over
  assert.equal(portal.consultChecklist(booked({ bookedSlot: TODAY + ' 20:00' }), { now: new Date('2026-12-07T17:00:00Z') }).over, true);
});

/* ── the line's HTML ── */

test('the line: three chips and the footnote, in the spec\'s words; text is escaped', () => {
  const h = html({ ready: 'ready', over: false, agreement: { state: 'signed', date: '2026-12-02' }, payment: { state: 'paid', method: 'cash' } });
  assert.equal(text(h), '|Ready|Agreement| Signed 2026-12-02|Payment| Paid · Cash|Shows what is recorded in the app now, not the state at meeting time.|');
  assert.equal((h.match(/class="chip /g) || []).length, 3);
  // a date that is not a day is left out, never printed raw
  const odd = html({ ready: 'form', agreement: { state: 'signed', date: '<b>x</b>' }, payment: { state: 'waived' } });
  assert.ok(odd.includes('</span> Signed</span>') && !odd.includes('<b>'));
  // an unknown method: "Paid" alone
  assert.ok(html({ ready: 'ready', agreement: { state: 'sent' }, payment: { state: 'paid', method: '<i>?</i>' } }).includes('</span> Paid</span>'));
  // every text on a chip goes through the page's escaper: a marking escaper shows on each one
  const mark = (v) => '[' + v + ']';
  assert.equal(line.consultChecklistHtml({ ready: 'ready', over: false, agreement: { state: 'signed', date: '2026-12-02' }, payment: { state: 'paid', method: 'cash' } }, mark),
    '<span class="chip green" title="[Ready = the consultation agreement is signed and the pre-consultation form is in.]">[Ready]</span>' +
    '<span class="chip green"><span class="pk">[Agreement]</span> [Signed 2026-12-02]</span>' +
    '<span class="chip green"><span class="pk">[Payment]</span> [Paid · Cash]</span>' +
    '<span class="ckl-note">Shows what is recorded in the app now, not the state at meeting time.</span>');
  // "Consultation over" does not carry the hover text that explains "Ready"
  const over = html({ ready: 'ready', over: true, agreement: { state: 'sent' }, payment: { state: 'waived' } });
  assert.ok(over.startsWith('<span class="chip grey">Consultation over</span>') && !over.includes('title='), over);
});

test('the line: every field may be absent — anything missing or not understood hides the whole line, never a throw', () => {
  const good = { ready: 'ready', over: false, agreement: { state: 'sent' }, payment: { state: 'none' } };
  assert.ok(html(good));
  const bads = [null, undefined, '', 0, 'x', [], {}, { ...good, ready: undefined }, { ...good, ready: 'toString' }, { ...good, ready: 'READY' }, { ...good, ready: 7 },
    { ...good, agreement: undefined }, { ...good, agreement: null }, { ...good, agreement: 'signed' }, { ...good, agreement: {} }, { ...good, agreement: { state: 'constructor' } },
    { ...good, payment: undefined }, { ...good, payment: null }, { ...good, payment: {} }, { ...good, payment: { state: 'hasOwnProperty' } }, { ...good, payment: { state: 'refunded' } }];
  for (const k of bads) assert.equal(html(k), '', JSON.stringify(k));
  assert.equal(line.consultChecklistHtml(good, null), '', 'no escaper');
  assert.equal(line.consultChecklistHtml(good, () => { throw new Error('boom'); }), '', 'a throwing escaper');
  const trap = new Proxy({}, { get() { throw new Error('boom'); } });
  assert.equal(html(trap), '', 'a payload that throws when read');
  // "over" is true only when it is exactly true
  assert.ok(html({ ...good, over: 'yes' }).includes('>Ready<'));
});

/* ── the page step ── */

function fakeDoc(ids) {
  const els = {};
  for (const [id, v] of Object.entries(ids)) els[id] = { innerHTML: v, textContent: v, hidden: true };
  return { els, getElementById: (id) => els[id] || null };
}
const OLD_AI = '<div class="subhead">Talking points</div><div>made-up points</div>';
const OLD_EMPTY = '<div class="notyet">No AI notes on this lead.</div>';
const K = { ready: 'ready', over: false, agreement: { state: 'signed', date: '2026-12-02' }, payment: { state: 'waived' } };

test('the page step: fills the line, and calls the card "AI briefing" with its grey line or its empty words', () => {
  const doc = fakeDoc({ 'c-ckl': '', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_AI });
  line.consultChecklistFill({ checklist: K, aiTalkingPoints: 'made-up points' }, doc, esc);
  assert.equal(doc.els['c-ckl'].hidden, false);
  assert.equal(doc.els['c-ckl'].innerHTML, html(K));
  assert.equal(doc.els['c-ai-t'].textContent, 'AI briefing');
  assert.equal(doc.els['c-ai'].innerHTML, '<div class="ckl-ai-note">Written by AI when the client filled the website form. Not checked by staff.</div>' + OLD_AI);
  // a second load (after an action) does not add the grey line twice
  line.consultChecklistFill({ checklist: K, aiTalkingPoints: 'made-up points' }, doc, esc);
  assert.equal(doc.els['c-ai'].innerHTML.split('ckl-ai-note').length, 2);

  const empty = fakeDoc({ 'c-ckl': '', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_EMPTY });
  line.consultChecklistFill({ checklist: K }, empty, esc);
  assert.equal(empty.els['c-ai'].innerHTML, '<div class="notyet">No AI briefing: this client did not come through the website form.</div>');

  // only priority reasons (they come from fixed rules, not from AI): the card keeps what it shows and does NOT say "Written by AI"
  const OLD_PR = '<div class="subhead">Priority reasons</div><div>made-up reasons</div>';
  const pr = fakeDoc({ 'c-ckl': '', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_PR });
  line.consultChecklistFill({ checklist: K, priorityReasons: 'made-up reasons' }, pr, esc);
  assert.equal(pr.els['c-ai-t'].textContent, 'AI briefing');
  assert.equal(pr.els['c-ai'].innerHTML, OLD_PR);
  // compliance flags alone are AI-written: the grey line is there
  const fl = fakeDoc({ 'c-ckl': '', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_PR });
  line.consultChecklistFill({ checklist: K, aiComplianceFlags: 'made-up flags' }, fl, esc);
  assert.ok(fl.els['c-ai'].innerHTML.startsWith('<div class="ckl-ai-note">Written by AI when the client filled the website form. Not checked by staff.</div>'));

  // no consultation: no line, the card still has its new name
  const none = fakeDoc({ 'c-ckl': 'stale', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_EMPTY });
  none.els['c-ckl'].hidden = false;
  line.consultChecklistFill({ checklist: {} }, none, esc);
  assert.equal(none.els['c-ckl'].hidden, true); assert.equal(none.els['c-ckl'].innerHTML, '');
  assert.equal(none.els['c-ai-t'].textContent, 'AI briefing');
});

test('the page step: a new page with an old answer (no "checklist") leaves the old page', () => {
  for (const d of [{ aiTalkingPoints: 'made-up points' }, { checklist: null }, { checklist: 'on' }, {}, null, undefined]) {
    const doc = fakeDoc({ 'c-ckl': '', 'c-ai-t': 'AI triage notes', 'c-ai': OLD_AI });
    line.consultChecklistFill(d, doc, esc);
    assert.equal(doc.els['c-ckl'].hidden, true, JSON.stringify(d));
    assert.equal(doc.els['c-ckl'].innerHTML, '');
    assert.equal(doc.els['c-ai-t'].textContent, 'AI triage notes');
    assert.equal(doc.els['c-ai'].innerHTML, OLD_AI);
  }
});

test('the page step: never throws — a broken page or answer cannot turn the record into "Failed to load"', () => {
  const boom = () => { throw new Error('boom'); };
  assert.doesNotThrow(() => line.consultChecklistFill({ checklist: K }, { getElementById: boom }, esc));
  assert.doesNotThrow(() => line.consultChecklistFill({ checklist: K }, fakeDoc({}), esc), 'the elements are not on the page');
  assert.doesNotThrow(() => line.consultChecklistFill({ checklist: K }, fakeDoc({ 'c-ckl': '' }), boom));
  // the line failing does not stop the card's name, and the other way round
  const doc = fakeDoc({ 'c-ai-t': 'AI triage notes', 'c-ai': OLD_AI });
  Object.defineProperty(doc.els, 'c-ckl', { get: boom });
  const safe = { els: doc.els, getElementById: (id) => (id === 'c-ckl' ? boom() : doc.els[id]) };
  assert.doesNotThrow(() => line.consultChecklistFill({ checklist: K }, safe, esc));
  assert.equal(doc.els['c-ai-t'].textContent, 'AI briefing');
  const doc2 = fakeDoc({ 'c-ckl': '' });
  const safe2 = { getElementById: (id) => (id === 'c-ckl' ? doc2.els[id] : boom()) };
  assert.doesNotThrow(() => line.consultChecklistFill({ checklist: K }, safe2, esc));
  assert.equal(doc2.els['c-ckl'].hidden, false);
});

/* ── the record's answer ── */

test('the record\'s answer: "checklist" is sent only when the switch is on; off = exactly the old answer', async () => {
  const lead = booked({ consultAgreementSent: '2026-12-01', consultAgreementSigned: '2026-12-02', preConsultSubmitted: 'Yes', consultPayment: fee() });
  const restore = [stub(leadService, 'getLead', async () => ({ ...lead }))];
  try {
    const off = await withSwitch(undefined, () => portal.getConsultationDetail('501'));
    assert.ok(!('checklist' in off), 'off: no new field');
    const unknown = await withSwitch('yes', () => portal.getConsultationDetail('501'));
    assert.ok(!('checklist' in unknown), 'an unknown value is off');
    const on = await withSwitch('on', () => portal.getConsultationDetail('501'));
    assert.deepEqual(Object.keys(on), [...Object.keys(off), 'checklist'], 'on: one new field, at the end');
    assert.equal(on.checklist.ready, 'ready');
    assert.deepEqual(on.checklist.agreement, { state: 'signed', date: '2026-12-02' });
    assert.deepEqual(on.checklist.payment, { state: 'paid', method: 'cash' });
    const { checklist, ...rest } = on;
    assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify(off)), 'everything else is untouched');
  } finally { restore.forEach((r) => r()); }
});

test('the record\'s answer: a lead with no consultation still gets the flag (the card name), with no chips', async () => {
  const restore = [stub(leadService, 'getLead', async () => ({ id: '502', fullName: 'Other Person', bookingStatus: 'New' }))];
  try {
    const on = await withSwitch('on', () => portal.getConsultationDetail('502'));
    assert.deepEqual(on.checklist, {});
  } finally { restore.forEach((r) => r()); }
});

test('the record\'s answer: a slip while working out the line sends an empty one — the record still loads, whole', async () => {
  const lead = booked({ consultAgreementSent: '2026-12-01', consultPayment: fee() });
  const specs = require('../src/routes/listSpecs');
  const restore = [stub(leadService, 'getLead', async () => ({ ...lead }))];
  try {
    const good = await withSwitch('on', () => portal.getConsultationDetail('501'));
    assert.equal(good.checklist.ready, 'both');
    restore.push(stub(specs, 'consultListSpec', () => { throw new Error('boom'); }));   // only the line asks the list's rule
    assert.throws(() => portal.consultChecklist(lead, { now: NOW }), /boom/, 'the facts themselves do throw here');
    const on = await withSwitch('on', () => portal.getConsultationDetail('501'));
    assert.deepEqual(on.checklist, {});
    assert.deepEqual(Object.keys(on), Object.keys(good), 'every other key is there');
    const { checklist, ...rest } = on, { checklist: c2, ...rest2 } = good;
    assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify(rest2)), 'and unchanged');
  } finally { restore.reverse().forEach((r) => r()); }
});

/* ── the pages ── */

const scriptsOf = (h) => [...h.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('switched off: the record page and the lead page carry nothing new', async () => {
  for (const v of [undefined, 'off', 'yes', '1']) await withSwitch(v, () => {
    const rec = C.buildDetailHTML('12345'), lead = L.buildLeadDetailHTML('12345');
    for (const bad of ['c-ckl', 'c-ai-t', 'consultChecklist', 'ckl-', 'AI briefing', 'Consultation over', 'No payment recorded']) {
      assert.ok(!rec.includes(bad), 'record page: ' + bad); assert.ok(!lead.includes(bad), 'lead page: ' + bad);
    }
    assert.ok(rec.includes(' AI triage notes</div><div id="c-ai"></div>') && rec.includes('No AI notes on this lead.'));
    assert.ok(lead.includes(' AI triage notes</div><div id="c-ai"></div>') && lead.includes('No AI triage notes yet.'));
    assert.ok(rec.includes('.then(function(d){ render(d); document.getElementById(\'loading\')'), 'load() is the old load()');
  });
  // off → on → off: the switch is read on every page build, and off gives the same bytes again
  // the off record page is the on page with its five additions taken out — so nothing else differs, wherever it is
  const on = await withSwitch('on', () => C.buildDetailHTML('12345')), off0 = await withSwitch(undefined, () => C.buildDetailHTML('12345'));
  const cut = (x, piece) => { assert.equal(x.split(piece).length, 2, 'once: ' + piece.slice(0, 40)); return x.replace(piece, () => ''); };
  let back = cut(on, line.CONSULT_CHECKLIST_CSS);
  back = cut(back, '\n    ' + line.CONSULT_CHECKLIST_HTML);
  back = cut(back, line.CONSULT_CHECKLIST_JS + '\n');
  back = cut(back, ' consultChecklistFill(d,document,escHtml);');
  back = back.replace('<span id="c-ai-t">AI triage notes</span>', () => 'AI triage notes');
  assert.equal(back, off0);
  const a = await withSwitch(undefined, () => C.buildDetailHTML('12345') + L.buildLeadDetailHTML('12345'));
  await withSwitch('on', () => C.buildDetailHTML('12345'));
  const b = await withSwitch('off', () => C.buildDetailHTML('12345') + L.buildLeadDetailHTML('12345'));
  assert.equal(a, b);
});

test('switched on: the record page — the line sits under the header, outside .ctx and .actions; filled after render(), not inside it', async () => {
  const [off, on] = [await withSwitch(undefined, () => C.buildDetailHTML('12345')), await withSwitch('on', () => C.buildDetailHTML('12345'))];
  // the markup: right after the header block closes, before the banners — so not inside .ctx
  assert.ok(on.includes('      </div>\n    </div>\n    <div class="ckl" id="c-ckl" hidden></div>\n    <div id="bl-banner"></div>'), 'placed between the header and the banners');
  const at = on.indexOf('id="c-ckl"'), ctx = on.indexOf('<div class="ctx">'), actions = on.indexOf('<div class="card actions">');
  assert.ok(ctx !== -1 && ctx < at && at < actions, 'after the header starts, before the actions card starts');
  assert.equal((on.match(/id="c-ckl"/g) || []).length, 1);
  // the script: one call, right after render(d) in load(), and render() itself is the old render()
  const s = scriptsOf(on).join('\n'), s0 = scriptsOf(off).join('\n');
  assert.ok(s.includes('.then(function(d){ render(d); consultChecklistFill(d,document,escHtml); document.getElementById(\'loading\')'));
  assert.equal(s.split('consultChecklistFill(').length - 1, 2, 'its definition and one call');
  const body = (x) => x.slice(x.indexOf('function render(d){'), x.indexOf('\nfunction load(){') + 1);   // the page's own load(), at the line start
  assert.ok(body(s).startsWith(body(s0)), 'render() is untouched');
  assert.equal(body(s).slice(body(s0).length), line.CONSULT_CHECKLIST_JS + '\n', 'the two new functions sit between render() and load()');
  assert.ok(!body(s0).includes('consultChecklist'));
  // the line's look is on the page: its layout, and the two notes in a grey dark enough to read (not the faint --light)
  const css = (x) => [...x.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  assert.ok(css(on).includes('.ckl {') && css(on).includes('.ckl[hidden]') && css(on).includes('.ckl-note, .ckl-ai-note { font-size:12px; color:var(--st-grey-fg); }'));
  assert.ok(!css(off).includes('.ckl'));
  assert.ok(css(on).includes('--st-grey-fg:'), 'the colour is defined on this page');
  // the card's name: its own element, so the page step can rename it; the old words stay until an answer says so
  assert.ok(on.includes('<span id="c-ai-t">AI triage notes</span></div><div id="c-ai"></div>'));
  // the page's other pieces are as they were
  assert.ok(on.includes('<span class="pk">Pre-consult</span>') && on.includes('Type in Otter'), 'the Pre-consult pill and the Otter box stay');
  assert.equal(on.split('<span class="pk">Pre-consult</span>').length, 2, 'and are not repeated');
  // nothing private is named by the new code
  for (const bad of ['leadToken', 'accessToken', 'FolderId', 'clientAccountId']) assert.ok(!line.CONSULT_CHECKLIST_JS.includes(bad), bad);
});

const NOTE = '<div class="ckl-ai-note">Written by AI when the client filled the website form. Not checked by staff.</div>';

test('switched on: the lead page — the card\'s name, and the record\'s grey line (one copy of the sentence); off = on minus its additions', async () => {
  const [off, on] = [await withSwitch(undefined, () => L.buildLeadDetailHTML('12345')), await withSwitch('on', () => L.buildLeadDetailHTML('12345'))];
  assert.ok(on.includes(' AI briefing</div><div id="c-ai"></div>') && on.includes('No AI briefing yet.'));
  assert.ok(!on.includes('triage'));
  // the sentence is the record's own: read out of the record's page step, not written a second time
  assert.equal(line.CONSULT_AI_NOTE_HTML, NOTE);
  assert.equal(line.consultChecklistFill.toString().split(NOTE).length, 2, 'the record\'s step holds it once');
  const fs = require('node:fs'), path = require('node:path');
  for (const f of ['consultChecklistLine.js', 'adminLeads.js', 'adminConsultation.js']) {
    const n = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', f), 'utf8').split('Not checked by staff').length - 1;
    assert.equal(n, f === 'consultChecklistLine.js' ? 1 : 0, f + ': the sentence is typed once, in consultChecklistLine.js');
  }
  // the off page is the on page with its three additions taken out and the two old names put back — nothing else differs
  const cut = (x, piece) => { assert.equal(x.split(piece).length, 2, 'once: ' + piece.slice(0, 40)); return x.replace(piece, () => ''); };
  let back = cut(on, line.CONSULT_AI_NOTE_CSS);
  back = cut(back, line.CONSULT_LEAD_AI_NOTE_JS + '\n');
  back = cut(back, '\n  /* the grey line: only above AI-written text; a slip here leaves the card as it is */\n  try{ if(ai) ai=consultLeadAiNote(d)+ai; }catch(e){}');
  back = back.replace(' AI briefing</div>', () => ' AI triage notes</div>').replace('No AI briefing yet.', () => 'No AI triage notes yet.');
  assert.equal(back, off);
  for (const bad of ['ckl-ai-note', 'consultLeadAiNote', 'CONSULT_AI_NOTE', 'Written by AI']) assert.ok(!off.includes(bad), 'off: ' + bad);
  // the look: the note's rule only (the lead page has no checklist line), in a grey this page defines — #334155 on the white card
  const css = (x) => [...x.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  assert.ok(css(on).includes('.ckl-note, .ckl-ai-note { font-size:12px; color:var(--st-grey-fg); }') && css(on).includes('.ckl-ai-note { margin-bottom:8px; }'));
  assert.ok(!css(on).includes('.ckl {') && !on.includes('id="c-ckl"') && !on.includes('consultChecklistFill'), 'no checklist line on the lead page');
  assert.ok(line.CONSULT_CHECKLIST_CSS.endsWith(line.CONSULT_AI_NOTE_CSS), 'the same rule the record page carries');
  const lum = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const tok = (name) => (new RegExp('--' + name + ':\\s*(#[0-9a-fA-F]{6})').exec(css(on)) || [])[1];
  assert.ok(tok('st-grey-fg') && tok('card'), 'both colours are defined on the lead page');
  assert.ok(/\.card \{ background:var\(--card\);/.test(css(on)), 'the card\'s background is --card');
  const ratio = (lum(tok('card')) + 0.05) / (lum(tok('st-grey-fg')) + 0.05);
  assert.ok(ratio >= 4.5, 'contrast ' + ratio.toFixed(2));
});

/* The lead page's own lines that fill the AI card, run as the browser would: cut out of the page's script, with the page's helper. */
function leadAiCard(pageHtml, d) {
  const s = scriptsOf(pageHtml).join('\n');
  const from = s.indexOf("  var ai='';"), endMark = "document.getElementById('c-ai').innerHTML=", to = s.indexOf('\n', s.indexOf(endMark, from));
  assert.ok(from !== -1 && to > from);
  const helper = s.includes('function consultLeadAiNote(') ? s.slice(s.indexOf('var CONSULT_AI_NOTE='), s.indexOf('function render(d){')) : '';
  const box = { d, escHtml: esc, document: fakeDoc({ 'c-ai': 'stale' }) };
  vm.runInNewContext(helper + '\n' + s.slice(from, to), box);
  return box.document.els['c-ai'].innerHTML;
}

test('the lead page\'s card: the grey line only above AI-written text, in the exact words; the text stays escaped', async () => {
  const [off, on] = [await withSwitch(undefined, () => L.buildLeadDetailHTML('12345')), await withSwitch('on', () => L.buildLeadDetailHTML('12345'))];
  const TP = '<div class="subhead">Talking points</div><div class="longtext" style="margin-bottom:10px">made-up points</div>';
  const PR = '<div class="subhead">Priority reasons</div><div class="longtext" style="margin-bottom:10px">made-up reasons</div>';
  const CF = '<div class="subhead">Compliance flags</div><div class="longtext">made-up flags</div>';
  // on: talking points, or compliance flags, or both — the line comes first, once
  assert.equal(leadAiCard(on, { aiTalkingPoints: 'made-up points' }), NOTE + TP);
  assert.equal(leadAiCard(on, { aiComplianceFlags: 'made-up flags' }), NOTE + CF);
  assert.equal(leadAiCard(on, { aiTalkingPoints: 'made-up points', priorityReasons: 'made-up reasons', aiComplianceFlags: 'made-up flags' }), NOTE + TP + PR + CF);
  // on: only rule-made priority reasons, or nothing at all — no line; the empty sentence is the lead page's own
  assert.equal(leadAiCard(on, { priorityReasons: 'made-up reasons' }), PR);
  assert.equal(leadAiCard(on, {}), '<div class="notyet">No AI briefing yet.</div>');
  assert.equal(leadAiCard(on, { aiTalkingPoints: '', aiComplianceFlags: null }), '<div class="notyet">No AI briefing yet.</div>');
  // escaped: AI text cannot bring markup in, and cannot fake or hide the line
  const hostile = leadAiCard(on, { aiTalkingPoints: '<img src=x onerror=alert(1)> "q" & <div class="ckl-ai-note">' });
  assert.equal(hostile, NOTE + '<div class="subhead">Talking points</div><div class="longtext" style="margin-bottom:10px">&lt;img src=x onerror=alert(1)&gt; &quot;q&quot; &amp; &lt;div class=&quot;ckl-ai-note&quot;&gt;</div>');
  assert.equal(hostile.split('<div class="ckl-ai-note">').length, 2);
  // off: the old card, whatever the lead holds
  assert.equal(leadAiCard(off, { aiTalkingPoints: 'made-up points', aiComplianceFlags: 'made-up flags' }), TP + CF);
  assert.equal(leadAiCard(off, {}), '<div class="notyet">No AI triage notes yet.</div>');
  // guarded: the helper never throws, and the card is still filled if the helper is missing or broken
  for (const bad of [undefined, null, 0, 'x', [], { get aiTalkingPoints() { throw new Error('boom'); } }]) assert.equal(line.consultLeadAiNote(bad), '');
  assert.equal(line.consultLeadAiNote({ aiTalkingPoints: 'x' }), '', 'no sentence on the page (the page\'s var is missing) = no line');
  const box = {}; vm.runInNewContext(line.CONSULT_LEAD_AI_NOTE_JS + '\nthis.f=consultLeadAiNote;', box);
  assert.equal(box.f({ aiComplianceFlags: 'x' }), NOTE); assert.equal(box.f({ priorityReasons: 'x' }), '');
  // a cell holding only spaces or a line break shows nothing, so it gets no line; real text beside it still does
  for (const blank of [' ', '\n', ' \r\n\t ']) {
    assert.equal(box.f({ aiTalkingPoints: blank }), ''); assert.equal(box.f({ aiComplianceFlags: blank, aiTalkingPoints: blank }), '');
    assert.equal(box.f({ aiTalkingPoints: blank, aiComplianceFlags: 'x' }), NOTE);
    assert.ok(!leadAiCard(on, { aiTalkingPoints: blank }).includes('ckl-ai-note'), 'the page: no line above an empty-looking cell');
  }
  assert.equal(box.f({ aiTalkingPoints: 0, aiComplianceFlags: null }), '', 'what the card does not show gets no line');
  const s = scriptsOf(on).join('\n'), from = s.indexOf("  var ai='';"), to = s.indexOf('\n', s.indexOf("document.getElementById('c-ai').innerHTML=", from));
  const noHelper = { d: { aiTalkingPoints: 'made-up points' }, escHtml: esc, document: fakeDoc({ 'c-ai': '' }) };
  vm.runInNewContext(s.slice(from, to), noHelper);
  assert.equal(noHelper.document.els['c-ai'].innerHTML, TP, 'helper missing: the card shows its text, without the line');
  // plain browser JavaScript that cannot end the page's script block
  assert.ok(!line.CONSULT_LEAD_AI_NOTE_JS.includes('</script') && !line.CONSULT_LEAD_AI_NOTE_JS.includes('`') && !/\b(const|let)\b|=>/.test(line.CONSULT_LEAD_AI_NOTE_JS));
});

test('inline scripts: both pages parse with the switch on and off; the injected code keeps to plain browser JavaScript', async () => {
  for (const v of [undefined, 'on']) await withSwitch(v, () => {
    for (const [name, h] of [['consultation record', C.buildDetailHTML('12345')], ['lead page', L.buildLeadDetailHTML('12345')], ['record, hostile id', C.buildDetailHTML('</script><img src=x onerror=alert(1)>')]]) {
      const list = scriptsOf(h);
      assert.ok(list.length >= 1, name);
      for (const src of list) assert.doesNotThrow(() => new vm.Script(src), name + ' (' + String(v) + ')');
    }
  });
  assert.ok(!line.CONSULT_CHECKLIST_JS.includes('</script'), 'cannot end the page\'s script block');
  assert.ok(!line.CONSULT_CHECKLIST_JS.includes('`') && !/\b(const|let)\b|=>/.test(line.CONSULT_CHECKLIST_JS), 'var and function only, like the page around it');
  // the injected text is the tested functions themselves
  const box = {}; vm.runInNewContext(line.CONSULT_CHECKLIST_JS + '\nthis.h=consultChecklistHtml; this.f=consultChecklistFill;', box);
  assert.equal(box.h(K, esc), html(K));
});
