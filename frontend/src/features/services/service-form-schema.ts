import { z } from 'zod';
import { SERVICE_DESCRIPTION_MAX } from './service-limits';

/** Mesma mensagem do servidor (Spec IBS/CBS 8.1): os dois códigos do IBS/CBS vão juntos ou nenhum. */
export const IBS_CBS_PAIR_MESSAGE = 'Informe o código indicador da operação e a classificação do IBS/CBS juntos.';
const sixDigits = (value: string) => !value || /^\d{6}$/.test(value);

export const serviceSchema = z.object({
  name: z.string().trim().min(1, 'Informe o nome do serviço.').max(200, 'Limite de 200 caracteres.'),
  internalCode: z.string().max(20, 'Limite de 20 caracteres.'),
  description: z.string().max(SERVICE_DESCRIPTION_MAX, `Limite de ${SERVICE_DESCRIPTION_MAX} caracteres.`),
  suggestedUnitPrice: z.string().refine((value) => !value.trim() || /^(?:0|[1-9]\d{0,12})(?:[.,]\d{1,2})?$/.test(value.trim()), 'Use um valor positivo com até 2 casas decimais.'),
  nationalTaxCode: z.string().refine(sixDigits, 'Informe os 6 dígitos do código.'),
  operationIndicatorCode: z.string().refine(sixDigits, 'Informe os 6 dígitos do código.'),
  ibsCbsClassCode: z.string().refine(sixDigits, 'Informe os 6 dígitos do código.'),
  nbsCode: z.string().refine((value) => !value || /^\d{9}$/.test(value), 'Informe os 9 dígitos da NBS.'),
  simplesActivityCode: z.enum(['', '07', '08', '09', '10', '11', '12', '13', '14', '90']),
  municipalTaxCode: z.string().refine((value) => !value || /^\d{3}$/.test(value), 'Informe os 3 dígitos.'),
}).superRefine((value, context) => {
  if (!!value.operationIndicatorCode !== !!value.ibsCbsClassCode) context.addIssue({ code: 'custom', path: ['ibsCbsClassCode'], message: IBS_CBS_PAIR_MESSAGE });
});

export type Values = z.infer<typeof serviceSchema>;
export type FieldName = keyof Values;
