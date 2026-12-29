'use strict';

// The upload slot and a connection that is already gone (2026-12-28).
//
// On both upload routes an access check (a Monday read) now runs in front of
// the slot. A connection that closes while that check is waiting has had its
// 'close' already: a place taken afterwards was never given back, so two such
// connections left every upload "busy" until the app restarted.

const test   = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const L = require('../src/utils/uploadLimits');
const MB = 1024 * 1024;

function fakeRes(extra) {
  const res = new EventEmitter();
  res.statusCode = 200; res.body = null;
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; res.emit('finish'); return res; };
  return Object.assign(res, extra || {});
}
const req = (mb, socket) => ({ headers: { 'content-length': String(mb * MB) }, socket });

test('a connection that is already gone takes no place and goes no further', () => {
  assert.equal(L._inFlightBytes(), 0);
  for (const [label, rq, rs] of [
    ['the answer side says destroyed', req(50, { destroyed: false }), fakeRes({ destroyed: true })],
    ['the socket says destroyed',      req(50, { destroyed: true }),  fakeRes({ destroyed: false })],
    ['both',                           req(50, { destroyed: true }),  fakeRes({ destroyed: true })],
  ]) {
    let ran = false;
    L.uploadSlot(rq, rs, () => { ran = true; });
    assert.equal(ran, false, `${label}: nothing behind the slot runs`);
    assert.equal(rs.body, null, `${label}: nothing is answered`);
    assert.equal(L._inFlightBytes(), 0, `${label}: no place taken`);
  }
  // two of them, then a real full-size upload: admitted, not told "busy"
  const real = fakeRes({ destroyed: false }); let ok = false;
  L.uploadSlot(req(50, { destroyed: false }), real, () => { ok = true; });
  assert.equal(ok, true);
  assert.equal(L._inFlightBytes(), 50 * MB);
  real.emit('close');
  assert.equal(L._inFlightBytes(), 0);
});

test('a live connection is treated exactly as before (with or without a socket to look at)', () => {
  for (const [rq, rs] of [
    [req(10, { destroyed: false }), fakeRes({ destroyed: false })],
    [req(10, undefined),            fakeRes()],                      // the shape the older tests use
    [{ headers: { 'content-length': String(10 * MB) } }, fakeRes()],
  ]) {
    let ran = false;
    L.uploadSlot(rq, rs, () => { ran = true; });
    assert.equal(ran, true);
    assert.equal(L._inFlightBytes(), 10 * MB);
    rs.emit('close'); rs.emit('finish');
    assert.equal(L._inFlightBytes(), 0, 'given back once, on close');
  }
});

test('a connection that goes away AFTER it took its place still gives it back (unchanged)', () => {
  const sock = { destroyed: false };
  const rs = fakeRes({ destroyed: false }); let ran = false;
  L.uploadSlot(req(50, sock), rs, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(L._inFlightBytes(), 50 * MB);
  sock.destroyed = true; rs.destroyed = true; rs.emit('close');
  assert.equal(L._inFlightBytes(), 0);
});

test('the place is given back when the CONNECTION closes, also when the answer side never says so — once, and no listener stays on a reused connection', () => {
  const socket = Object.assign(new EventEmitter(), { destroyed: false });
  const r = { headers: { 'content-length': String(50 * MB) }, socket };
  L.uploadSlot(r, fakeRes(), () => {});
  assert.equal(L._inFlightBytes(), 50 * MB);
  socket.emit('close');                       // a second request whose first was never answered
  assert.equal(L._inFlightBytes(), 0);
  for (let i = 0; i < 20; i++) {              // twenty uploads, one after another, on one connection
    const rs = fakeRes();
    L.uploadSlot(r, rs, () => {});
    rs.json({ success: true }); rs.emit('close');
    assert.equal(L._inFlightBytes(), 0);
    assert.equal(socket.listenerCount('close'), 0);
  }
  socket.emit('close');
  assert.equal(L._inFlightBytes(), 0, 'never given back twice');
});
