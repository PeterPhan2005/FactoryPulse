import { TextDecoder } from 'node:util';
import { connect as mqttConnect } from 'mqtt';
import type { IPublishPacket } from 'mqtt';
import { Counter, Gauge, Histogram } from 'prom-client';
import { createClient } from 'redis';
import { telemetryPacket, telemetrySubscription, telemetryTopic } from '../../../packages/contracts/src/telemetry.js';
import { checkDatabase, connect } from '../../../packages/db/src/connection.js';
import { ingest, TelemetryRejection } from '../../../packages/domain/src/ingestion.js';
import { integer, log, required, secret, serviceHealth, shutdown } from '../../../packages/config/src/runtime.js';

const db = connect(required('DATABASE_URL'));
const liveAge = process.env.MAX_LIVE_AGE_SEC ? integer('MAX_LIVE_AGE_SEC', 30, 1, 600) : undefined;
const brokerUrl = required('MQTT_URL');
const redis = createClient({ url: required('REDIS_URL'), disableOfflineQueue: true, commandsQueueMaxLength: 64 });
redis.on('error', () => log('ingestion.redis_unavailable'));
void redis.connect().catch(() => {});
const mqtt = mqttConnect(brokerUrl, {
  clientId: process.env.MQTT_INGEST_CLIENT_ID || 'factorypulse-ingestion-v1',
  protocolVersion: 4,
  clean: false,
  resubscribe: false,
  keepalive: 30,
  connectTimeout: 5_000,
  reconnectPeriod: 2_000,
  username: required('MQTT_INGEST_USER'),
  password: secret('MQTT_INGEST_PASSWORD', 12),
  manualConnect: true,
});
let subscribed = false;
let inFlight: Promise<void> | undefined;
const { registry, close: closeHealth } = serviceHealth(integer('HEALTH_PORT', 9101, 1, 65535), async () => {
  if (!subscribed) return false;
  await checkDatabase(db);
  return true;
});
const messages = new Counter({ name: 'factorypulse_mqtt_messages_total', help: 'MQTT packet outcomes', labelNames: ['outcome'], registers: [registry] });
const rejects = new Counter({ name: 'factorypulse_ingestion_rejections_total', help: 'Rejected telemetry by reason', labelNames: ['reason'], registers: [registry] });
const readings = new Counter({ name: 'factorypulse_mqtt_readings_total', help: 'Committed readings', registers: [registry] });
const connection = new Gauge({ name: 'factorypulse_mqtt_connected', help: 'Active subscription to broker', registers: [registry] });
const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];
const duration = new Histogram({ name: 'factorypulse_ingestion_duration_seconds', help: 'MQTT handler through commit', buckets, registers: [registry] });
const lag = new Histogram({ name: 'factorypulse_telemetry_lag_seconds', help: 'Received minus observed, clamped to zero', buckets, registers: [registry] });
const utf8 = new TextDecoder('utf-8', { fatal: true });
const lastHint = new Map<string, number>();

function reject(reason: string) {
  messages.inc({ outcome: 'rejected' });
  rejects.inc({ reason });
  log('ingestion.rejected', { reason });
}

async function processPacket(packet: IPublishPacket) {
  if (packet.qos !== 1 || packet.retain || typeof packet.payload === 'string' || packet.payload.length > 8 * 1024) return reject('transport');
  let payload: unknown;
  try {
    payload = JSON.parse(utf8.decode(packet.payload));
  } catch {
    return reject('invalid_json');
  }
  const parsed = telemetryPacket.safeParse(payload);
  if (!parsed.success) return reject('schema');
  if (packet.topic !== telemetryTopic(parsed.data.deviceKey)) return reject('topic_mismatch');

  const receivedAt = new Date();
  const stopTimer = duration.startTimer();
  try {
    const result = await ingest(db, parsed.data, { receivedAt, maxLiveAgeSec: liveAge });
    messages.inc({ outcome: result.outcome });
    readings.inc(result.readings);
    if (result.readings) lag.observe(Math.max(0, (receivedAt.getTime() - Date.parse(parsed.data.observedAt)) / 1000));
    if (result.revision !== undefined && redis.isReady) {
      const timestamp = receivedAt.getTime();
      if (timestamp - (lastHint.get(result.deviceId) ?? 0) >= 1000) {
        if (lastHint.size >= 1024) lastHint.delete(lastHint.keys().next().value!);
        lastHint.set(result.deviceId, timestamp);
        const hint = { factoryId: result.factoryId, deviceId: result.deviceId, revision: result.revision, observedAt: parsed.data.observedAt };
        void redis.publish('factorypulse:telemetry', JSON.stringify(hint)).catch(() => {});
      }
    }
  } catch (error) {
    if (error instanceof TelemetryRejection) return reject(error.reason);
    throw error;
  } finally {
    stopTimer();
  }
}

mqtt.handleMessage = (packet, done) => {
  inFlight = processPacket(packet).then(() => done()).catch(() => {
    messages.inc({ outcome: 'db_error' });
    log('ingestion.retry_without_ack', { packetId: packet.messageId });
    mqtt.stream.destroy();
    done(new Error('Telemetry persistence unavailable'));
  }).finally(() => { inFlight = undefined; });
};
mqtt.on('error', () => log('ingestion.mqtt_error'));
mqtt.on('close', () => { subscribed = false; connection.set(0); });
mqtt.on('connect', ({ sessionPresent }) => {
  mqtt.subscribe(telemetrySubscription, { qos: 1 }, (error, grants) => {
    subscribed = !error && grants?.[0]?.qos === 1;
    connection.set(Number(subscribed));
    log('ingestion.subscription', { subscribed, sessionPresent });
    if (!subscribed) mqtt.stream.destroy();
  });
});
mqtt.connect();

shutdown(async () => {
  const closed = mqtt.endAsync(true);
  await inFlight;
  await Promise.all([closeHealth(), closed, db.destroy()]);
  if (redis.isOpen) redis.destroy();
});
