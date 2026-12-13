// backend/src/assistant/tools/xml-tools.ts
// XMLs das NFS-e pelo Nero (Spec Nero XMLs, seção 7): pasta do mês pelo WhatsApp e envio ao contador.
import { HttpException, Logger, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AccountantXmlDeliveryService } from '../../fiscal/accountant-xml-delivery.service.js';
import { type NfseXmlExportService, periodKey, periodLabel, XmlPackageTooLargeError, type XmlPeriod } from '../../fiscal/nfse-xml-export.service.js';
import type { NeroDocumentDelivery } from '../documents/document-delivery.js';
import { stagingMaxFileBytes } from '../documents/waha-pdf-staging.service.js';
import { deliverDocument } from './document-tools.js';
import { parseToolArgs } from './read-support.js';
import type { ReadTool, WriteOperation } from './types.js';
import { requireTransaction } from './user-operations.js';

/** M3 da Spec. */
export const XML_WHATSAPP_TOO_LARGE = 'A pasta com XMLs passou do limite de envio pelo WhatsApp. Baixe no GestãoNF, em Fiscal → Envio de XML.';
const logger = new Logger('NeroXml');

/** RN2: ano e mês sempre explícitos; o modelo pergunta o mês antes de chamar. */
export const monthArgs = z.object({ ano: z.number().int().min(2000).max(2100), mes: z.number().int().min(1).max(12) }).strict();
export const monthParameters = {
  type: 'object',
  properties: { ano: { type: 'integer', description: 'Ano com quatro dígitos.' }, mes: { type: 'integer', description: 'Mês de 1 a 12.' } },
  required: ['ano', 'mes'], additionalProperties: false,
};
export const periodOf = (args: z.output<typeof monthArgs>): XmlPeriod => ({ year: args.ano, month: args.mes });
export const notes = (count: number) => `${count} ${count === 1 ? 'nota' : 'notas'}`;

/** Código e mensagem de uma recusa HTTP do domínio fiscal ({ code, message }); outros erros, null. */
export function domainRefusal(error: unknown): { code: string; message: string } | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  if (typeof response !== 'object' || response === null) return null;
  const { code, message } = response as { code?: unknown; message?: unknown };
  return typeof code === 'string' && typeof message === 'string' ? { code, message } : null;
}

/** RN7 a RN9: a pasta vai só para o chat do próprio usuário, sem confirmação, até o teto do staging. */
export function createXmlWhatsappTool(exports: NfseXmlExportService, delivery: NeroDocumentDelivery): ReadTool {
  return {
    kind: 'READ',
    name: 'enviar_xmls_whatsapp',
    permission: 'fiscal.xml_export',
    sendsDocument: true,
    delivers: 'file',
    description: 'Gera a pasta compactada (zip) com os XMLs das NFS-e de produção autorizadas de um mês da empresa desta conversa e a envia ao próprio usuário junto com a resposta. Só use com ano e mês ditos pelo usuário; se ele não disser o mês, pergunte antes. Não envia para outras pessoas.',
    parameters: monthParameters,
    async run(ctx, raw) {
      const p = periodOf(parseToolArgs(monthArgs, raw));
      const mes = periodLabel(p);
      const refused = (motivo: string, code: string) => {
        logger.warn({ event: 'nero_xml_whatsapp_refused', companyId: ctx.companyId, runId: ctx.runId, period: periodKey(p), code });
        return { output: { ok: false, mes, motivo }, memory: `XMLs de ${mes} não enviados: ${motivo}` };
      };
      let pkg: Awaited<ReturnType<NfseXmlExportService['buildPackage']>>;
      try {
        pkg = await exports.buildPackage(ctx.companyId, p, stagingMaxFileBytes());
      } catch (error) {
        if (error instanceof XmlPackageTooLargeError) return refused(XML_WHATSAPP_TOO_LARGE, 'TOO_LARGE');
        const known = domainRefusal(error);
        if (known && (known.code === 'XML_PERIOD_FUTURE' || known.code === 'XML_PERIOD_EMPTY')) return refused(known.message, known.code);
        throw error;
      }
      const sent = await deliverDocument(delivery, ctx, { bytes: pkg.content, fileName: pkg.fileName, mimeType: 'application/zip' });
      if ('refusal' in sent) return refused(sent.code === 'TOO_LARGE' ? XML_WHATSAPP_TOO_LARGE : sent.refusal, sent.code);
      // Sem nome do arquivo no log: ele leva o CNPJ.
      logger.log({ event: 'nero_xml_whatsapp_sent', companyId: ctx.companyId, runId: ctx.runId, period: periodKey(p), documentCount: pkg.documentCount, sizeBytes: pkg.content.length });
      return {
        output: { ok: true, mes, notas: pkg.documentCount, arquivo: pkg.fileName, envio: 'o arquivo segue junto com a sua resposta' },
        memory: `XMLs de ${mes} enviados pelo WhatsApp: ${notes(pkg.documentCount)}`,
        documents: [{ ...sent.uploaded, fileName: pkg.fileName, title: `XMLs das NFS-e de ${mes}` }],
      };
    },
  };
}

/** M6 e M7 da Spec: as mensagens do site citam botões; estas falam com quem está no WhatsApp. */
export const XML_EMAIL_TOO_LARGE = 'O arquivo passou de 10 MB e não pode ir por e-mail. Posso enviar a pasta aqui pelo WhatsApp, ou você baixa no GestãoNF, em Fiscal → Envio de XML.';
export const ACCOUNTING_EMAIL_MISSING_TEXT = 'A empresa não tem e-mail da contabilidade cadastrado.';

const summaryMonth = (args: Record<string, unknown>) =>
  typeof args.ano === 'number' && typeof args.mes === 'number' ? periodLabel({ year: args.ano, month: args.mes }) : 'um mês';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * RN10 a RN14: envio ao e-mail da contabilidade cadastrado, só com confirmação. A chave da operação é a `request_key`
 * do envio; a confirmationKey (D5) barra a confirmação se a quantidade de notas ou o destinatário mudarem.
 */
export function sendXmlToAccountantOperation(accountantXml: AccountantXmlDeliveryService): WriteOperation<z.output<typeof monthArgs>> {
  return {
    kind: 'WRITE',
    name: 'enviar_xmls_contador',
    permission: 'fiscal.xml_export',
    description: 'Envia por e-mail ao e-mail da contabilidade cadastrado na empresa a pasta com os XMLs das NFS-e de produção autorizadas de um mês. dados: {"ano": ano, "mes": 1 a 12}. Não aceita destinatário: vai sempre para o e-mail da contabilidade. Se o usuário não disser o mês, pergunte antes. Para cadastrar ou trocar o e-mail no mesmo pedido, coloque alterar_email_contabilidade antes, no mesmo lote.',
    schema: monthArgs,
    summarize: (args) => `Enviar ao contador os XMLs de ${summaryMonth(args)}`,
    async execute(db, ctx, args, options) {
      const p = periodOf(args);
      try {
        const { view, recipient } = await accountantXml.sendManualInTx(requireTransaction(db), ctx.companyId, ctx.userId, options.idempotencyKey, p);
        return {
          entityId: view.id,
          label: `XMLs de ${periodLabel(p)} enviados ao contador`,
          summary: `Enviar ao contador os XMLs de ${notes(view.documentCount)} de ${periodLabel(p)} para ${view.recipientMasked}.`,
          confirmationKey: `${view.documentCount}:${sha256(recipient.toLowerCase())}`,
          logs: [{ event: 'nero_accountant_xml_sent', companyId: ctx.companyId, deliveryId: view.id, period: periodKey(p), documentCount: view.documentCount }],
        };
      } catch (error) {
        const known = domainRefusal(error);
        if (known?.code === 'XML_PACKAGE_TOO_LARGE') throw new UnprocessableEntityException({ code: known.code, message: XML_EMAIL_TOO_LARGE });
        if (known?.code === 'ACCOUNTING_EMAIL_MISSING') throw new UnprocessableEntityException({ code: known.code, message: ACCOUNTING_EMAIL_MISSING_TEXT });
        throw error;
      }
    },
  };
}
