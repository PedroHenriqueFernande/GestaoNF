import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import rawBody from 'fastify-raw-body';
import { WAHA_WEBHOOK_BODY_LIMIT, WAHA_WEBHOOK_ROUTE } from './waha-webhook.js';

/**
 * Transporte dos webhooks do WhatsApp: corpo bruto como `Buffer` (`encoding: false`) só nas rotas marcadas com
 * `rawBody: true`, para o HMAC cobrir os bytes recebidos, e limite próprio da rota WAHA. Chamar antes de `init`/`listen`,
 * igualmente em `main.ts` e nos testes de contrato.
 */
export async function registerWebhookTransport(app: NestFastifyApplication) {
  app.getHttpAdapter().getInstance().addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (route.url === WAHA_WEBHOOK_ROUTE && methods.includes('POST')) route.bodyLimit = WAHA_WEBHOOK_BODY_LIMIT;
  });
  // `jsonContentTypes: []`: o Nest registra o próprio parser JSON no `init` e um segundo parser para `application/json`
  // daria FST_ERR_CTP_ALREADY_PRESENT. Aqui só interessa capturar os bytes (`Buffer`); o JSON continua com o parser do Nest.
  await app.register(rawBody, { field: 'rawBody', global: false, encoding: false, runFirst: true, jsonContentTypes: [] });
}
