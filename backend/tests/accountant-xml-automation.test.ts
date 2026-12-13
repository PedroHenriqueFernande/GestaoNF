// backend/tests/accountant-xml-automation.test.ts
import { AccountantXmlCandidates } from '../src/fiscal/accountant-xml-candidates.js';
import type { SystemDatabaseService } from '../src/database/system-database.service.js';
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { DatabaseService } from '../src/database/database.module.js';
import { NfseXmlExportService } from '../src/fiscal/nfse-xml-export.service.js';
import { AccountantXmlDeliveryService } from '../src/fiscal/accountant-xml-delivery.service.js';
import { addSeries, createIsolatedDatabase, seedCancellationEvent, seedEmission, type TestDb } from './nfse-fixtures.js';
import { AccountantXmlWorkerService } from '../src/jobs/accountant-xml-worker.service.js';
import { emailStack, PRODUCTION_EMAIL_ENV, productionWorld, seedDocument } from './accountant-xml-fixtures.js';

let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
beforeAll(async () => { env = await createIsolatedDatabase('xml_auto'); });
afterAll(async () => { await env?.drop(); });

function automation(db: TestDb, emailEnv: Record<string, string | undefined> = {}, limit?: number) {
  const stack = emailStack(db, emailEnv);
  const service = new AccountantXmlDeliveryService({ db } as unknown as DatabaseService, new NfseXmlExportService({ db } as unknown as DatabaseService), stack.emails, stack.provider, new AccountantXmlCandidates({ db } as unknown as SystemDatabaseService));
  if (limit) service.attachmentLimit = limit;
  return service;
}
const automatic = (db: TestDb, companyId: string) => db.select().from(s.accountantXmlDeliveries).where(and(eq(s.accountantXmlDeliveries.companyId, companyId), eq(s.accountantXmlDeliveries.trigger, 'AUTOMATIC')));
const DAY1_0600 = new Date('2026-12-01T09:00:00Z'); // 01/12 06:00 em São Paulo
const DAY1_0559 = new Date('2026-12-01T08:59:00Z');
const DAY2 = new Date('2026-12-02T12:00:00Z');
const DAY5 = new Date('2026-12-05T12:00:00Z');
const DAY6 = new Date('2026-12-06T12:00:00Z');
const NOV = new Date('2026-11-10T12:00:00Z');

describe('envio automático do dia 1º', () => {
  it('respeita a janela: 05:59 não, 06:00 sim, dia 6 não', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await automation(env.db).runMonthlyAutomation(DAY1_0559);
    expect(await automatic(env.db, world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(DAY6);
    expect(await automatic(env.db, world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    const [row] = await automatic(env.db, world.company);
    expect(row).toMatchObject({ period: '2026-11-01', status: 'QUEUED', documentCount: 1, recipient: 'contador@example.test', requestedByUserId: null });
    const [email] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, row.emailMessageId!));
    expect(email.createdByUserId).toBe(world.owner);
  });
  it('grava um único envio com execuções concorrentes', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await Promise.all([automation(env.db).runMonthlyAutomation(DAY1_0600), automation(env.db).runMonthlyAutomation(DAY1_0600), automation(env.db).runMonthlyAutomation(DAY2)]);
    expect(await automatic(env.db, world.company)).toHaveLength(1);
  });
  it('mês sem notas grava EMPTY sem e-mail', async () => {
    const { world } = await productionWorld(env.db);
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, world.company)).toMatchObject([{ status: 'EMPTY', documentCount: 0, emailMessageId: null }]);
  });
  it('adia com DPS ou cancelamento pendente de produção e sai no dia 5', async () => {
    const dps = await productionWorld(env.db);
    await seedDocument(env.db, dps.world, dps.sale, { number: 1, authorizedAt: NOV });
    const pending = await seedEmission(env.db, dps.world, dps.sale, { dpsStatus: 'UNKNOWN', number: 2 });
    await env.db.update(s.nfseDps).set({ reservedAt: new Date('2026-11-30T12:00:00Z') }).where(eq(s.nfseDps.id, pending.dps.id));
    const event = await productionWorld(env.db);
    const doc = await seedDocument(env.db, event.world, event.sale, { number: 1, authorizedAt: NOV });
    await seedCancellationEvent(env.db, event.world, doc.id, 'PENDING');
    await automation(env.db).runMonthlyAutomation(DAY2);
    expect(await automatic(env.db, dps.world.company)).toHaveLength(0);
    expect(await automatic(env.db, event.world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(DAY5);
    expect(await automatic(env.db, dps.world.company)).toMatchObject([{ status: 'QUEUED' }]);
    expect(await automatic(env.db, event.world.company)).toMatchObject([{ status: 'QUEUED', documentCount: 1 }]);
  });
  it('pendência de homologação não adia', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    const series = await addSeries(env.db, world, 'HOMOLOGATION', 3);
    const pending = await seedEmission(env.db, world, sale, { dpsStatus: 'UNKNOWN', number: 9, series });
    await env.db.update(s.nfseDps).set({ reservedAt: new Date('2026-11-30T12:00:00Z') }).where(eq(s.nfseDps.id, pending.dps.id));
    await automation(env.db).runMonthlyAutomation(DAY2);
    expect(await automatic(env.db, world.company)).toMatchObject([{ status: 'QUEUED' }]);
  });
  it('registra as recusas definitivas como FAILED', async () => {
    const big = await productionWorld(env.db);
    await seedDocument(env.db, big.world, big.sale, { number: 1, authorizedAt: NOV, xml: `<NFSe>${'z'.repeat(5000)}</NFSe>` });
    await automation(env.db, {}, 50).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, big.world.company)).toMatchObject([{ status: 'FAILED', failureCode: 'TOO_LARGE', documentCount: 1 }]);

    const notAllowed = await productionWorld(env.db, 'outro@example.test');
    await seedDocument(env.db, notAllowed.world, notAllowed.sale, { number: 1, authorizedAt: NOV });
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, notAllowed.world.company)).toMatchObject([{ status: 'FAILED', failureCode: 'RECIPIENT_NOT_ALLOWED' }]);

    const suppressed = await productionWorld(env.db, 'rejeitado@example.test');
    await seedDocument(env.db, suppressed.world, suppressed.sale, { number: 1, authorizedAt: NOV });
    await env.db.insert(s.emailMessages).values({ companyId: suppressed.world.company, createdByUserId: suppressed.world.owner, requestKey: `bounce/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'MESSAGE', fromAddress: 'x@gestaonf.test', toAddress: 'rejeitado@example.test', subject: 'x', textBody: 'x', htmlBody: 'x', testMode: false, deliveryStatus: 'BOUNCED' });
    await automation(env.db, PRODUCTION_EMAIL_ENV).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, suppressed.world.company)).toMatchObject([{ status: 'FAILED', failureCode: 'RECIPIENT_SUPPRESSED' }]);

    const ownerless = await productionWorld(env.db);
    await seedDocument(env.db, ownerless.world, ownerless.sale, { number: 1, authorizedAt: NOV });
    await env.db.update(s.companyUsers).set({ status: 'INACTIVE' }).where(and(eq(s.companyUsers.companyId, ownerless.world.company), eq(s.companyUsers.userId, ownerless.world.owner)));
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, ownerless.world.company)).toMatchObject([{ status: 'FAILED', failureCode: 'SENDER_UNAVAILABLE' }]);
  });
  it('limite diário não grava nada e tenta de novo depois', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await env.db.insert(s.emailMessages).values({ companyId: world.company, createdByUserId: world.owner, requestKey: `today/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'MESSAGE', fromAddress: 'x@gestaonf.test', toAddress: 'contador@example.test', subject: 'x', textBody: 'x', htmlBody: 'x', testMode: true });
    await automation(env.db, { EMAIL_COMPANY_DAILY_LIMIT: '1' }).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(DAY2);
    expect(await automatic(env.db, world.company)).toMatchObject([{ status: 'QUEUED' }]);
  });
  it('erro inesperado numa empresa não grava nada nela e não interrompe as outras', async () => {
    const broken = await productionWorld(env.db);
    await seedDocument(env.db, broken.world, broken.sale, { number: 1, authorizedAt: NOV });
    const healthy = await productionWorld(env.db);
    await seedDocument(env.db, healthy.world, healthy.sale, { number: 1, authorizedAt: NOV });
    const stack = emailStack(env.db);
    const service = new AccountantXmlDeliveryService({ db: env.db } as unknown as DatabaseService, new NfseXmlExportService({ db: env.db } as unknown as DatabaseService), stack.emails, stack.provider, new AccountantXmlCandidates({ db: env.db } as unknown as SystemDatabaseService));
    const original = stack.emails.enqueueInTx.bind(stack.emails);
    vi.spyOn(stack.emails, 'enqueueInTx').mockImplementation((tx, ctx, ...rest) => {
      if (ctx.companyId === broken.world.company) throw new Error('falha inesperada');
      return original(tx, ctx, ...rest);
    });
    const report = await service.runMonthlyAutomation(DAY1_0600);
    expect(report.retry).toBeGreaterThanOrEqual(1);
    expect(await automatic(env.db, broken.world.company)).toHaveLength(0);
    expect(await automatic(env.db, healthy.world.company)).toMatchObject([{ status: 'QUEUED' }]);
  });
  it('o e-mail do envio automático sai com o assunto e o anexo da Spec e o titular como autor', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    const [row] = await automatic(env.db, world.company);
    const [email] = await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, row.emailMessageId!));
    expect(email).toMatchObject({ purpose: 'ACCOUNTANT_XML', subject: 'XMLs das NFS-e de 11/2026 - Empresa Teste', requestKey: `accountant-xml/${row.id}` });
    expect(await env.db.select().from(s.emailAttachments).where(eq(s.emailAttachments.emailMessageId, email.id))).toHaveLength(1);
  });
  it('falha ao registrar a recusa definitiva não interrompe o laço: a empresa fica sem registro e as demais saem', async () => {
    const refused = await productionWorld(env.db, 'outro@example.test'); // modo de teste: destinatário não permitido
    await seedDocument(env.db, refused.world, refused.sale, { number: 1, authorizedAt: NOV });
    const healthy = [await productionWorld(env.db), await productionWorld(env.db)];
    for (const [index, h] of healthy.entries()) await seedDocument(env.db, h.world, h.sale, { number: index + 1, authorizedAt: NOV });
    const stack = emailStack(env.db);
    const exportService = new NfseXmlExportService({ db: env.db } as unknown as DatabaseService);
    const service = new AccountantXmlDeliveryService({ db: env.db } as unknown as DatabaseService, exportService, stack.emails, stack.provider, new AccountantXmlCandidates({ db: env.db } as unknown as SystemDatabaseService));
    // A 1ª leitura da empresa recusada é a da transação principal; a 2ª é a da transação que grava o FAILED, que aqui falha.
    const original = exportService.loadCompany.bind(exportService);
    let reads = 0;
    vi.spyOn(exportService, 'loadCompany').mockImplementation(async (db, companyId) => {
      if (companyId === refused.world.company && (reads += 1) === 2) throw new Error('falha transitória');
      return original(db, companyId);
    });
    const report = await service.runMonthlyAutomation(DAY1_0600);
    expect(reads).toBe(2);
    expect(report.retry).toBeGreaterThanOrEqual(1);
    expect(await automatic(env.db, refused.world.company)).toHaveLength(0);
    for (const h of healthy) expect(await automatic(env.db, h.world.company)).toMatchObject([{ status: 'QUEUED' }]);
    // O próximo tick registra a recusa normalmente.
    vi.restoreAllMocks();
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, refused.world.company)).toMatchObject([{ status: 'FAILED', failureCode: 'RECIPIENT_NOT_ALLOWED' }]);
  });
  it('defesa final: uma exceção que escapa do processamento de uma empresa não interrompe o laço', async () => {
    const first = await productionWorld(env.db);
    await seedDocument(env.db, first.world, first.sale, { number: 1, authorizedAt: NOV });
    const second = await productionWorld(env.db);
    await seedDocument(env.db, second.world, second.sale, { number: 1, authorizedAt: NOV });
    const service = automation(env.db);
    type Internals = { processAutomatic: (candidate: { companyId: string }, now: Date) => Promise<string> };
    const internals = service as unknown as Internals;
    const original = internals.processAutomatic.bind(service);
    vi.spyOn(internals, 'processAutomatic').mockImplementation(async (candidate, now) => {
      if (candidate.companyId === first.world.company) throw new Error('exceção que escapou');
      return original(candidate, now);
    });
    const report = await service.runMonthlyAutomation(DAY1_0600);
    expect(report.retry).toBeGreaterThanOrEqual(1);
    expect(await automatic(env.db, first.world.company)).toHaveLength(0);
    expect(await automatic(env.db, second.world.company)).toMatchObject([{ status: 'QUEUED' }]);
    vi.restoreAllMocks();
  });
  it('vira o ano: 01/01 às 06:00 locais envia dezembro, com a nota das 23:59 de 31/12 e sem a das 00:00 de 01/01', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: new Date('2027-01-01T02:59:00Z') }); // 31/12 23:59 em São Paulo
    await seedDocument(env.db, world, sale, { number: 2, authorizedAt: new Date('2027-01-01T03:00:00Z') }); // 01/01 00:00 em São Paulo
    await automation(env.db).runMonthlyAutomation(new Date('2027-01-01T08:59:00Z'));
    expect(await automatic(env.db, world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(new Date('2027-01-01T09:00:00Z'));
    expect(await automatic(env.db, world.company)).toMatchObject([{ period: '2026-12-01', status: 'QUEUED', documentCount: 1 }]);
  });
  it('cada empresa usa o próprio fuso no mesmo tick', async () => {
    const make = async (timezone: string, isoDate: string, number: number) => {
      const w = await productionWorld(env.db);
      await env.db.update(s.companies).set({ timezone }).where(eq(s.companies.id, w.world.company));
      await seedDocument(env.db, w.world, w.sale, { number, authorizedAt: new Date(isoDate) });
      return w.world.company;
    };
    const sp = await make('America/Sao_Paulo', '2026-11-10T12:00:00Z', 1);
    const manaus = await make('America/Manaus', '2026-11-10T12:00:00Z', 1);
    const auckland = await make('Pacific/Auckland', '2026-11-10T12:00:00Z', 1);
    // 01/12 09:30 UTC: São Paulo 06:30 (entra), Manaus 05:30 (não entra), Auckland 22:30 do dia 1 (entra).
    await automation(env.db).runMonthlyAutomation(new Date('2026-12-01T09:30:00Z'));
    expect(await automatic(env.db, sp)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED' }]);
    expect(await automatic(env.db, manaus)).toHaveLength(0);
    expect(await automatic(env.db, auckland)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED' }]);
    // Manaus só entra às 06:00 locais (10:00 UTC).
    await automation(env.db).runMonthlyAutomation(new Date('2026-12-01T10:00:00Z'));
    expect(await automatic(env.db, manaus)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED' }]);
  });
  it('Auckland já no dia 1 local enquanto o UTC ainda é 30/11: entra, e São Paulo ainda não', async () => {
    const make = async (timezone: string) => {
      const w = await productionWorld(env.db);
      await env.db.update(s.companies).set({ timezone }).where(eq(s.companies.id, w.world.company));
      await seedDocument(env.db, w.world, w.sale, { number: 1, authorizedAt: new Date('2026-11-10T12:00:00Z') });
      return w.world.company;
    };
    const auckland = await make('Pacific/Auckland');
    const sp = await make('America/Sao_Paulo');
    await automation(env.db).runMonthlyAutomation(new Date('2026-11-30T17:30:00Z')); // Auckland 01/12 06:30; São Paulo 30/11 14:30
    expect(await automatic(env.db, auckland)).toMatchObject([{ period: '2026-11-01', status: 'QUEUED' }]);
    expect(await automatic(env.db, sp)).toHaveLength(0);
  });
  it('DPS reservada exatamente no fim do período (01/12 00:00 local) não adia; um instante antes, adia', async () => {
    const make = async (reservedAt: Date) => {
      const w = await productionWorld(env.db);
      await seedDocument(env.db, w.world, w.sale, { number: 1, authorizedAt: NOV });
      const pending = await seedEmission(env.db, w.world, w.sale, { dpsStatus: 'UNKNOWN', number: 2 });
      await env.db.update(s.nfseDps).set({ reservedAt }).where(eq(s.nfseDps.id, pending.dps.id));
      return w.world.company;
    };
    const atEnd = await make(new Date('2026-12-01T03:00:00Z'));
    const justBefore = await make(new Date('2026-12-01T02:59:59.999Z'));
    await automation(env.db).runMonthlyAutomation(DAY2);
    expect(await automatic(env.db, atEnd)).toMatchObject([{ status: 'QUEUED' }]);
    expect(await automatic(env.db, justBefore)).toHaveLength(0);
  });
  it('ignora empresa inativa, empresa sem e-mail e e-mail desativado', async () => {
    const inactive = await productionWorld(env.db);
    await env.db.update(s.companies).set({ status: 'INACTIVE' }).where(eq(s.companies.id, inactive.world.company));
    const noEmail = await productionWorld(env.db, null);
    const disabled = await productionWorld(env.db);
    await automation(env.db, { RESEND_ENABLED: 'false' }).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, disabled.world.company)).toHaveLength(0);
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, inactive.world.company)).toHaveLength(0);
    expect(await automatic(env.db, noEmail.world.company)).toHaveLength(0);
  });
});

describe('worker', () => {
  it('roda no boot e de hora em hora, sem sobrepor execuções, e para ao desligar', async () => {
    vi.useFakeTimers();
    try {
      const runMonthlyAutomation = vi.fn(async () => ({ queued: 0, empty: 0, failed: 0, deferred: 0, retry: 0 }));
      const worker = new AccountantXmlWorkerService({ runMonthlyAutomation } as unknown as AccountantXmlDeliveryService);
      worker.onApplicationBootstrap();
      expect(runMonthlyAutomation).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(runMonthlyAutomation).toHaveBeenCalledTimes(2);
      await worker.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(runMonthlyAutomation).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});

describe('worker: sem sobreposição', () => {
  it('não inicia outra execução enquanto a anterior não terminou', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const runMonthlyAutomation = vi.fn(() => new Promise<{ queued: number; empty: number; failed: number; deferred: number; retry: number }>(resolve => { release = () => resolve({ queued: 0, empty: 0, failed: 0, deferred: 0, retry: 0 }); }));
      const worker = new AccountantXmlWorkerService({ runMonthlyAutomation } as unknown as AccountantXmlDeliveryService);
      worker.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      expect(runMonthlyAutomation).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(runMonthlyAutomation).toHaveBeenCalledTimes(2);
      const stopped = worker.onModuleDestroy();
      release();
      await stopped;
    } finally { vi.useRealTimers(); }
  });
});

describe('chave do envio automático (Spec Configurações RF2, T8)', () => {
  const setAutoSend = (companyId: string, value: boolean) => env.db.insert(s.companySettings).values({ companyId, accountantXmlAutoSend: value })
    .onConflictDoUpdate({ target: s.companySettings.companyId, set: { accountantXmlAutoSend: value } });

  it('desligada: nenhuma linha, nem EMPTY; religada no dia 2, envia', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await setAutoSend(world.company, false);
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, world.company)).toHaveLength(0);
    await setAutoSend(world.company, true);
    await automation(env.db).runMonthlyAutomation(DAY2);
    expect(await automatic(env.db, world.company)).toEqual([expect.objectContaining({ period: '2026-11-01', status: 'QUEUED' })]);
  });

  it('desligada, mês sem notas também não gera linha EMPTY', async () => {
    const { world } = await productionWorld(env.db);
    await setAutoSend(world.company, false);
    await automation(env.db).runMonthlyAutomation(DAY1_0600);
    expect(await automatic(env.db, world.company)).toHaveLength(0);
  });

  it('desligada entre a seleção e a trava: SKIPPED, sem linha', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    const service = automation(env.db);
    const target = service as unknown as { claimAutomatic: (...args: unknown[]) => Promise<boolean> };
    const original = target.claimAutomatic.bind(service);
    vi.spyOn(target, 'claimAutomatic').mockImplementation(async (...args) => { await setAutoSend(world.company, false); return original(...args); });
    try {
      await service.runMonthlyAutomation(DAY1_0600);
      expect(await automatic(env.db, world.company)).toHaveLength(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('o envio manual não depende da chave', async () => {
    const { world, sale } = await productionWorld(env.db);
    await seedDocument(env.db, world, sale, { number: 1, authorizedAt: NOV });
    await setAutoSend(world.company, false);
    const result = await automation(env.db).sendManual(world.company, world.owner, randomUUID(), { year: 2026, month: 11 });
    expect(result.status).toBe('QUEUED');
  });
});
