import { expect, test, type Page, type Request } from '@playwright/test';
import { localWebOrigin } from './origin';

// Retenção de INSS no item da venda (Spec Anexo IV §11, RN13, RN14, D4, D7). API toda mockada.
const companyId = '11111111-1111-4111-8111-111111111111';
const user = { id: '22222222-2222-4222-8222-222222222222', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const company = {
  id: companyId, tradeName: 'Empresa de teste', accountId: '33333333-3333-4333-8333-333333333333', logoId: null, roleLabel: 'OWNER', accountOwner: true,
  access: 'OPERATIONAL', billing: null, permissions: ['sales.access', 'sales.create', 'sales.edit', 'services.access', 'fiscal.tax', 'customers.access', 'finance.receive'],
};
const service = (id: string, name: string, simplesActivityCode: string, nationalTaxCode: string) => ({
  id, companyId, internalCode: null, name, description: null, unitLabel: 'UN', suggestedUnitPrice: '1000.00', nationalTaxCode, nbsCode: '110014000',
  simplesActivityCode, status: 'ACTIVE', fiscalClassificationStatus: 'NATIONAL_CODE_PROVIDED', operationIndicatorCode: null, ibsCbsClassCode: null,
  ibsCbsCst: null, ibsCbsSource: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
});
const VIGILANCIA = service('44444444-4444-4444-8444-444444444444', 'Vigilância', '14', '110201');
const LIMPEZA = service('55555555-5555-4555-8555-555555555555', 'Limpeza', '14', '071002');
const CONSULTORIA = service('66666666-6666-4666-8666-666666666666', 'Consultoria', '07', '170101');
const RULE = { id: '88888888-8888-4888-8888-888888888888', companyId, name: 'Regra', scope: 'COMPANY', serviceId: null, municipalityIbgeCode: null, status: 'ACTIVE', isDefault: true, version: 1,
  revisions: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '2.5000', inssRatePercent: '11.0000', issWithholdingSuggestion: true, simplesTotalTaxPercent: null, notes: null, createdAt: '2026-01-01T00:00:00Z' }] };
const saleId = '77777777-7777-4777-8777-777777777777';
const DEFAULT_INSS = { inssRatePercentOverride: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false, withholdingEstimate: null };
const item = (id: string, svc: ReturnType<typeof service>, over: Record<string, unknown> = {}) => ({
  id, serviceId: svc.id, position: 1, serviceNameSnapshot: svc.name, descriptionSnapshot: null, quantity: '1.0000', unitPrice: '1000.00', grossAmount: '1000.00',
  discountAmount: '0.00', totalAmount: '1000.00', performedOn: null, taxProfileRevisionId: null, nationalTaxCodeSnapshot: svc.nationalTaxCode,
  taxSnapshot: { profileId: '88888888-8888-4888-8888-888888888888', profileName: 'Regra', effectiveFrom: '2026-01-01', issRatePercent: '2.5000', inssRatePercent: svc === CONSULTORIA ? null : '11.0000', issWithholdingSuggestion: true },
  ...DEFAULT_INSS, ...over,
});
const draft = (items: unknown[], version = 1) => ({
  id: saleId, companyId, orderCode: '00124', workOrderNumber: null, customerId: '99999999-9999-4999-8999-999999999999', customerNameSnapshot: 'Cliente PJ', customerKindSnapshot: 'PJ',
  customerTaxIdSnapshot: '11222333000181', status: 'DRAFT', soldOn: '2026-12-01', subtotalAmount: '1000.00', discountAmount: '0.00', totalAmount: '1000.00', notes: null, fiscalSeriesId: null,
  version, createdAt: '2026-12-01T00:00:00Z', confirmedAt: null, createdByUserId: user.id, items,
  installments: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', number: 1, paycode: null, paymentMethod: 'PIX', amount: '1000.00', dueOn: '2026-12-20', initialReceivedOn: null, receivableId: null, paidAmount: '0.00', remainingAmount: '1000.00', paymentStatus: 'DRAFT', movements: [] }],
  attachments: [],
});

type Writes = Array<{ method: string; path: string; body: Record<string, any> | null }>;
async function mockApi(page: Page, initial: unknown, onPatch: (body: Record<string, any>) => unknown = () => initial) {
  const writes: Writes = [];
  await page.route(url => url.origin !== localWebOrigin && /^\/(auth|companies|fiscal|services|sales|customers)\b/.test(url.pathname), async route => {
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
    if (path === '/companies') return json([company]);
    if (path === '/companies/current') return json({ ...company, simplesNationalOption: '3', taxId: '11222333000181', cityIbgeCode: '3304557' });
    if (path === '/fiscal/tax-profiles') return json([RULE]);
    if (path === '/fiscal/nfse/my-rejections') return json({ rejections: [], watch: false });
    if (path === '/services') return json({ items: [VIGILANCIA, LIMPEZA, CONSULTORIA], total: 3, limit: 100, offset: 0, companyIds: [companyId], scopeVersion: 'test', nextCursor: null });
    if (path === `/sales/${saleId}` && request.method() === 'PATCH') return json(onPatch(request.postDataJSON()));
    if (path === `/sales/${saleId}`) return json(initial);
    return json({ items: [], total: 0, limit: 20, offset: 0, summary: { amount: '0.00', excludesCanceled: true }, companyIds: [companyId] });
  });
  return writes;
}
const open = (page: Page) => page.goto(`${localWebOrigin}/portal-de-servicos?editar=${saleId}&empresa=${companyId}`);
const alter = (page: Page, name: string) => page.locator('.sale-item-line', { hasText: name }).getByRole('button', { name: 'Alterar' });
const lastPatch = (writes: Writes) => writes.filter(write => write.method === 'PATCH').at(-1)?.body ?? null;
const FIVE = ['inssRatePercent', 'inssMaterialsAmount', 'inssEquipmentAmount', 'inssHospitalCleaning', 'inssContractItemized'];

test.describe('retenção de INSS no item da venda', () => {
  test('mostra a linha só na categoria 14 e abre o painel por teclado', async ({ page }) => {
    await mockApi(page, draft([item('b1', VIGILANCIA), { ...item('b2', CONSULTORIA), position: 2 }]));
    await open(page);
    const vigilancia = page.locator('.sale-item-line', { hasText: 'Vigilância' });
    await expect(vigilancia.getByText('Retenção de INSS: 11%')).toBeVisible();
    await expect(page.locator('.sale-item-line', { hasText: 'Consultoria' }).getByText(/Retenção de INSS/)).toHaveCount(0);
    const button = alter(page, 'Vigilância');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByLabel('Percentual de INSS de Vigilância')).toBeFocused();
    await expect(page.getByLabel('Materiais de Vigilância (R$)')).toBeVisible();
    await expect(page.getByLabel('Equipamentos de Vigilância (R$)')).toBeVisible();
    const contract = page.getByLabel('Valores de materiais e equipamentos discriminados no contrato');
    await expect(contract).not.toBeChecked();
    await expect(page.getByText('Marque só se o contrato com o cliente traz esses valores. Sem isso, a Receita exige uma base mínima.')).toBeVisible();
    await expect(page.getByLabel('Limpeza hospitalar')).toHaveCount(0); // só em 07.10
    await expect(button).toHaveAttribute('aria-controls', (await page.getByRole('group', { name: 'Retenção de INSS de Vigilância' }).getAttribute('id')) as string);
    await button.focus();
    await page.keyboard.press('Space');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toBeFocused();
  });

  test('limpeza hospitalar só aparece em 07.10 e com a caixa do contrato desmarcada', async ({ page }) => {
    await mockApi(page, draft([item('b1', LIMPEZA)]));
    await open(page);
    await alter(page, 'Limpeza').click();
    const hospital = page.getByLabel('Limpeza hospitalar');
    await expect(hospital).toBeVisible();
    await page.getByLabel('Valores de materiais e equipamentos discriminados no contrato').check();
    await expect(hospital).toHaveCount(0);
    await page.getByLabel('Valores de materiais e equipamentos discriminados no contrato').uncheck();
    await expect(page.getByLabel('Limpeza hospitalar')).toBeVisible();
  });

  test('percentual fora de 0 a 11 mostra o erro do campo e não salva', async ({ page }) => {
    const writes = await mockApi(page, draft([item('b1', VIGILANCIA)]));
    await open(page);
    await alter(page, 'Vigilância').click();
    const rate = page.getByLabel('Percentual de INSS de Vigilância');
    await rate.fill('12');
    await expect(rate).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('O percentual de INSS vai de 0 a 11.')).toBeVisible();
    await page.waitForTimeout(1500); // além da espera do salvamento automático
    expect(writes.filter(write => write.method === 'PATCH')).toHaveLength(0);
  });

  test('salva os cinco campos editados e mostra o valor estimado do servidor, sem mexer nas parcelas', async ({ page }) => {
    const saved = draft([item('b1', VIGILANCIA, { inssRatePercentOverride: '3.5000', inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssContractItemized: true,
      withholdingEstimate: { inssAmount: '93.50', issAmount: '25.00', estimatedNet: '881.50' } })], 2);
    const writes = await mockApi(page, draft([item('b1', VIGILANCIA)]), () => saved);
    await open(page);
    await expect(page.getByText('Calculado ao salvar')).toBeVisible();
    await alter(page, 'Vigilância').click();
    await page.getByLabel('Percentual de INSS de Vigilância').fill('3,5');
    await page.getByLabel('Materiais de Vigilância (R$)').fill('100');
    await page.getByLabel('Equipamentos de Vigilância (R$)').fill('50');
    await page.getByLabel('Valores de materiais e equipamentos discriminados no contrato').check();
    await expect.poll(() => lastPatch(writes)?.items?.[0]).toMatchObject({ inssRatePercent: '3.5', inssMaterialsAmount: '100.00', inssEquipmentAmount: '50.00', inssContractItemized: true, inssHospitalCleaning: false });
    const body = lastPatch(writes)!;
    expect(body.installments).toEqual([{ paymentMethod: 'PIX', amount: '1000.00', dueOn: '2026-12-20' }]);
    await expect(page.getByText('INSS retido: R$ 93,50')).toBeVisible();
    await expect(page.getByText('ISS retido: R$ 25,00')).toBeVisible();
    await expect(page.getByText('Valor estimado a receber: R$ 881,50')).toBeVisible();
    await expect(page.getByText('Calculado ao salvar')).toHaveCount(0);
  });

  test('toda gravação leva os cinco campos: itens fora da 14 com os padrões, nunca "0"', async ({ page }) => {
    const writes = await mockApi(page, draft([item('b1', VIGILANCIA, { inssRatePercentOverride: '4.0000', inssMaterialsAmount: '10.00' }), { ...item('b2', CONSULTORIA), position: 2 }]));
    await open(page);
    await expect(page.locator('.sale-item-line', { hasText: 'Vigilância' }).getByText('Retenção de INSS: 4%')).toBeVisible();
    await page.getByLabel('Quantidade de Consultoria').fill('2');
    await expect.poll(() => lastPatch(writes)?.items?.length).toBe(2);
    const [first, second] = lastPatch(writes)!.items;
    for (const entry of [first, second]) expect(Object.keys(entry)).toEqual(expect.arrayContaining(FIVE));
    expect(first).toMatchObject({ inssRatePercent: '4', inssMaterialsAmount: '10.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false });
    expect(second).toMatchObject({ inssRatePercent: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false });
  });

  test('no celular o painel cabe na tela', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await mockApi(page, draft([item('b1', LIMPEZA)]));
    await open(page);
    await alter(page, 'Limpeza').click();
    await expect(page.getByLabel('Limpeza hospitalar')).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    const panel = (await page.getByRole('group', { name: 'Retenção de INSS de Limpeza' }).boundingBox())!;
    expect(panel.x + panel.width).toBeLessThanOrEqual(390);
  });

  const ESTIMATE = { inssAmount: '93.50', issAmount: '25.00', estimatedNet: '881.50' };
  const estimated = (over: Record<string, unknown> = {}) => item('b1', VIGILANCIA, { inssRatePercentOverride: '3.5000', inssMaterialsAmount: '100.00', withholdingEstimate: ESTIMATE, ...over });

  test('venda confirmada: editar sem salvar troca a estimativa velha por "Calculado ao salvar"', async ({ page }) => {
    const confirmed = { ...draft([estimated()]), status: 'CONFIRMED', confirmedAt: '2026-12-02T00:00:00Z' };
    await mockApi(page, confirmed);
    await open(page);
    await expect(page.getByText('INSS retido: R$ 93,50')).toBeVisible();
    await expect(page.getByText('Calculado ao salvar')).toHaveCount(0);
    await alter(page, 'Vigilância').click();
    await page.getByLabel('Materiais de Vigilância (R$)').fill('200');
    await expect(page.getByText('Calculado ao salvar')).toBeVisible();
    await expect(page.getByText('INSS retido: R$ 93,50')).toHaveCount(0);
    await expect(page.getByText('Valor estimado a receber: R$ 881,50')).toHaveCount(0);
    await page.getByLabel('Materiais de Vigilância (R$)').fill('100');
    await expect(page.getByText('INSS retido: R$ 93,50')).toBeVisible();
  });

  test('rascunho: a estimativa velha some ao editar e não volta quando o salvamento falha por erro de campo', async ({ page }) => {
    const writes = await mockApi(page, draft([estimated()]));
    await open(page);
    await expect(page.getByText('INSS retido: R$ 93,50')).toBeVisible();
    await alter(page, 'Vigilância').click();
    await page.getByLabel('Percentual de INSS de Vigilância').fill('12');
    await expect(page.getByText('Calculado ao salvar')).toBeVisible();
    await expect(page.getByText('INSS retido: R$ 93,50')).toHaveCount(0);
    await page.waitForTimeout(1500);
    expect(writes.filter(write => write.method === 'PATCH')).toHaveLength(0);
  });

  test('serviço que saiu da categoria 14 com INSS gravado: a gravação leva os padrões, sem a linha de INSS', async ({ page }) => {
    const writes = await mockApi(page, draft([item('b2', CONSULTORIA, { inssMaterialsAmount: '100.00', inssRatePercentOverride: '3.5000' })]));
    await open(page);
    await expect(page.locator('.sale-item-line', { hasText: 'Consultoria' })).toBeVisible();
    await expect(page.getByText(/Retenção de INSS/)).toHaveCount(0);
    await page.getByLabel('Quantidade de Consultoria').fill('2');
    await expect.poll(() => lastPatch(writes)?.items?.[0]).toMatchObject({ inssRatePercent: null, inssMaterialsAmount: '0.00', inssEquipmentAmount: '0.00', inssHospitalCleaning: false, inssContractItemized: false });
  });
});
