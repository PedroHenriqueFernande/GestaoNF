// backend/src/permissions/company-limit.ts
import { ConflictException } from '@nestjs/common';
import { companyUsers } from '@gestaonf/database/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AccountDb, AccountTx } from '../accounts/account-policy.js';

/** Empresas por usuário, somando todas as contratações (Spec RLS 01, P1 e R20). Única fonte do número. */
export const MAX_COMPANIES_PER_USER = 10;
export const USER_COMPANY_LIMIT_CODE = 'USER_COMPANY_LIMIT_REACHED';

/** Spec RLS 02, R11: um convite não pode prometer mais empresas do que um usuário pode ter. */
export const INVITATION_COMPANY_LIMIT_CODE = 'INVITATION_COMPANY_LIMIT';

export function invitationCompanyLimitMessage(): string {
  return `Um convite pode incluir no máximo ${MAX_COMPANIES_PER_USER} empresas, o limite atual por usuário.`;
}

/** R11 e R12: sem banco; conta empresas distintas. Chamada no serviço (não no Zod) para dar 409 com a mensagem. */
export function assertInvitationCompanyLimit(companyIds: readonly string[]): void {
  if (new Set(companyIds).size > MAX_COMPANIES_PER_USER) {
    throw new ConflictException({ statusCode: 409, code: INVITATION_COMPANY_LIMIT_CODE, limit: MAX_COMPANIES_PER_USER, message: invitationCompanyLimitMessage() });
  }
}

/** Quem recebe a mensagem (R24): quem cria a própria empresa, quem aceita o convite ou o titular incluindo empresas num membro. */
export type CompanyLimitAudience = 'create' | 'accept' | 'member';

export function companyLimitMessage(audience: CompanyLimitAudience, current: number, adding: number): string {
  if (audience === 'create') {
    return `Você já participa de ${MAX_COMPANIES_PER_USER} empresas, o limite atual por usuário. Para cadastrar outra, peça ao titular para remover seu acesso a uma delas.`;
  }
  if (audience === 'accept') {
    return `Você participa de ${current} empresas e este convite incluiria mais ${adding}. O limite atual é de ${MAX_COMPANIES_PER_USER} empresas por usuário. `
      + 'Peça a um titular para remover seu acesso a alguma delas ou para enviar um convite com menos empresas.';
  }
  // Sem contagem: ela inclui contratações de que o titular não participa (P2).
  return `Este usuário atingiu o limite de ${MAX_COMPANIES_PER_USER} empresas por usuário e não pode receber acesso a mais empresas agora.`;
}

function companyLimitError(audience: CompanyLimitAudience, current: number, adding: number): ConflictException {
  return new ConflictException({ message: companyLimitMessage(audience, current, adding), code: USER_COMPANY_LIMIT_CODE, limit: MAX_COMPANIES_PER_USER });
}

/**
 * Pré-checagem sem trava do cadastro de empresa (Spec Planos, E21): só antecipa o 409 para antes da contratação e da vaga.
 * Não trava nada: travar o limite antes da contratação inverte a ordem da R22 e causa deadlock (40P01).
 * A garantia é o assertCompanyLimit do passo 2, depois da trava da contratação.
 */
export async function precheckCompanyLimit(db: AccountDb, userId: string): Promise<void> {
  const [{ n: current }] = await db.execute<{ n: number }>(sql`select public.app_user_company_count(${userId}::uuid) as n`);
  if (Number(current) + 1 > MAX_COMPANIES_PER_USER) throw companyLimitError('create', Number(current), 1);
}

/**
 * R20 a R23. Chamar depois da trava da contratação e antes das travas de linha de `company_users` do `grant` (R22).
 * `companyIds`: empresas existentes que passariam a ter vínculo ativo (as já ativas não contam). `created`: empresas novas (criação).
 * A trava é por usuário e vale entre contratações; a contagem roda depois dela, num comando novo (READ COMMITTED).
 */
export async function assertCompanyLimit(tx: AccountTx, userId: string, audience: CompanyLimitAudience, companyIds: readonly string[], created = 0): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`user-company-limit:${userId}`}, 0))`);
  const [{ n: current }] = await tx.execute<{ n: number }>(sql`select public.app_user_company_count(${userId}::uuid) as n`);
  const targets = [...new Set(companyIds)];
  const active = targets.length ? await tx.select({ id: companyUsers.companyId }).from(companyUsers)
    .where(and(eq(companyUsers.userId, userId), inArray(companyUsers.companyId, targets), eq(companyUsers.status, 'ACTIVE'))) : [];
  const adding = targets.length - active.length + created;
  if (adding > 0 && current + adding > MAX_COMPANIES_PER_USER) {
    throw companyLimitError(audience, current, adding);
  }
}
