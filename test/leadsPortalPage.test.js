'use strict';
/**
 * The new Leads page (LEADS_NEW_LOOK) step 2: the route pick (switch off = today's bytes and headers, no cookie read),
 * the page in preview (approved words verbatim), the inline-script rules, and the pure lpx* functions.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const LB = require('./helpers/leadListBoard');
const UI = require('../src/routes/leadsPortalUi');
const W = require('../config/leadsPortalWords');
const { createStaffToken } = require('../src/middleware/staffAuth');

function serve(cookieTrap) {
  const express = require('express');
  const a = express();
  if (cookieTrap) a.use((req, _res, next) => { Object.defineProperty(req, 'cookies', { get() { throw new Error('the cookie was read'); } }); next(); });
  else a.use(require('cookie-parser')());
  a.use('/admin', require('../src/routes/adminLeads'));
  return new Promise((res) => { const s = http.createServer(a); s.listen(0, '127.0.0.1', () => res(s)); });
}
async function get(s, p, cookie) {
  const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`, { headers: cookie ? { cookie } : {} });
  return { status: r.status, text: await r.text(), headers: [...r.headers.keys()].filter((k) => k !== 'date' && k !== 'connection' && k !== 'keep-alive').sort(), cc: r.headers.get('cache-control'), vary: r.headers.get('vary') };
}
const cookieFor = (email) => 'tdot_staff=' + createStaffToken({ id: '1', name: 'Faran', email });
const realNow = Date.now;

test('2b GET /admin/leads with the switch unset / off / "" / "yes": today\'s body and header names, the cookie never read', async () => {
  for (const v of [null, 'off', '', 'yes']) {
    await LB.withEnv({ LEADS_NEW_LOOK: v, LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, async () => {
      Date.now = () => LB.NOW;
      const s = await serve(true);
      try {
        const want = require('../src/routes/adminLeads').buildLeadsQueueHTML();
        const r = await get(s, '/admin/leads');
        assert.equal(r.status, 200);
        assert.equal(r.text, want);
        assert.deepEqual(r.headers, ['content-length', 'content-type', 'etag', 'x-powered-by']);
        assert.equal(r.cc, null); assert.equal(r.vary, null);
      } finally { s.close(); Date.now = realNow; }
    });
  }
});

test('2b preview: a listed viewer gets the new page; others, ?classic=1 and not-ready get today\'s page, with no-store + Vary', async () => {
  await LB.withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, async () => {
    Date.now = () => LB.NOW;
    const s = await serve(false);
    try {
      const old = require('../src/routes/adminLeads').buildLeadsQueueHTML();
      const mine = await get(s, '/admin/leads', cookieFor('faran@example.com'));
      assert.notEqual(mine.text, old);
      assert.ok(mine.text.includes('id="lpx-strip"'));
      assert.equal(mine.cc, 'private, no-store'); assert.equal(mine.vary, 'Cookie');
      for (const [p, c] of [['/admin/leads', cookieFor('x@example.com')], ['/admin/leads', null], ['/admin/leads?classic=1', cookieFor('faran@example.com')]]) {
        const r = await get(s, p, c);
        assert.equal(r.text, old, p + ' ' + c);
        assert.equal(r.cc, 'private, no-store');
      }
    } finally { s.close(); Date.now = realNow; }
  });
  await LB.withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, async () => {
    Date.now = () => LB.NOW;
    const s = await serve(false);
    try { assert.equal((await get(s, '/admin/leads')).text, require('../src/routes/adminLeads').buildLeadsQueueHTML()); } finally { s.close(); Date.now = realNow; }
  });
});

function page(mode) {
  return LB.withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
}

test('2b the page: approved words verbatim; the preview banner only in preview; no banned word', () => {
  const html = page('preview');
  const has = (t) => assert.ok(html.includes(t) || html.includes(JSON.stringify(t).slice(1, -1)), 'missing: ' + t);
  has('Preview of the new Leads page — only people on the preview list see it.');
  has('<a href="/admin/leads?classic=1">Back to the current Leads page</a>');
  has('Everyone with a consultation booked since 10 Nov 2026, including people who later became clients. Cancelled bookings and Not Wanted leads are left out.');
  has('Everyone whose consultation has notes, an Otter summary or an Outcome since 10 Nov 2026. Not Wanted leads are left out.');
  has('Sign in with Monday to see the leads assigned to you.');
  has('No open leads match these filters.');
  has('These buttons count from 10 Nov 2026 only.');
  has('You have 12 saved views — delete one to save a new one.');
  has('Saved on this browser only.');
  has('Booked');   // the demo's tab word (exact-demo choice 1A, owner 12-21)
  has('Export filtered'); has('+ Add lead'); has('id="btn-add-lead"');
  for (const w of ['All time', 'This month', 'Last month', 'Last 3 months', 'Year to date']) has(w);
  assert.ok(!page('on').replace(/<script>[\s\S]*?<\/script>/g, '').includes('Preview of the new Leads page'));
  const visible = html.replace(/<script>[\s\S]*?<\/script>/g, '');
  // 'deadline passed' is the demo's row word since choice 1A (owner 12-21); it is drawn by the script, never in the static page
  for (const bad of ['Import CSV', 'deadline passed', 'credits', 'Urgent + ', 'Not classified']) assert.ok(!visible.includes(bad), bad);
  const script = (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1];
  assert.ok(!/LEADS_NEW_LOOK|LEAD_QUALIFY/.test(script), 'no switch name in the page script');
});

test('2b inline-script rules: no backtick, dollar-brace or backslash in any lpx function; no change listener, width read or matchMedia', () => {
  for (const f of UI.LPX_FUNCTIONS) {
    const src = f.toString();
    assert.ok(!/[`\\]|\$\{/.test(src), f.name + ' has a banned character');
    assert.ok(!/addListener|addEventListener\('change'|innerWidth|max-width|matchMedia/.test(src), f.name + ' reads the width or listens');
  }
  assert.equal((UI.LPX_CSS.match(/@media \(max-width: 760px\)/g) || []).length, 1, 'exactly one 760px block');
});

test('2b every page script passes node --check after extraction', () => {
  for (const mode of ['preview', 'on']) {
    const html = page(mode);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpx-'));
    let n = 0;
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      const f = path.join(dir, `s${n++}.js`);
      fs.writeFileSync(f, m[1]);
      execFileSync(process.execPath, ['--check', f]);
    }
    assert.ok(n >= 1);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── pure lpx functions ──
const row = (o) => ({ id: '1', name: 'A', createdAt: '2026-12-05T15:00:00Z', createdDay: '2026-12-05', home: 'none', phase: 'new', owner: '', source: '', service: '', ...o });

test('2b lpxRange: the date-bar ranges on Toronto days', () => {
  assert.deepEqual(UI.lpxRange('all', '2026-12-19'), { from: '', to: '' });
  assert.deepEqual(UI.lpxRange('month', '2026-12-19'), { from: '2026-12-01', to: '2026-12-19' });
  assert.deepEqual(UI.lpxRange('last', '2026-01-19'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(UI.lpxRange('last3', '2026-02-10'), { from: '2025-12-01', to: '2026-02-10' });
  assert.deepEqual(UI.lpxRange('ytd', '2026-12-19'), { from: '2026-01-01', to: '2026-12-19' });
  assert.deepEqual(UI.lpxRange('pick', '2026-12-19', '2026-11'), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(UI.lpxRange('custom', '2026-12-19', '', '2026-11-03', ''), { from: '2026-11-03', to: '' });
});

test('2b counts: open only in the strip and count line, the strip adds up, test records never counted, tabs follow the date bar only', () => {
  const rows = [row({ id: '1' }), row({ id: '2', phase: 'invite', home: 'urgent-ready', owner: 'Melanie' }), row({ id: '3', phase: 'expired', home: 'not-wanted' }),
    row({ id: '4', phase: 'odd' }), row({ id: '5', test: true }), row({ id: '6', home: 'closed' }), row({ id: '7', phase: 'reminder1', overdue: true, heldBy: 'review', home: 'urgent-unclear' }),
    row({ id: '8', createdDay: '2026-10-01' })];
  const all = { from: '', to: '' };
  const sc = UI.lpxStageCounts(rows, all);
  assert.equal(Object.values(sc).reduce((a, b) => a + b, 0), UI.lpxOpenCount(rows, all));
  assert.equal(sc.other, 1);
  assert.equal(UI.lpxOpenCount(rows, all), 5);
  const tc = UI.lpxTabCounts(rows, all, { signedIn: true, rosterName: 'melanie ' }, [['2026-12-01', 'b'], ['2026-12-02', 'c']]);
  assert.equal(tc.all, 6, 'all = not closed, incl. Not Wanted, no tests');
  assert.equal(tc.my, 1); assert.equal(tc.noresp, 1); assert.equal(tc.overdue, 1); assert.equal(tc.review, 1); assert.equal(tc.closed, 1); assert.equal(tc.booked, 2, 'Booked includes consulted (owner 12-19)');
  assert.equal(UI.lpxTabCounts(rows, all, { signedIn: false, rosterName: '' }, []).my, 0);
  assert.equal(UI.lpxOpenCount(rows, UI.lpxRange('month', '2026-12-19')), 4);
  assert.deepEqual(UI.lpxOffCounts([['2026-11-20', 'b'], ['2026-12-02', 'c']], UI.lpxRange('month', '2026-12-19')), { b: 1, c: 1 }, 'consulted also counts as booked');
});

test('2b the count line (WORDS 1)', () => {
  assert.equal(UI.lpxCountLine(42, 'month', {}, W), '42 open leads · added this month');
  assert.equal(UI.lpxCountLine(1, 'all', {}, W), '1 open lead · all dates');
});

test('2b filters (one choice each), search, sort newest first, groups with heading rows and pages of 20', () => {
  const rows = Array.from({ length: 45 }, (_, i) => row({ id: String(i + 1), createdAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T15:00:00Z`, owner: i % 3 ? 'Melanie' : '', name: 'P' + i }));
  assert.equal(UI.lpxFilter(rows, { owner: '-' }).length, 15);
  assert.equal(UI.lpxFilter(rows, { owner: 'Melanie' }).length, 30);
  assert.equal(UI.lpxSearch(rows, 'p4', []).length, 6);
  assert.equal(UI.lpxSearch(rows, 'nobody', ['7']).length, 1);
  const sorted = UI.lpxSort(rows, 'received', -1);
  assert.ok(sorted[0].createdAt >= sorted[1].createdAt);
  const g = UI.lpxGroup(sorted, 'owner', (by, k) => k || 'No owner');
  const p1 = UI.lpxPage(g, 1);
  assert.equal(p1.items.filter((x) => !x.head).length, 20);
  assert.equal(p1.items[0].head, true);
  assert.equal(p1.items[0].total, g[0].rows.length);
  assert.equal(p1.pages, 3);
  assert.equal(UI.lpxPage(g, 3).items.filter((x) => !x.head).length, 5);
});

test('2b row labels: 24 h only from 1 Dec and after 24 hours, match number, follow-up, cancelled, test, held reason words', () => {
  const now = Date.parse('2026-12-07T15:30:00Z');
  const b = (o) => UI.lpxBadges(row(o), '2026-12-07', now, W).map((x) => x.text);
  assert.deepEqual(b({ nr24c: true, createdAt: '2026-12-05T15:00:00Z' }), ['Not reviewed in 24 h']);
  assert.deepEqual(b({ nr24c: true, createdAt: '2026-12-07T15:00:00Z' }), []);
  assert.deepEqual(b({ matchN: 2 }), ['Possible match (2)']);
  assert.deepEqual(b({ followUpDay: '2026-12-07' }), ['Follow-up today']);
  assert.deepEqual(b({ followUpDay: '2026-12-06' }), ['Follow-up date passed']);
  assert.deepEqual(b({ bookingStatus: 'Cancelled' }), ['Consultation cancelled']);
  assert.deepEqual(b({ test: true }), ['Test']);
  assert.deepEqual(b({ heldBy: 'review', heldWhy: ['dl:2027-01-02', 'crit'] }), ['Review needed: Deadline date 2 Jan 2027']);
  assert.deepEqual(b({ heldBy: 'review', heldWhy: ['el'] }), ['Review needed: CBSA/IRCC letter']);
});

test('2c saved views: names escaped as text, unknown values dropped, 13th refused, unreadable = none', () => {
  const v = UI.lpxViewClean({ name: '<b>Mine</b>', tab: 'nope', f: { owner: 'Gone', stage: 'new' }, group: 'x', cols: ['lead', 'email', 'junk'] }, { owner: ['Melanie'], stage: ['new'] });
  assert.equal(v.name, 'bMine/b');
  assert.equal(v.tab, 'all'); assert.equal(v.f.owner, ''); assert.equal(v.f.stage, 'new'); assert.equal(v.dropped, true);
  assert.deepEqual(v.cols, ['lead', 'email']);
  let lists = {};
  for (let i = 0; i < 12; i++) { const r = UI.lpxViewsAdd(lists, 'abc', { name: 'V' + i }); assert.equal(r.ok, true); lists = r.lists; }
  assert.deepEqual(UI.lpxViewsAdd(lists, 'abc', { name: 'V13' }), { ok: false, why: 'full' });
  assert.equal(UI.lpxViewsAdd(lists, 'team', { name: 'x'.repeat(41) }).why, 'long');
  assert.equal(UI.lpxViewsRead('{bad'), null);
  assert.deepEqual(UI.lpxViewsRead(null), {});
  assert.equal(UI.lpxEsc('<img onerror=x>'), '&lt;img onerror=x&gt;');
});

test('2d ticks keep seen and ownerSeen from the moment of the tick; a lead that left the list stays ticked and is counted', () => {
  let t = UI.lpxTick({}, row({ id: '9', planRev: 3, owner: 'Melanie' }), true);
  t = UI.lpxTick(t, row({ id: '9', planRev: 4, owner: 'Gauri' }), true);
  assert.deepEqual(t['9'], { seen: 3, ownerSeen: 'Melanie' });
  assert.equal(UI.lpxTicksGone(t, [row({ id: '1' })]), 1);
  assert.deepEqual(UI.lpxTick(t, row({ id: '9' }), false), {});
});

test('step 3: the panel, the single classify and the bulk bar are on the page; the board is not', () => {
  const html = page('on');
  for (const good of ['/api/leads-portal/classify', '/api/leads-portal/panel/', 'function lcOpen', 'function lppOpen', 'id="lpp"', 'id="lc"',
    '/api/leads-portal/bulk', 'function lpbStart', 'id="lpb-owner"', 'id="lpb-next"', 'id="lpb-classify"', 'id="lpb-status"']) assert.ok(html.includes(good), good);
  for (const bad of ['lbk', '/api/leads-portal/undo', '/api/leads-portal/board']) assert.ok(!html.includes(bad), bad);
});

test('2b Engine Controls: off = no line; preview = one line with a count, never an email', () => {
  const E = require('../src/routes/adminEngines');
  LB.withEnv({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, () => assert.ok(!E.buildEnginesHTML().includes('leads-new-look-line')));
  LB.withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on', LEADS_NEW_LOOK_VIEWERS: 'faran@example.com' }, () => {
    const h = E.buildEnginesHTML();
    assert.equal((h.match(/id="leads-new-look-line"/g) || []).length, 1);
    assert.ok(h.includes('1 listed people see it'));
    assert.ok(!h.includes('faran@example.com'));
  });
});

test('2b the page script runs: load, render every tab, group, page, tick, contacts and the sign-in-lapsed line (stub DOM)', async () => {
  const vm = require('vm');
  const W2 = require('../config/leadsPortalWords');
  const els = {};
  const el = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', value: '', checked: false, style: { display: '' }, className: '', getAttribute: () => null });
  const calls = [];
  const answer = { v: 1, today: '2026-12-07', close: true, r3: false, me: { signedIn: true, rosterName: 'Melanie', onRoster: true, viewsKey: 'abcdef0123', bin: true },
    offList: { known: true, since: '2026-11-10', rows: [['2026-12-01', 'b']] },
    leads: [row({ id: '1', owner: 'Melanie', nr24c: true, matchN: 1, status: { key: 'remark', label: 'Remark', at: 1, by: 'M' }, planRev: 1 }), row({ id: '2', home: 'closed', test: true })] };
  let fetchAnswer = { status: 200, json: answer };
  const store = {};
  const ctx = {
    window: { TDOT_DEL_SVG: '<svg></svg>', location: {}, alert() {}, confirm: () => true, prompt: () => 'My view', addEventListener() {} },
    document: { getElementById: el, querySelectorAll: () => [], createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
    sessionStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    getKey: () => 'k', setTimeout: (f) => f(), clearTimeout() {}, encodeURIComponent, Date, JSON, Object, Array, String, Number, Math,
    fetch: (u, o) => { calls.push(u); const a = fetchAnswer; return Promise.resolve({ ok: a.status === 200, status: a.status, json: () => Promise.resolve(u.includes('contacts') ? { contacts: { 1: { email: 'e', phone: 'p' } } } : a.json), headers: { get: () => '' } }); },
  };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W2, cat: require('../config/leadCategoryWords').DEMO, catOrder: require('../config/leadCategoryWords').ORDER, next: {} }), ctx);
  vm.runInContext('lpxStart()', ctx);
  await new Promise((r) => setImmediate(r));
  assert.match(els['lpx-count'].innerHTML.replace(/<[^>]+>/g, ''), /^1 open lead · all dates$/);   // the number is bold (demo look, 12-21)
  assert.ok(els['lpx-count'].innerHTML.startsWith('<b>1</b>'));
  assert.ok(els['lpx-body'].innerHTML.includes('Not reviewed in 24 h'));
  for (const t of ['all', 'none', 'my', 'noresp', 'overdue', 'review', 'closed', 'urgent-ready']) vm.runInContext(`lpxSetTab(${JSON.stringify(t)})`, ctx);
  vm.runInContext("LPX.st.group='owner'; LPX.st.cols=DEFAULT_COLS.concat(['email','phone','country','remark']); lpxSetTab('all'); lpxSaveView(); lpxOpenView(0); lpxClear()", ctx);
  await new Promise((r) => setImmediate(r));
  assert.ok(calls.some((u) => u === '/api/leads-portal/contacts'));
  assert.ok(JSON.parse(store.tdot_leadsp_views_v1).abcdef0123[0].name === 'My view');
  assert.deepEqual(Object.keys(store).sort(), ['tdot_leadsp_views_v1', 'tdot_list_leadsp_v1']);
  // the sign-in lapsed in preview: one line, no second call
  fetchAnswer = { status: 404, json: {} };
  ctx.LPX.data = null;
  const before = calls.length;
  vm.runInContext('lpxLoad()', ctx);
  await new Promise((r) => setImmediate(r));
  assert.ok(els['lpx-lapsed'].innerHTML.includes('Your Monday sign-in has ended.'));
  vm.runInContext('lpxLoad()', ctx);
  assert.equal(calls.length, before + 1, 'never retries');
});

test('demo look (12-21): avatars, source chips, arrival time, month list, bold count, folded groups', () => {
  assert.equal(UI.lpxInitials('asha  rani kumar'), 'AR');
  assert.equal(UI.lpxInitials('  '), '?');
  assert.equal(UI.lpxInitials('1st Floor'), 'F');
  assert.ok(UI.lpxAvatar('Asha Rani', 'lg').includes('class="lpx-av lg"') && UI.lpxAvatar('Asha Rani', 'lg').includes('>AR<'));
  assert.ok(UI.lpxAvatar('', 'sm').includes('lpx-av empty sm'));
  assert.equal(UI.lpxAvatar('Asha Rani'), UI.lpxAvatar('Asha Rani'), 'same name, same colour');
  assert.ok(UI.LPX_AV.some((c) => UI.lpxAvatar('Melanie').includes('--c:' + c)));
  const W = require('../config/leadsPortalWords');
  assert.ok(UI.lpxSrcChip('Website', W).includes('--c:#3b6fe0') && UI.lpxSrcChip('Website', W).includes('>Website</span>'));
  assert.ok(UI.lpxSrcChip('Employee Referral', W).includes('#b8862b'));
  assert.ok(UI.lpxSrcChip('', W).includes('#a3a3a3') && UI.lpxSrcChip('', W).includes(W.NO_SOURCE));
  assert.ok(UI.lpxSrcChip('<b>', W).includes('&lt;b&gt;'));
  assert.match(UI.lpxTimeWords('2026-12-05T15:05:00Z'), /^10:05/);
  assert.equal(UI.lpxTimeWords('2026-12-05'), '');
  assert.equal(UI.lpxTimeWords('nonsense value'), '');
  assert.deepEqual(UI.lpxMonthList('2026-02-10').slice(0, 3), ['2026-02', '2026-01', '2025-12']);
  assert.equal(UI.lpxMonthList('2026-02-10').length, 12);
  assert.equal(UI.lpxPct(1, 3), '33%');
  assert.equal(UI.lpxPct(0, 0), '0%');
  assert.equal(UI.lpxCountHtml(12, 'all', { from: '', to: '' }, W, ''), '<b>12</b> open leads · all dates');
  const rows = Array.from({ length: 30 }, (_, i) => row({ id: String(i + 1), owner: i < 25 ? 'A' : 'B' }));
  const g = UI.lpxGroup(rows, 'owner', (by, k) => k || 'No owner');
  const p = UI.lpxPage(g, 1, { A: true });
  assert.equal(p.total, 5, 'a folded group leaves the pages');
  assert.deepEqual(p.items.filter((x) => x.head).map((x) => [x.key, !!x.folded, x.total]), [['A', true, 25], ['B', false, 5]]);
  assert.equal(UI.lpxPage(g, 1, { A: true, B: true }).items.length, 2, 'every group folded: the two headings stay');
  assert.equal(UI.lpxPage(g, 2, {}).items.filter((x) => !x.head).length, 10, 'nothing folded: as before');
});
