// backend/tests/rls/links-paths.test.ts
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { resolveMemberships } from '../../src/permissions/permission-resolver.js';
import { AccountsService } from '../../src/accounts/accounts.service.js';
import { CompaniesService } from '../../src/companies/companies.service.js';
import { NfseRejectionsService } from '../../src/fiscal/nfse-rejections.service.js';
import { makeCnpj, seedExemptPlan } from '../helpers/billing-seed.js';
import { appDatabaseOf, createTestDatabase, seedCompany } from '../helpers/crm-test-env.js';
import { asUser } from './context-kit.js';
import { seedLinks, type LinksMatrix } from './links-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let database: DatabaseService;
let m: LinksMatrix;
const companiesOf = (rows: { actor: { companyId: string } }[]) => rows.map((r) => r.actor.companyId).sort();

beforeAll(async () => {
  env = await createTestDatabase('rls_links_paths');
  await env.migrate();
  m = await seedLinks(env.db);
  database = appDatabaseOf(env.db);
}, 90_000);
afterAll(async () => { await env?.drop(); });

describe('T-L5: resolvedor (R9)', () => {
  it('sem contexto prévio (guard), resolve pelo DEFINER: só vínculos e empresas ativas', async () => {
    expect(companiesOf(await resolveMemberships(database.db, m.u, 'all'))).toEqual([m.a1, m.b1].sort());
    expect(companiesOf(await resolveMemberships(database.db, m.ownerA, 'all'))).toEqual([m.a1]); // A2 inativa
    expect(companiesOf(await resolveMemberships(database.db, m.u, [m.b1]))).toEqual([m.b1]);
    expect(await resolveMemberships(database.db, m.v, 'all')).toEqual([]);
  });
  it('titular continua com todas as permissões; colaborador com as dele', async () => {
    const [own] = await resolveMemberships(database.db, m.u, [m.b1]);
    const [member] = await resolveMemberships(database.db, m.u, [m.a1]);
    expect(own.actor.accountOwner).toBe(true);
    expect(member.actor.accountOwner).toBe(false);
    expect(member.actor.accountId).toBe(m.accountA);
  });
  it('dentro de transação usa o contexto dela: empresa fora do contexto vira negação', async () => {
    const inA1 = { kind: 'user' as const, userId: m.u, companyIds: [m.a1] };
    expect(await runWithContext(inA1, () => database.db.transaction((tx) => resolveMemberships(tx, m.u, [m.b1])))).toEqual([]);
    expect(companiesOf(await runWithContext(inA1, () => database.db.transaction((tx) => resolveMemberships(tx, m.u, [m.a1]))))).toEqual([m.a1]);
  });
  it("'all' com 12 vínculos (usuário antigo, R3 e R23) funciona", async () => {
    const host = await seedCompany(env.db, 'Hospedeira 12');
    const ids = [host.companyId];
    for (let i = 1; i < 12; i++) {
      const [c] = await env.db.insert(s.companies).values({ accountId: host.accountId, tradeName: `H12-${i}` }).returning({ id: s.companies.id });
      await seedExemptPlan(env.db, { accountId: host.accountId, companyId: c.id, ownerId: host.ownerId }); // sem plano a empresa não é legível (Spec Planos 11.1)
      await env.db.insert(s.companyUsers).values({ companyId: c.id, userId: host.ownerId, role: 'OWNER' });
      ids.push(c.id);
    }
    expect(companiesOf(await resolveMemberships(database.db, host.ownerId, 'all'))).toEqual(ids.sort());
  });
});

describe('R10 e R11: rotas só com AccessGuard', () => {
  it('GET /companies: as empresas ativas do usuário, com o contexto do resolvedor', async () => {
    const service = new CompaniesService(database, new AccountsService(database));
    const list = await asUser(m.u, () => service.list(m.u));
    expect(list.map((c) => c.id).sort()).toEqual([m.a1, m.b1].sort());
    expect(list.find((c) => c.id === m.b1)?.accountOwner).toBe(true);
  });
  it('GET /accounts: só as contratações de que ele é titular (R11)', async () => {
    const list = await asUser(m.u, () => new AccountsService(database).list(m.u));
    expect(list.map((a) => a.id)).toEqual([m.accountB]);
  });
  it('avisos de rejeição: lê sob o contexto das empresas do usuário, sem erro', async () => {
    expect(await asUser(m.u, () => new NfseRejectionsService(database).pending(m.u))).toEqual({ rejections: [], watch: false });
  });
});

describe('R12: criação de empresa em dois passos', () => {
  const service = () => new CompaniesService(database, new AccountsService(database));
  it('titular cria na própria contratação, com vínculo OWNER', async () => {
    const created = await asUser(m.ownerA, () => service().create(m.ownerA, { tradeName: 'Nova de A', accountId: m.accountA, taxId: makeCnpj(801) }));
    const [link] = await env.db.select().from(s.companyUsers).where(eq(s.companyUsers.companyId, created.id));
    expect(created.accountId).toBe(m.accountA);
    expect(link).toMatchObject({ userId: m.ownerA, role: 'OWNER', status: 'ACTIVE' });
  });
  it('sem accountId, usa a contratação disponível do titular', async () => {
    const created = await asUser(m.u, () => service().create(m.u, { tradeName: 'Nova de U', taxId: makeCnpj(802) }));
    expect(created.accountId).toBe(m.accountB);
  });
  it('não cria em contratação alheia', async () => {
    const before = await env.db.select({ id: s.companies.id }).from(s.companies).where(eq(s.companies.accountId, m.accountA));
    await expect(asUser(m.u, () => service().create(m.u, { tradeName: 'Intrusa', accountId: m.accountA, taxId: makeCnpj(803) }))).rejects.toMatchObject({ status: 404 });
    expect(await env.db.select({ id: s.companies.id }).from(s.companies).where(eq(s.companies.accountId, m.accountA))).toHaveLength(before.length);
  });
});

describe('R9 e R12: disponibilidade e conta padrão', () => {
  const service = () => new CompaniesService(database, new AccountsService(database));
  const newUser = async () => {
    const [user] = await env.db.insert(s.users).values({ name: 'Novo', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning({ id: s.users.id });
    return user.id;
  };
  it('usuário sem contratação: a conta padrão nasce ACTIVE e a 2ª empresa a reaproveita (R12, desde 4395813)', async () => {
    const userId = await newUser();
    const first = await asUser(userId, () => service().create(userId, { tradeName: 'Primeira', taxId: makeCnpj(804) }));
    const accounts = await env.db.select({ id: s.accounts.id, key: s.accounts.requestKey, status: s.accounts.status }).from(s.accounts).where(eq(s.accounts.ownerUserId, userId));
    expect(accounts).toEqual([{ id: first.accountId, key: 'plans-default-account', status: 'ACTIVE' }]);
    const second = await asUser(userId, () => service().create(userId, { tradeName: 'Segunda', taxId: makeCnpj(805) }));
    expect(second.accountId).toBe(first.accountId);
    expect(await env.db.select({ id: s.accounts.id }).from(s.accounts).where(eq(s.accounts.ownerUserId, userId))).toHaveLength(1);
    expect(await asUser(userId, () => service().list(userId))).toHaveLength(2);
  });
  // Spec Planos 11.1: o acesso vem de company_plans (companyReadable); account_subscriptions só guarda a cota de usuários.
  it('plano EXPIRED: o resolvedor devolve [] (a empresa deixa de ser legível)', async () => {
    const seed = await seedCompany(env.db, 'Plano expirado');
    expect(companiesOf(await resolveMemberships(database.db, seed.ownerId, 'all'))).toEqual([seed.companyId]);
    await env.db.execute(sql`UPDATE company_plans SET state = 'EXPIRED', tax_id = ${makeCnpj(806)}, tax_id_exception = true WHERE company_id = ${seed.companyId}`);
    expect(await resolveMemberships(database.db, seed.ownerId, 'all')).toEqual([]);
  });
  it('assinatura suspensa não bloqueia: o acesso por empresa não depende de account_subscriptions', async () => {
    const seed = await seedCompany(env.db, 'Suspensa');
    await env.db.update(s.accountSubscriptions).set({ status: 'SUSPENDED' }).where(eq(s.accountSubscriptions.accountId, seed.accountId));
    expect(companiesOf(await resolveMemberships(database.db, seed.ownerId, 'all'))).toEqual([seed.companyId]);
  });
  it('vínculo inativo em empresa ativa: o resolvedor devolve []', async () => {
    const seed = await seedCompany(env.db, 'Vínculo inativo');
    await env.db.update(s.companyUsers).set({ status: 'INACTIVE' }).where(eq(s.companyUsers.userId, seed.ownerId));
    expect(await resolveMemberships(database.db, seed.ownerId, 'all')).toEqual([]);
    expect(await resolveMemberships(database.db, seed.ownerId, [seed.companyId])).toEqual([]);
  });
});
