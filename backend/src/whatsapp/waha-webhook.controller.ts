import { Controller, ForbiddenException, Headers, HttpCode, Inject, Logger, NotFoundException, Post, Req, ServiceUnavailableException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { RouteConfig } from '@nestjs/platform-fastify';
import { hasValidWahaHmac, normalizeWahaEvent, WAHA_WEBHOOK_PATH } from './waha-webhook.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { WhatsAppIngressService, type PersistResult } from './whatsapp-ingress.service.js';

type RawRequest = FastifyRequest & { rawBody?: Buffer };

/**
 * Entrada dos eventos do WAHA. Ordem: rota ativa, HMAC sobre os bytes recebidos, só então a interpretação do evento.
 * Respostas e logs carregam apenas códigos fixos: nunca chat, corpo, segredo ou o erro original do banco.
 */
@Controller(WAHA_WEBHOOK_PATH)
export class WahaWebhookController {
  private readonly logger = new Logger('WahaWebhook');

  constructor(
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(WhatsAppIngressService) private readonly ingress: WhatsAppIngressService,
  ) {}

  @Post()
  @HttpCode(200)
  @RouteConfig({ rawBody: true })
  async receive(
    @Req() request: RawRequest,
    @Headers('x-webhook-hmac') signature: string | undefined,
    @Headers('x-webhook-hmac-algorithm') algorithm: string | undefined,
  ) {
    const config = this.connections.config();
    // Sem WAHA selecionado a rota não existe: nada é lido, nada é gravado.
    if (config.provider !== 'WAHA') throw new NotFoundException();
    if (!hasValidWahaHmac(request.rawBody, signature, algorithm, config.webhookSecret)) throw new UnauthorizedException('Assinatura inválida');
    const active = await this.connections.active();
    if (!active?.activatedAt) throw new ServiceUnavailableException('Canal indisponível');

    const decision = normalizeWahaEvent(request.body, { session: config.session, accountId: config.accountId, activatedAt: active.activatedAt });
    if (decision.kind === 'INVALID') {
      if (decision.status === 403) throw new ForbiddenException('Evento não autorizado');
      throw new BadRequestException('Evento inválido');
    }
    if (decision.kind === 'IGNORED') return { accepted: true, result: 'IGNORED', reason: decision.reason };

    let outcome: PersistResult;
    try {
      outcome = decision.kind === 'MESSAGE'
        ? await this.ingress.persistIncoming(active.id, active.activationId, decision.message)
        : await this.ingress.persistAck(active.id, active.activationId, decision.ack);
    } catch (error) {
      // O erro do driver inclui a consulta com seus parâmetros (chat, texto): só o código do PostgreSQL vai ao log.
      const code = (error as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ?? (error as { code?: unknown } | null)?.code;
      this.logger.error(`Falha ao persistir evento WAHA (${typeof code === 'string' ? code : 'sem código'})`);
      throw new ServiceUnavailableException('Persistência indisponível');
    }
    if (outcome.persisted) return { accepted: true, result: 'PERSISTED' };
    // Ativação trocada entre a leitura e a gravação: o evento é do transporte anterior e foi descartado de propósito.
    return outcome.reason === 'STALE' ? { accepted: true, result: 'IGNORED', reason: 'STALE' } : { accepted: true, result: 'DUPLICATE' };
  }
}
