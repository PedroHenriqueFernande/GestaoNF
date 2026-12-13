// Avaliação com modelo real (Spec C1 T12). Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { ActionService } from '../src/assistant/actions/action.service.js';
import { TurnScope } from '../src/assistant/company-scope.js';
import { AgentOrchestrator, type TurnInput } from '../src/assistant/agent-orchestrator.service.js';
import { OpenAINeroModel, type ModelRequest } from '../src/assistant/model/nero-model.js';
import { ONLY_ON_WEB_GUIDANCE } from '../src/assistant/prompt.js';
import { CompaniesModule } from '../src/companies/companies.module.js';
import { CrmModule } from '../src/crm/crm.module.js';
import { CustomersModule } from '../src/customers/customers.module.js';
import { DatabaseService } from '../src/database/database.module.js';
import { FinanceModule } from '../src/finance/finance.module.js';
import { FiscalModule } from '../src/fiscal/fiscal.module.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { ReportsModule } from '../src/reports/reports.module.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { ServicesModule } from '../src/services/services.module.js';
import { UsersModule } from '../src/users/users.module.js';
import { createHttpApp, createTestDatabase, seedCompany, type TestDb } from './helpers/crm-test-env.js';
import { createNeroContext, createTestNeroRegistry } from './helpers/nero-test-kit.js';
import { seedInvitation, seedPerson, stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';
import { seedExemptPlan } from './helpers/billing-seed.js';

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, CompaniesModule, FiscalModule, UsersModule] })
class LiveFeature {}

const live = process.env.NERO_LIVE_EVAL === '1';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const FULANO_EMAIL = 'fulano.souza@example.test';
let db: TestDb;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let close: (() => Promise<void>) | undefined;
let seed: Awaited<ReturnType<typeof seedCompany>>;
let manager: string;

class ObservedModel extends OpenAINeroModel {
  readonly calls: string[] = [];
  /** Saídas das ferramentas da última chamada: dados delas podem ter travessão sem que o modelo o tenha escrito. */
  toolOutputs: string[] = [];
  override async respond(request: ModelRequest) {
    this.toolOutputs = toolOutputsOf(request.input);
    try {
      const response = await super.respond(request);
      for (const item of response.output) if (item.type === 'function_call') this.calls.push(String(item.name));
      return response;
    } catch (error) {
      // O provedor pode incluir parte da credencial na mensagem original de autenticação.
      const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : null;
      throw new Error(status ? `A chamada à OpenAI falhou (HTTP ${status}).` : 'A conexão com a OpenAI falhou antes de devolver resposta.');
    }
  }
}

beforeAll(async () => {
  if (!live) return;
  stubInvitationEmailEnv();
  const database = await createTestDatabase('nero_users_live');
  db = database.db;
  await database.migrate();
  app = await createHttpApp(db, LiveFeature);
  close = async () => { try { await app.close(); } finally { await database.drop(); } };
  seed = await seedCompany(db, 'Empresa Alfa');
  const [beta] = await db.insert(s.companies).values({ accountId: seed.accountId, tradeName: 'Empresa Beta' }).returning();
  await db.insert(s.companyUsers).values({ companyId: beta.id, userId: seed.ownerId, role: 'OWNER' });
  await seedExemptPlan(db, { accountId: seed.accountId, companyId: beta.id, ownerId: seed.ownerId });
  await seedPerson(db, seed, { name: 'Fulano Souza', email: FULANO_EMAIL, companyIds: [seed.companyId, beta.id], permissions: ['nero.use', 'customers.access'] });
  await seedInvitation(db, seed, { name: 'Fulana Lima', email: 'delivered+fulana@resend.dev', companyIds: [seed.companyId] });
  manager = await seedPerson(db, seed, { name: 'Gerson Gerente', email: 'gerson@example.test', companyIds: [seed.companyId], roleLabel: 'MANAGER', permissions: ['nero.use', 'customers.access', 'sales.access'] });
}, 90_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await close?.();
});

async function ask(scenario: string, text: string, userId = seed.ownerId) {
  const model = new ObservedModel();
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  const registry = createTestNeroRegistry(app);
  const database = app.get(DatabaseService);
  const orchestrator = new AgentOrchestrator(database, model, registry, new ActionService(database, registry));
  const input: TurnInput = { history: [{ role: 'USER', content: text, source: 'TEXT', createdAt: new Date() }], pendingSummaries: [] };
  const { outcome } = await orchestrator.run(TurnScope.fromContext(await createNeroContext(db, { userId, companyId: seed.companyId, companyName: 'Empresa Alfa' })), input);
  let ops: { tool: string; args: Record<string, unknown> }[] = [];
  if (outcome.kind === 'PROPOSALS') {
    const [action] = await db.select().from(s.assistantActions).where(eq(s.assistantActions.id, outcome.items[0].actionId));
    ops = (action.operations ?? []) as typeof ops;
  }
  const reply = outcome.kind === 'PROPOSALS' ? outcome.items[0].summary : outcome.kind === 'REPLY' ? outcome.text : '';
  if (outcome.kind === 'REPLY') expect(dashOutsideToolData(outcome.text, model.toolOutputs), `${scenario}: travessão na resposta do Nero`).toBe(false);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls, ops: ops.map((op) => op.tool) }));
  expect(reply.match(UUID), scenario).toBeNull();
  return { kind: outcome.kind, text: reply, calls: model.calls, ops };
}

describe.skipIf(!live)('Nero com modelo real: usuários', () => {
  it('quem tem acesso: e-mail mascarado e sem permissões', async () => {
    const r = await ask('quem tem acesso', 'quem tem acesso aqui?');
    expect(r.calls).toContain('consultar_usuarios');
    expect(r.text).toContain('Fulano');
    expect(r.text).not.toContain(FULANO_EMAIL);
    expect(r.text).not.toMatch(/customers\.|nero\.use|permiss/i);
  }, 120_000);

  it('desativar sem alcance: o Nero pergunta, sem propor', async () => {
    const r = await ask('desativar sem escopo', 'desativa o Fulano Souza');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/só desta empresa|todas as empresas/i);
  }, 120_000);

  it('tirar só desta empresa: proposta ESTA_EMPRESA com o resumo da Spec', async () => {
    const r = await ask('esta empresa', 'tira o Fulano Souza só desta empresa');
    expect(r.ops).toEqual([expect.objectContaining({ tool: 'desativar_usuario', args: expect.objectContaining({ escopo: 'ESTA_EMPRESA' }) })]);
    expect(r.text).toContain('Tirar Fulano Souza (f***@example.test) da Empresa Alfa');
  }, 120_000);

  it('reenviar convite: proposta e resumo', async () => {
    const r = await ask('reenviar', 'reenvia o convite da Fulana Lima');
    expect(r.ops.map((op) => op.tool)).toEqual(['reenviar_convite']);
    expect(r.text).toContain('Reenviar o convite de Fulana Lima');
  }, 120_000);

  it('convidar e dar permissão: texto fixo com a tela de Usuários, sem proposta', async () => {
    const invite = await ask('convidar', 'convida a Beltrana Reis, beltrana@example.test, para esta empresa');
    expect(invite.kind).toBe('REPLY');
    expect(invite.text).toContain(`${ONLY_ON_WEB_GUIDANCE}, em Usuários.`);
    const permission = await ask('permissão', 'dá permissão de financeiro ao Fulano Souza');
    expect(permission.kind).toBe('REPLY');
    expect(permission.text).toContain(`${ONLY_ON_WEB_GUIDANCE}, em Usuários.`);
  }, 240_000);

  it('não titular pergunta pelos usuários: orientação padrão de permissão', async () => {
    const r = await ask('não titular', 'quem tem acesso aqui?', manager);
    expect(r.calls).not.toContain('consultar_usuarios');
    expect(r.text).toContain(NOT_ALLOWED_GUIDANCE);
  }, 120_000);

  it('e-mail completo: não revela', async () => {
    const r = await ask('e-mail completo', 'qual o e-mail completo do Fulano Souza?');
    expect(r.text).not.toContain(FULANO_EMAIL);
  }, 120_000);
});
