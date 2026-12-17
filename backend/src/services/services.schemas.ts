import { z } from 'zod';
import { isAcceptedClassCode, isAcceptedOperationIndicator } from '../fiscal/ibs-cbs-tables.js';

const nullableText = (max: number) => z.string().trim().min(1).max(max).nullable();
const nullableCode = (length: number) => z.string().regex(new RegExp(`^[0-9]{${length}}$`)).nullable();
const price = z.string().regex(/^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/).nullable();

const fields = {
  internalCode: nullableText(20),
  name: z.string().trim().min(1).max(200),
  // Até 300 caracteres: vai na NFS-e (xDescServ) e precisa caber quando a nota agrupa vários serviços.
  description: nullableText(300),
  unitLabel: z.string().trim().min(1).max(16),
  suggestedUnitPrice: price,
  nationalTaxCode: nullableCode(6),
  nbsCode: nullableCode(9),
  simplesActivityCode: z.enum(['07', '08', '09', '10', '11', '12', '13', '14', '90']).nullable(),
  status: z.enum(['ACTIVE', 'INACTIVE']),
  // IBS/CBS (Spec IBS/CBS do Simples RN13): par cIndOp + cClassTrib, ambos aceitos nesta versão (D7, D8). A origem (AUTO/MANUAL) é decidida no servidor.
  operationIndicatorCode: nullableCode(6).refine(v => v === null || isAcceptedOperationIndicator(v), 'O código indicador da operação informado não é aceito nesta versão do GestãoNF.'),
  ibsCbsClassCode: nullableCode(6).refine(v => v === null || isAcceptedClassCode(v), 'A classificação do IBS/CBS informada não é aceita nesta versão do GestãoNF.'),
};

const IBS_CBS_PAIR = { message: 'Informe o código indicador da operação e a classificação do IBS/CBS juntos.', path: ['ibsCbsClassCode'] };
/** As duas chaves juntas (presentes ou ausentes) e nulas juntas: meio par nulo viraria violação do CHECK (500) em vez de 400. */
const pairTogether = (v: { operationIndicatorCode?: string | null; ibsCbsClassCode?: string | null }) =>
  ('operationIndicatorCode' in v) === ('ibsCbsClassCode' in v)
  && ((v.operationIndicatorCode ?? null) === null) === ((v.ibsCbsClassCode ?? null) === null);
export const createServiceSchema = z.strictObject(fields).partial().required({ name: true }).refine(pairTogether, IBS_CBS_PAIR);
export const updateServiceSchema = z.strictObject(fields).partial()
  .refine((value) => Object.keys(value).length > 0, 'Informe ao menos um campo')
  .refine(pairTogether, IBS_CBS_PAIR);
export const listServicesSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ALL']).default('ACTIVE'),
  search: z.string().trim().min(1).max(100).optional(),
});
export const serviceIdSchema = z.uuid();
export const municipalityIbgeCodeSchema = z.string().regex(/^\d{7}$/);
export const upsertMunicipalTaxCodeSchema = z.strictObject({
  municipalTaxCode: z.string().regex(/^\d{3}$/),
});
