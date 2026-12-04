import { Body, Controller, Get, Headers, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { AccessGuard, CompanyGuard, routeEntry, type RequestContext } from '../auth/access.guard.js';
import { parseInput } from '../common/validate.js';
import { RequireAllPermissions, RequirePermission } from '../permissions/permission.decorators.js';
import {
  manualCreatePermissions, manualCreateSchema, manualIdempotencyKeySchema, manualInstallmentIdSchema,
  manualReversePermissions, manualReverseSchema, manualSettlePermissions, manualSettleSchema,
} from './finance-manual.schemas.js';
import { FinanceManualService } from './finance-manual.service.js';

function commandKey(value: unknown) {
  return parseInput(manualIdempotencyKeySchema, { 'Idempotency-Key': value })['Idempotency-Key'];
}

@ApiTags('Financeiro')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Company-Id', required: true })
@UseGuards(AccessGuard, CompanyGuard)
@Controller('finance')
export class FinanceManualController {
  constructor(@Inject(FinanceManualService) private readonly manual: FinanceManualService) {}

  @Post('manual-entries')
  @RequireAllPermissions(manualCreatePermissions)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(@Req() req: RequestContext, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    return this.manual.create(req.actor!, commandKey(key), parseInput(manualCreateSchema, body), routeEntry(req));
  }

  @Get('manual-installments/:installmentId')
  @RequirePermission('finance.access')
  detail(@Req() req: RequestContext, @Param('installmentId') id: string) {
    return this.manual.detail(req.companyId!, parseInput(manualInstallmentIdSchema, id));
  }

  @Post('manual-installments/:installmentId/settlements')
  @RequireAllPermissions(manualSettlePermissions)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  settle(@Req() req: RequestContext, @Param('installmentId') id: string, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    return this.manual.settle(req.actor!, parseInput(manualInstallmentIdSchema, id), commandKey(key), parseInput(manualSettleSchema, body), routeEntry(req));
  }

  @Post('manual-installments/:installmentId/reversals')
  @RequireAllPermissions(manualReversePermissions)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  reverse(@Req() req: RequestContext, @Param('installmentId') id: string, @Headers('idempotency-key') key: unknown, @Body() body: unknown) {
    return this.manual.reverse(req.actor!, parseInput(manualInstallmentIdSchema, id), commandKey(key), parseInput(manualReverseSchema, body), routeEntry(req));
  }
}
