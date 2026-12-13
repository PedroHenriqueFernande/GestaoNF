import { randomUUID } from 'node:crypto';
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
      } finally { await appRole.end(); }
    } finally {
      await owner.end(); await inspector.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${OWNER}`);
      await admin.end();
    }
  }, 120_000);
});
