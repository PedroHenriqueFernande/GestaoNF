// backend/src/assistant/tools/index.ts
import type { DatabaseService } from '../../database/database.module.js';
import type { CustomersService } from '../../customers/customers.service.js';
import type { FinanceDatesService } from '../../finance/finance-dates.service.js';
import type { FinanceReadService } from '../../finance/finance-read.service.js';
import type { ReportsPdfService } from '../../reports/reports-pdf.service.js';
import type { ReportsReadService } from '../../reports/reports-read.service.js';
import type { SalesPaymentsService } from '../../sales/sales-payments.service.js';
import type { SalesService } from '../../sales/sales.service.js';
import type { ServicesService } from '../../services/services.service.js';
import type { NeroDocumentDelivery } from '../documents/document-delivery.js';
import type { ReceivedMediaService } from '../media/received-media.service.js';
import { attachFilesOperation } from './attachment-operations.js';
import { createCustomerSearchTool, createServiceSearchTool } from './catalog-tools.js';
import { createCustomerOperation, updateCustomerOperation } from './customer-operations.js';
import { datesOperation } from './date-operations.js';
import { createReportPdfTool } from './document-tools.js';
import { createReceivablesTool } from './finance-tools.js';
import { cancelSaleOperation, receiptOperation, reverseOperation } from './payment-operations.js';
import { confirmSaleOperation, createDraftOperation, discardDraftOperation } from './sale-draft-operations.js';
import { editSaleOperation } from './sale-edit-operation.js';
import { createSaleOperation } from './sale-operations.js';
import { createServiceOperation, updateServiceOperation } from './service-operations.js';
import { ToolRegistry } from './registry.js';
import { createReportTool } from './report-tools.js';
import { createSaleDetailTool, createSalesListTool } from './sales-tools.js';
import { newTopicTool, switchCompanyTool } from './session-tools.js';

export type ReadServices = { customers: CustomersService; services: ServicesService; sales: SalesService; payments: SalesPaymentsService; finance: FinanceReadService; reports: ReportsReadService; financeDates: FinanceDatesService; pdfs: ReportsPdfService; delivery: NeroDocumentDelivery; media: ReceivedMediaService };

/** Registro padrão. Fases seguintes acrescentam operações WRITE aqui. */
export function createToolRegistry(database: DatabaseService, readers: ReadServices) {
  return new ToolRegistry()
    .registerRead(createCustomerSearchTool(readers.customers))
    .registerRead(createServiceSearchTool(readers.services))
    .registerRead(createSalesListTool(database.db, readers.sales))
    .registerRead(createSaleDetailTool(database.db, readers.sales))
    .registerRead(createReceivablesTool(readers.finance))
    .registerRead(createReportTool(readers.reports))
    .registerRead(createReportPdfTool(readers.reports, readers.pdfs, readers.delivery))
    .registerRead(switchCompanyTool)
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
    .registerWrite(datesOperation(readers.financeDates));
}
