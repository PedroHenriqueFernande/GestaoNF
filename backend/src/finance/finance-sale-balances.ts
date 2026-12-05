import { sql, type SQL } from 'drizzle-orm';

export function financeSaleBalanceRows(companyIds: readonly string[]): SQL {
  return sql`SELECT r.company_id, r.id AS receivable_id, r.sale_id, p.id AS installment_id, p.number,
    p.paycode, p.payment_method, r.original_amount, r.due_on, p.initial_received_on,
    movement.paid_amount, r.original_amount - movement.paid_amount AS remaining_amount
  FROM receivables r
  JOIN sale_installments p ON p.company_id = r.company_id AND p.sale_id = r.sale_id AND p.id = r.sale_installment_id
  JOIN sales confirmed_sale ON confirmed_sale.company_id = r.company_id AND confirmed_sale.id = r.sale_id
    AND confirmed_sale.status = 'CONFIRMED'
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(CASE WHEN m.kind = 'RECEIPT' THEN m.amount ELSE -m.amount END), 0)::numeric(15,2) AS paid_amount
    FROM receivable_movements m WHERE m.company_id = r.company_id AND m.receivable_id = r.id
  ) movement
  WHERE r.company_id IN (${sql.join(companyIds.map(id => sql`${id}::uuid`), sql`, `)})`;
}
