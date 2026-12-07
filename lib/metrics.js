'use strict';

// Prometheus text 0.0.4 registry for the kit metrics source (JRN-MET-1).
// entityId is never a label: cardinality is bounded by the definitions.
const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const DEFINITIONS = Object.freeze({
  redkern_journey_enrolled_total: { type: 'counter', help: 'Enroll attempts by result.' },
  redkern_journey_transitions_total: { type: 'counter', help: 'Applied transitions.' },
  redkern_journey_ignored_total: { type: 'counter', help: 'Events that did not cause a transition, by reason.' },
  redkern_journey_actions_total: { type: 'counter', help: 'Queue items handled by actions nodes, by action and result.' },
  redkern_journey_active: { type: 'gauge', help: 'Active instances per state (from the shared Redis counters; aggregate with max across pods).' },
  redkern_journey_timer_lag_seconds: { type: 'gauge', help: 'Largest timer lag observed by this process in the last minute.' },
  redkern_journey_cas_conflicts_total: { type: 'counter', help: 'Optimistic concurrency conflicts on instance updates.' },
  redkern_journey_queue_items: { type: 'gauge', help: 'Items in the definition queue (timers and pending actions) by state.' }
});

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labelKey(labels) {
  return Object.keys(labels).sort().map((name) => `${name}="${escapeLabel(labels[name])}"`).join(',');
}

function createRegistry() {
  const series = new Map();
  for (const name of Object.keys(DEFINITIONS)) series.set(name, new Map());

  function entry(name, labels) {
    const map = series.get(name);
    if (!map) throw new TypeError(`unknown metric ${name}`);
    const key = labelKey(labels);
    let item = map.get(key);
    if (!item) {
      item = { key, value: 0 };
      map.set(key, item);
    }
    return item;
  }

  return {
    inc(name, labels, by = 1) {
      entry(name, labels).value += by;
    },
    set(name, labels, value) {
      entry(name, labels).value = value;
    },
    get(name, labels) {
      return series.get(name).get(labelKey(labels))?.value ?? 0;
    },
    /** Drop gauge series of one definition before it is re-published. */
    resetGauge(name, def) {
      const map = series.get(name);
      for (const key of [...map.keys()]) if (key.includes(`def="${escapeLabel(def)}"`)) map.delete(key);
    },
    render() {
      const lines = [];
      for (const [name, definition] of Object.entries(DEFINITIONS)) {
        lines.push(`# HELP ${name} ${definition.help}`, `# TYPE ${name} ${definition.type}`);
        for (const item of series.get(name).values()) lines.push(`${name}{${item.key}} ${item.value}`);
      }
      return `${lines.join('\n')}\n`;
    }
  };
}

module.exports = { createRegistry, CONTENT_TYPE, DEFINITIONS };
