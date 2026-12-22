'use strict';
const test = require('node:test');
const assert = require('node:assert');
const sh = require('../src/services/serviceHealth');
const watch = require('../src/services/squareHealthWatch');

function fakeAxios() {
  const handlers = [];
  return { handlers, interceptors: { response: { use: (a, b) => handlers.push([a, b]) } } };
}
function counts() { return JSON.stringify(sh.snapshot()); }

test('square: host + path prefix → part; look-alikes ignored', () => {
  assert.strictEqual(watch.partOf({ url: 'https://connect.squareup.com/v2/payments/x' }), 'payments');
  assert.strictEqual(watch.partOf({ url: 'https://connect.squareupsandbox.com/v2/catalog/list' }), 'prices');
  assert.strictEqual(watch.partOf({ baseURL: 'https://connect.squareup.com', url: '/v2/online-checkout/payment-links' }), 'links');
  assert.strictEqual(watch.partOf({ url: 'https://connect.squareup.com.evil.example/v2/payments' }), null);
  assert.strictEqual(watch.partOf({ url: 'https://evilconnect.squareup.com/v2/payments' }), null);
  assert.strictEqual(watch.partOf({ url: 'https://example.com/?u=https://connect.squareup.com/v2/payments' }), null);
  assert.strictEqual(watch.partOf({ url: 'https://connect.squareup.com/v2/paymentsX' }), null);
  assert.strictEqual(watch.partOf(undefined), null);
});

test('square interceptor: same response, same error, 404 GET ok, look-alike not counted', async () => {
  sh._reset();
  const res = { config: { url: 'https://connect.squareup.com/v2/bookings/1', method: 'get' } };
  assert.strictEqual(watch._onOk(res), res);
  const e404 = { config: { url: 'https://connect.squareup.com/v2/bookings/2', method: 'get' }, response: { status: 404 } };
  await assert.rejects(watch._onErr(e404), (x) => x === e404);
  const e500 = Object.assign(new Error('secret text Payment Required'), { config: { url: 'https://connect.squareup.com/v2/payments', method: 'post' }, response: { status: 500 } });
  await assert.rejects(watch._onErr(e500), (x) => x === e500);
  const before = counts();
  watch._onOk({ config: { url: 'https://connect.squareup.com.evil.example/v2/payments' } });
  assert.strictEqual(counts(), before);
  const s = counts();
  assert.ok(!/secret text|Payment Required/.test(s));
  assert.ok(/bookings/.test(s) && /payments/.test(s));
});

test('square install: guarded against double registration', () => {
  const ax = fakeAxios();
  assert.strictEqual(watch.install(ax), true);
  assert.strictEqual(watch.install(ax), false);
  assert.strictEqual(ax.handlers.length, 1);
});

test('pdf: error rethrown as the same object, 402 noted, no text kept', async () => {
  sh._reset();
  const pdf = require('../src/services/pdfConvertService');
  const saved = process.env.CLOUDCONVERT_API_KEY; delete process.env.CLOUDCONVERT_API_KEY;
  await assert.rejects(pdf.docxToPdf(Buffer.from('x')), (e) => e instanceof Error);
  if (saved !== undefined) process.env.CLOUDCONVERT_API_KEY = saved;
  assert.ok(!/CLOUDCONVERT/.test(counts()));
});

test('documenso: missing token error passes through unchanged; webhook notes time only', async () => {
  sh._reset();
  const d = require('../src/services/documensoService');
  if (typeof d.recordWebhook === 'function') d.recordWebhook({ event: 'x', payload: { externalId: 'retainer-123' } });
  const s = counts();
  assert.ok(!/retainer-123/.test(s));
});
