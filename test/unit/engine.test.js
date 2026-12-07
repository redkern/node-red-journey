'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestJourney, createMemoryStore, createVirtualClock } = require('../../testing.js');
const { onboarding, HOUR, DAY } = require('./fixtures.js');

const actions = (sent) => sent.filter((s) => s.kind === 'action').map((s) => s.action);

test('JRN-ENR-1: enroll creates the instance, enter actions and timers atomically', async () => {
  const j = createTestJourney({ definition: onboarding() });
  const r = await j.engine.enroll('d1', { vars: { city: 'kyiv' } });
  assert.equal(r.result, 'enrolled');
  assert.equal(r.journey.to, 'welcomed');
  assert.equal(r.journey.trigger, 'enroll');
  const q = await j.engine.query('d1');
  assert.equal(q.state, 'welcomed');
  assert.equal(q.version, 3);
  assert.deepEqual(q.vars, { city: 'kyiv' });
  assert.equal(q.timers.length, 1);
  assert.equal(q.timers[0].dueAt, j.clock.now() + 72 * HOUR);
  const sent = await j.drain();
  assert.deepEqual(actions(sent), ['welcome_push']);
  const action = sent.find((s) => s.kind === 'action');
  assert.deepEqual(action.vars, { city: 'kyiv' });
  assert.equal((await j.engine.enroll('d1')).result, 'already_active');
});

test('Acceptance: 72h without a trip -> reminded + reminder_sms; trip at 71h cancels the timer', async () => {
  const j = createTestJourney({ definition: onboarding() });
  await j.engine.enroll('late');
  await j.engine.enroll('early');
  await j.drain();
  await j.advance(71 * HOUR);
  const applied = await j.engine.event('early', 'trip_completed', { ts: 123 });
  assert.equal(applied.applied, true);
  assert.equal(applied.journey.to, 'activated');
  let sent = await j.drain();
  assert.deepEqual(actions(sent), ['give_bonus']);
  sent = await j.advance(1 * HOUR);
  assert.deepEqual(actions(sent), ['reminder_sms']);
  assert.equal((await j.engine.query('late')).state, 'reminded');
  const early = await j.engine.query('early');
  assert.equal(early.active, false);
  assert.equal(early.final, 'activated');
  const timerRuns = sent.filter((s) => s.kind === 'timer');
  assert.deepEqual(timerRuns.map((t) => t.result), ['fired'], 'the cancelled timer never fires');
  const transition = sent.find((s) => s.kind === 'transition');
  assert.equal(transition.trigger, 'timer:72h');
});

test('JRN-DEF-4: set writes vars and payload reaches the action', async () => {
  const def = onboarding();
  def.states.welcomed.on.trip_completed = { to: 'reminded', set: { 'vars.firstTripAt': 'payload.ts' }, actions: ['note'] };
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('d1');
  await j.drain();
  await j.engine.event('d1', 'trip_completed', { ts: 42 });
  const sent = await j.drain();
  assert.deepEqual(actions(sent), ['note', 'reminder_sms']);
  assert.deepEqual(sent[0].vars, { firstTripAt: 42 });
  assert.deepEqual(sent[0].payload, { ts: 42 });
});

test('JRN-TRN-1: ignored reasons', async () => {
  const def = onboarding();
  def.states.welcomed.on.vip = { to: 'activated', when: [{ field: 'tier', op: 'eq', value: 'gold' }] };
  const j = createTestJourney({ definition: def });
  assert.equal((await j.engine.event('nobody', 'trip_completed')).reason, 'not_enrolled');
  await j.engine.enroll('d1');
  assert.equal((await j.engine.event('d1', 'unknown')).reason, 'no_transition');
  assert.equal((await j.engine.event('d1', 'vip', { tier: 'silver' })).reason, 'guard_false');
  assert.equal((await j.engine.event('d1', 'vip', { tier: 'gold' })).applied, true);
  assert.equal((await j.engine.event('d1', 'trip_completed')).reason, 'final');
  assert.equal(j.metrics.get('redkern_journey_ignored_total', { def: 'driver-onboarding', reason: 'guard_false' }), 1);
});

test('Acceptance + JRN-TRN-2/3: concurrent events for one driver -> one transition per rev, no lost update', async () => {
  const def = onboarding();
  def.states.welcomed.on.ping = { to: 'welcomed', set: { 'vars.last': 'payload.n' } };
  const clock = createVirtualClock(Date.UTC(2027, 0, 1));
  const store = createMemoryStore({ clock });
  const podA = createTestJourney({ definition: def, clock, store });
  const podB = createTestJourney({ definition: def, clock, store });
  await podA.engine.enroll('d1');
  const results = await Promise.all([
    podA.engine.event('d1', 'ping', { n: 1 }),
    podB.engine.event('d1', 'ping', { n: 2 }),
    podA.engine.event('d1', 'ping', { n: 3 }),
    podB.engine.event('d1', 'ping', { n: 4 })
  ]);
  assert.ok(results.every((r) => r.applied));
  const revs = results.map((r) => r.journey.rev).sort();
  assert.deepEqual(revs, [2, 3, 4, 5], 'strict sequence of revs');
  const q = await podA.engine.query('d1');
  assert.equal(q.rev, 5);
  assert.equal(q.history.length, 5);
  const lastWriter = results.find((r) => r.journey.rev === 5);
  assert.ok(lastWriter);
  assert.equal(new Set(results.map((r) => r.journey.transitionId)).size, 4);
});

test('JRN-TRN-2: persistent conflicts end with JRN_CAS_CONFLICT after 3 retries', async () => {
  const clock = createVirtualClock(0);
  const inner = createMemoryStore({ clock });
  const store = { ...inner, casHash: async () => ({ ok: false, rev: 99 }) };
  const j = createTestJourney({ definition: onboarding(), clock, store: inner });
  await j.engine.enroll('d1');
  const broken = createTestJourney({ definition: onboarding(), clock, store });
  await assert.rejects(broken.engine.event('d1', 'trip_completed'), { code: 'JRN_CAS_CONFLICT' });
  assert.equal(broken.metrics.get('redkern_journey_cas_conflicts_total', { def: 'driver-onboarding' }), 4);
});

test('Acceptance + JRN-ACT-1/2: pod killed after the transition -> action delivered on another pod', async () => {
  const clock = createVirtualClock(0);
  const store = createMemoryStore({ clock });
  const options = { visibilityMs: 30000 };
  const podA = createTestJourney({ definition: onboarding(), clock, store, options });
  const podB = createTestJourney({ definition: onboarding(), clock, store, options });
  await podA.engine.enroll('d1');
  const claimed = await podA.engine.claim(10);
  assert.equal(claimed.find((c) => c.kind === 'action').data.action, 'welcome_push');
  // pod A dies before ack: nothing visible to pod B until the visibility timeout
  assert.deepEqual(await podB.drain(), []);
  clock.advance(30001);
  const sent = await podB.drain();
  assert.deepEqual(actions(sent), ['welcome_push']);
  assert.equal(sent.find((s) => s.kind === 'action').transitionId, claimed.find((c) => c.kind === 'action').data.transitionId, 'same transitionId for dedupe');
});

test('JRN-ACT-3: actions older than actionTtl are dead, not executed', async () => {
  const j = createTestJourney({ definition: onboarding(), options: { actionTtlMs: HOUR } });
  await j.engine.enroll('d1');
  j.clock.advance(2 * HOUR);
  const sent = await j.drain();
  assert.deepEqual(actions(sent), []);
  assert.equal(j.metrics.get('redkern_journey_actions_total', { def: 'driver-onboarding', action: 'welcome_push', result: 'dead' }), 1);
});

test('JRN-TMR-2: a timer that lost the race is stale', async () => {
  const clock = createVirtualClock(0);
  const store = createMemoryStore({ clock });
  const j = createTestJourney({ definition: onboarding(), clock, store });
  await j.engine.enroll('d1');
  await j.drain();
  clock.advance(72 * HOUR);
  const claimedTimerRun = j.engine.claim(10);
  const results = await claimedTimerRun;
  assert.equal(results.find((r) => r.kind === 'timer').result, 'fired');
  assert.equal((await j.engine.query('d1')).state, 'reminded');
  await j.drain();
  const queue = await j.engine.queueStats();
  assert.equal(queue.scheduled, 1, 'only the next state timer remains scheduled');
  assert.equal(queue.ready, 0, 'the claimed timer is removed by its CAS');
});

test('JRN-TMR-1: transitions cancel only timers scheduled by the previous state', async () => {
  const cases = [
    { definition: onboarding(), event: 'trip_completed', expected: 1 },
    {
      definition: {
        id: 'no-timers', version: 1, entity: 'driver', initial: 'start',
        states: { start: { on: { finish: { to: 'done' } } }, done: { final: true } }
      },
      event: 'finish',
      expected: 0
    }
  ];
  for (const { definition, event, expected } of cases) {
    const clock = createVirtualClock(0);
    const inner = createMemoryStore({ clock });
    const casCalls = [];
    const store = {
      ...inner,
      casHash: async (key, options) => {
        casCalls.push(options);
        return inner.casHash(key, options);
      }
    };
    const j = createTestJourney({ definition, clock, store });
    await j.engine.enroll('d1');
    casCalls.length = 0;
    await j.engine.event('d1', event);
    assert.equal(casCalls[0].queue.cancel.length, expected);
  }
});

test('JRN-ENR-2: reenroll policies never / after_final / restart', async () => {
  const never = createTestJourney({ definition: onboarding() });
  await never.engine.enroll('d1');
  await never.engine.event('d1', 'trip_completed');
  assert.equal((await never.engine.enroll('d1')).result, 'reenroll_blocked');

  const afterFinal = onboarding();
  afterFinal.reenroll = 'after_final';
  const af = createTestJourney({ definition: afterFinal });
  await af.engine.enroll('d1');
  assert.equal((await af.engine.enroll('d1')).result, 'already_active');
  await af.engine.event('d1', 'trip_completed');
  const again = await af.engine.enroll('d1');
  assert.equal(again.result, 'enrolled');
  assert.equal((await af.engine.query('d1')).state, 'welcomed');

  const restartDef = onboarding();
  restartDef.reenroll = 'restart';
  const rs = createTestJourney({ definition: restartDef });
  await rs.engine.enroll('d1');
  await rs.drain();
  await rs.advance(72 * HOUR);
  assert.equal((await rs.engine.query('d1')).state, 'reminded');
  const restarted = await rs.engine.enroll('d1');
  assert.equal(restarted.restarted, true);
  assert.equal((await rs.engine.query('d1')).state, 'welcomed');
  const counts = await rs.engine.counts();
  assert.deepEqual(counts.states['3'], { welcomed: 1, reminded: 0 });
});

test('JRN-INS-2: final marker lives 90 days by default for reenroll never', async () => {
  const j = createTestJourney({ definition: onboarding() });
  await j.engine.enroll('d1');
  await j.engine.event('d1', 'trip_completed');
  j.clock.advance(89 * DAY);
  assert.equal((await j.engine.enroll('d1')).result, 'reenroll_blocked');
  j.clock.advance(2 * DAY);
  assert.equal((await j.engine.enroll('d1')).result, 'enrolled');
});

test('JRN-INS-2: retain on a final state overrides retainFinal of the definition', async () => {
  const def = onboarding();
  def.retainFinal = '30d';
  def.states.expired.retain = '7d';
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('activated-driver');
  await j.engine.event('activated-driver', 'trip_completed');
  await j.engine.enroll('silent-driver');
  await j.drain();
  await j.advance(72 * HOUR);
  await j.advance(7 * DAY);
  assert.equal((await j.engine.query('silent-driver')).final, 'expired');
  j.clock.advance(8 * DAY);
  assert.equal((await j.engine.enroll('silent-driver')).result, 'enrolled', 'expired kept 7 days');
  assert.equal((await j.engine.enroll('activated-driver')).result, 'reenroll_blocked', 'activated kept 30 days');
  j.clock.advance(20 * DAY);
  assert.equal((await j.engine.enroll('activated-driver')).result, 'enrolled');
});

test('JRN-INS-2: after_final keeps the marker 1 day by default', async () => {
  const def = onboarding();
  def.reenroll = 'after_final';
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('d1');
  await j.engine.event('d1', 'trip_completed');
  assert.equal((await j.engine.query('d1')).final, 'activated');
  j.clock.advance(DAY + 1);
  assert.equal((await j.engine.query('d1')).exists, false);
});

test('JRN-INS-2: final marker expires after retainFinal and allows a new enroll', async () => {
  const def = onboarding();
  def.retainFinal = '10d';
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('d1');
  await j.engine.event('d1', 'trip_completed');
  assert.equal((await j.engine.enroll('d1')).result, 'reenroll_blocked');
  j.clock.advance(11 * DAY);
  assert.equal((await j.engine.query('d1')).exists, false);
  assert.equal((await j.engine.enroll('d1')).result, 'enrolled');
});

test('JRN-EXT-1: exit cancels timers and pending actions, emits onExit', async () => {
  const def = onboarding();
  def.onExit = 'cleanup';
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('d1');
  const r = await j.engine.exit('d1', 'fraud');
  assert.equal(r.result, 'exited');
  const sent = await j.drain();
  assert.deepEqual(actions(sent), ['cleanup'], 'welcome_push was cancelled');
  assert.equal(sent.find((s) => s.kind === 'action').to, 'exited');
  await j.advance(80 * HOUR);
  const q = await j.engine.query('d1');
  assert.equal(q.final, 'exited');
  assert.equal(q.reason, 'fraud');
  assert.equal((await j.engine.exit('d1')).result, 'not_active');
});

test('JRN-QRY-1 + JRN-TRN-4: history (last 20), stream and counters', async () => {
  const def = onboarding();
  def.states.welcomed.on.ping = { to: 'welcomed' };
  const j = createTestJourney({ definition: def });
  await j.engine.enroll('d1');
  for (let i = 0; i < 25; i += 1) await j.engine.event('d1', 'ping');
  const q = await j.engine.query('d1');
  assert.equal(q.history.length, 20);
  assert.equal(q.history.at(-1).trigger, 'event:ping');
  const recent = await j.engine.recent(5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0].entity, 'd1');
  const c = await j.engine.publishActive();
  assert.equal(c.total, 1);
  assert.equal(j.metrics.get('redkern_journey_active', { def: 'driver-onboarding', state: 'welcomed' }), 1);
  assert.equal((await j.engine.recount()).counts['s:3:welcomed'], 1);
});

test('Acceptance + JRN-VER-1/2: v4 deploy while v3 active; removing v3 without migration is blocked', async () => {
  const clock = createVirtualClock(0);
  const store = createMemoryStore({ clock });
  const v3 = createTestJourney({ definition: onboarding(3), clock, store });
  await v3.engine.enroll('old');
  const v4def = onboarding(4);
  v4def.states.welcomed.enter = ['welcome_push_v4'];
  const v4 = createTestJourney({ definition: v4def, previous: [onboarding(3)], clock, store });
  await v4.engine.enroll('new');
  assert.equal((await v4.engine.query('old')).version, 3);
  assert.equal((await v4.engine.query('new')).version, 4);
  await v4.drain();
  await v4.advance(72 * HOUR);
  assert.equal((await v4.engine.query('old')).version, 3, 'old instance lives on v3 through its timer');
  const counts = await v4.engine.counts();
  assert.deepEqual(counts.versions, { 3: 1, 4: 1 });
  const onlyV4 = createTestJourney({ definition: v4def, clock, store });
  assert.deepEqual(onlyV4.engine.blockedVersions(counts), [{ version: 3, active: 1 }]);
});

test('JRN-VER-3: migration on next event and in background batches; onRemoved exit', async () => {
  const clock = createVirtualClock(0);
  const store = createMemoryStore({ clock });
  const v2 = createTestJourney({ definition: onboarding(2), clock, store });
  await v2.engine.enroll('a');
  await v2.engine.enroll('b');
  await v2.drain();
  const v3def = onboarding(3);
  v3def.states.nudged = v3def.states.reminded;
  delete v3def.states.reminded;
  v3def.states.welcomed.after[0].to = 'nudged';
  v3def.migrations = { 2: { states: { reminded: 'nudged' } } };
  const v3 = createTestJourney({ definition: v3def, clock, store });
  assert.deepEqual(v3.engine.blockedVersions(await v3.engine.counts()), []);
  const r = await v3.engine.event('a', 'trip_completed');
  assert.equal(r.applied, true);
  assert.equal(r.journey.version, 3);
  const batch = await v3.engine.migrateBatch('0', 100);
  assert.equal(batch.migrated, 1);
  assert.equal((await v3.engine.query('b')).version, 3);
  await v3.drain();
  await v3.advance(72 * HOUR);
  assert.equal((await v3.engine.query('b')).state, 'nudged', 'timer rescheduled from enteredAt');

  const v4def = onboarding(4);
  v4def.onRemoved = 'exit';
  const v5 = createTestJourney({ definition: v4def, clock, store });
  const out = await v5.engine.event('b', 'trip_completed');
  assert.equal(out.reason, 'version_removed');
  assert.equal((await v5.engine.query('b')).reason, 'version_removed');
});

test('validation of entity ids, vars size and payload size', async () => {
  const j = createTestJourney({ definition: onboarding() });
  await assert.rejects(j.engine.enroll('bad id'), { code: 'JRN_ENTITY_INVALID' });
  await assert.rejects(j.engine.enroll('d1', { vars: { x: 'y'.repeat(5000) } }), { code: 'JRN_VARS_TOO_LARGE' });
  await j.engine.enroll('d1');
  await assert.rejects(j.engine.event('d1', 'trip_completed', { x: 'y'.repeat(40000) }), { code: 'JRN_PAYLOAD_TOO_LARGE' });
  await assert.rejects(j.engine.event('d1', 'bad event'), { code: 'JRN_EVENT_INVALID' });
});
