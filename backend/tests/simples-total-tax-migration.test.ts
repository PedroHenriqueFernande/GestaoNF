import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { violatedConstraint } from '../src/common/validate.js';
import { createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

// O journal começa em 0: antes da 0074 existem 74 migrações (0000 a 0073).
const migrationsBefore = 74;
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let profileId: string;
let pisOnlyRevision: string;

beforeAll(async () => {
  env = await createTestDatabase('simples_tax_mig');
  await env.migrate(migrationsBefore);
  seed = await seedCompany(env.db, 'Empresa A');
  // SQL explícito: o schema.ts atual não tem mais as colunas de PIS, COFINS, CSLL e IR.
  [{ id: profileId }] = await env.db.execute<{ id: string }>(sql`INSERT INTO nfse_tax_profiles (company_id, name, scope, created_by_user_id)
    VALUES (${seed.companyId}, 'Regra antiga', 'COMPANY', ${seed.ownerId}) RETURNING id`);
  [{ id: pisOnlyRevision }] = await env.db.execute<{ id: string }>(sql`INSERT INTO nfse_tax_profile_revisions (company_id, profile_id, revision, effective_from, pis_rate_percent, created_by_user_id)
    VALUES (${seed.companyId}, ${profileId}, 1, '2025-01-01', 0.65, ${seed.ownerId}) RETURNING id`);
  await env.migrate(1);
});
afterAll(async () => { await env?.drop(); });

const failure = (query: Promise<unknown>) => query.then(() => null, (error: unknown) => violatedConstraint(error));

describe('migração 0074 (Spec Alíquota 8.1)', () => {
  it('remove as colunas de PIS, COFINS, CSLL e IR e mantém INSS', async () => {
    const columns = (await env.db.execute<{ column_name: string }>(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'nfse_tax_profile_revisions'`)).map(c => c.column_name);
    for (const removed of ['pis_rate_percent', 'cofins_rate_percent', 'csll_rate_percent', 'ir_rate_percent']) expect(columns).not.toContain(removed);
    expect(columns).toEqual(expect.arrayContaining(['iss_rate_percent', 'inss_rate_percent', 'iss_withholding_suggestion']));
  });
  it('a revisão que só tinha PIS continua existindo, sem sugestão (D28)', async () => {
    const [row] = await env.db.execute<{ iss_rate_percent: string | null; inss_rate_percent: string | null }>(sql`SELECT iss_rate_percent, inss_rate_percent FROM nfse_tax_profile_revisions WHERE id = ${pisOnlyRevision}`);
    expect(row).toEqual({ iss_rate_percent: null, inss_rate_percent: null });
  });
  it('nfse_tax_revisions_inss_chk recusa INSS de 100,01 e aceita 100 (D27)', async () => {
    const insert = (revision: number, inss: string) => env.db.execute(sql`INSERT INTO nfse_tax_profile_revisions (company_id, profile_id, revision, effective_from, inss_rate_percent, created_by_user_id)
      VALUES (${seed.companyId}, ${profileId}, ${revision}, ${`2025-0${revision}-01`}, ${inss}::numeric, ${seed.ownerId})`);
    expect(await failure(insert(2, '100.01'))).toBe('nfse_tax_revisions_inss_chk');
    expect(await failure(insert(3, '100'))).toBeNull();
    const checks = (await env.db.execute<{ conname: string }>(sql`SELECT conname FROM pg_constraint WHERE conname LIKE 'nfse_tax_revisions_%_chk'`)).map(c => c.conname);
    expect(checks).not.toContain('nfse_tax_revisions_rates_chk');
  });
  it('companies.simples_total_tax_percent: numeric(4,2), nula, maior que 0 e até 33 (D3)', async () => {
    const set = (value: string | null) => env.db.execute(sql`UPDATE companies SET simples_total_tax_percent = ${value}::numeric WHERE id = ${seed.companyId}`);
    expect(await failure(set('0'))).toBe('companies_simples_total_tax_chk');
    expect(await failure(set('33.01'))).toBe('companies_simples_total_tax_chk');
    expect(await failure(set('33'))).toBeNull();
    expect(await failure(set(null))).toBeNull();
    const [column] = await env.db.execute<{ numeric_precision: number; numeric_scale: number; is_nullable: string }>(sql`SELECT numeric_precision, numeric_scale, is_nullable FROM information_schema.columns WHERE table_name = 'companies' AND column_name = 'simples_total_tax_percent'`);
    expect(column).toEqual({ numeric_precision: 4, numeric_scale: 2, is_nullable: 'YES' });
  });
});
