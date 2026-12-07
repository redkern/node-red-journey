'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Redis = require('ioredis');
const D = require('../../resources/definition.js');
const { createEngine } = require('../../lib/engine.js');
const { createRedisStore } = require('../../lib/store-redis.js');
const { createRegistry } = require('../../lib/metrics.js');
const { startRedis } = require('./redis-helper.js');
const { onboarding } = require('../unit/fixtures.js');

let redis;
const clients = [];

test.before(async () => { redis = await startRedis(); });
test.after(async () => {
  for (const c of clients) c.disconnect();
  await redis.stop();
});

function pod(definition, previous = [], options = {}) {
  const client = new Redis({ host: redis.host, port: redis.port, lazyConnect: false, maxRetriesPerRequest: 1 });
  clients.push(client);
  const compiled = D.compileSet({ definition, previous });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const metrics = createRegistry();
  return { client, metrics, engine: createEngine({ compiled, store: createRedisStore(client), metrics, options }) };
}

test('Acceptance + JRN-TRN-3: two events for one driver on two pods in the same millisecond -> one transition per rev (real Redis)', async () => {
  const def = onboarding();
  def.id = 'conc';
  def.states.welcomed.on.ping = { to: 'welcomed', set: { 'vars.last': 'payload.n' } };
  const [a, b] = [pod(def), pod(def)];
  await a.engine.enroll('d1');
  let expectedRev = 1;
  for (let round = 0; round < 50; round += 1) {
    const results = await Promise.all([a.engine.event('d1', 'ping', { n: `a${round}` }), b.engine.event('d1', 'ping', { n: `b${round}` })]);
    assert.ok(results.every((r) => r.applied));
    const revs = results.map((r) => r.journey.rev).sort((x, y) => x - y);
    assert.deepEqual(revs, [expectedRev + 1, expectedRev + 2]);
    expectedRev += 2;
    const q = await a.engine.query('d1');
    const winner = results.find((r) => r.journey.rev === expectedRev);
    assert.equal(q.vars.last, winner === results[0] ? `a${round}` : `b${round}`, 'state equals the last applied transition');
  }
}, { timeout: 30000 });

test('JRN-TRN-2: hot key with 30 concurrent writers: applied revs are gapless, the rest fail with JRN_CAS_CONFLICT', async () => {
  const def = onboarding();
  def.id = 'hot';
  def.states.welcomed.on.ping = { to: 'welcomed' };
  const pods = [pod(def), pod(def), pod(def)];
  await pods[0].engine.enroll('d1');
  const settled = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => pods[i % 3].engine.event('d1', 'ping', { n: i })));
  const applied = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value.journey.rev).sort((x, y) => x - y);
  const rejected = settled.filter((r) => r.status === 'rejected');
  assert.ok(rejected.every((r) => r.reason.code === 'JRN_CAS_CONFLICT'));
  assert.deepEqual(applied, Array.from({ length: applied.length }, (_, i) => i + 2));
  assert.equal((await pods[0].engine.query('d1')).rev, applied.length + 1);
  assert.equal(await pods[0].client.xlen('redkern:jrn:{hot}:log'), applied.length + 1, 'only committed transitions reach the stream');
  assert.equal((await pods[0].engine.counts()).total, 1, 'CAS conflicts do not alter active counters');
}, { timeout: 30000 });

test('JRN-INS-1: keys share one hash tag; final marker has a TTL, active instance has none', async () => {
  const def = onboarding();
  def.id = 'ttl';
  def.retainFinal = '1m';
  const { engine, client } = pod(def);
  await engine.enroll('a');
  await engine.enroll('b');
  await engine.event('b', 'trip_completed');
  assert.equal(await client.pttl('redkern:jrn:{ttl}:i:a'), -1);
  const ttl = await client.pttl('redkern:jrn:{ttl}:i:b');
  assert.ok(ttl > 0 && ttl <= 60000);
  const keys = await client.keys('*{ttl}*');
  assert.ok(keys.every((k) => k.includes('{ttl}')));
  assert.ok(keys.includes('redkern:jrn:{ttl}:log'));
  assert.equal(await client.xlen('redkern:jrn:{ttl}:log'), 3);
  const counts = await engine.counts();
  assert.equal(counts.total, 1);
  assert.deepEqual(counts.states['3'], { welcomed: 1 });
});

test('JRN-ACT-1: actions queued by one pod are delivered on another; JRN-TMR-1 timers too', async () => {
  const def = onboarding();
  def.id = 'act';
  def.states.welcomed.after[0].in = '1m';
  const a = pod(def);
  const b = pod(def);
  await a.engine.enroll('x');
  const claimed = await b.engine.claim(10);
  const kinds = claimed.map((c) => `${c.kind}:${c.data?.action || ''}`).sort();
  assert.deepEqual(kinds, ['action:welcome_push', 'transition:']);
  for (const c of claimed) await b.engine.ack(c);
  const q = await a.engine.query('x');
  assert.equal(q.timers[0].in, '1m');
});

test('JRN-TMR-2: a fired timer is removed by its CAS without a separate ack', async () => {
  const def = onboarding();
  def.id = 'timer-ack';
  def.states.welcomed.after[0].in = '1m';
  const { engine, client } = pod(def);
  await engine.enroll('x');
  for (const entry of await engine.claim(10)) await engine.ack(entry);
  await client.zadd(`${engine.keys.queue}:due`, Date.now() - 1, 't:x:1:0');

  const result = await engine.claim(10);
  assert.equal(result.find((entry) => entry.kind === 'timer').result, 'fired');
  assert.equal((await engine.query('x')).state, 'reminded');
  assert.equal((await engine.queueStats()).processing, 0);
});

test('JRN-VER-3: background migration scans real Redis', async () => {
  const v1 = onboarding(1);
  v1.id = 'mig';
  const p1 = pod(v1);
  for (let i = 0; i < 25; i += 1) await p1.engine.enroll(`e${i}`);
  const v2 = onboarding(2);
  v2.id = 'mig';
  v2.migrations = { 1: { states: {} } };
  const p2 = pod(v2);
  let cursor = '0';
  let migrated = 0;
  do {
    const r = await p2.engine.migrateBatch(cursor, 10);
    cursor = r.cursor;
    migrated += r.migrated;
  } while (cursor !== '0');
  assert.equal(migrated, 25);
  const counts = await p2.engine.counts();
  assert.deepEqual(counts.versions, { 1: 0, 2: 25 });
  const rc = await p2.engine.recount();
  assert.equal(rc.counts['v:2'], 25);
});
