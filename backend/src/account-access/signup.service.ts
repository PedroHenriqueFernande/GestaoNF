import { BadRequestException, ConflictException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { signupRequests, userCredentials, users } from '@gestaonf/database/schema';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { createOpaqueToken, hashOpaqueToken } from '../common/opaque-token.js';
import { DatabaseService } from '../database/database.module.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import { generateSignupCode, hashSignupCode, SIGNUP_CODE_MAX_ATTEMPTS, SIGNUP_CODE_TTL_MS, signupCodeMatches } from '../common/one-time-code.js';
import { AuthService } from '../auth/auth.service.js';
import { emailErrorCode, EmailsService, type EmailTransaction } from '../emails/emails.service.js';
import { signupCodeEmail, signupExistingAccountEmail } from './account-emails.js';

/** Resposta única do cadastro e do reenvio (Spec E5.3 e E5.4). O intervalo de reenvio é o da regra de limite. */
export const SIGNUP_CODE_SENT = { status: 'CODE_SENT', resendAfterSeconds: RATE_LIMITS.signupSendEmailInterval.windowSeconds } as const;

/** `code_hash` provisório entre o upsert e o HMAC, que depende do id e da versão. Nunca é visível fora da transação. */
const UNSET_CODE_HASH = '0'.repeat(64);

const invalidCode = () => new BadRequestException({ code: 'SIGNUP_CODE_INVALID', message: 'Código inválido ou expirado. Confira o código, peça um novo ou faça o cadastro de novo.' });

@Injectable()
export class SignupService {
  private readonly logger = new Logger(SignupService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(EmailsService) private readonly emails: EmailsService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
  ) {}

  /**
   * Spec Endurecimento E5.3. Quem chama responde 202 nos dois ramos; o limite por IP já foi aplicado no controller.
   * Tudo o que pode falhar (limites, 503) acontece antes do ramo, para valer igual para e-mail novo e existente.
   */
  async register(input: { name: string; email: string; password: string }): Promise<string> {
    await this.consumeSendLimits(input.email);
    await this.emails.assertAccountEmailAvailable();
    // Montado antes do ramo: um WEB_ORIGIN inválido dá o mesmo 503 para e-mail novo e existente.
    const existingNotice = signupExistingAccountEmail();
    // C-E5.1: o comprovante nasce antes do ramo; para conta existente é descartado (a resposta tem a mesma forma).
    const ticket = createOpaqueToken();
    // O scrypt roda nos dois ramos; para conta existente, o hash é descartado.
    const passwordHash = await this.auth.hashPassword(input.password);
    const [existing] = await this.database.db.select({ id: users.id }).from(users).where(eq(users.email, input.email)).limit(1);
    if (existing) {
      await this.database.db.transaction((tx) => this.emails.enqueueAccountEmailInTx(tx, {
        purpose: 'SIGNUP_EXISTING_ACCOUNT', to: input.email, key: `signup-existing/${randomUUID()}`, ...existingNotice,
      }));
      this.logger.log({ event: 'signup_existing_notified' });
      return ticket.token;
    }
    const signupId = await this.database.db.transaction(async (tx) => {
      const [pending] = await tx.insert(signupRequests)
        .values({ emailNormalized: input.email, name: input.name, passwordHash, ticketHash: ticket.hash, codeHash: UNSET_CODE_HASH, expiresAt: new Date(Date.now() + SIGNUP_CODE_TTL_MS) })
        .onConflictDoUpdate({
          target: signupRequests.emailNormalized,
          targetWhere: sql`${signupRequests.consumedAt} IS NULL`,
          set: {
            // C-E5.1: senha, comprovante e versão do código mudam juntos; quem cadastrou por último é o único que confirma.
            name: sql`excluded.name`, passwordHash: sql`excluded.password_hash`, ticketHash: sql`excluded.ticket_hash`, codeVersion: sql`${signupRequests.codeVersion} + 1`,
            attempts: 0, expiresAt: sql`excluded.expires_at`, updatedAt: new Date(),
          },
        })
        .returning({ id: signupRequests.id, codeVersion: signupRequests.codeVersion });
      await this.sendNewCode(tx, pending, input.email);
      return pending.id;
    });
    this.logger.log({ event: 'signup_code_sent', signupId });
    return ticket.token;
  }

  /**
   * Spec Endurecimento E5.4. Quem chama responde 202 sempre; sem pendência ativa (inclusive conta existente), nada acontece.
   * Não troca o comprovante (C-E5.1): reenviar não dá a ninguém o direito de confirmar uma senha que não escolheu.
   * C-E4.1: o teto diário que estoura entre a pré-checagem e o lock é absorvido (o ramo sem pendência já respondeu 202).
   */
  async resend(email: string): Promise<void> {
    await this.consumeSendLimits(email);
    await this.emails.assertAccountEmailAvailable();
    let signupId: string | null;
    try {
      signupId = await this.database.db.transaction(async (tx) => {
        const [pending] = await tx.update(signupRequests)
          .set({ codeVersion: sql`${signupRequests.codeVersion} + 1`, attempts: 0, expiresAt: new Date(Date.now() + SIGNUP_CODE_TTL_MS), updatedAt: new Date() })
          .where(and(eq(signupRequests.emailNormalized, email), isNull(signupRequests.consumedAt)))
          .returning({ id: signupRequests.id, codeVersion: signupRequests.codeVersion });
        if (!pending) return null;
        await this.sendNewCode(tx, pending, email);
        return pending.id;
      });
    } catch (error) {
      if (error instanceof ServiceUnavailableException && emailErrorCode(error) === 'EMAIL_TEMPORARILY_UNAVAILABLE') {
        this.logger.warn({ event: 'signup_code_dropped', reason: 'account_daily_limit' });
        return;
      }
      throw error;
    }
    if (signupId) this.logger.log({ event: 'signup_code_sent', signupId });
  }

  /** Spec Endurecimento E5.2: 1 envio por 60 s e 5 por hora, por e-mail; cadastro e reenvio somam. */
  private async consumeSendLimits(email: string) {
    await this.throttle.consume(RATE_LIMITS.signupSendEmailInterval, email);
    await this.throttle.consume(RATE_LIMITS.signupSendEmailHour, email);
  }

  /** Grava o HMAC do código novo e enfileira o SIGNUP_CODE cifrado, na transação que criou a versão. */
  private async sendNewCode(tx: EmailTransaction, pending: { id: string; codeVersion: number }, email: string) {
    const code = generateSignupCode();
    await tx.update(signupRequests).set({ codeHash: hashSignupCode(pending.id, pending.codeVersion, code) }).where(eq(signupRequests.id, pending.id));
    await this.emails.enqueueAccountEmailInTx(tx, {
      purpose: 'SIGNUP_CODE', to: email, key: `signup-code/${pending.id}/${pending.codeVersion}`, sensitiveRef: `signup:${pending.id}:${pending.codeVersion}`,
      devSecret: code, ...signupCodeEmail(code),
    });
  }
  /**
   * Spec Endurecimento E5.5. O limite por IP já foi aplicado no controller.
   * Erro único (400) para código errado, vencido, esgotado ou inexistente; o 409 só depois de provada a posse do e-mail.
   */
  async verify(input: { email: string; code: string; signupTicket: string }) {
    // A tentativa é gravada antes da comparação, num comando atômico: 5 por código, nunca mais.
    const [attempt] = await this.database.db.update(signupRequests)
      .set({ attempts: sql`${signupRequests.attempts} + 1`, updatedAt: new Date() })
      .where(and(
        eq(signupRequests.emailNormalized, input.email),
        // C-E5.1: sem o comprovante do último cadastro, nem a tentativa conta (ninguém esgota o código alheio).
        eq(signupRequests.ticketHash, hashOpaqueToken(input.signupTicket)), isNull(signupRequests.consumedAt),
        gt(signupRequests.expiresAt, sql`now()`), lt(signupRequests.attempts, SIGNUP_CODE_MAX_ATTEMPTS),
      ))
      .returning({ id: signupRequests.id, codeHash: signupRequests.codeHash, codeVersion: signupRequests.codeVersion });
    if (!attempt) {
      this.logger.log({ event: 'signup_code_rejected', reason: 'no_active' });
      throw invalidCode();
    }
    if (!signupCodeMatches(attempt.codeHash, attempt.id, attempt.codeVersion, input.code)) {
      this.logger.log({ event: 'signup_code_rejected', reason: 'mismatch' });
      throw invalidCode();
    }
    const outcome = await this.database.db.transaction(async (tx) => {
      // Trava e confere a versão: outro verify (já consumiu), um reenvio ou um cadastro novo (versão nova; o comprovante muda junto) entre a comparação e aqui invalidam este código.
      const [pending] = await tx.select({ email: signupRequests.emailNormalized, name: signupRequests.name, passwordHash: signupRequests.passwordHash })
        .from(signupRequests)
        .where(and(eq(signupRequests.id, attempt.id), isNull(signupRequests.consumedAt), eq(signupRequests.codeVersion, attempt.codeVersion)))
        .for('update');
      if (!pending?.passwordHash) return { kind: 'stale' as const };
      await tx.update(signupRequests).set({ consumedAt: new Date(), passwordHash: null, updatedAt: new Date() }).where(eq(signupRequests.id, attempt.id));
      const [user] = await tx.insert(users).values({ name: pending.name, email: pending.email, emailVerifiedAt: new Date() }).onConflictDoNothing().returning();
      // Conta criada (por convite) depois do cadastro: o consumo fica confirmado, para o hash da senha não continuar guardado.
      if (!user) return { kind: 'exists' as const };
      await tx.insert(userCredentials).values({ userId: user.id, passwordHash: pending.passwordHash });
      const tokens = await this.auth.issueTokens(user.id, user.authVersion, tx);
      return { kind: 'created' as const, user: { id: user.id, name: user.name, email: user.email, avatarId: user.avatarId, profileVersion: user.profileVersion }, tokens };
    });
    if (outcome.kind === 'stale') {
      this.logger.log({ event: 'signup_code_rejected', reason: 'no_active' });
      throw invalidCode();
    }
    if (outcome.kind === 'exists') throw new ConflictException({ code: 'ACCOUNT_ALREADY_EXISTS', message: 'Este e-mail já tem uma conta. Entre ou recupere sua senha.' });
    this.logger.log({ event: 'signup_completed', userId: outcome.user.id });
    return { user: outcome.user, ...outcome.tokens };
  }
}
