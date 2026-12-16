import type { Sql, TransactionSql } from 'postgres';
import { RLS_CATALOG } from './catalog.js';

const ROLES = ['gestaonf_app', 'gestaonf_system'] as const;
/** Forma canônica da policy por empresa em pg_policies (M3.4, R9): o Postgres guarda sem `public.` (no search_path) e repõe o `::uuid[]`. */
export const COMPANY_POLICY_EXPR = '(company_id = ANY (( SELECT app_company_ids() AS app_company_ids)::uuid[]))';
const canonical = (expression: string | null) => expression?.replace(/\bpublic\./g, '') ?? null;

/**
 * Forma guardada em pg_policies (sem `public.`, via `canonical`) das policies da Spec 01, R8. Conferida pelo Revisor contra a R8.
 * O Postgres reformata a subconsulta com quebras de linha (`\n   FROM`, `\n  WHERE`); só isso difere do texto da 0083.
 */
const CC = '( SELECT app_company_ids_or_empty() AS app_company_ids_or_empty)::uuid[]';
const CA = '( SELECT app_account_ids() AS app_account_ids)::uuid[]';
const ME = '( SELECT app_user_id() AS app_user_id)';
const COMPANIES = `((id = ANY (${CC})) OR (account_id = ANY (${CA})))`;
const COMPANY_USERS = `((company_id = ANY (${CC})) OR (company_id IN ( SELECT c.id\n   FROM companies c\n  WHERE (c.account_id = ANY (${CA})))))`;
const ACCOUNTS_READ = `((owner_user_id = ${ME}) OR (id = ANY (${CA})) OR (id IN ( SELECT c.account_id\n   FROM companies c)))`;
const ACCOUNTS_WRITE = `((owner_user_id = ${ME}) OR (id = ANY (${CA})))`;
const SUBS_READ = `((account_id = ANY (${CA})) OR (account_id IN ( SELECT a.id\n   FROM accounts a\n  WHERE (a.owner_user_id = ${ME}))) OR (account_id IN ( SELECT c.account_id\n   FROM companies c)))`;
const SUBS_WRITE = `((account_id = ANY (${CA})) OR (account_id IN ( SELECT a.id\n   FROM accounts a\n  WHERE (a.owner_user_id = ${ME}))))`;
const MEMBERS_READ = `((account_id = ANY (${CA})) OR ((user_id = ${ME}) AND (account_id IN ( SELECT c.account_id\n   FROM companies c))))`;
const MEMBERS_WRITE = `(account_id = ANY (${CA}))`;
const JOB = `( SELECT app_context_kind() AS app_context_kind) = 'job'::text`;
const ACCOUNTS_JOB_WRITE = `((${JOB}) AND (id = ANY (${CA})))`;
const SUBS_JOB_WRITE = `((${JOB}) AND (account_id = ANY (${CA})))`;

type ExpectedPolicy = { name: string; cmd: string; role: 'gestaonf_app' | 'gestaonf_system' | 'owner'; qual: string | null; check: string | null };
const system = (t: string): ExpectedPolicy => ({ name: `${t}_system`, cmd: 'ALL', role: 'gestaonf_system', qual: 'true', check: 'true' });
const ownerRead = (t: string): ExpectedPolicy => ({ name: `${t}_owner_definer`, cmd: 'SELECT', role: 'owner', qual: 'true', check: null });
/** `updateCheck`: o WITH CHECK do UPDATE pode ser mais estrito que o USING (accounts e account_subscriptions: só job, R19). */
const writes = (t: string, expr: string, updateCheck = expr): ExpectedPolicy[] => [
  { name: `${t}_app_insert`, cmd: 'INSERT', role: 'gestaonf_app', qual: null, check: expr },
  { name: `${t}_app_update`, cmd: 'UPDATE', role: 'gestaonf_app', qual: expr, check: updateCheck },
];

export const VINCULOS_POLICIES: Readonly<Record<string, readonly ExpectedPolicy[]>> = {
  companies: [{ name: 'companies_app', cmd: 'ALL', role: 'gestaonf_app', qual: COMPANIES, check: COMPANIES }, system('companies'), ownerRead('companies')],
  company_users: [{ name: 'company_users_app', cmd: 'ALL', role: 'gestaonf_app', qual: COMPANY_USERS, check: COMPANY_USERS }, system('company_users'), ownerRead('company_users')],
  accounts: [{ name: 'accounts_app', cmd: 'SELECT', role: 'gestaonf_app', qual: ACCOUNTS_READ, check: null }, ...writes('accounts', ACCOUNTS_WRITE, ACCOUNTS_JOB_WRITE), system('accounts'), ownerRead('accounts')],
  account_subscriptions: [{ name: 'account_subscriptions_app', cmd: 'SELECT', role: 'gestaonf_app', qual: SUBS_READ, check: null }, ...writes('account_subscriptions', SUBS_WRITE, SUBS_JOB_WRITE), system('account_subscriptions')],
  account_members: [{ name: 'account_members_app', cmd: 'SELECT', role: 'gestaonf_app', qual: MEMBERS_READ, check: null }, ...writes('account_members', MEMBERS_WRITE), system('account_members')],
};

/** Spec 02, R3: forma guardada em pg_policies. O INSERT de eventos tem o mesmo texto de SUBS_WRITE (contratação do contexto ou do titular). */
const RA = '( SELECT app_account_ids_required() AS app_account_ids_required)::uuid[]';
const BY_ACCOUNT = `(account_id = ANY (${RA}))`;
const appPolicy = (t: string, suffix: string, cmd: string, qual: string | null, check: string | null): ExpectedPolicy =>
  ({ name: `${t}_app${suffix}`, cmd, role: 'gestaonf_app', qual, check });

export const CONTRATACAO_POLICIES: Readonly<Record<string, readonly ExpectedPolicy[]>> = {
  user_invitations: [appPolicy('user_invitations', '', 'SELECT', BY_ACCOUNT, null), appPolicy('user_invitations', '_insert', 'INSERT', null, BY_ACCOUNT),
    appPolicy('user_invitations', '_update', 'UPDATE', BY_ACCOUNT, BY_ACCOUNT), system('user_invitations'), ownerRead('user_invitations')],
  user_invitation_companies: [appPolicy('user_invitation_companies', '', 'SELECT', BY_ACCOUNT, null), appPolicy('user_invitation_companies', '_insert', 'INSERT', null, BY_ACCOUNT),
    appPolicy('user_invitation_companies', '_delete', 'DELETE', BY_ACCOUNT, null), system('user_invitation_companies')],
  user_management_commands: [appPolicy('user_management_commands', '', 'SELECT', BY_ACCOUNT, null), appPolicy('user_management_commands', '_insert', 'INSERT', null, BY_ACCOUNT),
    system('user_management_commands')],
  user_management_events: [appPolicy('user_management_events', '', 'SELECT', BY_ACCOUNT, null), appPolicy('user_management_events', '_insert', 'INSERT', null, SUBS_WRITE),
    system('user_management_events')],
};

/** Spec 03 R6, Spec 04 R8 e Spec 05 R6: movimentos, comandos, logs e históricos só com leitura e inclusão para o app (imutáveis no banco). */
const movimento = (t: string): ExpectedPolicy[] => [appPolicy(t, '', 'SELECT', COMPANY_POLICY_EXPR, null),
  appPolicy(t, '_insert', 'INSERT', null, COMPANY_POLICY_EXPR), system(t)];
export const MOVIMENTO_POLICIES: Readonly<Record<string, readonly ExpectedPolicy[]>> = Object.fromEntries(
  ['receivable_movements', 'finance_manual_movements', 'finance_manual_commands', 'crm_activities', 'crm_meeting_events', 'crm_proposal_events', 'crm_proposal_commands',
    'nfse_events', 'company_fiscal_certificate_events', 'nfse_series_adjustments', 'nfse_tax_profile_revisions']
    .map((t) => [t, movimento(t)]));

/** Spec 04, R2: tabelas por empresa que um DEFINER do dono lê (com FORCE, exige <t>_owner_definer). */
const COMPANY_OWNER_DEFINER = new Set(['crm_forms']);

function expectedPolicyProblems(expected: Readonly<Record<string, readonly ExpectedPolicy[]>>, rule: string, spec: string, table: string, owner: string,
  own: { name: string; roles: string[]; cmd: string; permissive: string; qual: string | null; check: string | null }[]): string[] {
  const policies = expected[table] ?? [];
  const problems: string[] = [];
  if (own.length !== policies.length) problems.push(`policies diferentes da ${rule} (${spec}): ${table}`);
  for (const policy of policies) {
    const found = own.find((row) => row.name === policy.name);
    const role = policy.role === 'owner' ? owner : policy.role;
    if (!found || found.cmd !== policy.cmd || found.permissive !== 'PERMISSIVE' || found.roles.join() !== role || canonical(found.qual) !== policy.qual || canonical(found.check) !== policy.check) {
      problems.push(`policy fora da ${rule}: ${policy.name}`);
    }
  }
  return problems;
}

/** Lista os desvios entre o banco e o catálogo (vazia = F1 ok). `admin` conecta como dono ou superusuário. */
export async function catalogProblems(admin: Sql | TransactionSql): Promise<string[]> {
  const tables = await admin<{ table: string; rls: boolean; force: boolean; owner: string }[]>`
    select c.relname as table, c.relrowsecurity as rls, c.relforcerowsecurity as force, pg_get_userbyid(c.relowner) as owner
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
      if (entry.mode === 'company') {
        const app = own.find((policy) => policy.name === `${entry.table}_app`);
        const system = own.find((policy) => policy.name === `${entry.table}_system`);
        const definer = COMPANY_OWNER_DEFINER.has(entry.table);
        const ownerPolicy = own.find((policy) => policy.name === `${entry.table}_owner_definer`);
        if (own.length !== (definer ? 3 : 2) || !app || !system || (definer && !ownerPolicy)) problems.push(`policies diferentes de _app e _system: ${entry.table}`);
        if (ownerPolicy && (ownerPolicy.cmd !== 'SELECT' || ownerPolicy.roles.join() !== table.owner || ownerPolicy.permissive !== 'PERMISSIVE'
          || ownerPolicy.qual !== 'true' || ownerPolicy.check !== null)) problems.push(`policy _owner_definer fora do padrão: ${entry.table}`);
        if (app && (app.roles.join() !== 'gestaonf_app' || app.cmd !== 'ALL' || app.permissive !== 'PERMISSIVE' || canonical(app.qual) !== COMPANY_POLICY_EXPR || canonical(app.check) !== COMPANY_POLICY_EXPR)) problems.push(`policy _app fora do padrão: ${entry.table}`);
        if (system && (system.roles.join() !== 'gestaonf_system' || system.cmd !== 'ALL' || system.permissive !== 'PERMISSIVE' || system.qual !== 'true' || system.check !== 'true')) problems.push(`policy _system fora do padrão: ${entry.table}`);
      }
      if (entry.mode === 'vinculos') problems.push(...expectedPolicyProblems(VINCULOS_POLICIES, 'R8', 'Spec 01', entry.table, table.owner, own));
      if (entry.mode === 'contratacao') problems.push(...expectedPolicyProblems(CONTRATACAO_POLICIES, 'R3', 'Spec 02', entry.table, table.owner, own));
      if (entry.mode === 'movimento') problems.push(...expectedPolicyProblems(MOVIMENTO_POLICIES, 'R6', 'Spec 03', entry.table, table.owner, own));
    }
    for (const role of ROLES) if (!grants.find((grant) => grant.table === entry.table && grant.role === role)?.ok) problems.push(`sem DML para ${role}: ${entry.table}`);
  }
  return problems;
}
