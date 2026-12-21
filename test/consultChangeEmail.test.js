'use strict';

// "Change email" on the consultation page (2026-12-21, team ask, option A): a link beside the
// email opens the lead page's Basic details email box (#edit-email). Locked once the lead has a
// case and an email (same rule as the lead page). The lead page only scrolls + focuses — never saves.

const test   = require('node:test');
const assert = require('node:assert/strict');
const vm     = require('vm');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { execFileSync } = require('child_process');

const consult = require('../src/routes/adminConsultation');
const leads   = require('../src/routes/adminLeads');

function scripts(html) {
  const out = []; const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi; let m;
  while ((m = re.exec(html))) if (m[1].trim()) out.push(m[1]);
  return out;
}
function fnSrc(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' not found');
  let depth = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
  throw new Error('unbalanced ' + name);
}

const cHtml = consult.buildDetailHTML('12345', {});
const cJs = scripts(cHtml).join('\n;\n');
const lHtml = leads.buildLeadDetailHTML('12345');
const lJs = scripts(lHtml).join('\n;\n');

function row(d) {
  const ctx = {};
  vm.runInNewContext(fnSrc(cJs, 'escHtml') + '\n' + fnSrc(cJs, 'emailRowHtml') + '\nthis.f=emailRowHtml;', ctx);
  return ctx.f(d);
}

test('every inline script on both pages parses (vm.Script + node --check)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cce-'));
  [...scripts(cHtml), ...scripts(lHtml)].forEach((s, i) => {
    assert.doesNotThrow(() => new vm.Script(s), 'script ' + i);
    const f = path.join(dir, 's' + i + '.js'); fs.writeFileSync(f, s);
    execFileSync(process.execPath, ['--check', f]);
  });
});

test('editable: Change email link to the lead page email box', () => {
  const h = row({ leadId: '987', email: 'a@b.com' });
  assert.match(h, /a@b\.com/);
  assert.match(h, /<a class="edit-email" href="\/admin\/lead\/987#edit-email">Change email<\/a>/);
  assert.doesNotMatch(h, /email-locked/);
  // a lead with no case can still change it
  assert.match(row({ leadId: '987', email: 'a@b.com', clientMasterItemId: '' }), /Change email/);
});

test('locked: lead has a case + an email -> no link, muted note', () => {
  const h = row({ leadId: '987', email: 'a@b.com', clientMasterItemId: '555' });
  assert.doesNotMatch(h, /<a /);
  assert.match(h, /class="email-locked">This lead has a case — the email can no longer be changed here\. Ask an admin to correct it on the case in Monday\./);
});

test('empty email -> Add email (also when the lead has a case)', () => {
  assert.match(row({ leadId: '987', email: '' }), />Add email<\/a>/);
  assert.match(row({ leadId: '987', email: ' ', clientMasterItemId: '555' }), /href="\/admin\/lead\/987#edit-email">Add email/);
});

test('the link carries only the lead id (escaped)', () => {
  const h = row({ leadId: 'x"/<y', email: 'a@b.com' });
  assert.match(h, /href="\/admin\/lead\/x%22%2F%3Cy#edit-email"/);
});

test('consultation page renders the email through emailRowHtml', () => {
  assert.match(cJs, /emailRowHtml\(d\)\+kv\('Phone',d\.phone\)/);
  assert.doesNotMatch(cJs, /kv\('Email',d\.email\)/);
});

test('lead page: #edit-email focuses the email box once, never saves', () => {
  assert.match(lJs, /if\(LEAD_FILES\) LEAD_FILES\.start\(\);[^\n]*\n\s*try\{ goEmailHash\(d\); \}catch\(e\)\{\}/);
  const block = fnSrc(lJs, 'goEmailHash').replace('function goEmailHash(', 'function hashGo(');
  function run(d, hash) {
    const calls = { focus: 0, scroll: 0, replace: 0, fetch: 0 };
    const el = { value: 'a@b.com', focus() { calls.focus++; }, select() {} };
    const card = { scrollIntoView() { calls.scroll++; } };
    const ctx = {
      location: { hash, pathname: '/admin/lead/1', search: '' },
      history: { replaceState() { calls.replace++; } },
      document: { getElementById: (id) => (id === 'bd-email' ? el : id === 'basic-card' ? card : null) },
      fetch() { calls.fetch++; }, doAction() { calls.fetch++; },
    };
    ctx.window = ctx;
    vm.runInNewContext(fnSrc(lJs, 'emailEditable') + '\n' +
      lJs.slice(lJs.indexOf('window.tdotEditEmail='), lJs.indexOf('};', lJs.indexOf('window.tdotEditEmail=')) + 2) + '\n' +
      block + '\nhashGo(D);', Object.assign(ctx, { D: d }));
    return calls;
  }
  const a = run({ email: 'a@b.com' }, '#edit-email');
  assert.equal(a.focus, 1); assert.equal(a.scroll, 1); assert.equal(a.replace, 1); assert.equal(a.fetch, 0);
  const b = run({ email: 'a@b.com', clientMasterItemId: '5' }, '#edit-email');
  assert.equal(b.focus, 0); assert.equal(b.fetch, 0);
  const c = run({ email: 'a@b.com' }, '');
  assert.equal(c.focus, 0); assert.equal(c.replace, 0);
});
