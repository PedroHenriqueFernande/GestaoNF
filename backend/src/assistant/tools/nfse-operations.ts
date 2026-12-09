// Operações fiscais do Nero (Spec Nero NFS-e 8.1 a 8.3): emitir, corrigir (abrir a substituição) e cancelar NFS-e.
// O domínio decide modo, ambiente e regras; aqui ficam a identificação do pedido e da nota, o resumo, a confirmationKey e o acompanhamento.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { neroNfseFollowups, nfseDocuments, nfseDps, saleItems, sales } from '@gestaonf/database/schema';
import { readCompanySettings } from '../../companies/company-settings.js';
import { canonicalJson, fiscalContent } from '../../fiscal/nfse-fiscal-content.js';
import { asNfseEnvironment, type NfseEnvironment } from '../../fiscal/nfse-environments.js';
import type { NfseDocumentActionsService } from '../../fiscal/nfse-document-actions.service.js';
import type { NfseIssuanceService } from '../../fiscal/nfse-issuance.service.js';
import type { NfsePreview, NfseSnapshot } from '../../fiscal/nfse.types.js';
import { saleFiscalState } from '../../fiscal/sale-fiscal-state.js';
import { amount, cents } from '../../sales/sales-money.js';
import type { DbExecutor } from '../db-types.js';
import type { ExecutionContext } from '../execution-context.js';
import { brDate, money } from '../nero-format.js';
import { CANCEL_REASONS, cutText, ENVIRONMENT_TEXT, NFSE_TEXT, SUBSTITUTION_REASONS } from '../nfse-texts.js';
import { findSale, orderNumber } from './sale-support.js';
import type { OperationOptions, WriteOperation } from './types.js';
import { requireTransaction } from './user-operations.js';
import { formatTaxId } from './write-support.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const isUuid = (value: string) => z.uuid().safeParse(value).success;

/** Pedido pelo número ou, com `{"$ref": n}` resolvido pelo servidor, pelo id da venda criada no mesmo lote (RN1). */
async function saleOf(tx: DbExecutor, companyId: string, ref: string) {
  if (!isUuid(ref)) return { sale: await findSale(tx, companyId, ref), fromRef: false };
  const [sale] = await tx.select().from(sales).where(and(eq(sales.companyId, companyId), eq(sales.id, ref))).limit(1);
  if (!sale) throw new NotFoundException('Pedido não encontrado');
  return { sale, fromRef: true };
}

/**
 * Acompanhamento (D17), gravado no commit da confirmação. Só fora do ensaio e só com a entrada de origem (confirmação WAHA, D18).
 * A UNIQUE por alvo impede duplicata; o conflito não falha a confirmação.
 */
async function insertFollowup(tx: DbExecutor, ctx: ExecutionContext, options: OperationOptions,
  target: { kind: 'ISSUE' | 'SUBSTITUTION'; emissionRequestId: string } | { kind: 'CANCELLATION'; documentEventId: string }) {
  if (options.dryRun || !ctx.replyTo || !options.actionId) return;
  await tx.insert(neroNfseFollowups).values({ companyId: ctx.companyId, userId: ctx.userId, assistantActionId: options.actionId, linkId: ctx.linkId,
    companyLinkId: ctx.companyLinkId, conversationId: ctx.conversationId, originInboxEventId: ctx.replyTo.inboxEventId, ...target }).onConflictDoNothing();
}

const SERVICES_MAX = 120;
/** Linha do resumo da emissão (9.1): tomador, valor, competência, serviços e ambiente, tudo do snapshot que será emitido. */
async function emissionSummary(tx: DbExecutor, companyId: string, preview: NfsePreview, where: string, environment: NfseEnvironment, original: string | null) {
  const itemIds = preview.groups.flatMap((group) => group.items.map((item) => item.id));
  const [withoutDate] = itemIds.length ? await tx.select({ id: saleItems.id }).from(saleItems)
    .where(and(eq(saleItems.companyId, companyId), inArray(saleItems.id, itemIds), isNull(saleItems.performedOn))).limit(1) : [];
  const competence = [...new Set(preview.groups.map((group) => group.competence))].sort().map(brDate).join(' e ');
  const total = money(amount(preview.groups.reduce((sum, group) => sum + cents(group.totalAmount), 0n)));
  const services = cutText([...new Set(preview.groups.flatMap((group) => group.items.map((item) => item.name)))].join(', '), SERVICES_MAX);
  const customer = `${preview.customer.name} (${preview.customer.taxId ? formatTaxId(preview.customer.taxId) : 'sem CPF/CNPJ'})`;
  const ambiente = `Ambiente: ${ENVIRONMENT_TEXT[environment]}.`;
  if (preview.substitution) return `Emitir a NFS-e substituta da nota ${original} ${where} para ${customer}, ${total}, competência ${competence}: ${services}. ${ambiente}`;
  const what = preview.groups.length > 1 ? `Emitir ${preview.groups.length} NFS-e` : 'Emitir NFS-e';
  return `${what} ${where} para ${customer}, ${total}, competência ${competence}${withoutDate ? ' (data da venda)' : ''}: ${services}. ${ambiente}`;
}

const emitArgs = z.object({ numero_pedido: z.union([z.uuid(), orderNumber]) }).strict();

/** 8.1: o modo (normal ou substituta), o ambiente e a permissão do modo vêm do domínio (RN3, RN4); o modelo só indica o pedido. */
export function emitNfseOperation(issuance: NfseIssuanceService): WriteOperation<z.output<typeof emitArgs>> {
  return {
    kind: 'WRITE', name: 'emitir_nfse', permission: ['sales.nfse_issue', 'sales.nfse_edit'], lockCompanyFirst: true,
    description: 'Emite a NFS-e dos serviços de um pedido confirmado que ainda não têm nota. Se o pedido estiver com correção aberta, emite a substituta. Para lançar e emitir junto, use {"$ref": n} da criar_venda do mesmo lote. dados: {"numero_pedido": "12345"} ou {"numero_pedido": {"$ref": n}}.',
    schema: emitArgs,
    summarize: (args) => typeof args.numero_pedido === 'string' ? `Emitir NFS-e do pedido ${args.numero_pedido}` : 'Emitir NFS-e da venda acima',
    async execute(db, ctx, args, options) {
      const tx = requireTransaction(db);
      const { sale, fromRef } = await saleOf(tx, ctx.companyId, args.numero_pedido);
      const emission = await issuance.emitInTx(tx, ctx.companyId, ctx.userId, sale.id, options.idempotencyKey);
      const [original] = emission.substitutesDocumentId ? await tx.select({ number: nfseDocuments.number }).from(nfseDocuments)
        .where(and(eq(nfseDocuments.companyId, ctx.companyId), eq(nfseDocuments.id, emission.substitutesDocumentId))).limit(1) : [];
      await insertFollowup(tx, ctx, options, { kind: emission.kind, emissionRequestId: emission.emissionId });
      return {
        entityId: emission.emissionId,
        label: `Emissão da NFS-e do pedido ${sale.orderCode} enviada à SEFIN`,
        summary: await emissionSummary(tx, ctx.companyId, emission.preview, fromRef ? 'da venda acima' : `do pedido ${sale.orderCode}`, emission.environment, original?.number ?? null),
        // D14 (+ alíquota congelada): série e número ficam fora; tomador, valores, ambiente, modo e alíquota do Simples, dentro.
        confirmationKey: sha256(canonicalJson({ kind: emission.kind, environment: emission.environment, substitutesDocumentId: emission.substitutesDocumentId,
          simplesTotalTaxPercent: emission.preview.simplesTotalTaxPercent ?? null, content: fiscalContent(emission.preview) })),
        fiscal: { kind: emission.kind, environment: emission.environment, notes: emission.preview.groups.length },
        logs: [{ event: 'nero_nfse_emission_requested', companyId: ctx.companyId, emissionId: emission.emissionId, environment: emission.environment, kind: emission.kind }],
      };
    },
  };
}

/** RN14 e D24: uma frase de 15 a 255 caracteres depois do trim, com as quebras de linha trocadas por espaço. Sempre obrigatória no Nero. */
const justification = z.string().transform((value) => value.replace(/\s*[\r\n]+\s*/g, ' ').trim()).pipe(z.string().min(15).max(255));
const substitutionReason = z.enum(Object.keys(SUBSTITUTION_REASONS) as [keyof typeof SUBSTITUTION_REASONS, ...(keyof typeof SUBSTITUTION_REASONS)[]]);
const correctArgs = z.object({ numero_pedido: orderNumber, motivo: substitutionReason, justificativa: justification }).strict();

/** Documento da nota com o que o resumo e a confirmationKey usam. */
async function documentRow(tx: DbExecutor, companyId: string, documentId: string) {
  const [row] = await tx.select().from(nfseDocuments).where(and(eq(nfseDocuments.companyId, companyId), eq(nfseDocuments.id, documentId))).limit(1);
  if (!row) throw new NotFoundException('NFS-e não encontrada.');
  return row;
}

/**
 * 8.2: abre a substituição da nota vigente do pedido. O domínio confere uma nota só cobrindo todos os itens, a trava da empresa e a
 * venda confirmada (RN7). A emissão da substituta vem no mesmo lote (RN16), com as travas MEI e ME/EPP no ensaio (RN8).
 */
export function correctNfseOperation(actions: NfseDocumentActionsService): WriteOperation<z.output<typeof correctArgs>> {
  return {
    kind: 'WRITE', name: 'corrigir_nfse', permission: 'sales.nfse_edit', lockCompanyFirst: true,
    description: 'Abre a correção (substituição) da NFS-e autorizada de um pedido. Sempre no mesmo lote, nesta ordem: corrigir_nfse, as alterações (alterar_cliente, alterar_servico, alterar_venda) e emitir_nfse do mesmo pedido. dados: {"numero_pedido": "12345", "motivo": "OUTROS" | "DESENQUADRAMENTO_SIMPLES" | "ENQUADRAMENTO_SIMPLES" | "INCLUSAO_IMUNIDADE" | "EXCLUSAO_IMUNIDADE" | "REJEICAO_TOMADOR", "justificativa": uma frase de 15 a 255 caracteres escrita por você só com o que o usuário disse}.',
    schema: correctArgs,
    summarize: (args) => `Abrir a correção da NFS-e do pedido ${String(args.numero_pedido)}`,
    async execute(db, ctx, args) {
      const tx = requireTransaction(db);
      const sale = await findSale(tx, ctx.companyId, args.numero_pedido);
      const state = await saleFiscalState(tx, ctx.companyId, sale.id);
      if (!state.activeDocuments.length) throw new BadRequestException(NFSE_TEXT.noActive(sale.orderCode, 'corrigir'));
      // Com mais de uma nota vigente o domínio recusa (SUBSTITUTION_MULTIPLE_NOTES): a mensagem é a do site.
      const document = await documentRow(tx, ctx.companyId, state.activeDocuments[0].id);
      const reason = SUBSTITUTION_REASONS[args.motivo];
      await actions.openSubstitutionInTx(tx, ctx.companyId, ctx.userId, document.id, { reasonCode: reason.code, reasonText: args.justificativa });
      const environment = asNfseEnvironment(document.environment);
      return {
        entityId: document.id,
        label: `Correção da NFS-e ${document.number} aberta`,
        summary: `Abrir a correção da NFS-e ${document.number} do pedido ${sale.orderCode}. Motivo: ${reason.label}. Justificativa: "${args.justificativa}"`,
        confirmationKey: sha256(`${document.id}:${document.status}:${document.substitutionReasonCode ?? ''}`),
        fiscal: { kind: 'SUBSTITUTION', environment },
        logs: [{ event: 'nero_nfse_substitution_opened', companyId: ctx.companyId, documentId: document.id, documentNumber: document.number, environment, reasonCode: reason.code }],
      };
    },
  };
}

const cancelReason = z.enum(Object.keys(CANCEL_REASONS) as [keyof typeof CANCEL_REASONS, ...(keyof typeof CANCEL_REASONS)[]]);
const noteNumber = z.string().trim().transform((value) => value.replace(/^#/, '')).pipe(z.string().min(1).max(30));
const cancelArgs = z.object({ numero_pedido: orderNumber, numero_nota: noteNumber.nullish(), motivo: cancelReason, justificativa: justification }).strict();

/**
 * Nota alvo do cancelamento (RN10): pelo número, entre todas as notas do pedido (M11 se não for dele); sem número, a única vigente
 * (M12 sem nenhuma, M10 com mais de uma). Nota já cancelada ou substituída: a recusa é a do domínio (NFSE_NOT_ACTIVE).
 */
async function cancelTarget(tx: DbExecutor, companyId: string, sale: { id: string; orderCode: string }, numero: string | null) {
  if (numero !== null) {
    const [row] = await tx.select({ id: nfseDocuments.id }).from(nfseDocuments)
      .innerJoin(nfseDps, and(eq(nfseDps.companyId, nfseDocuments.companyId), eq(nfseDps.id, nfseDocuments.dpsId)))
      .where(and(eq(nfseDocuments.companyId, companyId), eq(nfseDps.sourceSaleId, sale.id), eq(nfseDocuments.number, numero))).limit(1);
    if (!row) throw new BadRequestException(NFSE_TEXT.notOfOrder(numero, sale.orderCode));
    return row.id;
  }
  const { activeDocuments } = await saleFiscalState(tx, companyId, sale.id);
  if (!activeDocuments.length) throw new BadRequestException(NFSE_TEXT.noActive(sale.orderCode, 'cancelar'));
  if (activeDocuments.length > 1) throw new BadRequestException(NFSE_TEXT.manyNotes(sale.orderCode));
  return activeDocuments[0].id;
}

/** Tomador e valor da nota, do snapshot da DPS que a gerou (grupo pela groupKey): é o que a nota diz, não a venda atual. */
async function noteParty(tx: DbExecutor, companyId: string, dpsId: string) {
  const [dps] = await tx.select({ snapshot: nfseDps.snapshot, groupKey: nfseDps.groupKey }).from(nfseDps)
    .where(and(eq(nfseDps.companyId, companyId), eq(nfseDps.id, dpsId))).limit(1);
  const snapshot = dps?.snapshot as unknown as NfseSnapshot | null;
  const group = snapshot?.groups.find((item) => item.key === dps?.groupKey);
  // Snapshots gravados à mão (testes, dados antigos) podem não ter tomador ou valor no grupo: o resumo diz que não identificou, sem falhar.
  return { customer: snapshot?.customer?.name ?? 'tomador não identificado', total: group?.totalAmount ? money(group.totalAmount) : 'valor não identificado' };
}

/**
 * 8.3: pede o cancelamento de uma NFS-e autorizada. O retrato da chave "Cancelar nota cancela venda" (RN13) é lido aqui e vai ao
 * domínio, que confere de novo sob lock, exige excluir vendas e estornar recebimentos quando ela está ligada e grava o evento + outbox.
 */
export function cancelNfseOperation(actions: NfseDocumentActionsService): WriteOperation<z.output<typeof cancelArgs>> {
  return {
    kind: 'WRITE', name: 'cancelar_nfse', permission: 'sales.nfse_cancel', lockCompanyFirst: true,
    description: 'Pede à SEFIN o cancelamento de uma NFS-e autorizada de um pedido. Sozinha na confirmação (sem emitir_nfse nem corrigir_nfse no lote). Se o pedido tiver mais de uma nota, informe numero_nota. dados: {"numero_pedido": "12345", "numero_nota": "123" ou null, "motivo": "ERRO_EMISSAO" | "SERVICO_NAO_PRESTADO" | "OUTROS", "justificativa": uma frase de 15 a 255 caracteres escrita por você só com o que o usuário disse}.',
    schema: cancelArgs,
    summarize: (args) => `Cancelar a NFS-e${args.numero_nota ? ` ${args.numero_nota}` : ''} do pedido ${String(args.numero_pedido)}`,
    async execute(db, ctx, args, options) {
      const tx = requireTransaction(db);
      const sale = await findSale(tx, ctx.companyId, args.numero_pedido);
      const documentId = await cancelTarget(tx, ctx.companyId, sale, args.numero_nota ?? null);
      const { cancelSaleOnNfseCancel: cancelSale } = await readCompanySettings(tx, ctx.companyId);
      const reason = CANCEL_REASONS[args.motivo];
      // O domínio trava empresa, venda e nota (nessa ordem), confere a chave de novo e recusa nota não vigente ou com pedido em andamento.
      const event = await actions.requestCancellationInTx(tx, ctx.companyId, ctx.userId, documentId, options.idempotencyKey,
        { reasonCode: reason.code, reasonText: args.justificativa, cancelSale });
      const document = await documentRow(tx, ctx.companyId, documentId);
      const { activeDocuments } = await saleFiscalState(tx, ctx.companyId, sale.id);
      const lastActive = activeDocuments.every((active) => active.id === documentId);
      const environment = asNfseEnvironment(document.environment);
      const party = await noteParty(tx, ctx.companyId, document.dpsId);
      const effect = cancelSale ? ` ${lastActive ? NFSE_TEXT.saleWillBeCanceled : NFSE_TEXT.saleStaysActive}` : '';
      await insertFollowup(tx, ctx, options, { kind: 'CANCELLATION', documentEventId: event.id });
      return {
        entityId: event.id,
        label: `Cancelamento da NFS-e ${document.number} enviado à SEFIN`,
        summary: `Cancelar a NFS-e ${document.number} do pedido ${sale.orderCode} (${party.customer}, ${party.total}). Motivo: ${reason.label}. Justificativa: "${args.justificativa}". Ambiente: ${ENVIRONMENT_TEXT[environment]}.${effect}`,
        // D14 ajustada: a chave e o efeito na venda entram; com a chave desligada, "última nota" não muda nada e fica fora.
        confirmationKey: sha256(`${document.id}:${document.status}:${cancelSale}:${cancelSale && lastActive}`),
        fiscal: { kind: 'CANCELLATION', environment },
        logs: [{ event: 'nero_nfse_cancel_requested', companyId: ctx.companyId, documentId: document.id, documentNumber: document.number, environment, reasonCode: reason.code, cancelSale }],
      };
    },
  };
}
