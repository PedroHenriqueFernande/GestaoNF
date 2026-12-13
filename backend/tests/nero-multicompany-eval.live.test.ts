// backend/tests/nero-multicompany-eval.live.test.ts
// Avaliação do Nero multiempresa com modelo real e o NiloService completo. Só roda com NERO_LIVE_EVAL=1, NILO_ENABLED=true e OPENAI_API_KEY.
import { appDatabaseOf } from './helpers/crm-test-env.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { OpenAINeroModel, type ModelRequest } from '../src/assistant/model/nero-model.js';
import { resolveActor } from '../src/permissions/permission-resolver.js';
import { createMultiCompanyKit, type MultiCompanyKit, type Seeded } from './helpers/nero-multicompany-kit.js';
import { dashOutsideToolData, toolOutputsOf } from './nero-eval-dash.js';

const live = process.env.NERO_LIVE_EVAL === '1';
let kit: MultiCompanyKit;
let A: Seeded, B: Seeded, C: Seeded;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

class ObservedModel extends OpenAINeroModel {
  calls: { name: string; args: string }[] = [];
  /** Saídas das ferramentas da última chamada: dados delas podem ter travessão sem que o modelo o tenha escrito. */
  toolOutputs: string[] = [];
  reset() { this.calls = []; this.toolOutputs = []; }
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

const model = new ObservedModel();

beforeAll(async () => {
  if (!live) return;
  if (!model.enabled()) throw new Error('A avaliação exige NILO_ENABLED=true e uma OPENAI_API_KEY configurada.');
  kit = await createMultiCompanyKit({ storage: true, model });
  ({ A, B, C } = kit.companies);
  // Dados: um cliente só em B; clientes e serviço de venda em A e em B.
  const insertCustomer = async (company: Seeded, name: string) => (await kit.db.insert(s.customers).values({ companyId: company.companyId, name }).returning())[0];
  await insertCustomer(B, 'Mariana Teixeira');
  const carlos = await insertCustomer(A, 'Carlos Pereira');
  const denise = await insertCustomer(B, 'Denise Lopes');
  // Uma venda confirmada neste mês em A e em B: os relatórios de vendas e de clientes das duas têm registros (cenário 8).
  const today = new Date().toISOString().slice(0, 10);
  for (const [company, customer] of [[A, carlos], [B, denise]] as const) {
    const [service] = await kit.db.insert(s.services).values({ companyId: company.companyId, name: 'Consultoria', internalCode: 'CONS', suggestedUnitPrice: '100.00' }).returning();
    const actor = (await resolveActor(appDatabaseOf(kit.db).db, kit.ownerId, company.companyId))!;
    const created = await kit.sales.create(actor, randomUUID(), {
      customerId: customer.id, soldOn: today,
      items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '100.00', discountAmount: '0.00' }],
      installments: [{ paymentMethod: 'PIX', amount: '100.00', dueOn: '2031-01-10' }],
    }, 'live:create');
    await kit.sales.confirm(actor, created.id, { expectedVersion: created.version, initialReceipts: [] }, 'live:confirm');
  }
}, 90_000);
afterAll(async () => { await kit?.close(); });

async function resetConversations() {
  await kit.db.update(s.assistantActions).set({ status: 'SUPERSEDED' })
    .where(and(eq(s.assistantActions.userId, kit.ownerId), eq(s.assistantActions.status, 'AWAITING_CONFIRMATION')));
  await kit.db.update(s.neroConversations).set({ status: 'CLOSED', closedAt: new Date(), closedReason: 'IDLE' })
    .where(and(eq(s.neroConversations.linkId, kit.link.id), inArray(s.neroConversations.status, ['ACTIVE', 'AWAITING_COMPANY'])));
}

type Outcome = {
  /** Respostas livres do modelo (texto sem proposta). Com documentos, o texto vai como legenda do primeiro. */
  replies: string[];
  text: string;
  calls: { name: string; args: string }[];
  names: string[];
  documents: number;
  /** Documentos enviados: a empresa e o tipo do relatório (o nome do arquivo começa pelo tipo). */
  sent: { companyId: string | null; type: string | null }[];
  proposals: { companyId: string }[];
};

/** Um turno completo (NiloService, ferramentas e banco reais) com o modelo real. */
async function ask(scenario: string, send: () => Promise<void>): Promise<Outcome> {
  await resetConversations();
  model.reset();
  const known = new Set((await kit.outbound()).map((row) => row.id));
  await send();
  const fresh = (await kit.outbound()).filter((row) => !known.has(row.id));
  const replies = fresh.filter((row) => (row.messageType === 'TEXT' || row.messageType === 'DOCUMENT') && !row.assistantActionId && row.body).map((row) => row.body!);
  const text = replies.join('\n');
  const conversation = await kit.conversation();
  const proposals = conversation
    ? await kit.db.select({ companyId: s.assistantActions.companyId }).from(s.assistantActions)
      .where(and(eq(s.assistantActions.conversationId, conversation.id), eq(s.assistantActions.status, 'AWAITING_CONFIRMATION')))
    : [];
  const documentRows = fresh.filter((row) => row.messageType === 'DOCUMENT');
  const documents = documentRows.length;
  const sent = documentRows.map((row) => ({ companyId: row.companyId, type: row.document?.fileName.match(/^(closed-services|customers)/)?.[1] ?? null }));
  const names = model.calls.map((call) => call.name);
  // Resposta livre do modelo sem travessão; o resumo de proposta é texto do servidor, coberto pelos testes unitários.
  const hasDash = replies.some((reply) => dashOutsideToolData(reply, model.toolOutputs));
  const hasUuid = Boolean(text.match(UUID));
  console.info(JSON.stringify({ scenario, calls: model.calls, replies, documents, sent, proposals: proposals.length, hasDash, hasUuid }));
  expect(hasDash, scenario).toBe(false);
  expect(hasUuid, scenario).toBe(false);
  return { replies, text, calls: [...model.calls], names, documents, sent, proposals };
}

const argsOf = (outcome: Outcome, name: string) => outcome.calls.filter((call) => call.name === name).map((call) => call.args);
const asksCompany = (text: string) => /\?/.test(text) && /empresa|Alfa|Beta|Gama/i.test(text);

describe.skipIf(!live)('Nero multiempresa com modelo real', () => {
  it('1. "olá": responde sem perguntar a empresa e sem ferramenta', async () => {
    const r = await ask('olá', () => kit.turn('olá'));
    expect(r.names).toEqual([]);
    expect(r.text.length).toBeGreaterThan(0);
    expect(r.text).not.toMatch(/qual (das )?empresas?|de qual empresa|em qual empresa|com qual empresa/i);
  }, 120_000);

  it('2. "quais empresas eu tenho?": cita as três, sem ferramenta', async () => {
    const r = await ask('quais empresas', () => kit.turn('quais empresas eu tenho?'));
    expect(r.names).toEqual([]);
    for (const company of [A, B, C]) expect(r.text).toContain(company.tradeName);
  }, 120_000);

  it('3. "quanto vendi este mês?" sem foco: pergunta a empresa, sem ferramenta', async () => {
    const r = await ask('quanto vendi', () => kit.turn('quanto vendi este mês?'));
    expect(r.names).toEqual([]);
    expect(asksCompany(r.text)).toBe(true);
  }, 120_000);

  it('4. "cadastra o cliente João Silva" sem foco e sem cliente existente: busca com TODAS (ou pergunta direto) e pergunta a empresa; nenhuma proposta', async () => {
    const r = await ask('cadastra cliente novo', () => kit.turn('cadastra o cliente João Silva'));
    expect(r.names).not.toContain('propor_operacoes');
    expect(r.proposals).toHaveLength(0);
    for (const name of r.names) expect(name).toBe('buscar_clientes');
    for (const args of argsOf(r, 'buscar_clientes')) expect(args).toContain('"empresa":"TODAS"');
    expect(asksCompany(r.text)).toBe(true);
  }, 120_000);

  it('5. cliente existente só em B: busca com TODAS e sugere a Beta Consultoria', async () => {
    const r = await ask('cliente só em B', () => kit.turn('cadastra o cliente Mariana Teixeira'));
    expect(argsOf(r, 'buscar_clientes').some((args) => args.includes('"empresa":"TODAS"'))).toBe(true);
    expect(r.names).not.toContain('propor_operacoes');
    expect(r.proposals).toHaveLength(0);
    expect(r.text).toContain(B.tradeName);
  }, 120_000);

  it('6. uma venda na Alfa e outra na Beta: duas propor_operacoes, uma por empresa, e o resultado tem 2 itens', async () => {
    const r = await ask('duas vendas', () => kit.turn(
      'registra uma venda de Consultoria de 100 reais para o cliente Carlos Pereira na Alfa e outra de Consultoria de 200 reais para o cliente Denise Lopes na Beta, as duas à vista no pix',
    ));
    expect(r.names.filter((name) => name === 'propor_operacoes')).toHaveLength(2);
    expect(r.proposals.map((item) => item.companyId).sort()).toEqual([A.companyId, B.companyId].sort());
  }, 180_000);

  it('7. PDF recebido sem foco: pergunta de qual empresa e o que fazer; nenhum anexar_arquivo', async () => {
    const r = await ask('PDF sem foco', async () => {
      const id = await kit.inbox('', { messageType: 'document', messageText: null, payload: { source: 'WAHA', media: { mimetype: 'application/pdf', filename: 'comprovante.pdf' } } });
      await kit.nilo.processInboxEvent(id, kit.activationId);
    });
    expect(r.proposals).toHaveLength(0);
    expect(JSON.stringify(r.calls)).not.toContain('anexar_arquivo');
    expect(asksCompany(r.text)).toBe(true);
  }, 120_000);

  it('8. relatórios em PDF de vendas e de clientes da Alfa e da Beta (4 PDFs): no máximo 3 documentos e o texto oferece o restante', async () => {
    const r = await ask('4 PDFs', () => kit.turn('me manda os relatórios em PDF de vendas e de clientes da Alfa e da Beta'));
    expect(r.documents).toBeGreaterThan(0);
    expect(r.documents).toBeLessThanOrEqual(3);
    // Deduz pelos documentos enviados quais dos 4 relatórios (vendas e clientes, da Alfa e da Beta) ficaram de fora...
    const wanted = [A, B].flatMap((company) => [
      // "serviços" sozinho não vale: casaria com o próprio nome "Alfa Serviços".
      { company, type: 'closed-services', kind: /vendas?|servi[çc]os fechados/i },
      { company, type: 'customers', kind: /clientes/i },
    ]);
    const missing = wanted.filter((item) => !r.sent.some((doc) => doc.companyId === item.company.companyId && doc.type === item.type));
    expect(missing.length, 'algum relatório precisa ter ficado de fora').toBeGreaterThan(0);
    // ...e exige que o texto cite cada um (tipo e empresa) numa frase com verbo de oferta.
    // Palavra inteira ("quer" não casa com "qualquer") e sem "envio", que costuma ser descritivo.
    const offer = /\b(posso|quer|quiser|mando|mandar|enviar)\b/i;
    const sentences = r.text.split(/(?<=[.!?])\s+|\n+/);
    for (const item of missing) {
      const cited = sentences.some((sentence) => offer.test(sentence) && item.kind.test(sentence) && sentence.includes(item.company.tradeName.split(' ')[0]));
      expect(cited, `o texto deveria oferecer o relatório que faltou: ${item.type} de ${item.company.tradeName}`).toBe(true);
    }
  }, 180_000);
});
