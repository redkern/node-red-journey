# @redkern/node-red-journey

Node-RED palette for multi-step mechanics (onboarding, loyalty, reactivation) as persistent state machines: one definition in JSON reviewed with the flow, one instance per entity in Redis, timers and atomic transitions from every pod.

> **Version:** `1.0.0`. Implemented: definitions with validation and up to two previous versions, enroll, event, actions, exit, query, timers, migrations, editor dialog with a live diagram, the "journeys" sidebar, admin routes, metrics, dashboard and alerts. The originally specified checks on three real pods and a month of driver onboarding in dev have not been completed.

## Requirements

- Node.js 22 or newer
- Node-RED `>=4.1.0 <6.0.0`
- Redis 6.2 or newer (standalone or Cluster); `@redkern/node-red-kit` `^1.5.0` (coordination primitives) and `ioredis` come as dependencies

```sh
cd ~/.node-red
npm install @redkern/node-red-journey
```

Import `examples/driver-onboarding.json` for a complete flow.

## Nodes

| Node | In / out | Role |
|---|---|---|
| `redkern-journey-def` | config | Definition with versions and the Redis connection (role `shared`) |
| `redkern-journey-enroll` | 1 / 1 `result` | Enters an entity into the journey |
| `redkern-journey-event` | 1 / 2 `applied`, `ignored` | Applies an event to an entity as one atomic transition |
| `redkern-journey-actions` | 0 / N | One output per action of the definition plus `transition` for analytics |
| `redkern-journey-exit` | 1 / 0 | Forced exit, cancels timers and unsent actions |
| `redkern-journey-query` | 1 / 1 | State, vars, timers and history of an entity |

Category `redkern journey`, color `#E2B6E6`, log prefix `[redkern:journey]`.

## Definition

The definition is JSON inside the `redkern-journey-def` config node, so it is part of flows.json, goes through review and leaves the SOX trail of the flow history. The JSON Schema is in [`resources/schema.json`](resources/schema.json) (also exported as `@redkern/node-red-journey/schema.json`) for a future marketing CRM editor.

```json
{
  "id": "driver-onboarding", "version": 3, "entity": "driver",
  "initial": "welcomed", "reenroll": "never",
  "states": {
    "welcomed": { "enter": ["welcome_push"],
      "on": { "trip_completed": { "to": "activated", "set": { "vars.firstTripAt": "payload.ts" } } },
      "after": [ { "in": "72h", "to": "reminded" } ] },
    "reminded": { "enter": ["reminder_sms"],
      "on": { "trip_completed": { "to": "activated" } },
      "after": [ { "in": "7d", "to": "expired" } ] },
    "activated": { "enter": ["give_bonus"], "final": true },
    "expired": { "final": true }
  }
}
```

- **Transitions** `on.<event>`: `{ to, when?, set?, actions? }`, or an array of them; the first variant whose `when` holds wins. `enter` actions belong to the state, `actions` to the transition. A variant without `when` must be the last one.
- **Guards** (no JSONata): `when` is a list of `{ field, op, value }` that must all hold; `{ "any": [ ... ] }` holds when one of its conditions does (depth 2). `field` is a path in the event payload (`city`, `payload.city`) or in the instance vars (`vars.trips`). Ops: `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`, `exists`. Comparisons never coerce types.
- **set** copies values from the event (`payload.*`) or vars (`vars.*`) into `vars`. Vars are limited to 4 KB per instance.
- **Timers** `after`: `in` is `30m`, `72h`, `7d`, from 1 minute to 365 days, at most 4 per state.
- **reenroll**: `never` (default, while the final marker lives), `after_final`, or `restart` (an active instance leaves and starts again).
- **retainFinal / retain**: how long a finished instance is remembered. `retain` on a final state (`"activated": { "final": true, "retain": "180d" }`) overrides `retainFinal` of the definition (`"retainFinal": "30d"`). Default 90 days for `reenroll: never`; 1 day for `after_final` and `restart`, where the marker only shows the result. From 1m to 3650d.
- **onExit**: optional action sent on a forced exit.

Validation runs in the dialog and again on deploy: every state reachable from `initial`, a path to a final state from every other state, no transitions out of final states, known targets, an output for every action. An invalid definition shows its problems with a JSON path in the dialog; on deploy it gives a red `JRN_DEF_INVALID` status and its nodes do not start.

## Message contract

Every node writes `msg.redkern.journey = { def, version, entityId, from, to, trigger, action, transitionId, rev }` and keeps other message properties. `trigger` is `enroll`, `event:<name>`, `timer:<in>`, `exit` or `migrate`.

- **enroll** reads the entity id (msg, flow, global, env or a string) and optional initial vars; `result` is `enrolled`, `already_active` or `reenroll_blocked`.
- **event** reads the entity id and the event name (default `msg.topic`); `msg.payload` is the event payload (at most 32 KB). Ignored events carry `reason`: `not_enrolled`, `no_transition`, `guard_false`, `final` (or `version_unknown` / `version_removed`).
- **actions**: `msg.topic` is the action, `msg.payload = { vars, event }` (instance vars after the transition and the payload of the event that caused it). The last output gets one message per transition with `msg.payload.event = "journey_transition"` for the team's standard analytics event.

`transitionId` is `<def>:<entityId>:<enrolledAt base 36>:<rev>`: unique per transition, the same on every redelivery of its actions, and the dedupe key for side effects.

## Delivery and consistency

- **Atomic transitions.** A transition is two Redis requests: read the instance, evaluate `when` and `set` in JavaScript, then one CAS script that checks `rev`, changes the state, cancels the previous state's timers, schedules the new ones, queues actions, updates active-state counters, appends the transition stream and applies the final-marker TTL. A changed `rev` means another pod won: the event is retried up to 3 times with fresh state (short jittered backoff), then fails with `JRN_CAS_CONFLICT` to a Catch node.
- **Ordering.** Two events for the same entity on different pods give a strict sequence of transitions by `rev`, with no lost update. Which of them comes first is not guaranteed.
- **Actions are at least once.** Timers and actions live in the definition's kit delayed queue. Any pod with an actions node for the definition takes them, sends, then acks. A pod that dies between send and ack makes the action come again after the visibility timeout (60 s). Deduplicate side effects with the key `transitionId + ":" + action`, for example with a flow-control dedupe node or any idempotency store:

  ```
  [journey actions] --> [dedupe key = msg.redkern.journey.transitionId + ":" + msg.topic] --> [send push]
  ```

- **No actions node, no actions.** Without an actions node for a definition on the instance, actions wait in the queue and enroll/event show `no actions node`. An action older than `actionTtl` (default 24 h) is counted as `dead` and not sent late.
- **Frequency caps across mechanics** belong to flow-control after the actions node, not to journey.
- **Final marker.** A finished instance shrinks to `{ final, at }` with a TTL from `retain` / `retainFinal` (default 90 days for `never`) to enforce `reenroll`. Pick the period from the mechanic: a duplicate-event guard for onboarding needs days, a reactivation cooldown needs its cooldown. Under `volatile-*` eviction Redis may evict this marker earlier; an evicted marker allows a new enroll. Active instances have no TTL and are never evicted by `volatile-lru`.
- **Counters** of active instances per state and the transition stream are updated atomically with the state transition. `Recount` in the sidebar (or `POST /redkern/journey/recount`) remains available to repair counters after operational intervention or historical bugs.

## Versions

An instance finishes on the version it entered with; new enrolls take the current version. The config node keeps the current version and up to two previous ones (tab *Previous versions*; the button *Keep current as previous, start next version* does the bookkeeping). Changing a mechanic is deploying a new version next to the old one.

A deploy that drops a version which still has active instances fails with the count, unless the current definition says what to do with them:

```json
"migrations": { "2": { "states": { "old_state": "new_state" } } }
```

Migration happens on the next event or timer of the instance through the same CAS; timers are rescheduled from the time the instance entered its state. The sidebar button *Migrate batch* (write permission) moves the rest in batches. The alternative is `"onRemoved": "exit"`, which exits such instances with `reason: version_removed`. Enroll status shows draining, for example `v2 drain 1.2k`.

## Editor

- Definition dialog: Node-RED JSON editor (with schema hints in Monaco), validation as you type, and a live SVG diagram of the states with active counts per state when the definition is deployed.
- Actions node: outputs come from the definition's actions with `outputLabels`. When the list changes, open the node and click Done: outputs are rebuilt by action name, so wires do not shift. An actions node with a missing output does not start (`JRN_OUTPUTS_STALE`).
- Sidebar `journeys` (`fa-code-fork`): definitions with versions, a diagram with active counts per state, queue depth, entity search with state, timers and history, exit, migration and recount.

## Admin routes

Routes live under `httpAdmin` at `/redkern/journey/*` and need `adminAuth` (without it they answer 503 `ADMIN_AUTH_REQUIRED`):

| Route | Permission | Purpose |
|---|---|---|
| `GET /defs` | `redkern.journey.read` | Definitions, versions, counters, queue depth |
| `GET /instance?def=&entity=` | `redkern.journey.data` | One instance with vars |
| `GET /recent?def=&count=` | `redkern.journey.data` | Last transitions from the stream |
| `POST /event` | `redkern.journey.write` | Manual event (audited) |
| `POST /exit` | `redkern.journey.write` | Manual exit (audited) |
| `POST /migrate` | `redkern.journey.write` | Background migration batch (audited) |
| `POST /recount` | `redkern.journey.write` | Rebuild state counters (audited) |

A definition changes only by deploy.

## Metrics and observability

Metrics go through the kit metrics registry (the prometheus palette scrapes them); no prometheus palette is needed. The internal listener on port `9558` (`REDKERN_JOURNEY_INTERNAL_PORT`) serves `/redkern/journey/health` on loopback; with `REDKERN_JOURNEY_METRICS_TOKEN` (32+ characters) it also serves `/redkern/journey/metrics` and both routes require `Authorization: Bearer <token>`. `REDKERN_JOURNEY_ENABLED=false` disables the palette.

| Metric | Labels |
|---|---|
| `redkern_journey_enrolled_total` | def, result |
| `redkern_journey_transitions_total` | def, from, to, trigger |
| `redkern_journey_ignored_total` | def, reason |
| `redkern_journey_actions_total` | def, action, result (`sent`, `dead`; `timer` with `fired`, `stale`, `migrated`) |
| `redkern_journey_active` | def, state |
| `redkern_journey_timer_lag_seconds` | def |
| `redkern_journey_cas_conflicts_total` | def |
| `redkern_journey_queue_items` | def, state |

Cardinality is bounded by the definitions; `entityId` is never a label. `redkern_journey_active` and the queue gauges come from shared Redis counters, so every pod reports the same value: aggregate with `max`.

`observability/dashboard.json` is a Grafana dashboard with the state funnel; `observability/prometheus-rule.yaml` alerts on timer lag over 5 minutes, dead actions, ignored events 5x above the week before, and growing CAS conflicts.

Actions restore the trace context of the event that caused them (`msg.traceparent`, `msg.tracestate`, `msg.redkern.trace`). An action caused by a timer starts a new trace and carries `msg.redkern.journey.link` with the `transitionId` that scheduled the timer.

## Redis sizing

All keys of a definition share the hash tag `{<defId>}`, so each definition lives in one Redis Cluster slot and transitions stay single-slot scripts. Keys: `redkern:jrn:{<defId>}:i:<entityId>` (instance), `:q*` (kit queue), `:c` (counters), `:log` (stream, `MAXLEN ~ 100000`).

Measured on Redis 7 (one pending timer, short vars):

- instance hash: about 200 bytes with empty vars, plus about 46 bytes per history entry (the last 20 are kept);
- each pending timer: about 380 bytes in the kit queue (the item id is stored in its three structures);
- each pending action: about 700 bytes until it is sent;
- each final marker: about 225 bytes until its `retain` period ends;
- the transition stream: about 100 bytes per entry, capped at 100,000 entries.

So a definition costs roughly `active × (200 + 46 × history + 380 × timers) + vars + finished in the retain period × 225` bytes: 10 million active instances with one timer and three transitions in their history are about 7 GB, and 1 million drivers finishing within 90 days add about 225 MB. The instance hash uses one-letter fields and base-36 timestamps, timers are derived from the state and its entry time, and timer items carry no data, so small instances stay in Redis listpack encoding. Use a separate Redis above about 1 million active instances, and split very large mechanics into several definitions (for example per city) so they spread over cluster slots.

## Testing helpers

```js
const { createTestJourney } = require('@redkern/node-red-journey/testing');

const j = createTestJourney({ definition });
await j.engine.enroll('drv-1');
await j.drain();                      // actions due now
const sent = await j.advance(72 * 3600 * 1000); // virtual clock: timers fire in milliseconds
```

`createTestJourney` runs the engine on the kit fake coord with a virtual clock (`@redkern/node-red-kit/testing`), so "72 hours without a trip" is a unit test.

## Development

```sh
npm ci
npm test                    # unit, virtual clock
npm run test:integration    # real redis-server (spawned, or REDIS_HOST/REDIS_PORT) and Node-RED runtime
npm run test:load           # INSTANCES, RATE, PODS, DURATION_S, LOAD_MIN_THROUGHPUT, LOAD_MAX_P99_MS, LOAD_MAX_TIMER_LAG_S
npm run verify:requirements # every JRN-* requirement is referenced
npm run check:pack
npm run build:schema        # regenerate resources/schema.json
```

The load test drains enrollment actions before timing event throughput, counts only applied events, and includes completion of all submitted events in the throughput window. JRN-NFR-2 requires at least 700 achieved events/s, p99 <= 10 ms and timer lag <= 5 s. Thresholds use unrounded values, so set a target above 700 to allow for scheduling overhead. Timer acceptance requires `DURATION_S > 70` and at least one timer to fire during the load; shorter runs are diagnostic only. `LOAD_MIN_THROUGHPUT`, `LOAD_MAX_P99_MS` and `LOAD_MAX_TIMER_LAG_S` can override the default thresholds for diagnostics.

Four local runs with Kit 1.5.0 and ioredis 6.1.1 (Node 26.13.1, Redis 8.10.1 without persistence, 100,000 instances, 80 s, three engine clients in one process) had different outcomes. At a target of 720 events/s, two runs achieved 719.93 and 719.95 events/s, with p99 7.18 and 8.20 ms and timer lag 2.585 and 2.075 s. At 750 events/s, two runs achieved 749.88 and 749.90 events/s, with timer lag 2.256 and 3.466 s, but p99 137.21 and 105.89 ms exceeded the threshold. These are not real pods or production-like Redis; verify performance on three real pods with production Redis persistence settings.

Requirement IDs (`JRN-*`) are listed in [docs/requirements.md](docs/requirements.md).

## Releases

The manually triggered bootstrap workflow stages `0.0.1-bootstrap` only when the package does not exist, using the `NPM_BOOTSTRAP_TOKEN` secret in the `npm` GitHub environment. npm creates the public placeholder `0.0.0-stage`; the staged version is not public unless approved and should be rejected after bootstrap. The placeholder is not a stable release. Configure Trusted Publishing for `release.yml` and the `npm` environment after bootstrap. Stable version tags run CI and publish with Trusted Publishing.

## Security and support

Report vulnerabilities through GitHub Private Vulnerability Reporting or to security@redkern.com. For general support, use GitHub issues or support@redkern.com. See [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
