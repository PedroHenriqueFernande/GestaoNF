import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FinanceController } from './finance.controller.js';
import { FinanceDatesService } from './finance-dates.service.js';
import { FinanceLedgerController } from './finance-ledger.controller.js';
import { FinanceOverviewController } from './finance-overview.controller.js';
import { FinanceLedgerService } from './finance-ledger.service.js';
import { FinanceManualController } from './finance-manual.controller.js';
import { FinanceManualService } from './finance-manual.service.js';
import { FinanceReadService } from './finance-read.service.js';

@Module({ imports: [AuthModule], controllers: [FinanceController, FinanceManualController, FinanceLedgerController, FinanceOverviewController], providers: [FinanceReadService, FinanceDatesService, FinanceManualService, FinanceLedgerService], exports: [FinanceReadService, FinanceDatesService] })
export class FinanceModule {}
