import { expect, test, type Page } from '@playwright/test';
import { localWebOrigin } from './origin';

const cors = { 'access-control-allow-origin': localWebOrigin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'Content-Type, X-Company-Id, Idempotency-Key', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS' };
const user = { id: '66666666-6666-4666-8666-666666666666', name: 'Pessoa de teste', email: 'pessoa@example.test', avatarId: null, profileVersion: 1 };

/** Simula o backend: um refresh concorrente com outro em voo recebe 401, como a rotação real (`auth.service.ts`, `FOR UPDATE`). */
function createRefreshServer() {
  const state = { inFlight: 0, maxInFlight: 0, refreshes: 0 };
  async function mock(page: Page) {
    let meCalls = 0;
    await page.route('**:4030/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
      if (request.method() === 'OPTIONS') return reply({});
      if (path === '/auth/me') {
        meCalls += 1;
        // Primeira chamada de cada aba: o access token venceu.
        return meCalls === 1 ? reply({ message: 'Sessão inválida ou expirada' }, 401) : reply(user);
      }
      if (path === '/auth/refresh') {
        state.refreshes += 1;
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        const concurrent = state.inFlight > 1;
        await new Promise((resolve) => setTimeout(resolve, 800));
        state.inFlight -= 1;
        return concurrent ? reply({ message: 'Sessão inválida ou expirada' }, 401) : reply({ expiresIn: 900 });
      }
      if (path === '/companies') return reply([]);
      return reply({});
    });
  }
  return { state, mock };
}

test('duas abas com o access vencido renovam sem cair no login', async ({ context }) => {
  const server = createRefreshServer();
  const errors: string[] = [];
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of [first, second]) {
    page.on('pageerror', (error) => errors.push(error.message));
    await server.mock(page);
  }
  await Promise.all([first.goto('/meu-perfil'), second.goto('/meu-perfil')]);
  for (const page of [first, second]) {
    await expect(page.getByRole('heading', { name: 'Dados pessoais' })).toBeVisible();
    await expect(page.getByText('Bem-vindo de volta')).toHaveCount(0);
  }
  expect(server.state.refreshes).toBe(2);
  expect(server.state.maxInFlight).toBe(1);
  expect(errors).toEqual([]);
});
