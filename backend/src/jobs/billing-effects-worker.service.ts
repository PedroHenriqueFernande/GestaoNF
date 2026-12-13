import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { BillingEffectsService } from '../billing/billing-effects.service.js';
import type { BillingConfig } from '../billing/billing.config.js';
import { BILLING_CONFIG } from '../billing/billing.tokens.js';

/** Spec Planos 10: executa os efeitos externos pendentes a cada 5 s. Arrendamento por available_at (2 min) com SKIP LOCKED; o run consulta o Asaas antes de repetir. Desligado com BILLING_ENABLED=false. */
@Injectable()
export class BillingEffectsWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(BillingEffectsWorkerService.name);
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(BillingEffectsService) private readonly effects: BillingEffectsService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null) {}
  onApplicationBootstrap() { if (!this.config) return; this.tick(); this.timer = setInterval(() => this.tick(), 5_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.work().catch(() => { this.logger.error({ event: 'billing_effects_worker_failed' }); }).finally(() => { this.running = null; });
  }
  private async work() {
    const claimed = await this.database.db.execute<{ id: string }>(sql`UPDATE billing_effects SET available_at = now() + interval '2 minutes'
      WHERE id IN (SELECT id FROM billing_effects WHERE state = 'PENDING' AND available_at <= now() ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT 20)
      RETURNING id`);
    for (const { id } of claimed) await this.effects.run(id, new Date());
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
