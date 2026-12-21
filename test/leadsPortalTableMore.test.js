'use strict';
/**
 * Group 1a (owner 12-21 'approve all ★'): the new Leads page's table and search — the enquiry ref in the search, the
 * "N enquiries" label, and the Booking summary / Enquiry ref / Suggestion / Marketing permission / Capture method columns.
 * Offline (test/helpers/noNetwork.js): pure functions only.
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
const KUI = require('../src/routes/leadsPortalBoardUi');
const SUI = require('../src/routes/leadsPortalSideUi');
const D = require('../src/services/leadsPortalData');
const CW = require('../config/leadCategoryWords');

const W = SUI.demoWords(W0);

/** A sandbox with the page's pure helpers and the board's lpkBooking. */
function box() {
  const src = UI.PURE.concat([UI.lpxCellMore]).map(String).join('\n') + '\n'
    + 'function lpxPill(cls, text, tip) { return \'<span class="lpx-pill \' + cls + \'"\' + (tip ? \' title="\' + lpxEsc(tip) + \'"\' : \'\') + \'>\' + lpxEsc(text) + \'</span>\'; }\n'
    + KUI.RUNTIME.filter((f) => f.name === 'lpkBooking').map(String).join('\n');
  const ctx = { STAGE_ORDER: UI.STAGE_ORDER, TAB_ORDER: UI.TAB_ORDER, DEFAULT_COLS: UI.DEFAULT_COLS, OPTIONAL_COLS: UI.OPTIONAL_COLS, PAGE_SIZE: UI.PAGE_SIZE,
    MAX_VIEWS: UI.MAX_VIEWS, VIEW_NAME_MAX: 40, VIEWS_MAX_CHARS: 20000, LPX_AV: ['#000'], LPX_SRC: {}, LPX_SRC_NONE: ['#000', '?'] };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx;
}

test('columns: Booking on by default (as the demo); ref / suggestion / marketing / capture are optional; every one has a heading', () => {
  assert.ok(UI.DEFAULT_COLS.includes('booking'));
  for (const c of ['ref', 'suggestion', 'marketing', 'capture']) { assert.ok(UI.OPTIONAL_COLS.includes(c), c); assert.ok(!UI.DEFAULT_COLS.includes(c), c); }
  for (const c of UI.DEFAULT_COLS.concat(UI.OPTIONAL_COLS)) assert.ok(typeof W.COLS[c] === 'string' && W.COLS[c], c);
  assert.equal(W.COLS.booking, 'Booking summary'); assert.equal(W.COLS.ref, 'Enquiry ref'); assert.equal(W.COLS.capture, 'Capture method');
  assert.equal(W.COLS.suggestion, 'Suggestion'); assert.equal(W.COLS.marketing, 'Marketing permission');
});

test('search: the enquiry ref typed whole (with or without #) finds the lead; part of it never does; names still work', () => {
  const c = box();
  const rows = [{ id: '1234567890', name: 'Asha Rao' }, { id: '9998887776', name: 'Ben Li' }];
  assert.deepEqual(c.lpxSearch(rows, '1234567890', []).map((r) => r.id), ['1234567890']);
  assert.deepEqual(c.lpxSearch(rows, '#9998887776', []).map((r) => r.id), ['9998887776']);
  assert.deepEqual(c.lpxSearch(rows, '416', []).map((r) => r.id), [], 'a phone fragment does not hit a ref');
  assert.deepEqual(c.lpxSearch(rows, '123456', []).map((r) => r.id), [], 'part of a ref does not hit');
  assert.deepEqual(c.lpxSearch(rows, 'asha', []).map((r) => r.id), ['1234567890']);
  assert.deepEqual(c.lpxSearch(rows, 'CL 42', ['9998887776']).map((r) => r.id), ['9998887776'], 'Client ID: the server search ids still count');
});

test('N enquiries: shown with the match label when the same email / phone has other leads (count includes this one); never without', () => {
  const c = box();
  const b = c.lpxBadges({ id: '1', matchN: 2, createdAt: '2026-12-01' }, '2026-12-21', Date.now(), W);
  const t = b.map((x) => x.text);
  assert.ok(t.includes('3 enquiries'), t.join('|'));
  assert.ok(t.includes(W.DX_DUP));
  assert.equal(b.find((x) => x.text === '3 enquiries').tip, W.DX_ENQUIRIES_TIP);
  assert.ok(!c.lpxBadges({ id: '1', matchN: 0 }, '2026-12-21', Date.now(), W).some((x) => /enquiries/.test(x.text)));
  // today's words (no DX_ENQUIRIES) give today's labels
  const old = c.lpxBadges({ id: '1', matchN: 1 }, '2026-12-21', Date.now(), W0);
  assert.ok(!old.some((x) => /enquiries/.test(x.text)));
});

test('cells: booking summary, ref, suggestion (not applied), marketing (recorded only), capture — escaped', () => {
  const c = box();
  assert.match(c.lpxCellMore({ id: '1', bookingStatus: 'Not Yet', phase: 'new' }, 'booking', W), /Not invited/);
  assert.match(c.lpxCellMore({ id: '1', bookingStatus: 'Booked', phase: 'booked' }, 'booking', W), /Consult · Booked/);
  assert.match(c.lpxCellMore({ id: '1', bookingStatus: 'Cancelled' }, 'booking', W), /—/);
  assert.match(c.lpxCellMore({ id: '<b>' }, 'ref', W), /&lt;b&gt;/);
  const sg = c.lpxCellMore({ id: '1', sugg: 'urgent' }, 'suggestion', W);
  assert.match(sg, /Suggests/); assert.match(sg, /Urgent/); assert.match(sg, /not applied/);
  assert.match(c.lpxCellMore({ id: '1', sugg: '' }, 'suggestion', W), /—/);
  assert.match(c.lpxCellMore({ id: '1', sugg: 'review' }, 'suggestion', W), /—/, 'only urgent / standard');
  assert.match(c.lpxCellMore({ id: '1', home: 'not-wanted', outcome: 'Not Wanted' }, 'marketing', W), /Outcome Not Wanted/);
  assert.doesNotMatch(c.lpxCellMore({ id: '1', home: 'not-wanted', outcome: '' }, 'marketing', W), />Outcome Not Wanted</, 'a direct consultation is not called Not Wanted');
  assert.equal(c.lpxCellMore({ id: '1', source: 'Website', capture: '' }, 'capture', W).includes('>—<'), true, 'no fact columns read: no claim');
  assert.match(c.lpxCellMore({ id: '1', outcome: 'Newsletter' }, 'marketing', W), /Newsletter outcome/);
  const none = c.lpxCellMore({ id: '1' }, 'marketing', W);
  assert.match(none, /Not recorded/); assert.ok(!/consent(ed)?\b.*yes|Subscribed|Opted in/i.test(none), 'never claims consent');
  for (const [k, w] of Object.entries(W.DX_CAPTURE)) assert.match(c.lpxCellMore({ id: '1', capture: k }, 'capture', W), new RegExp(w));
  assert.match(c.lpxCellMore({ id: '1', capture: 'x"><script>' }, 'capture', W), /Not known/);
});

test('server codes: captureOf and suggOf are derived only', () => {
  assert.equal(D.captureOf('Website', '2026-12-01 10:00'), 'form');
  assert.equal(D.captureOf('Website', ''), 'unknown');
  assert.equal(D.captureOf('', ''), 'unknown');
  assert.equal(D.captureOf('Email', ''), 'email');
  assert.equal(D.captureOf('Walk-in', ''), 'walkin');
  assert.equal(D.captureOf('Phone', ''), 'staff');
  assert.equal(D.captureOf('Employee Referral', null), 'staff');
  assert.equal(D.suggOf({ priority: 'High' }, { ok: false }), 'urgent');
  assert.equal(D.suggOf({ priority: 'Low' }, { ok: false }), 'standard');
  assert.equal(D.suggOf({ priority: '' }, { ok: false }), '');
  assert.equal(D.suggOf({ priority: 'High' }, { ok: true, plan: { f: { at: '2026-12-01T00:00:00Z' } } }), '', 'reviewed: no suggestion');
});

test('words: new keys exist; the builder ones wait in PENDING_APPROVAL; the demo ones are verbatim', () => {
  for (const k of ['DX_ENQUIRIES_TIP', 'DX_MKT_NEWSLETTER', 'DX_CAPTURE', 'DX_CAPTURE_TIP', 'DX_SUGG_TIP', 'DX_MKT_TIP']) assert.ok(!W0.PENDING_APPROVAL.includes(k) && W0[k] !== undefined, k);
  assert.equal(W0.DX_SUGGESTS, 'Suggests'); assert.equal(W0.DX_ENQUIRIES, ' enquiries');
  assert.deepEqual({ ...W0.DX_URGENCY }, { urgent: require('../src/services/leadPlanRules').URGENCY.urgent, standard: require('../src/services/leadPlanRules').URGENCY.standard });
});

test('the whole page script parses with the new columns (vm.Script + node --check)', () => {
  const script = UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: require('../src/services/leadPlanRules').NEXT });
  assert.doesNotThrow(() => new vm.Script(script));
  const f = path.join(os.tmpdir(), 'lpx-1a-' + process.pid + '.js');
  fs.writeFileSync(f, script);
  try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
  assert.ok(script.includes('function lpxCellMore'));
});
