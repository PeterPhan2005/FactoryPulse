import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { connect as mqttConnect } from 'mqtt';
import pg from 'pg';
import supertest from 'supertest';
import { io } from 'socket.io-client';

const run = promisify(execFile);
const { TEST_DATABASE_URL: database, TEST_MQTT_URL: broker, TEST_WEB_ORIGIN: origin,
  TEST_MAILPIT_ORIGIN: mail, FACTORYPULSE_TEST_PROJECT: project } = process.env;
if (!database || !broker || !origin || !mail || !/^fpverify-\d+$/.test(project ?? '')
  || new URL(database).pathname !== '/factorypulse_test') {
  throw new Error('Integration tests require the isolated Compose fixture from npm run verify.');
}
const http = supertest(origin);
const pool = new pg.Pool({ connectionString: database, statement_timeout: 5000 });
const shortcuts = ['api','ingestion','simulator','worker'];
const compose = (...args) => run('docker',['compose','-p',project,'-f','docker-compose.yml','-f','compose.test.yml',...args]);
const topic = device => 'factorypulse/v1/devices/' + device + '/telemetry';

async function until(check,timeout=15000){
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){
    const result=await check();
    if(result)return result;
    await delay(600);
  }
  throw new Error('Condition did not become true before the deadline.');
}
function storedCookies(response){
  return Object.fromEntries((response.headers['set-cookie']??[]).map(cookie=>{
    const [name,value]=cookie.split(';')[0].split('=',2);
    return [name,value];
  }));
}
function send(method,path,{session,body,key,expected=200}={}){
  let req=http[method]('/api/v1'+path);
  if(session)req=req.set('Cookie',Object.entries(session.cookies).map(entry=>entry.join('=')).join('; '));
  if(method!=='get')req=req.set('Origin',origin).set('X-CSRF-Token',session?.cookies.fp_csrf??'');
  if(key)req=req.set('Idempotency-Key',key);
  if(body!==undefined)req=req.send(body);
  return req.expect(expected);
}
async function login(user){
  const csrf=await send('get','/auth/csrf');
  const response=await send('post','/auth/login',{session:{cookies:storedCookies(csrf)},
    body:{email:user+'@factorypulse.demo',password:'FactoryPulseDemo!2026'}});
  return {cookies:storedCookies(response),...response.body.data};
}
const data=async(...args)=>(await send(...args)).body.data;
const query=async (text,params=[]) => (await pool.query(text,params)).rows;
const readCount=async id=>Number((await query('SELECT count(*) n FROM telemetry_readings WHERE message_id=$1',[id]))[0].n);
const managerKey=()=>randomUUID();
const socketSubscribed=(socket,factoryId)=>new Promise((resolve,reject)=>{
  socket.timeout(3000).emit('factory:subscribe',{factoryId},(error,result)=>error?reject(error):resolve(result));
});
let manager,tech,other,operator,admin;
let F,device,client,northDevice,boot=randomUUID(),seq=0;
const makePacket=(temp=65,extra={})=>({
  schemaVersion:1,messageId:randomUUID(),bootId:boot,deviceKey:device.deviceKey,seq:++seq,observedAt:new Date().toISOString(),
  operatingState:'RUNNING',metrics:{temperature_c:temp},...extra,
});
const publish=(packet,path=topic(packet.deviceKey),options={})=>
  client.publishAsync(path,JSON.stringify(packet),{qos:1,retain:false,...options});

beforeAll(async()=>{
  [manager,tech,other,operator,admin]=await Promise.all(['manager','tech','other','operator','admin'].map(login));
  F='/factories/'+manager.factories[0].id;
  const lines=await data('get',F+'/lines',{session:manager});
  const equipment=await data('get',F+'/devices',{session:manager});
  northDevice=equipment.find(row=>row.simulationEnabled);
  device=await data('post',F+'/devices',{session:manager,expected:201,body:{
    name:'Integration motor',deviceKey:'integration-motor',lineId:lines[0].id,equipmentType:'MOTOR',expectedIntervalSec:5,offlineTimeoutSec:600,
    sensors:[{metricKey:'temperature_c',displayName:'Temperature',unit:'°C',minValid:-20,maxValid:150,precision:2}],
  }});
  client=mqttConnect(broker,{protocolVersion:4,username:'test-publisher',password:'demo-factorypulse-test-publisher',reconnectPeriod:1000});
  client.on('error',()=>{});
  await until(()=>client.connected);
},30000);
afterAll(async()=>{if(client)await client.endAsync(true);await pool.end();});

describe('FactoryPulse candidate images',()=>{
  test('runs real PostgreSQL with a hypertable, private service scope and OpenAPI',async()=>{
    const tables=await query("SELECT hypertable_name,num_chunks FROM timescaledb_information.hypertables WHERE hypertable_name='telemetry_readings'");
    expect(Number(tables[0].num_chunks)).toBeGreaterThan(0);
    expect(await query('SELECT * FROM telemetry_messages WHERE device_id=$1 LIMIT 1',[northDevice.id])).not.toHaveLength(0);
    expect((await compose('ps','--services','--status','running')).stdout.split(/\s+/)).toEqual(expect.arrayContaining(shortcuts));
    await http.get('/internal/v1/simulator/config').expect(404);
    const internal = await compose('exec','-T','api','node','-e',
      "fetch('http://127.0.0.1:3000/internal/v1/simulator/config',{headers:{Authorization:'Bearer invalid'}}).then(r=>console.log(r.status))");
    expect(internal.stdout.trim()).toBe('401');
    const crossOrigin = await http.post('/api/v1/auth/login').set('Origin','http://localhost:14000')
      .send({email:'viewer@factorypulse.demo',password:'unused'}).expect(403);
    expect(crossOrigin.body.error.code).toBe('ORIGIN_REJECTED');
    await send('get',F+'/devices',{session:other,expected:404});
    await send('post',F+'/incidents',{session:tech,expected:403,body:{}});
    await http.get('/api/docs-json').expect(200).expect(res=>expect(res.body.paths['/api/v1/factories/{factoryId}/dashboard/overview']).toBeDefined());
  });

  test('rotates refresh tokens, detects reuse, and preserves the last administrator',async()=>{
    const rotated=await send('post','/auth/refresh',{session:other,body:{}});
    const rotatedSession={cookies:storedCookies(rotated)};
    expect(rotatedSession.cookies.fp_refresh).not.toEqual(other.cookies.fp_refresh);
    await send('get','/auth/me',{session:rotatedSession});
    await send('post','/auth/refresh',{session:other,body:{},expected:401});
    await send('get','/auth/me',{session:rotatedSession,expected:401});
    const failed=await send('patch','/admin/users/'+admin.user.id,{session:admin,expected:409,body:{disabled:true}});
    expect(failed.body.error.code).toBe('LAST_ADMIN');
  });

  test('stores QoS 1, deduplicates identity, and keeps late and old boot packets out of live state',async()=>{
    const first=makePacket(64);
    await publish(first);
    await until(async()=>await readCount(first.messageId)===1);
    await publish(first);
    await publish({...first,metrics:{temperature_c:99}});
    const held=makePacket(96);
    const forward=makePacket(65);
    await publish(forward);
    await publish(held);
    await until(async()=>await readCount(held.messageId)===1);
    expect((await query('SELECT quality FROM telemetry_readings WHERE message_id=$1',[held.messageId]))[0].quality).toBe('LATE');
    expect(await readCount(first.messageId)).toBe(1);
    expect((await data('get',F+'/devices/'+device.id+'/live',{session:manager})).values[0].value).toBe(65);
    const former=boot;
    boot=randomUUID();
    await delay(5);
    const restart=makePacket(66);
    await publish(restart);
    await until(async()=>await readCount(restart.messageId)===1);
    await delay(5);
    const zombie=makePacket(100,{bootId:former});
    await publish(zombie);
    await until(async()=>await readCount(zombie.messageId)===1);
    expect((await query('SELECT disposition FROM telemetry_messages WHERE message_id=$1',[zombie.messageId]))[0].disposition).toBe('LATE');
    const unknown=makePacket(80,{extra:true});
    const wrong=makePacket(80);
    const outOfRange=makePacket(500);
    await publish(unknown);
    await publish(wrong,topic('mismatch-motor'));
    await publish(outOfRange);
    const barrier=makePacket();
    await publish(barrier);
    await until(async()=>await readCount(barrier.messageId)===1);
    for(const packet of [unknown,wrong,outOfRange])expect(await readCount(packet.messageId)).toBe(0);
  },30000);

  test('broker rejects anonymous and retained telemetry and enforces a read-only ingestor ACL',async()=>{
    const clients=[];
    const setup=(options)=>{
      const connection=mqttConnect(broker,{protocolVersion:4,reconnectPeriod:0,connectTimeout:2500,...options});
      connection.on('error',()=>{});
      clients.push(connection);
      return connection;
    };
    try{
      const anonymous=setup({clientId:'factorypulse-test-anonymous'});
      let denied=false;
      anonymous.on('error',()=>{denied=true;});
      await until(()=>denied);
      const readOnly=setup({username:'ingestor',password:'demo-factorypulse-ingestor-local'});
      await until(()=>readOnly.connected);
      const write=makePacket(70);
      await readOnly.publishAsync(topic(write.deviceKey),JSON.stringify(write),{qos:1});
      const retentionProbe=setup({username:'test-publisher',password:'demo-factorypulse-test-publisher'});
      await until(()=>retentionProbe.connected);
      let disconnected=false;
      retentionProbe.once('close',()=>{disconnected=true;});
      const retained=makePacket(70);
      void retentionProbe.publishAsync(topic(retained.deviceKey),JSON.stringify(retained),{qos:1,retain:true}).catch(()=>{});
      await until(()=>disconnected);
      const barrier=makePacket(66);
      await publish(barrier);
      await until(async()=>await readCount(barrier.messageId)===1);
      expect(await readCount(write.messageId)).toBe(0);
      expect(await readCount(retained.messageId)).toBe(0);
    } finally { await Promise.all(clients.map(connection=>connection.endAsync(true))); }
  },20000);

  test('evaluates hysteresis, sends scoped hints and email, and guards corrective workflow',async()=>{
    const rule=await data('post',F+'/devices/'+device.id+'/rules',{session:manager,expected:201,body:{
      kind:'THRESHOLD',name:'Integration temperature',sensorId:device.sensors[0].id,comparator:'GT',
      threshold:80,clearThreshold:75,triggerCount:2,clearCount:2,severity:'CRITICAL',
    }});
    const socket=io(origin,{transports:['websocket'],extraHeaders:{Origin:origin,Cookie:Object.entries(operator.cookies).map(e=>e.join('=')).join('; ')}});
    try{
      await until(()=>socket.connected,6000);
      expect(await socketSubscribed(socket,manager.factories[0].id)).toEqual({ok:true});
      const south=admin.factories.find(factory=>factory.code==='SOUTH');
      expect(await socketSubscribed(socket,south.id)).toEqual({ok:false,code:'NOT_FOUND'});
      let hint;
      socket.on('factory:invalidate',event=>{if(event.type==='alert.triggered.v1'&&event.deviceId===device.id)hint=event;});
      const first=makePacket(90);
      await publish(first);
      await until(async()=>await readCount(first.messageId)===1);
      expect(await data('get',F+'/alerts?deviceId='+device.id,{session:manager})).toHaveLength(0);
      await publish(makePacket(98));
      const path=F+'/alerts?deviceId='+device.id;
      const alert=await until(async()=>(await data('get',path,{session:manager}))[0]);
      expect(alert.ruleId).toBe(rule.id);
      expect(alert.firstBreachAt).toBe(first.observedAt);
      await until(()=>hint?.entityId===alert.id,8000);
      await until(async()=>{
        const response=await fetch(mail+'/api/v1/messages');
        const payload=await response.json();
        return payload.messages.some(message=>message.Subject==='Critical simulated alert');
      },12000);
      await data('post',F+'/alerts/'+alert.id+'/acknowledge',{session:operator,body:{expectedRevision:alert.revision}});
      const incidentPath=F+'/incidents/'+alert.incidentId;
      const incident=await data('get',incidentPath,{session:manager});
      const ack=await data('post',incidentPath+'/acknowledge',{session:operator,body:{expectedVersion:incident.version}});
      const orderInput={incidentId:incident.id,title:'Integration corrective order',assigneeUserId:tech.user.id};
      const key=managerKey();
      const order=await data('post',F+'/work-orders',{session:manager,key,expected:201,body:orderInput});
      const replay=await data('post',F+'/work-orders',{session:manager,key,expected:201,
        body:{assigneeUserId:tech.user.id,title:orderInput.title,incidentId:incident.id}});
      expect(replay.id).toBe(order.id);
      await send('post',F+'/work-orders',{session:manager,key,expected:409,body:{...orderInput,title:'Changed title'}});
      await send('post',F+'/work-orders/'+order.id+'/start',{session:manager,expected:403,body:{expectedVersion:order.version}});
      const started=await data('post',F+'/work-orders/'+order.id+'/start',{session:tech,body:{expectedVersion:order.version}});
      const blocked=await send('post',incidentPath+'/resolve',{session:manager,expected:409,
        body:{expectedVersion:ack.version,resolutionNote:'Resolve after recovery and repair.'}});
      expect(blocked.body.error.details).toEqual({activeAlertCount:1,nonterminalOrderCount:1});
      const complete=await data('post',F+'/work-orders/'+order.id+'/complete',{session:tech,
        body:{expectedVersion:started.version,completionNote:'Simulated repair completed.'}});
      expect(complete.state).toBe('COMPLETED');
      await publish(makePacket(75));
      await publish(makePacket(76));
      await publish(makePacket(74));
      await publish(makePacket(74));
      await until(async()=>(await data('get',F+'/alerts/'+alert.id,{session:manager})).state==='CLEARED');
      const resolved=await data('post',incidentPath+'/resolve',{session:manager,
        body:{expectedVersion:ack.version,resolutionNote:'Simulated readings recovered and repair verified.'}});
      expect(resolved.state).toBe('RESOLVED');
    }finally{socket.disconnect();}
  },45000);

  test('serves chart gaps and separate maintenance and reliability reports from TimescaleDB',async()=>{
    const end=new Date();
    const from=new Date(end.getTime()-3600000);
    const q=new URLSearchParams({from:from.toISOString(),to:end.toISOString()});
    const telemetry=await data('get',F+'/devices/'+device.id+'/telemetry?'+q+'&metrics=temperature_c&bucket=1m',{session:manager});
    expect(telemetry.series[0].points.some(item=>item.count===0&&item.avg===null)).toBe(true);
    expect(telemetry.series[0].points.some(item=>item.count>0&&typeof item.avg==='number')).toBe(true);
    const observed=await data('get',F+'/reports/availability?'+q,{session:manager});
    const t=observed.totals;
    expect(t.monitoredMs).toBe(t.runningMs+t.stoppedMs+t.maintenanceMs+t.offlineMs+t.unknownMs);
    const reliability=await data('get',F+'/reports/reliability?'+q,{session:manager});
    expect(reliability.mttrSampleCount).toBeGreaterThan(0);
    const maintenance=await data('get',F+'/reports/maintenance?'+q,{session:manager});
    expect(maintenance.completed).toBeGreaterThan(0);
  });

  test('generates a due preventive occurrence once with the factory-local due date',async()=>{
    const today=(await query("SELECT (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today"))[0].today;
    const plan=await data('post',F+'/maintenance-plans',{session:manager,expected:201,body:{
      deviceId:device.id,name:'Integration service',instructions:'Inspect the simulated motor.',
      nextDueDate:today,intervalDays:7,leadDays:0,defaultAssigneeUserId:tech.user.id,
    }});
    const occurrence=await until(async()=>(await data('get',F+'/maintenance-plans/'+plan.id+'/occurrences',{session:manager}))[0]);
    expect(occurrence.dueDate).toBe(today);
    const order=await data('get',F+'/work-orders/'+occurrence.workOrderId,{session:manager});
    expect(order.dueAt).toBe(today+'T16:59:59.999Z');
    expect(order.source).toBe('PREVENTIVE');
    expect(await query('SELECT id FROM maintenance_occurrences WHERE plan_id=$1',[plan.id])).toHaveLength(1);
  },20000);

  test('keeps notifications durable during Redis outage and republishes when Redis returns',async()=>{
    let event;
    await compose('pause','redis');
    try {
      await publish(makePacket(95));
      await publish(makePacket(95));
      event=await until(async()=>(await query(`
        SELECT e.id,e.published_at FROM outbox_events e JOIN alerts a ON a.id=e.aggregate_id
        WHERE e.type='alert.triggered.v1' AND a.device_id=$1 AND a.state='OPEN'
        ORDER BY e.occurred_at DESC LIMIT 1
      `,[device.id]))[0]);
      expect(event.published_at).toBeNull();
      await until(async()=>(await query('SELECT 1 FROM notifications WHERE event_id=$1',[event.id])).length>=2);
    } finally { await compose('unpause','redis'); }
    await until(async()=>(await query('SELECT published_at FROM outbox_events WHERE id=$1',[event.id]))[0].published_at,25000);
    expect(await query('SELECT recipient_user_id FROM notifications WHERE event_id=$1 GROUP BY recipient_user_id HAVING count(*)>1',[event.id])).toHaveLength(0);
    await publish(makePacket(70));
    await publish(makePacket(70));
  },45000);

  test('keeps the Mosquitto persistent session across broker restart and ingests queued telemetry',async()=>{
    await compose('stop','ingestion');
    try {
      const sample=makePacket(65);
      await publish(sample);
      expect(await readCount(sample.messageId)).toBe(0);
      await compose('restart','mosquitto');
      await until(()=>client.connected);
      await compose('start','ingestion');
      await until(async()=>await readCount(sample.messageId)===1,25000);
      const logs=await compose('logs','--no-color','--tail=40','ingestion');
      expect(logs.stdout).toContain('"sessionPresent":true');
    } finally { await compose('start','ingestion'); }
  },60000);

  test('runs an actual offline scenario and clears its alert on fresh MQTT recovery',async()=>{
    const rows=await data('get',F+'/devices?simulationEnabled=true',{session:manager});
    const target=rows.find(item=>item.deviceKey==='north-l4-m03');
    const current=await data('get',F+'/devices/'+target.id+'/live',{session:manager});
    expect(current.connectivity).toBe('ONLINE');
    const path=F+'/devices/'+target.id+'/simulator/scenarios';
    const queued=await data('post',path,{session:manager,expected:201,key:managerKey(),body:{type:'OFFLINE',durationSec:22}});
    expect(queued.state).toBe('QUEUED');
    const offline=await until(async()=>{
      const alerts=await data('get',F+'/alerts?deviceId='+target.id,{session:manager});
      return alerts.find(alert=>alert.ruleSnapshot.kind==='OFFLINE');
    },24000);
    const status=await data('get',F+'/devices/'+target.id+'/live',{session:manager});
    expect(status.connectivity).toBe('OFFLINE');
    await until(async()=>(await data('get',path+'/'+queued.id,{session:manager})).state==='COMPLETED',18000);
    await until(async()=>(await data('get',F+'/alerts/'+offline.id,{session:manager})).clearReason==='DEVICE_RECONNECTED',12000);
  },60000);

  test('runs duplicate and out-of-order scenarios through the real simulator publisher',async()=>{
    const available=await data('get',F+'/devices?simulationEnabled=true',{session:manager});
    const selected=available.find(item=>item.deviceKey==='north-l3-m03');
    const path=F+'/devices/'+selected.id+'/simulator/scenarios';
    const duplicateCount=async()=>{
      const result=await compose('exec','-T','ingestion','node','-e',
        "fetch('http://127.0.0.1:9101/metrics').then(r=>r.text()).then(t=>console.log(t))");
      return Number(result.stdout.match(/factorypulse_mqtt_messages_total\{outcome="duplicate"\} (\d+)/)?.[1]??0);
    };
    const before=await duplicateCount();
    const duplicate=await data('post',path,{session:manager,key:managerKey(),expected:201,body:{type:'DUPLICATE',durationSec:11}});
    await until(async()=>await duplicateCount()>before,18000);
    await until(async()=>(await data('get',path+'/'+duplicate.id,{session:manager})).state==='COMPLETED',16000);
    const order=await data('post',path,{session:manager,key:managerKey(),expected:201,body:{type:'OUT_OF_ORDER',durationSec:15}});
    const late=await until(async()=>(await query(
      "SELECT message_id FROM telemetry_messages WHERE device_id=$1 AND disposition='LATE' AND received_at >=$2 LIMIT 1",
      [selected.id,order.requestedAt]))[0],18000);
    expect(await readCount(late.message_id)).toBe(4);
    const current=await data('get',path+'/'+order.id,{session:manager});
    if(current.state==='RUNNING')await send('post',path+'/'+order.id+'/stop',{session:manager,body:{expectedVersion:current.version}});
  },50000);

  test('fails an expired simulation lease and allows a restarted simulator to regain readiness',async()=>{
    const available=await data('get',F+'/devices?simulationEnabled=true',{session:manager});
    const selected=available.find(item=>item.deviceKey==='north-l2-m03');
    const path=F+'/devices/'+selected.id+'/simulator/scenarios';
    const queued=await data('post',path,{session:manager,key:managerKey(),expected:201,body:{type:'NORMAL',durationSec:60}});
    const detail=path+'/'+queued.id;
    await until(async()=>(await data('get',detail,{session:manager})).state==='RUNNING');
    await compose('stop','-t','4','simulator');
    try{
      const failed=await until(async()=>{
        const scenario=await data('get',detail,{session:manager});
        return scenario.state==='FAILED'?scenario:undefined;
      },25000);
      expect(failed.failureReason).toBe('Simulator lease expired');
    }finally{await compose('start','simulator');}
    await until(async()=>(await data('get',F+'/simulator/status',{session:manager})).connected,20000);
  },60000);

  test('drops an expired test chunk without deleting recent readings',async()=>{
    const historical=randomUUID();
    await query(`INSERT INTO telemetry_readings(observed_at,factory_id,device_id,sensor_id,message_id,received_at,value,quality)
      VALUES(now()-INTERVAL '45 days',$1,$2,$3,$4,now()-INTERVAL '45 days',55,'GOOD')`,
      [manager.factories[0].id,device.id,device.sensors[0].id,historical]);
    expect(await readCount(historical)).toBe(1);
    const dropped=await query("SELECT drop_chunks('telemetry_readings',older_than=>INTERVAL '30 days')");
    expect(dropped.length).toBeGreaterThan(0);
    expect(await readCount(historical)).toBe(0);
    expect((await query('SELECT 1 FROM telemetry_readings WHERE device_id=$1 LIMIT 1',[device.id])).length).toBe(1);
  });

  test('recovers the pending QoS 1 packet after a database outage',async()=>{
    await compose('pause','timescale');
    const sample=makePacket(65);
    try{
      await publish(sample);
      const logged=await until(async()=>{
        const {stdout}=await compose('logs','--no-color','--tail=40','ingestion');
        return stdout.split('\n').find(line=>line.includes('ingestion.retry_without_ack')&&line.includes('packetId'));
      },25000);
      expect(logged).toMatch(/"packetId":\d+/);
    }finally{await compose('unpause','timescale');}
    await until(async()=>await readCount(sample.messageId)===1,25000);
    expect((await query('SELECT disposition FROM telemetry_messages WHERE message_id=$1',[sample.messageId]))[0]).toBeDefined();
  },60000);
});
