import { expect, test, type Page } from '@playwright/test';
import { localWebOrigin } from './origin';

declare global {
  interface Window { reportCspViolation: (text: string) => Promise<void> }
}

// Os mesmos valores passados ao container do smoke (veja o comando em E6.T3, Step 3, do Plan).
const API_ORIGIN = 'http://localhost:4030';
const STORAGE_ORIGIN = 'https://storage.example.test';
const EXPECTED_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: ${STORAGE_ORIGIN}; font-src 'self' data:; connect-src 'self' ${API_ORIGIN} ${STORAGE_ORIGIN} https://viacep.com.br; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;

const cors = { 'access-control-allow-origin': localWebOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-Company-Id, Idempotency-Key', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS' };
const storageCors = { 'access-control-allow-origin': localWebOrigin, 'access-control-allow-headers': 'Content-Type', 'access-control-allow-methods': 'PUT, GET, HEAD' };
type TestUser = { id: string; name: string; email: string; avatarId: string | null; profileVersion: number };
const user: TestUser = { id: '55555555-5555-4555-8555-555555555555', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
const AVATAR_ID = '66666666-6666-4666-8666-666666666666';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const later = () => new Date(Date.now() + 10 * 60_000).toISOString();

/** Registra toda violação de CSP: o evento do navegador e a mensagem do console. */
async function watchCsp(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeFunction('reportCspViolation', (text: string) => { violations.push(text); });
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      void window.reportCspViolation(`${event.effectiveDirective} bloqueou ${event.blockedURI || 'inline'} (${event.sourceFile}:${event.lineNumber})`);
    }, true);
  });
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(`console: ${message.text()}`);
  });
  return violations;
}

/** API, storage e ViaCEP simulados. Uma requisição barrada pela CSP nunca chega aqui. */
async function mockBackend(page: Page, options: { signedIn: boolean }) {
  let signedIn = options.signedIn;
  let current: TestUser = { ...user };
  const storage: string[] = [];
  let storedPhoto = PNG;
  await page.route('**:4030/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
    if (method === 'OPTIONS') return reply({});
    if (path === '/auth/me') return signedIn ? reply(current) : reply({ message: 'Sessão inválida ou expirada' }, 401);
    if (path === '/auth/refresh') return reply({ message: 'Sessão inválida ou expirada' }, 401);
    if (path === '/auth/login') { signedIn = true; return reply({ user: current, expiresIn: 900 }); }
    if (path === '/auth/register') return reply({ status: 'CODE_SENT', resendAfterSeconds: 60, signupTicket: 'T'.repeat(43) }, 202);
    if (path === '/companies') return reply([]);
    if (path === '/profile/avatar/uploads' && method === 'POST') {
      return reply({ file: { id: AVATAR_ID, status: 'PENDING' }, upload: { url: `${STORAGE_ORIGIN}/avatars/${AVATAR_ID}?assinatura=put`, method: 'PUT', headers: { 'Content-Type': 'image/png' }, expiresAt: later() } });
    }
    if (path === `/profile/avatar/uploads/${AVATAR_ID}/complete`) {
      return reply({ file: { id: AVATAR_ID, status: 'READY', mimeType: 'image/png', width: 1, height: 1, sizeBytes: PNG.length }, expiresAt: later() });
    }
    if (path === '/profile/me' && method === 'PATCH') {
      current = { ...current, avatarId: AVATAR_ID, profileVersion: current.profileVersion + 1 };
      return reply(current);
    }
    if (path === '/profile/avatar/access') return reply({ avatarId: AVATAR_ID, url: `${STORAGE_ORIGIN}/avatars/${AVATAR_ID}?assinatura=get`, expiresAt: later() });
    return reply({});
  });
  await page.route(`${STORAGE_ORIGIN}/**`, async (route) => {
    const method = route.request().method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: storageCors });
    storage.push(method);
    if (method === 'PUT') {
      storedPhoto = route.request().postDataBuffer() ?? PNG;
      return route.fulfill({ status: 200, headers: storageCors, body: '' });
    }
    return route.fulfill({ status: 200, headers: storageCors, contentType: 'image/png', body: storedPhoto });
  });
  await page.route('https://viacep.com.br/**', (route) => route.fulfill({
    status: 200,
    headers: { 'access-control-allow-origin': '*' },
    json: { cep: '01001-000', logradouro: 'Praça da Sé', bairro: 'Sé', localidade: 'São Paulo', uf: 'SP', ibge: '3550308' },
  }));
  return { storage };
}

test('o vigia de CSP detecta uma violação (controle negativo)', async ({ page }) => {
  const violations = await watchCsp(page);
  await mockBackend(page, { signedIn: false });
  await page.goto('/');
  await page.evaluate(() => fetch('https://bloqueado.example.test/teste').catch(() => null));
  await expect.poll(() => violations.join('\n')).toContain('bloqueado.example.test');
});

test('cabeçalhos, cache, rota profunda e 404 de asset', async ({ request }) => {
  const home = await request.get('/');
  expect(home.status()).toBe(200);
  const headers = home.headers();
  expect(headers['content-security-policy']).toBe(EXPECTED_CSP);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=(), payment=()');
  expect(headers['cache-control']).toBe('no-cache');
  expect(headers['strict-transport-security']).toBeUndefined();

  const asset = /\/assets\/[^"]+\.js/.exec(await home.text())?.[0] ?? '';
  expect(asset).not.toBe('');
  const script = await request.get(asset);
  expect(script.status()).toBe(200);
  expect(script.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
  expect(script.headers()['content-security-policy']).toBe(EXPECTED_CSP);

  for (const path of ['/relatorios/x', '/f/qualquer-formulario', '/redefinir-senha']) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(response.headers()['content-type'], path).toContain('text/html');
    expect(response.headers()['cache-control'], path).toBe('no-cache');
    expect(response.headers()['content-security-policy'], path).toBe(EXPECTED_CSP);
    expect(await response.text(), path).toContain('<div id="root"></div>');
  }

  expect((await request.get('/assets/nao-existe.js')).status()).toBe(404);
});

test('tela de acesso: login, cadastro com código, "Esqueci minha senha" e redefinição, sem violação', async ({ page }) => {
  const violations = await watchCsp(page);
  await mockBackend(page, { signedIn: false });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();

  await page.getByRole('button', { name: 'Esqueci minha senha' }).click();
  await expect(page.getByRole('button', { name: 'Enviar link' })).toBeVisible();
  await page.getByRole('button', { name: 'Voltar para o login' }).click();

  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByRole('heading', { name: 'Criar sua conta' })).toBeVisible();
  await page.getByLabel('Seu nome').fill('Pessoa nova');
  await page.getByLabel('E-mail').fill('nova@example.test');
  await page.getByLabel('Senha').fill('senha-nova-segura-1');
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByRole('heading', { name: 'Confirme seu e-mail' })).toBeVisible();
  await expect(page.getByLabel('Código de verificação')).toBeVisible();

  await page.goto(`/redefinir-senha#token=${'a'.repeat(43)}`);
  await expect(page.getByRole('heading', { name: 'Criar nova senha' })).toBeVisible();

  await page.goto('/');
  await page.getByLabel('E-mail').fill(user.email);
  await page.getByLabel('Senha').fill('senha-de-teste-123');
  await page.getByRole('button', { name: 'Entrar no GestãoNF' }).click();
  await expect(page).toHaveURL(/\/empresa$/);
  await expect(page.getByRole('heading', { name: 'Empresas', level: 1 })).toBeVisible();

  expect(violations).toEqual([]);
});

test('consulta de CEP ao ViaCEP permitida pela CSP', async ({ page }) => {
  const violations = await watchCsp(page);
  await mockBackend(page, { signedIn: false });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
  const city = await page.evaluate(async () => {
    const response = await fetch('https://viacep.com.br/ws/01001000/json/');
    const data: unknown = await response.json();
    return data && typeof data === 'object' && 'localidade' in data ? String(data.localidade) : null;
  });
  expect(city).toBe('São Paulo');
  expect(violations).toEqual([]);
});

test('Meu Perfil: enquadrar, enviar ao storage e ajustar a foto salva, sem violação da CSP', async ({ page }) => {
  const violations = await watchCsp(page);
  const { storage } = await mockBackend(page, { signedIn: true });
  await page.goto('/meu-perfil');
  await expect(page.getByRole('heading', { name: 'Dados pessoais' })).toBeVisible();

  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 160;
    const painter = canvas.getContext('2d')!;
    painter.fillStyle = 'red';
    painter.fillRect(0, 0, 160, 160);
    painter.fillStyle = 'blue';
    painter.fillRect(160, 0, 160, 160);
    return canvas.toDataURL().split(',')[1];
  });
  await page.getByLabel('Escolher foto').setInputFiles({ name: 'foto.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') });
  const editor = page.getByRole('dialog', { name: 'Ajustar foto' });
  const preview = editor.locator('canvas');
  const pixel = () => preview.evaluate((canvas: HTMLCanvasElement) => Array.from(canvas.getContext('2d')!.getImageData(384, 256, 1, 1).data));
  await expect.poll(pixel).toEqual([0, 0, 255, 255]);
  await editor.getByLabel('Zoom').press('End');
  const bounds = (await preview.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 4, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 3 * bounds.width / 4, bounds.y + bounds.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(pixel).toEqual([255, 0, 0, 255]);
  await editor.getByRole('button', { name: 'Aplicar' }).click();
  expect(storage).not.toContain('PUT');

  await page.getByRole('button', { name: 'Ajustar foto' }).click();
  await expect(editor.getByLabel('Zoom')).toHaveValue('3');
  await expect.poll(pixel).toEqual([255, 0, 0, 255]);
  await editor.press('Escape');
  await expect(page.getByRole('button', { name: 'Ajustar foto' })).toBeFocused();
  await expect(page.getByRole('img', { name: 'Prévia da foto selecionada' })).toHaveAttribute('src', /^blob:/);
  await page.getByRole('button', { name: 'Salvar alterações' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Alterações salvas.' })).toBeVisible();

  await expect.poll(() => storage.includes('GET')).toBe(true);
  expect(storage[0]).toBe('PUT');
  await expect(page.getByLabel(`Foto de ${user.name}`).locator('img').first())
    .toHaveAttribute('src', `${STORAGE_ORIGIN}/avatars/${AVATAR_ID}?assinatura=get`);

  await page.setViewportSize({ width: 375, height: 667 });
  await page.getByRole('button', { name: 'Ajustar foto' }).click();
  await expect(editor.getByLabel('Zoom')).toHaveValue('1');
  await expect.poll(pixel).toEqual([255, 0, 0, 255]);
  await editor.getByRole('button', { name: 'Cancelar' }).click();

  await page.getByLabel('Escolher foto').setInputFiles({ name: 'foto.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') });
  await expect.poll(pixel).toEqual([0, 0, 255, 255]);
  const touch = await page.context().newCDPSession(page);
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const mobileBounds = (await preview.boundingBox())!;
  const y = Math.round(mobileBounds.y + mobileBounds.height / 2);
  const x = Math.round(mobileBounds.x + mobileBounds.width / 4);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + Math.round(mobileBounds.width / 2), y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(pixel).toEqual([255, 0, 0, 255]);
  await editor.getByRole('button', { name: 'Cancelar' }).click();
  await expect(page.getByRole('button', { name: 'Salvar alterações' })).toBeDisabled();
  expect(violations).toEqual([]);
});
