// backend/tests/rls/policy-kit.ts
import { expect } from 'vitest';
import type { Sql } from 'postgres';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { roleClientsOf, type TestDb } from '../helpers/crm-test-env.js';
import { RLS_CATALOG } from './catalog.js';
import { companyContext } from './context-kit.js';
import { expectPgError } from './pg-error.js';

/** Tabelas protegidas por empresa no catálogo (modos `company` e `movimento`): a lista que o kit percorre, da Spec dada ou de todas. */
export const protectedCompanyTables = (spec?: string) => RLS_CATALOG
  .filter((entry) => entry.state === 'protegida' && (entry.mode === 'company' || entry.mode === 'movimento') && (!spec || entry.spec === spec)).map((entry) => entry.table);

/** Colunas que um INSERT aceita (exclui geradas e identity ALWAYS), para copiar uma linha trocando a empresa. */
async function insertableColumns(admin: Sql, table: string) {
  const rows = await admin<{ name: string }[]>`
    select column_name as name from information_schema.columns
    where table_schema = 'public' and table_name = ${table} and is_generated = 'NEVER' and coalesce(identity_generation, '') <> 'ALWAYS'
    order by ordinal_position`;
  return rows.map((row) => `"${row.name}"`).join(', ');
}

/**
 * Os cinco casos da Spec 00 para uma tabela por empresa. Pré-condição: A e B têm ao menos uma linha cada.
 * `table` vem sempre do catálogo (nunca de entrada externa), por isso entra no SQL como identificador citado.
 */
export async function assertCompanyIsolation(env: { db: TestDb; client: Sql }, table: string, a: string, b: string) {
  const { appClient, systemClient } = roleClientsOf(env.db);
  const app = contextualClient(appClient);
  const inA = <T>(fn: () => T) => runWithContext(companyContext(a), fn);
  const t = `public."${table}"`;

  // 1. Leitura sem filtro só devolve linhas de A.
  const [read] = await inA(() => app.unsafe(`select count(*)::int as total, count(*) filter (where company_id <> $1)::int as foreign_rows from ${t}`, [a]));
  expect(read).toEqual({ total: expect.any(Number), foreign_rows: 0 });
  expect(read.total).toBeGreaterThan(0);

  // 2. UPDATE e DELETE mirando B não afetam nada.
  expect(await inA(() => app.unsafe(`update ${t} set company_id = company_id where company_id = $1 returning 1`, [b]))).toHaveLength(0);
  expect(await inA(() => app.unsafe(`delete from ${t} where company_id = $1 returning 1`, [b]))).toHaveLength(0);

  // 3. Gravar uma linha em B (cópia de uma linha de A com a empresa trocada) viola o WITH CHECK.
  const columns = await insertableColumns(env.client, table);
  await expectPgError(inA(() => app.unsafe(
    `insert into ${t} (${columns}) select ${columns} from jsonb_populate_record(null::${t},
       (select to_jsonb(r) from ${t} r limit 1) || jsonb_build_object('company_id', $1::uuid, 'id', gen_random_uuid()))`, [b])), '42501');

  // 4. Sem contexto, a consulta falha em vez de devolver vazio.
  await expectPgError(app.unsafe(`select 1 from ${t} limit 1`), '42501', 'rls_context_missing');

  // 5. O papel system vê as duas empresas.
  const [system] = await systemClient.unsafe(`select count(distinct company_id)::int as companies from ${t} where company_id = any($1::uuid[])`, [[a, b]]);
  expect(system.companies).toBe(2);
}
