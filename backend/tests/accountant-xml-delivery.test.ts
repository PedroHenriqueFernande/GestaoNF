// backend/tests/accountant-xml-delivery.test.ts
import { AccountantXmlCandidates } from '../src/fiscal/accountant-xml-candidates.js';
import type { SystemDatabaseService } from '../src/database/system-database.service.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../src/database/database.module.js';
import { NfseXmlExportService } from '../src/fiscal/nfse-xml-export.service.js';
import { AccountantXmlDeliveryService, deliveryDisplayStatus } from '../src/fiscal/accountant-xml-delivery.service.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { ThrottleModule } from '../src/common/throttle.module.js';
import { EmailsModule } from '../src/emails/emails.module.js';
import { NfseXmlExportController } from '../src/fiscal/nfse-xml-export.controller.js';
import { createIsolatedDatabase, type TestDb } from './nfse-fixtures.js';
import { createHttpApp, seedMember } from './helpers/crm-test-env.js';
import { stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { ACCOUNTANT, emailStack, productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('xml_delivery'); });
afterAll(async () => { await env?.drop(); });

function deliveries(db: TestDb, emailEnv: Record<string, string | undefined> = {}, limit?: number) {
  const stack = emailStack(db, emailEnv);
  const exports = new NfseXmlExportService({ db } as unknown as DatabaseService);
  const service = new AccountantXmlDeliveryService({ db } as unknown as DatabaseService, exports, stack.emails, stack.provider, new AccountantXmlCandidates({ db } as unknown as SystemDatabaseService));
  if (limit) service.attachmentLimit = limit;
  return { service, stack };
}
const NOV = { year: 2026, month: 11 };
const at = new Date('2026-11-10T12:00:00Z');

describe('envio manual', () => {
  it('grava envio, e-mail e anexo numa transação', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    const result = await service.sendManual(world.company, world.owner, randomUUID(), NOV);
    expect(result).toMatchObject({ period: '2026-11', trigger: 'MANUAL', documentCount: 1, status: 'QUEUED', recipientMasked: 'c***@example.test' });
    const [delivery] = await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.id, result.id));
    const [email] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, delivery.emailMessageId!));
    expect(email).toMatchObject({ toAddress: ACCOUNTANT, purpose: 'ACCOUNTANT_XML', requestKey: `accountant-xml/${delivery.id}`, subject: 'XMLs das NFS-e de 11/2026 - Empresa Teste' });
    expect(email.textBody).toContain('Quantidade de notas: 1');
    expect(email.textBody).toContain('Este é um e-mail automático, não responda.');
    const [attachment] = await env.db.select().from(s.emailAttachments).where(eq(s.emailAttachments.emailMessageId, email.id));
    expect(attachment.filename).toBe(`XMLs-${world.issuerTaxId}-2026-11.zip`);
    expect(Object.keys(unzipSync(new Uint8Array(attachment.content)))).toHaveLength(1);
  });
  it('repete a mesma chave sem duplicar e recusa a chave com outro mês', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: new Date('2026-10-10T12:00:00Z') });
    const { service } = deliveries(env.db);
    const key = randomUUID();
    const [first, second] = await Promise.all([service.sendManual(world.company, world.owner, key, NOV), service.sendManual(world.company, world.owner, key, NOV)]);
    expect(second.id).toBe(first.id);
    expect(await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company))).toHaveLength(1);
    await expect(service.sendManual(world.company, world.owner, key, { year: 2026, month: 10 })).rejects.toMatchObject({ response: { code: 'XML_DELIVERY_KEY_REUSED' } });
  });
  it('repetir a chave depois do envio devolve o mesmo envio sem nova mensagem nem novo anexo', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    const key = randomUUID();
    const first = await service.sendManual(world.company, world.owner, key, NOV);
    const again = await service.sendManual(world.company, world.owner, key, NOV);
    expect(again.id).toBe(first.id);
    expect(await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, world.company))).toHaveLength(1);
    const other = await service.sendManual(world.company, world.owner, randomUUID(), NOV);
    expect(other.id).not.toBe(first.id); // reenvio intencional com outra chave
    expect(await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, world.company))).toHaveLength(2);
  });
  it('mesma chave com meses diferentes ao mesmo tempo: um envio, um 409, uma mensagem e um anexo', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: new Date('2026-10-10T12:00:00Z') });
    const { service } = deliveries(env.db);
    const key = randomUUID();
    const results = await Promise.allSettled([service.sendManual(world.company, world.owner, key, NOV), service.sendManual(world.company, world.owner, key, { year: 2026, month: 10 })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toMatchObject({ response: { code: 'XML_DELIVERY_KEY_REUSED' } });
    expect(await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company))).toHaveLength(1);
    const emailsOfCompany = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, world.company));
    expect(emailsOfCompany).toHaveLength(1);
    expect(await env.db.select().from(s.emailAttachments).where(eq(s.emailAttachments.emailMessageId, emailsOfCompany[0].id))).toHaveLength(1);
  });
  it('nome fantasia e razão social com quebra de linha: assunto e corpo numa linha só e envio aceito', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    await env.db.update(s.companies).set({ tradeName: 'Empresa\r\nTeste', legalName: 'Razão\nSocial LTDA' }).where(eq(s.companies.id, world.company));
    const { service } = deliveries(env.db);
    const sent = await service.sendManual(world.company, world.owner, randomUUID(), NOV);
    const [delivery] = await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.id, sent.id));
    const [email] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, delivery.emailMessageId!));
    expect(email.subject).toBe('XMLs das NFS-e de 11/2026 - Empresa Teste');
    expect(email.textBody).toContain('Empresa: Razão Social LTDA\nCNPJ:');
  });
  it('usa o e-mail cadastrado e guarda uma cópia: mudar o cadastro depois não altera o histórico', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    const sent = await service.sendManual(world.company, world.owner, randomUUID(), NOV);
    await env.db.update(s.companies).set({ accountingEmail: 'novo@escritorio.com.br' }).where(eq(s.companies.id, world.company));
    const [row] = await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.id, sent.id));
    expect(row.recipient).toBe(ACCOUNTANT);
    expect((await service.list(world.company)).items[0].recipientMasked).toBe('c***@example.test');
  });
  it('recusa sem e-mail, mês vazio, mês futuro e pacote grande', async () => {
    const semEmail = await productionWorld(env.db, null);
    await seedDocument(env.db, semEmail.world, semEmail.sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    await expect(service.sendManual(semEmail.world.company, semEmail.world.owner, randomUUID(), NOV)).rejects.toMatchObject({ response: { code: 'ACCOUNTING_EMAIL_MISSING' } });
    const vazio = await productionWorld(env.db);
    await expect(service.sendManual(vazio.world.company, vazio.world.owner, randomUUID(), NOV)).rejects.toMatchObject({ response: { code: 'XML_PERIOD_EMPTY' } });
    await expect(service.sendManual(vazio.world.company, vazio.world.owner, randomUUID(), { year: 2100, month: 1 })).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
    const grande = await productionWorld(env.db);
    await seedDocument(env.db, grande.world, grande.sale, { number: 1, authorizedAt: at, xml: `<NFSe>${'z'.repeat(5000)}</NFSe>` });
    await expect(deliveries(env.db, {}, 50).service.sendManual(grande.world.company, grande.world.owner, randomUUID(), NOV)).rejects.toMatchObject({ response: { code: 'XML_PACKAGE_TOO_LARGE' } });
  });
  it('precedência das recusas: mês futuro antes de e-mail ausente, e-mail ausente antes de mês vazio (Spec Nero XMLs D3)', async () => {
    const { world } = await productionWorld(env.db, null);
    const { service } = deliveries(env.db);
    await expect(service.sendManual(world.company, world.owner, randomUUID(), { year: 2100, month: 1 })).rejects.toMatchObject({ response: { code: 'XML_PERIOD_FUTURE' } });
    await expect(service.sendManual(world.company, world.owner, randomUUID(), NOV)).rejects.toMatchObject({ response: { code: 'ACCOUNTING_EMAIL_MISSING' } });
  });
  it('desfaz tudo quando a base de e-mail recusa', async () => {
    const { world, sale } = await productionWorld(env.db, 'outro@example.test');
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    await expect(service.sendManual(world.company, world.owner, randomUUID(), NOV)).rejects.toMatchObject({ response: { code: 'EMAIL_RECIPIENT_NOT_ALLOWED' } });
    expect(await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company))).toHaveLength(0);
    expect(await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, world.company))).toHaveLength(0);
  });
});

describe('sendManualInTx (Spec Nero XMLs D4)', () => {
  it('grava na transação recebida, devolve o destinatário e repete a chave sem duplicar', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    const key = randomUUID();
    const first = await env.db.transaction((tx) => service.sendManualInTx(tx, world.company, world.owner, key, NOV));
    expect(first).toMatchObject({ created: true, recipient: ACCOUNTANT, view: { trigger: 'MANUAL', documentCount: 1, status: 'QUEUED', recipientMasked: 'c***@example.test' } });
    const again = await env.db.transaction((tx) => service.sendManualInTx(tx, world.company, world.owner, key, NOV));
    expect(again).toMatchObject({ created: false, recipient: ACCOUNTANT, view: { id: first.view.id } });
    expect(await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company))).toHaveLength(1);
  });

  it('transação desfeita não deixa envio, e-mail nem anexo', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const { service } = deliveries(env.db);
    const attachmentsBefore = (await env.db.select().from(s.emailAttachments)).length;
    const rollback = new Error('ensaio');
    await expect(env.db.transaction(async (tx) => { await service.sendManualInTx(tx, world.company, world.owner, randomUUID(), NOV); throw rollback; })).rejects.toBe(rollback);
    expect(await env.db.select().from(s.accountantXmlDeliveries).where(eq(s.accountantXmlDeliveries.companyId, world.company))).toHaveLength(0);
    expect(await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.companyId, world.company))).toHaveLength(0);
    expect(await env.db.select().from(s.emailAttachments)).toHaveLength(attachmentsBefore);
  });
});

describe('histórico', () => {
  it.each([
    ['EMPTY', null, null, 'EMPTY'], ['FAILED', null, null, 'FAILED'],
    ['QUEUED', 'QUEUED', 'PENDING', 'QUEUED'], ['QUEUED', 'SENDING', 'PENDING', 'QUEUED'], ['QUEUED', 'RETRYING', 'PENDING', 'QUEUED'],
    ['QUEUED', 'ACCEPTED', 'DELIVERED', 'SENT'], ['QUEUED', 'ACCEPTED', 'BOUNCED', 'FAILED'], ['QUEUED', 'UNKNOWN', 'PENDING', 'FAILED'], ['QUEUED', 'CANCELED', 'PENDING', 'FAILED'],
  ] as const)('%s + %s/%s = %s', (status, sendStatus, deliveryStatus, expected) => {
    expect(deliveryDisplayStatus(status, { sendStatus, deliveryStatus })).toBe(expected);
  });
  it('lista os 12 mais recentes da empresa', async () => {
    const { world } = await productionWorld(env.db);
    const other = await productionWorld(env.db);
    for (let month = 1; month <= 11; month += 1) await env.db.insert(s.accountantXmlDeliveries).values({ companyId: world.company, period: `2025-${String(month).padStart(2, '0')}-01`, trigger: 'AUTOMATIC', recipient: ACCOUNTANT, documentCount: 0, status: 'EMPTY', createdAt: new Date(Date.UTC(2025, month, 1)) });
    for (let month = 1; month <= 3; month += 1) await env.db.insert(s.accountantXmlDeliveries).values({ companyId: world.company, period: `2026-${String(month).padStart(2, '0')}-01`, trigger: 'AUTOMATIC', recipient: ACCOUNTANT, documentCount: 0, status: 'FAILED', failureCode: 'TOO_LARGE', createdAt: new Date(Date.UTC(2026, month, 1)) });
    await env.db.insert(s.accountantXmlDeliveries).values({ companyId: other.world.company, period: '2026-05-01', trigger: 'AUTOMATIC', recipient: ACCOUNTANT, documentCount: 0, status: 'EMPTY' });
    const { items } = await deliveries(env.db).service.list(world.company);
    expect(items).toHaveLength(12);
    expect(items[0]).toMatchObject({ period: '2026-03', status: 'FAILED', failureCode: 'TOO_LARGE', trigger: 'AUTOMATIC', recipientMasked: 'c***@example.test' });
    expect(items.every(item => item.period !== '2026-05')).toBe(true);
  });
});

describe('rotas HTTP de envio e histórico', () => {
  @Module({ imports: [AuthModule, EmailsModule, ThrottleModule], controllers: [NfseXmlExportController], providers: [NfseXmlExportService, AccountantXmlCandidates, AccountantXmlDeliveryService] })
  class DeliveryFeature {}
  let app: NestFastifyApplication;
  let allowed: Record<string, string>, denied: Record<string, string>;
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', 'xml-delivery-routes-isolated-test-secret-with-32-chars');
    stubInvitationEmailEnv(); // modo de teste do Resend: o contador precisa ser delivered@resend.dev
    const { world, sale } = await productionWorld(env.db, 'delivered@resend.dev');
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: at });
    const seed = { accountId: world.actor.accountId, companyId: world.company };
    const allowedUser = await seedMember(env.db, seed, 'COLLABORATOR', ['fiscal.xml_export']);
    const deniedUser = await seedMember(env.db, seed, 'COLLABORATOR', ['fiscal.series']);
    app = await createHttpApp(env.db, DeliveryFeature);
    const headersFor = async (userId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, userId)).accessToken}`, 'x-company-id': world.company });
    [allowed, denied] = await Promise.all([headersFor(allowedUser), headersFor(deniedUser)]);
  });
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  it('exige a chave, a Idempotency-Key e um período válido', async () => {
    const payload = { year: 2026, month: 11 };
    expect((await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: { ...denied, 'idempotency-key': randomUUID() }, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-deliveries', headers: denied })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: allowed, payload })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: { ...allowed, 'idempotency-key': randomUUID() }, payload: { year: 2026, month: 13 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: { ...allowed, 'idempotency-key': randomUUID() }, payload: { ...payload, to: 'outro@example.test' } })).statusCode).toBe(400); // o destinatário nunca vem do navegador
  });
  it('responde 202, repete a mesma chave com o mesmo envio e lista o histórico', async () => {
    const key = randomUUID();
    const send = () => app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: { ...allowed, 'idempotency-key': key }, payload: { year: 2026, month: 11 } });
    const first = await send();
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ period: '2026-11', trigger: 'MANUAL', status: 'QUEUED', recipientMasked: 'd***@resend.dev', documentCount: 1 });
    expect((await send()).json()).toMatchObject({ id: first.json().id });
    const mismatch = await app.inject({ method: 'POST', url: '/fiscal/nfse/xml-deliveries', headers: { ...allowed, 'idempotency-key': key }, payload: { year: 2026, month: 10 } });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json()).toMatchObject({ code: 'XML_DELIVERY_KEY_REUSED' });
    const list = await app.inject({ method: 'GET', url: '/fiscal/nfse/xml-deliveries', headers: allowed });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual([expect.objectContaining({ id: first.json().id, status: 'QUEUED' })]);
  });
});
