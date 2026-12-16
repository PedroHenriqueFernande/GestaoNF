// backend/tests/rls/fiscal-plans.test.ts
// Spec RLS 05, R12 (F7 da 05): com volume, as policies das 14 tabelas fiscais não acrescentam varredura sem limite, mantêm o índice
// iniciado por company_id e não acrescentam trabalho às consultas quentes (mesmas relações e páginas lidas). Mesmo critério final da 03 e da 04,
// sem afrouxar. Exceção declarada na R12: os avisos de recusa por autor (`*_open_notice_idx`, policy como Filter). Isenções de índice, só em
// Index Scan e Index Only Scan: `pointKeys` (PK de uma coluna `id`) e `fkKeys` (1ª coluna uuid com FK composta `(company_id, coluna)`).
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { pendingDpsQuery, pendingEventQuery } from '../../src/fiscal/company-fiscal-lock.js';
import { FiscalModule } from '../../src/fiscal/fiscal.module.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { appDatabaseOf, createHttpApp, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { createIsolatedDatabase } from '../nfse-fixtures.js';
import { companyContext } from './context-kit.js';
import { FISCAL_TABLES, seedFiscal, seedFiscalVolume } from './fiscal-seed.js';
import { compareBuffers, comparePlans, compareUnbounded, type CapturedQuery } from './plan-capture.js';

const PLANS = fileURLToPath(new URL('./plans/fiscal/', import.meta.url));
let env: Awaited<ReturnType<typeof createIsolatedDatabase>>;
let app: NestFastifyApplication;
let recorder: ReturnType<typeof recordAppQueries>;
let seed: Awaited<ReturnType<typeof seedFiscal>>;
let token: string;
let companyLed: Set<string>;
let tableIndexes: Set<string>;
let pointKeys: Set<string>;
let fkKeys: Set<string>;

/** `gate`: mais trabalho com RLS nesta consulta volta ao Arquiteto com medição (Spec 05, R12). */
type PlanCase = { run: () => Promise<unknown>; companies: () => string[]; tables: RegExp; gate?: true };
const get = (path: () => string, scope: 'company' | 'none' = 'company') => async () => {
  const headers = { authorization: `Bearer ${token}`, ...(scope === 'company' ? { 'x-company-id': seed.a } : {}) };
  const res = await app.inject({ method: 'GET', url: path(), headers });
  if (res.statusCode !== 200) throw new Error(`${path()}: ${res.statusCode} ${res.payload.slice(0, 300)}`);
};
const T = /\b(nfse_\w+|company_fiscal_\w+|accountant_xml_deliveries)\b/;
const now = new Date();
const CASES: Record<string, PlanCase> = {
  'nfse-sale-state': { run: get(() => `/sales/${seed.saleA.id}/nfse/state`), companies: () => [seed.a], tables: T, gate: true },
  'nfse-sale-emissions': { run: get(() => `/sales/${seed.saleA.id}/nfse/emissions`), companies: () => [seed.a], tables: T, gate: true },
  'nfse-xml-summary': { run: get(() => `/fiscal/nfse/xml-export/summary?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`), companies: () => [seed.a], tables: T, gate: true },
  'nfse-xml-deliveries': { run: get(() => '/fiscal/nfse/xml-deliveries'), companies: () => [seed.a], tables: T },
  'fiscal-series': { run: get(() => '/fiscal/series'), companies: () => [seed.a], tables: T },
  'fiscal-tax-profiles': { run: get(() => '/fiscal/tax-profiles'), companies: () => [seed.a], tables: T },
};
const contextOf = (companies: string[]): TenantContext => ({ kind: 'user', userId: seed.worldA.owner, companyIds: companies });

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createIsolatedDatabase('rls_fiscal_plans');
  seed = await seedFiscal(env);
  await seedFiscalVolume(env.client, [
    { companyId: seed.a, previewId: seed.previewA, copies: 1500 },
    { companyId: seed.b, previewId: seed.previewB, copies: 6000 },
  ]);
  const rows = await env.client<{ name: string; company_led: boolean; point_key: boolean; fk_key: boolean }[]>`
    select i.indexrelid::regclass::text as name, coalesce(a.attname = 'company_id', false) as company_led,
      coalesce(i.indisprimary and i.indnkeyatts = 1 and a.attname = 'id', false) as point_key,
      -- Spec 05, R12: 1ª coluna uuid coberta por FK composta (company_id, coluna); as linhas de um valor são de uma só empresa.
      coalesce(a.attname <> 'company_id' and a.atttypid = 'uuid'::regtype and exists (
        select 1 from pg_constraint c join pg_attribute ca on ca.attrelid = c.conrelid and ca.attname = 'company_id'
        where c.conrelid = i.indrelid and c.contype = 'f' and array_length(c.conkey, 1) = 2
          and c.conkey @> array[a.attnum, ca.attnum]::smallint[]), false) as fk_key
    from pg_index i left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    where i.indrelid = any(${FISCAL_TABLES.map((table) => `public.${table}`)}::regclass[])`;
  companyLed = new Set(rows.filter((row) => row.company_led).map((row) => row.name));
  pointKeys = new Set(rows.filter((row) => row.point_key).map((row) => row.name));
  fkKeys = new Set(rows.filter((row) => row.fk_key).map((row) => row.name));
  tableIndexes = new Set(rows.map((row) => row.name));
  app = await createHttpApp(env.db, FiscalModule);
  token = (await issueTokensAtCurrentVersion(app, seed.worldA.owner)).accessToken;
  recorder = recordAppQueries(env.db);
}, 300_000);
afterAll(async () => { recorder?.stop(); await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

async function capturedFor(planCase: PlanCase): Promise<CapturedQuery[]> {
  recorder.queries.length = 0;
  await planCase.run();
  const queries = recorder.queries.filter((item) => /^\s*select/i.test(item.query) && planCase.tables.test(item.query));
  expect(queries.length).toBeGreaterThan(0);
  return queries;
}
const isOwn = (node: string) => FISCAL_TABLES.some((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`)) || tableIndexes.has(node.match(/\(([^)]+)\)/)?.[1] ?? '');
/** R9: índice da tabela que começa por company_id e policy no Index Cond sobre o InitPlan. */
function violations(nodes: string[]): string[] {
  return nodes.flatMap((node) => {
    const index = node.match(/\(([^)]+)\)/)?.[1];
    if (index === undefined || !tableIndexes.has(index)) return [];
    // Busca pontual pela PK de uma coluna (`id`, R11 da 04) ou por uuid com FK composta (company_id, coluna) (Spec 05, R12):
    // as linhas lidas são de uma só empresa; a policy como Filter não amplia a leitura.
    if ((pointKeys.has(index) || fkKeys.has(index)) && /^Index (Only )?Scan /.test(node)) return [];
    return [
      ...(companyLed.has(index) ? [] : [`${node}: índice que não começa por company_id`]),
      ...(node.endsWith('[policy]') ? [] : [`${node}: policy fora do Index Cond sobre o InitPlan`]),
    ];
  });
}
const relationsOf = (nodes: string[]) => nodes
  .map((node) => FISCAL_TABLES.find((table) => node.includes(` ${table} `) || node.endsWith(` ${table}`)))
  .filter((table): table is (typeof FISCAL_TABLES)[number] => table !== undefined).sort();
function addedByRls(withRls: string[], withoutRls: string[]) {
  const added = [...withRls];
  for (const node of withoutRls) { const i = added.indexOf(node); if (i >= 0) added.splice(i, 1); }
  return added;
}
const stable = (plans: unknown[]) => [...plans].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
function matchSnapshot(file: string, snapshot: unknown) {
  if (process.env.RLS_PLANS_UPDATE === '1' || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  expect(snapshot).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}
const budget = (without: number) => Math.max(Math.ceil(without * 1.1), without + 16);

describe('F7 (Spec 05, R12): com volume, as policies das 14 tabelas fiscais não acrescentam varredura nem trabalho (relações e páginas lidas)', () => {
  it.each(Object.keys(CASES))('%s', async (name) => {
    const planCase = CASES[name];
    const { appClient } = roleClientsOf(env.db);
    const plans: string[][] = [];
    for (const query of await capturedFor(planCase)) {
      const context = contextOf(planCase.companies());
      const unbounded = await compareUnbounded(env.client, appClient, context, query);
      expect(addedByRls(unbounded.withRls, unbounded.withoutRls), `${name}: varredura acrescentada pela RLS`).toEqual([]);
      const plan = await comparePlans(env.client, appClient, context, query);
      expect(plan.withRls.filter((node) => node.startsWith('Seq Scan') && isOwn(node)), `${name}: Seq Scan`).toEqual([]);
      expect(violations(plan.withRls), name).toEqual([]);
      expect(relationsOf(plan.withRls), `${name}: relações com e sem RLS`).toEqual(relationsOf(plan.withoutRls));
      const buffers = await compareBuffers(env.client, appClient, context, query);
      expect(buffers.withRls, `${name}${planCase.gate ? ' (gate)' : ''}: páginas lidas com RLS (sem: ${buffers.withoutRls})`).toBeLessThanOrEqual(budget(buffers.withoutRls));
      plans.push(relationsOf(plan.withRls));
    }
    matchSnapshot(`${PLANS}${name}.json`, stable(plans));
  });
});

describe('F7 (Spec 05, R12): isenção fkKeys', () => {
  it('fkKeys contém nfse_dps_emission_group_uq e nfse_document_events_active_uq, e não nfse_documents_key_uq', () => {
    expect(fkKeys.has('nfse_dps_emission_group_uq')).toBe(true);
    expect(fkKeys.has('nfse_document_events_active_uq')).toBe(true);
    expect(fkKeys.has('nfse_documents_key_uq')).toBe(false);
  });
});

describe('F7 (Spec 05, R12): pendências da trava como gestaonf_app, plano genérico e sem enable_seqscan = off', () => {
  /** Plano do PREPARE com os literais, sem custos, tempos nem ids: o que o snapshot guarda. */
  const normalize = (lines: string[]) => lines.map((line) => line.replace(/\s*\(cost=[^)]*\)/, '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>').trim());
  async function explainPending(name: string, build: (tx: never, companyId: string) => { toSQL(): { sql: string; params: unknown[] } }) {
    return runWithContext(companyContext(seed.a), () => appDatabaseOf(env.db).db.transaction(async (tx) => {
      await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
      const { sql: text, params } = build(tx as never, seed.a).toSQL();
      await tx.execute(sql.raw(`prepare plan_${name} as ${text}`));
      const literals = params.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(', ');
      return (await tx.execute(sql.raw(`explain execute plan_${name}${params.length ? `(${literals})` : ''}`))).map((row) => String(row['QUERY PLAN']));
    }));
  }
  it.each([
    ['pending-dps', 'dps', pendingDpsQuery, 'nfse_dps_company_pending_idx'],
    ['pending-events', 'events', pendingEventQuery, 'nfse_document_events_company_pending_idx'],
  ] as const)('%s usa o índice parcial e a policy no Index Cond', async (file, name, query, index) => {
    const lines = await explainPending(name, query as never);
    const plan = lines.join('\n');
    expect(plan, `${name}: índice parcial`).toContain(index);
    expect(plan, `${name}: Seq Scan`).not.toContain('Seq Scan');
    expect(plan, `${name}: policy no Index Cond`).toMatch(/Index Cond: .*company_id = ANY \(\(InitPlan \d+\)\.col\d+\)/);
    matchSnapshot(`${PLANS}${file}.json`, normalize(lines));
  });
});

describe('F7 (Spec 05, R12, exceção): avisos de recusa por autor (my-rejections)', () => {
  it('usa *_open_notice_idx com a policy como Filter; sem Seq Scan; mesmas relações; páginas lidas dentro do orçamento', async () => {
    const { appClient } = roleClientsOf(env.db);
    const plans: string[][] = [];
    const queries = await capturedFor({ run: get(() => '/fiscal/nfse/my-rejections', 'none'), companies: () => [seed.a], tables: /\b(nfse_emission_requests|nfse_document_events)\b/ });
    for (const query of queries) {
      const context = contextOf([seed.a]);
      const plan = await comparePlans(env.client, appClient, context, query);
      expect(plan.withRls.filter((node) => node.startsWith('Seq Scan') && isOwn(node)), 'Seq Scan').toEqual([]);
      expect(relationsOf(plan.withRls), 'relações com e sem RLS').toEqual(relationsOf(plan.withoutRls));
      const buffers = await compareBuffers(env.client, appClient, context, query);
      expect(buffers.withRls, `páginas lidas com RLS (sem: ${buffers.withoutRls})`).toBeLessThanOrEqual(budget(buffers.withoutRls));
      plans.push(relationsOf(plan.withRls));
      if (/notice_closed_at" is null/.test(query.query)) {
        const nodes = plan.withRls.filter((node) => /nfse_(emission_requests|document_events)/.test(node));
        expect(nodes.some((node) => /open_notice_idx/.test(node)), `índice por autor: ${nodes.join(' | ')}`).toBe(true);
      }
    }
    matchSnapshot(`${PLANS}my-rejections.json`, stable(plans));
  });
});
