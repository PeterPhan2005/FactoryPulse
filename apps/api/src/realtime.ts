import type { Server as HttpServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Server } from 'socket.io';
import { z } from 'zod';
import { verifyAccess } from './auth.js';
import { appOrigin, factoryScope, redis } from './context.js';

const subscription = z.strictObject({factoryId:z.uuid()});
const telemetry = z.object({ factoryId:z.uuid(),deviceId:z.uuid(),revision:z.int().positive(),observedAt:z.iso.datetime() });
const event = z.object({ factoryId:z.uuid(),eventId:z.uuid(),type:z.string().max(100),entityType:z.string().max(100),
  entityId:z.uuid(),deviceId:z.uuid().optional(),occurredAt:z.iso.datetime() });

function access(req: IncomingMessage) {
  return req.headers.cookie?.split(';').map(part=>part.trim()).find(part=>part.startsWith('fp_access='))?.slice('fp_access='.length);
}

export function startRealtime(server: HttpServer) {
  const io=new Server(server,{ maxHttpBufferSize:4096, serveClient:false, allowRequest:(req,callback)=>{
    const safeOrigin=req.headers.origin===appOrigin || (req.headers.origin===undefined && req.headers['sec-fetch-site']==='same-origin');
    callback(null,safeOrigin);
  } });
  const subscriber=redis.duplicate();
  subscriber.on('error',()=>{});
  io.use((socket,next)=>{
    void verifyAccess(access(socket.request)).then(()=>next(),()=>next(new Error('UNAUTHENTICATED')));
  });
  io.on('connection',socket=>{
    socket.on('factory:subscribe',async(input:unknown,reply?: (result:{ok:boolean;code?:string})=>void)=>{
      const send=typeof reply==='function'?reply:()=>{};
      const requested=subscription.safeParse(input);
      if (!requested.success) return send({ok:false,code:'VALIDATION_ERROR'});
      try {
        const actor=await verifyAccess(access(socket.request));
        await factoryScope(actor,requested.data.factoryId);
        for (const room of socket.rooms) if (room!==socket.id) await socket.leave(room);
        socket.data.factoryId=requested.data.factoryId;
        await socket.join('factory:'+requested.data.factoryId);
        await socket.join('user:'+actor.id+':factory:'+requested.data.factoryId);
        send({ok:true});
      } catch {
        send({ok:false,code:'NOT_FOUND'});
      }
    });
  });

  async function forward(raw:string,channel:string) {
    let message:unknown;
    try { message=JSON.parse(raw); } catch { return; }
    const isTelemetry=channel==='factorypulse:telemetry';
    const result=isTelemetry?telemetry.safeParse(message):event.safeParse(message);
    if (!result.success) return;
    const data=result.data;
    const members=await io.in('factory:'+data.factoryId).fetchSockets();
    await Promise.all(members.map(async member=>{
      const local=io.sockets.sockets.get(member.id);
      if (!local || local.data.factoryId!==data.factoryId) return;
      try {
        const actor=await verifyAccess(access(local.request));
        await factoryScope(actor,data.factoryId);
        if (local.data.factoryId===data.factoryId) local.emit(isTelemetry?'telemetry:hint':'factory:invalidate',data);
      } catch { local.disconnect(true); }
    }));
  }

  void subscriber.connect().then(()=>subscriber.subscribe(['factorypulse:domain','factorypulse:telemetry'],(message,channel)=>{
    void forward(message,channel).catch(()=>{});
  })).catch(()=>{});
  return { connections:()=>io.engine.clientsCount, close:async()=>{
    if (subscriber.isOpen) subscriber.destroy();
    await io.close();
  } };
}
