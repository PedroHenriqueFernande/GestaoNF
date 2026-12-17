import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { violatedConstraint } from '../src/common/validate.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, type TestDb } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>; let itemId: string;
beforeAll(async () => {
  ({ db, drop } = await createIsolatedDatabase('simples_legacy_mig'));
  const world = await createWorld(db);
  const sale = await createConfirmedSale(db, world);
  [{ id: itemId }] = await db.execute<{ id: string }>(sql`SELECT id FROM sale_items WHERE sale_id = ${sale.id}`);
});
afterAll(async () => drop());

const failure = (query: PromiseLike<unknown>) => Promise.resolve(query).then(() => null, (error: unknown) => violatedConstraint(error));

describe('migration 0097: reserva legada da alíquota do Simples no item (Spec Anexo IV D9, seção 6)', () => {
  it('a coluna existe, numeric(4,2), nula e sem default', async () => {
    const [column] = await db.execute<{ numeric_precision: number; numeric_scale: number; is_nullable: string; column_default: string | null }>(
      sql`SELECT numeric_precision, numeric_scale, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'sale_items' AND column_name = 'legacy_simples_total_tax_percent'`);
    expect(column).toEqual({ numeric_precision: 4, numeric_scale: 2, is_nullable: 'YES', column_default: null });
    const [item] = await db.execute<{ legacy_simples_total_tax_percent: string | null }>(sql`SELECT legacy_simples_total_tax_percent FROM sale_items WHERE id = ${itemId}`);
    expect(item.legacy_simples_total_tax_percent).toBeNull();
  });
  it('sale_items_legacy_simples_total_tax_chk recusa 0 e 33.01 e aceita null e 33', async () => {
    const set = (value: string | null) => db.execute(sql`UPDATE sale_items SET legacy_simples_total_tax_percent = ${value}::numeric WHERE id = ${itemId}`);
    expect(await failure(set('0'))).toBe('sale_items_legacy_simples_total_tax_chk');
    expect(await failure(set('33.01'))).toBe('sale_items_legacy_simples_total_tax_chk');
    expect(await failure(set('33'))).toBeNull();
    expect(await failure(set(null))).toBeNull();
  });
  it('o journal acrescenta a 0097 como idx 95, sem pular numeração', async () => {
    const { readFileSync } = await import('node:fs');
    const journal = JSON.parse(readFileSync(new URL('../database/drizzle/meta/_journal.json', import.meta.url), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.at(-1)).toMatchObject({ idx: 95, tag: '0097_simples_tax_legacy_item' });
    expect(journal.entries.map(entry => entry.idx)).toEqual(journal.entries.map((_, index) => index));
  });
});
