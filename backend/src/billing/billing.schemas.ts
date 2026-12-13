import { z } from 'zod';

/** O formato do CNPJ é conferido no serviço (isValidCnpj), para responder INVALID_TAX_ID em vez de 400 genérico. */
export const checkoutSchema = z.union([
  z.strictObject({ taxId: z.string().trim().min(1).max(20), tradeName: z.string().trim().min(1).max(200) }),
  z.strictObject({ companyId: z.uuid() }),
]);
export const versionSchema = z.strictObject({ expectedVersion: z.number().int().min(1) });
