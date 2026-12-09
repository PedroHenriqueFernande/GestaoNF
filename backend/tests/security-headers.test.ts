import { afterEach, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import { publicRouterOptions } from '../src/common/public-routes.js';
import { API_CSP, registerSecurityHeaders, securityHeadersOptions, type SecurityHeadersOptions } from '../src/common/security-headers.js';

async function appWith(options: SecurityHeadersOptions) {
  const app = fastify();
  registerSecurityHeaders(app, options);
  app.get('/x', async () => ({ ok: true }));
  app.post('/auth/login', async (_request, reply) => reply.code(401).send({ message: 'Credenciais inválidas' }));
  app.get('/auth/me', async (_request, reply) => reply.header('Cache-Control', 'private, no-store').send({ id: '1' }));
  app.get('/docs-json', async () => ({ openapi: '3.1.0' }));
  app.get('/docsx', async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('cabeçalhos de segurança da API (Spec Endurecimento E1.3)', () => {
  it('aplica nosniff, no-referrer e CSP em 200, 401 e 404', async () => {
    const app = await appWith({ production: false });
    try {
      for (const [method, url] of [['GET', '/x'], ['POST', '/auth/login'], ['GET', '/nao-existe']] as const) {
        const response = await app.inject({ method, url });
        expect(response.headers['x-content-type-options'], url).toBe('nosniff');
        expect(response.headers['referrer-policy'], url).toBe('no-referrer');
        expect(response.headers['content-security-policy'], url).toBe(API_CSP);
        expect(response.headers['strict-transport-security'], url).toBeUndefined();
      }
    } finally { await app.close(); }
  });
  it('no-store em /auth/* sem sobrescrever o private, no-store de /auth/me', async () => {
    const app = await appWith({ production: false });
    try {
      expect((await app.inject({ method: 'POST', url: '/auth/login' })).headers['cache-control']).toBe('no-store');
      expect((await app.inject({ url: '/auth/me' })).headers['cache-control']).toBe('private, no-store');
      expect((await app.inject({ url: '/x' })).headers['cache-control']).toBeUndefined();
    } finally { await app.close(); }
  });
  it('fora de produção /docs* fica sem CSP; em produção recebe CSP', async () => {
    const dev = await appWith({ production: false });
    const prod = await appWith({ production: true, apiOrigin: 'http://localhost:4030' });
    try {
      expect((await dev.inject({ url: '/docs-json' })).headers['content-security-policy']).toBeUndefined();
      expect((await prod.inject({ url: '/docs-json' })).headers['content-security-policy']).toBe(API_CSP);
    } finally { await dev.close(); await prod.close(); }
  });
  it('HSTS só com produção e API_ORIGIN https', async () => {
    const cases: [SecurityHeadersOptions, string | undefined][] = [
      [{ production: true, apiOrigin: 'https://api.exemplo.com.br' }, 'max-age=31536000'],
      [{ production: true, apiOrigin: 'http://api.exemplo.com.br' }, undefined],
      [{ production: false, apiOrigin: 'https://api.exemplo.com.br' }, undefined],
    ];
    for (const [options, expected] of cases) {
      const app = await appWith(options);
      try { expect((await app.inject({ url: '/x' })).headers['strict-transport-security'], JSON.stringify(options)).toBe(expected); }
      finally { await app.close(); }
    }
  });
  it('lê NODE_ENV e API_ORIGIN do ambiente', () => {
    expect(securityHeadersOptions({ NODE_ENV: 'production', API_ORIGIN: 'https://api.x' })).toEqual({ production: true, apiOrigin: 'https://api.x' });
    expect(securityHeadersOptions({ NODE_ENV: 'development' })).toEqual({ production: false, apiOrigin: undefined });
  });
});

describe('prefixos com URL codificada (Spec E1.3)', () => {
  it('/%61uth/login recebe no-store e /docsx fora de produção recebe CSP', async () => {
    const app = await appWith({ production: false });
    try {
      expect((await app.inject({ method: 'POST', url: '/%61uth/login' })).headers['cache-control']).toBe('no-store');
      expect((await app.inject({ url: '/docsx' })).headers['content-security-policy']).toBe(API_CSP);
      const unmatched = await app.inject({ url: '/%61uth/nao-existe' });
      expect(unmatched.statusCode).toBe(404);
      expect(unmatched.headers['cache-control']).toBe('no-store');
    } finally { await app.close(); }
  });
});

describe('rejeições do roteador (Spec E1.3: todas as respostas)', () => {
  afterEach(() => vi.unstubAllEnvs());
  async function routerApp() {
    const app = fastify({ routerOptions: publicRouterOptions });
    registerSecurityHeaders(app, securityHeadersOptions());
    app.get('/x/:id', async () => ({ ok: true }));
    app.get('/public/x/:id', async () => ({ ok: true }));
    await app.ready();
    return app;
  }
  const expectBase = (headers: Record<string, unknown>) => {
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['content-security-policy']).toBe(API_CSP);
  };
  it('400 e 414 do roteador saem com os cabeçalhos e sem HSTS em desenvolvimento', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const app = await routerApp();
    try {
      const bad = await app.inject({ url: '/x/%E0%A4%A' });
      expect(bad.statusCode).toBe(400);
      expectBase(bad.headers);
      expect(bad.headers['strict-transport-security']).toBeUndefined();
      const long = await app.inject({ url: `/x/${'a'.repeat(101)}` });
      expect(long.statusCode).toBe(414);
      expectBase(long.headers);
      expect(long.headers['strict-transport-security']).toBeUndefined();
    } finally { await app.close(); }
  });
  it('HSTS no 400 em produção com API_ORIGIN https', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_ORIGIN', 'https://api.exemplo.com.br');
    const app = await routerApp();
    try {
      const bad = await app.inject({ url: '/x/%E0%A4%A' });
      expect(bad.statusCode).toBe(400);
      expect(bad.headers['strict-transport-security']).toBe('max-age=31536000');
    } finally { await app.close(); }
  });
  it('rejeição pública mantém no-store e ganha os cabeçalhos', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const app = await routerApp();
    try {
      const bad = await app.inject({ url: '/public/x/%E0%A4%A' });
      expect(bad.statusCode).toBe(400);
      expect(bad.headers['cache-control']).toBe('no-store');
      expectBase(bad.headers);
    } finally { await app.close(); }
  });
});
