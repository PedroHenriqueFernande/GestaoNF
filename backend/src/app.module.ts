import { Controller, Get, Inject, Module } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseModule, DatabaseService } from './database/database.module.js';
import { TenantContextModule } from './database/tenant-context.interceptor.js';
import { AuthModule } from './auth/auth.module.js';
import { AccountAccessModule } from './account-access/account-access.module.js';
import { CompaniesModule } from './companies/companies.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { ServicesModule } from './services/services.module.js';
import { SalesModule } from './sales/sales.module.js';
import { FinanceModule } from './finance/finance.module.js';
import { WhatsAppModule } from './whatsapp/whatsapp.module.js';
import { CrmModule } from './crm/crm.module.js';
import { FilesModule } from './files/files.module.js';
import { EmailsModule } from './emails/emails.module.js';
import { UsersModule } from './users/users.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { FiscalModule } from './fiscal/fiscal.module.js';
import { ProfileModule } from './profile/profile.module.js';
import { SupportModule } from './support/support.module.js';
import { BillingModule } from './billing/billing.module.js';

@Controller('health')
class HealthController {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}
  @Get()
  async check() {
    await this.database.db.execute(sql`select 1`);
    return { status: 'ok' };
  }
}

/** Módulos com rotas da aplicação. Os fitness tests de permissão percorrem exatamente esta lista. */
export const featureModules = [AuthModule, AccountAccessModule, CompaniesModule, CustomersModule, ServicesModule, SalesModule, FinanceModule, WhatsAppModule, CrmModule, FilesModule, EmailsModule, UsersModule, ReportsModule, FiscalModule, ProfileModule, SupportModule, BillingModule];

@Module({ imports: [DatabaseModule, TenantContextModule, ...featureModules], controllers: [HealthController] })
export class AppModule {}
