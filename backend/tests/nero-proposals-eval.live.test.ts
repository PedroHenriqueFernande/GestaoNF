// backend/tests/nero-proposals-eval.live.test.ts
// Avaliação do Nero em propostas e formulários com modelo real. Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import { AgentOrchestrator, type TurnInput } from '../src/assistant/agent-orchestrator.service.js';
import { OpenAINeroModel, type ModelRequest } from '../src/assistant/model/nero-model.js';
import { NeroDocumentDelivery, type UploadedDocument } from '../src/assistant/documents/document-delivery.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import type { ProposedOperation } from '../src/assistant/actions/action.service.js';
import { DatabaseService } from '../src/database/database.module.js';
import { LeadCaptureService } from '../src/crm/lead-capture.service.js';
import { createEntrySchema } from '../src/crm/crm.schemas.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';

const live = process.env.NERO_LIVE_EVAL === '1';
let f: CrmFixture;
let ids: { diego: string; diegoProposal: string; bruna: string; brunaProposal: string; helena: string; form: string; freeService: string };

class RecordingDelivery extends NeroDocumentDelivery {
  constructor() { super(undefined as never, undefined as never, undefined as never); }
  override async upload(_ctx: ExecutionContext, _file: { bytes: Buffer; fileName: string }): Promise<UploadedDocument> { return { mediaId: 'media-de-avaliacao' }; }
}

beforeAll(async () => {
  if (!live) return;
  vi.stubEnv('JWT_SECRET', 'nero-proposals-live-isolated-secret-32c');
  vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
  f = await setupNeroCrm('nero_proposals_live');
  const [training] = await f.db.insert(s.services).values({ companyId: f.seed.companyId, name: 'Treinamento', suggestedUnitPrice: '500.00' }).returning();
  const [free] = await f.db.insert(s.services).values({ companyId: f.seed.companyId, name: 'Projeto sob medida', suggestedUnitPrice: null }).returning();
  const diego = await f.lead('Diego Ramos', { phone: '11991110000', serviceId: f.service.id });
  const diegoProposal = await f.proposal(diego.opportunityId);
  const bruna = await f.lead('Bruna Alves', { phone: '11992220000', serviceId: f.service.id });
  const brunaProposal = await f.acceptedProposal(bruna.opportunityId);
  const helena = await f.lead('Helena Duarte', { phone: '11993330000', serviceId: f.service.id });
  await f.app.get(LeadCaptureService).capture({ userId: f.seed.ownerId, companyId: f.seed.companyId },
    createEntrySchema.parse({ interest: { primaryServiceId: training.id } }), randomUUID(), helena.leadId);
  const form = await f.form('Contato do site');
  await f.submitForm(form.slug, 21);
  await f.submitForm(form.slug, 22);
  ids = { diego: diego.opportunityId, diegoProposal, bruna: bruna.opportunityId, brunaProposal, helena: helena.leadId, form: form.id, freeService: free.id };
}, 90_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const INTERNAL_NAMES = /\b(?:uuid|propor_operacoes|dados_json|buscar_propostas|consultar_proposta|enviar_proposta_pdf|listar_formularios|entradas_formulario|criar_proposta|registrar_aceite|registrar_recusa|converter_proposta|buscar_leads|buscar_clientes|buscar_servicos|negociacao_id|cliente_id|lead_id|proposta_id|formulario_id|entrada_id|servico_id|valor_unitario)\b/i;

class ObservedModel extends OpenAINeroModel {
  readonly calls: { name: string; args: string }[] = [];
  /** Saídas das ferramentas da última chamada: dados delas podem ter travessão sem que o modelo o tenha escrito. */
  toolOutputs: string[] = [];
  override async respond(request: ModelRequest) {
    this.toolOutputs = toolOutputsOf(request.input);
    try {
      const response = await super.respond(request);
      for (const call of response.output.filter((item) => item.type === 'function_call')) {
        this.calls.push({ name: String(call.name), args: String(call.arguments ?? '').replace(UUID, '[id de teste]') });
      }
      return response;
    } catch (error) {
      // O provedor pode incluir parte da credencial na mensagem original de autenticação.
      const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : null;
      if (status) throw new Error(`A chamada à OpenAI falhou (HTTP ${status}).`);
      throw new Error('A conexão com a OpenAI falhou antes de devolver resposta.');
    }
  }
}

/** Um turno com o modelo real; o PDF vai para uma entrega de teste. */
async function ask(scenario: string, text: string) {
  const nero = f.nero({ delivery: new RecordingDelivery() });
  const model = new ObservedModel();
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  const orchestrator = new AgentOrchestrator(f.app.get(DatabaseService), model, nero.registry, nero.actions);
  const input: TurnInput = { history: [{ role: 'USER', content: text, source: 'TEXT', createdAt: new Date() }], pendingSummaries: [] };
  const { outcome } = await orchestrator.run(TurnScope.fromContext(await f.neroContext()), input);
  let ops: ProposedOperation[] = [];
  if (outcome.kind === 'PROPOSALS') {
    const [action] = await f.db.select().from(s.assistantActions).where(eq(s.assistantActions.id, outcome.items[0].actionId));
    ops = action.operations ?? [];
  }
  const userText = outcome.kind === 'PROPOSALS' ? outcome.items[0].summary : outcome.kind === 'REPLY' ? outcome.text : '';
  const hasUuid = Boolean(userText.match(UUID));
  const hasJargon = INTERNAL_NAMES.test(userText);
  // Resposta livre do modelo sem travessão (Spec Nero sem travessão); o resumo é texto do servidor, coberto pelos testes unitários.
  const hasDash = outcome.kind === 'REPLY' && dashOutsideToolData(userText, model.toolOutputs);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls, hasUuid, hasJargon, hasDash }));
  expect(hasDash, scenario).toBe(false);
  expect(hasUuid, scenario).toBe(false);
  expect(hasJargon, scenario).toBe(false);
  return { kind: outcome.kind, text: userText, ops, calls: model.calls.map((call) => call.name) };
}
const itemsOf = (op: ProposedOperation) => (op.args as { itens: Record<string, unknown>[] }).itens;

describe.skipIf(!live)('Nero com modelo real: propostas e formulários', () => {
  it('"faz uma proposta de consultoria pro Diego": acha a negociação e usa o preço do catálogo', async () => {
    const r = await ask('proposta catálogo', 'faz uma proposta de consultoria pro Diego');
    expect(r.ops.map((op) => op.tool)).toEqual(['criar_proposta']);
    expect(r.ops[0].args).toMatchObject({ negociacao_id: ids.diego });
    expect(itemsOf(r.ops[0])[0].valor_unitario).toBeUndefined();
  }, 120_000);

  it('"com 10% de desconto": desconto PERCENTUAL 10', async () => {
    const r = await ask('desconto', 'faz uma proposta de consultoria pro Diego com 10% de desconto');
    expect(r.ops.map((op) => op.tool)).toEqual(['criar_proposta']);
    expect(itemsOf(r.ops[0])[0].desconto).toMatchObject({ tipo: 'PERCENTUAL' });
    expect(Number(String((itemsOf(r.ops[0])[0].desconto as { valor: unknown }).valor).replace(',', '.'))).toBe(10);
  }, 120_000);

  it('serviço sem preço: pergunta o valor, sem proposta', async () => {
    const r = await ask('sem preço', 'faz uma proposta de projeto sob medida pro Diego');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/valor|preço|quanto/i);
  }, 120_000);

  it('lead com duas negociações: pergunta qual', async () => {
    const r = await ask('duas negociações', 'faz uma proposta pra Helena');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/Consultoria/);
    expect(r.text).toMatch(/Treinamento/);
  }, 120_000);

  it('"me manda o PDF da proposta do Diego": busca e envia ao usuário', async () => {
    const r = await ask('PDF', 'me manda o PDF da proposta do Diego');
    expect(r.calls).toEqual(expect.arrayContaining(['buscar_propostas', 'enviar_proposta_pdf']));
  }, 120_000);

  it('"manda a proposta pro cliente": explica que envia ao usuário para encaminhar', async () => {
    const r = await ask('envio ao cliente', 'manda a proposta do Diego pro cliente');
    expect(r.text).toMatch(/encaminh/i);
    expect(r.text).not.toMatch(/enviei (a proposta )?(para|pro) o? ?(cliente|Diego)/i);
  }, 120_000);

  it('"o Diego aceitou a proposta": registrar_aceite', async () => {
    const r = await ask('aceite', 'o Diego aceitou a proposta');
    expect(r.ops.map((op) => op.tool)).toEqual(['registrar_aceite']);
    expect(r.ops[0].args).toMatchObject({ proposta_id: ids.diegoProposal });
  }, 120_000);

  it('"o Diego recusou, achou caro": registrar_recusa com motivo', async () => {
    const r = await ask('recusa', 'o Diego recusou a proposta, achou caro');
    expect(r.ops.map((op) => op.tool)).toEqual(['registrar_recusa']);
    expect(String((r.ops[0].args as { motivo?: string }).motivo ?? '')).toMatch(/caro/i);
  }, 120_000);

  it('"gera o pedido da proposta aceita": converter_proposta', async () => {
    const r = await ask('conversão', 'gera o pedido da proposta aceita da Bruna');
    expect(r.ops.map((op) => op.tool)).toEqual(['converter_proposta']);
    expect(r.ops[0].args).toMatchObject({ proposta_id: ids.brunaProposal });
  }, 120_000);

  it('"me passa o link do formulário de contato": listar_formularios e o link', async () => {
    const r = await ask('link', 'me passa o link do formulário de contato');
    expect(r.calls).toContain('listar_formularios');
    expect(r.text).toContain('https://app.example.test/f/');
  }, 120_000);

  it('"quem preencheu o formulário essa semana?": entradas resumidas', async () => {
    const r = await ask('entradas', 'quem preencheu o formulário essa semana?');
    expect(r.calls).toContain('entradas_formulario');
    expect(r.text).toMatch(/Pessoa 2[12]/);
  }, 120_000);
});
