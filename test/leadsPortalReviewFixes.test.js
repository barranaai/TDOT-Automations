'use strict';
/**
 * Review fixes on the new Leads look (12-21): safe /admin/ links, the one-time key listener, row labels for screen
 * readers, Outcome Not Wanted vs not open, Calendar past / expired states, no claim without the fact columns, and a
 * guard that the board copy holds no marketing-consent field (DX_MKT_TIP / DX_NUR.consent depend on that).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const W0 = require('../config/leadsPortalWords');
const SUI = require('../src/routes/leadsPortalSideUi');
const W = SUI.demoWords(W0);

function fn(mod, name) {
  const f = [...mod.PURE, ...mod.RUNTIME].find((x) => x.name === name);
  assert.ok(f, name);
  const c = {};
  vm.createContext(c);
  vm.runInContext(f.toString(), c);
  return c[name];
}

test('panel links: only a real /admin/ path passes', () => {
  const P = require('../src/routes/leadsPortalPanelUi');
  const ok = fn(P, 'lppAdminPath');
  assert.equal(ok('/admin/case/5'), '/admin/case/5');
  for (const bad of ['/admin/../x', '/admin//evil.example', 'javascript:alert(1)', '/adminx', '/admin/', '/admin/5', '', null, 'https://x/admin/a']) assert.equal(ok(bad), '', String(bad));
  assert.ok(P.RUNTIME.map(String).find((s) => s.startsWith('function lppDraw')).includes('lppAdminPath('));
});

test('keydown listener is added once', () => {
  const U = require('../src/routes/leadsPortalUi');
  const src = U.RUNTIME.map(String).find((s) => s.startsWith('function lpxStart'));
  assert.ok(src.includes('!LPX.keyBound') && src.includes('LPX.keyBound = true'));
});

test('clickable rows and cards carry a label', () => {
  const WU = require('../src/routes/leadsPortalWebUi');
  const NU = require('../src/routes/leadsPortalNurUi');
  const c = {};
  vm.createContext(c);
  const UI = require('../src/routes/leadsPortalUi');
  vm.runInContext("var LPX_MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];", c);
  vm.runInContext([...UI.PURE, ...UI.RUNTIME].filter((f) => /^lpx(Esc|Pill|IsDay|DayWords|Pad|TabNext|CatBtn|CatWord)$/.test(f.name)).map(String).join('\n'), c);
  vm.runInContext(SUI.LPS_FUNCTIONS.filter((f) => f.name === 'lpsIsWebinar').map(String).join('\n'), c);
  vm.runInContext([...WU.PURE, ...NU.PURE].map(String).join('\n'), c);
  vm.runInContext('var LPW_C=' + JSON.stringify(WU.LPW_C) + ', LPW_STAGES=' + JSON.stringify(WU.LPW_STAGES) + ', LPN_AUDS=' + JSON.stringify(NU.LPN_AUDS) + ', LPX_CAT_ICON={}, LPX={ W: {}, CAT: { future: \'Future Potential\' } };', c);
  const row = { id: '7', name: '<i>Asha</i>', home: 'future', outcome: 'Webinar', webinar: true, createdDay: '2026-12-01' };
  const t = c.lpwTable([row], true, W);
  assert.ok(t.includes('aria-label="&lt;i&gt;Asha&lt;/i&gt;: open details"'));
  const b = c.lpwBoard([row], true, W);
  assert.ok(b.includes('role="button" aria-label="&lt;i&gt;Asha&lt;/i&gt;: open details"'));
  assert.ok(c.lpnTable([row], 'future', W).includes('aria-label="&lt;i&gt;Asha&lt;/i&gt;: open details"'));
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_ROW_OPEN') && !W0.PENDING_APPROVAL.includes('DX_MKT_NOTWANTED'));
});

test('Calendar: past and expired states, next leaves past out', () => {
  const CS = require('../src/services/leadsPortalCal');
  const all = [
    { id: '1', fullName: 'A', bookingStatus: 'Booked', bookedSlot: '2026-12-20 10:00' },
    { id: '2', fullName: 'B', bookingStatus: 'Booked', bookedSlot: '2026-12-22 10:00' },
    { id: '3', fullName: 'C', bookingStatus: 'Slot Held', bookedSlot: '2026-12-23 10:00', slotHeldUntil: '2026-12-21T10:00:00Z' },
    { id: '4', fullName: 'D', bookingStatus: 'Not Yet', bookedSlot: '2026-12-24 10:00' },
  ];
  const today = { day: '2026-12-21', wall: '2026-12-21 10:00', ms: Date.parse('2026-12-21T15:00:00Z') };
  const r = CS.calOf({ all, isTest: () => false, onList: new Set(), from: '2026-12-01', to: '2026-12-31', today, consultants: [] });
  assert.deepEqual(r.events.map((e) => e.id + ':' + e.state), ['1:past', '2:booked']);
  assert.deepEqual(r.next.map((e) => e.id), ['2']);
  const UI = require('../src/routes/leadsPortalCalUi');
  assert.deepEqual(Object.keys(W0.DX_CAL.status), UI.LPC_STATES);
});

test('the board copy holds no marketing-consent field (else revisit DX_MKT_TIP and DX_NUR.consent)', () => {
  const S = require('../src/services/leadSnapshot');
  const keys = [...(S.SNAPSHOT_KEYS || [])].map((k) => String(k).toLowerCase());
  assert.ok(keys.length > 10);
  assert.equal(keys.filter((k) => /marketing|optin|opt_in|newsletterconsent|emailconsent/.test(k)).length, 0, keys.join(','));
});
