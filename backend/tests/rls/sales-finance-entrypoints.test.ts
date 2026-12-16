// backend/tests/rls/sales-finance-entrypoints.test.ts
// Spec RLS 03: T-V1 (overviews), T-V2 (relatórios), T-V5 (cancelamento fiscal) e T-V6 (numeração), como gestaonf_app.
import 'reflect-metadata';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { parseInput } from '../../src/common/validate.js';
import { contextualClient } from '../../src/database/contextual-client.js';
import { runWithContext } from '../../src/database/tenant-context.js';
import { FinanceLedgerService } from '../../src/finance/finance-ledger.service.js';
import { financeLedgerFiltersSchema, financeLedgerOverviewListSchema } from '../../src/finance/finance-ledger.schemas.js';
import { listSalesOverviewSchema } from '../../src/sales/sales.schemas.js';
import { SalesService } from '../../src/sales/sales.service.js';
import { createHttpApp, createTestDatabase, roleClientsOf } from '../helpers/crm-test-env.js';
import { cancelNote, createConfirmedSale, createWorld, emitAndAuthorize, fiscalServices, preserveFiscalEnv, saleCancellationService, sefinStub, setCompanySetting, type SefinRequest } from '../nfse-fixtures.js';
import { companyContext } from './context-kit.js';
import { expectPgError } from './pg-error.js';
import { SalesFinanceFeature, seedSalesFinance } from './sales-finance-seed.js';

let env: Awaited<ReturnType<typeof createTestDatabase>>;
let app: NestFastifyApplication;
let seed: Awaited<ReturnType<typeof seedSalesFinance>>;
let restoreEnv: () => void;
beforeAll(async () => {
  env = await createTestDatabase('rls_sf_entry');
  await env.migrate();
  seed = await seedSalesFinance(env.db);
  app = await createHttpApp(env.db, SalesFinanceFeature);
}, 120_000);
afterAll(async () => { await app?.close(); await env?.drop(); vi.unstubAllEnvs(); });
beforeEach(() => { restoreEnv = preserveFiscalEnv(); });
afterEach(() => { restoreEnv(); });

const get = (url: string, token: string, companyId?: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}`, ...(companyId ? { 'x-company-id': companyId } : {}) } });
const MARK = (company: 'A' | 'A2' | 'B') => `Empresa ${company}-MARCA`;

describe('T-V1: overviews de vendas e financeiro', () => {
  it('serviço com o contexto de A pedindo [A, B] devolve só A', async () => {
    const sales = await runWithContext(companyContext(seed.a, seed.owner), () => app.get(SalesService).overview([seed.a, seed.b], parseInput(listSalesOverviewSchema, {})));
    expect(sales.items.length).toBeGreaterThan(0);
    expect(new Set(sales.items.map((item) => item.companyId))).toEqual(new Set([seed.a]));
    const ledger = await runWithContext(companyContext(seed.a, seed.owner), () => app.get(FinanceLedgerService, { strict: false })
      .listForCompanies([seed.a, seed.b], parseInput(financeLedgerOverviewListSchema, {})));
    expect(ledger.items.length).toBeGreaterThan(0);
    expect(new Set(ledger.items.map((item) => item.companyId))).toEqual(new Set([seed.a]));
  });

  it('pela rota, o titular de A e A2 vê as duas; A e B recebe a resposta atual do guard', async () => {
    for (const path of ['/sales/overview', '/finance/overview/ledger']) {
      const both = await get(`${path}?companyIds=${seed.a},${seed.a2}`, seed.token);
      expect(both.statusCode, path).toBe(200);
      expect(new Set(both.json().items.map((item: { companyId: string }) => item.companyId))).toEqual(new Set([seed.a, seed.a2]));
      const foreign = await get(`${path}?companyIds=${seed.a},${seed.b}`, seed.token);
      expect(foreign.statusCode, path).toBe(403);
      expect(JSON.stringify(foreign.json())).not.toContain(seed.b);
    }
  });
});

describe('T-V2: relatórios (JSON, PDF e CSV)', () => {
  it('relatório, PDF e CSV de A não contêm dados de B', async () => {
    const report = await get('/reports/closed-services?from=2026-01-01&to=2026-12-31', seed.token, seed.a);
    expect(report.statusCode).toBe(200);
    expect(report.payload).not.toContain(MARK('B'));
    const pdf = await get('/reports/closed-services/pdf?from=2026-01-01&to=2026-12-31', seed.token, seed.a);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    // CSV de clientes, onde a marca de cada empresa está no nome do cliente.
    const csv = await get('/reports/customers.csv', seed.token, seed.a);
    expect(csv.statusCode).toBe(200);
    expect(csv.payload).toContain(MARK('A'));
    expect(csv.payload).not.toContain(MARK('B'));
  });

  it('consolidado de A e A2: o CSV contém as duas e nenhum dado de B', async () => {
    const overview = await get(`/reports/overview/customers?companyIds=${seed.a},${seed.a2}`, seed.token);
    expect(overview.statusCode).toBe(200);
    const { scopeVersion } = overview.json();
    const csv = await get(`/reports/overview/customers/csv?companyIds=${seed.a},${seed.a2}&scopeVersion=${scopeVersion}`, seed.token);
    expect(csv.statusCode).toBe(200);
    expect(csv.payload).toContain(MARK('A'));
    expect(csv.payload).toContain(MARK('A2'));
    expect(csv.payload).not.toContain(MARK('B'));
  });

  it('o titular de B pedindo a empresa A mantém a negação atual', async () => {
    const denied = await get('/reports/closed-services?from=2026-01-01&to=2026-12-31', seed.tokenB, seed.a);
    expect(denied.statusCode).toBe(403);
    expect(denied.payload).not.toContain(MARK('A'));
  });
});

describe('T-V5: cancelamento fiscal da venda só no contexto da empresa do evento', () => {
  it('apply(B, evento de B) no contexto job de A não altera B; no de B aplica o efeito', async () => {
    const world = await createWorld(env.db);
    await setCompanySetting(env.db, world.company, { cancelSaleOnNfseCancel: true });
    const sale = await createConfirmedSale(env.db, world);
    const calls: SefinRequest[] = [];
    const services = fiscalServices(env.db, world, sefinStub(calls));
    const { document } = await emitAndAuthorize(services, world, sale.id);
    const event = await cancelNote(services, world, document!.id, true);
    const service = saleCancellationService(env.db);
    const saleOf = async () => (await env.db.select().from(s.sales).where(eq(s.sales.id, sale.id)))[0];
    const eventOf = async () => (await env.db.select().from(s.nfseDocumentEvents).where(eq(s.nfseDocumentEvents.id, event.id)))[0];

    // Spec RLS 05 (R14, esclarecimento): o evento de B é invisível no job de A; apply cai em nfse_sale_auto_cancel_ignored e não toca B (antes, o erro vinha do RLS de sales).
    await expect(runWithContext({ kind: 'job', userId: null, companyIds: [seed.a] }, () => service.apply(world.company, event.id))).resolves.toBe('DONE');
    expect((await saleOf()).status).toBe('CONFIRMED');
    expect((await eventOf()).saleEffect).toBeNull();

    await runWithContext({ kind: 'job', userId: null, companyIds: [world.company] }, () => service.apply(world.company, event.id));
    expect((await saleOf()).status).toBe('CANCELED');
    expect((await eventOf()).saleEffect).toBe('SALE_CANCELED');
  });
});

describe('T-V6: numeração por empresa', () => {
  it('o código de B não colide em A; repetir o código de A dá 23505', async () => {
    // Um código de B que A ainda não tem: a PK (company_id, order_code) faz a colisão ser por empresa.
    const [codeB] = await env.client`select order_code from sale_order_codes where company_id = ${seed.b}
      and order_code not in (select order_code from sale_order_codes where company_id = ${seed.a}) limit 1`;
    const [codeA] = await env.client`select order_code from sale_order_codes where company_id = ${seed.a} limit 1`;
    const appClient = contextualClient(roleClientsOf(env.db).appClient);
    await runWithContext(companyContext(seed.a, seed.owner), async () => {
      const insert = (code: string) => appClient.unsafe('insert into sale_order_codes (company_id, order_code, sale_id) values ($1, $2, gen_random_uuid())', [seed.a, code]);
      await insert(codeB.order_code);
      await expectPgError(insert(codeA.order_code), '23505');
    });
  });
});

describe('T-V10: ledger consolidado calcula o hoje de cada empresa pelo fuso (R11b)', () => {
  it('companyToday, isOverdue e overdueAmount seguem o fuso de A (São Paulo) e de A2 (Kiritimati)', async () => {
    await env.client`update companies set timezone = 'Pacific/Kiritimati' where id = ${seed.a2}`;
    const zones = new Map([[seed.a, 'America/Sao_Paulo'], [seed.a2, 'Pacific/Kiritimati']]);
    const today = (zone: string, offsetDays = 0) => {
      const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
    };
    const ledger = app.get(FinanceLedgerService, { strict: false });
    const context = { kind: 'user' as const, userId: seed.owner, companyIds: [seed.a, seed.a2] };
    const read = () => runWithContext(context, async () => ({
      list: await ledger.listForCompanies([seed.a, seed.a2], parseInput(financeLedgerOverviewListSchema, { limit: 100 })),
      summary: await ledger.summaryForCompanies([seed.a, seed.a2], parseInput(financeLedgerFiltersSchema, {})),
    }));
    const before = await read();

    // Por empresa, um lançamento manual com parcela vencida ontem e outro com parcela vencendo hoje, no fuso dela.
    const created: { company: string; day: 'yesterday' | 'today'; installmentId: string }[] = [];
    for (const [company, zone] of zones) {
      const customerId = company === seed.a ? seed.saleA.customerId : seed.saleA2.customerId;
      for (const [day, offset] of [['yesterday', -1], ['today', 0]] as const) {
        const response = await app.inject({
          method: 'POST', url: '/finance/manual-entries', payload: { customerId, type: 'REVENUE', totalAmount: '50.00', installmentCount: 1, postedOn: today(zone), firstDueOn: today(zone, offset) },
          headers: { authorization: `Bearer ${seed.token}`, 'x-company-id': company, 'idempotency-key': crypto.randomUUID() },
        });
        expect(response.statusCode, `${company} ${day}`).toBeLessThan(300);
        created.push({ company, day, installmentId: response.json().installmentIds[0] });
      }
    }

    const after = await read();
    for (const item of after.list.items) {
      const zone = zones.get(item.companyId ?? '');
      expect(zone, `empresa ${item.companyId}`).toBeDefined();
      expect(item.companyToday, `companyToday de ${item.companyId}`).toBe(today(zone!));
    }
    const installments = after.list.items.flatMap((item) => (item.kind === 'MANUAL' ? item.installments : []));
    for (const { company, day, installmentId } of created) {
      const found = installments.find((installment) => installment.installmentId === installmentId);
      expect(found, `${company} ${day}`).toBeDefined();
      expect(found!.isOverdue, `${company} ${day}`).toBe(day === 'yesterday');
    }
    // As duas parcelas de ontem (R$ 50,00 cada) entram no vencido; as de hoje, não.
    const overdue = (summary: typeof after.summary) => Math.round(Number(summary.revenue.overdueAmount) * 100);
    expect(overdue(after.summary) - overdue(before.summary)).toBe(10_000);
    expect(Math.round(Number(after.summary.revenue.remainingAmount) * 100) - Math.round(Number(before.summary.revenue.remainingAmount) * 100)).toBe(20_000);
  });
});
