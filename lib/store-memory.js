'use strict';

const { createFakeCoord } = require('@redkern/node-red-kit/testing');

/**
 * In-memory store over the kit fake coord and a virtual clock (JRN-NFR-4).
 * Key expiry is emulated: an expired key is replaced by a fresh physical key,
 * so the next read sees rev 0 exactly as Redis would after a TTL.
 */
function createMemoryStore({ clock, coord } = {}) {
  if (!clock || typeof clock.now !== 'function') throw new TypeError('clock with now() is required');
  const fake = coord || createFakeCoord({ clock });
  const generations = new Map();
  const expiresAt = new Map();
  const known = new Set();
  const counts = new Map();
  const streams = new Map();
  let streamSeq = 0;

  function physical(key) {
    const at = expiresAt.get(key);
    if (at !== undefined && at <= clock.now()) {
      expiresAt.delete(key);
      generations.set(key, (generations.get(key) || 0) + 1);
    }
    return `${key}:g${generations.get(key) || 0}`;
  }

  return {
    kind: 'memory',
    coord: fake,
    readHash: (key) => fake.readHash(physical(key)),
    casHash(key, options) {
      known.add(key);
      return fake.casHash(physical(key), options);
    },
    delayedQueue: (key, options) => fake.delayedQueue(key, options),

    async after({ countsKey, counts: deltas = [], streamKey, stream, maxLen, expire, persist }) {
      if (deltas.length) {
        const current = counts.get(countsKey) || {};
        for (const [field, delta] of deltas) current[field] = (current[field] || 0) + delta;
        counts.set(countsKey, current);
      }
      if (stream) {
        const list = streams.get(streamKey) || [];
        streamSeq += 1;
        list.push({ id: `${clock.now()}-${streamSeq}`, ...Object.fromEntries(Object.entries(stream).map(([k, v]) => [k, String(v)])) });
        if (list.length > maxLen) list.splice(0, list.length - maxLen);
        streams.set(streamKey, list);
      }
      if (expire) {
        physical(expire.key);
        expiresAt.set(expire.key, clock.now() + expire.ms);
      }
      if (persist) expiresAt.delete(persist);
    },

    async readCounts(key) {
      return { ...(counts.get(key) || {}) };
    },

    async writeCounts(key, value) {
      const next = {};
      for (const [field, n] of Object.entries(value)) if (n) next[field] = n;
      counts.set(key, next);
    },

    async readStream(key, count) {
      return (streams.get(key) || []).slice(-count).reverse();
    },

    async scan(pattern, cursor, count) {
      const prefix = pattern.replace(/\*$/, '');
      const all = [...known].filter((key) => key.startsWith(prefix)).sort();
      const start = Number(cursor) || 0;
      const keys = all.slice(start, start + count);
      const next = start + count >= all.length ? '0' : String(start + count);
      return { cursor: next, keys };
    },

    async del(key) {
      physical(key);
      generations.set(key, (generations.get(key) || 0) + 1);
      known.delete(key);
    },

    /** Test helper: stream entries oldest first. */
    stream(key) {
      return [...(streams.get(key) || [])];
    }
  };
}

module.exports = { createMemoryStore };
