import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { assistantActions, integrationOutbox, whatsappConnections, whatsappLinks, whatsappOutboundMessages, whatsappSendAttempts, whatsappSessions } from '@gestaonf/database/schema';
import { and, eq, gt, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { WAHA_PROPOSAL_POLL } from '../assistant/actions/waha-action-command.js';
import { DatabaseService } from '../database/database.module.js';
import { STAGING_EXPIRED, WahaPdfStagingService, WahaStagingError } from '../assistant/documents/waha-pdf-staging.service.js';
import { applyWahaEvidence, lockWahaCorrelation } from './waha-ack.js';
import { clearWahaStagingForOutbound } from './waha-pdf-staging.js';
import { RESPONSE_WINDOW_MS, UNKNOWN_AFTER_MS, wahaDeferMs } from './waha-timing.js';
import { WahaClient, WahaTransientError } from './waha.client.js';
import { WhatsAppConnectionService, PROVIDER_DEACTIVATED } from './whatsapp-connection.service.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import { documentMimeType, isStagedDocument, type OutboundMimeType } from './whatsapp-outbound.service.js';
import { WAHA_DELIVERY_UNCONFIRMED, type DispatchResult, type OutboundOps, type OutboundRow, type SendJob, type SendResult } from './whatsapp-delivery.types.js';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
type Claim = { kind: 'CLAIMED'; attemptId: string; ownerId: string; attempt: number } | { kind: 'STALE' } | { kind: 'TAKEN'; status: string | null };
const FINAL = ['SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELED', 'UNKNOWN'];

/**
 * Despacho WAHA de uma saída. Contrato: no máximo um POST por claim, com a tentativa gravada (dono e início) antes da
 * chamada; HTTP fora de qualquer transação; um `SENDING` nunca é reclamado de novo; resposta ambígua nunca autoriza
 * reenvio; indisponibilidade verificada antes do POST adia o job sem tentativa. Logs só com códigos e IDs internos.
 */
@Injectable()
export class WahaDeliveryService {
  private readonly logger = new Logger(WahaDeliveryService.name);
  private lastBacklogLog = 0;

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WahaClient) private readonly waha: WahaClient,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(WahaPdfStagingService) private readonly staging: WahaPdfStagingService,
  ) {}

  /** Sessão autenticada, conta esperada e `WORKING`: a única condição que habilita o POST. */
  private async sessionReady(): Promise<{ ready: true } | { ready: false; code: string }> {
    const config = this.connections.config();
    if (config.provider !== 'WAHA') return { ready: false, code: 'CHANNEL_UNAVAILABLE' };
    try {
      const session = await this.waha.getSession();
      if (session.status !== 'WORKING') return { ready: false, code: 'SESSION_NOT_WORKING' };
      if (session.accountId !== config.accountId) return { ready: false, code: 'ACCOUNT_MISMATCH' };
      return { ready: true };
    } catch (error) {
      return { ready: false, code: error instanceof WahaTransientError ? error.code : 'SESSION_CHECK_FAILED' };
    }
  }

  /** Dono do vínculo (a identidade que o PDF preparado precisa ter). Sem vínculo, nada coincide. */
  private async linkOwner(linkId: string): Promise<string> {
    const [link] = await this.database.db.select({ userId: whatsappLinks.userId }).from(whatsappLinks).where(eq(whatsappLinks.id, linkId)).limit(1);
    return link?.userId ?? '';
  }

  /**
   * Enquete de proposta: só sai com a proposta ainda pendente e no prazo, e só depois de o resumo ter saído. Fora disso
   * ela seria uma pergunta sem contexto. Qualquer outro tipo de saída segue sem condição.
   */
  private async pollGate(job: SendJob, message: OutboundRow): Promise<'OK' | 'PROPOSAL_CLOSED' | 'PREDECESSOR_NOT_SENT'> {
    if (message.messageType !== 'POLL') return 'OK';
    if (!message.assistantActionId) return 'PROPOSAL_CLOSED';
    const [open] = await this.database.db.select({ id: assistantActions.id }).from(assistantActions)
      .where(and(eq(assistantActions.id, message.assistantActionId), eq(assistantActions.status, 'AWAITING_CONFIRMATION'), gt(assistantActions.confirmationExpiresAt, new Date()))).limit(1);
    if (!open) return 'PROPOSAL_CLOSED';
    const [box] = await this.database.db.select({ predecessor: sql<string | null>`${integrationOutbox.payload}->>'predecessorLogicalKey'` }).from(integrationOutbox)
      .where(eq(integrationOutbox.id, job.outboxId)).limit(1);
    if (!box?.predecessor) return 'PREDECESSOR_NOT_SENT';
    const [predecessor] = await this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
      .where(and(eq(whatsappOutboundMessages.logicalKey, box.predecessor), inArray(whatsappOutboundMessages.status, ['SENT', 'DELIVERED', 'READ']))).limit(1);
    return predecessor ? 'OK' : 'PREDECESSOR_NOT_SENT';
  }

  /** Falha terminal antes de qualquer tentativa: nada foi despachado; os bytes preparados são apagados. */
  private async failTerminal(job: SendJob, message: OutboundRow, code: string): Promise<never> {
    await this.database.db.transaction(async (tx) => {
      const [failed] = await tx.update(whatsappOutboundMessages).set({ status: 'FAILED', failureReason: code, failedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(whatsappOutboundMessages.id, message.id), eq(whatsappOutboundMessages.status, 'QUEUED'))).returning({ id: whatsappOutboundMessages.id });
      if (failed) await clearWahaStagingForOutbound(tx, message.id, 'OUTCOME');
      await tx.update(integrationOutbox).set({ state: 'FAILED', lastError: code }).where(eq(integrationOutbox.id, job.outboxId));
    });
    throw new UnrecoverableError(code);
  }

  async deliver(job: SendJob, message: OutboundRow, ops: OutboundOps): Promise<SendResult> {
    // Terminal para o agendamento (a conciliação já fechou a outbox) ou dono de uma tentativa viva: nunca outro POST.
    if (message.status === 'UNKNOWN') { await ops.complete(); return; }
    if (message.status !== 'QUEUED') return;
    if (!await this.links.canSend(message)) { await ops.cancel(); return; }
    // A resposta herda o prazo da entrada de origem (não ganha uma hora nova); sem origem, vale o enfileiramento.
    const deadline = (message.originAt ?? message.createdAt).getTime() + RESPONSE_WINDOW_MS;
    if (Date.now() >= deadline) { await ops.cancel('DELIVERY_EXPIRED'); return; }
    const gate = await this.pollGate(job, message);
    if (gate !== 'OK') { await ops.cancel(gate); return; }
    if (message.messageType === 'INTERACTIVE') {
      // Botões não têm despacho WAHA: nada sai e nada é reenviado.
      return this.failTerminal(job, message, 'WAHA_MESSAGE_TYPE_UNSUPPORTED');
    }
    // Documento (PDF ou ZIP): os bytes são recuperados e decifrados antes de qualquer consulta ao WAHA. Sem bytes, nada é enviado.
    let pdf: Buffer | null = null;
    let mimetype: OutboundMimeType = 'application/pdf';
    if (message.messageType === 'DOCUMENT') {
      const document = message.document;
      // Referência legada da Meta numa saída WAHA nunca vira envio.
      if (!isStagedDocument(document)) return this.failTerminal(job, message, 'WAHA_DOCUMENT_UNSUPPORTED');
      // Tipo fora da lista fechada (Spec Nero XMLs D11): terminal, sem abrir os bytes.
      const type = documentMimeType(document);
      if (!type) return this.failTerminal(job, message, 'WAHA_DOCUMENT_UNSUPPORTED');
      mimetype = type;
      if (!message.linkId || !message.companyId || !message.conversationId || !message.activationId) return this.failTerminal(job, message, 'WAHA_STAGING_UNAVAILABLE');
      try {
        pdf = await this.staging.open(document.stagingId, {
          outboundMessageId: message.id, connectionId: message.connectionId, activationId: message.activationId, companyId: message.companyId,
          userId: await this.linkOwner(message.linkId), linkId: message.linkId, conversationId: message.conversationId,
        });
      } catch (error) {
        const code = error instanceof WahaStagingError ? error.code : 'UNAVAILABLE';
        this.logger.warn({ event: 'waha_staging_unavailable', outboundMessageId: message.id, code });
        // Vencido: cancelamento explícito, sem falha.
        if (code === 'EXPIRED') { await ops.cancel(STAGING_EXPIRED); return; }
        // Chave PDF ausente ou mal formatada é falha do ambiente, corrigível pelo operador: os bytes ficam preservados e o
        // envio é adiado até o prazo da saída. Sem prazo para outra verificação, o PDF é dado como vencido.
        if (code === 'CONFIG') {
          const next = Date.now() + wahaDeferMs();
          if (next >= deadline) { await ops.cancel(STAGING_EXPIRED); return; }
          return { deferUntil: new Date(next) };
        }
        // Chave de outra identidade (KEY_MISMATCH), bytes corrompidos ou qualquer outra causa: terminal e sem tentativa.
        return this.failTerminal(job, message, 'WAHA_STAGING_UNAVAILABLE');
      }
    }

    const session = await this.sessionReady();
    if (!session.ready) {
      const next = Date.now() + wahaDeferMs();
      this.logger.warn({ event: 'waha_session_unavailable', outboundMessageId: message.id, code: session.code, ageMs: Date.now() - message.createdAt.getTime() });
      // Sem prazo para outra verificação: a resposta velha não é enviada depois.
      if (next >= deadline) { await ops.cancel('DELIVERY_EXPIRED'); return; }
      return { deferUntil: new Date(next) };
    }

    const claim = await this.claim(message);
    if (claim.kind === 'STALE') { await ops.cancel(PROVIDER_DEACTIVATED); return; }
    if (claim.kind === 'TAKEN') { if (claim.status && FINAL.includes(claim.status)) await ops.complete(); return; }

    // Revogação entre o claim e o POST: nada foi despachado ainda.
    if (!await this.links.canSend(message)) { await this.notSent(job, message, claim, ops); return; }
    // A proposta pode ter sido decidida ou o resumo ter deixado de valer entre a primeira checagem e o claim.
    const lateGate = await this.pollGate(job, message);
    if (lateGate !== 'OK') { await this.notSent(job, message, claim, ops, lateGate); return; }
    const chatId = message.chatId ?? `${message.recipientId}@c.us`;
    if (pdf && isStagedDocument(message.document)) {
      // O PDF pode ter vencido ou sido apagado (corte, varredura) entre a leitura e o claim: nada sai.
      if (!await this.staging.isUsable(message.document.stagingId)) { await this.notSent(job, message, claim, ops, STAGING_EXPIRED); return; }
      const result = await this.waha.sendFile(chatId, { mimetype, filename: message.document.fileName, data: pdf.toString('base64') }, message.body);
      pdf = null;
      return this.settle(job, message, claim, result, deadline);
    }
    if (message.messageType === 'POLL') return this.settle(job, message, claim, await this.waha.sendPoll(chatId, WAHA_PROPOSAL_POLL), deadline);
    const result = await this.waha.sendText(chatId, message.body);
    return this.settle(job, message, claim, result, deadline);
  }

  /**
   * Claim `QUEUED -> SENDING` com a tentativa (dono e início) na mesma transação. Ordem de locks igual à do corte:
   * conexão (compartilhado) -> saída. A geração é revalidada sob o lock: uma saída criada durante o corte nunca fica
   * `SENDING` em conexão que deixou de operar.
   */
  private async claim(message: OutboundRow): Promise<Claim> {
    return this.database.db.transaction(async (tx): Promise<Claim> => {
      const [connection] = await tx.select({ activationId: whatsappConnections.activationId, status: whatsappConnections.status })
        .from(whatsappConnections).where(eq(whatsappConnections.id, message.connectionId)).limit(1).for('share');
      if (!connection || connection.status !== 'ACTIVE' || !connection.activationId || connection.activationId !== message.activationId) return { kind: 'STALE' };
      const [row] = await tx.select({ status: whatsappOutboundMessages.status }).from(whatsappOutboundMessages)
        .where(eq(whatsappOutboundMessages.id, message.id)).limit(1).for('update');
      if (!row || row.status !== 'QUEUED') return { kind: 'TAKEN', status: row?.status ?? null };
      const [last] = await tx.select({ attempt: sql<number>`coalesce(max(${whatsappSendAttempts.attempt}), 0)::int` }).from(whatsappSendAttempts)
        .where(eq(whatsappSendAttempts.outboundMessageId, message.id));
      const ownerId = randomUUID();
      const attempt = last.attempt + 1;
      const [created] = await tx.insert(whatsappSendAttempts).values({ outboundMessageId: message.id, attempt, ownerId, startedAt: sql`now()` }).returning({ id: whatsappSendAttempts.id });
      await tx.update(whatsappOutboundMessages).set({ status: 'SENDING', updatedAt: new Date() }).where(eq(whatsappOutboundMessages.id, message.id));
      return { kind: 'CLAIMED', attemptId: created.id, ownerId, attempt };
    });
  }

  /** Ordem de locks única de claim, desfecho e conciliação: saída (FOR UPDATE) -> tentativa. Evita deadlock entre eles. */
  private async lockMessage(tx: Pick<Tx, 'select'>, messageId: string) {
    return tx.select({ status: whatsappOutboundMessages.status, logicalKey: whatsappOutboundMessages.logicalKey }).from(whatsappOutboundMessages)
      .where(eq(whatsappOutboundMessages.id, messageId)).limit(1).for('update');
  }

  /** Revogação detectada antes do POST: a tentativa não despachou nada e a saída termina cancelada. */
  private async notSent(job: SendJob, message: OutboundRow, claim: Extract<Claim, { kind: 'CLAIMED' }>, ops: OutboundOps, reason = 'Vínculo, acesso ou solicitação indisponível') {
    await this.database.db.transaction(async (tx) => {
      await this.lockMessage(tx, message.id);
      await tx.update(whatsappSendAttempts).set({ outcome: 'NOT_SENT', finishedAt: new Date() })
        .where(and(eq(whatsappSendAttempts.id, claim.attemptId), eq(whatsappSendAttempts.ownerId, claim.ownerId), isNull(whatsappSendAttempts.outcome)));
      await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: reason, updatedAt: new Date() })
        .where(and(eq(whatsappOutboundMessages.id, message.id), eq(whatsappOutboundMessages.status, 'SENDING')));
      await clearWahaStagingForOutbound(tx, message.id, 'CANCELED');
    });
    await ops.complete();
  }

  /** Desfecho do POST. O banco só aceita o desfecho do dono da tentativa; a tentativa é preservada em qualquer caso. */
  private async settle(job: SendJob, message: OutboundRow, claim: Extract<Claim, { kind: 'CLAIMED' }>, result: DispatchResult, deadline: number): Promise<SendResult> {
    const ours = and(eq(whatsappSendAttempts.id, claim.attemptId), eq(whatsappSendAttempts.ownerId, claim.ownerId));
    if (result.kind === 'AMBIGUOUS') {
      // A tentativa fica sem desfecho para a reconciliação; o job termina sem reenviar.
      await this.database.db.transaction(async (tx) => {
        await this.lockMessage(tx, message.id);
        await tx.update(whatsappSendAttempts).set({ providerErrorCode: result.code, httpStatus: result.httpStatus ?? null }).where(and(ours, isNull(whatsappSendAttempts.outcome)));
        // O POST pode ter saído: os bytes não são mais necessários e nunca serão reenviados.
        await clearWahaStagingForOutbound(tx, message.id, 'DISPATCHED');
      });
      this.logger.warn({ event: 'waha_delivery_ambiguous', outboundMessageId: message.id, attempt: claim.attempt, httpStatus: result.httpStatus ?? null });
      return;
    }
    if (result.kind === 'ACCEPTED') {
      const providerId = result.providerMessageId;
      await this.database.db.transaction(async (tx) => {
        // Serializa com a persistência de ACK da mesma mensagem antes de aplicar evidências.
        await lockWahaCorrelation(tx, message.connectionId, providerId);
        await this.lockMessage(tx, message.id);
        // Uma tentativa já marcada UNKNOWN pela conciliação ainda é corrigida pela resposta da própria tentativa.
        const [attempt] = await tx.update(whatsappSendAttempts).set({ outcome: 'ACCEPTED', finishedAt: new Date(), providerMessageId: providerId, providerErrorCode: null })
          .where(and(ours, sql`(${whatsappSendAttempts.outcome} IS NULL OR ${whatsappSendAttempts.outcome} = 'UNKNOWN')`)).returning({ id: whatsappSendAttempts.id });
        if (attempt) {
          const [sent] = await tx.update(whatsappOutboundMessages).set({ status: 'SENT', providerMessageId: providerId, sentAt: sql`coalesce(${whatsappOutboundMessages.sentAt}, now())`, failureReason: null, updatedAt: new Date() })
            .where(and(eq(whatsappOutboundMessages.id, message.id), inArray(whatsappOutboundMessages.status, ['SENDING', 'UNKNOWN']))).returning({ id: whatsappOutboundMessages.id });
          if (sent && message.linkId) await tx.update(whatsappSessions).set({ lastOutboundAt: new Date(), updatedAt: new Date() }).where(eq(whatsappSessions.linkId, message.linkId));
          // Revogada com o POST em voo: o ID aceito fica registrado para correlação, sem desfazer o cancelamento.
          if (!sent) await tx.update(whatsappOutboundMessages).set({ providerMessageId: providerId, updatedAt: new Date() })
            .where(and(eq(whatsappOutboundMessages.id, message.id), isNull(whatsappOutboundMessages.providerMessageId)));
        }
        await applyWahaEvidence(tx, message.connectionId, providerId);
        await clearWahaStagingForOutbound(tx, message.id, 'DISPATCHED');
        await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(and(eq(integrationOutbox.id, job.outboxId), inArray(integrationOutbox.state, ['PENDING', 'PUBLISHED'])));
      });
      return;
    }

    const exhausted = job.attemptsMade + 1 >= job.maxAttempts || Date.now() >= deadline;
    const final = !result.retryable || exhausted;
    await this.database.db.transaction(async (tx) => {
      await this.lockMessage(tx, message.id);
      await tx.update(whatsappSendAttempts).set({ outcome: 'REJECTED', finishedAt: new Date(), providerErrorCode: result.code, httpStatus: result.httpStatus ?? null }).where(and(ours, isNull(whatsappSendAttempts.outcome)));
      const [changed] = await tx.update(whatsappOutboundMessages).set(final
        ? { status: 'FAILED', failureReason: result.code, failedAt: new Date(), updatedAt: new Date() }
        : { status: 'QUEUED', failureReason: result.code, updatedAt: new Date() })
        .where(and(eq(whatsappOutboundMessages.id, message.id), eq(whatsappOutboundMessages.status, 'SENDING'))).returning({ id: whatsappOutboundMessages.id });
      // Só a recusa definitiva encerra o PDF; uma recusa retentável ainda precisa dos bytes na próxima tentativa.
      if (final) await clearWahaStagingForOutbound(tx, message.id, 'DISPATCHED');
      // Se a saída já foi cancelada (revogação), o job simplesmente se encerra.
      if (final) await tx.update(integrationOutbox).set(changed ? { state: 'FAILED', lastError: result.code } : { state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, job.outboxId));
    });
    // Recusa definitiva ou tentativas esgotadas: o BullMQ não repete. Retentável com tentativas restantes: repete com backoff.
    if (final) throw new UnrecoverableError(result.code);
    throw new WahaTransientError(result.code);
  }

  /**
   * Conciliação durável: tentativa WAHA sem desfecho há mais de cinco minutos vira `UNKNOWN`, sem prova de aceitação nem
   * de rejeição e sem nova chamada. No mesmo commit fecha a outbox e encerra as dependências de arquivo e enquete, sem envio
   * separado; texto encadeado segue na ordem.
   */
  async reconcile(): Promise<number> {
    const stale = await this.database.db.select({ attemptId: whatsappSendAttempts.id, messageId: whatsappSendAttempts.outboundMessageId }).from(whatsappSendAttempts)
      .where(and(isNotNull(whatsappSendAttempts.ownerId), isNull(whatsappSendAttempts.outcome), lt(whatsappSendAttempts.startedAt, sql`now() - ${`${UNKNOWN_AFTER_MS} milliseconds`}::interval`)))
      .limit(100);
    let reconciled = 0;
    for (const candidate of stale) if (await this.markUnknown(candidate.attemptId, candidate.messageId)) reconciled += 1;
    await this.logBacklog();
    return reconciled;
  }

  /** No máximo um registro por minuto: quantas saídas WAHA aguardam e a idade da mais antiga (só contagem, sem conteúdo). */
  private async logBacklog() {
    if (Date.now() - this.lastBacklogLog < 60_000) return;
    this.lastBacklogLog = Date.now();
    const [row] = await this.database.db.execute<{ queued: number; oldest_age_ms: number | null }>(sql`
      SELECT count(*)::int AS queued, (extract(epoch FROM now() - min(m.created_at)) * 1000)::bigint::float8 AS oldest_age_ms
      FROM whatsapp_outbound_messages m JOIN whatsapp_connections c ON c.id = m.connection_id
      WHERE m.status = 'QUEUED' AND c.provider = 'WAHA'`);
    if (row && row.queued > 0) this.logger.log({ event: 'waha_outbound_backlog', queued: row.queued, oldestAgeMs: row.oldest_age_ms });
  }

  private async markUnknown(attemptId: string, messageId: string): Promise<boolean> {
    return this.database.db.transaction(async (tx: Tx) => {
      // Ordem de locks: saída -> tentativa (a mesma do claim e do desfecho).
      const [message] = await this.lockMessage(tx, messageId);
      if (!message) return false;
      const [attempt] = await tx.update(whatsappSendAttempts).set({ outcome: 'UNKNOWN', finishedAt: new Date(), providerErrorCode: WAHA_DELIVERY_UNCONFIRMED })
        .where(and(eq(whatsappSendAttempts.id, attemptId), isNull(whatsappSendAttempts.outcome), isNotNull(whatsappSendAttempts.ownerId),
          lt(whatsappSendAttempts.startedAt, sql`now() - ${`${UNKNOWN_AFTER_MS} milliseconds`}::interval`))).returning({ id: whatsappSendAttempts.id });
      if (!attempt) return false;
      if (message.status !== 'SENDING') return true;
      await tx.update(whatsappOutboundMessages).set({ status: 'UNKNOWN', failureReason: WAHA_DELIVERY_UNCONFIRMED, updatedAt: new Date() }).where(eq(whatsappOutboundMessages.id, messageId));
      await clearWahaStagingForOutbound(tx, messageId, 'UNKNOWN');
      await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date(), lastError: WAHA_DELIVERY_UNCONFIRMED })
        .where(and(eq(integrationOutbox.topic, 'whatsapp.outbound'), eq(integrationOutbox.aggregateId, messageId), inArray(integrationOutbox.state, ['PENDING', 'PUBLISHED'])));
      // Só arquivo e enquete pertencem à mensagem incerta e terminam sem envio. Texto e botões encadeados usam o
      // predecessor só para ordenar (propostas seguintes do mesmo turno) e seguem: o despachante trata UNKNOWN como terminado.
      const dependents = await tx.execute<{ aggregate_id: string }>(sql`
        UPDATE integration_outbox o SET state = 'COMPLETED', completed_at = now(), last_error = 'PREDECESSOR_UNKNOWN'
        FROM whatsapp_outbound_messages m
        WHERE o.topic = 'whatsapp.outbound' AND o.state IN ('PENDING', 'PUBLISHED')
          AND o.payload->>'predecessorLogicalKey' = ${message.logicalKey}
          AND m.id = o.aggregate_id AND m.message_type IN ('DOCUMENT', 'POLL')
        RETURNING o.aggregate_id`);
      const ids = dependents.map((row) => row.aggregate_id);
      if (ids.length) await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: 'PREDECESSOR_UNKNOWN', updatedAt: new Date() })
        .where(and(inArray(whatsappOutboundMessages.id, ids), eq(whatsappOutboundMessages.status, 'QUEUED')));
      if (ids.length) await clearWahaStagingForOutbound(tx, ids, 'UNKNOWN');
      this.logger.warn({ event: 'waha_delivery_unknown', outboundMessageId: messageId, attemptId, code: WAHA_DELIVERY_UNCONFIRMED, dependents: ids.length });
      return true;
    });
  }
}
