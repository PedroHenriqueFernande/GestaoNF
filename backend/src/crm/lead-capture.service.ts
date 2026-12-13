import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { crmContacts, crmLeadEntries, crmOpportunities, crmPipelines, crmPipelineStages } from '@gestaonf/database/schema';
import { and, asc, eq, isNull, or } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { parseInput, isUniqueViolation } from '../common/validate.js';
import { CrmPolicyService } from './crm-policy.service.js';
import { CrmHistoryService, type HistoryActor } from './crm-history.service.js';
import { commandHash, lockKeys, phoneKey, validateDocument, type CrmTx } from './crm-normalization.js';
import { createLeadSchema, createEntrySchema, idSchema, keySchema, type CrmContext, type CreateLead, type CreateEntry } from './crm.schemas.js';

// Only backend adapters may provide these verified references. HTTP never accepts them.
export type VerifiedCaptureSource = {
  kind: 'FORM' | 'META_ADS' | 'GOOGLE_ADS' | 'IMPORT' | 'NERO' | 'API';
  namespace: string; eventId: string; formReference?: string;
  externalCampaignId?: string; externalAdId?: string;
};

type Contact = typeof crmContacts.$inferSelect;
type PersistCapture = {
  companyId: string;
  actor: HistoryActor;
  destination: { pipelineId: string; stageId: string };
  contact: { existing: Contact } | { create: Omit<typeof crmContacts.$inferInsert, 'companyId'> };
  entry: Omit<typeof crmLeadEntries.$inferInsert, 'companyId' | 'contactId' | 'actorUserId'>;
  card: { title?: string; primaryServiceId: string | null; assignedUserId: string | null };
};

export type FormCapture = {
  companyId: string;
  formId: string;
  formName: string;
  /** Candidato resolvido no envio. A captação trava e revalida o contato após o lock do funil. */
  candidateContactId?: string;
  profile: { name: string; email: string; phone: string; phoneKey: string };
  utm: Partial<Record<'utmSource' | 'utmMedium' | 'utmCampaign' | 'utmContent' | 'utmTerm', string | null>>;
  formResponse: Record<string, unknown>;
  key: string;
  hash: string;
};

@Injectable()
export class LeadCaptureService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CrmPolicyService) private readonly policy: CrmPolicyService,
    @Inject(CrmHistoryService) private readonly history: CrmHistoryService) {}

  create(ctx: CrmContext, input: CreateLead, key: string) {
    return this.capture(ctx, parseInput(createLeadSchema, input), parseInput(keySchema, key));
  }
  addEntry(ctx: CrmContext, id: string, input: CreateEntry, key: string) {
    return this.capture(ctx, parseInput(createEntrySchema, input), parseInput(keySchema, key), parseInput(idSchema, id));
  }
  async capture(ctx: CrmContext, input: CreateLead | CreateEntry, key: string, contactId?: string, source?: VerifiedCaptureSource) {
    key = parseInput(keySchema, key);
    if (contactId) { contactId = parseInput(idSchema, contactId); input = parseInput(createEntrySchema, input); }
    else input = parseInput(createLeadSchema, input);
    if (source && (!source.namespace.trim() || source.namespace.length > 160 || !source.eventId.trim() || source.eventId.length > 200 || (source.formReference?.length ?? 0) > 200 || (source.externalAdId?.length ?? 0) > 200 || (source.externalCampaignId?.length ?? 0) > 200)) throw new BadRequestException('Referência de captação inválida');
    const work = () => this.database.db.transaction((tx) => this.captureInTx(ctx, input, key, tx, contactId, source));
    try { return await work(); } catch (error) {
      if (isUniqueViolation(error)) return work();
      throw error;
    }
  }
  /** Internal composition boundary: caller owns the transaction and validates input. */
  async captureInTx(ctx: CrmContext, input: CreateLead | CreateEntry, key: string, tx: CrmTx, contactId?: string, source?: VerifiedCaptureSource) {
    const namespace = `${source ? source.kind.toLowerCase() : 'manual'}:${contactId ? 'entry' : 'lead'}:${ctx.userId}`;
    const hash = commandHash({ contactId: contactId ?? null, input, source: source ?? null });
    const a = await this.policy.access(ctx, 'write', tx);
    await lockKeys(tx, [`crm:command:${ctx.companyId}:${namespace}:${key}`, ...(source ? [`crm:event:${ctx.companyId}:${source.namespace}:${source.eventId}`] : [])]);
    const [previous] = await tx.select().from(crmLeadEntries).where(and(eq(crmLeadEntries.companyId, ctx.companyId), or(
      and(eq(crmLeadEntries.commandNamespace, namespace), eq(crmLeadEntries.idempotencyKey, key)),
      ...(source ? [and(eq(crmLeadEntries.sourceNamespace, source.namespace), eq(crmLeadEntries.sourceEventId, source.eventId))] : []),
    ))).limit(1);
    if (previous) {
      if (previous.requestHash !== hash) throw new ConflictException('Chave ou evento reutilizado com dados diferentes');
      const [card] = await tx.select().from(crmOpportunities).where(and(this.policy.opportunityScope(a), eq(crmOpportunities.originEntryId, previous.id))).limit(1);
      if (!card) throw new ConflictException('Captação anterior indisponível para este usuário');
      await this.policy.contact(a, card.contactId, tx);
      return { leadId: card.contactId, entryId: previous.id, opportunityId: card.id };
    }

    const destination = await this.destination(tx, ctx.companyId, ctx.userId, input.pipelineId);
    const profile = 'lead' in input ? input.lead : undefined;
    const cardAssignee = input.assignedUserId === undefined
      ? (profile?.assignedUserId === undefined ? ctx.userId : profile.assignedUserId)
      : input.assignedUserId;
    await this.policy.assignee(a, cardAssignee, tx);
    const service = await this.policy.service(a, input.interest.primaryServiceId, tx);

    let contact: PersistCapture['contact'];
    if (contactId) {
      const existing = await this.policy.contact(a, contactId, tx, true);
      this.policy.activeContact(existing);
      contact = { existing };
    } else {
      if (!profile) throw new BadRequestException('Informe os dados do novo lead');
      validateDocument(profile);
      const assignee = profile.assignedUserId === undefined ? ctx.userId : profile.assignedUserId;
      await this.policy.assignee(a, assignee, tx);
      contact = { create: {
        name: profile.name, organizationName: profile.organizationName ?? null,
        email: profile.email ?? null, phone: profile.phone ?? null, phoneKey: phoneKey(profile.phone),
        taxId: profile.taxId ?? null, taxIdKind: profile.taxIdKind ?? null, notes: profile.notes ?? null,
        assignedUserId: assignee, createdByUserId: ctx.userId,
      } };
    }
    const snapshot = profile ? Object.fromEntries(Object.entries(profile)
      .filter(([key]) => ['name', 'organizationName', 'email', 'phone', 'taxId', 'taxIdKind', 'notes'].includes(key))) : {};
    const primaryServiceId = input.interest.primaryServiceId ?? null;
    return this.persistInTx(tx, {
      companyId: ctx.companyId,
      actor: source?.kind === 'NERO' ? { type: 'NERO', userId: ctx.userId, causeReference: `nero:${source.eventId}` } : { type: 'USER', userId: ctx.userId },
      destination, contact,
      entry: {
        captureKind: source?.kind ?? 'MANUAL',
        ...input.capture, sourceNamespace: source?.namespace ?? null, sourceEventId: source?.eventId ?? null,
        sourceFormReference: source?.formReference ?? null, externalCampaignId: source?.externalCampaignId ?? null, externalAdId: source?.externalAdId ?? null,
        primaryServiceId, submittedContact: snapshot, commandNamespace: namespace, idempotencyKey: key, requestHash: hash,
      },
      card: { title: input.title ?? service?.name, primaryServiceId, assignedUserId: cardAssignee },
    });
  }

  /** O chamador mantém os locks do comando, do formulário e do match na mesma transação. */
  async captureFormInTx(tx: CrmTx, capture: FormCapture) {
    const { companyId, formId, formName, candidateContactId, profile, utm, formResponse, key, hash } = capture;
    const { name, email, phone, phoneKey } = profile;
    const destination = await this.destination(tx, companyId, null);
    let existing: Contact | undefined;
    if (candidateContactId) {
      const [candidate] = await tx.select().from(crmContacts)
        .where(and(eq(crmContacts.companyId, companyId), eq(crmContacts.id, candidateContactId))).for('update').limit(1);
      if (candidate && !candidate.archivedAt && (candidate.phoneKey === phoneKey || candidate.email === email)) {
        existing = candidate;
      }
    }
    const namespace = `form:${formId}`;
    const result = await this.persistInTx(tx, {
      companyId, actor: { type: 'INTEGRATION', userId: null, causeReference: namespace }, destination,
      contact: existing ? { existing } : { create: { name, email, phone, phoneKey, assignedUserId: null, createdByUserId: null } },
      entry: {
        captureKind: 'FORM', ...utm, formId, formResponse, submittedContact: { name, email, phone },
        commandNamespace: namespace, idempotencyKey: key, requestHash: hash,
      },
      card: { title: formName, primaryServiceId: null, assignedUserId: null },
    });
    return { ...result, contactReused: Boolean(existing) };
  }

  private async persistInTx(tx: CrmTx, capture: PersistCapture) {
    const { companyId, actor, destination } = capture;
    let contact: Contact;
    if ('existing' in capture.contact) contact = capture.contact.existing;
    else {
      [contact] = await tx.insert(crmContacts).values({ ...capture.contact.create, companyId }).returning();
      await this.history.recordAs(tx, companyId, actor, { contactId: contact.id, kind: 'CONTACT_CREATED', changes: { name: contact.name } });
    }
    const [entry] = await tx.insert(crmLeadEntries).values({
      ...capture.entry, companyId, contactId: contact.id, actorUserId: actor.userId,
    }).returning();
    const [card] = await tx.insert(crmOpportunities).values({
      companyId, contactId: contact.id, originEntryId: entry.id, ...destination,
      title: (capture.card.title ?? `Atendimento de ${contact.name}`).slice(0, 200),
      primaryServiceId: capture.card.primaryServiceId, assignedUserId: capture.card.assignedUserId, createdByUserId: actor.userId,
    }).returning();
    const ids = { contactId: contact.id, entryId: entry.id, opportunityId: card.id };
    await this.history.recordAs(tx, companyId, actor, {
      ...ids, kind: 'ENTRY_RECEIVED', changes: { captureKind: entry.captureKind, ...(entry.formId ? { formId: entry.formId } : {}) },
    });
    await this.history.recordAs(tx, companyId, actor, { ...ids, kind: 'OPPORTUNITY_CREATED', changes: { status: 'NEW', stageId: card.stageId } });
    return { leadId: contact.id, entryId: entry.id, opportunityId: card.id };
  }

  private async destination(tx: CrmTx, companyId: string, createdByUserId: string | null, requestedId?: string) {
    await lockKeys(tx, [`crm:pipeline:${companyId}`]);
    let [pipeline] = await tx.select().from(crmPipelines).where(and(eq(crmPipelines.companyId, companyId), isNull(crmPipelines.archivedAt), requestedId ? eq(crmPipelines.id, requestedId) : eq(crmPipelines.isDefault, true))).for('share').limit(1);
    if (!pipeline && requestedId) throw new BadRequestException('Funil inválido ou arquivado');
    if (!pipeline) {
      [pipeline] = await tx.insert(crmPipelines).values({ companyId, name: 'Funil comercial', isDefault: true, createdByUserId }).returning();
      await tx.insert(crmPipelineStages).values({ companyId, pipelineId: pipeline.id, name: 'Novo lead', position: 1, isEntry: true });
    }
    const [stage] = await tx.select().from(crmPipelineStages).where(and(eq(crmPipelineStages.companyId, companyId), eq(crmPipelineStages.pipelineId, pipeline.id), isNull(crmPipelineStages.archivedAt))).orderBy(asc(crmPipelineStages.position), asc(crmPipelineStages.id)).for('share').limit(1);
    if (!stage?.isEntry) throw new ConflictException('Funil sem primeira coluna de entrada válida');
    return { pipelineId: pipeline.id, stageId: stage.id };
  }
}
