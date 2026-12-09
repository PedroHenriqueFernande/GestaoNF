// backend/tests/nfse-xml-export.test.ts
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../src/database/database.module.js';
import { unzipSync, strFromU8 } from 'fflate';
import { maskEmail, NfseXmlExportService, XmlPackageTooLargeError } from '../src/fiscal/nfse-xml-export.service.js';
import { createIsolatedDatabase } from './nfse-fixtures.js';
import { productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { ThrottleModule } from '../src/common/throttle.module.js';
import { policyOf } from '../src/permissions/permission.decorators.js';
import { AccountantXmlDeliveryService } from '../src/fiscal/accountant-xml-delivery.service.js';
import { NfseXmlExportController } from '../src/fiscal/nfse-xml-export.controller.js';
import { xmlPeriodSchema } from '../src/fiscal/nfse.schemas.js';
import { createHttpApp } from './helpers/crm-test-env.js';
import { seedMember } from './helpers/crm-test-env.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let service: NfseXmlExportService;
beforeAll(async () => { env = await createIsolatedDatabase('xml_export'); service = new NfseXmlExportService({ db: env.db } as unknown as DatabaseService); });
afterAll(async () => { await env?.drop(); });
const NOW = new Date('2026-12-08T15:00:00Z');

describe('período e resumo', () => {
  it('respeita as bordas do mês em America/Sao_Paulo', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-01T02:59:59Z') }); // 31/10 23:59:59 local
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: new Date('2026-11-01T03:00:00Z') }); // 01/11 00:00 local
    await seedDocument(env.db, world, sale, { number: 3, authorizedAt: new Date('2026-12-01T02:59:59Z') }); // 30/11 23:59:59 local
    expect((await service.summary(world.company, { year: 2026, month: 11 }, NOW)).documentCount).toBe(2);
    expect((await service.summary(world.company, { year: 2026, month: 10 }, NOW)).documentCount).toBe(1);
  });
  it('usa o fuso da própria empresa', async () => {
    const { world, sale } = await productionWorld(env.db);
    await env.db.update(s.companies).set({ timezone: 'America/Manaus' }).where(eq(s.companies.id, world.company));
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-01T03:30:00Z') }); // 31/10 23:30 em Manaus
    expect((await service.summary(world.company, { year: 2026, month: 10 }, NOW)).documentCount).toBe(1);
  });
  it('conta só produção autorizada da própria empresa', async () => {
    const { world, sale } = await productionWorld(env.db);
    const at = new Date('2026-11-10T12:00:00Z');
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: at, status: 'CANCELLED' });
    await seedDocument(env.db, world, sale, { number: 3, authorizedAt: at, status: 'SUBSTITUTED' });
    await seedDocument(env.db, world, sale, { number: 4, authorizedAt: at, environment: 'HOMOLOGATION' });
    const other = await productionWorld(env.db);
    await seedDocument(env.db, other.world, other.sale, { number: 1, authorizedAt: at });
    expect((await service.summary(world.company, { year: 2026, month: 11 }, NOW)).documentCount).toBe(1);
  });
  it('devolve mês corrente, primeiro ano, nome do arquivo e destinatário mascarado', async () => {
    const { world, sale } = await productionWorld(env.db, 'contador@escritorio.com.br');
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-10T12:00:00Z') });
    expect(await service.summary(world.company, { year: 2026, month: 11 }, NOW)).toEqual({
      period: '2026-11', currentPeriod: '2026-12', firstYear: 2026, documentCount: 1,
      fileName: `XMLs-${world.issuerTaxId}-2026-11.zip`, accountingEmail: { configured: true, masked: 'c***@escritorio.com.br' },
    });
  });
  it('sem notas e sem e-mail: primeiro ano nulo e "não cadastrado"', async () => {
    const { world } = await productionWorld(env.db, null);
    const result = await service.summary(world.company, { year: 2026, month: 11 }, NOW);
    expect(result).toMatchObject({ firstYear: null, documentCount: 0, accountingEmail: { configured: false, masked: null } });
  });
  it('recusa mês futuro e aceita o corrente', async () => {
    const { world } = await productionWorld(env.db);
    await expect(service.summary(world.company, { year: 2027, month: 1 }, NOW)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
    await expect(service.summary(world.company, { year: 2026, month: 12 }, NOW)).resolves.toMatchObject({ period: '2026-12' });
  });
  it('mascara o endereço', () => {
    expect(maskEmail('contador@escritorio.com.br')).toBe('c***@escritorio.com.br');
  });
});

describe('zip do mês', () => {
  it('tem uma pasta AAAA-MM com um XML por nota, na ordem, com o conteúdo oficial byte a byte', async () => {
    const { world, sale } = await productionWorld(env.db);
    const accented = '<NFSe>onze: serviço de manutenção ção</NFSe>';
    const a = await seedDocument(env.db, world, sale, { number: 11, authorizedAt: new Date('2026-11-20T12:00:00Z'), xml: accented });
    const b = await seedDocument(env.db, world, sale, { number: 10, authorizedAt: new Date('2026-11-05T12:00:00Z'), xml: '<NFSe>dez</NFSe>' });
    await seedDocument(env.db, world, sale, { number: 12, authorizedAt: new Date('2026-11-06T12:00:00Z'), status: 'CANCELLED' });
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    const pkg = await service.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds);
    expect(pkg.documentCount).toBe(2);
    expect(pkg.fileName).toBe(`XMLs-${world.issuerTaxId}-2026-11.zip`);
    const files = unzipSync(new Uint8Array(pkg.content));
    expect(Object.keys(files)).toEqual([`2026-11/NFSe-10-${b.accessKey}.xml`, `2026-11/NFSe-11-${a.accessKey}.xml`]);
    expect(Buffer.from(files[`2026-11/NFSe-10-${b.accessKey}.xml`]).equals(Buffer.from('<NFSe>dez</NFSe>', 'utf8'))).toBe(true);
    expect(Buffer.from(files[`2026-11/NFSe-11-${a.accessKey}.xml`]).equals(Buffer.from(accented, 'utf8'))).toBe(true);
    expect(strFromU8(files[`2026-11/NFSe-11-${a.accessKey}.xml`])).toBe(accented);
  });
  it('usa "empresa" no nome do arquivo quando a empresa não tem CNPJ', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-05T12:00:00Z') });
    await env.db.update(s.companies).set({ taxId: null }).where(eq(s.companies.id, world.company));
    expect((await service.summary(world.company, { year: 2026, month: 11 }, NOW)).fileName).toBe('XMLs-empresa-2026-11.zip');
  });
  it('ordena o número como número quando a autorização é a mesma, inclusive entre lotes', async () => {
    const { world, sale } = await productionWorld(env.db);
    const same = new Date('2026-11-15T12:00:00Z');
    for (const n of [10, 9, 100, 11, 2, 1, 99, 12]) await seedDocument(env.db, world, sale, { number: n, authorizedAt: same });
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    const expected = [1, 2, 9, 10, 11, 12, 99, 100].map(String);
    const numbers = async (batch: number) => {
      const paged = new NfseXmlExportService({ db: env.db } as unknown as DatabaseService);
      paged.batchSize = batch;
      const pkg = await paged.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds);
      return Object.keys(unzipSync(new Uint8Array(pkg.content))).map(name => name.split('/')[1].split('-')[1]);
    };
    expect(await numbers(200)).toEqual(expected);
    expect(await numbers(3)).toEqual(expected); // fronteiras de lote cruzando 9/10 e 99/100
    expect(await numbers(2)).toEqual(expected);
  });
  it('pagina notas que diferem por microssegundos sem perder nem repetir (cursor em texto)', async () => {
    const { world, sale } = await productionWorld(env.db);
    const docs = [];
    for (let n = 1; n <= 7; n += 1) docs.push(await seedDocument(env.db, world, sale, { number: n, authorizedAt: new Date('2026-11-15T12:00:00Z') }));
    // Mesmo milissegundo, microssegundos diferentes e em ordem inversa à do número: o Date do JS não os distingue.
    const micros = [700, 600, 500, 400, 300, 200, 100];
    for (const [index, doc] of docs.entries())
      await env.db.execute(sql`update nfse_documents set authorized_at = timestamptz '2026-11-15 12:00:00.123000+00' + (${micros[index]} * interval '1 microsecond') where id = ${doc.id}`);
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    const paged = new NfseXmlExportService({ db: env.db } as unknown as DatabaseService);
    paged.batchSize = 2;
    const pkg = await paged.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds);
    const numbers = Object.keys(unzipSync(new Uint8Array(pkg.content))).map(name => name.split('/')[1].split('-')[1]);
    expect(numbers).toEqual(['7', '6', '5', '4', '3', '2', '1']);
  });
  it('para ao passar do limite', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-15T12:00:00Z'), xml: `<NFSe>${'x'.repeat(5000)}</NFSe>` });
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    await expect(service.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds, 50)).rejects.toBeInstanceOf(XmlPackageTooLargeError);
  });
  it('gera o mesmo conteúdo a cada geração', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-15T12:00:00Z') });
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    const first = await service.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds);
    const second = await service.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds);
    expect(first.content.equals(second.content)).toBe(true);
  });
});

describe('download', () => {
  async function read(stream: NodeJS.ReadableStream) { const parts: Buffer[] = []; for await (const chunk of stream) parts.push(Buffer.from(chunk as Uint8Array)); return Buffer.concat(parts); }
  it('entrega o mesmo zip do envio, sem limite de tamanho', async () => {
    const { world, sale } = await productionWorld(env.db);
    const xml = `<NFSe>${'y'.repeat(5000)} ção</NFSe>`;
    const doc = await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-15T12:00:00Z'), xml });
    const download = await service.openDownload(world.company, { year: 2026, month: 11 }, NOW);
    expect(download.fileName).toBe(`XMLs-${world.issuerTaxId}-2026-11.zip`);
    const files = unzipSync(new Uint8Array(await read(download.stream)));
    expect(Object.keys(files)).toEqual([`2026-11/NFSe-1-${doc.accessKey}.xml`]);
    expect(Buffer.from(files[`2026-11/NFSe-1-${doc.accessKey}.xml`]).equals(Buffer.from(xml, 'utf8'))).toBe(true);
  });
  it('baixa mais que o limite do anexo sem recusar', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-15T12:00:00Z') });
    const company = await service.loadCompany(env.db, world.company);
    const bounds = await service.resolvePeriod(env.db, company.timezone, { year: 2026, month: 11 }, NOW);
    await expect(service.buildZipBuffer(env.db, company, { year: 2026, month: 11 }, bounds, 10)).rejects.toBeInstanceOf(XmlPackageTooLargeError);
    const download = await service.openDownload(world.company, { year: 2026, month: 11 }, NOW);
    expect((await read(download.stream)).length).toBeGreaterThan(10);
  });
  it('recusa mês vazio e mês futuro', async () => {
    const { world } = await productionWorld(env.db);
    await expect(service.openDownload(world.company, { year: 2026, month: 11 }, NOW)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_EMPTY' } });
    await expect(service.openDownload(world.company, { year: 2027, month: 1 }, NOW)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
  });
});

describe('rotas', () => {
  it.each(['summary', 'download', 'send', 'list'] as const)('%s exige fiscal.xml_export', handler => {
    expect(policyOf(NfseXmlExportController.prototype[handler])).toEqual({ kind: 'all', keys: ['fiscal.xml_export'] });
  });
  it('valida ano e mês', () => {
    expect(xmlPeriodSchema.parse({ year: '2026', month: '11' })).toEqual({ year: 2026, month: 11 });
    expect(xmlPeriodSchema.safeParse({ year: 2026, month: 13 }).success).toBe(false);
    expect(xmlPeriodSchema.safeParse({ year: 1999, month: 1 }).success).toBe(false);
    expect(xmlPeriodSchema.safeParse({ year: 2026, month: 1, extra: 1 }).success).toBe(false);
  });
});

describe('rotas HTTP de resumo e download', () => {
  @Module({ imports: [AuthModule, ThrottleModule], controllers: [NfseXmlExportController], providers: [NfseXmlExportService, { provide: AccountantXmlDeliveryService, useValue: {} }] })
  class XmlExportFeature {}
  let app: NestFastifyApplication;
  let allowed: Record<string, string>, denied: Record<string, string>, documentKey: string;
  // O mês é fixo (2026-11) e o servidor usa o relógio real: o teste só usa meses passados em relação a 2026-12.
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', 'xml-export-routes-isolated-test-secret-with-32-chars');
    const { world, sale } = await productionWorld(env.db);
    documentKey = (await seedDocument(env.db, world, sale, { number: 7, authorizedAt: new Date('2026-11-15T12:00:00Z'), xml: '<NFSe>sete</NFSe>' })).accessKey;
    const seed = { accountId: world.actor.accountId, companyId: world.company };
    const allowedUser = await seedMember(env.db, seed, 'COLLABORATOR', ['fiscal.xml_export']);
    const deniedUser = await seedMember(env.db, seed, 'COLLABORATOR', ['fiscal.series']);
    app = await createHttpApp(env.db, XmlExportFeature);
    const headersFor = async (userId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, userId)).accessToken}`, 'x-company-id': world.company });
    [allowed, denied] = await Promise.all([headersFor(allowedUser), headersFor(deniedUser)]);
  });
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  it('devolve 403 sem a chave nas duas rotas', async () => {
    for (const url of ['/fiscal/nfse/xml-export/summary?year=2026&month=11', '/fiscal/nfse/xml-export?year=2026&month=11'])
      expect((await app.inject({ method: 'GET', url, headers: denied })).statusCode, url).toBe(403);
  });
  it('devolve o resumo do mês', async () => {
    const response = await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-export/summary?year=2026&month=11', headers: allowed });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ period: '2026-11', documentCount: 1, accountingEmail: { configured: true } });
  });
  it('baixa o zip com os cabeçalhos corretos e o XML oficial', async () => {
    const response = await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-export?year=2026&month=11', headers: allowed });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['content-disposition']).toMatch(/^attachment; filename="XMLs-\d{14}-2026-11\.zip"$/);
    const files = unzipSync(new Uint8Array(response.rawPayload));
    expect(strFromU8(files[`2026-11/NFSe-7-${documentKey}.xml`])).toBe('<NFSe>sete</NFSe>');
  });
  it('recusa mês vazio, futuro e período inválido com o código esperado', async () => {
    const empty = await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-export?year=2026&month=3', headers: allowed });
    expect(empty.statusCode).toBe(422);
    expect(empty.json()).toMatchObject({ code: 'XML_PERIOD_EMPTY', message: 'Não há XMLs autorizados no período 03/2026.' });
    const future = await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-export?year=2100&month=1', headers: allowed });
    expect(future.statusCode).toBe(422);
    expect(future.json()).toMatchObject({ code: 'XML_PERIOD_FUTURE' });
    expect((await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-export/summary?year=2026&month=13', headers: allowed })).statusCode).toBe(400);
  });
});

describe('preparação do mês e pacote do Nero (Spec Nero XMLs D3)', () => {
  it('preparePeriod devolve empresa, limites e quantidade e recusa só o mês futuro', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-10T12:00:00Z') });
    const ready = await service.preparePeriod(env.db, world.company, { year: 2026, month: 11 }, NOW);
    expect(ready).toMatchObject({ company: { id: world.company }, documentCount: 1, bounds: { currentPeriod: '2026-12', future: false } });
    expect((await service.preparePeriod(env.db, world.company, { year: 2026, month: 10 }, NOW)).documentCount).toBe(0);
    expect((await service.preparePeriod(env.db, world.company, { year: 2026, month: 12 }, NOW)).documentCount).toBe(0);
    await expect(service.preparePeriod(env.db, world.company, { year: 2027, month: 1 }, NOW)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
  });

  it('buildPackage entrega o zip do mês e recusa vazio, futuro e acima do limite', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2026-11-10T12:00:00Z') });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: new Date('2026-11-11T12:00:00Z'), xml: `<NFSe>${'z'.repeat(5000)}</NFSe>` });
    const MB10 = 10 * 1024 * 1024;
    const pkg = await service.buildPackage(world.company, { year: 2026, month: 11 }, MB10, NOW);
    expect(pkg.fileName).toBe(`XMLs-${world.issuerTaxId}-2026-11.zip`);
    expect(pkg.documentCount).toBe(2);
    expect(Object.keys(unzipSync(new Uint8Array(pkg.content)))).toHaveLength(2);
    await expect(service.buildPackage(world.company, { year: 2026, month: 10 }, MB10, NOW))
      .rejects.toMatchObject({ response: { code: 'XML_PERIOD_EMPTY', message: 'Não há XMLs autorizados no período 10/2026.' } });
    await expect(service.buildPackage(world.company, { year: 2027, month: 1 }, MB10, NOW)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
    await expect(service.buildPackage(world.company, { year: 2026, month: 11 }, 50, NOW)).rejects.toBeInstanceOf(XmlPackageTooLargeError);
  });
});
