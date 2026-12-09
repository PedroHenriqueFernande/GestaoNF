import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, desc, eq, isNull } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { AccountAccessModule } from '../src/account-access/account-access.module.js';
import { PasswordChangeService } from '../src/account-access/password-change.service.js';
import { AuthService } from '../src/auth/auth.service.js';
import { EmailPayloadService } from '../src/emails/email-payload.service.js';
import { RATE_LIMITS } from '../src/common/rate-limits.js';
import { DatabaseService } from '../src/database/database.module.js';
import { AccountTokensCleanupWorkerService } from '../src/jobs/account-tokens-cleanup-worker.service.js';
import { RequestThrottleService } from '../src/common/request-throttle.service.js';
import { EmailsService } from '../src/emails/emails.service.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion, loginRequest, nextIp, seedUserWithPassword, stubAccountEmailEnv } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  stubAccountEmailEnv();
  env = await createTestDatabase('password_reset');
  await env.migrate();
  app = await createHttpApp(env.db, AccountAccessModule);
  auth = app.get(AuthService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

const json = { 'content-type': 'application/json' };
const requestReset = (email: string, ip = nextIp()) => app.inject({
  method: 'POST', url: '/auth/password-reset/request', headers: { ...json, 'x-forwarded-for': ip }, payload: { email },
});
const tokensOf = (userId: string) => env.db.select().from(s.passwordResetTokens).where(eq(s.passwordResetTokens.userId, userId));
const activeTokensOf = (userId: string) => env.db.select().from(s.passwordResetTokens)
  .where(and(eq(s.passwordResetTokens.userId, userId), isNull(s.passwordResetTokens.consumedAt), isNull(s.passwordResetTokens.supersededAt)));
const emailsTo = (to: string, purpose: string) => env.db.select().from(s.emailMessages)
  .where(and(isNull(s.emailMessages.companyId), eq(s.emailMessages.toAddress, to), eq(s.emailMessages.purpose, purpose)));
/** Decifra a mensagem de redefinição e devolve o conteúdo e o token do link. */
function openResetEmail(row: typeof s.emailMessages.$inferSelect) {
  const content = new EmailPayloadService().decrypt(row.encryptedPayload!, row.encryptionKeyId!, row.sensitiveRef!);
  const token = /redefinir-senha#token=([A-Za-z0-9_-]{43})/.exec(content.text)?.[1] ?? '';
  return { content, token };
}
const unknownEmail = () => `${randomUUID()}@example.test`;

describe('POST /auth/password-reset/request (Spec Endurecimento E4.3)', () => {
  it('resposta idêntica para e-mail existente, inexistente e inativo; só o existente gera token e e-mail', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const active = await seedUserWithPassword(env.db, auth);
    const inactive = await seedUserWithPassword(env.db, auth, { status: 'INACTIVE' });
    const unknown = unknownEmail();
    const responses = [await requestReset(active.email), await requestReset(inactive.email), await requestReset(unknown)];
    for (const response of responses) {
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: 'REQUESTED' });
      expect(response.headers['content-type']).toBe(responses[0].headers['content-type']);
    }
    expect(await tokensOf(active.userId)).toHaveLength(1);
    expect(await tokensOf(inactive.userId)).toHaveLength(0);
    expect(await emailsTo(inactive.email, 'PASSWORD_RESET')).toHaveLength(0);
    expect(await emailsTo(unknown, 'PASSWORD_RESET')).toHaveLength(0);
    expect(log).toHaveBeenCalledWith({ event: 'password_reset_requested', found: true });
    expect(log).toHaveBeenCalledWith({ event: 'password_reset_requested', found: false });
    const logged = JSON.stringify(log.mock.calls);
    for (const email of [active.email, inactive.email, unknown]) expect(logged).not.toContain(email);
  });

  it('o e-mail é cifrado, aponta para /redefinir-senha e o token vale 30 minutos', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const before = Date.now();
    await requestReset(user.email);
    const [token] = await tokensOf(user.userId);
    const [row] = await emailsTo(user.email, 'PASSWORD_RESET');
    expect(row).toMatchObject({ subject: 'Redefinição de senha do GestãoNF', sensitiveRef: `password-reset:${token.id}`, requestKey: `password-reset/${token.id}`, textBody: null, htmlBody: null });
    const opened = openResetEmail(row);
    expect(opened.content.text).toContain('Recebemos um pedido para redefinir a sua senha. Use o link abaixo em até 30 minutos. Se não foi você, ignore este e-mail; sua senha continua a mesma.');
    expect(opened.content.text).toContain(`http://localhost:3001/redefinir-senha#token=${opened.token}`);
    expect(opened.content.html).toContain('Criar nova senha');
    expect(createHash('sha256').update(opened.token).digest('hex')).toBe(token.tokenHash);
    expect(token.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 29 * 60_000);
    expect(token.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 31 * 60_000);
  });

  it('novo pedido substitui o token anterior', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    await requestReset(user.email);
    await requestReset(user.email);
    const tokens = await tokensOf(user.userId);
    expect(tokens).toHaveLength(2);
    expect(tokens.filter((token) => token.supersededAt !== null)).toHaveLength(1);
    expect(await activeTokensOf(user.userId)).toHaveLength(1);
  });

  it('pedidos concorrentes: todos 202 e um único token ativo', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const responses = await Promise.all([requestReset(user.email), requestReset(user.email), requestReset(user.email)]);
    expect(responses.map((response) => response.statusCode)).toEqual([202, 202, 202]);
    expect(await activeTokensOf(user.userId)).toHaveLength(1);
  });

  it('o 4º pedido do mesmo e-mail na hora dá 429, existindo a conta ou não', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const unknown = unknownEmail();
    for (const email of [user.email, unknown]) {
      for (let i = 0; i < 3; i += 1) expect((await requestReset(email)).statusCode).toBe(202);
      const blocked = await requestReset(email);
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    }
  });

  it('o 11º pedido do mesmo IP na hora dá 429, mesmo com corpo inválido', async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) expect((await requestReset(unknownEmail(), ip)).statusCode).toBe(202);
    expect((await requestReset('nao-e-email', ip)).statusCode).toBe(429);
  });

  it('e-mail de conta indisponível: o mesmo 503 para conta existente e inexistente, sem criar token', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    vi.spyOn(app.get(EmailsService), 'assertAccountEmailAvailable').mockRejectedValue(new ServiceUnavailableException({
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.',
    }));
    const existing = await requestReset(user.email);
    const missing = await requestReset(unknownEmail());
    expect(existing.statusCode).toBe(503);
    expect(existing.json()).toEqual(missing.json());
    expect(await tokensOf(user.userId)).toHaveLength(0);
  });

  it('e-mail inválido: 400', async () => {
    expect((await requestReset('nao-e-email')).statusCode).toBe(400);
  });
});

const NEW_PASSWORD = 'senha-redefinida-789';
const confirmReset = (token: string, password = NEW_PASSWORD, ip = nextIp()) => app.inject({
  method: 'POST', url: '/auth/password-reset/confirm', headers: { ...json, 'x-forwarded-for': ip }, payload: { token, password },
});
const me = (accessToken: string) => app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
const refresh = (refreshToken: string) => app.inject({ method: 'POST', url: '/auth/refresh', headers: json, payload: { refreshToken } });
const userRow = async (userId: string) => (await env.db.select().from(s.users).where(eq(s.users.id, userId)))[0];

/** Pede a redefinição e devolve o token do e-mail mais recente. */
async function resetTokenFor(email: string) {
  expect((await requestReset(email)).statusCode).toBe(202);
  const [row] = await env.db.select().from(s.emailMessages)
    .where(and(eq(s.emailMessages.toAddress, email), eq(s.emailMessages.purpose, 'PASSWORD_RESET'))).orderBy(desc(s.emailMessages.createdAt)).limit(1);
  return openResetEmail(row).token;
}
const invalid = { code: 'PASSWORD_RESET_INVALID', message: 'Este link é inválido ou expirou. Peça um novo link.' };

describe('POST /auth/password-reset/confirm (Spec Endurecimento E4.4)', () => {
  it('redefine sem login automático: sessões revogadas, versão incrementada e PASSWORD_CHANGED enfileirado', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const user = await seedUserWithPassword(env.db, auth);
    const old = await issueTokensAtCurrentVersion(app, user.userId);
    const verifiedAt = (await userRow(user.userId)).emailVerifiedAt;
    const token = await resetTokenFor(user.email);

    const response = await confirmReset(token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'PASSWORD_RESET' });
    expect(response.headers['set-cookie']).toBeUndefined();

    expect((await me(old.accessToken)).statusCode).toBe(401);
    expect((await refresh(old.refreshToken)).statusCode).toBe(401);
    const row = await userRow(user.userId);
    expect(row.authVersion).toBe(2);
    expect(row.emailVerifiedAt).toEqual(verifiedAt);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(401);
    expect((await loginRequest(app, nextIp(), user.email, NEW_PASSWORD)).statusCode).toBe(200);

    const [changed] = await emailsTo(user.email, 'PASSWORD_CHANGED');
    expect(changed).toMatchObject({ subject: 'Sua senha do GestãoNF foi alterada', requestKey: `password-changed/${user.userId}/2`, sensitiveRef: null });
    expect(changed.textBody).toContain('A senha da sua conta foi alterada em ');
    expect(changed.textBody).toContain('Se não foi você, redefina sua senha agora em http://localhost:3001.');
    expect(log).toHaveBeenCalledWith({ event: 'password_reset_completed', userId: user.userId });
    expect(log).toHaveBeenCalledWith({ event: 'sessions_revoked', userId: user.userId, reason: 'password_reset' });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(NEW_PASSWORD);
  });

  it('zera o contador login:email da pessoa', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const throttle = app.get(RequestThrottleService);
    for (let i = 0; i < RATE_LIMITS.loginEmail.maximum; i += 1) await throttle.consume(RATE_LIMITS.loginEmail, user.email);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(429);
    expect((await confirmReset(await resetTokenFor(user.email))).statusCode).toBe(200);
    expect((await loginRequest(app, nextIp(), user.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('dois confirm simultâneos com o mesmo token: um 200 e um 410', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const token = await resetTokenFor(user.email);
    const statuses = (await Promise.all([confirmReset(token), confirmReset(token, 'outra-senha-redefinida-1')])).map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 410]);
    expect((await userRow(user.userId)).authVersion).toBe(2);
  });

  it('token vencido, sem nenhum pedido depois: 410 e nada muda', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const expired = await resetTokenFor(user.email);
    const expiredHash = createHash('sha256').update(expired).digest('hex');
    await env.db.update(s.passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(s.passwordResetTokens.tokenHash, expiredHash));
    // Isolamento: o único motivo do 410 é a validade (nem substituído, nem consumido).
    const [row] = await env.db.select().from(s.passwordResetTokens).where(eq(s.passwordResetTokens.tokenHash, expiredHash));
    expect(row).toMatchObject({ supersededAt: null, consumedAt: null });
    const response = await confirmReset(expired);
    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject(invalid);
    expect((await userRow(user.userId)).authVersion).toBe(1);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(200);
  });

  it('token substituído, já usado ou desconhecido: 410 PASSWORD_RESET_INVALID', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const superseded = await resetTokenFor(user.email);
    const used = await resetTokenFor(user.email);
    expect((await confirmReset(used)).statusCode).toBe(200);
    for (const token of [superseded, used, 'A'.repeat(43)]) {
      const response = await confirmReset(token);
      expect(response.statusCode).toBe(410);
      expect(response.json()).toMatchObject(invalid);
    }
  });

  it('link pedido antes de uma troca de senha deixa de valer (C-E4.3)', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const token = await resetTokenFor(user.email);
    await app.get(PasswordChangeService).changePassword(user.userId, 1, { currentPassword: user.password, newPassword: NEW_PASSWORD });
    const [row] = await tokensOf(user.userId);
    expect(row.supersededAt).not.toBeNull();
    const response = await confirmReset(token, 'outra-senha-redefinida-2');
    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject(invalid);
    expect((await loginRequest(app, nextIp(), user.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('usuário inativado depois do pedido: 410 e nada muda', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const token = await resetTokenFor(user.email);
    await env.db.update(s.users).set({ status: 'INACTIVE' }).where(eq(s.users.id, user.userId));
    const response = await confirmReset(token);
    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject(invalid);
    expect((await userRow(user.userId)).authVersion).toBe(1);
  });

  it('senha nova curta: 400 com a issue no campo password', async () => {
    const response = await confirmReset('A'.repeat(43), 'curta');
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors.map((issue) => issue.path)).toEqual(['password']);
  });

  it('o 21º confirm do mesmo IP em 15 minutos dá 429 sem rodar o scrypt', async () => {
    const ip = nextIp();
    for (let i = 0; i < 20; i += 1) expect((await confirmReset('A'.repeat(43), NEW_PASSWORD, ip)).statusCode).toBe(410);
    const scrypt = vi.spyOn(auth, 'hashPassword');
    expect((await confirmReset('A'.repeat(43), NEW_PASSWORD, ip)).statusCode).toBe(429);
    expect(scrypt).not.toHaveBeenCalled();
  });

  it('e-mail de conta indisponível não impede a redefinição', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const user = await seedUserWithPassword(env.db, auth);
    const token = await resetTokenFor(user.email);
    vi.spyOn(app.get(EmailsService), 'assertAccountEmailAvailable').mockRejectedValue(new ServiceUnavailableException({
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.',
    }));
    expect((await confirmReset(token)).statusCode).toBe(200);
    expect(await emailsTo(user.email, 'PASSWORD_CHANGED')).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith({ event: 'password_changed_email_unavailable', userId: user.userId, code: 'EMAIL_TEMPORARILY_UNAVAILABLE' });
  });
});

describe('limpeza dos tokens (Spec Endurecimento E4.5)', () => {
  it('apaga consumidos, substituídos e vencidos há mais de 1 dia; mantém o resto', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const day = 86_400_000;
    const old = new Date(Date.now() - 2 * day);
    const recent = new Date(Date.now() - 60 * 60_000);
    const token = (state: Partial<typeof s.passwordResetTokens.$inferInsert>) => ({
      userId: user.userId, tokenHash: createHash('sha256').update(randomUUID()).digest('hex'), expiresAt: new Date(Date.now() + 1_800_000), ...state,
    });
    await env.db.insert(s.passwordResetTokens).values([
      token({ consumedAt: old, expiresAt: old }),
      token({ supersededAt: old }),
      token({ consumedAt: recent }),
      token({ supersededAt: recent }),
    ]);
    // Um só ativo por usuário: o vencido antigo e o ativo atual entram depois, um de cada vez.
    await env.db.insert(s.passwordResetTokens).values(token({ expiresAt: old }));
    await env.db.update(s.passwordResetTokens).set({ supersededAt: recent })
      .where(and(eq(s.passwordResetTokens.userId, user.userId), isNull(s.passwordResetTokens.consumedAt), isNull(s.passwordResetTokens.supersededAt)));
    await env.db.insert(s.passwordResetTokens).values(token({}));

    const purged = await new AccountTokensCleanupWorkerService(app.get(DatabaseService)).purge();
    expect(purged).toBeGreaterThanOrEqual(3);
    const remaining = await tokensOf(user.userId);
    expect(remaining).toHaveLength(3);
    expect(remaining.filter((row) => row.consumedAt === null && row.supersededAt === null)).toHaveLength(1);
  });
});

describe('C-E4.1: e-mail de conta mal configurado ou no teto', () => {
  async function expectSameAnswer(userId: string, email: string) {
    const existing = await requestReset(email);
    const unknown = await requestReset(`${randomUUID()}@example.test`);
    expect(existing.statusCode).toBe(unknown.statusCode);
    expect(existing.json()).toEqual(unknown.json());
    expect(await tokensOf(userId)).toHaveLength(0);
    return existing;
  }

  it('sem chave de cifra: 503 idêntico para conta existente e inexistente, sem token', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    vi.spyOn(app.get(EmailPayloadService), 'requireKey').mockImplementation(() => { throw new ServiceUnavailableException('Proteção de convites não configurada'); });
    const response = await expectSameAnswer(user.userId, user.email);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'EMAIL_TEMPORARILY_UNAVAILABLE' });
  });

  it('com WEB_ORIGIN inválido: 503 idêntico para conta existente e inexistente, sem token', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    vi.stubEnv('WEB_ORIGIN', 'http://gestaonf.example.test'); // http fora de localhost: inválido
    try {
      const response = await expectSameAnswer(user.userId, user.email);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: 'EMAIL_TEMPORARILY_UNAVAILABLE' });
    } finally {
      vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001'); // valor de stubAccountEmailEnv
    }
  });

  it('teto atingido entre a pré-checagem e o lock: 202 idêntico, sem token e sem e-mail', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    vi.spyOn(app.get(EmailsService), 'enqueueAccountEmailInTx').mockRejectedValueOnce(new ServiceUnavailableException({
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.',
    }));
    const response = await expectSameAnswer(user.userId, user.email);
    expect(response.statusCode).toBe(202);
    expect(await emailsTo(user.email, 'PASSWORD_RESET')).toHaveLength(0);
  });
});
