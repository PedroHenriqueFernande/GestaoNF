import { Logger } from '@nestjs/common';
import { reportsPdfMaxRows, type ReportsPdfService } from '../../reports/reports-pdf.service.js';
import type { ReportsReadService } from '../../reports/reports-read.service.js';
import type { ReportInput } from '../../reports/reports.schemas.js';
import type { NeroDocumentDelivery, UploadedDocument } from '../documents/document-delivery.js';
import { WahaStagingError } from '../documents/waha-pdf-staging.service.js';
import type { ExecutionContext } from '../execution-context.js';
import { brDate } from '../nero-format.js';
import { parseToolArgs, resolvePeriod } from './read-support.js';
import { REPORT_TOOLS, reportToolParameters, reportToolSchema } from './report-tools.js';
import type { ReadTool } from './types.js';

const ENTRY = 'tool:enviar_relatorio_pdf';
const logger = new Logger('NeroDocuments');

/** Envia um PDF pelo canal da conversa. Recusa por tamanho, capacidade ou falha vira motivo fixo, sem dados do arquivo; os logs são os de sempre. */
export async function deliverPdf(delivery: NeroDocumentDelivery, ctx: ExecutionContext, file: { bytes: Buffer; fileName: string }): Promise<{ uploaded: UploadedDocument } | { refusal: string }> {
  try {
    return { uploaded: await delivery.upload(ctx, file) };
  } catch (error) {
    // PDF preparado recusado por tamanho ou capacidade: o motivo é fixo e sem dados do arquivo.
    if (error instanceof WahaStagingError && (error.code === 'TOO_LARGE' || error.code === 'CAPACITY')) {
      logger.warn({ event: 'nero_document_staging_refused', companyId: ctx.companyId, runId: ctx.runId, code: error.code });
      return { refusal: error.code === 'TOO_LARGE' ? 'O arquivo é grande demais para enviar pelo WhatsApp' : 'O envio de arquivos está ocupado agora. Tente novamente em instantes' };
    }
    logger.warn({
      event: 'nero_document_upload_failed', companyId: ctx.companyId, runId: ctx.runId,
      errorType: error instanceof Error ? error.name : 'Unknown',
      code: error instanceof WahaStagingError ? error.code : undefined,
      httpStatus: error instanceof Error && 'httpStatus' in error && typeof error.httpStatus === 'number' ? error.httpStatus : undefined,
      providerCode: error instanceof Error && 'providerCode' in error && typeof error.providerCode === 'number' ? error.providerCode : undefined,
    });
    return { refusal: 'Não consegui gerar o arquivo agora' };
  }
}

/** O próprio domínio dos relatórios aplica a permissão por tipo e o escopo do usuário. */
export function createReportPdfTool(reports: ReportsReadService, pdfs: ReportsPdfService, delivery: NeroDocumentDelivery): ReadTool {
  return {
    kind: 'READ',
    name: 'enviar_relatorio_pdf',
    permission: ['reports.export', 'customers.export'],
    sendsDocument: true,
    description: 'Gera o PDF de um relatório e o envia junto com a resposta. Aceita os mesmos tipos e períodos de relatorio. Use quando o usuário pedir o arquivo ou o PDF.',
    parameters: reportToolParameters,
    async run(ctx, raw) {
      const args = parseToolArgs(reportToolSchema, raw);
      const definition = REPORT_TOOLS[args.tipo];
      const range = resolvePeriod(args, ctx.today, { allowNone: definition.catalog });
      const period = range ? `${brDate(range.from)} a ${brDate(range.to)}` : 'todos os registros';
      const input: ReportInput = {
        limit: 25, status: 'ALL',
        ...(range ? { from: range.from, to: range.to } : {}),
        ...(args.busca ? { search: args.busca } : {}),
      };
      const refused = (motivo: string) => ({
        output: { ok: false, relatorio: definition.label, periodo: period, motivo },
        memory: `PDF do relatório ${definition.label} (${period}) não enviado: ${motivo}`,
      });
      const rows = await reports.countPdfRows(ctx.actor, definition.type, input, ENTRY);
      if (rows === 0) return refused('sem registros');
      const maxRows = reportsPdfMaxRows();
      if (rows > maxRows) return refused(`O PDF aceita até ${maxRows} linhas. Reduza o período ou refine a busca.`);
      const pdf = await pdfs.create(ctx.actor, definition.type, input, ENTRY);
      const sent = await deliverPdf(delivery, ctx, { bytes: pdf.buffer, fileName: pdf.filename });
      if ('refusal' in sent) return refused(sent.refusal);
      return {
        output: { ok: true, relatorio: definition.label, periodo: period, linhas: rows, envio: 'o arquivo segue junto com a sua resposta' },
        memory: `PDF do relatório ${definition.label} (${period}) enviado: ${rows} linhas`,
        documents: [{ ...sent.uploaded, fileName: pdf.filename, title: `Relatório ${definition.label} (${period})` }],
      };
    },
  };
}
