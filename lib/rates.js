'use strict';

// Per-node sliding counters for status texts (JRN-UI-4). One bucket per minute.
function createRate({ now = Date.now } = {}) {
  const buckets = new Map();
  function prune(minute) {
    for (const key of buckets.keys()) if (key <= minute - 1440) buckets.delete(key);
  }
  return {
    add(n = 1) {
      const minute = Math.floor(now() / 60000);
      buckets.set(minute, (buckets.get(minute) || 0) + n);
      prune(minute);
    },
    /** Events in the last windowMinutes. */
    sum(windowMinutes) {
      const minute = Math.floor(now() / 60000);
      let total = 0;
      for (const [key, value] of buckets) if (key > minute - windowMinutes) total += value;
      return total;
    }
  };
}

function compact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

module.exports = { createRate, compact };
