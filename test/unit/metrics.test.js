'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRegistry, CONTENT_TYPE } = require('../../lib/metrics.js');
const { createRate, compact } = require('../../lib/rates.js');

test('JRN-MET-1: Prometheus text 0.0.4 with bounded labels', () => {
  const r = createRegistry();
  r.inc('redkern_journey_transitions_total', { def: 'd', from: 'a', to: 'b', trigger: 'event:x' });
  r.inc('redkern_journey_transitions_total', { def: 'd', from: 'a', to: 'b', trigger: 'event:x' });
  r.set('redkern_journey_active', { def: 'd', state: 'a' }, 5);
  r.resetGauge('redkern_journey_active', 'd');
  r.set('redkern_journey_active', { def: 'd', state: 'b' }, 1);
  const text = r.render();
  assert.match(text, /# TYPE redkern_journey_transitions_total counter/);
  assert.match(text, /redkern_journey_transitions_total\{def="d",from="a",to="b",trigger="event:x"\} 2/);
  assert.doesNotMatch(text, /state="a"/);
  assert.match(text, /redkern_journey_active\{def="d",state="b"\} 1/);
  assert.match(CONTENT_TYPE, /version=0\.0\.4/);
});

test('JRN-UI-4: rates and compact numbers for status texts', () => {
  let now = 0;
  const rate = createRate({ now: () => now });
  rate.add(3);
  now = 30 * 60000;
  rate.add(2);
  assert.equal(rate.sum(60), 5);
  now = 89 * 60000;
  assert.equal(rate.sum(60), 2);
  assert.equal(compact(9800), '9.8k');
  assert.equal(compact(1200000), '1.2M');
  assert.equal(compact(41), '41');
});
