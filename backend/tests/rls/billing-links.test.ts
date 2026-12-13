// backend/tests/rls/billing-links.test.ts
// Spec Planos 11.6 e Plan 7.y (E19): a cobrança sobre o RLS 01 (vínculos). PERMANENTE (Q1).
// Tudo roda como gestaonf_app (sem BYPASSRLS): companies, company_users, accounts, account_subscriptions e account_members estão sob FORCE.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { todayInSaoPaulo } from '../../src/billing/billing-calendar.js';
import { BillingCheckoutService } from '../../src/billing/billing-checkout.service.js';
import { BillingWebhookService } from '../../src/billing/billing-webhook.service.js';
import { BillingModule } from '../../src/billing/billing.module.js';
import { PRE_BILLING_REASON } from '../../src/billing/billing.config.js';
import { CompaniesModule } from '../../src/companies/companies.module.js';
import type { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { EmailsService } from '../../src/emails/emails.service.js';
import { hasOperationalCompany, missingMembershipError, requireMembershipPermission, resolveMemberships } from '../../src/permissions/permission-resolver.js';
import { documentAllowed } from '../../src/whatsapp/whatsapp-document-access.js';
import { WhatsAppLinkService } from '../../src/whatsapp/whatsapp-link.service.js';
import { ACCOUNTANT, emailStack } from '../accountant-xml-fixtures.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { makeCnpj, seedExemptPlan, setActivePlan } from '../helpers/billing-seed.js';
import { appDatabaseOf, createHttpApp, createTestDatabase, roleClientsOf, seedCompany, seedMember, type TestDb } from '../helpers/crm-test-env.js';
import { FakeAsaas } from '../helpers/fake-asaas.js';
import { linkNero } from '../helpers/users-test-kit.js';

const billingConfig = { apiKey: '$aact_hmlg_teste', webhookToken: 't'.repeat(32), baseUrl: 'https://api-sandbox.asaas.com/v3' as const,
  alertEmail: 'alertas@example.test', pixAutomaticEnabled: true };
const EXPIRED_UNTIL = new Date('2026-01-07T03:00:00Z');
const FUTURE_UNTIL = new Date('2027-02-12T03:00:00Z');

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let database: DatabaseService;
let billingApp: NestFastifyApplication;
let companiesApp: NestFastifyApplication;
let fake: FakeAsaas;
const originalFlag = process.env.BILLING_ENABLED;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'billing-links');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  vi.stubEnv('ASAAS_WEBHOOK_TOKEN', billingConfig.webhookToken);
  env = await createTestDatabase('billing_links');
  await env.migrate();
  database = appDatabaseOf(env.db);
  // O teste só vale como o papel de runtime: sem BYPASSRLS, dono diferente do banco.
  const [role] = await roleClientsOf(env.db).appClient.unsafe(`select current_user as name, r.rolbypassrls as bypass from pg_roles r where r.rolname = current_user`);
  expect(role).toEqual({ name: 'gestaonf_app', bypass: false });
  fake = new FakeAsaas();
  @Module({ imports: [BillingModule.withClient(fake, billingConfig)] }) class BillingUnderTest {}
  billingApp = await createHttpApp(env.db, BillingUnderTest);
  companiesApp = await createHttpApp(env.db, CompaniesModule);
}, 120_000);
afterAll(async () => {
  await billingApp?.close(); await companiesApp?.close(); await env?.drop();
  if (originalFlag === undefined) delete process.env.BILLING_ENABLED; else process.env.BILLING_ENABLED = originalFlag;
  vi.unstubAllEnvs();
});

const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { response?: { code?: string } }) => error.response?.code ?? 'SEM_CODIGO');
const authOf = async (app: NestFastifyApplication, userId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, userId)).accessToken}` });
const readOnly = (companyId: string) => setActivePlan(env.db, companyId, { due: '2026-01-01', accessUntil: EXPIRED_UNTIL });
const operationalPlan = (companyId: string) => setActivePlan(env.db, companyId, { due: '2027-02-10', accessUntil: FUTURE_UNTIL });
const newUser = async () => (await env.db.execute<{ id: string }>(sql`INSERT INTO users (name, email, email_verified_at) VALUES ('Titular', ${`${randomUUID()}@example.test`}, now()) RETURNING id`))[0].id;

/** Empresa a mais na mesma contratação, com o titular vinculado e plano Liberado. */
async function addCompany(seed: { accountId: string; ownerId: string }, tradeName: string) {
  const [company] = await env.db.insert(s.companies).values({ accountId: seed.accountId, tradeName }).returning({ id: s.companies.id });
  await env.db.insert(s.companyUsers).values({ companyId: company.id, userId: seed.ownerId, role: 'OWNER' });
  await seedExemptPlan(env.db, { accountId: seed.accountId, companyId: company.id, ownerId: seed.ownerId });
  return company.id;
}
/** Titular com `total` vínculos ativos (a empresa semeada mais as outras, todas Liberadas). */
async function ownerWithLinks(total: number) {
  const seed = await seedCompany(env.db, 'Base');
  for (let i = 1; i < total; i++) await addCompany(seed, `Extra ${i}`);
  return seed;
}
/** Vínculos ativos de `userId` em empresas de outra contratação, para passar do limite sem tocar na dele. */
async function linkElsewhere(userId: string, n: number) {
  const host = await seedCompany(env.db, 'Hospedeira');
  for (let i = 0; i < n; i++) {
    const companyId = i === 0 ? host.companyId : await addCompany(host, `Hosp ${i}`);
    await env.db.insert(s.companyUsers).values({ companyId, userId, role: 'COLLABORATOR' });
  }
}
const activeLinks = async (userId: string) => (await env.db.select().from(s.companyUsers).where(and(eq(s.companyUsers.userId, userId), eq(s.companyUsers.status, 'ACTIVE')))).length;

describe('resolvedor e guard (A2, A3, A4)', () => {
  it('1. com o contexto [B]: leitura passa e escrita é COMPANY_READ_ONLY; só B é BILLING_REQUIRED', async () => {
    const a = await seedCompany(env.db, 'A1');
    const b = await addCompany(a, 'B1');
    await readOnly(b);
    const inB = <T>(work: () => PromiseLike<T>) => runWithContext({ kind: 'user', userId: a.ownerId, companyIds: [b] }, work);
    const require = (mode: 'read' | 'write') => inB(() => database.db.transaction(tx => requireMembershipPermission(tx, a.ownerId, b, 'company.edit', 'teste', mode)));
    expect((await require('read')).actor.access).toBe('READ_ONLY');
    expect(await codeOf(require('write'))).toBe('COMPANY_READ_ONLY');

    const only = await seedCompany(env.db, 'Só B');
    await readOnly(only.companyId);
    const inOnly = runWithContext({ kind: 'user', userId: only.ownerId, companyIds: [only.companyId] }, () =>
      database.db.transaction(tx => requireMembershipPermission(tx, only.ownerId, only.companyId, 'company.edit', 'teste', 'read')));
    expect(await codeOf(inOnly)).toBe('BILLING_REQUIRED');
  });

  it('2. o guard e o hasOperationalCompany funcionam fora de transação e sem contexto prévio (sem rls_context_missing)', async () => {
    const a = await seedCompany(env.db, 'A2');
    const b = await addCompany(a, 'B2');
    await readOnly(b);
    expect(await hasOperationalCompany(database.db, a.ownerId)).toBe(true);
    const locked = await seedCompany(env.db, 'Travada');
    await readOnly(locked.companyId);
    expect(await hasOperationalCompany(database.db, locked.ownerId)).toBe(false);
    expect(await resolveMemberships(database.db, locked.ownerId, 'all')).toEqual([]);
    expect((await missingMembershipError(database.db, locked.ownerId)).getResponse()).toMatchObject({ code: 'BILLING_REQUIRED' });
    // B continua legível para quem tem A operacional, e o escopo [B] não mente sobre o travado.
    const [membership] = await resolveMemberships(database.db, a.ownerId, [b]);
    expect(membership.actor.access).toBe('READ_ONLY');
  });

  it('3. GET /companies do usuário travado traz o nome, o acesso LOCKED e o bloco de cobrança', async () => {
    const locked = await seedCompany(env.db, 'Nome da Travada');
    await readOnly(locked.companyId);
    const response = await companiesApp.inject({ method: 'GET', url: '/companies', headers: await authOf(companiesApp, locked.ownerId) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject([{ id: locked.companyId, tradeName: 'Nome da Travada', access: 'LOCKED', billing: { standing: expect.any(String) } }]);
  });

  it('4. GET /billing/plans devolve o nome da empresa de cada contratação do titular', async () => {
    const a = await seedCompany(env.db, 'Plano A');
    await addCompany(a, 'Plano B');
    const response = await billingApp.inject({ method: 'GET', url: '/billing/plans', headers: await authOf(billingApp, a.ownerId) });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { companyName: string }[]).map(plan => plan.companyName).sort()).toEqual(['Plano A', 'Plano B']);
  });
});

describe('rotas do titular (A3)', () => {
  it('5. plano: o membro recebe 403, o estranho 404 e o titular cancela', async () => {
    const owner = await seedCompany(env.db, 'Cancela');
    await operationalPlan(owner.companyId);
    const member = await seedMember(env.db, owner, 'COLLABORATOR', []);
    const stranger = (await seedCompany(env.db, 'Estranha')).ownerId;
    const [plan] = await env.db.execute<{ id: string; version: number }>(sql`SELECT id, version FROM company_plans WHERE company_id = ${owner.companyId}`);
    const cancel = async (userId: string) => billingApp.inject({ method: 'POST', url: `/billing/plans/${plan.id}/cancel`, headers: await authOf(billingApp, userId), payload: { expectedVersion: plan.version } });
    const asMember = await cancel(member);
    expect(asMember.statusCode).toBe(403);
    expect(asMember.json()).toMatchObject({ code: 'ACCOUNT_OWNER_REQUIRED' });
    expect((await cancel(stranger)).statusCode).toBe(404);
    const asOwner = await cancel(owner.ownerId);
    expect(asOwner.statusCode).toBe(200);
    expect(asOwner.json()).toMatchObject({ id: plan.id, companyName: 'Cancela', cancelRequested: true });
  });

  it('6. checkout de empresa existente: o titular recebe 201 e o membro, 404', async () => {
    const owner = await seedCompany(env.db, 'Reativa');
    const taxId = makeCnpj(910);
    await env.db.execute(sql`UPDATE companies SET tax_id = ${taxId} WHERE id = ${owner.companyId}`);
    await env.db.execute(sql`UPDATE company_plans SET state = 'CANCELED', canceled_at = now(), tax_id = ${taxId} WHERE company_id = ${owner.companyId}`);
    const member = await seedMember(env.db, owner, 'COLLABORATOR', []);
    const checkout = async (userId: string) => billingApp.inject({ method: 'POST', url: '/billing/checkout',
      headers: { ...(await authOf(billingApp, userId)), 'idempotency-key': randomUUID() }, payload: { companyId: owner.companyId } });
    expect((await checkout(member)).statusCode).toBe(404);
    const asOwner = await checkout(owner.ownerId);
    expect(asOwner.statusCode).toBe(201);
    expect(asOwner.json()).toMatchObject({ status: 'AWAITING_PAYMENT' });
  });
});

describe('workers de cobrança sem contexto de requisição (A2)', () => {
  const pay = async (chargeId: string) => {
    const paymentId = fake.immediatePaymentId(chargeId.replace(/-/g, ''));
    const received = fake.pay(paymentId, todayInSaoPaulo(new Date()));
    const webhooks = billingApp.get(BillingWebhookService);
    await webhooks.receive(received);
    const [event] = await env.db.execute<{ id: string }>(sql`SELECT id FROM billing_webhook_events WHERE provider_event_id = ${received.id}`);
    await webhooks.process(event.id, new Date());
  };
  const checkout = async (userId: string, taxId: string, tradeName: string) => billingApp.inject({ method: 'POST', url: '/billing/checkout',
    headers: { ...(await authOf(billingApp, userId)), 'idempotency-key': randomUUID() }, payload: { taxId, tradeName } });

  it('7. o worker do webhook cria a empresa e o vínculo OWNER, e emite a cobrança seguinte', async () => {
    const userId = await newUser();
    const taxId = makeCnpj(911);
    const response = await checkout(userId, taxId, 'Nascida pelo Worker');
    expect(response.statusCode).toBe(201);
    const { id: chargeId, planId } = response.json() as { id: string; planId: string };
    await pay(chargeId);
    const [company] = await env.db.select().from(s.companies).where(eq(s.companies.taxId, taxId));
    expect(company).toMatchObject({ tradeName: 'Nascida pelo Worker' });
    const [link] = await env.db.select().from(s.companyUsers).where(eq(s.companyUsers.companyId, company.id));
    expect(link).toMatchObject({ userId, role: 'OWNER', status: 'ACTIVE' });
    const [plan] = await env.db.execute<{ state: string; company_id: string; current_due_date: string }>(sql`SELECT state, company_id, current_due_date::text FROM company_plans WHERE id = ${planId}`);
    expect(plan).toMatchObject({ state: 'ACTIVE', company_id: company.id });
    // issueCharge pelo worker: sem contexto de requisição, lê accounts, users e companies pelo contexto de job do plano.
    const [next] = await env.db.execute<{ id: string }>(sql`INSERT INTO billing_charges (plan_id, period_due_date, kind, status, amount_cents)
      VALUES (${planId}, ${plan.current_due_date}, 'MANUAL', 'CREATING', 24900) RETURNING id`);
    const before = fake.calls.createPayment ?? 0;
    await billingApp.get(BillingCheckoutService).issueCharge(next.id, new Date());
    const [issued] = await env.db.execute<{ status: string; asaas_payment_id: string | null }>(sql`SELECT status, asaas_payment_id FROM billing_charges WHERE id = ${next.id}`);
    expect(issued.status).toBe('AWAITING_PAYMENT');
    expect(issued.asaas_payment_id).not.toBeNull();
    expect(fake.calls.createPayment ?? 0).toBe(before + 1);
  });
});

describe('limite de 10 empresas na cobrança (B1)', () => {
  it('8a. checkout de empresa nova com 10 vínculos: 409, sem plano', async () => {
    const owner = await ownerWithLinks(10);
    const taxId = makeCnpj(912);
    const response = await billingApp.inject({ method: 'POST', url: '/billing/checkout',
      headers: { ...(await authOf(billingApp, owner.ownerId)), 'idempotency-key': randomUUID() }, payload: { taxId, tradeName: 'Décima primeira' } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'USER_COMPANY_LIMIT_REACHED', limit: 10 });
    expect(await env.db.execute(sql`SELECT 1 FROM company_plans WHERE tax_id = ${taxId}`)).toHaveLength(0);
  });

  it('8b. pagamento recebido acima do limite nunca é recusado: a empresa nasce e o alerta sai', async () => {
    const owner = await ownerWithLinks(9);
    const taxId = makeCnpj(913);
    const response = await billingApp.inject({ method: 'POST', url: '/billing/checkout',
      headers: { ...(await authOf(billingApp, owner.ownerId)), 'idempotency-key': randomUUID() }, payload: { taxId, tradeName: 'Acima do Limite' } });
    expect(response.statusCode).toBe(201);
    const { id: chargeId } = response.json() as { id: string };
    // Entre o checkout e o pagamento o titular ganhou um vínculo (convite aceito, por exemplo): com a empresa nova, 11.
    await linkElsewhere(owner.ownerId, 1);
    expect(await activeLinks(owner.ownerId)).toBe(10);
    const alerts = vi.spyOn(EmailsService.prototype, 'enqueueAccountEmailInTx');
    try {
      const paymentId = fake.immediatePaymentId(chargeId.replace(/-/g, ''));
      const received = fake.pay(paymentId, todayInSaoPaulo(new Date()));
      const webhooks = billingApp.get(BillingWebhookService);
      await webhooks.receive(received);
      const [event] = await env.db.execute<{ id: string }>(sql`SELECT id FROM billing_webhook_events WHERE provider_event_id = ${received.id}`);
      await webhooks.process(event.id, new Date());
      const [company] = await env.db.select().from(s.companies).where(eq(s.companies.taxId, taxId));
      expect(company).toMatchObject({ tradeName: 'Acima do Limite' });
      expect(await activeLinks(owner.ownerId)).toBe(11);
      expect(alerts.mock.calls.some(([, message]) => String((message as { subject?: string }).subject).includes('billing_company_limit_exceeded'))).toBe(true);
    } finally { alerts.mockRestore(); }
  });
});

describe('POST /companies (B1 e E18)', () => {
  it('9a. com a cobrança ligada e 10 vínculos sem vaga: 409 de limite, antes da vaga', async () => {
    const owner = await ownerWithLinks(10);
    process.env.BILLING_ENABLED = 'true';
    try {
      const response = await companiesApp.inject({ method: 'POST', url: '/companies', headers: await authOf(companiesApp, owner.ownerId),
        payload: { tradeName: 'Sem Vaga', taxId: makeCnpj(914) } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'USER_COMPANY_LIMIT_REACHED' });
    } finally { process.env.BILLING_ENABLED = 'false'; }
  });

  it('9b. 10 vínculos só como colaborador e nenhuma contratação própria: 409 de limite, nunca PLAN_REQUIRED nem contratação padrão (pré-checagem do passo 1, E20)', async () => {
    const userId = await newUser();
    await linkElsewhere(userId, 10);
    expect(await activeLinks(userId)).toBe(10);
    const taxId = makeCnpj(916);
    try {
      for (const flag of ['true', 'false']) {
        process.env.BILLING_ENABLED = flag;
        const response = await companiesApp.inject({ method: 'POST', url: '/companies', headers: await authOf(companiesApp, userId), payload: { tradeName: 'Sem Contratação', taxId } });
        expect(response.statusCode, `BILLING_ENABLED=${flag}`).toBe(409);
        expect(response.json()).toMatchObject({ code: 'USER_COMPANY_LIMIT_REACHED' });
      }
    } finally { process.env.BILLING_ENABLED = 'false'; }
    // O defaultPlansAccount não rodou: nenhuma contratação nasceu para o usuário, e a empresa não foi criada.
    expect(await env.db.select().from(s.accounts).where(eq(s.accounts.ownerUserId, userId))).toHaveLength(0);
    expect(await env.db.select().from(s.companies).where(eq(s.companies.taxId, taxId))).toHaveLength(0);
  });

  it('9c. com a cobrança desligada, usuário novo e CNPJ: 201, contratação padrão de planos e pré-cobrança', async () => {
    process.env.BILLING_ENABLED = 'false';
    const userId = await newUser();
    const taxId = makeCnpj(915);
    const response = await companiesApp.inject({ method: 'POST', url: '/companies', headers: await authOf(companiesApp, userId), payload: { tradeName: 'Primeira', taxId } });
    expect(response.statusCode).toBe(201);
    const created = response.json() as { id: string; accountId: string; access: string };
    expect(created.access).toBe('OPERATIONAL');
    const [account] = await env.db.select().from(s.accounts).where(eq(s.accounts.ownerUserId, userId));
    expect(account).toMatchObject({ id: created.accountId, requestKey: 'plans-default-account', status: 'ACTIVE' });
    const [plan] = await env.db.execute<{ state: string; exempt_reason: string }>(sql`SELECT state, exempt_reason FROM company_plans WHERE company_id = ${created.id}`);
    expect(plan).toEqual({ state: 'EXEMPT', exempt_reason: PRE_BILLING_REASON });
  });
});

describe('workers e Nero fora da requisição (A4, A5)', () => {
  it('10. documentAllowed no worker: operacional passa, só leitura não, e sem empresa passa', async () => {
    const a = await seedCompany(env.db, 'Doc A');
    const b = await addCompany(a, 'Doc B');
    await readOnly(b);
    expect(await documentAllowed(database, { id: randomUUID(), companyId: a.companyId })).toBe(true);
    expect(await documentAllowed(database, { id: randomUUID(), companyId: b })).toBe(false);
    expect(await documentAllowed(database, { id: randomUUID(), companyId: null })).toBe(true);
  });

  it('11. lockedAudience: titular e colaborador travados são distinguidos; quem tem outra empresa operacional não é travado', async () => {
    const service = new WhatsAppLinkService(database, undefined as never);
    const owner = await seedCompany(env.db, 'Nero travada');
    await readOnly(owner.companyId);
    const member = await seedMember(env.db, owner, 'COLLABORATOR', ['nero.use']);
    const ownerLink = await linkNero(env.db, owner.ownerId, owner.companyId);
    const memberLink = await linkNero(env.db, member, owner.companyId);
    expect(await service.lockedAudience(ownerLink.linkId, owner.ownerId)).toBe('OWNER');
    expect(await service.lockedAudience(memberLink.linkId, member)).toBe('COLLABORATOR');

    const free = await seedCompany(env.db, 'Nero livre');
    const blocked = await addCompany(free, 'Nero só leitura');
    await readOnly(blocked);
    const freeLink = await linkNero(env.db, free.ownerId, blocked);
    expect(await service.hasLinkedCompanies(freeLink.linkId, free.ownerId)).toBe(true);
    expect(await service.lockedAudience(freeLink.linkId, free.ownerId)).toBeNull();
  });

  it('12. despacho de e-mail: o autor de empresa só leitura cancela com COMPANY_READ_ONLY; o da operacional envia', async () => {
    const ok = await seedCompany(env.db, 'Envio operacional');
    const blocked = await seedCompany(env.db, 'Envio só leitura');
    const enqueue = (world: { companyId: string; ownerId: string }) => emailStack(env.db).emails.enqueue({ companyId: world.companyId, userId: world.ownerId },
      { to: ACCOUNTANT, subject: 'Assunto', message: 'Corpo.' }, `billing-links/${randomUUID()}`, 'MESSAGE');
    const queuedOk = await enqueue(ok);
    const queuedBlocked = await enqueue(blocked);
    await readOnly(blocked.companyId);
    const stack = emailStack(database.db as unknown as TestDb);
    const pair = [queuedOk.id, queuedBlocked.id];
    // Deixa só as duas mensagens do teste na fila (preparo como administrador) e despacha pelo pool app, uma por rodada.
    await env.db.update(s.emailMessages).set({ sendStatus: 'CANCELED', encryptedPayload: null, encryptionKeyId: null })
      .where(and(inArray(s.emailMessages.sendStatus, ['QUEUED', 'RETRYING']), ne(s.emailMessages.id, pair[0]), ne(s.emailMessages.id, pair[1])));
    for (let round = 0; round < pair.length; round++) {
      await env.db.update(s.emailMessages).set({ lastAttemptAt: new Date(0) }).where(isNotNull(s.emailMessages.lastAttemptAt));
      await stack.dispatcher.dispatchOne();
    }
    const rowOf = async (id: string) => (await env.db.select().from(s.emailMessages).where(eq(s.emailMessages.id, id)))[0];
    expect(await rowOf(queuedBlocked.id)).toMatchObject({ sendStatus: 'CANCELED', lastErrorCode: 'COMPANY_READ_ONLY' });
    expect(await rowOf(queuedOk.id)).toMatchObject({ sendStatus: 'ACCEPTED' });
  });
});
