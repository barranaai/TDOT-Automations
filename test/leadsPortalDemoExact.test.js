'use strict';
/**
 * The new Leads page made like the demo (exact-demo plan steps 1-4; owner 12-21 'approve all ★'): the side panel's
 * server-only facts, the demo's words and left menu, the board opening on Stage with the demo's booking summary, the
 * dashboard's Lead sources table and Lead list button, and the side panel's read-only demo sections. Offline: nothing
 * reaches Monday (test/helpers/noNetwork.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const LB = require('./helpers/leadListBoard');
const W0 = require('../config/leadsPortalWords');
const CW = require('../config/leadCategoryWords');
const G = require('../src/services/leadsNewLook');
const UI = require('../src/routes/leadsPortalUi');
const PUI = require('../src/routes/leadsPortalPanelUi');
const KUI = require('../src/routes/leadsPortalBoardUi');
const DUI = require('../src/routes/leadsPortalDashUi');
const SUI = require('../src/routes/leadsPortalSideUi');
const DS = require('../src/services/leadsPortalDash');
const Panel = require('../src/services/leadsPortalPanel');

const W = SUI.demoWords(W0);
const FACT_IDS = ['dropdown_mm442s1v', 'text_mm47weke', 'text_mm47kbn4', 'color_mm47jfqq', 'long_text_mm47qydq', 'text_mma8dv97'];   // + Marketing consent (group 3)

// ── step 1: the five facts, server only ──

test('step 1: extraFactColumns() is [] unless the page can show; then the five Lead Board columns', () => {
  LB.withEnv({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' }, () => assert.deepEqual(G.extraFactColumns(), []));
  LB.withEnv({ LEADS_NEW_LOOK: 'off', LEAD_QUALIFY: 'on' }, () => assert.deepEqual(G.extraFactColumns(), []));
  LB.withEnv({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: null }, () => assert.deepEqual(G.extraFactColumns(), []));
  LB.withEnv({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' }, () => assert.deepEqual(G.extraFactColumns(), FACT_IDS));
  assert.deepEqual([...G.FACT_KEYS], ['preferredContact', 'consentsAt', 'aiTierOpinion', 'aiDisagrees', 'priorityReasons', 'marketingConsent']);
  assert.deepEqual(G.extraBoardColumns.length, 0, 'the existing gate is unchanged');
});

test('step 1: the board read asks for the five columns only while the page can show; they sit on a symbol, never in the row keys or JSON', async () => {
  const api = require('../src/services/mondayApi');
  const s = require('../src/services/leadSnapshot');
  const item = { id: '9', name: 'P', created_at: '2026-12-01T10:00:00Z', column_values: [
    { id: 'text_mm44nc3t', text: 'India', value: '"India"' }, { id: 'color_mm47sncc', text: 'No', value: null },
    { id: 'dropdown_mm442s1v', text: 'WhatsApp', value: null }, { id: 'text_mm47weke', text: '2026-12-01 09:00 SECRET-CONSENT', value: '"x"' },
    { id: 'text_mm47kbn4', text: 'Standard', value: '"Standard"' }, { id: 'color_mm47jfqq', text: 'Yes', value: '{"index":1}' },
    { id: 'long_text_mm47qydq', text: 'Permit expires soon', value: null }, { id: 'text_mma8dv97', text: 'Opted in · Email · Website form · 2026-12-01 09:00 · wording v1', value: null }] };
  const queries = [];
  const read = (env) => LB.withEnv(env, async () => {
    const keep = api.query;
    api.query = async (t) => {
      queries.push(t);
      const it = JSON.parse(JSON.stringify(item));
      it.column_values = it.column_values.filter((c) => t.includes('"' + c.id + '"'));
      return { boards: [{ items_page: { cursor: null, items: [it] } }] };
    };
    try { return (await s.io.fetchLeads())[0]; } finally { api.query = keep; }
  });
  const off = await read({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' });
  const on = await read({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' });
  assert.equal(queries.length, 2, 'one read each: 0 extra calls');
  for (const id of FACT_IDS) { assert.ok(!queries[0].includes('"' + id + '"'), 'off: ' + id); assert.equal(queries[1].split('"' + id + '"').length, 2, 'on: ' + id + ' once'); }
  assert.deepEqual(Object.keys(on), Object.keys(off), 'the same row keys');
  assert.equal(off[s.FACTS], undefined);
  assert.deepEqual({ ...on[s.FACTS] }, { preferredContact: 'WhatsApp', consentsAt: '2026-12-01 09:00 SECRET-CONSENT', aiTierOpinion: 'Standard', aiDisagrees: 'Yes', priorityReasons: 'Permit expires soon', marketingConsent: 'Opted in · Email · Website form · 2026-12-01 09:00 · wording v1' });
  assert.ok(!JSON.stringify(on).includes('SECRET-CONSENT'), 'never in the row JSON');
  assert.ok(!s.SNAPSHOT_KEYS.includes('consentsAt') && !s.SNAPSHOT_KEYS.includes('preferredContact'));
});

// ── step 4 data: the demo sections from the copy ──

const lead = (o) => ({ id: '7', createdAt: '2026-12-01T14:00:00Z', priority: 'High', leadPlan: '', ...o });

test('step 4 data: the five journey steps, first human action, suggestion (7A + 7B), webinar since, payment kind only, consent', () => {
  const R = require('../src/services/leadPlanRules');
  const plan = { f: { by: 'Gauri', at: '2026-12-01T16:30:00Z' } };
  const d = Panel.demoOf({
    row: { id: '7', source: 'Website', home: 'urgent-ready', createdAt: '2026-12-01T14:00:00Z' },
    lead: lead({ webinar: 'Yes', webinarAt: '2026-12-10T15:00:00Z', currentStatus: 'Visitor', statusExpiry: '2027-01-02', whatDoYouWant: 'Work permit',
      bookingStatus: 'Booked', bookedSlot: '2026-12-12 10:00', retainerSent: '2026-12-14',
      consultPayment: JSON.stringify({ kind: 'cash', amountCents: 30000, on: '2026-12-12', reference: 'REF-SECRET', note: 'NOTE-SECRET', by: 'Mel' }) }),
    plan, facts: { preferredContact: 'Email', consentsAt: '2026-12-01', aiTierOpinion: 'Urgent', aiDisagrees: 'Yes', priorityReasons: 'Deadline soon' },
    place: { insideCanada: 'Yes' },
  });
  assert.deepEqual(d.steps.map((x) => x.key), ['enquiry', 'assessment', 'consultation', 'followup', 'retainer']);
  assert.equal(d.steps[1].done, true); assert.equal(d.steps[1].cat, 'urgent-ready');
  assert.equal(d.steps[2].state, 'booked'); assert.equal(d.steps[4].state, 'sent');
  assert.equal(d.firstAction.ms, 2.5 * 3600 * 1000);
  assert.deepEqual(d.suggestion, { urgency: 'urgent', label: R.URGENCY.urgent, priority: 'High', reasons: 'Deadline soon', ai: 'Urgent', pick: 'urgent-unclear' });
  assert.deepEqual(d.webinar, { since: '2026-12-10' });
  assert.deepEqual(d.payment, { kind: 'cash', label: 'Cash', day: '2026-12-12' });
  assert.ok(!JSON.stringify(d).match(/REF-SECRET|NOTE-SECRET|30000|Mel/), 'never the amount, reference, note or who');
  assert.deepEqual(d.consent, { website: '2026-12-01', notWanted: false, newsletter: false, marketing: { status: 'Not asked', known: false, channel: '', source: '', at: '', day: '' }, canChange: false });   // + group 3: no column value = Not asked
  assert.equal(d.inCanada, 'yes'); assert.equal(d.preferred, 'Email');
  // 7B: the AI's view only when it disagrees; Medium = standard, nothing pre-picked; no first save = no assessment
  const s2 = Panel.demoOf({ row: { id: '8', home: 'none' }, lead: lead({ priority: 'Medium' }), plan: null, facts: { aiTierOpinion: 'Urgent', aiDisagrees: 'No' } });
  assert.equal(s2.suggestion.ai, ''); assert.equal(s2.suggestion.urgency, 'standard'); assert.equal(s2.suggestion.pick, '');
  assert.equal(s2.firstAction, null); assert.equal(s2.steps[1].done, false); assert.equal(s2.webinar, null);
  assert.equal(Panel.demoOf({ row: { id: '9', home: 'none' }, lead: lead({ priority: '' }), plan: null }).suggestion.urgency, '');
});

test('step 4 data: "Webinar sent <day>" only from the loaded notes (the newest), never guessed', () => {
  const at = (body) => ({ at: '2026-12-11T10:00:00Z', by: 'x', body });
  assert.equal(Panel.webinarSentOf([at('📧 Webinar email sent to a@b.com on 2026-12-11.'), at('Webinar email sent to a@b.com on 2026-12-15 (again)'), at('other')]), '2026-12-15');
  assert.equal(Panel.webinarSentOf([at('nothing here')]), '');
  assert.equal(Panel.webinarSentOf(null), '');
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/leadsPortalRoutes.js'), 'utf8');
  assert.ok(src.includes('webinarSent: typeof panel.webinarSentOf'), 'the notes route adds it from the same notes');
});

// ── step 2: words and the left menu ──

test('step 2 words: the demo\'s words on this page only; builder words listed for approval; no banned word', () => {
  assert.equal(W.COLS.status, 'Latest note');
  assert.equal(W.MATCH, 'Possible duplicate'); assert.equal(W.NR24, 'deadline passed');
  assert.equal(W.COLS.category, 'Qualification'); assert.equal(W.SEARCH_PH, 'Search name, email, phone or ref');
  assert.equal(W0.MATCH, 'Possible match', 'the words file keeps today\'s words for everything else');
  const now = Date.parse('2026-12-07T15:30:00Z');
  const row = { id: '1', matchN: 2, nr24c: true, createdAt: '2026-12-05T15:00:00Z' };
  assert.deepEqual(UI.lpxBadges(row, '2026-12-07', now, W).map((x) => x.text), ['deadline passed', '3 enquiries', 'Possible duplicate']);   // group 1a (12-21): the demo's N enquiries
  assert.deepEqual(UI.lpxBadges(row, '2026-12-07', now, W0).map((x) => x.text), ['Not reviewed in 24 h', 'Possible match (2)']);
  for (const k of W0.PENDING_APPROVAL) assert.ok(k.startsWith('DX_') && W0[k] !== undefined, k);
  for (const k of ['DX_LATEST_NOTE', 'DX_COMING_LATER', 'DX_LEAD_LIST', 'DX_SUGG_A', 'DX_WEBINAR_SINCE', 'DX_WEBINAR_SENT', 'DX_CONSENT_SRC']) assert.ok(!W0.PENDING_APPROVAL.includes(k) && typeof W0[k] === 'string', k);
  const all = JSON.stringify(Object.fromEntries(Object.entries(W0).filter(([k]) => k.startsWith('DX_')))).toLowerCase();
  for (const bad of ['credit', 'token', 'folder', 'account id']) assert.ok(!all.includes(bad), bad);
});

function page(mode) {
  return LB.withEnv({ LEADS_NEW_LOOK: mode, LEAD_QUALIFY: 'on' }, () => require('../src/routes/leadsPortalPage').buildLeadsPortalHTML());
}

test('step 2 menu: the demo\'s items and links; Campaigns greyed; Settings locked until an admin; website form only; no booking link', () => {
  const html = page('on');
  const side = html.slice(html.indexOf('<aside class="lps-side"'), html.indexOf('</aside>'));
  for (const w of ['Dashboard', 'Leads', 'Calendar', 'Marketing', 'Webinar Pipeline', 'Nurturing', 'Campaigns', 'Settings', 'TDOT Immigration', 'Website intake form', '· restricted', '· coming later']) assert.ok(side.includes(w), w);
  assert.ok(side.includes('href="/admin/consultations?from=leads&amp;list=booked" data-lps="calendar"'), 'Calendar = Consultations, Booked list');
  assert.ok(side.includes('href="/admin/engines" data-lps="settings" id="lps-settings" class="locked" aria-disabled="true"'));
  assert.ok(side.includes('<a href="/lead/new" target="_blank" rel="noopener">Website intake form</a>'));
  assert.ok(!/<a [^>]*>[^<]*<span class="ic" aria-hidden="true">✉/.test(side), 'Campaigns is not a link');
  assert.ok(!/href="\/book|token=|bookingToken/i.test(html), 'no client booking link');
  assert.ok(html.includes('lpdStart(); lpcStart(); lpwStart(); lpnStart(); lpsStart();'));   // groups 2a/2b: the Calendar and Webinar Pipeline views start between them
  for (const src of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])) assert.doesNotThrow(() => new vm.Script(src));
  const last = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lps-')), 'page.js');
  fs.writeFileSync(f, last);
  execFileSync(process.execPath, ['--check', f]);
});

test('step 2 menu functions: current item and counts are pure; the inline-script rules hold; one 860px block', () => {
  for (const f of SUI.LPS_FUNCTIONS) {
    const t = f.toString();
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'innerWidth', 'max-width', 'matchMedia', 'fetch(']) assert.ok(!t.includes(bad), f.name + ' has ' + bad);
    assert.ok(!/'[A-Z][a-z]+ [a-z]+/.test(t), f.name + ' has a sentence outside the words file');
  }
  assert.equal((SUI.LPS_CSS.match(/@media/g) || []).length, 1);
  assert.equal(SUI.lpsCurrent(true, null, 'all'), 'dashboard');
  assert.equal(SUI.lpsCurrent(false, { lps: 'webinar' }, 'all'), 'webinar');
  assert.equal(SUI.lpsCurrent(false, null, 'future'), 'leads', 'the table on Future Potential is the Leads table (Nurturing is its own view)');
  assert.equal(SUI.lpsCurrent(false, { ids: [] }, 'future'), 'leads', 'a dashboard drill-down is the Leads table');
  const ctx = { lpxInTab: (r, t) => t === 'none' && r.home === 'none' };
  vm.createContext(ctx);
  vm.runInContext(SUI.lpsIsWebinar.toString() + '\n' + SUI.lpsCounts.toString(), ctx);
  ctx.__rows = [{ home: 'none' }, { home: 'none', test: true }, { home: 'future', webinar: 'Yes' }, { home: 'closed', webinar: 'Yes' }];
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(lpsCounts(__rows, {}))', ctx)), { un: 1, web: 1 });
  // the real list row carries webinar: true (consultantPortalService loadLeadsQueue), never 'Yes'
  ctx.__rows = [{ home: 'future', webinar: true }, { home: 'none', webinar: false }, { home: 'none', outcome: 'Webinar' }, { home: 'closed', webinar: true }, { home: 'future', webinar: true, test: true }];
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(lpsCounts(__rows, {}))', ctx)), { un: 2, web: 2 });
  assert.equal(SUI.lpsIsWebinar({ webinar: false, outcome: 'Retain' }), false);
});

// ── step 3: board and dashboard ──

test('step 3 board: opens on Stage (choice 8A), Category still offered; the card always carries the demo\'s booking summary', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/leadsPortalBoardUi.js'), 'utf8');
  assert.ok(src.includes("LPX.board = { on: false, by: 'stage',"));
  const by = KUI.byHtml((v) => String(v), W);
  assert.ok(by.indexOf('value="stage" selected') > 0 && by.indexOf('value="stage"') < by.indexOf('value="category"'));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: {} }), ctx);
  vm.runInContext(KUI.buildLpkScript(), ctx);
  ctx.__W = W; ctx.__W0 = W0;
  const b = (r, w) => vm.runInContext('lpkBooking(' + JSON.stringify(r) + ', ' + (w || '__W') + ')', ctx);
  assert.ok(b({ phase: 'new' }).includes('>Not invited<'));
  assert.ok(b({ phase: 'reminder1' }).includes('>Invited<'));
  assert.ok(b({ phase: 'expired' }).includes('>Invite expired<'));
  assert.ok(b({ bookingStatus: 'Booked', phase: 'invite' }).includes('>Consult · Booked<'));
  // the list row says 'Not Yet' when there is no booking (loadLeadsQueue): never "Consult · Not Yet"
  assert.ok(b({ bookingStatus: 'Not Yet', phase: 'new' }).includes('>Not invited<'));
  assert.ok(b({ bookingStatus: 'Not Yet', phase: 'reminder2' }).includes('>Invited<'));
  assert.ok(b({ bookingStatus: 'Not Yet', phase: 'expired' }).includes('>Invite expired<'));
  assert.equal(b({ bookingStatus: 'Cancelled' }), '', 'the red row label says it');
  const plain = Object.fromEntries(Object.entries(W0).filter(([k]) => k !== 'DX_BOOKING'));
  ctx.__P = plain;
  assert.ok(b({ bookingStatus: 'Booked' }, '__P').includes('>Booked<'), 'without the demo words: today\'s pill');
  assert.equal(b({ phase: 'new' }, '__P'), '');
});

test('step 3 dashboard: Lead sources per channel — leads, % of leads, unique people (same email or phone), booked or consulted, booking rate', () => {
  const row = (o) => ({ id: '1', createdDay: '2026-12-05', home: 'none', phase: 'new', owner: '', source: '', service: '', overdue: false, test: false, ...o });
  const rows = [row({ id: '1', source: 'Website' }), row({ id: '2', source: 'Website' }), row({ id: '3', source: 'Website' }), row({ id: '4', source: 'Phone' })];
  const people = DS.peopleOf([
    { id: '1', email: 'A@x.com ', phone: '' }, { id: '2', email: 'a@x.com', phone: '416 555 0100' }, { id: '3', email: '', phone: '+1 (416) 555-0100' },
    { id: '4', email: 'b@x.com', phone: '' }, { id: '5', email: 'b@x.com', test: true }]);
  assert.equal(people.get('1'), people.get('3'), 'joined through a shared email and a shared phone');
  assert.notEqual(people.get('4'), people.get('5'), 'a test record is its own person');
  const booked = [{ id: '1', day: '2026-12-06', kind: 'b', onList: true, source: 'Website' }, { id: '9', day: '2026-12-06', kind: 'c', onList: false, source: 'Phone' }];
  const d = DS.dashOf({ rows, booked, people, range: DS.rangeOf({ p: 'custom', start: '2026-12-01', end: '2026-12-07' }, '2026-12-21', ''), r3: false });
  assert.deepEqual(d.tables.sources, [{ key: 'website', n: 3, people: 1, booked: 1, rate: 33 }, { key: 'phone', n: 1, people: 1, booked: 1, rate: 50 }]);
  assert.ok(!JSON.stringify(d).includes('a@x.com'), 'only counts leave the server');
  const unknown = DS.dashOf({ rows, booked: null, range: DS.rangeOf({ p: 'custom', start: '2026-12-01', end: '2026-12-07' }, '2026-12-21', ''), r3: false });
  assert.deepEqual(unknown.tables.sources[0], { key: 'website', n: 3, people: 3, booked: null, rate: null }, 'not counted: — (and each lead its own person without the map)');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: {} }), ctx);
  vm.runInContext(DUI.buildLpdScript(), ctx);
  ctx.__d = d;
  const T = JSON.parse(vm.runInContext('JSON.stringify(lpdTables(__d, LPX.W, LPX.CAT))', ctx));
  assert.deepEqual(T.sources.head, ['Channel', 'Leads', '% of leads', 'Unique people', 'Booked or consulted', 'Booking rate']);
  assert.equal(T.sources.title, 'Lead sources');
  assert.deepEqual(T.sources.rows[0], [W.DB_CH.website, 3, '75%', 1, '1', '33%']);
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(lpdTabsOf(LPX.W))', ctx)), ['sources', 'stages', 'qual', 'services', 'team'], 'Lead sources first, as the demo');
  const html = DUI.lpdHtml((v) => String(v), W);
  assert.ok(html.includes('id="lpd-list"') && html.includes('⤓ Lead list'), 'the Lead list button (the existing export)');
  const src = DUI.LPD_FUNCTIONS.map((f) => f.toString()).join('\n');
  assert.ok(src.includes('lpxExport(ids)'), 'the existing Excel export, no new route');
});

// ── step 4 look: the side panel in the demo's layout (fake DOM) ──

function panelWorld(lead, opts) {
  const els = {};
  const mk = (id) => ({ id, style: {}, innerHTML: '', textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } });
  const document = { getElementById: (id) => (id === 'lpp-body' ? (els[id] = els[id] || mk(id)) : null), querySelectorAll: () => [], activeElement: null };
  const ctx = { document, window: {}, Date, JSON, Object, Array, String, Number, Math, encodeURIComponent, RegExp, Intl, getKey: () => 'k' };
  vm.createContext(ctx);
  vm.runInContext(UI.buildLpxScript({ words: W, cat: CW.DEMO, catOrder: CW.ORDER, next: { getinfo: 'Get information' } }), ctx);
  vm.runInContext(PUI.buildLppScript(), ctx);
  ctx.LPX.data = { today: '2026-12-21', me: { signedIn: !!(opts && opts.signedIn) }, leads: [{ id: lead.id, home: lead.home, outcome: lead.outcomeRow || '' }] };
  ctx.LPX.panel = { lead, options: { owners: [], remarks: [], sources: [] } };
  ctx.LPX.panelTab = (opts && opts.tab) || 'overview';
  if (opts && opts.sent) ctx.LPX.panelSent = { [lead.id]: opts.sent };
  vm.runInContext('lppDraw()', ctx);
  return els['lpp-body'].innerHTML;
}
const sampleLead = (o) => ({
  id: '7', name: 'Asha Rani', home: 'none', open: true, closed: false, createdDay: '2026-12-01', createdAt: '2026-12-01T14:00:00Z', owner: 'Melanie', overdue: false,
  facts: { service: 'Work Permit', source: 'Website', referredBy: '', country: 'India' }, contact: null,
  plan: { ok: true, next: 'getinfo', due: '2026-12-22', reason: null, nextChoices: [] },
  invites: { invite: '2026-12-02', r1: '2026-12-04' }, booking: {}, dates: { created: '2026-12-01' }, lastRemark: null,
  matches: [{ id: '5', name: 'A. Rani', type: 'lead', by: 'email', link: '/admin/lead/5' }],
  journey: [], heldBy: '', heldWhy: [],
  demo: Panel.demoOf({ row: { id: '7', source: 'Website', home: 'none' }, lead: { id: '7', createdAt: '2026-12-01T14:00:00Z', priority: 'High', webinar: 'Yes', webinarAt: '2026-12-10T15:00:00Z', whatDoYouWant: 'Work permit' },
    plan: null, facts: { preferredContact: 'Email', consentsAt: '2026-12-01', aiTierOpinion: 'Urgent and Ready', aiDisagrees: 'Yes', priorityReasons: 'Permit ends soon' }, place: { insideCanada: 'No' } }),
  ...o,
});

test('step 4 look: header line, the demo\'s journey and five tabs, duplicate notes, the two cards, Tasks and Invitations', () => {
  const h = panelWorld(sampleLead());
  for (const w of ['India (outside Canada)', 'prefers Email', 'contact since', 'Enquiry', 'Team assessment', 'Not yet reviewed', 'Consultation', 'None yet', 'Follow-up', 'Signed retainer',
    'Enquiry &amp; actions', 'Activity timeline', 'Appointments &amp; payments', 'Communications', 'Consent &amp; preferences',
    'Possible duplicate: A. Rani — ', 'Enquiry 7', 'Service requested', 'What they asked', 'Work permit', 'Qualification &amp; ownership',
    'Suggested urgency: Urgent (from Priority)', '— not applied', 'Permit ends soon', 'The AI’s view:', 'Urgent and Ready', 'Review using this suggestion', 'data-pick="urgent-unclear"',
    'First human action', 'None yet', 'Automatic acknowledgements are not counted.', 'Webinar since 10 Dec 2026', 'Tasks', 'Get information', 'Invitations', 'Consultation invitation', 'Follow-ups:']) assert.ok(h.includes(w), w);
  assert.ok(!h.includes('Webinar sent'), 'the sent day only after Load notes');
  assert.ok(panelWorld(sampleLead(), { sent: '2026-12-11' }).includes('Webinar sent 11 Dec 2026'));
  const none = panelWorld(sampleLead({ matches: [], invites: {}, plan: { ok: true, next: '', due: '', reason: null, nextChoices: [] }, demo: { ...sampleLead().demo, webinar: null, suggestion: {} } }));
  for (const w of ['No tasks.', 'No invitations yet.', 'Not referred']) assert.ok(none.includes(w), w);
  assert.ok(!none.includes('Possible duplicate') && !none.includes('Review using this suggestion'));
});

test('step 4 look: Appointments & payments, Communications, Consent & preferences — read only, no amount', () => {
  const base = sampleLead({ booking: { status: 'Booked', slot: '2026-12-12 10:00', type: 'Virtual', consultant: 'Shafoli', outcome: '' }, dates: { created: '2026-12-01', retainerSent: '2026-12-14' } });
  base.demo = { ...base.demo, payment: { kind: 'cash', label: 'Cash', day: '2026-12-12' } };
  const a = panelWorld(base, { tab: 'appts' });
  for (const w of ['Appointments', 'When', 'Practitioner', '2026-12-12 10:00', 'Shafoli', 'Payments', 'Cash', 'Retainers', 'Sent for signature']) assert.ok(a.includes(w), w);
  const e = panelWorld(sampleLead(), { tab: 'appts' });
  for (const w of ['No appointments.', 'No payments.', 'No retainers.']) assert.ok(e.includes(w), w);
  assert.ok(panelWorld(sampleLead({ invites: {} }), { tab: 'comms' }).includes('No communications.'));
  const c = panelWorld(sampleLead(), { tab: 'consent' });
  for (const w of ['Enquiry handling', 'Permission to handle this enquiry:', '2026-12-01', W0.DX_CONSENT_SRC, 'Marketing permission', 'No marketing permission recorded']) assert.ok(c.includes(w), w);
  assert.ok(!/<input|<select|<textarea/.test(c), 'nothing to change on this tab');
});

test('step 4 panel functions: the inline-script rules hold; the pop-up pre-pick is only Urgent and Unclear', () => {
  for (const f of PUI.LPP_FUNCTIONS) {
    const t = f.toString();
    for (const bad of ['`', '${', '\\', "addEventListener('change'", 'innerWidth', 'max-width', 'matchMedia']) assert.ok(!t.includes(bad), f.name + ' has ' + bad);
  }
  assert.equal((PUI.LPP_CSS.match(/@media \(max-width: 760px\)/g) || []).length, 1);
  const lc = PUI.LPP_FUNCTIONS.find((f) => f.name === 'lcOpen').toString();
  assert.ok(lc.includes("pick = pick === 'urgent-unclear' && LPX.CATORDER.indexOf(pick) >= 0 ? pick : '';"));
  const ctx = { W: W0 }; vm.createContext(ctx);
  vm.runInContext(PUI.LPP_FUNCTIONS.find((f) => f.name === 'lppDur').toString(), ctx);
  assert.equal(vm.runInContext('lppDur(5 * 60000, W)', ctx), '5 min');
  assert.equal(vm.runInContext('lppDur(2.5 * 3600000, W)', ctx), '2.5 h');
  assert.equal(vm.runInContext('lppDur(72 * 3600000, W)', ctx), '3 days');
});
