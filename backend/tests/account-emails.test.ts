import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { and, count, eq, gte, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { hashOpaqueToken } from '../src/common/opaque-token.js';
import { emailConfig } from '../src/emails/emails.config.js';
import { EmailPayloadService } from '../src/emails/email-payload.service.js';
import { emailErrorCode, type AccountEmailInput } from '../src/emails/emails.service.js';
import { ACCOUNTANT, emailStack, PRODUCTION_EMAIL_ENV } from './accountant-xml-fixtures.js';
import { createTestDatabase } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
type Stack = ReturnType<typeof emailStack>;

beforeAll(async () => {
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 9).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'conta');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  env = await createTestDatabase('account_emails');
  await env.migrate();
}, 90_000);
afterAll(async () => { await env?.drop(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

const rowOf = async (id: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, id)))[0];

/** Deixa só a mensagem `id` na fila e libera o intervalo mínimo de 1 s do despachante. */
async function dispatchOnly(stack: Stack, id: string) {
  await env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null })
    .where(and(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']), ne(s.emailMessages.id, id)));
  await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
  await stack.dispatcher.dispatchOne();
  return rowOf(id);
}

async function seedUser() {
  const [user] = await env.db.insert(s.users).values({ name: 'Pessoa', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning();
  return user;
}

async function seedResetToken(userId: string, state: Partial<typeof s.passwordResetTokens.$inferInsert> = {}) {
  const [token] = await env.db.insert(s.passwordResetTokens).values({
    userId, tokenHash: createHash('sha256').update(randomUUID()).digest('hex'), expiresAt: new Date(Date.now() + 1_800_000), ...state,
  }).returning();
  return token;
}

/** Linha de conta gravada diretamente (a E4.T5 cria o caminho de serviço), com o mesmo remetente e modo do stack. */
async function insertAccountRow(stack: Stack, values: Partial<typeof s.emailMessages.$inferInsert>) {
  const [row] = await env.db.insert(s.emailMessages).values({
    companyId: null, createdByUserId: null, requestKey: `conta/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'PASSWORD_CHANGED',
    fromAddress: stack.config.from, toAddress: 'pessoa@example.test', subject: 'Aviso de conta', textBody: 'texto do aviso', htmlBody: '<p>texto do aviso</p>',
    testMode: stack.config.testMode, ...values,
  }).returning();
  return row;
}

async function insertResetRow(stack: Stack, tokenId: string) {
  const ref = `password-reset:${tokenId}`;
  const encrypted = new EmailPayloadService().encrypt({ text: 'link secreto', html: '<p>link secreto</p>' }, ref);
  return insertAccountRow(stack, { purpose: 'PASSWORD_RESET', sensitiveRef: ref, textBody: null, htmlBody: null, ...encrypted });
}

describe('despachante: mensagens de conta (Spec Endurecimento E4.1)', () => {
  it('mensagem sem empresa sai sem checagem de vínculo', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const row = await insertAccountRow(stack, {});
    const sent = await dispatchOnly(stack, row.id);
    expect(sent.sendStatus).toBe('ACCEPTED');
    expect(stack.send.mock.calls[0][0]).toMatchObject({ to: 'pessoa@example.test', text: 'texto do aviso' });
  });

  it('PASSWORD_RESET de token válido: decifra com AAD = sensitive_ref e apaga o payload em ACCEPTED', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const user = await seedUser();
    const token = await seedResetToken(user.id);
    const row = await insertResetRow(stack, token.id);
    const sent = await dispatchOnly(stack, row.id);
    expect(sent).toMatchObject({ sendStatus: 'ACCEPTED', encryptedPayload: null, encryptionKeyId: null });
    expect(stack.send.mock.calls[0][0]).toMatchObject({ text: 'link secreto', html: '<p>link secreto</p>' });
  });

  it.each([
    ['consumido', { consumedAt: new Date() }],
    ['substituído', { supersededAt: new Date() }],
    ['vencido', { expiresAt: new Date(Date.now() - 1000) }],
  ])('PASSWORD_RESET de token %s: CANCELED sem envio e sem payload', async (_label, state) => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const user = await seedUser();
    const token = await seedResetToken(user.id, state);
    const row = await insertResetRow(stack, token.id);
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });

  it('PASSWORD_RESET de token apagado pela limpeza: CANCELED', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const row = await insertResetRow(stack, randomUUID());
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });

  it('sensitive_ref de prefixo desconhecido: CANCELED (falha fechada)', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const ref = `desconhecido:${randomUUID()}`;
    const encrypted = new EmailPayloadService().encrypt({ text: 'x', html: 'x' }, ref);
    const row = await insertAccountRow(stack, { purpose: 'PASSWORD_RESET', sensitiveRef: ref, textBody: null, htmlBody: null, ...encrypted });
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'CANCELED' });
    expect(stack.send).not.toHaveBeenCalled();
  });
});

const plain = (overrides: Partial<AccountEmailInput> = {}): AccountEmailInput => ({
  purpose: 'PASSWORD_CHANGED', to: 'pessoa@example.test', key: `password-changed/${randomUUID()}`,
  subject: 'Sua senha do GestãoNF foi alterada', text: 'texto', html: '<p>texto</p>', ...overrides,
});
const accountEmailsToday = async () => {
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const [usage] = await env.db.select({ value: count() }).from(s.emailMessages).where(and(isNull(s.emailMessages.companyId), gte(s.emailMessages.createdAt, dayStart)));
  return usage.value;
};

describe('configuração dos e-mails de conta (Spec Endurecimento E4.1)', () => {
  it('teto diário padrão 500 e configurável', () => {
    expect(emailConfig({}).accountDailyLimit).toBe(500);
    expect(emailConfig({ EMAIL_ACCOUNT_DAILY_LIMIT: '20' }).accountDailyLimit).toBe(20);
    expect(emailConfig({ EMAIL_ACCOUNT_DAILY_LIMIT: '' }).accountDailyLimit).toBe(500);
  });

  it('AUTH_DEV_LOG_SECRETS=true em produção derruba o boot; fora de produção é aceito', () => {
    const production = { NODE_ENV: 'production', RESEND_TEST_MODE: 'false', RESEND_FROM: 'GestãoNF <no-reply@gestaonf.test>' };
    expect(() => emailConfig({ ...production, AUTH_DEV_LOG_SECRETS: 'true' })).toThrow('AUTH_DEV_LOG_SECRETS');
    expect(emailConfig({ ...production, AUTH_DEV_LOG_SECRETS: 'false' })).toMatchObject({ production: true, devLogSecrets: false });
    expect(emailConfig({ AUTH_DEV_LOG_SECRETS: 'true' })).toMatchObject({ production: false, devLogSecrets: true });
  });

  it('produção com e-mails ativos exige chave de cifra e WEB_ORIGIN https (C-E4.1)', () => {
    const production = {
      NODE_ENV: 'production', RESEND_ENABLED: 'true', RESEND_TEST_MODE: 'false', RESEND_API_KEY: 're_teste',
      RESEND_FROM: 'GestãoNF <no-reply@gestaonf.com.br>', EMAIL_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), WEB_ORIGIN: 'https://app.gestaonf.com.br',
    };
    expect(() => emailConfig(production)).not.toThrow();
    expect(() => emailConfig({ ...production, EMAIL_PAYLOAD_ENCRYPTION_KEY: '' })).toThrow('EMAIL_PAYLOAD_ENCRYPTION_KEY');
    expect(() => emailConfig({ ...production, WEB_ORIGIN: 'http://app.gestaonf.com.br' })).toThrow('WEB_ORIGIN');
    expect(() => emailConfig({ ...production, RESEND_ENABLED: 'false', EMAIL_PAYLOAD_ENCRYPTION_KEY: '' })).not.toThrow();
  });
});

describe('enqueueAccountEmailInTx (Spec Endurecimento E4.1)', () => {
  it('grava sem empresa nem autor, com a marca GestãoNF, e respeita a chave', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const input = plain();
    const queued = await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, input));
    expect(queued).toMatchObject({ companyId: null, purpose: 'PASSWORD_CHANGED', to: 'pessoa@example.test', sendStatus: 'QUEUED' });
    const row = await rowOf(queued!.id);
    expect(row).toMatchObject({ createdByUserId: null, sensitiveRef: null, textBody: 'texto', htmlBody: '<p>texto</p>', fromAddress: stack.config.from });
    const again = await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, input));
    expect(again?.id).toBe(queued!.id);
    const reused = await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, { ...input, text: 'outro' })).catch((error: unknown) => error);
    expect(emailErrorCode(reused)).toBe('EMAIL_KEY_REUSED');
  });

  it('com sensitiveRef: só payload cifrado, e o segredo fora do request_hash', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const ref = `password-reset:${randomUUID()}`;
    const queued = await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, plain({
      purpose: 'PASSWORD_RESET', key: `password-reset/${randomUUID()}`, sensitiveRef: ref, text: 'link-secreto-123', html: '<a>link-secreto-123</a>',
    })));
    const row = await rowOf(queued!.id);
    expect(row).toMatchObject({ sensitiveRef: ref, textBody: null, htmlBody: null, encryptionKeyId: 'conta' });
    expect(new EmailPayloadService().decrypt(row.encryptedPayload!, 'conta', ref)).toEqual({ text: 'link-secreto-123', html: '<a>link-secreto-123</a>' });
    expect(JSON.stringify(row)).not.toContain('link-secreto-123');
  });

  it('teto diário: acima dele, 503 EMAIL_TEMPORARILY_UNAVAILABLE no enfileiramento e na checagem', async () => {
    const limit = (await accountEmailsToday()) + 1;
    const stack = emailStack(env.db, { ...PRODUCTION_EMAIL_ENV, EMAIL_ACCOUNT_DAILY_LIMIT: String(limit) });
    await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, plain()));
    const unavailable = { status: 503, response: { code: 'EMAIL_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível enviar o e-mail agora. Tente novamente mais tarde.' } };
    await expect(env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, plain()))).rejects.toMatchObject(unavailable);
    await expect(stack.emails.assertAccountEmailAvailable()).rejects.toMatchObject(unavailable);
  });

  it('modo teste: destinatário não permitido é pulado sem erro e sem linha; o permitido é gravado', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const stack = emailStack(env.db);
    const before = await accountEmailsToday();
    expect(await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, plain({ to: 'externo@example.test' })))).toBeNull();
    expect(await accountEmailsToday()).toBe(before);
    expect(log).toHaveBeenCalledWith({ event: 'account_email_skipped_test_mode', purpose: 'PASSWORD_CHANGED' });
    expect(await env.db.transaction((tx) => stack.emails.enqueueAccountEmailInTx(tx, plain({ to: ACCOUNTANT })))).toMatchObject({ to: ACCOUNTANT });
  });

  it('desligado: fora de produção pula; em produção, 503 EMAIL_DISABLED', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const local = emailStack(env.db, { RESEND_ENABLED: 'false' });
    expect(await env.db.transaction((tx) => local.emails.enqueueAccountEmailInTx(tx, plain()))).toBeNull();
    expect(log).toHaveBeenCalledWith({ event: 'account_email_skipped_disabled', purpose: 'PASSWORD_CHANGED' });
    const production = emailStack(env.db, { RESEND_ENABLED: 'false', NODE_ENV: 'production' });
    const disabled = { status: 503, response: { code: 'EMAIL_DISABLED' } };
    await expect(env.db.transaction((tx) => production.emails.enqueueAccountEmailInTx(tx, plain()))).rejects.toMatchObject(disabled);
    await expect(production.emails.assertAccountEmailAvailable()).rejects.toMatchObject(disabled);
  });

  it('AUTH_DEV_LOG_SECRETS=true registra o segredo mesmo quando o envio é pulado; sem a flag, nunca', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const quiet = emailStack(env.db);
    await env.db.transaction((tx) => quiet.emails.enqueueAccountEmailInTx(tx, plain({ to: 'externo@example.test', devSecret: 'segredo-silencioso' })));
    expect(JSON.stringify(log.mock.calls)).not.toContain('segredo-silencioso');

    const loud = emailStack(env.db, { AUTH_DEV_LOG_SECRETS: 'true' });
    await env.db.transaction((tx) => loud.emails.enqueueAccountEmailInTx(tx, plain({ to: 'externo@example.test', devSecret: 'http://localhost:3001/redefinir-senha#token=abc' })));
    expect(log).toHaveBeenCalledWith({ event: 'account_email_dev_secret_logged', purpose: 'PASSWORD_CHANGED', to: 'externo@example.test', secret: 'http://localhost:3001/redefinir-senha#token=abc' });
    expect(log).toHaveBeenCalledWith({ event: 'account_email_skipped_test_mode', purpose: 'PASSWORD_CHANGED' });
  });
});

async function seedSignup(state: Partial<typeof s.signupRequests.$inferInsert> = {}) {
  const [row] = await env.db.insert(s.signupRequests).values({
    emailNormalized: `${randomUUID()}@example.test`, name: 'Pessoa', passwordHash: 'scrypt:teste', codeHash: '0'.repeat(64),
    ticketHash: hashOpaqueToken('comprovante-de-teste'), expiresAt: new Date(Date.now() + 900_000), ...state,
  }).returning();
  return row;
}

async function insertSignupRow(stack: Stack, ref: string) {
  const encrypted = new EmailPayloadService().encrypt({ text: 'Use o código 123456', html: '<p>Use o código 123456</p>' }, ref);
  return insertAccountRow(stack, { purpose: 'SIGNUP_CODE', sensitiveRef: ref, textBody: null, htmlBody: null, ...encrypted });
}

describe('despachante: SIGNUP_CODE (Spec Endurecimento E5.2)', () => {
  it('pendência ativa na mesma versão: envia e apaga o payload', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const pending = await seedSignup();
    const row = await insertSignupRow(stack, `signup:${pending.id}:1`);
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'ACCEPTED', encryptedPayload: null, encryptionKeyId: null });
    expect(stack.send.mock.calls[0][0]).toMatchObject({ text: 'Use o código 123456' });
  });

  it.each([
    ['consumida', { consumedAt: new Date(), passwordHash: null }],
    ['vencida', { expiresAt: new Date(Date.now() - 1000) }],
    ['com versão nova (reenvio)', { codeVersion: 2 }],
  ])('pendência %s: CANCELED sem envio e sem payload', async (_label, state) => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const pending = await seedSignup(state);
    const row = await insertSignupRow(stack, `signup:${pending.id}:1`);
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });

  it('pendência apagada pela limpeza: CANCELED', async () => {
    const stack = emailStack(env.db, PRODUCTION_EMAIL_ENV);
    const row = await insertSignupRow(stack, `signup:${randomUUID()}:1`);
    expect(await dispatchOnly(stack, row.id)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });
});
