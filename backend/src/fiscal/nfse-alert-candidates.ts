import { Inject, Injectable } from '@nestjs/common';
import { integrationOutbox, nfseDocumentEvents, nfseDps } from '@gestaonf/database/schema';
import { and, asc, desc, eq, isNull, like, lt, sql } from 'drizzle-orm';
import { SystemDatabaseService } from '../database/system-database.service.js';
import { statusIn } from './company-fiscal-lock.js';
import { DPS_IN_PROGRESS, EVENT_IN_PROGRESS } from './sale-fiscal-state.js';

// Spec §9 (NFS-e): pendência parada há mais de 30 minutos; teto por condição para não inundar o log.
export const ALERT_STALE_AFTER_MS = 30 * 60_000;
export const ALERT_SCAN_LIMIT = 200;

/**
 * Varredura dos alertas do worker de NFS-e (Spec RLS 05, R2; exceção 6 da Mestra). Atravessa empresas, por isso roda no pool
 * system (allowlist do F2). Só lê: o descarte D14 e qualquer escrita fiscal ficam no app, item a item, no contexto da empresa.
 */
@Injectable()
export class NfseAlertCandidates {
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService) {}

  async scan(now: Date) {
    const db = this.system.db;
    const cutoff = new Date(now.getTime() - ALERT_STALE_AFTER_MS);
    // Os predicados de status usam `statusIn` (literais): só assim o plano genérico usa os índices parciais da 0069.
    const [exhausted, staleDps, staleEvents, failed, discardable, stuckSaleEffects] = await Promise.all([
      db.select({ id: nfseDps.id, companyId: nfseDps.companyId }).from(nfseDps).where(and(eq(nfseDps.status, 'UNKNOWN'), isNull(nfseDps.nextActionAt))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: nfseDps.id, companyId: nfseDps.companyId }).from(nfseDps).where(and(statusIn(nfseDps.status, DPS_IN_PROGRESS), lt(nfseDps.updatedAt, cutoff))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: nfseDocumentEvents.id, companyId: nfseDocumentEvents.companyId }).from(nfseDocumentEvents).where(and(statusIn(nfseDocumentEvents.status, EVENT_IN_PROGRESS), lt(nfseDocumentEvents.updatedAt, cutoff))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: integrationOutbox.id, topic: integrationOutbox.topic, payload: integrationOutbox.payload }).from(integrationOutbox).where(and(like(integrationOutbox.topic, 'nfse.%'), eq(integrationOutbox.state, 'FAILED'))).orderBy(desc(integrationOutbox.createdAt)).limit(ALERT_SCAN_LIMIT),
      db.select({ dpsId: nfseDps.id, companyId: nfseDps.companyId, lastError: nfseDps.lastError }).from(integrationOutbox)
        .innerJoin(nfseDps, eq(nfseDps.id, integrationOutbox.aggregateId))
        .where(and(eq(integrationOutbox.topic, 'nfse.process'), eq(integrationOutbox.state, 'FAILED'), statusIn(nfseDps.status, ['RESERVED', 'READY']), isNull(nfseDps.sentAt)))
        .orderBy(asc(integrationOutbox.createdAt)).limit(ALERT_SCAN_LIMIT),
      // Efeito na venda pendente há mais de 30 min (Spec Configurações RF1.8). Literais no predicado para usar o índice parcial da 0073.
      db.select({ id: nfseDocumentEvents.id, companyId: nfseDocumentEvents.companyId }).from(nfseDocumentEvents)
        .where(and(sql`${nfseDocumentEvents.cancelSale}`, statusIn(nfseDocumentEvents.status, ['REGISTERED']), isNull(nfseDocumentEvents.saleEffect), lt(nfseDocumentEvents.processedAt, cutoff)))
        .limit(ALERT_SCAN_LIMIT),
    ]);
    return { exhausted, staleDps, staleEvents, failed, discardable, stuckSaleEffects };
  }
}
