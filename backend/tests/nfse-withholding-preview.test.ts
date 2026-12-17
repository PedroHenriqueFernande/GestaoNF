import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { buildDps, hash, validateFiscalXml } from '../src/fiscal/nfse-contract.js';
import { readFileSync } from 'node:fs';
import { nfsePreviewSchema } from '../src/fiscal/nfse.schemas.js';
import { SIMPLES_TOTAL_TAX_SALE_MESSAGE } from '../src/fiscal/simples-regime.js';
import { CITY, COMPETENCE, createConfirmedSale, createIsolatedDatabase, createWorld, enableProduction, fiscalServices, newCnpj, preserveFiscalEnv, restoreProduction, sefinStub, seedEmission, setItemsTax, setMeEpp, previewAndEmit, inJob, type SefinRequest, type TestDb, type World } from './nfse-fixtures.js';

let db: TestDb; let drop: () => Promise<void>;
beforeAll(async () => ({ db, drop } = await createIsolatedDatabase('withholding_preview')));
afterAll(async () => drop());
let restoreEnv: () => void;
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreProduction(); restoreEnv(); });

const SNAPSHOT = { profileName: 'Controle', effectiveFrom: '2026-01-01', issRatePercent: null, inssRatePercent: null, issWithholdingSuggestion: null };
/** Venda confirmada com o controle do item simulado no `tax_snapshot` (sobrescreve o que o fixture resolveria, para testar cada combinação). */
async function saleWithControl(world: World, simplesTotalTaxPercent?: string) {
  const sale = await createConfirmedSale(db, world);
  const snapshot = { ...SNAPSHOT, ...(simplesTotalTaxPercent ? { simplesTotalTaxPercent } : {}) };
  await db.update(s.saleItems).set({ taxSnapshot: snapshot }).where(eq(s.saleItems.saleId, sale.id));
  return sale;
}
const build = (world: World, saleId: string, input: Record<string, unknown> = {}) => fiscalServices(db, world).previews.build(world.company, saleId, input);
const tag = (snapshot: Awaited<ReturnType<typeof build>>) => buildDps(snapshot, snapshot.groups[0], '1', snapshot.generatedAt).xml;

describe('alíquota do Simples: precedência input > nota substituída > controle do item > reserva legada (Spec Anexo IV D9, RN12)', () => {
  it('controle do item vale e vai na DPS', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const snapshot = await build(world, (await saleWithControl(world, '8.50')).id);
    expect(snapshot.simplesTotalTaxPercent).toBe('8.50');
    expect(tag(snapshot)).toContain('<pTotTribSN>8.50</pTotTribSN>');
  });
  it('controle sem o campo: vale a reserva legada do item, que só o preenchimento grava', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await saleWithControl(world);
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00' }).where(eq(s.saleItems.saleId, sale.id));
    expect((await build(world, sale.id)).simplesTotalTaxPercent).toBe('5.00');
  });
  it('controle com o campo vence a reserva legada do item', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await saleWithControl(world, '8.50');
    await db.update(s.saleItems).set({ legacySimplesTotalTaxPercent: '5.00' }).where(eq(s.saleItems.saleId, sale.id));
    expect((await build(world, sale.id)).simplesTotalTaxPercent).toBe('8.50');
  });
  it('controle sem o campo e sem reserva: TOTAL_TAX_REQUIRED, mesmo com a alíquota guardada na empresa', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, null);
    await db.update(s.companies).set({ simplesTotalTaxPercent: '6.00' }).where(eq(s.companies.id, world.company));
    const snapshot = await build(world, (await saleWithControl(world)).id);
    expect(snapshot.simplesTotalTaxPercent).toBeNull();
    expect(snapshot.issues).toContainEqual({ code: 'TOTAL_TAX_REQUIRED', message: SIMPLES_TOTAL_TAX_SALE_MESSAGE, field: 'items', target: 'sale', severity: 'ERROR' });
  });
  it('o input da prévia vence o controle', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const snapshot = await build(world, (await saleWithControl(world, '8.50')).id, { simplesTotalTaxPercent: '7.00' });
    expect(snapshot.simplesTotalTaxPercent).toBe('7.00');
    expect(tag(snapshot)).toContain('<pTotTribSN>7.00</pTotTribSN>');
  });
  it('substituta: a alíquota congelada na nota original vence o controle do item; o input da prévia vence as duas', async () => {
    const substitution = async (input: Record<string, unknown> = {}) => {
      const world = await createWorld(db);
      await setMeEpp(db, world, '6.00');
      const sale = await saleWithControl(world, '8.50');
      const { dps } = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1, substitutionOpen: { reasonCode: '01', reasonText: null, saleVersion: sale.version } });
      // A nota original foi emitida com a alíquota da empresa (6.00); o controle do item só passou a valer 8.50 depois.
      await db.update(s.nfseDps).set({ snapshot: { ...(dps.snapshot as Record<string, unknown>), simplesTotalTaxPercent: '6.00' } }).where(eq(s.nfseDps.id, dps.id));
      const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), nfsePreviewSchema.parse(input));
      expect(preview.substitution).toBeTruthy();
      return preview;
    };
    const kept = await substitution();
    expect(kept.simplesTotalTaxPercent).toBe('6.00');
    expect(tag(kept)).toContain('<pTotTribSN>6.00</pTotTribSN>');
    const overridden = await substitution({ simplesTotalTaxPercent: '7.00' });
    expect(overridden.simplesTotalTaxPercent).toBe('7.00');
    expect(tag(overridden)).toContain('<pTotTribSN>7.00</pTotTribSN>');
  });
  it('MEI com controle preenchido continua sem alíquota (indTotTrib=0)', async () => {
    const world = await createWorld(db); // MEI
    const snapshot = await build(world, (await saleWithControl(world, '8.50')).id);
    expect(snapshot.simplesTotalTaxPercent).toBeNull();
    expect(tag(snapshot)).toContain('<indTotTrib>0</indTotTrib>');
    expect(tag(snapshot)).not.toContain('pTotTribSN');
  });
  it('ME/EPP sem alíquota na empresa e com a do controle não pede a da empresa', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, null);
    const snapshot = await build(world, (await saleWithControl(world, '8.50')).id);
    expect(snapshot.issues.map(issue => issue.code)).not.toContain('TOTAL_TAX_REQUIRED');
    expect(snapshot.simplesTotalTaxPercent).toBe('8.50');
  });
});

describe('buildDps com retenção (Task 6.5, RN11, Spec 9)', () => {
  const w = { issRatePercent: '2.50', inss: { ratePercent: '11.0000', grossBase: '100.00', materials: '0.00', equipment: '0.00', base: '100.00', floorPercent: '0', contractItemized: false, amount: '11.00' } };
  async function meEppSnapshot() {
    enableProduction();
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    return build(world, (await createConfirmedSale(db, world)).id);
  }
  it('ISS retido e INSS nos dois leiautes, válidos no XSD', async () => {
    const base = await meEppSnapshot();
    const group = { ...base.groups[0], issWithholding: true, withholding: w };
    const h = buildDps(base, group, '1', base.generatedAt).xml;
    expect(h).toContain('<trib><tribMun><tribISSQN>1</tribISSQN><tpRetISSQN>2</tpRetISSQN><pAliq>2.50</pAliq></tribMun><tribFed><vRetCP>11.00</vRetCP></tribFed><totTrib>');
    expect((await validateFiscalXml(h, 'DPS', 'HOMOLOGATION')).valid).toBe(true);
    const p = buildDps({ ...base, environment: 'PRODUCTION' }, group, '1', base.generatedAt).xml;
    expect(p).toContain('<tpRetISSQN>2</tpRetISSQN><pAliq>2.50</pAliq></tribMun><tribFed><vRetCP>11.00</vRetCP></tribFed>');
    expect((await validateFiscalXml(p, 'DPS', 'PRODUCTION')).valid).toBe(true);
  });
  it('só ISS: sem tribFed; só INSS: tpRetISSQN 1 e sem pAliq; os dois válidos no XSD', async () => {
    const base = await meEppSnapshot();
    const onlyIss = buildDps(base, { ...base.groups[0], issWithholding: true, withholding: { issRatePercent: '2.50', inss: null } }, '1', base.generatedAt).xml;
    expect(onlyIss).toContain('<tpRetISSQN>2</tpRetISSQN><pAliq>2.50</pAliq></tribMun><totTrib>');
    expect(onlyIss).not.toContain('tribFed');
    const onlyInss = buildDps(base, { ...base.groups[0], withholding: { issRatePercent: null, inss: w.inss } }, '1', base.generatedAt).xml;
    expect(onlyInss).toContain('<tpRetISSQN>1</tpRetISSQN></tribMun><tribFed><vRetCP>11.00</vRetCP></tribFed><totTrib>');
    expect(onlyInss).not.toContain('pAliq');
    const prod = { ...base, environment: 'PRODUCTION' as const };
    const groups = [{ ...base.groups[0], issWithholding: true, withholding: { issRatePercent: '2.50', inss: null } }, { ...base.groups[0], withholding: { issRatePercent: null, inss: w.inss } }];
    for (const group of groups) {
      expect((await validateFiscalXml(buildDps(base, group, '1', base.generatedAt).xml, 'DPS', 'HOMOLOGATION')).valid).toBe(true);
      expect((await validateFiscalXml(buildDps(prod, group, '1', base.generatedAt).xml, 'DPS', 'PRODUCTION')).valid).toBe(true);
    }
  });
  it('sem retenção: XML idêntico ao de hoje', async () => {
    const base = await meEppSnapshot();
    const xml = buildDps(base, base.groups[0], '1', base.generatedAt).xml;
    expect(xml).toContain('<trib><tribMun><tribISSQN>1</tribISSQN><tpRetISSQN>1</tpRetISSQN></tribMun><totTrib>');
    expect(xml).not.toMatch(/pAliq>|tribFed/);
    const legacy = { ...base.groups[0] } as Record<string, unknown>;
    delete legacy.withholding; // snapshot antigo sem a propriedade
    expect(buildDps(base, legacy as typeof base.groups[0], '1', base.generatedAt).xml).toBe(xml);
  });
  it('defesas (RN11)', async () => {
    const base = await meEppSnapshot();
    const at = (group: object, snapshot = base) => () => buildDps(snapshot, { ...base.groups[0], ...group }, '1', base.generatedAt);
    expect(at({ withholding: w }, { ...base, simplesOption: '2' })).toThrow('Retenção na NFS-e só para ME/EPP.');
    expect(at({ issWithholding: true, withholding: null })).toThrow('Retenção do ISS sem alíquota válida.');
    expect(at({ issWithholding: true, withholding: { ...w, issRatePercent: '5.01' } })).toThrow('Retenção do ISS sem alíquota válida.');
    expect(at({ issWithholding: true, withholding: { ...w, issRatePercent: '0.00' } })).toThrow('Retenção do ISS sem alíquota válida.');
    expect(at({ withholding: { issRatePercent: '2.5', inss: null } })).toThrow('Retenção do ISS sem alíquota válida.');
    expect(at({ withholding: { ...w, inss: { ...w.inss, amount: '100.00' } } })).toThrow('Retenção de INSS fora do intervalo aceito pela SEFIN.');
    expect(at({ withholding: { ...w, inss: { ...w.inss, amount: '0.00' } } })).toThrow('Retenção de INSS fora do intervalo aceito pela SEFIN.');
    expect(at({ withholding: { ...w, inss: { ...w.inss, amount: '99.99' } } })).not.toThrow();
  });
});

describe('retenções na prévia (Task 6.6, RN2 a RN10, D2, D8)', () => {
  const FULL_ADDRESS = { street: 'Rua das Flores', number: '10', district: 'Centro', postalCode: '20040020', cityIbgeCode: CITY, cityName: 'Rio de Janeiro', stateCode: 'RJ' };
  // O controle do item leva a Alíquota do Simples (Spec Anexo IV D9): sem ela a prévia de ME/EPP pede um controle com a alíquota.
  const TAX = { profileName: 'Retenção', effectiveFrom: '2026-01-01', issRatePercent: '2.5000', inssRatePercent: '11.0000', issWithholdingSuggestion: true, simplesTotalTaxPercent: '6.00' };
  /** ME/EPP, cliente PJ com endereço completo, serviço de vigilância (110201, categoria 14) e controle com ISS 2,50 retido e INSS 11. */
  async function retention(opts: { tax?: Record<string, unknown>; service?: Partial<typeof s.services.$inferInsert>; customer?: Partial<typeof s.customers.$inferInsert> } = {}) {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    await db.update(s.customers).set({ kind: 'PJ', taxId: newCnpj(), ...FULL_ADDRESS, ...opts.customer }).where(eq(s.customers.id, world.customer.id));
    await db.update(s.services).set({ nationalTaxCode: '110201', simplesActivityCode: '14', ...opts.service }).where(eq(s.services.id, world.service.id));
    const sale = await createConfirmedSale(db, world);
    await setItemsTax(db, sale.id, { ...TAX, ...opts.tax });
    return { world, sale, services: fiscalServices(db, world) };
  }
  const preview = (x: Awaited<ReturnType<typeof retention>>, input: Record<string, unknown> = {}) => x.services.previews.create(x.world.company, x.world.owner, x.sale.id, randomUUID(), nfsePreviewSchema.parse(input));
  const codes = (p: { issues: Array<{ code: string }> }) => p.issues.map(i => i.code);

  it('1. vigilância no município da empresa com ISS 2,50 retido e INSS 11: emite, com o aviso e a linha na descrição', async () => {
    const x = await retention();
    const p = await preview(x);
    expect(p.issues.filter(i => i.severity === 'ERROR')).toEqual([]);
    expect(p.canEmit).toBe(true);
    expect(p.issues.find(i => i.code === 'WITHHOLDING_SUMMARY')).toMatchObject({ severity: 'WARNING', target: 'sale', field: x.world.service.id,
      message: 'Retenções desta nota: INSS R$ 11,00 e ISS R$ 2,50. Valor estimado que o cliente vai pagar: R$ 86,50. Se precisar, ajuste as parcelas da venda.' });
    expect(p.groups[0].withholding).toEqual({ issRatePercent: '2.50', inss: expect.objectContaining({ ratePercent: '11.0000', amount: '11.00', base: '100.00' }) });
    expect(p.groups[0].issWithholding).toBe(true);
    expect(p.groups[0].description.endsWith('Retenção para a Previdência Social (11%): R$ 11,00, sobre a base de R$ 100,00. Valor do serviço: R$ 100,00. Materiais: R$ 0,00. Equipamentos: R$ 0,00.')).toBe(true);
    expect(codes(p)).not.toContain('SPECIAL_SERVICE_UNSUPPORTED');
  });
  it('2. vigilância em outro município continua barrada pelo município e não pelo serviço especial', async () => {
    const x = await retention();
    const p = await preview(x, { municipalityIbgeCode: '3550308' });
    expect(codes(p)).toContain('SERVICE_CITY_UNSUPPORTED');
    expect(codes(p)).not.toContain('SPECIAL_SERVICE_UNSUPPORTED');
    expect(p.canEmit).toBe(false);
  });
  it('3. serviço de execução no local (PERFORMANCE) sem retenção emite no município da empresa (D2)', async () => {
    const x = await retention({ tax: { issWithholdingSuggestion: null, inssRatePercent: null } });
    const p = await preview(x);
    expect(codes(p)).not.toContain('SPECIAL_SERVICE_UNSUPPORTED');
    expect(codes(p)).not.toContain('WITHHOLDING_SUMMARY');
    expect(p.groups[0].withholding ?? null).toBeNull();
    expect(p.issues.filter(i => i.severity === 'ERROR')).toEqual([]);
  });
  it('4. incidência no tomador e grupos específicos continuam barrados', async () => {
    const message = 'Consultoria exige informações ou regra de incidência específicas ainda não disponíveis nesta emissão.';
    for (const code of ['170501', '070201']) { // CUSTOMER e grupo "obra"
      const x = await retention({ service: { nationalTaxCode: code, simplesActivityCode: '14' }, tax: { issWithholdingSuggestion: null, inssRatePercent: null } });
      expect((await preview(x)).issues).toContainEqual(expect.objectContaining({ code: 'SPECIAL_SERVICE_UNSUPPORTED', message, target: 'service' }));
    }
  });
  it('5. cada código da Spec §8 aparece uma vez por serviço, com o texto e o alvo exatos', async () => {
    const expectIssue = async (x: Awaited<ReturnType<typeof retention>>, code: string, target: string, message: string) => {
      const found = (await preview(x)).issues.filter(i => i.code === code);
      expect(found).toEqual([expect.objectContaining({ code, target, message, field: x.world.service.id, severity: 'ERROR' })]);
    };
    const mei = await createWorld(db);
    await db.update(s.customers).set({ kind: 'PJ', taxId: newCnpj(), ...FULL_ADDRESS }).where(eq(s.customers.id, mei.customer.id));
    const meiSale = await createConfirmedSale(db, mei);
    await setItemsTax(db, meiSale.id, TAX);
    const meiPreview = await fiscalServices(db, mei).previews.create(mei.company, mei.owner, meiSale.id, randomUUID(), {});
    expect(meiPreview.issues.filter(i => i.code === 'WITHHOLDING_MEI')).toEqual([expect.objectContaining({ target: 'service', field: mei.service.id,
      message: 'Notas de MEI não podem ter retenção de ISS nem de INSS. Revise o controle tributário de Consultoria.' })]);
    expect(meiPreview.groups[0].withholding ?? null).toBeNull();

    await expectIssue(await retention({ tax: { issRatePercent: null } }), 'ISS_RATE_REQUIRED', 'service',
      'Informe o ISS (%) no controle tributário de Consultoria, entre 0,01% e 5,00%. Ele vai na nota como alíquota do ISS retido.');
    await expectIssue(await retention({ service: { simplesActivityCode: '09' } }), 'INSS_RETENTION_ANNEX_IV_ONLY', 'service',
      'A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14). Zere o INSS de Consultoria no controle tributário ou na venda.');
    await expectIssue(await retention({ tax: { inssRatePercent: '12.0000' } }), 'INSS_RATE_ABOVE_LIMIT', 'service',
      'O INSS (%) de Consultoria passa de 11%. A retenção de INSS na cessão de mão de obra é de 11%, e os adicionais de aposentadoria especial não são atendidos pelo GestãoNF. Ajuste o controle tributário ou o percentual na venda.');
    const below = await retention();
    await db.update(s.saleItems).set({ inssMaterialsAmount: '60.00' }).where(eq(s.saleItems.saleId, below.sale.id));
    await expectIssue(below, 'INSS_BASE_BELOW_MINIMUM', 'sale',
      'A base da retenção de INSS de Consultoria ficou abaixo do mínimo de 50% do valor do serviço, exigido pela Receita quando os valores de materiais e equipamentos não estão discriminados no contrato. Reduza esses valores ou marque que eles estão discriminados no contrato.');
    const invalid = await retention({ tax: { issWithholdingSuggestion: null } });
    await db.update(s.saleItems).set({ inssRatePercentOverride: '0.0001' }).where(eq(s.saleItems.saleId, invalid.sale.id));
    await expectIssue(invalid, 'INSS_AMOUNT_INVALID', 'sale',
      'A retenção de INSS de Consultoria precisa ser maior que zero e menor que o valor do serviço. Revise o percentual e os descontos na venda.');
    await expectIssue(await retention({ customer: { kind: 'PF', taxId: '52998224725' } }), 'WITHHOLDING_CUSTOMER_REQUIRED', 'customer',
      'Para reter ISS ou INSS, o cliente precisa ser pessoa jurídica com CNPJ e endereço completo. Revise o cadastro do cliente ou o controle tributário de Consultoria.');
    // sem endereço completo
    await expectIssue(await retention({ customer: { street: null, number: null, district: null, postalCode: null, cityIbgeCode: null } }), 'WITHHOLDING_CUSTOMER_REQUIRED', 'customer',
      'Para reter ISS ou INSS, o cliente precisa ser pessoa jurídica com CNPJ e endereço completo. Revise o cadastro do cliente ou o controle tributário de Consultoria.');
  });
  it('5b. um serviço com várias linhas da venda gera o aviso de cada código só uma vez', async () => {
    const x = await retention({ tax: { issRatePercent: null } });
    const twice = await createConfirmedSale(db, x.world, [{ serviceId: x.world.service.id, amount: '10.00' }, { serviceId: x.world.service.id, amount: '20.00' }]);
    await setItemsTax(db, twice.id, { ...TAX, issRatePercent: null });
    const p = await x.services.previews.create(x.world.company, x.world.owner, twice.id, randomUUID(), {});
    expect(p.issues.filter(i => i.code === 'ISS_RATE_REQUIRED')).toHaveLength(1);
  });
  it('5c. duas linhas com a mesma retenção não viram um grupo com a retenção de uma só (defesa de grupo)', async () => {
    const x = await retention();
    const twice = await createConfirmedSale(db, x.world, [{ serviceId: x.world.service.id, amount: '100.00' }, { serviceId: x.world.service.id, amount: '100.00' }]);
    await setItemsTax(db, twice.id, TAX);
    const p = await x.services.previews.create(x.world.company, x.world.owner, twice.id, randomUUID(), {});
    expect(p.issues).toContainEqual(expect.objectContaining({ code: 'WITHHOLDING_MULTIPLE_ITEMS', severity: 'ERROR', target: 'sale',
      message: 'A retenção de ISS ou INSS só vale para nota com um serviço. Separe os serviços em vendas diferentes.' }));
    expect(p.canEmit).toBe(false);
  });
  describe('competência 2027 e 07.10', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-01-15T12:00:00Z')); });
    afterEach(() => { vi.useRealTimers(); });
    it('6. 07.10 emite em 2026 e em 2027 traz IBS_CBS_ITEM_PENDING com o texto exato', async () => {
      process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
      const x = await retention({ service: { nationalTaxCode: '071002', simplesActivityCode: '14', nbsCode: '115013000', operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' }, tax: { issWithholdingSuggestion: null, inssRatePercent: null } });
      await db.update(s.companies).set({ simplesIbsCbsRegime: '1' }).where(eq(s.companies.id, x.world.company));
      const in2026 = await preview(x, { competence: '2026-12-01' });
      expect(in2026.issues.filter(i => i.severity === 'ERROR')).toEqual([]);
      const in2027 = await preview(x, { competence: '2027-01-10' });
      expect(in2027.issues).toContainEqual(expect.objectContaining({ code: 'IBS_CBS_ITEM_PENDING', severity: 'ERROR', target: 'service',
        message: 'Consultoria é de limpeza e conservação e ainda não pode ser emitido com competência a partir de 01/01/2027: o GestãoNF aguarda a confirmação da classificação do IBS/CBS deste serviço na SEFIN.' }));
      expect(in2027.canEmit).toBe(false);
    });
  });
  it('7. chave de 2026 sem retenção é a mesma de hoje e não leva withholding', async () => {
    const x = await retention({ tax: { issWithholdingSuggestion: null, inssRatePercent: null } });
    const p = await preview(x, { competence: '2026-12-01' });
    const group = p.groups[0];
    const [item] = await db.select().from(s.saleItems).where(eq(s.saleItems.saleId, x.sale.id));
    expect(group.withholding ?? null).toBeNull();
    expect(group.key).toBe(hash(JSON.stringify(['2026-12-01', CITY, '110201', null, null, item.taxSnapshot])));
    const withRetention = await retention();
    expect((await preview(withRetention, { competence: '2026-12-01' })).groups[0].key).not.toBe(group.key);
  });
  it('8. os códigos antigos saem do código-fonte', () => {
    const sources = ['../src/fiscal/nfse-preview.service.ts', '../src/fiscal/nfse-withholding.ts', '../src/fiscal/nfse-messages.ts'].map(f => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
    expect(sources).not.toMatch(/WITHHOLDING_UNSUPPORTED|FEDERAL_TAX_UNSUPPORTED/);
  });
  it('9. emissão ponta a ponta: o XML enviado leva a retenção', async () => {
    const calls: SefinRequest[] = [];
    const x = await retention();
    const services = fiscalServices(db, x.world, sefinStub(calls));
    const emission = await previewAndEmit(services, x.world, x.sale.id);
    const [dps] = await services.admin.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(await inJob(x.world.company, () => services.processor.process(x.world.company, dps.id))).toBe('DONE');
    const sent = calls.find(c => c.method === 'POST' && c.path === '/nfse')!.xml!;
    expect(sent).toContain('<tpRetISSQN>2</tpRetISSQN><pAliq>2.50</pAliq></tribMun><tribFed><vRetCP>11.00</vRetCP></tribFed><totTrib>');
    expect(sent).toContain('Retenção para a Previdência Social (11%): R$ 11,00');
  });
});
