'use strict';

const kit = require('@redkern/node-red-kit');
const { createRegistry, CONTENT_TYPE } = require('./metrics.js');

const palettes = new WeakMap();
const SETTINGS_TYPE = 'redkern-journey-def';
const INTERNAL_PORT = 9558;

function hasMetricsToken(RED) {
  const fromEnv = kit.readEnv('REDKERN_JOURNEY_METRICS_TOKEN');
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return true;
  const fromSettings = RED.settings?.redkernJourneyDefMetricsToken;
  return typeof fromSettings === 'string' && fromSettings.trim() !== '';
}

function notFound(defId) {
  return new kit.PublicError(404, `journey definition ${defId} is not deployed on this instance`, { code: 'JRN_DEF_NOT_FOUND' });
}

function badRequest(message, code = 'JRN_BAD_REQUEST') {
  return new kit.PublicError(400, message, { code });
}

function findDef(entries, defId) {
  if (typeof defId !== 'string' || !defId) throw badRequest('def is required');
  for (const entry of entries.values()) {
    if (entry.defId === defId) {
      const engine = entry.state.engine;
      if (!engine) throw new kit.PublicError(409, `journey definition ${defId} is starting`, { code: 'JRN_DEF_STARTING' });
      return { entry, engine };
    }
  }
  throw notFound(defId);
}

function requireEntity(value) {
  if (typeof value !== 'string' || !value) throw badRequest('entity is required');
  return value;
}

/**
 * One palette context per Node-RED runtime: kit init, metrics source, admin
 * routes (JRN-CTL-1) and the registry of deployed definitions.
 */
function initializePalette(RED) {
  let palette = palettes.get(RED);
  if (palette) return palette;
  const registry = createRegistry();
  const metricsToken = hasMetricsToken(RED);
  // KIT-HTTP-6: one listener is loopback-only or token-only. Without a metrics
  // token it serves a loopback /health; with one, /metrics and /health use it.
  const routes = [{
    method: 'GET',
    path: '/health',
    auth: metricsToken ? { token: 'metrics' } : 'local',
    handler: async (_request, response, owners) => {
      const defs = [];
      for (const owner of owners.values()) {
        const state = owner.node?.journey;
        if (state) defs.push({ id: state.compiled.ok ? state.compiled.id : null, status: state.status });
      }
      const ok = defs.every((d) => d.status === 'ready');
      response.status(ok ? 200 : 503).json({ ok, defs });
    }
  }];
  if (metricsToken) {
    routes.push({
      method: 'GET',
      path: '/metrics',
      auth: { token: 'metrics' },
      handler: async (_request, response) => response.text(registry.render(), CONTENT_TYPE)
    });
  }
  const rk = kit.init(RED, {
    domain: 'journey',
    settingsType: SETTINGS_TYPE,
    secrets: metricsToken ? { metrics: { required: true } } : {},
    metrics: { contentType: CONTENT_TYPE, metrics: () => registry.render() },
    internalServer: { port: INTERNAL_PORT, routes }
  });
  const defsById = new Map();
  const registries = [];
  const audit = rk.plugin({ id: 'admin' }).log;

  function route(method, path, permission, handler, handlerTimeoutMs) {
    const wrapped = async (request, response, entries) => {
      try {
        await handler(request, response, entries);
      } catch (error) {
        if (error?.name === 'JourneyError' && /_INVALID$|_TOO_LARGE$/.test(error.code)) throw badRequest(error.message, error.code);
        if (error?.name === 'JourneyError' && error.code === 'JRN_CAS_CONFLICT') throw new kit.PublicError(409, error.message, { code: error.code });
        throw error;
      }
    };
    const definition = { method, path, permission, handler: wrapped };
    if (handlerTimeoutMs) definition.handlerTimeoutMs = handlerTimeoutMs;
    registries.push(rk.createRouteRegistry(definition));
  }

  // read: definitions, versions, counters, queue depth (JRN-UI-3)
  route('GET', '/defs', rk.names.permRead, async (_request, response, entries) => {
    const defs = [];
    for (const entry of entries.values()) {
      const state = entry.state;
      let queue = null;
      if (state.engine) {
        try { queue = await state.engine.queueStats(); } catch { queue = null; }
      }
      defs.push({
        nodeId: entry.nodeId,
        name: entry.name,
        id: entry.defId,
        status: state.status,
        version: state.compiled.current.version,
        versions: state.compiled.versionList,
        definitions: Object.fromEntries(state.compiled.versionList.map((v) => [v, state.compiled.versions[v].source])),
        actions: state.compiled.actions,
        actionNodes: state.actionNodes.size,
        counts: state.counts,
        queue
      });
    }
    response.json({ defs });
  });

  // data: one instance with vars, timers and history (JRN-QRY-1, JRN-UI-3)
  route('GET', '/instance', rk.names.permData, async (request, response, entries) => {
    const { engine } = findDef(entries, request.query?.def);
    response.json(await engine.query(requireEntity(request.query?.entity)));
  });

  route('GET', '/recent', rk.names.permData, async (request, response, entries) => {
    const { engine } = findDef(entries, request.query?.def);
    const count = Math.min(200, Math.max(1, Number(request.query?.count) || 50));
    response.json({ transitions: await engine.recent(count) });
  });

  // write: manual event, exit, background migration, recount; all audited
  route('POST', '/event', rk.names.permWrite, async (request, response, entries) => {
    const body = request.body || {};
    const { engine } = findDef(entries, body.def);
    const entity = requireEntity(body.entity);
    if (typeof body.event !== 'string' || !body.event) throw badRequest('event is required');
    audit.info(`audit: manual event def=${body.def} entity=${entity} event=${body.event}`, { key: 'JRN_AUDIT' });
    response.json(await engine.event(entity, body.event, body.payload ?? {}, {}));
  });

  route('POST', '/exit', rk.names.permWrite, async (request, response, entries) => {
    const body = request.body || {};
    const { engine } = findDef(entries, body.def);
    const entity = requireEntity(body.entity);
    const reason = typeof body.reason === 'string' && body.reason ? body.reason : 'manual';
    audit.info(`audit: manual exit def=${body.def} entity=${entity} reason=${reason}`, { key: 'JRN_AUDIT' });
    response.json(await engine.exit(entity, reason, {}));
  });

  route('POST', '/migrate', rk.names.permWrite, async (request, response, entries) => {
    const body = request.body || {};
    const { entry, engine } = findDef(entries, body.def);
    const count = Math.min(1000, Math.max(1, Number(body.count) || 200));
    const report = await engine.migrateBatch(typeof body.cursor === 'string' ? body.cursor : '0', count);
    audit.info(`audit: migration batch def=${body.def} migrated=${report.migrated} exited=${report.exited}`, { key: 'JRN_AUDIT' });
    entry.state.counts = await engine.publishActive();
    response.json(report);
  }, 60000);

  route('POST', '/recount', rk.names.permWrite, async (request, response, entries) => {
    const body = request.body || {};
    const { entry, engine } = findDef(entries, body.def);
    audit.info(`audit: recount def=${body.def}`, { key: 'JRN_AUDIT' });
    const result = await engine.recount();
    entry.state.counts = await engine.publishActive();
    response.json({ scanned: result.scanned, counts: entry.state.counts });
  }, 120000);

  palette = {
    rk,
    registry,
    metricsToken,
    /** Claim a definition id on this runtime; duplicates are a config error. */
    claimDef(defId, nodeId) {
      const owner = defsById.get(defId);
      if (owner && owner !== nodeId) return false;
      defsById.set(defId, nodeId);
      return true;
    },
    releaseDef(defId, nodeId) {
      if (defsById.get(defId) === nodeId) defsById.delete(defId);
    },
    registerRoutes(nodeId, value) {
      for (const r of registries) r.add(nodeId, value);
      return () => {
        for (const r of registries) r.remove(nodeId);
      };
    }
  };
  palettes.set(RED, palette);
  return palette;
}

module.exports = { initializePalette, SETTINGS_TYPE, INTERNAL_PORT };
