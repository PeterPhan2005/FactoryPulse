import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { connectAsync } from 'mqtt';
import pg from 'pg';

const deviceKey = 'south-l1-m01';
const seqs = Array.from({ length: 22 }, (_, i) => i + 1);
const replay = new Set([3, 6, 9, 12]);
const reordered = new Set([15, 18, 21]);
const expectedWire = [1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 9, 9, 10, 11, 12, 12,
  13, 14, 16, 15, 17, 19, 18, 20, 22, 21];
const metricKeys = ['power_kw', 'rpm', 'temperature_c', 'vibration_mm_s'];
const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname, 'timescale');
assert.equal(database.pathname, '/factorypulse_test');
assert.equal(process.env.NODE_ENV, 'test');
const pool = new pg.Pool({ connectionString: database.href, statement_timeout: 5000 });
const query = async (text, params) => (await pool.query(text, params)).rows;
const topic = `factorypulse/v1/devices/${deviceKey}/telemetry`;
const token = randomUUID();
const wire = [];
let latest = 0;
let instanceId;
let bootId;
let subscriber;
let publisher;
let publisherExit;
let fixture;

function compareKeys(expected, actual) {
  const counts = new Map();
  for (const key of actual) counts.set(key, (counts.get(key) ?? 0) + 1);
  return {
    expected: expected.length,
    actual: actual.length,
    missing: expected.filter(key => !counts.has(key)),
    duplicateRows: actual.length - counts.size,
    unexpected: [...counts.keys()].filter(key => !expected.includes(key)),
  };
}

try {
  const [device] = await query(`SELECT id, factory_id AS "factoryId", device_key AS "deviceKey",
      simulation_enabled FROM devices WHERE device_key = $1`, [deviceKey]);
  assert.ok(device && !device.simulation_enabled, 'Use a seeded device outside the background simulator');
  const sensors = await query(`SELECT metric_key AS "metricKey", unit,
      min_valid::float8 AS "minValid", max_valid::float8 AS "maxValid"
    FROM sensors WHERE device_id = $1 AND enabled ORDER BY metric_key`, [device.id]);
  assert.deepEqual(sensors.map(s => s.metricKey), metricKeys);
  const [baseline] = await query(`SELECT
    (SELECT count(*)::int FROM telemetry_messages WHERE device_id = $1) AS messages,
    (SELECT count(*)::int FROM telemetry_readings WHERE device_id = $1) AS readings`, [device.id]);
  assert.deepEqual(baseline, { messages: 0, readings: 0 });

  subscriber = await connectAsync(process.env.MQTT_URL, {
    username: process.env.MQTT_INGEST_USER, password: process.env.MQTT_INGEST_PASSWORD,
    protocolVersion: 4, reconnectPeriod: 0, connectTimeout: 5000,
  });
  subscriber.on('error', () => {});
  subscriber.on('message', (_topic, payload, envelope) => {
    const packet = JSON.parse(payload.toString());
    latest = Math.max(latest, packet.seq);
    wire.push({ ...packet, brokerRedelivery: envelope.dup });
  });
  const grants = await subscriber.subscribeAsync(topic, { qos: 1 });
  assert.equal(grants[0].qos, 1);

  const internal = '/internal/v1/simulator/';
  const startsAt = new Date().toISOString();
  const scenarios = { DUPLICATE: randomUUID(), OUT_OF_ORDER: randomUUID() };
  fixture = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    let data;
    if (req.method === 'GET' && req.url === `${internal}config`) {
      const type = latest < 12 ? 'DUPLICATE' : 'OUT_OF_ORDER';
      const runningScenario = {
        id: scenarios[type], type, version: 1, durationSec: 120, params: {}, startsAt,
        claimedByInstanceId: instanceId,
      };
      data = { pollIntervalMs: 1000, deviceLimit: 1, devices: instanceId && latest < 22 ? [{
        id: device.id, factoryId: device.factoryId, deviceKey, expectedIntervalSec: 1,
        sensors, runningScenario,
      }] : [] };
    } else if (req.method === 'POST' && req.url === `${internal}heartbeat`) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const heartbeat = JSON.parse(body);
      instanceId = heartbeat.instanceId;
      bootId ??= heartbeat.devices[0]?.bootId;
      data = {};
    } else {
      return void res.writeHead(404).end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');

  const port = 19103;
  publisher = spawn(process.execPath, ['dist/apps/simulator/src/main.js'], { env: {
    ...process.env, SIM_INTERNAL_ORIGIN: `http://127.0.0.1:${fixture.address().port}`,
    SIM_INTERNAL_TOKEN: token, SIM_RANDOM_SEED: '42', SIMULATION_ENABLED: 'true', HEALTH_PORT: String(port),
  }, stdio: ['ignore', 'ignore', 'ignore'] });
  publisherExit = once(publisher, 'exit');
  const deadline = Date.now() + 40_000;
  while (wire.length < expectedWire.length && Date.now() < deadline && publisher.exitCode === null) {
    await delay(200);
  }

  const readMessages = () => query(`SELECT seq::int, message_id, disposition FROM telemetry_messages
      WHERE device_id = $1 AND boot_id = $2 ORDER BY seq`, [device.id, bootId ?? null]);
  const drainDeadline = Date.now() + 10_000;
  let messages = await readMessages();
  while (messages.length < seqs.length && Date.now() < drainDeadline) {
    await delay(200);
    messages = await readMessages();
  }
  const metrics = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(2000) })
    .then(r => r.text()).catch(() => '');
  const publisherCounts = Object.fromEntries(['acked', 'duplicate_attempt', 'error', 'skipped'].map(outcome => {
    const match = metrics.match(new RegExp(`^factorypulse_simulator_publish_total\\{outcome="${outcome}"\\} (\\d+)$`, 'm'));
    return [outcome, match ? Number(match[1]) : null];
  }));
  const [live] = await query(`SELECT last_seq::int, boot_id FROM device_live_state WHERE device_id = $1`, [device.id]);
  const readings = await query(`SELECT r.message_id, s.metric_key, r.quality
      FROM telemetry_readings r JOIN sensors s ON s.id = r.sensor_id
      WHERE r.device_id = $1 ORDER BY r.message_id, s.metric_key`, [device.id]);
  const allMessageIds = await query('SELECT message_id FROM telemetry_messages WHERE device_id = $1', [device.id]);
  const uniqueWire = new Map(wire.map(p => [p.seq, p.messageId]));
  const messageIds = new Map(messages.map(row => [row.message_id, row.seq]));
  const wireIds = new Set(uniqueWire.values());
  const expectedReadingKeys = seqs.flatMap(seq => metricKeys.map(metric => `${seq}:${metric}`));
  const storedReadingKeys = readings.map(row => `${messageIds.get(row.message_id) ?? row.message_id}:${row.metric_key}`);
  const messageComparison = compareKeys(seqs, messages.map(row => row.seq));
  const readingComparison = compareKeys(expectedReadingKeys, storedReadingKeys);
  const dispositions = messages.filter(row => row.disposition === 'LATE').map(row => row.seq);
  const lateReadings = readings.filter(row => row.quality === 'LATE');
  const distinctPayload = new Map(wire.map(p => [p.messageId, JSON.stringify(p)]));
  const validWire = wire.every(p => p.bootId === bootId && p.deviceKey === deviceKey && !p.brokerRedelivery
    && JSON.stringify(p) === distinctPayload.get(p.messageId)
    && Object.keys(p.metrics).sort().join(',') === metricKeys.join(','));
  const sameKeysets = [messageComparison, readingComparison]
    .every(r => !r.missing.length && !r.duplicateRows && !r.unexpected.length);
  const pass = sameKeysets && validWire && wireIds.size === seqs.length
    && wire.map(p => p.seq).join(',') === expectedWire.join(',')
    && messages.every(row => row.message_id === uniqueWire.get(row.seq))
    && allMessageIds.length === messages.length && publisherCounts.acked === expectedWire.length
    && publisherCounts.duplicate_attempt === replay.size && !publisherCounts.error && !publisherCounts.skipped
    && dispositions.join(',') === [...reordered].join(',')
    && lateReadings.length === reordered.size * metricKeys.length
    && readings.every(row => row.quality === (reordered.has(messageIds.get(row.message_id)) ? 'LATE' : 'GOOD'))
    && live.last_seq === seqs.at(-1) && live.boot_id === bootId;
  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(), pass, deviceKey, bootId, syntheticBaseline: baseline,
    plannedSequenceKeys: seqs, plannedReplayKeys: [...replay], plannedReorderedKeys: [...reordered],
    expectedWire, metricKeys, publisherCounts, messages: messageComparison, readings: readingComparison,
    lateMessages: dispositions, lateReadings: lateReadings.length, liveSequence: live.last_seq,
    observedWire: wire.map(({ seq, messageId, observedAt, brokerRedelivery }) => ({
      seq, messageId, observedAt, brokerRedelivery,
    })), storedMessages: messages, storedReadings: readings,
  }, null, 2));
  process.exitCode = pass ? 0 : 1;
} finally {
  if (publisher) { publisher.kill('SIGTERM'); await publisherExit; }
  if (fixture) fixture.close();
  if (subscriber) await subscriber.endAsync(true);
  await pool.end();
}
