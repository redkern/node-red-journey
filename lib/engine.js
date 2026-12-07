'use strict';

const D = require('../resources/definition.js');
const { keysFor, isEntityId } = require('./keys.js');

const MAX_VARS_BYTES = 4096;
const MAX_PAYLOAD_BYTES = 32 * 1024;
const MAX_TRACE_BYTES = 1024;
const HISTORY = 20;
const MAX_TIMERS = 4;
const TIMER_DATA = 't';
const EVENT_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const REASON = /^[A-Za-z0-9_.:-]{1,64}$/;

const DEFAULTS = Object.freeze({
  actionTtlMs: 24 * 3600000,
  casRetries: 3,
  streamMaxLen: 100000,
  visibilityMs: 60000,
  casBackoffMs: 2,
  timerConcurrency: 16,
  maxAttempts: 10,
  retryDelayMs: 5000
});

class JourneyError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'JourneyError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function parseJson(text, fallback) {
  if (typeof text !== 'string') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

// Compact instance hash (JRN-INS-1, JRN-NFR-2). Short field names and short
// values keep small instances in Redis listpack encoding:
//   s state, v version, e enteredAt, n enrolledAt (base 36 ms), x vars JSON
//   (absent when empty), h history;
//   final marker: f final state, a at (base 36 ms), r reason.
// History: "<ms since enroll, base 36>,<to>,<trigger>" joined by ";", where the
// trigger is n (enroll), e<event>, t<in> (timer) or m (migrate).
const to36 = (n) => Math.max(0, Math.round(n)).toString(36);
const from36 = (text) => (typeof text === 'string' && text ? parseInt(text, 36) : 0);

function encodeTrigger(trigger) {
  if (trigger === 'enroll') return 'n';
  if (trigger === 'migrate') return 'm';
  if (trigger.startsWith('event:')) return `e${trigger.slice(6)}`;
  if (trigger.startsWith('timer:')) return `t${trigger.slice(6)}`;
  return `?${trigger}`;
}

function decodeTrigger(code) {
  const kind = code[0];
  const rest = code.slice(1);
  if (kind === 'n') return 'enroll';
  if (kind === 'm') return 'migrate';
  if (kind === 'e') return `event:${rest}`;
  if (kind === 't') return `timer:${rest}`;
  return rest;
}

function encodeHistory(hist, enrolledAt) {
  return hist.map(([at, to, trigger]) => `${to36(at - enrolledAt)},${to},${encodeTrigger(trigger)}`).join(';');
}

function decodeHistory(text, enrolledAt) {
  if (typeof text !== 'string' || !text) return [];
  return text.split(';').map((entry) => {
    const [at, to, trigger] = entry.split(',');
    return [enrolledAt + from36(at), to, decodeTrigger(trigger || '?')];
  });
}

function decode(rev, f) {
  if (!f || Object.keys(f).length === 0) return { exists: false, rev, final: null };
  if (f.f !== undefined) return { exists: true, rev, final: f.f, at: from36(f.a), reason: f.r || null };
  const enrolledAt = from36(f.n);
  return {
    exists: true,
    rev,
    final: null,
    state: f.s,
    version: Number(f.v),
    enteredAt: from36(f.e),
    enrolledAt,
    vars: f.x ? parseJson(f.x, {}) : {},
    hist: decodeHistory(f.h, enrolledAt)
  };
}

/** History entries are [at, to, trigger]; "from" is the previous "to". */
function expandHistory(hist) {
  let from = null;
  return (hist || []).map(([at, to, trigger], index) => {
    const item = { at, to, trigger };
    if (index > 0 || trigger === 'enroll') item.from = from;
    from = to;
    return item;
  });
}

/**
 * transitionId is deterministic: <def>:<entity>:<enrolledAt base 36>:<rev>.
 * It is unique (rev grows within one enrollment, enrolledAt separates
 * enrollments), equal on redelivery, and needs no storage: the link of a
 * timer is the id of the transition that entered the state.
 */
function transitionIdOf(defId, entityId, enrolledAt, rev) {
  return `${defId}:${entityId}:${to36(enrolledAt)}:${rev}`;
}

/** Timer item ids are t:<entityId>:<rev>:<index>; their data is just "t". */
function timerId(entityId, rev, index) {
  return `t:${entityId}:${rev}:${index}`;
}

function parseTimerId(id) {
  const parts = id.split(':');
  if (parts.length !== 4 || parts[0] !== 't') return null;
  return { entityId: parts[1], rev: Number(parts[2]), index: Number(parts[3]) };
}

function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value === undefined ? null : value));
}

function normalizePayload(payload) {
  if (payload === undefined || payload === null) return {};
  if (typeof payload !== 'object' || Array.isArray(payload)) return { value: payload };
  return payload;
}

/**
 * Journey engine for one compiled definition set. Independent of Node-RED;
 * the store is Redis (store-redis) or memory (store-memory, testing).
 * JRN-INS-*, JRN-TRN-*, JRN-ENR-*, JRN-TMR-*, JRN-ACT-*, JRN-EXT-1, JRN-QRY-1, JRN-VER-*.
 */
function createEngine({ compiled, store, clock = { now: Date.now }, options = {}, metrics, log, onTransition } = {}) {
  if (!compiled || compiled.ok !== true) throw new TypeError('compiled definition set is required');
  if (!store) throw new TypeError('store is required');
  const opts = { ...DEFAULTS, ...options };
  const def = compiled.current;
  const defId = compiled.id;
  const versions = compiled.versions;
  const keys = keysFor(defId);
  const queue = store.delayedQueue(keys.queue, { visibilityMs: opts.visibilityMs });
  const mlabels = (extra) => ({ def: defId, ...extra });
  const inc = (name, labels, by) => metrics?.inc(name, mlabels(labels), by);

  function checkEntity(entityId) {
    if (!isEntityId(entityId)) {
      throw new JourneyError('JRN_ENTITY_INVALID', 'entityId must be 1-96 characters of A-Z a-z 0-9 . _ -');
    }
  }

  function checkVars(vars) {
    if (bytes(vars) > MAX_VARS_BYTES) throw new JourneyError('JRN_VARS_TOO_LARGE', `vars exceed ${MAX_VARS_BYTES} bytes`);
  }

  function checkPayload(payload) {
    if (bytes(payload) > MAX_PAYLOAD_BYTES) throw new JourneyError('JRN_PAYLOAD_TOO_LARGE', `event payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }

  function cleanTrace(trace) {
    if (trace === undefined || trace === null) return undefined;
    return bytes(trace) <= MAX_TRACE_BYTES ? trace : undefined;
  }

  async function read(entityId) {
    const { rev, fields } = await store.readHash(keys.instance(entityId));
    return decode(rev, fields);
  }

  /** Build one atomic casHash call: state change, timers, actions, transition record. */
  function plan(p) {
    const now = p.now;
    const rev = p.inst.rev + 1;
    const e = p.entityId;
    const transitionId = transitionIdOf(defId, e, p.enrolledAt ?? p.inst.enrolledAt ?? now, rev);
    const target = p.to === 'exited' ? null : p.def.states[p.to];
    const isFinal = !target || target.final;
    const enter = p.enter === false || !target ? [] : target.enter;
    const actionNames = [...(p.actions || []), ...enter];
    const info = {
      def: defId,
      version: p.def.version,
      entityId: e,
      from: p.from,
      to: p.to,
      trigger: p.trigger,
      transitionId,
      rev,
      at: now
    };
    if (p.link) info.link = p.link;
    const add = [];
    actionNames.forEach((action, i) => {
      add.push({
        id: `a:${e}:${rev}:${i}`,
        dueAt: now,
        data: JSON.stringify({ k: 'a', ...info, action, vars: p.vars, payload: p.payload, trace: p.trace }),
        tags: [`a:${e}`]
      });
    });
    if (p.emitTransition !== false) add.push({ id: `x:${e}:${rev}`, dueAt: now, data: JSON.stringify({ k: 'x', ...info }) });
    if (!isFinal) {
      const base = p.timerBase ?? now;
      for (const t of target.after) {
        add.push({ id: timerId(e, rev, t.index), dueAt: Math.max(now, base + t.ms), data: TIMER_DATA });
      }
    }
    // Timers of the current state carry the current rev, so they are cancelled
    // by id (at most 4 per state); no per-entity tag set is kept for timers and
    // cancelling an absent id is a no-op (memory, JRN-NFR-2).
    const active = p.inst.exists && p.inst.final === null;
    const previousState = active ? versions[p.inst.version]?.states[p.inst.state] : null;
    const cancelCount = previousState ? (previousState.after?.length ?? 0) : (active ? MAX_TIMERS : 0);
    const cancel = Array.from({ length: cancelCount }, (_, i) => timerId(e, p.inst.rev, i));
    const cancelTags = p.cancelActions ? [`a:${e}`] : [];
    let set;
    let unset;
    if (isFinal) {
      set = { f: p.to, a: to36(now) };
      if (p.reason) set.r = p.reason;
      unset = ['s', 'v', 'e', 'n', 'x', 'h', 'l'];
      if (!p.reason) unset.push('r');
    } else {
      const enrolledAt = p.enrolledAt ?? now;
      const hist = [...(p.hist || []), [now, p.to, p.trigger]].slice(-HISTORY);
      set = {
        s: p.to,
        v: String(p.def.version),
        e: to36(p.enteredAt ?? now),
        n: to36(enrolledAt),
        h: encodeHistory(hist, enrolledAt)
      };
      unset = ['f', 'a', 'r', 'l'];
      const vars = p.vars || {};
      if (Object.keys(vars).length) set.x = JSON.stringify(vars);
      else unset.push('x');
    }
    // Final marker lifetime (JRN-INS-2): the final state's "retain", else the
    // definition's "retainFinal" (default 90d for reenroll never, 1d otherwise).
    const retainMs = isFinal ? (target?.retainMs ?? p.def.retainFinalMs) : null;
    return {
      info,
      isFinal,
      retainMs,
      cas: { expectRev: p.inst.rev, set, unset, queue: { key: keys.queue, add, cancel, cancelTags } }
    };
  }

  function bookkeeping(entityId, planned, counts) {
    const { info, isFinal } = planned;
    const key = keys.instance(entityId);
    return {
      countsKey: keys.counts,
      counts,
      streamKey: keys.stream,
      stream: {
        entity: entityId,
        from: info.from ?? '',
        to: info.to,
        trigger: info.trigger,
        id: info.transitionId,
        rev: info.rev,
        v: info.version,
        at: info.at
      },
      maxLen: opts.streamMaxLen,
      expire: isFinal ? { key, ms: planned.retainMs } : null,
      persist: isFinal ? null : key
    };
  }

  async function commit(entityId, planned, counts) {
    const key = keys.instance(entityId);
    const record = bookkeeping(entityId, planned, counts);
    if (typeof store.casHashAndRecord === 'function') {
      return { ...(await store.casHashAndRecord(key, planned.cas, record)), recorded: true };
    }
    return { ...(await store.casHash(key, planned.cas)), recorded: false };
  }

  async function finish(entityId, planned, counts, recorded = false) {
    const { info, isFinal } = planned;
    inc('redkern_journey_transitions_total', { from: info.from ?? '', to: info.to, trigger: info.trigger });
    try {
      if (!recorded) await store.after(bookkeeping(entityId, planned, counts));
    } catch (error) {
      log?.warn?.(`bookkeeping after transition failed: ${error.message}`, { key: 'JRN_BOOKKEEPING_FAILED' });
    }
    try { onTransition?.(info); } catch { /* status hooks never break a transition */ }
    return info;
  }

  /** Count the conflict and wait a short full-jitter backoff before the retry. */
  function conflict(attempt) {
    inc('redkern_journey_cas_conflicts_total', {});
    if (attempt === undefined || attempt >= opts.casRetries) return undefined;
    const ms = Math.random() * opts.casBackoffMs * 2 ** attempt;
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function ignored(reason, extra = {}) {
    inc('redkern_journey_ignored_total', { reason });
    return { applied: false, reason, ...extra };
  }

  // --- version handling (JRN-VER-1, JRN-VER-3) -------------------------------
  function removedPolicy(version) {
    if (def.migrations[String(version)]) return 'migrate';
    if (def.onRemoved === 'exit') return 'exit';
    return 'unknown';
  }

  async function migrateInstance(entityId, inst) {
    const map = def.migrations[String(inst.version)].states;
    const mapped = Object.hasOwn(map, inst.state) ? map[inst.state] : inst.state;
    if (!Object.hasOwn(def.states, mapped)) return exitInstance(entityId, inst, def, 'version_removed', {});
    const target = def.states[mapped];
    const planned = plan({
      def,
      entityId,
      inst,
      from: `v${inst.version}:${inst.state}`,
      to: mapped,
      trigger: 'migrate',
      enter: false,
      emitTransition: false,
      vars: inst.vars,
      payload: {},
      now: clock.now(),
      hist: inst.hist,
      enrolledAt: inst.enrolledAt,
      enteredAt: inst.enteredAt,
      timerBase: inst.enteredAt
    });
    const counts = [[`s:${inst.version}:${inst.state}`, -1], [`v:${inst.version}`, -1]];
    if (!target.final) counts.push([`s:${def.version}:${mapped}`, 1], [`v:${def.version}`, 1]);
    const res = await commit(entityId, planned, counts);
    if (!res.ok) {
      conflict();
      return { ok: false };
    }
    await finish(entityId, planned, counts, res.recorded);
    return { ok: true, result: 'migrated' };
  }

  async function exitInstance(entityId, inst, vdef, reason, meta) {
    const planned = plan({
      def: vdef,
      entityId,
      inst,
      from: inst.state,
      to: 'exited',
      trigger: 'exit',
      actions: vdef.onExit ? [vdef.onExit] : [],
      vars: inst.vars,
      payload: normalizePayload(meta.payload),
      trace: cleanTrace(meta.trace),
      now: clock.now(),
      reason,
      cancelActions: true
    });
    const counts = [[`s:${inst.version}:${inst.state}`, -1], [`v:${inst.version}`, -1]];
    const res = await commit(entityId, planned, counts);
    if (!res.ok) {
      conflict();
      return { ok: false };
    }
    const info = await finish(entityId, planned, counts, res.recorded);
    return { ok: true, result: 'exited', journey: { ...info, reason } };
  }

  /** Instance of a version that is no longer kept: migrate, exit or report. */
  async function resolveRemoved(entityId, inst) {
    const policy = removedPolicy(inst.version);
    if (policy === 'migrate') {
      const r = await migrateInstance(entityId, inst);
      return r.ok ? r.result : 'conflict';
    }
    if (policy === 'exit') {
      const r = await exitInstance(entityId, inst, def, 'version_removed', {});
      return r.ok ? 'version_removed' : 'conflict';
    }
    log?.warn?.(`instance ${entityId} has version ${inst.version}, which is not kept and has no migration`, { key: 'JRN_VERSION_UNKNOWN' });
    return 'version_unknown';
  }

  // --- public operations -------------------------------------------------------
  async function enroll(entityId, { vars = {}, payload, trace } = {}) {
    checkEntity(entityId);
    const initialVars = normalizePayload(vars);
    checkVars(initialVars);
    const eventPayload = normalizePayload(payload);
    checkPayload(eventPayload);
    for (let attempt = 0; attempt <= opts.casRetries; attempt += 1) {
      const inst = await read(entityId);
      const active = inst.exists && inst.final === null;
      if (active && def.reenroll !== 'restart') {
        inc('redkern_journey_enrolled_total', { result: 'already_active' });
        return { result: 'already_active', journey: { def: defId, version: inst.version, entityId, state: inst.state, rev: inst.rev } };
      }
      if (inst.exists && inst.final !== null && def.reenroll === 'never') {
        inc('redkern_journey_enrolled_total', { result: 'reenroll_blocked' });
        return { result: 'reenroll_blocked', journey: { def: defId, entityId, final: inst.final, at: inst.at, rev: inst.rev } };
      }
      const now = clock.now();
      const planned = plan({
        def,
        entityId,
        inst,
        from: active ? inst.state : null,
        to: def.initial,
        trigger: 'enroll',
        vars: initialVars,
        payload: eventPayload,
        trace: cleanTrace(trace),
        now,
        hist: [],
        enrolledAt: now,
        cancelActions: active
      });
      const counts = [[`s:${def.version}:${def.initial}`, 1], [`v:${def.version}`, 1]];
      if (active) counts.push([`s:${inst.version}:${inst.state}`, -1], [`v:${inst.version}`, -1]);
      const res = await commit(entityId, planned, counts);
      if (!res.ok) {
        await conflict(attempt);
        continue;
      }
      const info = await finish(entityId, planned, counts, res.recorded);
      inc('redkern_journey_enrolled_total', { result: 'enrolled' });
      return { result: 'enrolled', restarted: active, journey: info };
    }
    throw new JourneyError('JRN_CAS_CONFLICT', `enroll of ${entityId} conflicted ${opts.casRetries + 1} times`);
  }

  async function event(entityId, name, payload, { trace } = {}) {
    checkEntity(entityId);
    if (typeof name !== 'string' || !EVENT_NAME.test(name)) throw new JourneyError('JRN_EVENT_INVALID', 'event name must match ' + EVENT_NAME);
    const eventPayload = normalizePayload(payload);
    checkPayload(eventPayload);
    for (let attempt = 0; attempt <= opts.casRetries; attempt += 1) {
      const inst = await read(entityId);
      if (!inst.exists) return ignored('not_enrolled');
      if (inst.final !== null) return ignored('final', { final: inst.final });
      const vdef = versions[inst.version];
      if (!vdef) {
        const r = await resolveRemoved(entityId, inst);
        if (r === 'migrated' || r === 'conflict') continue;
        return ignored(r);
      }
      const state = vdef.states[inst.state];
      const variants = state && state.on[name];
      if (!variants) return ignored('no_transition', { state: inst.state });
      const ctx = { payload: eventPayload, vars: inst.vars };
      const chosen = D.selectTransition(variants, ctx);
      if (!chosen) return ignored('guard_false', { state: inst.state });
      const vars = chosen.set ? D.applySet(chosen.set, inst.vars, ctx) : inst.vars;
      checkVars(vars);
      const target = vdef.states[chosen.to];
      const planned = plan({
        def: vdef,
        entityId,
        inst,
        from: inst.state,
        to: chosen.to,
        trigger: `event:${name}`,
        actions: chosen.actions || [],
        vars,
        payload: eventPayload,
        trace: cleanTrace(trace),
        now: clock.now(),
        hist: inst.hist,
        enrolledAt: inst.enrolledAt
      });
      const counts = [[`s:${inst.version}:${inst.state}`, -1]];
      if (target.final) counts.push([`v:${inst.version}`, -1]);
      else counts.push([`s:${inst.version}:${chosen.to}`, 1]);
      const res = await commit(entityId, planned, counts);
      if (!res.ok) {
        await conflict(attempt);
        continue;
      }
      const info = await finish(entityId, planned, counts, res.recorded);
      return { applied: true, journey: info, retries: attempt };
    }
    throw new JourneyError('JRN_CAS_CONFLICT', `event ${name} for ${entityId} conflicted ${opts.casRetries + 1} times`);
  }

  async function exit(entityId, reason = 'manual', meta = {}) {
    checkEntity(entityId);
    const why = typeof reason === 'string' && REASON.test(reason) ? reason : 'manual';
    for (let attempt = 0; attempt <= opts.casRetries; attempt += 1) {
      const inst = await read(entityId);
      if (!inst.exists || inst.final !== null) return { result: 'not_active', journey: { def: defId, entityId } };
      const vdef = versions[inst.version] || def;
      const r = await exitInstance(entityId, inst, vdef, why, meta);
      if (r.ok) return r;
    }
    throw new JourneyError('JRN_CAS_CONFLICT', `exit of ${entityId} conflicted ${opts.casRetries + 1} times`);
  }

  async function query(entityId) {
    checkEntity(entityId);
    const inst = await read(entityId);
    if (!inst.exists) return { def: defId, entityId, exists: false };
    if (inst.final !== null) {
      return { def: defId, entityId, exists: true, active: false, final: inst.final, at: inst.at, reason: inst.reason, rev: inst.rev };
    }
    return {
      def: defId,
      entityId,
      exists: true,
      active: true,
      version: inst.version,
      state: inst.state,
      vars: inst.vars,
      enteredAt: inst.enteredAt,
      enrolledAt: inst.enrolledAt,
      timers: timersOf(inst),
      history: expandHistory(inst.hist),
      rev: inst.rev
    };
  }

  /** Pending timers of an active instance, derived from its state and enteredAt. */
  function timersOf(inst) {
    const state = versions[inst.version]?.states[inst.state];
    if (!state) return [];
    return state.after.map((t) => ({ in: t.in, to: t.to, dueAt: inst.enteredAt + t.ms }));
  }

  async function fireTimer(timer) {
    const data = { e: timer.entityId, r: timer.rev, i: timer.index };
    const inst = await read(data.e);
    // rev changes on every update, so a matching rev means the instance is
    // still in the state (and version) that scheduled this timer.
    if (!inst.exists || inst.final !== null || inst.rev !== data.r) return 'stale';
    const vdef = versions[inst.version];
    if (!vdef) {
      const r = await resolveRemoved(data.e, inst);
      return r === 'migrated' ? 'migrated' : 'stale';
    }
    data.s = inst.state;
    const t = vdef.states[data.s]?.after[data.i];
    if (!t) return 'stale';
    const target = vdef.states[t.to];
    const planned = plan({
      def: vdef,
      entityId: data.e,
      inst,
      from: data.s,
      to: t.to,
      trigger: `timer:${t.in}`,
      actions: t.actions,
      vars: inst.vars,
      payload: {},
      link: transitionIdOf(defId, data.e, inst.enrolledAt, inst.rev),
      now: clock.now(),
      hist: inst.hist,
      enrolledAt: inst.enrolledAt
    });
    const counts = [[`s:${inst.version}:${data.s}`, -1]];
    if (target.final) counts.push([`v:${inst.version}`, -1]);
    else counts.push([`s:${inst.version}:${t.to}`, 1]);
    const res = await commit(data.e, planned, counts);
    if (!res.ok) {
      conflict();
      return 'stale';
    }
    await finish(data.e, planned, counts, res.recorded);
    return 'fired';
  }

  // --- queue (JRN-TMR-*, JRN-ACT-*) -----------------------------------------------
  let lagWindow = { at: 0, max: 0 };
  function observeLag(ms) {
    const now = clock.now();
    if (now - lagWindow.at > 60000) lagWindow = { at: now, max: 0 };
    lagWindow.max = Math.max(lagWindow.max, Math.max(0, ms));
    metrics?.set('redkern_journey_timer_lag_seconds', mlabels({}), lagWindow.max / 1000);
  }

  /**
   * Claim up to n due items. Timers are applied here and acked; actions and
   * transition records are returned for the node to send, then ack().
   */
  async function claim(n) {
    const items = await queue.claim(n);
    // Items of one batch are independent (different entities, or guarded by
    // CAS for the same entity), so timers are applied concurrently.
    const handle = async (item) => {
      if (item.data === TIMER_DATA) {
        const timer = parseTimerId(item.id);
        if (!timer) {
          await queue.ack(item.id, item.token);
          return null;
        }
        observeLag(clock.now() - item.dueAt);
        try {
          const result = await fireTimer(timer);
          if (result !== 'fired' && result !== 'migrated') await queue.ack(item.id, item.token);
          inc('redkern_journey_actions_total', { action: 'timer', result });
          return { kind: 'timer', result, item };
        } catch (error) {
          await nack(item, error);
          return null;
        }
      }
      const data = parseJson(item.data, null);
      if (!data || !['a', 'x'].includes(data.k)) {
        await queue.ack(item.id, item.token);
        return null;
      }
      if (data.k === 'a' && clock.now() - data.at > opts.actionTtlMs) {
        await queue.ack(item.id, item.token);
        inc('redkern_journey_actions_total', { action: data.action, result: 'dead' });
        return { kind: 'dead', item, data };
      }
      return { kind: data.k === 'a' ? 'action' : 'transition', item, data };
    };
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(opts.timerConcurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await handle(items[index]);
      }
    });
    await Promise.all(workers);
    return results.filter(Boolean);
  }

  async function ack(entry) {
    const ok = await queue.ack(entry.item.id, entry.item.token);
    if (entry.kind === 'action') inc('redkern_journey_actions_total', { action: entry.data.action, result: 'sent' });
    return ok;
  }

  async function nack(item, error) {
    if (item.attempts >= opts.maxAttempts) {
      await queue.ack(item.id, item.token);
      const data = item.data === TIMER_DATA ? { k: 't' } : parseJson(item.data, {});
      inc('redkern_journey_actions_total', { action: data.k === 't' ? 'timer' : data.action || 'unknown', result: 'dead' });
      log?.error?.(`queue item ${item.id} dropped after ${item.attempts} attempts: ${error?.message || error}`, { key: 'JRN_ITEM_DEAD' });
      return false;
    }
    return queue.nack(item.id, item.token, clock.now() + opts.retryDelayMs);
  }

  async function queueStats() {
    const stats = await queue.stats();
    for (const [state, value] of Object.entries(stats)) metrics?.set('redkern_journey_queue_items', mlabels({ state }), value);
    return stats;
  }

  // --- counters, scans, migration (JRN-TRN-4, JRN-VER-2, JRN-VER-3) ---------------
  async function counts() {
    const raw = await store.readCounts(keys.counts);
    const byVersion = {};
    const byState = {};
    for (const [field, value] of Object.entries(raw)) {
      const n = Math.max(0, Number(value) || 0);
      const parts = field.split(':');
      if (parts[0] === 'v' && parts.length === 2) byVersion[parts[1]] = n;
      else if (parts[0] === 's' && parts.length === 3) {
        byState[parts[1]] = byState[parts[1]] || {};
        byState[parts[1]][parts[2]] = n;
      }
    }
    const total = Object.values(byVersion).reduce((a, b) => a + b, 0);
    return { versions: byVersion, states: byState, total };
  }

  async function publishActive() {
    const c = await counts();
    metrics?.resetGauge('redkern_journey_active', defId);
    const perState = {};
    for (const states of Object.values(c.states)) {
      for (const [state, n] of Object.entries(states)) perState[state] = (perState[state] || 0) + n;
    }
    for (const name of Object.keys(def.states)) if (!def.states[name].final) perState[name] = perState[name] || 0;
    for (const [state, n] of Object.entries(perState)) metrics?.set('redkern_journey_active', mlabels({ state }), n);
    return c;
  }

  /** Versions with active instances that are neither kept nor handled (JRN-VER-2). */
  function blockedVersions(c) {
    const blocked = [];
    for (const [version, n] of Object.entries(c.versions)) {
      if (n > 0 && !versions[version] && removedPolicy(version) === 'unknown') blocked.push({ version: Number(version), active: n });
    }
    return blocked;
  }

  async function scanInstances(cursor = '0', count = 200) {
    const res = await store.scan(keys.instancePattern, cursor, count);
    return { cursor: res.cursor, entities: res.keys.map((k) => k.slice(keys.instancePrefix.length)) };
  }

  /** One background migration batch for removed versions (JRN-VER-3). */
  async function migrateBatch(cursor = '0', count = 200) {
    const { cursor: next, entities } = await scanInstances(cursor, count);
    const report = { cursor: next, scanned: entities.length, migrated: 0, exited: 0, skipped: 0 };
    for (const entityId of entities) {
      if (!isEntityId(entityId)) continue;
      const inst = await read(entityId);
      if (!inst.exists || inst.final !== null || versions[inst.version]) continue;
      const r = await resolveRemoved(entityId, inst);
      if (r === 'migrated') report.migrated += 1;
      else if (r === 'version_removed') report.exited += 1;
      else report.skipped += 1;
    }
    return report;
  }

  /** Rebuild the state counters from the instances (repairs drift after crashes). */
  async function recount() {
    const next = {};
    let cursor = '0';
    let scanned = 0;
    do {
      const page = await scanInstances(cursor, 500);
      cursor = page.cursor;
      for (const entityId of page.entities) {
        if (!isEntityId(entityId)) continue;
        const inst = await read(entityId);
        scanned += 1;
        if (!inst.exists || inst.final !== null) continue;
        next[`s:${inst.version}:${inst.state}`] = (next[`s:${inst.version}:${inst.state}`] || 0) + 1;
        next[`v:${inst.version}`] = (next[`v:${inst.version}`] || 0) + 1;
      }
    } while (cursor !== '0');
    await store.writeCounts(keys.counts, next);
    return { scanned, counts: next };
  }

  async function recent(count = 50) {
    return store.readStream(keys.stream, count);
  }

  return Object.freeze({
    id: defId,
    version: def.version,
    compiled,
    keys,
    enroll,
    event,
    exit,
    query,
    claim,
    ack,
    nack,
    queueStats,
    counts,
    publishActive,
    blockedVersions,
    migrateBatch,
    recount,
    recent
  });
}

module.exports = { createEngine, JourneyError, DEFAULTS };
