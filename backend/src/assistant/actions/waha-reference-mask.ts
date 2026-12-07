// backend/src/assistant/actions/waha-reference-mask.ts
import { assistantActions, neroConversations, whatsappLinks } from '@gestaonf/database/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db-types.js';
import { hashWahaReference, looseReferenceCandidates, maskLooseReferences, maskWahaReferences } from './waha-action-command.js';

/**
 * Tira de um texto WAHA de entrada (digitado, legenda ou transcrição) qualquer referência de proposta: a forma
 * "VERBO código" e o código solto cujo hash coincide com uma proposta da conexão. Nenhum desses textos pode comandar
 * uma ação, e a referência nunca chega à inbox, ao histórico nem ao modelo.
 */
export async function maskWahaInboundText(executor: Pick<DbExecutor, 'select'>, connectionId: string, text: string): Promise<string> {
  const masked = maskWahaReferences(text);
  const candidates = looseReferenceCandidates(masked);
  if (!candidates.length) return masked;
  const hashes = candidates.map(hashWahaReference);
  const rows = await executor.select({ hash: assistantActions.confirmationTokenHash }).from(assistantActions)
    .innerJoin(neroConversations, eq(neroConversations.id, assistantActions.conversationId))
    .innerJoin(whatsappLinks, eq(whatsappLinks.id, neroConversations.linkId))
    .where(and(inArray(assistantActions.confirmationTokenHash, hashes), eq(whatsappLinks.connectionId, connectionId)));
  if (!rows.length) return masked;
  const known = new Set(rows.map((row) => row.hash));
  return maskLooseReferences(masked, (token) => known.has(hashWahaReference(token)));
}
