'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertApplied, assertAcknowledged, acceptanceFailures } = require('../../scripts/load-test');

test('load test rejects ignored events and failed acknowledgements', () => {
  assert.doesNotThrow(() => assertApplied({ applied: true }));
  assert.throws(() => assertApplied({ applied: false, reason: 'missing' }), /missing/);
  assert.throws(() => assertApplied(undefined), /invalid result/);
  assert.doesNotThrow(() => assertAcknowledged(true));
  assert.throws(() => assertAcknowledged(false), /acknowledgement failed/);
});

test('load test compares unrounded thresholds and requires fired timers', () => {
  const input = {
    errors: 0, submitted: 56000, targetEvents: 56000, events: 56000,
    achievedRate: 700, p99ms: 10, duration: 80, measuredTimers: 1,
    timerLagS: 5, minThroughput: 700, maxP99: 10, maxTimerLag: 5
  };
  assert.deepEqual(acceptanceFailures(input), []);
  assert.match(acceptanceFailures({ ...input, achievedRate: 699.999 })[0], /throughput/);
  assert.match(acceptanceFailures({ ...input, p99ms: 10.001 })[0], /p99/);
  assert.match(acceptanceFailures({ ...input, measuredTimers: 0 })[0], /not measured/);
  assert.match(acceptanceFailures({ ...input, timerLagS: 5.001 })[0], /timer lag/);
  assert.match(acceptanceFailures({ ...input, events: 55999 })[0], /only/);
});
