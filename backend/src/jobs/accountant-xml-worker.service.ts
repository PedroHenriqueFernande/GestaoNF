// backend/src/jobs/accountant-xml-worker.service.ts
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AccountantXmlDeliveryService } from '../fiscal/accountant-xml-delivery.service.js';

/** Envio automático dos XMLs ao contador: tenta de hora em hora; a janela (dias 1 a 5, após 06h locais) é decidida no serviço. Empresas com a chave `accountantXmlAutoSend` desligada ficam de fora. */
@Injectable()
export class AccountantXmlWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountantXmlWorkerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  constructor(@Inject(AccountantXmlDeliveryService) private readonly deliveries: AccountantXmlDeliveryService) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), 3_600_000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.deliveries.runMonthlyAutomation()
      .then((report) => { if (Object.values(report).some((value) => value > 0)) this.logger.log({ event: 'accountant_xml_automation', ...report }); })
      .catch((error: unknown) => this.logger.error({ event: 'accountant_xml_automation_failed', errorType: error instanceof Error ? error.name : 'Unknown' }))
      .finally(() => { this.running = null; });
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
