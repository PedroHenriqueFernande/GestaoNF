import { Controller, Get, Inject, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { AccessGuard, CompanyGuard, type RequestContext } from '../auth/access.guard.js';
import { parseInput } from '../common/validate.js';
import { RequirePermission } from '../permissions/permission.decorators.js';
import { financeLedgerFiltersSchema, financeLedgerListSchema } from './finance-ledger.schemas.js';
import { FinanceLedgerService } from './finance-ledger.service.js';

@ApiTags('Financeiro')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Company-Id', required: true })
@UseGuards(AccessGuard, CompanyGuard)
@Controller('finance/ledger')
export class FinanceLedgerController {
  constructor(@Inject(FinanceLedgerService) private readonly ledger: FinanceLedgerService) {}

  @Get()
  @RequirePermission('finance.access')
  list(@Req() req: RequestContext, @Query() query: unknown) {
    return this.ledger.list(req.companyId!, parseInput(financeLedgerListSchema, query));
  }

  @Get('summary')
  @RequirePermission('finance.access')
  summary(@Req() req: RequestContext, @Query() query: unknown) {
    return this.ledger.summary(req.companyId!, parseInput(financeLedgerFiltersSchema, query));
  }
}
