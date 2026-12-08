import { Body, Controller, Get, Inject, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccessGuard, CompanyGuard, type RequestContext } from '../auth/access.guard.js';
import { AnyMember } from '../permissions/permission.decorators.js';
import { parseInput } from '../common/validate.js';
import { CompanySettingsService } from './company-settings.service.js';
import { updateCompanySettingsSchema } from './company-settings.schemas.js';

@ApiTags('Configurações')
@ApiBearerAuth()
@UseGuards(AccessGuard)
@Controller('company-settings')
export class CompanySettingsController {
  constructor(@Inject(CompanySettingsService) private readonly settings: CompanySettingsService) {}

  @Get()
  @AnyMember()
  @UseGuards(CompanyGuard)
  @ApiHeader({ name: 'X-Company-Id', required: true })
  get(@Req() request: RequestContext) { return this.settings.get(request.companyId!, request.userId!); }

  @Patch()
  @AnyMember()
  @UseGuards(CompanyGuard)
  @ApiHeader({ name: 'X-Company-Id', required: true })
  @ApiOperation({ summary: 'Altera as automações da empresa; a permissão é conferida por campo' })
  @ApiBody({ schema: z.toJSONSchema(updateCompanySettingsSchema, { io: 'input' }) as Record<string, unknown> })
  update(@Req() request: RequestContext, @Body() body: unknown) {
    return this.settings.update(request.companyId!, request.userId!, parseInput(updateCompanySettingsSchema, body));
  }
}
