import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSaleSchema, updateConfirmedSaleSchema } from '../src/sales/sales.schemas.js';
import { createIsolatedDatabase, createWorld, salesService, setMeEpp, type TestDb } from './nfse-fixtures.js';
import { asCompany } from './rls/context-kit.js';

// Editar uma venda confirmada sem mudar os itens preserva os ids (e a reserva legada), mesmo com a estimativa de retenção no detalhe.
let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('sale_keep_items')));
afterAll(async () => drop());

async function setup() {
  const world = await createWorld(db);
  await setMeEpp(db, world, '6.00');
  const sales = salesService(db);
  const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
  const draft = await asOwner(() => sales.create(world.actor, randomUUID(), createSaleSchema.parse({ customerId: world.customer.id, soldOn: '2026-12-01',
    items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '1000.00', discountAmount: '0.00' }],
    installments: [{ paymentMethod: 'PIX', amount: '1000.00', dueOn: '2027-12-05' }] }), 'test:keep-create'));
  await asOwner(() => sales.confirm(world.actor, draft.id, { expectedVersion: draft.version, initialReceipts: [] }, 'test:keep-confirm'));
  const sale = await asOwner(() => sales.get(world.company, draft.id));
  const edit = (notes: string) => asOwner(() => sales.updateConfirmed(world.actor, sale.id, updateConfirmedSaleSchema.parse({
    customerId: sale.customerId, soldOn: '2026-12-01', expectedVersion: sale.version, notes,
    items: [{ id: sale.items[0].id, serviceId: sale.items[0].serviceId, quantity: '1.0000', unitPrice: '1000.00', discountAmount: '0.00' }],
    installments: sale.installments.map(part => ({ id: part.id, paymentMethod: part.paymentMethod, amount: '1000.00', dueOn: part.dueOn })),
  }), 'test:keep-edit'));
  return { sale, edit };
}

describe('keepItems (edição de venda confirmada)', () => {
  it('editar só a observação mantém o id do item', async () => {
    const { sale, edit } = await setup();
    const after = await edit('só a observação');
    expect(after.items[0].id).toBe(sale.items[0].id);
  });

  it('editar só a observação mantém a reserva legada do item', async () => {
    const { sale, edit } = await setup();
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00' }).where(eq(s.saleItems.id, sale.items[0].id));
    const after = await edit('outra observação');
    expect(after.items[0]).toMatchObject({ id: sale.items[0].id, legacySimplesTotalTaxPercent: '5.00' });
  });
});
