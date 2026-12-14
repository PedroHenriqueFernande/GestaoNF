import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { contextSql } from '../../src/database/tenant-context.js';
import { catalogProblems } from './catalog-check.js';

describe('F8: banco gerenciado simulado', () => {
  it('aplica todas as migrations com um dono não superusuário e o catálogo fecha', async () => {
    const base = process.env.CRM_TEST_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL!;
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const name = `gestaonf_rls_owner_${suffix}`;
    // Papel único por execução, sempre NOSUPERUSER: nada de resíduo no cluster nem de atributo herdado de outra execução.
    const OWNER = `gestaonf_owner_test_${suffix}`;
    const admin = postgres(base, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${OWNER}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await admin.unsafe(`CREATE DATABASE "${name}" OWNER ${OWNER}`);
    const ownerUrl = new URL(base); ownerUrl.username = OWNER; ownerUrl.password = OWNER; ownerUrl.pathname = `/${name}`;
    const adminUrl = new URL(base); adminUrl.pathname = `/${name}`;
    const owner = postgres(ownerUrl.toString(), { max: 1, onnotice: () => {} });
    const inspector = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    try {
      const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL('../../database/drizzle', import.meta.url)) });
      for (const migration of migrations) for (const statement of migration.sql) await owner.unsafe(statement);
      const [owned] = await inspector.unsafe(`select count(*)::int as n from pg_tables where schemaname = 'public' and tableowner <> '${OWNER}'`);
      expect(owned.n).toBe(0);
      expect(await catalogProblems(inspector)).toEqual([]);
      // 0089 (Spec RLS 03, gate da Tarefa 9): o dono sem superusuário consegue desligar o JIT no próprio banco.
      const [jit] = await inspector.unsafe(`select setconfig from pg_db_role_setting where setdatabase = (select oid from pg_database where datname = current_database()) and setrole = 0`);
      expect(jit.setconfig).toContain('jit=off');
      // T-L4 (Spec 01, R6): com FORCE e dono sem superusuário, as funções DEFINER enxergam as linhas pela policy _owner_definer.
      const [u] = await inspector.unsafe(`insert into users (name, email, email_verified_at) values ('Dono F8', 'f8-${name}@example.test', now()) returning id`);
      const [acc] = await inspector.unsafe(`insert into accounts (owner_user_id, name, status, request_key, request_hash) values ($1, 'F8', 'ACTIVE', 'f8', $2) returning id`, [u.id, '0'.repeat(64)]);
      const [co] = await inspector.unsafe(`insert into companies (account_id, trade_name) values ($1, 'Empresa F8') returning id`, [acc.id]);
      await inspector.unsafe(`insert into company_users (company_id, user_id, role) values ($1, $2, 'OWNER')`, [co.id, u.id]);
      const tokenHash = 'f'.repeat(64);
      const [invite] = await inspector.unsafe(`insert into user_invitations (account_id, invited_name, email_normalized, created_by_user_id, token_hash, expires_at)
        values ($1, 'Convidado F8', 'convidado-f8@example.test', $2, $3, now() + interval '1 day') returning id`, [acc.id, u.id, tokenHash]);
      const [form] = await inspector.unsafe(`insert into crm_forms (company_id, name, slug, fields, command_namespace, idempotency_key, request_hash, created_by_user_id, updated_by_user_id)
        values ($1, 'Formulário F8', 'formulario-f8', '[]'::jsonb, 'f8', 'f8', $2, $3, $3) returning id`, [co.id, '0'.repeat(64), u.id]);
      const credentials = new URL(process.env.DATABASE_URL!);
      const appUrl = new URL(base); appUrl.username = credentials.username; appUrl.password = credentials.password; appUrl.pathname = `/${name}`;
      const appRole = postgres(appUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        const rows = await appRole.begin(async (tx) => {
          await tx.unsafe(contextSql({ kind: 'user', userId: u.id, companyIds: [] }));
          return [
            ...(await tx.unsafe('select company_id from public.app_user_memberships()')),
            ...(await tx.unsafe('select public.app_user_company_count($1) as n', [u.id])),
          ];
        });
        expect(rows).toEqual([{ company_id: co.id }, { n: 1 }]);
        // As outras duas DEFINER (R7), no contexto público: a Spec exige a prova das 4 com dono sem superusuário.
        const resolved = await appRole.begin(async (tx) => {
          await tx.unsafe(contextSql({ kind: 'public', userId: null, companyIds: [] }));
          return [
            ...(await tx.unsafe('select invitation_id, account_id from public.app_resolve_invitation($1)', [tokenHash])),
            ...(await tx.unsafe('select form_id, company_id from public.app_resolve_public_form($1)', ['formulario-f8'])),
          ];
        });
        expect(resolved).toEqual([{ invitation_id: invite.id, account_id: acc.id }, { form_id: form.id, company_id: co.id }]);
        // T-C3 (Spec 02, R2): com FORCE e dono sem superusuário, app_resolve_invitation enxerga o convite pela policy _owner_definer.
        // Convite próprio, com outro token e e-mail: o token_hash é único e o do bloco acima já usa o valor de 'f'.
        const c3Token = 'e'.repeat(64);
        const [c3Invite] = await inspector.unsafe(`insert into user_invitations (account_id, invited_name, email_normalized, created_by_user_id, token_hash, expires_at)
          values ($1, 'Convidado F8 C3', 'convidado-f8-c3@example.test', $2, $3, now() + interval '1 day') returning id`, [acc.id, u.id, c3Token]);
        const c3 = await appRole.begin(async (tx) => {
          await tx.unsafe(contextSql({ kind: 'public', userId: null, companyIds: [] }));
          return tx.unsafe('select invitation_id, account_id from public.app_resolve_invitation($1)', [c3Token]);
        });
        expect(c3).toEqual([{ invitation_id: c3Invite.id, account_id: acc.id }]);
      } finally { await appRole.end(); }
    } finally {
      await owner.end(); await inspector.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${OWNER}`);
      await admin.end();
    }
  }, 120_000);

  /**
   * Spec Planos 16 e 11.6 (E19, A1): reproduz a produção. O dono não superusuário aplica até a 0083 (companies e accounts já sob FORCE), o administrador
   * semeia contratações e empresas, e o dono aplica o resto. Sem a policy `accounts_owner_definer`, o backfill da 0084 inseria 0 planos sem erro.
   */
  it('backfill da 0084 com dono não superusuário e FORCE: um plano EXEMPT por empresa, com evento, e a conferência fecha', async () => {
    const base = process.env.CRM_TEST_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL!;
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const name = `gestaonf_rls_backfill_${suffix}`;
    const OWNER = `gestaonf_backfill_owner_${suffix}`;
    const admin = postgres(base, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${OWNER}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await admin.unsafe(`CREATE DATABASE "${name}" OWNER ${OWNER}`);
    const ownerUrl = new URL(base); ownerUrl.username = OWNER; ownerUrl.password = OWNER; ownerUrl.pathname = `/${name}`;
    const adminUrl = new URL(base); adminUrl.pathname = `/${name}`;
    const owner = postgres(ownerUrl.toString(), { max: 1, onnotice: () => {} });
    const inspector = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    try {
      const folder = fileURLToPath(new URL('../../database/drizzle', import.meta.url));
      const migrations = readMigrationFiles({ migrationsFolder: folder });
      const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')) as { entries: { tag: string }[] };
      const billing = journal.entries.findIndex((entry) => entry.tag === '0084_billing_plans');
      expect(billing).toBeGreaterThan(0);
      const apply = async (from: number, to: number) => {
        for (const migration of migrations.slice(from, to)) for (const statement of migration.sql) await owner.unsafe(statement);
      };
      await apply(0, billing);
      // Estado da produção antes da cobrança: 2 contratações, 3 empresas (uma INACTIVE), sem nenhuma tabela de planos.
      const owners = await inspector.unsafe(`insert into users (name, email, email_verified_at) values ('Titular A', 'bf-a-${name}@example.test', now()), ('Titular B', 'bf-b-${name}@example.test', now()) returning id`);
      const accounts = await inspector.unsafe(`insert into accounts (owner_user_id, name, status, request_key, request_hash) values
        ($1, 'Contratação A', 'ACTIVE', 'bf-a', $3), ($2, 'Contratação B', 'ACTIVE', 'bf-b', $3) returning id, owner_user_id`, [owners[0].id, owners[1].id, '0'.repeat(64)]);
      const [a, b] = accounts;
      await inspector.unsafe(`insert into companies (account_id, trade_name, status) values ($1, 'Empresa 1', 'ACTIVE'), ($1, 'Empresa 2', 'INACTIVE'), ($2, 'Empresa 3', 'ACTIVE')`, [a.id, b.id]);
      await apply(billing, migrations.length);

      const plans = await inspector.unsafe(`select cp.state, cp.created_by_user_id, a.owner_user_id, c.status as company_status from company_plans cp
        join companies c on c.id = cp.company_id join accounts a on a.id = cp.account_id order by c.trade_name`);
      expect(plans).toHaveLength(3);
      expect(plans.map((plan) => plan.state)).toEqual(['EXEMPT', 'EXEMPT', 'EXEMPT']);
      expect(plans.every((plan) => plan.created_by_user_id === plan.owner_user_id)).toBe(true);
      expect(plans.map((plan) => plan.company_status)).toEqual(['ACTIVE', 'INACTIVE', 'ACTIVE']);
      const [events] = await inspector.unsafe(`select count(*)::int as n from billing_plan_events where event_type = 'MIGRATED_EXEMPT'`);
      expect(events.n).toBe(3);
      const policy = await inspector.unsafe(`select 1 from pg_policies where schemaname = 'public' and tablename = 'accounts' and policyname = 'accounts_owner_definer'`);
      expect(policy).toHaveLength(1);
      expect(await catalogProblems(inspector)).toEqual([]);
    } finally {
      await owner.end(); await inspector.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${OWNER}`);
      await admin.end();
    }
  }, 120_000);
});
