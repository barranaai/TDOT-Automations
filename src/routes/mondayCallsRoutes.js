'use strict';

/**
 * The Monday call meter's numbers (ops-admin workspace plan v2, step 1 — 2026-12-11).
 *
 *   GET /admin/monday-calls/data — JSON: per Monday day (UTC), per label, per outcome, the retries, the gaps
 *                                  in the counting and when the counts file was last saved.
 *   GET /admin/monday-calls      — the same as a plain table. No script, no button, no form.
 *
 * NAMED admins only (signed in with Monday AND on ADMIN_EMAILS); the shared team key alone is refused, as a
 * header or as ?key= — the gate is the app's own (server.js resolveNamedAdminViewerOrReject / namedAdminCheck).
 * Never cached. With MONDAY_CALL_METER off both pass the request on untouched (next()): the ordinary "not found",
 * no header set, no sign-in check, nothing read — for every method, OPTIONS included (router() below).
 */

const meterOf = (deps) => (deps && deps.meter) || require('../services/mondayCallMeter');
const WHAT = 'see the Monday call numbers';

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n) => Number(n || 0).toLocaleString('en-CA');
const when = (isoText) => (isoText ? `${esc(String(isoText).slice(0, 16).replace('T', ' '))} UTC` : 'not yet');

function data(req, res, next, deps) {
  const meter = meterOf(deps);
  if (meter.mode() !== 'count') return next();
  res.set('Cache-Control', 'private, no-store');
  if (!deps.namedAdmin(req, res, WHAT)) return;
  res.json(meter.snapshot());
}

/** The table page (built on the server — it carries no script). */
function buildPage(snap) {
  const outcomes = snap.outcomes;
  const head = `<tr><th>Caused by</th><th class="n">Total</th>${outcomes.map((o) => `<th class="n">${esc(o)}</th>`).join('')}<th class="n">of which retries</th></tr>`;
  const dayBlock = (d) => {
    const rows = d.labels.map((l) => `<tr><td>${esc(l.label)}</td><td class="n b">${num(l.total)}</td>${outcomes.map((o) => `<td class="n">${l[o] ? num(l[o]) : ''}</td>`).join('')}<td class="n">${l.retries ? num(l.retries) : ''}</td></tr>`).join('');
    const sum = `<tr class="sum"><td>All</td><td class="n b">${num(d.total)}</td>${outcomes.map((o) => `<td class="n">${d[o] ? num(d[o]) : ''}</td>`).join('')}<td class="n">${d.retries ? num(d.retries) : ''}</td></tr>`;
    const gap = d.gapMinutes ? `<span class="gap">not counted for ${num(d.gapMinutes)} min of this day — see the gaps below</span>` : '';
    return `<h2>${esc(d.day)} <small>(Monday's day, 00:00–24:00 UTC)</small> ${gap}</h2><table>${head}${sum}${rows}</table>`;
  };
  const gaps = snap.gaps.length
    ? `<ul>${snap.gaps.map((g) => `<li>${when(g.from)} to ${when(g.to)} — ${num(g.minutes)} min</li>`).join('')}</ul>`
    : '<p>None.</p>';
  const days = snap.days.length ? snap.days.map(dayBlock).join('') : '<p>Nothing counted yet.</p>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Monday calls — TDOT</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:20px;color:#1f2a44;font-size:14px}
h1{font-size:20px;margin:0 0 6px}h2{font-size:15px;margin:22px 0 6px}small{color:#64748b;font-weight:400}
p.k{color:#475569;margin:2px 0}table{border-collapse:collapse;width:100%;margin-bottom:6px}
th,td{border:1px solid #e2e8f0;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f1f5f9;font-weight:600}
td.n,th.n{text-align:right;white-space:nowrap}td.b{font-weight:600}tr.sum td{background:#f8fafc;font-weight:600}
.gap{color:#b45309;font-size:12px;font-weight:600;margin-left:8px}
</style></head><body>
<h1>Monday calls the app sent</h1>
<p class="k">Every attempt counts: the first send and each retry. Counts and labels only. Monday's own count stays the reference for a day's total.</p>
<p class="k">Counting since ${when(snap.countingSince)} · counts file last saved ${when(snap.savedAt)}${snap.saveFailing ? ' · <b>the last save failed — the counts are kept in memory and tried again</b>' : ''}${snap.loadedFromFile ? '' : ' · the counts file has not been read back yet'}</p>
${days}
<h2>Gaps in the counting <small>(no counting process was running — those calls are not in the numbers)</small></h2>
${gaps}
</body></html>`;
}

function deniedPage(message, loginUrl) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Monday calls — TDOT</title></head><body style="font-family:sans-serif;margin:24px">
<p>${esc(message)}</p>${loginUrl ? `<p><a href="${esc(loginUrl)}">Sign in with Monday</a></p>` : ''}</body></html>`;
}

function page(req, res, next, deps) {
  const meter = meterOf(deps);
  if (meter.mode() !== 'count') return next();
  res.set('Cache-Control', 'private, no-store');
  const r = deps.namedAdminCheck(req, WHAT);
  if (!r.ok) return res.status(r.status).type('html').send(deniedPage(r.error, r.loginUrl ? `${r.loginUrl}?returnTo=${encodeURIComponent('/admin/monday-calls')}` : ''));
  res.type('html').send(buildPage(meter.snapshot()));
}

/**
 * The two addresses, for server.js: app.use('/admin/monday-calls', router(deps)). With the switch off the router is
 * never entered — not even OPTIONS learns the addresses exist (Express answers OPTIONS for a known GET route with
 * "GET,HEAD"): every method gets the ordinary "not found", as if they did not exist.
 */
function router(deps) {
  const r = require('express').Router();
  r.get('/', (req, res, next) => page(req, res, next, deps));
  r.get('/data', (req, res, next) => data(req, res, next, deps));
  return function mondayCallsGate(req, res, next) { return meterOf(deps).mode() === 'count' ? r(req, res, next) : next(); };
}

module.exports = { data, page, buildPage, router };
