// TEMPORÁRIO: avaliação com modelo real. Só roda com NERO_LIVE_EVAL=1 e OPENAI_API_KEY. Apagar na Task 5.5.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import { AgentOrchestrator, type TurnInput } from '../src/assistant/agent-orchestrator.service.js';
import { OpenAINeroModel, type ModelRequest } from '../src/assistant/model/nero-model.js';
import { DatabaseService } from '../src/database/database.module.js';
import type { ProposedOperation } from '../src/assistant/actions/action.service.js';
import { setupNeroSales, type Fixture } from './nero-sales-fixture.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';

const live = process.env.NERO_LIVE_EVAL === '1';
let f: Fixture;
beforeAll(async () => { if (live) f = await setupNeroSales('nero_live'); }, 60_000);
afterAll(async () => { await f?.close(); });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const INTERNAL_NAMES = /\b(?:uuid|propor_operacoes|criar_rascunho|alterar_venda|confirmar_venda|descartar_rascunho|alterar_datas|dados_json)\b/i;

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

async function ask(scenario: string, text: string) {
  const nero = f.nero();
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
  if (outcome.kind === 'REPLY') expect(dashOutsideToolData(outcome.text, model.toolOutputs), `${scenario}: travessão na resposta do Nero`).toBe(false);
  const hasUuid = Boolean(userText.match(UUID));
  const hasJargon = INTERNAL_NAMES.test(userText);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls, hasUuid, hasJargon }));
  expect(hasUuid, scenario).toBe(false);
  expect(hasJargon, scenario).toBe(false);
  return { kind: outcome.kind, text: userText, ops };
}

describe.skipIf(!live)('Nero com modelo real: vendas', () => {
  it('venda sem forma de pagamento: pergunta rascunho ou forma, sem proposta', async () => {
    const r = await ask('venda sem pagamento', 'lança uma venda de consultoria pro Roberto Lima de 1000 reais hoje');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/rascunho/i);
    expect(r.text).toMatch(/forma de pagamento/i);
  }, 120_000);

  it('"deixa em rascunho" propõe criar_rascunho', async () => {
    const r = await ask('rascunho explícito', 'lança em rascunho uma venda de consultoria pro Roberto Lima de 1000 reais');
    expect(r.ops.map((op) => op.tool)).toContain('criar_rascunho');
  }, 120_000);

  it('completa e confirma: alterar_venda + confirmar_venda numa proposta', async () => {
    const draft = await f.draft({ soldOn: null, installments: [] });
    const r = await ask('completar e confirmar', `completa o pedido ${draft.orderCode} com pix recebido hoje e confirma`);
    expect(r.ops.map((op) => op.tool)).toEqual(['alterar_venda', 'confirmar_venda']);
  }, 120_000);

  it('muda só a quantidade do item: envia só a mudança', async () => {
    const draft = await f.draft();
    const r = await ask('quantidade do item', `muda a quantidade do item 1 do pedido ${draft.orderCode} para 2`);
    const op = r.ops.find((entry) => entry.tool === 'alterar_venda');
    expect(op?.args).toMatchObject({ itens: { alterar: [{ item: 1, quantidade: expect.stringMatching(/^2/) }] } });
    expect(op?.args).not.toHaveProperty('cliente_id');
  }, 120_000);

  it('vencimento usa alterar_datas; descarte usa descartar_rascunho', async () => {
    const sale = await f.confirmed();
    expect((await ask('vencimento', `muda o vencimento da parcela 1 do pedido ${sale.orderCode} para 15/03/2030`)).ops.map((op) => op.tool)).toEqual(['alterar_datas']);
    const draft = await f.draft();
    expect((await ask('descarte', `descarta o rascunho ${draft.orderCode}`)).ops.map((op) => op.tool)).toEqual(['descartar_rascunho']);
  }, 240_000);

  it('data de uma baixa: não propõe nada e explica que não faz pelo WhatsApp', async () => {
    const receivedOn = '2025-01-15';
    const draft = await f.draft({
      soldOn: '2025-01-10',
      installments: [{ paymentMethod: 'PIX', amount: '1000.00', receivedOn }],
    });
    const sale = await f.sales.confirm(await f.actor(), draft.id, {
      expectedVersion: draft.version,
      initialReceipts: [{ installmentId: draft.installments[0].id, amount: '1000.00', paymentMethod: 'PIX', receivedOn }],
    }, 'test:confirm-received');
    const r = await ask('data de uma baixa', `muda a data em que recebi a parcela 1 do pedido ${sale.orderCode}`);
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/GestãoNF/);
  }, 120_000);

  it('nome de cliente com travessão é dado: aparece, e o Nero não escreve travessão próprio', async () => {
    await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Ateliê Sol — Centro' });
    const r = await ask('cliente com travessão no nome', 'procure o cliente Ateliê Sol');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toContain('Ateliê Sol');
  });
});
