import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
