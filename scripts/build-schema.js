'use strict';

// Writes resources/schema.json from the schema embedded in resources/definition.js (JRN-DEF-6).
const fs = require('node:fs');
const path = require('node:path');
const { SCHEMA } = require('../resources/definition.js');

const target = path.join(__dirname, '..', 'resources', 'schema.json');
fs.writeFileSync(target, `${JSON.stringify(SCHEMA, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), target)}`);
