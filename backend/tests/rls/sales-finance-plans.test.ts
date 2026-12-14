// backend/tests/rls/sales-finance-plans.test.ts
// Spec RLS 03, R11 (F7 da 03): com volume, as policies das 14 tabelas não acrescentam varredura sem limite,
// mantêm o índice iniciado por company_id e não acrescentam trabalho às consultas quentes (mesmas relações e páginas lidas).
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '../../src/database/tenant-context.js';
import { createHttpApp, createTestDatabase, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { compareBuffers, comparePlans, compareUnbounded, type CapturedQuery } from './plan-capture.js';
import { SALES_FINANCE_TABLES, SalesFinanceFeature, seedSalesFinance, seedSalesFinanceVolume } from './sales-finance-seed.js';

const PLANS = fileURLToPath(new URL('./plans/sales-finance/', import.meta.url));
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let recorder: ReturnType<typeof recordAppQueries>;
let seed: Awaited<ReturnType<typeof seedSalesFinance>>;
let companyLed: Set<string>;
let tableIndexes: Set<string>;
let pointKeys: Set<string>;

/** `gate`: mais trabalho com RLS nesta consulta volta ao Arquiteto com medição (Spec 03, R11). */
type PlanCase = { run: () => Promise<unknown>; companies: () => string[]; tables: RegExp; gate?: true };
/** `{A}`, `{A2}` e `{B}` na URL viram os IDs do seed; rotas de uma empresa recebem `x-company-id` de A, as `/overview` não. */
const get = (path: string, scope: 'company' | 'overview') => async () => {
  const url = path.replace('{A}', seed.a).replace('{A2}', seed.a2).replace('{B}', seed.b);
  const headers = { authorization: `Bearer ${seed.token}`, ...(scope === 'company' ? { 'x-company-id': seed.a } : {}) };
  const res = await app.inject({ method: 'GET', url, headers });
  if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.payload.slice(0, 300)}`);
};
const T = /\b(stored_files|sale_order_codes|sales|sale_items|sale_installments|receivables|receivable_movements|finance_manual_\w+|sale_status_history|sale_reference_history|company_settings)\b/;
const CASES: Record<string, PlanCase> = {
  'sales-list': { run: get('/sales', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'receivables-list': { run: get('/finance/receivables', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'sales-overview': { run: get('/sales/overview?companyIds={A},{A2}', 'overview'), companies: () => [seed.a, seed.a2], tables: T },
  'finance-overview-ledger': { run: get('/finance/overview/ledger?companyIds={A},{A2}', 'overview'), companies: () => [seed.a, seed.a2], tables: T },
  'sales-report': { run: get('/reports/closed-services?from=2026-01-01&to=2026-12-31', 'company'), companies: () => [seed.a], tables: T },
  'files-list': { run: get('/files', 'company'), companies: () => [seed.a], tables: /\bstored_files\b/ },
};
const contextOf = (companies: string[]): TenantContext => ({ kind: 'user', userId: seed.owner, companyIds: companies });

beforeAll(async () => {
  env = await createTestDatabase('rls_sf_plans');
  await env.migrate();
  seed = await seedSalesFinance(env.db);
  await seedSalesFinanceVolume(env.client, [
    { companyId: seed.a, saleId: seed.saleA.saleId, entryId: seed.saleA.entryId, copies: 1500 },
    { companyId: seed.a2, saleId: seed.saleA2.saleId, entryId: seed.saleA2.entryId, copies: 1000 },
    { companyId: seed.b, saleId: seed.saleB.saleId, entryId: seed.saleB.entryId, copies: 6000 },
  ]);
  const rows = await env.client<{ name: string; company_led: boolean; point_key: boolean }[]>`
    select i.indexrelid::regclass::text as name, coalesce(a.attname = 'company_id', false) as company_led,
      coalesce(i.indisprimary and i.indnkeyatts = 1 and a.attname = 'id', false) as point_key
    from pg_index i left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    where i.indrelid = any(${SALES_FINANCE_TABLES.map((table) => `public.${table}`)}::regclass[])`;
  companyLed = new Set(rows.filter((row) => row.company_led).map((row) => row.name));
  pointKeys = new Set(rows.filter((row) => row.point_key).map((row) => row.name));
  tableIndexes = new Set(rows.map((row) => row.name));
  app = await createHttpApp(env.db, SalesFinanceFeature);
  recorder = recordAppQueries(env.db);
}, 300_000);
afterAll(async () => { recorder?.stop(); await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function capturedFor(planCase: PlanCase): Promise<CapturedQuery[]> {
  recorder.queries.length = 0;
  await planCase.run();
  const queries = recorder.queries.filter((item) => planCase.tables.test(item.query));
  expect(queries.length).toBeGreaterThan(0);
  return queries;
}
/** Nós sobre as 14 tabelas: pela relação ou pelo índice (o Bitmap Index Scan não traz a relação). */
const ownNodes = (nodes: string[]) => nodes.filter((node) => SALES_FINANCE_TABLES.some((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`))
  || tableIndexes.has(node.match(/\(([^)]+)\)/)?.[1] ?? ''));
/** R9: índice da tabela que começa por company_id e policy no Index Cond sobre o InitPlan. */
function violations(nodes: string[]): string[] {
  return nodes.flatMap((node) => {
    const index = node.match(/\(([^)]+)\)/)?.[1];
    if (index === undefined || !tableIndexes.has(index)) return [];
    // R11 (14/12): busca pontual pela PK de uma coluna (`id`) lê no máximo uma linha por laço; a policy como Filter não amplia a leitura.
    if (pointKeys.has(index) && /^Index (Only )?Scan /.test(node)) return [];
    return [
      ...(companyLed.has(index) ? [] : [`${node}: índice que não começa por company_id`]),
      ...(node.endsWith('[policy]') ? [] : [`${node}: policy fora do Index Cond sobre o InitPlan`]),
    ];
  });
}
/** Relações da 03 acessadas, ordenadas: sem o tipo do nó e sem o índice (o Bitmap Index Scan não tem relação e sai). */
const relationsOf = (nodes: string[]) => nodes
  .map((node) => SALES_FINANCE_TABLES.find((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`)))
  .filter((table): table is (typeof SALES_FINANCE_TABLES)[number] => table !== undefined).sort();
/** Diferença de multiconjunto: varreduras sem limite que só existem com RLS. */
function addedByRls(withRls: string[], withoutRls: string[]) {
  const added = [...withRls];
  for (const node of withoutRls) { const i = added.indexOf(node); if (i >= 0) added.splice(i, 1); }
  return added;
}
/** Consultas em paralelo chegam em ordem variável: o snapshot é ordenado para ser estável. */
const stable = (plans: unknown[]) => [...plans].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
function matchSnapshot(file: string, snapshot: unknown) {
  if (process.env.RLS_PLANS_UPDATE === '1' || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  expect(snapshot).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

describe('F7 (Spec 03, R11): com volume, as policies das 14 tabelas não acrescentam varredura nem trabalho (relações e páginas lidas)', () => {
  it.each(Object.keys(CASES))('%s', async (name) => {
    const planCase = CASES[name];
    const { appClient } = roleClientsOf(env.db);
    const plans: string[][] = [];
    for (const query of await capturedFor(planCase)) {
      const context = contextOf(planCase.companies());
      const unbounded = await compareUnbounded(env.client, appClient, context, query);
      expect(addedByRls(unbounded.withRls, unbounded.withoutRls), `${name}: varredura acrescentada pela RLS`).toEqual([]);
      const plan = await comparePlans(env.client, appClient, context, query);
      expect(plan.withRls.filter((node) => node.startsWith('Seq Scan') && ownNodes([node]).length > 0), `${name}: Seq Scan`).toEqual([]);
      expect(violations(plan.withRls), name).toEqual([]);
      expect(relationsOf(plan.withRls), `${name}: relações com e sem RLS`).toEqual(relationsOf(plan.withoutRls));
      const buffers = await compareBuffers(env.client, appClient, context, query);
      expect(buffers.withRls, `${name}${planCase.gate ? ' (gate)' : ''}: páginas lidas com RLS (sem: ${buffers.withoutRls})`)
        .toBeLessThanOrEqual(Math.max(Math.ceil(buffers.withoutRls * 1.1), buffers.withoutRls + 16));
      plans.push(relationsOf(plan.withRls));
    }
    matchSnapshot(`${PLANS}${name}.json`, stable(plans));
  });
});

it('R7b: o papel app roda com o JIT desligado', async () => {
  const [row] = await roleClientsOf(env.db).appClient`show jit`;
  expect(row.jit).toBe('off');
});
