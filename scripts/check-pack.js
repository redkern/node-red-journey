'use strict';

// The tarball contains only whitelisted runtime files and every node file the
// package.json "node-red" section points to.
const { execSync } = require('node:child_process');
const pkg = require('../package.json');

const out = JSON.parse(execSync('npm pack --dry-run --json', { encoding: 'utf8' }));
const files = out[0].files.map((f) => f.path);
const allowed = /^(lib\/|nodes\/|resources\/|icons\/|examples\/|observability\/|testing\.js$|README\.md$|CHANGELOG\.md$|SECURITY\.md$|LICENSE$|package\.json$)/;
const unexpected = files.filter((f) => !allowed.test(f));
const missing = Object.values(pkg['node-red'].nodes).flatMap((f) => [f, f.replace(/\.js$/, '.html')]).filter((f) => !files.includes(f));
for (const f of ['resources/definition.js', 'resources/diagram.js', 'resources/schema.json']) if (!files.includes(f)) missing.push(f);
if (!pkg.keywords.includes('node-red')) missing.push('keyword node-red');
if (unexpected.length || missing.length) {
  console.error(JSON.stringify({ unexpected, missing }, null, 2));
  process.exit(1);
}
console.log(`pack ok: ${files.length} files, ${out[0].size} bytes`);
