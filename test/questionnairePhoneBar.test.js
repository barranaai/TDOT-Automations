'use strict';

/**
 * The questionnaire's bottom bar on a phone (2026-12-01).
 *
 * The bar (progress · lock hint · Save Progress · Submit Questionnaire) was
 * one unbreakable row that needs about 890 px. On a phone the two buttons
 * sat off the right edge and could not be reached. The fix is serve-time
 * only: a max-width media query that lets the bar wrap, and a small script
 * that keeps the page's bottom padding equal to the bar's real height.
 *
 * No browser here — these checks pin what can be checked without one: the
 * rules are emitted on EVERY form file, they only apply below 1000 px, the
 * wide-screen rules are untouched, the emitted script parses, and the height
 * script does its job against a stand-in page.
 */

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('node:vm');
const fs     = require('node:fs');
const path   = require('node:path');

const svc = require('../src/services/htmlQuestionnaireService');
const { TOOLBAR_NARROW_CSS, TOOLBAR_SPACE_JS, TOOLBAR_NARROW_MAX_PX } = svc;

const FORMS_DIR = path.join(__dirname, '..', 'Questionnair Documents');
const FORM_FILES = fs.readdirSync(FORMS_DIR).filter((f) => f.endsWith('.html')).sort();

function page(formFile, extra) {
  return svc.buildFormPage(Object.assign({
    formFile, caseRef: '2026-XX-000', token: 'made-up', formKey: 'q-made-up', formTitle: 'Made-up form',
    hasAdditionalForm: false, overviewUrl: '', memberLabel: '', members: [], allowedMemberTypes: [],
  }, extra || {}));
}
/* The injected block = everything after the server's marker comment. */
function injected(html) {
  const i = html.indexOf('<!-- TDOT Dynamic Questionnaire — injected by server -->');
  assert.ok(i !== -1, 'the injected block is there');
  return html.slice(i);
}
function injectedStyle(html) { return (injected(html).match(/<style>([\s\S]*?)<\/style>/) || [])[1] || ''; }
function injectedScript(html) { return (injected(html).match(/<script>([\s\S]*?)<\/script>/) || [])[1] || ''; }

test('phone bar: the narrow-screen rules exist, sit inside a max-width query below 1000 px, and let the bar and its texts wrap', () => {
  assert.equal(TOOLBAR_NARROW_MAX_PX, 999, 'from 1000 px up nothing changes');
  assert.ok(TOOLBAR_NARROW_CSS.startsWith('@media screen and (max-width: 999px) {'), 'every rule is inside the narrow query');
  // every top-level block of the constant is a max-width media query — nothing leaks to wide screens
  const tops = TOOLBAR_NARROW_CSS.split('\n').filter((l) => /^\S/.test(l) && l !== '}');
  assert.ok(tops.length >= 1 && tops.every((l) => /^@media screen and \(max-width: \d+px\)(?: and \(max-height: \d+px\))? \{$/.test(l)), 'only screen max-width media queries at the top level (never on paper): ' + tops.join(' / '));
  for (const l of tops) assert.ok(Number(l.match(/(\d+)px/)[1]) <= 999, l);

  assert.match(TOOLBAR_NARROW_CSS, /#tdot-toolbar \{[^}]*flex-wrap: wrap;/, 'the bar wraps');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-actions \{[^}]*flex-wrap: wrap;/, 'the button group wraps');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-progress \{[^}]*white-space: normal;/, 'the progress text may wrap');
  assert.match(TOOLBAR_NARROW_CSS, /\.tdot-gate-hint \{[^}]*white-space: normal;/, 'the lock hint may wrap');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-saved-msg \{[^}]*min-width: 0;/, 'the saved/failed message may shrink and wrap');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-toolbar \.tdot-btn \{[^}]*min-height: 44px;/, 'both buttons are at least 44 px tall');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-btns \{ display: flex;[^}]*flex: 0 0 auto;/, 'the two buttons stay together and are never squeezed out');
  assert.match(TOOLBAR_NARROW_CSS, /env\(safe-area-inset-bottom, 0px\)/, 'the bar respects the phone safe area at the bottom');
  assert.match(TOOLBAR_NARROW_CSS, /body \{ padding-bottom: calc\(var\(--tdot-bar-h, \d+px\) \+ \d+px\) !important; \}/, 'the page padding follows the bar height');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-stale-edition-banner, #tdot-load-failed-banner \{ flex-wrap: wrap !important; \}/, 'the "form was updated" bar wraps');

  // the other narrow rules — each one pinned, so an edit cannot drop it unnoticed
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-saved-msg:empty, #tdot-gate-hint:empty \{ display: none; \}/, 'an empty message or hint takes no room');
  assert.match(TOOLBAR_NARROW_CSS, /html \{ scroll-padding-bottom: calc\(var\(--tdot-bar-h, \d+px\) \+ \d+px\); \}/, 'a box scrolled into view stops above the bar');
  assert.match(TOOLBAR_NARROW_CSS, /\.mm-toast \{ bottom: calc\(var\(--tdot-bar-h, \d+px\) \+ \d+px\);[^}]*max-width: calc\(100vw - 32px\);/, 'the family toast sits above the taller bar');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-stale-edition-banner > div:first-child, #tdot-load-failed-banner > div:nth-child\(2\) \{ flex: 1 1 200px; min-width: 0; \}/, 'the yellow bar text may shrink and wrap');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-stale-edition-banner > button, #tdot-load-failed-banner > button \{ margin-left: 0 !important; min-height: 44px; \}/, 'Reload now / Refresh now is at least 44 px tall');

  assert.match(TOOLBAR_NARROW_CSS, /#tdot-toolbar \{[^}]*\n    padding: 8px 12px;\n    padding-left: max\(12px, env\(safe-area-inset-left, 0px\)\);\n    padding-right: max\(12px, env\(safe-area-inset-right, 0px\)\);/, 'narrow side padding, clear of a notch');
  assert.match(TOOLBAR_NARROW_CSS, /#tdot-toolbar > div:first-child \{ flex: 1 1 auto; min-width: 0; \}/, 'the progress side may shrink');

  // the phone-only block (600 px and below): the two buttons share the row, so both fit at 320 px
  const blocks = TOOLBAR_NARROW_CSS.split(/\n(?=@media )/);
  assert.equal(blocks.length, 3, 'three blocks: narrow, phone, short phone');
  assert.ok(blocks[1].startsWith('@media screen and (max-width: 600px) {'), 'the phone block is there');
  assert.match(blocks[1], /#tdot-btns \{ flex: 1 1 100%; \}/, 'on a phone the button row takes the full width');
  assert.match(blocks[1], /#tdot-toolbar \.tdot-btn \{ flex: 1 1 0; min-width: 0; white-space: normal;/, 'on a phone the two buttons share the row and their words may wrap');
  assert.match(blocks[1], /#tdot-saved-msg, \.tdot-gate-hint \{ flex: 1 1 100%; text-align: left; \}/, 'on a phone the message and the hint get a row of their own');
  // a very short phone-width window: the yellow bars scroll with the page instead of stacking with the bottom bar
  assert.ok(blocks[2].startsWith('@media screen and (max-width: 600px) and (max-height: 420px) {'), 'the short-phone block is there');
  assert.match(blocks[2], /#tdot-stale-edition-banner, #tdot-load-failed-banner \{ position: static !important; \}/, 'the yellow bars do not stick on a very short window');
  // every block is screen-only: a printed page (always under 1000 px wide) keeps the old bar
  for (const b of blocks) assert.ok(b.startsWith('@media screen and (max-width: '), 'screen only — ' + b.split('\n')[0]);
  assert.ok(!/@media \(/.test(TOOLBAR_NARROW_CSS), 'no query without "screen"');

  assert.ok(!TOOLBAR_NARROW_CSS.includes('\\') && !TOOLBAR_NARROW_CSS.includes('`') && !TOOLBAR_NARROW_CSS.includes('${'), 'safe inside the template literal');
  assert.ok(!TOOLBAR_SPACE_JS.includes('\\') && !TOOLBAR_SPACE_JS.includes('`') && !TOOLBAR_SPACE_JS.includes('${'), 'the script too');
});

test('phone bar: EVERY form file is served with the narrow rules and the height script; the wide-screen rules are the old ones, word for word; the script parses', () => {
  assert.ok(FORM_FILES.length >= 20, 'the form files are found (' + FORM_FILES.length + ')');
  const OLD_WIDE = [
    '#tdot-toolbar {\n  position: fixed; bottom: 0; left: 0; right: 0;\n  background: #0B1D32; color: #fff;\n  display: flex; align-items: center; justify-content: space-between;\n  padding: 10px 24px; z-index: 9999;\n  box-shadow: 0 -3px 16px rgba(0,0,0,0.25);\n  border-top: 3px solid #C9A84C;\n  font-family: \'Segoe UI\', Arial, sans-serif; font-size: 13px;\n  gap: 12px;\n}',
    '#tdot-progress { color: rgba(255,255,255,0.75); white-space: nowrap; }',
    '#tdot-actions  { display: flex; gap: 10px; align-items: center; flex-shrink: 0; }',
    '#tdot-saved-msg { font-size: 12px; color: #C9A84C; min-width: 100px; text-align: right; }',
    '.tdot-gate-hint { font-size: 11px; color: #FCD34D; font-weight: 500; white-space: nowrap; padding-right: 4px; letter-spacing: 0.01em; }',
    '.tdot-btn {\n  padding: 7px 16px; border: none; border-radius: 6px;\n  font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;\n  transition: background 0.15s;\n}',
    'body { padding-bottom: 68px !important; background: #FAF8F4 !important; }',
  ];
  for (const f of FORM_FILES) {
    for (const extra of [null, { members: [{ key: 'primary', type: 'Primary Applicant', label: 'Primary Applicant' }, { key: 'spouse', type: 'Spouse', label: 'Spouse' }], allowedMemberTypes: ['Spouse'] }]) {
      const html = page(f, extra);
      const css = injectedStyle(html), js = injectedScript(html);
      assert.ok(css.includes(TOOLBAR_NARROW_CSS), f + ': the narrow rules are emitted');
      for (const rule of OLD_WIDE) assert.ok(css.includes(rule), f + ': wide rule unchanged — ' + rule.slice(0, 40));
      // the narrow rules come AFTER every base rule they override (same weight → the later one wins)
      const at = css.indexOf(TOOLBAR_NARROW_CSS);
      for (const rule of OLD_WIDE) assert.ok(css.indexOf(rule) < at, f + ': narrow rules after — ' + rule.slice(0, 40));
      const base = css.replace(TOOLBAR_NARROW_CSS, '');
      if (extra) assert.ok(base.includes('.mm-toast {'), f + ': a family page has the toast rule');
      if (base.includes('.mm-toast {')) assert.ok(css.indexOf('.mm-toast {') < at, f + ': narrow rules after the toast rule');
      // outside the narrow block nothing reads the height variable
      assert.ok(!css.replace(TOOLBAR_NARROW_CSS, '').includes('--tdot-bar-h'), f + ': the variable is only read on narrow screens');

      assert.ok(js.includes('function syncToolbarSpace()') && js.includes('function watchToolbarSpace()'), f + ': the height script is emitted');
      const made = js.indexOf('    createToolbar();'), watch = js.indexOf('    watchToolbarSpace();');
      assert.ok(made !== -1 && watch > made, f + ': the bar is watched right after it is made');
      try { new vm.Script(js); } catch (err) { assert.fail(f + ': the emitted script does not parse — ' + err.message); }
      // labels, wording and handlers of the bar are the old ones
      assert.ok(css.includes('#tdot-btns { display: contents; }') && css.indexOf('#tdot-btns { display: contents; }') < at, f + ': on wide screens the button group makes no box');
      assert.match(js, /'<span id="tdot-btns">' \+\s+'<button class="tdot-btn tdot-btn-save"[^\n]*\n(?:\s*\/\*[\s\S]*?\*\/\s*\n)?\s*'<button class="tdot-btn tdot-btn-submit"[^\n]*\n\s*'<\/span>' \+/, f + ': the two buttons sit together in one group');
      assert.ok(js.includes('onclick="tdotSave()">💾 Save Progress</button>'), f + ': Save label');
      assert.ok(js.includes('onclick="tdotSubmit()" disabled>✅ Submit Questionnaire</button>'), f + ': Submit label');
    }
  }
});

test('phone bar: no form file has rules of its own for the bar (the fix does not depend on any form)', () => {
  for (const f of FORM_FILES) {
    const src = fs.readFileSync(path.join(FORMS_DIR, f), 'utf8');
    assert.ok(!/tdot-toolbar|tdot-actions|tdot-btn|--tdot-bar-h/.test(src), f);
  }
});

/* A stand-in page: just enough for the height script to run. */
function standIn({ height, withObserver = true, withBar = true, narrow = () => true, withMatchMedia = true }) {
  const props = {}, listeners = {}, observed = [], timers = [], asked = [];
  const bar = { getBoundingClientRect: () => ({ height: typeof height === 'function' ? height() : height }) };
  const sandbox = {
    document: {
      getElementById: (id) => (id === 'tdot-toolbar' && withBar ? bar : null),
      documentElement: { style: { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } } },
    },
    window: Object.assign({ addEventListener: (ev, fn) => { listeners[ev] = fn; } },
      withMatchMedia ? { matchMedia: (q) => { asked.push(q); return { matches: narrow() }; } } : {}),
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return 1; },
    Math,
  };
  if (withObserver) sandbox.ResizeObserver = function (cb) { this.observe = (el) => observed.push({ el, cb }); };
  vm.createContext(sandbox);
  vm.runInContext(TOOLBAR_SPACE_JS, sandbox);
  return { sandbox, props, listeners, observed, timers, bar, asked };
}

test('phone bar: the height script writes the bar\'s real height, follows it when it changes, and never throws', () => {
  let h = 132.4;
  const a = standIn({ height: () => h });
  vm.runInContext('watchToolbarSpace()', a.sandbox);
  assert.equal(a.props['--tdot-bar-h'], '133px', 'rounded up, so the padding is never short');
  assert.equal(a.observed.length, 1, 'the bar is watched for size changes');
  assert.equal(a.observed[0].el, a.bar);
  h = 96; a.observed[0].cb();
  assert.equal(a.props['--tdot-bar-h'], '96px', 'follows the bar when it gets shorter');
  h = 171; a.listeners.resize();
  assert.equal(a.props['--tdot-bar-h'], '171px', 'follows a window resize');
  assert.equal(typeof a.listeners.orientationchange, 'function', 'and a turned phone');
  assert.equal(a.timers.length, 0, 'no polling when the browser can watch sizes');
  assert.ok(a.asked.length > 0 && a.asked.every((q) => q === '(max-width: 999px)'), 'asks the same width as the style rule');

  // wide screen: the variable is not set at all; crossing the line sets it / takes it away again
  let isNarrow = false;
  const w = standIn({ height: 60, narrow: () => isNarrow });
  vm.runInContext('watchToolbarSpace()', w.sandbox);
  assert.equal(w.props['--tdot-bar-h'], undefined, 'nothing set on a wide screen');
  isNarrow = true; w.listeners.resize();
  assert.equal(w.props['--tdot-bar-h'], '60px', 'set when the window gets narrow');
  isNarrow = false; w.listeners.resize();
  assert.equal(w.props['--tdot-bar-h'], undefined, 'taken away when it gets wide again');
  // a browser that cannot answer the width question: the height is still written (it is only read when narrow)
  const nm = standIn({ height: 77, withMatchMedia: false });
  vm.runInContext('watchToolbarSpace()', nm.sandbox);
  assert.equal(nm.props['--tdot-bar-h'], '77px');

  // an older browser without ResizeObserver: a slow poll instead
  const b = standIn({ height: 120, withObserver: false });
  vm.runInContext('watchToolbarSpace()', b.sandbox);
  assert.equal(b.props['--tdot-bar-h'], '120px');
  assert.equal(b.timers.length, 1);

  // a zero height (bar not laid out) is not written — the CSS fallback stays
  const c = standIn({ height: 0 });
  vm.runInContext('watchToolbarSpace()', c.sandbox);
  assert.equal(c.props['--tdot-bar-h'], undefined);

  // no bar at all, and a page with no layout: nothing thrown
  const d = standIn({ height: 100, withBar: false });
  assert.doesNotThrow(() => vm.runInContext('watchToolbarSpace()', d.sandbox));
  assert.equal(d.props['--tdot-bar-h'], undefined);
  const e = {}; vm.createContext(e); vm.runInContext(TOOLBAR_SPACE_JS, e);
  assert.doesNotThrow(() => vm.runInContext('watchToolbarSpace(); syncToolbarSpace();', e));
});

test('phone bar: the staff review page has its own bar at the top and is left alone', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'htmlQuestionnaireService.js'), 'utf8');
  const a = src.indexOf('function buildReviewInjectionScript('), b = src.indexOf('function buildReviewPage', a);
  assert.ok(a !== -1);
  const review = src.slice(a, b === -1 ? a + 60000 : b);
  assert.ok(review.includes('#tdot-review-bar {') && !review.includes('TOOLBAR_NARROW_CSS') && !review.includes("'tdot-toolbar'"), 'the review engine does not use the client bar');
});
