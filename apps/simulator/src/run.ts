import { randomUUID } from 'node:crypto';
import { connect } from 'mqtt';
import { Counter, Gauge } from 'prom-client';
import type { ScenarioConfig, SimulatorConfig, SimulatorHeartbeat } from '../../../packages/contracts/src/simulator.js';
import { telemetryTopic } from '../../../packages/contracts/src/telemetry.js';
import type { TelemetryPacket } from '../../../packages/contracts/src/telemetry.js';
import { integer, log, required, secret, serviceHealth, shutdown } from '../../../packages/config/src/runtime.js';

const origin = required('SIM_INTERNAL_ORIGIN').replace(/\/$/, '');
const token = secret('SIM_INTERNAL_TOKEN');
const instanceId = randomUUID();
const metricForScenario: Partial<Record<ScenarioConfig['type'], string>> = {
  OVERHEAT: 'temperature_c', POWER_SPIKE: 'power_kw', VIBRATION_SPIKE: 'vibration_mm_s',
};
const defaults: Record<string, { base: number; noise: number; gap?: number }> = {
  temperature_c: { base: 64, noise: 3, gap: 10 },
  vibration_mm_s: { base: 2.4, noise: 0.4, gap: 2 },
  power_kw: { base: 4.1, noise: 0.5, gap: 3 },
  rpm: { base: 1430, noise: 90 },
};
let seed = integer('SIM_RANDOM_SEED', 42, 0, 4_294_967_295);
function random() {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed / 4_294_967_296;
}
type Runtime = {
  bootId: string;
  seq: number;
  lastSentAt: number;
  held?: TelemetryPacket;
  operatingState: TelemetryPacket['operatingState'];
};
const devices = new Map<string, Runtime>();
const mqtt = connect(required('MQTT_URL'), {
  protocolVersion: 4, clean: true, keepalive: 30, reconnectPeriod: 2000,
  connectTimeout: 5000, queueQoSZero: false,
  username: required('MQTT_SIM_USER'), password: secret('MQTT_SIM_PASSWORD', 12),
});

let lastHeartbeat = 0;
let timer: NodeJS.Timeout | undefined;
let inFlight: Promise<void> | undefined;
let stopped = false;
let pending = 0;
const maxPending = 32;
const { registry, close: closeHealth } = serviceHealth(integer('HEALTH_PORT', 9103, 1, 65535),
  async () => mqtt.connected && Date.now() - lastHeartbeat < 15_000);
const publishes = new Counter({
  name: 'factorypulse_simulator_publish_total', help: 'Simulator publication outcomes', labelNames: ['outcome'], registers: [registry],
});
const broker = new Gauge({ name: 'factorypulse_mqtt_connected', help: 'Connection to MQTT broker', registers: [registry] });
mqtt.on('error', () => log('simulator.broker_error'));
mqtt.on('connect', () => broker.set(1));
mqtt.on('close', () => broker.set(0));

async function internal<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`${origin}/internal/v1/simulator/${path}`, {
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`Simulator API status ${response.status}`);
  const result = await response.json() as { data: T };
  return result.data;
}

async function publish(packet: TelemetryPacket, retry = false) {
  if (!mqtt.connected || stopped || pending >= maxPending) { publishes.inc({ outcome: 'skipped' }); return; }
  if (retry) publishes.inc({ outcome: 'duplicate_attempt' });
  pending++;
  try {
    await mqtt.publishAsync(telemetryTopic(packet.deviceKey), JSON.stringify(packet), { qos: 1, retain: false });
    publishes.inc({ outcome: 'acked' });
  } catch {
    publishes.inc({ outcome: 'error' });
  } finally {
    pending--;
  }
}

async function publishWithDeadline(packets: Promise<unknown>[]) {
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([Promise.all(packets), new Promise<void>(resolve => {
      deadline = setTimeout(() => {
        mqtt.stream.destroy();
        resolve();
      }, 3000);
    })]);
  } finally {
    if (deadline) clearTimeout(deadline);
  }
}

function sample(device: SimulatorConfig['devices'][number], state: Runtime, now: number, scenario?: ScenarioConfig): TelemetryPacket {
  const metric = scenario ? metricForScenario[scenario.type] : undefined;
  const operatingState = scenario?.type === 'STOPPED' ? 'STOPPED' : 'RUNNING';
  const metrics = Object.fromEntries(device.sensors.map(sensor => {
    const model = defaults[sensor.metricKey];
    const base = model?.base ?? (sensor.minValid + (sensor.maxValid - sensor.minValid) * 0.4);
    let value = base + (random() - 0.5) * 2 * (model?.noise ?? (sensor.maxValid - sensor.minValid) * 0.05);
    if (sensor.metricKey === metric && scenario) {
      const target = scenario.params.target ?? (sensor.triggerThreshold ?? base) + (model?.gap ?? 1);
      const elapsed = now - Date.parse(scenario.startsAt ?? new Date(now).toISOString());
      value += Math.max(0, Math.min(1, elapsed / Math.max(1000, device.expectedIntervalSec * 1000))) * (target - value);
    } else if (operatingState === 'STOPPED' && ['rpm', 'power_kw'].includes(sensor.metricKey)) {
      value = sensor.minValid;
    }
    return [sensor.metricKey, Math.max(sensor.minValid, Math.min(sensor.maxValid, Math.round(value * 100) / 100))];
  }));
  state.operatingState = operatingState;
  return { schemaVersion: 1, messageId: randomUUID(), deviceKey: device.deviceKey, bootId: state.bootId, seq: ++state.seq,
    observedAt: new Date(now).toISOString(), operatingState, metrics };
}

async function measure(device: SimulatorConfig['devices'][number], state: Runtime, now: number, scenario?: ScenarioConfig) {
  if (now - state.lastSentAt < device.expectedIntervalSec * 1000 || !device.sensors.length) return;
  state.lastSentAt = now;
  const type = scenario?.type;
  if (type !== 'OUT_OF_ORDER' || !mqtt.connected) state.held = undefined;
  if (type === 'OFFLINE') return;
  if (!mqtt.connected) { publishes.inc({ outcome: 'skipped' }); return; }
  const packet = sample(device, state, now, scenario);
  if (type === 'OUT_OF_ORDER' && !state.held && packet.seq % 3 === 0) {
    state.held = packet;
    return;
  }
  await publish(packet);
  if (state.held) {
    const held = state.held;
    state.held = undefined;
    await publish(held);
  }
  if (type === 'DUPLICATE' && packet.seq % 3 === 0) await publish(packet, true);
}

async function tick() {
  const config = await internal<SimulatorConfig>('config');
  const eligible = new Set(config.devices.map(device => device.id));
  for (const id of devices.keys()) if (!eligible.has(id)) devices.delete(id);
  const now = Date.now();
  const active = new Map<string, ScenarioConfig>();
  for (const device of config.devices) {
    if (!devices.has(device.id)) devices.set(device.id, { bootId: randomUUID(), seq: 0, lastSentAt: 0, operatingState: 'RUNNING' });
    const scenario = device.runningScenario;
    if (scenario?.claimedByInstanceId === instanceId) active.set(device.id, scenario);
  }
  const heartbeat: SimulatorHeartbeat = {
    instanceId, brokerConnected: mqtt.connected,
    devices: config.devices.map(device => {
      const state = devices.get(device.id)!;
      return { deviceId: device.id, bootId: state.bootId, lastSeq: state.seq, activeScenarioId: active.get(device.id)?.id,
        operatingState: state.operatingState };
    }),
  };
  await internal('heartbeat', heartbeat);
  lastHeartbeat = Date.now();
  for (const device of config.devices) {
    const current = active.get(device.id);
    if (current && Date.parse(current.startsAt!) + current.durationSec * 1000 <= now) {
      await internal(`scenarios/${current.id}/finish`, { instanceId, expectedVersion: current.version, outcome: 'COMPLETED' })
        .catch(() => log('simulator.finish_conflict'));
      active.delete(device.id);
    } else if (device.queuedScenario && mqtt.connected) {
      const queued = device.queuedScenario;
      const claimed = await internal<ScenarioConfig>(`scenarios/${queued.id}/claim`, { instanceId, expectedVersion: queued.version })
        .catch(() => undefined);
      if (claimed) active.set(device.id, claimed);
    }
  }
  for (let i=0;i<config.devices.length&&!stopped&&mqtt.connected;i+=maxPending) {
    const group=config.devices.slice(i,i+maxPending);
    await publishWithDeadline(group.map(device=>measure(device,devices.get(device.id)!,now,active.get(device.id))));
  }
}

function loop() {
  inFlight = tick().catch(() => log('simulator.cycle_unavailable')).finally(() => {
    if (!stopped) timer = setTimeout(loop, 1000);
  });
}
loop();
shutdown(async () => {
  stopped = true;
  if (timer) clearTimeout(timer);
  const closed = mqtt.endAsync(true);
  await inFlight;
  await Promise.all([closeHealth(), closed]);
});
