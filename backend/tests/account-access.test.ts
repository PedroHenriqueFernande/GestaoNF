import 'reflect-metadata';
import cookie from '@fastify/cookie';
import { Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { decodeJwt } from 'jose';
import { and, eq, isNull } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { AccountAccessModule } from '../src/account-access/account-access.module.js';
import { PasswordChangeService } from '../src/account-access/password-change.service.js';
import { AuthService } from '../src/auth/auth.service.js';
import { allowedWebOrigins } from '../src/common/origins.js';
import { EmailsService } from '../src/emails/emails.service.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion, loginRequest, nextIp, seedUserWithPassword, stubAccountEmailEnv } from './helpers/auth-test-kit.js';

type Tokens = { accessToken: string; refreshToken: string };
const NEW_PASSWORD = 'nova-senha-segura-456';
const WRONG_PASSWORD = 'senha-errada-000';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  stubAccountEmailEnv();
  env = await createTestDatabase('account_access');
  await env.migrate();
  app = await createHttpApp(env.db, AccountAccessModule, async (instance) => { await instance.register(cookie); });
  auth = app.get(AuthService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

const json = { 'content-type': 'application/json' };
const me = (accessToken: string) => app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${accessToken}` } });
const refresh = (refreshToken: string) => app.inject({ method: 'POST', url: '/auth/refresh', headers: json, payload: { refreshToken } });
const changePassword = (accessToken: string, currentPassword: string, newPassword: string) => app.inject({
  method: 'POST', url: '/auth/password', headers: { ...json, authorization: `Bearer ${accessToken}` },
  payload: { currentPassword, newPassword, client: 'mobile' },
});
const authVersionOf = async (userId: string) =>
  (await env.db.select({ authVersion: s.users.authVersion }).from(s.users).where(eq(s.users.id, userId)))[0].authVersion;
const credentialOf = async (userId: string) =>
  (await env.db.select().from(s.userCredentials).where(eq(s.userCredentials.userId, userId)))[0];
const activeSessions = (userId: string) => env.db.select().from(s.authSessions)
  .where(and(eq(s.authSessions.userId, userId), isNull(s.authSessions.revokedAt)));

describe('POST /auth/password (Spec Endurecimento E3.3)', () => {
  it('troca a senha, encerra as outras sessões e mantém o dispositivo atual', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const user = await seedUserWithPassword(env.db, auth);
    const current = await issueTokensAtCurrentVersion(app, user.userId);
    const other = await issueTokensAtCurrentVersion(app, user.userId);

    const response = await changePassword(current.accessToken, user.password, NEW_PASSWORD);
    expect(response.statusCode).toBe(200);
    const body = response.json<Tokens & { status: string }>();
    expect(body.status).toBe('PASSWORD_CHANGED');
    expect(decodeJwt(body.accessToken).ver).toBe(2);
    expect((await me(body.accessToken)).statusCode).toBe(200);
    for (const old of [current, other]) {
      expect((await me(old.accessToken)).statusCode).toBe(401);
      expect((await refresh(old.refreshToken)).statusCode).toBe(401);
    }
    expect((await refresh(body.refreshToken)).statusCode).toBe(200);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(401);
    expect((await loginRequest(app, nextIp(), user.email, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await credentialOf(user.userId)).passwordChangedAt).toBeInstanceOf(Date);
    expect(log).toHaveBeenCalledWith({ event: 'password_changed', userId: user.userId });
    expect(log).toHaveBeenCalledWith({ event: 'sessions_revoked', userId: user.userId, reason: 'password_change' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(NEW_PASSWORD);
  });

  it('senha atual errada: 400 sem trocar nada', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    const response = await changePassword(tokens.accessToken, WRONG_PASSWORD, NEW_PASSWORD);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'CURRENT_PASSWORD_INVALID', message: 'Senha atual incorreta.' });
    expect(await authVersionOf(user.userId)).toBe(1);
    expect((await credentialOf(user.userId)).passwordChangedAt).toBeNull();
    expect((await me(tokens.accessToken)).statusCode).toBe(200);
    expect((await loginRequest(app, nextIp(), user.email, user.password)).statusCode).toBe(200);
  });

  it('nova senha igual à atual: 400 PASSWORD_UNCHANGED', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    const response = await changePassword(tokens.accessToken, user.password, user.password);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'PASSWORD_UNCHANGED', message: 'A nova senha deve ser diferente da atual.' });
    expect(await authVersionOf(user.userId)).toBe(1);
  });

  it('nova senha curta: 400 de validação no campo newPassword', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    const response = await changePassword(tokens.accessToken, user.password, 'curta');
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors.map((issue) => issue.path)).toEqual(['newPassword']);
  });

  it('sem autenticação: 401', async () => {
    const response = await app.inject({ method: 'POST', url: '/auth/password', headers: json, payload: { currentPassword: 'x', newPassword: NEW_PASSWORD, client: 'mobile' } });
    expect(response.statusCode).toBe(401);
  });

  it('a 6ª tentativa em 15 minutos dá 429 e não roda o scrypt', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    for (let i = 0; i < 5; i += 1) expect((await changePassword(tokens.accessToken, WRONG_PASSWORD, NEW_PASSWORD)).statusCode).toBe(400);
    const scrypt = vi.spyOn(auth, 'passwordMatches');
    const blocked = await changePassword(tokens.accessToken, user.password, NEW_PASSWORD);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect(scrypt).not.toHaveBeenCalled();
  });

  it('duas trocas simultâneas: uma conclui e a outra recebe 409, sem estado parcial', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const service = app.get(PasswordChangeService);
    const passwords = ['primeira-nova-senha-1', 'segunda-nova-senha-2'];
    // Barreira: as duas trocas só seguem depois de ambas terem verificado a senha atual.
    const hash = auth.hashPassword.bind(auth);
    let arrived = 0;
    let release = () => {};
    const bothVerified = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(auth, 'hashPassword').mockImplementation(async (password: string) => {
      arrived += 1;
      if (arrived === 2) release();
      await bothVerified;
      return hash(password);
    });

    const results = await Promise.allSettled(passwords.map((newPassword) =>
      service.changePassword(user.userId, 1, { currentPassword: user.password, newPassword })));
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { status: 409, response: { code: 'PASSWORD_CHANGED_CONCURRENTLY', message: 'Sua senha foi alterada em outra sessão. Entre novamente.' } },
    });
    expect(await authVersionOf(user.userId)).toBe(2);
    expect(await activeSessions(user.userId)).toHaveLength(1);
    expect((await loginRequest(app, nextIp(), user.email, passwords[winner])).statusCode).toBe(200);
    expect((await loginRequest(app, nextIp(), user.email, passwords[1 - winner])).statusCode).toBe(401);
  });

  it('cliente web: tokens novos só em cookies e o corpo sem tokens', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    const response = await app.inject({
      method: 'POST', url: '/auth/password',
      headers: { ...json, origin: allowedWebOrigins()[0], cookie: `access_token=${tokens.accessToken}` },
      payload: { currentPassword: user.password, newPassword: NEW_PASSWORD, client: 'web' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'PASSWORD_CHANGED', expiresIn: 900 });
    expect(response.cookies.map((c) => c.name).sort()).toEqual(['access_token', 'refresh_token']);
    const access = response.cookies.find((c) => c.name === 'access_token')?.value ?? '';
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: `access_token=${access}` } })).statusCode).toBe(200);
    expect((await me(tokens.accessToken)).statusCode).toBe(401);
  });

  it('enfileira PASSWORD_CHANGED para o e-mail da conta, uma vez por troca (Spec E3.3 e E4.1)', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    expect((await changePassword(tokens.accessToken, user.password, NEW_PASSWORD)).statusCode).toBe(200);
    const rows = await env.db.select().from(s.emailMessages)
      .where(and(isNull(s.emailMessages.companyId), eq(s.emailMessages.toAddress, user.email), eq(s.emailMessages.purpose, 'PASSWORD_CHANGED')));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestKey: `password-changed/${user.userId}/2`, subject: 'Sua senha do GestãoNF foi alterada' });
  });

  it('e-mail de conta indisponível não impede a troca', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const tokens = await issueTokensAtCurrentVersion(app, user.userId);
    vi.spyOn(app.get(EmailsService), 'assertAccountEmailAvailable').mockRejectedValue(new ServiceUnavailableException({ code: 'EMAIL_DISABLED', message: 'Envio de e-mails ainda não ativado' }));
    expect((await changePassword(tokens.accessToken, user.password, NEW_PASSWORD)).statusCode).toBe(200);
    expect(await authVersionOf(user.userId)).toBe(2);
  });
});

const origin = allowedWebOrigins()[0];
const jar = (tokens: Tokens) => `access_token=${tokens.accessToken}; refresh_token=${tokens.refreshToken}`;
const revokeOthers = (accessToken: string) => app.inject({
  method: 'POST', url: '/auth/sessions/revoke-others', headers: { ...json, authorization: `Bearer ${accessToken}` }, payload: { client: 'mobile' },
});

describe('POST /auth/sessions/revoke-others (Spec Endurecimento E3.4)', () => {
  it('derruba o outro dispositivo (outro jar de cookies) e mantém o atual', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const user = await seedUserWithPassword(env.db, auth);
    const deviceA = await issueTokensAtCurrentVersion(app, user.userId);
    const deviceB = await issueTokensAtCurrentVersion(app, user.userId);

    const response = await app.inject({
      method: 'POST', url: '/auth/sessions/revoke-others', headers: { ...json, origin, cookie: jar(deviceA) }, payload: { client: 'web' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'SESSIONS_REVOKED', expiresIn: 900 });
    const jarA = response.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: jarA } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: jar(deviceB) } })).statusCode).toBe(401);
    const refreshB = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { ...json, origin, cookie: jar(deviceB) }, payload: {} });
    expect(refreshB.statusCode).toBe(401);
    const refreshA = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { ...json, origin, cookie: jarA }, payload: {} });
    expect(refreshA.statusCode).toBe(200);
    expect(log).toHaveBeenCalledWith({ event: 'sessions_revoked', userId: user.userId, reason: 'revoke_others' });
  });

  it('sem autenticação: 401', async () => {
    const response = await app.inject({ method: 'POST', url: '/auth/sessions/revoke-others', headers: json, payload: { client: 'mobile' } });
    expect(response.statusCode).toBe(401);
  });

  it('corrida com refresh: depois do commit, nenhum token renovado na versão antiga funciona', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    for (let round = 0; round < 5; round += 1) {
      const deviceA = await issueTokensAtCurrentVersion(app, user.userId);
      const deviceB = await issueTokensAtCurrentVersion(app, user.userId);
      const [renewed, revoked] = await Promise.all([refresh(deviceB.refreshToken), revokeOthers(deviceA.accessToken)]);
      expect(revoked.statusCode).toBe(200);
      expect([200, 401]).toContain(renewed.statusCode);
      if (renewed.statusCode === 200) {
        const tokensB = renewed.json<Tokens>();
        expect((await me(tokensB.accessToken)).statusCode).toBe(401);
        expect((await refresh(tokensB.refreshToken)).statusCode).toBe(401);
      }
      const tokensA = revoked.json<Tokens>();
      expect((await me(tokensA.accessToken)).statusCode).toBe(200);
    }
    const currentVersion = await authVersionOf(user.userId);
    const active = await activeSessions(user.userId);
    // Um refresh que gravou a sessão antes do incremento deixa uma linha na versão antiga, sem revoked_at. Ela é inútil (access e refresh a recusam), então só conta a versão atual.
    expect(active.filter((session) => session.authVersion === currentVersion)).toHaveLength(1);
  });
});

describe('versão emitida = versão validada (C-E3.1, Spec 5.2.9)', () => {
  /** Barreira aberta de fora: ordena dois fluxos concorrentes sem depender de tempo. */
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  }

  it('refresh concorrente com revoke-others: o token emitido depois do commit nasce velho e é recusado', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const bumped = gate(); const release = gate();
    const revoking = env.db.transaction(async (tx) => {
      await auth.revokeAllAndBump(tx, user.userId, 1);
      bumped.open();
      await release.opened;
    });
    await bumped.opened;
    // Sessão órfã: gravada depois do UPDATE de sessões da revogação, ainda na versão 1 (Spec E3.2 aceita a órfã que não renova).
    const orphan = await auth.issueTokens(user.userId, 1);
    const validated = gate(); const committed = gate();
    const original = auth.issueTokens.bind(auth);
    vi.spyOn(auth, 'issueTokens').mockImplementationOnce(async (...args) => {
      validated.open();
      await committed.opened;
      return original(...args);
    });
    const renewing = refresh(orphan.refreshToken);
    await validated.opened; // o refresh validou a órfã contra a versão 1, com a revogação ainda sem commit
    release.open();
    await revoking; // versão 2 confirmada antes da emissão
    committed.open();
    const renewed = await renewing;
    expect(renewed.statusCode).toBe(200);
    const tokens = renewed.json<Tokens>();
    expect(decodeJwt(tokens.accessToken).ver).toBe(1);
    expect((await me(tokens.accessToken)).statusCode).toBe(401);
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401);
    expect(await authVersionOf(user.userId)).toBe(2);
  }, 60_000);

  it('login com a senha antiga concorrente com a troca de senha: o token do login nasce velho e é recusado', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    const checking = gate(); const changed = gate();
    const original = auth.passwordMatches.bind(auth);
    // Só a 1ª chamada (a do login) espera; a conferência da senha atual dentro da troca usa a implementação real.
    vi.spyOn(auth, 'passwordMatches').mockImplementationOnce(async (password, stored) => {
      checking.open();
      await changed.opened;
      return original(password, stored);
    });
    const loggingIn = loginRequest(app, nextIp(), user.email, user.password);
    await checking.opened; // o login já leu credencial e versão e está no scrypt
    await app.get(PasswordChangeService).changePassword(user.userId, 1, { currentPassword: user.password, newPassword: NEW_PASSWORD });
    changed.open();
    const login = await loggingIn;
    expect(login.statusCode).toBe(200);
    const tokens = login.json<Tokens>();
    expect(decodeJwt(tokens.accessToken).ver).toBe(1);
    expect((await me(tokens.accessToken)).statusCode).toBe(401);
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401);
  }, 60_000);

  it('revoke-others e troca de senha autenticados antes de outra revogação: 401, sem incremento e sem trocar a senha', async () => {
    const user = await seedUserWithPassword(env.db, auth);
    await env.db.transaction((tx) => auth.revokeAllAndBump(tx, user.userId, 1)); // a outra revogação, já confirmada
    await expect(auth.revokeOtherSessions(user.userId, 1)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(app.get(PasswordChangeService).changePassword(user.userId, 1, { currentPassword: user.password, newPassword: NEW_PASSWORD }))
      .rejects.toBeInstanceOf(UnauthorizedException);
    expect(await authVersionOf(user.userId)).toBe(2);
    expect((await credentialOf(user.userId)).passwordChangedAt).toBeNull();
    expect(await auth.passwordMatches(user.password, (await credentialOf(user.userId)).passwordHash)).toBe(true);
  });
});
