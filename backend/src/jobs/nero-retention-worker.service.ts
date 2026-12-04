import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { NeroRetentionService } from '../assistant/nero-retention.service.js';

/** Aplica a retenção de 30 dias do conteúdo do Nero e do WhatsApp. */
@Injectable()
export class NeroRetentionWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NeroRetentionWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  constructor(@Inject(NeroRetentionService) private readonly retention: NeroRetentionService) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), 3_600_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.retention.run()
      .then((report) => {
        if (Object.values(report).some((count) => count > 0)) this.logger.log({ event: 'nero_retention', ...report });
      })
      .catch((error) => this.logger.error({ event: 'nero_retention_failed', errorType: error instanceof Error ? error.name : 'Unknown' }))
      .finally(() => { this.running = null; });
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
