'use strict';

// The new Leads page (LEADS_NEW_LOOK, step 0a): what the pages and answers look like, as sha256 hashes, for the
// switch mixes the Leads page reads. Captured once on the base commit (78bfefe) into
// test/fixtures/leadsNewLookPins.json; test/leadsNewLookPins.test.js compares the same capture on this tree.
// Offline: the board read and the clock are stubbed (test/helpers/leadListBoard.js); 0 Monday calls.

const crypto = require('crypto');
const path = require('path');
const Module = require('module');
const LB = require('./leadListBoard');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** The 32 mixes of the Leads page switches (LEAD_QUALIFY=on x LEAD_CLOSE x LEADS_GLANCE x LEADS_OLDER_GROUP x reminder 3). */
function mixes() {
  const out = [];
  for (const lq of ['on', null]) for (const close of ['on', null]) for (const gl of ['on', null]) for (const old of ['on', null]) for (const r3 of ['on', null]) {
    out.push({ LEAD_QUALIFY: lq, LEAD_CLOSE: close, LEADS_GLANCE: gl, LEADS_OLDER_GROUP: old,
      BOOKING_REMINDER_3: r3, BOOKING_REMINDER_3_FROM: r3 ? '2026-12-01' : null });
  }
  return out;
}
const keyOf = (m) => Object.keys(m).map((k) => `${k}=${m[k] == null ? '-' : m[k]}`).join(',');

/** The hashes, for the tree at root (default this one). extraEnv is applied over every mix (e.g. LEADS_NEW_LOOK). */
async function capture(root, extraEnv) {
  root = root || path.join(__dirname, '../..');
  const req = Module.createRequire(path.join(root, 'src/server.js'));
  const out = {};
  const realNow = Date.now;
  for (const m of mixes()) {
    const env = { ...m, ...(extraEnv || {}) };
    const k = keyOf(m);
    await LB.withEnv(env, async () => {
      Date.now = () => LB.NOW;
      try {
        out['leads:' + k] = sha(req('./routes/adminLeads').buildLeadsQueueHTML());
        out['engines:' + k] = sha(req('./routes/adminEngines').buildEnginesHTML());
      } finally { Date.now = realNow; }
      const api = await LB.apiLeads(env, { root });
      out['api:' + k] = sha(api.status + ' ' + api.text);
    });
  }
  // P2: the lead's own page; P4: the Consultations page (LEADS_GLANCE on / off) and Retainers.
  for (const lq of ['on', null]) for (const close of ['on', null]) {
    await LB.withEnv({ LEAD_QUALIFY: lq, LEAD_CLOSE: close, ...(extraEnv || {}) }, () => {
      Date.now = () => LB.NOW;
      try { out[`lead:${lq}:${close}`] = sha(req('./routes/adminLeads').buildLeadDetailHTML('501')); } finally { Date.now = realNow; }
    });
  }
  for (const gl of ['on', null]) {
    await LB.withEnv({ LEADS_GLANCE: gl, ...(extraEnv || {}) }, () => {
      Date.now = () => LB.NOW;
      try {
        out['consult:' + gl] = sha(req('./routes/adminConsultation').buildQueueHTML());
        out['retainers:' + gl] = sha(req('./routes/adminConsultation').buildRetainersHTML());
      } finally { Date.now = realNow; }
    });
  }
  return out;
}

module.exports = { capture, mixes, keyOf, sha };
