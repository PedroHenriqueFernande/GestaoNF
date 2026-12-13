/**
 * Agenda do billing (Spec 10, worker de 1 h). Idempotente: cada passo confere o estado dentro da transação do plano, e os índices de
 * efeito pendente e de cobrança aberta por período impedem duplicidade. O acesso nunca depende deste serviço (Spec 10, última frase):
 * ele só produz efeitos externos, histórico e mudança de estado de fundo. Nenhuma chamada ao Asaas dentro de transação.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import type { AccountTx } from '../accounts/account-policy.js';
import { DatabaseService } from '../database/database.module.js';
import { daysBetween, instructionCreationDate, todayInSaoPaulo } from './billing-calendar.js';
import { applyPlanClock, enqueueEffect, lockPlan, planEvent, type LockedPlan } from './billing-clock.js';
import { BillingCheckoutService, insertFallback } from './billing-checkout.service.js';
import { BillingDisabledException } from './billing-errors.js';
import { PLAN_PRICE_CENTS, type BillingConfig } from './billing.config.js';
import { BILLING_CONFIG } from './billing.tokens.js';

const BATCH = 100;
const FIRST_ID = '00000000-0000-0000-0000-000000000000';
const MIN_FALLBACK_DAYS = 4; // Spec 10: com menos de 4 dias corridos até D não há tempo de agendar a instrução
const PENDING_TTL_DAYS = 7; // RN-08

@Injectable()
export class BillingSchedulerService {
  private readonly logger = new Logger(BillingSchedulerService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null,
    @Inject(BillingCheckoutService) private readonly checkouts: BillingCheckoutService,
  ) {}

  async runOnce(now: Date = new Date()): Promise<void> {
    if (!this.config) throw new BillingDisabledException();
    // 1. Planos ACTIVE: relógio (perdão, cancelamento efetivo) e instrução do próximo vencimento, na mesma transação do plano.
    await this.forEachPlan(sql`state = 'ACTIVE'`, id => this.tickActive(id, now));
    // 2. PENDING com mais de 7 dias (RN-08).
    const cutoff = new Date(now.getTime() - PENDING_TTL_DAYS * 86_400_000);
    await this.forEachPlan(sql`state = 'PENDING' AND created_at < ${cutoff.toISOString()}`, id => this.expirePending(id, cutoff, now));
    // 3. Liberado com autorização ativa (RN-20).
    await this.forEachPlan(sql`state = 'EXEMPT' AND active_authorization_id IS NOT NULL`, id => this.releaseExempt(id));
  }

  /** Lotes de 100 por id; cada plano na sua transação, e a falha de um não impede os outros. */
  private async forEachPlan(filter: SQL, handle: (planId: string) => Promise<void>) {
    let last = FIRST_ID;
    for (;;) {
      const batch = await this.database.db.execute<{ id: string }>(sql`SELECT id FROM company_plans WHERE id > ${last} AND ${filter} ORDER BY id LIMIT ${BATCH}`);
      if (batch.length === 0) return;
      for (const { id } of batch) {
        try {
          await handle(id);
        } catch (error) {
          this.logger.error({ event: 'billing_scheduler_plan_failed', planId: id, reason: error instanceof Error ? error.name : 'unknown' });
        }
      }
      last = batch[batch.length - 1].id;
    }
  }

  private async tickActive(planId: string, now: Date) {
    const fallbackId = await this.database.db.transaction(async tx => {
      const plan = await applyPlanClock(tx, planId, now);
      return plan?.state === 'ACTIVE' ? this.scheduleInstruction(tx, plan, now) : null;
    });
    if (!fallbackId) return;
    try {
      await this.checkouts.issueCharge(fallbackId, now);
    } catch (error) {
      // A reserva ficou FAILED ou UNKNOWN; o reconciliador e o "Pagar agora" retomam.
      this.logger.warn({ event: 'billing_fallback_issue_failed', chargeId: fallbackId, reason: error instanceof Error ? error.name : 'unknown' });
    }
  }

  /** RN-15: a instrução de D é criada 7 dias antes. Com menos de 4 dias corridos sobra só a reserva (FALLBACK). Devolve o id da reserva a emitir. */
  private async scheduleInstruction(tx: AccountTx, plan: LockedPlan, now: Date): Promise<string | null> {
    const [row] = await tx.execute<{ debit_mode: string }>(sql`SELECT debit_mode FROM company_plans WHERE id = ${plan.id}`);
    const due = plan.current_due_date;
    if (!due || row.debit_mode !== 'AUTOMATIC' || !plan.active_authorization_id) return null;
    const today = todayInSaoPaulo(now);
    if (instructionCreationDate(due) > today) return null;
    const [existing] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE plan_id = ${plan.id} AND period_due_date = ${due} AND kind IN ('AUTOMATIC','FALLBACK') LIMIT 1`);
    if (existing) return null;
    // Qualquer cobrança AUTOMATIC ou FALLBACK do período, em qualquer status, basta: a agenda não recria. O período fica em reserva (Pix manual)
    // e o titular paga pelo "Pagar agora". Quem recria a reserva é o reconciliador, quando a AUTOMATIC cai de vez.
    if (daysBetween(today, due) < MIN_FALLBACK_DAYS) return insertFallback(tx, plan.id, due);
    const [charge] = await tx.execute<{ id: string }>(sql`INSERT INTO billing_charges (plan_id, period_due_date, kind, status, amount_cents)
      VALUES (${plan.id}, ${due}, 'AUTOMATIC', 'CREATING', ${PLAN_PRICE_CENTS}) ON CONFLICT DO NOTHING RETURNING id`);
    if (!charge) return null; // outra cobrança aberta já ocupa o período
    await enqueueEffect(tx, plan.id, { chargeId: charge.id }, 'CREATE_INSTRUCTION');
    await planEvent(tx, plan.id, charge.id, 'INSTRUCTION_SCHEDULED', 'SYSTEM', { periodDueDate: due });
    return null;
  }

  /** RN-08: PENDING nunca pago vira EXPIRED e libera o CNPJ. As cobranças abertas e as autorizações saem do Asaas por efeitos. */
  private async expirePending(planId: string, cutoff: Date, now: Date) {
    await this.database.db.transaction(async tx => {
      const plan = await lockPlan(tx, planId);
      if (!plan || plan.state !== 'PENDING') return;
      const [fresh] = await tx.execute<{ stale: boolean }>(sql`SELECT created_at < ${cutoff.toISOString()} AS stale FROM company_plans WHERE id = ${planId}`);
      if (!fresh.stale) return;
      await tx.execute(sql`UPDATE billing_charges SET status = 'EXPIRED', version = version + 1, updated_at = now()
        WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NULL`);
      const withPayment = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'CANCELED', version = version + 1, updated_at = now()
        WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NOT NULL RETURNING id`);
      for (const charge of withPayment) await enqueueEffect(tx, planId, { chargeId: charge.id }, 'DELETE_PAYMENT');
      const authorizations = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_pix_authorizations WHERE plan_id = ${planId} AND status IN ('CREATED','ACTIVE')`);
      for (const authorization of authorizations) await enqueueEffect(tx, planId, { authorizationId: authorization.id }, 'CANCEL_AUTHORIZATION');
      await tx.execute(sql`UPDATE company_plans SET state = 'EXPIRED', expired_at = ${now.toISOString()}, debit_mode = 'MANUAL', active_authorization_id = NULL,
        version = version + 1, updated_at = now() WHERE id = ${planId}`);
      await planEvent(tx, planId, null, 'EXPIRED', 'SYSTEM', { ttlDays: PENDING_TTL_DAYS });
    });
  }

  /** RN-20: o plano liberado não é cobrado; a autorização ativa é cancelada no Asaas por efeito. */
  private async releaseExempt(planId: string) {
    await this.database.db.transaction(async tx => {
      const plan = await lockPlan(tx, planId);
      if (!plan || plan.state !== 'EXEMPT' || !plan.active_authorization_id) return;
      await enqueueEffect(tx, planId, { authorizationId: plan.active_authorization_id }, 'CANCEL_AUTHORIZATION');
      await tx.execute(sql`UPDATE company_plans SET active_authorization_id = NULL, debit_mode = 'MANUAL', version = version + 1, updated_at = now() WHERE id = ${planId}`);
      await planEvent(tx, planId, null, 'AUTOMATIC_DEBIT_ENDED', 'SYSTEM', { authorizationId: plan.active_authorization_id, reason: 'EXEMPT' });
    });
  }
}
