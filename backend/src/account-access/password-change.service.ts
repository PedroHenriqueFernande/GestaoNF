import { BadRequestException, ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { passwordResetTokens, userCredentials, users } from '@gestaonf/database/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import { AuthService } from '../auth/auth.service.js';
import { EmailsService } from '../emails/emails.service.js';
import { enqueuePasswordChangedInTx } from './account-emails.js';
import type { ChangePasswordInput } from './account-access.schemas.js';

@Injectable()
export class PasswordChangeService {
  private readonly logger = new Logger(PasswordChangeService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
    @Inject(EmailsService) private readonly emails: EmailsService,
  ) {}

  /** Spec Endurecimento E3.3. Limite antes do scrypt; o hash verificado é conferido de novo sob lock. */
  async changePassword(userId: string, authVersion: number, input: Pick<ChangePasswordInput, 'currentPassword' | 'newPassword'>) {
    await this.throttle.consume(RATE_LIMITS.passwordChangeUser, userId);
    const [credential] = await this.database.db.select({ passwordHash: userCredentials.passwordHash })
      .from(userCredentials).where(eq(userCredentials.userId, userId)).limit(1);
    const verifiedHash = credential?.passwordHash ?? null;
    if (!(await this.auth.passwordMatches(input.currentPassword, verifiedHash))) {
      throw new BadRequestException({ code: 'CURRENT_PASSWORD_INVALID', message: 'Senha atual incorreta.' });
    }
    if (input.newPassword === input.currentPassword) {
      throw new BadRequestException({ code: 'PASSWORD_UNCHANGED', message: 'A nova senha deve ser diferente da atual.' });
    }
    const passwordHash = await this.auth.hashPassword(input.newPassword);

    const changedAt = new Date();
    const tokens = await this.database.db.transaction(async (tx) => {
      const [user] = await tx.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId)).for('update');
      const [current] = await tx.select({ passwordHash: userCredentials.passwordHash })
        .from(userCredentials).where(eq(userCredentials.userId, userId)).limit(1);
      if (!user || current?.passwordHash !== verifiedHash) {
        throw new ConflictException({ code: 'PASSWORD_CHANGED_CONCURRENTLY', message: 'Sua senha foi alterada em outra sessão. Entre novamente.' });
      }
      await tx.update(userCredentials).set({ passwordHash, passwordChangedAt: changedAt }).where(eq(userCredentials.userId, userId));
      // C-E4.3: a troca de senha invalida os links de redefinição pendentes (o despachante cancela o e-mail deles).
      await tx.update(passwordResetTokens).set({ supersededAt: changedAt })
        .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.consumedAt), isNull(passwordResetTokens.supersededAt)));
      const version = await this.auth.revokeAllAndBump(tx, userId, authVersion);
      await enqueuePasswordChangedInTx(this.emails, tx, user, version, changedAt, this.logger);
      return this.auth.issueTokens(userId, version, tx);
    });

    this.logger.log({ event: 'password_changed', userId });
    this.logger.log({ event: 'sessions_revoked', userId, reason: 'password_change' });
    return { status: 'PASSWORD_CHANGED' as const, ...tokens };
  }
}
