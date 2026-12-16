import { Inject, Injectable } from '@nestjs/common';
import { integrationOutbox, nfseDocumentEvents, nfseDocuments, nfseDps } from '@gestaonf/database/schema';
import { and, asc, eq, exists, inArray, lt, lte, or } from 'drizzle-orm';
import { SystemDatabaseService } from '../database/system-database.service.js';

const NFSE_TOPICS = ['nfse.process', 'nfse.archive', 'nfse.event', 'nfse.sale_cancel'];
/** Item PUBLISHED sem conclusão há mais que isso volta a ser reivindicável (worker que caiu no meio). */
const STALE_PUBLISHED_MS = 240_000;

export type NfseOutboxJob = typeof integrationOutbox.$inferSelect;
export type NfseOutboxSettlement = Pick<typeof integrationOutbox.$inferInsert, 'state'>
  & Partial<Pick<typeof integrationOutbox.$inferInsert, 'availableAt' | 'completedAt' | 'lastError'>>;

/**
 * Estado do outbox `nfse.*` (Spec RLS 05, R1; exceção 1 da Mestra). O claim e as transições atravessam empresas, por isso rodam no
 * pool system (allowlist do F2). Quem processa é o app, no contexto de job da empresa do payload (R25 da 01). Contrato com a 09b: Spec 05, §10.
 */
@Injectable()
export class NfseOutbox {
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService) {}

  claimNext(now = new Date()): Promise<NfseOutboxJob | null> {
    return this.system.db.transaction(async (tx) => {
      const [next] = await tx.select().from(integrationOutbox).where(and(inArray(integrationOutbox.topic, NFSE_TOPICS), or(
        and(eq(integrationOutbox.state, 'PENDING'), lte(integrationOutbox.availableAt, now)),
        and(eq(integrationOutbox.state, 'PUBLISHED'), lt(integrationOutbox.publishedAt, new Date(now.getTime() - STALE_PUBLISHED_MS))),
      ))).orderBy(asc(integrationOutbox.createdAt)).for('update', { skipLocked: true }).limit(1);
      if (!next) return null;
      const [claimed] = await tx.update(integrationOutbox).set({ state: 'PUBLISHED', attempts: next.attempts + 1, publishedAt: now, lastError: null })
        .where(eq(integrationOutbox.id, next.id)).returning();
      return claimed;
    });
  }

  async settle(id: string, change: NfseOutboxSettlement) {
    await this.system.db.update(integrationOutbox).set(change).where(eq(integrationOutbox.id, id));
  }

  /** Ciclo de vida da FAILED: a reconciliação cria tarefa nova; a antiga é encerrada quando o recurso chega ao destino final (last_error preservado). */
  async completeFinishedFailures(now: Date) {
    const db = this.system.db;
    const aggregate = integrationOutbox.aggregateId;
    await db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: now }).where(and(eq(integrationOutbox.state, 'FAILED'), or(
      and(eq(integrationOutbox.topic, 'nfse.process'), exists(db.select({ id: nfseDps.id }).from(nfseDps).where(and(eq(nfseDps.id, aggregate), inArray(nfseDps.status, ['AUTHORIZED', 'REJECTED']))))),
      and(eq(integrationOutbox.topic, 'nfse.event'), exists(db.select({ id: nfseDocumentEvents.id }).from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.id, aggregate), inArray(nfseDocumentEvents.status, ['REGISTERED', 'REJECTED']))))),
      and(eq(integrationOutbox.topic, 'nfse.archive'), exists(db.select({ id: nfseDocuments.id }).from(nfseDocuments).where(and(eq(nfseDocuments.id, aggregate), eq(nfseDocuments.archiveStatus, 'ARCHIVED'))))),
    )));
  }
}
