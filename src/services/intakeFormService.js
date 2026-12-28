/**
 * Intake Form Service (V2 — built to TDOT's "Client Intake Form and Lead
 * Triage Brief for IT Team", sections A–G).
 *
 *   buildIntakeFormHtml()        → the public form (conditional sections, uploads)
 *   processIntakeSubmission()    → validate → create lead → upload letters +
 *                                  full JSON archive to the client's intake
 *                                  OneDrive folder → staff digest on the lead
 *
 * Storage model (hybrid):
 *   - Fields staff/the priority rules need  → Lead Board columns (COL_TYPE in
 *     leadService — relationship, service, status, deadlines, enforcement,
 *     refusal, CRS, consents, …)
 *   - The COMPLETE raw submission           → intake-submission.json in
 *     "Client Documents/{name} - LEAD-{id}/Intake/" (+ uploaded letters)
 *   - A readable digest                     → Monday update on the lead item
 *
 * Existing clients (section B) are captured and tagged but NOT funneled into
 * booking — they get a "we'll route you to your case team" thank-you. Full
 * internal routing is the next build step.
 */

'use strict';

const leadService = require('./leadService');
const { BRAND, TDOT_LOGO_LIGHT_HTML } = require('../branding');
const { CURRENT_STATUS, STATUS_WITH_EXPIRY } = require('../../config/optionLists');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ─── Section C: service dropdown (verbatim from the brief) ───────────────────
const SERVICE_GROUPS = {
  'Permanent Residence': [
    'Express Entry profile', 'Express Entry ITA and eAPR', 'PNP or OINP', 'Spousal sponsorship',
    'Family sponsorship', 'Caregiver pathway', 'Humanitarian and compassionate',
    // 'PR application review' retired from the form 2026-07-30 (user request) —
    // serviceToCaseType still maps it for historical leads.
  ],
  'Temporary Residence': [
    'Study permit', 'Work permit', 'PGWP', 'BOWP', 'Visitor visa or TRV', 'Visitor record',
    'Super Visa', 'Status extension', 'Status restoration',
  ],
  'After PR Services': [
    'PR card renewal', 'PR travel document', 'Citizenship', 'Residency obligation review',
    'Name update or document correction',
  ],
  'Employer Services': [
    'LMIA', 'LMIA exempt work permit', 'Employer portal submission', 'Job offer support',
    'Employer compliance support',
  ],
  'Other Support': [
    'Refusal review', 'ATIP or GCMS notes', 'Webform', 'Passport request or VFS support',
    'Case strategy consultation', 'Other',   // document-review option removed 2026-08-17 — service not offered
  ],
};
const ALL_SERVICES = Object.values(SERVICE_GROUPS).flat();

/** Map the specific service to the broad interest the existing funnel logic understands. */
function serviceToInterest(service) {
  const s = String(service || '');
  if (s === 'Study permit') return 'Study Permit';
  if (['Visitor visa or TRV', 'Visitor record', 'Super Visa'].includes(s)) return 'Visitor Visa';
  if (s === 'Citizenship') return 'Citizenship';
  if (['Work permit', 'PGWP', 'BOWP', 'Status extension', 'Status restoration',
       'LMIA', 'LMIA exempt work permit', 'Employer portal submission', 'Job offer support',
       'Employer compliance support'].includes(s)) return 'Work Permit';
  if (['Spousal sponsorship', 'Family sponsorship'].includes(s)) return 'Spousal Sponsorship';
  if (['Express Entry profile', 'Express Entry ITA and eAPR', 'PNP or OINP', 'Caregiver pathway',
       'Humanitarian and compassionate', 'PR application review', // retired from the form; kept so historical leads still map
       'PR card renewal', 'PR travel document', 'Residency obligation review'].includes(s)) return 'Permanent Residence';
  return 'Other';
}

/** Which F-block (service-specific questions) a service shows. */
function serviceToFBlock(service) {
  const s = String(service || '');
  if (['Express Entry profile', 'Express Entry ITA and eAPR'].includes(s)) return 'F1';
  if (s === 'PNP or OINP') return 'F2';
  if (['Work permit', 'PGWP', 'BOWP', 'Status extension', 'Status restoration'].includes(s)) return 'F3';
  if (s === 'Study permit') return 'F4';
  if (['Visitor visa or TRV', 'Visitor record', 'Super Visa'].includes(s)) return 'F5';
  if (['Spousal sponsorship', 'Family sponsorship'].includes(s)) return 'F6';
  if (['PR card renewal', 'PR travel document', 'Citizenship', 'Residency obligation review',
       'Name update or document correction'].includes(s)) return 'F7';
  if (['LMIA', 'LMIA exempt work permit', 'Employer portal submission', 'Job offer support',
       'Employer compliance support'].includes(s)) return 'F8';
  if (s === 'Refusal review') return 'F9';
  if (['ATIP or GCMS notes', 'Webform', 'Passport request or VFS support'].includes(s)) return 'F10';
  return null;
}

// ─── Server-side validation ───────────────────────────────────────────────────

const DEADLINE_REASONS = ['ITA deadline', 'Passport request deadline', 'Restoration deadline', 'Status expiry',
  'CBSA or removal matter', 'Hearing or appointment', 'PNP deadline', 'Employer deadline', 'School deadline', 'Other'];
const REFUSAL_TYPES = ['Visitor visa', 'Study permit', 'Work permit', 'Spousal sponsorship', 'PR application',
  'Express Entry', 'PNP', 'Refugee or H and C', 'Other'];
const HOW_HEARD = ['Existing client', 'Referral', 'Social media', 'Google', 'Website', 'Walk in', 'Event'];
const RELATIONSHIPS = ['New inquiry', 'Existing client with active application', 'Previous client with completed or inactive application'];
// 'General information' removed from NEW inquiries (consultant feedback
// 2026-08-28) — low-value intent. Existing leads that chose it are untouched:
// the Monday label stays, the queue pill still renders it, and
// leadPriorityService still tiers it. This enum only gates NEW submissions.
const INTENTS  = ['Book consultation', 'Start new application', 'Request quote', 'Existing file update'];
const STATUSES = CURRENT_STATUS;   // canonical list shared with the pre-consult form
const YN  = ['Yes', 'No'];
const YNS = ['Yes', 'No', 'Not sure'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate the public submission. Every enum is whitelist-checked and every
 * date format-checked: these values flow into Monday status/dropdown columns
 * with create_labels_if_missing, so anything not on a whitelist must be
 * rejected here or the public could mint junk board labels (and a single bad
 * value fails the whole 21-column write).
 */
// Lead Board "Preferred contact" dropdown labels (a hint, not consent).
const PREFERRED_CONTACT = ['Email', 'Phone', 'WhatsApp'];

/**
 * Is this text shaped like an email address? The same answer, for every text, as the pattern this replaced
 * ( /^[^\s@]+@[^\s@]+\.[^\s@]+$/ ) — but read in one pass. On a long answer made of dots that pattern took
 * 7 seconds for 64 KB, and far longer when the form sent the email field many times; for that long the app
 * answered NOBODY (one process serves everyone), on a public form with no sign-in (2026-12-29).
 * test/intakeEmailCheck.test.js holds the two side by side.
 */
function emailShaped(s) {
  const at = s.indexOf('@');
  if (at < 1 || s.indexOf('@', at + 1) !== -1 || /\s/.test(s)) return false;   // one "@", not first, no blank anywhere
  const dot = s.indexOf('.', at + 2);                                          // a "." with something on both sides
  return dot !== -1 && dot < s.length - 1;
}

function validateIntake(f) {
  const errors = [];
  const req  = (key, label) => { if (!String(f[key] || '').trim()) errors.push(`${label} is required.`); };
  const inEnum = (key, list, label, required) => {
    const v = String(f[key] || '').trim();
    if (!v) { if (required) errors.push(`${label} is required.`); return; }
    if (!list.includes(v)) errors.push(`${label}: invalid selection.`);
  };
  const isDate = (key, label, required) => {
    const v = String(f[key] || '').trim();
    if (!v) { if (required) errors.push(`${label} is required.`); return; }
    if (!DATE_RE.test(v)) errors.push(`${label}: please use the date picker (YYYY-MM-DD).`);
  };

  req('fullName', 'Full legal name');
  if (!emailShaped(String(f.email || ''))) errors.push('A valid email address is required.');
  req('phone', 'Contact number');
  inEnum('preferredContact', PREFERRED_CONTACT, 'Preferred way to contact you', false);
  req('residentialAddress', 'Residential address');
  inEnum('insideCanada', YN, 'Are you currently inside Canada', true);
  if (f.insideCanada === 'No') req('currentCountry', 'Current country (you said you are outside Canada)');
  inEnum('relationshipWithTdot', RELATIONSHIPS, 'Relationship with TDOT', true);
  inEnum('serviceRequired', ALL_SERVICES, 'Service required', true);
  req('situationDescription', 'A brief explanation of your inquiry');
  inEnum('whatDoYouWant', INTENTS, 'What you would like to do', true);
  inEnum('currentStatus', STATUSES, 'Current immigration status', true);
  isDate('statusExpiry', 'Status expiry date', STATUS_WITH_EXPIRY.includes(f.currentStatus));
  inEnum('urgentDeadline', YN, 'Urgent deadline question', true);
  isDate('deadlineDate', 'Deadline date', f.urgentDeadline === 'Yes');
  inEnum('deadlineReason', DEADLINE_REASONS, 'Deadline reason', f.urgentDeadline === 'Yes');
  inEnum('removalOrder', YNS, 'Removal/enforcement question', true);
  inEnum('enforcementLetter', YNS, 'CBSA/IRCC letter question', true);
  if (f.insideCanada === 'Yes') inEnum('restorationPeriod', YN, 'Restoration period question', true);
  isDate('restorationDeadline', 'Restoration deadline', false);
  inEnum('recentRefusal', YN, 'Recent refusal question', true);
  inEnum('refusalType', REFUSAL_TYPES, 'What was refused', f.recentRefusal === 'Yes');
  isDate('refusalDate', 'Refusal date', f.recentRefusal === 'Yes');
  inEnum('hasSpouse', YN, 'Spouse/partner question', true);
  inEnum('spouseAccompanying', YNS, 'Spouse accompanying question', f.hasSpouse === 'Yes');
  {
    const n = Number(String(f.childrenCount ?? '').trim());
    if (!Number.isInteger(n) || n < 0 || n > 12) errors.push('Dependent children must be a whole number between 0 and 12.');
    else inEnum('childrenAccompanying', ['All', 'Some', 'None', 'Not sure'], 'Children accompanying question', n > 0);
  }
  inEnum('howHeard', HOW_HEARD, 'How you heard about TDOT', true);
  for (const k of ['f1_itaDeadline', 'f2_deadline', 'f4_deadline', 'f7_prDate', 'f9_deadline', 'f9_refusalDate', 'f10_deadline']) {
    isDate(k, 'Date field', false);
  }
  inEnum('f9_refusalType', REFUSAL_TYPES, 'Refused application type', false);
  if (String(f.f1_crsScore || '').trim()) {
    const n = Number(f.f1_crsScore);
    if (!Number.isInteger(n) || n < 0 || n > 1200) errors.push('CRS score must be a whole number between 0 and 1200.');
  }
  for (const [k, label] of [['consentContact', 'Consent to contact'], ['consentAccuracy', 'Accuracy confirmation'],
    ['consentDisclaimer', 'Disclaimer acknowledgment'], ['consentStorage', 'Permission to store information']]) {
    if (f[k] !== 'on' && f[k] !== 'true' && f[k] !== '1') errors.push(`${label} checkbox must be accepted.`);
  }
  return errors;
}

// ─── Submission processing ────────────────────────────────────────────────────

/**
 * @param {object} f      multipart text fields (req.body)
 * @param {object} files  multer files map: { enforcementLetter?: [..], refusalLetter?: [..] }
 * @returns {Promise<{ ok: boolean, html: string, leadId?: string }>}
 */
async function processIntakeSubmission(f, files = {}) {
  const errors = validateIntake(f);
  if (errors.length) return { ok: false, html: buildErrorsHtml(errors) };

  const isExistingClient = f.relationshipWithTdot === 'Existing client with active application';
  const interest = serviceToInterest(f.serviceRequired);
  const country = f.insideCanada === 'Yes' ? 'Canada' : String(f.currentCountry || '').trim();
  // ONE canonical name string: createLead trims before naming the OneDrive
  // folder, so uploads must use the identical trimmed value or a stray space
  // would silently split the client's files into a second folder.
  const fullName = String(f.fullName || '').trim();
  // Only the ACTIVE service's F-block answers count — hidden blocks keep
  // stale values in the browser, which must not become triage data.
  const activeBlock = serviceToFBlock(f.serviceRequired);
  const inVSW = STATUS_WITH_EXPIRY.includes(f.currentStatus);

  // 1. Create the lead with the fields the existing funnel already understands.
  const lead = await leadService.createLead({
    fullName, email: f.email, phone: f.phone, country,
    caseTypeInterest: interest,
    situationDescription: f.situationDescription,
    howHeard: f.howHeard,
    sourceChannel: 'Website',
  });
  const leadId = lead.id;

  // 2. Write the V2 columns (best-effort — a column hiccup must not lose the lead).
  const v2Fields = {
    relationshipWithTdot: f.relationshipWithTdot,
    serviceRequired:      f.serviceRequired,
    whatDoYouWant:        f.whatDoYouWant,
    insideCanada:         f.insideCanada,
    residentialAddress:   f.residentialAddress,
    currentStatus:        f.currentStatus,
    statusExpiry:         inVSW ? f.statusExpiry : '',
    removalOrder:         f.removalOrder,
    enforcementLetter:    f.enforcementLetter,
    recentRefusal:        f.recentRefusal,
    // E-section refusal answers win; a Refusal-review client reviewing an OLD
    // refusal (E9=No) still gets their F9 answers onto the triage columns.
    refusalType:          f.recentRefusal === 'Yes' ? f.refusalType : (activeBlock === 'F9' ? f.f9_refusalType || '' : ''),
    refusalDate:          f.recentRefusal === 'Yes' ? f.refusalDate : (activeBlock === 'F9' ? f.f9_refusalDate || '' : ''),
    restorationPeriod:    f.insideCanada === 'Yes' ? f.restorationPeriod : '',
    restorationDeadline:  (f.insideCanada === 'Yes' && f.restorationPeriod === 'Yes') ? f.restorationDeadline : '',
    referredBy:           f.howHeard === 'Referral' ? f.referredBy : '',
    existingFileType:     f.relationshipWithTdot === 'New inquiry' ? '' : f.existingFileType,
    hasSpouse:            f.hasSpouse,
    spouseAccompanying:   f.hasSpouse === 'Yes' ? f.spouseAccompanying : '',
    childrenCount:        f.childrenCount,
    childrenAccompanying: Number(f.childrenCount) > 0 ? f.childrenAccompanying : '',
    consentsAt:           new Date().toISOString(),
    crsScore:             activeBlock === 'F1' ? f.f1_crsScore : '',
    itaDeadline:          activeBlock === 'F1' ? f.f1_itaDeadline : '',
    // Optional hint, not consent; blank is skipped by updateLead (never clears).
    preferredContact:     PREFERRED_CONTACT.includes(f.preferredContact) ? f.preferredContact : '',
    // Marketing consent (group 3 item 2, MARKETING_OPTIN): ONLY a ticked optional box writes "Opted in · Email · Website
    // form · <time> · wording v1"; unticked or switch off = '' = nothing written (updateLead skips blanks).
    marketingConsent:     require('./marketingConsent').formValue(f),
  };
  // Urgency deadline: E2/E3 win; else borrow the ACTIVE block's service deadline.
  if (f.urgentDeadline === 'Yes' && f.deadlineDate) {
    v2Fields.deadlineDate = f.deadlineDate;
    v2Fields.deadlineReason = f.deadlineReason;
  } else {
    const borrowed =
      (activeBlock === 'F2'  && f.f2_deadline  && { date: f.f2_deadline,  reason: 'PNP deadline' })    ||
      (activeBlock === 'F4'  && f.f4_deadline  && { date: f.f4_deadline,  reason: 'School deadline' }) ||
      (activeBlock === 'F9'  && f.f9_deadline  && { date: f.f9_deadline,  reason: 'Other' })           ||
      (activeBlock === 'F10' && f.f10_deadline && { date: f.f10_deadline, reason: 'Other' })           || null;
    if (borrowed) { v2Fields.deadlineDate = borrowed.date; v2Fields.deadlineReason = borrowed.reason; }
  }
  try {
    await leadService.updateLead(leadId, v2Fields);
  } catch (err) {
    console.error(`[Intake] V2 column write failed for ${leadId} (lead kept): ${err.message}`);
  }

  // 2b. RULES decide the priority/tier (deterministic, per the TDOT brief);
  //     Critical leads fire an internal alert. The AI below is opinion only.
  let rulesResult = null;
  try {
    rulesResult = await require('./leadPriorityService').applyPriority(leadId, { ...v2Fields, fullName, email: f.email, phone: f.phone, urgentDeadline: f.urgentDeadline });
  } catch (err) {
    console.error(`[Intake] Priority evaluation failed for ${leadId}: ${err.message}`);
  }

  // 2c. Acknowledge receipt — a simple "we're reviewing your inquiry" email
  //     with NO booking link. The booking invite is a separate, staff-sent
  //     email (portal Leads tab / Booking Invite column) whose body the team
  //     personalizes per lead, so the invite is never auto-fired at intake.
  sendIntakeAcknowledgement({ fullName, email: f.email, leadId }).catch((err) =>
    console.error(`[Intake] Acknowledgement email failed for ${leadId}: ${err.message}`));

  // 3. Upload letters + the full JSON archive to the intake OneDrive folder.
  //    Path-addressed PUTs auto-create the folder, so this never races the
  //    fire-and-forget ensureLeadFolder in createLead.
  const uploaded = [];
  const rejectedUploads = Array.isArray(f._rejectedUploads) ? f._rejectedUploads : [];
  try {
    const oneDrive = require('./oneDriveService');
    const put = (filename, buffer, mimeType) => oneDrive.uploadFile({
      clientName: fullName, caseRef: `LEAD-${leadId}`, category: 'Intake', filename, buffer, mimeType,
    });
    // Stored content-type derived from the validated extension — never trust
    // the client-supplied mimetype.
    const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
    for (const [field, base] of [['enforcementLetterFile', 'enforcement-letter'], ['refusalLetterFile', 'refusal-letter'],
                                 ['f9LetterFile', 'refusal-review-letter'], ['f10LetterFile', 'reference-letter']]) {
      const file = files[field] && files[field][0];
      if (!file) continue;
      const ext = (file.originalname.match(/\.(pdf|jpe?g|png)$/i) || ['', 'pdf'])[1].toLowerCase();
      await put(`${base}.${ext}`, file.buffer, MIME[ext] || 'application/octet-stream');
      uploaded.push(`${base}.${ext}`);
    }
    const archive = { submittedAt: new Date().toISOString(), leadId, fields: { ...f }, uploadedFiles: uploaded };
    delete archive.fields.consentContact; delete archive.fields.consentAccuracy;
    delete archive.fields.consentDisclaimer; delete archive.fields.consentStorage;
    archive.consents = { contact: true, accuracy: true, disclaimer: true, storage: true, at: archive.submittedAt };
    // the marketing box's record (group 3 item 2): only a ticked box written above — the value and the exact words agreed to
    delete archive.fields.marketingOptIn;
    if (v2Fields.marketingConsent) archive.marketingConsent = { value: v2Fields.marketingConsent, wording: require('./marketingConsent').MARKETING_WORDING_V1, version: require('./marketingConsent').WORDING_VERSION };
    await put('intake-submission.json', Buffer.from(JSON.stringify(archive, null, 2)), 'application/json');
  } catch (err) {
    console.warn(`[Intake] OneDrive archive/upload failed for ${leadId} (non-fatal): ${err.message}`);
  }

  // 4. Staff digest on the lead (best-effort).
  try {
    const mondayApi = require('./mondayApi');
    await mondayApi.query(
      `mutation($itemId: ID!, $body: String!){ create_update(item_id: $itemId, body: $body){ id } }`,
      { itemId: String(leadId), body: buildDigest(f, uploaded, rejectedUploads) }
    );
  } catch (err) {
    console.warn(`[Intake] Digest update failed for ${leadId}: ${err.message}`);
  }

  // 5. AI second opinion — skip for existing clients (they are not sales leads).
  if (!isExistingClient) {
    leadService.qualifyLead(leadId, {
      ...lead, ...v2Fields, serviceRequired: f.serviceRequired,
      rulesPriority: rulesResult ? rulesResult.priority : '',
    }).catch((err) => console.error(`[Intake] Qualification failed for ${leadId}:`, err.message));
  }

  return { ok: true, leadId, html: buildThanksHtml(f, isExistingClient) };
}

/**
 * Receipt email sent to every intake submitter: we received your inquiry and
 * the team is reviewing it. Deliberately contains NO booking link — the
 * booking invite is a separate, personalized email staff send from the portal.
 */
async function sendIntakeAcknowledgement({ fullName, email, leadId }) {
  if (!String(email || '').trim()) return;
  const microsoftMail = require('./microsoftMailService');
  const first = esc(String(fullName || 'there').trim().split(/\s+/)[0]);
  await microsoftMail.sendEmail({
    to: email,
    subject: 'We received your inquiry — TDOT Immigration',
    html: `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:${BRAND.textOnLight}">
      <div style="background:${BRAND.darkPanel};padding:24px;border-radius:12px 12px 0 0;text-align:center">${TDOT_LOGO_LIGHT_HTML}
        <h1 style="color:${BRAND.textOnDark};margin:12px 0 0;font-size:20px">We received your inquiry</h1></div>
      <div style="background:${BRAND.lightCard};padding:28px;border-radius:0 0 12px 12px;border:1px solid ${BRAND.border}">
        <p>Hi ${first},</p>
        <p>Thank you for contacting TDOT Immigration. Your inquiry has been received and our team is reviewing the details you shared.</p>
        <p>We will get back to you soon with the next steps for your case.</p>
        ${require('../utils/clientContact').replyNoticeHtml('lead', { margin: '24px 0 0' })}
      </div></div>`,
    replyTo: require('../utils/clientContact').CLIENT_REPLY_TO,
    tag: { leadId, kind: 'intake-ack' },
  });
  console.log(`[Intake] Acknowledgement emailed to ${email}`);
}

/**
 * COMPLETE intake digest for staff, posted as a Monday update — every answer
 * the client gave, in the form's own section order, so the Updates tab is a
 * full read of the submission. Monday renders update bodies as HTML, and
 * every value here is attacker-controlled (public form) — so EVERYTHING
 * interpolated, including F-block field names, goes through esc().
 */
function buildDigest(f, uploaded = [], rejectedUploads = []) {
  const lines = [];
  const add = (label, v) => { if (String(v || '').trim()) lines.push(`<b>${label}:</b> ${esc(v)}`); };
  const section = (title) => lines.push(`<br><b><u>${title}</u></b>`);
  const alert = [];
  if (f.removalOrder === 'Yes') alert.push('REMOVAL/ENFORCEMENT ORDER');
  if (f.enforcementLetter === 'Yes') alert.push('CBSA/IRCC LETTER RECEIVED');
  if (alert.length) lines.push(`🚨 <b>${alert.join(' · ')} — review urgently</b><br>`);

  lines.push('<b>— Intake Form Submission (complete) —</b>');

  section('1 · Basic Information');
  add('Full legal name', f.fullName);
  add('Email', f.email);
  add('Phone', f.phone);
  add('Residential address', f.residentialAddress);
  add('Inside Canada', f.insideCanada);
  add('Country', f.insideCanada === 'Yes' ? 'Canada' : f.currentCountry);

  section('2 · Family Members');
  add('Spouse/common-law partner', f.hasSpouse);
  add('Spouse accompanying', f.hasSpouse === 'Yes' ? f.spouseAccompanying : '');
  add('Dependent children', f.childrenCount);
  add('Children accompanying', Number(f.childrenCount) > 0 ? f.childrenAccompanying : '');

  section('3 · Current Immigration Status');
  add('Status', f.currentStatus);
  add('Status expiry', f.statusExpiry);
  add('Recent extension/status application', f.recentExtension);
  add('Extension details', f.recentExtensionDetails);

  section('4 · Relationship With TDOT');
  add('Relationship', f.relationshipWithTdot);
  add('Existing file type', f.existingFileType);

  section('5 · Service Required');
  add('Service', f.serviceRequired);
  add('Inquiry / goal', f.situationDescription);
  add('Wants to', f.whatDoYouWant);

  const fBlock = serviceToFBlock(f.serviceRequired);
  if (fBlock) {
    const fAnswers = Object.entries(f).filter(([k, v]) => k.startsWith(fBlock.toLowerCase() + '_') && String(v || '').trim())
      .map(([k, v]) => `<b>${esc(k.replace(/^f\d+_/, ''))}:</b> ${esc(v)}`);
    if (fAnswers.length) { section(`6 · Service-Specific (${fBlock})`); lines.push(...fAnswers); }
  }

  section('7 · Urgency Screening');
  add('Urgent deadline', f.urgentDeadline === 'Yes' ? `${f.deadlineDate} (${f.deadlineReason})` : f.urgentDeadline);
  add('Removal/enforcement order', f.removalOrder);
  add('CBSA/IRCC letter', f.enforcementLetter);
  add('Enforcement details', f.enforcementDetails);
  add('Restoration period', f.restorationPeriod);
  add('Restoration deadline', f.restorationDeadline);
  add('Recent refusal', f.recentRefusal === 'Yes' ? `${f.refusalType} (${f.refusalDate})` : f.recentRefusal);

  section('8 · Source & Consent');
  add('How heard', f.howHeard);
  add('Referred by', f.referredBy);
  lines.push('<b>Consents:</b> contact ✓ · accuracy ✓ · disclaimer ✓ · storage ✓ (all required to submit)');

  if (uploaded.length || rejectedUploads.length) {
    section('Attachments');
    if (uploaded.length) lines.push(`<b>Uploaded to OneDrive/Intake:</b> ${uploaded.map(esc).join(', ')}`);
    if (rejectedUploads.length) lines.push(`⚠ <b>Upload rejected</b> (type/size not allowed): ${rejectedUploads.map(esc).join(', ')} — ask the client to email the document.`);
  }
  lines.push('<br>Full raw submission: intake-submission.json in the client OneDrive folder (link on this item).');
  return lines.join('<br>');
}

// ─── HTML ─────────────────────────────────────────────────────────────────────

function buildErrorsHtml(errors) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Please complete the form</title>
  <style>body{font-family:-apple-system,sans-serif;background:${BRAND.lightBg};padding:48px;color:${BRAND.textOnLight}}
  .box{background:#fff;padding:40px;border-radius:12px;max-width:560px;margin:0 auto;box-shadow:0 4px 12px rgba(0,0,0,0.08)}</style></head>
  <body><div class="box"><h2 style="color:${BRAND.primary}">A few things are missing</h2>
  <ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
  <p><a href="javascript:history.back()">← Go back to the form</a> — your answers are still there.</p></div></body></html>`;
}

function buildThanksHtml(f, isExistingClient) {
  const first = esc(String(f.fullName || 'there').split(' ')[0]);
  const msg = isExistingClient
    ? `Since you already have an active file with us, your request is being routed directly to your case team — they'll be in touch shortly.`
    : `We've received your information and our team will review it and reach out within 24 hours by email.`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Thank You</title>
  <style>body{font-family:-apple-system,sans-serif;background:${BRAND.lightBg};padding:48px;text-align:center;color:${BRAND.textOnLight}}
  .box{background:#fff;padding:48px;border-radius:12px;max-width:520px;margin:0 auto;box-shadow:0 4px 12px rgba(0,0,0,0.08)}</style></head>
  <body><div class="box"><h1 style="color:${BRAND.primary}">Thank you, ${first}.</h1><p>${msg}</p>
  <p style="color:${BRAND.mutedOnLight};font-size:13px;margin-top:28px">This form is for preliminary information collection only. Completing it does not confirm eligibility, create a client relationship, or guarantee any immigration outcome.</p>
  </div></body></html>`;
}

/**
 * The optional, UNTICKED marketing box (group 3 item 2): separate from and after the required consents, never required,
 * the approved wording (marketingConsent.MARKETING_WORDING_V1). '' while MARKETING_OPTIN is off.
 */
function marketingOptInHtml() {
  const M = require('./marketingConsent');
  if (!M.formOn()) return '';
  return `
      <div class="checks marketing-optin" style="margin-top:14px">
        <label class="check"><input type="checkbox" name="marketingOptIn" value="on"> <span>${esc(M.MARKETING_WORDING_V1)} <span class="opt">(optional)</span></span></label>
      </div>`;
}

function buildIntakeFormHtml() {
  const opt = (v, label) => `<option value="${esc(v)}">${esc(label || v)}</option>`;
  const yesNo = (name, extra = []) => ['Yes', 'No', ...extra].map((v) =>
    `<label class="radio"><input type="radio" name="${name}" value="${v}" required> ${v}</label>`).join('');

  const serviceOptions = Object.entries(SERVICE_GROUPS).map(([group, items]) =>
    `<optgroup label="${esc(group)}">${items.map((s) => opt(s)).join('')}</optgroup>`).join('');

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Client Intake — TDOT Immigration</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap');
  :root{
    --navy:${BRAND.darkPanel};--primary:${BRAND.primary};--primary-h:${BRAND.primaryHover};
    --bg:${BRAND.lightBg};--card:${BRAND.lightCard};--border:${BRAND.border};
    --text:${BRAND.textOnLight};--muted:${BRAND.mutedOnLight};--ink:${BRAND.textOnDark};
    --accent-soft:#f6f9fc;
  }
  *{box-sizing:border-box}
  html{scroll-behavior:smooth}
  body{background:var(--bg);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;color:var(--text);line-height:1.5;-webkit-font-smoothing:antialiased}
  .wrap{max-width:1240px;margin:0 auto;padding:0 24px 90px}

  /* Hero */
  .hero{background:linear-gradient(120deg,var(--navy) 0%,#16304f 100%);color:var(--ink);border-radius:0 0 18px 18px;padding:30px 38px;display:flex;align-items:center;gap:26px;flex-wrap:wrap;box-shadow:0 10px 30px rgba(16,32,52,.18)}
  .hero-logo{flex:none}
  .hero-text h1{margin:0;font-size:25px;font-weight:800;letter-spacing:-.4px}
  .hero-text p{margin:5px 0 0;opacity:.82;font-size:14.5px;max-width:560px}
  .disclaimer{background:var(--card);border:1px solid var(--border);border-top:none;margin:0 14px;padding:15px 24px;font-size:12.8px;line-height:1.6;color:var(--muted);border-radius:0 0 12px 12px}

  /* Layout: section rail + form */
  .layout{display:grid;grid-template-columns:212px minmax(0,1fr);gap:30px;align-items:start;margin-top:26px}
  .railnav{position:sticky;top:22px;display:flex;flex-direction:column;gap:2px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:12px;box-shadow:0 2px 8px rgba(0,0,0,.05)}
  .railnav a{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:9px;font-size:13px;font-weight:600;color:var(--muted);text-decoration:none;transition:background .15s,color .15s}
  .railnav a:hover{background:var(--accent-soft);color:var(--navy)}
  .railnav a.active{background:var(--navy);color:#fff}
  .railnav a .dot{flex:none;width:21px;height:21px;border-radius:6px;display:grid;place-items:center;font-size:11px;font-weight:700;background:rgba(0,0,0,.06);color:var(--muted)}
  .railnav a.active .dot{background:rgba(255,255,255,.22);color:#fff}

  /* Section cards */
  .card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:24px 26px;margin-bottom:20px;box-shadow:0 2px 10px rgba(16,32,52,.05);scroll-margin-top:18px}
  .card-head{display:flex;gap:14px;align-items:center;margin-bottom:18px;padding-bottom:15px;border-bottom:1px solid #eef1f5}
  .num{flex:none;width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,var(--navy),#16304f);color:#fff;font-weight:800;display:grid;place-items:center;font-size:15px}
  .card-head h2{margin:0;font-size:17px;font-weight:700;color:var(--navy);letter-spacing:-.2px}
  .card-head .hint{margin:3px 0 0;font-size:12.8px;color:var(--muted);font-weight:400}

  /* Field grid */
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(248px,1fr));gap:16px 22px}
  .field{display:flex;flex-direction:column;min-width:0}
  .field.wide{grid-column:1 / -1}
  .field > label,.cond > label{display:block;font-weight:600;margin:0 0 6px;font-size:13px;color:#33425a}
  label .opt{font-weight:400;color:var(--muted)}
  input[type=text],input[type=email],input[type=tel],input[type=date],input[type=number],select,textarea{width:100%;padding:11px 12px;border:1px solid var(--border);border-radius:9px;font-size:16px;background:#fff;font-family:inherit;color:var(--text);transition:border-color .15s,box-shadow .15s}
  input:focus,select:focus,textarea:focus{outline:none;border-color:var(--primary);box-shadow:0 0 0 3px rgba(230,81,0,.13)}
  textarea{resize:vertical;min-height:54px}
  select{appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.5'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;padding-right:34px}
  @media (forced-colors: active){ select{appearance:auto;-webkit-appearance:auto;background-image:none;padding-right:12px} }

  /* Radio pills */
  .radio-row{display:flex;flex-wrap:wrap;gap:8px}
  .radio{display:inline-flex;align-items:center;gap:7px;font-weight:500;font-size:14px;padding:9px 14px;border:1px solid var(--border);border-radius:9px;cursor:pointer;background:#fff;transition:border-color .15s,background .15s}
  .radio:hover{border-color:#c7d2e0;background:#fafcff}
  .radio input{margin:0;accent-color:var(--primary)}

  /* Conditional reveal */
  .cond{display:none}
  .cond.show{display:block;grid-column:1 / -1;background:var(--accent-soft);border-left:3px solid var(--primary);border-radius:0 10px 10px 0;padding:15px 18px;margin-top:2px}
  .cond .subgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px 20px}
  /* A conditional nested inside another conditional must not repeat the accent card */
  .cond .cond.show{background:none;border-left:0;border-radius:0;padding:10px 0 0 0;margin-top:8px}

  /* Consent checkboxes */
  .checks{display:grid;gap:10px}
  .check{display:flex;gap:11px;align-items:flex-start;font-weight:500;font-size:13.5px;line-height:1.5;margin:0;padding:13px 15px;border:1px solid var(--border);border-radius:10px;background:#fcfdff;cursor:pointer}
  .check:hover{border-color:#c7d2e0}
  .check input{margin-top:2px;flex:none;width:17px;height:17px;accent-color:var(--primary)}

  /* File inputs */
  input[type=file]{width:100%;font-size:13px;padding:9px 11px;border:1px dashed var(--border);border-radius:9px;background:#fcfdff;cursor:pointer}

  /* Submit */
  .submitwrap{margin-top:8px;position:sticky;bottom:0;background:linear-gradient(0deg,var(--bg) 72%,transparent);padding:16px 0 4px}
  button[type=submit]{background:var(--primary);color:#fff;padding:15px 28px;border:none;border-radius:11px;font-size:16px;font-weight:700;cursor:pointer;width:100%;box-shadow:0 6px 18px rgba(230,81,0,.28);transition:background .15s}
  button[type=submit]:hover{background:var(--primary-h)}
  button[type=submit]:disabled{background:var(--primary-h);opacity:.75;cursor:not-allowed}
  .submitnote{text-align:center;font-size:12px;color:var(--muted);margin:9px 0 0}
  .spin{display:inline-block;width:15px;height:15px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;vertical-align:-2px;margin-right:8px;animation:spin .8s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
  .filehint{font-size:12.5px;color:var(--muted)}

  @media(max-width:920px){
    .layout{grid-template-columns:1fr;gap:0}
    .railnav{display:none}
    .wrap{padding:0 14px 80px}
    .hero{padding:24px 22px}
    .disclaimer{margin:0}
  }
  @media(max-width:520px){
    .hero-text h1{font-size:21px}
  }
</style></head><body><div class="wrap">
  <header class="hero">
    <div class="hero-logo">${TDOT_LOGO_LIGHT_HTML}</div>
    <div class="hero-text">
      <h1>Tell Us About Your Case</h1>
      <p>Complete this short intake so we can guide you to the right next step.</p>
    </div>
  </header>
  <div class="disclaimer">Thank you for contacting <b>TDOT Immigration Services Inc.</b> To help our team understand your inquiry and guide you to the right next step, please complete this intake form with accurate information. This form is for preliminary information collection only — completing it does not confirm eligibility, create a client relationship, or guarantee any immigration outcome. Our team may recommend a paid consultation or request additional documents before providing case-specific advice.</div>

  <div class="layout">
    <nav class="railnav" aria-label="Form sections">
      <a href="#sec-1"><span class="dot">1</span> Basic info</a>
      <a href="#sec-2"><span class="dot">2</span> Family</a>
      <a href="#sec-3"><span class="dot">3</span> Status</a>
      <a href="#sec-4"><span class="dot">4</span> TDOT history</a>
      <a href="#sec-5"><span class="dot">5</span> Service</a>
      <a href="#fblocks"><span class="dot">6</span> Specifics</a>
      <a href="#sec-7"><span class="dot">7</span> Urgency</a>
      <a href="#sec-8"><span class="dot">8</span> Consent</a>
    </nav>

  <form class="formcol" method="POST" action="/lead/new" enctype="multipart/form-data">

    <section class="card" id="sec-1">
      <div class="card-head"><span class="num">1</span><div><h2>Basic Information</h2></div></div>
      <div class="grid">
        <div class="field"><label>Full legal name (as per passport) *</label><input type="text" name="fullName" required></div>
        <div class="field"><label>Email address *</label><input type="email" name="email" required></div>
        <div class="field"><label>Contact number with country code *</label><input type="tel" name="phone" required placeholder="+1 416 XXX XXXX"></div>
        <div class="field"><label>Preferred way to contact you (optional)</label><select name="preferredContact"><option value="">Choose...</option>${PREFERRED_CONTACT.map((o) => `<option value="${o}">${o}</option>`).join('')}</select></div>
        <div class="field"><label>Are you currently inside Canada? *</label><div class="radio-row">${yesNo('insideCanada')}</div></div>
        <div class="field wide"><label>Current complete residential address *</label><textarea name="residentialAddress" rows="2" required placeholder="Street address, city, province or state, postal code, country"></textarea></div>
        <div class="cond" id="c-outside"><label>Which country are you currently in? *</label><input type="text" name="currentCountry"></div>
      </div>
    </section>

    <section class="card" id="sec-2">
      <div class="card-head"><span class="num">2</span><div><h2>Family Members</h2><p class="hint">If family members may be part of your application, this helps us prepare their document checklists too.</p></div></div>
      <div class="grid">
        <div class="field"><label>Do you have a spouse or common-law partner? *</label><div class="radio-row">${yesNo('hasSpouse')}</div></div>
        <div class="cond" id="c-spouseAcc"><label>Would they accompany you / be included in the application? *</label><div class="radio-row">${yesNo('spouseAccompanying', ['Not sure'])}</div></div>
        <div class="field"><label>How many dependent children do you have? *</label><input type="number" name="childrenCount" id="childrenCount" min="0" max="12" value="0" required></div>
        <div class="cond" id="c-childAcc"><label>Would the children accompany you / be included? *</label><select name="childrenAccompanying"><option value="">Choose...</option>${['All', 'Some', 'None', 'Not sure'].map((v) => opt(v)).join('')}</select></div>
      </div>
    </section>

    <section class="card" id="sec-3">
      <div class="card-head"><span class="num">3</span><div><h2>Current Immigration Status</h2></div></div>
      <div class="grid">
        <div class="field"><label>Your current status in the country where you are presently located *</label><select name="currentStatus" id="currentStatus" required><option value="">Choose...</option>${CURRENT_STATUS.map((v) => opt(v)).join('')}</select></div>
        <div class="cond" id="c-expiry"><label>When does your current status expire? * <span class="opt">(exact date, not an estimate)</span></label><input type="date" name="statusExpiry"></div>
        <div class="field"><label>Have you applied for an extension or change of status recently? <span class="opt">(optional)</span></label><div class="radio-row"><label class="radio"><input type="radio" name="recentExtension" value="Yes"> Yes</label><label class="radio"><input type="radio" name="recentExtension" value="No"> No</label></div></div>
        <div class="cond" id="c-extension"><label>Application type and submission date <span class="opt">(e.g. visitor record submitted on May 1, 2026)</span></label><textarea name="recentExtensionDetails" rows="2"></textarea></div>
      </div>
    </section>

    <section class="card" id="sec-4">
      <div class="card-head"><span class="num">4</span><div><h2>Your Relationship With TDOT</h2></div></div>
      <div class="grid">
        <div class="field"><label>Have you contacted or worked with TDOT Immigration before? *</label><select name="relationshipWithTdot" required><option value="">Choose...</option>${opt('New inquiry')}${opt('Existing client with active application')}${opt('Previous client with completed or inactive application')}</select></div>
        <div class="cond" id="c-existing"><label>Which service or file type, if known? <span class="opt">(e.g. PGWP, Spousal Sponsorship, PR Card, Express Entry)</span></label><input type="text" name="existingFileType"></div>
      </div>
    </section>

    <section class="card" id="sec-5">
      <div class="card-head"><span class="num">5</span><div><h2>Service Required</h2></div></div>
      <div class="grid">
        <div class="field"><label>What service or support are you looking for? *</label><select name="serviceRequired" id="serviceRequired" required><option value="">Choose...</option>${serviceOptions}</select></div>
        <div class="field"><label>What would you like to do? *</label><select name="whatDoYouWant" required><option value="">Choose...</option>${opt('Book consultation')}${opt('Start new application')}${opt('Request quote')}${opt('Existing file update')}</select></div>
        <div class="field wide"><label>Please briefly explain your inquiry or goal *</label><textarea name="situationDescription" rows="4" required placeholder="Example: I received an ITA, I need to extend my work permit, I need help after a refusal..."></textarea></div>
      </div>
    </section>

    <section class="card" id="fblocks" style="display:none">
      <div class="card-head"><span class="num">6</span><div><h2>A Few Service-Specific Questions</h2><p class="hint">Shown based on the service you selected above.</p></div></div>
      <div class="fb" id="F1"><div class="grid">
        <div class="field"><label>Do you have a valid Express Entry profile?</label><div class="radio-row">${yesNo('f1_hasProfile')}</div></div>
        <div class="field"><label>What is your CRS score?</label><input type="number" name="f1_crsScore" min="0" max="1200"></div>
        <div class="field"><label>Have you received an ITA?</label><div class="radio-row">${yesNo('f1_hasIta')}</div></div>
        <div class="cond" id="c-ita"><div class="subgrid"><div class="field"><label>ITA deadline</label><input type="date" name="f1_itaDeadline"></div><div class="field"><label>Which program or draw invited you, if known?</label><input type="text" name="f1_program"></div></div></div>
      </div></div>
      <div class="fb" id="F2"><div class="grid">
        <div class="field"><label>Have you received a NOI, nomination, or invitation?</label><div class="radio-row">${yesNo('f2_hasNomination')}</div></div>
        <div class="field"><label>Deadline, if any</label><input type="date" name="f2_deadline"></div>
        <div class="field"><label>Which province?</label><input type="text" name="f2_province"></div>
        <div class="field"><label>Are you applying with employer support?</label><div class="radio-row">${yesNo('f2_employerSupport')}</div></div>
      </div></div>
      <div class="fb" id="F3"><div class="grid">
        <div class="field"><label>What type of work permit do you currently hold?</label><input type="text" name="f3_permitType"></div>
        <div class="field"><label>What is the expiry date?</label><input type="date" name="f3_expiry"></div>
        <div class="field"><label>Have you submitted a PR application or received an AOR?</label><div class="radio-row">${yesNo('f3_prSubmitted')}</div></div>
        <div class="field"><label>Do you have employer documents?</label><div class="radio-row">${yesNo('f3_employerDocs')}</div></div>
      </div></div>
      <div class="fb" id="F4"><div class="grid">
        <div class="field"><label>Which intake are you targeting?</label><input type="text" name="f4_intake" placeholder="e.g. Fall 2026"></div>
        <div class="field"><label>Have you received admission?</label><div class="radio-row">${yesNo('f4_admission')}</div></div>
        <div class="field"><label>Do you need application filing or document review?</label><select name="f4_need"><option value="">Choose...</option>${opt('Application filing')}${opt('Document review')}${opt('Both')}</select></div>
        <div class="field"><label>School deadline, if any</label><input type="date" name="f4_deadline"></div>
      </div></div>
      <div class="fb" id="F5"><div class="grid">
        <div class="field"><label>Are you inside or outside Canada?</label><select name="f5_location"><option value="">Choose...</option>${opt('Inside Canada')}${opt('Outside Canada')}</select></div>
        <div class="field"><label>Have you had a refusal before? <span class="opt">(any refusal, even years ago)</span></label><div class="radio-row">${yesNo('f5_priorRefusal')}</div></div>
        <div class="field wide"><label>What is the purpose of travel or stay extension?</label><textarea name="f5_purpose" rows="2"></textarea></div>
      </div></div>
      <div class="fb" id="F6"><div class="grid">
        <div class="field"><label>Who is sponsoring whom?</label><input type="text" name="f6_whoSponsors" placeholder="e.g. I am sponsoring my spouse"></div>
        <div class="field"><label>Is the sponsor a citizen or permanent resident?</label><select name="f6_sponsorStatus"><option value="">Choose...</option>${opt('Citizen')}${opt('Permanent resident')}${opt('Not sure')}</select></div>
        <div class="field"><label>Is the applicant inside or outside Canada?</label><select name="f6_applicantLocation"><option value="">Choose...</option>${opt('Inside Canada')}${opt('Outside Canada')}</select></div>
        <div class="field"><label>Any previous refusal or marriage-history concern?</label><input type="text" name="f6_concerns"></div>
      </div></div>
      <div class="fb" id="F7"><div class="grid">
        <div class="field wide"><label>Do you need PR card renewal, PRTD, citizenship, or residency obligation review?</label><select name="f7_serviceNeeded"><option value="">Choose...</option>${opt('PR card renewal')}${opt('PR travel document (PRTD)')}${opt('Citizenship')}${opt('Residency obligation review')}</select></div>
        <div class="field"><label>When did you become a permanent resident?</label><input type="date" name="f7_prDate"></div>
        <div class="field"><label>Are you inside Canada?</label><select name="f7_insideCanada"><option value="">Choose...</option>${opt('Inside Canada')}${opt('Outside Canada')}</select></div>
      </div></div>
      <div class="fb" id="F8"><div class="grid">
        <div class="field"><label>Are you the employer or the employee?</label><select name="f8_role"><option value="">Choose...</option>${opt('Employer')}${opt('Employee')}</select></div>
        <div class="field"><label>What is the job title?</label><input type="text" name="f8_jobTitle"></div>
        <div class="field wide"><label>Is this LMIA, employer portal, OINP employer, or compliance support?</label><select name="f8_supportType"><option value="">Choose...</option>${opt('LMIA')}${opt('Employer portal')}${opt('OINP employer')}${opt('Compliance support')}</select></div>
      </div></div>
      <div class="fb" id="F9"><div class="grid">
        <div class="field"><label>What application was refused?</label><select name="f9_refusalType"><option value="">Choose...</option>${REFUSAL_TYPES.map((v) => opt(v)).join('')}</select></div>
        <div class="field"><label>Date of the refusal <span class="opt">(even if it was a long time ago)</span></label><input type="date" name="f9_refusalDate"></div>
        <div class="field"><label>Any upcoming deadline to reapply or respond?</label><input type="date" name="f9_deadline"></div>
        <div class="field wide"><label>Upload the refusal letter if available <span class="opt">(PDF, JPG, PNG)</span></label><input type="file" name="f9LetterFile" accept=".pdf,.jpg,.jpeg,.png"></div>
      </div></div>
      <div class="fb" id="F10"><div class="grid">
        <div class="field"><label>What document or update do you need?</label><input type="text" name="f10_need"></div>
        <div class="field"><label>Is there a deadline?</label><input type="date" name="f10_deadline"></div>
        <div class="field wide"><label>Upload the relevant letter or screenshot <span class="opt">(PDF, JPG, PNG)</span></label><input type="file" name="f10LetterFile" accept=".pdf,.jpg,.jpeg,.png"></div>
      </div></div>
    </section>

    <section class="card" id="sec-7">
      <div class="card-head"><span class="num">7</span><div><h2>Urgency Screening</h2></div></div>
      <div class="grid">
        <div class="field"><label>Do you have any urgent deadline connected to your inquiry? *</label><div class="radio-row">${yesNo('urgentDeadline')}</div></div>
        <div class="cond" id="c-deadline"><div class="subgrid"><div class="field"><label>Deadline date *</label><input type="date" name="deadlineDate"></div><div class="field"><label>Reason for the deadline *</label><select name="deadlineReason"><option value="">Choose...</option>${DEADLINE_REASONS.map((v) => opt(v)).join('')}</select></div></div></div>
        <div class="field wide"><label>Are you currently subject to a removal, departure, exclusion, or deportation order, or any enforcement action? *</label><div class="radio-row">${yesNo('removalOrder', ['Not sure'])}</div></div>
        <div class="field wide"><label>Have you received any letter, notice, call, or communication from CBSA, IRCC, or law enforcement asking you to attend, leave, or respond? *</label><div class="radio-row">${yesNo('enforcementLetter', ['Not sure'])}</div></div>
        <div class="cond" id="c-letter"><label>Please upload the letter <span class="opt">(PDF, JPG, PNG)</span> and/or provide details</label><input type="file" name="enforcementLetterFile" accept=".pdf,.jpg,.jpeg,.png"><textarea name="enforcementDetails" rows="3" placeholder="Details — what the letter says, who it is from, any dates" style="margin-top:8px"></textarea></div>
        <div class="cond" id="c-restoration"><label>Are you currently within a restoration period? *</label><div class="radio-row">${yesNo('restorationPeriod')}</div><div class="cond" id="c-restorationDate"><label>Restoration deadline <span class="opt">(exact date if known)</span></label><input type="date" name="restorationDeadline"></div></div>
        <div class="field"><label>Do you have any recent refusal? *</label><div class="radio-row">${yesNo('recentRefusal')}</div></div>
        <div class="cond" id="c-refusal"><div class="subgrid"><div class="field"><label>What was refused? *</label><select name="refusalType"><option value="">Choose...</option>${REFUSAL_TYPES.map((v) => opt(v)).join('')}</select></div><div class="field"><label>Date of most recent refusal *</label><input type="date" name="refusalDate"></div><div class="field"><label>Upload refusal letter if available <span class="opt">(PDF, JPG, PNG)</span></label><input type="file" name="refusalLetterFile" accept=".pdf,.jpg,.jpeg,.png"></div></div></div>
      </div>
    </section>

    <section class="card" id="sec-8">
      <div class="card-head"><span class="num">8</span><div><h2>How You Found Us &amp; Consent</h2></div></div>
      <div class="grid">
        <div class="field"><label>How did you hear about TDOT Immigration? *</label><select name="howHeard" required><option value="">Choose...</option>${HOW_HEARD.map((v) => opt(v)).join('')}</select></div>
        <div class="cond" id="c-referral"><label>Who referred you?</label><input type="text" name="referredBy"></div>
      </div>
      <div class="checks">
        <label class="check"><input type="checkbox" name="consentContact" required> <span>I consent to TDOT Immigration contacting me by phone, WhatsApp, email, or message regarding my inquiry. *</span></label>
        <label class="check"><input type="checkbox" name="consentAccuracy" required> <span>I confirm that the information provided in this form is true and accurate to the best of my knowledge. *</span></label>
        <label class="check"><input type="checkbox" name="consentDisclaimer" required> <span>I understand that submitting this form does not guarantee eligibility, approval, or representation by TDOT Immigration, and that case-specific advice may require a paid consultation. *</span></label>
        <label class="check"><input type="checkbox" name="consentStorage" required> <span>I consent to TDOT Immigration storing this information for intake, follow-up, and service assessment purposes. *</span></label>
      </div>${marketingOptInHtml()}
    </section>

    <div class="submitwrap">
      <button type="submit" id="submitBtn">Submit my information</button>
      <p class="submitnote">Your details are kept confidential and used only to assess and follow up on your inquiry.</p>
    </div>
  </form>
  </div>
</div>
<script>
(function(){
  function radios(name){ return Array.prototype.slice.call(document.querySelectorAll('input[name="'+name+'"]')); }
  function radioVal(name){ var r = radios(name).filter(function(x){return x.checked;}); return r.length ? r[0].value : ''; }
  function show(id, on){ var el = document.getElementById(id); if (el) el.classList[on ? 'add' : 'remove']('show'); }
  function onRadio(name, fn){ radios(name).forEach(function(r){ r.addEventListener('change', fn); }); }

  // A5 → A6 (+ E7 restoration: per the brief, asked of EVERYONE inside Canada
  // and required there). Maintained status is now a Current-Status option,
  // not a separate question.
  function updCanada(){ var v = radioVal('insideCanada'); show('c-outside', v === 'No');
    show('c-restoration', v === 'Yes');
    document.getElementsByName('currentCountry')[0].required = (v === 'No');
    radios('restorationPeriod').forEach(function(r){ r.required = (v === 'Yes'); }); }
  onRadio('insideCanada', updCanada);

  // B1 → B2
  var rel = document.getElementsByName('relationshipWithTdot')[0];
  rel.addEventListener('change', function(){ show('c-existing', rel.value && rel.value !== 'New inquiry'); });

  // C1 → F-block
  var SERVICE_TO_F = ${JSON.stringify(Object.fromEntries(ALL_SERVICES.map((s) => [s, serviceToFBlock(s)])))};
  var svc = document.getElementById('serviceRequired');
  svc.addEventListener('change', function(){
    var f = SERVICE_TO_F[svc.value] || null;
    document.getElementById('fblocks').style.display = f ? 'block' : 'none';
    Array.prototype.slice.call(document.querySelectorAll('.fb')).forEach(function(b){ b.style.display = (b.id === f) ? 'block' : 'none'; });
  });
  Array.prototype.slice.call(document.querySelectorAll('.fb')).forEach(function(b){ b.style.display = 'none'; });

  // D1 → D2 (expiry required only for a valid temporary permit)
  var STATUS_WITH_EXPIRY = ${JSON.stringify(STATUS_WITH_EXPIRY)};
  var st = document.getElementById('currentStatus');
  st.addEventListener('change', function(){
    var needs = STATUS_WITH_EXPIRY.indexOf(st.value) >= 0;
    show('c-expiry', needs);
    document.getElementsByName('statusExpiry')[0].required = needs;
  });

  // D4 → details
  onRadio('recentExtension', function(){ show('c-extension', radioVal('recentExtension') === 'Yes'); });

  // E1 → E2/E3
  onRadio('urgentDeadline', function(){ var on = radioVal('urgentDeadline') === 'Yes'; show('c-deadline', on);
    document.getElementsByName('deadlineDate')[0].required = on;
    document.getElementsByName('deadlineReason')[0].required = on; });

  // E4/E5 → upload block
  function updLetter(){ show('c-letter', radioVal('removalOrder') === 'Yes' || radioVal('enforcementLetter') === 'Yes'); }
  onRadio('removalOrder', updLetter); onRadio('enforcementLetter', updLetter);

  // E7 → E8
  onRadio('restorationPeriod', function(){ show('c-restorationDate', radioVal('restorationPeriod') === 'Yes'); });

  // E9 → E10-E12
  onRadio('recentRefusal', function(){ var on = radioVal('recentRefusal') === 'Yes'; show('c-refusal', on);
    document.getElementsByName('refusalType')[0].required = on;
    document.getElementsByName('refusalDate')[0].required = on; });

  // F1 ITA → deadline
  onRadio('f1_hasIta', function(){ show('c-ita', radioVal('f1_hasIta') === 'Yes'); });

  // Family: spouse → accompanying question; children count > 0 → accompanying question
  onRadio('hasSpouse', function(){ var on = radioVal('hasSpouse') === 'Yes'; show('c-spouseAcc', on);
    radios('spouseAccompanying').forEach(function(r){ r.required = on; }); });
  var cc = document.getElementById('childrenCount');
  cc.addEventListener('input', function(){ var on = parseInt(cc.value, 10) > 0; show('c-childAcc', on);
    document.getElementsByName('childrenAccompanying')[0].required = on; });

  // G1 → referral name
  var hh = document.getElementsByName('howHeard')[0];
  hh.addEventListener('change', function(){ show('c-referral', hh.value === 'Referral'); });

  // Submit feedback: the browser fires the form's submit event only AFTER
  // native validation passes, so disabling here can never trap an invalid
  // form. pageshow re-enables it when the user comes back (e.g. via the
  // "go back" link on the server-side error page, restored from bfcache).
  var form = document.querySelector('form');
  var btn = document.getElementById('submitBtn');
  form.addEventListener('submit', function(){
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span>Submitting — please wait…';
  });
  window.addEventListener('pageshow', function(){
    if (btn.disabled) { btn.disabled = false; btn.innerHTML = 'Submit my information'; }
  });

  // Hidden/optional radios must never block submit ("invalid form control is
  // not focusable"): F-block radios are optional, and restorationPeriod is
  // re-required by updCanada only once "inside Canada = Yes" reveals it.
  ['f1_hasProfile','f1_hasIta','f2_hasNomination','f2_employerSupport','f3_prSubmitted','f3_employerDocs','f4_admission','f5_priorRefusal','restorationPeriod','spouseAccompanying']
    .forEach(function(n){ radios(n).forEach(function(r){ r.required = false; }); });
})();
</script>
<script>
(function(){
  var links = Array.prototype.slice.call(document.querySelectorAll('.railnav a'));
  if (!links.length || !('IntersectionObserver' in window)) return;
  var map = {};
  links.forEach(function(a){ map[a.getAttribute('href').slice(1)] = a; });
  var obs = new IntersectionObserver(function(entries){
    entries.forEach(function(e){
      if (e.isIntersecting) {
        links.forEach(function(a){ a.classList.remove('active'); });
        var a = map[e.target.id]; if (a) a.classList.add('active');
      }
    });
  }, { rootMargin: '-45% 0px -50% 0px' });
  Array.prototype.slice.call(document.querySelectorAll('.card[id]')).forEach(function(c){ obs.observe(c); });
})();
</script>
</body></html>`;
}

module.exports = {
  buildIntakeFormHtml, processIntakeSubmission, marketingOptInHtml,
  // exported for tests
  serviceToInterest, serviceToFBlock, validateIntake, buildDigest, emailShaped,
  SERVICE_GROUPS, ALL_SERVICES, PREFERRED_CONTACT,
  RELATIONSHIPS,   // the Relationship with TDOT labels, exactly as on the board (the direct consultation writes them — step 2)
};
