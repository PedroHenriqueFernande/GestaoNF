import { defineConfig } from '@playwright/test';

// O smoke de CSP roda contra o container de produção (Caddy), não contra o Vite.
// origin.ts lê E2E_BASE_URL; definir aqui mantém a origem do CORS simulado igual à da página.
process.env.E2E_BASE_URL ??= 'http://127.0.0.1:3091';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'csp-smoke.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  use: {
    baseURL: process.env.E2E_BASE_URL,
    channel: 'chrome',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  reporter: 'list',
});
