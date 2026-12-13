import { NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { AccountDb } from '../accounts/account-policy.js';
import { runWithContext } from '../database/tenant-context.js';
import { AccountOwnerRequiredException } from '../permissions/actor.js';

/**
 * Spec 13: as rotas de plano exigem o titular da contratação. Quem não pertence à contratação nem à empresa do plano recebe 404 (não revela o plano);
 * o membro que não é titular recebe 403 ACCOUNT_OWNER_REQUIRED. Devolve a contratação do plano, para o contexto do fluxo (billing-context.ts).
 * Spec RLS 01 (E19): `accounts` só é visível ao titular; o vínculo do não titular vem de `app_user_memberships()`, não de leitura direta das tabelas.
 */
export async function assertPlanOwner(db: AccountDb, planId: string, userId: string): Promise<string> {
  const [plan] = await db.execute<{ account_id: string; company_id: string | null }>(sql`SELECT account_id, company_id FROM company_plans WHERE id = ${planId}`);
  if (!plan) throw new NotFoundException('Plano não encontrado');
  const [owner] = await inUserContext(db, userId, () => db.execute(sql`SELECT 1 FROM accounts WHERE id = ${plan.account_id} AND owner_user_id = ${userId}`));
  if (owner) return plan.account_id;
  const links = await inUserContext(db, userId, () => db.execute<{ company_id: string; account_id: string }>(sql`SELECT company_id, account_id FROM public.app_user_memberships()`));
  if (links.some(link => link.account_id === plan.account_id || (plan.company_id !== null && link.company_id === plan.company_id))) throw new AccountOwnerRequiredException();
  throw new NotFoundException('Plano não encontrado');
}

/**
 * Contratação da empresa, se o usuário é o titular dela. Quem não é titular (membro ou estranho) recebe 404, sem revelar a empresa.
 * A empresa não é visível sem contexto: o vínculo e a contratação saem de `app_user_memberships()`.
 */
export async function ownedAccountOfCompany(db: AccountDb, userId: string, companyId: string): Promise<string> {
  const rows = await inUserContext(db, userId, () => db.execute<{ account_id: string }>(sql`SELECT m.account_id FROM public.app_user_memberships() m
    JOIN accounts a ON a.id = m.account_id WHERE m.company_id = ${companyId} AND a.owner_user_id = ${userId}`));
  if (!rows[0]) throw new NotFoundException('Empresa não encontrada');
  return rows[0].account_id;
}

/** Dentro de transação o contexto é o dela; fora, abre o contexto de usuário (sem empresas), como o do interceptor das rotas só com AccessGuard. */
function inUserContext<T>(db: AccountDb, userId: string, fn: () => PromiseLike<T>): Promise<T> {
  return runWithContext({ kind: 'user', userId, companyIds: [] }, fn);
}
