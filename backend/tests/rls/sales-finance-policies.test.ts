// backend/tests/rls/sales-finance-policies.test.ts
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, roleClientsOf } from '../helpers/crm-test-env.js';
import { companyContext } from './context-kit.js';
import { assertCompanyIsolation, protectedCompanyTables } from './policy-kit.js';
import { SALES_FINANCE_TABLES, assertSeedCoverage, seedSalesFinance } from './sales-finance-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedSalesFinance>>;
beforeAll(async () => {
  env = await createTestDatabase('rls_sf_pol'); await env.migrate(); seed = await seedSalesFinance(env.db);
  await assertSeedCoverage(env.client, [seed.a, seed.b]);
}, 120_000);
afterAll(async () => { await env?.drop(); });

describe('Spec 03, R5 e R6: kit de isolamento nas 14 tabelas', () => {
  it('o kit cobre exatamente as 14 tabelas da 03', () => {
    expect(protectedCompanyTables('03').sort()).toEqual([...SALES_FINANCE_TABLES].sort());
  });
  it.each([...SALES_FINANCE_TABLES])('%s: leitura, escrita, cópia, sem contexto e system', async (table) => {
    await assertCompanyIsolation(env, table, seed.a, seed.b);
  });
});

describe('T-V7: movimentos e comandos imutáveis para o app', () => {
  it.each(['receivable_movements', 'finance_manual_movements', 'finance_manual_commands'])('%s: UPDATE e DELETE da própria empresa afetam 0 linhas', async (table) => {
    const app = contextualClient(roleClientsOf(env.db).appClient);
    await runWithContext(companyContext(seed.a), async () => {
      expect(await app.unsafe(`update public."${table}" set company_id = company_id where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
      expect(await app.unsafe(`delete from public."${table}" where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
    });
    const [left] = await env.client.unsafe(`select count(*)::int as n from public."${table}" where company_id = $1`, [seed.a]);
    expect(left.n).toBeGreaterThan(0);
  });
});
