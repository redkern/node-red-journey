'use strict';

// Every requirement ID listed in docs/requirements.md must be referenced in
// source, tests, observability files or the README.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const listed = [...new Set(fs.readFileSync(path.join(root, 'docs/requirements.md'), 'utf8').match(/JRN-[A-Z]+-\d+/g))];
const dirs = ['lib', 'nodes', 'resources', 'test', 'observability', 'scripts'];
const files = ['testing.js', 'README.md', 'package.json'];
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
let corpus = '';
for (const d of dirs) for (const f of walk(path.join(root, d))) if (!f.endsWith('check-req-ids.js')) corpus += fs.readFileSync(f, 'utf8');
for (const f of files) corpus += fs.readFileSync(path.join(root, f), 'utf8');

function referenced(id) {
  if (corpus.includes(id)) return true;
  // ranges such as JRN-DEF-1..6 or "JRN-VER-1/2"
  const [, area, n] = id.match(/^JRN-([A-Z]+)-(\d+)$/);
  const re = new RegExp(`JRN-${area}-(\\d+)(?:\\.\\.|/)(\\d+)`, 'g');
  for (const m of corpus.matchAll(re)) if (Number(n) >= Number(m[1]) && Number(n) <= Number(m[2])) return true;
  return corpus.includes(`JRN-${area}-*`);
}

const missing = listed.filter((id) => !referenced(id));
if (missing.length) {
  console.error(`requirements without references: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`${listed.length} requirement IDs referenced`);
