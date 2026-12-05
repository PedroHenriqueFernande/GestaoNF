import { Controller, Get, Inject, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AccessGuard, type RequestContext } from '../auth/access.guard.js';
import { CompanyScopeGuard, scopeQueryFields } from '../auth/company-scope.guard.js';
import { parseInput } from '../common/validate.js';
import { RequirePermission } from '../permissions/permission.decorators.js';
import { listServicesSchema } from './services.schemas.js';
import { ServicesService } from './services.service.js';

const overviewSchema = listServicesSchema.extend(scopeQueryFields);

@ApiTags('Services')
@ApiBearerAuth()
@UseGuards(AccessGuard, CompanyScopeGuard)
@Controller('services/overview')
export class ServicesOverviewController {
  constructor(@Inject(ServicesService) private readonly catalog: ServicesService) {}

  @Get() @RequirePermission('services.access')
  @ApiOperation({ summary: 'Consulta consolidada do cadastro (somente leitura)' })
  @ApiQuery({ name: 'companies', required: false, enum: ['all'] })
  @ApiQuery({ name: 'companyIds', required: false, description: 'UUIDs separados por vírgula (até 50)' })
  async list(@Req() request: RequestContext, @Query() query: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { companies: _companies, companyIds: _companyIds, ...filters } = parseInput(overviewSchema, query ?? {});
    const companyIds = request.companyIds!;
    reply.header('Cache-Control', 'private, no-store');
    return { ...await this.catalog.listForCompanies(companyIds, filters), companyIds };
  }
}
