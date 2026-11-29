import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { hash, verify } from '@node-rs/argon2';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { authenticate, newPassword } from './auth.js';
import { recordChange } from './commands.js';
import { boolQuery, camel, conflict, db, factoryScope, forbidden, id, invalid, missing, paging, parse, requestId, response } from './context.js';
import type { Actor, Tx } from './context.js';
import { readPage } from './reads.js';

type Row = Record<string,unknown>;
const role=z.enum(['MANAGER','OPERATOR','TECHNICIAN','VIEWER']);
const name=z.string().trim().min(2).max(100);
const match=z.string().trim().max(100).optional();
const email=z.string().trim().toLowerCase().pipe(z.email().max(254));
const timezone=z.string().min(1).max(100).refine(value=>{
  try { new Intl.DateTimeFormat('en',{timeZone:value});return true; } catch { return false; }
},'Use a valid IANA time zone.');
const userFields=sql`id,email,display_name,is_admin,disabled_at`;
async function admin(req:Request){
  const actor=await authenticate(req);
  if(!actor.isAdmin)throw forbidden();
  return actor;
}
async function row(source:ReturnType<typeof sql<Row>>, executor:typeof db|Tx=db){
  const {rows}=await source.execute(executor);if(!rows[0])throw missing();return rows[0];
}
async function globalAudit(tx:Tx,req:Request,actor:Actor,action:string,entityType:string,entityId:string,changes:Row={}){
  await sql`INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,summary,changes_json,request_id)
    VALUES(${actor.id},${action},${entityType},${entityId},${action.replaceAll('.',' ')},${changes},${requestId(req) ?? null})`.execute(tx);
}
async function revoke(tx:Tx,userId:string){
  await sql`UPDATE auth_sessions SET revoked_at=now(),updated_at=now() WHERE user_id=${userId} AND revoked_at IS NULL`.execute(tx);
}
async function checkAssignments(tx:Tx,userId:string,factoryId:string|null){
  const result=await sql`
    SELECT 1 FROM work_orders WHERE assignee_user_id=${userId} AND state NOT IN ('COMPLETED','CANCELLED')
       AND (${factoryId}::uuid IS NULL OR factory_id=${factoryId})
    UNION ALL
    SELECT 1 FROM maintenance_plans WHERE default_assignee_user_id=${userId} AND enabled AND archived_at IS NULL
       AND (${factoryId}::uuid IS NULL OR factory_id=${factoryId})
    LIMIT 1
  `.execute(tx);
  if(result.rows.length)throw conflict('ACTIVE_ASSIGNMENTS','Reassign open orders and enabled plan defaults first.');
}
const auditQuery=z.strictObject({...paging,actorUserId:z.uuid().optional(),action:z.string().max(120).optional(),
  entityType:z.string().max(80).optional(),entityId:z.uuid().optional(),from:z.iso.datetime().optional(),to:z.iso.datetime().optional()});
export function auditPage(factoryId:string|null,filter:z.infer<typeof auditQuery>){
  return readPage(sql`SELECT * FROM audit_logs
    WHERE factory_id IS NOT DISTINCT FROM ${factoryId}::uuid
      AND (${filter.actorUserId ?? null}::uuid IS NULL OR actor_user_id=${filter.actorUserId ?? null})
      AND (${filter.action ?? null}::text IS NULL OR action=${filter.action ?? null})
      AND (${filter.entityType ?? null}::text IS NULL OR entity_type=${filter.entityType ?? null})
      AND (${filter.entityId ?? null}::uuid IS NULL OR entity_id=${filter.entityId ?? null})
      AND (${filter.from ?? null}::timestamptz IS NULL OR occurred_at>=${filter.from ?? null})
      AND (${filter.to ?? null}::timestamptz IS NULL OR occurred_at<${filter.to ?? null})`,sql`occurred_at DESC,id`,filter);
}

@Controller('api/v1')
export class IdentityController {
  @Patch('me')
  async profile(@Req() req:Request,@Body() body:unknown){
    const actor=await authenticate(req);
    const data=parse(z.strictObject({displayName:name}),body);
    const updated=await db.transaction().execute(async tx=>{
      const result=await row(sql`UPDATE users SET display_name=${data.displayName},updated_at=now()
        WHERE id=${actor.id} AND disabled_at IS NULL RETURNING ${userFields}`,tx);
      await globalAudit(tx,req,actor,'user.profile_updated','user',actor.id);
      return result;
    });
    return response(camel(updated));
  }

  @Patch('me/password')
  @HttpCode(204)
  async changePassword(@Req() req:Request,@Body() body:unknown){
    const actor=await authenticate(req);
    const data=parse(z.strictObject({currentPassword:z.string().min(1).max(128),newPassword}),body);
    const next=await hash(data.newPassword);
    await db.transaction().execute(async tx=>{
      const current=await row(sql`SELECT password_hash FROM users WHERE id=${actor.id} AND disabled_at IS NULL FOR UPDATE`,tx);
      if(!await verify(String(current.password_hash),data.currentPassword))throw invalid('The current password is incorrect.');
      await sql`UPDATE users SET password_hash=${next},updated_at=now() WHERE id=${actor.id}`.execute(tx);
      await revoke(tx,actor.id);
      await globalAudit(tx,req,actor,'user.password_changed','user',actor.id);
    });
  }

  @Get('admin/users')
  async users(@Req() req:Request,@Query() query:unknown){
    await admin(req);
    const q=parse(z.strictObject({...paging,q:match,includeDisabled:boolQuery.optional()}),query);
    return readPage(sql`SELECT ${userFields} FROM users WHERE (${q.includeDisabled ?? false} OR disabled_at IS NULL)
      AND strpos(lower(display_name || ' ' || email),lower(${q.q ?? ''}))>0`,sql`email,id`,q);
  }

  @Post('admin/users')
  async createUser(@Req() req:Request,@Body() body:unknown){
    const actor=await admin(req);
    const data=parse(z.strictObject({email,displayName:name,password:newPassword,isAdmin:z.boolean().default(false)}),body);
    const password=await hash(data.password);
    return db.transaction().execute(async tx=>{
      const created=await row(sql`INSERT INTO users(email,display_name,password_hash,is_admin)
        VALUES(${data.email},${data.displayName},${password},${data.isAdmin}) RETURNING ${userFields}`,tx);
      await globalAudit(tx,req,actor,'user.created','user',String(created.id),{isAdmin:data.isAdmin});
      return response(camel(created));
    });
  }

  @Patch('admin/users/:userId')
  async editUser(@Req() req:Request,@Param('userId') raw:string,@Body() body:unknown){
    const actor=await admin(req); const userId=id(raw);
    const data=parse(z.strictObject({ displayName:name.optional(),isAdmin:z.boolean().optional(),disabled:z.boolean().optional() }),body);
    const updated=await db.transaction().execute(async tx=>{
      await sql`SELECT pg_advisory_xact_lock(665430072)`.execute(tx);
      const old=await row(sql`SELECT ${userFields} FROM users WHERE id=${userId} FOR UPDATE`,tx);
      if(old.is_admin && !old.disabled_at && (data.isAdmin===false || data.disabled===true)){
        const others=await sql`SELECT 1 FROM users WHERE is_admin AND disabled_at IS NULL AND id<>${userId} LIMIT 1`.execute(tx);
        if(!others.rows.length)throw conflict('LAST_ADMIN','At least one active global admin is required.');
      }
      if(data.disabled===true && !old.disabled_at)await checkAssignments(tx,userId,null);
      const next=await row(sql`UPDATE users SET display_name=coalesce(${data.displayName ?? null},display_name),
        is_admin=coalesce(${data.isAdmin ?? null},is_admin),disabled_at=CASE ${data.disabled ?? null}::boolean
        WHEN true THEN coalesce(disabled_at,now()) WHEN false THEN NULL ELSE disabled_at END,updated_at=now()
        WHERE id=${userId} RETURNING ${userFields}`,tx);
      if(data.disabled===true || data.isAdmin!==undefined)await revoke(tx,userId);
      await globalAudit(tx,req,actor,'user.updated','user',userId,{isAdmin:next.is_admin,disabledAt:next.disabled_at});
      return next;
    });
    return response(camel(updated));
  }

  @Post('admin/users/:userId/reset-password')
  @HttpCode(204)
  async reset(@Req() req:Request,@Param('userId') raw:string,@Body() body:unknown){
    const actor=await admin(req);const userId=id(raw);
    const data=parse(z.strictObject({newPassword}),body);
    const password=await hash(data.newPassword);
    await db.transaction().execute(async tx=>{
      await row(sql`UPDATE users SET password_hash=${password},updated_at=now() WHERE id=${userId} RETURNING id`,tx);
      await revoke(tx,userId);
      await globalAudit(tx,req,actor,'user.password_reset','user',userId);
    });
  }

  @Get('admin/audit')
  async global(@Req() req:Request,@Query() query:unknown){
    await admin(req);
    return auditPage(null,parse(auditQuery,query));
  }

  @Get('factories')
  async factories(@Req() req:Request,@Query() query:unknown){
    const actor=await authenticate(req);
    const q=parse(z.strictObject({...paging,includeArchived:boolQuery.optional()}),query);
    if(q.includeArchived&&!actor.isAdmin)throw forbidden();
    return readPage(sql`SELECT f.id,f.code,f.name,f.timezone,f.archived_at,${actor.isAdmin}::boolean AS is_global_admin,
      CASE WHEN ${actor.isAdmin} THEN 'MANAGER' ELSE m.role::text END AS role
      FROM factories f LEFT JOIN factory_memberships m ON m.factory_id=f.id AND m.user_id=${actor.id} AND m.revoked_at IS NULL
      WHERE (${actor.isAdmin} OR m.role IS NOT NULL) AND (${q.includeArchived ?? false} OR f.archived_at IS NULL)`,sql`code,id`,q);
  }

  @Post('factories')
  async createFactory(@Req() req:Request,@Body() body:unknown){
    const actor=await admin(req);
    const data=parse(z.strictObject({code:z.string().regex(/^[A-Z0-9-]{2,12}$/),name,timezone,description:z.string().trim().max(2000).default('')}),body);
    return db.transaction().execute(async tx=>{
      const factory=await row(sql`INSERT INTO factories(code,name,timezone,description) VALUES
        (${data.code},${data.name},${data.timezone},${data.description}) RETURNING *`,tx);
      await sql`INSERT INTO factory_counters(factory_id) VALUES(${factory.id})`.execute(tx);
      await globalAudit(tx,req,actor,'factory.created','factory',String(factory.id));
      return response(camel(factory));
    });
  }

  @Patch('factories/:factoryId')
  async editFactory(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);
    await factoryScope(actor,factoryId,['MANAGER']);
    const data=parse(z.strictObject({name:name.optional(),timezone:timezone.optional(),description:z.string().trim().max(2000).optional()}),body);
    return db.transaction().execute(async tx=>{
      const old=await row(sql`SELECT * FROM factories WHERE id=${factoryId} FOR UPDATE`,tx);
      if(old.archived_at)throw conflict('FACTORY_ARCHIVED','The factory is archived.');
      if(data.timezone && data.timezone!==old.timezone &&
        (await sql`SELECT 1 FROM maintenance_plans WHERE factory_id=${factoryId} AND enabled AND archived_at IS NULL LIMIT 1`.execute(tx)).rows.length){
        throw conflict('ENABLED_PLANS','Disable maintenance plans before changing the time zone.');
      }
      const result=await row(sql`UPDATE factories SET name=coalesce(${data.name ?? null},name),timezone=coalesce(${data.timezone ?? null},timezone),
        description=coalesce(${data.description ?? null},description),updated_at=now() WHERE id=${factoryId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'factory.updated','factory',factoryId);
      return response(camel(result));
    });
  }

  @Delete('factories/:factoryId')
  @HttpCode(204)
  async archiveFactory(@Req() req:Request,@Param('factoryId') raw:string){
    const actor=await admin(req);const factoryId=id(raw);
    await db.transaction().execute(async tx=>{
      await row(sql`SELECT id FROM factories WHERE id=${factoryId} FOR UPDATE`,tx);
      const children=await sql`SELECT 1 FROM areas WHERE factory_id=${factoryId} AND archived_at IS NULL LIMIT 1`.execute(tx);
      if(children.rows.length)throw conflict('ACTIVE_DESCENDANTS','Archive active areas first.');
      await sql`UPDATE factories SET archived_at=coalesce(archived_at,now()),updated_at=now() WHERE id=${factoryId}`.execute(tx);
      await globalAudit(tx,req,actor,'factory.archived','factory',factoryId);
    });
  }

  @Get('factories/:factoryId/members')
  async members(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);
    const scope=await factoryScope(actor,factoryId);
    const q=parse(z.strictObject({...paging,role:role.optional(),includeRevoked:boolQuery.optional(),q:match}),query);
    return readPage(sql`SELECT m.id,m.role,m.revoked_at,u.display_name,
      jsonb_build_object('id',u.id,'displayName',u.display_name)
      || CASE WHEN ${scope.role==='MANAGER'} OR u.id=${actor.id}
        THEN jsonb_build_object('email',u.email,'isAdmin',u.is_admin,'disabledAt',u.disabled_at) ELSE '{}'::jsonb END AS "user"
      FROM factory_memberships m JOIN users u ON u.id=m.user_id WHERE m.factory_id=${factoryId}
        AND (${q.includeRevoked ?? false} OR (m.revoked_at IS NULL AND u.disabled_at IS NULL))
        AND (${q.role ?? null}::factory_role IS NULL OR m.role=${q.role ?? null}::factory_role)
        AND strpos(lower(u.display_name),lower(${q.q ?? ''}))>0`,sql`display_name,id`,q);
  }

  @Put('factories/:factoryId/members/:userId')
  async putMember(@Req() req:Request,@Param('factoryId') raw:string,@Param('userId') user:string,@Body() body:unknown){
    const actor=await admin(req);const factoryId=id(raw);const userId=id(user);
    const data=parse(z.strictObject({role}),body);
    return db.transaction().execute(async tx=>{
      await row(sql`SELECT id FROM factories WHERE id=${factoryId} AND archived_at IS NULL FOR SHARE`,tx);
      const member=await row(sql`SELECT ${userFields} FROM users WHERE id=${userId} AND disabled_at IS NULL FOR UPDATE`,tx);
      const old=await sql<{role:string}>`SELECT role FROM factory_memberships WHERE factory_id=${factoryId} AND user_id=${userId} FOR UPDATE`.execute(tx);
      if(old.rows[0]?.role==='TECHNICIAN'&&data.role!=='TECHNICIAN')await checkAssignments(tx,userId,factoryId);
      const upserted=await row(sql`INSERT INTO factory_memberships(factory_id,user_id,role) VALUES(${factoryId},${userId},${data.role}::factory_role)
        ON CONFLICT(factory_id,user_id) DO UPDATE SET role=excluded.role,revoked_at=NULL,updated_at=now() RETURNING id,role,revoked_at`,tx);
      await recordChange(tx,req,actor,factoryId,'membership.changed','membership',String(upserted.id),{userId,role:data.role});
      return response({...camel(upserted),user:camel(member)});
    });
  }

  @Delete('factories/:factoryId/members/:userId')
  @HttpCode(204)
  async revokeMember(@Req() req:Request,@Param('factoryId') raw:string,@Param('userId') user:string){
    const actor=await admin(req);const factoryId=id(raw);const userId=id(user);
    await db.transaction().execute(async tx=>{
      await row(sql`SELECT id FROM users WHERE id=${userId} FOR UPDATE`,tx);
      const current=await row(sql`SELECT id FROM factory_memberships WHERE factory_id=${factoryId} AND user_id=${userId} FOR UPDATE`,tx);
      await checkAssignments(tx,userId,factoryId);
      await sql`UPDATE factory_memberships SET revoked_at=coalesce(revoked_at,now()),updated_at=now() WHERE id=${current.id}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'membership.changed','membership',String(current.id),{userId,revoked:true});
    });
  }
}

@Controller('api/v1/factories/:factoryId')
export class InboxController {
  @Get('audit')
  async audit(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const factoryId=id(raw);await factoryScope(await authenticate(req),factoryId,['MANAGER']);
    return auditPage(factoryId,parse(auditQuery,query));
  }

  @Get('notifications')
  async inbox(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);await factoryScope(actor,factoryId);
    const q=parse(z.strictObject({...paging,unreadOnly:boolQuery.optional()}),query);
    const [page,counts]=await Promise.all([
      readPage(sql`SELECT id,kind,title,body,entity_type,entity_id,created_at,read_at FROM notifications
        WHERE factory_id=${factoryId} AND recipient_user_id=${actor.id} AND (NOT ${q.unreadOnly ?? false} OR read_at IS NULL)`,sql`created_at DESC,id`,q),
      sql<{n:number}>`SELECT count(*)::int AS n FROM notifications WHERE factory_id=${factoryId}
        AND recipient_user_id=${actor.id} AND read_at IS NULL`.execute(db),
    ]);
    return {...page,meta:{...page.meta,unreadCount:counts.rows[0]!.n}};
  }

  @Patch('notifications/:notificationId')
  async read(@Req() req:Request,@Param('factoryId') raw:string,@Param('notificationId') notification:string,@Body() body:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);await factoryScope(actor,factoryId);
    const data=parse(z.strictObject({read:z.boolean()}),body);
    const result=await row(sql`UPDATE notifications SET read_at=CASE WHEN ${data.read} THEN coalesce(read_at,now()) ELSE NULL END,
      updated_at=now() WHERE factory_id=${factoryId} AND recipient_user_id=${actor.id} AND id=${id(notification)}
      RETURNING id,kind,title,body,entity_type,entity_id,created_at,read_at`);
    return response(camel(result));
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  async readAll(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);await factoryScope(actor,factoryId);
    parse(z.strictObject({}),body);
    const result=await sql`UPDATE notifications SET read_at=now(),updated_at=now()
      WHERE factory_id=${factoryId} AND recipient_user_id=${actor.id} AND read_at IS NULL`.execute(db);
    return response({updatedCount:Number(result.numAffectedRows ?? 0)});
  }

  @Get('notification-preferences')
  async getPrefs(@Req() req:Request,@Param('factoryId') raw:string){
    const actor=await authenticate(req);const factoryId=id(raw);await factoryScope(actor,factoryId);
    const result=await sql<Row>`SELECT email_enabled,critical_alerts,assignment,incident_updates,maintenance_due
      FROM notification_preferences WHERE factory_id=${factoryId} AND user_id=${actor.id}`.execute(db);
    return response(result.rows[0]?camel(result.rows[0]):{emailEnabled:false,criticalAlerts:true,assignment:true,incidentUpdates:true,maintenanceDue:true});
  }

  @Put('notification-preferences')
  async prefs(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const actor=await authenticate(req);const factoryId=id(raw);await factoryScope(actor,factoryId);
    const data=parse(z.strictObject({emailEnabled:z.boolean(),criticalAlerts:z.boolean(),assignment:z.boolean(),incidentUpdates:z.boolean(),maintenanceDue:z.boolean()}),body);
    await sql`INSERT INTO notification_preferences(factory_id,user_id,email_enabled,critical_alerts,assignment,incident_updates,maintenance_due)
      VALUES(${factoryId},${actor.id},${data.emailEnabled},${data.criticalAlerts},${data.assignment},${data.incidentUpdates},${data.maintenanceDue})
      ON CONFLICT(factory_id,user_id) DO UPDATE SET email_enabled=excluded.email_enabled,critical_alerts=excluded.critical_alerts,
        assignment=excluded.assignment,incident_updates=excluded.incident_updates,maintenance_due=excluded.maintenance_due,updated_at=now()`.execute(db);
    return response(data);
  }
}
