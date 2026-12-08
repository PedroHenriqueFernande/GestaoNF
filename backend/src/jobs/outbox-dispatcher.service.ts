import { Inject, Injectable, Logger } from '@nestjs/common';
import { integrationOutbox, whatsappConnections, whatsappOutboundMessages } from '@gestaonf/database/schema';
import { and, asc, eq, exists, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Queue } from 'bullmq';
import { DatabaseService } from '../database/database.module.js';
import { WahaDeliveryService } from '../whatsapp/waha-delivery.service.js';
import { clearWahaStagingForOutbound } from '../whatsapp/waha-pdf-staging.js';
import { readWhatsAppConfig } from '../whatsapp/whatsapp-config.js';
import { MAX_PUBLICATIONS, staleDecision } from './outbox-stale.js';
import { WHATSAPP_INBOUND_QUEUE, WHATSAPP_OUTBOUND_QUEUE, redisConnection } from './queue.js';

const burstDelay = () => Math.max(0, Number(process.env.NERO_BURST_MS ?? '2000'));

@Injectable()
export class OutboxDispatcherService {
  private readonly redis = redisConnection();
  private readonly inbound = new Queue(WHATSAPP_INBOUND_QUEUE, { connection: this.redis as never });
  private readonly outbound = new Queue(WHATSAPP_OUTBOUND_QUEUE, { connection: this.redis as never });

  private readonly logger = new Logger(OutboxDispatcherService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WahaDeliveryService) private readonly delivery: WahaDeliveryService,
  ) {}

  private queueFor(topic: string) {
    return topic === 'whatsapp.inbound' ? this.inbound : topic === 'whatsapp.outbound' ? this.outbound : null;
  }

  /**
   * Fecha como FAILED a mensagem de saída ligada a um registro de outbox encerrado. Um `SENDING` WAHA nunca é
   * convertido aqui: o job perdido ou esgotado não prova que a mensagem não saiu, e só a conciliação decide.
   */
  private async failOutbound(executor: Pick<DatabaseService['db'], 'update'>, topic: string, payload: unknown, reason: string) {
    const outboundMessageId = (payload as { outboundMessageId?: string } | null)?.outboundMessageId;
    if (topic !== 'whatsapp.outbound' || !outboundMessageId) return;
    const wahaConnections = this.database.db.select({ id: whatsappConnections.id }).from(whatsappConnections).where(eq(whatsappConnections.provider, 'WAHA'));
    const failed = await executor.update(whatsappOutboundMessages).set({ status: 'FAILED', failedAt: new Date(), failureReason: reason, updatedAt: new Date() })
      .where(and(eq(whatsappOutboundMessages.id, outboundMessageId), or(
        eq(whatsappOutboundMessages.status, 'QUEUED'),
        and(eq(whatsappOutboundMessages.status, 'SENDING'), notInArray(whatsappOutboundMessages.connectionId, wahaConnections)),
      ))).returning({ id: whatsappOutboundMessages.id });
    // Falha terminal sem despacho: o PDF preparado não tem mais destino.
    if (failed.length) await clearWahaStagingForOutbound(executor, outboundMessageId, 'OUTCOME');
  }

  /** Trata um registro PUBLISHED vencido. Retorna true quando ele deve ser republicado. */
  private async settleStale(candidate: typeof integrationOutbox.$inferSelect) {
    const queue = this.queueFor(candidate.topic);
    if (!queue) return true;
    const decision = staleDecision(await queue.getJobState(candidate.id), candidate.attempts);
    if (decision === 'REPUBLISH') return true;
    if (decision === 'WAIT') {
      await this.database.db.update(integrationOutbox).set({ publishedAt: new Date() }).where(and(eq(integrationOutbox.id, candidate.id), eq(integrationOutbox.state, 'PUBLISHED')));
    } else if (decision === 'COMPLETE') {
      await this.database.db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(and(eq(integrationOutbox.id, candidate.id), eq(integrationOutbox.state, 'PUBLISHED')));
    } else {
      const reason = candidate.attempts >= MAX_PUBLICATIONS ? 'Limite de republicações atingido' : 'Job esgotou as tentativas na fila';
      await this.database.db.transaction(async (tx) => {
        await tx.update(integrationOutbox).set({ state: 'FAILED', lastError: reason }).where(and(eq(integrationOutbox.id, candidate.id), eq(integrationOutbox.state, 'PUBLISHED')));
        await this.failOutbound(tx, candidate.topic, candidate.payload, reason);
      });
    }
    return false;
  }

  /** Conciliação só toca o banco (nenhuma chamada ao provedor), então vale também sem provedor selecionado: libera o corte. */
  private async reconcile() {
    try {
      await this.delivery.reconcile();
    } catch (error) {
      this.logger.error({ event: 'waha_reconcile_failed', errorType: error instanceof Error ? error.name : 'Unknown' });
    }
  }

  /** Candidatos a despacho: entradas, saídas sem predecessor e saídas cujo predecessor terminou. */
  async dispatchCandidates(now = new Date(), limit = 50) {
    const stalePublication = new Date(now.getTime() - 5 * 60_000);
    const predecessorKey = sql<string>`${integrationOutbox.payload}->>'predecessorLogicalKey'`;
    const previousOutbox = alias(integrationOutbox, 'previous_outbox');
    const previousOutboxClosed = this.database.db.select({ id: previousOutbox.id }).from(previousOutbox)
      .where(and(eq(previousOutbox.topic, 'whatsapp.outbound'), eq(previousOutbox.aggregateId, whatsappOutboundMessages.id),
        inArray(previousOutbox.state, ['COMPLETED', 'FAILED'])));
    const predecessorFinished = this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
      .where(and(eq(whatsappOutboundMessages.logicalKey, predecessorKey), or(
        // UNKNOWN libera só texto e botões: arquivo e enquete dependentes já foram cancelados no mesmo commit do UNKNOWN (markUnknown).
        inArray(whatsappOutboundMessages.status, ['SENT', 'DELIVERED', 'READ', 'FAILED', 'UNKNOWN']),
        // Revogar o vínculo pode cancelar a mensagem antes de o job em voo fechar.
        and(eq(whatsappOutboundMessages.status, 'CANCELED'), exists(previousOutboxClosed)),
      )));
    return this.database.db.select().from(integrationOutbox)
      .where(and(inArray(integrationOutbox.topic, ['whatsapp.inbound', 'whatsapp.outbound']), or(
        and(eq(integrationOutbox.state, 'PENDING'), lte(integrationOutbox.availableAt, now)),
        and(eq(integrationOutbox.state, 'PUBLISHED'), isNull(integrationOutbox.completedAt), lt(integrationOutbox.publishedAt, stalePublication)),
      ), or(eq(integrationOutbox.topic, 'whatsapp.inbound'), isNull(predecessorKey), exists(predecessorFinished))))
      .orderBy(asc(integrationOutbox.createdAt)).limit(limit);
  }

  private async dispatchBatch() {
    await this.reconcile();
    // Todos os tópicos deste despachante são do WhatsApp: sem provedor selecionado nada é publicado.
    if (readWhatsAppConfig().provider === 'OFF') return;
    const candidates = await this.dispatchCandidates();
    for (const candidate of candidates) {
      if (candidate.state === 'PUBLISHED' && !(await this.settleStale(candidate))) continue;
      const [claimed] = await this.database.db.update(integrationOutbox)
        .set({ state: 'PUBLISHED', attempts: candidate.attempts + 1, publishedAt: new Date(), lastError: null })
        .where(and(eq(integrationOutbox.id, candidate.id), eq(integrationOutbox.state, candidate.state))).returning();
      if (!claimed) continue;
      try {
        const queue = this.queueFor(claimed.topic);
        if (!queue) throw new Error(`Tópico sem consumidor: ${claimed.topic}`);
        await queue.add(claimed.topic, { outboxId: claimed.id, ...claimed.payload }, {
          jobId: claimed.id, attempts: 6, backoff: { type: 'exponential', delay: 1_000 }, removeOnComplete: 500, removeOnFail: 1_000,
          delay: claimed.topic === 'whatsapp.inbound' ? burstDelay() : 0,
        });
      } catch (error) {
        const delay = Math.min(60_000, 1_000 * 2 ** Math.min(claimed.attempts, 6));
        const message = error instanceof Error ? error.message : String(error);
        const final = claimed.attempts >= MAX_PUBLICATIONS;
        await this.database.db.transaction(async (tx) => {
          await tx.update(integrationOutbox).set({
            state: final ? 'FAILED' : 'PENDING', availableAt: new Date(Date.now() + delay), lastError: message,
          }).where(eq(integrationOutbox.id, claimed.id));
          if (final) await this.failOutbound(tx, claimed.topic, claimed.payload, 'Limite de republicações atingido');
        });
      }
    }
  }

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      await this.dispatchBatch();
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  }

  async close() {
    await Promise.all([this.inbound.close(), this.outbound.close()]);
    this.redis.disconnect();
  }
}
