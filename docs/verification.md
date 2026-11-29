# Verification — v0.1

Environment: Linux container, Node v22.16.0. `npm run verify` passed: JS syntax checks and 14 automated tests, no skips. Tests use isolated in-memory or temporary SQLite databases, real HTTP on loopback, controlled clocks, server-side simulator and SSE. See the raw TAP output in `test-output.txt`.

Coverage: session/CSRF/origin checks; cross-factory isolation; role restrictions; duplicate and conflicting packet identity; validation; late data; threshold hysteresis; incident/alert acknowledgement; active rule edit guard; incident resolution blockers; technician assignment and optimistic version checks; recovery; offline detection; preventive plan dedup; reporting interval reconciliation; null gaps; scoped notifications; simulator duplicate/out-of-order; restart persistence; manual creation idempotency; HTTP scenario creation and SSE updates; simulated overheat and recovery.

Not verified: all eight scenario modes individually end to end; browser rendering/interaction/visual layout (Chromium direct localhost navigation returned `net::ERR_BLOCKED_BY_ADMINISTRATOR`); Docker builds; GitHub Actions; GHCR; performance/load; MQTT/TimescaleDB (not implemented); full security review. No screenshots are included because the browser test did not reach the application. A real HTTP health smoke returned status ok. No artificial screenshots or benchmarks.

Environment limitations: Docker executable absent, npm registry DNS lookup failed `EAI_AGAIN`. Design decisions: no third-party npm dependency, in-process simulation, SQLite rather than TimescaleDB, REST + SSE rather than Socket.IO. This is a prototype, not completed P0. See README and TASKS for scope differences.
