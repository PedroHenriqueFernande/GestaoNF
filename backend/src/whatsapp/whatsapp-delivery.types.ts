import type { whatsappOutboundMessages } from '@gestaonf/database/schema';

/** Resultado de um despacho WAHA, sem payload, corpo, chat ou URL. `httpStatus` só acompanha a tentativa para diagnóstico. */
export type DispatchResult =
  | { kind: 'ACCEPTED'; providerMessageId: string }
  | { kind: 'REJECTED'; code: string; retryable: boolean; httpStatus?: number }
  | { kind: 'AMBIGUOUS'; code: 'WAHA_DELIVERY_UNCONFIRMED'; httpStatus?: number };

/** Código sanitizado gravado quando uma aceitação não pôde ser provada nem descartada. */
export const WAHA_DELIVERY_UNCONFIRMED = 'WAHA_DELIVERY_UNCONFIRMED' as const;

/** `activationId` é a geração gravada no payload do outbox; precisa coincidir com a do agregado. */
export type SendJob = { outboundMessageId: string; outboxId: string; attemptsMade: number; maxAttempts: number; activationId?: string | null };

/** `deferUntil`: o consumidor adia o job (sem gastar tentativa) em vez de completá-lo. */
export type SendResult = void | { deferUntil: Date };

export type OutboundRow = Pick<typeof whatsappOutboundMessages.$inferSelect,
  'id' | 'status' | 'recipientId' | 'body' | 'connectionId' | 'linkId' | 'companyId' | 'companyLinkId' | 'requestId' | 'messageType'
  | 'interactive' | 'document' | 'conversationId' | 'activationId' | 'chatId' | 'assistantActionId' | 'createdAt' | 'originAt' | 'logicalKey'> & { provider: string; phoneNumberId: string | null };

/** Encerramentos comuns do job, fornecidos por quem carregou a saída. */
export type OutboundOps = {
  cancel(reason?: string): Promise<void>;
  complete(): Promise<void>;
};
