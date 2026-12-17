import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { localWebOrigin } from './origin';

// Controle de tributação: alíquota do Simples (obrigatória para ME/EPP, só no controle) e retenção de INSS só no Anexo IV (Spec Anexo IV §10 e §11). API toda mockada.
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

type Mock = { createError?: { status: number; body: unknown }; option?: '2' | '3'; reloadedOption?: '2' | '3'; profiles?: unknown[] };
async function mockApi(page: Page, mock: Mock = {}) {
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  let failed = false;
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
    if (path === '/companies/current') return json({ ...company, simplesNationalOption: (failed && mock.reloadedOption) || (mock.option ?? '3'), taxId: '11222333000181', cityIbgeCode: '3304557' });
    if (path === '/fiscal/tax-profiles' && request.method() === 'GET') return json(mock.profiles ?? []);
    if (/^\/fiscal\/tax-profiles\/[^/]+\/revisions$/.test(path)) return json({ id: '66666666-6666-4666-8666-666666666666' }, 201);
    if (path === '/fiscal/tax-profiles' && mock.createError) { failed = true; return json(mock.createError.body, mock.createError.status); }
    if (path === '/fiscal/tax-profiles') return json({ id: '66666666-6666-4666-8666-666666666666' }, 201);
    if (path === '/fiscal/certificate') return json(null);
    if (path === '/fiscal/nfse/my-rejections') return json({ rejections: [], watch: false });
    if (path === '/services') return json({ items: [ANNEX_IV, ANNEX_III], total: 2, limit: 100, offset: 0, companyIds: [companyId], scopeVersion: 'test', nextCursor: null });
    return json({ items: [], total: 0, limit: 20, offset: 0 });
  });
  return writes;
}

async function openForm(page: Page, mock: Mock = {}) {
  const writes = await mockApi(page, mock);
  await page.goto(`${localWebOrigin}/fiscal/tributacao`);
  await expect(page.getByRole('heading', { name: 'Nova regra tributária' })).toBeVisible();
  return writes;
}
const inss = (page: Page) => page.getByLabel('INSS (%)');
const simples = (page: Page) => page.getByLabel('Alíquota do Simples (tributos aproximados)');
const SIMPLES_HINT = 'Obrigatória para ME/EPP. Vai na nota como tributos aproximados e é diferente da alíquota do ISS. Confirme o percentual com seu contador.';
const SIMPLES_REQUIRED = 'Informe a Alíquota do Simples Nacional (tributos aproximados). Ela é obrigatória para ME/EPP.';
const bodyOf = (write: { body: Record<string, unknown> | null }) => write.body as { revision: Record<string, unknown> };
const scope = (page: Page) => page.locator('label', { hasText: 'Aplicar a' }).locator('select');
const serviceSelect = (page: Page) => page.locator('label', { has: page.getByPlaceholder('Buscar serviço') }).locator('select');

test.describe('controle de tributação: alíquota do Simples e INSS', () => {
  test('mostra as dicas dos campos e envia a alíquota do Simples normalizada', async ({ page }) => {
    const writes = await openForm(page);
    await expect(simples(page)).toHaveAttribute('aria-required', 'true');
    await expect(page.getByText(SIMPLES_HINT)).toBeVisible();
    await expect(page.getByText('Retenção de 11% só para serviços do Anexo IV (categoria 14).')).toBeVisible();
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await simples(page).fill('8,50');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ method: 'POST', path: '/fiscal/tax-profiles' });
    expect((writes[0].body as { revision: Record<string, unknown> }).revision).toMatchObject({ simplesTotalTaxPercent: '8.50' });
  });

  test('ISS e INSS aceitam vírgula ou ponto e o servidor recebe o ponto', async ({ page }) => {
    const writes = await openForm(page);
    for (const field of [page.getByLabel('ISS (%)'), inss(page)]) await expect(field).toHaveAttribute('inputmode', 'decimal');
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await page.getByLabel('ISS (%)').fill('2,5');
    await inss(page).fill('11');
    await simples(page).fill('6,50');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(bodyOf(writes[0]).revision).toMatchObject({ issRatePercent: '2.5', inssRatePercent: '11', simplesTotalTaxPercent: '6.50' });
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

  test('ME/EPP sem a alíquota: a tela não bloqueia, envia null e mostra o 400 do servidor no campo', async ({ page }) => {
    const writes = await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [{ path: 'revision.simplesTotalTaxPercent', message: SIMPLES_REQUIRED }] } } });
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await page.getByLabel('ISS (%)').fill('2');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(bodyOf(writes[0]).revision).toMatchObject({ simplesTotalTaxPercent: null });
    const error = page.locator('small.field-error', { hasText: SIMPLES_REQUIRED });
    await expect(error).toBeVisible();
    await expect(simples(page)).toHaveAttribute('aria-invalid', 'true');
    const describedBy = await simples(page).getAttribute('aria-describedby');
    expect(describedBy).toContain(await error.getAttribute('id') as string);
    expect(describedBy).toContain(await page.getByText(SIMPLES_HINT).getAttribute('id') as string);
    await expect(page.getByRole('alert').filter({ hasText: 'Dados inválidos' })).toHaveCount(0);
    await simples(page).fill('6');
    await expect(error).toHaveCount(0);
  });

  test('MEI não vê o campo e o POST leva a alíquota null', async ({ page }) => {
    const writes = await openForm(page, { option: '2' });
    await expect(page.getByLabel('ISS (%)')).toBeVisible();
    await expect(simples(page)).toHaveCount(0);
    await expect(page.getByText(SIMPLES_HINT)).toHaveCount(0);
    await page.getByLabel('Nome da regra').fill('Regra do MEI');
    await page.getByLabel('ISS (%)').fill('2');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(bodyOf(writes[0]).revision).toMatchObject({ simplesTotalTaxPercent: null, issRatePercent: '2' });
  });

  test('enquadramento velho na tela (MEI) e servidor exigindo a alíquota: o erro não some e a empresa é recarregada', async ({ page }) => {
    const writes = await openForm(page, { option: '2', reloadedOption: '3', createError: { status: 400, body: { message: 'Dados inválidos', errors: [{ path: 'revision.simplesTotalTaxPercent', message: SIMPLES_REQUIRED }] } } });
    await expect(simples(page)).toHaveCount(0);
    await page.getByLabel('Nome da regra').fill('Regra da empresa');
    await page.getByLabel('ISS (%)').fill('2');
    await page.getByRole('button', { name: 'Cadastrar regra' }).click();
    await expect.poll(() => writes.length).toBe(1);
    await expect(page.getByRole('alert').filter({ hasText: /Dados inválidos|obrigatória para ME\/EPP/ }).first()).toBeVisible();
    // A empresa recarregada já é ME/EPP: o campo aparece e leva a mensagem.
    await expect(simples(page)).toBeVisible();
    await expect(page.locator('small.field-error', { hasText: SIMPLES_REQUIRED })).toBeVisible();
  });

  test('MEI com uma revisão que tinha alíquota: a nova revisão copia o valor, mas envia null', async ({ page }) => {
    const profile = { id: '77777777-7777-4777-8777-777777777777', companyId, name: 'Regra antiga', scope: 'COMPANY', serviceId: null, municipalityIbgeCode: null, status: 'ACTIVE', isDefault: true, version: 3,
      createdByUserId: user.id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      revisions: [{ id: '88888888-8888-4888-8888-888888888888', companyId, profileId: '77777777-7777-4777-8777-777777777777', revision: 1, effectiveFrom: '2026-01-01', issRatePercent: '2.0000', inssRatePercent: null,
        issWithholdingSuggestion: null, simplesTotalTaxPercent: '6.00', notes: null, createdByUserId: user.id, createdAt: '2026-01-01T00:00:00Z' }] };
    const writes = await mockApi(page, { option: '2', profiles: [profile] });
    await page.goto(`${localWebOrigin}/fiscal/tributacao`);
    await page.getByRole('button', { name: 'Nova revisão' }).click();
    await expect(page.getByRole('heading', { name: 'Nova revisão de Regra antiga' })).toBeVisible();
    await expect(simples(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Salvar nova revisão' }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ method: 'POST', path: `/fiscal/tax-profiles/${profile.id}/revisions` });
    expect(writes[0].body).toMatchObject({ simplesTotalTaxPercent: null, issRatePercent: '2.0000', expectedVersion: 3 });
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

test.describe('controle de tributação: alinhamento dos campos', () => {
  const top = async (locator: Locator) => (await locator.boundingBox())!.y;
  const height = async (locator: Locator) => (await locator.boundingBox())!.height;
  const sameTop = async (...locators: Locator[]) => {
    const tops = await Promise.all(locators.map(top));
    for (const value of tops) expect(Math.abs(value - tops[0]), tops.join(', ')).toBeLessThanOrEqual(1);
  };
  const retention = (page: Page) => page.locator('label', { hasText: 'Retenção do ISS' }).locator('select');

  async function fieldsAligned(page: Page, columns: 1 | 2 | 3) {
    const iss = page.getByLabel('ISS (%)');
    const heights = await Promise.all([iss, inss(page), simples(page)].map(height));
    for (const value of heights) expect(Math.abs(value - heights[0])).toBeLessThanOrEqual(1);
    if (columns === 3) await sameTop(iss, inss(page), simples(page));
    if (columns >= 2) {
      await sameTop(iss, inss(page));
      await sameTop(retention(page), page.getByLabel('Observação'));
      await sameTop(page.getByLabel('Nome da regra'), page.locator('label', { hasText: 'Aplicar a' }).locator('select'));
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }

  for (const [width, columns] of [[1280, 3], [800, 2], [600, 1]] as const) {
    test(`com a dica do INSS, os campos de cada linha começam na mesma altura (${width}x900)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openForm(page);
      await fieldsAligned(page, columns);
    });

    test(`com o texto de INSS bloqueado e erros nos campos, o alinhamento continua (${width}x900)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openForm(page, { createError: { status: 400, body: { message: 'Dados inválidos', errors: [
        { path: 'revision.issRatePercent', message: 'O percentual de ISS vai de 0 a 5, com até 4 casas decimais.' },
        { path: 'revision.inssRatePercent', message: 'O percentual de INSS vai de 0 a 11.' }, { path: 'revision.simplesTotalTaxPercent', message: SIMPLES_REQUIRED }] } } });
      await scope(page).selectOption('SERVICE');
      await serviceSelect(page).selectOption(ANNEX_III.id);
      await expect(page.getByText('A retenção de INSS só se aplica a serviços do Anexo IV.')).toBeVisible();
      await page.getByLabel('Nome da regra').fill('Regra do serviço');
      await page.getByRole('button', { name: 'Cadastrar regra' }).click();
      await expect(page.locator('small.field-error')).toHaveCount(3);
      await fieldsAligned(page, columns);
    });
  }
});
