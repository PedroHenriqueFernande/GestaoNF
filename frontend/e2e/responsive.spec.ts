import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { localWebOrigin } from './origin';

const companyId = '11111111-1111-4111-8111-111111111111';
const user = { id: '22222222-2222-4222-8222-222222222222', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const company = {
  id: companyId, tradeName: 'Empresa de teste', accountId: '33333333-3333-4333-8333-333333333333',
  logoId: null, roleLabel: 'OWNER', accountOwner: true,
  permissions: ['sales.access', 'sales.delete', 'sales.nfse_issue', 'crm.access', 'customers.access', 'customers.export', 'reports.access'],
};
const sale = {
  id: '44444444-4444-4444-8444-444444444444', companyId, createdByUserId: user.id,
  createdByUserName: 'Pessoa responsável pela venda', customerNameSnapshot: 'Cliente com um nome comprido',
  customerKindSnapshot: 'PF', orderCode: '00123', workOrderNumber: '12345678901234567890',
  status: 'CONFIRMED', soldOn: '2026-12-01', totalAmount: '1000.00', version: 1,
};
const emptyList = { items: [], total: 0, limit: 20, offset: 0 };

async function mockApi(page: Page, signedIn: boolean) {
  const responses: Record<string, unknown> = {
    '/auth/me': user,
    '/auth/register': { status: 'CODE_SENT', resendAfterSeconds: 60, signupTicket: 'a'.repeat(43) },
    '/companies': [company],
    '/fiscal/nfse/my-rejections': { rejections: [], watch: false },
    '/sales': { ...emptyList, items: [sale], total: 1 },
    [`/sales/${sale.id}/nfse/state`]: { emitMode: 'ISSUE', activeDocuments: [], inProgress: false },
    '/crm/opportunities': { ...emptyList, summary: { total: 0, knownAmounts: 0, servicePriceTotal: '0' } },
    '/reports/overview/customers': {
      ...emptyList, companyIds: [companyId], summary: { total: 0 }, nextCursor: null,
      generatedAt: '2026-12-01T12:00:00Z', scopeVersion: 'test',
    },
  };

  // O backend usa uma origem própria em desenvolvimento, inclusive com porta personalizada.
  await page.route(url => url.origin !== localWebOrigin && /^\/(auth|companies|fiscal|sales|crm|reports)\b/.test(url.pathname), async route => {
    const headers = {
      'access-control-allow-origin': localWebOrigin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, x-company-id',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
    const { pathname } = new URL(route.request().url());
    if (pathname === '/auth/refresh' || (pathname === '/auth/me' && !signedIn)) {
      return route.fulfill({ headers, status: 401, json: { message: 'Sessão expirada' } });
    }
    return route.fulfill({ headers, json: responses[pathname] ?? emptyList });
  });
}

async function expectNoPageOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  })).toBe(0);
}

async function expectInside(element: Locator, container: Locator) {
  const outer = (await container.boundingBox())!;
  const inner = (await element.boundingBox())!;
  expect(inner.x).toBeGreaterThanOrEqual(outer.x);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
}

test('campos de acesso em um celular estreito mantêm a posição horizontal ao receber foco', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['iPhone 13'], viewport: { width: 320, height: 640 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await mockApi(page, false);
    await page.goto(`${localWebOrigin}/`);

    async function expectStableFocus(field: Locator) {
      await expect(field).toHaveCSS('font-size', '16px');
      await field.tap();
      await expect(field).toBeFocused();
      await expectNoPageOverflow(page);
      expect(await page.evaluate(() => [scrollX, visualViewport?.offsetLeft, visualViewport?.scale])).toEqual([0, 0, 1]);
    }

    await expectStableFocus(page.getByLabel('E-mail'));
    await expectStableFocus(page.getByLabel('Senha', { exact: true }));
    await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
    await expectStableFocus(page.getByLabel('Seu nome'));
    await page.getByLabel('Seu nome').fill('Pessoa nova');
    await page.getByLabel('E-mail').fill('nova@example.test');
    await page.getByLabel('Senha', { exact: true }).fill('senha-nova-segura-1');
    await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
    await expectStableFocus(page.getByLabel('Código de verificação'));

    await page.goto(`${localWebOrigin}/redefinir-senha#token=${'a'.repeat(43)}`);
    await expectStableFocus(page.locator('input[type="password"]').first());
  } finally {
    await context.close();
  }
});

test('Prévia, Emitir e o menu da venda continuam acessíveis com a sidebar aberta', async ({ page }) => {
  await mockApi(page, true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.goto('/portal-de-servicos');
  await expect(page.getByRole('button', { name: 'Recolher menu' })).toBeVisible();

  for (const width of [1280, 1120, 1024, 980, 320]) {
    await page.setViewportSize({ width, height: 760 });
    const layout = page.locator(width >= 1120 ? '.sales-table-scroll' : '.sales-mobile-list');
    const actions = layout.locator('.sales-row-actions');
    const preview = actions.getByRole('button', { name: /^Prévia da NFS-e/ });
    const issue = actions.getByRole('button', { name: /^Emitir NFS-e/ });
    const menu = actions.getByRole('button', { name: 'Ações da venda #00123' });
    await expect(layout).toBeVisible();
    for (const action of [preview, issue, menu]) {
      await expect(action).toBeVisible();
      await expectInside(action, layout);
      await action.click({ trial: true });
    }
    await menu.click();
    await expect(page.getByRole('menuitem', { name: 'Excluir' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    expect(await layout.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0);
    await expectNoPageOverflow(page);
  }
});

test('menu do perfil mostra identificação e ações no cabeçalho móvel', async ({ page }) => {
  await mockApi(page, true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 401, height: 836 });
  await page.goto('/portal-de-servicos');

  const trigger = page.getByRole('button', { name: `Opções do perfil de ${user.name}` });
  const panel = page.locator('#workspace-user-menu');
  const profile = panel.getByRole('link', { name: 'Meu perfil' });
  for (const width of [401, 320]) {
    await page.setViewportSize({ width, height: 836 });
    await trigger.click();
    await expect(panel).toBeVisible();
    await expectInside(panel, page.locator('.workspace-header'));
    const email = panel.getByText(user.email, { exact: true });
    expect(await email.evaluate(element => element.clientWidth)).toBeGreaterThan(100);
    expect(await profile.evaluate(element => {
      const range = document.createRange();
      range.selectNode(element.lastChild!);
      return range.getClientRects().length;
    })).toBe(1);
    await expect(panel.getByRole('button', { name: 'Sair' })).toBeVisible();
    await expectNoPageOverflow(page);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }

  await trigger.click();
  await profile.click();
  await expect(page).toHaveURL(/\/meu-perfil$/);
});

test('exportação do relatório e etapas do CRM cabem no espaço de seus painéis', async ({ page }) => {
  await mockApi(page, true);
  await page.setViewportSize({ width: 320, height: 660 });
  await page.goto('/relatorios/clientes');
  await expect(page.getByRole('heading', { name: 'Clientes', level: 1 })).toBeVisible();
  await expectInside(page.getByRole('button', { name: 'Exportar CSV' }), page.locator('.reports-main'));
  await expectNoPageOverflow(page);

  await page.setViewportSize({ width: 1024, height: 760 });
  await page.goto('/crm');
  await expect(page.getByRole('button', { name: 'Recolher menu' })).toBeVisible();
  const stage = page.getByRole('button', { name: /Ganhos$/ });
  await expect(stage).toBeVisible();
  await expectInside(stage, page.locator('.crm-cadence'));
  await stage.click();
  await expect(stage).toHaveAttribute('aria-pressed', 'true');
  await expectNoPageOverflow(page);
});
