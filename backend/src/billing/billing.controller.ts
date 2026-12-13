import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AccessGuard, type RequestContext } from '../auth/access.guard.js';
import { parseInput } from '../common/validate.js';
import { emailKeySchema } from '../emails/emails.schemas.js';
import { BillingCheckoutService } from './billing-checkout.service.js';
import { BillingPlansService } from './billing-plans.service.js';
import { PLAN_PRICE_CENTS } from './billing.config.js';
import { checkoutSchema, versionSchema } from './billing.schemas.js';

/** Spec 9: oferta pública. Os itens inclusos são texto do frontend. */
@ApiTags('Cobrança') @Controller('billing')
export class BillingOfferController {
  @Get('offer') offer() { return { priceCents: PLAN_PRICE_CENTS, priceLabel: 'R$ 249', interval: 'MONTHLY' as const }; }
}

/** Spec 9: rotas do titular. Sem CompanyGuard: o usuário travado precisa delas (RN-02); a titularidade é conferida por recurso nos serviços (Spec 13). */
@ApiTags('Cobrança') @ApiBearerAuth() @UseGuards(AccessGuard) @Controller('billing')
export class BillingController {
  constructor(@Inject(BillingCheckoutService) private readonly checkouts: BillingCheckoutService, @Inject(BillingPlansService) private readonly plans: BillingPlansService) {}

  @Post('checkout') @HttpCode(201) @ApiHeader({ name: 'Idempotency-Key', required: true })
  checkout(@Req() r: RequestContext, @Body() body: unknown) {
    return this.checkouts.checkout(r.userId!, parseInput(checkoutSchema, body), parseInput(emailKeySchema, r.headers['idempotency-key']), new Date());
  }
  @Get('charges/:id') charge(@Req() r: RequestContext, @Param('id') id: string) { return this.checkouts.getCharge(r.userId!, parseInput(z.uuid(), id), new Date()); }
  @Get('plans') list(@Req() r: RequestContext) { return this.plans.list(r.userId!, new Date()); }

  @Post('plans/:id/pay') @HttpCode(200) @ApiHeader({ name: 'Idempotency-Key', required: true })
  pay(@Req() r: RequestContext, @Param('id') id: string) {
    return this.checkouts.pay(r.userId!, parseInput(z.uuid(), id), parseInput(emailKeySchema, r.headers['idempotency-key']), new Date());
  }
  @Post('plans/:id/cancel') @HttpCode(200)
  cancel(@Req() r: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    return this.plans.cancel(r.userId!, parseInput(z.uuid(), id), parseInput(versionSchema, body).expectedVersion, new Date());
  }
  @Post('plans/:id/undo-cancel') @HttpCode(200)
  undo(@Req() r: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    return this.plans.undoCancel(r.userId!, parseInput(z.uuid(), id), parseInput(versionSchema, body).expectedVersion, new Date());
  }
}
