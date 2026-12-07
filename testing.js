'use strict';

// Test helpers: the journey engine over the kit fake coord and a virtual
// clock, so "72 hours without a trip" runs in milliseconds (JRN-NFR-4).
const { createVirtualClock } = require('@redkern/node-red-kit/testing');
const D = require('./resources/definition.js');
const { createEngine } = require('./lib/engine.js');
const { createMemoryStore } = require('./lib/store-memory.js');
const { createRegistry } = require('./lib/metrics.js');

/**
 * @param {{ definition: object|string, previous?: Array<object>|string, start?: number, clock?: object, store?: object, options?: object }} input
 */
function createTestJourney(input) {
  const compiled = D.compileSet({ definition: input.definition, previous: input.previous ?? [] });
  if (!compiled.ok) {
    const error = new Error(`invalid definition: ${compiled.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    error.code = 'JRN_DEF_INVALID';
    error.errors = compiled.errors;
    throw error;
  }
  const clock = input.clock || createVirtualClock(input.start ?? Date.UTC(2027, 0, 1));
  const store = input.store || createMemoryStore({ clock });
  const metrics = input.metrics || createRegistry();
  const engine = createEngine({ compiled, store, clock, metrics, options: input.options });

  /** Claim and ack everything due now; returns sent actions and transitions. */
  async function drain(max = 1000) {
    const sent = [];
    for (;;) {
      const batch = await engine.claim(100);
      if (!batch.length) break;
      for (const entry of batch) {
        if (entry.kind === 'action' || entry.kind === 'transition') {
          sent.push({ kind: entry.kind, ...entry.data });
          await engine.ack(entry);
        } else if (entry.kind === 'timer') sent.push({ kind: 'timer', result: entry.result });
      }
      if (sent.length >= max) break;
    }
    return sent;
  }

  /** Advance the virtual clock and run every timer and action that became due. */
  async function advance(ms) {
    clock.advance(ms);
    return drain();
  }

  return { engine, store, clock, metrics, compiled, drain, advance };
}

module.exports = { createTestJourney, createVirtualClock, createMemoryStore };
