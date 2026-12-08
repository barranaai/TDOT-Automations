'use strict';

// The AI second opinion on a new lead (leadService.qualifyLead). Claude Sonnet 4.5
// was retired on the API on 2026-11-30 — every call failed with not_found_error and
// new leads got no AI opinion. The owner chose Claude Sonnet 5.5 (2026-12-08).
// These tests pin the request (model, max_tokens, effort, no thinking/temperature),
// that the answer is read by block type (it can start with an empty thinking block),
// and that a refused / cut-off / unusable answer writes NOTHING to Monday.
// No network: the Anthropic client is a fake and mondayApi.query is stubbed.

const test   = require('node:test');
const assert = require('node:assert/strict');

const leadService = require('../src/services/leadService');
const mondayApi   = require('../src/services/mondayApi');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }

const LEAD = { id: '9001', fullName: 'Test Person', country: 'India', caseTypeInterest: 'Express Entry', situationDescription: 'Wants PR', rulesPriority: 'Medium' };
const GOOD_JSON = '{ "tier": "T2", "score": 75, "talkingPoints": ["CRS", "Language test"], "complianceFlags": [] }';

/**
 * A world with a fake Anthropic client answering `answer`, Monday writes recorded,
 * console.warn captured, ANTHROPIC_* env set as given. done() restores everything.
 */
function world(answer, env = {}) {
  const calls = { requests: [], writes: [], notes: [], warns: [] };
  const savedEnv = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL };
  for (const k of Object.keys(savedEnv)) {
    const v = Object.prototype.hasOwnProperty.call(env, k) ? env[k] : (k === 'ANTHROPIC_API_KEY' ? 'test-key' : undefined);
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  leadService._setAnthropicClientForTest({
    messages: { create: async (body) => { calls.requests.push(body); return typeof answer === 'function' ? answer(body) : answer; } },
  });
  const restore = [
    stub(mondayApi, 'query', async (q, vars) => {
      if (/create_update/.test(q)) { calls.notes.push(vars); return { create_update: { id: 'u1' } }; }
      if (/change_multiple_column_values/.test(q)) { calls.writes.push({ itemId: vars.itemId, cols: JSON.parse(vars.cols) }); return { change_multiple_column_values: { id: vars.itemId } }; }
      return {};
    }),
    stub(console, 'warn', (...a) => { calls.warns.push(a.join(' ')); }),
  ];
  return {
    calls,
    done: () => {
      restore.reverse().forEach((r) => r());
      leadService._setAnthropicClientForTest(null);
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    },
  };
}

const msg = (content, stop_reason = 'end_turn', extra = {}) => ({ id: 'msg_1', type: 'message', role: 'assistant', content, stop_reason, stop_details: null, ...extra });

test('the request: claude-sonnet-5-5, max_tokens 16000, effort low, no thinking / temperature / sampling keys', async () => {
  const w = world(msg([{ type: 'text', text: GOOD_JSON }]));
  try {
    await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(w.calls.requests.length, 1, 'one request, no retry loop of our own');
    const body = w.calls.requests[0];
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.equal(body.max_tokens, 16000);
    assert.deepEqual(body.output_config, { effort: 'low' });
    for (const k of ['thinking', 'temperature', 'top_p', 'top_k', 'stream', 'effort', 'fallbacks', 'betas']) {
      assert.equal(k in body, false, `no "${k}" key on the request`);
    }
    assert.equal(typeof body.system, 'string');
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, 'user', 'no assistant prefill');
  } finally { w.done(); }
});

test('an answer that starts with an empty thinking block: the text block is read and the right update is written', async () => {
  const w = world(msg([
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'text', text: GOOD_JSON },
  ]));
  try {
    const result = await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(result.tier, 'T2');
    assert.equal(result.score, 75);
    assert.equal(w.calls.writes.length, 1, 'one lead write');
    const write = w.calls.writes[0];
    assert.equal(String(write.itemId), LEAD.id);
    const vals = JSON.stringify(write.cols);
    assert.match(vals, /T2/, 'the AI tier opinion is written');
    assert.match(vals, /75/, 'the score is written');
    assert.match(vals, /CRS\\nLanguage test/, 'talking points joined by new lines');
    assert.match(vals, /Qualified/, 'conversion status Qualified');
    assert.equal(w.calls.notes.length, 0, 'T2 vs Medium agrees — no disagreement note');
  } finally { w.done(); }
});

test('text split across several text blocks is joined; a disagreement still leaves its note', async () => {
  const w = world(msg([
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'text', text: '{ "tier": "T0", "score": 90, ' },
    { type: 'text', text: '"talkingPoints": ["x"], "complianceFlags": ["y"] }' },
  ]));
  try {
    const result = await leadService.qualifyLead(LEAD.id, { ...LEAD, rulesPriority: 'Low' });
    assert.equal(result.tier, 'T0');
    assert.equal(w.calls.writes.length, 1);
    assert.equal(w.calls.notes.length, 1, 'AI more alarmed than the rules → the note');
    assert.match(w.calls.notes[0].body, /rules say "Low", AI suggests "T0"/);
  } finally { w.done(); }
});

test('a refusal: no Monday write, returns null, the warning names the category', async () => {
  const w = world(msg([], 'refusal', { stop_details: { type: 'refusal', category: 'general_harms', explanation: 'x' } }));
  try {
    const result = await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(result, null);
    assert.equal(w.calls.writes.length, 0);
    assert.equal(w.calls.notes.length, 0);
    assert.ok(w.calls.warns.some((s) => /refusal/.test(s) && /general_harms/.test(s) && s.includes(LEAD.id)), w.calls.warns.join('\n'));
    assert.ok(!w.calls.warns.some((s) => s.includes(LEAD.fullName)), 'no lead name in the log');
  } finally { w.done(); }
});

test('an answer cut off at max_tokens: no Monday write, returns null — even when the partial text looks like JSON', async () => {
  const w = world(msg([{ type: 'thinking', thinking: '' }, { type: 'text', text: GOOD_JSON }], 'max_tokens'));
  try {
    assert.equal(await leadService.qualifyLead(LEAD.id, { ...LEAD }), null);
    assert.equal(w.calls.writes.length, 0);
    assert.ok(w.calls.warns.some((s) => /max_tokens/.test(s)));
  } finally { w.done(); }
});

test('only a thinking block / not JSON / no tier: nothing written, returns null', async () => {
  for (const content of [
    [{ type: 'thinking', thinking: '' }],
    [{ type: 'text', text: 'Sorry, I cannot help with that.' }],
    [{ type: 'text', text: '{ "score": 50 }' }],
    [{ type: 'text', text: '{ "tier": "", "score": 50 }' }],
    [{ type: 'text', text: '{ "tier": "   ", "score": 50 }' }],
  ]) {
    const w = world(msg(content));
    try {
      assert.equal(await leadService.qualifyLead(LEAD.id, { ...LEAD }), null, JSON.stringify(content));
      assert.equal(w.calls.writes.length, 0, JSON.stringify(content));
      assert.equal(w.calls.warns.length, 1, JSON.stringify(content));
      assert.ok(!w.calls.warns[0].includes('Sorry'), 'the model text is not echoed into the log');
    } finally { w.done(); }
  }
});

test('ANTHROPIC_MODEL: a retired id is ignored with a warning; a live id is honoured; read at call time', async () => {
  let w = world(msg([{ type: 'text', text: GOOD_JSON }]), { ANTHROPIC_MODEL: 'claude-sonnet-4-5' });
  try {
    await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(w.calls.requests[0].model, 'claude-sonnet-5-5');
    assert.ok(w.calls.warns.some((s) => s.includes('"claude-sonnet-4-5"') && /retired/.test(s)), w.calls.warns.join('\n'));
  } finally { w.done(); }

  w = world(msg([{ type: 'text', text: GOOD_JSON }]), { ANTHROPIC_MODEL: 'claude-sonnet-4-5-20250929' });
  try {
    await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(w.calls.requests[0].model, 'claude-sonnet-5-5', 'the dated Sonnet 4.5 id is retired too');
  } finally { w.done(); }

  w = world(msg([{ type: 'text', text: GOOD_JSON }]), { ANTHROPIC_MODEL: 'claude-opus-5-5' });
  try {
    await leadService.qualifyLead(LEAD.id, { ...LEAD });
    assert.equal(w.calls.requests[0].model, 'claude-opus-5-5');
    assert.equal(w.calls.warns.length, 0);
  } finally { w.done(); }

  // helper on its own
  const saved = process.env.ANTHROPIC_MODEL;
  const origWarn = console.warn; console.warn = () => {};
  try {
    delete process.env.ANTHROPIC_MODEL;
    assert.equal(leadService.resolveQualifyModel(), 'claude-sonnet-5-5');
    for (const id of ['claude-3-5-haiku-20241022', 'claude-2.1', 'claude-instant-1.2', 'claude-opus-4-1']) {
      process.env.ANTHROPIC_MODEL = id;
      assert.equal(leadService.resolveQualifyModel(), 'claude-sonnet-5-5', id);
    }
    for (const id of ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-5-5']) {
      process.env.ANTHROPIC_MODEL = id;
      assert.equal(leadService.resolveQualifyModel(), id, `${id} is live — honoured`);
    }
    process.env.ANTHROPIC_MODEL = '   ';
    assert.equal(leadService.resolveQualifyModel(), 'claude-sonnet-5-5', 'blank → default');
  } finally {
    console.warn = origWarn;
    if (saved === undefined) delete process.env.ANTHROPIC_MODEL; else process.env.ANTHROPIC_MODEL = saved;
  }
});

test('no ANTHROPIC_API_KEY: skipped as before — no request, no write', async () => {
  const w = world(msg([{ type: 'text', text: GOOD_JSON }]), { ANTHROPIC_API_KEY: undefined });
  try {
    assert.equal(await leadService.qualifyLead(LEAD.id, { ...LEAD }), null);
    assert.equal(w.calls.requests.length, 0);
    assert.equal(w.calls.writes.length, 0);
    assert.ok(w.calls.warns.some((s) => /ANTHROPIC_API_KEY not set/.test(s)));
  } finally { w.done(); }
});

test('the client swap refuses outside the test runner', () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.throws(() => leadService._setAnthropicClientForTest({}), /test runner/);
  } finally { process.env.NODE_TEST_CONTEXT = saved; }
});
