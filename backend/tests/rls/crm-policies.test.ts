// backend/tests/rls/crm-policies.test.ts
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, roleClientsOf } from '../helpers/crm-test-env.js';
import { companyContext } from './context-kit.js';
import { CRM_TABLES, assertCrmCoverage, seedCrm } from './crm-seed.js';
import { assertCompanyIsolation, protectedCompanyTables } from './policy-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedCrm>>;
beforeAll(async () => {
  env = await createTestDatabase('rls_crm_pol'); await env.migrate(); seed = await seedCrm(env);
  await assertCrmCoverage(env.client, [seed.a, seed.b]);
}, 180_000);
afterAll(async () => { await seed?.close?.(); await env?.drop(); });

describe('Spec 04, R8: kit de isolamento nas 20 tabelas', () => {
  it('o kit cobre exatamente as 20 tabelas da 04', () => {
    expect(protectedCompanyTables('04').sort()).toEqual([...CRM_TABLES].sort());
  });
  // crm_proposal_items: o trigger BEFORE INSERT (0018:148) não enxerga a proposta de B e não dispara; o WITH CHECK dá 42501.
  it.each([...CRM_TABLES])('%s: leitura, escrita, cópia, sem contexto e system', async (table) => {
    await assertCompanyIsolation(env, table, seed.a, seed.b);
  });
});

describe('T-R10: logs do CRM imutáveis para o app', () => {
  it.each(['crm_activities', 'crm_meeting_events', 'crm_proposal_events', 'crm_proposal_commands'])('%s: UPDATE e DELETE da própria empresa afetam 0 linhas', async (table) => {
    const app = contextualClient(roleClientsOf(env.db).appClient);
    await runWithContext(companyContext(seed.a), async () => {
      expect(await app.unsafe(`update public."${table}" set company_id = company_id where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
      expect(await app.unsafe(`delete from public."${table}" where company_id = $1 returning 1`, [seed.a])).toHaveLength(0);
    });
    const [left] = await env.client.unsafe(`select count(*)::int as n from public."${table}" where company_id = $1`, [seed.a]);
    expect(left.n).toBeGreaterThan(0);
  });
});
