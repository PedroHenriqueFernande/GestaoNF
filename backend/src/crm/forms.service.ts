import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { companies, crmForms, crmLeadEntries } from '@gestaonf/database/schema';
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, max, or, sql } from 'drizzle-orm';
import { violatedConstraint } from '../common/validate.js';
import { CompanyLogoService } from '../companies/company-logo.service.js';
import { DatabaseService } from '../database/database.module.js';
import { commandHash, escapeLike, expectVersion, lockKeys, type CrmDb } from './crm-normalization.js';
import { CrmPolicyService } from './crm-policy.service.js';
import type { CrmContext } from './crm.schemas.js';
import {
  RESERVED_FORM_SLUGS, SLUG_PATTERN, consentText, defaultThankYou, slugify, withSuffix,
  type CreateForm, type FormListInput, type UpdateForm,
} from './form.schemas.js';

type FormRow = typeof crmForms.$inferSelect;

function presentForm(row: FormRow) {
  const { commandNamespace, idempotencyKey, requestHash, deletedByUserId, ...form } = row;
  return form;
}

const notFound = () => new NotFoundException({ statusCode: 404, code: 'FORM_NOT_FOUND', message: 'Formulário não encontrado.' });
const slugTaken = (suggestion: string, reason: 'TAKEN' | 'RESERVED' = 'TAKEN') =>
  new ConflictException({
    statusCode: 409, code: 'SLUG_TAKEN', reason, suggestion,
    message: reason === 'RESERVED' ? 'Este link não está disponível.' : 'Este link já está em uso.',
  });

@Injectable()
export class FormsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CrmPolicyService) private readonly policy: CrmPolicyService,
    @Inject(CompanyLogoService) private readonly logos: CompanyLogoService,
  ) {}

  private async freeSlug(db: CrmDb, base: string) {
    // O sufixo pode truncar a base. Busca por um prefixo comum a todos os candidatos.
    const prefix = withSuffix(base, Number.MAX_SAFE_INTEGER).replace(/-\d+$/, '');
    // Spec RLS 04, R1: slugs de todas as empresas pela função DEFINER (unicidade global; o RLS de crm_forms esconderia os outros).
    const rows = await db.execute<{ slug: string }>(sql`select app_form_slugs_taken as slug from public.app_form_slugs_taken(${prefix})`);
    const taken = new Set(rows.map(({ slug }) => slug));
    const free = (slug: string) => !taken.has(slug) && !RESERVED_FORM_SLUGS.has(slug);
    if (free(base)) return base;
    for (let suffix = 2; ; suffix++) {
      const slug = withSuffix(base, suffix);
      if (free(slug)) return slug;
    }
  }

  async suggestSlug(ctx: CrmContext, source: string) {
    await this.policy.access(ctx, 'read');
    const slug = SLUG_PATTERN.test(source) ? source : slugify(source);
    const suggestion = await this.freeSlug(this.database.db, slug);
    if (suggestion === slug) return { slug, available: true as const, suggestion: null };
    return { slug, available: false as const, suggestion, reason: RESERVED_FORM_SLUGS.has(slug) ? 'RESERVED' as const : 'TAKEN' as const };
  }

  async create(ctx: CrmContext, input: CreateForm, key: string) {
    const namespace = `crm.forms.create:${ctx.userId}`;
    const hash = commandHash(input);
    const { slug: explicitSlug, ...content } = input;
    const base = explicitSlug ?? slugify(input.name);
    const write = () => this.database.db.transaction(async (tx) => {
      const { companyId } = await this.policy.access(ctx, 'write', tx);
      await lockKeys(tx, [`crm:command:${companyId}:${namespace}:${key}`]);
      const [previous] = await tx.select().from(crmForms).where(and(
        eq(crmForms.companyId, companyId), eq(crmForms.commandNamespace, namespace), eq(crmForms.idempotencyKey, key),
      )).limit(1);
      if (previous) {
        if (previous.requestHash !== hash) {
          throw new ConflictException({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT', message: 'Chave reutilizada com dados diferentes' });
        }
        return presentForm(previous);
      }
      const slug = explicitSlug ?? await this.freeSlug(tx, base);
      if (RESERVED_FORM_SLUGS.has(slug)) throw slugTaken(await this.freeSlug(tx, slug), 'RESERVED');
      const [form] = await tx.insert(crmForms).values({
        ...content, companyId, slug, status: 'ACTIVE', createdByUserId: ctx.userId, updatedByUserId: ctx.userId,
        commandNamespace: namespace, idempotencyKey: key, requestHash: hash,
      }).returning();
      return presentForm(form);
    });

    for (let attempt = 0; ; attempt++) {
      try {
        return await write();
      } catch (error) {
        const constraint = violatedConstraint(error);
        const slugConflict = constraint === 'crm_forms_slug_uq';
        if (attempt === 0 && (constraint === 'crm_forms_command_uq' || (slugConflict && !explicitSlug))) continue;
        if (!slugConflict) throw error;
        throw slugTaken(await this.freeSlug(this.database.db, base));
      }
    }
  }

  async get(ctx: CrmContext, id: string) {
    const { companyId } = await this.policy.access(ctx, 'read');
    const [form] = await this.database.db.select().from(crmForms).where(this.availableForm(companyId, id)).limit(1);
    if (!form) throw notFound();
    return presentForm(form);
  }

  async list(ctx: CrmContext, input: FormListInput) {
    const { companyId } = await this.policy.access(ctx, 'read');
    return this.listForCompanies([companyId], input);
  }

  async listForCompanies(companyIds: readonly string[], input: FormListInput) {
    const db = this.database.db;
    const stats = db.select({
      companyId: crmLeadEntries.companyId, formId: crmLeadEntries.formId, entryCount: count().as('entry_count'), lastEntryAt: max(crmLeadEntries.receivedAt).as('last_entry_at'),
    }).from(crmLeadEntries).where(and(inArray(crmLeadEntries.companyId, [...companyIds]), isNotNull(crmLeadEntries.formId)))
      .groupBy(crmLeadEntries.companyId, crmLeadEntries.formId).as('form_stats');
    const search = input.search ? escapeLike(input.search) : undefined;
    const filter = and(
      inArray(crmForms.companyId, [...companyIds]), isNull(crmForms.deletedAt),
      input.status === 'ALL' ? undefined : eq(crmForms.status, input.status),
      search ? or(ilike(crmForms.name, search), ilike(crmForms.slug, search)) : undefined,
    );
    const [items, [total]] = await Promise.all([
      db.select({
        id: crmForms.id, companyId: crmForms.companyId, name: crmForms.name, slug: crmForms.slug, status: crmForms.status,
        entryCount: sql<number>`coalesce(${stats.entryCount}, 0)::int`, lastEntryAt: stats.lastEntryAt,
        updatedAt: crmForms.updatedAt, version: crmForms.version,
      }).from(crmForms).leftJoin(stats, and(eq(stats.companyId, crmForms.companyId), eq(stats.formId, crmForms.id))).where(filter)
        .orderBy(desc(crmForms.updatedAt), desc(crmForms.id)).limit(input.limit).offset(input.offset),
      db.select({ value: count() }).from(crmForms).where(filter),
    ]);
    return { items, total: total.value, limit: input.limit, offset: input.offset };
  }

  private availableForm(companyId: string, id: string) {
    return and(eq(crmForms.companyId, companyId), eq(crmForms.id, id), isNull(crmForms.deletedAt));
  }

  private mutate(ctx: CrmContext, id: string, expectedVersion: number, patch: Partial<typeof crmForms.$inferInsert>) {
    return this.database.db.transaction(async (tx) => {
      const { companyId } = await this.policy.access(ctx, 'write', tx);
      const filter = this.availableForm(companyId, id);
      const [old] = await tx.select({ version: crmForms.version }).from(crmForms).where(filter).for('update').limit(1);
      if (!old) throw notFound();
      expectVersion(old.version, expectedVersion);
      const [form] = await tx.update(crmForms)
        .set({ ...patch, version: old.version + 1, updatedAt: new Date(), updatedByUserId: ctx.userId }).where(filter).returning();
      return presentForm(form);
    });
  }

  update(ctx: CrmContext, id: string, input: UpdateForm) {
    const { expectedVersion, ...patch } = input;
    return this.mutate(ctx, id, expectedVersion, patch);
  }

  async remove(ctx: CrmContext, id: string, expectedVersion: number) {
    await this.mutate(ctx, id, expectedVersion, { deletedAt: new Date(), deletedByUserId: ctx.userId });
  }

  /** Opções do filtro do CRM, incluindo excluídos. O guard autoriza o escopo recebido. */
  async options(companyIds: readonly string[]) {
    const items = await this.database.db.select({
      id: crmForms.id, companyId: crmForms.companyId, name: crmForms.name, slug: crmForms.slug,
      deleted: sql<boolean>`${crmForms.deletedAt} IS NOT NULL`,
    }).from(crmForms).where(inArray(crmForms.companyId, [...companyIds]))
      .orderBy(asc(crmForms.name), asc(crmForms.slug));
    return { items };
  }

  async previewContext(ctx: CrmContext) {
    const { companyId } = await this.policy.access(ctx, 'read');
    const [{ tradeName }] = await this.database.db.select({ tradeName: companies.tradeName }).from(companies).where(eq(companies.id, companyId)).limit(1);
    return {
      company: { tradeName, logoUrl: await this.logos.previewLogoUrl(companyId) },
      consentText: consentText(tradeName), defaultThankYouMessage: defaultThankYou(tradeName),
    };
  }
}
