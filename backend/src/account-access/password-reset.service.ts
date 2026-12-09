import { GoneException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { passwordResetTokens, userCredentials, users } from '@gestaonf/database/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import { createOpaqueToken, hashOpaqueToken } from '../common/opaque-token.js';
import { violatedConstraint } from '../common/validate.js';
import { AuthService } from '../auth/auth.service.js';
import { emailErrorCode, EmailsService } from '../emails/emails.service.js';
import { enqueuePasswordChangedInTx, passwordResetEmail, passwordResetLink } from './account-emails.js';

/** Spec Endurecimento 2.3: o link de redefinição vale 30 minutos. */
export const PASSWORD_RESET_TTL_MS = 30 * 60_000;

const resetInvalid = () => new GoneException({ code: 'PASSWORD_RESET_INVALID', message: 'Este link é inválido ou expirou. Peça um novo link.' });

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(EmailsService) private readonly emails: EmailsService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
  ) {}

  /**
   * Spec Endurecimento E4.3. Quem chama responde 202 em todos os ramos; o limite por IP já foi aplicado no controller.
   * O 503 de e-mail indisponível é decidido antes de consultar o usuário, para valer igual nos dois ramos.
   */
  async request(email: string): Promise<void> {
    await this.throttle.consume(RATE_LIMITS.resetRequestEmail, email);
    await this.emails.assertAccountEmailAvailable();
    const [user] = await this.database.db.select({ id: users.id, status: users.status }).from(users).where(eq(users.email, email)).limit(1);
    if (!user || user.status !== 'ACTIVE') {
      this.logger.log({ event: 'password_reset_requested', found: false });
      return;
    }
    const { token, hash } = createOpaqueToken();
    try {
      await this.database.db.transaction(async (tx) => {
        await tx.update(passwordResetTokens).set({ supersededAt: new Date() })
          .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.consumedAt), isNull(passwordResetTokens.supersededAt)));
        const [created] = await tx.insert(passwordResetTokens)
          .values({ userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS) })
          .returning({ id: passwordResetTokens.id });
        const link = passwordResetLink(token);
        await this.emails.enqueueAccountEmailInTx(tx, {
          purpose: 'PASSWORD_RESET', to: email, key: `password-reset/${created.id}`, sensitiveRef: `password-reset:${created.id}`, devSecret: link,
          ...passwordResetEmail(link),
        });
      });
    } catch (error) {
      // Pedido concorrente venceu pelo índice de token ativo; o e-mail dele já está na fila (Spec E4.3).
      if (violatedConstraint(error) === 'password_reset_tokens_active_user_uq') { this.logger.log({ event: 'password_reset_requested', found: true }); return; }
      // C-E4.1: o teto foi atingido entre a pré-checagem e o lock. O ramo inexistente já respondeu 202; este também, sem token.
      if (error instanceof ServiceUnavailableException && emailErrorCode(error) === 'EMAIL_TEMPORARILY_UNAVAILABLE') {
        this.logger.warn({ event: 'password_reset_dropped', reason: 'account_daily_limit' });
        return;
      }
      throw error;
    }
    this.logger.log({ event: 'password_reset_requested', found: true });
  }

  /** Spec Endurecimento E4.4. O limite por IP já foi aplicado no controller. Sem login automático (Spec 2.3). */
  async confirm(input: { token: string; password: string }) {
    const passwordHash = await this.auth.hashPassword(input.password);
    const changedAt = new Date();
    const owner = await this.database.db.transaction(async (tx) => {
      // Uso único: o UPDATE condicional é a verificação; dois confirm simultâneos não consomem o mesmo token.
      const [token] = await tx.update(passwordResetTokens).set({ consumedAt: changedAt })
        .where(and(eq(passwordResetTokens.tokenHash, hashOpaqueToken(input.token)), isNull(passwordResetTokens.consumedAt), isNull(passwordResetTokens.supersededAt), sql`${passwordResetTokens.expiresAt} > now()`))
        .returning({ userId: passwordResetTokens.userId });
      if (!token) throw resetInvalid();
      const [user] = await tx.select({ id: users.id, email: users.email, status: users.status }).from(users).where(eq(users.id, token.userId)).for('update');
      if (!user || user.status !== 'ACTIVE') throw resetInvalid();
      await tx.insert(userCredentials).values({ userId: user.id, passwordHash, passwordChangedAt: changedAt })
        .onConflictDoUpdate({ target: userCredentials.userId, set: { passwordHash, passwordChangedAt: changedAt } });
      // Sem sessão: quem tem o link provou o e-mail; não há versão autenticada a conferir.
      const version = await this.auth.revokeAllAndBump(tx, user.id, null);
      // Quem recebeu o link provou o e-mail.
      await tx.update(users).set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())` }).where(eq(users.id, user.id));
      await enqueuePasswordChangedInTx(this.emails, tx, user, version, changedAt, this.logger);
      return user;
    });
    await this.throttle.reset(RATE_LIMITS.loginEmail, owner.email);
    this.logger.log({ event: 'password_reset_completed', userId: owner.id });
    this.logger.log({ event: 'sessions_revoked', userId: owner.id, reason: 'password_reset' });
    return { status: 'PASSWORD_RESET' as const };
  }
}
