// Confirmação de proposta por resposta escrita (WAHA): sem enquete, lista fixa ampliada e classificador.
import { describe, expect, it } from 'vitest';
import { buildSummary } from '../src/assistant/actions/action-summary.js';
import { DecisionClassifier, MAX_CLASSIFIED_REPLY } from '../src/assistant/actions/decision-classifier.js';
import { typedDecision } from '../src/assistant/actions/waha-action-command.js';
import type { ModelRequest, ModelResponse, NeroModel } from '../src/assistant/model/nero-model.js';
import { buildInstructions } from '../src/assistant/prompt.js';
import { normalizeWahaEvent } from '../src/whatsapp/waha-webhook.js';

class FakeModel implements NeroModel {
  readonly name = 'fake';
  requests: ModelRequest[] = [];
  constructor(private readonly reply: string | Error, private readonly on = true) {}
  enabled() { return this.on; }
  async respond(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.reply instanceof Error) throw this.reply;
    return { output: [], outputText: this.reply, usage: null };
  }
}

describe('typedDecision (lista fixa)', () => {
  it.each([
    'sim', 'Sim!', 'claro', 'Claro que sim', 'mete bronca', 'Manda ver 👍', 'pode gravar', 'bora', 'beleza', 'isso mesmo', 's', 'fechado', 'pode sim',
  ])('"%s" confirma', (text) => expect(typedDecision(text)).toBe('CONFIRMAR'));

  it.each(['não', 'Não.', 'n', 'cancela', 'deixa quieto', 'melhor não', 'agora não', 'esquece'])('"%s" cancela', (text) => expect(typedDecision(text)).toBe('CANCELAR'));

  it.each(['corrige', 'quero mudar', 'tá errado', 'está errado'])('"%s" corrige', (text) => expect(typedDecision(text)).toBe('CORRIGIR'));

  it.each(['sim, mas troca o valor', 'quanto vendi hoje?', 'pode gravar amanhã', 'não sei', ''])('"%s" fica fora da lista', (text) => expect(typedDecision(text)).toBeNull());
});

describe('DecisionClassifier', () => {
  it('devolve o verbo que o modelo responder, sem ferramentas e com a mensagem como dado', async () => {
    const model = new FakeModel(' confirmar.\n');
    expect(await new DecisionClassifier(model).classify('pode lançar sem medo')).toBe('CONFIRMAR');
    expect(model.requests[0].tools).toEqual([]);
    expect(model.requests[0].input).toEqual([{ role: 'user', content: JSON.stringify('pode lançar sem medo') }]);
  });

  it.each(['CANCELAR', 'CORRIGIR'] as const)('%s', async (verb) => {
    expect(await new DecisionClassifier(new FakeModel(verb)).classify('x')).toBe(verb);
  });

  it('OUTRO, resposta inesperada ou falha do modelo nunca decidem', async () => {
    expect(await new DecisionClassifier(new FakeModel('OUTRO')).classify('quanto vendi?')).toBeNull();
    expect(await new DecisionClassifier(new FakeModel('CONFIRMAR e CANCELAR')).classify('x')).toBeNull();
    expect(await new DecisionClassifier(new FakeModel(new Error('timeout'))).classify('sim')).toBeNull();
  });

  it('não chama o modelo com ele desligado, com texto vazio ou longo demais', async () => {
    const off = new FakeModel('CONFIRMAR', false);
    expect(await new DecisionClassifier(off).classify('claro')).toBeNull();
    const on = new FakeModel('CONFIRMAR');
    expect(await new DecisionClassifier(on).classify('   ')).toBeNull();
    expect(await new DecisionClassifier(on).classify('a'.repeat(MAX_CLASSIFIED_REPLY + 1))).toBeNull();
    expect(off.requests.length + on.requests.length).toBe(0);
  });
});

describe('textos da confirmação escrita', () => {
  it('o resumo WAHA pede a resposta escrita e não cita enquete', () => {
    const summary = buildSummary('Alfa', ['Novo cliente: João'], 10, 'TEXT');
    expect(summary).toBe('Posso gravar na *Alfa*?\n\n1. Novo cliente: João\n\nResponda *sim* para gravar ou me diga o que mudar. Vale por 10 minutos.');
  });

  it('o prompt WAHA orienta a resposta escrita e não manda tocar em enquete', () => {
    const text = buildInstructions({ companies: [{ label: 'Alfa', today: '2026-12-08' }], focus: 'Alfa', canWrite: true, pendingSummaries: [], confirmation: 'TEXT' });
    expect(text).toContain('o usuário responde escrevendo');
    expect(text).toContain('chame reapresentar_proposta');
    expect(text).not.toContain('peça que responda');
    expect(text).not.toMatch(/toque|toc(ando|ar) numa opção|uma enquete com/i);
  });
});

describe('webhook WAHA', () => {
  it('voto de enquete é ignorado (a confirmação por enquete foi descontinuada)', () => {
    const decision = normalizeWahaEvent({ event: 'poll.vote', session: 'default', engine: 'GOWS', me: { id: 'me' }, payload: { vote: {}, poll: {} } },
      { session: 'default', accountId: 'me', activatedAt: new Date(0) });
    expect(decision).toEqual({ kind: 'IGNORED', reason: 'EVENT_TYPE' });
  });
});
