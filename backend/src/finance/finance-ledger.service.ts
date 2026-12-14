import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../database/database.module.js';
import { amount, cents } from '../sales/sales-money.js';
import {
  financeLedgerCursorSchema, financeLedgerOverviewCursorSchema, type FinanceLedgerFilters, type FinanceLedgerListInput,
} from './finance-ledger.schemas.js';
import { financeManualLiveSettlement } from './finance-manual-movements.js';
import { financeSaleBalanceRows } from './finance-sale-balances.js';

type Direction = 'REVENUE' | 'EXPENSE';
type LedgerRow = {
  company_id: string;
  company_today: string;
  group_id: string;
  cursor_at: string;
  posted_on: string;
  customer_id: string;
  customer_name: string;
  total_amount: string;
  installment_id: string;
  number: number;
  original_amount: string;
  paid_amount: string;
  remaining_amount: string;
  matches_filter: boolean;
  is_overdue: boolean;
} & ({
  kind: 'SALE';
  type: 'REVENUE';
  due_on: string | null;
  version: number;
  order_code: string;
  work_order_number: string | null;
  receivable_id: string;
  paycode: string;
  payment_method: string;
  initial_received_on: string | null;
} | {
  kind: 'MANUAL';
  type: Direction;
  due_on: string;
  installment_count: number;
  live_movement_id: string | null;
  live_on: string | null;
});

type Summary = {
  paymentCount: number;
  originalAmount: string;
  paidAmount: string;
  remainingAmount: string;
  overdueAmount: string;
};

const emptySummary: Summary = {
  paymentCount: 0, originalAmount: '0.00', paidAmount: '0.00', remainingAmount: '0.00', overdueAmount: '0.00',
};

function projection(companyIds: readonly string[]): SQL {
  return sql`
    SELECT s.company_id, 'SALE'::text AS kind, 'REVENUE'::text AS type, s.id AS group_id,
      s.confirmed_at AS entered_at, s.sold_on AS posted_on, s.customer_id, s.customer_name_snapshot AS customer_name,
      s.total_amount, s.version, s.order_code, s.work_order_number, NULL::integer AS installment_count,
      b.installment_id, b.number, b.original_amount, b.paid_amount, b.remaining_amount, b.due_on,
      b.receivable_id, b.paycode, b.payment_method, b.initial_received_on,
      NULL::uuid AS live_movement_id, NULL::date AS live_on
    FROM (${financeSaleBalanceRows(companyIds)}) b
    JOIN sales s ON s.company_id = b.company_id AND s.id = b.sale_id
    UNION ALL
    SELECT e.company_id, 'MANUAL'::text, e.type::text, e.id, e.created_at, e.posted_on, e.customer_id, e.customer_name_snapshot,
      e.total_amount, NULL::integer, NULL::text, NULL::text, e.installment_count,
      p.id, p.number, p.amount, COALESCE(live.amount, 0.00), p.amount - COALESCE(live.amount, 0.00), p.due_on,
      NULL::uuid, NULL::text, NULL::text, NULL::date, live.id, live.effective_on
    FROM finance_manual_installments p
    JOIN finance_manual_entries e ON e.company_id = p.company_id AND e.id = p.entry_id
    LEFT JOIN LATERAL (
      SELECT id, amount, effective_on
      FROM finance_manual_movements
      WHERE company_id = p.company_id AND installment_id = p.id AND ${financeManualLiveSettlement()}
      LIMIT 1
    ) live ON TRUE
    WHERE p.company_id IN (${sql.join(companyIds.map(id => sql`${id}::uuid`), sql`, `)})
  `;
}

function period(column: SQL, filters: FinanceLedgerFilters): SQL {
  return sql`
    ${filters.dateFrom ? sql`AND ${column} >= ${filters.dateFrom}::date` : sql``}
    ${filters.dateTo ? sql`AND ${column} <= ${filters.dateTo}::date` : sql``}
  `;
}

function conditions(filters: FinanceLedgerFilters, overdue: SQL): SQL {
  const terms: SQL[] = [];
  if (filters.type !== 'ALL') terms.push(sql`p.type = ${filters.type}`);
  if (filters.customerId) terms.push(sql`p.customer_id = ${filters.customerId}::uuid`);
  if (filters.search) terms.push(sql`position(lower(${filters.search}) in lower(p.customer_name)) > 0`);
  if (filters.orderCode || filters.paycode || filters.workOrderNumber || filters.paymentMethod) terms.push(sql`p.kind = 'SALE'`);
  if (filters.orderCode) terms.push(sql`p.order_code = ${filters.orderCode}`);
  if (filters.paycode) terms.push(sql`p.paycode = ${filters.paycode}`);
  if (filters.workOrderNumber) terms.push(sql`position(lower(${filters.workOrderNumber}) in lower(coalesce(p.work_order_number, ''))) > 0`);
  if (filters.paymentMethod) terms.push(sql`p.payment_method = ${filters.paymentMethod}`);
  if (filters.settlement === 'PENDING') terms.push(sql`p.remaining_amount > 0`);
  if (filters.settlement === 'PAID') terms.push(sql`p.remaining_amount = 0`);
  if (filters.overdue === 'ONLY') terms.push(overdue);
  if (filters.overdue === 'EXCLUDE') terms.push(sql`NOT (${overdue})`);
  if (filters.dateBasis === 'DUE') {
    terms.push(sql`p.due_on IS NOT NULL ${period(sql`p.due_on`, filters)}`);
  } else if (filters.dateBasis === 'RECEIPT') {
    terms.push(sql`
      (p.kind = 'MANUAL' AND p.live_on IS NOT NULL ${period(sql`p.live_on`, filters)})
      OR (p.kind = 'SALE' AND EXISTS (
        SELECT 1 FROM receivable_movements receipt
        WHERE receipt.company_id = p.company_id AND receipt.receivable_id = p.receivable_id AND receipt.kind = 'RECEIPT'
          ${period(sql`receipt.effective_on`, filters)}
          AND NOT EXISTS (
            SELECT 1 FROM receivable_movements reversal
            WHERE reversal.company_id = receipt.company_id AND reversal.receivable_id = receipt.receivable_id
              AND reversal.reverses_movement_id = receipt.id
          )
      ))
    `);
  } else if (filters.dateFrom || filters.dateTo) {
    terms.push(sql`p.posted_on IS NOT NULL ${period(sql`p.posted_on`, filters)}`);
  }
  return terms.length ? sql.join(terms.map((term) => sql`(${term})`), sql` AND `) : sql`TRUE`;
}

function candidates(companyIds: readonly string[], filters: FinanceLedgerFilters, now: Date): SQL {
  // Spec RLS 03, R11b: o "hoje" de cada empresa sai de um CTE materializado com só as empresas pedidas, lido uma vez. Com a policy
  // de companies (InitPlan sem estimativa), o join direto por linha virava uma busca em companies por linha do ledger (+36% de páginas).
  const today = sql`company.today`;
  const overdue = sql`p.remaining_amount > 0 AND p.due_on IS NOT NULL AND p.due_on < ${today}`;
  return sql`WITH company_day AS MATERIALIZED (
      SELECT id, (${now.toISOString()}::timestamptz AT TIME ZONE COALESCE(timezone, 'America/Sao_Paulo'))::date AS today
      FROM companies WHERE id IN (${sql.join(companyIds.map(id => sql`${id}::uuid`), sql`, `)})
    ),
    projection AS (${projection(companyIds)}),
    candidates AS (
      SELECT p.*, to_char(${today}, 'YYYY-MM-DD') AS company_today, (${overdue}) AS is_overdue, COALESCE((${conditions(filters, overdue)}), FALSE) AS matches_filter
      FROM projection p JOIN company_day company ON company.id = p.company_id
    )`;
}

function decodeCursor(cursor: string, hash: string, overview: boolean) {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) throw new Error('Codificação de cursor inválida');
    const record = (overview ? financeLedgerOverviewCursorSchema : financeLedgerCursorSchema).parse(JSON.parse(bytes.toString('utf8')));
    if (record.hash !== hash) throw new Error('Filtros alterados');
    return record;
  } catch {
    if (overview) throw new BadRequestException({ statusCode: 400, code: 'FINANCE_OVERVIEW_CURSOR_INVALID', message: 'Cursor inválido para estes filtros' });
    throw new BadRequestException('Cursor inválido para estes filtros');
  }
}

type SaleRow = Extract<LedgerRow, { kind: 'SALE' }>;
type ManualRow = Extract<LedgerRow, { kind: 'MANUAL' }>;

function payment(row: LedgerRow) {
  return {
    installmentId: row.installment_id, number: row.number,
    originalAmount: row.original_amount, paidAmount: row.paid_amount, remainingAmount: row.remaining_amount,
    dueOn: row.due_on, isOverdue: row.is_overdue, matchesFilter: row.matches_filter,
  };
}

function salePayment(row: SaleRow) {
  const settlement = row.remaining_amount === '0.00' ? 'PAID' : 'PENDING';
  return {
    ...payment(row), settlement, receivableId: row.receivable_id, paymentMethod: row.payment_method,
    paycode: row.paycode, initialReceivedOn: row.initial_received_on,
  };
}

function manualInstallment(row: ManualRow) {
  const settlement = row.live_movement_id ? 'PAID' : 'PENDING';
  return { ...payment(row), dueOn: row.due_on, settlement, liveMovementId: row.live_movement_id, settledOn: row.live_on };
}

function group(rows: LedgerRow[], overview: boolean) {
  const first = rows[0];
  const common = {
    ...(overview ? { companyId: first.company_id, companyToday: first.company_today } : {}),
    groupId: first.group_id, enteredAt: first.cursor_at, postedOn: first.posted_on,
    customerId: first.customer_id, customerName: first.customer_name, totalAmount: first.total_amount,
    paidAmount: amount(rows.reduce((total, row) => total + cents(row.paid_amount), 0n)),
    remainingAmount: amount(rows.reduce((total, row) => total + cents(row.remaining_amount), 0n)),
  };
  if (first.kind === 'SALE') {
    return {
      ...common, kind: first.kind, type: first.type, saleId: first.group_id, version: first.version,
      soldOn: first.posted_on, confirmedAt: first.cursor_at, orderCode: first.order_code, workOrderNumber: first.work_order_number,
      payments: rows.filter((row) => row.kind === 'SALE').map(salePayment),
    };
  }
  return {
    ...common, kind: first.kind, type: first.type, entryId: first.group_id, installmentCount: first.installment_count,
    installments: rows.filter((row) => row.kind === 'MANUAL').map(manualInstallment),
  };
}

@Injectable()
export class FinanceLedgerService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  list(companyId: string, input: FinanceLedgerListInput) {
    return this.readList([companyId], input, false);
  }

  listForCompanies(companyIds: readonly string[], input: FinanceLedgerListInput) {
    return this.readList([...companyIds].sort(), input, true);
  }

  private async readList(companyIds: readonly string[], input: FinanceLedgerListInput, overview: boolean) {
    const { cursor, limit, ...filters } = input;
    const hash = createHash('sha256').update(JSON.stringify(overview ? { companyIds, filters } : { companyId: companyIds[0], filters })).digest('hex');
    const position = cursor ? decodeCursor(cursor, hash, overview) : null;
    const now = new Date();
    const after = !position ? sql`` : overview && 'companyId' in position
      ? sql`AND (entered_at, kind, group_id, company_id) < (${position.at}::timestamptz, ${position.kind}::text, ${position.id}::uuid, ${position.companyId}::uuid)`
      : sql`AND (entered_at, kind, group_id) < (${position.at}::timestamptz, ${position.kind}::text, ${position.id}::uuid)`;
    const rows = await this.database.db.execute<LedgerRow>(sql`${candidates(companyIds, filters, now)},
      group_page AS (
        SELECT entered_at, kind, group_id, company_id FROM candidates
        WHERE matches_filter ${after}
        GROUP BY entered_at, kind, group_id, company_id
        ORDER BY entered_at DESC, kind DESC, group_id DESC, company_id DESC
        LIMIT ${limit + 1}
      )
      SELECT c.*, to_char(c.entered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
      FROM candidates c JOIN group_page g USING (entered_at, kind, group_id, company_id)
      ORDER BY c.entered_at DESC, c.kind DESC, c.group_id DESC, c.company_id DESC, c.number DESC
    `);
    const groups = new Map<string, LedgerRow[]>();
    for (const row of rows) {
      const key = row.kind + ':' + row.group_id + ':' + row.company_id;
      const existing = groups.get(key);
      if (existing) existing.push(row);
      else groups.set(key, [row]);
    }
    const selected = [...groups.values()].slice(0, limit);
    const items = selected.map(rows => group(rows, overview));
    const last = selected.at(-1)?.[0];
    const nextCursor = last && groups.size > limit
      ? Buffer.from(JSON.stringify({ at: last.cursor_at, kind: last.kind, id: last.group_id,
        ...(overview ? { companyId: last.company_id } : {}), hash })).toString('base64url') : null;
    return { items, nextCursor, limit };
  }

  summary(companyId: string, filters: FinanceLedgerFilters) {
    return this.summaryForCompanies([companyId], filters);
  }

  async summaryForCompanies(companyIds: readonly string[], filters: FinanceLedgerFilters) {
    const now = new Date();
    const rows = await this.database.db.execute<Summary & { type: Direction }>(sql`${candidates(companyIds, filters, now)}
      SELECT type, count(*)::integer AS "paymentCount", COALESCE(sum(original_amount), 0.00)::text AS "originalAmount",
        COALESCE(sum(paid_amount), 0.00)::text AS "paidAmount", COALESCE(sum(remaining_amount), 0.00)::text AS "remainingAmount",
        COALESCE(sum(remaining_amount) FILTER (WHERE is_overdue), 0.00)::text AS "overdueAmount"
      FROM candidates WHERE matches_filter GROUP BY type
    `);
    const result = { revenue: emptySummary, expense: emptySummary };
    for (const { type, ...totals } of rows) result[type === 'REVENUE' ? 'revenue' : 'expense'] = totals;
    return result;
  }
}
