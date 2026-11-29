# Verification

Date 2026-11-29 (Asia/Ho_Chi_Minh). Local ARM64 machine with 16 GiB RAM, Node 24.18.0 for host checks, Node 22.22.2 in the candidate service images, Docker Engine 29.1.3, Compose v2.40.3-desktop.1, PostgreSQL 17.7 and TimescaleDB 2.24.0. The workspace has no Git metadata, so there is no commit SHA for this local run.

## Reproduce

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run verify
docker compose up -d --build --wait
npm run smoke:load
```

`npm run verify` allocates an isolated Compose project and test volumes, builds backend and web image candidates, and tests the resulting containers. It tears down the isolated resources afterward. `npm run test:prototype` exercises the preserved SQLite baseline. `npm run smoke:load` reads message and reading counts from the default running Compose deployment over a bounded window.

## Observed results

| Check | Result |
|---|---|
| `npm run lint`, `npm run typecheck`, `npm run build` | Passed. Vite reported third-party bundle warnings and a large entry chunk. |
| `npm run test:unit` | 14/14 Jest cases passed. |
| `npm run test:prototype` | 14/14 SQLite baseline cases passed. |
| Isolated candidate images, integration | 14/14 Jest/Supertest cases passed against real MQTT, TimescaleDB, Redis and Mailpit. |
| Isolated candidate images, browser | 3/3 Playwright Chromium cases passed, including the manager/operator/technician workflow, preventive generation, keyboard navigation at 375 px, 768 px view and admin factory switching. |
| `npm run test:observability` | Prometheus scraped the API, ingestion, worker and simulator. Grafana returned the provisioned dashboard and a healthy Prometheus datasource. |
| `npm audit --omit=dev --audit-level=high` | 0 production dependency findings. The full audit reported 18 moderate development dependency entries involving transitive `glob` and `minimatch`. |

The successful candidate-image replay used the following exact tags in the local Docker engine.

```sh
FACTORYPULSE_BACKEND_IMAGE=factorypulse-backend:fpverify-11102 \
FACTORYPULSE_WEB_IMAGE=factorypulse-web:acceptance-refresh \
sh scripts/verify.sh images
```

The local backend image ID was `sha256:45c24710e9fffa1d2cea131610e5f84225ce5efe7a94dc638d7f4fe755c43dca`. The web image ID was `sha256:aad8b80b5af9c15364aff7dd2c3fd1ef0e3d8012f8e203e510e6917c07183b35`. Recreating the local Compose services kept the TimescaleDB volume. Its MQTT message count increased from 11,868 to 11,892 across the backend refresh. The generated OpenAPI service metadata contains 69 public paths. [OpenAPI snapshot](openapi.json)

## Observed smoke sample

A 15-second default-fleet sample starting at 2026-11-29 20:59:32 (Asia/Ho_Chi_Minh) saw 12 distinct devices, 84 committed live messages and 336 readings. The observed rate was 5.6 messages per second and p95 reception lag was 65.85 ms. Reception lag measures published observation time to ingestion receipt. It excludes database commit time and reflects this short local sample while the separate verification project was running.

Screenshots come from the running Compose deployment and Playwright fixture. [Overview](screenshots/overview.png) · [Device telemetry](screenshots/device.png) · [Incident](screenshots/incident.png) · [Work order](screenshots/work-order.png) · [Mobile](screenshots/mobile.png) · [Grafana](screenshots/grafana.png)

## Acceptance scope

- The MQTT database pause test observes the ingestor's non-ACK retry log with a numeric packet ID, resumes PostgreSQL and checks that the fixture message ID has one stored reading.
- The broker restart test queues an actual message while the subscriber is stopped, restarts Mosquitto and verifies redelivery under the persistent subscriber session.
- The Redis pause test checks that a notification is committed while publication is pending, then checks that the outbox drains after Redis returns.
- The suites cover cross-factory requests and socket room scope, refresh rotation and reuse, anonymous authentication and MQTT ACLs, retained-packet rejection, ordered and late packets, alert hysteresis, incident resolution guards, assigned technician actions, local maintenance dates, simulator lease expiry and restart, chunk retention and browser workflows.
- The automated coverage is a subset of the full P01–P58 and E01–E09 catalog. Remaining acceptance coverage includes the full concurrency matrix, deployment-specific MQTT connection-limit permutations, each scenario under service failures, and a full accessibility audit.
- No GitHub Actions or GHCR run has been observed from this workspace. The workflow defines delivery of locally tested image IDs through artifact transfer. An actual GitHub run is required to record registry digests.
