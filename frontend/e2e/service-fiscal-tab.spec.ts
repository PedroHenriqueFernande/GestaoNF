import { expect, test, type Page, type Request } from '@playwright/test';
import { localWebOrigin } from './origin';

// Cadastro de serviço: abas Serviço e Fiscal (APG), fieldset IBS/CBS e regime da empresa (Spec IBS/CBS 11). API toda mockada.
const companyId = '11111111-1111-4111-8111-111111111111';
const user = { id: '22222222-2222-4222-8222-222222222222', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const company = {
  id: companyId, tradeName: 'Empresa de teste', accountId: '33333333-3333-4333-8333-333333333333', logoId: null, roleLabel: 'OWNER', accountOwner: true,
  access: 'OPERATIONAL', billing: null,
  permissions: ['services.access', 'services.create', 'services.edit', 'services.edit_price', 'services.deactivate', 'company.access', 'company.edit'],
};
const profile = (over: Record<string, unknown> = {}) => ({
  ...company, kind: 'PJ', legalName: 'Empresa de teste LTDA', taxId: '11222333000181', email: null, accountingEmail: null, phone: null,
  street: 'Rua A', number: '1', complement: null, district: 'Centro', postalCode: '20000000', cityName: 'Rio de Janeiro', cityIbgeCode: '3304557', stateCode: 'RJ',
  countryCode: 'BR', municipalRegistration: null, cnaeCode: null, simplesNationalOption: '3', simplesTaxationRegime: '1', simplesIbsCbsRegime: null,
  simplesTotalTaxPercent: '6.00', fatorRAnnex: null, caepfCode: null, nfseEnvironment: 'HOMOLOGATION', specialTaxRegime: null, timezone: 'America/Sao_Paulo', locale: 'pt-BR',
  status: 'ACTIVE', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...over,
});
const savedService = (over: Record<string, unknown> = {}) => ({
  id: '55555555-5555-4555-8555-555555555555', companyId, internalCode: 'SERV-1', name: 'Consultoria', description: null, unitLabel: 'UN',
  suggestedUnitPrice: '100.00', nationalTaxCode: '170101', nbsCode: '110014000', simplesActivityCode: null, status: 'ACTIVE',
  fiscalClassificationStatus: 'NATIONAL_CODE_PROVIDED', operationIndicatorCode: null, ibsCbsClassCode: null, ibsCbsCst: null, ibsCbsSource: null,
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...over,
});
const combo = (operationIndicatorCode: string, classCode: string) => ({
  operationIndicatorCode, operationIndicatorLabel: `Operação ${operationIndicatorCode}`, requiresCustomerAddress: operationIndicatorCode === '100301',
  classCode, cst: classCode.slice(0, 3), classLabel: `Classificação ${classCode}`,
});
const OPTIONS: Record<string, unknown> = {
  '170101|110014000': { tablesVersion: 'rtc-20261216', unique: true, combinations: [combo('100301', '000001')] },
  '010101|115029000': { tablesVersion: 'rtc-20261216', unique: false, combinations: [combo('100301', '000001'), combo('100301', '200043'), combo('030101', '000001')] },
  '999999|000000000': { tablesVersion: 'rtc-20261216', unique: false, combinations: [] },
};

type Mock = { saved?: ReturnType<typeof savedService>; profile?: Record<string, unknown>; optionsDelayMs?: number; optionsStatus?: () => number; postStatus?: number; postBody?: unknown };

async function mockApi(page: Page, mock: Mock = {}) {
  const bodies: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  const optionRequests: string[] = [];
  const items = mock.saved ? [mock.saved] : [];
  await page.route(url => url.origin !== localWebOrigin && /^\/(auth|companies|fiscal|services)\b/.test(url.pathname), async route => {
    const request: Request = route.request();
    const headers = {
      'access-control-allow-origin': localWebOrigin, 'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type, x-company-id, idempotency-key',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
    const url = new URL(request.url());
    const json = (body: unknown, status = 200) => route.fulfill({ headers, status, json: body });
    const path = url.pathname;
    if (request.method() !== 'GET') bodies.push({ method: request.method(), path, body: request.postDataJSON() });
    if (path === '/auth/me') return json(user);
    if (path === '/companies') return json([company]);
    if (path === '/companies/current') return json(profile(mock.profile));
    if (path === '/fiscal/certificate') return json(null);
    if (path === '/fiscal/nfse/my-rejections') return json({ rejections: [], watch: false });
    if (path === '/fiscal/ibs-cbs/options') {
      const key = `${url.searchParams.get('nationalTaxCode')}|${url.searchParams.get('nbsCode')}`;
      optionRequests.push(key);
      if (mock.optionsDelayMs) await new Promise(resolve => setTimeout(resolve, mock.optionsDelayMs));
      const status = mock.optionsStatus?.() ?? 200;
      return status === 200 ? json(OPTIONS[key] ?? OPTIONS['999999|000000000']) : json({ message: 'Erro interno' }, status);
    }
    if (path === '/services' && request.method() === 'POST') {
      return mock.postStatus ? json(mock.postBody, mock.postStatus) : json(savedService({ id: '66666666-6666-4666-8666-666666666666', name: 'Novo' }), 201);
    }
    if (path.startsWith('/services/') && path.endsWith('/municipal-tax-codes')) return json([]);
    if (path.startsWith('/services/') && request.method() === 'PATCH') return json(mock.saved ?? savedService());
    if (path === '/services' || path === '/services/overview') return json({ items, total: items.length, limit: 10, offset: 0, companyIds: [companyId], scopeVersion: 'test', nextCursor: null });
    return json({ items: [], total: 0, limit: 20, offset: 0 });
  });
  return { bodies, optionRequests };
}

async function openNew(page: Page, mock: Mock = {}) {
  const calls = await mockApi(page, mock);
  await page.goto(`${localWebOrigin}/servicos`);
  await page.getByRole('button', { name: /Novo serviço|Cadastrar serviço|Adicionar serviço/i }).first().click();
  await expect(page.getByRole('dialog', { name: 'Novo serviço' })).toBeVisible();
  return calls;
}
async function openEdit(page: Page, saved: ReturnType<typeof savedService>, mock: Mock = {}) {
  const calls = await mockApi(page, { ...mock, saved });
  await page.goto(`${localWebOrigin}/servicos`);
  await page.getByRole('button', { name: 'Pesquisar serviços' }).click();
  await page.getByRole('button', { name: /^Editar / }).first().click();
  await expect(page.getByRole('dialog', { name: 'Editar serviço' })).toBeVisible();
  return calls;
}
const tab = (page: Page, name: 'Serviço' | 'Fiscal') => page.getByRole('tab', { name: new RegExp(`^${name}`) });
const fiscalTab = async (page: Page) => { await tab(page, 'Fiscal').click(); await expect(tab(page, 'Fiscal')).toHaveAttribute('aria-selected', 'true'); };
const operation = (page: Page) => page.getByLabel('Código indicador da operação');
const classification = (page: Page) => page.getByLabel('Classificação do IBS/CBS');

test.describe('abas do cadastro de serviço', () => {
  test('marcação APG, teclado e valores preservados entre as abas', async ({ page }) => {
    await openNew(page);
    const list = page.getByRole('tablist', { name: 'Seções do serviço' });
    await expect(list).toBeVisible();
    await expect(tab(page, 'Serviço')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'Fiscal')).toHaveAttribute('aria-selected', 'false');
    await expect(tab(page, 'Serviço')).toHaveAttribute('tabindex', '0');
    await expect(tab(page, 'Fiscal')).toHaveAttribute('tabindex', '-1');
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await tab(page, 'Fiscal').click();
    await expect(tab(page, 'Fiscal')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name: 'Fiscal' })).toBeVisible();
    await expect(page.getByRole('tabpanel', { name: 'Serviço' })).toBeHidden();
    await expect(page.getByLabel('Código de tributação nacional')).toBeVisible();
    await tab(page, 'Serviço').click();
    await expect(page.getByLabel('Nome do serviço')).toHaveValue('Suporte mensal');

    await tab(page, 'Serviço').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab(page, 'Fiscal')).toBeFocused();
    await expect(tab(page, 'Fiscal')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'Fiscal')).toHaveAttribute('tabindex', '0');
    await expect(tab(page, 'Serviço')).toHaveAttribute('tabindex', '-1');
    await page.keyboard.press('ArrowLeft');
    await expect(tab(page, 'Serviço')).toBeFocused();
    await page.keyboard.press('End');
    await expect(tab(page, 'Fiscal')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tab(page, 'Serviço')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tab(page, 'Fiscal')).toBeFocused(); // volta ao fim
  });

  test('nome vazio na aba Fiscal volta para Serviço e foca o nome', async ({ page }) => {
    await openNew(page);
    await fiscalTab(page);
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect(tab(page, 'Serviço')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('Nome do serviço')).toBeFocused();
    await expect(page.getByText('Informe o nome do serviço.')).toBeVisible();
  });

  test('erro do servidor em campo fiscal leva para a aba Fiscal, foca o select e avisa no tab', async ({ page }) => {
    await openNew(page, { postStatus: 400, postBody: { message: 'Dados inválidos', errors: [{ path: 'ibsCbsClassCode', message: 'A classificação do IBS/CBS informada não é aceita nesta versão do GestãoNF.' }] } });
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await expect(tab(page, 'Serviço')).toHaveAttribute('aria-selected', 'true');
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('010101');
    await page.getByLabel('Código NBS').fill('115029000');
    await operation(page).selectOption('100301');
    await classification(page).selectOption('200043');
    await tab(page, 'Serviço').click();
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect(tab(page, 'Fiscal')).toHaveAttribute('aria-selected', 'true');
    await expect(classification(page)).toBeFocused();
    await expect(page.getByText('A classificação do IBS/CBS informada não é aceita nesta versão do GestãoNF.')).toBeVisible();
    await expect(tab(page, 'Fiscal')).toContainText('contém erros');
  });
});

test.describe('fieldset IBS/CBS', () => {
  test('sem cTribNac e NBS mostra a orientação', async ({ page }) => {
    await openNew(page);
    await fiscalTab(page);
    await expect(page.getByText('Informe o código de tributação nacional e o código NBS para ver as opções de IBS/CBS.')).toBeVisible();
    await expect(operation(page)).toBeDisabled();
  });

  test('combinação única preenche os selects e o POST não leva o par (o servidor aplica D4)', async ({ page }) => {
    const calls = await openNew(page);
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('170101');
    await page.getByLabel('Código NBS').fill('110014000');
    await expect(operation(page)).toHaveValue('100301');
    await expect(classification(page)).toHaveValue('000001');
    await expect(page.getByText('CST 000')).toBeVisible();
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect.poll(() => calls.bodies.length).toBe(1);
    expect(calls.bodies[0].path).toBe('/services');
    expect(calls.bodies[0].body).not.toHaveProperty('operationIndicatorCode');
    expect(calls.bodies[0].body).not.toHaveProperty('ibsCbsClassCode');
    expect(calls.bodies[0].body).toMatchObject({ nationalTaxCode: '170101', nbsCode: '110014000' });
  });

  test('combinação múltipla começa vazia; a classificação é filtrada pelo cIndOp e o POST leva o par', async ({ page }) => {
    const calls = await openNew(page);
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('010101');
    await page.getByLabel('Código NBS').fill('115029000');
    await expect(operation(page)).toBeEnabled();
    await expect(operation(page)).toHaveValue('');
    await expect(classification(page)).toBeDisabled();
    await operation(page).selectOption('100301');
    await expect(classification(page).locator('option')).toHaveText(['Selecione', '000001 - Classificação 000001', '200043 - Classificação 200043']);
    await classification(page).selectOption('200043');
    await expect(page.getByText('CST 200')).toBeVisible();
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect.poll(() => calls.bodies.length).toBe(1);
    expect(calls.bodies[0].body).toMatchObject({ operationIndicatorCode: '100301', ibsCbsClassCode: '200043' });
  });

  test('par incompleto mostra o erro no campo da classificação e não envia', async ({ page }) => {
    const calls = await openNew(page);
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('010101');
    await page.getByLabel('Código NBS').fill('115029000');
    await expect(operation(page)).toBeEnabled();
    await operation(page).selectOption('100301'); // duas classificações: não preenche sozinha
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect(page.getByText('Informe o código indicador da operação e a classificação do IBS/CBS juntos.')).toBeVisible();
    await expect(classification(page)).toBeFocused();
    await expect(classification(page)).toHaveAttribute('aria-invalid', 'true');
    expect(calls.bodies).toHaveLength(0);
  });

  test('serviço salvo MANUAL aparece selecionado e o PATCH sem mudança não envia o par', async ({ page }) => {
    const calls = await openEdit(page, savedService({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsCst: '000', ibsCbsSource: 'MANUAL' }));
    await page.getByLabel('Nome do serviço').fill('Consultoria técnica');
    await fiscalTab(page);
    await expect(operation(page)).toHaveValue('100301');
    await expect(classification(page)).toHaveValue('000001');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect.poll(() => calls.bodies.length).toBe(1);
    expect(calls.bodies[0].method).toBe('PATCH');
    expect(calls.bodies[0].body).not.toHaveProperty('operationIndicatorCode');
    expect(calls.bodies[0].body).not.toHaveProperty('ibsCbsClassCode');
  });

  test('serviço salvo AUTO mostra a dica; valor fora da tabela fica marcado', async ({ page }) => {
    await openEdit(page, savedService({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsCst: '000', ibsCbsSource: 'AUTO' }));
    await fiscalTab(page);
    await expect(page.getByText('Preenchido automaticamente pela tabela oficial.')).toBeVisible();
  });

  test('serviço salvo com cIndOp fora da tabela mostra a opção marcada', async ({ page }) => {
    await openEdit(page, savedService({ operationIndicatorCode: '030101', ibsCbsClassCode: '000001', ibsCbsCst: '000', ibsCbsSource: 'MANUAL' }));
    await fiscalTab(page);
    await expect(operation(page).locator('option:checked')).toHaveText('030101 (fora da tabela oficial)');
  });

  test('carregando: selects desabilitados e aria-busy; erro 500 com "Tentar de novo"', async ({ page }) => {
    let status = 500;
    const calls = await openNew(page, { optionsDelayMs: 400, optionsStatus: () => status });
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('170101');
    await page.getByLabel('Código NBS').fill('110014000');
    const fieldset = page.getByRole('group', { name: 'IBS/CBS' });
    await expect(fieldset).toHaveAttribute('aria-busy', 'true');
    await expect(operation(page)).toBeDisabled();
    await expect(page.getByText('Não foi possível carregar as opções oficiais. Tente novamente.')).toBeVisible();
    status = 200;
    await page.getByRole('button', { name: 'Tentar de novo' }).click();
    await expect(operation(page)).toHaveValue('100301');
    expect(calls.optionRequests.length).toBeGreaterThanOrEqual(2);
  });

  test('sem combinação atendida mostra a mensagem', async ({ page }) => {
    await openNew(page);
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('999999');
    await page.getByLabel('Código NBS').fill('000000000');
    await expect(page.getByText('Não há opção de IBS/CBS atendida pelo GestãoNF para este código e esta NBS. Revise os códigos ou fale com o suporte.')).toBeVisible();
  });

  test('serviço salvo sem par: aviso de pendência na aba Fiscal e no tab', async ({ page }) => {
    await openEdit(page, savedService({ nationalTaxCode: null, nbsCode: null }));
    await expect(tab(page, 'Fiscal')).toContainText('classificação do IBS/CBS pendente');
    await fiscalTab(page);
    await expect(page.getByText('Classificação do IBS/CBS pendente. Ela é necessária para notas com competência a partir de 01/01/2027.')).toBeVisible();
  });

  test('trocar o NBS de um serviço AUTO recalcula: mostra a nova combinação única', async ({ page }) => {
    await openEdit(page, savedService({ nationalTaxCode: '010101', nbsCode: '115029000', operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsCst: '000', ibsCbsSource: 'AUTO' }));
    await fiscalTab(page);
    await expect(operation(page)).toHaveValue('100301');
    await page.getByLabel('Código de tributação nacional').fill('170101');
    await page.getByLabel('Código NBS').fill('110014000');
    await expect(operation(page)).toHaveValue('100301');
    await expect(classification(page)).toHaveValue('000001');
    await expect(page.getByText('Preenchido automaticamente pela tabela oficial.')).toBeHidden();
  });

  test('AUTO com NBS trocado: escolher de novo o par que já estava salvo mantém a escolha e envia o par', async ({ page }) => {
    const calls = await openEdit(page, savedService({ operationIndicatorCode: '100301', ibsCbsClassCode: '000001', ibsCbsCst: '000', ibsCbsSource: 'AUTO' }));
    await fiscalTab(page);
    await page.getByLabel('Código de tributação nacional').fill('010101');
    await page.getByLabel('Código NBS').fill('115029000'); // várias combinações, entre elas 100301/000001
    await expect(operation(page)).toHaveValue('');
    await operation(page).selectOption('100301');
    await classification(page).selectOption('000001');
    await expect(operation(page)).toHaveValue('100301');
    await expect(classification(page)).toHaveValue('000001');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect.poll(() => calls.bodies.length).toBe(1);
    expect(calls.bodies[0].body).toMatchObject({ nationalTaxCode: '010101', nbsCode: '115029000', operationIndicatorCode: '100301', ibsCbsClassCode: '000001' });
  });

  test('empresa MEI: sem código municipal nem categoria do Simples, e salvar não chama a rota do código municipal', async ({ page }) => {
    const calls = await openNew(page, { profile: { simplesNationalOption: '2', simplesTaxationRegime: null } });
    await page.getByLabel('Nome do serviço').fill('Suporte mensal');
    await fiscalTab(page);
    await expect(page.getByLabel('Código de tributação nacional')).toBeVisible();
    await expect(page.getByLabel('Código municipal')).toHaveCount(0);
    await expect(page.getByLabel('Categoria da atividade no Simples Nacional')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cadastrar serviço' }).click();
    await expect.poll(() => calls.bodies.length).toBeGreaterThan(0);
    await expect(page.getByRole('dialog', { name: 'Novo serviço' })).toBeHidden();
    expect(calls.bodies.map(item => `${item.method} ${item.path}`)).toEqual(['POST /services']);
  });
});

test.describe('categoria da atividade: Anexo IV e Fator R (Spec Anexo IV §11)', () => {
  const category = (page: Page) => page.getByLabel('Categoria da atividade no Simples Nacional');
  const option = (page: Page, value: string) => category(page).locator(`option[value="${value}"]`);

  test('a categoria 14 é atendida e a 13 fica desabilitada num serviço novo', async ({ page }) => {
    await openNew(page);
    await fiscalTab(page);
    await expect(option(page, '14')).toHaveText('Serviços tributados pelo Anexo IV (sem construção civil)');
    await expect(option(page, '14')).toHaveJSProperty('disabled', false);
    await expect(option(page, '13')).toHaveText('Construção civil - Anexo IV (não atendido)');
    await expect(option(page, '13')).toHaveJSProperty('disabled', true);
  });

  test('serviço salvo com a categoria 13 mantém a opção selecionada', async ({ page }) => {
    await openEdit(page, savedService({ simplesActivityCode: '13' }));
    await fiscalTab(page);
    await expect(category(page)).toHaveValue('13');
    await expect(option(page, '13')).toHaveJSProperty('disabled', false);
  });

  test('com a categoria 09 mostra o anexo atual do Fator R da empresa', async ({ page }) => {
    await openNew(page, { profile: { fatorRAnnex: 'V' } });
    await fiscalTab(page);
    await expect(page.getByText('Anexo atual do Fator R da empresa')).toHaveCount(0);
    await category(page).selectOption('09');
    const hint = page.getByText('Anexo atual do Fator R da empresa: Anexo V');
    await expect(hint).toBeVisible();
    const hintId = await hint.getAttribute('id');
    expect(hintId).toBeTruthy();
    await expect(category(page)).toHaveAttribute('aria-describedby', new RegExp(hintId as string));
    await category(page).selectOption('07');
    await expect(hint).toHaveCount(0);
  });

  test('sem anexo gravado a dica diz "não informado"', async ({ page }) => {
    await openNew(page, { profile: { fatorRAnnex: null } });
    await fiscalTab(page);
    await category(page).selectOption('09');
    await expect(page.getByText('Anexo atual do Fator R da empresa: não informado')).toBeVisible();
  });
});

test.describe('empresa: regime do IBS/CBS', () => {
  async function openCompany(page: Page, regime: string | null) {
    await mockApi(page, { profile: { simplesIbsCbsRegime: regime } });
    await page.goto(`${localWebOrigin}/empresa`);
    await page.getByRole('button', { name: /^Abrir cadastro de / }).first().click();
  }
  const regimeSelect = (page: Page) => page.getByLabel('Como apura os novos impostos (IBS e CBS)');

  test('ME/EPP com regime vazio oferece só a opção 1 e a dica', async ({ page }) => {
    await openCompany(page, null);
    await expect(regimeSelect(page)).toBeEnabled();
    await expect(regimeSelect(page).locator('option')).toHaveText(['Não informado', 'Ambos pelo Simples Nacional']);
    await expect(page.getByText('O GestãoNF atende apenas empresas que recolhem o IBS e a CBS pelo Simples Nacional (no DAS).')).toBeVisible();
  });

  test('regime 2 salvo aparece desabilitado e selecionado, marcado como não atendido', async ({ page }) => {
    await openCompany(page, '2');
    await expect(regimeSelect(page)).toHaveValue('2');
    const saved = regimeSelect(page).locator('option[value="2"]');
    await expect(saved).toHaveText('CBS pelo Simples; IBS pelo regime regular (não atendido)');
    await expect(saved).toHaveJSProperty('disabled', true);
  });
});
