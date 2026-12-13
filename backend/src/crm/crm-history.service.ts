import { Inject, Injectable } from '@nestjs/common';
import { crmActivities, crmLeadEntries, crmMeetings, crmOpportunities } from '@gestaonf/database/schema';
import { and, count, desc, eq, exists, isNull, or } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { CrmPolicyService } from './crm-policy.service.js';
import type { CrmAccess } from './crm-policy.service.js';
import { statusChangeTimestamps, type CrmTx } from './crm-normalization.js';
import type { CrmContext, PageInput } from './crm.schemas.js';

export type HistoryActor =
  | { type: 'USER'; userId: string; causeReference?: string }
  /** Gravação feita pelo Nero a pedido do usuário (o banco exige o usuário para NERO). */
  | { type: 'NERO'; userId: string; causeReference: string }
  | { type: 'INTEGRATION'; userId: null; causeReference: string };

type HistoryEntry = Omit<typeof crmActivities.$inferInsert, 'companyId' | 'actorType' | 'actorUserId'>;

@Injectable()
export class CrmHistoryService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(CrmPolicyService) private readonly policy: CrmPolicyService) {}
  record(tx: CrmTx, a: CrmAccess, data: HistoryEntry) {
    return this.recordAs(tx, a.companyId, { type: 'USER', userId: a.userId }, data);
  }
  recordAs(tx: CrmTx, companyId: string, actor: HistoryActor, data: HistoryEntry) {
    const timestamps = data.kind === 'STATUS_CHANGED' ? statusChangeTimestamps(data) : {};
    return tx.insert(crmActivities).values({
      ...data, ...timestamps, companyId, actorType: actor.type, actorUserId: actor.userId,
      causeReference: data.causeReference ?? actor.causeReference ?? null,
    }).returning();
  }
  async list(ctx: CrmContext, contactId: string, input: PageInput) {
    const db = this.database.db, a = await this.policy.access(ctx, 'read');
    await this.policy.contact(a, contactId);
    const visibleOpportunity = exists(db.select({ id: crmOpportunities.id }).from(crmOpportunities).where(and(this.policy.opportunityScope(a), eq(crmOpportunities.id, crmActivities.opportunityId))));
    const visibleEntry = exists(db.select({ id: crmLeadEntries.id }).from(crmLeadEntries).where(and(this.policy.entryScope(a), eq(crmLeadEntries.id, crmActivities.entryId))));
    const visibleMeeting = exists(db.select({ id: crmMeetings.id }).from(crmMeetings).where(and(this.policy.meetingScope(a), eq(crmMeetings.id, crmActivities.meetingId))));
    const filter = and(eq(crmActivities.companyId, a.companyId), eq(crmActivities.contactId, contactId), or(isNull(crmActivities.opportunityId), visibleOpportunity), or(isNull(crmActivities.entryId), visibleEntry), or(isNull(crmActivities.meetingId), visibleMeeting));
    const [items, [total]] = await Promise.all([
      db.select().from(crmActivities).where(filter).orderBy(desc(crmActivities.recordedAt), desc(crmActivities.id)).limit(input.limit).offset(input.offset),
      db.select({ value: count() }).from(crmActivities).where(filter),
    ]);
    return { items, total: total.value, ...input };
  }
}
