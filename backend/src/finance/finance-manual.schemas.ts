import { z } from 'zod';

export const manualCreatePermissions = ['finance.manual_create', 'customers.access', 'finance.access'] as const;
export const manualSettlePermissions = ['finance.manual_settle', 'finance.access'] as const;
export const manualReversePermissions = ['finance.manual_reverse', 'finance.access'] as const;

const uuid = z.uuid().transform((id) => id.toLowerCase());
const civilDate = z.iso.date().refine((date) => !date.startsWith('0000-'), 'Informe uma data válida.');
export const manualInstallmentIdSchema = uuid;
export const manualIdempotencyKeySchema = z.strictObject({ 'Idempotency-Key': uuid });

export const manualCreateSchema = z.strictObject({
  customerId: uuid,
  type: z.enum(['REVENUE', 'EXPENSE']),
  totalAmount: z.string().regex(/^(?:0|[1-9]\d{0,12})\.\d{2}$/, 'Informe um valor em reais com até duas casas decimais.'),
  installmentCount: z.number().int().min(1).max(100),
  postedOn: civilDate,
  firstDueOn: civilDate,
  notes: z.string().trim().max(2000).optional().transform((notes) => notes || null),
  settledOn: civilDate.optional(),
}).refine((value) => value.settledOn === undefined || value.installmentCount === 1, {
  path: ['settledOn'],
  message: 'Baixe as parcelas desejadas pela lista do Financeiro.',
});

export const manualSettleSchema = z.strictObject({ effectiveOn: civilDate });
export const manualReverseSchema = z.strictObject({
  movementId: uuid,
  reason: z.string().trim().min(3).max(100),
});

export type ManualCreateInput = z.output<typeof manualCreateSchema>;
export type ManualSettleInput = z.output<typeof manualSettleSchema>;
export type ManualReverseInput = z.output<typeof manualReverseSchema>;

export const manualCreateResult = z.strictObject({ entryId: z.uuid(), installmentIds: z.array(z.uuid()).min(1).max(100) });
export const manualMovementResult = z.strictObject({ entryId: z.uuid(), installmentId: z.uuid(), movementId: z.uuid() });
