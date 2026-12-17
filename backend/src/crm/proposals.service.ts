import { ConflictException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { companies, customers, crmContacts, crmOpportunities, crmPipelineStages, crmProposalCommands, crmProposalCounters, crmProposalEvents, crmProposalItems, crmProposals, crmSettings, sales } from '@gestaonf/database/schema';
import { and, asc, count, desc, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { CustomersService } from '../customers/customers.service.js';
import { createCustomerSchema } from '../customers/customers.schemas.js';
import { requirePermission, type Actor } from '../permissions/actor.js';
import { requireItemPrice, takeKeptItem, type PricedItem } from '../sales/sale-price-policy.js';
import { SalesService, constraintName } from '../sales/sales.service.js';
import { createSaleSchema } from '../sales/sales.schemas.js';
import { CrmPolicyService, type CrmAccess } from './crm-policy.service.js';
import { CrmHistoryService, type HistoryActor } from './crm-history.service.js';
import { LeadCaptureService, type VerifiedCaptureSource } from './lead-capture.service.js';
import { commandHash, lockKeys, type CrmDb, type CrmTx } from './crm-normalization.js';
import { createLeadSchema, createEntrySchema, keySchema, type CrmContext } from './crm.schemas.js';
import { proposalAmounts, proposalCode, proposalTotals } from './proposal-money.js';
import { activeProposalSale, recordProposalEventInTx, type ProposalEventActor } from './proposal-sale-link.js';
import { createProposalSchema, updateProposalSchema, proposalCommandSchema, declineProposalSchema, proposalSettingsSchema, type CreateProposal, type UpdateProposal, type ProposalItemInput } from './proposal.schemas.js';
import { parseInput } from '../common/validate.js';
import type { ProposalSnapshot } from './proposal.types.js';
import { formatAddress } from './proposal-format.js';

type Proposal = typeof crmProposals.$inferSelect;
type Contact = typeof crmContacts.$inferSelect;
const failure = (code: string, message: string) => new UnprocessableEntityException({ code, message });
const proposalColumns = new Set(Object.keys(getTableColumns(crmProposals)));
type Authorship = { actorType?: 'USER'; causeReference?: undefined } | { actorType: 'NERO'; causeReference: string };
/** Contexto da proposta com a autoria (D12): sem `actorType`, o usuário; NERO com a referência `nero:<chave da operação>`. */
export type ProposalContext = CrmContext & Authorship;
type ProposalAccess = CrmAccess & Authorship;
type ProposalWork = (a: ProposalAccess, tx: CrmTx) => Promise<Record<string, unknown>>;
const historyActor = (a: ProposalAccess): HistoryActor =>
  a.actorType === 'NERO' ? { type: 'NERO', userId: a.userId, causeReference: a.causeReference } : { type: 'USER', userId: a.userId };

function publicEventData(data: Record<string, unknown> | null) {
  const proposal = data?.proposal;
  if (!proposal || typeof proposal !== 'object') return data;
  const header = Object.fromEntries(Object.entries(proposal).filter(([key]) => proposalColumns.has(key)));
  return { ...data, proposal: header };
}

/** Termos de preço do item da proposta no formato da regra única (D6): o desconto é o termo digitado, e o tipo entra na comparação. */
const pricedTerms = (i: { serviceId: string; quantity: string; unitPrice: string; discountType: string; discountInput: string }): PricedItem =>
  ({ serviceId: i.serviceId, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountInput, discountKind: i.discountType as 'AMOUNT' | 'PERCENT' });

@Injectable()
export class ProposalsService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(CrmPolicyService) private readonly policy: CrmPolicyService,
    @Inject(CrmHistoryService) private readonly history: CrmHistoryService, @Inject(LeadCaptureService) private readonly capture: LeadCaptureService,
    @Inject(CustomersService) private readonly customerService: CustomersService, @Inject(SalesService) private readonly saleService: SalesService) {}

  async row(a: CrmAccess, id: string, db: CrmDb = this.database.db, lock = false) {
    const query = db.select({ proposal: crmProposals }).from(crmProposals).innerJoin(crmOpportunities,
      and(eq(crmOpportunities.companyId, crmProposals.companyId), eq(crmOpportunities.id, crmProposals.opportunityId)))
      .where(and(eq(crmProposals.companyId, a.companyId), eq(crmProposals.id, id), isNull(crmProposals.deletedAt), this.policy.opportunityScope(a))).limit(1);
    const [r] = await (lock ? query.for('update', { of: crmProposals }) : query);
    if (!r) throw new NotFoundException('Proposta não encontrada');
    return r.proposal;
  }
  private version(p: Proposal, v: number) {
    if (p.version !== v) throw new ConflictException({ code: 'PROPOSAL_VERSION_CONFLICT', message: 'Proposta alterada. Atualize antes de salvar.' });
  }
  /** Comando idempotente na transação recebida (D13): acesso, lock da chave, resultado já gravado ou o trabalho. Sem nova tentativa. */
  private async commandInTx(tx: CrmTx, ctx: ProposalContext, action: string, key: string, input: unknown, work: ProposalWork) {
    key = parseInput(keySchema, key);
    const namespace = `proposal:${action}:${ctx.userId}`, hash = commandHash(input);
    try {
      const access = await this.policy.access(ctx, 'write', tx);
      const a: ProposalAccess = ctx.actorType === 'NERO' ? { ...access, actorType: 'NERO', causeReference: ctx.causeReference } : { ...access, actorType: 'USER' };
      await lockKeys(tx, [`crm:command:${a.companyId}:${namespace}:${key}`]);
      const [previous] = await tx.select().from(crmProposalCommands).where(and(eq(crmProposalCommands.companyId, a.companyId), eq(crmProposalCommands.namespace, namespace), eq(crmProposalCommands.idempotencyKey, key))).limit(1);
      if (previous) {
        await this.row(a, previous.proposalId, tx);
        if (previous.requestHash !== hash) throw new ConflictException('Chave reutilizada com dados diferentes');
        return previous.result;
      }
      const result = await work(a, tx);
      await tx.insert(crmProposalCommands).values({ companyId: a.companyId, namespace, idempotencyKey: key, requestHash: hash, proposalId: String(result.proposalId), result });
      return result;
    } catch (e) {
      if (constraintName(e) === 'customers_company_tax_id_uq') throw new ConflictException({ code: 'PROPOSAL_CUSTOMER_CONFLICT', message: 'CPF/CNPJ já cadastrado. Selecione o cliente existente.' });
      throw e;
    }
  }
  /** Caminho HTTP: transação única. A colisão do código do pedido é repetida em savepoint por `SalesService.createDraftRetryingInTx` (16 tentativas), sem repetir a transação da proposta. */
  private command(ctx: ProposalContext, action: string, key: string, input: unknown, work: ProposalWork) {
    return this.database.db.transaction(tx => this.commandInTx(tx, ctx, action, key, input, work));
  }
  private async items(a: CrmAccess, input: ProposalItemInput[], tx: CrmTx, entry: string, kept: readonly PricedItem[] = []) {
    if (!input.length) throw failure('PROPOSAL_SERVICE_REQUIRED', 'Selecione pelo menos um serviço');
    const rows = [], pool = [...kept];
    for (const [i, item] of input.entries()) {
      const service = await this.policy.service(a, item.serviceId, tx);
      if (!service) throw failure('PROPOSAL_SERVICE_REQUIRED', 'Selecione um serviço');
      const terms = pricedTerms(item);
      requireItemPrice(a.actor, terms, takeKeptItem(pool, terms), service.suggestedUnitPrice, entry, 'proposals.change_price');
      rows.push({ companyId: a.companyId, serviceId: service.id, position: i + 1, serviceNameSnapshot: service.name,
        descriptionSnapshot: item.description === undefined ? service.description : item.description, unitLabelSnapshot: service.unitLabel,
        nationalTaxCodeSnapshot: service.nationalTaxCode, nbsCodeSnapshot: service.nbsCode,
        quantity: item.quantity, unitPrice: item.unitPrice, discountType: item.discountType, discountInput: item.discountInput, ...proposalAmounts(item) });
    }
    return rows;
  }
  private async customer(a: CrmAccess, contact: Contact, input: CreateProposal, tx: CrmTx) {
    const id = input.customerId ?? contact.customerId;
    if (id) {
      if (contact.customerId && input.customerId && contact.customerId !== input.customerId) throw new ConflictException({ code: 'PROPOSAL_CUSTOMER_CONFLICT', message: 'Cliente diferente do vínculo atual do lead' });
      const [c] = await tx.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, id))).for('share').limit(1);
      if (!c || c.status !== 'ACTIVE') throw failure('PROPOSAL_CUSTOMER_INVALID', 'Selecione um cliente ativo desta empresa');
      return c;
    }
    requirePermission(a.actor, 'customers.create', 'POST /crm/proposals');
    const data = createCustomerSchema.safeParse({
      taxId: contact.taxId, email: contact.email, phone: contact.phone,
      ...input.newCustomer, name: contact.name, status: 'ACTIVE' });
    if (!data.success) throw failure('PROPOSAL_CUSTOMER_DETAILS_REQUIRED', 'Informe os dados válidos do cliente antes de salvar a proposta');
    if (data.data.taxId) {
      const [existing] = await tx.select({ id: customers.id }).from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.taxId, data.data.taxId))).limit(1);
      if (existing) throw new ConflictException({ code: 'PROPOSAL_CUSTOMER_CONFLICT', message: 'CPF/CNPJ já cadastrado. Confirme e selecione o cliente existente.', customerId: existing.id });
    }
    return this.customerService.createInTx(tx, a.companyId, a.userId, data.data);
  }
  private async contextForCreation(a: ProposalAccess, input: CreateProposal, key: string, tx: CrmTx) {
    if (input.opportunityId) {
      const initial = await this.policy.opportunity(a, input.opportunityId, tx);
      const contact = await this.policy.contact(a, initial.contactId, tx, true);
      this.policy.activeContact(contact);
      const opportunity = await this.policy.opportunity(a, input.opportunityId, tx, true);
      if (opportunity.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação antes de criar proposta');
      return { contact, opportunity };
    }
    requirePermission(a.actor, 'crm.create', 'POST /crm/proposals');
    const [customer] = await tx.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, input.customerId!))).for('share').limit(1);
    if (!customer || customer.status !== 'ACTIVE') throw failure('PROPOSAL_CUSTOMER_INVALID', 'Cliente inválido ou inativo');
    await lockKeys(tx, [`crm:proposal-customer:${a.companyId}:${customer.id}`]);
    const contacts = await tx.select().from(crmContacts).where(and(this.policy.contactScope(a), eq(crmContacts.customerId, customer.id), isNull(crmContacts.archivedAt), input.contactId ? eq(crmContacts.id, input.contactId) : sql`true`)).limit(2);
    if (input.contactId && !contacts.length) throw new NotFoundException('Contato não encontrado para este cliente');
    if (contacts.length > 1) throw failure('PROPOSAL_CONTACT_REQUIRED', 'Selecione o contato para criar a negociação');
    const common = { interest: { primaryServiceId: input.items[0].serviceId }, assignedUserId: a.userId };
    const captureKey = commandHash({ proposalCreationKey: key, actor: a.userId });
    // Negociação criada pelo Nero: entrada com origem NERO e a chave da operação (Spec seção 14).
    const source: VerifiedCaptureSource | undefined = a.actorType === 'NERO' ? { kind: 'NERO', namespace: 'nero:action', eventId: key } : undefined;
    const capture = contacts.length ? await this.capture.captureInTx(a, createEntrySchema.parse(common), captureKey, tx, contacts[0].id, source)
      : await this.capture.captureInTx(a, createLeadSchema.parse({ ...common, lead: { name: customer.name, organizationName: customer.tradeName, taxId: customer.taxId, taxIdKind: customer.taxId ? customer.kind : null, email: customer.email, phone: customer.phone } }), captureKey, tx, undefined, source);
    const contact = await this.policy.contact(a, capture.leadId, tx, true);
    const opportunity = await this.policy.opportunity(a, capture.opportunityId, tx, true);
    return { contact, opportunity };
  }
  create(ctx: ProposalContext, raw: CreateProposal, key: string) {
    const input = parseInput(createProposalSchema, raw);
    return this.command(ctx, 'create', key, input, (a, tx) => this.createWork(a, tx, input, key));
  }
  /** Criação na transação do chamador (ensaio e confirmação do Nero). */
  createInTx(tx: CrmTx, ctx: ProposalContext, raw: CreateProposal, key: string) {
    const input = parseInput(createProposalSchema, raw);
    return this.commandInTx(tx, ctx, 'create', key, input, (a, inner) => this.createWork(a, inner, input, key));
  }
  private async createWork(a: ProposalAccess, tx: CrmTx, input: CreateProposal, key: string) {
    const { contact, opportunity } = await this.contextForCreation(a, input, key, tx);
    const customer = await this.customer(a, contact, input, tx);
    if (contact.customerId !== customer.id) {
      await tx.update(crmContacts).set({ customerId: customer.id, version: contact.version + 1, updatedAt: new Date() }).where(eq(crmContacts.id, contact.id));
      await this.history.recordAs(tx, a.companyId, historyActor(a), { contactId: contact.id, opportunityId: opportunity.id, kind: 'CUSTOMER_LINKED', changes: { before: contact.customerId, after: customer.id } });
    }
    const rows = await this.items(a, input.items, tx, 'POST /crm/proposals'), totals = proposalTotals(rows);
    const [counter] = await tx.insert(crmProposalCounters).values({ companyId: a.companyId, nextNumber: 2 })
      .onConflictDoUpdate({ target: crmProposalCounters.companyId, set: { nextNumber: sql`${crmProposalCounters.nextNumber} + 1` } }).returning();
    const [p] = await tx.insert(crmProposals).values({ companyId: a.companyId, proposalNumber: counter.nextNumber - 1, contactId: contact.id, opportunityId: opportunity.id, customerId: customer.id,
      recipientName: customer.name, recipientOrganization: contact.organizationName, recipientEmail: customer.email, recipientTaxId: customer.taxId,
      ...totals, createdByUserId: a.userId }).returning();
    await tx.insert(crmProposalItems).values(rows.map(r => ({ ...r, proposalId: p.id })));
    await this.event(a, tx, p, 'CREATED', null, { proposal: p, items: rows });
    // Criar já emite: a proposta nasce com o documento congelado e pronta para o PDF.
    return this.result(await this.issue(a, tx, p, opportunity, customer.id));
  }
  private result(p: Proposal) { return { proposalId: p.id, proposalNumber: p.proposalNumber, proposalCode: proposalCode(p.proposalNumber), customerId: p.customerId, status: p.status, version: p.version, totalAmount: p.totalAmount }; }
  private event(a: ProposalEventActor, tx: CrmTx, p: Proposal, kind: string, before: Record<string, unknown> | null, after: Record<string, unknown>, reason?: string | null) {
    return recordProposalEventInTx(tx, a, p, kind, before, after, reason);
  }
  async get(ctx: CrmContext, id: string) {
    const a = await this.policy.access(ctx, 'read'), p = await this.row(a, id);
    const [items, [sale]] = await Promise.all([this.database.db.select().from(crmProposalItems).where(and(eq(crmProposalItems.companyId, a.companyId), eq(crmProposalItems.proposalId, id))).orderBy(asc(crmProposalItems.position)),
      this.database.db.select({ id: sales.id, orderCode: sales.orderCode, status: sales.status }).from(sales).where(activeProposalSale(a.companyId, id)).limit(1)]);
    const { issuedSnapshot: _snapshot, issuedHash: _hash, ...proposal } = p;
    return { ...proposal, proposalCode: proposalCode(p.proposalNumber), items, sale: sale ?? null };
  }
  async events(ctx: CrmContext, id: string, limit: number, offset: number) {
    const a = await this.policy.access(ctx, 'read'); await this.row(a, id);
    const filter = and(eq(crmProposalEvents.companyId, a.companyId), eq(crmProposalEvents.proposalId, id));
    const [items, [total]] = await Promise.all([this.database.db.select().from(crmProposalEvents).where(filter).orderBy(desc(crmProposalEvents.recordedAt), desc(crmProposalEvents.id)).limit(limit).offset(offset), this.database.db.select({ n: count() }).from(crmProposalEvents).where(filter)]);
    return { items: items.map(event => ({ ...event, before: publicEventData(event.before), after: publicEventData(event.after) })), total: total.n, limit, offset };
  }
  async update(ctx: CrmContext, id: string, raw: UpdateProposal) {
    const input = parseInput(updateProposalSchema, raw);
    return this.database.db.transaction(async tx => {
      const a = await this.policy.access(ctx, 'write', tx), p = await this.row(a, id, tx, true); this.version(p, input.expectedVersion);
      if (p.status !== 'DRAFT') throw new ConflictException('Apenas rascunhos podem ser editados. Duplique a proposta para renegociar.');
      const contact = await this.policy.contact(a, p.contactId, tx, 'share'); this.policy.activeContact(contact);
      const opportunity = await this.policy.opportunity(a, p.opportunityId, tx, true); if (opportunity.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação');
      const beforeItems = await tx.select().from(crmProposalItems).where(and(eq(crmProposalItems.companyId, a.companyId), eq(crmProposalItems.proposalId, id))).orderBy(asc(crmProposalItems.position));
      const rows = await this.items(a, input.items, tx, 'PATCH /crm/proposals/:id', beforeItems.map(pricedTerms));
      const [updated] = await tx.update(crmProposals).set({ ...proposalTotals(rows), version: p.version + 1, updatedAt: new Date() }).where(eq(crmProposals.id, id)).returning();
      await tx.delete(crmProposalItems).where(and(eq(crmProposalItems.companyId, a.companyId), eq(crmProposalItems.proposalId, id)));
      await tx.insert(crmProposalItems).values(rows.map(r => ({ ...r, proposalId: id })));
      await this.event(a, tx, updated, 'UPDATED', { proposal: p, items: beforeItems }, { proposal: updated, items: rows });
      return this.result(updated);
    });
  }
  private async snapshot(a: CrmAccess, p: Proposal, db: CrmDb, now: Date): Promise<ProposalSnapshot> {
    const [company] = await db.select().from(companies).where(eq(companies.id, a.companyId)).limit(1);
    const [customer] = await db.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, p.customerId))).limit(1);
    const items = await db.select().from(crmProposalItems).where(and(eq(crmProposalItems.companyId, a.companyId), eq(crmProposalItems.proposalId, p.id))).orderBy(asc(crmProposalItems.position));
    return { templateVersion: 3, proposalId: p.id, proposalCode: proposalCode(p.proposalNumber), currency: 'BRL', issuedAt: now.toISOString(),
      issuer: { name: company.tradeName, legalName: company.legalName, taxId: company.taxId, phone: company.phone, email: company.email, address: formatAddress(company) },
      recipient: { customerId: p.customerId, name: p.recipientName, kind: customer.kind, organization: p.recipientOrganization, email: p.recipientEmail, taxId: p.recipientTaxId, phone: customer.phone },
      subtotalAmount: p.subtotalAmount, discountAmount: p.discountAmount, totalAmount: p.totalAmount,
      items: items.map(({ id: _id, proposalId: _p, companyId: _c, position: _n, ...i }) => i) };
  }
  private async loadPreview(ctx: CrmContext, id: string, mode: 'read' | 'download') {
    const a = await this.policy.access(ctx, mode), p = await this.row(a, id);
    const { templateVersion, proposalId, proposalCode, currency, issuedAt, issuer, recipient, subtotalAmount, discountAmount, totalAmount, items } =
      p.issuedSnapshot ? p.issuedSnapshot as unknown as ProposalSnapshot : await this.snapshot(a, p, this.database.db, new Date());
    return { a, p, draft: p.status === 'DRAFT', snapshot: { templateVersion, proposalId, proposalCode, currency, issuedAt, issuer, recipient, subtotalAmount, discountAmount, totalAmount, items } };
  }
  async preview(ctx: CrmContext, id: string, mode: 'read' | 'download') {
    const { draft, snapshot } = await this.loadPreview(ctx, id, mode);
    return { draft, snapshot };
  }
  /**
   * Dados do PDF: o documento congelado e, à parte, o que não faz parte dele. Snapshots anteriores à versão 3 não têm o
   * contato do emitente nem o telefone do cliente; para eles vale o cadastro atual. A OS é a da venda ativa gerada pela proposta.
   */
  async document(ctx: CrmContext, id: string) {
    const { a, p, draft, snapshot } = await this.loadPreview(ctx, id, 'download');
    const db = this.database.db;
    const [[company], [customer], [sale]] = await Promise.all([
      db.select().from(companies).where(eq(companies.id, a.companyId)).limit(1),
      db.select({ phone: customers.phone }).from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, p.customerId))).limit(1),
      db.select({ workOrderNumber: sales.workOrderNumber }).from(sales).where(activeProposalSale(a.companyId, id)).limit(1),
    ]);
    const frozen = snapshot.templateVersion >= 3;
    const issuer = frozen ? snapshot.issuer : { ...snapshot.issuer, phone: company.phone, email: company.email, address: formatAddress(company) };
    const recipient = frozen ? snapshot.recipient : { ...snapshot.recipient, phone: customer?.phone ?? null };
    return { draft, companyId: a.companyId, hasLogo: company.logoId !== null, timezone: company.timezone, workOrderNumber: sale?.workOrderNumber?.trim() || null,
      snapshot: { ...snapshot, issuer, recipient } };
  }
  transition(ctx: ProposalContext, id: string, action: 'send' | 'accept' | 'decline', raw: { expectedVersion: number; reason?: string | null }, key: string) {
    const input = parseInput(action === 'decline' ? declineProposalSchema : proposalCommandSchema, raw);
    return this.command(ctx, `${action}:${id}`, key, input, (a, tx) => this.transitionWork(a, tx, id, action, input));
  }
  /** Envio, aceite ou recusa na transação do chamador (ensaio e confirmação do Nero). */
  transitionInTx(tx: CrmTx, ctx: ProposalContext, id: string, action: 'send' | 'accept' | 'decline', raw: { expectedVersion: number; reason?: string | null }, key: string) {
    const input = parseInput(action === 'decline' ? declineProposalSchema : proposalCommandSchema, raw);
    return this.commandInTx(tx, ctx, `${action}:${id}`, key, input, (a, inner) => this.transitionWork(a, inner, id, action, input));
  }
  private async transitionWork(a: ProposalAccess, tx: CrmTx, id: string, action: 'send' | 'accept' | 'decline', input: { expectedVersion: number; reason?: string | null }) {
    const p = await this.row(a, id, tx, true); this.version(p, input.expectedVersion);
    const contact = await this.policy.contact(a, p.contactId, tx, 'share'); this.policy.activeContact(contact);
    const opportunity = await this.policy.opportunity(a, p.opportunityId, tx, true);
    if (opportunity.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação');
    if (p.status !== (action === 'send' ? 'DRAFT' : 'SENT')) throw new ConflictException('Estado incompatível com esta ação');
    if (action === 'send') return this.result(await this.issue(a, tx, p, opportunity, contact.customerId));
    const now = new Date();
    const patch: Partial<typeof crmProposals.$inferInsert> = action === 'accept' ? { status: 'ACCEPTED', acceptedAt: now } : { status: 'DECLINED', declinedAt: now, declineReason: 'reason' in input && typeof input.reason === 'string' ? input.reason : null };
    const [updated] = await tx.update(crmProposals).set({ ...patch, version: p.version + 1, updatedAt: now }).where(eq(crmProposals.id, id)).returning();
    await this.event(a, tx, updated, action === 'accept' ? 'ACCEPTED' : 'DECLINED', { status: p.status }, { status: updated.status }, updated.declineReason);
    return this.result(updated);
  }
  /** Emite o rascunho: congela o documento (base do PDF e da conversão), marca como enviada e aplica a etapa configurada do funil. */
  private async issue(a: ProposalAccess, tx: CrmTx, p: Proposal, opportunity: { id: string; pipelineId: string; stageId: string; commercialStatus: string; version: number }, contactCustomerId: string | null) {
    if (p.totalAmount === '0.00') throw failure('PROPOSAL_TOTAL_REQUIRED', 'Proposta deve ter valor total positivo');
    const [c] = await tx.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, p.customerId))).for('share').limit(1);
    if (c.status !== 'ACTIVE' || contactCustomerId !== p.customerId) throw failure('PROPOSAL_CUSTOMER_INVALID', 'Revise o vínculo com o cliente ativo');
    const now = new Date(), snapshot = await this.snapshot(a, p, tx, now);
    for (const item of snapshot.items) await this.policy.service(a, item.serviceId, tx);
    const [updated] = await tx.update(crmProposals).set({ status: 'SENT', sentAt: now, issuedSnapshot: snapshot as unknown as Record<string, unknown>, issuedHash: commandHash(snapshot), version: p.version + 1, updatedAt: now }).where(eq(crmProposals.id, p.id)).returning();
    const settings = await this.settingsInTx(a, tx);
    if (settings.proposalSentStageId && !['WON', 'LOST', 'DISQUALIFIED'].includes(opportunity.commercialStatus)) {
      const [stage] = await tx.select().from(crmPipelineStages).where(and(eq(crmPipelineStages.companyId, a.companyId), eq(crmPipelineStages.id, settings.proposalSentStageId), eq(crmPipelineStages.pipelineId, opportunity.pipelineId), isNull(crmPipelineStages.archivedAt))).limit(1);
      if (stage && stage.id !== opportunity.stageId) {
        await tx.update(crmOpportunities).set({ stageId: stage.id, version: opportunity.version + 1, updatedAt: now }).where(eq(crmOpportunities.id, opportunity.id));
        await this.history.recordAs(tx, a.companyId, historyActor(a), { contactId: p.contactId, opportunityId: p.opportunityId, kind: 'STAGE_CHANGED', changes: { before: opportunity.stageId, after: stage.id }, causeReference: `proposal:${p.id}` });
      }
    }
    await this.event(a, tx, updated, 'SENT', { status: p.status }, { status: updated.status });
    return updated;
  }
  /** Exclusão lógica da proposta sem pedido ativo. */
  async remove(ctx: CrmContext, id: string) {
    await this.database.db.transaction(async tx => {
      const a = await this.policy.access(ctx, 'write', tx), p = await this.row(a, id, tx, true);
      if (p.status === 'CONVERTED') throw new ConflictException({ code: 'PROPOSAL_CONVERTED', message: 'Proposta convertida em pedido não pode ser excluída.' });
      const [linked] = await tx.select({ id: sales.id }).from(sales).where(activeProposalSale(a.companyId, id)).limit(1);
      if (linked) throw new ConflictException({ code: 'PROPOSAL_HAS_ACTIVE_SALE', message: 'Esta proposta tem um pedido vinculado e não pode ser excluída.' });
      const now = new Date();
      const [deleted] = await tx.update(crmProposals).set({ deletedAt: now, deletedByUserId: a.userId, version: p.version + 1, updatedAt: now }).where(eq(crmProposals.id, id)).returning();
      await this.event(a, tx, deleted, 'DELETED', { status: p.status }, { deleted: true });
    });
  }
  duplicate(ctx: CrmContext, id: string, raw: { expectedVersion: number }, key: string) {
    const input = parseInput(proposalCommandSchema, raw);
    return this.command(ctx, `duplicate:${id}`, key, input, async (a, tx) => {
      const p = await this.row(a, id, tx, true); this.version(p, input.expectedVersion);
      const contact = await this.policy.contact(a, p.contactId, tx, 'share'); this.policy.activeContact(contact);
      const opportunity = await this.policy.opportunity(a, p.opportunityId, tx, true);
      if (opportunity.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação');
      const [customer] = await tx.select().from(customers).where(and(eq(customers.companyId, a.companyId), eq(customers.id, p.customerId))).for('share').limit(1);
      if (customer.status !== 'ACTIVE' || contact.customerId !== p.customerId) throw failure('PROPOSAL_CUSTOMER_INVALID', 'Revise o vínculo do cliente antes de duplicar');
      const source = p.issuedSnapshot ? p.issuedSnapshot as unknown as ProposalSnapshot : await this.snapshot(a, p, tx, new Date());
      const sourceItems = source.items.map(i => ({ serviceId: i.serviceId, quantity: i.quantity, unitPrice: i.unitPrice, description: i.descriptionSnapshot, discountType: i.discountType as 'AMOUNT' | 'PERCENT', discountInput: i.discountInput }));
      const rows = await this.items(a, sourceItems, tx, 'POST /crm/proposals/:id/duplicate', sourceItems.map(pricedTerms));
      const [counter] = await tx.insert(crmProposalCounters).values({ companyId: a.companyId, nextNumber: 2 }).onConflictDoUpdate({ target: crmProposalCounters.companyId, set: { nextNumber: sql`${crmProposalCounters.nextNumber} + 1` } }).returning();
      const [copy] = await tx.insert(crmProposals).values({ companyId: a.companyId, contactId: p.contactId, opportunityId: p.opportunityId, customerId: p.customerId, proposalNumber: counter.nextNumber - 1,
        replacesProposalId: p.id, recipientName: p.recipientName, recipientEmail: p.recipientEmail, recipientOrganization: p.recipientOrganization, recipientTaxId: p.recipientTaxId,
        ...proposalTotals(rows), createdByUserId: a.userId }).returning();
      await tx.insert(crmProposalItems).values(rows.map(r => ({ ...r, proposalId: copy.id })));
      await this.event(a, tx, copy, 'CREATED', null, { replacesProposalId: id, items: rows });
      return this.result(copy);
    });
  }
  convert(ctx: ProposalContext, id: string, raw: { expectedVersion: number }, key: string, actor: Actor) {
    const input = parseInput(proposalCommandSchema, raw);
    return this.command(ctx, `convert:${id}`, key, input, (a, tx) => this.convertWork(a, tx, id, input, actor));
  }
  /** Conversão na transação do chamador (ensaio e confirmação do Nero). A colisão do código do pedido é repetida em savepoint. */
  convertInTx(tx: CrmTx, ctx: ProposalContext, id: string, raw: { expectedVersion: number }, key: string, actor: Actor) {
    const input = parseInput(proposalCommandSchema, raw);
    return this.commandInTx(tx, ctx, `convert:${id}`, key, input, (a, inner) => this.convertWork(a, inner, id, input, actor));
  }
  private async convertWork(a: ProposalAccess, tx: CrmTx, id: string, input: { expectedVersion: number }, actor: Actor) {
    const p = await this.row(a, id, tx, true);
    const [existing] = await tx.select({ id: sales.id, orderCode: sales.orderCode, status: sales.status })
      .from(sales).where(activeProposalSale(a.companyId, id)).limit(1);
    if (existing) return { ...this.result(p), saleId: existing.id, orderCode: existing.orderCode, saleStatus: existing.status, reviewUrl: `/portal-de-servicos?editar=${existing.id}&empresa=${a.companyId}` };
    this.version(p, input.expectedVersion);
    if (p.status !== 'ACCEPTED') throw new ConflictException('Apenas uma proposta aceita pode ser convertida');
    const initial = await this.policy.opportunity(a, p.opportunityId, tx);
    if (initial.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação');
    const contact = await this.policy.contact(a, p.contactId, tx, 'share'); this.policy.activeContact(contact);
    if (contact.customerId !== p.customerId) throw failure('PROPOSAL_CUSTOMER_CONFLICT', 'Vínculo do cliente mudou. Revise antes de converter');
    const snapshot = p.issuedSnapshot as unknown as ProposalSnapshot;
    if (commandHash(snapshot) !== p.issuedHash) throw new ConflictException('Documento da proposta inconsistente');
    const saleInput = createSaleSchema.parse({ customerId: p.customerId, notes: `Proposta ${snapshot.proposalCode}`,
      items: snapshot.items.map(i => ({ serviceId: i.serviceId, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountAmount, description: i.descriptionSnapshot })), installments: [] });
    const sale = await this.saleService.createDraftRetryingInTx(tx, actor, randomUUID(), saleInput, 'POST /crm/proposals/:id/convert',
      { sourceProposalId: id, requestHash: commandHash({ proposalId: id, issuedHash: p.issuedHash }), frozenItems: snapshot.items });
    const opportunity = await this.policy.opportunity(a, p.opportunityId, tx, true);
    if (opportunity.archivedAt) throw failure('PROPOSAL_OPPORTUNITY_ARCHIVED', 'Restaure a negociação');
    await this.event(a, tx, p, 'SALE_DRAFT_CREATED', { status: p.status }, { status: p.status, saleId: sale.id, orderCode: sale.orderCode });
    return { ...this.result(p), saleId: sale.id, orderCode: sale.orderCode, saleStatus: sale.status, reviewUrl: `/portal-de-servicos?editar=${sale.id}&empresa=${a.companyId}` };
  }
  private async settingsInTx(a: CrmAccess, db: CrmDb) {
    await db.insert(crmSettings).values({ companyId: a.companyId }).onConflictDoNothing();
    const [settings] = await db.select().from(crmSettings).where(eq(crmSettings.companyId, a.companyId)).limit(1);
    return settings;
  }
  async settings(ctx: CrmContext) { const a = await this.policy.access(ctx, 'read'); return this.settingsInTx(a, this.database.db); }
  async updateSettings(ctx: CrmContext, raw: unknown) {
    const input = parseInput(proposalSettingsSchema, raw);
    return this.database.db.transaction(async tx => {
      const a = await this.policy.access(ctx, 'write', tx);
      requirePermission(a.actor, 'proposals.settings', 'PATCH /crm/proposal-settings');
      await this.settingsInTx(a, tx);
      const [old] = await tx.select().from(crmSettings).where(eq(crmSettings.companyId, a.companyId)).for('update').limit(1);
      if (old.version !== input.expectedVersion) throw new ConflictException('Configuração alterada');
      if (input.proposalSentStageId) {
        const [stage] = await tx.select().from(crmPipelineStages).where(and(eq(crmPipelineStages.companyId, a.companyId), eq(crmPipelineStages.id, input.proposalSentStageId), isNull(crmPipelineStages.archivedAt))).limit(1);
        if (!stage) throw failure('PROPOSAL_STAGE_INVALID', 'Etapa inválida');
      }
      const { expectedVersion: _, ...patch } = input;
      const [updated] = await tx.update(crmSettings).set({ ...patch, version: old.version + 1, updatedAt: new Date() }).where(eq(crmSettings.companyId, a.companyId)).returning();
      return updated;
    });
  }
}
