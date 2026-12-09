import { Module } from '@nestjs/common';
import { CompaniesModule } from '../companies/companies.module.js';
import { CompaniesService } from '../companies/companies.service.js';
import { CertificateService } from '../fiscal/certificate.service.js';
import { FiscalModule } from '../fiscal/fiscal.module.js';
import { FiscalService } from '../fiscal/fiscal.service.js';
import { NfseReadinessService } from '../fiscal/nfse-readiness.service.js';
import { NfseIssuanceService } from '../fiscal/nfse-issuance.service.js';
import { NfseDocumentActionsService } from '../fiscal/nfse-document-actions.service.js';
import { AccountantXmlDeliveryService } from '../fiscal/accountant-xml-delivery.service.js';
import { NfseXmlExportService } from '../fiscal/nfse-xml-export.service.js';
import { CustomersModule } from '../customers/customers.module.js';
import { CustomersService } from '../customers/customers.service.js';
import { DatabaseService } from '../database/database.module.js';
import { FilesModule } from '../files/files.module.js';
import { FinanceDatesService } from '../finance/finance-dates.service.js';
import { FinanceModule } from '../finance/finance.module.js';
import { FinanceReadService } from '../finance/finance-read.service.js';
import { ReportsModule } from '../reports/reports.module.js';
import { ReportsPdfService } from '../reports/reports-pdf.service.js';
import { ReportsReadService } from '../reports/reports-read.service.js';
import { SalesModule } from '../sales/sales.module.js';
import { SalesPaymentsService } from '../sales/sales-payments.service.js';
import { SalesService } from '../sales/sales.service.js';
import { ServicesModule } from '../services/services.module.js';
import { ServicesService } from '../services/services.service.js';
import { UsersModule } from '../users/users.module.js';
import { UsersService } from '../users/users.service.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { ActionService } from './actions/action.service.js';
import { DecisionClassifier } from './actions/decision-classifier.js';
import { AgentOrchestrator } from './agent-orchestrator.service.js';
import { AudioTranscriptionService } from './audio/audio-transcription.service.js';
import { NERO_TRANSCRIBER, OpenAITranscriber } from './audio/transcriber.js';
import { ConversationService } from './conversation.service.js';
import { NeroDocumentDelivery } from './documents/document-delivery.js';
import { ReceivedMediaService } from './media/received-media.service.js';
import { CrmModule } from '../crm/crm.module.js';
import { FormsService } from '../crm/forms.service.js';
import { LeadCaptureService } from '../crm/lead-capture.service.js';
import { LeadsService } from '../crm/leads.service.js';
import { MeetingReminderService } from '../crm/meeting-reminder.service.js';
import { MeetingsService } from '../crm/meetings.service.js';
import { OpportunitiesService } from '../crm/opportunities.service.js';
import { ProposalDocumentService } from '../crm/proposal-document.service.js';
import { ProposalReadService } from '../crm/proposal-read.service.js';
import { ProposalsService } from '../crm/proposals.service.js';
import { NERO_MODEL, OpenAINeroModel } from './model/nero-model.js';
import { NeroRetentionService } from './nero-retention.service.js';
import { NeroNfseFollowupService } from './fiscal/nfse-followup.service.js';
import { NiloService } from './nilo.service.js';
import { createToolRegistry } from './tools/index.js';
import { ToolRegistry } from './tools/registry.js';

@Module({
  imports: [WhatsAppModule, CustomersModule, ServicesModule, SalesModule, FinanceModule, ReportsModule, FilesModule, CrmModule, CompaniesModule, FiscalModule, UsersModule],
  providers: [
    {
      provide: ToolRegistry,
      useFactory: (database: DatabaseService, customers: CustomersService, services: ServicesService, sales: SalesService, payments: SalesPaymentsService, finance: FinanceReadService, reports: ReportsReadService, financeDates: FinanceDatesService, pdfs: ReportsPdfService, delivery: NeroDocumentDelivery, media: ReceivedMediaService,
        leads: LeadsService, opportunities: OpportunitiesService, meetings: MeetingsService, leadCapture: LeadCaptureService, reminders: MeetingReminderService,
        companies: CompaniesService, certificates: CertificateService, readiness: NfseReadinessService, fiscal: FiscalService, users: UsersService,
        proposals: ProposalsService, proposalReads: ProposalReadService, proposalDocuments: ProposalDocumentService, forms: FormsService,
        xmlExports: NfseXmlExportService, accountantXml: AccountantXmlDeliveryService, conversations: ConversationService,
        issuance: NfseIssuanceService, nfseActions: NfseDocumentActionsService) =>
        createToolRegistry(database, { customers, services, sales, payments, finance, reports, financeDates, pdfs, delivery, media, leads, opportunities, meetings, leadCapture, reminders, companies, certificates, readiness, fiscal, users, proposals, proposalReads, proposalDocuments, forms, xmlExports, accountantXml, conversations, issuance, nfseActions }),
      inject: [DatabaseService, CustomersService, ServicesService, SalesService, SalesPaymentsService, FinanceReadService, ReportsReadService, FinanceDatesService, ReportsPdfService, NeroDocumentDelivery, ReceivedMediaService,
        LeadsService, OpportunitiesService, MeetingsService, LeadCaptureService, MeetingReminderService,
        CompaniesService, CertificateService, NfseReadinessService, FiscalService, UsersService,
        ProposalsService, ProposalReadService, ProposalDocumentService, FormsService,
        NfseXmlExportService, AccountantXmlDeliveryService, ConversationService,
        NfseIssuanceService, NfseDocumentActionsService],
    },
    { provide: NERO_MODEL, useFactory: () => new OpenAINeroModel() },
    { provide: NERO_TRANSCRIBER, useFactory: () => new OpenAITranscriber() },
    AudioTranscriptionService,
    NeroDocumentDelivery,
    ReceivedMediaService,
    ConversationService, NeroRetentionService, NeroNfseFollowupService, ActionService, DecisionClassifier, AgentOrchestrator, NiloService,
  ],
  exports: [NiloService, ConversationService, NeroRetentionService, NeroNfseFollowupService],
})
export class AssistantModule {}
