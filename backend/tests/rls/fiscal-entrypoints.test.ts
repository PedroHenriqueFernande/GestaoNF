// backend/tests/rls/fiscal-entrypoints.test.ts
// Spec RLS 05: pontos de entrada fiscais como gestaonf_app (T-N12 na E1; T-N3 a T-N8 e T-N11 na E3).
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { violatedConstraint } from '../../src/common/validate.js';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';
import { AccountantXmlCandidates } from '../../src/fiscal/accountant-xml-candidates.js';
import { AccountantXmlDeliveryService } from '../../src/fiscal/accountant-xml-delivery.service.js';
import { CertificateService } from '../../src/fiscal/certificate.service.js';
import { FiscalModule } from '../../src/fiscal/fiscal.module.js';
import { FiscalService } from '../../src/fiscal/fiscal.service.js';
import { NfseRejectionsService } from '../../src/fiscal/nfse-rejections.service.js';
import { NfseXmlExportService } from '../../src/fiscal/nfse-xml-export.service.js';
import { emailStack, productionWorld, seedDocument } from '../accountant-xml-fixtures.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { appDatabaseOf, createHttpApp, roleClientsOf, seedMember } from '../helpers/crm-test-env.js';
import { stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { LEGACY_PFX_BASE64, PASSPHRASE } from '../fixtures/legacy-pfx.js';
import { addSeries, createConfirmedSale, createIsolatedDatabase, createWorld, seedCancellationEvent, seedEmission, sefinStub, setCompanySetting, type SefinRequest } from '../nfse-fixtures.js';
import { nfseWorkerOf, saleCancellationService } from '../nfse-fixtures.js';
import { asCompany, asUser } from './context-kit.js';
import { appFiscalServices, emitAsApp, monthOf } from './fiscal-seed.js';
import { simulateCompanyRls } from './simulated-rls.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('rls_fiscal_entry'); }, 90_000);
afterAll(async () => { await env?.drop(); });

const closedAt = async (id: string) =>
  (await env.db.select({ at: s.nfseEmissionRequests.noticeClosedAt }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, id)))[0].at;

describe('T-N12 (Spec 05, R4): confirmar aviso de recusa numa rota sem empresa', () => {
  // A rota só tem AccessGuard: o interceptor monta { kind: 'user', companyIds: [] } (database/tenant-context.interceptor.ts:11). asUser reproduz isso.
  it('o autor confirma o próprio aviso; o aviso fica encerrado', async () => {
    const world = await createWorld(env.db);
    const sale = await createConfirmedSale(env.db, world);
    const { emission } = await seedEmission(env.db, world, sale, { dpsStatus: 'REJECTED', number: 1 });
    for (const table of ['nfse_emission_requests', 'nfse_dps', 'nfse_document_events']) await simulateCompanyRls(env.client, table);
    const rejections = new NfseRejectionsService(appDatabaseOf(env.db));
    await asUser(world.owner, () => rejections.acknowledge(world.owner, 'EMISSION', emission.id));
    expect(await closedAt(emission.id)).not.toBeNull();
  });

  it('o autor que perdeu sales.access recebe 404, nunca 500 (Spec 05, R14)', async () => {
    const world = await createWorld(env.db);
    const member = await seedMember(env.db, { accountId: world.actor.accountId, companyId: world.company }, 'COLLABORATOR', ['sales.access']);
    const sale = await createConfirmedSale(env.db, world);
    const { emission } = await seedEmission(env.db, world, sale, { dpsStatus: 'REJECTED', number: 1 });
    await env.db.update(s.nfseEmissionRequests).set({ createdByUserId: member }).where(eq(s.nfseEmissionRequests.id, emission.id));
    await env.db.update(s.accountMembers).set({ permissions: [] }).where(eq(s.accountMembers.userId, member));
    const rejections = new NfseRejectionsService(appDatabaseOf(env.db));
    await expect(asUser(member, () => rejections.acknowledge(member, 'EMISSION', emission.id))).rejects.toBeInstanceOf(NotFoundException);
    expect(await closedAt(emission.id)).toBeNull();
  });
});

describe('T-N12 (Spec 05, R4 e R14): filtro por empresa com acesso a vendas', () => {
  /** Autor com vendas em X e em Y (contas diferentes; a permissão é por conta), dono do aviso de Y. */
  async function authorInTwo() {
    const x = await createWorld(env.db), y = await createWorld(env.db);
    const member = await seedMember(env.db, { accountId: y.actor.accountId, companyId: y.company }, 'COLLABORATOR', ['sales.access']);
    await env.db.insert(s.companyUsers).values({ companyId: x.company, userId: member, role: 'COLLABORATOR' });
    await env.db.insert(s.accountMembers).values({ accountId: x.actor.accountId, userId: member, roleLabel: 'COLLABORATOR', permissions: ['sales.access'] });
    const sale = await createConfirmedSale(env.db, y);
    const { emission } = await seedEmission(env.db, y, sale, { dpsStatus: 'REJECTED', number: 1 });
    await env.db.update(s.nfseEmissionRequests).set({ createdByUserId: member }).where(eq(s.nfseEmissionRequests.id, emission.id));
    for (const table of ['nfse_emission_requests', 'nfse_dps', 'nfse_document_events']) await simulateCompanyRls(env.client, table);
    return { x, y, member, emission };
  }
  const acknowledge = (member: string, id: string) => asUser(member, () => new NfseRejectionsService(appDatabaseOf(env.db)).acknowledge(member, 'EMISSION', id));
  const expect404 = async (member: string, id: string) => {
    await expect(acknowledge(member, id)).rejects.toBeInstanceOf(NotFoundException);
    expect(await closedAt(id)).toBeNull();
  };

  it('controle: com vendas em X e Y, o autor confirma o aviso de Y', async () => {
    const { member, emission } = await authorInTwo();
    await acknowledge(member, emission.id);
    expect(await closedAt(emission.id)).not.toBeNull();
  });
  it('(i) perde sales.access em Y e mantém em X: 404', async () => {
    const { y, member, emission } = await authorInTwo();
    await env.db.update(s.accountMembers).set({ permissions: [] }).where(and(eq(s.accountMembers.accountId, y.actor.accountId), eq(s.accountMembers.userId, member)));
    await expect404(member, emission.id);
  });
  it('(ii) perde o vínculo com Y (company_users removido) e mantém X: 404', async () => {
    const { y, member, emission } = await authorInTwo();
    await env.db.delete(s.companyUsers).where(and(eq(s.companyUsers.companyId, y.company), eq(s.companyUsers.userId, member)));
    await expect404(member, emission.id);
  });
  it('(iii) usuário travado pela cobrança (nenhuma empresa operacional): 404, como o pending(), que já esconde o aviso', async () => {
    const { x, y, member, emission } = await authorInTwo();
    // Meio de billing-access-equivalence.test.ts: o estado do plano em company_plans (lá as linhas são trocadas; aqui o plano EXEMPT de createWorld vira CANCELED).
    await env.db.update(s.companyPlans).set({ state: 'CANCELED', canceledAt: new Date(), taxId: '11222333000181' }).where(inArray(s.companyPlans.companyId, [x.company, y.company]));
    await expect404(member, emission.id);
  });
});

const sefin = () => { const calls: SefinRequest[] = []; return { calls, call: sefinStub(calls) }; };
const dpsOfEmission = async (emissionId: string) => (await env.db.select().from(s.nfseDps).where(eq(s.nfseDps.emissionId, emissionId)))[0];
const processAsJob = (svc: ReturnType<typeof appFiscalServices>, companyId: string, dpsId: string) => asCompany(companyId, null, () => svc.processor.process(companyId, dpsId));

describe('T-N3 (Spec 05, D8): numeração concorrente da série', () => {
  // Comportamento atual (igual antes da RLS): a trava fiscal da empresa serializa as duas emissões; a segunda vê a DPS pendente da primeira
  // e recebe 409 "Nota travada, aguarde.". Só depois que a primeira é processada a segunda segue, com o número seguinte.
  it('duas emissões simultâneas em A: uma reserva o número, a outra recebe a trava; depois do processamento a série segue consecutiva; B é independente', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    const svcA = appFiscalServices(env.db, a, sefin().call), svcB = appFiscalServices(env.db, b, sefin().call);
    const sales = [await createConfirmedSale(env.db, a), await createConfirmedSale(env.db, a)];
    const saleB = await createConfirmedSale(env.db, b);
    const [first, second, emissionB] = await Promise.allSettled([emitAsApp(svcA, a, sales[0].id), emitAsApp(svcA, a, sales[1].id), emitAsApp(svcB, b, saleB.id)]);
    const results = [first, second];
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.findIndex((r) => r.status === 'rejected');
    const won = 1 - lost;
    const rejection = (results[lost] as PromiseRejectedResult).reason;
    expect(rejection).toBeInstanceOf(ConflictException);
    expect(rejection.message).toBe('Nota travada, aguarde.');
    const winner = (results[won] as PromiseFulfilledResult<Awaited<ReturnType<typeof emitAsApp>>>).value;
    const seriesOf = async (id: string) => (await env.db.select({ next: s.nfseSeries.nextNumber }).from(s.nfseSeries).where(eq(s.nfseSeries.id, id)))[0].next;
    expect((await dpsOfEmission(winner.id)).dpsNumber).toBe(a.series.initialNumber);
    expect(await seriesOf(a.series.id)).toBe(a.series.initialNumber + 1n);

    // B não depende da trava de A e usa o número inicial da própria série.
    expect(emissionB.status).toBe('fulfilled');
    const dpsB = await dpsOfEmission((emissionB as PromiseFulfilledResult<Awaited<ReturnType<typeof emitAsApp>>>).value.id);
    expect(dpsB.dpsNumber).toBe(b.series.initialNumber);

    // Com a primeira processada, a segunda emissão de A entra com o número seguinte.
    expect(await processAsJob(svcA, a.company, (await dpsOfEmission(winner.id)).id)).toBe('DONE');
    const retried = await emitAsApp(svcA, a, sales[lost].id);
    expect((await dpsOfEmission(retried.id)).dpsNumber).toBe(a.series.initialNumber + 1n);
    expect(await seriesOf(a.series.id)).toBe(a.series.initialNumber + 2n);
    expect(await seriesOf(b.series.id)).toBe(b.series.initialNumber + 1n);
  });
});

describe('T-N4 (Spec 05): idempotência da emissão por empresa', () => {
  it('a mesma chave em A devolve a mesma emissão com uma DPS; em B, a mesma chave cria emissão independente', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    const svcA = appFiscalServices(env.db, a, sefin().call), svcB = appFiscalServices(env.db, b, sefin().call);
    const saleA = await createConfirmedSale(env.db, a), saleB = await createConfirmedSale(env.db, b);
    const key = randomUUID();
    const previewA = await asCompany(a.company, a.owner, () => svcA.previews.create(a.company, a.owner, saleA.id, randomUUID(), {}));
    const emit = () => asCompany(a.company, a.owner, () => svcA.issuance.emit(a.company, a.owner, saleA.id, previewA.id, key));
    const first = await emit(), again = await emit();
    expect(again.id).toBe(first.id);
    expect(await env.db.select({ id: s.nfseDps.id }).from(s.nfseDps).where(eq(s.nfseDps.emissionId, first.id))).toHaveLength(1);
    const emissionB = await emitAsApp(svcB, b, saleB.id, key);
    expect(emissionB.id).not.toBe(first.id);
    const [row] = await env.db.select({ companyId: s.nfseEmissionRequests.companyId }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.id, emissionB.id));
    expect(row.companyId).toBe(b.company);
    expect(await env.db.select({ id: s.nfseEmissionRequests.id }).from(s.nfseEmissionRequests).where(eq(s.nfseEmissionRequests.requestKey, key))).toHaveLength(2);
  });
});

describe('T-N5 (Spec 05): certificado real como app', () => {
  beforeAll(() => {
    vi.stubEnv('FISCAL_CERTIFICATE_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    vi.stubEnv('FISCAL_CERTIFICATE_ENCRYPTION_KEY_ID', 'tn5');
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  it('instala e decifra em A; B não vê nem decifra o de A; a linha copiada para B falha na decifragem (AAD)', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    // companies.tax_id não tem unicidade (schema.ts e pg_indexes), então o CNPJ do certificado de teste pode ficar em A sem conflito.
    await env.db.update(s.companies).set({ kind: 'PJ', taxId: '12345678000195', countryCode: 'BR' }).where(eq(s.companies.id, a.company));
    const certificates = new CertificateService(appDatabaseOf(env.db));
    const legacy = () => Buffer.from(LEGACY_PFX_BASE64, 'base64'); // install zera o buffer recebido

    const installed = await asCompany(a.company, a.owner, () => certificates.install(a.company, a.owner, legacy(), PASSPHRASE));
    expect(installed).toMatchObject({ status: 'ACTIVE', subjectTaxId: '12345678000195' });
    const credential = await asCompany(a.company, null, () => certificates.credential(a.company));
    expect(credential.pfx.length).toBeGreaterThan(0);
    expect(credential.passphrase).toBe(PASSPHRASE);
    expect(await env.db.select({ status: s.companyFiscalCertificates.status }).from(s.companyFiscalCertificates)
      .where(and(eq(s.companyFiscalCertificates.companyId, a.company), eq(s.companyFiscalCertificates.id, credential.certificateId)))).toEqual([{ status: 'ACTIVE' }]);

    expect(await asCompany(b.company, b.owner, () => certificates.view(a.company))).toBeNull();
    await expect(asCompany(b.company, b.owner, () => certificates.credential(a.company))).rejects.toBeInstanceOf(NotFoundException);

    // Linha ativa de A copiada para B pelo administrador: a empresa e o id entram no AAD, então a decifragem falha sem devolver conteúdo.
    const [active] = await env.db.select().from(s.companyFiscalCertificates).where(and(eq(s.companyFiscalCertificates.companyId, a.company), eq(s.companyFiscalCertificates.status, 'ACTIVE')));
    await env.db.update(s.companyFiscalCertificates).set({ status: 'REPLACED', encryptedPayload: null, disabledAt: new Date() })
      .where(and(eq(s.companyFiscalCertificates.companyId, b.company), eq(s.companyFiscalCertificates.status, 'ACTIVE')));
    const { id: _id, ...copy } = active;
    await env.db.insert(s.companyFiscalCertificates).values({ ...copy, companyId: b.company });
    const rejected = await asCompany(b.company, null, () => certificates.credential(b.company)).then(() => null, (error: unknown) => error);
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).not.toBeInstanceOf(NotFoundException);
    expect((rejected as Error).message).toMatch(/authenticate/i);
  });
});

describe('fluxos fiscais por HTTP (T-N6 e T-N7)', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
    stubInvitationEmailEnv(); // modo de teste do Resend: o contador precisa ser delivered@resend.dev
    app = await createHttpApp(env.db, FiscalModule);
  }, 60_000);
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });
  const headersOf = async (userId: string, companyId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, userId)).accessToken}`, 'x-company-id': companyId });

  it('T-N6: prévia, emissão, processamento, cancelamento, substituição e XML em A; os ids de B dão 404', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    const svc = appFiscalServices(env.db, a, sefin().call);
    const [sale1, sale2, saleProduction, saleB] = [await createConfirmedSale(env.db, a), await createConfirmedSale(env.db, a), await createConfirmedSale(env.db, a), await createConfirmedSale(env.db, b)];
    const asOwner = <T>(fn: () => PromiseLike<T>) => asCompany(a.company, a.owner, fn);

    const documents: Array<typeof s.nfseDocuments.$inferSelect> = [];
    for (const sale of [sale1, sale2]) {
      const emission = await emitAsApp(svc, a, sale.id);
      const dps = await dpsOfEmission(emission.id);
      expect(await processAsJob(svc, a.company, dps.id)).toBe('DONE');
      documents.push((await env.db.select().from(s.nfseDocuments).where(eq(s.nfseDocuments.dpsId, dps.id)))[0]);
    }
    // Substituição primeiro: um cancelamento em andamento trava a empresa (D8) e impediria a abertura.
    await asOwner(() => svc.actions.openSubstitution(a.company, a.owner, documents[1].id, { reasonCode: '01', reasonText: 'Correção de dados do tomador' }));
    const cancellation = await asOwner(() => svc.actions.requestCancellation(a.company, a.owner, documents[0].id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false }));
    expect(cancellation).toMatchObject({ documentId: documents[0].id });
    expect((await env.db.select({ companyId: s.nfseDocumentEvents.companyId }).from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, cancellation.id)))[0].companyId).toBe(a.company);

    // Nota de produção para o pacote de XMLs (a exportação só leva produção; a empresa continua em homologação).
    const productionSeries = await addSeries(env.db, a, 'PRODUCTION', 3);
    await seedEmission(env.db, a, saleProduction, { dpsStatus: 'AUTHORIZED', number: 1, series: productionSeries });
    const documentB = (await seedEmission(env.db, b, saleB, { dpsStatus: 'AUTHORIZED', number: 1 })).document!;
    const emissionB = (await seedEmission(env.db, b, saleB, { dpsStatus: 'READY', number: 2 })).emission;

    const headers = await headersOf(a.owner, a.company);
    const xml = await app.inject({ method: 'GET', url: `/fiscal/nfse/documents/${documents[0].id}/xml`, headers });
    expect(xml.statusCode).toBe(200);
    expect(xml.headers['content-type']).toContain('application/xml');
    const [company] = await env.db.select({ timezone: s.companies.timezone }).from(s.companies).where(eq(s.companies.id, a.company));
    const period = monthOf(new Date(), company.timezone);
    const zip = await app.inject({ method: 'GET', url: `/fiscal/nfse/xml-export?year=${period.year}&month=${period.month}`, headers });
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toContain('application/zip');
    expect(Object.keys(unzipSync(zip.rawPayload)).length).toBeGreaterThan(0);

    const notFound = async (url: string) => { const res = await app.inject({ method: 'GET', url, headers }); return { status: res.statusCode, message: res.json().message }; };
    expect(await notFound(`/fiscal/nfse/documents/${documentB.id}/xml`)).toEqual({ status: 404, message: 'Documento não encontrado.' });
    expect(await notFound(`/fiscal/nfse/emissions/${emissionB.id}`)).toEqual({ status: 404, message: 'Emissão não encontrada.' });
    await expect(asOwner(() => svc.actions.requestCancellation(a.company, a.owner, documentB.id, randomUUID(), { reasonCode: '1', reasonText: 'Erro de digitação no valor', cancelSale: false })))
      .rejects.toMatchObject({ message: 'NFS-e não encontrada.' });
    await expect(asOwner(() => svc.previews.create(a.company, a.owner, saleB.id, randomUUID(), {}))).rejects.toMatchObject({ message: 'Venda não encontrada.' });
  });

  it('T-N7: a varredura do contador acha A e B; a automação grava uma entrega em cada, com os documentos da própria empresa; a manual de A pelo HTTP', async () => {
    const nov = new Date('2026-11-10T12:00:00Z'), day1 = new Date('2026-12-01T09:00:00Z');
    const [a, b] = [await productionWorld(env.db, 'delivered@resend.dev'), await productionWorld(env.db, 'delivered@resend.dev')];
    for (const { world } of [a, b]) await setCompanySetting(env.db, world.company, { accountantXmlAutoSend: true });
    await seedDocument(env.db, a.world, a.sale, { number: 1, authorizedAt: nov });
    await seedDocument(env.db, b.world, b.sale, { number: 1, authorizedAt: nov });
    await seedDocument(env.db, b.world, b.sale, { number: 2, authorizedAt: nov });

    const system = new SystemDatabaseService(roleClientsOf(env.db).systemClient);
    const candidates = new AccountantXmlCandidates(system);
    const due = (await candidates.due(day1)).map((c) => c.companyId);
    expect(due).toEqual(expect.arrayContaining([a.world.company, b.world.company]));

    const database = appDatabaseOf(env.db);
    const stack = emailStack(env.db, { RESEND_TEST_RECIPIENT: 'delivered@resend.dev' });
    const deliveries = new AccountantXmlDeliveryService(database, new NfseXmlExportService(database), stack.emails, stack.provider, candidates);
    await deliveries.runMonthlyAutomation(day1);
    const automatic = await env.db.select().from(s.accountantXmlDeliveries)
      .where(and(inArray(s.accountantXmlDeliveries.companyId, [a.world.company, b.world.company]), eq(s.accountantXmlDeliveries.trigger, 'AUTOMATIC')));
    const of = (companyId: string) => automatic.filter((row) => row.companyId === companyId);
    expect(of(a.world.company)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED', documentCount: 1 }]);
    expect(of(b.world.company)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED', documentCount: 2 }]);
    const authorized = async (companyId: string) => (await env.db.select({ id: s.nfseDocuments.id }).from(s.nfseDocuments).where(eq(s.nfseDocuments.companyId, companyId))).length;
    expect([await authorized(a.world.company), await authorized(b.world.company)]).toEqual([1, 2]);

    const manual = await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', payload: { year: 2026, month: 11 },
      headers: { ...(await headersOf(a.world.owner, a.world.company)), 'idempotency-key': randomUUID() } });
    expect(manual.statusCode).toBe(202);
    expect(manual.json()).toMatchObject({ period: '2026-11', trigger: 'MANUAL', status: 'QUEUED', documentCount: 1 });
    expect(await env.db.select({ id: s.accountantXmlDeliveries.id }).from(s.accountantXmlDeliveries)
      .where(and(eq(s.accountantXmlDeliveries.companyId, a.world.company), eq(s.accountantXmlDeliveries.trigger, 'MANUAL')))).toHaveLength(1);
  });
});

describe('T-N8 (Spec 05, I5): payload com a empresa trocada', () => {
  it('quatro itens de outbox de A apontando recursos de B: o worker não altera nada de B', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    const calls = sefin();
    const svc = appFiscalServices(env.db, a, calls.call);
    const [sale1, sale2, sale3] = [await createConfirmedSale(env.db, b), await createConfirmedSale(env.db, b), await createConfirmedSale(env.db, b)];
    const { dps } = await seedEmission(env.db, b, sale1, { dpsStatus: 'READY', number: 1 });
    const { document } = await seedEmission(env.db, b, sale2, { dpsStatus: 'AUTHORIZED', number: 2 });
    const readyEvent = await seedCancellationEvent(env.db, b, document!.id, 'READY');
    const { document: cancelDocument } = await seedEmission(env.db, b, sale3, { dpsStatus: 'AUTHORIZED', number: 3 });
    const saleEvent = await seedCancellationEvent(env.db, b, cancelDocument!.id, 'REGISTERED');
    await env.client`update nfse_document_events set cancel_sale = true, sale_effect = null, processed_at = now() where id = ${saleEvent.id}`;

    const snapshot = async () => ({
      dps: await env.client`select status, updated_at, next_action_at from nfse_dps where id = ${dps.id}`,
      readyEvent: await env.client`select status, updated_at, next_action_at from nfse_document_events where id = ${readyEvent.id}`,
      saleEvent: await env.client`select status, updated_at, next_action_at, sale_effect from nfse_document_events where id = ${saleEvent.id}`,
      documents: await env.client`select id, archive_status from nfse_documents where id = any(${[document!.id, cancelDocument!.id]}::uuid[]) order by id`,
      sales: await env.client`select id, status, version from sales where id = any(${[sale1.id, sale2.id, sale3.id]}::uuid[]) order by id`,
    });
    const before = await snapshot();

    const items = [
      { topic: 'nfse.process', aggregateId: dps.id, payload: { companyId: a.company, dpsId: dps.id } },
      { topic: 'nfse.archive', aggregateId: document!.id, payload: { companyId: a.company, documentId: document!.id } },
      { topic: 'nfse.event', aggregateId: readyEvent.id, payload: { companyId: a.company, eventId: readyEvent.id } },
      { topic: 'nfse.sale_cancel', aggregateId: saleEvent.id, payload: { companyId: a.company, eventId: saleEvent.id } },
    ];
    // Isola o caso: itens nfse.* pendentes de outros casos do arquivo não podem ser reivindicados antes destes quatro.
    await env.client`update integration_outbox set state = 'COMPLETED', completed_at = now() where topic like 'nfse.%' and state in ('PENDING', 'PUBLISHED')`;
    const ids = (await env.db.insert(s.integrationOutbox).values(items).returning({ id: s.integrationOutbox.id })).map((row) => row.id);
    const worker = nfseWorkerOf(env.db, { processor: svc.processor, events: svc.events }, saleCancellationService(env.db));
    for (let i = 0; i < 4; i += 1) await worker.dispatchOne();

    expect(await snapshot()).toEqual(before);
    expect(calls.calls).toEqual([]);
    const states = await env.client`select topic, state, attempts, last_error from integration_outbox where id = any(${ids}::uuid[]) order by topic`;
    // Comportamento atual para recurso inexistente na empresa do payload: cada processador devolve DONE sem tocar nada, e o item fecha COMPLETED na 1ª tentativa.
    expect(states.map((row) => ({ topic: row.topic, state: row.state, attempts: row.attempts, lastError: row.last_error }))).toEqual(
      ['nfse.archive', 'nfse.event', 'nfse.process', 'nfse.sale_cancel'].map((topic) => ({ topic, state: 'COMPLETED', attempts: 1, lastError: null })));
  });
});

describe('T-N11 (Spec 05): identidade global entre empresas', () => {
  it('duplicar o CNPJ e a série em B é recusado pela identidade global (409 pelo produto, 23505 no banco)', async () => {
    const a = await createWorld(env.db), b = await createWorld(env.db);
    // companies.tax_id não tem unicidade (schema.ts e pg_indexes): o produto não impede o mesmo CNPJ em duas empresas; a barreira é a identidade da série e da DPS.
    const uniqueOnTaxId = await env.client`select indexname from pg_indexes where schemaname = 'public' and tablename = 'companies' and indexdef ilike '%unique%' and indexdef ilike '%tax_id%'`;
    expect(uniqueOnTaxId).toEqual([]);
    await env.db.update(s.companies).set({ taxId: a.issuerTaxId }).where(eq(s.companies.id, b.company));
    const fiscal = new FiscalService(appDatabaseOf(env.db));
    await expect(asCompany(b.company, b.owner, () => fiscal.createSeries(b.company, b.owner,
      { environment: 'HOMOLOGATION', seriesNumber: a.series.seriesNumber, nextNumber: '1', isDefault: false })))
      .rejects.toMatchObject({ message: 'Série já cadastrada ou já existe outra série padrão para esse ambiente', status: 409 });

    // DPS de B com a identidade global de uma DPS de A.
    const saleA = await createConfirmedSale(env.db, a), saleB = await createConfirmedSale(env.db, b);
    const { dps: dpsA } = await seedEmission(env.db, a, saleA, { dpsStatus: 'READY', number: 5 });
    const { emission: emissionB } = await seedEmission(env.db, b, saleB, { dpsStatus: 'READY', number: 1 });
    const { id: _id, ...copy } = dpsA;
    const insert = asCompany(b.company, b.owner, () => appDatabaseOf(env.db).db.insert(s.nfseDps).values({ ...copy, companyId: b.company, seriesId: b.series.id, emissionId: emissionB.id,
      sourceSaleId: saleB.id, groupKey: 'g2', requestKey: randomUUID(), createdByUserId: b.owner }));
    const error = await insert.then(() => null, (e: unknown) => e);
    expect(error).not.toBeNull();
    expect(violatedConstraint(error)).toBe('nfse_dps_identity_uq');
  });
});
