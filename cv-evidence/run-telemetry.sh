#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

project=fpevidence-$$
export NODE_ENV=test
export FACTORYPULSE_BACKEND_IMAGE=factorypulse-backend:$project
export FACTORYPULSE_WEB_IMAGE=factorypulse-web:$project
export WEB_PORT=28080 MAILPIT_PORT=28025 TEST_DB_PORT=25432 TEST_MQTT_PORT=21883
export PROMETHEUS_PORT=29090 GRAFANA_PORT=23001 APP_ORIGIN=http://localhost:28080
export MQTT_INGEST_USER=ingestor MQTT_SIM_USER=simulator
export MQTT_INGEST_PASSWORD MQTT_SIM_PASSWORD GRAFANA_ADMIN_PASSWORD
MQTT_INGEST_PASSWORD=$(openssl rand -hex 24)
MQTT_SIM_PASSWORD=$(openssl rand -hex 24)
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 24)
export MQTT_URL=mqtt://mosquitto:1883 REDIS_URL=redis://redis:6379 SIMULATION_ENABLED=true

dc() { docker compose --env-file /dev/null -p "$project" -f docker-compose.yml -f compose.test.yml --profile observability "$@"; }
# Read the test database settings without printing the resolved Compose environment.
DATABASE_URL=$(dc config --format json | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const { POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB } =
    JSON.parse(readFileSync(0, "utf8")).services.timescale.environment;
  const url = new URL("postgres://timescale:5432/");
  url.username = POSTGRES_USER;
  url.password = POSTGRES_PASSWORD;
  url.pathname = POSTGRES_DB;
  process.stdout.write(url.href);
')
export DATABASE_URL
cleanup() {
  status=$?
  trap - EXIT
  dc down -v --remove-orphans
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'commit=%s project=%s\n' "$(git rev-parse HEAD)" "$project"
dc build api web
dc up -d --no-build --wait --wait-timeout 120
dc ps -a --format 'table {{.Service}}\t{{.State}}\t{{.Health}}'
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$FACTORYPULSE_BACKEND_IMAGE" "$FACTORYPULSE_WEB_IMAGE"

telemetry=0
dc exec -T --env MQTT_SIM_USER --env MQTT_SIM_PASSWORD ingestion node --input-type=module - \
  < cv-evidence/telemetry-fixture.mjs > cv-evidence/telemetry.json 2> cv-evidence/telemetry-stderr.log || telemetry=$?
printf 'telemetry_exit=%s\n' "$telemetry"

observability=0
npm run test:observability || observability=$?
printf 'observability_check_exit=%s\n' "$observability"
node --input-type=module > cv-evidence/prometheus-snapshot.json <<'JS' || observability=$?
import { setTimeout as delay } from 'node:timers/promises';

// Wait for a scrape after the final fixture publish.
await delay(11_000);
const base = `http://127.0.0.1:${process.env.PROMETHEUS_PORT}`;
const time = Date.now() / 1000;
const queries = [
  'up{job=~"api|ingestion|worker|simulator"}',
  'sum by (outcome) (factorypulse_mqtt_messages_total{job="ingestion"})',
  'sum(factorypulse_mqtt_readings_total{job="ingestion"})',
  'sum by (outcome) (factorypulse_simulator_publish_total{job="simulator"})',
];
const results = await Promise.all(queries.map(async query => {
  const url = new URL('/api/v1/query', base);
  url.search = new URLSearchParams({ query, time: String(time) });
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Prometheus query returned HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.status !== 'success') throw new Error('Prometheus reported a query error');
  return { query, samples: payload.data.result };
}));
const response = await fetch(`http://127.0.0.1:${process.env.GRAFANA_PORT}/api/health`, { signal: AbortSignal.timeout(5000) });
const grafana = { status: response.status, database: (await response.json()).database };
console.log(JSON.stringify({ checkedAt: new Date(time * 1000).toISOString(), results, grafana }, null, 2));
if (grafana.status !== 200 || results.some(entry => !entry.samples.length)) process.exitCode = 1;
JS
printf 'prometheus_and_grafana_exit=%s\n' "$observability"
[ "$telemetry" -eq 0 ] && [ "$observability" -eq 0 ]
