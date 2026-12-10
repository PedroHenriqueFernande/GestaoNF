import type { Sql, TransactionSql } from 'postgres';
import { RLS_CATALOG } from './catalog.js';

const ROLES = ['gestaonf_app', 'gestaonf_system'] as const;
/** Forma canônica da policy por empresa em pg_policies (M3.4, R9): o Postgres guarda sem `public.` (no search_path) e repõe o `::uuid[]`. */
export const COMPANY_POLICY_EXPR = '(company_id = ANY (( SELECT app_company_ids() AS app_company_ids)::uuid[]))';
const canonical = (expression: string | null) => expression?.replace(/\bpublic\./g, '') ?? null;

/** Lista os desvios entre o banco e o catálogo (vazia = F1 ok). `admin` conecta como dono ou superusuário. */
export async function catalogProblems(admin: Sql | TransactionSql): Promise<string[]> {
  const tables = await admin<{ table: string; rls: boolean; force: boolean }[]>`
    select c.relname as table, c.relrowsecurity as rls, c.relforcerowsecurity as force
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p')`;
  const policies = await admin<{ table: string; name: string; roles: string[]; cmd: string; permissive: string; qual: string | null; check: string | null }[]>`
    select tablename as table, policyname as name, roles::text[] as roles, cmd, permissive, qual, with_check as check from pg_policies where schemaname = 'public'`;
  const grants = await admin<{ table: string; role: string; ok: boolean }[]>`
    select c.relname as table, r.role, (has_table_privilege(r.role::name, c.oid, 'SELECT') and has_table_privilege(r.role::name, c.oid, 'INSERT')
      and has_table_privilege(r.role::name, c.oid, 'UPDATE') and has_table_privilege(r.role::name, c.oid, 'DELETE')) as ok
    from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join (values ('gestaonf_app'), ('gestaonf_system')) as r(role)
    where n.nspname = 'public' and c.relkind in ('r', 'p')`;
  const problems: string[] = [];
  const known = new Map(RLS_CATALOG.map((entry) => [entry.table, entry]));
  for (const table of tables) if (!known.has(table.table)) problems.push(`fora do catálogo: ${table.table}`);
  for (const entry of RLS_CATALOG) {
    const table = tables.find((row) => row.table === entry.table);
    if (!table) { problems.push(`no catálogo e não no banco: ${entry.table}`); continue; }
    const own = policies.filter((policy) => policy.table === entry.table);
    if (entry.state === 'pendente') {
      if (table.rls || table.force || own.length) problems.push(`pendente com RLS ou policy: ${entry.table}`);
    } else {
      if (!table.rls || !table.force) problems.push(`protegida sem ENABLE/FORCE: ${entry.table}`);
      const app = own.find((policy) => policy.name === `${entry.table}_app`);
      const system = own.find((policy) => policy.name === `${entry.table}_system`);
      if (own.length !== 2 || !app || !system) problems.push(`policies diferentes de _app e _system: ${entry.table}`);
      if (app && (app.roles.join() !== 'gestaonf_app' || app.cmd !== 'ALL' || app.permissive !== 'PERMISSIVE' || canonical(app.qual) !== COMPANY_POLICY_EXPR || canonical(app.check) !== COMPANY_POLICY_EXPR)) problems.push(`policy _app fora do padrão: ${entry.table}`);
      if (system && (system.roles.join() !== 'gestaonf_system' || system.cmd !== 'ALL' || system.permissive !== 'PERMISSIVE' || system.qual !== 'true' || system.check !== 'true')) problems.push(`policy _system fora do padrão: ${entry.table}`);
    }
    for (const role of ROLES) if (!grants.find((grant) => grant.table === entry.table && grant.role === role)?.ok) problems.push(`sem DML para ${role}: ${entry.table}`);
  }
  return problems;
}
