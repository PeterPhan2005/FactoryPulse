import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { incidentInput, orderInput, priorities, severity } from '../../../packages/contracts/src/rest.js';
import { sql } from '../../../packages/db/src/connection.js';
import { authenticate } from './auth.js';
import { checkVersion, expected, expectedVersion, idempotent, lockDevice, recordChange } from './commands.js';
import { boolQuery, camel, conflict, db, factoryScope, forbidden, id, invalid, missing, paging, parse, response } from './context.js';
import type { Actor, Role, Tx } from './context.js';
import { readPage, scopedDevice, scopedLine } from './reads.js';

type Row = Record<string, unknown>;
type Locked = Row & { id: string; device_id: string; version: number; state: string };
const orders = ['OPEN','ASSIGNED','IN_PROGRESS','PAUSED','COMPLETED','CANCELLED'] as const;
const ops: Role[] = ['MANAGER','OPERATOR'];
const managers: Role[] = ['MANAGER'];
const terminal = (state: string) => state === 'COMPLETED' || state === 'CANCELLED';
const note = (min: number, max = 5000) => z.string().trim().min(min).max(max);
const descriptions = z.string().trim().max(10_000);
const alertState = z.enum(['OPEN','ACKNOWLEDGED','CLEARED','ALL']);
const incidentState = z.enum(['OPEN','ACKNOWLEDGED','RESOLVED','ALL']);
const dateTime = z.iso.datetime({ offset: true }).transform(value => new Date(value));
const dated = { from: dateTime.optional(), to: dateTime.optional() };
const selection = { ...paging, deviceId: z.uuid().optional(), lineId: z.uuid().optional() };
const incidentSelect = sql`
  SELECT i.*,(SELECT count(*)::int FROM alerts a WHERE a.incident_id=i.id AND a.state IN ('OPEN','ACKNOWLEDGED')) AS active_alert_count,
  (SELECT count(*)::int FROM work_orders w WHERE w.incident_id=i.id AND w.state NOT IN ('COMPLETED','CANCELLED')) AS nonterminal_order_count
  FROM incidents i
`;
const workSelect = sql`SELECT w.*, CASE WHEN w.maintenance_plan_id IS NOT NULL THEN 'PREVENTIVE'
  WHEN w.incident_id IS NOT NULL THEN 'CORRECTIVE' ELSE 'STANDALONE' END AS source FROM work_orders w`;

async function scope(req: Request, raw: string, roles?: Role[]) {
  const factoryId = id(raw);
  const actor = await authenticate(req);
  return { factoryId, actor, ...await factoryScope(actor, factoryId, roles) };
}
function dates(from?: Date, to?: Date) {
  if (from && to && (from >= to || to.getTime() - from.getTime() > 90 * 86400000)) throw invalid('Invalid date range.');
}
async function filters(factoryId: string, q: { deviceId?: string; lineId?: string; from?: Date; to?: Date }) {
  dates(q.from,q.to);
  if (q.lineId) await scopedLine(factoryId,q.lineId);
  if (q.deviceId) {
    const device=await scopedDevice(factoryId,q.deviceId);
    if (q.lineId && device.line_id!==q.lineId) throw missing();
  }
}
async function one(query: ReturnType<typeof sql<Row>>, tx: typeof db | Tx = db) {
  const result = await query.execute(tx);
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}
async function lockEntity(tx: Tx, table: 'incidents' | 'alerts' | 'work_orders' | 'maintenance_plans', factoryId: string, rowId: string) {
  const resource = sql.table(table);
  const target = await one(sql<Row>`SELECT device_id FROM ${resource} WHERE factory_id=${factoryId} AND id=${rowId}`,tx);
  await lockDevice(tx,factoryId,String(target.device_id));
  return await one(sql<Row>`SELECT * FROM ${resource} WHERE factory_id=${factoryId} AND id=${rowId} FOR UPDATE`,tx) as Locked;
}
async function nextNumber(tx: Tx, factoryId: string, type: 'INC' | 'WO') {
  const field = sql.ref(type === 'INC' ? 'next_incident_number' : 'next_work_order_number');
  const next = await sql<{ n:string }>`UPDATE factory_counters SET ${field}=${field}+1,updated_at=now()
    WHERE factory_id=${factoryId} RETURNING (${field}-1)::text AS n`.execute(tx);
  if (!next.rows[0]) throw new Error('Factory counter missing');
  return type + '-' + next.rows[0].n.padStart(6,'0');
}
async function validateAssignee(tx: Tx, factoryId: string, assignee: string | null) {
  if (!assignee) return null;
  const { rows } = await sql<{ role:Role; active:boolean }>`
    SELECT m.role,m.revoked_at IS NULL AND u.disabled_at IS NULL AS active
    FROM factory_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.factory_id=${factoryId} AND m.user_id=${assignee} FOR SHARE OF u,m
  `.execute(tx);
  if (!rows[0]) throw missing();
  if (!rows[0].active || rows[0].role!=='TECHNICIAN') throw invalid('Assignee must be an active factory technician.');
  return assignee;
}
function allowedActions(order: Row, actor: Actor, role: Role, membership: Role | null) {
  const isManager=role==='MANAGER';
  const assigned=membership==='TECHNICIAN' && order.assignee_user_id===actor.id;
  const state=String(order.state);
  return [
    ...(isManager && ['OPEN','ASSIGNED','PAUSED'].includes(state) ? ['assign','cancel','edit'] : []),
    ...(assigned && state==='ASSIGNED' ? ['start'] : []),
    ...((isManager || assigned) && state==='IN_PROGRESS' ? ['pause'] : []),
    ...(assigned && state==='PAUSED' ? ['resume'] : []),
    ...(assigned && state==='IN_PROGRESS' ? ['complete'] : []),
    ...((isManager || assigned) && !terminal(state) ? ['notes'] : []),
  ];
}

@Controller('api/v1/factories/:factoryId')
export class WorkflowController {
  @Get('alerts')
  async alerts(@Req() req: Request,@Param('factoryId') raw: string,@Query() query: unknown) {
    const { factoryId }=await scope(req,raw);
    const filter=parse(z.strictObject({ ...selection,...dated,severity:severity.optional(),state:alertState.optional(),incidentId:z.uuid().optional() }),query);
    await filters(factoryId,filter);
    if (filter.incidentId) await one(sql`SELECT id FROM incidents WHERE factory_id=${factoryId} AND id=${filter.incidentId}`);
    return readPage(sql`SELECT a.* FROM alerts a JOIN devices d ON d.id=a.device_id WHERE a.factory_id=${factoryId}
      AND (${filter.deviceId ?? null}::uuid IS NULL OR a.device_id=${filter.deviceId ?? null})
      AND (${filter.lineId ?? null}::uuid IS NULL OR d.line_id=${filter.lineId ?? null})
      AND (${filter.incidentId ?? null}::uuid IS NULL OR a.incident_id=${filter.incidentId ?? null})
      AND (${filter.severity ?? null}::text IS NULL OR a.severity::text=${filter.severity ?? null})
      AND (${filter.from ?? null}::timestamptz IS NULL OR a.triggered_at>=${filter.from ?? null})
      AND (${filter.to ?? null}::timestamptz IS NULL OR a.triggered_at<${filter.to ?? null})
      AND CASE WHEN ${filter.state ?? null}::text IS NULL THEN a.state IN ('OPEN','ACKNOWLEDGED')
        ELSE ${filter.state ?? null}='ALL' OR a.state::text=${filter.state ?? null} END`,sql`triggered_at DESC,id`,filter);
  }

  @Get('alerts/:alertId')
  async alert(@Req() req: Request,@Param('factoryId') raw:string,@Param('alertId') alert:string) {
    const { factoryId }=await scope(req,raw);
    return response(camel(await one(sql`SELECT * FROM alerts WHERE factory_id=${factoryId} AND id=${id(alert)}`)));
  }

  @Post('alerts/:alertId/acknowledge')
  @HttpCode(200)
  async ackAlert(@Req() req:Request,@Param('factoryId') raw:string,@Param('alertId') alert:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,ops);
    const alertId=id(alert);
    const { expectedRevision }=parse(z.strictObject({expectedRevision:expectedVersion.optional()}),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'alerts',factoryId,alertId);
      if (current.state==='ACKNOWLEDGED') return response(camel(current));
      if (current.state==='CLEARED') throw conflict('INVALID_TRANSITION','The alert has cleared.');
      if (expectedRevision!==undefined) checkVersion(Number(current.revision),expectedRevision);
      const row=await one(sql`UPDATE alerts SET state='ACKNOWLEDGED',acknowledged_at=now(),acknowledged_by=${actor.id},
        updated_at=now(),revision=revision+1 WHERE id=${alertId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'alert.acknowledged','alert',alertId,{ deviceId:current.device_id });
      return response(camel(row));
    });
  }

  @Get('incidents')
  async incidents(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown) {
    const { factoryId }=await scope(req,raw);
    const q=parse(z.strictObject({ ...selection,...dated,severity:severity.optional(),state:incidentState.optional(),
      source:z.enum(['AUTO','MANUAL']).optional(),q:z.string().trim().max(100).optional() }),query);
    await filters(factoryId,q);
    return readPage(sql`${incidentSelect} JOIN devices d ON d.id=i.device_id WHERE i.factory_id=${factoryId}
      AND (${q.deviceId ?? null}::uuid IS NULL OR i.device_id=${q.deviceId ?? null})
      AND (${q.lineId ?? null}::uuid IS NULL OR d.line_id=${q.lineId ?? null})
      AND (${q.severity ?? null}::text IS NULL OR i.severity::text=${q.severity ?? null})
      AND (${q.source ?? null}::text IS NULL OR i.source::text=${q.source ?? null})
      AND (${q.from ?? null}::timestamptz IS NULL OR i.opened_at>=${q.from ?? null})
      AND (${q.to ?? null}::timestamptz IS NULL OR i.opened_at<${q.to ?? null})
      AND strpos(lower(i.title || ' ' || i.number),lower(${q.q ?? ''}))>0
      AND CASE WHEN ${q.state ?? null}::text IS NULL THEN i.state<>'RESOLVED'
        ELSE ${q.state ?? null}='ALL' OR i.state::text=${q.state ?? null} END`,sql`opened_at DESC,id`,q);
  }

  @Get('incidents/:incidentId')
  async incident(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string) {
    const { factoryId }=await scope(req,raw);
    return response(camel(await one(sql`${incidentSelect} WHERE i.factory_id=${factoryId} AND i.id=${id(incident)}`)));
  }

  @Post('incidents')
  async createIncident(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,managers);
    const input=parse(incidentInput,body);
    return idempotent(req,actor,factoryId,'incident.create',input,async tx=>{
      await lockDevice(tx,factoryId,input.deviceId);
      const number=await nextNumber(tx,factoryId,'INC');
      const row=await one(sql`INSERT INTO incidents(factory_id,device_id,number,title,description,severity,source)
        VALUES (${factoryId},${input.deviceId},${number},${input.title},${input.description},${input.severity}::severity,'MANUAL')
        RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'incident.created','incident',String(row.id),{deviceId:input.deviceId});
      return response(camel(row));
    });
  }

  @Patch('incidents/:incidentId')
  async editIncident(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,managers);
    const incidentId=id(incident);
    const input=parse(z.strictObject({ expectedVersion,title:note(3,160).optional(),description:descriptions.optional(),severity:severity.optional() }),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'incidents',factoryId,incidentId);
      checkVersion(current.version,input.expectedVersion);
      if (current.source!=='MANUAL' || current.state==='RESOLVED') throw conflict('INCIDENT_IMMUTABLE','Only active manual incidents can be edited.');
      const row=await one(sql`UPDATE incidents SET title=coalesce(${input.title ?? null},title),description=coalesce(${input.description ?? null},description),
        severity=coalesce(${input.severity ?? null}::severity,severity),version=version+1,updated_at=now() WHERE id=${incidentId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'incident.updated','incident',incidentId,{deviceId:current.device_id});
      return response(camel(row));
    });
  }

  @Post('incidents/:incidentId/acknowledge')
  @HttpCode(200)
  async ackIncident(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,ops);
    const incidentId=id(incident);
    const input=parse(expected,body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'incidents',factoryId,incidentId);
      checkVersion(current.version,input.expectedVersion);
      if (current.state!=='OPEN') throw conflict('INVALID_TRANSITION','Only open incidents can be acknowledged.');
      const row=await one(sql`UPDATE incidents SET state='ACKNOWLEDGED',acknowledged_by=${actor.id},acknowledged_at=now(),
        version=version+1,updated_at=now() WHERE id=${incidentId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'incident.updated','incident',incidentId,{deviceId:current.device_id,state:'ACKNOWLEDGED'});
      return response(camel(row));
    });
  }

  @Post('incidents/:incidentId/resolve')
  @HttpCode(200)
  async resolve(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,managers);
    const incidentId=id(incident);
    const input=parse(expected.extend({resolutionNote:note(10)}),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'incidents',factoryId,incidentId);
      checkVersion(current.version,input.expectedVersion);
      if (current.state!=='ACKNOWLEDGED') throw conflict('INVALID_TRANSITION','Acknowledge the incident before resolving it.');
      const counts=await one(sql`${incidentSelect} WHERE i.id=${incidentId}`,tx);
      if (Number(counts.active_alert_count)>0 || Number(counts.nonterminal_order_count)>0) {
        throw conflict('RESOLUTION_BLOCKED','Recover active alerts and finish open orders first.',{
          activeAlertCount:counts.active_alert_count,nonterminalOrderCount:counts.nonterminal_order_count,
        });
      }
      const row=await one(sql`UPDATE incidents SET state='RESOLVED',resolved_at=now(),resolved_by=${actor.id},resolution_note=${input.resolutionNote},
        version=version+1,updated_at=now() WHERE id=${incidentId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'incident.resolved','incident',incidentId,{deviceId:current.device_id});
      return response(camel(row));
    });
  }

  @Get(['incidents/:incidentId/alerts','incidents/:incidentId/work-orders','incidents/:incidentId/notes'])
  async incidentSection(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string,
    @Query() query:unknown) {
    const { factoryId }=await scope(req,raw);
    const incidentId=id(incident);
    const section=req.path.split('/').filter(Boolean).at(-1);
    await one(sql`SELECT id FROM incidents WHERE factory_id=${factoryId} AND id=${incidentId}`);
    if (section==='notes') {
      const q=parse(z.strictObject(paging),query);
      return readPage(sql`SELECT n.*,u.display_name AS author_name FROM incident_notes n JOIN users u ON u.id=n.author_user_id
        WHERE n.incident_id=${incidentId}`,sql`created_at,id`,q);
    }
    if (section==='alerts') {
      const q=parse(z.strictObject({ ...paging,state:alertState.optional() }),query);
      return readPage(sql`SELECT * FROM alerts WHERE incident_id=${incidentId}
        AND (${q.state ?? 'ALL'}='ALL' OR state::text=${q.state ?? 'ALL'})`,sql`triggered_at DESC,id`,q);
    }
    if (section==='work-orders') {
      const q=parse(z.strictObject({ ...paging,state:z.enum(orders).optional() }),query);
      return readPage(sql`${workSelect} WHERE incident_id=${incidentId}
        AND (${q.state ?? null}::text IS NULL OR state::text=${q.state ?? null})`,sql`created_at DESC,id`,q);
    }
    throw missing();
  }

  @Post('incidents/:incidentId/notes')
  async incidentNote(@Req() req:Request,@Param('factoryId') raw:string,@Param('incidentId') incident:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,[...ops,'TECHNICIAN']);
    const incidentId=id(incident);
    const data=parse(z.strictObject({ body:note(1,3000) }),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'incidents',factoryId,incidentId);
      if (current.state==='RESOLVED') throw conflict('INCIDENT_IMMUTABLE','The incident is resolved.');
      const row=await one(sql`INSERT INTO incident_notes(factory_id,incident_id,author_user_id,body)
        VALUES (${factoryId},${incidentId},${actor.id},${data.body}) RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'incident.updated','incident',incidentId,{deviceId:current.device_id});
      return response(camel(row));
    });
  }

  @Get('work-orders')
  async orders(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown) {
    const { factoryId,actor }=await scope(req,raw);
    const q=parse(z.strictObject({ ...selection,...dated,incidentId:z.uuid().optional(),state:z.enum(orders).optional(),
      priority:z.enum(priorities).optional(),assigneeUserId:z.uuid().optional(),overdue:boolQuery.optional(),mine:boolQuery.optional(),q:z.string().trim().max(100).optional() }),query);
    await filters(factoryId,q);
    if (q.incidentId) await one(sql`SELECT id FROM incidents WHERE factory_id=${factoryId} AND id=${q.incidentId}`);
    if(q.mine&&q.assigneeUserId&&q.assigneeUserId!==actor.id)throw invalid('Choose my assignments or a different assignee.');
    const assignee=q.mine?actor.id:q.assigneeUserId ?? null;
    return readPage(sql`${workSelect} JOIN devices d ON d.id=w.device_id WHERE w.factory_id=${factoryId}
      AND (${q.deviceId ?? null}::uuid IS NULL OR w.device_id=${q.deviceId ?? null})
      AND (${q.lineId ?? null}::uuid IS NULL OR d.line_id=${q.lineId ?? null})
      AND (${q.incidentId ?? null}::uuid IS NULL OR w.incident_id=${q.incidentId ?? null})
      AND (${assignee}::uuid IS NULL OR w.assignee_user_id=${assignee})
      AND (${q.state ?? null}::text IS NULL OR w.state::text=${q.state ?? null})
      AND (${q.priority ?? null}::text IS NULL OR w.priority::text=${q.priority ?? null})
      AND (${q.from ?? null}::timestamptz IS NULL OR w.created_at>=${q.from ?? null})
      AND (${q.to ?? null}::timestamptz IS NULL OR w.created_at<${q.to ?? null})
      AND strpos(lower(w.title || ' ' || w.number),lower(${q.q ?? ''}))>0
      AND (NOT ${q.overdue ?? false} OR (w.due_at<now() AND w.state NOT IN ('COMPLETED','CANCELLED')))`,sql`created_at DESC,id`,q);
  }

  @Get('work-orders/:workOrderId')
  async order(@Req() req:Request,@Param('factoryId') raw:string,@Param('workOrderId') order:string) {
    const { factoryId,actor,role,membership_role }=await scope(req,raw);
    const row=await one(sql`${workSelect} WHERE w.factory_id=${factoryId} AND w.id=${id(order)}`);
    return response({ ...camel(row),allowedActions:allowedActions(row,actor,role,membership_role) });
  }

  @Get('work-orders/:workOrderId/history')
  async events(@Req() req:Request,@Param('factoryId') raw:string,@Param('workOrderId') order:string,@Query() query:unknown) {
    const { factoryId }=await scope(req,raw);
    const orderId=id(order);
    await one(sql`SELECT id FROM work_orders WHERE factory_id=${factoryId} AND id=${orderId}`);
    const q=parse(z.strictObject(paging),query);
    return readPage(sql`SELECT e.*,u.display_name AS actor_name FROM work_order_events e LEFT JOIN users u ON u.id=e.actor_user_id
      WHERE e.work_order_id=${orderId}`,sql`occurred_at,id`,q);
  }

  @Post('work-orders')
  async createOrder(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,managers);
    const data=parse(orderInput,body);
    return idempotent(req,actor,factoryId,'work_order.create',data,async tx=>{
      const incident=data.incidentId ? await one(sql`SELECT device_id FROM incidents WHERE factory_id=${factoryId} AND id=${data.incidentId}`,tx) : undefined;
      const deviceId=data.deviceId ?? (incident ? String(incident.device_id) : undefined);
      if (!deviceId) throw invalid('A device or an incident is required.');
      await lockDevice(tx,factoryId,deviceId);
      if (data.incidentId) {
        const row=await one(sql`SELECT id,state FROM incidents WHERE factory_id=${factoryId} AND device_id=${deviceId}
          AND id=${data.incidentId} FOR UPDATE`,tx);
        if (row.state==='RESOLVED') throw conflict('INCIDENT_IMMUTABLE','The incident is resolved.');
        const existing=await sql`SELECT 1 FROM work_orders WHERE incident_id=${data.incidentId} AND state NOT IN ('COMPLETED','CANCELLED')`.execute(tx);
        if (existing.rows.length) throw conflict('ORDER_EXISTS','A corrective order is already active.');
      }
      const assignee=await validateAssignee(tx,factoryId,data.assigneeUserId ?? null);
      const state=assignee?'ASSIGNED':'OPEN';
      const number=await nextNumber(tx,factoryId,'WO');
      const row=await one(sql`
        INSERT INTO work_orders(factory_id,device_id,incident_id,number,title,description,priority,state,assignee_user_id,assigned_at,due_at)
        VALUES (${factoryId},${deviceId},${data.incidentId ?? null},${number},${data.title},${data.description},${data.priority}::work_priority,
          ${state}::work_order_state,${assignee},CASE WHEN ${assignee}::uuid IS NULL THEN NULL ELSE now() END,${data.dueAt ?? null}) RETURNING *
      `,tx);
      const orderId=String(row.id);
      await orderEvent(tx,factoryId,orderId,actor.id,null,state,'CREATE',null);
      const payload={ deviceId,assigneeUserId:assignee };
      await recordChange(tx,req,actor,factoryId,'work_order.created','work_order',orderId,payload);
      if (assignee) await recordChange(tx,req,actor,factoryId,'work_order.assigned','work_order',orderId,payload);
      return response(camel(row));
    });
  }

  @Patch('work-orders/:workOrderId')
  async editOrder(@Req() req:Request,@Param('factoryId') raw:string,@Param('workOrderId') order:string,@Body() body:unknown) {
    const { factoryId,actor }=await scope(req,raw,managers);
    const orderId=id(order);
    const data=parse(expected.extend({title:note(3,160).optional(),description:descriptions.optional(),
      priority:z.enum(priorities).optional(),dueAt:z.iso.datetime({offset:true}).nullable().optional()}),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'work_orders',factoryId,orderId);
      checkVersion(current.version,data.expectedVersion);
      if (!['OPEN','ASSIGNED','PAUSED'].includes(current.state)) throw conflict('INVALID_TRANSITION','The order cannot be edited in this state.');
      const row=await one(sql`UPDATE work_orders SET title=coalesce(${data.title ?? null},title),description=coalesce(${data.description ?? null},description),
        priority=coalesce(${data.priority ?? null}::work_priority,priority),due_at=CASE WHEN ${data.dueAt!==undefined} THEN ${data.dueAt ?? null} ELSE due_at END,
        version=version+1,updated_at=now() WHERE id=${orderId} RETURNING *`,tx);
      await orderEvent(tx,factoryId,orderId,actor.id,current.state,current.state,'EDIT',null);
      await recordChange(tx,req,actor,factoryId,'work_order.updated','work_order',orderId,{deviceId:current.device_id});
      return response(camel(row));
    });
  }

  @Post(['work-orders/:workOrderId/assign','work-orders/:workOrderId/start','work-orders/:workOrderId/pause',
    'work-orders/:workOrderId/resume','work-orders/:workOrderId/complete','work-orders/:workOrderId/cancel'])
  @HttpCode(200)
  async orderCommand(@Req() req:Request,@Param('factoryId') raw:string,@Param('workOrderId') order:string,
    @Body() body:unknown) {
    const { factoryId,actor,role,membership_role }=await scope(req,raw);
    const orderId=id(order);
    const command=parse(z.enum(['assign','start','pause','resume','complete','cancel']),req.path.split('/').filter(Boolean).at(-1));
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'work_orders',factoryId,orderId);
      const actions=allowedActions(current,actor,role,membership_role);
      const assigned=membership_role==='TECHNICIAN' && current.assignee_user_id===actor.id;
      const manager=role==='MANAGER';
      const allowed=['assign','cancel'].includes(command)?manager:command==='pause'?manager||assigned:assigned;
      if (!allowed) throw forbidden();
      if (!actions.includes(command)) throw conflict('INVALID_TRANSITION','The command is unavailable in this state.');
      const transition = { assign:'ASSIGNED',start:'IN_PROGRESS',pause:'PAUSED',resume:'IN_PROGRESS',complete:'COMPLETED',cancel:'CANCELLED' }[command];
      let text:string|null=null;
      let assignee:string|null=String(current.assignee_user_id ?? '') || null;
      if (command==='assign') {
        const data=parse(expected.extend({ assigneeUserId:z.uuid(),note:note(5,3000).optional() }),body);
        checkVersion(current.version,data.expectedVersion);
        if (current.state==='PAUSED' && !data.note) throw invalid('A reassignment note is required.');
        text=data.note ?? null;
        assignee=await validateAssignee(tx,factoryId,data.assigneeUserId);
      } else if (command==='pause' || command==='complete' || command==='cancel') {
        const data = command === 'complete'
          ? parse(expected.extend({ completionNote: note(10) }),body)
          : command === 'cancel'
            ? parse(expected.extend({ reason: note(5,3000) }),body)
            : parse(expected.extend({ note: note(5,3000) }),body);
        checkVersion(current.version,data.expectedVersion);
        text = 'completionNote' in data ? data.completionNote : 'reason' in data ? data.reason : data.note;
      } else {
        checkVersion(current.version,parse(expected,body).expectedVersion);
      }
      const row=await one(sql`UPDATE work_orders SET state=${transition}::work_order_state,version=version+1,updated_at=now(),
        assignee_user_id=${assignee},assigned_at=CASE WHEN ${command}='assign' THEN now() ELSE assigned_at END,
        started_at=CASE WHEN ${command}='start' THEN coalesce(started_at,now()) ELSE started_at END,
        completed_at=CASE WHEN ${command}='complete' THEN now() ELSE completed_at END,
        completion_note=CASE WHEN ${command}='complete' THEN ${text} ELSE completion_note END,
        cancelled_at=CASE WHEN ${command}='cancel' THEN now() ELSE cancelled_at END,
        cancellation_reason=CASE WHEN ${command}='cancel' THEN ${text} ELSE cancellation_reason END
        WHERE id=${orderId} RETURNING *`,tx);
      await orderEvent(tx,factoryId,orderId,actor.id,current.state,transition,command.toUpperCase(),text);
      const type=command==='assign'?'assigned':command==='complete'?'completed':'updated';
      await recordChange(tx,req,actor,factoryId,'work_order.'+type,'work_order',orderId,{deviceId:current.device_id,assigneeUserId:assignee});
      return response(camel(row));
    });
  }
  @Post('work-orders/:workOrderId/notes')
  async workNote(@Req() req:Request,@Param('factoryId') raw:string,@Param('workOrderId') order:string,@Body() body:unknown) {
    const {factoryId,actor,role,membership_role}=await scope(req,raw);
    const orderId=id(order);
    const data=parse(z.strictObject({note:note(1,3000)}),body);
    return db.transaction().execute(async tx=>{
      const current=await lockEntity(tx,'work_orders',factoryId,orderId);
      if(role!=='MANAGER'&&(membership_role!=='TECHNICIAN'||current.assignee_user_id!==actor.id))throw forbidden();
      if(terminal(current.state))throw conflict('INVALID_TRANSITION','The order is already closed.');
      const event=await orderEvent(tx,factoryId,orderId,actor.id,current.state,current.state,'NOTE',data.note);
      await recordChange(tx,req,actor,factoryId,'work_order.updated','work_order',orderId,{deviceId:current.device_id});
      return response(camel(event));
    });
  }

}

function orderEvent(tx:Tx,factoryId:string,orderId:string,actorId:string,from:string|null,to:string,action:string,note:string|null) {
  return one(sql`INSERT INTO work_order_events(factory_id,work_order_id,actor_user_id,from_state,to_state,action,note)
    VALUES (${factoryId},${orderId},${actorId},${from}::work_order_state,${to}::work_order_state,${action},${note}) RETURNING *`,tx);
}
