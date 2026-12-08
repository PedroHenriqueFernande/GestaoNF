import { z } from 'zod';

/** PATCH /company-settings (Spec Configurações §6): ao menos uma chave além da versão. */
export const updateCompanySettingsSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  cancelSaleOnNfseCancel: z.boolean().optional(),
  accountantXmlAutoSend: z.boolean().optional(),
  crmStatusAutomation: z.boolean().optional(),
}).refine(value => Object.keys(value).some(key => key !== 'expectedVersion'), 'Informe ao menos uma configuração');
export type UpdateCompanySettingsInput = z.output<typeof updateCompanySettingsSchema>;
