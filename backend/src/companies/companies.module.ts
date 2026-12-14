import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FilesModule } from '../files/files.module.js';
import { CompaniesController } from './companies.controller.js';
import { CompaniesService } from './companies.service.js';
import { CompanyLogoController } from './company-logo.controller.js';
import { CompanyLogoCleanupService } from './company-logo-cleanup.js';
import { CompanyLogoService } from './company-logo.service.js';
import { CompanySettingsController } from './company-settings.controller.js';
import { CompanySettingsService } from './company-settings.service.js';

@Module({ imports: [AuthModule, AccountsModule, FilesModule], controllers: [CompaniesController, CompanyLogoController, CompanySettingsController], providers: [CompaniesService, CompanyLogoService, CompanyLogoCleanupService, CompanySettingsService], exports: [CompaniesService, CompanyLogoService, CompanyLogoCleanupService, CompanySettingsService] })
export class CompaniesModule {}
