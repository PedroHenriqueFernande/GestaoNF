import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { BillingWebhookService } from '../billing/billing-webhook.service.js';
import type { BillingConfig } from '../billing/billing.config.js';
import { BILLING_CONFIG } from '../billing/billing.tokens.js';

/** Spec Planos 10: processa a inbox a cada 2 s. Arrendamento por next_attempt_at (2 min) com SKIP LOCKED; o process é idempotente. Desligado com BILLING_ENABLED=false. */
@Injectable()
export class BillingWebhookWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(BillingWebhookWorkerService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(BillingWebhookService) private readonly webhooks: BillingWebhookService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null) {}
  onApplicationBootstrap() { if (!this.config) return; this.tick(); this.timer = setInterval(() => this.tick(), 2_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.work().catch(() => { this.logger.error({ event: 'billing_webhook_worker_failed' }); }).finally(() => { this.running = null; });
  }
  private async work() {
    const claimed = await this.database.db.execute<{ id: string }>(sql`UPDATE billing_webhook_events SET next_attempt_at = now() + interval '2 minutes'
      WHERE id IN (SELECT id FROM billing_webhook_events WHERE state = 'PENDING' AND next_attempt_at <= now() ORDER BY received_at FOR UPDATE SKIP LOCKED LIMIT 20)
      RETURNING id`);
    for (const { id } of claimed) await this.webhooks.process(id, new Date());
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
