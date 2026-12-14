// backend/tests/rls/crm-plans.test.ts
// Spec RLS 04, R14 (F7 da 04): com volume, as policies das 20 tabelas do CRM não acrescentam varredura sem limite,
// mantêm o índice iniciado por company_id e não acrescentam trabalho às consultas quentes (mesmas relações e páginas lidas).
// Mesmo critério final da 03, sem afrouxar.
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '../../src/database/tenant-context.js';
import { createTestDatabase, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { compareBuffers, comparePlans, compareUnbounded, type CapturedQuery } from './plan-capture.js';
import { CRM_TABLES, CrmFeature, seedCrm, seedCrmVolume } from './crm-seed.js';

const PLANS = fileURLToPath(new URL('./plans/crm/', import.meta.url));
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let recorder: ReturnType<typeof recordAppQueries>;
let seed: Awaited<ReturnType<typeof seedCrm>>;
let companyLed: Set<string>;
let tableIndexes: Set<string>;
let pointKeys: Set<string>;

/** `gate`: mais trabalho com RLS nesta consulta volta ao Arquiteto com medição (Spec 04, R14). */
type PlanCase = { run: () => Promise<unknown>; companies: () => string[]; tables: RegExp; gate?: true };
/** `{A}`, `{A2}` e `{B}` na URL viram os IDs do seed; rotas de uma empresa recebem `x-company-id` de A, as `/overview` não. */
const get = (path: string, scope: 'company' | 'overview') => async () => {
  const url = path.replace('{A}', seed.a).replace('{A2}', seed.a2).replace('{B}', seed.b);
  const headers = { authorization: `Bearer ${seed.token}`, ...(scope === 'company' ? { 'x-company-id': seed.a } : {}) };
  const res = await app.inject({ method: 'GET', url, headers });
  if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.payload.slice(0, 300)}`);
};
const T = /\b(crm_\w+|user_notifications|company_logo_files)\b/;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const PERIOD = `from=${day(-364)}&to=${day(0)}`; // relatórios: no máximo 366 dias
const CASES: Record<string, PlanCase> = {
  'crm-opportunities': { run: get('/crm/opportunities', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'crm-leads': { run: get('/crm/leads', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'crm-proposals': { run: get('/crm/proposals', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'crm-meetings': { run: get('/crm/meetings?from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z', 'company'), companies: () => [seed.a], tables: T, gate: true },
  'crm-notifications': { run: get('/crm/notifications', 'company'), companies: () => [seed.a], tables: /\buser_notifications\b/ },
  'crm-forms': { run: get('/crm/forms', 'company'), companies: () => [seed.a], tables: T },
  'crm-overview-opportunities': { run: get('/crm/overview/opportunities?companyIds={A},{A2}', 'overview'), companies: () => [seed.a, seed.a2], tables: T },
  // R14: junção por linha com companies (risco da R11b da 03): inCompanyZone e report_scope.
  'crm-opportunities-period': { run: get(`/crm/opportunities?${PERIOD}`, 'company'), companies: () => [seed.a], tables: T, gate: true },
  'crm-report-lead-entries': { run: get(`/reports/lead-entries?${PERIOD}`, 'company'), companies: () => [seed.a], tables: T, gate: true },
};
const contextOf = (companies: string[]): TenantContext => ({ kind: 'user', userId: seed.owner, companyIds: companies });

beforeAll(async () => {
  env = await createTestDatabase('rls_crm_plans');
  await env.migrate();
  seed = await seedCrm(env);
  await seedCrmVolume(env.client, [
    { companyId: seed.a, contactId: seed.flowA.contactId, copies: 1500 },
    { companyId: seed.a2, contactId: seed.flowA2.contactId, copies: 1000 },
    { companyId: seed.b, contactId: seed.flowB.contactId, copies: 6000 },
  ]);
  const rows = await env.client<{ name: string; company_led: boolean; point_key: boolean }[]>`
    select i.indexrelid::regclass::text as name, coalesce(a.attname = 'company_id', false) as company_led,
      coalesce(i.indisprimary and i.indnkeyatts = 1 and a.attname = 'id', false) as point_key
    from pg_index i left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    where i.indrelid = any(${CRM_TABLES.map((table) => `public.${table}`)}::regclass[])`;
  companyLed = new Set(rows.filter((row) => row.company_led).map((row) => row.name));
  pointKeys = new Set(rows.filter((row) => row.point_key).map((row) => row.name));
  tableIndexes = new Set(rows.map((row) => row.name));
  app = seed.app;
  recorder = recordAppQueries(env.db);
}, 300_000);
afterAll(async () => { recorder?.stop(); await seed?.close?.(); await env?.drop(); vi.unstubAllEnvs(); });

async function capturedFor(planCase: PlanCase): Promise<CapturedQuery[]> {
  recorder.queries.length = 0;
  await planCase.run();
  const queries = recorder.queries.filter((item) => planCase.tables.test(item.query));
  expect(queries.length).toBeGreaterThan(0);
  return queries;
}
/** Nós sobre as 20 tabelas: pela relação ou pelo índice (o Bitmap Index Scan não traz a relação). */
const ownNodes = (nodes: string[]) => nodes.filter((node) => CRM_TABLES.some((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`))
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
/** Relações da 04 acessadas, ordenadas: sem o tipo do nó e sem o índice (o Bitmap Index Scan não tem relação e sai). */
const relationsOf = (nodes: string[]) => nodes
  .map((node) => CRM_TABLES.find((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`)))
  .filter((table): table is (typeof CRM_TABLES)[number] => table !== undefined).sort();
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

describe('F7 (Spec 04, R14): com volume, as policies das 20 tabelas não acrescentam varredura nem trabalho (relações e páginas lidas)', () => {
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
