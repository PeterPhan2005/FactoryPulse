import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { utcDateTime } from '../../../packages/contracts/src/telemetry.js';
import { authenticate } from './auth.js';
import { camel, db, factoryScope, id, invalid, missing, paging, parse, response } from './context.js';
import { scopedDevice, scopedLine } from './reads.js';

const selection={from:utcDateTime,to:utcDateTime,lineId:z.uuid().optional(),deviceId:z.uuid().optional()};
const reportQuery=z.strictObject(selection);
const availabilityQuery=z.strictObject({...selection,...paging});

async function prepare<T extends z.infer<typeof reportQuery>>(req:Request,raw:string,query:T){
  const factoryId=id(raw);
  await factoryScope(await authenticate(req),factoryId);
  const from=new Date(query.from),to=new Date(query.to),asOf=new Date();
  if(to<=from||to.getTime()-from.getTime()>30*86400000||to.getTime()>asOf.getTime()+30000)throw invalid('Invalid reporting window.');
  if(query.lineId)await scopedLine(factoryId,query.lineId);
  if(query.deviceId){
    const device=await scopedDevice(factoryId,query.deviceId);
    if(query.lineId&&device.line_id!==query.lineId)throw missing();
  }
  const devices=sql`SELECT d.id,d.name,d.commissioned_at,d.archived_at FROM devices d
    WHERE d.factory_id=${factoryId} AND (${query.lineId ?? null}::uuid IS NULL OR d.line_id=${query.lineId ?? null})
      AND (${query.deviceId ?? null}::uuid IS NULL OR d.id=${query.deviceId ?? null})`;
  return {factoryId,from,to,asOf,devices};
}
type Duration={runningMs:number;stoppedMs:number;maintenanceMs:number;offlineMs:number;unknownMs:number};
type Report=Awaited<ReturnType<typeof prepare>>;
const zero=():Duration=>({runningMs:0,stoppedMs:0,maintenanceMs:0,offlineMs:0,unknownMs:0});
function availability(d:Duration){
  const monitoredMs=d.runningMs+d.stoppedMs+d.maintenanceMs+d.offlineMs+d.unknownMs;
  const known=monitoredMs-d.unknownMs;
  return {...d,monitoredMs,downtimeMs:d.stoppedMs+d.maintenanceMs+d.offlineMs,
    availabilityPct:known>0?100*d.runningMs/known:null,dataCoveragePct:monitoredMs>0?100*known/monitoredMs:null};
}
async function intervals(r:Report){
  const {rows}=await sql<Duration & { deviceId:string;name:string }>`
    WITH devices AS (${r.devices}),
    bounds AS (
      SELECT id,name,greatest(commissioned_at,${r.from}::timestamptz) AS start_at,
        least(coalesce(archived_at,${r.asOf}::timestamptz),${r.to}::timestamptz,${r.asOf}::timestamptz) AS end_at
      FROM devices WHERE commissioned_at<least(${r.to}::timestamptz,${r.asOf}::timestamptz)
        AND (archived_at IS NULL OR archived_at>${r.from}::timestamptz)
    ), endpoints AS (
      SELECT id,start_at AS moment,end_at FROM bounds WHERE start_at<end_at
      UNION
      SELECT b.id,h.effective_at,b.end_at FROM bounds b JOIN device_state_history h ON h.device_id=b.id
      WHERE h.factory_id=${r.factoryId} AND h.effective_at>b.start_at AND h.effective_at<b.end_at
    ), spans AS (
      SELECT id,moment,lead(moment,1,end_at) OVER(PARTITION BY id ORDER BY moment) AS until FROM endpoints
    ), states AS (
      SELECT p.id,round(extract(epoch FROM (p.until-p.moment))*1000)::bigint AS ms,
        CASE WHEN connection.to_state='OFFLINE' THEN 'offline'
          WHEN connection.to_state='ONLINE' AND operation.to_state IN ('RUNNING','STOPPED','MAINTENANCE') THEN lower(operation.to_state)
          ELSE 'unknown' END AS state
      FROM spans p
      LEFT JOIN LATERAL (
        SELECT to_state FROM device_state_history WHERE factory_id=${r.factoryId} AND device_id=p.id
          AND state_kind='CONNECTIVITY' AND effective_at<=p.moment
        ORDER BY effective_at DESC,created_at DESC,id DESC LIMIT 1
      ) connection ON true
      LEFT JOIN LATERAL (
        SELECT to_state FROM device_state_history WHERE factory_id=${r.factoryId} AND device_id=p.id
          AND state_kind='OPERATING' AND effective_at<=p.moment
        ORDER BY effective_at DESC,created_at DESC,id DESC LIMIT 1
      ) operation ON true
    )
    SELECT b.id AS "deviceId",b.name,
      coalesce(sum(s.ms) FILTER(WHERE s.state='running'),0)::float8 AS "runningMs",
      coalesce(sum(s.ms) FILTER(WHERE s.state='stopped'),0)::float8 AS "stoppedMs",
      coalesce(sum(s.ms) FILTER(WHERE s.state='maintenance'),0)::float8 AS "maintenanceMs",
      coalesce(sum(s.ms) FILTER(WHERE s.state='offline'),0)::float8 AS "offlineMs",
      coalesce(sum(s.ms) FILTER(WHERE s.state='unknown'),0)::float8 AS "unknownMs"
    FROM bounds b LEFT JOIN states s ON s.id=b.id GROUP BY b.id,b.name ORDER BY b.name,b.id
  `.execute(db);
  const totals=rows.reduce((sum,device)=>({
    runningMs:sum.runningMs+device.runningMs,stoppedMs:sum.stoppedMs+device.stoppedMs,
    maintenanceMs:sum.maintenanceMs+device.maintenanceMs,offlineMs:sum.offlineMs+device.offlineMs,unknownMs:sum.unknownMs+device.unknownMs,
  }),zero());
  return {rows,totals:availability(totals)};
}

@Controller('api/v1/factories/:factoryId/reports')
export class ReportsController {
  @Get('availability')
  async availability(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const q=parse(availabilityQuery,query);
    const r=await prepare(req,raw,q);
    const {rows,totals}=await intervals(r);
    const page=rows.slice((q.page-1)*q.pageSize,q.page*q.pageSize);
    return response({from:r.from,to:r.to,asOf:r.asOf,totals,devices:page.map(item=>availability(item)),
      meta:{deviceCount:rows.length,page:q.page,pageSize:q.pageSize,totalPages:Math.ceil(rows.length/q.pageSize)}});
  }

  @Get('reliability')
  async reliability(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const r=await prepare(req,raw,parse(reportQuery,query));
    const [duration,result]=await Promise.all([intervals(r),sql<{
      total:number;samples:number;unresolved:number;outside:number;hours:number|null;
    }>`
      WITH devices AS (${r.devices}), critical AS (
        SELECT i.opened_at,i.resolved_at FROM incidents i JOIN devices d ON d.id=i.device_id
        WHERE i.source='AUTO' AND i.opened_at>=${r.from} AND i.opened_at<${r.to}
          AND EXISTS (SELECT 1 FROM alerts a WHERE a.incident_id=i.id AND a.severity='CRITICAL')
      )
      SELECT count(*)::int AS total,
        count(*) FILTER(WHERE resolved_at>=${r.from} AND resolved_at<${r.to})::int AS samples,
        count(*) FILTER(WHERE resolved_at IS NULL)::int AS unresolved,
        count(*) FILTER(WHERE resolved_at IS NOT NULL AND (resolved_at<${r.from} OR resolved_at>=${r.to}))::int AS outside,
        avg(extract(epoch FROM resolved_at-opened_at)/3600)
          FILTER(WHERE resolved_at>=${r.from} AND resolved_at<${r.to})::float8 AS hours
      FROM critical
    `.execute(db)]);
    const row=result.rows[0]!;
    return response({from:r.from,to:r.to,asOf:r.asOf,mttrHours:row.hours,mttrSampleCount:row.samples,unresolvedCount:row.unresolved,
      outsideWindowCount:row.outside,mtbfProxyHours:row.total?duration.totals.runningMs/3600000/row.total:null,criticalIncidentCount:row.total,
      runningMs:duration.totals.runningMs,dataCoveragePct:duration.totals.dataCoveragePct});
  }

  @Get('maintenance')
  async maintenance(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const r=await prepare(req,raw,parse(reportQuery,query));
    const {rows}=await sql<Record<string,unknown>>`
      WITH devices AS (${r.devices}), orders AS MATERIALIZED (SELECT w.* FROM work_orders w JOIN devices d ON d.id=w.device_id)
      SELECT count(*) FILTER(WHERE created_at>=${r.from} AND created_at<${r.to})::int AS created,
        count(*) FILTER(WHERE completed_at>=${r.from} AND completed_at<${r.to})::int AS completed,
        count(*) FILTER(WHERE cancelled_at>=${r.from} AND cancelled_at<${r.to})::int AS cancelled,
        count(*) FILTER(WHERE due_at<${r.asOf} AND state NOT IN ('COMPLETED','CANCELLED'))::int AS overdue_now,
        (SELECT count(*)::int FROM maintenance_occurrences o JOIN orders w ON w.id=o.work_order_id
          WHERE o.outcome='GENERATED' AND o.generated_at>=${r.from} AND o.generated_at<${r.to}) AS preventive_generated,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('state', grouped.state,'count',grouped.n) ORDER BY grouped.state),'[]')
          FROM (SELECT state,count(*) AS n FROM orders WHERE created_at>=${r.from} AND created_at<${r.to} GROUP BY state) grouped) AS by_state
      FROM orders
    `.execute(db);
    return response({from:r.from,to:r.to,asOf:r.asOf,...camel(rows[0]!)});
  }
}
