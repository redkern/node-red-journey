'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');
const journeyNodes = require('../../nodes/journey.js');
const { startRedis } = require('./redis-helper.js');
const { onboarding } = require('../unit/fixtures.js');

helper.init(require.resolve('node-red'));

let redis;
test.before(async () => {
  redis = await startRedis();
  await new Promise((resolve) => helper.startServer(resolve));
});
test.after(async () => {
  await new Promise((resolve) => helper.stopServer(resolve));
  await redis.stop();
});
test.afterEach(async () => { await helper.unload(); });

function defNode(definition, extra = {}) {
  return {
    id: 'journeydef0001', type: 'redkern-journey-def', definition: JSON.stringify(definition), previous: '[]',
    redisMode: 'standalone', redisHost: redis.host, redisPort: redis.port, redisDb: 0, ...extra
  };
}

function waitFor(predicate, ms = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); } else if (Date.now() - started > ms) { clearInterval(timer); reject(new Error('timeout')); }
    }, 20);
  });
}

function statusOf(node) {
  const calls = [];
  const original = node.status.bind(node);
  node.status = (s) => { calls.push(s); return original(s); };
  return calls;
}

test('flow: enroll -> actions output by name -> event applied/ignored -> query', async () => {
  const def = onboarding();
  def.id = 'flow-test';
  const flow = [
    defNode(def),
    { id: 'enroll', type: 'redkern-journey-enroll', def: 'journeydef0001', entityId: 'payload.driverId', entityIdType: 'msg', wires: [['enrolled']] },
    { id: 'event', type: 'redkern-journey-event', def: 'journeydef0001', entityId: 'payload.driverId', entityIdType: 'msg', event: 'topic', eventType: 'msg', wires: [['applied'], ['ignored']] },
    { id: 'actions', type: 'redkern-journey-actions', def: 'journeydef0001', actionNames: ['welcome_push', 'reminder_sms', 'give_bonus'], outputs: 4, pollMs: 20, wires: [['push'], ['sms'], ['bonus'], ['transitions']] },
    { id: 'query', type: 'redkern-journey-query', def: 'journeydef0001', entityId: 'payload.driverId', entityIdType: 'msg', wires: [['queried']] },
    ...['enrolled', 'applied', 'ignored', 'push', 'sms', 'bonus', 'transitions', 'queried'].map((id) => ({ id, type: 'helper' }))
  ];
  await helper.load(journeyNodes, flow);
  const got = {};
  for (const id of ['enrolled', 'applied', 'ignored', 'push', 'sms', 'bonus', 'transitions', 'queried']) {
    got[id] = [];
    helper.getNode(id).on('input', (msg) => got[id].push(msg));
  }
  helper.getNode('enroll').receive({ payload: { driverId: 'drv-1', city: 'kyiv' }, traceparent: '00-abc-def-01' });
  await waitFor(() => got.enrolled.length === 1 && got.push.length === 1);
  assert.equal(got.enrolled[0].redkern.journey.result, 'enrolled');
  const push = got.push[0];
  assert.equal(push.topic, 'welcome_push');
  assert.equal(push.payload.event.city, 'kyiv');
  assert.equal(push.traceparent, '00-abc-def-01', 'trace restored on the action');
  assert.equal(push.redkern.journey.action, 'welcome_push');
  assert.ok(push.redkern.journey.transitionId);

  helper.getNode('event').receive({ topic: 'unknown', payload: { driverId: 'drv-1' } });
  helper.getNode('event').receive({ topic: 'trip_completed', payload: { driverId: 'drv-1', ts: 1 } });
  await waitFor(() => got.applied.length === 1 && got.ignored.length === 1 && got.bonus.length === 1);
  assert.equal(got.ignored[0].redkern.journey.reason, 'no_transition');
  assert.equal(got.applied[0].redkern.journey.to, 'activated');
  await waitFor(() => got.transitions.length === 2);
  assert.deepEqual(got.transitions.map((m) => m.payload.trigger).sort(), ['enroll', 'event:trip_completed']);

  helper.getNode('query').receive({ payload: { driverId: 'drv-1' } });
  await waitFor(() => got.queried.length === 1);
  assert.equal(got.queried[0].payload.final, 'activated');
});

test('JRN-DEF-6: invalid definition -> nodes do not start, red status', async () => {
  const def = onboarding();
  def.id = 'bad';
  def.states.orphan = { final: true };
  const flow = [
    defNode(def),
    { id: 'enroll', type: 'redkern-journey-enroll', def: 'journeydef0001', entityId: 'payload', entityIdType: 'msg', wires: [[]] }
  ];
  await helper.load(journeyNodes, flow);
  const enroll = helper.getNode('enroll');
  const calls = statusOf(enroll);
  await waitFor(() => calls.some((s) => s.fill === 'red' && /JRN_DEF_INVALID/.test(s.text)));
});

test('JRN-UI-2 / JRN-DEF-6: actions node without an output for a definition action does not start', async () => {
  const def = onboarding();
  def.id = 'stale';
  const flow = [
    defNode(def),
    { id: 'actions', type: 'redkern-journey-actions', def: 'journeydef0001', actionNames: ['welcome_push'], outputs: 2, wires: [[], []] }
  ];
  await helper.load(journeyNodes, flow);
  const calls = statusOf(helper.getNode('actions'));
  await waitFor(() => calls.some((s) => s.fill === 'red' && /JRN_OUTPUTS_STALE/.test(s.text)));
});

test('JRN-ACT-3: enroll without an actions node shows a warning', async () => {
  const def = onboarding();
  def.id = 'noact';
  const flow = [
    defNode(def),
    { id: 'enroll', type: 'redkern-journey-enroll', def: 'journeydef0001', entityId: 'payload', entityIdType: 'msg', wires: [[]] }
  ];
  await helper.load(journeyNodes, flow);
  const calls = statusOf(helper.getNode('enroll'));
  await waitFor(() => calls.some((s) => s.text === 'no actions node'), 5000);
});
