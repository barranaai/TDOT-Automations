'use strict';

// Summary → Reporting: one rule for the percentages of the OLDER parts (owner, 2026-12-07) — the rule the newer parts
// already follow: a percentage is shown only when the count it is out of is 5 or more, and never above 100.
// Three places, all drawn by the page's own renderKpis (src/routes/adminDashboard.js):
//   1. the row Leads → Booked → Consulted → Signed → Paid: the number on an arrow;
//   2. the card "Paid in this period" / "Paid this month": the bracket after "1 of 4 paid";
//   3. the line under the row: "· 12% of booked consultations became a retainer".
//
// Pinned here:
//   - each place and each edge: base 4 vs 5, a rate of exactly 100 vs above 100 (on a big base too), a true 0% on 5 or
//     more is shown, base 0, a missing or unreadable rate or base, an empty answer, a failed read;
//   - where a percentage is not shown there is NOTHING in its place — no "0%", no dash, no words;
//   - no count and no amount on the page changes, and the answer of /api/kpis is not touched (it still carries the rates);
//   - the rule is ONE helper and every rate of the row goes through it;
//   - it holds for a month, a week and All time, with the week part switched on or off, and with every part on.
// Offline: the page's own code is run here against a small fake page. Every name and date below is made up.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const K = require('../src/services/kpiService');
const { computeKpis } = K;
const dash = require('../src/routes/adminDashboard');
const { reportPeriodsUi } = require('../src/routes/reportPeriodsUi');
const { reportOutcomesUi } = require('../src/routes/reportOutcomesUi');
const { reportBreakdownsUi } = require('../src/routes/reportBreakdownsUi');
const { reportChecksUi } = require('../src/routes/reportChecksUi');
const { reportConsultantsUi } = require('../src/routes/reportConsultantsUi');

const NOW = Date.parse('2026-12-07T15:30:00Z');   // Mon 7 Dec 2026, 10:30 in Toronto

/** Run fn with these settings (undefined = not set at all), then put them back. */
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

// The page as the team has it in each state: nothing switched on (the base page), the week part alone, and everything on.
const PAGES = [
  { name: 'base page (no part on)', reports: undefined, consultants: undefined },
  { name: 'week part on', reports: 'periods', consultants: undefined },
  { name: 'every part on', reports: 'periods,outcomes,breakdowns,checks', consultants: 'on' },
];
const pageOf = (pg) => withEnvs({ REPORTS: pg.reports, REPORT_CONSULTANTS: pg.consultants, REPORT_VIEWERS: pg.consultants ? 'viewer@example.test' : undefined }, () => renderRoute('/summary'));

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
  const fetched = [];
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
    Chart: function () { this.destroy = () => {}; },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  vm.runInContext('Date.now = function () { return ' + Number(NOW) + '; };', sandbox);   // the page's clock, fixed
  const settle = async () => { for (let i = 0; i < 16; i++) await new Promise((r) => setImmediate(r)); };
  const draw = (d) => { sandbox.renderKpis(d); return el('kpi-body').innerHTML; };
  return { html, src, sandbox, els, el, fetched, settle, draw };
}

/* ── reading the three places out of what was drawn ── */
/** The four arrows of the row, left to right: '' = a plain arrow, else the text under it ("40%"). */
function arrows(out) {
  const row = out.slice(out.indexOf('<div class="rp-funnel">'), out.indexOf('<div class="rp-muted" style="margin:6px 0 0">Signed: '));
  const found = [...row.matchAll(/<span class="rp-arrow">→(.*?)<\/span>/g)].map((m) => m[1]);
  assert.equal(found.length, 4, 'the row has four arrows');
  for (const a of found) assert.ok(a === '' || /^<b>[0-9]+(\.[0-9])?%<\/b>$/.test(a), `an arrow is plain or carries one percentage, nothing else: ${JSON.stringify(a)}`);
  return found.map((a) => a.replace(/<\/?b>/g, ''));
}
/** The numbers of the row, left to right: Leads, Booked, Consulted, Signed, Paid. */
const steps = (out) => [...out.matchAll(/<div class="rp-step"><div class="rp-n">([^<]*)<\/div><div class="rp-l">([^<]*)<\/div><\/div>/g)].map((m) => `${m[2]} ${m[1]}`);
/** The line under the "Paid…" card's number. */
const cardLine = (out) => { const m = /<div class="rp-sub">(Of this (?:month|period)&#39;s signers: [^<]*)<\/div>/.exec(out); assert.ok(m, 'the card has its line'); return m[1].replace(/^Of this (month|period)&#39;s signers: /, ''); };
/** The line under the row. */
const splitLine = (out) => { const m = /<div class="rp-muted" style="margin:6px 0 0">(Signed: [^<]*)<\/div>/.exec(out); assert.ok(m, 'the line under the row is there'); return m[1]; };
const SPLIT = (b, c, w) => `Signed: ${b} from a booked consultation · ${c} from a lead turned into a direct retainer · ${w} walk-in (direct)`;

/** A made-up answer with just what the row, its card and its line read. */
function answer({ leads = 0, booked = 0, consulted = 0, retained = 0, signersPaid = 0, paid = 0, fromBooked = 0, rates } = {}) {
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);   // as the service works a rate out
  return {
    consultations: { booked, held: consulted }, retainers: { signed: retained, sent: retained },
    funnel: { leads, booked, consulted, retained, signersPaid, paid, retainedFrom: { booked: fromBooked, converted: 0, walkIn: retained - fromBooked },
      rates: rates === undefined ? { bookedFromLeads: pct(booked, leads), retainedFromBooked: pct(fromBooked, booked), paidOfSigners: pct(signersPaid, retained) } : rates },
  };
}
// Never in the place of a percentage that is not shown.
const NO_FILLER = (out, why) => { for (const bad of ['NaN', 'undefined', 'null', 'Infinity', '—%', '-%', 'n/a', 'N/A', '(%)', '()', ' · %', 'too few', 'not shown']) assert.ok(!out.includes(bad), `${why}: no "${bad}"`); };

/* ── 1. the row ── */

test('the row: Leads → Booked shows its rate only when Leads is 5 or more and the rate is 100 or less — otherwise a plain arrow', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const first = (a) => { const out = h.draw(answer(a)); NO_FILLER(out, pg.name); return arrows(out)[0]; };
    assert.equal(first({ leads: 4, booked: 2 }), '', `${pg.name}: 2 of 4 is not "50%"`);
    assert.equal(first({ leads: 5, booked: 2 }), '40%', `${pg.name}: 2 of 5 is shown`);
    assert.equal(first({ leads: 4, booked: 4 }), '', `${pg.name}: 4 of 4 is not "100%"`);
    assert.equal(first({ leads: 5, booked: 5 }), '100%', `${pg.name}: exactly 100 on a base of 5 is shown`);
    assert.equal(first({ leads: 5, booked: 9 }), '', `${pg.name}: 9 booked on 5 leads is not "180%"`);
    assert.equal(first({ leads: 200, booked: 201 }), '', `${pg.name}: above 100 is never shown, however big the base (100.5)`);
    assert.equal(first({ leads: 200, booked: 200 }), '100%', `${pg.name}: 100 on a big base is shown`);
    assert.equal(first({ leads: 35, booked: 25 }), '71.4%', `${pg.name}: an ordinary month reads as it did`);
    assert.equal(first({ leads: 5, booked: 0 }), '0%', `${pg.name}: a true 0% on 5 or more IS shown`);
    assert.equal(first({ leads: 12, booked: 0 }), '0%');
    assert.equal(first({ leads: 4, booked: 0 }), '', `${pg.name}: no "0%" on a handful`);
    assert.equal(first({ leads: 0, booked: 0 }), '', `${pg.name}: nothing out of nothing`);
    assert.equal(first({ leads: 0, booked: 3 }), '', `${pg.name}: bookings with no lead in the period`);
  }
});

test('the row: Signed → Paid shows its rate only when Signed is 5 or more; the two middle arrows are always plain; the numbers of the row never change', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const run = (a) => { const out = h.draw(answer(a)); NO_FILLER(out, pg.name); return { a: arrows(out), s: steps(out) }; };
    let r = run({ leads: 35, booked: 25, consulted: 12, retained: 4, signersPaid: 1, fromBooked: 3 });
    assert.deepEqual(r.a, ['71.4%', '', '', ''], `${pg.name}: 1 of 4 is not "25%"`);
    assert.deepEqual(r.s, ['Leads 35', 'Booked 25', 'Consulted 12', 'Signed 4', 'Paid 1'], `${pg.name}: every number of the row is there`);
    r = run({ leads: 35, booked: 25, consulted: 12, retained: 5, signersPaid: 1, fromBooked: 3 });
    assert.deepEqual(r.a, ['71.4%', '', '', '20%'], `${pg.name}: 1 of 5 is shown`);
    assert.deepEqual(r.s, ['Leads 35', 'Booked 25', 'Consulted 12', 'Signed 5', 'Paid 1']);
    assert.deepEqual(run({ leads: 9, booked: 9, consulted: 9, retained: 5, signersPaid: 5 }).a, ['100%', '', '', '100%'], `${pg.name}: exactly 100 is shown`);
    assert.deepEqual(run({ leads: 9, booked: 9, consulted: 9, retained: 4, signersPaid: 4 }).a, ['100%', '', '', ''], `${pg.name}: 4 of 4 is not "100%"`);
    assert.deepEqual(run({ leads: 3, booked: 1, retained: 5, signersPaid: 0 }).a, ['', '', '', '0%'], `${pg.name}: a true 0% on 5 signers IS shown`);
    r = run({ leads: 5, booked: 9, consulted: 0, retained: 1, signersPaid: 0, fromBooked: 1 });
    assert.deepEqual(r.a, ['', '', '', ''], `${pg.name}: no "180%" and no "0%" on one signer`);
    assert.deepEqual(r.s, ['Leads 5', 'Booked 9', 'Consulted 0', 'Signed 1', 'Paid 0']);
    assert.deepEqual(run({}).a, ['', '', '', ''], `${pg.name}: an empty period`);
    assert.deepEqual(run({}).s, ['Leads 0', 'Booked 0', 'Consulted 0', 'Signed 0', 'Paid 0']);
    // a rate above 100 never shows here either, should the answer ever carry one
    assert.deepEqual(run({ leads: 50, booked: 20, retained: 40, signersPaid: 40, rates: { bookedFromLeads: 40, retainedFromBooked: 50, paidOfSigners: 100.1 } }).a, ['40%', '', '', '']);
  }
});

/* ── 2. the card ── */

test('the card "Paid in this period": the bracket is shown only when the "of N" is 5 or more and the rate is 100 or less; the sentence and its counts stay', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const label = pg.reports ? 'Paid in this period' : 'Paid this month';
    const line = (a) => { const out = h.draw(answer(a)); NO_FILLER(out, pg.name); assert.ok(out.includes(`<div class="rp-label">${label}</div><div class="rp-num">${a.paid || 0}</div>`), `${pg.name}: the card and its number`); return cardLine(out); };
    assert.equal(line({ retained: 4, signersPaid: 1, paid: 2 }), '1 of 4 paid', `${pg.name}: no "(25%)" on 4`);
    assert.equal(line({ retained: 5, signersPaid: 1, paid: 2 }), '1 of 5 paid (20%)', `${pg.name}: shown on 5`);
    assert.equal(line({ retained: 4, signersPaid: 4, paid: 4 }), '4 of 4 paid', `${pg.name}: no "(100%)" on 4`);
    assert.equal(line({ retained: 5, signersPaid: 5, paid: 5 }), '5 of 5 paid (100%)', `${pg.name}: exactly 100 is shown`);
    assert.equal(line({ retained: 5, signersPaid: 0, paid: 0 }), '0 of 5 paid (0%)', `${pg.name}: a true 0% on 5 IS shown`);
    assert.equal(line({ retained: 1, signersPaid: 0, paid: 3 }), '0 of 1 paid', `${pg.name}: no "(0%)" on one signer`);
    assert.equal(line({ retained: 0, signersPaid: 0, paid: 7 }), '0 of 0 paid', `${pg.name}: nobody signed — the card's own number (7 paid) is untouched`);
    assert.equal(line({ retained: 16, signersPaid: 11, paid: 9 }), '11 of 16 paid (68.8%)', `${pg.name}: an ordinary month reads as it did`);
    assert.equal(line({ retained: 82, signersPaid: 68, paid: 70 }), '68 of 82 paid (82.9%)');
    assert.equal(line({ retained: 40, signersPaid: 40, paid: 1, rates: { paidOfSigners: 100.1 } }), '40 of 40 paid', `${pg.name}: above 100 is never shown`);
    // the card's bracket and the row's last arrow are the same number: shown together or not at all
    for (const a of [{ retained: 4, signersPaid: 3 }, { retained: 5, signersPaid: 3 }, { retained: 0 }, { retained: 6, signersPaid: 0 }]) {
      const out = h.draw(answer(a)), last = arrows(out)[3], m = /\(([0-9.]+%)\)$/.exec(cardLine(out));
      assert.equal(m ? m[1] : '', last, `${pg.name}: ${JSON.stringify(a)}`);
    }
  }
});

/* ── 3. the line under the row ── */

test('the line under the row: "· N% of booked consultations became a retainer" is there only when Booked is 5 or more and the rate is 100 or less; the rest of the line stays', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const line = (a) => { const out = h.draw(answer(a)); NO_FILLER(out, pg.name); return splitLine(out); };
    const TAIL = (n) => ` · ${n}% of booked consultations became a retainer`;
    assert.equal(line({ booked: 4, retained: 2, fromBooked: 1 }), SPLIT(1, 0, 1), `${pg.name}: 1 of 4 booked — the part and its " · " are left out`);
    assert.equal(line({ booked: 5, retained: 2, fromBooked: 1 }), SPLIT(1, 0, 1) + TAIL(20), `${pg.name}: shown on 5 booked`);
    assert.equal(line({ booked: 4, retained: 4, fromBooked: 4 }), SPLIT(4, 0, 0), `${pg.name}: no "100%" on 4`);
    assert.equal(line({ booked: 5, retained: 5, fromBooked: 5 }), SPLIT(5, 0, 0) + TAIL(100), `${pg.name}: exactly 100 is shown`);
    assert.equal(line({ booked: 5, retained: 6, fromBooked: 6 }), SPLIT(6, 0, 0), `${pg.name}: 6 signed from 5 booked is not "120%"`);
    assert.equal(line({ booked: 100, retained: 130, fromBooked: 101 }), SPLIT(101, 0, 29), `${pg.name}: above 100 is never shown, however big the base (101)`);
    assert.equal(line({ booked: 5, retained: 3, fromBooked: 0 }), SPLIT(0, 0, 3) + TAIL(0), `${pg.name}: a true 0% on 5 booked IS shown`);
    assert.equal(line({ booked: 3, retained: 3, fromBooked: 0 }), SPLIT(0, 0, 3), `${pg.name}: no "0%" on 3 booked`);
    assert.equal(line({ booked: 0, retained: 2, fromBooked: 0 }), SPLIT(0, 0, 2), `${pg.name}: nothing booked`);
    assert.equal(line({ booked: 25, retained: 4, fromBooked: 3 }), SPLIT(3, 0, 1) + TAIL(12), `${pg.name}: an ordinary month reads as it did`);
    // its base is Booked, not Signed: 4 signers on 9 bookings still has the part; 9 signers on 4 bookings does not
    assert.equal(line({ booked: 9, retained: 4, fromBooked: 1 }), SPLIT(1, 0, 3) + TAIL(11.1));
    assert.equal(line({ booked: 4, retained: 9, fromBooked: 1 }), SPLIT(1, 0, 8));
    // the two notes under the line are untouched (the first one's words renamed: "signed retainers", owner 2026-12-07)
    const out = h.draw(answer({ booked: 4, retained: 2, fromBooked: 1 }));
    assert.ok(out.includes('</div><div class="rp-muted" style="margin:4px 0 0">Counting changed on 9 Nov 2026: abandoned holds and future consultations no longer count, and signed retainers now include walk-ins. Earlier months are shown the new way.</div>'));
    assert.ok(out.includes('This row leaves out follow-up and existing-client consultations added by hand, so its Booked and Consulted can be lower than the cards above.'));
  }
});

/* ── unreadable answers ── */

test('a missing or unreadable rate, or a missing count, shows no percentage anywhere — and nothing in its place', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    const big = { leads: 50, booked: 20, consulted: 15, retained: 10, signersPaid: 5, paid: 6, fromBooked: 8 };
    const bare = (out, why) => {
      NO_FILLER(out, why);
      assert.deepEqual(arrows(out), ['', '', '', ''], why);
      assert.ok(!/\([0-9.]*%\)/.test(cardLine(out)) && !splitLine(out).includes('%'), why);
    };
    for (const rates of [null, {}, { bookedFromLeads: null, retainedFromBooked: null, paidOfSigners: null }, { bookedFromLeads: NaN, retainedFromBooked: NaN, paidOfSigners: NaN },
      { bookedFromLeads: Infinity, retainedFromBooked: -Infinity, paidOfSigners: -1 }, { bookedFromLeads: '40', retainedFromBooked: '40', paidOfSigners: '50' },
      { bookedFromLeads: '', retainedFromBooked: true, paidOfSigners: {} }]) {
      const out = h.draw(answer({ ...big, rates }));
      bare(out, `${pg.name}: rates ${JSON.stringify(rates)}`);
      assert.deepEqual(steps(out), ['Leads 50', 'Booked 20', 'Consulted 15', 'Signed 10', 'Paid 5'], 'the counts are still drawn');
      assert.equal(cardLine(out), '5 of 10 paid');
      assert.equal(splitLine(out), SPLIT(8, 0, 2));
    }
    // the rates are there but the count they are out of is not: decided from the count, so nothing is shown
    const noBase = answer(big);
    delete noBase.funnel.leads; delete noBase.funnel.retained; delete noBase.funnel.booked;
    bare(h.draw(noBase), `${pg.name}: no counts`);
    const textBase = answer(big);
    textBase.funnel.leads = '50'; textBase.funnel.retained = NaN; textBase.funnel.booked = null;
    bare(h.draw(textBase), `${pg.name}: unreadable counts`);
    // an answer with no row at all: zeros, plain arrows, no percent sign from these three places
    for (const empty of [{}, { funnel: {} }, { funnel: { rates: { bookedFromLeads: 40, retainedFromBooked: 40, paidOfSigners: 40 } } }]) {
      const out = h.draw(empty);
      bare(out, `${pg.name}: ${JSON.stringify(empty)}`);
      assert.equal(cardLine(out), '0 of 0 paid');
      assert.equal(splitLine(out), SPLIT(0, 0, 0));
    }
  }
});

/* ── the real service, every kind of period ── */

let seq = 0;
/** A made-up record: a lead on `day`, booked and held a day or so later when asked, signed / paid when given. */
function rec({ day, booked = false, signed = '', paid = '', direct = false }) {
  seq++;
  const r = { id: 7000 + seq, name: `Made Up ${seq}`, sourceChannel: direct ? 'Direct Retainer' : 'Website', createdAt: `${day}T15:00:00Z` };
  if (booked) Object.assign(r, { bookingStatus: 'Booked', bookedSlot: `${day} 11:00`, consultationHeld: day, meetingType: 'Virtual', assignedConsultant: 'Consultant A' });
  if (signed) Object.assign(r, { retainerSent: signed, retainerSigned: signed, retainerFee: '1000' });
  if (paid) r.retainerPaid = paid;
  return r;
}
// The made-up board. Counted by hand:
//   November 2026 — 7 leads (the six below and the one of 30 Nov), 6 booked, 5 signed (3 from a booked consultation, 2 walk-ins), 1 of the 5 paid;
//   last week, 30 Nov – 6 Dec — 4 leads, 4 booked, 4 signed (all from a booking), 1 of the 4 paid;
//   December so far — 3 leads, 3 booked, 4 signed (one booked on 30 Nov), 1 paid;   All time — 10 leads, 9 booked, 9 signed, 2 paid.
const BOARD = [
  rec({ day: '2026-11-03', booked: true, signed: '2026-11-10', paid: '2026-11-12' }),
  rec({ day: '2026-11-04', booked: true, signed: '2026-11-11' }),
  rec({ day: '2026-11-05', booked: true, signed: '2026-11-12' }),
  rec({ day: '2026-11-06', booked: true }),
  rec({ day: '2026-11-09', booked: true }),
  rec({ day: '2026-11-10' }),
  rec({ day: '2026-11-13', direct: true, signed: '2026-11-13' }),
  rec({ day: '2026-11-16', direct: true, signed: '2026-11-16' }),
  // last week (its Monday is still November)
  rec({ day: '2026-11-30', booked: true, signed: '2026-12-02', paid: '2026-12-03' }),
  rec({ day: '2026-12-01', booked: true, signed: '2026-12-03' }),
  rec({ day: '2026-12-01', booked: true, signed: '2026-12-04' }),
  rec({ day: '2026-12-02', booked: true, signed: '2026-12-04' }),
];
const kpisOf = (month, opts = {}) => JSON.parse(JSON.stringify({ ...computeKpis(BOARD, month, { now: NOW, ...opts }), months: ['2026-12', '2026-11'] }));

test('through the real numbers: a month, a week and All time each follow the rule from their own counts — and the answer itself still carries every rate', async () => {
  const nov = kpisOf('2026-11'), wk = kpisOf('', { from: '2026-11-30', to: '2026-12-06' }), all = kpisOf('');
  // the made-up board, as the service counts it (the answer is not changed by this rule)
  assert.deepEqual([nov.funnel.leads, nov.funnel.booked, nov.funnel.retained, nov.funnel.signersPaid, nov.funnel.retainedFrom.booked], [7, 6, 5, 1, 3]);
  assert.deepEqual(nov.funnel.rates, { bookedFromLeads: 85.7, retainedFromBooked: 50, paidOfSigners: 20 });
  assert.deepEqual([wk.funnel.leads, wk.funnel.booked, wk.funnel.retained, wk.funnel.signersPaid, wk.funnel.retainedFrom.booked], [4, 4, 4, 1, 4]);
  assert.deepEqual(wk.funnel.rates, { bookedFromLeads: 100, retainedFromBooked: 100, paidOfSigners: 25 }, 'the answer keeps its rates on a base of 4: only the page decides what is shown');
  assert.deepEqual([all.funnel.leads, all.funnel.booked, all.funnel.retained, all.funnel.signersPaid], [10, 9, 9, 2]);
  assert.equal(K.OUTCOME_RATE_MIN, 5, 'the newer parts\' own minimum: the same 5');

  // the week part on: month → last week → All time, chosen in the Period box
  const h = await pageHarness(PAGES[1], [{ status: 200, body: nov }, { status: 200, body: wk }, { status: 200, body: all }]);
  h.sandbox.loadKpis('2026-11');
  await h.settle();
  let out = h.els['kpi-body'].innerHTML;
  assert.deepEqual(arrows(out), ['85.7%', '', '', '20%'], 'November: both bases are 5 or more');
  assert.equal(cardLine(out), '1 of 5 paid (20%)');
  assert.equal(splitLine(out), SPLIT(3, 0, 2) + ' · 50% of booked consultations became a retainer');
  const box = h.els['kpi-month'];
  box.value = 'last-week'; box.onchange(); await h.settle();
  assert.equal(h.fetched[1], '/api/kpis?from=2026-11-30&to=2026-12-06');
  out = h.els['kpi-body'].innerHTML;
  assert.deepEqual(arrows(out), ['', '', '', ''], 'last week: 4 leads, 4 signers — no percentage on the row');
  assert.deepEqual(steps(out), ['Leads 4', 'Booked 4', 'Consulted 4', 'Signed 4', 'Paid 1'], 'the counts are all there');
  assert.equal(cardLine(out), '1 of 4 paid');
  assert.equal(splitLine(out), SPLIT(4, 0, 0));
  NO_FILLER(out, 'last week');
  box.value = ''; box.onchange(); await h.settle();
  assert.equal(h.fetched[2], '/api/kpis');
  out = h.els['kpi-body'].innerHTML;
  assert.deepEqual(arrows(out), ['90%', '', '', '22.2%'], 'All time');
  assert.equal(cardLine(out), '2 of 9 paid (22.2%)');
  assert.equal(splitLine(out), SPLIT(7, 0, 2) + ' · 77.8% of booked consultations became a retainer');

  // the week part off (the base page): a month and All time, the same rule
  const b = await pageHarness(PAGES[0], [{ status: 200, body: kpisOf('2026-12') }, { status: 200, body: all }]);
  b.sandbox.loadKpis('2026-12');
  await b.settle();
  out = b.els['kpi-body'].innerHTML;
  const dec = kpisOf('2026-12');
  assert.deepEqual([dec.funnel.leads, dec.funnel.booked, dec.funnel.retained, dec.funnel.signersPaid], [3, 3, 4, 1]);
  assert.deepEqual(dec.funnel.rates, { bookedFromLeads: 100, retainedFromBooked: 133.3, paidOfSigners: 25 }, 'December so far: the answer says 133.3 — the page does not');
  assert.deepEqual(arrows(out), ['', '', '', '']);
  assert.ok(out.includes('<div class="rp-label">Paid this month</div>') && out.includes('Of this month&#39;s signers: 1 of 4 paid</div>'));
  assert.equal(splitLine(out), SPLIT(4, 0, 0));
  assert.ok(!out.includes('133.3') && !out.includes('25%'), 'neither the rate above 100 nor the one on 4 signers is on the page');
  b.el('kpi-month').value = ''; b.el('kpi-month').onchange(); await b.settle();
  out = b.els['kpi-body'].innerHTML;
  assert.deepEqual(arrows(out), ['90%', '', '', '22.2%']);
  assert.ok(out.includes('Of this month&#39;s signers: 2 of 9 paid (22.2%)</div>'));
});

test('a failed read draws the "could not be read" line and no row — and the next good answer follows the rule', async () => {
  for (const pg of PAGES) {
    const h = await pageHarness(pg, [{ status: 500, body: { error: 'made-up failure' } }, { status: 200, body: kpisOf('2026-11') }]);
    h.sandbox.loadKpis('2026-11');
    await h.settle();
    let out = h.els['kpi-body'].innerHTML;
    assert.ok(out.includes('The figures could not be read: made-up failure'), pg.name);
    assert.ok(!out.includes('rp-arrow') && !out.includes('%') && !out.includes('signers'), `${pg.name}: nothing of the row is drawn from a failed read`);
    h.sandbox.loadKpis('2026-11');
    await h.settle();
    out = h.els['kpi-body'].innerHTML;
    assert.deepEqual(arrows(out), ['85.7%', '', '', '20%'], pg.name);
    assert.equal(cardLine(out), '1 of 5 paid (20%)');
  }
});

/* ── the page code itself ── */

test('the rule is ONE helper: every rate of the row goes through it, it is on every state of the page, and the inline scripts still parse', async () => {
  const HELPER = "  var kpiRate=function(rate,base){ return (typeof rate==='number' && rate>=0 && rate<=100 && typeof base==='number' && base>=5) ? rate : null; };";
  for (const pg of PAGES) {
    const h = await pageHarness(pg);
    for (const s of scriptsOf(h.html)) new vm.Script(s);   // throws on a syntax error inside the template literal
    assert.ok(!/\$\{/.test(h.html), `${pg.name}: no un-interpolated placeholder`);
    assert.equal(h.html.split(HELPER).length, 2, `${pg.name}: the helper, once, as written`);
    assert.equal(h.html.split('kpiRate=').length, 2, `${pg.name}: no second definition`);
    const fn = h.src.slice(h.src.indexOf('function renderKpis('), h.src.indexOf("document.getElementById('kpi-body').innerHTML = ", h.src.indexOf('function renderKpis(')));
    assert.ok(fn.indexOf(HELPER) > 0 && fn.indexOf(HELPER) < fn.indexOf('var cards = '), `${pg.name}: inside renderKpis, before anything is drawn`);
    // each of the three rates is read exactly once, and only as the helper's first argument, next to the count it is out of
    const reads = fn.match(/rt\.[A-Za-z]+/g) || [];
    assert.deepEqual(reads.slice().sort(), ['rt.bookedFromLeads', 'rt.paidOfSigners', 'rt.retainedFromBooked'], `${pg.name}: no rate is read past the helper`);
    assert.ok(fn.includes('var paidRate=kpiRate(rt.paidOfSigners, f.retained);'), `${pg.name}: paid of signers — out of Signed`);
    assert.ok(fn.includes('var fromBookedRate=kpiRate(rt.retainedFromBooked, f.booked);'), `${pg.name}: from booked — out of Booked`);
    assert.ok(fn.includes("+ step(f.leads||0,'Leads') + arrow(kpiRate(rt.bookedFromLeads, f.leads))"), `${pg.name}: booked from leads — out of Leads`);
    assert.ok(fn.includes("+ step(f.retained||0,'Signed') + arrow(paidRate)"));
    assert.ok(fn.includes("' paid'+(paidRate!=null?' ('+paidRate+'%)':''))"));
    assert.ok(fn.includes("+ (fromBookedRate!=null?' · '+fromBookedRate+'% of booked consultations became a retainer':'')+'</div>'"));
    // the two middle arrows are written plain, as they were
    assert.ok(fn.includes("+ step(f.booked||0,'Booked') + '<span class=\"rp-arrow\">→</span>'") && fn.includes("+ step(f.consulted||0,'Consulted') + '<span class=\"rp-arrow\">→</span>'"));
  }
  // the Client Master page carries none of it differently: the same script text there too (one page builder)
  const cm = await withEnvs({ REPORTS: undefined, REPORT_CONSULTANTS: undefined }, () => renderRoute('/'));
  for (const s of scriptsOf(cm)) new vm.Script(s);
});

test('the note beside the arrow style says what the rule says: nowhere in the served page is a rate above 100 said to be drawn', async () => {
  // The note sits in the page's own <style>, so it is sent with the page. It used to read "0% and 180% are drawn like any
  // other" — the opposite of the rule. A later reader who trusts it could put "180%" back on the arrow.
  const STYLE = '.rp-funnel .rp-arrow b { display:block; color:var(--th-fg); font-size:10px; font-weight:800; }';
  const pages = [];
  for (const pg of PAGES) pages.push([pg.name, await pageOf(pg)]);
  pages.push(['Client Master page', await withEnvs({ REPORTS: undefined, REPORT_CONSULTANTS: undefined }, () => renderRoute('/'))]);
  for (const [name, html] of pages) {
    const lines = html.split('\n').filter((l) => l.includes('.rp-funnel .rp-arrow b {'));
    assert.equal(lines.length, 1, `${name}: the arrow's number has one style line`);
    assert.ok(lines[0].includes(STYLE), `${name}: the style itself is as it was`);
    const note = lines[0].slice(lines[0].indexOf(STYLE) + STYLE.length);
    assert.ok(/^\s*\/\* [^*]* \*\/\s*$/.test(note), `${name}: one plain note after the style: ${JSON.stringify(note)}`);
    assert.ok(!/180%/.test(note), `${name}: the note does not say a rate above 100 is drawn: ${note.trim()}`);
    assert.ok(/0% [^;*]*is drawn like any other/.test(note), `${name}: a true 0% is still said to be drawn`);
    assert.ok(/above 100 is never drawn/.test(note), `${name}: the note carries the cap`);
    // and nowhere else: every "180%" on the page is the rule's own "is not 180%"
    const said = [...html.matchAll(/[^\n]{0,40}180%[^\n]{0,30}/g)].map((m) => m[0]);
    for (const x of said) assert.ok(/is not "180%"/.test(x), `${name}: "180%" only as what is NOT shown: ${x}`);
    assert.ok(!/180% (are|is) drawn/.test(html), name);
  }
});
