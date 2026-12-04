// backend/src/assistant/tools/sale-edit-operation.ts
import { BadRequestException, ConflictException } from '@nestjs/common';
import { can } from '../../permissions/actor.js';
import { updateConfirmedSaleSchema, updateSaleSchema } from '../../sales/sales.schemas.js';
import type { SalesService, SalesTx } from '../../sales/sales.service.js';
import { applySalePatch, patchArgs, type PatchArgs } from './sale-patch.js';
import { describeSaleChanges, SALE_LINE_BUDGET } from './sale-summary.js';
import { lockSaleForWrite, money } from './sale-support.js';
import type { WriteOperation } from './types.js';
import { VERSION_CONFLICT_MESSAGE } from './write-support.js';

/** Edição de rascunho ou venda confirmada por mudanças (D-N2). As travas ficam no domínio; o resumo vem das linhas gravadas (D-N9). */
export function editSaleOperation(salesService: SalesService): WriteOperation<PatchArgs> {
  return {
    kind: 'WRITE', name: 'alterar_venda', permission: 'sales.create', versionScope: 'sale', requiresVersion: true,
    versionKey: (args) => args.numero_pedido,
    description: 'Altera um pedido (rascunho ou confirmado). Mande só o que muda. dados: {"numero_pedido": "12345", "cliente_id": id, "data": "AAAA-MM-DD", "os": texto ou null para apagar, "observacoes": texto ou null para apagar, "itens": {"incluir": [{"servico_id": id, "quantidade": "1", "valor_unitario": "100.00", "desconto": null, "descricao": null}], "alterar": [{"item": 2, "quantidade": "2", "valor_unitario": "120.00", "desconto": "10.00", "descricao": "texto"}], "remover": [3]}, "parcelas": {"incluir": [{"forma": PIX|DINHEIRO|CARTAO_CREDITO|CARTAO_DEBITO|BOLETO|TRANSFERENCIA|OUTRO, "valor": "100.00", "vencimento": "AAAA-MM-DD" ou "recebida_em": "AAAA-MM-DD"}], "alterar": [{"parcela": 1, "forma": ..., "valor": ..., "vencimento": ...}], "remover": [2]}}. Itens e parcelas pelo número de consultar_venda. Em rascunho, use recebida_em em parcelas.alterar para marcar uma parcela como recebida. Em pedido confirmado, pagamento de parcela existente é pela baixa e as parcelas precisam somar o total.',
    schema: patchArgs,
    summarize: (args) => `Alterar pedido ${String(args.numero_pedido)}`,
    async execute(tx, ctx, args, options) {
      const sale = await lockSaleForWrite(tx, ctx.companyId, { orderCode: args.numero_pedido });
      if (sale.status === 'CANCELED') throw new ConflictException('Pedido cancelado não pode ser alterado.');
      if (options.expectedVersion !== undefined && options.expectedVersion !== String(sale.version)) throw new ConflictException(VERSION_CONFLICT_MESSAGE);
      // O ActionService fornece a transação do lote a cada operação WRITE.
      const saleTx = tx as SalesTx;
      const before = await salesService.getInTx(saleTx, ctx.companyId, sale.id);
      const canChangePrice = can(ctx.actor, 'sales.change_price');
      const patch = applySalePatch(before, args, { canChangePrice });
      const after = patch.kind === 'DRAFT'
        ? await salesService.updateDraftInTx(saleTx, ctx.actor, sale.id, updateSaleSchema.parse({ ...patch.input, expectedVersion: sale.version }), 'tool:alterar_venda')
        : await salesService.updateConfirmedInTx(saleTx, ctx.actor, sale.id, updateConfirmedSaleSchema.parse({ ...patch.input, expectedVersion: sale.version }), 'tool:alterar_venda', { preserveCustomerSnapshot: true });
      const changes = describeSaleChanges(before, after, patch.map);
      if (!changes.length) throw new BadRequestException(`Nada muda no pedido ${sale.orderCode} com esses dados.`);
      const summary = `Alterar pedido ${sale.orderCode} (${before.customerNameSnapshot}, ${sale.status === 'DRAFT' ? 'rascunho' : 'confirmado'}): ${changes.join(' · ')}`;
      if (summary.length > SALE_LINE_BUDGET) {
        throw new BadRequestException('Essa alteração tem mudanças demais para um resumo no WhatsApp. Divida em partes (por exemplo, itens primeiro e parcelas depois) ou faça pelo GestãoNF.');
      }
      return {
        entityId: sale.id, label: `Pedido ${sale.orderCode} alterado — ${after.customerNameSnapshot} — ${money(after.totalAmount)}`,
        version: String(sale.version), versionKey: sale.orderCode, summary,
        confirmationKey: patch.dependsOnDiscountPermission ? `omitted-discount:${canChangePrice ? 'unchanged' : 'proportional'}` : undefined,
      };
    },
  };
}
