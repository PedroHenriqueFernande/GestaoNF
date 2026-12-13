// backend/src/whatsapp/whatsapp-send.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { integrationOutbox, whatsappConnections, whatsappOutboundMessages, whatsappSendAttempts, whatsappSessions } from '@gestaonf/database/schema';
import { and, count, eq, inArray } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { MetaCloudClient, type OutboundButton } from './meta-cloud.client.js';
import { describeMetaError, isRetryableMetaError, type MetaSendError } from './meta-errors.js';
import { WahaDeliveryService } from './waha-delivery.service.js';
import { WhatsAppConnectionService, PROVIDER_DEACTIVATED } from './whatsapp-connection.service.js';
import type { SendJob, SendResult } from './whatsapp-delivery.types.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import { clearWahaStagingForOutbound } from './waha-pdf-staging.js';
import { DOCUMENT_READ_ONLY, documentAllowed } from './whatsapp-document-access.js';
import type { OutboundDocument } from './whatsapp-outbound.service.js';

export type { SendJob, SendResult } from './whatsapp-delivery.types.js';

type DispatchMessage = {
  messageType: string;
  phoneNumberId: string;
  recipientId: string;
  body: string;
  interactive: { buttons: OutboundButton[] } | null;
  document: OutboundDocument | null;
};

/** Documento pode ter nome, URL ou token refletido pelo provedor. Só códigos numéricos cruzam esta fronteira. */
function safeDocumentError(error: unknown): MetaSendError {
  const code = (value: unknown) => {
    const number = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) ? number : undefined;
  };
  const providerCode = error !== null && typeof error === 'object' && 'providerCode' in error ? code(error.providerCode) : undefined;
  const httpStatus = error !== null && typeof error === 'object' && 'httpStatus' in error ? code(error.httpStatus) : undefined;
  const safe = new Error('Não foi possível enviar o documento pela Meta');
  safe.name = 'MetaDocumentSendError';
  // Sem cause ou referência ao erro original, inclusive para o erro lançado à fila.
  return Object.assign(safe, { providerCode, httpStatus });
}

@Injectable()
export class WhatsAppSendService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(MetaCloudClient) private readonly meta: MetaCloudClient,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(WahaDeliveryService) private readonly wahaDelivery: WahaDeliveryService,
  ) {}

  private async completeOutbox(outboxId: string) {
    await this.database.db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, outboxId));
  }

  private dispatch({ messageType, phoneNumberId, recipientId, body, interactive, document }: DispatchMessage) {
    // Enquete só existe no WAHA: na Meta a proposta segue pelos botões.
    if (messageType === 'POLL') throw new UnrecoverableError('Enquete incompatível com o transporte');
    if (messageType === 'INTERACTIVE' && interactive) return this.meta.sendInteractive(phoneNumberId, recipientId, body, interactive.buttons);
    // Só a forma legada (`media_id`) segue pela Meta; PDF preparado de WAHA nunca chega aqui.
    if (messageType === 'DOCUMENT' && document && 'mediaId' in document) return this.meta.sendDocument(phoneNumberId, recipientId, { ...document, caption: body });
    if (messageType === 'DOCUMENT') throw new UnrecoverableError('Documento incompatível com o transporte');
    return this.meta.sendText(phoneNumberId, recipientId, body);
  }

  /** Resultado com `deferUntil`: o consumidor adia o job (sem gastar tentativa) em vez de completá-lo. */
  async process(job: SendJob): Promise<SendResult> {
    const [message] = await this.database.db.select({
      id: whatsappOutboundMessages.id, status: whatsappOutboundMessages.status,
      recipientId: whatsappOutboundMessages.recipientId, body: whatsappOutboundMessages.body,
      connectionId: whatsappOutboundMessages.connectionId, linkId: whatsappOutboundMessages.linkId,
      companyId: whatsappOutboundMessages.companyId, companyLinkId: whatsappOutboundMessages.companyLinkId, requestId: whatsappOutboundMessages.requestId,
      messageType: whatsappOutboundMessages.messageType, interactive: whatsappOutboundMessages.interactive, document: whatsappOutboundMessages.document,
      conversationId: whatsappOutboundMessages.conversationId, activationId: whatsappOutboundMessages.activationId, chatId: whatsappOutboundMessages.chatId,
      assistantActionId: whatsappOutboundMessages.assistantActionId, createdAt: whatsappOutboundMessages.createdAt, originAt: whatsappOutboundMessages.originAt, logicalKey: whatsappOutboundMessages.logicalKey,
      phoneNumberId: whatsappConnections.phoneNumberId, provider: whatsappConnections.provider,
    }).from(whatsappOutboundMessages).innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappOutboundMessages.connectionId))
      .where(eq(whatsappOutboundMessages.id, job.outboundMessageId)).limit(1);
    if (!message) throw new Error('Mensagem de saída não encontrada');
    if (['SENT', 'DELIVERED', 'READ', 'CANCELED', 'FAILED', 'UNKNOWN'].includes(message.status)) {
      // Desfecho já decidido: qualquer PDF preparado que tenha sobrado não tem mais uso.
      await clearWahaStagingForOutbound(this.database.db, message.id, 'OUTCOME');
      await this.completeOutbox(job.outboxId);
      return;
    }
    // WAHA só cancela o que ainda é seu para cancelar (QUEUED): um SENDING pertence a uma tentativa em andamento.
    const cancelable = message.provider === 'WAHA' ? ['QUEUED'] : ['QUEUED', 'SENDING'];
    const cancel = async (reason = 'Vínculo, acesso ou solicitação indisponível') => {
      await this.database.db.transaction(async (tx) => {
        const canceled = await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: reason, updatedAt: new Date() })
          .where(and(eq(whatsappOutboundMessages.id, message.id), inArray(whatsappOutboundMessages.status, cancelable))).returning({ id: whatsappOutboundMessages.id });
        if (canceled.length) await clearWahaStagingForOutbound(tx, message.id, 'CANCELED');
        await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, job.outboxId));
      });
    };
    // Nenhum job antigo age só porque o `connectionId` voltou a ser ativo: a geração da saída precisa ser a vigente.
    const generation = job.activationId !== undefined && job.activationId !== message.activationId ? 'STALE' : await this.connections.generation(message.connectionId, message.activationId);
    if (generation === 'STALE') { await cancel(PROVIDER_DEACTIVATED); return; }
    if (generation === 'UNAVAILABLE') throw new Error('Canal do WhatsApp fora da seleção deste processo');
    if (message.provider === 'WAHA') return this.wahaDelivery.deliver(job, message, { cancel, complete: () => this.completeOutbox(job.outboxId) });
    // Ramo Meta (legado): mesma classificação de erros e mesmo despacho de antes.
    if (!message.phoneNumberId) throw new UnrecoverableError('Despacho indisponível para este transporte');
    if (!await this.links.canSend(message)) { await cancel(); return; }
    // Spec Planos RN-23: arquivo enfileirado antes do bloqueio não sai de empresa só leitura.
    if (message.messageType === 'DOCUMENT' && !(await documentAllowed(this.database, message))) { await cancel(DOCUMENT_READ_ONLY); return; }
    const [attemptRow] = await this.database.db.select({ count: count() }).from(whatsappSendAttempts).where(eq(whatsappSendAttempts.outboundMessageId, message.id));
    const attempt = attemptRow.count + 1;
    // Claim transacional: a geração é revalidada sob o lock compartilhado da conexão (a mesma ordem do corte: conexão -> saída).
    const claim = await this.database.db.transaction(async (tx) => {
      const [connection] = await tx.select({ activationId: whatsappConnections.activationId, status: whatsappConnections.status })
        .from(whatsappConnections).where(eq(whatsappConnections.id, message.connectionId)).limit(1).for('share');
      if (!connection || connection.status !== 'ACTIVE' || !connection.activationId || connection.activationId !== message.activationId) return 'STALE' as const;
      const [claimed] = await tx.update(whatsappOutboundMessages).set({ status: 'SENDING', updatedAt: new Date() })
        .where(and(eq(whatsappOutboundMessages.id, message.id), inArray(whatsappOutboundMessages.status, ['QUEUED', 'SENDING']))).returning({ id: whatsappOutboundMessages.id });
      return claimed ? 'CLAIMED' as const : 'GONE' as const;
    });
    if (claim === 'STALE') { await cancel(PROVIDER_DEACTIVATED); return; }
    if (claim === 'GONE') { await this.completeOutbox(job.outboxId); return; }
    try {
      if (!await this.links.canSend(message)) { await cancel(); return; }
      const sent = await this.dispatch({ ...message, phoneNumberId: message.phoneNumberId });
      await this.database.db.transaction(async (tx) => {
        await tx.insert(whatsappSendAttempts).values({ outboundMessageId: message.id, attempt, httpStatus: 200 });
        await tx.update(whatsappOutboundMessages).set({ status: 'SENT', providerMessageId: sent.providerMessageId, sentAt: new Date(), updatedAt: new Date() })
          .where(eq(whatsappOutboundMessages.id, message.id));
        if (message.linkId) await tx.update(whatsappSessions).set({ lastOutboundAt: new Date(), updatedAt: new Date() }).where(eq(whatsappSessions.linkId, message.linkId));
        await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, job.outboxId));
      });
    } catch (error) {
      const detail = message.messageType === 'DOCUMENT' ? safeDocumentError(error) : error as MetaSendError;
      // Incompatibilidade de transporte (enquete, PDF preparado) não muda com nova tentativa.
      const retryable = !(error instanceof UnrecoverableError) && isRetryableMetaError(detail);
      const final = !retryable || job.attemptsMade + 1 >= job.maxAttempts;
      const reason = describeMetaError(detail);
      await this.database.db.transaction(async (tx) => {
        await tx.insert(whatsappSendAttempts).values({
          outboundMessageId: message.id, attempt, httpStatus: detail.httpStatus,
          providerErrorCode: detail.providerCode !== undefined ? String(detail.providerCode) : null, errorMessage: detail.message,
        });
        await tx.update(whatsappOutboundMessages).set({ status: final ? 'FAILED' : 'QUEUED', failureReason: reason, failedAt: final ? new Date() : null, updatedAt: new Date() })
          .where(and(eq(whatsappOutboundMessages.id, message.id), eq(whatsappOutboundMessages.status, 'SENDING')));
        if (final) await tx.update(integrationOutbox).set({ state: 'FAILED', lastError: reason }).where(eq(integrationOutbox.id, job.outboxId));
      });
      if (!retryable) throw new UnrecoverableError(reason);
      throw detail;
    }
  }
}
