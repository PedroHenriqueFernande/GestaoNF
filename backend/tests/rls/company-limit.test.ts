// backend/tests/rls/company-limit.test.ts
// O caso (h) da T-L7 (R12 com 10 vínculos e sem contratação ativa) aguarda a confirmação do Pedro e não está aqui.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { AccountsService } from '../../src/accounts/accounts.service.js';
import { hashOpaqueToken } from '../../src/common/opaque-token.js';
import { CompaniesService } from '../../src/companies/companies.service.js';
import { MAX_CONTEXT_COMPANIES } from '../../src/database/tenant-context.js';
import { MAX_COMPANIES_PER_USER, USER_COMPANY_LIMIT_CODE, companyLimitMessage } from '../../src/permissions/company-limit.js';
import { UsersModule } from '../../src/users/users.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { appDatabaseOf, createContext, createTestDatabase, seedCompany, type TestDb } from '../helpers/crm-test-env.js';
import { makeCnpj, seedExemptPlan } from '../helpers/billing-seed.js';
import { seedInvitation, stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { asUser } from './context-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let ctx: Awaited<ReturnType<typeof createContext>>;
let users: UsersService;
let companies: CompaniesService;

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('rls_company_limit');
  await env.migrate();
  ctx = await createContext(env.db, UsersModule);
  users = ctx.get(UsersService);
  const database = appDatabaseOf(env.db);
  companies = new CompaniesService(database, new AccountsService(database));
}, 90_000);
afterAll(async () => { await ctx?.close(); await env?.drop(); vi.unstubAllEnvs(); });

/** `n` vínculos ativos de `userId` numa contratação hospedeira nova. */
async function linkCompanies(db: TestDb, userId: string, n: number) {
  const host = await seedCompany(db, 'Hospedeira');
  const ids = [host.companyId];
  for (let i = 1; i < n; i++) {
    const [company] = await db.insert(s.companies).values({ accountId: host.accountId, tradeName: `H${i}` }).returning({ id: s.companies.id });
    await seedExemptPlan(db, { accountId: host.accountId, companyId: company.id, ownerId: host.ownerId }); // sem plano a empresa não é legível (Spec Planos 11.1)
    ids.push(company.id);
  }
  for (const companyId of ids) await db.insert(s.companyUsers).values({ companyId, userId, role: 'COLLABORATOR' });
  await db.insert(s.accountMembers).values({ accountId: host.accountId, userId, roleLabel: 'COLLABORATOR', permissions: [] });
  return { ...host, companyIds: ids };
}
/** Usuário titular de uma contratação própria (1 vínculo), com senha (o aceite exige credencial). */
async function person() {
  const own = await seedCompany(env.db, 'Própria');
  await env.db.insert(s.userCredentials).values({ userId: own.ownerId, passwordHash: 'teste-sem-login' });
  const [{ email }] = await env.db.select({ email: s.users.email }).from(s.users).where(eq(s.users.id, own.ownerId));
  return { ...own, email };
}
async function inviteToken(owner: { accountId: string; ownerId: string }, email: string, companyIds: string[]) {
  const token = randomBytes(32).toString('base64url');
  const row = await seedInvitation(env.db, owner, { name: 'Convidado', email, companyIds });
  await env.db.update(s.userInvitations).set({ tokenHash: hashOpaqueToken(token) }).where(eq(s.userInvitations.id, row.id));
  return { token, invitationId: row.id };
}
const activeCount = async (userId: string) =>
  (await env.db.select().from(s.companyUsers).where(and(eq(s.companyUsers.userId, userId), eq(s.companyUsers.status, 'ACTIVE')))).length;
const limitError = (message: string) => ({ response: expect.objectContaining({ code: USER_COMPANY_LIMIT_CODE, limit: MAX_COMPANIES_PER_USER, message }) });

describe('R3 e R20', () => {
  it('o teto técnico do contexto comporta o limite de negócio', () => {
    expect(MAX_COMPANIES_PER_USER).toBe(10);
    expect(MAX_COMPANIES_PER_USER).toBeLessThanOrEqual(MAX_CONTEXT_COMPANIES);
  });
});

describe('T-L7: limite nas inclusões', () => {
  it('(a) criar a 11ª: 409, sem gravar; com 9, cria a 10ª', async () => {
    const x = await person();
    await linkCompanies(env.db, x.ownerId, 8); // 1 + 8 = 9
    await asUser(x.ownerId, () => companies.create(x.ownerId, { tradeName: 'Décima', accountId: x.accountId, taxId: makeCnpj(701) }));
    expect(await activeCount(x.ownerId)).toBe(10);
    await expect(asUser(x.ownerId, () => companies.create(x.ownerId, { tradeName: 'Décima primeira', accountId: x.accountId, taxId: makeCnpj(702) })))
      .rejects.toMatchObject(limitError(companyLimitMessage('create', 10, 1)));
    expect(await activeCount(x.ownerId)).toBe(10);
    expect(await env.db.select().from(s.companies).where(eq(s.companies.tradeName, 'Décima primeira'))).toEqual([]);
  });
  it('(b) aceite que passaria de 10: 409 com a contagem; o convite continua pendente', async () => {
    const x = await person();
    await linkCompanies(env.db, x.ownerId, 9);
    const d = await seedCompany(env.db, 'Empresa D');
    const { token, invitationId } = await inviteToken(d, x.email, [d.companyId]);
    await expect(asUser(x.ownerId, () => users.acceptExisting(token, x.ownerId))).rejects.toMatchObject(limitError(companyLimitMessage('accept', 10, 1)));
    expect((await env.db.select({ status: s.userInvitations.status }).from(s.userInvitations).where(eq(s.userInvitations.id, invitationId)))[0].status).toBe('PENDING');
  });
  it('(c) titular incluindo empresa num membro: 409 com a mensagem sem contagem', async () => {
    const y = await person();
    await linkCompanies(env.db, y.ownerId, 8);
    const d = await seedCompany(env.db, 'Empresa D');
    const [d2] = await env.db.insert(s.companies).values({ accountId: d.accountId, tradeName: 'Empresa D2' }).returning({ id: s.companies.id });
    await seedExemptPlan(env.db, { accountId: d.accountId, companyId: d2.id, ownerId: d.ownerId });
    await env.db.insert(s.companyUsers).values({ companyId: d2.id, userId: d.ownerId, role: 'OWNER' });
    await env.db.insert(s.companyUsers).values({ companyId: d.companyId, userId: y.ownerId, role: 'COLLABORATOR' });
    await env.db.insert(s.accountMembers).values({ accountId: d.accountId, userId: y.ownerId, roleLabel: 'COLLABORATOR', permissions: [] });
    expect(await activeCount(y.ownerId)).toBe(10);
    const list = await asUser(d.ownerId, () => users.list(d.accountId, d.ownerId, { search: y.email, limit: 25, offset: 0 }));
    const version = (list.items as { id: string; version: string }[]).find((i) => i.id === y.ownerId)!.version;
    const message = companyLimitMessage('member', 10, 1);
    expect(message).not.toMatch(/\b(9|11)\b/);
    await expect(asUser(d.ownerId, () => users.updateCompanies(d.accountId, d.ownerId, y.ownerId, [d.companyId, d2.id], version, randomUUID())))
      .rejects.toMatchObject(limitError(message));
  });
  it('(e) concorrência: dois aceites em contratações diferentes com 9 vínculos; um vence, o outro recebe 409', async () => {
    const x = await person();
    await linkCompanies(env.db, x.ownerId, 8);
    const d = await seedCompany(env.db, 'Empresa D'), e = await seedCompany(env.db, 'Empresa E');
    const [td, te] = [await inviteToken(d, x.email, [d.companyId]), await inviteToken(e, x.email, [e.companyId])];
    const results = await Promise.allSettled([td, te].map((t) => asUser(x.ownerId, () => users.acceptExisting(t.token, x.ownerId))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.response?.code)).toEqual([USER_COMPANY_LIMIT_CODE]);
    expect(await activeCount(x.ownerId)).toBe(10);
  });
  it('(e) concorrência: criação e aceite simultâneos com 9 vínculos', async () => {
    const x = await person();
    await linkCompanies(env.db, x.ownerId, 8);
    const d = await seedCompany(env.db, 'Empresa D');
    const { token } = await inviteToken(d, x.email, [d.companyId]);
    const results = await Promise.allSettled([
      asUser(x.ownerId, () => companies.create(x.ownerId, { tradeName: 'Corrida', accountId: x.accountId })),
      asUser(x.ownerId, () => users.acceptExisting(token, x.ownerId)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await activeCount(x.ownerId)).toBe(10);
  });
  it('(f) usuário com 12 mantém o acesso e não ganha a 13ª', async () => {
    const x = await person();
    await linkCompanies(env.db, x.ownerId, 11);
    expect(await activeCount(x.ownerId)).toBe(12);
    const d = await seedCompany(env.db, 'Empresa D');
    const { token } = await inviteToken(d, x.email, [d.companyId]);
    await expect(asUser(x.ownerId, () => users.acceptExisting(token, x.ownerId))).rejects.toMatchObject(limitError(companyLimitMessage('accept', 12, 1)));
    expect(await activeCount(x.ownerId)).toBe(12);
  });
  it('(g) reativar um vínculo inativo conta como inclusão', async () => {
    const y = await person();
    await linkCompanies(env.db, y.ownerId, 9); // 10 ativos
    const d = await seedCompany(env.db, 'Empresa D');
    await env.db.insert(s.companyUsers).values({ companyId: d.companyId, userId: y.ownerId, role: 'COLLABORATOR', status: 'INACTIVE' });
    await env.db.insert(s.accountMembers).values({ accountId: d.accountId, userId: y.ownerId, roleLabel: 'COLLABORATOR', permissions: [] });
    const list = await asUser(d.ownerId, () => users.list(d.accountId, d.ownerId, { search: y.email, limit: 25, offset: 0 }));
    const version = (list.items as { id: string; version: string }[]).find((i) => i.id === y.ownerId)!.version;
    await expect(asUser(d.ownerId, () => users.updateCompanies(d.accountId, d.ownerId, y.ownerId, [d.companyId], version, randomUUID())))
      .rejects.toMatchObject(limitError(companyLimitMessage('member', 10, 1)));
  });
});
