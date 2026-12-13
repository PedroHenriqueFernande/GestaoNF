import { sql } from 'drizzle-orm';
import type { TestDb } from './crm-test-env.js';

/**
 * Plano Liberado para empresas criadas direto por SQL nos testes (Spec Planos 16: sem plano, a empresa é inacessível).
 * Testes que param numa migration anterior à 0084 (ou semeiam nela) não têm a tabela: nesse caso não faz nada e devolve null.
 */
export async function seedExemptPlan(db: TestDb, seed: { accountId: string; companyId: string; ownerId: string }): Promise<string | null> {
  const [{ ready }] = await db.execute<{ ready: boolean }>(sql`SELECT to_regclass('public.company_plans') IS NOT NULL AS ready`);
  if (!ready) return null;
  const [plan] = await db.execute<{ id: string }>(sql`INSERT INTO company_plans (account_id, company_id, state, exempt_reason, created_by_user_id)
    VALUES (${seed.accountId}, ${seed.companyId}, 'EXEMPT', 'Teste', ${seed.ownerId}) RETURNING id`);
  return plan.id;
}

/** Leva o plano da empresa a ACTIVE com o D informado (Pix manual), para cenários de régua. */
export async function setActivePlan(db: TestDb, companyId: string, columns: { due: string; accessUntil: Date; endsAt?: Date | null; cancelRequestedAt?: Date | null; paidThrough?: string }) {
  await db.execute(sql`UPDATE company_plans SET state = 'ACTIVE', tax_id = coalesce(tax_id, '11222333000181'), tax_id_exception = true, debit_mode = 'MANUAL',
    anchor_day = ${Number(columns.due.slice(8))}, paid_through_date = ${columns.paidThrough ?? columns.due}, current_due_date = ${columns.due},
    access_until = ${columns.accessUntil.toISOString()}, ends_at = ${columns.endsAt?.toISOString() ?? null}, cancel_requested_at = ${columns.cancelRequestedAt?.toISOString() ?? null}
    WHERE company_id = ${companyId} AND state IN ('PENDING','ACTIVE','EXEMPT')`);
}

/** CNPJ numérico válido e distinto por semente, para testes que passam por isValidCnpj. */
export function makeCnpj(seed: number): string {
  const digit = (body: string) => {
    const weights = body.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const rest = [...body].reduce((sum, char, index) => sum + Number(char) * weights[index], 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const base = `${String(20_000_000 + seed).slice(-8)}0001`;
  const first = digit(base);
  return `${base}${first}${digit(`${base}${first}`)}`;
}
