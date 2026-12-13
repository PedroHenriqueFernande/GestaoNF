import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { BillingSchedulerService } from '../billing/billing-scheduler.service.js';
import type { BillingConfig } from '../billing/billing.config.js';
import { BILLING_CONFIG } from '../billing/billing.tokens.js';

/** Spec Planos 10: agenda a cada 1 h (instruções, perdão, cancelamento, expiração de pendentes). Idempotente; o acesso nunca depende dela. Desligado com BILLING_ENABLED=false. */
@Injectable()
export class BillingSchedulerWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(BillingSchedulerWorkerService.name);
  constructor(@Inject(BillingSchedulerService) private readonly scheduler: BillingSchedulerService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null) {}
  onApplicationBootstrap() { if (!this.config) return; this.tick(); this.timer = setInterval(() => this.tick(), 60 * 60_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.work().catch(() => { this.logger.error({ event: 'billing_scheduler_worker_failed' }); }).finally(() => { this.running = null; });
  }
  private work() { return this.scheduler.runOnce(new Date()); }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
