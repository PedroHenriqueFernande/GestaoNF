import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Body, Controller, HttpCode, Module, Post } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { PUBLIC_BODY_LIMIT, registerPublicRouteLimits } from '../src/common/public-routes.js';

@Controller()
class EchoController {
  @Post('public/echo')
  @HttpCode(200)
  publicEcho(@Body() body: unknown) {
    return { ok: !!body };
  }

  @Post('private/echo')
  @HttpCode(200)
  privateEcho(@Body() body: unknown) {
    return { ok: !!body };
  }
}

@Module({ controllers: [EchoController] })
class EchoModule {}

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;

beforeAll(async () => {
  env = await createTestDatabase('public_routes');
  app = await createHttpApp(env.db, EchoModule, (a) => registerPublicRouteLimits(a.getHttpAdapter().getInstance()));
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await env?.drop();
  }
});

function post(url: string, bytes: number) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ text: 'x'.repeat(bytes) }),
  });
}

describe('bodyLimit por rota', () => {
  it('recusa corpo acima do limite em POST /public/*', async () => {
    expect((await post('/public/echo', PUBLIC_BODY_LIMIT + 10)).statusCode).toBe(413);
  });

  it('aceita corpo dentro do limite', async () => {
    expect((await post('/public/echo', 1000)).statusCode).toBe(200);
  });

  it('mantém o limite padrão em rotas privadas', async () => {
    expect((await post('/private/echo', PUBLIC_BODY_LIMIT + 10)).statusCode).toBe(200);
  });
});
