import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { retentionDays } from '../../../packages/config/src/telemetry.js';
import { sql } from '../../../packages/db/src/connection.js';
import { metricKey, utcDateTime } from '../../../packages/contracts/src/telemetry.js';
import { authenticate } from './auth.js';
import { ApiError, boolQuery, camel, db, factoryScope, id, invalid, missing, pageResponse, paging, parse, response } from './context.js';

type Row = Record<string, unknown>;
const connectivity = z.enum(['UNKNOWN', 'ONLINE', 'OFFLINE']);
const equipment = z.enum(['MOTOR','PUMP','COMPRESSOR','CONVEYOR','CNC','FAN','OTHER']);
const operating = z.enum(['UNKNOWN','RUNNING','STOPPED','MAINTENANCE']);
const deviceQuery = z.strictObject({ ...paging, includeArchived: boolQuery.optional(), simulationEnabled: boolQuery.optional(),
  lineId: z.uuid().optional(), areaId: z.uuid().optional(), q: z.string().trim().max(100).optional(),
  equipmentType: equipment.optional(), connectivity: connectivity.optional(), operatingState: operating.optional() });
const deviceFields = sql`
  d.id,d.factory_id,d.line_id,d.device_key,d.name,d.equipment_type,d.manufacturer,d.model,d.serial_number,
  d.expected_interval_sec,d.offline_timeout_sec,d.simulation_enabled,d.commissioned_at,d.archived_at,d.config_revision,
  l.connectivity,l.operating_state,l.last_received_at,l.last_event_at,l.revision,
  (SELECT count(*)::int FROM alerts a WHERE a.device_id=d.id AND a.state IN ('OPEN','ACKNOWLEDGED')) AS active_alert_count
`;
const liveFields = sql`
  l.device_id,l.connectivity,l.operating_state,l.last_received_at,l.last_event_at,l.revision,
  coalesce((SELECT jsonb_agg(value ORDER BY key) FROM jsonb_each(l.latest_values_json)),'[]'::jsonb) AS values,
  now() AS as_of
`;

export async function scopedDevice(factoryId: string, deviceId: string) {
  const { rows } = await sql<Row>`SELECT ${deviceFields} FROM devices d JOIN device_live_state l ON l.device_id=d.id
    WHERE d.factory_id=${factoryId} AND d.id=${deviceId}`.execute(db);
  if (!rows[0]) throw missing();
  return rows[0];
}
export async function scopedLine(factoryId: string, lineId: string) {
  const { rows } = await sql<Row>`SELECT * FROM production_lines WHERE factory_id=${factoryId} AND id=${lineId}`.execute(db);
  if (!rows[0]) throw missing();
  return rows[0];
}
async function live(factoryId: string, ids: string[]) {
  const { rows } = await sql<Row>`SELECT ${liveFields} FROM device_live_state l
    WHERE l.factory_id=${factoryId} AND l.device_id=ANY(${ids}::uuid[]) ORDER BY array_position(${ids}::uuid[],l.device_id)`.execute(db);
  if (rows.length !== ids.length) throw missing();
  return rows.map(camel);
}

const intervals = { '10s': 10, '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 } as const;
const bucket = z.enum(['raw','10s','1m','5m','15m','1h','1d']);
const telemetryQuery = z.strictObject({ metrics: z.string().transform(value => value.split(','))
  .pipe(z.array(metricKey).min(1).max(4)).refine(values => new Set(values).size===values.length),
  from: utcDateTime, to: utcDateTime, bucket: bucket.optional() });
function range(from: string, to: string) {
  const start = new Date(from);
  const end = new Date(to);
  const span = (end.getTime()-start.getTime())/1000;
  if (span <= 0 || span > 30*86400 || end.getTime() > Date.now()+30000) throw invalid('Invalid time range.');
  return { start, end, span };
}
function pointLimit() { return new ApiError(422,'TOO_MANY_POINTS','Select a larger bucket or a shorter time range.'); }
const raw = z.strictObject({ ids: z.string().transform(value => value.split(',')).pipe(z.array(z.uuid()).min(1).max(12))
  .refine(values => new Set(values).size===values.length) });

@Controller('api/v1/factories/:factoryId')
export class ReadsController {
  @Get()
  async factory(@Req() req: Request, @Param('factoryId') rawFactory: string) {
    const factoryId = id(rawFactory);
    const scope = await factoryScope(await authenticate(req),factoryId);
    const { rows } = await sql<Row>`SELECT * FROM factories WHERE id=${factoryId}`.execute(db);
    return response({ ...camel(rows[0]!), effectiveRole: scope.role });
  }

  @Get('areas')
  async areas(@Req() req: Request, @Param('factoryId') rawFactory: string, @Query() query: unknown) {
    const factoryId = id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    const q = parse(z.strictObject({ ...paging, includeArchived: boolQuery.optional() }),query);
    return readPage(sql`SELECT * FROM areas WHERE factory_id=${factoryId} AND (${q.includeArchived ?? false} OR archived_at IS NULL)`,
      sql`code,id`,q);
  }

  @Get('lines')
  async lines(@Req() req: Request, @Param('factoryId') rawFactory: string, @Query() query: unknown) {
    const factoryId = id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    const q = parse(z.strictObject({ ...paging, includeArchived: boolQuery.optional(), areaId:z.uuid().optional() }),query);
    if (q.areaId && !(await sql`SELECT 1 FROM areas WHERE factory_id=${factoryId} AND id=${q.areaId}`.execute(db)).rows.length) throw missing();
    return readPage(sql`SELECT * FROM production_lines WHERE factory_id=${factoryId} AND (${q.includeArchived ?? false} OR archived_at IS NULL)
      AND (${q.areaId ?? null}::uuid IS NULL OR area_id=${q.areaId ?? null})`,sql`code,id`,q);
  }

  @Get('devices')
  async devices(@Req() req: Request, @Param('factoryId') rawFactory: string, @Query() query: unknown) {
    const factoryId = id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    const q = parse(deviceQuery,query);
    if (q.lineId) await scopedLine(factoryId,q.lineId);
    if (q.areaId && !(await sql`SELECT 1 FROM areas WHERE factory_id=${factoryId} AND id=${q.areaId}`.execute(db)).rows.length) throw missing();
    return readPage(sql`
      SELECT ${deviceFields} FROM devices d JOIN device_live_state l ON l.device_id=d.id
      JOIN production_lines line ON line.id=d.line_id
      WHERE d.factory_id=${factoryId} AND (${q.includeArchived ?? false} OR d.archived_at IS NULL)
        AND (${q.lineId ?? null}::uuid IS NULL OR d.line_id=${q.lineId ?? null})
        AND (${q.areaId ?? null}::uuid IS NULL OR line.area_id=${q.areaId ?? null})
        AND (${q.connectivity ?? null}::connectivity IS NULL OR l.connectivity=${q.connectivity ?? null}::connectivity)
        AND (${q.operatingState ?? null}::operating_state IS NULL OR l.operating_state=${q.operatingState ?? null}::operating_state)
        AND (${q.equipmentType ?? null}::equipment_type IS NULL OR d.equipment_type=${q.equipmentType ?? null}::equipment_type)
        AND (${q.simulationEnabled ?? null}::boolean IS NULL OR d.simulation_enabled=${q.simulationEnabled ?? null}::boolean)
        AND (${q.q ?? null}::text IS NULL OR strpos(lower(d.name || ' ' || d.device_key),lower(${q.q ?? ''}))>0)
    `,sql`name,device_key,id`,q);
  }

  @Get('devices/live-batch')
  async batch(@Req() req: Request, @Param('factoryId') rawFactory: string, @Query() query: unknown) {
    const factoryId = id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    return response({ devices: await live(factoryId,parse(raw,query).ids), asOf: new Date().toISOString() });
  }

  @Get('devices/:deviceId')
  async device(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string) {
    const [factoryId, deviceId] = [id(rawFactory),id(rawDevice)];
    await factoryScope(await authenticate(req),factoryId);
    const device = await scopedDevice(factoryId,deviceId);
    const [current, sensors] = await Promise.all([
      live(factoryId,[deviceId]),
      sql<Row>`SELECT * FROM sensors WHERE factory_id=${factoryId} AND device_id=${deviceId} ORDER BY metric_key`.execute(db),
    ]);
    return response({ ...camel(device), sensors: sensors.rows.map(camel), liveState: current[0] });
  }

  @Get('devices/:deviceId/live')
  async live(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string) {
    const factoryId=id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    const [value] = await live(factoryId,[id(rawDevice)]);
    return response(value);
  }

  @Get('devices/:deviceId/sensors')
  async sensors(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string, @Query() query: unknown) {
    const [factoryId,deviceId]=[id(rawFactory),id(rawDevice)];
    await factoryScope(await authenticate(req),factoryId);
    await scopedDevice(factoryId,deviceId);
    const q=parse(z.strictObject({ ...paging, includeDisabled: boolQuery.optional() }),query);
    return readPage(sql`SELECT * FROM sensors WHERE factory_id=${factoryId} AND device_id=${deviceId} AND
      (${q.includeDisabled ?? false} OR enabled)`,sql`metric_key,id`,q);
  }

  @Get('devices/:deviceId/state-history')
  async history(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string, @Query() query: unknown) {
    const [factoryId,deviceId]=[id(rawFactory),id(rawDevice)];
    await factoryScope(await authenticate(req),factoryId);
    await scopedDevice(factoryId,deviceId);
    const q=parse(z.strictObject({ ...paging,kind:z.enum(['CONNECTIVITY','OPERATING']).optional(),
      from:utcDateTime.optional(),to:utcDateTime.optional() }),query);
    const to=q.to ?? new Date().toISOString();
    const from=q.from ?? new Date(Date.parse(to)-30*86400000).toISOString();
    const { start,end }=range(from,to);
    return readPage(sql`SELECT id,state_kind AS kind,from_state,to_state,effective_at,cause
      FROM device_state_history WHERE factory_id=${factoryId} AND device_id=${deviceId}
      AND effective_at>=${start} AND effective_at<${end}
      AND (${q.kind ?? null}::state_kind IS NULL OR state_kind=${q.kind ?? null}::state_kind)`,sql`effective_at DESC,id`,q);
  }

  @Get('devices/:deviceId/telemetry')
  async telemetry(@Req() req: Request, @Param('factoryId') rawFactory: string, @Param('deviceId') rawDevice: string, @Query() query: unknown) {
    const [factoryId,deviceId]=[id(rawFactory),id(rawDevice)];
    await factoryScope(await authenticate(req),factoryId);
    await scopedDevice(factoryId,deviceId);
    const q=parse(telemetryQuery,query);
    const { start,end,span }=range(q.from,q.to);
    const selected=q.bucket ?? (span<=900?'10s':span<=21600?'1m':span<=86400?'5m':span<=604800?'1h':'1d');
    const seconds=selected==='raw'?0:intervals[selected];
    const sensorResult=await sql<{ id:string;metric_key:string;unit:string }>`SELECT id,metric_key,unit FROM sensors
      WHERE factory_id=${factoryId} AND device_id=${deviceId} AND metric_key=ANY(${q.metrics}::text[])
      ORDER BY array_position(${q.metrics}::text[],metric_key)`.execute(db);
    if (sensorResult.rows.length!==q.metrics.length) throw invalid('One or more metrics are unknown for this device.');
    const sensorIds=sensorResult.rows.map(sensor=>sensor.id);
    const condition=sql`factory_id=${factoryId} AND device_id=${deviceId} AND sensor_id=ANY(${sensorIds}::uuid[])
      AND observed_at>=${start} AND observed_at<${end}`;
    const points=new Map<string,Row[]>();
    if (selected==='raw') {
      if (span>3600) throw pointLimit();
      const result=await sql<Row & { sensor_id:string }>`SELECT sensor_id,observed_at AS timestamp,value::float8,quality,message_id
        FROM telemetry_readings WHERE ${condition} ORDER BY observed_at,message_id,sensor_id LIMIT 5001`.execute(db);
      if (result.rows.length>5000) throw pointLimit();
      for (const { sensor_id, ...point } of result.rows) {
        const rows=points.get(sensor_id) ?? [];
        rows.push(camel(point)); points.set(sensor_id,rows);
      }
    } else {
      const first=Math.floor(start.getTime()/(1000*seconds))*1000*seconds;
      const size=Math.ceil((end.getTime()-first)/(1000*seconds));
      if (size>2000 || size*sensorIds.length>8000) throw pointLimit();
      const result=await sql<Row & { sensor_id:string }>`
        WITH buckets AS (
          SELECT sensor_id,time_bucket(make_interval(secs=>${seconds}),observed_at) AS timestamp,
            avg(value)::float8,min(value)::float8,max(value)::float8,count(*)::int,
            (count(*) FILTER(WHERE quality='LATE'))::int AS late_count
          FROM telemetry_readings WHERE ${condition} GROUP BY sensor_id,timestamp
        )
        SELECT s.sensor_id,t.timestamp,b.avg,b.min,b.max,coalesce(b.count,0) AS count,coalesce(b.late_count,0) AS late_count
        FROM unnest(${sensorIds}::uuid[]) AS s(sensor_id)
        CROSS JOIN generate_series(${new Date(first)}::timestamptz,${new Date(end.getTime()-1)}::timestamptz,
          make_interval(secs=>${seconds})) AS t(timestamp)
        LEFT JOIN buckets b ON b.sensor_id=s.sensor_id AND b.timestamp=t.timestamp ORDER BY t.timestamp
      `.execute(db);
      for (const { sensor_id, ...point } of result.rows) {
        const rows=points.get(sensor_id) ?? [];
        rows.push(camel(point)); points.set(sensor_id,rows);
      }
    }
    const asOf = new Date();
    const retainedDays=retentionDays();
    return response({ from:start,to:end,bucket:selected,asOf,retentionDays:retainedDays,partialCoverage:start.getTime()<asOf.getTime()-retainedDays*86400000,
      series:sensorResult.rows.map(sensor=>({ metricKey:sensor.metric_key,unit:sensor.unit,points:points.get(sensor.id) ?? [] })) });
  }

  @Get('dashboard/overview')
  async overview(@Req() req: Request, @Param('factoryId') rawFactory: string, @Query() query: unknown) {
    const factoryId=id(rawFactory);
    await factoryScope(await authenticate(req),factoryId);
    const { lineId }=parse(z.strictObject({ lineId:z.uuid().optional() }),query);
    if (lineId) await scopedLine(factoryId,lineId);
    const { rows }=await sql<Row>`
      WITH selected AS (
        SELECT d.id,d.line_id,l.connectivity,l.operating_state FROM devices d JOIN device_live_state l ON d.id=l.device_id
        WHERE d.factory_id=${factoryId} AND d.archived_at IS NULL AND (${lineId ?? null}::uuid IS NULL OR d.line_id=${lineId ?? null})
      ), active AS (SELECT a.* FROM alerts a JOIN selected d ON a.device_id=d.id WHERE a.state IN ('OPEN','ACKNOWLEDGED'))
      SELECT now() AS as_of,
        (SELECT count(*)::int FROM selected) AS total_devices,
        (SELECT count(*)::int FROM selected WHERE connectivity='ONLINE') AS online_devices,
        (SELECT count(*)::int FROM selected WHERE connectivity='OFFLINE') AS offline_devices,
        (SELECT count(*)::int FROM selected WHERE connectivity='UNKNOWN') AS unknown_devices,
        (SELECT count(*)::int FROM selected WHERE connectivity='ONLINE' AND operating_state='RUNNING') AS running_devices,
        (SELECT count(*)::int FROM active) AS active_alerts,
        (SELECT count(*)::int FROM active WHERE severity='CRITICAL') AS critical_alerts,
        (SELECT count(*)::int FROM incidents i JOIN selected d ON i.device_id=d.id WHERE i.state<>'RESOLVED') AS open_incidents,
        (SELECT count(*)::int FROM work_orders o JOIN selected d ON o.device_id=d.id
          WHERE o.state NOT IN ('COMPLETED','CANCELLED') AND o.due_at<now()) AS overdue_work_orders,
        (SELECT count(*)::int FROM maintenance_plans p JOIN selected d ON p.device_id=d.id JOIN factories f ON f.id=p.factory_id
          WHERE p.enabled AND p.archived_at IS NULL AND p.next_due_date<=(now() AT TIME ZONE f.timezone)::date+7) AS planned_maintenance_due7d,
        (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.triggered_at DESC,x.id),'[]') FROM
          (SELECT * FROM active ORDER BY triggered_at DESC,id LIMIT 10)x) AS recent_alerts,
        (SELECT coalesce(jsonb_object_agg(severity,n),'{}') FROM (SELECT severity,count(*) AS n FROM active GROUP BY severity)x) AS alerts_by_severity,
        (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'lineId',p.id,'name',p.name,'total',counts.total,'online',counts.online,'offline',counts.offline,'unknown',counts.unknown,
          'activeAlerts',(SELECT count(*) FROM active a JOIN selected d ON a.device_id=d.id WHERE d.line_id=p.id)) ORDER BY p.code),'[]')
          FROM production_lines p CROSS JOIN LATERAL (
            SELECT count(*) AS total,count(*) FILTER(WHERE connectivity='ONLINE') AS online,
              count(*) FILTER(WHERE connectivity='OFFLINE') AS offline,count(*) FILTER(WHERE connectivity='UNKNOWN') AS unknown
            FROM selected d WHERE d.line_id=p.id
          ) counts WHERE p.factory_id=${factoryId} AND p.archived_at IS NULL AND (${lineId ?? null}::uuid IS NULL OR p.id=${lineId ?? null})) AS by_line
    `.execute(db);
    const result=camel(rows[0]!);
    return response({ ...result, recentAlerts:(result.recentAlerts as Row[]).map(camel) });
  }
}

export async function readPage(source: ReturnType<typeof sql>, order: ReturnType<typeof sql>, q: { page: number; pageSize: number }) {
  const [items,count]=await Promise.all([
    sql<Row>`SELECT * FROM (${source}) source ORDER BY ${order} LIMIT ${q.pageSize} OFFSET ${(q.page-1)*q.pageSize}`.execute(db),
    sql<{ total:number }>`SELECT count(*)::int AS total FROM (${source}) source`.execute(db),
  ]);
  return pageResponse(items.rows.map(camel),count.rows[0]!.total,q.page,q.pageSize);
}
