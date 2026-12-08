import { eq } from 'drizzle-orm';
import { companySettings } from '@gestaonf/database/schema';
import type { PermissionKey } from '@gestaonf/permissions';
import type { DatabaseService } from '../database/database.module.js';
import { denialOf, type Actor } from '../permissions/actor.js';

type Db = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export const SETTING_KEYS = ['cancelSaleOnNfseCancel', 'accountantXmlAutoSend', 'crmStatusAutomation'] as const;
export type SettingKey = typeof SETTING_KEYS[number];
export type CompanySettingsValues = Record<SettingKey, boolean>;

/** Iguais aos DEFAULT das colunas de company_settings (o teste confere). Preservam o comportamento anterior às chaves. */
export const COMPANY_SETTINGS_DEFAULTS: Readonly<CompanySettingsValues> = { cancelSaleOnNfseCancel: false, accountantXmlAutoSend: true, crmStatusAutomation: true };

/** Permissões exigidas para alterar cada chave (Spec D14). Fonte única do PATCH e do canEdit do GET. */
export const SETTING_PERMISSIONS: Readonly<Record<SettingKey, readonly PermissionKey[]>> = {
  cancelSaleOnNfseCancel: ['sales.nfse_cancel', 'sales.delete', 'finance.reverse'],
  accountantXmlAutoSend: ['fiscal.xml_export'],
  crmStatusAutomation: ['agenda.settings', 'proposals.settings'],
};

/** Leitura única das chaves. Sem linha, valem os padrões. Use dentro da transação de quem decide. */
export async function readCompanySettings(db: Db, companyId: string): Promise<CompanySettingsValues & { version: number }> {
  const [row] = await db.select().from(companySettings).where(eq(companySettings.companyId, companyId)).limit(1);
  if (!row) return { ...COMPANY_SETTINGS_DEFAULTS, version: 1 };
  return { cancelSaleOnNfseCancel: row.cancelSaleOnNfseCancel, accountantXmlAutoSend: row.accountantXmlAutoSend, crmStatusAutomation: row.crmStatusAutomation, version: row.version };
}

export function canEditSettings(actor: Actor): CompanySettingsValues {
  const result: CompanySettingsValues = { ...COMPANY_SETTINGS_DEFAULTS };
  for (const key of SETTING_KEYS) result[key] = denialOf(actor, { kind: 'all', keys: SETTING_PERMISSIONS[key] }) === null;
  return result;
}
