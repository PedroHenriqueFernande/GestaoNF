/**
 * Contexto de execução dos fluxos de cobrança (Spec RLS 01, R4; Spec Planos 11.6, E19). Único arquivo do billing que fixa `accountIds`:
 * companies, company_users e accounts estão sob RLS com FORCE, e o contexto da requisição (usuário sem empresas) ou do worker (sem contexto) não os enxerga.
 */
import { sql } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';

/**
 * Worker de cobrança (webhook, efeitos, reconciliador): contexto de job da contratação do plano e, se já existe, da empresa dele.
 * `company_plans` não tem RLS, então a busca do plano roda sem contexto de empresa. Plano inexistente: executa `fn` sem contexto (os fluxos
 * tratam a ausência do plano como hoje).
 */
/** Só o cliente raiz: dentro de transação o contexto já foi fixado no início dela e o daqui seria ignorado. */
export async function runAsPlanJob<T>(db: DatabaseService['db'], planId: string, fn: () => PromiseLike<T>): Promise<T> {
  const [plan] = await db.execute<{ account_id: string; company_id: string | null }>(sql`SELECT account_id, company_id FROM company_plans WHERE id = ${planId}`);
  if (!plan) return Promise.resolve(fn());
  return runWithContext({ kind: 'job', userId: null, companyIds: plan.company_id ? [plan.company_id] : [], accountIds: [plan.account_id] }, fn);
}

/** Rota do titular sobre uma contratação dele (cancelar, desfazer, pagar, checkout de empresa existente, listar): contexto de usuário com a contratação. */
export function runAsAccountOwner<T>(userId: string, accountId: string, fn: () => PromiseLike<T>): Promise<T> {
  return runWithContext({ kind: 'user', userId, companyIds: [], accountIds: [accountId] }, fn);
}
