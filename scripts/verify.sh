#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

run_mode=${1:-all}
case "$run_mode" in
  all|images) ;;
  *) echo 'Usage: scripts/verify.sh [all|images]' >&2; exit 2 ;;
esac

test_project=fpverify-$$
export NODE_ENV=test
export DEMO_PASSWORD='FactoryPulseDemo!2026'
export SIMULATION_ENABLED=true
export SIM_DEVICE_LIMIT=12
export MQTT_URL=mqtt://mosquitto:1883
export MQTT_INGEST_USER=ingestor MQTT_INGEST_PASSWORD=demo-factorypulse-ingestor-local
export MQTT_SIM_USER=simulator MQTT_SIM_PASSWORD=demo-factorypulse-publisher-local
export REDIS_URL=redis://redis:6379
export SMTP_HOST=mailpit SMTP_PORT=1025
export SWAGGER_ENABLED=true
export TELEMETRY_RETENTION_DAYS=30
export GRAFANA_ADMIN_PASSWORD=factorypulse-grafana-local
export WEB_PORT=${TEST_WEB_PORT:-18080}
export MAILPIT_PORT=${TEST_MAILPIT_PORT:-18025}
export PROMETHEUS_PORT=${TEST_PROMETHEUS_PORT:-19090}
export GRAFANA_PORT=${TEST_GRAFANA_PORT:-13001}
export APP_ORIGIN=http://localhost:$WEB_PORT
export DATABASE_URL=postgres://factorypulse:factorypulse-test@timescale:5432/factorypulse_test
export TEST_DATABASE_URL=postgres://factorypulse:factorypulse-test@127.0.0.1:${TEST_DB_PORT:-15432}/factorypulse_test
export TEST_MQTT_URL=mqtt://127.0.0.1:${TEST_MQTT_PORT:-11883}
export TEST_WEB_ORIGIN="$APP_ORIGIN"
export TEST_MAILPIT_ORIGIN=http://localhost:$MAILPIT_PORT
export FACTORYPULSE_TEST_PROJECT=$test_project
export FACTORYPULSE_BACKEND_IMAGE=${FACTORYPULSE_BACKEND_IMAGE:-factorypulse-backend:$test_project}
export FACTORYPULSE_WEB_IMAGE=${FACTORYPULSE_WEB_IMAGE:-factorypulse-web:$test_project}

dc() { docker compose -p "$test_project" -f docker-compose.yml -f compose.test.yml "$@"; }
cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then
    mkdir -p test-results
    dc ps -a >&2 || true
    dc logs --no-color --tail=100 api ingestion simulator worker init > test-results/compose.log 2>&1 || true
  fi
  case "$test_project" in
    fpverify-[0-9]*) dc --profile observability down -v --remove-orphans || true ;;
  esac
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$run_mode" = all ]; then
  npm run lint
  npm run typecheck
  npm run build
  npm run test:unit
  npm run test:prototype
  dc build api web
fi
dc up -d --no-build --wait --wait-timeout 120
npm run test:integration
npm run test:e2e
dc --profile observability up -d --no-build --wait --wait-timeout 120 prometheus grafana
npm run test:observability
