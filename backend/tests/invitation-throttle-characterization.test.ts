import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { UsersModule } from '../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

/** Plan Endurecimento E2.T1: limites das rotas públicas de convite. Verde antes e depois da unificação do limitador. */
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let ownerToken: string;
const token = 'A'.repeat(43);
const post = (url: string, ip: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers }, payload });

beforeAll(async () => {
  stubInvitationEmailEnv();
  vi.stubEnv('JWT_SECRET', 'invitation-throttle-isolated-test-secret-32-chars');
  env = await createTestDatabase('invite_throttle');
  await env.migrate();
  app = await createHttpApp(env.db, UsersModule);
  const seed = await seedCompany(env.db);
  ownerToken = (await issueTokensAtCurrentVersion(app, seed.ownerId)).accessToken;
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

describe('limites das rotas públicas de convite (caracterização)', () => {
  it('preview: 100 por IP em 15 min; a 101ª dá 429; outro IP segue livre', async () => {
    const ip = '203.0.113.21';
    for (let i = 0; i < 100; i += 1) expect((await post('/user-invitations/preview', ip, { token })).statusCode).toBe(410);
    expect((await post('/user-invitations/preview', ip, { token })).statusCode).toBe(429);
    expect((await post('/user-invitations/preview', '203.0.113.22', { token })).statusCode).toBe(410);
  }, 60_000);
  it('aceite: 20 por IP em 15 min, somando accept-new e accept-existing; o 21º dá 429', async () => {
    const ip = '203.0.113.23';
    const acceptNew = () => post('/user-invitations/accept-new', ip, { token, password: 'senha-forte-123', passwordConfirmation: 'senha-forte-123', client: 'mobile' });
    const acceptExisting = () => post('/user-invitations/accept-existing', ip, { token }, { authorization: `Bearer ${ownerToken}` });
    for (let i = 0; i < 10; i += 1) expect((await acceptNew()).statusCode).toBe(410);
    for (let i = 0; i < 10; i += 1) expect((await acceptExisting()).statusCode).toBe(410);
    expect((await acceptNew()).statusCode).toBe(429);
    expect((await acceptExisting()).statusCode).toBe(429);
  }, 60_000);
});

describe('convite no limitador único (Spec Endurecimento E2.1)', () => {
  it('o 429 do convite tem o corpo padrão RATE_LIMITED', async () => {
    const ip = '203.0.113.24';
    for (let i = 0; i < 100; i += 1) await post('/user-invitations/preview', ip, { token });
    const blocked = await post('/user-invitations/preview', ip, { token });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
  }, 60_000);
});
