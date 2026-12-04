// backend/src/assistant/tools/date-operations.ts
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { saleInstallments } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { FinanceDatesService } from '../../finance/finance-dates.service.js';
import { brDate, isoDate, lockSaleForWrite, orderNumber } from './sale-support.js';
import type { WriteOperation } from './types.js';
import { VERSION_CONFLICT_MESSAGE } from './write-support.js';

const datesArgs = z.object({ numero_pedido: orderNumber, parcela: z.number().int().positive().optional(), vencimento: isoDate.optional(), data_venda: isoDate.optional() })
  .strict().refine((args) => args.vencimento || args.data_venda, 'informe o vencimento ou a data da venda');
type DatesTx = Parameters<FinanceDatesService['updateInTx']>[0];
const day = (value: string | null) => value ? brDate(value) : '(vazio)';

/** Data da venda e vencimento de venda confirmada pelo Nero (D-P1): mesma escrita do "Alterar datas" do Financeiro. */
export function datesOperation(dates: FinanceDatesService): WriteOperation<z.output<typeof datesArgs>> {
  return {
    kind: 'WRITE', name: 'alterar_datas', permission: 'finance.edit_dates', versionScope: 'sale', requiresVersion: true,
    versionKey: (args) => args.numero_pedido,
    description: 'Altera a data da venda e/ou o vencimento de uma parcela de pedido confirmado. dados: {"numero_pedido": "12345", "parcela": 2 (obrigatória para mudar vencimento), "vencimento": "AAAA-MM-DD", "data_venda": "AAAA-MM-DD"}. Mande só o que muda. A data da venda vale para todas as parcelas. Para vários vencimentos, uma operação por parcela na mesma proposta.',
    schema: datesArgs,
    summarize: (args) => `Datas do pedido ${String(args.numero_pedido)}`,
    async execute(tx, ctx, args, options) {
      const sale = await lockSaleForWrite(tx, ctx.companyId, { orderCode: args.numero_pedido });
      if (sale.status === 'DRAFT') throw new ConflictException(`O pedido ${sale.orderCode} é um rascunho. As datas de rascunho mudam junto com o rascunho.`);
      if (sale.status === 'CANCELED') throw new ConflictException('Pedido cancelado não pode ser alterado.');
      const version = String(sale.version);
      if (options.expectedVersion !== undefined && options.expectedVersion !== version) throw new ConflictException(VERSION_CONFLICT_MESSAGE);
      if (args.vencimento && !args.parcela) throw new BadRequestException('Diga em qual parcela o vencimento muda.');
      const number = args.parcela ?? 1;
      const [part] = await tx.select().from(saleInstallments)
        .where(and(eq(saleInstallments.companyId, ctx.companyId), eq(saleInstallments.saleId, sale.id), eq(saleInstallments.number, number))).limit(1);
      if (!part) throw new NotFoundException(`O pedido ${sale.orderCode} não tem a parcela ${number}`);
      // ActionService fornece a transação do lote a toda operação WRITE.
      const log = await dates.updateInTx(tx as DatesTx, ctx.actor, sale.id, part.id,
        { expectedVersion: sale.version, soldOn: args.data_venda ?? sale.soldOn!, dueOn: args.vencimento ?? part.dueOn }, 'tool:alterar_datas');
      if (!log) throw new BadRequestException('As datas informadas já são as atuais.');
      const changes = [
        log.soldOnChanged ? `data da venda ${day(log.soldOnBefore)} → ${day(log.soldOnAfter)} (vale para todas as parcelas)` : null,
        log.dueOnChanged ? `parcela ${number}: vencimento ${day(log.dueOnBefore)} → ${day(log.dueOnAfter)}` : null,
      ].filter(Boolean).join(' · ');
      return {
        entityId: sale.id, label: `Datas do pedido ${sale.orderCode} alteradas`, version, versionKey: sale.orderCode,
        summary: `Datas do pedido ${sale.orderCode} (${sale.customerNameSnapshot}): ${changes}`, logs: [log],
      };
    },
  };
}
