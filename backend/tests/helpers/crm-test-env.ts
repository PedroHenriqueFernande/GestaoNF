import 'reflect-metadata';
import { Global, Module, type DynamicModule, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { DatabaseService } from '../../src/database/database.module.js';

config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

export type TestDb = ReturnType<typeof drizzle<typeof s>>;

export async function createTestDatabase(prefix: string) {
  const base = process.env.CRM_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) throw new Error('Defina DATABASE_URL para o teste isolado');
  const name = `gestaonf_${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  if (!/^gestaonf_[a-z_]+_[a-f0-9]{12}$/.test(name)) throw new Error('Nome de banco isolado inválido');

  const url = new URL(base);
  url.pathname = `/${name}`;
  const migrationsFolder = fileURLToPath(new URL('../../database/drizzle', import.meta.url));
  const migrations = readMigrationFiles({ migrationsFolder });
  const admin = postgres(base, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  // 10 por banco: a suíte roda arquivos em paralelo contra um Postgres com max_connections=100; o excedente espera na fila do driver.
  const client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  let applied = 0;
  return {
    db,
    client,
    /** Aplica as migrations pendentes. Com `count`, aplica só as próximas `count`. */
    async migrate(count = migrations.length - applied) {
      for (const migration of migrations.slice(applied, applied + count)) {
        for (const statement of migration.sql) await client.unsafe(statement);
        applied += 1;
      }
    },
    pending: () => migrations.length - applied,
    async drop() {
      try {
        await client.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}

export async function seedCompany(db: TestDb, tradeName = 'Empresa de teste') {
  // SQL explícito, como em companies: o Drizzle listaria colunas que não existem nas migrations antigas usadas por alguns testes.
  const [user] = await db.execute<{ id: string }>(sql`INSERT INTO users (name, email, email_verified_at) VALUES ('Titular', ${`${randomUUID()}@example.test`}, now()) RETURNING id`);
  const [account] = await db.insert(s.accounts).values({
    ownerUserId: user.id,
    name: 'Conta',
    status: 'ACTIVE',
    requestKey: randomUUID(),
    requestHash: '0'.repeat(64),
  }).returning();
  await db.insert(s.accountSubscriptions).values({ accountId: account.id, status: 'ACTIVE', source: 'LEGACY_DEV' });
  // SQL explícito: o Drizzle listaria todas as colunas atuais de companies, e há testes que param o banco numa migration antiga.
  const [company] = await db.execute<{ id: string }>(sql`INSERT INTO companies (account_id, trade_name) VALUES (${account.id}, ${tradeName}) RETURNING id`);
  await db.insert(s.companyUsers).values({ companyId: company.id, userId: user.id, role: 'OWNER' });
  return { ownerId: user.id, accountId: account.id, companyId: company.id };
}

export async function seedMember(
  db: TestDb,
  seed: { accountId: string; companyId: string },
  roleLabel: 'MANAGER' | 'COLLABORATOR',
  permissions: PermissionKey[],
) {
  const [user] = await db.execute<{ id: string }>(sql`INSERT INTO users (name, email, email_verified_at) VALUES ('Membro', ${`${randomUUID()}@example.test`}, now()) RETURNING id`);
  await db.insert(s.companyUsers).values({ companyId: seed.companyId, userId: user.id, role: roleLabel });
  await db.insert(s.accountMembers).values({ accountId: seed.accountId, userId: user.id, roleLabel, permissions });
  return user.id;
}

function databaseModule(db: TestDb): DynamicModule {
  @Global()
  @Module({})
  class TestDatabaseModule {}

  return {
    module: TestDatabaseModule,
    global: true,
    providers: [{ provide: DatabaseService, useFactory: () => ({ db }) }],
    exports: [DatabaseService],
  };
}

export async function createContext(db: TestDb, feature: Type) {
  @Module({ imports: [databaseModule(db), feature] })
  class TestApp {}

  return NestFactory.createApplicationContext(TestApp, { logger: false });
}

/** App HTTP real. `prepare` roda antes de `init`, como em `main.ts`. */
export async function createHttpApp(
  db: TestDb,
  feature: Type,
  prepare?: (app: NestFastifyApplication) => void | Promise<void>,
) {
  @Module({ imports: [databaseModule(db), feature] })
  class TestHttpApp {}

  const app = await NestFactory.create<NestFastifyApplication>(
    TestHttpApp,
    new FastifyAdapter({ trustProxy: true }),
    { logger: false },
  );
  await prepare?.(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
