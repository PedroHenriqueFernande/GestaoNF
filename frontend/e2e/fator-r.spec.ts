import { expect, test, type Page, type Request } from '@playwright/test';
import { localWebOrigin } from './origin';
import { calculateFatorR } from '../src/features/fiscal/fator-r';

// Anexo do Fator R na empresa e calculadora do Fator R (Spec Anexo IV e Fator R §10 e §11). API toda mockada.
const companyId = '11111111-1111-4111-8111-111111111111';
const user = { id: '22222222-2222-4222-8222-222222222222', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const PERMISSIONS = ['fiscal.tax', 'company.access', 'company.edit'];
const companyOf = (permissions: string[]) => ({
  id: companyId, tradeName: 'Empresa de teste', accountId: '33333333-3333-4333-8333-333333333333', logoId: null, roleLabel: 'OWNER', accountOwner: true,
  access: 'OPERATIONAL', billing: null, permissions,
});
const profile = (permissions: string[], over: Record<string, unknown> = {}) => ({
  ...companyOf(permissions), kind: 'PJ', legalName: 'Empresa de teste LTDA', taxId: '11222333000181', email: null, accountingEmail: null, phone: null,
  street: 'Rua A', number: '1', complement: null, district: 'Centro', postalCode: '20000000', cityName: 'Rio de Janeiro', cityIbgeCode: '3304557', stateCode: 'RJ',
  countryCode: 'BR', municipalRegistration: null, cnaeCode: null, simplesNationalOption: '3', simplesTaxationRegime: '1', simplesIbsCbsRegime: null,
  simplesTotalTaxPercent: '6.00', fatorRAnnex: null, caepfCode: null, nfseEnvironment: 'HOMOLOGATION', specialTaxRegime: null, timezone: 'America/Sao_Paulo', locale: 'pt-BR',
  status: 'ACTIVE', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...over,
});

type Mock = { permissions?: string[]; profile?: Record<string, unknown>; patchStatus?: number; patchDelayMs?: number };
async function mockApi(page: Page, mock: Mock = {}) {
  const permissions = mock.permissions ?? PERMISSIONS;
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  await page.route(url => url.origin !== localWebOrigin && /^\/(auth|companies|fiscal|services)\b/.test(url.pathname), async route => {
    const request: Request = route.request();
    const headers = {
      'access-control-allow-origin': localWebOrigin, 'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type, x-company-id, idempotency-key',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ headers, status, json: body });
    if (request.method() !== 'GET') writes.push({ method: request.method(), path, body: request.postDataJSON() });
    if (path === '/auth/me') return json(user);
    if (path === '/companies') return json([companyOf(permissions)]);
    if (path === '/companies/current' && request.method() === 'PATCH' && mock.patchDelayMs) await new Promise(resolve => setTimeout(resolve, mock.patchDelayMs));
    if (path === '/companies/current' && request.method() === 'PATCH' && mock.patchStatus) return json({ message: 'Erro do teste' }, mock.patchStatus);
    if (path === '/companies/current') return json(profile(permissions, { ...mock.profile, ...(request.method() === 'PATCH' ? request.postDataJSON() : {}) }));
    if (path === '/fiscal/certificate') return json(null);
    if (path === '/fiscal/nfse/my-rejections') return json({ rejections: [], watch: false });
    if (path === '/fiscal/tax-profiles') return json([]);
    return json({ items: [], total: 0, limit: 20, offset: 0 });
  });
  return writes;
}

test.describe('empresa: anexo do Fator R', () => {
  async function openCompany(page: Page, mock: Mock = {}) {
    const writes = await mockApi(page, mock);
    await page.goto(`${localWebOrigin}/empresa`);
    await page.getByRole('button', { name: /^Abrir cadastro de / }).first().click();
    return writes;
  }
  const annex = (page: Page) => page.getByLabel('Anexo atual dos serviços do Fator R');

  test('ME/EPP vê o select com as opções e a dica, e salvar envia o anexo escolhido', async ({ page }) => {
    const writes = await openCompany(page);
    await expect(annex(page)).toBeVisible();
    await expect(annex(page).locator('option')).toHaveText(['Não informado', 'Anexo III', 'Anexo V']);
    await expect(page.getByText('Use a calculadora do Fator R em Fiscal para conferir.')).toBeVisible();
    await annex(page).selectOption('V');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ method: 'PATCH', path: '/companies/current' });
    expect(writes[0].body).toMatchObject({ fatorRAnnex: 'V' });
  });

  test('o anexo gravado aparece selecionado e "Não informado" envia null', async ({ page }) => {
    const writes = await openCompany(page, { profile: { fatorRAnnex: 'III' } });
    await expect(annex(page)).toHaveValue('III');
    await annex(page).selectOption('');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].body).toMatchObject({ fatorRAnnex: null });
  });

  test('ME/EPP não vê o campo da alíquota do Simples na empresa e salvar não envia a chave', async ({ page }) => {
    const writes = await openCompany(page, { profile: { simplesNationalOption: '3', simplesTotalTaxPercent: '6.00' } });
    await expect(annex(page)).toBeVisible();
    await expect(page.getByLabel(/Alíquota do Simples/)).toHaveCount(0);
    await expect(page.getByText('Aparece na nota por exigência da Lei 12.741/2012.')).toHaveCount(0);
    await annex(page).selectOption('III');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(Object.keys(writes[0].body ?? {})).not.toContain('simplesTotalTaxPercent');
  });

  test('MEI não vê o select', async ({ page }) => {
    await openCompany(page, { profile: { simplesNationalOption: '2' } });
    await expect(page.getByLabel('Opção pelo Simples Nacional')).toHaveValue('2');
    await expect(annex(page)).toHaveCount(0);
  });
});

const r = (revenue: bigint, payroll: bigint, months = 12) => calculateFatorR({ revenueCents: revenue, payrollCents: payroll, months });
test.describe('cálculo do Fator R (Spec §10)', () => {
  test('30% vai para o Anexo III, faixa 2, 8,08%', () => expect(r(30000000n, 9000000n)).toEqual({ status: 'OK', ratioHundredths: 3000, annex: 'III', nearThreshold: false, bracket: 2, effectiveHundredths: 808 }));
  test('27,9% vai para o Anexo V, faixa 2, 16,50%, perto de 28%', () => expect(r(30000000n, 8370000n)).toEqual({ status: 'OK', ratioHundredths: 2790, annex: 'V', nearThreshold: true, bracket: 2, effectiveHundredths: 1650 }));
  test('exatamente 28% é Anexo III', () => expect(r(10000000n, 2800000n)).toMatchObject({ annex: 'III', nearThreshold: true, bracket: 1, effectiveHundredths: 600 }));
  test('6 meses: RBT12 = média x 12 (R$ 180.000,00 fica na faixa 1)', () => expect(r(9000000n, 3000000n, 6)).toMatchObject({ ratioHundredths: 3333, annex: 'III', bracket: 1, effectiveHundredths: 600 }));
  test('3 meses no Anexo V: R$ 200.000,00 anualizado, 15,75%', () => expect(r(5000000n, 1000000n, 3)).toMatchObject({ annex: 'V', bracket: 2, effectiveHundredths: 1575 }));
  test('limite da faixa: 180.000,00 é faixa 1 e 180.000,01 é faixa 2', () => {
    expect(r(18000000n, 6000000n)).toMatchObject({ bracket: 1 });
    expect(r(18000001n, 6000000n)).toMatchObject({ bracket: 2, effectiveHundredths: 600 });
  });
  test('arredonda metade para cima: R$ 320.000,00 no Anexo III dá 8,275% e vira 8,28%', () => expect(r(32000000n, 10000000n)).toMatchObject({ effectiveHundredths: 828 }));
  test('acima de R$ 3,6 milhões não calcula a alíquota', () => expect(r(400000000n, 100000000n)).toEqual({ status: 'OVER_LIMIT', ratioHundredths: 2500, annex: 'V', nearThreshold: false }));
  test('o Fator R é truncado, nunca arredondado para cima: 27,995% mostra 27,99%, segue no Anexo V e avisa', () => expect(r(10000000n, 2799500n)).toMatchObject({ status: 'OK', ratioHundredths: 2799, annex: 'V', nearThreshold: true }));
  test('25,995% mostra 25,99% e fica fora do aviso de 26% a 30%', () => expect(r(10000000n, 2599500n)).toMatchObject({ ratioHundredths: 2599, annex: 'V', nearThreshold: false }));
  test('receita zero', () => expect(r(0n, 0n)).toEqual({ status: 'NO_REVENUE' }));
});

test.describe('calculadora do Fator R: tela', () => {
  const fieldMonths = (page: Page) => page.getByLabel('Meses de atividade nos últimos 12 meses');
  const fieldRevenue = (page: Page) => page.getByLabel('Receita bruta no período (R$)');
  const fieldPayroll = (page: Page) => page.getByLabel('Folha no período (R$)');
  const result = (page: Page) => page.locator('[aria-live="polite"]').filter({ hasText: /Fator R|Informe|Acima/ });
  async function open(page: Page, mock: Mock = {}) {
    const writes = await mockApi(page, mock);
    await page.goto(`${localWebOrigin}/fiscal/fator-r`);
    await expect(fieldRevenue(page)).toBeVisible();
    return writes;
  }
  async function calculate(page: Page, revenue: string, payroll: string, months?: string) {
    if (months) await fieldMonths(page).selectOption(months);
    await fieldRevenue(page).fill(revenue);
    await fieldPayroll(page).fill(payroll);
    await page.getByRole('button', { name: 'Calcular' }).click();
  }

  test('a aba Fator R fica ao lado das outras e marca a página atual', async ({ page }) => {
    await open(page, { permissions: [...PERMISSIONS, 'fiscal.series'] });
    const tabs = page.getByRole('navigation', { name: 'Seções fiscais' });
    await expect(tabs.getByRole('link')).toHaveText(['Séries e numeração', 'Controle de tributação', 'Fator R']);
    await expect(tabs.getByRole('link', { name: 'Fator R' })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: 'Controle de tributação' })).not.toHaveAttribute('aria-current', 'page');
  });

  test('30%: mostra o Fator R, o anexo, a faixa, a alíquota efetiva e a explicação na região ao vivo', async ({ page }) => {
    await open(page);
    await expect(fieldMonths(page)).toHaveValue('12');
    await calculate(page, '300.000,00', '90.000,00');
    const live = result(page);
    await expect(live).toContainText('Fator R: 30,00%');
    await expect(live).toContainText('Anexo III');
    await expect(live).toContainText('Faixa 2');
    await expect(live).toContainText('Alíquota efetiva: 8,08%');
    await expect(live).toContainText('Fator R é a folha dos últimos 12 meses dividida pela receita bruta do mesmo período. Com 28% ou mais, os serviços do Fator R são tributados pelo Anexo III; abaixo disso, pelo Anexo V.');
    await expect(live).not.toContainText('perto de 28%');
  });

  test('27,90% vai para o Anexo V e avisa que está perto de 28%', async ({ page }) => {
    await open(page);
    await calculate(page, '300000', '83700');
    const live = result(page);
    await expect(live).toContainText('Fator R: 27,90%');
    await expect(live).toContainText('Anexo V');
    await expect(live).toContainText('O Fator R está perto de 28%. Pequenas mudanças na folha ou na receita trocam o anexo.');
  });

  test('menos de 12 meses anualiza a receita para a faixa', async ({ page }) => {
    await open(page);
    await calculate(page, '90.000,00', '30.000,00', '6');
    const live = result(page);
    await expect(live).toContainText('Fator R: 33,33%');
    await expect(live).toContainText('Faixa 1');
    await expect(live).toContainText('Alíquota efetiva: 6,00%');
  });

  test('receita zero mostra o erro no campo, com aria-invalid e aria-describedby', async ({ page }) => {
    await open(page);
    await calculate(page, '0', '0');
    const message = page.getByText('Informe a receita para calcular.');
    await expect(message).toBeVisible();
    await expect(fieldRevenue(page)).toHaveAttribute('aria-invalid', 'true');
    const id = await message.getAttribute('id');
    expect(id).toBeTruthy();
    await expect(fieldRevenue(page)).toHaveAttribute('aria-describedby', new RegExp(id as string));
  });

  test('acima de R$ 3,6 milhões avisa e não mostra a alíquota para o controle', async ({ page }) => {
    await open(page);
    await calculate(page, '4.000.000,00', '1.000.000,00');
    await expect(result(page)).toContainText('Acima de R$ 3,6 milhões o ISS sai do Simples e a tabela muda em 2027. Confira com o seu contador.');
    await expect(page.getByText(/Use .* na Alíquota do Simples do controle tributário/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Gravar Anexo V como anexo atual/ })).toBeVisible();
  });

  test('ofertas: confirmar grava só o anexo e cancelar não envia nada', async ({ page }) => {
    const writes = await open(page, { profile: { simplesNationalOption: '3' } });
    await calculate(page, '300.000,00', '90.000,00');
    const annexOffer = page.getByRole('button', { name: 'Gravar Anexo III como anexo atual dos serviços do Fator R da empresa' });
    await expect(annexOffer).toBeVisible();
    await expect(page.getByText('Use 8,08% na Alíquota do Simples do controle tributário.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Usar .* como alíquota do Simples/ })).toHaveCount(0);

    await annexOffer.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(0);

    await annexOffer.click();
    await dialog.getByRole('button', { name: 'Confirmar' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ method: 'PATCH', path: '/companies/current', body: { fatorRAnnex: 'III' } });
    expect(Object.keys(writes[0].body ?? {})).toEqual(['fatorRAnnex']);
    await expect(page.getByText('Dados da empresa atualizados.')).toBeVisible();
  });

  test('não existe oferta para gravar a alíquota: nenhuma escrita leva simplesTotalTaxPercent', async ({ page }) => {
    const writes = await open(page);
    await calculate(page, '300.000,00', '90.000,00');
    await expect(page.getByRole('button', { name: /Usar .* como alíquota do Simples/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Gravar Anexo III como anexo atual dos serviços do Fator R da empresa' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmar' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes.every(write => !Object.keys(write.body ?? {}).includes('simplesTotalTaxPercent'))).toBe(true);
  });

  test('duplo clique em Confirmar envia uma única escrita', async ({ page }) => {
    const writes = await open(page, { patchDelayMs: 400 });
    await calculate(page, '300.000,00', '90.000,00');
    await page.getByRole('button', { name: 'Gravar Anexo III como anexo atual dos serviços do Fator R da empresa' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmar' }).dblclick();
    await expect(page.getByText('Dados da empresa atualizados.')).toBeVisible();
    expect(writes).toHaveLength(1);
  });

  test('falha ao gravar mostra o erro e mantém a oferta', async ({ page }) => {
    const writes = await open(page, { patchStatus: 500 });
    await calculate(page, '300.000,00', '90.000,00');
    await page.getByRole('button', { name: 'Gravar Anexo III como anexo atual dos serviços do Fator R da empresa' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmar' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await expect(page.getByRole('alert').filter({ hasText: /Erro|Não foi possível/ })).toBeVisible();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('sem company.edit as ofertas somem e aparece o texto de permissão negada', async ({ page }) => {
    await open(page, { permissions: ['fiscal.tax', 'company.access'] });
    await calculate(page, '300.000,00', '90.000,00');
    await expect(result(page)).toContainText('Fator R: 30,00%');
    await expect(page.getByRole('button', { name: /Gravar Anexo|Usar .* como alíquota/ })).toHaveCount(0);
    await expect(page.getByText('Você não tem permissão para realizar essa ação.')).toBeVisible();
    await expect(page.getByText('Use 8,08% na Alíquota do Simples do controle tributário.')).toBeVisible();
  });

  test('MEI não vê as ofertas', async ({ page }) => {
    await open(page, { profile: { simplesNationalOption: '2' } });
    await calculate(page, '300.000,00', '90.000,00');
    await expect(result(page)).toContainText('Fator R: 30,00%');
    await expect(page.getByRole('button', { name: /Gravar Anexo|Usar .* como alíquota/ })).toHaveCount(0);
    await expect(page.getByText(/na Alíquota do Simples do controle tributário/)).toHaveCount(0);
  });

  test('o formulário não grava nada sozinho e os campos são limpos ao voltar', async ({ page }) => {
    const writes = await open(page);
    await calculate(page, '300.000,00', '90.000,00');
    const tabs = page.getByRole('navigation', { name: 'Seções fiscais' });
    await tabs.getByRole('link', { name: 'Controle de tributação' }).click();
    await expect(page).toHaveURL(/\/fiscal\/tributacao$/);
    await tabs.getByRole('link', { name: 'Fator R' }).click();
    await expect(fieldRevenue(page)).toHaveValue('');
    expect(writes).toHaveLength(0);
  });
});
