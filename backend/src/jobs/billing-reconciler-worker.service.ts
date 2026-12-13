import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { BillingReconcilerService } from '../billing/billing-reconciler.service.js';
import type { BillingConfig } from '../billing/billing.config.js';
import { BILLING_CONFIG } from '../billing/billing.tokens.js';

/** Spec Planos 10 e 15: reconcilia com o Asaas a cada 10 min (cobranças e autorizações incertas, webhook perdido, alertas, retenção da inbox). Desligado com BILLING_ENABLED=false. */
@Injectable()
export class BillingReconcilerWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(BillingReconcilerWorkerService.name);
  constructor(@Inject(BillingReconcilerService) private readonly reconciler: BillingReconcilerService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null) {}
  onApplicationBootstrap() { if (!this.config) return; this.tick(); this.timer = setInterval(() => this.tick(), 10 * 60_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.work().catch(() => { this.logger.error({ event: 'billing_reconciler_worker_failed' }); }).finally(() => { this.running = null; });
  }
  private work() { return this.reconciler.runOnce(new Date()); }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
