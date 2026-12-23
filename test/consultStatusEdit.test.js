'use strict';

// "✎ Edit" on the consultation record's Case status card (switch CONSULT_STATUS_EDIT, 2026-12-23).
// Booking status (Not Yet / Booked / Cancelled, only those live on the board) and the consultation date (change, never
// clear): ONE write, ONE note naming who and old → new, the Square booking untouched. Switched off: no button, no box,
// and the action answers 404 before any Monday read.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');

const leadService = require('../src/services/leadService');
const mondayApi   = require('../src/services/mondayApi');
const portal      = require('../src/services/consultantPortalService');
const se          = require('../src/services/consultStatusEditService');
const C           = require('../src/routes/adminConsultation');

function stub(obj, key, fn) { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; }
function withSwitch(v, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CONSULT_STATUS_EDIT'), old = process.env.CONSULT_STATUS_EDIT;
  if (v == null) delete process.env.CONSULT_STATUS_EDIT; else process.env.CONSULT_STATUS_EDIT = v;
  const back = () => { if (had) process.env.CONSULT_STATUS_EDIT = old; else delete process.env.CONSULT_STATUS_EDIT; };
  let r;
  try { r = fn(); } catch (e) { back(); throw e; }
  if (r && typeof r.then === 'function') return r.finally(back);
  back(); return r;
}

// A board column with all five labels the app knows (Cancelled at 6), the blank (5) and one deactivated label.
const SETTINGS = JSON.stringify({
  labels: { 0: 'Not Yet', 1: 'Slot Held', 2: 'Booked', 3: 'Abandoned', 5: '', 6: 'Cancelled', 7: 'Old label' },
  deactivated_labels: [7],
});

function world({ lead, signedIn = false, settings = SETTINGS, settingsThrows = false } = {}) {
  se._resetCache();
  const writes = [], notes = [], reads = [];
  let invalidated = 0;
  const state = { lead: { id: '555', fullName: 'Test Client', bookingStatus: 'Booked', bookedSlot: '2026-12-29 10:00', consultationHeld: '2026-12-29', ...lead } };
  const restore = [
    stub(leadService, 'getLead', async () => { reads.push('lead'); return { ...state.lead }; }),
    stub(leadService, 'updateLead', async (id, fields, opts) => { writes.push({ id, fields, opts }); Object.assign(state.lead, fields); }),
    stub(mondayApi, 'query', async (q, vars) => { if (/create_update/.test(q)) notes.push(vars.b); return {}; }),
    stub(se._io, 'readSettings', async () => { reads.push('labels'); if (settingsThrows) throw new Error('boom'); return settings; }),
    stub(portal, 'invalidateLeadsQueue', () => { invalidated++; }),
  ];
  const actor = signedIn ? { name: 'Gauri Berde', email: 'g@tdotimm.com', verified: true } : { name: 'Unidentified (shared admin key)', email: '', verified: false };
  return { writes, notes, reads, state, actor, get invalidated() { return invalidated; }, done: () => { restore.reverse().forEach((r) => r()); se._resetCache(); } };
}
const act = (w, value, staffName = 'Melanie', actor) => portal.applyAction({ leadId: '555', action: 'editConsultStatus', value: typeof value === 'string' ? value : JSON.stringify(value), staffName, actor: actor || w.actor });

/* ── pure parts ── */

test('labels: blank (5), deactivated and empty labels are dropped; the choices are Not Yet / Booked / Cancelled only, and only if live', () => {
  assert.deepEqual(se.labelsFromSettings(SETTINGS), ['Not Yet', 'Slot Held', 'Booked', 'Abandoned', 'Cancelled']);
  assert.deepEqual(se.allowedLabels(se.labelsFromSettings(SETTINGS)), ['Not Yet', 'Booked', 'Cancelled']);
  // "Cancelled" is made by the first real cancel — until then it is not offered
  assert.deepEqual(se.allowedLabels(se.labelsFromSettings(JSON.stringify({ labels: { 0: 'Not Yet', 1: 'Slot Held', 2: 'Booked', 3: 'Abandoned' } }))), ['Not Yet', 'Booked']);
  for (const bad of ['', 'nope', '{}', 'null', '[]']) assert.equal(se.labelsFromSettings(bad), null, bad);
  assert.equal(se.allowedLabels(null), null);
});

test('plan: refuses a label not offered (Slot Held, Abandoned, unknown, not live), a cleared or unreal date, and no change', () => {
  const lead = { bookingStatus: 'Booked', consultationHeld: '2026-12-29' };
  const labels = ['Not Yet', 'Booked', 'Cancelled'];
  for (const l of ['Slot Held', 'Abandoned', 'Done', 'booked', 'constructor']) assert.throws(() => se.plan({ lead, n: { bookingStatus: l }, labels }), (e) => e.badRequest && /Choose a booking status from the list/.test(e.message), l);
  assert.throws(() => se.plan({ lead, n: { bookingStatus: 'Cancelled' }, labels: ['Not Yet', 'Booked'] }), /Choose a booking status/, 'Cancelled not live yet');
  assert.throws(() => se.plan({ lead, n: { consultationHeld: '' }, labels }), /changed but not cleared/);
  for (const d of ['2026-02-30', '29/12/2026', '2026-1-2', 'x']) assert.throws(() => se.plan({ lead, n: { consultationHeld: d }, labels }), /real day/, d);
  assert.throws(() => se.plan({ lead, n: { bookingStatus: 'Booked', consultationHeld: '2026-12-29' }, labels }), /^Error: No change\.$/);
  assert.throws(() => se.plan({ lead: {}, n: { bookingStatus: 'Not Yet' }, labels }), /No change/, 'an empty status already reads as Not Yet');
  assert.throws(() => se.plan({ lead, n: { bookingStatus: 'Booked' }, labels: null }), (e) => e.status === 503 && /could not be read/.test(e.message));
  assert.deepEqual(se.plan({ lead, n: { bookingStatus: 'Cancelled', consultationHeld: '2026-12-30' }, labels }).fields, { bookingStatus: 'Cancelled', consultationHeld: '2026-12-30' });
  assert.deepEqual(portal.validateAction('editConsultStatus', '{"bookingStatus":" Booked "}'), { ok: true, normalized: { bookingStatus: 'Booked' } });
  for (const bad of ['{', '[]', 'null', '{"bookingStatus":5}']) assert.equal(portal.validateAction('editConsultStatus', bad).ok, false, bad);
});

/* ── the action ── */

test('apply: ONE write of the two fields, a note with the name and old → new, the Square line; caches cleared; bookedSlot untouched', () => withSwitch('on', async () => {
  const w = world({ signedIn: true });
  try {
    const r = await act(w, { bookingStatus: 'Cancelled', consultationHeld: '2026-12-30' });
    assert.equal(r.ok, true);
    assert.match(r.message, /Case status saved\. The Square booking was NOT changed — change or cancel it in Square too\. The Consultations list, reminders and calendar still use the booked time/);
    assert.equal(w.writes.length, 1);
    assert.deepEqual(w.writes[0].fields, { bookingStatus: 'Cancelled', consultationHeld: '2026-12-30' }, 'only the two fields, never bookedSlot');
    assert.equal(w.notes.length, 1);
    assert.ok(w.notes[0].includes('✎ Case status edited by Gauri Berde: Booking status "Booked" → "Cancelled"; Consultation held "2026-12-29" → "2026-12-30". The Square booking was NOT changed — change or cancel it in Square too.'), w.notes[0]);
    assert.equal(w.invalidated, 1, 'the Leads / Consultations lists are refreshed');
  } finally { w.done(); }
}));

test('apply: a typed name is marked "(name as typed)"; only the changed part is in the note; values are escaped; empty name refused before any write', () => withSwitch('on', async () => {
  const w = world({ lead: { consultationHeld: '' } });
  try {
    await act(w, { bookingStatus: 'Booked', consultationHeld: '2026-12-29' }, 'Mel <b>');
    assert.equal(w.writes.length, 1);
    assert.deepEqual(w.writes[0].fields, { consultationHeld: '2026-12-29' });
    assert.ok(w.notes[0].includes('edited by Mel &lt;b&gt; (name as typed): Consultation held "not set" → "2026-12-29".'), w.notes[0]);
    assert.ok(!/Booking status/.test(w.notes[0]));
    await assert.rejects(act(w, { bookingStatus: 'Not Yet' }, ''), (e) => e.badRequest && /Enter your name/.test(e.message));
    assert.equal(w.writes.length, 1, 'no second write');
  } finally { w.done(); }
}));

test('apply: Slot Held / Abandoned / a label not on the board are refused before any write (updateLead would create it)', () => withSwitch('on', async () => {
  const w = world({ settings: JSON.stringify({ labels: { 0: 'Not Yet', 1: 'Slot Held', 2: 'Booked', 3: 'Abandoned' } }) });
  try {
    for (const l of ['Slot Held', 'Abandoned', 'Cancelled', 'Brand new']) {
      await assert.rejects(act(w, { bookingStatus: l }), (e) => e.badRequest && /Choose a booking status/.test(e.message), l);
    }
    await assert.rejects(act(w, { consultationHeld: '' }), /not cleared/);
    await assert.rejects(act(w, { bookingStatus: 'Booked' }), /No change/);
    assert.equal(w.writes.length, 0); assert.equal(w.notes.length, 0);
  } finally { w.done(); }
}));

test('apply: labels that cannot be read refuse the edit plainly (503), nothing written; the read is cached', () => withSwitch('on', async () => {
  const w = world({ settingsThrows: true });
  try {
    await assert.rejects(act(w, { consultationHeld: '2026-12-30' }), (e) => e.status === 503 && /could not be read from Monday/.test(e.message));
    await assert.rejects(act(w, { consultationHeld: '2026-12-30' }), (e) => e.status === 503);
    assert.equal(w.writes.length, 0);
    assert.equal(w.reads.filter((x) => x === 'labels').length, 1, 'a failed read is not repeated at once');
  } finally { w.done(); }
  const w2 = world();
  try {
    await act(w2, { bookingStatus: 'Not Yet' });
    await act(w2, { bookingStatus: 'Booked' });
    assert.equal(w2.reads.filter((x) => x === 'labels').length, 1, 'a good read is kept');
  } finally { w2.done(); }
}));

test('switch off: the action answers 404 before any Monday read; the detail carries no statusEdit and reads no labels', () => withSwitch(null, async () => {
  const w = world();
  try {
    await assert.rejects(act(w, { bookingStatus: 'Cancelled' }), (e) => e.status === 404);
    assert.deepEqual(w.reads, []);
    assert.equal(w.writes.length, 0);
    assert.equal(await se.liveLabels(), null);
    assert.deepEqual(w.reads, [], 'no labels read while off');
  } finally { w.done(); }
}));

/* ── the page ── */

const scriptsOf = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);

test('page: off = not a byte of the button or the box; on = the button, the box script, the fill and the wiring, inside the inline rules', () => {
  const off = withSwitch(null, () => C.buildDetailHTML('555'));
  for (const s of ['btn-cs-edit', 'openConsultStatusEdit', 'csEditFill', 'editConsultStatus']) assert.ok(!off.includes(s), 'off: ' + s);
  assert.ok(off.includes('<div class="card"><div class="card-t">'), 'the card is as before');
  const on = withSwitch('on', () => C.buildDetailHTML('555'));
  assert.ok(on.includes('id="btn-cs-edit"'));
  const js = scriptsOf(on).pop();
  assert.ok(js.includes('function openConsultStatusEdit(d)') && js.includes('csEditFill(d);') && js.includes("getElementById('btn-cs-edit').onclick"));
  for (const s of scriptsOf(on)) new vm.Script(s);
  const { CONSULT_STATUS_EDIT_JS } = require('../src/routes/consultStatusEditBox');
  assert.ok(!CONSULT_STATUS_EDIT_JS.includes('`') && !CONSULT_STATUS_EDIT_JS.includes('${') && !CONSULT_STATUS_EDIT_JS.includes('\\'), 'inside the inline-JS rules');
});

/* ── the box, run from the page's own script ── */

function editBox({ detail, viewer = { signedIn: false, name: '' }, typed = '' }) {
  const js = scriptsOf(withSwitch('on', () => C.buildDetailHTML('555'))).pop();
  const els = {}, sent = [], msgs = [];
  const mk = (id) => ({ id, value: '', style: {}, textContent: '', validity: {}, focus() {} });
  const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const box = {
    _html: '',
    set innerHTML(v) {
      this._html = v;
      for (const m of v.matchAll(/<(input|select|div)\b([^>]*)>/g)) {
        const id = (m[2].match(/\bid="([^"]+)"/) || [])[1]; if (!id) continue;
        const e = mk(id); els['#' + id] = e;
        const val = m[2].match(/\bvalue="([^"]*)"/); if (m[1] === 'input' && val) e.value = unesc(val[1]);
        if (/style="display:none"/.test(m[2])) e.style.display = 'none';
        if (m[1] === 'select') {
          const inner = v.slice(m.index + m[0].length, v.indexOf('</select>', m.index));
          const opts = [...inner.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)/g)];
          e.options = opts.map((o) => ({ value: unesc(o[1]), text: unesc(o[3]) }));
          const sel = opts.find((o) => o[2]) || opts[0]; e.value = sel ? unesc(sel[1]) : '';
        }
      }
      els['[data-x]'] = mk('x'); els['[data-go]'] = mk('go'); els['.paym-err'] = mk('err');
    },
    get innerHTML() { return this._html; },
    querySelector(sel) { return els[sel] || null; },
  };
  const dlg = { box, closed: false, close() { dlg.closed = true; } };
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const ctx = {
    Array, String, JSON, setTimeout: () => 0,
    tdotPayViewer: (cb) => cb(viewer), payOverlay: () => dlg, payTitle: (t) => '<h3>' + esc(t) + '</h3>', payEsc: esc,
    payTypedName: () => typed, paySaveName() {},
    setMsg: (t, k) => msgs.push([t, k]),
    doAction: (action, value, c, by) => sent.push({ action, value: JSON.parse(value), by }),
  };
  vm.createContext(ctx);
  const pick = (name) => { const i = js.indexOf('function ' + name + '('); assert.ok(i >= 0, name); let depth = 0, j = js.indexOf('{', i); for (; j < js.length; j++) { if (js[j] === '{') depth++; else if (js[j] === '}' && --depth === 0) break; } return js.slice(i, j + 1); };
  vm.runInContext(['csSlotDay', 'openConsultStatusEdit'].map(pick).join('\n'), ctx);
  ctx.openConsultStatusEdit(detail);
  return { box, els, sent, msgs, dlg, go: () => els['[data-go]'].onclick(), err: () => els['.paym-err'].textContent };
}

test('box: offers only the live choices, says Square is not changed, sends only what changed with the name; warns when the day leaves the booked day', () => {
  const detail = { name: 'Test Client', bookingStatus: 'Booked', bookedSlot: '2026-12-29 10:00', consultationHeld: '2026-12-29', statusEdit: { on: true, labels: ['Not Yet', 'Booked', 'Cancelled'] } };
  const b = editBox({ detail, typed: 'Melanie' });
  assert.ok(b.box.innerHTML.includes('This does not move or cancel the booking in Square — change it there too.'));
  assert.deepEqual(b.els['#cs-status'].options.map((o) => o.value), ['Not Yet', 'Booked', 'Cancelled']);
  assert.equal(b.els['#cs-status'].value, 'Booked');
  b.go(); assert.equal(b.err(), 'No change.'); assert.equal(b.sent.length, 0);
  b.els['#cs-held'].value = '2026-12-31'; b.els['#cs-held'].onchange();
  assert.equal(b.els['#cs-slot-warn'].style.display, '', 'the booked-time warning shows');
  b.els['#cs-held'].value = ''; b.go(); assert.match(b.err(), /not cleared/); assert.equal(b.sent.length, 0);
  b.els['#cs-held'].value = '2026-12-31'; b.els['#cs-status'].value = 'Cancelled';
  b.els['#cs-by'].value = ''; b.go(); assert.match(b.err(), /Enter your name/);
  b.els['#cs-by'].value = 'Melanie'; b.go();
  assert.deepEqual(b.sent, [{ action: 'editConsultStatus', value: { bookingStatus: 'Cancelled', consultationHeld: '2026-12-31' }, by: 'Melanie' }]);
  assert.equal(b.dlg.closed, true);
  // a status not offered (Slot Held) is kept unless a choice is made; signed in = the Monday name
  const k = editBox({ detail: { ...detail, bookingStatus: 'Slot Held' }, viewer: { signedIn: true, name: 'Gauri Berde' } });
  assert.equal(k.els['#cs-status'].value, '');
  assert.ok(k.box.innerHTML.includes('Keep as it is (Slot Held)'));
  k.els['#cs-held'].value = '2026-12-30'; k.go();
  assert.deepEqual(k.sent, [{ action: 'editConsultStatus', value: { consultationHeld: '2026-12-30' }, by: 'Gauri Berde' }]);
  // labels unreadable: the box does not open, a plain message instead
  const n = editBox({ detail: { ...detail, statusEdit: { on: true, labels: null } } });
  assert.equal(n.box.innerHTML, ''); assert.match(n.msgs[0][0], /could not be read from Monday/);
});

test('the record\'s answer: statusEdit only while on (with the live choices, or null when unreadable); off = no field, no labels read', async () => {
  const w = world();
  try {
    const off = await withSwitch(null, () => portal.getConsultationDetail('555'));
    assert.ok(!('statusEdit' in off));
    assert.ok(!w.reads.includes('labels'));
    const on = await withSwitch('on', () => portal.getConsultationDetail('555'));
    assert.deepEqual(on.statusEdit, { on: true, labels: ['Not Yet', 'Booked', 'Cancelled'] });
  } finally { w.done(); }
  const w2 = world({ settingsThrows: true });
  try {
    const on = await withSwitch('on', () => portal.getConsultationDetail('555'));
    assert.deepEqual(on.statusEdit, { on: true, labels: null });
  } finally { w2.done(); }
});
