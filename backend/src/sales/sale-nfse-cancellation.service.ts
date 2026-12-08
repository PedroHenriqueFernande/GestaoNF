import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, notExists } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { nfseDocumentEvents, nfseDocuments, nfseDps, nfseEvents, receivableMovements, receivables, sales } from '@gestaonf/database/schema';
import { DatabaseService } from '../database/database.module.js';
import { saleFiscalState } from '../fiscal/sale-fiscal-state.js';
import { SalesPaymentsService } from './sales-payments.service.js';
import { SalesService, type SalesTx } from './sales.service.js';

export type SaleEffect = 'SALE_CANCELED' | 'SALE_ALREADY_CANCELED' | 'KEPT_NOT_CONFIRMED' | 'KEPT_IN_PROGRESS' | 'KEPT_ACTIVE_NOTES';

/** Texto do histórico da emissão (Spec Configurações RF1.7). */
export function saleEffectMessage(effect: SaleEffect, orderCode: string, number: string, reversed: number) {
  switch (effect) {
    case 'SALE_CANCELED': return `Venda #${orderCode} cancelada automaticamente após o cancelamento da NFS-e ${number}. ${reversed ? `${reversed} recebimento(s) estornado(s).` : 'Nenhum recebimento a estornar.'}`;
    case 'KEPT_ACTIVE_NOTES': return `Venda #${orderCode} mantida: ainda há NFS-e autorizada para ela.`;
    case 'KEPT_IN_PROGRESS': return `Venda #${orderCode} mantida: há outra solicitação fiscal em andamento para ela.`;
    case 'KEPT_NOT_CONFIRMED': return `Venda #${orderCode} mantida: ela não está confirmada.`;
    case 'SALE_ALREADY_CANCELED': return `Venda #${orderCode} já estava cancelada.`;
  }
}

/**
 * Aplica, em transação própria, o efeito de um cancelamento de NFS-e registrado com a opção "Cancelar nota cancela venda".
 * Travas: proposta → venda → contas a receber (reverseInTx) → negociação (cancelInTx) → evento (marcador, por último).
 * Idempotente pelo marcador `sale_effect`. O autor é quem pediu o cancelamento (D15); a permissão foi conferida no pedido.
 */
@Injectable()
export class SaleNfseCancellationService {
  private readonly logger = new Logger(SaleNfseCancellationService.name);
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(SalesPaymentsService) private readonly payments: SalesPaymentsService,
  ) {}

  async apply(companyId: string, eventId: string): Promise<'DONE'> {
    const result = await this.database.db.transaction(tx => this.applyInTx(tx, companyId, eventId));
    if (result) this.logger.log({ event: 'nfse_sale_auto_cancel', companyId, eventId, ...result });
    return 'DONE';
  }

  private async applyInTx(tx: SalesTx, companyId: string, eventId: string) {
    const [row] = await tx.select({ event: nfseDocumentEvents, document: nfseDocuments, dps: nfseDps }).from(nfseDocumentEvents)
      .innerJoin(nfseDocuments, and(eq(nfseDocuments.companyId, companyId), eq(nfseDocuments.id, nfseDocumentEvents.documentId)))
      .innerJoin(nfseDps, and(eq(nfseDps.companyId, companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
      .where(and(eq(nfseDocumentEvents.companyId, companyId), eq(nfseDocumentEvents.id, eventId))).limit(1);
    if (!row || !row.event.cancelSale || row.event.status !== 'REGISTERED' || row.document.status !== 'CANCELLED' || !row.dps.sourceSaleId) {
      this.logger.warn({ event: 'nfse_sale_auto_cancel_ignored', companyId, eventId });
      return null;
    }
    if (row.event.saleEffect) return null;
    const saleId = row.dps.sourceSaleId;
    const { sale } = await this.sales.lockSaleAndProposalInTx(tx, companyId, saleId);
    // Relido sob a trava da venda: duas execuções do mesmo evento se serializam aqui.
    const [current] = await tx.select({ saleEffect: nfseDocumentEvents.saleEffect }).from(nfseDocumentEvents).where(eq(nfseDocumentEvents.id, eventId)).limit(1);
    if (current.saleEffect) return null;

    const effect = await this.decide(tx, companyId, sale, eventId);
    const requesterId = row.event.createdByUserId;
    let reversed = 0;
    if (effect === 'SALE_CANCELED') {
      for (const movement of await this.unreversedReceipts(tx, companyId, saleId)) {
        await this.payments.reverseInTx(tx, companyId, saleId, movement.id, requesterId, randomUUID(), `NFS-e ${row.document.number} cancelada`);
        reversed += 1;
      }
      await this.sales.cancelInTx(tx, companyId, saleId, requesterId, sale.version, `Cancelamento automático: NFS-e ${row.document.number} cancelada.`, { ignoreSaleEffectOf: eventId });
    }
    const [marked] = await tx.update(nfseDocumentEvents).set({ saleEffect: effect, saleEffectAt: new Date(), updatedAt: new Date() })
      .where(and(eq(nfseDocumentEvents.id, eventId), isNull(nfseDocumentEvents.saleEffect))).returning({ id: nfseDocumentEvents.id });
    if (!marked) throw new Error('O efeito na venda já foi registrado por outra execução.');
    if (row.dps.emissionId) await tx.insert(nfseEvents).values({ companyId, emissionId: row.dps.emissionId, dpsId: row.dps.id, actorUserId: requesterId,
      action: effect === 'SALE_CANCELED' ? 'SALE_AUTO_CANCELED' : 'SALE_AUTO_CANCEL_SKIPPED', message: saleEffectMessage(effect, sale.orderCode, row.document.number, reversed) });
    return { saleId, effect, reversedCount: reversed };
  }

  /** Ordem do RF1.4. Cada nota é tratada sozinha; nunca há estorno parcial (D13). */
  private async decide(tx: SalesTx, companyId: string, sale: typeof sales.$inferSelect, eventId: string): Promise<SaleEffect> {
    if (sale.status === 'CANCELED') return 'SALE_ALREADY_CANCELED';
    if (sale.status !== 'CONFIRMED') return 'KEPT_NOT_CONFIRMED';
    const state = await saleFiscalState(tx, companyId, sale.id, { ignoreSaleEffectOf: eventId });
    if (state.inProgress) return 'KEPT_IN_PROGRESS';
    if (state.activeDocuments.length) return 'KEPT_ACTIVE_NOTES';
    return 'SALE_CANCELED';
  }

  private unreversedReceipts(tx: SalesTx, companyId: string, saleId: string) {
    const reversal = alias(receivableMovements, 'reversal');
    return tx.select({ id: receivableMovements.id }).from(receivableMovements)
      .innerJoin(receivables, and(eq(receivables.companyId, companyId), eq(receivables.id, receivableMovements.receivableId)))
      .where(and(eq(receivableMovements.companyId, companyId), eq(receivables.saleId, saleId), eq(receivableMovements.kind, 'RECEIPT'),
        notExists(tx.select({ id: reversal.id }).from(reversal).where(eq(reversal.reversesMovementId, receivableMovements.id)))))
      .orderBy(asc(receivableMovements.recordedAt), asc(receivableMovements.id));
  }
}
