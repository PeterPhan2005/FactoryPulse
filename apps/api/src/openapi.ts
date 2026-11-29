import type { OpenAPIObject, SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';

import { deviceInput, expected, expectedVersion, incidentInput, loginInput, orderInput, startInput } from '../../../packages/contracts/src/rest.js';

const uuid = z.uuid();
const empty = z.strictObject({});
const factory = '/api/v1/factories/{factoryId}';
const order = factory + '/work-orders/{workOrderId}';
const scenario = factory + '/devices/{deviceId}/simulator/scenarios';
const requestSchemas: Record<string,z.ZodType> = {
  'POST /api/v1/auth/login':loginInput,
  'POST /api/v1/auth/refresh':empty,
  'POST /api/v1/auth/logout':empty,
  ['POST '+factory+'/devices']:deviceInput,
  ['POST '+factory+'/incidents']:incidentInput,
  ['POST '+factory+'/work-orders']:orderInput,
  ['POST '+scenario]:startInput,
  ['POST '+scenario+'/{scenarioId}/stop']:expected,
  ['POST '+factory+'/alerts/{alertId}/acknowledge']:z.strictObject({expectedRevision:expectedVersion.optional()}),
  ['POST '+factory+'/incidents/{incidentId}/acknowledge']:expected,
  ['POST '+factory+'/incidents/{incidentId}/resolve']:expected.extend({resolutionNote:z.string().min(10).max(5000)}),
  ['POST '+factory+'/incidents/{incidentId}/notes']:z.strictObject({body:z.string().min(1).max(3000)}),
  ['POST '+order+'/assign']:expected.extend({assigneeUserId:uuid,note:z.string().optional()}),
  ['POST '+order+'/start']:expected,
  ['POST '+order+'/pause']:expected.extend({note:z.string().min(5).max(3000)}),
  ['POST '+order+'/resume']:expected,
  ['POST '+order+'/complete']:expected.extend({completionNote:z.string().min(10).max(5000)}),
  ['POST '+order+'/cancel']:expected.extend({reason:z.string().min(5).max(3000)}),
  ['POST '+order+'/notes']:z.strictObject({note:z.string().min(1).max(3000)}),
  ['POST '+factory+'/notifications/read-all']:empty,
};
const idempotent = new Set(['POST '+factory+'/incidents','POST '+factory+'/work-orders','POST '+scenario]);

export function enrichOpenApi(doc: OpenAPIObject) {
  const methods = ['get','post','patch','put','delete'] as const;
  const errorSchema: SchemaObject = {
    type:'object',required:['error'],properties:{error:{type:'object',required:['code','message','requestId'],
      properties:{code:{type:'string'},message:{type:'string'},requestId:{type:'string',format:'uuid'},details:{}}}},
  };
  for (const [path,item] of Object.entries(doc.paths)) {
    for (const method of methods) {
      const operation = item?.[method];
      if (!operation) continue;
      const name=method.toUpperCase()+' '+path;
      const body=requestSchemas[name];
      if (body) operation.requestBody={
        required:body!==empty,
        content:{'application/json':{schema: z.toJSONSchema(body,{target:'openapi-3.0',io:'input',unrepresentable:'any'}) as SchemaObject}},
      };
      if (!path.startsWith('/api/v1/health/')) {
        const noSession=path==='/api/v1/auth/csrf'||path==='/api/v1/auth/login';
        if (!noSession) operation.security=[{[path==='/api/v1/auth/refresh'?'refreshCookie':'accessCookie']:[]}];
        if (method!=='get') {
          operation.parameters=[...(operation.parameters??[]),{name:'X-CSRF-Token',in:'header',required:true,
            description:'Signed double-submit CSRF value from the fp_csrf cookie.',schema:{type:'string'}}];
        }
      }
      if (idempotent.has(name)) operation.parameters=[...(operation.parameters??[]),{
        name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',minLength:16,maxLength:128},
        description:'A new key for the operation. An unchanged request replays for 24 hours.',
      }];
      operation.responses.default={description:'FactoryPulse error envelope',content:{
        'application/json':{schema:errorSchema},
      }};
    }
  }
  return doc;
}
