import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { setupApiDocs } from '../src/common/api-docs.js';

@Controller('ping')
class PingController { @Get() ping() { return { ok: true }; } }
@Module({ controllers: [PingController] })
class PingModule {}

let app: NestFastifyApplication | undefined;
async function start(nodeEnv: string) {
  app = await NestFactory.create<NestFastifyApplication>(PingModule, new FastifyAdapter(), { logger: false });
  const exposed = setupApiDocs(app, nodeEnv);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return { app, exposed };
}
afterEach(async () => { await app?.close(); app = undefined; });

describe('Swagger por ambiente (Spec Endurecimento E1.2)', () => {
  it('produção: /docs e /docs-json respondem 404', async () => {
    const { app, exposed } = await start('production');
    expect(exposed).toBe(false);
    expect((await app.inject({ url: '/docs-json' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/docs' })).statusCode).toBe(404);
  });
  it('fora de produção: /docs-json devolve o OpenAPI 3.1.0 e /docs existe', async () => {
    const { app, exposed } = await start('development');
    expect(exposed).toBe(true);
    const json = await app.inject({ url: '/docs-json' });
    expect(json.statusCode).toBe(200);
    expect(json.json()).toMatchObject({ openapi: '3.1.0', info: { title: 'GestãoNF API' } });
    expect((await app.inject({ url: '/docs' })).statusCode).not.toBe(404);
  });
});
