import { NotFoundException } from '@nestjs/common';
import { crmActivities, crmContacts, crmOpportunities, crmProposalEvents, crmProposals, sales } from '@gestaonf/database/schema';
import { and, desc, eq, ne, sql, type SQLWrapper } from 'drizzle-orm';
import { statusChangeTimestamps, type CrmTx } from './crm-normalization.js';
import { proposalCode } from './proposal-money.js';
import { readCompanySettings } from '../companies/company-settings.js';

type Proposal = typeof crmProposals.$inferSelect;
/** Quem grava o evento. Sem `actorType`, é o usuário (vendas e site). NERO traz a referência da operação (D12). */
export type ProposalEventActor = { companyId: string; userId: string; actorType?: 'USER' | 'NERO'; causeReference?: string };
type LinkActor = ProposalEventActor;
type LinkedSale = { saleId: string; orderCode: string };
export type SaleConfirmedCrmEffect = { proposalCode: string; opportunityWon: boolean };
export type SaleCanceledCrmEffect = { proposalCode: string; opportunityReverted: boolean };

/** O vínculo ativo é o mesmo no índice, nos comandos e nas leituras do CRM. */
export function activeProposalSale(companyId: string | SQLWrapper, proposalId: string | SQLWrapper) {
  return and(eq(sales.companyId, companyId), eq(sales.sourceProposalId, proposalId), ne(sales.status, 'CANCELED'));
}

export async function lockProposalInTx(tx: Pick<CrmTx, 'select'>, companyId: string, proposalId: string) {
  const [proposal] = await tx.select().from(crmProposals)
    .where(and(eq(crmProposals.companyId, companyId), eq(crmProposals.id, proposalId))).for('update').limit(1);
  if (!proposal) throw new NotFoundException('Proposta de origem não encontrada');
  return proposal;
}

async function lockContactForActivity(tx: CrmTx, proposal: Proposal) {
  await tx.select({ id: crmContacts.id }).from(crmContacts)
    .where(and(eq(crmContacts.companyId, proposal.companyId), eq(crmContacts.id, proposal.contactId))).for('key share').limit(1);
}

async function lockOpportunityInTx(tx: CrmTx, proposal: Proposal) {
  // Os comandos do CRM travam o contato antes da negociação. A FK da atividade exige a mesma ordem.
  await lockContactForActivity(tx, proposal);
  const [opportunity] = await tx.select().from(crmOpportunities)
    .where(and(eq(crmOpportunities.companyId, proposal.companyId), eq(crmOpportunities.id, proposal.opportunityId))).for('update').limit(1);
  if (!opportunity) throw new NotFoundException('Negociação não encontrada');
  return opportunity;
}

/** Registra o evento da proposta, a atividade no CRM e a data da última atividade da negociação. */
export async function recordProposalEventInTx(
  tx: CrmTx, actor: LinkActor, proposal: Proposal, kind: string,
  before: Record<string, unknown> | null, after: Record<string, unknown>, reason?: string | null,
) {
  await lockContactForActivity(tx, proposal);
  await tx.update(crmOpportunities).set({ lastActivityAt: new Date() })
    .where(and(eq(crmOpportunities.companyId, actor.companyId), eq(crmOpportunities.id, proposal.opportunityId)));
  const [event] = await tx.insert(crmProposalEvents).values({
    companyId: actor.companyId, proposalId: proposal.id, actorType: actor.actorType ?? 'USER', actorUserId: actor.userId,
    eventType: kind, before, after, reason,
  }).returning();
  await tx.insert(crmActivities).values({
    companyId: actor.companyId, contactId: proposal.contactId, opportunityId: proposal.opportunityId, proposalId: proposal.id,
    kind: `PROPOSAL_${kind}`, actorType: actor.actorType ?? 'USER', actorUserId: actor.userId, causeReference: actor.causeReference ?? `proposal-event:${event.id}`,
    changes: { proposalCode: proposalCode(proposal.proposalNumber), eventId: event.id, status: proposal.status },
  });
}

/** A confirmação do pedido converte a proposta e aplica a automação de vitória quando configurada. */
export async function markProposalSaleConfirmedInTx(tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale): Promise<SaleConfirmedCrmEffect | null> {
  if (proposal.status !== 'ACCEPTED') return null;
  const now = new Date();
  const [updated] = await tx.update(crmProposals)
    .set({ status: 'CONVERTED', convertedAt: now, version: proposal.version + 1, updatedAt: now })
    .where(eq(crmProposals.id, proposal.id)).returning();
  let opportunityWon = false;
  if ((await readCompanySettings(tx, actor.companyId)).crmStatusAutomation) {
    const opportunity = await lockOpportunityInTx(tx, proposal);
    if (opportunity.commercialStatus !== 'WON') {
      const wonAt = sql`statement_timestamp()`;
      await tx.update(crmOpportunities).set({
        commercialStatus: 'WON', closedAt: wonAt, reasonCode: null, reasonText: null,
        version: opportunity.version + 1, updatedAt: wonAt,
      }).where(eq(crmOpportunities.id, opportunity.id));
      await tx.insert(crmActivities).values({
        companyId: actor.companyId, contactId: proposal.contactId, opportunityId: proposal.opportunityId,
        kind: 'STATUS_CHANGED', actorType: 'USER', actorUserId: actor.userId, ...statusChangeTimestamps(),
        changes: { before: opportunity.commercialStatus, after: 'WON' }, causeReference: `sale:${sale.saleId}`,
      });
      opportunityWon = true;
    }
  }
  await recordProposalEventInTx(tx, actor, updated, 'SALE_CONFIRMED', { status: 'ACCEPTED' }, { status: 'CONVERTED', ...sale });
  return { proposalCode: proposalCode(proposal.proposalNumber), opportunityWon };
}

/** Situação resultante e anterior de uma atividade STATUS_CHANGED, nos dois formatos gravados (aninhado e plano). */
const statusAfter = sql`coalesce(${crmActivities.changes}->'commercialStatus'->>'after', ${crmActivities.changes}->>'after')`;
const statusBefore = sql`coalesce(${crmActivities.changes}->'commercialStatus'->>'before', ${crmActivities.changes}->>'before')`;
/** Causas gravadas pela automação de ganho. `proposal:` é o formato da conversão anterior ao e6f64bf; `sale-cancel:` não casa. */
const automaticWinCause = /^(?:sale|proposal):/;

/** O WON atual veio da automação quando a última transição para WON tem causa de pedido ou de proposta. */
async function currentWinIsAutomatic(tx: CrmTx, companyId: string, opportunityId: string) {
  const [win] = await tx.select({ causeReference: crmActivities.causeReference }).from(crmActivities)
    .where(and(
      eq(crmActivities.companyId, companyId), eq(crmActivities.opportunityId, opportunityId), eq(crmActivities.kind, 'STATUS_CHANGED'),
      sql`${statusAfter} = 'WON'`, sql`${statusBefore} IS DISTINCT FROM 'WON'`,
    ))
    .orderBy(desc(crmActivities.occurredAt), desc(crmActivities.recordedAt), desc(crmActivities.id)).limit(1);
  return automaticWinCause.test(win?.causeReference ?? '');
}

/** Outro pedido confirmado de proposta da mesma negociação mantém o ganho. */
async function hasOtherConfirmedProposalSale(tx: CrmTx, companyId: string, opportunityId: string, saleId: string) {
  const [other] = await tx.select({ id: sales.id }).from(sales)
    .innerJoin(crmProposals, and(eq(crmProposals.companyId, sales.companyId), eq(crmProposals.id, sales.sourceProposalId)))
    .where(and(eq(sales.companyId, companyId), eq(crmProposals.opportunityId, opportunityId), eq(sales.status, 'CONFIRMED'), ne(sales.id, saleId)))
    .limit(1);
  return !!other;
}

/** Reabre a proposta e desfaz o ganho automático quando nenhum outro pedido de proposta da negociação continua confirmado. */
export async function revertProposalConversionInTx(
  tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale, reason: string,
): Promise<SaleCanceledCrmEffect | null> {
  if (proposal.status !== 'CONVERTED') return null;
  const opportunity = await lockOpportunityInTx(tx, proposal);
  const now = new Date();
  const [updated] = await tx.update(crmProposals)
    .set({ status: 'ACCEPTED', convertedAt: null, version: proposal.version + 1, updatedAt: now })
    .where(eq(crmProposals.id, proposal.id)).returning();
  await recordProposalEventInTx(tx, actor, updated, 'CONVERSION_REVERTED', { status: 'CONVERTED', ...sale }, { status: 'ACCEPTED' }, reason);
  const effect = { proposalCode: proposalCode(proposal.proposalNumber), opportunityReverted: false };

  if (opportunity.commercialStatus !== 'WON') return effect;
  // Chave única do CRM (Spec Configurações D5): desligada, a reversão da negociação também não acontece.
  if (!(await readCompanySettings(tx, actor.companyId)).crmStatusAutomation) return effect;
  // As leituras abaixo rodam depois do lock da negociação: um cancelamento concorrente já commitado fica visível.
  if (!(await currentWinIsAutomatic(tx, actor.companyId, opportunity.id))) return effect;
  if (await hasOtherConfirmedProposalSale(tx, actor.companyId, opportunity.id, sale.saleId)) return effect;

  await tx.update(crmOpportunities).set({
    commercialStatus: 'QUALIFIED', closedAt: null, reasonCode: null, reasonText: null,
    version: opportunity.version + 1, updatedAt: now, lastActivityAt: now,
  }).where(eq(crmOpportunities.id, opportunity.id));
  await tx.insert(crmActivities).values({
    companyId: actor.companyId, contactId: proposal.contactId, opportunityId: opportunity.id,
    kind: 'STATUS_CHANGED', actorType: 'USER', actorUserId: actor.userId, ...statusChangeTimestamps(),
    changes: { before: 'WON', after: 'QUALIFIED' }, causeReference: `sale-cancel:${sale.saleId}`,
  });
  return { ...effect, opportunityReverted: true };
}

/** O descarte gera um evento informativo e mantém a situação da proposta. */
export async function recordSaleDraftDiscardedInTx(tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale) {
  await recordProposalEventInTx(tx, actor, proposal, 'SALE_DRAFT_DISCARDED', sale, { status: proposal.status });
}
