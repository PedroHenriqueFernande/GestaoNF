// Textos do Nero sem travessão (Spec Nero sem travessão, seções 5 e 8).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as s from '@gestaonf/database/schema';
import type { ProposeResult } from '../src/assistant/actions/action.service.js';
import type { ExecutionContext } from '../src/assistant/execution-context.js';
import { companyQuestion, resolveWahaCompany } from '../src/assistant/company-selection.js';
import { brDate, money } from '../src/assistant/nero-format.js';
import { describeFields } from '../src/assistant/tools/write-support.js';
import { setupNeroSales, type Fixture } from './nero-sales-fixture.js';

const DASH = /[–—]/;
let f: Fixture;
let nero: ReturnType<Fixture['nero']>;
let ctx: ExecutionContext;
beforeAll(async () => { f = await setupNeroSales('nero_dash'); nero = f.nero(); ctx = await f.neroContext(); }, 60_000);
afterAll(async () => { await f?.close(); });

function proposed(result: ProposeResult) {
  if (!result.ok) throw new Error(result.cause.message);
  return result;
}
const propose = async (tool: string, args: Record<string, unknown>) => proposed(await nero.actions.propose(ctx, [{ tool, args }]));
async function confirm(actionId: string) {
  const result = await nero.actions.confirm(actionId, ctx);
  if (result.status !== 'EXECUTED') throw new Error(`Confirmação não executou: ${result.status}`);
  return result.labels;
}
const item = (descricao: string | null = null) => ({ servico_id: f.service.id, quantidade: '1', valor_unitario: '1000.00', desconto: null, descricao });
const orderOf = async (saleId: string) => (await f.row(saleId)).orderCode;

describe('vendas: labels e resumos', () => {
  it('criar_venda: label "Venda N: Cliente, R$" e descrição do item depois de dois-pontos', async () => {
    const p = await propose('criar_venda', {
      cliente_id: f.customer.id, data: '2030-01-10', itens: [item('Revisão anual')],
      parcelas: [{ forma: 'PIX', valor: '1000.00', vencimento: '2030-02-10', recebida_em: null }], os: null, observacoes: null,
    });
    expect(p.summary).toContain(`Consultoria 1 × ${money('1000.00')}: Revisão anual`);
    expect(p.summary).not.toMatch(DASH);
    const [label] = await confirm(p.actionId);
    expect(label).toMatch(/^Venda \d{5}: Roberto Lima, /);
    expect(label.endsWith(money('1000.00'))).toBe(true);
  });

  it('criar_rascunho: label "Rascunho N: Cliente, R$"', async () => {
    const p = await propose('criar_rascunho', { cliente_id: f.customer.id, data: null, itens: [item()], parcelas: [], os: null, observacoes: null });
    expect(p.summary).not.toMatch(DASH);
    const [label] = await confirm(p.actionId);
    expect(label).toMatch(/^Rascunho \d{5}: Roberto Lima, /);
    expect(label.endsWith(money('1000.00'))).toBe(true);
  });

  it('confirmar_venda: resumo "Confirmar pedido N: ..." e label "Pedido N confirmado: Cliente, R$"', async () => {
    const draft = await f.draft();
    const code = await orderOf(draft.id);
    const p = await propose('confirmar_venda', { numero_pedido: code });
    expect(p.summary).toContain(`1. Confirmar pedido ${code}: Venda para Roberto Lima em 10/01/2030`);
    expect(p.summary).not.toMatch(DASH);
    expect(await confirm(p.actionId)).toEqual([`Pedido ${code} confirmado: Roberto Lima, ${money('1000.00')}`]);
  });

  it('alterar_venda: label "Pedido N alterado: Cliente, R$"', async () => {
    const draft = await f.draft();
    const code = await orderOf(draft.id);
    const p = await propose('alterar_venda', { numero_pedido: code, os: 'OS 77' });
    expect(await confirm(p.actionId)).toEqual([`Pedido ${code} alterado: Roberto Lima, ${money('1000.00')}`]);
  });
});

describe('baixa, estorno e cancelamento', () => {
  it('baixa: "; saldo da parcela"; estorno: "; motivo:"', async () => {
    const sale = await f.confirmed({ soldOn: ctx.today });
    const receipt = await propose('baixar_recebimento', { numero_pedido: sale.orderCode, parcela: 1, valor: '400.00', forma: 'PIX', recebido_em: null, referencia: null });
    expect(receipt.summary).toContain(`1. Baixa no pedido ${sale.orderCode} (Roberto Lima), parcela 1: ${money('400.00')} via Pix em ${brDate(ctx.today)}; saldo da parcela ${money('1000.00')} → ${money('600.00')}`);
    await confirm(receipt.actionId);
    const reversal = await propose('estornar_recebimento', { numero_pedido: sale.orderCode, parcela: 1, valor: null, data: null, motivo: 'Pix devolvido' });
    expect(reversal.summary).toContain(`1. Estorno no pedido ${sale.orderCode} (Roberto Lima), parcela 1: ${money('400.00')} recebido em ${brDate(ctx.today)}; motivo: Pix devolvido`);
  });

  it('cancelamento: "(Cliente, R$); motivo:"', async () => {
    const sale = await f.confirmed();
    const p = await propose('cancelar_venda', { numero_pedido: sale.orderCode, motivo: 'Cliente desistiu' });
    expect(p.summary).toContain(`1. Cancelar pedido ${sale.orderCode} (Roberto Lima, ${money('1000.00')}); motivo: Cliente desistiu`);
  });
});

describe('retrocompatibilidade (Spec seção 8)', () => {
  it('proposta pendente com o resumo antigo, com travessão, confirma depois da mudança', async () => {
    const sale = await f.confirmed();
    const p = await propose('cancelar_venda', { numero_pedido: sale.orderCode, motivo: 'Cliente desistiu' });
    const legacy = p.summary.replace('); motivo:', ') — motivo:');
    expect(legacy).toMatch(DASH);
    await f.db.update(s.assistantActions).set({ summaryText: legacy }).where(eq(s.assistantActions.id, p.actionId));
    expect(await confirm(p.actionId)).toEqual([`Pedido ${sale.orderCode} cancelado`]);
  });
});

describe('textos fixos sem banco', () => {
  const options = [
    { companyId: 'c1', companyLinkId: 'l1', tradeName: 'Alfa' },
    { companyId: 'c2', companyLinkId: 'l2', tradeName: 'Beta' },
  ];

  it('WAHA: lista "1. Empresa"; a resposta "1." ou "2" continua escolhendo', () => {
    const question = companyQuestion(options, 'TEXT');
    expect(question.body).toBe('Para qual empresa?\n\n1. Alfa\n2. Beta\n\nResponda com o número.');
    expect(resolveWahaCompany(question.snapshot ?? null, options, '1.')).toEqual(options[0]);
    expect(resolveWahaCompany(question.snapshot ?? null, options, '2')).toEqual(options[1]);
  });

  it('Meta: quando os títulos colidem, a lista numerada também usa "1. Empresa"', () => {
    const clash = [
      { companyId: 'c1', companyLinkId: 'l1', tradeName: 'Empresa de Serviços Gerais A' },
      { companyId: 'c2', companyLinkId: 'l2', tradeName: 'Empresa de Serviços Gerais B' },
    ];
    const question = companyQuestion(clash);
    expect(question.buttons).toBeUndefined();
    expect(question.body).toBe('Para qual empresa?\n\n1. Empresa de Serviços Gerais A\n2. Empresa de Serviços Gerais B\n\nResponda com o número.');
  });

  it('rótulos de anexo do Simples entre parênteses', () => {
    expect(describeFields({ simplesActivityCode: '12' })).toBe('Categoria da atividade no Simples Nacional: Construção civil (Anexo III)');
    expect(describeFields({ simplesActivityCode: '09' })).toBe('Categoria da atividade no Simples Nacional: Serviços sujeitos ao Fator R (Anexo III ou V)');
  });
});
