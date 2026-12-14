'use strict';

// The Lead plan rules (Round 2 Part A step 1, 2026-12-08): the switches, the column gate, the pure rules in
// services/leadPlanRules, the column script's dry-run logic and the Engine Controls line. All made-up data;
// nothing reaches Monday.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const R = require('../src/services/leadPlanRules');
const gate = require('../src/services/leadPlanGate');
const features = require('../config/features');
const kpi = require('../src/services/kpiService');
const { isUrgentLead } = require('../src/services/leadUrgency');
const board = require('../src/data/newLeadsBoard.json');

// Mon 7 Dec 2026, 10:30 am Toronto (EST, UTC−5).
const NOW = Date.parse('2026-12-07T15:30:00Z');
const TODAY = '2026-12-07';
const ROSTER = ['Gauri', 'Kamal', 'Asmita', 'Prajawal', 'Melanie', 'Deeksha', 'Arpit', 'Monica', 'Anna', 'Shafoli Kapur', 'Shermin'];
const PREVIOUS = 'Previous client with completed or inactive application';

function addDays(day, n) { const p = day.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)).toISOString().slice(0, 10); }
function withEnv(vars, fn) {
  const keep = {};
  for (const k of Object.keys(vars)) { keep[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
}
// The real Lead plan column id is shipped (newLeadsBoard.json, 12-08). Each test sets the id it means: '' for
// "the column is not made", a made-up id for "the column is made" — never the shipped value by luck.
function withColumn(id, fn) {
  const keep = board.columns.leadPlan;
  board.columns.leadPlan = id;
  try { return fn(); } finally { board.columns.leadPlan = keep; }
}
async function withColumnAsync(id, fn) {
  const keep = board.columns.leadPlan;
  board.columns.leadPlan = id;
  try { return await fn(); } finally { board.columns.leadPlan = keep; }
}
// leadSnapshot reads the id when it is loaded (SNAPSHOT_KEYS): a fresh copy with the id given, then the module
// everyone else holds is put back in the require cache exactly as it was (also on failure).
function freshSnapshot(id) {
  const file = require.resolve('../src/services/leadSnapshot');
  const had = require.cache[file];
  return withColumn(id, () => {
    delete require.cache[file];
    try { return require('../src/services/leadSnapshot'); } finally { if (had) require.cache[file] = had; else delete require.cache[file]; }
  });
}
function stub(obj, key, fn) { const keep = obj[key]; obj[key] = fn; return () => { obj[key] = keep; }; }
const lead = (o) => ({ id: '1', fullName: 'Test Person', bookingStatus: 'Not Yet', ...o });
const plan = (o) => ({ v: 1, rev: 1, ...o });

// ─── switches and the column gate ─────────────────────────────────────────────

test('LEAD_QUALIFY is off | panel | on (anything else off); LEAD_CLOSE counts only with LEAD_QUALIFY=on', () => {
  for (const [v, want] of [[null, 'off'], ['', 'off'], ['off', 'off'], ['PANEL', 'panel'], [' panel ', 'panel'], ['on', 'on'], ['ON', 'on'], ['yes', 'off'], ['true', 'off'], ['1', 'off']]) {
    withEnv({ LEAD_QUALIFY: v }, () => assert.equal(features.leadQualifyMode(), want, `LEAD_QUALIFY=${JSON.stringify(v)}`));
  }
  for (const [q, c, want] of [['on', 'on', true], ['on', 'yes', true], ['on', '1', true], ['on', 'true', true], ['on', 'off', false], ['on', null, false], ['panel', 'on', false], [null, 'on', false]]) {
    withEnv({ LEAD_QUALIFY: q, LEAD_CLOSE: c }, () => assert.equal(features.leadCloseEnabled(), want, `${q}/${c}`));
  }
});

test('the board config ships with the real Lead plan column id, and with the id empty everything is inert even when switched on', () => {
  assert.ok(Object.prototype.hasOwnProperty.call(board.columns, 'leadPlan'));
  // made on the Lead Board 12-08 (scripts/create-lead-plan-column.js) and pasted in its own commit: a guard against clearing it by accident
  assert.equal(board.columns.leadPlan, 'long_text_mm9vv71k', 'the Lead plan column made on the Lead Board 12-08');
  withColumn('', () => {
    for (const q of ['off', 'panel', 'on']) {
      withEnv({ LEAD_QUALIFY: q, LEAD_CLOSE: 'on' }, () => {
        assert.equal(gate.leadPlanLive(), false);
        assert.equal(gate.partA(), false);
        assert.equal(gate.partB(), false);
        assert.equal(gate.closeOn(), false);
      });
    }
  });
});

test('with the column id: panel = Part A only; on = Part A and B; closing only with on + LEAD_CLOSE', () => {
  withColumn('long_text_test1', () => {
    withEnv({ LEAD_QUALIFY: 'off', LEAD_CLOSE: 'on' }, () => assert.deepEqual([gate.partA(), gate.partB(), gate.closeOn()], [false, false, false]));
    withEnv({ LEAD_QUALIFY: 'panel', LEAD_CLOSE: 'on' }, () => assert.deepEqual([gate.partA(), gate.partB(), gate.closeOn()], [true, false, false]));
    withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: null }, () => assert.deepEqual([gate.partA(), gate.partB(), gate.closeOn()], [true, true, false]));
    // Closing is built (Round 2 Part B step 8): ON only with LEAD_QUALIFY=on AND LEAD_CLOSE=on; OFF otherwise.
    assert.equal(gate.CLOSE_BUILT, true);
    withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on' }, () => assert.deepEqual([gate.partA(), gate.partB(), gate.closeOn(), features.leadCloseEnabled()], [true, true, true, true]));
    withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: 'off' }, () => assert.deepEqual([gate.partA(), gate.partB(), gate.closeOn(), features.leadCloseEnabled()], [true, true, false, false]));
    withEnv({ LEAD_QUALIFY: 'panel', LEAD_CLOSE: 'on' }, () => assert.deepEqual([gate.closeOn(), features.leadCloseEnabled()], [false, false]));
    // closures on record keep the reminders stopped (PB-Q3 = A): with the column, whatever the switches say
    for (const q of ['off', 'panel', 'on']) for (const c of ['on', null]) withEnv({ LEAD_QUALIFY: q, LEAD_CLOSE: c }, () => assert.equal(gate.closureKept(), true, `${q}/${c}`));
  });
  // …and never without the column
  withColumn('', () => withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: 'on' }, () => assert.equal(gate.closureKept(), false)));
});

test('the Lead plan column: long text in COL_TYPE; the list copy reads it (and the two basics) only once its id is set', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/leadService.js'), 'utf8');
  assert.match(src, /leadPlan: 'long_text'/);
  // Load fresh copies of the snapshot module with the id empty and with it set (it reads the id when loaded).
  const snap = freshSnapshot('');
  for (const k of ['leadPlan', 'currentStatus', 'statusExpiry', 'hasPhone', 'crsScore']) assert.ok(!snap.SNAPSHOT_KEYS.includes(k), `no ${k} without the column`);
  const on = freshSnapshot('long_text_test1');
  const tail = on.SNAPSHOT_KEYS.slice(-3);
  assert.deepEqual(tail, ['leadPlan', 'currentStatus', 'statusExpiry']);
  assert.ok(!on.SNAPSHOT_KEYS.includes('crsScore'), 'not the CRS score');
  assert.ok(on.SNAPSHOT_IDS.includes('long_text_test1'));
});

test('the list copy keeps hasPhone (yes / no, never the number) only once the Lead plan column exists', async () => {
  const snap = require('../src/services/leadSnapshot');
  const mondayApi = require('../src/services/mondayApi');
  const leadService = require('../src/services/leadService');
  const back = [
    stub(mondayApi, 'query', async () => ({ boards: [{ items_page: { cursor: null, items: [{ id: '11', name: 'Ann', created_at: '2026-11-01T00:00:00Z', column_values: [] }, { id: '12', name: 'Bo', created_at: '2026-11-01T00:00:00Z', column_values: [] }] } }] })),
    stub(leadService, 'parseItem', (it) => ({ id: it.id, fullName: it.name, phone: it.id === '11' ? '4165550100' : '' })),
  ];
  try {
    const off = await withColumnAsync('', () => snap.io.fetchLeads());
    assert.ok(off.every((l) => !('hasPhone' in l)), 'without the column the rows are as they were');
    await withColumnAsync('long_text_test1', async () => {
      const on = await snap.io.fetchLeads();
      assert.deepEqual(on.map((l) => l.hasPhone), [true, false]);
      assert.ok(!JSON.stringify(on).includes('4165550100'), 'the number never stays on the row');
    });
  } finally { back.reverse().forEach((r) => r()); }
});

// ─── purity ───────────────────────────────────────────────────────────────────

test('leadPlanRules is pure: only pure helpers are required, and the review rule never asks leadUrgency', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/leadPlanRules.js'), 'utf8');
  const reqs = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(reqs, ['../../config/outcomes', '../utils/classifyLead', '../utils/directConsult', '../utils/torontoTime', './kpiService'].sort());
  assert.doesNotMatch(src.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ''), /leadUrgency|urgentReasons|isUrgentLead/, 'the review rule (FQ2) is wider than the URGENT pill on purpose');
  assert.match(src, /wider than the URGENT pill on purpose — do not merge them/);
  assert.doesNotMatch(src, /process\.env|Date\.now\(|new Date\(\)/, 'no switch and no clock is read here');
});

test('classifyLead moved to utils unchanged: the portal service hands out the same function', () => {
  const portal = require('../src/services/consultantPortalService');
  const { classifyLead } = require('../src/utils/classifyLead');
  assert.equal(portal.classifyLead, classifyLead);
  assert.equal(classifyLead({ conversionStatus: 'Retained' }), 'gone');
  assert.equal(classifyLead({ directClient: 'Yes' }), 'retainer');
  assert.equal(classifyLead({ sourceChannel: 'Direct Retainer' }), 'retainer');
  assert.equal(classifyLead({ retainerSent: '2026-12-01' }), 'retainer');
  assert.equal(classifyLead({ outcome: 'Retain' }), 'retainer');
  assert.equal(classifyLead({ bookingStatus: 'Booked' }), 'consultation');
  assert.equal(classifyLead({ bookingStatus: 'Slot Held' }), 'lead');
  assert.equal(classifyLead({}), 'lead');
});

// ─── the cell ─────────────────────────────────────────────────────────────────

test('parse: empty = not classified (rev 0); bad JSON, unknown v, odd parts and oversize = could not read', () => {
  for (const e of ['', '   ', null, undefined]) assert.deepEqual(R.parse(e), { ok: true, plan: { v: 1, rev: 0 } });
  for (const bad of ['{', 'hello', '[]', '"x"', '{"v":2,"rev":1}', '{"rev":1}', '{"v":1}', '{"v":1,"rev":-1}', '{"v":1,"rev":1.5}', '{"v":1,"rev":"3"}',
    '{"v":1,"rev":1,"u":"urgent"}', '{"v":1,"rev":1,"u":{"val":"panic"}}', '{"v":1,"rev":1,"r":{"val":"soon"}}', '{"v":1,"rev":1,"n":{"val":"phone"}}',
    '{"v":1,"rev":1,"n":{"val":"nurture","due":"2026-02-30"}}', '{"v":1,"rev":1,"h":{"sig":"ro","to":"review"}}', '{"v":1,"rev":1,"c":{"reason":"lost"}}',
    '{"v":1,"rev":1,"u":{"val":5}}',
    // a key this build does not know (a later build's part or field): could not read — never dropped by the next save
    '{"v":1,"rev":1,"lane":"red"}', '{"v":1,"rev":1,"u":{"val":"urgent","why":"x"}}', '{"v":1,"rev":1,"ro":{"by":"A","at":"T","note":"n"}}']) {
    const p = R.parse(bad);
    assert.equal(p.ok, false, bad);
    assert.ok(p.why);
  }
  const big = JSON.stringify({ v: 1, rev: 1, c: { reason: 'other', text: 'x'.repeat(R.MAX_CELL_CHARS) } });
  assert.deepEqual(R.parse(big), { ok: false, why: 'too long' });
});

test('serialize: a fixed key order, empty parts and fields dropped; round-trips through parse', () => {
  const p = {
    ro: { at: '2026-12-05T10:00:00Z', by: 'Anna' }, rev: 7, v: 1,
    n: { at: 'A', by: 'Melanie', due: '2026-12-09', val: 'consultation' },
    u: { by: 'Melanie', val: 'urgent', at: '2026-12-04T15:02:11Z' },
    f: { at: '2026-12-04T15:02:11Z', by: 'Melanie' },
    r: {}, h: { sig: 'dl:2027-01-10', to: 'urgent', by: 'Gauri', at: 'B', extra: 'gone' },
    c: { reason: 'other', text: '', by: 'X', at: 'C' },
  };
  const t = R.serialize(p);
  assert.equal(t, '{"v":1,"rev":7,"f":{"by":"Melanie","at":"2026-12-04T15:02:11Z"},"u":{"val":"urgent","by":"Melanie","at":"2026-12-04T15:02:11Z"},'
    + '"n":{"val":"consultation","due":"2026-12-09","by":"Melanie","at":"A"},"h":{"sig":"dl:2027-01-10","to":"urgent","by":"Gauri","at":"B"},'
    + '"c":{"reason":"other","by":"X","at":"C"},"ro":{"by":"Anna","at":"2026-12-05T10:00:00Z"}}');
  const back = R.parse(t);
  assert.equal(back.ok, true);
  assert.equal(R.serialize(back.plan), t, 'round trip');
  assert.equal(R.serialize({}), '{"v":1,"rev":0}');
});

test('f (first classified) is set on the first save only — never changed by a later save or a review clear', () => {
  const first = R.mergeChange({ v: 1, rev: 0 }, { urgency: 'standard' }, 'Melanie', '2026-12-04T15:02:11Z');
  assert.deepEqual(first.f, { by: 'Melanie', at: '2026-12-04T15:02:11Z' });
  assert.equal(first.rev, 1);
  const second = R.mergeChange(first, { readiness: 'ready' }, 'Anna', '2026-12-05T09:00:00Z');
  assert.deepEqual(second.f, first.f);
  assert.equal(second.rev, 2);
  const cleared = R.mergeClearReview(second, lead({ removalOrder: 'Yes' }), 'urgent', 'Gauri', '2026-12-06T09:00:00Z');
  assert.deepEqual(cleared.f, first.f);
  const firstByClear = R.mergeClearReview({ v: 1, rev: 0 }, lead({ removalOrder: 'Yes' }), 'standard', 'Gauri', 'T');
  assert.deepEqual(firstByClear.f, { by: 'Gauri', at: 'T' }, 'a clear can be the first save');
  assert.equal(R.parse(R.serialize(second)).plan.f.by, 'Melanie');
});

// ─── risk and review (FQ2 = A) ────────────────────────────────────────────────

test('riskSig: sorted codes; a past deadline counts; a changed date reopens a cleared review', () => {
  assert.equal(R.riskSig(lead({})), '');
  assert.equal(R.riskSig(lead({ removalOrder: 'Yes', enforcementLetter: 'Yes', deadlineDate: '2025-03-02', priority: 'Critical' })), 'crit|dl:2025-03-02|el|ro');
  assert.equal(R.riskSig(lead({ removalOrder: 'No', enforcementLetter: 'No', priority: 'High' })), '');
  assert.equal(R.riskSig(lead({ deadlineDate: '2020-01-01' })), 'dl:2020-01-01', 'long passed still counts');
  const l1 = lead({ deadlineDate: '2027-01-10' });
  const cleared = R.mergeClearReview({ v: 1, rev: 0 }, l1, 'standard', 'Gauri', 'T');
  assert.equal(cleared.h.sig, 'dl:2027-01-10');
  assert.equal(R.reviewOpen(l1, cleared), false);
  assert.equal(R.reviewOpen(lead({ deadlineDate: '2027-01-11' }), cleared), true, 'a new date reopens');
  assert.equal(R.reviewOpen(lead({ deadlineDate: '2027-01-10', removalOrder: 'Yes' }), cleared), true, 'a new signal reopens');
  assert.equal(R.reviewOpen(lead({}), cleared), false, 'no signal, no review');
  assert.equal(R.riskSig(lead({ deadlineDate: '2026-12-08 14:00' })), 'dl:2026-12-08', 'a date with a time is its day');
  assert.equal(R.riskSig(lead({ deadlineDate: 'soon' })), 'dl:unknown');
});

test('a past deadline outside the tight 30-day window opens the review while the URGENT pill (tight) is off', () => {
  const l = lead({ deadlineDate: addDays(TODAY, -60) });
  assert.equal(isUrgentLead(l, NOW, { tight: true }), false);
  assert.equal(R.reviewOpen(l, { v: 1, rev: 0 }), true);
  const far = lead({ deadlineDate: addDays(TODAY, 85) });
  assert.equal(isUrgentLead(far, NOW, { tight: true }), false);
  assert.equal(R.reviewOpen(far, { v: 1, rev: 0 }), true);
});

test('tight ⊂ review: every lead the tight URGENT rule flags from the columns has a risk fingerprint', () => {
  let flagged = 0;
  for (let d = -80; d <= 80; d += 1) {
    for (const ro of ['', 'Yes', 'No']) {
      for (const el of ['', 'Yes', 'No']) {
        for (const dl of [addDays(TODAY, d), '']) {
          const l = lead({ removalOrder: ro, enforcementLetter: el, deadlineDate: dl });
          if (isUrgentLead(l, NOW, { tight: true })) { flagged++; assert.notEqual(R.riskSig(l), '', JSON.stringify(l)); }
        }
      }
    }
  }
  assert.ok(flagged > 100);
});

test('why[] words name each signal with the date and how far (Toronto day), in the pill\'s wording', () => {
  const l = lead({ removalOrder: 'Yes', enforcementLetter: 'Yes', deadlineDate: '2026-05-01', priority: 'Critical' });
  assert.deepEqual(R.riskSignals(l, TODAY).why, ['Removal / enforcement order', 'CBSA / IRCC letter received', 'Deadline date 2026-05-01 (passed)', 'Priority Critical']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2027-03-02' }), TODAY).why, ['Deadline date 2027-03-02 (in 85 days)']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: TODAY }), TODAY).why, ['Deadline date 2026-12-07 (today)']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2026-12-08' }), TODAY).why, ['Deadline date 2026-12-08 (in 1 day)']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2026-12-06' }), TODAY).why, ['Deadline date 2026-12-06 (passed)']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2026-12-08' })).why, ['Deadline date 2026-12-08'], 'no today, no distance');
  // The evening: 7:30 pm Toronto on 7 Dec is already 8 Dec in UTC — the day is still the 7th.
  const evening = Date.parse('2026-12-08T00:30:00Z');
  assert.equal(R.torontoToday(evening), '2026-12-07');
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2026-12-08' }), R.torontoToday(evening)).why, ['Deadline date 2026-12-08 (in 1 day)']);
  assert.deepEqual(R.riskSignals(lead({ deadlineDate: '2026-12-07' }), R.torontoToday(evening)).why, ['Deadline date 2026-12-07 (today)']);
  assert.equal(R.torontoToday('not a time'), '');
});

test('effectiveUrgency: forced review, a review chosen by hand, a saved urgency, nothing', () => {
  assert.equal(R.effectiveUrgency(lead({}), plan({})), null);
  assert.equal(R.effectiveUrgency(lead({}), plan({ u: { val: 'urgent' } })), 'urgent');
  assert.equal(R.effectiveUrgency(lead({}), plan({ u: { val: 'review' } })), 'review', 'chosen by hand');
  assert.equal(R.effectiveUrgency(lead({ priority: 'Critical' }), plan({ u: { val: 'standard' } })), 'review', 'forced, never stored');
  const l = lead({ enforcementLetter: 'Yes' });
  const cleared = R.mergeClearReview(plan({}), l, 'standard', 'Gauri', 'T');
  assert.equal(R.effectiveUrgency(l, cleared), 'standard', 'the clear sets the urgency in the same write');
});

// ─── pre-fill and next steps ──────────────────────────────────────────────────

test('prefillUrgency (FQ3 = A): review, High → urgent, Medium / Low → standard, blank / Existing Client → nothing', () => {
  assert.equal(R.prefillUrgency(lead({ priority: 'High' })), 'urgent');
  assert.equal(R.prefillUrgency(lead({ priority: 'Medium' })), 'standard');
  assert.equal(R.prefillUrgency(lead({ priority: 'Low' })), 'standard');
  assert.equal(R.prefillUrgency(lead({ priority: '' })), null);
  assert.equal(R.prefillUrgency(lead({})), null);
  assert.equal(R.prefillUrgency(lead({ priority: 'Existing Client' })), null);
  assert.equal(R.prefillUrgency(lead({ priority: 'Critical' })), 'review');
  assert.equal(R.prefillUrgency(lead({ priority: 'Low', deadlineDate: '2026-01-01' })), 'review');
  const l = lead({ priority: 'Critical' });
  assert.equal(R.prefillUrgency(l, R.mergeClearReview(plan({}), l, 'urgent', 'G', 'T')), null, 'after the clear nothing is suggested for Critical');
});

test('prefillNext only where a lane names a step; allowedNext gives "get the information" only for Standard + Information needed', () => {
  assert.equal(R.prefillNext('urgent', 'ready'), 'consultation');
  assert.equal(R.prefillNext('standard', 'ready'), 'consultation');
  assert.equal(R.prefillNext('standard', 'future'), 'nurture');
  assert.equal(R.prefillNext('standard', 'info'), 'getinfo');
  for (const [u, r] of [['urgent', 'info'], ['urgent', 'future'], ['review', 'ready'], ['review', null], [null, 'ready'], ['urgent', null], [null, null]]) {
    assert.equal(R.prefillNext(u, r), null, `${u}+${r}`);
  }
  assert.deepEqual(R.allowedNext('standard', 'info'), ['getinfo', 'close']);
  for (const [u, r] of [['urgent', 'ready'], ['urgent', 'info'], ['urgent', 'future'], ['standard', 'ready'], ['standard', 'future'], ['review', 'info'], [null, null]]) {
    assert.deepEqual(R.allowedNext(u, r), ['consultation', 'direct', 'nurture', 'assess', 'close'], `${u}+${r}`);
    assert.ok(!R.allowedNext(u, r).includes('getinfo'));
  }
  const a = R.allowedNext('standard', 'info'); a.push('x');
  assert.deepEqual(R.allowedNext('standard', 'info'), ['getinfo', 'close'], 'a copy each time');
});

test('the chart wording', () => {
  assert.deepEqual(Object.values(R.URGENCY), ['Urgent', 'Standard', 'Human review required']);
  assert.deepEqual(Object.values(R.READINESS), ['Ready now', 'Future opportunity', 'Information needed']);
  assert.deepEqual(R.NEXT_STEPS.map((k) => R.NEXT[k]), ['Consultation', 'Direct retainer', 'Nurture', 'Further assessment', 'Close']);
  assert.equal(R.NEXT.getinfo, 'Get the missing information');
  // "Resolved without a consultation" (Gauri's doc, 2026-12-14) — the pages carry it only while closing is on (reasonWords)
  assert.deepEqual(Object.values(R.REASONS), ['Not eligible or not viable at this time', 'Resolved without a consultation', 'Other']);
  assert.deepEqual(Object.keys(R.REASONS), ['not-viable', 'resolved', 'other']);
  assert.deepEqual(R.reasonWords(true), R.REASONS);
  assert.deepEqual(R.reasonWords(false), { 'not-viable': 'Not eligible or not viable at this time', other: 'Other' });
});

test('lane: the full table (FQ6 = A)', () => {
  const L = (u, r, extra) => R.lane(lead(extra || {}), plan({ ...(u ? { u: { val: u } } : {}), ...(r ? { r: { val: r } } : {}) }), false);
  assert.equal(L('urgent', 'ready'), 'red');
  assert.equal(L('urgent', 'info'), 'orange');
  assert.equal(L('urgent', 'future'), 'orange');
  assert.equal(L('standard', 'ready'), 'green');
  assert.equal(L('standard', 'future'), 'blue');
  assert.equal(L('standard', 'info'), 'info');
  assert.equal(L('review', null), 'orange');
  assert.equal(L('review', 'ready'), 'orange');
  assert.equal(L('standard', 'ready', { removalOrder: 'Yes' }), 'orange', 'a forced review');
  assert.equal(L(null, null, { deadlineDate: '2026-01-01' }), 'orange', 'a forced review with nothing saved');
  assert.equal(L('urgent', null), '');
  assert.equal(L('standard', null), '');
  assert.equal(L(null, 'ready'), '');
  assert.equal(L(null, null), '');
  assert.equal(R.lane(lead({}), plan({ u: { val: 'urgent' }, r: { val: 'ready' } }), true), 'grey');
  assert.deepEqual(R.LANE_ORDER, ['red', 'orange', 'green', 'info', 'blue', '', 'grey']);
});

// ─── existing clients (FQ7 = A, NQ1 = A) ──────────────────────────────────────

test('existing client: the SAME rule as Reporting (kpiService, shared not copied), Previous clients too (NQ1 = A)', () => {
  const cases = [
    { relationshipWithTdot: 'Existing client with active application' },
    { relationshipWithTdot: PREVIOUS },
    { relationshipWithTdot: 'New inquiry' },
    { relationshipWithTdot: '' },
    { existingFileType: 'Study permit' },
    { relationshipWithTdot: 'Returning client' },
    { relationshipWithTdot: 'New inquiry', priority: 'Existing Client' },
    { relationshipWithTdot: 'New inquiry', clientMasterItemId: '123' },
    { relationshipWithTdot: PREVIOUS, clientMasterItemId: '123' },
    { relationshipWithTdot: PREVIOUS, existingFileType: 'PGWP' },
    {},
  ];
  for (const c of cases) {
    const l = lead(c);
    const byKpi = kpi.isExistingClient(l) || kpi.isPreviousClient(l) || c.priority === 'Existing Client' || !!c.clientMasterItemId;
    assert.equal(R.isExistingClient(l), byKpi, JSON.stringify(c));
  }
  assert.equal(R.clientKind(lead({ relationshipWithTdot: 'Existing client with active application' })), 'existing');
  assert.equal(R.clientKind(lead({ relationshipWithTdot: PREVIOUS })), 'previous');
  assert.equal(R.clientKind(lead({ relationshipWithTdot: PREVIOUS, clientMasterItemId: '123' })), 'previous', 'a closed case: the link is their old file');
  assert.equal(R.clientKind(lead({ clientMasterItemId: '123' })), 'existing');
  assert.equal(R.clientKind(lead({ priority: 'Existing Client' })), 'existing');
  assert.equal(R.clientKind(lead({ relationshipWithTdot: 'New inquiry' })), '');
  // The form asks "Which service or file type, if known?" of previous clients too: the relationship decides (review 12-08).
  const prevWithFile = lead({ relationshipWithTdot: PREVIOUS, existingFileType: 'PGWP', priority: 'Medium' });
  assert.equal(kpi.isExistingClient(prevWithFile), true, "Reporting's rule alone would call them existing");
  assert.equal(R.clientKind(prevWithFile), 'previous');
  assert.equal(R.isExistingClient(prevWithFile), true, 'still counted as a client');
  assert.equal(R.suggestPerson(prevWithFile, plan({}), '').text, R.PREVIOUS_TEXT, 'the look-up words, never "their case officer"');
  assert.equal(R.clientKind(lead({ relationshipWithTdot: 'Existing client with active application', existingFileType: 'PGWP' })), 'existing');
  // Shared, not copied: the rules ask kpiService at call time.
  const back = [stub(kpi, 'isExistingClient', () => true)];
  try { assert.equal(R.clientKind(lead({})), 'existing'); } finally { back.forEach((r) => r()); }
  const back2 = [stub(kpi, 'isPreviousClient', () => true)];
  try { assert.equal(R.clientKind(lead({})), 'previous'); } finally { back2.forEach((r) => r()); }
  assert.ok(typeof kpi.isExistingClient === 'function', 'kpiService hands out its rule');
});

// ─── basics, closed, open ─────────────────────────────────────────────────────

test('missingBasics: Name, Phone, Email, Service, Source, Current status, Status expiry in that order; list rows use hasPhone / hasEmail', () => {
  assert.deepEqual(R.missingBasics({}), ['Name', 'Phone', 'Email', 'Service', 'Source', 'Current status', 'Status expiry']);
  const full = { fullName: 'A', phone: '416', email: 'a@b.c', caseTypeInterest: 'Study', sourceChannel: 'Website', currentStatus: 'Visitor', statusExpiry: '2027-01-01' };
  assert.deepEqual(R.missingBasics(full), []);
  assert.deepEqual(R.missingBasics({ ...full, phone: '', email: ' ' }), ['Phone', 'Email']);
  const row = { fullName: 'A', hasPhone: false, hasEmail: true, serviceRequired: 'X', sourceChannel: 'Y', currentStatus: '', statusExpiry: '' };
  assert.deepEqual(R.missingBasics(row), ['Phone', 'Current status', 'Status expiry']);
  assert.deepEqual(R.missingBasics({ ...row, confirmedCaseType: '', serviceRequired: '', caseTypeInterest: '' }), ['Phone', 'Service', 'Current status', 'Status expiry']);
});

test('isClosed: only with closing switched on; an unread cell is not closed. isOpen: the Leads list rule (FQ8 = A)', () => {
  // A closure is on record only with the Close step too (Part B, 12-09): a c left beside another step (a save made
  // after a rollback) does not close the lead again.
  const closed = plan({ n: { val: 'close' }, c: { reason: 'other', text: 'test' } });
  assert.equal(R.isClosed(closed, true), true);
  assert.equal(R.isClosed(plan({ n: { val: 'consultation', due: TODAY }, c: { reason: 'other', text: 'test' } }), true), false, 'c without the Close step');
  assert.equal(R.isClosed(plan({ c: { reason: 'other', text: 'test' } }), true), false, 'c with no step');
  assert.equal(R.isClosed(closed, false), false, 'closing switched off: open');
  assert.equal(R.isClosed(null, true), false, 'could not read: open');
  assert.equal(R.isClosed(plan({}), true), false);
  assert.equal(R.isOpen(lead({}), plan({}), true), true);
  assert.equal(R.isOpen(lead({}), closed, true), false);
  assert.equal(R.isOpen(lead({}), closed, false), true);
  assert.equal(R.isOpen(lead({}), null, true), true);
  assert.equal(R.isOpen(lead({ outcome: 'Not Wanted' }), plan({}), false), false);
  assert.equal(R.isOpen(lead({ outcome: 'Don’t Retain — Not Wanted' }), plan({}), false), false, 'the old label too');
  assert.equal(R.isOpen(lead({ bookingStatus: 'Booked' }), plan({}), false), false, 'booked');
  assert.equal(R.isOpen(lead({ retainerSent: '2026-12-01' }), plan({}), false), false, 'retainer');
  assert.equal(R.isOpen(lead({ directClient: 'Yes' }), plan({}), false), false, 'direct client');
  assert.equal(R.isOpen(lead({ conversionStatus: 'Retained' }), plan({}), false), false, 'a case');
  assert.equal(R.isOpen(lead({ directConsult: 'New' }), plan({}), false), false, 'a direct consultation');
  assert.equal(R.isOpen(lead({ outcome: 'Follow-Up' }), plan({}), false), true);
});

// ─── duty ─────────────────────────────────────────────────────────────────────

test('duty: Today for a review, getting information (whatever its date), due today and overdue; Needs triage for any gap', () => {
  const full = (n) => plan({ u: { val: 'standard' }, r: { val: 'ready' }, n });
  const owned = lead({ leadOwner: 'Melanie' });

  const none = R.duty(lead({}), plan({}), TODAY, false);
  assert.deepEqual(none.missing, ['urgency', 'readiness', 'next step', 'person', 'due date']);
  assert.equal(none.triage, true);
  assert.equal(none.today, false);
  assert.equal(none.lane, '');
  assert.equal(none.open, true);
  assert.equal(none.unread, false);

  const done = R.duty(owned, full({ val: 'consultation', due: addDays(TODAY, 3) }), TODAY, false);
  assert.deepEqual(done.missing, []);
  assert.deepEqual([done.triage, done.today, done.overdue, done.lane, done.next, done.due], [false, false, false, 'green', 'consultation', addDays(TODAY, 3)]);

  const dueToday = R.duty(owned, full({ val: 'consultation', due: TODAY }), TODAY, false);
  assert.deepEqual([dueToday.today, dueToday.overdue], [true, false]);
  const late = R.duty(owned, full({ val: 'consultation', due: addDays(TODAY, -2) }), TODAY, false);
  assert.deepEqual([late.today, late.overdue], [true, true]);

  const getinfo = R.duty(owned, plan({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: addDays(TODAY, 9) } }), TODAY, false);
  assert.deepEqual([getinfo.today, getinfo.lane], [true, 'info'], 'getinfo stays on Today until done (A-Q3)');
  const getinfoLate = R.duty(owned, plan({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: addDays(TODAY, -9) } }), TODAY, false);
  assert.deepEqual([getinfoLate.today, getinfoLate.overdue], [true, true]);

  const review = R.duty(lead({ leadOwner: 'Melanie', deadlineDate: '2025-01-01' }), full({ val: 'consultation', due: addDays(TODAY, 3) }), TODAY, false);
  assert.deepEqual([review.today, review.review, review.urgency, review.lane], [true, true, 'review', 'orange']);
  assert.deepEqual(review.missing, ['urgency'], 'the open review is a gap');
  assert.equal(review.triage, true);

  const closing = R.duty(owned, plan({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close' }, c: { reason: 'other', text: 'x' } }), TODAY, true);
  assert.deepEqual([closing.closed, closing.open, closing.today, closing.triage, closing.lane], [true, false, false, false, 'grey']);
  assert.ok(!closing.missing.includes('due date'), 'Close needs no date');

  const booked = R.duty(lead({ bookingStatus: 'Booked', deadlineDate: '2025-01-01' }), plan({}), TODAY, false);
  assert.deepEqual([booked.open, booked.today, booked.triage], [false, false, false], 'a lead that moved on is owed nothing here');

  const unread = R.duty(owned, null, TODAY, true);
  assert.deepEqual([unread.unread, unread.closed, unread.open, unread.lane], [true, false, true, '']);

  assert.equal(R.duty(lead({ relationshipWithTdot: PREVIOUS }), plan({}), TODAY, false).existing, true);
  assert.deepEqual(R.duty(lead({}), plan({}), TODAY, false).basics, ['Phone', 'Email', 'Service', 'Source', 'Current status', 'Status expiry']);
});

// ─── suggested person (FQ8 / A-Q8, NQ1 = A) ───────────────────────────────────

test('suggestPerson: every branch', () => {
  const S = (l, p, routed, o) => R.suggestPerson(lead(l), plan(p || {}), routed || '', o);
  assert.deepEqual(S({ relationshipWithTdot: 'Existing client with active application' }), { kind: 'officer', names: [], text: 'Their case officer — open the case' });
  assert.deepEqual(S({ priority: 'Existing Client' }), { kind: 'officer', names: [], text: 'Their case officer — open the case' });
  assert.deepEqual(S({ relationshipWithTdot: PREVIOUS }), { kind: 'previous', names: [], text: 'A previous client — look up their old file on Client Master' });
  assert.deepEqual(S({ relationshipWithTdot: PREVIOUS }, {}, '', { known: { oldFileHref: '/admin/cm/9' } }).link, { href: '/admin/cm/9', label: 'Open their old file' });
  assert.deepEqual(S({ relationshipWithTdot: PREVIOUS }, {}, '', { known: { matchHref: '/admin/lead/5' } }).link, { href: '/admin/lead/5', label: 'Possible match' });
  assert.deepEqual(S({ relationshipWithTdot: PREVIOUS }, {}, '', { known: { oldFileHref: '/a', matchHref: '/b' } }).link.label, 'Open their old file', 'a known link wins over a possible match');
  // orange → the routed consultant
  assert.deepEqual(S({ removalOrder: 'Yes' }, {}, 'Shafoli Kapur'), { kind: 'routed', names: ['Shafoli Kapur'], text: 'Needs a consultant to look first' });
  assert.deepEqual(S({}, { u: { val: 'urgent' }, r: { val: 'future' } }, 'Shermin'), { kind: 'routed', names: ['Shermin'], text: 'Needs a consultant to look first' });
  assert.deepEqual(S({ removalOrder: 'Yes' }, {}, ''), { kind: 'none', names: [], text: '' });
  // consultation or red / green → Melanie
  assert.deepEqual(S({}, { u: { val: 'urgent' }, r: { val: 'ready' } }).names, ['Melanie']);
  assert.deepEqual(S({}, { u: { val: 'standard' }, r: { val: 'ready' } }).names, ['Melanie']);
  assert.deepEqual(S({}, { n: { val: 'consultation', due: TODAY } }).names, ['Melanie']);
  // blue, nurture, Newsletter / Webinar → Prajawal, Arpit
  assert.deepEqual(S({}, { u: { val: 'standard' }, r: { val: 'future' } }).names, ['Prajawal', 'Arpit']);
  assert.deepEqual(S({}, { n: { val: 'nurture', due: TODAY } }).names, ['Prajawal', 'Arpit']);
  assert.deepEqual(S({ outcome: 'Newsletter' }).names, ['Prajawal', 'Arpit']);
  assert.deepEqual(S({ webinar: 'Yes' }).names, ['Prajawal', 'Arpit']);
  // otherwise none
  assert.deepEqual(S({}), { kind: 'none', names: [], text: '' });
  assert.deepEqual(S({}, { u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: TODAY } }), { kind: 'none', names: [], text: '' });
  // the roster: a name not on it is left out
  assert.deepEqual(S({}, { n: { val: 'nurture', due: TODAY } }, '', { roster: ['Arpit'] }).names, ['Arpit']);
  assert.equal(S({}, { u: { val: 'standard' }, r: { val: 'ready' } }, '', { roster: ['Arpit'] }).kind, 'none');
  assert.deepEqual(S({}, { u: { val: 'urgent' }, r: { val: 'ready' } }, '', { roster: ROSTER }).names, ['Melanie']);
});

// ─── validateChange and the merge ─────────────────────────────────────────────

test('validateChange: values from the lists, due only when changed, "Choose by when.", allowed next steps, the review, Close, the roster', () => {
  const V = (prev, change, l) => R.validateChange(plan(prev || {}), change, lead(l || {}), ROSTER, TODAY);
  assert.deepEqual(V({}, { urgency: 'standard' }), { ok: true }, 'a partial save with no next step yet');
  assert.deepEqual(V({}, {}), { ok: true });
  assert.equal(V({}, { urgency: 'panic' }).field, 'urgency');
  assert.equal(V({}, { readiness: 'later' }).field, 'readiness');
  assert.equal(V({}, { next: 'phone' }).field, 'next');
  assert.equal(V({}, { urgency: 5 }).ok, false);
  // FQ5
  assert.deepEqual(V({}, { urgency: 'standard', readiness: 'ready', next: 'consultation' }), { ok: false, field: 'due', error: 'Choose by when.' });
  assert.deepEqual(V({}, { urgency: 'standard', readiness: 'ready', next: 'consultation', due: TODAY }), { ok: true });
  assert.deepEqual(V({ n: { val: 'consultation', due: addDays(TODAY, 2) } }, { due: '' }), { ok: false, field: 'due', error: 'Choose by when.' }, 'the date cannot be taken away while a step needs it');
  // due must be a real day ≥ today, checked only when it is in the change
  assert.equal(V({}, { next: 'nurture', due: addDays(TODAY, -1) }).error, 'Choose today or a later day.');
  assert.equal(V({}, { next: 'nurture', due: '2026-02-30' }).error, 'The date is not a day.');
  assert.equal(V({}, { next: 'nurture', due: '7 Dec' }).error, 'The date is not a day.');
  const overdue = { u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: addDays(TODAY, -5) } };
  assert.deepEqual(V(overdue, { urgency: 'urgent' }), { ok: true }, 'an overdue lead can change urgency without moving its date');
  // allowedNext
  assert.equal(V({}, { urgency: 'standard', readiness: 'info', next: 'consultation', due: TODAY }).field, 'next');
  assert.deepEqual(V({}, { urgency: 'standard', readiness: 'info', next: 'getinfo', due: TODAY }), { ok: true });
  assert.equal(V({}, { urgency: 'urgent', readiness: 'ready', next: 'getinfo', due: TODAY }).field, 'next', 'getinfo only for standard + info');
  assert.equal(V({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: TODAY } }, { readiness: 'info' }).field, 'next', 'a change that leaves the saved step out of place is refused');
  // the review
  const risky = { deadlineDate: '2025-01-01' };
  assert.equal(V({}, { urgency: 'urgent' }, risky).field, 'urgency');
  assert.equal(V({}, { urgency: 'standard' }, risky).error, 'A person must review this lead first. Use "I have reviewed it".');
  assert.deepEqual(V({}, { urgency: 'review' }, risky), { ok: true });
  assert.deepEqual(V({}, { readiness: 'ready' }, risky), { ok: true }, 'other parts can still be saved');
  const clearedPrev = R.mergeClearReview(plan({}), lead(risky), 'standard', 'Gauri', 'T');
  assert.deepEqual(R.validateChange(clearedPrev, { urgency: 'urgent' }, lead(risky), ROSTER, TODAY), { ok: true }, 'after the clear');
  // While a forced review is open the urgency in force is 'review' — the same next steps the box offers then
  // (self-check 12-08: Standard + Information needed saved before a deadline came in no longer limits the steps).
  const stdInfo = { u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: TODAY } };
  assert.deepEqual(V(stdInfo, { next: 'consultation', due: TODAY }, risky), { ok: true }, 'review + info offers the 5 steps');
  assert.equal(V(stdInfo, { next: 'consultation', due: TODAY }).field, 'next', 'no review: Standard + Information needed still limits them');
  // Close only through closeLead
  assert.equal(V({}, { next: 'close' }).error, 'Use Close lead to close a lead.');
  // the roster
  assert.deepEqual(V({}, { person: 'Melanie' }), { ok: true });
  assert.equal(V({}, { person: 'Mallory' }).field, 'person');
  assert.deepEqual(V({}, { person: '' }), { ok: true });
});

test('mergeChange: only changed parts get a new stamp; next + due move together; rev + 1; the person is not in the cell', () => {
  const prev = { v: 1, rev: 4, f: { by: 'A', at: 't0' }, u: { val: 'standard', by: 'A', at: 't1' }, r: { val: 'ready', by: 'A', at: 't1' }, n: { val: 'consultation', due: '2026-12-09', by: 'A', at: 't1' } };
  const m = R.mergeChange(prev, { urgency: 'standard', readiness: 'future', next: 'nurture', person: 'Melanie' }, 'B', 't2');
  assert.deepEqual(m.u, prev.u, 'unchanged keeps its stamp');
  assert.deepEqual(m.r, { val: 'future', by: 'B', at: 't2' });
  assert.deepEqual(m.n, { val: 'nurture', due: '2026-12-09', by: 'B', at: 't2' });
  assert.equal(m.rev, 5);
  assert.ok(!JSON.stringify(m).includes('Melanie'), 'the person is the Lead Owner column');
  assert.deepEqual(prev.r, { val: 'ready', by: 'A', at: 't1' }, 'prev is not changed');
  const dueOnly = R.mergeChange(prev, { due: '2026-12-10' }, 'C', 't3');
  assert.deepEqual(dueOnly.n, { val: 'consultation', due: '2026-12-10', by: 'C', at: 't3' });
  const noStep = R.mergeChange({ v: 1, rev: 0 }, { due: '2026-12-10' }, 'C', 't3');
  assert.deepEqual(noStep.n, { due: '2026-12-10', by: 'C', at: 't3' }, 'a date with no step yet is kept');
  assert.equal(R.parse(R.serialize(noStep)).ok, true);
  assert.ok(R.serialize(m).length <= R.MAX_CELL_CHARS);
});

test('mergeClearReview: one write records h (fingerprint, to, by, at) AND u = to', () => {
  const l = lead({ deadlineDate: '2027-01-10', priority: 'Critical' });
  const out = R.mergeClearReview({ v: 1, rev: 2, f: { by: 'A', at: 't0' } }, l, 'urgent', 'Gauri', 't9');
  assert.deepEqual(out.h, { sig: 'crit|dl:2027-01-10', to: 'urgent', by: 'Gauri', at: 't9' });
  assert.deepEqual(out.u, { val: 'urgent', by: 'Gauri', at: 't9' });
  assert.equal(out.rev, 3);
  assert.equal(R.reviewOpen(l, out), false);
  assert.equal(R.parse(R.serialize(out)).ok, true);
});

// ─── the column script (dry run by default) ───────────────────────────────────

test('create-lead-plan-column: dry run by default, refuses a second "Lead plan" and prints its id, nothing to do once wired', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/create-lead-plan-column.js'), 'utf8');
  assert.match(src, /argv\.includes\('--apply'\)/);
  assert.match(src, /if \(!apply\) \{ console\.log\('\(Dry run\. Re-run with --apply to create it\.\)'\); return; \}/);
  assert.match(src, /title: 'Lead plan', type: 'long_text'/);
  assert.match(src, /if \(require\.main === module\)/, 'requiring it (tests) runs nothing');
  const { planFor } = require('../scripts/create-lead-plan-column');
  const cfg = { columns: { leadPlan: '' } };
  assert.equal(planFor(cfg, [{ id: 'a', title: 'Name' }]).action, 'create');
  const ex = planFor(cfg, [{ id: 'long_text_x1', title: '  lead   PLAN ', type: 'long_text' }]);
  assert.equal(ex.action, 'exists');
  assert.equal(ex.id, 'long_text_x1');
  assert.match(ex.message, /long_text_x1/);
  assert.match(ex.message, /Refusing/);
  assert.equal(planFor({ columns: { leadPlan: 'long_text_y' } }, []).action, 'wired');
});

// ─── Engine Controls ──────────────────────────────────────────────────────────

test('Engine Controls: the Lead plan line only while LEAD_QUALIFY is not off; off, the page is byte for byte as it was', () => {
  const page = require('../src/routes/adminEngines');
  const { LQ_LINE_START, LQ_LINE_END, LQ_WORDS } = page._leadPlanParts;
  const offPages = [null, 'off', 'yes', ''].map((v) => withEnv({ LEAD_QUALIFY: v, LEAD_CLOSE: 'on' }, () => page.buildEnginesHTML()));
  for (const html of offPages) {
    assert.equal(html, offPages[0]);
    assert.doesNotMatch(html, /lead-plan-line|LEAD_QUALIFY|LEAD_CLOSE/);
  }
  // off, the page is the same with the column not made and with it made
  for (const id of ['', 'long_text_test1']) assert.equal(withColumn(id, () => withEnv({ LEAD_QUALIFY: 'off', LEAD_CLOSE: 'on' }, () => page.buildEnginesHTML())), offPages[0], `column id ${JSON.stringify(id)}`);
  const panel = withColumn('', () => withEnv({ LEAD_QUALIFY: 'panel' }, () => page.buildEnginesHTML()));
  const panelLine = LQ_LINE_START + LQ_WORDS.noColumn.panel + LQ_LINE_END;
  assert.equal(panel.split(panelLine).length, 2, 'once, saying the column is not made');
  assert.equal(panel.replace(panelLine, ''), offPages[0]);
  // one plain line: it never says the box shows while the column is not made (review 12-08)
  assert.ok(!panel.includes(LQ_WORDS.panel), 'not "Each open lead page shows the Lead plan box" as well');
  // a lead that has moved on with no plan shows no box (Faran X1 = A): the line never says every lead page shows it
  for (const w of [LQ_WORDS.panel, LQ_WORDS.on]) {
    assert.match(w, /Each open lead page shows the Lead plan box; a lead that has moved on shows it only if a plan was saved before\./);
    assert.doesNotMatch(w, /Each lead page/);
  }
  const onNoCol = withColumn('', () => withEnv({ LEAD_QUALIFY: 'on' }, () => page.buildEnginesHTML()));
  assert.equal(onNoCol.replace(LQ_LINE_START + LQ_WORDS.noColumn.on + LQ_LINE_END, ''), offPages[0]);
  withColumn('long_text_test1', () => {
    // Closing is built (Round 2 Part B step 8): with LEAD_QUALIFY=on the line says what the Leads list shows, the
    // category owners, then whether closing is ON or OFF (LEAD_CLOSE).
    for (const [close, words] of [['on', LQ_WORDS.closeOn], [null, LQ_WORDS.closeOff], ['off', LQ_WORDS.closeOff]]) {
      const line = LQ_LINE_START + LQ_WORDS.on + LQ_WORDS.onList + LQ_WORDS.ownersNone + words + LQ_LINE_END;
      const onPage = withEnv({ LEAD_QUALIFY: 'on', LEAD_CLOSE: close, LEAD_SHEET_OWNERS: null }, () => page.buildEnginesHTML());
      assert.equal(onPage.replace(line, ''), offPages[0], `LEAD_CLOSE ${close}`);
      assert.equal(onPage.split('(LEAD_CLOSE)').length, 2, 'said once');
    }
    assert.equal(LQ_WORDS.closeOn, ' Closing leads is on (LEAD_CLOSE).');
    assert.equal(LQ_WORDS.closeOff, ' Closing leads is off (LEAD_CLOSE).');
    const p2 = withEnv({ LEAD_QUALIFY: 'panel', LEAD_CLOSE: 'on' }, () => page.buildEnginesHTML());
    assert.equal(p2.replace(LQ_LINE_START + LQ_WORDS.panel + LQ_LINE_END, ''), offPages[0], 'panel never speaks of closing');
    // panel never speaks of the sheets or their owners, with the owners set too
    const p3 = withEnv({ LEAD_QUALIFY: 'panel', LEAD_SHEET_OWNERS: 'urgent-ready=Melanie; no-fit=Prajawal' }, () => page.buildEnginesHTML());
    assert.equal(p3, p2, 'panel: the owners setting changes nothing');
    assert.doesNotMatch(p3, /LEAD_SHEET_OWNERS|Sheet owners|sheets above|Category owners|by category/);
  });
  // what the Leads list shows, word for word (the Leads list by category, 2026-12-10 — a DRAFT until the owner approves it)
  assert.equal(LQ_WORDS.onList, ' The Leads list shows the leads by category in cards at the top (with Not classified yet, Getting information and All beside them), the booking stages as groups that open and close, the Lead plan column, and a slimmer table with an All columns button.');
  assert.doesNotMatch(LQ_WORDS.onList + LQ_WORDS.ownersNone + LQ_WORDS.ownersStart, /\bsheets?\b|Sheet owners|Needs triage|Today|stage tab/, 'no word of the old sheets (the setting keeps its name)');
  // the owners sentence (LEAD_SHEET_OWNERS, display only): the names per category by the name on its card, in the cards' order, keys not understood, escaped
  const { sheetOwnersSentence } = page._leadPlanParts;
  assert.equal(withEnv({ LEAD_SHEET_OWNERS: null }, sheetOwnersSentence), ' No category owners are set (LEAD_SHEET_OWNERS).');
  assert.equal(withEnv({ LEAD_SHEET_OWNERS: 'no-fit=Prajawal; urgent-ready=Melanie; standard-ready=Melanie' }, sheetOwnersSentence),
    ' Category owners (LEAD_SHEET_OWNERS): Urgent + ready: Melanie · Standard + ready: Melanie · No current service fit: Prajawal.');
  assert.equal(withEnv({ LEAD_SHEET_OWNERS: 'No current service fit=Prajawal' }, sheetOwnersSentence),
    ' Category owners (LEAD_SHEET_OWNERS): No current service fit: Prajawal.', 'the name on the card is understood as a key');
  assert.equal(withEnv({ LEAD_SHEET_OWNERS: 'future=Arpit/Prajawal; <b>x=Y; xyz=Q' }, sheetOwnersSentence),
    ' Category owners (LEAD_SHEET_OWNERS): Future potential: Arpit, Prajawal. Not understood: b-x, xyz.');
  assert.equal(withEnv({ LEAD_SHEET_OWNERS: 'xyz=Q' }, sheetOwnersSentence), ' No category owners are set (LEAD_SHEET_OWNERS). Not understood: xyz.');
  withColumn('long_text_test1', () => {
    const html = withEnv({ LEAD_QUALIFY: 'on', LEAD_SHEET_OWNERS: 'urgent-ready=Mel<script>anie' }, () => page.buildEnginesHTML());
    assert.ok(html.includes(LQ_WORDS.onList + ' Category owners (LEAD_SHEET_OWNERS): Urgent + ready: Melscriptanie.'), 'a name never carries a tag');
  });
  for (const w of [LQ_LINE_START, LQ_LINE_END, ...Object.values(LQ_WORDS).flatMap((x) => (typeof x === 'string' ? [x] : Object.values(x)))]) assert.doesNotMatch(w, /[`\\]|\$\{/, 'it sits in a template literal');
});

// ─── the Leads list rows (Round 2 Part B step 1, 2026-12-09) ──────────────────

// A list-copy lead with its cell as text (as the snapshot holds it) and the row the list gets.
const cell = (p) => (p == null ? '' : JSON.stringify(p));
function listRowOf(o, p, closeOn, ctx) {
  const l = lead({ leadOwner: 'Melanie', ...o, leadPlan: typeof p === 'string' ? p : cell(p) });
  return R.listRow(l, R.parse(l.leadPlan), TODAY, !!closeOn, ctx || { phase: 'invite', createdDay: '2026-12-05' });
}
const P = {
  red: () => plan({ u: { val: 'urgent' }, r: { val: 'ready' }, n: { val: 'consultation', due: addDays(TODAY, 3) } }),
  green: () => plan({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'consultation', due: addDays(TODAY, 3) } }),
  blue: () => plan({ u: { val: 'standard' }, r: { val: 'future' }, n: { val: 'nurture', due: addDays(TODAY, 3) } }),
  info: () => plan({ u: { val: 'standard' }, r: { val: 'info' }, n: { val: 'getinfo', due: addDays(TODAY, 3) } }),
  urgentInfo: () => plan({ u: { val: 'urgent' }, r: { val: 'info' }, n: { val: 'assess', due: addDays(TODAY, 3) } }),
  urgentFuture: () => plan({ u: { val: 'urgent' }, r: { val: 'future' }, n: { val: 'assess', due: addDays(TODAY, 3) } }),
  picked: () => plan({ u: { val: 'review' }, r: { val: 'ready' }, n: { val: 'assess', due: addDays(TODAY, 3) } }),
  closed: () => plan({ u: { val: 'standard' }, r: { val: 'ready' }, n: { val: 'close', by: 'Melanie', at: '2026-12-05T03:00:00Z' },
    c: { reason: 'other', text: 'SECRET CLOSE TEXT', by: 'Melanie', at: '2026-12-05T03:00:00Z' } }),
};
const DEADLINE = { deadlineDate: '2027-01-20' };

test('Part B words: sheets in order, their words from LANES (never copied), the PB4-Q13 day; LANES / LANE_ORDER unchanged', () => {
  assert.deepEqual(R.SHEET_ORDER, ['today', 'triage', 'urgent-ready', 'standard-ready', 'urgent-unclear', 'getting-info', 'future', 'no-fit']);
  assert.deepEqual(R.SHEET_WORDS, {
    today: 'Today', triage: 'Needs triage', 'urgent-ready': 'Urgent + ready', 'standard-ready': 'Standard + ready',
    'urgent-unclear': 'Urgent + unclear', 'getting-info': 'Getting information', future: 'Future potential',
    'no-fit': 'No service fit', closed: 'Closed', '': 'All',
  });
  assert.equal(R.SHEET_NOFIT, 'No service fit');
  assert.equal(R.TRIAGE_FROM_DAY, '2026-12-01');
  assert.equal(R.LANE_UNREAD, 'Could not read');
  assert.ok(!Object.values(R.LANES).includes(R.LANE_UNREAD), 'not a LANES word: LANES goes to the live lead page as it is');
  assert.deepEqual(R.LANES, { red: 'Urgent + ready', orange: 'Urgent + unclear', green: 'Standard + ready', blue: 'Future potential', info: 'Getting information', grey: 'Closed', '': 'Not classified' });
  assert.deepEqual(R.LANE_ORDER, ['red', 'orange', 'green', 'info', 'blue', '', 'grey']);
});

test('closedInForce: closed → true; closed then Not Wanted / booked → false; c without the Close step → false; closing off → false', () => {
  const c = P.closed();
  assert.equal(R.closedInForce(lead({}), c, true), true);
  assert.equal(R.closedInForce(lead({}), c, false), false, 'closing off');
  assert.equal(R.closedInForce(lead({}), null, true), false, 'unread');
  assert.equal(R.closedInForce(lead({ outcome: 'Not Wanted' }), c, true), false, 'closed then Not Wanted');
  assert.equal(R.closedInForce(lead({ bookingStatus: 'Booked' }), c, true), false, 'closed then booked');
  assert.equal(R.closedInForce(lead({ conversionStatus: 'Retained' }), c, true), false, 'closed then signed');
  assert.equal(R.closedInForce(lead({}), plan({ ...c, n: { val: 'consultation', due: TODAY } }), true), false, 'c with a step that is not Close');

  // duty.closed is the in-force rule: closed then Not Wanted is not open, not triage, lane from u / r.
  const nw = R.duty(lead({ outcome: 'Not Wanted', leadOwner: 'Melanie' }), c, TODAY, true);
  assert.deepEqual([nw.closed, nw.open, nw.triage, nw.today, nw.lane], [false, false, false, false, 'green']);
  const inForce = R.duty(lead({ leadOwner: 'Melanie' }), c, TODAY, true);
  assert.deepEqual([inForce.closed, inForce.open, inForce.lane], [true, false, 'grey']);
});

test('duty: a saved Close step counts as no step while the lead is not closed (closing off) — Needs triage', () => {
  const left = R.duty(lead({ leadOwner: 'Melanie' }), P.closed(), TODAY, false);
  assert.equal(left.closed, false);
  assert.deepEqual(left.missing, ['next step', 'due date']);
  assert.equal(left.triage, true);
  assert.equal(left.lane, 'green');
  const shut = R.duty(lead({ leadOwner: 'Melanie' }), P.closed(), TODAY, true);
  assert.deepEqual(shut.missing, [], 'closed: the Close step needs no date');
});

test('listRow: exactly the key set; reviewWhy only with a review; close fields only when closed; never the close text, a phone or who saved', () => {
  const base = ['planState', 'lane', 'urgency', 'nextStep', 'due', 'overdue', 'review', 'today', 'triage', 'closed', 'missing', 'basics', 'client', 'actionKey', 'sheets', 'home'];   // home: the row's one category (2026-12-10), right after sheets
  const open = listRowOf({ phone: '4165550100', hasPhone: true }, { ...P.green(), u: { val: 'standard', by: 'Zelda Marker', at: '2026-12-01T10:00:00Z' } });
  assert.deepEqual(Object.keys(open), base);
  const rv = listRowOf(DEADLINE, P.green());
  assert.deepEqual(Object.keys(rv), [...base, 'reviewWhy']);
  assert.match(rv.reviewWhy, /^Deadline date 2027-01-20 \(in \d+ days\)$/);
  const closed = listRowOf({}, P.closed(), true);
  assert.deepEqual(Object.keys(closed), [...base, 'closeReason', 'closedBy', 'closedAt']);
  assert.deepEqual([closed.closeReason, closed.closedBy, closed.closedAt], ['other', 'Melanie', '2026-12-04'], 'the Toronto day (03:00 UTC is the evening before)');
  for (const r of [open, rv, closed]) {
    const j = JSON.stringify(r);
    assert.ok(!j.includes('SECRET CLOSE TEXT') && !j.includes('4165550100') && !j.includes('Zelda Marker'), j);
  }
});

test('listRow: every lane, its sheet, the effective urgency, next step, due and overdue', () => {
  const t = (p) => { const r = listRowOf({}, p); return [r.lane, r.urgency, r.nextStep, r.sheets.join(',')]; };
  assert.deepEqual(t(P.red()), ['red', 'urgent', 'consultation', 'urgent-ready']);
  assert.deepEqual(t(P.green()), ['green', 'standard', 'consultation', 'standard-ready']);
  assert.deepEqual(t(P.blue()), ['blue', 'standard', 'nurture', 'future']);
  assert.deepEqual(t(P.info()), ['info', 'standard', 'getinfo', 'today,getting-info'], 'getting information is on Today until done (A-Q3)');
  assert.deepEqual(t(P.urgentInfo()), ['orange', 'urgent', 'assess', 'urgent-unclear']);
  assert.deepEqual(t(P.urgentFuture()), ['orange', 'urgent', 'assess', 'urgent-unclear']);
  assert.deepEqual(t(plan({})), ['', '', '', 'triage'], 'not classified: Needs triage + All');
  const late = listRowOf({}, { ...P.green(), n: { val: 'consultation', due: addDays(TODAY, -2) } });
  assert.deepEqual([late.due, late.overdue, late.today], [addDays(TODAY, -2), true, true]);
});

test('listRow: unread → planState unread, no lane, no gaps, still on Needs triage; its review comes from the columns', () => {
  const u = listRowOf({}, '{not json');
  assert.deepEqual([u.planState, u.lane, u.nextStep, u.due, u.overdue, u.closed, u.triage, u.today, u.review], ['unread', '', '', '', false, false, true, false, false]);
  assert.deepEqual(u.missing, []);
  assert.deepEqual(u.sheets, ['triage']);
  const ur = listRowOf(DEADLINE, '{not json', true);
  assert.deepEqual([ur.review, ur.today, ur.triage, ur.lane, ur.closed], [true, true, true, '', false]);
  assert.deepEqual(ur.sheets, ['today', 'triage', 'urgent-unclear']);
  const old = listRowOf({}, '{not json', false, { phase: 'new', createdDay: '2026-11-20' });
  assert.deepEqual(old.sheets, ['triage'], 'an unread cell is not an empty cell: it stays on Needs triage (PB4-Q13)');
});

test('listRow: a review outside the 30-day pill window; a hand-picked review is orange with review:false and urgency review', () => {
  const far = listRowOf({ deadlineDate: '2025-01-01' }, P.green());
  assert.deepEqual([far.review, far.urgency, far.lane, far.today], [true, 'review', 'orange', true]);
  assert.match(far.reviewWhy, /passed/);
  const hand = listRowOf({}, P.picked());
  assert.deepEqual([hand.review, hand.urgency, hand.lane, hand.today], [false, 'review', 'orange', false]);
  assert.deepEqual(hand.sheets, ['urgent-unclear'], 'not on Today unless due');
  const handDue = listRowOf({}, { ...P.picked(), n: { val: 'assess', due: TODAY } });
  assert.deepEqual(handDue.sheets, ['today', 'urgent-unclear']);
});

test('sheetsOf: the table (PB4-Q1 / Q3 / FQ8 / FQ11, spec v4 §2.2)', () => {
  const sh = (o, p, closeOn, ctx) => listRowOf(o, p, closeOn, ctx).sheets;
  assert.deepEqual(sh(DEADLINE, plan({})), ['today', 'triage', 'urgent-unclear'], 'an open review with no plan');
  assert.deepEqual(sh({ ...DEADLINE, outcome: 'Newsletter' }, P.red()), ['urgent-unclear', 'no-fit'], 'Newsletter + red + open review');
  assert.deepEqual(sh({ outcome: 'Newsletter' }, P.red()), ['no-fit'], 'the Outcome wins over the lane');
  const cleared = plan({ ...P.red(), h: { sig: R.riskSig(DEADLINE), to: 'urgent' } });
  assert.deepEqual(sh({ ...DEADLINE, outcome: 'Newsletter' }, cleared), ['no-fit'], 'after "I have reviewed it"');
  assert.deepEqual(sh({ removalOrder: 'Yes', outcome: 'Webinar' }, plan({})), ['urgent-unclear', 'future'], 'Webinar with a removal order');
  assert.deepEqual(sh({ outcome: 'Webinar' }, P.green()), ['future']);
  assert.deepEqual(sh({ webinar: 'Yes' }, plan({})), ['future'], 'the Webinar mark alone');
  assert.deepEqual(sh({ outcome: 'Not Wanted' }, P.red()), [], 'Not Wanted: only under All (idea 12)');
  assert.deepEqual(sh({ outcome: 'Don’t Retain — Not Wanted' }, P.red()), []);
  assert.deepEqual(sh({ bookingStatus: 'Booked' }, P.red()), [], 'not open');
  assert.deepEqual(sh({ directConsult: 'New' }, plan({})), [], 'a direct consultation');
  assert.deepEqual(sh({}, P.closed(), true), ['closed']);
  assert.deepEqual(sh({ outcome: 'Not Wanted' }, P.closed(), true), [], 'closed then Not Wanted: under All, not Closed');
  assert.deepEqual(sh({}, P.closed(), false), ['triage', 'standard-ready'], 'closing off: normal sheets, Close counts as no step');
  assert.deepEqual(sh({ outcome: 'Follow-Up' }, P.green()), ['standard-ready'], 'Follow-Up keeps its lane');
  for (const r of [[DEADLINE, plan({})], [{ outcome: 'Newsletter' }, P.red()], [{}, P.info()]]) {
    const row = listRowOf(r[0], r[1]);
    assert.equal(row.today, row.sheets.includes('today'));
    assert.equal(row.triage, row.sheets.includes('triage'));
  }
  const nl = listRowOf({ ...DEADLINE, outcome: 'Newsletter' }, plan({}));
  assert.deepEqual([nl.today, nl.triage], [false, false], 'an Outcome lead leaves Today and Needs triage');
  // Sheets come out in SHEET_ORDER.
  for (const r of [sh(DEADLINE, plan({})), sh({ ...DEADLINE, outcome: 'Newsletter' }, P.red()), sh({ removalOrder: 'Yes', outcome: 'Webinar' }, plan({}))]) {
    const idx = r.map((x) => R.SHEET_ORDER.indexOf(x));
    assert.deepEqual(idx, idx.slice().sort((a, b) => a - b));
    assert.ok(idx.every((i) => i >= 0));
  }
});

test('oldUntouched (PB4-Q13 = B): received before 2026-12-01, never invited, empty cell', () => {
  assert.equal(R.oldUntouched({ phase: 'new', createdDay: '2026-11-30', cellEmpty: true }), true);
  assert.equal(R.oldUntouched({ phase: 'new', createdDay: '2026-12-01', cellEmpty: true }), false);
  assert.equal(R.oldUntouched({ phase: 'invite', createdDay: '2026-11-30', cellEmpty: true }), false);
  assert.equal(R.oldUntouched({ phase: 'expired', createdDay: '2026-11-30', cellEmpty: true }), false);
  assert.equal(R.oldUntouched({ phase: 'new', createdDay: '2026-11-30', cellEmpty: false }), false, 'a saved plan / an unread cell');
  assert.equal(R.oldUntouched({ phase: 'new', createdDay: '', cellEmpty: true }), false);
  assert.equal(R.oldUntouched({ phase: 'new', createdDay: '2026-02-30', cellEmpty: true }), false, 'not a day');
  assert.equal(R.oldUntouched(undefined), false);

  const old = { phase: 'new', createdDay: '2026-11-20' };
  assert.deepEqual(listRowOf({}, null, false, old).sheets, [], 'off Needs triage, still under All');
  assert.equal(listRowOf({}, null, false, old).triage, false);
  assert.deepEqual(listRowOf({}, plan({ u: { val: 'standard' } }), false, old).sheets, ['triage'], 'a saved plan brings it back');
  assert.deepEqual(listRowOf({}, null, false, { phase: 'new', createdDay: '2026-12-03' }).sheets, ['triage']);
  assert.deepEqual(listRowOf({}, null, false, { phase: 'expired', createdDay: '2026-11-20' }).sheets, ['triage'], 'invited before: stays');
  const dl = listRowOf(DEADLINE, null, false, old);
  assert.deepEqual(dl.sheets, ['today', 'urgent-unclear'], 'a deadline lead stays on Urgent + unclear and Today');
  assert.deepEqual([dl.today, dl.triage], [true, false]);
});

test('actionKey: clients first, then a review, overdue oldest first, then the lane order; unread sorts with Not classified', () => {
  const k = (o, p) => listRowOf(o, p).actionKey;
  const keys = [
    k({ relationshipWithTdot: PREVIOUS }, P.green()),
    k({ priority: 'Existing Client' }, plan({})),
    k(DEADLINE, P.green()),
    k({}, { ...P.green(), n: { val: 'consultation', due: addDays(TODAY, -9) } }),
    k({}, { ...P.green(), n: { val: 'consultation', due: addDays(TODAY, -2) } }),
    k({}, P.red()),
    k({}, P.urgentInfo()),
    k({}, P.green()),
    k({}, P.info()),
    k({}, P.blue()),
    k({}, plan({})),
  ];
  assert.deepEqual(keys.slice().sort(), keys);
  assert.equal(new Set(keys.slice(5)).size, 6, 'each lane its own place');
  assert.equal(k({}, '{bad'), k({}, plan({})), 'unread = Not classified');
  assert.equal(listRowOf({ priority: 'Existing Client' }, plan({})).client, 'existing');
  assert.equal(listRowOf({ relationshipWithTdot: PREVIOUS }, plan({})).client, 'previous');
  assert.equal(listRowOf({}, plan({})).client, '');
});

// ─── the ONE home of a lead: the category tabs of the Leads list (2026-12-10, build spec §2) ───────────────────

const HOME_IDS = ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info', 'closed', 'not-wanted'];
// "I have reviewed it": the review cleared for THIS lead's risk signals (as leadPlanRules.mergeClearReview stamps it).
const clearedFor = (p, o) => plan({ ...p, h: { sig: R.riskSig(lead(o)), to: 'urgent' } });
const STAMP = ['Melanie', '2026-12-06T15:00:00Z'];
// The list's two filters as the page runs them (the real engine add-on, never a copy).
const LIST_FLAGS = require('../src/routes/leadsTableFilters').leadsTableCore({ lq: true, words: require('../src/routes/leadsTableFilters').LEADS_PLAN_WORDS }).FLAGS;

test('home words: the seven tabs in the look\'s order; labels from LANES (never copied) but the two new ones; the five chart lines; a hover hint for each tab; plain text', () => {
  assert.deepEqual(R.HOME_ORDER, ['urgent-ready', 'urgent-unclear', 'standard-ready', 'future', 'no-fit', 'none', 'getting-info']);
  assert.ok(!R.HOME_ORDER.includes('closed') && !R.HOME_ORDER.includes('not-wanted'), 'Closed is appended by the list add-on; Not Wanted has no tab');
  assert.deepEqual(R.HOME_WORDS, {
    'urgent-ready': R.LANES.red, 'urgent-unclear': R.LANES.orange, 'standard-ready': R.LANES.green, future: R.LANES.blue,
    'no-fit': 'No current service fit', none: 'Not classified yet', 'getting-info': R.LANES.info, closed: R.LANES.grey, '': 'All',
  });
  assert.deepEqual([R.HOME_NOFIT, R.HOME_NONE], ['No current service fit', 'Not classified yet']);
  assert.deepEqual(Object.keys(R.HOME_WORDS).sort(), [...R.HOME_ORDER, 'closed', ''].sort(), 'a label for every tab, All and Closed');
  // the five cards = the first five tabs; their lines are the chart's subtitles, word for word
  assert.deepEqual(Object.keys(R.HOME_HINTS), R.HOME_ORDER.slice(0, 5));
  assert.deepEqual(R.HOME_HINTS, {
    'urgent-ready': 'High priority, likely retainable', 'urgent-unclear': 'Urgent need, more review required',
    'standard-ready': 'Not urgent, but retainable now', future: 'Not ready now, but may convert', 'no-fit': 'Not eligible or not viable at this time',
  });
  // a hover hint for every tab, All ('') and Closed; a "comes here when" sentence for every tab but Not classified yet and All
  assert.deepEqual(Object.keys(R.HOME_TIPS).sort(), [...R.HOME_ORDER, 'closed', ''].sort());
  assert.deepEqual(Object.keys(R.HOME_HOW).sort(), [...R.HOME_ORDER.filter((k) => k !== 'none'), 'closed'].sort());
  // DRAFT words (build spec §3.1 / §5.6): pinned so a change is seen; they change only with Faran's word
  // (2026-12-10: the Urgent + unclear and Not classified yet words follow answer A1 = B — a lead saved as Urgent with no
  // readiness is under Urgent + unclear — so both stay true. Still drafts. The same day, after review: the two Urgent +
  // unclear sentences said in fewer words — "Urgent and not marked Ready now" covers no readiness chosen, Information
  // needed and Future opportunity — and the "comes here when" sentence names a hand-picked Human review required too.)
  assert.deepEqual(R.HOME_TIPS, {
    'urgent-ready': 'Lead plan saved as Urgent and Ready now',
    'urgent-unclear': 'An automatic review is open (deadline date, removal order, CBSA or IRCC letter, Priority Critical), or the Lead plan says Urgent and is not marked Ready now, or Human review required',
    'standard-ready': 'Lead plan saved as Standard and Ready now',
    future: 'Lead plan saved as Standard and Future opportunity, or the Outcome is Webinar',
    'no-fit': 'The Outcome is Newsletter',
    none: 'No category yet: the Lead plan is not saved, has no urgency yet, says Standard with no readiness yet, or could not be read',
    'getting-info': 'Lead plan saved as Standard and Information needed',
    '': 'Every card, Not classified yet and Getting information together, and Not Wanted leads',
    closed: 'Closed in the Lead plan. Not counted in All',
  });
  assert.deepEqual(R.HOME_HOW, {
    'urgent-ready': 'A lead comes here when someone saves its Lead plan as Urgent and Ready now.',
    'urgent-unclear': 'A lead comes here when an automatic review is open on it (a deadline date, a removal order, a CBSA or IRCC letter, or Priority Critical), or its Lead plan is saved as Urgent and not marked Ready now, or as Human review required.',
    'standard-ready': 'A lead comes here when someone saves its Lead plan as Standard and Ready now.',
    future: 'A lead comes here when its Lead plan is saved as Standard and Future opportunity, or its Outcome is Webinar.',
    'no-fit': 'A lead comes here when its Outcome is Newsletter.',
    'getting-info': 'A lead comes here when its Lead plan is saved as Standard and Information needed.',
    closed: 'A lead comes here when someone closes it in its Lead plan.',
  });
  // every word goes into a page script (JSON) and the chart lines into CSS: plain text only
  for (const o of [R.HOME_WORDS, R.HOME_HINTS, R.HOME_TIPS, R.HOME_HOW]) for (const w of Object.values(o)) assert.doesNotMatch(w, /[<>"\\`]|\$\{/, w);
  // the sheets layer's own words are untouched
  assert.equal(R.SHEET_WORDS['no-fit'], 'No service fit');
  assert.equal(R.LANES[''], 'Not classified');
});

test('the draft words of Urgent + unclear and Not classified yet are true: each way in that the sentences name is a way in by the rules, and the rules have no way in the sentences leave out (answer A1 = B, 2026-12-10)', () => {
  const tip = R.HOME_TIPS['urgent-unclear'], how = R.HOME_HOW['urgent-unclear'], none = R.HOME_TIPS.none;
  // the three ways in, named with the options' own words — in the hover hint AND in the "comes here when" sentence
  for (const [name, w] of [['hover hint', tip], ['comes here when', how]]) {
    assert.match(w, /automatic review is open/, name + ': an open automatic review');
    assert.ok(w.includes(R.URGENCY.urgent + ' and ') && w.includes('not marked ' + R.READINESS.ready), name + ': Urgent and not marked Ready now');
    assert.ok(w.includes(R.URGENCY.review), name + ': a hand-picked Human review required');
    assert.doesNotMatch(w, /readiness is not chosen yet or is not/, name + ': the sentence that could be read two ways is gone');
  }
  assert.match(none, /is not saved/);
  assert.match(none, /has no urgency yet/);
  assert.ok(none.includes(R.URGENCY.standard + ' with no readiness yet'));
  assert.match(none, /could not be read/);
  // the rules, on a lead with no Outcome and no risk signal: every urgency × readiness × with / without a next step
  const U = [null, 'urgent', 'standard', 'review'], RD = [null, 'ready', 'future', 'info'], N = [null, { val: 'assess', due: addDays(TODAY, 3) }];
  let unclear = 0, unsorted = 0;
  for (const u of U) for (const r of RD) for (const n of N) {
    const p = plan({ ...(u ? { u: { val: u } } : {}), ...(r ? { r: { val: r } } : {}), ...(n ? { n } : {}) });
    const home = listRowOf({}, p, false, { phase: 'new', createdDay: '2026-12-05' }).home;
    const saysUnclear = (u === 'urgent' && r !== 'ready') || u === 'review';   // "Urgent and not marked Ready now, or Human review required"
    const saysNone = !u || (u === 'standard' && !r);                           // "has no urgency yet, says Standard with no readiness yet"
    assert.equal(home === 'urgent-unclear', saysUnclear, 'Urgent + unclear: ' + JSON.stringify([u, r, !!n]));
    assert.equal(home === 'none', saysNone, 'Not classified yet: ' + JSON.stringify([u, r, !!n]));
    unclear += saysUnclear ? 1 : 0; unsorted += saysNone ? 1 : 0;
  }
  assert.deepEqual([unclear, unsorted], [14, 10]);
  // "not saved" and "could not be read": Not classified yet; an open automatic review: Urgent + unclear, whatever is saved or not
  assert.equal(listRowOf({}, null).home, 'none');
  assert.equal(listRowOf({}, '{not json').home, 'none');
  for (const p of [null, '{not json', plan({ u: { val: 'standard' } }), P.green(), P.red()]) assert.equal(listRowOf(DEADLINE, p).home, 'urgent-unclear');
});

test('homeOf: the truth table (build spec §2.2) — one home per lead, first match wins', () => {
  const DL = DEADLINE;
  const half = { urgency: () => plan({ u: { val: 'standard' } }), readiness: () => plan({ r: { val: 'ready' } }) };
  // [row of the spec's table, the lead, its fields, its cell (object | text | null), closing on?, the home]
  const TABLE = [
    [1, 'no plan saved, no risk signal, no outcome', {}, null, false, 'none'],
    [2, 'no plan + a Deadline Date (open review)', DL, null, false, 'urgent-unclear'],
    [3, 'no plan + a Deadline Date that has passed', { deadlineDate: '2025-01-01' }, null, false, 'urgent-unclear'],
    [4, 'no plan + removal order', { removalOrder: 'Yes' }, null, false, 'urgent-unclear'],
    [5, 'no plan + Priority Critical', { priority: 'Critical' }, null, false, 'urgent-unclear'],
    [6, 'plan Urgent + Ready now', {}, P.red(), false, 'urgent-ready'],
    [7, 'plan Urgent + Ready now + open deadline review', DL, P.red(), false, 'urgent-unclear'],
    [8, 'the same lead after "I have reviewed it"', DL, clearedFor(P.red(), DL), false, 'urgent-ready'],
    [9, 'plan Urgent + Information needed', {}, P.urgentInfo(), false, 'urgent-unclear'],
    [10, 'plan Urgent + Future opportunity', {}, P.urgentFuture(), false, 'urgent-unclear'],
    [11, 'plan "Human review required" (picked by hand)', {}, P.picked(), false, 'urgent-unclear'],
    [12, 'plan Standard + Ready now', {}, P.green(), false, 'standard-ready'],
    [13, 'plan Standard + Future opportunity', {}, P.blue(), false, 'future'],
    [14, 'plan Standard + Information needed', {}, P.info(), false, 'getting-info'],
    [15, 'Outcome Webinar, plan Standard + Ready now (the Outcome wins over the lane)', { outcome: 'Webinar' }, P.green(), false, 'future'],
    [16, 'the Webinar mark only, no plan', { webinar: 'Yes' }, null, false, 'future'],
    [17, 'Outcome Webinar + open deadline review (Q2 = A: the review wins)', { ...DL, outcome: 'Webinar' }, null, false, 'urgent-unclear'],
    [18, 'Outcome Webinar, the review cleared', { ...DL, outcome: 'Webinar' }, clearedFor({}, { ...DL, outcome: 'Webinar' }), false, 'future'],
    [19, 'Outcome Newsletter, plan Urgent + Ready now', { outcome: 'Newsletter' }, P.red(), false, 'no-fit'],
    [20, 'Outcome Newsletter + open deadline review', { ...DL, outcome: 'Newsletter' }, P.red(), false, 'urgent-unclear'],
    [21, 'Outcome Follow-Up, plan Standard + Ready now (follows the lane)', { outcome: 'Follow-Up' }, P.green(), false, 'standard-ready'],
    [22, 'Outcome Follow-Up, no plan', { outcome: 'Follow-Up' }, null, false, 'none'],
    [23, 'Outcome Not Wanted, plan Urgent + Ready now', { outcome: 'Not Wanted' }, P.red(), false, 'not-wanted'],
    [24, 'Outcome Not Wanted + a Deadline Date', { ...DL, outcome: 'Not Wanted' }, null, false, 'not-wanted'],
    [25, 'the plan cell could not be read', {}, '{not json', false, 'none'],
    [26, 'the plan cell could not be read + a Deadline Date', DL, '{not json', false, 'urgent-unclear'],
    [27, 'only urgency saved (half a plan)', {}, half.urgency(), false, 'none'],
    [28, 'only readiness saved (half a plan)', {}, half.readiness(), false, 'none'],
    [29, 'closed in the Lead plan, closing ON', {}, P.closed(), true, 'closed'],
    [30, 'closed + a Deadline Date, closing ON (closed wins)', DL, P.closed(), true, 'closed'],
    [31, 'closed, then Outcome Not Wanted, closing ON', { outcome: 'Not Wanted' }, P.closed(), true, 'not-wanted'],
    [32, 'closed in the Lead plan, closing OFF (the lane of what was saved)', {}, P.closed(), false, 'standard-ready'],
  ];
  assert.deepEqual(TABLE.map((c) => c[0]), Array.from({ length: 32 }, (_, i) => i + 1), 'rows 1 to 32, each once');
  for (const [n, words, o, c, closeOn, want] of TABLE) {
    const row = listRowOf(o, c, closeOn);
    assert.equal(row.home, want, `row ${n}: ${words}`);
    assert.ok(HOME_IDS.includes(row.home), `row ${n}: a known id`);
    // the same answer from homeOf itself, fed the row's own duty
    const l = lead({ leadOwner: 'Melanie', ...o, leadPlan: typeof c === 'string' ? c : cell(c) });
    const parsed = R.parse(l.leadPlan);
    assert.equal(R.homeOf(l, R.duty(l, parsed.ok ? parsed.plan : null, TODAY, closeOn), parsed.ok), want, `row ${n}: homeOf`);
  }
  // Row 27 ("only urgency saved") is written with Standard: it stays Not classified yet. The same half plan saved as
  // Urgent is row 40 of the spec's table — Urgent + unclear, by answer A1 = B (Faran, 2026-12-10): the next test.
});

test('homeOf: the rows added after review (build spec §2.2, rows 33–41; rows 33 and 40 by answer A1 = B) — the home and the list\'s two filters, Due today and Plan not finished', () => {
  // ANSWER A1 = B (build spec §13; Faran, 2026-12-10, "go with B"): a lead saved as Urgent with no readiness — after
  // "I have reviewed it" = Urgent with nothing else saved (row 33), or with only urgency saved as Urgent (row 40) —
  // "stays under 'Urgent + unclear' until its plan is finished". It is still "Plan not finished" (readiness is missing)
  // and not "Due today" (no review is open and nothing is due).
  const DL = DEADLINE;
  const later = addDays(TODAY, 3);
  // [row, the lead, its fields, its cell, closing on?, the home, Due today, Plan not finished]
  const TABLE = [
    [33, 'no plan + a Deadline Date, then "I have reviewed it" = Urgent (nothing else saved)', DL, R.mergeClearReview({}, lead(DL), 'urgent', ...STAMP), false, 'urgent-unclear', false, true],
    [34, 'no plan + a Deadline Date, then "I have reviewed it" = Standard', DL, R.mergeClearReview({}, lead(DL), 'standard', ...STAMP), false, 'none', false, true],
    [35, 'plan Urgent + Information needed + a Deadline Date, then "I have reviewed it" = Urgent', DL,
      R.mergeClearReview(plan({ u: { val: 'urgent' }, r: { val: 'info' }, n: { val: 'assess', due: later } }), lead(DL), 'urgent', ...STAMP), false, 'urgent-unclear', false, false],
    [36, 'closed in the Lead plan + a Deadline Date, closing OFF (closed while closing was on, then the switch was turned off)', DL, P.closed(), false, 'urgent-unclear', true, true],
    [37, '"Human review required" picked by hand, a full plan, the next step due later', {}, P.picked(), false, 'urgent-unclear', false, false],
    [38, 'Outcome Webinar + open deadline review, nothing saved', { ...DL, outcome: 'Webinar' }, null, false, 'urgent-unclear', true, false],
    [39, 'no plan + open deadline review, no outcome', DL, null, false, 'urgent-unclear', true, true],
    [40, 'only urgency saved, as Urgent (no review ever)', {}, plan({ u: { val: 'urgent' } }), false, 'urgent-unclear', false, true],
    [41, 'Outcome Newsletter + open deadline review', { ...DL, outcome: 'Newsletter' }, null, false, 'urgent-unclear', true, false],
  ];
  assert.deepEqual(TABLE.map((c) => c[0]), [33, 34, 35, 36, 37, 38, 39, 40, 41], 'rows 33 to 41, each once');
  for (const [n, words, o, c, closeOn, home, due, unfinished] of TABLE) {
    const row = listRowOf(o, c, closeOn, { phase: 'new', createdDay: '2026-12-05' });
    assert.deepEqual([row.home, LIST_FLAGS.dueToday.test(row), LIST_FLAGS.unfinished.test(row)], [home, due, unfinished], `row ${n}: ${words}`);
  }
  // Due today is wider than the row's own "today" only for an open review that has an Outcome (rows 38, 41)
  const web = listRowOf({ ...DL, outcome: 'Webinar' }, null);
  assert.deepEqual([web.today, web.review, web.home, LIST_FLAGS.dueToday.test(web)], [false, true, 'urgent-unclear', true]);
  // …and after "I have reviewed it" that lead is on its Outcome's card and no longer due
  const done = listRowOf({ ...DL, outcome: 'Webinar' }, clearedFor({}, { ...DL, outcome: 'Webinar' }));
  assert.deepEqual([done.review, done.home, LIST_FLAGS.dueToday.test(done)], [false, 'future', false]);
  // Plan not finished is the row's "triage", nothing more (PB4-Q13 unchanged: an old, never-invited lead with no plan is left out)
  const old = listRowOf({}, null, false, { phase: 'new', createdDay: '2026-11-20' });
  assert.deepEqual([old.home, old.triage, LIST_FLAGS.unfinished.test(old)], ['none', false, false]);
});

test('answer A1 = B (Faran, 2026-12-10): the lane of a lead saved as Urgent with no readiness is Urgent + unclear ONLY when the caller says the list is on; left out or false, every lane is the old one', () => {
  const U = ['urgent', 'standard', 'review', null], RD = ['ready', 'future', 'info', null];
  const extras = [{}, { removalOrder: 'Yes' }, { deadlineDate: '2026-01-01' }, { priority: 'Critical' }, { outcome: 'Newsletter' }, { outcome: 'Not Wanted' }];
  const mk = (u, r) => plan({ ...(u ? { u: { val: u } } : {}), ...(r ? { r: { val: r } } : {}) });
  let moved = 0;
  for (const u of U) for (const r of RD) for (const x of extras) for (const closedNow of [false, true]) {
    const l = lead(x), p = mk(u, r);
    const was = R.lane(l, p, closedNow);
    // false, and every value that is not exactly true, is the old rule (a caller that passes nothing changes nothing)
    for (const off of [false, undefined, null, 0, '', 'on', 1]) assert.equal(R.lane(l, p, closedNow, off), was, JSON.stringify([u, r, x, off]));
    const now = R.lane(l, p, closedNow, true);
    const alone = !closedNow && R.effectiveUrgency(l, p) === 'urgent' && !r;
    if (alone) { moved++; assert.deepEqual([was, now], ['', 'orange'], JSON.stringify([u, r, x])); } else assert.equal(now, was, JSON.stringify([u, r, x]));
  }
  assert.equal(moved, 3, 'only Urgent with no readiness and no review open: the three leads here with no risk signal (the lane never reads the Outcome — homeOf does, before the lane)');
  // the cases named in the answer's brief, one by one
  assert.equal(R.lane(lead({}), mk('urgent', null), false, true), 'orange', 'Urgent, no readiness: Urgent + unclear');
  assert.equal(R.LANES[R.lane(lead({}), mk('urgent', null), false, true)], 'Urgent + unclear');
  assert.equal(R.lane(lead({}), mk('standard', null), false, true), '', 'Standard, no readiness: Not classified');
  assert.equal(R.lane(lead({}), mk(null, 'ready'), false, true), '', 'only readiness saved: Not classified');
  assert.equal(R.lane(lead({}), mk(null, null), false, true), '', 'nothing saved: Not classified');
  assert.equal(R.lane(lead({}), mk('urgent', 'ready'), false, true), 'red', 'finished as Ready now: Urgent + ready');
  assert.equal(R.lane(lead({}), mk('urgent', null), true, true), 'grey', 'a closed lead stays Closed');
  // after "I have reviewed it" = Urgent with nothing else saved (the review is cleared: the urgency in force is Urgent)
  const DL = { deadlineDate: '2027-01-20' };
  const reviewed = R.mergeClearReview({}, lead(DL), 'urgent', 'Melanie', '2026-12-06T15:00:00Z');
  assert.deepEqual([R.lane(lead(DL), reviewed, false), R.lane(lead(DL), reviewed, false, true)], ['', 'orange']);
  // a NEW risk signal after that reopens the review: orange either way, as before
  assert.deepEqual([R.lane(lead({ ...DL, removalOrder: 'Yes' }), reviewed, false), R.lane(lead({ ...DL, removalOrder: 'Yes' }), reviewed, false, true)], ['orange', 'orange']);
});

test('answer A1 = B: duty with the list on moves ONLY the lane — the lead still has the readiness gap ("Plan not finished"), today and every other field are the same', () => {
  const plans = [plan({ u: { val: 'urgent' } }), plan({ u: { val: 'urgent' }, n: { val: 'assess', due: TODAY } }), plan({ u: { val: 'urgent' }, n: { due: addDays(TODAY, -2) } }),
    plan({ u: { val: 'standard' } }), plan({ r: { val: 'ready' } }), plan({}), null, P.red(), P.urgentInfo(), P.green(), P.picked(), P.closed()];
  const leads = [{}, { leadOwner: 'Melanie' }, DEADLINE, { outcome: 'Newsletter' }, { outcome: 'Webinar' }, { outcome: 'Not Wanted' }, { bookingStatus: 'Booked' }];
  let moved = 0;
  for (const o of leads) for (const p of plans) for (const closeOn of [false, true]) {
    const was = R.duty(lead(o), p, TODAY, closeOn), now = R.duty(lead(o), p, TODAY, closeOn, true);
    assert.deepEqual({ ...now, lane: was.lane }, was, 'every field but the lane: ' + JSON.stringify([o, p && p.u, closeOn]));
    assert.deepEqual(R.duty(lead(o), p, TODAY, closeOn, false), was, 'false = the old answer');
    if (now.lane !== was.lane) {
      moved++;
      assert.deepEqual([was.lane, now.lane, now.urgency, now.readiness], ['', 'orange', 'urgent', null]);
      assert.ok(now.missing.includes('readiness'), 'the readiness gap stays');
      if (now.open) assert.equal(now.triage, true, 'still "Plan not finished"');
    }
  }
  assert.ok(moved > 0);
  // the exact gaps of the lead of the answer: reviewed as Urgent, nothing else saved, a person set
  const d = R.duty(lead({ ...DEADLINE, leadOwner: 'Melanie' }), R.mergeClearReview({}, lead(DEADLINE), 'urgent', ...STAMP), TODAY, false, true);
  assert.deepEqual([d.lane, d.review, d.urgency, d.triage, d.today, d.missing], ['orange', false, 'urgent', true, false, ['readiness', 'next step', 'due date']]);
});

test('answer A1 = B on the list row: the home, the pill\'s lane, the sort key, the action order and the sheets all say Urgent + unclear; "Plan not finished" stays; everything else in the brief is unchanged', () => {
  const urgentOnly = plan({ u: { val: 'urgent' } });
  const CTX = { phase: 'new', createdDay: '2026-12-05' };
  const row = listRowOf({}, urgentOnly, false, CTX);
  assert.deepEqual([row.home, row.lane, row.urgency, row.planState], ['urgent-unclear', 'orange', 'urgent', 'ok']);
  assert.equal(R.HOME_WORDS[row.home], R.LANES[row.lane], 'the card and the pill carry the same words');
  assert.equal(R.LANES[row.lane], 'Urgent + unclear');
  assert.deepEqual([row.triage, LIST_FLAGS.unfinished.test(row), row.today, LIST_FLAGS.dueToday.test(row), row.review], [true, true, false, false, false]);
  assert.deepEqual(row.missing, ['readiness', 'next step', 'due date'], 'every "Missing" word stays');
  assert.deepEqual(row.sheets, ['triage', 'urgent-unclear'], 'the old sheets follow the same lane (no part of the row disagrees)');
  // the order: with the orange lane (after Urgent + ready, before Standard + ready), not with Not classified
  assert.equal(row.actionKey.split('|')[3], String(R.LANE_ORDER.indexOf('orange')));
  assert.equal(row.actionKey, listRowOf({}, P.urgentInfo(), false, CTX).actionKey, 'the same action order as a lead saved Urgent + Information needed with nothing overdue');
  // the list's own filter and sort read the row's lane (the real engine add-on, never a copy)
  const LF = require('../src/routes/leadsTableFilters');
  const spec = LF.leadsPlanAddOn(LF.leadsTableSpec(), { lq: true, words: LF.LEADS_PLAN_WORDS });
  assert.equal(spec.facets.lane.get(row), 'orange');
  assert.equal(spec.facets.lane.text(spec.facets.lane.get(row)), 'Urgent + unclear');
  assert.equal(spec.facets.home.get(row), 'urgent-unclear');
  assert.equal(spec.facets.home.text(spec.facets.home.get(row)), 'Urgent + unclear');
  assert.equal(spec.sorts.lane(row), R.LANE_ORDER.indexOf('orange'));
  // it stays there with a next step or a date saved, until readiness is saved
  assert.equal(listRowOf({}, plan({ u: { val: 'urgent' }, n: { val: 'assess', due: addDays(TODAY, 3) } }), false, CTX).home, 'urgent-unclear');
  assert.equal(listRowOf({}, plan({ u: { val: 'urgent' }, r: { val: 'ready' } }), false, CTX).home, 'urgent-ready', 'finished as Ready now: it moves to Urgent + ready');
  assert.equal(listRowOf({}, plan({ u: { val: 'urgent' }, r: { val: 'info' } }), false, CTX).home, 'urgent-unclear');
  // UNCHANGED — Standard with no readiness, only readiness, nothing saved, a cell that could not be read
  for (const [words, p] of [['Standard, no readiness', plan({ u: { val: 'standard' } })], ['only readiness', plan({ r: { val: 'ready' } })], ['a saved cell with no part', plan({})], ['nothing saved', null], ['could not be read', '{not json']]) {
    const r = listRowOf({}, p, false, CTX);
    assert.deepEqual([r.home, r.lane], ['none', ''], words);
  }
  // UNCHANGED — the Outcome still wins over the lane (Newsletter, Webinar, the webinar mark), Not Wanted is under All only
  assert.equal(listRowOf({ outcome: 'Newsletter' }, urgentOnly).home, 'no-fit');
  assert.equal(listRowOf({ outcome: 'Webinar' }, urgentOnly).home, 'future');
  assert.equal(listRowOf({ webinar: 'Yes' }, urgentOnly).home, 'future');
  assert.equal(listRowOf({ outcome: 'Not Wanted' }, urgentOnly).home, 'not-wanted');
  assert.equal(listRowOf({ outcome: 'Follow-Up' }, urgentOnly).home, 'urgent-unclear', 'Follow-Up has no home of its own: it follows the lane');
  // UNCHANGED — a closed lead stays Closed (closing on); with closing off the closure is not in force and the lane is what was saved
  const closedUrgent = plan({ u: { val: 'urgent' }, n: { val: 'close', by: 'Melanie', at: '2026-12-05T03:00:00Z' }, c: { reason: 'not-viable', by: 'Melanie', at: '2026-12-05T03:00:00Z' } });
  assert.deepEqual([listRowOf({}, closedUrgent, true).home, listRowOf({}, closedUrgent, true).lane], ['closed', 'grey']);
  assert.equal(listRowOf({}, closedUrgent, false).home, 'urgent-unclear');
  // UNCHANGED — an unread cell with an open review is still under Urgent + unclear by the review, its lane still empty
  const unread = listRowOf(DEADLINE, '{not json');
  assert.deepEqual([unread.home, unread.lane, unread.planState], ['urgent-unclear', '', 'unread']);
});

test('answer A1 = B: who is suggested for the next step does not move (the answer is about where the lead sits) — a lead saved as Urgent with no readiness gets no "consultant first" suggestion', () => {
  const opts = { roster: ROSTER };
  assert.deepEqual(R.suggestPerson(lead({}), plan({ u: { val: 'urgent' } }), 'Shermin', opts), { kind: 'none', names: [], text: '' });
  assert.equal(R.suggestPerson(lead({}), plan({ u: { val: 'urgent' }, n: { val: 'consultation' } }), 'Shermin', opts).text, 'Books the consultation');
  assert.equal(R.suggestPerson(lead({}), plan({ u: { val: 'urgent' }, r: { val: 'info' } }), 'Shermin', opts).kind, 'routed', 'Urgent + Information needed: as before');
});

test('homeOf: every answer is one of the nine known ids; a lead not on the list\'s open side has no tab; listRow\'s other fields do not move', () => {
  const plans = [null, '{not json', plan({}), P.red(), P.green(), P.blue(), P.info(), P.urgentInfo(), P.urgentFuture(), P.picked(), P.closed(),
    plan({ u: { val: 'urgent' } }), plan({ u: { val: 'standard' } }), plan({ r: { val: 'info' } })];
  const leads = [{}, DEADLINE, { removalOrder: 'Yes' }, { priority: 'Critical' }, { outcome: 'Webinar' }, { webinar: 'Yes' }, { outcome: 'Newsletter' }, { outcome: 'Follow-Up' },
    { outcome: 'Not Wanted' }, { outcome: 'Don’t Retain — Not Wanted' }, { ...DEADLINE, outcome: 'Webinar' }, { ...DEADLINE, outcome: 'Not Wanted' }, { bookingStatus: 'Booked' }, { directConsult: 'New' }];
  const seen = new Set();
  for (const o of leads) for (const p of plans) for (const closeOn of [false, true]) {
    const row = listRowOf(o, p, closeOn);
    assert.ok(HOME_IDS.includes(row.home), JSON.stringify([o, row.home]));
    assert.equal(typeof row.home, 'string');
    seen.add(row.home);
    // one home, and it agrees with the fields the row already had
    if (row.closed) assert.equal(row.home, 'closed');
    else assert.notEqual(row.home, 'closed', 'closed only while the closure is in force');
    if (row.review && !row.closed && row.home !== 'not-wanted') assert.equal(row.home, 'urgent-unclear', 'an open review wins (Q2 = A)');
    // answer A1 = B (2026-12-10): a readable plan in force as Urgent is never under Not classified yet, whatever else is saved
    if (row.planState === 'ok' && row.urgency === 'urgent') assert.notEqual(row.home, 'none', JSON.stringify([o, p]));
    // sheets / today / triage are exactly what they were (the sheets layer's own tests pin their values)
    assert.equal(row.today, row.sheets.includes('today'));
    assert.equal(row.triage, row.sheets.includes('triage'));
    assert.deepEqual(Object.keys(row).slice(0, 16), ['planState', 'lane', 'urgency', 'nextStep', 'due', 'overdue', 'review', 'today', 'triage', 'closed', 'missing', 'basics', 'client', 'actionKey', 'sheets', 'home']);
  }
  assert.deepEqual([...seen].sort(), HOME_IDS.slice().sort(), 'every id is reached');
  // not open and not closed (booked, a direct consultation — never on the Leads list): no tab of its own
  assert.equal(listRowOf({ bookingStatus: 'Booked' }, P.red()).home, 'not-wanted');
  assert.equal(listRowOf({ directConsult: 'New' }, null).home, 'not-wanted');
  // Not Wanted in its long form too
  assert.equal(listRowOf({ outcome: 'Don’t Retain — Not Wanted' }, P.red()).home, 'not-wanted');
});
