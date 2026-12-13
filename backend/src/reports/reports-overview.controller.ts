import { applyDecorators, Controller, Get, Inject, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AccessGuard, routeEntry, type RequestContext } from '../auth/access.guard.js';
import { CompanyScopeGuard } from '../auth/company-scope.guard.js';
import { parseInput } from '../common/validate.js';
import { Download, RequirePermission } from '../permissions/permission.decorators.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { ReportsCsvService } from './reports-csv.service.js';
import { ReportsPdfService } from './reports-pdf.service.js';
import { ReportsReadService } from './reports-read.service.js';
import { reportCatalogTypeSchema, reportOverviewExportSchema, reportOverviewOptionsSchema, reportOverviewSchema, reportTypeSchema } from './reports.schemas.js';

const scopeDoc = () => applyDecorators(
  ApiQuery({ name: 'companies', required: false, enum: ['all'] }),
  ApiQuery({ name: 'companyIds', required: false, description: 'UUIDs separados por vírgula (até 50)' }),
);
/** `all`: o servidor reúne as empresas elegíveis ao assunto. `explicit`: todas as informadas precisam ser elegíveis. */
const scopeMode = (scope: { companyIds?: string }) => (scope.companyIds === undefined ? 'all' as const : 'explicit' as const);

@ApiTags('Relatórios')
@ApiBearerAuth()
@UseGuards(AccessGuard, CompanyScopeGuard)
@Controller('reports/overview')
export class ReportsOverviewController {
  constructor(
    @Inject(ReportsReadService) private readonly reader: ReportsReadService,
    @Inject(ReportsCsvService) private readonly csv: ReportsCsvService,
    @Inject(ReportsPdfService) private readonly pdf: ReportsPdfService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
  ) {}

  @Get(':type/options') @RequirePermission('reports.access') @scopeDoc()
  @ApiOperation({ summary: 'Opções dos filtros do relatório nas empresas autorizadas' })
  async options(@Req() request: RequestContext, @Param('type') type: unknown, @Query() query: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { companies: _companies, companyIds, ...input } = parseInput(reportOverviewOptionsSchema, query ?? {});
    const kind = parseInput(reportTypeSchema, type);
    reply.header('Cache-Control', 'private, no-store');
    return this.reader.optionsOverview(request.companyActors!, scopeMode({ companyIds }), kind, input, routeEntry(request));
  }

  @Get(':type/csv') @RequirePermission('reports.access') @scopeDoc()
  @Download() // CSV consolidado (Spec Planos 11.3)
  @ApiOperation({ summary: 'Exporta o catálogo consolidado da consulta, até 50 mil registros' })
  async csvReport(@Req() request: RequestContext, @Param('type') type: unknown, @Query() query: unknown, @Res() reply: FastifyReply) {
    await this.throttle.consumeForUser(request.userId!, 'report-csv');
    const { companies: _companies, companyIds, scopeVersion, ...input } = parseInput(reportOverviewExportSchema, query ?? {});
    const kind = parseInput(reportCatalogTypeSchema, type);
    const stream = await this.csv.createOverview(request.companyActors!, scopeMode({ companyIds }), kind, input, scopeVersion, routeEntry(request));
    const filename = kind === 'customers' ? 'clientes.csv' : 'servicos.csv';
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('Content-Disposition', `attachment; filename="${filename}"`).send(stream);
  }

  @Get(':type/pdf') @RequirePermission('reports.access') @scopeDoc()
  @Download() // PDF consolidado (Spec Planos 11.3)
  @ApiOperation({ summary: 'Gera o PDF consolidado com todos os registros da consulta' })
  async pdfReport(@Req() request: RequestContext, @Param('type') type: unknown, @Query() query: unknown, @Res() reply: FastifyReply) {
    await this.throttle.consumeForUser(request.userId!, 'report-pdf');
    const { companies: _companies, companyIds, scopeVersion, ...input } = parseInput(reportOverviewExportSchema, query ?? {});
    const file = await this.pdf.createOverview(request.companyActors!, scopeMode({ companyIds }), parseInput(reportTypeSchema, type), input, scopeVersion, routeEntry(request));
    return reply.header('Content-Type', 'application/pdf').header('Cache-Control', 'private, no-store').header('Content-Disposition', `attachment; filename="${file.filename}"`).send(file.buffer);
  }

  @Get(':type') @RequirePermission('reports.access') @scopeDoc()
  @ApiOperation({ summary: 'Consulta consolidada: resumo de todos os registros filtrados e página de detalhes' })
  read(@Req() request: RequestContext, @Param('type') type: unknown, @Query() query: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const { companies: _companies, companyIds, ...input } = parseInput(reportOverviewSchema, query ?? {});
    const kind = parseInput(reportTypeSchema, type);
    reply.header('Cache-Control', 'private, no-store');
    return this.reader.readOverview(request.companyActors!, scopeMode({ companyIds }), kind, input, routeEntry(request));
  }
}
