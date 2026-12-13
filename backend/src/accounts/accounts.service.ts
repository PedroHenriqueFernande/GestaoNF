import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { accounts, accountSubscriptions, userManagementEvents, users } from '@gestaonf/database/schema';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import type { AccountTx, AccountDb } from './account-policy.js';
import { userManagementCommands } from '@gestaonf/database/schema';
import { z } from 'zod';
import { PlanRequiredException } from '../billing/billing-errors.js';

export function localAccountActivationAllowed() { return process.env.NODE_ENV !== 'production' && process.env.ACCOUNTS_ALLOW_LOCAL_ACTIVATION === 'true'; }
@Injectable()
export class AccountsService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}
  async owner(accountId: string, userId: string, db: AccountDb = this.database.db, lock = false, requireActive = false) {
    const query = db.select({ account: accounts, subscription: accountSubscriptions }).from(accounts).innerJoin(accountSubscriptions, eq(accountSubscriptions.accountId, accounts.id)).innerJoin(users, eq(users.id, accounts.ownerUserId)).where(and(eq(accounts.id, accountId), eq(accounts.ownerUserId, userId), eq(users.status, 'ACTIVE'))).limit(1);
    const [row] = await (lock ? query.for('update', { of: [accounts, accountSubscriptions] }) : query);
    if (!row) throw new NotFoundException('Contratação não encontrada');
    if (requireActive && (row.account.status !== 'ACTIVE' || row.subscription.status !== 'ACTIVE' || (!['LEGACY_DEV', 'PLANS'].includes(row.subscription.source) && (!row.subscription.currentPeriodEndsAt || row.subscription.currentPeriodEndsAt <= new Date())))) throw new ForbiddenException('Contratação não habilitada');
    return row;
  }
  list(userId: string) { return this.database.db.select({ id: accounts.id, name: accounts.name, status: accounts.status, planCode: accountSubscriptions.planCode, additionalUsersPerCompany: accountSubscriptions.additionalUsersPerCompany }).from(accounts).innerJoin(accountSubscriptions, eq(accountSubscriptions.accountId, accounts.id)).where(eq(accounts.ownerUserId, userId)); }
  create(userId: string, name: string, key: string) { return this.database.db.transaction(tx => this.createInTx(tx, userId, name, key)); }
  async createInTx(tx: AccountTx, userId: string, name: string, key: string, activate = localAccountActivationAllowed()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`account-create:${userId}`},0))`);
    const hash = createHash('sha256').update(name).digest('hex');
    const [existing] = await tx.select().from(accounts).where(and(eq(accounts.ownerUserId, userId), eq(accounts.requestKey, key)));
    if (existing) { if (existing.requestHash !== hash) throw new ConflictException('Chave usada em outra contratação'); return existing; }
    const [account] = await tx.insert(accounts).values({ ownerUserId: userId, name, requestKey: key, requestHash: hash, status: activate ? 'ACTIVE' : 'PENDING' }).returning();
    await tx.insert(accountSubscriptions).values({ accountId: account.id, status: activate ? 'ACTIVE' : 'PENDING', source: activate ? 'LEGACY_DEV' : 'PENDING' });
    await tx.insert(userManagementEvents).values({ accountId: account.id, actorUserId: userId, eventType: activate ? 'LOCAL_ACCOUNT_ACTIVATED' : 'ACCOUNT_CREATED' });
    return account;
  }
  /**
   * Contratação onde a vaga é procurada (Spec Planos 11.7 e Q5): a pedida, se do titular, ou a ACTIVE mais antiga dele.
   * Não cria contratação nem libera acesso: a vaga vem de company_plans.
   */
  async planSlotAccount(tx: AccountTx, userId: string, requestedId?: string) {
    if (requestedId) return (await this.owner(requestedId, userId, tx, true, true)).account.id;
    const [oldest] = await tx.select({ id: accounts.id }).from(accounts)
      .where(and(eq(accounts.ownerUserId, userId), eq(accounts.status, 'ACTIVE'))).orderBy(accounts.createdAt).limit(1);
    if (!oldest) throw new PlanRequiredException();
    return (await this.owner(oldest.id, userId, tx, true, true)).account.id;
  }
  /** RN-03 e Q5: a contratação ACTIVE mais antiga do titular; sem nenhuma, cria a padrão já ACTIVE/PLANS. */
  async defaultPlansAccount(tx: AccountTx, userId: string, name: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`account-create:${userId}`},0))`);
    const [oldest] = await tx.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.ownerUserId, userId), eq(accounts.status, 'ACTIVE'))).orderBy(accounts.createdAt).limit(1);
    if (oldest) return oldest.id;
    const [account] = await tx.insert(accounts).values({ ownerUserId: userId, name, requestKey: 'plans-default-account', requestHash: createHash('sha256').update(name).digest('hex'), status: 'ACTIVE' })
      .onConflictDoNothing().returning();
    const id = account?.id ?? (await tx.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.ownerUserId, userId), eq(accounts.requestKey, 'plans-default-account'))))[0].id;
    if (account) {
      await tx.insert(accountSubscriptions).values({ accountId: id, status: 'ACTIVE', source: 'PLANS' });
      await tx.insert(userManagementEvents).values({ accountId: id, actorUserId: userId, eventType: 'ACCOUNT_CREATED' });
    }
    return id;
  }
  // Server-internal boundary for a future verified billing integration. No public activation endpoint.
  async applySubscription(accountId: string, expectedVersion: number, eventKey: string, input: { status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'CANCELED'; source: 'BILLING' | 'MANUAL'; additionalUsersPerCompany: number; currentPeriodEndsAt: string | null }) {
    const validated = z.object({ status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'CANCELED']), source: z.enum(['BILLING', 'MANUAL']), additionalUsersPerCompany: z.number().int().min(0).max(10000), currentPeriodEndsAt: z.iso.datetime({ offset: true }).nullable() }).refine(v => v.status !== 'ACTIVE' || !!v.currentPeriodEndsAt, 'Plano ativo exige validade').parse(input);
    const requestHash = createHash('sha256').update(JSON.stringify({ expectedVersion, ...validated })).digest('hex');
    // R19: fronteira de cobrança (origem R4f).
    return runWithContext({ kind: 'job', userId: null, companyIds: [], accountIds: [accountId] }, () => this.database.db.transaction(async tx => {
      const [account] = await tx.select().from(accounts).where(eq(accounts.id, accountId)).for('update');
      if (!account) throw new NotFoundException('Contratação não encontrada');
      const key = z.string().min(1).max(170).parse(eventKey), requestKey = `subscription/${key}`;
      const [previous] = await tx.select().from(userManagementCommands).where(and(eq(userManagementCommands.accountId, accountId), eq(userManagementCommands.actorUserId, account.ownerUserId), eq(userManagementCommands.requestKey, requestKey)));
      if (previous) { if (previous.requestHash !== requestHash) throw new ConflictException('Evento de assinatura conflitante'); return previous.result; }
      const [subscription] = await tx.select().from(accountSubscriptions).where(eq(accountSubscriptions.accountId, accountId)).for('update');
      if (subscription.version !== expectedVersion) throw new ConflictException('Versão da assinatura mudou');
      const [updated] = await tx.update(accountSubscriptions).set({ ...validated, currentPeriodEndsAt: validated.currentPeriodEndsAt ? new Date(validated.currentPeriodEndsAt) : null, version: expectedVersion + 1, updatedAt: new Date() }).where(eq(accountSubscriptions.accountId, accountId)).returning();
      await tx.update(accounts).set({ status: validated.status, updatedAt: new Date() }).where(eq(accounts.id, accountId));
      await tx.insert(userManagementEvents).values({ accountId, eventType: 'SUBSCRIPTION_UPDATED', changes: { status: validated.status, additionalUsersPerCompany: validated.additionalUsersPerCompany, version: updated.version } });
      const result = { accountId, status: updated.status, version: updated.version };
      await tx.insert(userManagementCommands).values({ accountId, actorUserId: account.ownerUserId, requestKey, requestHash, operation: 'SUBSCRIPTION', result });
      return result;
    }));
  }
}
