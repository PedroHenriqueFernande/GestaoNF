import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessUntil, startOfDaySP, todayInSaoPaulo } from '../src/billing/billing-calendar.js';
import { applyPlanClock } from '../src/billing/billing-clock.js';
import { applyPayment, type PaymentFacts } from '../src/billing/billing-payment.js';
import { BillingWebhookService } from '../src/billing/billing-webhook.service.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { CompaniesModule } from '../src/companies/companies.module.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { makeCnpj, setActivePlan } from './helpers/billing-seed.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';
import { FakeAsaas } from './helpers/fake-asaas.js';

// Spec Planos 17 "Concorrência". PERMANENTE (Q1): vaga, checkout, "Pagar agora", webhook e independência de ordem.
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let seed: Awaited<ReturnType<typeof seedCompany>>;
beforeAll(async () => {
  env = await createTestDatabase('billing_concurrency');
  await env.migrate();
  seed = await seedCompany(env.db, 'Existente');
  app = await createHttpApp(env.db, CompaniesModule);
});
afterAll(async () => { await app?.close(); await env?.drop(); });

describe('vaga de empresa (RN-05)', () => {
  // E18: PLAN_REQUIRED e PLAN_TAX_ID_MISMATCH só valem com a cobrança ligada (com ela desligada, nasce plano de pré-cobrança).
  const originalFlag = process.env.BILLING_ENABLED;
  beforeAll(() => { process.env.BILLING_ENABLED = 'true'; });
  afterAll(() => { if (originalFlag === undefined) delete process.env.BILLING_ENABLED; else process.env.BILLING_ENABLED = originalFlag; });
  const slotFor = (taxId: string) => env.db.execute(sql`INSERT INTO company_plans (account_id, tax_id, requested_trade_name, state, debit_mode, anchor_day, paid_through_date, current_due_date, access_until, created_by_user_id)
      VALUES (${seed.accountId}, ${taxId}, 'Vaga', 'ACTIVE', 'MANUAL', 10, current_date + 20, current_date + 20, now() + interval '26 days', ${seed.ownerId})`);
  const expectOneSlotWinner = (responses: { statusCode: number; json: () => { code?: string } }[], label: string) => {
    expect(responses.filter(r => r.statusCode >= 500).map(r => r.statusCode), `${label}: nenhuma resposta 5xx`).toEqual([]);
    expect(responses.filter(r => r.statusCode === 201), label).toHaveLength(1);
    const losers = responses.filter(r => r.statusCode !== 201);
    expect(losers, label).toHaveLength(9);
    expect(losers.every(r => r.statusCode === 403 && r.json().code === 'PLAN_REQUIRED'), `${label}: as 9 perdedoras são 403 PLAN_REQUIRED`).toBe(true);
  };
  it('10 POST /companies simultâneos com 1 vaga criam exatamente 1 empresa, em 3 rodadas, sem nenhum 5xx', async () => {
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const taxIds = ['11444777000161', makeCnpj(70), makeCnpj(71)];
    for (const [round, taxId] of taxIds.entries()) {
      await slotFor(taxId);
      const responses = await Promise.all(Array.from({ length: 10 }, () => app.inject({ method: 'POST', url: '/companies',
        headers: { authorization: `Bearer ${accessToken}` }, payload: { tradeName: 'Nova', taxId } })));
      expectOneSlotWinner(responses, `rodada ${round}`);
      const [{ n }] = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM companies WHERE account_id = ${seed.accountId}`);
      expect(n, `rodada ${round}`).toBe(2 + round);
    }
  });
  it('mesmo accountId nos 10 POST /companies simultâneos do mesmo titular (cobrança ligada): 1 criada, 9 PLAN_REQUIRED, nenhum 5xx', async () => {
    const taxId = makeCnpj(72);
    await slotFor(taxId);
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const responses = await Promise.all(Array.from({ length: 10 }, () => app.inject({ method: 'POST', url: '/companies',
      headers: { authorization: `Bearer ${accessToken}` }, payload: { tradeName: 'Com contratação', taxId, accountId: seed.accountId } })));
    expectOneSlotWinner(responses, 'accountId informado');
  });
  it('sem vaga, PLAN_REQUIRED com o texto da RN-05', async () => {
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const response = await app.inject({ method: 'POST', url: '/companies', headers: { authorization: `Bearer ${accessToken}` }, payload: { tradeName: 'Outra', taxId: '11222333000181' } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'PLAN_REQUIRED', message: 'Você só tem autorização para cadastrar uma empresa. Caso queira cadastrar mais uma, contrate outro plano.' });
  });
  it('a vaga consumida é a do CNPJ informado, não a mais antiga', async () => {
    const [x, y, z] = [makeCnpj(1), makeCnpj(2), makeCnpj(3)];
    for (const taxId of [x, y]) await env.db.execute(sql`INSERT INTO company_plans (account_id, tax_id, requested_trade_name, state, debit_mode, anchor_day, paid_through_date, current_due_date, access_until, created_by_user_id)
      VALUES (${seed.accountId}, ${taxId}, 'Vaga', 'ACTIVE', 'MANUAL', 10, current_date + 20, current_date + 20, now() + interval '26 days', ${seed.ownerId})`);
    const { accessToken } = await issueTokensAtCurrentVersion(app, seed.ownerId);
    const post = (taxId: string) => app.inject({ method: 'POST', url: '/companies', headers: { authorization: `Bearer ${accessToken}` }, payload: { tradeName: 'Vaga', taxId } });
    expect((await post(y)).statusCode).toBeLessThan(300);
    expect((await post(z)).json().code).toBe('PLAN_TAX_ID_MISMATCH');
    expect((await post(x)).statusCode).toBeLessThan(300);
  });
});

describe('limite de 10 empresas sob concorrência (E21, cobrança desligada)', () => {
  const originalFlag = process.env.BILLING_ENABLED;
  beforeAll(() => { process.env.BILLING_ENABLED = 'false'; });
  afterAll(() => { if (originalFlag === undefined) delete process.env.BILLING_ENABLED; else process.env.BILLING_ENABLED = originalFlag; });
  it('10 POST /companies simultâneos do mesmo titular com 1 vínculo: 9 criadas, 1 USER_COMPANY_LIMIT_REACHED, nenhum 5xx e 10 vínculos ativos', async () => {
    const owner = await seedCompany(env.db, 'Limite concorrente');
    const { accessToken } = await issueTokensAtCurrentVersion(app, owner.ownerId);
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => app.inject({ method: 'POST', url: '/companies',
      headers: { authorization: `Bearer ${accessToken}` }, payload: { tradeName: `Concorrente ${i}`, taxId: makeCnpj(80 + i), accountId: owner.accountId } })));
    expect(responses.filter(r => r.statusCode >= 500).map(r => r.statusCode), 'nenhuma resposta 5xx').toEqual([]);
    expect(responses.filter(r => r.statusCode === 201)).toHaveLength(9);
    const limited = responses.filter(r => r.statusCode === 409);
    expect(limited).toHaveLength(1);
    expect(limited[0].json()).toMatchObject({ code: 'USER_COMPANY_LIMIT_REACHED' });
    const [{ n }] = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM company_users WHERE user_id = ${owner.ownerId} AND status = 'ACTIVE'`);
    expect(n).toBe(10);
  });
});

const billingConfig = { apiKey: '$aact_hmlg_teste', webhookToken: 't'.repeat(32), baseUrl: 'https://api-sandbox.asaas.com/v3' as const,
  alertEmail: 'alertas@example.test', pixAutomaticEnabled: true };

describe('cobrança sob concorrência (Spec 14 e 17)', () => {
  let billingApp: NestFastifyApplication;
  let fake: FakeAsaas;
  beforeAll(async () => {
    fake = new FakeAsaas();
    process.env.ASAAS_WEBHOOK_TOKEN = billingConfig.webhookToken;
    @Module({ imports: [BillingModule.withClient(fake, billingConfig)] }) class BillingUnderTest {}
    billingApp = await createHttpApp(env.db, BillingUnderTest);
  });
  afterAll(async () => { await billingApp?.close(); delete process.env.ASAAS_WEBHOOK_TOKEN; });

  const auth = async (userId: string) => ({ authorization: `Bearer ${(await issueTokensAtCurrentVersion(billingApp, userId)).accessToken}` });
  const newUser = async () => (await env.db.execute<{ id: string }>(sql`INSERT INTO users (name, email, email_verified_at) VALUES ('Titular', ${`${randomUUID()}@example.test`}, now()) RETURNING id`))[0].id;

  it('10 checkouts simultâneos com o mesmo CNPJ (titulares diferentes) criam 1 plano', async () => {
    const taxId = makeCnpj(60);
    const users = await Promise.all(Array.from({ length: 10 }, newUser));
    const responses = await Promise.all(users.map(async userId => billingApp.inject({ method: 'POST', url: '/billing/checkout',
      headers: { ...(await auth(userId)), 'idempotency-key': randomUUID() }, payload: { taxId, tradeName: 'Disputada' } })));
    expect(responses.filter(r => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter(r => r.statusCode === 409).every(r => r.json().code === 'TAX_ID_IN_USE')).toBe(true);
    const [{ n }] = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM company_plans WHERE tax_id = ${taxId} AND state = 'PENDING'`);
    expect(n).toBe(1);
  });

  it('mesmo titular e mesmo CNPJ com chaves diferentes: o mesmo plano e o mesmo QR', async () => {
    const userId = await newUser(); const headers = await auth(userId);
    const responses = await Promise.all(Array.from({ length: 5 }, () => billingApp.inject({ method: 'POST', url: '/billing/checkout',
      headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { taxId: makeCnpj(61), tradeName: 'Minha' } })));
    expect(responses.every(r => r.statusCode === 201)).toBe(true);
    expect(new Set(responses.map(r => r.json().planId)).size).toBe(1);
    expect(new Set(responses.map(r => r.json().qr?.payload)).size).toBe(1);
    expect(responses[0].json().qr?.payload).toBeTruthy();
  });

  it('"Pagar agora" duplo, chaves iguais e diferentes: uma cobrança aberta e o mesmo QR', async () => {
    const userId = await newUser(); const headers = await auth(userId);
    const first = await billingApp.inject({ method: 'POST', url: '/billing/checkout', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { taxId: makeCnpj(62), tradeName: 'Paga' } });
    const planId = first.json().planId as string;
    // O QR do checkout vence: o "Pagar agora" precisa gerar outro, e os pedidos simultâneos disputam essa geração.
    await env.db.execute(sql`UPDATE billing_charges SET qr_expires_at = now() - interval '1 minute' WHERE plan_id = ${planId}`);
    const pay = (key: string) => billingApp.inject({ method: 'POST', url: `/billing/plans/${planId}/pay`, headers: { ...headers, 'idempotency-key': key } });
    const same = randomUUID();
    const responses = await Promise.all([pay(same), pay(same), pay(randomUUID()), pay(randomUUID())]);
    expect(responses.map(r => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(new Set(responses.map(r => r.json().id)).size).toBe(1);
    expect(new Set(responses.map(r => r.json().qr?.payload)).size).toBe(1);
    const [{ n }] = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM billing_charges WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT')`);
    expect(n).toBe(1);
  });

  it('webhook: o mesmo evento 5 vezes entra uma vez; dois pagamentos no período geram 1 PAID e 1 estorno', async () => {
    const userId = await newUser(); const headers = await auth(userId);
    const taxId = makeCnpj(63);
    const checkout = await billingApp.inject({ method: 'POST', url: '/billing/checkout', headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { taxId, tradeName: 'Webhook' } });
    expect(checkout.statusCode).toBe(201);
    const { id: chargeId, planId } = checkout.json() as { id: string; planId: string };
    const paymentId = fake.immediatePaymentId(chargeId.replace(/-/g, ''));
    const today = todayInSaoPaulo(new Date());
    const send = (payload: object) => billingApp.inject({ method: 'POST', url: '/billing/asaas/webhook', headers: { 'asaas-access-token': billingConfig.webhookToken }, payload });
    const webhooks = billingApp.get(BillingWebhookService);
    const inboxIds = async (providerEventId: string) => (await env.db.execute<{ id: string }>(sql`SELECT id FROM billing_webhook_events WHERE provider_event_id = ${providerEventId}`)).map(row => row.id);

    const received = fake.pay(paymentId, today);
    const deliveries = await Promise.all(Array.from({ length: 5 }, () => send(received)));
    expect(deliveries.map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const [eventId, ...others] = await inboxIds(received.id);
    expect(others).toEqual([]);
    await Promise.all([webhooks.process(eventId, new Date()), webhooks.process(eventId, new Date())]);

    const [plan] = await env.db.execute<{ state: string; company_id: string | null }>(sql`SELECT state, company_id FROM company_plans WHERE id = ${planId}`);
    expect(plan.state).toBe('ACTIVE');
    expect(plan.company_id).not.toBeNull();
    const [{ n: companiesWithTaxId }] = await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM companies WHERE tax_id = ${taxId}`);
    expect(companiesWithTaxId).toBe(1);

    const duplicate = fake.extraPayment(paymentId, today);
    expect((await send(duplicate)).statusCode).toBe(200);
    const [duplicateEventId] = await inboxIds(duplicate.id);
    await webhooks.process(duplicateEventId, new Date());

    const statuses = (await env.db.execute<{ status: string }>(sql`SELECT status FROM billing_charges WHERE plan_id = ${planId} ORDER BY status`)).map(row => row.status);
    expect(statuses).toEqual(['DUPLICATE_REFUNDING', 'PAID']);
    const effects = (await env.db.execute<{ type: string }>(sql`SELECT type FROM billing_effects WHERE plan_id = ${planId} AND state = 'PENDING'`)).map(row => row.type);
    expect(effects).toContain('REFUND_PAYMENT');
  });
});

describe('independência de ordem do processamento dos pagamentos (Spec 6 regras 1, 2, 7 e 9; E13 e E14)', () => {
  const at = (date: string, time = '12:00') => { const [hour, minute] = time.split(':').map(Number); return new Date(startOfDaySP(date).getTime() + (hour * 60 + minute) * 60_000); };
  const deps = { emails: { enqueueAccountEmailInTx: async () => null }, alertEmail: 'alertas@example.test', actor: 'WEBHOOK' as const };
  const facts = (id: string, paymentDate: string): PaymentFacts => ({ id, value: 249, paymentDate, status: 'RECEIVED' });
  const apply = (planId: string, chargeId: string, payment: PaymentFacts, now: Date) => env.db.transaction(tx => applyPayment(tx, planId, chargeId, payment, now, deps));
  const clock = (planId: string, now: Date) => env.db.transaction(tx => applyPlanClock(tx, planId, now));
  const addCharge = async (planId: string, period: string, paymentId: string) => (await env.db.execute<{ id: string }>(sql`INSERT INTO billing_charges
    (plan_id, period_due_date, kind, status, amount_cents, asaas_payment_id) VALUES (${planId}, ${period}, 'MANUAL', 'AWAITING_PAYMENT', 24900, ${paymentId}) RETURNING id`))[0].id;
  const activePlan = async (due: string) => {
    const company = await seedCompany(env.db, 'Ordem');
    await setActivePlan(env.db, company.companyId, { due, accessUntil: accessUntil(due), paidThrough: due });
    return (await env.db.execute<{ id: string }>(sql`SELECT id FROM company_plans WHERE company_id = ${company.companyId}`))[0].id;
  };
  const planOf = async (planId: string) => (await env.db.execute<{ state: string; paid_through_date: string; current_due_date: string; ends_at: Date | null; version: number }>(
    sql`SELECT state, paid_through_date::text, current_due_date::text, ends_at, version FROM company_plans WHERE id = ${planId}`))[0];
  const paidPeriods = async (planId: string) => (await env.db.execute<{ p: string }>(sql`SELECT period_due_date::text AS p FROM billing_charges WHERE plan_id = ${planId} AND status = 'PAID' ORDER BY period_due_date`)).map(row => row.p);
  const count = async (planId: string, table: 'billing_effects' | 'billing_plan_events', column: string, value: string) => (await env.db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE plan_id = ${planId} AND ${sql.identifier(column)} = ${value}`))[0].n;

  /** X (D1 = 2027-01-10) pago em 2027-02-09 e perdoado em 2027-02-10; Y (D2 = 2027-02-10) pago em 2027-02-12. */
  async function forgivenThenCurrent() {
    const planId = await activePlan('2027-01-10');
    const tag = randomUUID().slice(0, 8);
    const x = await addCharge(planId, '2027-01-10', `ox_${tag}`);
    await clock(planId, at('2027-02-10', '00:01'));
    const y = await addCharge(planId, '2027-02-10', `oy_${tag}`);
    return { planId, x, y, xFacts: facts(`ox_${tag}`, '2027-02-09'), yFacts: facts(`oy_${tag}`, '2027-02-12') };
  }

  it('mês perdoado e mês atual aplicados em qualquer ordem terminam iguais (R1)', async () => {
    for (const order of ['YX', 'XY'] as const) {
      const s = await forgivenThenCurrent();
      if (order === 'YX') { await apply(s.planId, s.y, s.yFacts, at('2027-02-12')); await apply(s.planId, s.x, s.xFacts, at('2027-02-13')); }
      else { await apply(s.planId, s.x, s.xFacts, at('2027-02-10', '08:00')); await apply(s.planId, s.y, s.yFacts, at('2027-02-12')); }
      expect(await planOf(s.planId), order).toMatchObject({ state: 'ACTIVE', paid_through_date: '2027-03-10', current_due_date: '2027-03-10', ends_at: null });
      expect(await paidPeriods(s.planId), order).toEqual(['2027-01-10', '2027-02-10']);
      expect(await count(s.planId, 'billing_effects', 'type', 'REFUND_PAYMENT'), order).toBe(0);
    }
  });

  it('pagamentos de meses diferentes aplicados em paralelo terminam sempre iguais (R4)', async () => {
    for (let round = 0; round < 10; round += 1) {
      const s = await forgivenThenCurrent();
      const results = await Promise.allSettled([apply(s.planId, s.x, s.xFacts, at('2027-02-12')), apply(s.planId, s.y, s.yFacts, at('2027-02-12'))]);
      expect(results.map(r => r.status), `rodada ${round}`).toEqual(['fulfilled', 'fulfilled']);
      expect((await planOf(s.planId)).paid_through_date, `rodada ${round}`).toBe('2027-03-10');
      expect((await paidPeriods(s.planId))[0], `rodada ${round}`).toBe('2027-01-10');
    }
  });

  /** M3: X (01-10) pago em 02-09, Y (02-10) pago em 02-12 e aplicado na hora, Z (03-10) pago em 04-09; perdão em 04-10 e cancelamento automático em 04-16. */
  async function canceledAutomatically() {
    const planId = await activePlan('2027-01-10');
    const tag = randomUUID().slice(0, 8);
    const x = await addCharge(planId, '2027-01-10', `mx_${tag}`);
    await clock(planId, at('2027-02-10', '00:01'));
    const y = await addCharge(planId, '2027-02-10', `my_${tag}`);
    await apply(planId, y, facts(`my_${tag}`, '2027-02-12'), at('2027-02-12'));
    const z = await addCharge(planId, '2027-03-10', `mz_${tag}`);
    await clock(planId, at('2027-04-10', '00:01'));
    await clock(planId, at('2027-04-16', '00:01'));
    return { planId, x, z, xFacts: facts(`mx_${tag}`, '2027-02-09'), zFacts: facts(`mz_${tag}`, '2027-04-09') };
  }

  it('mês antigo pago antes e processado depois do cancelamento automático não é estornado (M3)', async () => {
    for (const order of ['XZ', 'ZX'] as const) {
      const s = await canceledAutomatically();
      expect((await planOf(s.planId)).state, order).toBe('CANCELED');
      const first = order === 'XZ' ? [s.x, s.xFacts] as const : [s.z, s.zFacts] as const;
      const second = order === 'XZ' ? [s.z, s.zFacts] as const : [s.x, s.xFacts] as const;
      await apply(s.planId, first[0], first[1], at('2027-04-20'));
      await apply(s.planId, second[0], second[1], at('2027-04-20'));
      expect(await planOf(s.planId), order).toMatchObject({ state: 'ACTIVE', paid_through_date: '2027-04-10', current_due_date: '2027-04-10' });
      expect(await paidPeriods(s.planId), order).toEqual(expect.arrayContaining(['2027-01-10', '2027-03-10']));
      expect(await count(s.planId, 'billing_plan_events', 'event_type', 'CANCEL_REVERSED'), order).toBe(1);
      expect(await count(s.planId, 'billing_effects', 'type', 'REFUND_PAYMENT'), order).toBe(0);
    }
    // Só o mês antigo: a mensalidade fica paga e o plano não muda (regra 9).
    const only = await canceledAutomatically();
    const before = await planOf(only.planId);
    await apply(only.planId, only.x, only.xFacts, at('2027-04-20'));
    const after = await planOf(only.planId);
    expect(after).toMatchObject({ state: 'CANCELED', paid_through_date: '2027-03-10', current_due_date: '2027-04-10' });
    expect(after.version).toBe(before.version);
    expect(await paidPeriods(only.planId)).toContain('2027-01-10');
    expect(await count(only.planId, 'billing_plan_events', 'event_type', 'CANCEL_REVERSED')).toBe(0);
    expect(await count(only.planId, 'billing_effects', 'type', 'REFUND_PAYMENT')).toBe(0);
  });
});
