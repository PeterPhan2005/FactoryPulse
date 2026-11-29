import { QueryClient } from '@tanstack/react-query';

export const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1000 } } });
export const apiRoot = '/api/v1';
export type Page<T> = { data:T[];meta:{page:number;pageSize:number;total:number;totalPages:number} };
export type Factory = {id:string;code:string;name:string;timezone:string;role:'MANAGER'|'OPERATOR'|'TECHNICIAN'|'VIEWER'};
export type Session = {user:{id:string;displayName:string;email:string;isAdmin:boolean};factories:Factory[]};

export class ApiFailure extends Error {
  constructor(readonly status:number,readonly code:string,message:string,readonly details?:unknown){super(message);}
}

function csrf() {
  return document.cookie.split(';').map(item=>item.trim()).find(item=>item.startsWith('fp_csrf='))?.slice('fp_csrf='.length);
}
let refresh:Promise<boolean> | undefined;
async function renew() {
  const previousToken=csrf();
  const run=async()=>{
    const token=csrf();
    if (!token) return false;
    if (token!==previousToken) return true;
    const result=await fetch(apiRoot+'/auth/refresh',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':token},body:'{}'});
    return result.ok;
  };
  const coordinated=async()=>navigator.locks ? await navigator.locks.request('factorypulse-refresh',run) : await run();
  refresh ??= coordinated().finally(()=>{refresh=undefined;});
  return refresh;
}

export async function request<T>(path:string,opts:{method?:string;body?:unknown;key?:string;signal?:AbortSignal}={}):Promise<T> {
  const make=()=>fetch(apiRoot+path,{
    signal:opts.signal,method:opts.method ?? 'GET',
    ...(opts.body===undefined?{}:{body:JSON.stringify(opts.body)}),
    headers:{ ...(opts.body===undefined?{}:{'Content-Type':'application/json'}),
      ...(opts.method&&opts.method!=='GET'?{'X-CSRF-Token':csrf() ?? ''}:{}),
      ...(opts.key?{'Idempotency-Key':opts.key}:{}) },
  });
  let result=await make();
  if (result.status===401 && !['/auth/login','/auth/csrf','/auth/logout'].includes(path) && await renew()) result=await make();
  if (result.status===204) return undefined as T;
  const payload=await result.json().catch(()=>({}));
  if (!result.ok) throw new ApiFailure(result.status,payload.error?.code ?? 'HTTP_ERROR',payload.error?.message ?? 'Request failed.',payload.error?.details);
  return payload as T;
}
export const get = async <T>(path:string,signal?:AbortSignal) => (await request<{data:T}>(path,{signal})).data;
export const list = <T>(path:string,signal?:AbortSignal) => request<Page<T>>(path,{signal});
export const mutate = (path:string,body:unknown,options:{method?:string;key?:string}={}) => request(path,{method:options.method ?? 'POST',body,key:options.key});
