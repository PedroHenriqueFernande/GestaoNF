// backend/src/assistant/tools/proposal-read-tools.ts
import { crmOpportunities } from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseService } from '../../database/database.module.js';
import type { ProposalDocumentService } from '../../crm/proposal-document.service.js';
import type { ProposalReadService } from '../../crm/proposal-read.service.js';
import type { ProposalsService } from '../../crm/proposals.service.js';
import { proposalListSchema } from '../../crm/proposal.schemas.js';
import type { NeroDocumentDelivery } from '../documents/document-delivery.js';
import { brDate, money } from '../nero-format.js';
import { deliverDocument } from './document-tools.js';
import { localParts } from './local-time.js';
import { optionalSearch, parseToolArgs, truncate } from './read-support.js';
import type { ReadTool } from './types.js';

/** Situação da proposta como aparece no site. */
export const PROPOSAL_STATUS_LABEL: Record<string, string> = { DRAFT: 'rascunho', SENT: 'enviada', ACCEPTED: 'aceita', DECLINED: 'recusada', CONVERTED: 'convertida' };
/** Situação do pedido vinculado à proposta (só rascunho ou confirmado: o cancelado não é vínculo ativo). */
export const LINKED_SALE_LABEL: Record<string, string> = { DRAFT: 'rascunho', CONFIRMED: 'confirmado' };
const STATUS_FILTER = { TODAS: 'ALL', RASCUNHO: 'DRAFT', ENVIADA: 'SENT', ACEITA: 'ACCEPTED', RECUSADA: 'DECLINED', CONVERTIDA: 'CONVERTED' } as const;

/** Quantidade sem zeros à direita, no formato brasileiro ("2", "1,5"). */
export const quantityText = (quantity: string) => Number(quantity).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
/** Desconto do item: "10% (R$ 200,00)", "R$ 50,00" ou null. Regra única da consulta e do resumo. */
export function discountText(item: { discountType: string; discountInput: string; discountAmount: string }) {
  if (Number(item.discountAmount) === 0) return null;
  return item.discountType === 'PERCENT' ? `${Number(item.discountInput).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}% (${money(item.discountAmount)})` : money(item.discountAmount);
}
/** Data no fuso da empresa, em dd/mm/aaaa. */
export const localDay = (at: Date | string | null, timezone: string) => (at ? brDate(localParts(new Date(at), timezone).date) : null);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const searchArgs = z.object({ busca: optionalSearch(200), situacao: z.enum(['TODAS', 'RASCUNHO', 'ENVIADA', 'ACEITA', 'RECUSADA', 'CONVERTIDA']) }).strict();
const proposalArgs = z.object({ proposta_id: z.uuid() }).strict();
const proposalIdParameters = {
  type: 'object',
  properties: { proposta_id: { type: 'string', description: 'id da proposta vindo de buscar_propostas.' } },
  required: ['proposta_id'], additionalProperties: false,
};

export function createProposalSearchTool(reads: ProposalReadService): ReadTool {
  return {
    kind: 'READ', name: 'buscar_propostas', permission: 'proposals.access',
    description: 'Busca propostas comerciais da empresa atual por código (P-000123), nome do destinatário ou do lead, com a situação e o total. Use antes de consultar, enviar o PDF, registrar aceite ou recusa ou gerar o pedido. Se houver mais de uma, pergunte qual, mostrando código, destinatário, situação e total.',
    parameters: {
      type: 'object',
      properties: {
        busca: { type: ['string', 'null'], description: 'Código, destinatário ou lead citado pelo usuário; null lista as mais recentes.' },
        situacao: { type: 'string', enum: Object.keys(STATUS_FILTER), description: 'TODAS, salvo se o usuário pedir uma situação.' },
      },
      required: ['busca', 'situacao'], additionalProperties: false,
    },
    async run(ctx, raw) {
      const args = parseToolArgs(searchArgs, raw);
      const result = await reads.list({ companyId: ctx.companyId, userId: ctx.userId },
        proposalListSchema.parse({ search: args.busca ?? undefined, status: STATUS_FILTER[args.situacao], limit: 10, offset: 0 }));
      const propostas = result.items.map((p) => ({
        id: p.id, codigo: p.proposalCode, destinatario: p.recipientName, lead: p.contactName, situacao: PROPOSAL_STATUS_LABEL[p.status] ?? p.status,
        total: money(p.totalAmount), criada_em: localDay(p.createdAt, ctx.timezone), tem_pedido: p.hasActiveSale,
      }));
      return {
        output: { total: result.total, propostas },
        memory: args.busca ? `Busca de propostas por "${args.busca}": ${plural(result.total, 'encontrada', 'encontradas')}.` : `Lista de propostas: ${result.total}.`,
      };
    },
  };
}

export function createProposalDetailTool(db: DatabaseService['db'], proposals: ProposalsService): ReadTool {
  return {
    kind: 'READ', name: 'consultar_proposta', permission: 'proposals.access',
    description: 'Mostra uma proposta: itens, descontos, totais, datas, motivo da recusa e o pedido gerado, se houver.',
    parameters: proposalIdParameters,
    async run(ctx, raw) {
      const args = parseToolArgs(proposalArgs, raw);
      const p = await proposals.get({ companyId: ctx.companyId, userId: ctx.userId }, args.proposta_id);
      const [deal] = await db.select({ id: crmOpportunities.id, titulo: crmOpportunities.title }).from(crmOpportunities)
        .where(and(eq(crmOpportunities.companyId, ctx.companyId), eq(crmOpportunities.id, p.opportunityId))).limit(1);
      const situacao = PROPOSAL_STATUS_LABEL[p.status] ?? p.status;
      return {
        output: {
          id: p.id, codigo: p.proposalCode, situacao, destinatario: p.recipientName, negociacao: deal ?? null,
          itens: p.items.map((i) => ({
            servico: i.serviceNameSnapshot, descricao: i.descriptionSnapshot ? truncate(i.descriptionSnapshot, 500) : null, quantidade: quantityText(i.quantity),
            unitario: money(i.unitPrice), desconto: discountText(i), total: money(i.totalAmount),
          })),
          bruto: money(p.subtotalAmount), descontos: money(p.discountAmount), total: money(p.totalAmount),
          enviada_em: localDay(p.sentAt, ctx.timezone), aceita_em: localDay(p.acceptedAt, ctx.timezone), recusada_em: localDay(p.declinedAt, ctx.timezone),
          motivo_recusa: p.declineReason, pedido: p.sale ? { numero: p.sale.orderCode, situacao: LINKED_SALE_LABEL[p.sale.status] ?? p.sale.status } : null,
        },
        memory: `Proposta ${p.proposalCode} consultada (${situacao}).`,
      };
    },
  };
}

/** PDF da proposta só para o usuário da conversa (D4), no padrão de `enviar_relatorio_pdf`. */
export function createProposalPdfTool(proposals: ProposalsService, documents: ProposalDocumentService, delivery: NeroDocumentDelivery): ReadTool {
  return {
    kind: 'READ', name: 'enviar_proposta_pdf', permission: 'proposals.access', sendsDocument: true, delivers: 'file',
    description: 'Gera o PDF de uma proposta e o envia ao próprio usuário, junto com a resposta, para ele encaminhar ao cliente. Nunca envia ao cliente. Proposta em rascunho sai com a marca RASCUNHO.',
    parameters: proposalIdParameters,
    async run(ctx, raw) {
      const args = parseToolArgs(proposalArgs, raw);
      const crm = { companyId: ctx.companyId, userId: ctx.userId };
      const p = await proposals.get(crm, args.proposta_id);
      const pdf = await documents.pdf(crm, p.id);
      const sent = await deliverDocument(delivery, ctx, { bytes: pdf.bytes, fileName: pdf.filename, mimeType: 'application/pdf' });
      if ('refusal' in sent) {
        return { output: { ok: false, proposta: p.proposalCode, motivo: sent.refusal }, memory: `PDF da proposta ${p.proposalCode} não enviado: ${sent.refusal}.` };
      }
      return {
        output: { ok: true, proposta: p.proposalCode, envio: 'o arquivo segue junto com a sua resposta' },
        memory: `PDF da proposta ${p.proposalCode} enviado.`,
        documents: [{ ...sent.uploaded, fileName: pdf.filename, title: `Proposta ${p.proposalCode} (${p.recipientName})` }],
      };
    },
  };
}
