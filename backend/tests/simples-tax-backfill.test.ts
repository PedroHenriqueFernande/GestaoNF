import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { backfillSimplesTax } from '../src/services/simples-tax-backfill.js';
import { adminContextDatabaseOf, roleClientsOf } from './helpers/crm-test-env.js';
import { COMPETENCE, createConfirmedSale, createIsolatedDatabase, createWorld, type TestDb, type World } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('simples_backfill')));
afterAll(async () => drop());

const NOTE = 'Criado automaticamente com a alíquota do Simples que estava no cadastro da empresa.';
const AFTER_ALL_ITEMS = () => new Date(Date.now() + 60_000);
const SNAPSHOT_BASE = { profileName: 'Controle', effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: null };
const ZERO = { revisionsFilled: 0, profilesCreated: 0, itemsMarked: 0 };
type Result = Awaited<ReturnType<typeof backfillSimplesTax>>;
const countsOf = (result: Result, companyId: string) => {
  const entry = result.byCompany.find(item => item.companyId === companyId);
  return entry ? { revisionsFilled: entry.revisionsFilled, profilesCreated: entry.profilesCreated, itemsMarked: entry.itemsMarked } : ZERO;
};
const system = () => roleClientsOf(db).systemClient;

async function meEppWorld(percent: string | null, option = '3') {
  const world = await createWorld(db);
  await db.update(s.companies).set({ simplesNationalOption: option, simplesTaxationRegime: '1', simplesTotalTaxPercent: percent }).where(eq(s.companies.id, world.company));
  return world;
}
async function addProfile(world: World, values: { status?: string; isDefault?: boolean; revisions: Array<{ effectiveFrom: string; simples: string | null }> }) {
  const [profile] = await db.insert(s.nfseTaxProfiles).values({ companyId: world.company, name: `Controle ${randomUUID().slice(0, 6)}`, scope: 'COMPANY', status: values.status ?? 'ACTIVE', isDefault: values.isDefault ?? false, createdByUserId: world.owner }).returning();
  for (const [index, revision] of values.revisions.entries()) {
    await db.insert(s.nfseTaxProfileRevisions).values({ companyId: world.company, profileId: profile.id, revision: index + 1, effectiveFrom: revision.effectiveFrom, issRatePercent: '2.0000', simplesTotalTaxPercent: revision.simples, createdByUserId: world.owner });
  }
  return profile;
}
const revisionsOf = async (profileId: string) => (await db.select().from(s.nfseTaxProfileRevisions).where(eq(s.nfseTaxProfileRevisions.profileId, profileId)).orderBy(s.nfseTaxProfileRevisions.revision)).map(r => r.simplesTotalTaxPercent);
const profilesOf = (world: World) => db.select().from(s.nfseTaxProfiles).where(eq(s.nfseTaxProfiles.companyId, world.company));
const itemOf = async (id: string) => (await db.select().from(s.saleItems).where(eq(s.saleItems.id, id)))[0];

describe('preenchimento da alíquota do Simples (Spec Anexo IV D9)', () => {
  it('preenche as revisões sem alíquota (ativas, inativas, vigentes e futuras) e mantém a que já tem', async () => {
    const world = await meEppWorld('6.00');
    const active = await addProfile(world, { isDefault: true, revisions: [{ effectiveFrom: '2026-01-01', simples: null }, { effectiveFrom: '2099-01-01', simples: null }, { effectiveFrom: '2099-06-01', simples: '4.00' }] });
    const inactive = await addProfile(world, { status: 'INACTIVE', revisions: [{ effectiveFrom: '2026-01-01', simples: null }] });
    const result = await backfillSimplesTax(system(), { apply: true, itemsBefore: AFTER_ALL_ITEMS() });
    expect(countsOf(result, world.company)).toEqual({ revisionsFilled: 3, profilesCreated: 0, itemsMarked: 0 });
    expect(await revisionsOf(active.id)).toEqual(['6.00', '6.00', '4.00']);
    expect(await revisionsOf(inactive.id)).toEqual(['6.00']);
  });

  it('cria o controle "Padrão" quando não há padrão ativo de empresa inteira, e não cria quando já existe', async () => {
    const without = await meEppWorld('6.00');
    const withOne = await meEppWorld('6.00');
    const existing = await addProfile(withOne, { isDefault: true, revisions: [{ effectiveFrom: '2026-01-01', simples: '4.00' }] });
    // Um controle padrão inativo não conta como padrão ativo.
    await addProfile(without, { status: 'INACTIVE', isDefault: true, revisions: [{ effectiveFrom: '2026-01-01', simples: '4.00' }] });
    const result = await backfillSimplesTax(system(), { apply: true, itemsBefore: AFTER_ALL_ITEMS() });
    expect(countsOf(result, without.company)).toEqual({ revisionsFilled: 0, profilesCreated: 1, itemsMarked: 0 });
    expect(countsOf(result, withOne.company)).toEqual(ZERO);
    const created = (await profilesOf(without)).filter(profile => profile.status === 'ACTIVE');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ name: 'Padrão', scope: 'COMPANY', isDefault: true, status: 'ACTIVE', serviceId: null, municipalityIbgeCode: null, createdByUserId: without.owner });
    const [revision] = await db.select().from(s.nfseTaxProfileRevisions).where(eq(s.nfseTaxProfileRevisions.profileId, created[0].id));
    expect(revision).toMatchObject({ revision: 1, effectiveFrom: '2000-01-01', simplesTotalTaxPercent: '6.00', issRatePercent: null, inssRatePercent: null, issWithholdingSuggestion: null, notes: NOTE, createdByUserId: without.owner });
    expect(await profilesOf(withOne)).toHaveLength(1);
    expect(await revisionsOf(existing.id)).toEqual(['4.00']);
  });

  it('marca a reserva legada só nos itens anteriores ao corte sem alíquota no snapshot', async () => {
    const world = await meEppWorld('6.00');
    const sale = await createConfirmedSale(db, world, [
      { serviceId: world.service.id, amount: '10.00' }, { serviceId: world.service.id, amount: '20.00' },
      { serviceId: world.service.id, amount: '30.00' }, { serviceId: world.service.id, amount: '40.00' }]);
    const [nullSnapshot, noProperty, withRate, late] = sale.items.map(item => item.id);
    await db.update(s.saleItems).set({ taxSnapshot: null }).where(eq(s.saleItems.id, nullSnapshot));
    await db.update(s.saleItems).set({ taxSnapshot: { ...SNAPSHOT_BASE, profileId: randomUUID() } }).where(eq(s.saleItems.id, noProperty));
    await db.update(s.saleItems).set({ taxSnapshot: { ...SNAPSHOT_BASE, profileId: randomUUID(), simplesTotalTaxPercent: '4.00' } }).where(eq(s.saleItems.id, withRate));
    const cutoff = new Date(Date.now() - 3_600_000);
    for (const id of [nullSnapshot, noProperty, withRate]) await db.update(s.saleItems).set({ createdAt: new Date(cutoff.getTime() - 1000) }).where(eq(s.saleItems.id, id));
    await db.update(s.saleItems).set({ taxSnapshot: null }).where(eq(s.saleItems.id, late)); // criado depois do corte
    const snapshots = async () => JSON.stringify(await db.select({ id: s.saleItems.id, snapshot: s.saleItems.taxSnapshot }).from(s.saleItems).where(eq(s.saleItems.saleId, sale.id)).orderBy(s.saleItems.id));
    const before = await snapshots();
    const result = await backfillSimplesTax(system(), { apply: true, itemsBefore: cutoff });
    expect(countsOf(result, world.company).itemsMarked).toBe(2);
    expect((await itemOf(nullSnapshot)).legacySimplesTotalTaxPercent).toBe('6.00');
    expect((await itemOf(noProperty)).legacySimplesTotalTaxPercent).toBe('6.00');
    expect((await itemOf(withRate)).legacySimplesTotalTaxPercent).toBeNull();
    expect((await itemOf(late)).legacySimplesTotalTaxPercent).toBeNull();
    // O tax_snapshot e a empresa não são tocados.
    expect(await snapshots()).toBe(before);
    const [company] = await db.select().from(s.companies).where(eq(s.companies.id, world.company));
    expect(company.simplesTotalTaxPercent).toBe('6.00');
  });

  it('não muda nada em empresa MEI com a alíquota guardada nem em ME/EPP sem alíquota', async () => {
    const mei = await meEppWorld('6.00', '2');
    const noRate = await meEppWorld(null);
    const meiProfile = await addProfile(mei, { revisions: [{ effectiveFrom: '2026-01-01', simples: null }] });
    const noRateProfile = await addProfile(noRate, { revisions: [{ effectiveFrom: '2026-01-01', simples: null }] });
    const meiSale = await createConfirmedSale(db, mei);
    const noRateSale = await createConfirmedSale(db, noRate);
    await db.update(s.saleItems).set({ taxSnapshot: null }).where(eq(s.saleItems.saleId, meiSale.id));
    await db.update(s.saleItems).set({ taxSnapshot: null }).where(eq(s.saleItems.saleId, noRateSale.id));
    const result = await backfillSimplesTax(system(), { apply: true, itemsBefore: AFTER_ALL_ITEMS() });
    expect(countsOf(result, mei.company)).toEqual(ZERO);
    expect(countsOf(result, noRate.company)).toEqual(ZERO);
    expect(await revisionsOf(meiProfile.id)).toEqual([null]);
    expect(await revisionsOf(noRateProfile.id)).toEqual([null]);
    expect(await profilesOf(mei)).toHaveLength(1);
    expect(await profilesOf(noRate)).toHaveLength(1);
    expect((await itemOf(meiSale.items[0].id)).legacySimplesTotalTaxPercent).toBeNull();
    expect((await itemOf(noRateSale.items[0].id)).legacySimplesTotalTaxPercent).toBeNull();
  });

  it('a simulação não grava e conta como a gravação; a segunda gravação não faz nada; o resultado só tem id e contagens', async () => {
    const world = await meEppWorld('6.00');
    const profile = await addProfile(world, { isDefault: false, revisions: [{ effectiveFrom: '2026-01-01', simples: null }] });
    const sale = await createConfirmedSale(db, world);
    await db.update(s.saleItems).set({ taxSnapshot: null }).where(eq(s.saleItems.saleId, sale.id));
    const itemsBefore = AFTER_ALL_ITEMS();

    const simulation = await backfillSimplesTax(system(), { apply: false, itemsBefore });
    expect(countsOf(simulation, world.company)).toEqual({ revisionsFilled: 1, profilesCreated: 1, itemsMarked: 1 });
    expect(await revisionsOf(profile.id)).toEqual([null]);
    expect(await profilesOf(world)).toHaveLength(1);
    expect((await itemOf(sale.items[0].id)).legacySimplesTotalTaxPercent).toBeNull();

    const applied = await backfillSimplesTax(system(), { apply: true, itemsBefore });
    expect(countsOf(applied, world.company)).toEqual({ revisionsFilled: 1, profilesCreated: 1, itemsMarked: 1 });
    expect(applied.byCompany.find(item => item.companyId === world.company) && Object.keys(applied.byCompany.find(item => item.companyId === world.company)!).sort())
      .toEqual(['companyId', 'itemsMarked', 'profilesCreated', 'revisionsFilled']);
    expect(await revisionsOf(profile.id)).toEqual(['6.00']);
    expect((await itemOf(sale.items[0].id)).legacySimplesTotalTaxPercent).toBe('6.00');

    const again = await backfillSimplesTax(system(), { apply: true, itemsBefore });
    expect(countsOf(again, world.company)).toEqual(ZERO);
    expect(again.byCompany).toEqual([]);
    expect({ revisionsFilled: again.revisionsFilled, profilesCreated: again.profilesCreated, itemsMarked: again.itemsMarked }).toEqual(ZERO);
    expect(await profilesOf(world)).toHaveLength(2);
  });

  it('depois do preenchimento, a venda sem controle escolhido resolve o "Padrão" com a alíquota da empresa', async () => {
    const world = await meEppWorld('6.00');
    await backfillSimplesTax(system(), { apply: true, itemsBefore: AFTER_ALL_ITEMS() });
    const fiscal = new FiscalService(adminContextDatabaseOf(db));
    const resolved = await fiscal.resolveTax(world.company, world.service.id, COMPETENCE, null);
    expect(resolved?.snapshot).toMatchObject({ profileName: 'Padrão', effectiveFrom: '2000-01-01', simplesTotalTaxPercent: '6.00' });
  });
});

