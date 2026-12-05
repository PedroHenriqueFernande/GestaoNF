import { Controller, Get, Inject, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AccessGuard, type RequestContext } from '../auth/access.guard.js';
import { CompanyScopeGuard } from '../auth/company-scope.guard.js';
import { parseInput } from '../common/validate.js';
import { RequirePermission } from '../permissions/permission.decorators.js';
import { financeLedgerOverviewFiltersSchema, financeLedgerOverviewListSchema } from './finance-ledger.schemas.js';
import { FinanceLedgerService } from './finance-ledger.service.js';

@ApiTags('Financeiro')
@ApiBearerAuth()
@UseGuards(AccessGuard, CompanyScopeGuard)
@Controller('finance/overview/ledger')
export class FinanceOverviewController {
  constructor(@Inject(FinanceLedgerService) private readonly ledger: FinanceLedgerService) {}

  @Get() @RequirePermission('finance.access')
  @ApiQuery({ name: 'companies', required: false, enum: ['all'] })
  @ApiQuery({ name: 'companyIds', required: false, description: 'UUIDs separados por vírgula (até 50)' })
  async list(@Req() request: RequestContext, @Query() query: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { companies: _companies, companyIds: _ids, ...input } = parseInput(financeLedgerOverviewListSchema, query ?? {});
    reply.header('Cache-Control', 'private, no-store');
    const companyIds = request.companyIds!;
    return { ...await this.ledger.listForCompanies(companyIds, input), companyIds };
  }

  @Get('summary') @RequirePermission('finance.access')
  @ApiQuery({ name: 'companies', required: false, enum: ['all'] })
  @ApiQuery({ name: 'companyIds', required: false, description: 'UUIDs separados por vírgula (até 50)' })
  async summary(@Req() request: RequestContext, @Query() query: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { companies: _companies, companyIds: _ids, ...filters } = parseInput(financeLedgerOverviewFiltersSchema, query ?? {});
    reply.header('Cache-Control', 'private, no-store');
    const companyIds = request.companyIds!;
    return { ...await this.ledger.summaryForCompanies(companyIds, filters), companyIds };
  }
}
