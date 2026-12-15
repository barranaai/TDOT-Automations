'use strict';
/**
 * The OFF-identity capture for "the first payment request goes out WITH the retainer agreement"
 * (PAYMENT_REQUEST_AT_SEND). It drives every send path, note, page and list this change touches —
 * with Monday, mail, Documenso and OneDrive replaced by an in-memory world — and returns what came
 * out: every email (to, subject, html), every Monday note and write, every Documenso payload, every
 * log line, the portal and staff pages, the Needs attention lines and the staff messages.
 *
 * It uses ONLY functions that exist on the base commit (4168eb6), so the SAME capture runs on the
 * base tree (to make test/fixtures/payAtSendOffGolden.json) and on this tree with the switch unset
 * (test/payAtSendOffIdentity.test.js): the two must be equal, byte for byte.
 *
 * capture(root, { only }) → { scenario: result }. `root` = the repo root whose src/ is driven.
 * Dates of today and ISO times are replaced by <TODAY> / <ISO> so the golden does not age.
 */

const path = require('path');
const crypto = require('crypto');

const MILESTONES = JSON.stringify([
  { label: 'M1 admin', amountCents: 100000, trigger: 'Retainer Confirmed', locked: true },
  { label: 'M2 filing', amountCents: 100000, trigger: 'Internal Review' },
]);
const BASE_LEAD = () => ({
  id: '777001', fullName: 'Asha Client', email: 'asha@example.com', outcome: 'Retain', retainerFee: '2000',
  retainerHstRate: '13', retainerMilestones: MILESTONES, milestonePayments: '{}', confirmedCaseType: 'Study permit',
  leadToken: 'tok777', residentialAddress: '1 Main St, Toronto', bookingStatus: 'Booked', bookedSlot: '2026-12-01 10:00',
});

function todayStrings() {
  const utc = new Date().toISOString().slice(0, 10);
  let tor = utc;
  try { tor = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date()); } catch (_) { /* utc */ }
  return [...new Set([utc, tor])];
}
function normalize(v) {
  const days = todayStrings();
  const walk = (x) => {
    if (typeof x === 'string') {
      let s = x.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g, '<ISO>');
      for (const d of days) s = s.split(d).join('<TODAY>');
      return s;
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') { const o = {}; for (const k of Object.keys(x)) o[k] = walk(x[k]); return o; }
    return x;
  };
  return walk(v);
}
const hash = (s) => ({ sha256: crypto.createHash('sha256').update(String(s)).digest('hex'), length: String(s).length });

function makeWorld(root) {
  const R = (p) => require(path.join(root, p));
  const mods = {
    leadService: R('src/services/leadService'),
    mondayApi: R('src/services/mondayApi'),
    mail: R('src/services/microsoftMailService'),
    documenso: R('src/services/documensoService'),
    tokens: R('src/services/leadTokenService'),
    handoff: R('src/services/handoffService'),
    payment: R('src/services/paymentService'),
    reconciler: R('src/services/retainerStatusReconciler'),
    folderRefs: R('src/utils/clientFolderRefs'),
    oneDrive: R('src/services/oneDriveService'),
    docSvc: R('src/services/retainerDocService'),
    planBuilder: R('src/services/retainerPlanBuilder'),
  };
  const restores = [];
  const stub = (obj, key, fn) => { const o = obj[key]; obj[key] = fn; restores.push(() => { obj[key] = o; }); };
  const W = { store: new Map(), out: [], mailFail: false, docOn: true, envStatus: 'PENDING', mods, R };
  const rec = (kind, data) => W.out.push({ kind, ...data });
  stub(mods.leadService, 'getLead', async (id) => { const l = W.store.get(String(id)); return l ? { ...l } : null; });
  stub(mods.leadService, 'updateLead', async (id, fields, opts) => {
    rec('updateLead', { id: String(id), fields, clearKeys: (opts && opts.clearKeys) || [] });
    const l = W.store.get(String(id)) || { id: String(id) };
    const next = { ...l };
    for (const [k, v] of Object.entries(fields || {})) if (v !== '' && v != null) next[k] = v;
    for (const k of (opts && opts.clearKeys) || []) next[k] = '';
    W.store.set(String(id), next);
  });
  stub(mods.mondayApi, 'query', async (q, v) => { rec('monday', { q: String(q).replace(/\s+/g, ' ').trim(), v }); return { create_update: { id: '1' } }; });
  stub(mods.mail, 'sendEmail', async (m) => {
    rec('email', { to: m.to, subject: m.subject, html: m.html, replyTo: m.replyTo, tag: m.tag });
    if (W.mailFail) throw new Error('mail down');
  });
  stub(mods.documenso, 'isEnabled', () => W.docOn);
  stub(mods.documenso, 'sendForSignature', async (p) => { const { pdfBuffer, ...rest } = p; rec('documenso', { ...rest, signers: rest.signers.map((s) => ({ email: s.email, name: s.name })) }); return { envelopeId: 'env-9', envelopeItemId: 'item-9' }; });
  stub(mods.documenso, 'getEnvelope', async () => ({ status: W.envStatus }));
  stub(mods.documenso, 'deleteEnvelope', async (id) => { rec('documensoDelete', { id }); });
  stub(mods.tokens, 'ensureToken', async () => 'tokNEW');
  stub(mods.handoff, 'onRetainerSigned', async ({ leadId }) => { rec('handoff', { leadId: String(leadId) }); });
  stub(mods.payment, 'maybeMarkRetained', async (id) => { rec('maybeMarkRetained', { id: String(id && id.id ? id.id : id) }); });
  stub(mods.reconciler, 'reconcileLead', async () => {});
  stub(mods.folderRefs, 'writeRef', async () => ({ clientName: '' }));
  stub(mods.docSvc, 'generate', async () => Buffer.from('%PDF-1.4 v2'));
  stub(mods.planBuilder, 'milestoneAnnexFromPlan', () => null);
  const realPlan = mods.planBuilder.buildRetainerPlan;
  W.twoSigners = false;
  stub(mods.planBuilder, 'buildRetainerPlan', (l, o) => {
    const p = realPlan(l, o);
    return W.twoSigners ? { ...p, ready: true, warnings: [], template: 'pa-inviter' } : p;
  });
  const cons = {};
  for (const k of ['log', 'warn', 'error']) {
    cons[k] = console[k];
    console[k] = (...a) => rec('console.' + k, { line: a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') });
  }
  restores.push(() => { for (const k of Object.keys(cons)) console[k] = cons[k]; });
  const env = { DEADLINE_REQUIRED: process.env.DEADLINE_REQUIRED, RETAINER_ENGINE: process.env.RETAINER_ENGINE, PAYMENT_RECEIPT_EMAILS: process.env.PAYMENT_RECEIPT_EMAILS };
  process.env.DEADLINE_REQUIRED = 'off';
  restores.push(() => { for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  W.restore = () => { while (restores.length) restores.pop()(); };
  W.put = (over = {}) => { const l = { ...BASE_LEAD(), ...over }; W.store.set(l.id, l); return l; };
  W.final = (id = '777001') => W.store.get(String(id));
  return W;
}

const PAYS = (o) => JSON.stringify(o);

/** Each scenario: (W) => result to record (besides W.out). Order and names are the golden's keys. */
const SCENARIOS = {
  async 'retain-send-documenso-one'(W) { W.put(); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-documenso-two'(W) {
    process.env.RETAINER_ENGINE = 'v2'; W.twoSigners = true;
    W.put({ inviterName: 'Ravi Sponsor', inviterEmail: 'ravi@example.com', inviterAddress: '2 Main', inviterPhone: '555' });
    return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  },
  async 'retain-send-documenso-paid-at-desk'(W) {
    W.put({ retainerPaid: '2026-12-01', milestonePayments: PAYS({ 0: { status: 'paid', paidAt: '2026-12-01', method: 'e-transfer' } }) });
    return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  },
  async 'retain-send-fallback-ok'(W) { W.docOn = false; W.put(); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-fallback-fail'(W) { W.docOn = false; W.mailFail = true; W.put(); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-not-retain'(W) { W.put({ outcome: 'Follow-Up' }); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-no-fee'(W) { W.put({ retainerFee: '' }); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-already-sent'(W) { W.put({ retainerSent: '2026-12-02' }); return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true }); },
  async 'retain-send-documenso-fails-then-email'(W) {
    W.put();
    W.mods.documenso.sendForSignature = async () => { throw new Error('documenso down'); };
    return W.R('src/services/retainerService2').maybeSendRetainerAgreement('777001', { notifyIfMissing: true });
  },

  async 'request-ok'(W) { W.put(); return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0); },
  async 'request-email-fails'(W) { W.mailFail = true; W.put(); return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0); },
  async 'request-no-email'(W) { W.put({ email: '' }); return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0); },
  async 'request-receipts-on'(W) { process.env.PAYMENT_RECEIPT_EMAILS = '1'; W.put(); return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0); },
  async 'request-already-requested'(W) {
    W.put({ milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02' } }) });
    return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0).catch((e) => ({ error: e.message, code: e.code || '' }));
  },
  async 'request-partial'(W) {
    W.put({ milestonePayments: PAYS({ 0: { status: 'partial', l: [{ a: 50000, d: '2026-12-01', r: '', b: 'X', v: false, t: '2026-12-01T10:00Z' }] } }) });
    return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0).catch((e) => ({ error: e.message, code: e.code || '' }));
  },
  async 'request-already-paid'(W) {
    W.put({ retainerPaid: '2026-12-01' });
    return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 0).catch((e) => ({ error: e.message, code: e.code || '' }));
  },
  async 'request-second-milestone'(W) { W.put(); return W.R('src/services/milestonePaymentService').sendMilestoneEtransferRequest('777001', 1); },

  async 'signed-pending'(W) { W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03' }); return W.R('src/services/retainerService2').onRetainerSigned('777001'); },
  async 'signed-requested'(W) {
    W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02' } }) });
    return W.R('src/services/retainerService2').onRetainerSigned('777001');
  },
  async 'signed-already-paid'(W) {
    W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03', retainerPaid: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', requestedAt: '2026-12-02' } }) });
    return W.R('src/services/retainerService2').onRetainerSigned('777001');
  },
  async 'signed-part-paid'(W) {
    W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03', milestonePayments: PAYS({ 0: { status: 'partial', l: [{ a: 50000, d: '2026-12-01', r: '', b: 'X', v: false, t: '2026-12-01T10:00Z' }] } }) });
    return W.R('src/services/retainerService2').onRetainerSigned('777001');
  },
  async 'fee-webhook-unsigned-requested'(W) {
    W.put({ retainerSent: '2026-12-02', retainerFee: '3000', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 90000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02' } }) });
    const rs = W.R('src/services/retainerService2');
    return Promise.all([rs.maybeSendRetainerAgreement('777001'), rs.maybeSendRetainerPaymentLink('777001', { warnIfSent: true })]);
  },
  async 'fee-webhook-unsent-race'(W) {
    W.put({ retainerFee: '3000' });
    const rs = W.R('src/services/retainerService2');
    return Promise.all([rs.maybeSendRetainerAgreement('777001'), rs.maybeSendRetainerPaymentLink('777001', { warnIfSent: true })]);
  },
  async 'fee-webhook-signed-requested'(W) {
    W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 90000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02' } }) });
    return W.R('src/services/retainerService2').maybeSendRetainerPaymentLink('777001', { warnIfSent: true });
  },
  async 'reissue-requested'(W) {
    W.put({ retainerSent: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old', clientItemId: 'it-old' }),
      milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 90000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02' } }) });
    return W.R('src/services/retainerService2').voidAndReissueRetainer('777001');
  },
  async 'reissue-paid'(W) {
    W.put({ retainerSent: '2026-12-02', retainerPaid: '2026-12-02', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'env-old' }),
      milestonePayments: PAYS({ 0: { status: 'paid', amountCents: 90000, reference: 'TDOT-77001-M1', paidAt: '2026-12-02' } }) });
    return W.R('src/services/retainerService2').voidAndReissueRetainer('777001');
  },

  async 'record-paid-no-case-unsigned'(W) {
    W.put({ retainerSent: '2026-12-02' });
    return W.R('src/services/paymentService').recordRetainerPaid('777001', { reference: 'R1', paidAt: '2026-12-04' });
  },

  async 'portal-fee-message-unsent'(W) {
    W.put({ outcome: '', retainerFee: '' });
    const cps = W.R('src/services/consultantPortalService');
    return cps.applyAction({ leadId: '777001', action: 'retainerFee', value: '2500', staffName: 'G' }).catch((e) => ({ error: e.message }));
  },
  async 'portal-fee-message-amend'(W) {
    W.put({ retainerSent: '2026-12-02' });
    const cps = W.R('src/services/consultantPortalService');
    return cps.applyAction({ leadId: '777001', action: 'retainerFee', value: '2500', amend: true, staffName: 'G' }).catch((e) => ({ error: e.message }));
  },
  async 'portal-request-action'(W) {
    W.put({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03' });
    const cps = W.R('src/services/consultantPortalService');
    return cps.applyAction({ leadId: '777001', action: 'sendMilestoneEtransferRequest', value: '0', staffName: 'G' }).catch((e) => ({ error: e.message }));
  },

  async 'direct-sign-texts'(W) {
    const cps = W.R('src/services/consultantPortalService');
    const L = (o) => ({ ...BASE_LEAD(), ...o });
    const req = PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', requestedAt: '2026-12-02' } });
    const leads = {
      pending: L({}), noEmail: L({ email: '' }), requested: L({ milestonePayments: req }),
      partial: L({ milestonePayments: PAYS({ 0: { status: 'partial', l: [{ a: 1, d: '2026-12-01' }] } }) }),
      paid: L({ retainerPaid: '2026-12-01' }), noFee: L({ retainerFee: '', retainerMilestones: '[]' }),
    };
    const r = {};
    for (const [k, l] of Object.entries(leads)) {
      r[k] = { message: cps.directSignedMessage({ ...l, retainerSigned: '2026-12-05' }), preview: cps.directSignPreview(l) };
    }
    return r;
  },

  async 'milestone-states'(W) {
    const ms = W.R('src/services/milestonePaymentService');
    const L = (o) => ({ ...BASE_LEAD(), ...o });
    return {
      pending: ms.milestoneStates(L({ retainerSent: '2026-12-02' }), '', []),
      requested: ms.milestoneStates(L({ retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', requestedAt: '2026-12-02' } }) }), '', []),
      signed: ms.milestoneStates(L({ retainerSent: '2026-12-02', retainerSigned: '2026-12-03' }), '', []),
    };
  },

  async 'portal-pages'(W) {
    const cp = W.R('src/services/clientPortalService');
    const snap = (payments) => ({
      clientName: 'Asha Client', caseRef: '2026-SP-777', caseType: 'Study Permit', caseSubType: null, caseStage: 'Pre-Onboarding', accessToken: 'tok',
      qReadinessPct: 0, qCompletionStatus: '', docCounts: { total: 0, received: 0, reviewed: 0, rework: 0, missing: 0 }, reworkDocs: [], totalMembers: 1, submittedMembers: 0,
      journey: cp.clientStage('Pre-Onboarding'), timeline: [], payments,
    });
    const rows = (s0) => [
      { index: 0, label: 'M1 admin', totalCents: 113000, status: s0, reference: s0 === 'requested' ? 'TDOT-77001-M1' : '', due: false, paidCents: 0 },
      { index: 1, label: 'M2 filing', totalCents: 113000, status: 'pending', reference: '', due: false, paidCents: 0 },
    ];
    const out = {};
    for (const s0 of ['requested', 'pending']) {
      const pay = { retainerFee: '2000', etransferEmail: 'admstdot@gmail.com', milestones: rows(s0) };
      out[s0 + '-client'] = cp.buildPortalPage(snap(pay));
      out[s0 + '-staff'] = cp.buildPortalPage(snap(pay), { mode: 'staff', staffName: 'G' });
    }
    const due = { retainerFee: '2000', etransferEmail: 'admstdot@gmail.com', milestones: rows('pending').map((m) => ({ ...m, due: true })) };
    out['due-client'] = cp.buildPortalPage(snap(due));
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, hash(v)]));
  },

  async 'needs-attention'(W) {
    const na = W.R('src/services/needsAttentionService');
    const now = Date.parse('2026-12-15T15:00:00Z');
    const leads = [
      // paid first, envelope pending, sent 2 days ago (inside the 7-day window)
      { ...BASE_LEAD(), id: '9001', fullName: 'Inside Window', retainerSent: '2026-12-11', retainerPaid: '2026-12-11', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e1' }) },
      // paid first, envelope pending, sent long ago
      { ...BASE_LEAD(), id: '9002', fullName: 'Past Window', retainerSent: '2026-11-20', retainerPaid: '2026-11-21', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e2' }) },
      // paid first, envelope pending, sent 6 days ago: past the 2-working-day grace, inside the 7-day sign window
      { ...BASE_LEAD(), id: '9005', fullName: 'Grace Over', retainerSent: '2026-12-09', retainerPaid: '2026-12-09', retainerCountersign: JSON.stringify({ clientEnvelopeId: 'e5' }) },
      // paid, paper (no envelope)
      { ...BASE_LEAD(), id: '9003', fullName: 'Paper Paid', retainerSent: '2026-11-20', retainerPaid: '2026-11-21' },
      // outcome left Retain while the request is out
      { ...BASE_LEAD(), id: '9004', fullName: 'Left Retain', outcome: 'Follow-Up', followUpDate: '2026-12-30', retainerSent: '2026-12-10',
        milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-09004-M1', requestedAt: '2026-12-10' } }) },
    ];
    const entries = na.detect({ cases: [], leads, now });
    return entries;
  },

  async 'undo-restored-entry'(W) {
    const u = W.R('src/services/paymentUndoService');
    return {
      requested: u.restoredEntry('777001', 0, { status: 'paid', requestedAt: '2026-12-02', amountCents: 113000 }),
      plain: u.restoredEntry('777001', 0, { status: 'paid' }),
    };
  },

  // ── added with the review fixes: the remaining changed paths (all base functions) ──
  async 'retain-and-send-action'(W) {
    const reg = W.R('src/services/caseTypeRegistryService');
    const cps = W.R('src/services/consultantPortalService');
    const o1 = reg.getCaseTypes, o2 = cps.notifyOutcomeChange;
    reg.getCaseTypes = async () => ['Study permit'];
    cps.notifyOutcomeChange = async () => ({ sent: false });
    try {
      W.put({ outcome: '' });
      return await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' }).catch((e) => ({ error: e.message }));
    } finally { reg.getCaseTypes = o1; cps.notifyOutcomeChange = o2; }
  },
  async 'retain-and-send-walk-in'(W) {
    const reg = W.R('src/services/caseTypeRegistryService');
    const cps = W.R('src/services/consultantPortalService');
    const o1 = reg.getCaseTypes, o2 = cps.notifyOutcomeChange;
    reg.getCaseTypes = async () => ['Study permit'];
    cps.notifyOutcomeChange = async () => ({ sent: false });
    try {
      W.put({ outcome: '', directClient: 'Yes' });
      return await cps.applyAction({ leadId: '777001', action: 'retainAndSend', staffName: 'G' }).catch((e) => ({ error: e.message }));
    } finally { reg.getCaseTypes = o1; cps.notifyOutcomeChange = o2; }
  },
  async 'consultation-detail-walk-in'(W) {
    W.put({ outcome: '', directClient: 'Yes' });
    const cps = W.R('src/services/consultantPortalService');
    const d = await cps.getConsultationDetail('777001').catch((e) => ({ threw: e.message }));
    return d && typeof d === 'object' ? { keys: Object.keys(d).sort(), json: hash(JSON.stringify(d)) } : d;
  },
  async 'save-retainer-selections-sent'(W) {
    const reg = W.R('src/services/caseTypeRegistryService');
    const o1 = reg.getCaseTypes;
    reg.getCaseTypes = async () => ['Study permit'];
    try {
      W.put({ retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 90000, reference: 'TDOT-77001-M1', method: 'e-transfer', requestedAt: '2026-12-02', emailed: true } }) });
      const cps = W.R('src/services/consultantPortalService');
      const value = { template: 'pa', annexCode: 'A1', feeCents: 200000, hstRate: 13,
        milestones: [{ label: 'M1 admin (Non-Refundable)', amountCents: 150000, trigger: 'Retainer Confirmed', locked: true }, { label: 'M2 filing', amountCents: 50000, trigger: 'Internal Review' }] };
      return await cps.applyAction({ leadId: '777001', action: 'saveRetainerSelections', value, amend: true, staffName: 'G' }).catch((e) => ({ error: e.message }));
    } finally { reg.getCaseTypes = o1; }
  },
  async 'lead-webhook-outcome'(W) {
    const express = require('express');
    const http = require('http');
    const C = W.R('src/data/newLeadsBoard.json').columns;
    const rs = W.R('src/services/retainerService2');
    const oRetain = rs.onOutcomeRetain;
    rs.onOutcomeRetain = async (id) => { W.out.push({ kind: 'onOutcomeRetain', id: String(id) }); };
    const app = express(); app.use(W.R('src/routes/phase2'));
    const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const post = (label) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ event: { columnId: C.outcome, pulseId: 777001, value: label == null ? null : { label: { text: label } } } });
      const req = http.request({ host: '127.0.0.1', port: srv.address().port, path: '/webhook/lead', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject); req.end(body);
    });
    try {
      W.put({ outcome: 'Follow-Up', retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', requestedAt: '2026-12-02', emailed: true } }) });
      await post('Follow-Up'); await new Promise((r) => setTimeout(r, 40));
      W.put({ outcome: '', retainerSent: '2026-12-02', milestonePayments: PAYS({ 0: { status: 'requested', amountCents: 113000, reference: 'TDOT-77001-M1', requestedAt: '2026-12-02', emailed: true } }) });
      await post(null); await new Promise((r) => setTimeout(r, 40));
      W.put({ outcome: 'Retain' });
      await post('Retain'); await new Promise((r) => setTimeout(r, 40));
      return null;
    } finally { rs.onOutcomeRetain = oRetain; await new Promise((r) => srv.close(r)); }
  },
  async 'cockpit-lead-extras'(W) {
    const cps = W.R('src/services/consultantPortalService');
    const cc = W.R('src/services/caseCockpitService');
    const o1 = W.mods.leadService.findByColumnValue, o2 = cps.getRetainerPlan;
    W.mods.leadService.findByColumnValue = async () => ({ ...BASE_LEAD(), retainerSent: '2026-12-02' });
    cps.getRetainerPlan = async () => ({ retainerFee: '2000', feeSet: true, saved: true, milestonePayments: [], currentCaseStage: '' });
    try { return await cc.getLeadExtras('cm1', 'REF'); }
    finally { W.mods.leadService.findByColumnValue = o1; cps.getRetainerPlan = o2; }
  },

  async 'admin-pages'(W) {
    const ac = W.R('src/routes/adminConsultation');
    const cs = W.R('src/routes/adminCase');
    return { consultation: hash(ac.buildDetailHTML('777001', {})), consultationFromRetainers: hash(ac.buildDetailHTML('777001', { from: 'retainers' })), casePage: hash(cs.buildCockpitHTML('2026-SP-777')) };
  },
};

async function capture(root, { only = null } = {}) {
  const result = {};
  for (const [name, fn] of Object.entries(SCENARIOS)) {
    if (only && !only.includes(name)) continue;
    const W = makeWorld(root);
    let ret;
    try { ret = await fn(W); }
    catch (e) { ret = { threw: e.message }; }
    finally { await new Promise((r) => setTimeout(r, 30)); W.restore(); }
    result[name] = normalize(JSON.parse(JSON.stringify({ ret: ret === undefined ? null : ret, out: W.out, final: W.final() || null })));
  }
  return result;
}

module.exports = { capture, makeWorld, normalize, BASE_LEAD, MILESTONES, SCENARIOS };
