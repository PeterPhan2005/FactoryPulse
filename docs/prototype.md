# FactoryPulse · Industrial Equipment Monitoring & Maintenance

**v0.1 local portfolio implementation.** FactoryPulse is an original demo, not a Bosch product or a real-world industrial control system. All equipment, thresholds and telemetry are synthetic. Never connect to real equipment.

## Quick start (Mac M1, Linux, Windows)

Node.js **22.13+** (tested with 22.16.0). No npm dependencies or internet required after installing Node.

```sh
npm run start:prototype
```

Open http://localhost:8080. The server listens on `127.0.0.1` by default. If FlowDesk already uses port 8080, run `PORT=8081 npm run start:prototype` (macOS/Linux). The `data/factorypulse.sqlite` database is initialized and seeded on first startup, and persists across restarts. Node may print an experimental SQLite warning. Ctrl+C stops the server. `DB_PATH` can select a different database file. Do not expose this local demo or its known credentials to the Internet.

All accounts have password `FactoryPulseDemo!2026`:

| Email | Scope |
|---|---|
| manager@factorypulse.demo | Manager, Northstar |
| operator@factorypulse.demo | Operator, Northstar |
| tech@factorypulse.demo | Technician, Northstar |
| viewer@factorypulse.demo | Viewer, Northstar |
| admin@factorypulse.demo | Global admin, read/manager access both factories |
| other@factorypulse.demo | Manager, South Works |

Two factories, 15 simulated devices (12 Northstar and 3 South Works), 6 production lines, four metrics per device. Default sample interval 2 s. Default demo offline timeout 10 s. Data begins accruing on start; charts deliberately do not invent historical points. Login and most pages use actual APIs; simulator runs on the server, not the browser.

## Demo walkthrough

1. Sign in as manager. Overview and Live monitor update from stored telemetry. Open device L1-M01 and inspect the four sensor charts and configured rules.
2. Simulator → Run scenario → L1-M01 → OVERHEAT, 90 seconds, default target 95 °C. Three consecutive samples above 80 °C open a critical alert and auto incident. These are illustrative thresholds only.
3. Acknowledge alert and incident. Open the incident, create a corrective work order assigned to Taylor Chen (`tech`).
4. Sign out, sign in as technician. Open Work orders, start the order, optionally pause/resume, then complete with a repair note of at least 10 characters.
5. Sign in as manager. Stop the overheating scenario if still running. Three fresh samples at or below 75 °C clear the threshold alert; incident stays acknowledged. Resolve with a note after linked work is complete.
6. Try OFFLINE for 30 seconds, DUPLICATE or OUT_OF_ORDER for 30 seconds. Simulator counters reflect accepted, repeated and late packets for the selected factory. Late points remain in history but do not change live state or alert streaks.
7. Create a preventive plan due today, assigned to a technician. Scheduler runs every 30 seconds. It generates an occurrence and advances the due date, independent of completion.
8. Reports reconstruct observed state intervals from storage. Unknown time is excluded from availability and reported as coverage. MTTR and MTBF proxy are demonstration metrics; no claims about actual physical reliability.
9. Sign in as `other` to see the separate factory; `viewer` cannot perform writes. Notifications and audit log are persisted.

## Architecture implemented

```mermaid
flowchart LR
  S[Node device simulator] --> I[Ingestion and threshold rules]
  I --> DB[(SQLite WAL)]
  W[Offline scan and maintenance scheduler] --> DB
  API[Node HTTP REST API] --> DB
  API --> SSE[SSE invalidation hints]
  B[Browser SPA] -->|REST| API
  SSE --> B
```

Single process, one synchronous SQLite connection and serialized `BEGIN IMMEDIATE` transactions; no claim of distributed concurrency or MQTT delivery. The server-side simulator passes validated packet objects to the domain ingestion function. SSE tells clients to refetch persisted data, not a durable event bus. The simulator is seeded and supports eight scenarios. Device state, readings, packet identity, sessions, availability history, maintenance occurrences and scoped business objects are persisted. Business objects use indexed kind/factory plus JSON payload for this prototype. Telemetry is stored in indexed relational tables. A separate schema migration to PostgreSQL/TimescaleDB is a future task. Raw readings are pruned after 30 days by a periodic job; dedup metadata after 32 days, with additional receipt guard. Historical records may grow; no load test has been performed.

## Configuration

| Variable | Default |
|---|---|
| PORT | 8080 |
| HOST | 127.0.0.1 |
| DB_PATH | data/factorypulse.sqlite |
| SIMULATION_ENABLED | true |
| COOKIE_SECURE | false (local HTTP only) |

With `SIMULATION_ENABLED=false`, simulator and periodic background jobs are disabled. This prototype has no external telemetry endpoint. All factory timezones are UTC; report timestamps are explicit UTC; work order input uses browser local time converted to UTC.

## Testing and Docker

```sh
npm run test:prototype
```

Verified locally: Node 22.16.0, syntax checks and **14/14 automated tests** (HTTP, SQLite, domain, simulator and SSE). See `docs/prototype-test-output.txt` and `docs/verification.md`. Chromium blocked localhost navigation with `ERR_BLOCKED_BY_ADMINISTRATOR`; browser E2E, visual review, actual responsive behavior, Docker image build, GitHub Actions execution and GHCR publication are **not verified**.

Optional Docker (configuration supplied, not executed here):

```sh
docker compose -f compose.prototype.yml up -d --build
```

Docker binds port 8080 only on host loopback. Named volume stores SQLite. Use a separate port if necessary. CI workflow runs syntax and integration tests only. No deployment claim.

## Files

- `src/domain.mjs`: SQLite storage, simulator, rules, incidents, work orders, scheduling and analytics.
- `src/server.mjs`: HTTP routes, session/CSRF and scope authorization, static SPA, SSE.
- `public/`: original responsive dashboard (vanilla JS, CSS, SVG charts).
- `tests/api.test.mjs`: automated HTTP/domain and persistence tests.
- `docs/prototype-api.md`: implemented API subset, including request contracts.
- `docs/verification.md`: exact verification scope and known limitations.
- `BLUEPRINT.md`: original v1.0 target. `TASKS.md`: implementation status and migration path.

## Important limitations

Not a completed implementation of the supplied blueprint. Node.js/SQLite/vanilla JS replaced NestJS/PostgreSQL/TimescaleDB/React/TypeScript due to unavailable npm registry and Docker. No actual MQTT broker, distributed workers, Redis, Prometheus, Grafana, email, OpenAPI generator, public deployment or external auth. No public registration or user/factory administration UI/API; users are demo fixtures. Some equipment, sensor and rule management endpoints, archive, full CRUD, UI pagination, detailed filters, advanced reports and accessibility checks remain incomplete. API lists support page/pageSize, but UI displays a bounded first page; settings list uses first 50 rules. Some validation and lifecycle differences remain. No hardened production rate limiting, credential provisioning, distributed locks or security audit. Counters are in-memory per process and reset after restart. Do not use for real operations.
