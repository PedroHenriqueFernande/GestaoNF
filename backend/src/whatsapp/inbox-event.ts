import type { whatsappInboxEvents } from '@gestaonf/database/schema';
import { isWindowElapsed } from './waha-timing.js';

export type InboxEventRow = typeof whatsappInboxEvents.$inferSelect;
/** Entrada com remetente comprovado: a única que pode chegar ao lock, ao agrupamento e ao Nero. */
export type ResolvedInboxEvent = Omit<InboxEventRow, 'senderId' | 'senderResolution'> & { senderId: string; senderResolution: 'RESOLVED' };

export function isResolvedInboxEvent(event: InboxEventRow): event is ResolvedInboxEvent {
  return event.senderResolution === 'RESOLVED' && event.senderId !== null;
}

/** Entrada WAHA: só ela carrega o endereço do chat. Define o formato das saídas e dos controles (texto em vez de botões). */
export const isWahaEvent = (event: Pick<InboxEventRow, 'chatId'>) => event.chatId !== null;

/**
 * Horário original da entrada WAHA; nulo para entradas Meta, sem esse limite. O webhook tolera até 5 min de relógio
 * adiantado: por isso vale o MENOR entre o horário do provedor e o do recebimento (sem o do provedor, o do recebimento).
 */
export function inboundOriginAt(event: Pick<InboxEventRow, 'chatId' | 'providerOccurredAt' | 'receivedAt'>): Date | null {
  if (!event.chatId) return null;
  return event.providerOccurredAt && event.providerOccurredAt < event.receivedAt ? event.providerOccurredAt : event.receivedAt;
}

/** Entrada WAHA velha demais (ex.: após queda longa): termina sem resposta. */
export function isInboundExpired(event: Pick<InboxEventRow, 'chatId' | 'providerOccurredAt' | 'receivedAt'>, now = Date.now()) {
  const origin = inboundOriginAt(event);
  return origin !== null && isWindowElapsed(origin.getTime(), now);
}
