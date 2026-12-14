// backend/tests/rls/rls-pilot-policies.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/crm-test-env.js';
import { seedPilot } from './pilot-seed.js';
import { assertCompanyIsolation, protectedCompanyTables } from './policy-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let pilot: Awaited<ReturnType<typeof seedPilot>>;
beforeAll(async () => { env = await createTestDatabase('rls_pilot'); await env.migrate(); pilot = await seedPilot(env.db); });
afterAll(async () => { await env?.drop(); });

describe('kit de isolamento por empresa', () => {
  it('cobre exatamente o piloto desta Spec', () => {
    expect(protectedCompanyTables('00').sort()).toEqual(['customers', 'service_municipal_tax_codes', 'services']);
  });
  it.each(['customers', 'services', 'service_municipal_tax_codes'])('%s: leitura, escrita, cópia, sem contexto e system', async (table) => {
    await assertCompanyIsolation(env, table, pilot.a.companyId, pilot.b.companyId);
  });
});
