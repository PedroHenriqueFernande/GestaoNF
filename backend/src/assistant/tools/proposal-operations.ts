// backend/src/assistant/tools/proposal-operations.ts
import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { crmActivities, crmContacts, crmOpportunities, crmPipelineStages, crmProposalItems, crmProposals, customers, sales, services } from '@gestaonf/database/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { CrmTx } from '../../crm/crm-normalization.js';
import { proposalCode } from '../../crm/proposal-money.js';
import { activeProposalSale } from '../../crm/proposal-sale-link.js';
import type { ProposalReadService } from '../../crm/proposal-read.service.js';
import { createProposalSchema } from '../../crm/proposal.schemas.js';
import type { ProposalContext, ProposalsService } from '../../crm/proposals.service.js';
import type { DbExecutor } from '../db-types.js';
import type { ExecutionContext } from '../execution-context.js';
import { money } from '../nero-format.js';
import { truncate } from './read-support.js';
import { LINKED_SALE_LABEL, PROPOSAL_STATUS_LABEL, discountText, quantityText } from './proposal-read-tools.js';
import { toMoney, toQuantity } from './sale-support.js';
import type { WriteOperation } from './types.js';
import { VERSION_CONFLICT_MESSAGE, formatTaxId } from './write-support.js';

/** Mensagens das regras do Nero sobre proposta (Spec seção 13). */
export const PROPOSAL_MESSAGES = {
  target: 'Diga para qual negociação ou cliente é a proposta.',
  leadOnly: 'Informe o lead só quando a proposta for para um cliente sem negociação.',
  taxIdOnly: 'O CPF/CNPJ só é usado quando o cliente será cadastrado.',
  manyLeads: 'Esse cliente tem mais de um lead. Diga qual deles devo usar.',
  maxItems: 'Pelo WhatsApp a proposta aceita até 10 itens.',
  percent: 'O desconto em porcentagem vai de 0 a 100.',
} as const;

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const candidateNames = (names: string[]) => names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} e mais ${names.length - 3}`;
/** Autoria NERO do domínio (D12): quem pediu e a referência da operação. */
const neroProposalContext = (ctx: ExecutionContext, key: string): ProposalContext =>
  ({ companyId: ctx.companyId, userId: ctx.userId, actorType: 'NERO', causeReference: `nero:${key}` });
/** Código de erro do domínio (`{ code, message }` das exceções do CRM). */
function domainCode(error: unknown) {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  return typeof response === 'object' && response !== null && 'code' in response ? response.code : null;
}

const amountText = z.union([z.string().trim().min(1).max(40), z.number().nonnegative()]).transform(String);
const itemArgs = z.object({
  servico_id: z.uuid(),
  quantidade: amountText.optional(),
  valor_unitario: amountText.optional(),
  desconto: z.object({ tipo: z.enum(['VALOR', 'PERCENTUAL']), valor: amountText }).strict().optional(),
  descricao: z.string().trim().min(1).max(2000).optional(),
}).strict();
const createArgs = z.object({
  negociacao_id: z.uuid().optional(),
  cliente_id: z.uuid().optional(),
  lead_id: z.uuid().optional(),
  cpf_cnpj: z.string().trim().min(1).max(32).optional(),
  itens: z.array(itemArgs).min(1, 'Informe ao menos um serviço.').max(10, PROPOSAL_MESSAGES.maxItems),
}).strict()
  .refine((a) => !!(a.negociacao_id || a.cliente_id), { message: PROPOSAL_MESSAGES.target, path: ['negociacao_id'] })
  .refine((a) => !a.lead_id || (!!a.cliente_id && !a.negociacao_id), { message: PROPOSAL_MESSAGES.leadOnly, path: ['lead_id'] })
  .refine((a) => !a.cpf_cnpj || (!!a.negociacao_id && !a.cliente_id), { message: PROPOSAL_MESSAGES.taxIdOnly, path: ['cpf_cnpj'] });
type CreateArgs = z.output<typeof createArgs>;

/** Lead da negociação e o cliente vinculado, no escopo da empresa. */
async function leadOfOpportunity(tx: DbExecutor, companyId: string, opportunityId: string) {
  const [row] = await tx.select({ name: crmContacts.name, taxId: crmContacts.taxId, email: crmContacts.email, phone: crmContacts.phone, customerId: crmContacts.customerId })
    .from(crmOpportunities).innerJoin(crmContacts, and(eq(crmContacts.companyId, crmOpportunities.companyId), eq(crmContacts.id, crmOpportunities.contactId)))
    .where(and(eq(crmOpportunities.companyId, companyId), eq(crmOpportunities.id, opportunityId))).limit(1);
  if (!row) throw new NotFoundException('Negociação não encontrada');
  return row;
}

/** Itens no formato do domínio (seção 9): sem valor, o preço do catálogo; desconto em R$ ou %. O cálculo é do domínio. */
async function proposalItems(tx: DbExecutor, companyId: string, itens: CreateArgs['itens']) {
  const items = [], catalog: (string | null)[] = [];
  for (const item of itens) {
    const [service] = await tx.select({ name: services.name, price: services.suggestedUnitPrice }).from(services)
      .where(and(eq(services.companyId, companyId), eq(services.id, item.servico_id), eq(services.status, 'ACTIVE'))).limit(1);
    if (!service) throw new NotFoundException('Serviço inválido ou inativo');
    const unitPrice = item.valor_unitario !== undefined ? toMoney(item.valor_unitario, 'valor unitário') : service.price;
    if (unitPrice === null) throw new BadRequestException(`O serviço ${service.name} não tem preço no catálogo. Informe o valor.`);
    const discountType = item.desconto?.tipo === 'PERCENTUAL' ? 'PERCENT' : 'AMOUNT';
    const discountInput = item.desconto ? toMoney(item.desconto.valor, 'desconto') : '0.00';
    if (discountType === 'PERCENT' && Number(discountInput) > 100) throw new BadRequestException(PROPOSAL_MESSAGES.percent);
    items.push({ serviceId: item.servico_id, quantity: toQuantity(item.quantidade ?? null), unitPrice, discountType, discountInput, ...(item.descricao ? { description: item.descricao } : {}) });
    catalog.push(service.price);
  }
  return { items, catalog };
}

/** Proposta nova pelo Nero (D5 a D9, RN-01 a RN-07): o domínio cria e emite; o resumo mostra o que o ensaio gravou. */
export function createProposalOperation(proposals: ProposalsService, reads: ProposalReadService): WriteOperation<CreateArgs> {
  return {
    kind: 'WRITE', name: 'criar_proposta', permission: 'proposals.manage', versionScope: 'proposal',
    description: 'Cria a proposta comercial e já a emite (fica como enviada ao gravar). dados: {"negociacao_id": id de buscar_leads; OU, para cliente sem negociação, "cliente_id": id de buscar_clientes ou {"$ref": n} de criar_cliente nesta proposta; "lead_id": só quando o cliente tiver mais de um lead; "cliente_id" com negociacao_id só para vincular um cliente existente ao lead sem cliente; "cpf_cnpj": só para o cliente que será cadastrado; "itens": [{"servico_id": id de buscar_servicos, "quantidade": "1", "valor_unitario": "1500.00" (omita para usar o preço do catálogo), "desconto": {"tipo": "VALOR" ou "PERCENTUAL", "valor": "10"}, "descricao": "..."}] (1 a 10)}. Nunca invente preço nem desconto.',
    schema: createArgs,
    summarize: (args) => `Nova proposta (${Array.isArray(args.itens) ? args.itens.length : 0} itens)`,
    async execute(tx, ctx, args, options) {
      const key = options.idempotencyKey, crm = { companyId: ctx.companyId, userId: ctx.userId };
      const lead = args.negociacao_id ? await leadOfOpportunity(tx, ctx.companyId, args.negociacao_id) : null;
      if (lead?.customerId && args.cpf_cnpj) throw new BadRequestException(PROPOSAL_MESSAGES.taxIdOnly);
      // Cliente (RN-05). Ids vindos dos argumentos (inclusive de $ref) não entram no confirmationKey: mudam entre ensaio e confirmação.
      const customerKey = !lead ? 'INFORMADO' : lead.customerId ? `EXISTENTE:${lead.customerId}` : args.cliente_id ? 'VINCULAR' : 'NOVO';
      // Candidatos antes do domínio, para não achar o cliente criado agora (D7).
      const candidates = lead && customerKey === 'NOVO' ? await reads.customerCandidates(crm, lead, tx as CrmTx) : [];
      const { items, catalog } = await proposalItems(tx, ctx.companyId, args.itens);
      const input = createProposalSchema.parse(args.negociacao_id
        ? { opportunityId: args.negociacao_id, items, ...(args.cliente_id ? { customerId: args.cliente_id } : {}), ...(args.cpf_cnpj ? { newCustomer: { taxId: args.cpf_cnpj } } : {}) }
        : { customerId: args.cliente_id, createOpportunity: true, ...(args.lead_id ? { contactId: args.lead_id } : {}), items });
      let created: Awaited<ReturnType<ProposalsService['createInTx']>>;
      try {
        // ActionService fornece a transação do lote a toda operação WRITE.
        created = await proposals.createInTx(tx as CrmTx, neroProposalContext(ctx, key), input, key);
      } catch (error) {
        if (domainCode(error) === 'PROPOSAL_CONTACT_REQUIRED') throw new BadRequestException(PROPOSAL_MESSAGES.manyLeads);
        throw error;
      }
      const proposalId = String(created.proposalId);

      // O que o ensaio gravou: o Nero só lê valores (seção 9).
      const [p] = await tx.select().from(crmProposals).where(and(eq(crmProposals.companyId, ctx.companyId), eq(crmProposals.id, proposalId))).limit(1);
      const rows = await tx.select().from(crmProposalItems)
        .where(and(eq(crmProposalItems.companyId, ctx.companyId), eq(crmProposalItems.proposalId, proposalId))).orderBy(asc(crmProposalItems.position));
      const [deal] = await tx.select({ title: crmOpportunities.title, stageId: crmOpportunities.stageId }).from(crmOpportunities)
        .where(and(eq(crmOpportunities.companyId, ctx.companyId), eq(crmOpportunities.id, p.opportunityId))).limit(1);
      const [moved] = await tx.select({ id: crmActivities.id }).from(crmActivities).where(and(eq(crmActivities.companyId, ctx.companyId),
        eq(crmActivities.opportunityId, p.opportunityId), eq(crmActivities.kind, 'STAGE_CHANGED'), eq(crmActivities.causeReference, `proposal:${proposalId}`))).limit(1);
      const [stage] = moved ? await tx.select({ name: crmPipelineStages.name }).from(crmPipelineStages)
        .where(and(eq(crmPipelineStages.companyId, ctx.companyId), eq(crmPipelineStages.id, deal.stageId))).limit(1) : [];
      const [customer] = await tx.select({ name: customers.name, taxId: customers.taxId }).from(customers)
        .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, p.customerId))).limit(1);

      const lines = rows.map((row, index) => {
        const reference = catalog[index];
        const catalogNote = reference !== null && Number(reference) !== Number(row.unitPrice) ? ` (catálogo: ${money(reference)})` : '';
        const discount = discountText(row);
        return `${row.serviceNameSnapshot}: ${quantityText(row.quantity)} × ${money(row.unitPrice)}${catalogNote}${discount ? `, desconto ${discount}` : ''} = ${money(row.totalAmount)}`;
      });
      const totals = `; total ${money(p.totalAmount)}${Number(p.discountAmount) > 0 ? ` (bruto ${money(p.subtotalAmount)}, descontos ${money(p.discountAmount)})` : ''}`;
      const warnings = [
        customerKey === 'NOVO' ? `Será cadastrado o cliente ${customer.name}${customer.taxId ? ` (CPF/CNPJ ${formatTaxId(customer.taxId)})` : ''}.` : null,
        customerKey === 'VINCULAR' ? `O lead será vinculado ao cliente ${customer.name}.` : null,
        candidates.length ? `⚠️ Já existem clientes parecidos: ${candidateNames(candidates.map((c) => c.name))}.` : null,
        stage ? `A negociação passará para a etapa ${stage.name}.` : null,
      ].filter((warning): warning is string => warning !== null).map((warning) => ` · ${warning}`).join('');
      const header = `Nova proposta para ${p.recipientName} (${args.negociacao_id ? 'negociação' : 'nova negociação'}: ${deal.title}), emitida ao gravar (fica como enviada): `;
      const itemsHash = sha256({ catalog, rows: rows.map((r) => [r.serviceId, r.serviceNameSnapshot, r.descriptionSnapshot, r.quantity, r.unitPrice, r.discountType, r.discountInput, r.grossAmount, r.discountAmount, r.totalAmount]) });
      return {
        entityId: proposalId,
        // D11: o número da proposta só na mensagem final.
        label: `Proposta ${proposalCode(p.proposalNumber)}: ${p.recipientName}, ${money(p.totalAmount)}`,
        summary: `${header}${lines.join('; ')}${totals}${warnings}`,
        confirmationKey: [`itens:${itemsHash}`, `total:${p.totalAmount}`, `negociacao:${args.negociacao_id ?? 'NOVA'}`, `etapa:${stage ? deal.stageId : 'mantida'}`,
          `cliente:${customerKey}`, `candidatos:${candidates.map((c) => c.id).sort().join(',')}`].join('|'),
        logs: [{ event: 'nero_crm_proposal_created', companyId: ctx.companyId, userId: ctx.userId, proposalId }],
      };
    },
  };
}

const proposalRef = z.object({ proposta_id: z.uuid() }).strict();
const declineArgs = z.object({ proposta_id: z.uuid(), motivo: z.string().trim().min(1).max(1000).optional() }).strict();
type DeclineArgs = z.output<typeof declineArgs>;

/** Proposta da empresa, travada na ordem do domínio (proposta primeiro), não excluída. */
async function lockedProposal(tx: DbExecutor, companyId: string, id: string) {
  const [row] = await tx.select().from(crmProposals)
    .where(and(eq(crmProposals.companyId, companyId), eq(crmProposals.id, id), isNull(crmProposals.deletedAt))).for('update').limit(1);
  if (!row) throw new NotFoundException('Proposta não encontrada');
  return row;
}
/** Versão do ensaio conferida na confirmação (INV-3); no ensaio, a atual. */
function expectedVersionOf(proposal: { version: number }, expected: string | undefined) {
  const version = expected === undefined ? proposal.version : Number(expected);
  if (version !== proposal.version) throw new ConflictException(VERSION_CONFLICT_MESSAGE);
  return version;
}
const statusLabel = (status: string) => PROPOSAL_STATUS_LABEL[status] ?? status;

/** Aceite ou recusa (RN-08): só de proposta enviada; não muda a situação nem a etapa da negociação. */
function transitionOperation(proposals: ProposalsService, action: 'accept' | 'decline'): WriteOperation<DeclineArgs> {
  const accept = action === 'accept';
  return {
    kind: 'WRITE', name: accept ? 'registrar_aceite' : 'registrar_recusa', permission: 'proposals.manage',
    versionScope: 'proposal', requiresVersion: true, versionKey: (args) => args.proposta_id,
    description: accept
      ? 'Registra que o cliente aceitou uma proposta enviada. dados: {"proposta_id": id vindo de buscar_propostas}.'
      : 'Registra que o cliente recusou uma proposta enviada. dados: {"proposta_id": id vindo de buscar_propostas, "motivo": "..." (opcional, o que o usuário disser)}.',
    schema: accept ? proposalRef : declineArgs,
    summarize: () => accept ? 'Registrar aceite de proposta' : 'Registrar recusa de proposta',
    async execute(tx, ctx, args, options) {
      const p = await lockedProposal(tx, ctx.companyId, args.proposta_id);
      const code = proposalCode(p.proposalNumber);
      const expectedVersion = expectedVersionOf(p, options.expectedVersion);
      if (p.status !== 'SENT') throw new ConflictException(`Só dá para registrar aceite ou recusa de proposta enviada. A proposta ${code} está ${statusLabel(p.status)}.`);
      const reason = args.motivo ?? null;
      await proposals.transitionInTx(tx as CrmTx, neroProposalContext(ctx, options.idempotencyKey), p.id, action,
        accept ? { expectedVersion } : { expectedVersion, reason }, options.idempotencyKey);
      const verb = accept ? 'aceitou' : 'recusou';
      return {
        entityId: p.id, version: String(p.version),
        label: `Proposta ${code} ${accept ? 'aceita' : 'recusada'}`,
        summary: `Registrar que ${p.recipientName} ${verb} a proposta ${code} (${money(p.totalAmount)})${!accept && reason ? `; motivo: ${truncate(reason, 200)}` : ''}.`,
        logs: [{ event: accept ? 'nero_crm_proposal_accepted' : 'nero_crm_proposal_declined', companyId: ctx.companyId, userId: ctx.userId, proposalId: p.id }],
      };
    },
  };
}
export const acceptProposalOperation = (proposals: ProposalsService) => transitionOperation(proposals, 'accept');
export const declineProposalOperation = (proposals: ProposalsService) => transitionOperation(proposals, 'decline');

/** Rascunho do pedido a partir da proposta aceita (RN-09, D10): nunca devolve em silêncio um pedido existente. */
export function convertProposalOperation(proposals: ProposalsService): WriteOperation<z.output<typeof proposalRef>> {
  return {
    kind: 'WRITE', name: 'converter_proposta', permission: 'proposals.convert',
    versionScope: 'proposal', requiresVersion: true, versionKey: (args) => args.proposta_id,
    description: 'Gera o rascunho do pedido a partir de uma proposta aceita, com os itens e valores dela e sem parcelas. dados: {"proposta_id": id vindo de buscar_propostas}. Depois, o pagamento e a confirmação seguem as instruções de vendas.',
    schema: proposalRef,
    summarize: () => 'Gerar o rascunho do pedido da proposta',
    async execute(tx, ctx, args, options) {
      // O lock da proposta vem antes da conferência do pedido: duas confirmações simultâneas se serializam e a segunda vê o pedido (D10).
      const p = await lockedProposal(tx, ctx.companyId, args.proposta_id);
      const code = proposalCode(p.proposalNumber);
      const [active] = await tx.select({ orderCode: sales.orderCode, status: sales.status }).from(sales).where(activeProposalSale(ctx.companyId, p.id)).limit(1);
      if (active) throw new ConflictException(`A proposta ${code} já tem o pedido ${active.orderCode} (${LINKED_SALE_LABEL[active.status] ?? active.status}). Use esse pedido.`);
      const expectedVersion = expectedVersionOf(p, options.expectedVersion);
      if (p.status !== 'ACCEPTED') throw new ConflictException(`Só dá para gerar pedido de proposta aceita. A proposta ${code} está ${statusLabel(p.status)}.`);
      const result = await proposals.convertInTx(tx as CrmTx, neroProposalContext(ctx, options.idempotencyKey), p.id, { expectedVersion }, options.idempotencyKey, ctx.actor);
      const saleId = String(result.saleId);
      return {
        entityId: saleId, version: String(p.version), versionKey: p.id,
        // D11: o código do pedido é sorteado de novo na confirmação; só aparece na mensagem final.
        label: `Rascunho do pedido ${String(result.orderCode)} criado da proposta ${code}`,
        summary: `Gerar o rascunho do pedido da proposta ${code} (${p.recipientName}, ${money(p.totalAmount)}), com os itens e valores da proposta e sem parcelas. Depois é preciso informar o pagamento e confirmar o pedido.`,
        logs: [{ event: 'nero_crm_proposal_converted', companyId: ctx.companyId, userId: ctx.userId, proposalId: p.id, saleId }],
      };
    },
  };
}
