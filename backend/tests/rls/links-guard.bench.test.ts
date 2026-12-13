// backend/tests/rls/links-guard.bench.test.ts
// Spec RLS 01, seção 6: custo do guard (DEFINER + consulta) contra a consulta de vínculos sozinha. Só com RLS_BENCH=1.
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { resolveMemberships } from '../../src/permissions/permission-resolver.js';
import { appDatabaseOf, createTestDatabase } from '../helpers/crm-test-env.js';
import { seedLinks, type LinksMatrix } from './links-seed.js';

const RUNS = 300, WARMUP = 30;
const p50 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function measure(fn: () => Promise<unknown>) {
  for (let i = 0; i < WARMUP; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) { const start = performance.now(); await fn(); times.push(performance.now() - start); }
  return p50(times);
}

describe.runIf(process.env.RLS_BENCH === '1')('bench do guard', () => {
  let env: Awaited<ReturnType<typeof createTestDatabase>>;
  let database: DatabaseService;
  let m: LinksMatrix;
  beforeAll(async () => { env = await createTestDatabase('rls_links_bench'); await env.migrate(); m = await seedLinks(env.db); database = appDatabaseOf(env.db); }, 90_000);
  afterAll(async () => { await env?.drop(); });

  it('base: a consulta de vínculos numa transação com contexto; novo: DEFINER + consulta', async () => {
    const base = await measure(() => runWithContext({ kind: 'user', userId: m.u, companyIds: [m.a1] }, () =>
      database.db.transaction((tx) => resolveMemberships(tx, m.u, [m.a1]))));
    const novo = await measure(() => resolveMemberships(database.db, m.u, [m.a1]));
    console.log(`rls_links_guard base_p50_ms=${base.toFixed(2)} novo_p50_ms=${novo.toFixed(2)} delta_ms=${(novo - base).toFixed(2)}`);
    expect(novo).toBeGreaterThan(0);
  });
});
