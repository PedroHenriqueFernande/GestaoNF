// backend/tests/rls/contextual-client.bench.test.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { createTestDatabase } from '../helpers/crm-test-env.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let raw: Sql;
const A = randomUUID();

async function p50(run: () => Promise<unknown>) {
  const times: number[] = [];
  for (let i = 0; i < 1000; i += 1) { const start = performance.now(); await run(); times.push(performance.now() - start); }
  return times.sort((x, y) => x - y)[500];
}

describe.skipIf(!process.env.RLS_BENCH)('C4: custo do contexto', () => {
  beforeAll(async () => {
    env = await createTestDatabase('rls_bench');
    await env.migrate();
    await env.client.unsafe(`CREATE TABLE bench_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL)`);
    await env.client.unsafe(`INSERT INTO bench_items (company_id) SELECT '${A}' FROM generate_series(1, 100)`);
    raw = postgres(env.appUrl, { max: 4, onnotice: () => {} });
  });
  afterAll(async () => { await raw?.end(); await env?.drop(); });

  it('p50 com contexto cresce no máximo 2 ms', async () => {
    const plain = drizzle(raw), withContext = drizzle(contextualClient(raw));
    const query = sql`select id from bench_items where company_id = ${A} limit 1`;
    const base = await p50(() => plain.execute(query));
    const contextual = await p50(() => runWithContext({ kind: 'job', userId: null, companyIds: [A] }, () => withContext.execute(query)));
    // Impresso antes da asserção, para a linha aparecer também quando o teste passa (use --reporter=verbose).
    console.log(JSON.stringify({ event: 'rls_c4', baseMs: base, contextMs: contextual, deltaMs: contextual - base }));
    expect(contextual - base).toBeLessThanOrEqual(2);
  }, 120_000);
});
