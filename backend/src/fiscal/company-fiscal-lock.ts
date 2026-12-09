import { ConflictException } from '@nestjs/common';
import { and, eq, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { companies, nfseDocumentEvents, nfseDps } from '@gestaonf/database/schema';
import type { DatabaseService } from '../database/database.module.js';
import { NFSE_MESSAGES } from './nfse-messages.js';
import { DPS_IN_PROGRESS, EVENT_IN_PROGRESS } from './sale-fiscal-state.js';

type Db = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/**
 * D8: a empresa tem DPS ou evento fiscal sem destino decidido, em qualquer ambiente. Enquanto houver, nova emissão e substituição
 * esperam. Só decide dentro da transação que travou a linha da empresa (nfse-issuance / nfse-document-actions); fora dela é indicativo.
 */
/**
 * Predicado `coluna IN ('A','B',...)` com os status como LITERAIS, gerados das constantes de `sale-fiscal-state.ts`.
 * Por que não `inArray`: ele envia cada status como parâmetro ($2,$3,...). Com plano genérico (prepared statements
 * reaproveitados) o Postgres não consegue provar que o predicado implica o `WHERE status IN (...)` dos índices parciais
 * `nfse_dps_company_pending_idx` e `nfse_document_events_company_pending_idx` e deixa de usá-los.
 * `sql.raw` é seguro aqui: a lista vem de constantes fixas no código, nunca de entrada externa.
 * A varredura de pendências da E7 deve usar este mesmo helper.
 */
export function statusIn(column: AnyColumn, statuses: readonly string[]): SQL {
  const literals = statuses.map(status => `'${status.replace(/'/g, "''")}'`).join(', ');
  return sql`${column} in (${sql.raw(literals)})`;
}

/** Consulta de DPS pendente da empresa. Exportada para o teste de plano (EXPLAIN) e para a varredura da E7 reutilizar. */
export const pendingDpsQuery = (db: Db, companyId: string) =>
  db.select({ id: nfseDps.id }).from(nfseDps).where(and(eq(nfseDps.companyId, companyId), statusIn(nfseDps.status, DPS_IN_PROGRESS))).limit(1);

export const pendingEventQuery = (db: Db, companyId: string) =>
  db.select({ id: nfseDocumentEvents.id }).from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.companyId, companyId), statusIn(nfseDocumentEvents.status, EVENT_IN_PROGRESS))).limit(1);

export async function companyHasPendingFiscalWork(db: Db, companyId: string) {
  const [dps] = await pendingDpsQuery(db, companyId);
  if (dps) return true;
  const [event] = await pendingEventQuery(db, companyId);
  return !!event;
}

/**
 * D8 e D23 do Nero: trava exclusiva da empresa para trabalho fiscal. NO KEY UPDATE não bloqueia inserts com FK para a empresa.
 * Ordem única em todo caminho fiscal: empresa → venda → série → cadastros. Reentrante na mesma transação.
 */
export async function lockCompanyForFiscalWork(db: Db, companyId: string) {
  await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for('no key update');
}

export const companyLockedError = () => new ConflictException({ code: 'NFSE_COMPANY_LOCKED', message: NFSE_MESSAGES.NFSE_COMPANY_LOCKED });

export async function assertCompanyUnlocked(db: Db, companyId: string) {
  if (await companyHasPendingFiscalWork(db, companyId)) throw companyLockedError();
}
