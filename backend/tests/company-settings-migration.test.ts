import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

// O journal começa em 0: antes da 0073 existem 73 migrações (0000 a 0072).
const migrationsBefore = 73;
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let oneOff: string, bothOn: string, noRow: string, bothOff: string;

beforeAll(async () => {
  env = await createTestDatabase('company_settings_mig');
  await env.migrate(migrationsBefore);
  [oneOff, bothOn, noRow, bothOff] = (await Promise.all(['A', 'B', 'C', 'D'].map(name => seedCompany(env.db, name)))).map(seed => seed.companyId);
  // SQL explícito: o schema.ts atual não tem mais as colunas antigas.
  await env.db.execute(sql`INSERT INTO crm_settings (company_id, qualify_opportunity_on_meeting, win_opportunity_on_proposal_conversion) VALUES
    (${oneOff}, false, true), (${bothOn}, true, true), (${bothOff}, false, false)`);
  await env.migrate(1);
});
afterAll(async () => { await env?.drop(); });

describe('migração 0073: company_settings (Spec D4)', () => {
  it('regra E: qualquer flag antiga desligada desliga a automação; as outras empresas ficam sem linha', async () => {
    const rows = await env.db.execute<{ company_id: string; crm_status_automation: boolean }>(sql`SELECT company_id, crm_status_automation FROM company_settings ORDER BY company_id`);
    const byCompany = new Map(rows.map(row => [row.company_id, row.crm_status_automation]));
    expect(byCompany.get(oneOff)).toBe(false);
    expect(byCompany.get(bothOff)).toBe(false);
    expect(byCompany.has(bothOn)).toBe(false);
    expect(byCompany.has(noRow)).toBe(false);
  });
  it('remove as colunas antigas de crm_settings', async () => {
    const columns = await env.db.execute<{ column_name: string }>(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'crm_settings'`);
    expect(columns.map(c => c.column_name)).not.toEqual(expect.arrayContaining(['qualify_opportunity_on_meeting']));
    expect(columns.map(c => c.column_name)).not.toEqual(expect.arrayContaining(['win_opportunity_on_proposal_conversion']));
  });
  it('eventos existentes ficam com cancel_sale = false e sem efeito', async () => {
    const columns = await env.db.execute<{ column_name: string; column_default: string | null; is_nullable: string }>(sql`SELECT column_name, column_default, is_nullable FROM information_schema.columns WHERE table_name = 'nfse_document_events' AND column_name IN ('cancel_sale','sale_effect','sale_effect_at') ORDER BY column_name`);
    expect(columns).toEqual([
      { column_name: 'cancel_sale', column_default: 'false', is_nullable: 'NO' },
      { column_name: 'sale_effect', column_default: null, is_nullable: 'YES' },
      { column_name: 'sale_effect_at', column_default: null, is_nullable: 'YES' },
    ]);
  });
});
