import { ForbiddenException, Logger } from '@nestjs/common';
import { accountMembers, accounts, companies, companyUsers } from '@gestaonf/database/schema';
import { ALL_PERMISSIONS, ROLE_LABELS, isPermissionKey, sortByCatalog, type PermissionKey, type RoleLabel } from '@gestaonf/permissions';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import { companyAvailable, type AccountDb } from '../accounts/account-policy.js';
import type { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import { assertPolicy, type Actor, type PermissionPolicy } from './actor.js';

/** O rótulo fica fora do Actor: só serve para apresentação (/companies, lista de usuários). */
export type ResolvedMembership = Readonly<{ actor: Actor; roleLabel: RoleLabel }>;
const logger = new Logger('PermissionResolver');

type MembershipLink = { company_id: string; account_id: string; link_active: boolean; company_active: boolean };

/**
 * Vínculos do usuário pelo resolvedor DEFINER `app_user_memberships()` (Spec RLS 01, R7, R9 e R14),
 * inclusive inativos. Abre o próprio contexto de usuário; só aceita o cliente raiz, porque dentro de transação o contexto
 * já foi fixado no início dela e o `userId` daqui seria ignorado.
 */
export async function userLinks(db: DatabaseService['db'], userId: string): Promise<MembershipLink[]> {
  const rows = await runWithContext({ kind: 'user', userId, companyIds: [] }, () =>
    db.execute<MembershipLink>(sql`select company_id, account_id, link_active, company_active from public.app_user_memberships()`));
  return [...rows];
}

/**
 * Única consulta de autorização (Spec 7.1): vínculo ativo, empresa e contratação disponíveis,
 * titularidade e permissões efetivas. Função de módulo, no padrão de account-policy.ts,
 * usada por guards, Nero, suporte e workers. Spec RLS 01, R9:
 * - dentro de transação, roda sob o contexto dela (empresa fora do contexto fica invisível e vira negação);
 * - fora, resolve os vínculos pelo DEFINER e roda a consulta com exatamente essas empresas no contexto.
 * A disponibilidade (empresa, contratação e assinatura) continua só em `companyAvailable`.
 */
export async function resolveMemberships(db: AccountDb, userId: string, scope: readonly string[] | 'all'): Promise<ResolvedMembership[]> {
  if (scope !== 'all' && scope.length === 0) return [];
  if (db instanceof PgTransaction) return membershipsQuery(db, userId, scope);
  const wanted = scope === 'all' ? null : new Set(scope);
  const companyIds = (await userLinks(db, userId))
    .filter((link) => link.link_active && link.company_active && (!wanted || wanted.has(link.company_id)))
    .map((link) => link.company_id);
  if (!companyIds.length) return [];
  return runWithContext({ kind: 'user', userId, companyIds }, () => membershipsQuery(db, userId, scope));
}

/** R10: único jeito de uma rota só com AccessGuard ler dados por empresa. As empresas saem do resolvedor (I5). */
export function runAsMember<T>(userId: string, memberships: readonly ResolvedMembership[], fn: () => PromiseLike<T>): Promise<T> {
  return runWithContext({ kind: 'user', userId, companyIds: memberships.map((m) => m.actor.companyId) }, fn);
}

async function membershipsQuery(db: AccountDb, userId: string, scope: readonly string[] | 'all'): Promise<ResolvedMembership[]> {
  const rows = await db.select({
    companyId: companyUsers.companyId, accountId: companies.accountId, ownerUserId: accounts.ownerUserId,
    memberUserId: accountMembers.userId, roleLabel: accountMembers.roleLabel, permissions: accountMembers.permissions,
  }).from(companyUsers)
    .innerJoin(companies, eq(companies.id, companyUsers.companyId))
    .innerJoin(accounts, eq(accounts.id, companies.accountId))
    .leftJoin(accountMembers, and(eq(accountMembers.accountId, companies.accountId), eq(accountMembers.userId, companyUsers.userId)))
    .where(and(eq(companyUsers.userId, userId), eq(companyUsers.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyAvailable(companies.id),
      ...(scope === 'all' ? [] : [inArray(companyUsers.companyId, [...scope])])))
    .orderBy(asc(companyUsers.companyId));
  return rows.map(row => {
    const accountOwner = row.ownerUserId === userId;
    if (!accountOwner && row.memberUserId === null) logger.warn({ event: 'permission_row_missing', userId, companyId: row.companyId });
    const permissions = accountOwner ? ALL_PERMISSIONS : (row.permissions ?? []).filter(isPermissionKey);
    const roleLabel: RoleLabel = accountOwner ? 'OWNER' : ROLE_LABELS.find(label => label === row.roleLabel) ?? 'COLLABORATOR';
    return { roleLabel, actor: { userId, companyId: row.companyId, accountId: row.accountId, accountOwner, permissions: new Set(permissions) } };
  });
}

export async function resolveActor(db: AccountDb, userId: string, companyId: string): Promise<Actor | null> {
  const [membership] = await resolveMemberships(db, userId, [companyId]);
  return membership?.actor ?? null;
}

/** Forma pública das permissões efetivas (Spec 8.1). `role` é o campo legado, removido na contração (Spec 6.4). */
export function presentMembership(membership: ResolvedMembership) {
  return {
    roleLabel: membership.roleLabel,
    accountOwner: membership.actor.accountOwner,
    permissions: sortByCatalog(membership.actor.permissions),
    role: membership.roleLabel,
  };
}

/**
 * Revalida, dentro da transação de escrita (ou do serviço), o vínculo ativo e uma política (uma ou várias chaves).
 * Fecha a janela entre o guard e a escrita para operações com trava.
 */
export async function requireMembershipPolicy(db: AccountDb, userId: string, companyId: string, policy: PermissionPolicy, entry: string): Promise<ResolvedMembership> {
  const [membership] = await resolveMemberships(db, userId, [companyId]);
  if (!membership) throw new ForbiddenException('Sem acesso à empresa');
  assertPolicy(membership.actor, policy, entry);
  return membership;
}

export function requireMembershipPermission(db: AccountDb, userId: string, companyId: string, key: PermissionKey, entry: string): Promise<ResolvedMembership> {
  return requireMembershipPolicy(db, userId, companyId, { kind: 'all', keys: [key] }, entry);
}
