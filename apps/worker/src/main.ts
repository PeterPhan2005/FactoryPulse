import { createClient } from 'redis';
import nodemailer from 'nodemailer';
import { Counter, Gauge } from 'prom-client';
import { checkDatabase, connect, sql } from '../../../packages/db/src/connection.js';
import { retentionDays } from '../../../packages/config/src/telemetry.js';
import { scanOffline } from '../../../packages/domain/src/ingestion.js';
import { integer, log, required, serviceHealth, shutdown } from '../../../packages/config/src/runtime.js';

const db = connect(required('DATABASE_URL'));
const redis = createClient({ url: required('REDIS_URL'), disableOfflineQueue: true, commandsQueueMaxLength: 64, socket: { connectTimeout: 1500 } });
redis.on('error', () => log('worker.redis_unavailable'));
void redis.connect().catch(() => {});
const mailer = nodemailer.createTransport({
  host: required('SMTP_HOST'), port: integer('SMTP_PORT', 1025, 1, 65535),
  secure: process.env.SMTP_SECURE === 'true', connectionTimeout: 3000, greetingTimeout: 3000, socketTimeout: 5000,
  ...(process.env.SMTP_USER && process.env.SMTP_PASSWORD
    ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } } : {}),
});
const mailFrom = required('MAIL_FROM');
const { registry, close: closeHealth } = serviceHealth(integer('HEALTH_PORT', 9102, 1, 65535), async () => {
  await checkDatabase(db);
  return true;
});
const runs = new Counter({ name: 'factorypulse_scheduler_runs_total', help: 'Worker cycle results', labelNames: ['task', 'outcome'], registers: [registry] });
const backlog = new Gauge({ name: 'factorypulse_outbox_pending', help: 'Unpublished events', registers: [registry] });
const alertTriggers = new Counter({ name: 'factorypulse_alerts_triggered_total', help: 'Committed alerts by rule and severity',
  labelNames: ['kind','severity'], registers: [registry] });
const alertClears = new Counter({ name: 'factorypulse_alerts_cleared_total', help: 'Committed alert recovery by rule',
  labelNames: ['kind'], registers: [registry] });
const totals = new Map<string,number>();
const oldest = new Gauge({ name: 'factorypulse_outbox_oldest_age_seconds', help: 'Age of oldest unpublished event', registers: [registry] });

type EventRow = {
  id: string; factory_id: string; type: string; aggregate_id: string; occurred_at: Date;
  payload_json: { deviceId?: string; assigneeUserId?: string; severity?: string }; attempts: number;
};

async function notifications() {
  await db.transaction().execute(async tx => {
    const { rows } = await sql<EventRow>`
      SELECT e.* FROM outbox_events e
      WHERE NOT EXISTS (SELECT 1 FROM processed_events p WHERE p.consumer = 'notifications' AND p.event_id = e.id)
      ORDER BY e.occurred_at, e.id LIMIT 24 FOR UPDATE OF e SKIP LOCKED
    `.execute(tx);
    for (const event of rows) {
      const route = event.type.startsWith('alert.') ? 'alert' : event.type.startsWith('incident.') ? 'incident' : 'work_order';
      const kind = event.type === 'alert.triggered.v1' && event.payload_json.severity === 'CRITICAL' ? 'critical_alert'
        : event.type === 'work_order.assigned.v1' ? 'assignment'
        : ['incident.updated.v1', 'incident.resolved.v1'].includes(event.type) ? 'incident_update'
        : event.type === 'maintenance.generated.v1' ? 'maintenance_due' : null;
      if (kind) {
        const title = { critical_alert: 'Critical simulated alert', assignment: 'Work order assigned',
          incident_update: 'Incident updated', maintenance_due: 'Preventive maintenance scheduled' }[kind];
        const body = 'Review this update in your FactoryPulse workspace.';
        await sql`
          WITH eligible AS (
            SELECT u.id, u.email, coalesce(p.email_enabled, false) AS email_enabled
            FROM factory_memberships m JOIN users u ON u.id = m.user_id
            LEFT JOIN notification_preferences p ON p.factory_id = m.factory_id AND p.user_id = m.user_id
            WHERE m.factory_id = ${event.factory_id} AND m.revoked_at IS NULL AND u.disabled_at IS NULL
              AND CASE ${kind}::text
                WHEN 'critical_alert' THEN (m.role IN ('MANAGER','OPERATOR') OR u.is_admin) AND coalesce(p.critical_alerts, true)
                WHEN 'assignment' THEN m.user_id = ${event.payload_json.assigneeUserId ?? null}::uuid AND coalesce(p.assignment,true)
                WHEN 'incident_update' THEN m.role = 'MANAGER' AND coalesce(p.incident_updates,true)
                ELSE (m.role = 'MANAGER' OR m.user_id = ${event.payload_json.assigneeUserId ?? null}::uuid) AND coalesce(p.maintenance_due,true)
              END
          ), inserted AS (
            INSERT INTO notifications (factory_id,recipient_user_id,event_id,kind,title,body,entity_type,entity_id)
            SELECT ${event.factory_id},id,${event.id},${kind},${title},${body},${route},${event.aggregate_id} FROM eligible
            ON CONFLICT (recipient_user_id,event_id,kind) DO NOTHING
          )
          INSERT INTO email_jobs (factory_id,event_id,recipient_email,template,payload_json)
          SELECT ${event.factory_id},${event.id},email,${kind},${{ title, body }} FROM eligible WHERE email_enabled
          ON CONFLICT (event_id,recipient_email,template) DO NOTHING
        `.execute(tx);
      }
      await sql`INSERT INTO processed_events(consumer,event_id) VALUES ('notifications',${event.id}) ON CONFLICT DO NOTHING`.execute(tx);
    }
  });
}

async function publishOutbox() {
  await db.transaction().execute(async tx => {
    const { rows } = await sql<EventRow>`
      SELECT e.* FROM outbox_events e
      WHERE e.published_at IS NULL AND e.next_attempt_at <= now() AND
        EXISTS (SELECT 1 FROM processed_events p WHERE p.consumer = 'notifications' AND p.event_id = e.id)
      ORDER BY e.next_attempt_at, e.id LIMIT 12 FOR UPDATE OF e SKIP LOCKED
    `.execute(tx);
    for (const event of rows) {
      let timedOut: NodeJS.Timeout | undefined;
      try {
        const message = { eventId: event.id, type: event.type, entityType: event.type.split('.')[0], entityId: event.aggregate_id,
          factoryId: event.factory_id, deviceId: event.payload_json.deviceId, occurredAt: event.occurred_at };
        await Promise.race([
          redis.publish('factorypulse:domain', JSON.stringify(message)),
          new Promise<never>((_, reject) => { timedOut = setTimeout(() => reject(new Error('Redis timeout')), 500); }),
        ]);
        await sql`UPDATE outbox_events SET published_at = now(), updated_at = now(), last_error = NULL WHERE id = ${event.id}`.execute(tx);
      } catch {
        const delay = [5, 30, 120, 300][Math.min(event.attempts, 3)]!;
        await sql`UPDATE outbox_events SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => ${delay}),
                  updated_at = now(), last_error = 'Redis publication unavailable' WHERE id = ${event.id}`.execute(tx);
      } finally {
        if (timedOut) clearTimeout(timedOut);
      }
    }
  });
}

type Email = { id: string; recipient_email: string; payload_json: { title: string; body: string }; attempts: number };
async function sendEmail() {
  const { rows } = await sql<Email>`
    WITH candidate AS (
      SELECT id FROM email_jobs WHERE status = 'PENDING' AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until <= now())
      ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE email_jobs j SET lease_until = now() + INTERVAL '30 seconds', updated_at = now()
    FROM candidate c WHERE j.id = c.id RETURNING j.id, j.recipient_email, j.payload_json, j.attempts
  `.execute(db);
  const job = rows[0];
  if (!job) return;
  try {
    await mailer.sendMail({ from: mailFrom, to: job.recipient_email, subject: job.payload_json.title, text: job.payload_json.body,
      messageId: `<${job.id}@factorypulse.demo>` });
    await sql`UPDATE email_jobs SET status = 'SENT', sent_at = now(), lease_until = NULL, updated_at = now(),
                attempts = attempts + 1, last_error = NULL WHERE id = ${job.id}`.execute(db);
  } catch {
    const attempts = job.attempts + 1;
    const delay = [5, 30, 120, 300, 300][Math.min(attempts - 1, 4)]!;
    await sql`UPDATE email_jobs SET status = ${attempts >= 5 ? 'FAILED' : 'PENDING'}::email_status, attempts = ${attempts},
                next_attempt_at = now() + make_interval(secs => ${delay}), lease_until = NULL,
                updated_at = now(), last_error = 'SMTP delivery unavailable' WHERE id = ${job.id}`.execute(db);
  }
}

async function maintenance() {
  const { rows: candidates } = await sql<{ id: string; device_id: string }>`
    SELECT p.id, p.device_id FROM maintenance_plans p JOIN factories f ON f.id = p.factory_id
    WHERE p.enabled AND p.archived_at IS NULL AND f.archived_at IS NULL
      AND p.next_due_date <= (now() AT TIME ZONE f.timezone)::date + p.lead_days
    ORDER BY p.next_due_date, p.id
  `.execute(db);
  for (const candidate of candidates) {
    await db.transaction().execute(async tx => {
      const locked = await sql`SELECT l.device_id FROM device_live_state l JOIN devices d ON d.id = l.device_id
        WHERE l.device_id = ${candidate.device_id} AND d.archived_at IS NULL FOR UPDATE OF l`.execute(tx);
      if (!locked.rows.length) return;
      const { rows } = await sql<{
        id: string; factory_id: string; device_id: string; name: string; instructions: string; interval_days: number;
        next_due: string; local_date: string; lead_days: number; timezone: string; assignee: string | null;
      }>`
        SELECT p.id, p.factory_id, p.device_id, p.name, p.instructions, p.interval_days, p.next_due_date::text AS next_due,
               p.lead_days, f.timezone, (now() AT TIME ZONE f.timezone)::date::text AS local_date, m.user_id AS assignee
        FROM maintenance_plans p JOIN factories f ON f.id = p.factory_id
        LEFT JOIN factory_memberships m ON m.factory_id = p.factory_id AND m.user_id = p.default_assignee_user_id
          AND m.revoked_at IS NULL AND m.role = 'TECHNICIAN'
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = m.user_id AND u.disabled_at IS NULL)
        WHERE p.id = ${candidate.id} AND p.enabled AND p.archived_at IS NULL FOR UPDATE OF p
      `.execute(tx);
      const plan = rows[0];
      if (!plan) return;
      const day = 86400000;
      const today = Date.parse(plan.local_date);
      let due = Date.parse(plan.next_due);
      let skipped = 0;
      while (due < today - 30 * day && skipped++ < 100) {
        const date = new Date(due).toISOString().slice(0, 10);
        await sql`INSERT INTO maintenance_occurrences(factory_id,plan_id,due_date,outcome,reason)
                  VALUES (${plan.factory_id},${plan.id},${date}::date,'SKIPPED','Due date older than 30 days')
                  ON CONFLICT (plan_id,due_date) DO NOTHING`.execute(tx);
        due += plan.interval_days * day;
      }
      for (let index = 0; due >= today - 30 * day && due <= today + plan.lead_days * day && index < 3; index++) {
        const date = new Date(due).toISOString().slice(0, 10);
        due += plan.interval_days * day;
        const exists = await sql`SELECT 1 FROM maintenance_occurrences WHERE plan_id = ${plan.id} AND due_date = ${date}::date`.execute(tx);
        if (exists.rows.length) continue;
        const counter = await sql<{ n: string }>`
          UPDATE factory_counters SET next_work_order_number = next_work_order_number + 1, updated_at = now()
          WHERE factory_id = ${plan.factory_id} RETURNING (next_work_order_number - 1)::text AS n
        `.execute(tx);
        const state = plan.assignee ? 'ASSIGNED' : 'OPEN';
        const order = await sql<{ id: string }>`
          INSERT INTO work_orders (factory_id,device_id,maintenance_plan_id,scheduled_occurrence_date,number,title,
            description,state,assignee_user_id,assigned_at,due_at)
          VALUES (${plan.factory_id},${plan.device_id},${plan.id},${date}::date,${'WO-' + counter.rows[0]!.n.padStart(6,'0')},
            ${'Preventive: ' + plan.name},${plan.instructions},${state}::work_order_state,${plan.assignee},
            CASE WHEN ${plan.assignee}::uuid IS NULL THEN NULL ELSE now() END,
            ((${date}::date + 1)::timestamp AT TIME ZONE ${plan.timezone}) - INTERVAL '1 millisecond')
          RETURNING id
        `.execute(tx);
        const id = order.rows[0]!.id;
        await sql`INSERT INTO maintenance_occurrences(factory_id,plan_id,due_date,work_order_id,outcome)
                  VALUES (${plan.factory_id},${plan.id},${date}::date,${id},'GENERATED')`.execute(tx);
        await sql`INSERT INTO work_order_events(factory_id,work_order_id,to_state,action)
                  VALUES (${plan.factory_id},${id},${state}::work_order_state,'GENERATE')`.execute(tx);
        await sql`INSERT INTO audit_logs(factory_id,action,entity_type,entity_id,summary)
                  VALUES (${plan.factory_id},'maintenance.generated','work_order',${id},'Preventive order generated')`.execute(tx);
        await sql`INSERT INTO outbox_events(factory_id,type,aggregate_id,payload_json)
                  VALUES (${plan.factory_id},'maintenance.generated.v1',${id},
                    ${{ deviceId: plan.device_id, assigneeUserId: plan.assignee }})`.execute(tx);
      }
      const next = new Date(due).toISOString().slice(0, 10);
      if (next !== plan.next_due) {
        await sql`UPDATE maintenance_plans SET next_due_date = ${next}::date, version = version + 1, updated_at = now()
                  WHERE id = ${plan.id}`.execute(tx);
      }
    });
  }
}

async function housekeeping() {
  await sql`
    DELETE FROM telemetry_messages WHERE message_id IN (SELECT message_id FROM telemetry_messages
      WHERE observed_at < now() - make_interval(days => ${retentionDays() + 2}) AND received_at < now() - INTERVAL '2 days'
      ORDER BY received_at LIMIT 1000)
  `.execute(db);
  await sql`DELETE FROM idempotency_keys WHERE id IN (SELECT id FROM idempotency_keys WHERE expires_at < now() LIMIT 1000)`.execute(db);
}

async function scenarioLeases() {
  await sql`
    WITH failed AS (
      UPDATE simulator_scenarios SET state = 'FAILED', failure_reason = 'Simulator lease expired', ends_at = now(),
        updated_at = now(), version = version + 1
      WHERE state = 'RUNNING' AND lease_until <= now() RETURNING id, factory_id, device_id
    )
    INSERT INTO outbox_events(factory_id,type,aggregate_id,payload_json)
    SELECT factory_id,'scenario.updated.v1',id,jsonb_build_object('deviceId',device_id) FROM failed
  `.execute(db);
}

let stopping = false;
const timers = new Set<NodeJS.Timeout>();
const running = new Set<Promise<unknown>>();
function cycle(task: string, interval: number, run: () => Promise<unknown>) {
  const tick = () => {
    const job = run().then(() => runs.inc({ task, outcome: 'ok' })).catch(() => {
      runs.inc({ task, outcome: 'error' });
      log('worker.cycle_failed', { task });
    }).finally(() => {
      running.delete(job);
      if (stopping) return;
      const timer = setTimeout(() => { timers.delete(timer); tick(); }, interval);
      timers.add(timer);
    });
    running.add(job);
  };
  tick();
}
cycle('offline', 1000 * integer('OFFLINE_SCAN_SEC', 2, 1, 10), () => scanOffline(db));
cycle('maintenance', 1000 * integer('MAINTENANCE_SCAN_SEC', 30, 1, 300), maintenance);
cycle('scenarios', 2000, scenarioLeases);
cycle('notifications', 500, notifications);
cycle('outbox', 500, publishOutbox);
cycle('email', 750, sendEmail);
cycle('retention', 60_000, housekeeping);
cycle('alert-metrics', 10_000, async () => {
  const { rows }=await sql<{kind:string;severity:string;cleared:number;raised:number}>`
    SELECT r.kind, a.severity, count(*)::int AS raised,
      count(*) FILTER(WHERE a.state='CLEARED')::int AS cleared
    FROM alerts a JOIN alert_rules r ON r.id=a.rule_id JOIN outbox_events e ON e.aggregate_id=a.id AND e.type='alert.triggered.v1'
    GROUP BY r.kind,a.severity
  `.execute(db);
  for (const {kind,severity,raised,cleared} of rows) {
    const key=kind+':'+severity;
    const previousRaised=totals.get(key+':raised') ?? 0;
    const previousCleared=totals.get(key+':cleared') ?? 0;
    alertTriggers.inc({kind,severity},Math.max(0,raised-previousRaised));
    alertClears.inc({kind},Math.max(0,cleared-previousCleared));
    totals.set(key+':raised',raised);
    totals.set(key+':cleared',cleared);
  }
});
cycle('outbox-metrics', 10_000, async () => {
  const { rows } = await sql<{ count: number; age: number }>`
    SELECT count(*)::int AS count, coalesce(extract(epoch FROM now() - min(occurred_at)),0)::float8 AS age
    FROM outbox_events WHERE published_at IS NULL
  `.execute(db);
  backlog.set(rows[0]!.count);
  oldest.set(Math.max(0, rows[0]!.age));
});

shutdown(async () => {
  stopping = true;
  timers.forEach(timer => clearTimeout(timer));
  await Promise.all([...running, closeHealth()]);
  mailer.close();
  if (redis.isOpen) redis.destroy();
  await db.destroy();
});
