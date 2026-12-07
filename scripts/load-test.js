'use strict';

/*
 * Load test (JRN-NFR-2): N active instances, R events/s for one definition
 * spread over P pods (separate Redis connections), actions drained by every pod.
 * Prints p50/p95/p99 transition latency and timer lag.
 *
 *   REDIS_HOST=127.0.0.1 REDIS_PORT=6379 INSTANCES=100000 RATE=720 PODS=3 DURATION_S=80 npm run test:load
 *   RATE=1000 LOAD_MIN_THROUGHPUT=700 npm run test:load # stress profile
 *
 * Minimum throughput defaults to 700 events/s (JRN-NFR-2 acceptance).
 * Acceptance thresholds default to p99 <= 10ms and timer lag <= 5s.
 * LOAD_MAX_P99_MS / LOAD_MAX_TIMER_LAG_S may override them for diagnostics.
 * Timer lag is measured when DURATION_S > 70 (timers are 1 minute).
 */
const Redis = require('ioredis');
const D = require('../resources/definition.js');
const { createEngine } = require('../lib/engine.js');
const { createRedisStore } = require('../lib/store-redis.js');
const { createRegistry } = require('../lib/metrics.js');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');

const env = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);
const INSTANCES = env('INSTANCES', 100000);
const RATE = env('RATE', 720);
const MIN_THROUGHPUT = env('LOAD_MIN_THROUGHPUT', 700);
const PODS = env('PODS', 3);
const DURATION_S = env('DURATION_S', 30);
const MAX_P99_MS = env('LOAD_MAX_P99_MS', 10);
const MAX_TIMER_LAG_S = env('LOAD_MAX_TIMER_LAG_S', 5);
const DRAIN_QUEUE = process.env.LOAD_DRAIN_QUEUE !== '0';
const ID = `load-${randomUUID()}`;

const definition = {
  id: ID,
  version: 1,
  entity: 'driver',
  initial: 'waiting',
  states: {
    waiting: {
      enter: ['hello'],
      on: { ping: { to: 'working', set: { 'vars.n': 'payload.n' } }, done: { to: 'finished' } },
      after: [{ in: '1m', to: 'reminded' }]
    },
    working: { on: { ping: { to: 'working', set: { 'vars.n': 'payload.n' } }, done: { to: 'finished' } }, after: [{ in: '365d', to: 'finished' }] },
    reminded: { enter: ['reminder'], on: { ping: { to: 'reminded' } }, after: [{ in: '365d', to: 'finished' }] },
    finished: { final: true }
  }
};

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: +percentile(sorted, 50).toFixed(2),
    p95: +percentile(sorted, 95).toFixed(2),
    p99: +percentile(sorted, 99).toFixed(2)
  };
}

function assertApplied(result) {
  if (!result || result.applied !== true) throw new Error(`event was not applied: ${result?.reason || 'invalid result'}`);
}

function assertAcknowledged(ok) {
  if (ok !== true) throw new Error('queue acknowledgement failed');
}

function acceptanceFailures({ errors, submitted, targetEvents, events, achievedRate, p99ms, duration, measuredTimers, timerLagS, minThroughput, maxP99, maxTimerLag }) {
  const failures = [];
  if (errors > 0) failures.push(`${errors} events failed`);
  if (submitted !== targetEvents || events !== targetEvents) failures.push(`only ${events}/${targetEvents} events applied`);
  if (achievedRate < minThroughput) failures.push(`throughput ${achievedRate}/s is below minimum ${minThroughput}/s`);
  if (p99ms > maxP99) failures.push(`p99 ${p99ms}ms exceeds ${maxP99}ms`);
  if (duration > 70 && measuredTimers === 0) failures.push('timer lag was not measured');
  if (duration > 70 && measuredTimers > 0 && timerLagS > maxTimerLag) failures.push(`timer lag ${timerLagS}s exceeds ${maxTimerLag}s`);
  return failures;
}

async function waitForDelivery(pod, checkDrainers, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let idlePasses = 0;
  for (;;) {
    checkDrainers();
    const stats = await pod.engine.queueStats();
    if (stats.ready === 0 && stats.processing === 0) {
      idlePasses += 1;
      if (idlePasses === 3) return;
    } else {
      idlePasses = 0;
    }
    if (Date.now() >= deadline) {
      throw new Error(`action queue did not drain within ${timeoutMs}ms: ${JSON.stringify(stats)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function main() {
  for (const [name, value] of Object.entries({ INSTANCES, RATE, MIN_THROUGHPUT, PODS, DURATION_S, MAX_P99_MS, MAX_TIMER_LAG_S })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  }
  for (const [name, value] of Object.entries({ INSTANCES, RATE, PODS, DURATION_S })) {
    if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  }
  if (!Number.isSafeInteger(RATE * DURATION_S)) throw new Error('RATE * DURATION_S must be a safe integer');
  const compiled = D.compileSet({ definition });
  const pods = [];
  const clients = [];
  const storeLatency = { readHash: [], casHashAndRecord: [] };
  let stop = false;
  let drainerError;
  let draining = Promise.resolve();
  const checkDrainers = () => { if (drainerError) throw drainerError; };
  try {
    for (let i = 0; i < PODS; i += 1) {
      const client = new Redis({ host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379), enableAutoPipelining: true, maxRetriesPerRequest: 2 });
      clients.push(client);
      const metrics = createRegistry();
      const store = createRedisStore(client);
      for (const method of Object.keys(storeLatency)) {
        const original = store[method].bind(store);
        store[method] = async (...args) => {
          const start = process.hrtime.bigint();
          try {
            return await original(...args);
          } finally {
            storeLatency[method].push(Number(process.hrtime.bigint() - start) / 1e6);
          }
        };
      }
      pods.push({ client, metrics, engine: createEngine({ compiled, store, metrics, options: process.env.TIMER_CONCURRENCY ? { timerConcurrency: Number(process.env.TIMER_CONCURRENCY) } : {} }) });
    }
    console.log(`definition ${ID}: enrolling ${INSTANCES} instances over ${PODS} pods`);
    let enrolled = 0;
    const t0 = Date.now();
    const enrollWorkers = Array.from({ length: 200 }, async (_, w) => {
      for (let i = w; i < INSTANCES; i += 200) {
        const result = await pods[i % PODS].engine.enroll(`d${i}`);
        if (result.result !== 'enrolled') throw new Error(`enrollment d${i} returned ${result.result}`);
        enrolled += 1;
      }
    });
    const enrollmentResults = await Promise.allSettled(enrollWorkers);
    const enrollmentFailure = enrollmentResults.find((result) => result.status === 'rejected');
    if (enrollmentFailure) throw enrollmentFailure.reason;
    console.log(`enrolled ${enrolled} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

    let sent = 0;
    let measuring = false;
    let measuredTimers = 0;
    let maxTimerLagS = 0;
    const drainers = DRAIN_QUEUE ? pods.map(async (pod) => {
      while (!stop) {
        const batch = await pod.engine.claim(50);
        const timers = batch.filter((entry) => entry.kind === 'timer' && entry.result === 'fired');
        if (measuring && timers.length) {
          measuredTimers += timers.length;
          maxTimerLagS = Math.max(maxTimerLagS, pod.metrics.get('redkern_journey_timer_lag_seconds', { def: ID }));
        }
        await Promise.all(batch.filter((entry) => entry.kind === 'action' || entry.kind === 'transition').map(async (entry) => {
          assertAcknowledged(await pod.engine.ack(entry));
        }));
        sent += batch.length;
        if (batch.length < 50) await new Promise((r) => setTimeout(r, 20));
      }
    }).map((drainer) => drainer.catch((error) => { drainerError ||= error; stop = true; })) : [];
    draining = Promise.all(drainers);
    let preloadDrainSeconds = null;
    if (DRAIN_QUEUE) {
      const drainStarted = Date.now();
      await waitForDelivery(pods[0], checkDrainers);
      preloadDrainSeconds = +((Date.now() - drainStarted) / 1000).toFixed(1);
      console.log(`initial actions and transitions drained in ${preloadDrainSeconds}s`);
    }

    const latencies = [];
    let errors = 0;
    let conflicts = 0;
    const recordError = (error) => {
      errors += 1;
      if (errors <= 5) console.error(`event failed: ${error.message}`);
    };
    for (const values of Object.values(storeLatency)) values.length = 0;
    const started = Date.now();
    measuring = true;
    const eventLoop = monitorEventLoopDelay({ resolution: 10 });
    eventLoop.enable();
    const tickMs = 10;
    let carry = 0;
    let previousDispatch = process.hrtime.bigint();
    const inflight = new Set();
    let maxInflight = 0;
    const targetEvents = RATE * DURATION_S;
    let submitted = 0;
    let timer;
    let finishLoad;
    const loadComplete = new Promise((resolve) => { finishLoad = resolve; });
    const dispatch = () => {
      if (drainerError) {
        clearInterval(timer);
        finishLoad();
        return;
      }
      const now = process.hrtime.bigint();
      carry += RATE * Number(now - previousDispatch) / 1e9;
      previousDispatch = now;
      const count = Math.min(Math.floor(carry), targetEvents - submitted);
      carry -= count;
      for (let batch = 0; batch < count; batch += 1) {
        const i = Math.floor(Math.random() * INSTANCES);
        const pod = pods[Math.floor(Math.random() * PODS)];
        const begin = process.hrtime.bigint();
        const op = pod.engine.event(`d${i}`, 'ping', { n: i }).then((r) => {
          assertApplied(r);
          latencies.push(Number(process.hrtime.bigint() - begin) / 1e6);
          if (r.retries) conflicts += r.retries;
        }).catch(recordError);
        inflight.add(op);
        maxInflight = Math.max(maxInflight, inflight.size);
        op.finally(() => inflight.delete(op));
      }
      submitted += count;
      if (submitted === targetEvents) {
        clearInterval(timer);
        finishLoad();
      }
    };
    dispatch();
    timer = setInterval(dispatch, tickMs);
    await loadComplete;
    const loadWindowSeconds = (Date.now() - started) / 1000;
    await Promise.all(inflight);
    const completionSeconds = (Date.now() - started) / 1000;
    eventLoop.disable();
    checkDrainers();
    measuring = false;
    if (DRAIN_QUEUE) await waitForDelivery(pods[0], checkDrainers);
    stop = true;
    await draining;
    checkDrainers();
    latencies.sort((a, b) => a - b);
    const achievedRate = latencies.length / completionSeconds;
    const p99ms = percentile(latencies, 99);
    const report = {
      instances: INSTANCES,
      pods: PODS,
      targetRate: RATE,
      minThroughput: MIN_THROUGHPUT,
      achievedRate: +achievedRate.toFixed(2),
      loadWindowSeconds: +loadWindowSeconds.toFixed(2),
      completionSeconds: +completionSeconds.toFixed(2),
      events: latencies.length,
      errors,
      casRetries: conflicts,
      maxInflight,
      queueDrained: DRAIN_QUEUE,
      preloadDrainSeconds,
      p50ms: +percentile(latencies, 50).toFixed(2),
      p95ms: +percentile(latencies, 95).toFixed(2),
      p99ms: +p99ms.toFixed(2),
      meanLatencyMs: +(latencies.reduce((sum, latency) => sum + latency, 0) / latencies.length).toFixed(2),
      redisCallMs: Object.fromEntries(Object.entries(storeLatency).map(([name, values]) => [name, summarize(values)])),
      eventLoopDelayMs: {
        p50: +(eventLoop.percentile(50) / 1e6).toFixed(2),
        p95: +(eventLoop.percentile(95) / 1e6).toFixed(2),
        p99: +(eventLoop.percentile(99) / 1e6).toFixed(2),
        max: +(eventLoop.max / 1e6).toFixed(2)
      },
      queueItemsHandled: sent,
      timerLagS: DURATION_S > 70 && measuredTimers ? maxTimerLagS : 'not measured',
      measuredTimers,
      acceptanceMeasured: DURATION_S > 70 && measuredTimers > 0,
      redisUsedMemory: (await pods[0].client.info('memory')).match(/used_memory_human:(\S+)/)?.[1]
    };
    console.log(JSON.stringify(report, null, 2));
    const failures = acceptanceFailures({
      errors, submitted, targetEvents, events: latencies.length, achievedRate, p99ms,
      duration: DURATION_S, measuredTimers, timerLagS: maxTimerLagS,
      minThroughput: MIN_THROUGHPUT, maxP99: MAX_P99_MS, maxTimerLag: MAX_TIMER_LAG_S
    });
    if (failures.length) throw new Error(`load test thresholds failed: ${failures.join('; ')}`);
  } finally {
    stop = true;
    try {
      await draining;
      if (process.env.LOAD_KEEP !== '1' && pods.length) {
        let cursor = '0';
        do {
          const [next, keys] = await pods[0].client.scan(cursor, 'MATCH', `redkern:jrn:{${ID}}*`, 'COUNT', 1000);
          cursor = next;
          if (keys.length) await pods[0].client.del(...keys);
        } while (cursor !== '0');
      }
      checkDrainers();
    } finally {
      for (const client of clients) client.disconnect();
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { assertApplied, assertAcknowledged, acceptanceFailures };
