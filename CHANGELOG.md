# Changelog

## 1.0.0 - unreleased

First implementation of the specification ("ТЗ: @redkern/node-red-journey"). Covers the scope of 1.0.0-alpha.1, alpha.2 and beta.1. Not published to npm: only 1.0.0 and above go to npm.

- Update Kit and ioredis dependencies; improve load-test acceptance checks and Node-RED catalog compatibility.
- Definition config node with JSON Schema plus semantic validation (reachability, path to final, final without transitions, timer ranges, guards), errors with JSON paths in the dialog and on deploy; up to two previous versions; migrations and `onRemoved: exit`.
- Enroll, event (applied / ignored), actions (outputs by action name plus `transition`), exit, query.
- Atomic transitions with revision CAS (state, timers and actions in the same script), 3 retries with jittered backoff, then `JRN_CAS_CONFLICT`.
- Redis transitions atomically commit active-state counters, the bounded transition stream and final-marker TTL with the state, timer and action changes.
- Transitions cancel only timers belonging to the prior state; a successful timer transition removes its claimed queue item in that same CAS.
- Timers and actions on the kit delayed queue, taken by any pod with an actions node; at-least-once with `transitionId` for dedupe; `actionTtl` and `dead` metric.
- Final markers with `retainFinal` TTL; `reenroll` never / after_final / restart.
- Editor: JSON editor with schema hints, live SVG state diagram with active counts, button to keep the current version as previous; actions outputs rebuilt by name.
- Sidebar "journeys": definitions, diagram with counts, queue depth, entity search, exit, migration batches, recount.
- Admin routes with read / data / write permissions and audit log lines.
- Metrics through the kit registry, internal listener on 9558 (`/health`, token-protected `/metrics`), Grafana dashboard and PrometheusRule.
- `testing` subpath: engine on the kit fake coord with a virtual clock.
- Final marker lifetime is part of the definition: `retainFinal` (root) and `retain` (per final state), default 90 days for `reenroll: never` and 1 day for `after_final` / `restart`. The config node no longer has a "Keep final" option.
- Compact storage: one-letter hash fields, base-36 timestamps, compact history, timers derived from the state instead of stored, timer queue items without data, deterministic `transitionId` (`<def>:<entityId>:<enrolledAt>:<rev>`). One active instance with one timer: 782 to 582 bytes; one history entry: 94 to 46 bytes.
