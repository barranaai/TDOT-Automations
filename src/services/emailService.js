const mail           = require('./microsoftMailService');   // module reference, so tests can stub sendEmail
const mondayApi      = require('./mondayApi');
const { ensureAccessToken } = require('./accessTokenService');
const { clientMasterBoardId } = require('../../config/monday');
const { LOGO_URL } = require('../branding');  // self-hosted logo on the CURRENT public domain
const { CLIENT_REPLY_TO, replyNoticeHtml } = require('../utils/clientContact');
const { caseSubject } = require('../utils/clientSubject');
const { isDocsOutsideApp } = require('../../config/caseTypes');

const CM_COLS = {
  clientEmail:   'text_mm0xw6bp',
  caseRef:       'text_mm142s49',
  caseType:      'dropdown_mm0xd1qn',
  accessToken:   'text_mm0x6haq',
  caseStage:     'color_mm0x8faa',
  paymentStatus: 'color_mm0x9fnn',
};

// Stages that indicate the intake email has already been sent.
// Only resend if the case is in one of these stages when the email is corrected.
// Early stages (before "Document Collection Started") are excluded — the email
// hasn't been sent yet, so the next normal send will use the corrected address.
// "Submitted" is excluded — the case is closed and resending serves no purpose.
let EMAIL_CHANGE_RETRY_MS = 2000;   // one retry of an unreadable held-onboarding check (tests shorten it)
const STAGES_REQUIRING_RESEND = new Set([
  'Document Collection Started',
  'Internal Review',
  'Submission Preparation',
  'Submission Ready',
]);

const BASE_URL       = process.env.RENDER_URL    || 'https://tdot-automations.onrender.com';
// Client emails reply to info@ (CLIENT_REPLY_TO, src/utils/clientContact.js) — never the EMAIL_REPLY_TO env value.

async function getClientDetails(itemId) {
  const data = await mondayApi.query(
    `query($itemId: ID!) {
       items(ids: [$itemId]) {
         name
         column_values(ids: ${JSON.stringify(Object.values(CM_COLS))}) { id text }
       }
     }`,
    { itemId: String(itemId) }
  );

  const item    = data.items[0];
  const cols    = item?.column_values || [];
  const col     = (id) => cols.find((c) => c.id === id)?.text?.replace(/\s+/g, ' ').trim() || '';

  return {
    clientName:  (item?.name || '').trim() || 'Client',
    clientEmail: col(CM_COLS.clientEmail),
    caseRef:     col(CM_COLS.caseRef),
    caseType:    col(CM_COLS.caseType),
    accessToken: col(CM_COLS.accessToken),
    caseStage:   col(CM_COLS.caseStage),   // the exact Case Stage label, for the subject (read at send time)
  };
}

function buildEmailHtml({ clientName, caseRef, caseType, accessToken, portalUrl, questionnaireUrl, documentsUrl, resend = false }) {
  const firstName = clientName.split(' ')[0] || 'Client';
  // A RESEND (staff button on the case page — Gauri 2026-09-04, point 03) is
  // the same links for a client who already has a case: no onboarding wording,
  // and the token is carried by the links only, never printed separately.
  // H & C, Faran 2026-12-24: no checklist or questionnaire in the app for this type — the team
  // emails the OneDrive folder link and the checklist by hand, so no "complete / upload" lines.
  const outside = isDocsOutsideApp(caseType);
  const outsideText = 'Your case team will email you a OneDrive folder link and your document checklist shortly. You can follow your case in your portal.';
  const intro = outside ? outsideText : resend
    ? `Here is your Client Portal link again. From the portal you can continue your questionnaire,
          upload any documents we have asked for, and see what still needs your attention.`
    : `Your case has been set up. We've created a single Client Portal where you can complete your
          questionnaire, upload documents, and track everything related to your case in one place.`;
  const showToken = Boolean(accessToken) && !resend;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${resend ? 'Your Client Portal link' : 'Your Case Is Ready — Action Required'}</title>
</head>
<body style="margin:0;padding:0;background:#FAF8F4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">

<table width="100%" cellpadding="0" cellspacing="0" style="background:#FAF8F4;padding:32px 16px;">
  <tr><td align="center">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;">

      <!-- Header -->
      <tr><td style="background:#0B1D32;border-radius:12px 12px 0 0;padding:28px 32px 26px;text-align:center;border-bottom:3px solid #C9A84C;">
        <img src="${LOGO_URL}" alt="TDOT Immigration" style="height:42px;object-fit:contain;display:inline-block;margin-bottom:10px;background:#fff;padding:3px 6px;border-radius:6px;">
        <div style="font-size:11px;letter-spacing:.18em;color:#C9A84C;text-transform:uppercase;font-weight:700;">Client Portal</div>
      </td></tr>

      <!-- Body -->
      <tr><td style="background:#fff;padding:36px 32px;">

        <p style="font-size:18px;font-weight:700;color:#1e293b;margin:0 0 8px;">Hi ${firstName},</p>
        <p style="font-size:15px;color:#475569;line-height:1.65;margin:0 0 24px;">
          ${intro}
        </p>

        <!-- Single portal CTA -->
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:10px;border:1px solid #e2e8f0;margin-bottom:28px;">
          <tr><td style="padding:24px;text-align:center;">
            <div style="font-size:32px;margin-bottom:8px;">🏠</div>
            <div style="font-size:16px;font-weight:700;color:#1e293b;margin-bottom:6px;">Your Client Portal</div>
            <p style="font-size:14px;color:#64748b;margin:0 0 18px;line-height:1.6;">
              ${outside ? 'Check your case\'s progress here at any time.' : `From the portal you can complete your questionnaire, upload requested documents,
              and check what still needs your attention. Save your progress at any time and
              return whenever you're ready.`}
            </p>
            <a href="${portalUrl}" style="display:inline-block;background:#8B0000;color:#fff;font-size:15px;font-weight:700;padding:13px 28px;border-radius:8px;text-decoration:none;">
              Open Your Portal →
            </a>
          </td></tr>
        </table>

        <!-- Case details -->
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f9ff;border-radius:10px;border:1px solid #bae6fd;margin-bottom:28px;">
          <tr><td style="padding:16px 20px;">
            <div style="font-size:12px;font-weight:700;color:#0369a1;text-transform:uppercase;letter-spacing:.06em;margin-bottom:10px;">Your Case Details</div>
            <table cellpadding="0" cellspacing="0">
              <tr>
                <td style="font-size:13px;color:#64748b;padding:3px 16px 3px 0;white-space:nowrap;">Case Reference</td>
                <td style="font-size:13px;font-weight:700;color:#1e293b;">${caseRef}</td>
              </tr>
              ${caseType ? `<tr>
                <td style="font-size:13px;color:#64748b;padding:3px 16px 3px 0;white-space:nowrap;">Case Type</td>
                <td style="font-size:13px;font-weight:600;color:#1e293b;">${caseType}</td>
              </tr>` : ''}
              ${showToken ? `<tr>
                <td style="font-size:13px;color:#64748b;padding:3px 16px 3px 0;white-space:nowrap;">Access Token</td>
                <td style="font-size:13px;font-family:monospace;color:#1e293b;">${accessToken}</td>
              </tr>` : ''}
            </table>
          </td></tr>
        </table>

        ${outside ? replyNoticeHtml('case', { margin: '0' }) : replyNoticeHtml(resend ? 'case' : 'items', { margin: '0' })}

      </td></tr>

      <!-- Footer -->
      <tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;border-radius:0 0 12px 12px;padding:20px 32px;text-align:center;">
        <p style="font-size:12px;color:#94a3b8;margin:0;line-height:1.6;">
          TDOT Immigration Services<br>
          ${resend ? 'Your case officer re-sent your portal link so you can pick up where you left off.' : 'This email was sent to you because your case has been activated in our system.'}<br>
          Please do not forward this email — the form links are specific to your case.
        </p>
      </td></tr>

    </table>
  </td></tr>
</table>

</body>
</html>`;
}

/**
 * Called when the "Client Email" column is corrected on the Client Master Board.
 *
 * If the case has already passed the intake-email stage, the officer has
 * corrected an address after the original email was sent to the wrong inbox.
 * This resends the intake email to the updated (correct) address and posts
 * an audit comment on the Monday item so the correction is traceable.
 *
 * Safe no-ops:
 *  - Email cleared / blank value            → skipped (logged)
 *  - Stage is before Document Collection    → skipped (email not yet sent)
 *  - Stage is "Submitted" (terminal)        → skipped (case is closed)
 */
async function onClientEmailChanged(itemId) {
  // Single query: fetch case stage, the now-updated email, and case ref
  const data = await mondayApi.query(
    `query($itemId: ID!) {
       items(ids: [$itemId]) {
         column_values(ids: [
           "${CM_COLS.caseStage}",
           "${CM_COLS.clientEmail}",
           "${CM_COLS.caseRef}",
           "${CM_COLS.paymentStatus}"
         ]) { id text }
       }
     }`,
    { itemId: String(itemId) }
  );

  const cols      = data?.items?.[0]?.column_values || [];
  const col       = (id) => cols.find((c) => c.id === id)?.text?.replace(/\s+/g, ' ').trim() || '';
  const caseStage = col(CM_COLS.caseStage);
  const newEmail  = col(CM_COLS.clientEmail);
  const caseRef   = col(CM_COLS.caseRef);

  const label = caseRef || `item ${itemId}`;

  if (!newEmail) {
    console.log(`[Email] Client email cleared for ${label} — skipping resend`);
    return;
  }

  if (!STAGES_REQUIRING_RESEND.has(caseStage)) {
    console.log(`[Email] Client email updated for ${label}, stage "${caseStage || 'unknown'}" — intake email not yet sent, no resend needed`);
    return;
  }

  // Payment gate: a deferred unpaid case can sit in a resend-eligible stage
  // WITHOUT the intake email ever having been sent — correcting its email
  // address must not cold-send onboarding to an unpaid client.
  if (col(CM_COLS.paymentStatus) !== 'Paid') {
    console.log(`[Email] Client email updated for ${label} but Payment Status ≠ Paid — no resend (onboarding gated on payment)`);
    return;
  }

  // HELD for signatures (Payment Status set to Paid by hand before the
  // agreement was fully signed): the intake email has not gone out yet, and a
  // corrected address must not send it early. If the agreement IS complete and
  // onboarding is still owed, start it now — the intake email then goes to the
  // corrected address, once. Anything else (never held, already onboarded — even
  // if a later hold note appeared — a read error, the switch off) is today's
  // correction resend.
  const resume = require('./onboardingResumeService');
  const ask = () => resume.resumeIfOwed({ itemId, trigger: 'email-change', dryRun: true });
  let held = resume.isEnabled() ? await ask() : { action: 'none', code: 'disabled' };
  if (held.action === 'error') {   // one retry of an unreadable check before today's resend
    await new Promise((r) => setTimeout(r, EMAIL_CHANGE_RETRY_MS));
    held = await ask();
  }
  if (held.code === 'unreadable') {
    // Held, fully signed and owed a start, but the last checks couldn't be read:
    // the 15-minute sync starts it (with its record) and the intake email then
    // goes to this corrected address. Sending it alone here would leave the
    // checklist unbuilt behind a "resent" note.
    console.log(`[Email] Client email corrected for ${label} — held onboarding pending, left to the status sync`);
    return;
  }
  if (held.code === 'waiting' && !held.evidence) {
    console.log(`[Email] Client email corrected for ${label} — onboarding is held for signatures, nothing sent now`);
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
      { itemId: String(itemId),
        body: `Client email updated to ${newEmail}. Onboarding is on hold (waiting for the ${held.detail || 'signatures'}), so nothing was sent now — the intake email goes to this address when onboarding starts.` }
    ).catch((err) => console.warn(`[Email] held-case note failed for ${label}: ${err.message}`));
    return;
  }
  if (held.action === 'resume') {
    const r = await resume.resumeIfOwed({ itemId, trigger: 'email-change' });
    console.log(`[Email] Client email corrected for ${label} — held onboarding: ${r.action}${r.code ? ` (${r.code})` : ''}`);
    return;
  }

  console.log(`[Email] Client email corrected for ${label} (stage: "${caseStage}") — resending intake email to ${newEmail}`);

  const r = await sendIntakeEmail(itemId);
  if (!r || !r.sent) {
    console.warn(`[Email] Client email corrected for ${label} but the intake email was NOT resent: ${(r && r.reason) || 'unknown reason'}`);
    return;
  }

  // Audit comment on the Monday item so the correction is fully traceable
  await mondayApi.query(
    `mutation($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
    {
      itemId: String(itemId),
      body: `Intake email resent — client email address was corrected.\nNew address: ${newEmail}\nCase stage at time of correction: ${caseStage}`,
    }
  );

  console.log(`[Email] Audit comment posted on ${label} after email correction resend`);
}

/**
 * Send the client intake email with questionnaire + document upload links.
 * Called after both templates are applied for a case.
 */
/**
 * @param {string} itemId  Client Master item
 * @param {{ resend?: boolean }} [opts]  resend=true sends the "here is your
 *   portal link again" variant (staff button on the case page) — same links,
 *   same token (never rotated, so every earlier link keeps working).
 * @returns {Promise<{ sent: boolean, to: string, caseRef: string, reason?: string }>}
 *   The automatic callers ignore this; the staff route reports it.
 */
async function sendIntakeEmail(itemId, opts = {}) {
  const resend = opts.resend === true;
  const client = await getClientDetails(itemId);

  if (!client.clientEmail) {
    console.warn(`[Email] No email address for item ${itemId} — skipping intake email`);
    return { sent: false, to: '', caseRef: client.caseRef, reason: 'This case has no client email on the Client Master row.' };
  }

  if (!client.caseRef) {
    console.warn(`[Email] No case ref for item ${itemId} — skipping intake email`);
    return { sent: false, to: client.clientEmail, caseRef: '', reason: 'This case has no case reference yet.' };
  }

  const encodedRef = encodeURIComponent(client.caseRef);

  // Guarantee a valid token exists before building the URL.
  // If the create_item webhook missed or was delayed, generate one now so the
  // client always receives a working link.
  const accessToken = client.accessToken
    || await ensureAccessToken(itemId).catch((err) => {
      console.error(`[Email] Could not ensure access token for item ${itemId}:`, err.message);
      return '';
    });

  if (!accessToken) {
    console.error(`[Email] No access token available for item ${itemId} (${client.caseRef}) — intake email not sent`);
    return { sent: false, to: client.clientEmail, caseRef: client.caseRef, reason: 'No access token could be created for this case.' };
  }

  const portalUrl        = `${BASE_URL}/client/${encodedRef}?t=${encodeURIComponent(accessToken)}`;
  const questionnaireUrl = `${BASE_URL}/q/${encodedRef}?t=${encodeURIComponent(accessToken)}`;
  const documentsUrl     = `${BASE_URL}/documents/${encodedRef}?t=${encodeURIComponent(accessToken)}`;   // the page checks the code (2026-10-31)

  await mail.sendEmail({
    to:      client.clientEmail,
    subject: caseSubject(resend
      ? 'Your Client Portal link'
      : `Action Required — Your ${client.caseType || 'Immigration'} Case Is Ready`, client.caseRef, client.caseStage),
    html:    buildEmailHtml({ ...client, portalUrl, questionnaireUrl, documentsUrl, resend }),
    replyTo: CLIENT_REPLY_TO,
    tag:     { caseRef: client.caseRef, caseItemId: itemId, kind: resend ? 'portal-link' : 'case-ready' },
  });

  console.log(`[Email] ${resend ? 'Portal access email re-sent' : 'Intake email sent'} to ${maskAddr(client.clientEmail)} for case ${client.caseRef}`);
  return { sent: true, to: client.clientEmail, caseRef: client.caseRef };
}

/** Log-safe address: first character + domain. */
function maskAddr(email) {
  const s = String(email || '').trim();
  const at = s.lastIndexOf('@');
  return at < 1 ? '***' : Array.from(s)[0] + '***' + s.slice(at);
}

// BASE_URL / STAGES_REQUIRING_RESEND / maskAddr are shared with
// sponsorOnboardingService so the sponsor's link and gates are the client's.
/**
 * The AUTOMATIC onboarding starts (stage webhook, deferred paid start, case-ref resume)
 * send the intake email and used to ignore the answer. Since 2026-11-04 a phone-only
 * walk-in can have a case with no email, so a case-row note now says when the email
 * could not go out for that reason. Its wording starts like Needs-attention's
 * "intakeFailed" note, so the Summary lists the case. Other skips (no case reference
 * yet) are transient and stay log-only, as before. Never throws.
 */
async function sendIntakeEmailAuto(itemId) {
  const r = await module.exports.sendIntakeEmail(itemId);   // via exports: tests stub it
  if (r && r.sent) {
    // The record the admin resend tool leaves (server.js): the automatic document reminder's
    // 24-hour check reads it (docReminderService INTAKE_NOTE_RE), the held-onboarding resume
    // reads it as "already sent", and the Summary's "not confirmed" item clears on it. Until
    // 2026-11-07 the automatic path left none, so a case resumed days after its payment could
    // be chased the morning after its portal email (review [30]). Best-effort: never throws.
    const { torontoTime } = require('../utils/torontoTime');
    await mondayApi.query('mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }', {
      id: String(itemId),
      b: `📬 <b>Intake email sent</b> ("Your case is ready") to ${maskAddr(r.to)} — ${torontoTime(Date.now())} (Toronto)`,
    }).catch((err) => console.warn(`[Email] intake-sent note failed for item ${itemId}: ${err.message}`));
  }
  if (r && !r.sent && /no client email/i.test(String(r.reason || ''))) {
    await mondayApi.query('mutation($id: ID!, $b: String!) { create_update(item_id: $id, body: $b) { id } }', {
      id: String(itemId),
      b: '⚠ <b>The client’s intake email did not go out</b> — there is no client email on this case, so the client has NOT received their portal link. ' +
         'Add the client’s email on their lead page (Basic details) — the link then goes out by itself — or send the client their portal link yourself (text / WhatsApp).',
    }).catch((err) => console.warn(`[Email] no-email note failed for item ${itemId}: ${err.message}`));
  }
  return r;
}

module.exports = { sendIntakeEmail, sendIntakeEmailAuto, onClientEmailChanged, BASE_URL, STAGES_REQUIRING_RESEND, maskAddr,
  _setRetryMsForTests: (ms) => { EMAIL_CHANGE_RETRY_MS = ms; } };
