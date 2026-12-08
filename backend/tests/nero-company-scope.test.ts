import { describe, expect, it, vi } from 'vitest';
import type { ExecutionContext } from '../src/assistant/execution-context.js';

const { loadExecutionContext } = vi.hoisted(() => ({
  loadExecutionContext: vi.fn(async (_db: unknown, base: Record<string, unknown>) => ({ ...base, actor: {}, timezone: 'America/Sao_Paulo', today: '2026-12-08' })),
}));
vi.mock('../src/assistant/execution-context.js', async (original) => ({ ...(await original<typeof import('../src/assistant/execution-context.js')>()), loadExecutionContext }));

const { ALL_COMPANIES, companyLabels, MAX_COMPANIES_PER_TURN, TurnScope } = await import('../src/assistant/company-scope.js');
type CompanyOption = import('../src/assistant/company-scope.js').CompanyOption;

const option = (id: string, tradeName: string, taxId: string | null = null): CompanyOption => ({ companyId: id, companyLinkId: `link-${id}`, tradeName, taxId });
const base = { channel: 'WHATSAPP', userId: 'u', linkId: 'l', conversationId: 'c', runId: 'r' } as never;

describe('rótulos de empresa (D2)', () => {
  it('nomes distintos: rótulo é o nome aparado, em ordem estável por rótulo', () => {
    const labels = companyLabels([option('2', ' Zeta '), option('1', 'Ação'), option('3', 'Beta')]);
    expect(labels.map((item) => item.label)).toEqual(['Ação', 'Beta', 'Zeta']);
  });

  it('nomes repetidos com finais de CNPJ diferentes levam o sufixo em todas as ocorrências', () => {
    const labels = companyLabels([option('1', 'Alfa', '11111111001234'), option('2', ' alfa ', '22222222005678')]);
    expect(labels.map((item) => item.label).sort()).toEqual(['Alfa (CNPJ final 1234)', 'alfa (CNPJ final 5678)']);
  });

  it('nomes repetidos sem acento e sem diferenciar maiúsculas formam o mesmo grupo', () => {
    const labels = companyLabels([option('1', 'Ação', '11111111000111'), option('2', 'Acao', '22222222000222')]);
    expect(labels.map((item) => item.label).sort()).toEqual(['Acao (CNPJ final 0222)', 'Ação (CNPJ final 0111)']);
  });

  it('repetidas sem CNPJ, ou com o mesmo final, usam (1) e (2) na ordem de companyId', () => {
    const noTax = companyLabels([option('b', 'Alfa'), option('a', 'Alfa')]);
    expect(noTax.find((item) => item.companyId === 'a')!.label).toBe('Alfa (1)');
    expect(noTax.find((item) => item.companyId === 'b')!.label).toBe('Alfa (2)');
    const sameTail = companyLabels([option('b', 'Alfa', '11111111000199'), option('a', 'Alfa', '22222222000199')]);
    expect(sameTail.find((item) => item.companyId === 'a')!.label).toBe('Alfa (1)');
    expect(sameTail.find((item) => item.companyId === 'b')!.label).toBe('Alfa (2)');
  });

  it('nenhum rótulo repete nem coincide com TODAS', () => {
    const labels = companyLabels([option('1', 'Todas'), option('2', 'todas'), option('3', 'Alfa'), option('4', 'Alfa'), option('5', 'Alfa (1)')]).map((item) => item.label);
    expect(new Set(labels.map((label) => label.toLowerCase())).size).toBe(labels.length);
    expect(labels.map((label) => label.toLowerCase())).not.toContain(ALL_COMPANIES.toLowerCase());
    expect(companyLabels([option('1', 'Todas')])[0].label).toBe('Todas (empresa)');
  });
});

describe('TurnScope', () => {
  const six = ['1', '2', '3', '4', '5', '6'].map((id) => option(id, `Empresa ${id}`));

  it('claim aceita 5 empresas distintas, recusa a 6ª e aceita de novo uma já reivindicada', () => {
    const scope = TurnScope.create({} as never, six, base, null);
    const [first, ...rest] = scope.companies;
    expect(MAX_COMPANIES_PER_TURN).toBe(5);
    for (const company of [first, ...rest.slice(0, 4)]) expect(scope.claim(company)).toBe(true);
    expect(scope.claim(rest[4])).toBe(false);
    expect(scope.claim(first)).toBe(true);
  });

  it('nextFocus é a última chamada a uma empresa só; TODAS não conta; usedCompanies sem repetição', () => {
    const scope = TurnScope.create({} as never, six.slice(0, 3), base, null);
    const [a, b, c] = scope.companies;
    expect(scope.nextFocus()).toBeNull();
    scope.markUsed(a, 'SINGLE');
    scope.markUsed(b, 'SINGLE');
    scope.markUsed(a, 'ALL'); scope.markUsed(b, 'ALL'); scope.markUsed(c, 'ALL');
    expect(scope.nextFocus()?.companyId).toBe(b.companyId);
    scope.markUsed(b, 'SINGLE');
    expect(scope.usedCompanies().map((company) => company.companyId)).toEqual([a.companyId, b.companyId, c.companyId]);
    const onlyAll = TurnScope.create({} as never, six.slice(0, 2), base, null);
    onlyAll.markUsed(onlyAll.companies[0], 'ALL');
    expect(onlyAll.nextFocus()).toBeNull();
  });

  it('byLabel e byCompanyId só resolvem empresas elegíveis do turno; o foco vem do escopo', () => {
    const scope = TurnScope.create({} as never, six.slice(0, 2), base, 'link-2');
    expect(scope.multi).toBe(true);
    expect(scope.byLabel('Empresa 1')?.companyId).toBe('1');
    expect(scope.byLabel('Empresa 6')).toBeNull();
    expect(scope.byLabel(ALL_COMPANIES)).toBeNull();
    expect(scope.byLabel(undefined)).toBeNull();
    expect(scope.byCompanyId('6')).toBeNull();
    expect(scope.focus?.companyId).toBe('2');
    // Foco fora das elegíveis do turno não existe.
    expect(TurnScope.create({} as never, six.slice(0, 2), base, 'link-6').focus).toBeNull();
  });

  it('context monta o contexto uma vez por empresa, com o rótulo como nome', async () => {
    loadExecutionContext.mockClear();
    const scope = TurnScope.create({} as never, [option('1', 'Alfa'), option('2', 'Beta')], base, null);
    const [a, b] = scope.companies;
    const first = await scope.context(a);
    expect(await scope.context(a)).toBe(first);
    expect(first).toMatchObject({ companyId: '1', companyLinkId: 'link-1', companyName: 'Alfa' });
    await scope.context(b);
    expect(loadExecutionContext).toHaveBeenCalledTimes(2);
  });

  it('context devolve nulo quando o contexto não monta', async () => {
    loadExecutionContext.mockResolvedValueOnce(null as never);
    const scope = TurnScope.create({} as never, [option('1', 'Alfa')], base, null);
    expect(await scope.context(scope.companies[0])).toBeNull();
  });

  it('fromContext: uma empresa, foco nela, rótulo resolvido', async () => {
    const ctx = { companyId: 'x', companyLinkId: 'link-x', companyName: 'Única' } as ExecutionContext;
    const scope = TurnScope.fromContext(ctx);
    expect(scope.multi).toBe(false);
    expect(scope.focus).toMatchObject({ companyId: 'x', label: 'Única' });
    expect(scope.byLabel(ctx.companyName)?.companyId).toBe('x');
    expect(await scope.context(scope.companies[0])).toBe(ctx);
  });
});
