import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { crmContacts, crmLeadEntries, crmOpportunities, crmActivities, crmForms, customers, services } from '@gestaonf/database/schema';
import { and, asc, count, desc, eq, exists, isNotNull, isNull, not, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module.js';
import { createdByThisTransaction } from './crm-transaction.js';
import { CrmPolicyService } from './crm-policy.service.js';
import { CrmHistoryService } from './crm-history.service.js';
import { changedFields, commandHash, expectVersion, lockKeys, phoneKey, terminal, validateDocument, type CrmDb, type CrmTx } from './crm-normalization.js';
import { contactFilters, negotiationFilters, needsNegotiation, entryJoin, inCompanies, publicEntry, publicEntryColumns, servicePriceJoin, servicePriceSummary } from './crm-query.js';
import { candidatesSchema, captureOptionsSchema, customerLinkSchema, keySchema, noteSchema, updateLeadSchema, type CrmContext, type ListInput, type PageInput } from './crm.schemas.js';
import { escapeLike } from './crm-normalization.js';
import { parseInput } from '../common/validate.js';
import { can, requirePermission } from '../permissions/actor.js';

/** Identificação da entrada de formulário mostrada ao Nero (D14): lead, formulário, data e contato; nunca a resposta. */
const formEntryColumns = {
  id: crmLeadEntries.id, leadId: crmLeadEntries.contactId, formId: crmLeadEntries.formId, formName: crmForms.name,
  receivedAt: crmLeadEntries.receivedAt, name: crmContacts.name, phone: crmContacts.phone, email: crmContacts.email,
};
/** Respostas como gravadas na submissão (`form-answers.ts`, `SnapshotAnswer`). */
const storedAnswers = z.object({ answers: z.array(z.object({ fieldId: z.string(), label: z.string(), kind: z.string(), value: z.unknown() })) });

@Injectable()
export class LeadsService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CrmPolicyService) private readonly policy: CrmPolicyService,
    @Inject(CrmHistoryService) private readonly history: CrmHistoryService) {}
  async list(ctx: CrmContext, input: ListInput) {
    const a = await this.policy.access(ctx, 'read');
    return this.page(this.listConditions([a.companyId], input), input);
  }
  overview(companyIds: readonly string[], input: ListInput) {
    return this.page(this.listConditions(companyIds, input), input);
  }
  listConditions(companyIds: readonly string[], input: ListInput) {
    const filters = [inCompanies(crmContacts.companyId, companyIds), ...contactFilters(input)];
    if (needsNegotiation(input)) {
      filters.push(exists(this.database.db.select({ id: crmOpportunities.id }).from(crmOpportunities).innerJoin(crmLeadEntries, entryJoin)
        .where(and(eq(crmOpportunities.companyId, crmContacts.companyId), eq(crmOpportunities.contactId, crmContacts.id), ...negotiationFilters(input)))));
    }
    return and(...filters);
  }
  private async page(filter: SQL | undefined, input: ListInput) {
    const db = this.database.db;
    const [items, [total]] = await Promise.all([
      db.select().from(crmContacts).where(filter).orderBy(desc(crmContacts.createdAt), desc(crmContacts.id)).limit(input.limit).offset(input.offset),
      db.select({ value: count() }).from(crmContacts).where(filter),
    ]);
    return { items, total: total.value, limit: input.limit, offset: input.offset };
  }
  async get(ctx: CrmContext, id: string) {
    const db = this.database.db, a = await this.policy.access(ctx, 'read'), contact = await this.policy.contact(a, id);
    const [[summary], [firstEntry]] = await Promise.all([
      db.select({ opportunities: count(), ...servicePriceSummary }).from(crmOpportunities)
        .leftJoin(services, servicePriceJoin(can(a.actor, 'services.access') ? [a.companyId] : []))
        .where(and(this.policy.opportunityScope(a), eq(crmOpportunities.contactId, id), isNull(crmOpportunities.archivedAt))),
      db.select(publicEntryColumns).from(crmLeadEntries).where(and(this.policy.entryScope(a), eq(crmLeadEntries.contactId, id))).orderBy(asc(crmLeadEntries.receivedAt), asc(crmLeadEntries.id)).limit(1),
    ]);
    return { ...contact, summary, firstVisibleEntry: firstEntry ? publicEntry(firstEntry) : null, visibility: 'COMPANY' as const };
  }
  async entries(ctx: CrmContext, id: string, input: PageInput) {
    const db = this.database.db, a = await this.policy.access(ctx, 'read');
    await this.policy.contact(a, id);
    const filter = and(this.policy.entryScope(a), eq(crmLeadEntries.contactId, id));
    const [items, [total]] = await Promise.all([
      db.select(publicEntryColumns).from(crmLeadEntries).where(filter).orderBy(desc(crmLeadEntries.receivedAt), desc(crmLeadEntries.id)).limit(input.limit).offset(input.offset),
      db.select({ value: count() }).from(crmLeadEntries).where(filter),
    ]);
    return { items: items.map((entry) => publicEntry(entry)), total: total.value, ...input };
  }
  async update(ctx: CrmContext, id: string, input: z.output<typeof updateLeadSchema>) {
    return this.database.db.transaction(async (tx) => {
      const a = await this.policy.access(ctx, 'write', tx), old = await this.policy.contact(a, id, tx, true);
      this.policy.activeContact(old); expectVersion(old.version, input.expectedVersion);
      const { expectedVersion: _version, ...patch } = input;
      if (patch.assignedUserId !== undefined) await this.policy.assignee(a, patch.assignedUserId, tx, old);
      validateDocument({ taxId: patch.taxId === undefined ? old.taxId : patch.taxId, taxIdKind: patch.taxIdKind === undefined ? old.taxIdKind : patch.taxIdKind });
      const changes = changedFields(old, patch);
      if (!Object.keys(changes).length) return old;
      const [row] = await tx.update(crmContacts).set({ ...patch, ...(patch.phone !== undefined ? { phoneKey: phoneKey(patch.phone) } : {}), version: old.version + 1, updatedAt: new Date() }).where(and(eq(crmContacts.companyId, ctx.companyId), eq(crmContacts.id, id))).returning();
      await this.history.record(tx, a, { contactId: id, kind: 'CONTACT_UPDATED', changes });
      return row;
    });
  }
  async linkCustomer(ctx: CrmContext, id: string, input: z.output<typeof customerLinkSchema>) {
    return this.database.db.transaction(async (tx) => {
      const a = await this.policy.access(ctx, 'write', tx), old = await this.policy.contact(a, id, tx, true);
      this.policy.activeContact(old); expectVersion(old.version, input.expectedVersion);
      if (input.customerId) {
        const [customer] = await tx.select({ id: customers.id }).from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, input.customerId), eq(customers.status, 'ACTIVE'))).for('share').limit(1);
        if (!customer) throw new BadRequestException('Cliente inválido ou inativo');
      }
      if (input.customerId === old.customerId) return old;
      const [row] = await tx.update(crmContacts).set({ customerId: input.customerId, version: old.version + 1, updatedAt: new Date() }).where(and(eq(crmContacts.companyId, ctx.companyId), eq(crmContacts.id, id))).returning();
      await this.history.record(tx, a, { contactId: id, kind: 'CUSTOMER_LINKED', changes: { customerId: { before: old.customerId, after: input.customerId } } });
      return row;
    });
  }
  async archive(ctx: CrmContext, id: string, expectedVersion: number, restore = false) {
    return this.database.db.transaction(async (tx) => {
      const a = await this.policy.access(ctx, 'write', tx);
      requirePermission(a.actor, 'crm.archive', restore ? 'POST /crm/leads/:id/restore' : 'POST /crm/leads/:id/archive');
      const old = await this.policy.contact(a, id, tx, true); expectVersion(old.version, expectedVersion);
      if (restore ? !old.archivedAt : !!old.archivedAt) return old;
      const now = new Date();
      if (!restore) {
        const cards = await tx.select().from(crmOpportunities).where(and(eq(crmOpportunities.companyId, ctx.companyId), eq(crmOpportunities.contactId, id))).orderBy(asc(crmOpportunities.id)).for('update');
        if (cards.some((c) => !c.archivedAt && !terminal(c.commercialStatus))) throw new ConflictException('Trate ou arquive as negociações abertas antes de arquivar o lead');
        for (const card of cards.filter((c) => !c.archivedAt)) {
          await tx.update(crmOpportunities).set({ archivedAt: now, version: card.version + 1, updatedAt: now, lastActivityAt: now }).where(and(eq(crmOpportunities.companyId, ctx.companyId), eq(crmOpportunities.id, card.id)));
          await this.history.record(tx, a, { contactId: id, opportunityId: card.id, kind: 'ARCHIVED', changes: { archivedAt: now.toISOString() } });
        }
      }
      const [row] = await tx.update(crmContacts).set({ archivedAt: restore ? null : now, version: old.version + 1, updatedAt: now }).where(and(eq(crmContacts.companyId, ctx.companyId), eq(crmContacts.id, id))).returning();
      await this.history.record(tx, a, { contactId: id, kind: restore ? 'RESTORED' : 'ARCHIVED', changes: { archivedAt: restore ? null : now.toISOString() } });
      return row;
    });
  }
  async addNote(ctx: CrmContext, id: string, input: z.output<typeof noteSchema>, key: string) {
    key = parseInput(keySchema, key);
    const namespace = `note:${ctx.userId}`, hash = commandHash({ contactId: id, input });
    return this.database.db.transaction(async (tx) => {
      const a = await this.policy.access(ctx, 'write', tx);
      await lockKeys(tx, [`crm:note:${ctx.companyId}:${namespace}:${key}`]);
      const contact = await this.policy.contact(a, id, tx, true); this.policy.activeContact(contact);
      const card = input.opportunityId ? await this.policy.opportunity(a, input.opportunityId, tx, true) : null;
      if (card && (card.contactId !== id || card.archivedAt)) throw new BadRequestException('Negociação inválida ou arquivada para este lead');
      const [previous] = await tx.select().from(crmActivities).where(and(eq(crmActivities.companyId, ctx.companyId), eq(crmActivities.commandNamespace, namespace), eq(crmActivities.idempotencyKey, key))).limit(1);
      if (previous) {
        if (previous.requestHash !== hash) throw new ConflictException('Chave reutilizada com dados diferentes');
        return { id: previous.id };
      }
      const [activity] = await this.history.record(tx, a, { contactId: id, opportunityId: card?.id, note: input.note, kind: 'NOTE_ADDED', commandNamespace: namespace, idempotencyKey: key, requestHash: hash });
      if (card) await tx.update(crmOpportunities).set({ lastActivityAt: new Date(), updatedAt: new Date(), version: card.version + 1 }).where(and(eq(crmOpportunities.companyId, ctx.companyId), eq(crmOpportunities.id, card.id)));
      return { id: activity.id };
    });
  }
  candidates(ctx: CrmContext, input: z.output<typeof candidatesSchema>) {
    return this.findCandidates(this.database.db, ctx, input);
  }
  /**
   * Candidatos lidos na transação do chamador (ex.: lote do Nero), sem os contatos que ela própria criou
   * (o que o lote cria não é duplicata do que ele vai gravar); contatos de transações concorrentes continuam valendo.
   */
  candidatesInTx(tx: CrmTx, ctx: CrmContext, input: z.output<typeof candidatesSchema>) {
    return this.findCandidates(tx, ctx, input, not(createdByThisTransaction(crmContacts, crmContacts.createdAt)));
  }
  private async findCandidates(db: CrmDb, ctx: CrmContext, input: z.output<typeof candidatesSchema>, extra?: SQL) {
    const a = await this.policy.access(ctx, 'read', db), key = phoneKey(input.phone);
    const matches = [ ...(input.email ? [eq(crmContacts.email, input.email)] : []), ...(input.taxId ? [eq(crmContacts.taxId, input.taxId)] : []), ...(key ? [eq(crmContacts.phoneKey, key)] : []) ];
    if (!matches.length) return { items: [] };
    const items = await db.select({ id: crmContacts.id, name: crmContacts.name, email: crmContacts.email, phone: crmContacts.phone, taxId: crmContacts.taxId }).from(crmContacts)
      .where(and(this.policy.contactScope(a), isNull(crmContacts.archivedAt), or(...matches), extra)).orderBy(desc(crmContacts.createdAt), desc(crmContacts.id)).limit(20);
    return { items };
  }
  async captureOptions(ctx: CrmContext, input: z.output<typeof captureOptionsSchema>) {
    const a = await this.policy.access(ctx, 'read'), db = this.database.db, column = crmLeadEntries[input.field];
    const filter = and(this.policy.entryScope(a), sql`${column} IS NOT NULL`, ...(input.search ? [sql`lower(${column}) like ${escapeLike(input.search.toLowerCase())}`] : []));
    const normalized = sql`lower(btrim(${column}))`;
    const [items, [total]] = await Promise.all([
      db.select({ value: sql<string>`min(${column})`, normalized: sql<string>`${normalized}` }).from(crmLeadEntries).where(filter).groupBy(normalized).orderBy(normalized).limit(input.limit).offset(input.offset),
      db.select({ value: sql<number>`count(distinct ${normalized})::integer` }).from(crmLeadEntries).where(filter),
    ]);
    return { items, total: total.value, limit: input.limit, offset: input.offset };
  }
  /** Entradas recentes de formulário (Nero): da empresa, de lead não arquivado, sem a resposta. */
  async formEntries(ctx: CrmContext, input: { formId: string | null; limit: number }) {
    const a = await this.policy.access(ctx, 'read'), db = this.database.db;
    const contactJoin = and(eq(crmContacts.companyId, crmLeadEntries.companyId), eq(crmContacts.id, crmLeadEntries.contactId));
    const formJoin = and(eq(crmForms.companyId, crmLeadEntries.companyId), eq(crmForms.id, crmLeadEntries.formId));
    const filter = and(this.policy.entryScope(a), isNotNull(crmLeadEntries.formId), isNull(crmContacts.archivedAt),
      input.formId ? eq(crmLeadEntries.formId, input.formId) : undefined);
    const [items, [total]] = await Promise.all([
      db.select(formEntryColumns).from(crmLeadEntries).innerJoin(crmContacts, contactJoin).innerJoin(crmForms, formJoin)
        .where(filter).orderBy(desc(crmLeadEntries.receivedAt), desc(crmLeadEntries.id)).limit(input.limit),
      db.select({ value: count() }).from(crmLeadEntries).innerJoin(crmContacts, contactJoin).where(filter),
    ]);
    return { items, total: total.value };
  }
  /** Resposta completa de uma entrada, a gravada na submissão (RN-12), nunca recalculada. */
  async formEntryResponse(ctx: CrmContext, entryId: string) {
    const a = await this.policy.access(ctx, 'read');
    const [row] = await this.database.db.select({ ...formEntryColumns, response: crmLeadEntries.formResponse }).from(crmLeadEntries)
      .innerJoin(crmContacts, and(eq(crmContacts.companyId, crmLeadEntries.companyId), eq(crmContacts.id, crmLeadEntries.contactId)))
      .innerJoin(crmForms, and(eq(crmForms.companyId, crmLeadEntries.companyId), eq(crmForms.id, crmLeadEntries.formId)))
      .where(and(this.policy.entryScope(a), eq(crmLeadEntries.id, entryId), isNull(crmContacts.archivedAt))).limit(1);
    if (!row) throw new NotFoundException('Entrada não encontrada');
    const { response, ...entry } = row;
    const parsed = storedAnswers.safeParse(response);
    return { ...entry, answers: parsed.success ? parsed.data.answers : [] };
  }
}
