// Spec RLS 01, R25 e T-L6: cada ponto de entrada fora do HTTP, rodando como gestaonf_app, sem contexto prévio.
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { loadExecutionContext } from '../../src/assistant/execution-context.js';
import type { DatabaseService } from '../../src/database/database.module.js';
import { currentContext, runWithContext } from '../../src/database/tenant-context.js';
import { AUTH_TEST_SECRET } from '../helpers/auth-test-kit.js';
import { appDatabaseOf, createContext, createTestDatabase, roleClientsOf, seedCompany, type TestDb } from '../helpers/crm-test-env.js';
import { seedForm, seedLinks, type LinksMatrix } from './links-seed.js';
import { FormSubmissionService } from '../../src/crm/form-submission.service.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { createLeadSchema } from '../../src/crm/crm.schemas.js';
import { LeadCaptureService } from '../../src/crm/lead-capture.service.js';
import { createMeetingSchema } from '../../src/crm/meeting.schemas.js';
import { MeetingReminderService } from '../../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../../src/crm/meetings.service.js';
import { CompanyLogoCleanupService } from '../../src/companies/company-logo-cleanup.js';
import type { R2StorageService } from '../../src/files/r2-storage.service.js';
import type { NfseEventProcessorService } from '../../src/fiscal/nfse-event-processor.service.js';
import type { NfseProcessorService } from '../../src/fiscal/nfse-processor.service.js';
import { NfseWorkerService } from '../../src/jobs/nfse-worker.service.js';
import type { SaleNfseCancellationService } from '../../src/sales/sale-nfse-cancellation.service.js';
import { companyContext, withContext } from './context-kit.js';
import { ACCOUNTANT, emailStack, productionWorld } from '../accountant-xml-fixtures.js';
import { AccountantXmlCandidates } from '../../src/fiscal/accountant-xml-candidates.js';
import { AccountantXmlDeliveryService } from '../../src/fiscal/accountant-xml-delivery.service.js';
import { NfseXmlExportService } from '../../src/fiscal/nfse-xml-export.service.js';
import { SystemDatabaseService } from '../../src/database/system-database.service.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let database: DatabaseService;
let m: LinksMatrix;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 5).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'rls-links');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  env = await createTestDatabase('rls_links_entry');
  await env.migrate();
  m = await seedLinks(env.db);
  database = appDatabaseOf(env.db);
}, 90_000);
afterAll(async () => { await env?.drop(); vi.unstubAllEnvs(); });

describe('R25: Nero', () => {
  it('loadExecutionContext sem contexto prévio: ator e fuso da empresa; sem vínculo, null', async () => {
    const base = { channel: 'WHATSAPP' as const, userId: m.u, companyId: m.a1, companyLinkId: randomUUID(), companyName: 'A1',
      linkId: randomUUID(), conversationId: randomUUID(), runId: randomUUID() };
    const ctx = await loadExecutionContext(database.db, base);
    expect(ctx).toMatchObject({ userId: m.u, companyId: m.a1, actor: { companyId: m.a1, accountOwner: false } });
    expect(ctx?.timezone).toBeTruthy();
    expect(await loadExecutionContext(database.db, { ...base, companyId: m.a2 })).toBeNull();
  });
});

describe('R25: worker de NFS-e', () => {
  it('cada item da outbox, de qualquer tópico, roda no contexto de job da empresa da linha reservada', async () => {
    const seen: unknown[] = [];
    const record = <T>(value: T) => vi.fn(async () => { seen.push(currentContext()); return value; });
    const processor = { process: record('DONE'), archive: record(undefined), discardUnsentDps: record(undefined) };
    const worker = new NfseWorkerService(database, processor as unknown as NfseProcessorService,
      { process: record('DONE') } as unknown as NfseEventProcessorService, { apply: record('DONE') } as unknown as SaleNfseCancellationService);
    const company = (companyId: string) => ({ kind: 'job', userId: null, companyIds: [companyId] });
    const jobs: [string, string, Record<string, unknown>][] = [
      ['nfse.process', m.a1, { dpsId: randomUUID() }], ['nfse.event', m.b1, { eventId: randomUUID() }],
      ['nfse.sale_cancel', m.a1, { eventId: randomUUID() }], ['nfse.archive', m.b1, { documentId: randomUUID() }],
    ];
    for (const [topic, companyId, extra] of jobs) {
      await env.db.insert(s.integrationOutbox).values({ topic, payload: { companyId, ...extra } });
      await worker.dispatchOne();
    }
    expect(seen).toHaveLength(4);
    // Um item por vez, na ordem de criação: cada tópico, incluindo sale_cancel e archive, tem o contexto da sua empresa.
    expect(seen).toEqual(jobs.map(([, companyId]) => expect.objectContaining(company(companyId))));
  });
});

describe('R25: lembrete de reunião', () => {
  it('cada ocorrência é tratada no contexto de job da empresa dela', async () => {
    const crm = await createContext(env.db, CrmModule);
    try {
      const inA1 = <T extends object>(service: T) => withContext(service, companyContext(m.a1, m.ownerA));
      const author = { userId: m.ownerA, companyId: m.a1 };
      const lead = await inA1(crm.get(LeadCaptureService)).create(author, createLeadSchema.parse({ lead: { name: 'Maria Souza' } }), randomUUID());
      await inA1(crm.get(MeetingsService)).create(author, createMeetingSchema.parse({ contactId: lead.leadId, opportunityId: lead.opportunityId,
        startsAt: '2030-01-15T10:00:00-03:00', endsAt: '2030-01-15T11:00:00-03:00', reminderMinutes: [30], allowConflict: false }), randomUUID());
      expect(await crm.get(MeetingReminderService).dispatchDue(new Date('2030-01-15T12:31:00.000Z'))).toMatchObject({ delivered: 1, canceled: 0 });
    } finally { await crm.close(); }
  });
});

describe('R25: limpeza de logo', () => {
  it('o arquivo vencido é tratado no contexto de job da empresa dele', async () => {
    const id = randomUUID(), prefix = `company-logos/${m.a1}/${id}`;
    await env.db.insert(s.companyLogoFiles).values({
      id, companyId: m.a1, createdByUserId: m.ownerA, requestKey: randomUUID(), requestHash: 'a'.repeat(64), inputMimeType: 'image/webp', expectedBytes: 10,
      mimeType: 'image/webp', sizeBytes: 10, width: 128, height: 128, sha256: 'b'.repeat(64), thumbSizeBytes: 10, thumbWidth: 128, thumbHeight: 128,
      bucket: 'bucket-teste', stagingKey: `uploads/${prefix}`, objectKey: `${prefix}/logo.webp`, thumbObjectKey: `${prefix}/logo-128.webp`,
      status: 'DELETING', uploadExpiresAt: new Date(Date.now() - 3_600_000), readyAt: new Date(),
    });
    const seen: unknown[] = [];
    const storage = { enabled: true, remove: vi.fn(async () => { seen.push(currentContext()); }) };
    expect(await new CompanyLogoCleanupService(new SystemDatabaseService(roleClientsOf(env.db).systemClient), storage as unknown as R2StorageService).run()).toEqual({ cleaned: 1, failed: 0 });
    // Spec 04, R4: a limpeza do logo saiu da R25 por item e roda no system, com o R2 fora de transação.
    expect(seen.length).toBeGreaterThan(0);
    for (const context of seen) expect(context).toBeUndefined();
    const [row] = await env.db.select().from(s.companyLogoFiles).where(eq(s.companyLogoFiles.id, id));
    expect(row.status).toBe('DELETED');
    expect(row.objectDeletedAt).not.toBeNull();
  });
});

describe('R25: despacho de e-mail como gestaonf_app', () => {
  type Stack = ReturnType<typeof emailStack>;
  const appStack = () => emailStack(database.db as unknown as TestDb);
  const rowOf = async (id: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, id)))[0];
  /** Deixa só a mensagem `id` na fila (preparo como administrador) e despacha pelo pool app. */
  async function dispatchOnly(stack: Stack, id: string) {
    await env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null })
      .where(and(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']), ne(s.emailMessages.id, id)));
    await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
    await stack.dispatcher.dispatchOne();
    return rowOf(id);
  }
  const enqueueMessage = (world: { companyId: string; ownerId: string }) => emailStack(env.db).emails.enqueue({ companyId: world.companyId, userId: world.ownerId },
    { to: ACCOUNTANT, subject: 'Assunto', message: 'Corpo.' }, `rls-links/${randomUUID()}`, 'MESSAGE');
  async function enqueueInvitation(world: { accountId: string; companyId: string; ownerId: string }) {
    const email = `delivered+${randomUUID().slice(0, 8)}@resend.dev`, token = randomBytes(32).toString('base64url');
    const [invite] = await env.db.insert(s.userInvitations).values({ accountId: world.accountId, invitedName: 'Convidada', emailNormalized: email,
      createdByUserId: world.ownerId, tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 86_400_000) }).returning();
    await env.db.insert(s.userInvitationCompanies).values({ invitationId: invite.id, accountId: world.accountId, companyId: world.companyId });
    return env.db.transaction((tx) => emailStack(env.db).emails.enqueueInvitationInTx(tx, { companyId: world.companyId, userId: world.ownerId },
      { id: invite.id, version: invite.version, email, name: 'Convidada', accountName: 'Conta', companies: ['Empresa'] }, token));
  }

  it('mensagem do titular: ACCEPTED (vínculo do autor conferido no contexto da empresa)', async () => {
    const world = await seedCompany(env.db, 'Envio E1');
    const stack = appStack();
    expect(await dispatchOnly(stack, (await enqueueMessage(world)).id)).toMatchObject({ sendStatus: 'ACCEPTED' });
    expect(stack.send).toHaveBeenCalledTimes(1);
  });
  it('autor sem vínculo ativo: FAILED com company_access_revoked', async () => {
    const world = await seedCompany(env.db, 'Envio E2');
    const queued = await enqueueMessage(world);
    await env.db.update(s.companyUsers).set({ status: 'INACTIVE' }).where(and(eq(s.companyUsers.companyId, world.companyId), eq(s.companyUsers.userId, world.ownerId)));
    const stack = appStack();
    expect(await dispatchOnly(stack, queued.id)).toMatchObject({ sendStatus: 'FAILED', lastErrorCode: 'company_access_revoked' });
    expect(stack.send).not.toHaveBeenCalled();
  });
  it('convite válido: ACCEPTED', async () => {
    const world = await seedCompany(env.db, 'Envio E3');
    expect(await dispatchOnly(appStack(), (await enqueueInvitation(world)).id)).toMatchObject({ sendStatus: 'ACCEPTED' });
  });
  it('convite com empresa indisponível: CANCELED sem envio (Spec, seção 11)', async () => {
    const world = await seedCompany(env.db, 'Envio E4');
    const queued = await enqueueInvitation(world);
    await env.db.update(s.companies).set({ status: 'INACTIVE' }).where(eq(s.companies.id, world.companyId));
    const stack = appStack();
    expect(await dispatchOnly(stack, queued.id)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });
});

describe('R25: XML ao contador', () => {
  it('varredura no pool system e processamento no contexto de job da empresa', async () => {
    await productionWorld(env.db);
    const stack = emailStack(database.db as unknown as TestDb);
    const candidates = new AccountantXmlCandidates(new SystemDatabaseService(roleClientsOf(env.db).systemClient));
    const service = new AccountantXmlDeliveryService(database, new NfseXmlExportService(database), stack.emails, stack.provider, candidates);
    // Fevereiro de 2030, dia 2 às 9h em São Paulo: janela aberta e janeiro de 2030 sem notas, então o resultado é EMPTY.
    expect(await service.runMonthlyAutomation(new Date('2030-02-02T12:00:00.000Z'))).toMatchObject({ empty: 1, failed: 0, retry: 0 });
  });
});

describe('R25: formulário público', () => {
  it('view e logo pelo resolvedor DEFINER; apagado e inexistente dão o 404 de hoje', async () => {
    const crm = await createContext(env.db, CrmModule);
    try {
      const forms = crm.get(FormSubmissionService);
      await seedForm(env.db, m.a1, m.ownerA, 'campanha-a1');
      await seedForm(env.db, m.a1, m.ownerA, 'campanha-apagada', true);
      // INACTIVE devolve antes de validar os campos: o teste mede só a leitura de companies e da disponibilidade.
      await env.db.update(s.crmForms).set({ status: 'INACTIVE' }).where(eq(s.crmForms.slug, 'campanha-a1'));
      const [a1] = await env.db.select({ tradeName: s.companies.tradeName }).from(s.companies).where(eq(s.companies.id, m.a1));
      expect(await forms.view('campanha-a1')).toMatchObject({ status: 'INACTIVE', company: { tradeName: a1.tradeName, logoUrl: null } });
      await expect(forms.view('campanha-apagada')).rejects.toMatchObject({ status: 404 });
      await expect(forms.view('nao-existe')).rejects.toMatchObject({ status: 404 });
      await expect(forms.logo('campanha-a1')).rejects.toMatchObject({ status: 404 }); // sem logo: o 404 de hoje, e não 42501
    } finally { await crm.close(); }
  });
});

describe('T-L9: o contexto do aceite de um convite de B não abre a contratação A', () => {
  it('U com a contratação B não vê A2, nem os membros de V, nem a linha de A', async () => {
    const asAccountB = { kind: 'user' as const, userId: m.u, companyIds: [], accountIds: [m.accountB] };
    const ids = (await runWithContext(asAccountB, () => database.db.select({ id: s.companies.id }).from(s.companies))).map((r) => r.id);
    expect(ids).toContain(m.b1);
    expect(ids).not.toContain(m.a1);
    expect(ids).not.toContain(m.a2);
    const members = await runWithContext(asAccountB, () => database.db.select({ accountId: s.accountMembers.accountId }).from(s.accountMembers));
    expect(members.every((r) => r.accountId === m.accountB)).toBe(true);
    const accounts = await runWithContext(asAccountB, () => database.db.select({ id: s.accounts.id }).from(s.accounts));
    expect(accounts.map((r) => r.id)).toEqual([m.accountB]);
  });
});
