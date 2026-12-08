'use strict';

// The switch LEADS_GLANCE OFF (the default) leaves every page and answer as it was (Faran's answer 9, 2026-12-08).
// Each page the work touches is built with the switch off and with it on: the off page must be the on page with ONLY the
// switch's own pieces taken out — and the shared pieces every list page carries (the list engine, the Leads spec, the
// Consultations options) carry none of the new code. (At the time of writing the off pages were also checked byte for
// byte against the live build f3064eb — Leads, lead page, Consultations, Retainers, consultation record, Engine Controls
// and the /api/leads rows: all the same.)

const test = require('node:test');
const assert = require('node:assert/strict');

const LFil = require('../src/routes/listFilters');
const LF = require('../src/routes/leadsTableFilters');
const UI = require('../src/routes/leadsGlanceUi');
const S = require('../src/routes/listSpecs');

function withSwitch(v, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'LEADS_GLANCE'), old = process.env.LEADS_GLANCE;
  if (v == null) delete process.env.LEADS_GLANCE; else process.env.LEADS_GLANCE = v;
  try { return fn(); } finally { if (had) process.env.LEADS_GLANCE = old; else delete process.env.LEADS_GLANCE; }
}
/** Take `piece` out of `html` exactly once (it must be there exactly once). */
function cut(html, piece, label) {
  assert.equal(html.split(piece).length, 2, 'exactly once: ' + label);
  return html.replace(piece, () => '');
}
function swap(html, from, to, label) {
  assert.equal(html.split(from).length, 2, 'exactly once: ' + label);
  return html.replace(from, () => to);
}
const NEW_WORDS = ['LeadsGlance', 'lg-strip', 'leadsGlanceFlags', 'leadsTableGlanceSpec', 'noOutcome', 'expiredRecent', 'noTest', 'listShow',
  'consultInitial', 'consultListOptsWithInitial', 'consultListSpecWithTest', 'consultGlanceFlags', 'glanceWindow', 'leadsTableGlanceOpts',
  'leads-glance-line', 'urgent leads first'];

test('switch off: the shared list engine and the injected Leads / Consultations pieces carry none of the new code', () => {
  for (const [name, src] of [['listTableUi', LFil.listTableUi.toString()], ['listCore', LFil.listCore.toString()],
    ['leadsTableSpec', LF.leadsTableSpec.toString()], ['leadsTableOpts', LF.leadsTableOpts.toString()],
    ['consultListOpts', S.consultListOpts.toString()], ['consultListSpec', S.consultListSpec.toString()]]) {
    for (const w of NEW_WORDS.concat(['show:', 'glance', 'initial'])) {
      if (w === 'initial' && name !== 'consultListOpts') continue;   // other lists have their own initial (Client Master, Retainers)
      assert.ok(!src.includes(w), `${name} carries "${w}"`);
    }
  }
  assert.equal(LF.leadsTableScript(), LFil.listTableScript(LF.leadsTableSpec, LF.leadsTableOpts), 'the Leads list script is the one it always was');
  assert.deepEqual(Object.keys(LF.leadsTableCore().FLAGS), ['urgent']);
});

test('switch off: the Leads page is the on page without the strip, its CSS and script, the urgent-first hook and the box filters', () => {
  const build = () => require('../src/routes/adminLeads').buildLeadsQueueHTML();
  const offs = [undefined, 'off', 'OFF', 'yes', 'true', ''].map((v) => withSwitch(v, build));
  for (const o of offs) assert.equal(o, offs[0], 'anything but "on" is off');
  const off = offs[0], on = withSwitch('on', build);
  for (const w of NEW_WORDS) assert.ok(!off.includes(w), 'off page carries ' + w);
  let x = on;
  x = cut(x, UI.LEADS_GLANCE_CSS, 'the CSS');
  x = cut(x, '\n' + UI.leadsGlanceHtml(), 'the strip');
  x = swap(x, '— urgent leads first, then newest first, in tabs', '— newest first, in tabs', 'the page sentence');
  x = cut(x, "\n  if(window.LeadsGlance){ rows=LeadsGlance.order(rows||[],h); LeadsGlance.render(st); }   /* urgent leads first under the normal order; the boxes' pressed look */", 'the renderRows hook');
  x = cut(x, '\n     if(window.LeadsGlance) LeadsGlance.setData(d.glance);   /* the numbers above the list (missing = none; null = could not be worked out) */', 'the load hook');
  x = cut(x, '\n<script>' + UI.leadsGlanceScript() + '</script>', 'the strip script');
  x = swap(x, LF.leadsTableScript({ glance: true }), LF.leadsTableScript(), 'the list script');
  assert.equal(x, off, 'nothing else differs');
});

test('switch off: the Consultations page has no ?list= link reading; on, only that and the "Test records hidden" filter are added', () => {
  const build = () => require('../src/routes/adminConsultation').buildQueueHTML();
  const off = withSwitch(undefined, build), off2 = withSwitch('off', build), on = withSwitch('on', build);
  assert.equal(off, off2);
  for (const w of NEW_WORDS) assert.ok(!off.includes(w), 'off page carries ' + w);
  const fn = on.match(/\n\/\* A link from the Leads page box "Consultations this week"[\s\S]*?\n  return true;\n\}\n/);
  assert.ok(fn, 'on: consultInitial is there');
  let x = cut(on, fn[0], 'consultInitial');
  const optsOn = x.match(/\(function consultListOptsWithInitial\(ctx\) \{ var o = \([\s\S]*?\)\(ctx\); o\.initial = ctx && ctx\.initial; return o; \}\)/);
  assert.ok(optsOn, 'on: the options with the link reading');
  x = swap(x, optsOn[0], S.consultListOpts.toString(), 'the options');
  const specOn = '(function consultListSpecWithTest(ctx) { return (' + require('../src/routes/adminConsultation').consultGlanceFlags.toString() + ')((' + S.consultListSpec.toString() + ')(ctx)); })';
  x = swap(x, specOn, S.consultListSpec.toString(), 'the spec with "Test records hidden"');
  x = swap(x, '{ onChange: consultOnChange, initial: consultInitial }', '{ onChange: consultOnChange }', 'the page ctx');
  assert.equal(x, off, 'nothing else differs');
});

test('the switch does not touch the lead page, the Retainers page or the consultation record at all', () => {
  const L = require('../src/routes/adminLeads'), Cn = require('../src/routes/adminConsultation');
  for (const [name, build] of [['lead page', () => L.buildLeadDetailHTML('12345')], ['Retainers', () => Cn.buildRetainersHTML()],
    ['consultation record', () => Cn.buildDetailHTML('12345', {})]]) {
    assert.equal(withSwitch('on', build), withSwitch(undefined, build), name);
  }
});
