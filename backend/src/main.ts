import 'reflect-metadata';
import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { AppModule } from './app.module.js';
import { webCorsOptions } from './common/origins.js';
import { localHttpsOptions } from './common/local-https.js';
import { PublicRequestExceptionFilter } from './common/public-request-exception.filter.js';
import { createPublicLogController, publicRouterOptions, registerPublicRequestHandling, registerPublicRouteLimits } from './common/public-routes.js';
import { registerTrustProxyMismatchWarning, trustProxySetting } from './common/trust-proxy.js';
import { registerSecurityHeaders, securityHeadersOptions } from './common/security-headers.js';
import { setupApiDocs } from './common/api-docs.js';
import { registerWebhookTransport } from './whatsapp/webhook-transport.js';

config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });

async function bootstrap() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não configurada');
  if (!process.env.SYSTEM_DATABASE_URL) throw new Error('SYSTEM_DATABASE_URL não configurada');
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET deve ter pelo menos 32 caracteres');
  const https = localHttpsOptions();
  const trustProxy = trustProxySetting();
  const adapter = new FastifyAdapter({
    logger: true, logController: createPublicLogController(), requestIdHeader: false, routerOptions: publicRouterOptions,
    trustProxy, ...(https ? { https } : {}),
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter);
  registerPublicRouteLimits(adapter.getInstance());
  registerPublicRequestHandling(adapter.getInstance());
  registerTrustProxyMismatchWarning(adapter.getInstance(), trustProxy);
  registerSecurityHeaders(adapter.getInstance(), securityHeadersOptions());
  app.useGlobalFilters(new PublicRequestExceptionFilter(adapter));
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024, fieldSize: 1024, files: 1, fields: 1, parts: 2 } });
  await registerWebhookTransport(app);
  app.enableCors(webCorsOptions());
  setupApiDocs(app);
  await app.listen(Number(process.env.API_PORT ?? '4030'), '0.0.0.0');
}

bootstrap().catch((error) => { console.error(error); process.exitCode = 1; });
