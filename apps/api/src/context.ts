import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { createClient } from 'redis';
import type { Request } from 'express';
import { z } from 'zod';
import { connect, sql } from '../../../packages/db/src/connection.js';
import { integer, log, required, secret } from '../../../packages/config/src/runtime.js';

export const db = connect(required('DATABASE_URL'));
export const appOrigin = new URL(required('APP_ORIGIN')).origin;
export const production = process.env.NODE_ENV === 'production';
export const simulationEnabled = !production && process.env.SIMULATION_ENABLED === 'true';
export const secureCookies = production || appOrigin.startsWith('https://');
export const simulationLimit = integer('SIM_DEVICE_LIMIT', 12, 1, 500);
export const jwtSecret = new TextEncoder().encode(secret('JWT_SECRET', 32));
export const csrfSecret = secret('CSRF_SECRET', 32);
export const internalToken = simulationEnabled ? secret('SIM_INTERNAL_TOKEN', 32) : '';
export const redis = createClient({ url: required('REDIS_URL'), disableOfflineQueue: true, commandsQueueMaxLength: 256,
  socket: { connectTimeout: 1500 } });
redis.on('error', () => log('api.redis_unavailable'));

export class ApiError extends HttpException {
  constructor(status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message, status);
  }
}
export const missing = () => new ApiError(404, 'NOT_FOUND', 'Resource not found.');
export const conflict = (code: string, message: string, details?: unknown) => new ApiError(409, code, message, details);
export const forbidden = () => new ApiError(403, 'FORBIDDEN', 'Insufficient permission.');
export const invalid = (message: string, details?: unknown) => new ApiError(400, 'VALIDATION_ERROR', message, details);
export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid('Invalid request.', result.error.issues.map(({ path, message }) => ({ path, message })));
  return result.data;
}

export const id = (value: unknown) => parse(z.uuid(), value);
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export type Role = 'MANAGER' | 'OPERATOR' | 'TECHNICIAN' | 'VIEWER';
export type Actor = { id: string; email: string; displayName: string; isAdmin: boolean; disabledAt: Date | null };
export type Tx = Parameters<Parameters<ReturnType<typeof db.transaction>['execute']>[0]>[0];
export const response = <T>(data: T) => ({ data });

export function camel<T extends Record<string, unknown>>(row: T) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key.replace(/_json$/, '').replace(/_([a-z])/g, (_, char: string) => char.toUpperCase()), value,
  ]));
}

export const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
export const boolQuery = z.enum(['true', 'false']).transform(value => value === 'true');
export function pageResponse<T>(data: T[], total: number, page: number, pageSize: number) {
  return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export async function limit(key: string, count: number) {
  let current: unknown;
  try {
    current = await redis.eval(`
      local count=redis.call('INCR',KEYS[1])
      if count==1 then redis.call('PEXPIRE',KEYS[1],60000) end
      return count
    `, { keys: ['factorypulse:rate:' + key], arguments: [] });
  } catch {
    throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Rate limiting is temporarily unavailable.');
  }
  if (Number(current) > count) throw new ApiError(429, 'RATE_LIMIT', 'Too many requests. Try again in a minute.');
}

export async function factoryScope(actor: Actor, factoryId: string, roles?: Role[], executor: typeof db | Tx = db) {
  const { rows } = await sql<{ role: Role; membership_role: Role | null }>`
    SELECT CASE WHEN ${actor.isAdmin} THEN 'MANAGER'::factory_role ELSE m.role END AS role, m.role AS membership_role
    FROM factories f LEFT JOIN factory_memberships m ON m.factory_id = f.id AND m.user_id = ${actor.id} AND m.revoked_at IS NULL
    WHERE f.id = ${factoryId} AND (${actor.isAdmin} OR m.role IS NOT NULL)
  `.execute(executor);
  const scope = rows[0];
  if (!scope) throw missing();
  if (roles && !roles.includes(scope.role)) throw forbidden();
  return scope;
}

export function requestId(req: Request) {
  return req.res?.getHeader('X-Request-Id')?.toString();
}

export function safeError(error: unknown) {
  if (error instanceof ApiError) {
    return { status: error.getStatus(), code: error.code, message: error.message, details: error.details };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    return { status, code: status === 404 ? 'NOT_FOUND' : status === 413 ? 'BODY_TOO_LARGE' : 'HTTP_ERROR',
      message: status === 404 ? 'Resource not found.' : status === 413 ? 'Request body too large.' : 'Request could not be processed.' };
  }
  if (typeof error === 'object' && error !== null) {
    const code = 'code' in error ? error.code : undefined;
    if (code === '23505') return { status: 409, code: 'DUPLICATE', message: 'A record already exists with these values.' };
    if ('message' in error && ['Query read timeout','Connection terminated due to connection timeout'].includes(String(error.message))) {
      return { status: 503, code: 'DEPENDENCY_UNAVAILABLE', message: 'A dependency is temporarily unavailable.' };
    }
    if (code === '57014') return { status: 504, code: 'QUERY_TIMEOUT', message: 'The query timed out.' };
    if (typeof code === 'string' && (code.startsWith('08') || ['ECONNREFUSED','ETIMEDOUT','57P01'].includes(code))) {
      return { status: 503, code: 'DEPENDENCY_UNAVAILABLE', message: 'A dependency is temporarily unavailable.' };
    }
    if ('type' in error && error.type === 'entity.parse.failed') return { status: 400, code: 'INVALID_JSON', message: 'Malformed JSON.' };
    if ('type' in error && error.type === 'entity.too.large') return { status: 413, code: 'BODY_TOO_LARGE', message: 'Request body too large.' };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Unexpected server error.' };
}
