import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { receivables, saleInstallments, sales } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { requirePermission, type Actor } from '../permissions/actor.js';
import { FinanceReadService } from './finance-read.service.js';
import type { FinanceDateUpdateInput } from './finance.schemas.js';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export type SaleDatesChangedLog = {
  event: 'sale_dates_changed';
  companyId: string;
  saleId: string;
  installmentId: string;
  userId: string;
  soldOnChanged: boolean;
  dueOnChanged: boolean;
  soldOnBefore: string | null;
  soldOnAfter: string;
  dueOnBefore: string | null;
  dueOnAfter: string | null;
};

@Injectable()
export class FinanceDatesService {
  private readonly logger = new Logger(FinanceDatesService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(FinanceReadService) private readonly finance: FinanceReadService,
  ) {}

  async update(actor: Actor, saleId: string, installmentId: string, input: FinanceDateUpdateInput, entry: string) {
    const log = await this.database.db.transaction((tx) => this.updateInTx(tx, actor, saleId, installmentId, input, entry));
    if (log) this.logger.log(log);
    return this.finance.detail(actor.companyId, saleId);
  }

  /** Alteração de datas da venda confirmada pelo Financeiro e pelo Nero. O chamador emite o log. */
  async updateInTx(tx: Tx, actor: Actor, saleId: string, installmentId: string, input: FinanceDateUpdateInput, entry: string): Promise<SaleDatesChangedLog | null> {
    const companyId = actor.companyId;
    requirePermission(actor, 'finance.edit_dates', entry);
    const [sale] = await tx.select({ status: sales.status, version: sales.version, soldOn: sales.soldOn })
      .from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, saleId))).for('update').limit(1);
    if (!sale || sale.status !== 'CONFIRMED') throw new NotFoundException('Venda confirmada não encontrada no Financeiro');
    if (sale.version !== input.expectedVersion) throw new ConflictException('Pedido alterado. Atualize os dados antes de salvar as datas.');

    const [installment] = await tx.select({ dueOn: saleInstallments.dueOn, initialReceivedOn: saleInstallments.initialReceivedOn })
      .from(saleInstallments).where(and(
        eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, saleId), eq(saleInstallments.id, installmentId),
      )).for('update').limit(1);
    const [receivable] = await tx.select({ id: receivables.id })
      .from(receivables).where(and(
        eq(receivables.companyId, companyId), eq(receivables.saleId, saleId), eq(receivables.saleInstallmentId, installmentId),
      )).for('update').limit(1);
    if (!installment || !receivable) throw new NotFoundException('Recebimento não encontrado neste pedido');
    if (installment.initialReceivedOn && input.dueOn !== null) {
      throw new BadRequestException('Recebimento já recebido na venda não possui vencimento');
    }
    if (!installment.initialReceivedOn && input.dueOn === null) {
      throw new BadRequestException('Informe o vencimento deste recebimento');
    }
    const soldOnChanged = sale.soldOn !== input.soldOn;
    const dueOnChanged = installment.dueOn !== input.dueOn;
    if (!soldOnChanged && !dueOnChanged) return null;

    const updatedAt = new Date();
    await tx.update(sales).set({ soldOn: input.soldOn, version: sale.version + 1, updatedAt })
      .where(and(eq(sales.companyId, companyId), eq(sales.id, saleId)));
    if (dueOnChanged) {
      await tx.update(saleInstallments).set({ dueOn: input.dueOn, updatedAt })
        .where(and(eq(saleInstallments.companyId, companyId), eq(saleInstallments.saleId, saleId), eq(saleInstallments.id, installmentId)));
      await tx.update(receivables).set({ dueOn: input.dueOn, updatedAt })
        .where(and(eq(receivables.companyId, companyId), eq(receivables.id, receivable.id)));
    }
    return {
      event: 'sale_dates_changed', companyId, saleId, installmentId, userId: actor.userId,
      soldOnChanged, dueOnChanged, soldOnBefore: sale.soldOn, soldOnAfter: input.soldOn,
      dueOnBefore: installment.dueOn, dueOnAfter: input.dueOn,
    };
  }
}
