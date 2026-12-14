// backend/tests/rls/links-seed.ts
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import * as s from '@gestaonf/database/schema';
import { seedCompany, type TestDb } from '../helpers/crm-test-env.js';

/**
 * Matriz da Spec 01 (seção 6), gravada pelo administrador (sem RLS):
 * contratação A (titular OA) com A1 ativa e A2 inativa; contratação B (titular U) com B1;
 * U colaborador só de A1; V colaborador de A2.
 */
export async function seedLinks(db: TestDb) {
  const a = await seedCompany(db, 'Empresa A1');
  const [a2] = await db.insert(s.companies).values({ accountId: a.accountId, tradeName: 'Empresa A2', status: 'INACTIVE' }).returning({ id: s.companies.id });
  await db.insert(s.companyUsers).values({ companyId: a2.id, userId: a.ownerId, role: 'OWNER' });
  const b = await seedCompany(db, 'Empresa B1');
  const u = b.ownerId;
  await db.insert(s.companyUsers).values({ companyId: a.companyId, userId: u, role: 'COLLABORATOR' });
  await db.insert(s.accountMembers).values({ accountId: a.accountId, userId: u, roleLabel: 'COLLABORATOR', permissions: [] });
  const [v] = await db.insert(s.users).values({ name: 'V', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning({ id: s.users.id });
  await db.insert(s.companyUsers).values({ companyId: a2.id, userId: v.id, role: 'COLLABORATOR' });
  await db.insert(s.accountMembers).values({ accountId: a.accountId, userId: v.id, roleLabel: 'COLLABORATOR', permissions: [] });
  return { accountA: a.accountId, accountB: b.accountId, ownerA: a.ownerId, u, v: v.id, a1: a.companyId, a2: a2.id, b1: b.companyId };
}

export type LinksMatrix = Awaited<ReturnType<typeof seedLinks>>;

/** Formulário mínimo para o resolvedor público. */
export async function seedForm(db: TestDb, companyId: string, ownerId: string, slug: string, deleted = false) {
  const [form] = await db.insert(s.crmForms).values({
    companyId, name: 'Campanha', slug, fields: [], commandNamespace: 'teste', idempotencyKey: randomUUID(), requestHash: 'a'.repeat(64),
    createdByUserId: ownerId, updatedByUserId: ownerId, ...(deleted ? { deletedAt: new Date(), deletedByUserId: ownerId } : {}),
  }).returning({ id: s.crmForms.id });
  return form.id;
}

/**
 * Volume do F7, como na 00: 200 contratações com 10 empresas cada e 4 colaboradores por empresa, sem usuário acima de
 * 10 vínculos (R20). São ~2 mil empresas, ~10 mil linhas em company_users e ~8 mil em account_members. Com a matriz
 * pequena, o planner escolhe varredura completa só pelo tamanho. Abaixo de 30 mil linhas, o ANALYZE lê a tabela inteira
 * e os planos ficam estáveis.
 */
export async function seedLinksVolume(client: Sql) {
  await client`insert into users (name, email, email_verified_at)
    select 'Volume ' || lpad(g::text, 4, '0'), 'volume-' || gen_random_uuid() || '@example.test', now() from generate_series(1, 1000) g`;
  await client`insert into accounts (owner_user_id, name, status, request_key, request_hash)
    select id, 'Conta ' || name, 'ACTIVE', 'volume', repeat('0', 64) from users where name between 'Volume 0001' and 'Volume 0200'`;
  await client`insert into account_subscriptions (account_id, status, source) select id, 'ACTIVE', 'LEGACY_DEV' from accounts where request_key = 'volume'`;
  await client`insert into companies (account_id, trade_name) select a.id, 'Fundo ' || g from accounts a, generate_series(1, 10) g where a.request_key = 'volume'`;
  // Spec Planos 11.1 e 16: o acesso vem de company_plans; cada empresa do volume tem o seu plano Liberado, como as migradas na produção.
  await client`insert into company_plans (account_id, company_id, state, exempt_reason, created_by_user_id)
    select c.account_id, c.id, 'EXEMPT', 'Volume', a.owner_user_id from companies c join accounts a on a.id = c.account_id where a.request_key = 'volume'`;
  await client`insert into company_users (company_id, user_id, role)
    select c.id, a.owner_user_id, 'OWNER' from companies c join accounts a on a.id = c.account_id where a.request_key = 'volume'`;
  await client`with fundo as (select id, row_number() over (order by id) as n from companies where trade_name like 'Fundo %'),
      member as (select id, row_number() over (order by name) - 1 as k from users where name between 'Volume 0201' and 'Volume 1000')
    insert into company_users (company_id, user_id, role)
    select f.id, mb.id, 'COLLABORATOR' from fundo f cross join generate_series(0, 3) j join member mb on mb.k = (f.n * 4 + j) % 800`;
  await client`insert into account_members (account_id, user_id, role_label)
    select distinct c.account_id, cu.user_id, 'COLLABORATOR' from company_users cu join companies c on c.id = cu.company_id
    where c.trade_name like 'Fundo %' and cu.role = 'COLLABORATOR'`;
  // VACUUM, além do ANALYZE: com o mapa de visibilidade fixo, o planner não troca Bitmap Heap Scan por Index Only Scan entre execuções.
  for (const table of ['users', 'accounts', 'account_subscriptions', 'account_members', 'companies', 'company_users', 'company_plans']) await client.unsafe(`vacuum analyze ${table}`);
}
