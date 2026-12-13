import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { customers, services, crmContacts, crmOpportunities, crmProposalItems, crmProposals, sales } from '@gestaonf/database/schema';
import { and, asc, count, desc, eq, exists, ilike, isNull, or, sql, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { CrmPolicyService } from './crm-policy.service.js';
import { inCompanies, period } from './crm-query.js';
import { escapeLike, type CrmDb } from './crm-normalization.js';
import { proposalCode } from './proposal-money.js';
import { activeProposalSale } from './proposal-sale-link.js';
import type { CrmContext } from './crm.schemas.js';
import type { ProposalList, ProposalPrefill } from './proposal.schemas.js';

@Injectable()
export class ProposalReadService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(CrmPolicyService) private readonly policy: CrmPolicyService) {}
  async list(ctx: CrmContext, input: ProposalList) {
    const a = await this.policy.access(ctx, 'read');
    return this.page(this.listConditions([a.companyId], input), input);
  }
  overview(companyIds: readonly string[], input: ProposalList) {
    return this.page(this.listConditions(companyIds, input), input);
  }
  listConditions(companyIds: readonly string[], input: ProposalList) {
    const db = this.database.db;
    const filters = [inCompanies(crmProposals.companyId, companyIds), isNull(crmProposals.deletedAt)];
    if (input.status !== 'ALL') filters.push(eq(crmProposals.status, input.status));
    if (input.opportunityId) filters.push(eq(crmProposals.opportunityId, input.opportunityId));
    if (input.contactId) filters.push(eq(crmProposals.contactId, input.contactId));
    if (input.customerId) filters.push(eq(crmProposals.customerId, input.customerId));
    if (input.assignedUserId) filters.push(eq(crmOpportunities.assignedUserId, input.assignedUserId));
    if (input.serviceId) filters.push(exists(db.select({ id: crmProposalItems.id }).from(crmProposalItems).where(and(eq(crmProposalItems.companyId, crmProposals.companyId), eq(crmProposalItems.proposalId, crmProposals.id), eq(crmProposalItems.serviceId, input.serviceId)))));
    filters.push(...period(crmProposals.createdAt, crmProposals.companyId, input));
    if (input.search) {
      const q = escapeLike(input.search);
      filters.push(or(ilike(crmProposals.recipientName, q), ilike(crmContacts.name, q), sql`('P-' || lpad(${crmProposals.proposalNumber}::text, greatest(6, length(${crmProposals.proposalNumber}::text)), '0')) ilike ${q}`)!);
    }
    return and(...filters);
  }
  private async page(filter: SQL | undefined, input: ProposalList) {
    const db = this.database.db;
    const join = and(eq(crmOpportunities.companyId, crmProposals.companyId), eq(crmOpportunities.id, crmProposals.opportunityId));
    const [items, [summary]] = await Promise.all([
      db.select({
        proposal: crmProposals, contactName: crmContacts.name, assignedUserId: crmOpportunities.assignedUserId,
        hasActiveSale: exists(db.select({ id: sales.id }).from(sales).where(activeProposalSale(crmProposals.companyId, crmProposals.id))).mapWith(Boolean),
      }).from(crmProposals)
        .innerJoin(crmOpportunities, join).innerJoin(crmContacts, and(eq(crmContacts.companyId, crmProposals.companyId), eq(crmContacts.id, crmProposals.contactId)))
        .where(filter).orderBy(desc(crmProposals.createdAt), desc(crmProposals.id)).limit(input.limit).offset(input.offset),
      db.select({ total: count(), totalAmount: sql<string>`coalesce(sum(${crmProposals.totalAmount}), 0)::text`,
        sent: sql<number>`count(*) filter (where ${crmProposals.status} = 'SENT')::integer`,
        accepted: sql<number>`count(*) filter (where ${crmProposals.status} = 'ACCEPTED')::integer`, converted: sql<number>`count(*) filter (where ${crmProposals.status} = 'CONVERTED')::integer` })
        .from(crmProposals).innerJoin(crmOpportunities, join).innerJoin(crmContacts, and(eq(crmContacts.companyId, crmProposals.companyId), eq(crmContacts.id, crmProposals.contactId))).where(filter),
    ]);
    return { items: items.map(({ proposal: { issuedSnapshot: _s, issuedHash: _h, ...p }, ...rest }) => ({ ...p, ...rest, proposalCode: proposalCode(p.proposalNumber) })), total: summary.total, summary, limit: input.limit, offset: input.offset };
  }
  async prefill(ctx: CrmContext, input: ProposalPrefill) {
    const db = this.database.db, a = await this.policy.access(ctx, 'read');
    if (!input.opportunityId) {
      if (input.contactId) {
        const contact = await this.policy.contact(a, input.contactId);
        const opportunities = await db.select().from(crmOpportunities).where(and(this.policy.opportunityScope(a), eq(crmOpportunities.contactId, contact.id), isNull(crmOpportunities.archivedAt))).orderBy(desc(crmOpportunities.createdAt));
        return { contact, opportunities, requiresOpportunitySelection: true };
      }
      const [customer] = await db.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, input.customerId!))).limit(1);
      if (!customer) throw new NotFoundException('Cliente não encontrado');
      const opportunities = await db.select({ opportunity: crmOpportunities }).from(crmOpportunities).innerJoin(crmContacts, and(eq(crmContacts.companyId, crmOpportunities.companyId), eq(crmContacts.id, crmOpportunities.contactId)))
        .where(and(this.policy.opportunityScope(a), eq(crmContacts.customerId, customer.id), isNull(crmOpportunities.archivedAt), isNull(crmContacts.archivedAt))).orderBy(desc(crmOpportunities.createdAt));
      const contacts = await db.select({ id: crmContacts.id, name: crmContacts.name }).from(crmContacts).where(and(this.policy.contactScope(a), eq(crmContacts.customerId, customer.id), isNull(crmContacts.archivedAt)));
      return { customer, contacts, opportunities: opportunities.map(r => r.opportunity), requiresOpportunityCreation: !opportunities.length };
    }
    const opportunity = await this.policy.opportunity(a, input.opportunityId), contact = await this.policy.contact(a, opportunity.contactId);
    const [customer] = contact.customerId ? await db.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, contact.customerId))).limit(1) : [];
    const [service] = opportunity.primaryServiceId ? await db.select().from(services).where(and(eq(services.companyId, a.companyId), eq(services.id, opportunity.primaryServiceId), eq(services.status, 'ACTIVE'))).limit(1) : [];
    const candidates = !customer ? await this.customerCandidates(a, contact) : [];
    return { contact, customer: customer ?? null, customerCandidates: candidates,
      customerDraft: { kind: contact.taxIdKind, taxId: contact.taxId, email: contact.email, phone: contact.phone },
      service: service ?? null,
      suggestedItems: service ? [{ serviceId: service.id, quantity: '1.0000', unitPrice: service.suggestedUnitPrice, discountType: 'AMOUNT', discountInput: '0.00' }] : [],
      requiresCustomerDetails: !customer && !contact.name.trim(), requiresServiceSelection: !service };
  }
  /**
   * Clientes parecidos com um lead sem cliente (D7): mesmo nome, CPF/CNPJ, e-mail ou telefone, na empresa; até 20.
   * Regra única do formulário do site (`prefill`) e do Nero (`criar_proposta`). Ordem estável para o `confirmationKey`.
   */
  customerCandidates(a: { companyId: string }, contact: { name: string; taxId: string | null; email: string | null; phone: string | null }, db: CrmDb = this.database.db) {
    return db.select({ id: customers.id, name: customers.name, kind: customers.kind, taxId: customers.taxId, status: customers.status }).from(customers)
      .where(and(eq(customers.companyId, a.companyId), or(eq(customers.name, contact.name),
        ...(contact.taxId ? [eq(customers.taxId, contact.taxId)] : []), ...(contact.email ? [eq(customers.email, contact.email)] : []),
        ...(contact.phone ? [eq(customers.phone, contact.phone)] : []))))
      .orderBy(asc(customers.name), asc(customers.id)).limit(20);
  }
}
