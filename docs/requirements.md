# Requirements traceability

Source: ТЗ "@redkern/node-red-journey" (Claude Doc). `npm run verify:requirements` checks that every ID below is referenced in code, tests or observability files.

| ID | Summary | Where |
|---|---|---|
| JRN-DEF-1 | Definition is JSON in the `redkern-journey-def` config node (flows.json, SOX) | `resources/definition.js`, `nodes/journey.js` |
| JRN-DEF-2 | Event transition `{ to, when?, set?, actions? }`, variants as array, first true wins | `resources/definition.js` |
| JRN-DEF-3 | Guards without JSONata: `{ field, op, value }`, `any`, depth 2 | `resources/definition.js` |
| JRN-DEF-4 | `set` copies event values into `vars`, max 4 KB | `resources/definition.js`, `lib/engine.js` |
| JRN-DEF-5 | Timers `after`, 1m..365d, max 4 per state | `resources/definition.js` |
| JRN-DEF-6 | Deploy-time validation with JSON path; schema in repo | `resources/definition.js`, `resources/schema.json` |
| JRN-INS-1 | Instance hash, one hash tag per definition | `lib/keys.js`, `lib/engine.js` |
| JRN-INS-2 | Active instances without TTL; final marker with TTL `retainFinal` | `lib/engine.js` |
| JRN-TRN-1 | Event node, `ignored` reasons | `lib/engine.js`, `nodes/journey.js` |
| JRN-TRN-2 | Read, compute, CAS by `rev`; 3 retries then `JRN_CAS_CONFLICT` | `lib/engine.js` |
| JRN-TRN-3 | Concurrent events on pods: strict sequence by `rev` | tests |
| JRN-TRN-4 | History (20), stream `MAXLEN ~ 100000`, state counters committed atomically with the transition | `lib/engine.js`, `lib/store-redis.js` |
| JRN-ENR-1 | Enroll creates instance, timers, enter actions in one script | `lib/engine.js` |
| JRN-ENR-2 | `reenroll`: never, after_final, restart | `lib/engine.js` |
| JRN-TMR-1 | Timers on the kit delayed queue, taken by any pod with an actions node | `lib/engine.js` |
| JRN-TMR-2 | Timers fire through the same CAS; stale timers dropped; lag metric | `lib/engine.js` |
| JRN-ACT-1 | Actions queued in the transition script, delivered by any pod | `lib/engine.js`, `nodes/journey.js` |
| JRN-ACT-2 | Ack after send, at least once, dedupe on `transitionId:action` | `nodes/journey.js`, README |
| JRN-ACT-3 | Warning without actions node; `actionTtl` -> `dead` | `nodes/journey.js`, `lib/engine.js` |
| JRN-EXT-1 | Exit to pseudo-state `exited`, cancel timers and unsent actions, `onExit` | `lib/engine.js` |
| JRN-QRY-1 | Query returns state, vars, timers, last 20 transitions | `lib/engine.js` |
| JRN-VER-1 | Instance lives on its version; current + 2 previous kept | `resources/definition.js`, `lib/engine.js` |
| JRN-VER-2 | Removing a version with active instances fails the deploy | `lib/engine.js`, `nodes/journey.js`, editor |
| JRN-VER-3 | Migrations on next event/timer and background batches; `onRemoved: exit` | `lib/engine.js`, `lib/palette.js` |
| JRN-VER-4 | Status shows draining of old versions | `nodes/journey.js` |
| JRN-UI-1 | Dialog: JSON editor with schema, live SVG diagram, errors before deploy | `nodes/journey.html`, `resources/diagram.js` |
| JRN-UI-2 | Actions outputs by action name, `outputLabels`, last output `transition` | `nodes/journey.html`, `nodes/journey.js` |
| JRN-UI-3 | Sidebar "journeys" (`fa-code-fork`) | `nodes/journey.html`, `lib/palette.js` |
| JRN-UI-4 | Status texts | `nodes/journey.js`, `lib/rates.js` |
| JRN-CTL-1 | Admin routes with read/data/write permissions and audit | `lib/palette.js` |
| JRN-MET-1 | Metrics through the kit registry, port 9558 | `lib/metrics.js`, `lib/palette.js` |
| JRN-MET-2 | Dashboard and PrometheusRule | `observability/` |
| JRN-MET-3 | Trace context restored on actions; timers link to `transitionId` | `nodes/journey.js`, `lib/engine.js` |
| JRN-NFR-1 | Node.js >= 22, Node-RED >= 4.1 < 6, kit ^1.2.0, no external validator | `package.json`, `resources/definition.js` |
| JRN-NFR-2 | Up to 2 Redis requests per event, 700 events/s sustained acceptance, 1000 events/s stress profile, memory formula | `lib/engine.js`, `scripts/load-test.js`, README |
| JRN-NFR-3 | One definition in one cluster slot | `lib/keys.js` |
| JRN-NFR-4 | Fake coord with virtual clock in `testing` | `testing.js` |
| JRN-NR-1 | Node-RED Creating Nodes rules (KIT-NR-1..17), dynamic outputs | `nodes/journey.js`, `nodes/journey.html` |
