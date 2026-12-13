// backend/src/fiscal/nfse-xml-export.controller.ts
import { Body, Controller, Get, Headers, HttpCode, Inject, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AccessGuard, CompanyGuard, type RequestContext } from '../auth/access.guard.js';
import { Download, RequirePermission } from '../permissions/permission.decorators.js';
import { parseInput } from '../common/validate.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { nfseIdSchema, xmlPeriodSchema } from './nfse.schemas.js';
import { NfseXmlExportService } from './nfse-xml-export.service.js';
import { AccountantXmlDeliveryService } from './accountant-xml-delivery.service.js';

@ApiTags('NFS-e nacional')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Company-Id', required: true })
@UseGuards(AccessGuard, CompanyGuard)
@Controller()
export class NfseXmlExportController {
  constructor(@Inject(NfseXmlExportService) private readonly exports: NfseXmlExportService,
    @Inject(AccountantXmlDeliveryService) private readonly deliveries: AccountantXmlDeliveryService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService) {}

  @Get('fiscal/nfse/xml-export/summary')
  @RequirePermission('fiscal.xml_export')
  summary(@Req() req: RequestContext, @Query() query: unknown) { return this.exports.summary(req.companyId!, parseInput(xmlPeriodSchema, query)); }

  @Get('fiscal/nfse/xml-export')
  @Download() // exportação de XMLs (Spec Planos 11.3)
  @RequirePermission('fiscal.xml_export')
  async download(@Req() req: RequestContext, @Query() query: unknown, @Res() reply: FastifyReply) {
    await this.throttle.consumeForUser(req.userId!, 'xml-export');
    const pkg = await this.exports.openDownload(req.companyId!, parseInput(xmlPeriodSchema, query));
    return reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${pkg.fileName}"`).header('Cache-Control', 'private, no-store').send(pkg.stream);
  }

  @Post('fiscal/nfse/xml-deliveries')
  @RequirePermission('fiscal.xml_export')
  @HttpCode(202)
  send(@Req() req: RequestContext, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.deliveries.sendManual(req.companyId!, req.userId!, parseInput(nfseIdSchema, key), parseInput(xmlPeriodSchema, body));
  }

  @Get('fiscal/nfse/xml-deliveries')
  @RequirePermission('fiscal.xml_export')
  list(@Req() req: RequestContext) { return this.deliveries.list(req.companyId!); }
}
