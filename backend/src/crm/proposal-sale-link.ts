import { NotFoundException } from '@nestjs/common';
import { crmActivities, crmContacts, crmOpportunities, crmProposalEvents, crmProposals, crmSettings, sales } from '@gestaonf/database/schema';
import { and, desc, eq, ne, sql, type SQLWrapper } from 'drizzle-orm';
import { statusChangeTimestamps, terminal, type CrmTx } from './crm-normalization.js';
import { statuses } from './crm.schemas.js';
import { proposalCode } from './proposal-money.js';

type Proposal = typeof crmProposals.$inferSelect;
type LinkActor = { companyId: string; userId: string };
type LinkedSale = { saleId: string; orderCode: string };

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
    companyId: actor.companyId, proposalId: proposal.id, actorType: 'USER', actorUserId: actor.userId,
    eventType: kind, before, after, reason,
  }).returning();
  await tx.insert(crmActivities).values({
    companyId: actor.companyId, contactId: proposal.contactId, opportunityId: proposal.opportunityId, proposalId: proposal.id,
    kind: `PROPOSAL_${kind}`, actorType: 'USER', actorUserId: actor.userId, causeReference: `proposal-event:${event.id}`,
    changes: { proposalCode: proposalCode(proposal.proposalNumber), eventId: event.id, status: proposal.status },
  });
}

/** A confirmação do pedido converte a proposta e aplica a automação de vitória quando configurada. */
export async function markProposalSaleConfirmedInTx(tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale) {
  if (proposal.status !== 'ACCEPTED') return;
  const now = new Date();
  const [updated] = await tx.update(crmProposals)
    .set({ status: 'CONVERTED', convertedAt: now, version: proposal.version + 1, updatedAt: now })
    .where(eq(crmProposals.id, proposal.id)).returning();
  const [settings] = await tx.select({ win: crmSettings.winOpportunityOnProposalConversion }).from(crmSettings)
    .where(eq(crmSettings.companyId, actor.companyId)).limit(1);
  if (settings?.win ?? true) {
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
    }
  }
  await recordProposalEventInTx(tx, actor, updated, 'SALE_CONFIRMED', { status: 'ACCEPTED' }, { status: 'CONVERTED', ...sale });
}

const restorableStatuses = new Set<string>(statuses.filter(status => status !== 'WON'));

/** Reabre a proposta e desfaz a vitória automática quando ela ainda é a última mudança de situação. */
export async function revertProposalConversionInTx(
  tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale, reason: string,
) {
  if (proposal.status !== 'CONVERTED') return;
  const opportunity = await lockOpportunityInTx(tx, proposal);
  const now = new Date();
  const [updated] = await tx.update(crmProposals)
    .set({ status: 'ACCEPTED', convertedAt: null, version: proposal.version + 1, updatedAt: now })
    .where(eq(crmProposals.id, proposal.id)).returning();
  await recordProposalEventInTx(tx, actor, updated, 'CONVERSION_REVERTED', { status: 'CONVERTED', ...sale }, { status: 'ACCEPTED' }, reason);

  if (opportunity.commercialStatus !== 'WON') return;
  const [last] = await tx.select({ causeReference: crmActivities.causeReference, changes: crmActivities.changes })
    .from(crmActivities)
    .where(and(eq(crmActivities.companyId, actor.companyId), eq(crmActivities.opportunityId, opportunity.id), eq(crmActivities.kind, 'STATUS_CHANGED')))
    .orderBy(desc(crmActivities.recordedAt), desc(crmActivities.id)).limit(1);
  if (!last || (last.causeReference !== `sale:${sale.saleId}` && last.causeReference !== `proposal:${proposal.id}`)) return;

  const before = last.changes.before;
  const status = typeof before === 'string' && restorableStatuses.has(before) ? before : 'QUALIFIED';
  await tx.update(crmOpportunities).set({
    commercialStatus: status, closedAt: terminal(status) ? now : null,
    version: opportunity.version + 1, updatedAt: now, lastActivityAt: now,
  }).where(eq(crmOpportunities.id, opportunity.id));
  await tx.insert(crmActivities).values({
    companyId: actor.companyId, contactId: proposal.contactId, opportunityId: opportunity.id,
    kind: 'STATUS_CHANGED', actorType: 'USER', actorUserId: actor.userId, ...statusChangeTimestamps(),
    changes: { before: 'WON', after: status }, causeReference: `sale-cancel:${sale.saleId}`,
  });
}

/** O descarte gera um evento informativo e mantém a situação da proposta. */
export async function recordSaleDraftDiscardedInTx(tx: CrmTx, actor: LinkActor, proposal: Proposal, sale: LinkedSale) {
  await recordProposalEventInTx(tx, actor, proposal, 'SALE_DRAFT_DISCARDED', sale, { status: proposal.status });
}
