import { financeManualMovements as movement } from '@gestaonf/database/schema';
import { sql } from 'drizzle-orm';

export function financeManualLiveSettlement() {
  const withoutReversal = sql`NOT EXISTS (
    SELECT 1 FROM finance_manual_movements reversal
    WHERE reversal.company_id = ${movement.companyId}
      AND reversal.installment_id = ${movement.installmentId}
      AND reversal.reverses_movement_id = ${movement.id}
      AND reversal.kind = 'REVERSAL'
  )`;
  return sql<boolean>`${movement.kind} = 'SETTLEMENT' AND ${withoutReversal}`;
}
