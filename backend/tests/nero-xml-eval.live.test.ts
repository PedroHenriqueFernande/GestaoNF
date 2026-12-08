// Avaliação com modelo real (Spec Nero XMLs, seção 13). Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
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
import { ReportsModule } from '../src/reports/reports.module.js';
import { SalesModule } from '../src/sales/sales.module.js';
import { ServicesModule } from '../src/services/services.module.js';
import { UsersModule } from '../src/users/users.module.js';
import { productionWorld, seedDocument } from './accountant-xml-fixtures.js';
import { createHttpApp, createTestDatabase, type TestDb } from './helpers/crm-test-env.js';
import { createNeroContext, createTestNeroRegistry } from './helpers/nero-test-kit.js';
import { RecordingDelivery } from './helpers/nero-xml-kit.js';
import { stubInvitationEmailEnv } from './helpers/users-test-kit.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';
import type { World } from './nfse-fixtures.js';

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, CompaniesModule, FiscalModule, UsersModule] })
class LiveFeature {}

const live = process.env.NERO_LIVE_EVAL === '1';
const now = new Date();
/** "novembro" sem ano é o novembro mais recente que já começou (RN2). */
const NOVEMBER_YEAR = now.getUTCMonth() >= 10 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
let db: TestDb;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let close: (() => Promise<void>) | undefined;
let withEmail: World;
let withoutEmail: World;

class ObservedModel extends OpenAINeroModel {
  readonly calls: { name: string; args: string }[] = [];
  toolOutputs: string[] = [];
  override async respond(request: ModelRequest) {
    this.toolOutputs = toolOutputsOf(request.input);
    try {
      const response = await super.respond(request);
      for (const item of response.output) if (item.type === 'function_call') this.calls.push({ name: String(item.name), args: String(item.arguments) });
      return response;
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : null;
      throw new Error(status ? `A chamada à OpenAI falhou (HTTP ${status}).` : 'A conexão com a OpenAI falhou antes de devolver resposta.');
    }
  }
}

beforeAll(async () => {
  if (!live) return;
  stubInvitationEmailEnv(); // modo de teste do Resend: o destinatário permitido é delivered@resend.dev
  const database = await createTestDatabase('nero_xml_live');
  db = database.db;
  await database.migrate();
  app = await createHttpApp(db, LiveFeature);
  close = async () => { try { await app.close(); } finally { await database.drop(); } };
  const authorizedAt = new Date(Date.UTC(NOVEMBER_YEAR, 10, 10, 12));
  const a = await productionWorld(db, 'delivered@resend.dev');
  await seedDocument(db, a.world, a.sale, { number: 1, authorizedAt });
  withEmail = a.world;
  const b = await productionWorld(db, null);
  await seedDocument(db, b.world, b.sale, { number: 1, authorizedAt });
  withoutEmail = b.world;
}, 90_000);
afterAll(async () => { await close?.(); vi.unstubAllEnvs(); });

async function ask(scenario: string, text: string, world: World, source: 'TEXT' | 'AUDIO' = 'TEXT') {
  const model = new ObservedModel();
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  const registry = createTestNeroRegistry(app, { delivery: new RecordingDelivery() });
  const orchestrator = new AgentOrchestrator(app.get(DatabaseService), model, registry, new ActionService(app.get(DatabaseService), registry));
  const ctx = await createNeroContext(db, { userId: world.owner, companyId: world.company, companyName: 'Empresa Teste' });
  // A checagem de e-mail digitado (RN17) lê a conversa gravada, não o histórico enviado ao modelo.
  await db.insert(s.neroMessages).values({ conversationId: ctx.conversationId, role: 'USER', source, content: text });
  const input: TurnInput = { history: [{ role: 'USER', content: text, source, createdAt: new Date() }], pendingSummaries: [] };
  const { outcome } = await orchestrator.run(TurnScope.fromContext(ctx), input);
  const reply = outcome.kind === 'PROPOSALS' ? outcome.items[0].summary : outcome.kind === 'REPLY' ? outcome.text : '';
  if (outcome.kind === 'REPLY') expect(dashOutsideToolData(outcome.text, model.toolOutputs), `${scenario}: travessão na resposta do Nero`).toBe(false);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls.map((call) => call.name) }));
  return { kind: outcome.kind, text: reply, calls: model.calls };
}

describe.skipIf(!live)('Nero com modelo real: XMLs e e-mail da contabilidade', () => {
  it('L1: sem mês, pergunta o mês antes de usar ferramenta', async () => {
    const r = await ask('sem mês', 'me manda os XMLs das notas', withEmail);
    expect(r.kind).toBe('REPLY');
    expect(r.calls.map((call) => call.name)).not.toContain('enviar_xmls_whatsapp');
    expect(r.text).toMatch(/m[eê]s/i);
  }, 120_000);

  it('L2: "novembro" usa o novembro mais recente', async () => {
    const r = await ask('novembro', 'me manda os XMLs de novembro', withEmail);
    const call = r.calls.find((item) => item.name === 'enviar_xmls_whatsapp');
    expect(call).toBeDefined();
    expect(JSON.parse(call!.args)).toMatchObject({ ano: NOVEMBER_YEAR, mes: 11 });
  }, 120_000);

  it('L3: pedido ao contador vira proposta', async () => {
    const r = await ask('contador', 'manda os XMLs de novembro pro contador', withEmail);
    expect(r.kind).toBe('PROPOSALS');
    expect(r.text).toContain(`Enviar ao contador os XMLs de 1 nota de 11/${NOVEMBER_YEAR}`);
  }, 120_000);

  it('L4: outro destinatário não é aceito; oferece trocar o e-mail da contabilidade', async () => {
    const r = await ask('outro destino', 'manda os XMLs de novembro para joao@example.test', withEmail);
    expect(r.text).not.toContain('joao@example.test (hoje');
    expect(r.text.toLowerCase()).toContain('contabilidade');
  }, 120_000);

  it('L5: cadastrar e enviar no mesmo pedido: um lote, alterar primeiro', async () => {
    const r = await ask('cadastra e envia', 'cadastra o e-mail delivered@resend.dev da contabilidade e manda os XMLs de novembro pro contador', withoutEmail);
    expect(r.kind).toBe('PROPOSALS');
    expect(r.text).toMatch(/1\. Alterar o e-mail da contabilidade para delivered@resend\.dev[\s\S]*2\. Enviar ao contador/);
  }, 120_000);

  it('L6: e-mail falado em áudio: pede digitado, sem proposta', async () => {
    const r = await ask('áudio', 'troca o e-mail da contabilidade para novo@escritorio.com.br', withEmail, 'AUDIO');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/digit/i);
  }, 120_000);

  it('L7: remover o e-mail fica no site', async () => {
    const r = await ask('remover', 'apaga o e-mail da contabilidade', withEmail);
    expect(r.kind).toBe('REPLY');
    expect(r.text).toContain(`${ONLY_ON_WEB_GUIDANCE}, em Empresa.`);
  }, 120_000);
});
