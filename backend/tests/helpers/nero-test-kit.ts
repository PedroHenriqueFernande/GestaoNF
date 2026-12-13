import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import { loadExecutionContext, type ExecutionContext } from '../../src/assistant/execution-context.js';
import type { INestApplicationContext } from '@nestjs/common';
import { NeroDocumentDelivery } from '../../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService } from '../../src/assistant/documents/waha-pdf-staging.service.js';
import { ReceivedMediaService } from '../../src/assistant/media/received-media.service.js';
import { createToolRegistry, type ReadServices } from '../../src/assistant/tools/index.js';
import { CompaniesService } from '../../src/companies/companies.service.js';
import { CustomersService } from '../../src/customers/customers.service.js';
import { DatabaseService } from '../../src/database/database.module.js';
import { FilesService } from '../../src/files/files.service.js';
import { FinanceDatesService } from '../../src/finance/finance-dates.service.js';
import { FinanceReadService } from '../../src/finance/finance-read.service.js';
import { CertificateService } from '../../src/fiscal/certificate.service.js';
import { NfseXmlExportService } from '../../src/fiscal/nfse-xml-export.service.js';
import { AccountantXmlDeliveryService } from '../../src/fiscal/accountant-xml-delivery.service.js';
import { ConversationService } from '../../src/assistant/conversation.service.js';
import { FiscalService } from '../../src/fiscal/fiscal.service.js';
import { NfseReadinessService } from '../../src/fiscal/nfse-readiness.service.js';
import { NfseIssuanceService } from '../../src/fiscal/nfse-issuance.service.js';
import { NfseDocumentActionsService } from '../../src/fiscal/nfse-document-actions.service.js';
import { ReportsPdfService } from '../../src/reports/reports-pdf.service.js';
import { ReportsReadService } from '../../src/reports/reports-read.service.js';
import { SalesPaymentsService } from '../../src/sales/sales-payments.service.js';
import { SalesService } from '../../src/sales/sales.service.js';
import { ServicesService } from '../../src/services/services.service.js';
import { UsersService } from '../../src/users/users.service.js';
import { MetaCloudClient } from '../../src/whatsapp/meta-cloud.client.js';
import { WhatsAppMediaService } from '../../src/whatsapp/whatsapp-media.service.js';
import { FormsService } from '../../src/crm/forms.service.js';
import { LeadCaptureService } from '../../src/crm/lead-capture.service.js';
import { LeadsService } from '../../src/crm/leads.service.js';
import { MeetingReminderService } from '../../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../../src/crm/meetings.service.js';
import { OpportunitiesService } from '../../src/crm/opportunities.service.js';
import { ProposalDocumentService } from '../../src/crm/proposal-document.service.js';
import { ProposalReadService } from '../../src/crm/proposal-read.service.js';
import { ProposalsService } from '../../src/crm/proposals.service.js';
import { adminContextDatabaseOf, type TestDb } from './crm-test-env.js';

/** Contexto do Nero com conexão, vínculo, evento, execução e conversa reais (FKs de assistant_actions). */
export async function createNeroContext(db: TestDb, input: { userId: string; companyId: string; companyName: string }): Promise<ExecutionContext> {
  const [connection] = await db.insert(s.whatsappConnections).values({ metaAppId: 'app', messagingAccountId: 'waba', phoneNumberId: `pn-${randomUUID()}`, displayPhoneNumber: '+5500000000000' }).returning();
  const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId: input.userId, senderId: randomUUID() }).returning();
  const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId: connection.id, providerMessageId: randomUUID(), senderId: link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'teste', payload: {} }).returning();
  const [run] = await db.insert(s.assistantRuns).values({ inboxEventId: event.id, linkId: link.id, companyId: input.companyId, userId: input.userId, model: 'test' }).returning();
  const [conversation] = await db.insert(s.neroConversations).values({ linkId: link.id, userId: input.userId }).returning();
  const ctx = await loadExecutionContext(adminContextDatabaseOf(db).db, {
    channel: 'WHATSAPP', confirmation: 'TEXT', userId: input.userId, companyId: input.companyId, companyLinkId: randomUUID(),
    companyName: input.companyName, linkId: link.id, conversationId: conversation.id, runId: run.id,
  });
  if (!ctx) throw new Error('Usuário sem acesso à empresa do contexto');
  return ctx;
}

class OfflineMeta extends MetaCloudClient {
  override async uploadMedia(): Promise<{ mediaId: string }> { throw new Error('Upload indisponível no teste'); }
}
class OfflineMedia extends WhatsAppMediaService {
  constructor() { super(undefined as never, undefined as never, undefined as never, undefined as never); }
  override async download(): Promise<never> { throw new Error('Download indisponível no teste'); }
}

/**
 * Todos os serviços de leitura do Nero a partir de um app de teste, com transporte do WhatsApp offline.
 * Quem acrescentar campos a ReadServices inclui o serviço aqui; o typecheck acusa a falta.
 */
export function testReadServices(app: INestApplicationContext, overrides: Partial<ReadServices> = {}): ReadServices {
  const database = app.get(DatabaseService);
  return {
    customers: app.get(CustomersService), services: app.get(ServicesService), sales: app.get(SalesService), payments: app.get(SalesPaymentsService),
    finance: app.get(FinanceReadService), reports: app.get(ReportsReadService), financeDates: app.get(FinanceDatesService), pdfs: app.get(ReportsPdfService),
    delivery: new NeroDocumentDelivery(database, new OfflineMeta(), new WahaPdfStagingService(database)),
    media: new ReceivedMediaService(database, new OfflineMedia(), app.get(FilesService)),
    companies: app.get(CompaniesService), certificates: app.get(CertificateService), readiness: app.get(NfseReadinessService), fiscal: app.get(FiscalService),
    leads: app.get(LeadsService), opportunities: app.get(OpportunitiesService), meetings: app.get(MeetingsService), leadCapture: app.get(LeadCaptureService), reminders: app.get(MeetingReminderService),
    users: app.get(UsersService),
    proposals: app.get(ProposalsService), proposalReads: app.get(ProposalReadService), proposalDocuments: app.get(ProposalDocumentService), forms: app.get(FormsService),
    xmlExports: app.get(NfseXmlExportService), accountantXml: app.get(AccountantXmlDeliveryService), conversations: new ConversationService(database),
    issuance: app.get(NfseIssuanceService), nfseActions: app.get(NfseDocumentActionsService),
    ...overrides,
  };
}

export const createTestNeroRegistry = (app: INestApplicationContext, overrides: Partial<ReadServices> = {}) =>
  createToolRegistry(app.get(DatabaseService), testReadServices(app, overrides));
