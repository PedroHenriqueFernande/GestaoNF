import { ForbiddenException, Logger } from '@nestjs/common';
import { accountMembers, accounts, companies, companyUsers } from '@gestaonf/database/schema';
import { ALL_PERMISSIONS, ROLE_LABELS, SCREEN_PERMISSIONS, isPermissionKey, sortByCatalog, type PermissionKey, type RoleLabel } from '@gestaonf/permissions';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import { companyOperational, companyReadable, userHasOperationalCompany, type AccountDb } from '../accounts/account-policy.js';
import type { CompanyAccess } from '../billing/billing-standing.js';
import type { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import { assertPolicy, BillingRequiredException, CompanyReadOnlyException, type Actor, type PermissionPolicy } from './actor.js';

/** O rótulo e o nome ficam fora do Actor: servem para apresentação e para a mensagem de só leitura. */
export type ResolvedMembership = Readonly<{ actor: Actor; roleLabel: RoleLabel; companyName: string }>;
/** Classificação obrigatória de cada ponto que revalida o vínculo (Spec Planos 11.2). */
export type AccessMode = 'read' | 'write' | 'download';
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
 * Roda `fn` no contexto das empresas do usuário (Spec RLS 01, R9; Spec Planos 11.2, E19):
 * - dentro de transação, sob o contexto dela (empresa fora do contexto fica invisível e vira negação);
 * - fora, resolve os vínculos pelo DEFINER e roda com exatamente as empresas ativas do escopo no contexto; sem nenhuma, devolve `empty`.
 */
async function inLinkContext<T>(db: AccountDb, userId: string, scope: readonly string[] | 'all', fn: () => Promise<T>, empty: T): Promise<T> {
  if (db instanceof PgTransaction) return fn();
  const wanted = scope === 'all' ? null : new Set(scope);
  const companyIds = (await userLinks(db, userId))
    .filter((link) => link.link_active && link.company_active && (!wanted || wanted.has(link.company_id)))
    .map((link) => link.company_id);
  if (!companyIds.length) return empty;
  return runWithContext({ kind: 'user', userId, companyIds }, fn);
}

/** R10: único jeito de uma rota só com AccessGuard ler dados por empresa. As empresas saem do resolvedor (I5). */
export function runAsMember<T>(userId: string, memberships: readonly ResolvedMembership[], fn: () => PromiseLike<T>): Promise<T> {
  return runWithContext({ kind: 'user', userId, companyIds: memberships.map((m) => m.actor.companyId) }, fn);
}

function membershipRows(db: AccountDb, userId: string, scope: readonly string[] | 'all') {
  return db.select({
    companyId: companyUsers.companyId, accountId: companies.accountId, ownerUserId: accounts.ownerUserId, companyName: companies.tradeName,
    memberUserId: accountMembers.userId, roleLabel: accountMembers.roleLabel, permissions: accountMembers.permissions,
    operational: sql<boolean>`${companyOperational(companies.id)}`,
  }).from(companyUsers)
    .innerJoin(companies, eq(companies.id, companyUsers.companyId))
    .innerJoin(accounts, eq(accounts.id, companies.accountId))
    .leftJoin(accountMembers, and(eq(accountMembers.accountId, companies.accountId), eq(accountMembers.userId, companyUsers.userId)))
    .where(and(eq(companyUsers.userId, userId), eq(companyUsers.status, 'ACTIVE'), eq(companies.status, 'ACTIVE'), companyReadable(companies.id),
      ...(scope === 'all' ? [] : [inArray(companyUsers.companyId, [...scope])])))
    .orderBy(asc(companyUsers.companyId));
}
type MembershipRow = Awaited<ReturnType<typeof membershipRows>>[number];

function toMembership(row: MembershipRow, userId: string): ResolvedMembership {
  const accountOwner = row.ownerUserId === userId;
  if (!accountOwner && row.memberUserId === null) logger.warn({ event: 'permission_row_missing', userId, companyId: row.companyId });
  const permissions = accountOwner ? ALL_PERMISSIONS : (row.permissions ?? []).filter(isPermissionKey);
  const roleLabel: RoleLabel = accountOwner ? 'OWNER' : ROLE_LABELS.find(label => label === row.roleLabel) ?? 'COLLABORATOR';
  const access: CompanyAccess = row.operational ? 'OPERATIONAL' : 'READ_ONLY';
  return { roleLabel, companyName: row.companyName, actor: { userId, companyId: row.companyId, accountId: row.accountId, accountOwner, permissions: new Set(permissions), access } };
}

/**
 * RN-23: o usuário tem alguma empresa operacional entre todos os vínculos? A função DEFINER enxerga todos eles
 * (um contexto de empresas só com as do escopo mentiria sobre o travado, Spec Planos 11.2, E19). Fora de transação abre o contexto de usuário.
 */
export async function hasOperationalCompany(db: AccountDb, userId: string): Promise<boolean> {
  const ask = async () => (await db.execute<{ ok: boolean }>(sql`select ${userHasOperationalCompany(userId)} as ok`))[0];
  const row = db instanceof PgTransaction ? await ask() : await runWithContext({ kind: 'user', userId, companyIds: [] }, ask);
  return row?.ok === true;
}

/**
 * Única consulta de autorização (Spec 7.1 e Spec Planos 11.2): vínculo ativo, empresa legível, acesso por empresa,
 * titularidade e permissões efetivas. Usuário travado (nenhuma empresa operacional entre todos os vínculos) recebe lista vazia.
 */
export async function resolveMemberships(db: AccountDb, userId: string, scope: readonly string[] | 'all'): Promise<ResolvedMembership[]> {
  if (scope !== 'all' && scope.length === 0) return [];
  const rows = await inLinkContext(db, userId, scope, () => membershipRows(db, userId, scope), []);
  if (!rows.length) return [];
  const locked = !rows.some(row => row.operational) && (scope === 'all' || !(await hasOperationalCompany(db, userId)));
  return locked ? [] : rows.map(row => toMembership(row, userId));
}

/** Só para GET /companies e billing: as empresas legíveis mesmo com o usuário travado, todas LOCKED (Spec Planos 9). */
export async function resolveCompanyList(db: AccountDb, userId: string): Promise<Array<{ membership: ResolvedMembership; access: CompanyAccess | 'LOCKED' }>> {
  const rows = await inLinkContext(db, userId, 'all', () => membershipRows(db, userId, 'all'), []);
  const locked = !rows.some(row => row.operational);
  return rows.map(row => {
    const membership = toMembership(row, userId);
    return { membership, access: locked ? 'LOCKED' : membership.actor.access };
  });
}

/**
 * Só para workers que terminam operação já pedida (RN-26): vínculo ativo, empresa legível e permissões efetivas,
 * sem o corte de usuário travado. A regra de acesso continua em account-policy (companyReadable). Rotas HTTP e Nero não usam.
 */
export async function resolveRequesterMembership(db: AccountDb, userId: string, companyId: string): Promise<ResolvedMembership | null> {
  const [row] = await inLinkContext(db, userId, [companyId], () => membershipRows(db, userId, [companyId]), []);
  return row ? toMembership(row, userId) : null;
}

export async function resolveActor(db: AccountDb, userId: string, companyId: string): Promise<Actor | null> {
  const [membership] = await resolveMemberships(db, userId, [companyId]);
  return membership?.actor ?? null;
}

/** Forma pública das permissões efetivas (Spec 8.1). Em só leitura, só as chaves de tela (Spec Planos 11.2): os botões de escrita somem. */
export function presentMembership(membership: ResolvedMembership) {
  const visible = membership.actor.access === 'READ_ONLY'
    ? [...membership.actor.permissions].filter(key => SCREEN_PERMISSIONS.has(key))
    : membership.actor.permissions;
  return { roleLabel: membership.roleLabel, accountOwner: membership.actor.accountOwner, permissions: sortByCatalog(visible), role: membership.roleLabel };
}

/** Nega escrita e download em empresa só leitura. Único ponto que lança COMPANY_READ_ONLY para vínculos resolvidos. */
export function assertMembershipMode(membership: ResolvedMembership, mode: AccessMode, entry: string): void {
  if (mode === 'read' || membership.actor.access === 'OPERATIONAL') return;
  logger.warn({ event: 'company_read_only_denied', userId: membership.actor.userId, companyId: membership.actor.companyId, mode, entry });
  throw new CompanyReadOnlyException(membership.companyName);
}

/** Sem vínculo resolvido: travado recebe BILLING_REQUIRED; os demais, a negação de sempre. */
export async function missingMembershipError(db: AccountDb, userId: string) {
  return (await hasOperationalCompany(db, userId)) ? new ForbiddenException('Sem acesso à empresa') : new BillingRequiredException();
}

/**
 * Revalida, dentro da transação de escrita (ou do serviço), o vínculo ativo, uma política e o modo de acesso.
 * Fecha a janela entre o guard e a escrita, inclusive o bloqueio que acontece nesse intervalo.
 */
export async function requireMembershipPolicy(db: AccountDb, userId: string, companyId: string, policy: PermissionPolicy, entry: string, mode: AccessMode): Promise<ResolvedMembership> {
  const [membership] = await resolveMemberships(db, userId, [companyId]);
  if (!membership) throw await missingMembershipError(db, userId);
  assertPolicy(membership.actor, policy, entry);
  assertMembershipMode(membership, mode, entry);
  return membership;
}

export function requireMembershipPermission(db: AccountDb, userId: string, companyId: string, key: PermissionKey, entry: string, mode: AccessMode): Promise<ResolvedMembership> {
  return requireMembershipPolicy(db, userId, companyId, { kind: 'all', keys: [key] }, entry, mode);
}
