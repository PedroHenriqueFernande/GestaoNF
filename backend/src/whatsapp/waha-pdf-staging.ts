// backend/src/whatsapp/waha-pdf-staging.ts
// Operações de banco do PDF WAHA preparado que precisam rodar na transação de quem as dispara (saída, cancelamento,
// desfecho, corte). A criptografia, a capacidade e a varredura ficam em `WahaPdfStagingService`.
import { whatsappLinks, whatsappWahaPdfStaging } from '@gestaonf/database/schema';
import { and, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DbExecutor } from '../assistant/db-types.js';

/** Motivos de limpeza gravados em `cleared_reason` (códigos fixos, sem dados). */
export type StagingClearReason = 'DISPATCHED' | 'CANCELED' | 'EXPIRED' | 'ORPHAN_EXPIRED' | 'OUTCOME' | 'UNKNOWN' | 'UNAVAILABLE' | 'CUTOVER';

/** Apaga os bytes do PDF preparado das saídas indicadas. Idempotente: o que já foi apagado não muda. */
export async function clearWahaStagingForOutbound(executor: Pick<DbExecutor, 'update'>, outboundMessageIds: string | string[], reason: StagingClearReason) {
  const ids = Array.isArray(outboundMessageIds) ? outboundMessageIds : [outboundMessageIds];
  if (!ids.length) return 0;
  const cleared = await executor.update(whatsappWahaPdfStaging).set({ payload: null, clearedAt: sql`now()`, clearedReason: reason })
    .where(and(inArray(whatsappWahaPdfStaging.outboundMessageId, ids), isNotNull(whatsappWahaPdfStaging.payload))).returning({ id: whatsappWahaPdfStaging.id });
  return cleared.length;
}

/** Apaga todos os bytes preparados de uma conexão (corte de provedor), com ou sem saída associada. */
export async function clearWahaStagingForConnection(executor: Pick<DbExecutor, 'update'>, connectionId: string, reason: StagingClearReason) {
  const cleared = await executor.update(whatsappWahaPdfStaging).set({ payload: null, clearedAt: sql`now()`, clearedReason: reason })
    .where(and(eq(whatsappWahaPdfStaging.connectionId, connectionId), isNotNull(whatsappWahaPdfStaging.payload))).returning({ id: whatsappWahaPdfStaging.id });
  return cleared.length;
}

export type StagingAssociation = {
  stagingId: string; outboundMessageId: string; connectionId: string; activationId: string;
  companyId: string; linkId: string; conversationId: string;
};

/**
 * Liga o PDF preparado à saída, na mesma transação que a cria. Só vale para PDF ainda sem saída, com bytes, dentro do
 * prazo e do mesmo contexto (conexão, ativação, empresa, vínculo, usuário do vínculo e conversa). Falso = nada ligado.
 */
export async function associateWahaStaging(executor: Pick<DbExecutor, 'update'>, input: StagingAssociation): Promise<boolean> {
  const owner = sql`(SELECT ${whatsappLinks.userId} FROM ${whatsappLinks} WHERE ${whatsappLinks.id} = ${input.linkId})`;
  const linked = await executor.update(whatsappWahaPdfStaging).set({ outboundMessageId: input.outboundMessageId }).where(and(
    eq(whatsappWahaPdfStaging.id, input.stagingId), isNull(whatsappWahaPdfStaging.outboundMessageId), isNotNull(whatsappWahaPdfStaging.payload),
    gt(whatsappWahaPdfStaging.expiresAt, sql`now()`),
    eq(whatsappWahaPdfStaging.connectionId, input.connectionId), eq(whatsappWahaPdfStaging.activationId, input.activationId),
    eq(whatsappWahaPdfStaging.companyId, input.companyId), eq(whatsappWahaPdfStaging.linkId, input.linkId),
    eq(whatsappWahaPdfStaging.conversationId, input.conversationId), sql`${whatsappWahaPdfStaging.userId} = ${owner}`,
  )).returning({ id: whatsappWahaPdfStaging.id });
  return linked.length === 1;
}
