'use strict';

// The weekly email's small print and the Leads list by category (Faran's answer A, 2026-12-10 — build spec
// leads-category-tabs-build-spec-v1, section 7.5 row 9; plan section 19 "Spec A8").
// With LEAD_QUALIFY=on the Leads page has no Expired tab: the "Invites expired" footnote then names "the Expired group
// under All on the Leads list". With the switch unset, off or panel the email — its figures, subject, text and HTML —
// is byte for byte what 1bf4213 builds, in every combination of the other switches (the two sha256 pins below were
// worked out on a clean copy of 1bf4213 with this same made-up board).
// The email is only BUILT here, as text: nothing is sent, read or written. Made-up records only; no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');

const H = require('./helpers/leadListBoard');
const gate = require('../src/services/leadPlanGate');
const R = require('../src/services/leadPlanRules');
const BR = require('../src/services/bookingRemindersService');
const RE = require('../src/services/reportEmailService');

const withEnv = H.withEnv;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

const OLD = 'the Leads list’s Expired tab';
const NEW = 'the Expired group under All on the Leads list';

const MON = Date.parse('2026-12-07T13:00:00Z');   // Monday 7 Dec 2026, 8 am in Toronto
const INV = MON - 12 * 864e5;
const AT = '2026-12-05T15:00:00Z';
const CLOSED = R.serialize({ v: 1, rev: 2, f: { by: 'Staff One', at: AT }, u: { val: 'standard', by: 'Staff One', at: AT }, r: { val: 'ready', by: 'Staff One', at: AT },
  n: { val: 'close', by: 'Staff One', at: AT }, c: { reason: 'not-viable', by: 'Staff One', at: AT } });
const L = (id, o) => ({ id: String(id), fullName: 'Made Up ' + id, createdAt: '2026-12-01T15:00:00Z', bookingStatus: 'Not Yet', sourceChannel: 'Phone', bookingInvite: 'Sent',
  inviteSentAt: new Date(INV).toISOString(), email: 'm' + id + '@example.test', ...o });
const BOARD = [L(1, {}), L(2, { leadPlan: CLOSED }), L(3, { sourceChannel: 'Website' }), L(4, { outcome: 'Newsletter' }),
  L(5, { createdAt: '2026-11-02T15:00:00Z', bookingStatus: 'Booked', bookedSlot: '2026-12-02 10:00' })];
const ACT = { invites: [INV], webinars: [], rem: { 1: { claims: [], fails: [], copies: [] }, 2: { claims: [], fails: [], copies: [] } }, remark: null };
const DEPS = { checkFacts: null, notesState: () => ({ at: MON - 60e3, needsFull: false, capped: false }), activityFor: () => ACT, isLeadRow: () => true };
const DEPS_CLOSE = { ...DEPS, isClosedRow: RE.io.isClosedRow };

const R3_OFF = { BOOKING_REMINDER_3: null, BOOKING_REMINDER_3_FROM: null };
const R3_ON = { BOOKING_REMINDER_3: 'on', BOOKING_REMINDER_3_FROM: '2026-12-15' };
const R3_STATES = ['off', 'not-approved', 'live', 'real'];
const R3_PIN = { off: 'off', 'not-approved': 'off', live: 'live', real: 'live' };   // which pinned email each state must give
/** Run fn with the switches set. r3: 'off' = the switch and its start day unset (production today); 'not-approved' = on
    with the text's approval stubbed FALSE through BR.io (the gate); 'live' = on with the approval stubbed true (as its
    own tests do); 'real' = on with nothing stubbed — the text IS approved in this version (2026-12-16). */
function withSwitches({ lq = null, close = null, glance = null, r3 = 'off', mode = null }, fn) {
  const keep = BR.io.r3TextApproved;
  if (r3 === 'live') BR.io.r3TextApproved = () => true;
  if (r3 === 'not-approved') BR.io.r3TextApproved = () => false;
  try {
    return withEnv({ LEAD_QUALIFY: lq, LEAD_CLOSE: close, LEADS_GLANCE: glance, REPORT_EMAIL: mode, RENDER_URL: 'https://app.example.test', ...(r3 === 'off' ? R3_OFF : R3_ON) }, fn);
  } finally { BR.io.r3TextApproved = keep; }
}
const figures = (deps) => RE.figures(BOARD, MON, deps || DEPS);
const email = (F) => RE.buildEmail(F, { asOf: MON - 120e3, prefix: '' });
const foot = (mail) => mail.text.split('\n').find((x) => x.indexOf('- Invites expired: ') === 0);
const count = (text, part) => text.split(part).length - 1;

/** Stub gate functions for fn only. */
function withGate(o, fn) {
  const keep = {};
  for (const k of Object.keys(o)) { keep[k] = gate[k]; gate[k] = o[k]; }
  try { return fn(); } finally { for (const k of Object.keys(keep)) gate[k] = keep[k]; }
}

// The whole email object of this board as a clean copy of 1bf4213 builds it (sha256 of JSON.stringify): the 3rd
// reminder not live / live. Neither LEAD_QUALIFY (off, panel), LEAD_CLOSE, LEADS_GLANCE nor REPORT_EMAIL changes it.
const PIN_1BF4213 = {
  off: '4404fd19fe07f98d6d87b267280fb98618c0c53458991bea9fda68d51c47db5d',
  live: '9b164ee59819b4afa5994c98e4c327ae3e49df794bb7aa5d615365f5a471d5ea',
};
// The fee line's words changed on 2026-12-16 (Faran's answer A: a refund of a cancelled consultation IS taken off now).
// The pins stay those of 1bf4213: the one changed line is put back to its old words before hashing, so the test
// still proves that nothing ELSE in the email moved.
const FEE_OLD = 'Before HST, refunds not deducted: ';
const FEE_NEW = 'Before HST. Refunds are not deducted, except for cancelled consultations: ';
const pinForm = (mail) => { const j = JSON.stringify(mail); assert.ok(!j.includes(FEE_OLD), 'the old fee words are gone'); return j.split(FEE_NEW).join(FEE_OLD); };
const NOT_ON = [null, '', 'off', 'panel', 'Panel', 'junk', 'yes', '1'];
const ON = ['on', ' ON '];

test('the column is made: this test file runs the gate for real (LEAD_QUALIFY=on is Part B here)', () => {
  assert.equal(gate.leadPlanLive(), true);
  for (const v of ON) withSwitches({ lq: v }, () => assert.equal(gate.partB(), true, JSON.stringify(v)));
  for (const v of NOT_ON) withSwitches({ lq: v }, () => assert.equal(gate.partB(), false, JSON.stringify(v)));
});

test('switch unset, off or panel: the weekly email is byte for byte the email of 1bf4213 — the figures, the subject, the text, the HTML, the whole object — in every combination of the other switches', () => {
  let n = 0;
  for (const lq of NOT_ON) for (const close of [null, 'on']) for (const glance of [null, 'on']) for (const mode of [null, 'preview', 'on']) for (const r3 of R3_STATES) for (const deps of [DEPS, DEPS_CLOSE]) {
    const what = JSON.stringify({ lq, close, glance, mode, r3, closeDep: deps === DEPS_CLOSE });
    withSwitches({ lq, close, glance, mode, r3 }, () => {
      const F = figures(deps);
      assert.ok(!('expiredGroups' in F), what + ': no new key in the figures');
      assert.ok(!('expiredClosedOut' in F), what + ': closing is never on without LEAD_QUALIFY=on');
      const mail = email(F);
      assert.deepEqual(Object.keys(mail), ['subject', 'html', 'text'], what);
      assert.equal(sha(pinForm(mail)), PIN_1BF4213[R3_PIN[r3]], what + ': the email object of 1bf4213');
      assert.equal(count(mail.text, OLD), 1, what); assert.equal(count(mail.html, OLD), 1, what);
      assert.ok(!mail.text.includes('Expired group') && !mail.html.includes('Expired group'), what);
      n++;
    });
  }
  assert.equal(n, NOT_ON.length * 2 * 2 * 3 * R3_STATES.length * 2);
  // the old sentence, word for word (the typographic apostrophe as it is built today)
  withSwitches({ lq: 'panel' }, () => assert.equal(foot(email(figures())),
    '- Invites expired: the Leads list’s Expired tab (no booking 7 days after the invite) minus the records that have an outcome. One person can have more than one record.'));
});

test('LEAD_QUALIFY=on: the figures gain expiredGroups: true and nothing else; the email differs ONLY in the name of the place — "the Expired group under All on the Leads list" — once in the text, once in the HTML', () => {
  let n = 0;
  for (const lq of ON) for (const close of [null, 'on']) for (const glance of [null, 'on']) for (const mode of [null, 'preview', 'on']) for (const r3 of R3_STATES) for (const deps of [DEPS, DEPS_CLOSE]) {
    const what = JSON.stringify({ lq, close, glance, mode, r3, closeDep: deps === DEPS_CLOSE });
    withSwitches({ lq, close, glance, mode, r3 }, () => {
      const F = figures(deps);
      assert.equal(F.expiredGroups, true, what);
      // the same figures with the gate answering "no" (every other switch as it is): only the key is gone
      const F0 = withGate({ partB: () => false }, () => figures(deps));
      assert.ok(!('expiredGroups' in F0), what);
      const { expiredGroups, ...rest } = F; void expiredGroups;
      assert.deepEqual(rest, F0, what + ': only the one key is added');
      assert.deepEqual(Object.keys(rest), Object.keys(F0), what + ': the order of the other keys is kept');
      const on = email(F), was = email(F0);
      assert.equal(on.subject, was.subject, what);
      assert.equal(count(on.text, NEW), 1, what); assert.equal(count(on.html, NEW), 1, what);
      assert.ok(!on.text.includes('Expired tab') && !on.html.includes('Expired tab'), what + ': no Expired tab is named any more');
      assert.equal(on.text.split(NEW).join(OLD), was.text, what + ': the text is the same but for the place');
      assert.equal(on.html.split(NEW).join(OLD), was.html, what + ': the HTML is the same but for the place');
      // … and with closing off that "was" email is the email of 1bf4213 itself
      if (!(close === 'on' && deps === DEPS_CLOSE)) assert.equal(sha(pinForm(was)), PIN_1BF4213[R3_PIN[r3]], what);
      n++;
    });
  }
  assert.equal(n, ON.length * 2 * 2 * 3 * R3_STATES.length * 2);
});

test('LEAD_QUALIFY=on: the sentence word for word in its four builds — the 3rd reminder\'s clause and the closing clause are kept exactly as they are', () => {
  const start = '- Invites expired: the Expired group under All on the Leads list (no booking 7 days after the invite';
  const r3w = ', or 9 days for invites first sent on or after Dec 15, 2026, which get a 3rd reminder';
  const cw = ' or were closed in the Lead plan';
  const want = (r3, cl) => start + (r3 ? r3w : '') + ') minus the records that have an outcome' + (cl ? cw : '') + '. One person can have more than one record.';
  for (const [r3, cl] of [[false, false], [true, false], [false, true], [true, true]]) {
    const mail = withSwitches({ lq: 'on', close: cl ? 'on' : null, r3: r3 ? 'live' : 'off' }, () => email(figures(DEPS_CLOSE)));
    assert.equal(foot(mail), want(r3, cl), `${r3} / ${cl}`);
    // the same line in the HTML's list (the apostrophes and the quotes are the text's own)
    assert.ok(mail.html.includes('>' + want(r3, cl).slice(2) + '</li>'), `${r3} / ${cl}: the HTML line`);
  }
  // buildEmail reads the fact only: the same four from hand-made figures
  const F0 = withSwitches({ lq: 'panel' }, () => figures());
  for (const [r3, cl] of [[false, false], [true, false], [false, true], [true, true]]) {
    const F = { ...F0, expiredGroups: true, ...(r3 ? { r3From: 'Dec 15, 2026' } : {}), ...(cl ? { expiredClosedOut: true } : {}) };
    assert.equal(foot(email(F)), want(r3, cl));
    const Fold = { ...F }; delete Fold.expiredGroups;
    assert.equal(foot(email(Fold)), want(r3, cl).replace(NEW, OLD), 'without the fact: the old place, the same clauses');
  }
  // closing on: the closed lead is out of the number too (as before this change)
  withSwitches({ lq: 'on', close: 'on' }, () => { assert.equal(figures(DEPS_CLOSE).expired, 2); assert.equal(figures(DEPS).expired, 3); });
});

test('the gate comes in the way the file\'s other gates do: ONE read of leadPlanGate.partB() per edition, in figures(); never the switch itself', () => {
  // it is the gate that decides, not the setting: stubbed "no" with the switch on, "yes" with it on panel
  withSwitches({ lq: 'on' }, () => withGate({ partB: () => false }, () => assert.equal(count(email(figures()).text, OLD), 1)));
  withSwitches({ lq: 'panel' }, () => withGate({ partB: () => true }, () => assert.equal(count(email(figures()).text, NEW), 1)));
  // one read per figures(); buildEmail reads no gate at all
  let reads = 0;
  withSwitches({ lq: 'on' }, () => withGate({ partB: () => { reads++; return true; } }, () => {
    const F = figures();
    assert.equal(reads, 1, 'figures() reads the gate once');
    email(F); email({ ...F, expiredGroups: undefined });
    assert.equal(reads, 1, 'buildEmail reads no gate');
  }));
  const src = fs.readFileSync(require.resolve('../src/services/reportEmailService'), 'utf8');
  assert.equal(count(src, ".partB()"), 1, 'one place');
  const fig = src.slice(src.indexOf('function figures('), src.indexOf('\nfunction expiredInvites('));
  assert.ok(fig.includes("...(require('./leadPlanGate').partB() ? { expiredGroups: true } : {}),"), 'in figures(), beside r3From and expiredClosedOut');
  assert.ok(!/process\.env\.LEAD_QUALIFY|leadQualifyMode/.test(src), 'the switch is never read here');
  assert.equal(count(src, NEW), 1); assert.equal(count(src, "'" + OLD + "'"), 1);
});

test('every way the email is built gets it: the on-screen preview says the new place with the switch on and the old one on panel — nothing sent, read or written', () => {
  const orig = { ...RE.io };
  const touched = [];
  Object.assign(RE.io, {
    now: () => MON, heldLeads: () => ({ leads: BOARD, at: MON - 120e3, ageMs: 120e3 }), checkFacts: () => null,
    notesState: DEPS.notesState, activityFor: DEPS.activityFor, isLeadRow: DEPS.isLeadRow,
  });
  for (const k of ['readLeads', 'readState', 'writeState', 'sendEmail', 'mailSignIn', 'dropMailSignIn']) RE.io[k] = () => { touched.push(k); throw new Error('not here'); };
  try {
    const on = withSwitches({ lq: 'on' }, () => RE.preview());
    const panel = withSwitches({ lq: 'panel' }, () => RE.preview());
    assert.equal(on.ok, true); assert.equal(panel.ok, true);
    assert.equal(count(on.text, NEW), 1); assert.ok(!on.text.includes('Expired tab') && !on.html.includes('Expired tab'));
    assert.equal(count(panel.text, OLD), 1); assert.ok(!panel.text.includes('Expired group') && !panel.html.includes('Expired group'));
    assert.equal(on.text.split(NEW).join(OLD), panel.text);
    assert.equal(on.html.split(NEW).join(OLD), panel.html);
    assert.deepEqual(touched, []);
  } finally { Object.assign(RE.io, orig); RE._reset(); }
  // the send and the test copy build theirs through the same figures(): no other caller of buildEmail
  const src = fs.readFileSync(require.resolve('../src/services/reportEmailService'), 'utf8');
  assert.equal(count(src, 'buildEmail(figures(') + count(src, 'buildEmail(F, {'), 3, 'the send, the test copy and the preview');
  assert.equal(count(src, 'figures(read.leads, t0, memoryDeps())') + count(src, 'figures(copy.leads, io.now(), memoryDeps())'), 3);
});
