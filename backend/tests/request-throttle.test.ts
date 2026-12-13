import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { RATE_LIMITS, USER_RATE_LIMITS } from '../src/common/rate-limits.js';
import type { INestApplicationContext } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { CrmModule } from '../src/crm/crm.module.js';
import { RequestThrottleService } from '../src/common/request-throttle.service.js';
import { DatabaseService } from '../src/database/database.module.js';
import { PublicLimitsCleanupWorkerService } from '../src/jobs/public-limits-cleanup-worker.service.js';
import { createContext, createTestDatabase } from './helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>, app: INestApplicationContext, throttle: RequestThrottleService;
beforeAll(async () => { env = await createTestDatabase('throttle'); await env.migrate(); app = await createContext(env.db, CrmModule); throttle = app.get(RequestThrottleService); });
afterAll(async () => { await app?.close(); await env?.drop(); });

describe('rate limit em janela fixa (D24)', () => {
  it('permite até o máximo e depois dá 429 RATE_LIMITED', async () => {
    const scope = 'test:' + randomUUID();
    await throttle.check(scope, 2, 900, 'test'); await throttle.check(scope, 2, 900, 'test');
    await expect(throttle.check(scope, 2, 900, 'test')).rejects.toMatchObject({ status: 429, response: { code: 'RATE_LIMITED' } });
  });
  it('escopos são independentes', async () => {
    await throttle.check('test:' + randomUUID(), 1, 900, 'test');
    await expect(throttle.check('test:' + randomUUID(), 1, 900, 'test')).resolves.toBeUndefined();
  });
  it('janela vencida reinicia a contagem', async () => {
    const scope = 'test:' + randomUUID(), key = createHash('sha256').update(scope).digest('hex');
    await throttle.check(scope, 1, 900, 'test');
    await env.db.execute(sql`update public_request_limits set started_at = now() - interval '16 minutes' where key = ${key}`);
    await expect(throttle.check(scope, 1, 900, 'test')).resolves.toBeUndefined();
  });
  it('limpa escopos antigos e conserva escopos recentes', async () => {
    const oldKey = createHash('sha256').update(randomUUID()).digest('hex');
    const recentKey = createHash('sha256').update(randomUUID()).digest('hex');
    await env.db.execute(sql`insert into public_request_limits (key, started_at, count)
      values (${oldKey}, now() - interval '25 hours', 1), (${recentKey}, now() - interval '23 hours', 1)`);
    const worker = new PublicLimitsCleanupWorkerService(app.get(DatabaseService));
    worker.onApplicationBootstrap();
    await worker.onModuleDestroy();
    const remaining = await env.db.execute(sql`select key from public_request_limits where key in (${oldKey}, ${recentKey})`);
    expect(remaining).toEqual([{ key: recentKey }]);
  });
});

describe('regras nomeadas (Spec Endurecimento E2.1)', () => {
  const rule = { label: 'test:rule', maximum: 2, windowSeconds: 900 } as const;
  it('consume usa a chave <rótulo>:<sujeito> e respeita o máximo', async () => {
    const subject = randomUUID();
    await throttle.consume(rule, subject);
    await throttle.consume(rule, subject);
    await expect(throttle.consume(rule, subject)).rejects.toMatchObject({ status: 429, response: { code: 'RATE_LIMITED' } });
    const key = createHash('sha256').update(`test:rule:${subject}`).digest('hex');
    const [row] = await env.db.execute<{ count: number }>(sql`select count from public_request_limits where key = ${key}`);
    expect(row.count).toBe(2);
  });
  it('reset apaga a chave e libera o sujeito', async () => {
    const subject = randomUUID();
    await throttle.consume(rule, subject);
    await throttle.consume(rule, subject);
    await throttle.reset(rule, subject);
    await expect(throttle.consume(rule, subject)).resolves.toBeUndefined();
  });
  it('consumeForUser limita por usuário e operação, sem afetar outro usuário', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (let i = 0; i < USER_RATE_LIMITS['xml-export'].maximum; i += 1) await throttle.consumeForUser(a, 'xml-export');
    await expect(throttle.consumeForUser(a, 'xml-export')).rejects.toMatchObject({ status: 429 });
    await expect(throttle.consumeForUser(b, 'xml-export')).resolves.toBeUndefined();
    await expect(throttle.consumeForUser(a, 'report-csv')).resolves.toBeUndefined();
  });
  it('registra rate_limited só com o rótulo, nunca com o sujeito', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const subject = randomUUID();
      await throttle.consume(rule, subject);
      await throttle.consume(rule, subject);
      await expect(throttle.consume(rule, subject)).rejects.toMatchObject({ status: 429 });
      expect(warn).toHaveBeenCalledWith({ event: 'rate_limited', scope: 'test:rule' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(subject);
    } finally {
      warn.mockRestore();
    }
  });
  it('números da Spec E2.1, E2.3, E2.4, E2.5, E3.3, E4.3-E4.4 e E5.2-E5.5', () => {
    expect(RATE_LIMITS).toEqual({
      loginIp: { label: 'login:ip', maximum: 30, windowSeconds: 900 },
      loginIpEmail: { label: 'login:ip-email', maximum: 10, windowSeconds: 900 },
      loginEmail: { label: 'login:email', maximum: 50, windowSeconds: 3600 },
      registerIp: { label: 'register:ip', maximum: 10, windowSeconds: 3600 },
      invitationPreviewIp: { label: 'invitation:preview:ip', maximum: 100, windowSeconds: 900 },
      invitationAcceptIp: { label: 'invitation:accept:ip', maximum: 20, windowSeconds: 900 },
      passwordChangeUser: { label: 'user:password-change', maximum: 5, windowSeconds: 900 },
      resetRequestIp: { label: 'reset-request:ip', maximum: 10, windowSeconds: 3600 },
      resetRequestEmail: { label: 'reset-request:email', maximum: 3, windowSeconds: 3600 },
      resetConfirmIp: { label: 'reset-confirm:ip', maximum: 20, windowSeconds: 900 },
      signupSendEmailInterval: { label: 'signup-send:email-interval', maximum: 1, windowSeconds: 60 },
      signupSendEmailHour: { label: 'signup-send:email', maximum: 5, windowSeconds: 3600 },
      signupVerifyIp: { label: 'signup-verify:ip', maximum: 30, windowSeconds: 900 },
      billingCheckoutUser: { label: 'billing:checkout:user', maximum: 10, windowSeconds: 3600 },
      billingPayUser: { label: 'billing:pay:user', maximum: 10, windowSeconds: 3600 },
    });
    expect(USER_RATE_LIMITS).toEqual({
      'report-pdf': { label: 'user:report-pdf', maximum: 20, windowSeconds: 600 },
      'report-csv': { label: 'user:report-csv', maximum: 60, windowSeconds: 600 },
      'nfse-preview': { label: 'user:nfse-preview', maximum: 30, windowSeconds: 600 },
      'nfse-pdf': { label: 'user:nfse-pdf', maximum: 60, windowSeconds: 600 },
      'xml-export': { label: 'user:xml-export', maximum: 10, windowSeconds: 600 },
      'proposal-pdf': { label: 'user:proposal-pdf', maximum: 30, windowSeconds: 600 },
    });
  });
});
