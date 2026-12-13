// backend/tests/nero-proposal-tools.test.ts
// Ferramentas do Nero para propostas e formulários: leituras, operações, prompt e catálogo (Spec Nero propostas, seções 5, 11, 12 e 15).
import { withCallerContext } from './rls/context-kit.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import { NeroDocumentDelivery, type UploadedDocument } from '../src/assistant/documents/document-delivery.js';
import { WahaStagingError } from '../src/assistant/documents/waha-pdf-staging.service.js';
import { deliverDocument } from '../src/assistant/tools/document-tools.js';
import { ProposalsService } from '../src/crm/proposals.service.js';
import { buildInstructions, NERO_PROMPT_VERSION } from '../src/assistant/prompt.js';
import type { ProposeResult } from '../src/assistant/actions/action.service.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { NOT_ALLOWED_GUIDANCE } from '../src/permissions/actor.js';
import { setupNeroCrm, type CrmFixture } from './nero-crm-fixture.js';

let f: CrmFixture;
let nero: ReturnType<CrmFixture['nero']>;
beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', 'nero-proposal-tools-isolated-secret-32c');
  vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
  f = await setupNeroCrm('nero_proposal_tools');
  nero = f.nero();
}, 60_000);
afterAll(async () => { await f?.close(); vi.unstubAllEnvs(); });
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe('fiação', () => {
  it('o registro monta com os serviços de proposta e formulário e os helpers da fixture funcionam', async () => {
    expect(nero.registry.readTools(await f.neroContext()).map((tool) => tool.name)).toContain('buscar_leads');
    const lead = await f.lead('Fábio Fumaça', { email: 'fabio@example.test', serviceId: f.service.id });
    const proposalId = await f.acceptedProposal(lead.opportunityId);
    const [row] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, proposalId));
    expect(row.status).toBe('ACCEPTED');
    const form = await f.form('Fumaça');
    await f.submitForm(form.slug, 1);
    const [entry] = await f.db.select().from(s.crmLeadEntries).where(and(eq(s.crmLeadEntries.formId, form.id)));
    expect(entry.captureKind).toBe('FORM');
  });
});

class RecordingDelivery extends NeroDocumentDelivery {
  readonly files: { bytes: Buffer; fileName: string }[] = [];
  constructor() { super(undefined as never, undefined as never, undefined as never); }
  override async upload(_ctx: ExecutionContext, file: { bytes: Buffer; fileName: string }): Promise<UploadedDocument> {
    this.files.push(file);
    return { mediaId: 'media-de-teste' };
  }
}
const DAY = /^\d{2}\/\d{2}\/\d{4}$/;
/** `money` usa espaço não separável depois de "R$" (Intl pt-BR); os testes comparam com espaço comum. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\u00a0/g, ' '));

/** Proposta aceita no ensaio (falha o teste com a causa, se não). O resumo volta com espaço comum depois de "R$". */
function proposed(result: ProposeResult) {
  if (!result.ok) throw new Error(`${result.cause.kind}: ${result.cause.message} ${JSON.stringify(result.cause.fields)}`);
  return { ...result, summary: plain(result.summary) };
}
function refused(result: ProposeResult) {
  if (result.ok) throw new Error(`A proposta deveria falhar, mas gerou: ${result.summary}`);
  return result.cause;
}
/** Mensagem principal e mensagens de campo da recusa. */
const messages = (cause: ReturnType<typeof refused>) => [cause.message, ...cause.fields.map((field) => field.message)];
const one = (ctx: ExecutionContext, tool: string, args: Record<string, unknown>) => nero.propose(ctx, [{ tool, args }]);
const proposalsOf = (opportunityId: string) => f.db.select().from(s.crmProposals).where(eq(s.crmProposals.opportunityId, opportunityId));
const CHANGED = 'O resultado desta operação mudou desde o resumo. Peça uma nova proposta para conferir antes de confirmar.';
/** Lead com negociação de Consultoria e já vinculado a um cliente com o mesmo nome. */
async function linkedLead(name: string, email: string) {
  const lead = await f.lead(name, { email, serviceId: f.service.id });
  const [customer] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name, email }).returning();
  await f.db.update(s.crmContacts).set({ customerId: customer.id }).where(eq(s.crmContacts.id, lead.leadId));
  return { ...lead, customerId: customer.id };
}

describe('leituras de proposta', () => {
  it('buscar_propostas: por nome e situação, só da empresa da conversa, com memória', async () => {
    const diego = await f.lead('Diego Ramos', { email: 'diego@example.test', serviceId: f.service.id });
    const sentId = await f.proposal(diego.opportunityId);
    const acceptedId = await f.acceptedProposal(diego.opportunityId);
    const other = await f.secondCompany('Filial Propostas');
    const [otherService] = await f.db.insert(s.services).values({ companyId: other, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
    const elsewhere = await f.lead('Diego Ramos', { email: 'diego@filial.test', companyId: other, serviceId: otherService.id });
    await f.proposal(elsewhere.opportunityId, { companyId: other, items: [{ serviceId: otherService.id, quantity: '1.0000', unitPrice: '1000.00' }] });
    const ctx = await f.neroContext();

    const all = await nero.read(ctx, 'buscar_propostas')({ busca: 'Diego', situacao: 'TODAS' });
    expect((all.output.propostas as { id: string }[]).map((item) => item.id).sort()).toEqual([sentId, acceptedId].sort());
    expect(all.memory).toBe('Busca de propostas por "Diego": 2 encontradas.');
    const accepted = await nero.read(ctx, 'buscar_propostas')({ busca: 'Diego', situacao: 'ACEITA' });
    expect(plain(accepted.output)).toEqual({ total: 1, propostas: [{ id: acceptedId, codigo: expect.stringMatching(/^P-\d{6}$/), destinatario: 'Diego Ramos', lead: 'Diego Ramos',
      situacao: 'aceita', total: 'R$ 1.000,00', criada_em: expect.stringMatching(DAY), tem_pedido: false }] });
    const none = await nero.read(ctx, 'buscar_propostas')({ busca: null, situacao: 'CONVERTIDA' });
    expect(none.memory).toBe('Lista de propostas: 0.');
  });

  it('consultar_proposta: itens, descontos, datas e pedido', async () => {
    const lia = await f.lead('Lia Consulta', { email: 'lia@example.test', serviceId: f.service.id });
    const id = await f.proposal(lia.opportunityId, { items: [
      { serviceId: f.service.id, quantity: '2.0000', unitPrice: '1000.00', discountType: 'PERCENT', discountInput: '10.00', description: 'Diagnóstico' },
      { serviceId: f.service.id, quantity: '1.5000', unitPrice: '100.00', discountType: 'AMOUNT', discountInput: '50.00' },
    ] });
    const ctx = await f.neroContext();
    const result = await nero.read(ctx, 'consultar_proposta')({ proposta_id: id });
    expect(plain(result.output)).toMatchObject({ id, situacao: 'enviada', destinatario: 'Lia Consulta', negociacao: { id: lia.opportunityId, titulo: 'Consultoria' },
      itens: [
        { servico: 'Consultoria', descricao: 'Diagnóstico', quantidade: '2', unitario: 'R$ 1.000,00', desconto: '10% (R$ 200,00)', total: 'R$ 1.800,00' },
        { servico: 'Consultoria', quantidade: '1,5', unitario: 'R$ 100,00', desconto: 'R$ 50,00', total: 'R$ 100,00' },
      ],
      bruto: 'R$ 2.150,00', descontos: 'R$ 250,00', total: 'R$ 1.900,00', enviada_em: expect.stringMatching(DAY), aceita_em: null, recusada_em: null, motivo_recusa: null, pedido: null });
    expect(result.memory).toMatch(/^Proposta P-\d{6} consultada \(enviada\)\.$/);
  });

  it('consultar_proposta mostra o pedido do rascunho convertido; proposta de outra empresa não é encontrada', async () => {
    const caio = await f.lead('Caio Pedido', { email: 'caio@example.test', serviceId: f.service.id });
    const converted = await f.convertedProposal(caio.opportunityId);
    const ctx = await f.neroContext();
    const result = await nero.read(ctx, 'consultar_proposta')({ proposta_id: converted.proposalId });
    expect(result.output.pedido).toEqual({ numero: converted.orderCode, situacao: 'rascunho' });
    const other = await f.secondCompany('Filial Consulta');
    await expect(nero.read(await f.neroContext({ companyId: other }), 'consultar_proposta')({ proposta_id: converted.proposalId })).rejects.toThrow('Proposta não encontrada');
  });

  it('enviar_proposta_pdf entrega o PDF ao usuário da conversa; falha de envio vira motivo fixo; outra empresa não é encontrada', async () => {
    const rui = await f.lead('Rui Documento', { email: 'rui@example.test', serviceId: f.service.id });
    const id = await f.proposal(rui.opportunityId);
    const delivery = new RecordingDelivery();
    const ctx = await f.neroContext();
    const sent = await f.nero({ delivery }).read(ctx, 'enviar_proposta_pdf')({ proposta_id: id });
    const code = String((sent.output as { proposta: string }).proposta);
    expect(sent.output).toEqual({ ok: true, proposta: expect.stringMatching(/^P-\d{6}$/), envio: 'o arquivo segue junto com a sua resposta' });
    expect(sent.memory).toBe(`PDF da proposta ${code} enviado.`);
    expect(sent.documents).toEqual([{ mediaId: 'media-de-teste', fileName: `${code}.pdf`, title: `Proposta ${code} (Rui Documento)` }]);
    expect(delivery.files[0].bytes.subarray(0, 4).toString()).toBe('%PDF');
    expect(delivery.files[0]).toMatchObject({ mimeType: 'application/pdf' });
    const failed = await nero.read(ctx, 'enviar_proposta_pdf')({ proposta_id: id }); // fixture padrão: upload indisponível
    expect(failed.output).toEqual({ ok: false, proposta: code, motivo: 'Não consegui gerar o arquivo agora' });
    expect(failed.memory).toBe(`PDF da proposta ${code} não enviado: Não consegui gerar o arquivo agora.`);
    const other = await f.secondCompany('Filial PDF');
    await expect(f.nero({ delivery }).read(await f.neroContext({ companyId: other }), 'enviar_proposta_pdf')({ proposta_id: id })).rejects.toThrow('Proposta não encontrada');
    expect(delivery.files).toHaveLength(1);
  });
});

describe('formulários', () => {
  const opt = { plan: randomUUID(), monthly: randomUUID(), yearly: randomUUID(), topics: randomUUID(), seo: randomUUID(), ads: randomUUID(), notes: randomUUID() };
  const extraFields = [
    { id: opt.plan, kind: 'SELECT', label: 'Plano', required: false, options: [{ id: opt.monthly, label: 'Mensal' }, { id: opt.yearly, label: 'Anual' }] },
    { id: opt.topics, kind: 'MULTI_SELECT', label: 'Interesses', required: false, options: [{ id: opt.seo, label: 'SEO' }, { id: opt.ads, label: 'Anúncios' }] },
    { id: opt.notes, kind: 'LONG_TEXT', label: 'Mensagem', required: false },
  ];

  it('listar_formularios: link só dos ativos, a partir de WEB_ORIGIN, com contagem; outra empresa não aparece', async () => {
    const active = await f.form('Captação Ativo');
    await f.form('Captação Pausado', { status: 'INACTIVE' });
    await f.submitForm(active.slug, 11);
    const other = await f.secondCompany('Filial Formulários');
    await f.form('Captação da Filial', { companyId: other });
    const ctx = await f.neroContext();
    const all = await nero.read(ctx, 'listar_formularios')({ busca: 'Captação', situacao: 'TODOS' });
    expect(all.output).toEqual({ total: 2, formularios: expect.arrayContaining([
      { id: active.id, nome: 'Captação Ativo', situacao: 'ativo', link: `https://app.example.test/f/${active.slug}`, entradas: 1, ultima_entrada: expect.stringMatching(DAY) },
      { id: expect.any(String), nome: 'Captação Pausado', situacao: 'inativo', link: null, entradas: 0, ultima_entrada: null },
    ]) });
    expect(all.memory).toBe('Lista de formulários: 2.');
    const onlyActive = await nero.read(ctx, 'listar_formularios')({ busca: 'Captação', situacao: 'ATIVOS' });
    expect((onlyActive.output.formularios as { nome: string }[]).map((item) => item.nome)).toEqual(['Captação Ativo']);
  });

  it('listar_formularios com WEB_ORIGIN inválido: link nulo, aviso e log sem dados', async () => {
    const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('WEB_ORIGIN', 'http://inseguro.example.test');
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await f.form('Origem Inválida');
      const result = await nero.read(await f.neroContext(), 'listar_formularios')({ busca: 'Origem Inválida', situacao: 'ATIVOS' });
      expect(result.output).toMatchObject({ aviso: 'link indisponível no momento', formularios: [{ nome: 'Origem Inválida', link: null }] });
      const logged = spy.mock.calls.map(([payload]) => payload).filter((payload) => (payload as { event?: string })?.event === 'nero_form_link_unavailable');
      expect(logged).toEqual([{ event: 'nero_form_link_unavailable', companyId: f.seed.companyId, runId: expect.any(String) }]);
    } finally {
      spy.mockRestore();
      vi.stubEnv('WEB_ORIGIN', 'https://app.example.test');
      vi.stubEnv('NODE_ENV', 'test');
    }
  });

  it('entradas_formulario: lista resumida sem respostas e resposta completa com rótulos', async () => {
    const form = await f.form('Orçamento Nero', { extraFields });
    await f.submitForm(form.slug, 12);
    await f.submitForm(form.slug, 13, { [opt.plan]: opt.yearly, [opt.topics]: [opt.seo, opt.ads], [opt.notes]: 'x'.repeat(600) });
    const ctx = await f.neroContext();
    const list = await nero.read(ctx, 'entradas_formulario')({ formulario_id: form.id, entrada_id: null });
    expect(list.output).toEqual({ total: 2, entradas: [
      { id: expect.any(String), lead_id: expect.any(String), formulario: 'Orçamento Nero', recebida_em: expect.stringMatching(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/), nome: 'Pessoa 13', telefone: expect.any(String), email: 'pessoa13@example.test' },
      expect.objectContaining({ nome: 'Pessoa 12' }),
    ] });
    expect(JSON.stringify(list.output)).not.toContain('respostas');
    expect(list.memory).toBe('Entradas de formulário: 2.');
    const entryId = (list.output.entradas as { id: string }[])[0].id;
    const full = await nero.read(ctx, 'entradas_formulario')({ formulario_id: null, entrada_id: entryId });
    const answers = (full.output.entrada as { respostas: { pergunta: string; resposta: string }[] }).respostas;
    expect(answers).toEqual(expect.arrayContaining([
      { pergunta: 'Plano', resposta: 'Anual' },
      { pergunta: 'Interesses', resposta: 'SEO, Anúncios' },
      { pergunta: 'Mensagem', resposta: `${'x'.repeat(500)}…` },
    ]));
    expect(full.memory).toBe('Resposta de formulário consultada.');
    for (const memory of [list.memory, full.memory]) expect(memory).not.toMatch(/Pessoa|example\.test|119/);
  });

  it('entradas_formulario de outra empresa: nada na lista e "Entrada não encontrada" na resposta', async () => {
    const other = await f.secondCompany('Filial Entradas');
    const theirs = await f.form('Deles', { companyId: other });
    await f.submitForm(theirs.slug, 14);
    const [entry] = await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.formId, theirs.id));
    const ctx = await f.neroContext();
    expect((await nero.read(ctx, 'entradas_formulario')({ formulario_id: theirs.id, entrada_id: null })).output).toEqual({ total: 0, entradas: [] });
    await expect(nero.read(ctx, 'entradas_formulario')({ formulario_id: null, entrada_id: entry.id })).rejects.toThrow('Entrada não encontrada');
  });
});

describe('deliverDocument (regra única de envio e recusa)', () => {
  class FailingDelivery extends NeroDocumentDelivery {
    constructor(private readonly failure: Error) { super(undefined as never, undefined as never, undefined as never); }
    override async upload(): Promise<UploadedDocument> { throw this.failure; }
  }
  const file = { bytes: Buffer.from('%PDF-conteudo-sigiloso'), fileName: 'P-000001.pdf', mimeType: 'application/pdf' as const };
  async function attempt(failure: Error) {
    const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const ctx = await f.neroContext();
      const result = await deliverDocument(new FailingDelivery(failure), ctx, file);
      const events = spy.mock.calls.map(([payload]) => payload as Record<string, unknown>).filter((payload) => String(payload?.event).startsWith('nero_document_'));
      return { result, events, ctx };
    } finally { spy.mockRestore(); }
  }

  it('TOO_LARGE e CAPACITY viram recusa fixa com o evento nero_document_staging_refused, sem dados do arquivo', async () => {
    const tooLarge = await attempt(new WahaStagingError('TOO_LARGE'));
    expect(tooLarge.result).toEqual({ refusal: 'O arquivo é grande demais para enviar pelo WhatsApp', code: 'TOO_LARGE' });
    expect(tooLarge.events).toEqual([{ event: 'nero_document_staging_refused', companyId: tooLarge.ctx.companyId, runId: tooLarge.ctx.runId, code: 'TOO_LARGE' }]);
    const capacity = await attempt(new WahaStagingError('CAPACITY'));
    expect(capacity.result).toEqual({ refusal: 'O envio de arquivos está ocupado agora. Tente novamente em instantes', code: 'CAPACITY' });
    expect(capacity.events).toEqual([{ event: 'nero_document_staging_refused', companyId: capacity.ctx.companyId, runId: capacity.ctx.runId, code: 'CAPACITY' }]);
    expect(JSON.stringify([tooLarge.events, capacity.events])).not.toMatch(/sigiloso|P-000001/);
  });

  it('erro genérico vira "Não consegui gerar o arquivo agora" com o evento nero_document_upload_failed', async () => {
    const generic = await attempt(new Error('segredo do provedor'));
    expect(generic.result).toEqual({ refusal: 'Não consegui gerar o arquivo agora', code: 'FAILED' });
    expect(generic.events).toEqual([{ event: 'nero_document_upload_failed', companyId: generic.ctx.companyId, runId: generic.ctx.runId,
      errorType: 'Error', code: undefined, httpStatus: undefined, providerCode: undefined }]);
    expect(JSON.stringify(generic.events)).not.toContain('segredo');
  });

  it('envio concluído devolve o documento enviado', async () => {
    const ok = await deliverDocument(new RecordingDelivery(), await f.neroContext(), file);
    expect(ok).toEqual({ uploaded: { mediaId: 'media-de-teste' } });
  });
});

describe('criar_proposta: negociação, preço e limites', () => {
  it('o ensaio não grava; o resumo é exato, sem ids nem número; a confirmação emite a proposta com ator NERO', async () => {
    const gil = await linkedLead('Gil Vinculado', 'gil@example.test');
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: gil.opportunityId, itens: [{ servico_id: f.service.id }] }));
    expect(result.summary).toContain('1. Nova proposta para Gil Vinculado (negociação: Consultoria), emitida ao gravar (fica como enviada): Consultoria: 1 × R$ 1.000,00 = R$ 1.000,00; total R$ 1.000,00');
    expect(result.summary).not.toContain(' · ');
    expect(result.summary).not.toMatch(UUID);
    expect(result.summary).not.toMatch(/P-\d{6}/);
    expect(await proposalsOf(gil.opportunityId)).toHaveLength(0);
    const confirmed = await nero.actions.confirm(result.actionId, ctx);
    expect(plain(confirmed)).toMatchObject({ status: 'EXECUTED', labels: [expect.stringMatching(/^Proposta P-\d{6}: Gil Vinculado, R\$ 1\.000,00$/)] });
    const [row] = await proposalsOf(gil.opportunityId);
    expect(row).toMatchObject({ status: 'SENT', customerId: gil.customerId, totalAmount: '1000.00' });
    expect(row.issuedSnapshot).not.toBeNull();
    const events = await f.db.select().from(s.crmProposalEvents).where(eq(s.crmProposalEvents.proposalId, row.id));
    for (const event of events) expect(event).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });
  });

  it('preço dito e descontos em % e em R$: o resumo avisa o catálogo e os totais do resumo são os gravados', async () => {
    const ana = await linkedLead('Ana Preço', 'ana.preco@example.test');
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: ana.opportunityId, itens: [
      { servico_id: f.service.id, quantidade: 2, valor_unitario: '900', desconto: { tipo: 'PERCENTUAL', valor: '10' } },
      { servico_id: f.service.id, quantidade: '1', desconto: { tipo: 'VALOR', valor: '100,00' }, descricao: 'Revisão mensal' },
    ] }));
    expect(result.summary).toContain('Consultoria: 2 × R$ 900,00 (catálogo: R$ 1.000,00), desconto 10% (R$ 180,00) = R$ 1.620,00; Consultoria: 1 × R$ 1.000,00, desconto R$ 100,00 = R$ 900,00; total R$ 2.520,00 (bruto R$ 2.800,00, descontos R$ 280,00)');
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [row] = await proposalsOf(ana.opportunityId);
    expect(row).toMatchObject({ subtotalAmount: '2800.00', discountAmount: '280.00', totalAmount: '2520.00' });
    const items = await f.db.select().from(s.crmProposalItems).where(eq(s.crmProposalItems.proposalId, row.id));
    expect(items.map((i) => [i.unitPrice, i.discountType, i.discountInput, i.totalAmount, i.descriptionSnapshot]).sort()).toEqual([
      ['1000.00', 'AMOUNT', '100.00', '900.00', 'Revisão mensal'], ['900.00', 'PERCENT', '10.00', '1620.00', null],
    ].sort());
  });

  it('sem proposals.change_price, preço ou desconto fora do catálogo é negado com a orientação padrão', async () => {
    const bia = await linkedLead('Bia Sem Preço', 'bia@example.test');
    const userId = await f.member(['crm.access', 'customers.access', 'services.access', 'proposals.access', 'proposals.manage']);
    const ctx = await f.neroContext({ userId });
    for (const item of [{ servico_id: f.service.id, valor_unitario: '800' }, { servico_id: f.service.id, desconto: { tipo: 'PERCENTUAL', valor: '5' } }]) {
      expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: bia.opportunityId, itens: [item] }))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
    }
    expect(proposed(await one(ctx, 'criar_proposta', { negociacao_id: bia.opportunityId, itens: [{ servico_id: f.service.id }] })).summary).toContain('R$ 1.000,00');
  });

  it('serviço sem preço no catálogo exige o valor', async () => {
    const [free] = await f.db.insert(s.services).values({ companyId: f.seed.companyId, name: 'Projeto sob medida', suggestedUnitPrice: null }).returning();
    const caio = await linkedLead('Caio Sem Catálogo', 'caio.catalogo@example.test');
    const ctx = await f.neroContext();
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: caio.opportunityId, itens: [{ servico_id: free.id }] })).message)
      .toBe('O serviço Projeto sob medida não tem preço no catálogo. Informe o valor.');
    const ok = proposed(await one(ctx, 'criar_proposta', { negociacao_id: caio.opportunityId, itens: [{ servico_id: free.id, valor_unitario: '5.000,00' }] }));
    expect(ok.summary).toContain('Projeto sob medida: 1 × R$ 5.000,00 = R$ 5.000,00');
    expect(ok.summary).not.toContain('catálogo');
  });

  it('serviço inativo e sem preço dá "Serviço inválido ou inativo", não o aviso de preço', async () => {
    const [off] = await f.db.insert(s.services).values({ companyId: f.seed.companyId, name: 'Projeto descontinuado', suggestedUnitPrice: null, status: 'INACTIVE' }).returning();
    const duda = await linkedLead('Duda Serviço Inativo', 'duda.inativo@example.test');
    const ctx = await f.neroContext();
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: duda.opportunityId, itens: [{ servico_id: off.id }] })).message)
      .toBe('Serviço inválido ou inativo');
  });

  it('limites e combinações inválidas têm as mensagens da Spec', async () => {
    const dani = await linkedLead('Dani Limites', 'dani@example.test');
    const ctx = await f.neroContext();
    const item = { servico_id: f.service.id };
    expect(messages(refused(await one(ctx, 'criar_proposta', { negociacao_id: dani.opportunityId, itens: Array.from({ length: 11 }, () => item) })))).toContain('Pelo WhatsApp a proposta aceita até 10 itens.');
    expect(messages(refused(await one(ctx, 'criar_proposta', { negociacao_id: dani.opportunityId, itens: [{ ...item, desconto: { tipo: 'PERCENTUAL', valor: '150' } }] })))).toContain('O desconto em porcentagem vai de 0 a 100.');
    expect(messages(refused(await one(ctx, 'criar_proposta', { itens: [item] })))).toContain('Diga para qual negociação ou cliente é a proposta.');
    expect(messages(refused(await one(ctx, 'criar_proposta', { negociacao_id: dani.opportunityId, lead_id: dani.leadId, itens: [item] })))).toContain('Informe o lead só quando a proposta for para um cliente sem negociação.');
    expect(messages(refused(await one(ctx, 'criar_proposta', { negociacao_id: dani.opportunityId, cpf_cnpj: '52998224725', itens: [item] })))).toContain('O CPF/CNPJ só é usado quando o cliente será cadastrado.');
    expect(messages(refused(await one(ctx, 'criar_proposta', { negociacao_id: dani.opportunityId, itens: [{ ...item, desconto: { tipo: 'VALOR', valor: '1500' } }] })))).toContain('Desconto maior que o valor do item');
  });

  it('mudança de preço no catálogo entre o resumo e a confirmação faz a confirmação falhar sem gravar', async () => {
    const [service] = await f.db.insert(s.services).values({ companyId: f.seed.companyId, name: 'Auditoria', suggestedUnitPrice: '700.00' }).returning();
    const eva = await linkedLead('Eva Catálogo', 'eva@example.test');
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: eva.opportunityId, itens: [{ servico_id: service.id }] }));
    await f.db.update(s.services).set({ suggestedUnitPrice: '750.00' }).where(eq(s.services.id, service.id));
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    expect(await proposalsOf(eva.opportunityId)).toHaveLength(0);
  });
});

describe('criar_proposta: cliente e negociação (D7, D8, D9)', () => {
  it('lead sem cliente e sem parecidos: avisa o cadastro com o CPF/CNPJ informado e cria o cliente na confirmação', async () => {
    const lead = await f.lead('Fábio Novo Cliente', { email: 'fabio.novo@example.test', serviceId: f.service.id });
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lead.opportunityId, cpf_cnpj: '529.982.247-25', itens: [{ servico_id: f.service.id }] }));
    expect(result.summary).toContain('; total R$ 1.000,00 · Será cadastrado o cliente Fábio Novo Cliente (CPF/CNPJ 529.982.247-25).');
    expect(await f.db.select().from(s.customers).where(eq(s.customers.name, 'Fábio Novo Cliente'))).toHaveLength(0);
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [customer] = await f.db.select().from(s.customers).where(eq(s.customers.name, 'Fábio Novo Cliente'));
    expect(customer).toMatchObject({ taxId: '52998224725', email: 'fabio.novo@example.test' });
    const [linked] = await f.db.select().from(s.crmActivities).where(and(eq(s.crmActivities.contactId, lead.leadId), eq(s.crmActivities.kind, 'CUSTOMER_LINKED')));
    expect(linked).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });
  });

  it('com clientes parecidos: avisa no resumo; um parecido novo entre o resumo e a confirmação faz falhar', async () => {
    const lead = await f.lead('Gabi Parecida', { email: 'gabi@example.test', serviceId: f.service.id });
    await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Gabi Parecida' });
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lead.opportunityId, itens: [{ servico_id: f.service.id }] }));
    expect(result.summary).toContain(' · Será cadastrado o cliente Gabi Parecida. · ⚠️ Já existem clientes parecidos: Gabi Parecida.');
    await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'G. Parecida ME', email: 'gabi@example.test' });
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
    expect(await proposalsOf(lead.opportunityId)).toHaveLength(0);
  });

  it('cliente_id vincula o cliente existente sem customers.create; sem cliente_id e sem customers.create é negado', async () => {
    const lead = await f.lead('Hugo Vincula', { email: 'hugo@example.test', serviceId: f.service.id });
    const [customer] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Hugo Vincula Ltda' }).returning();
    const userId = await f.member(['crm.access', 'customers.access', 'services.access', 'proposals.access', 'proposals.manage']);
    const ctx = await f.neroContext({ userId });
    expect(refused(await one(ctx, 'criar_proposta', { negociacao_id: lead.opportunityId, itens: [{ servico_id: f.service.id }] }))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
    const result = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lead.opportunityId, cliente_id: customer.id, itens: [{ servico_id: f.service.id }] }));
    expect(result.summary).toContain('Nova proposta para Hugo Vincula Ltda (negociação: Consultoria)');
    expect(result.summary).toContain(' · O lead será vinculado ao cliente Hugo Vincula Ltda.');
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [contact] = await f.db.select().from(s.crmContacts).where(eq(s.crmContacts.id, lead.leadId));
    expect(contact.customerId).toBe(customer.id);
  });

  it('CPF/CNPJ já cadastrado é recusado com a mensagem do domínio', async () => {
    await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Dono do CPF', kind: 'PF', taxId: '11144477735' });
    const lead = await f.lead('Íris Documento', { email: 'iris@example.test', serviceId: f.service.id });
    const cause = refused(await one(await f.neroContext(), 'criar_proposta', { negociacao_id: lead.opportunityId, cpf_cnpj: '111.444.777-35', itens: [{ servico_id: f.service.id }] }));
    expect(cause).toMatchObject({ kind: 'CONFLICT', message: 'CPF/CNPJ já cadastrado. Confirme e selecione o cliente existente.' });
  });

  it('cliente sem negociação: cria entrada NERO e negociação; sem crm.create é negado', async () => {
    const [customer] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Jonas Sem Negócio', email: 'jonas@example.test' }).returning();
    const limited = await f.neroContext({ userId: await f.member(['crm.access', 'customers.access', 'services.access', 'proposals.access', 'proposals.manage', 'customers.create', 'proposals.change_price']) });
    expect(refused(await one(limited, 'criar_proposta', { cliente_id: customer.id, itens: [{ servico_id: f.service.id }] }))).toMatchObject({ kind: 'FORBIDDEN', message: NOT_ALLOWED_GUIDANCE });
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'criar_proposta', { cliente_id: customer.id, itens: [{ servico_id: f.service.id }] }));
    expect(result.summary).toContain('1. Nova proposta para Jonas Sem Negócio (nova negociação: Consultoria), emitida ao gravar (fica como enviada):');
    expect(await f.db.select().from(s.crmContacts).where(eq(s.crmContacts.customerId, customer.id))).toHaveLength(0);
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [contact] = await f.db.select().from(s.crmContacts).where(eq(s.crmContacts.customerId, customer.id));
    const [entry] = await f.db.select().from(s.crmLeadEntries).where(eq(s.crmLeadEntries.contactId, contact.id));
    expect(entry).toMatchObject({ captureKind: 'NERO', sourceNamespace: 'nero:action' });
    expect(await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.contactId, contact.id))).toHaveLength(1);
  });

  it('cliente com dois leads exige lead_id', async () => {
    const [customer] = await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Karla Dois Leads' }).returning();
    const first = await f.lead('Karla Comercial', { email: 'karla1@example.test' });
    const second = await f.lead('Karla Financeiro', { email: 'karla2@example.test' });
    await f.db.update(s.crmContacts).set({ customerId: customer.id }).where(eq(s.crmContacts.id, first.leadId));
    await f.db.update(s.crmContacts).set({ customerId: customer.id }).where(eq(s.crmContacts.id, second.leadId));
    const ctx = await f.neroContext();
    expect(refused(await one(ctx, 'criar_proposta', { cliente_id: customer.id, itens: [{ servico_id: f.service.id }] })).message).toBe('Esse cliente tem mais de um lead. Diga qual deles devo usar.');
    expect(proposed(await one(ctx, 'criar_proposta', { cliente_id: customer.id, lead_id: second.leadId, itens: [{ servico_id: f.service.id }] })).summary).toContain('(nova negociação: Consultoria)');
  });
});

describe('criar_proposta: etapa e encadeamento', () => {
  it('etapa configurada: o resumo avisa; mudar o ajuste antes da confirmação faz falhar; confirmada, a negociação muda', async () => {
    const lara = await linkedLead('Lara Etapa', 'lara@example.test');
    const stage = await f.configureSentStage(lara.opportunityId);
    try {
      const ctx = await f.neroContext();
      const first = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lara.opportunityId, itens: [{ servico_id: f.service.id }] }));
      expect(first.summary).toContain(` · A negociação passará para a etapa ${stage.name}.`);
      await f.clearSentStage();
      expect(await nero.actions.confirm(first.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT', message: CHANGED } });
      await f.configureSentStage(lara.opportunityId);
      const second = proposed(await one(ctx, 'criar_proposta', { negociacao_id: lara.opportunityId, itens: [{ servico_id: f.service.id }] }));
      expect(await nero.actions.confirm(second.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
      const [deal] = await f.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, lara.opportunityId));
      expect(deal.stageId).toBe(stage.id);
    } finally {
      await f.clearSentStage();
    }
  });

  it('criar_cliente + criar_proposta com $ref: duas linhas no resumo e os dois gravados na confirmação', async () => {
    const ctx = await f.neroContext();
    const result = proposed(await nero.propose(ctx, [
      { tool: 'criar_cliente', args: { name: 'Mauro Encadeado', email: 'mauro@example.test' } },
      { tool: 'criar_proposta', args: { cliente_id: { $ref: 0 }, itens: [{ servico_id: f.service.id }] } },
    ]));
    expect(result.summary.split('\n').filter((line) => /^\d+\. /.test(line))).toHaveLength(2);
    expect(result.summary).toContain('2. Nova proposta para Mauro Encadeado (nova negociação: Consultoria)');
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'EXECUTED' });
    const [customer] = await f.db.select().from(s.customers).where(eq(s.customers.name, 'Mauro Encadeado'));
    expect(await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.customerId, customer.id))).toHaveLength(1);
  });
});

describe('registrar_aceite e registrar_recusa (RN-08)', () => {
  const codeOf = async (id: string) => {
    const [row] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id));
    return `P-${String(row.proposalNumber).padStart(6, '0')}`;
  };

  it('aceite de proposta enviada: resumo exato, ensaio não grava, confirmação aceita com ator NERO e não mexe na negociação', async () => {
    const nina = await f.lead('Nina Aceite', { email: 'nina@example.test', serviceId: f.service.id });
    const id = await f.proposal(nina.opportunityId);
    const code = await codeOf(id);
    const [dealBefore] = await f.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, nina.opportunityId));
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'registrar_aceite', { proposta_id: id }));
    expect(result.summary).toContain(`1. Registrar que Nina Aceite aceitou a proposta ${code} (R$ 1.000,00).`);
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].status).toBe('SENT');
    expect(await nero.actions.confirm(result.actionId, ctx)).toEqual({ status: 'EXECUTED', labels: [`Proposta ${code} aceita`] });
    const [row] = await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id));
    expect(row.status).toBe('ACCEPTED');
    const [event] = await f.db.select().from(s.crmProposalEvents).where(and(eq(s.crmProposalEvents.proposalId, id), eq(s.crmProposalEvents.eventType, 'ACCEPTED')));
    expect(event).toMatchObject({ actorType: 'NERO', actorUserId: f.seed.ownerId });
    const [dealAfter] = await f.db.select().from(s.crmOpportunities).where(eq(s.crmOpportunities.id, nina.opportunityId));
    expect({ stage: dealAfter.stageId, status: dealAfter.commercialStatus }).toEqual({ stage: dealBefore.stageId, status: dealBefore.commercialStatus });
  });

  it('recusa com motivo', async () => {
    const otto = await f.lead('Otto Recusa', { email: 'otto@example.test', serviceId: f.service.id });
    const id = await f.proposal(otto.opportunityId);
    const code = await codeOf(id);
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'registrar_recusa', { proposta_id: id, motivo: 'Achou caro' }));
    expect(result.summary).toContain(`1. Registrar que Otto Recusa recusou a proposta ${code} (R$ 1.000,00); motivo: Achou caro.`);
    expect(await nero.actions.confirm(result.actionId, ctx)).toEqual({ status: 'EXECUTED', labels: [`Proposta ${code} recusada`] });
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0]).toMatchObject({ status: 'DECLINED', declineReason: 'Achou caro' });
  });

  it('só de proposta enviada; mudança pelo site entre o resumo e a confirmação falha por versão', async () => {
    const pia = await f.lead('Pia Versão', { email: 'pia@example.test', serviceId: f.service.id });
    const accepted = await f.acceptedProposal(pia.opportunityId);
    const ctx = await f.neroContext();
    expect(refused(await one(ctx, 'registrar_recusa', { proposta_id: accepted })).message)
      .toBe(`Só dá para registrar aceite ou recusa de proposta enviada. A proposta ${await codeOf(accepted)} está aceita.`);
    const sent = await f.proposal(pia.opportunityId);
    const result = proposed(await one(ctx, 'registrar_aceite', { proposta_id: sent }));
    await withCallerContext(f.app.get(ProposalsService)).transition({ userId: f.seed.ownerId, companyId: f.seed.companyId }, sent, 'decline', { expectedVersion: await f.proposalVersion(sent) }, randomUUID());
    expect(await nero.actions.confirm(result.actionId, ctx)).toMatchObject({ status: 'FAILED', cause: { kind: 'CONFLICT' } });
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, sent)))[0].status).toBe('DECLINED');
  });

  it('proposta de outra empresa não é encontrada', async () => {
    const other = await f.secondCompany('Filial Aceite');
    const [otherService] = await f.db.insert(s.services).values({ companyId: other, name: 'Consultoria', suggestedUnitPrice: '1000.00' }).returning();
    const lead = await f.lead('Quim Filial', { email: 'quim@filial.test', companyId: other, serviceId: otherService.id });
    const id = await f.proposal(lead.opportunityId, { companyId: other, items: [{ serviceId: otherService.id, quantity: '1.0000', unitPrice: '1000.00' }] });
    expect(refused(await one(await f.neroContext(), 'registrar_aceite', { proposta_id: id })).message).toBe('Proposta não encontrada');
  });
});

describe('converter_proposta (RN-09, RN-10, D10)', () => {
  const codeOf = async (id: string) => `P-${String((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].proposalNumber).padStart(6, '0')}`;

  it('de proposta aceita: resumo exato, ensaio sem pedido, confirmação cria o rascunho com itens congelados e sem parcelas', async () => {
    const rita = await f.lead('Rita Conversão', { email: 'rita.conv@example.test', serviceId: f.service.id });
    const id = await f.acceptedProposal(rita.opportunityId, {});
    const code = await codeOf(id);
    const ctx = await f.neroContext();
    const result = proposed(await one(ctx, 'converter_proposta', { proposta_id: id }));
    expect(result.summary).toContain(`1. Gerar o rascunho do pedido da proposta ${code} (Rita Conversão, R$ 1.000,00), com os itens e valores da proposta e sem parcelas. Depois é preciso informar o pagamento e confirmar o pedido.`);
    expect(result.summary).not.toMatch(/pedido \d{5}/);
    expect(await f.db.select().from(s.sales).where(eq(s.sales.sourceProposalId, id))).toHaveLength(0);
    const confirmed = await nero.actions.confirm(result.actionId, ctx);
    expect(confirmed).toMatchObject({ status: 'EXECUTED', labels: [expect.stringMatching(new RegExp(`^Rascunho do pedido \\d{5} criado da proposta ${code}$`))] });
    const [sale] = await f.db.select().from(s.sales).where(eq(s.sales.sourceProposalId, id));
    expect(sale).toMatchObject({ status: 'DRAFT', totalAmount: '1000.00' });
    expect((await f.db.select().from(s.saleItems).where(eq(s.saleItems.saleId, sale.id))).map((i) => i.serviceNameSnapshot)).toEqual(['Consultoria']);
    expect(await f.db.select().from(s.saleInstallments).where(eq(s.saleInstallments.saleId, sale.id))).toHaveLength(0);
    expect((await f.db.select().from(s.crmProposals).where(eq(s.crmProposals.id, id)))[0].status).toBe('ACCEPTED');
  });

  it('com pedido ativo recusa com o número; proposta não aceita recusa com a situação', async () => {
    const sara = await f.lead('Sara Pedido Ativo', { email: 'sara.pedido@example.test', serviceId: f.service.id });
    const converted = await f.convertedProposal(sara.opportunityId);
    const ctx = await f.neroContext();
    expect(refused(await one(ctx, 'converter_proposta', { proposta_id: converted.proposalId })).message)
      .toBe(`A proposta ${await codeOf(converted.proposalId)} já tem o pedido ${converted.orderCode} (rascunho). Use esse pedido.`);
    const sent = await f.proposal(sara.opportunityId);
    expect(refused(await one(ctx, 'converter_proposta', { proposta_id: sent })).message)
      .toBe(`Só dá para gerar pedido de proposta aceita. A proposta ${await codeOf(sent)} está enviada.`);
  });
});

describe('prompt (Spec seção 12)', () => {
  const PREVIOUS_VERSION = '2026-12-08.1'; // valor antes desta entrega
  const base = { companies: [{ label: 'Empresa de teste', today: '2030-01-15' }], focus: 'Empresa de teste', pendingSummaries: [] };
  it('temas novos nas linhas de consulta e de permissão; leitura para todos; seção de gravação só para quem grava', () => {
    const text = buildInstructions({ ...base, canWrite: true });
    expect(text).toContain('relatórios, leads, a agenda de reuniões, propostas e formulários, dados da empresa e do certificado');
    expect(text).toContain('desativar usuário, consultar propostas, enviar o PDF da proposta, criar proposta, registrar aceite ou recusa, gerar pedido da proposta, consultar formulários e suas entradas, responda exatamente');
    expect(text).toContain('- Propostas e formulários: para criar proposta, ache a negociação com buscar_leads');
    expect(text).toContain('Nunca pergunte se o cliente é pessoa física ou jurídica');
    const readOnly = buildInstructions({ ...base, canWrite: false });
    expect(readOnly).toContain('- Para mandar o PDF de uma proposta, use enviar_proposta_pdf');
    expect(readOnly).toContain('mande só o link de formulário ativo');
    expect(readOnly).not.toContain('- Propostas e formulários:');
  });
  it('NERO_PROMPT_VERSION subiu em relação à versão anterior', () => {
    expect(NERO_PROMPT_VERSION).not.toBe(PREVIOUS_VERSION);
    expect(NERO_PROMPT_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
});

describe('catálogo por permissão (Spec seção 12)', () => {
  const READS = ['buscar_propostas', 'consultar_proposta', 'enviar_proposta_pdf'];
  const MANAGE = ['criar_proposta', 'registrar_aceite', 'registrar_recusa'];
  const BASE = ['crm.access', 'customers.access', 'services.access', 'proposals.access'] as const;
  async function catalog(permissions: Parameters<CrmFixture['member']>[0] | 'OWNER') {
    const ctx = await f.neroContext(permissions === 'OWNER' ? {} : { userId: await f.member(permissions) });
    return { reads: nero.registry.readTools(ctx).map((tool) => tool.name), writes: nero.registry.writeOperations(ctx).map((op) => op.name) };
  }
  it('cada ferramenta aparece só com a permissão do site; o titular vê tudo', async () => {
    const outsider = await catalog(['sales.access']);
    for (const name of [...READS, 'listar_formularios', 'entradas_formulario']) expect(outsider.reads).not.toContain(name);
    for (const name of [...MANAGE, 'converter_proposta']) expect(outsider.writes).not.toContain(name);
    const reader = await catalog([...BASE]);
    expect(reader.reads).toEqual(expect.arrayContaining([...READS, 'entradas_formulario']));
    expect(reader.reads).not.toContain('listar_formularios');
    for (const name of [...MANAGE, 'converter_proposta']) expect(reader.writes).not.toContain(name);
    const manager = await catalog([...BASE, 'proposals.manage']);
    expect(manager.writes).toEqual(expect.arrayContaining(MANAGE));
    expect(manager.writes).not.toContain('converter_proposta');
    const converter = await catalog([...BASE, 'sales.access', 'sales.create', 'proposals.convert']);
    expect(converter.writes).toContain('converter_proposta');
    for (const name of MANAGE) expect(converter.writes).not.toContain(name);
    const forms = await catalog(['forms.access']);
    expect(forms.reads).toContain('listar_formularios');
    expect(forms.reads).not.toContain('entradas_formulario');
    const crm = await catalog(['crm.access']);
    expect(crm.reads).toContain('entradas_formulario');
    for (const name of [...READS, 'listar_formularios']) expect(crm.reads).not.toContain(name);
    const owner = await catalog('OWNER');
    expect(owner.reads).toEqual(expect.arrayContaining([...READS, 'listar_formularios', 'entradas_formulario']));
    expect(owner.writes).toEqual(expect.arrayContaining([...MANAGE, 'converter_proposta']));
  });
});

describe('legenda do PDF de relatório (sem travessão)', () => {
  it('usa parênteses para o período', async () => {
    await f.db.insert(s.customers).values({ companyId: f.seed.companyId, name: 'Cliente Legenda' });
    const delivery = new RecordingDelivery();
    const result = await f.nero({ delivery }).read(await f.neroContext(), 'enviar_relatorio_pdf')({ tipo: 'clientes', periodo: 'SEM_PERIODO', inicio: null, fim: null, busca: null });
    const title = result.documents?.[0]?.title ?? '';
    expect(title).toMatch(/^Relatório .+ \(.+\)$/);
    expect(title).not.toMatch(/[–—]/);
  });
});
