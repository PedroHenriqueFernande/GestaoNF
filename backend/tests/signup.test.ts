import 'reflect-metadata';
import cookie from '@fastify/cookie';
import { randomUUID } from 'node:crypto';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { AccountAccessModule } from '../src/account-access/account-access.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { hashOpaqueToken } from '../src/common/opaque-token.js';
import { RATE_LIMITS } from '../src/common/rate-limits.js';
import { RequestThrottleService } from '../src/common/request-throttle.service.js';
import { DatabaseService } from '../src/database/database.module.js';
import { EmailPayloadService } from '../src/emails/email-payload.service.js';
import { EmailsService } from '../src/emails/emails.service.js';
import { AccountTokensCleanupWorkerService } from '../src/jobs/account-tokens-cleanup-worker.service.js';
import { createHttpApp, createTestDatabase } from './helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, loginRequest, nextIp, seedUserWithPassword, stubAccountEmailEnv } from './helpers/auth-test-kit.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let auth: AuthService;
let throttle: RequestThrottleService;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  stubAccountEmailEnv();
  env = await createTestDatabase('signup');
  await env.migrate();
  app = await createHttpApp(env.db, AccountAccessModule, async (instance) => { await instance.register(cookie); });
  auth = app.get(AuthService);
  throttle = app.get(RequestThrottleService);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

const PASSWORD = 'senha-do-cadastro-123';
const CODE_SENT = { status: 'CODE_SENT', resendAfterSeconds: 60 };
const INVALID_CODE = { code: 'SIGNUP_CODE_INVALID', message: 'Código inválido ou expirado. Confira o código, peça um novo ou faça o cadastro de novo.' };
const RATE_LIMITED = { statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' };

const post = (url: string, payload: object, ip = nextIp()) => app.inject({
  method: 'POST', url, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, payload,
});
const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** C-E5.1: comprovante do último 202 de cada e-mail; o `verify` usa este, salvo quando o teste passa outro. */
const lastTicket = new Map<string, string>();
const recordTicket = (email: string) => (response: Awaited<ReturnType<typeof post>>) => {
  if (response.statusCode === 202) lastTicket.set(email, (response.json() as { signupTicket: string }).signupTicket);
  return response;
};
const register = (email: string, ip?: string, password = PASSWORD, name = 'Pessoa nova') =>
  post('/auth/register', { name, email, password }, ip).then(recordTicket(email));
const resend = (email: string, ip?: string) => post('/auth/register/resend', { email }, ip);
const verify = (email: string, code: string, client: 'web' | 'mobile' = 'mobile', ip?: string, signupTicket = lastTicket.get(email) ?? 'A'.repeat(43)) =>
  post('/auth/register/verify', { email, code, signupTicket, client }, ip);
const newEmail = () => `cadastro-${randomUUID()}@example.test`;
const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');
const usersWith = (email: string) => env.db.select().from(s.users).where(eq(s.users.email, email));
const pendingOf = (email: string) => env.db.select().from(s.signupRequests).where(eq(s.signupRequests.emailNormalized, email));
const emailsTo = (to: string, purpose: string) => env.db.select().from(s.emailMessages)
  .where(and(isNull(s.emailMessages.companyId), eq(s.emailMessages.toAddress, to), eq(s.emailMessages.purpose, purpose)));
/** Libera o intervalo de 60 s do e-mail. O intervalo em si é conferido no teste de limites por e-mail (E5.T5). */
const releaseInterval = (email: string) => throttle.reset(RATE_LIMITS.signupSendEmailInterval, email);

/** Decifra o SIGNUP_CODE do e-mail (o da versão pedida ou o mais recente) e extrai o código. */
async function codeSent(email: string, version?: number) {
  const versionOf = (row: typeof s.emailMessages.$inferSelect) => Number(row.sensitiveRef!.split(':')[2]);
  const rows = (await emailsTo(email, 'SIGNUP_CODE')).sort((a, b) => versionOf(b) - versionOf(a));
  const row = version === undefined ? rows[0] : rows.find((candidate) => versionOf(candidate) === version)!;
  const content = new EmailPayloadService().decrypt(row.encryptedPayload!, row.encryptionKeyId!, row.sensitiveRef!);
  return { row, content, code: /Use o código (\d{6})/.exec(content.text)?.[1] ?? '' };
}

describe('POST /auth/register (Spec Endurecimento E5.3)', () => {
  it('202 idêntico para e-mail novo e existente; scrypt nos dois ramos; o e-mail certo em cada ramo; nenhum usuário criado', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const existing = await seedUserWithPassword(env.db, auth);
    const fresh = newEmail();
    const hash = vi.spyOn(auth, 'hashPassword');
    const responses = [await register(fresh), await register(existing.email)];
    for (const response of responses) {
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ ...CODE_SENT, signupTicket: expect.stringMatching(TICKET) });
      expect(response.headers['content-type']).toBe(responses[0].headers['content-type']);
    }
    const tickets = responses.map((response) => (response.json() as { signupTicket: string }).signupTicket);
    expect(tickets[0]).not.toBe(tickets[1]);
    expect(hash).toHaveBeenCalledTimes(2);
    expect(await usersWith(fresh)).toHaveLength(0);

    const [pending] = await pendingOf(fresh);
    expect(pending).toMatchObject({ name: 'Pessoa nova', codeVersion: 1, attempts: 0, consumedAt: null });
    expect(pending.passwordHash).toMatch(/^scrypt:/);
    expect(pending.ticketHash).toBe(hashOpaqueToken(lastTicket.get(fresh)!));
    const { row, content, code } = await codeSent(fresh);
    expect(row).toMatchObject({
      requestKey: `signup-code/${pending.id}/1`, sensitiveRef: `signup:${pending.id}:1`, textBody: null, htmlBody: null, subject: 'Código de verificação do GestãoNF',
    });
    expect(code).toMatch(/^\d{6}$/);
    expect(content.text).toContain(`Use o código ${code} para confirmar seu e-mail e criar sua conta no GestãoNF. Ele vale por 15 minutos. Se você não pediu este cadastro, ignore este e-mail.`);

    const notices = await emailsTo(existing.email, 'SIGNUP_EXISTING_ACCOUNT');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ subject: 'Você já tem uma conta no GestãoNF', sensitiveRef: null, encryptedPayload: null });
    expect(notices[0].requestKey).toMatch(/^signup-existing\/[0-9a-f-]{36}$/);
    expect(notices[0].textBody).toContain('Recebemos um pedido de cadastro com este e-mail, mas ele já tem uma conta. Para acessar, entre com sua senha ou use "Esqueci minha senha" na tela de login: http://localhost:3001. Se não foi você, ignore este e-mail.');
    expect(await emailsTo(existing.email, 'SIGNUP_CODE')).toHaveLength(0);
    expect(await pendingOf(existing.email)).toHaveLength(0);

    expect(log).toHaveBeenCalledWith({ event: 'signup_code_sent', signupId: pending.id });
    expect(log).toHaveBeenCalledWith({ event: 'signup_existing_notified' });
    const logged = JSON.stringify(log.mock.calls);
    for (const secret of [code, PASSWORD, fresh, existing.email, ...tickets]) expect(logged).not.toContain(secret);
  });

  it('cadastrar de novo o mesmo e-mail atualiza nome, senha e comprovante e gera código novo', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const [first] = await pendingOf(email);
    const firstTicket = lastTicket.get(email)!;
    await releaseInterval(email);
    const again = await register(email, undefined, 'outra-senha-segura-9', 'Outro nome');
    expect(again.statusCode).toBe(202);
    const rows = await pendingOf(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, name: 'Outro nome', codeVersion: 2, attempts: 0 });
    expect(rows[0].passwordHash).not.toBe(first.passwordHash);
    expect(rows[0].codeHash).not.toBe(first.codeHash);
    expect(rows[0].ticketHash).not.toBe(first.ticketHash);
    expect((await codeSent(email, 2)).row.sensitiveRef).toBe(`signup:${first.id}:2`);
    const { code } = await codeSent(email);
    expect((await verify(email, code, 'mobile', undefined, firstTicket)).json()).toMatchObject(INVALID_CODE);
    expect((await verify(email, code)).statusCode).toBe(201);
    expect((await loginRequest(app, nextIp(), email, 'outra-senha-segura-9')).statusCode).toBe(200);
  });

  it('IP: 10 cadastros por hora; o 11º dá 429 antes do scrypt', async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) expect((await register(newEmail(), ip)).statusCode).toBe(202);
    const hash = vi.spyOn(auth, 'hashPassword');
    const blocked = await register(newEmail(), ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
    expect(hash).not.toHaveBeenCalled();
  }, 60_000);

  it('e-mail indisponível: 503 igual nos dois ramos, antes do scrypt e sem pendência', async () => {
    vi.spyOn(EmailsService.prototype, 'assertAccountEmailAvailable').mockRejectedValue(new ServiceUnavailableException({
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.',
    }));
    const existing = await seedUserWithPassword(env.db, auth);
    const fresh = newEmail();
    const hash = vi.spyOn(auth, 'hashPassword');
    const responses = [await register(fresh), await register(existing.email)];
    for (const response of responses) {
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual(responses[0].json());
    }
    expect(hash).not.toHaveBeenCalled();
    expect(await pendingOf(fresh)).toHaveLength(0);
  });

  it('entrada: `client` não é mais aceito; nome vazio, e-mail inválido e senha curta dão 400 no campo', async () => {
    expect((await post('/auth/register', { name: 'Pessoa', email: newEmail(), password: PASSWORD, client: 'web' })).statusCode).toBe(400);
    const invalid = await post('/auth/register', { name: '   ', email: 'x', password: 'curta' });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { errors: { path: string }[] }).errors.map((issue) => issue.path).sort()).toEqual(['email', 'name', 'password']);
  });
});

describe('POST /auth/register/resend (Spec Endurecimento E5.4)', () => {
  it('com pendência: código novo, versão nova e tentativas zeradas', async () => {
    const email = newEmail();
    await register(email);
    const [first] = await pendingOf(email);
    await env.db.update(s.signupRequests).set({ attempts: 3 }).where(eq(s.signupRequests.id, first.id));
    await releaseInterval(email);
    const response = await resend(email);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(CODE_SENT);
    const [pending] = await pendingOf(email);
    expect(pending).toMatchObject({ id: first.id, codeVersion: 2, attempts: 0, name: 'Pessoa nova', passwordHash: first.passwordHash });
    expect(pending.expiresAt.getTime()).toBeGreaterThanOrEqual(first.expiresAt.getTime());
    expect((await codeSent(email, 2)).row).toMatchObject({ requestKey: `signup-code/${first.id}/2`, sensitiveRef: `signup:${first.id}:2` });
  });

  it('sem pendência (e-mail desconhecido ou já cadastrado): 202 igual, sem e-mail e sem pendência', async () => {
    const existing = await seedUserWithPassword(env.db, auth);
    const unknown = newEmail();
    for (const email of [unknown, existing.email]) {
      const response = await resend(email);
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual(CODE_SENT);
      expect(await emailsTo(email, 'SIGNUP_CODE')).toHaveLength(0);
      expect(await emailsTo(email, 'SIGNUP_EXISTING_ACCOUNT')).toHaveLength(0);
      expect(await pendingOf(email)).toHaveLength(0);
    }
  });

  it('por e-mail: intervalo de 60 s e no máximo 5 envios por hora, somando cadastro e reenvio', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const hash = vi.spyOn(auth, 'hashPassword');
    expect((await register(email)).statusCode).toBe(429);
    expect((await resend(email)).statusCode).toBe(429);
    expect(hash).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i += 1) {
      await releaseInterval(email);
      expect((await resend(email)).statusCode).toBe(202);
    }
    await releaseInterval(email);
    const blocked = await resend(email);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
    expect((await pendingOf(email))[0].codeVersion).toBe(5);
  });

  it('teto diário atingido entre a pré-checagem e o lock (C-E4.1): 202 igual, sem novo código e versão intacta', async () => {
    const log = vi.spyOn(Logger.prototype, 'warn');
    const email = newEmail();
    await register(email);
    await releaseInterval(email);
    vi.spyOn(app.get(EmailsService), 'enqueueAccountEmailInTx').mockRejectedValueOnce(new ServiceUnavailableException({
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.',
    }));
    const response = await resend(email);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(CODE_SENT);
    expect((await pendingOf(email))[0].codeVersion).toBe(1);
    expect(log).toHaveBeenCalledWith({ event: 'signup_code_dropped', reason: 'account_daily_limit' });
  });
});

describe('POST /auth/register/verify (Spec Endurecimento E5.5)', () => {
  /** Cadastro de um e-mail novo e o código enviado. */
  async function pendingSignup() {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    return { email, code: (await codeSent(email)).code };
  }

  it('código certo (mobile): usuário verificado, credencial e sessão; a pendência é consumida e perde o hash', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const { email, code } = await pendingSignup();
    const response = await verify(email, code);
    expect(response.statusCode).toBe(201);
    const body = response.json() as { user: { id: string; name: string; email: string }; accessToken: string; refreshToken: string };
    expect(body.user).toMatchObject({ name: 'Pessoa nova', email });
    expect(body.accessToken).toEqual(expect.any(String));
    expect(body.refreshToken).toEqual(expect.any(String));
    const [user] = await usersWith(email);
    expect(user.id).toBe(body.user.id);
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await env.db.select().from(s.userCredentials).where(eq(s.userCredentials.userId, user.id))).toHaveLength(1);
    expect(await env.db.select().from(s.authSessions).where(eq(s.authSessions.userId, user.id))).toHaveLength(1);
    const [pending] = await pendingOf(email);
    expect(pending.consumedAt).toBeInstanceOf(Date);
    expect(pending.passwordHash).toBeNull();
    expect((await loginRequest(app, nextIp(), email, PASSWORD)).statusCode).toBe(200);
    expect(log).toHaveBeenCalledWith({ event: 'signup_completed', userId: user.id });
    expect(JSON.stringify(log.mock.calls)).not.toContain(code);
  });

  it('cliente web: cookies de sessão, sem tokens no corpo', async () => {
    const { email, code } = await pendingSignup();
    const response = await verify(email, code, 'web');
    expect(response.statusCode).toBe(201);
    expect(response.json()).not.toHaveProperty('accessToken');
    expect(response.json()).not.toHaveProperty('refreshToken');
    expect(response.cookies.map((cookie) => cookie.name).sort()).toEqual(['access_token', 'refresh_token']);
  });

  it('cinco tentativas erradas esgotam o código: a 6ª dá SIGNUP_CODE_INVALID mesmo com o código certo', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const { email, code } = await pendingSignup();
    for (let i = 0; i < 5; i += 1) {
      const wrong = await verify(email, wrongCode(code));
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json()).toEqual(INVALID_CODE);
    }
    const last = await verify(email, code);
    expect(last.statusCode).toBe(400);
    expect(last.json()).toEqual(INVALID_CODE);
    expect(await usersWith(email)).toHaveLength(0);
    expect((await pendingOf(email))[0].attempts).toBe(5);
    expect(log.mock.calls.filter(([entry]) => JSON.stringify(entry) === JSON.stringify({ event: 'signup_code_rejected', reason: 'mismatch' }))).toHaveLength(5);
    expect(log).toHaveBeenCalledWith({ event: 'signup_code_rejected', reason: 'no_active' });
  });

  it('código vencido, e-mail sem pendência e código fora do formato', async () => {
    const { email, code } = await pendingSignup();
    await env.db.update(s.signupRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(s.signupRequests.emailNormalized, email));
    expect((await verify(email, code)).json()).toEqual(INVALID_CODE);
    expect((await verify(newEmail(), '123456')).json()).toEqual(INVALID_CODE);
    const malformed = await verify(email, '12a456');
    expect(malformed.statusCode).toBe(400);
    expect((malformed.json() as { errors: { path: string }[] }).errors.map((issue) => issue.path)).toEqual(['code']);
  });

  it('o reenvio invalida o código anterior', async () => {
    const { email, code: first } = await pendingSignup();
    await releaseInterval(email);
    expect((await resend(email)).statusCode).toBe(202);
    const { code: second } = await codeSent(email, 2);
    // Os dois códigos são sorteados de forma independente: coincidem com chance de 1 em 1 milhão.
    expect((await verify(email, first)).json()).toEqual(INVALID_CODE);
    expect((await verify(email, second)).statusCode).toBe(201);
  });

  it('dois verify simultâneos com o código certo: um 201 e um 400', async () => {
    const { email, code } = await pendingSignup();
    const results = await Promise.all([verify(email, code), verify(email, code)]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 400]);
    expect(results.find((result) => result.statusCode === 400)!.json()).toEqual(INVALID_CODE);
    expect(await usersWith(email)).toHaveLength(1);
  });

  it('conta criada por convite no meio do caminho: 409 ACCOUNT_ALREADY_EXISTS e a pendência é consumida', async () => {
    const { email, code } = await pendingSignup();
    const [invited] = await env.db.insert(s.users).values({ name: 'Convidada', email, emailVerifiedAt: new Date() }).returning();
    const response = await verify(email, code);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: 'ACCOUNT_ALREADY_EXISTS', message: 'Este e-mail já tem uma conta. Entre ou recupere sua senha.' });
    expect(await usersWith(email)).toHaveLength(1);
    expect(await env.db.select().from(s.userCredentials).where(eq(s.userCredentials.userId, invited.id))).toHaveLength(0);
    const [pending] = await pendingOf(email);
    expect(pending.consumedAt).toBeInstanceOf(Date);
    expect(pending.passwordHash).toBeNull();
  });

  it('IP: 30 confirmações em 15 min; a 31ª dá 429', async () => {
    const ip = nextIp();
    const email = newEmail();
    for (let i = 0; i < 30; i += 1) expect((await verify(email, '123456', 'mobile', ip)).statusCode).toBe(400);
    const blocked = await verify(email, '123456', 'mobile', ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
  }, 60_000);
});

describe('limpeza das pendências de cadastro (Spec Endurecimento E4.5 e E5)', () => {
  it('apaga consumidas e vencidas há mais de 1 dia; mantém as recentes e a ativa', async () => {
    const day = 86_400_000;
    const old = new Date(Date.now() - 2 * day);
    const recent = new Date(Date.now() - 60 * 60_000);
    const emails = { consumedOld: newEmail(), expiredOld: newEmail(), consumedRecent: newEmail(), expiredRecent: newEmail(), active: newEmail() };
    const row = (email: string, state: Partial<typeof s.signupRequests.$inferInsert>) => ({
      emailNormalized: email, name: 'Pessoa', passwordHash: 'scrypt:teste', codeHash: '0'.repeat(64), ticketHash: hashOpaqueToken('comprovante-de-teste'), expiresAt: new Date(Date.now() + 900_000), ...state,
    });
    await env.db.insert(s.signupRequests).values([
      row(emails.consumedOld, { consumedAt: old, expiresAt: old, passwordHash: null }),
      row(emails.expiredOld, { expiresAt: old }),
      row(emails.consumedRecent, { consumedAt: recent, passwordHash: null }),
      row(emails.expiredRecent, { expiresAt: recent }),
      row(emails.active, {}),
    ]);

    const purged = await new AccountTokensCleanupWorkerService(app.get(DatabaseService)).purge();
    expect(purged).toBeGreaterThanOrEqual(2);
    const remaining = await env.db.select({ email: s.signupRequests.emailNormalized }).from(s.signupRequests)
      .where(inArray(s.signupRequests.emailNormalized, Object.values(emails)));
    expect(remaining.map((r) => r.email).sort()).toEqual([emails.consumedRecent, emails.expiredRecent, emails.active].sort());
  });
});

describe('regressões da revisão da E5: limites antes da validação, lock da confirmação e tempo constante', () => {
  const invalidBody = { name: '   ', email: 'x', password: 'curta' };

  /** Esgota a regra do IP direto no limitador (o mesmo sujeito que o controller usa), sem rodar o scrypt dez vezes. */
  async function exhaust(rule: typeof RATE_LIMITS[keyof typeof RATE_LIMITS], ip: string) {
    for (let i = 0; i < rule.maximum; i += 1) await throttle.consume(rule, ip);
  }

  /** Barreira determinística: as próximas `count` transações só começam depois de `open()`. Avisa quando todas chegaram. */
  function holdNextTransactions(count: number) {
    const { db } = app.get(DatabaseService);
    const original = db.transaction.bind(db);
    let arrived = 0;
    let open = () => {};
    let allArrived = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const reached = new Promise<void>((resolve) => { allArrived = resolve; });
    const spy = vi.spyOn(db, 'transaction');
    for (let i = 0; i < count; i += 1) {
      spy.mockImplementationOnce(async (callback, config) => {
        arrived += 1;
        if (arrived === count) allArrived();
        await gate;
        return original(callback, config);
      });
    }
    return { open, reached };
  }

  it('cadastro: o 429 do IP vem antes da validação do corpo', async () => {
    const ip = nextIp();
    await exhaust(RATE_LIMITS.registerIp, ip);
    const blocked = await post('/auth/register', invalidBody, ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
  });

  it('confirmação: o 429 do IP vem antes da validação do corpo', async () => {
    const ip = nextIp();
    await exhaust(RATE_LIMITS.signupVerifyIp, ip);
    const blocked = await post('/auth/register/verify', { email: 'x', code: 'abc', client: 'web' }, ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
  });

  it('reenvio: o limite do IP é o do cadastro; o 11º reenvio dá 429, mesmo com corpo inválido', async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) expect((await resend(newEmail(), ip)).statusCode).toBe(202);
    const blocked = await resend(newEmail(), ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual(RATE_LIMITED);
    expect((await post('/auth/register/resend', { email: 'x' }, ip)).statusCode).toBe(429);
  });

  it('o reenvio zera as tentativas do código anterior', async () => {
    const { email, code } = await (async () => { const address = newEmail(); await register(address); return { email: address, code: (await codeSent(address)).code }; })();
    for (let i = 0; i < 3; i += 1) expect((await verify(email, wrongCode(code))).statusCode).toBe(400);
    expect((await pendingOf(email))[0].attempts).toBe(3);
    await releaseInterval(email);
    expect((await resend(email)).statusCode).toBe(202);
    expect((await pendingOf(email))[0]).toMatchObject({ attempts: 0, codeVersion: 2 });
  });

  it('reenvio entre a comparação e o consumo: o código da versão antiga dá 400 e nenhuma conta nasce', async () => {
    const email = newEmail();
    await register(email);
    const { code } = await codeSent(email);
    await releaseInterval(email);
    const hold = holdNextTransactions(1);
    const pendingVerify = verify(email, code);
    await hold.reached;
    expect((await resend(email)).statusCode).toBe(202);
    hold.open();
    const response = await pendingVerify;
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual(INVALID_CODE);
    expect(await usersWith(email)).toHaveLength(0);
    expect((await pendingOf(email))[0]).toMatchObject({ codeVersion: 2, consumedAt: null });
  });

  it('duas confirmações que chegam juntas ao lock: uma conta, um 201 e um 400 (nunca 409)', async () => {
    const email = newEmail();
    await register(email);
    const { code } = await codeSent(email);
    const hold = holdNextTransactions(2);
    const both = Promise.all([verify(email, code), verify(email, code)]);
    await hold.reached;
    hold.open();
    const responses = await both;
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 400]);
    expect(await usersWith(email)).toHaveLength(1);
  });
});

describe('C-E5.1: pré-sequestro do cadastro', () => {
  it('um cadastro posterior com outra senha não deixa a vítima confirmar a senha do atacante', async () => {
    const email = newEmail();
    const victimPassword = 'senha-da-vitima-12345';
    const attackerPassword = 'senha-do-atacante-123';
    expect((await register(email, undefined, victimPassword)).statusCode).toBe(202);
    const victimTicket = lastTicket.get(email)!;
    await releaseInterval(email);
    expect((await register(email, undefined, attackerPassword, 'Atacante')).statusCode).toBe(202);
    const { code } = await codeSent(email); // o código mais recente chega à caixa da vítima
    const refused = await verify(email, code, 'mobile', undefined, victimTicket);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject(INVALID_CODE);
    expect(await usersWith(email)).toHaveLength(0);
    expect((await pendingOf(email))[0].attempts).toBe(0);
    // A saída da vítima: cadastrar de novo. O comprovante passa a ser o dela.
    await releaseInterval(email);
    expect((await register(email, undefined, victimPassword)).statusCode).toBe(202);
    expect((await verify(email, (await codeSent(email)).code)).statusCode).toBe(201);
    expect((await loginRequest(app, nextIp(), email, victimPassword)).statusCode).toBe(200);
    expect((await loginRequest(app, nextIp(), email, attackerPassword)).statusCode).toBe(401);
  });

  it('comprovante errado com o código certo: 400 igual, sem gastar tentativas do dono', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const { code } = await codeSent(email);
    for (let i = 0; i < 6; i++) {
      const response = await verify(email, code, 'mobile', undefined, 'B'.repeat(43));
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject(INVALID_CODE);
    }
    expect((await pendingOf(email))[0].attempts).toBe(0);
    expect((await verify(email, code)).statusCode).toBe(201);
  });

  it('o reenvio não troca o comprovante: o código novo vale com o comprovante do cadastro', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const [before] = await pendingOf(email);
    await releaseInterval(email);
    expect((await resend(email)).json()).toEqual(CODE_SENT); // o reenvio não devolve comprovante
    const [after] = await pendingOf(email);
    expect(after.ticketHash).toBe(before.ticketHash);
    expect(after.codeVersion).toBe(2);
    expect((await verify(email, (await codeSent(email, 2)).code)).statusCode).toBe(201);
  });

  it('confirmação sem comprovante ou com formato inválido: 400 de validação no campo, sem contar tentativa', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const { code } = await codeSent(email);
    for (const payload of [{ email, code, client: 'mobile' }, { email, code, client: 'mobile', signupTicket: 'curto' }]) {
      const response = await post('/auth/register/verify', payload);
      expect(response.statusCode).toBe(400);
      expect(JSON.stringify(response.json())).toContain('signupTicket');
    }
    expect((await pendingOf(email))[0].attempts).toBe(0);
  });

  it('cadastrar de novo zera as tentativas e renova a validade; o comprovante do segundo cadastro confirma', async () => {
    const email = newEmail();
    expect((await register(email)).statusCode).toBe(202);
    const { code: first } = await codeSent(email);
    for (let i = 0; i < 3; i++) expect((await verify(email, wrongCode(first))).statusCode).toBe(400);
    await env.db.update(s.signupRequests).set({ expiresAt: new Date(Date.now() + 60_000) }).where(eq(s.signupRequests.emailNormalized, email));
    expect((await pendingOf(email))[0].attempts).toBe(3);
    await releaseInterval(email);
    expect((await register(email)).statusCode).toBe(202);
    const [again] = await pendingOf(email);
    expect(again.attempts).toBe(0);
    expect(again.expiresAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect((await verify(email, (await codeSent(email)).code)).statusCode).toBe(201);
  });
});
