'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Node-RED catalog can read each journey palette color', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../nodes/journey.html'), 'utf8');
  for (const type of ['def', 'enroll', 'event', 'exit', 'query', 'actions']) {
    assert.match(html, new RegExp(`registerType\\('redkern-journey-${type}', \\{\\s*category: [^,]+,\\s*color: '#E2B6E6'`));
  }
});
