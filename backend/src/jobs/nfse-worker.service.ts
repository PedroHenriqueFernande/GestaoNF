import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { integrationOutbox, nfseDocumentEvents, nfseDocuments, nfseDps } from '@gestaonf/database/schema';
import { and, asc, desc, eq, exists, inArray, isNull, like, lt, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import { statusIn } from '../fiscal/company-fiscal-lock.js';
import { NFSE_MESSAGES } from '../fiscal/nfse-messages.js';
import { NfseProcessorService } from '../fiscal/nfse-processor.service.js';
import { NfseEventProcessorService } from '../fiscal/nfse-event-processor.service.js';
import { DPS_IN_PROGRESS, EVENT_IN_PROGRESS } from '../fiscal/sale-fiscal-state.js';
import { SaleNfseCancellationService } from '../sales/sale-nfse-cancellation.service.js';

export type OperatorAlert = {
  event: 'nfse_operator_alert';
  condition: 'DPS_UNKNOWN_EXHAUSTED' | 'DPS_STALE' | 'EVENT_STALE' | 'OUTBOX_FAILED' | 'SALE_EFFECT_STUCK';
  resourceType: 'nfse_dps' | 'nfse_document_event' | 'integration_outbox';
  resourceId: string;
  companyId: string;
};
// Spec §9: varredura a cada 5 minutos; pendência parada há mais de 30 minutos. Teto por condição para não inundar o log.
const ALERT_SCAN_INTERVAL_MS = 5 * 60_000;
const ALERT_STALE_AFTER_MS = 30 * 60_000;
const ALERT_SCAN_LIMIT = 200;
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
    @Inject(SaleNfseCancellationService) private readonly saleCancellation: SaleNfseCancellationService) {}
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
    const db = this.database.db;
    const cutoff = new Date(now.getTime() - ALERT_STALE_AFTER_MS);
    // Ciclo de vida da FAILED: a reconciliação cria tarefa nova; a antiga é encerrada quando o recurso chega ao destino final (last_error preservado).
    const aggregate = integrationOutbox.aggregateId;
    await db.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: now }).where(and(eq(integrationOutbox.state, 'FAILED'), or(
      and(eq(integrationOutbox.topic, 'nfse.process'), exists(db.select({ id: nfseDps.id }).from(nfseDps).where(and(eq(nfseDps.id, aggregate), inArray(nfseDps.status, ['AUTHORIZED', 'REJECTED']))))),
      and(eq(integrationOutbox.topic, 'nfse.event'), exists(db.select({ id: nfseDocumentEvents.id }).from(nfseDocumentEvents).where(and(eq(nfseDocumentEvents.id, aggregate), inArray(nfseDocumentEvents.status, ['REGISTERED', 'REJECTED']))))),
      and(eq(integrationOutbox.topic, 'nfse.archive'), exists(db.select({ id: nfseDocuments.id }).from(nfseDocuments).where(and(eq(nfseDocuments.id, aggregate), eq(nfseDocuments.archiveStatus, 'ARCHIVED'))))),
    )));
    // Os predicados de status usam `statusIn` (literais): só assim o plano genérico usa os índices parciais da 0069.
    const [exhausted, staleDps, staleEvents, failed, discardable, stuckSaleEffects] = await Promise.all([
      db.select({ id: nfseDps.id, companyId: nfseDps.companyId }).from(nfseDps).where(and(eq(nfseDps.status, 'UNKNOWN'), isNull(nfseDps.nextActionAt))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: nfseDps.id, companyId: nfseDps.companyId }).from(nfseDps).where(and(statusIn(nfseDps.status, DPS_IN_PROGRESS), lt(nfseDps.updatedAt, cutoff))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: nfseDocumentEvents.id, companyId: nfseDocumentEvents.companyId }).from(nfseDocumentEvents).where(and(statusIn(nfseDocumentEvents.status, EVENT_IN_PROGRESS), lt(nfseDocumentEvents.updatedAt, cutoff))).limit(ALERT_SCAN_LIMIT),
      db.select({ id: integrationOutbox.id, topic: integrationOutbox.topic, payload: integrationOutbox.payload }).from(integrationOutbox).where(and(like(integrationOutbox.topic, 'nfse.%'), eq(integrationOutbox.state, 'FAILED'))).orderBy(desc(integrationOutbox.createdAt)).limit(ALERT_SCAN_LIMIT),
      db.select({ dpsId: nfseDps.id, companyId: nfseDps.companyId, lastError: nfseDps.lastError }).from(integrationOutbox)
        .innerJoin(nfseDps, eq(nfseDps.id, integrationOutbox.aggregateId))
        .where(and(eq(integrationOutbox.topic, 'nfse.process'), eq(integrationOutbox.state, 'FAILED'), statusIn(nfseDps.status, ['RESERVED', 'READY']), isNull(nfseDps.sentAt)))
        .orderBy(asc(integrationOutbox.createdAt)).limit(ALERT_SCAN_LIMIT),
      // Efeito na venda pendente há mais de 30 min (Spec Configurações RF1.8). Literais no predicado para usar o índice parcial da 0073.
      db.select({ id: nfseDocumentEvents.id, companyId: nfseDocumentEvents.companyId }).from(nfseDocumentEvents)
        .where(and(sql`${nfseDocumentEvents.cancelSale}`, statusIn(nfseDocumentEvents.status, ['REGISTERED']), isNull(nfseDocumentEvents.saleEffect), lt(nfseDocumentEvents.processedAt, cutoff)))
        .limit(ALERT_SCAN_LIMIT),
    ]);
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
    const job = await this.database.db.transaction(async tx => {
      const [next] = await tx.select().from(integrationOutbox).where(and(inArray(integrationOutbox.topic, ['nfse.process', 'nfse.archive', 'nfse.event', 'nfse.sale_cancel']), or(and(eq(integrationOutbox.state, 'PENDING'), lte(integrationOutbox.availableAt, new Date())), and(eq(integrationOutbox.state, 'PUBLISHED'), lt(integrationOutbox.publishedAt, new Date(Date.now() - 240000)))))).orderBy(asc(integrationOutbox.createdAt)).for('update', { skipLocked: true }).limit(1);
      if (!next) return null;
      const [claimed] = await tx.update(integrationOutbox).set({ state: 'PUBLISHED', attempts: next.attempts + 1, publishedAt: new Date(), lastError: null }).where(eq(integrationOutbox.id, next.id)).returning();
      return claimed;
    });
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
      await this.database.db.update(integrationOutbox).set({ state: retry ? 'PENDING' : failed ? 'FAILED' : 'COMPLETED', availableAt: new Date(Date.now() + delay), completedAt: retry || failed ? null : new Date(),
        ...(failed ? { lastError: 'Pedido de evento sem conexão com a SEFIN depois das tentativas automáticas.' } : {}) }).where(eq(integrationOutbox.id, job.id));
      if (result === 'UNKNOWN' && job.topic === 'nfse.event') await this.database.db.update(nfseDocumentEvents).set({ nextActionAt: retry ? new Date(Date.now() + delay) : null }).where(and(eq(nfseDocumentEvents.companyId, companyId), eq(nfseDocumentEvents.id, String(job.payload.eventId)), eq(nfseDocumentEvents.status, 'UNKNOWN')));
      else if (result === 'UNKNOWN') await this.database.db.update(nfseDps).set({ nextActionAt: retry ? new Date(Date.now() + delay) : null }).where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.id, String(job.payload.dpsId)), eq(nfseDps.status, 'UNKNOWN')));
    } catch {
      // O efeito na venda nunca vai para FAILED (RF1.8): espera crescente até 15 min; o alerta SALE_EFFECT_STUCK avisa o operador.
      const saleEffect = job.topic === 'nfse.sale_cancel';
      await this.database.db.update(integrationOutbox).set(saleEffect
        ? { state: 'PENDING', availableAt: new Date(Date.now() + Math.min(900000, 15000 * 2 ** Math.min(job.attempts, 6))), lastError: 'Efeito na venda pendente. Nova tentativa automática.' }
        : { state: job.attempts < 8 ? 'PENDING' : 'FAILED', availableAt: new Date(Date.now() + 60000), lastError: 'Processamento fiscal pendente. Consulte o recurso fiscal.' }).where(eq(integrationOutbox.id, job.id));
    }
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
}
