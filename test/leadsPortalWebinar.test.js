'use strict';
/**
 * Group 2b (owner 12-21 'approve all ★'): the new Leads page's read-only Webinar Pipeline view (demo pages-mkt.js
 * renderPipeline). Offline (test/helpers/noNetwork.js): the server's two days per Webinar row, the derived stages, the
 * render on a fake DOM, the menu wiring, the words, and every page script under vm.Script + node --check.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const W0 = require('../config/leadsPortalWords');
const SUI = require('../src/routes/leadsPortalSideUi');
const WUI = require('../src/routes/leadsPortalWebUi');
const UI = require('../src/routes/leadsPortalUi');
const D = require('../src/services/leadsPortalData');

const W = SUI.demoWords(W0);
const fn = (list, name) => { const f = list.find((x) => x.name === name); assert.ok(f, name); return String(f); };
const withEnv = (env, f) => { const keep = {}; for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; } try { return f(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } } };

function browserCtx() {
  const ctx = { LPW_STAGES: WUI.LPW_STAGES, LPW_C: WUI.LPW_C };
  vm.createContext(ctx);
  vm.runInContext([fn(UI.PURE.concat(UI.RUNTIME), 'lpxEsc'), fn(UI.PURE.concat(UI.RUNTIME), 'lpxPill'), fn(UI.PURE.concat(UI.RUNTIME), 'lpxTabNext'),
    fn(SUI.LPS_FUNCTIONS, 'lpsIsWebinar'), fn(UI.PURE.concat(UI.RUNTIME), 'lpxCatBtn'), fn(UI.PURE.concat(UI.RUNTIME), 'lpxCatWord'),
    'var LPX_CAT_ICON=' + JSON.stringify({ none: 'o', future: 'f', closed: '-' }) + ';',
    'var LPX={W:' + JSON.stringify({ NOT_SET: 'Not set', CLOSED: 'Closed', NOT_WANTED: 'Not Wanted' }) + ',CAT:' + JSON.stringify({ future: 'Future Potential' }) + '};',
    'var LPX_MONTHS=' + JSON.stringify(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']) + ';',
    'function lpxIsDay(d){return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(d||""));}',
    'function lpxDayWords(d) { if (!lpxIsDay(d)) return ""; return Number(d.slice(8, 10)) + " " + LPX_MONTHS[Number(d.slice(5, 7)) - 1] + " " + d.slice(0, 4); }',
  ].concat(WUI.PURE.map(String)).join('\n'), ctx);
  return ctx;
}

const R = (o) => ({ id: '1', name: 'Asha', service: 'Express Entry', source: 'Website', owner: 'Melanie', webinar: true, outcome: 'Webinar', home: 'future', bookingStatus: 'Not Yet', webSince: '2026-12-10', webSent: '', createdDay: '2026-12-01', ...o });

test('server: Webinar rows carry webSince / webSent from the base row (0 Monday calls); other rows carry neither; webNotes', () => {
  const ctx = { isTest: () => false, index: null, activityFor: () => null };
  const base = [
    { id: '1', name: 'A', webinar: true, outcome: 'Webinar', webinarDay: '2026-12-10', webinarEmailDay: '2026-12-11' },
    { id: '2', name: 'B', webinar: true, outcome: '', webinarDay: '2026-12-12', webinarEmailDay: '' },
    { id: '3', name: 'C', webinar: false, outcome: 'Retain', webinarDay: '', webinarEmailDay: '' },
    { id: '4', name: 'D', webinar: true, webinarDay: 'garbage', webinarEmailDay: '<b>' },
  ];
  const rows = D.rowsOf(base, new Map(), ctx);
  assert.equal(rows[0].webSince, '2026-12-10'); assert.equal(rows[0].webSent, '2026-12-11');
  assert.equal(rows[1].webSince, '2026-12-12'); assert.equal(rows[1].webSent, '', 'not seen stays empty — never "not sent"');
  assert.ok(!('webSince' in rows[2]) && !('webSent' in rows[2]));
  assert.equal(rows[3].webSince, ''); assert.equal(rows[3].webSent, '', 'only real days pass');
  const src = fs.readFileSync(path.join(__dirname, '../src/services/leadsPortalData.js'), 'utf8');
  assert.ok(/webNotes: \(\(\) => \{ try \{ return !!LS\.ready\(\); \}/.test(src), 'webNotes = the notes copy has been read once');
});

test('derived stages: closed > booked > email sent > referred; counts; tests left out; search by name', () => {
  const c = browserCtx();
  assert.equal(c.lpwStage(R({ home: 'closed', bookingStatus: 'Booked', webSent: '2026-12-11' })), 'closed');
  assert.equal(c.lpwStage(R({ home: 'not-wanted' })), 'closed');
  assert.equal(c.lpwStage(R({ home: 'not-wanted', bookingStatus: 'Slot Held' })), 'booked', 'a booking is checked before not-open');
  assert.equal(c.lpwStage(R({ home: 'closed', bookingStatus: 'Slot Held' })), 'closed', 'a closure in force still wins');
  assert.equal(c.lpwSentCell(R({ webinar: false, outcome: 'Webinar', webSent: '' }), true, W).includes(W0.DX_WEB.noMarkTip), true, 'no Webinar mark: no "not seen" claim');
  assert.equal(c.lpwStage(R({ bookingStatus: 'Booked', webSent: '2026-12-11' })), 'booked');
  assert.equal(c.lpwStage(R({ bookingStatus: 'Slot Held' })), 'booked');
  for (const bs of ['Not Yet', 'Cancelled', 'Abandoned', '']) assert.equal(c.lpwStage(R({ bookingStatus: bs })), 'referred', bs);
  assert.equal(c.lpwStage(R({ webSent: '2026-12-11' })), 'sent');
  const rows = c.lpwRows([R({ id: '1' }), R({ id: '2', webSent: '2026-12-11', webSince: '2026-12-15', name: 'Bo' }), R({ id: '3', test: true }),
    R({ id: '4', webinar: false, outcome: 'Retain' }), R({ id: '5', home: 'closed' }), R({ id: '6', bookingStatus: 'Booked', name: 'Cy' })]);
  assert.deepEqual(rows.map((r) => r.id), ['2', '1', '5', '6'], 'newest referral first; test and non-Webinar rows out');
  assert.deepEqual(JSON.parse(JSON.stringify(c.lpwCounts(rows))), { all: 4, referred: 1, sent: 1, booked: 1, closed: 1 });
  assert.deepEqual(c.lpwPick(rows, 'sent', '').map((r) => r.id), ['2']);
  assert.deepEqual(c.lpwPick(rows, '', 'cy').map((r) => r.id), ['6']);
});

test('cells: email sent day, or an honest "not seen" (never "not sent"); booking; everything escaped', () => {
  const c = browserCtx();
  assert.ok(c.lpwSentCell(R({ webSent: '2026-12-11' }), true, W).includes('11 Dec 2026'));
  assert.ok(c.lpwSentCell(R(), true, W).includes(W0.DX_WEB.notSeen));
  assert.ok(c.lpwSentCell(R(), false, W).includes(W0.DX_WEB.notesLoading));
  assert.ok(c.lpwBookCell(R(), W).includes('Not booked'));
  assert.ok(c.lpwBookCell(R({ bookingStatus: 'Booked' }), W).includes('lpx-pill green'));
  const evil = R({ id: '9"><x', name: '<img src=x onerror=1>', service: '<s>', source: '"q', owner: '<o>' });
  for (const h of [c.lpwTable([evil], true, W), c.lpwBoard([evil], true, W)]) {
    assert.ok(!h.includes('<img') && !h.includes('<s>') && !h.includes('<o>') && !h.includes('9"><x'));
    assert.ok(!/notSent|not sent/i.test(h));
  }
  const t = c.lpwTable([R()], true, W);
  for (const k of Object.values(W0.DX_WEB.head)) assert.ok(t.includes('>' + k + '<'), k);
  const b = c.lpwBoard([R(), R({ id: '2', webSent: '2026-12-11' })], true, W);
  assert.equal((b.match(/class="lpw-col"/g) || []).length, 4);
  assert.ok(!/draggable|data-pdrag|<select/.test(b), 'no drag, no stage picker');
});

test('render (fake DOM): tabs with counts, table / kanban switch, stage tab, row opens the side panel', () => {
  const c = browserCtx();
  const els = {};
  const nodes = [];
  const mk = (id) => ({ id, innerHTML: '', value: '', style: {}, onclick: null, querySelectorAll: () => [], querySelector: () => null, focus() {} });
  c.document = { getElementById: (id) => (els[id] = els[id] || mk(id)) };
  c.lpxEl = (id) => c.document.getElementById(id);
  const opened = [];
  c.lppOpen = (id) => opened.push(id);
  vm.runInContext(WUI.RUNTIME.map(String).join('\n'), c);
  c.LPX = { W, CAT: { future: 'Future Potential' }, data: { webNotes: true, leads: [R({ id: '1' }), R({ id: '2', webSent: '2026-12-11' }), R({ id: '3', bookingStatus: 'Booked' }), R({ id: '4', webinar: false, outcome: '' })] }, web: { on: true, mode: 'table', stage: '', q: '' } };
  // the row elements the render binds
  els['lpw-body'] = mk('lpw-body');
  els['lpw-body'].querySelectorAll = (sel) => {
    if (sel !== '[data-lpw-id]') return [];
    const n = { getAttribute: () => '2', onclick: null, onkeydown: null }; nodes.push(n); return [n];
  };
  c.lpwRender();
  let h = els['lpw-body'].innerHTML;
  assert.ok(h.includes('All <span class="lpx-tn">3</span>') && h.includes('Referred <span class="lpx-tn">1</span>') && h.includes('Webinar email sent <span class="lpx-tn">1</span>') && h.includes(W0.DX_WEB.stages.booked + ' <span class="lpx-tn">1</span>') && h.includes('Closed <span class="lpx-tn">0</span>'));
  assert.ok(h.includes('<table>') && h.includes('>Table<') && h.includes('>Kanban<'));
  assert.ok(h.includes(W0.DX_WEB.stageTip.slice(0, 30)) && h.includes('1' + W0.DX_WEB.unknownN));
  nodes[0].onclick(); assert.deepEqual(opened, ['2'], 'a row opens the lead\'s side panel (its Send webinar email button stays the only action)');
  c.LPX.web.mode = 'board'; c.LPX.web.stage = 'closed'; c.lpwRender(); h = els['lpw-body'].innerHTML;
  assert.ok(h.includes(W0.DX_WEB.empty), 'an empty stage says so');
  c.LPX.web.stage = ''; c.lpwRender(); h = els['lpw-body'].innerHTML;
  assert.ok(h.includes('class="lpw-board"') && !h.includes('<table>'));
});

test('menu: Webinar Pipeline opens the in-page view; current item; header; the view hides the list, Calendar and Dashboard', () => {
  assert.equal(SUI.lpsCurrent(false, null, 'all', false, true), 'webinar');
  assert.equal(SUI.lpsCurrent(true, null, 'all', true, true), 'webinar');
  assert.equal(SUI.lpsCurrent(false, null, 'all', false, false), 'leads');
  assert.deepEqual(SUI.lpsHead('webinar', W), { title: 'Webinar Pipeline', lede: W0.DX_DESC.webinar });
  const go = fn(SUI.LPS_FUNCTIONS, 'lpsGo');
  assert.ok(go.includes("if (k === 'webinar') { lpwSet(true); lpsDraw(); return; }") && go.includes('if (LPX.web && LPX.web.on) lpwSet(false);'));
  assert.ok(!SUI.LPS_FUNCTIONS.some((f) => f.name === 'lpsWebinar'), 'the old drill-down is gone');
  const set = fn(WUI.RUNTIME, 'lpwSet');
  for (const x of ["lpdSet(false)", "lpcSet(false)", "lpxEl('lpx-listview').style.display", "lpxEl('lpx-export').style.display"]) assert.ok(set.includes(x), x);
  assert.ok(fn(require('../src/routes/leadsPortalCalUi').RUNTIME, 'lpcSet').includes('lpwSet(false)'), 'the Calendar closes the pipeline');
  assert.ok(SUI.sideHtml((v) => String(v), W).includes('data-lps="webinar"'));
});

test('words: DX_WEB waits for approval; DX_WEB_DEMO is the demo\'s own; frozen; no secret on the view', () => {
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_WEB'));
  assert.ok(!W0.PENDING_APPROVAL.includes('DX_WEB_DEMO'));
  assert.ok(Object.isFrozen(W0.DX_WEB) && Object.isFrozen(W0.DX_WEB_DEMO) && Object.isFrozen(W0.DX_WEB.stages) && Object.isFrozen(W0.DX_WEB.head));
  assert.deepEqual(Object.keys(W0.DX_WEB.stages), WUI.LPW_STAGES);
  const all = WUI.LPW_FUNCTIONS.map(String).join('\n');
  for (const bad of ['accessToken', 'oneDrive', 'clientAccount', 'bookingLink', 'amount', 'paymentRef', 'fetch(']) assert.ok(!all.includes(bad), bad);
});

test('inline-script rules; every page script parses with the switch on (vm.Script + node --check); the view is on the page', () => {
  for (const f of WUI.LPW_FUNCTIONS) { const t = String(f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f.name + ' has ' + bad); }
  for (const f of ['lpsGo', 'lpsCurrent', 'lpsDraw']) { const t = fn(SUI.LPS_FUNCTIONS, f); for (const bad of ['`', '${', '\\']) assert.ok(!t.includes(bad), f); }
  assert.ok(!WUI.LPW_CSS.includes('${'));
  for (const mode of ['preview', 'on']) {
    const html = withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
    assert.ok(html.includes('<section id="lpw" class="lpw" style="display:none"') && html.includes('function lpwRender') && html.includes('lpcStart(); lpwStart(); lpnStart(); lpsStart();'), mode);
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      n++;
      assert.doesNotThrow(() => new vm.Script(m[1]), mode + ' script ' + n);
      const f = path.join(os.tmpdir(), 'lpw-2b-' + process.pid + '-' + n + '.js');
      fs.writeFileSync(f, m[1]);
      try { execFileSync(process.execPath, ['--check', f]); } finally { fs.unlinkSync(f); }
    }
    assert.ok(n > 0);
  }
});

test('demo columns: Qualification badge, Referred day (no guessed "by"), Appointment in Toronto, Payment status only', () => {
  const c = browserCtx();
  const t = c.lpwTable([R({ id: '1', bookingStatus: 'Slot Held', webSlot: '2026-12-22 14:30', webPay: 'none' }), R({ id: '2', webSlot: '2026-12-22 14:30', webPay: 'paid' })], true, W);
  for (const k of ['Contact', 'Qualification', 'Referred', 'Owner', 'Webinar email', 'Booking', 'Appointment', 'Payment']) assert.ok(t.includes('<th scope="col">' + k + '</th>'), k);
  assert.ok(t.includes('lpx-pill cat cat-future') && t.includes('Future Potential') && !t.includes('<button'), 'the Leads table badge, not a button');
  assert.ok(t.includes('10 Dec 2026') && !/>by /.test(t), 'referred day; who referred is not recorded, so no "by"');
  assert.ok(t.includes('22 Dec 2026 14:30') && t.includes('No payment'));
  assert.equal((t.match(/22 Dec 2026/g) || []).length, 1, 'no booking: no appointment shown');
  assert.ok(!t.includes('>Paid<'), 'no booking: no payment shown');
  assert.ok(!/type="checkbox"/.test(t), 'bulk ticks do not work on this view, so none');
  const B = (o) => R({ bookingStatus: 'Slot Held', ...o });
  assert.ok(c.lpwPayCell(B({ webPay: 'paid' }), W).includes('>Paid<'));
  assert.ok(c.lpwPayCell(B({ webPay: 'waived' }), W).includes('>Waived<'));
  assert.ok(c.lpwPayCell(B({ webPay: 'invoice' }), W).includes('>Invoice sent by the team<'));
  assert.equal(c.lpwPayCell(B({ webPay: '<x>' }), W), '—');
  assert.equal(c.lpwApptCell(B({ webSlot: '<img>' }), W), '—');
  assert.equal(c.lpwApptCell(B({ webSlot: '2026-12-22' }), W).includes('22 Dec 2026<'), true, 'a day without a time');
});

test('server: webSlot / webPay — slot only with a booking, payment a code only (never amount or reference)', () => {
  const ctx = { isTest: () => false, index: null, activityFor: () => null };
  const base = [
    { id: '1', webinar: true, outcome: 'Webinar', bookingStatus: 'Slot Held', bookedSlot: '2026-12-22 14:30' },
    { id: '2', webinar: true, outcome: 'Webinar', bookingStatus: 'Not Yet', bookedSlot: '2026-12-22 14:30' },
    { id: '3', webinar: true, outcome: 'Webinar', bookingStatus: 'Cancelled', bookedSlot: '2026-12-22 14:30' },
  ];
  const pay = JSON.stringify({ kind: 'cash', amountCents: 30000, reference: 'REF-SECRET', on: '2026-12-20', by: 'Staff' });
  const byId = new Map([['1', { id: '1', consultPayment: pay }], ['2', { id: '2', squareConsultTxnId: 'TXN-SECRET' }], ['3', { id: '3', consultPayment: JSON.stringify({ kind: 'waived', on: '2026-12-20' }) }]]);
  const rows = D.rowsOf(base, byId, ctx);
  assert.deepEqual(rows.map((r) => [r.webSlot, r.webPay]), [['2026-12-22 14:30', 'paid'], ['', 'paid'], ['', 'waived']]);
  const j = JSON.stringify(rows);
  assert.ok(!/30000|REF-SECRET|TXN-SECRET|Staff/.test(j), 'no amount, reference, transaction or who');
  assert.equal(D.webPayOf({}), 'none'); assert.equal(D.webPayOf({ consultPayment: JSON.stringify({ kind: 'invoice' }) }), 'invoice');
  assert.equal(D.webSlotOf({ bookingStatus: 'Booked', bookedSlot: 'garbage' }), '');
});

test('header: one short line plus a "How stages are worked out" disclosure holding the rule text', () => {
  const src = fn(WUI.RUNTIME, 'lpwRender');
  assert.ok(src.includes("'<details class=\"lpw-how\"><summary>'") || src.includes('<details class="lpw-how"><summary>'));
  assert.equal(W0.DX_WEB.how, 'How stages are worked out');
});
