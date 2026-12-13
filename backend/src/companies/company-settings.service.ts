import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { companies, companySettings } from '@gestaonf/database/schema';
import { DatabaseService } from '../database/database.module.js';
import { assertPolicy } from '../permissions/actor.js';
import { requireMembershipPolicy } from '../permissions/permission-resolver.js';
import { SETTING_KEYS, SETTING_PERMISSIONS, canEditSettings, readCompanySettings, type CompanySettingsValues, type SettingKey } from './company-settings.js';
import type { UpdateCompanySettingsInput } from './company-settings.schemas.js';

type Db = DatabaseService['db'] | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

@Injectable()
export class CompanySettingsService {
  private readonly logger = new Logger(CompanySettingsService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async get(companyId: string, userId: string) {
    const { actor } = await requireMembershipPolicy(this.database.db, userId, companyId, { kind: 'member' }, 'GET /company-settings', 'read');
    return this.view(this.database.db, companyId, canEditSettings(actor));
  }

  async update(companyId: string, userId: string, input: UpdateCompanySettingsInput) {
    const { expectedVersion, ...patch } = input;
    const fields = SETTING_KEYS.filter(key => patch[key] !== undefined);
    const result = await this.database.db.transaction(async tx => {
      const { actor } = await requireMembershipPolicy(tx, userId, companyId, { kind: 'member' }, 'PATCH /company-settings', 'write');
      for (const key of fields) assertPolicy(actor, { kind: 'all', keys: SETTING_PERMISSIONS[key] }, 'PATCH /company-settings');
      await tx.insert(companySettings).values({ companyId }).onConflictDoNothing();
      const [old] = await tx.select().from(companySettings).where(eq(companySettings.companyId, companyId)).for('update').limit(1);
      if (old.version !== expectedVersion) throw new ConflictException({ code: 'COMPANY_SETTINGS_CHANGED', message: 'As configurações foram alteradas por outra pessoa. Recarregue e tente novamente.' });
      const changes: Partial<Record<SettingKey, { before: boolean; after: boolean }>> = {};
      const values: Partial<CompanySettingsValues> = {};
      for (const key of fields) {
        const after = patch[key];
        if (after === undefined || old[key] === after) continue;
        changes[key] = { before: old[key], after };
        values[key] = after;
      }
      const changed = Object.keys(changes).length > 0;
      if (changed) await tx.update(companySettings).set({ ...values, version: old.version + 1, updatedByUserId: userId, updatedAt: new Date() }).where(eq(companySettings.companyId, companyId));
      return { view: await this.view(tx, companyId, canEditSettings(actor)), changes, changed };
    });
    if (result.changed) this.logger.log({ event: 'company_settings_updated', companyId, userId, changes: result.changes });
    return result.view;
  }

  private async view(db: Db, companyId: string, canEdit: CompanySettingsValues) {
    const { version, ...settings } = await readCompanySettings(db, companyId);
    const [company] = await db.select({ accountingEmail: companies.accountingEmail }).from(companies).where(eq(companies.id, companyId)).limit(1);
    return { companyId, version, settings, canEdit, context: { accountingEmailConfigured: !!company?.accountingEmail } };
  }
}
