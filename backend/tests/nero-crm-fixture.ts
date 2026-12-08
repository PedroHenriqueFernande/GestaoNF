// backend/tests/nero-crm-fixture.ts
// Ambiente de teste do Nero CRM: banco isolado, módulos reais, contexto de execução, registro e ações.
import { CompaniesService } from '../src/companies/companies.service.js';
import { CertificateService } from '../src/fiscal/certificate.service.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { NfseReadinessService } from '../src/fiscal/nfse-readiness.service.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { createContext, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { SalesService } from '../src/sales/sales.service.js';
import { SalesPaymentsService } from '../src/sales/sales-payments.service.js';
import { FinanceModule } from '../src/finance/finance.module.js';
import { FinanceDatesService } from '../src/finance/finance-dates.service.js';
import { FinanceReadService } from '../src/finance/finance-read.service.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { LeadsService } from '../src/crm/leads.service.js';
import { MeetingReminderService } from '../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { createLeadSchema } from '../src/crm/crm.schemas.js';
import { createMeetingSchema } from '../src/crm/meeting.schemas.js';
import { CustomersModule } from '../src/customers/customers.module.js';
import { CustomersService } from '../src/customers/customers.service.js';
import { ServicesModule } from '../src/services/services.module.js';
import { ServicesService } from '../src/services/services.service.js';
import { UsersModule } from '../src/users/users.module.js';
import { UsersService } from '../src/users/users.service.js';
import { ReportsModule } from '../src/reports/reports.module.js';
import { ReportsPdfService } from '../src/reports/reports-pdf.service.js';
import { ReportsReadService } from '../src/reports/reports-read.service.js';
import { DatabaseService } from '../src/database/database.module.js';
import { FilesService } from '../src/files/files.service.js';
import { ActionService, type ProposedOperation } from '../src/assistant/actions/action.service.js';
import { NeroDocumentDelivery } from '../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { ReceivedMediaService } from '../src/assistant/media/received-media.service.js';
import { createToolRegistry } from '../src/assistant/tools/index.js';
import { loadExecutionContext, type ExecutionContext } from '../src/assistant/execution-context.js';
import { MetaCloudClient } from '../src/whatsapp/meta-cloud.client.js';
import { WhatsAppMediaService } from '../src/whatsapp/whatsapp-media.service.js';

class OfflineMeta extends MetaCloudClient {
  override async uploadMedia(): Promise<{ mediaId: string }> { throw new Error('Upload indisponível no teste do Nero CRM'); }
}
class OfflineMedia extends WhatsAppMediaService {
  constructor() { super(undefined as never, undefined as never, undefined as never, undefined as never); }
  override async download(): Promise<never> { throw new Error('Download indisponível no teste do Nero CRM'); }
}

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, UsersModule] })
class NeroCrmFeature {}

export type CrmFixture = Awaited<ReturnType<typeof setupNeroCrm>>;

export async function setupNeroCrm(prefix: string) {
  const database = await createTestDatabase(prefix);
  const db: TestDb = database.db;
  await database.migrate();
  const app = await createContext(db, NeroCrmFeature);
  const seed = await seedCompany(db);
  const [service] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
  const [connection] = await db.insert(s.whatsappConnections).values({ metaAppId: 'app', messagingAccountId: 'waba', phoneNumberId: `pn-${randomUUID()}`, displayPhoneNumber: '+5500000000000' }).returning();
  const leadCapture = app.get(LeadCaptureService), meetings = app.get(MeetingsService);

  const member = (permissions: PermissionKey[]) => seedMember(db, seed, 'COLLABORATOR', permissions);
  /** Outra empresa da mesma conta, com o titular como membro. */
  async function secondCompany(tradeName = 'Segunda empresa') {
    const [company] = await db.insert(s.companies).values({ accountId: seed.accountId, tradeName }).returning();
    await db.insert(s.companyUsers).values({ companyId: company.id, userId: seed.ownerId, role: 'OWNER' });
    return company.id;
  }
  /** Lead real pelo domínio de captação (cria contato, entrada e negociação). */
  async function lead(name: string, options: { phone?: string; email?: string; companyId?: string; serviceId?: string } = {}) {
    return leadCapture.create({ userId: seed.ownerId, companyId: options.companyId ?? seed.companyId },
      createLeadSchema.parse({ lead: { name, phone: options.phone, email: options.email }, interest: { primaryServiceId: options.serviceId ?? null } }), randomUUID());
  }
  /** Reunião real pelo domínio (aceita conflito; sem lembretes). Horários com offset, ex.: 2030-01-15T10:00:00-03:00. */
  async function meeting(contactId: string, startsAt: string, endsAt: string, options: { opportunityId?: string | null; assignedUserId?: string; companyId?: string } = {}) {
    const created = await meetings.create({ userId: seed.ownerId, companyId: options.companyId ?? seed.companyId }, createMeetingSchema.parse({
      contactId, opportunityId: options.opportunityId ?? null, assignedUserId: options.assignedUserId, startsAt, endsAt, reminderMinutes: [], allowConflict: true,
    }), randomUUID());
    return String(created.meetingId);
  }
  /** Contexto de execução do Nero com vínculo, evento, execução e conversa reais (FKs de assistant_actions). */
  async function neroContext(options: { userId?: string; companyId?: string; companyCount?: number; today?: string } = {}): Promise<ExecutionContext> {
    const userId = options.userId ?? seed.ownerId, companyId = options.companyId ?? seed.companyId;
    const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId, senderId: randomUUID() }).returning();
    const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId: connection.id, providerMessageId: randomUUID(), senderId: link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'teste', payload: {} }).returning();
    const [run] = await db.insert(s.assistantRuns).values({ inboxEventId: event.id, linkId: link.id, companyId, userId, model: 'test' }).returning();
    const [conversation] = await db.insert(s.neroConversations).values({ linkId: link.id, userId }).returning();
    const ctx = await loadExecutionContext(db, { channel: 'WHATSAPP', userId, companyId, companyLinkId: randomUUID(), companyName: 'Empresa de teste',
      companyCount: options.companyCount ?? 1, linkId: link.id, conversationId: conversation.id, runId: run.id });
    if (!ctx) throw new Error('Contexto do Nero indisponível');
    return options.today ? { ...ctx, today: options.today } : ctx;
  }
  function nero() {
    const databaseService = app.get(DatabaseService);
    const registry = createToolRegistry(databaseService, {
      customers: app.get(CustomersService), services: app.get(ServicesService), sales: app.get(SalesService), payments: app.get(SalesPaymentsService),
      finance: app.get(FinanceReadService), reports: app.get(ReportsReadService), financeDates: app.get(FinanceDatesService),
      pdfs: app.get(ReportsPdfService), delivery: new NeroDocumentDelivery(databaseService, new OfflineMeta(), new WahaPdfStagingService(databaseService)),
      media: new ReceivedMediaService(databaseService, new OfflineMedia(), app.get(FilesService)),
      leads: app.get(LeadsService), opportunities: app.get(OpportunitiesService), meetings, leadCapture, reminders: app.get(MeetingReminderService),
      companies: app.get(CompaniesService), certificates: app.get(CertificateService), readiness: app.get(NfseReadinessService), fiscal: app.get(FiscalService), users: app.get(UsersService),
    });
    const actions = new ActionService(databaseService, registry);
    /** Ferramenta de leitura disponível no contexto (falha se o catálogo não a oferecer). */
    const read = (ctx: ExecutionContext, name: string) => {
      const tool = registry.readTools(ctx).find((item) => item.name === name);
      if (!tool) throw new Error(`Ferramenta ${name} indisponível neste contexto`);
      return (args: unknown) => tool.run(ctx, args);
    };
    const propose = (ctx: ExecutionContext, operations: ProposedOperation[]) => actions.propose(ctx, operations);
    return { registry, actions, read, propose };
  }
  return { db, app, seed, service, member, secondCompany, lead, meeting, neroContext, nero,
    async close() { try { await app.close(); } finally { await database.drop(); } } };
}
