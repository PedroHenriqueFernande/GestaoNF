import { nfseDocumentEvents, nfseDocuments, nfseDps, nfseEmissionRequests } from '@gestaonf/database/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.module.js';
import { CANCELLATION_EVENT } from './nfse-event-contract.js';

type Db = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/** Situação da solicitação a partir das suas DPS: uma regra para o histórico (`get`) e para o estado da venda (`state`). */
export const emissionStatus = (states: string[]) => states.every(s => s === 'AUTHORIZED') ? 'AUTHORIZED' : states.some(s => s === 'AUTHORIZED') ? 'PARTIAL'
  : states.every(s => s === 'REJECTED') ? 'REJECTED' : states.some(s => s === 'UNKNOWN') ? 'UNKNOWN' : 'PROCESSING';

/** Regra única de recusa (D15): usada pelo texto da venda e pelos avisos a quem pediu. */
export const REJECTION_WITHOUT_REASON = 'Motivo não informado pela SEFIN Nacional.';
export type FiscalNotice = { kind: 'EMISSION' | 'CANCELLATION'; message: string };
type Outcome = { final: boolean; rejected: boolean; message: string | null };

/** Solicitação recusada: todas as DPS com destino final e ao menos uma REJECTED (inclui a parcial). */
export function emissionOutcome(dps: ReadonlyArray<{ status: string; lastError: string | null }>): Outcome {
  const final = dps.length > 0 && dps.every(d => d.status === 'AUTHORIZED' || d.status === 'REJECTED');
  const rejected = final && dps.some(d => d.status === 'REJECTED');
  return { final, rejected, message: rejected ? dps.find(d => d.status === 'REJECTED' && d.lastError)?.lastError ?? REJECTION_WITHOUT_REASON : null };
}

export const cancellationOutcome = (status: string, lastError: string | null): Outcome =>
  ({ final: status === 'REGISTERED' || status === 'REJECTED', rejected: status === 'REJECTED', message: status === 'REJECTED' ? lastError ?? REJECTION_WITHOUT_REASON : null });

export type SaleOutcome = { kind: 'EMISSION' | 'CANCELLATION'; id: string; rejected: boolean; message: string | null };

/** Desfecho final mais recente de cada venda (emissão ou cancelamento); andamento não conta. Regra única do texto da venda e do modal (D15). */
export async function latestSaleOutcomes(db: Db, companyIds: readonly string[], saleIds: readonly string[]): Promise<Map<string, SaleOutcome>> {
  const latest = new Map<string, SaleOutcome & { createdAt: Date }>();
  if (!companyIds.length || !saleIds.length) return latest;
  const emissions = await db.select({ id: nfseEmissionRequests.id, saleId: nfseEmissionRequests.saleId, createdAt: nfseEmissionRequests.createdAt }).from(nfseEmissionRequests)
    .where(and(inArray(nfseEmissionRequests.companyId, [...companyIds]), inArray(nfseEmissionRequests.saleId, [...saleIds])));
  const dps = emissions.length ? await db.select({ emissionId: nfseDps.emissionId, status: nfseDps.status, lastError: nfseDps.lastError }).from(nfseDps)
    .where(and(inArray(nfseDps.companyId, [...companyIds]), inArray(nfseDps.emissionId, emissions.map(e => e.id)))).orderBy(asc(nfseDps.dpsNumber)) : [];
  const events = await db.select({ id: nfseDocumentEvents.id, saleId: nfseDps.sourceSaleId, status: nfseDocumentEvents.status, lastError: nfseDocumentEvents.lastError, createdAt: nfseDocumentEvents.createdAt })
    .from(nfseDocumentEvents)
    .innerJoin(nfseDocuments, and(eq(nfseDocuments.companyId, nfseDocumentEvents.companyId), eq(nfseDocuments.id, nfseDocumentEvents.documentId)))
    .innerJoin(nfseDps, and(eq(nfseDps.companyId, nfseDocuments.companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
    .where(and(inArray(nfseDocumentEvents.companyId, [...companyIds]), inArray(nfseDps.sourceSaleId, [...saleIds]), eq(nfseDocumentEvents.eventType, CANCELLATION_EVENT)));
  // Pedidos da mesma venda são serializados (D8/D13): a ordem de criação é a ordem dos desfechos.
  const consider = (saleId: string | null, createdAt: Date, outcome: SaleOutcome & { final: boolean }) => {
    if (!saleId || !outcome.final) return;
    const current = latest.get(saleId);
    if (!current || createdAt > current.createdAt) latest.set(saleId, { kind: outcome.kind, id: outcome.id, rejected: outcome.rejected, message: outcome.message, createdAt });
  };
  for (const e of emissions) consider(e.saleId, e.createdAt, { kind: 'EMISSION', id: e.id, ...emissionOutcome(dps.filter(d => d.emissionId === e.id)) });
  for (const e of events) consider(e.saleId, e.createdAt, { kind: 'CANCELLATION', id: e.id, ...cancellationOutcome(e.status, e.lastError) });
  return latest;
}

export async function saleFiscalNotice(db: Db, companyId: string, saleId: string): Promise<FiscalNotice | null> {
  const latest = (await latestSaleOutcomes(db, [companyId], [saleId])).get(saleId);
  return latest?.rejected && latest.message ? { kind: latest.kind, message: latest.message } : null;
}
