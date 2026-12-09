import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { UsersModule } from '../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { seedInvitation, stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion, nextIp } from './helpers/auth-test-kit.js';

/** Plan Endurecimento E5.T1 (Spec E5.7 e seção 6): garantias do aceite de convite. Verde antes e depois da E5. */
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
const PASSWORD = 'senha-do-convite-123';
const VERIFIED_AT = new Date('2020-01-02T03:04:05.000Z');

beforeAll(async () => {
  stubInvitationEmailEnv();
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createTestDatabase('invite_accept');
  await env.migrate();
  app = await createHttpApp(env.db, UsersModule);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

const post = (url: string, payload: object, headers: Record<string, string> = {}) => app.inject({
  method: 'POST', url, headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers }, payload,
});
const newEmail = () => `convidado-${randomUUID()}@example.test`;
const usersWith = (email: string) => env.db.select().from(s.users).where(eq(s.users.email, email));
const invitationRow = async (id: string) => (await env.db.select().from(s.userInvitations).where(eq(s.userInvitations.id, id)))[0];

/** Convite pendente para `email`, numa empresa própria, com token conhecido (o seed grava um hash aleatório). */
async function invite(email: string) {
  const seed = await seedCompany(env.db);
  const token = randomBytes(32).toString('base64url');
  const row = await seedInvitation(env.db, seed, { name: 'Pessoa convidada', email, companyIds: [seed.companyId] });
  await env.db.update(s.userInvitations).set({ tokenHash: createHash('sha256').update(token).digest('hex') }).where(eq(s.userInvitations.id, row.id));
  return { seed, token, invitationId: row.id };
}

describe('aceite de convite (caracterização, Spec Endurecimento E5.7)', () => {
  it('preview não grava nada: nem usuário, nem email_verified_at, nem o convite', async () => {
    const email = newEmail();
    const { token, invitationId } = await invite(email);
    const before = await invitationRow(invitationId);
    const response = await post('/user-invitations/preview', { token });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ nextStep: 'DEFINE_PASSWORD' });
    expect(await usersWith(email)).toHaveLength(0);
    expect(await invitationRow(invitationId)).toEqual(before);

    const existingEmail = newEmail();
    const [person] = await env.db.insert(s.users).values({ name: 'Pessoa existente', email: existingEmail, emailVerifiedAt: VERIFIED_AT }).returning();
    const other = await invite(existingEmail);
    const preview = await post('/user-invitations/preview', { token: other.token });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ nextStep: 'LOGIN' });
    const [after] = await usersWith(existingEmail);
    expect(after.emailVerifiedAt).toEqual(VERIFIED_AT);
    expect(after.updatedAt).toEqual(person.updatedAt);
  });

  it('acceptNew grava email_verified_at e conclui o convite', async () => {
    const email = newEmail();
    const { token, invitationId } = await invite(email);
    const startedAt = Date.now();
    const response = await post('/user-invitations/accept-new', { token, password: PASSWORD, passwordConfirmation: PASSWORD, client: 'mobile' });
    expect(response.statusCode).toBe(201);
    const [user] = await usersWith(email);
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user.emailVerifiedAt!.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
    expect(await invitationRow(invitationId)).toMatchObject({ status: 'ACCEPTED', acceptedByUserId: user.id });
  });

  it('acceptExisting com a conta de outro e-mail: 403 INVITATION_EMAIL_MISMATCH e o convite segue pendente', async () => {
    const { seed, token, invitationId } = await invite(newEmail());
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const response = await post('/user-invitations/accept-existing', { token }, { authorization: `Bearer ${accessToken}` });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'INVITATION_EMAIL_MISMATCH', message: 'Use a conta do e-mail convidado' });
    expect((await invitationRow(invitationId)).status).toBe('PENDING');
  });

  it('acceptNew com e-mail já cadastrado: 409 LOGIN_REQUIRED, sem credencial nova', async () => {
    const email = newEmail();
    const [person] = await env.db.insert(s.users).values({ name: 'Pessoa existente', email, emailVerifiedAt: VERIFIED_AT }).returning();
    const { token, invitationId } = await invite(email);
    const response = await post('/user-invitations/accept-new', { token, password: PASSWORD, passwordConfirmation: PASSWORD, client: 'mobile' });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'LOGIN_REQUIRED' });
    expect(await env.db.select().from(s.userCredentials).where(eq(s.userCredentials.userId, person.id))).toHaveLength(0);
    expect((await invitationRow(invitationId)).status).toBe('PENDING');
  });
});
