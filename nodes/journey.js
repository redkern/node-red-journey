'use strict';

// Node-RED nodes of @redkern/node-red-journey. Follows the Node-RED Creating
// Nodes rules through the kit (JRN-NR-1, KIT-NR-1..17): kit owns done(), status
// overlays and close; dynamic actions outputs use outputs/outputLabels.

const kit = require('@redkern/node-red-kit');
const Redis = require('ioredis');
const { createRedisClient } = require('@redkern/node-red-kit/redis');
const D = require('../resources/definition.js');
const { createEngine } = require('../lib/engine.js');
const { createRedisStore } = require('../lib/store-redis.js');
const { initializePalette } = require('../lib/palette.js');
const { createRate, compact } = require('../lib/rates.js');

const COUNTS_REFRESH_MS = 15000;
const STATUS_REFRESH_MS = 2000;

function defError(errors) {
  const error = new Error(errors.map((e) => `${e.path}: ${e.message}`).join('; '));
  error.name = 'JourneyDefinitionError';
  error.code = 'JRN_DEF_INVALID';
  error.errors = errors;
  return error;
}

function classify(error) {
  if (error?.code === 'JRN_DEF_INVALID' || error?.code === 'JRN_DEF_DUPLICATE' || error?.code === 'JRN_OUTPUTS_STALE') return 'config';
  return undefined;
}

function parseRedisNodes(value) {
  let nodes;
  try { nodes = JSON.parse(value); } catch { nodes = null; }
  if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((n) => !n || typeof n.host !== 'string' || !n.host.trim() || !Number.isInteger(n.port) || n.port < 1 || n.port > 65535)) {
    throw new kit.ConfigError([{ field: 'redisNodes', code: 'INVALID_VALUE', message: 'Redis Cluster nodes must be a JSON array of { host, port }' }]);
  }
  return nodes.map(({ host, port }) => ({ host: host.trim(), port }));
}

/** Trace context carried from the event to its actions (JRN-MET-3). */
function traceOf(msg) {
  const trace = {};
  if (typeof msg.traceparent === 'string') trace.traceparent = msg.traceparent;
  if (typeof msg.tracestate === 'string') trace.tracestate = msg.tracestate;
  if (msg.redkern && msg.redkern.trace !== undefined) trace.trace = msg.redkern.trace;
  return Object.keys(trace).length ? trace : undefined;
}

function withJourney(msg, journey) {
  msg.redkern = Object.assign({}, msg.redkern, { journey });
  return msg;
}

/** Shared state of one definition config node, awaited by the other nodes. */
function createDefState(compiled) {
  let resolveReady;
  let rejectReady;
  let ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const listeners = new Set();
  const state = {
    compiled,
    engine: null,
    status: 'starting',
    counts: null,
    actionNodes: new Set(),
    resolve(engine) {
      state.engine = engine;
      state.status = 'ready';
      resolveReady(engine);
    },
    fail(error) {
      state.status = 'failed';
      state.error = error;
      rejectReady(error);
    },
    reset() {
      state.engine = null;
      if (state.status === 'ready') {
        ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
        ready.catch(() => {});
        state.status = 'starting';
      }
    },
    /** Wait for the engine; rejects for a permanently invalid definition or on abort. */
    whenReady(signal) {
      if (state.engine) return Promise.resolve(state.engine);
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        ready.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort));
      });
    },
    onTransition(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitTransition(info) {
      for (const listener of listeners) {
        try { listener(info); } catch { /* status only */ }
      }
    },
    /** Older kept versions that still have active instances (JRN-VER-4). */
    draining() {
      const out = [];
      const current = compiled.ok ? compiled.current.version : 0;
      for (const [version, n] of Object.entries(state.counts?.versions || {})) {
        if (Number(version) !== current && n > 0) out.push({ version: Number(version), active: n });
      }
      return out.sort((a, b) => a.version - b.version);
    }
  };
  return state;
}

module.exports = function (RED) {
  const palette = initializePalette(RED);
  const { rk } = palette;

  function evaluate(node, type, value, msg) {
    return RED.util.evaluateNodeProperty(value, type, node, msg);
  }

  function definitionOf(config) {
    const defNode = config.def ? RED.nodes.getNode(config.def) : null;
    return defNode && defNode.journey ? defNode.journey : null;
  }

  function missingDef() {
    return new kit.ConfigError([{ field: 'def', code: 'REQUIRED', message: 'journey definition is not configured' }]);
  }

  function statusLoop(node, k, render) {
    const timer = setInterval(() => {
      try {
        const [state, text] = render();
        k.status(state, text);
      } catch { /* status only */ }
    }, STATUS_REFRESH_MS);
    k.onClose(() => clearInterval(timer));
  }

  function entityOf(node, config, msg) {
    const value = evaluate(node, config.entityIdType || 'msg', config.entityId || 'payload.entityId', msg);
    if (value === undefined || value === null || value === '') {
      throw Object.assign(new Error('entityId is empty'), { code: 'JRN_ENTITY_INVALID' });
    }
    return String(value);
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-def: definition with versions + Redis (role shared)
  // ---------------------------------------------------------------------------
  function JourneyDef(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const parsed = k.configure(config, {
      redisMode: { type: 'enum', values: ['standalone', 'cluster'], default: 'standalone' },
      redisHost: { type: 'str', default: '' },
      redisPort: { type: 'int', min: 1, max: 65535, default: 6379 },
      redisDb: { type: 'int', min: 0, max: 255, default: 0 },
      redisNodes: { type: 'str', default: '[]' },
      redisTls: { type: 'bool', default: false },
      redisConnectTimeoutMs: { type: 'int', min: 100, max: 120000, default: 10000 },
      redisCommandTimeoutMs: { type: 'int', min: 100, max: 120000, default: 5000 },
      actionTtlHours: { type: 'int', min: 1, max: 720, default: 24 }
    });
    const compiled = D.compileSet({ definition: config.definition, previous: config.previous });
    const state = createDefState(compiled);
    node.journey = state;
    if (!compiled.ok) {
      state.fail(defError(compiled.errors));
      for (const e of compiled.errors.slice(0, 20)) k.log.error(`${e.path}: ${e.message}`, { key: e.code });
    }

    k.onStart(async (attempt) => {
      try {
        if (!parsed.ok) throw new kit.ConfigError(parsed.errors);
        if (!compiled.ok) throw defError(compiled.errors);
        if (parsed.value.redisMode === 'standalone' && !parsed.value.redisHost.trim()) {
          throw new kit.ConfigError([{ field: 'redisHost', code: 'REQUIRED', message: 'redisHost is required in standalone mode' }]);
        }
        if (!palette.claimDef(compiled.id, node.id)) {
          throw Object.assign(defError([{ path: 'definition/id', code: 'JRN_DEF_DUPLICATE', message: `definition "${compiled.id}" is already deployed by another config node` }]), { code: 'JRN_DEF_DUPLICATE' });
        }
        attempt.onClose(() => palette.releaseDef(compiled.id, node.id));
        const releaseMetrics = k.metrics.acquire();
        attempt.onClose(releaseMetrics);
        // The internal listener (health, metrics) never blocks journeys: a busy
        // port shows as a status overlay and a log line instead.
        const lease = k.internalServer.acquire(node.id, { node });
        attempt.onClose(() => lease.release());
        k.track(lease.ready, { label: 'internal listener', key: 'JRN_INTERNAL_LISTENER_FAILED' });
        const redis = createRedisClient({
          ioredis: Redis,
          domain: 'journey',
          configId: node.id,
          role: 'shared',
          mode: parsed.value.redisMode,
          ...(parsed.value.redisMode === 'cluster'
            ? { nodes: parseRedisNodes(parsed.value.redisNodes) }
            : { host: parsed.value.redisHost.trim(), port: parsed.value.redisPort, db: parsed.value.redisDb }),
          ...(node.credentials?.redisPassword ? { password: node.credentials.redisPassword } : {}),
          ...(node.credentials?.redisUsername ? { username: node.credentials.redisUsername } : {}),
          ...(parsed.value.redisTls ? { tls: { rejectUnauthorized: true } } : {}),
          connectTimeout: parsed.value.redisConnectTimeoutMs,
          commandTimeout: parsed.value.redisCommandTimeoutMs,
          logger: { error: (error, meta) => k.log.error(error, meta) }
        });
        attempt.onClose(() => redis.close());
        await redis.connect();
        const engine = createEngine({
          compiled,
          store: createRedisStore(redis.client),
          metrics: palette.registry,
          log: k.log,
          options: {
            actionTtlMs: parsed.value.actionTtlHours * 3600000
          },
          onTransition: (info) => state.emitTransition(info)
        });
        state.counts = await engine.publishActive();
        const blocked = engine.blockedVersions(state.counts);
        if (blocked.length) {
          throw defError(blocked.map((b) => ({
            path: 'definition/migrations',
            code: 'VERSION_HAS_ACTIVE',
            message: `version ${b.version} still has ${b.active} active instances: keep it in previous versions, add migrations["${b.version}"] or set onRemoved to "exit"`
          })));
        }
        const timer = setInterval(() => {
          k.track(engine.publishActive().then((counts) => { state.counts = counts; }), { label: 'journey counters', key: 'JRN_COUNTS_FAILED' });
          k.track(engine.queueStats(), { label: 'journey queue stats', key: 'JRN_QUEUE_STATS_FAILED' });
        }, COUNTS_REFRESH_MS);
        attempt.onClose(() => clearInterval(timer));
        const unregister = palette.registerRoutes(node.id, { nodeId: node.id, name: node.name || '', defId: compiled.id, state });
        attempt.onClose(unregister);
        attempt.onClose(() => state.reset());
        state.resolve(engine);
        k.log.info(`definition ${compiled.id} v${compiled.current.version} ready (versions ${compiled.versionList.join(', ')})`, { key: 'JRN_DEF_READY' });
      } catch (error) {
        if (classify(error) === 'config' || error?.name === 'ConfigError') state.fail(error);
        throw error;
      }
    }, { classify, startAlertMs: 30000 });
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-enroll (JRN-ENR-*)
  // ---------------------------------------------------------------------------
  function JourneyEnroll(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const def = definitionOf(config);
    const enrolled = createRate();
    let engine;
    k.onStart(async (attempt) => {
      if (!def) throw missingDef();
      engine = await def.whenReady(attempt.signal);
    }, { classify, startAlertMs: 30000 });
    k.onInput(async (msg, send) => {
      const entityId = entityOf(node, config, msg);
      let vars;
      if (config.varsType && config.varsType !== 'none' && config.vars) {
        vars = evaluate(node, config.varsType, config.vars, msg);
      }
      const payload = msg.payload !== null && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : undefined;
      const result = await engine.enroll(entityId, { vars, payload, trace: traceOf(msg) });
      if (result.result === 'enrolled') enrolled.add();
      withJourney(msg, { ...result.journey, result: result.result });
      send(msg);
    }, { concurrency: 32, maxQueue: 2000, startQueueTimeoutMs: 30000 });
    statusLoop(node, k, () => {
      if (!engine || !def) return ['idle', 'waiting'];
      if (def.actionNodes.size === 0) return ['warn', 'no actions node'];
      const drain = def.draining()[0];
      if (drain) return ['ok', `v${drain.version} drain ${compact(drain.active)}`];
      return ['ok', `${compact(enrolled.sum(1440))}/day · v${engine.version}`];
    });
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-event (JRN-TRN-*)
  // ---------------------------------------------------------------------------
  function JourneyEvent(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const def = definitionOf(config);
    const applied = createRate();
    const ignored = createRate();
    let lastRetry = { at: 0, retries: 0 };
    let engine;
    k.onStart(async (attempt) => {
      if (!def) throw missingDef();
      engine = await def.whenReady(attempt.signal);
    }, { classify, startAlertMs: 30000 });
    k.onInput(async (msg, send) => {
      const entityId = entityOf(node, config, msg);
      const name = evaluate(node, config.eventType || 'msg', config.event || 'topic', msg);
      if (typeof name !== 'string' || !name) throw Object.assign(new Error('event name is empty'), { code: 'JRN_EVENT_INVALID' });
      const result = await engine.event(entityId, name, msg.payload, { trace: traceOf(msg) });
      if (result.applied) {
        applied.add();
        if (result.retries) lastRetry = { at: Date.now(), retries: result.retries };
        withJourney(msg, result.journey);
        send([msg, null]);
      } else {
        ignored.add();
        const { applied: _a, ...rest } = result;
        withJourney(msg, { def: engine.id, entityId, event: name, ...rest });
        send([null, msg]);
      }
    }, { concurrency: 64, maxQueue: 5000, startQueueTimeoutMs: 30000 });
    statusLoop(node, k, () => {
      if (!engine || !def) return ['idle', 'waiting'];
      if (def.actionNodes.size === 0) return ['warn', 'no actions node'];
      if (Date.now() - lastRetry.at < 60000) return ['warn', `CAS conflict x${lastRetry.retries}`];
      return ['ok', `${compact(applied.sum(60))}/h · ign ${compact(ignored.sum(60))}/h`];
    });
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-actions (JRN-ACT-*, JRN-TMR-*, JRN-UI-2)
  // ---------------------------------------------------------------------------
  function JourneyActions(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const def = definitionOf(config);
    const parsed = k.configure(config, {
      batch: { type: 'int', min: 1, max: 500, default: 50 },
      pollMs: { type: 'int', min: 20, max: 10000, default: 200 }
    });
    const actionNames = Array.isArray(config.actionNames) ? config.actionNames.filter((a) => typeof a === 'string') : [];
    const outputCount = actionNames.length + 1;
    const rates = new Map();
    let last = null;
    let engine;

    function rateOf(name) {
      let r = rates.get(name);
      if (!r) { r = createRate(); rates.set(name, r); }
      return r;
    }

    function actionMessage(data) {
      const journey = {
        def: data.def, version: data.version, entityId: data.entityId, from: data.from, to: data.to,
        trigger: data.trigger, action: data.action, transitionId: data.transitionId, rev: data.rev
      };
      if (data.link) journey.link = data.link;
      const msg = { _msgid: RED.util.generateId(), topic: data.action, payload: { vars: data.vars || {}, event: data.payload || {} }, redkern: { journey } };
      if (data.trace?.traceparent) msg.traceparent = data.trace.traceparent;
      if (data.trace?.tracestate) msg.tracestate = data.trace.tracestate;
      if (data.trace?.trace !== undefined) msg.redkern.trace = data.trace.trace;
      return msg;
    }

    function transitionMessage(data) {
      const payload = {
        event: 'journey_transition', def: data.def, version: data.version, entityId: data.entityId, from: data.from,
        to: data.to, trigger: data.trigger, transitionId: data.transitionId, rev: data.rev, at: new Date(data.at).toISOString()
      };
      if (data.link) payload.link = data.link;
      return { _msgid: RED.util.generateId(), topic: `journey/${data.def}/transition`, payload, redkern: { journey: { ...payload } } };
    }

    async function loop(signal) {
      while (!signal.aborted) {
        let batch;
        try {
          batch = await engine.claim(parsed.value.batch);
        } catch (error) {
          k.log.warn(`claim failed: ${error.message}`, { key: 'JRN_CLAIM_FAILED' });
          await kit.sleep(1000, signal).catch(() => {});
          continue;
        }
        const sent = [];
        for (const entry of batch) {
          if (entry.kind !== 'action' && entry.kind !== 'transition') continue;
          const index = entry.kind === 'transition' ? outputCount - 1 : actionNames.indexOf(entry.data.action);
          if (index === -1) {
            k.log.error(`no output for action ${entry.data.action}`, { key: 'JRN_OUTPUT_MISSING' });
            await engine.nack(entry.item, new Error('no output'));
            continue;
          }
          const out = new Array(outputCount).fill(null);
          out[index] = entry.kind === 'transition' ? transitionMessage(entry.data) : actionMessage(entry.data);
          node.send(out);
          if (entry.kind === 'action') {
            last = entry.data.action;
            rateOf(last).add();
          }
          sent.push(entry);
        }
        // ack after send (at least once, JRN-ACT-2)
        await Promise.all(sent.map((entry) => engine.ack(entry).catch((error) => {
          k.log.warn(`ack failed, item will be redelivered: ${error.message}`, { key: 'JRN_ACK_FAILED' });
        })));
        if (batch.length < parsed.value.batch) await kit.sleep(parsed.value.pollMs, signal).catch(() => {});
      }
    }

    k.onStart(async (attempt) => {
      if (!parsed.ok) throw new kit.ConfigError(parsed.errors);
      if (!def) throw missingDef();
      engine = await def.whenReady(attempt.signal);
      const missing = def.compiled.actions.filter((a) => !actionNames.includes(a));
      if (missing.length) {
        throw Object.assign(defError([{ path: 'actions', code: 'JRN_OUTPUTS_STALE', message: `no output for ${missing.join(', ')}: open the node and click Done to rebuild outputs` }]), { code: 'JRN_OUTPUTS_STALE' });
      }
      def.actionNodes.add(node.id);
      attempt.onClose(() => def.actionNodes.delete(node.id));
      const controller = new AbortController();
      attempt.onClose(() => controller.abort());
      const stop = () => controller.abort();
      attempt.signal.addEventListener('abort', stop, { once: true });
      k.track(loop(controller.signal), { label: 'actions loop', key: 'JRN_LOOP_FAILED' });
    }, { classify, startAlertMs: 30000 });
    statusLoop(node, k, () => {
      if (!engine) return ['idle', 'waiting'];
      if (!last) return ['ok', 'ready'];
      return ['ok', `last: ${last} ${compact(rateOf(last).sum(60))}/h`];
    });
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-exit (JRN-EXT-1)
  // ---------------------------------------------------------------------------
  function JourneyExit(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const def = definitionOf(config);
    const exited = createRate();
    let engine;
    k.onStart(async (attempt) => {
      if (!def) throw missingDef();
      engine = await def.whenReady(attempt.signal);
    }, { classify, startAlertMs: 30000 });
    k.onInput(async (msg) => {
      const entityId = entityOf(node, config, msg);
      const reason = evaluate(node, config.reasonType || 'str', config.reason || 'manual', msg);
      const result = await engine.exit(entityId, typeof reason === 'string' ? reason : 'manual', { payload: msg.payload, trace: traceOf(msg) });
      if (result.result === 'exited') exited.add();
    }, { concurrency: 32, maxQueue: 2000, startQueueTimeoutMs: 30000 });
    statusLoop(node, k, () => (engine ? ['ok', `${compact(exited.sum(60))}/h exited`] : ['idle', 'waiting']));
  }

  // ---------------------------------------------------------------------------
  // redkern-journey-query (JRN-QRY-1)
  // ---------------------------------------------------------------------------
  function JourneyQuery(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(this);
    const def = definitionOf(config);
    let engine;
    k.onStart(async (attempt) => {
      if (!def) throw missingDef();
      engine = await def.whenReady(attempt.signal);
    }, { classify, startAlertMs: 30000 });
    k.onInput(async (msg, send) => {
      const entityId = entityOf(node, config, msg);
      msg.payload = await engine.query(entityId);
      send(msg);
    }, { concurrency: 64, maxQueue: 2000, startQueueTimeoutMs: 30000 });
  }

  RED.nodes.registerType('redkern-journey-def', JourneyDef, {
    credentials: { redisUsername: { type: 'text' }, redisPassword: { type: 'password' } }
  });
  RED.nodes.registerType('redkern-journey-enroll', JourneyEnroll);
  RED.nodes.registerType('redkern-journey-event', JourneyEvent);
  RED.nodes.registerType('redkern-journey-actions', JourneyActions);
  RED.nodes.registerType('redkern-journey-exit', JourneyExit);
  RED.nodes.registerType('redkern-journey-query', JourneyQuery);
};
