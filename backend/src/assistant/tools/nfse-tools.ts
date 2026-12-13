// enviar_nota (Spec Nero NFS-e 8.4): situação fiscal do pedido e, quando há nota, o PDF e/ou o XML. Leitura, sem confirmação (RN31).
import { HttpException, Logger } from '@nestjs/common';
import { zipSync } from 'fflate';
import { z } from 'zod';
import type { DatabaseService } from '../../database/database.module.js';
import { nfseDocumentPdf } from '../../fiscal/nfse-pdf.js';
import { saleNoteFiles, type SaleNote, type SaleNoteFiles } from '../../fiscal/nfse-sale-notes.js';
import type { OutboundMimeType } from '../../whatsapp/whatsapp-outbound.service.js';
import type { NeroDocumentDelivery } from '../documents/document-delivery.js';
import { AMBIENTE, NOTE_SITUATION, joinNumbers } from '../nfse-texts.js';
import { deliverDocument } from './document-tools.js';
import { parseToolArgs } from './read-support.js';
import { findSale, orderNumber } from './sale-support.js';
import type { OutgoingDocument, ReadTool } from './types.js';

const logger = new Logger('NeroNfseFiles');
const args = z.object({ numero_pedido: orderNumber, formato: z.enum(['PDF', 'XML', 'AMBOS']) }).strict();

/** Legenda (8.4): números, pedido e os sufixos que couberem. Até 1024 caracteres pela saída; aqui fica bem abaixo. */
function caption(pedido: string, files: SaleNoteFiles) {
  const numbers = joinNumbers(files.notes.map((note) => note.number));
  const status = files.situation === 'CANCELADA' ? ' (cancelada)' : files.situation === 'SUBSTITUIDA' ? ' (substituída)' : '';
  const homologation = files.notes.some((note) => note.environment === 'HOMOLOGATION') ? ' (homologação, sem valor fiscal)' : '';
  return `NFS-e ${numbers} do pedido ${pedido}${status}${homologation}`;
}

/** RN30: PDF único com uma página por nota; XML de autorização, um arquivo com uma nota, ZIP com mais. */
async function buildFiles(pedido: string, notes: SaleNote[], formato: 'PDF' | 'XML' | 'AMBOS') {
  const files: { bytes: Buffer; fileName: string; mimeType: OutboundMimeType }[] = [];
  if (formato !== 'XML') files.push({ bytes: await nfseDocumentPdf(notes), fileName: `nfse-pedido-${pedido}.pdf`, mimeType: 'application/pdf' });
  if (formato !== 'PDF') {
    files.push(notes.length === 1
      ? { bytes: Buffer.from(notes[0].officialXml, 'utf8'), fileName: `nfse-${notes[0].number}.xml`, mimeType: 'application/xml' }
      : { bytes: Buffer.from(zipSync(Object.fromEntries(notes.map((note) => [`nfse-${note.number}.xml`, new TextEncoder().encode(note.officialXml)])))),
        fileName: `nfse-pedido-${pedido}-xml.zip`, mimeType: 'application/zip' });
  }
  return files;
}

export function createNfseFileTool(database: DatabaseService, delivery: NeroDocumentDelivery): ReadTool {
  return {
    kind: 'READ',
    name: 'enviar_nota',
    permission: 'sales.access',
    sendsDocument: true,
    delivers: 'file',
    documentCost: (raw) => (raw as { formato?: unknown } | null)?.formato === 'AMBOS' ? 2 : 1,
    description: 'Situação da NFS-e de um pedido e, quando há nota, o PDF (DANFSe), o XML ou os dois, enviados ao próprio usuário junto com a resposta. Use também quando perguntarem se a nota saiu (com PDF). formato: PDF, XML ou AMBOS.',
    parameters: {
      type: 'object',
      properties: { numero_pedido: { type: 'string', description: 'Número do pedido, 5 dígitos.' }, formato: { type: 'string', enum: ['PDF', 'XML', 'AMBOS'] } },
      required: ['numero_pedido', 'formato'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const input = parseToolArgs(args, raw);
      let sale: Awaited<ReturnType<typeof findSale>>;
      try {
        sale = await findSale(database.db, ctx.companyId, input.numero_pedido);
      } catch (error) {
        if (error instanceof HttpException) return { output: { ok: false, motivo: error.message }, memory: `Nota do pedido ${input.numero_pedido}: pedido não encontrado` };
        throw error;
      }
      const pedido = sale.orderCode;
      if (sale.status !== 'CONFIRMED') return { output: { ok: false, motivo: `O pedido ${pedido} não está confirmado` }, memory: `Nota do pedido ${pedido}: venda não confirmada` };
      const files = await saleNoteFiles(database.db, ctx.companyId, sale.id);
      const base = {
        ok: true, pedido, situacao: files.situation,
        notas: files.notes.map((note) => ({ numero: note.number, ambiente: AMBIENTE[note.environment], situacao: NOTE_SITUATION[note.status] })),
        motivoRecusa: files.rejection, cancelamentoEmAndamento: files.cancellationInProgress, cancelamentoRecusado: files.cancellationRejected,
      };
      if (!files.notes.length) {
        const envio = files.situation === 'SEM_NOTA' ? `O pedido ${pedido} ainda não tem nota emitida.` : 'sem arquivo';
        return { output: { ...base, envio }, memory: `Nota do pedido ${pedido}: ${files.situation}, sem arquivo` };
      }
      const title = caption(pedido, files);
      const documents: OutgoingDocument[] = [];
      const refusals: string[] = [];
      for (const file of await buildFiles(pedido, files.notes, input.formato)) {
        const sent = await deliverDocument(delivery, ctx, file);
        if ('refusal' in sent) refusals.push(sent.refusal);
        else documents.push({ ...sent.uploaded, fileName: file.fileName, title });
      }
      // RN33: sem tomador, CPF/CNPJ ou nome de arquivo com documento no log e na memória.
      logger.log({ event: 'nero_nfse_files_sent', companyId: ctx.companyId, runId: ctx.runId, situation: files.situation, format: input.formato, documentCount: documents.length, refused: refusals.length });
      const envio = refusals.length ? `${documents.length ? 'parte dos arquivos segue junto com a sua resposta; ' : ''}${refusals.join('; ')}` : 'os arquivos seguem junto com a sua resposta';
      return { output: { ...base, envio }, memory: `Nota do pedido ${pedido}: ${files.situation}, ${documents.length} arquivo(s) enviado(s)`, ...(documents.length ? { documents } : {}) };
    },
  };
}
