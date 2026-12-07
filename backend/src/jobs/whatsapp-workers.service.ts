import { Inject, Injectable } from '@nestjs/common';
import { integrationOutbox } from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import { DelayedError, Worker, type Job } from 'bullmq';
import { NiloService } from '../assistant/nilo.service.js';
import { DatabaseService } from '../database/database.module.js';
import { IdentityUnavailableError, WahaIdentityService } from '../whatsapp/waha-identity.service.js';
import { readWhatsAppConfig } from '../whatsapp/whatsapp-config.js';
import { WhatsAppSendService } from '../whatsapp/whatsapp-send.service.js';
import { WHATSAPP_INBOUND_QUEUE, WHATSAPP_OUTBOUND_QUEUE, redisConnection } from './queue.js';

@Injectable()
export class WhatsAppWorkersService {
  private readonly redis = redisConnection();
  private inbound?: Worker;
  private outbound?: Worker;

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(NiloService) private readonly nilo: NiloService,
    @Inject(WhatsAppSendService) private readonly sender: WhatsAppSendService,
    @Inject(WahaIdentityService) private readonly identity: WahaIdentityService,
  ) {}

  start() {
    // Sem provedor selecionado (`OFF`) o worker não consome nem chama nenhum provedor.
    if (readWhatsAppConfig().provider === 'OFF') return;
    this.inbound = new Worker(WHATSAPP_INBOUND_QUEUE, async (job, token) => this.deferIfAsked(job, token, await this.processInbound({
      outboxId: String(job.data.outboxId), inboxEventId: String(job.data.inboxEventId), activationId: typeof job.data.activationId === 'string' ? job.data.activationId : null,
    }, { attemptsMade: job.attemptsMade, maxAttempts: job.opts.attempts ?? 1 })), { connection: this.redis as never, concurrency: Number(process.env.NILO_WORKER_CONCURRENCY ?? '4') });

    this.outbound = new Worker(WHATSAPP_OUTBOUND_QUEUE, async (job, token) => this.deferIfAsked(job, token, await this.sender.process({
      outboundMessageId: String(job.data.outboundMessageId), outboxId: String(job.data.outboxId), activationId: typeof job.data.activationId === 'string' ? job.data.activationId : null,
      attemptsMade: job.attemptsMade, maxAttempts: job.opts.attempts ?? 1,
    })), { connection: this.redis as never, concurrency: Number(process.env.WHATSAPP_SEND_CONCURRENCY ?? '8'), limiter: { max: 40, duration: 1_000 } });
  }

  /**
   * Indisponibilidade não gasta tentativa: o job vai para `delayed` com o token do worker e `DelayedError` impede que
   * o BullMQ o complete ou o conte como falha. Os registros de outbox continuam `PUBLISHED`.
   */
  private async deferIfAsked(job: Job, token: string | undefined, result: void | { deferUntil: Date }) {
    if (!result) return;
    await job.moveToDelayed(result.deferUntil.getTime(), token);
    throw new DelayedError();
  }

  /**
   * Entrada WAHA nasce com remetente `PENDING`: a identidade é comprovada aqui, antes do Nero. Sem prova a entrada
   * termina sem resposta e com dono (o outbox fecha). Indisponibilidade da comprovação não gasta tentativas do job:
   * devolve `deferUntil` (espera de 15 s) até o prazo de 1 h desde o recebimento; vencido, a entrada termina
   * `UNRESOLVED` com `IDENTITY_EXPIRED`. Outras falhas relançam para a fila repetir dentro das tentativas.
   */
  async processInbound(data: { outboxId: string; inboxEventId: string; activationId: string | null }, attempt: { attemptsMade: number; maxAttempts: number }): Promise<void | { deferUntil: Date }> {
    const complete = () => this.database.db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, data.outboxId));
    try {
      const outcome = await this.identity.resolveInboxSender(data.inboxEventId, data.activationId);
      if (outcome === 'RESOLVED') await this.nilo.processInboxEvent(data.inboxEventId, data.activationId);
      await complete();
    } catch (error) {
      if (error instanceof IdentityUnavailableError) {
        const next = await this.identity.nextAttemptAt(data.inboxEventId);
        if (next) return { deferUntil: next };
        await this.identity.abandon(data.inboxEventId, 'IDENTITY_EXPIRED');
        await complete();
        return;
      }
      if (attempt.attemptsMade + 1 >= attempt.maxAttempts) {
        await this.database.db.update(integrationOutbox).set({ state: 'FAILED', lastError: error instanceof Error ? error.message : String(error) }).where(eq(integrationOutbox.id, data.outboxId));
      }
      throw error;
    }
  }

  async close() {
    await Promise.all([this.inbound?.close(), this.outbound?.close()]);
    this.redis.disconnect();
  }
}
