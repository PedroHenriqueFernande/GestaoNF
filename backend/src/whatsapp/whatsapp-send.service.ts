// backend/src/whatsapp/whatsapp-send.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { integrationOutbox, whatsappConnections, whatsappOutboundMessages, whatsappSendAttempts, whatsappSessions } from '@gestaonf/database/schema';
import { and, count, eq, inArray } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { MetaCloudClient, type OutboundButton } from './meta-cloud.client.js';
import { describeMetaError, isRetryableMetaError, type MetaSendError } from './meta-errors.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import type { OutboundDocument } from './whatsapp-outbound.service.js';

export type SendJob = { outboundMessageId: string; outboxId: string; attemptsMade: number; maxAttempts: number };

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
  ) {}

  private async completeOutbox(outboxId: string) {
    await this.database.db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, outboxId));
  }

  private dispatch({ messageType, phoneNumberId, recipientId, body, interactive, document }: DispatchMessage) {
    if (messageType === 'INTERACTIVE' && interactive) return this.meta.sendInteractive(phoneNumberId, recipientId, body, interactive.buttons);
    if (messageType === 'DOCUMENT' && document) return this.meta.sendDocument(phoneNumberId, recipientId, { ...document, caption: body });
    return this.meta.sendText(phoneNumberId, recipientId, body);
  }

  async process(job: SendJob) {
    const [message] = await this.database.db.select({
      id: whatsappOutboundMessages.id, status: whatsappOutboundMessages.status,
      recipientId: whatsappOutboundMessages.recipientId, body: whatsappOutboundMessages.body,
      connectionId: whatsappOutboundMessages.connectionId, linkId: whatsappOutboundMessages.linkId,
      companyId: whatsappOutboundMessages.companyId, companyLinkId: whatsappOutboundMessages.companyLinkId, requestId: whatsappOutboundMessages.requestId,
      messageType: whatsappOutboundMessages.messageType, interactive: whatsappOutboundMessages.interactive, document: whatsappOutboundMessages.document,
      conversationId: whatsappOutboundMessages.conversationId,
      phoneNumberId: whatsappConnections.phoneNumberId,
    }).from(whatsappOutboundMessages).innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappOutboundMessages.connectionId))
      .where(eq(whatsappOutboundMessages.id, job.outboundMessageId)).limit(1);
    if (!message) throw new Error('Mensagem de saída não encontrada');
    if (['SENT', 'DELIVERED', 'READ', 'CANCELED', 'FAILED'].includes(message.status)) { await this.completeOutbox(job.outboxId); return; }
    const cancel = async () => {
      await this.database.db.transaction(async (tx) => {
        await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: 'Vínculo, acesso ou solicitação indisponível', updatedAt: new Date() }).where(eq(whatsappOutboundMessages.id, message.id));
        await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, job.outboxId));
      });
    };
    if (!await this.links.canSend(message)) { await cancel(); return; }
    const [attemptRow] = await this.database.db.select({ count: count() }).from(whatsappSendAttempts).where(eq(whatsappSendAttempts.outboundMessageId, message.id));
    const attempt = attemptRow.count + 1;
    const [claimed] = await this.database.db.update(whatsappOutboundMessages).set({ status: 'SENDING', updatedAt: new Date() })
      .where(and(eq(whatsappOutboundMessages.id, message.id), inArray(whatsappOutboundMessages.status, ['QUEUED', 'SENDING']))).returning({ id: whatsappOutboundMessages.id });
    if (!claimed) { await this.completeOutbox(job.outboxId); return; }
    try {
      if (!await this.links.canSend(message)) { await cancel(); return; }
      const sent = await this.dispatch(message);
      await this.database.db.transaction(async (tx) => {
        await tx.insert(whatsappSendAttempts).values({ outboundMessageId: message.id, attempt, httpStatus: 200 });
        await tx.update(whatsappOutboundMessages).set({ status: 'SENT', providerMessageId: sent.providerMessageId, sentAt: new Date(), updatedAt: new Date() })
          .where(eq(whatsappOutboundMessages.id, message.id));
        if (message.linkId) await tx.update(whatsappSessions).set({ lastOutboundAt: new Date(), updatedAt: new Date() }).where(eq(whatsappSessions.linkId, message.linkId));
        await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date() }).where(eq(integrationOutbox.id, job.outboxId));
      });
    } catch (error) {
      const detail = message.messageType === 'DOCUMENT' ? safeDocumentError(error) : error as MetaSendError;
      const retryable = isRetryableMetaError(detail);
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
