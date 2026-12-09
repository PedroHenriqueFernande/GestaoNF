// backend/src/assistant/tools/index.ts
import type { DatabaseService } from '../../database/database.module.js';
import type { FormsService } from '../../crm/forms.service.js';
import type { LeadCaptureService } from '../../crm/lead-capture.service.js';
import type { LeadsService } from '../../crm/leads.service.js';
import type { MeetingReminderService } from '../../crm/meeting-reminder.service.js';
import type { MeetingsService } from '../../crm/meetings.service.js';
import type { OpportunitiesService } from '../../crm/opportunities.service.js';
import type { ProposalDocumentService } from '../../crm/proposal-document.service.js';
import type { ProposalReadService } from '../../crm/proposal-read.service.js';
import type { ProposalsService } from '../../crm/proposals.service.js';
import type { CompaniesService } from '../../companies/companies.service.js';
import type { CustomersService } from '../../customers/customers.service.js';
import type { AccountantXmlDeliveryService } from '../../fiscal/accountant-xml-delivery.service.js';
import type { NfseXmlExportService } from '../../fiscal/nfse-xml-export.service.js';
import type { ConversationService } from '../conversation.service.js';
import type { CertificateService } from '../../fiscal/certificate.service.js';
import type { FiscalService } from '../../fiscal/fiscal.service.js';
import type { NfseReadinessService } from '../../fiscal/nfse-readiness.service.js';
import type { NfseIssuanceService } from '../../fiscal/nfse-issuance.service.js';
import type { NfseDocumentActionsService } from '../../fiscal/nfse-document-actions.service.js';
import type { FinanceDatesService } from '../../finance/finance-dates.service.js';
import type { FinanceReadService } from '../../finance/finance-read.service.js';
import type { ReportsPdfService } from '../../reports/reports-pdf.service.js';
import type { ReportsReadService } from '../../reports/reports-read.service.js';
import type { SalesPaymentsService } from '../../sales/sales-payments.service.js';
import type { SalesService } from '../../sales/sales.service.js';
import type { ServicesService } from '../../services/services.service.js';
import type { UsersService } from '../../users/users.service.js';
import type { NeroDocumentDelivery } from '../documents/document-delivery.js';
import type { ReceivedMediaService } from '../media/received-media.service.js';
import { attachFilesOperation } from './attachment-operations.js';
import { createCompanyTool } from './company-tools.js';
import { createCustomerSearchTool, createServiceSearchTool } from './catalog-tools.js';
import { createAgendaTool, createLeadSearchTool, createResponsiblesTool } from './crm-read-tools.js';
import { createCustomerOperation, updateCustomerOperation } from './customer-operations.js';
import { createLeadOperation } from './lead-operations.js';
import { cancelMeetingOperation, createMeetingOperation, meetingOutcomeOperation, rescheduleMeetingOperation } from './meeting-operations.js';
import { datesOperation } from './date-operations.js';
import { createReportPdfTool } from './document-tools.js';
import { accountingEmailOperation } from './company-operations.js';
import { createNfseFileTool } from './nfse-tools.js';
import { createXmlWhatsappTool, sendXmlToAccountantOperation } from './xml-tools.js';
import { createFormEntriesTool, createFormListTool } from './form-tools.js';
import { createSeriesTool, createTaxProfilesTool } from './fiscal-tools.js';
import { createReceivablesTool } from './finance-tools.js';
import { acceptProposalOperation, convertProposalOperation, createProposalOperation, declineProposalOperation } from './proposal-operations.js';
import { createProposalDetailTool, createProposalPdfTool, createProposalSearchTool } from './proposal-read-tools.js';
import { cancelSaleOperation, receiptOperation, reverseOperation } from './payment-operations.js';
import { confirmSaleOperation, createDraftOperation, discardDraftOperation } from './sale-draft-operations.js';
import { editSaleOperation } from './sale-edit-operation.js';
import { createSaleOperation } from './sale-operations.js';
import { createServiceOperation, updateServiceOperation } from './service-operations.js';
import { ToolRegistry } from './registry.js';
import { createReportTool } from './report-tools.js';
import { createSaleDetailTool, createSalesListTool } from './sales-tools.js';
import { newTopicTool } from './session-tools.js';
import { cancelNfseOperation, correctNfseOperation, emitNfseOperation } from './nfse-operations.js';
import { removeMemberOperation, resendInvitationOperation, revokeInvitationOperation } from './user-operations.js';
import { createUsersTool } from './user-tools.js';

export type ReadServices = { customers: CustomersService; services: ServicesService; sales: SalesService; payments: SalesPaymentsService; finance: FinanceReadService; reports: ReportsReadService; financeDates: FinanceDatesService; pdfs: ReportsPdfService; delivery: NeroDocumentDelivery; media: ReceivedMediaService;
  leads: LeadsService; opportunities: OpportunitiesService; meetings: MeetingsService; leadCapture: LeadCaptureService; reminders: MeetingReminderService;
  companies: CompaniesService; certificates: CertificateService; readiness: NfseReadinessService; fiscal: FiscalService;
  users: UsersService;
  proposals: ProposalsService; proposalReads: ProposalReadService; proposalDocuments: ProposalDocumentService; forms: FormsService;
  xmlExports: NfseXmlExportService; accountantXml: AccountantXmlDeliveryService; conversations: ConversationService;
  /** Serviços fiscais do núcleo (Spec Nero NFS-e D13): o Nero chama os mesmos núcleos que o site. */
  issuance: NfseIssuanceService;
  nfseActions: NfseDocumentActionsService;
};

/** Registro padrão. Fases seguintes acrescentam operações WRITE aqui. */
export function createToolRegistry(database: DatabaseService, readers: ReadServices) {
  return new ToolRegistry()
    .registerRead(createCustomerSearchTool(readers.customers))
    .registerRead(createServiceSearchTool(readers.services))
    .registerRead(createLeadSearchTool(readers.leads, readers.opportunities))
    .registerRead(createAgendaTool(database.db, readers.meetings))
    .registerRead(createResponsiblesTool(readers.meetings))
    .registerRead(createSalesListTool(database.db, readers.sales))
    .registerRead(createSaleDetailTool(database.db, readers.sales, readers.issuance))
    .registerRead(createReceivablesTool(readers.finance))
    .registerRead(createReportTool(readers.reports))
    .registerRead(createReportPdfTool(readers.reports, readers.pdfs, readers.delivery))
    .registerRead(createCompanyTool(readers.companies, readers.certificates, readers.readiness))
    .registerRead(createSeriesTool(readers.fiscal, readers.companies))
    .registerRead(createTaxProfilesTool(readers.fiscal, readers.companies))
    .registerRead(createXmlWhatsappTool(readers.xmlExports, readers.delivery))
    .registerRead(createNfseFileTool(database, readers.delivery))
    .registerRead(createUsersTool(readers.users))
    .registerRead(createProposalSearchTool(readers.proposalReads))
    .registerRead(createProposalDetailTool(database.db, readers.proposals))
    .registerRead(createProposalPdfTool(readers.proposals, readers.proposalDocuments, readers.delivery))
    .registerRead(createFormListTool(readers.forms))
    .registerRead(createFormEntriesTool(readers.leads))
    .registerRead(newTopicTool)
    .registerWrite(createCustomerOperation(readers.customers))
    .registerWrite(updateCustomerOperation(readers.customers))
    .registerWrite(createServiceOperation(readers.services))
    .registerWrite(updateServiceOperation(readers.services))
    .registerWrite(createSaleOperation(readers.sales))
    .registerWrite(createDraftOperation(readers.sales))
    .registerWrite(confirmSaleOperation(readers.sales))
    .registerWrite(discardDraftOperation(readers.sales))
    .registerWrite(editSaleOperation(readers.sales))
    .registerWrite(attachFilesOperation(readers.sales, readers.media))
    .registerWrite(receiptOperation(readers.payments))
    .registerWrite(reverseOperation(readers.payments))
    .registerWrite(cancelSaleOperation(readers.sales))
    .registerWrite(emitNfseOperation(readers.issuance))
    .registerWrite(correctNfseOperation(readers.nfseActions))
    .registerWrite(cancelNfseOperation(readers.nfseActions))
    .registerWrite(datesOperation(readers.financeDates))
    .registerWrite(createLeadOperation(readers.leads, readers.leadCapture))
    .registerWrite(createMeetingOperation(readers.meetings, readers.reminders))
    .registerWrite(rescheduleMeetingOperation(readers.meetings))
    .registerWrite(cancelMeetingOperation(readers.meetings))
    .registerWrite(meetingOutcomeOperation(readers.meetings))
    .registerWrite(revokeInvitationOperation(readers.users))
    .registerWrite(resendInvitationOperation(readers.users))
    .registerWrite(removeMemberOperation(readers.users))
    .registerWrite(createProposalOperation(readers.proposals, readers.proposalReads))
    .registerWrite(acceptProposalOperation(readers.proposals))
    .registerWrite(declineProposalOperation(readers.proposals))
    .registerWrite(convertProposalOperation(readers.proposals))
    .registerWrite(sendXmlToAccountantOperation(readers.accountantXml))
    .registerWrite(accountingEmailOperation(readers.companies, readers.conversations));
}
