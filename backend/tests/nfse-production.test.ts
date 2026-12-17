import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { ConflictException, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createTestDatabase, seedMember } from './helpers/crm-test-env.js';
import * as s from '@gestaonf/database/schema';
import { companyHasPendingFiscalWork, pendingDpsQuery, pendingEventQuery } from '../src/fiscal/company-fiscal-lock.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import type { DatabaseService } from '../src/database/database.module.js';
import { type OperatorAlert } from '../src/jobs/nfse-worker.service.js';
import { emissionDocuments, saleNoteFiles } from '../src/fiscal/nfse-sale-notes.js';
import { NfseRejectionsService } from '../src/fiscal/nfse-rejections.service.js';
import { NationalNfseClient, NationalTransportError, classifyTransportFailure, nationalErrorCodes, transmit } from '../src/fiscal/nfse-national.client.js';
import { ACCESS_KEY_PATTERN, SIMPLES_TOTAL_TAX_CONTRACT_ERROR, buildDps, requiresIbsCbs, signXml, validateFiscalXml } from '../src/fiscal/nfse-contract.js';
import { nfsePreviewSchema } from '../src/fiscal/nfse.schemas.js';
import { buildCancellationRequest, signEvent, validateEventXml } from '../src/fiscal/nfse-event-contract.js';
import { PDFDocument as PdfLib } from 'pdf-lib';
import { danfseContent, danfseFlow, danfseMeasure, nfseDocumentPdf } from '../src/fiscal/nfse-pdf.js';
import { DANFSE, DANFSE_BLOCKS, DANFSE_HEADER } from '../src/fiscal/danfse-layout.js';
import { NFSE_MESSAGES, withSefinDetail } from '../src/fiscal/nfse-messages.js';
import { NFSE_ENVIRONMENTS, asNfseEnvironment, environmentConfig, ibsCbsEnabled } from '../src/fiscal/nfse-environments.js';
import { ALT_SCHEMA_DIR, CITY, enableHomologation, HOMOLOGATION_BASE_URL, PRODUCTION_BASE_URL, TEST_PRODUCTION_HOST, COMPETENCE, emitAndAuthorize, officialNfseResponse, sefinStub, type SefinRequest, inJob, legacyAdminSalesService, accessKey, addSeries, createConfirmedSale, createIsolatedDatabase, createWorld, enableProduction, lookupStub, salesService, seedCancellationEvent, type NationalCall, testCredential, testPfx, fiscalServices, newCnpj, type World, type Sale, previewAndEmit, allowLegacyMultipleServices, seedEmission, setCompanyEnvironment, setMeEpp, preserveFiscalEnv, nfseWorkerOf, saleCancellationService, restoreProduction, withoutProductionPackage, holdCompanyLock, waitForLockWait, saleRowIsFree, setItemsTax as setTaxSnapshot, type TestDb } from './nfse-fixtures.js';

let database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let db: TestDb;
beforeAll(async () => { database = await createIsolatedDatabase('nfse_production'); db = database.db; });
afterAll(async () => { await database?.drop(); });
let restoreEnv: () => void;
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreProduction(); restoreEnv(); });

describe('fixtures fiscais', () => {
  it('cria empresa, série do ambiente pedido e venda confirmada', async () => {
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    expect(world.series.environment).toBe('PRODUCTION');
    expect(sale.status).toBe('CONFIRMED');
    const [company] = await db.select().from(s.companies).where(eq(s.companies.id, world.company));
    expect(company.nfseEnvironment).toBe('PRODUCTION');
  });
});

describe('mensagens fixas (D5)', () => {
  it('mantém os textos exatos da Spec', () => {
    expect(NFSE_MESSAGES).toEqual({
      SERIES_NOT_FOUND: 'Série não encontrada',
      DPS_NUMBER_TAKEN: 'Essa numeração já está preenchida, busque a sequência correta para emitir a nota',
      SEFIN_CONNECTION: 'Não foi possível conectar à SEFIN Nacional. Nada foi emitido. Tente novamente em alguns minutos.',
      SEFIN_CERTIFICATE: 'A SEFIN Nacional recusou o certificado da empresa. Nada foi emitido. Confira se o certificado A1 é o e-CNPJ da empresa e está válido.',
      CANCEL_DEADLINE: 'O prazo definido pelo município para cancelar esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.',
      SUBSTITUTION_DEADLINE: 'O prazo definido pelo município para substituir esta nota terminou. Solicite a análise fiscal do cancelamento no Portal Nacional da NFS-e.',
      COMPETENCE_2027_UNSUPPORTED: 'Notas com competência a partir de 01/01/2027 ainda não podem ser emitidas: o GestãoNF está se adequando ao IBS/CBS do Simples Nacional.',
      ISS_WITHHOLDING_MUNICIPALITY: 'A SEFIN recusou a retenção do ISS: o município não prevê retenção para este serviço ou este cliente. Nada foi emitido. Revise a Retenção do ISS no controle tributário do serviço e emita de novo.',
      NFSE_COMPANY_LOCKED: 'Nota travada, aguarde.',
      PRODUCTION_UNAVAILABLE: 'Emissão de nota real indisponível no momento. Contate o suporte.',
    });
    expect(withSefinDetail('SEFIN_CONNECTION', 'HTTP 503')).toBe(`${NFSE_MESSAGES.SEFIN_CONNECTION}\nHTTP 503`);
    expect(withSefinDetail('SEFIN_CONNECTION', null)).toBe(NFSE_MESSAGES.SEFIN_CONNECTION);
  });
});

describe('host por ambiente (teste 7)', () => {
  it('homologação aceita só o host de Produção Restrita', () => {
    process.env.NFSE_HOMOLOGATION_ENABLED = 'true';
    process.env.NFSE_SEFIN_HOMOLOGATION_URL = `${HOMOLOGATION_BASE_URL}/`;
    expect(environmentConfig('HOMOLOGATION')).toMatchObject({ available: true, reason: null, tpAmb: '2', baseUrl: HOMOLOGATION_BASE_URL });
    process.env.NFSE_SEFIN_HOMOLOGATION_URL = PRODUCTION_BASE_URL;
    expect(environmentConfig('HOMOLOGATION')).toMatchObject({ available: false, reason: 'URL_INVALID', baseUrl: null });
  });
  it('produção sem pacote registrado fica indisponível', () => {
    withoutProductionPackage();
    Object.assign(process.env, { NFSE_PRODUCTION_ENABLED: 'true', NFSE_SEFIN_PRODUCTION_URL: PRODUCTION_BASE_URL });
    expect(environmentConfig('PRODUCTION')).toMatchObject({ available: false, reason: 'PACKAGE_MISSING' });
  });
  it('produção aceita só o host registrado, na porta 443, e exige a flag', () => {
    enableProduction();
    expect(environmentConfig('PRODUCTION')).toMatchObject({ available: true, tpAmb: '1', baseUrl: PRODUCTION_BASE_URL });
    process.env.NFSE_SEFIN_PRODUCTION_URL = HOMOLOGATION_BASE_URL;
    expect(environmentConfig('PRODUCTION').reason).toBe('URL_INVALID');
    process.env.NFSE_SEFIN_PRODUCTION_URL = `https://${TEST_PRODUCTION_HOST}:8443/SefinNacional`;
    expect(environmentConfig('PRODUCTION').reason).toBe('URL_INVALID');
    process.env.NFSE_SEFIN_PRODUCTION_URL = PRODUCTION_BASE_URL;
    process.env.NFSE_PRODUCTION_ENABLED = 'false';
    expect(environmentConfig('PRODUCTION').reason).toBe('DISABLED');
  });
  it('recusa ambiente desconhecido', () => {
    expect(asNfseEnvironment('PRODUCTION')).toBe('PRODUCTION');
    expect(() => asNfseEnvironment('DEV')).toThrow('Ambiente fiscal desconhecido.');
    expect(NFSE_ENVIRONMENTS.HOMOLOGATION.allowedHost).toBe('sefin.producaorestrita.nfse.gov.br');
  });
});

describe('cliente por ambiente (teste 7)', () => {
  it('monta a URL do ambiente e recusa host de outro ambiente', () => {
    enableProduction();
    const client = new NationalNfseClient();
    expect(client.configuration('PRODUCTION')).toBe(PRODUCTION_BASE_URL);
    process.env.NFSE_SEFIN_PRODUCTION_URL = HOMOLOGATION_BASE_URL;
    expect(() => client.configuration('PRODUCTION')).toThrow(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
  });
  it('envio sem probe exige o ambiente disponível', async () => {
    withoutProductionPackage();
    process.env.NFSE_CONTRACT_CONFIRMED = 'true';
    const credential = { pfx: Buffer.alloc(0), passphrase: '' };
    await expect(new NationalNfseClient().call('PRODUCTION', 'POST', '/nfse', credential, '<DPS/>')).rejects.toThrow(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
  });
  it('com pacote e URL válidos, só a trava de call() barra o envio (flag desligada ou contrato não confirmado)', async () => {
    enableProduction();
    const client = new NationalNfseClient();
    const credential = { pfx: Buffer.alloc(0), passphrase: '' };
    expect(client.configuration('PRODUCTION')).toBe(PRODUCTION_BASE_URL);
    process.env.NFSE_CONTRACT_CONFIRMED = 'true';
    process.env.NFSE_PRODUCTION_ENABLED = 'false';
    expect(client.configuration('PRODUCTION')).toBe(PRODUCTION_BASE_URL); // a URL não depende da flag
    await expect(client.call('PRODUCTION', 'POST', '/nfse', credential, '<DPS/>')).rejects.toThrow(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
    await expect(client.call('PRODUCTION', 'GET', '/dps/1', credential)).rejects.toThrow(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
    process.env.NFSE_PRODUCTION_ENABLED = 'true';
    process.env.NFSE_CONTRACT_CONFIRMED = 'false';
    await expect(client.call('PRODUCTION', 'POST', '/nfse', credential, '<DPS/>')).rejects.toThrow(NFSE_MESSAGES.PRODUCTION_UNAVAILABLE);
    process.env.NFSE_CONTRACT_CONFIRMED = 'true';
    process.env.NFSE_HOMOLOGATION_ENABLED = 'false';
    await expect(client.call('HOMOLOGATION', 'POST', '/nfse', credential, '<DPS/>')).rejects.toThrow('O envio em homologação precisa estar configurado e habilitado.');
  });
});

describe('contrato por ambiente', () => {
  it('valida no XSD do pacote do ambiente e recusa ambiente sem pacote', async () => {
    withoutProductionPackage();
    await expect(validateFiscalXml('<DPS/>', 'DPS', 'PRODUCTION')).rejects.toThrow('Pacote fiscal do ambiente não registrado.');
    enableProduction();
    expect((await validateFiscalXml('<DPS xmlns="http://www.sped.fazenda.gov.br/nfse"/>', 'DPS', 'PRODUCTION')).valid).toBe(false);
    expect((await validateFiscalXml('<DPS xmlns="http://www.sped.fazenda.gov.br/nfse"/>', 'DPS', 'HOMOLOGATION')).valid).toBe(false);
  });
  it('cada ambiente valida no próprio pacote, alternando, sem misturar o cache', async () => {
    enableProduction();
    NFSE_ENVIRONMENTS.PRODUCTION.schemaDir = ALT_SCHEMA_DIR; // restaurado pelo afterEach (restoreProduction)
    const xml = '<DPS xmlns="http://www.sped.fazenda.gov.br/nfse"/>';
    expect((await validateFiscalXml(xml, 'DPS', 'PRODUCTION')).valid).toBe(true);
    expect((await validateFiscalXml(xml, 'DPS', 'HOMOLOGATION')).valid).toBe(false);
    expect((await validateFiscalXml(xml, 'DPS', 'PRODUCTION')).valid).toBe(true);
  });
  it('IBS/CBS: início em 2027 e flag por ambiente', () => {
    const restore = preserveFiscalEnv();
    try {
      expect(requiresIbsCbs('2026-12-31')).toBe(false);
      expect(requiresIbsCbs('2027-01-01')).toBe(true);
      delete process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED;
      expect(ibsCbsEnabled('HOMOLOGATION')).toBe(false);
      process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED = 'true';
      expect(ibsCbsEnabled('HOMOLOGATION')).toBe(true);
      delete process.env.NFSE_IBSCBS_PRODUCTION_ENABLED;
      expect(ibsCbsEnabled('PRODUCTION')).toBe(false);
      process.env.NFSE_IBSCBS_PRODUCTION_ENABLED = 'true';
      expect(ibsCbsEnabled('PRODUCTION')).toBe(true);
    } finally { restore(); }
  });
  it('pedido de evento leva tpAmb do ambiente (teste 3)', () => {
    const taxId = newCnpj();
    for (const [environment, tpAmb] of [['PRODUCTION', '1'], ['HOMOLOGATION', '2']] as const) {
      const xml = buildCancellationRequest({ accessKey: accessKey(taxId, 1), authorTaxId: taxId, reasonCode: '1', reasonText: 'Erro de digitação no valor', environment, at: new Date('2026-12-07T12:00:00Z') });
      expect(xml).toContain(`<tpAmb>${tpAmb}</tpAmb>`);
    }
  });
});

describe('prévia por ambiente', () => {
  it('produção sem série: "Série não encontrada", sem reserva (teste 4)', async () => {
    enableProduction();
    const world = await createWorld(db);
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.environment).toBe('PRODUCTION');
    expect(preview.issues).toContainEqual(expect.objectContaining({ code: 'SERIES_NOT_FOUND', message: NFSE_MESSAGES.SERIES_NOT_FOUND }));
    await expect(services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID())).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toHaveLength(0);
    const [series] = await db.select().from(s.nfseSeries).where(eq(s.nfseSeries.id, world.series.id));
    expect(series.nextNumber).toBe(1n);
  });

  it('flag desligada: competência de 2027 bloqueia a prévia nos dois ambientes (teste 6)', async () => {
    for (const environment of ['HOMOLOGATION', 'PRODUCTION'] as const) {
      enableProduction();
      delete process.env.NFSE_IBSCBS_HOMOLOGATION_ENABLED;
      delete process.env.NFSE_IBSCBS_PRODUCTION_ENABLED;
      const world = await createWorld(db, environment);
      const sale = await createConfirmedSale(db, world);
      const services = fiscalServices(db, world);
      const blocked = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), { competence: '2027-01-01' });
      expect(blocked.issues.filter(i => i.code === 'COMPETENCE_2027_UNSUPPORTED')).toEqual([expect.objectContaining({ message: NFSE_MESSAGES.COMPETENCE_2027_UNSUPPORTED })]);
      expect(blocked.canEmit).toBe(false);
      const allowed = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), { competence: COMPETENCE });
      expect(allowed.issues.map(i => i.code)).not.toContain('COMPETENCE_2027_UNSUPPORTED');
      expect(allowed.canEmit).toBe(true);
    }
  });

  it('produção sem pacote registrado: "Emissão de nota real indisponível" (RF-12)', async () => {
    withoutProductionPackage();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.emissionIssues).toContainEqual(expect.objectContaining({ code: 'PRODUCTION_UNAVAILABLE', message: NFSE_MESSAGES.PRODUCTION_UNAVAILABLE }));
    expect(preview.canEmit).toBe(false);
  });

  it('substituição usa o ambiente e a série da nota original (RF-01)', async () => {
    enableProduction();
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1, substitutionOpen: { reasonCode: '01', reasonText: null, saleVersion: sale.version } });
    await addSeries(db, world, 'PRODUCTION');
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.substitution).toBeTruthy();
    expect(preview.environment).toBe('HOMOLOGATION');
    expect(preview.series?.id).toBe(world.series.id);
  });
});

describe('emissão por ambiente (teste 1)', () => {
  it('empresa em produção: solicitação e DPS gravadas em PRODUCTION', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const emission = await previewAndEmit(fiscalServices(db, world), world, sale.id);
    expect(emission.environment).toBe('PRODUCTION');
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(dps).toMatchObject({ environment: 'PRODUCTION', seriesId: world.series.id, status: 'RESERVED' });
  });
  it('troca do Tipo de emissão entre prévia e emissão: 409 sem reserva', async () => {
    enableProduction();
    const world = await createWorld(db);
    await addSeries(db, world, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.canEmit).toBe(true);
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    await expect(services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID())).rejects.toBeInstanceOf(ConflictException);
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toHaveLength(0);
  });
  it('teste 9 (D4): nota de homologação trava a venda em produção; após o cancelamento, emite em produção encadeada', async () => {
    enableProduction();
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const { document, emission: homologation } = await emitAndAuthorize(services, world, sale.id);
    expect(document!.environment).toBe('HOMOLOGATION');
    const production = await addSeries(db, world, 'PRODUCTION');
    await setCompanyEnvironment(db, world, 'PRODUCTION');

    // Bloqueio: a cobertura dos itens não separa ambientes (D4).
    const blocked = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(blocked.canEmit).toBe(false);
    expect([...blocked.issues, ...blocked.emissionIssues]).toContainEqual(expect.objectContaining({ code: 'NFSE_ALREADY_AUTHORIZED' }));
    const error = await services.issuance.emit(world.company, world.owner, sale.id, blocked.id, randomUUID()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject({ code: 'NFSE_NOT_READY', issues: expect.arrayContaining([expect.objectContaining({ code: 'NFSE_ALREADY_AUTHORIZED' })]) });
    expect(await db.select().from(s.nfseDps).where(and(eq(s.nfseDps.companyId, world.company), eq(s.nfseDps.environment, 'PRODUCTION')))).toHaveLength(0);
    expect((await db.select().from(s.nfseSeries).where(eq(s.nfseSeries.id, production.id)))[0].nextNumber).toBe(1n);

    // Cancelamento registrado no ambiente do documento libera a venda.
    const event = await services.actions.requestCancellation(world.company, world.owner, document!.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    expect(calls.at(-1)).toMatchObject({ environment: 'HOMOLOGATION' });

    const { emission, dps, document: real, outcome } = await emitAndAuthorize(services, world, sale.id);
    expect(outcome).toBe('DONE');
    expect(emission.environment).toBe('PRODUCTION');
    expect(dps).toMatchObject({ environment: 'PRODUCTION', seriesId: production.id });
    expect(real).toMatchObject({ environment: 'PRODUCTION', status: 'AUTHORIZED' });
    expect(calls.at(-1)).toMatchObject({ environment: 'PRODUCTION', url: `${PRODUCTION_BASE_URL}/nfse` });
    expect(calls.at(-1)!.xml).toContain('<tpAmb>1</tpAmb>');
    // Decisão 6 da E2: a nova tentativa encadeia na emissão anterior, mesmo em outro ambiente.
    const [request] = await db.select().from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, emission.id));
    expect(request.previousEmissionId).toBe(homologation.id);
  }, 30_000); // duas emissões e um cancelamento reais; sob a suíte inteira em paralelo passa dos 5 s padrão
  it('substituição de nota de homologação com a empresa em produção: emite e processa em homologação', async () => {
    enableProduction();
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const production = await addSeries(db, world, 'PRODUCTION');
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    await services.actions.openSubstitution(world.company, world.owner, document!.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' });

    const { emission, dps, document: substitute, outcome } = await emitAndAuthorize(services, world, sale.id);
    expect(outcome).toBe('DONE');
    expect(emission.environment).toBe('HOMOLOGATION');
    expect(dps).toMatchObject({ environment: 'HOMOLOGATION', seriesId: world.series.id });
    expect(calls.at(-1)).toMatchObject({ environment: 'HOMOLOGATION', url: `${HOMOLOGATION_BASE_URL}/nfse` });
    expect(calls.at(-1)!.xml).toContain('<tpAmb>2</tpAmb>');
    expect(calls.at(-1)!.xml).toContain(`<chSubstda>${document!.accessKey}</chSubstda>`);
    expect(substitute).toMatchObject({ environment: 'HOMOLOGATION', status: 'AUTHORIZED' });
    const [original] = await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document!.id));
    expect(original.status).toBe('SUBSTITUTED');
    const [series] = await db.select().from(s.nfseSeries).where(eq(s.nfseSeries.id, production.id));
    expect(series.nextNumber).toBe(1n); // a série de produção não é tocada
  });
});

describe('worker por ambiente (testes 1 e 3)', () => {
  it('envia ao endpoint de produção com tpAmb 1 e grava o documento em PRODUCTION', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const { document, outcome } = await emitAndAuthorize(fiscalServices(db, world, sefinStub(calls)), world, sale.id);
    expect(outcome).toBe('DONE');
    expect(calls).toEqual([expect.objectContaining({ environment: 'PRODUCTION', method: 'POST', url: `${PRODUCTION_BASE_URL}/nfse` })]);
    expect(calls[0].xml).toContain('<tpAmb>1</tpAmb>');
    expect(document).toMatchObject({ environment: 'PRODUCTION', status: 'AUTHORIZED' });
  });
  it('retorno com tpAmb divergente não grava documento', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const { dps, document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub(calls, xml => officialNfseResponse(xml, { tpAmb: '2' }))), world, sale.id);
    expect(document).toBeUndefined();
    const [current] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.id, dps.id));
    expect(current.status).toBe('UNKNOWN');
    expect(current.lastError).toContain('ambiente');
  });
});

describe('eventos por ambiente (testes 2 e 3)', () => {
  it('nota de homologação: cancelamento segue em homologação com a empresa em produção', async () => {
    enableProduction();
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    await addSeries(db, world, 'PRODUCTION');
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    const sent = calls.at(-1)!;
    expect(sent).toMatchObject({ environment: 'HOMOLOGATION', method: 'POST', url: `${HOMOLOGATION_BASE_URL}/nfse/${document.accessKey}/eventos` });
    expect(sent.xml).toContain('<tpAmb>2</tpAmb>');
    const [cancelled] = await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id));
    expect(cancelled.status).toBe('CANCELLED');
  });
  it('nota real: substituição liberada e cancelamento com tpAmb 1 no endpoint de produção (RF-10)', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    expect((await services.actions.openSubstitution(world.company, world.owner, document.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' })).documentId).toBe(document.id);
    await services.actions.discardSubstitution(world.company, world.owner, document.id);
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    expect(calls.at(-1)).toMatchObject({ environment: 'PRODUCTION', url: `${PRODUCTION_BASE_URL}/nfse/${document.accessKey}/eventos` });
    expect(calls.at(-1)!.xml).toContain('<tpAmb>1</tpAmb>');
  });
});

describe('prontidão por ambiente (teste 4 e RF-12)', () => {
  it('produção sem série: "Série não encontrada" na prontidão e no teste de conexão', async () => {
    enableProduction();
    const world = await createWorld(db);
    await setCompanyEnvironment(db, world, 'PRODUCTION');
    const services = fiscalServices(db, world);
    const result = await services.readiness.check(world.company, world.owner);
    expect(result.environment).toBe('PRODUCTION');
    expect(result.checks).toContainEqual(expect.objectContaining({ code: 'SERIES', status: 'ERROR', message: NFSE_MESSAGES.SERIES_NOT_FOUND }));
    expect(result.checks).toContainEqual(expect.objectContaining({ code: 'ENVIRONMENT', label: 'Nota real habilitada', status: 'OK' }));
    const error = await services.readiness.connection(world.company, world.owner).catch((e: UnprocessableEntityException) => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject({ code: 'SERIES_NOT_FOUND', message: NFSE_MESSAGES.SERIES_NOT_FOUND });
  });
  it('nota real indisponível aparece na prontidão', async () => {
    withoutProductionPackage();
    const world = await createWorld(db, 'PRODUCTION');
    const result = await fiscalServices(db, world).readiness.check(world.company, world.owner);
    expect(result.checks).toContainEqual(expect.objectContaining({ code: 'ENVIRONMENT', label: 'Nota real habilitada', status: 'ERROR', message: NFSE_MESSAGES.PRODUCTION_UNAVAILABLE }));
    expect(result.ready).toBe(false);
  });
  it('teste de conexão com HTTP 403 mostra a recusa de certificado', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const result = await fiscalServices(db, world, async () => ({ status: 403, body: {} })).readiness.connection(world.company, world.owner);
    expect(result).toMatchObject({ outcome: 'REFUSED', message: NFSE_MESSAGES.SEFIN_CERTIFICATE });
  });
  it('teste de conexão consulta o endpoint do ambiente da empresa', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, async request => { calls.push(request); return { status: 200, body: {} }; });
    expect((await services.readiness.connection(world.company, world.owner)).outcome).toBe('ACCEPTED');
    expect(calls[0]).toMatchObject({ environment: 'PRODUCTION', method: 'GET' });
    expect(calls[0].url.startsWith(`${PRODUCTION_BASE_URL}/dps/`)).toBe(true);
  });
});

describe('pendência fiscal da empresa (D8)', () => {
  it('conta DPS e evento sem destino em qualquer ambiente; destino decidido não conta', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
    const { document } = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1 });
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
    const event = await seedCancellationEvent(db, world, document!.id, 'PENDING');
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(true);
    await db.update(s.nfseDocumentEvents).set({ status: 'REJECTED' }).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
    const production = await addSeries(db, world, 'PRODUCTION');
    const other = await createConfirmedSale(db, world);
    const pending = await seedEmission(db, world, other, { dpsStatus: 'UNKNOWN', number: 1, series: production });
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(true);
    expect(await companyHasPendingFiscalWork(db, world.otherCompany)).toBe(false);
    await db.update(s.nfseDps).set({ status: 'REJECTED' }).where(eq(s.nfseDps.id, pending.dps.id));
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
  });
});

const lockedResponse = (error: unknown) => (error as ConflictException).getResponse();
describe('trava da empresa na emissão (teste 8)', () => {
  it('DPS pendente na venda A bloqueia a emissão da venda B, também entre ambientes', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const homologation = await addSeries(db, world, 'HOMOLOGATION');
    const saleA = await createConfirmedSale(db, world);
    const saleB = await createConfirmedSale(db, world);
    await seedEmission(db, world, saleA, { dpsStatus: 'UNKNOWN', number: 1, series: homologation });
    const error = await previewAndEmit(fiscalServices(db, world), world, saleB.id).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(lockedResponse(error)).toMatchObject({ code: 'NFSE_COMPANY_LOCKED', message: NFSE_MESSAGES.NFSE_COMPANY_LOCKED });
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.sourceSaleId, saleB.id))).toHaveLength(0);
  });
  it('cancelamento pendente em outra venda também bloqueia', async () => {
    const world = await createWorld(db);
    const saleA = await createConfirmedSale(db, world);
    const saleB = await createConfirmedSale(db, world);
    const { document } = await seedEmission(db, world, saleA, { dpsStatus: 'AUTHORIZED', number: 1 });
    await seedCancellationEvent(db, world, document!.id, 'READY');
    const error = await previewAndEmit(fiscalServices(db, world), world, saleB.id).catch(e => e);
    expect(lockedResponse(error)).toMatchObject({ code: 'NFSE_COMPANY_LOCKED' });
  });
  it('duas emissões simultâneas em vendas diferentes: exatamente uma reserva', async () => {
    const world = await createWorld(db);
    const sales = [await createConfirmedSale(db, world), await createConfirmedSale(db, world)];
    const services = fiscalServices(db, world);
    const previews = await Promise.all(sales.map(sale => services.previews.create(world.company, world.owner, sale.id, randomUUID(), {})));
    expect(previews.every(preview => preview.canEmit)).toBe(true);
    const results = await Promise.allSettled(previews.map((preview, i) => services.issuance.emit(world.company, world.owner, sales[i].id, preview.id, randomUUID())));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(lockedResponse(rejected.reason)).toMatchObject({ code: 'NFSE_COMPANY_LOCKED' });
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toHaveLength(1);
  });
  it('séries diferentes (substituta em homologação × nova emissão em produção) em paralelo: só a trava da empresa garante uma reserva', async () => {
    enableProduction();
    // Repetido: a disputa depende da intercalação; com o lock da empresa enfraquecido, cada rodada tende a reservar duas.
    for (let round = 0; round < 3; round++) {
      const world = await createWorld(db);
      const [saleA, saleB] = [await createConfirmedSale(db, world), await createConfirmedSale(db, world)];
      const services = fiscalServices(db, world, sefinStub([]));
      const { document } = await emitAndAuthorize(services, world, saleA.id);
      await services.actions.openSubstitution(world.company, world.owner, document!.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' });
      await addSeries(db, world, 'PRODUCTION');
      await setCompanyEnvironment(db, world, 'PRODUCTION');
      const previewA = await services.previews.create(world.company, world.owner, saleA.id, randomUUID(), {});
      const previewB = await services.previews.create(world.company, world.owner, saleB.id, randomUUID(), {});
      // Pré-condição: as duas emissões são possíveis e usam séries (e ambientes) diferentes.
      expect([previewA.environment, previewB.environment, previewA.canEmit, previewB.canEmit]).toEqual(['HOMOLOGATION', 'PRODUCTION', true, true]);
      expect(previewA.series?.id).not.toBe(previewB.series?.id);
      const results = await Promise.allSettled([
        services.issuance.emit(world.company, world.owner, saleA.id, previewA.id, randomUUID()),
        services.issuance.emit(world.company, world.owner, saleB.id, previewB.id, randomUUID()),
      ]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
      expect(lockedResponse(rejected.reason)).toMatchObject({ code: 'NFSE_COMPANY_LOCKED', message: NFSE_MESSAGES.NFSE_COMPANY_LOCKED });
      const reserved = await db.select().from(s.nfseDps).where(and(eq(s.nfseDps.companyId, world.company), eq(s.nfseDps.status, 'RESERVED')));
      expect(reserved).toHaveLength(1);
    }
  }, 60_000); // três rodadas com emissão real; sob a suíte inteira em paralelo passa dos 5 s padrão
  it('solicitação com 2 grupos processa as 2 DPS (o worker não passa pela trava)', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '100.00' }, { serviceId: world.secondService.id, amount: '50.00' }]);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    allowLegacyMultipleServices(services.previews);
    const emission = await previewAndEmit(services, world, sale.id);
    const rows = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id)).orderBy(s.nfseDps.dpsNumber);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(await inJob(world.company, () => services.processor.process(world.company, row.id))).toBe('DONE');
    expect(await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.companyId, world.company))).toHaveLength(2);
  });
});

describe('trava da empresa nas ações de documento (teste 8)', () => {
  it('pendência em outra venda bloqueia a emissão da substituta e a abertura de substituição', async () => {
    const world = await createWorld(db);
    const saleA = await createConfirmedSale(db, world);
    const saleB = await createConfirmedSale(db, world);
    const { document } = await seedEmission(db, world, saleB, { dpsStatus: 'AUTHORIZED', number: 1 });
    const services = fiscalServices(db, world);
    await services.actions.openSubstitution(world.company, world.owner, document!.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' });
    await seedEmission(db, world, saleA, { dpsStatus: 'RESERVED', number: 2 });
    expect(lockedResponse(await previewAndEmit(services, world, saleB.id).catch(e => e))).toMatchObject({ code: 'NFSE_COMPANY_LOCKED' });
    await services.actions.discardSubstitution(world.company, world.owner, document!.id); // desistir não é bloqueado
    const error = await services.actions.openSubstitution(world.company, world.owner, document!.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' }).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(lockedResponse(error)).toMatchObject({ code: 'NFSE_COMPANY_LOCKED', message: NFSE_MESSAGES.NFSE_COMPANY_LOCKED });
  });
  it('pedido de cancelamento é aceito com pendência em outra venda (D8)', async () => {
    const world = await createWorld(db);
    const saleA = await createConfirmedSale(db, world);
    const saleB = await createConfirmedSale(db, world);
    const { document } = await seedEmission(db, world, saleB, { dpsStatus: 'AUTHORIZED', number: 1 });
    await seedEmission(db, world, saleA, { dpsStatus: 'RESERVED', number: 2 });
    const event = await fiscalServices(db, world).actions.requestCancellation(world.company, world.owner, document!.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(event.status).toBe('PENDING');
  });
});

describe('indicação da trava (teste 8)', () => {
  it('mostra "Nota travada, aguarde." enquanto houver pendência e libera quando ela se resolve', async () => {
    const world = await createWorld(db);
    const saleA = await createConfirmedSale(db, world);
    const saleB = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const { dps } = await seedEmission(db, world, saleA, { dpsStatus: 'READY', number: 1 });
    const locked = await services.previews.create(world.company, world.owner, saleB.id, randomUUID(), {});
    expect(locked.emissionIssues).toContainEqual(expect.objectContaining({ code: 'NFSE_COMPANY_LOCKED', message: NFSE_MESSAGES.NFSE_COMPANY_LOCKED }));
    expect(locked.canEmit).toBe(false);
    expect((await services.issuance.state(world.company, saleB.id)).companyLocked).toBe(true);
    for (const status of ['AUTHORIZED', 'REJECTED'] as const) {
      await db.update(s.nfseDps).set({ status }).where(eq(s.nfseDps.id, dps.id));
      expect((await services.issuance.state(world.company, saleB.id)).companyLocked).toBe(false);
    }
    const emission = await previewAndEmit(services, world, saleB.id);
    expect(emission.status).toBe('PROCESSING');
  });
});

describe('classificação de transporte (Spec §7.2)', () => {
  it('antes do secureConnect nada foi enviado; depois, só o alerta de certificado sem resposta', () => {
    const before = { secureConnected: false, responseStarted: false };
    const after = { secureConnected: true, responseStarted: false };
    expect(classifyTransportFailure('ECONNREFUSED', before)).toEqual({ kind: 'CONNECTION', notSent: true });
    expect(classifyTransportFailure('ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE', before)).toEqual({ kind: 'CERTIFICATE', notSent: true });
    expect(classifyTransportFailure('ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', after)).toEqual({ kind: 'CERTIFICATE', notSent: true });
    expect(classifyTransportFailure('ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN', { secureConnected: true, responseStarted: true })).toEqual({ kind: 'UNCERTAIN', notSent: false });
    expect(classifyTransportFailure('ECONNRESET', after)).toEqual({ kind: 'UNCERTAIN', notSent: false });
    expect(classifyTransportFailure(undefined, before)).toEqual({ kind: 'CONNECTION', notSent: true });
  });
  it('porta fechada: CONNECTION sem envio, com o texto fixo', async () => {
    const probe = createTcpServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as { port: number };
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const error = await transmit(new URL(`https://127.0.0.1:${port}/nfse`), 'GET', testPfx()).catch(e => e);
    expect(error).toBeInstanceOf(NationalTransportError);
    expect(error).toMatchObject({ kind: 'CONNECTION', notSent: true, message: NFSE_MESSAGES.SEFIN_CONNECTION });
  });
  it('certificado do servidor não confiável: CONNECTION sem envio', async () => {
    const { key, cert } = testCredential();
    const server = createServer({ key, cert }, (_req, res) => res.end('{}'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const error = await transmit(new URL(`https://127.0.0.1:${port}/nfse`), 'GET', testPfx()).catch(e => e);
      expect(error).toMatchObject({ kind: 'CONNECTION', notSent: true });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('extrai os códigos de rejeição da SEFIN', () => {
    expect(nationalErrorCodes({ erros: [{ codigo: 'E0014', descricao: 'DPS já existe' }] })).toEqual(['E0014']);
    expect(nationalErrorCodes({ Erro: { Codigo: 'e0822' } })).toEqual(['E0822']);
    expect(nationalErrorCodes({ erros: ['E0050 - prazo de substituição'] })).toEqual(['E0050']);
    expect(nationalErrorCodes({})).toEqual([]);
  });
});

describe('descarte de DPS nunca enviada (D14, teste 11)', () => {
  it('descarta: REJECTED, evento DISCARDED, outbox encerrada, trava liberada e nova emissão com o número seguinte', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(await inJob(world.company, () => services.processor.discardUnsentDps(world.company, dps.id, 'Certificado ilegível.'))).toBe(true);
    const [current] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.id, dps.id));
    expect(current).toMatchObject({ status: 'REJECTED', lastError: 'Certificado ilegível.' });
    expect(await db.select().from(s.nfseEvents).where(and(eq(s.nfseEvents.dpsId, dps.id), eq(s.nfseEvents.action, 'DISCARDED')))).toHaveLength(1);
    const [job] = await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.aggregateId, dps.id));
    expect(job.state).toBe('COMPLETED');
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
    const next = await previewAndEmit(services, world, sale.id);
    const [again] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, next.id));
    expect(again.dpsNumber).toBe(dps.dpsNumber + 1n);
  });
  it('não descarta DPS com indício de envio; tentativa sem envio não impede', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { processor } = fiscalServices(db, world);
    const seed = async (dpsStatus: 'READY' | 'SENDING' | 'UNKNOWN', number: number) => (await seedEmission(db, world, sale, { dpsStatus, number })).dps;
    const attempt = (dpsId: string, outcome: string) => db.insert(s.nfseTransmissionAttempts).values({ companyId: world.company, dpsId, operation: 'SEND', outcome });
    const sending = await seed('SENDING', 1);
    const unknown = await seed('UNKNOWN', 2);
    const sent = await seed('READY', 3);
    await db.update(s.nfseDps).set({ sentAt: new Date() }).where(eq(s.nfseDps.id, sent.id));
    const uncertain = await seed('READY', 4);
    await attempt(uncertain.id, 'UNCERTAIN');
    const started = await seed('READY', 5);
    await attempt(started.id, 'STARTED');
    for (const dps of [sending, unknown, sent, uncertain, started]) expect(await inJob(world.company, () => processor.discardUnsentDps(world.company, dps.id, 'x'))).toBe(false);
    const notSent = await seed('READY', 6);
    await attempt(notSent.id, 'NOT_SENT');
    expect(await inJob(world.company, () => processor.discardUnsentDps(world.company, notSent.id, 'x'))).toBe(true);
  });
});

const sendAttempts = (dpsId: string) => db.select().from(s.nfseTransmissionAttempts).where(and(eq(s.nfseTransmissionAttempts.dpsId, dpsId), eq(s.nfseTransmissionAttempts.operation, 'SEND')));
const dpsRow = async (database: TestDb, id: string) => (await database.select().from(s.nfseDps).where(eq(s.nfseDps.id, id)))[0];
describe('transporte no worker de emissão (RF-11, teste 11)', () => {
  it('certificado recusado sem envio: descartada com o texto fixo', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, async () => { throw new NationalTransportError(NFSE_MESSAGES.SEFIN_CERTIFICATE, 'CERTIFICATE', true); });
    const { dps, outcome } = await emitAndAuthorize(services, world, sale.id);
    expect(outcome).toBe('DONE');
    expect(await dpsRow(db, dps.id)).toMatchObject({ status: 'REJECTED', lastError: NFSE_MESSAGES.SEFIN_CERTIFICATE, sentAt: null });
    expect((await sendAttempts(dps.id)).map(a => a.outcome)).toEqual(['NOT_SENT']);
  });
  it('HTTP 403 é recusa de certificado (descarta); HTTP 404 é falha de conexão (RETRY)', async () => {
    for (const [status, expected] of [[403, 'REJECTED'], [404, 'READY']] as const) {
      const world = await createWorld(db);
      const sale = await createConfirmedSale(db, world);
      const services = fiscalServices(db, world, async () => ({ status, body: { title: 'gateway' } }));
      const { dps, outcome } = await emitAndAuthorize(services, world, sale.id);
      expect(outcome).toBe(status === 404 ? 'RETRY' : 'DONE');
      const current = await dpsRow(db, dps.id);
      expect(current).toMatchObject({ status: expected, sentAt: null });
      expect(current.lastError!.split('\n')[0]).toBe(status === 404 ? NFSE_MESSAGES.SEFIN_CONNECTION : NFSE_MESSAGES.SEFIN_CERTIFICATE);
      expect(current.lastError).toContain('gateway');
    }
  });
  it('falha incerta depois do envio vai para UNKNOWN e não é descartada', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, async () => { throw new NationalTransportError('Falha na conexão com o ambiente nacional.', 'UNCERTAIN', false); });
    const { dps, outcome } = await emitAndAuthorize(services, world, sale.id);
    expect(outcome).toBe('UNKNOWN');
    expect((await dpsRow(db, dps.id)).status).toBe('UNKNOWN');
    expect((await sendAttempts(dps.id)).map(a => a.outcome)).toEqual(['UNCERTAIN']);
    expect(await inJob(world.company, () => services.processor.discardUnsentDps(world.company, dps.id, 'x'))).toBe(false);
  });
  it('falha de preparação descarta: nota real desligada depois do clique', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const emission = await previewAndEmit(services, world, sale.id);
    process.env.NFSE_PRODUCTION_ENABLED = 'false';
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('DONE');
    expect(await dpsRow(db, dps.id)).toMatchObject({ status: 'REJECTED', lastError: NFSE_MESSAGES.PRODUCTION_UNAVAILABLE });
    expect(await companyHasPendingFiscalWork(db, world.company)).toBe(false);
  });
});

describe('worker: RETRY e esgotamento (teste 11)', () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  beforeAll(async () => { isolated = await createIsolatedDatabase('nfse_worker'); });
  afterAll(async () => { await isolated?.drop(); });
  it('conexão sem envio é reagendada e, esgotadas as tentativas, a DPS é descartada', async () => {
    const wdb = isolated.db;
    const world = await createWorld(wdb);
    const sale = await createConfirmedSale(wdb, world);
    const services = fiscalServices(wdb, world, async () => { throw new NationalTransportError(NFSE_MESSAGES.SEFIN_CONNECTION, 'CONNECTION', true); });
    await previewAndEmit(services, world, sale.id);
    const worker = nfseWorkerOf(wdb, services, saleCancellationService(wdb));
    await worker.dispatchOne();
    const [job] = await wdb.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.topic, 'nfse.process'));
    expect(job).toMatchObject({ state: 'PENDING', attempts: 1 });
    expect(job.availableAt.getTime()).toBeGreaterThan(Date.now());
    expect(await dpsRow(wdb, job.aggregateId!)).toMatchObject({ status: 'READY', sentAt: null });
    await wdb.update(s.integrationOutbox).set({ attempts: 7, availableAt: new Date(0) }).where(eq(s.integrationOutbox.id, job.id));
    await worker.dispatchOne();
    expect(await dpsRow(wdb, job.aggregateId!)).toMatchObject({ status: 'REJECTED', lastError: NFSE_MESSAGES.SEFIN_CONNECTION });
    expect((await wdb.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.id, job.id)))[0].state).toBe('COMPLETED');
  });
});

describe('numeração preenchida e titularidade (teste 5)', () => {
  const run = async (opts: { send: 'E0014' | 'TIMEOUT'; foreign: boolean }) => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, lookupStub(calls, opts));
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    let outcome = await inJob(world.company, () => services.processor.process(world.company, dps.id));
    if (outcome === 'UNKNOWN') outcome = await inJob(world.company, () => services.processor.process(world.company, dps.id)); // timeout: a próxima rodada consulta
    const documents = await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id));
    return { outcome, current: await dpsRow(db, dps.id), documents };
  };
  it('E0014 com nota alheia: REJECTED com o texto fixo, sem documento', async () => {
    const { current, documents } = await run({ send: 'E0014', foreign: true });
    expect(current.status).toBe('REJECTED');
    expect(current.lastError!.split('\n')[0]).toBe(NFSE_MESSAGES.DPS_NUMBER_TAKEN);
    expect(documents).toHaveLength(0);
  });
  it('timeout e consulta com nota alheia: REJECTED com o texto fixo, sem documento', async () => {
    const { current, documents } = await run({ send: 'TIMEOUT', foreign: true });
    expect(current.status).toBe('REJECTED');
    expect(current.lastError!.split('\n')[0]).toBe(NFSE_MESSAGES.DPS_NUMBER_TAKEN);
    expect(documents).toHaveLength(0);
  });
  it('E0014 com a nossa assinatura: AUTHORIZED', async () => {
    const { outcome, current, documents } = await run({ send: 'E0014', foreign: false });
    expect(outcome).toBe('DONE');
    expect(current.status).toBe('AUTHORIZED');
    expect(documents).toHaveLength(1);
  });
});

describe('prazos municipais e transporte de eventos (RF-10, RF-11)', () => {
  const rejecting = (code: string): NationalCall => async () => ({ status: 400, body: { erros: [{ codigo: code, descricao: 'Prazo encerrado' }] } });
  it('E0050 na substituta: REJECTED com o texto fixo e a substituição continua aberta', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, sale.id);
    const services = fiscalServices(db, world, rejecting('E0050'));
    await services.actions.openSubstitution(world.company, world.owner, document.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' });
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('DONE');
    const current = await dpsRow(db, dps.id);
    expect(current.status).toBe('REJECTED');
    expect(current.lastError!.split('\n')[0]).toBe(NFSE_MESSAGES.SUBSTITUTION_DEADLINE);
    expect(current.lastError).toContain('E0050');
    const [original] = await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id));
    expect(original).toMatchObject({ status: 'AUTHORIZED', substitutionReasonCode: '01' });
  });
  it.each(['E0655', 'E0657'])('%s (município não prevê a retenção do ISS): REJECTED com o texto fixo e o detalhe da SEFIN', async (code) => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, rejecting(code));
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    expect(await inJob(world.company, () => services.processor.process(world.company, dps.id))).toBe('DONE');
    const current = await dpsRow(db, dps.id);
    expect(current.status).toBe('REJECTED');
    expect(current.lastError).toBe(withSefinDetail('ISS_WITHHOLDING_MUNICIPALITY', `${code} — Prazo encerrado`));
    expect(current.lastError!.split('\n')[0]).toBe(NFSE_MESSAGES.ISS_WITHHOLDING_MUNICIPALITY);
  });
  it('E0822 no cancelamento: REJECTED com o texto fixo', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, sale.id);
    const services = fiscalServices(db, world, rejecting('E0822'));
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('DONE');
    const [current] = await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(current.status).toBe('REJECTED');
    expect(current.lastError!.split('\n')[0]).toBe(NFSE_MESSAGES.CANCEL_DEADLINE);
  });
  it('evento sem envio por falha de conexão volta a READY e é retentado', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, sale.id);
    const services = fiscalServices(db, world, async () => { throw new NationalTransportError(NFSE_MESSAGES.SEFIN_CONNECTION, 'CONNECTION', true); });
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false });
    expect(await inJob(world.company, () => services.events.process(world.company, event.id))).toBe('RETRY');
    const [current] = await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(current).toMatchObject({ status: 'READY', sentAt: null, lastError: NFSE_MESSAGES.SEFIN_CONNECTION });
  });
});

describe('descarte: concorrência e prévia (teste 11)', () => {
  it('DPS descartada durante o processamento não é enviada', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    let dpsId = '';
    const services = fiscalServices(db, world, sefinStub(calls), {
      // A prévia também passa por withSigningCredential (confiança do certificado); só o processamento da DPS descarta.
      beforeSigning: async () => { if (!dpsId) return; expect(await services.processor.discardUnsentDps(world.company, dpsId, 'Descartada pela varredura.')).toBe(true); },
    });
    const emission = await previewAndEmit(services, world, sale.id);
    dpsId = (await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id)))[0].id;
    expect(await inJob(world.company, () => services.processor.process(world.company, dpsId))).toBe('DONE');
    expect(calls).toHaveLength(0);
    expect(await dpsRow(db, dpsId)).toMatchObject({ status: 'REJECTED', lastError: 'Descartada pela varredura.', sentAt: null });
  });
  it('descarte que faz commit enquanto o claim espera o lock da DPS: não reabre nem envia', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    const waiting = async () => (await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0].n;
    let processing!: ReturnType<typeof services.processor.process>;
    // Mesmas instruções de discardUnsentDps, mantendo a transação aberta até o claim ficar bloqueado na linha da DPS.
    await db.transaction(async tx => {
      await tx.select().from(s.nfseDps).where(eq(s.nfseDps.id, dps.id)).for('update');
      await tx.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'Descartada pela varredura.', leaseToken: null, leaseExpiresAt: null, nextActionAt: null }).where(eq(s.nfseDps.id, dps.id));
      await tx.insert(s.nfseEvents).values({ companyId: world.company, emissionId: emission.id, dpsId: dps.id, action: 'DISCARDED', message: 'Descartada pela varredura.' });
      processing = inJob(world.company, () => services.processor.process(world.company, dps.id));
      for (let i = 0; i < 100 && await waiting() === 0; i++) await new Promise(resolve => setTimeout(resolve, 50)); // espera o claim bloquear, sem prazo fixo
      expect(await waiting()).toBeGreaterThan(0);
    });
    expect(await processing).toBe('DONE');
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
    expect(await dpsRow(db, dps.id)).toMatchObject({ status: 'REJECTED', lastError: 'Descartada pela varredura.', sentAt: null });
    expect(await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id))).toHaveLength(0);
  });
  it('erro de dados na prévia: nenhuma DPS criada e todas as pendências na mesma mensagem', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    await db.update(s.customers).set({ taxId: '12345678900', street: 'Rua A' }).where(eq(s.customers.id, world.customer.id));
    const error = await previewAndEmit(fiscalServices(db, world), world, sale.id).catch(e => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    const response = (error as UnprocessableEntityException).getResponse() as { code: string; message: string; issues: Array<{ code: string; message: string }> };
    expect(response.code).toBe('NFSE_NOT_READY');
    const errors = response.issues.filter(i => ['CUSTOMER_TAX_ID', 'CUSTOMER_ADDRESS'].includes(i.code));
    expect(errors).toHaveLength(2);
    for (const issue of errors) expect(response.message.split(String.fromCharCode(10))).toContain(issue.message);
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toHaveLength(0);
  });
});

describe('venda sem série fiscal (D11, RF-15)', () => {
  it('aceita fiscalSeriesId e grava null, mesmo para id inexistente', async () => {
    const world = await createWorld(db, 'PRODUCTION');
    const sales = salesService(db);
    const base = { customerId: world.customer.id, soldOn: COMPETENCE, items: [{ serviceId: world.service.id, quantity: '1.0000', unitPrice: '100.00', discountAmount: '0.00' }], installments: [{ paymentMethod: 'PIX' as const, amount: '100.00', dueOn: '2027-12-05' }] };
    for (const fiscalSeriesId of [world.series.id, randomUUID()]) {
      const draft = await sales.create(world.actor, randomUUID(), { ...base, fiscalSeriesId }, 'test:nfse-series');
      const [row] = await db.select({ fiscalSeriesId: s.sales.fiscalSeriesId }).from(s.sales).where(eq(s.sales.id, draft.id));
      expect(row.fiscalSeriesId).toBeNull();
    }
  });
  it('série referenciada só por venda legada continua editável', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    await db.update(s.sales).set({ fiscalSeriesId: world.series.id }).where(eq(s.sales.id, sale.id));
    const series = await new FiscalService({ db } as unknown as DatabaseService).getSeries(world.company, world.series.id);
    expect(series.locked).toBe(false);
  });
});

describe('migração 0069 (Spec §10)', () => {
  it('limpa sales.fiscal_series_id e cria os índices parciais da trava', async () => {
    const t = await createTestDatabase('nfse_migration');
    try {
      await t.migrate(69); // para na 0068 (as 69 primeiras, 0000 a 0068; contagem absoluta não muda quando entram migrações novas)
      // createWorld usa o schema atual (colunas da 0072, da 0074, da 0077, da 0093, da 0096 e da 0097, permissão da 0072). Para semear no estado da 0068, cria as colunas e afrouxa o CHECK de permissões.
      // As colunas saem antes de migrar e o CHECK é recriado pela 0072 com o nome original.
      await t.db.execute(sql`ALTER TABLE companies ADD COLUMN accounting_email varchar(254)`);
      await t.db.execute(sql`ALTER TABLE companies ADD COLUMN simples_total_tax_percent numeric(4,2)`);
      await t.db.execute(sql`ALTER TABLE users ADD COLUMN auth_version integer DEFAULT 1 NOT NULL`);
      await t.db.execute(sql`ALTER TABLE services ADD COLUMN operation_indicator_code varchar(6), ADD COLUMN ibs_cbs_class_code varchar(6), ADD COLUMN ibs_cbs_source varchar(8)`);
      await t.db.execute(sql`ALTER TABLE sale_items ADD COLUMN operation_indicator_code_snapshot varchar(6), ADD COLUMN ibs_cbs_class_code_snapshot varchar(6)`);
      await t.db.execute(sql`ALTER TABLE companies ADD COLUMN fator_r_annex varchar(3)`);
      await t.db.execute(sql`ALTER TABLE sale_items ADD COLUMN inss_rate_percent_override numeric(7,4), ADD COLUMN inss_materials_amount numeric(15,2) DEFAULT '0' NOT NULL, ADD COLUMN inss_equipment_amount numeric(15,2) DEFAULT '0' NOT NULL, ADD COLUMN inss_hospital_cleaning boolean DEFAULT false NOT NULL, ADD COLUMN inss_contract_itemized boolean DEFAULT false NOT NULL, ADD COLUMN legacy_simples_total_tax_percent numeric(4,2)`);
      await t.db.execute(sql`ALTER TABLE account_members DROP CONSTRAINT account_members_permissions_chk`);
      await t.db.execute(sql`ALTER TABLE account_members ADD CONSTRAINT account_members_permissions_chk CHECK (true)`);
      // O resolvedor lê company_plans (0084), que não existe na 0068: versão mínima provisória, removida antes de migrar (Spec Planos 16).
      await t.db.execute(sql`CREATE TABLE company_plans (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL, company_id uuid, state varchar(16) NOT NULL, access_until timestamptz, ends_at timestamptz, exempt_reason text, created_by_user_id uuid)`);
      const world = await createWorld(t.db, 'HOMOLOGATION', { ownerActor: 'literal' });
      const sale = await createConfirmedSale(t.db, world, undefined, legacyAdminSalesService(t.db)); // banco na 0068: o app ainda não tem os grants
      await t.db.update(s.sales).set({ fiscalSeriesId: world.series.id }).where(eq(s.sales.id, sale.id));
      await t.db.execute(sql`ALTER TABLE companies DROP COLUMN accounting_email`);
      await t.db.execute(sql`ALTER TABLE companies DROP COLUMN simples_total_tax_percent`);
      await t.db.execute(sql`ALTER TABLE users DROP COLUMN auth_version`);
      await t.db.execute(sql`ALTER TABLE services DROP COLUMN operation_indicator_code, DROP COLUMN ibs_cbs_class_code, DROP COLUMN ibs_cbs_source`);
      await t.db.execute(sql`ALTER TABLE sale_items DROP COLUMN operation_indicator_code_snapshot, DROP COLUMN ibs_cbs_class_code_snapshot`);
      await t.db.execute(sql`ALTER TABLE companies DROP COLUMN fator_r_annex`);
      await t.db.execute(sql`ALTER TABLE sale_items DROP COLUMN inss_rate_percent_override, DROP COLUMN inss_materials_amount, DROP COLUMN inss_equipment_amount, DROP COLUMN inss_hospital_cleaning, DROP COLUMN inss_contract_itemized, DROP COLUMN legacy_simples_total_tax_percent`);
      await t.db.execute(sql`DROP TABLE company_plans`);
      await t.migrate();
      const [row] = await t.db.select({ fiscalSeriesId: s.sales.fiscalSeriesId }).from(s.sales).where(eq(s.sales.id, sale.id));
      expect(row.fiscalSeriesId).toBeNull();
      const indexes = await t.db.execute<{ indexname: string; indexdef: string }>(sql`SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('nfse_dps_company_pending_idx', 'nfse_document_events_company_pending_idx') ORDER BY indexname`);
      expect(indexes.map(i => i.indexname)).toEqual(['nfse_document_events_company_pending_idx', 'nfse_dps_company_pending_idx']);
      expect(indexes.every(i => /WHERE/.test(i.indexdef))).toBe(true);
    } finally { await t.drop(); }
  }, 60_000);
});

describe('migração 0070 (D15)', () => {
  it('encerra os avisos de tudo que já tem desfecho final', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { emission: rejected } = await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number: 1 });
    const { emission: pending } = await seedEmission(db, world, sale, { dpsStatus: 'RESERVED', number: 2 });
    const other = await createConfirmedSale(db, world);
    const { emission: authorized, document } = await seedEmission(db, world, other, { dpsStatus: 'AUTHORIZED', number: 3 });
    const refused = await seedCancellationEvent(db, world, document!.id, 'REJECTED');
    const file = new URL('../database/drizzle/0070_nfse_rejection_notices.sql', import.meta.url);
    for (const statement of readFileSync(file, 'utf8').split('--> statement-breakpoint').filter(part => part.includes('notice_closed_at" = now()')))
      await db.execute(sql.raw(statement));
    const closed = async (table: typeof s.nfseEmissionRequests | typeof s.nfseDocumentEvents, id: string) =>
      (await db.select({ at: table.noticeClosedAt }).from(table).where(eq(table.id, id)))[0].at;
    expect(await closed(s.nfseEmissionRequests, rejected.id)).not.toBeNull();
    expect(await closed(s.nfseEmissionRequests, pending.id)).toBeNull();
    expect(await closed(s.nfseEmissionRequests, authorized.id)).not.toBeNull(); // desfecho final: encerrado
    expect(await closed(s.nfseDocumentEvents, refused.id)).not.toBeNull();
  });
});

describe('índices parciais da trava (Task 22)', () => {
  it('a consulta real usa os índices parciais mesmo com plano genérico (parâmetros não escondem o predicado)', async () => {
    const world = await createWorld(db);
    await db.transaction(async tx => {
      await tx.execute(sql`set local enable_seqscan = off`); // tabela pequena de teste: sem isso o planejador prefere varrer
      await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
      for (const [name, query, index] of [['dps', pendingDpsQuery(tx, world.company), 'nfse_dps_company_pending_idx'], ['events', pendingEventQuery(tx, world.company), 'nfse_document_events_company_pending_idx']] as const) {
        const { sql: text, params } = query.toSQL();
        await tx.execute(sql.raw(`prepare plan_${name} as ${text}`));
        // Os parâmetros do EXPLAIN EXECUTE entram como literais; o plano genérico é o do PREPARE.
        const literals = params.map(value => `'${String(value).replace(/'/g, "''")}'`).join(', ');
        const plan = (await tx.execute(sql.raw(`explain execute plan_${name}${params.length ? `(${literals})` : ''}`))).map(row => String(row['QUERY PLAN'])).join(' | ');
        expect(plan, name).toContain(index);
      }
    });
  });
});

describe('tabela da NT 008 (2.4.5)', () => {
  it('todas as caixas cabem no corpo A4 e as chaves são únicas', () => {
    const boxes = [...Object.values(DANFSE_HEADER), ...DANFSE_BLOCKS.flatMap(b => [b.box, ...b.fields.map(f => f.box)])];
    for (const [h, w, x, y] of boxes) {
      expect(x).toBeGreaterThanOrEqual(0.30);
      // A tabela da NT soma 15,62 + 5,09 = 20,71 na coluna da direita: 0,01 cm além do corpo (arredondamento da própria NT).
      expect(x + w).toBeLessThanOrEqual(20.70 + 0.011);
      expect(y + h).toBeLessThanOrEqual(29.40 + 1e-9);
    }
    const keys = DANFSE_BLOCKS.flatMap(b => b.fields.map(f => f.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(DANFSE.qrUrl).toBe('https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=');
  });
});

describe('DANFSe NT 008 (teste 10)', () => {
  it('uma página por nota, QR com a chave, tarja só em tpAmb 2, marcas de status e sem número do pedido', async () => {
    enableProduction();
    const documents: Array<{ officialXml: string; status: 'AUTHORIZED' }> = [];
    for (const environment of ['HOMOLOGATION', 'PRODUCTION'] as const) {
      const world = await createWorld(db, environment);
      const sale = await createConfirmedSale(db, world);
      const { document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, sale.id);
      const content = danfseContent({ officialXml: document.officialXml, status: 'AUTHORIZED' });
      expect(content.qrUrl).toBe(`https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=${document.accessKey}`);
      expect(content.banner).toBe(environment === 'HOMOLOGATION' ? 'NFS-e SEM VALIDADE JURÍDICA' : null);
      expect(content.watermark).toBeNull();
      expect(content.complementary).toContain('Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012:');
      expect(JSON.stringify(content)).not.toMatch(/Pedido|orderCode/i);
      documents.push({ officialXml: document.officialXml, status: 'AUTHORIZED' });
    }
    expect(danfseContent({ ...documents[0], status: 'CANCELLED' }).watermark).toBe('CANCELADA');
    expect(danfseContent({ ...documents[0], status: 'SUBSTITUTED' }).watermark).toBe('SUBSTITUÍDA');
    const pdf = await PdfLib.load(await nfseDocumentPdf(documents));
    expect(pdf.getPageCount()).toBe(2);
  });
});

describe('DANFSe NT 008: conteúdo e layout', () => {
  async function authorizedXml() {
    const world = await createWorld(db, 'HOMOLOGATION');
    const sale = await createConfirmedSale(db, world);
    return (await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, sale.id)).document.officialXml;
  }
  const withTotTrib = (xml: string, inner: string) => xml.replace(/<totTrib>[\s\S]*?<\/totTrib>/, `<totTrib>${inner}</totTrib>`);

  it('a linha de Totais Aproximados sempre existe: percentual do Simples para ME/EPP e traços para MEI ou sem informação', async () => {
    const xml = await authorizedXml();
    const line = (inner: string) => danfseContent({ officialXml: withTotTrib(xml, inner), status: 'AUTHORIZED' }).complementary;
    expect(line('<pTotTribSN>6.00</pTotTribSN>')).toBe('Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Simples Nacional: 6,00%');
    expect(line('<indTotTrib>0</indTotTrib>')).toBe('Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Federais: - ; Estaduais: - ; Municipais: -');
    expect(line('')).toContain('Federais: - ; Estaduais: - ; Municipais: -');
  });

  it('a tarja de homologação vale só para tpAmb 2: valor ausente ou desconhecido não gera tarja', async () => {
    const xml = await authorizedXml();
    const banner = (tpAmb: string) => danfseContent({ officialXml: xml.replace(/<tpAmb>\d<\/tpAmb>/g, `<tpAmb>${tpAmb}</tpAmb>`), status: 'AUTHORIZED' }).banner;
    expect(banner('2')).toBe('NFS-e SEM VALIDADE JURÍDICA');
    expect(banner('1')).toBeNull();
    expect(banner('9')).toBeNull();
  });

  it('descrição de 1.300 caracteres e tomador ausente continuam em uma única página, sem cortar a descrição', async () => {
    const xml = await authorizedXml();
    const description = Array.from({ length: 60 }, (_, i) => `Item ${i + 1} do serviço prestado`).join('. ').slice(0, 1300);
    const long = xml.replace(/<xDescServ>[^<]*<\/xDescServ>/, `<xDescServ>${description}</xDescServ>`).replace(/<toma>[\s\S]*?<\/toma>/, '');
    const content = danfseContent({ officialXml: long, status: 'AUTHORIZED' });
    expect(content.values['service.description']).toBe(description);
    expect(content.suppressed.customer).toBe('TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e');
    const pdf = await PdfLib.load(await nfseDocumentPdf([{ officialXml: long, status: 'CANCELLED' }]));
    expect(pdf.getPageCount()).toBe(1);
  });

  it('layout vertical: a caixa da Descrição do Serviço mede ao menos o texto (1.300 caracteres) e Informações Complementares termina em 29,40 cm', async () => {
    const xml = await authorizedXml();
    const description = Array.from({ length: 60 }, (_, i) => `Item ${i + 1} do serviço prestado`).join('. ').slice(0, 1300);
    const content = danfseContent({ officialXml: xml.replace(/<xDescServ>[^<]*<\/xDescServ>/, `<xDescServ>${description}</xDescServ>`), status: 'AUTHORIZED' });
    const measure = danfseMeasure();
    const short = danfseFlow(danfseContent({ officialXml: xml, status: 'AUTHORIZED' }), measure);
    expect(short.descriptionHeight).toBeGreaterThanOrEqual(0.63); // texto curto: não passa de uma linha além do mínimo da tabela (0,63)
    expect(short.descriptionHeight).toBeLessThan(0.7);
    // Pior caso: descrição de 1.300 e complementares de 2.000 caracteres, sem bloco suprimido.
    for (const complementary of [content.complementary, 'x'.repeat(10).repeat(200)]) {
      const flow = danfseFlow({ ...content, complementary }, measure);
      expect(flow.descriptionNeeded).toBeGreaterThan(1);
      expect(flow.descriptionExtra).toBeGreaterThan(0);
      expect(flow.descriptionHeight).toBeGreaterThanOrEqual(flow.descriptionNeeded - 1e-9);
      expect(flow.complementaryHeight).toBeGreaterThanOrEqual(flow.complementaryNeeded - 1e-9);
      expect(flow.complementaryTop + flow.complementaryHeight).toBeCloseTo(29.40, 9);
    }
  });

  it('descrições de status só com fonte (XSD e Anexo I): código sem descrição conhecida é exibido como veio', async () => {
    const xml = await authorizedXml();
    const status = (code: string) => danfseContent({ officialXml: xml.replace(/<cStat>\d+<\/cStat>/, `<cStat>${code}</cStat>`), status: 'AUTHORIZED' }).values.status;
    expect(status('100')).toBe('NFS-e Gerada');
    expect(status('107')).toBe('NFS-e MEI');
    expect(status('101')).toBe('101');
  });
});

describe('alerta ao operador (RF-14, Spec §9)', () => {
  const mine = (alerts: OperatorAlert[], companyId: string) => alerts.filter(alert => alert.companyId === companyId);
  it('registra cada ocorrência uma vez, só com IDs, e volta a registrar quando reaparece', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const old = new Date(Date.now() - 31 * 60_000);
    const { dps: stale } = await seedEmission(db, world, sale, { dpsStatus: 'READY', number: 1 });
    await db.update(s.nfseDps).set({ updatedAt: old }).where(eq(s.nfseDps.id, stale.id));
    const { dps: exhausted } = await seedEmission(db, world, sale, { dpsStatus: 'UNKNOWN', number: 2 });
    const { document } = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 3 });
    const event = await seedCancellationEvent(db, world, document!.id, 'PENDING');
    await db.update(s.nfseDocumentEvents).set({ updatedAt: old }).where(eq(s.nfseDocumentEvents.id, event.id));
    const services = fiscalServices(db, world);
    const worker = nfseWorkerOf(db, services, saleCancellationService(db));
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const base = { event: 'nfse_operator_alert', companyId: world.company } as const;
      const first = mine(await worker.scanAlerts(), world.company);
      expect(first).toEqual(expect.arrayContaining([
        { ...base, condition: 'DPS_STALE', resourceType: 'nfse_dps', resourceId: stale.id },
        { ...base, condition: 'DPS_UNKNOWN_EXHAUSTED', resourceType: 'nfse_dps', resourceId: exhausted.id },
        { ...base, condition: 'EVENT_STALE', resourceType: 'nfse_document_event', resourceId: event.id },
      ]));
      expect(spy).toHaveBeenCalledWith({ ...base, condition: 'DPS_STALE', resourceType: 'nfse_dps', resourceId: stale.id });
      expect(mine(await worker.scanAlerts(), world.company)).toEqual([]);
      await db.update(s.nfseDps).set({ status: 'REJECTED' }).where(eq(s.nfseDps.id, exhausted.id));
      await worker.scanAlerts();
      await db.update(s.nfseDps).set({ status: 'UNKNOWN', nextActionAt: null }).where(eq(s.nfseDps.id, exhausted.id));
      expect(mine(await worker.scanAlerts(), world.company)).toContainEqual(expect.objectContaining({ condition: 'DPS_UNKNOWN_EXHAUSTED', resourceId: exhausted.id }));
    } finally { spy.mockRestore(); }
  });
  it('outbox nfse.process em FAILED: alerta e descarta a DPS nunca enviada (D14)', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const emission = await previewAndEmit(services, world, sale.id);
    const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
    await db.update(s.integrationOutbox).set({ state: 'FAILED' }).where(and(eq(s.integrationOutbox.topic, 'nfse.process'), eq(s.integrationOutbox.aggregateId, dps.id)));
    const worker = nfseWorkerOf(db, services, saleCancellationService(db));
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(mine(await worker.scanAlerts(), world.company)).toContainEqual(expect.objectContaining({ condition: 'OUTBOX_FAILED', resourceType: 'integration_outbox' }));
    } finally { spy.mockRestore(); }
    expect((await dpsRow(db, dps.id)).status).toBe('REJECTED');
    const [job] = await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.aggregateId, dps.id));
    expect(job.state).toBe('COMPLETED');
  });
  it('outbox FAILED de outro tópico ou com payload malformado alerta sem derrubar a varredura nem descartar nada', async () => {
    const world = await createWorld(db);
    const services = fiscalServices(db, world);
    const worker = nfseWorkerOf(db, services, saleCancellationService(db));
    const [event] = await db.insert(s.integrationOutbox).values({ topic: 'nfse.event', state: 'FAILED', payload: { companyId: world.company, eventId: randomUUID() } }).returning();
    const [malformed] = await db.insert(s.integrationOutbox).values({ topic: 'nfse.process', state: 'FAILED', payload: { companyId: 'x', dpsId: 'y' } }).returning();
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const alerts = await worker.scanAlerts();
      expect(alerts).toContainEqual({ event: 'nfse_operator_alert', condition: 'OUTBOX_FAILED', resourceType: 'integration_outbox', resourceId: event.id, companyId: world.company });
      expect(alerts).toContainEqual(expect.objectContaining({ condition: 'OUTBOX_FAILED', resourceId: malformed.id }));
    } finally { spy.mockRestore(); }
    expect((await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.id, event.id)))[0].state).toBe('FAILED');
  });
  it('outbox nfse.process em FAILED com indício de envio não descarta a DPS: ela segue pendente e no alerta', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { dps } = await seedEmission(db, world, sale, { dpsStatus: 'READY', number: 1 });
    await db.update(s.nfseDps).set({ sentAt: new Date() }).where(eq(s.nfseDps.id, dps.id));
    await db.insert(s.integrationOutbox).values({ topic: 'nfse.process', aggregateId: dps.id, state: 'FAILED', payload: { companyId: world.company, dpsId: dps.id } });
    const services = fiscalServices(db, world);
    const worker = nfseWorkerOf(db, services, saleCancellationService(db));
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try { await worker.scanAlerts(); } finally { spy.mockRestore(); }
    expect((await dpsRow(db, dps.id)).status).toBe('READY');
  });
  it('linhas FAILED antigas não escondem o gatilho de descarte, e as já resolvidas são encerradas', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    // Mais linhas FAILED do que o teto da varredura, todas MAIS NOVAS que o gatilho e sem recurso resolvido:
    // na ordem DESC do alerta elas ocupam o teto inteiro, e só a consulta própria de candidatos alcança o gatilho.
    const noise = await db.insert(s.integrationOutbox).values(Array.from({ length: 201 }, (_, i) => {
      const documentId = randomUUID();
      return { topic: 'nfse.archive', aggregateId: documentId, payload: { companyId: world.company, documentId }, state: 'FAILED', attempts: 8, createdAt: new Date(Date.now() - i * 1000) };
    })).returning({ id: s.integrationOutbox.id });
    try {
      // Gatilho do descarte: DPS RESERVED nunca enviada com nfse.process em FAILED.
      const emission = await previewAndEmit(services, world, sale.id);
      const [dps] = await db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emission.id));
      // Gatilho antigo (1 dia), atrás das 201 FAILED mais novas: fora do teto do alerta.
      await db.update(s.integrationOutbox).set({ state: 'FAILED', createdAt: new Date(Date.now() - 86_400_000) }).where(and(eq(s.integrationOutbox.topic, 'nfse.process'), eq(s.integrationOutbox.aggregateId, dps.id)));
      // Linha FAILED já resolvida: DPS autorizada por outra tarefa (reconciliação).
      const { dps: resolved } = await seedEmission(db, world, await createConfirmedSale(db, world), { dpsStatus: 'AUTHORIZED', number: 50 });
      const [stale] = await db.insert(s.integrationOutbox).values({ topic: 'nfse.process', aggregateId: resolved.id, payload: { companyId: world.company, dpsId: resolved.id }, state: 'FAILED', attempts: 8, lastError: 'falhou antes' }).returning();
      const worker = nfseWorkerOf(db, services, saleCancellationService(db));
      const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const alerts = (await worker.scanAlerts()).filter(alert => alert.companyId === world.company);
        expect(alerts.map(alert => alert.resourceId)).not.toContain(stale.id);
      } finally { spy.mockRestore(); }
      expect((await dpsRow(db, dps.id)).status).toBe('REJECTED');
      const [closed] = await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.id, stale.id));
      expect(closed).toMatchObject({ state: 'COMPLETED', lastError: 'falhou antes' });
      expect(closed.completedAt).not.toBeNull();
      const [archive] = await db.select().from(s.integrationOutbox).where(eq(s.integrationOutbox.id, noise[0].id));
      expect(archive.state).toBe('FAILED'); // recurso não resolvido: continua pendente e alertável
    } finally {
      await db.delete(s.integrationOutbox).where(inArray(s.integrationOutbox.id, noise.map(row => row.id)));
    }
  });
});

describe('aviso fiscal da venda (RF-19)', () => {
  it('a recusa mais recente aparece até outra recusa, aprovação ou cancelamento registrado; andamento não apaga', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const { issuance } = fiscalServices(db, world);
    const notice = async () => (await issuance.state(world.company, sale.id)).fiscalNotice;
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const dated = (id: string, minutesAgo: number) => db.update(s.nfseEmissionRequests).set({ createdAt: at(minutesAgo) }).where(eq(s.nfseEmissionRequests.id, id));
    expect(await notice()).toBeNull();
    const first = await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number: 1 });
    await db.update(s.nfseDps).set({ lastError: 'Motivo A\nE0001 detalhe' }).where(eq(s.nfseDps.id, first.dps.id));
    await dated(first.emission.id, 50);
    expect(await notice()).toEqual({ kind: 'EMISSION', message: 'Motivo A\nE0001 detalhe' });
    const second = await seedEmission(db, world, sale, { dpsStatus: 'RESERVED', number: 2 });
    await dated(second.emission.id, 40);
    expect(await notice()).toEqual({ kind: 'EMISSION', message: 'Motivo A\nE0001 detalhe' }); // em andamento: mantém
    await db.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'Motivo B' }).where(eq(s.nfseDps.id, second.dps.id));
    expect(await notice()).toEqual({ kind: 'EMISSION', message: 'Motivo B' }); // nova recusa substitui
    const third = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 3 });
    await dated(third.emission.id, 30);
    expect(await notice()).toBeNull(); // aprovada
    const refused = await seedCancellationEvent(db, world, third.document!.id, 'REJECTED');
    await db.update(s.nfseDocumentEvents).set({ createdAt: at(20), lastError: NFSE_MESSAGES.CANCEL_DEADLINE }).where(eq(s.nfseDocumentEvents.id, refused.id));
    expect(await notice()).toEqual({ kind: 'CANCELLATION', message: NFSE_MESSAGES.CANCEL_DEADLINE });
    const registered = await seedCancellationEvent(db, world, third.document!.id, 'REGISTERED');
    await db.update(s.nfseDocumentEvents).set({ createdAt: at(10) }).where(eq(s.nfseDocumentEvents.id, registered.id));
    expect(await notice()).toBeNull(); // cancelamento registrado
  });
});

describe('avisos de recusa para quem pediu (RF-18)', () => {
  const rejectedEmission = async (world: World, sale: Sale, number: number, error = 'Motivo') => {
    const seeded = await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number });
    await db.update(s.nfseDps).set({ lastError: error }).where(eq(s.nfseDps.id, seeded.dps.id));
    return seeded.emission;
  };
  it('só o autor, só empresas com acesso a vendas, só não vistas; watch com pedido em andamento', async () => {
    const world = await createWorld(db);
    const service = new NfseRejectionsService(fiscalServices(db, world).database);
    const mine = await rejectedEmission(world, await createConfirmedSale(db, world), 1);
    const foreign = await rejectedEmission(world, await createConfirmedSale(db, world), 2);
    await db.update(s.nfseEmissionRequests).set({ createdByUserId: world.other }).where(eq(s.nfseEmissionRequests.id, foreign.id));
    const { document } = await seedEmission(db, world, await createConfirmedSale(db, world), { dpsStatus: 'AUTHORIZED', number: 3 });
    const refused = await seedCancellationEvent(db, world, document!.id, 'REJECTED');
    const feed = await service.pending(world.owner);
    expect(feed.rejections.map(r => [r.kind, r.id])).toEqual([['EMISSION', mine.id], ['CANCELLATION', refused.id]]);
    expect(feed.rejections[0]).toMatchObject({ companyId: world.company, message: 'Motivo', documentNumber: null });
    expect(feed.rejections[1].documentNumber).toBe(document!.number);
    expect(feed.watch).toBe(false);
    expect((await service.pending(world.other)).rejections).toEqual([]); // autor do `foreign`, mas sem vínculo com a empresa
    await seedEmission(db, world, await createConfirmedSale(db, world), { dpsStatus: 'RESERVED', number: 4 });
    expect((await service.pending(world.owner)).watch).toBe(true);
    await db.update(s.companyUsers).set({ status: 'INACTIVE' }).where(and(eq(s.companyUsers.companyId, world.company), eq(s.companyUsers.userId, world.owner)));
    expect(await service.pending(world.owner)).toEqual({ rejections: [], watch: false });
  });
  it('confirmação idempotente, só do autor', async () => {
    const world = await createWorld(db);
    const service = new NfseRejectionsService(fiscalServices(db, world).database);
    const seen = await rejectedEmission(world, await createConfirmedSale(db, world), 1);
    expect((await service.pending(world.owner)).rejections.map(r => r.id)).toEqual([seen.id]);
    await expect(service.acknowledge(world.other, 'EMISSION', seen.id)).rejects.toBeInstanceOf(NotFoundException);
    await service.acknowledge(world.owner, 'EMISSION', seen.id);
    await service.acknowledge(world.owner, 'EMISSION', seen.id); // segunda aba
    expect((await service.pending(world.owner)).rejections).toEqual([]);
    await expect(service.acknowledge(world.owner, 'CANCELLATION', randomUUID())).rejects.toBeInstanceOf(NotFoundException);
  });
  it('vínculo ativo sem sales.access: não vê a recusa nem a encerra', async () => {
    const world = await createWorld(db);
    const elsewhere = await createWorld(db);
    const service = new NfseRejectionsService(fiscalServices(db, world).database);
    // O titular de `world` entra em `elsewhere` como colaborador ativo só com emissão (sem sales.access).
    const [company] = await db.select({ accountId: s.companies.accountId }).from(s.companies).where(eq(s.companies.id, elsewhere.company));
    await db.insert(s.companyUsers).values({ companyId: elsewhere.company, userId: world.owner, role: 'COLLABORATOR' });
    await db.insert(s.accountMembers).values({ accountId: company.accountId, userId: world.owner, roleLabel: 'COLLABORATOR', permissions: ['sales.nfse_issue'] });
    const hidden = await rejectedEmission(elsewhere, await createConfirmedSale(db, elsewhere), 1, 'X');
    await db.update(s.nfseEmissionRequests).set({ createdByUserId: world.owner }).where(eq(s.nfseEmissionRequests.id, hidden.id));
    expect((await service.pending(world.owner)).rejections).toEqual([]);
    const [row] = await db.select({ at: s.nfseEmissionRequests.noticeClosedAt }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, hidden.id));
    expect(row.at).toBeNull(); // fora do escopo: nem aviso nem encerramento
  });
  it('confirmação de pedido em andamento é recusada (404) e não encerra; a recusa posterior aparece', async () => {
    const world = await createWorld(db);
    const service = new NfseRejectionsService(fiscalServices(db, world).database);
    const running = await seedEmission(db, world, await createConfirmedSale(db, world), { dpsStatus: 'RESERVED', number: 1 });
    await expect(service.acknowledge(world.owner, 'EMISSION', running.emission.id)).rejects.toBeInstanceOf(NotFoundException);
    const [open] = await db.select({ at: s.nfseEmissionRequests.noticeClosedAt }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, running.emission.id));
    expect(open.at).toBeNull();
    await db.update(s.nfseDps).set({ status: 'REJECTED', lastError: 'Motivo tardio' }).where(eq(s.nfseDps.id, running.dps.id));
    expect((await service.pending(world.owner)).rejections.map(r => r.message)).toEqual(['Motivo tardio']);
    const { document } = await seedEmission(db, world, await createConfirmedSale(db, world), { dpsStatus: 'AUTHORIZED', number: 2 });
    const pendingCancel = await seedCancellationEvent(db, world, document!.id, 'PENDING');
    await expect(service.acknowledge(world.owner, 'CANCELLATION', pendingCancel.id)).rejects.toBeInstanceOf(NotFoundException);
  });
  it('só a recusa ainda atual da venda aparece: superada por aprovação some (e é encerrada); com emissão em andamento continua', async () => {
    const world = await createWorld(db);
    const service = new NfseRejectionsService(fiscalServices(db, world).database);
    const dated = (id: string, minutesAgo: number) => db.update(s.nfseEmissionRequests).set({ createdAt: new Date(Date.now() - minutesAgo * 60_000) }).where(eq(s.nfseEmissionRequests.id, id));
    const saleA = await createConfirmedSale(db, world);
    const superseded = await rejectedEmission(world, saleA, 1); await dated(superseded.id, 30);
    const approved = await seedEmission(db, world, saleA, { dpsStatus: 'AUTHORIZED', number: 2 }); await dated(approved.emission.id, 20);
    const saleB = await createConfirmedSale(db, world);
    const current = await rejectedEmission(world, saleB, 3); await dated(current.id, 30);
    const running = await seedEmission(db, world, saleB, { dpsStatus: 'RESERVED', number: 4 }); await dated(running.emission.id, 20);
    const feed = await service.pending(world.owner);
    expect(feed.rejections.map(r => r.id)).toEqual([current.id]);
    expect(feed.watch).toBe(true);
    const closed = async (id: string) => (await db.select({ at: s.nfseEmissionRequests.noticeClosedAt }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, id)))[0].at;
    expect(await closed(superseded.id)).not.toBeNull(); // superada: encerrada de vez
    expect(await closed(approved.emission.id)).not.toBeNull(); // desfecho não recusado: encerrado
    expect(await closed(current.id)).toBeNull();
    expect(await closed(running.emission.id)).toBeNull();
  });
});


describe('tributos federais na prévia (Spec Alíquota D18, T4)', () => {
  // SQL explícito: o tipo do snapshot muda na Task 3 e o caso do PIS simula dado antigo.
  const setItemsTax = (saleId: string, tax: Record<string, unknown>) => setTaxSnapshot(db, saleId, tax);
  const base = { profileName: 'Regra', effectiveFrom: '2026-01-01', issRatePercent: null, inssRatePercent: null, issWithholdingSuggestion: null };

  it('INSS maior que zero em serviço fora da categoria 14 barra com o texto do Anexo IV (Anexo IV, RN3)', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00'); // MEI não tem retenção (WITHHOLDING_MEI); o caso do INSS é de ME/EPP
    const sale = await createConfirmedSale(db, world);
    await setItemsTax(sale.id, { ...base, inssRatePercent: '11.0000' });
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues).toContainEqual(expect.objectContaining({ code: 'INSS_RETENTION_ANNEX_IV_ONLY',
      message: 'A retenção de INSS só se aplica a serviços do Anexo IV (categoria 14). Zere o INSS de Consultoria no controle tributário ou na venda.', target: 'service' }));
    expect(preview.issues.map(i => i.code)).not.toContain('FEDERAL_TAX_UNSUPPORTED');
    expect(preview.canEmit).toBe(false);
  });

  it('PIS antigo no snapshot não barra mais', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    await setItemsTax(sale.id, { ...base, pisRatePercent: '0.6500', cofinsRatePercent: '3.0000', csllRatePercent: '1.0000', irRatePercent: '1.5000' });
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues.map(i => i.code)).not.toContain('INSS_RETENTION_ANNEX_IV_ONLY');
  });
});

describe('migração 0074: limpeza do snapshot tributário (Spec Alíquota D25)', () => {
  it('chaves antigas partem a mesma regra em dois grupos; a limpeza junta de novo e preserva as demais chaves', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.service.id, amount: '40.00' }]);
    const tax = { profileName: 'Regra', effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null, issWithholdingSuggestion: false };
    await db.execute(sql`UPDATE sale_items SET tax_snapshot = ${JSON.stringify(tax)}::jsonb WHERE sale_id = ${sale.id}`);
    await db.execute(sql`UPDATE sale_items SET tax_snapshot = tax_snapshot || '{"pisRatePercent":"0.6500","cofinsRatePercent":null,"csllRatePercent":null,"irRatePercent":null}'::jsonb WHERE id = ${sale.items[0].id}`);
    const services = fiscalServices(db, world);
    expect((await services.previews.build(world.company, sale.id, {})).groups).toHaveLength(2);
    const file = new URL('../database/drizzle/0074_simples_total_tax.sql', import.meta.url);
    for (const statement of readFileSync(file, 'utf8').split('--> statement-breakpoint').filter(part => part.includes('UPDATE "sale_items"')))
      await db.execute(sql.raw(statement));
    const items = await db.select({ taxSnapshot: s.saleItems.taxSnapshot }).from(s.saleItems).where(eq(s.saleItems.saleId, sale.id));
    for (const item of items) expect(item.taxSnapshot).toEqual(tax);
    expect((await services.previews.build(world.company, sale.id, {})).groups).toHaveLength(1);
  });
});

describe('alíquota do Simples na prévia (Spec Alíquota T3)', () => {
  const M4 = 'Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados). Cadastre em Fiscal › Controle de tributação.';

  it('ME/EPP sem alíquota: TOTAL_TAX_REQUIRED aponta o cadastro (M4, RN5)', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, null);
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues).toContainEqual({ code: 'TOTAL_TAX_REQUIRED', message: M4, field: 'items', target: 'sale', severity: 'ERROR' });
    expect(preview.simplesTotalTaxPercent).toBeNull();
    expect(preview.canEmit).toBe(false);
  });

  it('usa o cadastro, emite e o XML enviado leva pTotTribSN com 2 casas (RN3, critério 1)', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(db, world, sefinStub(calls));
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues.filter(i => i.severity === 'ERROR')).toEqual([]);
    expect(preview.simplesTotalTaxPercent).toBe('6.00');
    expect(preview.input).toEqual({});
    await emitAndAuthorize(services, world, sale.id);
    const sent = calls.find(c => c.method === 'POST' && c.path === '/nfse')?.xml ?? '';
    expect(sent).toContain('<totTrib><pTotTribSN>6.00</pTotTribSN></totTrib>');
  });

  it('o input da API vence o cadastro e chega normalizado (D2, RN3)', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), nfsePreviewSchema.parse({ simplesTotalTaxPercent: '7,5' }));
    expect(preview.simplesTotalTaxPercent).toBe('7.50');
    expect(preview.input).toEqual({ simplesTotalTaxPercent: '7.50' });
  });

  it('MEI: percentual resolvido nulo, mesmo com valor guardado, e XML com indTotTrib (RN1)', async () => {
    const world = await createWorld(db);
    await db.update(s.companies).set({ simplesTotalTaxPercent: '6.00' }).where(eq(s.companies.id, world.company));
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.simplesTotalTaxPercent).toBeNull();
    expect(buildDps(preview, preview.groups[0], '1', preview.generatedAt).xml).toContain('<totTrib><indTotTrib>0</indTotTrib></totTrib>');
  });

  it('mudar a alíquota do item entre a prévia e a emissão pede outra prévia, sem reserva (RN7, critério 6)', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.canEmit).toBe(true);
    await db.execute(sql`UPDATE sale_items SET tax_snapshot = jsonb_set(tax_snapshot, '{simplesTotalTaxPercent}', '"7.00"') WHERE sale_id = ${sale.id}`);
    await expect(services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID())).rejects.toThrow('Os dados fiscais ou a série mudaram. Gere outra prévia.');
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toHaveLength(0);
  });

  it('substituta: input, depois a nota original, depois o cadastro (D4, RN4, critério 5)', async () => {
    const substitutionPreview = async (original: Record<string, unknown>, input: Record<string, unknown> = {}) => {
      const world = await createWorld(db);
      await setMeEpp(db, world, '6.00');
      const sale = await createConfirmedSale(db, world);
      const { dps } = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1, substitutionOpen: { reasonCode: '01', reasonText: null, saleVersion: sale.version } });
      await db.update(s.nfseDps).set({ snapshot: { ...(dps.snapshot as Record<string, unknown>), ...original } }).where(eq(s.nfseDps.id, dps.id));
      const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), nfsePreviewSchema.parse(input));
      expect(preview.substitution).toBeTruthy();
      return preview.simplesTotalTaxPercent;
    };
    expect(await substitutionPreview({ simplesTotalTaxPercent: '5.00' })).toBe('5.00');
    expect(await substitutionPreview({ input: { simplesTotalTaxPercent: '4.5' } })).toBe('4.50');
    expect(await substitutionPreview({})).toBe('6.00');
    expect(await substitutionPreview({ simplesTotalTaxPercent: '5.00' }, { simplesTotalTaxPercent: '3' })).toBe('3.00');
  });
});

describe('alíquota do Simples no contrato (Spec Alíquota T3, RN10)', () => {
  const meEppSnapshot = async (percent = '6.00') => {
    const world = await createWorld(db);
    await setMeEpp(db, world, percent);
    const sale = await createConfirmedSale(db, world);
    return fiscalServices(db, world).previews.build(world.company, sale.id, {});
  };

  it('DPS antiga, sem o campo novo: buildDps usa o input dela, normalizado (D17, critério 7)', async () => {
    const snapshot = await meEppSnapshot();
    const { simplesTotalTaxPercent: _, ...legacy } = { ...snapshot, input: { simplesTotalTaxPercent: '4.5' } };
    expect(buildDps(legacy, legacy.groups[0], '1', legacy.generatedAt).xml).toContain('<pTotTribSN>4.50</pTotTribSN>');
  });

  it('recusa regime fora de 2 e 3 e ME/EPP sem percentual válido (M8)', async () => {
    const snapshot = await meEppSnapshot();
    const group = snapshot.groups[0];
    expect(SIMPLES_TOTAL_TAX_CONTRACT_ERROR).toBe('Regime do Simples incompatível com o total aproximado de tributos da nota.');
    for (const simplesOption of ['1', '4', null]) expect(() => buildDps({ ...snapshot, simplesOption }, group, '1', snapshot.generatedAt), String(simplesOption)).toThrow(SIMPLES_TOTAL_TAX_CONTRACT_ERROR);
    expect(() => buildDps({ ...snapshot, simplesTotalTaxPercent: null, input: {} }, group, '1', snapshot.generatedAt)).toThrow(SIMPLES_TOTAL_TAX_CONTRACT_ERROR);
    expect(() => buildDps({ ...snapshot, simplesTotalTaxPercent: '0.00', input: {} }, group, '1', snapshot.generatedAt)).toThrow(SIMPLES_TOTAL_TAX_CONTRACT_ERROR);
  });
});

describe('prontidão: alíquota do Simples (Spec Alíquota T5)', () => {
  const M5 = 'Cadastre a Alíquota do Simples Nacional (tributos aproximados) num controle tributário, em Fiscal › Controle de tributação.';
  it('ME/EPP: ERROR sem alíquota e OK com ela; MEI não tem o item', async () => {
    const world = await createWorld(db);
    await setMeEpp(db, world, null);
    const services = fiscalServices(db, world);
    let result = await services.readiness.check(world.company, world.owner);
    expect(result.checks).toContainEqual({ code: 'TOTAL_TAX', label: 'Alíquota do Simples Nacional', status: 'ERROR', message: M5 });
    expect(result.ready).toBe(false);
    await setMeEpp(db, world, '6.00');
    result = await services.readiness.check(world.company, world.owner);
    expect(result.checks).toContainEqual({ code: 'TOTAL_TAX', label: 'Alíquota do Simples Nacional', status: 'OK', message: 'Cadastrada no controle padrão da empresa inteira: 6,00%.' });
    const mei = await createWorld(db);
    expect((await fiscalServices(db, mei).readiness.check(mei.company, mei.owner)).checks.map(c => c.code)).not.toContain('TOTAL_TAX');
  });
});

describe('desistir da substituição depois da limpeza da 0074 (Spec Alíquota D30)', () => {
  // Snapshot tributário como era gravado antes da 0074: as 4 chaves presentes, mesmo nulas.
  const OLD_TAX = { profileName: 'Regra', effectiveFrom: '2026-01-01', issRatePercent: '2.0000', pisRatePercent: null, cofinsRatePercent: null,
    csllRatePercent: null, irRatePercent: null, inssRatePercent: null, issWithholdingSuggestion: false };
  const cleanup = async () => {
    const file = new URL('../database/drizzle/0074_simples_total_tax.sql', import.meta.url);
    for (const statement of readFileSync(file, 'utf8').split('--> statement-breakpoint').filter(part => part.includes('UPDATE "sale_items"')))
      await db.execute(sql.raw(statement));
  };
  /** Nota autorizada com o snapshot antigo, substituição aberta, venda editada (versão sobe), limpeza aplicada; depois, `change` e a desistência. */
  const discardAfterCleanup = async (change: (saleId: string) => Promise<unknown>) => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    await db.execute(sql`UPDATE sale_items SET tax_snapshot = ${JSON.stringify(OLD_TAX)}::jsonb WHERE sale_id = ${sale.id}`);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    await services.actions.openSubstitution(world.company, world.owner, document!.id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' });
    await db.update(s.sales).set({ version: sql`${s.sales.version} + 1` }).where(eq(s.sales.id, sale.id));
    await cleanup();
    await change(sale.id);
    return services.actions.discardSubstitution(world.company, world.owner, document!.id)
      .then(() => 'OK', (error: ConflictException) => (error.getResponse() as { code?: string }).code);
  };

  it('nota emitida antes da limpeza: desistir funciona com a venda editada sem mudança fiscal', async () => {
    expect(await discardAfterCleanup(async () => undefined)).toBe('OK');
  });
  it('mudança fiscal visível continua bloqueando com SALE_CHANGED', async () => {
    expect(await discardAfterCleanup(saleId => db.execute(sql`UPDATE sale_items SET tax_snapshot = jsonb_set(tax_snapshot, '{issRatePercent}', '"3.0000"') WHERE sale_id = ${saleId}`))).toBe('SALE_CHANGED');
  });
});

describe('pacote de produção 1.01 (D16)', () => {
  const contracts = new URL('../src/fiscal/contracts/', import.meta.url);
  const read = (dir: string, name: string) => readFileSync(new URL(`${dir}/${name}`, contracts), 'utf8');
  it('pacote oficial 20260209 só com as correções locais comentadas (série sem âncoras e chave alfanumérica)', () => {
    const names = readdirSync(new URL('production-20260209/', contracts)).sort();
    expect(names).toEqual(['CNC_v1.00.xsd', 'DPS_v1.01.xsd', 'NFSe_v1.01.xsd', 'evento_v1.01.xsd', 'pedRegEvento_v1.01.xsd', 'tiposCnc_v1.00.xsd', 'tiposComplexos_v1.01.xsd', 'tiposEventos_v1.01.xsd', 'tiposSimples_v1.01.xsd', 'xmldsig-core-schema.xsd']);
    // 1 (TSSerieDPS) + 4 (TSChaveNFSe, TSIdNFSe, TSIdPedRegEvt, TSIdEvento), todas datadas 08/12/2026
    expect(names.map(n => read('production-20260209', n)).join('\n').match(/GestaoNF \d{2}\/\d{2}\/\d{4}/g)).toEqual(Array(5).fill('GestaoNF 08/12/2026'));
    const simple = read('production-20260209', 'tiposSimples_v1.01.xsd');
    expect(simple).toContain('<xs:pattern value="1\\.00|1\\.01"/>'); // TVerNFSe oficial, sem o 1.02 da homologação
    expect(simple).toContain('<xs:pattern value="0{0,4}\\d{1,5}"/>');
  });
  it('nenhum pacote tem padrão com âncora ^ ou $ (o libxml2 lê como literal)', () => {
    for (const dir of readdirSync(contracts, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name))
      for (const name of readdirSync(new URL(`${dir}/`, contracts)).filter(n => n.endsWith('.xsd')))
        expect(read(dir, name), `${dir}/${name}`).not.toMatch(/<xs:pattern value="\^|\$"\s*\/>/);
  });
});

describe('leiaute por ambiente (D16)', () => {
  const nbs = (JSON.parse(readFileSync(new URL('../src/fiscal/contracts/homologation-20261124/nbs-codes.json', import.meta.url), 'utf8')) as string[])[0];
  async function fullMeEpp() {
    const world = await createWorld(db);
    await setMeEpp(db, world, '6.00');
    const sale = await createConfirmedSale(db, world);
    const base = await fiscalServices(db, world).previews.build(world.company, sale.id, {});
    const snapshot = { ...base, issuer: { ...base.issuer, municipalRegistration: '12345' },
      customer: { ...base.customer, cityIbgeCode: CITY, postalCode: '20000000', street: 'Rua A', number: '1', district: 'Centro', email: 'cliente@example.test' } };
    return { world, snapshot, group: { ...snapshot.groups[0], nbsCode: nbs, municipalTaxCode: '001', discountAmount: '10.00' } };
  }
  it('registro: produção 1.01 no pacote oficial; homologação 1.02', () => {
    expect(NFSE_ENVIRONMENTS.PRODUCTION).toMatchObject({ tpAmb: '1', layoutVersion: '1.01', contractId: 'national-production-20260209', schemaDir: 'production-20260209', allowedHost: TEST_PRODUCTION_HOST });
    expect(NFSE_ENVIRONMENTS.HOMOLOGATION).toMatchObject({ layoutVersion: '1.02', schemaDir: 'homologation-20261124' });
  });
  it('mesma DPS: produção em 1.01 (sem finNFSe/indDest, cNBS após xDescServ) e homologação em 1.02, cada uma válida no próprio pacote', async () => {
    const { world, snapshot, group } = await fullMeEpp();
    const subst = { documentId: randomUUID(), accessKey: accessKey(world.issuerTaxId, 1), reasonCode: '99', reasonText: 'Correção de dados do tomador' };
    for (const variant of [snapshot, { ...snapshot, substitution: subst }]) {
      const production = buildDps({ ...variant, environment: 'PRODUCTION' }, group, '1', variant.generatedAt).xml;
      const homologation = buildDps({ ...variant, environment: 'HOMOLOGATION' }, group, '1', variant.generatedAt).xml;
      expect(production).toContain('versao="1.01"');
      expect(production).not.toMatch(/<finNFSe>|<indDest>/);
      expect(production).toMatch(/<\/xDescServ><cNBS>/);
      expect(homologation).toContain('versao="1.02"');
      expect(homologation).toMatch(/<finNFSe>0<\/finNFSe>[\s\S]*<indDest>0<\/indDest>[\s\S]*<\/cNBS><xDescServ>/);
      expect(await validateFiscalXml(production, 'DPS', 'PRODUCTION')).toEqual({ valid: true, errors: [] });
      expect(await validateFiscalXml(homologation, 'DPS', 'HOMOLOGATION')).toEqual({ valid: true, errors: [] });
    }
  });
  it('a DPS de um leiaute não passa no pacote do outro (os pacotes realmente divergem)', async () => {
    const { snapshot, group } = await fullMeEpp();
    const production = buildDps({ ...snapshot, environment: 'PRODUCTION' }, group, '1', snapshot.generatedAt).xml;
    const homologation = buildDps({ ...snapshot, environment: 'HOMOLOGATION' }, group, '1', snapshot.generatedAt).xml;
    expect((await validateFiscalXml(production, 'DPS', 'HOMOLOGATION')).valid).toBe(false);
    expect((await validateFiscalXml(homologation, 'DPS', 'PRODUCTION')).valid).toBe(false);
  });
  it('pedido de cancelamento assinado leva a versão do ambiente e é válido no pacote dele (inclusive chave alfanumérica)', async () => {
    const taxId = newCnpj(); const { key, cert } = testCredential();
    const alphanumeric = `${CITY}22${taxId}${'0'.repeat(17)}00001BZXU5`; // código numérico final alfanumérico, como a SEFIN gera
    expect(alphanumeric).toHaveLength(50);
    for (const [environment, versao] of [['PRODUCTION', '1.01'], ['HOMOLOGATION', '1.02']] as const)
      for (const chave of [accessKey(taxId, 1), alphanumeric]) {
        const signed = signEvent(buildCancellationRequest({ accessKey: chave, authorTaxId: taxId, reasonCode: '1', reasonText: 'Erro de digitação no valor', environment, at: new Date('2026-12-08T12:00:00Z') }), key, cert, 'RSA_SHA256');
        expect(signed).toContain(`versao="${versao}"`);
        expect(await validateEventXml(signed, 'pedRegEvento', environment), `${environment} ${chave}`).toEqual({ valid: true, errors: [] });
        // evento devolvido pela SEFIN, que embute o pedido: o Id dele (EVT + chave + tipo + sequência) também leva a chave
        const pedido = signed.replace(/^<\?xml[^>]*\?>/, '');
        const evento = signXml(`<?xml version="1.0" encoding="UTF-8"?><evento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="${versao}"><infEvento Id="EVT${chave}101101001"><verAplic>ADN-1.0</verAplic><ambGer>${environment === 'PRODUCTION' ? '1' : '2'}</ambGer><nSeqEvento>1</nSeqEvento><dhProc>2026-12-08T12:00:05+00:00</dhProc><nDFSe>1</nDFSe>${pedido}</infEvento></evento>`, 'infEvento', key, cert, 'RSA_SHA256');
        expect(await validateEventXml(evento, 'evento', environment), `evento ${environment} ${chave}`).toEqual({ valid: true, errors: [] });
      }
  });
  it('nota real 1.01: enviada em 1.01, autorizada sem aviso de esquema e com DANFSe', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const sale = await createConfirmedSale(db, world);
    const calls: SefinRequest[] = [];
    const { dps, document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub(calls)), world, sale.id);
    expect(calls[0].xml).toContain('versao="1.01"');
    expect(document).toMatchObject({ environment: 'PRODUCTION', status: 'AUTHORIZED' });
    expect(await validateFiscalXml(document.officialXml, 'NFSe', 'PRODUCTION')).toEqual({ valid: true, errors: [] });
    expect(await db.select().from(s.nfseEvents).where(and(eq(s.nfseEvents.dpsId, dps.id), eq(s.nfseEvents.action, 'SCHEMA_WARNING')))).toEqual([]);
    expect(danfseContent({ officialXml: document.officialXml, status: 'AUTHORIZED' }).qrUrl).toContain(document.accessKey);
    // chave com o código final alfanumérico (TSIdNFSe e TSChaveNFSe corrigidos no pacote de produção)
    const alphanumeric = `${document.accessKey.slice(0, 40)}00001BZXU5`;
    expect(await validateFiscalXml(document.officialXml.replaceAll(document.accessKey, alphanumeric), 'NFSe', 'PRODUCTION')).toEqual({ valid: true, errors: [] });
  }, 30_000); // emissão real; sob a suíte inteira em paralelo passa dos 5 s padrão

  const KEY = '[0-9]{8}(1[0-9]{14}|2[0-9A-Z]{14})[0-9]{17}[0-9A-Z]{10}';
  const ALNUM_CNPJ = '12ABC34501DE35';
  const alnumKey = `${CITY}22${ALNUM_CNPJ}${'0'.repeat(17)}00001BZXU5`;
  it('os dois pacotes usam a mesma regra de chave nos 4 tipos', () => {
    const pattern = (dir: string, type: string) => new RegExp(`<xs:simpleType name="${type}">[\\s\\S]*?<xs:pattern value="([^"]+)"`)
      .exec(readFileSync(new URL(`../src/fiscal/contracts/${dir}/tiposSimples_v1.01.xsd`, import.meta.url), 'utf8'))?.[1];
    for (const dir of ['homologation-20261124', 'production-20260209'])
      expect({ chave: pattern(dir, 'TSChaveNFSe'), nfse: pattern(dir, 'TSIdNFSe'), pedido: pattern(dir, 'TSIdPedRegEvt'), evento: pattern(dir, 'TSIdEvento') }, dir)
        .toEqual({ chave: KEY, nfse: `NFS${KEY}`, pedido: `PRE${KEY}[0-9]{6}`, evento: `EVT${KEY}[0-9]{9}` });
    expect(ACCESS_KEY_PATTERN.test(alnumKey)).toBe(true);
  });
  it('homologação: chave com CNPJ e cauda alfanuméricos passa no cancelamento, na substituta e na NFS-e', async () => {
    const { key, cert } = testCredential();
    const signed = signEvent(buildCancellationRequest({ accessKey: alnumKey, authorTaxId: ALNUM_CNPJ, reasonCode: '1', reasonText: 'Erro de digitação no valor', environment: 'HOMOLOGATION', at: new Date('2026-12-08T12:00:00Z') }), key, cert, 'RSA_SHA256');
    expect(await validateEventXml(signed, 'pedRegEvento', 'HOMOLOGATION')).toEqual({ valid: true, errors: [] });
    const { snapshot, group } = await fullMeEpp();
    const substitute = buildDps({ ...snapshot, environment: 'HOMOLOGATION', substitution: { documentId: randomUUID(), accessKey: alnumKey, reasonCode: '01', reasonText: null } }, group, '1', snapshot.generatedAt).xml;
    expect(await validateFiscalXml(substitute, 'DPS', 'HOMOLOGATION')).toEqual({ valid: true, errors: [] });
    enableHomologation();
    const world = await createWorld(db);
    const { document } = await emitAndAuthorize(fiscalServices(db, world, sefinStub([])), world, (await createConfirmedSale(db, world)).id);
    const tail = `${document.accessKey.slice(0, 40)}00001BZXU5`;
    expect(await validateFiscalXml(document.officialXml.replaceAll(document.accessKey, tail), 'NFSe', 'HOMOLOGATION')).toEqual({ valid: true, errors: [] });
  }, 30_000); // emissão real; sob a suíte inteira em paralelo passa dos 5 s padrão
  it('produção: tomador com CNPJ alfanumérico barra a prévia com XML_SCHEMA e não reserva número (D16 item 4)', async () => {
    enableProduction();
    const world = await createWorld(db, 'PRODUCTION');
    const services = fiscalServices(db, world);
    const numeric = await services.previews.create(world.company, world.owner, (await createConfirmedSale(db, world)).id, randomUUID(), {});
    expect(numeric.issues.map(i => i.code)).not.toContain('XML_SCHEMA'); // controle
    await db.update(s.customers).set({ kind: 'PJ', taxId: ALNUM_CNPJ }).where(eq(s.customers.id, world.customer.id));
    const sale = await createConfirmedSale(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues.map(i => i.code)).toContain('XML_SCHEMA');
    await expect(services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID())).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, world.company))).toEqual([]);
    const [series] = await db.select().from(s.nfseSeries).where(eq(s.nfseSeries.id, world.series.id));
    expect(series.nextNumber).toBe(1n);
  }, 30_000); // emissão real; sob a suíte inteira em paralelo passa dos 5 s padrão
});

describe('caracterização dos núcleos InTx (Spec Nero NFS-e T1)', () => {
  const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: { getStatus?: () => number; getResponse?: () => unknown }) =>
    ({ status: error.getStatus?.(), body: error.getResponse?.() }));

  it('create: mesma chave devolve a mesma prévia; outra entrada com a mesma chave é recusada', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const key = randomUUID();
    const first = await services.previews.create(world.company, world.owner, sale.id, key, {});
    expect((await services.previews.create(world.company, world.owner, sale.id, key, {})).id).toBe(first.id);
    expect(first).toMatchObject({ canEmit: true, stale: false, environment: 'HOMOLOGATION' });
    expect(await refusal(services.previews.create(world.company, world.owner, sale.id, key, { competence: '2026-11-01' })))
      .toMatchObject({ status: 409, body: { message: 'Chave de prévia já usada com outros dados.' } });
  });

  it('emit: idempotente pela chave; chave com outra prévia; venda em andamento; prévia vencida', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    const key = randomUUID();
    const emission = await services.issuance.emit(world.company, world.owner, sale.id, preview.id, key);
    expect(emission).toMatchObject({ kind: 'ISSUE', environment: 'HOMOLOGATION', status: 'PROCESSING' });
    expect((await services.issuance.emit(world.company, world.owner, sale.id, preview.id, key)).id).toBe(emission.id);
    const other = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(await refusal(services.issuance.emit(world.company, world.owner, sale.id, other.id, key)))
      .toMatchObject({ status: 409, body: { message: 'Esta chave de emissão foi usada com outros dados.' } });
    expect(await refusal(services.issuance.emit(world.company, world.owner, sale.id, other.id, randomUUID())))
      .toMatchObject({ status: 409, body: { code: 'NFSE_IN_PROGRESS' } });
    await db.update(s.nfseDps).set({ status: 'AUTHORIZED' }).where(eq(s.nfseDps.emissionId, emission.id));
    const second = await createConfirmedSale(db, world);
    const old = await services.previews.create(world.company, world.owner, second.id, randomUUID(), {});
    const past = new Date(Date.now() - 6 * 60000).toISOString();
    await db.execute(sql`UPDATE nfse_previews SET snapshot = jsonb_set(snapshot, '{generatedAt}', to_jsonb(${past}::text)) WHERE id = ${old.id}`);
    expect(await refusal(services.issuance.emit(world.company, world.owner, second.id, old.id, randomUUID())))
      .toMatchObject({ status: 409, body: { message: 'A prévia expirou. Atualize os dados antes de emitir.' } });
  });

  it('emit: pendência da prévia vira NFSE_NOT_READY com a mensagem do domínio', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    await db.update(s.customers).set({ taxId: null, kind: null }).where(eq(s.customers.id, world.customer.id));
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(await refusal(services.issuance.emit(world.company, world.owner, sale.id, preview.id, randomUUID())))
      .toMatchObject({ status: 422, body: { code: 'NFSE_NOT_READY', message: expect.stringContaining('Informe CPF/CNPJ válido de um cliente brasileiro.') } });
  });

  it('requestCancellation: retrato da chave, idempotência, chave com outros dados e pedido em andamento', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const key = randomUUID();
    const input = { reasonCode: '1' as const, reasonText: 'Erro de digitação no valor', cancelSale: false };
    expect(await refusal(services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), { ...input, cancelSale: true })))
      .toMatchObject({ status: 409, body: { code: 'SALE_CANCEL_SETTING_CHANGED' } });
    const event = await services.actions.requestCancellation(world.company, world.owner, document.id, key, input);
    expect(event).toMatchObject({ status: 'PENDING', reasonCode: '1', cancelSale: false });
    expect((await services.actions.requestCancellation(world.company, world.owner, document.id, key, input)).id).toBe(event.id);
    expect(await refusal(services.actions.requestCancellation(world.company, world.owner, document.id, key, { ...input, reasonText: 'Outro texto de motivo' })))
      .toMatchObject({ status: 409, body: { message: 'Esta chave foi usada com outros dados de cancelamento.' } });
    expect(await refusal(services.actions.requestCancellation(world.company, world.owner, document.id, randomUUID(), input)))
      .toMatchObject({ status: 409, body: { code: 'NFSE_IN_PROGRESS' } });
  });

  it('openSubstitution e discardSubstitution: abre, recusa a segunda abertura, desiste e recusa desistir de novo', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    expect(await services.actions.openSubstitution(world.company, world.owner, document.id, { reasonCode: '99', reasonText: ' Descrição do serviço errada ' }))
      .toMatchObject({ documentId: document.id, reasonCode: '99', reasonText: 'Descrição do serviço errada' });
    expect(await refusal(services.actions.openSubstitution(world.company, world.owner, document.id, { reasonCode: '01' })))
      .toMatchObject({ status: 409, body: { code: 'SUBSTITUTION_ALREADY_OPEN' } });
    await services.actions.discardSubstitution(world.company, world.owner, document.id);
    const [row] = await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id));
    expect(row.substitutionReasonCode).toBeNull();
    expect(await refusal(services.actions.discardSubstitution(world.company, world.owner, document.id)))
      .toMatchObject({ status: 409, body: { code: 'SUBSTITUTION_NOT_OPEN' } });
  });
});

/** Roda o trabalho numa transação que sempre é revertida e devolve o resultado (falhas de expectativa dentro dela sobem normalmente). */
class Rollback extends Error {}
async function withRollback<T>(work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  let result!: T;
  await db.transaction(async tx => { result = await work(tx); throw new Rollback(); }).catch(error => { if (!(error instanceof Rollback)) throw error; });
  return result;
}

describe('prévia na transação do chamador (Spec Nero NFS-e D12)', () => {
  it('createInTx grava na transação, é idempotente pela chave e some no rollback', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const key = randomUUID();
    const ids = await withRollback(async tx => {
      const preview = await services.previews.createInTx(tx, world.company, world.owner, sale.id, key, {});
      expect(preview).toMatchObject({ canEmit: true, saleId: sale.id, environment: 'HOMOLOGATION' });
      const again = await services.previews.createInTx(tx, world.company, world.owner, sale.id, key, {});
      return [preview.id, again.id];
    });
    expect(ids[1]).toBe(ids[0]);
    expect(await db.select().from(s.nfsePreviews).where(eq(s.nfsePreviews.requestKey, key))).toHaveLength(0);
  });

  it('emissionIssues lê a trava com o executor recebido', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const preview = await services.previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    const codes = await withRollback(async tx => {
      await seedEmission(tx as never, world, sale, { dpsStatus: 'UNKNOWN', number: 7 });
      return {
        inside: (await services.previews.emissionIssues(world.company, preview, tx)).map(issue => issue.code),
        outside: (await services.previews.emissionIssues(world.company, preview)).map(issue => issue.code),
      };
    });
    expect(codes.inside).toContain('NFSE_COMPANY_LOCKED');
    expect(codes.outside).not.toContain('NFSE_COMPANY_LOCKED');
  });
});

describe('emissão na transação do chamador (Spec Nero NFS-e D12)', () => {
  const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: { getStatus?: () => number; getResponse?: () => unknown }) =>
    ({ status: error.getStatus?.(), body: error.getResponse?.() }));
  const counts = async (companyId: string) => ({
    previews: (await db.select().from(s.nfsePreviews).where(eq(s.nfsePreviews.companyId, companyId))).length,
    emissions: (await db.select().from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.companyId, companyId))).length,
    dps: (await db.select().from(s.nfseDps).where(eq(s.nfseDps.companyId, companyId))).length,
    nextNumber: (await db.select().from(s.nfseSeries).where(eq(s.nfseSeries.companyId, companyId)))[0].nextNumber,
  });

  it('reserva com a chave recebida e o usuário; o rollback não deixa prévia, solicitação, DPS nem série alterada', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const before = await counts(world.company);
    const key = randomUUID();
    const seen = await withRollback(async tx => {
      const result = await services.issuance.emitInTx(tx, world.company, world.owner, sale.id, key);
      const [row] = await tx.select().from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, result.emissionId));
      return { result, row };
    });
    expect(seen.result).toMatchObject({ kind: 'ISSUE', environment: 'HOMOLOGATION', substitutesDocumentId: null });
    expect(seen.row).toMatchObject({ requestKey: key, createdByUserId: world.owner, saleId: sale.id, kind: 'ISSUE' });
    expect(await counts(world.company)).toEqual(before);
  });

  it('ME/EPP: sem alíquota no cadastro é NFSE_NOT_READY com a mensagem do site; com alíquota, reserva', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    await setMeEpp(db, world, null);
    expect(await withRollback(tx => refusal(services.issuance.emitInTx(tx, world.company, world.owner, sale.id, randomUUID()))))
      .toMatchObject({ status: 422, body: { code: 'NFSE_NOT_READY', message: expect.stringContaining('Escolha na venda um controle tributário com a Alíquota do Simples Nacional (tributos aproximados)') } });
    await setMeEpp(db, world, '6.0000');
    expect((await withRollback(tx => services.issuance.emitInTx(tx, world.company, world.owner, sale.id, randomUUID()))).kind).toBe('ISSUE');
  });

  it('trava da empresa vira NFSE_NOT_READY com "Nota travada, aguarde."', async () => {
    const world = await createWorld(db);
    const other = await createConfirmedSale(db, world);
    const sale = await createConfirmedSale(db, world);
    await seedEmission(db, world, other, { dpsStatus: 'RESERVED', number: 1 });
    const services = fiscalServices(db, world);
    expect(await withRollback(tx => refusal(services.issuance.emitInTx(tx, world.company, world.owner, sale.id, randomUUID()))))
      .toMatchObject({ status: 422, body: { code: 'NFSE_NOT_READY', message: expect.stringContaining('Nota travada, aguarde.') } });
  });

  it('o modo decide a permissão: com substituição aberta, quem só tem Emitir NFS-e é recusado', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    await services.actions.openSubstitution(world.company, world.owner, document.id, { reasonCode: '99', reasonText: 'Descrição do serviço errada' });
    const member = await seedMember(db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access', 'sales.nfse_issue']);
    expect(await withRollback(tx => refusal(services.issuance.emitInTx(tx, world.company, member, sale.id, randomUUID())))).toMatchObject({ status: 403 });
    expect(await withRollback(tx => services.issuance.emitInTx(tx, world.company, world.owner, sale.id, randomUUID())))
      .toMatchObject({ kind: 'SUBSTITUTION', substitutesDocumentId: document.id });
  });
});

describe('ordem de locks da emissão do Nero (Spec Nero NFS-e D23)', () => {
  it('emitInTx trava a empresa antes de tocar na venda: com a empresa ocupada, a venda segue livre', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world);
    const site = await holdCompanyLock(db, world.company);
    const nero = db.transaction((tx) => services.issuance.emitInTx(tx, world.company, world.owner, sale.id, randomUUID()));
    await waitForLockWait(db);
    expect(await saleRowIsFree(db, sale.id)).toBe(true);
    await site.release();
    await expect(nero).resolves.toMatchObject({ kind: 'ISSUE' });
  });
});

describe('cancelamento e substituição na transação do chamador (Spec Nero NFS-e D13)', () => {
  it('requestCancellationInTx grava evento e outbox só na transação, com a chave e o retrato recebidos', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const key = randomUUID();
    const event = await withRollback(tx => services.actions.requestCancellationInTx(tx, world.company, world.owner, document.id, key,
      { reasonCode: '2', reasonText: '  Serviço não foi prestado  ', cancelSale: false }));
    expect(event).toMatchObject({ requestKey: key, reasonCode: '2', reasonText: 'Serviço não foi prestado', status: 'PENDING', cancelSale: false, createdByUserId: world.owner });
    expect(await db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.documentId, document.id))).toHaveLength(0);
  });

  it('openSubstitutionInTx abre só na transação', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const services = fiscalServices(db, world, sefinStub([]));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const inside = await withRollback(async tx => {
      await services.actions.openSubstitutionInTx(tx, world.company, world.owner, document.id, { reasonCode: '01', reasonText: 'Desenquadramento retroativo' });
      return (await tx.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id)))[0].substitutionReasonCode;
    });
    expect(inside).toBe('01');
    expect((await db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.id, document.id)))[0].substitutionReasonCode).toBeNull();
  });
});

describe('notas e arquivos da venda (Spec Nero NFS-e RN29)', () => {
  const files = (world: Awaited<ReturnType<typeof createWorld>>, saleId: string) => saleNoteFiles(db, world.company, saleId);

  it('sem nota; emissão em andamento; vigente com cancelamento em andamento', async () => {
    const world = await createWorld(db);
    const none = await createConfirmedSale(db, world);
    expect(await files(world, none.id)).toMatchObject({ situation: 'SEM_NOTA', notes: [] });
    const running = await createConfirmedSale(db, world);
    await seedEmission(db, world, running, { dpsStatus: 'SENDING', number: 1 });
    expect(await files(world, running.id)).toMatchObject({ situation: 'AGUARDANDO_SEFIN', notes: [] });
    const active = await createConfirmedSale(db, world);
    const { document } = await seedEmission(db, world, active, { dpsStatus: 'AUTHORIZED', number: 2 });
    await seedCancellationEvent(db, world, document!.id, 'PENDING');
    expect(await files(world, active.id)).toMatchObject({ situation: 'AUTORIZADA', cancellationInProgress: true, cancellationRejected: null, notes: [{ id: document!.id, number: '2', status: 'AUTHORIZED' }] });
  });

  it('recusa como desfecho mais recente com a original vigente; cancelamento recusado; nota cancelada; notas da solicitação', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const original = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1 });
    const rejected = await seedEmission(db, world, sale, { dpsStatus: 'REJECTED', number: 2, kind: 'SUBSTITUTION', substitutesDocumentId: original.document!.id });
    await db.update(s.nfseDps).set({ lastError: 'E0310 Recusa de teste.' }).where(eq(s.nfseDps.id, rejected.dps.id));
    expect(await files(world, sale.id)).toMatchObject({ situation: 'RECUSADA', rejection: 'E0310 Recusa de teste.', notes: [{ id: original.document!.id }] });

    const other = await createConfirmedSale(db, world);
    const authorized = await seedEmission(db, world, other, { dpsStatus: 'AUTHORIZED', number: 3 });
    const event = await seedCancellationEvent(db, world, authorized.document!.id, 'REJECTED');
    await db.update(s.nfseDocumentEvents).set({ lastError: 'E1235 Cancelamento recusado.' }).where(eq(s.nfseDocumentEvents.id, event.id));
    expect(await files(world, other.id)).toMatchObject({ situation: 'AUTORIZADA', cancellationRejected: 'E1235 Cancelamento recusado.' });

    const cancelled = await createConfirmedSale(db, world);
    const gone = await seedEmission(db, world, cancelled, { dpsStatus: 'AUTHORIZED', number: 4, documentStatus: 'CANCELLED' });
    expect(await files(world, cancelled.id)).toMatchObject({ situation: 'CANCELADA', notes: [{ id: gone.document!.id, status: 'CANCELLED' }] });
    expect((await emissionDocuments(db, world.company, gone.emission.id)).map(note => note.id)).toEqual([gone.document!.id]);
  });

  it('emissionDocuments devolve as notas da solicitação na ordem da numeração, mesmo com a de número maior autorizada primeiro', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const first = await seedEmission(db, world, sale, { dpsStatus: 'AUTHORIZED', number: 1 });
    const { id: _dpsId, updatedAt: _dpsUpdated, ...dpsBase } = first.dps;
    const [dps2] = await db.insert(s.nfseDps).values({ ...dpsBase, dpsNumber: 2n, groupKey: 'g2', requestKey: randomUUID(), identifier: `${dpsBase.identifier!.slice(0, -1)}2` }).returning();
    const { id: _docId, createdAt: _docCreated, ...docBase } = first.document!;
    const [doc2] = await db.insert(s.nfseDocuments).values({ ...docBase, dpsId: dps2.id, number: '2', accessKey: accessKey(world.issuerTaxId, 2), authorizedAt: new Date(Date.now() - 60_000) }).returning();
    await db.update(s.nfseDocuments).set({ authorizedAt: new Date() }).where(eq(s.nfseDocuments.id, first.document!.id));
    expect((await emissionDocuments(db, world.company, first.emission.id)).map(note => note.id)).toEqual([first.document!.id, doc2.id]);
  });
});

describe('venda com mais de um serviço não emite', () => {
  const M = 'Não é possível emitir uma nota fiscal com dois serviços adicionados. Separe-os em vendas diferentes.';

  it('dois serviços na venda: MULTIPLE_SERVICES_UNSUPPORTED bloqueia a emissão', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world, [{ serviceId: world.service.id, amount: '60.00' }, { serviceId: world.service.id, amount: '40.00' }]);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues).toContainEqual(expect.objectContaining({ code: 'MULTIPLE_SERVICES_UNSUPPORTED', message: M, field: 'items', target: 'sale', severity: 'ERROR' }));
    expect(preview.canEmit).toBe(false);
  });

  it('um serviço na venda: sem o bloqueio', async () => {
    const world = await createWorld(db);
    const sale = await createConfirmedSale(db, world);
    const preview = await fiscalServices(db, world).previews.create(world.company, world.owner, sale.id, randomUUID(), {});
    expect(preview.issues.map(i => i.code)).not.toContain('MULTIPLE_SERVICES_UNSUPPORTED');
  });
});
