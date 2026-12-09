import { Inject, Injectable, Logger, UnauthorizedException, type OnModuleInit } from '@nestjs/common';
import { authSessions, userCredentials, users } from '@gestaonf/database/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { DatabaseService } from '../database/database.module.js';
import { createOpaqueToken, hashOpaqueToken } from '../common/opaque-token.js';
import { RequestThrottleService } from '../common/request-throttle.service.js';
import { RATE_LIMITS } from '../common/rate-limits.js';
import type { z } from 'zod';
import type { loginSchema } from './auth.schemas.js';

const derivePassword = (password: string, salt: string, length: number) => new Promise<Buffer>((resolve, reject) => {
  scryptCallback(password, salt, length, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
    if (error) reject(error);
    else resolve(key);
  });
});
const ACCESS_SECONDS = 15 * 60;
const REFRESH_DAYS = 30;
/** Transação do Drizzle usada pelos fluxos que revogam sessões. */
export type AuthTx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

@Injectable()
export class AuthService implements OnModuleInit {
  /** Hash fictício (Spec Endurecimento E2.3): o login sem credencial utilizável custa o mesmo scrypt do login real. */
  private dummyHash = '';
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(RequestThrottleService) private readonly throttle: RequestThrottleService,
  ) {}

  async onModuleInit() {
    this.dummyHash = await this.hashPassword(randomBytes(32).toString('hex'));
  }

  private get jwtKey(): Uint8Array {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < 32) throw new Error('JWT_SECRET deve ter pelo menos 32 caracteres');
    return new TextEncoder().encode(secret);
  }

  /** Spec Endurecimento E2.3. O limite por IP é aplicado no controller, antes da validação. */
  async login(input: z.infer<typeof loginSchema>, ip: string) {
    const ipEmail = `${ip}:${input.email}`;
    await this.throttle.consume(RATE_LIMITS.loginIpEmail, ipEmail);
    await this.throttle.consume(RATE_LIMITS.loginEmail, input.email);
    const rows = await this.database.db.select({ user: users, credential: userCredentials }).from(users)
      .innerJoin(userCredentials, eq(userCredentials.userId, users.id)).where(eq(users.email, input.email)).limit(1);
    const record = rows[0];
    const stored = record && record.user.status === 'ACTIVE' ? record.credential.passwordHash : null;
    const valid = await this.passwordMatches(input.password, stored);
    if (!record || stored === null || !valid) throw new UnauthorizedException('Credenciais inválidas');
    await this.throttle.reset(RATE_LIMITS.loginIpEmail, ipEmail);
    // C-E3.1: versão lida com a credencial, antes do scrypt; uma troca concluída durante o scrypt deixa este token velho.
    return { user: { id: record.user.id, name: record.user.name, email: record.user.email, avatarId: record.user.avatarId, profileVersion: record.user.profileVersion }, ...(await this.issueTokens(record.user.id, record.user.authVersion)) };
  }

  /** Sempre roda o scrypt. Sem credencial utilizável (inexistente, inativo, sem senha), compara com o hash fictício e devolve false. */
  async passwordMatches(password: string, stored: string | null): Promise<boolean> {
    if (stored === null) {
      if (!this.dummyHash) this.dummyHash = await this.hashPassword(randomBytes(32).toString('hex'));
      await this.verifyPassword(password, this.dummyHash);
      return false;
    }
    return this.verifyPassword(password, stored);
  }

  async me(userId: string) {
    const [user] = await this.database.db.select({ id: users.id, name: users.name, email: users.email, avatarId: users.avatarId, profileVersion: users.profileVersion }).from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'ACTIVE'))).limit(1);
    if (!user) throw new UnauthorizedException();
    return user;
  }

  /** Spec Endurecimento E3.2: o token precisa carregar `ver` igual à versão atual do usuário ativo. */
  async verifyAccess(token: string): Promise<{ userId: string; authVersion: number }> {
    try {
      const { payload } = await jwtVerify(token, this.jwtKey, { issuer: 'gestaonf', audience: 'gestaonf-api' });
      if (typeof payload.sub !== 'string' || typeof payload.ver !== 'number') throw new Error('invalid claims');
      const [user] = await this.database.db.select({ authVersion: users.authVersion }).from(users)
        .where(and(eq(users.id, payload.sub), eq(users.status, 'ACTIVE'))).limit(1);
      if (!user || user.authVersion !== payload.ver) throw new Error('stale version');
      return { userId: payload.sub, authVersion: payload.ver };
    } catch { throw new UnauthorizedException('Sessão inválida ou expirada'); }
  }

  async refresh(token: string) {
    const tokenHash = hashOpaqueToken(token);
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(authSessions).where(and(eq(authSessions.tokenHash, tokenHash), isNull(authSessions.revokedAt))).for('update').limit(1);
      if (!session || session.expiresAt <= new Date()) throw new UnauthorizedException('Sessão inválida ou expirada');
      const [user] = await tx.select({ id: users.id, authVersion: users.authVersion }).from(users)
        .where(and(eq(users.id, session.userId), eq(users.status, 'ACTIVE'))).limit(1);
      // Sessão emitida antes de um incremento de versão não renova, mesmo que a revogação ainda não a tenha alcançado.
      if (!user || user.authVersion !== session.authVersion) throw new UnauthorizedException('Sessão inválida ou expirada');
      await tx.update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.id, session.id));
      return this.issueTokens(user.id, session.authVersion, tx);
    });
  }

  async logout(token?: string) {
    if (token) await this.database.db.update(authSessions).set({ revokedAt: new Date() })
      .where(and(eq(authSessions.tokenHash, hashOpaqueToken(token)), isNull(authSessions.revokedAt)));
  }

  /**
   * Spec Endurecimento E3.2 (C-E3.1): emite na versão que o fluxo VALIDOU, nunca na lida agora.
   * Reler a versão na emissão promoveria um token atrasado (refresh ou login concorrentes com uma revogação).
   * Com a versão validada, o token atrasado nasce velho e é recusado por verifyAccess e por refresh.
   */
  async issueTokens(userId: string, authVersion: number, tx: Pick<DatabaseService['db'], 'insert'> = this.database.db) {
    const accessToken = await new SignJWT({ ver: authVersion }).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuer('gestaonf').setAudience('gestaonf-api').setIssuedAt().setExpirationTime(`${ACCESS_SECONDS}s`).sign(this.jwtKey);
    const { token: refreshToken, hash: refreshHash } = createOpaqueToken(48);
    await tx.insert(authSessions).values({
      userId, tokenHash: refreshHash, expiresAt: new Date(Date.now() + REFRESH_DAYS * 86400_000), authVersion,
    });
    return { accessToken, refreshToken, expiresIn: ACCESS_SECONDS };
  }

  /**
   * Spec Endurecimento E3.2: primitiva única de revogação, dentro da transação do chamador; devolve a nova versão.
   * C-E3.1: com `expectedVersion`, só incrementa se a versão atual for a do token que autenticou a requisição.
   * Outra revogação confirmada depois da autenticação faz o UPDATE não achar a linha: 401, sem incremento.
   * `null` só na redefinição por link (não há sessão).
   */
  async revokeAllAndBump(tx: AuthTx, userId: string, expectedVersion: number | null): Promise<number> {
    const [user] = await tx.update(users).set({ authVersion: sql`${users.authVersion} + 1`, updatedAt: new Date() })
      .where(expectedVersion === null ? eq(users.id, userId) : and(eq(users.id, userId), eq(users.authVersion, expectedVersion)))
      .returning({ authVersion: users.authVersion });
    if (!user) throw new UnauthorizedException('Sessão inválida ou expirada');
    await tx.update(authSessions).set({ revokedAt: new Date() })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
    return user.authVersion;
  }

  /** Spec Endurecimento E3.4: encerra todas as sessões e emite tokens novos só para o dispositivo atual. */
  async revokeOtherSessions(userId: string, authVersion: number) {
    const tokens = await this.database.db.transaction(async (tx) => {
      const version = await this.revokeAllAndBump(tx, userId, authVersion);
      return this.issueTokens(userId, version, tx);
    });
    this.logger.log({ event: 'sessions_revoked', userId, reason: 'revoke_others' });
    return { status: 'SESSIONS_REVOKED' as const, ...tokens };
  }

  async hashPassword(password: string) {
    const salt = randomBytes(16).toString('hex');
    const hash = await derivePassword(password, salt, 64);
    return `scrypt:${salt}:${hash.toString('hex')}`;
  }

  private async verifyPassword(password: string, stored: string) {
    const [algorithm, salt, expectedHex] = stored.split(':');
    if (algorithm !== 'scrypt' || !salt || !expectedHex) return false;
    const expected = Buffer.from(expectedHex, 'hex');
    if (expected.length !== 64) return false;
    const actual = await derivePassword(password, salt, expected.length);
    return timingSafeEqual(actual, expected);
  }
}
