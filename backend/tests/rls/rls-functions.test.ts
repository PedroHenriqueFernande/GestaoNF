import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { contextSql, type TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase } from '../helpers/crm-test-env.js';
import { expectPgError } from './pg-error.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => { env = await createTestDatabase('rls_functions'); await env.migrate(); });
afterAll(async () => { await env?.drop(); });

const asApp = (context: TenantContext | null, query: string) => env.appClient.begin(async (tx) => {
  if (context) await tx.unsafe(contextSql(context));
  return tx.unsafe(query);
});

describe('funções de contexto (R8)', () => {
  const user = randomUUID(), company = randomUUID();
  it('sem contexto: rls_context_missing', () => expectPgError(asApp(null, 'select public.app_company_ids()'), '42501', 'rls_context_missing'));
  it('só usuário: app_user_id devolve; app_company_ids dá rls_company_context_missing', async () => {
    const [row] = await asApp({ kind: 'user', userId: user, companyIds: [] }, 'select public.app_user_id() as id');
    expect(row.id).toBe(user);
    await expectPgError(asApp({ kind: 'user', userId: user, companyIds: [] }, 'select public.app_company_ids()'), '42501', 'rls_company_context_missing');
  });
  it('com empresas devolve o array', async () => {
    const [row] = await asApp({ kind: 'job', userId: null, companyIds: [company] }, 'select public.app_company_ids()::text as ids');
    expect(row.ids).toBe(`{${company}}`);
  });
  it('o GUC vazio que fica na conexão depois da transação conta como ausente', async () => {
    const single = postgres(env.appUrl, { max: 1, onnotice: () => {} });
    try {
      await single.begin(async (tx) => { await tx.unsafe(contextSql({ kind: 'job', userId: null, companyIds: [company] })); });
      await expectPgError(single.begin((tx) => tx.unsafe('select public.app_company_ids()')), '42501', 'rls_context_missing');
    } finally { await single.end(); }
  });
});

describe('grants (R6)', () => {
  it('app e system com DML e sem TRUNCATE; system sem EXECUTE nas funções de contexto', async () => {
    const [row] = await env.client.unsafe(`select
      has_table_privilege('gestaonf_app', 'public.customers', 'SELECT') and has_table_privilege('gestaonf_app', 'public.customers', 'INSERT')
        and has_table_privilege('gestaonf_app', 'public.customers', 'UPDATE') and has_table_privilege('gestaonf_app', 'public.customers', 'DELETE') as app_dml,
      has_table_privilege('gestaonf_system', 'public.users', 'DELETE') as system_dml,
      has_table_privilege('gestaonf_app', 'public.customers', 'TRUNCATE') as app_truncate,
      has_function_privilege('gestaonf_app', 'public.app_company_ids()', 'EXECUTE') as app_exec,
      has_function_privilege('gestaonf_system', 'public.app_company_ids()', 'EXECUTE') as system_exec`);
    expect(row).toEqual({ app_dml: true, system_dml: true, app_truncate: false, app_exec: true, system_exec: false });
  });
});
