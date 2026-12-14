// backend/tests/rls/invitations-plans.test.ts
// Spec RLS 02, R17 (critério A4 do Plan 01): com volume, as policies das 4 tabelas não acrescentam varredura sem limite
// e as consultas quentes mantêm o índice.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '../../src/database/tenant-context.js';
import { UsersModule } from '../../src/users/users.module.js';
import { userListSchema } from '../../src/users/users.schemas.js';
import { UsersService } from '../../src/users/users.service.js';
import { createContext, createTestDatabase, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { asUser } from './context-kit.js';
import { comparePlans, compareUnbounded, type CapturedQuery } from './plan-capture.js';
import { seedInvitation, seedInvitations, type InvitationsMatrix } from './invitations-seed.js';
import { seedLinksVolume } from './links-seed.js';

const PLANS = fileURLToPath(new URL('./plans/invitations/', import.meta.url));
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let ctx: Awaited<ReturnType<typeof createContext>>;
let recorder: ReturnType<typeof recordAppQueries>;
let users: UsersService;
let m: InvitationsMatrix;
let tokenInvite: Awaited<ReturnType<typeof seedInvitation>>;
const replayKey = `plan-${randomUUID()}`, replayBody = { name: 'Plano', email: 'delivered+plano@resend.dev', companyIds: [] as string[], roleLabel: 'COLLABORATOR' as const, permissions: [] };

/** Consulta quente da Spec 02: como dispará-la, o contexto de produção, o filtro do SQL gravado e o índice esperado. */
type PlanCase = { run: () => Promise<unknown>; context: () => TenantContext; sql: RegExp; index: string };
// asOwner (R13 da 01): o guard dá o contexto de usuário e o asOwner troca para o da contratação.
const ownerA = (): TenantContext => ({ kind: 'user', userId: m.ownerA, companyIds: [], accountIds: [m.accountA] });
const CASES: Record<string, PlanCase> = {
  // lookup (users.service.ts:272), no contexto que o invitationContext monta para a prévia pública. O mesmo filtro pega lockToken e capacityInTx.
  'invitation-by-token': { run: () => users.preview(tokenInvite.token),
    context: () => ({ kind: 'public', userId: null, companyIds: [], accountIds: [m.accountA] }), sql: /\buser_invitations\b/, index: 'user_invitations_token_hash_unique' },
  // Lista de convites da contratação (users.service.ts:469).
  'invitations-list': { run: () => asUser(m.ownerA, () => users.list(m.accountA, m.ownerA, userListSchema.parse({}))),
    context: ownerA, sql: /\buser_invitations\b/, index: 'user_invitations_account_idx' },
  // Comando anterior (users.service.ts:163): a repetição da mesma chave só lê.
  'command-replay': { run: () => asUser(m.ownerA, () => users.create(m.accountA, m.ownerA, replayBody, replayKey)),
    context: ownerA, sql: /\buser_management_commands\b/, index: 'user_management_commands_key_uq' },
  // capacityInTx (users.service.ts:122-131) com as tabelas de convite protegidas e com volume de convites.
  'capacity': { run: () => asUser(m.ownerA, () => users.capacity(m.accountA, m.ownerA)),
    context: ownerA, sql: /\buser_invitation_companies\b/, index: 'companies_account_id_id_uq' },
};

/**
 * Volume da R17 sobre o da 01: 5 convites por contratação do volume (3 pendentes e 2 vencidos), 2 empresas alvo cada,
 * e 10 comandos por contratação. São ~1 mil convites, ~2 mil alvos e ~2 mil comandos.
 */
async function seedInvitationsVolume(client: Sql) {
  await client`insert into user_invitations (account_id, created_by_user_id, invited_name, email_normalized, token_hash, status, expires_at)
    select a.id, a.owner_user_id, 'Volume', 'convite-' || g || '-' || a.id || '@example.test', encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'),
      case when g <= 3 then 'PENDING' else 'EXPIRED' end, now() + case when g <= 3 then interval '1 day' else interval '-1 day' end
    from accounts a, generate_series(1, 5) g where a.request_key = 'volume'`;
  await client`insert into user_invitation_companies (invitation_id, account_id, company_id)
    select i.id, i.account_id, c.id from user_invitations i
    cross join lateral (select id from companies where account_id = i.account_id order by id limit 2) c where i.invited_name = 'Volume'`;
  await client`insert into user_management_commands (account_id, actor_user_id, request_key, request_hash, operation, result)
    select a.id, a.owner_user_id, 'volume-' || g, repeat('0', 64), 'INVITE', '{}'::jsonb from accounts a, generate_series(1, 10) g where a.request_key = 'volume'`;
  for (const table of ['user_invitations', 'user_invitation_companies', 'user_management_commands']) await client.unsafe(`vacuum analyze ${table}`);
}

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('rls_invitations_plans');
  await env.migrate();
  m = await seedInvitations(env.db);
  // A prévia exige empresas ativas. O invA inclui A2, que é inativa, e cairia no 404 de selected; este convite tem só A1.
  tokenInvite = await seedInvitation(env.db, m.accountA, m.ownerA, [m.a1], 'plano-token@example.test');
  await seedLinksVolume(env.client);
  await seedInvitationsVolume(env.client);
  ctx = await createContext(env.db, UsersModule);
  users = ctx.get(UsersService);
  replayBody.companyIds = [m.a1];
  await asUser(m.ownerA, () => users.create(m.accountA, m.ownerA, replayBody, replayKey)); // primeira execução; o caso mede a repetição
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

describe('F7 (Spec 02): com volume, as policies das 4 tabelas não acrescentam varredura sem limite', () => {
  it.each(Object.keys(CASES))('%s', async (name) => {
    const planCase = CASES[name];
    const { appClient } = roleClientsOf(env.db);
    const plans: string[][] = [];
    for (const query of await capturedFor(planCase)) {
      const unbounded = await compareUnbounded(env.client, appClient, planCase.context(), query);
      // Uma varredura sem limite que já existia sem RLS não é do RLS.
      expect(addedByRls(unbounded.withRls, unbounded.withoutRls)).toEqual([]);
      plans.push((await comparePlans(env.client, appClient, planCase.context(), query)).withRls);
    }
    expect(plans.flat().join('\n')).toContain(`(${planCase.index})`);
    matchSnapshot(`${PLANS}${name}.json`, stable(plans));
  });
});
