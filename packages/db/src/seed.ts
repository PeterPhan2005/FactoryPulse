import { createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { connect, sql } from './connection.js';

const { DATABASE_URL, NODE_ENV, SEED_DEMO_DATA, DEMO_PASSWORD, BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (NODE_ENV === 'production' && SEED_DEMO_DATA === 'true') throw new Error('Demo seed is disabled in production');

const makeId = (key: string) => {
  const value = createHash('sha256').update('factorypulse:' + key).digest('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${value.slice(13, 16)}-8${value.slice(17, 20)}-${value.slice(20, 32)}`;
};
const db = connect(DATABASE_URL);

try {
  await db.transaction().execute(async trx => {
    await sql`SELECT pg_advisory_xact_lock(665430072)`.execute(trx);
    if (SEED_DEMO_DATA !== 'true') {
      const active = await sql`SELECT 1 FROM users WHERE is_admin AND disabled_at IS NULL LIMIT 1`.execute(trx);
      if (active.rows.length) return;
      if (!BOOTSTRAP_ADMIN_EMAIL || !BOOTSTRAP_ADMIN_PASSWORD || BOOTSTRAP_ADMIN_PASSWORD.length < 12
        || BOOTSTRAP_ADMIN_PASSWORD.length > 128 || BOOTSTRAP_ADMIN_PASSWORD === 'FactoryPulseDemo!2026') {
        throw new Error('Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD for the first admin');
      }
      const email = BOOTSTRAP_ADMIN_EMAIL.trim().toLowerCase();
      const passwordHash = await hash(BOOTSTRAP_ADMIN_PASSWORD);
      await sql`INSERT INTO users (email, password_hash, display_name, is_admin)
                VALUES (${email}, ${passwordHash}, 'Administrator', true)`.execute(trx);
      return;
    }

    const passwordHash = await hash(DEMO_PASSWORD || 'FactoryPulseDemo!2026');
    const factories = [
      { code: 'NORTH', name: 'Northstar Manufacturing', timezone: 'Asia/Ho_Chi_Minh', deviceCount: 12 },
      { code: 'SOUTH', name: 'South Works', timezone: 'UTC', deviceCount: 4 },
    ];
    const sensorTemplates = [
      { key: 'temperature_c', name: 'Temperature', unit: '°C', min: -20, max: 150, threshold: 80, clear: 75, value: 64 },
      { key: 'vibration_mm_s', name: 'Vibration', unit: 'mm/s', min: 0, max: 50, threshold: 5, clear: 4, value: 2 },
      { key: 'power_kw', name: 'Power', unit: 'kW', min: 0, max: 100, threshold: 8, clear: 7, value: 4 },
      { key: 'rpm', name: 'Rotational speed', unit: 'rpm', min: 0, max: 10000, value: 1400 },
    ];

    for (const factory of factories) {
      const factoryId = makeId(factory.code);
      const inserted = await sql`
        INSERT INTO factories (id, code, name, timezone, description)
        VALUES (${factoryId}, ${factory.code}, ${factory.name}, ${factory.timezone}, 'Synthetic FactoryPulse demo')
        ON CONFLICT (code) DO NOTHING RETURNING id
      `.execute(trx);
      if (!inserted.rows.length) continue;
      await sql`INSERT INTO factory_counters (factory_id) VALUES (${factoryId})`.execute(trx);

      for (const [handle, name, role] of factory.code === 'NORTH'
        ? [['admin', 'Alex Morgan', 'MANAGER'], ['manager', 'Morgan Lee', 'MANAGER'],
          ['operator', 'Jordan Kim', 'OPERATOR'], ['tech', 'Taylor Chen', 'TECHNICIAN'], ['viewer', 'Casey Ray', 'VIEWER']]
        : [['other', 'Sam Rivera', 'MANAGER']]) {
        const email = handle + '@factorypulse.demo';
        const user = await sql<{ id: string }>`
          INSERT INTO users (id, email, display_name, password_hash, is_admin)
          VALUES (${makeId(email)}, ${email}, ${name}, ${passwordHash}, ${handle === 'admin'})
          ON CONFLICT (email) DO NOTHING RETURNING id
        `.execute(trx);
        const userId = user.rows[0]?.id;
        if (!userId) throw new Error('A demo user email already exists');
        await sql`INSERT INTO factory_memberships (factory_id, user_id, role)
                  VALUES (${factoryId}, ${userId}, ${role}::factory_role)`.execute(trx);
        await sql`INSERT INTO notification_preferences (factory_id, user_id, email_enabled)
                  VALUES (${factoryId}, ${userId}, true)`.execute(trx);
      }

      const areaIds = ['Assembly hall', 'Machining hall'].map((name, i) => ({ name, id: makeId(`${factory.code}:area:${i}`), code: `A${i + 1}` }));
      for (const { id, name, code } of areaIds) {
        await sql`INSERT INTO areas (id, factory_id, code, name) VALUES (${id}, ${factoryId}, ${code}, ${name})`.execute(trx);
      }
      const lines = ['Assembly', 'Finishing', 'Conveying', 'Machining'];
      for (const [index, name] of lines.entries()) {
        const lineId = makeId(`${factory.code}:line:${index}`);
        const area = areaIds[Math.floor(index / 2)]!;
        await sql`INSERT INTO production_lines (id, factory_id, area_id, code, name)
                  VALUES (${lineId}, ${factoryId}, ${area.id}, ${'L' + (index + 1)}, ${name})`.execute(trx);

        for (let position = 1; position <= factory.deviceCount / lines.length; position++) {
          const key = `${factory.code.toLowerCase()}-l${index + 1}-m0${position}`;
          const id = makeId(key);
          const enabled = factory.code === 'NORTH';
          const historic = enabled && position === 1 && index < 2;
          const commissioned = historic ? sql`now() - INTERVAL '25 hours'` : sql`now()`;
          await sql`INSERT INTO devices (id, factory_id, line_id, device_key, name, equipment_type,
                                           expected_interval_sec, offline_timeout_sec, simulation_enabled, commissioned_at)
                    VALUES (${id}, ${factoryId}, ${lineId}, ${key}, ${name + ' motor ' + position}, 'MOTOR',
                            2, 10, ${enabled}, ${commissioned})`.execute(trx);
          await sql`INSERT INTO device_live_state (device_id, factory_id) VALUES (${id}, ${factoryId})`.execute(trx);
          await sql`
            INSERT INTO alert_rules (id, factory_id, device_id, kind, name, severity)
            VALUES (${makeId(key + ':offline')}, ${factoryId}, ${id}, 'OFFLINE', 'Device offline', 'WARNING')
          `.execute(trx);
          for (const sensor of sensorTemplates) {
            const sensorId = makeId(key + ':' + sensor.key);
            await sql`INSERT INTO sensors (id, factory_id, device_id, metric_key, display_name, unit, min_valid, max_valid, precision)
                      VALUES (${sensorId}, ${factoryId}, ${id}, ${sensor.key}, ${sensor.name}, ${sensor.unit}, ${sensor.min}, ${sensor.max}, 2)`.execute(trx);
            if (sensor.threshold !== undefined) {
              const severity = sensor.key === 'temperature_c' ? 'CRITICAL' : 'WARNING';
              await sql`INSERT INTO alert_rules (id, factory_id, device_id, sensor_id, kind, name, comparator, threshold, clear_threshold, trigger_count, clear_count, severity)
                        VALUES (${makeId(key + ':' + sensor.key + ':threshold')}, ${factoryId}, ${id}, ${sensorId}, 'THRESHOLD', ${'High ' + sensor.name.toLowerCase()}, 'GT',
                                ${sensor.threshold}, ${sensor.clear}, 3, 3, ${severity}::severity)`.execute(trx);
            }
          }
          await sql`INSERT INTO rule_states (factory_id, device_id, rule_id)
                    SELECT factory_id, device_id, id FROM alert_rules WHERE device_id = ${id}`.execute(trx);

          if (historic) {
            await sql`
              WITH samples AS MATERIALIZED (
                SELECT observed, gen_random_uuid() AS message_id, row_number() OVER (ORDER BY observed) AS step
                FROM generate_series(date_trunc('minute', now()) - INTERVAL '24 hours',
                                     date_trunc('minute', now()) - INTERVAL '1 minute', INTERVAL '1 minute') observed
              )
              INSERT INTO telemetry_readings (observed_at, factory_id, device_id, sensor_id, message_id, received_at, value, quality)
              SELECT p.observed, ${factoryId}, ${id}, s.id, p.message_id, p.observed,
                     CASE WHEN s.metric_key = 'temperature_c' AND p.observed >= now() - INTERVAL '10 hours 5 minutes'
                        AND p.observed < now() - INTERVAL '9 hours 14 minutes'
                      THEN 85 + 0.7 * sin(p.step / 5.0) ELSE m.baseline * (1 + 0.025 * sin(p.step / 7.0)) END,
                     'GOOD'
              FROM samples p CROSS JOIN sensors s
              JOIN (VALUES ${sql.join(sensorTemplates.map(s => sql`(${s.key}::text,${s.value}::double precision)`))})
                m(metric_key, baseline) ON m.metric_key = s.metric_key
              WHERE s.device_id = ${id}
            `.execute(trx);
            await sql`
              INSERT INTO device_state_history(factory_id, device_id, state_kind, from_state, to_state, effective_at, cause, event_id)
              VALUES
                (${factoryId}, ${id}, 'CONNECTIVITY', 'UNKNOWN', 'ONLINE', now()-INTERVAL '24 hours', 'DEMO_SEED', gen_random_uuid()),
                (${factoryId}, ${id}, 'OPERATING', 'UNKNOWN', 'RUNNING', now()-INTERVAL '24 hours', 'DEMO_SEED', gen_random_uuid()),
                (${factoryId}, ${id}, 'CONNECTIVITY', 'ONLINE', 'UNKNOWN', date_trunc('minute', now()), 'DEMO_SEED', gen_random_uuid()),
                (${factoryId}, ${id}, 'OPERATING', 'RUNNING', 'UNKNOWN', date_trunc('minute', now()), 'DEMO_SEED', gen_random_uuid())
            `.execute(trx);

            const incidentId = makeId(key + ':historic-incident');
            const number = String(index + 1).padStart(6, '0');
            await sql`
              INSERT INTO incidents (id, factory_id, device_id, number, title, description, severity, source,
                                     state, opened_at, acknowledged_at, acknowledged_by, resolved_at, resolved_by, resolution_note)
              VALUES (${incidentId}, ${factoryId}, ${id}, ${'INC-' + number}, 'Demo temperature excursion',
                      'Synthetic seed event', 'CRITICAL', 'AUTO', 'RESOLVED', now()-INTERVAL '10 hours',
                      now()-INTERVAL '9 hours 55 minutes', ${makeId('operator@factorypulse.demo')},
                      now()-INTERVAL '9 hours', ${makeId('manager@factorypulse.demo')}, 'Synthetic repair verified.')
            `.execute(trx);
            await sql`
              INSERT INTO work_orders (id, factory_id, device_id, incident_id, number, title, description,
                                       state, assignee_user_id, assigned_at, started_at, completed_at, completion_note, created_at)
              VALUES (${makeId(key + ':historic-order')}, ${factoryId}, ${id}, ${incidentId}, ${'WO-' + number},
                      'Demo cooling inspection', 'Synthetic corrective maintenance', 'COMPLETED',
                      ${makeId('tech@factorypulse.demo')}, now()-INTERVAL '9 hours 50 minutes', now()-INTERVAL '9 hours 40 minutes',
                      now()-INTERVAL '9 hours 10 minutes', 'Synthetic repair completed.', now()-INTERVAL '9 hours 50 minutes')
            `.execute(trx);
            await sql`
              INSERT INTO work_order_events (factory_id, work_order_id, actor_user_id, from_state, to_state, action, note, occurred_at)
              VALUES
                (${factoryId}, ${makeId(key + ':historic-order')}, ${makeId('manager@factorypulse.demo')}, NULL, 'ASSIGNED',
                  'CREATE', NULL, now()-INTERVAL '9 hours 50 minutes'),
                (${factoryId}, ${makeId(key + ':historic-order')}, ${makeId('tech@factorypulse.demo')}, 'ASSIGNED', 'IN_PROGRESS',
                  'START', NULL, now()-INTERVAL '9 hours 40 minutes'),
                (${factoryId}, ${makeId(key + ':historic-order')}, ${makeId('tech@factorypulse.demo')}, 'IN_PROGRESS', 'COMPLETED',
                  'COMPLETE', 'Synthetic repair completed.', now()-INTERVAL '9 hours 10 minutes')
            `.execute(trx);
            await sql`
              INSERT INTO alerts (id, factory_id, device_id, rule_id, incident_id, severity, state, first_breach_at,
                                  triggered_at, last_breach_at, cleared_at, clear_reason, trigger_value, rule_snapshot_json)
              SELECT ${makeId(key + ':historic-alert')}, ${factoryId}, ${id}, r.id, ${incidentId}, 'CRITICAL', 'CLEARED', now()-INTERVAL '10 hours 4 seconds',
                     now()-INTERVAL '10 hours', now()-INTERVAL '9 hours 15 minutes', now()-INTERVAL '9 hours 14 minutes',
                     'THRESHOLD_RECOVERED', 84, jsonb_build_object('kind', r.kind, 'metricKey', s.metric_key, 'unit', s.unit,
                         'comparator', r.comparator, 'threshold', r.threshold, 'clearThreshold', r.clear_threshold,
                         'triggerCount', r.trigger_count, 'clearCount', r.clear_count, 'severity', r.severity)
              FROM alert_rules r JOIN sensors s ON s.id = r.sensor_id
              WHERE r.device_id = ${id} AND s.metric_key = 'temperature_c'
            `.execute(trx);
          }
          if (enabled && index === 0 && position === 1) {
            await sql`INSERT INTO maintenance_plans (id, factory_id, device_id, name, instructions,
                                                     interval_days, lead_days, next_due_date, default_assignee_user_id)
                      VALUES (${makeId(key + ':plan')}, ${factoryId}, ${id}, 'Cooling inspection',
                              'Inspect the simulated motor and record findings.', 14, 1,
                              (now() AT TIME ZONE ${factory.timezone})::date + 2, ${makeId('tech@factorypulse.demo')})`.execute(trx);
          }
        }
      }
      if (factory.code === 'NORTH') {
        await sql`UPDATE factory_counters SET next_incident_number = 3, next_work_order_number = 3
                  WHERE factory_id = ${factoryId}`.execute(trx);
      }
    }
  });
  console.log(JSON.stringify({ event: 'seed.checked', demo: SEED_DEMO_DATA === 'true' }));
} finally {
  await db.destroy();
}
