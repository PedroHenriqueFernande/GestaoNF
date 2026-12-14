// backend/tests/rls/simulated-rls.ts
import type { Sql } from 'postgres';

const EXPR = 'company_id = any ((select public.app_company_ids())::uuid[])';

/**
 * Só em banco temporário (createTestDatabase): liga o RLS de uma tabela com a policy por empresa da 0082, para provar na E1 o
 * caminho que a migration de RLS da Spec 04 vai exigir. Idempotente: depois da migration de RLS, a tabela já protegida é ignorada.
 */
export async function simulateCompanyRls(admin: Sql, table: string, options: { ownerDefiner?: boolean } = {}) {
  const [state] = await admin<{ rls: boolean; owner: string }[]>`
    select c.relrowsecurity as rls, pg_get_userbyid(c.relowner) as owner from pg_class c where c.oid = ${`public.${table}`}::regclass`;
  if (state.rls) return;
  await admin.unsafe(`alter table public."${table}" enable row level security`);
  await admin.unsafe(`alter table public."${table}" force row level security`);
  await admin.unsafe(`create policy "${table}_app" on public."${table}" for all to gestaonf_app using (${EXPR}) with check (${EXPR})`);
  await admin.unsafe(`create policy "${table}_system" on public."${table}" for all to gestaonf_system using (true) with check (true)`);
  if (options.ownerDefiner) await admin.unsafe(`create policy "${table}_owner_definer" on public."${table}" for select to "${state.owner}" using (true)`);
}
