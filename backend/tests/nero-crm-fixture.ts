// backend/tests/nero-crm-fixture.ts
// Ambiente de teste do Nero CRM: banco isolado, módulos reais, contexto de execução, registro e ações.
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
import { and, asc, eq, isNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import * as s from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import { adminContextDatabaseOf, appDatabaseOf, createContext, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { asCompany } from './rls/context-kit.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { SalesService } from '../src/sales/sales.service.js';
import { SalesPaymentsService } from '../src/sales/sales-payments.service.js';
import { FinanceModule } from '../src/finance/finance.module.js';
import { FinanceDatesService } from '../src/finance/finance-dates.service.js';
import { FinanceReadService } from '../src/finance/finance-read.service.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { FormsService } from '../src/crm/forms.service.js';
import { FormSubmissionService } from '../src/crm/form-submission.service.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { LeadsService } from '../src/crm/leads.service.js';
import { MeetingReminderService } from '../src/crm/meeting-reminder.service.js';
import { MeetingsService } from '../src/crm/meetings.service.js';
import { OpportunitiesService } from '../src/crm/opportunities.service.js';
import { ProposalDocumentService } from '../src/crm/proposal-document.service.js';
import { ProposalReadService } from '../src/crm/proposal-read.service.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { createFormSchema } from '../src/crm/form.schemas.js';
import { createProposalSchema } from '../src/crm/proposal.schemas.js';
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
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { loadExecutionContext, type ExecutionContext } from '../src/assistant/execution-context.js';
import { MetaCloudClient } from '../src/whatsapp/meta-cloud.client.js';
import { WhatsAppMediaService } from '../src/whatsapp/whatsapp-media.service.js';
import { seedExemptPlan } from './helpers/billing-seed.js';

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
  const proposals = app.get(ProposalsService), forms = app.get(FormsService), submissions = app.get(FormSubmissionService);
  const FORM_FIELDS = [{ id: 'name', system: true, label: 'Nome' }, { id: 'phone', system: true, label: 'Telefone' }, { id: 'email', system: true, label: 'E-mail' }];

  const member = (permissions: PermissionKey[]) => seedMember(db, seed, 'COLLABORATOR', permissions);
  /** Helpers de domínio rodam como o titular na empresa alvo, como faria a rota HTTP (Spec RLS 00, R23). */
  const inCompany = <T>(companyId: string | undefined, fn: () => PromiseLike<T>) => asCompany(companyId ?? seed.companyId, seed.ownerId, fn);
  /** Outra empresa da mesma conta, com o titular como membro. */
  async function secondCompany(tradeName = 'Segunda empresa') {
    const [company] = await db.insert(s.companies).values({ accountId: seed.accountId, tradeName }).returning();
    await db.insert(s.companyUsers).values({ companyId: company.id, userId: seed.ownerId, role: 'OWNER' });
    await seedExemptPlan(db, { accountId: seed.accountId, companyId: company.id, ownerId: seed.ownerId });
    return company.id;
  }
  /** Lead real pelo domínio de captação (cria contato, entrada e negociação). */
  async function lead(name: string, options: { phone?: string; email?: string; companyId?: string; serviceId?: string } = {}) {
    return inCompany(options.companyId, () => leadCapture.create({ userId: seed.ownerId, companyId: options.companyId ?? seed.companyId },
      createLeadSchema.parse({ lead: { name, phone: options.phone, email: options.email }, interest: { primaryServiceId: options.serviceId ?? null } }), randomUUID()));
  }
  /** Reunião real pelo domínio (aceita conflito; sem lembretes). Horários com offset, ex.: 2030-01-15T10:00:00-03:00. */
  async function meeting(contactId: string, startsAt: string, endsAt: string, options: { opportunityId?: string | null; assignedUserId?: string; companyId?: string } = {}) {
    const created = await inCompany(options.companyId, () => meetings.create({ userId: seed.ownerId, companyId: options.companyId ?? seed.companyId }, createMeetingSchema.parse({
      contactId, opportunityId: options.opportunityId ?? null, assignedUserId: options.assignedUserId, startsAt, endsAt, reminderMinutes: [], allowConflict: true,
    }), randomUUID()));
    return String(created.meetingId);
  }
  /** Contexto de execução do Nero com vínculo, evento, execução e conversa reais (FKs de assistant_actions). */
  async function neroContext(options: { userId?: string; companyId?: string; today?: string } = {}): Promise<ExecutionContext> {
    const userId = options.userId ?? seed.ownerId, companyId = options.companyId ?? seed.companyId;
    const [link] = await db.insert(s.whatsappLinks).values({ connectionId: connection.id, userId, senderId: randomUUID() }).returning();
    const [event] = await db.insert(s.whatsappInboxEvents).values({ connectionId: connection.id, providerMessageId: randomUUID(), senderId: link.senderId, eventType: 'MESSAGE', messageType: 'text', messageText: 'teste', payload: {} }).returning();
    const [run] = await db.insert(s.assistantRuns).values({ inboxEventId: event.id, linkId: link.id, companyId, userId, model: 'test' }).returning();
    const [conversation] = await db.insert(s.neroConversations).values({ linkId: link.id, userId }).returning();
    const ctx = await loadExecutionContext(adminContextDatabaseOf(db).db, { channel: 'WHATSAPP', userId, companyId, companyLinkId: randomUUID(), companyName: 'Empresa de teste',
      linkId: link.id, conversationId: conversation.id, runId: run.id });
    if (!ctx) throw new Error('Contexto do Nero indisponível');
    return options.today ? { ...ctx, today: options.today } : ctx;
  }

  const owner = (companyId = seed.companyId) => ({ userId: seed.ownerId, companyId });
  async function proposalVersion(id: string) {
    const [row] = await db.select({ version: s.crmProposals.version }).from(s.crmProposals).where(eq(s.crmProposals.id, id));
    return row.version;
  }
  /** Proposta emitida (SENT) pelo domínio, para a negociação. Itens padrão: 1 × serviço da fixture pelo preço do catálogo. */
  async function proposal(opportunityId: string, options: { companyId?: string; items?: Record<string, unknown>[] } = {}) {
    const created = await inCompany(options.companyId, () => proposals.create(owner(options.companyId), createProposalSchema.parse({ opportunityId,
      items: options.items ?? [{ serviceId: service.id, quantity: '1.0000', unitPrice: '1000.00' }] }), randomUUID()));
    return String(created.proposalId);
  }
  async function acceptedProposal(opportunityId: string, options: { companyId?: string; items?: Record<string, unknown>[] } = {}) {
    const id = await proposal(opportunityId, options);
    await inCompany(options.companyId, async () => proposals.transition(owner(options.companyId), id, 'accept', { expectedVersion: await proposalVersion(id) }, randomUUID()));
    return id;
  }
  /** Rascunho de pedido convertido pelo domínio (caminho do site). */
  async function convertedProposal(opportunityId: string) {
    const id = await acceptedProposal(opportunityId);
    const actor = await resolveActor(appDatabaseOf(db).db, seed.ownerId, seed.companyId);
    if (!actor) throw new Error('Titular sem acesso à empresa de teste');
    const converted = await inCompany(undefined, async () => proposals.convert(owner(), id, { expectedVersion: await proposalVersion(id) }, randomUUID(), actor));
    return { proposalId: id, saleId: String(converted.saleId), orderCode: String(converted.orderCode) };
  }
  /** Configura outra etapa do mesmo funil como etapa de proposta enviada (cria uma se o funil só tiver a de entrada); devolve a etapa. */
  async function configureSentStage(opportunityId: string) {
    const [deal] = await db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, opportunityId));
    const stages = await db.select().from(s.crmPipelineStages)
      .where(and(eq(s.crmPipelineStages.pipelineId, deal.pipelineId), isNull(s.crmPipelineStages.archivedAt))).orderBy(asc(s.crmPipelineStages.position));
    const other = stages.find((row) => row.id !== deal.stageId);
    const stage = other ?? (await db.insert(s.crmPipelineStages)
      .values({ companyId: deal.companyId, pipelineId: deal.pipelineId, name: 'Proposta enviada', position: Math.max(...stages.map((row) => row.position)) + 1 }).returning())[0];
    await db.insert(s.crmSettings).values({ companyId: deal.companyId, proposalSentStageId: stage.id })
      .onConflictDoUpdate({ target: s.crmSettings.companyId, set: { proposalSentStageId: stage.id } });
    return stage;
  }
  async function clearSentStage(companyId = seed.companyId) {
    await db.update(s.crmSettings).set({ proposalSentStageId: null }).where(eq(s.crmSettings.companyId, companyId));
  }
  /** Formulário real (campos fixos, mais `extraFields`). `status: 'INACTIVE'` desativa direto no banco. */
  async function form(name: string, options: { companyId?: string; status?: 'ACTIVE' | 'INACTIVE'; extraFields?: Record<string, unknown>[] } = {}) {
    const created = await inCompany(options.companyId, () => forms.create(owner(options.companyId), createFormSchema.parse({ name, fields: [...FORM_FIELDS, ...(options.extraFields ?? [])] }), randomUUID()));
    if (options.status === 'INACTIVE') await db.update(s.crmForms).set({ status: 'INACTIVE' }).where(eq(s.crmForms.id, String(created.id)));
    return { id: String(created.id), slug: String(created.slug) };
  }
  /** Envio público do formulário (cria lead e entrada FORM). `n` diferencia nome, telefone e e-mail. */
  async function submitForm(slug: string, n: number, extra: Record<string, unknown> = {}) {
    const definition = await submissions.view(slug);
    return submissions.submit(slug, { formVersion: definition.version, consent: true, consentVersion: definition.consentVersion,
      answers: { name: `Pessoa ${n}`, phone: `119${String(70000000 + n)}`, email: `pessoa${n}@example.test`, ...extra } }, randomUUID(), `192.0.2.${n % 250}`);
  }
  function nero(options: { delivery?: NeroDocumentDelivery } = {}) {
    const databaseService = app.get(DatabaseService);
    const registry = createToolRegistry(databaseService, {
      customers: app.get(CustomersService), services: app.get(ServicesService), sales: app.get(SalesService), payments: app.get(SalesPaymentsService),
      finance: app.get(FinanceReadService), reports: app.get(ReportsReadService), financeDates: app.get(FinanceDatesService),
      pdfs: app.get(ReportsPdfService), delivery: options.delivery ?? new NeroDocumentDelivery(databaseService, new OfflineMeta(), new WahaPdfStagingService(databaseService)),
      media: new ReceivedMediaService(databaseService, new OfflineMedia(), app.get(FilesService)),
      leads: app.get(LeadsService), opportunities: app.get(OpportunitiesService), meetings, leadCapture, reminders: app.get(MeetingReminderService),
      companies: app.get(CompaniesService), certificates: app.get(CertificateService), readiness: app.get(NfseReadinessService), fiscal: app.get(FiscalService), users: app.get(UsersService),
      proposals, proposalReads: app.get(ProposalReadService), proposalDocuments: app.get(ProposalDocumentService), forms,
    xmlExports: app.get(NfseXmlExportService), accountantXml: app.get(AccountantXmlDeliveryService), conversations: new ConversationService(databaseService),
    issuance: app.get(NfseIssuanceService), nfseActions: app.get(NfseDocumentActionsService),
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
    proposal, acceptedProposal, convertedProposal, proposalVersion, configureSentStage, clearSentStage, form, submitForm,
    async close() { try { await app.close(); } finally { await database.drop(); } } };
}
