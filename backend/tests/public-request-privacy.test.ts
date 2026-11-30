import 'reflect-metadata';
import { Controller, Get, Module, Post, ServiceUnavailableException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PublicRequestExceptionFilter } from '../src/common/public-request-exception.filter.js';
import { createPublicLogController, PUBLIC_BODY_LIMIT, publicRouterOptions, registerPublicRequestHandling, registerPublicRouteLimits } from '../src/common/public-routes.js';

const slug = 'slug-sintetico-privado';
const name = 'Nome-sintetico-em-resposta';
const query = 'utm-sintetica-confidencial';
const cookie = 'cookie-sintetico-confidencial';
const forwardedIp = '192.0.2.115';
const socketIp = '198.51.100.39';
const suppliedRequestId = 'id-informado-pelo-cliente';
const errorDetail = 'parametro-sintetico-do-banco';
const headers = { cookie: `session=${cookie}`, 'x-forwarded-for': forwardedIp, 'x-request-id': suppliedRequestId };
const origin = 'https://forms.example.test';

@Controller()
class PrivacyProbe {
  @Get('public/probe/:slug') view() { return { ok: true }; }
  @Post('public/probe/:slug') submit() { return { status: 'RECEIVED' }; }
  @Get('public/probe/:slug/failure') fail() { throw new Error(`Erro SQL: ${errorDetail} ${name}`); }
  @Get('public/probe/:slug/unavailable') unavailable() { throw new ServiceUnavailableException(errorDetail); }
  @Get('private/probe') privateView() { return { ok: true }; }
  @Get('private/failure') privateFail() { throw new Error('private-logging-probe'); }
}

@Module({ controllers: [PrivacyProbe] })
class ProbeModule {}

let app: NestFastifyApplication;
const fastifyLogs: Record<string, unknown>[] = [];
const nestLogs: unknown[][] = [];

beforeAll(async () => {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      fastifyLogs.push(JSON.parse(chunk.toString()));
      done();
    },
  });
  const writeNestLog = (...args: unknown[]) => { nestLogs.push(args); };
  const adapter = new FastifyAdapter({
    logger: { stream }, logController: createPublicLogController(), requestIdHeader: false, trustProxy: [socketIp], routerOptions: publicRouterOptions,
  });
  app = await NestFactory.create<NestFastifyApplication>(ProbeModule, adapter, {
    logger: { log: writeNestLog, error: writeNestLog, warn: writeNestLog },
  });
  registerPublicRouteLimits(adapter.getInstance());
  registerPublicRequestHandling(adapter.getInstance());
  app.useGlobalFilters(new PublicRequestExceptionFilter(adapter));
  app.enableCors({ origin });
  await app.init();
  await adapter.getInstance().ready();
});

afterAll(async () => { await app?.close(); });

describe('privacidade do log HTTP público', () => {
  it('registra só campos fixos para 201, 413, 500, GET, 404 e preflight', async () => {
    const path = `/public/probe/${slug}`;
    const url = `${path}?utm_source=${query}`;
    const common = { headers, remoteAddress: socketIp };
    const startFastify = fastifyLogs.length;
    const startNest = nestLogs.length;
    const created = await app.inject({ ...common, method: 'POST', url, payload: { name } });
    const tooLarge = await app.inject({ ...common, method: 'POST', url, payload: { name, more: 'x'.repeat(PUBLIC_BODY_LIMIT) } });
    const failure = await app.inject({ ...common, method: 'GET', url: `${path}/failure?utm_source=${query}` });
    const unavailable = await app.inject({ ...common, method: 'GET', url: `${path}/unavailable` });
    const read = await app.inject({ ...common, method: 'GET', url });
    const missing = await app.inject({ ...common, method: 'GET', url: `/public/inexistente/${slug}?utm_source=${query}` });
    const encoded = await app.inject({ ...common, method: 'GET', url: `/p%75blic/inexistente/${slug}` });
    const absolute = await app.inject({ ...common, method: 'GET', url: `http://localhost/public/inexistente/${slug}` });
    const preflight = await app.inject({ ...common, method: 'OPTIONS', url, headers: { ...headers, origin, 'access-control-request-method': 'POST' } });

    const responses = [created, tooLarge, failure, unavailable, read, missing, encoded, absolute, preflight];
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 413, 500, 500, 200, 404, 404, 404, 204]);
    expect(responses.every((response) => response.headers['cache-control'] === 'no-store')).toBe(true);
    expect(failure.json()).toEqual({ statusCode: 500, message: 'Internal server error' });
    expect(unavailable.json()).toEqual(failure.json());

    const records = fastifyLogs.slice(startFastify);
    const completed = records.filter(({ event }) => event === 'public_request_completed');
    const failures = records.filter(({ event }) => event === 'public_request_failed');
    expect(completed.map(({ statusCode }) => statusCode)).toEqual(responses.map(({ statusCode }) => statusCode));
    expect(completed).toContainEqual(expect.objectContaining({ method: 'POST', route: '/public/probe/:slug', statusCode: 201, durationMs: expect.any(Number) }));
    expect(completed).toContainEqual(expect.objectContaining({ method: 'OPTIONS', route: '/public/*', statusCode: 204 }));
    expect(failures).toHaveLength(2);
    const logs = inspect([records, nestLogs.slice(startNest)], { depth: null, maxStringLength: null });
    for (const value of [slug, name, query, cookie, forwardedIp, socketIp, errorDetail, suppliedRequestId, 'incoming request']) {
      expect(logs).not.toContain(value);
    }
  });

  it('preserva os logs padrão de requisições e exceções privadas', async () => {
    const startFastify = fastifyLogs.length;
    const startNest = nestLogs.length;
    const result = await app.inject({ method: 'GET', url: '/private/probe', remoteAddress: socketIp });
    const failure = await app.inject({ method: 'GET', url: '/private/failure' });
    expect([result.statusCode, failure.statusCode]).toEqual([200, 500]);
    expect(result.headers['cache-control']).toBeUndefined();
    expect(fastifyLogs.slice(startFastify)).toContainEqual(expect.objectContaining({ msg: 'incoming request', req: expect.objectContaining({ url: '/private/probe' }) }));
    expect(inspect(nestLogs.slice(startNest), { depth: null })).toContain('private-logging-probe');
  });

  it('protege erros de URL recusada antes de executar os hooks da rota', async () => {
    const startNest = nestLogs.length;
    const malformed = await app.inject({ method: 'GET', url: `/public/probe/${slug}%GG?utm_source=${query}`, headers });
    const oversized = await app.inject({ method: 'GET', url: `/public/probe/${slug.repeat(10)}`, headers });
    expect([malformed.statusCode, oversized.statusCode]).toEqual([400, 414]);
    for (const response of [malformed, oversized]) {
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toContain(slug);
    }
    expect(nestLogs.slice(startNest).flat()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'public_request_completed', route: '/public/*', statusCode: 400 }),
      expect.objectContaining({ event: 'public_request_completed', route: '/public/*', statusCode: 414 }),
    ]));
    expect(inspect(nestLogs.slice(startNest))).not.toContain(slug);

    const invalidPrivate = await app.inject({ method: 'GET', url: '/private/probe%GG' });
    expect(invalidPrivate.statusCode).toBe(400);
    expect(invalidPrivate.headers['cache-control']).toBeUndefined();
    expect(invalidPrivate.json()).toMatchObject({ statusCode: 400, code: 'FST_ERR_BAD_URL' });
  });
});
