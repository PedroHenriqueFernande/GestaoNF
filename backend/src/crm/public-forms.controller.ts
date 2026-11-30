import { Body, Controller, Get, Header, Headers, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { FormSubmissionService } from './form-submission.service.js';

@ApiTags('Formulários públicos')
@Controller('public/forms')
export class PublicFormsController {
  constructor(@Inject(FormSubmissionService) private readonly submissions: FormSubmissionService) {}

  @Get(':slug') @Header('Cache-Control', 'no-store')
  view(@Param('slug') slug: string) {
    return this.submissions.view(slug);
  }

  @Get(':slug/logo') @Header('Cache-Control', 'no-store')
  async logo(@Param('slug') slug: string, @Res() reply: FastifyReply) {
    const body = await this.submissions.logo(slug);
    reply.header('X-Content-Type-Options', 'nosniff').type('image/webp').send(body);
  }

  @Post(':slug/submissions') @Header('Cache-Control', 'no-store')
  async submit(
    @Param('slug') slug: string, @Body() body: unknown, @Headers('idempotency-key') key: unknown,
    @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.submissions.submit(slug, body, key, request.ip);
    reply.status(result.created ? 201 : 200);
    return { status: 'RECEIVED' as const };
  }
}
