import { z } from 'zod';
import { simplesTotalTaxPercentSchema } from './simples-regime.js';

export const nfseIdSchema = z.uuid();
export const nfsePreviewSchema = z.strictObject({
  expectedSaleVersion: z.number().int().positive().optional(),
  competence: z.iso.date().optional(),
  municipalityIbgeCode: z.string().regex(/^\d{7}$/).optional(),
  // Override por nota, só pela API (Spec Alíquota D2). Mesma faixa do cadastro: maior que 0 e até 33.
  simplesTotalTaxPercent: simplesTotalTaxPercentSchema.optional(),
});
export const nfseEmitSchema = z.strictObject({ previewId: z.uuid() });
export const nfseCancelSchema = z.strictObject({ reasonCode: z.enum(['1', '2', '9']), reasonText: z.string().trim().min(15).max(255), cancelSale: z.boolean() });
export const nfseSubstitutionSchema = z.strictObject({ reasonCode: z.enum(['01', '02', '03', '04', '05', '99']), reasonText: z.string().trim().min(15).max(255).optional() })
  .refine(value => value.reasonCode !== '99' || !!value.reasonText, { message: 'Descreva o motivo da substituição.', path: ['reasonText'] });
export type NfseCancelInput = z.infer<typeof nfseCancelSchema>;
export type NfseSubstitutionInput = z.infer<typeof nfseSubstitutionSchema>;
export type NfsePreviewInput = z.infer<typeof nfsePreviewSchema>;
/** Mês do pacote de XMLs (query e body). */
export const xmlPeriodSchema = z.strictObject({ year: z.coerce.number().int().min(2000).max(2100), month: z.coerce.number().int().min(1).max(12) });
