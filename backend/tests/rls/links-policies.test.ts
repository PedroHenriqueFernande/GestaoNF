// backend/tests/rls/links-policies.test.ts
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, roleClientsOf, seedCompany } from '../helpers/crm-test-env.js';
import { seedLinks, type LinksMatrix } from './links-seed.js';
import { expectPgError, pgError } from './pg-error.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Sql;
let m: LinksMatrix;
const run = (ctx: TenantContext, query: string, params: unknown[] = []) => runWithContext(ctx, () => app.unsafe(query, params as never[]));
const ids = async (ctx: TenantContext, query: string) => (await run(ctx, query)).map((r) => Object.values(r).join(':')).sort();
const TABLES = ['companies', 'company_users', 'accounts', 'account_members', 'account_subscriptions'] as const;

let ctx: Record<'uA1' | 'uB1' | 'ownerA' | 'uOnly' | 'jobA1' | 'publicA', TenantContext>;

beforeAll(async () => {
  env = await createTestDatabase('rls_links_policies');
  await env.migrate();
  m = await seedLinks(env.db);
  app = contextualClient(roleClientsOf(env.db).appClient);
  ctx = {
    uA1: { kind: 'user', userId: m.u, companyIds: [m.a1] },
    uB1: { kind: 'user', userId: m.u, companyIds: [m.b1] },
    ownerA: { kind: 'user', userId: m.ownerA, companyIds: [], accountIds: [m.accountA] },
    uOnly: { kind: 'user', userId: m.u, companyIds: [] },
    jobA1: { kind: 'job', userId: null, companyIds: [m.a1] },
    publicA: { kind: 'public', userId: null, companyIds: [], accountIds: [m.accountA] },
  };
}, 90_000);
afterAll(async () => { await env?.drop(); });

describe('T-L1: leitura por contexto (R8)', () => {
  it('companies', async () => {
    const q = 'select id from companies';
    expect(await ids(ctx.uA1, q)).toEqual([m.a1]);
    expect(await ids(ctx.uB1, q)).toEqual([m.b1]);
    expect(await ids(ctx.ownerA, q)).toEqual([m.a1, m.a2].sort());
    expect(await ids(ctx.uOnly, q)).toEqual([]);
    expect(await ids(ctx.jobA1, q)).toEqual([m.a1]);
    expect(await ids(ctx.publicA, q)).toEqual([m.a1, m.a2].sort());
  });
  it('company_users', async () => {
    const q = 'select company_id, user_id from company_users';
    expect(await ids(ctx.uA1, q)).toEqual([`${m.a1}:${m.ownerA}`, `${m.a1}:${m.u}`].sort());
    expect(await ids(ctx.ownerA, q)).toEqual([`${m.a1}:${m.ownerA}`, `${m.a1}:${m.u}`, `${m.a2}:${m.ownerA}`, `${m.a2}:${m.v}`].sort());
    expect(await ids(ctx.uOnly, q)).toEqual([]);
  });
  it('accounts e account_subscriptions', async () => {
    for (const q of ['select id from accounts', 'select account_id from account_subscriptions']) {
      expect(await ids(ctx.uA1, q)).toEqual([m.accountA, m.accountB].sort()); // A pela empresa do contexto; B porque U é titular
      expect(await ids(ctx.uOnly, q)).toEqual([m.accountB]);
      expect(await ids(ctx.ownerA, q)).toEqual([m.accountA]);
      expect(await ids(ctx.jobA1, q)).toEqual([m.accountA]);
    }
  });
  it('account_members: colaborador vê só a própria linha; titular no contexto de contratação vê todas', async () => {
    const q = 'select account_id, user_id from account_members';
    expect(await ids(ctx.uA1, q)).toEqual([`${m.accountA}:${m.u}`]);
    expect(await ids(ctx.ownerA, q)).toEqual([`${m.accountA}:${m.u}`, `${m.accountA}:${m.v}`].sort());
    expect(await ids(ctx.uOnly, q)).toEqual([]);
    expect(await ids(ctx.jobA1, q)).toEqual([]);
  });
});

describe('T-L1: escrita por contexto (R8)', () => {
  it('colaborador não grava em contratação, assinatura nem membros', async () => {
    expect(await run(ctx.uA1, 'update accounts set name = name where id = $1 returning id', [m.accountA])).toHaveLength(0);
    expect(await run(ctx.uA1, 'update account_subscriptions set version = version where account_id = $1 returning account_id', [m.accountA])).toHaveLength(0);
    expect(await run(ctx.uA1, 'update account_members set version = version where account_id = $1 returning user_id', [m.accountA])).toHaveLength(0);
    await expectPgError(run(ctx.uA1, `insert into account_members (account_id, user_id, role_label, permissions) values ($1, $2, 'COLLABORATOR', '{}')`, [m.accountA, m.ownerA]), '42501');
  });
  it('titular no contexto de contratação grava membros; DELETE nas 3 tabelas de contratação não afeta nada', async () => {
    expect(await run(ctx.ownerA, 'update account_members set version = version where account_id = $1 returning user_id', [m.accountA])).toHaveLength(2);
    for (const t of ['accounts', 'account_subscriptions', 'account_members']) {
      expect(await run(ctx.ownerA, `delete from ${t} returning 1`)).toHaveLength(0);
    }
  });
  it('empresa e vínculo fora do contexto violam o WITH CHECK', async () => {
    await expectPgError(run(ctx.uA1, `insert into companies (account_id, trade_name) values ($1, 'Intrusa')`, [m.accountB]), '42501');
    await expectPgError(run(ctx.uA1, `insert into company_users (company_id, user_id, role) values ($1, $2, 'COLLABORATOR')`, [m.a2, m.u]), '42501');
    expect(await run(ctx.ownerA, `insert into companies (account_id, trade_name) values ($1, 'Nova A3') returning id`, [m.accountA])).toHaveLength(1);
  });
  it('contratação e assinatura só são gravadas por job com a contratação (R19); o titular só trava', async () => {
    const ownerOnly: TenantContext = { kind: 'user', userId: m.ownerA, companyIds: [] };
    const jobA: TenantContext = { kind: 'job', userId: null, companyIds: [], accountIds: [m.accountA] };
    const lock = 'select a.id from accounts a join account_subscriptions s on s.account_id = a.id where a.id = $1 for update of a, s';
    for (const c of [ctx.ownerA, ownerOnly]) {
      await expectPgError(run(c, 'update accounts set name = name where id = $1', [m.accountA]), '42501');
      await expectPgError(run(c, 'update account_subscriptions set version = version where account_id = $1', [m.accountA]), '42501');
      expect(await run(c, lock, [m.accountA])).toHaveLength(1);
    }
    expect(await run(jobA, 'update accounts set name = name where id = $1 returning id', [m.accountA])).toHaveLength(1);
    expect(await run(jobA, 'update account_subscriptions set version = version where account_id = $1 returning account_id', [m.accountA])).toHaveLength(1);
    // Contexto de empresa não trava a contratação: o FOR UPDATE usa o USING da policy de UPDATE (nenhum caminho faz isso hoje).
    expect(await run(ctx.uA1, lock, [m.accountA])).toHaveLength(0);
  });
  it('a empresa não muda de contratação, em nenhum papel', async () => {
    const other = await seedCompany(env.db, 'Empresa C');
    await expectPgError(run(ctx.uA1, 'update companies set account_id = $1 where id = $2', [other.accountId, m.a1]), '23514', 'companies_account_immutable');
    await expectPgError(roleClientsOf(env.db).systemClient.unsafe('update companies set account_id = $1 where id = $2', [other.accountId, m.a1]), '23514', 'companies_account_immutable');
    expect(await run(ctx.uA1, 'update companies set trade_name = trade_name, account_id = account_id where id = $1 returning id', [m.a1])).toHaveLength(1);
  });
  it('titular trava a própria contratação no contexto só de usuário', async () => {
    const owner: TenantContext = { kind: 'user', userId: m.ownerA, companyIds: [] };
    expect(await run(owner, 'select id from accounts where id = $1 for update', [m.accountA])).toHaveLength(1);
  });
});

/**
 * Complemento da T-L1: células derivadas da tabela R8 da Spec 01 (não do resultado observado).
 * Leitura: `account_members` só pelo ramo de contratação ou pela própria linha com a empresa visível; `accounts` pelo titular,
 * pela contratação do contexto ou pela empresa visível. `FOR UPDATE` exige também o USING da policy de UPDATE
 * (só `accounts` e `account_subscriptions` por titular ou contratação; `account_members` só por contratação).
 */
describe('T-L1: matriz complementar por contexto (R8)', () => {
  const lock = ' for update';
  it('uB1 (U com B1): vê só a contratação B e os vínculos de B1; sem linha própria em account_members', async () => {
    expect(await ids(ctx.uB1, 'select company_id, user_id from company_users')).toEqual([`${m.b1}:${m.u}`]);
    expect(await ids(ctx.uB1, 'select id from accounts')).toEqual([m.accountB]);
    expect(await ids(ctx.uB1, 'select account_id from account_subscriptions')).toEqual([m.accountB]);
    expect(await ids(ctx.uB1, 'select user_id from account_members')).toEqual([]);
    expect(await ids(ctx.uB1, `select id from accounts${lock}`)).toEqual([m.accountB]); // titular de B
    expect(await ids(ctx.uB1, `select account_id from account_subscriptions${lock}`)).toEqual([m.accountB]);
  });
  it('jobA1: só pela empresa; sem usuário e sem contratação no contexto, não trava contratação nem lê membros', async () => {
    expect(await ids(ctx.jobA1, 'select company_id, user_id from company_users')).toEqual([`${m.a1}:${m.ownerA}`, `${m.a1}:${m.u}`].sort());
    expect(await ids(ctx.jobA1, `select id from accounts${lock}`)).toEqual([]);
    expect(await ids(ctx.jobA1, `select account_id from account_subscriptions${lock}`)).toEqual([]);
    expect(await ids(ctx.jobA1, `select user_id from account_members${lock}`)).toEqual([]);
  });
  it('publicA (só contratação A): enxerga e trava tudo de A, e nada de B', async () => {
    expect(await ids(ctx.publicA, 'select company_id, user_id from company_users')).toEqual(
      [`${m.a1}:${m.ownerA}`, `${m.a1}:${m.u}`, `${m.a2}:${m.ownerA}`, `${m.a2}:${m.v}`].sort());
    expect(await ids(ctx.publicA, 'select id from accounts')).toEqual([m.accountA]);
    expect(await ids(ctx.publicA, 'select account_id from account_subscriptions')).toEqual([m.accountA]);
    expect(await ids(ctx.publicA, 'select account_id, user_id from account_members')).toEqual([`${m.accountA}:${m.u}`, `${m.accountA}:${m.v}`].sort());
    expect(await ids(ctx.publicA, `select id from accounts${lock}`)).toEqual([m.accountA]);
    expect(await ids(ctx.publicA, `select user_id from account_members${lock}`)).toEqual([m.u, m.v].sort());
  });
  it('escrita fora do contexto de contratação: INSERT em accounts de outro titular e em account_subscriptions dão 42501', async () => {
    const hash = '0'.repeat(64);
    await expectPgError(run(ctx.uA1, `insert into accounts (owner_user_id, name, status, request_key, request_hash) values ($1, 'Alheia', 'ACTIVE', gen_random_uuid()::text, $2)`, [m.ownerA, hash]), '42501');
    await expectPgError(run(ctx.uA1, `insert into account_subscriptions (account_id, status, source) values ($1, 'ACTIVE', 'LEGACY_DEV')`, [m.accountA]), '42501');
  });
  it('titular cria a própria contratação (owner_user_id = usuário do contexto), como o POST /accounts', async () => {
    const [row] = await run(ctx.uOnly, `insert into accounts (owner_user_id, name, status, request_key, request_hash) values ($1, 'Própria', 'ACTIVE', gen_random_uuid()::text, $2) returning id`, [m.u, '0'.repeat(64)]);
    expect(row.id).toBeTruthy();
    await env.client.unsafe('delete from accounts where id = $1', [row.id]); // preparo administrador: mantém a matriz intacta
  });
  it('publicA (contratação A) grava vínculo em empresa de A e faz upsert em account_members de A', async () => {
    const [extra] = await env.client.unsafe(`insert into users (name, email, email_verified_at) values ('Extra', gen_random_uuid()::text || '@example.test', now()) returning id`);
    expect(await run(ctx.publicA, `insert into company_users (company_id, user_id, role) values ($1, $2, 'COLLABORATOR') returning user_id`, [m.a1, extra.id])).toHaveLength(1);
    expect(await run(ctx.publicA, `insert into account_members (account_id, user_id, role_label, permissions) values ($1, $2, 'COLLABORATOR', '{}')
      on conflict (account_id, user_id) do update set version = account_members.version + 1 returning user_id`, [m.accountA, m.v])).toHaveLength(1);
    expect(await run(ctx.publicA, `insert into account_members (account_id, user_id, role_label, permissions) values ($1, $2, 'COLLABORATOR', '{}') returning user_id`, [m.accountA, extra.id])).toHaveLength(1);
    // Preparo administrador: devolve a matriz ao estado semeado para os demais testes.
    await env.client.unsafe('delete from account_members where user_id = $1', [extra.id]);
    await env.client.unsafe('delete from company_users where user_id = $1', [extra.id]);
    await env.client.unsafe('update account_members set version = 1 where account_id = $1 and user_id = $2', [m.accountA, m.v]);
  });
  it('publicA não grava vínculo em empresa de outra contratação', async () => {
    await expectPgError(run(ctx.publicA, `insert into company_users (company_id, user_id, role) values ($1, $2, 'COLLABORATOR')`, [m.b1, m.v]), '42501');
  });
});

describe('T-L1: sem contexto e papel system', () => {
  it('sem contexto, as 5 tabelas dão erro', async () => {
    for (const t of TABLES) await expectPgError(app.unsafe(`select 1 from ${t} limit 1`), '42501', 'rls_context_missing');
  });
  it('o system vê tudo', async () => {
    const [row] = await roleClientsOf(env.db).systemClient.unsafe('select count(*)::int as n from companies where id = any($1::uuid[])', [[m.a1, m.a2, m.b1]]);
    expect(row.n).toBe(3);
  });
});

describe('T-L2: sem recursão de policy', () => {
  it('SELECT e FOR UPDATE nas 5 tabelas, em todos os contextos, sem 42P17', async () => {
    for (const c of Object.values(ctx)) for (const t of TABLES) for (const suffix of ['', ' for update']) {
      try { await run(c, `select 1 from ${t} limit 1${suffix}`); } catch (error) { expect(pgError(error).code).not.toBe('42P17'); }
    }
  });
  it('companies não cita tabela; nenhuma das 5 cita users', async () => {
    const rows = await env.client.unsafe(`select tablename, coalesce(qual, '') || ' ' || coalesce(with_check, '') as expr from pg_policies
      where schemaname = 'public' and tablename = any($1::text[])`, [[...TABLES]]);
    for (const row of rows) {
      expect(row.expr).not.toMatch(/\busers\b/);
      if (row.tablename === 'companies') expect(row.expr).not.toMatch(/\b(accounts|company_users|account_members|account_subscriptions)\b/);
    }
  });
});

describe('T-L9: entre contratações, no banco', () => {
  it('U no contexto de A1 não chega a A2 nem a V', async () => {
    expect(await run(ctx.uA1, 'select 1 from companies where id = $1', [m.a2])).toHaveLength(0);
    expect(await run(ctx.uA1, 'select 1 from company_users where user_id = $1', [m.v])).toHaveLength(0);
    expect(await run(ctx.uA1, 'select 1 from account_members where user_id = $1', [m.v])).toHaveLength(0);
  });
});
