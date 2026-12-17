import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountsService } from '../src/accounts/accounts.service.js';
import { CompaniesService } from '../src/companies/companies.service.js';
import { createCompanySchema, updateCompanySchema } from '../src/companies/companies.schemas.js';
import { addTaxRevisionSchema, createTaxProfileSchema } from '../src/fiscal/fiscal.schemas.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { SIMPLES_TOTAL_TAX_REQUIRED_MESSAGE, SIMPLES_TOTAL_TAX_SALE_MESSAGE } from '../src/fiscal/simples-regime.js';
import { updateConfirmedSaleSchema } from '../src/sales/sales.schemas.js';
import { adminContextDatabaseOf, appDatabaseOf, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { makeCnpj } from './helpers/billing-seed.js';
import { createConfirmedSale, createIsolatedDatabase, createWorld, fiscalServices, salesService, setMeEpp, type TestDb, type World } from './nfse-fixtures.js';
import { asCompany, asUser } from './rls/context-kit.js';

// Spec Anexo IV D9 e RN12: a Alíquota do Simples (tributos aproximados) mora só no controle tributário.
let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('simples_control_only')));
afterAll(async () => drop());

const REVISION = { effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: null, simplesTotalTaxPercent: null, notes: null };
const profileInput = (revision: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  createTaxProfileSchema.parse({ name: `Controle ${randomUUID().slice(0, 6)}`, scope: 'COMPANY', serviceId: null, municipalityIbgeCode: null, isDefault: true, ...extra, revision: { ...REVISION, ...revision } });
const fiscalOf = () => new FiscalService(adminContextDatabaseOf(db));
const meEppWorld = async () => { const world = await createWorld(db); await setMeEpp(db, world, null); return world; };
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(BadRequestException);
  return (error as BadRequestException).getResponse() as { message: string; errors: Array<{ path: string; message: string }> };
};

describe('revisão do controle: obrigatória para ME/EPP (RN12, Spec §7)', () => {
  it('ME/EPP sem a alíquota na criação do controle e na revisão nova: 400 no campo', async () => {
    const world = await meEppWorld();
    const created = await refusal(fiscalOf().createTaxProfile(world.company, world.owner, profileInput()));
    expect(created.errors[0]).toEqual({ path: 'revision.simplesTotalTaxPercent', message: 'Informe a Alíquota do Simples Nacional (tributos aproximados). Ela é obrigatória para ME/EPP.' });
    expect(SIMPLES_TOTAL_TAX_REQUIRED_MESSAGE).toBe(created.errors[0].message);
    expect(await db.select().from(s.nfseTaxProfiles).where(eq(s.nfseTaxProfiles.companyId, world.company))).toHaveLength(0);

    const profile = await fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6,50' }));
    expect(profile.revisions[0].simplesTotalTaxPercent).toBe('6.50');
    const revised = await refusal(fiscalOf().addTaxRevision(world.company, world.owner, profile.id, addTaxRevisionSchema.parse({ ...REVISION, effectiveFrom: '2027-01-01', expectedVersion: profile.version })));
    expect(revised.errors[0]).toEqual({ path: 'simplesTotalTaxPercent', message: 'Informe a Alíquota do Simples Nacional (tributos aproximados). Ela é obrigatória para ME/EPP.' });
    const ok = await fiscalOf().addTaxRevision(world.company, world.owner, profile.id, addTaxRevisionSchema.parse({ ...REVISION, effectiveFrom: '2027-01-01', simplesTotalTaxPercent: '7', expectedVersion: profile.version }));
    expect(ok.revisions.map(revision => revision.simplesTotalTaxPercent).sort()).toEqual(['6.50', '7.00']);
  });

  it('MEI grava null, mesmo com a alíquota enviada, e a alíquota sozinha não é sugestão', async () => {
    const world = await createWorld(db); // MEI
    const profile = await fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6,50', issRatePercent: '2' }));
    expect(profile.revisions[0]).toMatchObject({ simplesTotalTaxPercent: null, issRatePercent: '2.0000' });
    const revised = await fiscalOf().addTaxRevision(world.company, world.owner, profile.id, addTaxRevisionSchema.parse({ ...REVISION, effectiveFrom: '2027-01-01', simplesTotalTaxPercent: '8', expectedVersion: profile.version }));
    expect(revised.revisions.find(revision => revision.effectiveFrom === '2027-01-01')?.simplesTotalTaxPercent).toBeNull();
    const only = await refusal(fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6,50', issRatePercent: null }, { isDefault: false })));
    expect(only.errors[0].message).toBe('Informe ao menos uma sugestão tributária');
  });
});

describe('prévia: precedência sem a empresa (RN12, Spec §8)', () => {
  const build = (world: World, saleId: string) => fiscalServices(db, world).previews.build(world.company, saleId, {});

  it('venda sem controle: TOTAL_TAX_REQUIRED no item da venda, mesmo com a alíquota antiga na empresa', async () => {
    const world = await meEppWorld();
    await db.update(s.companies).set({ simplesTotalTaxPercent: '6.00' }).where(eq(s.companies.id, world.company));
    const snapshot = await build(world, (await createConfirmedSale(db, world)).id);
    expect(snapshot.simplesTotalTaxPercent).toBeNull();
    expect(snapshot.issues).toContainEqual({ code: 'TOTAL_TAX_REQUIRED', message: SIMPLES_TOTAL_TAX_SALE_MESSAGE, field: 'items', target: 'sale', severity: 'ERROR' });
    expect(SIMPLES_TOTAL_TAX_SALE_MESSAGE).toBe('Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados). Cadastre em Fiscal › Controle de tributação.');
  });

  it('controle com 4,00 resolvido na venda: usa 4.00 e não aponta a falta', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '4.00');
    const snapshot = await build(world, (await createConfirmedSale(db, world)).id);
    expect(snapshot.simplesTotalTaxPercent).toBe('4.00');
    expect(snapshot.issues.map(issue => issue.code)).not.toContain('TOTAL_TAX_REQUIRED');
  });

  it('item com a reserva legada e controle sem alíquota: usa a reserva', async () => {
    const world = await meEppWorld();
    const sale = await createConfirmedSale(db, world);
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00' }).where(eq(s.saleItems.saleId, sale.id));
    expect((await build(world, sale.id)).simplesTotalTaxPercent).toBe('5.00');
  });
});

describe('reserva legada na edição da venda (Spec §6)', () => {
  async function confirmedWithReserve() {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sales = salesService(db);
    const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
    const sale = await createConfirmedSale(db, world);
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00', taxProfileRevisionId: null, taxSnapshot: null }).where(eq(s.saleItems.saleId, sale.id));
    const reserveOf = async (saleId: string) => (await db.select({ reserve: s.saleItems.legacySimplesTotalTaxPercent }).from(s.saleItems).where(eq(s.saleItems.saleId, saleId))).map(row => row.reserve);
    const edit = async (item: Record<string, unknown>) => {
      const current = await asOwner(() => sales.get(world.company, sale.id));
      return asOwner(() => sales.updateConfirmed(world.actor, sale.id, updateConfirmedSaleSchema.parse({
        customerId: current.customerId, soldOn: '2026-12-01', expectedVersion: current.version,
        items: [{ id: current.items[0].id, serviceId: current.items[0].serviceId, quantity: '1.0000', unitPrice: current.items[0].unitPrice, discountAmount: '0.00', ...item }],
        installments: current.installments.map(part => ({ id: part.id, paymentMethod: part.paymentMethod, amount: part.amount, dueOn: part.dueOn })),
      }), 'test:simples-reserve'));
    };
    return { world, sale, reserveOf, edit };
  }

  it('a edição pelo id do item, sem trocar o controle, mantém a reserva', async () => {
    const t = await confirmedWithReserve();
    await t.edit({});
    expect(await t.reserveOf(t.sale.id)).toEqual(['5.00']);
  });

  it('trocar o controle (um id ou null) apaga a reserva', async () => {
    const withNull = await confirmedWithReserve();
    await withNull.edit({ taxProfileId: null });
    expect(await withNull.reserveOf(withNull.sale.id)).toEqual([null]);
    const withProfile = await confirmedWithReserve();
    const [profile] = await db.select().from(s.nfseTaxProfiles).where(eq(s.nfseTaxProfiles.companyId, withProfile.world.company));
    await withProfile.edit({ taxProfileId: profile.id });
    expect(await withProfile.reserveOf(withProfile.sale.id)).toEqual([null]);
  });

  it('venda nova nunca nasce com reserva; o rascunho regravado fica sem', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world); // setMeEpp já tinha rodado: o item nasce sem reserva
    expect((await db.select().from(s.saleItems).where(eq(s.saleItems.saleId, sale.id))).map(item => item.legacySimplesTotalTaxPercent)).toEqual([null]);
    const sales = salesService(db);
    const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(world.company, world.owner, fn);
    const input = (line: Record<string, unknown> = {}) => ({ customerId: world.customer.id, soldOn: '2026-12-01',
      items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '100.00', discountAmount: '0.00', ...line }], installments: [{ paymentMethod: 'PIX' as const, amount: '100.00', dueOn: '2027-12-05' }] });
    const draft = await asOwner(() => sales.create(world.actor, randomUUID(), input() as never, 'test:simples-draft'));
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00' }).where(eq(s.saleItems.saleId, draft.id));
    await asOwner(() => sales.update(world.actor, draft.id, { ...input({ id: undefined }), expectedVersion: draft.version } as never, 'test:simples-draft-update'));
    expect((await db.select().from(s.saleItems).where(eq(s.saleItems.saleId, draft.id))).map(item => item.legacySimplesTotalTaxPercent)).toEqual([null]);
  });
});

describe('cadastro da empresa descarta a chave (Spec §6, transição)', () => {
  it('PATCH com a chave e outro campo muda só o outro; PATCH só com a chave não muda nada', async () => {
    const world = await createWorld(db);
    await db.update(s.companies).set({ simplesNationalOption: '3', simplesTotalTaxPercent: '6.00' }).where(eq(s.companies.id, world.company));
    const service = new CompaniesService(adminContextDatabaseOf(db), undefined as never);
    const column = async () => (await db.select().from(s.companies).where(eq(s.companies.id, world.company)))[0];
    const mixed = await service.update(world.company, world.owner, updateCompanySchema.parse({ simplesTotalTaxPercent: '7,00', phone: '(21) 98888-7777' }));
    expect(mixed.phone).toBe('(21) 98888-7777');
    expect((await column()).simplesTotalTaxPercent).toBe('6.00');
    await service.update(world.company, world.owner, updateCompanySchema.parse({ simplesTotalTaxPercent: '7,00' }));
    expect((await column()).simplesTotalTaxPercent).toBe('6.00');
    expect((await service.get(world.company, world.owner)).simplesTotalTaxPercent).toBe('6.00'); // o GET continua devolvendo o valor guardado
  });
});

describe('prontidão: Alíquota do Simples no controle (Spec §8)', () => {
  const totalTax = async (world: World) => (await fiscalServices(db, world).readiness.check(world.company, world.owner)).checks.find(check => check.code === 'TOTAL_TAX');
  const label = 'Alíquota do Simples Nacional';

  it('ERROR sem nenhum controle com alíquota (inclusive revisão só futura ou controle inativo)', async () => {
    const world = await meEppWorld();
    const message = 'Cadastre a Alíquota do Simples Nacional (tributos aproximados) num controle tributário, em Fiscal › Controle de tributação.';
    expect(await totalTax(world)).toEqual({ code: 'TOTAL_TAX', label, status: 'ERROR', message });
    await fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6', effectiveFrom: '2099-01-01' }));
    expect(await totalTax(world)).toMatchObject({ status: 'ERROR', message });
    const [only] = await db.select().from(s.nfseTaxProfiles).where(eq(s.nfseTaxProfiles.companyId, world.company));
    await db.update(s.nfseTaxProfileRevisions).set({ effectiveFrom: '2026-01-01' }).where(eq(s.nfseTaxProfileRevisions.profileId, only.id));
    await db.update(s.nfseTaxProfiles).set({ status: 'INACTIVE', isDefault: false }).where(eq(s.nfseTaxProfiles.id, only.id));
    expect(await totalTax(world)).toMatchObject({ status: 'ERROR', message });
  });

  it('WARNING com controle só de serviço (ou não padrão) que tem a alíquota', async () => {
    const world = await meEppWorld();
    await fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6' }, { scope: 'SERVICE', serviceId: world.service.id }));
    expect(await totalTax(world)).toEqual({ code: 'TOTAL_TAX', label, status: 'WARNING',
      message: 'Nenhum controle padrão da empresa inteira tem a Alíquota do Simples Nacional. Vendas sem um controle com a alíquota não poderão ser emitidas. Confira em Fiscal › Controle de tributação.' });
  });

  it('OK com o controle padrão da empresa inteira com alíquota vigente; MEI não tem o item', async () => {
    const world = await meEppWorld();
    await fiscalOf().createTaxProfile(world.company, world.owner, profileInput({ simplesTotalTaxPercent: '6' }));
    expect(await totalTax(world)).toEqual({ code: 'TOTAL_TAX', label, status: 'OK', message: 'Cadastrada no controle padrão da empresa inteira: 6,00%.' });
    expect(await totalTax(await createWorld(db))).toBeUndefined();
  });
});

describe('POST de empresa com a chave (Spec §6, transição)', () => {
  it('cria a empresa sem gravar a alíquota', async () => {
    const env = await createTestDatabase('simples_control_company');
    try {
      await env.migrate();
      const own = await seedCompany(env.db, 'Titular');
      const accounts = new AccountsService(appDatabaseOf(env.db));
      const companies = new CompaniesService(appDatabaseOf(env.db), accounts);
      const created = await asUser(own.ownerId, () => companies.create(own.ownerId, createCompanySchema.parse({ tradeName: 'Nova', accountId: own.accountId, taxId: makeCnpj(811), simplesNationalOption: '3', simplesTotalTaxPercent: '7,00' })));
      expect(created.simplesTotalTaxPercent).toBeNull();
      const [row] = await env.db.select().from(s.companies).where(eq(s.companies.id, created.id));
      expect(row.simplesTotalTaxPercent).toBeNull();
    } finally { await env.drop(); }
  }, 90_000);
});
