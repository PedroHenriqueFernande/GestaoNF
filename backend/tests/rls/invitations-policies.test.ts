// backend/tests/rls/invitations-policies.test.ts
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, roleClientsOf } from '../helpers/crm-test-env.js';
import { seedInvitations, type InvitationsMatrix } from './invitations-seed.js';
import { expectPgError, pgError } from './pg-error.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Sql;
let m: InvitationsMatrix;
const run = (ctx: TenantContext, query: string, params: unknown[] = []) => runWithContext(ctx, () => app.unsafe(query, params as never[]));
const ids = async (ctx: TenantContext, query: string) => (await run(ctx, query)).map((r) => Object.values(r).join(':')).sort();
const TABLES = ['user_invitations', 'user_invitation_companies', 'user_management_commands', 'user_management_events'] as const;
const count = async (query: string, params: unknown[]) => (await env.client.unsafe(query, params as never[]))[0].n as number;

let ctx: Record<'ownerA' | 'uB' | 'uA1' | 'uOnly' | 'jobA' | 'publicA', TenantContext>;

beforeAll(async () => {
  env = await createTestDatabase('rls_invitations_policies');
  await env.migrate();
  m = await seedInvitations(env.db);
  app = contextualClient(roleClientsOf(env.db).appClient);
  ctx = {
    ownerA: { kind: 'user', userId: m.ownerA, companyIds: [], accountIds: [m.accountA] },
    uB: { kind: 'user', userId: m.u, companyIds: [], accountIds: [m.accountB] },
    uA1: { kind: 'user', userId: m.u, companyIds: [m.a1] },
    uOnly: { kind: 'user', userId: m.u, companyIds: [] },
    jobA: { kind: 'job', userId: null, companyIds: [], accountIds: [m.accountA] },
    publicA: { kind: 'public', userId: null, companyIds: [], accountIds: [m.accountA] },
  };
}, 90_000);
afterAll(async () => { await env?.drop(); });

describe('T-C1: leitura por contratação (R3)', () => {
  it('cada contexto com contratação vê só a dela', async () => {
    for (const t of TABLES) {
      const q = `select distinct account_id from ${t}`;
      for (const c of [ctx.ownerA, ctx.jobA, ctx.publicA]) expect(await ids(c, q)).toEqual([m.accountA]);
      expect(await ids(ctx.uB, q)).toEqual([m.accountB]);
    }
  });
  it('sem contratação no contexto: rls_account_context_missing (R1, E1)', async () => {
    for (const t of TABLES) for (const c of [ctx.uA1, ctx.uOnly]) {
      await expectPgError(run(c, `select 1 from ${t} limit 1`), '42501', 'rls_account_context_missing');
    }
  });
  it('sem contexto: rls_context_missing; o system vê tudo', async () => {
    for (const t of TABLES) await expectPgError(app.unsafe(`select 1 from ${t} limit 1`), '42501', 'rls_context_missing');
    const [row] = await roleClientsOf(env.db).systemClient.unsafe('select count(distinct account_id)::int as n from user_invitations');
    expect(row.n).toBe(2);
  });
});

describe('T-C1: escrita por contratação (R3)', () => {
  it('titular grava convite, empresa do convite, comando e evento na própria contratação', async () => {
    const [inv] = await run(ctx.ownerA, `insert into user_invitations (account_id, invited_name, email_normalized, created_by_user_id, token_hash, expires_at)
      values ($1, 'Novo', 'novo-a@example.test', $2, $3, now() + interval '1 day') returning id`, [m.accountA, m.ownerA, 'c'.repeat(64)]);
    await run(ctx.ownerA, 'insert into user_invitation_companies (invitation_id, account_id, company_id) values ($1, $2, $3)', [inv.id, m.accountA, m.a1]);
    await run(ctx.ownerA, `insert into user_management_commands (account_id, actor_user_id, request_key, request_hash, operation, result)
      values ($1, $2, 'k-a', $3, 'INVITE', '{}')`, [m.accountA, m.ownerA, 'b'.repeat(64)]);
    await run(ctx.ownerA, `insert into user_management_events (account_id, actor_user_id, event_type) values ($1, $2, 'TESTE')`, [m.accountA, m.ownerA]);
    expect(await run(ctx.ownerA, 'update user_invitations set version = version + 1 where id = $1 returning id', [inv.id])).toHaveLength(1);
    expect(await run(ctx.ownerA, 'select id from user_invitations where id = $1 for update', [inv.id])).toHaveLength(1);
    expect(await run(ctx.ownerA, 'delete from user_invitation_companies where invitation_id = $1 returning company_id', [inv.id])).toHaveLength(1);
  });
  it('contratação alheia: o WITH CHECK nega; UPDATE e DELETE não alcançam', async () => {
    await expectPgError(run(ctx.uB, `insert into user_invitations (account_id, invited_name, email_normalized, created_by_user_id, token_hash, expires_at)
      values ($1, 'Intruso', 'intruso@example.test', $2, $3, now() + interval '1 day')`, [m.accountA, m.u, 'd'.repeat(64)]), '42501');
    await expectPgError(run(ctx.uB, `insert into user_management_events (account_id, event_type) values ($1, 'INTRUSO')`, [m.accountA]), '42501');
    expect(await run(ctx.uB, 'update user_invitations set version = version + 1 where id = $1 returning id', [m.invA.id])).toHaveLength(0);
    expect(await run(ctx.uB, 'delete from user_invitation_companies where invitation_id = $1 returning 1', [m.invA.id])).toHaveLength(0);
    expect(await count('select version as n from user_invitations where id = $1', [m.invA.id])).toBe(1);
  });
});

describe('R3: ramo do titular no INSERT de eventos (M1)', () => {
  // Sem RETURNING: ele exigiria a policy de SELECT, que pede contratação no contexto. createInTx também grava sem RETURNING.
  it('contexto só de usuário: o titular grava evento da própria contratação, e não da alheia', async () => {
    const ownerOnly: TenantContext = { kind: 'user', userId: m.ownerA, companyIds: [] };
    const before = await count(`select count(*)::int as n from user_management_events where account_id = $1 and event_type = 'ACCOUNT_CREATED'`, [m.accountA]);
    await run(ownerOnly, `insert into user_management_events (account_id, actor_user_id, event_type) values ($1, $2, 'ACCOUNT_CREATED')`, [m.accountA, m.ownerA]);
    expect(await count(`select count(*)::int as n from user_management_events where account_id = $1 and event_type = 'ACCOUNT_CREATED'`, [m.accountA])).toBe(before + 1);
    await expectPgError(run(ownerOnly, `insert into user_management_events (account_id, actor_user_id, event_type) values ($1, $2, 'ACCOUNT_CREATED')`, [m.accountB, m.ownerA]), '42501');
    await expectPgError(run(ownerOnly, `insert into user_management_commands (account_id, actor_user_id, request_key, request_hash, operation, result)
      values ($1, $2, 'k-o', $3, 'X', '{}')`, [m.accountA, m.ownerA, 'e'.repeat(64)]), '42501');
  });
});

describe('T-C2: só inclusão (R4)', () => {
  it('UPDATE e DELETE sem policy afetam 0 linhas e não mudam nada', async () => {
    const before = await count('select count(*)::int as n from user_management_events where account_id = $1', [m.accountA]);
    for (const q of [
      'update user_management_commands set operation = operation returning 1', 'delete from user_management_commands returning 1',
      'update user_management_events set event_type = event_type returning 1', 'delete from user_management_events returning 1',
      'delete from user_invitations returning 1', 'update user_invitation_companies set created_at = created_at returning 1',
    ]) expect(await run(ctx.ownerA, q)).toHaveLength(0);
    expect(await count('select count(*)::int as n from user_management_events where account_id = $1', [m.accountA])).toBe(before);
    expect(await count('select count(*)::int as n from user_invitations where id = $1', [m.invA.id])).toBe(1);
  });
});

describe('T-C4: recursão e users', () => {
  it('SELECT e FOR UPDATE nas 4 tabelas, em todos os contextos, sem 42P17', async () => {
    for (const c of Object.values(ctx)) for (const t of TABLES) for (const suffix of ['', ' for update']) {
      try { await run(c, `select 1 from ${t} limit 1${suffix}`); } catch (error) { expect(pgError(error).code).not.toBe('42P17'); }
    }
  });
  it('nenhuma policy das 4 tabelas cita users; só o INSERT de eventos cita accounts', async () => {
    const rows = await env.client.unsafe(`select tablename, policyname, coalesce(qual, '') || ' ' || coalesce(with_check, '') as expr from pg_policies
      where schemaname = 'public' and tablename = any($1::text[])`, [[...TABLES]]);
    for (const row of rows) {
      expect(row.expr).not.toMatch(/\busers\b/);
      if (row.policyname !== 'user_management_events_app_insert') expect(row.expr).not.toMatch(/\b(accounts|companies|company_users)\b/);
    }
  });
});
