// backend/tests/rls/rls-plans.test.ts
import 'reflect-metadata';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '../../src/auth/auth.module.js';
import { CrmModule } from '../../src/crm/crm.module.js';
import { CustomersModule } from '../../src/customers/customers.module.js';
import { DatabaseService } from '../../src/database/database.module.js';
import { runWithContext, type TenantContext } from '../../src/database/tenant-context.js';
import { FinanceModule } from '../../src/finance/finance.module.js';
import { ReportsModule } from '../../src/reports/reports.module.js';
import { SalesModule } from '../../src/sales/sales.module.js';
import { ServicesModule } from '../../src/services/services.module.js';
import type { SupportActionsService } from '../../src/support/support-actions.service.js';
import { customerDraftTool } from '../../src/support/tools/customer-draft.tool.js';
import type { ToolContext } from '../../src/support/tools/tool-types.js';
import { createHttpApp, createTestDatabase, recordAppQueries, roleClientsOf } from '../helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { comparePlans, planAsApp, planShape, type CapturedQuery } from './plan-capture.js';
import { seedPilot, seedSiblingCompany } from './pilot-seed.js';

@Module({ imports: [AuthModule, CustomersModule, ServicesModule, ReportsModule, CrmModule, SalesModule, FinanceModule] })
class HotPathsFeature {}

const PLANS = fileURLToPath(new URL('./plans/', import.meta.url));
const PILOT_TABLES = /\b(customers|services|service_municipal_tax_codes)\b/;
let companyLed: Set<string>;
let pilotIndexes: Set<string>;
let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let recorder: ReturnType<typeof recordAppQueries>;
let a: string, a2: string, owner: string, token: string;

/** Uma consulta: como dispará-la, as empresas do contexto, as tabelas que interessam e o índice exigido (R26). */
/** `estimateFlip`: troca de plano por subestimativa, conhecida e aceita (Spec 00, R26 e §10); o `index` vale para o plano sem RLS. */
type PlanCase = { run: () => Promise<unknown>; companies: () => string[]; tables: RegExp; index?: string; estimateFlip?: string };
/** `{A}` e `{A2}` na URL viram os IDs do seed; rotas de uma empresa recebem `x-company-id` de A, as `/overview` não. */
const get = (path: string, scope: 'company' | 'overview') => async () => {
  const url = path.replace('{A}', a).replace('{A2}', a2);
  const headers = { authorization: `Bearer ${token}`, ...(scope === 'company' ? { 'x-company-id': a } : {}) };
  const res = await app.inject({ method: 'GET', url, headers });
  if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.payload.slice(0, 300)}`);
};
const taxIdLookup = async () => {
  const actions = { prepare: async () => ({ type: 'probe' }) } as unknown as SupportActionsService;
  const ctx = { companyId: a, userId: owner, conversationId: randomUUID(), messageId: randomUUID() } as unknown as ToolContext;
  await runWithContext(contextOf([a]), () => customerDraftTool(actions, app.get(DatabaseService))
    .run(ctx, { name: 'X', tradeName: null, taxId: '11222333000181', email: null, phone: null, cityName: null, stateCode: null, notes: null }));
};
const contextOf = (companies: string[]): TenantContext => ({ kind: 'user', userId: owner, companyIds: companies });

const PILOT: Record<string, PlanCase> = {
  'customers-by-name': { run: get('/customers?search=Cliente', 'company'), companies: () => [a], tables: PILOT_TABLES, index: 'customers_company_name_id_idx',
    estimateFlip: 'policy e filtro da aplicação em company_id multiplicam a seletividade; a listagem ordenada vira bitmap + sort' },
  'customers-by-tax-id': { run: taxIdLookup, companies: () => [a], tables: PILOT_TABLES, index: 'customers_company_tax_id_uq' },
  'services-by-status-name': { run: get('/services?status=ACTIVE', 'company'), companies: () => [a], tables: PILOT_TABLES, index: 'services_company_status_name_id_idx' },
  'customers-overview': { run: get('/customers/overview?companyIds={A},{A2}', 'overview'), companies: () => [a, a2], tables: PILOT_TABLES },
  'services-overview': { run: get('/services/overview?companyIds={A},{A2}', 'overview'), companies: () => [a, a2], tables: PILOT_TABLES },
  'customers-csv': { run: get('/reports/customers.csv', 'company'), companies: () => [a], tables: PILOT_TABLES },
};
/** Referência anterior ao RLS (R26): as Specs 03 e 04 comparam com estes snapshots ao ligar as tabelas delas. */
const REFERENCE: Record<string, PlanCase> = {
  'crm-overview-opportunities': { run: get('/crm/overview/opportunities?companyIds={A},{A2}', 'overview'), companies: () => [a, a2], tables: /\bcrm_opportunities\b/ },
  'sales-list': { run: get('/sales', 'company'), companies: () => [a], tables: /\bsales\b/ },
  'finance-overview-ledger': { run: get('/finance/overview/ledger?companyIds={A},{A2}', 'overview'), companies: () => [a, a2], tables: /\b(sales|sale_installments|finance_manual_entries)\b/ },
  'sales-report': { run: get('/reports/closed-services?from=2026-01-01&to=2026-12-31', 'company'), companies: () => [a], tables: /\b(sales|report_rows)\b/ },
};

/**
 * Volume do F7 (R26): ~11 mil linhas em customers e services, 44 empresas, e ANALYZE. Com 3 linhas os índices empatam em
 * custo e o planner escolhe pela ordem de criação. Abaixo de 30 mil linhas o ANALYZE lê a tabela inteira: planos estáveis.
 */
async function seedPlanVolume(client: Sql, pilot: Awaited<ReturnType<typeof seedPilot>>, a2: string) {
  await client`insert into companies (account_id, trade_name) select ${pilot.b.accountId}, 'Fundo ' || g from generate_series(1, 40) g`;
  await client`insert into customers (company_id, kind, tax_id, name, status)
    select c.id, 'PJ', lpad(g::text, 14, '0'), 'Cliente ' || md5(c.id::text || g), case when g % 10 = 0 then 'INACTIVE' else 'ACTIVE' end
    from companies c, generate_series(1, 200) g where c.trade_name like 'Fundo %'`;
  for (const [companyId, rows] of [[pilot.a.companyId, 1500], [a2, 1000], [pilot.b.companyId, 500]] as const) {
    await client`insert into customers (company_id, kind, tax_id, name, status)
      select ${companyId}, 'PJ', lpad((1000000 + g)::text, 14, '0'), 'Cliente ' || md5(${companyId} || g), case when g % 10 = 0 then 'INACTIVE' else 'ACTIVE' end
      from generate_series(1, ${rows}) g`;
  }
  await client`insert into services (company_id, name, status) select company_id, 'Serviço ' || md5(id::text), status from customers`;
  // VACUUM, além do ANALYZE: o mapa de visibilidade fixo evita que o autovacuum troque Bitmap Heap Scan por Index Only Scan entre execuções.
  await client`vacuum analyze customers`; await client`vacuum analyze services`; await client`vacuum analyze service_municipal_tax_codes`;
}

/** Índices das tabelas do piloto lidos do catálogo (R26): a conferência não depende da convenção de nome. */
async function reloadPilotIndexes() {
  const rows = await env.client<{ name: string; company_led: boolean }[]>`
    select i.indexrelid::regclass::text as name, coalesce(a.attname = 'company_id', false) as company_led
    from pg_index i left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    where i.indrelid = any(array['customers', 'services', 'service_municipal_tax_codes']::regclass[])`;
  companyLed = new Set(rows.filter((row) => row.company_led).map((row) => row.name));
  pilotIndexes = new Set(rows.map((row) => row.name));
}

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  env = await createTestDatabase('rls_plans');
  await env.migrate();
  const pilot = await seedPilot(env.db);
  a = pilot.a.companyId; owner = pilot.a.ownerId;
  a2 = await seedSiblingCompany(env.db, pilot.a);
  await seedPlanVolume(env.client, pilot, a2);
  await reloadPilotIndexes();
  app = await createHttpApp(env.db, HotPathsFeature);
  recorder = recordAppQueries(env.db);
  token = (await issueTokensAtCurrentVersion(app, owner)).accessToken;
});
afterAll(async () => { recorder?.stop(); await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });

/** A igualdade da 00 é do piloto; os nós das 5 tabelas da Spec 01 têm o F7 próprio (links-plans.test.ts). */
const pilotNodes = (nodes: string[]) => nodes.filter((node) => PILOT_TABLES.test(node) || pilotIndexes.has(node.match(/\(([^)]+)\)/)?.[1] ?? ''));

/** R26: todo acesso às tabelas do piloto usa índice que começa por company_id, com a policy como Index Cond (R9). */
function pilotViolations(nodes: string[]): string[] {
  return nodes.flatMap((node) => {
    const index = node.match(/\(([^)]+)\)/)?.[1];
    if (index === undefined || !pilotIndexes.has(index)) return [];
    return [
      ...(companyLed.has(index) ? [] : [`${node}: índice que não começa por company_id`]),
      ...(node.endsWith('[policy]') ? [] : [`${node}: policy fora do Index Cond sobre o InitPlan`]),
    ];
  });
}

/** Executa o caso e devolve as consultas que tocam as tabelas dele. */
async function capturedFor(planCase: PlanCase): Promise<CapturedQuery[]> {
  recorder.queries.length = 0;
  await planCase.run();
  const queries = recorder.queries.filter((item) => planCase.tables.test(item.query));
  expect(queries.length).toBeGreaterThan(0);
  return queries;
}

/** Consultas que o handler dispara em paralelo chegam em ordem variável: o snapshot é ordenado para ser estável entre execuções. */
const stable = (plans: unknown[]) => [...plans].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));

function matchSnapshot(file: string, snapshot: unknown) {
  if (process.env.RLS_PLANS_UPDATE === '1' || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  expect(snapshot).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

describe('F7: o RLS do piloto mantém o acesso por company_id (R26)', () => {
  it.each(Object.keys(PILOT))('%s', async (name) => {
    const planCase = PILOT[name];
    const plans = [];
    for (const query of await capturedFor(planCase)) {
      plans.push(await comparePlans(env.client, roleClientsOf(env.db).appClient, contextOf(planCase.companies()), query));
    }
    for (const plan of plans) {
      expect(plan.withRls.some((node) => node.startsWith('Seq Scan'))).toBe(false);
      expect(pilotViolations(plan.withRls)).toEqual([]);
      if (!planCase.estimateFlip) expect(planShape(pilotNodes(plan.withRls))).toEqual(planShape(pilotNodes(plan.withoutRls)));
    }
    if (planCase.index) expect(plans.flatMap((plan) => (planCase.estimateFlip ? plan.withoutRls : plan.withRls)).join('\n')).toContain(planCase.index);
    matchSnapshot(`${PLANS}${name}.json`, stable(plans.map((plan) => plan.withRls)));
  });
});

describe('F7: referência anterior ao RLS das próximas Specs', () => {
  it.each(Object.keys(REFERENCE))('%s', async (name) => {
    const planCase = REFERENCE[name];
    const plans = [];
    for (const query of await capturedFor(planCase)) plans.push(await planAsApp(roleClientsOf(env.db).appClient, contextOf(planCase.companies()), query));
    matchSnapshot(`${PLANS}reference/${name}.json`, stable(plans));
  });
});

describe('F7: a conferência não depende do nome do índice', () => {
  it('índice fora da convenção de nome (idx_created_only) faz o F7 falhar', async () => {
    await env.client`create index idx_created_only on customers (created_at, id)`;
    try {
      await reloadPilotIndexes();
      const query = { query: 'select id, name from customers order by created_at, id limit 50', parameters: [] };
      const withRls = await planAsApp(roleClientsOf(env.db).appClient, contextOf([a]), query);
      expect(withRls.join('\n')).toContain('(idx_created_only)');
      expect(pilotViolations(withRls)).not.toEqual([]);
    } finally {
      await env.client`drop index idx_created_only`;
      await reloadPilotIndexes();
    }
  });
});
