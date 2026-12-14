import { ConflictException, ForbiddenException, GoneException, HttpException, Inject, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { accountMembers, accounts, accountSubscriptions, companies, companyUsers, emailMessages, userCredentials, userInvitations, userInvitationCompanies, userManagementCommands, userManagementEvents, users, whatsappLinkCompanies, whatsappRequests, whatsappOutboundMessages, whatsappLinkChallenges, whatsappConsentEvents } from '@gestaonf/database/schema';
import { and, asc, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { createOpaqueToken, hashOpaqueToken } from '../common/opaque-token.js';
import { ALL_PERMISSIONS, validate, type PermissionKey, type RoleLabel } from '@gestaonf/permissions';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext, type TenantContext } from '../database/tenant-context.js';
import { AccountOwnerRequiredException } from '../permissions/actor.js';
import { userLinks } from '../permissions/permission-resolver.js';
import { AccountsService } from '../accounts/accounts.service.js';
import { assertCompaniesOperational, type AccountTx } from '../accounts/account-policy.js';
import { AuthService } from '../auth/auth.service.js';
import { EmailsService } from '../emails/emails.service.js';
import { InvitationExpiryCandidates } from './invitation-expiry-candidates.js';
import { assertCompanyLimit, assertInvitationCompanyLimit } from '../permissions/company-limit.js';
import type { createInvitationSchema, InvitationAccessInput, MemberAccessInput, userListSchema } from './users.schemas.js';

type Invitation = typeof userInvitations.$inferSelect;
type AccessRow = typeof accountMembers.$inferSelect;
type OwnerDb = Parameters<AccountsService['owner']>[2];
type OwnerRow = Awaited<ReturnType<AccountsService['owner']>>;
const hash = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
function conflict(code: string, extra: Record<string, unknown> = {}) { return new ConflictException({ message: code, code, ...extra }); }
function publicInvitation(i: Invitation) { return { id: i.id, type: 'INVITATION', name: i.invitedName, email: i.emailNormalized, status: i.status === 'PENDING' && i.expiresAt <= new Date() ? 'EXPIRED' : i.status, expiresAt: i.expiresAt, version: i.version, createdAt: i.createdAt, roleLabel: i.roleLabel, permissions: i.permissions }; }

type Access = { roleLabel: RoleLabel; permissions: PermissionKey[] };

/** Regra única de validação do conjunto (Spec 8.2): o servidor valida e não completa dependências. */
function requireValidPermissions(input: readonly string[]): PermissionKey[] {
  const result = validate(input);
  if (result.ok) return result.permissions;
  throw new UnprocessableEntityException(result.code === 'UNKNOWN_PERMISSION'
    ? { statusCode: 422, code: result.code, message: 'Permissão desconhecida', unknown: result.unknown }
    : { statusCode: 422, code: result.code, message: 'Faltam permissões exigidas por outras marcadas', missing: result.missing });
}

/** Acesso gravado (linha de `account_members` ou convite). O rótulo vem de coluna com CHECK no catálogo (Spec 5.4), por isso o estreitamento. */
const accessOf = (row: { roleLabel: string; permissions: PermissionKey[] }): Access => ({ roleLabel: row.roleLabel as RoleLabel, permissions: row.permissions });

/** Diferença de acesso para a auditoria (D11). */
function accessChanges(before: Access | null, after: Access) {
  const had = new Set(before?.permissions ?? []), has = new Set(after.permissions);
  return { roleLabel: { before: before?.roleLabel ?? null, after: after.roleLabel },
    permissions: { added: after.permissions.filter(k => !had.has(k)), removed: (before?.permissions ?? []).filter(k => !has.has(k)) } };
}

/** Máscara única de e-mail de terceiros (Spec C1 D3): primeira letra, "***" e o domínio. Usada no aceite de convite e no Nero. */
export function maskEmail(email: string) {
  const [local, domain] = email.split('@');
  return `${local[0]}***@${domain}`;
}

/** Comando originado no Nero: o evento grava a empresa da conversa e `changes.source = 'NERO'` (Spec C1 D8). */
export type UserCommandOrigin = Readonly<{ source: 'NERO'; companyId: string }>;

export type InvitationCommandInput = Readonly<{ accountId: string; actorUserId: string; companyId: string; invitationId: string;
  expectedVersion: number | null; requestKey: string; origin: UserCommandOrigin }>;

/** Resultado gravado em user_management_commands; na repetição da chave volta do jsonb e é validado de novo. */
const invitationCommandResult = z.object({ invitationId: z.string(), versionBefore: z.number().int(), name: z.string(), maskedEmail: z.string(), companies: z.array(z.string()) });
export type InvitationCommandResult = z.infer<typeof invitationCommandResult> & { replayed: boolean };

export type MemberRemovalInput = Readonly<{ accountId: string; actorUserId: string; companyId: string; userId: string;
  scope: 'COMPANY' | 'ACCOUNT'; expectedVersion: string | null; requestKey: string; origin: UserCommandOrigin }>;

const memberRemovalResult = z.object({ userId: z.string(), versionBefore: z.string(), name: z.string(), maskedEmail: z.string(),
  removedCompanies: z.array(z.string()), remainingCompanies: z.array(z.string()), revokedInvitations: z.number().int(), neroAccessRevoked: z.number().int() });
export type MemberRemovalResult = z.infer<typeof memberRemovalResult> & { replayed: boolean };

export type RosterSituation = 'OWNER' | 'ACTIVE' | 'INACTIVE' | 'PENDING' | 'EXPIRED' | 'REVOKED';
export type RosterFilter = Readonly<{ situation: 'ACTIVE' | 'NO_ACCESS' | 'PENDING_INVITES' | 'CLOSED_INVITES' | 'ALL'; search: string | null; limit: number }>;
/** Projeção mínima (D3): sem e-mail completo e sem permissões. `deliveryStatus` é o `send_status` do último e-mail do convite. */
export type RosterItem = { id: string; kind: 'MEMBER' | 'INVITATION'; name: string; maskedEmail: string; situation: RosterSituation; roleLabel: RoleLabel;
  companies: string[]; expiresAt: Date | null; deliveryStatus: string | null };
export type CompanyRoster = { companyName: string; capacity: { limit: number; occupied: number; reserved: number; available: number };
  totals: { active: number; noAccess: number; pendingInvites: number; closedInvites: number }; items: RosterItem[]; matched: number };

const ROSTER_FILTER: Record<RosterFilter['situation'], readonly RosterSituation[]> = {
  ACTIVE: ['OWNER', 'ACTIVE'], NO_ACCESS: ['INACTIVE'], PENDING_INVITES: ['PENDING'], CLOSED_INVITES: ['EXPIRED', 'REVOKED'],
  ALL: ['OWNER', 'ACTIVE', 'INACTIVE', 'PENDING', 'EXPIRED', 'REVOKED'],
};

@Injectable()
export class UsersService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(AccountsService) private readonly accountService: AccountsService, @Inject(EmailsService) private readonly emails: EmailsService, @Inject(AuthService) private readonly auth: AuthService, @Inject(InvitationExpiryCandidates) private readonly expiryCandidates: InvitationExpiryCandidates) {}

  private readonly logger = new Logger(UsersService.name);

  /** Só o titular gerencia usuários (Spec 8.2). Membro da contratação recebe 403; quem não pertence a ela, 404 (não revela a contratação). */
  private async requireOwner(accountId: string, actor: string, db: OwnerDb = this.database.db, lock = false, requireActive = false) {
    try {
      return await this.accountService.owner(accountId, actor, db, lock, requireActive);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      // R14: o vínculo do ator nesta contratação, ativo ou não, pelo resolvedor DEFINER (os vínculos estão fora do contexto).
      const links = await userLinks(this.database.db, actor);
      if (!links.some((link) => link.account_id === accountId)) throw error;
      this.logger.warn({ event: 'permission_denied', userId: actor, accountId, permission: 'ACCOUNT_OWNER', entry: 'accounts/:accountId/users' });
      throw new AccountOwnerRequiredException();
    }
  }

  /**
   * Spec RLS 01, R13: titularidade conferida fora de transação, no contexto da requisição; `fn` roda no contexto da contratação
   * (origem R4a). A revalidação com trava continua dentro da transação (commandInTx, owner com lock).
   */
  private async asOwner<T>(accountId: string, actor: string, fn: (owner: OwnerRow) => Promise<T>): Promise<T> {
    const owner = await this.requireOwner(accountId, actor);
    return runWithContext({ kind: 'user', userId: actor, companyIds: [], accountIds: [accountId] }, () => fn(owner));
  }

  private async selected(tx: AccountTx, accountId: string, companyIds: string[]) {
    if (!companyIds.length) return [];
    const rows = await tx.select({ id: companies.id, tradeName: companies.tradeName, status: companies.status }).from(companies).where(and(eq(companies.accountId, accountId), inArray(companies.id, companyIds))).orderBy(asc(companies.id)).for('update');
    if (rows.length !== companyIds.length || rows.some(c => c.status !== 'ACTIVE')) throw new NotFoundException('Empresas selecionadas não disponíveis nesta contratação');
    return rows;
  }
  async capacity(accountId: string, actor: string) {
    return this.asOwner(accountId, actor, () => this.database.db.transaction(tx => this.capacityInTx(tx, accountId)));
  }
  private async capacityInTx(tx: AccountTx, accountId: string, excludeInvitation?: string) {
    const rows = await tx.execute(sql`
      select c.id as "companyId", c.trade_name as "tradeName", c.status, s.additional_users_per_company as "limit",
      (select count(*)::int from company_users cu where cu.company_id=c.id and cu.status='ACTIVE' and cu.user_id<>a.owner_user_id) as occupied,
      (select count(distinct i.email_normalized)::int from user_invitations i join user_invitation_companies ic on ic.invitation_id=i.id
       where ic.company_id=c.id and i.status='PENDING' and i.expires_at>now() and (${excludeInvitation ?? null}::uuid is null or i.id<>${excludeInvitation ?? null}::uuid)
       and not exists(select 1 from company_users cu join users u on u.id=cu.user_id where cu.company_id=c.id and cu.status='ACTIVE' and u.email=i.email_normalized)) as reserved
      from companies c join accounts a on a.id=c.account_id join account_subscriptions s on s.account_id=a.id
      where c.account_id=${accountId} order by c.trade_name,c.id`);
    return rows.map(r => { const occupied = Number(r.occupied), reserved = Number(r.reserved), limit = Number(r.limit); return { companyId: String(r.companyId), tradeName: String(r.tradeName), status: String(r.status), limit, occupied, reserved, available: Math.max(0, limit - occupied - reserved), overLimit: Math.max(0, occupied + reserved - limit), ownerIncludedSeparately: true }; });
  }
  private async checkSpace(tx: AccountTx, accountId: string, companyIds: string[], email: string, excludeInvitation?: string) {
    const rows = await this.capacityInTx(tx, accountId, excludeInvitation);
    const active = await tx.select({ companyId: companyUsers.companyId }).from(companyUsers).innerJoin(users, eq(users.id, companyUsers.userId)).where(and(inArray(companyUsers.companyId, companyIds), eq(users.email, email), eq(companyUsers.status, 'ACTIVE')));
    const already = new Set(active.map(r => r.companyId));
    const full = rows.filter(r => companyIds.includes(r.companyId) && !already.has(r.companyId) && r.available <= 0);
    if (full.length) throw conflict('COMPANY_USER_LIMIT_REACHED', { companies: full.map(c => ({ id: c.companyId, tradeName: c.tradeName })) });
  }
  private async activeMemberForEmail(tx: AccountTx, accountId: string, email: string) {
    const [member] = await tx.select({ userId: companyUsers.userId }).from(companyUsers)
      .innerJoin(companies, eq(companies.id, companyUsers.companyId))
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(and(eq(companies.accountId, accountId), eq(users.email, email), eq(companyUsers.status, 'ACTIVE'))).limit(1);
    return member;
  }
  private async event(tx: AccountTx, accountId: string, actor: string | null, type: string, details: { invitationId?: string; targetUserId?: string; companyId?: string; changes?: Record<string, unknown> } = {}, origin?: UserCommandOrigin) {
    await tx.insert(userManagementEvents).values({ accountId, actorUserId: actor, eventType: type, ...details,
      ...(origin ? { companyId: origin.companyId, changes: { ...details.changes, source: origin.source } } : {}) });
  }
  private async cancelEmails(tx: AccountTx, invitationId: string) {
    await tx.update(emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null, leaseToken: null, leaseUntil: null, updatedAt: new Date() }).where(and(eq(emailMessages.invitationId, invitationId), inArray(emailMessages.sendStatus, ['QUEUED', 'RETRYING', 'SENDING'])));
    await tx.update(emailMessages).set({ encryptedPayload: null, encryptionKeyId: null }).where(and(eq(emailMessages.invitationId, invitationId), inArray(emailMessages.sendStatus, ['FAILED', 'UNKNOWN', 'ACCEPTED', 'CANCELED'])));
  }
  private async expireInTx(tx: AccountTx, accountId: string) {
    const expired = await tx.update(userInvitations).set({ status: 'EXPIRED', updatedAt: new Date() }).where(and(eq(userInvitations.accountId, accountId), eq(userInvitations.status, 'PENDING'), lte(userInvitations.expiresAt, new Date()))).returning();
    for (const i of expired) { await this.cancelEmails(tx, i.id); await this.event(tx, accountId, null, 'INVITATION_EXPIRED', { invitationId: i.id }); }
  }
  /** Núcleo dos comandos de gestão na transação recebida: trava da contratação, idempotência, expiração de convites e ação. */
  private async commandInTx(tx: AccountTx, accountId: string, actor: string, key: string, operation: string, input: unknown, action: (tx: AccountTx, account: Awaited<ReturnType<AccountsService['owner']>>) => Promise<Record<string, unknown>>, requireActive = true): Promise<{ replayed: boolean; result: Record<string, unknown> }> {
    const account = await this.requireOwner(accountId, actor, tx, true, false);
    const requestHash = hash({ operation, input });
    const [previous] = await tx.select().from(userManagementCommands).where(and(eq(userManagementCommands.accountId, accountId), eq(userManagementCommands.actorUserId, actor), eq(userManagementCommands.requestKey, key)));
    if (previous) { if (previous.requestHash !== requestHash) throw conflict('IDEMPOTENCY_CONFLICT'); return { replayed: true, result: previous.result }; }
    if (requireActive) await this.requireOwner(accountId, actor, tx, false, true);
    await this.expireInTx(tx, accountId);
    const result = await action(tx, account);
    await tx.insert(userManagementCommands).values({ accountId, actorUserId: actor, requestKey: key, requestHash, operation, result });
    return { replayed: false, result };
  }
  private command(accountId: string, actor: string, key: string, operation: string, input: unknown, action: (tx: AccountTx, account: Awaited<ReturnType<AccountsService['owner']>>) => Promise<Record<string, unknown>>, requireActive = true) {
    return this.asOwner(accountId, actor, () => this.database.db.transaction(async tx => (await this.commandInTx(tx, accountId, actor, key, operation, input, action, requireActive)).result));
  }
  async inviteDetails(tx: AccountTx, invitation: Invitation) {
    const destinations = await tx.select({ id: companies.id, tradeName: companies.tradeName }).from(userInvitationCompanies).innerJoin(companies, eq(companies.id, userInvitationCompanies.companyId)).where(eq(userInvitationCompanies.invitationId, invitation.id)).orderBy(asc(companies.id));
    const [mail] = await tx.select({ id: emailMessages.id, sendStatus: emailMessages.sendStatus }).from(emailMessages).where(eq(emailMessages.invitationId, invitation.id)).orderBy(desc(emailMessages.createdAt)).limit(1);
    return { ...publicInvitation(invitation), companies: destinations, email: invitation.emailNormalized, delivery: mail ?? null };
  }
  create(accountId: string, actor: string, input: z.output<typeof createInvitationSchema>, key: string) {
    return this.command(accountId, actor, key, 'INVITE', input, async (tx, { account }) => {
      assertInvitationCompanyLimit(input.companyIds); // R11 e R12: depois da titularidade e da idempotência
      const access: Access = { roleLabel: input.roleLabel, permissions: requireValidPermissions(input.permissions) };
      const destinations = await this.selected(tx, accountId, input.companyIds);
      await assertCompaniesOperational(tx, input.companyIds);
      const [owner] = await tx.select({ email: users.email }).from(users).where(eq(users.id, account.ownerUserId));
      if (owner.email === input.email) throw conflict('OWNER_PROTECTED', {
        statusCode: 409, message: 'O titular da contratação já tem acesso a todas as empresas.',
      });
      const member = await this.activeMemberForEmail(tx, accountId, input.email);
      if (member) throw conflict('USER_ALREADY_LINKED', {
        statusCode: 409, userId: member.userId,
        message: 'Este usuário já tem acesso nesta contratação. Abra o usuário na lista, marque a nova empresa e ajuste as permissões lá.',
      });
      const [pending] = await tx.select().from(userInvitations).where(and(eq(userInvitations.accountId, accountId), eq(userInvitations.emailNormalized, input.email), eq(userInvitations.status, 'PENDING')));
      if (pending) throw conflict('INVITATION_ALREADY_PENDING');
      await this.checkSpace(tx, accountId, input.companyIds, input.email);
      const { token, hash: tokenHash } = createOpaqueToken();
      const [invite] = await tx.insert(userInvitations).values({ accountId, createdByUserId: actor, invitedName: input.name, emailNormalized: input.email, tokenHash, expiresAt: new Date(Date.now() + 86400_000), lastSentAt: new Date(), ...access }).returning();
      await tx.insert(userInvitationCompanies).values(destinations.map(c => ({ invitationId: invite.id, accountId, companyId: c.id })));
      await this.send(tx, invite, account.name, destinations, token);
      await this.event(tx, accountId, actor, 'INVITATION_CREATED', { invitationId: invite.id, changes: { companyIds: input.companyIds, ...accessChanges(null, access) } });
      return this.inviteDetails(tx, invite);
    });
  }
  private send(tx: AccountTx, invite: Invitation, accountName: string, destinations: { id: string; tradeName: string }[], token: string) {
    return this.emails.enqueueInvitationInTx(tx, { companyId: destinations[0].id, userId: invite.createdByUserId }, { id: invite.id, version: invite.version, email: invite.emailNormalized, name: invite.invitedName, accountName, companies: destinations.map(c => c.tradeName) }, token);
  }
  private async invitation(tx: AccountTx, accountId: string, id: string, version: number) {
    const [invite] = await tx.select().from(userInvitations).where(and(eq(userInvitations.id, id), eq(userInvitations.accountId, accountId))).for('update');
    if (!invite) throw new NotFoundException('Convite não encontrado');
    if (invite.version !== version) throw conflict('VERSION_CONFLICT');
    return invite;
  }
  /** Novo link, nova validade e novo e-mail, respeitando cooldown, limite diário e vagas. */
  private async reissueInTx(tx: AccountTx, accountId: string, accountName: string, invite: Invitation, selection: string[], replaceCompanies: boolean, changes?: Access & { invitedName: string }) {
    const today = new Date().toISOString().slice(0, 10), count = invite.resendDay === today ? invite.resendCount : 0;
    if ((invite.lastSentAt && Date.now() - invite.lastSentAt.getTime() < 60_000) || count >= 5) throw new HttpException({ statusCode: 429, code: 'INVITATION_RESEND_LIMIT', message: 'Aguarde antes de reenviar o convite' }, 429);
    const destinations = await this.selected(tx, accountId, selection);
    await this.checkSpace(tx, accountId, selection, invite.emailNormalized, invite.id);
    await this.cancelEmails(tx, invite.id);
    if (replaceCompanies) {
      // Preserve historical destination rows used by membership FKs; a pending invitation has not granted access.
      await tx.delete(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, invite.id));
      await tx.insert(userInvitationCompanies).values(destinations.map(c => ({ invitationId: invite.id, accountId, companyId: c.id })));
    }
    const { token, hash: tokenHash } = createOpaqueToken();
    const [updated] = await tx.update(userInvitations).set({ tokenHash, version: invite.version + 1, expiresAt: new Date(Date.now() + 86400_000), lastSentAt: new Date(),
      resendCount: count + 1, resendDay: today, ...changes, updatedAt: new Date() }).where(eq(userInvitations.id, invite.id)).returning();
    await this.send(tx, updated, accountName, destinations, token);
    return updated;
  }
  rotate(accountId: string, actor: string, id: string, version: number, key: string) {
    return this.command(accountId, actor, key, 'RESEND', { id, version }, async (tx, { account }) => {
      const invite = await this.invitation(tx, accountId, id, version);
      if (invite.status !== 'PENDING') throw new GoneException('Convite não está pendente');
      const current = await tx.select({ id: userInvitationCompanies.companyId }).from(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, id));
      const selection = current.map(c => c.id).sort();
      const updated = await this.reissueInTx(tx, accountId, account.name, invite, selection, false);
      await this.event(tx, accountId, actor, 'INVITATION_RESENT', { invitationId: id, changes: { version: updated.version, companyIds: selection } });
      return this.inviteDetails(tx, updated);
    });
  }
  updateInvitationAccess(accountId: string, actor: string, id: string, input: InvitationAccessInput, key: string) {
    return this.command(accountId, actor, key, 'INVITATION_ACCESS', { id, ...input }, async (tx, { account }) => {
      const invite = await this.invitation(tx, accountId, id, input.version);
      if (invite.status !== 'PENDING') throw new GoneException('Convite não está pendente');
      assertInvitationCompanyLimit(input.companyIds); // R11 e R13: 404 e 410 vêm antes
      const access: Access = { roleLabel: input.roleLabel, permissions: requireValidPermissions(input.permissions) };
      const current = (await tx.select({ id: userInvitationCompanies.companyId }).from(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, id))).map(c => c.id).sort();
      const companiesChanged = current.join() !== input.companyIds.join();
      if (companiesChanged) await assertCompaniesOperational(tx, input.companyIds.filter(id => !current.includes(id)));
      const invitedName = input.name ?? invite.invitedName;
      const changes = { ...access, invitedName };
      const updated = companiesChanged
        ? await this.reissueInTx(tx, accountId, account.name, invite, input.companyIds, true, changes)
        : (await tx.update(userInvitations).set({ ...changes, version: invite.version + 1, updatedAt: new Date() }).where(eq(userInvitations.id, id)).returning())[0];
      await this.event(tx, accountId, actor, 'INVITATION_ACCESS_CHANGED', { invitationId: id,
        changes: { version: updated.version, ...(invitedName !== invite.invitedName && { nameChanged: true }), companyIds: { before: current, after: input.companyIds }, ...accessChanges(accessOf(invite), access) } });
      return this.inviteDetails(tx, updated);
    });
  }
  revoke(accountId: string, actor: string, id: string, version: number, key: string) {
    return this.command(accountId, actor, key, 'REVOKE', { id, version }, async tx => {
      const invite = await this.invitation(tx, accountId, id, version);
      if (invite.status === 'ACCEPTED') throw conflict('INVITATION_ALREADY_ACCEPTED');
      if (invite.status === 'PENDING') {
        await tx.update(userInvitations).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(eq(userInvitations.id, id));
        await this.cancelEmails(tx, id); await this.event(tx, accountId, actor, 'INVITATION_REVOKED', { invitationId: id });
      }
      const [updated] = await tx.select().from(userInvitations).where(eq(userInvitations.id, id)); return this.inviteDetails(tx, updated);
    }, false);
  }
  private async lookup(token: string) {
    const [invite] = await this.database.db.select().from(userInvitations).where(eq(userInvitations.tokenHash, hashOpaqueToken(token))).limit(1);
    if (!invite) throw new GoneException('Convite inválido ou expirado');
    return invite;
  }
  /**
   * Spec RLS 01, R16: resolve o convite pelo hash no resolvedor DEFINER e devolve o contexto do aceite, com a contratação dele (origem R4c).
   * Público: `kind: 'public'`; aceite logado: o usuário da requisição.
   */
  private async invitationContext(token: string, userId: string | null): Promise<TenantContext> {
    const base: TenantContext = userId ? { kind: 'user', userId, companyIds: [] } : { kind: 'public', userId: null, companyIds: [] };
    const [row] = await runWithContext(base, () =>
      this.database.db.execute<{ account_id: string }>(sql`select account_id from public.app_resolve_invitation(${hashOpaqueToken(token)})`));
    if (!row) throw new GoneException('Convite inválido ou expirado');
    return { ...base, accountIds: [row.account_id] };
  }
  private async lockToken(tx: AccountTx, original: Invitation, token: string) {
    await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, original.accountId)).for('update');
    const [invite] = await tx.select().from(userInvitations).where(and(eq(userInvitations.id, original.id), eq(userInvitations.tokenHash, hashOpaqueToken(token)))).for('update');
    if (!invite) throw new GoneException('Convite inválido ou expirado');
    return invite;
  }
  private async requirePendingInvitation(tx: AccountTx, invite: Invitation) {
    if (invite.status !== 'PENDING' || invite.expiresAt <= new Date()) throw new GoneException('Convite inválido ou expirado');
    const account = await this.accountService.owner(invite.accountId, invite.createdByUserId, tx, true, true);
    const target = await tx.select({ companyId: userInvitationCompanies.companyId }).from(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, invite.id));
    if (!target.length) throw new GoneException('Convite inválido');
    const destinations = await this.selected(tx, invite.accountId, target.map(c => c.companyId).sort());
    await this.checkSpace(tx, invite.accountId, destinations.map(c => c.id), invite.emailNormalized, invite.id);
    return { destinations, account };
  }
  async preview(token: string) {
    return runWithContext(await this.invitationContext(token, null), async () => {
      const original = await this.lookup(token);
      return this.database.db.transaction(async tx => {
        const invite = await this.lockToken(tx, original, token);
        const { destinations, account } = await this.requirePendingInvitation(tx, invite);
        const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, invite.emailNormalized));
        return { invitationId: invite.id, name: invite.invitedName, accountName: account.account.name, email: maskEmail(invite.emailNormalized), companies: destinations.map(c => ({ id: c.id, tradeName: c.tradeName })), expiresAt: invite.expiresAt, nextStep: existing ? 'LOGIN' : 'DEFINE_PASSWORD' };
      });
    });
  }
  async acceptNew(token: string, password: string) {
    return runWithContext(await this.invitationContext(token, null), async () => {
      const original = await this.lookup(token);
      if (original.status !== 'PENDING' || original.expiresAt <= new Date()) throw new GoneException('Convite inválido ou expirado');
      const passwordHash = await this.auth.hashPassword(password);
      return this.database.db.transaction(async tx => {
        const invite = await this.lockToken(tx, original, token);
        const { destinations } = await this.requirePendingInvitation(tx, invite);
        const [created] = await tx.insert(users).values({ name: invite.invitedName, email: invite.emailNormalized, emailVerifiedAt: new Date() }).onConflictDoNothing().returning();
        if (!created) throw conflict('LOGIN_REQUIRED');
        await tx.insert(userCredentials).values({ userId: created.id, passwordHash });
        await this.grant(tx, invite, created.id, destinations.map(c => c.id));
        return { user: { id: created.id, name: created.name, email: created.email, avatarId: created.avatarId, profileVersion: created.profileVersion }, companies: destinations.map(c => ({ id: c.id, tradeName: c.tradeName })), ...(await this.auth.issueTokens(created.id, created.authVersion, tx)) };
      });
    });
  }
  async acceptExisting(token: string, userId: string) {
    return runWithContext(await this.invitationContext(token, userId), async () => {
      const original = await this.lookup(token);
      return this.database.db.transaction(async tx => {
        const invite = await this.lockToken(tx, original, token);
        if (invite.status === 'ACCEPTED' && invite.acceptedByUserId === userId) return { accepted: true, invitationId: invite.id };
        const { destinations } = await this.requirePendingInvitation(tx, invite);
        // O aceite atualiza o e-mail verificado. Trave para escrita desde a leitura, inclusive entre contratações.
        const [user] = await tx.select().from(users).where(and(eq(users.id, userId), eq(users.status, 'ACTIVE'))).for('no key update');
        if (!user || user.email !== invite.emailNormalized) throw new ForbiddenException({ message: 'Use a conta do e-mail convidado', code: 'INVITATION_EMAIL_MISMATCH' });
        const [credential] = await tx.select().from(userCredentials).where(eq(userCredentials.userId, userId));
        if (!credential) throw conflict('LOGIN_REQUIRED');
        await this.grant(tx, invite, userId, destinations.map(c => c.id));
        return { accepted: true, invitationId: invite.id, companies: destinations.map(c => ({ id: c.id, tradeName: c.tradeName })) };
      });
    });
  }
  private async grant(tx: AccountTx, invite: Invitation, userId: string, companyIds: string[]) {
    // A trava da contratação em lockToken serializa o aceite com os comandos de gestão.
    // Ordem de travas única: account_members, depois company_users por company_id.
    const previous = await this.accessRow(tx, invite.accountId, userId, true);
    const alreadyActive = await this.activeMemberForEmail(tx, invite.accountId, invite.emailNormalized);
    const previousAccess = previous && accessOf(previous);
    const access: Access = alreadyActive ? previousAccess ?? { roleLabel: 'COLLABORATOR', permissions: [] } : accessOf(invite);
    if (!alreadyActive) {
      await tx.insert(accountMembers).values({ accountId: invite.accountId, userId, ...access })
        .onConflictDoUpdate({ target: [accountMembers.accountId, accountMembers.userId], set: { ...access, version: sql`${accountMembers.version} + 1`, updatedAt: new Date() } });
    }
    // R21 e R22: limite de empresas do convidado, depois de accounts (lockToken) e account_members, antes de company_users.
    await assertCompanyLimit(tx, userId, 'accept', companyIds);
    const added: string[] = [];
    for (const companyId of companyIds) {
      const [existing] = await tx.select().from(companyUsers).where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, userId))).for('update');
      if (existing?.status === 'ACTIVE') continue;
      if (!existing) await tx.insert(companyUsers).values({ companyId, userId, role: 'COLLABORATOR', joinedViaInvitationId: invite.id });
      else await tx.update(companyUsers).set({ status: 'ACTIVE', role: 'COLLABORATOR', version: existing.version + 1, joinedViaInvitationId: invite.id, updatedAt: new Date() }).where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, userId)));
      added.push(companyId);
    }
    await tx.update(users).set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt},now())` }).where(eq(users.id, userId));
    await tx.update(userInvitations).set({ status: 'ACCEPTED', acceptedAt: new Date(), acceptedByUserId: userId, updatedAt: new Date() }).where(eq(userInvitations.id, invite.id));
    await this.cancelEmails(tx, invite.id);
    await this.event(tx, invite.accountId, userId, 'INVITATION_ACCEPTED', { invitationId: invite.id, targetUserId: userId,
      changes: { companyIds, companies: { added, removed: [] }, ...accessChanges(alreadyActive ? access : previousAccess, access) } });
  }
  private async accessRow(tx: AccountTx, accountId: string, userId: string, lock = false): Promise<AccessRow | null> {
    const query = tx.select().from(accountMembers).where(and(eq(accountMembers.accountId, accountId), eq(accountMembers.userId, userId))).limit(1);
    const [row] = await (lock ? query.for('update') : query);
    return row ?? null;
  }
  private async memberRows(tx: AccountTx, accountId: string, userId: string, lock = false) {
    const query = tx.select({ companyId: companyUsers.companyId, companyName: companies.tradeName, status: companyUsers.status, role: companyUsers.role, version: companyUsers.version }).from(companyUsers).innerJoin(companies, eq(companies.id, companyUsers.companyId)).where(and(eq(companies.accountId, accountId), eq(companyUsers.userId, userId))).orderBy(asc(companyUsers.companyId));
    return lock ? query.for('update', { of: companyUsers }) : query;
  }
  private memberVersion(rows: Awaited<ReturnType<UsersService['memberRows']>>, access: AccessRow | null) {
    return hash({ companies: rows.map(r => ({ companyId: r.companyId, status: r.status, role: r.role, version: r.version })),
      access: access && { roleLabel: access.roleLabel, permissions: access.permissions, version: access.version } });
  }
  /** Regras atuais de vínculos e cotas (revoga convites pendentes, reativa, desativa e revoga o Nero). Devolve a diferença e as contagens. */
  private async applyCompanies(tx: AccountTx, accountId: string, actor: string, userId: string, before: Awaited<ReturnType<UsersService['memberRows']>>, companyIds: string[], origin?: UserCommandOrigin) {
    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    const selected = await this.selected(tx, accountId, companyIds);
    await assertCompaniesOperational(tx, companyIds.filter(id => !before.some(r => r.status === 'ACTIVE' && r.companyId === id)));
    const pending = await tx.select().from(userInvitations).where(and(eq(userInvitations.accountId, accountId), eq(userInvitations.emailNormalized, user.email), eq(userInvitations.status, 'PENDING')));
    for (const i of pending) { await tx.update(userInvitations).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(userInvitations.id, i.id)); await this.cancelEmails(tx, i.id); await this.event(tx, accountId, actor, 'INVITATION_REVOKED', { invitationId: i.id }, origin); }
    const added = selected.filter(c => !before.some(r => r.companyId === c.id && r.status === 'ACTIVE'));
    if (added.length && user.status !== 'ACTIVE') throw new ForbiddenException('Usuário global indisponível');
    if (added.length) {
      await this.requireOwner(accountId, actor, tx, false, true);
      await this.checkSpace(tx, accountId, added.map(c => c.id), user.email);
      // R21: limite de empresas do membro (mensagem sem contagem, R24). Reativar conta como inclusão.
      await assertCompanyLimit(tx, userId, 'member', added.map(c => c.id));
    }
    for (const c of selected) {
      const existing = before.find(r => r.companyId === c.id);
      if (!existing) await tx.insert(companyUsers).values({ companyId: c.id, userId, role: 'COLLABORATOR' });
      else if (existing.status !== 'ACTIVE') await tx.update(companyUsers).set({ status: 'ACTIVE', role: 'COLLABORATOR', version: existing.version + 1, updatedAt: new Date() }).where(and(eq(companyUsers.companyId, c.id), eq(companyUsers.userId, userId)));
    }
    const removed = before.filter(r => r.status === 'ACTIVE' && !companyIds.includes(r.companyId));
    let neroAccessRevoked = 0;
    for (const r of removed) {
      await tx.update(companyUsers).set({ status: 'INACTIVE', version: r.version + 1, updatedAt: new Date() }).where(and(eq(companyUsers.companyId, r.companyId), eq(companyUsers.userId, userId)));
      neroAccessRevoked += await this.revokeNero(tx, r.companyId, userId, actor);
    }
    return { added: added.map(c => c.id), removed: removed.map(r => r.companyId), revokedInvitations: pending.length, neroAccessRevoked };
  }
  updateCompanies(accountId: string, actor: string, userId: string, companyIds: string[], version: string, key: string) {
    return this.command(accountId, actor, key, 'MEMBER_COMPANIES', { userId, companyIds, version }, async (tx, { account }) => {
      if (userId === account.ownerUserId) throw conflict('OWNER_PROTECTED');
      const access = await this.accessRow(tx, accountId, userId, true);
      const before = await this.memberRows(tx, accountId, userId, true);
      if (!before.length) throw new NotFoundException('Usuário não vinculado à contratação');
      if (this.memberVersion(before, access) !== version) throw conflict('VERSION_CONFLICT');
      const { added, removed } = await this.applyCompanies(tx, accountId, actor, userId, before, companyIds);
      await this.event(tx, accountId, actor, 'MEMBER_COMPANIES_CHANGED', { targetUserId: userId, changes: { added, removed } });
      const memberships = await this.memberRows(tx, accountId, userId);
      return { userId, companies: memberships, version: this.memberVersion(memberships, access) };
    }, false);
  }
  updateAccess(accountId: string, actor: string, userId: string, input: MemberAccessInput, key: string) {
    return this.command(accountId, actor, key, 'MEMBER_ACCESS', { userId, ...input }, async (tx, { account }) => {
      if (userId === account.ownerUserId) throw conflict('OWNER_PROTECTED');
      if (!(await this.memberRows(tx, accountId, userId)).length) throw new NotFoundException('Usuário não vinculado à contratação');
      const permissions = requireValidPermissions(input.permissions);
      // Ordem de travas única: account_members, depois company_users por company_id.
      const created = await tx.insert(accountMembers).values({ accountId, userId, roleLabel: 'COLLABORATOR', permissions: [] }).onConflictDoNothing().returning();
      const current = (await this.accessRow(tx, accountId, userId, true))!;
      const previous = created.length ? null : current;
      const before = await this.memberRows(tx, accountId, userId, true);
      if (this.memberVersion(before, previous) !== input.version) throw conflict('VERSION_CONFLICT');
      const { added, removed } = await this.applyCompanies(tx, accountId, actor, userId, before, input.companyIds);
      const access: Access = { roleLabel: input.roleLabel, permissions };
      const [saved] = await tx.update(accountMembers).set({ ...access, version: current.version + 1, updatedAt: new Date() })
        .where(and(eq(accountMembers.accountId, accountId), eq(accountMembers.userId, userId))).returning();
      await this.event(tx, accountId, actor, 'MEMBER_ACCESS_CHANGED', { targetUserId: userId, changes: { companies: { added, removed }, ...accessChanges(previous && accessOf(previous), access) } });
      return { userId, version: this.memberVersion(await this.memberRows(tx, accountId, userId), saved) };
    }, false);
  }
  private async revokeNero(tx: AccountTx, companyId: string, userId: string, actor: string): Promise<number> {
    const associations = await tx.update(whatsappLinkCompanies).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(and(eq(whatsappLinkCompanies.companyId, companyId), eq(whatsappLinkCompanies.userId, userId), eq(whatsappLinkCompanies.status, 'ACTIVE'))).returning();
    for (const a of associations) await tx.insert(whatsappConsentEvents).values({ linkId: a.linkId, companyLinkId: a.id, actorUserId: actor, event: 'REVOKED', source: 'ADMIN' });
    await tx.update(whatsappRequests).set({ status: 'CANCELED', updatedAt: new Date() }).where(and(eq(whatsappRequests.companyId, companyId), eq(whatsappRequests.userId, userId), inArray(whatsappRequests.status, ['AWAITING_REPLY', 'READY', 'PROCESSING'])));
    await tx.update(whatsappLinkChallenges).set({ status: 'CANCELED', updatedAt: new Date() }).where(and(eq(whatsappLinkChallenges.companyId, companyId), eq(whatsappLinkChallenges.userId, userId), inArray(whatsappLinkChallenges.status, ['PENDING', 'CANDIDATE'])));
    if (associations.length) await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: 'Acesso à empresa removido', updatedAt: new Date() }).where(and(inArray(whatsappOutboundMessages.companyLinkId, associations.map(a => a.id)), inArray(whatsappOutboundMessages.status, ['QUEUED', 'SENDING'])));
    return associations.length;
  }
  async list(accountId: string, actor: string, input: z.output<typeof userListSchema>) {
    return this.asOwner(accountId, actor, ({ account }) => this.database.db.transaction(async tx => {
      const ids = await tx.selectDistinct({ id: users.id, name: users.name, email: users.email }).from(companyUsers).innerJoin(companies, eq(companies.id, companyUsers.companyId)).innerJoin(users, eq(users.id, companyUsers.userId)).where(eq(companies.accountId, accountId));
      if (!ids.some(u => u.id === account.ownerUserId)) {
        const [owner] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, account.ownerUserId));
        ids.push(owner);
      }
      const members = [];
      for (const user of ids) {
        const bindings = await this.memberRows(tx, accountId, user.id), isOwner = user.id === account.ownerUserId;
        const access = isOwner ? null : await this.accessRow(tx, accountId, user.id);
        members.push({ ...user, type: 'MEMBER', status: isOwner ? 'OWNER' : bindings.some(r => r.status === 'ACTIVE') ? 'ACTIVE' : 'INACTIVE', companies: bindings,
          accountOwner: isOwner, roleLabel: isOwner ? 'OWNER' : access?.roleLabel ?? 'COLLABORATOR', permissions: isOwner ? [...ALL_PERMISSIONS] : access?.permissions ?? [],
          version: this.memberVersion(bindings, access) });
      }
      const invites = await tx.select().from(userInvitations).where(and(eq(userInvitations.accountId, accountId), ne(userInvitations.status, 'ACCEPTED'))).orderBy(desc(userInvitations.createdAt));
      const invitations = await Promise.all(invites.map(i => this.inviteDetails(tx, i)));
      const query = input.search.toLowerCase();
      const all = [...members, ...invitations].filter(r => !query || `${r.name} ${r.email}`.toLowerCase().includes(query)).sort((a, b) => a.name.localeCompare(b.name));
      return { items: all.slice(input.offset, input.offset + input.limit), total: all.length };
    }));
  }
  /** Convite da contratação com destino nesta empresa, travado. Fora do alcance: "não encontrado", sem revelar se existe (Spec C1 INV-3). */
  private async invitationInCompany(tx: AccountTx, accountId: string, companyId: string, id: string) {
    const [row] = await tx.select({ invite: userInvitations }).from(userInvitations)
      .innerJoin(userInvitationCompanies, and(eq(userInvitationCompanies.invitationId, userInvitations.id), eq(userInvitationCompanies.companyId, companyId)))
      .where(and(eq(userInvitations.id, id), eq(userInvitations.accountId, accountId))).for('update', { of: userInvitations });
    if (!row) throw new NotFoundException('Convite não encontrado nesta empresa');
    return row.invite;
  }
  /** Pré-condições do Nero (D7, RN4, RN5): versão do ensaio, se houver, e convite pendente. Mais estritas que o site, que aceita cancelar de novo como no-op. */
  private requirePendingForNero(invite: Invitation, expectedVersion: number | null) {
    if (expectedVersion !== null && invite.version !== expectedVersion) throw conflict('VERSION_CONFLICT');
    if (invite.status === 'ACCEPTED') throw conflict('INVITATION_ALREADY_ACCEPTED');
    if (invite.status !== 'PENDING') throw new GoneException('Convite não está pendente');
  }
  private async invitationResult(tx: AccountTx, invite: Invitation): Promise<z.infer<typeof invitationCommandResult>> {
    const destinations = await tx.select({ tradeName: companies.tradeName }).from(userInvitationCompanies).innerJoin(companies, eq(companies.id, userInvitationCompanies.companyId))
      .where(eq(userInvitationCompanies.invitationId, invite.id)).orderBy(asc(companies.tradeName));
    return { invitationId: invite.id, versionBefore: invite.version, name: invite.invitedName, maskedEmail: maskEmail(invite.emailNormalized), companies: destinations.map(c => c.tradeName) };
  }
  /** Cancelar convite pelo Nero, na transação do ActionService (ensaio revertido ou confirmação). Mesmo efeito do `revoke` do site. */
  async revokeInvitationInTx(tx: AccountTx, input: InvitationCommandInput): Promise<InvitationCommandResult> {
    const { replayed, result } = await this.commandInTx(tx, input.accountId, input.actorUserId, input.requestKey, 'REVOKE',
      { invitationId: input.invitationId, companyId: input.companyId, expectedVersion: input.expectedVersion, source: input.origin.source }, async tx => {
        const invite = await this.invitationInCompany(tx, input.accountId, input.companyId, input.invitationId);
        this.requirePendingForNero(invite, input.expectedVersion);
        await tx.update(userInvitations).set({ status: 'REVOKED', revokedAt: new Date(), updatedAt: new Date() }).where(eq(userInvitations.id, invite.id));
        await this.cancelEmails(tx, invite.id);
        await this.event(tx, input.accountId, input.actorUserId, 'INVITATION_REVOKED', { invitationId: invite.id }, input.origin);
        return this.invitationResult(tx, invite);
      }, false);
    return { replayed, ...invitationCommandResult.parse(result) };
  }
  /** Reenviar convite pelo Nero: mesmos destinos, mesmas regras do site (cooldown, limite diário, vagas). O e-mail entra no outbox desta transação. */
  async resendInvitationInTx(tx: AccountTx, input: InvitationCommandInput): Promise<InvitationCommandResult> {
    const { replayed, result } = await this.commandInTx(tx, input.accountId, input.actorUserId, input.requestKey, 'RESEND',
      { invitationId: input.invitationId, companyId: input.companyId, expectedVersion: input.expectedVersion, source: input.origin.source }, async (tx, { account }) => {
        const invite = await this.invitationInCompany(tx, input.accountId, input.companyId, input.invitationId);
        this.requirePendingForNero(invite, input.expectedVersion);
        const selection = (await tx.select({ id: userInvitationCompanies.companyId }).from(userInvitationCompanies).where(eq(userInvitationCompanies.invitationId, invite.id))).map(c => c.id).sort();
        const updated = await this.reissueInTx(tx, input.accountId, account.name, invite, selection, false);
        await this.event(tx, input.accountId, input.actorUserId, 'INVITATION_RESENT', { invitationId: invite.id, changes: { version: updated.version, companyIds: selection } }, input.origin);
        return this.invitationResult(tx, invite);
      });
    return { replayed, ...invitationCommandResult.parse(result) };
  }
  /** Empresas que continuam com o usuário precisam estar disponíveis: mesmo critério e mesma trava de `selected`. */
  private async requireAvailable(tx: AccountTx, accountId: string, companyIds: string[]) {
    try {
      await this.selected(tx, accountId, [...companyIds].sort());
    } catch (error) {
      if (error instanceof NotFoundException) throw conflict('COMPANY_UNAVAILABLE');
      throw error;
    }
  }
  /**
   * Desativar pelo Nero (RN6): só quem tem vínculo ativo nesta empresa; o titular nunca. COMPANY tira só esta empresa;
   * ACCOUNT tira todas, como o "desativar" do site. Mesmo núcleo do site (`applyCompanies`), com a versão lida sob a trava (D6).
   */
  async removeMemberInTx(tx: AccountTx, input: MemberRemovalInput): Promise<MemberRemovalResult> {
    const { replayed, result } = await this.commandInTx(tx, input.accountId, input.actorUserId, input.requestKey, 'MEMBER_COMPANIES',
      { userId: input.userId, companyId: input.companyId, scope: input.scope, expectedVersion: input.expectedVersion, source: input.origin.source }, async (tx, { account }) => {
        if (input.userId === account.ownerUserId) throw conflict('OWNER_PROTECTED');
        // Ordem de travas única: account_members, depois company_users, depois companies.
        const access = await this.accessRow(tx, input.accountId, input.userId, true);
        const before = await this.memberRows(tx, input.accountId, input.userId, true);
        if (!before.some(r => r.companyId === input.companyId && r.status === 'ACTIVE')) throw new NotFoundException('Usuário sem acesso a esta empresa');
        const versionBefore = this.memberVersion(before, access);
        if (input.expectedVersion !== null && input.expectedVersion !== versionBefore) throw conflict('VERSION_CONFLICT');
        const keep = input.scope === 'COMPANY' ? before.filter(r => r.status === 'ACTIVE' && r.companyId !== input.companyId).map(r => r.companyId) : [];
        await this.requireAvailable(tx, input.accountId, keep);
        const [user] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, input.userId));
        const changes = await this.applyCompanies(tx, input.accountId, input.actorUserId, input.userId, before, keep, input.origin);
        await this.event(tx, input.accountId, input.actorUserId, 'MEMBER_COMPANIES_CHANGED',
          { targetUserId: input.userId, changes: { added: changes.added, removed: changes.removed, scope: input.scope } }, input.origin);
        const names = (ids: string[]) => ids.map(id => before.find(r => r.companyId === id)!.companyName).sort((a, b) => a.localeCompare(b, 'pt-BR'));
        return { userId: input.userId, versionBefore, name: user.name, maskedEmail: maskEmail(user.email), removedCompanies: names(changes.removed),
          remainingCompanies: names(keep), revokedInvitations: changes.revokedInvitations, neroAccessRevoked: changes.neroAccessRevoked };
      }, false);
    return { replayed, ...memberRemovalResult.parse(result) };
  }
  /**
   * Leitura do Nero (Spec C1 D2-D4, RN2, RN3): membros com vínculo nesta empresa, o titular e os convites não aceitos com destino nela.
   * Só o titular. Filtra no servidor; não reaproveita `list`, que carrega a conta inteira com e-mails completos e permissões.
   */
  async companyRoster(accountId: string, actor: string, companyId: string, filter: RosterFilter): Promise<CompanyRoster> {
    return this.asOwner(accountId, actor, ({ account }) => this.database.db.transaction(async tx => {
      const [company] = await tx.select({ tradeName: companies.tradeName }).from(companies).where(and(eq(companies.id, companyId), eq(companies.accountId, accountId)));
      if (!company) throw new NotFoundException('Empresa não encontrada nesta contratação');
      const capacity = (await this.capacityInTx(tx, accountId)).find(r => r.companyId === companyId)!;
      const people = await tx.select({ id: users.id, name: users.name, email: users.email, status: companyUsers.status }).from(companyUsers)
        .innerJoin(users, eq(users.id, companyUsers.userId)).where(eq(companyUsers.companyId, companyId));
      if (!people.some(p => p.id === account.ownerUserId)) {
        const [owner] = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, account.ownerUserId));
        people.push({ ...owner, status: 'ACTIVE' });
      }
      const ids = people.map(p => p.id);
      const active = await tx.select({ userId: companyUsers.userId, tradeName: companies.tradeName }).from(companyUsers).innerJoin(companies, eq(companies.id, companyUsers.companyId))
        .where(and(eq(companies.accountId, accountId), inArray(companyUsers.userId, ids), eq(companyUsers.status, 'ACTIVE'))).orderBy(asc(companies.tradeName));
      const labels = await tx.select({ userId: accountMembers.userId, roleLabel: accountMembers.roleLabel }).from(accountMembers)
        .where(and(eq(accountMembers.accountId, accountId), inArray(accountMembers.userId, ids)));
      const rows: { item: RosterItem; searchable: string }[] = people.map(p => {
        const owner = p.id === account.ownerUserId;
        const roleLabel = owner ? 'OWNER' : (labels.find(l => l.userId === p.id)?.roleLabel ?? 'COLLABORATOR') as RoleLabel;
        return { searchable: `${p.name} ${p.email}`.toLowerCase(), item: { id: p.id, kind: 'MEMBER', name: p.name, maskedEmail: maskEmail(p.email),
          situation: owner ? 'OWNER' : p.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE', roleLabel, companies: active.filter(a => a.userId === p.id).map(a => a.tradeName), expiresAt: null, deliveryStatus: null } };
      });
      const invites = await tx.select({ invite: userInvitations }).from(userInvitations)
        .innerJoin(userInvitationCompanies, and(eq(userInvitationCompanies.invitationId, userInvitations.id), eq(userInvitationCompanies.companyId, companyId)))
        .where(and(eq(userInvitations.accountId, accountId), ne(userInvitations.status, 'ACCEPTED')));
      for (const { invite } of invites) {
        const details = await this.inviteDetails(tx, invite);
        rows.push({ searchable: `${invite.invitedName} ${invite.emailNormalized}`.toLowerCase(), item: { id: invite.id, kind: 'INVITATION', name: invite.invitedName,
          maskedEmail: maskEmail(invite.emailNormalized), situation: details.status as RosterSituation, roleLabel: invite.roleLabel as RoleLabel,
          companies: details.companies.map(c => c.tradeName).sort((a, b) => a.localeCompare(b, 'pt-BR')), expiresAt: invite.expiresAt, deliveryStatus: details.delivery?.sendStatus ?? null } });
      }
      const count = (...situations: RosterSituation[]) => rows.filter(r => situations.includes(r.item.situation)).length;
      const query = filter.search?.trim().toLowerCase() ?? '';
      const matched = rows.filter(r => ROSTER_FILTER[filter.situation].includes(r.item.situation) && (!query || r.searchable.includes(query)))
        .map(r => r.item)
        .sort((a, b) => Number(b.situation === 'OWNER') - Number(a.situation === 'OWNER') || a.name.localeCompare(b.name, 'pt-BR'));
      return {
        companyName: company.tradeName,
        capacity: { limit: capacity.limit, occupied: capacity.occupied, reserved: capacity.reserved, available: capacity.available },
        totals: { active: count('OWNER', 'ACTIVE'), noAccess: count('INACTIVE'), pendingInvites: count('PENDING'), closedInvites: count('EXPIRED', 'REVOKED') },
        items: matched.slice(0, filter.limit), matched: matched.length,
      };
    }));
  }
  async expireDue() {
    // R7 (Spec RLS 02): varredura no system; cada contratação numa transação própria no contexto de job dela (origem R4e).
    for (const accountId of await this.expiryCandidates.dueAccounts()) await runWithContext({ kind: 'job', userId: null, companyIds: [], accountIds: [accountId] }, () =>
      this.database.db.transaction(async tx => { await tx.select().from(accounts).where(eq(accounts.id, accountId)).for('update'); await this.expireInTx(tx, accountId); }));
  }
}
