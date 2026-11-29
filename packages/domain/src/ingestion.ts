import { createHash, randomUUID } from 'node:crypto';
import { sql } from '../../db/src/connection.js';
import type { Database } from '../../db/src/connection.js';
import type { TelemetryPacket } from '../../contracts/src/telemetry.js';
import { evaluateThreshold } from './rules.js';

type Tx = Parameters<Parameters<ReturnType<Database['transaction']>['execute']>[0]>[0];
type Connectivity = 'UNKNOWN' | 'ONLINE' | 'OFFLINE';
type Severity = 'INFO' | 'WARNING' | 'CRITICAL';
type Device = {
  id: string;
  factory_id: string;
  expected_interval_sec: number;
  offline_timeout_sec: number;
  commissioned_at: Date;
  connectivity: Connectivity;
  operating_state: string;
  last_received_at: Date | null;
  last_event_at: Date | null;
  last_seq: string | null;
  boot_id: string | null;
};
type Sensor = {
  id: string; metric_key: string; unit: string; min_valid: number; max_valid: number;
};
type Rule = {
  id: string;
  kind: 'THRESHOLD' | 'OFFLINE';
  name: string;
  severity: Severity;
  comparator: 'GT' | 'LT' | null;
  threshold: number | null;
  clear_threshold: number | null;
  trigger_count: number;
  clear_count: number;
  metric_key: string | null;
  unit: string | null;
  breach_streak: number;
  clear_streak: number;
  first_breach_at: Date | null;
  active_alert_id: string | null;
};

export type IngestionResult = {
  outcome: 'accepted' | 'late' | 'duplicate';
  readings: number;
  factoryId: string;
  deviceId: string;
  revision?: number;
};

export class TelemetryRejection extends Error {
  constructor(readonly reason: 'unknown_device' | 'unknown_sensor' | 'value_range' | 'timestamp' | 'identity_conflict') {
    super(reason);
  }
}

const deviceFields = sql`d.id, d.factory_id, d.expected_interval_sec, d.offline_timeout_sec, d.commissioned_at,
  l.connectivity, l.operating_state, l.last_received_at, l.last_event_at, l.last_seq, l.boot_id`;

async function writeEvent(tx: Tx, device: Device, type: string, aggregateId: string, payload: object, time: Date) {
  await sql`
    INSERT INTO outbox_events (factory_id, type, aggregate_id, payload_json, occurred_at)
    VALUES (${device.factory_id}, ${type}, ${aggregateId}, ${{ deviceId: device.id, ...payload }}, ${time})
  `.execute(tx);
}

async function changeState(tx: Tx, device: Device, connectivity: Connectivity, operating: string, time: Date, cause: string) {
  const changes = [
    { kind: 'CONNECTIVITY', from: device.connectivity, to: connectivity },
    { kind: 'OPERATING', from: device.operating_state, to: operating },
  ].filter(({ from, to }) => from !== to);
  if (!changes.length) return;
  const eventId = randomUUID();
  for (const { kind, from, to } of changes) {
    await sql`
      INSERT INTO device_state_history (factory_id, device_id, state_kind, from_state, to_state, effective_at, cause, event_id)
      VALUES (${device.factory_id}, ${device.id}, ${kind}::state_kind, ${from}, ${to}, ${time}, ${cause}, ${eventId})
    `.execute(tx);
  }
  await writeEvent(tx, device, 'device.state_changed.v1', device.id, { connectivity, operatingState: operating }, time);
}

async function enabledRules(tx: Tx, deviceId: string) {
  const result = await sql<Rule>`
    SELECT r.id, r.kind, r.name, r.severity, r.comparator, r.threshold, r.clear_threshold, r.trigger_count, r.clear_count,
           s.metric_key, s.unit, st.breach_streak, st.clear_streak, st.first_breach_at, st.active_alert_id
    FROM alert_rules r JOIN rule_states st ON st.rule_id = r.id
    LEFT JOIN sensors s ON s.id = r.sensor_id
    WHERE r.device_id = ${deviceId} AND r.enabled AND r.archived_at IS NULL
      AND (r.sensor_id IS NULL OR s.enabled)
    ORDER BY r.id FOR UPDATE OF r, st
  `.execute(tx);
  return result.rows;
}

async function openAlert(tx: Tx, device: Device, rule: Rule, time: Date, firstBreachAt: Date, value: number | null) {
  const existing = await sql<{ id: string; severity: Severity }>`
    SELECT id, severity FROM incidents
    WHERE device_id = ${device.id} AND source = 'AUTO' AND state IN ('OPEN','ACKNOWLEDGED')
    FOR UPDATE
  `.execute(tx);
  let incidentId = existing.rows[0]?.id;
  if (incidentId) {
    await sql`
      UPDATE incidents SET severity = greatest(severity, ${rule.severity}::severity), version = version + 1, updated_at = ${time}
      WHERE id = ${incidentId}
    `.execute(tx);
    await writeEvent(tx, device, 'incident.updated.v1', incidentId, {}, time);
  } else {
    const next = await sql<{ sequence: string }>`
      UPDATE factory_counters SET next_incident_number = next_incident_number + 1, updated_at = ${time}
      WHERE factory_id = ${device.factory_id}
      RETURNING (next_incident_number - 1)::text AS sequence
    `.execute(tx);
    const sequence = next.rows[0]?.sequence;
    if (!sequence) throw new Error('Factory incident counter is missing');
    const inserted = await sql<{ id: string }>`
      INSERT INTO incidents (factory_id,device_id,number,title,description,severity,source,opened_at)
      VALUES (${device.factory_id},${device.id},${'INC-' + sequence.padStart(6, '0')},
              ${rule.name},'Automatically opened by a telemetry rule.',${rule.severity}::severity,'AUTO',${time})
      RETURNING id
    `.execute(tx);
    incidentId = inserted.rows[0]!.id;
    await writeEvent(tx, device, 'incident.created.v1', incidentId, {}, time);
  }
  const snapshot = {
    kind: rule.kind, metricKey: rule.metric_key, unit: rule.unit, comparator: rule.comparator, threshold: rule.threshold,
    clearThreshold: rule.clear_threshold, triggerCount: rule.trigger_count, clearCount: rule.clear_count, severity: rule.severity,
  };
  const inserted = await sql<{ id: string }>`
    INSERT INTO alerts (factory_id,device_id,rule_id,incident_id,severity,first_breach_at,triggered_at,last_breach_at,trigger_value,rule_snapshot_json)
    VALUES (${device.factory_id},${device.id},${rule.id},${incidentId},${rule.severity}::severity,
            ${firstBreachAt},${time},${firstBreachAt},${value},${snapshot})
    RETURNING id
  `.execute(tx);
  const alertId = inserted.rows[0]!.id;
  await writeEvent(tx, device, 'alert.triggered.v1', alertId, { severity: rule.severity, kind: rule.kind, incidentId }, time);
  return alertId;
}

async function clearAlert(tx: Tx, device: Device, alertId: string, time: Date, reason: string) {
  await sql`UPDATE alerts SET state = 'CLEARED', cleared_at = ${time}, clear_reason = ${reason},
                          revision = revision + 1, updated_at = ${time}
            WHERE id = ${alertId}`.execute(tx);
  await writeEvent(tx, device, 'alert.cleared.v1', alertId, { reason }, time);
}

function saveRule(tx: Tx, id: string, time: Date, messageId: string | null, alertId: string | null, breach = 0, clear = 0, firstBreachAt: Date | null = null) {
  return sql`
    UPDATE rule_states SET breach_streak = ${breach}, clear_streak = ${clear}, first_breach_at = ${firstBreachAt},
       active_alert_id = ${alertId}, last_evaluated_at = ${time}, last_message_id = ${messageId},
       revision = revision + 1, updated_at = ${time}
    WHERE rule_id = ${id}
  `.execute(tx);
}

async function applyRules(tx: Tx, device: Device, packet: TelemetryPacket, receivedAt: Date, observedAt: Date, reset: boolean) {
  for (const rule of await enabledRules(tx, device.id)) {
    let activeId = rule.active_alert_id;
    if (rule.kind === 'OFFLINE') {
      if (activeId) {
        await clearAlert(tx, device, activeId, receivedAt, 'DEVICE_RECONNECTED');
        await saveRule(tx, rule.id, receivedAt, packet.messageId, null);
      }
      continue;
    }
    const value = packet.metrics[rule.metric_key!];
    const next = evaluateThreshold({
      comparator: rule.comparator!, threshold: rule.threshold!, clearThreshold: rule.clear_threshold!,
      triggerCount: rule.trigger_count, clearCount: rule.clear_count,
    }, { breach: rule.breach_streak, clear: rule.clear_streak, firstBreachAt: rule.first_breach_at },
    value, observedAt, Boolean(activeId), reset);
    if (activeId && next.breached) {
      await sql`UPDATE alerts SET last_breach_at = ${observedAt}, updated_at = ${receivedAt}
                WHERE id = ${activeId}`.execute(tx);
    }
    if (activeId && next.recover) {
      await clearAlert(tx, device, activeId, receivedAt, 'THRESHOLD_RECOVERED');
      activeId = null;
    } else if (next.trigger) {
      activeId = await openAlert(tx, device, rule, receivedAt, next.firstBreachAt!, value!);
      await sql`UPDATE alerts SET last_breach_at = ${observedAt} WHERE id = ${activeId}`.execute(tx);
    }
    await saveRule(tx, rule.id, receivedAt, packet.messageId, activeId,
      next.trigger ? 0 : next.breach, next.recover ? 0 : next.clear, next.trigger ? null : next.firstBreachAt);
  }
}

export async function ingest(db: Database, packet: TelemetryPacket, options: { receivedAt?: Date; maxLiveAgeSec?: number } = {}): Promise<IngestionResult> {
  const observedAt = new Date(packet.observedAt);
  const receivedAt = options.receivedAt ?? new Date();
  const elapsed = receivedAt.getTime() - observedAt.getTime();
  if (elapsed > 86_400_000 || elapsed < -30_000) throw new TelemetryRejection('timestamp');
  const entries = Object.entries(packet.metrics).sort(([a], [b]) => a.localeCompare(b, 'en'));
  const digest = createHash('sha256')
    .update(JSON.stringify([packet.schemaVersion, packet.messageId, packet.deviceKey, packet.bootId, packet.seq,
      observedAt.toISOString(), packet.operatingState, entries]))
    .digest('hex');

  return db.transaction().execute(async tx => {
    const deviceResult = await sql<Device>`
      SELECT ${deviceFields} FROM devices d JOIN device_live_state l ON l.device_id = d.id
      JOIN factories f ON f.id = d.factory_id
      WHERE d.device_key = ${packet.deviceKey} AND d.archived_at IS NULL AND f.archived_at IS NULL
      FOR UPDATE OF l
    `.execute(tx);
    const device = deviceResult.rows[0];
    if (!device) throw new TelemetryRejection('unknown_device');
    const sensorResult = await sql<Sensor>`
      SELECT id, metric_key, unit, min_valid::float8, max_valid::float8
      FROM sensors WHERE device_id = ${device.id} AND enabled
    `.execute(tx);
    const sensors = new Map(sensorResult.rows.map(sensor => [sensor.metric_key, sensor]));
    const existing = await sql<{ payload_hash: string }>`
      SELECT payload_hash FROM telemetry_messages
      WHERE message_id = ${packet.messageId}
        OR (device_id = ${device.id} AND boot_id = ${packet.bootId} AND seq = ${packet.seq})
    `.execute(tx);
    const identity = () => existing.rows.length === 1 && existing.rows[0]?.payload_hash === digest;
    const scope = { factoryId: device.factory_id, deviceId: device.id };
    if (existing.rows.length) {
      if (!identity()) throw new TelemetryRejection('identity_conflict');
      return { outcome: 'duplicate', readings: 0, ...scope };
    }
    const readings = entries.map(([metric, value]) => {
      const sensor = sensors.get(metric);
      if (!sensor) throw new TelemetryRejection('unknown_sensor');
      if (value < sensor.min_valid || value > sensor.max_valid) throw new TelemetryRejection('value_range');
      return { metric, value, sensor };
    });
    const sameBoot = device.boot_id === packet.bootId;
    const priorBoot = !sameBoot && (await sql`
      SELECT 1 FROM device_boots WHERE factory_id = ${device.factory_id} AND device_id = ${device.id} AND boot_id = ${packet.bootId}
    `.execute(tx)).rows.length > 0;
    const maxAge = options.maxLiveAgeSec ?? Math.max(30, 2 * device.expected_interval_sec);
    const live = elapsed <= 1000 * maxAge && (
      !device.boot_id || (sameBoot
        ? packet.seq > Number(device.last_seq) && observedAt >= device.last_event_at!
        : !priorBoot && observedAt > device.last_event_at!)
    );
    const inserted = await sql`
      INSERT INTO telemetry_messages (message_id,factory_id,device_id,boot_id,seq,observed_at,received_at,payload_hash,disposition)
      VALUES (${packet.messageId},${device.factory_id},${device.id},${packet.bootId},${packet.seq},${observedAt},
              ${receivedAt},${digest},${live ? 'LIVE' : 'LATE'}::message_disposition)
      ON CONFLICT DO NOTHING RETURNING message_id
    `.execute(tx);
    if (!inserted.rows.length) throw new TelemetryRejection('identity_conflict');
    const quality = live ? 'GOOD' : 'LATE';
    await sql`
      INSERT INTO telemetry_readings(observed_at,factory_id,device_id,sensor_id,message_id,received_at,value,quality)
      VALUES ${sql.join(readings.map(({ value, sensor }) =>
        sql`(${observedAt},${device.factory_id},${device.id},${sensor.id},${packet.messageId},${receivedAt},${value},${quality}::telemetry_quality)`))}
    `.execute(tx);
    if (!live) return { outcome: 'late', readings: readings.length, ...scope };

    if (!sameBoot) {
      await sql`INSERT INTO device_boots (factory_id,device_id,boot_id)
                VALUES (${device.factory_id},${device.id},${packet.bootId})`.execute(tx);
    }
    const latest = Object.fromEntries(readings.map(({ metric, value, sensor }) =>
      [metric, { metricKey: metric, value, observedAt: observedAt.toISOString(), unit: sensor.unit }]));
    const changed = device.connectivity !== 'ONLINE' || device.operating_state !== packet.operatingState;
    const updated = await sql<{ revision: number }>`
      UPDATE device_live_state SET connectivity = 'ONLINE', operating_state = ${packet.operatingState}::operating_state,
             last_received_at = ${receivedAt}, last_event_at = ${observedAt}, last_seq = ${packet.seq}, boot_id = ${packet.bootId},
             latest_values_json = latest_values_json || ${latest}::jsonb, revision = revision + 1, updated_at = ${receivedAt},
             changed_at = CASE WHEN ${changed} THEN ${receivedAt} ELSE changed_at END,
             first_seen_at = coalesce(first_seen_at, ${receivedAt})
      WHERE device_id = ${device.id} RETURNING revision
    `.execute(tx);
    await changeState(tx, device, 'ONLINE', packet.operatingState, receivedAt, 'TELEMETRY');
    const gap = receivedAt.getTime() - (device.last_received_at?.getTime() ?? 0);
    await applyRules(tx, device, packet, receivedAt, observedAt, !sameBoot || gap > 2000 * device.expected_interval_sec);
    return { outcome: 'accepted', readings: readings.length, revision: updated.rows[0]!.revision, ...scope };
  });
}

export async function scanOffline(db: Database, now = new Date()): Promise<number> {
  const { rows } = await sql<{ id: string }>`
    SELECT d.id FROM devices d JOIN device_live_state l ON l.device_id = d.id
    WHERE d.archived_at IS NULL
      AND coalesce(l.last_received_at, d.commissioned_at) + make_interval(secs => d.offline_timeout_sec) <= ${now}
      AND (l.connectivity <> 'OFFLINE' OR EXISTS (
        SELECT 1 FROM alert_rules r JOIN rule_states st ON st.rule_id = r.id
        WHERE r.device_id = d.id AND r.kind = 'OFFLINE' AND r.enabled AND r.archived_at IS NULL AND st.active_alert_id IS NULL
      ))
    ORDER BY d.id
  `.execute(db);
  let transitions = 0;
  for (const { id } of rows) {
    transitions += await db.transaction().execute(async tx => {
      const result = await sql<Device>`
        SELECT ${deviceFields} FROM devices d JOIN device_live_state l ON l.device_id = d.id
        WHERE d.id = ${id} AND d.archived_at IS NULL FOR UPDATE OF l
      `.execute(tx);
      const device = result.rows[0];
      if (!device || now.getTime() - (device.last_received_at ?? device.commissioned_at).getTime() < device.offline_timeout_sec * 1000) return 0;
      const changed = device.connectivity !== 'OFFLINE';
      if (changed) {
        await sql`UPDATE device_live_state SET connectivity = 'OFFLINE', revision = revision + 1,
                  changed_at = ${now}, updated_at = ${now} WHERE device_id = ${id}`.execute(tx);
        await changeState(tx, device, 'OFFLINE', device.operating_state, now, 'TIMEOUT');
      }
      for (const rule of await enabledRules(tx, id)) {
        if (rule.kind === 'OFFLINE' && !rule.active_alert_id) {
          const alertId = await openAlert(tx, device, rule, now, now, null);
          await saveRule(tx, rule.id, now, null, alertId);
        } else if (changed && rule.kind === 'THRESHOLD') {
          await saveRule(tx, rule.id, now, null, rule.active_alert_id);
        }
      }
      return Number(changed);
    });
  }
  return transitions;
}
