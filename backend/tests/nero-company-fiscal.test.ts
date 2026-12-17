import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { CompaniesModule } from '../src/companies/companies.module.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { CustomersModule } from '../src/customers/customers.module.js';
import { FinanceModule } from '../src/finance/finance.module.js';
import { FiscalModule } from '../src/fiscal/fiscal.module.js';
import { FiscalService, TAX_SUGGESTION_NOTICE } from '../src/fiscal/fiscal.service.js';
import { ReportsModule } from '../src/reports/reports.module.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { ServicesModule } from '../src/services/services.module.js';
import { UsersModule } from '../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';

import { eq } from 'drizzle-orm';
import { createCompanyTool } from '../src/assistant/tools/company-tools.js';
import { createSeriesTool, createTaxProfilesTool } from '../src/assistant/tools/fiscal-tools.js';
import { CompaniesService } from '../src/companies/companies.service.js';
import { DatabaseService } from '../src/database/database.module.js';
import { CertificateService } from '../src/fiscal/certificate.service.js';
import type { NationalNfseClient } from '../src/fiscal/nfse-national.client.js';
import { NfseReadinessService } from '../src/fiscal/nfse-readiness.service.js';
import { buildInstructions, NERO_PROMPT_VERSION, ONLY_ON_WEB_GUIDANCE } from '../src/assistant/prompt.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { createNeroContext, createTestNeroRegistry } from './helpers/nero-test-kit.js';
import { ToolRegistry } from '../src/assistant/tools/registry.js';
import type { ReadTool } from '../src/assistant/tools/types.js';
import { asCompany, companyContext, withContext } from './rls/context-kit.js';

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, CompaniesModule, FiscalModule, UsersModule] })
class CompanyFiscalFeature {}

let db: TestDb;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let close: () => Promise<void>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let serviceId: string;
let profileId: string;

beforeAll(async () => {
  const database = await createTestDatabase('nero_cf');
  db = database.db;
  await database.migrate();
  app = await createHttpApp(db, CompanyFiscalFeature);
  close = async () => { try { await app.close(); } finally { await database.drop(); } };
  seed = await seedCompany(db, 'Empresa Fiscal');
  const [service] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Consultoria contábil', suggestedUnitPrice: '500.00' }).returning();
  serviceId = service.id;
  const [profile] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'ISS consultoria', scope: 'SERVICE', serviceId, isDefault: true, createdByUserId: seed.ownerId }).returning();
  profileId = profile.id;
  await db.insert(s.nfseTaxProfileRevisions).values([
    { companyId: seed.companyId, profileId, revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '2.0000', createdByUserId: seed.ownerId },
    { companyId: seed.companyId, profileId, revision: 2, effectiveFrom: '2026-07-01', issRatePercent: '3.5000', issWithholdingSuggestion: true, createdByUserId: seed.ownerId },
    { companyId: seed.companyId, profileId, revision: 3, effectiveFrom: '2027-01-01', issRatePercent: '4.0000', simplesTotalTaxPercent: '8.50', createdByUserId: seed.ownerId },
    { companyId: seed.companyId, profileId, revision: 4, effectiveFrom: '2027-06-01', issRatePercent: '5.0000', createdByUserId: seed.ownerId },
  ]);
  await db.update(s.companies).set({
    legalName: 'Empresa Fiscal Ltda', taxId: '11222333000181', municipalRegistration: '123456', email: 'contato@empresa-fiscal.test', phone: '1133334444',
    street: 'Rua das Flores', number: '100', complement: 'Sala 2', district: 'Centro', postalCode: '01001000', cityName: 'São Paulo', cityIbgeCode: '3550308', stateCode: 'SP',
    simplesNationalOption: '3', simplesIbsCbsRegime: '1',
  }).where(eq(s.companies.id, seed.companyId));
  await db.insert(s.companyFiscalCertificates).values({
    companyId: seed.companyId, subjectTaxId: '11222333000181', fingerprintSha256: 'f'.repeat(64), serialNumber: 'SERIE-SECRETA-123',
    subjectSummary: 'CN=SUJEITO SECRETO', issuerSummary: 'CN=EMISSOR SECRETO', notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 100 * 86_400_000), encryptedPayload: 'cifrado', encryptionKeyId: 'teste', createdByUserId: seed.ownerId,
  });
  const [homologation] = await db.insert(s.nfseSeries).values({ companyId: seed.companyId, environment: 'HOMOLOGATION', issuerTaxIdSnapshot: '11222333000181',
    municipalityIbgeCode: '3550308', seriesNumber: 1, initialNumber: 1n, nextNumber: 15n, isDefault: true, createdByUserId: seed.ownerId }).returning();
  await db.insert(s.nfseSeries).values([
    { companyId: seed.companyId, environment: 'PRODUCTION', issuerTaxIdSnapshot: '11222333000181', municipalityIbgeCode: '3550308', seriesNumber: 900, initialNumber: 1n, nextNumber: 1n, createdByUserId: seed.ownerId },
    { companyId: seed.companyId, environment: 'HOMOLOGATION', issuerTaxIdSnapshot: '11444777000161', municipalityIbgeCode: '3550308', seriesNumber: 1, initialNumber: 1n, nextNumber: 1n, createdByUserId: seed.ownerId },
  ]);
  for (let index = 0; index < 6; index += 1) {
    await db.insert(s.nfseSeriesAdjustments).values({ companyId: seed.companyId, seriesId: homologation.id, oldNextNumber: BigInt(2 + index * 2), newNextNumber: BigInt(3 + index * 2),
      reason: `Ajuste ${index + 1}`, actorUserId: seed.ownerId, createdAt: new Date(Date.UTC(2026, 10, 1 + index)) });
  }
  const [auditService] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Auditoria', suggestedUnitPrice: '900.00' }).returning();
  const [cityProfile] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'Auditoria SP', scope: 'SERVICE_MUNICIPALITY', serviceId: auditService.id, municipalityIbgeCode: '3550308', isDefault: true, createdByUserId: seed.ownerId }).returning();
  await db.insert(s.nfseTaxProfileRevisions).values({ companyId: seed.companyId, profileId: cityProfile.id, revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '5.0000', notes: 'x'.repeat(300), createdByUserId: seed.ownerId });
  const [otherCity] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'Auditoria RJ', scope: 'SERVICE_MUNICIPALITY', serviceId: auditService.id, municipalityIbgeCode: '3304557', isDefault: true, createdByUserId: seed.ownerId }).returning();
  await db.insert(s.nfseTaxProfileRevisions).values({ companyId: seed.companyId, profileId: otherCity.id, revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '2.0000', createdByUserId: seed.ownerId });
  const [inactive] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'Regra antiga', scope: 'COMPANY', status: 'INACTIVE', isDefault: false, createdByUserId: seed.ownerId }).returning();
  await db.insert(s.nfseTaxProfileRevisions).values({ companyId: seed.companyId, profileId: inactive.id, revision: 1, effectiveFrom: '2025-01-01', issRatePercent: '1.0000', createdByUserId: seed.ownerId });
}, 90_000);

afterAll(async () => { await close?.(); });

/** Serviço direto como gestaonf_app, na empresa do teste (Spec RLS 00, R23). */
const fiscalInCompany = () => withContext(app.get(FiscalService), companyContext(seed.companyId, seed.ownerId));

describe('FiscalService.taxProfilesOverview', () => {
  it('escolhe a revisão vigente pela maior vigência até hoje e a próxima pela menor vigência futura', async () => {
    const overview = await fiscalInCompany().taxProfilesOverview(seed.companyId, '2026-12-07');
    const profile = overview.find((row) => row.id === profileId);
    expect(profile).toMatchObject({ id: profileId, name: 'ISS consultoria', scope: 'SERVICE', serviceName: 'Consultoria contábil', isDefault: true, status: 'ACTIVE' });
    expect(profile?.current).toMatchObject({ revision: 2, effectiveFrom: '2026-07-01', issRatePercent: '3.5000' });
    expect(profile?.next).toMatchObject({ revision: 3, effectiveFrom: '2027-01-01' });
  });

  it('no próprio dia da vigência a revisão já vale; antes da primeira, não há vigente', async () => {
    const onDay = (await fiscalInCompany().taxProfilesOverview(seed.companyId, '2027-01-01')).find((row) => row.id === profileId);
    expect(onDay?.current).toMatchObject({ revision: 3 });
    expect(onDay?.next).toMatchObject({ revision: 4 });
    const before = (await fiscalInCompany().taxProfilesOverview(seed.companyId, '2025-12-31')).find((row) => row.id === profileId);
    expect(before?.current).toBeNull();
    expect(before?.next).toMatchObject({ revision: 1 });
  });

  it('o aviso de sugestão comercial é a mesma constante usada na prévia', () => {
    expect(TAX_SUGGESTION_NOTICE).toBe('Sugestões comerciais. A emissão fiscal ainda deve validar município, regime, retenções e leiaute vigente.');
  });
});

/** Cliente nacional que falha a qualquer acesso: prova que a consulta não chama a API externa. */
const forbiddenClient = new Proxy({}, { get() { throw new Error('Chamada externa proibida no teste'); } }) as unknown as NationalNfseClient;
const companyTool = () => {
  const tool = createCompanyTool(app.get(CompaniesService), app.get(CertificateService),
    new NfseReadinessService(app.get(DatabaseService), app.get(CertificateService), forbiddenClient));
  // Chamada direta à ferramenta: o orquestrador a roda no contexto da empresa da execução (Spec RLS 00, R16).
  return { ...tool, run: (ctx: Parameters<typeof tool.run>[0], args: Parameters<typeof tool.run>[1]) => asCompany(ctx.companyId, ctx.userId, () => tool.run(ctx, args)) };
};

describe('consultar_empresa', () => {
  it('devolve cadastro, certificado e prontidão ao titular, sem detalhes técnicos do certificado', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const result = await companyTool().run(ctx, {});
    expect(result.output.empresa).toMatchObject({
      nomeFantasia: 'Empresa Fiscal', razaoSocial: 'Empresa Fiscal Ltda', cnpj: '11.222.333/0001-81', inscricaoMunicipal: '123456',
      endereco: { logradouro: 'Rua das Flores', numero: '100', complemento: 'Sala 2', bairro: 'Centro', cep: '01001-000', municipio: 'São Paulo', uf: 'SP' },
      opcaoSimples: '3 - ME/EPP', apuracaoIbsCbs: 'Ambos pelo Simples Nacional', tipoEmissao: 'Homologação', temLogo: false,
    });
    expect(result.output.certificado).toMatchObject({ situacao: 'Ativo', validoAte: expect.stringMatching(/^\d{2}\/\d{2}\/\d{4}$/) });
    expect((result.output.certificado as { diasParaVencer: number }).diasParaVencer).toBeGreaterThanOrEqual(99);
    expect(result.output.prontidao).toMatchObject({ ambiente: 'Homologação', pronto: expect.any(Boolean) });
    expect(result.memory).toContain('pronta para emitir: ');
    expect(result.memory).toContain('(homologação)');
    expect((result.output.prontidao as { itens: unknown[] }).itens).toContainEqual({ item: 'Certificado A1 da empresa', situacao: 'OK', mensagem: expect.stringContaining('Cadastrado') });
    const text = JSON.stringify(result.output);
    for (const secret of ['f'.repeat(64), 'SERIE-SECRETA-123', 'SUJEITO SECRETO', 'EMISSOR SECRETO']) expect(text).not.toContain(secret);
    for (const personal of ['11.222.333/0001-81', '11222333000181', 'contato@empresa-fiscal.test']) expect(result.memory).not.toContain(personal);
  });

  it('observacaoIbsCbs: só ME/EPP com apuração diferente de "Ambos pelo Simples Nacional" (Spec IBS/CBS 12)', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const companyOf = eq(s.companies.id, seed.companyId);
    const observation = async () => (await companyTool().run(ctx, {})).output.empresa as Record<string, unknown>;
    try {
      await db.update(s.companies).set({ simplesNationalOption: '3', simplesIbsCbsRegime: null }).where(companyOf);
      expect(await observation()).toMatchObject({ observacaoIbsCbs: 'Necessário informar Ambos pelo Simples Nacional para notas a partir de 01/01/2027', apuracaoIbsCbs: null });
      for (const regime of ['2', '3']) {
        await db.update(s.companies).set({ simplesIbsCbsRegime: regime }).where(companyOf);
        expect(await observation()).toMatchObject({ observacaoIbsCbs: 'Apuração não atendida pelo GestãoNF' });
      }
      await db.update(s.companies).set({ simplesIbsCbsRegime: '1' }).where(companyOf);
      expect(await observation()).not.toHaveProperty('observacaoIbsCbs');
      await db.update(s.companies).set({ simplesNationalOption: '2', simplesIbsCbsRegime: null }).where(companyOf);
      expect(await observation()).not.toHaveProperty('observacaoIbsCbs');
    } finally {
      await db.update(s.companies).set({ simplesNationalOption: '3', simplesIbsCbsRegime: '1' }).where(companyOf);
    }
  });

  it('omite a prontidão de quem só tem company.access e mostra para quem tem fiscal.series', async () => {
    const onlyAccess = await seedMember(db, seed, 'COLLABORATOR', ['company.access']);
    const ctxAccess = await createNeroContext(db, { userId: onlyAccess, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    expect((await companyTool().run(ctxAccess, {})).output).not.toHaveProperty('prontidao');
    const withSeries = await seedMember(db, seed, 'COLLABORATOR', ['company.access', 'fiscal.series']);
    const ctxSeries = await createNeroContext(db, { userId: withSeries, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    expect((await companyTool().run(ctxSeries, {})).output).toHaveProperty('prontidao');
  });

  it('rotula a prontidão com o Tipo de emissão da empresa (produção), mesmo com série de homologação válida', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const companyOf = eq(s.companies.id, seed.companyId);
    await db.update(s.companies).set({ nfseEnvironment: 'PRODUCTION' }).where(companyOf);
    try {
      const result = await companyTool().run(ctx, {});
      expect(result.output.empresa).toMatchObject({ tipoEmissao: 'Produção' });
      expect(result.output.prontidao).toMatchObject({ ambiente: 'Produção' });
      expect(result.memory).toContain('(produção)');
      // As mensagens do serviço podem citar "Homologação" como orientação; os rótulos dos itens não.
      expect((result.output.prontidao as { itens: Array<{ item: string }> }).itens.map((row) => row.item).join('|').toLowerCase()).not.toContain('homologação');
    } finally {
      await db.update(s.companies).set({ nfseEnvironment: 'HOMOLOGATION' }).where(companyOf);
    }
  });

  it('certificado vencido e certificado ausente', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const certificateOf = eq(s.companyFiscalCertificates.companyId, seed.companyId);
    await db.update(s.companyFiscalCertificates).set({ notAfter: new Date(Date.now() - 86_400_000) }).where(certificateOf);
    expect((await companyTool().run(ctx, {})).output.certificado).toMatchObject({ situacao: 'Vencido', diasParaVencer: null });
    await db.update(s.companyFiscalCertificates).set({ status: 'DISABLED', disabledAt: new Date() }).where(certificateOf);
    expect((await companyTool().run(ctx, {})).output.certificado).toEqual({ situacao: 'Não cadastrado', validoAte: null, diasParaVencer: null });
    await db.update(s.companyFiscalCertificates).set({ status: 'ACTIVE', disabledAt: null, notAfter: new Date(Date.now() + 100 * 86_400_000) }).where(certificateOf);
  });
});

describe('consultar_empresa: a alíquota do Simples mora no controle (Spec Anexo IV D9, §12)', () => {
  it('a empresa não mostra mais a alíquota e a prontidão herda a pendência do controle', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const companyOf = eq(s.companies.id, seed.companyId);
    const itens = (output: Record<string, unknown>) => (output.prontidao as { itens: unknown[] }).itens;
    await db.update(s.companies).set({ simplesTotalTaxPercent: '6.00' }).where(companyOf); // valor antigo guardado: nunca aparece
    let extraProfileId: string | null = null;
    try {
      let result = await companyTool().run(ctx, {});
      expect(result.output.empresa).not.toHaveProperty('aliquotaSimples');
      expect(JSON.stringify(result.output.empresa)).not.toContain('6,00%');
      expect(itens(result.output)).toContainEqual({ item: 'Alíquota do Simples Nacional', situacao: 'Pendente',
        mensagem: 'Cadastre a Alíquota do Simples Nacional (tributos aproximados) num controle tributário, em Fiscal › Controle de tributação.' });
      const [extra] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'Padrão da empresa', scope: 'COMPANY', isDefault: true, createdByUserId: seed.ownerId }).returning();
      extraProfileId = extra.id;
      await db.insert(s.nfseTaxProfileRevisions).values({ companyId: seed.companyId, profileId: extra.id, revision: 1, effectiveFrom: '2026-01-01', simplesTotalTaxPercent: '6.00', createdByUserId: seed.ownerId });
      result = await companyTool().run(ctx, {});
      expect(itens(result.output)).toContainEqual({ item: 'Alíquota do Simples Nacional', situacao: 'OK', mensagem: 'Cadastrada no controle padrão da empresa inteira: 6,00%.' });
      await db.update(s.companies).set({ simplesNationalOption: '2' }).where(companyOf);
      expect((await companyTool().run(ctx, {})).output.empresa).not.toHaveProperty('aliquotaSimples');
    } finally {
      if (extraProfileId) {
        await db.delete(s.nfseTaxProfileRevisions).where(eq(s.nfseTaxProfileRevisions.profileId, extraProfileId));
        await db.delete(s.nfseTaxProfiles).where(eq(s.nfseTaxProfiles.id, extraProfileId));
      }
      await db.update(s.companies).set({ simplesTotalTaxPercent: null, simplesNationalOption: '3' }).where(companyOf);
    }
  });

  it('a descrição da empresa não fala da alíquota do Simples e a versão do prompt subiu (D24)', () => {
    expect(companyTool().description).not.toMatch(/al[ií]quota/i);
    expect(NERO_PROMPT_VERSION).not.toBe('2026-12-13.1');
  });
});

describe('consultar_empresa: anexo do Fator R (Spec Anexo IV D15)', () => {
  it('mostra o anexo da ME/EPP, "não informado" sem valor e omite a chave para MEI', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const companyOf = eq(s.companies.id, seed.companyId);
    try {
      await db.update(s.companies).set({ simplesNationalOption: '3', fatorRAnnex: 'V' }).where(companyOf);
      expect((await companyTool().run(ctx, {})).output.empresa).toMatchObject({ anexoFatorR: 'Anexo V' });
      await db.update(s.companies).set({ fatorRAnnex: 'III' }).where(companyOf);
      expect((await companyTool().run(ctx, {})).output.empresa).toMatchObject({ anexoFatorR: 'Anexo III' });
      await db.update(s.companies).set({ fatorRAnnex: null }).where(companyOf);
      expect((await companyTool().run(ctx, {})).output.empresa).toMatchObject({ anexoFatorR: 'não informado' });
      await db.update(s.companies).set({ simplesNationalOption: '2' }).where(companyOf);
      expect((await companyTool().run(ctx, {})).output.empresa).not.toHaveProperty('anexoFatorR');
    } finally {
      await db.update(s.companies).set({ simplesNationalOption: '3', fatorRAnnex: null }).where(companyOf);
    }
  });
});

/** Como em produção, a leitura passa pelo registro, que a executa sob o contexto da execução (Spec RLS 00, R16). */
const registered = (tool: ReadTool): ReadTool => new ToolRegistry().registerRead(tool).all()[0] as ReadTool;
const seriesTool = () => registered(createSeriesTool(app.get(FiscalService), app.get(CompaniesService)));
const taxTool = () => registered(createTaxProfilesTool(app.get(FiscalService), app.get(CompaniesService)));
const ownerContext = () => createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });

describe('consultar_series', () => {
  it('lista com a padrão primeiro, a compatibilidade e os números em texto', async () => {
    const result = await seriesTool().run(await ownerContext(), { ambiente: 'TODOS', numero_serie: null });
    const series = result.output.series as Array<Record<string, unknown>>;
    expect(result.output.total).toBe(3);
    expect(series[0]).toMatchObject({ numero: 1, ambiente: 'Homologação', padrao: true, situacao: 'Ativa', proximoNumero: '15', numeroInicial: '1', compativelComCadastro: true });
    expect(series.find((row) => row.numero === 1 && row.padrao === false)).toMatchObject({ compativelComCadastro: false });
    expect(series[0]).not.toHaveProperty('ajustes');
    expect(result.memory).toBe('Séries consultadas: 3; padrão de homologação 1.');
  });

  it('filtra por ambiente', async () => {
    const result = await seriesTool().run(await ownerContext(), { ambiente: 'PRODUCAO', numero_serie: null });
    expect((result.output.series as Array<{ numero: number }>).map((row) => row.numero)).toEqual([900]);
  });

  it('com número: todas as séries com esse número, a trava e os 5 ajustes mais recentes com autor', async () => {
    const result = await seriesTool().run(await ownerContext(), { ambiente: 'HOMOLOGACAO', numero_serie: 1 });
    const series = result.output.series as Array<{ padrao: boolean; travada: boolean; ajustes: Array<{ motivo: string; autor: string; de: string; para: string }> }>;
    expect(series).toHaveLength(2);
    const main = series.find((row) => row.padrao);
    expect(main?.travada).toBe(true);
    expect(main?.ajustes).toHaveLength(5);
    expect(main?.ajustes[0]).toMatchObject({ motivo: 'Ajuste 6', autor: 'Titular', de: '12', para: '13' });
  });
});

describe('consultar_tributacao', () => {
  it('mostra a revisão vigente, a próxima, o município por nome e o aviso', async () => {
    const ctx = { ...(await ownerContext()), today: '2026-12-07' };
    const result = await taxTool().run(ctx, { situacao: 'ATIVAS', busca: null });
    const rules = result.output.regras as Array<Record<string, unknown>>;
    expect(result.output.total).toBe(3);
    expect(result.output.aviso).toBe(TAX_SUGGESTION_NOTICE);
    expect(rules.find((rule) => rule.nome === 'ISS consultoria')).toMatchObject({
      alcance: 'Serviço', servico: 'Consultoria contábil', municipio: null, padrao: true, situacao: 'Ativa',
      vigente: { vigenteDesde: '01/07/2026', iss: '3,5%', inss: 'não informado', retencaoIssSugerida: 'Sim' },
      proxima: { vigenteDesde: '01/01/2027', iss: '4%', aliquotaSimples: '8,50%' },
    });
    expect(Object.keys(rules.find((rule) => rule.nome === 'ISS consultoria')?.vigente as object))
      .toEqual(['vigenteDesde', 'iss', 'inss', 'aliquotaSimples', 'retencaoIssSugerida', 'observacoes']);
    expect(rules.find((rule) => rule.nome === 'ISS consultoria')?.vigente).toMatchObject({ aliquotaSimples: 'não informado' });
    expect(rules.find((rule) => rule.nome === 'Auditoria SP')).toMatchObject({ alcance: 'Serviço e município', municipio: 'São Paulo' });
    expect(rules.find((rule) => rule.nome === 'Auditoria RJ')).toMatchObject({ municipio: '3304557' });
    const notes = (rules.find((rule) => rule.nome === 'Auditoria SP')?.vigente as { observacoes: string }).observacoes;
    expect(notes.length).toBeLessThanOrEqual(201);
    expect(result.memory).toBe('Regras de tributação consultadas: 3 (3 ativas).');
  });

  it('filtra por situação e busca pelo nome do serviço', async () => {
    const ctx = { ...(await ownerContext()), today: '2026-12-07' };
    expect((await taxTool().run(ctx, { situacao: 'INATIVAS', busca: null })).output.regras).toMatchObject([{ nome: 'Regra antiga', alcance: 'Empresa', situacao: 'Inativa' }]);
    expect((await taxTool().run(ctx, { situacao: 'TODAS', busca: 'auditoria' })).output.regras).toHaveLength(2);
  });
});

describe('catálogo do Nero: permissão da tela', () => {
  const C2_TOOLS = ['consultar_empresa', 'consultar_series', 'consultar_tributacao'];
  const visible = async (userId: string) => {
    const ctx = await createNeroContext(db, { userId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    return createTestNeroRegistry(app).readTools(ctx).map((tool) => tool.name).filter((name) => C2_TOOLS.includes(name)).sort();
  };

  it('cada ferramenta aparece só com a chave da tela; sales.create não abre nenhuma', async () => {
    expect(await visible(seed.ownerId)).toEqual(['consultar_empresa', 'consultar_series', 'consultar_tributacao']);
    expect(await visible(await seedMember(db, seed, 'COLLABORATOR', ['company.access']))).toEqual(['consultar_empresa']);
    expect(await visible(await seedMember(db, seed, 'COLLABORATOR', ['fiscal.series']))).toEqual(['consultar_series']);
    expect(await visible(await seedMember(db, seed, 'COLLABORATOR', ['fiscal.tax']))).toEqual(['consultar_tributacao']);
    expect(await visible(await seedMember(db, seed, 'COLLABORATOR', ['sales.access', 'sales.create']))).toEqual([]);
  });
});

describe('dados ausentes', () => {
  it('empresa sem séries e sem regras devolve listas vazias; número de série inexistente devolve vazio', async () => {
    const empty = await seedCompany(db, 'Empresa Vazia');
    const ctx = await createNeroContext(db, { userId: empty.ownerId, companyId: empty.companyId, companyName: 'Empresa Vazia' });
    expect((await seriesTool().run(ctx, { ambiente: 'TODOS', numero_serie: null })).output).toEqual({ series: [], total: 0, mais: 0 });
    expect((await taxTool().run(ctx, { situacao: 'TODAS', busca: null })).output).toMatchObject({ regras: [], total: 0 });
    expect((await companyTool().run(ctx, {})).output.certificado).toEqual({ situacao: 'Não cadastrado', validoAte: null, diasParaVencer: null });
    const owner = await ownerContext();
    expect((await seriesTool().run(owner, { ambiente: 'TODOS', numero_serie: 4321 })).output).toEqual({ series: [], total: 0, mais: 0 });
  });
});

describe('regressões de revisão (memória, data da empresa, busca, limite e prontidão)', () => {
  let other: Awaited<ReturnType<typeof seedCompany>>;
  const otherContext = () => createNeroContext(db, { userId: other.ownerId, companyId: other.companyId, companyName: 'Empresa Séries' });

  beforeAll(async () => {
    other = await seedCompany(db, 'Empresa Séries');
    await db.update(s.companies).set({ taxId: '11444777000161', cityName: 'São Paulo', cityIbgeCode: '3550308', stateCode: 'SP' }).where(eq(s.companies.id, other.companyId));
    const base = { companyId: other.companyId, environment: 'HOMOLOGATION', initialNumber: 1n, nextNumber: 1n, createdByUserId: other.ownerId };
    await db.insert(s.nfseSeries).values([
      { ...base, issuerTaxIdSnapshot: '11444777000161', municipalityIbgeCode: '3550308', seriesNumber: 5, isDefault: true },
      // mesmo CNPJ, município diferente
      { ...base, issuerTaxIdSnapshot: '11444777000161', municipalityIbgeCode: '3304557', seriesNumber: 6 },
    ]);
    // padrão com CNPJ antigo (incompatível), inserida depois: é a mais recente e tem o menor número, então vem primeiro em qualquer ordenação
    await db.insert(s.nfseSeries).values({ ...base, issuerTaxIdSnapshot: '11222333000181', municipalityIbgeCode: '3550308', seriesNumber: 3, isDefault: true });
    for (let index = 0; index < 9; index += 1) {
      await db.insert(s.nfseSeries).values({ ...base, issuerTaxIdSnapshot: '11444777000161', municipalityIbgeCode: '3550308', seriesNumber: 100 + index });
    }
    for (let index = 0; index < 11; index += 1) {
      await db.insert(s.nfseTaxProfiles).values({ companyId: other.companyId, name: `Regra ${index}`, scope: 'COMPANY', isDefault: false, createdByUserId: other.ownerId });
    }
  }, 60_000);

  it('a memória das séries escolhe a padrão compatível e não afirma "nenhuma" quando o ambiente é só produção', async () => {
    const all = await seriesTool().run(await otherContext(), { ambiente: 'TODOS', numero_serie: null });
    expect(all.memory).toBe('Séries consultadas: 12; padrão de homologação 5.');
    const production = await seriesTool().run(await ownerContext(), { ambiente: 'PRODUCAO', numero_serie: null });
    expect(production.memory).toBe('Séries consultadas: 1; padrão de homologação não consultado.');
  });

  it('compatibilidade exige CNPJ e município', async () => {
    const result = await seriesTool().run(await otherContext(), { ambiente: 'TODOS', numero_serie: 6 });
    expect(result.output.series).toMatchObject([{ numero: 6, compativelComCadastro: false }]);
    const five = await seriesTool().run(await otherContext(), { ambiente: 'TODOS', numero_serie: 5 });
    expect(five.output.series).toMatchObject([{ numero: 5, compativelComCadastro: true }]);
  });

  it('o limite de 10 itens informa total e mais, nas séries e nas regras', async () => {
    const series = (await seriesTool().run(await otherContext(), { ambiente: 'TODOS', numero_serie: null })).output;
    expect(series).toMatchObject({ total: 12, mais: 2 });
    expect(series.series).toHaveLength(10);
    const rules = (await taxTool().run({ ...(await otherContext()), today: '2026-12-07' }, { situacao: 'TODAS', busca: null })).output;
    expect(rules).toMatchObject({ total: 11, mais: 1 });
    expect(rules.regras).toHaveLength(10);
  });

  it('a revisão vigente usa a data da empresa (ctx.today), não a data do relógio', async () => {
    const ctx = { ...(await ownerContext()), today: '2027-03-01' };
    const rule = ((await taxTool().run(ctx, { situacao: 'ATIVAS', busca: null })).output.regras as Array<Record<string, unknown>>).find((row) => row.nome === 'ISS consultoria');
    expect(rule).toMatchObject({ vigente: { vigenteDesde: '01/01/2027', iss: '4%' }, proxima: { vigenteDesde: '01/06/2027', iss: '5%' } });
  });

  it('a busca também encontra pelo nome do serviço', async () => {
    const ctx = { ...(await ownerContext()), today: '2026-12-07' };
    expect((await taxTool().run(ctx, { situacao: 'TODAS', busca: 'contábil' })).output.regras).toMatchObject([{ nome: 'ISS consultoria', servico: 'Consultoria contábil' }]);
  });

  it('quem tem company.access e sales.nfse_issue recebe a prontidão', async () => {
    const userId = await seedMember(db, seed, 'COLLABORATOR', ['company.access', 'sales.nfse_issue']);
    const ctx = await createNeroContext(db, { userId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    expect((await companyTool().run(ctx, {})).output).toHaveProperty('prontidao');
  });
});

describe('prompt: empresa e fiscal', () => {
  const text = buildInstructions({ companies: [{ label: 'Empresa Fiscal', today: '2026-12-07' }], focus: 'Empresa Fiscal', canWrite: true, pendingSummaries: [], confirmation: 'TEXT' });

  it('a constante do texto fixo é a aprovada', () => {
    expect(ONLY_ON_WEB_GUIDANCE).toBe('Por segurança, isso só pode ser feito no GestãoNF');
  });

  it('consultas e lista de NOT_ALLOWED_GUIDANCE incluem os temas novos', () => {
    expect(text).toContain('dados da empresa e do certificado, séries e numeração da nota, regras de tributação, usuários e convites desta empresa');
    const notAllowedRule = text.split('\n').find((line) => line.includes(NOT_ALLOWED_GUIDANCE));
    expect(notAllowedRule).toContain('consultar dados da empresa, séries e numeração ou regras de tributação');
  });

  it('alterações de empresa e fiscal recebem o texto fixo com a tela', () => {
    for (const screen of ['em Empresa.', 'em Empresa → Certificado digital.', 'em Fiscal → Séries e numeração.', 'em Fiscal → Controle de tributação.']) {
      expect(text).toContain(`${ONLY_ON_WEB_GUIDANCE}, ${screen}`);
    }
    expect(text).toContain('As alíquotas de tributação são sugestões comerciais');
  });

  it('a versão do prompt segue o formato AAAA-MM-DD.N', () => {
    expect(NERO_PROMPT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
});

describe('catálogo do Nero: ferramentas fiscais no registro de produção (Nero NFS-e T12)', () => {
  it('createToolRegistry registra as operações fiscais', async () => {
    const ctx = await createNeroContext(db, { userId: seed.ownerId, companyId: seed.companyId, companyName: 'Empresa Fiscal' });
    const registry = createTestNeroRegistry(app);
    const names = [...registry.writeOperations(ctx), ...registry.readTools(ctx)].map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['emitir_nfse', 'corrigir_nfse', 'cancelar_nfse', 'enviar_nota']));
  });
});
