// backend/tests/rls/links-owner.test.ts
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { hashOpaqueToken } from '../../src/common/opaque-token.js';
import { AccountsService } from '../../src/accounts/accounts.service.js';
import { UsersModule } from '../../src/users/users.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { createHttpApp, createTestDatabase, seedCompany } from '../helpers/crm-test-env.js';
import { seedInvitation, stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { asUser } from './context-kit.js';
import { seedLinks, type LinksMatrix } from './links-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let m: LinksMatrix;

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('rls_links_owner');
  await env.migrate();
  m = await seedLinks(env.db);
  app = await createHttpApp(env.db, UsersModule);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function get(userId: string, accountId: string, path: string) {
  const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
  return app.inject({ method: 'GET', url: `/accounts/${accountId}${path}`, headers: { authorization: `Bearer ${accessToken}` } });
}

describe('R13 e R17: titular no contexto de contratação', () => {
  it('lista membros das empresas ativas e inativas da contratação', async () => {
    const response = await get(m.ownerA, m.accountA, '/users');
    expect(response.statusCode).toBe(200);
    const ids = (response.json().items as { id: string; type: string }[]).filter((i) => i.type === 'MEMBER').map((i) => i.id).sort();
    expect(ids).toEqual([m.ownerA, m.u, m.v].sort());
  });
  it('lotação inclui a empresa inativa (R17)', async () => {
    const response = await get(m.ownerA, m.accountA, '/users/capacity');
    expect(response.statusCode).toBe(200);
    const rows = response.json() as { companyId: string; status: string }[];
    expect(rows.map((r) => r.companyId).sort()).toEqual([m.a1, m.a2].sort());
    expect(rows.find((r) => r.companyId === m.a2)?.status).toBe('INACTIVE');
  });
});

describe('R14 e T-L9: 403 para membro, 404 para quem não pertence', () => {
  it('membro ativo e membro só de empresa inativa recebem 403', async () => {
    expect((await get(m.u, m.accountA, '/users')).statusCode).toBe(403);
    expect((await get(m.v, m.accountA, '/users')).statusCode).toBe(403);
  });
  it('ex-membro (vínculo inativo) recebe 403, como hoje', async () => {
    const [x] = await env.db.insert(s.users).values({ name: 'Ex', email: `${randomUUID()}@example.test`, emailVerifiedAt: new Date() }).returning({ id: s.users.id });
    await env.db.insert(s.companyUsers).values({ companyId: m.a1, userId: x.id, role: 'COLLABORATOR', status: 'INACTIVE' });
    expect((await get(x.id, m.accountA, '/users')).statusCode).toBe(403);
  });
  it('quem não pertence recebe 404', async () => {
    const stranger = await seedCompany(env.db, 'Estranha');
    expect((await get(stranger.ownerId, m.accountA, '/users')).statusCode).toBe(404);
    expect((await get(stranger.ownerId, m.accountA, '/users/capacity')).statusCode).toBe(404);
  });
});

/** Convite pendente de `owner` para `email`, com token conhecido. */
async function inviteWithToken(owner: { accountId: string; ownerId: string }, email: string, companyIds: string[]) {
  const token = randomBytes(32).toString('base64url');
  const row = await seedInvitation(env.db, owner, { name: 'Convidado', email, companyIds });
  await env.db.update(s.userInvitations).set({ tokenHash: hashOpaqueToken(token) }).where(eq(s.userInvitations.id, row.id));
  return { token, invitationId: row.id };
}
const emailOf = async (userId: string) => (await env.db.select({ email: s.users.email }).from(s.users).where(eq(s.users.id, userId)))[0].email;
const withPassword = (userId: string) => env.db.insert(s.userCredentials).values({ userId, passwordHash: 'teste-sem-login' }).onConflictDoNothing();

describe('R16: aceite pelo resolvedor DEFINER e contexto de contratação', () => {
  it('prévia pública mostra a contratação e as empresas', async () => {
    const c = await seedCompany(env.db, 'Empresa C1');
    const { token } = await inviteWithToken(c, `novo-${randomUUID()}@example.test`, [c.companyId]);
    const response = await app.inject({ method: 'POST', url: '/user-invitations/preview', payload: { token } });
    expect(response.statusCode).toBe(200);
    expect(response.json().companies).toEqual([{ id: c.companyId, tradeName: 'Empresa C1' }]);
  });
  it('token desconhecido: 410', async () => {
    const response = await app.inject({ method: 'POST', url: '/user-invitations/preview', payload: { token: randomBytes(32).toString('base64url') } });
    expect(response.statusCode).toBe(410);
  });
  it('T-L10 (:324): aceite de quem já tem linha em account_members da contratação atualiza sem erro', async () => {
    const c = await seedCompany(env.db, 'Empresa C2');
    await env.db.insert(s.accountMembers).values({ accountId: c.accountId, userId: m.u, roleLabel: 'MANAGER', permissions: [] });
    await withPassword(m.u);
    const { token } = await inviteWithToken(c, await emailOf(m.u), [c.companyId]);
    const users = app.get(UsersService);
    await expect(asUser(m.u, () => users.acceptExisting(token, m.u))).resolves.toMatchObject({ accepted: true });
    const [link] = await env.db.select().from(s.companyUsers).where(eq(s.companyUsers.companyId, c.companyId));
    expect(link).toBeDefined();
    expect((await env.db.select().from(s.companyUsers).where(eq(s.companyUsers.userId, m.u))).map((r) => r.companyId)).toContain(c.companyId);
  });
});

describe('R18 e R19: tarefas internas por contratação', () => {
  it('expireDue expira o convite vencido sob o contexto de job da contratação', async () => {
    const c = await seedCompany(env.db, 'Empresa C3');
    const invite = await seedInvitation(env.db, c, { name: 'Vencido', email: `v-${randomUUID()}@example.test`, companyIds: [c.companyId], expiresAt: new Date(Date.now() - 60_000) });
    await app.get(UsersService).expireDue();
    expect((await env.db.select({ status: s.userInvitations.status }).from(s.userInvitations).where(eq(s.userInvitations.id, invite.id)))[0].status).toBe('EXPIRED');
  });
  it('applySubscription atualiza assinatura e contratação sob o contexto de job', async () => {
    const c = await seedCompany(env.db, 'Empresa C4');
    const result = await app.get(AccountsService).applySubscription(c.accountId, 1, `evento-${randomUUID()}`,
      { status: 'ACTIVE', source: 'MANUAL', additionalUsersPerCompany: 2, currentPeriodEndsAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(result).toMatchObject({ accountId: c.accountId, status: 'ACTIVE' });
  });
});
