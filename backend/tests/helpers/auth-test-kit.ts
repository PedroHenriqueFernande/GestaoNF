import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { eq } from 'drizzle-orm';
import { AuthService } from '../../src/auth/auth.service.js';
import { DatabaseService } from '../../src/database/database.module.js';
import type { TestDb } from './crm-test-env.js';

export const AUTH_TEST_SECRET = 'auth-hardening-isolated-test-secret-32-chars';

let ipCounter = 0;
/** IP único por chamada (faixa de benchmark 198.18.0.0/15): cada teste usa contadores próprios no limitador. */
export function nextIp(): string {
  ipCounter += 1;
  return `198.18.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

/** Usuário com e-mail verificado e senha conhecida. */
export async function seedUserWithPassword(
  db: TestDb, auth: AuthService, input: { email?: string; password?: string; status?: 'ACTIVE' | 'INACTIVE' } = {},
) {
  const email = input.email ?? `${randomUUID()}@example.test`;
  const password = input.password ?? 'senha-correta-123';
  const [user] = await db.insert(s.users).values({ name: 'Pessoa de teste', email, emailVerifiedAt: new Date(), status: input.status ?? 'ACTIVE' }).returning();
  await db.insert(s.userCredentials).values({ userId: user.id, passwordHash: await auth.hashPassword(password) });
  return { userId: user.id, email, password };
}

/** Login como cliente mobile: os tokens voltam no corpo, sem depender do plugin de cookies. */
export function loginRequest(app: NestFastifyApplication, ip: string, email: string, password: string) {
  return app.inject({
    method: 'POST', url: '/auth/login',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    payload: { email, password, client: 'mobile' },
  });
}

/** Tokens na versão atual do usuário. Em produção a versão é sempre a validada pelo fluxo (C-E3.1); nos testes, a atual. */
export async function issueTokensAtCurrentVersion(app: NestFastifyApplication, userId: string) {
  const { db } = app.get(DatabaseService);
  const [user] = await db.select({ authVersion: s.users.authVersion }).from(s.users).where(eq(s.users.id, userId)).limit(1);
  if (!user) throw new Error(`Usuário de teste inexistente: ${userId}`);
  return app.get(AuthService).issueTokens(userId, user.authVersion);
}

/**
 * Resend ligado, sem modo teste: qualquer destinatário é enfileirado. Nada é enviado, porque o despachante não roda nos apps HTTP de teste.
 * Os serviços de e-mail leem o ambiente na construção: chame ANTES de criar o app.
 */
export function stubAccountEmailEnv(overrides: Record<string, string> = {}) {
  vi.stubEnv('RESEND_ENABLED', 'true');
  vi.stubEnv('RESEND_TEST_MODE', 'false');
  vi.stubEnv('RESEND_API_KEY', 're_teste');
  vi.stubEnv('RESEND_FROM', 'GestãoNF <no-reply@gestaonf.test>');
  vi.stubEnv('RESEND_TEST_RECIPIENT', '');
  vi.stubEnv('RESEND_REPLY_TO', '');
  vi.stubEnv('RESEND_WEBHOOK_SECRET', '');
  vi.stubEnv('EMAIL_ACCOUNT_DAILY_LIMIT', '500');
  vi.stubEnv('AUTH_DEV_LOG_SECRETS', 'false');
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('EMAIL_PAYLOAD_ENCRYPTION_KEY_ID', 'conta-teste');
  vi.stubEnv('EMAIL_PAYLOAD_PREVIOUS_KEYS', '{}');
  vi.stubEnv('WEB_ORIGIN', 'http://localhost:3001');
  for (const [name, value] of Object.entries(overrides)) vi.stubEnv(name, value);
}
