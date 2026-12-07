import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { WahaPdfStagingService } from '../assistant/documents/waha-pdf-staging.service.js';

export const WAHA_PDF_SWEEP_INTERVAL_MS = 300_000;

/** Varre os PDFs preparados do WAHA na inicialização e a cada cinco minutos, sem sobreposição de ciclos. */
@Injectable()
export class WahaPdfStagingWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WahaPdfStagingWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  constructor(@Inject(WahaPdfStagingService) private readonly staging: WahaPdfStagingService) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), WAHA_PDF_SWEEP_INTERVAL_MS); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.staging.sweep()
      .then(() => undefined)
      .catch((error) => this.logger.error({ event: 'waha_pdf_staging_sweep_failed', errorType: error instanceof Error ? error.name : 'Unknown' }))
      .finally(() => { this.running = null; });
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
