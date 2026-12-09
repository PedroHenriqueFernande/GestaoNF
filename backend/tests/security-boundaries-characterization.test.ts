import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import cookie from '@fastify/cookie';
import { Controller, Get, HttpCode, Module, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessGuard } from '../src/auth/access.guard.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { allowedWebOrigins, webCorsOptions } from '../src/common/origins.js';
import { registerPublicRequestHandling } from '../src/common/public-routes.js';
import { MetaSignatureService } from '../src/whatsapp/meta-signature.service.js';
import { hasValidWahaHmac } from '../src/whatsapp/waha-webhook.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';

// Spec Endurecimento 5.2.11: fronteiras que nenhuma etapa pode quebrar. Caracterização: verde antes e depois.
const WEB = 'https://app.exemplo.com.br';
const API = 'https://api.exemplo.com.br';
const FOREIGN = 'https://malicioso.example.test';
const USER_ID = '77777777-7777-4777-8777-777777777777';
const json = { 'content-type': 'application/json' };
const invalidOrigin = 'Origem da requisição inválida';

@Controller('boundary-probe')
class BoundaryProbe {
  @Get() @UseGuards(AccessGuard) read() { return { ok: true }; }
  @Post() @HttpCode(200) @UseGuards(AccessGuard) write() { return { ok: true }; }
}

@Controller('public/boundary-probe')
class PublicBoundaryProbe {
  @Get() view() { return { ok: true }; }
}

@Module({ imports: [AuthModule], controllers: [BoundaryProbe, PublicBoundaryProbe] })
class BoundaryProbeModule {}

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'boundary-characterization-secret-32-chars-min');
  vi.stubEnv('LOCAL_HTTPS_ENABLED', 'false');
  vi.stubEnv('WEB_ORIGIN', WEB);
  vi.stubEnv('API_ORIGIN', API);
  env = await createTestDatabase('security_boundaries');
  await env.migrate();
  app = await createHttpApp(env.db, BoundaryProbeModule, async (instance) => {
    await instance.register(cookie);
    registerPublicRequestHandling(instance.getHttpAdapter().getInstance());
    instance.enableCors(webCorsOptions());
  });
  auth = app.get(AuthService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('CORS (webCorsOptions, o mesmo objeto do main.ts)', () => {
  const preflight = (origin: string) => app.inject({
    method: 'OPTIONS', url: '/boundary-probe',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });

  it('preflight de origem permitida: allow-origin igual à origem, com credenciais', async () => {
    const response = await preflight(WEB);
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(WEB);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('origem fora da lista: sem allow-origin no preflight nem na resposta', async () => {
    expect((await preflight(FOREIGN)).headers['access-control-allow-origin']).toBeUndefined();
    const read = await app.inject({ method: 'GET', url: '/public/boundary-probe', headers: { origin: FOREIGN } });
    expect(read.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('origens permitidas: locais só fora de produção', () => {
    expect(allowedWebOrigins()).toEqual(expect.arrayContaining([WEB, API, 'http://localhost:3001', 'http://127.0.0.1:3001']));
    const previous = process.env.NODE_ENV ?? 'test';
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(allowedWebOrigins()).toEqual([WEB, API]);
    } finally {
      vi.stubEnv('NODE_ENV', previous);
    }
  });
});

describe('Origin nas escritas autenticadas por cookie (AccessGuard)', () => {
  const byCookie = { cookie: 'access_token=token-de-cookie' };

  it('POST por cookie sem Origin: 403, antes de validar o token', async () => {
    const verify = vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    const response = await app.inject({ method: 'POST', url: '/boundary-probe', headers: byCookie });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ message: string }>().message).toBe(invalidOrigin);
    expect(verify).not.toHaveBeenCalled();
  });

  it('POST por cookie com Origin fora da lista: 403', async () => {
    const verify = vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    const response = await app.inject({ method: 'POST', url: '/boundary-probe', headers: { ...byCookie, origin: FOREIGN } });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ message: string }>().message).toBe(invalidOrigin);
    expect(verify).not.toHaveBeenCalled();
  });

  it('POST por cookie com Origin permitida: passa e valida o token do cookie', async () => {
    const verify = vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    const response = await app.inject({ method: 'POST', url: '/boundary-probe', headers: { ...byCookie, origin: WEB } });
    expect(response.statusCode).toBe(200);
    expect(verify).toHaveBeenCalledWith('token-de-cookie');
  });

  it('GET por cookie dispensa Origin', async () => {
    vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    expect((await app.inject({ method: 'GET', url: '/boundary-probe', headers: byCookie })).statusCode).toBe(200);
  });

  it('Bearer dispensa Origin, mesmo em escrita', async () => {
    const verify = vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    const response = await app.inject({ method: 'POST', url: '/boundary-probe', headers: { authorization: 'Bearer token-bearer' } });
    expect(response.statusCode).toBe(200);
    expect(verify).toHaveBeenCalledWith('token-bearer');
  });

  it('sem token: 401', async () => {
    expect((await app.inject({ method: 'POST', url: '/boundary-probe', headers: { origin: WEB } })).statusCode).toBe(401);
  });
});

describe('refresh e logout por cookie exigem Origin (AuthController.assertWebOrigin)', () => {
  const refreshCookie = { ...json, cookie: 'refresh_token=refresh-de-cookie' };

  it('refresh por cookie sem Origin ou com Origin fora da lista: 400, sem consultar a sessão', async () => {
    const refresh = vi.spyOn(auth, 'refresh');
    for (const headers of [refreshCookie, { ...refreshCookie, origin: FOREIGN }]) {
      const response = await app.inject({ method: 'POST', url: '/auth/refresh', headers, payload: {} });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ message: string }>().message).toBe(invalidOrigin);
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refresh por cookie com Origin permitida: passa da checagem (sessão desconhecida dá 401)', async () => {
    const response = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { ...refreshCookie, origin: WEB }, payload: {} });
    expect(response.statusCode).toBe(401);
  });

  it('refresh com refreshToken no corpo (mobile) dispensa Origin', async () => {
    const response = await app.inject({ method: 'POST', url: '/auth/refresh', headers: json, payload: { refreshToken: 'refresh-de-corpo' } });
    expect(response.statusCode).toBe(401);
  });

  it('logout com cookie sem Origin: 400, sem revogar nada', async () => {
    const logout = vi.spyOn(auth, 'logout');
    const response = await app.inject({ method: 'POST', url: '/auth/logout', headers: refreshCookie, payload: {} });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toBe(invalidOrigin);
    expect(logout).not.toHaveBeenCalled();
  });

  it('logout com cookie e Origin permitida, ou mobile sem cookie: 204', async () => {
    expect((await app.inject({ method: 'POST', url: '/auth/logout', headers: { ...refreshCookie, origin: WEB }, payload: {} })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/auth/logout', headers: json, payload: { refreshToken: 'refresh-de-corpo' } })).statusCode).toBe(204);
  });
});

describe('webhook WAHA: HMAC-SHA512 sobre o corpo bruto (hasValidWahaHmac)', () => {
  const secret = 'segredo-waha-de-teste';
  const body = Buffer.from('{"event":"message","payload":{"id":"evento-1"}}');
  const sign = (data: Buffer, key = secret) => createHmac('sha512', key).update(data).digest('hex');

  it('assinatura válida, com o algoritmo em qualquer caixa', () => {
    expect(hasValidWahaHmac(body, sign(body), 'sha512', secret)).toBe(true);
    expect(hasValidWahaHmac(body, sign(body), 'SHA512', secret)).toBe(true);
  });

  it('assinatura inválida: de outro corpo ou de outro segredo', () => {
    expect(hasValidWahaHmac(body, sign(Buffer.from('{}')), 'sha512', secret)).toBe(false);
    expect(hasValidWahaHmac(body, sign(body, 'outro-segredo'), 'sha512', secret)).toBe(false);
  });

  it('algoritmo errado ou ausente', () => {
    expect(hasValidWahaHmac(body, sign(body), 'sha256', secret)).toBe(false);
    expect(hasValidWahaHmac(body, createHmac('sha256', secret).update(body).digest('hex'), 'sha256', secret)).toBe(false);
    expect(hasValidWahaHmac(body, sign(body), undefined, secret)).toBe(false);
  });

  it('assinatura ausente, fora do formato ou corpo ausente', () => {
    expect(hasValidWahaHmac(body, undefined, 'sha512', secret)).toBe(false);
    expect(hasValidWahaHmac(body, 'z'.repeat(128), 'sha512', secret)).toBe(false);
    expect(hasValidWahaHmac(body, sign(body).slice(0, 64), 'sha512', secret)).toBe(false);
    expect(hasValidWahaHmac(undefined, sign(body), 'sha512', secret)).toBe(false);
  });
});

describe('webhook Meta: X-Hub-Signature-256 (MetaSignatureService)', () => {
  const secret = 'segredo-meta-de-teste';
  const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');
  const sign = (data: Buffer) => `sha256=${createHmac('sha256', secret).update(data).digest('hex')}`;
  const signatures = new MetaSignatureService();

  it('assinatura válida não lança', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    expect(() => signatures.verify(body, sign(body))).not.toThrow();
  });

  it('assinatura inválida: 401', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    expect(() => signatures.verify(body, sign(Buffer.from('{}')))).toThrow(UnauthorizedException);
    expect(() => signatures.verify(body, sign(Buffer.from('{}')))).toThrow('Assinatura Meta inválida');
  });

  it('assinatura ausente ou fora do formato: 401', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    for (const signature of [undefined, 'sha1=abc', `sha256=${'a'.repeat(63)}`]) {
      expect(() => signatures.verify(body, signature)).toThrow('Assinatura Meta ausente ou inválida');
    }
  });

  it('sem META_APP_SECRET: 401, nunca aceita', () => {
    vi.stubEnv('META_APP_SECRET', '');
    expect(() => signatures.verify(body, sign(body))).toThrow('META_APP_SECRET não configurado');
  });
});

describe('rotas /public/* sem cache (registerPublicRequestHandling)', () => {
  it('rota pública responde com Cache-Control no-store; a privada não recebe o cabeçalho desse hook', async () => {
    expect((await app.inject({ method: 'GET', url: '/public/boundary-probe' })).headers['cache-control']).toBe('no-store');
    vi.spyOn(auth, 'verifyAccess').mockResolvedValue({ userId: USER_ID, authVersion: 1 });
    const privateRead = await app.inject({ method: 'GET', url: '/boundary-probe', headers: { authorization: 'Bearer token-bearer' } });
    expect(privateRead.statusCode).toBe(200);
    expect(privateRead.headers['cache-control']).toBeUndefined();
  });
});
