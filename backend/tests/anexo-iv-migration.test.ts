import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { violatedConstraint } from '../src/common/validate.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, type TestDb, type World } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>;
let world: World; let itemId: string; let profileId: string; let revisionNumber = 1;
beforeAll(async () => {
  ({ db, drop } = await createIsolatedDatabase('anexo_iv_mig'));
  world = await createWorld(db);
  const sale = await createConfirmedSale(db, world);
  [{ id: itemId }] = await db.execute<{ id: string }>(sql`SELECT id FROM sale_items WHERE sale_id = ${sale.id}`);
  [{ id: profileId }] = await db.execute<{ id: string }>(sql`INSERT INTO nfse_tax_profiles (company_id, name, scope, created_by_user_id)
    VALUES (${world.company}, 'Controle', 'COMPANY', ${world.owner}) RETURNING id`);
});
afterAll(async () => drop());

const failure = (query: PromiseLike<unknown>) => Promise.resolve(query).then(() => null, (error: unknown) => violatedConstraint(error));
const columnOf = async (table: string, column: string) => (await db.execute<{ numeric_precision: number | null; numeric_scale: number | null; is_nullable: string; column_default: string | null }>(
  sql`SELECT numeric_precision, numeric_scale, is_nullable, column_default FROM information_schema.columns WHERE table_name = ${table} AND column_name = ${column}`))[0];

describe('migration 0096 (Spec Anexo IV 6)', () => {
  it('cria as colunas com os tipos e os defaults', async () => {
    expect(await columnOf('nfse_tax_profile_revisions', 'simples_total_tax_percent')).toMatchObject({ numeric_precision: 5, numeric_scale: 2, is_nullable: 'YES' });
    expect(await columnOf('sale_items', 'inss_rate_percent_override')).toMatchObject({ numeric_precision: 7, numeric_scale: 4, is_nullable: 'YES' });
    expect(await columnOf('sale_items', 'inss_materials_amount')).toMatchObject({ numeric_precision: 15, numeric_scale: 2, is_nullable: 'NO' });
    expect(await columnOf('sale_items', 'inss_equipment_amount')).toMatchObject({ numeric_precision: 15, numeric_scale: 2, is_nullable: 'NO' });
    expect(await columnOf('sale_items', 'inss_hospital_cleaning')).toMatchObject({ is_nullable: 'NO', column_default: 'false' });
    expect(await columnOf('sale_items', 'inss_contract_itemized')).toMatchObject({ is_nullable: 'NO', column_default: 'false' });
    expect(await columnOf('companies', 'fator_r_annex')).toMatchObject({ is_nullable: 'YES' });
    const [item] = await db.execute<Record<string, unknown>>(sql`SELECT inss_rate_percent_override, inss_materials_amount, inss_equipment_amount, inss_hospital_cleaning, inss_contract_itemized FROM sale_items WHERE id = ${itemId}`);
    expect(item).toEqual({ inss_rate_percent_override: null, inss_materials_amount: '0.00', inss_equipment_amount: '0.00', inss_hospital_cleaning: false, inss_contract_itemized: false });
    const [company] = await db.execute<{ fator_r_annex: string | null }>(sql`SELECT fator_r_annex FROM companies WHERE id = ${world.company}`);
    expect(company.fator_r_annex).toBeNull();
  });

  it('revisão: simples_total_tax_percent recusa 0 e 33.01, aceita 33 e null', async () => {
    const insert = (value: string | null) => db.execute(sql`INSERT INTO nfse_tax_profile_revisions (company_id, profile_id, revision, effective_from, simples_total_tax_percent, created_by_user_id)
      VALUES (${world.company}, ${profileId}, ${revisionNumber}, ${`2026-01-${String(revisionNumber++).padStart(2, '0')}`}, ${value}::numeric, ${world.owner})`);
    expect(await failure(insert('0'))).toBe('nfse_tax_profile_revisions_simples_total_tax_chk');
    expect(await failure(insert('33.01'))).toBe('nfse_tax_profile_revisions_simples_total_tax_chk');
    expect(await failure(insert('33'))).toBeNull();
    expect(await failure(insert(null))).toBeNull();
  });

  it('item: override recusa -0.0001 e 11.0001, aceita 0, 11 e null', async () => {
    const set = (value: string | null) => db.execute(sql`UPDATE sale_items SET inss_rate_percent_override = ${value}::numeric WHERE id = ${itemId}`);
    expect(await failure(set('-0.0001'))).toBe('sale_items_inss_rate_chk');
    expect(await failure(set('11.0001'))).toBe('sale_items_inss_rate_chk');
    for (const ok of ['0', '11', null]) expect(await failure(set(ok))).toBeNull();
  });

  it('item: materiais + equipamentos recusa negativo e soma acima do total, aceita igual', async () => {
    const set = (materials: string, equipment: string) => db.execute(sql`UPDATE sale_items SET inss_materials_amount = ${materials}::numeric, inss_equipment_amount = ${equipment}::numeric WHERE id = ${itemId}`);
    expect(await failure(set('-0.01', '0'))).toBe('sale_items_inss_deductions_chk');
    expect(await failure(set('0', '-0.01'))).toBe('sale_items_inss_deductions_chk');
    expect(await failure(set('60.00', '40.01'))).toBe('sale_items_inss_deductions_chk');
    expect(await failure(set('60.00', '40.00'))).toBeNull(); // total do item: 100,00
  });

  it('empresa: fator_r_annex aceita III, V e null, recusa IV', async () => {
    const set = (value: string | null) => db.execute(sql`UPDATE companies SET fator_r_annex = ${value} WHERE id = ${world.company}`);
    expect(await failure(set('IV'))).toBe('companies_fator_r_annex_chk');
    for (const ok of ['III', 'V', null]) expect(await failure(set(ok))).toBeNull();
  });
});
