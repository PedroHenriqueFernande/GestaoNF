import { expect, test, type Page, type Request } from '@playwright/test';
import { localWebOrigin } from './origin';

// Controle de tributação: alíquota do Simples e retenção de INSS só no Anexo IV (Spec Anexo IV §11). API toda mockada.
const companyId = '11111111-1111-4111-8111-111111111111';
const user = { id: '22222222-2222-4222-8222-222222222222', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const company = {
  id: companyId, tradeName: 'Empresa de teste', accountId: '33333333-3333-4333-8333-333333333333', logoId: null, roleLabel: 'OWNER', accountOwner: true,
  access: 'OPERATIONAL', billing: null, permissions: ['fiscal.tax', 'services.access', 'company.access'],
};
const service = (id: string, name: string, simplesActivityCode: string | null) => ({
  id, companyId, internalCode: null, name, description: null, unitLabel: 'UN', suggestedUnitPrice: '100.00', nationalTaxCode: '170101', nbsCode: '110014000',
  simplesActivityCode, status: 'ACTIVE', fiscalClassificationStatus: 'NATIONAL_CODE_PROVIDED', operationIndicatorCode: null, ibsCbsClassCode: null,
  ibsCbsCst: null, ibsCbsSource: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
});
const ANNEX_IV = service('44444444-4444-4444-8444-444444444444', 'Vigilância', '14');
const ANNEX_III = service('55555555-5555-4555-8555-555555555555', 'Consultoria', '07');

async function mockApi(page: Page, mock: { createError?: { status: number; body: unknown } } = {}) {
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
    if (path === '/companies') return json([company]);
    if (path === '/companies/current') return json({ ...company, simplesNationalOption: '3', taxId: '11222333000181', cityIbgeCode: '3304557' });
    if (path === '/fiscal/tax-profiles' && request.method() === 'GET') return json([]);
    if (path === '/fiscal/tax-profiles' && mock.createError) return json(mock.createError.body, mock.createError.status);
    if (path === '/fiscal/tax-profiles') return json({ id: '66666666-6666-4666-8666-666666666666' }, 201);
    if (path === '/fiscal/certificate') return json(null);
    if (path === '/fiscal/nfse/my-rejections') return json({ rejections: [], watch: false });
    if (path === '/services') return json({ items: [ANNEX_IV, ANNEX_III], total: 2, limit: 100, offset: 0, companyIds: [companyId], scopeVersion: 'test', nextCursor: null });
    return json({ items: [], total: 0, limit: 20, offset: 0 });
  });
  return writes;
}

async function openForm(page: Page, mock: Parameters<typeof mockApi>[1] = {}) {
  const writes = await mockApi(page, mock);
  await page.goto(`${localWebOrigin}/fiscal/tributacao`);
  await expect(page.getByRole('heading', { name: 'Nova regra tributária' })).toBeVisible();
  return writes;
}
const inss = (page: Page) => page.getByLabel('INSS (%)');
const simples = (page: Page) => page.getByLabel('Alíquota do Simples (tributos aproximados)');
const scope = (page: Page) => page.locator('label', { hasText: 'Aplicar a' }).locator('select');
const serviceSelect = (page: Page) => page.locator('label', { has: page.getByPlaceholder('Buscar serviço') }).locator('select');

test.describe('controle de tributação: alíquota do Simples e INSS', () => {
  test('mostra as dicas dos campos e envia a alíquota do Simples normalizada', async ({ page }) => {
    const writes = await openForm(page);
    await expect(page.getByText('Opcional. Se preenchida, vale no lugar da alíquota da empresa nas vendas que usam este controle.')).toBeVisible();
    await expect(page.getByText('Retenção de 11% só para serviços do Anexo IV (categoria 14).')).toBeVisible();
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await simples(page).fill('8,50');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ method: 'POST', path: '/fiscal/tax-profiles' });
    expect((writes[0].body as { revision: Record<string, unknown> }).revision).toMatchObject({ simplesTotalTaxPercent: '8.50' });
  });

  test('o INSS vai de 0 a 11: o campo limita em 11 e não envia acima disso', async ({ page }) => {
    const writes = await openForm(page);
    await expect(inss(page)).toHaveAttribute('max', '11');
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await inss(page).fill('12');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect(inss(page)).toHaveJSProperty('validity.rangeOverflow', true);
    expect(writes).toHaveLength(0);
    await inss(page).fill('11');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect((writes[0].body as { revision: Record<string, unknown> }).revision).toMatchObject({ inssRatePercent: '11' });
  });

  test('erro do servidor no INSS aparece no campo, com aria-invalid e aria-describedby', async ({ page }) => {
    const message = 'O percentual de INSS vai de 0 a 11.';
    await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [{ path: 'revision.inssRatePercent', message }] } } });
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await inss(page).fill('11');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    const field = page.locator('small.field-error', { hasText: message });
    await expect(field).toBeVisible();
    await expect(inss(page)).toHaveAttribute('aria-invalid', 'true');
    const id = await field.getAttribute('id');
    expect(id).toBeTruthy();
    await expect(inss(page)).toHaveAttribute('aria-describedby', new RegExp(id as string));
    await inss(page).fill('10');
    await expect(field).toHaveCount(0);
  });

  test('erros do servidor em INSS e alíquota do Simples juntos aparecem nos dois campos, sem alerta geral', async ({ page }) => {
    const simplesMessage = 'Informe a alíquota do Simples Nacional com até duas casas decimais, maior que zero e até 33,00%.';
    const inssMessage = 'O percentual de INSS vai de 0 a 11.';
    await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [
      { path: 'revision.inssRatePercent', message: inssMessage }, { path: 'revision.simplesTotalTaxPercent', message: simplesMessage }] } } });
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await inss(page).fill('11');
    await simples(page).fill('8,50');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    const inssField = page.locator('small.field-error', { hasText: inssMessage });
    const simplesField = page.locator('small.field-error', { hasText: simplesMessage });
    await expect(inssField).toBeVisible();
    await expect(simplesField).toBeVisible();
    await expect(simples(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(simples(page)).toHaveAttribute('aria-describedby', new RegExp(await simplesField.getAttribute('id') as string));
    await expect(page.getByText('Dados inválidos')).toHaveCount(0);
    await simples(page).fill('8');
    await expect(simplesField).toHaveCount(0);
    await expect(inssField).toBeVisible();
  });

  test('a Retenção do ISS explica que o ISS (%) vai na nota como alíquota do ISS retido', async ({ page }) => {
    await openForm(page);
    const select = page.locator('label', { hasText: 'Retenção do ISS' }).locator('select');
    const hint = page.getByText('O ISS (%) deste controle vai na nota como alíquota do ISS retido.');
    await expect(hint).toBeVisible();
    await expect(select).toHaveAttribute('aria-describedby', new RegExp(await hint.getAttribute('id') as string));
  });

  test('corrigir todos os campos com erro não faz o alerta geral reaparecer', async ({ page }) => {
    const simplesMessage = 'Informe a alíquota do Simples Nacional com até duas casas decimais, maior que zero e até 33,00%.';
    const inssMessage = 'O percentual de INSS vai de 0 a 11.';
    await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [
      { path: 'revision.inssRatePercent', message: inssMessage }, { path: 'revision.simplesTotalTaxPercent', message: simplesMessage }] } } });
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await inss(page).fill('11');
    await simples(page).fill('8,50');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect(page.locator('small.field-error')).toHaveCount(2);
    await inss(page).fill('5');
    await simples(page).fill('8');
    await expect(page.locator('small.field-error')).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: 'Dados inválidos' })).toHaveCount(0);
  });

  test('erro de campo do ISS aparece no campo; erro sem campo mantém o alerta geral', async ({ page }) => {
    const issMessage = 'Valor inválido para o ISS.';
    await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [
      { path: 'revision.issRatePercent', message: issMessage }, { path: 'name', message: 'Nome inválido' }] } } });
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await page.getByLabel('ISS (%)').fill('2');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect(page.locator('small.field-error', { hasText: issMessage })).toBeVisible();
    await expect(page.getByLabel('ISS (%)')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert').filter({ hasText: 'Dados inválidos' })).toBeVisible();
  });

  test('sem alíquota do Simples a revisão leva null', async ({ page }) => {
    const writes = await openForm(page);
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect((writes[0].body as { revision: Record<string, unknown> }).revision).toMatchObject({ simplesTotalTaxPercent: null });
  });

  test('escopo da empresa e serviço da categoria 14 mantêm o INSS habilitado', async ({ page }) => {
    await openForm(page);
    await expect(inss(page)).toBeEnabled();
    await scope(page).selectOption('SERVICE');
    await serviceSelect(page).selectOption(ANNEX_IV.id);
    await expect(inss(page)).toBeEnabled();
    await expect(page.getByText('A retenção de INSS só se aplica a serviços do Anexo IV.')).toHaveCount(0);
  });

  test('serviço fora da categoria 14 desabilita o INSS, explica por aria-describedby e envia null', async ({ page }) => {
    const writes = await openForm(page);
    await page.getByLabel('Nome da regra').fill('Regra do serviço');
    await inss(page).fill('11');
    await scope(page).selectOption('SERVICE');
    await serviceSelect(page).selectOption(ANNEX_III.id);
    await expect(inss(page)).toBeDisabled();
    const note = page.getByText('A retenção de INSS só se aplica a serviços do Anexo IV.');
    await expect(note).toBeVisible();
    const noteId = await note.getAttribute('id');
    expect(noteId).toBeTruthy();
    await expect(inss(page)).toHaveAttribute('aria-describedby', new RegExp(noteId as string));
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect((writes[0].body as { revision: Record<string, unknown> }).revision).toMatchObject({ inssRatePercent: null });
  });
});
