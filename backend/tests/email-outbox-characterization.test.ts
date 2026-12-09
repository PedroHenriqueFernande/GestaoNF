import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { emailErrorCode } from '../src/emails/emails.service.js';
import { EmailProviderError } from '../src/emails/resend-provider.service.js';
import { ACCOUNTANT, emailStack } from './accountant-xml-fixtures.js';
import { createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

/** Plan Endurecimento E4.T1: comportamento da outbox antes dos e-mails de conta. Verde antes e depois da E4. */
let env: Awaited<ReturnType<typeof createTestDatabase>>;
type Stack = ReturnType<typeof emailStack>;

beforeAll(async () => {
  // EmailPayloadService e webOrigin() leem o ambiente na construção ou na chamada.
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 5).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'caracterizacao');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  env = await createTestDatabase('email_outbox_char');
  await env.migrate();
}, 90_000);
afterAll(async () => { await env?.drop(); vi.unstubAllEnvs(); });

const message = { to: ACCOUNTANT, subject: 'Assunto de teste', message: 'Corpo de teste.' };
const rowOf = async (id: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, id)))[0];

/** Deixa só a mensagem `id` na fila e libera o intervalo mínimo de 1 s do despachante. */
async function dispatchOnly(stack: Stack, id: string) {
  await env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null })
    .where(and(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']), ne(s.emailMessages.id, id)));
  await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
  await stack.dispatcher.dispatchOne();
  return rowOf(id);
}

async function seedInvitation(world: Awaited<ReturnType<typeof seedCompany>>) {
  const email = `delivered+${randomUUID().slice(0, 8)}@resend.dev`;
  const token = randomBytes(32).toString('base64url');
  const [invite] = await env.db.insert(s.userInvitations).values({
    accountId: world.accountId, invitedName: 'Convidada', emailNormalized: email, createdByUserId: world.ownerId,
    tokenHash: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 86_400_000),
  }).returning();
  await env.db.insert(s.userInvitationCompanies).values({ invitationId: invite.id, accountId: world.accountId, companyId: world.companyId });
  return { invite, token, email };
}

async function enqueueInvitation(stack: Stack, world: Awaited<ReturnType<typeof seedCompany>>) {
  const { invite, token, email } = await seedInvitation(world);
  const queued = await env.db.transaction((tx) => stack.emails.enqueueInvitationInTx(tx, { companyId: world.companyId, userId: world.ownerId },
    { id: invite.id, version: invite.version, email, name: 'Convidada', accountName: 'Conta', companies: ['Empresa de teste'] }, token));
  return { invite, queued };
}

describe('outbox de empresa (caracterização)', () => {
  it('enfileira, despacha com o transporte substituído e chega a ACCEPTED', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const queued = await stack.emails.enqueue({ companyId: world.companyId, userId: world.ownerId }, message, `char/${randomUUID()}`, 'MESSAGE');
    expect(queued).toMatchObject({ companyId: world.companyId, purpose: 'MESSAGE', to: ACCOUNTANT, sendStatus: 'QUEUED' });
    const row = await dispatchOnly(stack, queued.id);
    expect(row.sendStatus).toBe('ACCEPTED');
    expect(row.providerEmailId).toBe(await stack.send.mock.results[0].value);
    expect(stack.send).toHaveBeenCalledTimes(1);
    expect(stack.send.mock.calls[0][1]).toBe(`gestaonf-email/${queued.id}`);
    expect(stack.send.mock.calls[0][0]).toMatchObject({ from: stack.config.from, to: ACCOUNTANT, subject: message.subject });
  });

  it('chave repetida: mesmo conteúdo devolve a mesma mensagem; conteúdo diferente dá EMAIL_KEY_REUSED', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const ctx = { companyId: world.companyId, userId: world.ownerId };
    const key = `char-key/${randomUUID()}`;
    const first = await stack.emails.enqueue(ctx, message, key, 'MESSAGE');
    const again = await stack.emails.enqueue(ctx, message, key, 'MESSAGE');
    expect(again.id).toBe(first.id);
    const reused = await stack.emails.enqueue(ctx, { ...message, subject: 'Outro assunto' }, key, 'MESSAGE').catch((error: unknown) => error);
    expect(emailErrorCode(reused)).toBe('EMAIL_KEY_REUSED');
  });

  it('limite diário por empresa dá 429 EMAIL_DAILY_LIMIT', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db, { EMAIL_COMPANY_DAILY_LIMIT: '2' });
    const ctx = { companyId: world.companyId, userId: world.ownerId };
    await stack.emails.enqueue(ctx, message, `char-limit/${randomUUID()}`, 'MESSAGE');
    await stack.emails.enqueue(ctx, message, `char-limit/${randomUUID()}`, 'MESSAGE');
    await expect(stack.emails.enqueue(ctx, message, `char-limit/${randomUUID()}`, 'MESSAGE'))
      .rejects.toMatchObject({ status: 429, response: { code: 'EMAIL_DAILY_LIMIT' } });
  });

  it('modo teste recusa destinatário externo com EMAIL_RECIPIENT_NOT_ALLOWED', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    await expect(stack.emails.enqueue({ companyId: world.companyId, userId: world.ownerId }, { ...message, to: 'externo@example.test' }, `char-test/${randomUUID()}`, 'MESSAGE'))
      .rejects.toMatchObject({ status: 400, response: { code: 'EMAIL_RECIPIENT_NOT_ALLOWED' } });
  });

  it('autor sem vínculo ativo: FAILED com company_access_revoked, sem envio', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const queued = await stack.emails.enqueue({ companyId: world.companyId, userId: world.ownerId }, message, `char-member/${randomUUID()}`, 'ACCOUNTANT_XML');
    await env.db.update(s.companyUsers).set({ status: 'INACTIVE' })
      .where(and(eq(s.companyUsers.companyId, world.companyId), eq(s.companyUsers.userId, world.ownerId)));
    const row = await dispatchOnly(stack, queued.id);
    expect(row).toMatchObject({ sendStatus: 'FAILED', lastErrorCode: 'company_access_revoked' });
    expect(stack.send).not.toHaveBeenCalled();
  });

  it('falha transitória do provedor vai para RETRYING', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const queued = await stack.emails.enqueue({ companyId: world.companyId, userId: world.ownerId }, message, `char-retry/${randomUUID()}`, 'MESSAGE');
    stack.send.mockRejectedValueOnce(new EmailProviderError('rate_limit_exceeded', true, false, 1000));
    const row = await dispatchOnly(stack, queued.id);
    expect(row).toMatchObject({ sendStatus: 'RETRYING', lastErrorCode: 'rate_limit_exceeded', attempts: 1 });
  });
});

describe('outbox de convite (caracterização)', () => {
  it('payload cifrado, sem texto puro; limpo ao chegar em ACCEPTED', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const { invite, queued } = await enqueueInvitation(stack, world);
    const before = await rowOf(queued.id);
    expect(before).toMatchObject({ invitationId: invite.id, invitationVersion: 1, textBody: null, htmlBody: null });
    expect(before.encryptedPayload).not.toBeNull();
    const row = await dispatchOnly(stack, queued.id);
    expect(row).toMatchObject({ sendStatus: 'ACCEPTED', encryptedPayload: null, encryptionKeyId: null });
    expect(stack.send.mock.calls[0][0].html).toContain('Aceitar convite');
  });

  it('convite revogado: CANCELED sem envio e payload apagado', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const { invite, queued } = await enqueueInvitation(stack, world);
    await env.db.update(s.userInvitations).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(s.userInvitations.id, invite.id));
    const row = await dispatchOnly(stack, queued.id);
    expect(row).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });

  it('convite com versão trocada: CANCELED sem envio', async () => {
    const world = await seedCompany(env.db);
    const stack = emailStack(env.db);
    const { invite, queued } = await enqueueInvitation(stack, world);
    await env.db.update(s.userInvitations).set({ version: 2 }).where(eq(s.userInvitations.id, invite.id));
    const row = await dispatchOnly(stack, queued.id);
    expect(row).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  });
});
