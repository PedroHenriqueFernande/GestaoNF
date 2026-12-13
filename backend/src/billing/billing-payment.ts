/**
 * Função única de quitação (Spec 6, RN-04, RN-09, RN-11, RN-12, RN-27). Toda escrita é SQL na transação recebida, sob o lock do plano
 * (ordem plano → cobrança). Nenhuma chamada ao Asaas: o estorno é um efeito (billing_effects).
 * Vale a `paymentDate` do Asaas, nunca o instante do processamento (Spec 6, regras 2 e 7).
 */
import { sql } from 'drizzle-orm';
import type { AccountTx } from '../accounts/account-policy.js';
import { raiseBillingAlert, type AlertEmails } from './billing-alerts.js';
import type { AsaasPayment } from './asaas.client.js';
import { accessUntil, anchorDayOf, creditedPeriod, nextDueAfter, startOfDaySP, todayInSaoPaulo, type LocalDate } from './billing-calendar.js';
import { applyPlanClock, enqueueEffect, planEvent } from './billing-clock.js';
import { MAX_COMPANIES_PER_USER } from '../permissions/company-limit.js';
import { PLAN_PRICE_CENTS } from './billing.config.js';

export type PaymentFacts = { id: string; value: number; paymentDate: string; status: string };
export type PaymentOutcome = 'APPLIED' | 'ALREADY_APPLIED' | 'DUPLICATE' | 'AMOUNT_MISMATCH';
/** Lugar único da conversão Asaas → fatos do pagamento (webhook, efeito DELETE_PAYMENT e reconciliador). Sem paymentDate, a validação da data alerta. */
export const paymentFactsOf = (p: AsaasPayment): PaymentFacts => ({ id: p.id, value: p.value, paymentDate: p.paymentDate ?? '', status: p.status });
/** O webhook passa 'WEBHOOK'; o reconciliador, 'SYSTEM'. */
export type PaymentDeps = { emails: AlertEmails; alertEmail: string; actor: 'WEBHOOK' | 'SYSTEM' };

type PlanRow = { id: string; account_id: string; company_id: string | null; tax_id: string | null; requested_trade_name: string | null; created_by_user_id: string;
  state: string; anchor_day: number | null; paid_through_date: string | null; current_due_date: string | null; ends_at: Date | null; cancel_requested_at: Date | null };
type ChargeRow = { id: string; plan_id: string; kind: string; status: string; period_due_date: string; asaas_payment_id: string | null };
type DuplicateReason = 'SAME_PERIOD' | 'FIRST_ALREADY_APPLIED' | 'CANCEL_REQUESTED' | 'PLAN_CLOSED' | 'TAX_ID_TAKEN';
type Branch = { kind: 'FIRST' } | { kind: 'OPEN'; restore: boolean } | { kind: 'DUPLICATE'; reason: DuplicateReason };

/** Linhas que já tratam um pagamento: reentrega do mesmo evento não aplica duas vezes. */
const SETTLED = new Set(['PAID', 'DUPLICATE_REFUNDING', 'REFUND_FAILED', 'REFUNDED']);

/** T3: `paymentDate` do Asaas é data pura AAAA-MM-DD, já na data local. Nunca passa por `new Date()`. */
async function requirePaymentDate(tx: AccountTx, deps: PaymentDeps, ids: Record<string, string>, payment: PaymentFacts): Promise<LocalDate> {
  try {
    anchorDayOf(payment.paymentDate); // valida formato e calendário
    return payment.paymentDate;
  } catch {
    await raiseBillingAlert(tx, deps.emails, deps.alertEmail, 'billing_unexpected_payment_date', ids, payment.id);
    throw new Error('Data de pagamento inesperada vinda do Asaas');
  }
}

export async function applyPayment(tx: AccountTx, planId: string, chargeId: string, payment: PaymentFacts, now: Date, deps: PaymentDeps): Promise<PaymentOutcome> {
  const ids = { planId, chargeId, asaasId: payment.id };
  // 1. Data e relógio: perdão e cancelamento valem até o início do dia do pagamento (regra 7), com o plano travado antes da cobrança.
  const paymentDate = await requirePaymentDate(tx, deps, ids, payment);
  const paymentDayStart = startOfDaySP(paymentDate);
  await applyPlanClock(tx, planId, paymentDayStart < now ? paymentDayStart : now);
  const [plan] = await tx.execute<PlanRow>(sql`SELECT id, account_id, company_id, tax_id, requested_trade_name, created_by_user_id, state, anchor_day,
    paid_through_date::text, current_due_date::text, ends_at, cancel_requested_at FROM company_plans WHERE id = ${planId}`);
  if (!plan) throw new Error(`Plano inexistente: ${planId}`);
  const [charge] = await tx.execute<ChargeRow>(sql`SELECT id, plan_id, kind, status, period_due_date::text, asaas_payment_id FROM billing_charges
    WHERE id = ${chargeId} AND plan_id = ${planId} FOR UPDATE`);
  if (!charge) throw new Error(`Cobrança inexistente no plano: ${chargeId}`);

  // 2. Idempotência: o pagamento já foi tratado (nesta linha ou na linha nova de duplicidade). Em linha ainda aberta é estado incoerente.
  const [holder] = await tx.execute<{ id: string; status: string }>(sql`SELECT id, status FROM billing_charges WHERE asaas_payment_id = ${payment.id}`);
  if (holder && SETTLED.has(holder.status)) return 'ALREADY_APPLIED';
  if (holder && holder.id !== charge.id) throw new Error(`Pagamento ${payment.id} já registrado em outra cobrança aberta (${holder.id})`);

  // 3. Regra 4: valor diferente do plano nunca é aplicado.
  if (Math.round(payment.value * 100) !== PLAN_PRICE_CENTS) {
    await raiseBillingAlert(tx, deps.emails, deps.alertEmail, 'billing_amount_mismatch', ids, payment.id);
    return 'AMOUNT_MISMATCH';
  }

  // 4 e 5. Ramo (lugar único) e, se for o caso, restauração do plano cancelado automaticamente.
  const branch = await chooseBranch(tx, plan, charge, payment);
  if (branch.kind === 'DUPLICATE') return recordDuplicate(tx, plan, charge, payment, branch.reason, charge.period_due_date, now, deps);

  let period = charge.period_due_date;
  let paidThrough: LocalDate;
  if (branch.kind === 'FIRST') {
    // 7. Primeiro pagamento: a âncora é o dia do pagamento (RN-09) e o vencimento seguinte é o primeiro D.
    const anchor = anchorDayOf(paymentDate);
    paidThrough = nextDueAfter(anchor, paymentDate);
    let companyId = plan.company_id;
    if (!companyId) {
      // PF só existe por exceção do suporte (RN-06a): o CHECK companies_tax_id_chk exige kind coerente com o documento.
      const kind = plan.tax_id !== null && /^\d{11}$/.test(plan.tax_id) ? 'PF' : 'PJ';
      const [company] = await tx.execute<{ id: string }>(sql`INSERT INTO companies (account_id, trade_name, tax_id, kind)
        VALUES (${plan.account_id}, ${plan.requested_trade_name}, ${plan.tax_id}, ${kind}) RETURNING id`);
      companyId = company.id;
      await tx.execute(sql`INSERT INTO company_users (company_id, user_id, role) VALUES (${companyId}, ${plan.created_by_user_id}, 'OWNER')`);
      // B1 (Spec Planos 11.1, E19): pagamento recebido nunca é recusado. Acima do limite de empresas do usuário a empresa é criada mesmo assim e o Pedro é avisado.
      const [{ n: linked }] = await tx.execute<{ n: number }>(sql`SELECT public.app_user_company_count(${plan.created_by_user_id}::uuid) AS n`);
      if (linked > MAX_COMPANIES_PER_USER) {
        await raiseBillingAlert(tx, deps.emails, deps.alertEmail, 'billing_company_limit_exceeded', { planId, chargeId, companyId, userId: plan.created_by_user_id, companies: String(linked) }, planId);
      }
    }
    await tx.execute(sql`UPDATE company_plans SET state = 'ACTIVE', company_id = ${companyId}, anchor_day = ${anchor}, paid_through_date = ${paidThrough},
      current_due_date = ${paidThrough}, access_until = ${accessUntil(paidThrough).toISOString()}, ends_at = NULL, expired_at = NULL,
      version = version + 1, updated_at = now() WHERE id = ${planId}`);
  } else {
    // 8. Mensalidade aberta (regras 1 e 2): o período creditado vem só da cobrança, da âncora e da data do pagamento, nunca do estado do plano.
    const paidThroughNow = plan.paid_through_date!;
    const currentDue = plan.current_due_date!;
    const credit = creditedPeriod(plan.anchor_day!, charge.period_due_date, paymentDate);
    if (credit > currentDue) throw new Error(`Período creditado ${credit} depois do vencimento atual ${currentDue} (estado incoerente)`);
    const [already] = await tx.execute(sql`SELECT 1 FROM billing_charges WHERE plan_id = ${planId} AND period_due_date = ${credit} AND status = 'PAID' LIMIT 1`);
    if (already) return recordDuplicate(tx, plan, charge, payment, 'SAME_PERIOD', credit, now, deps);
    period = credit;
    if (credit < paidThroughNow) {
      // Mês antigo (regra 9): o período já ficou para trás do pago até agora. Só a cobrança vira PAID; o plano (datas, ends_at e estado) não muda,
      // não restaura e não estorna. O resultado é o mesmo qualquer que seja a ordem de processamento dos pagamentos.
      paidThrough = paidThroughNow;
    } else {
      const next = nextDueAfter(plan.anchor_day!, credit);
      paidThrough = next > paidThroughNow ? next : paidThroughNow;
      const newDue = currentDue > paidThrough ? currentDue : paidThrough;
      const caughtUp = paidThrough >= currentDue; // o atraso acabou: só então o ends_at automático sai
      if (branch.restore && (!caughtUp || !(await restorable(tx, plan, paymentDate)))) return recordDuplicate(tx, plan, charge, payment, 'PLAN_CLOSED', credit, now, deps);
      if (branch.restore) {
        await tx.execute(sql`UPDATE company_plans SET state = 'ACTIVE', canceled_at = NULL, version = version + 1, updated_at = now() WHERE id = ${planId}`);
        await planEvent(tx, planId, chargeId, 'CANCEL_REVERSED', deps.actor, { paymentId: payment.id, endsAt: plan.ends_at });
      }
      await tx.execute(sql`UPDATE company_plans SET paid_through_date = ${paidThrough}, current_due_date = ${newDue}, access_until = ${accessUntil(paidThrough).toISOString()},
        ends_at = CASE WHEN ${caughtUp}::boolean THEN NULL ELSE ends_at END, version = version + 1, updated_at = now() WHERE id = ${planId}`);
    }
  }

  // 9. A linha vira PAID e as outras abertas ficam obsoletas (no primeiro pagamento, todas).
  const paidId = await settleCharge(tx, charge, payment, 'PAID', period, paymentDate, null, now);
  await supersedeOpenCharges(tx, planId, paidId, branch.kind === 'FIRST' ? null : period);
  // 10.
  await planEvent(tx, planId, paidId, 'PAYMENT_APPLIED', deps.actor, { periodDueDate: period, paidThrough, paymentId: payment.id });
  return 'APPLIED';
}

/** Os 9 ramos, na ordem da Spec 6. O plano CANCELED restaurável segue como ACTIVE e só é reativado se o ramo final for a mensalidade aberta. */
async function chooseBranch(tx: AccountTx, plan: PlanRow, charge: ChargeRow, payment: PaymentFacts): Promise<Branch> {
  if (charge.status === 'PAID' && charge.asaas_payment_id !== payment.id) return { kind: 'DUPLICATE', reason: 'SAME_PERIOD' };
  if (plan.state === 'PENDING') return { kind: 'FIRST' };
  if (plan.state === 'EXPIRED') return (await taxIdTaken(tx, plan)) ? { kind: 'DUPLICATE', reason: 'TAX_ID_TAKEN' } : { kind: 'FIRST' };
  const restore = plan.state === 'CANCELED';
  // CANCELED com pedido do titular não reabre (regra 3). Sem pedido, a decisão entre mês antigo, restauração e duplicidade é do item 8.
  if (restore && plan.cancel_requested_at) return { kind: 'DUPLICATE', reason: 'PLAN_CLOSED' };
  if (!restore && plan.state !== 'ACTIVE') return { kind: 'DUPLICATE', reason: 'PLAN_CLOSED' }; // EXEMPT: sem mensalidade aberta.
  if (plan.cancel_requested_at) return { kind: 'DUPLICATE', reason: 'CANCEL_REQUESTED' };
  if (charge.kind === 'FIRST') return { kind: 'DUPLICATE', reason: 'FIRST_ALREADY_APPLIED' };
  const [paidInPeriod] = await tx.execute(sql`SELECT 1 FROM billing_charges WHERE plan_id = ${plan.id} AND period_due_date = ${charge.period_due_date} AND status = 'PAID' AND id <> ${charge.id} LIMIT 1`);
  return paidInPeriod ? { kind: 'DUPLICATE', reason: 'SAME_PERIOD' } : { kind: 'OPEN', restore };
}

async function taxIdTaken(tx: AccountTx, plan: PlanRow): Promise<boolean> {
  if (!plan.tax_id) return false;
  const [other] = await tx.execute(sql`SELECT 1 FROM company_plans WHERE tax_id = ${plan.tax_id} AND state IN ('PENDING','ACTIVE','EXEMPT') AND NOT tax_id_exception AND id <> ${plan.id} LIMIT 1`);
  return Boolean(other);
}

/** Regra 6: cancelamento automático (sem pedido do titular) é revertido se o pagamento é anterior ao dia do cancelamento, o CNPJ está livre e a empresa não tem outro plano vivo. */
async function restorable(tx: AccountTx, plan: PlanRow, paymentDate: LocalDate): Promise<boolean> {
  if (plan.cancel_requested_at || !plan.ends_at || !plan.company_id) return false;
  if (paymentDate >= todayInSaoPaulo(new Date(plan.ends_at))) return false;
  if (await taxIdTaken(tx, plan)) return false;
  const [alive] = await tx.execute(sql`SELECT 1 FROM company_plans WHERE company_id = ${plan.company_id} AND state IN ('PENDING','ACTIVE','EXEMPT') AND id <> ${plan.id} LIMIT 1`);
  return !alive;
}

/** Regra 3 e RN-27: o pagamento excedente vira DUPLICATE_REFUNDING, com o efeito REFUND_PAYMENT (único por cobrança). */
async function recordDuplicate(tx: AccountTx, plan: PlanRow, charge: ChargeRow, payment: PaymentFacts, reason: DuplicateReason, sameOfPeriod: string, now: Date, deps: PaymentDeps): Promise<PaymentOutcome> {
  let duplicateOf: string | null = null;
  if (reason === 'SAME_PERIOD') {
    const [paid] = charge.status === 'PAID' ? [{ id: charge.id }]
      : await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${plan.id} AND period_due_date = ${sameOfPeriod} AND status = 'PAID' AND id <> ${charge.id} LIMIT 1`);
    duplicateOf = paid?.id ?? null;
  } else if (reason === 'FIRST_ALREADY_APPLIED') {
    const [first] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${plan.id} AND kind = 'FIRST' AND status = 'PAID' ORDER BY created_at LIMIT 1`);
    duplicateOf = first?.id ?? null;
  }
  const rowId = await settleCharge(tx, charge, payment, 'DUPLICATE_REFUNDING', charge.period_due_date, null, duplicateOf, now);
  await enqueueEffect(tx, plan.id, { chargeId: rowId }, 'REFUND_PAYMENT', { paymentId: payment.id });
  await planEvent(tx, plan.id, rowId, 'DUPLICATE_PAYMENT', deps.actor, { paymentId: payment.id, duplicateOfChargeId: duplicateOf, reason });
  return 'DUPLICATE';
}

/**
 * Grava o pagamento numa cobrança. A própria linha serve quando não está quitada e ainda não aponta para outro pagamento do Asaas;
 * senão nasce uma linha nova do mesmo kind, para nunca sobrescrever a quitação nem o id de outro pagamento.
 * A linha gravada neutraliza os DELETE_PAYMENT pendentes dela (o pagamento chegou antes da exclusão).
 */
async function settleCharge(tx: AccountTx, charge: ChargeRow, payment: PaymentFacts, status: 'PAID' | 'DUPLICATE_REFUNDING', period: string, paymentDate: string | null,
  duplicateOf: string | null, now: Date): Promise<string> {
  const reusable = charge.status !== 'PAID' && (charge.asaas_payment_id === null || charge.asaas_payment_id === payment.id);
  const paidAt = status === 'PAID' ? now.toISOString() : null;
  let rowId: string;
  if (reusable) {
    await tx.execute(sql`UPDATE billing_charges SET status = ${status}, asaas_payment_id = ${payment.id}, period_due_date = ${period}, paid_at = ${paidAt}, payment_date = ${paymentDate},
      duplicate_of_charge_id = ${duplicateOf}, version = version + 1, updated_at = now() WHERE id = ${charge.id}`);
    rowId = charge.id;
  } else {
    const [row] = await tx.execute<{ id: string }>(sql`INSERT INTO billing_charges (plan_id, period_due_date, kind, status, amount_cents, asaas_payment_id, paid_at, payment_date, duplicate_of_charge_id)
      VALUES (${charge.plan_id}, ${period}, ${charge.kind}, ${status}, ${PLAN_PRICE_CENTS}, ${payment.id}, ${paidAt}, ${paymentDate}, ${duplicateOf}) RETURNING id`);
    rowId = row.id;
  }
  await tx.execute(sql`UPDATE billing_effects SET state = 'DONE', completed_at = now(), last_error = 'superseded_by_payment', updated_at = now()
    WHERE charge_id = ${rowId} AND type = 'DELETE_PAYMENT' AND state = 'PENDING'`);
  return rowId;
}

/**
 * RN-12: nunca há mais de uma mensalidade aberta para pagar. As outras cobranças abertas de períodos até o quitado ficam obsoletas
 * (no primeiro pagamento, todas, de qualquer período), com a exclusão no Asaas quando já existem lá.
 */
async function supersedeOpenCharges(tx: AccountTx, planId: string, paidChargeId: string, upToPeriod: string | null) {
  const periodFilter = upToPeriod === null ? sql`TRUE` : sql`period_due_date <= ${upToPeriod}`;
  const withGateway = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'CANCELED', version = version + 1, updated_at = now()
    WHERE plan_id = ${planId} AND id <> ${paidChargeId} AND ${periodFilter} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NOT NULL RETURNING id`);
  await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = 'superseded_by_payment', version = version + 1, updated_at = now()
    WHERE plan_id = ${planId} AND id <> ${paidChargeId} AND ${periodFilter} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NULL`);
  for (const charge of withGateway) await enqueueEffect(tx, planId, { chargeId: charge.id }, 'DELETE_PAYMENT');
}
