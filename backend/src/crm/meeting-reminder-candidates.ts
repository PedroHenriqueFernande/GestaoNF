// backend/src/crm/meeting-reminder-candidates.ts
import { Inject, Injectable } from '@nestjs/common';
import { crmMeetingReminderOccurrences as occurrences } from '@gestaonf/database/schema';
import { and, asc, eq, lte } from 'drizzle-orm';
import { SystemDatabaseService } from '../database/system-database.service.js';

/**
 * R3 (Spec RLS 04): a varredura de lembretes vencidos atravessa empresas, por isso roda no pool system (F2).
 * Devolve só as chaves. O processamento fica no app, uma ocorrência por vez, no contexto de job da empresa (R25 da 01).
 */
@Injectable()
export class MeetingReminderCandidates {
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService) {}

  dueOccurrences(now: Date, limit = 100) {
    return this.system.db.select({ id: occurrences.id, meetingId: occurrences.meetingId, companyId: occurrences.companyId })
      .from(occurrences).where(and(eq(occurrences.status, 'PENDING'), lte(occurrences.remindAt, now)))
      .orderBy(asc(occurrences.remindAt), asc(occurrences.id)).limit(limit);
  }
}
