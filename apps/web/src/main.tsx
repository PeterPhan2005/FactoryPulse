import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Navigate, Outlet, Route, Routes, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { io } from 'socket.io-client';
import { Activity, Bell, Boxes, ChartNoAxesCombined, ClipboardList, Cpu, Gauge, Menu, Settings, Shield, TriangleAlert, Wrench } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ApiFailure, cache, get, list, mutate, request } from './client';
import type { Factory, Page, Session } from './client';
import './style.css';

type FactoryContext={factory:Factory;session:Session};
type Live={deviceId:string;connectivity:string;operatingState:string;lastReceivedAt:string|null;values:{metricKey:string;value:number;unit:string;observedAt:string}[]};
type Device={id:string;deviceKey:string;name:string;lineId:string;equipmentType:string;connectivity:string;lastReceivedAt:string|null;
  operatingState:string;activeAlertCount:number;simulationEnabled:boolean;configRevision:number;archivedAt?:string;manufacturer?:string;model?:string;serialNumber?:string;
  expectedIntervalSec:number;offlineTimeoutSec:number;sensors?:Sensor[];liveState?:Live};
type Sensor={id:string;metricKey:string;displayName:string;unit:string;minValid:number;maxValid:number;precision:number;enabled:boolean};
type Rule={id:string;deviceId:string;sensorId?:string;kind:string;name:string;comparator?:string;threshold?:number;clearThreshold?:number;
  triggerCount:number;clearCount:number;severity:string;enabled:boolean;revision:number;activeAlertId?:string};
type Area={id:string;code:string;name:string};
type LineData=Area & {areaId:string};
type PlanOccurrence={id:string;dueDate:string;workOrderId?:string;generatedAt:string;outcome:string;reason?:string};
type NotificationPreferences={emailEnabled:boolean;criticalAlerts:boolean;assignment:boolean;incidentUpdates:boolean;maintenanceDue:boolean};
type Alert={id:string;deviceId:string;incidentId:string;severity:string;state:string;triggeredAt:string;revision:number;triggerValue:number|null;clearedAt?:string;clearReason?:string;lastBreachAt?:string;
  ruleSnapshot:{kind:string;metricKey:string|null;unit:string|null;threshold:number|null;clearThreshold:number|null;triggerCount:number;clearCount:number}};
type Incident={id:string;deviceId:string;number:string;title:string;description:string;severity:string;state:string;source:string;version:number;
  activeAlertCount:number;nonterminalOrderCount:number;openedAt:string;resolutionNote?:string};
type Order={id:string;number:string;title:string;description:string;state:string;deviceId:string;incidentId?:string;priority:string;
  assigneeUserId?:string;allowedActions:string[];version:number;dueAt?:string};
type Member={user?:{id:string;displayName:string};role:string};
type Scenario={id:string;deviceId:string;type:string;state:string;version:number;durationSec:number};
type Plan={id:string;deviceId:string;name:string;instructions:string;nextDueDate:string;leadDays:number;intervalDays:number;enabled:boolean;version:number;defaultAssigneeUserId?:string;archivedAt?:string};
type LineHealth={lineId:string;name:string;online:number;total:number;offline:number;unknown:number;activeAlerts:number};
type Overview={totalDevices:number;onlineDevices:number;offlineDevices:number;unknownDevices:number;criticalAlerts:number;openIncidents:number;
  overdueWorkOrders:number;plannedMaintenanceDue7d:number;asOf:string;byLine:LineHealth[];recentAlerts:Alert[];alertsBySeverity:Record<string,number>};

const context=()=>useOutletContext<FactoryContext>();
const base=(f:Factory)=>'/factories/'+f.id;
const route=(f:Factory,part:string)=>'/f/'+f.code+'/'+part;
const titleCase=(value:string)=>value.toLowerCase().replaceAll('_',' ').replace(/^./,letter=>letter.toUpperCase());
function stamp(value?:string|null,zone='UTC') {
  return value?new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'medium',timeZone:zone}).format(new Date(value)):'—';
}
function useData<T>(path:string,opts:{enabled?:boolean;poll?:number}={}) {
  const {factory}=context();
  return useQuery({queryKey:[factory.id,path],queryFn:({signal})=>get<T>(base(factory)+path,signal),
    enabled:opts.enabled,refetchInterval:opts.poll,refetchIntervalInBackground:false});
}
function useRows<T>(path:string,opts:{enabled?:boolean;poll?:number}={}) {
  const {factory}=context();
  return useQuery({queryKey:[factory.id,path],queryFn:({signal})=>list<T>(base(factory)+path,signal),
    enabled:opts.enabled,refetchInterval:opts.poll,refetchIntervalInBackground:false});
}
function statusError(error:unknown){return error instanceof Error?error.message:typeof error==='string'?error:'Request failed.';}
function Flash({error}:{error:unknown}) {
  if(!error)return null;
  const issues=error instanceof ApiFailure&&Array.isArray(error.details)?error.details as {path?:string[];message?:string}[]:[];
  return <div className="error" role="alert"><p>{statusError(error)}</p>{issues.length>0&&<ul>
    {issues.map((issue,index)=><li key={index}>{issue.path?.length?issue.path.join('.')+' — ':''}{issue.message}</li>)}</ul>}</div>;
}
function Badge({value}:{value:string}){return <span className={'badge '+value.toLowerCase()}>{titleCase(value)}</span>;}
function Heading({title,detail,actions}:{title:string;detail?:ReactNode;actions?:ReactNode}){
  return <div className="pagehead"><div><h1>{title}</h1>{detail&&<p>{detail}</p>}</div>{actions}</div>;
}
function Results({pending,error,empty,children}:{pending?:boolean;error?:unknown;empty?:boolean;children:ReactNode}) {
  if(pending)return <p className="panel muted" role="status">Loading…</p>;
  if(error)return <><Flash error={error}/><button onClick={()=>void cache.refetchQueries({type:'active'})}>Retry</button></>;
  if(empty)return <p className="panel muted">No records match this view.</p>;
  return children;
}
function Table({headers,rows}:{headers:string[];rows:ReactNode[][]}) {
  return <div className="table-wrap"><table><thead><tr>{headers.map(header=><th key={header} scope="col">{header}</th>)}</tr></thead>
    <tbody>{rows.map((row,index)=><tr key={index}>{row.map((cell,column)=><td key={column}>{cell}</td>)}</tr>)}</tbody></table></div>;
}
function Pages({data,page,setPage}:{data?:Page<unknown>;page:number;setPage:(value:number)=>void}) {
  if(!data||data.meta.totalPages<=1)return null;
  return <div className="actions"><button disabled={page<=1} onClick={()=>setPage(page-1)}>Previous</button>
    <span>Page {page} of {data.meta.totalPages}</span><button disabled={page>=data.meta.totalPages} onClick={()=>setPage(page+1)}>Next</button></div>;
}
function Form({onSubmit,children,label='Save',unique=false}:{onSubmit:(form:FormData,key?:string)=>Promise<unknown>;children:ReactNode;label?:string;unique?:boolean}){
  const [pending,setPending]=useState(false);
  const [error,setError]=useState<unknown>();
  const [key,setKey]=useState(()=>crypto.randomUUID());
  const factoryScope=useOutletContext<FactoryContext|null>();
  const filter=factoryScope?{queryKey:[factoryScope.factory.id]}:{};
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault(); if(pending)return;
    const form=event.currentTarget; const values=new FormData(form);
    setError(undefined);setPending(true);
    try{
      await onSubmit(values,unique?key:undefined);
      setKey(crypto.randomUUID()); form.reset();
      await cache.invalidateQueries(filter);
    }catch(failure){setError(failure);if(failure instanceof ApiFailure&&failure.status===409)await cache.invalidateQueries(filter);}
    finally{setPending(false);}
  }
  return <form onSubmit={event=>void submit(event)} className="form-stack">{children}<Flash error={error}/>
    <button className="primary" disabled={pending}>{pending?'Saving…':label}</button></form>;
}
const value=(f:FormData,key:string)=>String(f.get(key)??'');
const fromUtc=(text:string)=>new Date(text+'Z').toISOString();
const dateField=(text?:string|null)=>text?.slice(0,16)??'';
const loginSchema=z.object({email:z.email(),password:z.string().min(1)});
function Login({onLogin}:{onLogin:()=>Promise<void>}){
  const [error,setError]=useState<unknown>();
  const form=useForm<z.infer<typeof loginSchema>>({resolver:zodResolver(loginSchema)});
  return <main className="signin"><article className="panel signin-card"><div className="brand"><Activity size={26}/> FactoryPulse</div>
    <h1>Sign in</h1><p className="muted">Monitor simulated equipment and manage maintenance.</p>
    <form className="form-stack" onSubmit={form.handleSubmit(async values=>{
      setError(undefined);
      try{await get('/auth/csrf');await mutate('/auth/login',values);await onLogin();}catch(failure){setError(failure);}
    })}>
      <label>Email<input type="email" autoComplete="username" {...form.register('email')} required/></label>
      <label>Password<input type="password" autoComplete="current-password" {...form.register('password')} required/></label>
      <Flash error={error ?? form.formState.errors.email?.message ?? form.formState.errors.password?.message}/>
      <button className="primary" disabled={form.formState.isSubmitting}>{form.formState.isSubmitting?'Signing in…':'Sign in'}</button>
    </form><div className="simulation-tag">Simulation only · no real equipment</div></article></main>;
}

const links=[
  ['overview','Overview',Gauge],['equipment','Equipment',Boxes],['live','Live monitor',Activity],['alerts','Alerts',TriangleAlert],
  ['incidents','Incidents',ClipboardList],['work-orders','Work orders',Wrench],['maintenance','Maintenance',ClipboardList],
  ['reports','Reports',ChartNoAxesCombined],['simulator','Simulator',Cpu],['notifications','Notifications',Bell],['settings/structure','Settings',Settings],
] as const;
function Shell({session,onLogout}:{session:Session;onLogout:()=>Promise<void>}){
  const {code}=useParams();
  const factory=session.factories.find(f=>f.code===code);
  const go=useNavigate();
  const [drawer,setDrawer]=useState(false);
  const [connected,setConnected]=useState(false);
  const [error,setError]=useState<unknown>();
  const factoryId=factory?.id;
  useEffect(()=>{
    if(!drawer)return;
    const close=(event:KeyboardEvent)=>{if(event.key==='Escape')setDrawer(false);};
    document.addEventListener('keydown',close);
    return ()=>document.removeEventListener('keydown',close);
  },[drawer]);
  useEffect(()=>{
    if(!factoryId)return;
    const socket=io({transports:['websocket'],reconnectionDelayMax:8000});
    let subscribedBefore=false;
    let timer:number|undefined;
    const pending=new Set<string>();
    const liveDevices=new Set<string>();
    const paths:Record<string,string[]> = {
      device: ['/devices','/dashboard/overview'],
      alert: ['/alerts','/incidents','/dashboard/overview','/notifications'],
      incident: ['/incidents','/dashboard/overview','/notifications'],
      work_order: ['/work-orders','/incidents','/dashboard/overview','/notifications'],
      maintenance: ['/maintenance-plans','/work-orders','/dashboard/overview','/notifications'],
      scenario: ['/simulator/'],
      membership: ['/members'],
      area: ['/areas'],
      line: ['/lines','/dashboard/overview'],
      factory: ['/dashboard/overview'],
    };
    const schedule=()=>{
      if(timer!==undefined)return;
      timer=window.setTimeout(()=>{
        const requested=[...pending];
        const devices=[...liveDevices];
        pending.clear();
        liveDevices.clear();
        timer=undefined;
        void cache.invalidateQueries({queryKey:[factoryId],predicate:query=>{
          if(query.queryKey[2]==='chart')return false;
          const path=String(query.queryKey[1]);
          return requested.some(prefix=>path.startsWith(prefix))
            || (devices.length>0&&(path.startsWith('/devices/live-batch')
              || devices.some(device=>path==='/devices/'+device||path==='/devices/'+device+'/live')));
        },refetchType:'active'},{cancelRefetch:false});
      },1800);
    };
    socket.on('connect',()=>socket.emit('factory:subscribe',{factoryId},(ack:{ok:boolean})=>{
      setConnected(ack.ok);
      if(!ack.ok)return;
      if(subscribedBefore){
        for(const prefix of ['/dashboard/overview','/devices','/alerts','/incidents','/notifications'])pending.add(prefix);
        schedule();
      }
      subscribedBefore=true;
    }));
    socket.on('disconnect',()=>setConnected(false));
    socket.on('connect_error',()=>setConnected(false));
    socket.on('factory:invalidate',(event:{factoryId:string;type:string})=>{
      if(event.factoryId!==factoryId)return;
      const family=event.type.split('.')[0]??'';
      const affected=paths[family];
      if(!affected)return;
      affected.forEach(path=>pending.add(path));
      schedule();
    });
    socket.on('telemetry:hint',(hint:{factoryId:string;deviceId:string})=>{
      if(hint.factoryId!==factoryId)return;
      if(liveDevices.size<500)liveDevices.add(hint.deviceId);
      schedule();
    });
    return ()=>{
      socket.disconnect();
      if(timer!==undefined)window.clearTimeout(timer);
      void cache.cancelQueries({queryKey:[factoryId]});
    };
  },[factoryId]);
  if(!factory)return <main className="page"><Heading title="Factory unavailable"/><Link to="/">Return to workspace</Link></main>;
  return <div className="shell">
    <a className="skip" href="#content">Skip to content</a>
    <aside id="workspace-navigation" className={drawer?'sidebar open':'sidebar'}><Link to={route(factory,'overview')} className="brand"><Activity size={24}/> FactoryPulse</Link>
      <nav aria-label="Workspace">{links.filter(([key])=>!['simulator','settings/structure'].includes(key)||factory.role==='MANAGER').map(([key,label,Icon])=>
        <NavLink key={key} to={route(factory,key)} onClick={()=>setDrawer(false)}><Icon size={18}/>{label}</NavLink>)}{session.user.isAdmin&&<NavLink to="/admin/users"><Shield size={18}/>Admin</NavLink>}</nav>
    </aside>
    <div className="workspace">
      <header className="topbar"><button aria-label="Toggle navigation" aria-controls="workspace-navigation" aria-expanded={drawer} className="menu" onClick={()=>setDrawer(!drawer)}><Menu size={19}/></button>
        <label className="switcher"><span className="sr-only">Factory</span><select aria-label="Factory" value={factory.code} onChange={event=>go('/f/'+event.target.value+'/overview')}>
          {session.factories.map(f=><option key={f.id} value={f.code}>{f.name}</option>)}</select></label>
        <span className="connection" role="status"><span className={connected?'dot online':'dot'}/>{connected?'Live updates':'Polling'}</span>
        <span className="simulation-tag">Simulation only</span><Link className="account" to="/profile">{session.user.displayName}</Link>
        <button onClick={()=>void onLogout().catch(setError)}>Sign out</button>
      </header><main className="page" id="content"><Flash error={error}/><Outlet context={{factory,session}}/></main>
    </div>
  </div>;
}

function Dashboard(){
  const {factory}=context();
  const [line,setLine]=useState('');
  const overview=useData<Overview>('/dashboard/overview'+(line?'?lineId='+line:''),{poll:10000});
  const lines=useRows<{id:string;name:string}>('/lines');
  const equipment=useRows<Device>('/devices?pageSize=12'+(line?'&lineId='+line:''),{poll:10000});
  const [selected,setSelected]=useState('');
  const current=equipment.data?.data.find(item=>item.id===selected)??equipment.data?.data[0];
  const currentLive=useData<Live>('/devices/'+(current?.id??'')+'/live',{enabled:!!current,poll:5000});
  const data=overview.data;
  return <><Heading title="Overview" detail={data?`Updated ${stamp(data.asOf,factory.timezone)} · ${factory.timezone}`:factory.name}
    actions={<label>Production line<select value={line} onChange={event=>setLine(event.target.value)}><option value="">All lines</option>
      {lines.data?.data.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}/>
    <Results pending={overview.isPending} error={overview.error}>{data&&<>
      <div className="kpis">{[['Devices',data.totalDevices],['Online',data.onlineDevices],['Offline',data.offlineDevices],
        ['Unknown',data.unknownDevices],['Critical alerts',data.criticalAlerts],['Open incidents',data.openIncidents],
        ['Overdue orders',data.overdueWorkOrders],['Maintenance due in 7 days',data.plannedMaintenanceDue7d]].map(([label,count])=>
        <article className="panel kpi" key={label}><h2>{label}</h2><strong>{count}</strong></article>)}</div>
      <section className="panel"><h2>Production lines</h2><div className="line-grid">{data.byLine.map(item=><article key={item.lineId}>
        <h3>{item.name}</h3><p>{item.online}/{item.total} online</p><progress max={Math.max(1,item.total)} value={item.online}/>
        <p className="muted">{item.offline} offline · {item.unknown} unknown · {item.activeAlerts} alerts</p></article>)}</div></section>
      <div className="overview-panels">
        <section className="panel"><h2>Active alert severity</h2><dl>
          {['CRITICAL','WARNING','INFO'].map(severity=><div key={severity}><dt><Badge value={severity}/></dt>
            <dd>{data.alertsBySeverity[severity]??0}</dd></div>)}
        </dl></section>
        <section className="panel"><h2>Live equipment highlights</h2><label>Equipment<select value={current?.id??''}
          onChange={event=>setSelected(event.target.value)}><option value="">Select equipment</option>
          {equipment.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          {current&&<><p><Badge value={currentLive.data?.connectivity??current.connectivity}/> <Link to={route(factory,'equipment/'+current.id)}>View charts</Link></p>
            <dl>{currentLive.data?.values.map(item=><div key={item.metricKey}><dt>{item.metricKey}</dt><dd>{item.value} {item.unit}</dd></div>)}</dl>
          </>}
        </section>
      </div>
      <section className="panel"><h2>Recent active alerts</h2><Results empty={!data.recentAlerts.length}>
        <AlertTable alerts={data.recentAlerts}/></Results></section>
    </>}</Results></>;
}

function Equipment({live=false}:{live?:boolean}){
  const {factory}=context();
  const [q,setQ]=useState('');const [page,setPage]=useState(1);
  const [line,setLine]=useState('');const [status,setStatus]=useState('');const [area,setArea]=useState('');
  const [operation,setOperation]=useState('');const [archived,setArchived]=useState(false);
  const params=new URLSearchParams({page:String(page),pageSize:live?'12':'25'});
  if(q)params.set('q',q);if(line)params.set('lineId',line);if(status)params.set('connectivity',status);
  if(area)params.set('areaId',area);if(operation)params.set('operatingState',operation);if(archived)params.set('includeArchived','true');
  const rows=useRows<Device>('/devices?'+params,{poll:5000});
  const areas=useRows<Area>('/areas');
  const lines=useRows<LineData>('/lines'+(area?'?areaId='+area:''));
  const ids=rows.data?.data.map(device=>device.id).join(',') ?? '';
  const batch=useData<{devices:Live[]}>('/devices/live-batch?ids='+ids,{enabled:live&&!!ids,poll:5000});
  const snapshots=new Map(batch.data?.devices.map(item=>[item.deviceId,item]));
  return <><Heading title={live?'Live monitor':'Equipment'} detail={`Timestamps in ${factory.timezone}`}/>
    <div className="filters"><label>Search devices<input value={q} onChange={event=>{setQ(event.target.value);setPage(1);}}/></label>
      <label>Area<select value={area} onChange={event=>{setArea(event.target.value);setLine('');setPage(1);}}><option value="">All areas</option>
        {areas.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Line<select value={line} onChange={event=>{setLine(event.target.value);setPage(1);}}><option value="">All lines</option>
        {lines.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Connectivity<select value={status} onChange={event=>{setStatus(event.target.value);setPage(1);}}><option value="">Any state</option>
        {['ONLINE','OFFLINE','UNKNOWN'].map(item=><option key={item}>{item}</option>)}</select></label>
      {!live&&<><label>Operating state<select value={operation} onChange={event=>{setOperation(event.target.value);setPage(1);}}>
        <option value="">Any state</option>{['RUNNING','STOPPED','MAINTENANCE','UNKNOWN'].map(item=><option key={item}>{item}</option>)}</select></label>
        <label className="inline-check"><input type="checkbox" checked={archived} onChange={event=>{setArchived(event.target.checked);setPage(1);}}/> Include archived</label></>}
    </div>
    {!live&&factory.role==='MANAGER'&&<details className="panel"><summary>Add equipment</summary><DeviceEditor lines={lines.data?.data??[]}/></details>}
    <Results pending={rows.isPending} error={rows.error ?? batch.error} empty={!rows.data?.data.length}>
      {live?<div className="line-grid">{rows.data?.data.map(device=><article className="panel" key={device.id}>
        <h2><Link to={route(factory,'equipment/'+device.id)}>{device.name}</Link></h2><Badge value={device.connectivity}/>
        <dl>{snapshots.get(device.id)?.values.map(item=><div key={item.metricKey}><dt>{item.metricKey}</dt><dd>{item.value} {item.unit}</dd></div>)}</dl>
      </article>)}</div>:<Table headers={['Device','Type','Line','Connectivity','Operating state','Last seen','Alerts']}
        rows={rows.data?.data.map(device=>[<Link to={route(factory,'equipment/'+device.id)}>{device.name}<small>{device.deviceKey}</small></Link>,
          titleCase(device.equipmentType),lines.data?.data.find(item=>item.id===device.lineId)?.name??'—',<Badge value={device.connectivity}/>,
          <Badge value={device.connectivity==='ONLINE'?device.operatingState:'UNKNOWN'}/>,stamp(device.lastReceivedAt,factory.timezone),device.activeAlertCount])??[]}/>}
      <Pages data={rows.data} page={page} setPage={setPage}/>
    </Results></>;
}

type ChartSeries={metricKey:string;unit:string;points:{timestamp:string;avg:number|null;value?:number|null}[]};
function DevicePage(){
  const {factory}=context();
  const {deviceId=''}=useParams();
  const [minutes,setMinutes]=useState(15); const [frozen,setFrozen]=useState<string|null>(null);
  const [bucket,setBucket]=useState('');
  const [range,setRange]=useState<{from:string;to:string}>();
  const path='/devices/'+deviceId;
  const device=useData<Device>(path,{poll:5000});
  const {data}=device;
  const metrics=data?.sensors?.filter(sensor=>sensor.enabled).slice(0,4).map(sensor=>sensor.metricKey).join(',') ?? '';
  const series=useQuery({queryKey:[factory.id,path,'chart',minutes,bucket,frozen,metrics,range],enabled:!!metrics,
    queryFn:({signal})=>{
      const to=new Date(frozen??Date.now());const from=new Date(to.getTime()-minutes*60000);
      const query=new URLSearchParams({metrics,...range??{from:from.toISOString(),to:to.toISOString()}});if(bucket)query.set('bucket',bucket);
      return get<{series:ChartSeries[]}>(base(factory)+path+'/telemetry?'+query,signal);
    },refetchInterval:frozen||range?false:5000,refetchIntervalInBackground:false});
  const rules=useRows<Rule>(path+'/rules');
  const lines=useRows<LineData>('/lines',{enabled:factory.role==='MANAGER'});
  const history=useRows<{id:string;kind:string;fromState:string;toState:string;effectiveAt:string;cause:string}>(path+'/state-history');
  return <Results pending={device.isPending} error={device.error}>{data&&<>
    <Heading title={data.name} detail={`${data.deviceKey} · ${stamp(data.lastReceivedAt,factory.timezone)} · ${factory.timezone}`}
      actions={<Badge value={data.connectivity}/>}/>
    {factory.role==='MANAGER'&&!data.archivedAt&&<details className="panel"><summary>Edit equipment and sensors</summary>
      <DeviceEditor device={data} lines={lines.data?.data??[]}/><SensorEditor device={data}/></details>}
    <div className="kpis">{data.liveState?.values.map(item=><article className="panel kpi" key={item.metricKey}><h2>
      {data.sensors?.find(sensor=>sensor.metricKey===item.metricKey)?.displayName}</h2><strong>{item.value} {item.unit}</strong>
      <time className="muted">{stamp(item.observedAt,factory.timezone)}</time></article>)}</div>
    <div className="filters"><label>Time range<select value={minutes} onChange={event=>{setRange(undefined);setMinutes(Number(event.target.value));}}>
      <option value="15">Last 15 minutes</option><option value="60">Last hour</option><option value="1440">Last 24 hours</option>
      <option value="10080">Last 7 days</option></select></label>
      <label>Bucket<select value={bucket} onChange={event=>setBucket(event.target.value)}><option value="">Automatic</option>
        {['raw','10s','1m','5m','15m','1h','1d'].map(item=><option key={item}>{item}</option>)}</select></label>
      <button onClick={()=>{if(range)setRange(undefined);else setFrozen(frozen?null:new Date().toISOString());}}>
        {frozen||range?'Resume live chart':'Pause live chart'}</button></div>
    <details className="panel"><summary>Custom telemetry range</summary><Form label="Apply chart range" onSubmit={async form=>{
      const from=fromUtc(value(form,'from')),to=fromUtc(value(form,'to'));
      if(Date.parse(from)>=Date.parse(to)||Date.parse(to)-Date.parse(from)>30*86400000)throw new Error('Select a range of up to 30 days.');
      setRange({from,to});setFrozen(null);setBucket('');
    }}><label>From (UTC)<input name="from" type="datetime-local" required defaultValue={dateField(range?.from)}/></label>
      <label>To (UTC)<input name="to" type="datetime-local" required defaultValue={dateField(range?.to)}/></label></Form></details>
    <Results pending={series.isPending&&!!metrics} error={series.error}>{series.data?.series.map(chart=><section className="panel chart" key={chart.metricKey}>
      <h2>{data.sensors?.find(sensor=>sensor.metricKey===chart.metricKey)?.displayName} <span className="muted">· {chart.unit}</span></h2>
      <ResponsiveContainer width="100%" height={230}><LineChart data={chart.points.map(p=>({...p,reading:p.avg??p.value??null}))}>
        <CartesianGrid stroke="#26354d"/><XAxis dataKey="timestamp" tickFormatter={value=>new Date(value).toLocaleTimeString('en-GB',{timeZone:factory.timezone,hour:'2-digit',minute:'2-digit'})}/>
        <YAxis unit={' '+chart.unit}/><Tooltip labelFormatter={value=>stamp(String(value),factory.timezone)}/>
        {rules.data?.data.filter(rule=>rule.kind==='THRESHOLD'&&rule.enabled&&rule.threshold!=null&&
          data.sensors?.some(sensor=>sensor.metricKey===chart.metricKey&&sensor.id===rule.sensorId)).map(rule=>
          <ReferenceLine key={rule.id} y={rule.threshold} stroke="#fcd34d" strokeDasharray="5 5" label={{value:rule.name,fill:'#fcd34d'}}/>)}
        <Line type="linear" dataKey="reading" stroke="#38bdf8" dot={false} connectNulls={false} isAnimationActive={false}/>
      </LineChart></ResponsiveContainer></section>)}</Results>
    <nav className="actions" aria-label="Related equipment records">
      <Link to={route(factory,'alerts?deviceId='+data.id)}>Device alerts</Link>
      <Link to={route(factory,'incidents?deviceId='+data.id)}>Device incidents</Link>
      <Link to={route(factory,'work-orders?deviceId='+data.id)}>Device work orders</Link>
    </nav>
    <section className="panel"><h2>Rules</h2><RuleTable rules={rules.data?.data??[]}/></section>
    <section className="panel"><h2>State history</h2><Results pending={history.isPending} error={history.error} empty={!history.data?.data.length}>
      <Table headers={['Time','State','Change','Cause']} rows={history.data?.data.map(row=>
        [stamp(row.effectiveAt,factory.timezone),titleCase(row.kind),[row.fromState,row.toState].filter(Boolean).join(' → '),titleCase(row.cause)])??[]}/></Results></section>
  </>}</Results>;
}

function AlertTable({alerts}:{alerts:Alert[]}){
  const {factory}=context();
  return <Table headers={['Severity','Metric','State','Triggered','Incident','Details','Action']} rows={alerts.map(alert=>[
    <Badge value={alert.severity}/>,alert.ruleSnapshot?.metricKey??'Connectivity',<Badge value={alert.state}/>,
    stamp(alert.triggeredAt,factory.timezone),<Link to={route(factory,'incidents/'+alert.incidentId)}>View incident</Link>,
    <details><summary>View details</summary><dl>
      <div><dt>Triggered value</dt><dd>{alert.triggerValue??'—'} {alert.ruleSnapshot?.unit}</dd></div>
      <div><dt>Trigger / recovery threshold</dt><dd>{alert.ruleSnapshot?.threshold??'—'} / {alert.ruleSnapshot?.clearThreshold??'—'}</dd></div>
      <div><dt>Trigger / recovery samples</dt><dd>{alert.ruleSnapshot?.triggerCount??'—'} / {alert.ruleSnapshot?.clearCount??'—'}</dd></div>
      <div><dt>Last breach</dt><dd>{stamp(alert.lastBreachAt,factory.timezone)}</dd></div>
      {alert.clearedAt&&<div><dt>Cleared</dt><dd>{stamp(alert.clearedAt,factory.timezone)} · {titleCase(alert.clearReason??'')}</dd></div>}
    </dl></details>,
    ['MANAGER','OPERATOR'].includes(factory.role)&&alert.state==='OPEN'?<Form label="Acknowledge" onSubmit={()=>mutate(
      base(factory)+'/alerts/'+alert.id+'/acknowledge',{expectedRevision:alert.revision})}>{null}</Form>:'—'
  ])}/>;
}
function Alerts(){
  const [state,setState]=useState('');const [page,setPage]=useState(1);const [severity,setSeverity]=useState('');const [line,setLine]=useState('');
  const device = new URLSearchParams(useLocation().search).get('deviceId');
  const params=new URLSearchParams({page:String(page)});if(device)params.set('deviceId',device);if(state)params.set('state',state);
  if(severity)params.set('severity',severity);if(line)params.set('lineId',line);
  const highlight=useRows<LineData>('/lines');
  const rows=useRows<Alert>('/alerts?'+params,{poll:10000});
  return <><Heading title="Alerts"/>
    <div className="filters"><label>History<select value={state} onChange={event=>{setState(event.target.value);setPage(1);}}>
      <option value="">Active</option><option value="ALL">All alerts</option><option value="CLEARED">Cleared</option></select></label>
      <label>Severity<select value={severity} onChange={event=>{setSeverity(event.target.value);setPage(1);}}>
        <option value="">Any severity</option>{['CRITICAL','WARNING','INFO'].map(level=><option key={level}>{level}</option>)}</select></label>
      {!device&&<label>Line<select value={line} onChange={event=>{setLine(event.target.value);setPage(1);}}>
        <option value="">All lines</option>{highlight.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    </div>
    <Results pending={rows.isPending} error={rows.error} empty={!rows.data?.data.length}><AlertTable alerts={rows.data?.data??[]}/>
      <Pages data={rows.data} page={page} setPage={setPage}/></Results></>;
}
function DevicePicker({name='deviceId',devices}:{name?:string;devices:Device[]}) {
  return <label>Device<select name={name} aria-label="Device" required><option value="">Select device</option>
    {devices.map(device=><option value={device.id} key={device.id}>{device.deviceKey} · {device.name}</option>)}</select></label>;
}
function Incidents(){
  const {factory}=context();
  const [state,setState]=useState('');const [page,setPage]=useState(1);const [severity,setSeverity]=useState('');const [source,setSource]=useState('');
  const device = new URLSearchParams(useLocation().search).get('deviceId');
  const params=new URLSearchParams({page:String(page)});if(device)params.set('deviceId',device);if(state)params.set('state',state);
  if(severity)params.set('severity',severity);if(source)params.set('source',source);
  const rows=useRows<Incident>('/incidents?'+params,{poll:10000});
  const devices=useRows<Device>('/devices?pageSize=100',{enabled:factory.role==='MANAGER'});
  return <><Heading title="Incidents" detail="Investigate alarms and track recovery."/>
    <div className="filters"><label>State<select value={state} onChange={event=>{setState(event.target.value);setPage(1);}}>
      <option value="">Active</option><option value="ALL">All incidents</option><option value="RESOLVED">Resolved</option></select></label>
      <label>Severity<select value={severity} onChange={event=>{setSeverity(event.target.value);setPage(1);}}>
        <option value="">Any severity</option>{['CRITICAL','WARNING','INFO'].map(level=><option key={level}>{level}</option>)}</select></label>
      <label>Source<select value={source} onChange={event=>{setSource(event.target.value);setPage(1);}}>
        <option value="">Any source</option><option value="AUTO">Automatic</option><option value="MANUAL">Manual</option></select></label></div>
    <Results pending={rows.isPending} error={rows.error} empty={!rows.data?.data.length}>
      <Table headers={['Number','Title','Severity','State','Alerts','Orders']} rows={rows.data?.data.map(row=>[
        <Link to={route(factory,'incidents/'+row.id)}>{row.number}</Link>,row.title,<Badge value={row.severity}/>,<Badge value={row.state}/>,
        row.activeAlertCount,row.nonterminalOrderCount])??[]}/><Pages data={rows.data} page={page} setPage={setPage}/>
    </Results>
    {factory.role==='MANAGER'&&<details className="panel"><summary>Create manual incident</summary><Form unique label="Create incident"
      onSubmit={(input,key)=>mutate(base(factory)+'/incidents',{deviceId:value(input,'deviceId'),title:value(input,'title'),
        description:value(input,'description'),severity:value(input,'severity')},{key})}>
      <DevicePicker devices={devices.data?.data??[]}/><label>Title<input name="title" required minLength={3}/></label>
      <label>Description<textarea name="description"/></label><label>Severity<select name="severity">{['INFO','WARNING','CRITICAL'].map(item=>
        <option key={item}>{item}</option>)}</select></label></Form></details>}
  </>;
}
function IncidentPage(){
  const {factory}=context();const {incidentId=''}=useParams();const path='/incidents/'+incidentId;
  const incident=useData<Incident>(path,{poll:10000});
  const alerts=useRows<Alert>(path+'/alerts');const orders=useRows<Order>(path+'/work-orders');
  const notes=useRows<{id:string;body:string;authorName:string;createdAt:string}>(path+'/notes');
  const data=incident.data;
  const manager=factory.role==='MANAGER';
  return <Results pending={incident.isPending} error={incident.error}>{data&&<>
    <Heading title={data.number+' · '+data.title} detail={stamp(data.openedAt,factory.timezone)} actions={<Badge value={data.state}/>}/>
    <section className="panel"><p>{data.description}</p><p><Badge value={data.severity}/> <Link to={route(factory,'equipment/'+data.deviceId)}>Equipment</Link></p>
      {data.state==='OPEN'&&['OPERATOR','MANAGER'].includes(factory.role)&&<Form label="Acknowledge incident" onSubmit={()=>mutate(
        base(factory)+path+'/acknowledge',{expectedVersion:data.version})}>{null}</Form>}
      {manager&&data.state==='ACKNOWLEDGED'&&(data.activeAlertCount||data.nonterminalOrderCount?
        <p role="status">{data.activeAlertCount} active alert(s) and {data.nonterminalOrderCount} unfinished order(s) block resolution.</p>:
        <Form label="Resolve incident" onSubmit={form=>mutate(base(factory)+path+'/resolve',{expectedVersion:data.version,resolutionNote:value(form,'note')})}>
          <label>Resolution note<textarea name="note" required minLength={10}/></label></Form>)}
      {data.resolutionNote&&<p>{data.resolutionNote}</p>}
      {manager&&data.source==='MANUAL'&&data.state!=='RESOLVED'&&<details><summary>Edit manual incident</summary>
        <Form label="Save incident" onSubmit={form=>mutate(base(factory)+path,{expectedVersion:data.version,title:value(form,'title'),
          description:value(form,'description'),severity:value(form,'severity')},{method:'PATCH'})}>
          <label>Title<input name="title" defaultValue={data.title} required minLength={3}/></label>
          <label>Description<textarea name="description" defaultValue={data.description}/></label>
          <label>Severity<select name="severity" defaultValue={data.severity}>{['CRITICAL','WARNING','INFO'].map(level=><option key={level}>{level}</option>)}</select></label>
        </Form></details>}
    </section>
    <section className="panel"><h2>Linked alerts</h2><Results pending={alerts.isPending} error={alerts.error} empty={!alerts.data?.data.length}>
      <AlertTable alerts={alerts.data?.data??[]}/></Results></section>
    <section className="panel"><h2>Linked work orders</h2><Results pending={orders.isPending} error={orders.error} empty={!orders.data?.data.length}>
      <OrderTable orders={orders.data?.data??[]}/></Results>
      {manager&&data.state!=='RESOLVED'&&!data.nonterminalOrderCount&&<details><summary>Create corrective order</summary><OrderForm incidentId={data.id}/></details>}
    </section>
    <section className="panel"><h2>Incident notes</h2><Results pending={notes.isPending} error={notes.error} empty={!notes.data?.data.length}>
      <ul className="timeline">{notes.data?.data.map(item=><li key={item.id}><strong>{item.authorName}</strong><p>{item.body}</p></li>)}</ul></Results>
      {factory.role!=='VIEWER'&&data.state!=='RESOLVED'&&<Form label="Add note" onSubmit={form=>mutate(base(factory)+path+'/notes',{body:value(form,'body')})}>
        <label>Note<textarea name="body" required maxLength={3000}/></label></Form>}</section>
  </>}</Results>;
}
function Assignees({members,required=false}:{members:Member[];required?:boolean}) {
  return <label>Technician<select name="assigneeUserId" aria-label="Technician" required={required}><option value="">Unassigned</option>
    {members.filter(member=>member.role==='TECHNICIAN'&&member.user).map(member=><option key={member.user!.id} value={member.user!.id}>
      {member.user!.displayName}</option>)}</select></label>;
}
function OrderForm({incidentId}:{incidentId?:string}){
  const {factory}=context();
  const devices=useRows<Device>('/devices?pageSize=100',{enabled:!incidentId});
  const members=useRows<Member>('/members?role=TECHNICIAN');
  return <Form label="Create work order" unique onSubmit={(form,key)=>mutate(base(factory)+'/work-orders',{
    ...(incidentId?{incidentId}:{deviceId:value(form,'deviceId')}),title:value(form,'title'),description:value(form,'description'),
    priority:value(form,'priority'),assigneeUserId:value(form,'assigneeUserId')||undefined,
    dueAt:value(form,'dueAt')?fromUtc(value(form,'dueAt')):undefined,
  },{key})}>
    {!incidentId&&<DevicePicker devices={devices.data?.data??[]}/>}
    <label>Title<input name="title" required minLength={3}/></label><label>Description<textarea name="description"/></label>
    <label>Priority<select name="priority" defaultValue="MEDIUM">{['LOW','MEDIUM','HIGH','URGENT'].map(item=><option key={item}>{item}</option>)}</select></label>
    <Assignees members={members.data?.data??[]}/><label>Due date and time (UTC)<input name="dueAt" type="datetime-local"/></label><Flash error={members.error}/>
  </Form>;
}
function OrderTable({orders}:{orders:Order[]}){
  const {factory}=context();
  return <Table headers={['Order','Title','Priority','State','Due']} rows={orders.map(item=>[
    <Link to={route(factory,'work-orders/'+item.id)}>{item.number}</Link>,item.title,item.priority,<Badge value={item.state}/>,
    stamp(item.dueAt,factory.timezone)])}/>;
}
function Orders(){
  const {factory}=context();const [mine,setMine]=useState(false);const [page,setPage]=useState(1);
  const [state,setState]=useState('');const [priority,setPriority]=useState('');const [overdue,setOverdue]=useState(false);
  const device = new URLSearchParams(useLocation().search).get('deviceId');
  const params=new URLSearchParams({page:String(page)});if(device)params.set('deviceId',device);if(mine)params.set('mine','true');
  if(state)params.set('state',state);if(priority)params.set('priority',priority);if(overdue)params.set('overdue','true');
  const orders=useRows<Order>('/work-orders?'+params,{poll:10000});
  return <><Heading title="Work orders"/><div className="filters"><label className="check"><input type="checkbox" checked={mine} onChange={event=>{
    setMine(event.target.checked);setPage(1);
  }}/> My assignments</label>
    <label>State<select value={state} onChange={event=>{setState(event.target.value);setPage(1);}}><option value="">Any state</option>
      {['OPEN','ASSIGNED','IN_PROGRESS','PAUSED','COMPLETED','CANCELLED'].map(item=><option key={item} value={item}>{titleCase(item)}</option>)}</select></label>
    <label>Priority<select value={priority} onChange={event=>{setPriority(event.target.value);setPage(1);}}><option value="">Any priority</option>
      {['LOW','MEDIUM','HIGH','URGENT'].map(item=><option key={item}>{item}</option>)}</select></label>
    <label className="inline-check"><input type="checkbox" checked={overdue} onChange={event=>{setOverdue(event.target.checked);setPage(1);}}/> Overdue</label>
    </div><Results pending={orders.isPending} error={orders.error} empty={!orders.data?.data.length}>
    <OrderTable orders={orders.data?.data??[]}/><Pages data={orders.data} page={page} setPage={setPage}/></Results>
    {factory.role==='MANAGER'&&<details className="panel"><summary>Create work order</summary><OrderForm/></details>}</>;
}
function OrderPage(){
  const {factory}=context();const {id=''}=useParams();const path='/work-orders/'+id;
  const order=useData<Order>(path);const data=order.data;
  const events=useRows<{id:string;action:string;actorName:string;occurredAt:string;note?:string}>(path+'/history');
  const members=useRows<Member>('/members?role=TECHNICIAN',{enabled:data?.allowedActions.includes('assign')??false});
  return <Results pending={order.isPending} error={order.error}>{data&&<>
    <Heading title={data.number+' · '+data.title} detail={`Due ${stamp(data.dueAt,factory.timezone)}`} actions={<Badge value={data.state}/>}/>
    <section className="panel"><p>{data.description}</p><div className="actions"><Link to={route(factory,'equipment/'+data.deviceId)}>Equipment</Link>
      {data.incidentId&&<Link to={route(factory,'incidents/'+data.incidentId)}>Related incident</Link>}</div></section>
    {data.allowedActions.includes('edit')&&<details className="panel"><summary>Edit work order</summary>
      <Form label="Save work order" onSubmit={form=>mutate(base(factory)+path,{expectedVersion:data.version,title:value(form,'title'),
        description:value(form,'description'),priority:value(form,'priority'),dueAt:value(form,'dueAt')?fromUtc(value(form,'dueAt')):null},{method:'PATCH'})}>
        <label>Title<input name="title" required defaultValue={data.title} minLength={3}/></label>
        <label>Description<textarea name="description" defaultValue={data.description}/></label>
        <label>Priority<select name="priority" defaultValue={data.priority}>{['LOW','MEDIUM','HIGH','URGENT'].map(item=><option key={item}>{item}</option>)}</select></label>
        <label>Due date and time (UTC)<input name="dueAt" type="datetime-local" defaultValue={dateField(data.dueAt)}/></label>
      </Form>
    </details>}
    {data.allowedActions.filter(action=>action!=='edit').map(action=><details className="panel" key={action}>
      <summary>{titleCase(action==='notes'?'add work note':action)}</summary><Form label={titleCase(action)} onSubmit={form=>mutate(base(factory)+path+'/'+action,{
        ...(action==='notes'?{}:{expectedVersion:data.version}),...(action==='assign'?{assigneeUserId:value(form,'assigneeUserId'),
          note:value(form,'note')||undefined}:action==='cancel'?{reason:value(form,'note')}:action==='complete'?
          {completionNote:value(form,'note')}:['pause','notes'].includes(action)?{note:value(form,'note')}:{})})}>
        {action==='assign'&&<Assignees required members={members.data?.data??[]}/>}
        {['pause','complete','cancel','notes'].includes(action)||(action==='assign'&&data.state==='PAUSED')?
          <label>{action==='cancel'?'Cancellation reason':'Notes'}<textarea name="note" required minLength={action==='complete'?10:action==='notes'?1:5}/></label>:null}
      </Form></details>)}
    <section className="panel"><h2>Activity</h2><Results pending={events.isPending} error={events.error} empty={!events.data?.data.length}>
      <ul className="timeline">{events.data?.data.map(event=><li key={event.id}><strong>{titleCase(event.action)}</strong>
        <p className="muted">{event.actorName??'System'} · {stamp(event.occurredAt,factory.timezone)}</p>{event.note&&<p>{event.note}</p>}</li>)}</ul>
    </Results></section>
  </>}</Results>;
}
function Simulator(){
  const {factory}=context();
  const devices=useRows<Device>('/devices?simulationEnabled=true&pageSize=100');
  const scenarios=useRows<Scenario>('/simulator/scenarios',{poll:5000});
  const status=useData<{enabled:boolean;connected:boolean;managedDevices:number;lastHeartbeatAt:string}>('/simulator/status',{poll:5000});
  return <><Heading title="Simulator" detail="Simulation only — no real equipment"/>
    <section className="panel"><h2>Broker status</h2><Flash error={status.error}/>
      <Badge value={status.data?.connected?'ONLINE':'OFFLINE'}/><p>{status.data?.managedDevices??'—'} managed devices</p>
      <p className="muted">Last heartbeat {stamp(status.data?.lastHeartbeatAt,factory.timezone)}</p></section>
    <section className="panel"><h2>Run a scenario</h2>
      {status.data?.connected?<Form unique label="Start scenario" onSubmit={(form,key)=>mutate(base(factory)+'/devices/'+value(form,'deviceId')+
        '/simulator/scenarios',{type:value(form,'type'),durationSec:Number(value(form,'durationSec')),
          ...(value(form,'target')?{params:{target:Number(value(form,'target'))}}:{})},{key})}>
        <DevicePicker devices={devices.data?.data??[]}/><label>Scenario<select name="type" defaultValue="OVERHEAT">
          {['NORMAL','OVERHEAT','VIBRATION_SPIKE','POWER_SPIKE','STOPPED','OFFLINE','DUPLICATE','OUT_OF_ORDER'].map(type=>
            <option key={type} value={type}>{titleCase(type)}</option>)}</select></label>
        <label>Duration in seconds<input name="durationSec" type="number" min={10} max={300} defaultValue={30} required/></label>
        <label>Target (optional for threshold scenarios)<input name="target" type="number" step="any"/></label>
      </Form>:<p className="muted">Wait for a simulator heartbeat to start a scenario.</p>}</section>
    <section className="panel"><h2>Scenario history</h2><Results pending={scenarios.isPending} error={scenarios.error} empty={!scenarios.data?.data.length}>
      <Table headers={['Scenario','Device','State','Duration','Action']} rows={scenarios.data?.data.map(item=>[
        titleCase(item.type),devices.data?.data.find(device=>device.id===item.deviceId)?.name??item.deviceId,<Badge value={item.state}/>,
        item.durationSec+' s',['QUEUED','RUNNING'].includes(item.state)?<Form label="Stop scenario" onSubmit={()=>mutate(base(factory)+
          '/devices/'+item.deviceId+'/simulator/scenarios/'+item.id+'/stop',{expectedVersion:item.version})}>{null}</Form>:'—',
      ])??[]}/></Results></section>
  </>;
}
function Maintenance(){
  const {factory}=context();const [page,setPage]=useState(1);const plans=useRows<Plan>('/maintenance-plans?page='+page);
  return <><Heading title="Maintenance"/><Results pending={plans.isPending} error={plans.error} empty={!plans.data?.data.length}>
    <Table headers={['Plan','Interval','Next due','Status']} rows={plans.data?.data.map(plan=>[
      <Link to={route(factory,'maintenance/'+plan.id)}>{plan.name}</Link>,plan.intervalDays+' days',plan.nextDueDate,
      <Badge value={plan.enabled?'ENABLED':'DISABLED'}/>])??[]}/>
    <Pages data={plans.data} page={page} setPage={setPage}/>
  </Results>{factory.role==='MANAGER'&&<details className="panel"><summary>Create maintenance plan</summary><PlanEditor/></details>}</>;
}
function PlanEditor({plan}:{plan?:Plan}){
  const {factory}=context();const devices=useRows<Device>('/devices?pageSize=100',{enabled:!plan});
  const members=useRows<Member>('/members?role=TECHNICIAN');
  return <Form label={plan?'Save plan':'Create plan'} onSubmit={form=>mutate(base(factory)+'/maintenance-plans'+(plan?'/'+plan.id:''),{
    ...(plan?{expectedVersion:plan.version}:{deviceId:value(form,'deviceId')}),name:value(form,'name'),instructions:value(form,'instructions'),
    nextDueDate:value(form,'nextDueDate'),intervalDays:Number(value(form,'intervalDays')),leadDays:Number(value(form,'leadDays')),
    defaultAssigneeUserId:value(form,'assigneeUserId')||null,enabled:form.has('enabled'),
  },{method:plan?'PATCH':'POST'})}>
    {!plan&&<DevicePicker devices={devices.data?.data??[]}/>}<label>Name<input name="name" defaultValue={plan?.name} required minLength={2}/></label>
    <label>Instructions<textarea name="instructions" defaultValue={plan?.instructions} required minLength={3}/></label>
    <label>Next due date ({factory.timezone})<input name="nextDueDate" type="date" defaultValue={plan?.nextDueDate} required/></label>
    <label>Interval in days<input name="intervalDays" type="number" min={1} max={365} defaultValue={plan?.intervalDays??14} required/></label>
    <label>Lead days<input name="leadDays" type="number" min={0} max={30} defaultValue={plan?.leadDays??0} required/></label>
    <label>Default technician<select name="assigneeUserId" defaultValue={plan?.defaultAssigneeUserId??''}><option value="">Unassigned</option>
      {members.data?.data.map(member=>member.user&&<option value={member.user.id} key={member.user.id}>{member.user.displayName}</option>)}</select></label>
    <label className="inline-check"><input type="checkbox" name="enabled" defaultChecked={plan?.enabled??true}/> Enabled</label>
  </Form>;
}
function PlanPage(){
  const {factory}=context();const {planId=''}=useParams();const path='/maintenance-plans/'+planId;
  const plan=useData<Plan>(path,{poll:10000});const [page,setPage]=useState(1);
  const occurrences=useRows<PlanOccurrence>(path+'/occurrences?page='+page,{poll:10000});
  return <Results pending={plan.isPending} error={plan.error}>{plan.data&&<>
    <Heading title={plan.data.name} detail={plan.data.instructions} actions={<Badge value={plan.data.enabled?'ENABLED':'DISABLED'}/>}/>
    <section className="panel"><h2>Scheduled occurrences</h2><Results pending={occurrences.isPending} error={occurrences.error} empty={!occurrences.data?.data.length}>
      <Table headers={['Due date','Outcome','Work order','Reason']} rows={occurrences.data?.data.map(item=>[item.dueDate,
        <Badge value={item.outcome}/>,item.workOrderId?<Link to={route(factory,'work-orders/'+item.workOrderId)}>View order</Link>:'—',item.reason??'—'])??[]}/>
      <Pages data={occurrences.data} page={page} setPage={setPage}/></Results></section>
    {factory.role==='MANAGER'&&!plan.data.archivedAt&&<><details className="panel"><summary>Edit plan</summary><PlanEditor plan={plan.data}/></details>
      <Form label="Archive plan" onSubmit={()=>window.confirm('Archive this plan? Existing work orders will stay in history.')?
        request(base(factory)+path+'?expectedVersion='+plan.data!.version,{method:'DELETE'}):Promise.resolve()}>{null}</Form></>}
  </>}</Results>;
}
const displayDurations=[['runningMs','Running'],['stoppedMs','Stopped'],['maintenanceMs','Maintenance'],['offlineMs','Offline'],['unknownMs','Unknown']] as const;
type DurationReport=Record<typeof displayDurations[number][0],number> & {monitoredMs:number;downtimeMs:number;availabilityPct:number|null;dataCoveragePct:number|null};
type AvailabilityReport={totals:DurationReport;devices:(DurationReport & {deviceId:string;name:string})[];meta:{page:number;pageSize:number;totalPages:number;deviceCount:number}};
type ReliabilityReport={mttrHours:number|null;mttrSampleCount:number;mtbfProxyHours:number|null;criticalIncidentCount:number;unresolvedCount:number};
type MaintenanceReport={created:number;completed:number;cancelled:number;preventiveGenerated:number;overdueNow:number;byState:{state:string;count:number}[]};
function Reports(){
  const {factory}=context();const [windowHours,setWindow]=useState(24);const [line,setLine]=useState('');const [device,setDevice]=useState('');
  const [custom,setCustom]=useState<{from:string;to:string}>();
  const [page,setPage]=useState(1);
  const lines=useRows<LineData>('/lines');const devices=useRows<Device>('/devices?pageSize=100'+(line?'&lineId='+line:''));
  const report=useQuery({queryKey:[factory.id,'reports',windowHours,custom,line,device,page],queryFn:async({signal})=>{
    const to=new Date();const from=new Date(to.getTime()-windowHours*3600000);
    const params=new URLSearchParams(custom??{from:from.toISOString(),to:to.toISOString()});
    if(line)params.set('lineId',line);if(device)params.set('deviceId',device);
    return Promise.all([get<AvailabilityReport>(base(factory)+'/reports/availability?'+params+'&page='+page,signal),
      get<ReliabilityReport>(base(factory)+'/reports/reliability?'+params,signal),get<MaintenanceReport>(base(factory)+'/reports/maintenance?'+params,signal)]);
  }});
  const pct=(n:number|null|undefined)=>n==null?'—':n.toFixed(1)+'%';
  const hours=(n:number|null|undefined)=>n==null?'—':n.toFixed(1)+' h';
  const data=report.data;
  return <><Heading title="Reports" detail="Based on server-observed state and simulated incidents."/>
    <div className="filters"><label>Time range<select value={custom?0:windowHours} onChange={event=>{
      setCustom(undefined);setWindow(Number(event.target.value));setPage(1);
    }}><option value="1">Last hour</option><option value="24">Last 24 hours</option><option value="168">Last 7 days</option>
      {custom&&<option value="0">Custom range</option>}</select></label>
      <label>Production line<select value={line} onChange={event=>{setLine(event.target.value);setDevice('');setPage(1);}}>
        <option value="">All lines</option>{lines.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Device<select value={device} onChange={event=>{setDevice(event.target.value);setPage(1);}}>
        <option value="">All devices</option>{devices.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
    <details className="panel"><summary>Custom date range</summary><Form label="Apply range" onSubmit={async form=>{
      const from=fromUtc(value(form,'from')),to=fromUtc(value(form,'to'));
      if(Date.parse(from)>=Date.parse(to)||Date.parse(to)-Date.parse(from)>30*86400000)throw new Error('Select a range of up to 30 days.');
      setCustom({from,to});setPage(1);
    }}><label>From (UTC)<input type="datetime-local" name="from" defaultValue={dateField(custom?.from)} required/></label>
      <label>To (UTC)<input type="datetime-local" name="to" defaultValue={dateField(custom?.to)} required/></label></Form></details>
    <Results pending={report.isPending} error={report.error}>{data&&<>
      {data[0].totals.dataCoveragePct!=null&&data[0].totals.dataCoveragePct<80&&<p className="error">Data coverage is below 80%.</p>}
      <div className="kpis">{[
        ['Observed running availability',pct(data[0].totals.availabilityPct),'Running time divided by all known monitored time.'],
        ['Data coverage',pct(data[0].totals.dataCoveragePct),'Known time divided by total monitored time.'],
        ['Mean time to resolve critical auto incidents',hours(data[1].mttrHours),data[1].mttrSampleCount+' resolved samples'],
        ['Observed running hours per critical incident',hours(data[1].mtbfProxyHours),data[1].criticalIncidentCount+' simulated incident samples'],
      ].map(([label,count,detail])=><article className="panel kpi" key={label}><h2>{label}</h2><strong>{count}</strong><p className="muted">{detail}</p></article>)}</div>
      <section className="panel"><h2>Monitored time</h2>
        <div className="durations" aria-hidden="true">{displayDurations.map(([key,label])=><span key={key} className={'duration-'+key}
          style={{flexGrow:data[0].totals[key]}} title={label}/>)}</div>
        <div className="line-grid">{displayDurations.map(([key,label])=><p key={key}><span className={'legend duration-'+key}/>{label} {hours(data[0].totals[key]/3600000)}</p>)}</div>
        <Table headers={['Device','Availability','Coverage','Downtime']} rows={data[0].devices.map(item=>[
          <Link to={route(factory,'equipment/'+item.deviceId)}>{item.name}</Link>,pct(item.availabilityPct),pct(item.dataCoveragePct),hours(item.downtimeMs/3600000)])}/>
        {data[0].meta.totalPages>1&&<div className="actions"><button disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
          <span>Page {page} of {data[0].meta.totalPages}</span><button disabled={page===data[0].meta.totalPages} onClick={()=>setPage(page+1)}>Next</button></div>}
      </section>
      <section className="panel"><h2>Maintenance activity</h2>
        <p>{data[2].created} created · {data[2].completed} completed · {data[2].cancelled} cancelled · {data[2].preventiveGenerated} preventive orders</p>
        <p>{data[2].overdueNow} currently overdue</p>
        <Table headers={['State of orders created in the range','Count']} rows={data[2].byState.map(item=>[titleCase(item.state),item.count])}/>
      </section>
    </>}</Results></>;
}
function Notifications(){
  const {factory}=context();
  const [unread,setUnread]=useState(false);const [page,setPage]=useState(1);
  const rows=useRows<{id:string;title:string;body:string;readAt:string|null;createdAt:string;entityId:string;entityType:string}>(
    '/notifications?page='+page+(unread?'&unreadOnly=true':''),{poll:10000});
  const prefs=useData<NotificationPreferences>('/notification-preferences');
  const labels={emailEnabled:'Send email',criticalAlerts:'Critical alerts',assignment:'Work order assignments',
    incidentUpdates:'Incident updates',maintenanceDue:'Preventive maintenance'};
  return <><Heading title="Notifications" actions={<Form label="Mark all read" onSubmit={()=>mutate(base(factory)+'/notifications/read-all',{})}>{null}</Form>}/>
    <label className="inline-check"><input type="checkbox" checked={unread} onChange={event=>{setUnread(event.target.checked);setPage(1);}}/> Unread only</label>
    <Results pending={rows.isPending} error={rows.error} empty={!rows.data?.data.length}>
      {rows.data?.data.map(item=><article key={item.id} className="panel"><h2>{item.title}</h2><p>{item.body}</p>
        <p className="muted">{stamp(item.createdAt,factory.timezone)}</p>
        {['alert','incident','work_order'].includes(item.entityType)&&<Link to={route(factory,item.entityType==='alert'?'alerts':
          (item.entityType==='incident'?'incidents':'work-orders')+'/'+item.entityId)}>Open related record</Link>}
        {!item.readAt&&<Form label="Mark read" onSubmit={()=>mutate(base(factory)+'/notifications/'+item.id,{read:true},{method:'PATCH'})}>{null}</Form>}
      </article>)}<Pages data={rows.data} page={page} setPage={setPage}/></Results>
    <section className="panel"><h2>Preferences</h2><Results pending={prefs.isPending} error={prefs.error}>{prefs.data&&
      <Form label="Save preferences" onSubmit={form=>mutate(base(factory)+'/notification-preferences',
        Object.fromEntries(Object.keys(labels).map(key=>[key,form.has(key)])),{method:'PUT'})}>
        {(Object.keys(labels) as (keyof NotificationPreferences)[]).map(key=><label key={key} className="inline-check">
          <input type="checkbox" name={key} defaultChecked={prefs.data?.[key]}/> {labels[key]}</label>)}
      </Form>}</Results></section>
  </>;
}
function App(){
  const go=useNavigate();
  const location=useLocation();
  const session=useQuery({queryKey:['session'],queryFn:({signal})=>get<Session>('/auth/me',signal),staleTime:Infinity});
  const current=session.data;
  if(session.isPending)return <main className="signin"><p role="status">Loading workspace…</p></main>;
  if(!current)return <Login onLogin={async()=>{await cache.refetchQueries({queryKey:['session']});if(location.pathname==='/login')go('/');}}/>;
  async function logout(){
    await mutate('/auth/logout',{});await cache.cancelQueries();cache.removeQueries({predicate:query=>query.queryKey[0]!=='session'});cache.setQueryData(['session'],null);go('/login');
  }
  const target=current.factories[0]?route(current.factories[0],'overview'):'/no-factories';
  return <Routes><Route path="/" element={<Navigate to={target} replace/>}/><Route path="/login" element={<Navigate to={target} replace/>}/>
    <Route path="/profile" element={<AccountLayout session={current} title="Profile"><Profile session={current} onLogout={logout}/></AccountLayout>}/>
    <Route path="/admin/users" element={<AccountLayout session={current} title="Users" admin><UsersAdmin/></AccountLayout>}/>
    <Route path="/admin/factories" element={<AccountLayout session={current} title="Factories" admin><FactoriesAdmin/></AccountLayout>}/>
    <Route path="/no-factories" element={<main className="page"><Heading title="No assigned factories"/>{current.user.isAdmin&&<Link to="/admin/factories">Create a factory</Link>}<button onClick={()=>void logout()}>Sign out</button></main>}/>
    <Route path="/f/:code" element={<Shell session={current} onLogout={logout}/>}>
      <Route index element={<Navigate to="overview" replace/>}/><Route path="overview" element={<Dashboard/>}/><Route path="equipment" element={<Equipment/>}/>
      <Route path="equipment/:deviceId" element={<DevicePage/>}/><Route path="live" element={<Equipment live/>}/><Route path="alerts" element={<Alerts/>}/>
      <Route path="incidents" element={<Incidents/>}/><Route path="incidents/:incidentId" element={<IncidentPage/>}/>
      <Route path="work-orders" element={<Orders/>}/><Route path="work-orders/:id" element={<OrderPage/>}/>
      <Route path="maintenance" element={<Maintenance/>}/><Route path="maintenance/:planId" element={<PlanPage/>}/><Route path="reports" element={<Reports/>}/>
      <Route path="simulator" element={<Simulator/>}/><Route path="notifications" element={<Notifications/>}/>
      <Route path="settings/structure" element={<SettingsPage screen="structure"/>}/>
      <Route path="settings/rules" element={<SettingsPage screen="rules"/>}/>
      <Route path="settings/audit" element={<SettingsPage screen="audit"/>}/>
      <Route path="*" element={<Heading title="Page not found"/>}/>
    </Route><Route path="*" element={<main className="page"><Heading title="Page not found"/><Link to="/">Return to workspace</Link></main>}/></Routes>;
}



const defaultSensors=[
  {metricKey:'temperature_c',displayName:'Temperature',unit:'°C',minValid:-20,maxValid:150,precision:2},
  {metricKey:'vibration_mm_s',displayName:'Vibration',unit:'mm/s',minValid:0,maxValid:50,precision:2},
  {metricKey:'power_kw',displayName:'Power',unit:'kW',minValid:0,maxValid:100,precision:2},
  {metricKey:'rpm',displayName:'Rotational speed',unit:'rpm',minValid:0,maxValid:10000,precision:0},
];
function DeviceEditor({device,lines}:{device?:Device;lines:{id:string;name:string}[]}){
  const {factory}=context();const go=useNavigate();
  return <>
    <Form label={device?'Save equipment':'Add equipment'} onSubmit={async form=>{
      const parsed={name:value(form,'name'),lineId:value(form,'lineId'),manufacturer:value(form,'manufacturer')||null,
        model:value(form,'model')||null,serialNumber:value(form,'serialNumber')||null,expectedIntervalSec:Number(value(form,'expectedIntervalSec')),
        offlineTimeoutSec:Number(value(form,'offlineTimeoutSec')),simulationEnabled:form.has('simulationEnabled')};
      if(device)return mutate(base(factory)+'/devices/'+device.id,{...parsed,expectedRevision:device.configRevision},{method:'PATCH'});
      const result=await request<{data:Device}>(base(factory)+'/devices',{method:'POST',body:{
        ...parsed,deviceKey:value(form,'deviceKey'),equipmentType:value(form,'equipmentType'),sensors:defaultSensors,
      }});
      go(route(factory,'equipment/'+result.data.id));
    }}>
      <label>Name<input name="name" defaultValue={device?.name} minLength={2} required/></label>
      {!device&&<><label>Device key<input name="deviceKey" pattern="[a-z0-9][a-z0-9\-]{2,47}" required/></label>
        <label>Equipment type<select name="equipmentType">{['MOTOR','PUMP','COMPRESSOR','CONVEYOR','CNC','FAN','OTHER'].map(item=>
          <option key={item} value={item}>{titleCase(item)}</option>)}</select></label></>}
      <label>Production line<select name="lineId" required defaultValue={device?.lineId??''}><option value="">Select line</option>
        {lines.map(line=><option key={line.id} value={line.id}>{line.name}</option>)}</select></label>
      <label>Manufacturer<input name="manufacturer" defaultValue={device?.manufacturer}/></label>
      <label>Model<input name="model" defaultValue={device?.model}/></label>
      <label>Serial number<input name="serialNumber" defaultValue={device?.serialNumber}/></label>
      <label>Sample interval in seconds<input type="number" name="expectedIntervalSec" min={1} max={300} defaultValue={device?.expectedIntervalSec??2} required/></label>
      <label>Offline timeout in seconds<input type="number" name="offlineTimeoutSec" min={5} max={3600} defaultValue={device?.offlineTimeoutSec??10} required/></label>
      <label className="inline-check"><input type="checkbox" name="simulationEnabled" defaultChecked={device?.simulationEnabled}/> Enable simulation</label>
      {!device&&<p className="muted">Starts with temperature, vibration, power and RPM sensors. Sensor settings can be edited after creation.</p>}
    </Form>
    {device&&<Form label="Archive equipment" onSubmit={async()=>{
      if(!window.confirm('Archive this equipment and preserve its history?'))return;
      await request(base(factory)+'/devices/'+device.id+'?expectedRevision='+device.configRevision,{method:'DELETE'});
      go(route(factory,'equipment'));
    }}>{null}</Form>}
  </>;
}
function SensorEditor({device}:{device:Device}){
  const {factory}=context();
  const path=base(factory)+'/devices/'+device.id+'/sensors';
  const fields=(sensor?:Sensor)=><><label>Display name<input name="displayName" required defaultValue={sensor?.displayName}/></label>
    <label>Valid minimum<input name="minValid" type="number" step="any" required defaultValue={sensor?.minValid}/></label>
    <label>Valid maximum<input name="maxValid" type="number" step="any" required defaultValue={sensor?.maxValid}/></label>
    <label>Precision<input name="precision" type="number" min={0} max={4} required defaultValue={sensor?.precision??2}/></label>
    <label className="inline-check"><input name="enabled" type="checkbox" defaultChecked={sensor?.enabled??true}/> Enabled</label></>;
  const read=(form:FormData)=>({displayName:value(form,'displayName'),minValid:Number(value(form,'minValid')),maxValid:Number(value(form,'maxValid')),
    precision:Number(value(form,'precision')),enabled:form.has('enabled')});
  return <section className="panel"><h2>Sensors</h2>{device.sensors?.map(sensor=><details key={sensor.id}><summary>{sensor.displayName} · {sensor.unit}</summary>
    <Form label="Save sensor" onSubmit={form=>mutate(path+'/'+sensor.id,read(form),{method:'PATCH'})}>{fields(sensor)}</Form></details>)}
    <details><summary>Add sensor</summary><Form label="Add sensor" onSubmit={form=>mutate(path,{...read(form),metricKey:value(form,'metricKey'),unit:value(form,'unit')})}>
      <label>Metric key<input name="metricKey" pattern="[a-z][a-z0-9_]{1,31}" required/></label>
      <label>Unit<select name="unit">{['°C','mm/s','kW','rpm','%','bar','A','V'].map(unit=><option key={unit}>{unit}</option>)}</select></label>
      {fields()}
    </Form></details></section>;
}
function RuleEditor({rule,devices=[]}:{rule?:Rule;devices?:Device[]}){
  const {factory}=context();const [device,setDevice]=useState(rule?.deviceId??'');
  const [kind,setKind]=useState(rule?.kind??'THRESHOLD');
  const sensors=useRows<Sensor>('/devices/'+device+'/sensors',{enabled:!!device&&kind==='THRESHOLD'&&!rule});
  return <Form label={rule?'Save rule':'Create rule'} onSubmit={form=>mutate(base(factory)+'/devices/'+device+'/rules'+(rule?'/'+rule.id:''),{
    name:value(form,'name'),severity:value(form,'severity'),enabled:form.has('enabled'),...(rule?{expectedRevision:rule.revision}:{kind}),
    ...(kind==='THRESHOLD'?{
      ...(!rule?{sensorId:value(form,'sensorId')}:{}),comparator:value(form,'comparator'),threshold:Number(value(form,'threshold')),
      clearThreshold:Number(value(form,'clearThreshold')),triggerCount:Number(value(form,'triggerCount')),clearCount:Number(value(form,'clearCount')),
    }:{}),
  },{method:rule?'PATCH':'POST'})}>
    {!rule&&<><label>Device<select name="deviceId" value={device} onChange={event=>setDevice(event.target.value)} required>
      <option value="">Select device</option>{devices.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
      <label>Rule type<select value={kind} onChange={event=>setKind(event.target.value)}><option value="THRESHOLD">Threshold</option>
        <option value="OFFLINE">Offline</option></select></label></>}
    <label>Name<input name="name" minLength={2} maxLength={80} defaultValue={rule?.name} required/></label>
    <label>Severity<select name="severity" defaultValue={rule?.severity??'WARNING'}>
      {['INFO','WARNING','CRITICAL'].map(item=><option key={item}>{item}</option>)}</select></label>
    {kind==='THRESHOLD'&&<>
      {!rule&&<label>Sensor<select name="sensorId" required><option value="">Select sensor</option>{sensors.data?.data.map(sensor=>
        <option key={sensor.id} value={sensor.id}>{sensor.displayName} ({sensor.unit})</option>)}</select></label>}
      <label>Comparator<select name="comparator" defaultValue={rule?.comparator??'GT'}><option value="GT">Greater than</option>
        <option value="LT">Less than</option></select></label>
      <label>Threshold<input name="threshold" type="number" step="any" required defaultValue={rule?.threshold}/></label>
      <label>Recovery threshold<input name="clearThreshold" type="number" step="any" required defaultValue={rule?.clearThreshold}/></label>
      <label>Trigger samples<input name="triggerCount" type="number" min={1} max={20} required defaultValue={rule?.triggerCount??3}/></label>
      <label>Recovery samples<input name="clearCount" type="number" min={1} max={20} required defaultValue={rule?.clearCount??3}/></label>
    </>}
    <label className="inline-check"><input name="enabled" type="checkbox" defaultChecked={rule?.enabled??true}/> Enabled</label>
  </Form>;
}
function RuleTable({rules,editable=false}:{rules:Rule[];editable?:boolean}){
  const {factory}=context();
  return <Results empty={!rules.length}><Table headers={['Rule','Type','Threshold','Severity','Status',...(editable?['Action']:[])]} rows={rules.map(rule=>[
    rule.name,titleCase(rule.kind),rule.threshold??'—',<Badge value={rule.severity}/>,<Badge value={rule.enabled?'ENABLED':'DISABLED'}/>,
    ...(editable?[rule.activeAlertId?<span>Recover active alert first</span>:<details><summary>Edit</summary><RuleEditor rule={rule}/>
      <Form label="Archive rule" onSubmit={()=>window.confirm('Archive this alert rule?')?request(base(factory)+'/devices/'+rule.deviceId+
        '/rules/'+rule.id+'?expectedRevision='+rule.revision,{method:'DELETE'}):Promise.resolve()}>{null}</Form></details>]:[]),
  ])}/></Results>;
}
function SettingsPage({screen}:{screen:'structure'|'rules'|'audit'}){
  const {factory}=context();
  if(factory.role!=='MANAGER')return <Heading title="Access denied"/>;
  return <><Heading title={screen==='structure'?'Factory structure':screen==='rules'?'Alert rules':'Audit log'}/>
    <nav className="actions secondary-nav" aria-label="Settings">
      {['structure','rules','audit'].map(item=><NavLink key={item} to={route(factory,'settings/'+item)}>{titleCase(item)}</NavLink>)}</nav>
    {screen==='structure'?<Structure/>:screen==='rules'?<RulesPage/>:<AuditPage/>}</>;
}
function Structure(){
  const {factory}=context();const source=base(factory);
  const details=useData<{name:string;description:string;timezone:string}>('');
  const areas=useRows<Area>('/areas');const lines=useRows<LineData>('/lines');
  const archive=(path:string,label:string)=>window.confirm('Archive '+label+'?')?request(source+path,{method:'DELETE'}):Promise.resolve();
  return <>
    <section className="panel"><h2>Factory settings</h2><Results pending={details.isPending} error={details.error}>{details.data&&
      <Form label="Save factory" onSubmit={form=>mutate(source,{name:value(form,'name'),description:value(form,'description'),timezone:value(form,'timezone')},{method:'PATCH'})}>
        <label>Name<input name="name" required defaultValue={details.data.name}/></label><label>Description<textarea name="description" defaultValue={details.data.description}/></label>
        <label>IANA time zone<input name="timezone" required defaultValue={details.data.timezone}/></label>
      </Form>}</Results></section>
    <section className="panel"><h2>Areas</h2><Results pending={areas.isPending} error={areas.error} empty={!areas.data?.data.length}>
      <Table headers={['Code','Name','Action']} rows={areas.data?.data.map(area=>[area.code,area.name,<details><summary>Edit</summary>
        <Form onSubmit={form=>mutate(source+'/areas/'+area.id,{name:value(form,'name')},{method:'PATCH'})}>
          <label>Name<input name="name" required defaultValue={area.name}/></label></Form>
        <Form label="Archive area" onSubmit={()=>archive('/areas/'+area.id,area.name)}>{null}</Form></details>])??[]}/></Results>
      <details><summary>Add area</summary><Form label="Add area" onSubmit={form=>mutate(source+'/areas',{name:value(form,'name'),code:value(form,'code')})}>
        <label>Code<input name="code" required/></label><label>Name<input name="name" required/></label></Form></details></section>
    <section className="panel"><h2>Production lines</h2><Results pending={lines.isPending} error={lines.error} empty={!lines.data?.data.length}>
      <Table headers={['Code','Name','Area','Action']} rows={lines.data?.data.map(line=>[line.code,line.name,
        areas.data?.data.find(area=>area.id===line.areaId)?.name??'—',<details><summary>Edit</summary>
          <Form onSubmit={form=>mutate(source+'/lines/'+line.id,{name:value(form,'name'),areaId:value(form,'areaId')},{method:'PATCH'})}>
            <label>Name<input name="name" required defaultValue={line.name}/></label><AreaPicker areas={areas.data?.data??[]} current={line.areaId}/>
          </Form><Form label="Archive line" onSubmit={()=>archive('/lines/'+line.id,line.name)}>{null}</Form></details>])??[]}/></Results>
      <details><summary>Add production line</summary><Form label="Add line" onSubmit={form=>mutate(source+'/lines',{name:value(form,'name'),
        code:value(form,'code'),areaId:value(form,'areaId')})}><label>Code<input name="code" required/></label><label>Name<input name="name" required/></label>
        <AreaPicker areas={areas.data?.data??[]}/></Form></details></section>
  </>;
}
function AreaPicker({areas,current}:{areas:Area[];current?:string}){
  return <label>Area<select name="areaId" defaultValue={current??''} required><option value="">Select area</option>
    {areas.map(area=><option key={area.id} value={area.id}>{area.name}</option>)}</select></label>;
}
function RulesPage(){
  const [device,setDevice]=useState('');const [page,setPage]=useState(1);
  const devices=useRows<Device>('/devices?pageSize=100');
  const rules=useRows<Rule>('/rules?page='+page+(device?'&deviceId='+device:''));
  return <><div className="filters"><label>Device<select value={device} onChange={event=>{setDevice(event.target.value);setPage(1);}}>
    <option value="">All devices</option>{devices.data?.data.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
    <Results pending={rules.isPending} error={rules.error}>
      <RuleTable editable rules={rules.data?.data??[]}/><Pages data={rules.data} page={page} setPage={setPage}/></Results>
    <details className="panel"><summary>Create rule</summary><RuleEditor devices={devices.data?.data??[]}/></details></>;
}
function AuditPage(){
  const {factory}=context();const [page,setPage]=useState(1);
  const rows=useRows<{id:string;occurredAt:string;actorUserId:string;action:string;entityType:string;summary:string;changes:Record<string,unknown>}>('/audit?page='+page);
  return <Results pending={rows.isPending} error={rows.error} empty={!rows.data?.data.length}><Table headers={['Time','Action','Entity','Details']}
    rows={rows.data?.data.map(item=>[stamp(item.occurredAt,factory.timezone),item.action,item.entityType,
      <details><summary>{item.summary}</summary><pre>{JSON.stringify(item.changes,null,2)}</pre></details>])??[]}/>
    <Pages data={rows.data} page={page} setPage={setPage}/></Results>;
}
function AccountLayout({session,title,admin,children}:{session:Session;title:string;admin?:boolean;children:ReactNode}){
  return <main className="page account-page"><nav className="actions" aria-label="Account"><Link to="/">Workspace</Link>
    <Link to="/profile">Profile</Link>{session.user.isAdmin&&<><Link to="/admin/users">Users</Link><Link to="/admin/factories">Factories</Link></>}</nav>
    {admin&&!session.user.isAdmin?<Heading title="Access denied"/>:<><Heading title={title}/>{children}</>}</main>;
}
function Profile({session,onLogout}:{session:Session;onLogout:()=>Promise<void>}){
  const go=useNavigate();
  return <><section className="panel"><h2>Account</h2><p>{session.user.email}</p>
    <Form label="Save display name" onSubmit={form=>mutate('/me',{displayName:value(form,'displayName')},{method:'PATCH'})}>
      <label>Display name<input name="displayName" defaultValue={session.user.displayName} minLength={2} required/></label>
    </Form></section>
    <section className="panel"><h2>Change password</h2><Form label="Change password" onSubmit={async form=>{
      await mutate('/me/password',{currentPassword:value(form,'current'),newPassword:value(form,'password')},{method:'PATCH'});
      await cache.cancelQueries();cache.setQueryData(['session'],null);go('/login');
    }}><label>Current password<input name="current" type="password" autoComplete="current-password" required/></label>
      <label>New password<input name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={128}/></label>
    </Form></section><Form label="Sign out" onSubmit={onLogout}>{null}</Form></>;
}
type AdminUser={id:string;email:string;displayName:string;isAdmin:boolean;disabledAt?:string};
function UsersAdmin(){
  const [page,setPage]=useState(1);
  const users=useQuery({queryKey:['admin-users',page],queryFn:({signal})=>list<AdminUser>('/admin/users?includeDisabled=true&page='+page,signal)});
  return <><Results pending={users.isPending} error={users.error} empty={!users.data?.data.length}>
    <Table headers={['Name','Email','Role','Status','Action']} rows={users.data?.data.map(user=>[user.displayName,user.email,user.isAdmin?'Global admin':'Factory member',
      <Badge value={user.disabledAt?'DISABLED':'ENABLED'}/>,<details><summary>Edit</summary>
        <Form onSubmit={form=>mutate('/admin/users/'+user.id,{displayName:value(form,'displayName'),isAdmin:form.has('admin'),disabled:form.has('disabled')},{method:'PATCH'})}>
          <label>Display name<input name="displayName" defaultValue={user.displayName} required/></label>
          <label className="inline-check"><input type="checkbox" name="admin" defaultChecked={user.isAdmin}/> Global admin</label>
          <label className="inline-check"><input type="checkbox" name="disabled" defaultChecked={!!user.disabledAt}/> Disabled</label>
        </Form>
        <Form label="Reset password" onSubmit={form=>mutate('/admin/users/'+user.id+'/reset-password',{newPassword:value(form,'password')})}>
          <label>Temporary password<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required/></label>
        </Form></details>])??[]}/><Pages data={users.data} page={page} setPage={setPage}/></Results>
    <details className="panel"><summary>Provision user</summary><Form label="Create user" onSubmit={form=>mutate('/admin/users',{
      email:value(form,'email'),displayName:value(form,'displayName'),password:value(form,'password'),isAdmin:form.has('admin'),
    })}><label>Email<input type="email" name="email" required/></label><label>Display name<input name="displayName" minLength={2} required/></label>
      <label>Temporary password<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required/></label>
      <label className="inline-check"><input type="checkbox" name="admin"/> Global admin</label></Form></details></>;
}
function FactoriesAdmin(){
  const factories=useQuery({queryKey:['admin-factories'],queryFn:({signal})=>list<Factory & {archivedAt?:string}>('/factories?pageSize=100&includeArchived=true',signal)});
  const users=useQuery({queryKey:['admin-users'],queryFn:({signal})=>list<AdminUser>('/admin/users?pageSize=100',signal)});
  const [factory,setFactory]=useState('');
  const members=useQuery({queryKey:['admin-members',factory],queryFn:({signal})=>list<Member>('/factories/'+factory+'/members?pageSize=100',signal),enabled:!!factory});
  return <><Results pending={factories.isPending} error={factories.error} empty={!factories.data?.data.length}>
    <Table headers={['Code','Factory','Time zone','Status','Action']} rows={factories.data?.data.map(item=>[item.code,item.name,item.timezone,
      <Badge value={item.archivedAt?'ARCHIVED':'ENABLED'}/>,item.archivedAt?'—':<Form label="Archive factory" onSubmit={()=>
        window.confirm('Archive '+item.name+'?')?request('/factories/'+item.id,{method:'DELETE'}):Promise.resolve()}>{null}</Form>])??[]}/></Results>
    <details className="panel"><summary>Create factory</summary><Form label="Create factory" onSubmit={form=>mutate('/factories',{
      code:value(form,'code'),name:value(form,'name'),timezone:value(form,'timezone'),description:value(form,'description'),
    })}><label>Code<input name="code" pattern="[A-Z0-9\-]{2,12}" required/></label><label>Name<input name="name" required/></label>
      <label>IANA time zone<input name="timezone" defaultValue="UTC" required/></label><label>Description<textarea name="description"/></label></Form></details>
    <section className="panel"><h2>Manage memberships</h2><label>Factory<select value={factory} onChange={event=>setFactory(event.target.value)}>
      <option value="">Select factory</option>{factories.data?.data.filter(item=>!item.archivedAt).map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>{factory&&<>
      <Results pending={members.isPending} error={members.error} empty={!members.data?.data.length}><Table headers={['Member','Role','Action']}
        rows={members.data?.data.map(member=>[member.user?.displayName??'—',member.role,<Form label="Revoke access" onSubmit={()=>
          window.confirm('Revoke access for this member?')?request('/factories/'+factory+'/members/'+member.user!.id,{method:'DELETE'}):Promise.resolve()}>{null}</Form>])??[]}/>
      </Results>
      <Form label="Grant or update access" onSubmit={form=>mutate('/factories/'+factory+'/members/'+value(form,'userId'),{role:value(form,'role')},{method:'PUT'})}>
        <label>User<select name="userId" required><option value="">Select user</option>{users.data?.data.map(user=>
          <option value={user.id} key={user.id}>{user.displayName} · {user.email}</option>)}</select></label>
        <label>Factory role<select name="role">{['VIEWER','OPERATOR','TECHNICIAN','MANAGER'].map(role=><option key={role}>{role}</option>)}</select></label>
      </Form></>}</section></>;
}

createRoot(document.getElementById('root')!).render(<BrowserRouter><QueryClientProvider client={cache}><App/></QueryClientProvider></BrowserRouter>);
