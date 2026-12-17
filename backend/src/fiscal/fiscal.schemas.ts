import { z } from 'zod';
import { simplesTotalTaxPercentSchema } from './simples-regime.js';

const date = z.iso.date();
// A tela envia o texto digitado (vírgula já trocada por ponto) e só mostra a mensagem daqui, no campo.
const rate = (max: number, message: string) => z.string().regex(/^(?:0|[1-9]\d{0,2})(?:\.\d{1,4})?$/, message).refine(value => Number(value) <= max, message).nullable();
/** O INSS do controle vai de 0 a 11 (IN 2110, art. 110; Spec Anexo IV RN5a). O CHECK do banco continua 0 a 100: revisões antigas seguem legíveis. */
const inssRate = z.string().regex(/^(?:0|[1-9]\d{0,2})(?:\.\d{1,4})?$/).refine(value => Number(value) <= 11, 'O percentual de INSS vai de 0 a 11.').nullable();
const numberString = z.string().regex(/^[1-9]\d{0,14}$/);
const seriesNumber = z.number().int().min(1).max(49999);
// PIS, COFINS, CSLL e IR não existem no GestãoNF (Spec Alíquota D10): no Simples vão no DAS e não vão na nota.
const taxFields = {
  issRatePercent: rate(5, 'O percentual de ISS vai de 0 a 5, com até 4 casas decimais.'),
  inssRatePercent: inssRate,
  issWithholdingSuggestion: z.boolean().nullable(),
  // Alíquota do Simples (tributos aproximados) deste controle (Spec Anexo IV D9): mesma regra e mensagem da empresa.
  // `default(null)`: o frontend anterior ao deploy não envia a chave.
  simplesTotalTaxPercent: simplesTotalTaxPercentSchema.nullable().default(null),
  notes: z.string().trim().max(2000).nullable(),
};
export const hasTax = (value: Record<string, unknown>) =>
  Object.keys(taxFields).some(key => key !== 'notes' && value[key] !== null);
const taxRevision = z.strictObject({ effectiveFrom: date, ...taxFields }).refine(hasTax, 'Informe ao menos uma sugestão tributária');

export const fiscalIdSchema = z.uuid();
export const ibsCbsOptionsQuerySchema = z.strictObject({ nationalTaxCode: z.string().regex(/^\d{6}$/), nbsCode: z.string().regex(/^\d{9}$/) });
export const seriesQuerySchema = z.strictObject({ environment: z.enum(['HOMOLOGATION', 'PRODUCTION']).optional() });
export const createSeriesSchema = z.strictObject({
  environment: z.enum(['HOMOLOGATION', 'PRODUCTION']),
  seriesNumber,
  nextNumber: numberString,
  isDefault: z.boolean().default(false),
});
export const selectSeriesSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  isDefault: z.literal(true),
});
const editSeriesSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  seriesNumber: seriesNumber.optional(),
  nextNumber: numberString.optional(),
}).refine(input => input.seriesNumber !== undefined || input.nextNumber !== undefined, {
  message: 'Informe o número da série ou o próximo número da DPS',
});
export const updateSeriesSchema = z.union([selectSeriesSchema, editSeriesSchema]);
export const createTaxProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(160),
  scope: z.enum(['COMPANY', 'SERVICE', 'SERVICE_MUNICIPALITY']),
  serviceId: z.uuid().nullable(),
  municipalityIbgeCode: z.string().regex(/^\d{7}$/).nullable(),
  isDefault: z.boolean().default(true),
  revision: taxRevision,
}).superRefine((value, ctx) => {
  if ((value.scope === 'COMPANY' && (value.serviceId || value.municipalityIbgeCode)) ||
    (value.scope === 'SERVICE' && (!value.serviceId || value.municipalityIbgeCode)) ||
    (value.scope === 'SERVICE_MUNICIPALITY' && (!value.serviceId || !value.municipalityIbgeCode))) {
    ctx.addIssue({ code: 'custom', path: ['scope'], message: 'Serviço e município não correspondem ao alcance da regra' });
  }
});
export const updateTaxProfileSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(160).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  isDefault: z.boolean().optional(),
});
export const addTaxRevisionSchema = z.strictObject({ effectiveFrom: date, ...taxFields, expectedVersion: z.number().int().positive() }).refine(hasTax, 'Informe ao menos uma sugestão tributária');
export const previewTaxSchema = z.strictObject({
  items: z.array(z.strictObject({ serviceId: z.uuid(), taxProfileId: z.uuid().nullable().optional() })).min(1).max(100),
  competence: date,
  municipalityIbgeCode: z.string().regex(/^\d{7}$/).nullable().optional(),
});

export type CreateSeriesInput = z.output<typeof createSeriesSchema>;
export type SelectSeriesInput = z.output<typeof selectSeriesSchema>;
export type EditSeriesInput = z.output<typeof editSeriesSchema>;
export type CreateTaxProfileInput = z.output<typeof createTaxProfileSchema>;
export type UpdateTaxProfileInput = z.output<typeof updateTaxProfileSchema>;
export type AddTaxRevisionInput = z.output<typeof addTaxRevisionSchema>;
