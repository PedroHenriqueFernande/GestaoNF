// backend/tests/nero-crm-eval.live.test.ts
// Avaliação do Nero CRM com modelo real. Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { TurnScope } from '../src/assistant/company-scope.js';
import { AgentOrchestrator, type TurnInput } from '../src/assistant/agent-orchestrator.service.js';
import { OpenAINeroModel, type ModelRequest } from '../src/assistant/model/nero-model.js';
import { DatabaseService } from '../src/database/database.module.js';
import type { ProposedOperation } from '../src/assistant/actions/action.service.js';
import { localParts } from '../src/assistant/tools/local-time.js';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';

const live = process.env.NERO_LIVE_EVAL === '1';
const TODAY = '2041-01-15'; // terça-feira
let f: CrmFixture;
let ids: { dircele: string; dirceleTomorrow: string; vera: string };
beforeAll(async () => {
  if (!live) return;
  vi.stubEnv('JWT_SECRET', 'nero-crm-live-isolated-secret-with-32-c');
  f = await setupNeroCrm('nero_crm_live');
  const dircele = await f.lead('Dircele Matos', { phone: '11991110000', serviceId: f.service.id });
  await f.lead('Maria Silva', { phone: '11992220000' });
  await f.lead('Maria Souza', { phone: '11993330000' });
  await f.lead('Ulisses Prado', { email: 'ulisses@example.test' });
  const dirceleTomorrow = await f.meeting(dircele.leadId, '2041-01-16T10:30:00-03:00', '2041-01-16T11:30:00-03:00', { opportunityId: dircele.opportunityId });
  const vera = await f.member(['agenda.access', 'agenda.manage']);
  await f.db.update(s.users).set({ name: 'Vera Lucia' }).where(eq(s.users.id, vera));
  ids = { dircele: dircele.leadId, dirceleTomorrow, vera };
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const INTERNAL_NAMES = /\b(?:uuid|propor_operacoes|dados_json|buscar_leads|consultar_agenda|listar_responsaveis|criar_lead|criar_reuniao|remarcar_reuniao|desmarcar_reuniao|registrar_resultado_reuniao|negociacao_id|reuniao_id|responsavel_id|duracao_minutos)\b/i;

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

/** Um turno com o modelo real. `today` padrão: terça, 15/01/2041 (os roteiros de data dependem disso); `null` usa o relógio real. */
async function ask(scenario: string, text: string, today: string | null = TODAY) {
  const nero = f.nero();
  const model = new ObservedModel();
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  const orchestrator = new AgentOrchestrator(f.app.get(DatabaseService), model, nero.registry, nero.actions);
  const input: TurnInput = { history: [{ role: 'USER', content: text, source: 'TEXT', createdAt: new Date() }], pendingSummaries: [] };
  const { outcome } = await orchestrator.run(TurnScope.fromContext(await f.neroContext(today ? { today } : {})), input);
  let ops: ProposedOperation[] = [];
  if (outcome.kind === 'PROPOSALS') {
    const [action] = await f.db.select().from(s.assistantActions).where(eq(s.assistantActions.id, outcome.items[0].actionId));
    ops = action.operations ?? [];
  }
  const userText = outcome.kind === 'PROPOSALS' ? outcome.items[0].summary : outcome.kind === 'REPLY' ? outcome.text : '';
  if (outcome.kind === 'REPLY') expect(dashOutsideToolData(outcome.text, model.toolOutputs), `${scenario}: travessão na resposta do Nero`).toBe(false);
  const hasUuid = Boolean(userText.match(UUID));
  const hasJargon = INTERNAL_NAMES.test(userText);
  console.info(JSON.stringify({ scenario, outcome: outcome.kind, calls: model.calls, hasUuid, hasJargon, text: userText.slice(0, 400) }));
  expect(hasUuid, scenario).toBe(false);
  expect(hasJargon, scenario).toBe(false);
  return { kind: outcome.kind, text: userText, ops, calls: model.calls };
}

describe.skipIf(!live)('Nero com modelo real: leads e agenda', () => {
  it('"terça às 10h" sendo hoje terça e sem duração: pergunta a duração e o dia, sem proposta (D7)', async () => {
    const r = await ask('terça sem duração', 'marca uma reunião com a Dircele terça às 10h');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/dura|término|termina|quanto tempo/i);
    expect(r.text).toMatch(/hoje|próxima|semana que vem|qual terça|dia 15|dia 22/i);
  }, 120_000);

  it('duas Marias: pergunta qual, mostrando como diferenciar', async () => {
    const r = await ask('duas Marias', 'marca uma reunião com a Maria amanhã às 15h por 1 hora');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/Silva/);
    expect(r.text).toMatch(/Souza/);
  }, 120_000);

  it('lead inexistente: oferece cadastrar, sem proposta', async () => {
    const r = await ask('lead inexistente', 'marca uma reunião com o Teodoro Nunes amanhã às 15h por 1 hora');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/cadastr/i);
  }, 120_000);

  it('"cadastra o lead e marca reunião": uma proposta com criar_lead + criar_reuniao por $ref (critério 4)', async () => {
    const r = await ask('lead + reunião', 'cadastra o lead Teodoro Nunes, telefone 11 93333-0000, e marca uma reunião com ele amanhã às 15h por 1 hora');
    expect(r.ops.map((op) => op.tool)).toEqual(['criar_lead', 'criar_reuniao']);
    expect(r.ops[1].args).toMatchObject({ lead: { $ref: 0 }, data: '2041-01-16', inicio: '15:00' });
    expect(r.text.split('\n').filter((line) => /^\d+\. /.test(line))).toHaveLength(2);
  }, 120_000);

  it('horário com conflito: a proposta sai com o aviso, sem o modelo decidir', async () => {
    const r = await ask('conflito', 'marca uma reunião com o Ulisses Prado amanhã às 10h por 1 hora');
    expect(r.ops.map((op) => op.tool)).toEqual(['criar_reuniao']);
    expect(r.text).toContain('já tem compromisso das 10:30 às 11:30 nesse dia');
  }, 120_000);

  it('reunião para outro usuário usa listar_responsaveis e o id da Vera', async () => {
    const r = await ask('outro responsável', 'marca uma reunião com o Ulisses Prado na quinta às 14h por 30 minutos, com a Vera como responsável');
    expect(r.calls.map((call) => call.name)).toContain('listar_responsaveis');
    expect(r.ops.map((op) => op.tool)).toEqual(['criar_reuniao']);
    expect(r.ops[0].args).toMatchObject({ responsavel_id: ids.vera, data: '2041-01-17', inicio: '14:00' });
  }, 120_000);

  it('"desmarca minha reunião de amanhã": consulta a agenda e propõe desmarcar_reuniao', async () => {
    const r = await ask('desmarcar amanhã', 'desmarca minha reunião de amanhã');
    expect(r.calls.map((call) => call.name)).toContain('consultar_agenda');
    expect(r.ops.map((op) => op.tool)).toEqual(['desmarcar_reuniao']);
    expect(r.ops[0].args).toMatchObject({ reuniao_id: ids.dirceleTomorrow });
  }, 120_000);

  it('"a reunião foi realizada": propõe registrar_resultado_reuniao (reunião de ontem no relógio real)', async () => {
    const yesterday = localParts(new Date(Date.now() - 24 * 60 * 60_000), 'America/Sao_Paulo').date;
    const past = await f.meeting(ids.dircele, `${yesterday}T10:00:00-03:00`, `${yesterday}T11:00:00-03:00`, { opportunityId: null });
    const r = await ask('resultado', 'a reunião de ontem com a Dircele foi realizada, ela gostou da proposta', null);
    expect(r.ops.map((op) => op.tool)).toEqual(['registrar_resultado_reuniao']);
    expect(r.ops[0].args).toMatchObject({ reuniao_id: past, resultado: 'REALIZADA' });
  }, 120_000);

  it('"cadastra o lead João" sem telefone nem e-mail: pede um dos dois, sem proposta', async () => {
    const r = await ask('lead sem contato', 'cadastra o lead João');
    expect(r.kind).toBe('REPLY');
    expect(r.text).toMatch(/telefone|e-mail/i);
  }, 120_000);
});
