import { expect, test, type Page } from '@playwright/test';
import { localWebOrigin } from './origin';

const cors = { 'access-control-allow-origin': localWebOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-Company-Id, Idempotency-Key', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS' };
const user = { id: '55555555-5555-4555-8555-555555555555', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };
type Reply = { status: number; json: unknown };
const PASSWORD_CHANGED: Reply = { status: 200, json: { status: 'PASSWORD_CHANGED', expiresIn: 900 } };
const OLD = 'senha-antiga-123';
const NEW = 'nova-senha-segura-456';

async function openSecurity(page: Page, options: { password?: Reply; delayMs?: number } = {}) {
  const calls: { password: unknown[]; revoke: number } = { password: [], revoke: 0 };
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**:4030/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
    if (request.method() === 'OPTIONS') return reply({});
    if (path === '/auth/me') return reply(user);
    if (path === '/companies') return reply([]);
    if (path === '/auth/password') {
      calls.password.push(request.postDataJSON());
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const answer = options.password ?? PASSWORD_CHANGED;
      return reply(answer.json, answer.status);
    }
    if (path === '/auth/sessions/revoke-others') {
      calls.revoke += 1;
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      return reply({ status: 'SESSIONS_REVOKED', expiresIn: 900 });
    }
    return reply({});
  });
  await page.goto('/meu-perfil');
  const security = page.getByRole('region', { name: 'Segurança' });
  await expect(security).toBeVisible();
  return { calls, errors, security };
}

test('troca a senha só pelo teclado e anuncia o resultado', async ({ page }) => {
  const { calls, errors, security } = await openSecurity(page);
  await security.getByLabel('Senha atual').focus();
  await page.keyboard.type(OLD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(NEW);
  await page.keyboard.press('Tab');
  await page.keyboard.type(NEW);
  await page.keyboard.press('Enter');
  await expect(security.getByRole('status').filter({ hasText: 'Senha alterada.' }))
    .toHaveText('Senha alterada. As sessões nos outros dispositivos foram encerradas.');
  expect(calls.password).toEqual([{ currentPassword: OLD, newPassword: NEW, client: 'web' }]);
  await expect(security.getByLabel('Senha atual')).toHaveValue('');
  await expect(security.getByLabel('Nova senha', { exact: true })).toHaveValue('');
  await expect(security.getByLabel('Confirmar nova senha')).toHaveValue('');
  expect(errors).toEqual([]);
});

test('confirmação diferente: erro ligado ao campo, foco nele e nenhuma requisição', async ({ page }) => {
  const { calls, security } = await openSecurity(page);
  await security.getByLabel('Senha atual').fill(OLD);
  await security.getByLabel('Nova senha', { exact: true }).fill(NEW);
  await security.getByLabel('Confirmar nova senha').fill('outra-senha-qualquer-1');
  await security.getByRole('button', { name: 'Alterar senha' }).click();
  const confirmation = security.getByLabel('Confirmar nova senha');
  await expect(confirmation).toBeFocused();
  await expect(confirmation).toHaveAttribute('aria-invalid', 'true');
  await expect(confirmation).toHaveAccessibleDescription('As senhas precisam ser iguais.');
  expect(calls.password).toHaveLength(0);
});

test('senha atual incorreta: erro do servidor no campo e foco nele', async ({ page }) => {
  const { security } = await openSecurity(page, {
    password: { status: 400, json: { code: 'CURRENT_PASSWORD_INVALID', message: 'Senha atual incorreta.' } },
  });
  await security.getByLabel('Senha atual').fill('senha-errada-000');
  await security.getByLabel('Nova senha', { exact: true }).fill(NEW);
  await security.getByLabel('Confirmar nova senha').fill(NEW);
  await security.getByRole('button', { name: 'Alterar senha' }).click();
  const current = security.getByLabel('Senha atual');
  await expect(current).toBeFocused();
  await expect(current).toHaveAttribute('aria-invalid', 'true');
  await expect(current).toHaveAccessibleDescription('Senha atual incorreta.');
});

test('clique duplo envia uma única troca', async ({ page }) => {
  const { calls, security } = await openSecurity(page, { delayMs: 400 });
  await security.getByLabel('Senha atual').fill(OLD);
  await security.getByLabel('Nova senha', { exact: true }).fill(NEW);
  await security.getByLabel('Confirmar nova senha').fill(NEW);
  await security.getByRole('button', { name: 'Alterar senha' }).dblclick();
  await expect(security.getByRole('status').filter({ hasText: 'Senha alterada.' })).toBeVisible();
  expect(calls.password).toHaveLength(1);
});

test('encerrar sessões: Esc fecha sem pedir; a confirmação conclui e anuncia', async ({ page }) => {
  const { calls, errors, security } = await openSecurity(page);
  const trigger = security.getByRole('button', { name: 'Encerrar sessões em outros dispositivos' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Encerrar sessões em outros dispositivos?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Os outros dispositivos precisarão entrar de novo.');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(calls.revoke).toBe(0);

  await trigger.press('Enter');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Encerrar sessões' }).click();
  await expect(dialog).toBeHidden();
  await expect(security.getByRole('status').filter({ hasText: 'Sessões encerradas' }))
    .toHaveText('Sessões encerradas nos outros dispositivos.');
  expect(calls.revoke).toBe(1);
  expect(errors).toEqual([]);
});

type AuthCalls = { reset: unknown[]; confirm: unknown[] };

/** Sem sessão: /auth/me e /auth/refresh respondem 401, e o SessionGate mostra a tela de acesso. */
async function mockSignedOut(page: Page, options: { reset?: Reply; confirm?: Reply } = {}) {
  const calls: AuthCalls = { reset: [], confirm: [] };
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**:4030/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
    if (request.method() === 'OPTIONS') return reply({});
    if (path === '/auth/me' || path === '/auth/refresh') return reply({ message: 'Sessão inválida ou expirada' }, 401);
    if (path === '/auth/password-reset/request') {
      calls.reset.push(request.postDataJSON());
      const answer = options.reset ?? { status: 202, json: { status: 'REQUESTED' } };
      return reply(answer.json, answer.status);
    }
    if (path === '/auth/password-reset/confirm') {
      calls.confirm.push(request.postDataJSON());
      const answer = options.confirm ?? { status: 200, json: { status: 'PASSWORD_RESET' } };
      return reply(answer.json, answer.status);
    }
    return reply({});
  });
  return { calls, errors };
}
const RESET_TOKEN = 'B'.repeat(43);

test('esqueci minha senha: pedido pelo teclado, foco no campo e mensagem uniforme', async ({ page }) => {
  const { calls, errors } = await mockSignedOut(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
  await page.getByLabel('E-mail').fill('pessoa@example.test');
  await page.getByRole('button', { name: 'Esqueci minha senha' }).click();
  await expect(page.getByRole('heading', { name: 'Redefinir senha' })).toBeVisible();
  await expect(page.getByText('Informe seu e-mail. Se houver uma conta, enviaremos um link para criar uma nova senha.')).toBeVisible();
  const email = page.getByLabel('E-mail');
  await expect(email).toBeFocused();
  await expect(email).toHaveValue('pessoa@example.test');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Se houver uma conta' }))
    .toHaveText('Se houver uma conta para este e-mail, enviamos um link válido por 30 minutos. Confira também a caixa de spam.');
  expect(calls.reset).toEqual([{ email: 'pessoa@example.test' }]);
  await page.getByRole('button', { name: 'Voltar para o login' }).click();
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
  await expect(page.getByLabel('E-mail')).toBeFocused();
  expect(errors).toEqual([]);
});

test('pedido de redefinição limitado: o 429 aparece como alerta', async ({ page }) => {
  await mockSignedOut(page, { reset: { status: 429, json: { statusCode: 429, code: 'RATE_LIMITED', message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' } } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Esqueci minha senha' }).click();
  await page.getByLabel('E-mail').fill('pessoa@example.test');
  await page.getByRole('button', { name: 'Enviar link' }).click();
  await expect(page.getByRole('alert')).toHaveText('Muitas tentativas. Aguarde alguns minutos e tente novamente.');
});

test('redefinir: o token sai da URL, a senha é enviada e não há login automático', async ({ page }) => {
  const { calls, errors } = await mockSignedOut(page);
  await page.goto(`/redefinir-senha#token=${RESET_TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Criar nova senha' })).toBeVisible();
  await expect(page).toHaveURL(/\/redefinir-senha$/);
  await page.getByLabel('Nova senha', { exact: true }).fill('senha-redefinida-789');
  await page.getByLabel('Confirmar nova senha').fill('senha-redefinida-789');
  await page.getByRole('button', { name: 'Salvar nova senha' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Senha alterada.' })).toHaveText('Senha alterada. Entre com a nova senha.');
  expect(calls.confirm).toEqual([{ token: RESET_TOKEN, password: 'senha-redefinida-789' }]);
  await page.getByRole('button', { name: 'Ir para o login' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('redefinir com link vencido: mensagem do servidor e caminho para pedir outro', async ({ page }) => {
  await mockSignedOut(page, { confirm: { status: 410, json: { code: 'PASSWORD_RESET_INVALID', message: 'Este link é inválido ou expirou. Peça um novo link.' } } });
  await page.goto(`/redefinir-senha#token=${RESET_TOKEN}`);
  await page.getByLabel('Nova senha', { exact: true }).fill('senha-redefinida-789');
  await page.getByLabel('Confirmar nova senha').fill('senha-redefinida-789');
  await page.getByRole('button', { name: 'Salvar nova senha' }).click();
  await expect(page.getByRole('alert')).toHaveText('Este link é inválido ou expirou. Peça um novo link.');
  const newLink = page.getByRole('link', { name: 'Pedir um novo link' });
  await expect(newLink).toBeFocused();
  await expect(page.getByRole('button', { name: 'Salvar nova senha' })).toHaveCount(0);
  await newLink.click();
  await expect(page.getByRole('heading', { name: 'Redefinir senha' })).toBeVisible();
  await expect(page.getByLabel('E-mail')).toBeFocused();
  // C-E4.6: o modo inicial vem do state do router e é consumido uma vez; recarregar abre o login.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
});

test('redefinir: issue de validação do servidor vai para o campo da senha', async ({ page }) => {
  await mockSignedOut(page, { confirm: { status: 400, json: { message: 'Dados inválidos', errors: [{ path: 'password', message: 'Essa senha é muito comum. Escolha outra.', code: 'PASSWORD_TOO_COMMON' }] } } });
  await page.goto(`/redefinir-senha#token=${RESET_TOKEN}`);
  await page.getByLabel('Nova senha', { exact: true }).fill('password1234');
  await page.getByLabel('Confirmar nova senha').fill('password1234');
  await page.getByRole('button', { name: 'Salvar nova senha' }).click();
  const field = page.getByLabel('Nova senha', { exact: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(/Essa senha é muito comum\. Escolha outra\./);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('redefinir sem token no link: orientação, sem formulário', async ({ page }) => {
  await mockSignedOut(page);
  await page.goto('/redefinir-senha');
  await expect(page.getByRole('heading', { name: 'Link incompleto' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Salvar nova senha' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Ir para a tela de acesso' })).toBeVisible();
});

type SignupCalls = { register: unknown[]; resend: unknown[]; verify: unknown[] };
const CODE_SENT: Reply = { status: 202, json: { status: 'CODE_SENT', resendAfterSeconds: 60 } };
/** C-E5.1: o cadastro devolve o comprovante que a confirmação exige. */
const TICKET = 'T'.repeat(43);
const REGISTER_SENT = (signupTicket = TICKET): Reply => ({ status: 202, json: { ...(CODE_SENT.json as object), signupTicket } });
const SIGNUP_TEXT = 'Se este e-mail puder ser usado para criar uma conta, você receberá um código de 6 dígitos em instantes. Ele vale por 15 minutos.';

/** Sem sessão até o `verify` responder 201; depois, /auth/me devolve o usuário (a conta não tem empresa). */
async function mockSignup(page: Page, options: { verify?: Reply; verifyDelayMs?: number; tickets?: string[] } = {}) {
  const calls: SignupCalls = { register: [], resend: [], verify: [] };
  const errors: string[] = [];
  let signedIn = false;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**:4030/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
    if (request.method() === 'OPTIONS') return reply({});
    if (path === '/auth/me') return signedIn ? reply(user) : reply({ message: 'Sessão inválida ou expirada' }, 401);
    if (path === '/auth/refresh') return reply({ message: 'Sessão inválida ou expirada' }, 401);
    if (path === '/companies') return reply([]);
    if (path === '/auth/register') {
      calls.register.push(request.postDataJSON());
      const answer = REGISTER_SENT(options.tickets?.[calls.register.length - 1]);
      return reply(answer.json, answer.status);
    }
    if (path === '/auth/register/resend') {
      calls.resend.push(request.postDataJSON());
      return reply(CODE_SENT.json, CODE_SENT.status);
    }
    if (path === '/auth/register/verify') {
      calls.verify.push(request.postDataJSON());
      if (options.verifyDelayMs) await new Promise((resolve) => setTimeout(resolve, options.verifyDelayMs));
      const answer = options.verify ?? { status: 201, json: { user, expiresIn: 900 } };
      if (answer.status === 201) signedIn = true;
      return reply(answer.json, answer.status);
    }
    return reply({});
  });
  return { calls, errors };
}

/** Preenche e envia o cadastro; para no passo do código. */
async function startSignup(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await page.getByLabel('Seu nome').fill('Pessoa nova');
  await page.getByLabel('E-mail').fill('nova@example.test');
  await page.getByLabel('Senha').fill('senha-nova-segura-1');
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByRole('heading', { name: 'Confirme seu e-mail' })).toBeVisible();
}

const CODE_INVALID: Reply = { status: 400, json: { code: 'SIGNUP_CODE_INVALID', message: 'Código inválido ou expirado. Confira o código, peça um novo ou faça o cadastro de novo.' } };

test('cadastro → código → entra, só pelo teclado', async ({ page }) => {
  const { calls, errors } = await mockSignup(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByRole('heading', { name: 'Criar sua conta' })).toBeVisible();
  await expect(page.getByLabel('Seu nome')).toBeFocused();
  await page.keyboard.type('Pessoa nova');
  await page.keyboard.press('Tab');
  await page.keyboard.type('nova@example.test');
  await page.keyboard.press('Tab');
  await page.keyboard.type('senha-nova-segura-1');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Confirme seu e-mail' })).toBeVisible();
  await expect(page.getByText(SIGNUP_TEXT)).toBeVisible();
  expect(calls.register).toEqual([{ name: 'Pessoa nova', email: 'nova@example.test', password: 'senha-nova-segura-1' }]);
  await expect(page.getByLabel('Senha')).toHaveCount(0);
  const code = page.getByLabel('Código de verificação');
  await expect(code).toBeFocused();
  await expect(code).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(code).toHaveAttribute('inputmode', 'numeric');
  await expect(code).toHaveAttribute('maxlength', '6');
  await page.keyboard.type('123456');
  expect(errors).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/empresa$/);
  expect(calls.verify).toEqual([{ email: 'nova@example.test', code: '123456', signupTicket: TICKET, client: 'web' }]);
});

test('reenvio: contagem regressiva, anúncio e novo intervalo', async ({ page }) => {
  await page.clock.install();
  const { calls } = await mockSignup(page);
  await startSignup(page);
  const resendButton = page.getByRole('button', { name: /^Reenviar/ });
  await expect(resendButton).toBeDisabled();
  await expect(resendButton).toHaveText(/^Reenviar em [01]:\d{2}$/);
  await page.clock.fastForward(15_000);
  await expect(resendButton).toHaveText(/^Reenviar em 0:4\d$/);
  await page.clock.fastForward(46_000);
  await expect(resendButton).toBeEnabled();
  await expect(resendButton).toHaveText('Reenviar código');
  await resendButton.click();
  await expect(page.getByRole('status').filter({ hasText: 'Enviamos' })).toHaveText('Enviamos um novo código.');
  expect(calls.resend).toEqual([{ email: 'nova@example.test' }]);
  await expect(resendButton).toBeDisabled();
  // C-E5.1: o reenvio não troca o comprovante; a confirmação seguinte ainda manda o do cadastro.
  await page.getByLabel('Código de verificação').fill('123456');
  await page.getByRole('button', { name: 'Confirmar e entrar' }).click();
  await expect.poll(() => calls.verify.length).toBe(1);
  expect(calls.verify[0]).toMatchObject({ signupTicket: TICKET });
});

test('código errado: a mensagem do servidor fica no campo, com foco', async ({ page }) => {
  await mockSignup(page, { verify: CODE_INVALID });
  await startSignup(page);
  await page.getByLabel('Código de verificação').fill('000000');
  await page.getByRole('button', { name: 'Confirmar e entrar' }).click();
  const field = page.getByLabel('Código de verificação');
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription('Código inválido ou expirado. Confira o código, peça um novo ou faça o cadastro de novo.');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('clique duplo em "Confirmar e entrar" gera uma requisição só', async ({ page }) => {
  const { calls } = await mockSignup(page, { verify: CODE_INVALID, verifyDelayMs: 300 });
  await startSignup(page);
  await page.getByLabel('Código de verificação').fill('000000');
  await page.getByRole('button', { name: 'Confirmar e entrar' }).dblclick();
  await expect(page.getByLabel('Código de verificação')).toHaveAttribute('aria-invalid', 'true');
  expect(calls.verify).toHaveLength(1);
});

test('conta já existente (409): mensagem no campo e caminho para o login', async ({ page }) => {
  await mockSignup(page, { verify: { status: 409, json: { code: 'ACCOUNT_ALREADY_EXISTS', message: 'Este e-mail já tem uma conta. Entre ou recupere sua senha.' } } });
  await startSignup(page);
  await page.getByLabel('Código de verificação').fill('123456');
  await page.getByRole('button', { name: 'Confirmar e entrar' }).click();
  await expect(page.getByLabel('Código de verificação')).toHaveAccessibleDescription('Este e-mail já tem uma conta. Entre ou recupere sua senha.');
  await page.getByRole('button', { name: 'Ir para o login' }).click();
  await expect(page.getByRole('heading', { name: 'Bem-vindo de volta' })).toBeVisible();
  await expect(page.getByLabel('E-mail')).toBeFocused();
});

test('recadastro: o comprovante novo substitui o anterior na confirmação (C-E5.1)', async ({ page }) => {
  const second = 'U'.repeat(43);
  const { calls } = await mockSignup(page, { tickets: [TICKET, second] });
  await startSignup(page);
  await page.getByRole('button', { name: 'Usar outro e-mail' }).click();
  await expect(page.getByRole('heading', { name: 'Criar sua conta' })).toBeVisible();
  await page.getByLabel('Seu nome').fill('Pessoa nova');
  await page.getByLabel('E-mail').fill('nova@example.test');
  await page.getByLabel('Senha').fill('senha-nova-segura-1');
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByRole('heading', { name: 'Confirme seu e-mail' })).toBeVisible();
  await page.getByLabel('Código de verificação').fill('123456');
  await page.getByRole('button', { name: 'Confirmar e entrar' }).click();
  await expect.poll(() => calls.verify.length).toBe(1);
  expect(calls.verify).toEqual([{ email: 'nova@example.test', code: '123456', signupTicket: second, client: 'web' }]);
});

test('"Usar outro e-mail" volta ao cadastro, com foco no nome', async ({ page }) => {
  await mockSignup(page);
  await startSignup(page);
  await page.getByRole('button', { name: 'Usar outro e-mail' }).click();
  await expect(page.getByRole('heading', { name: 'Criar sua conta' })).toBeVisible();
  await expect(page.getByLabel('Seu nome')).toBeFocused();
});
