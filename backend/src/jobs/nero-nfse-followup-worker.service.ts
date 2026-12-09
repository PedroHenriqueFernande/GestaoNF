import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { NeroNfseFollowupService } from '../assistant/fiscal/nfse-followup.service.js';

/** Avisos de desfecho da NFS-e pedida pelo Nero (Spec Nero NFS-e 9.3): uma rodada a cada 5 s, nunca duas ao mesmo tempo no processo. */
@Injectable()
export class NeroNfseFollowupWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NeroNfseFollowupWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  constructor(@Inject(NeroNfseFollowupService) private readonly followups: NeroNfseFollowupService) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), 5_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.followups.sweep()
      .then(() => undefined)
      .catch((error: unknown) => this.logger.error({ event: 'nero_nfse_followup_sweep_failed', errorType: error instanceof Error ? error.name : 'Unknown' }))
      .finally(() => { this.running = null; });
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
