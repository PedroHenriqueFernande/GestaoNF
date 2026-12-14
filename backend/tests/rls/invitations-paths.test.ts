// backend/tests/rls/invitations-paths.test.ts
// Spec RLS 02: T-C5 (M1), T-C6 (M2) e T-C7 (M3), rodando como gestaonf_app.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { AccountsService } from '../../src/accounts/accounts.service.js';
import { CompaniesService } from '../../src/companies/companies.service.js';
import type { DatabaseService } from '../../src/database/database.module.js';
import { InvitationExpiryCandidates } from '../../src/users/invitation-expiry-candidates.js';
import { UsersModule } from '../../src/users/users.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { AUTH_TEST_SECRET } from '../helpers/auth-test-kit.js';
import { appDatabaseOf, createContext, createTestDatabase, type TestDb } from '../helpers/crm-test-env.js';
import { ACCOUNTANT, emailStack } from '../accountant-xml-fixtures.js';
import { makeCnpj } from '../helpers/billing-seed.js';
import { asUser } from './context-kit.js';
import { seedInvitation as seedAccountInvitation, seedInvitations, type InvitationsMatrix } from './invitations-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let ctx: Awaited<ReturnType<typeof createContext>>;
let database: DatabaseService;
let m: InvitationsMatrix;

beforeAll(async () => {
  // Mesmos stubs do beforeAll de links-entrypoints.test.ts (Plan 01).
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 5).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'rls-invitations');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  env = await createTestDatabase('rls_invitations_paths');
  await env.migrate();
  m = await seedInvitations(env.db);
  ctx = await createContext(env.db, UsersModule);
  database = appDatabaseOf(env.db);
}, 90_000);
afterAll(async () => { await ctx?.close(); await env?.drop(); vi.unstubAllEnvs(); });

const eventsOf = async (accountId: string) =>
  (await env.db.select({ type: s.userManagementEvents.eventType }).from(s.userManagementEvents).where(eq(s.userManagementEvents.accountId, accountId))).map((e) => e.type);
async function newUser() {
  const [user] = await env.db.insert(s.users).values({ name: 'Novo titular', email: `t-${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning({ id: s.users.id });
  return user.id;
}

type Stack = ReturnType<typeof emailStack>;
const appStack = () => emailStack(database.db as unknown as TestDb);
const mailOf = async (id: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, id)))[0];
/** Deixa só a mensagem `id` na fila (preparo como administrador) e despacha pelo pool app. */
async function dispatchOnly(stack: Stack, id: string) {
  await env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null })
    .where(and(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']), ne(s.emailMessages.id, id)));
  await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
  await stack.dispatcher.dispatchOne();
  return mailOf(id);
}
/** E-mail de convite enfileirado como o users.service.ts:205 (enqueueInvitationInTx) faz: company_id = uma empresa do convite, autor = quem convidou. */
function enqueueFor(accountId: string, companyId: string, authorId: string, invitationId: string, version = 1) {
  const email = `delivered+${randomUUID().slice(0, 8)}@resend.dev`, token = randomBytes(32).toString('base64url');
  return env.db.transaction((tx) => emailStack(env.db).emails.enqueueInvitationInTx(tx, { companyId, userId: authorId },
    { id: invitationId, version, email, name: 'Convidada', accountName: `Conta ${accountId.slice(0, 4)}`, companies: ['Empresa'] }, token));
}

describe('T-C5: evento da criação de contratação (M1, R6)', () => {
  // Mesmo contexto que o guard monta para rotas sem empresa (POST /accounts): só usuário, sem contratação.
  it('AccountsService.create grava a contratação e o evento no contexto só de usuário', async () => {
    const userId = await newUser();
    const account = await asUser(userId, () => ctx.get(AccountsService).create(userId, 'Nova', `k-${randomUUID()}`));
    expect(await eventsOf(account.id)).toEqual([expect.stringMatching(/^(LOCAL_ACCOUNT_ACTIVATED|ACCOUNT_CREATED)$/)]);
  });
  // Depois da cobrança (6b7cbe2): com BILLING_ENABLED desligado e sem accountId, o passo 1 é defaultPlansAccount (accounts.service.ts:47-59).
  // Ele cria a contratação padrão e grava ACCOUNT_CREATED (:56) no contexto só de usuário. Sem vaga, a empresa nasce EXEMPT e exige CNPJ.
  it('criação de empresa sem contratação: defaultPlansAccount grava o evento', async () => {
    vi.stubEnv('BILLING_ENABLED', 'false');
    const userId = await newUser();
    const companies = new CompaniesService(database, new AccountsService(database));
    await asUser(userId, () => companies.create(userId, { tradeName: 'Primeira', taxId: makeCnpj(921) }));
    const [account] = await env.db.select({ id: s.accounts.id }).from(s.accounts).where(eq(s.accounts.ownerUserId, userId));
    expect(await eventsOf(account.id)).toEqual(['ACCOUNT_CREATED']);
  });
  it('applySubscription grava evento e comando (primeiro ramo: job com contratação)', async () => {
    await ctx.get(AccountsService).applySubscription(m.accountB, 1, `evento-${randomUUID()}`,
      { status: 'ACTIVE', source: 'MANUAL', additionalUsersPerCompany: 3, currentPeriodEndsAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(await eventsOf(m.accountB)).toContain('SUBSCRIPTION_UPDATED');
    const commands = await env.db.select().from(s.userManagementCommands).where(and(eq(s.userManagementCommands.accountId, m.accountB), eq(s.userManagementCommands.operation, 'SUBSCRIPTION')));
    expect(commands.length).toBeGreaterThan(0);
  });
});

describe('T-C6: expiração (M2, R7)', () => {
  const expire = (id: string) => env.db.update(s.userInvitations).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(s.userInvitations.id, id));
  const statusOf = async (id: string) => (await env.db.select({ status: s.userInvitations.status }).from(s.userInvitations).where(eq(s.userInvitations.id, id)))[0].status;
  const newInvite = (accountId: string, author: string, companyId: string) => seedAccountInvitation(env.db, accountId, author, [companyId], `exp-${randomUUID()}@example.test`);

  it('dueAccounts roda no system: sem contexto, enxerga as duas contratações', async () => {
    const a = await newInvite(m.accountA, m.ownerA, m.a1), b = await newInvite(m.accountB, m.u, m.b1);
    await expire(a.id); await expire(b.id);
    expect(await ctx.get(InvitationExpiryCandidates).dueAccounts()).toEqual(expect.arrayContaining([m.accountA, m.accountB]));
  });
  it('cada contratação na própria transação: só os vencidos dela mudam; e-mail cancelado e evento gravado', async () => {
    const a = await newInvite(m.accountA, m.ownerA, m.a1), b = await newInvite(m.accountB, m.u, m.b1), live = await newInvite(m.accountA, m.ownerA, m.a1);
    const mail = await enqueueFor(m.accountA, m.a1, m.ownerA, a.id);
    await expire(a.id); await expire(b.id);
    const candidates = ctx.get(InvitationExpiryCandidates);
    vi.spyOn(candidates, 'dueAccounts').mockResolvedValueOnce([m.accountA]);
    await ctx.get(UsersService).expireDue();
    expect(await statusOf(a.id)).toBe('EXPIRED');
    expect(await statusOf(b.id)).toBe('PENDING'); // vencido de outra contratação: a transação de A não o alcança
    expect(await statusOf(live.id)).toBe('PENDING');
    expect((await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, mail.id)))[0].sendStatus).toBe('CANCELED');
    expect(await eventsOf(m.accountA)).toContain('INVITATION_EXPIRED');
    await ctx.get(UsersService).expireDue();
    expect(await statusOf(b.id)).toBe('EXPIRED');
  });
});

describe('T-C7: despacho de convite (M3, R8)', () => {
  const inviteA = () => seedAccountInvitation(env.db, m.accountA, m.ownerA, [m.a1], `d-${randomUUID()}@example.test`);
  async function expectCanceled(mailId: string) {
    const stack = appStack();
    expect(await dispatchOnly(stack, mailId)).toMatchObject({ sendStatus: 'CANCELED', encryptedPayload: null });
    expect(stack.send).not.toHaveBeenCalled();
  }

  it('convite válido: ACCEPTED', async () => {
    const invite = await inviteA();
    expect(await dispatchOnly(appStack(), (await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id)).id)).toMatchObject({ sendStatus: 'ACCEPTED' });
  });
  it('convite revogado: CANCELED sem envio', async () => {
    const invite = await inviteA(), mail = await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id);
    await env.db.update(s.userInvitations).set({ status: 'REVOKED', revokedAt: new Date() }).where(eq(s.userInvitations.id, invite.id));
    await expectCanceled(mail.id);
  });
  it('versão trocada: CANCELED sem envio', async () => {
    const invite = await inviteA(), mail = await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id);
    await env.db.update(s.userInvitations).set({ version: 2 }).where(eq(s.userInvitations.id, invite.id));
    await expectCanceled(mail.id);
  });
  it('convite vencido: CANCELED sem envio', async () => {
    const invite = await inviteA(), mail = await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id);
    await env.db.update(s.userInvitations).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(s.userInvitations.id, invite.id));
    await expectCanceled(mail.id);
  });
  it('empresa alvo inativa: CANCELED sem envio', async () => {
    const invite = await seedAccountInvitation(env.db, m.accountA, m.ownerA, [m.a1, m.a2], `d-${randomUUID()}@example.test`); // A2 é inativa na matriz
    await expectCanceled((await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id)).id);
  });
  it('convite de outra contratação na linha: invisível no contexto de A, CANCELED sem envio (falha fechada)', async () => {
    const invite = await inviteA(), mail = await enqueueFor(m.accountA, m.a1, m.ownerA, invite.id);
    await env.db.update(s.emailMessages).set({ invitationId: m.invB.id }).where(eq(s.emailMessages.id, mail.id));
    await expectCanceled(mail.id);
  });
  it('mensagem que não é convite: sem mudança (ACCEPTED)', async () => {
    const stack = appStack();
    const queued = await emailStack(env.db).emails.enqueue({ companyId: m.a1, userId: m.ownerA }, { to: ACCOUNTANT, subject: 'Assunto', message: 'Corpo.' }, `rls-inv/${randomUUID()}`, 'MESSAGE');
    expect(await dispatchOnly(stack, queued.id)).toMatchObject({ sendStatus: 'ACCEPTED' });
    expect(stack.send).toHaveBeenCalledTimes(1);
  });
});
