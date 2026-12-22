'use strict';
// The staff note when an agreement cannot be made (Faran: never "credits" to the team, never the raw error text).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pdfProblemWords } = require('../src/services/retainerService2');

test('neutral words for every failure; never credits, the provider, a link or the raw message', () => {
  const cases = [
    [Object.assign(new Error('Payment Required: not enough credits'), { status: 402 }), /not available just now/],
    [Object.assign(new Error('x'), { response: { status: 429 } }), /busy/],
    [new Error('connect ETIMEDOUT 1.2.3.4'), /did not answer/],
    [new Error('scope annex not found for SPOUSAL'), /scope annex/],
    [new Error('CloudConvert job failed https://storage.cloudconvert.com/x?sig=abc client@x.com'), /could not be made/],
  ];
  for (const [err, re] of cases) {
    const w = pdfProblemWords(err);
    assert.match(w, re);
    assert.doesNotMatch(w, /credit|cloudconvert|https?:|@|payment required|quota|billing/i);
  }
});

test('the agreement-failed note no longer mentions credits or prints err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/retainerService2.js'), 'utf8');
  const i = src.indexOf('Retainer agreement generation FAILED');
  const note = src.slice(i, src.indexOf(');', i));
  assert.doesNotMatch(note, /credits|err\.message/);
  assert.match(note, /pdfProblemWords\(err\)/);
});
