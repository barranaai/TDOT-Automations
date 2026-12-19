'use strict';
/**
 * Loaded by `npm test` (NODE_OPTIONS=--require) BEFORE any module of the app.
 *
 * config/monday.js loads .env on import, so every test process carries the
 * PRODUCTION credentials for Square, Monday, Microsoft Graph, Documenso and
 * CloudConvert. A test that drives a real code path without stubbing every
 * outbound seam therefore reaches production — on 2026-09-13 two unit tests
 * created real appointments on the Square calendar this way.
 *
 * This guard makes that impossible to do silently: any HTTP call to a live
 * service from a test THROWS with a message naming the caller's job — stub
 * the seam. Both transports the app uses are covered: axios (default adapter,
 * inherited by axios.create() instances made after this loads) and the global
 * fetch (Documenso, CloudConvert downloads).
 *
 * Only `npm test` installs this. Running `node --test <file>` directly does NOT —
 * prefix it with NODE_OPTIONS="--require ./test/helpers/noNetwork.js".
 */
/* The report parts (REPORTS, config/reportParts.js) are OFF for the whole suite, whatever the shell or a local .env
   says: the older Summary page tests build the page through the real route and pin today's texts. Set here, before
   any module of the app loads — dotenv never replaces a key that is already there. A test that wants a part on sets
   REPORTS itself for that test (see test/reportWeekPeriods.test.js). */
process.env.REPORTS = '';
/* The same for the Leads "at a glance" switch (LEADS_GLANCE, 2026-12-08): OFF for the whole suite, whatever the shell or a
   local .env says — the older Leads / Consultations tests pin the pages and the urgent rule as they are with it off. A
   test that wants it on sets it itself (test/leadsGlance*.test.js). */
process.env.LEADS_GLANCE = '';
/* The pay-with-agreement switch (PAYMENT_REQUEST_AT_SEND, 2026-12-16) is OFF for the whole suite: the older send-path tests
   pin the payment email going out at signing. Its own tests set it per test (test/payAtSend*.test.js). */
process.env.PAYMENT_REQUEST_AT_SEND = '';
/* The three switches on the shared Monday caller (plan v2 step 1, 2026-12-11) are OFF for the whole suite: the call
   meter (MONDAY_CALL_METER), the retry fix (MONDAY_RETRY_FIX) and the version header (MONDAY_API_VERSION) — every
   older test sees query() send, retry and log as before. Their own tests set them per test
   (test/mondayCallMeter.test.js, test/mondayRetryFix.test.js, test/mondayApiVersion.test.js). */
process.env.MONDAY_CALL_METER = '';
process.env.MONDAY_RETRY_FIX = '';
process.env.MONDAY_API_VERSION = '';
/* The status-sync trim (MONDAY_TRIM_STATUS_SYNC, plan v2 step 2, 2026-12-11) is OFF for the whole suite: every older
   status-sync test sees the sweep read the Lead Board and the case rows as before. Its own test sets it per test
   (test/mondayTrimStatusSync.test.js). */
process.env.MONDAY_TRIM_STATUS_SYNC = '';
/* The Leads warm-up trim (MONDAY_TRIM_LEADS_WARM, plan v2, 2026-12-11) is OFF for the whole suite: every older Lead Board
   copy test sees a scheduler job's read count as a view, as before. Its own test sets it per test
   (test/mondayTrimLeadsWarm.test.js). */
process.env.MONDAY_TRIM_LEADS_WARM = '';
/* The needs-attention trim (MONDAY_TRIM_NEEDS_ATTENTION, 2026-12-12) is OFF for the whole suite: every older needs-attention
   test sees the check read Monday as before. Its own test sets it per test (test/mondayTrimNeedsAttention.test.js). */
process.env.MONDAY_TRIM_NEEDS_ATTENTION = '';
/* The readiness trim (MONDAY_TRIM_READINESS, 2026-12-14) is OFF for the whole suite: every older readiness test sees the
   daily check read Monday as before. Its own test sets it per test (test/mondayTrimReadiness.test.js). */
process.env.MONDAY_TRIM_READINESS = '';
/* The old never-invited leads' own group on the Leads list (LEADS_OLDER_GROUP, 2026-12-14) is OFF for the whole suite: the
   older Leads list tests pin the page and the rows as they are with it off. Its own test sets it per test
   (test/leadsOlderGroup.test.js). */
process.env.LEADS_OLDER_GROUP = '';
/* The automatic cancel of consultations that are not ready (CONSULT_AUTO_CANCEL, 2026-12-14) is OFF for the whole suite,
   whatever the shell or a local .env says: every older test sees the pages, the lists and the jobs as they are with it off.
   Its own tests set it per test (test/consultAutoCancel*.test.js). */
process.env.CONSULT_AUTO_CANCEL = '';

const DENY = /(^|\.)(squareup\.com|squareupsandbox\.com|monday\.com|microsoft\.com|microsoftonline\.com|live\.com|office\.com|documenso\.com|cloudconvert\.com|zoom\.us|sharepoint\.com|onedrive\.com|anthropic\.com|onrender\.com|googleapis\.com)$/i;

function hostOf(url) { try { return new URL(String(url)).hostname; } catch (_) { return ''; } }
function refuse(url, via) {
  const err = new Error(`[test no-network guard] refused ${via} call to ${url} — a test reached a LIVE service; stub the seam (see test/helpers/noNetwork.js)`);
  err.code = 'E_TEST_NETWORK';
  return err;
}

const axios = require('axios');
const realAdapter = axios.defaults.adapter;
axios.defaults.adapter = function guardedAdapter(config) {
  const url = (config.baseURL || '') + (config.url || '');
  if (DENY.test(hostOf(url) || hostOf(config.url))) return Promise.reject(refuse(url, 'axios'));
  return (typeof realAdapter === 'function' ? realAdapter : axios.getAdapter(realAdapter))(config);
};

if (typeof globalThis.fetch === 'function') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (DENY.test(hostOf(url))) return Promise.reject(refuse(url, 'fetch'));
    return realFetch(input, init);
  };
}
/* The new Leads page (LEADS_NEW_LOOK, 2026-12-19): OFF for the whole suite, whatever the shell says. */
process.env.LEADS_NEW_LOOK = '';
process.env.LEADS_NEW_LOOK_VIEWERS = '';
