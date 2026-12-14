// backend/tests/rls/sales-finance-seed.ts
// Spec RLS 03, Tarefa 6: matriz A, A2 (mesmo titular) e B nas 14 tabelas, gravada pelos caminhos do produto (HTTP como gestaonf_app),
// mais o volume do F7. Só clientes, serviços e arquivos entram pelo administrador (sem RLS).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Sql, TransactionSql } from 'postgres';
import { expect, vi } from 'vitest';
import * as s from '@gestaonf/database/schema';
import { AuthModule } from '../../src/auth/auth.module.js';
import { CompaniesModule } from '../../src/companies/companies.module.js';
import { FilesModule } from '../../src/files/files.module.js';
import { FinanceModule } from '../../src/finance/finance.module.js';
import { ReportsModule } from '../../src/reports/reports.module.js';
import { SalesModule } from '../../src/sales/sales.module.js';
import { createHttpApp, type TestDb } from '../helpers/crm-test-env.js';
import { AUTH_TEST_SECRET, issueTokensAtCurrentVersion } from '../helpers/auth-test-kit.js';
import { seedPilot, seedSiblingCompany } from './pilot-seed.js';

@Module({ imports: [AuthModule, SalesModule, FinanceModule, ReportsModule, FilesModule, CompaniesModule] })
export class SalesFinanceFeature {}

export const SALES_FINANCE_TABLES = ['stored_files', 'sale_order_codes', 'sales', 'sale_items', 'sale_installments', 'receivables',
  'receivable_movements', 'finance_manual_entries', 'finance_manual_installments', 'finance_manual_movements', 'finance_manual_commands',
  'sale_status_history', 'sale_reference_history', 'company_settings'] as const;

type Flow = { companyId: string; saleId: string; entryId: string; customerId: string; customerName: string };

/** Fluxos de produto de uma empresa, por HTTP com o token do titular: venda confirmada com 2 parcelas, recebimento, lançamento manual com baixa, referência e configurações. */
async function flows(app: NestFastifyApplication, db: TestDb, token: string, userId: string, companyId: string, tradeName: string): Promise<Flow> {
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown, idempotent = false) => {
    const response = await app.inject({
      method, url, payload: payload as object | undefined,
      headers: { authorization: `Bearer ${token}`, 'x-company-id': companyId, ...(idempotent ? { 'idempotency-key': randomUUID() } : {}) },
    });
    if (response.statusCode >= 300) throw new Error(`${method} ${url}: ${response.statusCode} ${response.payload.slice(0, 300)}`);
    return response.json() as Record<string, any>;
  };
  // Cliente com a marca do T-V2 e serviço, direto pelo administrador (como seedPilot).
  const customerName = `Cliente ${tradeName}-MARCA`;
  const [customer] = await db.insert(s.customers).values({ companyId, name: customerName }).returning();
  const [service] = await db.insert(s.services).values({ companyId, name: `Serviço ${tradeName}` }).returning();
  const body = (workOrderNumber: string) => ({
    customerId: customer.id, soldOn: '2026-01-10', workOrderNumber,
    items: [{ serviceId: service.id, quantity: '1.0000', unitPrice: '200.00', discountAmount: '0.00' }],
    installments: [{ paymentMethod: 'PIX', amount: '100.00', dueOn: '2026-02-10' }, { paymentMethod: 'PIX', amount: '100.00', dueOn: '2026-03-10' }],
  });
  const draft = await call('POST', '/sales', body('OS-1'), true);
  // Alterar a referência grava sale_reference_history.
  const edited = await call('PATCH', `/sales/${draft.id}`, { ...body('OS-2'), expectedVersion: draft.version });
  await call('POST', `/sales/${draft.id}/confirm`, { expectedVersion: edited.version, initialReceipts: [] });
  const sale = await call('GET', `/sales/${draft.id}`);
  await call('POST', `/sales/${draft.id}/installments/${sale.installments[0].id}/receipts`, { amount: '100.00', paymentMethod: 'PIX', receivedOn: '2026-02-10' }, true);
  // Lançamento manual com uma parcela e a baixa (movimento e comando).
  const entry = await call('POST', '/finance/manual-entries', { customerId: customer.id, type: 'REVENUE', totalAmount: '100.00', installmentCount: 1, postedOn: '2026-01-05', firstDueOn: '2026-02-05' }, true);
  await call('POST', `/finance/manual-installments/${entry.installmentIds[0]}/settlements`, { effectiveOn: '2026-02-05' }, true);
  await call('PATCH', '/company-settings', { expectedVersion: 1, crmStatusAutomation: false });
  // Arquivos: um anexado à venda e um sem venda (o envio real passa pelo R2, que o teste não tem).
  for (const saleId of [draft.id, null]) {
    const id = randomUUID();
    await db.insert(s.storedFiles).values({
      id, companyId, createdByUserId: userId, saleId, requestKey: randomUUID(), requestHash: 'a'.repeat(64),
      fileName: 'x.pdf', mimeType: 'application/pdf', expectedBytes: 10, sizeBytes: 10, sha256: 'b'.repeat(64), pageCount: 1, bucket: 'bucket-teste', status: 'READY',
      stagingKey: `uploads/${id}`, objectKey: `files/${id}/original.pdf`, expiresAt: new Date(Date.now() + 3_600_000), readyAt: new Date(),
      unattachedExpiresAt: saleId ? null : new Date(Date.now() + 86_400_000),
    });
  }
  return { companyId, saleId: draft.id, entryId: entry.entryId, customerId: customer.id, customerName };
}

/** A e A2 (mesmo titular, `owner`) e B (outra contratação, `ownerB`), cada uma com os dados das 14 tabelas. */
export async function seedSalesFinance(db: TestDb) {
  vi.stubEnv('JWT_SECRET', AUTH_TEST_SECRET);
  const pilot = await seedPilot(db);
  const a2 = await seedSiblingCompany(db, pilot.a);
  const app = await createHttpApp(db, SalesFinanceFeature);
  try {
    const owner = pilot.a.ownerId, ownerB = pilot.b.ownerId;
    const token = (await issueTokensAtCurrentVersion(app, owner)).accessToken;
    const tokenB = (await issueTokensAtCurrentVersion(app, ownerB)).accessToken;
    const saleA = await flows(app, db, token, owner, pilot.a.companyId, 'Empresa A');
    const saleA2 = await flows(app, db, token, owner, a2, 'Empresa A2');
    const saleB = await flows(app, db, tokenB, ownerB, pilot.b.companyId, 'Empresa B');
    return { a: pilot.a.companyId, a2, b: pilot.b.companyId, owner, ownerB, saleA, saleA2, saleB, entryA: saleA.entryId, entryB: saleB.entryId, token, tokenB };
  } finally {
    await app.close();
  }
}

/** O kit exige linhas de A e de B em cada tabela (policy-kit, pré-condição do caso 1 e do caso 5). */
export async function assertSeedCoverage(client: Sql, companies: string[]) {
  for (const table of SALES_FINANCE_TABLES) {
    const rows = await client.unsafe(`select company_id::text as id, count(*)::int as n from public."${table}" where company_id = any($1::uuid[]) group by 1`, [companies]);
    expect(rows.map((row) => row.id).sort(), table).toEqual([...companies].sort());
  }
}

/**
 * Spec 03, R11: ~8,5 mil vendas (A 1500, A2 1000, B 6000) com filhos, ~8,5 mil lançamentos manuais e arquivos, e VACUUM ANALYZE.
 * FKs desligadas só no seed (superusuário local); os IDs dos filhos são md5(nova venda || id antigo), o que preserva as FKs por construção.
 */
export async function seedSalesFinanceVolume(client: Sql, plan: { companyId: string; saleId: string; entryId: string; copies: number }[]) {
  await client.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const { companyId, saleId, entryId, copies } of plan) {
      await tx`create temp table vol on commit drop as
        select gen_random_uuid() as id, c.code from (
          select lpad(x::text, 5, '0') as code from generate_series(10000, 99999) x
          where not exists (select 1 from sale_order_codes o where o.company_id = ${companyId} and o.order_code = lpad(x::text, 5, '0'))
          order by x limit ${copies}) c`;
      const remap = (col: string) => `md5(v.id::text || r.${col}::text)::uuid`;
      await cloneRows(tx, 'sales', `vol v join sales r on r.id = '${saleId}'`, { id: 'v.id', order_code: 'v.code', idempotency_key: 'v.id' });
      await cloneRows(tx, 'sale_order_codes', `vol v join sale_order_codes r on r.company_id = '${companyId}' and r.sale_id = '${saleId}'`, { sale_id: 'v.id', order_code: 'v.code' });
      for (const table of ['sale_items', 'sale_installments', 'sale_status_history', 'sale_reference_history']) {
        await cloneRows(tx, table, `vol v join ${table} r on r.sale_id = '${saleId}'`, { id: remap('id'), sale_id: 'v.id' });
      }
      await cloneRows(tx, 'receivables', `vol v join receivables r on r.sale_id = '${saleId}'`,
        { id: remap('id'), sale_id: 'v.id', sale_installment_id: remap('sale_installment_id') });
      await cloneRows(tx, 'receivable_movements', `vol v join receivable_movements r on r.receivable_id in (select id from receivables where sale_id = '${saleId}')`,
        { id: remap('id'), receivable_id: remap('receivable_id'), idempotency_key: `case when r.idempotency_key is null then null else ${remap('idempotency_key')} end`, reverses_movement_id: `case when r.reverses_movement_id is null then null else ${remap('reverses_movement_id')} end` });
      await cloneRows(tx, 'finance_manual_entries', `vol v join finance_manual_entries r on r.id = '${entryId}'`, { id: remap('id') });
      await cloneRows(tx, 'finance_manual_installments', `vol v join finance_manual_installments r on r.entry_id = '${entryId}'`, { id: remap('id'), entry_id: remap('entry_id') });
      await cloneRows(tx, 'finance_manual_movements', `vol v join finance_manual_movements r on r.installment_id in (select id from finance_manual_installments where entry_id = '${entryId}')`,
        { id: remap('id'), installment_id: remap('installment_id'), reverses_movement_id: `case when r.reverses_movement_id is null then null else ${remap('reverses_movement_id')} end` });
      await cloneRows(tx, 'stored_files', `vol v join stored_files r on r.company_id = '${companyId}' and r.sale_id = '${saleId}'`,
        { id: 'v.id', sale_id: 'v.id', staging_key: `'uploads/vol/' || v.id`, object_key: `'files/vol/' || v.id`, request_key: 'v.id::text' });
      await tx`drop table vol`;
    }
  });
  for (const table of SALES_FINANCE_TABLES) await client.unsafe(`vacuum analyze public."${table}"`);
}

/** Insere em `table` uma linha por linha de `from`, com as colunas de `overrides` trocadas por expressões SQL (r = linha-modelo, v = vol). */
async function cloneRows(tx: TransactionSql, table: string, from: string, overrides: Record<string, string>) {
  const columns = (await tx<{ name: string }[]>`select attname as name from pg_attribute where attrelid = ${`public.${table}`}::regclass
    and attnum > 0 and not attisdropped and attgenerated = '' and attidentity = '' order by attnum`).map((row) => row.name);
  const values = columns.map((column) => overrides[column] ?? `r."${column}"`);
  await tx.unsafe(`insert into public."${table}" (${columns.map((c) => `"${c}"`).join(', ')}) select ${values.join(', ')} from ${from}`);
}
