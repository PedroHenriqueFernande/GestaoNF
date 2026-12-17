import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { checkIbsCbsItem, companyIbsCbsFinding, IBS_CBS_PENDING_SERVICE_ITEMS, simplesAnnexFinding } from '../src/fiscal/nfse-ibs-cbs-rules.js';
import { buildDps, hash, validateFiscalXml } from '../src/fiscal/nfse-contract.js';
import { danfseContent } from '../src/fiscal/nfse-pdf.js';
import { COMPETENCE, CITY, createConfirmedSale, inJob, sefinStub, createIsolatedDatabase, createWorld, enableProduction, fiscalServices, preserveFiscalEnv, restoreProduction, seedEmission, setMeEpp, type TestDb } from './nfse-fixtures.js';

let database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let db: TestDb;
beforeAll(async () => { database = await createIsolatedDatabase('nfse_ibs_cbs'); db = database.db; });
afterAll(async () => { await database?.drop(); });
let restoreEnv: () => void;
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreProduction(); restoreEnv(); });

async function previewWithNbs(nationalTaxCode: string, nbsCode: string) {
  const world = await createWorld(db);
  const [service] = await db.insert(s.services).values({ companyId: world.company, name: 'Suporte de TI', nationalTaxCode, nbsCode }).returning();
  const sale = await createConfirmedSale(db, world, [{ serviceId: service.id, amount: '1.00' }]);
  return fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
}

describe('prévia de 2026 com NBS do Anexo VIII (D20)', () => {
  it('010701 com NBS 115013000 (só no Anexo VIII) não gera NBS_CODE_INVALID e pode emitir', async () => {
    const preview = await previewWithNbs('010701', '115013000');
    expect(preview.issues.map(issue => issue.code)).not.toContain('NBS_CODE_INVALID');
    expect(preview.canEmit).toBe(true);
  });

  it('NBS fora das duas listas continua com NBS_CODE_INVALID', async () => {
    const preview = await previewWithNbs('010701', '123456789');
    expect(preview.issues).toContainEqual(expect.objectContaining({ code: 'NBS_CODE_INVALID', severity: 'ERROR' }));
    expect(preview.canEmit).toBe(false);
  });
});

const group2027 = { operationIndicatorCode: '100301', cst: '000', classCode: '000001' };
describe('buildDps com o grupo IBSCBS (RN12, Spec 10)', () => {
  it('monta o grupo nos dois leiautes e valida no XSD', async () => {
    enableProduction();
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world);
    const base = await fiscalServices(db, world).previews.build(world.company, sale.id, {});
    const group = { ...base.groups[0], competence: '2027-01-10', ibsCbs: group2027 };
    const h = buildDps(base, group, '1', base.generatedAt).xml;
    expect(h).toMatch(/<\/valores><IBSCBS><cIndOp>100301<\/cIndOp><valores><trib><CST>000<\/CST><cClassTrib>000001<\/cClassTrib><\/trib><\/valores><\/IBSCBS><\/infDPS>/);
    expect((await validateFiscalXml(h, 'DPS', 'HOMOLOGATION')).valid).toBe(true);
    const prod = { ...base, environment: 'PRODUCTION' as const };
    const p = buildDps(prod, group, '1', base.generatedAt).xml;
    expect(p).toMatch(/<\/valores><IBSCBS><finNFSe>0<\/finNFSe><cIndOp>100301<\/cIndOp><indDest>0<\/indDest><valores><trib><gIBSCBS><CST>000<\/CST><cClassTrib>000001<\/cClassTrib><\/gIBSCBS><\/trib><\/valores><\/IBSCBS><\/infDPS>/);
    expect((await validateFiscalXml(p, 'DPS', 'PRODUCTION')).valid).toBe(true);
    expect(buildDps(base, base.groups[0], '1', base.generatedAt).xml).not.toContain('<IBSCBS>');
    expect(() => buildDps(base, { ...base.groups[0], ibsCbs: group2027 }, '1', base.generatedAt)).toThrow('Grupo IBS/CBS só para competência a partir de 2027.');
    expect(() => buildDps(base, { ...group, ibsCbs: null }, '1', base.generatedAt)).toThrow('Competência a partir de 2027 exige o grupo IBS/CBS.');
    const { ibsCbs: _legacy, ...withoutProperty } = base.groups[0]; // snapshot antigo sem a propriedade
    expect(() => buildDps(base, withoutProperty, '1', base.generatedAt)).not.toThrow();
  });
});

const item = (over = {}) => ({ serviceName: 'Consultoria', nationalTaxCode: '170101', nbsCode: '110014000', operationIndicatorCode: '100301', classCode: '000001', ...over });
const codes = (r: ReturnType<typeof checkIbsCbsItem>) => r.findings.map(f => `${f.severity}:${f.code}:${f.message}`);
describe('regras IBS/CBS (textos da Spec 9)', () => {
  it('item completo monta o grupo e pede endereço', () => expect(checkIbsCbsItem(item())).toEqual({ findings: [], requiresCustomerAddress: true, group: { operationIndicatorCode: '100301', cst: '000', classCode: '000001' } }));
  it('RN4', () => expect(codes(checkIbsCbsItem(item({ operationIndicatorCode: null, classCode: null })))).toEqual(['ERROR:IBS_CBS_CLASSIFICATION_REQUIRED:Informe o código indicador da operação e a classificação do IBS/CBS de Consultoria na aba Fiscal do serviço.']));
  it('RN5', () => expect(codes(checkIbsCbsItem(item({ operationIndicatorCode: '010101' })))).toContain('ERROR:OPERATION_INDICATOR_UNSUPPORTED:O código indicador da operação 010101 de Consultoria não é aceito nesta versão do GestãoNF. Escolha outra opção na aba Fiscal do serviço e salve a venda novamente.'));
  it('RN6', () => expect(codes(checkIbsCbsItem(item({ classCode: '400001' })))).toContain('ERROR:IBS_CBS_CLASS_UNSUPPORTED:A classificação do IBS/CBS 400001 de Consultoria não é aceita nesta versão do GestãoNF. Escolha outra opção na aba Fiscal do serviço e salve a venda novamente.'));
  it('RN7', () => expect(codes(checkIbsCbsItem(item({ nbsCode: null })))).toContain('ERROR:IBS_CBS_NBS_REQUIRED:Informe o código NBS de Consultoria na aba Fiscal do serviço. Ele é obrigatório nas notas com IBS/CBS.'));
  it('RN8 é aviso e não impede o grupo', () => {
    const r = checkIbsCbsItem(item({ classCode: '200052' }));
    expect(codes(r)).toEqual(['WARNING:IBS_CBS_COMBINATION_UNLISTED:A combinação do código indicador da operação com a classificação do IBS/CBS de Consultoria não consta na tabela oficial de correlação. Confira com o seu contador antes de emitir.']);
    expect(r.group).toEqual({ operationIndicatorCode: '100301', cst: '200', classCode: '200052' });
  });
  it('cIndOp sem endereço do tomador', () => expect(checkIbsCbsItem(item({ nationalTaxCode: '140101', nbsCode: '120011000', operationIndicatorCode: '050101' })).requiresCustomerAddress).toBe(false));
  it('RN3 só ME/EPP', () => {
    expect(companyIbsCbsFinding('2', null)).toBeNull();
    expect(companyIbsCbsFinding('3', '1')).toBeNull();
    expect(companyIbsCbsFinding('3', null)).toEqual({ code: 'IBS_CBS_REGIME_REQUIRED', message: 'Informe como a empresa apura o IBS e a CBS em Cadastros › Empresa. Notas com competência a partir de 01/01/2027 precisam dessa informação.' });
    expect(companyIbsCbsFinding('3', '2')).toEqual({ code: 'IBS_CBS_REGIME_UNSUPPORTED', message: 'O GestãoNF emite notas apenas para empresas que recolhem o IBS e a CBS pelo Simples Nacional (no DAS). Revise a apuração do IBS e da CBS em Cadastros › Empresa.' });
  });
});

describe('itens pendentes do IBS/CBS (Spec Anexo IV D12, RN9)', () => {
  const pending = 'ERROR:IBS_CBS_ITEM_PENDING:Limpeza é de limpeza e conservação e ainda não pode ser emitido com competência a partir de 01/01/2027: o GestãoNF aguarda a confirmação da classificação do IBS/CBS deste serviço na SEFIN.';
  it('071001 e 071002 barrados mesmo com o par escolhido à mão, sem grupo', () => {
    for (const nationalTaxCode of ['071001', '071002']) {
      const result = checkIbsCbsItem(item({ serviceName: 'Limpeza', nationalTaxCode, nbsCode: '118031000', operationIndicatorCode: '100301', classCode: '000001' }));
      expect(codes(result)).toContain(pending);
      expect(result.group).toBeNull();
    }
  });
  it('a lista pendente é só 07.10', () => expect(IBS_CBS_PENDING_SERVICE_ITEMS).toEqual(['07.10']));
  it('071301 não é afetado', () => expect(codes(checkIbsCbsItem(item({ nationalTaxCode: '071301' }))).some(c => c.includes('IBS_CBS_ITEM_PENDING'))).toBe(false));
  it('as demais verificações continuam rodando junto', () => expect(codes(checkIbsCbsItem(item({ serviceName: 'Limpeza', nationalTaxCode: '071002', nbsCode: null, operationIndicatorCode: null, classCode: null }))).map(c => c.split(':')[1]))
    .toEqual(expect.arrayContaining(['IBS_CBS_ITEM_PENDING', 'IBS_CBS_NBS_REQUIRED', 'IBS_CBS_CLASSIFICATION_REQUIRED'])));
});

describe('Anexo IV sem construção (Spec Anexo IV D1, RN1)', () => {
  it('categoria 13 continua barrada com o texto de construção civil', () =>
    expect(simplesAnnexFinding('13', 'Reforma')).toEqual({ code: 'SIMPLES_ANNEX_UNSUPPORTED',
      message: 'Reforma está na categoria de construção civil do Anexo IV do Simples Nacional, que o GestãoNF não atende.' }));
  it('categoria 14 não gera achado', () => expect(simplesAnnexFinding('14', 'Advocacia')).toBeNull());
  it('categoria 09 não gera achado', () => expect(simplesAnnexFinding('09', 'X')).toBeNull());
});

const IBS_CBS_PAIR = { operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' as const };
const FULL_ADDRESS = { street: 'Rua das Flores', number: '10', district: 'Centro', postalCode: '20040020', cityIbgeCode: CITY, cityName: 'Rio de Janeiro', stateCode: 'RJ' };

/** Mundo de 2027: relógio falso (só Date) ajustado antes do createWorld por causa da validade do certificado. */
async function world2027(opts: { option?: 'MEI' | 'ME'; regime?: string | null; service?: Partial<typeof s.services.$inferInsert>; address?: boolean } = {}) {
  const world = await createWorld(db);
  if (opts.option === 'ME') await setMeEpp(db, world, '6.00');
  await db.update(s.companies).set({ simplesIbsCbsRegime: opts.regime === undefined ? '1' : opts.regime }).where(eq(s.companies.id, world.company));
  await db.update(s.services).set({ nationalTaxCode: '170101', nbsCode: '110014000', ...IBS_CBS_PAIR, ...opts.service }).where(eq(s.services.id, world.service.id));
  if (opts.address !== false) await db.update(s.customers).set(FULL_ADDRESS).where(eq(s.customers.id, world.customer.id));
  const sale = await createConfirmedSale(db, world);
  return { world, sale, services: fiscalServices(db, world) };
}
const issueCodes = (preview: { issues: Array<{ code: string }> }) => preview.issues.map(i => i.code);

describe('prévia de competência 2027 (RN1 a RN9, RN15)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-01-15T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });
  const preview = (x: Awaited<ReturnType<typeof world2027>>) => x.services.previews.create(x.world.company, x.world.owner, x.sale.id, randomUUID(), { competence: '2027-01-10' });

  it('flag ligada e tudo certo: pode emitir e o grupo leva o IBS/CBS', async () => {
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const x = await world2027();
    const result = await preview(x);
    expect(issueCodes(result)).not.toContain('XML_SCHEMA');
    expect(result.issues.filter(i => i.severity === 'ERROR')).toEqual([]);
    expect(result.canEmit).toBe(true);
    expect(result.groups[0].ibsCbs).toEqual({ operationIndicatorCode: '100301', cst: '000', classCode: '000001' });
  });

  it('flag desligada: bloqueia junto com as demais pendências (RN2)', async () => {
    delete process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED;
    const x = await world2027({ service: { operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null } });
    const result = await preview(x);
    expect(issueCodes(result)).toEqual(expect.arrayContaining(['COMPETENCE_2027_UNSUPPORTED', 'IBS_CBS_CLASSIFICATION_REQUIRED']));
    expect(result.canEmit).toBe(false);
  });

  it('regime da empresa: só ME/EPP é avaliado (RN3)', async () => {
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const empty = await preview(await world2027({ option: 'ME', regime: null }));
    expect(empty.issues).toContainEqual(expect.objectContaining({ code: 'IBS_CBS_REGIME_REQUIRED', target: 'company', field: 'simplesIbsCbsRegime', severity: 'ERROR' }));
    const unsupported = await preview(await world2027({ option: 'ME', regime: '2' }));
    expect(unsupported.issues).toContainEqual(expect.objectContaining({ code: 'IBS_CBS_REGIME_UNSUPPORTED', target: 'company', field: 'simplesIbsCbsRegime' }));
    const mei = await preview(await world2027({ regime: null }));
    expect(issueCodes(mei)).not.toEqual(expect.arrayContaining(['IBS_CBS_REGIME_REQUIRED']));
    expect(issueCodes(mei)).not.toContain('IBS_CBS_REGIME_UNSUPPORTED');
  });

  it('endereço do cliente só quando o cIndOp aponta o tomador (RN9)', async () => {
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const without = await preview(await world2027({ address: false }));
    expect(without.issues).toContainEqual(expect.objectContaining({ code: 'CUSTOMER_ADDRESS_REQUIRED', target: 'customer', field: 'street',
      message: 'Para esta nota, a SEFIN exige o endereço completo do cliente. Preencha logradouro, número, bairro, CEP e município no cadastro do cliente.' }));
    const provider = await preview(await world2027({ address: false, service: { nationalTaxCode: '140101', nbsCode: '120011000', operationIndicatorCode: '050101' } }));
    expect(issueCodes(provider)).not.toContain('CUSTOMER_ADDRESS_REQUIRED');
  });

  it('a cópia do item tem precedência sobre o serviço (D2)', async () => {
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const x = await world2027({ service: { ibsCbsClassCode: '200052', ibsCbsSource: 'MANUAL' } });
    await db.update(s.services).set({ ibsCbsClassCode: '000001', ibsCbsSource: 'AUTO' }).where(eq(s.services.id, x.world.service.id));
    const result = await preview(x);
    expect(issueCodes(result)).toContain('IBS_CBS_COMBINATION_UNLISTED');
    expect(result.groups[0].ibsCbs).toEqual({ operationIndicatorCode: '100301', cst: '200', classCode: '200052' });
  });

  it('cada pendência aparece uma vez por serviço', async () => {
    const x = await world2027({ service: { operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null } });
    const twice = await createConfirmedSale(db, x.world, [{ serviceId: x.world.service.id, amount: '10.00' }, { serviceId: x.world.service.id, amount: '20.00' }]);
    const result = await x.services.previews.create(x.world.company, x.world.owner, twice.id, randomUUID(), { competence: '2027-01-10' });
    expect(result.issues.filter(i => i.code === 'IBS_CBS_CLASSIFICATION_REQUIRED')).toHaveLength(1);
  });

  it('substituição segue as mesmas regras da competência (RN15)', async () => {
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    const x = await world2027();
    await seedEmission(db, x.world, x.sale, { dpsStatus: 'AUTHORIZED', number: 1, substitutionOpen: { reasonCode: '01', reasonText: null, saleVersion: x.sale.version } });
    const ok = await preview(x);
    expect(ok.substitution).toBeDefined();
    expect(ok.issues.filter(i => /IBS_CBS|OPERATION_INDICATOR|COMPETENCE_2027/.test(i.code))).toEqual([]);
    expect(ok.groups[0].ibsCbs).toEqual({ operationIndicatorCode: '100301', cst: '000', classCode: '000001' });
    // Sem a cópia do item e sem o par no serviço, a substituta é barrada como a nota normal.
    await db.update(s.saleItems).set({ operationIndicatorCodeSnapshot: null, ibsCbsClassCodeSnapshot: null }).where(eq(s.saleItems.saleId, x.sale.id));
    await db.update(s.services).set({ operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsSource: null }).where(eq(s.services.id, x.world.service.id));
    const blocked = await preview(x);
    expect(issueCodes(blocked)).toContain('IBS_CBS_CLASSIFICATION_REQUIRED');
    expect(blocked.canEmit).toBe(false);
  });
});

describe('prévia de 2026 não muda (RN1, RN10, D18)', () => {
  it('categoria 13 do Simples bloqueia em qualquer competência; 09 não', async () => {
    const world = await createWorld(db);
    await db.update(s.services).set({ simplesActivityCode: '13' }).where(eq(s.services.id, world.service.id));
    const sale = await createConfirmedSale(db, world);
    const blocked = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(blocked.issues).toContainEqual(expect.objectContaining({ code: 'SIMPLES_ANNEX_UNSUPPORTED', target: 'service', field: world.service.id, severity: 'ERROR',
      message: 'Consultoria está na categoria de construção civil do Anexo IV do Simples Nacional, que o GestãoNF não atende.' }));
    await db.update(s.services).set({ simplesActivityCode: '09' }).where(eq(s.services.id, world.service.id));
    const sale2 = await createConfirmedSale(db, world);
    const ok = await fiscalServices(db, world).previews.create(world.company, world.owner, sale2.id, randomUUID(), {});
    expect(issueCodes(ok)).not.toContain('SIMPLES_ANNEX_UNSUPPORTED');
  });

  it('categoria 14 (advocacia, 17.14) de ME/EPP com alíquota emite em 2026', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    await db.update(s.services).set({ simplesActivityCode: '14', nationalTaxCode: '171401' }).where(eq(s.services.id, world.service.id));
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(issueCodes(preview)).not.toContain('SIMPLES_ANNEX_UNSUPPORTED');
    expect(preview.canEmit).toBe(true);
  });

  it('sem pendências novas, grupo sem IBS/CBS e a chave do grupo igual à de antes', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const snapshot = await fiscalServices(db, world).previews.build(world.company, sale.id, {});
    expect(issueCodes(snapshot).filter(code => /IBS_CBS|OPERATION_INDICATOR|CUSTOMER_ADDRESS_REQUIRED/.test(code))).toEqual([]);
    const [group] = snapshot.groups;
    expect(group.ibsCbs).toBeNull();
    expect(group.key).toBe(hash(JSON.stringify([COMPETENCE, CITY, group.nationalTaxCode, group.nbsCode, group.municipalTaxCode, null])));
  });
});

describe('DANFSe lê o grupo nos dois leiautes (D21)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-01-15T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  /** Emite de verdade (SEFIN simulada) uma nota de competência 01/2027 com o grupo e devolve o XML oficial devolvido. */
  async function authorized2027(environment: 'HOMOLOGATION' | 'PRODUCTION') {
    enableProduction();
    process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
    process.env.NFSE_IBSCBS_PRODUCTION_ENABLED = 'true';
    const world = await createWorld(db, environment);
    await db.update(s.services).set({ nationalTaxCode: '170101', nbsCode: '110014000', ...IBS_CBS_PAIR }).where(eq(s.services.id, world.service.id));
    await db.update(s.customers).set(FULL_ADDRESS).where(eq(s.customers.id, world.customer.id));
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), { competence: '2027-01-10' });
    expect(preview.canEmit, JSON.stringify(preview.issues)).toBe(true);
    const emission = await services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID());
    const [dps] = await services.admin.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(dps.snapshot).toBeDefined();
    await inJob(world.company, () => services.processor.process(world.company, dps.id));
    const [document] = await services.admin.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id));
    return document.officialXml;
  }

  it.each([['HOMOLOGATION', '1.02'], ['PRODUCTION', '1.01']] as const)('%s (leiaute %s): CST, cClassTrib e finalidade vêm do XML', async (environment, layout) => {
    const xml = await authorized2027(environment);
    expect(xml).toContain(layout === '1.02' ? '<trib><CST>000</CST><cClassTrib>000001</cClassTrib></trib>' : '<trib><gIBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib></gIBSCBS></trib>');
    const content = danfseContent({ officialXml: xml, status: 'AUTHORIZED' });
    expect(content.values['ibsCbs.cst']).toBe('000 / 000001');
    expect(content.values.purpose).toBe('NFS-e regular');
  });

  it('Valor líquido + IBS/CBS é o vTotNF do XML, sem soma própria', async () => {
    const xml = await authorized2027('HOMOLOGATION');
    const withTotals = xml.replace('<DPS', '<IBSCBS><totCIBS><vTotNF>110.00</vTotNF></totCIBS></IBSCBS><DPS');
    const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(110);
    expect(danfseContent({ officialXml: withTotals, status: 'AUTHORIZED' }).values['totals.netPlusIbsCbs']).toBe(money);
  });
});

describe('prontidão: avisos do IBS/CBS (Spec 8.4)', () => {
  const check = (world: Awaited<ReturnType<typeof createWorld>>) => fiscalServices(db, world).readiness.check(world.company, world.owner);
  const finding = (result: Awaited<ReturnType<typeof check>>, code: string) => result.checks.find(c => c.code === code);

  it('IBS_CBS_REGIME só para ME/EPP com regime diferente de 1; MEI e regime 1 não têm o aviso', async () => {
    const world = await createWorld(db);
    expect(finding(await check(world), 'IBS_CBS_REGIME')).toBeUndefined(); // MEI
    await setMeEpp(db, world, '6.00');
    expect(finding(await check(world), 'IBS_CBS_REGIME')).toEqual({ code: 'IBS_CBS_REGIME', label: 'Apuração do IBS e da CBS', status: 'WARNING',
      message: 'Informe como a empresa apura o IBS e a CBS em Cadastros › Empresa. É necessário para notas com competência a partir de 01/01/2027.' });
    await db.update(s.companies).set({ simplesIbsCbsRegime: '1' }).where(eq(s.companies.id, world.company));
    expect(finding(await check(world), 'IBS_CBS_REGIME')).toBeUndefined();
  });

  it('SERVICES_IBS_CBS conta só os serviços ativos sem classificação e não muda o ready', async () => {
    const world = await createWorld(db);
    const before = await check(world);
    expect(finding(before, 'SERVICES_IBS_CBS')).toEqual({ code: 'SERVICES_IBS_CBS', label: 'Classificação do IBS/CBS dos serviços', status: 'WARNING',
      message: '2 serviço(s) sem a classificação do IBS/CBS. Complete a aba Fiscal de cada serviço antes de emitir notas a partir de 01/01/2027.' });
    await db.update(s.services).set({ status: 'INACTIVE' }).where(eq(s.services.id, world.secondService.id));
    expect(finding(await check(world), 'SERVICES_IBS_CBS')?.message).toMatch(/^1 serviço\(s\)/);
    await db.update(s.services).set({ ...IBS_CBS_PAIR }).where(eq(s.services.id, world.service.id));
    const after = await check(world);
    expect(finding(after, 'SERVICES_IBS_CBS')).toBeUndefined();
    expect(after.ready).toBe(before.ready);
  });
});
