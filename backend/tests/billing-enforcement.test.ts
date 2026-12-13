import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SCREEN_PERMISSIONS } from '@gestaonf/permissions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companyOperational } from '../src/accounts/account-policy.js';
import { accessUntil, startOfDaySP, todayInSaoPaulo } from '../src/billing/billing-calendar.js';
import { applyPlanClock } from '../src/billing/billing-clock.js';
import { planViewFor } from '../src/billing/billing-views.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { PRE_BILLING_REASON } from '../src/billing/billing.config.js';
import { CompaniesModule } from '../src/companies/companies.module.js';
import { UsersModule } from '../src/users/users.module.js';
import {
  presentMembership, requireMembershipPermission, requireMembershipPolicy, resolveCompanyList, resolveMemberships,
} from '../src/permissions/permission-resolver.js';
import { runWithContext } from '../src/database/tenant-context.js';
import { assertRequesterAllowed } from '../src/fiscal/nfse-requester.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { seedExemptPlan, setActivePlan } from './helpers/billing-seed.js';
import { appDatabaseOf, createHttpApp, createTestDatabase, roleClientsOf, seedCompany, seedMember } from './helpers/crm-test-env.js';
import { newCnpj } from './nfse-fixtures.js';
import { stubInvitationEmailEnv } from './helpers/users-test-kit.js';

// Spec Planos 17 "Enforcement". PERMANENTE (Q1): resolvedor, CompanyGuard, convites, RN-07 e contexto de RLS.
const PAST = new Date('2026-01-07T03:00:00Z');
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let companyB: string;
let collaboratorId: string;
let companiesApp: NestFastifyApplication;
let usersApp: NestFastifyApplication;
let ownerAuth: { authorization: string };
let collaboratorAuth: { authorization: string };

async function addCompany(name: string, options: { taxId?: string; planTaxId?: string | null; readOnly?: boolean } = {}) {
  const [{ id }] = await env.db.execute<{ id: string }>(sql`INSERT INTO companies (account_id, trade_name, tax_id) VALUES (${seed.accountId}, ${name}, ${options.taxId ?? null}) RETURNING id`);
  await env.db.execute(sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${id}, ${seed.ownerId}, 'OWNER')`);
  await seedExemptPlan(env.db, { accountId: seed.accountId, companyId: id, ownerId: seed.ownerId });
  if (options.planTaxId) await env.db.execute(sql`UPDATE company_plans SET tax_id = ${options.planTaxId} WHERE company_id = ${id}`);
  if (options.readOnly) await setActivePlan(env.db, id, { due: '2026-01-01', accessUntil: PAST });
  return id;
}

beforeAll(async () => {
  stubInvitationEmailEnv();
  env = await createTestDatabase('billing_enforcement');
  await env.migrate();
  seed = await seedCompany(env.db, 'Operacional A');
  companyB = await addCompany('Bloqueada B', { readOnly: true });
  collaboratorId = await seedMember(env.db, { accountId: seed.accountId, companyId: companyB }, 'COLLABORATOR', ['company.access', 'company.edit', 'sales.access', 'sales.create']);
  companiesApp = await createHttpApp(env.db, CompaniesModule);
  usersApp = await createHttpApp(env.db, UsersModule);
  ownerAuth = { authorization: `Bearer ${(await issueTokensAtCurrentVersion(companiesApp, seed.ownerId)).accessToken}` };
  collaboratorAuth = { authorization: `Bearer ${(await issueTokensAtCurrentVersion(companiesApp, collaboratorId)).accessToken}` };
});
afterAll(async () => { await companiesApp?.close(); await usersApp?.close(); await env?.drop(); });

const database = () => appDatabaseOf(env.db).db;
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { response?: { code?: string } }) => error.response?.code ?? 'SEM_CODIGO');

describe('resolvedor (Spec Planos 11.2, RN-23)', () => {
  it('titular: A operacional e B só leitura', async () => {
    const memberships = await resolveMemberships(database(), seed.ownerId, 'all');
    const access = new Map(memberships.map(m => [m.actor.companyId, m.actor.access]));
    expect(access.get(seed.companyId)).toBe('OPERATIONAL');
    expect(access.get(companyB)).toBe('READ_ONLY');
  });

  it('colaborador só com empresa só leitura está travado: resolve vazio e a lista sai LOCKED', async () => {
    expect(await resolveMemberships(database(), collaboratorId, 'all')).toEqual([]);
    const list = await resolveCompanyList(database(), collaboratorId);
    expect(list.map(entry => ({ companyId: entry.membership.actor.companyId, access: entry.access }))).toEqual([{ companyId: companyB, access: 'LOCKED' }]);
  });

  it('em só leitura as permissões apresentadas se reduzem às chaves de tela', async () => {
    const memberships = await resolveMemberships(database(), seed.ownerId, [companyB]);
    const present = presentMembership(memberships[0]);
    expect(present.permissions.length).toBeGreaterThan(0);
    expect(present.permissions.every(key => SCREEN_PERMISSIONS.has(key))).toBe(true);
    expect(present.permissions).not.toContain('sales.create');
  });

  it('requireMembershipPermission: write em só leitura rejeita COMPANY_READ_ONLY; read resolve', async () => {
    expect(await codeOf(requireMembershipPermission(database(), seed.ownerId, companyB, 'company.edit', 'teste', 'write'))).toBe('COMPANY_READ_ONLY');
    expect(await codeOf(requireMembershipPermission(database(), seed.ownerId, companyB, 'company.edit', 'teste', 'download'))).toBe('COMPANY_READ_ONLY');
    await expect(requireMembershipPermission(database(), seed.ownerId, companyB, 'company.edit', 'teste', 'read')).resolves.toMatchObject({ actor: { access: 'READ_ONLY' } });
  });

  it('bloqueio entre o guard e a escrita: a revalidação dentro da transação nega', async () => {
    const companyX = await addCompany('Vai bloquear');
    const before = await resolveMemberships(database(), seed.ownerId, [companyX]);
    expect(before[0].actor.access).toBe('OPERATIONAL');
    // A continua operacional, então o titular segue destravado e o erro esperado é COMPANY_READ_ONLY (não BILLING_REQUIRED).
    await setActivePlan(env.db, companyX, { due: '2026-01-01', accessUntil: PAST });
    // Dentro de transação o resolvedor roda sob o contexto dela (Spec RLS 01, R9): o da requisição, com a empresa do guard.
    const outcome = await codeOf(runWithContext({ kind: 'user', userId: seed.ownerId, companyIds: [companyX] }, () =>
      database().transaction(tx => requireMembershipPolicy(tx, seed.ownerId, companyX, { kind: 'member' }, 'teste', 'write'))));
    expect(outcome).toBe('COMPANY_READ_ONLY');
  });
});

describe('solicitante de NFS-e travado (RN-26)', () => {
  const MESSAGE = 'O solicitante não possui mais permissão fiscal na empresa ativa.';
  let issuer: string;
  beforeAll(async () => {
    issuer = await seedMember(env.db, { accountId: seed.accountId, companyId: companyB }, 'COLLABORATOR', ['company.access', 'sales.access', 'sales.nfse_issue']);
  });
  const rejection = (promise: Promise<unknown>) => promise.then(() => null, (error: Error) => error.message);

  it('colaborador travado de B com sales.nfse_issue termina o que pediu; o corte continua valendo para HTTP', async () => {
    await expect(assertRequesterAllowed(database(), companyB, issuer, 'sales.nfse_issue')).resolves.toBeUndefined();
    expect(await resolveMemberships(database(), issuer, [companyB])).toEqual([]);
  });
  it('sem sales.nfse_issue o worker recusa', async () => {
    expect(await rejection(assertRequesterAllowed(database(), companyB, collaboratorId, 'sales.nfse_issue'))).toBe(MESSAGE);
  });
  it('com o vínculo INACTIVE o worker recusa', async () => {
    await env.db.execute(sql`UPDATE company_users SET status = 'INACTIVE' WHERE company_id = ${companyB} AND user_id = ${issuer}`);
    expect(await rejection(assertRequesterAllowed(database(), companyB, issuer, 'sales.nfse_issue'))).toBe(MESSAGE);
    await env.db.execute(sql`UPDATE company_users SET status = 'ACTIVE' WHERE company_id = ${companyB} AND user_id = ${issuer}`);
  });
  it('empresa só com plano EXPIRED (não legível) também recusa', async () => {
    const expired = await addCompany('Expirada E');
    await env.db.execute(sql`UPDATE company_plans SET state = 'EXPIRED', tax_id = '11222333000181', tax_id_exception = true WHERE company_id = ${expired}`);
    const member = await seedMember(env.db, { accountId: seed.accountId, companyId: expired }, 'COLLABORATOR', ['company.access', 'sales.access', 'sales.nfse_issue']);
    expect(await rejection(assertRequesterAllowed(database(), expired, member, 'sales.nfse_issue'))).toBe(MESSAGE);
  });
});

describe('HTTP: CompanyGuard e travado (Spec Planos 11.3)', () => {
  it('PATCH em empresa só leitura dá 403 COMPANY_READ_ONLY; GET dá 200', async () => {
    const patch = await companiesApp.inject({ method: 'PATCH', url: '/companies/current', headers: { ...ownerAuth, 'x-company-id': companyB }, payload: { tradeName: 'Novo nome' } });
    expect(patch.statusCode).toBe(403);
    expect(patch.json()).toMatchObject({ code: 'COMPANY_READ_ONLY' });
    const get = await companiesApp.inject({ method: 'GET', url: '/companies/current', headers: { ...ownerAuth, 'x-company-id': companyB } });
    expect(get.statusCode).toBe(200);
  });

  it('usuário travado: GET /companies lista LOCKED e as rotas da empresa dão 403 BILLING_REQUIRED', async () => {
    const list = await companiesApp.inject({ method: 'GET', url: '/companies', headers: collaboratorAuth });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject([{ id: companyB, access: 'LOCKED' }]);
    const current = await companiesApp.inject({ method: 'GET', url: '/companies/current', headers: { ...collaboratorAuth, 'x-company-id': companyB } });
    expect(current.statusCode).toBe(403);
    expect(current.json()).toMatchObject({ code: 'BILLING_REQUIRED' });
  });

  it('o contexto de RLS recebe só a empresa legível da requisição', async () => {
    const contexts: string[] = [];
    const listener = (entry: { query: string }) => { if (entry.query.includes('app.company_ids')) contexts.push(entry.query); };
    roleClientsOf(env.db).appListeners.add(listener);
    try {
      const response = await companiesApp.inject({ method: 'GET', url: '/companies/current', headers: { ...ownerAuth, 'x-company-id': companyB } });
      expect(response.statusCode).toBe(200);
    } finally { roleClientsOf(env.db).appListeners.delete(listener); }
    expect(contexts.length).toBeGreaterThan(0);
    // O resolvedor abre antes um contexto sem empresas (bootstrap dos vínculos pelo DEFINER); todo o resto só vê a empresa legível.
    expect(contexts.every(query => query.includes(`app.company_ids = '{${companyB}}'`) || query.includes(`app.company_ids = '{}'`))).toBe(true);
    expect(contexts.some(query => query.includes(`app.company_ids = '{${companyB}}'`))).toBe(true);
  });
});

describe('RN-07: CNPJ preso ao plano', () => {
  const patchTaxId = (companyId: string, taxId: string) => companiesApp.inject({ method: 'PATCH', url: '/companies/current', headers: { ...ownerAuth, 'x-company-id': companyId }, payload: { taxId } });

  it('empresa com CNPJ e plano: trocar dá 409 TAX_ID_LOCKED', async () => {
    const original = newCnpj();
    const company = await addCompany('Com CNPJ', { taxId: original, planTaxId: original });
    const response = await patchTaxId(company, newCnpj());
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'TAX_ID_LOCKED' });
  });

  it('legada sem CNPJ preenche uma vez no plano; a segunda troca é recusada', async () => {
    const company = await addCompany('Legada');
    const first = newCnpj();
    expect((await patchTaxId(company, first)).statusCode).toBe(200);
    const [plan] = await env.db.execute<{ tax_id: string }>(sql`SELECT tax_id FROM company_plans WHERE company_id = ${company}`);
    expect(plan.tax_id).toBe(first);
    const second = await patchTaxId(company, newCnpj());
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'TAX_ID_LOCKED' });
  });

  it('CNPJ já usado por outro plano, sem exceção: 409 TAX_ID_IN_USE', async () => {
    const taken = newCnpj();
    await addCompany('Dona do CNPJ', { taxId: taken, planTaxId: taken });
    const company = await addCompany('Legada 2');
    const response = await patchTaxId(company, taken);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'TAX_ID_IN_USE' });
  });
});

describe('convites só para empresas operacionais (Spec Planos 11.3)', () => {
  const invite = (companyIds: string[]) => usersApp.inject({ method: 'POST', url: `/accounts/${seed.accountId}/user-invitations`,
    headers: { ...ownerAuth, 'idempotency-key': randomUUID() }, payload: { name: 'Convidado', email: `delivered+${randomUUID().slice(0, 8)}@resend.dev`, companyIds } });

  it('empresa só leitura: 403 COMPANY_READ_ONLY; operacional: 202', async () => {
    const readOnly = await invite([companyB]);
    expect(readOnly.statusCode).toBe(403);
    expect(readOnly.json()).toMatchObject({ code: 'COMPANY_READ_ONLY' });
    const operational = await invite([seed.companyId]);
    expect(operational.statusCode).toBe(202);
  });
});

// E18 (Spec Planos 16 itens 2 e 4, RN-05): pré-cobrança com a cobrança desligada. PERMANENTE (Q1).
describe('pré-cobrança com BILLING_ENABLED=false (E18)', () => {
  const originalFlag = process.env.BILLING_ENABLED;
  const setFlag = (value: 'true' | 'false') => { process.env.BILLING_ENABLED = value; };
  afterAll(() => { if (originalFlag === undefined) delete process.env.BILLING_ENABLED; else process.env.BILLING_ENABLED = originalFlag; });

  const post = (payload: Record<string, unknown>) => companiesApp.inject({ method: 'POST', url: '/companies', headers: ownerAuth, payload });
  const planOf = async (companyId: string) => (await env.db.execute<{ id: string; state: string; exempt_reason: string | null; tax_id: string; version: number }>(
    sql`SELECT id, state, exempt_reason, tax_id, version FROM company_plans WHERE company_id = ${companyId}`))[0];
  const eventCount = async (planId: string, type: string) => (await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM billing_plan_events WHERE plan_id = ${planId} AND event_type = ${type}`))[0].n;
  const companyCount = async () => (await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM companies WHERE account_id = ${seed.accountId}`))[0].n;
  const planCount = async () => (await env.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM company_plans WHERE account_id = ${seed.accountId}`))[0].n;
  const firstTaxId = newCnpj();
  let firstCompanyId = '';

  it('T1: sem vaga e com CNPJ, cria a empresa com plano EXEMPT de pré-cobrança e evento', async () => {
    setFlag('false');
    const response = await post({ tradeName: 'Pré 1', taxId: firstTaxId });
    expect(response.statusCode).toBe(201);
    firstCompanyId = response.json().id;
    expect(response.json()).toMatchObject({ access: 'OPERATIONAL' });
    const plan = await planOf(firstCompanyId);
    expect(plan).toMatchObject({ state: 'EXEMPT', exempt_reason: PRE_BILLING_REASON, tax_id: firstTaxId });
    expect(await eventCount(plan.id, 'PRE_BILLING_EXEMPT')).toBe(1);
    const list = await companiesApp.inject({ method: 'GET', url: '/companies', headers: ownerAuth });
    const mine = list.json().find((item: { id: string }) => item.id === firstCompanyId);
    expect(mine).toMatchObject({ access: 'OPERATIONAL', billing: { standing: 'EXEMPT', standingLabel: 'Liberado', noticeKind: null } });
  });

  it('T2: sem CNPJ, 400 TAX_ID_REQUIRED e nada é criado', async () => {
    setFlag('false');
    const [companies, plans] = [await companyCount(), await planCount()];
    const response = await post({ tradeName: 'Pré sem CNPJ' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'TAX_ID_REQUIRED', message: 'Informe o CNPJ da empresa.' });
    expect([await companyCount(), await planCount()]).toEqual([companies, plans]);
  });

  it('T3: CNPJ em plano vigente, 409 TAX_ID_IN_USE e a empresa não é criada', async () => {
    setFlag('false');
    const [companies, plans] = [await companyCount(), await planCount()];
    const response = await post({ tradeName: 'Pré repetida', taxId: firstTaxId });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'TAX_ID_IN_USE' });
    expect([await companyCount(), await planCount()]).toEqual([companies, plans]);
  });

  it('T4: com a cobrança ligada, o mesmo POST dá 403 PLAN_REQUIRED', async () => {
    setFlag('true');
    const response = await post({ tradeName: 'Sem vaga', taxId: newCnpj() });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'PLAN_REQUIRED' });
  });

  it('T5: com a cobrança desligada, GET /billing/plans dá 503 BILLING_DISABLED', async () => {
    setFlag('false');
    @Module({ imports: [BillingModule] }) class BillingOff {}
    const billingApp = await createHttpApp(env.db, BillingOff);
    try {
      const headers = { authorization: `Bearer ${(await issueTokensAtCurrentVersion(billingApp, seed.ownerId)).accessToken}` };
      const response = await billingApp.inject({ method: 'GET', url: '/billing/plans', headers });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: 'BILLING_DISABLED' });
    } finally { await billingApp.close(); }
  });

  describe('ativação (Plan 8.4, Passo 2b)', () => {
    const today = todayInSaoPaulo(new Date());
    const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const at = (date: string) => new Date(startOfDaySP(date).getTime() + 12 * 3_600_000);
    const pre = new Set<string>();
    let backfillId = '';
    let manualId = '';
    let versions = new Map<string, number>();

    // O SQL do Passo 2b, como o Pedro o roda: com a conexão de dono (env.db), porque só o dono executa billing_end_exemption.
    const convert = () => env.db.execute(sql`SELECT billing_end_exemption(id) FROM company_plans WHERE state = 'EXEMPT' AND exempt_reason = 'Cadastro antes da ativação da cobrança' ORDER BY created_at`);
    const withoutTaxId = async () => (await env.db.execute<{ total: number; sem_cnpj: number }>(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE tax_id IS NULL)::int AS sem_cnpj
      FROM company_plans WHERE state = 'EXEMPT' AND exempt_reason = 'Cadastro antes da ativação da cobrança'`))[0];
    const versionOf = async (id: string) => (await env.db.execute<{ version: number }>(sql`SELECT version FROM company_plans WHERE id = ${id}`))[0].version;

    it('T6: converte só os planos de pré-cobrança e é idempotente', async () => {
      setFlag('false');
      const second = await post({ tradeName: 'Pré 2', taxId: newCnpj() });
      expect(second.statusCode).toBe(201);
      for (const id of [firstCompanyId, second.json().id as string]) pre.add((await planOf(id)).id);
      backfillId = await addCompany('Backfill');
      await env.db.execute(sql`UPDATE company_plans SET exempt_reason = 'Migração: empresa existente antes da cobrança' WHERE company_id = ${backfillId}`);
      manualId = await addCompany('Manual', { taxId: newCnpj() });
      await setActivePlan(env.db, manualId, { due: addDays(today, 10), accessUntil: accessUntil(addDays(today, 10)) });
      await env.db.execute(sql`SELECT billing_set_exempt(id, 'Piloto de produção') FROM company_plans WHERE company_id = ${manualId}`);
      const others = [(await planOf(backfillId)).id, (await planOf(manualId)).id];
      versions = new Map(await Promise.all(others.map(async id => [id, await versionOf(id)] as const)));

      expect(await withoutTaxId()).toMatchObject({ sem_cnpj: 0 });
      await convert();
      for (const id of pre) {
        const [row] = await env.db.execute<Record<string, unknown>>(sql`SELECT state, debit_mode, anchor_day, paid_through_date::text AS paid, current_due_date::text AS due, access_until, exempt_reason FROM company_plans WHERE id = ${id}`);
        expect(row).toMatchObject({ state: 'ACTIVE', debit_mode: 'MANUAL', anchor_day: Number(today.slice(8)), paid: today, due: today, exempt_reason: null });
        expect(new Date(row.access_until as Date).toISOString()).toBe(accessUntil(today).toISOString());
        expect(await eventCount(id, 'EXEMPTION_ENDED')).toBe(1);
      }
      for (const [id, version] of versions) expect(await versionOf(id)).toBe(version);
      expect((await planOf(backfillId)).state).toBe('EXEMPT');
      expect((await planOf(manualId)).state).toBe('EXEMPT');
      expect((await withoutTaxId()).total).toBe(0);

      const before = new Map(await Promise.all([...pre].map(async id => [id, await versionOf(id)] as const)));
      expect(await convert()).toHaveLength(0);
      for (const [id, version] of before) expect(await versionOf(id)).toBe(version);
      for (const [id, version] of versions) expect(await versionOf(id)).toBe(version);
    });

    it('T7: depois da conversão, a régua vale (D, D+5, D+6) e alternar a flag não muda o vencimento', async () => {
      const planId = [...pre][0];
      const companyId = (await env.db.execute<{ company_id: string }>(sql`SELECT company_id FROM company_plans WHERE id = ${planId}`))[0].company_id;
      const viewAt = (date: string) => runWithContext({ kind: 'user', userId: seed.ownerId, companyIds: [companyId] }, () => planViewFor(database(), planId, seed.ownerId, at(date)));
      const operationalAt = async (date: string) => (await env.db.execute<{ ok: boolean }>(sql`SELECT ${companyOperational(sql`${companyId}::uuid`, sql`${at(date).toISOString()}::timestamptz`)} AS ok`))[0].ok;

      const due = await viewAt(today);
      expect(due).toMatchObject({ noticeKind: 'DUE_TODAY_MANUAL' });
      expect(due?.actions.pay).toBe(true);
      expect(await operationalAt(today)).toBe(true);
      expect(await viewAt(addDays(today, 5))).toMatchObject({ noticeKind: 'OVERDUE_LAST_DAY' });
      expect(await operationalAt(addDays(today, 5))).toBe(true);
      expect(await viewAt(addDays(today, 6))).toMatchObject({ standing: 'BLOCKED' });
      expect(await operationalAt(addDays(today, 6))).toBe(false);

      const dueDate = async () => (await env.db.execute<{ due: string }>(sql`SELECT current_due_date::text AS due FROM company_plans WHERE id = ${planId}`))[0].due;
      const before = await dueDate();
      for (const flag of ['true', 'false', 'true'] as const) {
        setFlag(flag);
        await env.db.transaction(tx => applyPlanClock(tx, planId, at(today)));
        expect(await dueDate()).toBe(before);
      }
      expect(before).toBe(today);
    });
  });
});
