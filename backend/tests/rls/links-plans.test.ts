// backend/tests/rls/links-plans.test.ts
// Spec RLS 01, T-F7 (adaptação A4): com volume, as policies das 5 tabelas não acrescentam varredura sem limite
// e as consultas quentes mantêm o índice.
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { resolveMemberships } from '../../src/permissions/permission-resolver.js';
import { UsersModule } from '../../src/users/users.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { appDatabaseOf, createContext, createTestDatabase, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { asUser } from './context-kit.js';
import { comparePlans, compareUnbounded, type CapturedQuery } from './plan-capture.js';
import { seedLinks, seedLinksVolume, type LinksMatrix } from './links-seed.js';

const PLANS = fileURLToPath(new URL('./plans/links/', import.meta.url));
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let ctx: Awaited<ReturnType<typeof createContext>>;
let recorder: ReturnType<typeof recordAppQueries>;
let database: DatabaseService;
let users: UsersService;
let m: LinksMatrix;

/** Consulta quente da Spec 01: como dispará-la, o contexto de produção, o filtro do SQL gravado e o índice da tabela consultada. */
type PlanCase = { run: () => Promise<unknown>; context: () => TenantContext; sql: RegExp; index: string };
const inA1 = (): TenantContext => ({ kind: 'user', userId: m.u, companyIds: [m.a1] });
const CASES: Record<string, PlanCase> = {
  // R9: a consulta de vínculos depois do DEFINER, no contexto que o resolvedor monta (inclui companyReadable e companyOperational, que leem company_plans).
  'resolver-memberships': { run: () => resolveMemberships(database.db, m.u, 'all'),
    context: () => ({ kind: 'user', userId: m.u, companyIds: [m.a1, m.b1] }), sql: /\bcompany_users\b/, index: 'company_users_user_id_idx' },
  'companies-by-id': { run: () => runWithContext(inA1(), () => database.db.select({ id: s.companies.id }).from(s.companies).where(eq(s.companies.id, m.a1))),
    context: inA1, sql: /\bcompanies\b/, index: 'companies_pkey' },
  'company-users-by-company-user': { run: () => runWithContext(inA1(), () => database.db.select().from(s.companyUsers)
    .where(and(eq(s.companyUsers.companyId, m.a1), eq(s.companyUsers.userId, m.u)))), context: inA1, sql: /\bcompany_users\b/, index: 'company_users_pk' },
  // R17: capacityInTx (única consulta que lê user_invitation_companies), no contexto de contratação do asOwner.
  // O guard dá o contexto de usuário da requisição; o asOwner troca para o da contratação depois de conferir a titularidade.
  'capacity': { run: () => asUser(m.ownerA, () => users.capacity(m.accountA, m.ownerA)),
    context: () => ({ kind: 'user', userId: m.ownerA, companyIds: [], accountIds: [m.accountA] }), sql: /\buser_invitation_companies\b/, index: 'companies_account_id_id_uq' },
};

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('rls_links_plans');
  await env.migrate();
  m = await seedLinks(env.db);
  await seedLinksVolume(env.client);
  ctx = await createContext(env.db, UsersModule);
  users = ctx.get(UsersService);
  database = appDatabaseOf(env.db);
  recorder = recordAppQueries(env.db);
}, 120_000);
afterAll(async () => { recorder?.stop(); await ctx?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function capturedFor(planCase: PlanCase): Promise<CapturedQuery[]> {
  recorder.queries.length = 0;
  await planCase.run();
  const queries = recorder.queries.filter((item) => planCase.sql.test(item.query));
  expect(queries.length).toBeGreaterThan(0);
  return queries;
}
/** Diferença de multiconjunto: varreduras sem limite que só existem com RLS. */
function addedByRls(withRls: string[], withoutRls: string[]) {
  const added = [...withRls];
  for (const node of withoutRls) { const i = added.indexOf(node); if (i >= 0) added.splice(i, 1); }
  return added;
}
const stable = (plans: unknown[]) => [...plans].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
function matchSnapshot(file: string, snapshot: unknown) {
  if (process.env.RLS_PLANS_UPDATE === '1' || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  expect(snapshot).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

describe('F7 (Spec 01): com volume, as policies das 5 tabelas não acrescentam varredura sem limite', () => {
  it.each(Object.keys(CASES))('%s', async (name) => {
    const planCase = CASES[name];
    const { appClient } = roleClientsOf(env.db);
    const plans: string[][] = [];
    for (const query of await capturedFor(planCase)) {
      const unbounded = await compareUnbounded(env.client, appClient, planCase.context(), query);
      // Uma varredura sem limite que já existia sem RLS (ex.: user_invitations, fora da 01) não é do RLS.
      expect(addedByRls(unbounded.withRls, unbounded.withoutRls)).toEqual([]);
      plans.push((await comparePlans(env.client, appClient, planCase.context(), query)).withRls);
    }
    expect(plans.flat().join('\n')).toContain(`(${planCase.index})`);
    matchSnapshot(`${PLANS}${name}.json`, stable(plans));
  });
});
