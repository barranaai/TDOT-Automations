'use strict';

// Automatic cancel of consultations that are not ready — the parts that reach outside, with fakes.
// Chunk 1: deleting the Teams meeting (meetingService.deleteTeamsEvent). The sweep's own tests are added with the sweep.
// No test here reaches Graph: `http` and `getToken` are handed in.

const test   = require('node:test');
const assert = require('node:assert/strict');

const meetingService = require('../src/services/meetingService');

function withOrganizer(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'MEETING_ORGANIZER_EMAIL');
  const old = process.env.MEETING_ORGANIZER_EMAIL;
  if (value === undefined) delete process.env.MEETING_ORGANIZER_EMAIL; else process.env.MEETING_ORGANIZER_EMAIL = value;
  return Promise.resolve().then(fn).finally(() => { if (had) process.env.MEETING_ORGANIZER_EMAIL = old; else delete process.env.MEETING_ORGANIZER_EMAIL; });
}
function fakeHttp(answer) {
  const calls = [];
  return {
    calls,
    async delete(url, opts) {
      calls.push({ url, opts });
      if (answer.status >= 400) { const err = new Error(`Request failed with status code ${answer.status}`); err.response = { status: answer.status }; throw err; }
      if (answer.throws) throw answer.throws;
      return { status: answer.status };
    },
  };
}
const getToken = async () => 'tok';

test('deleteTeamsEvent: 204 → ok; the event is deleted on the organizer\'s calendar, ids safely encoded', async () => {
  await withOrganizer('organizer@office.example', async () => {
    const http = fakeHttp({ status: 204 });
    assert.deepEqual(await meetingService.deleteTeamsEvent('AAMk/evt+1=', { http, getToken }), { ok: true });
    assert.equal(http.calls.length, 1);
    assert.equal(http.calls[0].url, 'https://graph.microsoft.com/v1.0/users/organizer%40office.example/events/AAMk%2Fevt%2B1%3D');
    assert.deepEqual(http.calls[0].opts, { headers: { Authorization: 'Bearer tok' } });
  });
});

test('deleteTeamsEvent: 404 is NOT "deleted" — the meeting may sit on another calendar', async () => {
  await withOrganizer('organizer@office.example', async () => {
    assert.deepEqual(await meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 404 }), getToken }), { ok: false, notFound: true });
  });
});

test('deleteTeamsEvent: any other failure throws (the caller writes it in the note); so does a network error', async () => {
  await withOrganizer('organizer@office.example', async () => {
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 500 }), getToken }), /status code 500/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 403 }), getToken }), /status code 403/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ throws: new Error('socket hang up') }), getToken }), /socket hang up/);
    await assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http: fakeHttp({ status: 204 }), getToken: async () => { throw new Error('no token'); } }), /no token/);
  });
});

test('deleteTeamsEvent: no organizer mailbox, or no meeting id → throws before any call', async () => {
  const http = fakeHttp({ status: 204 });
  await withOrganizer(undefined, () => assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http, getToken }), /MEETING_ORGANIZER_EMAIL not set/));
  await withOrganizer('  ', () => assert.rejects(() => meetingService.deleteTeamsEvent('evt_1', { http, getToken }), /MEETING_ORGANIZER_EMAIL not set/));
  await withOrganizer('organizer@office.example', async () => {
    await assert.rejects(() => meetingService.deleteTeamsEvent('', { http, getToken }), /No meeting id/);
    await assert.rejects(() => meetingService.deleteTeamsEvent(null, { http, getToken }), /No meeting id/);
  });
  assert.equal(http.calls.length, 0);
});

test('deleteTeamsEvent: the mailbox is read when it is called, not when the app started', async () => {
  const http = fakeHttp({ status: 204 });
  await withOrganizer('first@office.example', () => meetingService.deleteTeamsEvent('evt_1', { http, getToken }));
  await withOrganizer('second@office.example', () => meetingService.deleteTeamsEvent('evt_1', { http, getToken }));
  assert.match(http.calls[0].url, /users\/first%40office\.example\/events\/evt_1$/);
  assert.match(http.calls[1].url, /users\/second%40office\.example\/events\/evt_1$/);
});
