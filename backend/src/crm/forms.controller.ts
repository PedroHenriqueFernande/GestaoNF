import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccessGuard, CompanyGuard, type RequestContext } from '../auth/access.guard.js';
import { parseInput } from '../common/validate.js';
import { RequirePermission } from '../permissions/permission.decorators.js';
import { idSchema, keySchema } from './crm.schemas.js';
import { createFormSchema, formListSchema, formVersionSchema, slugSuggestionSchema, updateFormSchema } from './form.schemas.js';
import { FormsService } from './forms.service.js';

const bodyDoc = (schema: z.ZodType) => {
  // O Swagger da aplicação usa OpenAPI 3.1, que aceita o JSON Schema gerado pelo Zod.
  const definition: Record<string, unknown> = z.toJSONSchema(schema, { io: 'input' });
  return ApiBody({ schema: definition });
};
const ctx = (request: RequestContext) => ({ companyId: request.companyId!, userId: request.userId! });

@ApiTags('Formulários')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Company-Id', required: true })
@UseGuards(AccessGuard, CompanyGuard)
@Controller('crm/forms')
export class FormsController {
  constructor(@Inject(FormsService) private readonly forms: FormsService) {}

  @Get() @RequirePermission('forms.access')
  list(@Req() request: RequestContext, @Query() query: unknown) {
    return this.forms.list(ctx(request), parseInput(formListSchema, query ?? {}));
  }

  @Get('slug-suggestion') @RequirePermission('forms.create')
  suggestSlug(@Req() request: RequestContext, @Query() query: unknown) {
    const { source } = parseInput(slugSuggestionSchema, query ?? {});
    return this.forms.suggestSlug(ctx(request), source);
  }

  @Get('preview-context') @RequirePermission('forms.access')
  previewContext(@Req() request: RequestContext) {
    return this.forms.previewContext(ctx(request));
  }

  @Get('options') @RequirePermission('crm.access')
  options(@Req() request: RequestContext) {
    return this.forms.options([request.companyId!]);
  }

  @Get(':id') @RequirePermission('forms.access')
  get(@Req() request: RequestContext, @Param('id') id: string) {
    return this.forms.get(ctx(request), parseInput(idSchema, id));
  }

  @Post() @RequirePermission('forms.create') @ApiHeader({ name: 'Idempotency-Key', required: true }) @bodyDoc(createFormSchema)
  create(@Req() request: RequestContext, @Body() body: unknown, @Headers('idempotency-key') key: unknown) {
    return this.forms.create(ctx(request), parseInput(createFormSchema, body), parseInput(keySchema, key));
  }

  @Patch(':id') @RequirePermission('forms.edit') @bodyDoc(updateFormSchema)
  update(@Req() request: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    return this.forms.update(ctx(request), parseInput(idSchema, id), parseInput(updateFormSchema, body));
  }

  @Delete(':id') @HttpCode(204) @RequirePermission('forms.delete') @bodyDoc(formVersionSchema)
  remove(@Req() request: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    return this.forms.remove(ctx(request), parseInput(idSchema, id), parseInput(formVersionSchema, body).expectedVersion);
  }
}
