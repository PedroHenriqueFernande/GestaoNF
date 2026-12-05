import { z } from 'zod';
import { financeFiltersSchema } from './finance.schemas.js';
import { scopeQueryFields } from '../auth/company-scope.guard.js';

const civilDate = z.iso.date().refine((date) => !date.startsWith('0000-'));

const filters = {
  ...financeFiltersSchema.shape,
  dateFrom: civilDate.optional(),
  dateTo: civilDate.optional(),
  customerId: z.uuid().transform((id) => id.toLowerCase()).optional(),
  dateBasis: z.enum(['POSTED', 'DUE', 'RECEIPT']).default('POSTED'),
  type: z.enum(['ALL', 'REVENUE', 'EXPENSE']).default('ALL'),
};

const orderedDates = ({ dateFrom, dateTo }: { dateFrom?: string; dateTo?: string }) => !dateFrom || !dateTo || dateFrom <= dateTo;
const dateError = { message: 'A data inicial deve ser anterior à data final', path: ['dateTo'] };

export const financeLedgerFiltersSchema = z.strictObject(filters).refine(orderedDates, dateError);
export const financeLedgerListSchema = z.strictObject({
  ...filters,
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(512).optional(),
}).refine(orderedDates, dateError);
export const financeLedgerOverviewFiltersSchema = z.strictObject({ ...filters, ...scopeQueryFields }).refine(orderedDates, dateError);
export const financeLedgerOverviewListSchema = z.strictObject({
  ...filters, ...scopeQueryFields,
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(512).optional(),
}).refine(orderedDates, dateError);

export const financeLedgerCursorSchema = z.strictObject({
  at: z.iso.datetime({ precision: 6 }).refine((date) => !date.startsWith('0000-')),
  kind: z.enum(['SALE', 'MANUAL']),
  id: z.uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const financeLedgerOverviewCursorSchema = financeLedgerCursorSchema.extend({ companyId: z.uuid() });

export type FinanceLedgerFilters = z.output<typeof financeLedgerFiltersSchema>;
export type FinanceLedgerListInput = z.output<typeof financeLedgerListSchema>;
export type FinanceLedgerCursor = z.output<typeof financeLedgerCursorSchema>;
