import { whatsappOutboundMessages, whatsappStatusEvents } from '@gestaonf/database/schema';
import { and, eq, sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.module.js';
import type { WahaAckStatus } from './waha-webhook.js';

type Executor = Pick<DatabaseService['db'], 'select' | 'update' | 'execute'>;

/** Falha atribuída só a um ACK `ERROR`: pode ser desfeita por evidência melhor. */
export const WAHA_ACK_ERROR = 'WAHA_ACK_ERROR';
const RANK = { SENT: 1, DELIVERED: 2, READ: 3 } as const;
const STATE_BY_RANK = ['SENT', 'DELIVERED', 'READ'] as const;

/** Chave comum da gravação do ID de resposta e da persistência/aplicação de ACK da mesma mensagem. */
export const wahaAckLockKey = (connectionId: string, providerMessageId: string) => `waha-ack:${connectionId}:${providerMessageId}`;

/** Lock transacional da correlação. Nunca atravessa HTTP: só é tomado dentro de uma transação curta de banco. */
export async function lockWahaCorrelation(tx: Pick<Executor, 'execute'>, connectionId: string, providerMessageId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${wahaAckLockKey(connectionId, providerMessageId)}, 0))`);
}

type Evidence = { status: string; occurredAt: Date };
const earliest = (events: Evidence[], statuses: readonly string[]) => events.filter((event) => statuses.includes(event.status)).map((event) => event.occurredAt.getTime()).sort((a, b) => a - b)[0];
const latest = (events: Evidence[], statuses: readonly string[]) => events.filter((event) => statuses.includes(event.status)).map((event) => event.occurredAt.getTime()).sort((a, b) => b - a)[0];

/**
 * Estado que a evidência de ACK de uma mensagem comprova. `ERROR` só vale sem evidência de entrega e quando não é mais
 * antigo que o último `SERVER`: assim o resultado não depende da ordem de chegada.
 */
export function evidenceState(events: Evidence[]) {
  const server = earliest(events, ['SERVER']), device = earliest(events, ['DEVICE']), read = earliest(events, ['READ', 'PLAYED']);
  const rank = read !== undefined ? 3 : device !== undefined ? 2 : server !== undefined ? 1 : 0;
  const error = latest(events, ['ERROR']);
  const lastServer = latest(events, ['SERVER']);
  const failed = error !== undefined && rank < 2 && (lastServer === undefined || error >= lastServer);
  return { rank, failed, server, device, read, error };
}

/**
 * Aplica à saída a evidência guardada para `(connectionId, providerMessageId)`. Chamar sob `lockWahaCorrelation`.
 * Progressão monotônica SENT < DELIVERED < READ; timestamps já gravados são preservados; `PENDING` não avança; uma
 * saída `UNKNOWN` só é corrigida porque o vínculo por ID já existe (gravado pela mesma tentativa).
 */
export async function applyWahaEvidence(tx: Executor, connectionId: string, providerMessageId: string) {
  const [message] = await tx.select({
    id: whatsappOutboundMessages.id, status: whatsappOutboundMessages.status, failureReason: whatsappOutboundMessages.failureReason,
    sentAt: whatsappOutboundMessages.sentAt, deliveredAt: whatsappOutboundMessages.deliveredAt, readAt: whatsappOutboundMessages.readAt,
  }).from(whatsappOutboundMessages)
    .where(and(eq(whatsappOutboundMessages.connectionId, connectionId), eq(whatsappOutboundMessages.providerMessageId, providerMessageId))).limit(1).for('update');
  if (!message) return;
  const ackFailure = message.status === 'FAILED' && message.failureReason === WAHA_ACK_ERROR;
  if (!['SENT', 'DELIVERED', 'READ', 'UNKNOWN'].includes(message.status) && !ackFailure) return;

  const events = await tx.select({ status: whatsappStatusEvents.status, occurredAt: whatsappStatusEvents.occurredAt }).from(whatsappStatusEvents)
    .where(and(eq(whatsappStatusEvents.connectionId, connectionId), eq(whatsappStatusEvents.providerMessageId, providerMessageId),
      sql`${whatsappStatusEvents.payload}->>'source' = 'WAHA'`));
  const proof = evidenceState(events as Array<{ status: WahaAckStatus; occurredAt: Date }>);
  const currentRank = message.status in RANK ? RANK[message.status as keyof typeof RANK] : 0;
  const update: Partial<typeof whatsappOutboundMessages.$inferInsert> = {};
  if (proof.rank > currentRank) {
    update.status = STATE_BY_RANK[proof.rank - 1];
    if (ackFailure) { update.failedAt = null; update.failureReason = null; }
    if (message.status === 'UNKNOWN') update.failureReason = null;
  } else if (proof.failed && (message.status === 'SENT' || message.status === 'UNKNOWN')) {
    update.status = 'FAILED';
    update.failedAt = new Date(proof.error!);
    update.failureReason = WAHA_ACK_ERROR;
  }
  if (!message.sentAt && proof.server !== undefined) update.sentAt = new Date(proof.server);
  if (!message.deliveredAt && proof.device !== undefined) update.deliveredAt = new Date(proof.device);
  if (!message.readAt && proof.read !== undefined) update.readAt = new Date(proof.read);
  if (Object.keys(update).length === 0) return;
  await tx.update(whatsappOutboundMessages).set({ ...update, updatedAt: new Date() }).where(eq(whatsappOutboundMessages.id, message.id));
}
