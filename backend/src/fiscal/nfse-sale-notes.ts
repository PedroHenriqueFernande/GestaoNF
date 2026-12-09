import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { nfseDocumentEvents, nfseDocuments, nfseDps } from '@gestaonf/database/schema';
import type { DatabaseService } from '../database/database.module.js';
import { CANCELLATION_EVENT } from './nfse-event-contract.js';
import { asNfseEnvironment, type NfseEnvironment } from './nfse-environments.js';
import { latestSaleOutcomes } from './nfse-rejections.js';
import { DPS_IN_PROGRESS, EVENT_IN_PROGRESS } from './sale-fiscal-state.js';

type Db = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export type SaleNote = { id: string; number: string; environment: NfseEnvironment; status: 'AUTHORIZED' | 'CANCELLED' | 'SUBSTITUTED'; officialXml: string; authorizedAt: Date; emissionId: string | null };
export type SaleNoteSituation = 'AUTORIZADA' | 'CANCELADA' | 'SUBSTITUIDA' | 'AGUARDANDO_SEFIN' | 'RECUSADA' | 'SEM_NOTA';
/** Quais notas entregar e o que dizer (RN29). `notes` vazio: sem arquivo. */
export type SaleNoteFiles = { situation: SaleNoteSituation; notes: SaleNote[]; rejection: string | null; cancellationInProgress: boolean; cancellationRejected: string | null };

async function notesWhere(db: Db, companyId: string, filter: SQL, order: 'authorization' | 'numbering'): Promise<SaleNote[]> {
  const rows = await db.select({ id: nfseDocuments.id, number: nfseDocuments.number, environment: nfseDocuments.environment, status: nfseDocuments.status,
    officialXml: nfseDocuments.officialXml, authorizedAt: nfseDocuments.authorizedAt, emissionId: nfseDps.emissionId })
    .from(nfseDocuments).innerJoin(nfseDps, and(eq(nfseDps.companyId, nfseDocuments.companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
    .where(and(eq(nfseDocuments.companyId, companyId), filter)).orderBy(...(order === 'numbering' ? [asc(nfseDps.dpsNumber)] : [asc(nfseDocuments.authorizedAt), asc(nfseDps.dpsNumber)]));
  return rows.map(row => ({ ...row, environment: asNfseEnvironment(row.environment), status: row.status as SaleNote['status'] }));
}

/** Notas de uma solicitação de emissão, na ordem da numeração (aviso de autorização, RN25). */
export function emissionDocuments(db: Db, companyId: string, emissionId: string) {
  return notesWhere(db, companyId, eq(nfseDps.emissionId, emissionId), 'numbering');
}

/**
 * Precedência da RN29 (D10): emissão em andamento; recusa como desfecho mais recente (com as vigentes, se houver); vigentes;
 * a última nota (ou as da mesma solicitação), com a marca do gerador; nenhuma nota.
 */
export async function saleNoteFiles(db: Db, companyId: string, saleId: string): Promise<SaleNoteFiles> {
  const quiet = { rejection: null, cancellationInProgress: false, cancellationRejected: null };
  const [running] = await db.select({ id: nfseDps.id }).from(nfseDps)
    .where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.sourceSaleId, saleId), inArray(nfseDps.status, [...DPS_IN_PROGRESS]))).limit(1);
  if (running) return { situation: 'AGUARDANDO_SEFIN', notes: [], ...quiet };
  const notes = await notesWhere(db, companyId, eq(nfseDps.sourceSaleId, saleId), 'authorization');
  const active = notes.filter(note => note.status === 'AUTHORIZED');
  const latest = (await latestSaleOutcomes(db, [companyId], [saleId])).get(saleId);
  if (latest?.kind === 'EMISSION' && latest.rejected) return { situation: 'RECUSADA', notes: active, ...quiet, rejection: latest.message };
  if (active.length) {
    const [pending] = await db.select({ id: nfseDocumentEvents.id }).from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.companyId, companyId),
      inArray(nfseDocumentEvents.documentId, active.map(note => note.id)), eq(nfseDocumentEvents.eventType, CANCELLATION_EVENT),
      inArray(nfseDocumentEvents.status, [...EVENT_IN_PROGRESS]))).limit(1);
    return { situation: 'AUTORIZADA', notes: active, rejection: null, cancellationInProgress: Boolean(pending),
      cancellationRejected: latest?.kind === 'CANCELLATION' && latest.rejected ? latest.message : null };
  }
  if (notes.length) {
    const last = notes[notes.length - 1];
    const sameRequest = last.emissionId ? notes.filter(note => note.emissionId === last.emissionId) : [last];
    return { situation: last.status === 'CANCELLED' ? 'CANCELADA' : 'SUBSTITUIDA', notes: sameRequest, ...quiet };
  }
  return { situation: 'SEM_NOTA', notes: [], ...quiet };
}
