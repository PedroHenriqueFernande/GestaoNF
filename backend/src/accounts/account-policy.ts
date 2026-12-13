import { companies } from '@gestaonf/database/schema';
import { and, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import type { DatabaseService } from '../database/database.module.js';
import { CompanyReadOnlyException } from '../permissions/actor.js';

export type AccountTx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];
export type AccountDb = DatabaseService['db'] | AccountTx;

/**
 * Fonte única do acesso por empresa (Spec Planos e Cobrança 11.1). A contratação (accounts) segue no gate;
 * account_subscriptions não, e fica só com a cota de usuários.
 * Legível: empresa e contratação ACTIVE e algum plano da empresa fora de EXPIRED.
 */
export function companyReadable(companyId: SQLWrapper) {
  return sql`exists (select 1 from companies ac join accounts aa on aa.id=ac.account_id join company_plans cp on cp.company_id=ac.id and cp.account_id=ac.account_id
    where ac.id=${companyId} and ac.status='ACTIVE' and aa.status='ACTIVE' and cp.state<>'EXPIRED')`;
}

/**
 * Operacional: plano Liberado, ou ativo antes de access_until e de ends_at. É a mesma regra de planStanding
 * (billing/billing-standing.ts), garantida por tests/billing-access-equivalence.test.ts. `at` só existe para esse teste.
 */
export function companyOperational(companyId: SQLWrapper, at: SQLWrapper = sql`now()`) {
  return sql`exists (select 1 from companies ac join accounts aa on aa.id=ac.account_id join company_plans cp on cp.company_id=ac.id and cp.account_id=ac.account_id
    where ac.id=${companyId} and ac.status='ACTIVE' and aa.status='ACTIVE'
      and (cp.state='EXEMPT' or (cp.state='ACTIVE' and ${at}<cp.access_until and (cp.ends_at is null or ${at}<cp.ends_at))))`;
}

/**
 * RN-23: sem nenhuma empresa operacional entre todos os vínculos ativos, o usuário está travado. Função DEFINER da 0084
 * (`app_user_has_operational_company`): enxerga todos os vínculos, qualquer que seja o contexto de empresas. Espelho de `companyOperational`,
 * garantido por tests/billing-access-equivalence.test.ts. Exige contexto de execução (rls_context_missing sem ele).
 */
export function userHasOperationalCompany(userId: string) {
  return sql`public.app_user_has_operational_company(${userId}::uuid)`;
}

/** Spec Planos 11.3: vincular usuário (convite ou gestão de acesso) só a empresas operacionais. */
export async function assertCompaniesOperational(db: AccountDb, companyIds: readonly string[]) {
  if (!companyIds.length) return;
  const [readOnly] = await db.select({ tradeName: companies.tradeName }).from(companies)
    .where(and(inArray(companies.id, [...companyIds]), sql`not ${companyOperational(companies.id)}`)).orderBy(companies.tradeName).limit(1);
  if (readOnly) throw new CompanyReadOnlyException(readOnly.tradeName);
}
