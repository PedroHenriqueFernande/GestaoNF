import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';

@Injectable()
export class PublicLimitsCleanupWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PublicLimitsCleanupWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  onApplicationBootstrap() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 60 * 60_000);
  }

  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.database.db.execute(sql`delete from public_request_limits where started_at < now() - interval '1 day'`)
      .then(() => undefined)
      .catch(() => { this.logger.error({ event: 'public_limits_cleanup_failed' }); })
      .finally(() => { this.running = null; });
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }
}
