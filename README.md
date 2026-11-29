# FactoryPulse

FactoryPulse monitors simulated manufacturing equipment and manages maintenance across two fictional factories. The demo takes synthetic readings from a Node simulator through MQTT and TimescaleDB to alerts, incidents, work orders and live charts.

## Quick start

Run from this directory with Docker and Compose v2. The first build downloads npm dependencies and container images.

```sh
docker compose up -d --build --wait
docker compose ps
```

Open <http://localhost:8080>. The application binds to the host's loopback interface. Mailpit is at <http://127.0.0.1:8025>. Swagger is available at <http://localhost:8080/api/docs> in the local demo.

Every demo account uses `FactoryPulseDemo!2026`.

| Account | Permissions |
|---|---|
| `admin@factorypulse.demo` | Global admin across both factories |
| `manager@factorypulse.demo` | Manager at Northstar |
| `operator@factorypulse.demo` | Operator at Northstar |
| `tech@factorypulse.demo` | Assigned technician at Northstar |
| `viewer@factorypulse.demo` | Read-only access at Northstar |
| `other@factorypulse.demo` | Manager at South Works |

`docker compose down` keeps the database and broker volumes. If port 8080 is occupied, set both `WEB_PORT` and `APP_ORIGIN`, for example `WEB_PORT=8081 APP_ORIGIN=http://localhost:8081`. See [.env.example](.env.example).

## Demo walkthrough

1. Sign in as the manager and open **Equipment → Assembly motor 1**. The live readings come from TimescaleDB. The chart history also contains the demo seed.
2. In **Simulator**, start **Overheat** for `north-l1-m01` for 90 seconds. The temperature must exceed the configured threshold for three consecutive live packets.
3. Sign in as the operator in a separate browser context, open **Alerts** and acknowledge the critical alert. Open the linked incident and acknowledge it.
4. Return to the manager and create a corrective work order from the incident. Assign it to Taylor Chen.
5. Sign in as the technician. Open **Work orders → My assignments**, start the order and complete it with a repair note.
6. In the manager session, stop the scenario or let it finish. After three live samples recover, resolve the incident with a note. Opening the incident while the alert or work order is still active shows the blockers.
7. Open **Reports** for observed availability and reliability proxies. Use **Offline**, **Duplicate** or **Out of order** to exercise separate network and packet behaviors.

The equipment, readings, thresholds and repair notes in the demo are synthetic. The simulator publishes telemetry only.

## Architecture

```mermaid
flowchart LR
  Sim[Simulator] -->|MQTT QoS 1| Broker[Mosquitto]
  Broker --> Ingestion[Ingestion + rules]
  Ingestion --> DB[(PostgreSQL / TimescaleDB)]
  API[NestJS + Socket.IO] --> DB
  Sim -->|Private configuration and heartbeat| API
  Worker[Scheduler + outbox + email] --> DB
  Worker --> Redis[(Redis)]
  Ingestion --> Redis
  Redis --> API
  Worker --> Mailpit
  Browser[React dashboard] <-->|REST and realtime| Nginx
  Nginx --> API
```

The init service applies checksummed SQL migrations and seeds demo data once per factory. PostgreSQL owns the business state and durable notifications. Redis delivers realtime hints and stores rate limits. The UI refetches active data from REST. See [Architecture](docs/architecture.md), [API examples](docs/api-examples.md) and [Metrics](docs/metrics.md).

## Observability

```sh
docker compose --profile observability up -d
```

Prometheus is at <http://127.0.0.1:9090>. Grafana is at <http://127.0.0.1:3001> with local credentials `admin` / `factorypulse-grafana-local`. The **FactoryPulse** dashboard uses metrics from the API, ingestion worker, scheduler and simulator.

## Verification and delivery

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run verify
```

Verification builds two candidate images, runs them in a separate Compose project with separate data volumes, then runs unit tests, real MQTT/TimescaleDB integration, Playwright and observability checks. The suite requires Docker and uses loopback test ports 18080, 18025, 15432, 11883, 19090 and 13001. Run `docker compose config --quiet` to check the base Compose before starting it.

GitHub Actions tests the image IDs before transferring them to the trusted-main publish job. That job pushes the same layers to GHCR with a commit SHA tag and records the registry digests. Once a published digest is available, set `FACTORYPULSE_BACKEND_IMAGE` and `FACTORYPULSE_WEB_IMAGE` and use `docker compose -f docker-compose.yml -f compose.images.yml up -d --wait`. Test results and open acceptance items are recorded with the local environment. [Verification](docs/verification.md) · [Milestones](TASKS.md)

## Screenshots

Screens from the running app and local observability profile. [Overview](docs/screenshots/overview.png) · [Device](docs/screenshots/device.png) · [Incident](docs/screenshots/incident.png) · [Work order](docs/screenshots/work-order.png) · [Mobile](docs/screenshots/mobile.png) · [Grafana](docs/screenshots/grafana.png)

The previous SQLite prototype remains accessible via `npm run start:prototype` or `docker compose -f compose.prototype.yml up -d --build`. It has its own SQLite data. The TimescaleDB deployment seeds a separate demonstration dataset. [Prototype notes](docs/prototype.md)
