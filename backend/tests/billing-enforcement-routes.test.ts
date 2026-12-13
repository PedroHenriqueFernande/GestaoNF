import 'reflect-metadata';
import { Module, RequestMethod, type Type } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { featureModules } from '../src/app.module.js';
import { CompanyGuard } from '../src/auth/access.guard.js';
import { CompanyScopeGuard } from '../src/auth/company-scope.guard.js';
import { downloadOf, readOnlySafeOf } from '../src/permissions/permission.decorators.js';
import { issueTokensAtCurrentVersion } from './helpers/auth-test-kit.js';
import { seedExemptPlan, setActivePlan } from './helpers/billing-seed.js';
import { createHttpApp, createTestDatabase, seedCompany } from './helpers/crm-test-env.js';

// Spec Planos 11.3 e 17: varredura de todas as rotas de featureModules. PERMANENTE (Q1).
type Route = { id: string; method: string; path: string; handler: unknown; guards: unknown[] };

function controllersOf(entry: unknown, seen = new Set<unknown>()): Type[] {
  const resolved = typeof entry === 'object' && entry && 'forwardRef' in entry ? (entry as { forwardRef: () => unknown }).forwardRef() : entry;
  const target = typeof resolved === 'function' ? resolved : (resolved as { module?: unknown } | null)?.module;
  if (typeof target !== 'function' || seen.has(target)) return [];
  seen.add(target);
  const own = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, target) ?? []) as Type[];
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, target) ?? []) as unknown[];
  return [...own, ...imports.flatMap(child => controllersOf(child, seen))];
}

function routesOf(controller: Type): Route[] {
  const base = [Reflect.getMetadata(PATH_METADATA, controller)].flat()[0] ?? '';
  const classGuards = (Reflect.getMetadata(GUARDS_METADATA, controller) ?? []) as unknown[];
  return Object.getOwnPropertyNames(controller.prototype).flatMap(name => {
    const handler = controller.prototype[name];
    if (name === 'constructor' || typeof handler !== 'function' || Reflect.getMetadata(METHOD_METADATA, handler) === undefined) return [];
    const sub = [Reflect.getMetadata(PATH_METADATA, handler)].flat()[0] ?? '';
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
    const path = `/${[base, sub].filter(Boolean).join('/')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
    return [{ id: `${controller.name}.${name}`, method, path, handler, guards: [...classGuards, ...((Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[])] }];
  });
}

const ROUTES = [...new Set(featureModules.flatMap(module => controllersOf(module)))].flatMap(routesOf);
const companyRoutes = ROUTES.filter(route => route.guards.includes(CompanyGuard));
const scopeRoutes = ROUTES.filter(route => route.guards.includes(CompanyScopeGuard));
const url = (path: string) => path.replace(/:[A-Za-z]+/g, () => randomUUID());

/** Nomes de arquivo que não são download, cada um com motivo (Spec Planos 11.3). */
const NOT_DOWNLOAD = new Map<string, string>([
  ['NfseXmlExportController.summary', 'resumo em JSON da quantidade de XMLs do período; o arquivo sai na rota xml-export com @Download()'],
  ['NfseXmlExportController.list', 'listagem em JSON dos XMLs do período; o arquivo sai na rota xml-export com @Download()'],
]);
/** Rotas com @ReadOnlySafe(), cada uma com motivo (Spec Planos 11.3 e 11.5). */
const READ_ONLY_SAFE = new Map<string, string>([
  ['NfseController.reconcile', 'RN-26: termina a DPS já pedida'],
  ['NfseController.reconcileEvent', 'RN-26: termina o evento já pedido'],
  ['SupportController.send', 'Spec 11.5: conversa; ferramentas filtradas por mode'],
  ['SupportController.reset', 'Spec 11.5: limpa só a conversa do usuário'],
]);
/** Rotas não-GET sem CompanyGuard, cada uma com motivo: auth, perfil, contratação, convites, públicas e webhooks. */
const NON_COMPANY_WRITES = new Map<string, string>([
  ['AuthController.login', 'autenticação: ainda não há usuário nem empresa'],
  ['AuthController.refresh', 'autenticação: renova a sessão do usuário'],
  ['AuthController.logout', 'autenticação: encerra a sessão do usuário'],
  ['AccountAccessController.changePassword', 'perfil: senha do próprio usuário, sem dado de empresa'],
  ['AccountAccessController.revokeOthers', 'perfil: sessões do próprio usuário, sem dado de empresa'],
  ['AccountAccessController.requestPasswordReset', 'público: recuperação de senha'],
  ['AccountAccessController.confirmPasswordReset', 'público: recuperação de senha'],
  ['AccountAccessController.register', 'público: cadastro de usuário'],
  ['AccountAccessController.resendSignupCode', 'público: cadastro de usuário'],
  ['AccountAccessController.verifySignup', 'público: cadastro de usuário'],
  ['ResendWebhookController.webhook', 'webhook do Resend, autenticado por assinatura'],
  ['CompaniesController.create', 'cria empresa: sem empresa de contexto; o consumo da vaga é atômico no serviço (RN-05)'],
  ['AccountsController.create', 'contratação: opera a conta do titular, sem empresa; não concede acesso (Spec Planos 11.7)'],
  ['NfseRejectionsController.acknowledge', 'o usuário dispensa o próprio aviso de recusa; vale em só leitura porque a NFS-e já pedida termina e avisa (RN-26)'],
  ['MetaWebhookController.receive', 'webhook da Meta, autenticado por assinatura; o worker revalida a empresa'],
  ['WahaWebhookController.receive', 'webhook do WAHA, autenticado por segredo; o worker revalida a empresa'],
  ['PublicFormsController.submit', 'formulário público: a disponibilidade da empresa é checada no serviço (companyOperational)'],
  ['UsersController.create', 'convite: assertCompaniesOperational no serviço (Spec Planos 11.3)'],
  ['UsersController.resend', 'convite: reenvio de convite já criado, sem dado de empresa'],
  ['UsersController.invitationAccess', 'convite: assertCompaniesOperational nas empresas acrescentadas (Spec Planos 11.3)'],
  ['UsersController.revoke', 'convite: revogar só reduz acesso'],
  ['UsersController.access', 'gestão de acesso: assertCompaniesOperational nas empresas acrescentadas (Spec Planos 11.3)'],
  ['UsersController.deactivate', 'gestão de acesso: desativar só reduz acesso'],
  ['InvitationAcceptanceController.preview', 'público: aceite de convite por token'],
  ['InvitationAcceptanceController.acceptNew', 'público: aceite de convite por token (a aceitação não muda, Spec Planos 11.3)'],
  ['InvitationAcceptanceController.acceptExisting', 'aceite de convite por token (a aceitação não muda, Spec Planos 11.3)'],
  ['ProfileController.begin', 'perfil: avatar do próprio usuário, sem dado de empresa'],
  ['ProfileController.complete', 'perfil: avatar do próprio usuário, sem dado de empresa'],
  ['ProfileController.patch', 'perfil: dados do próprio usuário, sem dado de empresa'],
  ['BillingController.checkout', 'titular sem empresa ou travado precisa contratar (RN-02); titularidade por recurso (Spec Planos 13)'],
  ['BillingController.pay', 'idem; o plano é conferido pelo titular da contratação'],
  ['BillingController.cancel', 'idem'],
  ['BillingController.undo', 'idem'],
  ['BillingWebhookController.receive', 'público com token, sem dados de empresa na requisição (Spec Planos 9)'],
]);

describe('fitness de rotas (Spec Planos 11.3)', () => {
  it('a varredura enxerga as rotas de empresa, de escopo e os downloads marcados', () => {
    expect(companyRoutes.length).toBeGreaterThan(100);
    expect(scopeRoutes.length).toBeGreaterThan(5);
    expect([...companyRoutes, ...scopeRoutes].filter(route => downloadOf(route.handler)).length).toBeGreaterThanOrEqual(11);
  });
  it('GET com nome de arquivo tem @Download() ou exceção justificada', () => {
    const suspicious = [...companyRoutes, ...scopeRoutes].filter(route => route.method === 'GET' && /pdf|xml|csv|export|download|access/i.test(route.path));
    expect(suspicious.filter(route => !downloadOf(route.handler) && !NOT_DOWNLOAD.has(route.id)).map(route => route.id)).toEqual([]);
  });
  it('rota com @ReadOnlySafe() está na lista justificada', () => {
    expect(ROUTES.filter(route => readOnlySafeOf(route.handler)).map(route => route.id).sort()).toEqual([...READ_ONLY_SAFE.keys()].sort());
  });
  it('rota não-GET sem CompanyGuard está na lista justificada', () => {
    const writes = ROUTES.filter(route => !['GET', 'HEAD', 'OPTIONS'].includes(route.method) && !route.guards.includes(CompanyGuard));
    expect(writes.filter(route => !NON_COMPANY_WRITES.has(route.id)).map(route => `${route.id} ${route.method} ${route.path}`)).toEqual([]);
  });
});

describe('varredura HTTP com empresa só leitura e usuário travado (Spec Planos 17)', () => {
  let env: Awaited<ReturnType<typeof createTestDatabase>>;
  let app: NestFastifyApplication;
  let owner: { authorization: string };
  let locked: { authorization: string };
  let readOnlyCompany: string;

  beforeAll(async () => {
    env = await createTestDatabase('billing_routes');
    await env.migrate();
    const seed = await seedCompany(env.db, 'Operacional');
    const [{ id }] = await env.db.execute<{ id: string }>(sql`INSERT INTO companies (account_id, trade_name) VALUES (${seed.accountId}, 'Bloqueada') RETURNING id`);
    readOnlyCompany = id;
    await env.db.execute(sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${id}, ${seed.ownerId}, 'OWNER')`);
    await seedExemptPlan(env.db, { accountId: seed.accountId, companyId: id, ownerId: seed.ownerId });
    await setActivePlan(env.db, id, { due: '2026-01-01', accessUntil: new Date('2026-01-07T03:00:00Z') });
    const lockedSeed = await seedCompany(env.db, 'Só desta pessoa');
    await setActivePlan(env.db, lockedSeed.companyId, { due: '2026-01-01', accessUntil: new Date('2026-01-07T03:00:00Z') });
    @Module({ imports: featureModules }) class AllFeatures {}
    app = await createHttpApp(env.db, AllFeatures);
    owner = { authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, seed.ownerId)).accessToken}` };
    locked = { authorization: `Bearer ${(await issueTokensAtCurrentVersion(app, lockedSeed.ownerId)).accessToken}` };
  });
  afterAll(async () => { await app?.close(); await env?.drop(); });

  it('só leitura: escrita e download dão COMPANY_READ_ONLY; leitura não', async () => {
    const wrong: string[] = [];
    for (const route of companyRoutes) {
      const response = await app.inject({ method: route.method as 'GET', url: url(route.path), headers: { ...owner, 'x-company-id': readOnlyCompany }, payload: route.method === 'GET' ? undefined : {} });
      const code = response.statusCode === 403 ? response.json().code : null;
      const blocked = downloadOf(route.handler) || (!['GET', 'HEAD', 'OPTIONS'].includes(route.method) && !readOnlySafeOf(route.handler));
      if (blocked !== (code === 'COMPANY_READ_ONLY')) wrong.push(`${route.id} ${route.method} ${route.path} -> ${response.statusCode} ${code ?? ''}`);
    }
    expect(wrong).toEqual([]);
  });

  it('travado: toda rota de empresa dá BILLING_REQUIRED; /companies lista LOCKED', async () => {
    const wrong: string[] = [];
    for (const route of [...companyRoutes, ...scopeRoutes]) {
      const response = await app.inject({ method: route.method as 'GET', url: `${url(route.path)}${route.guards.includes(CompanyScopeGuard) ? '?companies=all' : ''}`, headers: { ...locked, 'x-company-id': randomUUID() }, payload: route.method === 'GET' ? undefined : {} });
      if (response.statusCode !== 403 || response.json().code !== 'BILLING_REQUIRED') wrong.push(`${route.id} -> ${response.statusCode}`);
    }
    expect(wrong).toEqual([]);
    const list = await app.inject({ method: 'GET', url: '/companies', headers: locked });
    expect(list.statusCode).toBe(200);
    expect(list.json().map((company: { access: string }) => company.access)).toEqual(['LOCKED']);
    // Spec Planos 9 e 16: o usuário travado precisa da oferta e dos próprios planos para contratar (RN-02).
    const offer = await app.inject({ method: 'GET', url: '/billing/offer' });
    expect(offer.statusCode).toBe(200);
    const plans = await app.inject({ method: 'GET', url: '/billing/plans', headers: locked });
    expect([200, 503]).toContain(plans.statusCode); // 503 BILLING_DISABLED sem configuração no ambiente do teste
    expect(plans.json().code).not.toBe('BILLING_REQUIRED');
  });
});
