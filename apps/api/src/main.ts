import 'reflect-metadata';
import { Catch, Controller, Get, Module } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Request, Response, NextFunction } from 'express';
import { json } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { Counter, Gauge, Histogram } from 'prom-client';
import { checkDatabase } from '../../../packages/db/src/connection.js';
import { integer, log, serviceHealth, shutdown } from '../../../packages/config/src/runtime.js';
import { AuthController } from './auth.js';
import { ApiError, db, production, redis, response, safeError } from './context.js';
import { IdentityController, InboxController } from './identity.js';
import { ReportsController } from './reports.js';
import { EquipmentController } from './equipment.js';
import { MaintenanceController } from './maintenance.js';
import { enrichOpenApi } from './openapi.js';
import { ReadsController } from './reads.js';
import { startRealtime } from './realtime.js';
import { InternalSimulatorController, SimulatorController } from './simulator.js';
import { WorkflowController } from './workflow.js';

const dbReady=async()=>{
  await checkDatabase(db);
  if (!redis.isReady) return false;
  return await redis.ping() === 'PONG';
};
@Controller('api/v1/health')
class HealthController {
  @Get('live')
  live(){ return response({ status:'ok' }); }
  @Get('ready')
  async ready(){
    if (!await dbReady().catch(()=>false)) throw new ApiError(503,'NOT_READY','A dependency is unavailable.');
    return response({ status:'ready' });
  }
}

@Catch()
class Errors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const res=host.switchToHttp().getResponse<Response>();
    const { status,code,message,details }=safeError(error);
    const requestId=res.getHeader('X-Request-Id');
    if (status>=500 && status!==503) {
      const reason=typeof error==='object' && error && 'code' in error ? error.code : 'unexpected';
      log('api.request_failed',{requestId,reason,status});
    }
    res.status(status).json({error:{code,message,details,requestId}});
  }
}

@Module({ controllers:[AuthController,IdentityController,InboxController,ReportsController,EquipmentController,MaintenanceController,ReadsController,WorkflowController,SimulatorController,InternalSimulatorController,HealthController] })
class Application {}

const app=await NestFactory.create(Application,{logger:false,bodyParser:false});
app.getHttpAdapter().getInstance().set('trust proxy',1);
const security=helmet();
const docsSecurity=helmet({contentSecurityPolicy:false});
const { registry,close:closeHealth }=serviceHealth(integer('HEALTH_PORT',9100,1,65535),dbReady);
const httpRequests=new Counter({name:'factorypulse_http_requests_total',help:'HTTP responses',
  labelNames:['route','method','status_class'],registers:[registry]});
const httpDuration=new Histogram({name:'factorypulse_http_request_duration_seconds',help:'HTTP response duration',
  labelNames:['route','method'],buckets:[.005,.01,.025,.05,.1,.25,.5,1,2,5],registers:[registry]});
const docs=!production && process.env.SWAGGER_ENABLED==='true';
app.use((req:Request,res:Response,next:NextFunction)=>{
  res.setHeader('X-Request-Id',randomUUID());
  res.setHeader('Cache-Control','no-store');
  const start=performance.now();
  res.once('finish',()=>{
    const route=typeof req.route?.path==='string'?req.route.path:'unmatched';
    const method=['GET','HEAD','POST','PATCH','PUT','DELETE','OPTIONS'].includes(req.method)?req.method:'OTHER';
    httpRequests.inc({route,method,status_class:Math.floor(res.statusCode/100)+'xx'});
    httpDuration.observe({route,method},(performance.now()-start)/1000);
  });
  if (docs && /^\/api\/docs(?:\/|-json\b|-yaml\b|$)/.test(req.path)) docsSecurity(req,res,next);
  else security(req,res,next);
});
app.use(json({limit:'64kb',strict:true}));
app.useGlobalFilters(new Errors());
if (docs) {
  const config=new DocumentBuilder().setTitle('FactoryPulse API').setVersion('1.0').addCookieAuth('fp_access',undefined,'accessCookie').addCookieAuth('fp_refresh',undefined,'refreshCookie').build();
  SwaggerModule.setup('api/docs',app,()=>enrichOpenApi(SwaggerModule.createDocument(app,config)),{jsonDocumentUrl:'/api/docs-json'});
}

void redis.connect().catch(()=>log('api.redis_connect_failed'));
const server=await app.listen(integer('PORT',3000,1,65535),'0.0.0.0');
const realtime=startRealtime(server);
new Gauge({name:'factorypulse_websocket_connections',help:'Open Socket.IO connections',registers:[registry],
  collect(){ this.set(realtime.connections()); }});
log('api.listening',{port:integer('PORT',3000,1,65535)});
shutdown(async()=>{
  await realtime.close();
  await Promise.all([app.close(),closeHealth(),db.destroy()]);
  if (redis.isOpen) redis.destroy();
});
