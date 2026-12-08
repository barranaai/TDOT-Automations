'use strict';

// When is a lead URGENT? (Leads "at a glance", Faran's decision 2, 2026-12-08.)
// ONE rule (services/leadUrgency) for the Leads list pill, the "Urgent only" filter and
// the lead page's URGENT chip and banner — behind the switch LEADS_GLANCE:
//   off = today's rule exactly; on = removal order, CBSA / IRCC letter, or a deadline
//   from 14 days ago up to 30 days ahead (Toronto days, both ends counted).

const test = require('node:test');
const assert = require('node:assert/strict');

const U = require('../src/services/leadUrgency');
const features = require('../config/features');
const portal = require('../src/services/consultantPortalService');
const snap = require('../src/services/leadSnapshot');

const TIGHT = { tight: true };
// Mon 7 Dec 2026, 10:30 am Toronto (EST, UTC−5).
const NOW = Date.parse('2026-12-07T15:30:00Z');

function withSwitch(v, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEADS_GLANCE'), old = process.env.LEADS_GLANCE;
  if (v == null) delete process.env.LEADS_GLANCE; else process.env.LEADS_GLANCE = v;
  const back = () => { if (had) process.env.LEADS_GLANCE = old; else delete process.env.LEADS_GLANCE; };
  let out;
  try { out = fn(); } catch (e) { back(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}

test('the switch LEADS_GLANCE: off unless exactly on (any case, spaces trimmed)', () => {
  for (const [v, want] of [[null, 'off'], ['', 'off'], ['off', 'off'], ['ON', 'on'], [' on ', 'on'], ['yes', 'off'], ['true', 'off'], ['1', 'off'], ['report', 'off']]) {
    withSwitch(v, () => {
      assert.equal(features.leadsGlanceMode(), want, `LEADS_GLANCE=${JSON.stringify(v)}`);
      assert.equal(features.leadsGlanceOn(), want === 'on');
    });
  }
});

test('the window: today + 30 is in, + 31 out; today − 14 is in, − 15 out; today itself in', () => {
  assert.equal(U.URGENT_DEADLINE_AHEAD_DAYS, 30);
  assert.equal(U.URGENT_DEADLINE_PAST_DAYS, 14);
  const cases = [
    ['2026-12-07', true],   // today
    ['2027-01-06', true],   // + 30 (across the year end)
    ['2027-01-07', false],  // + 31
    ['2026-11-23', true],   // − 14
    ['2026-11-22', false],  // − 15
    ['2027-06-01', false],  // months away
    ['2025-01-15', false],  // long passed
  ];
  for (const [d, want] of cases) {
    assert.equal(U.deadlineIsNear(d, NOW), want, d);
    assert.equal(U.isUrgentLead({ deadlineDate: d }, NOW, TIGHT), want, `isUrgentLead ${d}`);
    assert.deepEqual(U.urgentReasons({ deadlineDate: d }, NOW, TIGHT), want ? ['deadline'] : [], `urgentReasons ${d}`);
  }
});

test('the window is counted in TORONTO days: one minute either side of Toronto midnight', () => {
  // 23:59 Sun 6 Dec Toronto = 04:59 UTC on 7 Dec — still the 6th in Toronto.
  const before = Date.parse('2026-12-07T04:59:00Z'), after = Date.parse('2026-12-07T05:00:00Z');
  assert.equal(U.deadlineIsNear('2027-01-05', before), true, '6 Dec + 30');
  assert.equal(U.deadlineIsNear('2027-01-06', before), false, 'the 6th still: + 31 is out, though UTC already says the 7th');
  assert.equal(U.deadlineIsNear('2027-01-06', after), true, 'midnight Toronto: the 7th, + 30 now in');
  assert.equal(U.deadlineIsNear('2026-11-22', before), true, '6 Dec − 14');
  assert.equal(U.deadlineIsNear('2026-11-22', after), false, '7 Dec − 15');
});

test('the window across the DST changes (8 Mar and 1 Nov 2026): Toronto midnight moves, the days do not', () => {
  // Spring forward: 8 Mar 2026. 23:59 Sun 8 Mar EDT = 03:59 UTC on 9 Mar; midnight 9 Mar EDT = 04:00 UTC.
  const sprBefore = Date.parse('2026-03-09T03:59:00Z'), sprAfter = Date.parse('2026-03-09T04:00:00Z');
  assert.equal(U.deadlineIsNear('2026-04-07', sprBefore), true, '8 Mar + 30');
  assert.equal(U.deadlineIsNear('2026-04-08', sprBefore), false, '8 Mar + 31');
  assert.equal(U.deadlineIsNear('2026-04-08', sprAfter), true, '9 Mar + 30');
  assert.equal(U.deadlineIsNear('2026-02-22', sprBefore), true, '8 Mar − 14 (window starts before the change)');
  assert.equal(U.deadlineIsNear('2026-02-22', sprAfter), false, '9 Mar − 15');
  // The night of the change itself: 04:30 UTC on 8 Mar is 11:30 pm Sat 7 Mar EST.
  assert.equal(U.deadlineIsNear('2026-02-21', Date.parse('2026-03-08T04:30:00Z')), true, '7 Mar − 14');
  // Fall back: 1 Nov 2026. 23:59 Sat 31 Oct EDT = 03:59 UTC; midnight 1 Nov EDT = 04:00 UTC.
  const fallBefore = Date.parse('2026-11-01T03:59:00Z'), fallAfter = Date.parse('2026-11-01T04:00:00Z');
  assert.equal(U.deadlineIsNear('2026-11-30', fallBefore), true, '31 Oct + 30');
  assert.equal(U.deadlineIsNear('2026-12-01', fallBefore), false, '31 Oct + 31');
  assert.equal(U.deadlineIsNear('2026-12-01', fallAfter), true, '1 Nov + 30');
  // After the change Toronto is UTC−5: 04:30 UTC on 2 Nov is still 1 Nov.
  assert.equal(U.deadlineIsNear('2026-12-02', Date.parse('2026-11-02T04:30:00Z')), false, 'still 1 Nov: + 31');
  assert.equal(U.deadlineIsNear('2026-12-02', Date.parse('2026-11-02T05:00:00Z')), true, '2 Nov + 30');
  // A leap day inside the window.
  assert.equal(U.deadlineIsNear('2028-02-29', Date.parse('2028-02-15T17:00:00Z')), true);
});

test('a removal order or a CBSA / IRCC letter is ALWAYS urgent, whatever the deadline', () => {
  for (const dl of ['', '2030-01-01', '2020-01-01', 'garbage', undefined]) {
    assert.equal(U.isUrgentLead({ removalOrder: 'Yes', deadlineDate: dl }, NOW, TIGHT), true, `removal, deadline ${dl}`);
    assert.equal(U.isUrgentLead({ enforcementLetter: 'Yes', deadlineDate: dl }, NOW, TIGHT), true, `letter, deadline ${dl}`);
  }
  assert.deepEqual(U.urgentReasons({ removalOrder: 'Yes', enforcementLetter: 'Yes', deadlineDate: '2026-12-10' }, NOW, TIGHT), ['removal', 'letter', 'deadline']);
  // Only a plain Yes counts — "Not sure" and "No" do not.
  assert.equal(U.isUrgentLead({ removalOrder: 'Not sure', enforcementLetter: 'No' }, NOW, TIGHT), false);
  assert.equal(U.isUrgentLead({ removalOrder: 'yes' }, NOW, TIGHT), false, 'the column holds "Yes" exactly, as today');
});

test('a blank, missing or unreadable deadline never makes a lead urgent (tight rule)', () => {
  for (const dl of ['', '   ', null, undefined, 'soon', 'ASAP', '2026-02-30', '2026-13-01', '07/12/2026', '2026-12', {}, [], 20261210, true]) {
    assert.equal(U.deadlineIsNear(dl, NOW), false, `deadline ${JSON.stringify(dl)}`);
    assert.equal(U.isUrgentLead({ deadlineDate: dl }, NOW, TIGHT), false, `isUrgentLead ${JSON.stringify(dl)}`);
  }
  assert.equal(U.isUrgentLead(null, NOW, TIGHT), false);
  assert.equal(U.isUrgentLead({}, NOW, TIGHT), false);
  // A clock that is not a time: never urgent by the deadline.
  assert.equal(U.deadlineIsNear('2026-12-07', NaN), false);
  assert.equal(U.deadlineIsNear('2026-12-07', 'not a time'), false);
  // Spaces around a real day are fine; an instant with its zone is read on its Toronto day.
  assert.equal(U.deadlineIsNear(' 2026-12-10 ', NOW), true);
  assert.equal(U.deadlineIsNear('2027-01-07T03:00:00Z', NOW), true, '10 pm 6 Jan Toronto = + 30');
  assert.equal(U.deadlineIsNear('2027-01-07T06:00:00Z', NOW), false, '1 am 7 Jan Toronto = + 31');
});

test('switch OFF: exactly today\'s rule — any deadline date at all, however far or old', () => {
  const old = (l) => l.removalOrder === 'Yes' || l.enforcementLetter === 'Yes' || Boolean((l.deadlineDate || '').trim());
  const leads = [
    {}, { deadlineDate: '' }, { deadlineDate: '  ' }, { deadlineDate: '2030-01-01' }, { deadlineDate: '2020-01-01' },
    { deadlineDate: 'garbage' }, { deadlineDate: '2026-12-10' }, { removalOrder: 'Yes' }, { enforcementLetter: 'Yes' },
    { removalOrder: 'Not sure', enforcementLetter: 'No' }, { removalOrder: 'Yes', deadlineDate: 12345 },
  ];
  for (const l of leads) {
    assert.equal(U.isUrgentLead(l, NOW), old(l), JSON.stringify(l));
    assert.equal(U.isUrgentLead(l, NOW, { tight: false }), old(l), JSON.stringify(l));
    assert.equal(U.urgentReasons(l, NOW).length > 0, old(l), `urgentReasons ${JSON.stringify(l)}`);
  }
});

// ── The Leads list rows (pill + "Urgent only" filter) ──
function lead(id, extra) {
  return { id: String(id), fullName: `Lead ${id}`, createdAt: '2026-12-01T15:00:00Z', bookingStatus: 'Not Yet', bookingInvite: '', ...extra };
}
async function rowsWith(v, list) {
  return withSwitch(v, async () => {
    const orig = snap.leads;
    snap.leads = async () => list;
    try {
      portal.invalidateLeadsQueue();
      const rows = await portal.getLeadsQueue();
      return Object.fromEntries(rows.map((r) => [r.id, r.urgent]));
    } finally { snap.leads = orig; snap._reset(); portal.invalidateLeadsQueue(); }
  });
}

test('the Leads list pill: off = any deadline date; on = only a near deadline (removal / letter always)', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const shift = (n) => { const [y, m, d] = today.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const list = [
    lead(1, { deadlineDate: shift(10) }),
    lead(2, { deadlineDate: shift(120) }),
    lead(3, { deadlineDate: shift(-60) }),
    lead(4, { removalOrder: 'Yes', deadlineDate: shift(400) }),
    lead(5, { enforcementLetter: 'Yes' }),
    lead(6, {}),
    lead(7, { deadlineDate: shift(-14) }),
    lead(8, { deadlineDate: shift(31) }),
  ];
  assert.deepEqual(await rowsWith(null, list), { 1: true, 2: true, 3: true, 4: true, 5: true, 6: false, 7: true, 8: true }, 'off (unset): today\'s rule');
  assert.deepEqual(await rowsWith('off', list), { 1: true, 2: true, 3: true, 4: true, 5: true, 6: false, 7: true, 8: true }, 'off: today\'s rule');
  assert.deepEqual(await rowsWith('on', list), { 1: true, 2: false, 3: false, 4: true, 5: true, 6: false, 7: true, 8: false }, 'on: the tighter rule');
});

test('the "Urgent only" filter keeps exactly the rows with the pill, on either switch setting', async () => {
  const LT = require('../src/routes/leadsTableFilters').leadsTableCore();
  const list = [
    lead(1, { deadlineDate: '2026-12-20', createdAt: '2026-12-01T15:00:00Z' }),
    lead(2, { deadlineDate: '2031-01-01', createdAt: '2026-12-01T15:00:00Z' }),
    lead(3, { removalOrder: 'Yes', createdAt: '2026-12-01T15:00:00Z' }),
    lead(4, { createdAt: '2026-12-01T15:00:00Z' }),
  ];
  for (const v of ['off', 'on']) {
    const rows = await withSwitch(v, async () => {
      const orig = snap.leads;
      snap.leads = async () => list;
      try { portal.invalidateLeadsQueue(); return await portal.getLeadsQueue(); }
      finally { snap.leads = orig; snap._reset(); portal.invalidateLeadsQueue(); }
    });
    const pill = rows.filter((r) => r.urgent).map((r) => r.id).sort();
    const kept = LT.filterRows(rows, Object.assign(LT.emptyState(), { urgent: true })).map((r) => r.id).sort();
    assert.deepEqual(kept, pill, `LEADS_GLANCE=${v}`);
    assert.ok(kept.includes('3') && !kept.includes('4'));
    assert.equal(kept.includes('2'), v === 'off', 'a deadline years away: urgent only with the switch off');
  }
});

// ── The lead page: the URGENT chip and the red banner come from these flags ──
test('the lead page flags: off = today\'s rule exactly (a far or old deadline still flags)', () => {
  withSwitch('off', () => {
    assert.deepEqual(portal.buildIntakeSections({}, { deadlineDate: '2030-01-01' }, NOW).flags, ['Urgent deadline']);
    assert.deepEqual(portal.buildIntakeSections({ urgentDeadline: 'Yes', deadlineDate: '2020-01-01' }, {}, NOW).flags, ['Urgent deadline']);
    assert.deepEqual(portal.buildIntakeSections({ urgentDeadline: 'Yes' }, {}, NOW).flags, ['Urgent deadline'], 'Yes with no date still flags (as today)');
    assert.deepEqual(portal.buildIntakeSections({ urgentDeadline: 'No', deadlineDate: '2026-12-10' }, {}, NOW).flags, [], 'a disowned archive date never flags');
    assert.deepEqual(portal.buildIntakeSections({ removalOrder: 'Yes', enforcementLetter: 'Yes' }, {}, NOW).flags,
      ['Removal / enforcement order', 'CBSA / IRCC letter received']);
  });
});

test('the lead page flags: on = the same tighter rule as the list', () => {
  withSwitch('on', () => {
    const flags = (f, l) => portal.buildIntakeSections(f, l, NOW).flags;
    assert.deepEqual(flags({}, { deadlineDate: '2026-12-20' }), ['Urgent deadline'], 'the column date, near');
    assert.deepEqual(flags({}, { deadlineDate: '2027-01-06' }), ['Urgent deadline'], '+ 30');
    assert.deepEqual(flags({}, { deadlineDate: '2027-01-07' }), [], '+ 31');
    assert.deepEqual(flags({}, { deadlineDate: '2026-11-23' }), ['Urgent deadline'], '− 14');
    assert.deepEqual(flags({}, { deadlineDate: '2026-11-22' }), [], '− 15');
    assert.deepEqual(flags({}, { deadlineDate: '2030-01-01' }), [], 'months away');
    assert.deepEqual(flags({ urgentDeadline: 'Yes', deadlineDate: '2026-12-15' }, {}), ['Urgent deadline'], 'the client\'s own date when they said Yes');
    assert.deepEqual(flags({ urgentDeadline: 'No', deadlineDate: '2026-12-15' }, {}), [], 'a disowned archive date never flags');
    assert.deepEqual(flags({ urgentDeadline: 'Yes' }, {}), [], 'Yes with no date: nothing to judge');
    assert.deepEqual(flags({ urgentDeadline: 'Yes', deadlineDate: 'soon' }, {}), [], 'an unreadable date');
    assert.deepEqual(flags({ removalOrder: 'Yes', enforcementLetter: 'Yes' }, { deadlineDate: '2030-01-01' }),
      ['Removal / enforcement order', 'CBSA / IRCC letter received'], 'removal and letter always; the far deadline does not');
    assert.deepEqual(flags({}, { removalOrder: 'Yes' }), ['Removal / enforcement order'], 'the column when the archive is blank');
    // The "Urgency screening" rows still SHOW the far date — only the alarm is tighter.
    const out = portal.buildIntakeSections({}, { deadlineDate: '2030-01-01' }, NOW);
    const urg = out.sections.find((s) => s.title === 'Urgency screening');
    assert.equal(urg.rows.find((r) => r.label === 'Urgent deadline').value, '2030-01-01');
  });
});

test('the lead page and the list agree on the same lead (switch on)', () => {
  withSwitch('on', () => {
    for (const dl of ['2026-12-07', '2027-01-06', '2027-01-07', '2026-11-23', '2026-11-22', '', 'x']) {
      for (const extra of [{}, { removalOrder: 'Yes' }, { enforcementLetter: 'Yes' }]) {
        const l = { deadlineDate: dl, ...extra };
        assert.equal(portal.buildIntakeSections({}, l, NOW).flags.length > 0, U.isUrgentLead(l, NOW, TIGHT), JSON.stringify(l));
      }
    }
  });
});
