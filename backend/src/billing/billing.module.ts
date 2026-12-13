import { Module, type DynamicModule } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ThrottleModule } from '../common/throttle.module.js';
import { EmailsModule } from '../emails/emails.module.js';
import { AsaasClient } from './asaas.client.js';
import { BillingCheckoutService } from './billing-checkout.service.js';
import { BillingEffectsService } from './billing-effects.service.js';
import { BillingReconcilerService } from './billing-reconciler.service.js';
import { BillingSchedulerService } from './billing-scheduler.service.js';
import { BillingPlansService } from './billing-plans.service.js';
import { BillingWebhookController } from './billing-webhook.controller.js';
import { BillingWebhookService } from './billing-webhook.service.js';
import { BillingController, BillingOfferController } from './billing.controller.js';
import { readBillingConfig, type BillingConfig } from './billing.config.js';
import { ASAAS_CLIENT, BILLING_CONFIG } from './billing.tokens.js';

export { ASAAS_CLIENT, BILLING_CONFIG };

/** Spec Planos e Cobrança 9 e 16. Com BILLING_ENABLED=false, config e cliente são null; só a oferta e o webhook (inbox) respondem. */
@Module({
  imports: [AccountsModule, AuthModule, EmailsModule, ThrottleModule],
  controllers: [BillingOfferController, BillingController, BillingWebhookController],
  providers: [
    { provide: BILLING_CONFIG, useFactory: () => readBillingConfig() },
    { provide: ASAAS_CLIENT, useFactory: (config: BillingConfig | null) => (config ? new AsaasClient(config) : null), inject: [BILLING_CONFIG] },
    BillingCheckoutService, BillingPlansService, BillingWebhookService, BillingEffectsService, BillingSchedulerService, BillingReconcilerService,
  ],
  exports: [BillingCheckoutService, BillingPlansService, BillingWebhookService, BillingEffectsService, BillingSchedulerService, BillingReconcilerService, BILLING_CONFIG, ASAAS_CLIENT],
})
export class BillingModule {
  /** Só para testes: cliente falso e configuração fixa no lugar do ambiente. */
  static withClient(client: AsaasClient, config: BillingConfig): DynamicModule {
    return { module: BillingModule, providers: [{ provide: BILLING_CONFIG, useValue: config }, { provide: ASAAS_CLIENT, useValue: client }] };
  }
}
