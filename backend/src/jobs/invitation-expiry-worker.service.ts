import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { UsersService } from '../users/users.service.js';
@Injectable()
export class InvitationExpiryWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(InvitationExpiryWorkerService.name);
  constructor(@Inject(UsersService) private readonly users: UsersService) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), 60_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.users.expireDue().then(() => undefined).catch(() => { this.logger.error({ event: 'invitation_expiry_failed' }); }).finally(() => { this.running = null; });
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
