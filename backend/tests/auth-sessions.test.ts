import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SignJWT, decodeJwt } from 'jose';
import { and, eq, isNull } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { AuthModule } from '../src/auth/auth.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion, seedUserWithPassword } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createTestDatabase('auth_sessions');
  await env.migrate();
  app = await createHttpApp(env.db, AuthModule);
  auth = app.get(AuthService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

const me = (accessToken: string) => app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
const refresh = (refreshToken: string) => app.inject({
  method: 'POST', url: '/auth/refresh', headers: { 'content-type': 'application/json' }, payload: { refreshToken },
});
const activeSessions = (userId: string) => env.db.select().from(s.authSessions)
  .where(and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt)));

describe('versão de autenticação (Spec Endurecimento E3.2)', () => {
  it('access token sem o claim ver dá 401', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const legacy = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuer('gestaonf').setAudience('gestaonf-api').setIssuedAt().setExpirationTime('900s')
      .sign(new TextEncoder().encode(AUTH_TEST_SECRET));
    expect((await me(legacy)).statusCode).toBe(401);
  });

  it('issueTokens grava ver no token e a mesma versão na sessão', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, userId);
    expect(decodeJwt(tokens.accessToken).ver).toBe(1);
    const [session] = await activeSessions(userId);
    expect(session.authVersion).toBe(1);
    expect((await me(tokens.accessToken)).statusCode).toBe(200);
  });

  it('revokeAllAndBump incrementa a versão e derruba access e refresh antigos', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const old = await issueTokensAtCurrentVersion(app, userId);
    const other = await issueTokensAtCurrentVersion(app, userId);
    const version = await env.db.transaction((tx) => auth.revokeAllAndBump(tx, userId, null));
    expect(version).toBe(2);
    expect(await activeSessions(userId)).toHaveLength(0);
    expect((await me(old.accessToken)).statusCode).toBe(401);
    expect((await me(other.accessToken)).statusCode).toBe(401);
    expect((await refresh(old.refreshToken)).statusCode).toBe(401);
    expect((await refresh(other.refreshToken)).statusCode).toBe(401);

    const fresh = await issueTokensAtCurrentVersion(app, userId);
    expect(decodeJwt(fresh.accessToken).ver).toBe(2);
    expect((await me(fresh.accessToken)).statusCode).toBe(200);
  });

  it('refresh recusa a sessão de versão antiga mesmo sem revoked_at', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const old = await issueTokensAtCurrentVersion(app, userId);
    await env.db.update(s.users).set({ authVersion: 2 }).where(eq(s.users.id, userId));
    expect((await refresh(old.refreshToken)).statusCode).toBe(401);
  });

  it('refresh normal renova, preserva a versão e rotaciona o refresh token', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const first = await issueTokensAtCurrentVersion(app, userId);
    const response = await refresh(first.refreshToken);
    expect(response.statusCode).toBe(200);
    const renewed = response.json<{ accessToken: string; refreshToken: string }>();
    expect(decodeJwt(renewed.accessToken).ver).toBe(1);
    expect((await me(renewed.accessToken)).statusCode).toBe(200);
    expect((await refresh(first.refreshToken)).statusCode).toBe(401);
  });

  it('usuário inativo: access token com a versão atual continua dando 401', async () => {
    const { userId } = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, userId);
    await env.db.update(s.users).set({ status: 'INACTIVE' }).where(eq(s.users.id, userId));
    expect((await me(tokens.accessToken)).statusCode).toBe(401);
  });
});
