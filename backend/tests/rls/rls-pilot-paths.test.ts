// backend/tests/rls/rls-pilot-paths.test.ts
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import * as s from '@gestaonf/database/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '../../src/auth/auth.module.js';
import { CrmPolicyService } from '../../src/crm/crm-policy.service.js';
import { CustomersModule } from '../../src/customers/customers.module.js';
import { CustomersService } from '../../src/customers/customers.service.js';
import { listCustomersSchema } from '../../src/customers/customers.schemas.js';
import { ServicesModule } from '../../src/services/services.module.js';
import { ReportsModule } from '../../src/reports/reports.module.js';
import { ReportsReadService } from '../../src/reports/reports-read.service.js';
import { reportFiltersSchema } from '../../src/reports/reports.schemas.js';
import { resolveActor } from '../../src/permissions/permission-resolver.js';
import { SupportActionsService } from '../../src/support/support-actions.service.js';
import { SupportModule } from '../../src/support/support.module.js';
import { customerDraftTool } from '../../src/support/tools/customer-draft.tool.js';
import type { ToolContext } from '../../src/support/tools/tool-types.js';
import { appDatabaseOf, createHttpApp, createTestDatabase } from '../helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { asCompany, asUser } from './context-kit.js';
import { expectPgError } from './pg-error.js';
import { seedPilot, seedSiblingCompany } from './pilot-seed.js';

@Module({ imports: [AuthModule, CustomersModule, ServicesModule, ReportsModule, SupportModule] })
class PilotFeature {}

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let pilot: Awaited<ReturnType<typeof seedPilot>>;
let extraCompanyId: string;

async function headers(userId: string, companyId?: string) {
  const { accessToken } = await issueTokensAtCurrentVersion(app, userId);
  return { authorization: `Bearer ${accessToken}`, ...(companyId ? { 'x-company-id': companyId } : {}) };
}
const ids = (body: { items: { id: string }[] }) => body.items.map((item) => item.id).sort();

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  vi.stubEnv('SUPPORT_AI_ENABLED', 'false');
  env = await createTestDatabase('rls_paths');
  await env.migrate();
  pilot = await seedPilot(env.db);
  extraCompanyId = await seedSiblingCompany(env.db, pilot.a);
  app = await createHttpApp(env.db, PilotFeature);
});
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

describe('T-E1: HTTP de clientes', () => {
  it('a listagem traz só a empresa do cabeçalho', async () => {
    const res = await app.inject({ method: 'GET', url: '/customers', headers: await headers(pilot.a.ownerId, pilot.a.companyId) });
    expect(res.statusCode).toBe(200);
    expect(ids(res.json())).toEqual([pilot.a.customerId]);
  });
  it('id de outra empresa responde 404', async () => {
    const res = await app.inject({ method: 'GET', url: `/customers/${pilot.b.customerId}`, headers: await headers(pilot.a.ownerId, pilot.a.companyId) });
    expect(res.statusCode).toBe(404);
  });
  it('o banco restringe mesmo quando o serviço pede outra empresa', async () => {
    const service = app.get(CustomersService);
    const input = listCustomersSchema.parse({});
    const result = await asCompany(pilot.a.companyId, pilot.a.ownerId, () => service.listForCompanies([pilot.a.companyId, pilot.b.companyId], input));
    expect(ids(result)).toEqual([pilot.a.customerId]);
    await expectPgError(asUser(pilot.a.ownerId, () => service.list(pilot.a.companyId, input)), '42501', 'rls_company_context_missing');
  });
  it('overview: o contexto leva exatamente as empresas escolhidas', async () => {
    const auth = await headers(pilot.a.ownerId);
    const both = await app.inject({ method: 'GET', url: `/customers/overview?companyIds=${pilot.a.companyId},${extraCompanyId}`, headers: auth });
    expect(both.statusCode).toBe(200);
    expect(both.json().items).toHaveLength(2);
    const one = await app.inject({ method: 'GET', url: `/customers/overview?companyIds=${pilot.a.companyId}`, headers: auth });
    expect(ids(one.json())).toEqual([pilot.a.customerId]);
  });
});

describe('T-E4: ferramenta de rascunho do suporte', () => {
  const actions = { prepare: async () => ({ type: 'probe' }) } as unknown as SupportActionsService;
  const ctxFor = (companyId: string) => ({ companyId, userId: pilot.a.ownerId, conversationId: randomUUID(), messageId: randomUUID() }) as unknown as ToolContext;
  const args = { name: 'Novo', tradeName: null, taxId: '11222333000181', email: null, phone: null, cityName: null, stateCode: null, notes: null };

  it('na própria empresa, o CPF/CNPJ existente é duplicado', async () => {
    const tool = customerDraftTool(actions, appDatabaseOf(env.db));
    const result = await asCompany(pilot.a.companyId, pilot.a.ownerId, () => tool.run(ctxFor(pilot.a.companyId), args));
    expect(result.output.ok).toBe(false);
  });
  it('a linha de B não aparece sob o contexto de A, mesmo se o código pedir B', async () => {
    const tool = customerDraftTool(actions, appDatabaseOf(env.db));
    const result = await asCompany(pilot.a.companyId, pilot.a.ownerId, () => tool.run(ctxFor(pilot.b.companyId), args));
    expect(result.output.ok).toBe(true);
  });
  it('sem contexto, falha em vez de concluir "não duplicado"', async () => {
    const tool = customerDraftTool(actions, appDatabaseOf(env.db));
    await expectPgError(tool.run(ctxFor(pilot.a.companyId), args), '42501', 'rls_context_missing');
  });
  it('CREATE_CUSTOMER confirmado pela rota grava em A', async () => {
    const actor = await resolveActor(appDatabaseOf(env.db).db, pilot.a.ownerId, pilot.a.companyId);
    if (!actor) throw new Error('titular A sem acesso');
    // Conversa e mensagem do suporte pelo administrador; o cartão da ação precisa estar na mensagem para a confirmação.
    const [conversation] = await env.db.insert(s.supportConversations).values({ companyId: pilot.a.companyId, userId: pilot.a.ownerId }).returning();
    const [message] = await env.db.insert(s.supportMessages).values({ conversationId: conversation.id, companyId: pilot.a.companyId, role: 'assistant', blocks: [] }).returning();
    const draft = { companyId: pilot.a.companyId, userId: pilot.a.ownerId, actor, conversationId: conversation.id, messageId: message.id };
    const block = await asCompany(pilot.a.companyId, pilot.a.ownerId, () => app.get(SupportActionsService).prepare(draft, 'CREATE_CUSTOMER', { name: 'Cliente do suporte' }));
    await env.db.update(s.supportMessages).set({ blocks: [block] }).where(eq(s.supportMessages.id, message.id));
    const res = await app.inject({ method: 'POST', url: `/support/actions/${block.actionId}/confirm`, headers: await headers(pilot.a.ownerId, pilot.a.companyId) });
    expect(res.statusCode).toBe(200);
    expect(res.json().block.status).toBe('CONFIRMED');
    const rows = await env.db.select({ id: s.customers.id }).from(s.customers)
      .where(and(eq(s.customers.companyId, pilot.a.companyId), eq(s.customers.name, 'Cliente do suporte')));
    expect(rows).toHaveLength(1);
    // O cliente criado acima não pode contaminar F6 (listas de A com um só cliente) nem o total de 52 do T-E1 "all".
    await env.db.delete(s.customers).where(eq(s.customers.id, rows[0].id));
  });
});

describe('T-E5: relatórios', () => {
  it('SQL cru do relatório respeita o contexto; com a Spec 01, o ator fora do contexto é negado antes', async () => {
    const actorB = await resolveActor(appDatabaseOf(env.db).db, pilot.b.ownerId, pilot.b.companyId);
    if (!actorB) throw new Error('titular B sem acesso');
    const reader = app.get(ReportsReadService);
    const input = reportFiltersSchema.parse({ limit: '1' });
    const own = await asCompany(pilot.b.companyId, pilot.b.ownerId, () => reader.read(actorB, 'customers', input, 'teste'));
    expect((own.summary as { total: number }).total).toBe(1);
    // Spec 01: o vínculo de B é invisível no contexto de A; a política do CRM nega antes do SQL, com a mensagem de sempre.
    await expect(asCompany(pilot.a.companyId, pilot.a.ownerId, () => reader.read(actorB, 'customers', input, 'teste')))
      .rejects.toMatchObject({ status: 403, message: 'Sem acesso ativo à empresa' });
    // Segunda camada (Spec 00, T-E5): mesmo sem a autorização, o SQL cru não devolve linha de B no contexto de A.
    const access = vi.spyOn(CrmPolicyService.prototype, 'access').mockResolvedValue({ timezone: 'America/Sao_Paulo' } as never);
    try {
      const crossed = await asCompany(pilot.a.companyId, pilot.a.ownerId, () => reader.read(actorB, 'customers', input, 'teste'));
      expect((crossed.summary as { total: number }).total).toBe(0);
    } finally { access.mockRestore(); }
  });
  it('o CSV gerado depois da resposta termina completo e só com A', async () => {
    const res = await app.inject({ method: 'GET', url: '/reports/customers.csv', headers: await headers(pilot.a.ownerId, pilot.a.companyId) });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain('Cliente Empresa A');
    expect(res.payload).not.toContain('Cliente Empresa B');
  });
  it('o PDF de clientes é gerado como gestaonf_app', async () => {
    const res = await app.inject({ method: 'GET', url: '/reports/customers/pdf', headers: await headers(pilot.a.ownerId, pilot.a.companyId) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
  });
});

describe('F6: requisições simultâneas de empresas diferentes', () => {
  it('50 listagens intercaladas de A e B: cada resposta só com a própria empresa', async () => {
    const authA = await headers(pilot.a.ownerId, pilot.a.companyId);
    const authB = await headers(pilot.b.ownerId, pilot.b.companyId);
    const calls = Array.from({ length: 50 }, (_, index) => {
      const own = index % 2 ? pilot.a : pilot.b;
      return app.inject({ method: 'GET', url: '/customers', headers: index % 2 ? authA : authB })
        .then((res) => ({ status: res.statusCode, ids: ids(res.json()), expected: [own.customerId] }));
    });
    for (const result of await Promise.all(calls)) {
      expect(result.status).toBe(200);
      expect(result.ids).toEqual(result.expected);
    }
  });
});

describe('T-E1: escopo "all" sem teto de 50', () => {
  it('overview de clientes com companies=all para quem tem 52 empresas: 200 e todas', async () => {
    for (let index = 0; index < 50; index += 1) await seedSiblingCompany(env.db, pilot.a, `Empresa extra ${index}`);
    const res = await app.inject({ method: 'GET', url: '/customers/overview?companies=all', headers: await headers(pilot.a.ownerId) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ total: 52 });
  });
});
