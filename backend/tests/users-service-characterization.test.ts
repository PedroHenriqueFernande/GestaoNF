import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { UsersModule } from '../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { linkNero, seedInvitation, seedNeroBacklog, seedPerson, stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { seedExemptPlan } from './helpers/billing-seed.js';

/** T0 (Spec C1): comportamento das rotas de usuários do site. Verde antes e depois da refatoração de `command`. */
let db: TestDb;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let close: () => Promise<void>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let companyB: string;

beforeAll(async () => {
  stubInvitationEmailEnv();
  const database = await createTestDatabase('users_caracterizacao');
  db = database.db;
  await database.migrate();
  app = await createHttpApp(db, UsersModule);
  close = async () => { try { await app.close(); } finally { await database.drop(); } };
  seed = await seedCompany(db, 'Empresa A');
  const [b] = await db.insert(s.companies).values({ accountId: seed.accountId, tradeName: 'Empresa B' }).returning();
  companyB = b.id;
  await db.insert(s.companyUsers).values({ companyId: companyB, userId: seed.ownerId, role: 'OWNER' });
  await seedExemptPlan(db, { accountId: seed.accountId, companyId: companyB, ownerId: seed.ownerId });
}, 90_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await close?.();
});

type Owner = { accountId: string; ownerId: string };
async function http(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: object, options: { userId?: string; key?: string; owner?: Owner } = {}) {
  const owner = options.owner ?? seed;
  const { accessToken } = await issueTokensAtCurrentVersion(app, options.userId ?? owner.ownerId);
  return app.inject({ method, url: `/accounts/${owner.accountId}${path}`, payload,
    headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': options.key ?? randomUUID() } });
}
/** Contratação própria (empresas A e B, titular nas duas) para os casos que mudam o estado da conta ou dependem de vagas. */
async function freshAccount() {
  const fresh = await seedCompany(db, 'Empresa A');
  const [b] = await db.insert(s.companies).values({ accountId: fresh.accountId, tradeName: 'Empresa B' }).returning();
  await db.insert(s.companyUsers).values({ companyId: b.id, userId: fresh.ownerId, role: 'OWNER' });
  await seedExemptPlan(db, { accountId: fresh.accountId, companyId: b.id, ownerId: fresh.ownerId });
  return { ...fresh, companyA: fresh.companyId, companyB: b.id };
}
const invite = (name: string, email: string, companyIds = [seed.companyId], key?: string) =>
  http('POST', '/user-invitations', { name, email, companyIds }, { key });
const eventsOf = (filter: { invitationId?: string; targetUserId?: string }) => db.select().from(s.userManagementEvents)
  .where(filter.invitationId ? eq(s.userManagementEvents.invitationId, filter.invitationId) : eq(s.userManagementEvents.targetUserId, filter.targetUserId!))
  .orderBy(asc(s.userManagementEvents.createdAt));
const emailsOf = (invitationId: string) => db.select().from(s.emailMessages).where(eq(s.emailMessages.invitationId, invitationId)).orderBy(asc(s.emailMessages.createdAt));
const invitationRow = async (id: string) => (await db.select().from(s.userInvitations).where(eq(s.userInvitations.id, id)))[0];
async function memberVersion(email: string, owner: Owner = seed) {
  const list = await http('GET', `/users?search=${encodeURIComponent(email)}`, undefined, { owner });
  return (list.json().items as Array<{ type: string; email: string; version: string }>).find((item) => item.type === 'MEMBER' && item.email === email)!.version;
}
/** Status das pendências do Nero na ordem semeada por `seedNeroBacklog`. */
async function backlogStatus(backlog: Awaited<ReturnType<typeof seedNeroBacklog>>) {
  const inOrder = (rows: Array<{ id: string; status: string }>, ids: string[]) => ids.map((id) => rows.find((row) => row.id === id)!.status);
  return {
    requests: inOrder(await db.select().from(s.whatsappRequests).where(inArray(s.whatsappRequests.id, backlog.requests)), backlog.requests),
    challenges: inOrder(await db.select().from(s.whatsappLinkChallenges).where(inArray(s.whatsappLinkChallenges.id, backlog.challenges)), backlog.challenges),
    outbound: inOrder(await db.select().from(s.whatsappOutboundMessages).where(inArray(s.whatsappOutboundMessages.id, backlog.outbound)), backlog.outbound),
  };
}
const byId = (a: string, b: string) => (a < b ? -1 : 1);

describe('T0. convites pelo site', () => {
  it('criação, repetição idempotente e conflito de chave', async () => {
    const key = randomUUID();
    const created = await invite('Ana', 'delivered+ana@resend.dev', [seed.companyId], key);
    expect(created.statusCode).toBe(202);
    const body = created.json();
    expect(body).toMatchObject({ type: 'INVITATION', status: 'PENDING', version: 1, email: 'delivered+ana@resend.dev', companies: [{ id: seed.companyId, tradeName: 'Empresa A' }], delivery: { sendStatus: 'QUEUED' } });
    const replay = await invite('Ana', 'delivered+ana@resend.dev', [seed.companyId], key);
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual(body);
    const conflicting = await invite('Ana Maria', 'delivered+ana@resend.dev', [seed.companyId], key);
    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await emailsOf(body.id)).toHaveLength(1);
    const events = await eventsOf({ invitationId: body.id });
    expect(events.map((event) => event.eventType)).toEqual(['INVITATION_CREATED']);
    expect(events[0].companyId).toBeNull();
    expect(events[0].changes).not.toHaveProperty('source');
  });

  it('reenvio: 429 no cooldown; depois dele, novo link, versão 2 e e-mail anterior cancelado; versão errada é 409', async () => {
    const body = (await invite('Bia', 'delivered+bia@resend.dev')).json();
    const early = await http('POST', `/user-invitations/${body.id}/resend`, { version: 1 });
    expect(early.statusCode).toBe(429);
    expect(early.json()).toMatchObject({ message: 'Aguarde antes de reenviar o convite' });
    const tokenBefore = (await invitationRow(body.id)).tokenHash;
    await db.update(s.userInvitations).set({ lastSentAt: new Date(Date.now() - 120_000) }).where(eq(s.userInvitations.id, body.id));
    const resent = await http('POST', `/user-invitations/${body.id}/resend`, { version: 1 });
    expect(resent.statusCode).toBe(202);
    expect(resent.json()).toMatchObject({ version: 2, status: 'PENDING', delivery: { sendStatus: 'QUEUED' } });
    expect((await emailsOf(body.id)).map((email) => email.sendStatus)).toEqual(['CANCELED', 'QUEUED']);
    expect(await invitationRow(body.id)).toMatchObject({ version: 2, resendCount: 1 });
    expect((await invitationRow(body.id)).tokenHash).not.toBe(tokenBefore);
    const resentEvent = (await eventsOf({ invitationId: body.id })).find((event) => event.eventType === 'INVITATION_RESENT')!;
    expect(resentEvent.changes).toEqual({ version: 2, companyIds: [seed.companyId] });
    expect(resentEvent.companyId).toBeNull();
    const stale = await http('POST', `/user-invitations/${body.id}/resend`, { version: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('cancelamento: pendente vira REVOKED; repetir é no-op; aceito dá 409', async () => {
    const body = (await invite('Caio', 'delivered+caio@resend.dev')).json();
    const revoked = await http('POST', `/user-invitations/${body.id}/revoke`, { version: 1 });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ status: 'REVOKED' });
    expect((await emailsOf(body.id)).map((email) => email.sendStatus)).toEqual(['CANCELED']);
    const again = await http('POST', `/user-invitations/${body.id}/revoke`, { version: 1 });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'REVOKED' });
    expect((await eventsOf({ invitationId: body.id })).filter((event) => event.eventType === 'INVITATION_REVOKED')).toHaveLength(1);
    const accepted = await seedInvitation(db, seed, { name: 'Dora', email: 'dora@example.test', companyIds: [seed.companyId], status: 'ACCEPTED' });
    const refused = await http('POST', `/user-invitations/${accepted.id}/revoke`, { version: 1 });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'INVITATION_ALREADY_ACCEPTED' });
  });

  it('reenvio: limite de 5 por dia; com 4 ainda reenvia, com 5 dá 429 sem gravar', async () => {
    const owner = await freshAccount();
    const four = await seedInvitation(db, owner, { name: 'Quatro', email: 'delivered+quatro@resend.dev', companyIds: [owner.companyA], resendCount: 4 });
    const allowed = await http('POST', `/user-invitations/${four.id}/resend`, { version: 1 }, { owner });
    expect(allowed.statusCode).toBe(202);
    expect(await invitationRow(four.id)).toMatchObject({ version: 2, resendCount: 5 });
    const five = await seedInvitation(db, owner, { name: 'Cinco', email: 'delivered+cinco@resend.dev', companyIds: [owner.companyA], resendCount: 5 });
    const refused = await http('POST', `/user-invitations/${five.id}/resend`, { version: 1 }, { owner });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ message: 'Aguarde antes de reenviar o convite' });
    expect(await invitationRow(five.id)).toMatchObject({ version: 1, resendCount: 5 });
    expect(await emailsOf(five.id)).toHaveLength(0);
  });

  it('edição do convite: sem trocar empresas só muda o acesso; trocando, reemite respeitando o cooldown', async () => {
    const owner = await freshAccount();
    const body = (await http('POST', '/user-invitations', { name: 'Edu', email: 'delivered+edu@resend.dev', companyIds: [owner.companyA] }, { owner })).json();

    const accessOnly = await http('PATCH', `/user-invitations/${body.id}/access`, { version: 1, companyIds: [owner.companyA], roleLabel: 'MANAGER', permissions: ['nero.use'] }, { owner });
    expect(accessOnly.statusCode).toBe(200);
    expect(accessOnly.json()).toMatchObject({ version: 2, status: 'PENDING', roleLabel: 'MANAGER', permissions: ['nero.use'], companies: [{ id: owner.companyA }], delivery: { sendStatus: 'QUEUED' } });
    expect((await emailsOf(body.id)).map((email) => email.sendStatus)).toEqual(['QUEUED']);
    const accessEvent = (await eventsOf({ invitationId: body.id })).find((event) => event.eventType === 'INVITATION_ACCESS_CHANGED')!;
    expect(accessEvent.changes).toEqual({ version: 2, companyIds: { before: [owner.companyA], after: [owner.companyA] },
      roleLabel: { before: 'COLLABORATOR', after: 'MANAGER' }, permissions: { added: ['nero.use'], removed: [] } });
    expect(accessEvent.companyId).toBeNull();

    const both = [owner.companyA, owner.companyB].sort(byId);
    const early = await http('PATCH', `/user-invitations/${body.id}/access`, { version: 2, companyIds: both, roleLabel: 'MANAGER', permissions: ['nero.use'] }, { owner });
    expect(early.statusCode).toBe(429);
    expect(early.json()).toMatchObject({ message: 'Aguarde antes de reenviar o convite' });
    await db.update(s.userInvitations).set({ lastSentAt: new Date(Date.now() - 120_000) }).where(eq(s.userInvitations.id, body.id));
    const reissued = await http('PATCH', `/user-invitations/${body.id}/access`, { version: 2, companyIds: both, roleLabel: 'MANAGER', permissions: ['nero.use'] }, { owner });
    expect(reissued.statusCode).toBe(200);
    expect(reissued.json()).toMatchObject({ version: 3, delivery: { sendStatus: 'QUEUED' } });
    expect((reissued.json().companies as Array<{ id: string }>).map((company) => company.id)).toEqual(both);
    expect((await emailsOf(body.id)).map((email) => email.sendStatus)).toEqual(['CANCELED', 'QUEUED']);
    expect(await invitationRow(body.id)).toMatchObject({ version: 3, resendCount: 1 });
    const reissueEvent = (await eventsOf({ invitationId: body.id })).filter((event) => event.eventType === 'INVITATION_ACCESS_CHANGED')[1];
    expect(reissueEvent.changes).toEqual({ version: 3, companyIds: { before: [owner.companyA], after: both },
      roleLabel: { before: 'MANAGER', after: 'MANAGER' }, permissions: { added: [], removed: [] } });
  });

  it('convite vencido expira no início do comando: cancelar devolve EXPIRED, cancela o e-mail e grava só INVITATION_EXPIRED', async () => {
    const owner = await freshAccount();
    const body = (await http('POST', '/user-invitations', { name: 'Iara', email: 'delivered+iara@resend.dev', companyIds: [owner.companyA] }, { owner })).json();
    await db.update(s.userInvitations).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(s.userInvitations.id, body.id));
    const res = await http('POST', `/user-invitations/${body.id}/revoke`, { version: 1 }, { owner });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'EXPIRED' });
    expect((await invitationRow(body.id)).status).toBe('EXPIRED');
    expect((await emailsOf(body.id)).map((email) => email.sendStatus)).toEqual(['CANCELED']);
    expect((await eventsOf({ invitationId: body.id })).map((event) => [event.eventType, event.actorUserId])).toEqual([['INVITATION_CREATED', owner.ownerId], ['INVITATION_EXPIRED', null]]);
  });
});

describe('T0. membros pelo site', () => {
  it('tirar uma empresa pelo acesso e depois desativar: vínculo, Nero, convites e eventos com a mesma forma', async () => {
    const email = 'davi@example.test';
    const davi = await seedPerson(db, seed, { name: 'Davi', email, companyIds: [seed.companyId, companyB] });
    const neroA = await linkNero(db, davi, seed.companyId);
    const pending = await seedInvitation(db, seed, { name: 'Davi', email, companyIds: [companyB] });

    const access = await http('PUT', `/users/${davi}/access`, { version: await memberVersion(email), companyIds: [companyB], roleLabel: 'COLLABORATOR', permissions: ['nero.use'] });
    expect(access.statusCode).toBe(200);
    expect(access.json()).toEqual({ userId: davi, version: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const memberships = await db.select().from(s.companyUsers).where(eq(s.companyUsers.userId, davi));
    expect(memberships.find((row) => row.companyId === seed.companyId)?.status).toBe('INACTIVE');
    expect(memberships.find((row) => row.companyId === companyB)?.status).toBe('ACTIVE');
    expect((await db.select().from(s.whatsappLinkCompanies).where(eq(s.whatsappLinkCompanies.id, neroA.id)))[0].status).toBe('REVOKED');
    expect(await db.select().from(s.whatsappConsentEvents).where(eq(s.whatsappConsentEvents.companyLinkId, neroA.id))).toEqual([expect.objectContaining({ event: 'REVOKED', source: 'ADMIN' })]);
    expect((await invitationRow(pending.id)).status).toBe('REVOKED');
    expect((await eventsOf({ invitationId: pending.id })).map((event) => event.eventType)).toEqual(['INVITATION_REVOKED']);
    const accessEvent = (await eventsOf({ targetUserId: davi })).find((event) => event.eventType === 'MEMBER_ACCESS_CHANGED')!;
    expect(accessEvent.changes.companies).toEqual({ added: [], removed: [seed.companyId] });
    expect(accessEvent.changes).not.toHaveProperty('source');

    const key = randomUUID();
    const deactivated = await http('POST', `/users/${davi}/deactivate`, { version: await memberVersion(email) }, { key });
    expect(deactivated.statusCode).toBe(200);
    expect(deactivated.json()).toEqual({
      userId: davi,
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      companies: [
        { companyId: seed.companyId, companyName: 'Empresa A', status: 'INACTIVE', role: 'COLLABORATOR', version: 2 },
        { companyId: companyB, companyName: 'Empresa B', status: 'INACTIVE', role: 'COLLABORATOR', version: 2 },
      ].sort((x, y) => byId(x.companyId, y.companyId)),
    });
    const sameKeyOtherBody = await http('POST', `/users/${davi}/deactivate`, { version: 'f'.repeat(64) }, { key });
    expect(sameKeyOtherBody.statusCode).toBe(409);
    expect(sameKeyOtherBody.json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const companiesEvent = (await eventsOf({ targetUserId: davi })).find((event) => event.eventType === 'MEMBER_COMPANIES_CHANGED')!;
    expect(companiesEvent.changes).toEqual({ added: [], removed: [companyB] });
    expect(companiesEvent.companyId).toBeNull();
  });

  it('titular protegido, versão errada e quem não é titular', async () => {
    const owner = await http('POST', `/users/${seed.ownerId}/deactivate`, { version: '0'.repeat(64) });
    expect(owner.statusCode).toBe(409);
    expect(owner.json()).toMatchObject({ code: 'OWNER_PROTECTED' });
    const eva = await seedMember(db, seed, 'MANAGER', ['nero.use']);
    const stale = await http('POST', `/users/${eva}/deactivate`, { version: '0'.repeat(64) });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await http('GET', '/users', undefined, { userId: eva })).statusCode).toBe(403);
    const outsider = await seedCompany(db, 'Outra conta');
    expect((await http('GET', '/users', undefined, { userId: outsider.ownerId })).statusCode).toBe(404);
    expect(await db.select().from(s.companyUsers).where(and(eq(s.companyUsers.userId, eva), eq(s.companyUsers.status, 'INACTIVE')))).toHaveLength(0);
    const fabio = await seedInvitation(db, seed, { name: 'Fabio', email: 'fabio@example.test', companyIds: [seed.companyId] });
    const notOwner = await http('POST', `/user-invitations/${fabio.id}/revoke`, { version: 1 }, { userId: eva });
    expect(notOwner.statusCode).toBe(403);
    expect(notOwner.json()).toMatchObject({ code: 'ACCOUNT_OWNER_REQUIRED' });
    expect((await invitationRow(fabio.id)).status).toBe('PENDING');
    expect(await db.select().from(s.userManagementCommands).where(eq(s.userManagementCommands.actorUserId, eva))).toHaveLength(0);
  });

  it('tirar uma empresa cancela as pendências do Nero só nela e os e-mails do convite revogado; desativar cancela o resto', async () => {
    const owner = await freshAccount();
    const email = 'delivered+gil@resend.dev';
    const invitation = (await http('POST', '/user-invitations', { name: 'Gil', email, companyIds: [owner.companyB] }, { owner })).json();
    const gil = await seedPerson(db, owner, { name: 'Gil', email, companyIds: [owner.companyA, owner.companyB] });
    const neroA = await linkNero(db, gil, owner.companyA);
    const neroB = await linkNero(db, gil, owner.companyB);
    const backlogA = await seedNeroBacklog(db, neroA);
    const backlogB = await seedNeroBacklog(db, neroB);
    const untouched = { requests: ['AWAITING_REPLY', 'READY', 'PROCESSING', 'COMPLETED'], challenges: ['PENDING', 'CANDIDATE', 'CONFIRMED'], outbound: ['QUEUED', 'SENDING', 'SENT'] };
    const revoked = { requests: ['CANCELED', 'CANCELED', 'CANCELED', 'COMPLETED'], challenges: ['CANCELED', 'CANCELED', 'CONFIRMED'], outbound: ['CANCELED', 'CANCELED', 'SENT'] };
    const associationStatus = async (id: string) => (await db.select().from(s.whatsappLinkCompanies).where(eq(s.whatsappLinkCompanies.id, id)))[0].status;

    const access = await http('PUT', `/users/${gil}/access`, { version: await memberVersion(email, owner), companyIds: [owner.companyB], roleLabel: 'COLLABORATOR', permissions: ['nero.use'] }, { owner });
    expect(access.statusCode).toBe(200);
    expect(await backlogStatus(backlogA)).toEqual(revoked);
    expect(await backlogStatus(backlogB)).toEqual(untouched);
    expect([await associationStatus(neroA.id), await associationStatus(neroB.id)]).toEqual(['REVOKED', 'ACTIVE']);
    expect((await db.select().from(s.whatsappOutboundMessages).where(eq(s.whatsappOutboundMessages.id, backlogA.outbound[0])))[0].failureReason).toBe('Acesso à empresa removido');
    expect((await invitationRow(invitation.id)).status).toBe('REVOKED');
    expect((await emailsOf(invitation.id)).map((message) => message.sendStatus)).toEqual(['CANCELED']);

    const deactivated = await http('POST', `/users/${gil}/deactivate`, { version: await memberVersion(email, owner) }, { owner });
    expect(deactivated.statusCode).toBe(200);
    expect(await backlogStatus(backlogB)).toEqual(revoked);
    expect(await associationStatus(neroB.id)).toBe('REVOKED');
  });

  it('contratação suspensa: cancelar convite e desativar continuam; reenviar dá 403 sem gravar', async () => {
    const owner = await freshAccount();
    const pending = await seedInvitation(db, owner, { name: 'Hugo', email: 'delivered+hugo@resend.dev', companyIds: [owner.companyA] });
    const other = await seedInvitation(db, owner, { name: 'Lia', email: 'delivered+lia@resend.dev', companyIds: [owner.companyA] });
    const email = 'jo@example.test';
    const jo = await seedPerson(db, owner, { name: 'Jo', email, companyIds: [owner.companyA] });
    const version = await memberVersion(email, owner);
    await db.update(s.accountSubscriptions).set({ status: 'SUSPENDED' }).where(eq(s.accountSubscriptions.accountId, owner.accountId));

    const resend = await http('POST', `/user-invitations/${pending.id}/resend`, { version: 1 }, { owner });
    expect(resend.statusCode).toBe(403);
    expect(resend.json()).toMatchObject({ message: 'Contratação não habilitada' });
    expect(await invitationRow(pending.id)).toMatchObject({ status: 'PENDING', version: 1 });
    expect(await emailsOf(pending.id)).toHaveLength(0);

    const revoke = await http('POST', `/user-invitations/${other.id}/revoke`, { version: 1 }, { owner });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json()).toMatchObject({ status: 'REVOKED' });
    const deactivate = await http('POST', `/users/${jo}/deactivate`, { version }, { owner });
    expect(deactivate.statusCode).toBe(200);
    expect((await db.select().from(s.companyUsers).where(eq(s.companyUsers.userId, jo)))[0].status).toBe('INACTIVE');
  });
});
