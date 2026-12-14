// backend/src/users/invitation-expiry-candidates.ts
import { Inject, Injectable } from '@nestjs/common';
import { userInvitations } from '@gestaonf/database/schema';
import { and, eq, lte } from 'drizzle-orm';
import { SystemDatabaseService } from '../database/system-database.service.js';

/**
 * R7 (Spec RLS 02): a varredura de convites vencidos atravessa contratações, por isso roda no pool system (F2).
 * Devolve só os IDs. O processamento fica no app, uma contratação por vez (UsersService.expireDue).
 */
@Injectable()
export class InvitationExpiryCandidates {
  constructor(@Inject(SystemDatabaseService) private readonly system: SystemDatabaseService) {}

  async dueAccounts(limit = 50): Promise<string[]> {
    const rows = await this.system.db.selectDistinct({ accountId: userInvitations.accountId }).from(userInvitations)
      .where(and(eq(userInvitations.status, 'PENDING'), lte(userInvitations.expiresAt, new Date()))).limit(limit);
    return rows.map((row) => row.accountId);
  }
}
