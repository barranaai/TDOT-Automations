'use strict';

// Summary → Reporting: one name for one number (owner, 2026-12-07, item 12 = A). Labels only:
//   - the row step "Retained" is "Signed" — the same number as the card "Retainers signed";
//   - the line under the row starts "Signed: …"; the counting-change note says "signed retainers now include walk-ins";
//   - the chart "Retainers signed — where they came from": legend "From a lead turned into a direct retainer"
//     (the words the line under the row already uses), tooltip "Signed in the month: ", its screen-reader labels;
//   - the 12-month line is called "Signed", and its note and screen-reader label say so;
//   - the card "Consultation revenue" is "Consultation fees".
// Pinned here: every new text on the base page, with the week part on and with every part on; for a month, a week and
// All time; nothing in the Reporting section still says "Retained" or "revenue"; the numbers drawn are the numbers of the
// answer, unchanged; the answer's field names (retained, retainedFrom, revenue) stay; the inline scripts still parse.
// Offline: the page's own code is run against a small fake page and a fake fetch. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const { computeKpis, computeTrend } = require('../src/services/kpiService');
const dash = require('../src/routes/adminDashboard');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportBreakdownsUi } = require('../src/routes/reportBreakdownsUi');
const { reportChecksUi } = require('../src/routes/reportChecksUi');
const { reportConsultantsUi } = require('../src/routes/reportConsultantsUi');

const NOW = Date.parse('2026-12-07T15:30:00Z');   // Mon 7 Dec 2026, 10:30 in Toronto

async function withEnvs(values, fn) {
  const names = Object.keys(values), old = {};
  for (const n of names) { old[n] = Object.prototype.hasOwnProperty.call(process.env, n) ? process.env[n] : undefined; if (values[n] === undefined) delete process.env[n]; else process.env[n] = values[n]; }
  try { return await fn(); } finally { for (const n of names) { if (old[n] === undefined) delete process.env[n]; else process.env[n] = old[n]; } }
}
function renderRoute(p) {
  const layer = dash.stack.find((l) => l.route && l.route.path === p);
  return new Promise((resolve) => layer.route.stack[0].handle({ query: {}, headers: {} }, { type: () => ({ send: resolve }) }));
}
const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);

const PAGES = [
  { name: 'base page (no part on)', reports: undefined, consultants: undefined },
  { name: 'week part on', reports: 'periods', consultants: undefined },
  { name: 'every part on', reports: 'periods,outcomes,breakdowns,checks', consultants: 'on' },
];
const pageOf = (pg) => withEnvs({ REPORTS: pg.reports, REPORT_CONSULTANTS: pg.consultants, REPORT_VIEWERS: pg.consultants ? 'viewer@example.test' : undefined }, () => renderRoute('/summary'));

/** The Reporting section of the served page: from its heading to the next section. */
const sectionOf = (html) => { const a = html.indexOf('id="reporting"'), b = html.indexOf('Action Required', a); assert.ok(a > 0 && b > a, 'the section is there'); return html.slice(a, b); };

/** The page's own Reporting code, run against a small fake page and a fake fetch. */
async function pageHarness(pg, answers = []) {
  const html = await pageOf(pg);
  const src = scriptsOf(html).find((s) => s.includes('function renderKpis('));
  const helpers = (src.includes('var RPP = ') ? 'var RPP = (' + reportPeriodsUi.toString() + ')();\n' : '') + (src.includes('var RPO = ') ? 'var RPO = (' + reportOutcomesUi.toString() + ')();\n' : '')
    + (src.includes('var RPB = ') ? 'var RPB = (' + reportBreakdownsUi.toString() + ')();\n' : '') + (src.includes('var RPC = ') ? 'var RPC = (' + reportChecksUi.toString() + ')();\n' : '')
    + (src.includes('var RPT = ') ? 'var RPT = (' + reportConsultantsUi.toString() + ')();\n' : '');
  const code = 'var _charts = {};\n' + helpers + src.slice(src.indexOf('/* ── Reporting: the monthly consultation'), src.indexOf('/* ── Render all'));
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false, attrs: {}, onchange: null,
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }, getContext() { return {}; } });
  const fetched = [], made = [];
  const queue = answers.slice();
  const sandbox = {
    document: { getElementById: el, querySelectorAll: () => [] },
    peekKey: () => 'made-up-key',
    escHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fetch: (url) => {
      fetched.push(String(url));
      if (String(url).startsWith('/admin/reports/consultants')) return Promise.resolve({ status: 404, ok: false, json: () => Promise.resolve({}) });
      const a = queue.length ? queue.shift() : { status: 200, body: {} };
      return Promise.resolve({ status: a.status, ok: a.status >= 200 && a.status < 300, json: () => Promise.resolve(a.body) });
    },
    Chart: function (ctx, cfg) { this.cfg = cfg; made.push(cfg); this.destroy = () => {}; },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(NOW) + '; };', sandbox);
  const settle = async () => { for (let i = 0; i < 16; i++) await new Promise((r) => setImmediate(r)); };
  return { html, src, sandbox, els, el, fetched, made, settle };
}

// A made-up board: November has 5 booked; 3 signed from a booking, 1 from a lead turned into a direct retainer and 2 walk-ins.
let seq = 0;
function rec({ day, booked = false, signed = '', paid = '', direct = false, from = '' }) {
  seq++;
  const r = { id: 8000 + seq, name: `Made Up ${seq}`, sourceChannel: direct ? 'Direct Retainer' : 'Website', createdAt: `${day}T15:00:00Z` };
  if (from) r.originalChannel = from;
  if (booked) Object.assign(r, { bookingStatus: 'Booked', bookedSlot: `${day} 11:00`, consultationHeld: day, meetingType: 'Virtual', assignedConsultant: 'Consultant A', squareConsultTxnId: `t${seq}` });
  if (signed) Object.assign(r, { retainerSent: signed, retainerSigned: signed, retainerFee: '1000' });
  if (paid) r.retainerPaid = paid;
  return r;
}
const BOARD = [
  rec({ day: '2026-11-03', booked: true, signed: '2026-11-10', paid: '2026-11-12' }),
  rec({ day: '2026-11-04', booked: true, signed: '2026-11-11' }),
  rec({ day: '2026-11-05', booked: true, signed: '2026-11-12' }),
  rec({ day: '2026-11-06', booked: true }),
  rec({ day: '2026-11-09', booked: true }),
  rec({ day: '2026-09-10', direct: true, from: 'Phone', signed: '2026-11-14' }),
  rec({ day: '2026-11-13', direct: true, signed: '2026-11-13' }),
  rec({ day: '2026-11-16', direct: true, signed: '2026-11-16' }),
  rec({ day: '2026-12-01', booked: true, signed: '2026-12-03' }),
  rec({ day: '2026-12-02', booked: true, signed: '2026-12-04', paid: '2026-12-05' }),
];
const kpisOf = (month, opts = {}) => JSON.parse(JSON.stringify({ ...computeKpis(BOARD, month, { now: NOW, ...opts }), months: ['2026-12', '2026-11'] }));

const OLD_WORDS = /Retained|retained now|Consultation revenue|converted lead/;
const card = (out, label) => { const m = new RegExp(`<div class="rp-label">${label}</div><div class="rp-num">([^<]*)</div>`).exec(out); return m ? m[1] : null; };
const step = (out, label) => { const m = new RegExp(`<div class="rp-n">([^<]*)</div><div class="rp-l">${label}</div>`).exec(out); return m ? m[1] : null; };
const splitLine = (out) => { const m = /<div class="rp-muted" style="margin:6px 0 0">(Signed: [^<]*)<\/div>/.exec(out); return m ? m[1] : null; };

test('the served Reporting section: new chart titles, notes and screen-reader labels, and no "Retained" or "revenue" left — on every state of the page', async () => {
  for (const pg of PAGES) {
    const html = await pageOf(pg);
    for (const s of scriptsOf(html)) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(html), `${pg.name}: no un-interpolated placeholder`);
    const sec = sectionOf(html);
    assert.ok(sec.includes('<div class="chart-title">Retainers signed — where they came from</div>'), `${pg.name}: chart title`);
    assert.ok(sec.includes('aria-label="Retainers signed each month, by where they came from"'), `${pg.name}: its screen-reader label before it is drawn`);
    assert.ok(sec.includes('aria-label="Leads, booked, consulted, signed and paid this month, month by month"'), `${pg.name}: the 12-month chart's label before it is drawn`);
    assert.ok(sec.includes('<div class="rp-chart-note">Leads, Booked, Consulted and Signed are the same numbers as the Leads → Paid row for each month.'), `${pg.name}: the 12-month note`);
    assert.ok(sec.includes("Each bar is one month's signed retainers: from a booked consultation, from a lead turned into a direct retainer, or a walk-in."), `${pg.name}: the bar chart's note, as it was`);
    // the sentence that names the "Paid…" card still follows the week part
    assert.ok(sec.includes(pg.reports ? 'the same number as the "Paid in this period" card when that month is chosen' : 'the same number as the "Paid this month" card.'), pg.name);
    assert.ok(!OLD_WORDS.test(sec), `${pg.name}: no old label in the section's HTML: ${(OLD_WORDS.exec(sec) || [])[0]}`);
    // the page's own code: the renamed labels, the old ones gone (field names and ids stay)
    const fnK = html.slice(html.indexOf('function renderKpis('), html.indexOf('function fillMonths('));
    const fnT = html.slice(html.indexOf('function renderTrendCharts('), html.indexOf('var _rpTrendAsked'));
    for (const t of ["kpiCard('Consultation fees', kpiMoney(c.revenue||0)", "+ step(f.retained||0,'Signed') + arrow(paidRate)", ">Signed: '+(rf.booked||0)+' from a booked consultation · '+(rf.converted||0)+' from a lead turned into a direct retainer · '+(rf.walkIn||0)+' walk-in (direct)'",
      'and signed retainers now include walk-ins. Earlier months are shown the new way.']) assert.ok(fnK.includes(t), `${pg.name}: ${t}`);
    for (const t of ["{ label:'Signed',    data:pick('retained'),", "{ label:'From a lead turned into a direct retainer', data:from('converted'),", "return 'Signed in the month: '+n;",
      "'Retainers signed by where they came from, last 12 months. Latest month '", "rpDraw('chart-rp-retained'"]) assert.ok(fnT.includes(t), `${pg.name}: ${t}`);
    for (const fn of [fnK, fnT]) assert.ok(!/'Retained|Retained[ :]|Consultation revenue|converted lead/.test(fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), `${pg.name}: no old label in the code`);
  }
});

test('the cards, the row and its line: "Signed" is the same number as "Retainers signed"; "Consultation fees" is the revenue amount — for a month, a week and All time, on every state of the page', async () => {
  const nov = kpisOf('2026-11'), wk = kpisOf('', { from: '2026-11-30', to: '2026-12-06' }), all = kpisOf('');
  // the made-up board as the service counts it — the field names of the answer are unchanged
  assert.deepEqual([nov.funnel.retained, nov.retainers.signed, nov.funnel.retainedFrom.booked, nov.funnel.retainedFrom.converted, nov.funnel.retainedFrom.walkIn], [6, 6, 3, 1, 2]);
  assert.deepEqual([wk.funnel.retained, wk.retainers.signed, wk.funnel.retainedFrom.booked], [2, 2, 2]);
  assert.deepEqual([all.funnel.retained, all.retainers.signed], [8, 8]);
  for (const a of [nov, wk, all]) assert.equal(typeof a.consultations.revenue, 'number', 'the amount is still called revenue in the answer');
  for (const pg of PAGES) {
    const periods = pg.reports ? [['2026-11', nov], ['last-week', wk], ['', all]] : [['2026-11', nov], ['', all]];
    const h = await pageHarness(pg, periods.map(([, body]) => ({ status: 200, body })));
    for (const [i, [value, a]] of periods.entries()) {
      if (i === 0) h.sandbox.loadKpis(value); else { const box = h.els['kpi-month']; box.value = value; box.onchange(); }
      await h.settle();
      const out = h.els['kpi-body'].innerHTML, why = `${pg.name}, ${value || 'All time'}`;
      assert.equal(h.fetched.filter((u) => u.startsWith('/api/kpis')).length, i + 1, why);
      assert.equal(step(out, 'Signed'), String(a.funnel.retained), `${why}: the row's Signed step`);
      assert.equal(card(out, 'Retainers signed'), String(a.retainers.signed), `${why}: the card`);
      assert.equal(step(out, 'Signed'), card(out, 'Retainers signed'), `${why}: one number, one name`);
      assert.equal(card(out, 'Consultation fees'), '$' + Number(a.consultations.revenue).toLocaleString('en-CA'), `${why}: the fees card shows the same amount`);
      const rf = a.funnel.retainedFrom;
      assert.ok(splitLine(out).startsWith(`Signed: ${rf.booked} from a booked consultation · ${rf.converted} from a lead turned into a direct retainer · ${rf.walkIn} walk-in (direct)`), `${why}: ${splitLine(out)}`);
      assert.ok(out.includes('Counting changed on 9 Nov 2026: abandoned holds and future consultations no longer count, and signed retainers now include walk-ins. Earlier months are shown the new way.'), why);
      assert.equal(step(out, 'Retained'), null, why);
      assert.ok(!OLD_WORDS.test(out) && !/revenue/i.test(out), `${why}: no old label drawn: ${(OLD_WORDS.exec(out) || /revenue/i.exec(out) || [])[0]}`);
    }
  }
  // the 5-or-more rule of the line is kept as it is: November's 3 of 5 booked is shown, last week's 2 of 2 is not
  const h = await pageHarness(PAGES[1], [{ status: 200, body: nov }, { status: 200, body: wk }]);
  h.sandbox.loadKpis('2026-11'); await h.settle();
  assert.equal(splitLine(h.els['kpi-body'].innerHTML), 'Signed: 3 from a booked consultation · 1 from a lead turned into a direct retainer · 2 walk-in (direct) · 60% of booked consultations became a retainer');
  h.els['kpi-month'].value = 'last-week'; h.els['kpi-month'].onchange(); await h.settle();
  assert.equal(splitLine(h.els['kpi-body'].innerHTML), 'Signed: 2 from a booked consultation · 0 from a lead turned into a direct retainer · 0 walk-in (direct)');
});

test('the two 12-month charts: line "Signed", legend "From a lead turned into a direct retainer", tooltip "Signed in the month: ", screen-reader labels — the numbers drawn are the answer\'s', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const t = JSON.parse(JSON.stringify(computeTrend(BOARD, { now: NOW })));
    h.sandbox.renderTrendCharts(t);
    assert.equal(h.made.length, 2, pg.name);
    const [line, bars] = h.made;
    assert.deepEqual([...line.data.datasets.map((d) => d.label)], ['Leads', 'Booked', 'Consulted', 'Signed', 'Paid this month'], pg.name);
    assert.deepEqual([...line.data.datasets[3].data], t.trend.map((p) => p.retained), `${pg.name}: the Signed line is the answer's retained, month by month`);
    assert.deepEqual([...bars.data.datasets.map((d) => d.label)], ['From a booked consultation', 'From a lead turned into a direct retainer', 'Walk-in'], pg.name);
    assert.deepEqual([...bars.data.datasets[1].data], t.trend.map((p) => p.retainedFrom.converted), pg.name);
    const nov = t.trend.findIndex((p) => p.month === '2026-11');
    const items = bars.data.datasets.map((d) => ({ raw: d.data[nov] }));
    assert.equal(bars.options.plugins.tooltip.callbacks.footer(items), 'Signed in the month: 6', `${pg.name}: the tooltip adds up the month`);
    const trendLabel = h.els['chart-rp-trend'].attrs['aria-label'], barLabel = h.els['chart-rp-retained'].attrs['aria-label'];
    assert.equal(trendLabel, 'Month by month, last 12 months. Latest month Dec 2026: Leads 2, Booked 2, Consulted 2, Signed 2, Paid this month 1.', pg.name);
    assert.equal(barLabel, 'Retainers signed by where they came from, last 12 months. Latest month Dec 2026: From a booked consultation 2, From a lead turned into a direct retainer 0, Walk-in 0.', pg.name);
    for (const s of [trendLabel, barLabel]) assert.ok(!OLD_WORDS.test(s), pg.name);
  }
});

test('two numbers called "Signed" are told apart: the outcome bar\'s note names the card AND the row\'s "Signed" step (review fix, 2026-12-07)', async () => {
  const nov = kpisOf('2026-11', { outcomes: true });
  // November on the made-up board: the bar's "Signed" (signed so far, of the consultations whose time has passed) is 3,
  // the row's "Signed" step and the "Retainers signed" card (every retainer signed in the month, walk-ins too) are 6.
  assert.deepEqual([nov.outcomes.groups.signed, nov.funnel.retained, nov.retainers.signed], [3, 6, 6]);
  const NOTE = '&#39;Signed&#39; in the bar is not the &#39;Retainers signed&#39; card or the &#39;Signed&#39; step of the Leads → Paid row: those count every retainer signed in the period.';
  assert.ok(reportOutcomesUi().FOOTNOTES.includes(NOTE));
  const h = await pageHarness(PAGES[2], [{ status: 200, body: nov }]);
  h.sandbox.loadKpis('2026-11'); await h.settle();
  const out = h.els['kpi-body'].innerHTML;
  assert.equal(step(out, 'Signed'), '6');
  assert.ok(out.includes('Signed <b style="color:var(--navy);font-variant-numeric:tabular-nums">3</b>'), 'the bar\'s own Signed group');
  assert.ok(out.includes('<div>' + NOTE + '</div>'), 'the note is drawn under the bar');
  assert.ok(!out.includes('card: the card counts every retainer signed'), 'the older note, which named the card only, is gone');
});
