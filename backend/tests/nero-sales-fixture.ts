// TEMPORÁRIO (Plan Nero Vendas): apagar na Task 5.5.
import { CompaniesService } from '../src/companies/companies.service.js';
import { CertificateService } from '../src/fiscal/certificate.service.js';
import { NfseXmlExportService } from '../src/fiscal/nfse-xml-export.service.js';
import { NfseIssuanceService } from '../src/fiscal/nfse-issuance.service.js';
import { NfseDocumentActionsService } from '../src/fiscal/nfse-document-actions.service.js';
import { AccountantXmlDeliveryService } from '../src/fiscal/accountant-xml-delivery.service.js';
import { ConversationService } from '../src/assistant/conversation.service.js';
import { FiscalService } from '../src/fiscal/fiscal.service.js';
import { NfseReadinessService } from '../src/fiscal/nfse-readiness.service.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { adminContextDatabaseOf, appDatabaseOf, createHttpApp, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { SalesService } from '../src/sales/sales.service.js';
import { SalesPaymentsService } from '../src/sales/sales-payments.service.js';
import { FinanceModule } from '../src/finance/finance.module.js';
import { FinanceDatesService } from '../src/finance/finance-dates.service.js';
import { FinanceReadService } from '../src/finance/finance-read.service.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { LeadsService } from '../src/crm/leads.service.js';
import { MeetingReminderService } from '../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { ProposalDocumentService } from '../src/crm/proposal-document.service.js';
import { ProposalReadService } from '../src/crm/proposal-read.service.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { createProposalSchema } from '../src/crm/proposal.schemas.js';
import { CustomersModule } from '../src/customers/customers.module.js';
import { CustomersService } from '../src/customers/customers.service.js';
import { ServicesModule } from '../src/services/services.module.js';
import { ServicesService } from '../src/services/services.service.js';
import { UsersModule } from '../src/users/users.module.js';
import { UsersService } from '../src/users/users.service.js';
import { ReportsModule } from '../src/reports/reports.module.js';
import { ReportsPdfService } from '../src/reports/reports-pdf.service.js';
import { ReportsReadService } from '../src/reports/reports-read.service.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import type { Actor } from '../src/permissions/actor.js';
import { DatabaseService } from '../src/database/database.module.js';
import { FilesService } from '../src/files/files.service.js';
import { ActionService } from '../src/assistant/actions/action.service.js';
import { NeroDocumentDelivery } from '../src/assistant/documents/document-delivery.js';
import { WahaPdfStagingService } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { ReceivedMediaService } from '../src/assistant/media/received-media.service.js';
import { createToolRegistry } from '../src/assistant/tools/index.js';
import { loadExecutionContext, type ExecutionContext } from '../src/assistant/execution-context.js';
import type { CreateSaleInput } from '../src/sales/sales.schemas.js';
import { MetaCloudClient } from '../src/whatsapp/meta-cloud.client.js';
import { WhatsAppMediaService } from '../src/whatsapp/whatsapp-media.service.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { asCompany, companyContext, withContext } from './rls/context-kit.js';

class OfflineMeta extends MetaCloudClient {
  override async uploadMedia(): Promise<{ mediaId: string }> { throw new Error('Upload indisponível no teste de vendas'); }
}

class OfflineMedia extends WhatsAppMediaService {
  constructor() { super(undefined as never, undefined as never, undefined as never, undefined as never); }
  override async download(): Promise<never> { throw new Error('Download indisponível no teste de vendas'); }
}

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, UsersModule] })
class NeroSalesFeature {}

export type Fixture = Awaited<ReturnType<typeof setupNeroSales>>;

export async function setupNeroSales(prefix: string) {
  const database = await createTestDatabase(prefix);
  const db: TestDb = database.db;
  await database.migrate();
  const app = await createHttpApp(db, NeroSalesFeature);
  const seed = await seedCompany(db);
  const sales = app.get(SalesService), dates = app.get(FinanceDatesService), proposals = app.get(ProposalsService);
  const [customer] = await db.insert(s.customers).values({ companyId: seed.companyId, name: 'Roberto Lima' }).returning();
  const [service] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
  const [connection] = await db.insert(s.whatsappConnections).values({ metaAppId: 'app', messagingAccountId: 'waba', phoneNumberId: `pn-${randomUUID()}`, displayPhoneNumber: '+5500000000000' }).returning();

  async function actor(userId = seed.ownerId): Promise<Actor> {
    const resolved = await resolveActor(appDatabaseOf(db).db, userId, seed.companyId);
    if (!resolved) throw new Error('Usuário sem acesso à empresa de teste');
    return resolved;
  }
  const member = (permissions: PermissionKey[]) => seedMember(db, seed, 'COLLABORATOR', permissions);
  const input = (over: Partial<CreateSaleInput> = {}): CreateSaleInput => ({
    customerId: customer.id, soldOn: '2030-01-10',
    items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00', discountAmount: '0.00' }],
    installments: [{ paymentMethod: 'PIX', amount: '1000.00', dueOn: '2030-02-10' }], ...over,
  });
  async function draft(over: Partial<CreateSaleInput> = {}, userId = seed.ownerId) {
    // Domínio como o titular (ou o usuário dado) na empresa de teste, como faria a rota HTTP (Spec RLS 00, R23).
    return asCompany(seed.companyId, userId, async () => sales.create(await actor(userId), randomUUID(), input(over), 'test:create'));
  }
  async function confirmed(over: Partial<CreateSaleInput> = {}) {
    const created = await draft(over);
    return asCompany(seed.companyId, seed.ownerId, async () => sales.confirm(await actor(), created.id, { expectedVersion: created.version, initialReceipts: [] }, 'test:confirm'));
  }
  async function row(saleId: string) {
    const [sale] = await db.select().from(s.sales).where(eq(s.sales.id, saleId));
    return sale;
  }
  /** Rascunho vindo de proposta aceita (negociação criada junto). Devolve venda, proposta e negociação. */
  async function proposalDraft() {
    const ctx = { userId: seed.ownerId, companyId: seed.companyId };
    const created = await asCompany(seed.companyId, seed.ownerId, () => proposals.create(ctx, createProposalSchema.parse({ customerId: customer.id, createOpportunity: true,
      items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00' }] }), randomUUID()));
    const proposalId = String(created.proposalId);
    const [issued] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    await asCompany(seed.companyId, seed.ownerId, () => proposals.transition(ctx, proposalId, 'accept', { expectedVersion: issued.version }, randomUUID()));
    const [accepted] = await db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    const converted = await asCompany(seed.companyId, seed.ownerId, async () => proposals.convert(ctx, proposalId, { expectedVersion: accepted.version }, randomUUID(), await actor()));
    const saleId = String(converted.saleId);
    const sale = await row(saleId);
    await db.update(s.sales).set({ soldOn: '2030-01-10' }).where(eq(s.sales.id, saleId));
    await db.insert(s.saleInstallments).values({ companyId: seed.companyId, saleId, number: 1, paymentMethod: 'PIX', amount: sale.totalAmount, dueOn: '2030-02-10' });
    if (!accepted.opportunityId) throw new Error('A proposta de teste não tem negociação');
    return { saleId, proposalId, opportunityId: accepted.opportunityId };
  }
  /** Contexto de execução do Nero com conversa, execução e evento reais (FKs de assistant_actions). */
  async function neroContext(userId = seed.ownerId): Promise<ExecutionContext> {
    const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId, senderId: randomUUID() }).returning();
    const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId: connection.id, providerMessageId: randomUUID(), senderId: link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'teste', payload: {} }).returning();
    const [run] = await db.insert(s.assistantRuns).values({ inboxEventId: event.id, linkId: link.id, companyId: seed.companyId, userId, model: 'test' }).returning();
    const [conversation] = await db.insert(s.neroConversations).values({ linkId: link.id, userId }).returning();
    const ctx = await loadExecutionContext(adminContextDatabaseOf(db).db, { channel: 'WHATSAPP', userId, companyId: seed.companyId, companyLinkId: randomUUID(), companyName: 'Empresa de teste',
      linkId: link.id, conversationId: conversation.id, runId: run.id });
    if (!ctx) throw new Error('Contexto do Nero indisponível');
    return ctx;
  }
  async function request(method: 'PATCH' | 'POST' | 'GET', url: string, payload: object | undefined, userId = seed.ownerId) {
    const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
    return app.inject({ method, url, payload, headers: { authorization: `Bearer ${accessToken}`, 'x-company-id': seed.companyId } });
  }
  function nero() {
    const databaseService = app.get(DatabaseService);
    const registry = createToolRegistry(databaseService, {
      customers: app.get(CustomersService), services: app.get(ServicesService), sales, payments: app.get(SalesPaymentsService),
      finance: app.get(FinanceReadService), reports: app.get(ReportsReadService), financeDates: dates,
      pdfs: app.get(ReportsPdfService), delivery: new NeroDocumentDelivery(databaseService, new OfflineMeta(), new WahaPdfStagingService(databaseService)),
      media: new ReceivedMediaService(databaseService, new OfflineMedia(), app.get(FilesService)),
      leads: app.get(LeadsService), opportunities: app.get(OpportunitiesService), meetings: app.get(MeetingsService),
      leadCapture: app.get(LeadCaptureService), reminders: app.get(MeetingReminderService),
      companies: app.get(CompaniesService), certificates: app.get(CertificateService), readiness: app.get(NfseReadinessService), fiscal: app.get(FiscalService), users: app.get(UsersService),
      proposals: app.get(ProposalsService), proposalReads: app.get(ProposalReadService), proposalDocuments: app.get(ProposalDocumentService), forms: app.get(FormsService),
    xmlExports: app.get(NfseXmlExportService), accountantXml: app.get(AccountantXmlDeliveryService), conversations: new ConversationService(databaseService),
    issuance: app.get(NfseIssuanceService), nfseActions: app.get(NfseDocumentActionsService),
    });
    return { registry, actions: new ActionService(databaseService, registry) };
  }
  // Os testes chamam o domínio direto: como o titular na empresa de teste, como faria a rota HTTP (Spec RLS 00, R23). O registro do Nero usa os serviços reais.
  const scope = companyContext(seed.companyId, seed.ownerId);
  return { db, app, seed, sales: withContext(sales, scope), dates, proposals: withContext(proposals, scope), customer, service, actor, member, input, draft, confirmed, row, proposalDraft, neroContext, nero, request,
    async close() { try { await app.close(); } finally { await database.drop(); } } };
}
