/** Montagem das formas públicas do billing (Spec 9). Só lê; a regra de situação vem de planStanding e payNowAllowed. */
import { and, inArray, ne, sql } from 'drizzle-orm';
import { companyPlans } from '@gestaonf/database/schema';
import type { AccountDb } from '../accounts/account-policy.js';
import type { DatabaseService } from '../database/database.module.js';
import { runWithContext } from '../database/tenant-context.js';
import { isValidCnpj } from '../customers/tax-id.js';
import { runAsAccountOwner } from './billing-context.js';
import { planStanding, payNowAllowed, periodDebitMode, type DebitMode, type PlanSnapshot, type PlanState } from './billing-standing.js';

/** RN-06a: contratar pelo sistema (empresa nova ou reativação) exige CNPJ válido; CPF é exceção do Pedro por SQL. Lugar único da regra. */
export const selfServiceTaxId = (taxId: string | null): boolean => taxId !== null && isValidCnpj(taxId);

const CHARGE_STATUS: Record<string, 'PROCESSING' | 'AWAITING_PAYMENT' | 'PAID' | 'EXPIRED' | 'FAILED' | 'REFUNDING' | 'REFUNDED'> = {
  CREATING: 'PROCESSING', UNKNOWN: 'PROCESSING', AWAITING_PAYMENT: 'AWAITING_PAYMENT', PAID: 'PAID', EXPIRED: 'EXPIRED', FORGIVING: 'EXPIRED',
  FORGIVEN: 'EXPIRED', CANCELED: 'EXPIRED', FAILED: 'FAILED', DUPLICATE_REFUNDING: 'REFUNDING', REFUND_FAILED: 'REFUNDING', REFUNDED: 'REFUNDED',
};
const DAY_MS = 86_400_000;

type ChargeRow = { id: string; plan_id: string; kind: string; status: string; period_due_date: string; amount_cents: number; qr_payload: string | null; qr_expires_at: Date | null; company_id: string | null };
export type PlanRow = { id: string; account_id: string; company_id: string | null; company_name: string | null; requested_trade_name: string | null; tax_id: string | null; state: PlanState;
  debit_mode: DebitMode; paid_through_date: string | null; current_due_date: string | null; access_until: Date | null; ends_at: Date | null;
  cancel_requested_at: Date | null; owner_user_id: string; automatic_refused: boolean; manual_period: boolean; payer_revoked: boolean; created_at: Date; version: number };

export function presentCharge(row: ChargeRow, now: Date) {
  const status = CHARGE_STATUS[row.status];
  const expiresAt = row.qr_expires_at ? new Date(row.qr_expires_at) : null;
  const qr = status === 'AWAITING_PAYMENT' && row.qr_payload && expiresAt
    ? { payload: row.qr_payload, expiresAt: expiresAt.toISOString(), countdown: expiresAt.getTime() - now.getTime() < DAY_MS } : null;
  return { id: row.id, planId: row.plan_id, kind: row.kind, status, periodDueDate: row.period_due_date, amountCents: row.amount_cents, qr, companyId: status === 'PAID' ? row.company_id : null };
}
export type ChargeView = ReturnType<typeof presentCharge>;

const chargeSelect = sql`SELECT bc.id, bc.plan_id, bc.kind, bc.status, bc.period_due_date::text, bc.amount_cents, bc.qr_payload, bc.qr_expires_at, cp.company_id
  FROM billing_charges bc JOIN company_plans cp ON cp.id = bc.plan_id`;

export async function chargeViewFor(db: AccountDb, chargeId: string, now: Date) {
  const [row] = await db.execute<ChargeRow>(sql`${chargeSelect} WHERE bc.id = ${chargeId}`);
  return row ? presentCharge(row, now) : null;
}

/** Cobrança aberta mais recente do plano (a que o titular paga). */
export async function openChargeFor(db: AccountDb, planId: string, now: Date) {
  const [row] = await db.execute<ChargeRow>(sql`${chargeSelect} WHERE bc.plan_id = ${planId} AND bc.status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') ORDER BY bc.created_at DESC LIMIT 1`);
  return row ? presentCharge(row, now) : null;
}

export const planSelect = sql`SELECT cp.id, cp.account_id, cp.company_id, c.trade_name AS company_name, cp.requested_trade_name, cp.tax_id, cp.state, cp.debit_mode,
  cp.paid_through_date::text, cp.current_due_date::text, cp.access_until, cp.ends_at, cp.cancel_requested_at, a.owner_user_id, cp.created_at, cp.version,
  EXISTS (SELECT 1 FROM billing_charges r WHERE r.plan_id = cp.id AND r.kind = 'AUTOMATIC' AND r.period_due_date = cp.current_due_date
    AND r.status = 'AWAITING_PAYMENT' AND r.last_error = 'INSTRUCTION_REFUSED') AS automatic_refused,
  (EXISTS (SELECT 1 FROM billing_charges f WHERE f.plan_id = cp.id AND f.kind IN ('AUTOMATIC','FALLBACK') AND f.period_due_date = cp.current_due_date)
    AND NOT EXISTS (SELECT 1 FROM billing_charges l WHERE l.plan_id = cp.id AND l.kind = 'AUTOMATIC' AND l.period_due_date = cp.current_due_date
      AND l.status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT'))) AS manual_period,
  coalesce((SELECT pa.cancellation_reason = 'REQUESTED_BY_PAYER_USER' FROM billing_pix_authorizations pa WHERE pa.plan_id = cp.id
    ORDER BY pa.created_at DESC LIMIT 1), false) AS payer_revoked
  FROM company_plans cp JOIN accounts a ON a.id = cp.account_id LEFT JOIN companies c ON c.id = cp.company_id`;

export const snapshotOf = (row: PlanRow): PlanSnapshot => ({ state: row.state, debitMode: periodDebitMode(row.debit_mode, row.manual_period), paidThroughDate: row.paid_through_date,
  currentDueDate: row.current_due_date, accessUntil: row.access_until && new Date(row.access_until), endsAt: row.ends_at && new Date(row.ends_at),
  cancelRequestedAt: row.cancel_requested_at && new Date(row.cancel_requested_at) });

function presentPlan(row: PlanRow, viewerId: string, now: Date, openCharge: ChargeView | null) {
  const view = planStanding(snapshotOf(row), now);
  const owner = row.owner_user_id === viewerId;
  const endsAt = row.ends_at ? new Date(row.ends_at) : null;
  const cancelRequested = row.cancel_requested_at !== null;
  return {
    id: row.id, version: row.version, companyId: row.company_id, companyName: row.company_name ?? row.requested_trade_name, taxId: row.tax_id,
    standing: view.standing, standingLabel: view.label, debitMode: row.debit_mode,
    debitModeLabel: row.debit_mode === 'AUTOMATIC' ? 'Débito automático' : 'Pix manual',
    dueDate: view.dueDate, accessUntilLabel: view.standing === 'CANCEL_SCHEDULED' ? view.label : null, endsAt: endsAt?.toISOString() ?? null,
    cancelRequested, debitDisabledByBank: row.debit_mode === 'MANUAL' && row.payer_revoked, openCharge: owner ? openCharge : null,
    noticeKind: view.noticeKind, daysUntilDue: view.daysUntilDue,
    actions: {
      pay: owner && payNowAllowed(view, periodDebitMode(row.debit_mode, row.manual_period), row.automatic_refused), // debitMode e debitModeLabel da view continuam com o valor gravado
      cancel: owner && row.state === 'ACTIVE' && !cancelRequested && (endsAt === null || now < endsAt),
      undoCancel: owner && cancelRequested && endsAt !== null && now < endsAt,
      reactivate: owner && row.state === 'CANCELED' && row.company_id !== null && selfServiceTaxId(row.tax_id),
    },
  };
}
export type PlanView = ReturnType<typeof presentPlan>;

/**
 * GET /billing/plans: planos das contratações de que o usuário é titular; EXPIRED não aparece (Spec 9).
 * Spec RLS 01 (E19): companies e accounts só aparecem no contexto da contratação, então cada contratação do titular roda no seu (billing-context.ts)
 * e o resultado é unido por created_at. Só o cliente raiz: o contexto não troca dentro de transação.
 */
export async function listPlans(db: DatabaseService['db'], ownerId: string, now: Date): Promise<PlanView[]> {
  const owned = await runWithContext({ kind: 'user', userId: ownerId, companyIds: [] }, () =>
    db.execute<{ id: string }>(sql`SELECT id FROM accounts WHERE owner_user_id = ${ownerId} ORDER BY created_at, id`));
  const perAccount = await Promise.all(owned.map(account => runAsAccountOwner(ownerId, account.id, async () => {
    const rows = await db.execute<PlanRow>(sql`${planSelect} WHERE cp.account_id = ${account.id} AND a.owner_user_id = ${ownerId} AND cp.state <> 'EXPIRED'`);
    return Promise.all(rows.map(async row => ({ createdAt: new Date(row.created_at).getTime(), view: presentPlan(row, ownerId, now, await openChargeFor(db, row.id, now)) })));
  })));
  return perAccount.flat().sort((a, b) => a.createdAt - b.createdAt).map(entry => entry.view);
}

export async function planViewFor(db: AccountDb, planId: string, viewerId: string, now: Date) {
  const [row] = await db.execute<PlanRow>(sql`${planSelect} WHERE cp.id = ${planId}`);
  return row ? presentPlan(row, viewerId, now, await openChargeFor(db, row.id, now)) : null;
}

const billingBlock = (plan: PlanView) => ({ planId: plan.id, standing: plan.standing, standingLabel: plan.standingLabel, noticeKind: plan.noticeKind, dueDate: plan.dueDate,
  daysUntilDue: plan.daysUntilDue, endsAt: plan.endsAt, debitMode: plan.debitMode, payableByMe: plan.actions.pay });
export type BillingBlock = ReturnType<typeof billingBlock>;

/** Bloco `billing` de GET /companies (Spec 9): por empresa, o plano vigente; sem vigente, o mais recente não expirado. */
export async function companyBillingBlocks(db: AccountDb, companyIds: readonly string[], viewerId: string, now: Date): Promise<Map<string, BillingBlock>> {
  const blocks = new Map<string, BillingBlock>();
  if (!companyIds.length) return blocks;
  const candidates = db.select({ id: companyPlans.id }).from(companyPlans)
    .where(and(inArray(companyPlans.companyId, [...companyIds]), ne(companyPlans.state, 'EXPIRED')));
  const rows = await db.execute<PlanRow>(sql`${planSelect} WHERE cp.id IN (${candidates})
    ORDER BY (cp.state IN ('PENDING','ACTIVE','EXEMPT')) DESC, cp.created_at DESC`);
  for (const row of rows) if (row.company_id && !blocks.has(row.company_id)) blocks.set(row.company_id, billingBlock(presentPlan(row, viewerId, now, null)));
  return blocks;
}
