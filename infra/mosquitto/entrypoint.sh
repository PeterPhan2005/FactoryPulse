#!/bin/sh
set -eu
umask 077
: "${MQTT_INGEST_USER:?}" "${MQTT_INGEST_PASSWORD:?}" "${MQTT_SIM_USER:?}" "${MQTT_SIM_PASSWORD:?}"
if [ "$MQTT_INGEST_USER" = "$MQTT_SIM_USER" ]; then
  echo 'MQTT users must be distinct' >&2
  exit 1
fi
for broker_user in "$MQTT_INGEST_USER" "$MQTT_SIM_USER"; do
  case "$broker_user" in
    *[!a-zA-Z0-9_-]*) echo 'Invalid MQTT username' >&2; exit 1 ;;
  esac
done
if [ "${#MQTT_INGEST_PASSWORD}" -lt 12 ] || [ "${#MQTT_SIM_PASSWORD}" -lt 12 ]; then
  echo 'MQTT passwords must be at least 12 characters' >&2
  exit 1
fi
if [ "${NODE_ENV:-}" = production ]; then
  for broker_password in "$MQTT_INGEST_PASSWORD" "$MQTT_SIM_PASSWORD"; do
    case "$broker_password" in
      demo-*|demo_*) echo 'Demo MQTT password rejected' >&2; exit 1 ;;
    esac
  done
fi
mosquitto_passwd -b -c /mosquitto/data/passwd.new "$MQTT_INGEST_USER" "$MQTT_INGEST_PASSWORD"
mosquitto_passwd -b /mosquitto/data/passwd.new "$MQTT_SIM_USER" "$MQTT_SIM_PASSWORD"
printf 'user %s\ntopic read factorypulse/v1/devices/+/telemetry\n\nuser %s\ntopic write factorypulse/v1/devices/+/telemetry\n' \
  "$MQTT_INGEST_USER" "$MQTT_SIM_USER" > /mosquitto/data/acl.new
if [ "${NODE_ENV:-}" = test ]; then
  : "${MQTT_TEST_USER:?}" "${MQTT_TEST_PASSWORD:?}"
  case "$MQTT_TEST_USER" in
    *[!a-zA-Z0-9_-]*) echo 'Invalid MQTT test username' >&2; exit 1 ;;
  esac
  if [ "$MQTT_TEST_USER" = "$MQTT_INGEST_USER" ] || [ "$MQTT_TEST_USER" = "$MQTT_SIM_USER" ]; then
    echo 'MQTT test account must be distinct' >&2
    exit 1
  fi
  mosquitto_passwd -b /mosquitto/data/passwd.new "$MQTT_TEST_USER" "$MQTT_TEST_PASSWORD"
  printf '\nuser %s\ntopic write factorypulse/v1/devices/+/telemetry\n' "$MQTT_TEST_USER" >> /mosquitto/data/acl.new
fi
chown mosquitto:mosquitto /mosquitto/data /mosquitto/data/passwd.new /mosquitto/data/acl.new
mv /mosquitto/data/passwd.new /mosquitto/data/passwd
mv /mosquitto/data/acl.new /mosquitto/data/acl
exec mosquitto -c /mosquitto/config/mosquitto.conf
