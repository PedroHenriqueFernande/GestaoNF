import { BadRequestException, Body, Controller, HttpCode, Inject, Logger, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BillingWebhookService } from './billing-webhook.service.js';
import { readWebhookToken } from './billing.config.js';

const eventSchema = z.looseObject({ id: z.string().min(1).max(80), event: z.string().min(1).max(80) });
const digest = (value: string) => createHash('sha256').update(value).digest();

/** Spec 9: público, sem cookies e sem guard. Token em tempo constante; o corpo só vai para a inbox (o GET do recurso é a verdade). */
@ApiExcludeController() @Controller('billing/asaas')
export class BillingWebhookController {
  private readonly logger = new Logger(BillingWebhookController.name);
  constructor(@Inject(BillingWebhookService) private readonly webhooks: BillingWebhookService) {}

  @Post('webhook') @HttpCode(200)
  async receive(@Req() request: FastifyRequest, @Body() body: unknown) {
    const token = readWebhookToken();
    if (!token) throw new ServiceUnavailableException();
    const header = request.headers['asaas-access-token'];
    // O SHA-256 dos dois lados deixa os buffers com o mesmo tamanho, condição do timingSafeEqual.
    if (typeof header !== 'string' || !timingSafeEqual(digest(header), digest(token))) {
      this.logger.warn({ event: 'billing_webhook_auth_failed' });
      throw new UnauthorizedException();
    }
    const parsed = eventSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Evento sem id ou event');
    await this.webhooks.receive(parsed.data);
    return { received: true };
  }
}
