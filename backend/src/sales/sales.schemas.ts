import { z } from 'zod';
import { MAX_SALE_ATTACHMENTS } from '../files/files.config.js';

const date = z.iso.date();
const money = z.string().regex(/^(?:0|[1-9]\d{0,12})\.\d{2}$/, 'Use valor com duas casas decimais');
const positiveMoney = money.refine((value) => value !== '0.00', 'O valor deve ser maior que zero');
const quantity = z.string().regex(/^(?:0|[1-9]\d{0,10})\.\d{4}$/).refine((value) => value !== '0.0000');
const method = z.enum(['PIX', 'CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BOLETO', 'TRANSFER', 'OTHER']);
const optionalText = (max: number) => z.string().trim().min(1).max(max).nullable().optional();

const item = z.strictObject({
  serviceId: z.uuid(),
  taxProfileId: z.uuid().nullable().optional(),
  quantity,
  unitPrice: money,
  discountAmount: money.default('0.00'),
  description: optionalText(2000),
  performedOn: date.nullable().optional(),
  // Retenção de INSS do item (Spec Anexo IV RN13, RN14): ausente preserva; o valor retido é sempre calculado no servidor.
  inssRatePercent: z.string().regex(/^(?:0|[1-9]\d?)(?:\.\d{1,4})?$/, 'Use o percentual de INSS com até 4 casas decimais.')
    .refine((value) => Number(value) <= 11, 'O percentual de INSS vai de 0 a 11.').nullable().optional(),
  inssMaterialsAmount: money.optional(),
  inssEquipmentAmount: money.optional(),
  inssHospitalCleaning: z.boolean().optional(),
  inssContractItemized: z.boolean().optional(),
});

const installmentFields = {
  paymentMethod: method,
  amount: positiveMoney,
};
const installment = z.union([
  z.strictObject({ ...installmentFields, dueOn: date }),
  z.strictObject({ ...installmentFields, receivedOn: date }),
]);

const saleFields = {
  customerId: z.uuid(),
  fiscalSeriesId: z.uuid().nullable().optional(),
  soldOn: date.nullable().optional(),
  workOrderNumber: optionalText(40),
  notes: optionalText(2000),
  attachmentIds: z.array(z.uuid()).max(MAX_SALE_ATTACHMENTS).refine(ids => new Set(ids).size === ids.length, 'Anexos repetidos').optional(),
  items: z.array(item).max(100).default([]),
  installments: z.array(installment).max(100).default([]),
};

export const createSaleSchema = z.strictObject(saleFields);
export const updateSaleSchema = z.strictObject({ ...saleFields, expectedVersion: z.number().int().positive() });
const confirmedInstallment = z.union([
  z.strictObject({ ...installmentFields, id: z.uuid().optional(), dueOn: date }),
  z.strictObject({ ...installmentFields, id: z.uuid().optional(), receivedOn: date }),
]);
export const updateConfirmedSaleSchema = z.strictObject({
  ...saleFields,
  soldOn: date,
  items: z.array(item.extend({ id: z.uuid().optional() })).min(1).max(100),
  installments: z.array(confirmedInstallment).min(1).max(100),
  expectedVersion: z.number().int().positive(),
});
export const initialReceiptSchema = z.strictObject({
  installmentId: z.uuid(),
  amount: positiveMoney,
  paymentMethod: method,
  receivedOn: date,
});
export const confirmSaleSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  initialReceipts: z.array(initialReceiptSchema).max(100).default([]),
});
export const cancelSaleSchema = z.strictObject({ expectedVersion: z.number().int().positive(), reason: z.string().trim().min(3).max(500) });
export const discardSaleSchema = z.strictObject({ expectedVersion: z.number().int().positive() });
export const receiptSchema = z.strictObject({ amount: positiveMoney, paymentMethod: method, receivedOn: date, reference: optionalText(100) });
export const reverseReceiptSchema = z.strictObject({ reason: z.string().trim().min(3).max(100) });
export const listSalesSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(['DRAFT', 'CONFIRMED', 'CANCELED', 'ALL']).default('ALL'),
  search: z.string().trim().min(1).max(100).optional(),
  customerId: z.uuid().optional(),
  from: date.optional(),
  to: date.optional(),
});
// A validação do escopo (companies/companyIds) é do CompanyScopeGuard; aqui só se aceitam as chaves
// e elas são descartadas, para que o serviço só receba o escopo autorizado (request.companyIds).
export const listSalesOverviewSchema = z.strictObject({
  companies: z.string().optional(),
  companyIds: z.string().optional(),
  limit: listSalesSchema.shape.limit,
  offset: listSalesSchema.shape.offset,
  status: listSalesSchema.shape.status,
  search: listSalesSchema.shape.search,
}).transform(({ companies: _companies, companyIds: _companyIds, ...filters }) => filters);
export type ListSalesOverviewInput = z.output<typeof listSalesOverviewSchema>;
export const saleIdSchema = z.uuid();
export const idempotencyKeySchema = z.uuid();

export type CreateSaleInput = z.output<typeof createSaleSchema>;
export type UpdateSaleInput = z.output<typeof updateSaleSchema>;
export type UpdateConfirmedSaleInput = z.output<typeof updateConfirmedSaleSchema>;
export type ConfirmSaleInput = z.output<typeof confirmSaleSchema>;
export type ListSalesInput = z.output<typeof listSalesSchema>;
export type ReceiptInput = z.output<typeof receiptSchema>;
