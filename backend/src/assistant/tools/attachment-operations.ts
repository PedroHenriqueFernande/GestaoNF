import { customers } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_SALE_ATTACHMENTS } from '../../files/files.config.js';
import type { SalesService } from '../../sales/sales.service.js';
import { describeFileRef, describeStoredFile, type ReceivedMediaService } from '../media/received-media.service.js';
import { lockSaleForWrite, orderNumber } from './sale-support.js';
import type { WriteOperation } from './types.js';

const args = z.object({
  // O ActionService resolve {"$ref": n} para o ID criado no lote antes de validar os argumentos.
  pedido: z.union([orderNumber, z.uuid()]),
  arquivos: z.array(z.number().int().positive()).min(1).max(MAX_SALE_ATTACHMENTS)
    .refine((list) => new Set(list).size === list.length, 'Arquivos repetidos'),
}).strict();

/** O domínio de vendas revalida as regras de associação no ensaio e na confirmação. */
export function attachFilesOperation(sales: SalesService, media: ReceivedMediaService): WriteOperation<z.output<typeof args>> {
  return {
    kind: 'WRITE',
    name: 'anexar_arquivo',
    permission: 'sales.attachments_view',
    description: 'Anexa arquivos recebidos nesta conversa a um pedido confirmado ou rascunho. dados: {"pedido": "12345" ou {"$ref": n} de criar_venda/criar_rascunho do mesmo lote, "arquivos": [números dos arquivos, como em "Arquivo 1"]}.',
    schema: args,
    summarize: (raw) => `Anexar ${Array.isArray(raw.arquivos) ? raw.arquivos.length : 0} arquivo(s)`,
    // Com várias empresas o arquivo ainda pode estar pendente: ele é baixado e guardado aqui, fora da transação da confirmação.
    async beforeConfirm(ctx, rawArgs) {
      const cited = z.object({ arquivos: z.array(z.number().int().positive()) }).safeParse(rawArgs);
      return media.materialize(ctx, cited.success ? cited.data.arquivos : []);
    },
    async execute(tx, ctx, input, options) {
      if (!('rollback' in tx)) throw new Error('A associação dos arquivos exige a transação da proposta');
      const fromBatch = !/^\d{5}$/.test(input.pedido);
      const sale = await lockSaleForWrite(tx, ctx.companyId, fromBatch ? { saleId: input.pedido } : { orderCode: input.pedido });
      let target = sale.status === 'DRAFT' ? 'Anexar ao rascunho acima' : 'Anexar à venda acima';
      if (!fromBatch) {
        const [customer] = await tx.select({ name: customers.name }).from(customers)
          .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, sale.customerId))).limit(1);
        target = `Anexar ao pedido ${sale.orderCode} (${customer?.name ?? 'cliente'})`;
      }
      // O ensaio não baixa nada: confere o arquivo (pendente ou já guardado) e as regras da venda. Com todos os arquivos já
      // guardados (uma só empresa) segue o caminho completo abaixo, que também confere o limite de anexos e a posse.
      const refs = options.dryRun ? await media.inspect(tx, ctx, input.arquivos) : [];
      if (options.dryRun && refs.some((ref) => ref.storedFileId === null)) {
        await sales.assertCanAttachInTx(tx, ctx.actor, sale.id, 'tool:anexar_arquivo');
        return {
          entityId: sale.id,
          label: `${refs.length} arquivo(s) anexado(s) ao pedido ${sale.orderCode}`,
          summary: `${target}: ${refs.map(describeFileRef).join('; ')}`,
        };
      }
      const resolved = await media.resolve(tx, ctx, input.arquivos);
      const { sale: updated, files } = await sales.attachFilesInTx(
        tx, ctx.actor, sale.id, resolved.map((file) => file.storedFileId), 'tool:anexar_arquivo',
      );
      return {
        entityId: sale.id,
        label: `${files.length} arquivo(s) anexado(s) ao pedido ${updated.orderCode}`,
        summary: `${target}: ${resolved.map(describeStoredFile).join('; ')}`,
        logs: [{ event: 'sale_files_attached', companyId: ctx.companyId, saleId: sale.id, userId: ctx.userId, fileCount: files.length }],
      };
    },
  };
}
