'use strict';
/**
 * Shared by the step-1 tests of the Monday caller (test/mondayCallMeter, mondayRetryFix, mondayApiVersion,
 * mondayCallsRoutes): a scripted stand-in for axios.post (no network), instant back-off waits, a fixed
 * Math.random, captured console.warn — and the LIVE caller as it was at 1bf4213 (test/fixtures), compiled beside
 * the real one, so "off" can be compared send for send and line for line.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const axios = require('axios');

const GQL = 'query ($id: [ID!]) { items(ids: $id) { id name } }';
const VARS = { id: ['1234567890'] };
const SECRET = 'Bearer made-up-token-never-shown';

/** The caller as it is live today (1bf4213), loaded from the fixture with the real one's paths. */
function loadLiveCaller() {
  const filename = path.join(__dirname, '..', '..', 'src', 'services', 'mondayApi.live-1bf4213.js');
  const m = new Module(filename, module);
  m.filename = filename;
  m.paths = Module._nodeModulePaths(path.dirname(filename));
  m._compile(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'mondayApi-1bf4213.js.txt'), 'utf8'), filename);
  return m.exports;
}

/** An answer Monday gave (HTTP 200). */
const answer = (data) => ({ data });
/** A thrown axios error (HTTP status, optional body) — it carries the token in its config, as a real one does. */
const httpError = (status, data) => ({
  throws: () => Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true, code: status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
    config: { headers: { Authorization: SECRET } }, response: { status, data: data || {} },
  }),
});
/** A thrown network error (no answer). */
const netError = (code) => ({
  throws: () => Object.assign(new Error(code === 'ECONNABORTED' ? 'timeout of 30000ms exceeded' : 'socket hang up'), {
    isAxiosError: true, code, config: { headers: { Authorization: SECRET } },
  }),
});

/**
 * Run caller.query once against a script of answers (the last one repeats). Every send is recorded with its
 * exact config; the back-off waits are recorded and skipped; Math.random is 0.25; console.warn is captured.
 */
async function run(caller, script, { retries, gql = GQL, vars = VARS, around } = {}) {
  const sent = [];
  const delays = [];
  const warns = [];
  const realPost = axios.post, realST = global.setTimeout, realRandom = Math.random, realWarn = console.warn;
  axios.post = async (url, body, config) => {
    sent.push({ url, body: JSON.stringify(body), config: JSON.stringify(config), headerKeys: Object.keys(config.headers) });
    const a = script[Math.min(sent.length - 1, script.length - 1)];
    if (a.before) a.before(sent.length);
    if (a.throws) throw a.throws();
    return { status: 200, data: a.data };
  };
  global.setTimeout = (f, ms, ...a) => { delays.push(ms); return setImmediate(f, ...a); };
  Math.random = () => 0.25;
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  let result, error;
  try {
    const call = () => (retries === undefined ? caller.query(gql, vars) : caller.query(gql, vars, retries));
    result = await (around ? around(call) : call());
  } catch (e) { error = e; } finally {
    axios.post = realPost; global.setTimeout = realST; Math.random = realRandom; console.warn = realWarn;
  }
  return { sent, delays, warns, result, error };
}

/** Set env switches for one async fn, then put them back exactly. */
async function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) before[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

module.exports = { GQL, VARS, SECRET, loadLiveCaller, answer, httpError, netError, run, withEnv };
