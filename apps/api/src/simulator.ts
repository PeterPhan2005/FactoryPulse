import { timingSafeEqual } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { claimInput, finishInput, heartbeatInput } from '../../../packages/contracts/src/simulator.js';
import { scenarioTypes } from '../../../packages/contracts/src/telemetry.js';
import { authenticate } from './auth.js';
import { checkVersion, expected, idempotent, lockDevice, recordChange } from './commands.js';
import { ApiError, camel, conflict, db, factoryScope, id, internalToken, invalid, missing, pageResponse, paging,
  parse, response, simulationEnabled, simulationLimit } from './context.js';
import type { Tx } from './context.js';

const scenarioStates = ['QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED'] as const;
const scenarioQuery = z.strictObject({ ...paging, deviceId: z.uuid().optional(), state: z.enum(scenarioStates).optional() });
const startInput = z.strictObject({
  type: z.enum(scenarioTypes), durationSec: z.int().min(10).max(300),
  params: z.strictObject({ target: z.number().optional() }).default({}),
});
const targetMetric = new Map([['OVERHEAT','temperature_c'],['POWER_SPIKE','power_kw'],['VIBRATION_SPIKE','vibration_mm_s']]);

function requireInternal(req: Request) {
  if (!simulationEnabled) throw missing();
  const received = Buffer.from(req.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + internalToken);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new ApiError(401, 'INVALID_SERVICE_TOKEN', 'Invalid service token.');
  }
}

const eligible = sql`
  SELECT d.id,d.device_key,d.factory_id,d.expected_interval_sec,d.offline_timeout_sec
  FROM devices d JOIN factories f ON f.id=d.factory_id
  WHERE d.simulation_enabled AND d.archived_at IS NULL AND f.archived_at IS NULL
    AND EXISTS (SELECT 1 FROM sensors s WHERE s.device_id=d.id AND s.enabled)
  ORDER BY f.code,d.device_key LIMIT ${simulationLimit}
`;
const scenarioJson = sql`jsonb_build_object('id', ss.id, 'type', ss.type, 'version', ss.version, 'durationSec', ss.duration_sec,
  'params', ss.params_json, 'startsAt', ss.starts_at, 'leaseUntil', ss.lease_until, 'claimedByInstanceId', ss.claimed_by_instance_id)`;

async function keepOwnership(tx: Tx, instanceId: string) {
  await sql`SELECT pg_advisory_xact_lock(665430073)`.execute(tx);
  const result = await sql`SELECT 1 FROM simulator_instances WHERE instance_id<>${instanceId}
    AND last_heartbeat_at>now()-INTERVAL '15 seconds' LIMIT 1`.execute(tx);
  if (result.rows.length) throw conflict('SIMULATOR_BUSY', 'Another simulator instance holds the lease.');
}

@ApiExcludeController()
@Controller('internal/v1/simulator')
export class InternalSimulatorController {
  @Get('config')
  async config(@Req() req: Request) {
    requireInternal(req);
    const { rows } = await sql<Record<string, unknown>>`
      WITH eligible AS (${eligible})
      SELECT d.id, d.factory_id,d.device_key,d.expected_interval_sec,
        coalesce((
          SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('metricKey',s.metric_key,'unit',s.unit,'minValid',s.min_valid,
              'maxValid',s.max_valid,'triggerThreshold',(SELECT r.threshold FROM alert_rules r WHERE r.sensor_id=s.id
                AND r.kind='THRESHOLD' AND r.comparator='GT' AND r.enabled AND r.archived_at IS NULL ORDER BY r.threshold DESC LIMIT 1)))
              ORDER BY s.metric_key)
          FROM sensors s WHERE s.device_id=d.id AND s.enabled
        ), '[]'::jsonb) AS sensors,
        CASE WHEN ss.state='QUEUED' THEN ${scenarioJson} END AS queued_scenario,
        CASE WHEN ss.state='RUNNING' THEN ${scenarioJson} END AS running_scenario
      FROM eligible d LEFT JOIN simulator_scenarios ss ON ss.device_id=d.id AND ss.state IN ('QUEUED','RUNNING')
      ORDER BY d.device_key
    `.execute(db);
    return response({ pollIntervalMs: 1000, deviceLimit: simulationLimit, devices: rows.map(camel) });
  }

  @Post('heartbeat')
  @HttpCode(200)
  async heartbeat(@Req() req: Request, @Body() body: unknown) {
    requireInternal(req);
    const data = parse(heartbeatInput, body);
    await db.transaction().execute(async tx => {
      await keepOwnership(tx, data.instanceId);
      await sql`
        INSERT INTO simulator_instances(instance_id,last_heartbeat_at,broker_connected)
        VALUES (${data.instanceId},now(),${data.brokerConnected})
        ON CONFLICT(instance_id) DO UPDATE SET last_heartbeat_at=now(),broker_connected=excluded.broker_connected,updated_at=now()
      `.execute(tx);
      if (!data.devices.length) return;
      const packed = data.devices.map(device => ({ device_id:device.deviceId,boot_id:device.bootId,last_seq:device.lastSeq,
        operating_state:device.operatingState,active_scenario_id:device.activeScenarioId ?? null }));
      const result = await sql`
        WITH eligible AS (${eligible}), incoming AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(packed)}::jsonb)
            AS x(device_id uuid,boot_id uuid,last_seq bigint,operating_state operating_state,active_scenario_id uuid)
        ), leased AS (
          UPDATE simulator_scenarios ss SET lease_until=now()+INTERVAL '15 seconds',updated_at=now()
          FROM incoming i WHERE ss.id=i.active_scenario_id AND ss.device_id=i.device_id AND ss.state='RUNNING'
          AND ss.claimed_by_instance_id=${data.instanceId} AND ss.lease_until>now() RETURNING ss.id
        )
        INSERT INTO simulator_runtime(device_id,factory_id,boot_id,last_seq,operating_state,active_scenario_id,last_heartbeat_at)
        SELECT d.id,d.factory_id,i.boot_id,i.last_seq,i.operating_state,l.id,now()
        FROM incoming i JOIN eligible d ON d.id=i.device_id LEFT JOIN leased l ON l.id=i.active_scenario_id
        ON CONFLICT(device_id) DO UPDATE SET boot_id=excluded.boot_id,last_seq=excluded.last_seq,
          operating_state=excluded.operating_state,active_scenario_id=excluded.active_scenario_id,last_heartbeat_at=now(),updated_at=now()
        RETURNING device_id
      `.execute(tx);
      if (result.rows.length !== data.devices.length) throw missing();
    });
    return response({ serverTime: new Date().toISOString(), acceptedCount: data.devices.length });
  }

  @Post('scenarios/:scenarioId/claim')
  @HttpCode(200)
  async claim(@Req() req: Request, @Param('scenarioId') raw: string, @Body() body: unknown) {
    requireInternal(req);
    const scenarioId = id(raw);
    const data = parse(claimInput, body);
    return db.transaction().execute(async tx => {
      await keepOwnership(tx, data.instanceId);
      const { rows } = await sql<Record<string, unknown>>`
        WITH eligible AS (${eligible})
        UPDATE simulator_scenarios ss SET state='RUNNING',starts_at=now(),updated_at=now(),version=version+1,
          claimed_by_instance_id=${data.instanceId},lease_until=now()+INTERVAL '15 seconds'
        WHERE ss.id=${scenarioId} AND ss.version=${data.expectedVersion} AND ss.state='QUEUED'
          AND EXISTS(SELECT 1 FROM eligible d WHERE d.id=ss.device_id)
          AND EXISTS(SELECT 1 FROM simulator_instances i WHERE i.instance_id=${data.instanceId} AND broker_connected
            AND last_heartbeat_at>now()-INTERVAL '15 seconds')
        RETURNING ss.*
      `.execute(tx);
      const row = rows[0];
      if (!row) throw conflict('SCENARIO_CONFLICT', 'This scenario can no longer be claimed.');
      await emitScenario(tx, row);
      return response(camel(row));
    });
  }

  @Post('scenarios/:scenarioId/finish')
  @HttpCode(200)
  async finish(@Req() req: Request, @Param('scenarioId') raw: string, @Body() body: unknown) {
    requireInternal(req);
    const scenarioId = id(raw);
    const data = parse(finishInput, body);
    return db.transaction().execute(async tx => {
      await keepOwnership(tx, data.instanceId);
      const { rows } = await sql<Record<string, unknown>>`
        UPDATE simulator_scenarios SET state=${data.outcome}::scenario_state,ends_at=now(),lease_until=NULL,updated_at=now(),
          version=version+1,failure_reason=${data.outcome === 'FAILED' ? data.reason ?? 'Simulator reported failure' : null}
        WHERE id=${scenarioId} AND state='RUNNING' AND version=${data.expectedVersion}
          AND claimed_by_instance_id=${data.instanceId} AND lease_until>now() RETURNING *
      `.execute(tx);
      const row = rows[0];
      if (!row) throw conflict('SCENARIO_CONFLICT', 'This scenario can no longer be finished.');
      await emitScenario(tx, row);
      return response(camel(row));
    });
  }
}

function emitScenario(tx: Tx, row: Record<string, unknown>) {
  return sql`INSERT INTO outbox_events(factory_id,type,aggregate_id,payload_json)
    VALUES (${row.factory_id},'scenario.updated.v1',${row.id},${{ deviceId: row.device_id }})`.execute(tx);
}

@Controller('api/v1/factories/:factoryId')
export class SimulatorController {
  @Get('simulator/status')
  async status(@Req() req: Request, @Param('factoryId') raw: string) {
    const factoryId = id(raw);
    await factoryScope(await authenticate(req), factoryId, ['MANAGER']);
    const { rows } = await sql<Record<string, unknown>>`
      WITH eligible AS (${eligible}), last AS (
        SELECT * FROM simulator_instances ORDER BY last_heartbeat_at DESC LIMIT 1
      )
      SELECT ${simulationEnabled}::boolean AS enabled,
        coalesce((SELECT broker_connected AND last_heartbeat_at>now()-INTERVAL '15 seconds' FROM last),false)
          AND ${simulationEnabled}::boolean AS connected,
        (SELECT last_heartbeat_at FROM last) AS last_heartbeat_at,
        (SELECT count(*)::int FROM eligible WHERE factory_id=${factoryId}) AS managed_devices,
        (SELECT count(*)::int FROM simulator_scenarios WHERE factory_id=${factoryId} AND state IN ('QUEUED','RUNNING')) AS active_scenarios,
        ${simulationLimit}::int AS device_limit
    `.execute(db);
    return response(camel(rows[0]!));
  }

  @Get('simulator/scenarios')
  async scenarios(@Req() req: Request, @Param('factoryId') raw: string, @Query() query: unknown) {
    const factoryId = id(raw);
    await factoryScope(await authenticate(req), factoryId, ['MANAGER']);
    const q = parse(scenarioQuery, query);
    const condition = sql`factory_id=${factoryId}
      AND (${q.state ?? null}::scenario_state IS NULL OR state=${q.state ?? null}::scenario_state)
      AND (${q.deviceId ?? null}::uuid IS NULL OR device_id=${q.deviceId ?? null}::uuid)`;
    if (q.deviceId) {
      const device = await sql`SELECT 1 FROM devices WHERE factory_id=${factoryId} AND id=${q.deviceId}`.execute(db);
      if (!device.rows.length) throw missing();
    }
    const [items, count] = await Promise.all([
      sql<Record<string, unknown>>`SELECT * FROM simulator_scenarios WHERE ${condition} ORDER BY requested_at DESC,id
        LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`.execute(db),
      sql<{ total: number }>`SELECT count(*)::int AS total FROM simulator_scenarios WHERE ${condition}`.execute(db),
    ]);
    return pageResponse(items.rows.map(camel), count.rows[0]!.total, q.page, q.pageSize);
  }

  @Get('devices/:deviceId/simulator/scenarios/:scenarioId')
  async scenario(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string, @Param('scenarioId') raw: string) {
    const factoryId = id(rawFactory);
    await factoryScope(await authenticate(req), factoryId, ['MANAGER']);
    const { rows } = await sql<Record<string, unknown>>`SELECT * FROM simulator_scenarios WHERE factory_id=${factoryId}
      AND device_id=${id(rawDevice)} AND id=${id(raw)}`.execute(db);
    if (!rows[0]) throw missing();
    return response(camel(rows[0]));
  }

  @Post('devices/:deviceId/simulator/scenarios')
  async start(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string, @Body() body: unknown) {
    const [factoryId, deviceId] = [id(rawFactory), id(rawDevice)];
    const actor = await authenticate(req);
    await factoryScope(actor, factoryId, ['MANAGER']);
    if (!simulationEnabled) throw new ApiError(403, 'SIMULATION_DISABLED', 'Simulation is disabled.');
    const data = parse(startInput, body);
    return idempotent(req, actor, factoryId, 'scenario.start:' + deviceId, data, async tx => {
      await lockDevice(tx,factoryId,deviceId);
      const selected = await sql<{ offline_timeout_sec: number }>`WITH eligible AS (${eligible})
        SELECT offline_timeout_sec FROM eligible WHERE id=${deviceId}`.execute(tx);
      if (!selected.rows[0]) throw conflict('NOT_SIMULATED', 'The device is outside the simulator selection.');
      const heartbeat = await sql`SELECT 1 FROM simulator_instances WHERE broker_connected
        AND last_heartbeat_at>now()-INTERVAL '15 seconds' LIMIT 1`.execute(tx);
      if (!heartbeat.rows.length) throw new ApiError(503,'SIMULATOR_UNAVAILABLE','Simulator heartbeat or broker is unavailable.');
      const active = await sql`SELECT 1 FROM simulator_scenarios WHERE device_id=${deviceId} AND state IN ('QUEUED','RUNNING')`.execute(tx);
      if (active.rows.length) throw conflict('SCENARIO_ACTIVE', 'A simulation is already active.');
      const metric = targetMetric.get(data.type);
      if (!metric && data.params.target !== undefined) throw invalid('This scenario does not accept a target.');
      if (metric) {
        const { rows } = await sql<{ min_valid: number; max_valid: number }>`
          SELECT min_valid::float8,max_valid::float8 FROM sensors WHERE device_id=${deviceId} AND metric_key=${metric} AND enabled
        `.execute(tx);
        const sensor = rows[0];
        if (!sensor || (data.params.target !== undefined && (data.params.target < sensor.min_valid || data.params.target > sensor.max_valid))) {
          throw invalid('Scenario target is outside the enabled sensor range.');
        }
      }
      if (data.type === 'OFFLINE' && data.durationSec <= selected.rows[0].offline_timeout_sec + 2) {
        throw invalid('Offline duration must exceed the timeout plus the scan interval.');
      }
      const { rows } = await sql<Record<string, unknown>>`INSERT INTO simulator_scenarios(factory_id,device_id,type,duration_sec,params_json,requested_by)
        VALUES (${factoryId},${deviceId},${data.type}::scenario_type,${data.durationSec},${data.params},${actor.id}) RETURNING *`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'scenario.updated','scenario',String(rows[0]!.id),{ deviceId, state: 'QUEUED' });
      return response(camel(rows[0]!));
    });
  }

  @Post('devices/:deviceId/simulator/scenarios/:scenarioId/stop')
  @HttpCode(200)
  async stop(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string,
    @Param('scenarioId') raw: string, @Body() body: unknown) {
    const [factoryId, deviceId, scenarioId] = [id(rawFactory), id(rawDevice), id(raw)];
    const actor = await authenticate(req);
    await factoryScope(actor,factoryId,['MANAGER']);
    if (!simulationEnabled) throw new ApiError(403,'SIMULATION_DISABLED','Simulation is disabled.');
    const { expectedVersion } = parse(expected,body);
    return db.transaction().execute(async tx => {
      await lockDevice(tx,factoryId,deviceId);
      const current = await sql<{ version: number; state: string }>`SELECT version,state FROM simulator_scenarios
        WHERE factory_id=${factoryId} AND device_id=${deviceId} AND id=${scenarioId} FOR UPDATE`.execute(tx);
      if (!current.rows[0]) throw missing();
      checkVersion(current.rows[0].version,expectedVersion);
      if (!['QUEUED','RUNNING'].includes(current.rows[0].state)) throw conflict('INVALID_TRANSITION','Simulation already ended.');
      const { rows } = await sql<Record<string, unknown>>`UPDATE simulator_scenarios SET state='CANCELLED',stopped_at=now(),ends_at=now(),lease_until=NULL,
        updated_at=now(),version=version+1 WHERE id=${scenarioId} RETURNING *`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'scenario.updated','scenario',scenarioId,{ deviceId, state: 'CANCELLED' });
      return response(camel(rows[0]!));
    });
  }
}
