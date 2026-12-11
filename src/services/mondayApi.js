const axios = require('axios');
const { apiKey, apiUrl } = require('../../config/monday');
const callMeter = require('./mondayCallMeter');

const MAX_RETRIES = 3;
const TIMEOUT_MS  = 30000; // 30 seconds

/**
 * A switch on this caller (ops-admin workspace plan v2, step 1 — 2026-12-11), read on every call.
 *
 * MONDAY_RETRY_FIX = off | on (unset, or anything but "on", is off = today's behaviour, byte for byte).
 *   Today a GraphQL error in an answer is thrown inside the try and caught by the catch below, which sends it
 *   again — so an error that can never succeed (a wrong column id, a bad value) goes out 4 times, about 7 s.
 *   on: such an error is thrown at once. "Slow down" errors (rate limit, complexity budget, concurrency),
 *   "try again", internal-server-error and timeout answers, HTTP 429 / 5xx and network errors keep their
 *   retries. Monday's "daily limit exceeded" (in an answer or with a 429) is never sent again — every retry
 *   would be refused too. The error thrown is the very same one as today (same message, same kind).
 */
function retryFixOn() { return String(process.env.MONDAY_RETRY_FIX || '').trim().toLowerCase() === 'on'; }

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
  const metered = callMeter.isCounting();
  const fix = retryFixOn();
  for (let attempt = 0; attempt <= retries; attempt++) {
    let counted = false;
    try {
      const response = await axios.post(
        apiUrl,
        { query: gql, variables },
        {
          headers: {
            Authorization: apiKey,
            'Content-Type': 'application/json',
          },
          timeout: TIMEOUT_MS,
        }
      );
      if (metered) { counted = true; callMeter.countAttempt(attempt, callMeter.outcomeOfData(response.data)); }

      if (response.data.errors) {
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

module.exports = { query, retryFixOn };
