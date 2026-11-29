import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { jwtVerify, SignJWT } from 'jose';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { sql } from '../../../packages/db/src/connection.js';
import { ApiError, appOrigin, csrfSecret, db, jwtSecret, limit, parse, response, secureCookies, sha256 } from './context.js';
import type { Actor } from './context.js';

const issuer = 'factorypulse';
const audience = 'factorypulse-web';
const anonymous = 'anonymous';
const baseCookie = { secure: secureCookies, sameSite: 'lax' as const };
const refreshPath = '/api/v1/auth';
const refreshLifetime = 7 * 24 * 60 * 60 * 1000;
const accessLifetime = 15 * 60 * 1000;
const emailSchema = z.email().trim().toLowerCase().max(254);
export const newPassword = z.string().min(12).max(128);
const loginInput = z.strictObject({ email: emailSchema, password: z.string().min(1).max(128) });
const empty = z.strictObject({});
const dummyHash = hash(randomBytes(32).toString('hex'));

const unauthenticated = () => new ApiError(401, 'UNAUTHENTICATED', 'Sign in required.');

export function cookie(req: Request, name: string) {
  return req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function sameSecret(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function csrfSignature(nonce: string, binding: string) {
  return createHmac('sha256', csrfSecret).update(binding + ':' + nonce).digest('base64url');
}

function issueCsrf(res: Response, binding: string) {
  const nonce = randomBytes(24).toString('base64url');
  const token = nonce + '.' + csrfSignature(nonce, binding);
  res.cookie('fp_csrf', token, { ...baseCookie, path: '/', maxAge: refreshLifetime });
  return token;
}

export function requireCsrf(req: Request, binding: string) {
  if (req.headers.origin !== appOrigin) throw new ApiError(403, 'ORIGIN_REJECTED', 'Invalid request origin.');
  const token = cookie(req, 'fp_csrf');
  const header = req.headers['x-csrf-token'];
  if (!token || typeof header !== 'string' || token.length > 100 || !sameSecret(token, header)) {
    throw new ApiError(403, 'CSRF', 'Missing or invalid CSRF token.');
  }
  const [nonce, signature, extra] = token.split('.');
  if (!nonce || !signature || extra !== undefined || !sameSecret(signature, csrfSignature(nonce, binding))) {
    throw new ApiError(403, 'CSRF', 'Missing or invalid CSRF token.');
  }
}

type SessionRow = Actor & { sessionId: string; familyId: string };
export async function verifyAccess(token: string | undefined): Promise<SessionRow> {
  if (!token || token.length > 2048) throw unauthenticated();
  let claims: { userId: string; sessionId: string };
  try {
    const { payload } = await jwtVerify(token, jwtSecret, { issuer, audience, algorithms: ['HS256'] });
    claims = z.object({ sub: z.uuid(), sid: z.uuid() }).transform(payload => ({ userId: payload.sub, sessionId: payload.sid })).parse(payload);
  } catch {
    throw unauthenticated();
  }
  const { rows } = await sql<SessionRow>`
    SELECT u.id,u.email,u.display_name AS "displayName",u.is_admin AS "isAdmin",u.disabled_at AS "disabledAt",
           s.id AS "sessionId",s.family_id AS "familyId"
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ${claims.sessionId} AND u.id = ${claims.userId} AND u.disabled_at IS NULL
      AND s.revoked_at IS NULL AND s.expires_at > now()
  `.execute(db);
  const actor = rows[0];
  if (!actor) throw unauthenticated();
  return actor;
}
export async function authenticate(req: Request) {
  const actor = await verifyAccess(cookie(req, 'fp_access'));
  if (!['GET','HEAD','OPTIONS'].includes(req.method)) requireCsrf(req, actor.familyId);
  await limit('session:' + actor.sessionId, 120);
  return actor;
}

async function sessionResponse(actor: Actor) {
  const factories = await sql`
    SELECT f.id,f.code,f.name,f.timezone,
           CASE WHEN ${actor.isAdmin} THEN 'MANAGER' ELSE m.role::text END AS role,
           ${actor.isAdmin}::boolean AS "isGlobalAdmin",f.archived_at AS "archivedAt"
    FROM factories f LEFT JOIN factory_memberships m ON m.factory_id=f.id AND m.user_id=${actor.id} AND m.revoked_at IS NULL
    WHERE f.archived_at IS NULL AND (${actor.isAdmin} OR m.role IS NOT NULL)
    ORDER BY f.code
  `.execute(db);
  const user: Actor = { id: actor.id, email: actor.email, displayName: actor.displayName, isAdmin: actor.isAdmin, disabledAt: actor.disabledAt };
  return { user, factories: factories.rows };
}

async function issueSession(res: Response, actor: Actor, sessionId: string, familyId: string, refresh: string) {
  const access = await new SignJWT({ sid: sessionId }).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience)
    .setSubject(actor.id).setIssuedAt().setExpirationTime('15m').sign(jwtSecret);
  res.cookie('fp_access', access, { ...baseCookie, httpOnly: true, path: '/', maxAge: accessLifetime });
  res.cookie('fp_refresh', refresh, { ...baseCookie, httpOnly: true, path: refreshPath, maxAge: refreshLifetime });
  issueCsrf(res, familyId);
  return response(await sessionResponse(actor));
}

async function findRefresh(req: Request) {
  const raw = cookie(req, 'fp_refresh');
  if (!raw || !/^[a-zA-Z0-9_-]{43}$/.test(raw)) return undefined;
  const key = sha256(raw);
  const { rows } = await sql<{ family_id: string; id: string }>`
    SELECT family_id,id FROM auth_sessions WHERE refresh_hash = ${key}
  `.execute(db);
  return rows[0];
}

@Controller('api/v1/auth')
export class AuthController {
  @Get('csrf')
  async csrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refresh = await findRefresh(req);
    const access = refresh ? undefined : await verifyAccess(cookie(req, 'fp_access')).catch(error => {
      if (error instanceof ApiError && error.getStatus() === 401) return undefined;
      throw error;
    });
    return response({ csrfToken: issueCsrf(res, refresh?.family_id ?? access?.familyId ?? anonymous) });
  }

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const previous = await findRefresh(req);
    requireCsrf(req, previous?.family_id ?? anonymous);
    const input = parse(loginInput, body);
    await limit('login:ip:' + sha256(req.ip ?? 'unknown'), 10);
    await limit('login:account:' + sha256(input.email), 5);
    const { rows } = await sql<Actor & { password_hash: string }>`
      SELECT id,email,password_hash,display_name AS "displayName",is_admin AS "isAdmin",disabled_at AS "disabledAt"
      FROM users WHERE email = ${input.email}
    `.execute(db);
    const actor = rows[0];
    const authenticated = await verify(actor?.password_hash ?? await dummyHash, input.password);
    if (!authenticated || !actor || actor.disabledAt) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    const sessionId = randomUUID();
    const familyId = randomUUID();
    const refresh = randomBytes(32).toString('base64url');
    await sql`
      INSERT INTO auth_sessions(id,user_id,family_id,refresh_hash,expires_at)
      VALUES (${sessionId},${actor.id},${familyId},${sha256(refresh)},now()+INTERVAL '7 days')
    `.execute(db);
    return issueSession(res, actor, sessionId, familyId, refresh);
  }

  @Get('me')
  async me(@Req() req: Request) { return response(await sessionResponse(await authenticate(req))); }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    parse(empty, body ?? {});
    const prior = await findRefresh(req);
    if (!prior) throw unauthenticated();
    requireCsrf(req, prior.family_id);
    await limit('refresh:' + prior.family_id, 20);
    const token = randomBytes(32).toString('base64url');
    const nextId = randomUUID();
    const actor = await db.transaction().execute(async tx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${prior.family_id},0))`.execute(tx);
      const { rows } = await sql<Actor & { revoked_at: Date | null; replaced_by_id: string | null; expires_at: Date }>`
        SELECT u.id,u.email,u.display_name AS "displayName",u.is_admin AS "isAdmin",u.disabled_at AS "disabledAt",
               s.revoked_at,s.replaced_by_id,s.expires_at
        FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=${prior.id} FOR UPDATE OF s
      `.execute(tx);
      const current = rows[0];
      if (!current) return undefined;
      if (current.replaced_by_id) {
        await sql`UPDATE auth_sessions SET revoked_at=coalesce(revoked_at,now()),updated_at=now()
                  WHERE family_id=${prior.family_id}`.execute(tx);
        return undefined;
      }
      if (current.revoked_at || current.disabledAt || current.expires_at.getTime() <= Date.now()) return undefined;
      await sql`
        INSERT INTO auth_sessions(id,user_id,family_id,refresh_hash,expires_at)
        VALUES (${nextId},${current.id},${prior.family_id},${sha256(token)},now()+INTERVAL '7 days')
      `.execute(tx);
      await sql`UPDATE auth_sessions SET revoked_at=now(),replaced_by_id=${nextId},updated_at=now() WHERE id=${prior.id}`.execute(tx);
      return current;
    });
    if (!actor) throw unauthenticated();
    return issueSession(res, actor, nextId, prior.family_id, token);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    parse(empty, body ?? {});
    const refresh = await findRefresh(req);
    const access = refresh ? undefined : await verifyAccess(cookie(req, 'fp_access')).catch(error => {
      if (error instanceof ApiError && error.getStatus() === 401) return undefined;
      throw error;
    });
    const family = refresh?.family_id ?? access?.familyId;
    requireCsrf(req, family ?? anonymous);
    if (family) {
      await db.transaction().execute(async tx => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${family},0))`.execute(tx);
        await sql`UPDATE auth_sessions SET revoked_at=now(),updated_at=now() WHERE family_id=${family} AND revoked_at IS NULL`.execute(tx);
      });
    }
    res.clearCookie('fp_access', { ...baseCookie, httpOnly: true, path: '/' });
    res.clearCookie('fp_refresh', { ...baseCookie, httpOnly: true, path: refreshPath });
    res.clearCookie('fp_csrf', { ...baseCookie, path: '/' });
  }
}
