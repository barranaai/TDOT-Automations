'use strict';
// Every helper the Leads page's browser code calls must be sent to the browser.
// 12-22: lppPrefOpts was written but left off the panel's RUNTIME list, so every lead panel showed
// "This lead could not be shown. Try again." This test reads all the page's UI modules and fails if a
// top-level function one of them defines is called by sent code but is not itself sent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'src', 'routes');
const files = fs.readdirSync(dir).filter((f) => /^leadsPortal\w*Ui\.js$/.test(f));

test('every function the Leads page browser code calls is sent with it', () => {
  const sent = new Map();      // name -> source
  const defined = new Set();   // top-level functions written in these files
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/^function (\w+)\s*\(/gm)) defined.add(m[1]);
    const mod = require(path.join(dir, f));
    for (const v of Object.values(mod)) {
      if (!Array.isArray(v)) continue;
      for (const fn of v) if (typeof fn === 'function' && fn.name) sent.set(fn.name, fn.toString());
    }
  }
  assert.ok(sent.size > 50, 'the sent lists were found');
  const missing = [];
  for (const [name, src] of sent) {
    for (const m of src.matchAll(/(?<![\w.$])([A-Za-z_]\w*)\s*\(/g)) {
      const callee = m[1];
      if (callee !== name && defined.has(callee) && !sent.has(callee)) missing.push(`${name} calls ${callee}`);
    }
  }
  assert.deepStrictEqual([...new Set(missing)], []);
});
