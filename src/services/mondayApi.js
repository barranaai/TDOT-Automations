const axios = require('axios');
const { apiKey, apiUrl } = require('../../config/monday');
const callMeter = require('./mondayCallMeter');
const serviceHealth = require('./serviceHealth');

const MAX_RETRIES = 3;
const TIMEOUT_MS  = 30000; // 30 seconds

/**
 * Two switches on this caller (ops-admin workspace plan v2, step 1 — 2026-12-11). Both read on every call.
 *
 * MONDAY_RETRY_FIX = off | on (unset, or anything but "on", is off = today's behaviour, byte for byte).
 *   Today a GraphQL error in an answer is thrown inside the try and caught by the catch below, which sends it
 *   again — so an error that can never succeed (a wrong column id, a bad value) goes out 4 times, about 7 s.
 *   on: such an error is thrown at once. "Slow down" errors (rate limit, complexity budget, concurrency),
 *   "try again", internal-server-error and timeout answers, HTTP 429 / 5xx and network errors keep their
 *   retries. Monday's "daily limit exceeded" (in an answer or with a 429) is never sent again — every retry
 *   would be refused too. The error thrown is the very same one as today (same message, same kind).
 *
 * MONDAY_API_VERSION (unset or empty = no version header = today's request, byte for byte). A value like
 *   2026-07 (YYYY-MM) is sent as the header "API-Version". Any other value is ignored, with one warning line
 *   when this file loads (boot). Monday moves callers without the header to a new default version on its own
 *   dates (risk 24 of the plan: 2027-01-15) — setting this pins the version the app was built against.
 */
function retryFixOn() { return String(process.env.MONDAY_RETRY_FIX || '').trim().toLowerCase() === 'on'; }
/** '' (send no header) unless MONDAY_API_VERSION is a YYYY-MM version. */
function apiVersion() {
  const v = String(process.env.MONDAY_API_VERSION || '').trim();
  return /^\d{4}-\d{2}$/.test(v) ? v : '';
}
/** The boot line for a value that is not a version (the value itself is not repeated). */
function warnIfBadApiVersion(warn = (m) => console.warn(m)) {
  const v = String(process.env.MONDAY_API_VERSION || '').trim();
  if (v && !apiVersion()) { warn('[MondayAPI] MONDAY_API_VERSION is not a version like 2026-07 — ignored; no API-Version header is sent'); return true; }
  return false;
}
warnIfBadApiVersion();

/** A GraphQL answer's errors that another send could cure: slow-down, try-again, server-side or timeout. */
function graphqlRetryable(errors) {
  return errors.some((e) => {
    if (callMeter.isRateError(e)) return true;
    const msg = String((e && e.message) || '').toLowerCase();
    const code = String((e && e.extensions && e.extensions.code) || '').toUpperCase();
    const st = Number(e && e.extensions && e.extensions.status_code);
    return msg.includes('rate') || /RATE_LIMIT|INTERNAL_SERVER_ERROR|TIMEOUT|TRY_AGAIN/.test(code)
      || /try again|internal server error|timed out|timeout|temporarily/.test(msg) || st === 429 || st >= 500;
  });
}
/** A thrown HTTP error whose body says the day's calls are used up. */
function isDailyLimitHttp(err) {
  const errs = err && err.response && err.response.data && Array.isArray(err.response.data.errors) ? err.response.data.errors : null;
  return !!(errs && errs.some(callMeter.isDailyLimitError));
}
const _final = new WeakSet();   // errors MONDAY_RETRY_FIX says are not sent again (nothing is added to the error itself)

/**
 * Execute a GraphQL query against the Monday.com API.
 * Retries transient failures (429 rate limit, 5xx server errors, network errors)
 * with exponential backoff.
 *
 * @param {string} gql       - GraphQL query or mutation
 * @param {object} variables  - GraphQL variables
 * @param {number} retries    - Max retries (default 3)
 * @returns {object} response.data.data
 */
async function query(gql, variables = {}, retries = MAX_RETRIES) {
  // Health watch (System page Health tab): one note per call — ok when it resolves, one fail when the whole
  // retry loop gives up. Watch only: the same value / the same error object, no change in timing.
  const st = { data: null };
  let out;
  try {
    out = await queryLoop(gql, variables, retries, st);
  } catch (err) {
    noteFail(err, st);
    throw err;
  }
  try { serviceHealth.note('monday', 'api', true); } catch (_) {}
  return out;
}

const METER_TO_HEALTH = {
  'daily-limit': 'daily-limit', 'rate-limited': 'rate-limited', 'graphql-error': 'refused-change',
};
function noteFail(err, st) {
  try {
    let code;
    if (err && err.response) {
      const o = callMeter.outcomeOfError(err);
      code = METER_TO_HEALTH[o] || serviceHealth.codeFromError(err);
    } else if (st.data) {
      code = METER_TO_HEALTH[st.data] || 'other';
    } else {
      code = serviceHealth.codeFromError(err);
    }
    serviceHealth.note('monday', 'api', false, code, serviceHealth.statusFromError(err));
  } catch (_) {}
}

async function queryLoop(gql, variables, retries, st) {
  const metered = callMeter.isCounting();
  const fix = retryFixOn();
  const version = apiVersion();
  for (let attempt = 0; attempt <= retries; attempt++) {
    let counted = false;
    st.data = null; // the health label describes the LAST attempt only
    try {
      const response = await axios.post(
        apiUrl,
        { query: gql, variables },
        {
          headers: {
            Authorization: apiKey,
            'Content-Type': 'application/json',
            ...(version ? { 'API-Version': version } : {}),
          },
          timeout: TIMEOUT_MS,
        }
      );
      if (metered) { counted = true; callMeter.countAttempt(attempt, callMeter.outcomeOfData(response.data)); }

      if (response.data.errors) {
        try { st.data = callMeter.outcomeOfData(response.data); } catch (_) {}
        // Check if it's a rate-limit or transient error worth retrying
        // Extract only the message field — avoids leaking query paths / extensions into logs
        const errMsg = response.data.errors.map(e => e.message || 'Unknown error').join('; ');
        if (fix && response.data.errors.some(callMeter.isDailyLimitError)) { const e = new Error(errMsg); _final.add(e); throw e; }
        const isRateLimit = response.data.errors.some(e =>
          e.message?.toLowerCase().includes('rate') || e.extensions?.code === 'RATE_LIMIT'
        );
        if (isRateLimit && attempt < retries) {
          const delay = Math.pow(2, attempt) * 1000 + Math.random() * 500;
          console.warn(`[MondayAPI] Rate limited — retry ${attempt + 1}/${retries} in ${Math.round(delay)}ms`);
          await sleep(delay);
          continue;
        }
        if (fix && !graphqlRetryable(response.data.errors)) { const e = new Error(errMsg); _final.add(e); throw e; }
        throw new Error(errMsg);
      }

      return response.data.data;
    } catch (err) {
      if (metered && !counted) callMeter.countAttempt(attempt, callMeter.outcomeOfError(err));
      if (fix && (_final.has(err) || isDailyLimitHttp(err))) throw err;
      const status = err.response?.status;
      const isRetryable = !status || status === 429 || status >= 500 || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT';

      if (isRetryable && attempt < retries) {
        const delay = Math.pow(2, attempt) * 1000 + Math.random() * 500;
        console.warn(`[MondayAPI] ${err.code || status || 'Error'} — retry ${attempt + 1}/${retries} in ${Math.round(delay)}ms`);
        await sleep(delay);
        continue;
      }

      throw err;
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { query, retryFixOn, apiVersion, warnIfBadApiVersion };
