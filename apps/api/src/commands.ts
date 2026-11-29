import type { Request } from 'express';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { conflict, db, missing, parse, requestId, sha256 } from './context.js';
import type { Actor, Tx } from './context.js';

export const expectedVersion = z.int().positive();
export const expected = z.strictObject({ expectedVersion });

export function checkVersion(current: number, wanted: number) {
  if (current !== wanted) throw conflict('VERSION_CONFLICT', 'The record changed. Refresh and try again.', { currentVersion: current });
}

export async function lockDevice(tx: Tx, factoryId: string, deviceId: string) {
  const { rows } = await sql<{ id: string; archived_at: Date | null }>`
    SELECT d.id, d.archived_at FROM devices d JOIN device_live_state l ON l.device_id=d.id
    WHERE d.factory_id=${factoryId} AND d.id=${deviceId} FOR UPDATE OF l
  `.execute(tx);
  const device = rows[0];
  if (!device) throw missing();
  if (device.archived_at) throw conflict('DEVICE_ARCHIVED', 'The device is archived.');
}

export async function recordChange(tx: Tx, req: Request, actor: Actor, factoryId: string, type: string,
  entity: string, entityId: string, changes: Record<string, unknown> = {}) {
  await sql`
    INSERT INTO audit_logs(factory_id,actor_user_id,action,entity_type,entity_id,summary,changes_json,request_id)
    VALUES (${factoryId},${actor.id},${type},${entity},${entityId},${type.replaceAll('.', ' ')},${changes},${requestId(req) ?? null})
  `.execute(tx);
  await sql`
    INSERT INTO outbox_events(factory_id,type,aggregate_id,actor_user_id,payload_json)
    VALUES (${factoryId},${type + '.v1'},${entityId},${actor.id},${changes})
  `.execute(tx);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([key, child]) => [key, canonical(child)]));
  }
  return value;
}

export async function idempotent<T>(req: Request, actor: Actor, factoryId: string, operation: string, input: unknown, execute: (tx: Tx) => Promise<T>) {
  const key = parse(z.string().min(16).max(128).regex(/^[\x21-\x7e]+$/), req.headers['idempotency-key']);
  const digest = sha256(JSON.stringify(canonical(input)));
  return db.transaction().execute(async tx => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([factoryId, actor.id, operation, key])},1))`.execute(tx);
    const { rows } = await sql<{ request_hash: string; response_json: T; expired: boolean; id: string }>`
      SELECT id, request_hash, response_json, expires_at <= now() AS expired FROM idempotency_keys
      WHERE factory_id=${factoryId} AND actor_user_id=${actor.id} AND operation=${operation} AND key=${key} FOR UPDATE
    `.execute(tx);
    const old = rows[0];
    if (old && !old.expired) {
      if (old.request_hash !== digest) throw conflict('IDEMPOTENCY_CONFLICT', 'The key was already used with a different request.');
      return old.response_json;
    }
    if (old) await sql`DELETE FROM idempotency_keys WHERE id=${old.id}`.execute(tx);
    const result = await execute(tx);
    await sql`
      INSERT INTO idempotency_keys(factory_id,actor_user_id,operation,key,request_hash,response_json,status_code,expires_at)
      VALUES (${factoryId},${actor.id},${operation},${key},${digest},${JSON.stringify(result)}::jsonb,201,now()+INTERVAL '24 hours')
    `.execute(tx);
    return result;
  });
}
