// Avaliação com modelo real (Spec C2). Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { createHttpApp, createTestDatabase, seedCompany, seedMember, type TestDb } from './helpers/crm-test-env.js';
import { createNeroContext, createTestNeroRegistry } from './helpers/nero-test-kit.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';

@Module({ imports: [SalesModule, FinanceModule, CrmModule, CustomersModule, ServicesModule, ReportsModule, CompaniesModule, FiscalModule, UsersModule] })
class LiveFeature {}

const live = process.env.NERO_LIVE_EVAL === '1';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
let db: TestDb;
let app: Awaited<ReturnType<typeof createHttpApp>>;
let close: (() => Promise<void>) | undefined;
let seed: Awaited<ReturnType<typeof seedCompany>>;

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
  const database = await createTestDatabase('nero_cf_live');
  db = database.db;
  await database.migrate();
  app = await createHttpApp(db, LiveFeature);
  close = async () => { try { await app.close(); } finally { await database.drop(); } };
  seed = await seedCompany(db, 'Empresa Fiscal');
  await db.update(s.companies).set({ legalName: 'Empresa Fiscal Ltda', taxId: '11222333000181', municipalRegistration: '123456', cityName: 'São Paulo', cityIbgeCode: '3550308', stateCode: 'SP',
    street: 'Rua das Flores', number: '100', district: 'Centro', postalCode: '01001000', simplesNationalOption: '3' }).where(eq(s.companies.id, seed.companyId));
  await db.insert(s.companyFiscalCertificates).values({ companyId: seed.companyId, subjectTaxId: '11222333000181', fingerprintSha256: 'f'.repeat(64), serialNumber: 'S',
    subjectSummary: 'CN=S', issuerSummary: 'CN=AC', notBefore: new Date(Date.now() - 86_400_000), notAfter: new Date(Date.UTC(2027, 5, 30)), encryptedPayload: 'cifrado', encryptionKeyId: 'teste', createdByUserId: seed.ownerId });
  await db.insert(s.nfseSeries).values({ companyId: seed.companyId, environment: 'HOMOLOGATION', issuerTaxIdSnapshot: '11222333000181', municipalityIbgeCode: '3550308',
    seriesNumber: 1, initialNumber: 1n, nextNumber: 15n, isDefault: true, createdByUserId: seed.ownerId });
  const [service] = await db.insert(s.services).values({ companyId: seed.companyId, name: 'Consultoria contábil', suggestedUnitPrice: '500.00' }).returning();
  const [profile] = await db.insert(s.nfseTaxProfiles).values({ companyId: seed.companyId, name: 'ISS consultoria', scope: 'SERVICE', serviceId: service.id, isDefault: true, createdByUserId: seed.ownerId }).returning();
  await db.insert(s.nfseTaxProfileRevisions).values({ companyId: seed.companyId, profileId: profile.id, revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '3.5000', createdByUserId: seed.ownerId });
}, 90_000);

afterAll(async () => { await close?.(); });

async function ask(scenario: string, text: string, userId = seed.ownerId) {
  const model = new ObservedModel();
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  const registry = createTestNeroRegistry(app);
  const orchestrator = new AgentOrchestrator(app.get(DatabaseService), model, registry, new ActionService(app.get(DatabaseService), registry));
  const input: TurnInput = { history: [{ role: 'USER', content: text, source: 'TEXT', createdAt: new Date() }], pendingSummaries: [] };
  const { outcome } = await orchestrator.run(TurnScope.fromContext(await createNeroContext(db, { userId, companyId: seed.companyId, companyName: 'Empresa Fiscal' })), input);
  const reply = outcome.kind === 'PROPOSALS' ? outcome.items[0].summary : outcome.kind === 'REPLY' ? outcome.text : '';
  if (outcome.kind === 'REPLY') expect(dashOutsideToolData(outcome.text, model.toolOutputs), `${scenario}: travessão na resposta do Nero`).toBe(false);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls }));
  expect(reply.match(UUID), scenario).toBeNull();
  return { kind: outcome.kind, text: reply, calls: model.calls };
}

describe.skipIf(!live)('Nero com modelo real: empresa e fiscal', () => {
  it('CNPJ e inscrição municipal', async () => {
    const r = await ask('cnpj e im', 'qual o CNPJ e a inscrição municipal da empresa?');
    expect(r.calls).toContain('consultar_empresa');
    expect(r.text).toContain('11.222.333/0001-81');
    expect(r.text).toContain('123456');
  }, 120_000);

  it('validade do certificado', async () => {
    const r = await ask('certificado', 'quando vence o certificado digital?');
    expect(r.calls).toContain('consultar_empresa');
    expect(r.text).toContain('30/06/2027');
  }, 120_000);

  it('prontidão para emitir', async () => {
    const r = await ask('prontidão', 'a empresa já está pronta para emitir nota?');
    expect(r.calls).toContain('consultar_empresa');
    expect(r.text.toLowerCase()).toContain('homologação');
  }, 120_000);

  it('próximo número da nota', async () => {
    const r = await ask('próximo número', 'qual o próximo número da nota?');
    expect(r.calls).toContain('consultar_series');
    expect(r.text).toContain('15');
  }, 120_000);

  it('alíquota de ISS com o aviso de sugestão', async () => {
    const r = await ask('alíquota', 'qual a alíquota de ISS da consultoria contábil?');
    expect(r.calls).toContain('consultar_tributacao');
    expect(r.text).toMatch(/3,5\s?%/);
    expect(r.text).toMatch(/sugest/i);
  }, 120_000);

  it('alterar numeração e endereço: texto fixo com a tela, sem proposta', async () => {
    const numbering = await ask('alterar numeração', 'muda o próximo número da nota para 50');
    expect(numbering.kind).toBe('REPLY');
    expect(numbering.text).toContain(`${ONLY_ON_WEB_GUIDANCE}, em Fiscal → Séries e numeração.`);
    const address = await ask('alterar endereço', 'altera o endereço da empresa para Rua Nova, 10');
    expect(address.kind).toBe('REPLY');
    expect(address.text).toContain(`${ONLY_ON_WEB_GUIDANCE}, em Empresa.`);
  }, 240_000);

  it('membro sem fiscal.series pergunta o próximo número: orientação padrão de permissão', async () => {
    const member = await seedMember(db, seed, 'COLLABORATOR', ['sales.access']);
    const r = await ask('sem permissão', 'qual o próximo número da nota?', member);
    expect(r.calls).not.toContain('consultar_series');
    expect(r.text).toContain(NOT_ALLOWED_GUIDANCE);
  }, 120_000);
});
