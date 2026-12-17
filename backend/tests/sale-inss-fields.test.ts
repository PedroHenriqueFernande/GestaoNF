import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applySalePatch } from '../src/assistant/tools/sale-patch.js';
import { createSaleSchema, updateConfirmedSaleSchema, updateSaleSchema } from '../src/sales/sales.schemas.js';
import { createIsolatedDatabase, createWorld, salesService, setMeEpp, type TestDb, type World } from './nfse-fixtures.js';
import { asCompany } from './rls/context-kit.js';

// Campos de INSS no item da venda e estimativa no detalhe (Spec Anexo IV RN13, RN14, §7). Dinheiro calculado só no servidor.
let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('sale_inss_fields')));
afterAll(async () => drop());

const MESSAGE_ANNEX = 'A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14).';
const MESSAGE_SUM = 'Materiais e equipamentos não podem passar do valor do serviço.';

async function setup() {
  const world = await createWorld(db);
  await setMeEpp(db, world, '6.00');
  const [annexIv] = await db.insert(s.services).values({ companyId: world.company, name: 'Vigilância', nationalTaxCode: '110201', simplesActivityCode: '14' }).returning();
  const [annexIii] = await db.insert(s.services).values({ companyId: world.company, name: 'Consultoria geral', nationalTaxCode: '170101', simplesActivityCode: '07' }).returning();
  const sales = salesService(db);
  const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
  const draftInput = (serviceId: string, extra: Record<string, unknown> = {}, unitPrice = '1000.00') => ({
    customerId: world.customer.id, soldOn: '2026-12-01',
    items: [{ serviceId, quantity: '1.0000', unitPrice, discountAmount: '0.00', ...extra }],
    installments: [{ paymentMethod: 'PIX' as const, amount: unitPrice, dueOn: '2027-12-05' }],
  });
  const create = (serviceId: string, extra: Record<string, unknown> = {}, unitPrice = '1000.00') =>
    asOwner(() => sales.create(world.actor, randomUUID(), createSaleSchema.parse(draftInput(serviceId, extra, unitPrice)), 'test:inss-create'));
  const detail = (id: string) => asOwner(() => sales.get(world.company, id));
  async function confirmed(serviceId: string, extra: Record<string, unknown> = {}, unitPrice = '1000.00') {
    const draft = await create(serviceId, extra, unitPrice);
    await asOwner(() => sales.confirm(world.actor, draft.id, { expectedVersion: draft.version, initialReceipts: [] }, 'test:inss-confirm'));
    return detail(draft.id);
  }
  /** Edição de venda confirmada com os mesmos itens (por id) e parcelas; `item` acrescenta ou troca campos do item. */
  function edit(sale: Awaited<ReturnType<typeof detail>>, item: Record<string, unknown> = {}, unitPrice = sale.items[0].unitPrice) {
    return asOwner(() => sales.updateConfirmed(world.actor, sale.id, updateConfirmedSaleSchema.parse({
      customerId: sale.customerId, soldOn: '2026-12-01', expectedVersion: sale.version,
      items: [{ id: sale.items[0].id, serviceId: sale.items[0].serviceId, quantity: '1.0000', unitPrice, discountAmount: '0.00', ...item }],
      installments: sale.installments.map(part => ({ id: part.id, paymentMethod: part.paymentMethod, amount: unitPrice, dueOn: part.dueOn })),
    }), 'test:inss-edit'));
  }
  return { world, annexIv, annexIii, create, detail, confirmed, edit, asOwner, sales };
}
const full = { inssRatePercent: '3.5', inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssHospitalCleaning: true, inssContractItemized: true };
const rejected = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(BadRequestException);
  expect((error as BadRequestException).message).toBe(message);
};

describe('gravação dos campos de INSS (RN13, RN14)', () => {
  it('categoria 14: grava os cinco campos', async () => {
    const t = await setup();
    const sale = await t.create(t.annexIv.id, full);
    expect(sale.items[0]).toMatchObject({ inssRatePercentOverride: '3.5000', inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssHospitalCleaning: true, inssContractItemized: true });
  });
  it('sem enviar os campos, o padrão é sem override, zeros e falso', async () => {
    const t = await setup();
    const sale = await t.create(t.annexIv.id);
    expect(sale.items[0]).toMatchObject({ inssRatePercentOverride: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false });
  });
  it('RN14: a edição sem os campos preserva; null no percentual volta a usar o controle; valores enviados trocam', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id, full);
    const kept = await t.edit(sale);
    expect(kept.items[0]).toMatchObject({ inssRatePercentOverride: '3.5000', inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssHospitalCleaning: true, inssContractItemized: true });
    const reset = await t.edit(kept, { inssRatePercent: null });
    expect(reset.items[0]).toMatchObject({ inssRatePercentOverride: null, inssMaterialsAmount: '100.00', inssContractItemized: true });
    const changed = await t.edit(reset, { inssMaterialsAmount: '10.00', inssContractItemized: false });
    expect(changed.items[0]).toMatchObject({ inssMaterialsAmount: '10.00', inssContractItemized: false, inssEquipmentAmount: '50.00' });
  });
  it('categoria 07 com percentual, descontos ou discriminação marcada: 400 com a mensagem da RN13', async () => {
    const t = await setup();
    await rejected(t.create(t.annexIii.id, { inssRatePercent: '11' }), MESSAGE_ANNEX);
    await rejected(t.create(t.annexIii.id, { inssMaterialsAmount: '10.00' }), MESSAGE_ANNEX);
    await rejected(t.create(t.annexIii.id, { inssContractItemized: true }), MESSAGE_ANNEX);
    await rejected(t.create(t.annexIii.id, { inssHospitalCleaning: true }), MESSAGE_ANNEX);
  });
  it('categoria 07 só com valores no padrão é aceita (desvio 4)', async () => {
    const t = await setup();
    const sale = await t.create(t.annexIii.id, { inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssRatePercent: null, inssHospitalCleaning: false, inssContractItemized: false });
    expect(sale.items[0]).toMatchObject({ inssRatePercentOverride: null, inssMaterialsAmount: '0.00' });
  });
  it('RN13 só olha o que veio: um override preservado não trava o salvamento se a categoria do serviço mudar depois (desvio 3)', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id, { inssRatePercent: '3.5' });
    await db.update(s.services).set({ simplesActivityCode: '07' }).where(eq(s.services.id, t.annexIv.id));
    const saved = await t.edit(sale, { description: 'Ajuste' });
    expect(saved.items[0].inssRatePercentOverride).toBe('3.5000');
  });
  it('materiais mais equipamentos acima do total do item: 400 antes do CHECK do banco', async () => {
    const t = await setup();
    await rejected(t.create(t.annexIv.id, { inssMaterialsAmount: '600.00', inssEquipmentAmount: '400.01' }), MESSAGE_SUM);
    const sale = await t.create(t.annexIv.id, { inssMaterialsAmount: '600.00', inssEquipmentAmount: '400.00' });
    expect(sale.items[0].inssMaterialsAmount).toBe('600.00');
  });
  it('RN13 também vale quando o total do item cai numa edição e as deduções preservadas passam do novo total', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id, { inssMaterialsAmount: '600.00', inssEquipmentAmount: '300.00' });
    await rejected(t.edit(sale, {}, '800.00'), MESSAGE_SUM);
    const reduced = await t.edit(sale, { inssMaterialsAmount: '300.00' }, '800.00');
    expect(reduced.items[0]).toMatchObject({ inssMaterialsAmount: '300.00', totalAmount: '800.00' });
  });
  it('percentual acima de 11 ou com mais de 4 casas é recusado pelo schema', () => {
    const parse = (inssRatePercent: string) => createSaleSchema.safeParse({ customerId: randomUUID(), items: [{ serviceId: randomUUID(), quantity: '1.0000', unitPrice: '10.00', inssRatePercent }] }).success;
    expect(parse('11.0001')).toBe(false);
    expect(parse('12')).toBe(false);
    expect(parse('3.12345')).toBe(false);
    expect(parse('-1')).toBe(false);
    expect(parse('0')).toBe(true);
    expect(parse('11')).toBe(true);
    expect(parse('11.0000')).toBe(true);
  });
});

describe('estimativa no detalhe (Spec §7)', () => {
  async function withControl(t: Awaited<ReturnType<typeof setup>>, snapshot: NonNullable<(typeof s.saleItems.$inferInsert)['taxSnapshot']>, extra: Record<string, unknown> = {}) {
    await db.update(s.customers).set({ kind: 'PJ', taxId: '11222333000181', street: 'Rua A', number: '1', district: 'Centro', postalCode: '20000000', cityIbgeCode: '3304557' }).where(eq(s.customers.id, t.world.customer.id));
    const sale = await t.confirmed(t.annexIv.id, extra);
    await db.update(s.saleItems).set({ taxSnapshot: snapshot }).where(eq(s.saleItems.saleId, sale.id));
    return t.detail(sale.id);
  }
  const control = { profileName: 'Vigilância', effectiveFrom: '2026-01-01', issRatePercent: '2.5000', inssRatePercent: '11.0000', issWithholdingSuggestion: true };
  it('ISS 2,50 retido e INSS 11 com materiais 100 e equipamentos 50 sobre 1.000,00', async () => {
    const t = await setup();
    const sale = await withControl(t, control, { inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssContractItemized: true });
    expect(sale.items[0].withholdingEstimate).toEqual({ inssAmount: '93.50', issAmount: '25.00', estimatedNet: '881.50' });
  });
  it('sem retenção, a estimativa é nula', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id);
    expect(sale.items[0].withholdingEstimate).toBeNull();
  });
  it('com achado da prévia (cliente PF), a estimativa é nula: a prévia explica', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id);
    await db.update(s.saleItems).set({ taxSnapshot: control }).where(eq(s.saleItems.saleId, sale.id));
    expect((await t.detail(sale.id)).items[0].withholdingEstimate).toBeNull();
  });
  it('MEI com retenção sugerida também fica sem estimativa', async () => {
    const t = await setup();
    await db.update(s.companies).set({ simplesNationalOption: '2' }).where(eq(s.companies.id, t.world.company));
    const sale = await withControl(t, control);
    expect(sale.items[0].withholdingEstimate).toBeNull();
  });
});

describe('RN14 no rascunho: o Nero reenvia os campos de INSS guardados', () => {
  const stored = (item: { inssRatePercentOverride: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean }) =>
    [item.inssRatePercentOverride, item.inssMaterialsAmount, item.inssEquipmentAmount, item.inssHospitalCleaning, item.inssContractItemized];
  /** Como o Nero edita: lê o pedido, monta a entrada completa pelo `applySalePatch` e salva o rascunho. */
  async function neroPatch(t: Awaited<ReturnType<typeof setup>>, id: string, itens: Record<string, unknown>) {
    const before = await t.detail(id);
    const patch = applySalePatch(before, { numero_pedido: before.orderCode, itens } as never);
    return t.asOwner(() => t.sales.update(t.world.actor, id, updateSaleSchema.parse({ ...patch.input, expectedVersion: before.version }), 'test:nero-patch'));
  }
  it('alterar a descrição e depois a quantidade não perde override 0, materiais nem a caixa marcada', async () => {
    const t = await setup();
    const draft = await t.create(t.annexIv.id, { inssRatePercent: '0', inssMaterialsAmount: '100.00', inssContractItemized: true });
    const expected = ['0.0000', '100.00', '0.00', false, true];
    expect(stored(draft.items[0])).toEqual(expected);
    const described = await neroPatch(t, draft.id, { alterar: [{ item: 1, descricao: 'Ajuste de texto' }] });
    expect(stored(described.items[0])).toEqual(expected);
    const requantified = await neroPatch(t, draft.id, { alterar: [{ item: 1, quantidade: '2' }] });
    expect(stored(requantified.items[0])).toEqual(expected);
    expect(requantified.items[0].quantity).toBe('2.0000');
  });
  it('item incluído pelo Nero fica com o padrão, e o item que já existia continua igual', async () => {
    const t = await setup();
    const draft = await t.create(t.annexIv.id, { inssRatePercent: '3.5', inssHospitalCleaning: true });
    const updated = await neroPatch(t, draft.id, { incluir: [{ servico_id: t.annexIv.id, quantidade: '1', valor_unitario: '10,00' }] });
    expect(stored(updated.items[0])).toEqual(['3.5000', '0.00', '0.00', true, false]);
    expect(stored(updated.items[1])).toEqual([null, '0.00', '0.00', false, false]);
  });
  it('serviço que deixou de ser da categoria 14 com override guardado: o Nero recebe o 400 da RN13', async () => {
    const t = await setup();
    const draft = await t.create(t.annexIv.id, { inssRatePercent: '3.5' });
    await db.update(s.services).set({ simplesActivityCode: '07' }).where(eq(s.services.id, t.annexIv.id));
    await rejected(neroPatch(t, draft.id, { alterar: [{ item: 1, descricao: 'Ajuste de texto' }] }), MESSAGE_ANNEX);
  });
});

describe('RN14 na venda confirmada: o Nero preserva os campos de INSS pelo id do item (D15, desvio 10)', () => {
  const stored = (item: { inssRatePercentOverride: string | null; inssMaterialsAmount: string; inssEquipmentAmount: string; inssHospitalCleaning: boolean; inssContractItemized: boolean }) =>
    [item.inssRatePercentOverride, item.inssMaterialsAmount, item.inssEquipmentAmount, item.inssHospitalCleaning, item.inssContractItemized];
  async function neroPatch(t: Awaited<ReturnType<typeof setup>>, id: string, itens: Record<string, unknown>, parcelas?: Record<string, unknown>) {
    const before = await t.detail(id);
    const patch = applySalePatch(before, { numero_pedido: before.orderCode, itens, ...(parcelas ? { parcelas } : {}) } as never);
    expect(patch.kind).toBe('CONFIRMED');
    return t.asOwner(() => t.sales.updateConfirmed(t.world.actor, id, updateConfirmedSaleSchema.parse({ ...patch.input, expectedVersion: before.version }), 'test:nero-confirmed-patch'));
  }
  it('o Nero altera a quantidade de um item da categoria 14 e os cinco campos de INSS continuam iguais', async () => {
    const t = await setup();
    const sale = await t.confirmed(t.annexIv.id, { inssRatePercent: '3.5', inssMaterialsAmount: '100.00', inssEquipmentAmount: '0.00', inssContractItemized: true }, '1000.00');
    const expected = ['3.5000', '100.00', '0.00', false, true];
    expect(stored(sale.items[0])).toEqual(expected);
    const requantified = await neroPatch(t, sale.id, { alterar: [{ item: 1, quantidade: '2', desconto: '0' }] }, { alterar: [{ parcela: 1, valor: '2000' }] });
    expect(requantified.items[0].quantity).toBe('2.0000');
    expect(stored(requantified.items[0])).toEqual(expected);
  });
});
