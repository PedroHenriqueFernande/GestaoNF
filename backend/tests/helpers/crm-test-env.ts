import 'reflect-metadata';
import { Global, Module, type DynamicModule, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres, { type Sql } from 'postgres';
import { assertLocalTestTarget } from '@gestaonf/database/migration-target';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { contextualClient } from '../../src/database/contextual-client.js';
import { APP_SQL_CLIENT, DatabaseService } from '../../src/database/database.module.js';
import { SYSTEM_SQL_CLIENT, SystemDatabaseService } from '../../src/database/system-database.service.js';
import { seedExemptPlan } from './billing-seed.js';
import { TenantContextModule } from '../../src/database/tenant-context.interceptor.js';

config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

export type TestDb = ReturnType<typeof drizzle<typeof s>>;

type RoleClients = { appClient: Sql; systemClient: Sql; appListeners: Set<(entry: RecordedQuery) => void> };
const roleClients = new WeakMap<object, RoleClients>();

export type RecordedQuery = { query: string; parameters: unknown[] };
const WRAPPER_SQL = /^\s*(set local app\.|begin\b|commit\b|rollback\b)/i;

/**
 * Grava o SQL que o papel app manda ao banco até `stop()`, sem BEGIN/COMMIT nem o SET LOCAL do contexto.
 * Use no lugar de espiar `client.unsafe`: com contexto, as consultas vão por `begin`/`tx.unsafe` e não passam pelo cliente raiz.
 */
export function recordAppQueries(db: TestDb) {
  const queries: RecordedQuery[] = [];
  const listener = (entry: RecordedQuery) => { if (!WRAPPER_SQL.test(entry.query)) queries.push(entry); };
  const { appListeners } = roleClientsOf(db);
  appListeners.add(listener);
  return { queries, stop: () => { appListeners.delete(listener); } };
}

/** Clientes dos papéis de runtime do banco temporário (Spec 00, R22). */
export function roleClientsOf(db: TestDb): RoleClients {
  const clients = roleClients.get(db);
  if (!clients) throw new Error('Banco de teste desconhecido: crie-o com createTestDatabase');
  return clients;
}

function roleUrl(adminBase: string, variable: 'DATABASE_URL' | 'SYSTEM_DATABASE_URL', database: string) {
  const credentials = new URL(process.env[variable] ?? '');
  const url = new URL(adminBase);
  url.username = credentials.username;
  url.password = credentials.password;
  url.pathname = `/${database}`;
  return url.toString();
}

export async function createTestDatabase(prefix: string) {
  const base = process.env.CRM_TEST_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;
  if (!base) throw new Error('Defina MIGRATION_DATABASE_URL (dono) para o teste isolado');
  assertLocalTestTarget(base);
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
  const appListeners = new Set<(entry: RecordedQuery) => void>();
  // Papéis de runtime: conexão sob demanda e poucas por banco, para caber em max_connections com a suíte em paralelo.
  // `debug` vê toda consulta da conexão, inclusive as que o cliente com contexto manda dentro de `begin` (recordAppQueries).
  const appClient = postgres(roleUrl(base, 'DATABASE_URL', name), { max: 5, onnotice: () => {}, debug: (_connection, query, parameters) => {
    for (const listener of appListeners) listener({ query, parameters: [...parameters] });
  } });
  const systemClient = postgres(roleUrl(base, 'SYSTEM_DATABASE_URL', name), { max: 2, onnotice: () => {} });
  roleClients.set(db, { appClient, systemClient, appListeners });
  let applied = 0;
  return {
    db,
    client,
    url: url.toString(),
    appClient,
    systemClient,
    appUrl: roleUrl(base, 'DATABASE_URL', name),
    systemUrl: roleUrl(base, 'SYSTEM_DATABASE_URL', name),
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
        await Promise.all([appClient.end(), systemClient.end(), client.end()]);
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
  // Spec Planos 16: sem plano a empresa é inacessível (seedExemptPlan não faz nada em banco anterior à 0083).
  await seedExemptPlan(db, { accountId: account.id, companyId: company.id, ownerId: user.id });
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

/** `asAdmin` só para testes de migration parados numa versão anterior à 0081 (o papel app ainda não tem grants). */
export type HarnessOptions = { asAdmin?: boolean };

/** DatabaseService real como gestaonf_app, para testes que constroem serviços sem Nest. */
export function appDatabaseOf(db: TestDb): DatabaseService {
  return new DatabaseService(roleClientsOf(db).appClient);
}

/**
 * Administrador (superusuário do teste, sem RLS) com o cliente contextual, para serviços construídos como `{ db }` que
 * resolvem vínculos fora de transação (Spec RLS 01, R9): o SET LOCAL chega ao DEFINER `app_user_memberships`.
 * Continua administrador para preparo e asserção; os serviços fiscais rodam como app desde a Spec 05 (R13). Não serve para provar RLS.
 */
export function adminContextDatabaseOf(db: TestDb): DatabaseService {
  return { db: drizzle(contextualClient(db.$client), { schema: s }) } as unknown as DatabaseService;
}

function databaseModule(db: TestDb, options: HarnessOptions = {}): DynamicModule {
  @Global()
  @Module({})
  class TestDatabaseModule {}

  const exports = [DatabaseService, SystemDatabaseService];
  if (options.asAdmin) {
    return { module: TestDatabaseModule, global: true, exports,
      providers: [{ provide: DatabaseService, useFactory: () => ({ db }) }, { provide: SystemDatabaseService, useFactory: () => ({ db }) }] };
  }
  const { appClient, systemClient } = roleClientsOf(db);
  return { module: TestDatabaseModule, global: true, exports,
    providers: [{ provide: APP_SQL_CLIENT, useValue: appClient }, { provide: SYSTEM_SQL_CLIENT, useValue: systemClient }, DatabaseService, SystemDatabaseService] };
}

export async function createContext(db: TestDb, feature: Type, options: HarnessOptions = {}) {
  @Module({ imports: [databaseModule(db, options), TenantContextModule, feature] })
  class TestApp {}

  return NestFactory.createApplicationContext(TestApp, { logger: false });
}

/** App HTTP real. `prepare` roda antes de `init`, como em `main.ts`. */
export async function createHttpApp(
  db: TestDb,
  feature: Type,
  prepare?: (app: NestFastifyApplication) => void | Promise<void>,
  options: HarnessOptions = {},
) {
  @Module({ imports: [databaseModule(db, options), TenantContextModule, feature] })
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
