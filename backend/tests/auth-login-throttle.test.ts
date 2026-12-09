import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AuthModule } from '../src/auth/auth.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, loginRequest, nextIp, seedUserWithPassword } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;
const rateLimited = { statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' };
const unknownEmail = () => `${randomUUID()}@example.test`;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createTestDatabase('auth_throttle');
  await env.migrate();
  app = await createHttpApp(env.db, AuthModule);
  auth = app.get(AuthService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('login (Spec Endurecimento E2.3)', () => {
  it('IP: 30 tentativas em 15 min; a 31ª dá 429 sem rodar o scrypt', async () => {
    const ip = nextIp();
    for (let i = 0; i < 30; i += 1) expect((await loginRequest(app, ip, unknownEmail(), 'qualquer-senha')).statusCode).toBe(401);
    const scrypt = vi.spyOn(auth, 'passwordMatches');
    const blocked = await loginRequest(app, ip, unknownEmail(), 'qualquer-senha');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(rateLimited);
    expect(scrypt).not.toHaveBeenCalled();
  }, 60_000);

  it('IP: o limite vem antes da validação (corpo inválido também conta)', async () => {
    const ip = nextIp();
    for (let i = 0; i < 30; i += 1) expect((await loginRequest(app, ip, 'nao-e-email', 'x')).statusCode).toBe(400);
    expect((await loginRequest(app, ip, 'nao-e-email', 'x')).statusCode).toBe(429);
  });

  it('IP+e-mail: 10 tentativas em 15 min; a 11ª dá 429 mesmo com a senha certa; outro IP entra', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) expect((await loginRequest(app, ip, user.email, 'senha-errada-000')).statusCode).toBe(401);
    expect((await loginRequest(app, ip, user.email, user.password)).statusCode).toBe(429);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(200);
  }, 60_000);

  it('login bem-sucedido zera o contador IP+e-mail', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const ip = nextIp();
    for (let i = 0; i < 9; i += 1) expect((await loginRequest(app, ip, user.email, 'senha-errada-000')).statusCode).toBe(401);
    expect((await loginRequest(app, ip, user.email, user.password)).statusCode).toBe(200);
    for (let i = 0; i < 10; i += 1) expect((await loginRequest(app, ip, user.email, 'senha-errada-000')).statusCode).toBe(401);
  }, 60_000);

  it('e-mail: 50 por hora somando IPs; vale também para e-mail inexistente', async () => {
    const email = unknownEmail();
    for (let i = 0; i < 50; i += 1) expect((await loginRequest(app, nextIp(), email, 'qualquer-senha')).statusCode).toBe(401);
    expect((await loginRequest(app, nextIp(), email, 'qualquer-senha')).statusCode).toBe(429);
  }, 90_000);

  it('resposta única e scrypt sempre: inexistente, inativo e senha errada', async () => {
    const active = await seedUserWithPassword(env.db, auth);
    const inactive = await seedUserWithPassword(env.db, auth, { status: 'INACTIVE' });
    const scrypt = vi.spyOn(auth, 'passwordMatches');
    const missing = await loginRequest(app, nextIp(), unknownEmail(), 'qualquer-senha');
    expect(scrypt).toHaveBeenLastCalledWith('qualquer-senha', null);
    const blocked = await loginRequest(app, nextIp(), inactive.email, inactive.password);
    expect(scrypt).toHaveBeenLastCalledWith(inactive.password, null);
    const wrong = await loginRequest(app, nextIp(), active.email, 'senha-errada-000');
    expect(scrypt).toHaveBeenLastCalledWith('senha-errada-000', expect.stringMatching(/^scrypt:/));
    expect(scrypt).toHaveBeenCalledTimes(3);
    for (const response of [missing, blocked, wrong]) expect(response.statusCode).toBe(401);
    expect(blocked.json()).toEqual(missing.json());
    expect(wrong.json()).toEqual(missing.json());
    expect(missing.json()).toMatchObject({ message: 'Credenciais inválidas' });
  }, 60_000);

  it('concorrência: 40 logins simultâneos do mesmo IP; exatamente 30 passam do limite', async () => {
    const ip = nextIp();
    const responses = await Promise.all(Array.from({ length: 40 }, () => loginRequest(app, ip, unknownEmail(), 'qualquer-senha')));
    const statuses = responses.reduce<Record<number, number>>((count, r) => ({ ...count, [r.statusCode]: (count[r.statusCode] ?? 0) + 1 }), {});
    // Histograma completo: um 500 (banco saturado) aparece como falha explícita, não como "menos 429".
    expect(statuses).toEqual({ 401: 30, 429: 10 });
  }, 90_000);
});
