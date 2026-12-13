/**
 * Efeitos externos pendentes (billing_effects, Spec 14 item 5). Sempre fora de transação e com consulta antes de repetir:
 * se o Asaas já está no estado desejado, o efeito vira DONE sem chamar a ação. Falha incerta reagenda; falha definitiva alerta.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { EmailsService } from '../emails/emails.service.js';
import { AsaasRejected, type AsaasClient, type AsaasPayment } from './asaas.client.js';
import { raiseBillingAlert } from './billing-alerts.js';
import { retryDates, todayInSaoPaulo } from './billing-calendar.js';
import { enqueueEffect, lockPlan, planEvent } from './billing-clock.js';
import { BillingCheckoutService, insertFallback } from './billing-checkout.service.js';
import { runAsPlanJob } from './billing-context.js';
import { BillingDisabledException } from './billing-errors.js';
import { applyPayment, paymentFactsOf } from './billing-payment.js';
import { type BillingConfig } from './billing.config.js';
import { ASAAS_CLIENT, BILLING_CONFIG } from './billing.tokens.js';

type Effect = { id: string; plan_id: string; charge_id: string | null; authorization_id: string | null; type: string; payload: Record<string, unknown>; state: string; attempts: number; created_at: Date };
type ChargeRow = { id: string; plan_id: string; kind: string; status: string; period_due_date: string; asaas_payment_id: string | null; asaas_authorization_id: string | null;
  retry_count: number; customer_id: string | null; active_authorization_asaas_id: string | null };
/** `note` vai para `last_error` do efeito concluído; `fallbackId` pede a emissão da reserva depois do commit. */
type Done = { note?: string; fallbackId?: string | null };

const DAY_MS = 86_400_000;
const PAID_STATUSES = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH']);
const REFUND_STARTED = new Set(['REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS']);

@Injectable()
export class BillingEffectsService {
  private readonly logger = new Logger(BillingEffectsService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ASAAS_CLIENT) private readonly asaas: AsaasClient | null,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null,
    @Inject(EmailsService) private readonly emails: EmailsService,
    @Inject(BillingCheckoutService) private readonly checkouts: BillingCheckoutService,
  ) {}

  private enabled() {
    if (!this.config || !this.asaas) throw new BillingDisabledException();
    return { config: this.config, asaas: this.asaas };
  }

  /** O worker da Etapa 5 chama depois de reservar o efeito. Só age sobre efeito PENDING. */
  async run(effectId: string, now: Date = new Date()): Promise<void> {
    this.enabled();
    const [effect] = await this.database.db.execute<Effect>(sql`SELECT id, plan_id, charge_id, authorization_id, type, payload, state, attempts, created_at FROM billing_effects WHERE id = ${effectId}`);
    if (!effect || effect.state !== 'PENDING') return;
    try {
      const done = await this.perform(effect, now);
      await this.markDone(effect, done.note ?? null, now);
      if (done.fallbackId) await this.issueFallback(done.fallbackId, now);
    } catch (error) {
      await this.fail(effect, error, now);
    }
  }

  private async markDone(effect: Effect, note: string | null, now: Date) {
    await this.database.db.execute(sql`UPDATE billing_effects SET state = 'DONE', completed_at = ${now.toISOString()}, attempts = attempts + 1, last_error = ${note}, updated_at = now()
      WHERE id = ${effect.id} AND state = 'PENDING'`);
  }

  private async issueFallback(chargeId: string, now: Date) {
    try {
      await this.checkouts.issueCharge(chargeId, now);
    } catch (error) {
      this.logger.warn({ event: 'billing_fallback_issue_failed', chargeId, reason: error instanceof Error ? error.name : 'unknown' });
    }
  }

  private async chargeOf(effect: Effect): Promise<ChargeRow> {
    const [charge] = await this.database.db.execute<ChargeRow>(sql`SELECT bc.id, bc.plan_id, bc.kind, bc.status, bc.period_due_date::text, bc.asaas_payment_id, bc.asaas_authorization_id,
      bc.retry_count, cp.asaas_customer_id AS customer_id, pa.asaas_authorization_id AS active_authorization_asaas_id
      FROM billing_charges bc JOIN company_plans cp ON cp.id = bc.plan_id LEFT JOIN billing_pix_authorizations pa ON pa.id = cp.active_authorization_id WHERE bc.id = ${effect.charge_id}`);
    if (!charge) throw new Error(`Cobrança do efeito inexistente: ${effect.id}`);
    return charge;
  }

  private async perform(effect: Effect, now: Date): Promise<Done> {
    switch (effect.type) {
      case 'DELETE_PAYMENT': return this.deletePayment(effect, now);
      case 'CANCEL_AUTHORIZATION': return this.cancelAuthorization(effect, now);
      case 'REFUND_PAYMENT': return this.refundPayment(effect);
      case 'REQUEST_RETRY': return this.requestRetry(effect, now);
      case 'CREATE_INSTRUCTION': return this.createInstruction(effect, now);
      default: throw new Error(`Tipo de efeito desconhecido: ${effect.type}`);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------- por tipo

  /** Perdão (FORGIVING), cancelamento do plano ou troca de cobrança (CANCELED). Antes de excluir, confere o estado local e o pagamento no Asaas. */
  private async deletePayment(effect: Effect, now: Date): Promise<Done> {
    const { asaas } = this.enabled();
    const charge = await this.chargeOf(effect);
    // O estado local manda: cobrança que não está mais em FORGIVING/CANCELED (paga, por exemplo) não se exclui.
    if (!['FORGIVING', 'CANCELED'].includes(charge.status) || !charge.asaas_payment_id) return { note: 'obsolete' };
    let payment: AsaasPayment | null = null;
    try {
      payment = await asaas.getPayment(charge.asaas_payment_id);
    } catch (error) {
      if (!(error instanceof AsaasRejected && error.status === 404)) throw error; // 404: já não existe, o mesmo que excluído
    }
    if (payment && PAID_STATUSES.has(payment.status)) {
      // Pago antes da exclusão: aplica agora, sem esperar o webhook (a quitação vale pela data do pagamento).
      await runAsPlanJob(this.database.db, charge.plan_id, () => this.database.db.transaction(async tx => {
        await lockPlan(tx, charge.plan_id);
        await applyPayment(tx, charge.plan_id, charge.id, paymentFactsOf(payment), now, { emails: this.emails, alertEmail: this.enabled().config.alertEmail, actor: 'SYSTEM' });
        // O applyPayment já neutraliza o DELETE_PAYMENT pendente da linha (superseded_by_payment); aqui fica o motivo real, na mesma transação.
        await tx.execute(sql`UPDATE billing_effects SET state = 'DONE', completed_at = coalesce(completed_at, ${now.toISOString()}), last_error = 'paid_before_delete', updated_at = now() WHERE id = ${effect.id}`);
      }));
      return { note: 'paid_before_delete' };
    }
    if (payment && payment.status !== 'DELETED') await asaas.deletePayment(charge.asaas_payment_id);
    await this.database.db.execute(sql`UPDATE billing_charges SET status = 'FORGIVEN', version = version + 1, updated_at = now() WHERE id = ${charge.id} AND status = 'FORGIVING'`);
    return {};
  }

  private async cancelAuthorization(effect: Effect, now: Date): Promise<Done> {
    const { asaas } = this.enabled();
    const [authorization] = await this.database.db.execute<{ id: string; asaas_authorization_id: string | null }>(sql`SELECT id, asaas_authorization_id FROM billing_pix_authorizations WHERE id = ${effect.authorization_id}`);
    if (!authorization) throw new Error(`Autorização do efeito inexistente: ${effect.id}`);
    let finished = authorization.asaas_authorization_id === null; // nunca chegou ao Asaas
    if (!finished) {
      try {
        finished = ['CANCELLED', 'EXPIRED', 'REFUSED'].includes((await asaas.getAuthorization(authorization.asaas_authorization_id!)).status);
      } catch (error) {
        if (!(error instanceof AsaasRejected && error.status === 404)) throw error;
        finished = true;
      }
    }
    if (!finished) await asaas.cancelAuthorization(authorization.asaas_authorization_id!);
    await this.database.db.execute(sql`UPDATE billing_pix_authorizations SET status = 'CANCELLED', ended_at = coalesce(ended_at, ${now.toISOString()}), updated_at = now()
      WHERE id = ${authorization.id} AND status NOT IN ('REFUSED','CANCELLED','EXPIRED')`);
    return {};
  }

  /** RN-27. A cobrança continua DUPLICATE_REFUNDING até o webhook PAYMENT_REFUNDED. */
  private async refundPayment(effect: Effect): Promise<Done> {
    const { asaas } = this.enabled();
    const paymentId = typeof effect.payload.paymentId === 'string' ? effect.payload.paymentId : (await this.chargeOf(effect)).asaas_payment_id;
    if (!paymentId) throw new Error(`Efeito de estorno sem pagamento: ${effect.id}`);
    if (!REFUND_STARTED.has((await asaas.getPayment(paymentId)).status)) await asaas.refundPayment(paymentId);
    return {};
  }

  /** RN-15: pede o reintento. Os códigos de recusa que não são falha (T7) são tratados em `handleRetryRefusal`. */
  private async requestRetry(effect: Effect, now: Date): Promise<Done> {
    const { asaas } = this.enabled();
    const charge = await this.chargeOf(effect);
    const instructionId = String(effect.payload.instructionId ?? '');
    const dueDate = String(effect.payload.dueDate ?? '');
    if (!charge.asaas_payment_id || !instructionId || !dueDate) throw new Error(`Efeito de reintento incompleto: ${effect.id}`);
    const existing = await asaas.findInstructions(charge.asaas_payment_id);
    if (!existing.data.some(item => item.purpose === 'RETRY_AFTER_DUE_DATE' && (item as { dueDate?: string }).dueDate === dueDate)) {
      try {
        await asaas.requestRetry(instructionId, dueDate);
      } catch (error) {
        if (error instanceof AsaasRejected) return this.handleRetryRefusal(effect, charge, error.codes, now);
        throw error;
      }
    }
    await this.database.db.execute(sql`UPDATE billing_charges SET retry_count = retry_count + 1, next_retry_date = ${dueDate}, version = version + 1, updated_at = now()
      WHERE id = ${charge.id} AND retry_count < 3`);
    return {};
  }

  private async handleRetryRefusal(effect: Effect, charge: ChargeRow, codes: string[], now: Date): Promise<Done> {
    if (codes.includes('PAYMENT_ALREADY_DONE') || codes.includes('PAYMENT_ALREADY_SCHEDULED')) return { note: codes[0] };
    const outOfTime = codes.includes('OUT_OF_TIME_FRAME_FOR_RETRY');
    if (!outOfTime && !codes.includes('EXCEEDED_MAXIMUM_RETRY_ATTEMPTS')) throw new AsaasRejected(400, codes);
    const code = outOfTime ? 'OUT_OF_TIME_FRAME_FOR_RETRY' : 'EXCEEDED_MAXIMUM_RETRY_ATTEMPTS';
    await this.database.db.transaction(async tx => {
      await lockPlan(tx, charge.plan_id);
      // Este efeito conclui antes do próximo entrar: o índice de efeito pendente único por cobrança recusaria os dois ao mesmo tempo.
      await tx.execute(sql`UPDATE billing_effects SET state = 'DONE', completed_at = now(), attempts = attempts + 1, last_error = ${code}, updated_at = now()
        WHERE id = ${effect.id} AND state = 'PENDING'`);
      if (outOfTime && charge.retry_count < 3) {
        const next = retryDates(charge.period_due_date).find(date => date > todayInSaoPaulo(now));
        if (next) await enqueueEffect(tx, charge.plan_id, { chargeId: charge.id }, 'REQUEST_RETRY', { instructionId: effect.payload.instructionId, dueDate: next });
      }
      await planEvent(tx, charge.plan_id, charge.id, 'RETRY_SKIPPED', 'SYSTEM', { code, dueDate: effect.payload.dueDate ?? null });
    });
    return { note: code };
  }

  /** Cria a instrução do débito automático para a cobrança AUTOMATIC. Recusa do Asaas: a cobrança cai e entra a reserva. */
  private async createInstruction(effect: Effect, now: Date): Promise<Done> {
    const { asaas } = this.enabled();
    const charge = await this.chargeOf(effect);
    const found = (await asaas.findPayments(charge.id)).data[0];
    let paymentId = found?.id ?? null;
    if (!paymentId) {
      try {
        paymentId = (await asaas.createPayment({ customer: charge.customer_id!, dueDate: charge.period_due_date, externalReference: charge.id,
          ...(charge.active_authorization_asaas_id ? { pixAutomaticAuthorizationId: charge.active_authorization_asaas_id } : {}) })).id;
      } catch (error) {
        if (!(error instanceof AsaasRejected)) throw error;
        return this.instructionRefused(effect, charge, error.codes);
      }
    }
    await this.database.db.execute(sql`UPDATE billing_charges SET status = 'AWAITING_PAYMENT', asaas_payment_id = ${paymentId}, version = version + 1, updated_at = now()
      WHERE id = ${charge.id} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL`);
    return {};
  }

  private async instructionRefused(effect: Effect, charge: ChargeRow, codes: string[]): Promise<Done> {
    const fallbackId = await this.database.db.transaction(async tx => {
      await lockPlan(tx, charge.plan_id);
      await tx.execute(sql`UPDATE billing_charges SET status = 'FAILED', last_error = ${codes.join(',').slice(0, 200) || 'instruction_refused'}, version = version + 1, updated_at = now()
        WHERE id = ${charge.id} AND status IN ('CREATING','UNKNOWN')`);
      const id = await insertFallback(tx, charge.plan_id, charge.period_due_date);
      await planEvent(tx, charge.plan_id, charge.id, 'INSTRUCTION_REFUSED', 'SYSTEM', { effectId: effect.id, scheduling: true });
      return id;
    });
    return { note: codes.join(',').slice(0, 200) || 'instruction_refused', fallbackId };
  }

  // ---------------------------------------------------------------------------------------------------------------- falhas

  /**
   * AsaasRejected sem tratamento próprio: FAILED e alerta na hora. Qualquer outra falha (AsaasUncertain, rede, banco) reagenda com backoff
   * exponencial (2^tentativas minutos, no máximo 60) e, passadas 24 h desde a criação do efeito, vira FAILED com alerta.
   */
  private async fail(effect: Effect, error: unknown, now: Date) {
    const definitive = error instanceof AsaasRejected;
    const expired = now.getTime() - new Date(effect.created_at).getTime() >= DAY_MS;
    const message = `${error instanceof Error ? error.name : 'Error'}: ${error instanceof Error ? error.message : 'falha desconhecida'}`.slice(0, 500);
    const attempts = effect.attempts + 1;
    this.logger.warn({ event: 'billing_effect_attempt_failed', effectId: effect.id, type: effect.type, attempts, definitive });
    if (definitive || expired) {
      await this.database.db.transaction(async tx => {
        await tx.execute(sql`UPDATE billing_effects SET state = 'FAILED', attempts = ${attempts}, last_error = ${message}, updated_at = now() WHERE id = ${effect.id} AND state = 'PENDING'`);
        await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_effect_failed', { effectId: effect.id, planId: effect.plan_id, chargeId: effect.charge_id, type: effect.type }, `effect:${effect.id}`);
      });
      return;
    }
    const next = new Date(now.getTime() + Math.min(2 ** attempts, 60) * 60_000);
    await this.database.db.execute(sql`UPDATE billing_effects SET attempts = ${attempts}, available_at = ${next.toISOString()}, last_error = ${message}, updated_at = now() WHERE id = ${effect.id} AND state = 'PENDING'`);
  }
}
