import { Inject, Injectable } from '@nestjs/common';
import { integrationOutbox, whatsappConnections, whatsappInboxEvents, whatsappOutboundMessages, whatsappStatusEvents } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { maskWahaInboundText } from '../assistant/actions/waha-reference-mask.js';
import { DatabaseService } from '../database/database.module.js';
import { applyWahaEvidence, lockWahaCorrelation } from './waha-ack.js';
import type { WahaAck, WahaIncomingMessage } from './waha-webhook.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { MAX_PROVIDER_MESSAGE_ID, type MetaInboundMessage, type MetaStatusUpdate } from './whatsapp.schemas.js';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
export type PersistResult = { persisted: true } | { persisted: false; reason: 'DUPLICATE' | 'STALE' };

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object') : [];
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

@Injectable()
export class WhatsAppIngressService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
  ) {}

  /**
   * Trava a conexão em modo compartilhado (o corte a altera com `FOR NO KEY UPDATE`) e confere a geração.
   * Falso se a ativação mudou ou a conexão deixou de operar entre a leitura e a gravação.
   */
  private async holdsGeneration(tx: Tx, connectionId: string, activationId: string) {
    const [connection] = await tx.select({ activationId: whatsappConnections.activationId, status: whatsappConnections.status })
      .from(whatsappConnections).where(eq(whatsappConnections.id, connectionId)).limit(1).for('share');
    return connection?.status === 'ACTIVE' && connection.activationId === activationId;
  }

  parse(payload: Record<string, unknown>) {
    const messages: MetaInboundMessage[] = [];
    const statuses: MetaStatusUpdate[] = [];
    for (const entry of records(payload.entry)) for (const change of records(entry.changes)) {
      const value = object(change.value);
      const metadata = object(value?.metadata);
      const phoneNumberId = typeof metadata?.phone_number_id === 'string' ? metadata.phone_number_id : '';
      const contacts = records(value?.contacts);
      const contactByWaId = new Map(contacts.map((contact) => {
        const profile = object(contact.profile);
        return [String(contact.wa_id ?? ''), typeof profile?.name === 'string' ? profile.name : null];
      }));
      for (const message of records(value?.messages)) {
        const textObject = object(message.text);
        const interactive = object(message.interactive);
        const buttonReply = object(interactive?.button_reply);
        const listReply = object(interactive?.list_reply);
        const text = typeof textObject?.body === 'string' ? textObject.body
          : typeof buttonReply?.title === 'string' ? buttonReply.title
          : typeof listReply?.title === 'string' ? listReply.title : null;
        const senderId = String(message.from ?? '');
        if (!phoneNumberId || !senderId || typeof message.id !== 'string' || !message.id || message.id.length > MAX_PROVIDER_MESSAGE_ID) continue;
        messages.push({
          providerMessageId: message.id, phoneNumberId, senderId,
          senderName: contactByWaId.get(senderId) ?? null,
          messageType: typeof message.type === 'string' ? message.type : 'unknown', text,
          payload: message,
        });
      }
      for (const status of records(value?.statuses)) {
        if (!phoneNumberId || typeof status.id !== 'string' || !status.id || status.id.length > MAX_PROVIDER_MESSAGE_ID || typeof status.status !== 'string') continue;
        const timestamp = Number(status.timestamp);
        statuses.push({
          phoneNumberId, providerMessageId: status.id, status: status.status.toUpperCase(),
          occurredAt: Number.isFinite(timestamp) ? new Date(timestamp * 1000) : new Date(), payload: status,
        });
      }
    }
    return { messages, statuses };
  }

  async persist(payload: Record<string, unknown>) {
    const parsed = this.parse(payload);
    // Só a conexão Meta ativa ingere: a mesma identificação usada por vínculo, envio e corte.
    const active = await this.connections.active();
    const meta = active?.provider === 'META' && active.phoneNumberId ? { id: active.id, activationId: active.activationId, phoneNumberId: active.phoneNumberId } : null;
    for (const message of parsed.messages) {
      if (!meta || message.phoneNumberId !== meta.phoneNumberId) continue;
      await this.database.db.transaction(async (tx) => {
        if (!await this.holdsGeneration(tx, meta.id, meta.activationId)) return;
        const [event] = await tx.insert(whatsappInboxEvents).values({
          connectionId: meta.id, activationId: meta.activationId, providerMessageId: message.providerMessageId, senderId: message.senderId,
          eventType: 'MESSAGE', messageType: message.messageType, messageText: message.text, payload: message.payload,
        }).onConflictDoNothing().returning({ id: whatsappInboxEvents.id });
        if (event) await tx.insert(integrationOutbox).values({ topic: 'whatsapp.inbound', aggregateId: event.id, payload: { inboxEventId: event.id, activationId: meta.activationId } });
      });
    }
    for (const status of parsed.statuses) {
      if (!meta || status.phoneNumberId !== meta.phoneNumberId) continue;
      await this.database.db.insert(whatsappStatusEvents).values({
        connectionId: meta.id, activationId: meta.activationId, providerMessageId: status.providerMessageId, status: status.status,
        payload: status.payload, occurredAt: status.occurredAt,
      }).onConflictDoNothing();
      const update: Partial<typeof whatsappOutboundMessages.$inferInsert> = { updatedAt: new Date() };
      if (status.status === 'SENT') update.sentAt = status.occurredAt;
      if (status.status === 'DELIVERED') update.deliveredAt = status.occurredAt;
      if (status.status === 'READ') update.readAt = status.occurredAt;
      if (status.status === 'FAILED') update.failedAt = status.occurredAt;
      if (['SENT', 'DELIVERED', 'READ', 'FAILED'].includes(status.status)) update.status = status.status;
      await this.database.db.update(whatsappOutboundMessages).set(update)
        .where(and(eq(whatsappOutboundMessages.connectionId, meta.id), eq(whatsappOutboundMessages.providerMessageId, status.providerMessageId)));
    }
    return { accepted: true, messages: parsed.messages.length, statuses: parsed.statuses.length };
  }

  /**
   * Entrada WAHA já autenticada e normalizada. O remetente chega nulo e `PENDING`: a identidade só é comprovada
   * pelo worker, antes do vínculo e do Nero. A geração é revalidada na transação e a entrada nasce com a fila
   * de processamento, ou nenhuma das duas.
   */
  async persistIncoming(connectionId: string, activationId: string, message: WahaIncomingMessage): Promise<PersistResult> {
    return this.database.db.transaction(async (tx) => {
      if (!await this.holdsGeneration(tx, connectionId, activationId)) return { persisted: false as const, reason: 'STALE' as const };
      // Texto digitado ou legenda nunca carrega a referência de uma proposta: nem a forma "VERBO código" nem o código solto.
      const messageText = message.text ? await maskWahaInboundText(tx, connectionId, message.text) : null;
      const [event] = await tx.insert(whatsappInboxEvents).values({
        connectionId, activationId, providerMessageId: message.providerMessageId, senderId: null, senderResolution: 'PENDING',
        chatId: message.chatId, providerOccurredAt: message.occurredAt, eventType: message.eventType, messageType: message.messageType,
        messageText, payload: message.payload,
      }).onConflictDoNothing().returning({ id: whatsappInboxEvents.id });
      if (!event) return { persisted: false as const, reason: 'DUPLICATE' as const };
      await tx.insert(integrationOutbox).values({ topic: 'whatsapp.inbound', aggregateId: event.id, payload: { inboxEventId: event.id, activationId } });
      return { persisted: true as const };
    });
  }

  /**
   * Evidência de ACK de uma saída do próprio número. Guarda sempre (mesmo antes de a saída ter ID registrado) e aplica
   * à saída correlata por ID externo e conexão, nunca por texto ou janela de tempo. O lock da correlação é o mesmo da
   * gravação do ID de resposta: uma das duas operações sempre enxerga a outra. Nunca cria turno.
   */
  async persistAck(connectionId: string, activationId: string, ack: WahaAck): Promise<PersistResult> {
    return this.database.db.transaction(async (tx) => {
      if (!await this.holdsGeneration(tx, connectionId, activationId)) return { persisted: false as const, reason: 'STALE' as const };
      await lockWahaCorrelation(tx, connectionId, ack.providerMessageId);
      const [row] = await tx.insert(whatsappStatusEvents).values({
        connectionId, activationId, providerMessageId: ack.providerMessageId, status: ack.status,
        payload: { source: 'WAHA', ack: ack.ack }, occurredAt: ack.occurredAt,
      }).onConflictDoNothing().returning({ id: whatsappStatusEvents.id });
      if (row) await applyWahaEvidence(tx, connectionId, ack.providerMessageId);
      return row ? { persisted: true as const } : { persisted: false as const, reason: 'DUPLICATE' as const };
    });
  }
}
