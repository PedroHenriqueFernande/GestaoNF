/** Planos do titular: lista, cancelar e desfazer o cancelamento (Spec 9, RN-17, RN-18). Nenhuma chamada ao Asaas: os efeitos vão para billing_effects. */
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { AccountTx } from '../accounts/account-policy.js';
import { DatabaseService } from '../database/database.module.js';
import { runAsAccountOwner } from './billing-context.js';
import { applyPlanClock, enqueueEffect, planEvent } from './billing-clock.js';
import { BillingDisabledException, CannotCancelException, CannotUndoException, VersionConflictException } from './billing-errors.js';
import { assertPlanOwner } from './billing-owner.js';
import { titularCancelEndsAt } from './billing-standing.js';
import { listPlans, planSelect, planViewFor, snapshotOf, type PlanRow } from './billing-views.js';
import type { BillingConfig } from './billing.config.js';
import { BILLING_CONFIG } from './billing.tokens.js';

type PlanState = { version: number; state: string; cancel_requested_at: Date | null; ends_at: Date | null; current_due_date: string | null; active_authorization_id: string | null };

@Injectable()
export class BillingPlansService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService, @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null) {}

  private enabled() { if (!this.config) throw new BillingDisabledException(); }

  async list(userId: string, now: Date) {
    this.enabled();
    return listPlans(this.database.db, userId, now);
  }

  /** RN-17: em dia, o acesso vai até o vencimento; em atraso (ou bloqueado), o cancelamento é imediato. */
  async cancel(userId: string, planId: string, expectedVersion: number, now: Date) {
    this.enabled();
    const accountId = await assertPlanOwner(this.database.db, planId, userId);
    // Contexto da contratação do titular (Spec RLS 01, R4; E19): a visão final lê accounts e companies.
    return runAsAccountOwner(userId, accountId, () => this.cancelInContext(userId, planId, expectedVersion, now));
  }

  private async cancelInContext(userId: string, planId: string, expectedVersion: number, now: Date) {
    await this.database.db.transaction(async tx => {
      const plan = await this.lockedPlan(tx, planId, now);
      if (plan.version !== expectedVersion) throw new VersionConflictException();
      if (plan.state !== 'ACTIVE' || plan.cancel_requested_at) throw new CannotCancelException();
      const [row] = await tx.execute<PlanRow>(sql`${planSelect} WHERE cp.id = ${planId}`);
      const endsAt = titularCancelEndsAt(snapshotOf(row), now);
      await tx.execute(sql`UPDATE company_plans SET cancel_requested_at = ${now.toISOString()}, cancel_requested_by = ${userId}, ends_at = ${endsAt.toISOString()},
        debit_mode = 'MANUAL', active_authorization_id = NULL, version = version + 1, updated_at = now() WHERE id = ${planId}`);
      if (plan.active_authorization_id) await enqueueEffect(tx, planId, { authorizationId: plan.active_authorization_id }, 'CANCEL_AUTHORIZATION');
      const open = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'CANCELED', version = version + 1, updated_at = now()
        WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NOT NULL RETURNING id`);
      await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = 'plan_cancel_requested', version = version + 1, updated_at = now()
        WHERE plan_id = ${planId} AND status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') AND asaas_payment_id IS NULL`);
      for (const charge of open) await enqueueEffect(tx, planId, { chargeId: charge.id }, 'DELETE_PAYMENT');
      await planEvent(tx, planId, null, 'CANCEL_REQUESTED', 'USER', { endsAt }, userId);
      await applyPlanClock(tx, planId, now); // com ends_at = now, efetiva o cancelamento na mesma transação
    });
    return this.viewOf(planId, userId, now);
  }

  /** RN-18: só antes do fim do acesso e só no cancelamento pedido pelo titular. O próximo QR da Jornada 3 reativa o débito automático. */
  async undoCancel(userId: string, planId: string, expectedVersion: number, now: Date) {
    this.enabled();
    const accountId = await assertPlanOwner(this.database.db, planId, userId);
    return runAsAccountOwner(userId, accountId, () => this.undoCancelInContext(userId, planId, expectedVersion, now));
  }

  private async undoCancelInContext(userId: string, planId: string, expectedVersion: number, now: Date) {
    await this.database.db.transaction(async tx => {
      const plan = await this.lockedPlan(tx, planId, now);
      // CANNOT_UNDO primeiro: se o relógio acabou de efetivar o cancelamento, a versão mudou, mas o que o titular precisa saber é que não dá mais para desfazer.
      if (plan.state !== 'ACTIVE' || !plan.cancel_requested_at || !plan.ends_at || now >= new Date(plan.ends_at)) throw new CannotUndoException();
      if (plan.version !== expectedVersion) throw new VersionConflictException();
      await tx.execute(sql`UPDATE company_plans SET ends_at = NULL, cancel_requested_at = NULL, cancel_requested_by = NULL, debit_mode = 'MANUAL',
        version = version + 1, updated_at = now() WHERE id = ${planId}`);
      await planEvent(tx, planId, null, 'CANCEL_UNDONE', 'USER', {}, userId);
    });
    return this.viewOf(planId, userId, now);
  }

  private async viewOf(planId: string, userId: string, now: Date) {
    const view = await planViewFor(this.database.db, planId, userId, now);
    if (!view) throw new NotFoundException('Plano não encontrado');
    return view;
  }

  /** Aplica o relógio (que trava o plano) e relê o estado já atualizado por ele. */
  private async lockedPlan(tx: AccountTx, planId: string, now: Date): Promise<PlanState> {
    if (!(await applyPlanClock(tx, planId, now))) throw new NotFoundException('Plano não encontrado');
    const [plan] = await tx.execute<PlanState>(sql`SELECT version, state, cancel_requested_at, ends_at, current_due_date::text, active_authorization_id FROM company_plans WHERE id = ${planId}`);
    return plan;
  }
}
