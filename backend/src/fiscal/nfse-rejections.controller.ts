import { Controller, Get, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccessGuard, type RequestContext } from '../auth/access.guard.js';
import { parseInput } from '../common/validate.js';
import { nfseIdSchema } from './nfse.schemas.js';
import { NfseRejectionsService } from './nfse-rejections.service.js';

const rejectionKindSchema = z.enum(['emissions', 'cancellations']).transform(kind => kind === 'emissions' ? 'EMISSION' as const : 'CANCELLATION' as const);

/** Avisos do próprio usuário, em todas as empresas dele: sem X-Company-Id; o serviço filtra autor e vínculo (D15). */
@ApiTags('NFS-e nacional')
@ApiBearerAuth()
@UseGuards(AccessGuard)
@Controller('fiscal/nfse/my-rejections')
export class NfseRejectionsController {
  constructor(@Inject(NfseRejectionsService) private readonly rejections: NfseRejectionsService) {}

  @Get()
  pending(@Req() req: RequestContext) { return this.rejections.pending(req.userId!); }

  @Post(':kind/:id/acknowledge') @HttpCode(204)
  async acknowledge(@Req() req: RequestContext, @Param('kind') kind: string, @Param('id') id: string) {
    await this.rejections.acknowledge(req.userId!, parseInput(rejectionKindSchema, kind), parseInput(nfseIdSchema, id));
  }
}
