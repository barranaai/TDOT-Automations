'use strict';

// MONDAY_API_VERSION (ops-admin workspace plan v2, step 1 — 2026-12-11; risk 24: Monday's default version moves on
// 2027-01-15). Unset or empty = no version header = today's request, byte for byte. A YYYY-MM value = the header
// "API-Version: <value>". Anything else = ignored, with one warning line at boot that does not repeat the value.

const test = require('node:test');
const assert = require('node:assert/strict');

const api = require('../src/services/mondayApi');
const F = require('./helpers/mondayFake');

const OK = [F.answer({ data: { ok: 1 } })];

test('unset / empty / not a YYYY-MM: no header — the request is the live caller\'s (1bf4213), byte for byte', async () => {
  const live = F.loadLiveCaller();
  for (const v of [undefined, '', '   ', 'latest', '2026-7', '2026-07-01', '26-07', '2026/07', 'x2026-07', '2026-07 ; drop', 'stable']) {
    await F.withEnv({ MONDAY_API_VERSION: v }, async () => {
      assert.equal(api.apiVersion(), '', String(v));
      const a = await F.run(api, OK);
      const b = await F.run(live, OK);
      assert.deepEqual(a.sent, b.sent, String(v));
      assert.deepEqual(a.sent[0].headerKeys, ['Authorization', 'Content-Type'], String(v));
      assert.ok(!/API-Version/i.test(a.sent[0].config), String(v));
    });
  }
});

test('set to a version (2026-07): every send carries "API-Version: 2026-07" — retries too — and nothing else changes', async () => {
  for (const v of ['2026-07', ' 2026-07 ', '2027-01']) {
    await F.withEnv({ MONDAY_API_VERSION: v }, async () => {
      const r = await F.run(api, [F.httpError(500), F.answer({ data: { ok: 1 } })]);
      assert.equal(r.sent.length, 2);
      for (const s of r.sent) {
        const cfg = JSON.parse(s.config);
        assert.deepEqual(s.headerKeys, ['Authorization', 'Content-Type', 'API-Version']);
        assert.equal(cfg.headers['API-Version'], v.trim());
        assert.equal(cfg.headers['Content-Type'], 'application/json');
        assert.equal(cfg.timeout, 30000);
      }
      assert.deepEqual(r.result, { ok: 1 });
    });
  }
  // the same request as without the header, apart from the header itself
  const without = await F.withEnv({ MONDAY_API_VERSION: undefined }, () => F.run(api, OK));
  const withIt = await F.withEnv({ MONDAY_API_VERSION: '2026-07' }, () => F.run(api, OK));
  const strip = (c) => { const o = JSON.parse(c); delete o.headers['API-Version']; return o; };
  assert.deepEqual(strip(withIt.sent[0].config), JSON.parse(without.sent[0].config));
  assert.equal(withIt.sent[0].body, without.sent[0].body);
  assert.equal(withIt.sent[0].url, without.sent[0].url);
});

test('a value that is not a version: one warning line (at boot), and the value is not repeated in it', async () => {
  for (const [v, warns] of [[undefined, 0], ['', 0], ['2026-07', 0], ['latest', 1], ['secret-ish value 123', 1]]) {
    await F.withEnv({ MONDAY_API_VERSION: v }, async () => {
      const lines = [];
      assert.equal(api.warnIfBadApiVersion((m) => lines.push(m)), warns === 1);
      assert.equal(lines.length, warns, String(v));
      if (v) for (const l of lines) assert.ok(!l.includes(v), 'the value is not repeated');
      if (warns) assert.match(lines[0], /^\[MondayAPI\] MONDAY_API_VERSION is not a version like 2026-07 — ignored; no API-Version header is sent$/);
    });
  }
  // called once, when the caller loads
  const src = require('fs').readFileSync(require.resolve('../src/services/mondayApi'), 'utf8');
  assert.equal((src.match(/^warnIfBadApiVersion\(\);$/gm) || []).length, 1);
});
