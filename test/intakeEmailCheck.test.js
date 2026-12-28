'use strict';
/**
 * One intake form could stop the whole app with PLAIN field names too: the email answer.
 *
 * The intake form checked the email with the pattern /^[^\s@]+@[^\s@]+\.[^\s@]+$/. On a long answer made of dots
 * ("a@" + dots + a blank) that pattern does not come back quickly: 7 seconds for one 64 KB answer (the form's own
 * limit per field), and — because a field sent many times arrives as a list, which is joined into one text of up to
 * 6.4 MB before the check — hours for one 6.5 MB form. For that long the app answered NOBODY (one process serves
 * everyone), on a public form with no sign-in.
 *
 * Now the same question is answered in one pass (emailShaped in src/services/intakeFormService.js). It gives the
 * pattern's answer for EVERY text — test 1 holds the two side by side — so no form is answered differently.
 *
 * Offline; nothing outside is reached (a form with a wrong email is refused before any service is called). The slow
 * forms run in a CHILD process this file starts, watches and stops: on the code before the fix test 2 FAILS by its
 * time limit and never hangs the run. Every name below is made up.
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHILD_ENV = 'INTAKE_EMAIL_CHECK_CHILD';   // set → this file is the child that does the slow work, not the tests
const ANSWER_MS = 5000;                          // the fixed code needs a few ms; the old one 7 s, or hours

const FIELD = 65535;                             // the longest text the intake form's reader lets one field carry
const SLOW_ONE = 'a@' + '.'.repeat(FIELD - 3) + ' ';
// The email field sent 99 times (the reader allows 120 fields): a list, joined with commas before the check.
const SLOW_MANY = ['a@' + '.'.repeat(FIELD - 2), ...Array.from({ length: 97 }, () => '.'.repeat(FIELD)), '.'.repeat(FIELD - 1) + ' '];

if (process.env[CHILD_ENV]) child();
else tests();

function child() {
  process.stdin.on('end', () => process.exit(0));   // the test process is gone
  process.stdin.resume();
  console.log = console.warn = console.error = () => {};
  const intake = require('../src/services/intakeFormService');
  (async () => {
    const out = {};
    for (const [name, email] of [['short', 'not an email'], ['one', SLOW_ONE], ['many', SLOW_MANY]]) {
      const t0 = process.hrtime.bigint();
      const errors = intake.validateIntake({ email });
      const page = await intake.processIntakeSubmission({ email }, {});
      out[name] = { ms: Number(process.hrtime.bigint() - t0) / 1e6, emailRefused: errors.includes('A valid email address is required.'), ok: page.ok, html: page.html };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  })();
}

function tests() {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const { spawn } = require('child_process');
  const intake = require('../src/services/intakeFormService');

  const PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;   // the check as it was — only ever run here on SHORT texts

  test('1. the one-pass email check gives the old pattern\'s answer for every text', () => {
    const chars = ['a', '@', '.', ' ', '\n', '\t', '\u00a0', '\u2028', '\ufeff', '\u00e9', '\ud83d', ','];
    let compared = 0;
    (function every(s, depth) {
      compared++;
      if (PATTERN.test(s) !== intake.emailShaped(s)) assert.fail(`different answer for ${JSON.stringify(s)}`);
      if (depth === 5) return;
      for (const c of chars) every(s + c, depth + 1);
    })('', 0);
    assert.equal(compared, 271453, 'every text up to 5 long over 12 characters');
    (function every(s, depth) {
      if (depth >= 6) { compared++; if (PATTERN.test(s) !== intake.emailShaped(s)) assert.fail(`different answer for ${JSON.stringify(s)}`); }
      if (depth === 9) return;
      for (const c of ['a', '@', '.', ' ']) every(s + c, depth + 1);
    })('', 0);
    // What the form really hands over: String(value || '') — a name sent twice is a list.
    const shapes = [undefined, null, '', 0, 'made.up.person@example.invalid', ['a@b.c'], ['a@b', '.c'], ['a@b.c', 'd'], ['a', '@b.c'], { a: 1 },
      'a@b.c', 'a@b..c', 'a@.b', 'a@b.', '@b.c', 'a@@b.c', 'a@b.c ', ' a@b.c', 'a@b.c\n', 'a@b', 'a.b@c', 'a@b.c.d', 'a@..', 'a@...', 'a@b.\u00e9'];
    for (const v of shapes) {
      const s = String(v || '');
      assert.equal(intake.emailShaped(s), PATTERN.test(s), `the same for ${JSON.stringify(s)}`);
      assert.equal(intake.validateIntake({ email: v }).includes('A valid email address is required.'), !PATTERN.test(s), `and through the form check for ${JSON.stringify(v)}`);
    }
  });

  test('2. a long email answer made of dots is refused at once — one field of 64 KB, and the field sent 99 times', async () => {
    const env = { ...process.env, [CHILD_ENV]: '1' };
    delete env.NODE_TEST_CONTEXT;
    const kid = spawn(process.execPath, ['--require', path.join(ROOT, 'test/helpers/noNetwork.js'), __filename], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    kid.stdout.on('data', (d) => { text += d; });
    const t0 = Date.now();
    const ended = await new Promise((resolve) => {
      const timer = setTimeout(() => { kid.kill('SIGKILL'); resolve('killed'); }, ANSWER_MS);
      kid.on('exit', () => { clearTimeout(timer); resolve('exited'); });
    });
    try { kid.stdin.destroy(); } catch (_) { /* gone */ }
    assert.equal(ended, 'exited', `the check came back (it was stopped after ${ANSWER_MS} ms: the app would have answered nobody for that long)`);
    assert.ok(Date.now() - t0 < ANSWER_MS);
    const out = JSON.parse(text);
    for (const name of ['short', 'one', 'many']) {
      assert.equal(out[name].emailRefused, true, `${name}: the email is refused`);
      assert.equal(out[name].ok, false, `${name}: the form is refused`);
      assert.equal(out[name].html, out.short.html, `${name}: with the page any wrong email gets`);
      assert.ok(out[name].ms < 1000, `${name}: at once (${Math.round(out[name].ms)} ms)`);
    }
    assert.match(out.short.html, /A valid email address is required\./);
  });
}
