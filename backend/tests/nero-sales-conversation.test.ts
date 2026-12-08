// TEMPORÁRIO: Etapa 5. Apagar na Task 5.5.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import { AgentOrchestrator, type TurnInput, type TurnOutcome } from '../src/assistant/agent-orchestrator.service.js';
import type { ModelRequest, ModelResponse, NeroModel } from '../src/assistant/model/nero-model.js';
import { DatabaseService } from '../src/database/database.module.js';
import { setupNeroSales, type Fixture } from './nero-sales-fixture.js';

let f: Fixture;
let nero: ReturnType<Fixture['nero']>;
beforeAll(async () => { f = await setupNeroSales('nero_conv'); nero = f.nero(); }, 60_000);
afterAll(async () => { await f?.close(); });
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Modelo roteirizado: devolve as respostas na ordem e guarda as requisições. */
class ScriptedModel implements NeroModel {
  readonly name = 'roteiro';
  readonly requests: ModelRequest[] = [];
  constructor(private readonly script: ModelResponse[]) {}
  enabled() { return true; }
  async respond(request: ModelRequest) { this.requests.push(request); return this.script.shift() ?? { output: [], outputText: 'fim', usage: null }; }
}
const call = (name: string, args: unknown, id = 'c1'): ModelResponse => ({ output: [{ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }], outputText: '', usage: null });
const proposeCall = (ops: Array<[string, Record<string, unknown>]>) => call('propor_operacoes', { operacoes: ops.map(([operacao, dados]) => ({ operacao, dados_json: JSON.stringify(dados) })) }, 'proposal');
async function turn(model: ScriptedModel, text: string) {
  const orchestrator = new AgentOrchestrator(f.app.get(DatabaseService), model, nero.registry, nero.actions);
  const input: TurnInput = { history: [{ role: 'USER', content: text, source: 'TEXT', createdAt: new Date() }], pendingSummaries: [] };
  return orchestrator.run(TurnScope.fromContext(await f.neroContext()), input);
}

async function operationsOf(outcome: TurnOutcome) {
  if (outcome.kind !== 'PROPOSALS') throw new Error(`Esperava proposta, recebi ${outcome.kind}`);
  expect(outcome.items).toHaveLength(1);
  const [proposal] = outcome.items;
  expect(proposal.summary).not.toMatch(UUID);
  const [action] = await f.db.select().from(s.assistantActions).where(eq(s.assistantActions.id, proposal.actionId));
  return action.operations ?? [];
}
const namesOf = async (outcome: TurnOutcome) => (await operationsOf(outcome)).map((op) => op.tool);

describe('roteiros', () => {
  it('venda sem forma de pagamento pode perguntar sobre rascunho sem abrir proposta', async () => {
    const question = 'Quer que eu deixe a venda em rascunho ou vai me informar a forma de pagamento?';
    const model = new ScriptedModel([{ output: [], outputText: question, usage: null }]);
    const result = await turn(model, 'lança uma venda de consultoria pro Roberto Lima de mil reais hoje');
    expect(model.requests[0].instructions).toContain(question);
    expect(result.outcome).toEqual({ kind: 'REPLY', text: question });
    expect(result.toolCallCount).toBe(0);
  });

  it('"deixa em rascunho" vira proposta de criar_rascunho, sem identificador interno no resumo', async () => {
    const model = new ScriptedModel([proposeCall([['criar_rascunho', { cliente_id: f.customer.id, itens: [{ servico_id: f.service.id, valor_unitario: '1000.00' }] }]])]);
    const result = await turn(model, 'deixa em rascunho a venda de consultoria pro Roberto');
    expect(result.outcome.kind).toBe('PROPOSALS');
    expect(await namesOf(result.outcome)).toEqual(['criar_rascunho']);
    expect(model.requests[0].instructions).toContain('Quer que eu deixe a venda em rascunho ou vai me informar a forma de pagamento?');
  });

  it('"completa e confirma" vira uma proposta com alterar_venda e confirmar_venda', async () => {
    const draft = await f.draft({ soldOn: null, installments: [] });
    const model = new ScriptedModel([
      call('consultar_venda', { numero_pedido: draft.orderCode }),
      proposeCall([['alterar_venda', { numero_pedido: draft.orderCode, data: '2030-01-20', parcelas: { incluir: [{ forma: 'PIX', valor: '1000.00', recebida_em: '2030-01-20' }] } }], ['confirmar_venda', { numero_pedido: draft.orderCode }]]),
    ]);
    const result = await turn(model, `completa o ${draft.orderCode} com pix hoje e confirma`);
    expect(await namesOf(result.outcome)).toEqual(['alterar_venda', 'confirmar_venda']);
  });

  it('muda a quantidade usando só o número do pedido e do item', async () => {
    const draft = await f.draft();
    const args = { numero_pedido: draft.orderCode, itens: { alterar: [{ item: 1, quantidade: '2' }] } };
    const model = new ScriptedModel([
      call('consultar_venda', { numero_pedido: draft.orderCode }),
      proposeCall([['alterar_venda', args]]),
    ]);
    const result = await turn(model, `muda a quantidade do item 1 do pedido ${draft.orderCode} para 2`);
    expect(await operationsOf(result.outcome)).toEqual([{ tool: 'alterar_venda', args }]);
    expect(model.requests[0].instructions).toContain('nunca reenvie dados que não mudam');
  });

  it('vencimento e descarte', async () => {
    const sale = await f.confirmed();
    const draft = await f.draft();
    const dates = await turn(new ScriptedModel([proposeCall([['alterar_datas', { numero_pedido: sale.orderCode, parcela: 1, vencimento: '2030-03-15' }]])]), 'muda o vencimento');
    expect(await namesOf(dates.outcome)).toEqual(['alterar_datas']);
    const discard = await turn(new ScriptedModel([proposeCall([['descartar_rascunho', { numero_pedido: draft.orderCode }]])]), 'descarta o rascunho');
    expect(await namesOf(discard.outcome)).toEqual(['descartar_rascunho']);
  });
});

describe('catálogo por permissão (critério 2)', () => {
  const names = async (permissions: Parameters<Fixture['member']>[0]) => nero.registry.writeOperations(await f.neroContext(await f.member(permissions))).map((op) => op.name);
  it('cada operação aparece só com a permissão declarada', async () => {
    const reader = await names(['sales.access']);
    for (const op of ['criar_rascunho', 'confirmar_venda', 'alterar_venda', 'descartar_rascunho', 'alterar_datas']) expect(reader).not.toContain(op);
    expect(await names(['sales.access', 'sales.create', 'customers.access', 'services.access'])).toEqual(expect.arrayContaining(['criar_rascunho', 'confirmar_venda', 'alterar_venda', 'descartar_rascunho']));
    expect(await names(['sales.access', 'sales.delete'])).toContain('descartar_rascunho');
    expect(await names(['finance.access', 'finance.edit_dates'])).toContain('alterar_datas');
  });
});
