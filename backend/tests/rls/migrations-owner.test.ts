import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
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
    } finally {
      await owner.end(); await inspector.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${OWNER}`);
      await admin.end();
    }
  }, 120_000);
});
