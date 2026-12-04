// backend/src/assistant/tools/sale-draft-operations.ts
import { ConflictException } from '@nestjs/common';
import { crmProposals } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { proposalCode } from '../../crm/proposal-money.js';
import type { SalesService, SalesTx } from '../../sales/sales.service.js';
import { itemCriacao, parcelaCriacao, text, toSaleInput } from './sale-operations.js';
import { crmConfirmedLine, saleLine } from './sale-summary.js';
import { isoDate, lockSaleForWrite, money, orderNumber } from './sale-support.js';
import type { WriteOperation } from './types.js';
import { VERSION_CONFLICT_MESSAGE } from './write-support.js';

const draftArgs = z.object({
  cliente_id: z.uuid(), data: isoDate.nullish(), itens: z.array(itemCriacao).min(1).max(20),
  parcelas: z.array(parcelaCriacao).max(12).default([]), os: text(40), observacoes: text(2000),
}).strict();

/** Rascunho pelo Nero (D-P3, D-P4): cliente e pelo menos um serviço; data e pagamento podem ficar para depois. */
export function createDraftOperation(salesService: SalesService): WriteOperation<z.output<typeof draftArgs>> {
  return {
    kind: 'WRITE', name: 'criar_rascunho', permission: 'sales.create',
    description: 'Salva uma venda em rascunho, sem efeito financeiro. Use só quando o usuário pedir ou aceitar deixar em rascunho. dados: {"cliente_id": id de buscar_clientes ou {"$ref": n}, "data": "AAAA-MM-DD" ou null, "itens": [{"servico_id": id ou {"$ref": n}, "quantidade": "1", "valor_unitario": "5000.00", "desconto": null, "descricao": null}], "parcelas": [] ou [{"forma": PIX|DINHEIRO|CARTAO_CREDITO|CARTAO_DEBITO|BOLETO|TRANSFERENCIA|OUTRO, "valor": "2500.00", "vencimento": "AAAA-MM-DD" ou "recebida_em": "AAAA-MM-DD"}], "os": null, "observacoes": null}. As parcelas podem não somar o total ainda.',
    schema: draftArgs,
    summarize: (args) => `Novo rascunho com ${Array.isArray(args.itens) ? args.itens.length : 0} item(ns)`,
    async execute(tx, ctx, args, options) {
      // O ActionService fornece a transação do lote a cada operação WRITE.
      const saleTx = tx as SalesTx;
      const sale = await salesService.createDraftRetryingInTx(saleTx, ctx.actor, options.idempotencyKey, toSaleInput(args, { requireBalanced: false }), 'tool:criar_rascunho');
      const detail = await salesService.getInTx(saleTx, ctx.companyId, sale.id);
      const issues = await salesService.confirmationIssuesInTx(saleTx, ctx.companyId, sale.id);
      const pending = issues.length ? ` · Falta para confirmar: ${issues.map((issue) => issue.message).join(' ')}` : '';
      return {
        entityId: sale.id, label: `Rascunho ${sale.orderCode} — ${sale.customerNameSnapshot} — ${money(sale.totalAmount)}`,
        summary: `${saleLine(detail, detail.items, detail.installments, args.itens.map((item) => item.descricao), 'Rascunho')}${pending}`,
      };
    },
  };
}

const saleRef = z.object({ numero_pedido: orderNumber }).strict();

function assertVersion(actual: number, expected: string | undefined) {
  if (expected !== undefined && String(actual) !== expected) throw new ConflictException(VERSION_CONFLICT_MESSAGE);
}

/** Confirma um rascunho, inclusive de proposta (D-P5): o resumo mostra o efeito no CRM calculado pelo domínio. */
export function confirmSaleOperation(salesService: SalesService): WriteOperation<z.output<typeof saleRef>> {
  return {
    kind: 'WRITE', name: 'confirmar_venda', permission: 'sales.create', versionScope: 'sale', requiresVersion: true,
    versionKey: (args) => args.numero_pedido,
    description: 'Confirma um pedido em rascunho, gerando as contas a receber. dados: {"numero_pedido": "12345"}. Consulte as pendências no pedido. Se faltar algo e alterar_venda estiver disponível, complete antes na mesma proposta.',
    schema: saleRef,
    summarize: (args) => `Confirmar pedido ${String(args.numero_pedido)}`,
    async execute(tx, ctx, args, options) {
      const sale = await lockSaleForWrite(tx, ctx.companyId, { orderCode: args.numero_pedido });
      if (sale.status === 'CONFIRMED') throw new ConflictException(`O pedido ${sale.orderCode} já está confirmado.`);
      if (sale.status === 'CANCELED') throw new ConflictException(`O pedido ${sale.orderCode} está cancelado e não pode ser confirmado.`);
      assertVersion(sale.version, options.expectedVersion);
      const saleTx = tx as SalesTx;
      const { crm } = await salesService.confirmDraftInTx(saleTx, ctx.actor, sale.id, sale.version, 'tool:confirmar_venda');
      const detail = await salesService.getInTx(saleTx, ctx.companyId, sale.id);
      return {
        entityId: sale.id, label: `Pedido ${sale.orderCode} confirmado — ${detail.customerNameSnapshot} — ${money(detail.totalAmount)}`,
        version: String(sale.version), versionKey: sale.orderCode,
        summary: `Confirmar pedido ${sale.orderCode} — ${saleLine(detail, detail.items, detail.installments)}${crm ? ` · ${crmConfirmedLine(crm)}` : ''}`,
      };
    },
  };
}

/** Descarte do rascunho (D-P9). D25 fica no domínio: o próprio exige sales.create; o de outra pessoa, sales.delete. */
export function discardDraftOperation(salesService: SalesService): WriteOperation<z.output<typeof saleRef>> {
  return {
    kind: 'WRITE', name: 'descartar_rascunho', permission: ['sales.create', 'sales.delete'], versionScope: 'sale', requiresVersion: true,
    versionKey: (args) => args.numero_pedido,
    description: 'Apaga um pedido em rascunho e os anexos dele. dados: {"numero_pedido": "12345"}. Pedido confirmado não é descartado: use cancelar_venda com motivo.',
    schema: saleRef,
    summarize: (args) => `Descartar rascunho ${String(args.numero_pedido)}`,
    async execute(tx, ctx, args, options) {
      const sale = await lockSaleForWrite(tx, ctx.companyId, { orderCode: args.numero_pedido });
      if (sale.status === 'CONFIRMED') throw new ConflictException(`Só rascunhos podem ser descartados. O pedido ${sale.orderCode} está confirmado; para excluir, use o cancelamento com motivo.`);
      if (sale.status === 'CANCELED') throw new ConflictException(`O pedido ${sale.orderCode} já está cancelado.`);
      assertVersion(sale.version, options.expectedVersion);
      let proposalLine = '';
      if (sale.sourceProposalId) {
        const [proposal] = await tx.select({ number: crmProposals.proposalNumber, status: crmProposals.status }).from(crmProposals)
          .where(and(eq(crmProposals.companyId, ctx.companyId), eq(crmProposals.id, sale.sourceProposalId))).limit(1);
        // Rascunhos legados podem estar vinculados a propostas já convertidas.
        if (proposal?.status === 'ACCEPTED') proposalLine = ` A proposta ${proposalCode(proposal.number)} continua aceita e poderá gerar outro pedido.`;
      }
      const { log } = await salesService.discardDraftInTx(tx as SalesTx, ctx.actor, sale.id, sale.version, 'tool:descartar_rascunho');
      return {
        entityId: sale.id, label: `Rascunho ${sale.orderCode} descartado`, version: String(sale.version), versionKey: sale.orderCode, logs: [log],
        summary: `Descartar o rascunho ${sale.orderCode} (${sale.customerNameSnapshot}, ${money(sale.totalAmount)}). O rascunho e os anexos serão apagados.${proposalLine}`,
      };
    },
  };
}
