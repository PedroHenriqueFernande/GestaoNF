// backend/tests/rls/fiscal-policies.test.ts
// Spec RLS 05, R6: kit de isolamento nas 14 tabelas fiscais, T-N9 (históricos imutáveis) e T-N13 (ON CONFLICT da prévia).
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { roleClientsOf } from '../helpers/crm-test-env.js';
import { createIsolatedDatabase } from '../nfse-fixtures.js';
import { companyContext } from './context-kit.js';
import { FISCAL_MOVIMENTO, FISCAL_TABLES, assertFiscalCoverage, seedFiscal } from './fiscal-seed.js';
import { assertCompanyIsolation, protectedCompanyTables } from './policy-kit.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let seed: Awaited<ReturnType<typeof seedFiscal>>;
beforeAll(async () => {
  env = await createIsolatedDatabase('rls_fiscal_pol');
  seed = await seedFiscal(env);
  await assertFiscalCoverage(env.client, [seed.a, seed.b]);
}, 180_000);
afterAll(async () => { await env?.drop(); });

describe('Spec 05, R6: kit de isolamento nas 14 tabelas', () => {
  it('o kit cobre exatamente as 14 tabelas da 05', () => {
    expect(protectedCompanyTables('05').sort()).toEqual([...FISCAL_TABLES].sort());
  });
  it.each([...FISCAL_TABLES])('%s: leitura, escrita, cópia, sem contexto e system', async (table) => {
    await assertCompanyIsolation(env, table, seed.a, seed.b);
  });
});

describe('T-N9 (Spec 05, R6): históricos fiscais imutáveis para o app', () => {
  it.each([...FISCAL_MOVIMENTO])('%s: UPDATE e DELETE afetam 0 linhas; a leitura continua', async (table) => {
    const app = contextualClient(roleClientsOf(env.db).appClient);
    await runWithContext(companyContext(seed.a), async () => {
      expect(await app.unsafe(`update public."${table}" set company_id = company_id where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
      expect(await app.unsafe(`delete from public."${table}" where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
      expect((await app.unsafe(`select 1 from public."${table}" where company_id = $1`, [seed.a])).length).toBeGreaterThan(0);
    });
  });
});

describe('T-N13 (Spec 05, §1.1): ON CONFLICT DO NOTHING de nfse_previews sob RLS', () => {
  it('repetir (company_id, request_key) em A não grava nem dá 42501', async () => {
    const app = contextualClient(roleClientsOf(env.db).appClient);
    const count = async () => (await env.client.unsafe('select count(*)::int as n from public.nfse_previews where company_id = $1', [seed.a]))[0].n;
    const before = await count();
    await runWithContext(companyContext(seed.a), async () => {
      expect(await app.unsafe(`insert into public.nfse_previews
        select (jsonb_populate_record(null::public.nfse_previews, to_jsonb(p) || jsonb_build_object('id', gen_random_uuid()))).*
        from public.nfse_previews p where p.company_id = $1 limit 1
        on conflict (company_id, request_key) do nothing returning 1`, [seed.a])).toHaveLength(0);
    });
    expect(await count()).toBe(before);
  });
});
