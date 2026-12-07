'use strict';

/**
 * The weekly report email's four addresses (round 3 step 8; switch REPORT_EMAIL off | preview | on).
 * server.js registers them OUTSIDE /api and hands in the named-admin gate, so tests run the handlers with fakes.
 *
 * WHO: a NAMED admin only (Monday sign-in + the admin list — the same gate as the other Engine Controls
 * tools). The shared team key is never looked at: a request that carries only the key is refused (401), a
 * signed-in person who is not on the admin list is refused (403). Every answer is private, no-store.
 *
 *   GET  /admin/report-email/preview    the email as it would read now, on screen. Works in EVERY mode, off
 *                                       included (that is what "off" is for). It sends nothing, writes nothing
 *                                       and starts no read: it is built from the Lead Board copy the app
 *                                       already holds. A plain page with no script.
 *   GET  /admin/report-email/status     the one status line for Engine Controls.
 *   POST /admin/report-email/send-test  "Send test to me": one copy to the admin's own sign-in address.
 *   POST /admin/report-email/send-now   "Send now": this week's edition to the list of the mode. { again: true }
 *                                       only after the admin confirmed re-sending an edition that may have gone.
 *                                       The answer (and the question to confirm) names the week by its dates.
 *                                       On a Monday before 08:00 Toronto the service refuses it — "It goes out at
 *                                       8:00 am." — and that sentence is shown as it is, like any other refusal.
 *
 * SWITCH OFF: status and the two POSTs pass the request on untouched (next()) — the same "no such page" answer
 * as before this file existed, with no header set and nothing read. Only the preview answers.
 */

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const svcOf = (deps) => (deps && deps.service) || require('../services/reportEmailService');

/** The preview page: the status line, the subject and the email's own HTML. No script, no button. */
function previewPage(line, p) {
  const body = p.ok
    ? `<p class="k">Subject</p><p class="subject">${esc(p.subject)}</p><p class="k">The email</p><div class="mail">${p.html}</div>`
    : `<p class="note">${esc(p.reason)}</p>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Weekly report email — preview</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; background: #f8fafc; color: #1f2937; margin: 0; padding: 24px; }
  .wrap { max-width: 760px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 6px; }
  .note { font-size: 13px; line-height: 1.5; color: #475569; margin: 0 0 14px; }
  .line { font-size: 13px; line-height: 1.5; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 14px; margin: 0 0 18px; }
  .k { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #64748b; margin: 0 0 4px; }
  .subject { font-size: 15px; font-weight: 700; margin: 0 0 16px; }
  .mail { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 20px; }
</style></head>
<body><div class="wrap">
<h1>Weekly report email — preview</h1>
<p class="note">For named admins only. Opening this page sends nothing and starts no Lead Board read: it shows the email as it would read right now, from the Lead Board copy the app already holds. <a href="/admin/engines">Back to Engine Controls</a></p>
<p class="line" role="status">${esc(line)}</p>
${body}
</div></body></html>`;
}

async function preview(req, res, _next, deps) {
  res.set('Cache-Control', 'private, no-store');
  if (!deps.namedAdmin(req, res, 'see the weekly report email')) return;
  try {
    const svc = svcOf(deps);
    const st = await svc.status();
    res.status(200).type('html').send(previewPage(st.line, svc.preview()));
  } catch (_) { res.status(500).json({ error: 'The weekly report preview could not be built.' }); }
}

async function status(req, res, next, deps) {
  const svc = svcOf(deps);
  if (svc.mode() === 'off') return next();
  res.set('Cache-Control', 'private, no-store');
  if (!deps.namedAdmin(req, res, 'see the weekly report email')) return;
  try { res.json(await svc.status()); }
  catch (_) { res.status(500).json({ error: 'The weekly report email status could not be read.' }); }
}

/** "1 address" / "3 addresses". */
const addresses = (n) => (n === 1 ? '1 address' : `${n} addresses`);

/**
 * What the page shows after a button — plain words, built from the fixed outcome and reason only.
 * "Nothing was sent:" is said once, here: the service's reasons do not open with "not sent" themselves.
 */
function answerFor(r, sentWords) {
  if (r && r.outcome === 'sent') return { ok: true, outcome: 'sent', message: r.reason ? `${sentWords} (${r.reason})` : sentWords };
  if (r && r.needsConfirm) return { ok: false, outcome: 'confirm', needsConfirm: true, message: String(r.reason || '') };
  return { ok: false, outcome: String((r && r.outcome) || 'failed'), message: `Nothing was sent: ${String((r && r.reason) || 'it could not be sent')}.`.replace(/\.\.$/, '.') };
}

async function sendTest(req, res, next, deps) {
  const svc = svcOf(deps);
  if (svc.mode() === 'off') return next();
  res.set('Cache-Control', 'private, no-store');
  const actor = deps.namedAdmin(req, res, 'send a test of the weekly report email');
  if (!actor) return;
  try {
    // The address is the admin's own sign-in — never one from the request.
    const r = await svc.sendTest({ email: actor.email });
    const a = r && (r.outcome === 'unknown' || r.outcome === 'refused' || r.outcome === 'failed')
      ? { ok: false, outcome: r.outcome, message: `Test: ${String(r.reason || 'it could not be sent')}.` }
      : answerFor(r, 'A test copy was sent to your own address.');
    res.status(a.ok ? 200 : 409).json(a);
  } catch (_) { res.status(500).json({ error: 'The test could not be sent.' }); }
}

async function sendNow(req, res, next, deps) {
  const svc = svcOf(deps);
  if (svc.mode() === 'off') return next();
  res.set('Cache-Control', 'private, no-store');
  if (!deps.namedAdmin(req, res, 'send the weekly report email')) return;
  try {
    const r = await svc.sendNow({ again: !!(req.body && req.body.again === true) });
    const a = r && r.outcome === 'unknown'
      ? { ok: false, outcome: 'unknown', message: `No clear answer — ${String(r.reason || 'it may have been sent')}. It is not sent again on its own.` }
      // A Monday before 08:00 Toronto: the service's own plain sentence, with nothing put before it.
      : r && r.outcome === 'early' ? { ok: false, outcome: 'early', message: String(r.reason || 'It goes out at 8:00 am.') }
      // The answer names the week it sent (the service hands back its dates — nothing else).
      : answerFor(r, `${r && r.week ? `The edition for ${String(r.week)}` : 'This week’s edition'} was sent to ${addresses(Number(r && r.to) || 0)}.`);
    res.status(a.ok ? 200 : 409).json(a);
  } catch (_) { res.status(500).json({ error: 'The weekly report email could not be sent.' }); }
}

module.exports = { preview, status, sendTest, sendNow, previewPage };
