import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { authenticate } from './auth.js';
import { checkVersion, expectedVersion, lockDevice, recordChange } from './commands.js';
import { boolQuery, camel, conflict, db, factoryScope, id, invalid, missing, paging, parse, response } from './context.js';
import type { Tx } from './context.js';
import { readPage, scopedDevice } from './reads.js';

type Row=Record<string,unknown>;
const fields={name:z.string().trim().min(2).max(100),instructions:z.string().trim().min(3).max(5000),
  intervalDays:z.int().min(1).max(365),nextDueDate:z.iso.date(),leadDays:z.int().min(0).max(30),
  defaultAssigneeUserId:z.uuid().nullable(),enabled:z.boolean()};
const createPlan=z.strictObject({...fields,deviceId:z.uuid(),defaultAssigneeUserId:fields.defaultAssigneeUserId.optional(),enabled:fields.enabled.default(true)});
const editPlan=z.strictObject(fields).partial().extend({expectedVersion});
const selected=sql`p.id,p.factory_id,p.device_id,p.name,p.instructions,p.interval_days,p.next_due_date::text,p.lead_days,
  p.default_assignee_user_id,p.enabled,p.archived_at,p.version,p.created_at,p.updated_at`;

async function scope(req:Request,raw:string,write=false){
  const actor=await authenticate(req),factoryId=id(raw);
  await factoryScope(actor,factoryId,write?['MANAGER']:undefined);
  return {actor,factoryId};
}
async function one(source:ReturnType<typeof sql<Row>>,from:typeof db|Tx=db){
  const {rows}=await source.execute(from);
  if(!rows[0])throw missing();
  return rows[0];
}
async function assignee(tx:Tx,factoryId:string,userId:string|null,required=true){
  if(!userId)return null;
  const result=await sql<{active:boolean}>`SELECT m.role='TECHNICIAN' AND m.revoked_at IS NULL AND u.disabled_at IS NULL AS active
    FROM factory_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.factory_id=${factoryId} AND m.user_id=${userId} FOR SHARE OF u,m`.execute(tx);
  if(!result.rows[0])throw missing();
  if(required&&!result.rows[0].active)throw invalid('Default assignee must be an active technician.');
  return userId;
}
async function lockPlan(tx:Tx,factoryId:string,planId:string){
  const factory=await one(sql`SELECT archived_at FROM factories WHERE id=${factoryId} FOR SHARE`,tx);
  if(factory.archived_at)throw conflict('FACTORY_ARCHIVED','The factory is archived.');
  const target=await one(sql`SELECT device_id FROM maintenance_plans WHERE factory_id=${factoryId} AND id=${planId}`,tx);
  await lockDevice(tx,factoryId,String(target.device_id));
  const plan=await one(sql`SELECT ${selected} FROM maintenance_plans p WHERE p.id=${planId} FOR UPDATE`,tx);
  if(plan.archived_at)throw conflict('PLAN_ARCHIVED','The plan is archived.');
  return plan;
}

@Controller('api/v1/factories/:factoryId/maintenance-plans')
export class MaintenanceController {
  @Get()
  async plans(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const {factoryId}=await scope(req,raw);
    const q=parse(z.strictObject({...paging,includeArchived:boolQuery.optional(),enabled:boolQuery.optional(),deviceId:z.uuid().optional()}),query);
    if(q.deviceId)await scopedDevice(factoryId,q.deviceId);
    return readPage(sql`SELECT ${selected} FROM maintenance_plans p WHERE p.factory_id=${factoryId}
      AND (${q.includeArchived ?? false} OR p.archived_at IS NULL)
      AND (${q.enabled ?? null}::bool IS NULL OR p.enabled=${q.enabled ?? null})
      AND (${q.deviceId ?? null}::uuid IS NULL OR p.device_id=${q.deviceId ?? null})`,sql`next_due_date,id`,q);
  }

  @Get(':planId')
  async plan(@Req() req:Request,@Param('factoryId') raw:string,@Param('planId') plan:string){
    const {factoryId}=await scope(req,raw);
    return response(camel(await one(sql`SELECT ${selected} FROM maintenance_plans p WHERE p.factory_id=${factoryId} AND p.id=${id(plan)}`)));
  }

  @Post()
  async create(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);
    const data=parse(createPlan,body);
    if(data.leadDays>=data.intervalDays)throw invalid('Lead days must be less than the interval.');
    return db.transaction().execute(async tx=>{
      const factory=await one(sql`SELECT archived_at FROM factories WHERE id=${factoryId} FOR SHARE`,tx);
      if(factory.archived_at)throw conflict('FACTORY_ARCHIVED','The factory is archived.');
      await lockDevice(tx,factoryId,data.deviceId);
      const technician=await assignee(tx,factoryId,data.defaultAssigneeUserId ?? null);
      const plan=await one(sql`INSERT INTO maintenance_plans(factory_id,device_id,name,instructions,interval_days,next_due_date,lead_days,default_assignee_user_id,enabled)
        VALUES (${factoryId},${data.deviceId},${data.name},${data.instructions},${data.intervalDays},${data.nextDueDate}::date,
          ${data.leadDays},${technician},${data.enabled}) RETURNING *,next_due_date::text AS due_date_text`,tx);
      await recordChange(tx,req,actor,factoryId,'maintenance.plan_created','maintenance_plan',String(plan.id),{deviceId:data.deviceId});
      const { due_date_text,...rest }=plan;
      return response({...camel(rest),nextDueDate:due_date_text});
    });
  }

  @Patch(':planId')
  async edit(@Req() req:Request,@Param('factoryId') raw:string,@Param('planId') plan:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const planId=id(plan);
    const data=parse(editPlan,body);
    return db.transaction().execute(async tx=>{
      const old=await lockPlan(tx,factoryId,planId);
      checkVersion(Number(old.version),data.expectedVersion);
      const interval=data.intervalDays ?? Number(old.interval_days);
      const lead=data.leadDays ?? Number(old.lead_days);
      if(lead>=interval)throw invalid('Lead days must be less than the interval.');
      if(data.nextDueDate&&(await sql`SELECT 1 FROM maintenance_occurrences
        WHERE plan_id=${planId} AND due_date=${data.nextDueDate}::date`.execute(tx)).rows.length){
        throw conflict('OCCURRENCE_EXISTS','A scheduled occurrence already exists for that date.');
      }
      const technician=data.defaultAssigneeUserId===undefined?String(old.default_assignee_user_id ?? '')||null:data.defaultAssigneeUserId;
      const enabled=data.enabled ?? Boolean(old.enabled);
      if(data.defaultAssigneeUserId!==undefined||enabled)await assignee(tx,factoryId,technician,enabled||data.defaultAssigneeUserId!==undefined);
      const updated=await one(sql`UPDATE maintenance_plans SET name=coalesce(${data.name ?? null},name),
        instructions=coalesce(${data.instructions ?? null},instructions),interval_days=${interval},lead_days=${lead},
        next_due_date=coalesce(${data.nextDueDate ?? null}::date,next_due_date),default_assignee_user_id=${technician},
        enabled=${enabled},version=version+1,updated_at=now() WHERE id=${planId} RETURNING *,next_due_date::text AS due_date_text`,tx);
      await recordChange(tx,req,actor,factoryId,'maintenance.plan_updated','maintenance_plan',planId,{deviceId:old.device_id});
      const { due_date_text,...rest }=updated;
      return response({...camel(rest),nextDueDate:due_date_text});
    });
  }

  @Delete(':planId')
  @HttpCode(204)
  async archive(@Req() req:Request,@Param('factoryId') raw:string,@Param('planId') plan:string,@Query() query:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const planId=id(plan);
    const data=parse(z.strictObject({expectedVersion:z.coerce.number().int().positive()}),query);
    await db.transaction().execute(async tx=>{
      const old=await lockPlan(tx,factoryId,planId);
      checkVersion(Number(old.version),data.expectedVersion);
      await sql`UPDATE maintenance_plans SET enabled=false,archived_at=now(),updated_at=now(),version=version+1 WHERE id=${planId}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'maintenance.plan_archived','maintenance_plan',planId,{deviceId:old.device_id});
    });
  }

  @Get(':planId/occurrences')
  async occurrences(@Req() req:Request,@Param('factoryId') raw:string,@Param('planId') plan:string,@Query() query:unknown){
    const {factoryId}=await scope(req,raw);const planId=id(plan);
    await one(sql`SELECT id FROM maintenance_plans WHERE factory_id=${factoryId} AND id=${planId}`);
    const q=parse(z.strictObject(paging),query);
    return readPage(sql`SELECT id,due_date::text,work_order_id,generated_at,outcome,reason FROM maintenance_occurrences WHERE plan_id=${planId}`,
      sql`due_date DESC,id`,q);
  }
}
