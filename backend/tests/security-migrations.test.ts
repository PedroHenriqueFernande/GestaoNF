import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { hashOpaqueToken } from '../src/common/opaque-token.js';
import { violatedConstraint } from '../src/common/validate.js';
import { createTestDatabase } from './helpers/crm-test-env.js';

/** Plan Endurecimento: estado do schema depois de todas as migrações. Não depende da numeração (0076 a 0080 neste plano). */
let env: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => { env = await createTestDatabase('security_mig'); await env.migrate(); }, 90_000);
afterAll(async () => { await env?.drop(); });

const regclass = async (name: string) => (await env.db.execute<{ oid: string | null }>(sql`select to_regclass(${name})::text as oid`))[0].oid;

describe('E2: limitador único (Spec Endurecimento E2.2)', () => {
  it('invitation_request_limits não existe e public_request_limits continua', async () => {
    expect(await regclass('public.invitation_request_limits')).toBeNull();
    expect(await regclass('public.public_request_limits')).toBe('public_request_limits');
  });
});

const columns = async (table: string) => (await env.db.execute<{ column_name: string; is_nullable: string; column_default: string | null }>(
  sql`select column_name, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = ${table}`));

describe('E3: versão de autenticação (Spec Endurecimento E3.1)', () => {
  it('users.auth_version e auth_sessions.auth_version: integer NOT NULL DEFAULT 1', async () => {
    for (const table of ['users', 'auth_sessions']) {
      const column = (await columns(table)).find((c) => c.column_name === 'auth_version');
      expect(column, table).toMatchObject({ is_nullable: 'NO', column_default: '1' });
    }
  });
  it('users_auth_version_chk recusa zero', async () => {
    const [user] = await env.db.execute<{ id: string }>(sql`insert into users (name, email, email_verified_at) values ('Versão', ${`versao-${Date.now()}@example.test`}, now()) returning id`);
    const failure = await env.db.execute(sql`update users set auth_version = 0 where id = ${user.id}`).then(() => null, (error: unknown) => violatedConstraint(error));
    expect(failure).toBe('users_auth_version_chk');
  });
  it('user_credentials.password_changed_at aceita nulo', async () => {
    const column = (await columns('user_credentials')).find((c) => c.column_name === 'password_changed_at');
    expect(column).toMatchObject({ is_nullable: 'YES' });
  });
});

const failureOf = (operation: Promise<unknown>) => operation.then(() => null, (error: unknown) => violatedConstraint(error) ?? 'erro sem constraint');
const accountEmail = (overrides: Partial<typeof s.emailMessages.$inferInsert> = {}) => env.db.insert(s.emailMessages).values({
  companyId: null, createdByUserId: null, requestKey: `conta/${randomUUID()}`, requestHash: '0'.repeat(64), purpose: 'PASSWORD_CHANGED',
  fromAddress: 'no-reply@gestaonf.test', toAddress: 'pessoa@example.test', subject: 'Aviso', textBody: 'texto', htmlBody: '<p>texto</p>', testMode: false,
  ...overrides,
});

describe('E4: e-mails de conta e tokens de redefinição (Spec Endurecimento E4.1 e E4.2)', () => {
  it('email_messages aceita mensagem sem empresa e tem sensitive_ref varchar(120)', async () => {
    const all = await columns('email_messages');
    expect(all.find((c) => c.column_name === 'company_id')).toMatchObject({ is_nullable: 'YES' });
    expect(all.find((c) => c.column_name === 'created_by_user_id')).toMatchObject({ is_nullable: 'YES' });
    expect(all.find((c) => c.column_name === 'sensitive_ref')).toMatchObject({ is_nullable: 'YES' });
    expect(await failureOf(accountEmail())).toBeNull();
  });

  it('sem empresa só com finalidade de conta, e finalidade de conta só sem empresa', async () => {
    expect(await failureOf(accountEmail({ purpose: 'MESSAGE' }))).toBe('email_messages_account_purpose_chk');
  });

  it('empresa e autor são nulos juntos', async () => {
    const [user] = await env.db.execute<{ id: string }>(sql`insert into users (name, email, email_verified_at) values ('Autor', ${`autor-${randomUUID()}@example.test`}, now()) returning id`);
    expect(await failureOf(accountEmail({ createdByUserId: user.id }))).toBe('email_messages_account_author_chk');
  });

  it('request_key é único entre as mensagens de conta', async () => {
    const requestKey = `conta/${randomUUID()}`;
    expect(await failureOf(accountEmail({ requestKey }))).toBeNull();
    expect(await failureOf(accountEmail({ requestKey }))).toBe('email_messages_account_request_uq');
  });

  it('com sensitive_ref, só payload cifrado; sem as duas fontes juntas', async () => {
    const sensitive = { sensitiveRef: `password-reset:${randomUUID()}`, textBody: null, htmlBody: null, purpose: 'PASSWORD_RESET' };
    expect(await failureOf(accountEmail({ ...sensitive, textBody: 'segredo' }))).toBe('email_messages_content_chk');
    expect(await failureOf(accountEmail({ ...sensitive, encryptedPayload: 'iv.tag.dados', encryptionKeyId: 'v1' }))).toBeNull();
    expect(await failureOf(accountEmail({ ...sensitive, sendStatus: 'ACCEPTED', providerEmailId: randomUUID(), acceptedAt: new Date() }))).toBeNull();
    expect(await regclass('public.email_messages_account_created_idx')).toBe('email_messages_account_created_idx');
  });

  it('password_reset_tokens: no máximo um token ativo por usuário', async () => {
    const [user] = await env.db.execute<{ id: string }>(sql`insert into users (name, email, email_verified_at) values ('Redefinição', ${`reset-${randomUUID()}@example.test`}, now()) returning id`);
    const token = () => ({ userId: user.id, tokenHash: randomUUID().replace(/-/g, '').padEnd(64, '0'), expiresAt: new Date(Date.now() + 1_800_000) });
    const [first] = await env.db.insert(s.passwordResetTokens).values(token()).returning();
    expect(await failureOf(env.db.insert(s.passwordResetTokens).values(token()))).toBe('password_reset_tokens_active_user_uq');
    await env.db.update(s.passwordResetTokens).set({ supersededAt: new Date() }).where(sql`${s.passwordResetTokens.id} = ${first.id}`);
    expect(await failureOf(env.db.insert(s.passwordResetTokens).values(token()))).toBeNull();
    expect(await failureOf(env.db.insert(s.passwordResetTokens).values({ ...token(), tokenHash: first.tokenHash, consumedAt: new Date() })))
      .toBe('password_reset_tokens_token_hash_uq');
  });
});

/** Código de erro do Postgres, também quando o Drizzle embrulha o erro em `cause`. */
const pgCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  return 'cause' in error ? pgCode(error.cause) : undefined;
};
const signupRow = (overrides: Partial<typeof s.signupRequests.$inferInsert> = {}) => env.db.insert(s.signupRequests).values({
  emailNormalized: `cadastro-${randomUUID()}@example.test`, name: 'Pessoa', passwordHash: 'scrypt:teste', codeHash: '0'.repeat(64),
  ticketHash: hashOpaqueToken('comprovante-de-teste'), expiresAt: new Date(Date.now() + 900_000), ...overrides,
});

describe('E5: cadastro pendente e e-mail verificado (Spec Endurecimento E5.1)', () => {
  it('users.email_verified_at é NOT NULL', async () => {
    expect((await columns('users')).find((c) => c.column_name === 'email_verified_at')).toMatchObject({ is_nullable: 'NO' });
    const failure = await env.db.execute(sql`insert into users (name, email) values ('Sem verificação', ${`sem-${randomUUID()}@example.test`})`)
      .then(() => null, (error: unknown) => pgCode(error));
    expect(failure).toBe('23502');
  });

  it('signup_requests: e-mail normalizado, nome aparado e não vazio, versão positiva, tentativas de 0 a 5', async () => {
    expect((await columns('signup_requests')).find((c) => c.column_name === 'ticket_hash')).toMatchObject({ is_nullable: 'NO' });
    expect(await failureOf(signupRow({ emailNormalized: 'Maiuscula@Example.test' }))).toBe('signup_requests_email_normalized_chk');
    expect(await failureOf(signupRow({ name: '' }))).toBe('signup_requests_name_nonblank_chk');
    expect(await failureOf(signupRow({ name: ' Pessoa' }))).toBe('signup_requests_name_trimmed_chk');
    expect(await failureOf(signupRow({ codeVersion: 0 }))).toBe('signup_requests_code_version_chk');
    expect(await failureOf(signupRow({ attempts: 6 }))).toBe('signup_requests_attempts_chk');
    expect(await failureOf(signupRow({ attempts: 5 }))).toBeNull();
  });

  it('uma pendência ativa por e-mail; a consumida libera o e-mail', async () => {
    const email = `cadastro-${randomUUID()}@example.test`;
    expect(await failureOf(signupRow({ emailNormalized: email }))).toBeNull();
    expect(await failureOf(signupRow({ emailNormalized: email }))).toBe('signup_requests_active_email_uq');
    await env.db.update(s.signupRequests).set({ consumedAt: new Date(), passwordHash: null }).where(sql`${s.signupRequests.emailNormalized} = ${email}`);
    expect(await failureOf(signupRow({ emailNormalized: email }))).toBeNull();
  });

  it('o hash da senha existe só enquanto a pendência está ativa', async () => {
    expect(await failureOf(signupRow({ passwordHash: null }))).toBe('signup_requests_password_chk');
    expect(await failureOf(signupRow({ consumedAt: new Date() }))).toBe('signup_requests_password_chk');
    expect(await failureOf(signupRow({ consumedAt: new Date(), passwordHash: null }))).toBeNull();
    expect(await regclass('public.signup_requests_expires_idx')).toBe('signup_requests_expires_idx');
  });
});

describe('E5: backfill de email_verified_at na 0079', () => {
  // O journal começa em 0: antes da 0079 existem 79 migrações (0000 a 0078).
  const migrationsBefore = 79;
  let legacy: Awaited<ReturnType<typeof createTestDatabase>>;
  let unverifiedId: string;
  let verifiedId: string;

  beforeAll(async () => {
    legacy = await createTestDatabase('signup_backfill');
    await legacy.migrate(migrationsBefore);
    [{ id: unverifiedId }] = await legacy.db.execute<{ id: string }>(sql`insert into users (name, email) values ('Antiga', ${`antiga-${randomUUID()}@example.test`}) returning id`);
    [{ id: verifiedId }] = await legacy.db.execute<{ id: string }>(sql`insert into users (name, email, email_verified_at) values ('Verificada', ${`verificada-${randomUUID()}@example.test`}, '2020-01-02T03:04:05Z') returning id`);
    await legacy.migrate(1);
  }, 90_000);
  afterAll(async () => { await legacy?.drop(); });

  it('preenche com created_at quem não tinha e mantém quem já tinha', async () => {
    const rows = await legacy.db.execute<{ id: string; backfilled: boolean; kept: boolean }>(sql`
      select id, email_verified_at = created_at as backfilled, email_verified_at = '2020-01-02T03:04:05Z'::timestamptz as kept
      from users where id in (${unverifiedId}, ${verifiedId})`);
    expect(rows.find((row) => row.id === unverifiedId)).toMatchObject({ backfilled: true });
    expect(rows.find((row) => row.id === verifiedId)).toMatchObject({ kept: true });
  });
});
