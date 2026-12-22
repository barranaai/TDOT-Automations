'use strict';
/* Health tab hooks (watch only) on meetings, Teams recordings and Teams transcripts.
   Every outside seam is stubbed: axios get/post, the Graph token, the Booked-leads reader. */
const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const mail = require('../src/services/microsoftMailService');
const leadService = require('../src/services/leadService');
const h = require('../src/services/serviceHealth');
const meetingService = require('../src/services/meetingService');
const postConsult = require('../src/services/postConsultService');
const transcripts = require('../src/services/teamsTranscriptService');
const C = require('../src/data/newLeadsBoard.json').columns;

const orig = { get: axios.get, post: axios.post, tok: mail.getAccessToken, read: leadService.readBookedLeadItems,
  env: { ...process.env } };
function restore() {
  axios.get = orig.get; axios.post = orig.post; mail.getAccessToken = orig.tok; leadService.readBookedLeadItems = orig.read;
  for (const k of ['MEETING_PROVIDER', 'MEETING_ORGANIZER_EMAIL', 'RECORDINGS_DRIVE_USER']) {
    if (orig.env[k] === undefined) delete process.env[k]; else process.env[k] = orig.env[k];
  }
}
test.beforeEach(() => { h._reset(); restore(); mail.getAccessToken = async () => 'tok'; });
test.afterEach(restore);

function httpErr(status) { const e = new Error('secret person@x.com https://graph/x'); e.response = { status, data: { x: 1 } }; return e; }
function part(service, p) { return h.snapshot().find((s) => s.service === service).parts.find((x) => x.part === p); }
function torontoSlot(msAgo) {
  const d = new Date(Date.now() - msAgo);
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function bookedItem(extra = {}) {
  return [{ id: '1', name: 'Test Person', column_values: [
    { id: C.bookedSlot, text: torontoSlot(3 * 3600000) },
    { id: C.meetingLink, value: JSON.stringify({ url: 'https://teams.microsoft.com/l/meetup-join/abc' }) },
    { id: C.fullName, text: 'Test Person' }, ...(extra.cv || []),
  ] }];
}

test('createMeeting (teams): ok noted on success, same error rethrown + fixed code on failure', async () => {
  process.env.MEETING_PROVIDER = 'teams'; process.env.MEETING_ORGANIZER_EMAIL = 'org@example.com';
  axios.post = async () => ({ data: { id: 'e1', onlineMeeting: { joinUrl: 'https://teams/j' } } });
  const r = await meetingService.createMeeting({ fullName: 'A', email: 'a@b.c' }, '2026-12-30 10:00');
  assert.strictEqual(r.joinUrl, 'https://teams/j');
  assert.strictEqual(part('meetings', 'teams').okCount, 1);
  const boom = httpErr(403);
  axios.post = async () => { throw boom; };
  await assert.rejects(meetingService.createMeeting({ fullName: 'A', email: 'a@b.c' }, '2026-12-30 10:00'), (e) => e === boom);
  const p = part('meetings', 'teams');
  assert.strictEqual(p.failCount, 1); assert.strictEqual(p.lastCode, 'no-access'); assert.strictEqual(p.lastStatus, 403);
  assert.strictEqual(part('meetings', 'zoom').okCount, 0);
  assert.ok(!JSON.stringify(h.snapshot()).includes('person@x.com'));
});

test('createMeeting (zoom): failure keyed to the zoom part', async () => {
  process.env.MEETING_PROVIDER = 'zoom';
  const boom = httpErr(503);
  axios.post = async () => { throw boom; };
  await assert.rejects(meetingService.createMeeting({ fullName: 'A', email: 'a@b.c' }, '2026-12-30 10:00'), (e) => e === boom);
  assert.strictEqual(part('meetings', 'zoom').failCount, 1);
  assert.strictEqual(part('meetings', 'zoom').lastCode, 'busy');
});

test('findTeamsRecordings: 404 = nothing recorded yet (not a failure); 500 = failure; result unchanged', async () => {
  process.env.RECORDINGS_DRIVE_USER = 'rec@example.com';
  leadService.readBookedLeadItems = async () => bookedItem();
  axios.get = async () => { throw httpErr(404); };
  assert.strictEqual(await postConsult.findTeamsRecordings(), 0);
  let p = part('teams', 'recordings');
  assert.strictEqual(p.failCount, 0); assert.strictEqual(p.lastCode, 'nothing-yet'); assert.notStrictEqual(p.colour, 'red');
  axios.get = async () => { throw httpErr(500); };
  assert.strictEqual(await postConsult.findTeamsRecordings(), 0);
  p = part('teams', 'recordings');
  assert.strictEqual(p.failCount, 1); assert.strictEqual(p.lastCode, 'http-5xx'); assert.strictEqual(p.colour, 'red');
  axios.get = async () => ({ data: { value: [] } });
  assert.strictEqual(await postConsult.findTeamsRecordings(), 0);
  assert.strictEqual(part('teams', 'recordings').lastCode, 'ok');
});

test('findTeamsRecordings: token failure noted and the SAME error rethrown', async () => {
  process.env.RECORDINGS_DRIVE_USER = 'rec@example.com';
  leadService.readBookedLeadItems = async () => bookedItem();
  const boom = httpErr(401);
  mail.getAccessToken = async () => { throw boom; };
  await assert.rejects(postConsult.findTeamsRecordings(), (e) => e === boom);
  assert.strictEqual(part('teams', 'recordings').lastCode, 'auth-refused');
});

test('findTeamsTranscripts: 403 noted as access not granted at run end; clean run noted ok', async () => {
  process.env.MEETING_ORGANIZER_EMAIL = 'org@example.com';
  leadService.readBookedLeadItems = async () => bookedItem();
  axios.get = async () => { throw httpErr(403); };
  assert.strictEqual(await transcripts.findTeamsTranscripts(), 0);
  let p = part('teams', 'transcripts');
  assert.strictEqual(p.lastCode, 'no-access'); assert.strictEqual(p.lastStatus, 403); assert.strictEqual(p.failCount, 1);
  assert.strictEqual(h.WORDS['no-access'], 'access not granted');
  axios.get = async () => ({ data: { value: [] } }); // no meeting matched → skip, run worked
  assert.strictEqual(await transcripts.findTeamsTranscripts(), 0);
  p = part('teams', 'transcripts');
  assert.strictEqual(p.lastCode, 'ok'); assert.strictEqual(p.okCount, 1);
  assert.ok(!/https?:\/\/|secret|person@/.test(JSON.stringify(h.snapshot())));
});

test('findTeamsTranscripts: token failure noted, still returns 0', async () => {
  process.env.MEETING_ORGANIZER_EMAIL = 'org@example.com';
  leadService.readBookedLeadItems = async () => bookedItem();
  mail.getAccessToken = async () => { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; };
  assert.strictEqual(await transcripts.findTeamsTranscripts(), 0);
  assert.strictEqual(part('teams', 'transcripts').lastCode, 'network');
});
