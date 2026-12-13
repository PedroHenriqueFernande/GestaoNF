/** Única função de transição por relógio (Spec 6): perdão (RN-12) e cancelamento efetivo (RN-13, RN-17). Efeitos externos vão para billing_effects (pós-commit). */
import { sql } from 'drizzle-orm';
import type { AccountTx } from '../accounts/account-policy.js';
import { autoCancelAt, nextDueAfter, todayInSaoPaulo } from './billing-calendar.js';

const OPEN = sql`('CREATING','UNKNOWN','AWAITING_PAYMENT','EXPIRED')`;
export type LockedPlan = { id: string; state: string; anchor_day: number | null; current_due_date: string | null; ends_at: Date | null; active_authorization_id: string | null };

/** Ordem de lock da Spec 14: plano primeiro, cobrança depois. */
export async function lockPlan(tx: AccountTx, planId: string): Promise<LockedPlan | undefined> {
  const [plan] = await tx.execute<LockedPlan>(sql`SELECT id, state, anchor_day, current_due_date::text, ends_at, active_authorization_id FROM company_plans WHERE id = ${planId} FOR UPDATE`);
  return plan;
}

export async function applyPlanClock(tx: AccountTx, planId: string, now: Date): Promise<LockedPlan | undefined> {
  const plan = await lockPlan(tx, planId);
  if (!plan || plan.state !== 'ACTIVE') return plan;
  if (plan.ends_at && now >= new Date(plan.ends_at)) {
    const open = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'CANCELED', version = version + 1, updated_at = now()
      WHERE plan_id = ${planId} AND status IN ${OPEN} AND asaas_payment_id IS NOT NULL RETURNING id`);
    await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = 'plan_canceled', version = version + 1, updated_at = now()
      WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL`);
    for (const charge of open) await enqueueEffect(tx, planId, { chargeId: charge.id }, 'DELETE_PAYMENT');
    if (plan.active_authorization_id) await enqueueEffect(tx, planId, { authorizationId: plan.active_authorization_id }, 'CANCEL_AUTHORIZATION');
    await tx.execute(sql`UPDATE company_plans SET state = 'CANCELED', canceled_at = ${now.toISOString()}, debit_mode = 'MANUAL', active_authorization_id = NULL, version = version + 1, updated_at = now() WHERE id = ${planId}`);
    await planEvent(tx, planId, null, 'CANCELED', 'SYSTEM', { endsAt: plan.ends_at });
    return lockPlan(tx, planId);
  }
  const today = todayInSaoPaulo(now);
  const due = plan.current_due_date!;
  const next = nextDueAfter(plan.anchor_day!, due);
  if (today < next) return plan;
  // RN-12: chegou o vencimento seguinte sem pagamento. Uma única mensalidade aberta: a anterior é perdoada.
  const forgiven = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'FORGIVING', version = version + 1, updated_at = now()
    WHERE plan_id = ${planId} AND period_due_date = ${due} AND status IN ${OPEN} AND asaas_payment_id IS NOT NULL RETURNING id`);
  await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = 'forgiven_before_creation', version = version + 1, updated_at = now()
    WHERE plan_id = ${planId} AND period_due_date = ${due} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL`);
  for (const charge of forgiven) await enqueueEffect(tx, planId, { chargeId: charge.id }, 'DELETE_PAYMENT');
  await tx.execute(sql`UPDATE company_plans SET current_due_date = ${next}, ends_at = coalesce(ends_at, ${autoCancelAt(next).toISOString()}),
    version = version + 1, updated_at = now() WHERE id = ${planId}`);
  await planEvent(tx, planId, null, 'FORGIVEN', 'SYSTEM', { forgivenDueDate: due, newDueDate: next });
  return applyPlanClock(tx, planId, now);
}

/** Alvo do efeito: cobrança, ou autorização no CANCEL_AUTHORIZATION (CHECK billing_effects_target_chk). */
export type EffectTarget = { chargeId: string } | { authorizationId: string };

/** Spec 14: um efeito PENDING por alvo. Sem alvo de conflito explícito, o DO NOTHING vale para os dois índices parciais. */
export async function enqueueEffect(tx: AccountTx, planId: string, target: EffectTarget, type: string, payload: Record<string, unknown> = {}) {
  const chargeId = 'chargeId' in target ? target.chargeId : null;
  const authorizationId = 'authorizationId' in target ? target.authorizationId : null;
  await tx.execute(sql`INSERT INTO billing_effects (plan_id, charge_id, authorization_id, type, payload)
    VALUES (${planId}, ${chargeId}, ${authorizationId}, ${type}, ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT DO NOTHING`);
}

export async function planEvent(tx: AccountTx, planId: string, chargeId: string | null, eventType: string, actor: 'USER' | 'SYSTEM' | 'WEBHOOK', data: Record<string, unknown>, actorUserId: string | null = null) {
  await tx.execute(sql`INSERT INTO billing_plan_events (plan_id, charge_id, event_type, actor, actor_user_id, data)
    VALUES (${planId}, ${chargeId}, ${eventType}, ${actor}, ${actorUserId}, ${JSON.stringify(data)}::jsonb)`);
}
