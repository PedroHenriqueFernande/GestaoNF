import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { nfseDocumentEvents, nfseDps } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import { NFSE_MESSAGES } from '../fiscal/nfse-messages.js';
import { NfseProcessorService } from '../fiscal/nfse-processor.service.js';
import { NfseEventProcessorService } from '../fiscal/nfse-event-processor.service.js';
import { NfseAlertCandidates } from '../fiscal/nfse-alert-candidates.js';
import { SaleNfseCancellationService } from '../sales/sale-nfse-cancellation.service.js';
import { NfseOutbox } from './nfse-outbox.js';

export type OperatorAlert = {
  event: 'nfse_operator_alert';
  condition: 'DPS_UNKNOWN_EXHAUSTED' | 'DPS_STALE' | 'EVENT_STALE' | 'OUTBOX_FAILED' | 'SALE_EFFECT_STUCK';
  resourceType: 'nfse_dps' | 'nfse_document_event' | 'integration_outbox';
  resourceId: string;
  companyId: string;
};
// Spec §9: varredura a cada 5 minutos (prazo de 30 min e teto em nfse-alert-candidates.ts).
const ALERT_SCAN_INTERVAL_MS = 5 * 60_000;
const alertKey = (alert: OperatorAlert) => `${alert.condition}:${alert.resourceType}:${alert.resourceId}`;

/** R25 (Spec RLS 01): o processamento de cada item roda no contexto de job da empresa da linha reservada. */
function inCompany<T>(companyId: string, fn: () => PromiseLike<T>): Promise<T> {
  return runWithContext({ kind: 'job', userId: null, companyIds: [companyId] }, fn);
}

@Injectable()
export class NfseWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<void> | null = null;
  private stopping = false;
  private readonly logger = new Logger(NfseWorkerService.name);
  /** Ocorrências já registradas. Um worker só (Spec §9): depois de reiniciar, cada ocorrência ativa é registrada uma vez de novo. */
  private readonly alerted = new Set<string>();
  private lastAlertScan = 0;
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(NfseProcessorService) private readonly processor: NfseProcessorService, @Inject(NfseEventProcessorService) private readonly events: NfseEventProcessorService,
    @Inject(SaleNfseCancellationService) private readonly saleCancellation: SaleNfseCancellationService,
    @Inject(NfseOutbox) private readonly outbox: NfseOutbox, @Inject(NfseAlertCandidates) private readonly candidates: NfseAlertCandidates) {}
  onApplicationBootstrap() { this.tick(); this.timer = setInterval(() => this.tick(), 1000); }
  private tick() {
    if (this.running || this.stopping) return;
    this.running = this.cycle().catch(() => this.logger.error({ event: 'nfse_worker_failed' })).finally(() => { this.running = null; });
  }
  private async cycle() {
    await this.dispatchOne();
    if (Date.now() - this.lastAlertScan < ALERT_SCAN_INTERVAL_MS) return;
    this.lastAlertScan = Date.now();
    await this.scanAlerts();
  }

  /** Registra `nfse_operator_alert` (só IDs) para cada ocorrência nova e descarta a DPS cujo `nfse.process` falhou sem envio (D14). */
  async scanAlerts(now = new Date()): Promise<OperatorAlert[]> {
    // R2 (Spec RLS 05): a varredura atravessa empresas e roda no system; o descarte abaixo continua por item, no contexto da empresa.
    await this.outbox.completeFinishedFailures(now);
    const { exhausted, staleDps, staleEvents, failed, discardable, stuckSaleEffects } = await this.candidates.scan(now);
    // D14 por outbox FAILED: candidatos próprios, sem disputar o teto do alerta. Pré-condições só no descarte (indício de envio = recusa).
    for (const row of discardable) await inCompany(row.companyId, () => this.processor.discardUnsentDps(row.companyId, row.dpsId, row.lastError ?? 'O processamento da nota foi interrompido antes do envio. Nada foi emitido.'));
    const alert = (condition: OperatorAlert['condition'], resourceType: OperatorAlert['resourceType']) => (row: { id: string; companyId: string }): OperatorAlert =>
      ({ event: 'nfse_operator_alert', condition, resourceType, resourceId: row.id, companyId: row.companyId });
    const found = [
      ...exhausted.map(alert('DPS_UNKNOWN_EXHAUSTED', 'nfse_dps')),
      ...staleDps.map(alert('DPS_STALE', 'nfse_dps')),
      ...staleEvents.map(alert('EVENT_STALE', 'nfse_document_event')),
      ...stuckSaleEffects.map(alert('SALE_EFFECT_STUCK', 'nfse_document_event')),
      ...failed.map(job => alert('OUTBOX_FAILED', 'integration_outbox')({ id: job.id, companyId: String(job.payload.companyId ?? '') })),
    ];
    const fresh = found.filter(item => !this.alerted.has(alertKey(item)));
    // Só as ocorrências ainda ativas ficam no conjunto; uma condição que some e volta é registrada de novo.
    this.alerted.clear();
    for (const item of found) this.alerted.add(alertKey(item));
    for (const item of fresh) this.logger.error(item);
    return fresh;
  }

  async dispatchOne() {
    // R1 (Spec RLS 05): o claim atravessa empresas e fica no system; o processamento roda no app, no contexto da empresa da linha (R25).
    const job = await this.outbox.claimNext();
    if (!job) return;
    const companyId = String(job.payload.companyId ?? '');
    try {
      const result = await inCompany(companyId, async () => job.topic === 'nfse.sale_cancel' ? await this.saleCancellation.apply(companyId, String(job.payload.eventId ?? ''))
        : job.topic === 'nfse.archive' ? (await this.processor.archive(companyId, String(job.payload.documentId ?? '')), 'DONE')
        : job.topic === 'nfse.event' ? await this.events.process(companyId, String(job.payload.eventId ?? ''))
        : await this.processor.process(companyId, String(job.payload.dpsId ?? '')));
      const exhausted = job.attempts >= 8;
      const retry = result === 'WAIT' || (result === 'UNKNOWN' || result === 'RETRY') && !exhausted;
      const delay = result === 'WAIT' ? 5000 : Math.min(900000, 15000 * 2 ** Math.min(job.attempts, 6));
      // D14: conexão sem envio esgotada. A DPS é descartada; o evento de documento não é descartável e vai para FAILED (alerta, seção 9).
      if (result === 'RETRY' && exhausted && job.topic === 'nfse.process') await inCompany(companyId, () => this.processor.discardUnsentDps(companyId, String(job.payload.dpsId ?? ''), NFSE_MESSAGES.SEFIN_CONNECTION));
      const failed = result === 'RETRY' && exhausted && job.topic === 'nfse.event';
      await this.outbox.settle(job.id, { state: retry ? 'PENDING' : failed ? 'FAILED' : 'COMPLETED', availableAt: new Date(Date.now() + delay), completedAt: retry || failed ? null : new Date(),
        ...(failed ? { lastError: 'Pedido de evento sem conexão com a SEFIN depois das tentativas automáticas.' } : {}) });
      // B1 (Spec RLS 05, R3): o reagendamento da reconciliação grava em tabela fiscal; roda no contexto de job da empresa da linha.
      if (result === 'UNKNOWN') await inCompany(companyId, async () => {
        const nextActionAt = retry ? new Date(Date.now() + delay) : null;
        if (job.topic === 'nfse.event') await this.database.db.update(nfseDocumentEvents).set({ nextActionAt })
          .where(and(eq(nfseDocumentEvents.companyId, companyId), eq(nfseDocumentEvents.id, String(job.payload.eventId)), eq(nfseDocumentEvents.status, 'UNKNOWN')));
        else await this.database.db.update(nfseDps).set({ nextActionAt })
          .where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.id, String(job.payload.dpsId)), eq(nfseDps.status, 'UNKNOWN')));
      });
    } catch {
      // O efeito na venda nunca vai para FAILED (RF1.8): espera crescente até 15 min; o alerta SALE_EFFECT_STUCK avisa o operador.
      const saleEffect = job.topic === 'nfse.sale_cancel';
      await this.outbox.settle(job.id, saleEffect
        ? { state: 'PENDING', availableAt: new Date(Date.now() + Math.min(900000, 15000 * 2 ** Math.min(job.attempts, 6))), lastError: 'Efeito na venda pendente. Nova tentativa automática.' }
        : { state: job.attempts < 8 ? 'PENDING' : 'FAILED', availableAt: new Date(Date.now() + 60000), lastError: 'Processamento fiscal pendente. Consulte o recurso fiscal.' });
    }
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
