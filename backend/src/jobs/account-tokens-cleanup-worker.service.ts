import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';

/** Spec Endurecimento E4.5 e E5: apaga tokens de redefinição e pendências de cadastro já sem uso, depois de 1 dia de folga para diagnóstico. */
@Injectable()
export class AccountTokensCleanupWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountTokensCleanupWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  onApplicationBootstrap() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 60 * 60_000);
  }

  /** Devolve quantas linhas foram apagadas, somando as duas tabelas. */
  async purge(): Promise<number> {
    const resets = await this.database.db.execute(sql`
      delete from password_reset_tokens
      where consumed_at < now() - interval '1 day'
         or superseded_at < now() - interval '1 day'
         or expires_at < now() - interval '1 day'
      returning id`);
    const signups = await this.database.db.execute(sql`
      delete from signup_requests
      where consumed_at < now() - interval '1 day'
         or expires_at < now() - interval '1 day'
      returning id`);
    return resets.length + signups.length;
  }

  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.purge()
      .then(() => undefined)
      .catch(() => { this.logger.error({ event: 'account_tokens_cleanup_failed' }); })
      .finally(() => { this.running = null; });
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }
}
