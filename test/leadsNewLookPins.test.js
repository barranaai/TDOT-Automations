'use strict';
/**
 * The new Leads page (LEADS_NEW_LOOK), step 0a: the pins. test/fixtures/leadsNewLookPins.json was captured on the
 * base commit 78bfefe (before any source edit) by test/helpers/leadsNewLookCapture.js: the Leads page, Engine
 * Controls and GET /api/leads for the 32 switch mixes, the lead's own page, Consultations and Retainers, and the Monday
 * query text of the board copy (P5). With LEADS_NEW_LOOK unset / off / any other word, everything must be identical.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const C = require('./helpers/leadsNewLookCapture');
const PINS = require('./fixtures/leadsNewLookPins.json');

async function compare(extraEnv, skip) {
  const now = await C.capture(undefined, extraEnv);
  for (const k of Object.keys(now)) {
    if (skip && skip(k)) continue;
    assert.equal(now[k], PINS[k], `${JSON.stringify(extraEnv)}: ${k} differs from the base commit`);
  }
  return now;
}

for (const v of [null, '', 'off', 'yes', 'true', 'Preview2']) {
  test(`LEADS_NEW_LOOK=${JSON.stringify(v)}: every pinned page and answer is byte-identical to the base commit`, async () => {
    await compare({ LEADS_NEW_LOOK: v, LEADS_NEW_LOOK_VIEWERS: 'someone@example.com' });
  });
}

test('preview / on: the builders themselves and GET /api/leads are unchanged (only the route picks; Engine Controls gains one line; Consultations gains the Leads link reader)', async () => {
  for (const v of ['preview', 'on']) {
    const now = await compare({ LEADS_NEW_LOOK: v, LEADS_NEW_LOOK_VIEWERS: 'someone@example.com' }, (k) => k.startsWith('engines:') || k.startsWith('consult:'));
    assert.ok(Object.keys(now).length > 100);
  }
});

async function queryText(env) {
  const LB = require('./helpers/leadListBoard');
  return LB.withEnv(env, async () => {
    const api = require('../src/services/mondayApi');
    const s = require('../src/services/leadSnapshot');
    const keep = api.query;
    let q = '';
    api.query = async (t) => { q = t; return { boards: [{ items_page: { cursor: null, items: [] } }] }; };
    try { await s.io.fetchLeads(); } finally { api.query = keep; }
    return q;
  });
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

test('P5: the board copy query text is the pinned text while the new page cannot show', async () => {
  for (const env of [{ LEADS_NEW_LOOK: null }, { LEADS_NEW_LOOK: 'off', LEAD_QUALIFY: 'on' }, { LEADS_NEW_LOOK: 'garbage', LEAD_QUALIFY: 'on' },
    { LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: null }, { LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'panel' }]) {
    assert.equal(sha(await queryText(env)), PINS['p5:query'], JSON.stringify(env));
  }
});

test('1a: with preview + ready the query reads Country and In Canada now once each, after the existing ids', async () => {
  const q = await queryText({ LEADS_NEW_LOOK: 'preview', LEAD_QUALIFY: 'on' });
  const base = await queryText({ LEADS_NEW_LOOK: null });
  assert.equal((q.match(/"text_mm44nc3t"/g) || []).length, 1);
  assert.equal((q.match(/"color_mm47sncc"/g) || []).length, 1);
  assert.ok(q.indexOf('"text_mm44nc3t"') > q.indexOf('"' + require('../src/services/leadSnapshot').FETCH_IDS.slice(-1)[0] + '"'));
  assert.notEqual(q, base);
});

test('1a: a copy row has the same Object.keys with the extra columns read; Country is kept on a symbol', async () => {
  const LB = require('./helpers/leadListBoard');
  const api = require('../src/services/mondayApi');
  const s = require('../src/services/leadSnapshot');
  const item = { id: '9', name: 'P', created_at: '2026-12-01T10:00:00Z', column_values: [
    { id: 'text_mm44nc3t', text: 'India', value: '"India"' }, { id: 'color_mm47sncc', text: 'No', value: null }] };
  const read = (env) => LB.withEnv(env, async () => {
    const keep = api.query;
    // as Monday does: only the columns asked for come back
    api.query = async (t) => {
      const it = JSON.parse(JSON.stringify(item));
      it.column_values = it.column_values.filter((c) => t.includes('"' + c.id + '"'));
      return { boards: [{ items_page: { cursor: null, items: [it] } }] };
    };
    try { return (await s.io.fetchLeads())[0]; } finally { api.query = keep; }
  });
  const off = await read({ LEADS_NEW_LOOK: null, LEAD_QUALIFY: 'on' });
  const on = await read({ LEADS_NEW_LOOK: 'on', LEAD_QUALIFY: 'on' });
  assert.deepEqual(Object.keys(on), Object.keys(off));
  assert.equal(on[s.PLACE].country, 'India');
  assert.equal(off[s.PLACE], undefined);
});

// Step 2 (owner 12-18 B): the Consultations page reads ?from=leads&list=booked|consulted only while LEADS_NEW_LOOK is not off.
test('Consultations: the Leads link reader is on the page only while LEADS_NEW_LOOK is preview / on', async () => {
  const LB = require('./helpers/leadListBoard');
  for (const v of [null, 'off', 'preview', 'on']) {
    for (const g of [null, 'on']) {
      await LB.withEnv({ LEADS_NEW_LOOK: v, LEADS_GLANCE: g }, async () => {
        const html = require('../src/routes/adminConsultation').buildQueueHTML();
        const on = v === 'preview' || v === 'on';
        assert.equal(html.includes('function consultFromLeads(st)'), on, `${v}/${g}`);
        if (on) assert.ok(html.includes(g ? 'return consultFromLeads(st)||consultInitial(st);' : 'initial: consultFromLeads'), `${v}/${g}`);
      });
    }
  }
});
