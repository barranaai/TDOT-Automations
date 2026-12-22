'use strict';

// Health tab hooks on the Microsoft side (watch only): the mail sign-in, sendEmail and OneDrive withGraphAuth
// each leave one record at their final outcome — and never change what they return or throw.
// axios is stubbed — no network.

const test   = require('node:test');
const assert = require('node:assert/strict');
const axios  = require('axios');

Object.assign(process.env, { MS_TENANT_ID: 't', MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's', MS_FROM_EMAIL: 'noreply@example.test', ONEDRIVE_USER: process.env.ONEDRIVE_USER || 'u@example.test' });

const health = require('../src/services/serviceHealth');
const mail   = require('../src/services/microsoftMailService');
const drive  = require('../src/services/oneDriveService');

const part = (svc, p) => health.snapshot().find((s) => s.service === svc).parts.find((x) => x.part === p);
const httpErr = (status, msg = 'Payment Required credits a@b.com https://x.y/z') => {
  const e = new Error(msg); e.response = { status, data: { error: { message: msg } } }; return e;
};

const orig = { post: axios.post, get: axios.get };
let tokenCalls = 0;
function stub({ token = 'ok', send = [], get = [] } = {}) {
  axios.post = async (url) => {
    if (url.includes('/oauth2/')) {
      tokenCalls += 1;
      if (token !== 'ok') throw token;
      return { data: { access_token: 'tok', expires_in: 3600 } };
    }
    const next = send.shift();
    if (next instanceof Error) throw next;
    return { data: {} };
  };
  axios.get = async () => {
    const next = get.shift();
    if (next instanceof Error) throw next;
    return { data: next || { id: '1', name: 'n', webUrl: 'w', parentReference: { path: 'p' } } };
  };
}

test.beforeEach(() => {
  health._reset(); mail._reset(); mail.invalidateAccessToken(); tokenCalls = 0;
  delete process.env.CLIENT_MAIL_FROM;
});
test.after(() => { axios.post = orig.post; axios.get = orig.get; });

test('sign-in: a real token request is counted once; a cache hit is not', async () => {
  stub();
  await mail.getAccessToken(); await mail.getAccessToken();
  assert.equal(tokenCalls, 1);
  assert.equal(part('signin', 'token').okCount, 1);
});

test('sign-in failure: the SAME error object goes on; only the status number is kept', async () => {
  const e = httpErr(401);
  stub({ token: e });
  await assert.rejects(mail.getAccessToken(), (x) => x === e);
  const p = part('signin', 'token');
  assert.equal(p.failCount, 1); assert.equal(p.lastCode, 'auth-refused'); assert.equal(p.lastStatus, 401);
  assert.doesNotMatch(JSON.stringify(health.snapshot()), /Payment Required|credit|a@b\.com|https?:|"tok"/i);
});

test('sendEmail: ok counts one send; return value unchanged', async () => {
  stub({ send: [null] });
  const out = await mail.sendEmail({ to: 'a@b.co', subject: 's', html: 'h' });
  assert.equal(out.via, 'default');
  assert.equal(part('email', 'send').okCount, 1);
  assert.equal(part('email', 'send-as').okCount + part('email', 'send-as').failCount, 0);
});

test('sendEmail failure: same error message as before, counted once with the status number', async () => {
  stub({ send: [httpErr(503)] });
  await assert.rejects(mail.sendEmail({ to: 'a@b.co', subject: 's', html: 'h' }), /sendMail failed \(503\)/);
  const p = part('email', 'send');
  assert.equal(p.failCount, 1); assert.equal(p.lastCode, 'busy'); assert.equal(p.lastStatus, 503);
  assert.doesNotMatch(JSON.stringify(health.snapshot()), /Payment Required|credit|a@b\.com|https?:/i);
});

test('OneDrive: one record per call; 404 handled = ok; 401 retry not double counted', async () => {
  stub({ get: [httpErr(401), null] });
  const item = await drive.getDriveItemById('X1');
  assert.equal(item.id, '1');
  let p = part('files', 'graph');
  assert.equal(p.okCount, 1); assert.equal(p.failCount, 0);

  stub({ get: [httpErr(404)] });
  assert.equal(await drive.getDriveItemById('X2'), null);
  p = part('files', 'graph');
  assert.equal(p.okCount, 2); assert.equal(p.failCount, 0);
});

test('OneDrive failure: counted once as a fail; the call still rejects', async () => {
  stub({ get: [httpErr(500), httpErr(500)] });
  await assert.rejects(drive.getDriveItemById('X3'));
  const p = part('files', 'graph');
  assert.equal(p.failCount, 1);
});

test('hooks are sync and wrapped: no await on a health call in either file', () => {
  const fs = require('fs'); const path = require('path');
  for (const f of ['microsoftMailService.js', 'oneDriveService.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', f), 'utf8');
    assert.doesNotMatch(src, /await\s+(_health|health\(\)|healthNote|graphHealth)/);
  }
});
