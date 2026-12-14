// backend/tests/rls/invitations-http.test.ts
// Spec RLS 02: T-C9 (limite por convite), T-C8 (entre contratações) e T-C10 (idempotência), por HTTP como gestaonf_app.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { INVITATION_COMPANY_LIMIT_CODE, MAX_COMPANIES_PER_USER, invitationCompanyLimitMessage } from '../../src/permissions/company-limit.js';
import { UsersModule } from '../../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany } from '../helpers/crm-test-env.js';
import { seedExemptPlan } from '../helpers/billing-seed.js';
import { stubInvitationEmailEnv } from '../helpers/users-test-kit.js';
import { issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { seedInvitation as seedAccountInvitation, seedInvitations, type InvitationsMatrix } from './invitations-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let m: InvitationsMatrix;

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('rls_invitations_http');
  await env.migrate();
  m = await seedInvitations(env.db);
  app = await createHttpApp(env.db, UsersModule);
}, 90_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function call(userId: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown, key: string = randomUUID()) {
  const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
  return app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': key } });
}
// Modo de teste do Resend: só destinatários delivered+<nome>@resend.dev são aceitos (users-test-kit).
/** Contratação com `n` empresas ativas, todas com o titular como OWNER (preparo como administrador, fora do limite por usuário). */
async function bigAccount(n: number) {
  const host = await seedCompany(env.db, 'Grande 1');
  const ids = [host.companyId];
  for (let i = 2; i <= n; i++) ids.push((await env.db.insert(s.companies).values({ accountId: host.accountId, tradeName: `Grande ${i}` }).returning({ id: s.companies.id }))[0].id);
  for (const companyId of ids.slice(1)) {
    await env.db.insert(s.companyUsers).values({ companyId, userId: host.ownerId, role: 'OWNER' });
    await seedExemptPlan(env.db, { accountId: host.accountId, companyId, ownerId: host.ownerId }); // Spec Planos 16: sem plano a empresa é inacessível
  }
  await env.db.update(s.accountSubscriptions).set({ additionalUsersPerCompany: 5 }).where(eq(s.accountSubscriptions.accountId, host.accountId));
  return { ...host, companyIds: ids.sort() };
}
const countWhere = async (email: string, key: string) => ({
  invitations: (await env.db.select().from(s.userInvitations).where(eq(s.userInvitations.emailNormalized, email))).length,
  commands: (await env.db.select().from(s.userManagementCommands).where(eq(s.userManagementCommands.requestKey, key))).length,
  emails: (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.toAddress, email))).length,
});
const limitBody = () => ({ code: INVITATION_COMPANY_LIMIT_CODE, limit: MAX_COMPANIES_PER_USER, message: invitationCompanyLimitMessage() });

describe('T-C9: limite de empresas por convite (R11 a R13)', () => {
  let big: Awaited<ReturnType<typeof bigAccount>>;
  beforeAll(async () => { big = await bigAccount(12); });
  const access = (version: number, companyIds: string[]) => ({ version, companyIds, roleLabel: 'COLLABORATOR', permissions: [] });

  it('criar com 11: 409 com código, limite e mensagem; nada gravado', async () => {
    const email = `delivered+onze-${randomUUID().slice(0, 8)}@resend.dev`, key = `k-${randomUUID()}`;
    const response = await call(big.ownerId, 'POST', `/accounts/${big.accountId}/user-invitations`, { name: 'Onze', email, companyIds: big.companyIds.slice(0, 11) }, key);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject(limitBody());
    expect(await countWhere(email, key)).toEqual({ invitations: 0, commands: 0, emails: 0 });
  });
  it('criar com 10: 202', async () => {
    const response = await call(big.ownerId, 'POST', `/accounts/${big.accountId}/user-invitations`, { name: 'Dez', email: `delivered+dez-${randomUUID().slice(0, 8)}@resend.dev`, companyIds: big.companyIds.slice(0, 10) });
    expect(response.statusCode).toBe(202);
  });
  it('pendente de 12: editar mantendo 12 dá 409; reduzir para 10 passa', async () => {
    const invite = await seedAccountInvitation(env.db, big.accountId, big.ownerId, big.companyIds, `delivered+doze-${randomUUID().slice(0, 8)}@resend.dev`);
    const keep = await call(big.ownerId, 'PATCH', `/accounts/${big.accountId}/user-invitations/${invite.id}/access`, access(1, big.companyIds));
    expect(keep.statusCode).toBe(409);
    expect(keep.json()).toMatchObject(limitBody());
    const reduce = await call(big.ownerId, 'PATCH', `/accounts/${big.accountId}/user-invitations/${invite.id}/access`, access(1, big.companyIds.slice(0, 10)));
    expect(reduce.statusCode).toBe(200);
  });
  it('pendente de 12: reenviar passa (R13)', async () => {
    const invite = await seedAccountInvitation(env.db, big.accountId, big.ownerId, big.companyIds, `delivered+doze-r-${randomUUID().slice(0, 8)}@resend.dev`);
    const response = await call(big.ownerId, 'POST', `/accounts/${big.accountId}/user-invitations/${invite.id}/resend`, { version: 1 });
    expect(response.statusCode).toBe(202);
  });
  it('quem não é titular, com 11: 403 ou 404, nunca 409 (R12)', async () => {
    const response = await call(m.u, 'POST', `/accounts/${big.accountId}/user-invitations`, { name: 'Intruso', email: `delivered+i-${randomUUID().slice(0, 8)}@resend.dev`, companyIds: big.companyIds.slice(0, 11) });
    expect([403, 404]).toContain(response.statusCode);
  });
});

describe('T-C8: entre contratações', () => {
  const invitationIds = (body: { items: { id: string; type: string }[] }) => body.items.filter((i) => i.type === 'INVITATION').map((i) => i.id);

  it('cada titular lista só os convites da própria contratação', async () => {
    const a = await call(m.ownerA, 'GET', `/accounts/${m.accountA}/users`);
    expect(a.statusCode).toBe(200);
    expect(invitationIds(a.json())).toContain(m.invA.id);
    expect(invitationIds(a.json())).not.toContain(m.invB.id);
    const b = await call(m.u, 'GET', `/accounts/${m.accountB}/users`);
    expect(invitationIds(b.json())).toContain(m.invB.id);
    expect(invitationIds(b.json())).not.toContain(m.invA.id);
  });
  it('U (membro de A1, titular de B) e um estranho não chegam aos convites de A; nada é gravado', async () => {
    const stranger = await seedCompany(env.db, 'Estranha');
    const before = (await env.db.select().from(s.userManagementCommands).where(eq(s.userManagementCommands.accountId, m.accountA))).length;
    for (const userId of [m.u, stranger.ownerId]) {
      expect([403, 404]).toContain((await call(userId, 'GET', `/accounts/${m.accountA}/users`)).statusCode);
      expect([403, 404]).toContain((await call(userId, 'PATCH', `/accounts/${m.accountA}/user-invitations/${m.invA.id}/access`,
        { version: 1, companyIds: [m.a1], roleLabel: 'COLLABORATOR', permissions: [] })).statusCode);
      expect([403, 404]).toContain((await call(userId, 'POST', `/accounts/${m.accountA}/user-invitations/${m.invA.id}/revoke`, { version: 1 })).statusCode);
    }
    expect((await env.db.select().from(s.userManagementCommands).where(eq(s.userManagementCommands.accountId, m.accountA))).length).toBe(before);
    const [invA] = await env.db.select().from(s.userInvitations).where(eq(s.userInvitations.id, m.invA.id));
    expect(invA).toMatchObject({ status: 'PENDING', version: 1 });
  });
  it('a prévia pelo token de um convite de B mostra só empresas de B', async () => {
    const response = await app.inject({ method: 'POST', url: '/user-invitations/preview', payload: { token: m.invB.token } });
    expect(response.statusCode).toBe(200);
    const text = JSON.stringify(response.json());
    expect(text).toContain('Empresa B1');
    expect(text).not.toMatch(/Empresa A[12]/);
  });
});

describe('T-C10: idempotência sob RLS', () => {
  const body = () => ({ name: 'Idem', email: `delivered+idem-${randomUUID().slice(0, 8)}@resend.dev`, companyIds: [m.a1] });
  const rowsFor = async (email: string) => (await env.db.select().from(s.userInvitations).where(and(eq(s.userInvitations.accountId, m.accountA), eq(s.userInvitations.emailNormalized, email)))).length;

  it('mesma chave e mesmo corpo: mesmo resultado e uma linha', async () => {
    const payload = body(), key = `idem-${randomUUID()}`;
    const first = await call(m.ownerA, 'POST', `/accounts/${m.accountA}/user-invitations`, payload, key);
    const second = await call(m.ownerA, 'POST', `/accounts/${m.accountA}/user-invitations`, payload, key);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json().id).toBe(first.json().id);
    expect(await rowsFor(payload.email)).toBe(1);
  });
  it('mesma chave com corpo diferente: IDEMPOTENCY_CONFLICT', async () => {
    const key = `idem-${randomUUID()}`;
    expect((await call(m.ownerA, 'POST', `/accounts/${m.accountA}/user-invitations`, body(), key)).statusCode).toBe(202);
    const response = await call(m.ownerA, 'POST', `/accounts/${m.accountA}/user-invitations`, body(), key);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
  it('duas chamadas iguais em paralelo: as duas terminam com o mesmo convite e uma linha', async () => {
    const payload = body(), key = `idem-${randomUUID()}`;
    const [a, b] = await Promise.all([1, 2].map(() => call(m.ownerA, 'POST', `/accounts/${m.accountA}/user-invitations`, payload, key)));
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    expect(a.json().id).toBe(b.json().id);
    expect(await rowsFor(payload.email)).toBe(1);
  });
});
