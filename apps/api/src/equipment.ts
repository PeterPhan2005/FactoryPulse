import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { deviceKey, metricKey } from '../../../packages/contracts/src/telemetry.js';
import { sql } from '../../../packages/db/src/connection.js';
import { authenticate } from './auth.js';
import { checkVersion, expectedVersion, lockDevice, recordChange } from './commands.js';
import { boolQuery, camel, conflict, db, factoryScope, id, invalid, missing, paging, parse, response, simulationEnabled } from './context.js';
import type { Tx } from './context.js';
import { readPage, scopedDevice } from './reads.js';

type Row=Record<string,unknown>;
const name=z.string().trim().min(2).max(100);
const code=z.string().trim().min(2).max(20).regex(/^[a-zA-Z0-9-]+$/);
const equipment=z.enum(['MOTOR','PUMP','COMPRESSOR','CONVEYOR','CNC','FAN','OTHER']);
const metadata=z.string().trim().max(120).nullable().optional();
const mutableDevice={ name:name.optional(),lineId:z.uuid().optional(),manufacturer:metadata,model:metadata,serialNumber:metadata,
  expectedIntervalSec:z.int().min(1).max(300).optional(),offlineTimeoutSec:z.int().min(5).max(3600).optional(),simulationEnabled:z.boolean().optional() };
const sensorInput=z.strictObject({metricKey,displayName:name,unit:z.enum(['°C','mm/s','kW','rpm','%','bar','A','V']),
  minValid:z.number(),maxValid:z.number(),precision:z.int().min(0).max(4),enabled:z.boolean().default(true)});
const ruleKind=z.enum(['THRESHOLD','OFFLINE']);
const severity=z.enum(['INFO','WARNING','CRITICAL']);
const mutableRule={name:z.string().trim().min(2).max(80),comparator:z.enum(['GT','LT']).optional(),threshold:z.number().optional(),
  clearThreshold:z.number().optional(),triggerCount:z.int().min(1).max(20).optional(),clearCount:z.int().min(1).max(20).optional(),
  severity,enabled:z.boolean().optional()};
const revision=z.strictObject({expectedRevision:z.coerce.number().int().positive()});

async function scope(req:Request,raw:string,manager=false){
  const factoryId=id(raw),actor=await authenticate(req);
  await factoryScope(actor,factoryId,manager?['MANAGER']:undefined);
  return {factoryId,actor};
}
async function row(source:ReturnType<typeof sql<Row>>,executor:Tx|typeof db=db){
  const {rows}=await source.execute(executor);if(!rows[0])throw missing();return rows[0];
}
async function openFactory(tx:Tx,factoryId:string){
  const result=await row(sql`SELECT archived_at FROM factories WHERE id=${factoryId} FOR SHARE`,tx);
  if(result.archived_at)throw conflict('FACTORY_ARCHIVED','The factory is archived.');
}
async function activeLine(tx:Tx,factoryId:string,lineId:string){
  const result=await row(sql`SELECT archived_at FROM production_lines WHERE factory_id=${factoryId} AND id=${lineId} FOR SHARE`,tx);
  if(result.archived_at)throw conflict('LINE_ARCHIVED','The line is archived.');
}
async function activeArea(tx:Tx,factoryId:string,areaId:string){
  const result=await row(sql`SELECT archived_at FROM areas WHERE factory_id=${factoryId} AND id=${areaId} FOR SHARE`,tx);
  if(result.archived_at)throw conflict('AREA_ARCHIVED','The area is archived.');
}
function sensorRange(min:number,max:number){if(min>=max)throw invalid('Minimum sensor validity must be below maximum.');}
function timeout(interval:number,timeout:number){if(timeout<interval*2)throw invalid('Offline timeout must be at least twice the expected interval.');}
function demoToggle(enabled:boolean){if(enabled&&!simulationEnabled)throw conflict('SIMULATION_DISABLED','Simulation is disabled.');}
function stateCount(tx:Tx,deviceId:string){
  return row(sql`SELECT count(*)::int AS total,count(*) FILTER(WHERE enabled)::int AS enabled FROM sensors WHERE device_id=${deviceId}`,tx);
}
async function insertSensor(tx:Tx,factoryId:string,deviceId:string,input:z.infer<typeof sensorInput>){
  sensorRange(input.minValid,input.maxValid);
  return row(sql`INSERT INTO sensors(factory_id,device_id,metric_key,display_name,unit,min_valid,max_valid,precision,enabled)
    VALUES (${factoryId},${deviceId},${input.metricKey},${input.displayName},${input.unit},${input.minValid},
      ${input.maxValid},${input.precision},${input.enabled}) RETURNING *`,tx);
}
async function ruleBounds(tx:Tx,deviceId:string,sensorId:string,threshold:number,clearThreshold:number,comparator:'LT'|'GT',enabled:boolean){
  const sensor=await row(sql`SELECT min_valid,max_valid,enabled FROM sensors WHERE device_id=${deviceId} AND id=${sensorId}`,tx);
  if((enabled&&!sensor.enabled)||threshold<Number(sensor.min_valid)||threshold>Number(sensor.max_valid)||
      clearThreshold<Number(sensor.min_valid)||clearThreshold>Number(sensor.max_valid)||
      (comparator==='GT'?clearThreshold>=threshold:clearThreshold<=threshold))throw invalid('Invalid sensor limits or hysteresis thresholds.');
}
const ruleSelect=sql`SELECT r.*,s.active_alert_id FROM alert_rules r JOIN rule_states s ON s.rule_id=r.id`;
async function lockedRule(tx:Tx,factoryId:string,deviceId:string,ruleId:string,expected:number){
  await lockDevice(tx,factoryId,deviceId);
  const rule=await row(sql`SELECT r.*,s.active_alert_id FROM alert_rules r JOIN rule_states s ON s.rule_id=r.id WHERE r.factory_id=${factoryId}
    AND r.device_id=${deviceId} AND r.id=${ruleId} FOR UPDATE OF r,s`,tx);
  if(rule.archived_at)throw conflict('RULE_ARCHIVED','The rule is archived.');
  checkVersion(Number(rule.revision),expected);
  if(rule.active_alert_id)throw conflict('RULE_HAS_ACTIVE_ALERT','Clear the active alert before editing this rule.');
  return rule;
}

@Controller('api/v1/factories/:factoryId')
export class EquipmentController {
  @Post('areas')
  async createArea(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const data=parse(z.strictObject({code,name}),body);
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);
      const area=await row(sql`INSERT INTO areas(factory_id,code,name) VALUES(${factoryId},${data.code},${data.name}) RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'area.created','area',String(area.id));
      return response(camel(area));
    });
  }

  @Post('lines')
  async createLine(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const data=parse(z.strictObject({areaId:z.uuid(),code,name}),body);
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);await activeArea(tx,factoryId,data.areaId);
      const line=await row(sql`INSERT INTO production_lines(factory_id,area_id,code,name) VALUES(${factoryId},${data.areaId},${data.code},${data.name}) RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'line.created','line',String(line.id));
      return response(camel(line));
    });
  }

  @Patch('areas/:areaId')
  async editArea(@Req() req:Request,@Param('factoryId') raw:string,@Param('areaId') area:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const areaId=id(area);const data=parse(z.strictObject({name}),body);
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);
      const prior=await row(sql`SELECT archived_at FROM areas WHERE factory_id=${factoryId} AND id=${areaId} FOR UPDATE`,tx);
      if(prior.archived_at)throw conflict('AREA_ARCHIVED','The area is archived.');
      const result=await row(sql`UPDATE areas SET name=${data.name},updated_at=now() WHERE id=${areaId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'area.updated','area',areaId,{name:data.name});
      return response(camel(result));
    });
  }

  @Patch('lines/:lineId')
  async editLine(@Req() req:Request,@Param('factoryId') raw:string,@Param('lineId') line:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const lineId=id(line);
    const data=parse(z.strictObject({name:name.optional(),areaId:z.uuid().optional()}),body);
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);if(data.areaId)await activeArea(tx,factoryId,data.areaId);
      const prior=await row(sql`SELECT archived_at FROM production_lines WHERE factory_id=${factoryId} AND id=${lineId} FOR UPDATE`,tx);
      if(prior.archived_at)throw conflict('LINE_ARCHIVED','The line is archived.');
      const result=await row(sql`UPDATE production_lines SET name=coalesce(${data.name ?? null},name),
        area_id=coalesce(${data.areaId ?? null},area_id),updated_at=now() WHERE id=${lineId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'line.updated','line',lineId,data);
      return response(camel(result));
    });
  }

  @Delete('areas/:areaId')
  @HttpCode(204)
  async archiveArea(@Req() req:Request,@Param('factoryId') raw:string,@Param('areaId') area:string){
    await this.archiveStructure(req,raw,area,'area');
  }
  @Delete('lines/:lineId')
  @HttpCode(204)
  async archiveLine(@Req() req:Request,@Param('factoryId') raw:string,@Param('lineId') line:string){
    await this.archiveStructure(req,raw,line,'line');
  }
  private async archiveStructure(req:Request,raw:string,key:string,kind:'area'|'line'){
    const {factoryId,actor}=await scope(req,raw,true);const itemId=id(key);
    const table=sql.table(kind==='area'?'areas':'production_lines');
    const child=sql.table(kind==='area'?'production_lines':'devices');
    const column=sql.ref(kind==='area'?'area_id':'line_id');
    await db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);
      const prior=await row(sql`SELECT archived_at FROM ${table} WHERE factory_id=${factoryId} AND id=${itemId} FOR UPDATE`,tx);
      if(prior.archived_at)return;
      const blocking=await sql`SELECT 1 FROM ${child} WHERE ${column}=${itemId} AND archived_at IS NULL LIMIT 1`.execute(tx);
      if(blocking.rows.length)throw conflict('ACTIVE_DESCENDANTS','Archive active descendants first.');
      await sql`UPDATE ${table} SET archived_at=now(),updated_at=now() WHERE id=${itemId}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,kind+'.archived',kind,itemId);
    });
  }

  @Post('devices')
  async createDevice(@Req() req:Request,@Param('factoryId') raw:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);
    const data=parse(z.strictObject({...mutableDevice,name,lineId:z.uuid(),deviceKey,equipmentType:equipment,
      expectedIntervalSec:z.int().min(1).max(300),offlineTimeoutSec:z.int().min(5).max(3600),
      simulationEnabled:z.boolean().default(false),sensors:z.array(sensorInput).min(1).max(16)}),body);
    timeout(data.expectedIntervalSec,data.offlineTimeoutSec);demoToggle(data.simulationEnabled);
    if(!data.sensors.some(sensor=>sensor.enabled)||new Set(data.sensors.map(sensor=>sensor.metricKey)).size!==data.sensors.length){
      throw invalid('Supply unique metric keys and at least one enabled sensor.');
    }
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);await activeLine(tx,factoryId,data.lineId);
      const device=await row(sql`INSERT INTO devices(factory_id,line_id,device_key,name,equipment_type,manufacturer,model,serial_number,
        expected_interval_sec,offline_timeout_sec,simulation_enabled) VALUES
        (${factoryId},${data.lineId},${data.deviceKey},${data.name},${data.equipmentType}::equipment_type,${data.manufacturer ?? null},${data.model ?? null},
         ${data.serialNumber ?? null},${data.expectedIntervalSec},${data.offlineTimeoutSec},${data.simulationEnabled}) RETURNING *`,tx);
      const deviceId=String(device.id);
      await sql`INSERT INTO device_live_state(factory_id,device_id) VALUES(${factoryId},${deviceId})`.execute(tx);
      await sql`WITH rule AS (INSERT INTO alert_rules(factory_id,device_id,kind,name,severity)
        VALUES(${factoryId},${deviceId},'OFFLINE','Device offline','WARNING') RETURNING id)
        INSERT INTO rule_states(factory_id,device_id,rule_id) SELECT ${factoryId},${deviceId},id FROM rule`.execute(tx);
      const sensors=[];
      for(const input of data.sensors)sensors.push(camel(await insertSensor(tx,factoryId,deviceId,input)));
      await recordChange(tx,req,actor,factoryId,'device.config_changed','device',deviceId,{deviceId});
      const liveState={deviceId,connectivity:'UNKNOWN',operatingState:'UNKNOWN',revision:1,values:[],lastReceivedAt:null,lastEventAt:null,asOf:new Date()};
      return response({...camel(device),...liveState,deviceId:undefined,sensors,liveState});
    });
  }

  @Patch('devices/:deviceId')
  async editDevice(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const deviceId=id(device);
    const data=parse(z.strictObject({...mutableDevice,expectedRevision:expectedVersion}),body);
    if(data.simulationEnabled!==undefined)demoToggle(data.simulationEnabled);
    return db.transaction().execute(async tx=>{
      await openFactory(tx,factoryId);if(data.lineId)await activeLine(tx,factoryId,data.lineId);await lockDevice(tx,factoryId,deviceId);
      const current=await row(sql`SELECT * FROM devices WHERE id=${deviceId}`,tx);
      checkVersion(Number(current.config_revision),data.expectedRevision);
      const interval=data.expectedIntervalSec ?? Number(current.expected_interval_sec);
      const offline=data.offlineTimeoutSec ?? Number(current.offline_timeout_sec);
      timeout(interval,offline);
      if(data.simulationEnabled===false){
        const active=await sql`SELECT 1 FROM simulator_scenarios WHERE device_id=${deviceId} AND state IN ('QUEUED','RUNNING')`.execute(tx);
        if(active.rows.length)throw conflict('SCENARIO_ACTIVE','Stop the active simulator scenario first.');
      }
      const item=await row(sql`UPDATE devices SET line_id=coalesce(${data.lineId ?? null},line_id),name=coalesce(${data.name ?? null},name),
        manufacturer=CASE WHEN ${data.manufacturer!==undefined} THEN ${data.manufacturer ?? null} ELSE manufacturer END,
        model=CASE WHEN ${data.model!==undefined} THEN ${data.model ?? null} ELSE model END,
        serial_number=CASE WHEN ${data.serialNumber!==undefined} THEN ${data.serialNumber ?? null} ELSE serial_number END,
        expected_interval_sec=${interval},offline_timeout_sec=${offline},simulation_enabled=coalesce(${data.simulationEnabled ?? null},simulation_enabled),
        config_revision=config_revision+1,updated_at=now() WHERE id=${deviceId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','device',deviceId,{deviceId});
      const live=await row(sql`SELECT device_id,connectivity,operating_state,last_received_at,last_event_at,revision,now() AS as_of,
        coalesce((SELECT jsonb_agg(value ORDER BY key) FROM jsonb_each(latest_values_json)),'[]') AS values
        FROM device_live_state WHERE device_id=${deviceId}`,tx);
      const sensors=await sql<Row>`SELECT * FROM sensors WHERE device_id=${deviceId} ORDER BY metric_key`.execute(tx);
      const liveState=camel(live);
      return response({...camel(item),connectivity:liveState.connectivity,operatingState:liveState.operatingState,
        lastReceivedAt:liveState.lastReceivedAt,lastEventAt:liveState.lastEventAt,liveState,sensors:sensors.rows.map(camel)});
    });
  }

  @Delete('devices/:deviceId')
  @HttpCode(204)
  async archiveDevice(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Query() query:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const deviceId=id(device);
    const requested=parse(revision,query);
    await db.transaction().execute(async tx=>{
      await lockDevice(tx,factoryId,deviceId);
      const current=await row(sql`SELECT config_revision FROM devices WHERE id=${deviceId}`,tx);
      checkVersion(Number(current.config_revision),requested.expectedRevision);
      const blockers=await sql`
        SELECT 1 FROM alerts WHERE device_id=${deviceId} AND state IN ('OPEN','ACKNOWLEDGED')
        UNION ALL SELECT 1 FROM incidents WHERE device_id=${deviceId} AND state<>'RESOLVED'
        UNION ALL SELECT 1 FROM work_orders WHERE device_id=${deviceId} AND state NOT IN ('COMPLETED','CANCELLED')
        UNION ALL SELECT 1 FROM maintenance_plans WHERE device_id=${deviceId} AND enabled AND archived_at IS NULL
        UNION ALL SELECT 1 FROM simulator_scenarios WHERE device_id=${deviceId} AND state IN ('QUEUED','RUNNING')
        LIMIT 1
      `.execute(tx);
      if(blockers.rows.length)throw conflict('DEVICE_HAS_ACTIVE_DEPENDENCIES','Resolve alerts and incidents, finish orders, disable schedules and stop scenarios before archiving.');
      await sql`UPDATE alert_rules SET enabled=false,revision=revision+1,updated_at=now() WHERE device_id=${deviceId} AND enabled`.execute(tx);
      await sql`UPDATE sensors SET enabled=false,updated_at=now() WHERE device_id=${deviceId} AND enabled`.execute(tx);
      await sql`UPDATE devices SET archived_at=now(),simulation_enabled=false,config_revision=config_revision+1,updated_at=now()
        WHERE id=${deviceId}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','device',deviceId,{deviceId,archived:true});
    });
  }

  @Post('devices/:deviceId/sensors')
  async addSensor(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const deviceId=id(device);const data=parse(sensorInput,body);
    return db.transaction().execute(async tx=>{
      await lockDevice(tx,factoryId,deviceId);
      const counts=await stateCount(tx,deviceId);
      if(Number(counts.total)>=32||(data.enabled&&Number(counts.enabled)>=16))throw conflict('SENSOR_LIMIT','The sensor limit has been reached.');
      const sensor=await insertSensor(tx,factoryId,deviceId,data);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','sensor',String(sensor.id),{deviceId});
      return response(camel(sensor));
    });
  }

  @Patch('devices/:deviceId/sensors/:sensorId')
  async editSensor(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Param('sensorId') sensor:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const [deviceId,sensorId]=[id(device),id(sensor)];
    const data=parse(sensorInput.pick({displayName:true,minValid:true,maxValid:true,precision:true}).partial().extend({enabled:z.boolean().optional()}),body);
    return db.transaction().execute(async tx=>{
      await lockDevice(tx,factoryId,deviceId);
      const current=await row(sql`SELECT * FROM sensors WHERE id=${sensorId} AND device_id=${deviceId} FOR UPDATE`,tx);
      const min=data.minValid ?? Number(current.min_valid),max=data.maxValid ?? Number(current.max_valid);
      sensorRange(min,max);
      const counts=await stateCount(tx,deviceId);
      if(data.enabled===false&&current.enabled&&Number(counts.enabled)===1)throw conflict('LAST_SENSOR','At least one enabled sensor is required.');
      if(data.enabled===true&&!current.enabled&&Number(counts.enabled)>=16)throw conflict('SENSOR_LIMIT','Disable another sensor first.');
      const rules=await sql`SELECT 1 FROM alert_rules WHERE sensor_id=${sensorId} AND enabled AND archived_at IS NULL
        AND (${data.enabled===false} OR threshold<${min} OR threshold>${max} OR clear_threshold<${min} OR clear_threshold>${max}) LIMIT 1`.execute(tx);
      if(rules.rows.length)throw conflict('RULE_CONFIG_CONFLICT','Update or disable the affected rule first.');
      const result=await row(sql`UPDATE sensors SET display_name=coalesce(${data.displayName ?? null},display_name),min_valid=${min},
        max_valid=${max},precision=coalesce(${data.precision ?? null},precision),enabled=coalesce(${data.enabled ?? null},enabled),updated_at=now()
        WHERE id=${sensorId} RETURNING *`,tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','sensor',sensorId,{deviceId});
      return response(camel(result));
    });
  }

  @Get('rules')
  async allRules(@Req() req:Request,@Param('factoryId') raw:string,@Query() query:unknown){
    const {factoryId}=await scope(req,raw);
    const q=parse(z.strictObject({...paging,includeArchived:boolQuery.optional(),deviceId:z.uuid().optional(),kind:ruleKind.optional(),
      severity:severity.optional(),enabled:boolQuery.optional()}),query);
    if(q.deviceId)await scopedDevice(factoryId,q.deviceId);
    return readPage(sql`${ruleSelect} WHERE r.factory_id=${factoryId} AND (${q.includeArchived ?? false} OR r.archived_at IS NULL)
      AND (${q.deviceId ?? null}::uuid IS NULL OR r.device_id=${q.deviceId ?? null})
      AND (${q.kind ?? null}::rule_kind IS NULL OR r.kind=${q.kind ?? null}::rule_kind)
      AND (${q.severity ?? null}::severity IS NULL OR r.severity=${q.severity ?? null}::severity)
      AND (${q.enabled ?? null}::boolean IS NULL OR r.enabled=${q.enabled ?? null})`,sql`name,id`,q);
  }

  @Get('devices/:deviceId/rules')
  async deviceRules(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Query() query:unknown){
    const {factoryId}=await scope(req,raw);const deviceId=id(device);
    await scopedDevice(factoryId,deviceId);
    const q=parse(z.strictObject({...paging,includeArchived:boolQuery.optional()}),query);
    return readPage(sql`${ruleSelect} WHERE r.factory_id=${factoryId} AND r.device_id=${deviceId}
      AND (${q.includeArchived ?? false} OR r.archived_at IS NULL)`,sql`name,id`,q);
  }

  @Get('devices/:deviceId/rules/:ruleId')
  async rule(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Param('ruleId') rule:string){
    const {factoryId}=await scope(req,raw);
    return response(camel(await row(sql`${ruleSelect} WHERE r.factory_id=${factoryId} AND r.device_id=${id(device)} AND r.id=${id(rule)}`)));
  }

  @Post('devices/:deviceId/rules')
  async createRule(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const deviceId=id(device);
    const input=parse(z.strictObject({...mutableRule,kind:ruleKind,sensorId:z.uuid().optional()}),body);
    return db.transaction().execute(async tx=>{
      await lockDevice(tx,factoryId,deviceId);
      if(input.kind==='THRESHOLD'){
        if(!input.sensorId||!input.comparator||input.threshold===undefined||input.clearThreshold===undefined)throw invalid('Threshold rules require sensor, comparator and thresholds.');
        await ruleBounds(tx,deviceId,input.sensorId,input.threshold,input.clearThreshold,input.comparator,input.enabled ?? true);
      }else if(input.sensorId||input.comparator||input.threshold!==undefined||input.clearThreshold!==undefined||
        (input.triggerCount ?? 1)!==1||(input.clearCount ?? 1)!==1)throw invalid('Offline rules do not use a sensor, thresholds or streak counts.');
      const rule=await row(sql`INSERT INTO alert_rules(factory_id,device_id,sensor_id,kind,name,comparator,threshold,clear_threshold,
        trigger_count,clear_count,severity,enabled) VALUES(${factoryId},${deviceId},${input.sensorId ?? null},${input.kind}::rule_kind,
          ${input.name},${input.comparator ?? null}::rule_comparator,${input.threshold ?? null},${input.clearThreshold ?? null},
          ${input.triggerCount ?? (input.kind==='OFFLINE'?1:3)},${input.clearCount ?? (input.kind==='OFFLINE'?1:3)},${input.severity}::severity,${input.enabled ?? true})
        RETURNING *`,tx);
      await sql`INSERT INTO rule_states(factory_id,device_id,rule_id) VALUES(${factoryId},${deviceId},${rule.id})`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','rule',String(rule.id),{deviceId});
      return response({...camel(rule),activeAlertId:null});
    });
  }

  @Patch('devices/:deviceId/rules/:ruleId')
  async editRule(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Param('ruleId') rule:string,@Body() body:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const [deviceId,ruleId]=[id(device),id(rule)];
    const data=parse(z.strictObject(mutableRule).partial().extend({expectedRevision:expectedVersion}),body);
    return db.transaction().execute(async tx=>{
      const current=await lockedRule(tx,factoryId,deviceId,ruleId,data.expectedRevision);
      const enabled=data.enabled ?? Boolean(current.enabled);
      if(current.kind==='THRESHOLD'){
        await ruleBounds(tx,deviceId,String(current.sensor_id),data.threshold ?? Number(current.threshold),
          data.clearThreshold ?? Number(current.clear_threshold),data.comparator ?? current.comparator as 'GT'|'LT',enabled);
      }else if(data.comparator||data.threshold!==undefined||data.clearThreshold!==undefined||data.triggerCount!==undefined||data.clearCount!==undefined){
        throw invalid('Offline rules do not use thresholds or streak counts.');
      }
      const result=await row(sql`UPDATE alert_rules SET name=coalesce(${data.name ?? null},name),enabled=${enabled},revision=revision+1,updated_at=now(),
        comparator=coalesce(${data.comparator ?? null}::rule_comparator,comparator),threshold=coalesce(${data.threshold ?? null},threshold),
        clear_threshold=coalesce(${data.clearThreshold ?? null},clear_threshold),trigger_count=coalesce(${data.triggerCount ?? null},trigger_count),
        clear_count=coalesce(${data.clearCount ?? null},clear_count),severity=coalesce(${data.severity ?? null}::severity,severity) WHERE id=${ruleId} RETURNING *`,tx);
      await sql`UPDATE rule_states SET breach_streak=0,clear_streak=0,first_breach_at=NULL,last_message_id=NULL,last_evaluated_at=NULL,
        revision=revision+1,updated_at=now() WHERE rule_id=${ruleId}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','rule',ruleId,{deviceId});
      return response({...camel(result),activeAlertId:null});
    });
  }

  @Delete('devices/:deviceId/rules/:ruleId')
  @HttpCode(204)
  async archiveRule(@Req() req:Request,@Param('factoryId') raw:string,@Param('deviceId') device:string,@Param('ruleId') rule:string,@Query() query:unknown){
    const {factoryId,actor}=await scope(req,raw,true);const [deviceId,ruleId]=[id(device),id(rule)];
    const requested=parse(revision,query);
    await db.transaction().execute(async tx=>{
      await lockedRule(tx,factoryId,deviceId,ruleId,requested.expectedRevision);
      await sql`UPDATE alert_rules SET enabled=false,archived_at=now(),revision=revision+1,updated_at=now() WHERE id=${ruleId}`.execute(tx);
      await recordChange(tx,req,actor,factoryId,'device.config_changed','rule',ruleId,{deviceId,archived:true});
    });
  }
}
